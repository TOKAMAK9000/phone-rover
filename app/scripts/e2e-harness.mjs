import assert from 'node:assert/strict'
import { checkReady, driving, openRover, snapshot, waitStopped, zero } from './e2e-local.mjs'
import { installPeer } from './e2e-peer.mjs'
import { idle, live } from './e2e-webrtc.mjs'

const origin = { x_m: 0, z_m: 0.05, turn_rad: 0 }
const pose = (page, value = origin) => page.evaluate(v => window.__ROVER_SIM__.setRoverPose(v), value)
const send = (page, ...events) => page.evaluate(events => rtc.send({ events }), events)
const user = id => ({ event_type: 'output.transcript.start', source: 'user', transcript_id: id })

// 走真实数据通道和前后端协议。同一 ID 只等待本次请求之后到达的新回执。
async function call(page, id, name, args = {}, error) {
  const from = await page.evaluate(({ id, name, args }) => {
    const from = rtc.received.length
    rtc.send({ event_type: 'function_call', call_id: id, name, arguments: args })
    return from
  }, { id, name, args })
  const handle = await page.waitForFunction(({ from, id }) => rtc.received.slice(from).find(e =>
    e.event_type === 'function_result' && e.call_id === id), { from, id })
  const reply = await handle.jsonValue()
  assert.equal(reply.name, name)
  assert.equal(reply.is_error, Boolean(error), JSON.stringify(reply))
  assert.equal(reply.result.error, error, id)
  return reply.result
}

async function hangup(page) {
  const { state } = await snapshot(page)
  await page.click('#btn-session')
  await waitStopped(page, state.epoch)
  await idle(page)
}

async function checkStop({ page, sent, firmware }) {
  let seq = 0
  const stop = () => call(page, 'stop-' + ++seq, 'stop')
  await stop()
  await call(page, 'ready', 'look', { angle_deg: 15 })
  const status = await call(page, 'expression', 'emote', { preset: 'happy' })
  assert.ok(status.voice_azimuth_deg === null || Number.isInteger(status.voice_azimuth_deg))
  assert.ok(Number.isInteger(status.view_azimuth_deg))
  assert.ok(!('voice' in status || 'head_deg' in status))
  await checkReady(page)
  await send(page, user('turn'))
  const before = (await snapshot(page)).state.epoch
  const turning = call(page, 'turn120', 'move', { direction: 'left', angle_deg: 120 })
  await page.waitForFunction(() => window.__ROVER_DEBUG__.state.pose.moving)
  await page.waitForTimeout(260)
  const offset = firmware?.commands.length
  await Promise.all([stop(), turning, waitStopped(page, before)])
  const { state } = await snapshot(page)
  assert.equal(sent.filter(m => m.type === 'tool_call' && m.name === 'stop').length, 2)
  assert.ok(state.pose.turn_rad > 0 && state.pose.turn_rad < Math.PI / 2)
  assert.deepEqual([state.pose.leftPwm, state.pose.rightPwm, state.motionArmed], [0, 0, true])
  if (firmware) {
    await page.waitForTimeout(300)
    const wheels = firmware.commands.slice(offset).filter(cmd => cmd.T === 11)
    const stopped = wheels.findIndex(zero)
    assert.ok(stopped >= 0 && !wheels.slice(stopped).some(driving), '第二次停车后仍在续发轮速')
  }
  await checkReady(page)
}

export async function verifyHttpStop(fixture) {
  const { page, url } = fixture
  await page.addInitScript(installPeer)
  await openRover(page, url)
  await checkReady(page)
  await page.click('#btn-session')
  await live(page)
  await checkStop(fixture)
  await hangup(page)
  console.log('HTTP 回环确认重复 停车立即归零且不再续发')
}

async function checkDelayedMove(page, id) {
  const start = await page.evaluate(async () => {
    const start = Date.now()
    await window.__ROVER_SIM__.playHeadAudio({ durationMs: 520 })
    return start
  })
  await page.waitForFunction(start => {
    const { voiceDirection, audio } = window.__ROVER_SIM__.getSnapshot()
    return voiceDirection.timestamp_ms >= start + 300 && audio.headRms < 0.001
  }, start)
  await call(page, id, 'move', { direction: 'left', angle_deg: 17 })
  assert.ok((await snapshot(page)).state.pose.turn_rad > 0)
}

async function checkReset({ page }) {
  const before = (await snapshot(page)).state.epoch
  await page.click('#btn-reset-sim')
  await waitStopped(page, before, true)
  await checkDelayedMove(page, 'delayed-idle-reset')
  const edge = await pose(page, { ...origin, z_m: 0.399 })
  await checkDelayedMove(page, 'delayed-set-pose')
  await call(page, 'pose-expression', 'emote', { preset: 'shy' })
  await send(page, user('fall'))
  await call(page, 'over-edge', 'move', { direction: 'forward' }, 'fallen')
  await page.waitForFunction(() => window.__ROVER_SIM__.getSnapshot().pose.y_m === -0.74)
  await page.click('#btn-reset-sim')
  await page.waitForFunction(() => !window.__ROVER_SIM__.getSnapshot().fallen)
  assert.equal((await snapshot(page)).state.epoch, edge.epoch + 1)
  await call(page, 'late-reset', 'look', { angle_deg: 15 })
  assert.equal((await call(page, 'after-reset', 'emote', { preset: 'happy' })).voice_azimuth_deg, null)
  await checkDelayedMove(page, 'delayed-fall-reset')
  await send(page, user())
  await call(page, 'fresh-look', 'look', { angle_deg: 0 })
  await call(page, 'fresh-move', 'move', { direction: 'forward' })
  assert.ok((await snapshot(page)).state.pose.travel_m > 0)
}

