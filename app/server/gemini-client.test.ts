import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import type { InteractionWebRTCConnection } from '@google/genai'
import { WebSocketServer } from 'ws'
import type { ClientTrace, ToolResult } from '../shared/protocol.ts'
import { sensorSnapshot, type SensorSnapshot } from '../shared/sensor.ts'
import { GeminiLiveClient } from '../src/gemini-client.ts'
import { drawSensorLine, encodeCameraJpeg, HUD, JPEG_HEIGHT, JPEG_WIDTH, VIDEO_HEIGHT, VIDEO_WIDTH } from '../src/camera-jpeg.ts'
import { createHudReader } from '../src/dry-run-hud.ts'
import { LiveDiagnostics } from '../src/live-diagnostics.ts'
import type { SpatialAudioEngine } from '../src/spatial-audio.ts'
import { RoverController } from './controller.ts'
import { MockRoverDriver } from './rover-driver.ts'
import { simTrace } from './sim-trace.ts'

type Reply = { event_type: string, mode?: string, call_id?: string, name?: string, is_error?: boolean, content?: unknown[], result?: unknown }

function setup(t: TestContext, prepareCamera?: (client: GeminiLiveClient) => void) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 })
  t.mock.method(console, 'info', () => {})
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Reflect.set(globalThis, 'window', new EventTarget())
  Object.assign(window, { setTimeout, clearTimeout, setInterval, clearInterval })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
  })

  const audio = new EventTarget() as HTMLAudioElement
  audio.muted = false
  audio.srcObject = null
  audio.play = async () => {}
  const state = { epoch: 1, armed: true, moving: false, stopping: false, remote: 0, resumes: 0, blocked: false }
  const traces: ClientTrace[] = []
  const calls: { callId: string, name: string, epoch: number }[] = []
  const replies: Reply[] = []
  const reasons: string[] = []
  const client = new GeminiLiveClient(audio, {
    getEpoch: () => state.epoch,
    onTrace: event => { traces.push(event) },
    executeTool: async (callId, name, args, epoch) => {
      calls.push({ callId, name, epoch })
      return { callId, name, isError: false, result: args }
    },
    onModelSpeechStart: () => { state.resumes++ },
    onPlaybackBlocked: blocked => { state.blocked = blocked },
    onStateChange: () => {},
    onCameraEnded: () => {},
    onRemoteStream: () => {},
  })

  prepareCamera?.(client)
  // 跳过凭证和建连，换连、事件分发、计时、工具校验都由客户端处理。
  let input: Readable
  function attach() {
    const stream = new Readable({ objectMode: true, read() {} })
    input = stream
    const session = {
      receive: () => stream,
      send: async (reply: Reply) => { replies.push(reply) },
      transport: { setAudioElement() {}, close() {} },
      detach() {},
    } as unknown as InteractionWebRTCConnection
    client['session'] = session
    const receiving = client['runReceiveLoop'](session)
    if (prepareCamera) client['markLive'](new LiveDiagnostics(audio))
    else {
      client['setState']('live')
    }
    t.after(async () => {
      if (client['session'] === session) client['session'] = null
      stream.push(null)
      await receiving
    })
  }
  client['connectWebRTC'] = async () => attach()
  attach()

  async function send(...events: Record<string, unknown>[]) {
    for (const event of events) input.push(event)
    await flush()
    assert.equal(client.currentState, 'live')
  }
  const user = (id?: string) => send(userStart(id))
  async function move(id: string, expectedEpoch: number | null) {
    const before = calls.length
    const sent = replies.length
    await send({ event_type: 'function_call', call_id: id, name: 'move', arguments: { direction: 'forward' } })
    assert.equal(replies.length, sent + 1, id)
    const reply = replies[sent]
    assert.equal(reply.event_type, 'function_result')
    assert.equal(reply.call_id, id)
    assert.equal(reply.is_error, expectedEpoch === null, id)
    assert.deepEqual(calls.slice(before), expectedEpoch === null ? [] : [
      { callId: id, name: 'move', epoch: expectedEpoch },
    ], id)
    return (reply.result as { error?: string } | undefined)?.error
  }
  const tick = (ms: number) => t.mock.timers.tick(ms)
  // 首尾都采样，允许精确检查阈值前一毫秒。计时器与音量计共享同一时钟。
  function level(rms: number, ms: number) {
    client['processLocalLevel'](rms, Date.now())
    for (let left = ms; left > 0; left -= 20) {
      tick(Math.min(20, left))
      client['processLocalLevel'](rms, Date.now())
    }
  }
  return { client, audio, state, calls, replies, reasons, send, user, move, traces, tick, level }
}

function userStart(id?: string) {
  return { event_type: 'output.transcript.start', source: 'user', transcript_id: id }
}

const interrupted = { event_type: 'output.interrupted' }
const audioStart = { event_type: 'output.audio.start', stream_id: 'audio' }
const modelStart = { event_type: 'output.transcript.start', transcript_id: 'model', source: 'model' }

function transcriptTexts(traces: ClientTrace[]) {
  return traces.filter(event => event.type === 'transcript').map(({ source, text }) => ({ source, text }))
}

function mockGlobal(t: TestContext, key: string, value: unknown) {
  const old = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { configurable: true, value })
  t.after(() => {
    if (old) Object.defineProperty(globalThis, key, old)
    else Reflect.deleteProperty(globalThis, key)
  })
}

test('演练对端按像素读回竖屏两行状态条、跨零视野和无声画面，22px 字符均在 360px 内且拒绝横屏图', async t => {
  // 用固定点阵模拟字形，不把待识别的文字直接传给读取器。
  const pixels = new Uint8ClampedArray(JPEG_WIDTH * HUD.height * 4)
  const context = {
    font: '',
    fillRect() { pixels.fill(0) },
    fillText(char: string, x: number, y: number, width: number) {
      assert.equal(this.font, HUD.font)
      const rowY = y % HUD.lineHeight
      assert.ok(x >= 0 && x + width <= JPEG_WIDTH && y >= 22 && y < HUD.height && rowY >= 22 && rowY < HUD.lineHeight)
      if (char === ' ') return
      for (let bit = 0; bit < 8; bit++) {
        if (char.charCodeAt(0) & (1 << bit)) pixels[4 * ((y - 10) * JPEG_WIDTH + x + bit) + 1] = 255
      }
    },
    drawImage() {},
    getImageData(x: number, y: number, width: number, height: number) {
      const data = new Uint8ClampedArray(width * height * 4)
      for (let i = 0; i < height; i++) {
        const start = 4 * ((y + i) * JPEG_WIDTH + x)
        data.set(pixels.subarray(start, start + width * 4), i * width * 4)
      }
      return { data }
    },
  }
  let imageSize = { width: JPEG_WIDTH, height: JPEG_HEIGHT }
  mockGlobal(t, 'document', { createElement: () => ({ getContext: () => context }) })
  mockGlobal(t, 'createImageBitmap', async () => ({ ...imageSize, close() {} }))
  const read = createHudReader()
  for (const [line, view_deg, voice_deg, age_s] of [
    ['VIEW: 178° (147°..209°) | VOICE: 359° (20.0s)', 178, 359, 20],
    ['VIEW: 351° (320°..22°) | VOICE: 72° (0.4s)', 351, 72, 0.4],
    ['VIEW: 0° (329°..31°) | VOICE: 0° (0.0s)', 0, 0, 0],
    ['VIEW: 31° (0°..62°) | VOICE: NONE', 31, null, null],
  ] as const) {
    drawSensorLine(context as unknown as CanvasRenderingContext2D, line)
    assert.deepEqual(await read('AQID'), { line, view_deg, voice_deg, age_s })
  }
  imageSize = { width: 640, height: 360 }
  assert.equal(await read('AQID'), null)
})

function videoSetup(t: TestContext) {
  t.mock.method(performance, 'now', () => Date.now())
  const source = {} as HTMLCanvasElement
  const camera = { ready: true, ended: 0, reads: 0, sensor: sensorSnapshot(undefined, 0, 10, 0, false) }
  const changed: boolean[] = []
  const frames: { bytes: number, sensor: SensorSnapshot }[] = []
  const copies: HTMLCanvasElement[] = []
  const lines: string[] = []
  const inputs: unknown[] = []
  mockGlobal(t, 'document', {
    createElement() {
      let rows = new Map<number, string>()
      const context = {
        drawImage(input: unknown) { inputs.push(input); rows = new Map(); lines.push('') },
        fillRect() {},
        fillText(letter: string, x: number, y: number, maxWidth?: number) {
          assert.ok(x >= 0 && x + (maxWidth ?? HUD.cell) <= JPEG_WIDTH)
          assert.ok(y === HUD.baseline || y === HUD.baseline + HUD.lineHeight)
          rows.set(y, (rows.get(y) ?? '') + letter)
          lines[lines.length - 1] = [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, text]) => text).join(' | ')
        },
      }
      const copy = {
        getContext: () => context,
        toDataURL: () => 'data:image/jpeg;base64,AQID',
      } as unknown as HTMLCanvasElement
      copies.push(copy)
      return copy
    },
  })
  const fixture = setup(t, client => {
    client['virtual'] = {
      audio: {} as SpatialAudioEngine,
      getCameraCanvas: () => { camera.reads++; return camera.ready ? source : null },
    }
    client['callbacks'].getSensor = () => camera.sensor
    client['callbacks'].onVideoFrame = (bytes, sensor) => { frames.push({ bytes, sensor }) }
    client['callbacks'].onCameraChanged = enabled => { changed.push(enabled) }
    client['callbacks'].onCameraEnded = () => { camera.ended++ }
  })
  return { ...fixture, camera, frames, changed, copies, lines, source, inputs }
}

test('Gemini 拨号把显式选择的模型、合法音色与通话 ID 一起发给签发接口，默认或非法音色省略', async t => {
  const { client } = setup(t)
  await client.stop()
  const requests: Record<string, unknown>[] = []
  mockGlobal(t, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/session')
    assert.equal(init.method, 'POST')
    requests.push(JSON.parse(String(init.body)))
    return Response.json({ configured: false, mode: 'mock', reason: 'missing_api_key' })
  })
  for (const [model, voice, expected] of [
    ['gemini-live-1', undefined, { model: 'gemini-live-1' }],
    ['gemini-live-1', 'Nika', { model: 'gemini-live-1', voice: 'Nika' }],
    ['gemini-live-1', 'Cleo', { model: 'gemini-live-1', voice: 'Cleo' }],
    ['gemini-live-1', 'Leda', { model: 'gemini-live-1', voice: 'Leda' }],
    ['gemini-live-duplex-1', undefined, { model: 'gemini-live-duplex-1' }],
    ['gemini-live-duplex-1', 'Leda', { model: 'gemini-live-duplex-1', voice: 'Leda' }],
    ['gemini-live-1', 'Puck', { model: 'gemini-live-1' }],
  ] as const) {
    await client.start('device', undefined, 'gemini', model, voice as never)
    const sent = requests.at(-1)!
    assert.ok(sent.callId)
    assert.deepEqual(sent, { callId: sent.callId, ...expected })
    if (!('voice' in expected)) assert.equal('voice' in sent, false)
  }
  assert.equal(requests.length, 7)
})

