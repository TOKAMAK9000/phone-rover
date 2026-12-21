import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkReady, driving, launchBrowser, openRover, readCallDiagnostics, snapshot, waitStopped, withRover, zero } from './e2e-local.mjs'
import { installPeer } from './e2e-peer.mjs'
import { verifyDryRun } from './e2e-dry-run.mjs'

const previewDir = resolve(import.meta.dirname, '../../_work')
const privateText = 'AIzaDIAG_CANARY_KEY v=0\r\na=ice-pwd:DIAG_CANARY_SDP\r\n对话正文_DIAG_CANARY_TEXT'

const move = call_id => ({
  event_type: 'function_call', name: 'move', call_id,
  arguments: { direction: 'forward', step: 'normal' },
})
const speech = (id, source = 'model') => ({
  event_type: 'output.transcript.start', source, transcript_id: id, stream_id: 'stream-' + id,
})
const send = (page, event) => page.evaluate(event => rtc.send(event), event)
const epoch = async page => (await snapshot(page)).state.epoch

async function begin(page) {
  await checkReady(page)
  await page.click('#btn-session')
}

export async function live(page) {
  await page.waitForFunction(() => document.querySelector('#status-word').dataset.active === 'true' &&
    rtc.peers.at(-1)?.channel?.readyState === 'open')
  const { request, label, interactionId, authToken, stun, actual } = await page.evaluate(() => {
    const { request, channel, pc } = rtc.peers.at(-1)
    return {
      request, label: channel.label, ...rtc.issued.at(-1),
      stun: pc.requestedIceServers?.flatMap(s => s.urls), actual: pc.getConfiguration().iceServers,
    }
  })
  assert.equal(stun?.length, 2)
  assert.equal(new Set(stun).size, 2)
  assert.ok(stun.every(url => /^stun:stun[1-4]?\.l\.google\.com:19302$/.test(url)))
  assert.deepEqual(actual, [], '本机对端不应实际启用外部 STUN')
  assert.equal(label, 'events')
  assert.deepEqual(request, {
    method: 'POST', key: authToken, type: 'application/json', revision: null,
    url: 'https://generativelanguage.googleapis.com/v1beta/interactions/' + interactionId + ':webrtc',
  })
}

export async function idle(page) {
  await page.waitForFunction(() => document.querySelector('#app').dataset.callActive === 'false' &&
    rtc.issued.length === rtc.revoked.length && rtc.tracks.every(t => t.readyState === 'ended') &&
    rtc.peers.every(p => p.pc.connectionState === 'closed' && p.client.readyState === 'closed' &&
      (!p.channel || p.channel.readyState === 'closed')))
  const { issued, revoked } = await page.evaluate(() => ({
    issued: rtc.issued.map(({ interactionId, authToken }) => ({ interactionId, authToken })),
    revoked: rtc.revoked,
  }))
  assert.deepEqual(revoked, issued, '每次签发都应恰好撤销一次')
  assert.match(await page.innerText('#btn-session'), /开始/)
  assert.equal(await page.getAttribute('#btn-camera', 'aria-pressed'), 'false')
}

async function call(page, id, error) {
  const first = await page.evaluate(() => rtc.received.length)
  await send(page, move(id))
  const handle = await page.waitForFunction(({ first, id }) =>
    rtc.received.slice(first).find(e => e.event_type === 'function_result' && e.call_id === id), { first, id })
  const result = await handle.jsonValue()
  assert.equal(result.name, 'move')
  assert.equal(result.is_error, error, id)
  if (error) assert.ok(result.result.error)
  else assert.equal(result.result.direction, 'forward')
  return result.result
}

async function moving(page, id) {
  await send(page, move(id))
  await page.waitForFunction(() => window.__ROVER_DEBUG__.state.pose.moving, null, { polling: 10 })
}

export async function speaking(page, id) {
  await send(page, speech(id))
  await waitAudible(page)
}

export async function waitAudible(page) {
  await page.waitForFunction(() => {
    const audio = document.querySelector('#remote-audio')
    return !audio.muted && !audio.paused && audio.volume > 0 &&
      audio.srcObject?.getAudioTracks().some(t => t.enabled && !t.muted && t.readyState === 'live') &&
      window.__ROVER_DEBUG__.mouthOpen > 0.04
  })
}

