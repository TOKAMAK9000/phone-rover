import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sensorHud, sensorSnapshot, sensorText } from '../shared/sensor.ts'
import { soundDirection, VOICE_TTL_MS, type VoiceDirection } from '../shared/protocol.ts'
import { VoiceSensor } from '../src/voice-sensor.ts'
import { CameraCompass } from '../src/camera-compass.ts'
import { noVoice, VoiceLatch } from '../src/sound-localization.ts'

const front = { head_deg: 0, turn_rad: 0 }
function sample(angle_deg: number, timestamp_ms = 1000): VoiceDirection {
  return { detected: true, stereo: true, angle_deg, direction: soundDirection(angle_deg),
    timestamp_ms, confidence: 0.8, left_rms: 0.3, right_rms: 0.2 }
}

test('双耳采样时锁定世界方位，转动车身和云台后 HUD、文本与回执共用同一方向', () => {
  const sensor = new VoiceSensor()
  const compass = new CameraCompass(true)
  compass.update(0)
  const voice = { ...sample(-41), sample_heading_deg: 0 }
  sensor.observe(voice, front, true)
  compass.observeVoice(voice, 23)
  for (const view of [31, 72, 178, 328]) {
    const heading = 31 - view
    const pose = { head_deg: 23, turn_rad: (heading - 23) * Math.PI / 180 }
    assert.equal(sensor.observe({ ...voice }, pose, true), false)
    compass.update(heading)
    const reading = compass.spatialState(heading, sensor.read(pose, 1400).voice)
    assert.equal(reading.view_azimuth_deg, view)
    assert.equal(reading.voice_azimuth_deg, 72)
    if (view === 178) {
      assert.equal(sensorHud(reading), 'VIEW: 178° (147°..209°) | VOICE: 72° (0.4s)')
      assert.equal(sensorText(reading), '[空间方位] 当前镜头朝向 178°（视野 147°..209°），说话声位于 72°')
    }
  }
  const crossed = sensorSnapshot(sample(80), -80, 40, 100, true)
  assert.equal(crossed.voice.angle_deg, 160)
  assert.equal(crossed.voice.body_deg, -160)
})

test('背对声源后双耳再次采样，沿用后半球方向，绝对方位仍在原刻度附近', () => {
  const compass = new CameraCompass(false, 94)
  compass.update(0)
  const latch = new VoiceLatch()
  const signal = { left_rms: 0.2, right_rms: 0.1, confidence: 1 }
  latch.update({ ...signal, angle_deg: -41 }, 1000, 0)
  latch.update({ ...signal, angle_deg: -58 }, 2100, -281)
  const voice = latch.snapshot(2100)
  assert.equal(voice.angle_deg, -122)
  compass.observeVoice(voice, -281)
  const state = compass.spatialState(-281, sensorSnapshot(voice, 0, 0, 400, true).voice)
  assert.equal(sensorHud(state), 'VIEW: 328° (281°..15°) | VOICE: 90° (0.4s)')
  assert.equal(compass.angleToAzimuth(state.voice_azimuth_deg!, -281), -122)
})

test('新发言与累计跳变达到 12° 才触发推送，反复采样不反复发送', () => {
  const sensor = new VoiceSensor()
  const update = (deg: number, time: number) => sensor.observe(sample(deg, time), front, true)
  assert.equal(sensor.observe(sample(0), front, false), false)
  assert.equal(update(0, 1000), true)
  assert.equal(update(0, 1000), false)
  assert.equal(update(-7, 1040), false)
  assert.equal(update(-12, 1080), true)
  assert.equal(update(-12, 1399), false)
  assert.equal(update(-12, 1719), true)
  assert.equal(update(36, 1759), true)
})

test('转头中的同句加权和延迟取样都以测量时朝向为准', () => {
  const latch = new VoiceLatch()
  const signal = { left_rms: 0.15, right_rms: 0.08, confidence: 0.9 }
  latch.update({ ...signal, angle_deg: 40 }, 1000, 0)
  latch.update({ ...signal, angle_deg: 18.4 }, 1200, 21.6)
  assert.equal(latch.snapshot(1200).angle_deg, 18.4)
  const sensor = new VoiceSensor()
  const pose = { ...front, head_deg: 35 }
  sensor.observe(latch.snapshot(1200), pose, true)
  assert.equal(sensor.read(pose, 1300).voice.angle_deg, 5)
  assert.equal(sensor.read(pose, 1300).voice.body_deg, 40)
})

test('OpenAI 合并推送后的下一次跳变以实际发出的角度为准', () => {
  const sensor = new VoiceSensor()
  const update = (deg: number, time: number) => sensor.observe(sample(deg, time), front, true)
  assert.equal(update(0, 1000), true)
  assert.equal(update(12, 1100), true)
  assert.equal(update(23, 1360), false)
  sensor.sent(sensor.read(front, 1400).voice.angle_deg)
  assert.equal(update(11, 1440), true)
})

test('OpenAI 等待尾发期间转头，静音时反复读取原样本不触发新推送', () => {
  const sensor = new VoiceSensor()
  const voice = sample(40)
  assert.equal(sensor.observe(voice, front, true), true)
  const turned = { ...front, head_deg: 20 }
  sensor.sent(sensor.read(turned, 1400).voice.angle_deg)
  for (let i = 0; i < 500; i++) assert.equal(sensor.observe({ ...voice }, turned, true), false)
  assert.equal(sensor.observe(sample(40, 1900), turned, true), true)
})

