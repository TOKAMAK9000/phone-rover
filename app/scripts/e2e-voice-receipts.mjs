import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { checkReady, launchBrowser, openRover, snapshot, waitStopped, withRover } from './e2e-local.mjs'
import { delegation } from './e2e-openai.mjs'
import { installPeer } from './e2e-peer.mjs'
import { idle, live } from './e2e-webrtc.mjs'

const { VOICE_TTL_MS, soundDirection } = await import('../shared/protocol.ts')
const { sensorHud, sensorText, VIRTUAL_CAMERA_HFOV_DEG, wrap360 } = await import('../shared/sensor.ts')
const { CameraCompass } = await import('../src/camera-compass.ts')
const initial = new CameraCompass(true)
const { HUD, splitSensorHud } = await import('../src/camera-jpeg.ts')
const emote = { preset: 'happy' }
const origin = { x_m: 0, z_m: 0.05, turn_rad: 0 }
const gemini = (call_id, name, args = {}) => ({ event_type: 'function_call', call_id, name, arguments: args })

// 两次取样都在浏览器消息回调中。控制确认和实际发送之间，OpenAI 可能仍在等待同批其他动作。
function observeReceipts() {
  const { client } = rtc.peers.at(-1)
  const sim = window.__ROVER_SIM__
  if (!rtc.confirmed) {
    rtc.confirmed = {}
    rtc.submitted = {}
    window.controlSocket.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data)
      if (msg.type === 'tool_result') rtc.confirmed[msg.callId] = sim.getSnapshot().sensor
    }, { capture: true })
  }
  const send = client.send.bind(client)
  client.send = data => {
    const e = JSON.parse(data)
    const id = e.event_type === 'function_result' ? e.call_id
      : e.item?.type === 'function_call_output' ? e.item.call_id : undefined
    if (id) rtc.submitted[id] = sim.getSnapshot().sensor
    send(data)
  }
}

async function traceFor({ page, url, messages }, id, name, output, timestamp, pushed) {
  // 控制端先记录动作，随后才可能收到页面的最终方位。帧元数据另走 HTTP。
  const matches = e => e.type === 'tool_result' && e.callId === id
  const deadline = performance.now() + 2500
  let original, rows, local, push, modelResult
  do {
    const response = await page.request.get(url + '/api/sim/trace')
    assert.equal(response.status(), 200)
    const events = await response.json()
    local = await page.evaluate(id => window.__ROVER_SIM__.getTrace().filter(e =>
      e.type === 'tool_result' && e.callId === id), id)
    original = messages.find(m => m.type === 'sim_trace' && matches(m.event))?.event
    rows = events.filter(matches)
    const model = events.find(e => e.call_id === id && ['function_result', 'function_call_output'].includes(e.type))
    modelResult = model?.type === 'function_call_output' ? JSON.parse(model.output) : model?.result
    push = pushed?.frameNo ? events.find(e => e.type === 'video_frame' && e.frameNo === pushed.frameNo)
      : pushed && events.filter(e => e.type === 'voice_push')[pushed.index]
    if (original && rows.length === 1 && rows[0].result.voice.timestamp_ms === timestamp && modelResult &&
        isDeepStrictEqual(local, rows) && (!pushed || push)) break
    await delay(25)
  } while (performance.now() < deadline)
  assert.equal(rows.length, 1, id + ' 应原位更新唯一一条回执')
  assert.ok(original, id + ' 没有原始回执广播')
  assert.equal(rows[0].timestamp_ms, original.timestamp_ms, id + ' 改写了原始事件时间')
  assert.equal(rows[0].name, name)
  assert.equal(rows[0].isError, false)
  assert.deepEqual(modelResult, output, id + ' 模型事件与对端实收不同')
  assert.equal(rows[0].result.voice.timestamp_ms, timestamp, id + ' 控制端测量未同步')
  if (pushed) assert.ok(push, id + ' 缺少推送记录')
  assert.deepEqual(local, rows, id + ' 页面 Trace 未同步原回执')
  return { push, result: rows[0].result }
}

