import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { listen } from './listen.ts'
import { createServer } from 'node:http'
import { get as secureGet } from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { WebSocket } from 'ws'
import { DEFAULT_SYSTEM_INSTRUCTION, isGeminiVoice, LIVE_TOOLS, type ServerMessage } from '../shared/protocol.ts'
import { loadCertificate } from './cert.ts'
import { createEphemeralSession, defaultModel, revokeEphemeralSession } from './gemini-session.ts'
import { startServer } from './index.ts'
import type { RoverCommand } from './rover-driver.ts'

async function temporary(t: TestContext) {
  const root = resolve(import.meta.dirname, '../.certs')
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(join(root, 'test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('缓存证书具有 localhost 和 IPv4 SAN，网卡变化后重新签发', async t => {
  const dir = await temporary(t)
  const ips = ['192.168.1.10', '10.1.2.3']
  const pair = await loadCertificate(ips, dir)
  const cert = new X509Certificate(pair.cert)
  assert.equal(cert.checkHost('localhost'), 'localhost')
  for (const ip of ['127.0.0.1', ...ips]) assert.equal(cert.checkIP(ip), ip)
  assert.deepEqual(await loadCertificate(ips, dir), pair)
  const changed = await loadCertificate([ips[0]], dir)
  assert.notEqual(changed.cert, pair.cert)
  assert.equal(new X509Certificate(changed.cert).checkIP(ips[1]), undefined)
  await writeFile(join(dir, 'localhost-key.pem'), '模拟损坏的私钥')
  const repaired = await loadCertificate([ips[0]], dir)
  assert.notEqual(repaired.cert, changed.cert)
  assert.deepEqual(await loadCertificate([ips[0]], dir), repaired)
})

function setThinkingEnv(t: TestContext, value: string | undefined) {
  const previous = process.env.GEMINI_THINKING_LEVEL
  if (value === undefined) delete process.env.GEMINI_THINKING_LEVEL
  else process.env.GEMINI_THINKING_LEVEL = value
  t.after(() => { previous === undefined ? delete process.env.GEMINI_THINKING_LEVEL : process.env.GEMINI_THINKING_LEVEL = previous })
}

const liveAudioConfig = {
  silence_duration_ms: 1000,
  start_of_speech_sensitivity: 'high',
  end_of_speech_sensitivity: 'low',
}

for (const [model, voice, thinkingEnv, generationConfig] of [
  [defaultModel, undefined, undefined, { thinking_level: 'low', proactivity_config: { proactive_video: true }, audio_config: liveAudioConfig }],
  [defaultModel, 'Nika' as const, undefined, { thinking_level: 'low', proactivity_config: { proactive_video: true }, audio_config: liveAudioConfig, speech_config: [{ voice: 'Nika' }] }],
  [defaultModel, 'Cleo' as const, undefined, { thinking_level: 'low', proactivity_config: { proactive_video: true }, audio_config: liveAudioConfig, speech_config: [{ voice: 'Cleo' }] }],
  [defaultModel, 'Leda' as const, undefined, { thinking_level: 'low', proactivity_config: { proactive_video: true }, audio_config: liveAudioConfig, speech_config: [{ voice: 'Leda' }] }],
  [defaultModel, 'Kore' as const, undefined, { thinking_level: 'low', proactivity_config: { proactive_video: true }, audio_config: liveAudioConfig, speech_config: [{ voice: 'Kore' }] }],
  [defaultModel, undefined, 'low', { thinking_level: 'low', proactivity_config: { proactive_video: true }, audio_config: liveAudioConfig }],
  [defaultModel, undefined, 'minimal', { thinking_level: 'minimal', proactivity_config: { proactive_video: true }, audio_config: liveAudioConfig }],
  ['gemini-live-duplex-1', undefined, undefined, { thinking_level: 'medium' }],
  ['gemini-live-duplex-1', 'Leda' as const, 'minimal', { thinking_level: 'medium', speech_config: [{ voice: 'Leda' }] }],
  ['gemini-live-duplex-1', undefined, ' HIGH ', { thinking_level: 'high' }],
  ['gemini-live-duplex-1', undefined, 'xhigh', { thinking_level: 'medium' }],
  ['gemini-live-1-preview', 'Puck' as never, undefined, { thinking_level: 'low' }],
] as const) {
  test(`通过真实 Gemini SDK 验证 ${model}${voice ? `(${voice})` : ''}${thinkingEnv ? `[${thinkingEnv.trim()}]` : ''} 的 v1beta 创建、签发及撤销，拦截全部外部请求`, async t => {
    setThinkingEnv(t, thinkingEnv)
    assert.equal(defaultModel, 'gemini-live-1')
    const calls: Request[] = []
    t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push(new Request(url, init))
      return Response.json([
        { id: 'session1', status: 'in_progress' },
        { auth_token: 'auth_tokens/temp', expires_at: '2026-12-18T08:00:00Z' },
        {},
      ][calls.length - 1])
    })
    const config = { model, apiKey: 'test-only', ...(voice !== undefined && { voice }) }
    const session = await createEphemeralSession(config)
    assert.deepEqual(session, {
      mode: 'live', configured: true, model: config.model, thinkingLevel: generationConfig.thinking_level, interactionId: 'session1',
      authToken: 'auth_tokens/temp', expiresAt: '2026-12-18T08:00:00Z',
      ...(isGeminiVoice(voice) && { voice }),
    })
    assert.deepEqual(await revokeEphemeralSession('session1', 'auth_tokens/temp', config.apiKey), { revoked: true })
    assert.deepEqual(calls.map(r => [r.method, new URL(r.url).pathname]), [
      ['POST', '/v1beta/interactions'],
      ['POST', '/v1beta/interactions/session1/auth_tokens'],
      ['DELETE', '/v1beta/interactions/session1/auth_tokens/temp'],
    ])
    const body = await calls[0].json()
    assert.equal(body.model, config.model)
    assert.equal(body.store, false)
    assert.deepEqual(body.generation_config, generationConfig)
    assert.deepEqual(body.tools, LIVE_TOOLS)
    assert.equal(body.system_instruction, DEFAULT_SYSTEM_INSTRUCTION)
    assert.equal(calls[0].headers.get('x-goog-api-key'), config.apiKey)
  })
}

