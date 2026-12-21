import { isRecord, type ClientTrace, type RoverStateSnapshot, type VoiceDirection } from '../shared/protocol.ts'
import {
  appendTrace, edgeDistances, SIM_TRACE_LIMIT, type RoverView, type SimPoseInput, type SimTraceEvent,
} from '../shared/sim.ts'
import type { SensorSnapshot } from '../shared/sensor.ts'
import { encodeCameraJpeg } from './camera-jpeg.ts'
import type { RoverSimulator } from './rover-sim.ts'
import type { SpatialAudioEngine } from './spatial-audio.ts'

type SimContext = {
  sim: RoverSimulator
  audio: SpatialAudioEngine
  getState: () => RoverStateSnapshot
  getInputMode: () => 'device' | 'virtual'
  getVoiceDirection: () => VoiceDirection
  getSensor: () => SensorSnapshot
}

interface SimApi {
  getSnapshot(): ReturnType<typeof snapshot>
  getTrace(): SimTraceEvent[]
  clearTrace(): Promise<void>
  setRoverPose(input: SimPoseInput): Promise<RoverStateSnapshot>
  setHeadPosition(x: number, y: number, z: number): void
  loadMonitorVideo(url: string): Promise<void>
  playHeadAudio(source: string | { durationMs?: number }): Promise<void>
  captureRoverCamera(): { dataUrl: string, roverView: RoverView }
}

declare global {
  interface Window {
    readonly __ROVER_SIM__: SimApi
  }
}

function snapshot({ sim, audio, getState, getInputMode, getVoiceDirection, getSensor }: SimContext) {
  const pose = { ...getState().pose }
  return {
    pose,
    ...edgeDistances(pose),
    fallen: pose.fallen,
    ...(pose.fallEdge && { fallEdge: pose.fallEdge }),
    roverView: sim.getRoverView(),
    voiceDirection: getVoiceDirection(),
    sensor: getSensor(),
    audio: {
      headRms: audio.headLevel,
      virtualMicRms: audio.virtualMicLevel,
      inputMode: getInputMode(),
    },
    headPosition: { ...sim.headPosition },
  }
}

function mediaUrl(value: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('媒体地址无效')
  const url = new URL(value, location.href)
  if (url.origin !== location.origin || !['http:', 'https:', 'blob:'].includes(url.protocol) ||
      url.username || url.password) throw new Error('仅支持同源媒体')
  return url.href
}

function capture(sim: RoverSimulator) {
  const canvas = sim.getCameraCanvas()
  if (!canvas) throw new Error('虚拟前摄尚未就绪')
  const frame = encodeCameraJpeg(canvas, true)
  if (!frame) throw new Error('虚拟前摄画面压缩失败')
  return { dataUrl: 'data:image/jpeg;base64,' + frame.data, roverView: sim.getRoverView() }
}

function isTraceEvent(event: unknown): event is SimTraceEvent {
  return isRecord(event) && typeof event.type === 'string' && Number.isFinite(event.timestamp_ms)
}

const traceEncoder = new TextEncoder()

export function serializeClientTrace(event: ClientTrace) {
  const message = { type: 'client_trace', event }
  let json = JSON.stringify(message)
  // 以转义后的 UTF-8 字节数为准。仅缩短长字符串，不改原事件或拆开代理对。
  for (let limit = 64 * 1024; traceEncoder.encode(json).length > 200 * 1024; limit /= 2) {
    if (limit < 256) return
    json = JSON.stringify(message, (_, value) => typeof value === 'string' && value.length > limit
      ? value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '') + '…[已截断]' : value)
  }
  return json
}

function post(path: 'pose' | 'trace', body: string, signal = AbortSignal.timeout(3000)) {
  return fetch('/api/sim/' + path, {
    method: 'POST', mode: 'same-origin', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json' }, body,
  })
}