// 收包后再解码，不给停车增加等待。只比较第二行 VOICE 方向和度数区域，忽略有损编码的逐像素误差。
async function checkHud(page, frameNo, sensor, previous) {
  const voiceLine = voice => (splitSensorHud(sensorHud(initial.spatialState(0, voice)))[1] ?? '').replace(/ \(\d+\.\ds\)$/, '')
  const visible = await page.evaluate(async ({ frameNo, hud, current, old }) => {
    const bytes = Uint8Array.from(atob(rtc.frames[frameNo - 1].data), c => c.charCodeAt(0))
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }))
    const ctx = document.createElement('canvas').getContext('2d', { alpha: false, willReadFrequently: true })
    ctx.canvas.width = image.width
    ctx.canvas.height = hud.height
    ctx.drawImage(image, 0, 0)
    image.close()
    const columns = Math.floor((ctx.canvas.width - hud.x) / hud.cell)
    const width = Math.min(current.length, columns) * hud.cell
    const rowTop = hud.lineHeight
    const rowHeight = hud.height - rowTop
    const baseline = hud.baseline + rowTop
    const read = () => ctx.getImageData(hud.x, rowTop, width, rowHeight).data
    const actual = read()
    function difference(line) {
      ctx.fillStyle = '#000'
      ctx.fillRect(0, rowTop, ctx.canvas.width, rowHeight)
      ctx.fillStyle = '#fff'
      ctx.font = hud.font
      ctx.textAlign = 'left'
      const count = Math.min(line.length, columns)
      for (let i = 0; i < count; i++) ctx.fillText(line[i], hud.x + i * hud.cell, baseline, hud.cell)
      const pixels = read()
      let sum = 0
      for (let i = 0; i < pixels.length; i += 4) sum += Math.abs(actual[i] - pixels[i])
      return sum
    }
    const score = difference(current)
    return score < difference(old) && score < difference('')
  }, { frameNo, hud: HUD, current: voiceLine(sensor.voice), old: voiceLine(previous) })
  assert.ok(visible, '实收 JPEG 的 VOICE 字样未随测量换边')
}

function noVoice(voice, id) {
  assert.equal(typeof voice.stereo, 'boolean', id)
  assert.deepEqual(voice, { detected: false, stereo: voice.stereo, angle_deg: null, body_deg: null,
    direction: null, age_ms: null, timestamp_ms: 0, confidence: 0 }, id)
}

function checkVoice(result, latest, id) {
  const { voice, head_deg } = result
  assert.equal(typeof head_deg, 'number')
  assert.ok(voice.detected && voice.stereo && latest.detected && latest.stereo, id + ' 无有效测量')
  assert.ok(Number.isSafeInteger(voice.timestamp_ms) && voice.timestamp_ms > 0)
  assert.equal(voice.timestamp_ms, latest.timestamp_ms, id + ' 没有采用发送时的最新测量')
  assert.equal(voice.confidence, latest.confidence, id)
  assert.ok(Number.isSafeInteger(voice.age_ms) && voice.age_ms >= 0 && voice.age_ms <= VOICE_TTL_MS)
  // 同批表情可以早于转头确认，须按这条回执自己的手机角度换算。
  const expected = latest.body_deg - head_deg
  assert.ok(Math.abs(voice.angle_deg - expected) < 1e-5 && Math.abs(voice.body_deg - latest.body_deg) < 1e-5,
    JSON.stringify({ id, head_deg, expected, voice }))
  assert.equal(voice.direction, soundDirection(expected), id)
}