test('20 秒静音锁存到期、单声道和通话清理均不再推送旧方向', () => {
  const sensor = new VoiceSensor()
  const pose = { head_deg: -25, turn_rad: 0 }
  sensor.observe(sample(25), pose, true)
  const compass = new CameraCompass(true)
  const read = (now: number) => compass.spatialState(-25, sensor.read(pose, now).voice)
  assert.equal(sensorHud(read(21000)), 'VIEW: 31° (0°..62°) | VOICE: 6° (20.0s)')
  assert.equal(sensorHud(read(21001)), 'VIEW: 31° (0°..62°) | VOICE: NONE')
  assert.equal(read(21001).voice_age_ms, null)
  assert.equal(sensorText(compass.spatialState(-25, sensorSnapshot(sample(25), 0, -25, 0, false).voice)), '')
  sensor.reset()
  assert.equal(sensor.read(front, 1100).voice.detected, false)
})

test('控制端立即收到换边、动作中的每次更新和空闲节流窗口内的最后一帧', () => {
  const sensor = new VoiceSensor()
  let last: VoiceDirection | undefined
  const sent: number[] = []
  function observe(angle: number, timestamp: number, pending = false, now = timestamp) {
    const changed = sensor.observe(sample(angle, timestamp), front, true)
    const report = sensor.report(last, changed || pending, now)
    if (report) {
      sent.push(report.timestamp_ms)
      last = report
    }
  }
  observe(72, 1000)
  observe(70, 1040)
  observe(-68, 1080)
  observe(-67, 1120, true)
  observe(-66, 1160, true)
  observe(-66, 1160, true)
  observe(-65, 1200)
  observe(-64, 1240)
  assert.deepEqual(sent, [1000, 1080, 1120, 1160])
  assert.equal(sensor.cached(1250)?.timestamp_ms, 1240)
  observe(-64, 1240, false, 1360)
  observe(72, 1000, true, 1380)
  assert.deepEqual(sent, [1000, 1080, 1120, 1160, 1240])
})

test('JPEG 或文本推送后立即停车，补上控制往返期间的更新，按半途停下的朝向扣角', () => {
  const sensor = new VoiceSensor()
  sensor.observe(sample(71.7, 34345), front, true)
  const original = sensor.read(front, 34345).voice
  sensor.observe(sample(-68.4, 34460), front, true)
  const pushed = sensor.read(front, 34462)
  const reading = new CameraCompass(true).spatialState(0, pushed.voice)
  assert.match(sensorHud(reading), /VOICE: 99°/)
  assert.match(sensorText(reading), /说话声位于 99°/)
  assert.equal(sensor.cached(34463)?.timestamp_ms, pushed.voice.timestamp_ms)
  const receipt = sensor.receipt(original, front, true, 34464)
  assert.equal(receipt.timestamp_ms, 34460)
  assert.equal(receipt.angle_deg, -68.4)
  sensor.observe(sample(-66, 34500), { head_deg: 4, turn_rad: 2 * Math.PI / 180 }, true)
  const stopped = sensor.receipt(receipt, { head_deg: 6, turn_rad: 7 * Math.PI / 180 }, true, 34508)
  assert.equal(stopped.angle_deg, -73)
  assert.equal(stopped.body_deg, -67)
  assert.equal(stopped.adjusted_by_turn, true)
  assert.equal(stopped.timestamp_ms, 34500)
})

test('短转身和转头之间的采样只扣除剩余转角，批量回执各用自己的确认姿态', () => {
  const sensor = new VoiceSensor()
  sensor.observe(sample(81, 1000), front, true)
  const old = sensor.read(front, 1002).voice
  sensor.observe({ ...sample(-46, 1080), sample_heading_deg: 4 }, front, true)
  const moved = sensor.receipt(old, { ...front, turn_rad: 8 * Math.PI / 180 }, true, 1130)
  const looked = sensor.receipt(old, { ...front, head_deg: 10 }, true, 1140)
  assert.deepEqual([moved.angle_deg, moved.body_deg, moved.timestamp_ms], [-50, -50, 1080])
  assert.deepEqual([looked.angle_deg, looked.body_deg, looked.timestamp_ms], [-52, -42, 1080])
  assert.deepEqual(sensor.receipt(looked, front, true, 1150), { ...looked, age_ms: 70 })
})

test('旧回执跨复位、挂断、静音、单声道和有效期边界均不能恢复方位', () => {
  const sensor = new VoiceSensor()
  sensor.observe(sample(56), front, true)
  const old = sensor.read(front, 1000).voice
  const cutoff = 1000 + VOICE_TTL_MS
  assert.equal(sensor.receipt(old, front, true, cutoff).detected, true)
  assert.equal(sensor.receipt(old, front, true, cutoff + 1).detected, false)
  assert.equal(sensor.cached(cutoff + 1), undefined)
  const source = sensor.sourceVersion
  sensor.reset()
  sensor.observe(sample(-62, cutoff + 2), front, true)
  assert.notEqual(source, sensor.sourceVersion)
  assert.equal(sensor.receipt(old, front, source === sensor.sourceVersion, cutoff + 3).detected, false)
  const nextSource = sensor.sourceVersion
  sensor.observe(noVoice(false), front, true)
  assert.notEqual(nextSource, sensor.sourceVersion)
  assert.equal(sensor.receipt(old, front, true, cutoff + 4).detected, false)
  assert.equal(sensor.cached(cutoff + 4), undefined)
})

test('等待提交时另一页接管声源，作废旧回执但不改变本页实时读数', () => {
  const sensor = new VoiceSensor()
  sensor.observe(sample(56), front, true)
  const old = sensor.read(front, 1000).voice
  const version = sensor.sourceVersion
  sensor.detach()
  sensor.observe(sample(-45, 1040), front, true)
  assert.equal(sensor.receipt(old, front, sensor.sourceVersion === version, 1050).detected, false)
  assert.equal(sensor.read(front, 1050).voice.angle_deg, -45)
})
