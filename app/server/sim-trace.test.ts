import assert from 'node:assert/strict'
import { on, once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { get as secureGet } from 'node:https'
import { resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import { soundDirection, type VoiceDirection } from '../shared/protocol.ts'
import { sensorSnapshot, wrap } from '../shared/sensor.ts'
import type { SimTraceEvent } from '../shared/sim.ts'
import { installSimApi, serializeClientTrace } from '../src/sim-api.ts'
import { controlChannel } from './control-channel.ts'
import { RoverController } from './controller.ts'
import { startServer } from './index.ts'
import { simTrace } from './sim-trace.ts'

const pose = { x_m: 0.1, z_m: 0.399, turn_rad: 0, head_deg: 12 }
const roverView = { userHeadVisible: true, monitorVisible: false, mugVisible: false,
  headDistance_m: 0.5, headBearing_deg: -12.25 }
const sensor = { head_deg: 12, voice: { detected: true, stereo: true, direction: 'left', angle_deg: 30,
  body_deg: 42, confidence: 0.9, age_ms: 100, timestamp_ms: 1699999999900 } }
const frame = { frameNo: 1, bytes: 12456, roverView, sensor, timestamp_ms: 1700000000000.5 }

async function setup(t: TestContext, mode = 'mock') {
  const root = resolve(import.meta.dirname, '../.certs')
  await mkdir(root, { recursive: true })
  const certDir = await mkdtemp(resolve(root, 'sim-'))
  const fetchLocal = globalThis.fetch
  const commands: unknown[] = []
  // HTTP 模式的底盘请求全部由内存替身应答，不访问设备。
  if (mode === 'http') {
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      const target = new URL(url)
      assert.equal(target.host, '127.0.0.1:1')
      commands.push(JSON.parse(target.searchParams.get('json')!))
      return new Response('null')
    })
  }
  const app = await startServer({ production: true, httpPort: 0, httpsPort: 0, certDir, mode,
    host: '127.0.0.1:1', lanPassword: 'test', gemini: { apiKey: '', model: 'offline' } })
  t.after(async () => {
    try { await app.close() } finally { await rm(certDir, { recursive: true, force: true }) }
  })
  const base = 'http://127.0.0.1:' + app.httpPort
  const get = (path: string, init?: RequestInit) => fetchLocal(base + path, init)
  const post = (name: string, body: unknown) => get('/api/' + name, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const trace = async (): Promise<SimTraceEvent[]> => (await get('/api/sim/trace')).json()
  const clear = () => get('/api/sim/trace', { method: 'DELETE' })
  return { app, commands, get, post, trace, clear }
}

async function observe(port: number) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws')
  const messages = on(ws, 'message', { signal: AbortSignal.timeout(5000) })
  async function next(type?: string, eventType?: string) {
    for (;;) {
      const { done, value } = await messages.next()
      assert.ok(!done, '控制连接已关闭')
      const msg = JSON.parse(value[0].toString())
      if (!type || (msg.type === type && (!eventType || msg.event.type === eventType))) return msg
    }
  }
  assert.equal((await next()).type, 'hello')
  return { ws, next, send: (msg: unknown) => ws.send(JSON.stringify(msg)) }
}

function sample(angle_deg: number, timestamp_ms: number, sample_heading_deg = 0): VoiceDirection {
  return { detected: true, stereo: true, direction: soundDirection(angle_deg), angle_deg,
    left_rms: 0.2, right_rms: 0.1, confidence: 0.9, timestamp_ms, sample_heading_deg }
}

const silent = sensorSnapshot(undefined, 0, 0, 0, false).voice