// 只从对端实际收到的 DataChannel 消息取结果，控制 WS 和发送侧只提供对照。
async function receipt(fixture, id, name, { pushed, empty = false, foreign = false } = {}) {
  const { page } = fixture
  const value = await page.waitForFunction(id => {
    const e = rtc.received.find(e => e.event_type === 'function_result' && e.call_id === id ||
      e.type === 'response.item.create' && e.item?.call_id === id)
    if (e) return { e, confirmed: rtc.confirmed[id], submitted: rtc.submitted[id] }
  }, id)
  const { e, confirmed, submitted } = await value.jsonValue()
  await value.dispose()
  if (e.item) assert.equal(e.item.type, 'function_call_output')
  else {
    assert.equal(e.name, name)
    assert.equal(e.is_error, false, JSON.stringify(e))
  }
  const output = e.item ? JSON.parse(e.item.output) : e.result
  assert.equal(output.error, undefined, id)
  assert.ok(confirmed && submitted, id + ' 缺少控制回执或发送记录')
  const { push, result } = await traceFor(fixture, id, name, output, foreign ? 0 : submitted.voice.timestamp_ms, pushed)
  const control = fixture.messages.find(m => m.type === 'tool_result' && m.callId === id)
  const center = VIRTUAL_CAMERA_HFOV_DEG / 2 - control.confirmation.turn_rad * 180 / Math.PI - result.head_deg
  assert.equal(output.view_azimuth_deg, Math.round(wrap360(center)) % 360)
  assert.ok(!['angle_deg', 'body_turn_deg', 'head_deg', 'voice', 'compass'].some(key => key in output))
  if (name === 'stop') assert.equal(output.stopped, true)
  if (empty || foreign) {
    if (foreign) {
      assert.equal(control?.confirmation?.voiceCurrent, false, id + ' 非控制页不可使用声源')
      noVoice(control.result.voice, id)
    } else noVoice(submitted.voice, id)
    noVoice(result.voice, id)
    assert.equal(output.voice_azimuth_deg, null)
    assert.equal(output.voice_age_ms, null)
  } else {
    checkVoice(result, submitted.voice, id)
    assert.equal(output.voice_azimuth_deg, Math.round(wrap360(center - result.voice.angle_deg)) % 360)
    assert.ok(output.voice_age_ms >= 0 && output.voice_age_ms <= VOICE_TTL_MS)
    assert.ok(result.voice.timestamp_ms >= confirmed.voice.timestamp_ms, id + ' 早于控制确认时的测量')
  }
  if (pushed) {
    const { voice } = push.sensor
    if (pushed.frameNo) {
      assert.ok(pushed.jpeg && pushed.bytes === push.bytes)
      assert.equal(voice.timestamp_ms, pushed.voice.timestamp_ms)
      assert.equal(voice.angle_deg, pushed.voice.angle_deg)
      assert.equal(voice.direction, 'right')
      await checkHud(page, pushed.frameNo, push.sensor, pushed.previous)
    } else assert.equal(pushed.text, sensorText(initial.spatialState(0, voice)))
    assert.ok(voice.detected && voice.timestamp_ms > pushed.previous.timestamp_ms, id + ' 未收到换边后的新测量')
    assert.ok(result.voice.timestamp_ms >= voice.timestamp_ms,
      id + ' 回执比实收推送早 ' + (voice.timestamp_ms - result.voice.timestamp_ms) + ' ms')
    if (voice.timestamp_ms === result.voice.timestamp_ms) assert.equal(result.voice.angle_deg, voice.angle_deg)
    console.log(`${id} 推送→回执 ${voice.timestamp_ms}→${result.voice.timestamp_ms} ms，` +
      `${voice.angle_deg}°→${result.voice.angle_deg}°，对端 ${pushed.latency.toFixed(1)} ms 发令`)
  }
  return result
}

async function expression(fixture, id, empty = false) {
  await fixture.page.evaluate(event => rtc.send(event), gemini(id, 'emote', emote))
  return receipt(fixture, id, 'emote', { empty })
}