test('REST 扫描多模型、无密钥降级、错误输入与跨域请求', async t => {
  const dir = await temporary(t)
  const publicDir = join(dir, 'public')
  const models = join(publicDir, 'live2d/models')
  for (const name of ['Haru', 'A 示例']) {
    await mkdir(join(models, name), { recursive: true })
    await writeFile(join(models, name, name + '.model3.json'),
      JSON.stringify({ FileReferences: { Expressions: [{ Name: 'F01' }, { Name: 'F02' }] } }))
  }
  const app = await startServer({ httpPort: 0, httpsPort: 0, mode: 'mock', production: true, dryRun: false,
    publicDir, certDir: dir, gemini: { apiKey: '', model: 'gemini-live-duplex-1' }, openai: { apiKey: '' } })
  try {
    const url = 'http://localhost:' + app.httpPort
    const get = (route: string) => fetch(url + route)
    const post = (route: string, body: unknown) => fetch(url + route, { method: 'POST', body: JSON.stringify(body) })
    const health = await (await get('/api/health')).json()
    assert.deepEqual(health, { ...app.health(), roverHost: null, geminiConfigured: false, epoch: 1 })
    assert.ok(!('geminiDryRun' in health))
    assert.equal(health.openaiConfigured, false)
    assert.equal(health.openaiModel, 'gpt-live-1.2')
    const unavailable = await post('/api/session', { provider: 'openai' })
    assert.equal(unavailable.status, 503)
    assert.deepEqual(await unavailable.json(), { error: 'openai_not_configured' })
    const list = await (await get('/api/models')).json()
    assert.equal(list.defaultModelId, 'Haru')
    assert.equal(list.models.length, 2)
    for (const model of list.models) {
      assert.deepEqual(model.expressions, ['F01', 'F02'])
      assert.equal((await get(model.url)).status, 200)
    }
    const session = await post('/api/session', { metadata: 'x'.repeat(240 * 1024) })
    assert.equal(session.status, 200)
    assert.deepEqual(await session.json(), { configured: false, mode: 'mock', reason: 'missing_api_key' })
    const selected = await post('/api/session', { model: 'gemini-live-1' })
    assert.deepEqual(await selected.json(), { configured: false, mode: 'mock', reason: 'missing_api_key' })
    assert.equal((await post('/api/session/revoke', {})).status, 400)
    assert.equal((await (await post('/api/tool', { callId: 'a', name: 'stop', args: {}, epoch: '1' })).json()).isError, false)
    assert.equal((await post('/api/tool', { name: 'move' })).status, 400)
    assert.equal((await fetch(url + '/api/interrupt', { method: 'POST', headers: { Origin: 'https://example.org' } })).status, 200)
    assert.equal((await get('/.certs/localhost-key.pem')).status, 400)
    assert.equal((await get('/api/unknown')).status, 404)
    assert.equal((await get('/api/health')).status, 200)
  } finally {
    await app.close()
  }
})

