import { createReadStream } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { stat } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { TLSSocket } from 'node:tls'
import { pathToFileURL } from 'node:url'
import dotenv from 'dotenv'
import { WebSocketServer } from 'ws'
import type { ViteDevServer } from 'vite'
import { isGeminiModel, isRecord, type HealthInfo } from '../shared/protocol.ts'
import { loadCertificate, lanAddresses } from './cert.ts'
import { RoverController } from './controller.ts'
import { controlChannel, send } from './control-channel.ts'
import { diagnostics } from './diagnostics.ts'
import { geminiConfig } from './gemini-session.ts'
import { openaiConfig, type OpenAIOptions } from './openai-session.ts'
import { sessionStore } from './session-store.ts'
import { listen } from './listen.ts'
import { scanModels } from './models.ts'
import { MockRoverDriver, WaveRoverHttpDriver } from './rover-driver.ts'
import { isSimPose, simTrace } from './sim-trace.ts'

const __dirname = import.meta.dirname
const root = path.resolve(__dirname, '..')
const glb = path.resolve(__dirname, '../../output/Phone_Rover.glb')
const sample = path.resolve(__dirname, '../../output/Phone_Rover_Drive.mp4')
const dist = path.resolve(root, 'dist')
const bodyLimit = 256 * 1024
const diagLimit = 512 * 1024

function json(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}

async function readBody(req: IncomingMessage, limit = bodyLimit) {
  let text = ''
  req.setEncoding('utf8')
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    text += chunk
    if (Buffer.byteLength(text) > limit) {
      req.resume()
      return undefined
    }
  }
  try {
    const data: unknown = JSON.parse(text || '{}')
    return isRecord(data) ? data : null
  } catch {
    return null
  }
}

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.glb': 'model/gltf-binary',
  '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.wav': 'audio/wav', '.ico': 'image/x-icon', '.mp4': 'video/mp4',
}

// 只接受单段字节范围，兼容从指定位置开始和按文件末尾取段两种请求。
function byteRange(value: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value)
  if (!match || (!match[1] && !match[2])) return null
  const [, first, last] = match
  const start = first ? Number(first) : Math.max(0, size - Number(last))
  const end = first && last ? Math.min(Number(last), size - 1) : size - 1
  return start <= end ? { start, end } : null
}

