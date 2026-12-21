import assert from 'node:assert/strict'
import { listen } from './listen.ts'
import http from 'node:http'
import { test, type TestContext } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import type { SensorSnapshot } from '../shared/sensor.ts'
import { LIVE_TOOLS, soundDirection, validateTool, type ServerMessage, type ToolResult, type VoiceDirection } from '../shared/protocol.ts'
import { clampToSurface, edgeDistances, resolveSimPose } from '../shared/sim.ts'
import { WebSocket, WebSocketServer } from 'ws'
import { controlChannel, parseVoice } from './control-channel.ts'
import { RoverController } from './controller.ts'
import { MockRoverDriver, WaveRoverHttpDriver } from './rover-driver.ts'

const zero = { T: 11, L: 0, R: 0 }
const forward = { direction: 'forward' }
function voice(angle_deg: number, timestamp_ms = Date.now()): VoiceDirection {
  return { detected: true, stereo: true, direction: soundDirection(angle_deg), angle_deg, confidence: 0.8,
    timestamp_ms, left_rms: 0.08, right_rms: 0.03 }
}
function noVoice(stereo = false) {
  return { detected: false, stereo, angle_deg: null, body_deg: null, direction: null,
    age_ms: null, timestamp_ms: 0, confidence: 0 }
}
function measured(sample: VoiceDirection, age_ms: number) {
  const { detected, stereo, angle_deg, direction, confidence, timestamp_ms } = sample
  return { detected, stereo, angle_deg, body_deg: angle_deg, direction, confidence, timestamp_ms, age_ms }
}
function sensor({ result, isError }: ToolResult): SensorSnapshot {
  assert.equal(isError, false)
  assert.equal(typeof result.head_deg, 'number')
  assert.ok(result.voice)
  return { head_deg: result.head_deg as number, voice: result.voice as SensorSnapshot['voice'] }
}
function setup(t: TestContext, now = () => Date.now()) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const driver = new MockRoverDriver()
  const messages: ServerMessage[] = []
  const controller = new RoverController(driver, msg => messages.push(msg), now)
  t.after(() => controller.close())
  const tick = (ms: number) => t.mock.timers.tick(ms)
  async function advance(ms: number) {
    await flush()
    for (let remaining = ms; remaining > 0; remaining -= 60) {
      tick(Math.min(remaining, 60))
      await flush()
    }
  }
  const sense = async (id: string) => sensor(await controller.executeTool(id, 'emote', { preset: 'neutral' }, controller.epoch))
  return { driver, controller, messages, tick, advance, sense }
}

test('模型只用绝对刻度转头，移动只提供前进后退，停车无需参数', () => {
  assert.deepEqual(LIVE_TOOLS.map(item => item.name).sort(), ['emote', 'look', 'move', 'stop'])
  assert.ok(LIVE_TOOLS.every(item => item.type === 'function' && item.parameters.type === 'object'))
  const { look, move, emote, stop } = Object.fromEntries(LIVE_TOOLS.map(tool => [tool.name, tool.parameters]))
  assert.deepEqual(Object.keys(look.properties), ['azimuth_deg'])
  assert.deepEqual(look.required, ['azimuth_deg'])
  assert.equal(look.properties.azimuth_deg.type, 'number')
  assert.match(LIVE_TOOLS.find(tool => tool.name === 'look')!.description, /unseen_azimuth_deg/)
  assert.ok(!('oneOf' in look || 'anyOf' in look))
  assert.doesNotMatch(JSON.stringify(LIVE_TOOLS), /angle_deg|left|right|左正右负/i)
  assert.deepEqual(move.required, ['direction', 'distance_cm'])
  assert.deepEqual(Object.keys(move.properties), ['direction', 'distance_cm'])
  assert.deepEqual(move.properties.direction.enum, ['forward', 'backward'])
  assert.equal(move.properties.distance_cm.type, 'number')
  assert.ok(!('minimum' in move.properties.distance_cm || 'maximum' in move.properties.distance_cm))
  assert.deepEqual(emote.required, ['preset'])
  assert.deepEqual(stop, { type: 'object', properties: {} })
})

test('宽容解析工具参数，忽略附加字段', () => {
  assert.deepEqual(validateTool('look', { angle_deg: '-205', extra: 1 })?.args, { angle_deg: -180 })
  assert.deepEqual(validateTool('move', { direction: 'left', angle_deg: '185', extra: true })?.args,
    { direction: 'left', step: undefined, angle_deg: 180 })
  assert.deepEqual(validateTool('move', { direction: 'right', angle_deg: '1' })?.args,
    { direction: 'right', step: undefined, angle_deg: 5 })
  assert.deepEqual(validateTool('move', { direction: 'forward', distance_cm: '25.56' })?.args,
    { direction: 'forward', step: undefined, distance_cm: 25.6 })
  assert.deepEqual(validateTool('move', { direction: 'backward', distance_cm: 0.2 })?.args,
    { direction: 'backward', step: undefined, distance_cm: 1 })
  assert.deepEqual(validateTool('move', { direction: 'forward', distance_cm: 250 })?.args,
    { direction: 'forward', step: undefined, distance_cm: 100 })
  assert.deepEqual(validateTool('move', { direction: 'forward', step: 'normal' })?.args,
    { direction: 'forward', step: 'normal' })
  for (const distance_cm of [0, -5, NaN, Infinity, '', 'abc', null, []]) {
    assert.equal(validateTool('move', { direction: 'forward', distance_cm }), null)
  }
  assert.deepEqual(validateTool('stop', { unused: 1 })?.args, {})
  for (const angle_deg of [null, '', NaN, Infinity, 'abc', []]) assert.equal(validateTool('look', { angle_deg }), null)
  assert.equal(validateTool('move', { direction: 'up' }), null)
  assert.equal(validateTool('emote', { preset: 'invalid' }), null)
  assert.ok(parseVoice({ ...voice(-180), left_rms: 0.00001 }))
})