async function stopped(fixture, id, epoch, options) {
  const { page } = fixture
  const result = await receipt(fixture, id, 'stop', options)
  assert.equal(result.epoch, epoch + 1)
  await waitStopped(page, epoch)
  const { state: { pose } } = await snapshot(page)
  assert.deepEqual([pose.turn_rad, pose.head_deg, pose.leftPwm, pose.rightPwm], [0, 0, 0, 0])
  assert.equal(result.head_deg, 0)
}

async function quiet(page) {
  await page.waitForFunction(() => document.querySelector('#btn-head-test').ariaPressed === 'false' &&
    window.__ROVER_SIM__.getSnapshot().audio.headRms < 0.001)
}

async function hangup(page) {
  const { state } = await snapshot(page)
  await page.click('#btn-session')
  await waitStopped(page, state.epoch)
  await idle(page)
}

// 在新样本首次指向试音侧时换边。短动作与换边在同一次浏览器回调发出。
async function switchSide(page, side, action) {
  const handle = await page.waitForFunction(({ side, action }) => {
    const sim = window.__ROVER_SIM__
    const { voice } = sim.getSnapshot().sensor
    if (!voice.detected || voice.angle_deg * side <= 30) return
    sim.setHeadPosition(-side * 0.96, 0.34, 0.12)
    if (action) rtc.send(action)
    return voice
  }, { side, action }, { polling: 5 })
  const voice = await handle.jsonValue()
  await handle.dispose()
  return voice
}

async function checkJpegStop(fixture) {
  const { page } = fixture
  const { state } = await snapshot(page)
  await page.evaluate(() => window.__ROVER_SIM__.setHeadPosition(0.96, 0.34, 0.12))
  await page.waitForFunction(() => rtc.frames.length > 0)
  await page.evaluate(async stop => {
    const { channel } = rtc.peers.at(-1)
    const onFrame = ({ data }) => {
      if (JSON.parse(data).event_type !== 'input.video.append') return
      // installPeer 已按完整的实收 JPEG 匹配编码时的读数。若调度晚了一帧，等真正换边的图。
      const { time, bytes, jpeg, sensor } = rtc.frames.at(-1)
      if (sensor?.voice.direction !== 'right') return
      rtc.send(stop)
      rtc.push = { frameNo: rtc.frames.length, latency: performance.now() - time, bytes, jpeg, voice: sensor.voice }
      channel.removeEventListener('message', onFrame)
    }
    channel.addEventListener('message', onFrame)
    const due = rtc.frames.at(-1).time + 1000 - 180
    await new Promise(resolve => setTimeout(resolve, Math.max(0, due - performance.now())))
    await window.__ROVER_SIM__.playHeadAudio({ durationMs: 540 })
  }, gemini('jpeg-stop', 'stop'))
  const previous = await switchSide(page, 1)
  await page.waitForFunction(() => rtc.push)
  const pushed = { ...await page.evaluate(() => rtc.push), previous }
  await stopped(fixture, 'jpeg-stop', state.epoch, { pushed })
  await page.evaluate(event => rtc.send(event), gemini('after-stop', 'look', { angle_deg: 10 }))
  await page.waitForFunction(() => rtc.received.some(e => e.call_id === 'after-stop' &&
    !e.is_error))
  await quiet(page)
  await checkReady(page)
}