async function serveFile(req: IncomingMessage, res: ServerResponse, file: string) {
  const info = await stat(file).catch(() => null)
  if (!info?.isFile()) return json(res, { error: 'not_found' }, 404)
  let range
  if (file === sample) {
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Cache-Control', 'private, no-store')
    if (req.headers.range !== undefined) {
      range = byteRange(req.headers.range, info.size)
      if (!range) {
        res.writeHead(416, { 'Content-Range': `bytes */${info.size}` })
        return void res.end()
      }
      res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${info.size}`)
    }
  }
  res.writeHead(range ? 206 : 200, {
    'Content-Length': range ? range.end - range.start + 1 : info.size,
    'Content-Type': mime[path.extname(file)] ?? 'application/octet-stream',
  })
  if (req.method === 'HEAD') return void res.end()
  await pipeline(createReadStream(file, range), res)
}

export async function startServer({
  production = false,
  httpPort = Number(process.env.HTTP_PORT || 3100),
  httpsPort = Number(process.env.HTTPS_PORT || 3443),
  mode: requestedMode = process.env.ROVER_MODE || 'mock',
  host = process.env.ROVER_HOST?.trim() || '',
  dryRun: requestedDryRun = false,
  dryRunDuplex = process.env.GEMINI_DRY_RUN_DUPLEX === '1',
  gemini = geminiConfig(),
  openai: openaiOptions = undefined as OpenAIOptions | undefined,
  lanPassword = process.env.LAN_PASSWORD || '',
  publicDir = path.join(root, 'public'),
  certDir = path.join(root, '.certs'),
  diagPath = path.resolve(root, '../_work/live-session.log'),
  viteCacheDir = undefined as string | undefined,
} = {}) {
  const dryRun = requestedDryRun || process.env.GEMINI_DRY_RUN === '1'
  const openai = openaiConfig(openaiOptions)
  const mode = dryRun ? 'mock' : requestedMode
  if (mode !== 'mock' && mode !== 'http') throw new Error('ROVER_MODE 应为 mock 或 http')
  const ips = lanAddresses()
  const tls = await loadCertificate(ips, certDir)
  const driver = mode === 'http' ? new WaveRoverHttpDriver(host) : new MockRoverDriver()
  const sockets = new WebSocketServer({ noServer: true, maxPayload: diagLimit })
  const trace = simTrace(sockets)
  const diag = diagnostics(diagPath)
  const controller = new RoverController(driver, msg => {
    for (const ws of sockets.clients) send(ws, msg)
  }, undefined, trace.record)
  const health = (): HealthInfo => ({
    ok: true, epoch: controller.epoch, roverMode: mode, roverHost: mode === 'http' ? host : null,
    geminiConfigured: dryRun || Boolean(gemini.apiKey), geminiModel: gemini.model,
    openaiConfigured: !dryRun && Boolean(openai.apiKey), openaiModel: openai.model,
    ...(dryRun && { geminiDryRun: true as const }),
    lanUrls: ips.map(ip => `https://${ip}:${httpsPort}`),
  })
  let vite: ViteDevServer | undefined

  const control = controlChannel(sockets, controller, health, trace)
  // 先由控制通道发送 hello，再单播当前时间线。
  sockets.on('connection', trace.sync)
  const sessions = sessionStore({
    apiKey: dryRun ? '' : gemini.apiKey, model: gemini.model, dryRun, dryRunDuplex: dryRun && dryRunDuplex,
  }, { ...openai, apiKey: dryRun ? '' : openai.apiKey })
  lanPassword = lanPassword.trim()

  async function api(req: IncomingMessage, res: ServerResponse, route: string) {
    if (mode !== 'mock' && route === '/api/sim/trace' && (req.method === 'POST' || req.method === 'DELETE')) {
      return json(res, { error: 'mock_only' }, 403)
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (route === '/api/sim/trace') return json(res, trace.events)
      if (route === '/api/health') return json(res, health())
      if (route === '/api/models') return json(res, await scanModels(path.join(publicDir, 'live2d/models')))
    } else if (req.method === 'DELETE' && route === '/api/sim/trace') {
      trace.clear()
      return json(res, { ok: true })
    } else if (req.method === 'POST') {
      if (route === '/api/diag') {
        if (Number(req.headers['content-length']) > diagLimit) return json(res, { error: 'too_large' }, 413)
        const body = await readBody(req, diagLimit)
        if (body === undefined) return json(res, { error: 'too_large' }, 413)
        const status = diag.report(body)
        if (status === 200) return json(res, { ok: true })
        return json(res, { error: 'invalid_diagnostic' }, status)
      }
      const body = await readBody(req)
      if (!body) {
        if (route === '/api/session' || route === '/api/session/revoke') {
          console.error('[session]', route, 400, 'invalid_body')
        }
        return json(res, { error: 'invalid_body' }, 400)
      }
      switch (route) {
        case '/api/sim/pose':
          if (mode !== 'mock') return json(res, { error: 'mock_only' }, 403)
          if (!isSimPose(body)) return json(res, { error: 'invalid_pose' }, 400)
          if (!controller.setSimPose(body)) return json(res, { error: 'invalid_pose' }, 400)
          return json(res, controller.snapshot())
        case '/api/sim/trace':
          if (!trace.recordFrame(body)) return json(res, { error: 'invalid_video_frame' }, 400)
          return json(res, { ok: true })
        case '/api/session':
        case '/api/session/revoke': {
          const result = route === '/api/session' ? await sessions.issue(req, res, body).catch(error => {
            const provider = body.provider === 'openai' ? 'openai' : 'gemini'
            const model = provider === 'openai' ? openai.model : isGeminiModel(body.model) ? body.model : gemini.model
            diag.sessionFailed(body.callId, provider, model, error)
            return { status: 502, body: { error: 'request_failed' } }
          }) : await sessions.revoke(req, body)
          if (route === '/api/session' && result.status === 200 && 'configured' in result.body && result.body.configured) {
            diag.sessionIssued(body.callId, result.body)
          }
          if (result.status >= 400 && 'error' in result.body) {
            console.error('[session]', route, result.status, result.body.error)
          }
          if (!res.destroyed) json(res, result.body, result.status)
          return
        }
        case '/api/tool': {
          const result = await control.tool(body)
          return result ? json(res, result) : json(res, { error: 'invalid_request' }, 400)
        }
        case '/api/interrupt':
          return json(res, await control.interrupt(body))
      }
    }
    json(res, { error: 'not_found' }, 404)
  }

  // 浏览器首次打开 HTTPS 页面完成认证后，同源请求与 WebSocket 会复用凭证。
  const expected = Buffer.from('Basic ' + Buffer.from('rover:' + lanPassword).toString('base64'))
  function authenticated(req: IncomingMessage) {
    if (!lanPassword || !(req.socket instanceof TLSSocket)) return true
    const provided = Buffer.from(req.headers.authorization ?? '')
    return provided.length === expected.length && timingSafeEqual(provided, expected)
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (!authenticated(req)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="Phone Rover", charset="UTF-8"')
      return json(res, { error: 'unauthorized' }, 401)
    }
    const route = new URL(req.url || '/', 'http://localhost').pathname
    if (route === '/api/diag' || route === '/api/session' || route === '/api/session/revoke' ||
        route.startsWith('/api/sim/') || route === '/assets/sample.mp4') {
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    }
    if (route.startsWith('/api/')) return api(req, res, route)
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, { error: 'method' }, 405)
    if (route === '/assets/Phone_Rover.glb') return serveFile(req, res, glb)
    if (route === '/assets/sample.mp4') return serveFile(req, res, sample)
    if (route.startsWith('/assets/') && /\.mp4$/i.test(route)) return json(res, { error: 'not_found' }, 404)
    if (vite) return vite.middlewares(req, res, () => json(res, { error: 'not_found' }, 404))
    // 模型目录可在构建后更新，保证扫描出的自定义入口立即可访问。
    const base = route.startsWith('/live2d/') ? publicDir : dist
    const name = decodeURIComponent(route === '/' ? '/index.html' : route)
    if (/[\\:\0]/.test(name) || name.split('/').some(part => part.startsWith('.'))) {
      return json(res, { error: 'invalid_path' }, 400)
    }
    return serveFile(req, res, path.resolve(base, '.' + name))
  }

  function request(req: IncomingMessage, res: ServerResponse) {
    void handle(req, res).catch(error => {
      console.error('[request]', error)
      if (res.headersSent) return res.destroy()
      if (error instanceof URIError) return json(res, { error: 'invalid_path' }, 400)
      json(res, { error: 'request_failed' }, 502)
    })
  }

  const plain = http.createServer(request)
  const secure = https.createServer(tls, request)
  // 热更新复用当前页面的端口和 TLS 连接。仅转发升级事件，不另开监听端口。
  const hot = http.createServer()
  for (const server of [plain, secure]) {
    server.on('upgrade', (req, socket, head) => {
      if (!authenticated(req)) return socket.destroy()
      if (vite && req.url?.split('?')[0] === '/' &&
          ['vite-hmr', 'vite-ping'].includes(req.headers['sec-websocket-protocol'] ?? '')) {
        return hot.emit('upgrade', req, socket, head)
      }
      if (req.url !== '/ws') return socket.destroy()
      sockets.handleUpgrade(req, socket, head, ws => sockets.emit('connection', ws, req))
    })
  }

  let shutdown: Promise<void> | undefined
  function close() {
    return shutdown ??= shutdownServer()
  }

  async function shutdownServer() {
    control.close()
    const stopped = controller.close()
    const closing = [plain, secure].map(server => new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    }))
    const results = await Promise.allSettled([...closing, vite?.close(), stopped, sessions.close()])
    await diag.flush()
    const errors = results.filter(r => r.status === 'rejected').map(r => r.reason)
    if (errors.length) throw new AggregateError(errors, '停止服务时有操作未确认')
  }

  try {
    if (!production) {
      const { createServer } = await import('vite')
      vite = await createServer({
        root, publicDir,
        ...(viteCacheDir !== undefined && { cacheDir: viteCacheDir, envDir: false as const }),
        server: { middlewareMode: true, hmr: { server: hot } },
      })
      // 证书测试可能在加载页面前关闭服务，先等待依赖扫描结束。
      if (viteCacheDir !== undefined) await vite.environments.client.depsOptimizer?.scanProcessing
    }
    await driver.initWatchdog(300)
    await driver.setWheelPwm(0, 0)
    httpsPort = await listen(secure, httpsPort, '0.0.0.0')
    httpPort = await listen(plain, httpPort, '127.0.0.1')
    return { httpPort, httpsPort, health, close }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.env.GEMINI_DRY_RUN !== '1') dotenv.config({ path: path.join(root, '.env'), quiet: true })
  const production = process.argv.includes('--production')
  if (production) process.env.NODE_ENV = 'production'
  const app = await startServer({ production })
  console.log(`Phone Rover（${app.health().roverMode}）http://localhost:${app.httpPort}  https://localhost:${app.httpsPort}`)
  for (const url of app.health().lanUrls) console.log(url)
  const shutdown = () => void app.close().catch(() => {
    console.error('未确认安全停机，请检查小车和临时会话凭证')
    process.exitCode = 1
  })
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}