test('刻度按整圈归一化，优先采用有效相对转角，保留面板方向', () => {
  const look = (args: unknown) => validateTool('look', args)?.args
  assert.deepEqual(look({ azimuth_deg: -390 }), { azimuth_deg: 330 })
  assert.deepEqual(look({ azimuth_deg: '720' }), { azimuth_deg: 0 })
  assert.deepEqual(look({ azimuth_deg: 450, angle_deg: '0' }), { angle_deg: 0 })
  assert.deepEqual(look({ azimuth_deg: 450, angle_deg: NaN }), { azimuth_deg: 90 })
  assert.deepEqual(look({ direction: 'center' }), { direction: 'center' })
  for (const azimuth_deg of [undefined, null, '', ' ', Infinity, NaN, {}, []]) {
    assert.equal(validateTool('look', { azimuth_deg }), null)
  }
})

test('直连控制端按默认中心减去车身和偏头总角度换算刻度，较大转角驱动底盘', async t => {
  const { controller, advance } = setup(t)
  controller.setSimPose({ x_m: 0, z_m: 0, turn_rad: 60 * Math.PI / 180, head_deg: 18.89 })
  const pending = controller.executeTool('aim', 'look', { azimuth_deg: 88 })
  await advance(2400)
  const reply = await pending
  assert.equal(reply.isError, false)
  assert.equal(reply.result.angle_deg, -135.9)
  assert.equal(reply.result.body_turn_deg, -117.01)
  assert.equal(reply.result.head_deg, 0)
})

for (const [head, delta, body, final] of [
  [0, 12, 0, 12], [12, 3, 0, 15], [-12, -3, 0, -15], [25, -35, 0, -10],
  [0, 16, 16, 0], [0, -16, -16, 0], [10, 10, 20, 0], [-10, -10, -20, 0],
  [0, 35, 35, 0], [0, -35, -35, 0], [0, 42, 42, 0], [0, -50, -50, 0], [0, 85, 85, 0], [0, -85, -85, 0],
  [25, 60, 85, 0], [25, -50, -25, 0], [25, 170, -165, 0], [25, 20, 45, 0],
]) test('单次 look ' + delta + '°，初始偏头 ' + head + '°', async t => {
  const { controller, driver, advance } = setup(t)
  controller.setSimPose({ x_m: 0, z_m: 0, turn_rad: 0, head_deg: head })
  const pending = controller.executeTool('a', 'look', { angle_deg: String(delta) }, 0)
  assert.equal(controller.snapshot().pose.targetHead_deg, final)
  assert.equal(controller.snapshot().pose.moving, body !== 0)
  await advance(3100)
  const reply = await pending
  assert.equal(reply.isError, false)
  assert.equal(reply.result.angle_deg, delta)
  assert.equal(reply.result.body_turn_deg, body)
  assert.equal(reply.result.head_deg, final)
  assert.ok(Math.abs(controller.snapshot().pose.turn_rad * 180 / Math.PI - body) < 1e-6)
  assert.equal(driver.history.some(c => c.T === 11), body !== 0)
})

test('面板左看、回正、右看只动云台，不驱动底盘', async t => {
  const { controller, driver, advance } = setup(t)
  for (const [direction, head] of [['left', 35], ['center', 0], ['right', -35]] as const) {
    const pending = controller.executeTool(direction, 'look', { direction })
    await advance(500)
    const reply = await pending
    assert.equal(reply.isError, false)
    assert.equal(reply.result.head_deg, head)
    assert.equal(reply.result.body_turn_deg, 0)
  }
  assert.equal(driver.history.some(c => c.T === 11), false)
})

test('运动相互接替、急停保持和复位都允许立即继续动作，同 ID 可复用', async t => {
  const { controller: c, advance } = setup(t)
  const move = () => c.executeTool('a', 'move', forward, 0)
  const look = (angle_deg: number) => c.executeTool('a', 'look', { angle_deg })
  const first = move()
  await advance(100)
  const second = look(15)
  assert.equal((await first).result.superseded, true)
  await advance(120)
  const angle = c.snapshot().pose.head_deg
  const third = move()
  assert.equal((await second).isError, false)
  assert.ok(angle > 0 && angle < 15)
  await advance(80)
  const fourth = look(-85)
  assert.equal((await third).result.superseded, true)
  await advance(80)
  await c.executeTool('stop', 'stop', { extra: true })
  assert.equal((await fourth).result.superseded, true)
  const held = c.snapshot().pose
  await advance(200)
  assert.deepEqual(c.snapshot().pose, held)
  assert.equal(held.moving, false)
  const fifth = c.executeTool('a', 'look', { direction: 'center' })
  await advance(500)
  assert.equal((await fifth).result.head_deg, 0)
  const sixth = move()
  await advance(80)
  assert.ok(c.setSimPose({ x_m: 0, z_m: 0, turn_rad: 1 }))
  assert.equal((await sixth).result.superseded, true)
  const seventh = look(120)
  await advance(80)
  await c.resetSim()
  assert.equal((await seventh).result.superseded, true)
  await advance(2000)
  assert.equal(c.snapshot().pose.turn_rad, 0)
  assert.equal(c.snapshot().motionArmed, true)
})

