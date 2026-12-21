import { VOICE_TTL_MS, type VoiceDirection } from '../shared/protocol.ts'
import { turnToAzimuth, VIRTUAL_CAMERA_HFOV_DEG, wrap360, wrapSigned180, type SensorSnapshot } from '../shared/sensor.ts'

export { VIRTUAL_CAMERA_HFOV_DEG, wrap360, wrapSigned180 }
const RAD = Math.PI / 180
const MIN_HFOV_DEG = 30
const MAX_HFOV_DEG = 120
export const DEFAULT_DEVICE_HFOV_DEG = 49

function validHfov(deg?: number): deg is number {
  return deg !== undefined && deg >= MIN_HFOV_DEG && deg <= MAX_HFOV_DEG
}

export function configuredHfov(search = globalThis.location?.search, fallback = import.meta.env?.VITE_CAMERA_HFOV_DEG) {
  const params = new URLSearchParams(search)
  const degrees = Number(params.get('hfov'))
  const focal = Number(params.get('focal35'))
  const equivalent = focal > 0 ? 2 * Math.atan((18 * 9 / 16) / focal) / RAD : 0
  return [degrees, equivalent, Number(fallback)].find(validHfov)
}

export type CompassTick = { deg: number, x: number, major: boolean }

export function projectCompassTicks(centerDeg: number, hfovDeg: number, width = SAMPLE_WIDTH) {
  const half = Math.max(MIN_HFOV_DEG, Math.min(MAX_HFOV_DEG, hfovDeg)) / 2
  const scale = Math.tan(half * RAD)
  const ticks: CompassTick[] = []
  // 按从左到右的顺序枚举，跨过 0° 时只折回刻度值。
  const first = Math.ceil((centerDeg - half - 0.35) / 10) * 10
  for (let angle = first; angle <= centerDeg + half + 0.35; angle += 10) {
    const offset = wrapSigned180(angle - centerDeg)
    if (Math.abs(offset) >= 85) continue
    const x = width / 2 * (1 + Math.tan(offset * RAD) / scale)
    ticks.push({ deg: wrap360(angle), x: x < 1e-9 ? 0 : Math.min(width, x), major: angle % 30 === 0 })
  }
  return ticks
}

export const SAMPLE_WIDTH = 360
export const SAMPLE_Y = 212
export const SAMPLE_HEIGHT = 216
const BAND_HEIGHT = SAMPLE_HEIGHT / 2
const ROW_STEP = 4
const COL_STEP = 3
const COLUMNS = SAMPLE_WIDTH / COL_STEP
const HALF = COLUMNS / 2
const MIN_OVERLAP = Math.max(24, Math.floor(COLUMNS * 0.2))

// 上下两带按固定行步长和列宽采样，差分位置正好在相邻采样列交界处。
function gradients(rgba: Uint8ClampedArray, startRow: number) {
  const g = new Float32Array(COLUMNS)
  if (rgba.length < SAMPLE_WIDTH * SAMPLE_HEIGHT * 4) return g
  let rows = 0
  for (let row = startRow + Math.floor(ROW_STEP / 2); row < startRow + BAND_HEIGHT; row += ROW_STEP) {
    rows++
    let p = row * SAMPLE_WIDTH * 4
    for (let i = 0; i < COLUMNS; i++) {
      let sum = 0
      for (let j = 0; j < COL_STEP; j++, p += 4) sum += rgba[p] + 2 * rgba[p + 1] + rgba[p + 2]
      g[i] += sum
    }
  }
  const norm = rows * COL_STEP * 4
  if (norm === 0) return g
  for (let i = COLUMNS - 1; i > 0; i--) g[i] = (g[i] - g[i - 1]) / norm
  g[0] = 0
  return g
}

function combined(top: Float32Array, bottom: Float32Array) {
  const g = new Float32Array(COLUMNS)
  for (let i = 1; i < COLUMNS; i++) g[i] = (top[i] + bottom[i]) / 2
  return g
}

function hasTexture(g: Float32Array) {
  let energy = 0
  for (let i = 1; i < COLUMNS; i++) energy += g[i] * g[i]
  return energy >= COLUMNS
}

