import { soundDirection, VOICE_TTL_MS, type VoiceDirection } from '../shared/protocol.ts'
import { matchEars, type EarReference } from './hrtf-calibration.ts'
import { wrap } from '../shared/sensor.ts'

// 双二阶低通去掉高频头影引起的相位畸变。左右使用同一滤波器，保留相对时延。
function lowPass(samples: Float32Array, mean: number, rate: number) {
  const k = Math.tan(Math.PI * Math.min(1450 / rate, 0.4))
  const norm = 1 / (1 + Math.SQRT2 * k + k * k)
  const b = k * k * norm
  const a1 = 2 * (1 - k * k) * norm, a2 = (Math.SQRT2 * k - 1 - k * k) * norm
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0
  return samples.map(sample => {
    const x = sample - mean
    const y = b * (x + 2 * x1 + x2) + a1 * y1 + a2 * y2
    x2 = x1; x1 = x
    y2 = y1; y1 = y
    return y
  })
}

// 两耳相距约 20 cm，连同绕射最多搜索 0.9 ms。左耳先到时 lag 为正。
export function binauralCues(left: Float32Array, right: Float32Array, sampleRate: number) {
  const n = left.length
  const max = Math.ceil(sampleRate * 0.0009)
  if (n !== right.length || !Number.isFinite(sampleRate) || max < 1 || n < max * 4) return null
  let l2 = 0, r2 = 0, lSum = 0, rSum = 0
  for (let i = 0; i < n; i++) {
    l2 += left[i] ** 2
    r2 += right[i] ** 2
    lSum += left[i]
    rSum += right[i]
  }
  // 排除直流偏置，避免常量缓冲区在所有时延上都得到满分。
  const lMean = lSum / n, rMean = rSum / n
  const left_rms = Math.sqrt(l2 / n - lMean ** 2), right_rms = Math.sqrt(r2 / n - rMean ** 2)
  if (!(Math.max(left_rms, right_rms) > 0.003 && Math.min(left_rms, right_rms) > 0.0001)) return null

  // 以同一窗口为中心对称分配时延，交换双耳并反转时延时仍比较同一批样本。
  const lowLeft = lowPass(left, lMean, sampleRate), lowRight = lowPass(right, rMean, sampleRate)
  function correlation(lag: number) {
    let cross = 0, a = 0, b = 0
    const leftOffset = Math.ceil(-lag / 2), rightOffset = Math.ceil(lag / 2)
    for (let i = max; i < n - max; i++) {
      const x = lowLeft[i + leftOffset], y = lowRight[i + rightOffset]
      cross += x * y
      a += x * x
      b += y * y
    }
    return cross / (Math.sqrt(a * b) || 1)
  }
  let peak = -1, lag = 0, tied = false
  for (let i = -max; i <= max; i++) {
    const value = correlation(i)
    if (value > peak) {
      peak = value
      lag = i
      tied = false
    } else if (value === peak) tied = true
  }
  // 反相纯音等信号可能有多个等高峰，按搜索顺序取第一个会偏向右侧。
  if (peak < 0.45 || tied) return null
  if (Math.abs(lag) < max) {
    const before = correlation(lag - 1), after = correlation(lag + 1)
    lag += (after - before) / (2 * (2 * peak - (before + after)) || 1)
  }
  return { left_rms, right_rms, peak, delayUs: lag * 1e6 / sampleRate, ildDb: 20 * (Math.log10(left_rms) - Math.log10(right_rms)) }
}

// Chrome HRTF 试音标定值（微秒、度）。接近侧面时时延趋于饱和。
const delayCurve = [[0, 0], [135, 10], [270, 20], [470, 35], [590, 45],
  [710, 60], [770, 70], [805, 80], [850, 90]]

function delayAngle(us: number) {
  for (let i = 1; i < delayCurve.length; i++) {
    const [end, to] = delayCurve[i]
    if (us > end) continue
    const [start, from] = delayCurve[i - 1]
    return from + (to - from) * (us - start) / (end - start)
  }
  return 90
}