async function checkOrder({ page, url }) {
  const part = (transcript_id, text) => [
    { event_type: 'output.transcript.start', transcript_id, source: 'model' },
    { event_type: 'output.transcript.delta', transcript_id, text },
  ]
  await send(page, ...part('m1', '第一段'), ...part('m2', '第二段'),
    { event_type: 'output.transcript.stop', transcript_id: 'm2' },
    { event_type: 'interaction.status_update', status: 'idle' })
  await page.waitForFunction(() => window.__ROVER_SIM__.getTrace().filter(e => e.type === 'transcript').length === 2)
  const events = await (await page.request.get(url + '/api/sim/trace')).json()
  const parts = events.filter(e => e.type === 'transcript')
  assert.deepEqual(parts.map(e => e.text), ['第一段', '第二段'])
  assert.ok(parts[0].startSeq < parts[1].startSeq && parts[0].committed_ms >= parts[1].committed_ms)
}

export async function verifyHarness(fixture) {
  const { page, url, sent } = fixture
  // 该对端用静音音轨代替麦克风，第二通保持完全静默。
  await page.addInitScript(installPeer)
  // 故意让通话先于车模就绪。首帧为空时应等待模型，不能自动关闭视频。
  const loading = Promise.withResolvers()
  await page.route('**/assets/Phone_Rover.glb', async route => {
    await loading.promise
    await route.continue()
  }, { times: 1 })
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => window.__ROVER_DEBUG__?.wsConnected && !document.querySelector('#btn-session').disabled)
    await page.evaluate(() => { rtc.ttl = 600_000; rtc.remoteVolume.value = 0 })
    await page.click('#btn-session')
    await live(page)
    await page.waitForTimeout(500)
    assert.equal((await snapshot(page)).roverGlbReady, false)
    assert.equal(await page.evaluate(() => rtc.frames.length), 0)
    assert.equal(await page.getAttribute('#btn-camera', 'aria-pressed'), 'true')
  } finally {
    loading.resolve()
  }
  await page.waitForFunction(() => window.__ROVER_DEBUG__.roverGlbReady && rtc.frames.length > 0)
  console.log('模拟前摄等待车模加载后自动开始推帧')
  await checkOrder(fixture)
  await checkStop(fixture)
  await checkReset(fixture)
  assert.ok(!sent.some(m => m.type === 'interrupt'))
  assert.equal(await page.getAttribute('#btn-camera', 'aria-pressed'), 'true')
  assert.equal(await page.evaluate(() => rtc.cameraRequests), 0)
  await hangup(page)
  const lastFrame = await page.evaluate(() => window.__ROVER_SIM__.getTrace().findLast(e => e.type === 'video_frame').frameNo)
  await page.evaluate(() => window.__ROVER_SIM__.setHeadPosition(-0.96, 0.34, 0.12))
  await page.click('#btn-session')
  await live(page)
  assert.equal((await call(page, 'redial', 'emote', { preset: 'happy' })).voice_azimuth_deg, null)
  await page.waitForFunction(last => window.__ROVER_SIM__.getTrace().some(e =>
    e.type === 'video_frame' && e.frameNo > last && e.sensor.voice.detected === false), lastFrame)
  await page.evaluate(() => window.__ROVER_SIM__.playHeadAudio({ durationMs: 600 }))
  await page.waitForFunction(() => {
    const { sensor, audio } = window.__ROVER_SIM__.getSnapshot()
    return sensor.voice.detected && audio.headRms < 0.001 && sensor.voice.age_ms > 220
  })
  const count = await page.evaluate(() => rtc.peers.length)
  await send(page, { event_type: 'interaction.requires_reconnection' })
  await page.waitForFunction(n => rtc.peers.length > n && rtc.peers.at(-1).channel?.readyState === 'open', count)
  await live(page)
  const cutoff = await page.evaluate(() => performance.timeOrigin + performance.now())
  await page.waitForFunction(time => window.__ROVER_SIM__.getTrace().some(e => e.type === 'video_frame' &&
    e.timestamp_ms >= time && e.sensor.voice.detected === false), cutoff)
  assert.equal((await call(page, 'reconnected', 'emote', { preset: 'happy' })).voice_azimuth_deg, null)
  await hangup(page)
  assert.deepEqual(await page.evaluate(() => rtc.errors), [])
  console.log('语音定位、复位后通话、重复停车、字幕顺序与跨通话隔离验证通过')
}