async function checkStationarySpeech(page) {
  const before = await epoch(page)
  const count = await page.evaluate(() => rtc.timeline.length)
  await page.evaluate(() => { rtc.mic.volume.value = 0.5 })
  try {
    await page.waitForTimeout(500)
    await waitAudible(page)
    assert.equal(await epoch(page), before)
    assert.equal(await page.evaluate(() => rtc.timeline.length), count, '双工静止时误触发本地打断')
  } finally {
    await page.evaluate(() => { rtc.mic.volume.value = 0 })
  }
}

async function checkDuplex({ page, sent, firmware, url }) {
  const initial = await epoch(page)
  const first = sent.length
  const command = firmware.commands.length
  const events = [
    { event_type: 'step.start', step: { type: 'function_call', id: 'streamed', name: 'look', arguments: {} } },
    { event_type: 'step.delta', delta: { type: 'arguments_delta', arguments: '{"azimuth_' } },
    { event_type: 'step.delta', delta: { type: 'arguments_delta', arguments: 'deg":124}' } },
    { event_type: 'step.stop', step_usage: { total: 3 } },
  ]
  await send(page, { events })
  await page.waitForFunction(() => window.__ROVER_DEBUG__.state.pose.moving)
  const echo = { event_type: 'function_call', call_id: 'streamed', name: 'look', arguments: { azimuth_deg: 124 } }
  const error = { event_type: 'error', error: { code: 500, message: privateText, extra: { detail: 42 } } }
  const usage = { event_type: 'interaction.status_update', status: 'incomplete', usage: { tokens: 123 } }
  await page.evaluate(() => {
    rtc.mic.volume.value = 0.8
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new PageTransitionEvent('pagehide'))
    delete document.visibilityState
  })
  await send(page, { events: [echo, speech('simultaneous', 'user'), { event_type: 'output.interrupted' }, usage, error] })
  await page.waitForTimeout(380)
  assert.ok((await snapshot(page)).state.pose.moving)
  await waitAudible(page)
  await page.waitForFunction(() => rtc.received.some(r => r.call_id === 'streamed'))
  const results = await page.evaluate(() => rtc.received.filter(r => r.call_id === 'streamed'))
  assert.equal(results.length, 1)
  assert.equal(results[0].result.view_azimuth_deg, 124)
  assert.ok(!('body_turn_deg' in results[0].result))
  assert.equal(sent.slice(first).filter(m => m.type === 'tool_call' && m.callId === 'streamed').length, 1)
  assert.ok(firmware.commands.slice(command).some(driving))
  await call(page, 'after-speech', false)
  assert.equal(await epoch(page), initial)
  assert.ok(!sent.slice(first).some(e => e.type === 'interrupt'))
  const trace = await (await page.request.get(url + '/api/sim/trace')).json()
  for (const raw of [...events, echo, error, usage, ...results]) {
    const found = trace.find(e => JSON.stringify(e.raw) === JSON.stringify(raw))
    assert.ok(found, '缺少原始事件 ' + raw.event_type)
  }
  await page.evaluate(() => { rtc.mic.volume.value = 0 })
  await moving(page, 'manual-stop')
  await page.click('#btn-stop')
  await waitStopped(page, initial)
  await waitAudible(page)
  await call(page, 'after-emergency', false)
  await checkReady(page)
}

export function checkFrames(frames) {
  assert.ok(frames.length >= 3)
  for (const [i, frame] of frames.entries()) {
    assert.ok(frame.jpeg && frame.mime === 'image/jpeg' && frame.bytes < 47104 && frame.wire < 65536)
    if (i) assert.ok(Math.abs(frame.time - frames[i - 1].time - 1000) < 450)
  }
}