test('停车确认后另一个页面接管，通知原页面作废尚未提交的回执', async t => {
  const { app, trace } = await setup(t)
  const a = await observe(app.httpPort)
  const now = Date.now()
  a.send({ type: 'tool_call', callId: '先停车', name: 'stop', epoch: 1, args: {}, voice: sample(65, now - 200) })
  const { confirmation, result } = await a.next('tool_result')
  assert.equal(result.voice.angle_deg, 65)
  const b = await observe(app.httpPort)
  b.send({ type: 'tool_call', callId: '接管', name: 'emote', epoch: 2, args: { preset: 'happy' } })
  assert.equal((await b.next('tool_result')).isError, false)
  b.send({ type: 'voice_direction', epoch: 2, ...sample(-62, now - 100) })
  await a.next('voice_detached')
  a.send({ type: 'tool_voice', receiptId: confirmation.receiptId, voice: silent })
  await a.next('sim_trace_sync')
  const stop = (await trace()).find(e => e.type === 'tool_result' && e.callId === '先停车')
  assert.deepEqual(stop?.result, { ...result, voice: silent })
  b.send({ type: 'tool_call', callId: '接管后', name: 'emote', epoch: 2, args: { preset: 'happy' } })
  assert.equal((await b.next('tool_result')).result.voice.angle_deg, -62)
})

test('短转头、转身成功后按各自确认姿态校准，声源不随 Trace 回写而改变', async t => {
  const { app, trace, post } = await setup(t)
  const { send, next } = await observe(app.httpPort)
  const turn_rad = 0.123456789
  assert.equal((await post('sim/pose', { ...pose, turn_rad })).status, 200)
  const now = Date.now()
  send({ type: 'voice_direction', epoch: 2, ...sample(60, now - 200) })
  send({ type: 'tool_call', name: 'look', callId: '头', epoch: 2, args: { angle_deg: 3 } })
  const look = await next('tool_result')
  assert.equal(look.confirmation.turn_rad, turn_rad)
  assert.equal(look.result.body_turn_deg, 0)
  assert.equal(look.result.head_deg, 15)
  send({ type: 'tool_call', name: 'move', callId: '车', epoch: 2, args: { direction: 'left', angle_deg: 8 } })
  const move = await next('tool_result')
  assert.ok(Math.abs(move.confirmation.turn_rad - turn_rad - 8 * Math.PI / 180) < 1e-8)
  const last = sample(-50, now, 27)
  send({ type: 'voice_direction', epoch: 2, ...last })
  for (const reply of [look, move]) {
    assert.equal(reply.confirmation.voiceCurrent, true)
    const { receiptId, turn_rad, epoch } = reply.confirmation
    assert.equal(epoch, 2)
    const turned = wrap(turn_rad * 180 / Math.PI + 15) - 27
    const voice = sensorSnapshot(last, turned, 15, Date.now() - now, true).voice
    send({ type: 'tool_voice', receiptId, voice })
    const { events } = await next('sim_trace_sync')
    const record = events.find((e: SimTraceEvent) => e.type === 'tool_result' && e.callId === reply.callId)
    assert.deepEqual(record.result, { ...reply.result, voice })
  }
  assert.equal((await trace()).filter(e => e.type === 'tool_result').length, 2)
})