async function shortMotion(fixture, name, side, args) {
  const { page } = fixture
  const id = 'switch-' + name
  const state = await page.evaluate(pose => window.__ROVER_SIM__.setRoverPose(pose), origin)
  await expression(fixture, id + '-reset', true)
  await page.evaluate(async ({ side, id }) => {
    const sim = window.__ROVER_SIM__
    rtc.send({ event_type: 'output.transcript.start', source: 'user', transcript_id: id })
    sim.setHeadPosition(side * 0.96, 0.34, 0.12)
    await sim.playHeadAudio({ durationMs: 470 })
  }, { side, id })
  const before = await switchSide(page, side, gemini(id, name, args))
  const result = await receipt(fixture, id, name)
  const { voice } = result
  assert.ok(voice.timestamp_ms > before.timestamp_ms, id + ' 复用了动作开始时的读数')
  assert.equal(result.angle_deg, args.angle_deg)
  assert.equal(result.head_deg, name === 'look' ? 10 : 0)
  const { state: after } = await snapshot(page)
  const turn = after.pose.turn_rad * 180 / Math.PI
  assert.ok(Math.abs(turn - (name === 'move' ? 8 : 0)) < 0.2, id + ' 实际转角 ' + turn)
  assert.ok(after.motionArmed && !after.pose.moving && after.epoch === state.epoch)
  assert.equal(after.pose.head_deg, result.head_deg)
  const next = await expression(fixture, id + '-after')
  assert.ok(next.voice.timestamp_ms >= voice.timestamp_ms)
  console.log(`${name} ${args.angle_deg}° 换边 ${before.angle_deg}°→${voice.angle_deg}°，样本推进 ` +
    `${voice.timestamp_ms - before.timestamp_ms} ms`)
  await quiet(page)
  const settled = await page.evaluate(() => window.__ROVER_SIM__.getSnapshot().sensor.voice)
  assert.ok(settled.angle_deg * side < -12, id + ' 试音未切换到对侧')
}

async function checkBoundaries(fixture) {
  const { page } = fixture
  await expression(fixture, 'before-mute')
  const mute = async pressed => {
    await page.hover('#btn-session')
    await page.click('#btn-mute')
    assert.equal(await page.getAttribute('#btn-mute', 'aria-pressed'), String(pressed))
  }
  await mute(true)
  await page.evaluate(() => window.__ROVER_SIM__.playHeadAudio({ durationMs: 320 }))
  await page.waitForFunction(() => window.__ROVER_SIM__.getSnapshot().audio.headRms > 0.01)
  await expression(fixture, 'muted', true)
  await quiet(page)
  await mute(false)
  await expression(fixture, 'unmuted', true)

  const speak = async id => {
    await page.evaluate(() => window.__ROVER_SIM__.playHeadAudio({ durationMs: 360 }))
    await page.waitForFunction(() => window.__ROVER_SIM__.getSnapshot().sensor.voice.detected)
    await quiet(page)
    // 电平表的窗口比双耳分析窗短，确认最后一帧已离开两者。
    await page.waitForFunction(() => window.__ROVER_SIM__.getSnapshot().sensor.voice.age_ms >= 80)
    return expression(fixture, id)
  }
  await speak('before-reset')
  const { state } = await snapshot(page)
  await page.click('#btn-reset-sim')
  await waitStopped(page, state.epoch, true)
  await expression(fixture, 'reset', true)
  await speak('before-hangup')
  await hangup(page)
  await page.click('#btn-session')
  await live(page)
  await page.evaluate(observeReceipts)
  await expression(fixture, 'redial', true)

  // 最后一通停声后只调整浏览器的日期，保留控制时钟和定时器，不注入读数。
  const last = await speak('before-expiry')
  const end = last.voice.timestamp_ms + VOICE_TTL_MS
  await page.clock.setFixedTime(end)
  assert.equal(await page.evaluate(() => window.__ROVER_SIM__.getSnapshot().sensor.voice.age_ms), VOICE_TTL_MS)
  assert.equal((await expression(fixture, 'at-expiry')).voice.timestamp_ms, last.voice.timestamp_ms)
  await page.clock.setFixedTime(end + 1)
  await expression(fixture, 'expired', true)
  await hangup(page)
  console.log(`静音、复位、挂断重拨均无旧方向，浏览器样本 ${VOICE_TTL_MS} ms 有效，+1 ms 失效`)
}

async function verifyGemini(fixture) {
  const { page, url } = fixture
  await page.addInitScript(installPeer, { captureFrames: true })
  await openRover(page, url)
  assert.equal((await snapshot(page)).inputMode, 'virtual')
  await page.evaluate(() => { rtc.remoteVolume.value = 0 })
  await page.click('#btn-session')
  await live(page)
  await page.evaluate(observeReceipts)
  await checkJpegStop(fixture)
  await shortMotion(fixture, 'move', -1, { direction: 'left', angle_deg: 8 })
  await shortMotion(fixture, 'look', 1, { angle_deg: 10 })
  await checkBoundaries(fixture)
  assert.equal(await page.evaluate(() => rtc.cameraRequests), 0)
  assert.deepEqual(await page.evaluate(() => rtc.errors), [])
}