test('Gemini 自动开启虚拟前摄，定时与声源事件合并，关开和换连不突破一秒间隔', async t => {
  const { client, camera, changed, replies, copies, inputs, source, tick, send } = videoSetup(t)
  await flush()
  assert.deepEqual(changed, [true])
  tick(0)
  assert.deepEqual(replies, [{ event_type: 'input.video.append', mime_type: 'image/jpeg', data: 'AQID' }])
  tick(350)
  client.notifyVoiceChanged()
  tick(649)
  client.notifyVoiceChanged()
  assert.equal(replies.length, 1)
  tick(1)
  assert.equal(replies.length, 2)
  tick(1000)
  assert.equal(replies.length, 3)
  assert.deepEqual(inputs, [source, source, source])
  assert.equal(copies.length, 1)
  assert.notEqual(copies[0], source)
  assert.deepEqual([copies[0].width, copies[0].height], [360, 640])
  await client.setCameraEnabled(false)
  tick(200)
  client.notifyVoiceChanged()
  await client.setCameraEnabled(true)
  tick(799)
  assert.equal(replies.length, 3)
  tick(1)
  assert.equal(replies.length, 4)
  await send({ event_type: 'interaction.requires_reconnection' })
  tick(999)
  assert.equal(replies.length, 4)
  tick(1)
  assert.equal(replies.length, 5)
  await client.setCameraEnabled(false)
  await send({ event_type: 'interaction.requires_reconnection' })
  tick(2000)
  assert.equal(client.isCameraOn, false)
  assert.deepEqual(changed, [true, false, true, false, true, false])
  assert.equal(camera.ended, 0)
  assert.deepEqual(replies.map(r => r.event_type), Array(5).fill('input.video.append'))
})

test('Gemini 用车身和云台总朝向标注发送帧，换连后保留首帧锚点', async t => {
  const { client, copies, tick, send } = videoSetup(t)
  let heading = 178
  client['callbacks'].getHeading = () => heading
  const labels: string[] = []
  function record(canvas: HTMLCanvasElement) {
    Object.assign(canvas.getContext('2d')!, {
      save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fill() {}, strokeText() {},
      setLineDash(dash: number[]) { assert.deepEqual(dash, [6, 6]) },
      measureText(text: string) { return { width: text.length * 9 } },
      fillText(text: string, x: number, y: number, maxWidth?: number) {
        if (y === HUD.baseline) {
          assert.ok(x >= 0 && x + (maxWidth ?? HUD.cell) <= JPEG_WIDTH)
          labels[0] = (labels[0] ?? '') + text
          return
        }
        if (y === HUD.baseline + HUD.lineHeight) {
          assert.ok(x >= 0 && x + (maxWidth ?? HUD.cell) <= JPEG_WIDTH)
          labels[1] = (labels[1] ?? '') + text
          return
        }
        if (y === HUD.height + 24) assert.ok(x >= text.length * 4.5 && JPEG_WIDTH - x >= text.length * 4.5)
        labels.push(text)
      },
    })
  }
  record(copies[0])
  tick(0)
  assert.deepEqual(labels, ['VIEW: 31° (0°..62°)', 'VOICE: NONE', '0°', '30°', '60°'])
  labels.length = 0
  heading = -92
  await send({ event_type: 'interaction.requires_reconnection' })
  record(copies[1])
  tick(1000)
  assert.deepEqual(labels, ['VIEW: 301° (270°..332°)', 'VOICE: NONE', '270°', '300°', '330°'])
})

test('Gemini 换连保留静音和限速，重新拨号自动开麦且可立即发送首帧', async t => {
  const { client, replies, send, tick } = videoSetup(t)
  tick(0)
  const initialCenter = client['compass']!.centerAzimuthDeg
  client.setMuted(true)
  await send({ event_type: 'interaction.requires_reconnection' })
  tick(100)
  assert.equal(client.isMuted, true)
  assert.equal(replies.length, 1)
  const virtual = client['virtual']!
  await client.stop()

  const mic = Object.assign(new EventTarget(), { enabled: false, readyState: 'live', stop() {} })
  virtual.audio.createMicStream = async () => ({
    getTracks: () => [mic], getAudioTracks: () => [mic],
  }) as unknown as MediaStream
  mockGlobal(t, 'requestAnimationFrame', () => 1)
  mockGlobal(t, 'cancelAnimationFrame', () => {})
  mockGlobal(t, 'fetch', async (url: string) => {
    if (url === '/api/session/revoke') return Response.json({ revoked: true })
    assert.equal(url, '/api/session')
    return Response.json({ configured: true, interactionId: 'local', authToken: 'local', expiresAt: null, dryRun: true })
  })
  await client.start('virtual', virtual)
  assert.equal(client.isMuted, false)
  assert.equal(mic.enabled, true)
  client['callbacks'].getHeading = () => 120
  tick(0)
  assert.equal(replies.length, 2)
  assert.equal(client['compass']!.centerAzimuthDeg, initialCenter)
  await client.stop()
})

test('Gemini 只在发送成功后记录编码时的传感器快照，旧连接回调不串入新连接', async t => {
  const { client, camera, frames, tick, lines, send } = videoSetup(t)
  const sent: (() => void)[] = []
  t.mock.method(client['session']!, 'send', () => new Promise<void>(resolve => sent.push(resolve)))
  const original = camera.sensor
  tick(0)
  assert.deepEqual(lines, ['VIEW: 31° (0°..62°) | VOICE: NONE'])
  assert.equal(frames.length, 0)
  camera.sensor = sensorSnapshot(undefined, 0, -35, 0, false)
  sent[0]()
  await flush()
  assert.deepEqual(frames, [{ bytes: 3, sensor: original }])
  tick(1000)
  await send({ event_type: 'interaction.requires_reconnection' })
  sent[1]()
  await flush()
  assert.equal(frames.length, 1)
})

test('Gemini 虚拟前摄等待首帧，就绪后容忍短暂丢帧，声源事件可提前重试', async t => {
  const { client, camera, tick, replies, reasons } = videoSetup(t)
  camera.ready = false
  tick(0)
  for (let i = 0; i < 20; i++) tick(200)
  assert.equal(client.isCameraOn, true)
  assert.equal(camera.ended, 0)
  assert.equal(replies.length, 0)
  camera.ready = true
  tick(200)
  assert.equal(replies.length, 1)
  camera.ready = false
  tick(1000)
  tick(1000)
  camera.ready = true
  tick(100)
  client.notifyVoiceChanged()
  tick(0)
  assert.equal(replies.length, 2)
  camera.ready = false
  tick(1000)
  tick(1000)
  assert.equal(client.isCameraOn, true)
  tick(1000)
  assert.equal(camera.ended, 1)
  assert.equal(client.isCameraOn, false)
  const reads = camera.reads
  tick(2000)
  assert.equal(camera.reads, reads)
  assert.equal(client.currentState, 'live')
  assert.deepEqual(reasons, [])
})

test('Gemini 纯 JPEG 演练连续编码失败仍按丢帧处理，不发图、不计覆盖', t => {
  const { client, camera, copies, tick, replies, frames } = videoSetup(t)
  client['sessionInfo'] = { dryRun: true }
  copies[0].toDataURL = () => { throw new Error('编码失败') }
  tick(0)
  tick(1000)
  assert.equal(client.isCameraOn, true)
  tick(1000)
  assert.equal(camera.ended, 1)
  assert.equal(client.isCameraOn, false)
  assert.equal(client['compass']!.snapshot().explored_percent, 0)
  assert.deepEqual(replies, [])
  assert.deepEqual(frames, [])
})

test('Gemini 请求设备前摄不阻塞音频，权限拒绝后仍能通话并使用工具', async t => {
  const requests: MediaStreamConstraints[] = []
  let deny!: (error: Error) => void
  mockGlobal(t, 'navigator', { mediaDevices: {
    getUserMedia(options: MediaStreamConstraints) {
      requests.push(options)
      return new Promise<MediaStream>((_, reject) => { deny = reject })
    },
  } })
  let ended = 0
  const changed: boolean[] = []
  const { client, audio, state, move, reasons } = setup(t, client => {
    client['callbacks'].onCameraEnded = () => { ended++ }
    client['callbacks'].onCameraChanged = enabled => { changed.push(enabled) }
  })
  assert.equal(state.resumes, 1)
  assert.equal(audio.muted, false)
  assert.equal(client.currentState, 'live')
  assert.deepEqual(requests, [{
    audio: false, video: { facingMode: { ideal: 'user' }, width: { ideal: 720 }, height: { ideal: 1280 },
      frameRate: { ideal: 1, max: 1 } },
  }])
  deny(new Error('拒绝访问前摄'))
  await flush()
  assert.equal(ended, 1)
  assert.deepEqual(changed, [])
  assert.equal(client.isCameraOn, false)
  assert.deepEqual(reasons, [])
  await move('仅音频', 1)
})

test('按 ID 汇总交错转写，临时片段可替换和撤销，停句与打断各提交一次且保留全文', async t => {
  const { send, traces } = setup(t)
  const delta = (transcript_id: string, text: string, transcription_type?: string) =>
    ({ event_type: 'output.transcript.delta', transcript_id, text, transcription_type })
  await send(userStart('u'), modelStart, delta('u', '请'), delta('model', '好'.repeat(600)),
    delta('u', '走', 'interim'), delta('u', '停', 'final'), delta('u', '车', 'interim'), delta('u', '', 'interim'))
  assert.deepEqual(transcriptTexts(traces), [])
  await send({ event_type: 'output.transcript.stop', transcript_id: 'u' }, interrupted, interrupted)
  assert.deepEqual(transcriptTexts(traces), [
    { source: 'user', text: '请停' },
    { source: 'model', text: '好'.repeat(600) },
  ])
})

test('先结束第二段再收到 idle，时间线仍按开口顺序排列，保留提交时间且不暴露配对标记', async t => {
  const { send, traces } = setup(t)
  const sockets = new WebSocketServer({ noServer: true })
  t.after(() => { sockets.close() })
  const trace = simTrace(sockets)
  const delta = (transcript_id: string, text: string) => ({ event_type: 'output.transcript.delta', transcript_id, text })
  await send({ ...modelStart, transcript_id: 'm1' }, delta('m1', '第一段'),
    { ...modelStart, transcript_id: 'm2' }, delta('m2', '第二段'),
    { event_type: 'output.transcript.stop', transcript_id: 'm2' })
  for (const event of traces.splice(0)) trace.recordClient(event)
  assert.deepEqual(trace.events.map(e => e.text), ['第二段'])
  await send({ event_type: 'interaction.status_update', status: 'idle' },
    userStart(), delta('', '第三段'), { event_type: 'output.transcript.stop' })
  for (const event of traces) trace.recordClient(event)
  assert.deepEqual(trace.events.filter(e => e.type === 'transcript').map(e => [e.transcriptId, e.text, e.startSeq]), [
    ['m1', '第一段', 1], ['m2', '第二段', 2], [undefined, '第三段', 3],
  ])
  const [first, second] = trace.events
  assert.ok(first.timestamp_ms <= second.timestamp_ms)
  assert.ok(Number(first.committed_ms) >= Number(second.committed_ms))
  assert.ok(trace.events.filter(e => e.type === 'transcript').every(e => Number(e.committed_ms) >= e.timestamp_ms))
})

test('打断模型不丢弃刚开始、尚未到达正文的用户转写', async t => {
  const { send, traces } = setup(t)
  await send(modelStart, userStart('u'), interrupted,
    { event_type: 'output.transcript.delta', transcript_id: 'u', text: '转过来' },
    { event_type: 'interaction.status_update', status: 'idle' })
  assert.deepEqual(transcriptTexts(traces), [{ source: 'user', text: '转过来' }])
})

const reconnect = { event_type: 'interaction.requires_reconnection' }
const connected = { event_type: 'interaction.connected' }
const turn = { event_type: 'function_call', name: 'look', call_id: 'turn', arguments: { angle_deg: 35 } }
const turned = { callId: turn.call_id, name: turn.name, isError: false, result: turn.arguments }
const noVoice = { voice_azimuth_deg: null, voice_age_ms: null }
const unseen = { view_azimuth_deg: 25, visible_azimuth_deg: '0..49', explored_percent: 0, unseen_azimuth_deg: ['0..360'], ...noVoice }
const receipt = { event_type: 'function_result', call_id: turn.call_id, name: turn.name, is_error: false, result: unseen }
const wakeText = '[刚醒来，镜头和麦克风已开启。]'

