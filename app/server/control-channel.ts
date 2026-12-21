import { randomBytes } from 'node:crypto'
import { WebSocket, type WebSocketServer } from 'ws'
import {
  isRecord, soundDirection, type HealthInfo, type ServerMessage, type ToolConfirmation, type VoiceDirection,
} from '../shared/protocol.ts'
import type { RoverController } from './controller.ts'
import type { simTrace } from './sim-trace.ts'

export function send(ws: WebSocket, message: ServerMessage) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
}

export function parseVoice(data: Record<string, unknown>): VoiceDirection | undefined {
  const { detected, stereo, angle_deg, direction, confidence, timestamp_ms, left_rms, right_rms } = data
  const level = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
  if (typeof stereo !== 'boolean' || typeof detected !== 'boolean' || !level(confidence) ||
      !level(left_rms) || !level(right_rms) || typeof timestamp_ms !== 'number' ||
      !Number.isSafeInteger(timestamp_ms) || timestamp_ms < 0 || timestamp_ms > Date.now() + 5000) return
  const { sample_heading_deg } = data
  if ('sample_heading_deg' in data && (typeof sample_heading_deg !== 'number' ||
      !Number.isFinite(sample_heading_deg) || Math.abs(sample_heading_deg) > 180)) return
  const levels = { confidence, timestamp_ms, left_rms, right_rms,
    ...(typeof sample_heading_deg === 'number' && { sample_heading_deg }) }
  if (!detected && angle_deg === null && direction === null) return { ...levels, detected, stereo, angle_deg, direction }
  if (!detected || !stereo || typeof angle_deg !== 'number' || !Number.isFinite(angle_deg) ||
      Math.abs(angle_deg) > 180) return
  return { ...levels, detected, stereo, angle_deg, direction: soundDirection(angle_deg) }
}

export function controlChannel(sockets: WebSocketServer, controller: RoverController, health: () => HealthInfo,
  trace?: Pick<ReturnType<typeof simTrace>, 'recordClient' | 'updateToolVoice'>) {
  const receipts = new Map<string, {
    connection: symbol, pose: ToolConfirmation, source: number, result: Record<string, unknown>
  }>()
  let voiceSource: WebSocket | undefined
  function selectMicrophone(ws?: WebSocket) {
    if (voiceSource === ws) return
    if (voiceSource && ws) send(voiceSource, { type: 'voice_detached' })
    controller.resetVoiceSource()
    voiceSource = ws
  }
  let closed = false

  function interrupt(data: Record<string, unknown>) {
    return controller.interrupt(typeof data.reason === 'string' ? data.reason : 'emergency_stop',
      typeof data.interruptId === 'string' ? data.interruptId : undefined)
  }

  function disconnect(ws: WebSocket) {
    if (voiceSource === ws) selectMicrophone()
  }

  function tool(data: Record<string, unknown>, ws?: WebSocket,
    confirm?: (pose: ToolConfirmation, recorded: Record<string, unknown>) => void) {
    const { callId, name, args, epoch } = data
    if (typeof callId !== 'string' || !callId) return null
    const pending = controller.executeTool(callId, typeof name === 'string' ? name : '', args, epoch,
      ws ? (pose, recorded) => {
        const voiceCurrent = voiceSource === ws
        confirm?.({ ...pose, voiceCurrent }, recorded)
        return voiceCurrent
      } : undefined)
    if (ws && name === 'stop' && (!voiceSource || voiceSource === ws)) {
      selectMicrophone(ws)
      const cached = data.voice
      const voice = isRecord(cached) && parseVoice(cached)
      if (voice) controller.updateVoiceDirection(voice)
    }
    return pending
  }

  sockets.on('connection', ws => {
    const connection = Symbol()

    function calibrate(msg: Record<string, unknown>) {
      if (!trace || typeof msg.receiptId !== 'string') return
      const receipt = receipts.get(msg.receiptId)
      if (!receipt || receipt.connection !== connection) return
      receipts.delete(msg.receiptId)
      if (Object.keys(msg).length !== 3) return
      const { pose, source, result } = receipt
      // 旧版本或已静音的回执只能清空。不能用客户端提交的角度反向更新感知状态。
      const current = pose.epoch === controller.epoch && source === controller.voiceSourceVersion &&
        voiceSource === ws && typeof result.head_deg === 'number'
        ? controller.voiceAt(pose.turn_rad, result.head_deg) : undefined
      trace.updateToolVoice(result, msg.voice, current)
    }

    function abandon(code?: number) {
      disconnect(ws)
      if (code) ws.close(code)
      else ws.terminate()
    }
    ws.once('close', () => disconnect(ws))
    ws.on('error', () => abandon())
    send(ws, { type: 'hello', health: health(), state: controller.snapshot() })
    ws.on('message', async (raw, binary) => {
      // 关闭握手开始以后 ws 仍可能递交缓冲区内的消息。
      if (closed || ws.readyState !== WebSocket.OPEN) return
      if (binary) return abandon(1003)
      try {
        const msg: unknown = JSON.parse(raw.toString())
        if (!isRecord(msg)) return abandon(1008)
        if (msg.type === 'voice_direction') {
          const voice = parseVoice(msg)
          if (voice) {
            selectMicrophone(ws)
            controller.updateVoiceDirection(voice)
          }
        } else if (msg.type === 'tool_voice') {
          calibrate(msg)
        } else if (msg.type === 'client_trace') {
          trace?.recordClient(msg.event)
        } else if (msg.type === 'interrupt') {
          await interrupt(msg)
        } else if (msg.type === 'reset_sim') {
          await controller.resetSim()
        } else if (msg.type === 'tool_call') {
          let confirmation: ToolConfirmation | undefined
          const result = await tool(msg, ws, (pose, recorded) => {
            confirmation = pose
            if (!trace || !pose.voiceCurrent) return
            const receiptId = randomBytes(12).toString('base64url')
            const source = controller.voiceSourceVersion
            if (receipts.size >= 200) receipts.delete(receipts.keys().next().value!)
            receipts.set(receiptId, { connection, pose, source, result: recorded })
            confirmation.receiptId = receiptId
          })
          if (!result) return abandon(1008)
          send(ws, { type: 'tool_result', reqId: typeof msg.reqId === 'string' ? msg.reqId : undefined,
            ...result, confirmation })
        } else abandon(1008)
      } catch (error) {
        abandon(error instanceof SyntaxError ? 1007 : 1011)
      }
    })
  })

  function close() {
    closed = true
    receipts.clear()
    for (const ws of sockets.clients) ws.terminate()
    sockets.close()
  }
  return { interrupt, tool, close }
}