export function analyseStereo(left: Float32Array, right: Float32Array, sampleRate: number, bank?: EarReference[]) {
  const cues = binauralCues(left, right, sampleRate)
  if (!cues) return null
  const { delayUs, ildDb, peak, left_rms, right_rms } = cues
  const itd = Math.sign(delayUs) * delayAngle(Math.abs(delayUs))
  // 谐波频谱会改变声强差。用它校正时延角，并限制单帧校正幅度。
  const ild = Math.sign(ildDb) * Math.min(90, Math.abs(ildDb) * 24)
  const angle_deg = itd + Math.max(-8, Math.min(8, (ild - itd) * 0.15))
  // 仅虚拟收音使用本机标定。高位侧方和斜前方的时延会重叠，优先相信匹配良好的多频带响应。
  const match = bank && matchEars(left, right, sampleRate, bank)
  if (match) {
    const weight = Math.min(0.95, (match.score - 0.9) * 10)
    return { angle_deg: angle_deg + weight * (match.angle - angle_deg),
      confidence: Math.min(1, peak) * match.score, left_rms, right_rms }
  }
  const confidence = Math.min(1, peak) * (1 - Math.min(0.8, Math.abs(ild - itd) / 180))
  if (confidence < 0.4) return null
  return { angle_deg, confidence, left_rms, right_rms }
}

export function noVoice(stereo: boolean): VoiceDirection {
  return { detected: false, stereo, angle_deg: null, direction: null,
    confidence: 0, timestamp_ms: 0, left_rms: 0, right_rms: 0 }
}

export class VoiceLatch {
  private last = noVoice(true)
  private weight = 0
  private angle = 0
  private confidence = 0

  update(frame: ReturnType<typeof analyseStereo>, now = Date.now(), heading = 0) {
    if (!frame) return
    const gap = now - this.last.timestamp_ms
    // 一段话内部按能量加权。长句逐渐淡出旧样本，停顿后下一句重新估计。
    const old = gap >= 320 ? 0 : this.weight * Math.exp(-gap / 350)
    const weight = (frame.left_rms ** 2 + frame.right_rms ** 2) * frame.confidence
    this.weight = old + weight
    // 只用采样时小车自身朝向的变化校正旧样本，不能把不同镜头朝向下的角度直接平均。
    const turned = wrap(heading - (this.last.sample_heading_deg ?? heading))
    const previous = wrap(this.angle - turned)
    const hasPrior = this.last.detected && gap <= VOICE_TTL_MS
    let measured = frame.angle_deg
    // 双耳时差无法区分前后。只有转身后的历史方向明确支持后方时才采用镜像角。
    if (hasPrior && Math.abs(previous) > 95 && Math.abs(measured) < 88) {
      const rear = measured >= 0 ? 180 - measured : -180 - measured
      const frontDist = Math.abs(wrap(measured - previous))
      const rearDist = Math.abs(wrap(rear - previous))
      if (rearDist <= 45 && rearDist + 15 < frontDist) measured = rear
    }
    this.angle = hasPrior && old > 0 ? wrap(previous + (weight / this.weight) * wrap(measured - previous)) : measured
    this.confidence = (old * this.confidence + weight * frame.confidence) / this.weight
    const angle_deg = Math.round(this.angle * 10) / 10
    this.last = { ...frame, detected: true, stereo: true, angle_deg, direction: soundDirection(angle_deg),
      confidence: Math.round(this.confidence * 100) / 100, timestamp_ms: now, sample_heading_deg: wrap(heading) }
  }

  snapshot(now = Date.now()): VoiceDirection {
    return now - this.last.timestamp_ms > VOICE_TTL_MS ? noVoice(true) : { ...this.last }
  }

  reset() {
    this.last = noVoice(true)
    this.weight = this.angle = this.confidence = 0
  }
}

export class StereoVoiceAnalyser {
  private readonly latch = new VoiceLatch()
  private bank?: EarReference[]
  private readonly left = new Float32Array(2048)
  private readonly right = new Float32Array(2048)
  private readonly channels: AnalyserNode[]

  constructor(private readonly ctx: AudioContext, source: AudioNode, calibration?: Promise<EarReference[]>) {
    void calibration?.then(bank => { this.bank = bank }).catch(() => {
      console.warn('浏览器不支持离线双耳标定，使用时延与声强差估角')
    })
    const splitter = ctx.createChannelSplitter(2)
    source.connect(splitter)
    this.channels = [0, 1].map(index => {
      const analyser = ctx.createAnalyser()
      analyser.fftSize = this.left.length
      splitter.connect(analyser, index)
      return analyser
    })
  }

  sample(heading = 0) {
    if (this.ctx.state !== 'running') return
    this.channels[0].getFloatTimeDomainData(this.left)
    this.channels[1].getFloatTimeDomainData(this.right)
    this.latch.update(analyseStereo(this.left, this.right, this.ctx.sampleRate, this.bank), Date.now(), heading)
  }

  snapshot() { return this.latch.snapshot() }
  reset() { this.latch.reset() }
}
