import { soundDirection, VOICE_TTL_MS, type VoiceDirection } from './protocol.ts'

export interface SensorSnapshot {
  head_deg: number
  voice: Pick<VoiceDirection, 'detected' | 'stereo' | 'angle_deg' | 'direction' | 'timestamp_ms' | 'confidence'> & {
    body_deg: number | null
    age_ms: number | null
    adjusted_by_turn?: true
  }
}

export function wrap(deg: number): number {
  const angle = deg % 360
  const normalized = angle > 180 ? angle - 360 : angle < -180 ? angle + 360 : angle
  return Math.round(normalized * 1e6) / 1e6 || 0
}

// 两端共用同一换算。turnedDeg 只包含采样后车身和支架实际转过的角度。
export function sensorSnapshot(voice: VoiceDirection | undefined, turnedDeg: number, headDeg: number,
  ageMs: number, stereo: boolean): SensorSnapshot {
  const head_deg = wrap(headDeg)
  if (!stereo || !voice?.detected || !voice.stereo || voice.angle_deg === null ||
      !Number.isFinite(voice.angle_deg) || !Number.isFinite(ageMs) || ageMs > VOICE_TTL_MS) {
    return { head_deg, voice: { detected: false, stereo, angle_deg: null, body_deg: null,
      direction: null, age_ms: null, timestamp_ms: 0, confidence: 0 } }
  }
  const angle_deg = wrap(voice.angle_deg - turnedDeg)
  return { head_deg, voice: {
    detected: true, stereo, angle_deg, body_deg: wrap(angle_deg + head_deg),
    direction: soundDirection(angle_deg), age_ms: Math.max(0, Math.round(ageMs)),
    timestamp_ms: voice.timestamp_ms, confidence: voice.confidence,
    ...(wrap(turnedDeg) !== 0 && { adjusted_by_turn: true }),
  } }
}

export const VIRTUAL_CAMERA_HFOV_DEG = 62
export const VIRTUAL_CAMERA_VFOV_DEG = 2 * Math.atan(Math.tan(VIRTUAL_CAMERA_HFOV_DEG * Math.PI / 360) * 16 / 9) * 180 / Math.PI

export function wrap360(deg: number) {
  const value = deg % 360
  return value < 0 ? value + 360 : value || 0
}

export function wrapSigned180(deg: number) {
  const value = wrap360(deg)
  return value >= 180 ? value - 360 : value
}

export function turnToAzimuth(view: number, target: number) {
  return Math.round(wrapSigned180(view - target) * 10) / 10
}

export interface SpatialReading {
  view_azimuth_deg: number
  visible_azimuth_deg: string
  voice_azimuth_deg: number | null
  voice_age_ms: number | null
}

function viewRange(range: string) {
  return range.replace('..', '°..') + '°'
}

export function sensorText(reading: SpatialReading) {
  const { view_azimuth_deg: view, visible_azimuth_deg: range, voice_azimuth_deg: voice } = reading
  if (voice === null) return ''
  return `[空间方位] 当前镜头朝向 ${view}°（视野 ${viewRange(range)}），说话声位于 ${voice}°`
}

export function sensorHud(reading: SpatialReading) {
  const { view_azimuth_deg: view, visible_azimuth_deg: range, voice_azimuth_deg: voice, voice_age_ms: age } = reading
  const info = voice === null || age === null ? 'NONE' : `${voice}° (${(age / 1000).toFixed(1)}s)`
  return `VIEW: ${view}° (${viewRange(range)}) | VOICE: ${info}`
}