function holdVideoWrite(client: GeminiLiveClient) {
  const session = client['session']!
  const original = session.send.bind(session)
  let finish!: () => void
  session.send = async event => {
    await original(event)
    if (typeof event === 'object' && !Array.isArray(event) && event.event_type === 'input.video.append') {
      await new Promise<void>(resolve => { finish = resolve })
    }
  }
  return () => finish()
}

test('Gemini 实时连接等待首帧写入后只唤醒一次，重复连接通知和换连都不重发', async t => {
  const { client, send, replies, traces, tick } = videoSetup(t)
  client['sessionInfo'] = {}
  const finish = holdVideoWrite(client)
  await send(connected, { event_type: 'output.audio.start', stream_id: '' })
  assert.equal(replies.length, 0)
  tick(0)
  await flush()
  assert.deepEqual(replies.map(r => r.event_type), ['input.video.append'])
  finish()
  await flush()
  assert.deepEqual(replies.map(r => r.event_type), ['input.video.append', 'input'])
  assert.deepEqual(replies[1], {
    event_type: 'input', content: [
      { type: 'image', mime_type: 'image/jpeg', data: 'AQID' },
      { type: 'text', text: wakeText },
    ],
  })
  assert.ok(traces.some(e => e.type === 'model_event' && e.event === replies[1]))
  await send(connected, reconnect)
  await send(connected)
  tick(1000)
  await flush()
  assert.deepEqual(replies.map(r => r.event_type), ['input.video.append', 'input', 'input.video.append'])
})

test('Gemini 先发首帧再收到连接通知也能唤醒，换连不沿用旧连接的首帧', async t => {
  const { client, send, replies, tick } = videoSetup(t)
  client['sessionInfo'] = {}
  tick(0)
  await send(reconnect)
  await send(connected)
  assert.deepEqual(replies.map(r => r.event_type), ['input.video.append'])
  await send(reconnect)
  tick(1000)
  await flush()
  assert.deepEqual(replies.map(r => r.event_type), ['input.video.append', 'input.video.append'])
  await send(connected)
  assert.deepEqual(replies[2], {
    event_type: 'input', content: [
      { type: 'image', mime_type: 'image/jpeg', data: 'AQID' },
      { type: 'text', text: wakeText },
    ],
  })
})

for (const [reason, event] of [
  ['本地模拟', undefined],
  ['用户先开口', userStart('first')],
  ['模型先说话', audioStart],
  ['直接工具调用', { event_type: 'function_call', name: 'emote', call_id: 'face', arguments: { preset: 'happy' } }],
  ['分片工具调用', { event_type: 'step.start', index: 0, step: { type: 'function_call', name: 'look' } }],
] as const) test(`Gemini ${reason}时不补发开机唤醒`, async t => {
  const { client, send, tick, replies } = videoSetup(t)
  client['sessionInfo'] = { dryRun: !event }
  await send(connected)
  if (event) await send(event)
  tick(0)
  await send(connected)
  assert.ok(replies.some(r => r.event_type === 'input.video.append'))
  assert.ok(!replies.some(r => r.event_type === 'input'))
})

test('Gemini 相机启动失败时无需等待首帧，仍只唤醒一次', async t => {
  const { client, send, replies } = videoSetup(t)
  client['sessionInfo'] = {}
  await send(connected)
  client['stopCameraCapture']('error')
  await send(connected)
  assert.deepEqual(replies, [{ event_type: 'input', content: [{ type: 'text', text: wakeText }] }])
})

test('Gemini 连接前主动关闭相机也等待服务端就绪，首帧前换连不重复唤醒', async t => {
  const { client, send, replies } = videoSetup(t)
  client['sessionInfo'] = {}
  await client.setCameraEnabled(false)
  assert.equal(replies.length, 0)
  await send(connected, reconnect)
  await send(connected)
  assert.deepEqual(replies, [{ event_type: 'input', content: [{ type: 'text', text: wakeText }] }])
})

test('Gemini 动作出错或被替代不强发画面，失败回执不附带罗盘', async t => {
  const { client, send, replies, tick } = videoSetup(t)
  tick(0)
  client['callbacks'].executeTool = async (callId, name) => callId === 'failed'
    ? { callId, name, isError: true, result: { error: 'driver_failed' } }
    : { callId, name, isError: false, result: { superseded: true } }
  await send({ ...turn, call_id: 'failed' }, { ...turn, call_id: 'replaced' })
  assert.deepEqual(replies.map(r => r.event_type), ['input.video.append', 'function_result', 'function_result'])
  assert.deepEqual(replies[1].result, { error: 'driver_failed' })
  assert.deepEqual(replies[2].result, { superseded: true, view_azimuth_deg: 31, visible_azimuth_deg: '0..62',
    explored_percent: 17, unseen_azimuth_deg: ['60..360'], ...noVoice })
})

test('Gemini 纯演练转向途中跳过定时帧，停稳后先发新视角再生成并发送回执', async t => {
  const { client, camera, frames, send, tick, replies } = videoSetup(t)
  // 纯演练夹具：仅 dryRun 启用 4 秒运动节流。
  client['sessionInfo'] = { dryRun: true }
  client['callbacks'].executeTool = () => new Promise(resolve => setTimeout(() => resolve(turned), 1200))
  let sentAtFinalize = 0
  client['callbacks'].finalizeTool = reply => {
    sentAtFinalize = replies.length
    return reply.result
  }
  tick(0)
  tick(400)
  await send(turn)
  tick(600)
  assert.equal(replies.length, 1)
  tick(599)
  assert.equal(replies.length, 1)
  camera.sensor = sensorSnapshot(undefined, 0, 35, 0, false)
  tick(1)
  await flush()
  assert.equal(sentAtFinalize, 2)
  assert.deepEqual(replies.map(r => r.event_type), ['input.video.append', 'input.video.append', 'function_result'])
  assert.equal(frames[1].sensor, camera.sensor)
  assert.deepEqual(replies[2], { ...receipt, result: { view_azimuth_deg: 6, visible_azimuth_deg: '335..37',
    explored_percent: 22, unseen_azimuth_deg: ['60..340'], ...noVoice } })
})

test('Gemini 纯演练首帧后 900ms 开始转 150°，2400ms 后等新视角写入才合成回执', async t => {
  const { client, send, tick, replies, copies } = videoSetup(t)
  // 纯演练夹具：仅 dryRun 启用 4 秒运动节流。
  client['sessionInfo'] = { dryRun: true }
  let heading = 0
  client['callbacks'].getHeading = () => heading
  client['callbacks'].executeTool = (callId, name, result) => new Promise(resolve => {
    setTimeout(() => {
      heading = 150
      resolve({ callId, name, result, isError: false })
    }, 2400)
  })
  const finalize = t.mock.fn((reply: ToolResult) => reply.result)
  client['callbacks'].finalizeTool = finalize
  tick(0)
  tick(900)
  await send({ ...turn, arguments: { angle_deg: 150 } })
  const finish = holdVideoWrite(client)
  copies[0].toDataURL = () => heading === 150 ? 'data:image/jpeg;base64,BAUG' : 'data:image/jpeg;base64,BwgJ'
  tick(100)
  for (let i = 0; i < 5; i++) tick(200)
  assert.equal(replies.length, 1)
  tick(1299)
  assert.equal(replies.length, 1)
  tick(1)
  await flush()
  assert.deepEqual(replies[1], { event_type: 'input.video.append', mime_type: 'image/jpeg', data: 'BAUG' })
  assert.equal(replies.length, 2)
  assert.equal(finalize.mock.callCount(), 0)
  finish()
  await flush()
  assert.equal(finalize.mock.callCount(), 1)
  assert.deepEqual(replies.map(r => r.event_type), ['input.video.append', 'input.video.append', 'function_result'])
  assert.deepEqual(replies[2].result, {
    view_azimuth_deg: 241, visible_azimuth_deg: '210..272',
    explored_percent: 33, unseen_azimuth_deg: ['60..210', '270..360'], ...noVoice,
  })
})

test('Gemini 用通话锚点对准刻度，换连保留覆盖，按确认姿态回执，复位后重建锚点', async t => {
  const { client, send, tick, replies } = videoSetup(t)
  let heading = 60
  const args: unknown[] = []
  client['callbacks'].getHeading = reply => reply ? 1 : heading
  client['callbacks'].executeTool = async (callId, name, result) => {
    args.push(result)
    heading += Number(result.angle_deg)
    return { callId, name, result, isError: false }
  }
  tick(0)
  await send(reconnect)
  await send({ ...turn, arguments: { azimuth_deg: 90 } })
  assert.deepEqual(args, [{ angle_deg: -59 }])
  const lookState = {
    view_azimuth_deg: 90, visible_azimuth_deg: '59..121',
    explored_percent: 33, unseen_azimuth_deg: ['120..360'], ...noVoice,
  }
  assert.equal(replies[1].event_type, 'input.video.append')
  assert.deepEqual(replies[2].result, lookState)
  heading = -100
  await send({ event_type: 'function_call', call_id: 'face', name: 'emote', arguments: { preset: 'curious' } })
  assert.deepEqual(replies[3].result, { ...lookState, preset: 'curious' })
  await send({ event_type: 'function_call', call_id: 'halt', name: 'stop', arguments: {} })
  assert.deepEqual(replies[4].result, { ...lookState, stopped: true })
  client.resetCompass()
  assert.deepEqual(client['compass']!.snapshot(heading).unseen_azimuth_deg, ['0..360'])
  tick(1000)
  assert.equal(client['compass']!.snapshot().center_azimuth_deg, 31)
  assert.equal(client['compass']!.snapshot().explored_percent, 17)
})

test('Gemini 从 HUD 读取 72°，换连后从 351° 对准声源，模型回执只包含绝对坐标', async t => {
  const { client, camera, send, tick, replies, lines } = videoSetup(t)
  let heading = 30
  const voice = { detected: true, stereo: true, angle_deg: -41, direction: 'right' as const, sample_heading_deg: 30,
    timestamp_ms: Date.now(), confidence: 1, left_rms: 0.2, right_rms: 0.3 }
  client['callbacks'].getHeading = () => heading
  client.resetCompass()
  client.observeVoice(voice)
  camera.sensor = sensorSnapshot(voice, 0, 0, 0, true)
  tick(0)
  assert.equal(lines[0], 'VIEW: 31° (0°..62°) | VOICE: 72° (0.0s)')
  heading = 70
  camera.sensor = sensorSnapshot(voice, 40, 0, 1000, true)
  await send(reconnect)
  tick(1000)
  assert.equal(lines[1], 'VIEW: 351° (320°..22°) | VOICE: 72° (1.0s)')
  const target = Number(/VOICE: (\d+)°/.exec(lines[1])![1])
  const actions: unknown[] = []
  client['callbacks'].executeTool = async (callId, name, args) => {
    actions.push(args)
    heading += Number(args.angle_deg)
    camera.sensor = sensorSnapshot(voice, heading - 30, 0, 1000, true)
    return { callId, name, isError: false, result: { ...camera.sensor, angle_deg: args.angle_deg,
      body_turn_deg: args.angle_deg, direction: 'right' } }
  }
  await send({ ...turn, arguments: { azimuth_deg: target } })
  assert.deepEqual(actions, [{ angle_deg: -81 }])
  assert.equal(lines[2], 'VIEW: 72° (41°..103°) | VOICE: 72° (1.0s)')
  assert.equal(replies[2].event_type, 'input.video.append')
  assert.deepEqual(replies[3].result, {
    view_azimuth_deg: 72, visible_azimuth_deg: '41..103',
    explored_percent: 39, unseen_azimuth_deg: ['100..320'], voice_azimuth_deg: 72, voice_age_ms: 1000,
  })
})