test('空口令下 HTTPS 与 WSS 可直接访问，已配置服务也不自动生成口令', async t => {
  const app = await startServer({ httpPort: 0, httpsPort: 0, mode: 'mock', production: true,
    certDir: await temporary(t), lanPassword: '  ', gemini: { apiKey: 'offline-test', model: defaultModel } })
  t.after(() => app.close())
  const status = await new Promise((resolve, reject) => {
    secureGet({ hostname: '127.0.0.1', port: app.httpsPort, path: '/api/health', rejectUnauthorized: false,
      headers: { Origin: 'https://example.org', 'sec-fetch-site': 'cross-site' } }, res => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject)
  })
  assert.equal(status, 200)
  const client = new WebSocket('wss://127.0.0.1:' + app.httpsPort + '/ws', {
    rejectUnauthorized: false, origin: 'https://example.org',
  })
  await once(client, 'open')
  client.terminate()
})

test('启用局域网密码时 HTTPS 与 WSS 均校验凭证', async t => {
  const app = await startServer({ httpPort: 0, httpsPort: 0, mode: 'mock', production: true,
    certDir: await temporary(t), lanPassword: 'test' })
  const get = (auth?: string) => new Promise((resolve, reject) => {
    secureGet({ hostname: 'localhost', port: app.httpsPort, path: '/api/health', auth,
      rejectUnauthorized: false }, res => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject)
  })
  try {
    assert.equal(await get(), 401)
    assert.equal(await get('rover:wrong'), 401)
    assert.equal(await get('rover:test'), 200)
    const url = 'wss://localhost:' + app.httpsPort + '/ws'
    const denied = new WebSocket(url, { rejectUnauthorized: false })
    await assert.rejects(once(denied, 'open'))
    const client = new WebSocket(url, { rejectUnauthorized: false, auth: 'rover:test' })
    await once(client, 'open')
    client.terminate()
  } finally {
    await app.close()
  }
})

type App = Awaited<ReturnType<typeof startServer>>
const offline = { production: true, httpPort: 0, httpsPort: 0, dryRun: false, lanPassword: '', gemini: { apiKey: '', model: defaultModel } }
const zero = { T: 11, L: 0, R: 0 }