// 用正切差角公式把当前列投回上一帧，仅在重叠区内去均值并归一化。
function ncc(prev: Float32Array, curr: Float32Array, tanHalf: number, tanTurn: number) {
  const shift = HALF * tanTurn / tanHalf
  const slope = tanTurn * tanHalf / HALF
  let n = 0, a = 0, b = 0, aa = 0, bb = 0, ab = 0
  for (let i = 1; i < COLUMNS; i++) {
    const u = i - HALF
    const divisor = 1 + u * slope
    if (divisor <= 0) continue
    const p = HALF + (u - shift) / divisor
    if (p < 1 || p >= COLUMNS - 1) continue
    const j = Math.floor(p)
    const x = prev[j] + (prev[j + 1] - prev[j]) * (p - j)
    const y = curr[i]
    n++
    a += x
    b += y
    aa += x * x
    bb += y * y
    ab += x * y
  }
  if (n < MIN_OVERLAP) return 0
  aa -= a * a / n
  bb -= b * b / n
  if (aa < n || bb < n) return 0
  return (ab - a * b / n) / Math.sqrt(aa * bb)
}

function peak(min: number, max: number, score: (deg: number) => number, step = 1) {
  const scores = new Float64Array((max - min) / step + 1)
  let best = 0
  for (let i = 0; i < scores.length; i++) {
    scores[i] = score(min + i * step)
    if (scores[i] > scores[best]) best = i
  }
  let deg = min + best * step
  if (best > 0 && best + 1 < scores.length) {
    const left = scores[best - 1], right = scores[best + 1]
    const curvature = 2 * scores[best] - left - right
    if (curvature > 0) deg += step * (right - left) / (2 * curvature)
  }
  return { deg, value: score(deg), scores }
}

function visualTurn(prev: Float32Array, curr: Float32Array, hfov: number) {
  if (!hasTexture(prev) || !hasTexture(curr)) return
  const tanHalf = Math.tan(hfov * RAD / 2)
  if (ncc(prev, curr, tanHalf, 0) > 0.98) return 0
  const range = Math.min(80, Math.floor(hfov * 0.8))
  const match = peak(-range, range, deg => ncc(prev, curr, tanHalf, Math.tan(deg * RAD)), 0.5)
  if (match.value >= 0.82) return match.deg
}

type Sample = { heading: number, top: Float32Array, bottom: Float32Array }

export class CameraCompass {
  private originHeadingDeg?: number
  private readonly originCenterAzimuthDeg: number
  private readonly locked: boolean
  private reference?: Sample
  private confidence = 0
  private hfov: number
  private visualOffsetDeg = 0
  private center = 0
  private readonly seen = new Uint8Array(36)
  private voiceSample?: { timestamp: number, azimuth: number }

  constructor(private readonly virtual = false, hfovDeg = configuredHfov()) {
    const override = validHfov(hfovDeg) ? hfovDeg : undefined
    this.locked = virtual || override !== undefined
    this.hfov = virtual ? VIRTUAL_CAMERA_HFOV_DEG : override ?? DEFAULT_DEVICE_HFOV_DEG
    this.originCenterAzimuthDeg = this.hfov / 2
    this.center = this.originCenterAzimuthDeg
  }

  get hfovDeg() { return this.hfov }
  get centerAzimuthDeg() { return this.center }

  centerAt(headingDeg?: number): number {
    if (headingDeg === undefined) return this.center
    this.originHeadingDeg ??= headingDeg
    const delta = wrapSigned180(headingDeg - this.originHeadingDeg)
    // 自标定只修正焦距，不改变首帧的世界方向。
    return wrap360(this.originCenterAzimuthDeg - delta - this.visualOffsetDeg)
  }

  angleToAzimuth(targetAzimuthDeg: number, headingDeg?: number): number {
    return turnToAzimuth(this.centerAt(headingDeg), targetAzimuthDeg)
  }

  // 在采样时固定声源方向，之后即使画面修正了手动转动的偏移，也不移动旧声源。
  observeVoice(sample: VoiceDirection, headingDeg: number) {
    if (!sample.detected || !sample.stereo || sample.angle_deg === null || !Number.isFinite(sample.angle_deg)) {
      this.voiceSample = undefined
      return
    }
    if (this.voiceSample && sample.timestamp_ms <= this.voiceSample.timestamp) return
    const view = this.centerAt(sample.sample_heading_deg ?? headingDeg)
    this.voiceSample = { timestamp: sample.timestamp_ms, azimuth: wrap360(view - sample.angle_deg) }
  }

