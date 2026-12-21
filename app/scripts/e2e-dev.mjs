import assert from 'node:assert/strict'
import { randomUUID, X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { get } from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { connect } from 'node:net'
import os from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

function healthRequest(port, password, cert) {
  return new Promise((resolve, reject) => {
    const request = get({
      hostname: '127.0.0.1', port, path: '/api/health',
      auth: password === undefined ? undefined : `rover:${password}`,
      ca: cert, rejectUnauthorized: true, agent: false,
      signal: AbortSignal.timeout(8000),
    }, response => {
      const fingerprint = response.socket.getPeerCertificate().fingerprint256
      const authorized = response.socket.authorized
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { body += chunk })
      response.on('error', reject)
      response.on('end', () => resolve({ status: response.statusCode, body, fingerprint, authorized }))
    })
    request.on('error', reject)
  })
}

async function assertTrusted(port, password, pem) {
  const response = await healthRequest(port, password, pem)
  assert.equal(response.status, 200)
  assert.equal(response.authorized, true)
  assert.equal(response.fingerprint, new X509Certificate(pem).fingerprint256)
  const health = JSON.parse(response.body)
  assert.equal(health.ok, true)
  assert.equal(health.roverMode, 'mock')
  assert.equal(health.geminiConfigured, false)
}

async function assertPortClosed(port) {
  await assert.rejects(new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('connect', () => { socket.destroy(); resolve() })
    socket.once('error', error => { socket.destroy(); reject(error) })
    socket.setTimeout(5000, () => socket.destroy(new Error(`检查端口 ${port} 超时`)))
  }), { code: 'ECONNREFUSED' }, `测试端口 ${port} 仍在监听`)
}

async function closeServer(app) {
  await app.close()
  await Promise.all([assertPortClosed(app.httpPort), assertPortClosed(app.httpsPort)])
}

async function verifyDevPage(browser, app, password) {
  const url = `https://127.0.0.1:${app.httpsPort}`
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    ignoreHTTPSErrors: true, serviceWorkers: 'block',
    httpCredentials: { username: 'rover', password, origin: url },
  })
  try {
    const errors = []
    const loaded = new Set()
    let hello = null
    let hmrConnected = false
    await context.route('**/*', route => {
      const destination = new URL(route.request().url())
      if (destination.origin === url) return route.continue()
      errors.push(`意外外部请求 ${destination.href}`)
      return route.abort()
    })
    context.on('response', response => {
      if (response.ok()) loaded.add(new URL(response.url()).pathname)
      else if (response.status() >= 400) errors.push(`HTTP ${response.status()} ${response.url()}`)
    })
    context.on('requestfailed', request => errors.push(`请求失败 ${request.url()} ${request.failure()?.errorText}`))
    const page = await context.newPage()
    page.on('pageerror', error => errors.push(`页面异常 ${error.message}`))
    page.on('console', message => {
      if (message.type() === 'error') errors.push(`控制台异常 ${message.text()}`)
    })
    page.on('websocket', socket => {
      const address = new URL(socket.url())
      if (address.protocol !== 'wss:' || address.host !== new URL(url).host) {
        errors.push(`意外 WebSocket ${socket.url()}`)
      }
      socket.on('socketerror', error => errors.push(`WebSocket 异常 ${socket.url()} ${error}`))
      socket.on('framereceived', ({ payload }) => {
        try {
          const message = JSON.parse(String(payload))
          if (address.pathname === '/ws' && message.type === 'hello') hello = message
          if (address.pathname === '/' && message.type === 'connected') hmrConnected = true
        } catch (error) {
          errors.push(`WebSocket 消息解析失败 ${error.message}`)
        }
      })
    })

    assert.equal((await page.goto(url))?.status(), 200)
    await page.waitForFunction(() => {
      const debug = window.__ROVER_DEBUG__
      return debug?.live2dReady && debug.roverGlbReady && debug.wsConnected
    }, undefined, { timeout: 60_000 })
    assert.ok(loaded.has('/@vite/client'), '未通过开发 Vite 加载客户端')
    assert.ok(loaded.has('/src/main.ts'), '未加载开发入口模块')
    assert.ok(loaded.has('/assets/Phone_Rover.glb'), '未加载 GLB 资源')
    assert.ok(hello?.health.ok && hello.health.roverMode === 'mock', '控制 WSS 未收到真实服务端状态')
    assert.equal(hello.health.geminiConfigured, false)
    assert.equal(hmrConnected, true, 'Vite 热更新未建立 WSS 连接')
    assert.deepEqual(errors, [], '开发页面出现意外错误')
  } finally {
    await context.close()
  }
}

