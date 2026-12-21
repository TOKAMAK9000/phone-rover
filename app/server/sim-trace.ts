import { WebSocket, type WebSocketServer } from 'ws'
import { isRecord, soundDirection, VOICE_TTL_MS } from '../shared/protocol.ts'
import { wrap, type SensorSnapshot } from '../shared/sensor.ts'
import {
  appendTrace, resolveSimPose, SIM_TRACE_LIMIT, type RoverView, type SimPoseInput, type SimTraceEvent,
} from '../shared/sim.ts'
import { send } from './control-channel.ts'

function onlyKeys(data: Record<string, unknown>, keys: string[]) {
  return Object.keys(data).every(key => keys.includes(key))
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function isSimPose(data: Record<string, unknown>): data is SimPoseInput {
  return resolveSimPose(data) !== null
}

function isView(view: unknown): view is RoverView {
  return isRecord(view) &&
    onlyKeys(view, ['userHeadVisible', 'monitorVisible', 'mugVisible', 'headDistance_m', 'headBearing_deg']) &&
    typeof view.userHeadVisible === 'boolean' && typeof view.monitorVisible === 'boolean' &&
    typeof view.mugVisible === 'boolean' && finite(view.headDistance_m) && view.headDistance_m >= 0 &&
    finite(view.headBearing_deg) && Math.abs(view.headBearing_deg) <= 180
}

function isSensor(data: unknown): data is SensorSnapshot {
  if (!isRecord(data) || !onlyKeys(data, ['head_deg', 'voice']) ||
      !finite(data.head_deg) || Math.abs(data.head_deg) > 55 || !isRecord(data.voice)) return false
  const v = data.voice
  if (!onlyKeys(v, ['detected', 'stereo', 'angle_deg', 'body_deg', 'direction', 'age_ms', 'timestamp_ms',
    'confidence', 'adjusted_by_turn']) || typeof v.stereo !== 'boolean') return false
  if (v.detected === false) return v.angle_deg === null && v.body_deg === null && v.direction === null &&
    v.age_ms === null && v.confidence === 0 && v.timestamp_ms === 0 && v.adjusted_by_turn === undefined
  return v.detected === true && v.stereo && finite(v.angle_deg) && Math.abs(v.angle_deg) <= 180 &&
    finite(v.body_deg) && Math.abs(v.body_deg) <= 180 && v.direction === soundDirection(v.angle_deg) &&
    finite(v.age_ms) && v.age_ms >= 0 && v.age_ms <= VOICE_TTL_MS &&
    finite(v.timestamp_ms) && v.timestamp_ms > 0 && Number.isSafeInteger(v.timestamp_ms) &&
    finite(v.confidence) && v.confidence >= 0 && v.confidence <= 1 &&
    (v.adjusted_by_turn === undefined || v.adjusted_by_turn === true)
}

export function simTrace(sockets: WebSocketServer) {
  const events: SimTraceEvent[] = []
  const syncedAt = new WeakMap<WebSocket, number>()
  const pending = new Set<WebSocket>()
  const limit = 64 * 1024
  let retry: NodeJS.Timeout | undefined
  let sequence = 0
  let clearedAt = 0
  let transcriptSeq = 0
  const starts = new Map<string, { startSeq: number, timestamp_ms: number }>()

  function sync(ws: WebSocket) {
    pending.delete(ws)
    syncedAt.set(ws, sequence)
    send(ws, { type: 'sim_trace_sync', events })
  }

  // 每个慢连接只记一次，恢复后补最新快照，不积压逐条消息。
  function resync() {
    for (const ws of pending) {
      if (!sockets.clients.has(ws) || ws.readyState !== WebSocket.OPEN) pending.delete(ws)
      else if (ws.bufferedAmount <= limit) {
        try { sync(ws) } catch { /* 不影响其他连接。 */ }
      }
    }
    retry = pending.size ? setTimeout(resync, 100).unref() : undefined
  }

  function broadcast(message: { type: 'sim_trace', event: SimTraceEvent } | { type: 'sim_trace_clear' } |
    { type: 'sim_trace_sync', events: SimTraceEvent[] }, id: number) {
    if (id < clearedAt) return
    const text = JSON.stringify(message)
    for (const ws of sockets.clients) {
      // 已包含在同步快照里的事件，即使微任务尚未执行，也不再重发。
      if (id <= (syncedAt.get(ws) ?? 0)) continue
      if (ws.readyState !== WebSocket.OPEN || pending.has(ws)) continue
      if (message.type !== 'sim_trace_clear' && ws.bufferedAmount > limit) {
        pending.add(ws)
        retry ??= setTimeout(resync, 100).unref()
        continue
      }
      if (message.type === 'sim_trace_sync') syncedAt.set(ws, id)
      try { ws.send(text) } catch { /* 观测失败不影响控制连接。 */ }
    }
  }

  function append(event: SimTraceEvent) {
    appendTrace(events, event)
    // stop 工具也产生 tool_call，先让控制器同步发出停车请求，再通知观察者。
    const id = ++sequence
    queueMicrotask(() => broadcast({ type: 'sim_trace', event }, id))
  }

  function record(type: string, detail: Record<string, unknown>) {
    append({ ...detail, type, timestamp_ms: performance.timeOrigin + performance.now() })
  }

  function updateToolVoice(result: Record<string, unknown>, voice: unknown, current?: SensorSnapshot['voice']) {
    // stop 可以重复使用 callId。只认本次成功记录的对象，已清空或淘汰的不再补写。
    if (!events.some(e => e.type === 'tool_result' && e.isError === false && e.result === result)) return
    const next = { head_deg: result.head_deg, voice }
    if (!isSensor(next) || !isRecord(result.voice)) return
    const v = next.voice
    if (v.detected) {
      // 只接受已通过控制通道上报、比原样本更新且与确认姿态一致的测量。
      const elapsed = Date.now() - v.timestamp_ms
      if (!current?.detected || typeof result.voice.timestamp_ms !== 'number' ||
          v.timestamp_ms <= result.voice.timestamp_ms || v.timestamp_ms !== current.timestamp_ms ||
          v.age_ms === null || !Number.isSafeInteger(v.age_ms) || elapsed > VOICE_TTL_MS || v.age_ms > elapsed + 5000 ||
          v.direction !== current.direction || v.confidence !== current.confidence ||
          v.adjusted_by_turn !== current.adjusted_by_turn ||
          v.angle_deg === null || current.angle_deg === null || Math.abs(v.angle_deg - current.angle_deg) > 1e-6 ||
          v.body_deg !== wrap(v.angle_deg + next.head_deg)) return
    }
    result.voice = v
    broadcast({ type: 'sim_trace_sync', events }, ++sequence)
  }

  function recordClient(event: unknown) {
    if (!isRecord(event) || typeof event.type !== 'string') return
    const { type, traceId } = event
    if (type === 'model_event' && isRecord(event.event)) {
      const raw = event.event
      record(String(raw.event_type ?? raw.type), { ...raw, raw })
    } else if (type === 'transcript_start' && typeof traceId === 'string') {
      starts.set(traceId, { startSeq: ++transcriptSeq, timestamp_ms: performance.timeOrigin + performance.now() })
      if (starts.size > SIM_TRACE_LIMIT) starts.delete(starts.keys().next().value!)
    } else if (type === 'transcript') {
      const committed_ms = performance.timeOrigin + performance.now()
      const start = typeof traceId === 'string' ? starts.get(traceId) : undefined
      if (typeof traceId === 'string') starts.delete(traceId)
      append({ ...event, type, committed_ms, timestamp_ms: start?.timestamp_ms ?? committed_ms,
        startSeq: start?.startSeq ?? ++transcriptSeq })
    } else {
      record(type, event)
    }
  }

  function recordFrame(data: Record<string, unknown>) {
    const { frameNo, bytes, roverView, sensor, timestamp_ms } = data
    // 允许浏览器时钟快至多 5 秒，正偏差按服务器接收时间计，避免挤出后续控制事件。
    const now = performance.timeOrigin + performance.now()
    if (!onlyKeys(data, ['frameNo', 'bytes', 'roverView', 'sensor', 'timestamp_ms']) || !isSensor(sensor) ||
        !finite(frameNo) || !Number.isSafeInteger(frameNo) || frameNo < 0 ||
        !finite(bytes) || !Number.isInteger(bytes) || bytes <= 0 || bytes >= 46 * 1024 ||
        !finite(timestamp_ms) || timestamp_ms <= 0 || timestamp_ms > now + 5000 ||
        (roverView !== undefined && !isView(roverView))) return false
    append({ type: 'video_frame', frameNo, bytes, roverView, sensor, timestamp_ms: Math.min(timestamp_ms, now) })
    return true
  }

  function clear() {
    events.length = 0
    starts.clear()
    pending.clear()
    clearTimeout(retry)
    retry = undefined
    clearedAt = ++sequence
    broadcast({ type: 'sim_trace_clear' }, clearedAt)
  }

  return { events, sync, record, recordClient, recordFrame, updateToolVoice, clear }
}
