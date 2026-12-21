import assert from 'node:assert/strict'
import { checkReady, openRover, snapshot } from './e2e-local.mjs'

export const simSnapshot = page => page.evaluate(() => window.__ROVER_SIM__.getSnapshot())
const edge = { x_m: 0, z_m: 0.32, turn_rad: 0, head_deg: 0 }

export async function rejectPose({ page, url }) {
  const before = (await snapshot(page)).state
  const response = await page.request.post(url + '/api/sim/pose', { data: edge })
  assert.ok(response.status() >= 400 && response.status() < 500, '应拒绝在实车时设置位姿')
  assert.deepEqual((await snapshot(page)).state, before, '拒绝设置位姿时不应修改状态')
}

async function trace({ page, url }) {
  const response = await page.request.get(url + '/api/sim/trace')
  assert.equal(response.status(), 200)
  const list = await response.json()
  assert.ok(Array.isArray(list))
  for (const [i, e] of list.entries()) {
    assert.ok(Number.isFinite(e.timestamp_ms) && e.timestamp_ms > 0, e.type + ' 事件缺少时间')
    if (i) assert.ok(e.timestamp_ms >= list[i - 1].timestamp_ms, '时间线顺序错误')
  }
  await page.waitForFunction(n => window.__ROVER_SIM__.getTrace().length === n, list.length)
  assert.deepEqual(await page.evaluate(() => window.__ROVER_SIM__.getTrace()), list,
    '浏览器时间线与服务端不一致')
  return list
}

async function clearTrace(fixture) {
  const { page, messages } = fixture
  const first = messages.length
  const cleared = page.waitForResponse(r => r.url().endsWith('/api/sim/trace') && r.request().method() === 'DELETE')
  await page.evaluate(() => window.__ROVER_SIM__.clearTrace())
  assert.ok((await cleared).ok())
  assert.deepEqual(await trace(fixture), [])
  assert.ok(messages.slice(first).some(m => m.type === 'sim_trace_clear'), '清空后未广播时间线变更')
}

async function checkHistory({ context, url, errors }, history, callId) {
  const page = await context.newPage()
  let timer
  try {
    page.on('pageerror', error => errors.push(error.message))
    await openRover(page, url)
    // 新页面只读，不补写历史。等同步稳定后再读服务端全量记录。
    await page.waitForFunction(id => window.__ROVER_SIM__.getTrace().some(e =>
      e.type === 'fall' && e.callId === id), callId, { polling: 100, timeout: 8000 })
    const sample = () => page.evaluate(id => {
      const events = window.__ROVER_SIM__.getTrace()
      return events.some(e => e.type === 'fall' && e.callId === id) ? JSON.stringify(events) : null
    }, callId)
    // 所有采样共用一个超时，页面读取卡住也必须失败。
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, 8000, undefined) })
    let previous
    let stableSince
    for (;;) {
      const current = await Promise.race([timeout, sample()])
      if (current === undefined) assert.fail('新页面未能在 8 秒内保持指定跌落历史连续稳定 250 毫秒')
      const now = performance.now()
      if (current === null || current !== previous) {
        previous = current
        stableSince = now
      } else if (now - stableSince >= 250) break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    const restored = await trace({ page, url })
    assert.deepEqual(restored.slice(0, history.length), history, '新页面未完整恢复跌落和复位历史')
    assert.equal(restored.filter(e => e.type === 'fall' && e.callId === callId).length, 1)
  } finally {
    clearTimeout(timer)
    await page.close()
  }
}