export async function verifyDev(browser, appDir) {
  const { startServer } = await import(pathToFileURL(resolve(appDir, 'server/index.ts')).href)
  const { lanAddresses } = await import(pathToFileURL(resolve(appDir, 'server/cert.ts')).href)
  const certDir = await mkdtemp(join(os.tmpdir(), 'phone-rover-dev-'))
  const certPath = join(certDir, 'localhost.pem')
  const password = randomUUID()
  const options = {
    production: false, httpPort: 0, httpsPort: 0, mode: 'mock', host: '',
    gemini: { apiKey: '', model: 'gemini-live-duplex-1' }, openai: { apiKey: '' },
    lanPassword: password, certDir, viteCacheDir: join(certDir, 'vite-cache'),
  }
  const oldNodeEnv = process.env.NODE_ENV
  process.env.NODE_ENV = 'development'
  let app
  try {
    // 模拟一块随后被移除的网卡，只替换测试进程的网络接口枚举结果。
    const actualInterfaces = os.networkInterfaces
    const simulatedIp = ['192.0.2.123', '198.51.100.123', '203.0.113.123']
      .find(ip => !lanAddresses().includes(ip))
    assert.ok(simulatedIp)
    os.networkInterfaces = () => ({
      ...actualInterfaces(),
      'phone-rover-dev-test': [{
        address: simulatedIp, netmask: '255.255.255.0', family: 'IPv4',
        internal: false, mac: '02:00:00:00:00:01', cidr: `${simulatedIp}/24`,
      }],
    })
    syncBuiltinESMExports()
    try {
      app = await startServer(options)
    } finally {
      os.networkInterfaces = actualInterfaces
      syncBuiltinESMExports()
    }

    const oldPem = await readFile(certPath, 'utf8')
    assert.equal(new X509Certificate(oldPem).checkIP(simulatedIp), simulatedIp)
    await assert.rejects(healthRequest(app.httpsPort, password), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
    await assertTrusted(app.httpsPort, password, oldPem)
    assert.equal((await healthRequest(app.httpsPort, undefined, oldPem)).status, 401)
    await closeServer(app)
    app = undefined

    // 还原真实网卡枚举后重新启动，同一证书目录必须自动重签。
    app = await startServer(options)
    const newPem = await readFile(certPath, 'utf8')
    const newCert = new X509Certificate(newPem)
    assert.notEqual(newCert.fingerprint256, new X509Certificate(oldPem).fingerprint256)
    assert.equal(newCert.checkIP(simulatedIp), undefined)
    assert.equal(newCert.checkHost('localhost'), 'localhost')
    for (const ip of ['127.0.0.1', ...lanAddresses()]) assert.equal(newCert.checkIP(ip), ip)
    await assert.rejects(healthRequest(app.httpsPort, password, oldPem), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
    await assert.rejects(healthRequest(app.httpsPort, password), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
    await assertTrusted(app.httpsPort, password, newPem)
    await verifyDevPage(browser, app, password)
    console.log('开发 HTTPS 证书、网卡变化自动重签、模型和 WSS 验证通过')
  } finally {
    try {
      if (app) await closeServer(app)
    } finally {
      if (oldNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = oldNodeEnv
      await rm(certDir, { recursive: true, force: true })
    }
  }
}
