import { Euler, Quaternion, Vector3 } from 'three'
import type { RoverPose } from '../shared/protocol.ts'
import { roverRootY } from './rover-geometry.ts'
import { noVoice, StereoVoiceAnalyser } from './sound-localization.ts'
import { calibrateHrtf } from './hrtf-calibration.ts'

function setPosition(node: PannerNode | AudioListener, x: number, y: number, z: number): void {
  if (!node.positionX) {
    node.setPosition(x, y, z)
    return
  }
  node.positionX.value = x
  node.positionY.value = y
  node.positionZ.value = z
}

function createPanner(ctx: AudioContext): PannerNode {
  const node = ctx.createPanner()
  try {
    node.panningModel = 'HRTF'
  } catch {
    node.panningModel = 'equalpower'
  }
  node.distanceModel = 'inverse'
  node.refDistance = 0.35
  node.maxDistance = 4
  node.rolloffFactor = 1.3
  return node
}

function createHeadGain(ctx: AudioContext): WaveShaperNode {
  // 固定补偿头部人声，移动后不追随距离补偿。左右耳使用同一曲线，保留 HRTF 声像。
  const gain = 1.35
  const curve = new Float32Array(8193)
  for (let i = 0; i < curve.length; i++) {
    const x = (2 * i / (curve.length - 1) - 1) * gain
    // ±0.8 以内线性，峰值平滑趋近 ±0.96，无压缩器起落延迟。
    const level = Math.abs(x)
    curve[i] = level <= 0.8 ? x : Math.sign(x) * (0.8 + 0.16 * Math.tanh((level - 0.8) / 0.16))
  }
  const node = ctx.createWaveShaper()
  node.channelCount = 2
  node.channelCountMode = 'explicit'
  node.curve = curve
  return node
}

function createMeter(ctx: AudioContext) {
  const node = ctx.createAnalyser()
  node.fftSize = 1024
  const samples = new Float32Array(node.fftSize)
  return {
    node,
    rms(): number {
      if (ctx.state !== 'running') return 0
      node.getFloatTimeDomainData(samples)
      let sum = 0
      for (const sample of samples) sum += sample * sample
      return Math.sqrt(sum / samples.length)
    },
  }
}

function createGraph() {
  const ctx = new AudioContext()
  const head = createPanner(ctx)
  const headMeter = createMeter(ctx)
  const mix = createMeter(ctx)
  const output = ctx.createMediaStreamDestination()
  // 插话判定取原始头部电平，方位分析取增益补偿前的双耳信号。
  const direction = new StereoVoiceAnalyser(ctx, head,
    head.panningModel === 'HRTF' && typeof OfflineAudioContext !== 'undefined' ? calibrateHrtf(ctx.sampleRate) : undefined)
  headMeter.node.connect(head).connect(createHeadGain(ctx)).connect(mix.node)
  mix.node.connect(output)
  return { ctx, head, headMeter, mix, output, direction }
}

// 在本地生成带音高起伏和停顿的音节。
function synthesizeVoice(ctx: AudioContext): AudioBuffer {
  const notes = [172, 205, 188, 154, 0, 166, 192, 214, 178, 143, 0]
  const step = Math.round(ctx.sampleRate * 0.29)
  const buffer = ctx.createBuffer(1, notes.length * step, ctx.sampleRate)
  const data = buffer.getChannelData(0)
  const rad = 2 * Math.PI / ctx.sampleRate
  notes.forEach((hz, i) => {
    if (!hz) return
    let phase = 0
    for (let j = 0; j < step; j++) {
      const t = j / step
      const envelope = Math.min(1, t * 18, (1 - t) * 8)
      phase += rad * hz * (1 + 0.09 * Math.sin(t * Math.PI) - 0.12 * t)
      data[i * step + j] = envelope * (0.2 * Math.sin(phase) + 0.09 * Math.sin(phase * 2) +
        0.065 * Math.sin(phase * (3 + i % 3)) + 0.03 * Math.sin(phase * 7))
    }
  })
  return buffer
}