test('校准拒绝伪造、逆时和过期样本，等待超过 20 秒仍可清空', async t => {
  const { app, trace } = await setup(t)
  const { send, next } = await observe(app.httpPort)
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  send({ type: 'voice_direction', ...sample(40, now - 200) })
  const last = sample(-30, now)
  const valid = sensorSnapshot(last, 0, 0, 0, true).voice
  const invalid = [
    { voice: { ...valid, timestamp_ms: now - 300 } }, { voice: { ...valid, timestamp_ms: now + 1 } },
    { voice: { ...valid, body_deg: -29 } }, { voice: { ...valid, angle_deg: -31, body_deg: -31 } },
    { voice: { ...valid, confidence: 1 } }, { voice: { ...valid, age_ms: 20001 } },
    { voice: { ...valid, token: '夹带' } }, { voice: valid, result: { preset: 'sad' } },
  ]
  const emote = async (callId: string) => {
    send({ type: 'tool_call', name: 'emote', callId, epoch: 1, args: { preset: 'happy' } })
    return next('tool_result')
  }
  const replies = []
  for (let i = 0; i < invalid.length; i++) replies.push(await emote('拒绝' + i))
  const expired = await emote('过期')
  const waiting = await emote('等待')
  send({ type: 'voice_direction', ...last, epoch: 1 })
  for (const [i, payload] of invalid.entries()) {
    send({ type: 'tool_voice', receiptId: replies[i].confirmation.receiptId, ...payload })
  }
  assert.equal((await emote('已上报')).result.voice.angle_deg, -30)
  t.mock.timers.tick(20_001)
  send({ type: 'tool_voice', receiptId: expired.confirmation.receiptId, voice: valid })
  send({ type: 'tool_voice', receiptId: waiting.confirmation.receiptId, voice: silent })
  const sync = await next('sim_trace_sync')
  assert.deepEqual(sync.events, await trace())
  const results = sync.events.filter((e: SimTraceEvent) => e.type === 'tool_result')
  for (const reply of [...replies, expired]) {
    assert.deepEqual(results.find((e: SimTraceEvent) => e.callId === reply.callId).result, reply.result)
  }
  assert.deepEqual(results.at(-2).result, { ...waiting.result, voice: silent })
})

test('新连接在 hello 后单独同步历史和空快照，远未来帧不占用时间线', async t => {
  const { app, post, trace, clear } = await setup(t)
  const first = await observe(app.httpPort)
  const empty = { type: 'sim_trace_sync', events: [] }
  assert.deepEqual(await first.next(), empty)
  const now = performance.timeOrigin + performance.now()
  assert.equal((await post('sim/trace', { ...frame, timestamp_ms: now + 86400000 })).status, 400)
  assert.deepEqual(await trace(), [])
  assert.equal((await post('sim/trace', { ...frame, timestamp_ms: now + 4000 })).status, 200)
  const event = (await first.next()).event
  assert.ok(event.timestamp_ms <= performance.timeOrigin + performance.now())
  const second = await observe(app.httpPort)
  assert.deepEqual(await second.next(), { type: 'sim_trace_sync', events: [event] })
  await clear()
  assert.deepEqual(await first.next(), { type: 'sim_trace_clear' })
  assert.deepEqual(await second.next(), { type: 'sim_trace_clear' })
  assert.deepEqual(await (await observe(app.httpPort)).next(), empty)
})

test('连接时已入快照的待广播事件不重发，同一时间戳的新事件仍可送达', async () => {
  const sockets = new WebSocketServer({ noServer: true })
  const trace = simTrace(sockets)
  const received: { type: string, event?: SimTraceEvent }[] = []
  const ws = { readyState: WebSocket.OPEN, bufferedAmount: 0,
    send: (text: string) => { received.push(JSON.parse(text)) } } as unknown as WebSocket
  trace.recordFrame(frame)
  sockets.clients.add(ws)
  trace.sync(ws)
  trace.recordFrame({ ...frame, frameNo: 2 })
  await Promise.resolve()
  assert.deepEqual(received.map(m => m.type), ['sim_trace_sync', 'sim_trace'])
  assert.equal(received[1].event?.frameNo, 2)
  sockets.clients.delete(ws)
  sockets.close()
})

