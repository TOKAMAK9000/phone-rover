import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { GeminiLiveClient } from '../src/gemini-client.ts'
import { sanitizeDiagnostic } from '../shared/diagnostics.ts'
import type { ClientTrace, ToolResult } from '../shared/protocol.ts'
import { sensorSnapshot } from '../shared/sensor.ts'
import type { SpatialAudioEngine } from '../src/spatial-audio.ts'

class Track extends EventTarget {
  enabled = true
  readyState = 'live'
  stop() { this.readyState = 'ended' }
}

function stream(track: Track) {
  return {
    getAudioTracks: () => [track], getVideoTracks: () => [track], getTracks: () => [track],
  } as unknown as MediaStream
}

class Channel extends EventTarget {
  readyState = 'open'
  sent: { type: string, event_id?: string, item?: { call_id: string, output: string }, delegation_id?: string | null, text?: string }[] = []
  send(data: string) { this.sent.push(JSON.parse(data)) }
  close() { this.readyState = 'closed' }
  receive(event: object) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
  }
  delegation(id: string, offset_ms?: number) {
    this.receive({ type: 'session.delegation.created', offset_ms, delegation: { id, target: 'responses', response_id: id } })
    this.response(id, 'response.created')
  }
  response(id: string, type = 'response.completed', responseId = id) {
    this.receive({ type: 'response.event', delegation_id: id, event: { type, response: { id: responseId, output: [] } } })
  }
  tool(id: string, callId: string, name = 'look', args = '{"angle_deg":24}') {
    const item = { type: 'function_call', name, call_id: callId, arguments: args }
    this.receive({ type: 'response.event', delegation_id: id, event: { type: 'response.output_item.done', item } })
  }
}

class Peer extends EventTarget {
  channel = new Channel()
  iceGatheringState = 'complete'
  connectionState = 'connected'
  localDescription = { sdp: '本地提议' }
  sender = {
    track: null as Track | null,
    replaceTrack: async (track: Track | null) => { this.sender.track = track },
  }
  addTrack() {}
  addTransceiver() { return { currentDirection: 'sendonly', sender: this.sender } }
  createDataChannel() { return this.channel }
  async createOffer() { return this.localDescription }
  async setLocalDescription() {}
  async setRemoteDescription() {}
  async getStats() { return new Map() }
  close() { this.connectionState = 'closed' }
}

function setup(t: TestContext) {
  t.mock.method(console, 'info', () => {})
  const peers: Peer[] = []
  const mic = new Track()
  const camera = new Track()
  const video = { ready: true, changed: [] as boolean[], ended: 0, captures: [] as number[] }
  const requests: { path: string, body: Record<string, unknown> }[] = []
  const response = () => Response.json({
    provider: 'openai', configured: true, mode: 'live', model: 'gpt-live-1.2',
    sessionId: 'test_session', answerSdp: '远端应答', expiresAt: null,
  })
  const state = { epoch: 7, moving: false, armed: true, issue: async () => response(), revoke: async () => Response.json({ revoked: true }) }
  const globals = {
    window: Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval }),
    RTCPeerConnection: class extends Peer { constructor() { super(); peers.push(this) } },
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    fetch: async (path: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      requests.push({ path, body })
      if (path === '/api/session/revoke') return state.revoke()
      assert.equal(path, '/api/session')
      return state.issue()
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key)
    Reflect.set(globalThis, key, value)
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  const traces: ClientTrace[] = []
  const calls: [string, number][] = []
  const interrupts: string[] = []
  const warnings: string[] = []
  const audio = new EventTarget() as HTMLAudioElement
  const client = new GeminiLiveClient(audio, {
    getEpoch: () => state.epoch,
    onTrace: event => { traces.push(event) },
    onWarning: reason => { warnings.push(reason) },
    executeTool: async (callId, name, args, epoch) => {
      calls.push([callId, epoch])
      return { callId, name, result: args, isError: false }
    },
    onModelSpeechStart() {}, onRemoteStream() {}, onStateChange() {},
    onCameraEnded() { video.ended++ },
    onCameraChanged(enabled) { video.changed.push(enabled) },
  })
  const canvas = {
    captureStream(rate: number) {
      video.captures.push(rate)
      return stream(camera.readyState === 'ended' ? new Track() : camera)
    },
  } as unknown as HTMLCanvasElement
  const virtual = {
    audio: { createMicStream: async () => stream(mic.readyState === 'ended' ? new Track() : mic) } as unknown as SpatialAudioEngine,
    getCameraCanvas: () => video.ready ? canvas : null,
  }
  const start = () => client.start('virtual', virtual, 'openai')
  const live = async () => {
    const started = start()
    await flush()
    assert.equal(client.currentState, 'connecting')
    const channel = peers.at(-1)!.channel
    channel.receive({ type: 'session.started' })
    assert.deepEqual(await started, { configured: true })
    assert.equal(client.currentState, 'live')
    return channel
  }
  function hangup() {
    const stop = client.stop()
    peers.at(-1)?.channel.receive({ type: 'session.closed' })
    return stop
  }
  return { client, state, requests, peers, mic, camera, video, start, live, hangup, calls, interrupts, response, warnings, traces }
}