test('Gemini 纯演练连续动作满四秒保底发帧但不计入覆盖，300ms 后停稳强制补帧并重排定时器', async t => {
  const { client, send, tick, replies, camera } = videoSetup(t)
  // 纯演练夹具：仅 dryRun 启用 4 秒运动节流。
  client['sessionInfo'] = { dryRun: true }
  client['callbacks'].executeTool = (callId, name, result) => new Promise(resolve => {
    setTimeout(() => resolve({ callId, name, result, isError: false }), 4300)
  })
  tick(0)
  await send({ event_type: 'function_call', call_id: 'long', name: 'move', arguments: { direction: 'forward' } })
  camera.sensor = sensorSnapshot(undefined, 0, -90, 0, false)
  tick(1000)
  for (let i = 0; i < 14; i++) tick(200)
  tick(199)
  assert.equal(replies.length, 1)
  tick(1)
  assert.equal(replies[1].event_type, 'input.video.append')
  assert.equal(client['compass']!.snapshot().explored_percent, 17)
  tick(300)
  await flush()
  assert.equal(replies[2].event_type, 'input.video.append')
  assert.equal(replies[3].event_type, 'function_result')
  assert.ok(!Array.isArray(replies[3].result))
  assert.equal(client['compass']!.snapshot().explored_percent, 33)
  tick(999)
  assert.equal(replies.length, 4)
  tick(1)
  assert.equal(replies[4].event_type, 'input.video.append')
})

test('Gemini 非 dryRun JPEG 回退路径运动中按 1s 周期持续发帧且不计覆盖，停稳立即补帧并更新覆盖', async t => {
  const { client, send, tick, replies, camera } = videoSetup(t)
  client['sessionInfo'] = { dryRun: false, model: 'gemini-live-1' }
  client['callbacks'].executeTool = (callId, name, result) => new Promise(resolve => {
    setTimeout(() => resolve({ callId, name, result, isError: false }), 2300)
  })
  tick(0)
  assert.equal(replies.length, 1)
  assert.equal(client['compass']!.snapshot().explored_percent, 17)
  await send({ event_type: 'function_call', call_id: 'live-jpeg-move', name: 'move', arguments: { direction: 'forward' } })
  camera.sensor = sensorSnapshot(undefined, 0, -90, 0, false)
  tick(1000)
  assert.equal(replies.length, 2)
  assert.equal(replies[1].event_type, 'input.video.append')
  assert.equal(client['compass']!.snapshot().explored_percent, 17)
  tick(1000)
  assert.equal(replies.length, 3)
  assert.equal(replies[2].event_type, 'input.video.append')
  assert.equal(client['compass']!.snapshot().explored_percent, 17)
  tick(300)
  await flush()
  assert.equal(replies[3].event_type, 'input.video.append')
  assert.equal(replies[4].event_type, 'function_result')
  assert.equal(client['compass']!.snapshot().explored_percent, 33)
})

test('Gemini 移动回执向模型透传 distance_cm、moved_cm 与绝对方位', async t => {
  const { client, send, tick, replies } = videoSetup(t)
  client['callbacks'].executeTool = async (callId, name, args) => ({
    callId, name, isError: false,
    result: { direction: args.direction, distance_cm: 25, moved_cm: 25, duration_ms: 2500, head_deg: 0 },
  })
  tick(0)
  await send({ event_type: 'function_call', call_id: 'step-cm', name: 'move', arguments: { direction: 'forward', distance_cm: 25 } })
  assert.deepEqual(replies.slice(-2).map(r => r.event_type), ['input.video.append', 'function_result'])
  assert.deepEqual(replies.at(-1), {
    event_type: 'function_result', call_id: 'step-cm', name: 'move', is_error: false,
    result: {
      direction: 'forward', distance_cm: 25, moved_cm: 25,
      view_azimuth_deg: 31, visible_azimuth_deg: '0..62', explored_percent: 17, unseen_azimuth_deg: ['60..360'], ...noVoice,
    },
  })
})

test('Gemini 开场唤醒首帧图写入 Trace 与诊断时非破坏性摘要，回执恒为纯平面对象且重发只补发轻量回执', async t => {
  const { client, audio, send, tick, replies, traces, copies } = videoSetup(t)
  client['sessionInfo'] = {}
  const diagBodies: Record<string, unknown>[] = []
  Object.assign(window, { location: { origin: 'http://localhost' } })
  mockGlobal(t, 'fetch', async (url: string, init?: RequestInit) => {
    assert.equal(url, '/api/diag')
    diagBodies.push(JSON.parse(String(init?.body)))
    return new Response(null, { status: 200 })
  })
  client['diagnostics'] = new LiveDiagnostics(audio)
  const largeBase64 = 'A'.repeat(5000)
  copies[0].toDataURL = () => `data:image/jpeg;base64,${largeBase64}`
  await send(connected)
  tick(0)
  await flush()
  const sentWake = replies[1]
  assert.deepEqual(sentWake, {
    event_type: 'input',
    content: [
      { type: 'image', mime_type: 'image/jpeg', data: largeBase64 },
      { type: 'text', text: wakeText },
    ],
  })
  const wakeTrace = traces.find(e => e.type === 'model_event' && e.event.event_type === 'input')
  assert.ok(wakeTrace && wakeTrace.type === 'model_event')
  assert.deepEqual(wakeTrace.event.content, [
    { type: 'image', mime_type: 'image/jpeg', data: { base64Length: 5000 } },
    { type: 'text', text: wakeText },
  ])
  const wakeDiag = diagBodies.find(body => body.event === 'client_event' && body.eventType === 'input')
  assert.ok(wakeDiag)
  assert.deepEqual(wakeDiag.raw, {
    event_type: 'input',
    content: [
      { type: 'image', mime_type: 'image/jpeg', data: { base64Length: 5000 } },
      { type: 'text', text: wakeText },
    ],
  })
  // 原始唤醒事件未被摘要逻辑破坏。
  assert.equal((sentWake.content?.[0] as { data?: unknown })?.data, largeBase64)

  const beforeTurn = replies.length
  await send(turn)
  await flush()
  const expectedState = {
    view_azimuth_deg: 31, visible_azimuth_deg: '0..62', explored_percent: 17, unseen_azimuth_deg: ['60..360'], ...noVoice,
  }
  const turnReplies = replies.slice(beforeTurn)
  assert.deepEqual(turnReplies.map(r => r.event_type), ['input.video.append', 'function_result'])
  const [sentVideo, sentResult] = turnReplies
  assert.equal(sentVideo.event_type, 'input.video.append')
  assert.deepEqual(sentResult, {
    event_type: 'function_result', call_id: turn.call_id, name: turn.name, is_error: false,
    result: expectedState,
  })
  assert.ok(!Array.isArray(sentResult.result))
  assert.doesNotMatch(JSON.stringify(sentResult.result), /image|base64|AAAA/)
  assert.equal(replies.filter(r => r.event_type === 'input' && r.mode === 'silent').length, 0)
  const resultTrace = traces.findLast(e => e.type === 'model_event' && e.event.event_type === 'function_result')
  assert.ok(resultTrace && resultTrace.type === 'model_event')
  assert.deepEqual(resultTrace.event.result, expectedState)
  const beforeResend = replies.length
  await send(turn)
  assert.equal(replies.length, beforeResend + 1)
  assert.deepEqual(replies.at(-1), sentResult)
})

test('Gemini 原生 WebRTC 视频轨在 look 换连空档与换连后停稳均立即补发纯平面回执且去重', async t => {
  const { client, send, tick, replies } = videoSetup(t)
  const makeTrack = () => {
    const track = Object.assign(new EventTarget(), {
      kind: 'video', enabled: true, readyState: 'live' as MediaStreamTrackState,
      requestFrames: 0, stops: 0,
      requestFrame() { this.requestFrames++ },
      stop() { this.stops++; this.readyState = 'ended' },
    })
    return track
  }
  const attachRtcTrack = () => {
    const track = makeTrack()
    client['rtcVideoTrack'] = track as unknown as MediaStreamTrack
    client['rtcVideoStream'] = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream
    return track
  }
  const expectedState = {
    view_azimuth_deg: 31, visible_azimuth_deg: '0..62', explored_percent: 17, unseen_azimuth_deg: ['60..360'], ...noVoice,
  }
  let resolveLook!: (reply: ToolResult) => void
  const execute = t.mock.method(client['callbacks'], 'executeTool', () => new Promise<ToolResult>(resolve => { resolveLook = resolve }))

  // 场景一：look 在 reconnect() 建连空档期（session 为 null）完成，登记并在新连接建立后自动补发，重复请求只返回缓存。
  const track1 = attachRtcTrack()
  tick(0)
  assert.equal(track1.requestFrames, 1)
  assert.equal(replies.length, 0)
  const oldSession1 = client['session']!
  await send({ ...turn, call_id: 'look-rtc-reconnect-gap' })
  assert.equal(replies.length, 0)
  const baseConnect = client['connectWebRTC']
  let track2!: ReturnType<typeof makeTrack>
  client['connectWebRTC'] = async () => {
    resolveLook({ callId: 'look-rtc-reconnect-gap', name: 'look', isError: false, result: turn.arguments })
    for (let i = 0; i < 4; i++) await Promise.resolve()
    assert.equal(client['session'], null)
    assert.equal(replies.length, 0)
    assert.equal(client['pendingResults'].size, 1)
    await baseConnect()
    track2 = attachRtcTrack()
  }
  await send(reconnect)
  client['connectWebRTC'] = async () => {
    await baseConnect()
    track2 = attachRtcTrack()
  }
  assert.equal(track1.stops, 1)
  assert.notEqual(client['session'], oldSession1)
  assert.deepEqual(replies.map(r => r.event_type), ['function_result'])
  const resent1 = replies.at(-1)!
  assert.deepEqual(resent1, {
    event_type: 'function_result', call_id: 'look-rtc-reconnect-gap', name: 'look', is_error: false, result: expectedState,
  })
  assert.ok(!Array.isArray(resent1.result))
  assert.doesNotMatch(JSON.stringify(resent1.result), /image|base64|AQID/)
  assert.equal(client['pendingResults'].size, 0)
  await send({ ...turn, call_id: 'look-rtc-reconnect-gap' })
  assert.equal(execute.mock.callCount(), 1)
  assert.deepEqual(replies.at(-1), resent1)

  // 场景二：look 跨 reconnect() 在新连接上停稳，立即向新轨请求帧并零等待发送纯平面回执。
  const oldSession2 = client['session']!
  const before2 = replies.length
  await send({ ...turn, call_id: 'look-rtc-reconnect-switched' })
  assert.equal(replies.length, before2)
  await send(reconnect)
  assert.notEqual(client['session'], oldSession2)
  assert.equal(replies.length, before2)
  const reqBeforeSettle = track2.requestFrames
  resolveLook({ callId: 'look-rtc-reconnect-switched', name: 'look', isError: false, result: turn.arguments })
  await flush()
  assert.equal(client.currentState, 'live')
  assert.equal(track2.requestFrames, reqBeforeSettle + 1)
  assert.deepEqual(replies.slice(before2).map(r => r.event_type), ['function_result'])
  const resent2 = replies.at(-1)!
  assert.deepEqual(resent2, {
    event_type: 'function_result', call_id: 'look-rtc-reconnect-switched', name: 'look', is_error: false, result: expectedState,
  })
  assert.ok(!Array.isArray(resent2.result))
  assert.doesNotMatch(JSON.stringify(resent2.result), /image|base64|AQID/)
  assert.equal(client['pendingResults'].size, 0)
})

test('Gemini 在换连空档完成的动作自动补发，后续换连只在重发请求时返回缓存', async t => {
  const { client, send, replies } = setup(t)
  let confirm!: (reply: ToolResult) => void
  const execute = t.mock.method(client['callbacks'], 'executeTool', () => new Promise<ToolResult>(done => { confirm = done }))
  await send(turn)
  const connect = client['connectWebRTC']
  client['connectWebRTC'] = async () => {
    confirm(turned)
    await Promise.resolve()
    assert.deepEqual(replies, [])
    await connect()
  }
  await send(reconnect)
  client['connectWebRTC'] = connect
  assert.deepEqual(replies, [receipt])
  await send(reconnect)
  assert.deepEqual(replies, [receipt])
  await send(turn)
  assert.deepEqual(replies, [receipt, receipt])
  assert.equal(execute.mock.callCount(), 1)
})

