import {
  GoogleGenAI,
  InteractionWebRTCTransport,
  type InteractionWebRTCConnection,
  type ClientEvent,
} from '@google/genai'
import { isGeminiVoice, isRecord, validateTool, type ClientTrace, type GeminiModel, type GeminiVoice, type LiveProvider, type ToolResult, type VoiceDirection } from '../shared/protocol.ts'
import { sensorSnapshot, type SensorSnapshot } from '../shared/sensor.ts'
import { CameraCompass } from './camera-compass.ts'
import { encodeSensorJpeg, JPEG_HEIGHT, JPEG_WIDTH, paintSensorCanvas, VIDEO_HEIGHT, VIDEO_WIDTH } from './camera-jpeg.ts'
import { createDryRunPeer } from './dry-run-peer.ts'
import { connectFailure, LiveDiagnostics } from './live-diagnostics.ts'
import { OpenAILiveConnection } from './openai-client.ts'
import { StereoVoiceAnalyser } from './sound-localization.ts'
import type { SpatialAudioEngine } from './spatial-audio.ts'

export type LiveSessionState = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'mock'

export interface GeminiClientCallbacks {
  getEpoch: () => number
  getMouthOpen?: () => number
  onTrace?: (event: ClientTrace) => void
  executeTool: (
    callId: string,
    name: string,
    args: Record<string, unknown>,
    epoch: number,
  ) => Promise<ToolResult>
  finalizeTool?: (reply: ToolResult) => Record<string, unknown>
  onCameraEnded: () => void
  onCameraChanged?: (enabled: boolean) => void
  getSensor?: () => SensorSnapshot
  onDeviceVoiceLost?: () => void
  getHeading?: (confirmed?: ToolResult) => number
  onVideoFrame?: (bytes: number, sensor: SensorSnapshot) => void
  onModelSpeechStart: () => void
  onPlaybackBlocked?: (blocked: boolean) => void
  onWarning?: (reason: 'tools_unavailable' | 'close_unconfirmed') => void
  onUnexpectedDisconnect?: (reason: string) => void
  onMicSilent?: (silent: boolean) => void
  onRemoteStream: (stream: MediaStream | null, audioEl: HTMLAudioElement | null) => void
  onStateChange: (state: LiveSessionState) => void
}

type Credentials = { interactionId: string, authToken: string } | { provider: 'openai', sessionId: string }
type Fields = Record<string, unknown>
type PendingCall = { id?: string, name?: string, args: Fields, fragments: string }
type FunctionResultEvent = Extract<ClientEvent, { event_type: 'function_result' }>

function collectStep(steps: Map<number, PendingCall>, event: Fields) {
  const index = typeof event.index === 'number' ? event.index : -1
  if (event.event_type === 'step.start') steps.delete(index)
  if (event.event_type === 'step.stop') {
    const call = steps.get(index)
    steps.delete(index)
    return call
  }
  const delta = isRecord(event.delta) ? event.delta : undefined
  const step = isRecord(event.step) ? event.step : isRecord(delta?.step) ? delta.step : delta
  let call = steps.get(index)
  if (step?.type === 'function_call' && !call) {
    call = { args: {}, fragments: '' }
    steps.set(index, call)
  }
  if (!call) return
  for (const part of new Set([step, delta])) {
    if (!part) continue
    const id = part.call_id ?? (part.type === 'function_call' ? part.id : undefined)
    if (typeof id === 'string' && id.trim()) call.id = id
    if (typeof part.name === 'string') call.name = part.name
    const args = part.arguments ?? part.args
    if (typeof args === 'string') call.fragments += args
    else if (isRecord(args)) call.args = { ...call.args, ...args }
  }
}

type VirtualInput = { audio: SpatialAudioEngine, getCameraCanvas: () => HTMLCanvasElement | null }

const COMPLETE_TIMEOUT_MS = 1200
const CONNECT_TIMEOUT_MS = 30_000
const VIDEO_INTERVAL_MS = 1000
const RTC_PUMP_INTERVAL_MS = 250
const VIRTUAL_RETRY_MS = 200
const MAX_MISSED_FRAMES = 3
const HAVE_CURRENT_DATA = typeof HTMLMediaElement === 'undefined' ? 2 : HTMLMediaElement.HAVE_CURRENT_DATA
const END_STATUSES = new Set(['idle', 'completed', 'cancelled', 'canceled'])

// SDK 运行时还接受美式拼写 canceled。
const TERMINAL_EVENTS = new Set(['interaction.completed', 'interaction.cancelled', 'interaction.canceled'])
// SDK 3.11.1 的 failProtocol 固定消息，仅在本地精确匹配。
const PROTOCOL_ERRORS = new Set([
  'Live interaction server events must have an event_type.',
  'Live interaction server frames must contain UTF-8 JSON text.',
  'Live interaction server frames must contain valid JSON.',
])

function compactMediaParts(parts: unknown[]): unknown[] {
  let changed = false
  const next = parts.map(part => {
    if (isRecord(part) && part.type === 'image' && typeof part.data === 'string' && part.data.length > 256) {
      changed = true
      return { ...part, data: { base64Length: part.data.length } }
    }
    return part
  })
  return changed ? next : parts
}

function compactEventForTrace(event: Fields): Fields {
  const content = Array.isArray(event.content) ? compactMediaParts(event.content) : event.content
  if (content === event.content) return event
  return { ...event, content }
}

function stopTracks(stream: MediaStream | null): void {
  for (const track of stream?.getTracks() ?? []) track.stop()
}

async function revoke(credentials: Credentials): Promise<boolean> {
  try {
    const response = await fetch('/api/session/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(credentials),
      keepalive: true,
      // OpenAI 旁路关闭最多等待 10 秒，为本地响应留出余量。
      signal: AbortSignal.timeout('sessionId' in credentials ? 15_000 : 5000),
    })
    if (!response.ok) throw new Error()
    const result: unknown = await response.json()
    if (!isRecord(result) || result.revoked !== true) throw new Error()
    console.info('sessionId' in credentials ? 'OpenAI 会话已撤销' : '通话临时凭证已撤销')
    return true
  } catch {
    // 响应或异常可能含有凭证，不输出原文。
    console.warn('sessionId' in credentials ? '未能确认 OpenAI 会话已撤销' : '未能确认通话临时凭证已撤销')
    return false
  }
}

// SDK 的 complete 只发送请求。沿用唯一的接收循环等待确认，超时强制释放通道。
async function completeSession(session: InteractionWebRTCConnection, received: Promise<boolean>): Promise<void> {
  let timer: number | undefined
  try {
    const timeout = new Promise<boolean>(resolve => {
      timer = window.setTimeout(() => resolve(false), COMPLETE_TIMEOUT_MS)
    })
    const confirmed = await Promise.race([session.complete().then(() => received), timeout])
    if (!confirmed) console.warn('未收到通话结束确认，已关闭连接')
  } catch {
    console.warn('通话结束请求发送失败，已关闭连接')
  } finally {
    window.clearTimeout(timer)
    session.detach()
    session.transport.close()
  }
}

export class GeminiLiveClient {
  private readonly callbacks: GeminiClientCallbacks
  private readonly audioElement: HTMLAudioElement

  private state: LiveSessionState = 'idle'
  private generation = 0
  private closing: Promise<void> | null = null
  private diagnostics?: LiveDiagnostics
  private session: InteractionWebRTCConnection | null = null
  private openai: OpenAILiveConnection | null = null
  private completing: InteractionWebRTCConnection | null = null
  private receiving: Promise<boolean> | null = null
  private transport: InteractionWebRTCTransport | null = null
  private firstPlayActive: boolean | null = null
  private playAttempt = 0
  private playRejected = false
  private playbackBlocked = false
  private sessionInfo?: { dryRun?: boolean, dryRunDuplex?: boolean, model?: string }
  private startupWakeSent = false
  private serverConnected = false
  private firstFrameSent = false
  private firstFrameData: string | null = null
  private dryRunPeer: ReturnType<typeof createDryRunPeer> | null = null
  private credentials: Credentials | null = null
  private expiresAt = Infinity
  private expiryTimer?: number