for (const waitFor of ['停轮', '保持']) test(`等待${waitFor}时插入转头再急停，必须确认最新保持角`, async t => {
  const { controller, driver, advance } = setup(t)
  const look = controller.executeTool('a', 'look', { angle_deg: 15 })
  await advance(100)
  let releaseWheel!: () => void, releaseFirst!: () => void, releaseLast!: () => void
  const wheel = t.mock.method(driver, 'setWheelPwm', () => new Promise<void>(done => { releaseWheel = done }))
  const head = t.mock.method(driver, 'setHeadAngle', async () => {})
  head.mock.mockImplementationOnce(() => new Promise<void>(done => { releaseFirst = done }))
  const first = controller.executeTool('s1', 'stop', {})
  if (waitFor === '停轮') releaseFirst()
  else releaseWheel()
  await flush()
  const turn = controller.executeTool('b', 'look', { angle_deg: -15 })
  await advance(60)
  head.mock.mockImplementationOnce(() => new Promise<void>(done => { releaseLast = done }))
  const second = controller.executeTool('s2', 'stop', {})
  const held = controller.snapshot().pose
  if (waitFor === '停轮') releaseWheel()
  else releaseFirst()
  await flush()
  wheel.mock.restore()
  head.mock.restore()
  assert.deepEqual(wheel.mock.calls.map(c => c.arguments), [[0, 0]])
  assert.deepEqual(head.mock.calls.at(-1)?.arguments, [held.head_deg])
  assert.equal(held.targetHead_deg, held.head_deg)
  assert.equal(controller.snapshot().stopState, 'stopping')
  releaseLast()
  for (const reply of await Promise.all([first, second])) assert.equal(reply.isError, false)
  for (const reply of await Promise.all([look, turn])) assert.equal(reply.result.superseded, true)
  assert.equal(controller.snapshot().stopState, 'ready')
  await advance(500)
  assert.deepEqual(controller.snapshot().pose, held)
})

test('云台保持指令失败只影响当次急停，下一次移动可以正常完成', async t => {
  const { controller, driver, advance } = setup(t)
  const look = controller.executeTool('look', 'look', { angle_deg: 15 })
  await advance(100)
  const original = driver.setHeadAngle.bind(driver)
  driver.setHeadAngle = async () => { throw new Error('模拟保持失败') }
  assert.equal((await controller.interrupt()).stopState, 'stop_failed')
  assert.equal((await look).result.superseded, true)
  driver.setHeadAngle = original
  const move = controller.executeTool('move', 'move', forward)
  await advance(500)
  assert.equal((await move).isError, false)
  assert.equal(controller.snapshot().stopState, 'ready')
})

test('转头请求失败后不再继续插值', async t => {
  const { controller, driver, tick } = setup(t)
  driver.setHeadAngle = async () => { throw new Error('模拟通信失败') }
  assert.equal((await controller.executeTool('a', 'look', { direction: 'right' }, 1)).isError, true)
  tick(800)
  assert.equal(controller.snapshot().pose.head_deg, 0)
})

test('新表情重新计时，3500 毫秒到期恢复', async t => {
  const { controller, tick } = setup(t)
  await controller.executeTool('a', 'emote', { preset: 'curious' }, 1)
  tick(3000)
  await controller.executeTool('b', 'emote', { preset: 'shy' }, 1)
  tick(3499)
  assert.equal(controller.snapshot().emote, 'shy')
  tick(1)
  assert.equal(controller.snapshot().emote, 'neutral')
})

for (const [direction, small, normal, linear, spin] of [
  ['forward', 350, 600, 1, 0], ['backward', 280, 420, -1, 0],
  ['left', 300, 500, 0, 1], ['right', 300, 500, 0, -1],
] as const) {
  for (const step of ['small', 'normal'] as const) {
    test(`${direction} / ${step} 每 120 毫秒刷新，到期停轮并停止积分`, async t => {
      const { controller, driver, advance } = setup(t)
      const ms = step === 'small' ? small : normal
      const pending = controller.executeTool('start', 'move', { direction, step }, 1)
      const pose = controller.snapshot().pose
      assert.ok(pose.moving)
      assert.equal(Math.sign(pose.leftPwm), linear - spin)
      assert.equal(Math.sign(pose.rightPwm), linear + spin)
      await advance(119)
      assert.equal(driver.history.length, 1)
      await advance(1)
      assert.equal(driver.history.length, 2)
      await advance(ms - 121)
      assert.ok(controller.snapshot().pose.moving)
      await advance(1)
      assert.deepEqual(driver.history.at(-1), zero)
      assert.equal((await pending).result.duration_ms, ms)
      const stopped = controller.snapshot().pose
      assert.equal(stopped.moving, false)
      assert.equal(stopped.leftPwm, 0)
      assert.equal(stopped.rightPwm, 0)
      assert.ok(Math.abs(stopped.turn_rad - 1.08 * spin * ms / 1000) < 1e-10)
      assert.ok(Math.abs(stopped.travel_m - 0.10 * linear * ms / 1000) < 1e-10)
      assert.ok(Math.abs(stopped.z_m - (0.05 + stopped.travel_m)) < 1e-10)
      const count = driver.history.length
      await advance(700)
      assert.equal(driver.history.length, count)
      assert.deepEqual(controller.snapshot().pose, stopped)
    })
  }
}