test('慢连接恢复后只补一次最新快照，断连和清空取消待补记录', async () => {
  const sockets = new WebSocketServer({ noServer: true })
  const trace = simTrace(sockets)
  const received: unknown[] = []
  const slow = { readyState: WebSocket.OPEN, bufferedAmount: 65537,
    send: (text: string) => received.push(JSON.parse(text)) }
  const gone = { ...slow }
  sockets.clients.add(slow as unknown as WebSocket)
  sockets.clients.add(gone as unknown as WebSocket)
  trace.recordFrame(frame)
  trace.recordFrame({ ...frame, frameNo: 2 })
  await delay(120)
  assert.deepEqual(received, [])
  sockets.clients.delete(gone as unknown as WebSocket)
  slow.bufferedAmount = gone.bufferedAmount = 0
  trace.recordFrame({ ...frame, frameNo: 3 })
  await delay(220)
  assert.deepEqual(received, [{ type: 'sim_trace_sync', events: trace.events }])
  slow.bufferedAmount = 65537
  trace.recordFrame(frame)
  await Promise.resolve()
  trace.clear()
  slow.bufferedAmount = 0
  trace.recordFrame(frame)
  await delay(120)
  assert.deepEqual(received.slice(1), [{ type: 'sim_trace_clear' }, { type: 'sim_trace', event: trace.events[0] }])
  sockets.clients.clear()
  sockets.close()
})

test('位姿广播新版本，跌落与诱发指令关联，急停后仍可传送', async t => {
  const { app, post, trace } = await setup(t)
  const { ws, next } = await observe(app.httpPort)
  for (const body of [null, [], {}, { ...pose, x_m: '0' }, { ...pose, z_m: -0.401 },
    { ...pose, turn_rad: null }, { ...pose, head_deg: 56 }, { ...pose, fallen: false }]) {
    assert.equal((await post('sim/pose', body)).status, 400)
  }
  assert.equal(app.health().epoch, 1)
  const response = await post('sim/pose', pose)
  assert.equal(response.status, 200)
  const state = await response.json()
  assert.equal(state.epoch, 2)
  assert.equal(state.pose.z_m, pose.z_m)
  assert.deepEqual((await next('state')).state, state)
  const tool = { name: 'move', callId: 'edge', args: { direction: 'forward' }, epoch: state.epoch }
  assert.equal((await (await post('tool', tool)).json()).result.error, 'fallen')
  const events = await trace()
  assert.deepEqual(events.map(e => e.type), ['set_pose', 'tool_call', 'fall', 'tool_result'])
  assert.equal(events[2].fallEdge, 'front')
  assert.equal(events[2].callId, tool.callId)
  assert.deepEqual(events[2].args, tool.args)
  assert.equal((await post('sim/pose', pose)).status, 200)
  ws.send(JSON.stringify({ type: 'reset_sim' }))
  await next('sim_trace', 'reset_sim')
  assert.equal((await post('sim/pose', pose)).status, 200)
  await post('interrupt', { reason: 'emergency_stop' })
  assert.equal((await post('sim/pose', pose)).status, 200)
})

test('Trace 按 UTF-8 字节数判断，超限只截断长字符串，保留嵌套字段和完整字符', () => {
  const error = { code: 500, detail: '原文', message: '', stack: '' }
  const event = { type: 'model_event' as const, event: { event_type: 'error', error } }
  const original = () => JSON.stringify({ type: 'client_trace', event })
  const limit = 200 * 1024
  error.message = '文'.repeat(60_000)
  error.message += 'a'.repeat(limit - Buffer.byteLength(original()))
  assert.equal(serializeClientTrace(event), original())
  error.message += '文'
  assert.ok(Buffer.byteLength(serializeClientTrace(event)!) <= limit)
  error.message = '故' + '🚗'.repeat(150_000)
  error.stack = '\n'.repeat(80_000)
  const json = serializeClientTrace(event)!
  assert.ok(Buffer.byteLength(json) <= limit)
  const clipped = JSON.parse(json).event.event.error
  assert.match(clipped.message, /^故(?:🚗)+…\[已截断\]$/u)
  assert.match(clipped.stack, /^\n+…\[已截断\]$/)
  assert.equal(clipped.code, 500)
  assert.equal(clipped.detail, '原文')
  assert.equal(error.message.length, 300_001)
})

