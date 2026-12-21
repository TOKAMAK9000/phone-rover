import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { checkReady, launchBrowser, openRover, readCallDiagnostics, snapshot, waitStopped, withRover } from './e2e-local.mjs'
const { turnToAzimuth, VIRTUAL_CAMERA_HFOV_DEG, wrapSigned180 } = await import('../shared/sensor.ts')

const previewDir = resolve(import.meta.dirname, '../../_work')
// 每次采集从文件头播放一次。只在这些时间段写入变调信号，其他采样保持静音。
// 第二、三段起点相隔 1.08 秒，给上行传播、对端持续检测、工具延时 留出时间。
function microphoneWav(duplex, silent = false) {
  const bursts = silent ? [] : duplex ? [[7.5, 0.62]] : [
    [1.5, 0.90], [5.5, 0.38], [6.58, 0.65], [10.5, 0.4], [16.5, 0.50],
  ]
  const rate = 48000
  const samples = rate * (duplex ? 12 : 20)
  const wav = Buffer.alloc(44 + samples * 2)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(samples * 2, 40)
  for (const [index, [start, duration]] of bursts.entries()) {
    const offset = Math.round(start * rate)
    const length = Math.round(duration * rate)
    const signal = new Float64Array(length)
    let peak = 0
    let phase = 0
    for (let i = 0; i < length; i++) {
      const t = i / rate
      // 基频在 600–900 Hz 间连续扫频，与下行语音基频错开。
      const sweep = 2 * Math.PI * (3.6 + index * 0.2) * t + 0.35 * Math.sin(36 * t)
      const pitch = 750 + 150 * Math.sin(sweep)
      phase += 2 * Math.PI * pitch / rate
      // 增强奇次谐波，整段保持强信号，仅首尾各 5 ms 淡入淡出。
      const envelope = Math.min(1, i / (rate * 0.005), (length - 1 - i) / (rate * 0.005))
      signal[i] = envelope * (Math.sin(phase) + 0.40 * Math.sin(3 * phase) +
        0.26 * Math.sin(5 * phase) + 0.16 * Math.sin(7 * phase) + 0.11 * Math.sin(9 * phase))
      peak = Math.max(peak, Math.abs(signal[i]))
    }
    // 按本段实际峰值缩放，16 位 PCM 全程保留余量，不削顶。
    const gain = 32700 / peak
    for (let i = 0; i < length; i++) {
      wav.writeInt16LE(Math.round(signal[i] * gain), 44 + 2 * (offset + i))
    }
  }
  return wav
}

async function checkBrowserAudio(browser) {
  const cdp = await browser.newBrowserCDPSession()
  try {
    const { arguments: args } = await cdp.send('Browser.getBrowserCommandLine')
    assert.ok(!args.some(arg => /^--mute-audio(?:=|$)/.test(arg)), '浏览器进程被静音')
    assert.ok(!args.some(arg => /^--autoplay-policy(?:=|$)/.test(arg)), '浏览器覆盖了默认自动播放策略')
    assert.ok(args.some(arg => arg.startsWith('--use-file-for-fake-audio-capture=') && arg.endsWith('%noloop')),
      '未启用单次播放的文件麦克风')
  } finally {
    await cdp.detach()
  }
}

async function startCall({ context, page, url, frames }, duplex) {
  const session = url + '/api/session'
  let delayed = false
  if (duplex) {
    await page.route(session, async route => {
      await delay(5200)
      delayed = true
      await route.continue()
    }, { times: 1 })
  }

  // 点击后仅由 Node 监听。直到真实带源 play 已发起，不能求值、轮询 DOM 或再次交互。
  const [issued] = await Promise.all([
    page.waitForResponse(session, { timeout: 15_000 }),
    page.waitForEvent('console', {
      predicate: msg => msg.type() === 'info' && msg.text() === '[Grace] 已请求播放远端音频',
      timeout: 15_000,
    }),
    page.click('#btn-session'),
  ])
  assert.equal(issued.status(), 200)
  const { configured, dryRun, dryRunDuplex, model, expiresAt } = await issued.json()
  assert.ok(configured === true && dryRun === true)
  assert.equal(dryRunDuplex === true, duplex)
  assert.ok((await context.cookies(session)).some(cookie => cookie.httpOnly &&
    cookie.name === 'rover_session_' + new URL(url).port && cookie.path === '/api/session'))
  if (duplex) {
    assert.ok(delayed, '签发请求未经过延迟')
    assert.equal(await page.evaluate(() => window.__ROVER_DEBUG__.firstRemotePlayUserActive), false,
      '首次带源播放时瞬时用户激活仍然有效')
  }
  return { callId: issued.request().postDataJSON().callId, model, expiresAt }
}