  spatialState(headingDeg: number, voice?: SensorSnapshot['voice']) {
    const { center_azimuth_deg, ...coverage } = this.snapshot(headingDeg)
    let azimuth: number | null = null, age: number | null = null
    if (voice?.detected && voice.stereo && voice.angle_deg !== null && Number.isFinite(voice.angle_deg) &&
        voice.age_ms !== null && voice.age_ms >= 0 && voice.age_ms <= VOICE_TTL_MS) {
      // 控制端回执中的偏角已按确认姿态补偿过转动，不能再扣一次转角。
      const sample = this.voiceSample
      const angle = sample && sample.timestamp === voice.timestamp_ms
        ? sample.azimuth : wrap360(this.centerAt(headingDeg) - voice.angle_deg)
      azimuth = Math.round(angle) % 360
      age = voice.age_ms
    }
    return {
      view_azimuth_deg: center_azimuth_deg, ...coverage,
      voice_azimuth_deg: azimuth, voice_age_ms: age,
    }
  }

  snapshot(headingDeg?: number) {
    const center = this.centerAt(headingDeg)
    const rounded = (deg: number) => Math.round(wrap360(deg)) % 360
    const unseen: [number, number][] = []
    let seenCount = 0
    for (let b = 0; b < this.seen.length;) {
      if (this.seen[b]) {
        seenCount++
        b++
        continue
      }
      const start = b
      while (b < this.seen.length && !this.seen[b]) b++
      // 首尾两段在 0° 处相接，合成一个跨零区间。
      if (b === this.seen.length && start > 0 && !this.seen[0]) {
        unseen[0][0] = start * 10
      } else {
        unseen.push([start * 10, b * 10])
      }
    }
    return {
      center_azimuth_deg: rounded(center),
      visible_azimuth_deg: `${rounded(center - this.hfov / 2)}..${rounded(center + this.hfov / 2)}`,
      explored_percent: Math.round(seenCount * 100 / this.seen.length),
      unseen_azimuth_deg: unseen.map(([start, end]) => `${start}..${end}`),
    }
  }

  update(headingDeg: number, strip?: Uint8ClampedArray, moving = false,
    acceptFrame?: (ticks: CompassTick[]) => boolean) {
    if (!this.virtual && strip && !moving) {
      const sample = { heading: headingDeg, top: gradients(strip, 0), bottom: gradients(strip, SAMPLE_HEIGHT / 2) }
      if (this.reference) this.track(this.reference, sample)
      this.reference = sample
    }
    this.center = this.centerAt(headingDeg)
    const ticks = projectCompassTicks(this.center, this.hfov)
    // 编码前要先画刻度，但编码失败的画面不能计入已看范围。
    if (acceptFrame && !acceptFrame(ticks)) return ticks
    if (!moving) {
      const limit = Math.max(10, this.hfov / 2 - 4)
      for (let b = 0; b < this.seen.length; b++) {
        if (Math.abs(wrapSigned180(b * 10 + 5 - this.center)) <= limit) this.seen[b] = 1
      }
    }
    return ticks
  }

  private track(prev: Sample, curr: Sample) {
    const turn = wrapSigned180(curr.heading - prev.heading)
    const magnitude = Math.abs(turn)
    if (magnitude < 0.2) {
      const top = visualTurn(prev.top, curr.top, this.hfov)
      if (top === undefined || Math.abs(top) < 0.2) return
      const bottom = visualTurn(prev.bottom, curr.bottom, this.hfov)
      if (bottom === undefined || Math.abs(bottom) < 0.2 || top * bottom < 0 || Math.abs(top - bottom) > 1.5) return
      this.visualOffsetDeg = wrapSigned180(this.visualOffsetDeg + (top + bottom) / 2 - turn)
    } else if (!this.locked && magnitude >= 8 && magnitude <= 48) {
      const a = combined(prev.top, prev.bottom)
      const b = combined(curr.top, curr.bottom)
      if (!hasTexture(a) || !hasTexture(b)) return
      const tangent = Math.tan(turn * RAD)
      const match = peak(MIN_HFOV_DEG, 115, fov => ncc(a, b, Math.tan(fov * RAD / 2), tangent))
      if (match.value < 0.72) return
      const median = match.scores.sort()[match.scores.length >> 1]
      if (match.value - median < 0.12) return
      const weight = match.value * match.value
      this.hfov += (match.deg - this.hfov) * weight / (this.confidence + weight)
      this.confidence = Math.min(4, this.confidence + weight)
    }
  }
}