async function checkVideo(page) {
  await page.waitForFunction(() => rtc.frames.length >= 3)
  assert.equal(await page.getAttribute('#btn-camera', 'aria-pressed'), 'true')
  assert.equal(await page.evaluate(() => rtc.cameraRequests), 1, '首次接通应自动申请一次画面')
  checkFrames(await page.evaluate(() => rtc.frames.slice(0, 3)))
  await page.evaluate(() => { rtc.frameBytes = 47104 })
  await page.waitForFunction(() => rtc.encodes.length >= 3)
  await page.evaluate(() => { rtc.frameBytes = 47103 })
  await page.waitForFunction(() => rtc.frames.at(-1).bytes === 47103)
  const count = await page.evaluate(() => rtc.frames.length)
  await page.click('#btn-camera')
  await page.waitForTimeout(1300)
  const data = await page.evaluate(() => ({
    frames: rtc.frames, attempts: rtc.encodes.filter(e => e.bytes === 47104).map(e => e.quality),
    stopped: rtc.tracks.find(t => t.kind === 'video')?.readyState,
  }))
  assert.equal(await page.getAttribute('#btn-camera', 'aria-pressed'), 'false')
  assert.equal(data.stopped, 'ended')
  assert.equal(data.frames.length, count)
  assert.ok(data.frames.every(f => f.bytes < 47104 && f.wire < 65536))
  assert.equal(new Set(data.attempts).size, 3)
  await page.evaluate(() => { delete rtc.frameBytes })

  // 重新打开画面，模拟采集设备意外结束。主动 stop 不会自行派发 ended。
  await page.click('#btn-camera')
  await page.waitForFunction(n => rtc.frames.length > n && document.querySelector('#btn-camera').ariaPressed === 'true', count)
  const endedAt = await page.evaluate(() => {
    const track = rtc.tracks.find(t => t.kind === 'video' && t.readyState === 'live')
    track.stop()
    track.dispatchEvent(new Event('ended'))
    return rtc.frames.length
  })
  await page.waitForFunction(() => document.querySelector('#btn-camera').ariaPressed === 'false')
  await page.waitForTimeout(1300)
  assert.equal(await page.evaluate(() => rtc.frames.length), endedAt, '视频轨结束后仍在发帧')
  await waitAudible(page)
}

async function checkDisconnectLog(fixture, kind) {
  const reason = {
    hangup: 'user_hangup', close: 'datachannel_closed', completed: 'server_terminal:interaction.completed',
    cancelled: 'server_terminal:interaction.cancelled', canceled: 'server_terminal:interaction.canceled',
    expired: 'token_expired',
  }[kind]
  if (!reason) return
  const callId = await fixture.page.evaluate(() => rtc.issued.at(-1).callId)
  const { rows, posts } = await readCallDiagnostics(fixture, callId)
  assert.ok(rows.some(r => r.event === 'call_end' && r.reason === reason), '结束原因错误 ' + kind)
  if (kind !== 'hangup') return
  assert.ok(rows.some(r => r.event === 'call_start' && r.inputMode === 'device' && r.readyState === 'live' &&
    typeof r.enabled === 'boolean' && typeof r.muted === 'boolean'), '缺少设备音轨状态')
  assert.ok(rows.some(r => r.event === 'sdp_exchange' && r.ok === true && r.httpStatus === 200 && r.durationMs >= 0))
  assert.ok(rows.some(r => r.event === 'ice_state' && ['connected', 'completed'].includes(r.iceConnectionState) &&
    r.connectionState === 'connected' && r.localType === 'host' && ['host', 'prflx'].includes(r.remoteType) &&
    r.protocol === 'udp'), '未记录回环 ICE 候选对')
  for (const records of [posts, rows]) {
    for (const type of ['step.start', 'step.delta', 'step.stop', 'function_call', 'function_result']) {
      assert.ok(records.some(r => r.eventType === type && r.raw.event_type === type))
    }
    assert.ok(records.some(r => r.raw?.error?.message === privateText && r.raw.error.extra.detail === 42))
  }
}

async function checkSdpFailure(fixture) {
  const { page } = fixture
  const issued = await page.evaluate(message => {
    rtc.faults.sdp = { code: 403, status: 'PERMISSION_DENIED', message }
    return rtc.issued.length
  }, 'Permission denied ' + privateText)
  await begin(page)
  await page.waitForFunction(n => rtc.issued.length === n + 1, issued)
  await idle(page)
  const callId = await page.evaluate(() => rtc.issued.at(-1).callId)
  const { rows, posts } = await readCallDiagnostics(fixture, callId, rows => rows.some(r => r.event === 'sdp_exchange'))
  for (const records of [posts, rows]) {
    assert.ok(records.some(r => r.event === 'sdp_exchange' && r.ok === false && r.durationMs >= 0 &&
      r.httpStatus === 403 && r.serverCode === 403 && r.status === 'PERMISSION_DENIED' &&
      r.message === 'Permission denied ' + privateText), 'SDP 失败未记录 HTTP 状态、服务端错误码和分类')
  }
  assert.ok(rows.some(r => r.event === 'call_end' && r.reason === 'connect_failed:sdp'))
}