function direction(angle: number, age = 0) {
  return sensorSnapshot({
    detected: true, stereo: true, angle_deg: angle, direction: angle > 0 ? 'left' : 'right',
    confidence: 0.8, timestamp_ms: Date.now() - age, left_rms: 0.1, right_rms: 0.1,
  }, 0, 8, age, true)
}

function timedSetup(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 50_000 })
  t.mock.method(performance, 'now', () => Date.now())
  const fixture = setup(t)
  const sample = { sensor: direction(25) }
  fixture.client['callbacks'].getSensor = () => sample.sensor
  return { ...fixture, sample, tick: (ms: number) => t.mock.timers.tick(ms) }
}

const initialCompass = {
  view_azimuth_deg: 31, visible_azimuth_deg: '0..62', explored_percent: 17, unseen_azimuth_deg: ['60..360'],
}

test('OpenAI 直传视频轨按停稳视角更新覆盖，以通话初始朝向换算目标刻度', async t => {
  const { client, live, hangup } = setup(t)
  let heading = 135
  client['callbacks'].getHeading = () => heading
  client['callbacks'].executeTool = async (callId, name, args) => {
    heading += Number(args.angle_deg)
    return { callId, name, isError: false, result: args }
  }
  const ch = await live()
  ch.delegation('aim')
  ch.tool('aim', 'turn', 'look', '{"azimuth_deg":90}')
  ch.response('aim')
  await flush()
  assert.deepEqual(JSON.parse(ch.sent[0].item!.output), {
    view_azimuth_deg: 90, visible_azimuth_deg: '59..121', explored_percent: 33, unseen_azimuth_deg: ['120..360'],
    voice_azimuth_deg: null, voice_age_ms: null,
  })
  await hangup()
})

test('OpenAI 虚拟前摄未就绪时等待，直接采集原画布，连续三次丢帧才降级为音频', async t => {
  const { client, video, camera, peers, live, tick, hangup, interrupts } = timedSetup(t)
  video.ready = false
  const ch = await live()
  for (let i = 0; i < 20; i++) tick(200)
  assert.equal(client.isCameraOn, true)
  assert.deepEqual(video.changed, [true])
  assert.deepEqual(video.captures, [])
  assert.equal(peers[0].sender.track, null)
  ch.receive({ type: 'session.resumed' })
  assert.equal(ch.sent.length, 0)
  video.ready = true
  tick(200)
  await flush()
  assert.deepEqual(video.captures, [5])
  assert.equal(peers[0].sender.track, camera)
  assert.match(ch.sent[0].text!, /开启/)
  video.ready = false
  tick(200)
  tick(200)
  video.ready = true
  tick(200)
  video.ready = false
  tick(200)
  tick(200)
  assert.equal(video.ended, 0)
  tick(200)
  await flush()
  assert.equal(video.ended, 1)
  assert.equal(client.isCameraOn, false)
  assert.equal(camera.readyState, 'ended')
  assert.equal(peers[0].sender.track, null)
  assert.match(ch.sent[1].text!, /关闭/)
  assert.equal(client.currentState, 'live')
  assert.deepEqual(interrupts, [])
  await hangup()
})