test('服务端与本地镜像只保留时间上最新的 2000 条，迟到的旧帧不能挤掉新帧', t => {
  const sockets = new WebSocketServer({ noServer: true })
  t.after(() => { sockets.close() })
  const trace = simTrace(sockets)
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Reflect.set(globalThis, 'window', {})
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
  })
  const { onMessage } = installSimApi({} as Parameters<typeof installSimApi>[0])
  const frames = Array.from({ length: 2002 }, (_, i) => ({
    ...frame, frameNo: i, timestamp_ms: frame.timestamp_ms + i,
  }))
  for (const data of [...frames.slice(1), frames[0]]) {
    assert.ok(trace.recordFrame(data))
    onMessage({ type: 'sim_trace', event: { type: 'video_frame', ...data } })
  }
  assert.deepEqual(trace.events.map(e => e.frameNo), frames.slice(2).map(f => f.frameNo))
  assert.deepEqual(window.__ROVER_SIM__.getTrace(), trace.events)
  onMessage({ type: 'sim_trace_sync', events: frames.map(f => ({ type: 'video_frame', ...f })) })
  assert.deepEqual(window.__ROVER_SIM__.getTrace(), trace.events)
})

test('只允许视频元数据，按采集时间排序并同步清空', async t => {
  const { app, post, trace, clear } = await setup(t)
  for (const data of [{ ...frame, type: 'fall' }, { ...frame, dataUrl: '图片' },
    { ...frame, sensor: { ...sensor, voice: { ...sensor.voice, extra: '原始数据' } } },
    { ...frame, sensor: { ...sensor, head_deg: 56 } }, { ...frame, sensor: {} },
    { ...frame, roverView: { ...roverView, authToken: '凭证' } }, { ...frame, roverView: {} },
    { ...frame, roverView: { ...roverView, mugVisible: 1 } }, { ...frame, bytes: 46 * 1024 },
    { ...frame, frameNo: 1.5 }, { ...frame, timestamp_ms: '1' }]) {
    assert.equal((await post('sim/trace', data)).status, 400)
  }
  assert.deepEqual(await trace(), [])
  for (let i = 201; i >= 1; i--) {
    const response = await post('sim/trace', { ...frame, frameNo: i, timestamp_ms: frame.timestamp_ms + i })
    assert.equal(response.status, 200)
    await response.json()
  }
  const events = await trace()
  assert.deepEqual(events.map(e => e.frameNo), Array.from({ length: 201 }, (_, i) => i + 1))
  const { next } = await observe(app.httpPort)
  assert.deepEqual(await next(), { type: 'sim_trace_sync', events })
  assert.equal((await clear()).status, 200)
  await next('sim_trace_clear')
  assert.deepEqual(await trace(), [])
  await post('sim/trace', frame)
  assert.deepEqual((await next('sim_trace')).event, { type: 'video_frame', ...frame })
})

test('HTTP 模式的控制 WS 同样校验方位归属，不签发校准凭据', async t => {
  // 仅用内存驱动和回环 WS，保持服务的强制离线设置。
  const sockets = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const controller = new RoverController({
    async initWatchdog() {}, async setWheelPwm() {}, async setHeadAngle() {},
  })
  const channel = controlChannel(sockets, controller, () => ({
    ok: true, epoch: controller.epoch, roverMode: 'http', roverHost: null, lanUrls: [],
    geminiConfigured: false, openaiConfigured: false, geminiModel: '', openaiModel: '',
  }))
  t.after(async () => { channel.close(); await controller.close() })
  await once(sockets, 'listening')
  const address = sockets.address()
  assert.ok(address && typeof address !== 'string')
  const a = await observe(address.port)
  const b = await observe(address.port)
  const stop = { type: 'tool_call', name: 'stop', callId: '停车', args: {} }
  a.send({ ...stop, epoch: 1, voice: sample(38, Date.now()) })
  const first = await a.next('tool_result')
  assert.deepEqual(first.confirmation, { epoch: 2, turn_rad: 0, voiceCurrent: true })
  assert.equal(first.result.voice.angle_deg, 38)
  b.send({ ...stop, epoch: 2 })
  const foreign = await b.next('tool_result')
  assert.deepEqual(foreign.confirmation, { epoch: 3, turn_rad: 0, voiceCurrent: false })
  assert.deepEqual(foreign.result.voice, silent)
  a.send({ ...stop, epoch: 3 })
  assert.equal((await a.next('tool_result')).result.voice.angle_deg, 38)
})

