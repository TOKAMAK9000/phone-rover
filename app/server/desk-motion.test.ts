import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { DEFAULT_SYSTEM_INSTRUCTION, isRecord, type MoveArgs, type RoverPose } from '../shared/protocol.ts'
import { RoverController } from './controller.ts'
import { MockRoverDriver, type RoverDriver } from './rover-driver.ts'

const center = { x_m: 0, z_m: 0, turn_rad: 0 }
const forward = { direction: 'forward', step: 'normal' } as const
const zero = { T: 11, L: 0, R: 0 }

function near(actual: number, expected: number) {
  assert.ok(Math.abs(actual - expected) < 1e-10, `实际 ${actual}，预期 ${expected}`)
}

function setup(t: TestContext, simulate = true) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const driver = new MockRoverDriver()
  const frames: RoverPose[] = []
  const events: { type: string, detail: Record<string, unknown> }[] = []
  // 用内存驱动替身验证非模拟路径，不发网络请求。
  const hardware: RoverDriver = {
    initWatchdog: ms => driver.initWatchdog(ms),
    setHeadAngle: deg => driver.setHeadAngle(deg),
    setWheelPwm: (l, r) => driver.setWheelPwm(l, r),
    prepareMove: () => driver.initWatchdog(300),
  }
  const controller = new RoverController(simulate ? driver : hardware, msg => {
    if (msg.type === 'state') frames.push(msg.state.pose)
  }, () => Date.now(), (type, detail) => events.push({ type, detail }))
  t.after(() => controller.close())
  const pose = () => controller.snapshot().pose
  async function advance(ms: number) {
    await flush()
    for (let left = ms; left > 0; left -= 100) {
      t.mock.timers.tick(Math.min(left, 100))
      await flush()
    }
  }
  let id = 0
  async function drive(direction: MoveArgs['direction'], count = 1) {
    for (let i = 0; i < count; i++) {
      const move = controller.executeTool(String(++id), 'move', { direction, step: 'normal' }, controller.epoch)
      await advance(600)
      assert.equal((await move).isError, false)
    }
    return pose()
  }
  async function sense(id: string) {
    const { result, isError } = await controller.executeTool(id, 'emote', { preset: 'happy' }, controller.epoch)
    assert.equal(isError, false)
    assert.ok(isRecord(result.voice))
    return { head_deg: result.head_deg, voice: result.voice }
  }
  return { controller, driver, frames, events, pose, advance, drive, sense }
}

test('Grace 提示词包含主动环顾、共同关注、位移视差和真实动作', () => {
  for (const word of ['Grace', '360°', 'VIEW', 'VOICE', 'azimuth_deg', 'unseen_azimuth_deg',
    'moved_cm', 'look', 'move', 'emote', 'stop']) {
    assert.ok(DEFAULT_SYSTEM_INSTRUCTION.includes(word), word)
  }
  assert.doesNotMatch(DEFAULT_SYSTEM_INSTRUCTION, /45°|BODY|135°|卧室|床|衣柜|书架|显示器|马克杯|160|75°～90°|左正右负|LEFT|RIGHT|相对偏角|angle_deg|compass\./i)
  assert.doesNotMatch(DEFAULT_SYSTEM_INSTRUCTION, /幸运星|泉此方|鹫宫|柊家|老番|番剧|名场面|看片|イビル|ネメシス|レイシス|ボルテ|Evil Core|Nemesis|Rasis/i)
  assert.doesNotMatch(DEFAULT_SYSTEM_INSTRUCTION, /每次只说 1 到 2 个短句|每句最多 1 个逗号|十来个字以内/)
  assert.ok(DEFAULT_SYSTEM_INSTRUCTION.length >= 4500)
})

test('模拟追踪按语音段或明显角度变化记录，改位姿与复位都不能重放旧方向', async t => {
  const { controller, events, sense } = setup(t)
  const send = (angle_deg: number, timestamp_ms = Date.now()) => controller.updateVoiceDirection({
    detected: true, stereo: true, direction: 'left', angle_deg, confidence: 0.9, timestamp_ms,
    left_rms: 0.05, right_rms: 0.02,
  })
  send(40)
  t.mock.timers.tick(200)
  send(42)
  const latest = await sense('最近帧')
  assert.equal(latest.voice.angle_deg, 42)
  assert.deepEqual(events.at(-1)?.detail.result, { preset: 'happy', ...latest })
  send(70, 0)
  assert.equal((await sense('乱序帧')).voice.angle_deg, 42)
  t.mock.timers.tick(200)
  send(60)
  t.mock.timers.tick(1200)
  send(60)
  assert.deepEqual(events.filter(e => e.type === 'voice_direction').map(e => e.detail.angle_deg), [40, 60, 60])
  t.mock.timers.tick(40)
  send(13)
  t.mock.timers.tick(40)
  send(11)
  const centered = events.filter(e => e.type === 'voice_direction').at(-1)?.detail
  assert.equal(centered?.direction, 'center')
  assert.equal(centered?.sample_timestamp_ms, Date.now())
  assert.ok(controller.setSimPose({ ...center, head_deg: 12 }))
  send(60)
  const empty = { detected: false, stereo: true, angle_deg: null, body_deg: null, direction: null,
    age_ms: null, timestamp_ms: 0, confidence: 0 }
  assert.deepEqual(await sense('改位姿'), { head_deg: 12, voice: empty })
  t.mock.timers.tick(1)
  send(35)
  const fresh = await sense('新帧')
  assert.equal(fresh.voice.angle_deg, 35)
  assert.equal(fresh.voice.body_deg, 47)
  await controller.resetSim()
  send(35)
  assert.deepEqual(await sense('复位'), { head_deg: 0, voice: empty })
})