test('Gemini 换连后重复请求在途动作，只执行一次并把结果发给新连接', async t => {
  const { client, send, replies } = setup(t)
  let confirm!: (reply: ToolResult) => void
  const execute = t.mock.method(client['callbacks'], 'executeTool', () => new Promise<ToolResult>(done => { confirm = done }))
  const old = t.mock.method(client['session']!, 'send')
  await send(turn, reconnect)
  await send(turn)
  confirm(turned)
  await flush()
  assert.equal(execute.mock.callCount(), 1)
  assert.equal(old.mock.callCount(), 0)
  assert.deepEqual(replies, [receipt])
})

test('Gemini 旧连接迟报发送失败，不丢回执也不关闭新连接', async t => {
  const { client, send, replies, calls } = setup(t)
  let fail!: (error: Error) => void
  t.mock.method(client['session']!, 'send', () => new Promise<void>((_, reject) => { fail = reject }))
  await send(turn)
  await send(reconnect)
  fail(new Error('旧通道已关闭'))
  await flush()
  await send(reconnect)
  assert.deepEqual(replies, [receipt])
  assert.equal(calls.length, 1)
})

test('Gemini 发送成功回执前以原对象读取控制端应答后更新的声源', async t => {
  const { client, replies, send, tick } = setup(t)
  let voice = { detected: true, stereo: true, angle_deg: 71, timestamp_ms: Date.now(), age_ms: 0 }
  const reply: ToolResult = { callId: 's', name: 'stop', isError: false, result: { epoch: 2, voice } }
  let confirm!: (reply: ToolResult) => void
  client['callbacks'].executeTool = () => new Promise(resolve => { confirm = resolve })
  const finalized: ToolResult[] = []
  let sentAfterCallback = 0
  client['callbacks'].finalizeTool = original => {
    finalized.push(original)
    queueMicrotask(() => { sentAfterCallback = replies.length })
    return { ...original.result, voice }
  }
  await send({ event_type: 'function_call', name: 'stop', call_id: 's' })
  assert.equal(finalized.length, 0)
  confirm(reply)
  tick(115)
  voice = { ...voice, angle_deg: -68, timestamp_ms: Date.now() }
  await flush()
  assert.equal(finalized.length, 1)
  assert.equal(finalized[0], reply)
  assert.equal(sentAfterCallback, 1)
  assert.deepEqual(replies[0].result, { ...unseen, stopped: true, voice_azimuth_deg: 93, voice_age_ms: 0 })
})

function deviceSetup(t: TestContext) {
  const { client } = setup(t)
  let next!: FrameRequestCallback
  let channelReads = 0
  let time = 0
  class Context {
    state = 'running'
    sampleRate = 48000
    get currentTime() { return time }
    createMediaStreamSource() { return { connect() {} } }
    createChannelSplitter() { return { connect() {} } }
    createAnalyser() {
      return {
        fftSize: 0,
        getFloatTimeDomainData(buffer: Float32Array) {
          if (buffer.length !== 2048) return
          channelReads++
          for (let i = 0; i < buffer.length; i++) buffer[i] = 0.1 * Math.sin(i * 0.05)
        },
      }
    }
    async close() { this.state = 'closed' }
  }
  const globals = {
    AudioContext: Context,
    requestAnimationFrame: (callback: FrameRequestCallback) => { next = callback; return 1 },
    cancelAnimationFrame: () => {},
  }
  Object.assign(window, globals)
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key)
    Reflect.set(globalThis, key, value)
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  const settings = { channelCount: 2 }
  function start(channelCount?: number) {
    settings.channelCount = channelCount ?? 0
    const track = channelCount ? { getSettings: () => settings } : {}
    const stream = { getAudioTracks: () => [track] } as unknown as MediaStream
    client['micStream'] = stream
    client['startLevelMonitor'](stream)
  }
  function frame(ms: number) {
    time = ms / 1000
    next(ms)
    return channelReads
  }
  return { client, start, settings, frame }
}

test('设备麦克风只采样双声道，复位后丢弃旧窗口，停止监视时清空', t => {
  const { client, start, frame } = deviceSetup(t)
  for (const channelCount of [undefined, 1, 2]) {
    start(channelCount)
    frame(0)
    assert.equal(frame(16), channelCount === 2 ? 4 : 0)
    assert.equal(client.deviceVoiceDirection?.stereo, channelCount === 2 ? true : undefined)
    if (channelCount === 2) {
      assert.equal(client.deviceVoiceDirection?.detected, true)
      client.resetDeviceDirection()
      assert.equal(frame(56), 4)
      assert.equal(client.deviceVoiceDirection?.detected, false)
      assert.equal(frame(66), 6)
      assert.equal(client.deviceVoiceDirection?.detected, true)
    }
    client['stopLevelMonitor']()
    assert.equal(client.deviceVoiceDirection, undefined)
  }
})

test('设备静音时停止采样，解除静音后必须等整个采样窗口换新', t => {
  const { client, start, frame } = deviceSetup(t)
  start(2)
  assert.equal(frame(0), 2)
  assert.equal(client.deviceVoiceDirection?.detected, true)
  client.setMuted(true)
  const muted = client.deviceVoiceDirection
  assert.equal(muted, undefined)
  assert.equal(frame(500), 2)
  client.setMuted(false)
  assert.equal(client.deviceVoiceDirection?.detected, false)
  assert.equal(frame(542), 2)
  assert.equal(frame(543), 4)
  assert.equal(client.deviceVoiceDirection?.detected, true)
  client['stopLevelMonitor']()
})

test('设备转为单声道时读写都丢弃旧方位，恢复双声道也不复用旧缓冲', t => {
  const { client, start, settings, frame } = deviceSetup(t)
  const lost = t.mock.fn()
  client['callbacks'].onDeviceVoiceLost = lost
  start(2)
  assert.equal(frame(0), 2)
  assert.equal(client.deviceVoiceDirection?.detected, true)
  settings.channelCount = 1
  const mono = client.deviceVoiceDirection
  assert.equal(mono, undefined)
  assert.equal(lost.mock.callCount(), 1)
  settings.channelCount = 2
  assert.equal(frame(100), 2)
  assert.equal(client.deviceVoiceDirection?.detected, false)
  assert.equal(frame(143), 4)
  assert.equal(client.deviceVoiceDirection?.detected, true)
  settings.channelCount = 1
  assert.equal(frame(200), 4)
  assert.equal(lost.mock.callCount(), 2)
  settings.channelCount = 2
  assert.equal(client.deviceVoiceDirection?.detected, false)
  assert.equal(frame(242), 4)
  assert.equal(frame(243), 6)
  client['stopLevelMonitor']()
})

test('远端音轨播放被拒后允许点击重试，成功后再次点击不重复播放', async t => {
  const { client, audio, state } = setup(t)
  Object.assign(audio, { srcObject: { getAudioTracks: () => [{}] }, paused: true })
  let attempts = 0
  audio.play = async () => {
    if (++attempts === 1) throw new Error('模拟自动播放受限')
    Reflect.set(audio, 'paused', false)
  }
  client.preparePlayback()
  await flush()
  assert.equal(state.blocked, true)
  window.dispatchEvent(new Event('click'))
  await flush()
  assert.equal(attempts, 2)
  assert.equal(state.blocked, false)
  window.dispatchEvent(new Event('click'))
  await flush()
  assert.equal(attempts, 2)
})


test('无 index 的分片调用与 index 0 独立组装，回显不重复执行', async t => {
  const { send, calls, replies } = setup(t)
  await send(
    { event_type: 'step.start', step: { type: 'function_call', id: 'aim', name: 'look' } },
    { event_type: 'step.delta', delta: { type: 'arguments_delta', arguments: '{"angle_' } },
    { event_type: 'step.start', index: 0, step: { type: 'function_call', id: 'face', name: 'emote' } },
    { event_type: 'step.delta', index: 0, delta: { arguments: { preset: 'happy' } } },
    { event_type: 'step.delta', delta: { type: 'arguments_delta', arguments: 'deg":-50}' } },
  )
  assert.equal(calls.length, 0)
  await send({ event_type: 'step.stop' }, { event_type: 'step.stop', index: 0 },
    { event_type: 'function_call', call_id: 'aim', name: 'look', arguments: { angle_deg: -50 } })
  assert.deepEqual(calls.map(c => c.callId), ['aim', 'face'])
  assert.deepEqual(replies, [
    { event_type: 'function_result', call_id: 'aim', name: 'look', is_error: false, result: unseen },
    { event_type: 'function_result', call_id: 'face', name: 'emote', is_error: false, result: { preset: 'happy', ...unseen } },
  ])
})

test('交错步骤、分片参数、对象合并、顶层回显和空 ID', async t => {
  const { send, replies, calls, traces, level, audio } = setup(t)
  const begin = { event_type: 'step.start', index: 1, step: { type: 'function_call', id: 'a', name: 'look', arguments: {} } }
  const delta = (args: unknown) => ({ event_type: 'step.delta', index: 1, delta: { type: 'arguments_delta', arguments: args } })
  const end = { event_type: 'step.stop', index: 1, step_usage: { output_tokens: 123 } }
  await send(begin, delta('{"ang'), { event_type: 'step.start', index: 3, step: { type: 'thought' } },
    { event_type: 'step.stop', index: 3 }, userStart('hi'), interrupted, delta('le_deg":-50}'))
  level(0.8, 500)
  assert.equal(audio.muted, false)
  assert.equal(calls.length, 0)
  await send(end, { event_type: 'function_call', call_id: 'a', name: 'look', arguments: { angle_deg: -50 } })
  assert.deepEqual(replies, [{ event_type: 'function_result', call_id: 'a', name: 'look', is_error: false, result: unseen }])
  await send({ event_type: 'step.delta', index: 1, delta: { type: 'function_call', call_id: 'b', name: 'move',
    arguments: { direction: 'left' } } }, delta({ angle_deg: '23' }), end)
  assert.deepEqual(replies[1].result, unseen)
  await send({ event_type: 'function_call', id: 'c', name: 'emote', args: { preset: 'happy' } },
    ...Array(2).fill({ event_type: 'function_call', name: 'stop', call_id: '' }))
  assert.equal(new Set(replies.map(e => e.call_id)).size, 5)
  assert.equal(replies[2].call_id, 'c')
  assert.ok(traces.some(e => e.type === 'model_event' && e.event.event_type === 'function_result'))
})