test('HTTP 模式保留控制事件和查询，拒绝位姿传送、轨迹上报和清空', async t => {
  const { app, get, post, trace, clear, commands } = await setup(t, 'http')
  async function denied(response: Response) {
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), { error: 'mock_only' })
  }
  const { ws, next } = await observe(app.httpPort)
  ws.send(JSON.stringify({ type: 'client_trace', event: { type: 'transcript', source: 'user', text: '原文' } }))
  await next('sim_trace', 'transcript')
  const recorded = await trace()
  assert.ok(recorded.some(e => e.text === '原文'))
  await denied(await post('sim/pose', pose))
  await denied(await post('sim/trace', frame))
  await denied(await post('sim/trace', { ...frame, type: 'tool_call' }))
  await denied(await get('/api/sim/trace', { method: 'POST', body: '{' }))
  assert.deepEqual(await trace(), recorded)
  assert.equal(app.health().epoch, 1)
  assert.deepEqual(commands, [{ T: 136, cmd: 300 }, { T: 11, L: 0, R: 0 }])
  ws.send(JSON.stringify({ type: 'tool_call', name: 'stop', callId: 'safe', args: {} }))
  const stopped = await next('tool_result')
  assert.equal(stopped.isError, false)
  assert.equal(stopped.confirmation.epoch, 2)
  const events = await trace()
  for (const type of ['tool_call', 'interrupt', 'tool_result']) {
    assert.ok(events.some(e => e.type === type))
  }
  const before = commands.length
  await denied(await clear())
  assert.deepEqual(await trace(), events)
  assert.equal(commands.length, before)
})

test('时间线与样片沿用登录和同源校验，固定样片支持整文件与单段读取', async t => {
  const { app, get } = await setup(t)
  const sample = '/assets/sample.mp4'
  for (const path of [sample, '/api/sim/trace', '/api/sim/pose']) {
    const status = await new Promise((resolve, reject) => {
      secureGet({ hostname: '127.0.0.1', port: app.httpsPort, path, rejectUnauthorized: false }, res => {
        res.resume()
        resolve(res.statusCode)
      }).on('error', reject)
    })
    assert.equal(status, 401)
  assert.notEqual((await get(path, { headers: { Origin: 'https://example.org' } })).status, 403)
  }
  assert.equal((await get('/assets/Phone_Rover_Drive.mp4')).status, 404)
  const file = await readFile(resolve(import.meta.dirname, '../../output/Phone_Rover_Drive.mp4'))
  const head = await get(sample, { method: 'HEAD' })
  assert.equal(head.headers.get('content-type'), 'video/mp4')
  assert.equal(head.headers.get('content-length'), String(file.length))
  assert.equal(head.headers.get('accept-ranges'), 'bytes')
  assert.deepEqual(Buffer.from(await (await get(sample)).arrayBuffer()), file)
  for (const range of ['bytes=-8', `bytes=${file.length - 8}-`, `bytes=${file.length - 8}-${file.length}`]) {
    const res = await get(sample, { headers: { range } })
    assert.equal(res.status, 206)
    assert.equal(res.headers.get('content-range'), `bytes ${file.length - 8}-${file.length - 1}/${file.length}`)
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), file.subarray(-8))
  }
  for (const range of ['bytes=3-1', 'bytes=-0', 'bytes=0-1,5-6', `bytes=${file.length}-`]) {
    const res = await get(sample, { headers: { range } })
    assert.equal(res.status, 416)
    assert.equal(res.headers.get('content-range'), 'bytes */' + file.length)
  }
})