test('越过前沿立即停轮，按重力和水平惯性下落，落地后停止广播，必须手动复位', async t => {
  const { controller, driver, drive, frames, events, advance, pose } = setup(t)
  const start = pose()
  assert.equal(start.z_m, 0.05)
  const before = await drive('forward', 5)
  near(before.z_m, 0.35)
  assert.equal(before.fallen, false)
  const move = controller.executeTool('越界', 'move', forward, controller.epoch)
  await advance(500)
  near(pose().z_m, 0.40)
  assert.equal(pose().fallen, false)
  await advance(50)
  assert.deepEqual(await move, { callId: '越界', name: 'move', isError: true, result: { error: 'fallen' } })
  assert.equal(pose().fallen, true)
  assert.equal(pose().fallEdge, 'front')
  assert.equal(pose().moving, false)
  assert.deepEqual(driver.history.at(-1), zero)
  near(pose().travel_m, 0.35)
  near(pose().y_m, -9.81 * 0.05 ** 2 / 2)
  near(pose().z_m, 0.405)
  const writes = driver.history.length
  await advance(100)
  near(pose().y_m, -9.81 * 0.15 ** 2 / 2)
  assert.ok(pose().pitch_rad > 0 && pose().pitch_rad < Math.PI / 2)
  await advance(300)
  const landed = pose()
  assert.equal(landed.y_m, -0.74)
  near(landed.z_m, 0.40 + 0.10 * Math.sqrt(2 * 0.74 / 9.81))
  assert.equal(landed.pitch_rad, Math.PI / 2)
  assert.equal(landed.roll_rad, 0)
  near(landed.travel_m, 0.35)
  const frameCount = frames.length
  await advance(2000)
  assert.equal(frames.length, frameCount)
  assert.deepEqual(pose(), landed)
  assert.equal((await controller.executeTool('跌落后转头', 'look', { direction: 'left' }, controller.epoch)).result.error, 'fallen')
  for (const direction of ['forward', 'backward', 'left', 'right']) {
    const result = await controller.executeTool(direction, 'move', { direction }, controller.epoch)
    assert.equal(result.result.error, 'fallen')
  }
  assert.equal(driver.history.length, writes)
  assert.equal(events.filter(e => e.type === 'fall').length, 1)
  const beforeReset = controller.epoch
  await controller.resetSim()
  assert.deepEqual(pose(), start)
  assert.equal(events.at(-1)?.type, 'reset_sim')
  assert.equal(controller.epoch, beforeReset + 1)
  near((await drive('forward')).z_m, 0.11)
})

test('长帧内越界并落地，追踪仍保留离桌瞬间和对应调用，停轮后不再续发', async t => {
  const { controller, events, driver, pose } = setup(t)
  assert.ok(controller.setSimPose({ x_m: 0.25, z_m: -0.399, turn_rad: 0 }))
  const args = { direction: 'backward', step: 'normal' }
  const move = controller.executeTool('倒车', 'move', args, controller.epoch)
  await flush()
  t.mock.timers.tick(1000)
  assert.equal((await move).result.error, 'fallen')
  assert.equal(pose().y_m, -0.74)
  assert.equal(pose().pitch_rad, -Math.PI / 2)
  assert.ok(pose().z_m < -0.40)
  assert.deepEqual(driver.history, [{ T: 11, L: -60, R: -60 }, zero])
  assert.deepEqual(events.map(e => e.type), ['set_pose', 'tool_call', 'fall', 'tool_result'])
  assert.deepEqual(events[1].detail, { callId: '倒车', name: 'move', args, epoch: 2 })
  const edge = events[2].detail.pose as RoverPose
  assert.deepEqual(events[2].detail, { callId: '倒车', name: 'move', args, fallEdge: 'back', pose: edge })
  assert.equal(edge.fallen, true)
  assert.equal(edge.fallEdge, 'back')
  assert.equal(edge.y_m, 0)
  assert.equal(edge.z_m, -0.40)
  assert.equal(edge.pitch_rad, 0)
  near(edge.travel_m, -0.001)
  assert.deepEqual(events[3].detail, { callId: '倒车', name: 'move', isError: true, result: { error: 'fallen' } })
})