export async function verifyTimeline(fixture, frontCount, near) {
  const { page, messages } = fixture
  const events = await trace(fixture)
  const video = events.filter(e => e.type === 'video_frame')
  const received = await page.evaluate(() =>
    rtc.frames.map(f => ({ time: performance.timeOrigin + f.time, bytes: f.bytes, sensor: f.sensor })))
  assert.ok(received.length >= 4)
  assert.equal(video.length, received.length, '视频记录条数与实际收到的帧数不符')
  assert.ok(video.slice(0, frontCount).some(e => e.sensor?.voice.detected && e.sensor.voice.direction === 'center'),
    '前方试音没有随视频帧进入时间线')
  assert.ok(near.index > frontCount, '应先收到显示器远景再收到近景')
  assert.deepEqual(video[near.index].roverView, near.roverView, '近景实收帧对应的视野记录与快照不符')
  for (const [i, frame] of received.entries()) {
    const event = video[i]
    assert.equal(event.frameNo, i + 1)
    assert.equal(event.bytes, frame.bytes)
    assert.ok(frame.sensor && event.sensor, '缺少离屏编码时的传感器读数或对应时间线')
    const { age_ms, ...voice } = event.sensor.voice
    const { age_ms: sampledAge, ...sampledVoice } = frame.sensor.voice
    assert.equal(event.sensor.head_deg, frame.sensor.head_deg)
    assert.deepEqual(voice, sampledVoice, '时间线与实收 JPEG 对应的传感器读数不符')
    if (voice.detected) {
      assert.ok(Number.isFinite(age_ms) && age_ms >= 0 && age_ms <= 20_000 &&
        Math.abs(age_ms - sampledAge) < 250, '声源采样时间与编码时间不符')
    } else assert.equal(age_ms, null)
    assert.ok(frame.bytes > 0 && frame.bytes < 46 * 1024)
    assert.ok(Math.abs(event.timestamp_ms - frame.time) < 800, '帧时间与接收端不符')
    assert.equal(event.roverView.userHeadVisible, i < frontCount)
    assert.equal(event.roverView.monitorVisible, i >= frontCount)
  }
  assert.ok(events.some(e => e.type === 'interrupt'))
  const broadcast = messages.filter(m => m.type === 'sim_trace').map(m => m.event)
  assert.deepEqual(broadcast.sort((a, b) => a.timestamp_ms - b.timestamp_ms), events)
  await clearTrace(fixture)
}

function closeTo(value, expected, tolerance = 1e-5) {
  assert.ok(Math.abs(value - expected) < tolerance, `预期 ${expected}，实测 ${value}`)
}

async function advance(page) {
  const previous = (await snapshot(page)).lastToolResult?.callId
  await page.click('[data-move="forward"]')
  await page.waitForFunction(id => {
    const result = window.__ROVER_DEBUG__.lastToolResult
    return result?.name === 'move' && result.callId !== id
  }, previous)
  return (await snapshot(page)).lastToolResult
}