test('Gemini 显式选型覆盖旧配置，思考档位随模型变化，演练模式只由服务端决定', async t => {
  setThinkingEnv(t, undefined)
  const certDir = await temporary(t)
  const diagPath = join(certDir, 'live-session.log')
  const app = await startServer({ ...offline, mode: 'mock', certDir, diagPath, dryRun: true, dryRunDuplex: false,
    gemini: { apiKey: '', model: 'gemini-live-duplex-1' } })
  t.after(() => app.close())
  const live = await post(app, 'session', { callId: 'live', model: 'gemini-live-1', dryRunDuplex: true })
  assert.equal(live.model, 'gemini-live-1')
  assert.equal(live.thinkingLevel, 'low')
  assert.equal(live.dryRunDuplex, undefined)
  assert.equal('voice' in live, false)
  const duplex = await post(app, 'session', { provider: 'gemini', callId: 'duplex', model: 'gemini-live-duplex-1', voice: 'Leda' })
  assert.equal(duplex.model, 'gemini-live-duplex-1')
  assert.equal(duplex.thinkingLevel, 'medium')
  assert.equal(duplex.voice, 'Leda')
  assert.equal(duplex.dryRunDuplex, undefined)
  for (const body of [{ model: 'bad-model' }, { provider: 'gemini', model: null }]) {
    const invalid = await fetch('http://127.0.0.1:' + app.httpPort + '/api/session', {
      method: 'POST', body: JSON.stringify(body),
    })
    assert.equal(invalid.status, 400)
    assert.deepEqual(await invalid.json(), { error: 'invalid_model' })
  }
  for (const voice of ['Puck', 'leda', '', null, 123]) {
    const invalid = await fetch('http://127.0.0.1:' + app.httpPort + '/api/session', {
      method: 'POST', body: JSON.stringify({ model: 'gemini-live-1', voice }),
    })
    assert.equal(invalid.status, 400)
    assert.deepEqual(await invalid.json(), { error: 'invalid_voice' })
  }
  await app.close()
  const log = await readFile(diagPath, 'utf8')
  const rows = log.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rows.map(r => [r.event, r.callId, r.model, r.thinkingLevel, r.interactionId]), [
    ['session_issued', 'live', live.model, 'low', live.interactionId],
    ['session_issued', 'duplex', duplex.model, 'medium', duplex.interactionId],
  ])
  assert.ok(!log.includes(live.authToken) && !log.includes(duplex.authToken))
})

async function client(app: App, autoPong = true) {
  const ws = new WebSocket('ws://127.0.0.1:' + app.httpPort + '/ws', { autoPong })
  const messages: ServerMessage[] = []
  ws.on('message', raw => messages.push(JSON.parse(raw.toString())))
  const wait = async (predicate: (msg: ServerMessage) => boolean, from = 0) => {
    for (let i = 0; i < 200; i++) {
      const msg = messages.slice(from).find(predicate)
      if (msg) return msg
      await delay(5)
    }
    throw new Error('未收到预期的 WS 消息 ' + JSON.stringify(messages.at(-1)))
  }
  const hello = await wait(m => m.type === 'hello')
  assert.ok(hello.type === 'hello')
  const send = (msg: object) => ws.send(JSON.stringify(msg))
  const state = (epoch: number, stopState = 'ready') =>
    wait(m => m.type === 'state' && m.state.epoch === epoch && m.state.stopState === stopState)
  let seq = 0
  const tool = async (callId: string, epoch: unknown, name = 'move', args: object = { direction: 'forward', step: 'normal' }) => {
    const reqId = 'r' + ++seq
    send({ type: 'tool_call', reqId, callId, epoch, name, args })
    const result = await wait(m => m.type === 'tool_result' && m.reqId === reqId)
    assert.ok(result.type === 'tool_result' && result.callId === callId)
    return result
  }
  return { ws, messages, hello, wait, send, state, tool }
}

async function post(app: App, path: string, body: object) {
  const response = await fetch('http://127.0.0.1:' + app.httpPort + '/api/' + path, {
    method: 'POST', body: JSON.stringify(body),
  })
  assert.equal(response.status, 200)
  return response.json()
}

async function fixture(t: TestContext) {
  const commands: RoverCommand[] = []
  const flags = { failStop: false, delayNonzero: false }
  const firmware = createServer((req, res) => {
    const cmd = JSON.parse(new URL(req.url!, 'http://localhost').searchParams.get('json')!)
    commands.push(cmd)
    if (cmd.T === 11 && cmd.L && flags.delayNonzero) return
    const failed = flags.failStop && cmd.T === 11 && !cmd.L
    res.writeHead(failed ? 503 : 200, { 'Content-Type': 'text/plane' }).end('null')
  })
  await listen(firmware, 0, '127.0.0.1')
  const address = firmware.address()
  assert.ok(address && typeof address === 'object')
  const app = await startServer({ ...offline, mode: 'http', certDir: await temporary(t), host: '127.0.0.1:' + address.port })
  t.after(async () => {
    flags.failStop = false
    try { await app.close() } finally { firmware.close(); firmware.closeAllConnections() }
  })
  assert.deepEqual(commands, [{ T: 136, cmd: 300 }, zero])
  return { app, commands, flags, firmware }
}