async function checkIssued(fixture, { callId, model, expiresAt }, peer) {
  const required = ['session_issued', 'call_start', 'sdp_exchange', 'ice_state', 'server_event', 'media_stats', 'call_end']
  const { rows } = await readCallDiagnostics(fixture, callId, rows =>
    required.every(event => rows.some(r => r.event === event)))
  const issued = rows.filter(r => r.event === 'session_issued')
  assert.equal(issued.length, 1)
  assert.ok(model && issued[0].model === model && expiresAt && issued[0].expiresAt === expiresAt &&
    Number.isFinite(issued[0].ttlMs) && issued[0].ttlMs > 0, '演练签发模型、到期时间或有效期错误')
  assert.ok(peer.results.every(result => result.call_id !== callId), '工具和通话不能共用标识')
  assert.ok(rows.some(r => r.event === 'call_start' && r.inputMode === 'virtual'))
  assert.ok(rows.some(r => r.event === 'call_end' && r.reason === 'user_hangup'))
}

function waitForInput(page, turn) {
  return page.waitForFunction(turn => {
    const debug = window.__ROVER_DEBUG__
    const peer = window.__ROVER_DRY_RUN__
    return debug.inputMode === 'virtual' && debug.headLevel > 0.045 && debug.virtualMicLevel > 0.003 &&
      document.querySelector('#btn-head-mic').ariaPressed === 'true' &&
      document.querySelector('#btn-head-test').ariaPressed === 'false' &&
      peer?.replyCount === turn && peer.peakRms > 0.003
  }, turn)
}

// 此版 Playwright 的 waitForFunction 先判断谓词返回值，Promise 本身就是真值。
// 异步观测必须等 evaluate 返回实际采样结果，未达标则在 Node 侧继续轮询。
async function waitForSample(page, read, arg, failure) {
  const deadline = performance.now() + 8000
  do {
    const value = await page.evaluate(read, arg)
    if (value === true || value?.passed === true) return value
    await delay(16)
  } while (performance.now() < deadline)
  assert.fail(failure)
}

async function waitForPlayback(page, turn, { first = false, duplex = false, before = null } = {}) {
  const sample = await waitForSample(page, async ({ turn, first, duplex, before }) => {
    const debug = window.__ROVER_DEBUG__
    const audio = document.querySelector('#remote-audio')
    if (first && window.__ROVER_DRY_RUN__?.events.includes('function_call')) {
      throw new Error('首轮发令前未检测到实际播放和口型')
    }
    if (!debug.wsConnected || document.querySelector('#status-word').dataset.active !== 'true' ||
        document.querySelector('#btn-head-mic').ariaPressed !== 'true' ||
        audio.muted || audio.paused || audio.volume !== 1 || !(audio.currentTime > 0.3) ||
        !audio.srcObject?.getAudioTracks().some(t => t.enabled && !t.muted && t.readyState === 'live') ||
        !(debug.mouthOpen > 0.05 && debug.coreMouthOpen > 0.05)) return false
    const { packetsReceived, totalAudioEnergy } = await debug.getInboundAudioStats()
    const peer = window.__ROVER_DRY_RUN__
    if (peer?.replyCount !== turn || !(peer.peakRms > 0.003)) return false
    // 三种场景首轮都必须先有声音和模型口型，双工还要求用户转写仍打开。
    if (first && peer.events.includes('function_call')) return false
    if (first && duplex && peer.events.at(-1) !== 'interaction.status_update') return false
    if (!first && peer.results.length !== turn) return false
    if (!Number.isSafeInteger(packetsReceived) || !Number.isFinite(totalAudioEnergy) ||
        !Number.isFinite(debug.coreMouthOpen) ||
        !(packetsReceived > (before?.packetsReceived ?? 0) && totalAudioEnergy > (before?.totalAudioEnergy ?? 0) &&
        audio.currentTime > (before?.currentTime ?? 0))) return false
    return {
      passed: true, packetsReceived, totalAudioEnergy, currentTime: audio.currentTime,
      muted: audio.muted, paused: audio.paused, volume: audio.volume,
      mouthOpen: debug.mouthOpen, coreMouthOpen: debug.coreMouthOpen, isActive: debug.firstRemotePlayUserActive,
      headLevel: debug.headLevel, virtualMicLevel: debug.virtualMicLevel, peer,
    }
  }, { turn, first, duplex, before }, '下行播放、能量或双口型未达标，轮次 ' + turn)
  assert.equal(sample.passed, true)
  assert.ok(sample.packetsReceived > (before?.packetsReceived ?? 0))
  assert.ok(sample.totalAudioEnergy > (before?.totalAudioEnergy ?? 0))
  assert.ok(sample.currentTime > Math.max(0.3, before?.currentTime ?? 0))
  assert.equal(sample.paused, false)
  assert.equal(sample.muted, false)
  assert.equal(sample.volume, 1)
  assert.ok(sample.coreMouthOpen > 0.05)
  assert.ok(sample.mouthOpen > 0.05)
  assert.ok(sample.peer.peakRms > 0.003)
  if (first) assert.ok(!sample.peer.events.includes('function_call'))
  return sample
}

