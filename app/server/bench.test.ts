import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { RoverCommand } from './rover-driver.ts'

const run = promisify(execFile)
const root = resolve(import.meta.dirname, '..')
const bench = join(root, 'scripts/bench-rover.mjs')
const env = { ...process.env, ROVER_HEAD_CENTER_Y: '32', ROVER_HEAD_SIGN: '-1' }
const runBench = (...args: string[]) => run(process.execPath, [bench, ...args], {
  cwd: root, env, timeout: 15000,
})

const expected: RoverCommand[] = [
  { T: 11, L: 0, R: 0 }, { T: 136, cmd: 300 },
  ...[32, 17, 47, 32].map(Y => ({ T: 133 as const, X: 0 as const, Y, SPD: 45 as const, ACC: 10 as const })),
  { T: 11, L: 60, R: 60 }, { T: 11, L: 0, R: 0 },
  { T: 11, L: 60, R: 60 }, { T: 11, L: 0, R: 0 },
]

// 回环模拟固件独立维护轮速和超时，不连接任何物理底盘。
async function firmware(failSecondPulse = false) {
  const history: { cmd: RoverCommand, at: number }[] = []
  const expires: { at: number, commandCount: number }[] = []
  let watchdogMs = 0
  let wheel = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let pulses = 0
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '', 'http://127.0.0.1')
    assert.equal(req.method, 'GET')
    assert.equal(url.pathname, '/js')
    const cmd: RoverCommand = JSON.parse(url.searchParams.get('json') ?? '')
    history.push({ cmd, at: performance.now() })
    if (cmd.T === 136) watchdogMs = cmd.cmd
    if (cmd.T === 11) {
      clearTimeout(timer)
      wheel = cmd.L
      if (cmd.L !== 0 || cmd.R !== 0) {
        assert.ok(watchdogMs > 0)
        pulses++
        timer = setTimeout(() => {
          wheel = 0
          expires.push({ at: performance.now(), commandCount: history.length })
        }, watchdogMs)
        if (failSecondPulse && pulses === 2) {
          res.writeHead(503).end('null')
          return
        }
      }
    }
    res.writeHead(200, { 'Content-Type': 'text/plane' }).end('null')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    address: '127.0.0.1:' + (server.address() as AddressInfo).port,
    history, expires, wheel: () => wheel,
    close: async () => {
      clearTimeout(timer)
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
  }
}

test('模拟台架使用校准参数并断言完整指令顺序', async () => {
  const { stdout } = await runBench('--mock')
  assert.match(stdout, /中心 Y=32，方向符号=-1/)
  assert.match(stdout, /10 条指令顺序正确/)
  assert.match(stdout, /观察窗口超过 320 毫秒/)
  await assert.rejects(runBench('--mock', '--host', '127.0.0.1'), { code: 1 })
})

test('回环台架主动停车后单发一次，模拟超时先于兜底零速', async t => {
  const device = await firmware()
  t.after(device.close)
  const { stdout } = await runBench('--host', device.address)
  assert.deepEqual(device.history.map(entry => entry.cmd), expected)
  const activeStop = device.history[7].at - device.history[6].at
  assert.ok(activeStop >= 140 && activeStop < 300, `主动停车实际间隔 ${activeStop} ms`)
  const quiet = device.history[9].at - device.history[8].at
  assert.ok(quiet > 320, `独立超时观察实际间隔 ${quiet} ms`)
  assert.equal(device.expires.length, 1)
  assert.equal(device.expires[0].commandCount, 9, '模拟超时时未收到主动零速或续发轮速')
  assert.ok(device.expires[0].at < device.history[9].at)
  assert.equal(device.wheel(), 0)
  assert.match(stdout, /HTTP 200 仅代表收到响应/)
})

test('单发非零请求失败时仍下发兜底零速', async t => {
  const device = await firmware(true)
  t.after(device.close)
  await assert.rejects(runBench('--host', device.address), { code: 1 })
  assert.deepEqual(device.history.map(entry => entry.cmd), expected)
  assert.equal(device.wheel(), 0)
  assert.equal(device.expires.length, 0)
})

test('完整资源固定摘要，缓存和下载均拒绝字节变化', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'rover-assets-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  await mkdir(join(temp, 'scripts'))
  await cp(join(root, 'scripts/fetch-assets.mjs'), join(temp, 'scripts/fetch-assets.mjs'))
  await cp(join(root, 'scripts/assets-sha256.json'), join(temp, 'scripts/assets-sha256.json'))
  await mkdir(join(temp, 'public/live2d/models'), { recursive: true })
  await cp(join(root, 'public/live2d/live2dcubismcore.min.js'), join(temp, 'public/live2d/live2dcubismcore.min.js'))
  await cp(join(root, 'public/live2d/models/Haru'), join(temp, 'public/live2d/models/Haru'), { recursive: true })
  const script = join(temp, 'scripts/fetch-assets.mjs')
  const verify = () => run(process.execPath, [script, '--verify-only'], { timeout: 12000 })
  const { stdout } = await verify()
  assert.match(stdout, /SHA-256 校验通过.*25 个关联文件.*本次下载 0 个文件/)

  const core = join(temp, 'public/live2d/live2dcubismcore.min.js')
  const original = await readFile(core)
  const changed = Buffer.from(original)
  changed[changed.length - 1] ^= 1
  await writeFile(core, changed)
  await assert.rejects(verify(), { stderr: /SHA-256 不匹配/ })

  // 用本地替身响应替代网络。即使长度与格式未变，也不得覆盖原缓存。
  const response = join(temp, 'response.bin')
  await writeFile(response, changed)
  const preload = join(temp, 'fake-fetch.mjs')
  await writeFile(preload, `import { readFile } from 'node:fs/promises';
    globalThis.fetch = async () => new Response(await readFile(new URL('./response.bin', import.meta.url)));`)
  const download = () => run(process.execPath, ['--import', pathToFileURL(preload).href, script], { timeout: 12000 })
  await assert.rejects(download(), { stderr: /SHA-256 不匹配/ })
  assert.deepEqual(await readFile(core), changed)
  await writeFile(response, original)
  assert.match((await download()).stdout, /本次下载 1 个文件/)
  assert.deepEqual(await readFile(core), original)

  // 关联文件也必须匹配完整摘要。
  const texture = join(temp, 'public/live2d/models/Haru/Haru.2048/texture_00.png')
  const pixels = await readFile(texture)
  pixels[100] ^= 1
  await writeFile(texture, pixels)
  await assert.rejects(verify(), { stderr: /SHA-256 不匹配/ })
})