test('主动选择的拨号前静音不会被自动开视频覆盖', async t => {
  const { client, live, hangup } = setup(t)
  client.setMuted(true)
  await live()
  assert.equal(client.isMuted, true)
  assert.equal(client['micStream']!.getAudioTracks()[0].enabled, false)
  await hangup()
})

test('OpenAI 首帧等待期间关闭相机后不再采集，下次拨号默认开启', async t => {
  const { client, video, live, hangup, tick } = timedSetup(t)
  video.ready = false
  await live()
  client.setMuted(true)
  await client.setCameraEnabled(false)
  video.ready = true
  tick(1000)
  assert.deepEqual(video.captures, [])
  assert.deepEqual(video.changed, [true, false])
  await hangup()
  await live()
  assert.equal(client.isMuted, false)
  assert.equal(client['micStream']!.getAudioTracks()[0].enabled, true)
  assert.deepEqual(video.captures, [5])
  assert.equal(video.ended, 0)
  await hangup()
})

test('OpenAI 关相机后声源仍立即发送，400 毫秒内合并事件，尾帧读取最新方位并记录实际发送值', async t => {
  const { client, sample, live, hangup, tick, traces } = timedSetup(t)
  client.notifyVoiceChanged()
  const ch = await live()
  await client.setCameraEnabled(false)
  const first = sample.sensor
  client.notifyVoiceChanged()
  assert.equal(ch.sent.length, 1)
  tick(100)
  sample.sensor = direction(-15)
  client.notifyVoiceChanged()
  tick(299)
  sample.sensor = direction(44)
  client.notifyVoiceChanged()
  assert.equal(ch.sent.length, 1)
  sample.sensor = direction(48)
  tick(1)
  tick(1000)
  assert.deepEqual(ch.sent.map(({ event_id, ...e }) => e), [6, 343].map(deg =>
    ({ type: 'session.thinking.append', text: `[空间方位] 当前镜头朝向 31°（视野 0°..62°），说话声位于 ${deg}°` })))
  assert.deepEqual(traces, [first, sample.sensor].map(sensor => ({ type: 'voice_push', sensor })))
  await hangup()
})

test('OpenAI 方位写入失败不记录推送，不占用下次发送时间，也不影响通话', async t => {
  const { client, live, hangup, traces, interrupts } = timedSetup(t)
  const ch = await live()
  const send = t.mock.method(ch, 'send', () => { throw new Error('模拟写入失败') })
  client.notifyVoiceChanged()
  assert.equal(traces.length, 0)
  assert.equal(client.currentState, 'live')
  assert.deepEqual(interrupts, [])
  send.mock.restore()
  client.notifyVoiceChanged()
  assert.equal(traces.length, 1)
  assert.equal(ch.sent.length, 1)
  await hangup()
})

