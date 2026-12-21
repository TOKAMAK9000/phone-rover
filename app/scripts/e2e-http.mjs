import assert from 'node:assert/strict'
import { checkReady, driving, openRover, snapshot, waitStopped, zero } from './e2e-local.mjs'
import { rejectPose } from './e2e-sim.mjs'

export async function verifyHttp({ page, url, firmware, sent }) {
  const invalid = {
    id: '模型" & <x>', name: '角色 & </option><option>额外选项',
    url: '/broken.model3.json', expressions: [],
  }
  await page.route(url + '/api/models', async route => {
    const response = await route.fetch()
    const list = await response.json()
    list.models.push(invalid)
    await route.fulfill({ json: list })
  })
  // 返回语法合法但缺少模型字段的 JSON，避免用网络 404 掩盖页面自身的错误。
  await page.route(url + invalid.url, route => route.fulfill({ json: {} }))
  const fallback = []
  let traceDeletes = 0
  page.on('request', request => {
    if (request.url().endsWith('/api/tool')) fallback.push(request.postDataJSON())
    if (request.url().endsWith('/api/sim/trace') && request.method() === 'DELETE') traceDeletes++
  })
  await openRover(page, url)
  assert.equal((await snapshot(page)).state.motionArmed, true)
  assert.match(await page.innerText('#status-word'), /实车/)
  assert.equal(await page.getAttribute('#app', 'data-panel-open'), 'true')
  const model = page.locator('#model-select')
  const original = await model.inputValue()
  assert.equal(await model.locator('option').last().textContent(), invalid.name)
  await model.selectOption({ value: invalid.id })
  await page.locator('#stage-error').filter({ hasText: /加载失败/ }).waitFor()
  assert.equal(await model.inputValue(), original)
  assert.equal((await snapshot(page)).live2dReady, true)

  const move = page.locator('[data-move="forward"]')
  const drill = page.locator('#btn-drill')
  assert.ok(await move.isEnabled())
  await checkReady(page)
  assert.ok(await drill.isDisabled())
  await rejectPose({ page, url })
  const { commands } = firmware
  const start = commands.length
  await drill.dispatchEvent('click')
  await page.waitForTimeout(450)
  assert.equal(commands.length, start, '实车模式演练不应发送转头或移动')
  assert.ok(!sent.some(msg => msg.callId?.startsWith('drill_')))
  await move.click()
  await page.waitForFunction(() => window.__ROVER_DEBUG__.state.pose.moving, null, { polling: 10 })
  firmware.rejectStop = true
  await page.click('#btn-stop')
  await page.waitForFunction(() => window.__ROVER_DEBUG__.state.stopState === 'stop_failed')
  assert.ok(commands.slice(start).some(driving))
  assert.ok(zero(commands.at(-1)) && commands.at(-1).status === 503)
  const failed = commands.length
  for (const selector of ['#panel-stop-status', '#stop-status']) {
    if (selector === '#stop-status') {
      await page.click('#btn-panel-close')
      await page.waitForTimeout(1500)
    }
    const warning = page.locator(selector)
    assert.match(await warning.innerText(), /未确认|失败/)
    assert.ok(await warning.evaluate(el => {
      const rect = el.getBoundingClientRect()
      return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
        rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth
    }), '停车失败必须在视口内持续可见')
    assert.doesNotMatch(await page.innerText('body'), /已急停|已停机/)
    assert.ok(await move.isEnabled() && await page.isDisabled('#btn-arm'))
  }
  firmware.rejectStop = false
  const epoch = (await snapshot(page)).state.epoch
  await page.click('#btn-stop')
  await waitStopped(page, epoch)
  assert.ok(commands.slice(failed).some(cmd => zero(cmd) && cmd.status === 200))
  assert.equal(await page.innerText('#stop-status'), '')
  await page.click('#btn-panel')
  assert.ok(await move.isEnabled())
  const trace = await page.evaluate(() => window.__ROVER_SIM__.getTrace())
  assert.ok(trace.some(event => event.type === 'interrupt'))
  await assert.rejects(page.evaluate(() => window.__ROVER_SIM__.clearTrace()), /仅 mock/)
  assert.deepEqual(await page.evaluate(() => window.__ROVER_SIM__.getTrace()), trace)
  assert.equal(traceDeletes, 0, '实车模式应在浏览器内拒绝清空记录')
  await checkReady(page)
  await move.click()
  await page.waitForFunction(() => window.__ROVER_DEBUG__.state.pose.moving, null, { polling: 10 })
  const lost = commands.length
  await page.evaluate(() => window.controlSocket.close())
  await page.waitForFunction(() => !window.__ROVER_DEBUG__.wsConnected)
  await page.waitForTimeout(480)
  assert.ok(commands.slice(lost).some(zero), '单步结束后未归零')
  assert.ok(await move.isDisabled())
  await move.dispatchEvent('click')
  const retry = page.waitForResponse(res => res.url().endsWith('/api/interrupt'))
  await page.click('#btn-stop')
  assert.ok((await retry).ok())
  await page.waitForFunction(() => window.__ROVER_DEBUG__.wsConnected)
  assert.deepEqual(fallback, [], '控制连接断开时禁止动作回退到 REST')
  assert.ok(zero(commands.at(-1)))
  assert.equal((await snapshot(page)).state.motionArmed, true)
  console.log('实车模式回环验证通过，已检查停车失败、重试、控制断连、演练隔离和模型切换失败')
}