test('两个连接同时控制，不回 pong 仍可接替旧动作，REST 可直接停车', async t => {
  const { app, commands } = await fixture(t)
  const a = await client(app, false), b = await client(app)
  assert.equal(a.hello.state.motionArmed, true)
  const first = a.tool('same', 0)
  await a.wait(m => m.type === 'state' && m.state.pose.moving)
  await delay(310)
  const next = await b.tool('same', 0, 'look', { angle_deg: '15' })
  assert.equal((await first).result.superseded, true)
  assert.equal(next.result.head_deg, 15)
  assert.equal(a.ws.readyState, WebSocket.OPEN)
  assert.ok(commands.some(c => c.T === 11 && c.L !== 0))
  await post(app, 'interrupt', { reason: 'emergency_stop' })
  assert.equal((await a.tool('again', 1, 'emote', { preset: 'happy' })).isError, false)
})

test('GEMINI_DRY_RUN=1 覆盖 HTTP 底盘和已配置的密钥，本地签发、撤销、过期均不出网', async t => {
  setThinkingEnv(t, undefined)
  const localFetch = globalThis.fetch
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('禁止外部请求') })
  const previous = process.env.GEMINI_DRY_RUN
  process.env.GEMINI_DRY_RUN = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.GEMINI_DRY_RUN
    else process.env.GEMINI_DRY_RUN = previous
  })
  const gemini = { apiKey: 'fake-configured-key', model: 'test-local-model' }
  const openai = { apiKey: 'fake-configured-key', model: 'test-openai-model' }
  const app = await startServer({ ...offline, dryRun: false, mode: 'http', host: '127.0.0.1:1', openai,
    certDir: await temporary(t), diagPath: join(await temporary(t), 'live-session.log'), lanPassword: 'test', gemini })
  t.after(() => app.close())
  const url = 'http://127.0.0.1:' + app.httpPort + '/api/'
  const health = await (await localFetch(url + 'health')).json()
  assert.deepEqual(health, { ...app.health(), roverMode: 'mock', roverHost: null,
    geminiConfigured: true, geminiDryRun: true, geminiModel: gemini.model,
    openaiConfigured: false, openaiModel: openai.model })
  const unavailable = await localFetch(url + 'session', { method: 'POST', body: JSON.stringify({
    provider: 'openai', callId: 'test', offerSdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
  }) })
  assert.equal(unavailable.status, 503)
  assert.deepEqual(await unavailable.json(), { error: 'openai_not_configured' })
  const issue = () => localFetch(url + 'session', { method: 'POST' })
  const revoke = (body: object, cookie = '') => localFetch(url + 'session/revoke', {
    method: 'POST', headers: { cookie }, body: JSON.stringify(body),
  })
  const first = await issue()
  assert.equal(first.status, 200)
  const cookie = first.headers.get('set-cookie')!.split(';')[0]
  const data = await first.json()
  const { interactionId, authToken, expiresAt } = data
  assert.deepEqual(data, { configured: true, mode: 'live', dryRun: true, model: gemini.model,
    interactionId, authToken, expiresAt, thinkingLevel: 'low' })
  assert.match(interactionId, /^[a-f0-9]{32}$/)
  assert.match(authToken, /^auth_tokens\/[\w-]{43}$/)
  assert.ok(Date.parse(expiresAt) > Date.now())
  assert.equal((await revoke(data)).status, 403)
  assert.equal((await revoke({ ...data, authToken: 'wrong' }, cookie)).status, 403)
  assert.equal((await revoke({ ...data, interactionId: 'wrong' }, cookie)).status, 403)
  assert.deepEqual(await (await revoke(data, cookie)).json(), { revoked: true })
  assert.equal((await revoke(data, cookie)).status, 403)

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const second = await issue()
  const next = await second.json()
  const nextCookie = second.headers.get('set-cookie')!.split(';')[0]
  assert.notEqual(next.interactionId, interactionId)
  assert.notEqual(next.authToken, authToken)
  assert.notEqual(nextCookie, cookie)
  t.mock.timers.tick(Date.parse(next.expiresAt) - Date.now())
  assert.equal((await revoke(next, nextCookie)).status, 403)
  for (let i = 0; i < 8; i++) assert.equal((await issue()).status, 200)
  await app.close()
  assert.equal(outbound.mock.callCount(), 0)
})

