import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analyseStereo, binauralCues, noVoice, VoiceLatch } from '../src/sound-localization.ts'
import { earReference } from '../src/hrtf-calibration.ts'
import { soundDirection, VOICE_TTL_MS } from '../shared/protocol.ts'

function noise(seed: number) {
  return Float32Array.from({ length: 2048 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed / 2 ** 32 - 0.5) * 0.25
  })
}

test('双耳 PCM 在不同采样率、时延和声强差下方向一致，左右交换反号', () => {
  const left = noise(42)
  for (const rate of [44100, 48000]) {
    for (const [us, db, expected] of [[0, 0, 0], [470, 1.7, 35], [830, 2.7, 85]]) {
      const shift = Math.round(rate * us / 1e6)
      const right = left.map((_, i) => (left[i - shift] ?? 0) / 10 ** (db / 20))
      const cues = binauralCues(left, right, rate)!
      assert.ok(Math.abs(cues.delayUs - us) < 13)
      assert.ok(Math.abs(cues.ildDb - db) < 0.2)
      const a = analyseStereo(left, right, rate)!
      const b = analyseStereo(right, left, rate)!
      assert.ok(a.confidence > 0.7 && a.confidence <= 1)
      assert.ok(Math.abs(a.angle_deg - expected) < 6 && Math.abs(b.angle_deg + expected) < 6)
      assert.equal(soundDirection(a.angle_deg), expected ? 'left' : 'center')
      assert.equal(soundDirection(b.angle_deg), expected ? 'right' : 'center')
    }
  }
})

test('单帧带噪信号交换左右耳后互相关峰值相同，时延、声强差和角度严格反号', () => {
  const left = noise(42), background = noise(15)
  for (const shift of [22, 23]) {
    const right = left.map((_, i) => 0.68 * (left[i - shift] ?? 0) + 0.13 * background[i])
    const a = binauralCues(left, right, 48000)!, b = binauralCues(right, left, 48000)!
    assert.equal(a.peak, b.peak)
    assert.equal(a.delayUs, -b.delayUs)
    assert.equal(a.ildDb, -b.ildDb)
    assert.equal(analyseStereo(left, right, 48000)!.angle_deg, -analyseStereo(right, left, 48000)!.angle_deg)
  }
})

test('反相纯音出现并列时延峰时不按搜索顺序猜方向', () => {
  const left = Float32Array.from({ length: 2048 }, (_, i) => 0.08 * Math.sin(2 * Math.PI * 750 * i / 48000))
  const right = left.map(x => -x)
  assert.equal(binauralCues(left, right, 48000), null)
  assert.equal(binauralCues(right, left, 48000), null)
})

test('高频分量到达次序相反时，低频时延仍能识别领先耳', () => {
  const rate = 48000
  const wave = (t: number, hz: number) => Math.sin(2 * Math.PI * hz * t / rate)
  const channel = (shift: number) => Float32Array.from({ length: 2048 }, (_, i) =>
    0.05 * wave(i - shift, 380) + 0.04 * wave(i - shift, 790) + 0.18 * wave(i + shift, 6100))
  const cues = binauralCues(channel(0), channel(24), rate)!
  assert.ok(Math.abs(cues.delayUs - 500) < 25)
})

test('标定频谱利用声强差区分时延相同的侧方和斜前方，交换双耳方向反转', () => {
  for (const rate of [44100, 48000]) {
    const lag = Math.round(rate * 0.00058)
    const pulse = (index: number, gain: number) => {
      const x = new Float32Array(512)
      x[index] = gain
      return x
    }
    const bank = [earReference(45, pulse(0, 1), pulse(lag, 0.85), rate),
      earReference(85, pulse(0, 1), pulse(lag, 0.35), rate)]
    const left = noise(76)
    for (const [gain, angle] of [[0.85, 45], [0.35, 85]]) {
      const right = left.map((_, i) => (left[i - lag] ?? 0) * gain)
      const a = analyseStereo(left, right, rate, bank)!
      const b = analyseStereo(right, left, rate, bank)!
      assert.ok(Math.abs(a.angle_deg - angle) < 5 && Math.abs(a.angle_deg + b.angle_deg) < 0.1)
    }
  }
})

test('静音、单耳缺失、直流和不相关声道不产生方位', () => {
  const silent = new Float32Array(2048)
  const dc = new Float32Array(2048).fill(0.05)
  const signal = noise(42)
  for (const [left, right] of [[silent, silent], [dc, dc], [signal, silent],
    [signal, noise(120)], [signal, signal.subarray(1)]]) {
    assert.equal(analyseStereo(left, right, 48000), null)
  }
  assert.equal(noVoice(false).stereo, false)
})

test('同句能量加权，换气和静音保留结果，新句重置，20 秒后失效', () => {
  const latch = new VoiceLatch()
  const frame = { angle_deg: 35, left_rms: 0.2, right_rms: 0.15, confidence: 0.9 }
  latch.update(frame, 1000)
  latch.update(null, 1100)
  latch.update({ ...frame, left_rms: 0.01, right_rms: 0.02, angle_deg: -50 }, 1220)
  assert.ok(latch.snapshot(1230).angle_deg! > 30)
  latch.update({ ...frame, angle_deg: -50 }, 1600)
  const saved = latch.snapshot(1600)
  assert.equal(saved.angle_deg, -50)
  assert.equal(saved.direction, 'right')
  latch.update(null, 1900)
  assert.deepEqual(latch.snapshot(1600 + VOICE_TTL_MS), saved)
  assert.deepEqual(latch.snapshot(1601 + VOICE_TTL_MS), noVoice(true))
})

test('转身后再开口保持后半球方位，过期或重置后按新声源定位', () => {
  for (const side of [1, -1]) {
    const latch = new VoiceLatch()
    const frame = { angle_deg: 0, left_rms: 0.2, right_rms: 0.15, confidence: 0.9 }
    const speech = { ...frame, angle_deg: -58 * side }
    const heading = -240 * side
    latch.update(frame, 1000)
    latch.update(speech, 2000, heading)
    assert.equal(latch.snapshot(2000).angle_deg, -122 * side)
    latch.update(speech, 2000 + VOICE_TTL_MS + 1, heading)
    assert.equal(latch.snapshot(2000 + VOICE_TTL_MS + 1).angle_deg, speech.angle_deg)
    latch.update(frame, 30000)
    latch.update(speech, 31000, heading)
    assert.equal(latch.snapshot(31000).angle_deg, -122 * side)
    latch.reset()
    assert.deepEqual(latch.snapshot(31001), noVoice(true))
    latch.update(speech, 31002, heading)
    assert.equal(latch.snapshot(31002).angle_deg, speech.angle_deg)
  }
})

test('同一句话跨过正后方时沿圆周平滑，不把相反符号的后方角平均到正前方', () => {
  const latch = new VoiceLatch()
  const frame = { angle_deg: 0, left_rms: 0.2, right_rms: 0.15, confidence: 0.9 }
  latch.update(frame, 1000)
  latch.update({ ...frame, angle_deg: -2 }, 1100, -178)
  assert.ok(Math.abs(latch.snapshot(1100).angle_deg!) > 179)
  latch.update({ ...frame, angle_deg: 65 }, 2000, -178)
  assert.equal(latch.snapshot(2000).angle_deg, 65)
})