  private virtual?: VirtualInput
  private micStream: MediaStream | null = null
  private muted = false
  private cameraGeneration = 0
  private cameraRequested = true
  private cameraEnabled = false
  private cameraStream: MediaStream | null = null
  private cameraVideo: HTMLVideoElement | null = null
  private cameraCanvas: HTMLCanvasElement | null = null
  private rtcVideoCanvas: HTMLCanvasElement | null = null
  private rtcVideoStream: MediaStream | null = null
  private rtcVideoTrack: MediaStreamTrack | null = null
  private rtcPumpTimer: number | null = null
  private pendingCameraError = false
  private compass?: CameraCompass
  private cameraTimer: number | null = null
  private lastFrameSentAt = -Infinity
  private activeMotions = 0
  private missedFrames: number | null = null

  // 同一通话跨连接复用结果，null 表示动作尚未完成。
  private readonly callResults = new Map<string, FunctionResultEvent | null>()
  private readonly pendingResults = new Set<FunctionResultEvent>()
  private readonly transcripts = new Map<string, {
    source: 'user' | 'model', text: string, interim: string, traceId: string
  }>()

  private meterContext: AudioContext | null = null
  private deviceAnalyser?: StereoVoiceAnalyser
  private deviceStereo = false
  private deviceSampleAfter = 0
  private meterFrame = 0
  private silentSince: number | null = null
  private micSilent = false

  constructor(audioElement: HTMLAudioElement, callbacks: GeminiClientCallbacks) {
    this.audioElement = audioElement
    this.callbacks = callbacks
  }

  get currentState(): LiveSessionState {
    return this.state
  }

  public get deviceVoiceDirection(): VoiceDirection | undefined {
    return this.activeDeviceAnalyser()?.snapshot()
  }

  private readSensor() {
    // 定时画面或节流尾帧可能早于下一次轮询，先核对设备是否仍为双声道。
    this.activeDeviceAnalyser()
    return this.callbacks.getSensor?.()
  }

  private activeDeviceAnalyser(): StereoVoiceAnalyser | undefined {
    if (!this.deviceAnalyser || this.muted) return
    // 工具回执可能先于下一次采样读取方位，读写两处都要检查设备是否仍为双声道。
    const track = this.micStream?.getAudioTracks()[0]
    const stereo = track?.getSettings?.().channelCount === 2 && !track.muted &&
      track.enabled !== false && track.readyState !== 'ended'
    if (stereo !== this.deviceStereo) {
      this.deviceStereo = stereo
      this.resetDeviceDirection()
      if (!stereo) this.callbacks.onDeviceVoiceLost?.()
    }
    return stereo ? this.deviceAnalyser : undefined
  }

  get isMuted(): boolean {
    return this.muted
  }

  get isCameraOn(): boolean {
    return this.cameraEnabled
  }

  get firstRemotePlayUserActive(): boolean | null {
    return this.firstPlayActive
  }

  private get isDuplexModel(): boolean {
    return this.sessionInfo?.model === 'gemini-live-duplex-1'
  }

  private get supportsStartupWake(): boolean {
    return Boolean(this.sessionInfo && !this.sessionInfo.dryRun && !this.isDuplexModel)
  }

  private get connection() {
    return this.session ?? this.openai
  }

  private get peerConnection() {
    return this.transport?.peerConnection ?? this.openai?.peer
  }

  async getInboundAudioStats(): Promise<{ packetsReceived: number, totalAudioEnergy: number }> {
    const stats = { packetsReceived: 0, totalAudioEnergy: 0 }
    const pc = this.peerConnection
    if (!pc) return stats
    try {
      const report = await pc.getStats()
      if (pc !== this.peerConnection) return stats
      report.forEach(entry => {
        if (entry.type !== 'inbound-rtp' || (entry.kind ?? entry.mediaType) !== 'audio') return
        if (Number.isFinite(entry.packetsReceived)) stats.packetsReceived += entry.packetsReceived
        if (Number.isFinite(entry.totalAudioEnergy)) stats.totalAudioEnergy += entry.totalAudioEnergy
      })
    } catch {
      // 换连或挂断期间可能无法读取统计，不暴露原始报告或异常。
    }
    return stats
  }

  private trace(event: ClientTrace): void {
    try {
      this.callbacks.onTrace?.(event)
    } catch {
      // 记录失败不能阻止停车。
    }
  }

  private unhandledEvent(type: string): void {
    const event_type = type
    console.warn('[Grace]', '未处理服务端事件', event_type)
    this.trace({ type: 'unhandled_server_event', event_type })
  }

  preparePlayback(): void {
    this.audioElement.muted = false
    if (this.audioElement.srcObject) void this.playRemoteAudio()
    else void this.audioElement.play().catch(() => {})
  }

  private async playRemoteAudio(): Promise<void> {
    const audio = this.audioElement
    const source = audio.srcObject
    if (!source || !('getAudioTracks' in source) || !source.getAudioTracks().length) return
    const attempt = ++this.playAttempt
    if (this.firstPlayActive === null) this.firstPlayActive = navigator.userActivation?.isActive ?? null
    try {
      const playing = audio.play()
      console.info('[Grace]', '已请求播放远端音频')
      await playing
    } catch {
      if (attempt !== this.playAttempt || audio.srcObject !== source) return
      this.playRejected = true
      this.syncPlaybackBlocked()
      return
    }
    if (attempt === this.playAttempt && audio.srcObject === source) this.onRemotePlaying()
  }

  private readonly onRemotePlaying = () => {
    this.playRejected = false
    this.syncPlaybackBlocked()
  }

  private readonly retryPlayback = () => {
    if (this.playbackBlocked && this.state === 'live' && this.connection) void this.playRemoteAudio()
  }

  private syncPlaybackBlocked(): void {
    const blocked = this.playRejected && this.state === 'live' && !!this.connection &&
      !!this.audioElement.srcObject && this.audioElement.paused
    if (blocked === this.playbackBlocked) return
    this.playbackBlocked = blocked
    if (blocked) {
      window.addEventListener('click', this.retryPlayback, true)
      this.audioElement.addEventListener('playing', this.onRemotePlaying)
    } else {
      window.removeEventListener('click', this.retryPlayback, true)
      this.audioElement.removeEventListener('playing', this.onRemotePlaying)
    }
    this.callbacks.onPlaybackBlocked?.(blocked)
  }

  resetDeviceDirection(): void {
    this.deviceAnalyser?.reset()
    // 等设备分析器的采样窗口完全换新，避免把残留波形标成新方向。
    if (this.meterContext) this.deviceSampleAfter = this.meterContext.currentTime + 2048 / this.meterContext.sampleRate
  }

  resetCompass(): void {
    this.compass = new CameraCompass(!!this.virtual)
    this.compass.centerAt(this.callbacks.getHeading?.())
  }

  observeVoice(sample: VoiceDirection): void {
    this.compass?.observeVoice(sample, this.currentHeading())
  }