async function checkDryRun(fixture, duplex) {
  const { page, url, sent } = fixture
  await openRover(page, url)
  const runs = duplex ? 1 : 2
  for (let i = 0; i < runs; i++) {
    const start = sent.length
    const info = await startCall(fixture, duplex)
    await waitForInput(page, 1)
    await waitForPlayback(page, 1, { first: true, duplex })
    await page.waitForFunction(n => window.__ROVER_DRY_RUN__.results.length >= n, duplex ? 1 : 5, { timeout: 23000 })
    const peer = await page.evaluate(() => window.__ROVER_DRY_RUN__)
    assert.equal(peer.invalidResults, 0)
    assert.ok(peer.results.every(r => !r.is_error))
    assert.deepEqual(peer.results.map(r => r.name), duplex ? ['look'] : ['look', 'move', 'look', 'stop', 'look'])
    assert.ok(peer.videoFrames.every(n => n > 0 && n < 46 * 1024))
    assert.ok(!sent.slice(start).some(m => m.type === 'interrupt'))
    assert.ok(await page.evaluate(() => !document.querySelector('#remote-audio').muted))
    await checkReady(page)
    const before = (await snapshot(page)).state.epoch
    await page.click('#btn-session')
    await waitStopped(page, before)
    await page.waitForFunction(() => window.__ROVER_LAST_DRY_RUN__?.completeReceived && !window.__ROVER_DRY_RUN__)
    await checkIssued(fixture, info, peer)
    console.log('离线话筒、放音、口型、工具与撤销通过', duplex, i + 1)
  }
}