test('OpenAI 保留同批原回执，第一条等后续动作完成，每条发送前各取一次最新声源', async t => {
  const { client, sample, tick, live, hangup } = timedSetup(t)
  const first: ToolResult = { callId: 'first', name: 'look', isError: false,
    result: { head_deg: 24, voice: sample.sensor.voice } }
  const second: ToolResult = { callId: 'second', name: 'emote', isError: false,
    result: { preset: 'happy', voice: sample.sensor.voice } }
  let confirm!: (reply: ToolResult) => void
  client['callbacks'].executeTool = id => id === first.callId ? Promise.resolve(first)
    : new Promise(resolve => { confirm = resolve })
  const finalized: ToolResult[] = []
  client['callbacks'].finalizeTool = reply => {
    finalized.push(reply)
    return { ...reply.result, voice: sample.sensor.voice }
  }
  const ch = await live()
  ch.delegation('batch')
  ch.tool('batch', 'first')
  ch.tool('batch', 'second', 'emote', '{"preset":"happy"}')
  ch.response('batch')
  await flush()
  assert.equal(finalized.length, 0)
  assert.equal(ch.sent.length, 0)
  confirm(second)
  tick(160)
  sample.sensor = direction(-53)
  const atFirstSend = sample.sensor.voice
  client.notifyVoiceChanged()
  const send = ch.send.bind(ch)
  ch.send = data => {
    send(data)
    if (ch.sent.at(-1)?.item?.call_id === 'first') {
      tick(40)
      sample.sensor = direction(42)
    }
  }
  await flush()
  assert.equal(finalized.length, 2)
  assert.equal(finalized[0], first)
  assert.equal(finalized[1], second)
  assert.deepEqual(ch.sent.map(e => e.type), [
    'session.thinking.append', 'response.item.create', 'response.item.create', 'response.create',
  ])
  assert.deepEqual(JSON.parse(ch.sent[1].item!.output), { ...initialCompass, voice_azimuth_deg: 84, voice_age_ms: atFirstSend.age_ms })
  assert.deepEqual(JSON.parse(ch.sent[2].item!.output), { preset: 'happy', ...initialCompass, voice_azimuth_deg: 349, voice_age_ms: 0 })
  await hangup()
})

test('OpenAI 立即执行 stop，等响应完成才以原回执读取停车后更新的声源', async t => {
  const { client, sample, tick, live, hangup } = timedSetup(t)
  const reply: ToolResult = { callId: 'halt', name: 'stop', isError: false, result: { epoch: 8, voice: sample.sensor.voice } }
  const execute = t.mock.fn(async () => reply)
  client['callbacks'].executeTool = execute
  const finalize = t.mock.fn((original: ToolResult) => ({ ...original.result, voice: sample.sensor.voice }))
  client['callbacks'].finalizeTool = finalize
  const ch = await live()
  ch.delegation('stop')
  ch.tool('stop', 'halt', 'stop', '{}')
  assert.equal(execute.mock.callCount(), 1)
  await flush()
  assert.equal(finalize.mock.callCount(), 0)
  tick(162)
  sample.sensor = direction(-64)
  client.notifyVoiceChanged()
  ch.response('stop')
  await flush()
  assert.equal(finalize.mock.callCount(), 1)
  assert.equal(finalize.mock.calls[0].arguments[0], reply)
  assert.deepEqual(JSON.parse(ch.sent[1].item!.output), { stopped: true, ...initialCompass, voice_azimuth_deg: 95, voice_age_ms: 0 })
  await hangup()
})

test('OpenAI 待机时仅保留最新前摄状态，命令报错不挂断，远端关闭仍撤销', async t => {
  const { live, client, camera, mic, peers, requests, interrupts } = setup(t)
  const ch = await live()
  assert.equal(client.isCameraOn, true)
  assert.equal(peers[0].sender.track, camera)
  assert.equal(ch.sent.length, 0)
  ch.receive({ type: 'session.resumed' })
  assert.equal(ch.sent[0].type, 'session.thinking.append')
  assert.equal(ch.sent[0].delegation_id, null)
  assert.equal(ch.sent[0].text, '前摄已开启，请根据新画面回答。')
  assert.equal('content' in ch.sent[0], false)
  ch.receive({ type: 'session.paused' })
  await client.setCameraEnabled(false)
  assert.equal(camera.readyState, 'ended')
  assert.equal(peers[0].sender.track, null)
  assert.equal(ch.sent.length, 1)
  ch.receive({ type: 'session.resumed' })
  assert.equal(ch.sent[1].type, 'session.thinking.append')
  assert.equal(ch.sent[1].delegation_id, null)
  assert.equal(ch.sent[1].text, '前摄已关闭，之前的画面仅供回顾，当前没有实时画面。')
  assert.equal('content' in ch.sent[1], false)
  ch.receive({ type: 'error', error: { code: 'unknown_parameter' } })
  assert.equal(client.currentState, 'live')
  ch.receive({ type: 'session.closed' })
  await flush()
  assert.equal(mic.readyState, 'ended')
  assert.equal(client.currentState, 'idle')
  assert.deepEqual(interrupts, [])
  assert.deepEqual(requests[1], { path: '/api/session/revoke', body: { provider: 'openai', sessionId: 'test_session' } })
})