// 后端保持 mock、空密钥。仅本页声明本机 OpenAI 对端可用，签发与撤销都在回环内应答。
// 控制连接的其余消息（含所有声源、动作和 Trace）不经代理、不改写。
async function localOpenAI({ page, url }) {
  const session = { id: 'live_voice', model: 'gpt-live-1.2' }
  await page.addInitScript(installPeer, { openai: true })
  await page.addInitScript(() => {
    window.WebSocket = class extends WebSocket {
      constructor(url, ...args) {
        super(url, ...args)
        if (new URL(this.url).pathname !== '/ws') return
        this.addEventListener('message', event => {
          const hello = JSON.parse(event.data)
          if (hello.type !== 'hello' || hello.health.roverMode !== 'mock') throw new Error('仅允许模拟车')
          hello.health.openaiConfigured = true
          delete hello.health.geminiDryRun
          Object.defineProperty(event, 'data', { value: JSON.stringify(hello) })
        }, { once: true, capture: true })
      }
    }
  })
  await page.route(url + '/api/session', async route => {
    const { provider, offerSdp } = route.request().postDataJSON()
    assert.equal(provider, 'openai')
    const answerSdp = await page.evaluate(sdp => rtc.answerSdp(sdp), offerSdp)
    await route.fulfill({ json: { provider, sessionId: session.id, answerSdp,
      configured: true, mode: 'live', expiresAt: null } })
  })
  await page.route(url + '/api/session/revoke', route => route.fulfill({ json: { revoked: true } }))
  await openRover(page, url)
  assert.equal((await snapshot(page)).inputMode, 'virtual')
  await page.selectOption('#provider-select', 'openai')
  await page.evaluate(() => {
    rtc.remoteVolume.value = 0
    window.__ROVER_SIM__.setHeadPosition(0.96, 0.34, 0.12)
  })
  await page.click('#btn-session')
  await page.waitForFunction(() => rtc.peers[0]?.channel?.readyState === 'open')
  await page.evaluate(session => rtc.send({ type: 'session.started', session }), session)
  await page.waitForSelector('#status-word[data-active="true"]')
  await page.evaluate(observeReceipts)
}

