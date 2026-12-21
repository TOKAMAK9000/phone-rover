import { isRecord, type ClientTrace, type ToolResult } from '../shared/protocol.ts'
import { sensorText, type SensorSnapshot, type SpatialReading } from '../shared/sensor.ts'
import type { LiveDiagnostics } from './live-diagnostics.ts'

const VOICE_INTERVAL_MS = 400

type Fields = Record<string, unknown>
interface Handlers {
  exchange: (offer: string) => Promise<string>
  remote: (stream: MediaStream) => void
  disconnect: (reason: string) => void
  toolsUnavailable: () => void
  getSensor: () => { sensor: SensorSnapshot, reading: SpatialReading } | undefined
  trace: (event: ClientTrace) => void
  unhandled: (type: string) => void
  execute: (id: string, name: string, args: Fields) => Promise<ToolResult>
  finalizeTool?: (reply: ToolResult) => Record<string, unknown>
}

interface Delegation {
  responseId?: string
  calls: Map<string, Promise<ToolResult>>
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim()
}

function parseArgs(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return }
}

// 每次通话独占一个对端，所有异步回调都受该对端的关闭状态约束。
export class OpenAILiveConnection {
  readonly peer = new RTCPeerConnection()
  private channel?: RTCDataChannel
  private video?: RTCRtpTransceiver
  private remoteTrack?: MediaStreamTrack
  private started = false
  // 服务端使用按语音唤醒。首次唤醒和再次唤醒都以 session.resumed 为准。
  private paused = true
  private cameraChanged = false
  private lastVoiceSentAt = -Infinity
  private voiceTimer?: number
  private closing = false
  private finishConnect?: (error?: Error) => void
  private finishClose?: (confirmed: boolean) => void
  private finishIce?: () => void
  private exchange?: Promise<string>
  private readonly toolCommands = new Set<string>()
  private readonly handledCallIds = new Set<string>()
  private readonly delegations = new Map<string, Delegation>()
  private readonly finished = new Set<string>()
  constructor(private readonly diagnostics: LiveDiagnostics, private readonly handlers: Handlers) {}