async function checkSound({ page, url, sent }) {
  await openRover(page, url)
  const epoch = (await snapshot(page)).state.epoch
  await page.click('#btn-session')
  await page.waitForFunction(() => window.__ROVER_DRY_RUN__?.events.includes('output.audio.start') &&
    document.querySelector('#app').dataset.callActive === 'true')
  await page.click('#btn-head-mic')
  await page.waitForFunction(() => document.querySelector('#btn-head-mic').ariaPressed === 'false')
  await page.waitForFunction(() => window.__ROVER_DRY_RUN__?.videoSensors.length > 0)
  assert.equal(Math.round(VIRTUAL_CAMERA_HFOV_DEG), 62)
  assert.equal(await page.evaluate(() => window.__ROVER_DRY_RUN__.videoSensors[0]?.line),
    'VIEW: 31° (0°..62°) | VOICE: NONE')
  const grid = [0.18, 0.34, 0.72].flatMap(y => [0.96, -0.96, 0, 0.4, -0.4].map(x =>
    [x, y, Math.abs(x) > 0.5 ? 0.12 : 0.62]))
  const positions = ['normal_6', 'Info_04', 'talk_13'].flatMap(name => grid.map(point => [...point, name]))
  for (const [index, [x, y, z, name]] of positions.entries()) {
    if (index) {
      await page.click('#btn-reset-sim')
      await page.waitForFunction(epoch => window.__ROVER_DEBUG__.state.epoch === epoch &&
        window.__ROVER_SIM__.getSnapshot().pose.turn_rad === 0, epoch + index)
    }
    await page.evaluate(p => window.__ROVER_SIM__.setHeadPosition(...p), [x, y, z])
    await page.waitForTimeout(160)
    const expected = Math.atan2(x, z - 0.05) * 180 / Math.PI
    const direction = x > 0 ? 'left' : x < 0 ? 'right' : 'center'
    const started = await page.evaluate(async name => {
      const start = Date.now()
      await window.__ROVER_SIM__.playHeadAudio('/live2d/models/Haru/sounds/haru_' + name + '.wav')
      return start
    }, name)
    await page.waitForFunction(start => {
      const { audio, voiceDirection } = window.__ROVER_SIM__.getSnapshot()
      return document.querySelector('#btn-head-test').ariaPressed === 'false' && voiceDirection.timestamp_ms >= start && audio.headRms < 0.001 &&
        Date.now() - voiceDirection.timestamp_ms > 200
    }, started)
    const voice = await page.evaluate(() => window.__ROVER_SIM__.getSnapshot().voiceDirection)
    assert.ok(voice.detected && voice.stereo && voice.confidence > 0.5)
    assert.equal(voice.direction, direction)
    assert.ok(Math.abs(voice.angle_deg - expected) < (x ? 12 : 4), JSON.stringify({ expected, voice }))
    await page.waitForFunction(count => {
      const { pose } = window.__ROVER_SIM__.getSnapshot()
      return window.__ROVER_DRY_RUN__.results.length === count &&
        window.__ROVER_SIM__.getTrace().filter(e => e.type === 'transcript').at(-1)?.source === 'model' &&
        !pose.moving && pose.head_deg === pose.targetHead_deg
    }, index + 1).catch(async error => {
      console.log('声源定位失败', index, await page.evaluate(() => window.__ROVER_DRY_RUN__))
      throw error
    })
    const { roverView, pose } = await page.evaluate(() => window.__ROVER_SIM__.getSnapshot())
    const events = await (await page.request.get(url + '/api/sim/trace')).json()
    const results = events.filter(e => e.type === 'tool_result').slice(-1)
    const command = events.find(e => e.type === 'tool_call' && e.callId === results[0].callId)
    const { frameNo, hud, callId } = await page.evaluate(() => {
      const peer = window.__ROVER_DRY_RUN__
      const { call_id, frameNo } = peer.results.at(-1)
      return { callId: call_id, frameNo, hud: peer.videoSensors[frameNo - 1] }
    })
    assert.equal(callId, command.callId)
    const frame = events.find(e => e.type === 'video_frame' && e.frameNo === frameNo)
    assert.ok(frame && frame.bytes < 46 * 1024 && frame.sensor.voice.detected &&
      frame.sensor.voice.timestamp_ms >= started && frame.timestamp_ms <= command.timestamp_ms)
    assert.ok(hud && hud.view_deg === 31 && hud.voice_deg !== null && hud.line.includes('VOICE: ' + hud.voice_deg + '°'))
    const delta = wrapSigned180(VIRTUAL_CAMERA_HFOV_DEG / 2 - hud.voice_deg)
    assert.ok(Math.abs(delta - frame.sensor.voice.angle_deg) <= 0.5)
    assert.ok(Math.abs(delta - expected) < 12)
    assert.deepEqual([command.name, command.args], ['look', { angle_deg: turnToAzimuth(VIRTUAL_CAMERA_HFOV_DEG / 2, hud.voice_deg) }])
    assert.ok(events.some(e => e.type === 'function_call' && e.call_id === callId && e.arguments.azimuth_deg === hud.voice_deg))
    const output = events.find(e => e.type === 'function_result' && e.call_id === callId).result
    assert.equal(output.view_azimuth_deg, hud.voice_deg)
    assert.equal(output.voice_azimuth_deg, hud.voice_deg)
    assert.ok(!('angle_deg' in output || 'voice' in output || 'body_turn_deg' in output))
    assert.equal(events.filter(e => e.type === 'tool_call').length, index + 1)
    assert.equal(events.filter(e => e.type === 'function_result').length, index + 1)
    assert.ok(events.some(e => e.type === 'step.start' && e.step.id === command.callId))
    assert.equal(results[0].isError, false)
    assert.ok(Math.abs(results[0].result.voice.angle_deg) < 2)
    assert.ok(results[0].result.voice.age_ms >= 200)
    const reports = events.filter(e => e.type === 'voice_direction' && e.sample_timestamp_ms >= started)
    assert.ok(reports.some(e => e.direction === direction && e.sample_timestamp_ms <= voice.timestamp_ms),
      JSON.stringify({ started, direction, voice, reports }))
    for (const { name, callId } of results) {
      for (const type of ['client_tool_call', 'tool_call']) {
        assert.equal(events.filter(e => e.type === type && e.name === name && e.callId === callId).length, 1)
      }
    }
    assert.deepEqual(events.filter(e => e.type === 'transcript').slice(-2).map(e => [e.source, e.text]),
      [['user', '我在哪边？转向我。'], ['model', '收到。']])
    assert.ok(!events.some(e => ['interrupt', 'client_tool_rejected'].includes(e.type)))
    assert.equal((await snapshot(page)).state.epoch, epoch + index)
    assert.equal(await page.getAttribute('#btn-camera', 'aria-pressed'), 'true')
    assert.equal(pose.z_m, 0.05)
    assert.equal(pose.x_m, 0)
    assert.ok(Math.abs(roverView.headBearing_deg) < 15 && roverView.userHeadVisible, JSON.stringify(roverView))
    console.log('听声定位', index + 1, name, { x, y, z, hud: hud.line, expected: +expected.toFixed(2), measured: voice.angle_deg,
      confidence: voice.confidence, remaining: +roverView.headBearing_deg.toFixed(2), visible: roverView.userHeadVisible })
  }
  console.log('双耳 WAV + HRTF → JPEG → 单次 look 可见', positions.length + '/45')
  const reset = await page.evaluate(() => window.__ROVER_SIM__.setRoverPose({
    x_m: 0, z_m: 0.05, turn_rad: 0, head_deg: 25,
  }))
  await page.evaluate(() => window.__ROVER_SIM__.setHeadPosition(0.96, 0.34, 0.12))
  await page.waitForTimeout(200)
  await page.evaluate(() => window.__ROVER_SIM__.playHeadAudio({ durationMs: 850 }))
  await page.waitForFunction(n => window.__ROVER_DRY_RUN__.results.length === n, positions.length + 1)
  const { actions, readings, hud, view, receipt } = await page.evaluate(() => {
    const trace = window.__ROVER_SIM__.getTrace()
    const peer = window.__ROVER_DRY_RUN__
    const receipt = peer.results.at(-1)
    return {
      receipt,
      actions: trace.filter(e => e.type === 'tool_call').slice(-1),
      readings: trace.filter(e => e.type === 'tool_result').slice(-1),
      hud: peer.videoSensors[receipt.frameNo - 1],
      view: window.__ROVER_SIM__.getSnapshot().roverView,
    }
  })
  assert.equal(actions[0].callId, receipt.call_id)
  assert.equal(readings[0].callId, receipt.call_id)
  assert.ok(hud && hud.voice_deg !== null)
  const delta = turnToAzimuth(VIRTUAL_CAMERA_HFOV_DEG / 2, hud.voice_deg)
  assert.ok(Math.abs(delta + 25 - 86) < 12)
  assert.equal(readings[0].result.body_turn_deg, delta + 25)
  assert.deepEqual(actions.map(e => [e.name, e.args]), [['look', { angle_deg: delta }]])
  assert.ok(readings.every(e => !e.isError && e.result.head_deg === 0 && e.result.voice.adjusted_by_turn))
  assert.ok(Math.abs(view.headBearing_deg) < 15 && view.userHeadVisible, JSON.stringify(view))
  console.log('偏头后回正并转车身验证通过', hud.line)
  assert.ok(!sent.some(m => m.type === 'interrupt'))
  await page.click('#btn-session')
  await waitStopped(page, reset.epoch)
}

export async function verifySound() {
  const dir = await mkdtemp(join(tmpdir(), 'rover-sound-'))
  const fakeAudio = join(dir, 'silent.wav')
  try {
    await writeFile(fakeAudio, microphoneWav(false, true))
    const browser = await launchBrowser({ fakeAudio })
    try {
      console.log('离线听声转向验证', browser.version())
      await withRover(browser, { mode: 'mock', dryRun: true, dryRunDuplex: true }, checkSound)
    } finally {
      await browser.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function verifyDryRun() {
  await mkdir(previewDir, { recursive: true })
  const dir = await mkdtemp(join(tmpdir(), 'rover-dry-run-'))
  try {
    for (const dryRunDuplex of [false, true]) {
      const fakeAudio = join(dir, dryRunDuplex ? 'mic-duplex.wav' : 'mic.wav')
      await writeFile(fakeAudio, microphoneWav(dryRunDuplex))
      const browser = await launchBrowser({ fakeAudio })
      try {
        await checkBrowserAudio(browser)
        await withRover(browser, { mode: 'mock', dryRun: true, dryRunDuplex },
          fixture => checkDryRun(fixture, dryRunDuplex))
      } finally {
        await browser.close()
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await verifyDryRun()
  await verifySound()
}
