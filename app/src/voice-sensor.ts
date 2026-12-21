import { VOICE_TTL_MS, type RoverPose, type VoiceDirection } from '../shared/protocol.ts'
import { sensorSnapshot, wrap, type SensorSnapshot } from '../shared/sensor.ts'

type Orientation = Pick<RoverPose, 'head_deg' | 'turn_rad'>
export const heading = (pose: Orientation) => wrap(pose.turn_rad * 180 / Math.PI + pose.head_deg)

// 只接收双耳测量和小车自身朝向。静音期间重读同一帧不能覆盖采样时朝向。
export class VoiceSensor {
  private sample?: VoiceDirection
  private sampleHeading = 0
  private notifiedAngle?: number
  private generation = 0

  get sourceVersion() { return this.generation }

  detach() { this.generation++ }

  reset() {
    this.detach()
    this.sample = undefined
    this.notifiedAngle = undefined
  }

  observe(voice: VoiceDirection, pose: Orientation, live: boolean): boolean {
    const previous = this.sample
    if (previous?.stereo && !voice.stereo) this.reset()
    if (previous?.detected && voice.detected && voice.timestamp_ms < previous.timestamp_ms) return false
    if (!live || !voice.detected) this.notifiedAngle = undefined
    if (!previous || previous.timestamp_ms !== voice.timestamp_ms || previous.stereo !== voice.stereo) {
      this.sample = voice
      this.sampleHeading = voice.sample_heading_deg ?? heading(pose)
    }
    if (!live || !voice.detected || !voice.stereo || voice.angle_deg === null) return false
    if (this.notifiedAngle !== undefined && previous) {
      // 转头可能改变节流尾帧的相对角度。静音重读旧样本不是新的声源变化。
      if (voice.timestamp_ms === previous.timestamp_ms) return false
      if (voice.timestamp_ms - previous.timestamp_ms < 320 && Math.abs(voice.angle_deg - this.notifiedAngle) < 12) return false
    }
    this.notifiedAngle = voice.angle_deg
    return true
  }

  // 节流后的最后一条消息可能使用更新的测量，下次跳变以实际推送角度为准。
  sent(angle: number | null) {
    if (angle !== null) this.notifiedAngle = angle
  }

  // 停车只取缓存，不访问音频节点或等待下一次采样。
  cached(now = Date.now()) {
    const sample = this.sample
    if (sample?.detected && now - sample.timestamp_ms <= VOICE_TTL_MS) return sample
  }

  // 只限制空闲时的连续采样。每次轮询都比较最后实发时间，停声后也会补齐尾帧。
  report(last: VoiceDirection | undefined, urgent: boolean, now = Date.now()) {
    const sample = this.sample
    if (!sample || (!last && !sample.detected && !urgent) ||
        (sample.detected && now - sample.timestamp_ms > VOICE_TTL_MS) ||
        (last?.timestamp_ms === sample.timestamp_ms && last.stereo === sample.stereo)) return
    if (!urgent && last?.detected && sample.detected && now - last.timestamp_ms < 200) return
    return sample
  }

  // 模型可能在控制端确认后才收齐整批结果。只能用这次动作确认时的姿态换算。
  receipt(previous: SensorSnapshot['voice'], pose: Orientation, current: boolean, now = Date.now()) {
    if (!current) return !previous.detected && !previous.stereo
      ? previous : sensorSnapshot(undefined, 0, pose.head_deg, 0, false).voice
    const latest = this.read(pose, now).voice
    if (latest.detected && previous.detected && previous.timestamp_ms >= latest.timestamp_ms &&
        now - previous.timestamp_ms <= VOICE_TTL_MS) {
      const age_ms = Math.max(0, now - previous.timestamp_ms)
      return age_ms === previous.age_ms ? previous : { ...previous, age_ms }
    }
    if (!latest.detected && !previous.detected && latest.stereo === previous.stereo) return previous
    return latest
  }

  read(pose: Orientation, now = Date.now()) {
    const sample = this.sample
    return sensorSnapshot(sample, heading(pose) - this.sampleHeading, pose.head_deg,
      now - (sample?.timestamp_ms ?? 0), sample?.stereo ?? false)
  }
}