  async start(inputMode: 'virtual' | 'device' = 'device', virtual?: VirtualInput,
    provider: LiveProvider = 'gemini', geminiModel?: GeminiModel, geminiVoice?: GeminiVoice): Promise<{ configured: boolean }> {
    if (this.closing || (this.state !== 'idle' && this.state !== 'mock')) return { configured: true }
    if (inputMode === 'virtual' && !virtual) throw new Error('缺少仿真音视频输入')
    this.virtual = inputMode === 'virtual' ? virtual : undefined
    // 每次拨号默认启用视频。保留用户在拨号前主动选择的静音。
    this.cameraRequested = true
    this.pendingCameraError = false
    this.lastFrameSentAt = -Infinity
    this.activeMotions = 0
    this.resetCompass()
    this.startupWakeSent = false

    const generation = ++this.generation
    const diagnostics = new LiveDiagnostics(this.audioElement, this.callbacks.getMouthOpen)
    this.diagnostics = diagnostics
    this.audioElement.muted = false
    this.firstPlayActive = null
    this.callResults.clear()
    this.pendingResults.clear()
    this.setState('connecting')

    let stage: 'session' | 'microphone' | 'sdp' = 'session'
    try {
      if (provider === 'gemini') {
        const voice = isGeminiVoice(geminiVoice) ? geminiVoice : undefined
        const info = await this.requestSession(diagnostics, {
          ...(geminiModel !== undefined && { model: geminiModel }),
          ...(voice !== undefined && { voice }),
        })
        if (info.configured === false && info.mode === 'mock') {
          if (generation !== this.generation) return { configured: true }
          this.diagnostics = undefined
          this.setState('mock')
          return { configured: false }
        }
        const { interactionId, authToken } = info
        if (info.configured !== true || typeof interactionId !== 'string' || !interactionId ||
            typeof authToken !== 'string' || !authToken) throw new Error('会话凭证无效')
        const credentials = { interactionId, authToken }
        if (generation !== this.generation) {
          await revoke(credentials)
          return { configured: true }
        }
        this.credentials = credentials
        if (info.dryRun !== undefined && typeof info.dryRun !== 'boolean') throw new Error('会话模式无效')
        const model = typeof info.model === 'string' && info.model.trim() ? info.model.trim() : geminiModel
        this.sessionInfo = {
          dryRun: info.dryRun === true,
          dryRunDuplex: info.dryRunDuplex === true,
          ...(model !== undefined && { model }),
        }
        this.setExpiry(info.expiresAt, generation)
      }

      stage = 'microphone'
      const mic = this.virtual
        ? await this.virtual.audio.createMicStream()
        : await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: { ideal: 2 }, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            video: false,
          })
      if (generation !== this.generation) {
        stopTracks(mic)
        return { configured: true }
      }
      this.micStream = mic
      this.setMuted(this.muted)
      const track = mic.getAudioTracks()[0]
      if (track) diagnostics.start(inputMode, track)
      if (!track || track.readyState === 'ended') throw new Error('麦克风不可用')
      track.addEventListener('ended', () => {
        if (this.micStream === mic) void this.disconnect('mic_ended')
      }, { once: true })
      this.startLevelMonitor(mic)
      stage = 'sdp'
      if (provider === 'openai') await this.connectOpenAI(mic, diagnostics, generation)
      else await this.connectWebRTC()
      return { configured: true }
    } catch (error) {
      if (generation !== this.generation) return { configured: true }
      await this.disconnect(diagnostics.signalingFailure ?? connectFailure(error, stage))
      throw error
    }
  }

  private async requestSession(
    diagnostics: LiveDiagnostics,
    request: { model?: GeminiModel, voice?: GeminiVoice } | { provider: 'openai', offerSdp: string },
  ) {
    // 即使本地已挂断也读完签发响应，以便撤销迟到的凭证。
    const openai = 'offerSdp' in request
    const exchange = openai ? diagnostics.observeSdp(fetch) : fetch
    const response = await exchange('/api/session', {
      method: 'POST', redirect: 'error', mode: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callId: diagnostics.callId, ...request }),
      signal: AbortSignal.timeout(openai ? 15_000 : CONNECT_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error('会话创建失败')
    const info: unknown = await response.json()
    if (!isRecord(info)) throw new Error('会话响应无效')
    return info
  }

  private setExpiry(expiresAt: unknown, generation: number): void {
    if (expiresAt === null) return
    if (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))) {
      throw new Error('凭证有效期无效')
    }
    this.expiresAt = Date.parse(expiresAt)
    this.checkExpiry()
    this.scheduleExpiry(generation)
  }

  private checkExpiry(): void {
    if (Date.now() >= this.expiresAt) throw new Error('临时凭证已过期，请重新开始通话')
  }

  private scheduleExpiry(generation: number): void {
    this.expiryTimer = window.setTimeout(() => {
      if (generation !== this.generation) return
      if (Date.now() >= this.expiresAt) void this.disconnect('token_expired')
      else this.scheduleExpiry(generation)
    }, Math.min(this.expiresAt - Date.now(), 2_147_483_647))
  }

  setMuted(muted: boolean): void {
    if (muted !== this.muted) this.resetDeviceDirection()
    this.muted = muted
    if (muted) this.clearMicSilence()
    for (const track of this.micStream?.getAudioTracks() ?? []) track.enabled = !muted
    this.transport?.setAudioEnabled(!muted)
  }

  notifyVoiceChanged(): void {
    if (this.state !== 'live') return
    if (this.openai) this.openai.notifyVoiceChanged()
    else if (this.cameraEnabled && this.cameraCanvas) this.scheduleVideoFrame()
  }

  async setCameraEnabled(enabled: boolean): Promise<boolean> {
    this.cameraRequested = enabled
    if (!enabled) {
      this.stopCameraCapture()
      return false
    }
    if (this.state !== 'live' || !this.connection) return false
    if (this.cameraEnabled) return true

    const generation = ++this.cameraGeneration
    if (this.rtcVideoTrack) {
      const callGeneration = this.generation
      if (!this.virtual) {
        const hasLiveCamera = this.cameraStream?.getVideoTracks().some(t => t.readyState === 'live') && !!this.cameraVideo
        if (!hasLiveCamera) {
          try {
            await this.openDeviceCamera(callGeneration, generation)
          } catch {
            if (generation === this.cameraGeneration) {
              this.cameraRequested = false
              this.stopCameraCapture('error')
            }
            return false
          }
          if (generation !== this.cameraGeneration || callGeneration !== this.generation || !this.rtcVideoTrack) {
            return false
          }
        }
      }
      this.cameraEnabled = true
      this.missedFrames = null
      this.transport?.setVideoEnabled(true)
      if (this.rtcVideoCanvas && this.paintCurrentRtcFrame(this.rtcVideoCanvas)) {
        this.requestRtcVideoFrame()
      }
      this.startRtcPump()
      this.scheduleVideoFrame(0)
      this.callbacks.onCameraChanged?.(true)
      return true
    }

    this.cameraEnabled = true
    await this.openCamera(generation)
    if (generation === this.cameraGeneration) this.callbacks.onCameraChanged?.(true)
    return this.cameraEnabled
  }

  private async openDeviceCamera(callGeneration: number, cameraGeneration?: number): Promise<void> {
    const stale = () => callGeneration !== this.generation ||
      (cameraGeneration !== undefined && cameraGeneration !== this.cameraGeneration)
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'user' },
        width: { ideal: VIDEO_WIDTH },
        height: { ideal: VIDEO_HEIGHT },
        frameRate: { ideal: 5, max: 15 },
      },
      audio: false,
    })
    if (stale()) {
      stopTracks(stream)
      return
    }
    const track = stream.getVideoTracks()[0]
    if (!track || track.readyState === 'ended') {
      stopTracks(stream)
      throw new Error('摄像头不可用')
    }
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.srcObject = stream
    try {
      await video.play()
    } catch (error) {
      video.srcObject = null
      stopTracks(stream)
      throw error
    }
    if (stale()) {
      video.srcObject = null
      stopTracks(stream)
      return
    }
    this.cameraStream = stream
    this.cameraVideo = video
    track.addEventListener?.('ended', () => {
      if (this.cameraStream === stream) this.stopCameraCapture('error')
    }, { once: true })
  }

  private combineMediaStream(mic: MediaStream, videoTrack: MediaStreamTrack): MediaStream {
    const audioTracks = mic.getAudioTracks()
    const tracks = [...audioTracks, videoTrack]
    if (typeof MediaStream === 'function') return new MediaStream(tracks)
    return {
      getTracks: () => [...tracks],
      getAudioTracks: () => [...audioTracks],
      getVideoTracks: () => [videoTrack],
    } as unknown as MediaStream
  }

  private requestRtcVideoFrame(): void {
    (this.rtcVideoTrack as (MediaStreamTrack & { requestFrame?: () => void }) | null)?.requestFrame?.()
  }

  private getVideoSource(): HTMLCanvasElement | HTMLVideoElement | null {
    if (this.virtual) return this.virtual.getCameraCanvas()
    const video = this.cameraVideo
    return video && video.readyState >= HAVE_CURRENT_DATA &&
      video.videoWidth !== 0 && video.videoHeight !== 0 ? video : null
  }

  private paintCurrentRtcFrame(canvas: HTMLCanvasElement): boolean {
    try {
      const source = this.getVideoSource()
      if (!source) return false
      const sensor = this.readSensor() ?? sensorSnapshot(undefined, 0, 0, 0, false)
      const heading = this.callbacks.getHeading?.() ?? sensor.head_deg
      return paintSensorCanvas(source, canvas, !!this.virtual, sensor, this.compass, heading)
    } catch {
      return false
    }
  }

  private createJpegCanvas(): HTMLCanvasElement {
    const canvas = document.createElement('canvas')
    canvas.width = JPEG_WIDTH
    canvas.height = JPEG_HEIGHT
    return canvas
  }

  private startRtcPump(): void {
    this.stopRtcPump()
    if (!this.rtcVideoTrack || !this.rtcVideoCanvas || !this.cameraEnabled || this.state !== 'live') return
    const generation = this.generation
    const cameraGeneration = this.cameraGeneration
    this.rtcPumpTimer = window.setInterval(() => {
      if (generation !== this.generation || cameraGeneration !== this.cameraGeneration ||
          !this.rtcVideoTrack || !this.rtcVideoCanvas || !this.cameraEnabled || this.state !== 'live') {
        this.stopRtcPump()
        return
      }
      if (this.paintCurrentRtcFrame(this.rtcVideoCanvas)) this.requestRtcVideoFrame()
    }, RTC_PUMP_INTERVAL_MS)
  }

  private stopRtcPump(): void {
    if (this.rtcPumpTimer !== null) {
      window.clearInterval(this.rtcPumpTimer)
      this.rtcPumpTimer = null
    }
  }

  private async openCamera(generation: number): Promise<void> {
    const openai = this.openai
    try {
      if (openai && !openai.canShareVideo) throw new Error('视频轨不可用')
      if (this.virtual && !openai) {
        this.startVideoFrames()
        return
      }
      const canvasSource = this.virtual?.getCameraCanvas()
      if (this.virtual && !canvasSource) {
        // 仿真前摄可能晚于音频初始化。等待期间不请求设备权限，也不阻塞相机开关。
        this.scheduleCamera(VIRTUAL_RETRY_MS, () => { void this.openCamera(generation) })
        return
      }
      const stream = canvasSource ? canvasSource.captureStream(5) : await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'user' },
          width: { ideal: VIDEO_WIDTH },
          height: { ideal: VIDEO_HEIGHT },
          frameRate: openai ? { ideal: 15, max: 30 } : { ideal: 1, max: 1 },
        },
        audio: false,
      })
      if (generation !== this.cameraGeneration) {
        stopTracks(stream)
        return
      }

      this.cameraStream = stream
      const track = stream.getVideoTracks()[0]
      if (!track || track.readyState === 'ended') throw new Error('摄像头不可用')
      track.addEventListener('ended', () => {
        if (this.cameraStream === stream) this.stopCameraCapture('error')
      }, { once: true })
      if (openai) {
        await openai.shareVideo(track)
        if (generation !== this.cameraGeneration) return
        if (track.readyState !== 'live') throw new Error('摄像头已关闭')
        if (!this.activeMotions && !track.muted) this.compass?.update(this.currentHeading())
        if (canvasSource) this.refreshVirtualVideo(canvasSource)
        return
      }
      const video = document.createElement('video')
      this.cameraVideo = video
      video.muted = true
      video.playsInline = true
      video.srcObject = stream
      await video.play()
      if (generation === this.cameraGeneration) this.startVideoFrames()
    } catch {
      if (generation === this.cameraGeneration) this.stopCameraCapture('error')
    }
  }

  stop(reason: 'user_hangup' | 'control_lost' = 'user_hangup'): Promise<void> {
    return this.finish(reason, true)
  }

  private disconnect(reason: string): Promise<void> {
    if (this.closing) return this.closing
    const audioMuted = this.audioElement.muted
    if (Date.now() >= this.expiresAt) reason = 'token_expired'
    if (!reason.startsWith('server_terminal:')) console.info('[Grace]', 'WebRTC 连接错误')
    return this.finish(reason, false, audioMuted)
  }

  private finish(reason: string, graceful: boolean, audioMuted = this.audioElement.muted): Promise<void> {
    if (this.closing) return this.closing
    const wasLive = this.state === 'live' || this.state === 'reconnecting'
    ++this.generation
    window.clearTimeout(this.expiryTimer)
    this.expiresAt = Infinity
    const { credentials, session, receiving, transport, diagnostics, openai } = this
    const finalStats = diagnostics?.detach(audioMuted)
    this.clearMicSilence()
    const canComplete = graceful && session !== null && receiving !== null
    // 正常挂断时保留本地对端，等结束确认或超时后再关闭。
    const peer = canComplete ? this.dryRunPeer : null
    if (canComplete) this.dryRunPeer = null
    this.credentials = null
    this.openai = null
    this.session = null
    this.receiving = null
    this.transport = null
    this.releaseMedia(transport)
    this.sessionInfo = undefined
    this.stopLevelMonitor()
    this.virtual = undefined
    const mic = this.micStream
    this.micStream = null
    stopTracks(mic)
    // 旧音轨关闭后再恢复下一通话的默认值，换连不经过这里。
    this.muted = false

    let completion = openai?.close(graceful, COMPLETE_TIMEOUT_MS)
    if (canComplete) {
      this.completing = session
      completion = completeSession(session, receiving).finally(() => {
        this.completing = null
        peer?.close()
      })
    } else {
      session?.detach()
      // 握手过程中还没有 session，但 transport 已持有连接和 SDP 请求。
      transport?.close()
    }
    if (diagnostics) {
      void Promise.all([finalStats, completion]).then(() => diagnostics.end(reason))
    }
    this.closing = Promise.all([completion, credentials && revoke(credentials)]).then(([, revoked]) => {
      // 即使收到了 session.closed，仍须确认服务端撤销结果。
      if (openai && revoked === false) this.callbacks.onWarning?.('close_unconfirmed')
      this.diagnostics = undefined
      this.closing = null
      this.setState('idle')
    })
    if (wasLive && reason !== 'user_hangup') this.callbacks.onUnexpectedDisconnect?.(reason)
    return this.closing
  }

  private releaseMedia(transport: InteractionWebRTCTransport | null): void {
    this.activeMotions = 0
    this.flushTranscripts()
    ++this.playAttempt
    this.playRejected = false
    this.syncPlaybackBlocked()
    // 先解除旧连接对共享播放元素的引用，避免迟到音轨或关闭回调覆盖新会话。
    transport?.setAudioElement(null)
    const peer = this.dryRunPeer
    this.dryRunPeer = null
    peer?.close()
    if (transport) console.info('[Grace]', 'WebRTC 连接断开')
    this.stopRtcPump()
    const rtcStream = this.rtcVideoStream
    const rtcTrack = this.rtcVideoTrack
    this.rtcVideoStream = null
    this.rtcVideoTrack = null
    this.rtcVideoCanvas = null
    this.pendingCameraError = false
    const rtcTracks = new Set<MediaStreamTrack>([
      ...(rtcStream?.getTracks?.() ?? []),
      ...(rtcTrack ? [rtcTrack] : []),
    ])
    for (const track of rtcTracks) track.stop()
    this.stopCameraCapture()
    this.audioElement.srcObject = null
    this.callbacks.onRemoteStream(null, this.audioElement)
  }

  private setState(next: LiveSessionState): void {
    this.state = next
    this.callbacks.onStateChange(next)
  }

  private async connectOpenAI(mic: MediaStream, diagnostics: LiveDiagnostics, generation: number): Promise<void> {
    const connection = new OpenAILiveConnection(diagnostics, {
      exchange: async offer => {
        const info = await this.requestSession(diagnostics, { provider: 'openai', offerSdp: offer }).catch(error => {
          if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
            this.callbacks.onWarning?.('close_unconfirmed')
          }
          throw error
        })
        const { sessionId, answerSdp } = info
        if (info.provider !== 'openai' || typeof sessionId !== 'string' || !sessionId.trim()) {
          throw new Error('OpenAI 会话标识无效')
        }
        const credentials = { provider: 'openai' as const, sessionId }
        if (generation !== this.generation) {
          if (!await revoke(credentials)) this.callbacks.onWarning?.('close_unconfirmed')
          throw new Error('通话已结束')
        }
        this.credentials = credentials
        if (info.configured !== true || info.mode !== 'live' || typeof answerSdp !== 'string' || !answerSdp.trim()) {
          throw new Error('OpenAI 会话响应无效')
        }
        this.setExpiry(info.expiresAt, generation)
        return answerSdp
      },
      remote: stream => {
        this.audioElement.srcObject = stream
        void this.playRemoteAudio()
        this.callbacks.onRemoteStream(stream, this.audioElement)
      },
      disconnect: reason => { void this.disconnect(reason) },
      toolsUnavailable: () => this.callbacks.onWarning?.('tools_unavailable'),
      getSensor: () => {
        if (generation !== this.generation || this.state !== 'live' || Date.now() >= this.expiresAt) return
        const sensor = this.readSensor()
        if (!sensor || !this.compass) return
        const heading = this.callbacks.getHeading?.() ?? sensor.head_deg
        return { sensor, reading: this.compass.spatialState(heading, sensor.voice) }
      },
      trace: event => this.trace(event),
      unhandled: type => this.unhandledEvent(type),
      finalizeTool: reply => {
        this.checkExpiry()
        return this.finalizeTool(reply)
      },
      execute: (id, name, args) => this.executeCall(id, name, args),
    })
    this.openai = connection
    await connection.connect(mic, CONNECT_TIMEOUT_MS)
    if (this.openai !== connection) return
    this.checkExpiry()
    this.markLive(diagnostics)
  }

  private async connectWebRTC(): Promise<void> {
    this.checkExpiry()
    const generation = this.generation
    const diagnostics = this.diagnostics
    if (!this.credentials || !('authToken' in this.credentials) || !this.micStream || !diagnostics) {
      throw new Error('缺少连接上下文')
    }
    this.pendingCameraError = false
    let mediaStream: MediaStream = this.micStream
    if (!this.sessionInfo?.dryRun) {
      this.compass ??= new CameraCompass(!!this.virtual)
      const canvas = document.createElement('canvas')
      canvas.width = VIDEO_WIDTH
      canvas.height = VIDEO_HEIGHT
      const initCtx = canvas.getContext('2d', { alpha: false })
      if (initCtx) {
        initCtx.fillStyle = '#000'
        initCtx.fillRect(0, 0, VIDEO_WIDTH, VIDEO_HEIGHT)
      }
      if (typeof canvas.captureStream === 'function') {
        if (this.cameraRequested) {
          if (!this.virtual) {
            const hasLiveCamera = this.cameraStream?.getVideoTracks().some(t => t.readyState === 'live') && !!this.cameraVideo
            if (!hasLiveCamera) {
              try {
                await this.openDeviceCamera(generation, this.cameraGeneration)
                if (generation !== this.generation) return
                this.cameraEnabled = this.cameraRequested
              } catch {
                if (generation !== this.generation) return
                this.cameraRequested = false
                this.cameraEnabled = false
                this.pendingCameraError = true
              }
            } else {
              this.cameraEnabled = true
            }
          } else {
            this.cameraEnabled = true
          }
          if (this.cameraEnabled) this.paintCurrentRtcFrame(canvas)
        } else {
          this.cameraEnabled = false
        }

        // 关镜头或拒权时只协商禁用的黑画布轨，用户主动开启后复用同一条轨。
        const rtcStream = canvas.captureStream(5)
        const videoTrack = rtcStream.getVideoTracks()[0]
        if (videoTrack) {
          // 低帧率画布优先保留画面细节，避免编码器自动降低分辨率。
          if ('contentHint' in videoTrack) videoTrack.contentHint = 'detail'
          videoTrack.enabled = this.cameraEnabled
          this.rtcVideoCanvas = canvas
          this.cameraCanvas = this.createJpegCanvas()
          this.rtcVideoStream = rtcStream
          this.rtcVideoTrack = videoTrack
          mediaStream = this.combineMediaStream(this.micStream, videoTrack)
        } else {
          this.cameraEnabled = false
        }
      }
      this.checkExpiry()
    }
    const { authToken, interactionId } = this.credentials
    // 每次换连都创建独立的本地对端，禁止 Dry-Run 回退到 SDK 默认网络请求。
    const peer = this.sessionInfo?.dryRun ? createDryRunPeer({ interactionId, authToken, duplex: this.sessionInfo.dryRunDuplex }) : null
    this.dryRunPeer = peer
    if (this.sessionInfo?.dryRun && typeof peer?.fetch !== 'function') throw new Error('本地通话对端不可用')
    const watched = new WeakSet<RTCDataChannel>()
    const watchChannel = (channel?: RTCDataChannel) => {
      if (!channel || watched.has(channel)) return
      watched.add(channel)
      channel.addEventListener('error', event => {
        if (this.transport !== transport) return
        const error = (event as RTCErrorEvent).error
        // SDK 将已打开通道的 error 视为断线。
        if (this.session) void this.disconnect('datachannel_closed')
        diagnostics.serverEvent({
          event_type: 'error', source: 'datachannel', status: 'failed',
          code: error?.sctpCauseCode, message: error?.message,
        })
      }, { capture: true })
    }
    // SDK 在 track 事件内挂载独立音频流、调用 play 并吞掉拒绝，早于 connect 返回。
    // 仅代理交给 SDK 的引用，DOM 属性读写与实际播放仍在原元素上进行。
    const playbackTarget = new Proxy(this.audioElement, {
      get: (el, key) => key === 'play' ? () => this.playRemoteAudio() : Reflect.get(el, key),
      set: (el, key, value) => Reflect.set(el, key, value),
    })
    const transport = new InteractionWebRTCTransport({
      mediaStream,
      audioElement: playbackTarget,
      rtcConfiguration: {
        iceServers: peer ? [] : [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }],
      },
      onPeerConnection: pc => {
        if (this.transport !== transport) return
        diagnostics.attach(pc)
        const checkConnection = () => {
          if (this.transport !== transport) return
          const closed = ['failed', 'closed', 'disconnected']
          if (closed.includes(pc.connectionState) || closed.includes(pc.iceConnectionState)) {
            void this.disconnect(`ice_failed:${pc.iceConnectionState}/${pc.connectionState}`)
          } else diagnostics.iceState(pc)
        }
        pc.addEventListener('connectionstatechange', checkConnection)
        pc.addEventListener('iceconnectionstatechange', checkConnection)
        pc.addEventListener('datachannel', event => {
          if (this.transport === transport && event.channel.label === 'events') watchChannel(event.channel)
        })
      },
    })
    this.transport = transport
    transport.setAudioEnabled(!this.muted)
    transport.setVideoEnabled(this.cameraEnabled)

    // 3.11.1 在 onPeerConnection 之后、SDP 请求之前才创建本地 events 通道。
    const exchange = diagnostics.observeSdp(peer ? peer.fetch : fetch)
    const client = new GoogleGenAI({
      apiKey: authToken,
      apiVersion: 'v1beta',
      httpOptions: {
        ...(peer && { baseUrl: location.origin }),
        fetch: (input, init) => {
          if (this.transport !== transport) throw new Error('连接已失效')
          watchChannel(transport.dataChannel)
          return exchange(input, init)
        },
      },
    })
    const session = await client.interactions.connect(
      interactionId,
      { transport, api_version: 'v1beta' },
      { timeout_ms: CONNECT_TIMEOUT_MS },
    )
    if (this.transport !== transport) {
      session.detach()
      transport.close()
      return
    }

    this.session = session
    this.checkExpiry()
    watchChannel(transport.dataChannel)
    const attachIfReady = () => {
      if (this.session !== session) return
      const remote = transport.remoteMediaStream
      if (remote?.getAudioTracks().length) this.callbacks.onRemoteStream(remote, this.audioElement)
    }
    attachIfReady()
    transport.peerConnection?.addEventListener('track', attachIfReady)
    this.receiving = this.runReceiveLoop(session)
    this.markLive(diagnostics)
  }

  private markLive(diagnostics: LiveDiagnostics): void {
    diagnostics.live()
    this.setState('live')
    console.info('[Grace]', 'WebRTC 连接成功')
    console.info('[Grace]', '通话已就绪，可以开始说话')
    this.syncPlaybackBlocked()
    this.callbacks.onModelSpeechStart()
    if (this.pendingCameraError) {
      this.pendingCameraError = false
      this.callbacks.onCameraEnded()
      this.callbacks.onCameraChanged?.(false)
    } else if (this.rtcVideoTrack) {
      if (this.cameraEnabled) {
        this.callbacks.onCameraChanged?.(true)
        this.missedFrames = null
        this.startRtcPump()
        this.scheduleVideoFrame(0)
      }
    } else if (this.cameraRequested) {
      void this.setCameraEnabled(true)
    }
  }

  private async reconnect(session: InteractionWebRTCConnection): Promise<void> {
    const audioMuted = this.audioElement.muted
    this.resetDeviceDirection()
    void this.diagnostics?.detach(audioMuted, true)
    this.clearMicSilence()
    const generation = this.generation
    this.session = null
    this.receiving = null
    this.transport = null
    this.releaseMedia(session.transport)
    session.detach()
    this.setState('reconnecting')
    try {
      await this.connectWebRTC()
    } catch (error) {
      if (generation === this.generation) {
        void this.disconnect(this.diagnostics?.signalingFailure ?? connectFailure(error, 'reconnect'))
      }
    }
  }

  private async runReceiveLoop(session: InteractionWebRTCConnection): Promise<boolean> {
    this.serverConnected = false
    this.firstFrameSent = false
    this.firstFrameData = null
    const diagnostics = this.diagnostics
    const steps = new Map<number, PendingCall>()
    const streamedIds = new Set<string>()
    for (const event of this.pendingResults) void this.sendResult(event)
    let reason = 'datachannel_closed'
    try {
      for await (const event of session.receive()) {
        const raw: Fields = event
        const type = event.event_type
        if (type !== 'output.audio.append') diagnostics?.serverEvent(raw)
        const terminal = TERMINAL_EVENTS.has(type)
        if (this.session !== session) {
          if (terminal && this.completing === session) return true
          continue
        }
        if (type.startsWith('step.') || type === 'function_call' || type === 'interaction.status_update' || type === 'error') {
          this.trace({ type: 'model_event', event: raw })
        }
        if (type.startsWith('step.')) {
          const call = collectStep(steps, raw)
          if (call || steps.size) this.startupWakeSent = true
          if (call?.name) {
            if (call.id?.trim()) streamedIds.add(call.id)
            void this.handleFunctionCall(call, true)
          }
          continue
        }
        if (terminal) {
          void this.disconnect(`server_terminal:${event.event_type}`)
          return true
        }
        this.checkExpiry()
        if (event.event_type === 'interaction.requires_reconnection') {
          void this.reconnect(session)
          return false
        }

        switch (event.event_type) {
          case 'interaction.connected':
            this.serverConnected = true
            void this.maybeSendStartupWake()
            break
          case 'interaction.status_update':
            if (END_STATUSES.has(event.status)) this.flushTranscripts()
            break
          case 'output.transcript.start': {
            this.startupWakeSent = true
            const id = typeof event.transcript_id === 'string' ? event.transcript_id.trim() : ''
            if (event.source !== 'user' && event.source !== 'model') break
            if (this.transcripts.has(id)) this.flushTranscript(id)
            if (event.source === 'model') this.callbacks.onModelSpeechStart()
            // 字幕可交错结束，也可能没有原始 ID。由服务端按开始标记计时，正文仍只提交一次。
            const traceId = crypto.randomUUID()
            this.transcripts.set(id, { source: event.source === 'user' ? 'user' : 'model', text: '', interim: '', traceId })
            this.trace({ type: 'transcript_start', traceId })
            break
          }
          case 'output.transcript.delta':
          case 'output.transcript.stop': {
            const id = typeof event.transcript_id === 'string' ? event.transcript_id.trim() : ''
            if (event.event_type === 'output.transcript.stop') {
              this.flushTranscript(id)
              break
            }
            const transcript = this.transcripts.get(id)
            if (!transcript || typeof event.text !== 'string') break
            // 临时识别结果会被后续片段替换，不能逐次累加。
            const part = event.text
            transcript.interim = event.transcription_type === 'interim' ? part : ''
            if (event.transcription_type !== 'interim') transcript.text += part
            break
          }
          case 'output.audio.start':
            if (typeof raw.stream_id === 'string' && raw.stream_id.trim()) this.startupWakeSent = true
            this.callbacks.onModelSpeechStart()
            break
          case 'output.audio.stop':
            break
          case 'output.interrupted':
            // 被打断的是模型输出，用户刚开始的字幕可能还在等第一段正文。
            for (const [id, transcript] of this.transcripts) {
              if (transcript.source === 'model') this.flushTranscript(id)
            }
            break
          case 'function_call': {
            this.startupWakeSent = true
            const args = raw.arguments ?? raw.args
            const id = raw.call_id ?? raw.id
            // 同一连接上分片调用的顶层回显不需要第二份回执。
            if (typeof id === 'string' && streamedIds.delete(id)) break
            void this.handleFunctionCall({
              id: typeof id === 'string' ? id : undefined, name: event.name,
              args: isRecord(args) ? args : {}, fragments: typeof args === 'string' ? args : '',
            })
            break
          }
        }
      }
    } catch (error) {
      console.warn('接收实时事件失败', error)
      if (error instanceof Error && PROTOCOL_ERRORS.has(error.message)) reason = 'protocol_error'
    }
    if (this.session === session) void this.disconnect(reason)
    return false
  }

  private async maybeSendStartupWake(): Promise<void> {
    const { session } = this
    if (this.state !== 'live' || !session || !this.serverConnected || this.startupWakeSent ||
        !this.supportsStartupWake || (!this.firstFrameSent && this.cameraRequested && this.cameraEnabled)) return
    this.startupWakeSent = true
    const firstFrameData = this.firstFrameData
    this.firstFrameData = null
    const wake = {
      event_type: 'input' as const,
      content: [
        ...(firstFrameData ? [{ type: 'image' as const, mime_type: 'image/jpeg' as const, data: firstFrameData }] : []),
        { type: 'text' as const, text: '[刚醒来，镜头和麦克风已开启。]' },
      ],
    } satisfies ClientEvent
    try {
      await session.send(wake)
      if (this.session !== session) return
      this.diagnostics?.sentEvent(wake)
      this.trace({ type: 'model_event', event: compactEventForTrace(wake) })
    } catch {
      if (this.session === session) void this.disconnect('send_failed')
    }
  }

  private flushTranscript(id: string): void {
    const transcript = this.transcripts.get(id)
    if (!transcript) return
    this.transcripts.delete(id)
    const text = (transcript.text + transcript.interim).trim()
    if (text) this.trace({
      type: 'transcript', source: transcript.source, text, traceId: transcript.traceId,
      ...(id && { transcriptId: id }),
    })
  }

  private flushTranscripts(): void {
    for (const id of this.transcripts.keys()) this.flushTranscript(id)
  }

  private currentHeading(reply?: ToolResult): number {
    return this.callbacks.getHeading?.(reply) ?? this.readSensor()?.head_deg ?? 0
  }

  private async executeCall(callId: string, name: string, args: Fields) {
    this.trace({ type: 'client_tool_call', callId, name })
    if (name === 'look' && args.azimuth_deg !== undefined) {
      const tool = validateTool(name, args)
      if (tool?.name === 'look' && tool.args.azimuth_deg !== undefined) {
        this.compass ??= new CameraCompass(!!this.virtual)
        args = { angle_deg: this.compass.angleToAzimuth(tool.args.azimuth_deg, this.currentHeading()) }
      }
    }
    const connection = this.connection
    const isMotion = name === 'look' || name === 'move'
    if (isMotion) ++this.activeMotions
    let reply: ToolResult
    try {
      reply = await this.callbacks.executeTool(callId, name, args, this.callbacks.getEpoch())
    } finally {
      if (isMotion && this.connection === connection) --this.activeMotions
    }
    // OpenAI 直传视频轨，不经过 JPEG 编码。按每次动作确认时的画面记录覆盖。
    if (isMotion && this.openai && connection === this.openai && !this.activeMotions &&
        !reply.isError && reply.result.superseded !== true) {
      const track = this.cameraStream?.getVideoTracks()[0]
      try {
        if (track?.readyState === 'live' && !track.muted && (!this.virtual || this.virtual.getCameraCanvas())) {
          this.compass?.update(this.currentHeading(reply))
        }
      } catch { /* 前摄暂不可用时保留原覆盖范围。 */ }
    }
    return reply
  }

  private finalizeTool(reply: ToolResult): Fields {
    const result = this.callbacks.finalizeTool?.(reply) ?? reply.result
    this.compass ??= new CameraCompass(!!this.virtual)
    const voice = (result.voice as SensorSnapshot['voice'] | undefined) ?? this.readSensor()?.voice
    const state = this.compass.spatialState(this.currentHeading(reply), voice)
    // 控制端和 Trace 保留原始测量，模型只接收绝对方位和本次动作的结果。
    return {
      ...(result.superseded === true && { superseded: true }),
      ...(reply.name === 'stop' && { stopped: true }),
      ...(reply.name === 'emote' && { preset: result.preset }),
      ...(reply.name === 'move' && (result.direction === 'forward' || result.direction === 'backward') && {
        direction: result.direction,
        ...(typeof result.distance_cm === 'number' && { distance_cm: result.distance_cm }),
        ...(typeof result.moved_cm === 'number' && { moved_cm: result.moved_cm }),
        ...(result.step !== undefined && { step: result.step }),
      }),
      ...state,
    }
  }

  private async handleFunctionCall(call: PendingCall, streamed = false): Promise<void> {
    const { name, fragments } = call
    if (!name) return
    const callId = call.id?.trim() ? call.id : crypto.randomUUID()
    const cached = this.callResults.get(callId)
    if (cached !== undefined) {
      if (cached && !this.pendingResults.has(cached)) await this.sendResult(cached)
      return
    }
    const { generation } = this
    this.callResults.set(callId, null)
    const isMotion = name === 'look' || name === 'move'
    let reply: ToolResult
    try {
      const parsed: unknown = fragments.trim() ? JSON.parse(fragments) : {}
      if (!isRecord(parsed)) throw new Error('工具参数应为对象')
      const args = { ...call.args, ...parsed }
      if (streamed) this.trace({ type: 'model_event', event: {
        event_type: 'function_call', call_id: callId, name, arguments: args, source: 'step',
      } })
      reply = await this.executeCall(callId, name, args)
    } catch (error) {
      reply = { name, callId, isError: true, result: { error: String(error) } }
    }
    if (generation !== this.generation) return
    try {
      if (isMotion && !reply.isError && reply.result.superseded !== true &&
          this.cameraEnabled && this.cameraCanvas && this.state === 'live') {
        await this.sendVideoFrame(true)
        if (generation !== this.generation) return
      }
      const result = reply.isError ? reply.result : this.finalizeTool(reply)
      const event = { event_type: 'function_result' as const, call_id: callId, name, is_error: reply.isError, result }
      this.callResults.set(callId, event)
      await this.sendResult(event)
    } catch (error) {
      console.warn('工具回执生成失败', error)
      if (generation === this.generation) void this.disconnect('send_failed')
    }
  }

  private async sendResult(event: FunctionResultEvent): Promise<void> {
    this.pendingResults.add(event)
    const session = this.session
    if (!session) return
    try {
      await session.send(event)
      if (this.session !== session) return
      this.pendingResults.delete(event)
      this.diagnostics?.sentEvent(event)
      this.trace({ type: 'model_event', event: compactEventForTrace(event) })
    } catch (error) {
      console.warn('工具回执发送失败', error)
      if (this.session === session) void this.disconnect('send_failed')
    }
  }

  private scheduleCamera(delay: number, run: () => void): void {
    const generation = this.cameraGeneration
    if (this.cameraTimer !== null) window.clearTimeout(this.cameraTimer)
    this.cameraTimer = window.setTimeout(() => {
      if (generation !== this.cameraGeneration) return
      this.cameraTimer = null
      run()
    }, Math.ceil(delay))
  }

  private refreshVirtualVideo(canvas: HTMLCanvasElement): void {
    // 面板收起时仿真暂停动画，仍要重绘前摄，供 captureStream 采集。
    let missed = 0
    const refresh = () => {
      try {
        if (this.virtual?.getCameraCanvas() === canvas) missed = 0
        else missed++
      } catch {
        missed++
      }
      if (missed >= MAX_MISSED_FRAMES) this.stopCameraCapture('error')
      else this.scheduleCamera(VIRTUAL_RETRY_MS, refresh)
    }
    this.scheduleCamera(VIRTUAL_RETRY_MS, refresh)
  }

  private startVideoFrames(): void {
    this.compass ??= new CameraCompass(!!this.virtual)
    this.cameraCanvas = this.createJpegCanvas()
    this.missedFrames = null
    this.scheduleVideoFrame()
  }

  // 定时帧、声源变化和动作完成共用一个计时器，关开相机和换连都保留上次发送时间。
  private scheduleVideoFrame(delay = 0): void {
    const remaining = this.lastFrameSentAt + VIDEO_INTERVAL_MS - performance.now()
    this.scheduleCamera(Math.max(delay, remaining), () => { void this.sendVideoFrame() })
  }

  private async sendVideoFrame(force = false): Promise<boolean> {
    const { session, cameraCanvas: target } = this
    if (!session || !target || !this.cameraEnabled || this.state !== 'live') return false
    const elapsed = performance.now() - this.lastFrameSentAt
    if (!force && elapsed < VIDEO_INTERVAL_MS) {
      this.scheduleVideoFrame()
      return false
    }
    // 仅本地 dryRun 演练在运动中将定时帧节流到 4 秒；真实会话（RTC 或 JPEG 回退）与停稳帧均不拦截。
    if (!force && this.sessionInfo?.dryRun && this.activeMotions > 0 && elapsed < VIDEO_INTERVAL_MS * 4) {
      this.scheduleVideoFrame(Math.min(VIRTUAL_RETRY_MS, VIDEO_INTERVAL_MS * 4 - elapsed))
      return false
    }

    let frame: { jpeg: ReturnType<typeof encodeSensorJpeg>, sensor: SensorSnapshot } | undefined
    try {
      const source = this.getVideoSource()
      if (source) {
        const sensor = this.readSensor() ?? sensorSnapshot(undefined, 0, 0, 0, false)
        const heading = this.callbacks.getHeading?.() ?? sensor.head_deg
        const moving = this.activeMotions > 0
        let jpeg = null
        try {
          jpeg = encodeSensorJpeg(source, target, !!this.virtual, sensor, this.compass, heading, moving)
        } catch { /* JPEG 编码失败不影响独立的 RTC 画布。 */ }
        if (this.rtcVideoCanvas) {
          if (paintSensorCanvas(source, this.rtcVideoCanvas, !!this.virtual, sensor, this.compass, heading)) {
            // 小图编码失败时，按实际绘制的 RTC 画面补记覆盖。
            if (!jpeg) this.compass?.update(heading, undefined, moving)
            frame = { jpeg, sensor }
          }
        } else if (jpeg) {
          frame = { jpeg, sensor }
        }
      } else if (this.missedFrames === null) {
        // 首帧尚未就绪时不累计失败次数。
        this.scheduleVideoFrame(VIRTUAL_RETRY_MS)
        return false
      }
    } catch {
      // 抓取或编码异常按丢帧处理，保留音频。
    }
    if (!frame) {
      this.missedFrames = (this.missedFrames ?? 0) + 1
      if (this.missedFrames >= MAX_MISSED_FRAMES) this.stopCameraCapture('error')
      else this.scheduleVideoFrame(VIDEO_INTERVAL_MS)
      return false
    }
    this.missedFrames = 0
    const { jpeg, sensor } = frame
    try {
      this.checkExpiry()
      if (this.rtcVideoTrack) {
        this.requestRtcVideoFrame()
        this.lastFrameSentAt = performance.now()
        this.scheduleVideoFrame()
      } else if (jpeg) {
        const sent = session.send({ event_type: 'input.video.append', mime_type: 'image/jpeg', data: jpeg.data })
        this.lastFrameSentAt = performance.now()
        this.scheduleVideoFrame()
        await sent
      }
    } catch {
      if (this.session === session) void this.disconnect('send_failed')
      return false
    }
    if (this.session !== session) return false
    try {
      if (jpeg) this.callbacks.onVideoFrame?.(jpeg.bytes, sensor)
    } catch { /* 记录异常不影响通话和停车。 */ }
    if (!this.firstFrameSent) {
      this.firstFrameSent = true
      if (!this.startupWakeSent && this.supportsStartupWake) this.firstFrameData = jpeg?.data ?? null
      void this.maybeSendStartupWake()
    }
    return true
  }

  private stopCameraCapture(reason?: 'error'): void {
    ++this.cameraGeneration
    const wasEnabled = this.cameraEnabled
    this.cameraEnabled = false
    this.firstFrameData = null
    if (this.cameraTimer !== null) {
      window.clearTimeout(this.cameraTimer)
      this.cameraTimer = null
    }
    this.stopRtcPump()
    const stream = this.cameraStream
    this.cameraStream = null
    stopTracks(stream)
    if (stream) void this.openai?.shareVideo(null).catch(() => {})
    if (this.cameraVideo) {
      this.cameraVideo.srcObject = null
      this.cameraVideo = null
    }
    if (this.rtcVideoTrack) {
      if (this.rtcVideoCanvas) {
        const ctx = this.rtcVideoCanvas.getContext('2d', { alpha: false })
        if (ctx) {
          ctx.fillStyle = '#000'
          ctx.fillRect(0, 0, this.rtcVideoCanvas.width, this.rtcVideoCanvas.height)
        }
      }
      this.requestRtcVideoFrame()
      this.transport?.setVideoEnabled(false)
    } else {
      this.cameraCanvas = null
    }
    void this.maybeSendStartupWake()
    if (reason === 'error') this.callbacks.onCameraEnded()
    else if (wasEnabled) this.callbacks.onCameraChanged?.(false)
  }

  private clearMicSilence(): void {
    this.silentSince = null
    if (!this.micSilent) return
    this.micSilent = false
    this.callbacks.onMicSilent?.(false)
  }

  private processLocalLevel(rms: number, now: number): void {
    const live = this.state === 'live' && !!this.connection
    const mix = live && !this.muted && this.virtual ? this.virtual.audio.virtualMicLevel : rms
    if (live && !this.muted && Number.isFinite(mix) && Number.isFinite(rms)) {
      this.diagnostics?.level(rms, mix)
      if (mix < 0.002) {
        this.silentSince ??= now
        if (!this.micSilent && now - this.silentSince >= 5000) {
          this.micSilent = true
          this.callbacks.onMicSilent?.(true)
        }
      } else this.clearMicSilence()
    } else this.clearMicSilence()
  }

  private startLevelMonitor(stream: MediaStream): void {
    this.stopLevelMonitor()
    let readLevel: () => number
    if (this.virtual) {
      const { audio } = this.virtual
      readLevel = () => audio.headLevel
    } else {
      if (!window.AudioContext) return
      const ctx = new AudioContext()
      this.meterContext = ctx
      const source = ctx.createMediaStreamSource(stream)
      const track = stream.getAudioTracks()[0]
      this.deviceStereo = track?.getSettings?.().channelCount === 2
      if (this.deviceStereo) this.deviceAnalyser = new StereoVoiceAnalyser(ctx, source)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      source.connect(analyser)
      const buffer = new Float32Array(analyser.fftSize)
      readLevel = () => {
        analyser.getFloatTimeDomainData(buffer)
        let sum = 0
        for (const sample of buffer) sum += sample * sample
        return Math.sqrt(sum / buffer.length)
      }
    }

    const tick = () => {
      if (this.micStream !== stream) return
      this.meterFrame = requestAnimationFrame(tick)
      if (this.muted) return
      const analyser = this.activeDeviceAnalyser()
      if (analyser && this.meterContext && this.meterContext.currentTime >= this.deviceSampleAfter) {
        analyser.sample(this.callbacks.getHeading?.())
      }
      this.processLocalLevel(readLevel(), performance.now())
    }

    this.meterFrame = requestAnimationFrame(tick)
  }

  private stopLevelMonitor(): void {
    if (this.meterFrame) {
      cancelAnimationFrame(this.meterFrame)
      this.meterFrame = 0
    }
    this.deviceAnalyser = undefined
    this.deviceStereo = false
    this.deviceSampleAfter = 0
    if (this.meterContext) {
      void this.meterContext.close().catch(() => {})
      this.meterContext = null
    }
  }
}
