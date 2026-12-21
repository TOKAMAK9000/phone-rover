import * as PIXI from 'pixi.js'
import { Live2DModel } from 'pixi-live2d-display-lipsyncpatch/cubism4'
import type { EmotePreset, ModelInfo } from '../shared/protocol.ts'

// pixi-live2d-display 依赖全局 PIXI 与注册后的 Ticker 驱动帧更新。
const globalScope = window as unknown as { PIXI?: typeof PIXI }
globalScope.PIXI = PIXI
Live2DModel.registerTicker(PIXI.Ticker)

interface CubismCoreModelLike {
  getParameterIndex: (id: string) => number
  getParameterCount: () => number
  getParameterValueById: (id: string) => number
  setParameterValueById: (id: string, value: number, weight?: number) => void
}

const MOUTH_PARAM_CANDIDATES = ['ParamMouthOpenY', 'ParamA', 'PARAM_MOUTH_OPEN_Y'] as const

const HARU_EXPRESSION_MAP: Record<EmotePreset, string> = {
  neutral: 'F01',
  happy: 'F05',
  curious: 'F08',
  surprised: 'F06',
  sad: 'F04',
  shy: 'F07',
}

const SEMANTIC_KEYWORDS: Record<EmotePreset, string[]> = {
  neutral: ['normal', 'neutral', 'default', 'idle'],
  happy: ['smile', 'happy', 'joy', 'glad'],
  curious: ['curious', 'think', 'wonder', 'question', 'exp_02'],
  surprised: ['surprise', 'surprised', 'shock', 'amaze'],
  sad: ['sad', 'cry', 'sorrow', 'down'],
  shy: ['blush', 'blushing', 'shy', 'tere', 'embarrass'],
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function smoothMouth(value: number, target: number, dt: number): number {
  const rate = target > value ? 24 : 16
  const next = value + (target - value) * (1 - Math.exp(-dt * rate))
  return next < 0.005 && target === 0 ? 0 : next
}

export function resolveExpressionName(preset: EmotePreset, expressions: string[]): string | null {
  if (expressions.length === 0) return null
  const lowerMap = new Map(expressions.map(name => [name.toLowerCase(), name]))

  // 1. 优先按语义名称匹配（兼容 Natori 及各类自定义模型）
  for (const keyword of SEMANTIC_KEYWORDS[preset]) {
    const exact = lowerMap.get(keyword)
    if (exact) return exact
    const partial = expressions.find(name => name.toLowerCase().includes(keyword))
    if (partial) return partial
  }

  // 2. 针对官方 Haru 模型（F01..F08）做精确映射
  const haruTarget = HARU_EXPRESSION_MAP[preset]
  if (expressions.includes(haruTarget)) return haruTarget

  // 3. 兜底按序号稳定映射到可用表情列表
  const order: EmotePreset[] = ['neutral', 'happy', 'curious', 'surprised', 'sad', 'shy']
  const idx = order.indexOf(preset)
  return expressions[idx % expressions.length] ?? expressions[0] ?? null
}

export class Live2DStage {
  private readonly host: HTMLElement
  private readonly app: PIXI.Application
  private readonly resizeObserver: ResizeObserver

  private model: Live2DModel | null = null
  private currentModelInfo: ModelInfo | null = null
  private mouthParamId: string | null = null
  private ready = false
  private loadGeneration = 0

  private currentEmote: EmotePreset = 'neutral'
  private targetHeadDeg = 0
  private currentHeadDeg = 0

  // Web Audio 实时口型同步与内置离线合成语声状态
  private audioCtx: AudioContext | null = null
  private analyser: AnalyserNode | null = null
  private timeDomainBuffer: Float32Array<ArrayBuffer> | null = null
  private remoteSource: MediaStreamAudioSourceNode | null = null
  private remoteAudioEl: HTMLAudioElement | null = null
  private remoteSpeechEnabled = false
  private synthNodes: AudioNode[] = []
  private synthOscillators: OscillatorNode[] = []
  private synthStopTimer: number | null = null
  private synthStartedAt = 0
  private synthEndsAt = 0
  private mouthValue = 0
  private remoteMouthValue = 0

  constructor(host: HTMLElement) {
    this.host = host
    this.app = new PIXI.Application({
      width: Math.max(1, host.clientWidth),
      height: Math.max(1, host.clientHeight),
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
      powerPreference: 'high-performance',
    })

    const view = this.app.view as HTMLCanvasElement
    view.style.width = '100%'
    view.style.height = '100%'
    view.style.display = 'block'
    host.appendChild(view)

    this.resizeObserver = new ResizeObserver(() => this.resize())
    this.resizeObserver.observe(host)
    this.app.ticker.add(this.onFrame)
  }

  get isReady(): boolean {
    return this.ready
  }

  get mouthOpen(): number {
    return Number(this.mouthValue.toFixed(3))
  }

  get coreMouthOpen(): number | null {
    if (!this.model || this.mouthParamId === null) return null
    const coreModel = this.model.internalModel.coreModel as CubismCoreModelLike
    return coreModel.getParameterValueById(this.mouthParamId)
  }

  get remoteMouthOpen(): number {
    return this.remoteMouthValue
  }

  get modelId(): string {
    return this.currentModelInfo?.id ?? ''
  }

  async loadModel(info: ModelInfo): Promise<void> {
    const generation = ++this.loadGeneration
    this.ready = false

    let loaded: Live2DModel
    try {
      loaded = await Live2DModel.from(info.url, { autoInteract: false })
    } catch (error) {
      if (generation === this.loadGeneration) this.ready = this.model !== null
      throw error
    }
    if (generation !== this.loadGeneration) {
      loaded.destroy({ children: true, texture: true, baseTexture: true })
      return
    }

    if (this.model) {
      this.app.stage.removeChild(this.model)
      this.model.destroy({ children: true, texture: true, baseTexture: true })
      this.model = null
    }

    this.model = loaded
    this.currentModelInfo = info
    this.mouthParamId = this.detectMouthParamId(loaded)
    loaded.anchor.set(0.5, 0)
    this.app.stage.addChild(loaded)

    // 在每帧模型提交渲染前覆写口型与视线，避免被待机动作覆盖。
    const internalEvents = loaded.internalModel as unknown as PIXI.utils.EventEmitter
    // Cubism 在渲染后恢复 afterMotionUpdate 阶段保存的参数。
    internalEvents.on('afterMotionUpdate', () => {
      if (this.mouthParamId === null) return
      const coreModel = loaded.internalModel.coreModel as CubismCoreModelLike
      coreModel.setParameterValueById(this.mouthParamId, this.mouthValue)
    })
    internalEvents.on('beforeModelUpdate', () => {
      this.applyModelParameters(loaded)
    })

    this.fitModel()
    this.ready = true
    this.setEmote(this.currentEmote)
  }

  setEmote(preset: EmotePreset): void {
    this.currentEmote = preset
    if (!this.model || !this.currentModelInfo) return
    const target = resolveExpressionName(preset, this.currentModelInfo.expressions)
    if (!target) return
    void this.model.expression(target).catch(() => {})
  }

  setHeadAngle(headDeg: number): void {
    this.targetHeadDeg = clamp(headDeg, -55, 55)
  }

  // 仅预热口型分析，不接通音轨或改变急停静音状态。
  prepareAudio(): void {
    const audio = this.ensureAudioGraph()
    if (audio && audio.ctx.state !== 'running') void audio.ctx.resume().catch(() => {})
  }

  attachRemoteStream(stream: MediaStream | null, audioEl?: HTMLAudioElement | null): void {
    this.remoteMouthValue = 0
    if (this.remoteSource) {
      try {
        this.remoteSource.disconnect()
      } catch {
        // 忽略重复断开
      }
      this.remoteSource = null
    }
    this.remoteAudioEl = audioEl ?? null
    if (!stream) {
      this.remoteSpeechEnabled = false
      this.mouthValue = 0
      return
    }
    const audio = this.ensureAudioGraph()
    if (!audio) return

    try {
      const source = audio.ctx.createMediaStreamSource(stream)
      // 仅接入分析器计算口型，避免与 <audio> 播放重复发声。
      if (this.remoteSpeechEnabled) {
        source.connect(audio.analyser)
        // 音轨可能晚于 live，首次恢复播放时还没有 AudioContext。
        if (audio.ctx.state === 'suspended') void audio.ctx.resume().catch(() => {})
      }
      this.remoteSource = source
    } catch {
      // 流中尚无音轨时跳过
    }
  }

  // 由客户端统一恢复 RTP 和口型，换音轨和本地试音都不能自行解除打断。
  resumeRemoteSpeech(): void {
    if (!this.remoteSpeechEnabled && this.remoteSource && this.analyser) {
      this.remoteSource.connect(this.analyser)
    }
    this.remoteSpeechEnabled = true
    if (this.remoteAudioEl) this.remoteAudioEl.muted = false
    if (this.audioCtx?.state === 'suspended') void this.audioCtx.resume().catch(() => {})
  }

  // 内置纯 Web Audio 合成语音韵律信号，供无 API Key 时离线演示与打断压测。
  playSyntheticSpeech(durationMs = 2000): void {
    this.stopSyntheticNodes()

    const nowMs = performance.now()
    this.synthStartedAt = nowMs
    this.synthEndsAt = nowMs + durationMs

    const audio = this.ensureAudioGraph()
    if (audio) {
      void audio.ctx.resume().catch(() => {})
      const t0 = audio.ctx.currentTime
      const durationSec = durationMs / 1000

      const carrier = audio.ctx.createOscillator()
      carrier.type = 'sawtooth'
      carrier.frequency.setValueAtTime(195, t0)

      const formant = audio.ctx.createBiquadFilter()
      formant.type = 'bandpass'
      formant.frequency.setValueAtTime(920, t0)
      formant.Q.setValueAtTime(2.6, t0)

      const envGain = audio.ctx.createGain()
      envGain.gain.setValueAtTime(0.001, t0)

      // 生成类似中文口语的连续音节包络与微小停顿，驱动自然开合口型。
      const syllableStep = 0.17
      for (let offset = 0; offset < durationSec; offset += syllableStep) {
        const peak = 0.34 + 0.32 * Math.abs(Math.sin(offset * 11.3 + 0.7))
        const freq = 185 + 55 * Math.sin(offset * 5.7)
        carrier.frequency.setValueAtTime(freq, t0 + offset)
        envGain.gain.linearRampToValueAtTime(peak, t0 + offset + 0.045)
        envGain.gain.linearRampToValueAtTime(0.06, t0 + Math.min(durationSec, offset + syllableStep - 0.02))
      }
      envGain.gain.linearRampToValueAtTime(0.0001, t0 + durationSec)

      const monitorGain = audio.ctx.createGain()
      monitorGain.gain.value = 0.04

      carrier.connect(formant)
      formant.connect(envGain)
      envGain.connect(monitorGain)
      monitorGain.connect(audio.ctx.destination)

      carrier.start(t0)
      carrier.stop(t0 + durationSec + 0.02)

      this.synthOscillators = [carrier]
      this.synthNodes = [carrier, formant, envGain, monitorGain]
    }

    this.synthStopTimer = window.setTimeout(() => {
      this.stopSyntheticNodes()
    }, durationMs + 40)
  }

  stopSpeech(_muteRemoteMs?: number): void {
    this.stopSyntheticNodes()
    this.synthEndsAt = 0
    this.mouthValue = 0
    this.remoteMouthValue = 0
    this.remoteSpeechEnabled = false
    this.remoteSource?.disconnect()

    if (this.model && this.mouthParamId !== null) {
      const core = this.model.internalModel.coreModel as CubismCoreModelLike
      core.setParameterValueById(this.mouthParamId, 0)
    }
  }

  resize(): void {
    const width = Math.max(1, this.host.clientWidth)
    const height = Math.max(1, this.host.clientHeight)
    this.app.renderer.resize(width, height)
    this.fitModel()
  }

  destroy(): void {
    this.stopSpeech()
    this.resizeObserver.disconnect()
    this.app.ticker.remove(this.onFrame)
    if (this.remoteSource) {
      try {
        this.remoteSource.disconnect()
      } catch {
        // 忽略清理异常
      }
      this.remoteSource = null
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {})
      this.audioCtx = null
    }
    if (this.model) {
      this.model.destroy({ children: true, texture: true, baseTexture: true })
      this.model = null
    }
    this.app.destroy(true)
  }

  private ensureAudioGraph(): { ctx: AudioContext, analyser: AnalyserNode } | null {
    if (this.audioCtx && this.analyser) {
      return { ctx: this.audioCtx, analyser: this.analyser }
    }
    const AudioContextCtor = window.AudioContext
    if (!AudioContextCtor) return null

    let ctx: AudioContext
    try {
      ctx = new AudioContextCtor()
    } catch {
      // 浏览器无法分配口型分析上下文时，仍允许原生 WebRTC 音轨播放。
      return null
    }
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 1024
    analyser.smoothingTimeConstant = 0.25
    this.audioCtx = ctx
    this.analyser = analyser
    this.timeDomainBuffer = new Float32Array(new ArrayBuffer(analyser.fftSize * 4))
    return { ctx, analyser }
  }

  private stopSyntheticNodes(): void {
    if (this.synthStopTimer !== null) {
      window.clearTimeout(this.synthStopTimer)
      this.synthStopTimer = null
    }
    for (const osc of this.synthOscillators) {
      try {
        osc.stop()
      } catch {
        // 振荡器已结束时忽略
      }
    }
    for (const node of this.synthNodes) {
      try {
        node.disconnect()
      } catch {
        // 忽略已断开节点
      }
    }
    this.synthOscillators = []
    this.synthNodes = []
  }

  private detectMouthParamId(model: Live2DModel): string | null {
    const core = model.internalModel.coreModel as CubismCoreModelLike
    const parameterCount = core.getParameterCount()
    for (const candidate of MOUTH_PARAM_CANDIDATES) {
      // 未知 ID 会获得虚拟索引，只有实际参数范围内的索引才有效。
      const index = core.getParameterIndex(candidate)
      if (index >= 0 && index < parameterCount) return candidate
    }
    return null
  }

  private fitModel(): void {
    if (!this.model) return
    const width = Math.max(1, this.host.clientWidth)
    const height = Math.max(1, this.host.clientHeight)
    const origW = Math.max(1, this.model.internalModel.originalWidth)
    const origH = Math.max(1, this.model.internalModel.originalHeight)

    const panelOpen = !!this.host.closest('[data-panel-open="true"]')
    const workbench = panelOpen && window.matchMedia('(min-width: 960px)').matches
    if (panelOpen && this.modelId.startsWith('grace_')) {
      // Grace 的画布常含大面积武器或留白。按眼睛在原画布中的位置取头肩，给发饰和摆头留出空间。
      // [眼睛相对画布中心的水平偏移, 眼睛距画布顶部的比例, 取景高度占画布的比例]
      const battle = [0.006, 0.309, 0.28] as const
      const sudden = [0.013, 0.175, 0.26] as const
      const ver5 = [0.059, 0.2, 0.32] as const
      const ver6 = [0.017, 0.234, 0.30] as const
      const gracePortraits: Record<string, readonly [number, number, number]> = {
        grace_10thkac: battle,
        grace_mixxion: battle,
        grace_mixxion_game: battle,
        grace_mini: [0.006, 0.397, 0.62],
        grace_sudden_game: sudden,
        grace_suddendeath: sudden,
        grace_ver5: ver5,
        grace_yukata_ver5: ver5,
        grace_ver6: ver6,
        grace_ver6april: ver6,
        grace_ver7: [0.115, 0.185, 0.30],
        grace_yumebuki: [0.021, 0.251, 0.29],
      }
      const portrait = gracePortraits[this.modelId]
      if (portrait) {
        const [eyeX, eyeY, portraitFraction] = portrait
        const scale = Math.min((height * 0.94) / (origH * portraitFraction),
          (width * (width < 640 ? 1.72 : 1.35)) / origW)
        this.model.scale.set(scale)
        this.model.x = Math.round(width * 0.5 - origW * scale * eyeX)
        this.model.y = Math.round(height * 0.48 - origH * scale * eyeY)
        return
      }
    }
    if (!panelOpen && (this.modelId === 'grace_ver7' || this.modelId === 'grace_ver6april')) {
      // 仅对默认与备选 Grace（grace_ver7 / grace_ver6april）校准全屏舞台的视觉中心与留白。
      const mobile = width < 640
      // [视觉中心相对画布中心的水平偏移, 眼睛距画布顶部比例, 期望眼睛在舞台中的纵坐标比例, 取景高度占画布比例, 宽度系数]
      const stageConfig = this.modelId === 'grace_ver7'
        ? (mobile ? [0.06, 0.185, 0.20, 0.88, 1.48] : [0.065, 0.185, 0.24, 0.64, 1.35])
        : (mobile ? [0.02, 0.234, 0.22, 0.84, 1.48] : [0.02, 0.234, 0.26, 0.62, 1.35])
      const [centerX, eyeY, targetEyeY, stageFraction, widthFactor] = stageConfig
      const scale = Math.min((height * 0.94) / (origH * stageFraction), (width * widthFactor) / origW)
      this.model.scale.set(scale)
      this.model.x = Math.round(width * 0.5 - origW * scale * centerX)
      this.model.y = Math.round(height * targetEyeY - origH * scale * eyeY)
      return
    }
    // 红刃的短舞台统一取头肩。第五版的发饰更靠近画布顶端，保留原有上边距。
    const kureha = /^kureha_(ver6|ver5|9thkac|666)$/.test(this.modelId)
    const closeUp = workbench || (panelOpen && kureha)
    const portraitFraction = closeUp ? 0.26 : width < 640 ? 0.57 : 0.56
    const scaleByHeight = (height * 0.94) / (origH * portraitFraction)
    const scaleByWidth = (width * (width < 640 ? 1.72 : 1.35)) / origW
    const scale = Math.min(scaleByHeight, scaleByWidth)

    this.model.scale.set(scale)
    this.model.x = width * 0.5
    const top = closeUp ? 0 : height * 0.04
    const lift = kureha && this.modelId !== 'kureha_ver5' ? origH * scale * 0.044 : 0
    this.model.y = Math.round(top - lift)
  }

  private sampleRemoteMouthTarget(): number {
    if (!this.analyser || !this.timeDomainBuffer) return 0
    this.analyser.getFloatTimeDomainData(this.timeDomainBuffer)
    let sum = 0
    for (const sample of this.timeDomainBuffer) sum += sample * sample
    const rms = Math.sqrt(sum / this.timeDomainBuffer.length)
    return clamp((rms - 0.008) * 6.5, 0, 1)
  }

  private readonly onFrame = (delta: number): void => {
    const dt = clamp(delta / 60, 0.001, 0.1)

    // 视线与头部角度平滑过渡
    const headLerp = 1 - Math.exp(-dt * 10)
    this.currentHeadDeg += (this.targetHeadDeg - this.currentHeadDeg) * headLerp
    if (Math.abs(this.targetHeadDeg - this.currentHeadDeg) < 0.05) {
      this.currentHeadDeg = this.targetHeadDeg
    }

    // 抢话只读取远端口型，试音仅影响画面。
    this.remoteMouthValue = this.remoteSpeechEnabled && this.remoteSource
      ? smoothMouth(this.remoteMouthValue, this.sampleRemoteMouthTarget(), dt)
      : 0
    const now = performance.now()
    if (now < this.synthEndsAt) {
      const elapsed = (now - this.synthStartedAt) / 1000
      const syllable = Math.abs(Math.sin(elapsed * Math.PI * 5.2))
      const modulation = 0.55 + 0.45 * Math.sin(elapsed * 3.7)
      const target = clamp(syllable * modulation * 0.92, 0.12, 0.95)
      this.mouthValue = Math.max(this.remoteMouthValue, smoothMouth(this.mouthValue, target, dt))
    } else {
      this.mouthValue = this.remoteMouthValue
    }
  }

  private applyModelParameters(model: Live2DModel): void {
    const core = model.internalModel.coreModel as CubismCoreModelLike
    if (this.mouthParamId !== null) {
      core.setParameterValueById(this.mouthParamId, this.mouthValue)
    }

    const gaze = clamp(this.currentHeadDeg / 55, -1, 1)
    const headAngleX = clamp(this.currentHeadDeg * 0.36, -20, 20)
    const gazeWeight = Math.abs(this.currentHeadDeg) > 0.2 ? 0.85 : 0.25
    const angleWeight = Math.abs(this.currentHeadDeg) > 0.2 ? 0.72 : 0.18

    core.setParameterValueById('ParamEyeBallX', gaze, gazeWeight)
    core.setParameterValueById('ParamAngleX', headAngleX, angleWeight)
  }
}