test('指定转角优先于步幅，左右限幅后按精确时间积分，前后仍用步幅', async t => {
  const { controller, driver, advance } = setup(t)
  let heading = 0
  for (const [direction, angle_deg, degrees] of [['left', 0, 5], ['right', 42.5, -42.5], ['left', 500, 180]] as const) {
    const pending = controller.executeTool(String(angle_deg), 'move', { direction, step: 'normal', angle_deg }, 1)
    const duration = Math.abs(degrees) * Math.PI / 180 / 1.08 * 1000
    await advance(Math.ceil(duration) - 1)
    assert.equal(controller.snapshot().pose.moving, true)
    await advance(1)
    const { result } = await pending
    assert.equal(result.angle_deg, Math.abs(degrees))
    assert.equal(result.head_deg, 0)
    assert.deepEqual(driver.history.at(-1), zero)
    heading += degrees * Math.PI / 180
    assert.ok(Math.abs(controller.snapshot().pose.turn_rad - heading) < 1e-10)
  }
  for (const [direction, duration, moved_cm] of [['forward', 350, 3.5], ['backward', 280, 2.8]] as const) {
    const pending = controller.executeTool(direction, 'move', { direction, angle_deg: 90 }, 1)
    await advance(duration)
    assert.deepEqual((await pending).result, { direction, step: 'small', moved_cm, duration_ms: duration, head_deg: 0, voice: noVoice() })
  }
})

test('按物理厘米前后移动并返回真实轮程，越过桌沿直接跌落', async t => {
  const { controller, advance } = setup(t)
  const pending = controller.executeTool('cm', 'move', { direction: 'forward', distance_cm: 25 }, 1)
  await advance(2500)
  const reply = await pending
  assert.equal(reply.isError, false)
  assert.deepEqual(reply.result, {
    direction: 'forward', distance_cm: 25, moved_cm: 25, duration_ms: 2500, head_deg: 0, voice: noVoice(),
  })
  assert.ok(Math.abs(controller.snapshot().pose.travel_m - 0.25) < 1e-10)
  assert.ok(Math.abs(controller.snapshot().pose.z_m - 0.30) < 1e-10)
  assert.equal(controller.snapshot().pose.fallen, false)
  await controller.resetSim()
  const over = controller.executeTool('fall', 'move', { direction: 'forward', distance_cm: 40 }, controller.epoch)
  await advance(4000)
  assert.deepEqual(await over, { callId: 'fall', name: 'move', isError: true, result: { error: 'fallen' } })
  assert.equal(controller.snapshot().pose.fallen, true)
})

test('无立体声或无有效角度时不报告方位，20 秒过期，重发不能续期', async t => {
  const { controller, driver, tick, sense } = setup(t)
  assert.deepEqual(await sense('空'), { head_deg: 0, voice: noVoice() })
  controller.updateVoiceDirection({ ...voice(35), stereo: false, angle_deg: null, direction: null })
  assert.deepEqual((await sense('单声道')).voice, noVoice())
  tick(1)
  controller.updateVoiceDirection({ ...voice(15), angle_deg: null })
  assert.deepEqual((await sense('无角度')).voice, noVoice(true))
  tick(1)
  const sample = voice(-40)
  controller.updateVoiceDirection(sample)
  tick(19999)
  controller.updateVoiceDirection(sample)
  assert.deepEqual((await sense('有效')).voice, measured(sample, 19999))
  tick(1)
  assert.deepEqual((await sense('边界')).voice, measured(sample, 20000))
  tick(1)
  controller.updateVoiceDirection(sample)
  assert.deepEqual((await sense('过期')).voice, noVoice(true))
  assert.deepEqual(driver.history, [])
})

test('控制上报只接受有限且在正负 180 度以内的采样朝向，兼容省略字段', () => {
  const sample = voice(40)
  assert.deepEqual(parseVoice({ ...sample }), sample)
  for (const sample_heading_deg of [-180, -15.25, 0, 180]) {
    const frame = { ...sample, sample_heading_deg }
    assert.deepEqual(parseVoice(frame), frame)
  }
  for (const sample_heading_deg of [-180.001, 180.001, NaN, Infinity, '0', null, false, undefined]) {
    assert.equal(parseVoice({ ...sample, sample_heading_deg }), undefined)
  }
})

test('朝向 0 度采集左侧 35 度人声，延迟 200 毫秒上报时扣除已转的 21.6 度', async t => {
  const { controller, advance, sense } = setup(t)
  const sample = parseVoice({ ...voice(35), sample_heading_deg: 0 })
  assert.ok(sample)
  const turning = controller.executeTool('左转头', 'look', { direction: 'left' }, controller.epoch)
  await advance(200)
  controller.updateVoiceDirection(sample)
  assert.deepEqual(await sense('延迟上报'), { head_deg: 21.6, voice: {
    ...measured(sample, 200), angle_deg: 13.4, body_deg: 35, adjusted_by_turn: true,
  } })
  await advance(250)
  const settled = sensor(await turning)
  assert.equal(settled.voice.angle_deg, 0)
  assert.equal(settled.voice.body_deg, 35)
  controller.updateVoiceDirection(voice(-10))
  const legacy = await sense('旧客户端')
  assert.equal(legacy.voice.angle_deg, -10)
  assert.equal(legacy.voice.body_deg, 25)
})

