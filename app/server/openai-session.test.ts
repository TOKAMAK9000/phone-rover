import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { get as secureGet } from 'node:https'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { DEFAULT_SYSTEM_INSTRUCTION, LIVE_TOOLS } from '../shared/protocol.ts'
import { startServer } from './index.ts'
import type { OpenAIOptions } from './openai-session.ts'

const apiKey = 'test-only-openai'
const sessionId = 'live_private-test-123'
const sdp = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'
const answerSdp = sdp + 'a=ice-pwd:private-answer\r\n'
const offer = { provider: 'openai', callId: 'local-test', offerSdp: sdp + 'a=ice-pwd:private-offer\r\n' }
const revoke = { provider: 'openai', sessionId }
const answer = (id = sessionId, sdp = answerSdp) => Response.json({
  session: { id, ignored: apiKey }, transport: { type: 'webrtc', sdp },
}, { status: 201 })

// 创建请求由内存替身处理，旁路只连接本机临时端口，实际检查 ws 的握手及收发。
async function setup(t: TestContext, options: Partial<OpenAIOptions> = {}) {
  const root = resolve(import.meta.dirname, '../.certs')
  await mkdir(root, { recursive: true })
  const certDir = await mkdtemp(join(root, 'openai-'))
  const diagPath = join(certDir, 'diag.log')
  const requests: Request[] = []
  const connections: string[] = []
  const commands: unknown[] = []
  const logs: unknown[][] = []
  const flags = { rejectStatus: 0, disconnect: false }
  for (const name of ['info', 'error', 'log'] as const) t.mock.method(console, name, (...args: unknown[]) => logs.push(args))
  const localFetch = globalThis.fetch
  const unexpected = t.mock.method(globalThis, 'fetch', async () => { throw new Error('禁止外部请求') })
  const server = createServer()
  const sockets = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    assert.equal(req.headers.authorization, 'Bearer ' + apiKey)
    if (flags.rejectStatus) return socket.end('HTTP/1.1 ' + flags.rejectStatus + ' Error\r\nContent-Length: 0\r\n\r\n')
    sockets.handleUpgrade(req, socket, head, ws => {
      ws.on('message', raw => {
        commands.push(JSON.parse(raw.toString()))
        if (flags.disconnect) return ws.terminate()
        ws.send(JSON.stringify({ type: 'session.usage.updated' }))
        ws.send(JSON.stringify({ type: 'session.closed' }))
      })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const openai: OpenAIOptions = {
    apiKey,
    fetch: async (url, init) => {
      requests.push(new Request(url, init))
      return answer()
    },
    attach: (url, opts) => {
      connections.push(url)
      assert.equal(opts.followRedirects, false)
      return new WebSocket('ws://127.0.0.1:' + addr.port, opts)
    },
    ...options,
  }
  const app = await startServer({
    production: true, mode: 'mock', httpPort: 0, httpsPort: 0, certDir, diagPath,
    dryRun: false, lanPassword: '', gemini: { apiKey: '', model: 'offline' }, openai,
  })
  t.after(async () => {
    flags.rejectStatus = 0
    flags.disconnect = false
    try { await app.close() } finally {
      server.close()
      for (const ws of sockets.clients) ws.terminate()
      sockets.close()
      await rm(certDir, { recursive: true, force: true })
    }
    assert.equal(unexpected.mock.callCount(), 0)
  })
  const url = 'http://127.0.0.1:' + app.httpPort + '/api/session'
  const issue = (body: object = offer, headers: Record<string, string> = {}) =>
    localFetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
  const end = (cookie = '', body: object = revoke) =>
    localFetch(url + '/revoke', { method: 'POST', headers: { cookie }, body: JSON.stringify(body) })
  return { app, requests, connections, commands, flags, issue, end, logs, diagPath }
}

const cookie = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]

test('OpenAI 只允许服务端指定模型、WebRTC 和五个客户端事件，委派保留可选参数，按原 Cookie 撤销', async t => {
  const { app, requests, connections, commands, issue, end, logs, diagPath } = await setup(t)
  assert.equal(app.health().openaiConfigured, true)
  assert.equal(app.health().geminiConfigured, false)
  assert.equal(app.health().openaiModel, 'gpt-live-1.2')
  const denied = await new Promise<number | undefined>((resolve, reject) => {
    secureGet({ hostname: '127.0.0.1', port: app.httpsPort, path: '/api/health', rejectUnauthorized: false },
      res => { res.resume(); resolve(res.statusCode) }).on('error', reject)
  })
  assert.equal(denied, 200)
  for (const change of [
    { provider: 'unknown' }, { provider: null }, { callId: '' }, { offerSdp: 'invalid' },
    { offerSdp: sdp + 'x'.repeat(65536) }, { model: 'other' }, { voice: 'Leda' }, { url: 'https://example.org' },
    { transport: { type: 'sip' } }, { session: { tools: [] } },
  ]) assert.equal((await issue({ ...offer, ...change })).status, 400)
  assert.equal(requests.length, 0)
  const created = await issue()
  assert.equal(created.status, 200)
  assert.match(created.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict; Path=\/api\/session/)
  assert.equal(created.headers.get('cache-control'), 'no-store')
  const info = await created.json()
  assert.deepEqual(info, { ...revoke, configured: true, mode: 'live', model: 'gpt-live-1.2',
    answerSdp, expiresAt: info.expiresAt })
  assert.ok(Date.parse(info.expiresAt) > Date.now())
  const req = requests[0]
  assert.equal(req.method, 'POST')
  assert.equal(req.url, 'https://api.openai.com/v1/live/sessions')
  assert.equal(req.headers.get('authorization'), 'Bearer ' + apiKey)
  assert.equal(req.redirect, 'error')
  const { session, transport } = await req.json()
  assert.deepEqual(transport, { type: 'webrtc', sdp: offer.offerSdp })
  assert.equal(session.model, info.model)
  assert.equal(session.store, false)
  assert.deepEqual(session.wake_policy, { type: 'speech' })
  assert.equal(session.idle_timeout_s, 60)
  assert.deepEqual(session.client.data_channel.allowed_client_events, ['response.item.create', 'response.create',
    'session.close', 'session.instructions.append', 'session.thinking.append'])
  assert.equal(session.delegation.type, 'responses')
  const backend = session.delegation.responses
  assert.equal(backend.model, 'gpt-5.4-mini')
  assert.equal(session.instructions, DEFAULT_SYSTEM_INSTRUCTION)
  assert.equal(backend.instructions, DEFAULT_SYSTEM_INSTRUCTION)
  assert.equal(backend.parallel_tool_calls, true)
  assert.deepEqual(backend.tools, LIVE_TOOLS.map(tool => ({ ...tool, strict: false })))
  const owner = cookie(created)
  assert.equal((await end()).status, 403)
  assert.equal((await end(owner, { ...revoke, sessionId: '../any' })).status, 403)
  assert.equal((await end(owner, { ...revoke, url: 'https://example.org' })).status, 400)
  assert.equal((await end(owner, { interactionId: 'a', authToken: 'b' })).status, 403)
  assert.equal(connections.length, 0)
  assert.deepEqual(await (await end(owner)).json(), { revoked: true })
  assert.equal((await end(owner)).status, 403)
  assert.deepEqual(connections, ['wss://api.openai.com/v1/live/sessions/' + sessionId + '/attach'])
  assert.deepEqual(commands, [{ type: 'session.close' }])
  assert.equal((await issue({ provider: 'gemini' })).status, 200)
  await app.close()
  const log = await readFile(diagPath, 'utf8')
  const issued = JSON.parse(log)
  assert.equal(issued.event, 'session_issued')
  assert.equal(issued.sessionId, sessionId)
  assert.ok(!('interactionId' in issued) && !('thinkingLevel' in issued))
  const records = JSON.stringify(logs) + log
  for (const secret of [apiKey, owner, 'private-offer', 'private-answer']) assert.ok(!records.includes(secret))
})

test('签发异常记录原始错误字段，不写入请求配置与密钥', async t => {
  const detail = { name: 'UpstreamError', message: '上游拒绝会话', status: 403, code: 'denied' }
  const { app, issue, logs, diagPath } = await setup(t, { fetch: async () => {
    throw Object.assign(new Error(detail.message), detail, { apiKey, config: { apiKey } })
  } })
  assert.equal((await issue()).status, 502)
  await app.close()
  const log = await readFile(diagPath, 'utf8')
  const { ts, ...record } = JSON.parse(log)
  assert.deepEqual(record, { event: 'session_failed', callId: offer.callId, provider: 'openai', model: 'gpt-live-1.2', ...detail })
  assert.ok(!(JSON.stringify(logs) + log).includes(apiKey))
})

test('刷新的会话异步关闭旧连接，超过五次连续签发', async t => {
  const { issue, end, connections } = await setup(t)
  let owner = ''
  for (let i = 0; i < 8; i++) {
    const res = await issue(offer, { Origin: 'https://example.org', 'sec-fetch-site': 'cross-site' })
    assert.equal(res.status, 200)
    owner = cookie(res)
  }
  assert.equal((await end(owner)).status, 200)
  assert.equal(connections.length, 8)
})

test('日志保留原始失败原因，拒绝危险 ID，已知 ID 但 SDP 无效时仍关闭', async t => {
  const secret = 'sensitive-upstream-body'
  const responses = [Response.json({ error: secret }, { status: 403 }), answer('../bad'), answer(sessionId, secret)]
  const { issue, connections, logs } = await setup(t, { fetch: async (_, init) => {
    assert.ok(init?.signal)
    const next = responses.shift()
    if (next) return next
    throw new DOMException(secret, 'TimeoutError')
  } })
  for (let i = 0; i < 4; i++) {
    const failed = await issue()
    assert.equal(failed.status, 502)
    assert.deepEqual(await failed.json(), { error: i === 2 ? 'invalid_answer' : 'request_failed' })
  }
  assert.deepEqual(connections, ['wss://api.openai.com/v1/live/sessions/' + sessionId + '/attach'])
  assert.ok(logs.flat().some(e => String(e).includes(secret)))
})

test('本地期限到了自动关闭，旁路无响应时超时释放连接并重试', async t => {
  const sockets: WebSocket[] = []
  let terminated = 0
  const { issue } = await setup(t, { attach: () => {
    const ws = new EventEmitter() as WebSocket
    sockets.push(ws)
    ws.terminate = () => { terminated++ }
    ws.send = () => {}
    queueMicrotask(() => ws.emit('open'))
    return ws
  } })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const session = await (await issue()).json()
  t.mock.timers.tick(Date.parse(session.expiresAt) - Date.now())
  assert.equal(sockets.length, 1)
  t.mock.timers.tick(10000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(terminated, 1)
  t.mock.timers.tick(30000)
  assert.equal(sockets.length, 2)
  sockets[1].emit('message', Buffer.from('{"type":"session.closed"}'))
  assert.equal((await issue({})).status, 200)
  assert.equal(terminated, 2)
})

test('停服等待未完成的创建，并只关闭一次迟到的 OpenAI 会话', async t => {
  let enter!: () => void
  let finish!: () => void
  const started = new Promise<void>(resolve => { enter = resolve })
  const wait = new Promise<void>(resolve => { finish = resolve })
  const { app, issue, commands } = await setup(t, { fetch: async () => { enter(); await wait; return answer() } })
  const pending = issue().catch(() => undefined)
  await started
  assert.equal((await issue({ provider: 'gemini' })).status, 200)
  const close = app.close()
  finish()
  await Promise.all([close, pending])
  assert.deepEqual(commands, [{ type: 'session.close' }])
})