for (const turn of ['left', 'right'] as const) {
  const sign = turn === 'left' ? 1 : -1
  const side = turn === 'left' ? '左' : '右'
  test(`斜向${side}侧越界，保留航向并按局部坐标前倾和侧翻`, async t => {
    const { controller, pose, advance } = setup(t)
    const turn_rad = sign * Math.PI / 3
    assert.ok(controller.setSimPose({ x_m: sign * 0.79, z_m: 0, turn_rad }))
    const move = controller.executeTool('越界', 'move', forward, controller.epoch)
    await advance(600)
    assert.equal((await move).result.error, 'fallen')
    assert.equal(pose().fallEdge, turn)
    assert.ok(sign * pose().x_m > 0.8)
    assert.equal(pose().turn_rad, turn_rad)
    near(pose().travel_m, 0.01 / Math.abs(Math.sin(turn_rad)))
    near(pose().pitch_rad, Math.PI / 2)
    near(pose().roll_rad, -sign * Math.PI / 6)
  })

  test(`向${side}转后斜退至底座正面，按实际倒车距离扣减里程`, async t => {
    const { drive } = setup(t)
    const heading = await drive(turn)
    const hit = await drive('backward', 7)
    assert.equal(hit.fallen, false)
    assert.equal(hit.z_m, -0.18)
    near(hit.x_m, -0.23 * Math.tan(heading.turn_rad))
    near(hit.travel_m, -0.23 / Math.cos(heading.turn_rad))
    assert.deepEqual(await drive('backward'), hit)
    assert.ok((await drive('forward')).z_m > hit.z_m)
  })

  test(`向${side}斜行穿过底座拐角时，即使本帧终点已离开禁区也应止于侧面`, async t => {
    const { controller, drive, frames } = setup(t)
    // 首帧走 1 厘米，若只检查终点就会越过正面。
    const turn_rad = sign * Math.PI / 4
    assert.ok(controller.setSimPose({ x_m: -sign * 0.152, z_m: -0.185, turn_rad }))
    const hit = await drive('forward')
    near(hit.x_m, -sign * 0.15)
    near(hit.z_m, -0.183)
    near(hit.travel_m, 0.002 * Math.SQRT2)
    assert.ok(frames.every(p => Math.abs(p.x_m) > 0.15 || p.z_m >= -0.18))
    assert.ok(Math.abs((await drive('backward')).x_m) > 0.15)
  })
}

test('设置模拟航向保留区间内原值，极大有限角归一化后仍能转向', async t => {
  const { controller, pose, drive } = setup(t)
  for (const turn_rad of [-Math.PI, 0.3, Math.PI]) {
    assert.ok(controller.setSimPose({ ...center, turn_rad }))
    assert.equal(pose().turn_rad, turn_rad)
  }
  for (const turn_rad of [Number.MAX_VALUE, -Number.MAX_VALUE]) {
    assert.ok(controller.setSimPose({ ...center, turn_rad }))
    const heading = pose().turn_rad
    assert.ok(Math.abs(heading) <= Math.PI)
    near(Math.sin(heading), Math.sin(turn_rad))
    near(Math.cos(heading), Math.cos(turn_rad))
    near((await drive('left')).turn_rad - heading, 0.54)
  }
})

test('平行贴边行驶时消除三角函数残差，不误判跌落', async t => {
  const { controller, drive } = setup(t)
  assert.ok(controller.setSimPose({ x_m: 0.8, z_m: 0, turn_rad: Math.PI }))
  const xEdge = await drive('forward', 2)
  assert.equal(xEdge.fallen, false)
  assert.equal(xEdge.x_m, 0.8)
  near(xEdge.z_m, -0.12)
  assert.ok(controller.setSimPose({ x_m: 0, z_m: 0.4, turn_rad: Math.PI / 2 }))
  const zEdge = await drive('forward', 2)
  assert.equal(zEdge.fallen, false)
  assert.equal(zEdge.z_m, 0.4)
  near(zEdge.x_m, 0.12)
})

