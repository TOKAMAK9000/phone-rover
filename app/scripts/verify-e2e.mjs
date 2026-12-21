import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { checkReady, launchBrowser, openRover, snapshot, waitStopped, withRover } from './e2e-local.mjs'
import { verifyHttp } from './e2e-http.mjs'
import { verifyWebRTC } from './e2e-webrtc.mjs'
import { verifyOpenAI } from './e2e-openai.mjs'
import { verifyVoiceReceipts } from './e2e-voice-receipts.mjs'
import { verifyDryRun, verifySound } from './e2e-dry-run.mjs'
import { verifyHarness, verifyHttpStop } from './e2e-harness.mjs'
import { checkFakeMic, verifyDesk } from './e2e-desk.mjs'

const appDir = resolve(import.meta.dirname, '..')
const previewDir = resolve(appDir, '../_work')

async function togglePanel(page, open) {
  await page.locator(open ? '#btn-panel' : '#btn-panel-close').click()
  await page.waitForFunction(flag => document.querySelector('#app').dataset.panelOpen === String(flag), open)
  await page.mouse.move(0, 0)
  await page.waitForTimeout(350)
}

async function checkClosedPanel(page, mobile) {
  const secondary = page.locator('#btn-mute, #btn-camera')
  const visible = () => secondary.evaluateAll(buttons =>
    buttons.map(button => button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })))
  if (!mobile) {
    assert.deepEqual(await visible(), [false, false], '桌面次要按钮默认不应常显')
    await page.locator('#btn-session').hover()
    await page.waitForTimeout(300)
    assert.deepEqual(await visible(), [true, true])
    await page.mouse.move(0, 0)
  }
  assert.equal(await page.locator('#side-panel').evaluate(panel => panel.inert), true)
  await page.locator('#btn-session').focus()
  if (!mobile) {
    await page.waitForTimeout(300)
    assert.deepEqual(await visible(), [true, true], '键盘聚焦也应展示次要按钮')
  }
  const visited = new Set()
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press('Tab')
    const focus = await page.evaluate(() => ({
      id: document.activeElement.id,
      inPanel: !!document.activeElement.closest('#side-panel'),
    }))
    assert.equal(focus.inPanel, false, '关闭的面板不能通过 Tab 激活')
    visited.add(focus.id)
  }
  assert.ok(visited.has('btn-stop'), '键盘无法到达急停按钮')
  await page.evaluate(() => document.querySelector('[data-move="forward"]').focus())
  assert.equal(await page.locator('#side-panel :focus').count(), 0)
}

async function verifyMobileStop({ page, messages, sent }) {
  const forward = page.locator('[data-move="forward"]')
  const emergency = page.locator('#btn-panel-stop')
  const { state } = await snapshot(page)
  const first = messages.length
  // 预先检查触点，前进后只点一次抽屉内急停。禁止自动滚动、强制点击或先关闭面板。
  const point = await emergency.evaluate(button => {
    const rect = button.getBoundingClientRect()
    const x = rect.x + rect.width / 2
    const y = rect.y + rect.height / 2
    if (!button.contains(document.elementFromPoint(x, y))) throw new Error('抽屉急停不可达')
    return { x, y }
  })
  await forward.tap()
  await page.waitForFunction(() => window.__ROVER_DEBUG__.state.pose.moving, null, { polling: 10 })
  await page.touchscreen.tap(point.x, point.y)
  await waitStopped(page, state.epoch)
  assertInterrupted(messages.slice(first), state.epoch, 'emergency_stop')

  await togglePanel(page, false)
  await checkClosedPanel(page, true)
  await checkReady(page)
  await togglePanel(page, true)
  const before = (await snapshot(page)).state
  const index = messages.length
  await forward.tap()
  await page.waitForFunction(() => window.__ROVER_DEBUG__.state.pose.moving, null, { polling: 10 })
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide'))
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.waitForTimeout(450)
  assert.ok(!sent.some(msg => msg.reason === 'page_hidden'))
  assert.ok(!messages.slice(index).some(m => m.event === 'interrupted'))
  assert.equal((await snapshot(page)).state.epoch, before.epoch)
  await checkReady(page)
}

function assertInterrupted(messages, epoch, reason) {
  const started = messages.findIndex(msg => msg.state?.pose.moving)
  assert.ok(started >= 0, '未收到移动状态')
  const firstStop = messages.slice(started).find(msg => msg.state &&
    (msg.state.stopState !== 'ready' || !msg.state.pose.moving))
  assert.equal(firstStop?.state.epoch, epoch + 1, '打断前已自然停止')
  const interrupts = messages.filter(msg => msg.event === 'interrupted' && msg.detail.reason === reason)
  assert.equal(interrupts.length, 1, reason + ' 打断次数异常')
  assert.equal(interrupts[0].state.epoch, epoch + 1)
  const travel = interrupts[0].state.pose.travel_m
  for (const { state } of messages.slice(messages.indexOf(interrupts[0]))) {
    if (!state) continue
    if (state.stopState === 'ready') assert.equal(state.pose.moving, false, '打断后小车复动')
    assert.equal(state.pose.travel_m, travel, '打断后位移继续增长')
  }
  return travel
}