function rtcConnectSetup(t: TestContext, sessionOverrides?: Record<string, unknown>) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 })
  t.mock.method(performance, 'now', () => Date.now())
  t.mock.method(console, 'info', () => {})
  t.mock.method(console, 'warn', () => {})
  mockGlobal(t, 'window', Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval }))
  mockGlobal(t, 'requestAnimationFrame', () => 1)
  mockGlobal(t, 'cancelAnimationFrame', () => {})

  type MockVideoTrack = EventTarget & {
    kind: 'video'
    enabled: boolean
    muted: boolean
    contentHint: string
    readyState: MediaStreamTrackState
    requestFrames: number
    stops: number
    requestFrame: () => void
    stop: () => void
  }
  type MockCanvas = HTMLCanvasElement & {
    drawImages: number
    drawArgs: unknown[][]
    imageDataCalls: [number, number, number, number][]
    toDataUrls: number
    rotates: number
    fillRects: { fillStyle: string, x: number, y: number, w: number, h: number }[]
    lines: string[]
    captureFps: number[]
    tracks: MockVideoTrack[]
  }
  const canvases: MockCanvas[] = []
  const sourceCanvas = { width: VIDEO_WIDTH, height: VIDEO_HEIGHT } as HTMLCanvasElement
  const deviceVideoSize = { videoWidth: VIDEO_WIDTH, videoHeight: VIDEO_HEIGHT }
  mockGlobal(t, 'document', {
    createElement(tag: string) {
      if (tag === 'video') {
        return {
          muted: false, playsInline: false, srcObject: null, readyState: 4,
          get videoWidth() { return deviceVideoSize.videoWidth },
          get videoHeight() { return deviceVideoSize.videoHeight },
          play: async () => {},
        }
      }
      const fillRects: { fillStyle: string, x: number, y: number, w: number, h: number }[] = []
      const drawArgs: unknown[][] = []
      const imageDataCalls: [number, number, number, number][] = []
      const lines: string[] = []
      const captureFps: number[] = []
      const tracks: MockVideoTrack[] = []
      let drawImages = 0
      let toDataUrls = 0
      let rotates = 0
      let rows = new Map<number, string>()
      const canvas = {
        width: 0,
        height: 0,
        get drawImages() { return drawImages },
        drawArgs,
        imageDataCalls,
        get toDataUrls() { return toDataUrls },
        get rotates() { return rotates },
        fillRects,
        lines,
        captureFps,
        tracks,
        getContext: () => context,
        toDataURL: () => { toDataUrls++; return 'data:image/jpeg;base64,AQID' },
        captureStream(fps: number) {
          captureFps.push(fps)
          const track: MockVideoTrack = Object.assign(new EventTarget(), {
            kind: 'video' as const,
            enabled: true,
            muted: false,
            contentHint: '',
            readyState: 'live' as MediaStreamTrackState,
            requestFrames: 0,
            stops: 0,
            requestFrame() { this.requestFrames++ },
            stop() { this.stops++; this.readyState = 'ended' },
          })
          tracks.push(track)
          return {
            getTracks: () => [track],
            getVideoTracks: () => [track],
            getAudioTracks: () => [],
          } as unknown as MediaStream
        },
      } as unknown as MockCanvas
      const context = {
        fillStyle: '',
        font: '',
        textAlign: '',
        rotate() { rotates++ },
        drawImage(...args: unknown[]) { drawImages++; drawArgs.push(args); rows = new Map(); lines.push('') },
        getImageData(x: number, y: number, w: number, h: number) {
          imageDataCalls.push([x, y, w, h])
          return { data: new Uint8ClampedArray(w * h * 4) }
        },
        fillRect(x: number, y: number, w: number, h: number) {
          fillRects.push({ fillStyle: context.fillStyle, x, y, w, h })
        },
        fillText(letter: string, x: number, y: number, maxWidth?: number) {
          if (!lines.length) return
          const scale = canvas.width / JPEG_WIDTH
          assert.ok(x >= 0 && x + (maxWidth ?? Math.round(HUD.cell * scale)) <= canvas.width)
          assert.ok(y === Math.round(HUD.baseline * scale) || y === Math.round((HUD.baseline + HUD.lineHeight) * scale))
          rows.set(y, (rows.get(y) ?? '') + letter)
          lines[lines.length - 1] = [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, text]) => text).join(' | ')
        },
      }
      canvases.push(canvas)
      return canvas
    },
  })

  const sentEvents: Reply[] = []
  type MockChannel = EventTarget & {
    label: string
    readyState: RTCDataChannelState
    binaryType: BinaryType
    onopen: ((event: Event) => void) | null
    onmessage: ((event: MessageEvent) => void) | null
    onerror: ((event: Event) => void) | null
    onclose: ((event: Event) => void) | null
    send: (raw: string) => void
    receive: (event: Record<string, unknown>) => void
    open: () => void
    close: () => void
  }
  type MockPeer = EventTarget & {
    connectionState: RTCPeerConnectionState
    iceConnectionState: RTCIceConnectionState
    localDescription: RTCSessionDescriptionInit | null
    sctp: { maxMessageSize: number }
    addedTracks: { track: MediaStreamTrack, stream: MediaStream }[]
    transceivers: { kind: string, init?: RTCRtpTransceiverInit }[]
    channel: MockChannel | null
  }
  const peers: MockPeer[] = []
  class FakeRTCPeerConnection extends EventTarget {
    connectionState: RTCPeerConnectionState = 'new'
    iceConnectionState: RTCIceConnectionState = 'new'
    localDescription: RTCSessionDescriptionInit | null = null
    sctp = { maxMessageSize: 262144 }
    addedTracks: { track: MediaStreamTrack, stream: MediaStream }[] = []
    transceivers: { kind: string, init?: RTCRtpTransceiverInit }[] = []
    channel: MockChannel | null = null

    constructor() {
      super()
      peers.push(this)
    }
    addTrack(track: MediaStreamTrack, stream: MediaStream) {
      this.addedTracks.push({ track, stream })
      return { track }
    }
    addTransceiver(kind: string, init?: RTCRtpTransceiverInit) {
      this.transceivers.push({ kind, init })
      return { sender: { track: null } }
    }
    createDataChannel(label: string) {
      const channel: MockChannel = Object.assign(new EventTarget(), {
        label,
        readyState: 'connecting' as RTCDataChannelState,
        binaryType: 'arraybuffer' as BinaryType,
        onopen: null as ((event: Event) => void) | null,
        onmessage: null as ((event: MessageEvent) => void) | null,
        onerror: null as ((event: Event) => void) | null,
        onclose: null as ((event: Event) => void) | null,
        send(raw: string) {
          const parsed = JSON.parse(raw) as Reply
          sentEvents.push(parsed)
          if (parsed.event_type === 'interaction.complete') {
            queueMicrotask(() => { channel.receive({ event_type: 'interaction.completed' }) })
          }
        },
        receive(event: Record<string, unknown>) {
          channel.onmessage?.({ data: JSON.stringify(event) } as MessageEvent)
        },
        open() {
          channel.readyState = 'open'
          channel.onopen?.(new Event('open'))
        },
        close() {
          if (channel.readyState === 'closed') return
          channel.readyState = 'closed'
          channel.onclose?.(new Event('close'))
        },
      })
      this.channel = channel
      return channel
    }
    async createOffer() {
      return { type: 'offer' as const, sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' }
    }
    async setLocalDescription(desc: RTCSessionDescriptionInit) {
      this.localDescription = desc
    }
    async setRemoteDescription() {
      this.connectionState = 'connected'
      this.iceConnectionState = 'connected'
      this.channel?.open()
    }
    async getStats() {
      return new Map()
    }
    close() {
      this.connectionState = 'closed'
      this.iceConnectionState = 'closed'
      this.channel?.close()
    }
  }
  mockGlobal(t, 'RTCPeerConnection', FakeRTCPeerConnection)

  mockGlobal(t, 'fetch', async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === '/api/session') {
      return Response.json({
        configured: true, mode: 'live', dryRun: false,
        interactionId: 'rtc-live-1', authToken: 'auth_tokens/test-1', expiresAt: null,
        ...sessionOverrides,
      })
    }
    if (url === '/api/session/revoke') return Response.json({ revoked: true })
    if (url === '/api/diag') return new Response(null, { status: 200 })
    if (url.endsWith(':webrtc')) {
      return Response.json({ answer_sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' })
    }
    throw new Error(`意外请求: ${url}`)
  })

  const audio = new EventTarget() as HTMLAudioElement
  audio.muted = false
  audio.srcObject = null
  audio.play = async () => {}

  const camera = {
    ended: 0,
    changed: [] as boolean[],
    frames: [] as { bytes: number, sensor: SensorSnapshot }[],
    sensor: sensorSnapshot(undefined, 0, 10, 0, false),
  }
  const client = new GeminiLiveClient(audio, {
    getEpoch: () => 1,
    executeTool: async (callId, name, args) => ({ callId, name, isError: false, result: args }),
    getSensor: () => camera.sensor,
    onVideoFrame: (bytes, sensor) => { camera.frames.push({ bytes, sensor }) },
    onCameraChanged: enabled => { camera.changed.push(enabled) },
    onCameraEnded: () => { camera.ended++ },
    onModelSpeechStart: () => {},
    onRemoteStream: () => {},
    onStateChange: () => {},
  })
  t.after(async () => {
    if (client.currentState !== 'idle') await client.stop()
  })

  const makeMicTrack = () => Object.assign(new EventTarget(), {
    kind: 'audio' as const, enabled: true, muted: false, readyState: 'live' as MediaStreamTrackState,
    stop() { this.readyState = 'ended' },
  }) as unknown as MediaStreamTrack
  const makeVirtual = () => {
    const micTrack = makeMicTrack()
    const stream = {
      getTracks: () => [micTrack],
      getAudioTracks: () => [micTrack],
      getVideoTracks: () => [],
    } as unknown as MediaStream
    return {
      micTrack,
      virtual: {
        audio: {
          headLevel: 0.1,
          virtualMicLevel: 0.1,
          createMicStream: async () => stream,
        } as unknown as SpatialAudioEngine,
        getCameraCanvas: () => sourceCanvas,
      },
    }
  }
  const pushServerEvent = async (event: Record<string, unknown>) => {
    peers.at(-1)?.channel?.receive(event)
    await flush()
  }
  const tick = (ms: number) => t.mock.timers.tick(ms)
  return { client, camera, canvases, deviceVideoSize, peers, sentEvents, makeMicTrack, makeVirtual, pushServerEvent, tick }
}