async function verifyTextStop(fixture) {
  const { page } = fixture
  await localOpenAI(fixture)
  const { state } = await snapshot(page)
  await page.evaluate(async ({ first, stop }) => {
    const sim = window.__ROVER_SIM__
    const { channel } = rtc.peers[0]
    let index = -1, previous
    const receive = ({ data }) => {
      const time = performance.now()
      const e = JSON.parse(data)
      if (e.type === 'response.item.create' && e.item.call_id === 'text-before') {
        previous = rtc.submitted['text-before'].voice
        sim.setHeadPosition(-0.96, 0.34, 0.12)
      }
      if (e.type !== 'session.thinking.append' || !e.text?.startsWith('[空间方位]')) return
      index++
      // 复现首推后 255 ms 的表情查询。换边和停车都由应答端收包触发。
      if (!index) setTimeout(() => first.forEach(event => rtc.send(event)), 255)
      else if (previous) {
        stop.forEach(event => rtc.send(event))
        rtc.push = { text: e.text, index, previous, latency: performance.now() - time }
        channel.removeEventListener('message', receive)
      }
    }
    channel.addEventListener('message', receive)
    await sim.playHeadAudio({ durationMs: 860 })
  }, { first: delegation(1, ['emote', 'text-before', emote]), stop: delegation(2, ['stop', 'text-stop', {}]) })
  const before = await receipt(fixture, 'text-before', 'emote')
  assert.equal(before.voice.direction, 'left')
  await page.waitForFunction(() => rtc.push)
  const pushed = await page.evaluate(() => rtc.push)
  assert.equal(pushed.index, 1, '未在第二条实时声源文本停车')
  await stopped(fixture, 'text-stop', state.epoch, { pushed })
  await page.evaluate(events => events.forEach(e => rtc.send(e)), delegation(3, ['look', 'after-stop', { azimuth_deg: 37 }]))
  await page.waitForFunction(() => rtc.received.some(e => e.item?.call_id === 'after-stop' &&
    JSON.parse(e.item.output).view_azimuth_deg === 37))

  // 同批表情先确认、转头后才发回，稳定覆盖原记录更新以及不同确认姿态。
  await quiet(page)
  await checkReady(page)
  await page.evaluate(pose => window.__ROVER_SIM__.setRoverPose(pose), origin)
  await page.evaluate(async () => {
    rtc.send({ type: 'session.input_transcript.delta', start_ms: 1000, end_ms: 1200, delta: '转头' })
    await window.__ROVER_SIM__.playHeadAudio({ durationMs: 470 })
  })
  await page.waitForFunction(() => {
    const { voice } = window.__ROVER_SIM__.getSnapshot().sensor
    return voice.detected && voice.direction === 'right'
  }, null, { polling: 5 })
  await page.evaluate(events => {
    window.__ROVER_SIM__.setHeadPosition(0.96, 0.34, 0.12)
    events.forEach(e => rtc.send(e))
  }, delegation(4, ['emote', 'batch-first', emote], ['look', 'batch-look', { angle_deg: 10 }]))
  const first = await receipt(fixture, 'batch-first', 'emote')
  const look = await receipt(fixture, 'batch-look', 'look')
  assert.deepEqual([first.head_deg, look.head_deg], [0, 10])
  assert.equal(first.voice.timestamp_ms, look.voice.timestamp_ms)
  const original = fixture.messages.find(m => m.type === 'sim_trace' && m.event.callId === 'batch-first' &&
    m.event.type === 'tool_result').event
  const advance = first.voice.timestamp_ms - original.result.voice.timestamp_ms
  assert.ok(advance > 0, '同批表情未覆盖比原记录新的样本')
  console.log(`OpenAI 同批表情样本推进 ${advance} ms，确认角 0° / 10°，Trace 与实收一致`)

  const epoch = (await snapshot(page)).state.epoch
  await page.click('#btn-session')
  await page.waitForFunction(() => rtc.received.some(e => e.type === 'session.close'))
  await page.evaluate(() => rtc.send({ type: 'session.closed' }))
  await waitStopped(page, epoch)
  await page.waitForFunction(() => rtc.peers[0].channel.readyState === 'closed')
  assert.equal(await page.evaluate(() => rtc.cameraRequests), 0)
  assert.deepEqual(await page.evaluate(() => rtc.errors), [])
}

// 空闲时页面可以先后上报。取得控制权的首个动作须带回本页仍有效的原样本。
async function verifyReclaim(fixture) {
  const { context, page, url, messages } = fixture
  const other = await context.newPage()
  try {
    await openRover(other, url)
    await page.addInitScript(installPeer)
    await openRover(page, url)
    await page.evaluate(() => { rtc.remoteVolume.value = 0 })
    await page.click('#btn-session')
    await live(page)
    await page.evaluate(observeReceipts)
    const original = await measure(page, 1)
    await measure(other, -1)
    await page.waitForFunction(() => window.__ROVER_SIM__.getTrace().some(e =>
      e.type === 'voice_direction' && e.direction === 'right'))
    const detached = () => messages.filter(m => m.type === 'voice_detached').length
    assert.equal(detached(), 1)
    await page.waitForTimeout(240)
    assert.equal(detached(), 1, '静音期间两页反复抢占了声源')
    const result = await expression(fixture, 'reclaim')
    assert.equal(result.voice.timestamp_ms, original.timestamp_ms)
    assert.equal(result.voice.angle_deg, original.angle_deg)
    const control = messages.find(m => m.type === 'tool_result' && m.callId === 'reclaim')
    assert.equal(control.result.voice.timestamp_ms, original.timestamp_ms)
    console.log('换页后首次表情重新同步原测量，控制端、对端与 Trace 一致')
    await hangup(page)
  } finally {
    await other.close()
  }
}