export function installSimApi(context: SimContext) {
  const { sim, audio, getInputMode, getState } = context
  const poseChecks = new Set<() => void>()
  let trace: SimTraceEvent[] = []
  let mockConfirmed = false
  let frameNo = 0
  let clearVersion = 0
  let pending = Promise.resolve()

  async function setRoverPose(input: SimPoseInput): Promise<RoverStateSnapshot> {
    const before = getState().epoch
    const res = await post('pose', JSON.stringify(input))
    const result = await res.json()
    if (!res.ok) throw new Error('设置模拟位姿失败（' + (result.error ?? res.status) + '）')
    const epoch = result.epoch
    if (!Number.isSafeInteger(epoch) || epoch <= before) throw new Error('模拟位姿版本无效')

    // 只认主界面应用过的状态。广播和 HTTP 回执可能以任意顺序到达。
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        poseChecks.delete(check)
        reject(new Error('等待模拟位姿同步超时'))
      }, 3000)
      function check() {
        const current = getState()
        if (current.epoch < epoch) return
        clearTimeout(timer)
        poseChecks.delete(check)
        if (current.epoch === epoch) resolve(current)
        else reject(new Error('模拟位姿已被后续操作更新'))
      }
      poseChecks.add(check)
      check()
    })
  }

  // 同一页的旧帧必须先于清空到达，后续帧排在清空之后。调试请求不阻塞控制通道。
  function enqueue(write: () => Promise<void>) {
    const done = pending.then(write)
    pending = done.catch(() => {})
    return done
  }

  async function clearTrace() {
    const message = '仅 mock 模式可清空仿真记录'
    if (!mockConfirmed) throw new Error(message)
    return enqueue(async () => {
      if (!mockConfirmed) throw new Error(message)
      const version = clearVersion
      const res = await fetch('/api/sim/trace', {
        method: 'DELETE', mode: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(3000),
      })
      if (!res.ok) throw new Error('清空仿真记录失败')
      // 清空广播或重连同步可能先于 HTTP 回执，不能再覆盖最新的时间线。
      if (version === clearVersion) trace.length = 0
    })
  }

  function onMessage(msg: unknown) {
    if (!isRecord(msg)) return
    if (msg.type === 'hello') mockConfirmed = isRecord(msg.health) && msg.health.roverMode === 'mock'
    // main.ts 在 onMessage 返回后才应用本次广播。
    if (msg.type === 'state' || msg.type === 'hello' || msg.type === 'event') {
      for (const check of poseChecks) queueMicrotask(check)
    }
    if (msg.type === 'sim_trace_sync' && Array.isArray(msg.events) && msg.events.every(isTraceEvent)) {
      clearVersion++
      trace = msg.events.slice(-SIM_TRACE_LIMIT)
    } else if (msg.type === 'sim_trace_clear') {
      clearVersion++
      trace.length = 0
    } else if (msg.type === 'sim_trace' && isTraceEvent(msg.event)) {
      appendTrace(trace, msg.event)
    }
  }

  function onVideoFrame(bytes: number, sensor: SensorSnapshot) {
    try {
      if (!mockConfirmed || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes >= 46 * 1024) return
      const timestamp_ms = performance.timeOrigin + performance.now()
      const roverView = getInputMode() === 'virtual' ? sim.getRoverView() : undefined
      const body = JSON.stringify({ frameNo: ++frameNo, bytes, roverView, sensor, timestamp_ms })
      const signal = AbortSignal.timeout(3000)
      // 只上传帧元数据，本地统一从 WebSocket 收取，避免重复计数。
      void enqueue(async () => {
        if (mockConfirmed && !signal.aborted) await post('trace', body, signal)
      })
    } catch {
      // 观测失败不能中断视频发送或通话。
    }
  }

  const api: SimApi = {
    getSnapshot: () => snapshot(context),
    getTrace: () => structuredClone(trace),
    clearTrace,
    setRoverPose,
    setHeadPosition: (x, y, z) => sim.setHeadPosition(x, y, z),
    loadMonitorVideo: async url => sim.loadMonitorVideo(mediaUrl(url)),
    playHeadAudio: async source => audio.playHeadAudio(typeof source === 'string' ? mediaUrl(source) : source),
    captureRoverCamera: () => capture(sim),
  }
  Object.defineProperty(window, '__ROVER_SIM__', { value: Object.freeze(api), enumerable: true })
  return { onMessage, onVideoFrame }
}