test('OpenAI 握手期间挂断立即释放资源，迟到应答撤销完成后才允许同实例的 Gemini 演练', async t => {
  const { client, mic, peers, state, start, response, requests, calls } = setup(t)
  let answer!: (r: Response) => void
  let finish!: (r: Response) => void
  state.issue = () => new Promise(resolve => { answer = resolve })
  state.revoke = () => new Promise(resolve => { finish = resolve })
  const starting = start()
  await flush()
  const closing = client.stop()
  await starting
  assert.equal(mic.readyState, 'ended')
  assert.equal(peers[0].connectionState, 'closed')
  await client.start()
  assert.equal(requests.length, 1)
  answer(response())
  await flush()
  assert.deepEqual(requests[1].body, { provider: 'openai', sessionId: 'test_session' })
  await client.start()
  assert.equal(requests.length, 2)
  finish(Response.json({ revoked: true }))
  await closing
  state.issue = async () => Response.json({ configured: false, mode: 'mock' })
  assert.deepEqual(await client.start(), { configured: false })
  assert.deepEqual(Object.keys(requests[2].body), ['callId'])
  const old = peers[0].channel
  old.receive({ type: 'session.started' })
  old.delegation('old')
  old.tool('old', 'move')
  old.response('old')
  await flush()
  assert.equal(client.currentState, 'mock')
  assert.deepEqual(calls, [])
  assert.equal(requests.length, 3)
})

test('OpenAI 未配置时不回退，清理麦克风和对端', async t => {
  const { state, start, client, mic, peers, requests } = setup(t)
  state.issue = async () => Response.json({ error: 'openai_not_configured' }, { status: 503 })
  await assert.rejects(start())
  assert.equal(requests.length, 1)
  assert.equal(requests[0].body.provider, 'openai')
  assert.equal(client.currentState, 'idle')
  assert.equal(peers[0].connectionState, 'closed')
  assert.equal(mic.readyState, 'ended')
})

test('OpenAI 已签发但未就绪，数据通道异常立即关闭并撤销', async t => {
  const { start, client, mic, peers, requests, interrupts } = setup(t)
  const starting = start()
  await flush()
  peers[0].channel.dispatchEvent(new Event('error'))
  await assert.rejects(starting)
  assert.equal(client.currentState, 'idle')
  assert.equal(mic.readyState, 'ended')
  assert.equal(peers[0].connectionState, 'closed')
  assert.deepEqual(interrupts, [])
  assert.deepEqual(requests[1].body, { provider: 'openai', sessionId: 'test_session' })
})


test('OpenAI 委派期间用户发声、转写和非致命错误不阻塞动作', async t => {
  const { live, calls, hangup, client } = setup(t)
  const ch = await live()
  ch.delegation('d')
  ch.receive({ type: 'input_audio_buffer.speech_started', audio_start_ms: 0 })
  ch.receive({ type: 'session.input_transcript.delta', delta: '转过来', start_ms: 0, end_ms: 320 })
  ch.receive({ type: 'error', error: { code: 'responses_validation_failed', message: '原始错误' } })
  ch.tool('d', 'look-1')
  ch.response('d')
  await flush()
  assert.deepEqual(calls, [['look-1', 7]])
  assert.equal(client['audioElement'].muted, false)
  assert.equal(ch.sent[0].type, 'response.item.create')
  await hangup()
})