  async connect(mic: MediaStream, timeout: number): Promise<void> {
    const pc = this.peer
    this.diagnostics.attach(pc)
    const check = () => {
      if (this.closing) return
      this.diagnostics.iceState(pc)
      if ([pc.connectionState, pc.iceConnectionState].some(state => ['closed', 'failed', 'disconnected'].includes(state))) {
        this.fail(`ice_failed:${pc.iceConnectionState}/${pc.connectionState}`)
      }
    }
    pc.addEventListener('connectionstatechange', check)
    pc.addEventListener('iceconnectionstatechange', check)
    pc.addEventListener('track', ({ track }) => {
      if (track.kind !== 'audio' || this.closing) return
      this.remoteTrack = track
      track.addEventListener('ended', () => {
        if (track === this.remoteTrack) this.fail('datachannel_closed')
      }, { once: true })
      this.handlers.remote(new MediaStream([track]))
    })
    pc.addTrack(mic.getAudioTracks()[0], mic)
    // 在第一次协商中预留视频，通话就绪后再异步开启摄像头。
    this.video = pc.addTransceiver('video', { direction: 'sendonly' })
    const channel = pc.createDataChannel('oai-events')
    this.channel = channel
    channel.addEventListener('close', () => this.fail('datachannel_closed'))
    channel.addEventListener('error', () => this.fail('datachannel_closed'))
    channel.addEventListener('message', ({ data }) => {
      try {
        const event: unknown = JSON.parse(data)
        if (!isRecord(event) || typeof event.type !== 'string') throw new Error()
        this.receive(event)
      } catch {
        this.fail('protocol_error')
      }
    })

    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => this.fail('connect_failed:timeout'), timeout)
      this.finishConnect = error => {
        window.clearTimeout(timer)
        this.finishConnect = undefined
        if (error) reject(error)
        else resolve()
      }
      void this.negotiate().catch(() => this.finishConnect?.(new Error('OpenAI 会话协商失败')))
    })
  }

  private async negotiate(): Promise<void> {
    const pc = this.peer
    const offer = await pc.createOffer()
    if (this.closing) return
    await pc.setLocalDescription(offer)
    if (this.closing) return
    if (pc.iceGatheringState !== 'complete') {
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          pc.removeEventListener('icegatheringstatechange', check)
          window.clearTimeout(timer)
          this.finishIce = undefined
          if (!this.closing && pc.iceGatheringState !== 'complete') reject(new Error('网络协商超时'))
          else resolve()
        }
        const check = () => { if (pc.iceGatheringState === 'complete') done() }
        const timer = window.setTimeout(done, 10_000)
        this.finishIce = done
        pc.addEventListener('icegatheringstatechange', check)
        check()
      })
    }
    if (this.closing) return
    const sdp = pc.localDescription?.sdp
    if (!sdp) throw new Error('本地 SDP 不可用')
    this.exchange = this.handlers.exchange(sdp)
    const answer = await this.exchange
    this.exchange = undefined
    if (this.closing) return
    await pc.setRemoteDescription({ type: 'answer', sdp: answer })
    // HTTP 已发起会话，不在通道上重发 session.start。
  }

  private fail(reason: string): void {
    if (this.closing) return this.finishClose?.(reason === 'server_terminal:session.closed')
    if (this.finishConnect) {
      this.diagnostics.signalingFailure = reason
      this.finishConnect(new Error('OpenAI 通话建立失败'))
    } else this.handlers.disconnect(reason)
  }

  async close(graceful: boolean, timeout: number): Promise<void> {
    this.closing = true
    window.clearTimeout(this.voiceTimer)
    this.finishConnect?.(new Error('通话已结束'))
    this.finishIce?.()
    this.remoteTrack?.stop()
    this.delegations.clear()
    const channel = this.channel
    if (graceful && this.started && channel?.readyState === 'open') {
      const confirmed = await new Promise<boolean>(resolve => {
        const timer = window.setTimeout(() => this.finishClose?.(false), timeout)
        this.finishClose = confirmed => {
          window.clearTimeout(timer)
          this.finishClose = undefined
          resolve(confirmed)
        }
        try { channel.send(JSON.stringify({ type: 'session.close' })) }
        catch { this.finishClose(false) }
      })
      if (!confirmed) console.warn('未收到 OpenAI 通道结束确认，以服务端撤销结果为准')
    }
    channel?.close()
    this.peer.close()
    // 已发出的签发请求由 exchange 限时收尾，包括迟到凭证的撤销。期间不启动第二个会话。
    await this.exchange?.catch(() => {})
  }

  get canShareVideo(): boolean {
    return this.video?.currentDirection === 'sendonly'
  }

  async shareVideo(track: MediaStreamTrack | null): Promise<void> {
    if (!this.video || this.closing) return
    await this.video.sender.replaceTrack(track)
    if (this.closing || track?.readyState === 'ended' || this.video.sender.track !== track) return
    this.cameraChanged = true
    this.reportCamera()
  }

  private reportCamera(): void {
    if (this.paused || !this.cameraChanged) return
    this.cameraChanged = false
    this.send({
      type: 'session.thinking.append', delegation_id: null,
      text: this.video?.sender.track ? '前摄已开启，请根据新画面回答。' : '前摄已关闭，之前的画面仅供回顾，当前没有实时画面。',
    })
  }

  notifyVoiceChanged(): void {
    if (this.closing || !this.started || this.channel?.readyState !== 'open') return
    const remaining = this.lastVoiceSentAt + VOICE_INTERVAL_MS - performance.now()
    if (remaining > 0) {
      this.voiceTimer ??= window.setTimeout(() => {
        this.voiceTimer = undefined
        this.notifyVoiceChanged()
      }, Math.ceil(remaining))
      return
    }
    window.clearTimeout(this.voiceTimer)
    this.voiceTimer = undefined
    try {
      // 尾帧在可发送时重新取样，避免推送已过期的方向或旧姿态。
      const current = this.handlers.getSensor()
      if (!current) return
      const { sensor, reading } = current
      const text = sensorText(reading)
      if (!text) return
      this.send({ type: 'session.thinking.append', text })
      this.lastVoiceSentAt = performance.now()
      this.handlers.trace({ type: 'voice_push', sensor })
    } catch {
      // 方位是辅助信息，采样或写入失败不打断语音。
    }
  }

  private send(event: Fields): void {
    if (this.closing) return
    if (this.channel?.readyState !== 'open') throw new Error('数据通道不可用')
    const id = crypto.randomUUID()
    if (event.type === 'response.item.create' || event.type === 'response.create') this.toolCommands.add(id)
    const sent = { ...event, event_id: id }
    this.channel.send(JSON.stringify(sent))
    if (isRecord(event.item) && event.item.type === 'function_call_output') {
      this.diagnostics.sentEvent(sent)
      this.handlers.trace({ type: 'model_event', event: event.item })
      this.handlers.trace({ type: 'model_event', event: sent })
    }
  }

  private receive(event: Fields): void {
    const { type, delegation, delegation_id: id } = event
    if (type !== 'output.audio.append') this.diagnostics.serverEvent(event)
    if (type === 'error' || type === 'interaction.status_update' || type === 'response.event' || type === 'function_call' ||
        (typeof type === 'string' && type.startsWith('step.'))) this.handlers.trace({ type: 'model_event', event })
    if (type === 'session.closed') {
      this.fail('server_terminal:session.closed')
      return
    }
    if (this.closing) return
    if (type === 'error') {
      const error = isRecord(event.error) ? event.error : {}
      const id = error.client_event_id ?? event.client_event_id
      if (error.code === 'responses_validation_failed' || error.code === 'tool_outputs_required' ||
          error.code === 'function_call_outputs_required' || (validId(id) && this.toolCommands.has(id))) {
        this.handlers.toolsUnavailable()
        return
      }
      // 拒绝单条命令也会产生 error。运行中的会话以 session.closed 或传输中断为准。
      if (!this.started) this.fail('protocol_error')
      return
    }
    if (type === 'session.started' && !this.started) {
      this.started = true
      this.finishConnect?.()
      return
    }
    if (!this.started) return
    switch (type) {
      case 'session.resumed':
      case 'session.paused':
        this.paused = type === 'session.paused'
        this.reportCamera()
        break
      case 'input_audio_buffer.speech_started':
        break
      case 'session.input_transcript.delta':
      case 'session.output_transcript.delta':
        if (validId(event.delta)) this.handlers.trace({
          type: 'transcript', source: type === 'session.input_transcript.delta' ? 'user' : 'model', text: event.delta,
        })
        break
      case 'session.delegation.created': {
        if (!isRecord(delegation) || delegation.target !== 'responses' || !validId(delegation.id) ||
            this.delegations.has(delegation.id)) return
        this.delegations.set(delegation.id, {
          responseId: validId(delegation.response_id) ? delegation.response_id : undefined,
          calls: new Map(),
        })
        break
      }
      case 'response.event': {
        const task = validId(id) ? this.delegations.get(id) : undefined
        if (isRecord(event.event)) this.response(task, event.event)
        break
      }
      default:
        if (validId(type) && type !== 'session.started') this.handlers.unhandled(type)
    }
  }

  private response(task: Delegation | undefined, event: Fields): void {
    const { type, item, response } = event
    if (!task) return
    const responseId = isRecord(response) && validId(response.id) ? response.id : undefined
    if (responseId && this.finished.has(responseId)) return
    if (type === 'response.created') {
      task.responseId = responseId
    } else if (type === 'response.output_item.done' && isRecord(item) && item.type === 'function_call') {
      this.handlers.trace({ type: 'model_event', event: item })
      const id = validId(item.call_id) ? item.call_id : crypto.randomUUID()
      if (this.handledCallIds.has(id) || !validId(item.name)) return
      this.handledCallIds.add(id)
      const args = parseArgs(item.arguments)
      const name = item.name
      // 完整工具项立即执行。等响应结束后按协议一起提交输出，语音始终独立。
      task.calls.set(id, this.handlers.execute(id, name, isRecord(args) ? args : {}).catch(error => ({
        callId: id, name, isError: true, result: { error: String(error) },
      })))
    } else if (type === 'response.completed' || type === 'response.failed' ||
        type === 'response.incomplete' || type === 'response.cancelled') {
      if (responseId && task.responseId && responseId !== task.responseId) return
      if (task.responseId) this.finished.add(task.responseId)
      task.responseId = undefined
      const calls = task.calls
      task.calls = new Map()
      if (type === 'response.completed' && calls.size) void this.submit(calls).catch(() => this.fail('send_failed'))
      if (type === 'response.failed' || type === 'response.incomplete') this.handlers.toolsUnavailable()
    }
  }

  private async submit(calls: Delegation['calls']): Promise<void> {
    const replies = await Promise.all(calls.values())
    for (const reply of replies) {
      if (this.closing) return
      const result = reply.isError ? reply.result : this.handlers.finalizeTool?.(reply) ?? reply.result
      const item = { type: 'function_call_output', call_id: reply.callId, output: JSON.stringify(result) }
      this.send({ type: 'response.item.create', item })
    }
    this.send({ type: 'response.create' })
  }
}