async function checkDisconnects(fixture) {
  const { page, firmware, messages } = fixture
  const disconnected = page.locator('#stage-error').filter({ hasText: '通话已断开' })
  for (const kind of ['reconnect', 'hangup', 'close', 'disconnected', 'channel-error', 'cancelled', 'canceled', 'completed', 'expired']) {
    if (kind !== 'reconnect' && kind !== 'hangup') {
      if (kind === 'expired') {
        assert.ok(await disconnected.isVisible(), '重拨前断线提示已消失')
        await page.evaluate(() => {
          rtc.ttl = 2500
          rtc.faults.session = 'delay'
        })
      }
      await begin(page)
      if (kind === 'expired') {
        await page.waitForFunction(() => !!rtc.waiting.session)
        assert.equal(await disconnected.isVisible(), false, '重拨开始时应立即清除断线提示')
        await page.evaluate(() => rtc.release('session'))
      }
      await live(page)
    }
    const before = await epoch(page)
    const first = messages.length
    const index = firmware.commands.length
    if (kind === 'expired') {
      await page.waitForFunction(() => Date.parse(rtc.issued.at(-1).expiresAt) - Date.now() <= 320)
      await page.evaluate(() => { rtc.ttl = 120_000 })
    }
    await moving(page, kind)
    await page.evaluate(kind => {
      const peer = rtc.peers.at(-1)
      if (kind === 'close') peer.channel.close()
      if (kind === 'disconnected') {
        // 模拟 ICE 连接失效。
        Object.defineProperty(peer.pc, 'iceConnectionState', { configurable: true, value: 'disconnected' })
        peer.pc.dispatchEvent(new Event('iceconnectionstatechange'))
        delete peer.pc.iceConnectionState
      }
      if (kind === 'channel-error') peer.client.dispatchEvent(new Event('error'))
      if (['cancelled', 'canceled', 'completed'].includes(kind)) rtc.send({ event_type: 'interaction.' + kind })
      if (kind === 'hangup') document.querySelector('#btn-session').click()
      if (kind === 'reconnect') {
        rtc.faults.sdp = 'delay'
        rtc.send({ event_type: 'interaction.requires_reconnection' })
      }
    }, kind)
    if (kind === 'hangup') await waitStopped(page, before)
    else await page.waitForFunction(() => !window.__ROVER_DEBUG__.state.pose.moving &&
      window.__ROVER_DEBUG__.state.stopState === 'ready')
    assert.equal(await epoch(page), before + Number(kind === 'hangup'))
    const commands = firmware.commands.slice(index)
    assert.ok(commands.some(driving) && zero(commands.at(-1)), kind)
    const stopped = firmware.commands.length
    if (kind === 'reconnect') {
      await page.waitForFunction(() => rtc.waiting.sdp && rtc.peers[0].client.readyState === 'closed')
      const timeline = await page.evaluate(() => rtc.timeline)
      assert.deepEqual(timeline.slice(-2), ['close', 'sdp'])
      await page.evaluate(() => rtc.release('sdp'))
      await live(page)
      assert.equal(await page.evaluate(() => rtc.issued.length), 1)
      await checkReady(page)
      await speaking(page, 'next-model')
    } else {
      await idle(page)
      if (kind === 'hangup') {
        assert.ok(await page.evaluate(() => rtc.peers.at(-1).ack))
        assert.equal(await disconnected.isVisible(), false)
      }
      if (kind === 'completed') {
        await disconnected.filter({ hasText: '远端结束会话' }).waitFor()
        await page.screenshot({ path: join(previewDir, 'rtc-server-disconnect.png'), scale: 'css' })
      }
      await checkDisconnectLog(fixture, kind)
    }
    await page.waitForTimeout(260)
    assert.ok(!firmware.commands.slice(stopped).some(driving), kind + ' 后仍续发非零轮速')
  }
}