test('Gemini 非 dryRun 建连携带音视频双轨，运动中持续更新刻度与视图但不计覆盖，停稳立即补帧并零等待发纯平面回执', async t => {
  const { client, camera, canvases, peers, sentEvents, makeVirtual, pushServerEvent, tick } = rtcConnectSetup(t)
  const { micTrack, virtual } = makeVirtual()

  const started = await client.start('virtual', virtual, 'gemini', 'gemini-live-1')
  assert.deepEqual(started, { configured: true })
  assert.equal(client.currentState, 'live')
  assert.equal(client.isCameraOn, true)

  assert.equal(peers.length, 1)
  const pc = peers[0]
  assert.equal(canvases.length, 2)
  const [canvas, jpegCanvas] = canvases
  assert.deepEqual([canvas.width, canvas.height], [720, 1280])
  assert.deepEqual([jpegCanvas.width, jpegCanvas.height], [360, 640])
  assert.deepEqual(canvas.captureFps, [5])
  assert.deepEqual(jpegCanvas.captureFps, [])
  assert.equal(canvas.tracks.length, 1)
  const videoTrack = canvas.tracks[0]
  assert.equal(videoTrack.contentHint, 'detail')
  assert.ok(canvas.lines.length >= 1 && canvas.lines[0].startsWith('VIEW: '))
  assert.deepEqual(canvas.drawArgs[0].slice(1), [0, 0, 720, 1280])

  const mediaStream = client['transport']!.localMediaStream!
  assert.equal(mediaStream.getAudioTracks().length, 1)
  assert.equal(mediaStream.getVideoTracks().length, 1)
  assert.deepEqual(pc.addedTracks.map(item => item.track), [micTrack, videoTrack])
  assert.ok(!pc.transceivers.some(item => item.kind === 'video'))

  // markLive 后：0ms 首帧在竖屏小画布编码并统计覆盖，同时刷新 720x1280 RTC 画布 -> requestFrame()，0 次 input.video.append / mode:'silent'。
  tick(0)
  await flush()
  assert.equal(camera.frames.length, 1)
  assert.equal(videoTrack.requestFrames, 1)
  assert.equal(canvas.toDataUrls, 0)
  assert.equal(jpegCanvas.drawImages, 1)
  assert.equal(jpegCanvas.toDataUrls, 1)
  assert.deepEqual(jpegCanvas.drawArgs[0].slice(1), [0, 0, 360, 640])
  assert.deepEqual(canvas.drawArgs.at(-1)?.slice(1), [0, 0, 720, 1280])
  assert.equal(sentEvents.filter(e => e.event_type === 'input.video.append').length, 0)
  assert.equal(sentEvents.filter(e => e.event_type === 'input' && e.mode === 'silent').length, 0)

  // 250ms × 3 RTP 保活重绘只刷 720x1280 画布，不触发 360x640 小画布编码与 1000ms 覆盖统计。
  const drawsAfterFirst = canvas.drawImages
  tick(250)
  tick(250)
  tick(250)
  assert.equal(canvas.drawImages, drawsAfterFirst + 3)
  assert.equal(jpegCanvas.drawImages, 1)
  assert.equal(videoTrack.requestFrames, 4)
  assert.equal(camera.frames.length, 1)

  // 满 1000ms 触发下一次覆盖统计与 720x1280 刷新，仍零 DataChannel 视频塞图。
  tick(250)
  await flush()
  assert.equal(camera.frames.length, 2)
  assert.equal(jpegCanvas.drawImages, 2)
  assert.equal(videoTrack.requestFrames, 6)
  assert.equal(canvas.toDataUrls, 0)
  assert.equal(sentEvents.filter(e => e.event_type === 'input.video.append').length, 0)
  assert.equal(sentEvents.filter(e => e.event_type === 'input' && e.mode === 'silent').length, 0)

  // look 运动中：250ms pump 与 1000ms RTC 分支持续更新视图与刻度（不被 4 秒节流拦截），且运动不计入覆盖。
  let finishLook!: () => void
  client['callbacks'].executeTool = (callId, name, args) => new Promise(resolve => {
    finishLook = () => resolve({ callId, name, isError: false, result: args })
  })
  await pushServerEvent({ event_type: 'function_call', call_id: 'rtc-look', name: 'look', arguments: { angle_deg: 35 } })
  camera.sensor = sensorSnapshot(undefined, 0, 20, 0, false)
  const drawsBeforePump = canvas.drawImages
  const requestsBeforePump = videoTrack.requestFrames
  tick(250)
  assert.equal(canvas.drawImages, drawsBeforePump + 1)
  assert.equal(videoTrack.requestFrames, requestsBeforePump + 1)
  assert.equal(canvas.lines.at(-1), 'VIEW: 21° (350°..52°) | VOICE: NONE')
  assert.equal(client['compass']!.snapshot().explored_percent, 17)
  tick(750)
  await flush()
  assert.equal(camera.frames.length, 3)
  assert.equal(jpegCanvas.drawImages, 3)
  assert.equal(client['compass']!.snapshot().explored_percent, 17)
  assert.equal(sentEvents.length, 0)

  // look 停稳立即刷新 720x1280 RTC 画布与 requestFrame()，更新覆盖并零等待发纯平面 function_result。
  camera.sensor = sensorSnapshot(undefined, 0, 35, 0, false)
  const drawsBeforeSettle = canvas.drawImages
  const requestsBeforeSettle = videoTrack.requestFrames
  finishLook()
  await flush()
  assert.equal(camera.frames.length, 4)
  assert.equal(canvas.drawImages, drawsBeforeSettle + 1)
  assert.deepEqual(canvas.drawArgs.at(-1)?.slice(1), [0, 0, 720, 1280])
  assert.equal(canvas.lines.at(-1), 'VIEW: 6° (335°..37°) | VOICE: NONE')
  assert.equal(canvas.toDataUrls, 0)
  assert.equal(videoTrack.requestFrames, requestsBeforeSettle + 1)
  assert.equal(sentEvents.filter(e => e.event_type === 'input.video.append').length, 0)
  assert.equal(sentEvents.filter(e => e.event_type === 'input' && e.mode === 'silent').length, 0)
  assert.deepEqual(sentEvents.map(e => e.event_type), ['function_result'])
  const resultEvent = sentEvents[0]
  assert.equal(resultEvent.call_id, 'rtc-look')
  assert.equal(resultEvent.name, 'look')
  assert.equal(resultEvent.is_error, false)
  assert.ok(!Array.isArray(resultEvent.result))
  assert.doesNotMatch(JSON.stringify(resultEvent.result), /image|base64|AQID/)
  assert.deepEqual(resultEvent.result, {
    view_azimuth_deg: 6, visible_azimuth_deg: '335..37',
    explored_percent: 22, unseen_azimuth_deg: ['60..340'], ...noVoice,
  })
  await client.stop()
})

for (const failure of ['超限', '抛错']) test(`Gemini JPEG ${failure}时 RTC 仍定期更新覆盖、停稳立即回执，纯文本唤醒一次`, async t => {
  const { client, camera, canvases, sentEvents, makeVirtual, pushServerEvent, tick } = rtcConnectSetup(t)
  await client.start('virtual', makeVirtual().virtual, 'gemini', 'gemini-live-1')
  const [rtc, jpeg] = canvases
  const track = rtc.tracks[0]
  const encoder = t.mock.method(jpeg, 'toDataURL', () => {
    if (failure === '抛错') throw new Error('编码失败')
    return 'data:image/jpeg;base64,' + 'A'.repeat(64 * 1024)
  })
  await pushServerEvent(connected)
  tick(0)
  await flush()
  assert.equal(track.requestFrames, 1)
  assert.equal(client['compass']!.snapshot().explored_percent, 17)
  assert.deepEqual([...sentEvents], [{ event_type: 'input', content: [{ type: 'text', text: wakeText }] }])

  camera.sensor = sensorSnapshot(undefined, 0, 35, 0, false)
  const draws = rtc.drawImages
  await pushServerEvent(turn)
  assert.equal(rtc.drawImages, draws + 1)
  assert.deepEqual(rtc.drawArgs.at(-1)?.slice(1), [0, 0, 720, 1280])
  assert.equal(track.requestFrames, 2)
  assert.equal(sentEvents.length, 2)
  assert.equal(sentEvents[1].event_type, 'function_result')
  assert.deepEqual(sentEvents[1].result, {
    view_azimuth_deg: 6, visible_azimuth_deg: '335..37',
    explored_percent: 22, unseen_azimuth_deg: ['60..340'], ...noVoice,
  })

  camera.sensor = sensorSnapshot(undefined, 0, -90, 0, false)
  tick(1000)
  tick(1000)
  await pushServerEvent(connected)
  assert.equal(jpeg.drawImages, 4)
  assert.ok(client['compass']!.snapshot().explored_percent > 22)
  assert.equal(client.isCameraOn, true)
  assert.equal(camera.ended, 0)
  assert.deepEqual(camera.frames, [])
  encoder.mock.restore()
  tick(1000)
  await flush()
  assert.deepEqual(camera.frames, [{ bytes: 3, sensor: camera.sensor }])
  assert.deepEqual(sentEvents.map(e => e.event_type), ['input', 'function_result'])
  await client.stop()
})

for (const [label, sessionOverrides, requestedModel] of [
  ['签发返回 info.model', { dryRun: undefined, model: 'gemini-live-duplex-1' }, undefined],
  ['签发省略 model 回退请求参数', { dryRun: undefined }, 'gemini-live-duplex-1'],
] as const) test(`Gemini Duplex 1（${label}）不误走 dryRun，媒体与工具正常，开场、关摄像头和重连均不发 input 唤醒且不缓存首图`, async t => {
  const { client, camera, canvases, peers, sentEvents, makeVirtual, pushServerEvent, tick } = rtcConnectSetup(t, sessionOverrides)
  const { micTrack, virtual } = makeVirtual()

  const started = await client.start('virtual', virtual, 'gemini', requestedModel)
  assert.deepEqual(started, { configured: true })
  assert.equal(client.currentState, 'live')
  assert.equal(client.isCameraOn, true)
  assert.equal(client['dryRunPeer'], null)
  assert.equal(client['sessionInfo']?.dryRun, false)
  assert.equal(peers.length, 1)
  const track1 = canvases[0].tracks[0]
  assert.deepEqual(peers[0].addedTracks.map(item => item.track), [micTrack, track1])

  // 开场首帧与 connected：媒体正常推流，但禁止发 input 唤醒且不缓存 firstFrameData。
  await pushServerEvent(connected)
  tick(0)
  await flush()
  assert.equal(camera.frames.length, 1)
  assert.equal(track1.requestFrames, 1)
  assert.equal(client['firstFrameData'], null)
  assert.equal(sentEvents.filter(e => e.event_type === 'input').length, 0)

  // 工具调用与立即回执不受影响，仍零 input。
  await pushServerEvent(turn)
  assert.deepEqual(sentEvents.map(e => e.event_type), ['function_result'])

  // 关摄像头不触发 Live1 唤醒。
  assert.equal(await client.setCameraEnabled(false), false)
  await flush()
  assert.equal(client['firstFrameData'], null)
  assert.equal(sentEvents.filter(e => e.event_type === 'input').length, 0)

  // 重开摄像头并换连后媒体恢复推流，仍不发 input 唤醒且不缓存首图。
  assert.equal(await client.setCameraEnabled(true), true)
  await pushServerEvent(reconnect)
  await pushServerEvent(connected)
  tick(1000)
  await flush()
  assert.equal(peers.length, 2)
  assert.equal(client['dryRunPeer'], null)
  assert.equal(client['firstFrameData'], null)
  assert.ok(canvases[2].tracks[0].requestFrames > 0)
  assert.equal(sentEvents.filter(e => e.event_type === 'input').length, 0)
  await client.stop()
})

test('Gemini 原生视频轨关开镜头仅切 enabled 与涂黑画布不 stop 轨，reconnect 与 stop 时停旧轨并重建新轨', async t => {
  const { client, camera, canvases, peers, makeVirtual, pushServerEvent, tick } = rtcConnectSetup(t)
  const { virtual } = makeVirtual()

  await client.start('virtual', virtual, 'gemini', 'gemini-live-1')
  const transport1 = client['transport']!
  const setVideoSpy = t.mock.method(transport1, 'setVideoEnabled')
  const canvas1 = canvases[0]
  const track1 = canvas1.tracks[0]
  tick(0)
  await flush()
  assert.equal(camera.frames.length, 1)

  // 通话中关闭镜头：transport.setVideoEnabled(false)、涂黑画布、不调用 rtcVideoTrack.stop()。
  const fillsBeforeOff = canvas1.fillRects.length
  const requestsBeforeOff = track1.requestFrames
  assert.equal(await client.setCameraEnabled(false), false)
  assert.equal(client.isCameraOn, false)
  assert.equal(transport1.isVideoEnabled(), false)
  assert.deepEqual(setVideoSpy.mock.calls.map(c => c.arguments), [[false]])
  assert.equal(track1.stops, 0)
  assert.equal(track1.readyState, 'live')
  assert.equal(track1.requestFrames, requestsBeforeOff + 1)
  assert.ok(canvas1.fillRects.slice(fillsBeforeOff).some(r =>
    r.fillStyle === '#000' && r.x === 0 && r.y === 0 && r.w === 720 && r.h === 1280))

  // 关闭期间不继续保活刷帧。
  const requestsWhileOff = track1.requestFrames
  tick(1000)
  assert.equal(track1.requestFrames, requestsWhileOff)
  assert.equal(camera.frames.length, 1)

  // 再次开启镜头：恢复 transport.setVideoEnabled(true) 与保活/覆盖刷帧。
  assert.equal(await client.setCameraEnabled(true), true)
  assert.equal(client.isCameraOn, true)
  assert.equal(transport1.isVideoEnabled(), true)
  assert.deepEqual(setVideoSpy.mock.calls.map(c => c.arguments), [[false], [true]])
  assert.equal(track1.stops, 0)
  assert.ok(track1.requestFrames > requestsWhileOff)
  const requestsAfterOn = track1.requestFrames
  tick(250)
  assert.ok(track1.requestFrames > requestsAfterOn)
  tick(750)
  await flush()
  assert.equal(camera.frames.length, 2)

  // reconnect()：停止旧 rtcVideoTrack 并在新连接中重建新 720x1280 推流轨与独立 360x640 小画布。
  await pushServerEvent(reconnect)
  await flush()
  assert.equal(client.currentState, 'live')
  assert.equal(track1.stops, 1)
  assert.equal(track1.readyState, 'ended')
  assert.equal(peers.length, 2)
  assert.equal(canvases.length, 4)
  assert.deepEqual([canvases[2].width, canvases[2].height], [720, 1280])
  assert.deepEqual([canvases[3].width, canvases[3].height], [360, 640])
  const track2 = canvases[2].tracks[0]
  assert.equal(track2.contentHint, 'detail')
  assert.notEqual(track2, track1)
  assert.equal(track2.stops, 0)
  assert.equal(track2.readyState, 'live')
  assert.ok(peers[1].addedTracks.some(item => item.track === (track2 as unknown as MediaStreamTrack)))

  // stop()：停止当前 rtcVideoTrack。
  await client.stop()
  assert.equal(track2.stops, 1)
  assert.equal(track2.readyState, 'ended')
  assert.equal(client['rtcVideoTrack'], null)
})