async function measure(page, side) {
  await page.evaluate(async side => {
    const sim = window.__ROVER_SIM__
    sim.setHeadPosition(side * 0.96, 0.34, 0.12)
    await sim.playHeadAudio({ durationMs: 360 })
  }, side)
  await quiet(page)
  await page.waitForFunction(side => {
    const { voice } = window.__ROVER_SIM__.getSnapshot().sensor
    return voice.detected && voice.angle_deg * side > 30 && voice.age_ms >= 250
  }, side)
  return page.evaluate(() => window.__ROVER_SIM__.getSnapshot().sensor.voice)
}

async function verifyForeignStop(fixture) {
  const { context, page: b, url } = fixture
  const a = await context.newPage()
  const manual = async preset => {
    await a.click(`[data-emote="${preset}"]`)
    await a.waitForFunction(preset => {
      const reply = window.__ROVER_DEBUG__.lastToolResult
      return reply?.name === 'emote' && !reply.isError && reply.result.preset === preset
    }, preset)
    return (await snapshot(a)).lastToolResult.result.voice
  }
  try {
    await openRover(a, url)
    await manual('happy') // 建立 A 页面的独立声源基线。
    await b.addInitScript(installPeer)
    await openRover(b, url)
    await b.evaluate(() => { rtc.remoteVolume.value = 0 })
    await b.click('#btn-session')
    await live(b)
    await b.evaluate(observeReceipts)
    const earlier = await measure(b, -1)
    const newer = await measure(a, 1)
    assert.ok(newer.timestamp_ms > earlier.timestamp_ms)
    const owner = await manual('curious')
    assert.equal(owner.timestamp_ms, newer.timestamp_ms)
    assert.equal(owner.angle_deg, newer.angle_deg)

    const { state } = await snapshot(b)
    await a.click('[data-move="forward"]')
    const sample = await b.waitForFunction(stop => {
      if (!window.__ROVER_DEBUG__.state.pose.moving) return false
      const { voice } = window.__ROVER_SIM__.getSnapshot().sensor
      rtc.send(stop)
      return voice
    }, gemini('foreign-stop', 'stop'), { polling: 5 })
    assert.equal((await sample.jsonValue()).timestamp_ms, earlier.timestamp_ms, 'B 发令时应仍有较早的独立读数')
    await sample.dispose()
    await stopped(fixture, 'foreign-stop', state.epoch, { foreign: true })
    await waitStopped(a, state.epoch)
    const retained = await manual('surprised')
    assert.equal(retained.timestamp_ms, owner.timestamp_ms)
    assert.equal(retained.angle_deg, owner.angle_deg)
    console.log(`跨页停车 B ${earlier.angle_deg}°→无方位，A 保留 ${retained.angle_deg}°，样本晚 ` +
      `${newer.timestamp_ms - earlier.timestamp_ms} ms，双页可继续控制`)
    await hangup(b)
    assert.deepEqual(await b.evaluate(() => rtc.errors), [])
  } finally {
    await a.close()
  }
}

export async function verifyVoiceReceipts(browser) {
  await withRover(browser, { mode: 'mock' }, verifyGemini)
  await withRover(browser, { mode: 'mock' }, verifyTextStop)
  await withRover(browser, { mode: 'mock' }, verifyForeignStop)
  await withRover(browser, { mode: 'mock' }, verifyReclaim)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const browser = await launchBrowser()
  try {
    await verifyVoiceReceipts(browser)
  } finally {
    await browser.close()
  }
}