async function checkPermissions(page) {
  for (const [key, fault] of [['session', 'offline'], ['session', 'delay'], ['mic', 'deny'], ['mic', 'delay']]) {
    const tracks = await page.evaluate(([key, fault]) => {
      rtc.faults[key] = fault
      return rtc.tracks.length
    }, [key, fault])
    const before = await epoch(page)
    await begin(page)
    if (fault === 'delay') {
      await page.waitForFunction(key => !!rtc.waiting[key], key)
      await page.click('#btn-session')
      await page.evaluate(key => rtc.release(key), key)
    }
    if (fault === 'delay') await waitStopped(page, before)
    await idle(page)
    assert.equal(await page.evaluate(() => rtc.tracks.length), tracks + Number(key === 'mic' && fault === 'delay'))
  }
  // 首次自动申请被拒绝时，仍须保留双向语音，允许在原通话中重试。
  const before = await page.evaluate(() => {
    rtc.faults.camera = 'deny'
    rtc.measureNextUplink = true
    return rtc.frames.length
  })
  await begin(page)
  await live(page)
  const warning = page.locator('#stage-error').filter({ hasText: '画面不可用' })
  await warning.waitFor()
  assert.equal(await page.getAttribute('#btn-camera', 'aria-pressed'), 'false')
  assert.equal(await page.getAttribute('#btn-mute', 'aria-pressed'), 'false')
  await waitAudible(page)
  await page.evaluate(() => { rtc.mic.volume.value = 0.5 })
  await page.waitForFunction(() => rtc.remoteLevel() > 0.01)
  await page.evaluate(() => { rtc.mic.volume.value = 0 })
  assert.equal(await page.evaluate(() => rtc.frames.length), before)
  await page.click('#btn-camera')
  await page.waitForFunction(n => rtc.frames.length > n && document.querySelector('#btn-camera').ariaPressed === 'true', before)
  await warning.waitFor({ state: 'hidden' })
  await page.click('#btn-session')
  await idle(page)

  await page.evaluate(() => {
    rtc.faults.camera = 'delay'
    rtc.noAck = true
  })
  await begin(page)
  await live(page)
  await page.waitForFunction(() => !!rtc.waiting.camera)
  const n = await page.evaluate(() => rtc.tracks.length)
  await page.click('#btn-session')
  await page.evaluate(() => rtc.release('camera'))
  await page.waitForFunction(n => rtc.tracks.length > n, n)
  await idle(page)
  const timeout = await page.evaluate(() => {
    const { closed, complete } = rtc.peers.at(-1)
    return closed - complete
  })
  assert.ok(timeout > 500 && timeout < 4500, '未确认 complete 时应限时等待并关闭通道')
  await page.evaluate(() => { rtc.noAck = false })
}

async function assertInboundGrowth(page, field) {
  const blocked = field === 'packetsReceived'
  const read = async () => {
    const { value, paused } = await page.evaluate(async field => {
      const stats = await window.__ROVER_DEBUG__.getInboundAudioStats()
      return { value: stats[field], paused: document.querySelector('#remote-audio').paused }
    }, field)
    assert.equal(paused, blocked, '采样期间远端播放状态发生变化')
    assert.ok((blocked ? Number.isSafeInteger(value) : Number.isFinite(value)) && value >= 0, '入站统计无效')
    return value
  }
  const baseline = await read()
  const deadline = performance.now() + 5000
  let current
  do {
    await page.waitForTimeout(100)
    current = await read()
  } while (current <= baseline && performance.now() < deadline)
  assert.ok(current > baseline, blocked ? '播放受阻期间入站音频包数未增加' : '点击恢复后入站音频能量未增加')
}

async function checkPlaybackRetry(page) {
  const before = await epoch(page)
  const prompt = page.locator('#playback-error').filter({ hasText: '播放受阻' })
  await page.evaluate(() => rtc.blockPlayback())
  try {
    await Promise.all([
      page.waitForEvent('console', msg => msg.type() === 'info' && msg.text() === '[Grace] 已请求播放远端音频'),
      page.click('#btn-session'),
    ])
    await live(page)
    await prompt.waitFor()
    assert.equal(typeof (await snapshot(page)).firstRemotePlayUserActive, 'boolean')
    assert.ok(await page.evaluate(() => rtc.playback.denied > 0 && !rtc.playback.clicked &&
      document.querySelector('#remote-audio').paused))
    await page.screenshot({ path: join(previewDir, 'rtc-playback-error.png'), scale: 'css' })
    await assertInboundGrowth(page, 'packetsReceived')
    await page.hover('#btn-session')
    await page.click('#btn-mute')
    await waitAudible(page)
    assert.ok(await page.evaluate(() => rtc.playback.clicked && rtc.playback.retries > 0))
    await prompt.waitFor({ state: 'hidden' })
    await assertInboundGrowth(page, 'totalAudioEnergy')
    assert.equal(await page.getAttribute('#btn-mute', 'aria-pressed'), 'true')
    await page.click('#btn-mute')
  } finally {
    await page.evaluate(() => rtc.restorePlayback())
  }
  await page.click('#btn-session')
  await waitStopped(page, before)
  await idle(page)
}