test('设置模拟位姿清除旧里程、更新版本并广播，不接受越界、非法参数', async t => {
  const { controller, drive, frames, events, pose } = setup(t)
  await drive('forward')
  const before = controller.snapshot()
  for (const changes of [{ x_m: 0.81 }, { z_m: -0.41 }, { z_m: -0.2, x_m: 0.15 }, { turn_rad: Infinity },
    { x_m: NaN }, { head_deg: 56 }, { head_deg: -56 }, { y_m: -0.74 }, { fallen: true }]) {
    assert.equal(controller.setSimPose({ ...center, ...changes }), false)
  }
  assert.deepEqual(controller.snapshot(), before)
  assert.equal(controller.setSimPose({ x_m: -0.25, z_m: 0.15, turn_rad: 1, head_deg: -35 }), true)
  assert.equal(controller.epoch, before.epoch + 1)
  assert.deepEqual(pose(), { x_m: -0.25, y_m: 0, z_m: 0.15, turn_rad: 1, head_deg: -35, targetHead_deg: -35,
    pitch_rad: 0, roll_rad: 0, fallen: false, travel_m: 0, leftPwm: 0, rightPwm: 0, moving: false })
  assert.deepEqual(frames.at(-1), pose())
  assert.deepEqual(events.at(-1), { type: 'set_pose', detail: { pose: pose(), epoch: controller.epoch } })
})

test('跌落中断连不影响重力，空中复位清除残余运动', async t => {
  const { controller, advance, pose, events } = setup(t)
  const start = pose()
  for (const wait of [500, 0]) {
    assert.ok(controller.setSimPose({ ...center, z_m: 0.399 }))
    const move = controller.executeTool('坠落' + wait, 'move', forward, controller.epoch)
    await advance(100)
    assert.equal((await move).result.error, 'fallen')
    await controller.interrupt('ws_disconnected')
    assert.equal(events.at(-1)?.type, 'interrupt')
    assert.equal(controller.motionArmed, true)
    await advance(wait)
    if (wait) assert.equal(pose().y_m, -0.74)
    await controller.resetSim()
    await advance(600)
    assert.equal(controller.motionArmed, true)
    assert.deepEqual(pose(), start)
  }
})

test('移动请求失败与越界同时被检测到，优先报告驱动故障', async t => {
  const { controller, driver, events } = setup(t)
  assert.ok(controller.setSimPose({ ...center, z_m: 0.399 }))
  const write = driver.setWheelPwm.bind(driver)
  let fail!: () => void
  driver.setWheelPwm = (l, r) => l || r
    ? new Promise<void>((_, reject) => { fail = () => reject(new Error('模拟通信失败')) })
    : write(l, r)
  const move = controller.executeTool('越界', 'move', forward, controller.epoch)
  // 已过越界时刻，尚未到首个定时器回调。
  t.mock.timers.tick(20)
  fail()
  assert.equal((await move).result.error, 'feed_failed')
  assert.equal(controller.motionArmed, true)
  assert.deepEqual(driver.history, [zero])
  assert.equal(events.filter(e => e.type === 'fall').length, 1)
})

test('跌落停车失败时报告故障，复位时重试停轮', async t => {
  const { controller, driver, advance } = setup(t)
  assert.ok(controller.setSimPose({ ...center, z_m: 0.399 }))
  const write = driver.setWheelPwm.bind(driver)
  driver.setWheelPwm = async (l, r) => {
    if (!l && !r) throw new Error('模拟停轮失败')
    await write(l, r)
  }
  const move = controller.executeTool('越界', 'move', forward, controller.epoch)
  await advance(100)
  assert.equal((await move).result.error, 'stop_failed')
  assert.equal(controller.snapshot().stopState, 'stop_failed')
  driver.setWheelPwm = write
  await controller.resetSim()
  await flush()
  assert.equal(controller.snapshot().stopState, 'ready')
  assert.equal(controller.motionArmed, true)
  assert.equal((await controller.interrupt('retry_stop')).stopState, 'ready')
  assert.equal(controller.motionArmed, true)
})

test('非模拟驱动不允许设置和复位，越过桌沿和底座不影响驱动脉冲及轮程', async t => {
  const { controller, driver, drive, pose, events } = setup(t, false)
  assert.equal(controller.motionArmed, true)
  assert.equal(controller.setSimPose(center), false)
  const outside = await drive('forward', 7)
  assert.equal(outside.fallen, false)
  near(outside.z_m, 0.47)
  assert.equal(driver.history.filter(c => c.T === 136).length, 7)
  assert.equal(driver.history.filter(c => c.T === 11 && c.L === 60).length, 35)
  assert.deepEqual(driver.history.at(-1), zero)
  await controller.resetSim()
  assert.deepEqual(pose(), outside)
  const rear = await drive('backward', 22)
  assert.equal(rear.fallen, false)
  near(rear.travel_m, 0.42 - 22 * 0.042)
  assert.ok(rear.z_m < -0.40)
  assert.equal(events.filter(e => e.type === 'fall').length, 0)
  assert.equal(events.filter(e => e.type === 'tool_result').length, 29)
})