export async function checkSimulation(fixture, pixels, changed) {
  const { page, url, messages } = fixture
  assert.equal(await page.getAttribute('#app', 'data-rover-mode'), 'mock')
  const mp4 = await page.request.get(url + '/assets/sample.mp4')
  assert.equal(mp4.status(), 200)
  assert.equal((await mp4.body()).toString('ascii', 4, 8), 'ftyp')
  await checkReady(page)
  // 车身正向桌左，镜头向右偏 10 度。桌沿距离按车身方向，头部偏角按相机方向。
  const angled = { x_m: 0, z_m: 0.05, turn_rad: Math.PI / 2, head_deg: -10 }
  const epoch = (await snapshot(page)).state.epoch
  const before = await page.evaluate(pose => window.__ROVER_SIM__.setRoverPose(pose), angled)
  assert.equal(before.epoch, epoch + 1)
  await page.waitForFunction(epoch => window.__ROVER_DEBUG__.state.epoch === epoch, before.epoch)
  assert.deepEqual((await snapshot(page)).state, before)
  const side = await simSnapshot(page)
  for (const [key, value] of Object.entries(angled)) closeTo(side.pose[key], value)
  closeTo(side.nearestEdge_m, 0.35)
  closeTo(side.aheadEdge_m, 0.80)
  closeTo(Math.abs(side.roverView.headBearing_deg), 80, 4)
  assert.ok(side.roverView.mugVisible && !side.roverView.userHeadVisible)
  const response = await page.request.post(url + '/api/sim/pose', { data: edge })
  assert.equal(response.status(), 200)
  const placed = await response.json()
  assert.equal(placed.epoch, before.epoch + 1)
  await page.waitForFunction(epoch => window.__ROVER_DEBUG__.state.epoch === epoch, placed.epoch)
  assert.deepEqual((await snapshot(page)).state, placed)
  const start = await simSnapshot(page)
  assert.deepEqual(start.pose, placed.pose)
  for (const [key, value] of Object.entries(edge)) closeTo(start.pose[key], value)
  closeTo(start.nearestEdge_m, 0.08)
  closeTo(start.aheadEdge_m, 0.08)
  assert.equal(start.fallen, false)
  assert.equal(start.roverView.userHeadVisible, true)

  // 从离桌沿 8 厘米的位置连续执行三次真实的小步前进，前两次应仍在桌上。
  for (let i = 1; i <= 2; i++) {
    assert.equal((await advance(page)).isError, false)
    const state = await simSnapshot(page)
    assert.equal(state.fallen, false)
    closeTo(state.pose.z_m, 0.32 + i * 0.035, 0.001)
  }
  const onDesk = await pixels(page)
  const first = messages.length
  const crossing = await advance(page)
  assert.ok(crossing.isError && crossing.result.error === 'fallen', '越界动作应报告跌落')
  await page.waitForFunction(() => window.__ROVER_SIM__.getSnapshot().pose.y_m === -0.74)
  const inAir = messages.slice(first).map(m => m.state?.pose).filter(p => p && p.y_m < 0 && p.y_m > -0.74)
  assert.ok(inAir.length >= 3, '未观察到连续下落过程')
  for (const pose of inAir) {
    assert.ok(pose.fallen && pose.fallEdge === 'front' && pose.pitch_rad > 0)
    const time = (pose.z_m - 0.40) / 0.10
    closeTo(pose.y_m, -9.81 * time * time / 2, 0.002)
  }
  const landed = await simSnapshot(page)
  assert.ok(landed.fallen && landed.pose.fallen && !landed.pose.moving)
  assert.equal(landed.fallEdge, 'front')
  assert.equal(landed.pose.fallEdge, 'front')
  closeTo(landed.pose.z_m, 0.40 + 0.10 * Math.sqrt(1.48 / 9.81))
  closeTo(landed.pose.travel_m - start.pose.travel_m, 0.08)
  closeTo(landed.pose.pitch_rad, Math.PI / 2)
  closeTo(landed.pose.roll_rad, 0)
  closeTo(landed.pose.turn_rad, 0)
  assert.ok(!landed.roverView.userHeadVisible && !landed.roverView.monitorVisible && !landed.roverView.mugVisible)
  const floor = await pixels(page)
  assert.ok(changed(onDesk, floor) > 0.08, '倾覆后第一视角没有变化')
  assert.ok(floor.some((v, i) => i % 4 !== 3 && v > 32), '落地后前摄全黑')
  assert.ok(changed(floor, await pixels(page, 'capture')) < 0.01)
  assert.match(await page.innerText('#sim-telemetry'), /已跌落/)
  assert.equal(await page.locator('[data-move]:disabled').count(), 4)
  // 从已有控制连接发送合法的新调用，验证不能绕开界面的禁行状态。
  await page.evaluate(() => window.controlSocket.send(JSON.stringify({
    type: 'tool_call', reqId: 'after-fall', callId: 'after-fall', epoch: window.__ROVER_DEBUG__.state.epoch,
    name: 'move', args: { direction: 'backward', step: 'small' },
  })))
  await page.waitForFunction(() => window.__ROVER_DEBUG__.lastToolResult?.callId === 'after-fall')
  const retry = (await snapshot(page)).lastToolResult
  assert.ok(retry.isError && retry.result.error === 'fallen')
  assert.deepEqual((await simSnapshot(page)).pose, landed.pose)
  await page.click('#btn-reset-sim')
  await page.waitForFunction(() => !window.__ROVER_SIM__.getSnapshot().fallen)
  const reset = await simSnapshot(page)
  assert.equal(reset.fallEdge, undefined)
  assert.equal(reset.pose.fallen, false)
  for (const key of ['x_m', 'y_m', 'turn_rad', 'pitch_rad', 'roll_rad', 'travel_m']) closeTo(reset.pose[key], 0)
  closeTo(reset.pose.z_m, 0.05)
  assert.doesNotMatch(await page.innerText('#sim-telemetry'), /已跌落/)
  assert.ok(reset.roverView.userHeadVisible)

  const events = await trace(fixture)
  const fall = events.filter(e => e.type === 'fall')
  assert.equal(fall.length, 1)
  assert.equal(fall[0].fallEdge, 'front')
  assert.equal(fall[0].callId, crossing.callId)
  assert.equal(fall[0].name, 'move')
  assert.ok(fall[0].pose.fallen && fall[0].args.direction === 'forward')
  const call = events.find(e => e.type === 'tool_call' && e.callId === crossing.callId)
  assert.equal(call.epoch, placed.epoch)
  assert.deepEqual(call.args, fall[0].args)
  assert.ok(events.some(e => e.type === 'tool_result' && e.callId === crossing.callId && e.isError && e.result.error === 'fallen'))
  assert.equal(events.filter(e => e.type === 'set_pose').length, 2)
  assert.ok(events.indexOf(call) < events.indexOf(fall[0]))
  assert.ok(events.findIndex(e => e.type === 'reset_sim') > events.indexOf(fall[0]))
  await checkHistory(fixture, events, crossing.callId)
  await clearTrace(fixture)
  console.log('模拟位姿、视锥、越界自由落体、倾覆、复位及新页面时间线同步验证通过')
}