async function checkMediaStats(fixture) {
  const callId = await fixture.page.evaluate(() => rtc.issued.at(-1).callId)
  const { rows, posts } = await readCallDiagnostics(fixture, callId,
    rows => rows.some(r => r.event === 'media_stats' && r.final === true))
  const stats = rows.filter(r => r.event === 'media_stats')
  const periodic = posts.filter(r => r.event === 'media_stats' && !r.final)
  assert.ok(periodic.length >= 4, '持续十秒的通话缺少周期统计')
  for (let i = 1; i < periodic.length; i++) {
    const gap = periodic[i].time - periodic[i - 1].time
    assert.ok(Math.abs(gap - 2000) < 600, '媒体统计周期异常 ' + Math.round(gap) + 'ms')
  }
  assert.equal(stats.filter(r => !r.final).length, periodic.length, '周期统计未全部落盘')
  assert.equal(stats.filter(r => r.final === true).length, 1, '必须落盘一次结束采样')
  assert.ok(stats.some(r => r.final && r.packetsSent > 0 && r.packetsReceived > 0), '末次统计缺少双向收发计数')
  assert.ok(stats.some(r => r.headRms > 0 && r.mixRms > 0), '未记录恢复后的头麦和混音电平')
  assert.ok(stats.some(r => !r.final && r.packetsSent > 0 && r.bytesSent > 0 && r.packetsReceived > 0 &&
    r.bytesReceived > 0 && r.inboundAudioEnergy > 0 && r.audioPaused === false && r.audioMuted === false &&
    Number.isFinite(r.headRms) && Number.isFinite(r.mixRms) && Number.isFinite(r.mouthOpen)), '媒体统计缺少双向音频数据')
}

async function checkVirtualMic(fixture) {
  const { page } = fixture
  await page.click('#btn-panel')
  await page.selectOption('#input-mode', 'virtual')
  assert.equal((await snapshot(page)).inputMode, 'virtual')
  const issued = await page.evaluate(() => {
    rtc.faults.mic = 'deny'
    return rtc.issued.length
  })
  await begin(page)
  await page.locator('#media-error').filter({ hasText: '麦克风' }).waitFor()
  await idle(page)
  assert.equal(await page.evaluate(() => rtc.issued.length), issued, '拒绝头麦授权后仍签发凭证')
  assert.equal(await page.getAttribute('#btn-head-mic', 'aria-pressed'), 'false')

  await page.evaluate(() => { rtc.faults.mic = 'delay' })
  await begin(page)
  await page.waitForFunction(() => !!rtc.waiting.mic)
  assert.equal(await page.evaluate(() => rtc.issued.length), issued, '头麦授权前已签发凭证')
  await page.evaluate(() => rtc.release('mic'))
  await live(page)
  assert.equal(await page.getAttribute('#btn-head-mic', 'aria-pressed'), 'true')
  // 整段通话不下发任何 JSON 语音事件，验证纯 RTP 口型及静止双工。
  await waitAudible(page)
  await page.click('#btn-panel-close')
  const silent = page.locator('#media-error').filter({ hasText: '未检测到麦克风声音' })
  await page.hover('#btn-session')
  await page.click('#btn-mute')
  assert.equal(await page.getAttribute('#btn-mute', 'aria-pressed'), 'true')
  await page.waitForTimeout(5300)
  assert.equal(await silent.isVisible(), false, '主动静音时不应提示无声')
  await page.hover('#btn-session')
  await page.click('#btn-mute')
  const unmuted = performance.now()
  assert.equal(await page.getAttribute('#btn-mute', 'aria-pressed'), 'false')
  await silent.waitFor()
  const elapsed = performance.now() - unmuted
  assert.ok(elapsed >= 4700 && elapsed < 6500, '连续无声提示计时异常 ' + Math.round(elapsed) + 'ms')
  await page.screenshot({ path: join(previewDir, 'rtc-mic-silent.png'), scale: 'css' })
  await checkStationarySpeech(page)
  await silent.waitFor({ state: 'hidden', timeout: 1500 })
  await page.click('#btn-session')
  await idle(page)
  assert.equal(await page.getAttribute('#btn-head-mic', 'aria-pressed'), 'false')
  await checkMediaStats(fixture)
  await page.click('#btn-panel')
}