export class SpatialAudioEngine {
  private graph: ReturnType<typeof createGraph> | null = null
  private destroyed = false
  private head = { x: 0, y: 0.34, z: 0.62 }
  private readonly position = new Vector3(0, 0.30, 0.05)
  private readonly forward = new Vector3(0, 0, 1)
  private readonly up = new Vector3(0, 1, 0)
  private micGeneration = 0
  private mic: MediaStreamAudioSourceNode | null = null
  private voice: AudioBufferSourceNode | null = null
  private voiceLoad: AbortController | null = null
  private listening = false

  constructor(private readonly onSourceChange?: (change: 'microphone-ended' | 'voice') => void) {}

  get microphoneOn(): boolean { return this.mic !== null }
  get monitoring(): boolean { return this.listening }
  get testVoiceOn(): boolean { return this.voice !== null }
  get headLevel(): number { return this.graph?.headMeter.rms() ?? 0 }
  get virtualMicLevel(): number { return this.graph?.mix.rms() ?? 0 }
  get voiceDirection() { return this.graph?.direction.snapshot() ?? noVoice(true) }
  resetDirection() { this.graph?.direction.reset() }
  sampleDirection(heading: number) {
    if (this.microphoneOn || this.testVoiceOn) this.graph?.direction.sample(heading)
  }

  private ensureGraph() {
    if (this.destroyed) throw new Error('空间音频已释放')
    if (!this.graph) {
      this.graph = createGraph()
      this.applyListener()
      setPosition(this.graph.head, this.head.x, this.head.y, this.head.z)
    }
    return this.graph
  }

  async resume(): Promise<void> {
    const { ctx } = this.ensureGraph()
    if (ctx.state !== 'running') await ctx.resume()
  }

  async createMicStream(): Promise<MediaStream> {
    await this.resume()
    // 每次通话只操作自己的克隆，静音或挂断不会关闭场景的音频输出。
    return this.ensureGraph().output.stream.clone()
  }

  updatePose(pose: RoverPose): void {
    // 手机收音点在车身局部上方 0.30 米。转头绕局部 Y 轴，随车身一起倾覆。
    const body = new Quaternion().setFromEuler(new Euler(pose.pitch_rad, pose.turn_rad, pose.roll_rad, 'YXZ'))
    const head = pose.head_deg * Math.PI / 180
    this.forward.set(Math.sin(head), 0, Math.cos(head)).applyQuaternion(body)
    this.up.set(0, 1, 0).applyQuaternion(body)
    this.position.set(pose.x_m, roverRootY(pose), pose.z_m).addScaledVector(this.up, 0.30)
    this.applyListener()
  }

  private applyListener(): void {
    if (!this.graph) return
    const { position, forward, up } = this
    const listener = this.graph.ctx.listener
    setPosition(listener, position.x, position.y, position.z)
    if (!listener.forwardX) {
      listener.setOrientation(forward.x, forward.y, forward.z, up.x, up.y, up.z)
      return
    }
    listener.forwardX.value = forward.x
    listener.forwardY.value = forward.y
    listener.forwardZ.value = forward.z
    listener.upX.value = up.x
    listener.upY.value = up.y
    listener.upZ.value = up.z
  }

  setHeadPosition(x: number, y: number, z: number): void {
    this.head = { x, y, z }
    if (this.graph) setPosition(this.graph.head, x, y, z)
  }

  private releaseMic(): void {
    ++this.micGeneration
    const mic = this.mic
    this.mic = null
    mic?.disconnect()
    for (const track of mic?.mediaStream.getTracks() ?? []) track.stop()
  }

