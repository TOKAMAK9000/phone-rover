import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { register } from 'tsx/esm/api'

register()
const { startServer } = await import('../server/index.ts')

function findChromium() {
  const dirs = [process.env.LOCALAPPDATA, process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'], process.env.ProgramW6432].filter(Boolean)
  const mac = ['/Applications', join(homedir(), 'Applications')]
  const candidates = [
    process.env.CHROME,
    ...dirs.map(dir => join(dir, 'Google/Chrome/Application/chrome.exe')),
    ...dirs.map(dir => join(dir, 'Microsoft/Edge/Application/msedge.exe')),
    ...mac.map(dir => join(dir, 'Google Chrome.app/Contents/MacOS/Google Chrome')),
    ...mac.map(dir => join(dir, 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge')),
  ]
  const path = candidates.find(candidate => candidate && existsSync(candidate))
  assert.ok(path, '未找到 Chrome 或 Edge，请安装浏览器或设置 CHROME 为可执行文件路径')
  return path
}

export function launchBrowser({ fakeAudio } = {}) {
  return chromium.launch({
    executablePath: findChromium(),
    headless: true,
    ignoreDefaultArgs: ['--mute-audio'],
    args: ['--enable-automation', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      ...(fakeAudio ? ['--use-file-for-fake-audio-capture=' + fakeAudio + '%noloop'] : []),
      '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],
  })
}

// 部分 Windows 主机把动态端口设在 1024 起，可能分配到 Fetch/Chrome 禁用的 6000、6667 等端口。
// 在非受限范围随机选择，直接尝试监听，避免先探测再绑定的竞态。
async function listenAvailable(start) {
  for (let tries = 1; ; tries++) {
    try {
      return await start(randomInt(20_000, 32_000))
    } catch (error) {
      if (tries >= 8 || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error
    }
  }
}

async function assertPortClosed(port) {
  const socket = connect(port, '127.0.0.1')
  try {
    await assert.rejects(once(socket, 'connect'), { code: 'ECONNREFUSED' }, `端口 ${port} 仍在监听`)
  } finally {
    socket.destroy()
  }
}

export const zero = cmd => cmd.T === 11 && cmd.L === 0 && cmd.R === 0
export const driving = cmd => cmd.T === 11 && !zero(cmd)

const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i

function checkDiagnostic(text) {
  const record = JSON.parse(text)
  assert.ok(uuid.test(record?.callId) && typeof record.event === 'string')
  return record
}

export async function readCallDiagnostics({ diagPath, diagRequests }, callId, ready = () => true) {
  assert.ok(uuid.test(callId), '签发请求缺少本次通话 UUID')
  const deadline = performance.now() + 5000
  do {
    const log = await readFile(diagPath, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    const rows = log.split('\n').slice(0, -1).filter(Boolean).map(checkDiagnostic).filter(r => r.callId === callId)
    if (rows.some(r => r.event === 'call_end') && ready(rows)) {
      const posts = diagRequests.map(({ request, time }) => {
        assert.equal(request.method(), 'POST')
        const record = checkDiagnostic(request.postData())
        assert.notEqual(record.event, 'session_issued', '客户端不应上报签发事件')
        return { ...record, time }
      }).filter(r => r.callId === callId)
      for (const records of [posts, rows]) {
        assert.equal(records.filter(r => r.event === 'call_end').length, 1, '每通只应结束一次')
      }
      return { rows, posts }
    }
    await delay(50)
  } while (performance.now() < deadline)
  assert.fail('未等到本次通话的完整诊断落盘')
}

// 所有请求都经过服务端真实的 HTTP 驱动。只把目的地址指定为本次进程的回环端口。
async function withFirmware(run) {
  const firmware = { commands: [], rejectStop: false, rejectDriveAt: 0, stopDelayMs: 0 }
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method !== 'GET' || url.pathname !== '/js') return res.writeHead(400).end()
    const cmd = JSON.parse(url.searchParams.get('json'))
    const rejectDrive = driving(cmd) && firmware.rejectDriveAt > 0 && --firmware.rejectDriveAt === 0
    const status = rejectDrive || (zero(cmd) && firmware.rejectStop) ? 503 : 200
    firmware.commands.push({ ...cmd, status })
    const reply = () => res.writeHead(status, { 'Content-Type': 'text/plane' }).end('null')
    if (zero(cmd) && firmware.stopDelayMs > 0) {
      const timer = setTimeout(reply, firmware.stopDelayMs)
      res.once('close', () => clearTimeout(timer))
    } else reply()
  })
  await listenAvailable(port => {
    server.listen(port, '127.0.0.1')
    return once(server, 'listening')
  })
  const { port } = server.address()
  try {
    await run({ host: '127.0.0.1:' + port, firmware })
  } finally {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
    await assertPortClosed(port)
  }
}

export async function withRover(browser, {
  mode = 'mock', mobile = false, production = true, dryRun = false, dryRunDuplex = false,
  openai = { apiKey: '' },
}, run) {
  const certDir = await mkdtemp(join(tmpdir(), 'rover-e2e-certs-'))
  const diagPath = join(certDir, 'live-session.log')
  async function start({ host = '', firmware } = {}) {
    const password = randomUUID()
    const app = await listenAvailable(port => startServer({
      production, httpPort: mobile ? 0 : port, httpsPort: mobile ? port : 0, mode, host, dryRun, dryRunDuplex,
      gemini: { apiKey: '', model: 'gemini-live-duplex-1' }, openai,
      lanPassword: password, certDir, diagPath,
    }))
    let context
    try {
      const url = mobile ? `https://localhost:${app.httpsPort}` : `http://${dryRun ? 'localhost' : '127.0.0.1'}:${app.httpPort}`
      context = await browser.newContext({
        viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
        isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1,
        httpCredentials: { username: 'rover', password, origin: url },
        ignoreHTTPSErrors: true, serviceWorkers: 'block',
      })
      context.setDefaultTimeout(8000)
      const errors = []
      await context.route(target => target.origin !== url, route => {
        errors.push('意外外部请求')
        return route.abort('blockedbyclient')
      })
      if (!dryRun) await context.addInitScript(() => {
        window.WebSocket = class extends WebSocket {
          constructor(url, ...args) {
            const target = new URL(url, location.href)
            if (target.host !== location.host) throw new Error('禁止连接外部 WebSocket')
            super(url, ...args)
            if (target.pathname === '/ws') window.controlSocket = this
          }
        }
      })
      const page = await context.newPage()
      const diagRequests = []
      page.on('request', request => {
        if (request.url() === url + '/api/diag') diagRequests.push({ request, time: performance.now() })
      })
      const messages = []
      const sent = []
      const frames = []
      const frameTimes = new WeakMap()
      const record = list => ({ payload }) => {
        let frame
        try { frame = JSON.parse(String(payload)) } catch {
          errors.push('控制帧解析失败')
          return
        }
        if (frame && typeof frame === 'object') frameTimes.set(frame, performance.now())
        list.push(frame)
        frames.push(frame)
      }
      page.on('websocket', socket => {
        const target = new URL(socket.url())
        if (target.origin !== url.replace(/^http/, 'ws')) errors.push('意外外部 WebSocket')
        if (target.pathname !== '/ws') return
        socket.on('framereceived', record(messages))
        socket.on('framesent', record(sent))
      })
      page.on('pageerror', () => errors.push('页面异常'))
      page.on('console', message => {
        if (message.type() === 'error') errors.push('console.error')
      })
      page.on('response', response => {
        if (response.status() >= 400) errors.push(`HTTP ${response.status()}`)
      })
      await run({ context, page, url, firmware, messages, sent, frames, frameTimes, errors, mobile, diagPath, diagRequests })
      assert.deepEqual(errors, [], '浏览器出现错误')
    } finally {
      if (firmware) {
        firmware.rejectStop = false
        firmware.stopDelayMs = 0
      }
      try {
        await context?.close()
      } finally {
        await app.close()
        await Promise.all([assertPortClosed(app.httpPort), assertPortClosed(app.httpsPort)])
      }
    }
  }
  try {
    if (mode === 'http') await withFirmware(start)
    else {
      assert.equal(mode, 'mock')
      await start()
    }
  } finally {
    await rm(certDir, { recursive: true, force: true })
  }
}

export async function openRover(page, url) {
  const response = await page.goto(url)
  assert.equal(response?.status(), 200)
  await page.waitForFunction(() => {
    const debug = window.__ROVER_DEBUG__
    return debug?.live2dReady && debug.roverGlbReady && debug.wsConnected
  }, undefined, { timeout: 30_000 })
  await page.evaluate(async () => { await document.fonts.ready })
}

export function snapshot(page) {
  return page.evaluate(() => window.__ROVER_DEBUG__)
}

export async function checkReady(page) {
  assert.equal((await snapshot(page)).state.motionArmed, true)
  assert.ok(await page.isHidden('#btn-arm'))
}

export async function waitStopped(page, epoch, armed = true) {
  await page.waitForFunction(({ epoch, armed }) => {
    const { state } = window.__ROVER_DEBUG__
    return state.epoch > epoch && state.motionArmed === armed && !state.pose.moving && state.stopState === 'ready'
  }, { epoch, armed })
  assert.equal((await snapshot(page)).state.epoch, epoch + 1, '一次打断只能推进一次版本')
}