async function checkVirtualMicEnded(page) {
  assert.equal((await snapshot(page)).inputMode, 'virtual')
  await page.click('#btn-session')
  await live(page)
  await waitAudible(page)
  assert.equal(await page.getAttribute('#btn-head-mic', 'aria-pressed'), 'true')
  const prompt = page.locator('#microphone-error').filter({ hasText: '麦克风已断开' })
  assert.equal(await prompt.isVisible(), false)
  // 结束 getUserMedia 的原轨，保留 WebRTC 发送的混音克隆，避免误测成发送轨断线。
  const ended = await page.evaluate(() => {
    const [mic] = rtc.mic.stream.getAudioTracks()
    const sender = rtc.peers.at(-1).pc.getSenders().find(s => s.track?.kind === 'audio')
    if (mic.readyState !== 'live' || sender?.track.readyState !== 'live' || mic === sender.track) return false
    mic.stop()
    mic.dispatchEvent(new Event('ended'))
    return mic.readyState === 'ended'
  })
  assert.ok(ended, '没有结束虚拟头麦的底层原轨')
  await prompt.waitFor()
  assert.equal(await page.getAttribute('#btn-head-mic', 'aria-pressed'), 'false')
  await page.screenshot({ path: join(previewDir, 'rtc-mic-ended.png'), scale: 'css' })
  await page.click('#btn-head-mic')
  await prompt.waitFor({ state: 'hidden' })
  assert.equal(await page.getAttribute('#btn-head-mic', 'aria-pressed'), 'true')
  await page.click('#btn-session')
  await idle(page)
}

export async function verifyWebRTC(fixture) {
  const { page, url } = fixture
  await page.addInitScript(installPeer)
  await openRover(page, url)
  await page.selectOption('#input-mode', 'device')
  assert.equal((await snapshot(page)).inputMode, 'device')
  await page.click('#btn-panel-close')
  await page.waitForFunction(() => document.querySelector('#app').dataset.panelOpen === 'false')
  await begin(page)
  await live(page)
  await waitAudible(page)
  assert.equal(await page.getAttribute('#btn-mute', 'aria-pressed'), 'false')
  assert.ok(await page.evaluate(() => rtc.peers[0].enabled && rtc.mic.stream.getAudioTracks()[0].enabled))
  await page.hover('#btn-session')
  await page.click('#btn-mute')
  assert.equal(await page.getAttribute('#btn-mute', 'aria-pressed'), 'true')
  assert.ok(await page.evaluate(() => !rtc.mic.stream.getAudioTracks()[0].enabled))
  await page.click('#btn-mute')
  assert.equal(await page.getAttribute('#btn-mute', 'aria-pressed'), 'false')
  assert.ok(await page.evaluate(() => rtc.mic.stream.getAudioTracks()[0].enabled))
  await checkVideo(page)
  await checkDuplex(fixture)
  await speaking(page, 'reconnect-model')
  await mkdir(previewDir, { recursive: true })
  await checkDisconnects(fixture)
  await checkSdpFailure(fixture)
  await checkPermissions(page)
  await checkPlaybackRetry(page)
  const requests = await page.evaluate(() => rtc.cameraRequests)
  await checkVirtualMic(fixture)
  await checkVirtualMicEnded(page)
  assert.equal(await page.evaluate(() => rtc.cameraRequests), requests, '虚拟通话请求了物理相机')
  const ids = await page.evaluate(() => rtc.issued.map(info => info.callId))
  assert.ok(ids.every(Boolean) && new Set(ids).size === ids.length, '每次签发应使用独立的通话标识')
  assert.deepEqual(await page.evaluate(() => rtc.errors), [])
  console.log('本机双端 WebRTC 验证通过，已检查纯 RTP、语音并发、流式工具、虚拟头麦、音视频、换连、断线及凭证生命周期')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const browser = await launchBrowser()
  try {
    await withRover(browser, { mode: 'http' }, verifyWebRTC)
  } finally {
    await browser.close()
  }
  await verifyDryRun()
}