async function verifyViewport(fixture) {
  const { context, page, url, mobile, messages } = fixture
  // 记录本次页面真正加载的入口和模型文件，避免只验证下拉框或服务端声明。
  const loaded = new Map()
  const record = response => {
    if (response.ok()) loaded.set(new URL(response.url()).pathname, response)
  }
  page.on('response', record)
  await openRover(page, url)
  page.off('response', record)
  const { models, defaultModelId } = await loaded.get('/api/models').json()
  const expected = models.find(m => m.id === 'grace_ver7') ?? models.find(m => m.id === 'grace_ver6april') ?? models.find(m => m.id === 'Haru') ?? models[0]
  assert.ok(expected, '没有可用的 Live2D 模型')
  assert.equal(defaultModelId, expected.id, '服务端默认模型优先级错误')
  assert.equal(await page.inputValue('#model-select:enabled'), expected.id, '页面未选中默认模型')
  const entry = loaded.get(new URL(expected.url, url).pathname)
  assert.ok(entry, '未加载默认模型入口 ' + expected.id)
  const { FileReferences } = await entry.json()
  assert.ok(loaded.has(new URL(FileReferences.Moc, entry.url()).pathname), '未加载默认模型文件 ' + expected.id)
  const manifest = await context.request.get(new URL('/manifest.webmanifest', url).href)
  assert.equal(manifest.status(), 200)
  assert.equal((await manifest.json()).display, 'standalone')
  assert.equal((await snapshot(page)).state.motionArmed, true)
  const mode = mobile ? 'device' : 'virtual'
  assert.equal(await page.getAttribute('#app', 'data-panel-open'), String(!mobile))
  assert.equal(await page.inputValue('#input-mode'), mode)
  assert.equal((await snapshot(page)).inputMode, mode)
  // 默认打开音视频以接通为界，空闲页不应把相机标记为已开启。
  assert.equal(await page.getAttribute('#btn-mute', 'aria-pressed'), 'false')
  assert.equal(await page.getAttribute('#btn-camera', 'aria-pressed'), 'false')
  assert.ok(await page.isDisabled('#btn-camera'))
  const capture = name => page.screenshot({
    path: join(previewDir, `app_preview_${name}.png`), scale: 'css',
  })
  await page.waitForTimeout(350)
  if (!mobile) {
    await page.locator('#rover-camera').waitFor()
    await capture('desk_sim')
    await togglePanel(page, false)
  }
  await capture(mobile ? 'mobile_default' : 'desktop_default')
  await checkClosedPanel(page, mobile)
  await togglePanel(page, true)
  assert.equal(await page.locator('.group-heading').count(), 0)
  assert.equal(await page.locator('#side-panel').evaluate(panel => panel.inert), false)
  assert.ok(await page.isVisible('#btn-fullscreen'))
  assert.ok(await page.isVisible('#rover-camera'))
  if (mobile) await capture('mobile_drawer')

  await page.locator('#btn-speak').click()
  await page.waitForFunction(() => window.__ROVER_DEBUG__.mouthOpen > 0.03)
  const speechEpoch = (await snapshot(page)).state.epoch
  await page.locator(mobile ? '#btn-panel-stop' : '#btn-stop').click()
  await waitStopped(page, speechEpoch)
  assert.ok(await page.isEnabled('#btn-session'))
  if (mobile) await togglePanel(page, false)
  await checkReady(page)
  if (mobile) await togglePanel(page, true)

  await page.locator('[data-look="left"]').click()
  await page.waitForFunction(() => {
    const { state: { pose }, lastToolResult } = window.__ROVER_DEBUG__
    return pose.targetHead_deg === 35 && pose.head_deg === 35 &&
      lastToolResult?.name === 'look' && !lastToolResult.isError
  })

  const drill = page.locator('#btn-drill')
  const first = messages.length
  await drill.click()
  await page.waitForFunction(() => document.querySelector('#drill-status').textContent === '已接替')
  assert.ok(messages.slice(first).some(e => e.type === 'tool_result' && e.result.superseded && !e.isError))
  assert.equal((await snapshot(page)).state.pose.moving, false)

  if (mobile) {
    await verifyMobileStop(fixture)
    await togglePanel(page, false)
    await checkReady(page)
    await togglePanel(page, true)
  }
  await page.locator('#btn-reset-sim').click()
  await page.waitForFunction(() => {
    const { pose } = window.__ROVER_DEBUG__.state
    return pose.travel_m === 0 && pose.head_deg === 0 && pose.targetHead_deg === 0 && !pose.moving
  })
  if (!mobile) await checkFakeMic(page)
}

await mkdir(previewDir, { recursive: true })
const browser = await launchBrowser()
try {
  // npm test 已先构建。每个视口都从全新的模拟控制器开始。
  for (const mobile of [false, true]) {
    await withRover(browser, { mobile }, verifyViewport)
    console.log((mobile ? '手机' : '桌面') + '端验证通过')
  }
  await withRover(browser, { mode: 'http' }, verifyHttp)
  await withRover(browser, { mode: 'http' }, verifyWebRTC)
  await withRover(browser, { mode: 'http' }, verifyHttpStop)
  await verifyOpenAI(browser)
  await verifyVoiceReceipts(browser)
  await verifyDryRun()
  await verifySound()
  await withRover(browser, { mode: 'mock' }, verifyHarness)
  await withRover(browser, { mode: 'mock' }, verifyDesk)
  await (await import('./e2e-dev.mjs')).verifyDev(browser, appDir)
  console.log('浏览器测试完成，回环固件、HTTP 和 HTTPS 测试端口已关闭')
} finally {
  await browser.close()
}