test('按采样时间扣掉传输延迟，偏快的时间戳不能延长有效期', async t => {
  const { controller, tick, sense } = setup(t)
  tick(20000)
  const delayed = voice(20, Date.now() - 19900)
  controller.updateVoiceDirection(delayed)
  assert.deepEqual((await sense('延迟')).voice, measured(delayed, 19900))
  tick(101)
  assert.deepEqual((await sense('过期')).voice, noVoice(true))
  controller.updateVoiceDirection(voice(-25, Date.now() + 5001))
  assert.deepEqual((await sense('过快')).voice, noVoice(true))
  const early = voice(-30, Date.now() + 4000)
  controller.updateVoiceDirection(early)
  assert.deepEqual((await sense('偏快')).voice, measured(early, 0))
  tick(20001)
  controller.updateVoiceDirection(early)
  assert.deepEqual((await sense('偏快过期')).voice, noVoice(true))
})

test('收到音源不可用的空帧后，同一帧不能恢复旧方向', async t => {
  const { controller, tick, sense } = setup(t)
  tick(100)
  const sample = voice(50)
  controller.updateVoiceDirection(sample)
  controller.updateVoiceDirection({ ...sample, stereo: false, detected: false, angle_deg: null, direction: null, timestamp_ms: 0 })
  controller.updateVoiceDirection(sample)
  assert.deepEqual(await sense('不可用'), { head_deg: 0, voice: noVoice() })
})

test('换连接后拒绝时钟偏快的末帧重发，不阻塞新设备正常采样', async t => {
  const { controller, tick, sense } = setup(t)
  const old = voice(50, Date.now() + 4000)
  controller.updateVoiceDirection(old)
  controller.resetVoiceSource()
  await controller.interrupt('ws_disconnected')
  controller.resetVoiceSource()
  tick(100)
  controller.updateVoiceDirection(old)
  assert.equal((await sense('旧设备重发')).voice.detected, false)
  controller.updateVoiceDirection(voice(-32))
  assert.equal((await sense('新设备')).voice.angle_deg, -32)
})

test('按视线方位转头，途中与到位回执按实际头角校正，重发不改变方向', async t => {
  const { controller, driver, tick, sense } = setup(t)
  assert.ok(controller.setSimPose({ x_m: 0, z_m: 0, turn_rad: 0.2, head_deg: -20 }))
  const sample = voice(35)
  controller.updateVoiceDirection(sample)
  const start = await sense('原方位')
  assert.equal(start.voice.body_deg, 15)
  const response = controller.executeTool('朝向', 'look', { angle_deg: start.voice.angle_deg }, controller.epoch)
  await flush()
  tick(250)
  controller.updateVoiceDirection(sample)
  const partial = await sense('转头中')
  assert.equal(partial.head_deg, 7)
  assert.equal(partial.voice.angle_deg, 8)
  assert.equal(partial.voice.body_deg, 15)
  assert.equal(partial.voice.adjusted_by_turn, true)
  tick(400)
  controller.updateVoiceDirection(sample)
  const settled = await sense('已到位')
  assert.deepEqual((await response).result, { angle_deg: 35, body_turn_deg: 0, ...settled })
  assert.equal(settled.head_deg, 15)
  assert.equal(settled.voice.direction, 'center')
  assert.equal(settled.voice.angle_deg, 0)
  assert.equal(settled.voice.body_deg, 15)
  assert.equal(settled.voice.adjusted_by_turn, true)
  assert.equal(driver.history.length, 1)
  assert.equal(driver.history[0].T, 133)
})

test('单次积分能到位时精确落在小数目标角，避免残差阻塞回执', async t => {
  let now = 0
  const { controller, sense } = setup(t, () => now)
  assert.ok(controller.setSimPose({ x_m: 0, z_m: 0, turn_rad: 0, head_deg: 12 }))
  const turning = controller.executeTool('小数角', 'look', { angle_deg: 0.1 }, controller.epoch)
  await flush()
  now = 300
  await sense('推进一次')
  assert.equal(controller.snapshot().pose.head_deg, 12.1)
  assert.equal(sensor(await turning).head_deg, 12.1)
})

test('转向后前进沿局部正 Z 轴，复位清除累计位姿', async t => {
  const { controller, advance } = setup(t)
  const left = controller.executeTool('a', 'move', { direction: 'left' }, 1)
  await advance(300)
  assert.ok(!(await left).isError)
  const straight = controller.executeTool('b', 'move', forward, 1)
  await advance(350)
  assert.ok(!(await straight).isError)
  const { x_m, z_m } = controller.snapshot().pose
  assert.ok(x_m > 0 && z_m > 0)
  await controller.resetSim()
  assert.deepEqual(controller.snapshot().pose, {
    x_m: 0, y_m: 0, z_m: 0.05, turn_rad: 0, pitch_rad: 0, roll_rad: 0, fallen: false,
    head_deg: 0, targetHead_deg: 0, leftPwm: 0, rightPwm: 0, travel_m: 0, moving: false,
  })
})

