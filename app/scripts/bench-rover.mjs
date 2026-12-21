import { isIPv4 } from 'node:net'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import assert from 'node:assert/strict'
import dotenv from 'dotenv'
import { tsImport } from 'tsx/esm/api'

// 台架测试已提供全部校准值，无需加载本地配置。
if (process.env.ROVER_HEAD_CENTER_Y === undefined || process.env.ROVER_HEAD_SIGN === undefined) {
  dotenv.config({ path: resolve(import.meta.dirname, '../.env'), quiet: true })
}
const { WaveRoverHttpDriver, MockRoverDriver } = await tsImport('../server/rover-driver.ts', import.meta.url)
const { values: { mock, host } } = parseArgs({ options: { mock: { type: 'boolean' }, host: { type: 'string' } } })
// 仅回环地址允许自定义端口，供台架自动测试连接模拟固件。
const loopbackPort = /^127\.0\.0\.1:(\d+)$/.exec(host ?? '')
const validHost = host && (isIPv4(host) || (loopbackPort && Number(loopbackPort[1]) > 0 && Number(loopbackPort[1]) <= 65535))
if (mock ? host !== undefined : !validHost) {
  console.error('用法：npm run check:rover -- --mock 或 npm run check:rover -- --host <架空小车的 IPv4 地址>')
  process.exit(1)
}

const centerY = Number(process.env.ROVER_HEAD_CENTER_Y || 30)
const headSign = Number(process.env.ROVER_HEAD_SIGN || 1)
const driver = mock ? new MockRoverDriver(centerY, headSign) : new WaveRoverHttpDriver(host, centerY, headSign)
const quit = new AbortController()
let stopping
function stop() {
  return stopping ??= driver.setWheelPwm(0, 0).catch(error => {
    stopping = undefined // 失败后允许兜底重试。
    throw error
  })
}

function interrupt() {
  process.exitCode = 1
  quit.abort()
  void stop().catch(() => console.error('停轮指令未获回执，请立即切断小车电源'))
}
process.on('SIGINT', interrupt)
process.on('SIGTERM', interrupt)
const wait = ms => delay(ms, undefined, { signal: quit.signal })
const watchdogMs = 300
const observationMs = 350
const angles = [0, 15, -15, 0]

try {
  console.log(mock ? '模拟演练，不连接硬件' : '实车台架：确保四轮架空、转头范围内无遮挡，现场人员可立即切断电源')
  console.log(`转头校准：中心 Y=${centerY}，方向符号=${headSign}`)
  // 零速命令同时用于连通测试和清除可能残留的轮速。
  await driver.setWheelPwm(0, 0)
  console.log('零速指令已获回执')
  quit.signal.throwIfAborted()
  await driver.initWatchdog(watchdogMs)
  console.log(`停机超时 ${watchdogMs} 毫秒设置指令已获回执`)
  for (const angle of angles) {
    quit.signal.throwIfAborted()
    await driver.setHeadAngle(angle)
    console.log(`转头指令已获回执：相对中心 ${angle}°，实际方向需观察校准`)
    await wait(700)
  }

  // 启动和归零分别计时，避免 HTTP 往返时间延长主动停车脉冲。
  quit.signal.throwIfAborted()
  console.log('左右轮 180 毫秒短脉冲，随后主动发送零速')
  await Promise.all([driver.setWheelPwm(60, 60), wait(180).then(stop)])
  console.log('主动零速指令已获回执')
  await wait(observationMs)

  // 单发非零后停止下发，留出超过固件设定超时的独立观测窗口。
  quit.signal.throwIfAborted()
  stopping = undefined
  console.log(`独立超时观察：只发送一次非零轮速，回执后 ${observationMs} 毫秒内不再发送任何指令，请现场确认车轮是否自行停转`)
  await driver.setWheelPwm(60, 60)
  const observationStart = performance.now()
  await wait(observationMs)
  assert.ok(performance.now() - observationStart > 320, '超时观察窗口不足 320 毫秒')
} catch (error) {
  quit.abort()
  process.exitCode = 1
  console.error('自检中止：', error.message)
} finally {
  try {
    await stop()
    console.log('兜底零速指令已获回执')
  } catch {
    process.exitCode = 1
    console.error('兜底停轮指令未获回执，请立即切断小车电源')
  }
  process.off('SIGINT', interrupt)
  process.off('SIGTERM', interrupt)
}

if (!process.exitCode) {
  if (mock) {
    assert.deepEqual(driver.history, [
      { T: 11, L: 0, R: 0 }, { T: 136, cmd: watchdogMs },
      ...angles.map(angle => ({ T: 133, X: 0, Y: Math.max(-25, Math.min(85, Math.round(centerY + headSign * angle))), SPD: 45, ACC: 10 })),
      { T: 11, L: 60, R: 60 }, { T: 11, L: 0, R: 0 },
      { T: 11, L: 60, R: 60 }, { T: 11, L: 0, R: 0 },
    ])
    console.log('模拟检查通过：10 条指令顺序正确，独立超时观察窗口超过 320 毫秒')
  } else {
    console.log('指令和等待流程完成。HTTP 200 仅代表收到响应，需现场确认主动停车和无续发时的自行停车，任一异常请断电。')
  }
}