  async setMicrophone(on: boolean): Promise<void> {
    if (!on) {
      this.releaseMic()
      return
    }
    if (this.mic) return
    const generation = ++this.micGeneration
    this.setTestVoice(false)
    this.setMonitoring(false)
    await this.resume()
    if (generation !== this.micGeneration) return

    let stream: MediaStream | undefined
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      })
      // 授权弹窗期间可能已挂断、切换试音或重新申请。
      if (generation !== this.micGeneration) return
      const track = stream.getAudioTracks()[0]
      if (!track || track.readyState === 'ended') throw new Error('麦克风不可用')
      const graph = this.ensureGraph()
      this.setMonitoring(false)
      const source = graph.ctx.createMediaStreamSource(stream)
      source.connect(graph.headMeter.node)
      this.mic = source
      track.addEventListener('ended', () => {
        if (this.mic !== source) return
        this.releaseMic()
        this.onSourceChange?.('microphone-ended')
      }, { once: true })
    } catch (error) {
      if (generation === this.micGeneration) throw error
    } finally {
      if (stream && stream !== this.mic?.mediaStream) {
        for (const track of stream.getTracks()) track.stop()
      }
    }
  }

  setMonitoring(on: boolean): void {
    if (this.listening === on) return
    const { ctx, mix } = this.ensureGraph()
    if (on) mix.node.connect(ctx.destination)
    else mix.node.disconnect(ctx.destination)
    this.listening = on
  }

  setTestVoice(on: boolean): void {
    if (on && this.testVoiceOn) return
    this.voiceLoad?.abort()
    this.voiceLoad = null
    if (this.voice) {
      this.voice.stop()
      this.voice.disconnect()
      this.voice = null
      this.onSourceChange?.('voice')
    }
    if (!on) return
    this.releaseMic()
    this.startVoice(synthesizeVoice(this.ensureGraph().ctx), true)
  }

  private startVoice(buffer: AudioBuffer, loop: boolean, durationMs?: number): void {
    const { ctx, headMeter } = this.ensureGraph()
    const node = ctx.createBufferSource()
    node.buffer = buffer
    node.loop = loop
    node.connect(headMeter.node)
    node.onended = () => {
      node.disconnect()
      if (this.voice !== node) return
      this.voice = null
      this.onSourceChange?.('voice')
    }
    node.start()
    if (durationMs !== undefined) node.stop(ctx.currentTime + durationMs / 1000)
    this.voice = node
    this.onSourceChange?.('voice')
  }

  async playHeadAudio(source: string | { durationMs?: number }): Promise<void> {
    // 仅替换试音，保持用户手动开启的麦克风及其权限状态。
    this.setTestVoice(false)
    const load = new AbortController()
    this.voiceLoad = load
    try {
      await this.resume()
      if (load.signal.aborted) return
      const { ctx } = this.ensureGraph()
      if (typeof source !== 'string') {
        const duration = source.durationMs ?? 2000
        if (!Number.isFinite(duration) || duration <= 0) throw new Error('试音时长无效')
        this.startVoice(synthesizeVoice(ctx), true, duration)
        return
      }
      const url = new URL(source, location.href)
      if (url.origin !== location.origin || !['http:', 'https:', 'blob:'].includes(url.protocol)) {
        throw new Error('仅支持同源音频')
      }
      const response = await fetch(url, { signal: load.signal, mode: 'same-origin', redirect: 'error' })
      if (!response.ok) throw new Error('音频加载失败')
      const buffer = await ctx.decodeAudioData(await response.arrayBuffer())
      // 解码无法中途取消，过期的结果不能在挂断或切换音源后重新播放。
      if (!load.signal.aborted) this.startVoice(buffer, false)
    } catch (error) {
      if (!load.signal.aborted) throw error
    } finally {
      if (this.voiceLoad === load) this.voiceLoad = null
    }
  }

  stopInputs(): void {
    this.graph?.direction.reset()
    this.releaseMic()
    this.setMonitoring(false)
    this.setTestVoice(false)
  }

  destroy(): void {
    if (this.destroyed) return
    this.stopInputs()
    this.destroyed = true
    if (!this.graph) return
    const { ctx, output } = this.graph
    this.graph = null
    for (const track of output.stream.getTracks()) track.stop()
    void ctx.close().catch(() => {})
  }
}