test('车端保护设置未返回时打断，原请求不能启动，复位作废正在等待的转头', async t => {
  const { controller, driver } = setup(t)
  let resume!: () => void
  Object.assign(driver, { prepareMove: () => new Promise<void>(resolve => { resume = resolve }) })
  const move = controller.executeTool('a', 'move', forward, 1)
  await controller.interrupt()
  resume()
  assert.equal((await move).result.superseded, true)
  assert.deepEqual(driver.history, [zero])
  driver.setHeadAngle = () => new Promise<void>(resolve => { resume = resolve })
  const head = controller.executeTool('b', 'look', { direction: 'left' }, 2)
  await controller.resetSim()
  resume()
  assert.equal((await head).result.superseded, true)
  assert.equal(controller.snapshot().pose.targetHead_deg, 0)
})

test('喂狗超时立即停轮，迟到的启动响应不能报告成功或影响新动作', async t => {
  const { controller, driver, tick, advance } = setup(t)
  const original = driver.setWheelPwm.bind(driver)
  let started!: () => void
  driver.setWheelPwm = (l, r) => l || r ? new Promise(resolve => { started = resolve }) : original(l, r)
  const pending = controller.executeTool('a', 'move', forward, 1)
  tick(120)
  assert.deepEqual(driver.history.at(-1), zero)
  assert.equal((await pending).result.error, 'feed_failed')
  driver.setWheelPwm = original
  const next = controller.executeTool('b', 'move', forward, 3)
  started()
  await advance(350)
  assert.equal((await next).isError, false)
})

test('首次发送成功但续发或自然停车失败时，移动工具不得报成功', async t => {
  const { controller, driver, advance } = setup(t)
  const original = driver.setWheelPwm.bind(driver)
  for (const failure of ['feed_failed', 'stop_failed']) {
    let writes = 0
    driver.setWheelPwm = async (l, r) => {
      if (l || r) writes++
      if (failure === 'stop_failed' ? !l && !r : writes > 1 && l) throw new Error('模拟 503')
      return original(l, r)
    }
    const pending = controller.executeTool(failure, 'move', forward, controller.epoch)
    await advance(350)
    assert.equal((await pending).result.error, failure)
    assert.equal(controller.snapshot().motionArmed, true)
    driver.setWheelPwm = original
    await controller.interrupt('stop')
  }
})