test('Gemini 首开拒权只预留禁用黑轨，音频与工具可用，主动重开授权后沿用 720p RTC 轨', async t => {
  const { client, camera, canvases, peers, sentEvents, makeMicTrack, pushServerEvent, tick } = rtcConnectSetup(t)
  const micTrack = makeMicTrack()
  const deviceTrack = Object.assign(new EventTarget(), { kind: 'video', readyState: 'live', stop() {} })
  const gumCalls: MediaStreamConstraints[] = []
  let granted = false
  mockGlobal(t, 'navigator', {
    mediaDevices: {
      async getUserMedia(constraints: MediaStreamConstraints) {
        gumCalls.push(constraints)
        if (constraints.video && !granted) throw new DOMException('用户拒绝摄像头权限', 'NotAllowedError')
        return {
          getTracks: () => [constraints.video ? deviceTrack : micTrack],
          getAudioTracks: () => constraints.video ? [] : [micTrack],
          getVideoTracks: () => constraints.video ? [deviceTrack] : [],
        } as unknown as MediaStream
      },
    },
  })

  const started = await client.start('device', undefined, 'gemini', 'gemini-live-1')
  assert.deepEqual(started, { configured: true })
  assert.equal(client.currentState, 'live')
  assert.equal(client.isCameraOn, false)
  assert.equal(camera.ended, 1)
  assert.deepEqual(camera.changed, [false])
  assert.equal(gumCalls.length, 2)
  assert.equal(Boolean(gumCalls[0].audio), true)
  assert.equal(gumCalls[0].video, false)
  assert.deepEqual(gumCalls[1], {
    video: {
      facingMode: { ideal: 'user' },
      width: { ideal: 720 },
      height: { ideal: 1280 },
      frameRate: { ideal: 5, max: 15 },
    },
    audio: false,
  })

  assert.equal(peers.length, 1)
  const [rtc, jpeg] = canvases
  const track = rtc.tracks[0]
  assert.equal(track.contentHint, 'detail')
  assert.deepEqual(peers[0].addedTracks.map(item => item.track), [micTrack, track])
  assert.equal(micTrack.enabled, true)
  assert.equal(track.enabled, false)
  assert.deepEqual(rtc.fillRects, [{ fillStyle: '#000', x: 0, y: 0, w: 720, h: 1280 }])
  await pushServerEvent(connected)
  tick(2000)
  assert.deepEqual([...sentEvents], [{ event_type: 'input', content: [{ type: 'text', text: wakeText }] }])

  await pushServerEvent(turn)
  assert.equal(sentEvents[1].event_type, 'function_result')
  assert.equal(sentEvents[1].is_error, false)
  assert.equal(rtc.drawImages, 0)
  assert.equal(jpeg.drawImages, 0)
  assert.equal(track.requestFrames, 0)
  assert.equal(gumCalls.length, 2)

  granted = true
  assert.equal(await client.setCameraEnabled(true), true)
  assert.equal(gumCalls.length, 3)
  assert.deepEqual(gumCalls[2], gumCalls[1])
  assert.deepEqual(camera.changed, [false, true])
  assert.equal(track.enabled, true)
  assert.equal(peers.length, 1)
  tick(0)
  await flush()
  assert.equal(rtc.drawArgs.at(-1)?.[0], client['cameraVideo'])
  assert.deepEqual(rtc.drawArgs.at(-1)?.slice(1), [0, 0, 720, 1280])
  assert.ok(track.requestFrames > 0)
  assert.equal(camera.frames.length, 1)
  assert.deepEqual(sentEvents.map(e => e.event_type), ['input', 'function_result'])
  await client.stop()
})

test('Gemini 物理设备模式按 720x1280 ideal 采集并推流竖屏轨，横向设备帧等比居中裁切不拉伸旋转，360x640 完成方向采样与首帧唤醒', async t => {
  const { client, camera, canvases, deviceVideoSize, peers, sentEvents, makeMicTrack, pushServerEvent, tick } = rtcConnectSetup(t)
  const micTrack = makeMicTrack()
  const deviceVideoTrack = Object.assign(new EventTarget(), {
    kind: 'video' as const, enabled: true, muted: false, readyState: 'live' as MediaStreamTrackState,
    stop() { this.readyState = 'ended' },
  }) as unknown as MediaStreamTrack
  const gumCalls: MediaStreamConstraints[] = []
  mockGlobal(t, 'navigator', {
    mediaDevices: {
      async getUserMedia(constraints: MediaStreamConstraints) {
        gumCalls.push(constraints)
        const track = constraints.video ? deviceVideoTrack : micTrack
        return {
          getTracks: () => [track],
          getAudioTracks: () => constraints.video ? [] : [micTrack],
          getVideoTracks: () => constraints.video ? [deviceVideoTrack] : [],
        } as unknown as MediaStream
      },
    },
  })

  await client.start('device', undefined, 'gemini', 'gemini-live-1')
  assert.equal(client.currentState, 'live')
  assert.equal(client.isCameraOn, true)
  assert.deepEqual(gumCalls[1], {
    video: {
      facingMode: { ideal: 'user' },
      width: { ideal: 720 },
      height: { ideal: 1280 },
      frameRate: { ideal: 5, max: 15 },
    },
    audio: false,
  })
  assert.equal(canvases.length, 2)
  const [rtcCanvas, jpegCanvas] = canvases
  assert.deepEqual([rtcCanvas.width, rtcCanvas.height], [720, 1280])
  assert.deepEqual([jpegCanvas.width, jpegCanvas.height], [360, 640])
  assert.equal(rtcCanvas.tracks[0].contentHint, 'detail')
  assert.equal(peers[0].addedTracks.length, 2)

  // 首帧：竖屏匹配源直接绘制；小画布负责 360x216（SAMPLE_Y=212）视觉方向采样与 <44KiB 首帧 JPEG。
  await pushServerEvent(connected)
  tick(0)
  await flush()
  assert.equal(camera.frames.length, 1)
  assert.deepEqual(jpegCanvas.imageDataCalls, [[0, 212, 360, 216]])
  assert.equal(jpegCanvas.toDataUrls, 1)
  assert.equal(rtcCanvas.imageDataCalls.length, 0)
  assert.equal(rtcCanvas.toDataUrls, 0)
  assert.deepEqual(jpegCanvas.drawArgs.at(-1)?.slice(1), [0, 0, 360, 640])
  assert.deepEqual(rtcCanvas.drawArgs.at(-1)?.slice(1), [0, 0, 720, 1280])
  assert.equal(rtcCanvas.rotates, 0)
  assert.equal(jpegCanvas.rotates, 0)
  assert.equal(sentEvents.length, 1)
  assert.deepEqual(sentEvents[0], {
    event_type: 'input',
    content: [
      { type: 'image', mime_type: 'image/jpeg', data: 'AQID' },
      { type: 'text', text: wakeText },
    ],
  })

  // 横向设备帧（1280x720 与 640x480）必须按 9:16 竖屏比例居中裁切，不得拉伸或旋转已正立画面。
  deviceVideoSize.videoWidth = 1280
  deviceVideoSize.videoHeight = 720
  tick(1000)
  await flush()
  assert.deepEqual(jpegCanvas.drawArgs.at(-1)?.slice(1), [437.5, 0, 405, 720, 0, 0, 360, 640])
  assert.deepEqual(rtcCanvas.drawArgs.at(-1)?.slice(1), [437.5, 0, 405, 720, 0, 0, 720, 1280])
  assert.equal(rtcCanvas.rotates, 0)
  assert.equal(jpegCanvas.rotates, 0)

  deviceVideoSize.videoWidth = 640
  deviceVideoSize.videoHeight = 480
  tick(1000)
  await flush()
  assert.deepEqual(jpegCanvas.drawArgs.at(-1)?.slice(1), [185, 0, 270, 480, 0, 0, 360, 640])
  assert.deepEqual(rtcCanvas.drawArgs.at(-1)?.slice(1), [185, 0, 270, 480, 0, 0, 720, 1280])

  // 未就绪的 0x0 设备视频帧直接忽略，不绘制也不计覆盖。
  deviceVideoSize.videoWidth = 0
  assert.equal(client['getVideoSource'](), null)
  deviceVideoSize.videoWidth = 720
  deviceVideoSize.videoHeight = 0
  assert.equal(client['getVideoSource'](), null)

  // 停稳回执前立即刷新竖屏 RTC 画布并请求推流帧，随即立即回执。
  deviceVideoSize.videoWidth = 720
  deviceVideoSize.videoHeight = 1280
  const drawsBeforeMove = rtcCanvas.drawImages
  const reqBeforeMove = rtcCanvas.tracks[0].requestFrames
  await pushServerEvent({ event_type: 'function_call', call_id: 'device-look', name: 'look', arguments: { angle_deg: 20 } })
  assert.equal(rtcCanvas.drawImages, drawsBeforeMove + 1)
  assert.deepEqual(rtcCanvas.drawArgs.at(-1)?.slice(1), [0, 0, 720, 1280])
  assert.equal(rtcCanvas.tracks[0].requestFrames, reqBeforeMove + 1)
  assert.equal(rtcCanvas.toDataUrls, 0)
  assert.equal(sentEvents.length, 2)
  assert.equal(sentEvents[1].event_type, 'function_result')
  assert.equal(sentEvents[1].call_id, 'device-look')
  assert.deepEqual(sentEvents[1].result, {
    view_azimuth_deg: 25, visible_azimuth_deg: '0..49',
    explored_percent: 14, unseen_azimuth_deg: ['50..360'], ...noVoice,
  })
  await client.stop()
})

test('encodeCameraJpeg 仅接受竖屏尺寸并严格保证输出小于 44 KiB', () => {
  const portrait = {
    width: JPEG_WIDTH,
    height: JPEG_HEIGHT,
    toDataURL: (_type: string, quality: number) =>
      'data:image/jpeg;base64,' + (quality > 0.4 ? 'A'.repeat(60_080) : 'A'.repeat(40_000)),
  } as unknown as HTMLCanvasElement
  const encoded = encodeCameraJpeg(portrait, false)
  assert.ok(encoded && encoded.bytes === 30_000 && encoded.bytes < 44 * 1024)

  const oversize = {
    width: JPEG_WIDTH,
    height: JPEG_HEIGHT,
    toDataURL: () => 'data:image/jpeg;base64,' + 'A'.repeat(60_080),
  } as unknown as HTMLCanvasElement
  assert.equal(encodeCameraJpeg(oversize, true), null)

  const landscape = {
    width: 640,
    height: 360,
    toDataURL: () => 'data:image/jpeg;base64,AQID',
  } as unknown as HTMLCanvasElement
  assert.equal(encodeCameraJpeg(landscape, true), null)
})