test('HTTP 驱动按字节限长、编码精确、处理 text/plane 的 null，拒绝非 200 及超时', async t => {
  const requests: string[] = []
  let status = 200
  const server = http.createServer((req, res) => {
    requests.push(req.method + ' ' + req.url)
    if (status) res.writeHead(status, { 'Content-Type': 'text/plane' }).end('null')
  })
  await listen(server, 0, '127.0.0.1')
  t.after(() => { server.close(); server.closeAllConnections() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const driver = new WaveRoverHttpDriver('127.0.0.1:' + address.port, 30, -1)
  await driver.initWatchdog(300)
  await driver.setHeadAngle(15.2)
  await driver.setWheelPwm(-300, 300)
  assert.deepEqual(requests, [
    { T: 136, cmd: 300 }, { T: 133, X: 0, Y: 15, SPD: 45, ACC: 10 }, { T: 11, L: -255, R: 255 },
  ].map(cmd => 'GET /js?json=' + encodeURIComponent(JSON.stringify(cmd))))
  await assert.rejects(driver.initWatchdog(1e250))
  await assert.rejects(driver.setWheelPwm(NaN, 0))
  class Oversize extends WaveRoverHttpDriver {
    oversized() { return this.send({ T: 11, L: 1, R: 1, ...{ extra: '车'.repeat(85) } }) }
  }
  await assert.rejects(new Oversize('127.0.0.1:' + address.port).oversized(), /过长/)
  assert.equal(requests.length, 3)
  status = 503
  await assert.rejects(driver.setWheelPwm(0, 0), /503/)
  status = 0
  await assert.rejects(driver.setWheelPwm(0, 0), { name: 'TimeoutError' })
})

test('摆放到地上清除跌落并正常行驶转向，受卧室墙体与家具边界约束', async t => {
  const { controller, advance } = setup(t)
  // 先从桌沿跌落，验证直接摆放到地上可清空残余跌落状态并直立。
  const fall = controller.executeTool('fall', 'move', { direction: 'forward', distance_cm: 40 }, controller.epoch)
  await advance(4000)
  assert.equal((await fall).result.error, 'fallen')
  assert.equal(controller.snapshot().pose.fallen, true)

  assert.equal(controller.setSimPose({ x_m: -0.55, y_m: -0.74, z_m: 1.25, turn_rad: 0 }), true)
  const placed = controller.snapshot().pose
  assert.equal(placed.y_m, -0.74)
  assert.equal(placed.fallen, false)
  assert.equal(placed.pitch_rad, 0)
  assert.equal(placed.roll_rad, 0)
  assert.equal(placed.fallEdge, undefined)
  assert.equal(placed.travel_m, 0)

  // 在地面大幅前进与转向不判跌落。
  const drive = controller.executeTool('floor-fwd', 'move', { direction: 'forward', distance_cm: 80 }, controller.epoch)
  await advance(8000)
  const driveReply = await drive
  assert.equal(driveReply.isError, false)
  assert.equal(driveReply.result.moved_cm, 80)
  const afterFwd = controller.snapshot().pose
  assert.equal(afterFwd.fallen, false)
  assert.equal(afterFwd.y_m, -0.74)
  assert.ok(Math.abs(afterFwd.z_m - 2.05) < 1e-6)

  const turn = controller.executeTool('floor-turn', 'move', { direction: 'left', angle_deg: 90 }, controller.epoch)
  await advance(2000)
  assert.equal((await turn).isError, false)
  assert.equal(controller.snapshot().pose.fallen, false)

  // 朝床体方向前进，受床体边界（minX = 0.18）阻挡但不跌落。
  const toBed = controller.executeTool('hit-bed', 'move', { direction: 'forward', distance_cm: 100 }, controller.epoch)
  await advance(10000)
  assert.equal((await toBed).isError, false)
  assert.equal(controller.snapshot().pose.fallen, false)
  assert.ok(Math.abs(controller.snapshot().pose.x_m - 0.18) < 1e-6)

  // 贴近南墙前进，受墙体边界（maxZ = 3.56）约束不越界、不跌落。
  assert.equal(controller.setSimPose({ x_m: -0.6, y_m: -0.74, z_m: 3.4, turn_rad: 0, surface: 'floor' }), true)
  const toWall = controller.executeTool('hit-wall', 'move', { direction: 'forward', distance_cm: 50 }, controller.epoch)
  await advance(5000)
  const wallReply = await toWall
  assert.equal(wallReply.isError, false)
  assert.equal(wallReply.result.moved_cm, 16)
  assert.equal(controller.snapshot().pose.fallen, false)
  assert.ok(Math.abs(controller.snapshot().pose.z_m - 3.56) < 1e-6)
})

test('摆放到床面等非桌面高度保持直立可移动且受床面边界限位，摆回桌面恢复桌沿跌落物理', async t => {
  const { controller, advance } = setup(t)
  // 摆放到床面安全区（y = -0.13）
  assert.equal(controller.setSimPose({ x_m: 1.0, y_m: -0.13, z_m: 2.3, turn_rad: 0 }), true)
  assert.equal(controller.snapshot().pose.y_m, -0.13)
  assert.equal(controller.snapshot().pose.fallen, false)
  // 向前开 100cm，应受床面枕头前安全边界 z = 3.02 限制，不会悬空越出床外。
  const bedMove = controller.executeTool('bed-fwd', 'move', { direction: 'forward', distance_cm: 100 }, controller.epoch)
  await advance(10000)
  const bedReply = await bedMove
  assert.equal(bedReply.isError, false)
  assert.equal(bedReply.result.moved_cm, 72)
  assert.equal(controller.snapshot().pose.fallen, false)
  assert.ok(Math.abs(controller.snapshot().pose.z_m - 3.02) < 1e-6)

  // 摆回桌面后恢复桌沿跌落物理
  assert.equal(controller.setSimPose({ x_m: 0, y_m: 0, z_m: 0.35, turn_rad: 0, surface: 'desk' }), true)
  assert.equal(controller.snapshot().pose.y_m, 0)
  const deskFall = controller.executeTool('desk-fall', 'move', { direction: 'forward', distance_cm: 20 }, controller.epoch)
  await advance(2000)
  assert.equal((await deskFall).result.error, 'fallen')
  assert.equal(controller.snapshot().pose.fallen, true)
  assert.equal(controller.snapshot().pose.fallEdge, 'front')
})

test('自由摆放拒绝越界、穿模家具、未知高度及显式 custom 绕过校验', async t => {
  const { controller } = setup(t)
  const invalid: Array<Record<string, unknown>> = [
    // 超出卧室墙体
    { x_m: 1.85, y_m: -0.74, z_m: 1.2, turn_rad: 0 },
    { x_m: -1.85, y_m: -0.74, z_m: 1.2, turn_rad: 0 },
    { x_m: -0.5, y_m: -0.74, z_m: 3.65, turn_rad: 0 },
    { x_m: -0.5, y_m: -0.74, z_m: -0.5, turn_rad: 0 },
    // 超出高度范围或未知悬空高度（含桌面书本等小摆件高度 y=0.028）
    { x_m: -0.5, y_m: -0.9, z_m: 1.2, turn_rad: 0 },
    { x_m: -0.5, y_m: 1.8, z_m: 1.2, turn_rad: 0 },
    { x_m: -0.5, y_m: NaN, z_m: 1.2, turn_rad: 0 },
    { x_m: -0.66, y_m: 0.028, z_m: 0.224, turn_rad: 0 },
    { x_m: -0.66, y_m: 0.028, z_m: 0.224, turn_rad: 0, surface: 'custom' },
    { x_m: 0, y_m: 0.5, z_m: 1.2, turn_rad: 0 },
    { x_m: 0, y_m: 0.5, z_m: 1.2, turn_rad: 0, surface: 'custom' },
    // 地面落入家具占位（书桌下方、椅子底座、床体、衣柜、书架）
    { x_m: 0, y_m: -0.74, z_m: 0, turn_rad: 0 },
    { x_m: 0, y_m: -0.74, z_m: 0.66, turn_rad: 0 },
    { x_m: 1.0, y_m: -0.74, z_m: 2.5, turn_rad: 0 },
    { x_m: -1.6, y_m: -0.74, z_m: 2.5, turn_rad: 0 },
    { x_m: 1.7, y_m: -0.74, z_m: 0, turn_rad: 0 },
    // 显式 surface: 'custom' 禁止绕过桌面/地面校验或落在床沿外/枕头区
    { x_m: 0.9, y_m: 0, z_m: 0, turn_rad: 0, surface: 'custom' },
    { x_m: 0, y_m: -0.74, z_m: 0, turn_rad: 0, surface: 'custom' },
    { x_m: 0.32, y_m: -0.13, z_m: 2.3, turn_rad: 0, surface: 'custom' },
    { x_m: 1.0, y_m: -0.13, z_m: 3.3, turn_rad: 0, surface: 'custom' },
    // 非法 surface 或与高度矛盾
    { x_m: -0.5, y_m: -0.74, z_m: 1.2, turn_rad: 0, surface: 'ceiling' },
    { x_m: -0.5, y_m: -0.74, z_m: 1.2, turn_rad: 0, surface: 'desk' },
    { x_m: 0, y_m: 0, z_m: 0.1, turn_rad: 0, surface: 'floor' },
  ]
  for (const input of invalid) {
    assert.equal(controller.setSimPose(input as never), false, JSON.stringify(input))
  }
})

test('拖拽约束与后端边界容差一致，edgeDistances 按当前支撑面与家具占位计算精确距离', () => {
  // 桌面底座附近拖拽结果必须全部通过后端校验（不会因舍入撞到 0.15 + EPSILON）。
  for (const [x, z] of [[0.149, -0.25], [-0.149, -0.25], [0, -0.19], [0.15, -0.2], [0.95, 0.5]]) {
    const clamped = clampToSurface(x, z, 0, 'desk', 0, 0.05)
    assert.ok(resolveSimPose({ ...clamped, y_m: 0, turn_rad: 0, surface: 'desk' }),
      `desk clamp rejected: ${JSON.stringify(clamped)}`)
  }
  // 地面家具占位附近拖拽结果必须全部通过后端校验。
  for (const [x, z] of [[0.2, 2.0], [0, 0.66], [0, 0], [-1.5, 2.5], [1.7, 0]]) {
    const clamped = clampToSurface(x, z, -0.74, 'floor', -0.55, 1.25)
    assert.ok(resolveSimPose({ ...clamped, y_m: -0.74, turn_rad: 0, surface: 'floor' }),
      `floor clamp rejected: ${JSON.stringify(clamped)}`)
  }
  // 地面面向床体：x=-0.55, z=2.05 朝东 (+X)，前方床体 minX=0.18，距离应为 0.73m。
  const toBed = edgeDistances({ x_m: -0.55, y_m: -0.74, z_m: 2.05, turn_rad: Math.PI / 2, fallen: false })
  assert.ok(Math.abs(toBed.aheadEdge_m - 0.73) < 1e-6, `toBed=${toBed.aheadEdge_m}`)
  // 地面面向椅子：x=0, z=1.5 朝北 (-Z)，椅子 maxZ=1.02，距离应为 0.48m。
  const toChair = edgeDistances({ x_m: 0, y_m: -0.74, z_m: 1.5, turn_rad: Math.PI, fallen: false })
  assert.ok(Math.abs(toChair.aheadEdge_m - 0.48) < 1e-6, `toChair=${toChair.aheadEdge_m}`)
  assert.ok(Math.abs(toChair.nearestEdge_m - 0.18) < 1e-6, `nearest=${toChair.nearestEdge_m}`)
  // 床面安全区：x=1.0, z=2.3 朝南 (+Z)，枕头前界 maxZ=3.02，距离应为 0.72m。
  const onBed = edgeDistances({ x_m: 1.0, y_m: -0.13, z_m: 2.3, turn_rad: 0, fallen: false })
  assert.ok(Math.abs(onBed.aheadEdge_m - 0.72) < 1e-6, `onBed=${onBed.aheadEdge_m}`)
  assert.ok(Math.abs(onBed.nearestEdge_m - 0.48) < 1e-6, `onBed nearest=${onBed.nearestEdge_m}`)
  // 桌面保持原有桌沿距离，面对显示器底座正面/侧面时 aheadEdge_m 准确计入底座禁入区。
  const onDesk = edgeDistances({ x_m: 0, y_m: 0, z_m: 0.05, turn_rad: 0, fallen: false })
  assert.ok(Math.abs(onDesk.aheadEdge_m - 0.35) < 1e-6)
  assert.ok(Math.abs(onDesk.nearestEdge_m - 0.35) < 1e-6)
  const standFront = edgeDistances({ x_m: 0, y_m: 0, z_m: -0.16, turn_rad: Math.PI, fallen: false })
  assert.ok(Math.abs(standFront.aheadEdge_m - 0.02) < 1e-6, `standFront=${standFront.aheadEdge_m}`)
  const standSide = edgeDistances({ x_m: 0.20, y_m: 0, z_m: -0.25, turn_rad: -Math.PI / 2, fallen: false })
  assert.ok(Math.abs(standSide.aheadEdge_m - 0.05) < 1e-6, `standSide=${standSide.aheadEdge_m}`)
})
