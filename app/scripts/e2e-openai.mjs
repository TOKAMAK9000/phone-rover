import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launchBrowser, openRover, snapshot, waitStopped, withRover } from './e2e-local.mjs'
import { installPeer } from './e2e-peer.mjs'
import { waitAudible } from './e2e-webrtc.mjs'

const model = 'gpt-live-1.2'
const sessionId = 'live_test'
const preview = name => resolve(import.meta.dirname, '../../_work/openai_' + name + '.png')
const send = (page, ...events) => page.evaluate(events => events.forEach(e => rtc.send(e)), events)

async function unavailable({ page, url, messages, mobile }) {
  await openRover(page, url)
  if (mobile) await page.click('#btn-panel')
  const { health } = messages.find(m => m.type === 'hello')
  assert.equal(health.openaiConfigured, false)
  assert.equal(await page.inputValue('#provider-select'), 'gemini-live-1')
  assert.equal(await page.evaluate(() => localStorage.getItem('rover.liveProvider')), null)
  await page.selectOption('#provider-select', 'gemini-live-duplex-1')
  assert.ok(await page.isEnabled('#btn-session'))
  assert.equal(await page.evaluate(() => localStorage.getItem('rover.liveProvider')), 'gemini-live-duplex-1')
  await page.selectOption('#provider-select', 'openai')
  assert.ok(await page.isDisabled('#btn-session'))
  assert.equal(await page.inputValue('#provider-select'), 'openai')
  const response = await page.request.post(url + '/api/session', {
    data: { provider: 'openai', callId: 'disabled', offerSdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' },
  })
  assert.equal(response.status(), 503)
  assert.deepEqual(await response.json(), { error: 'openai_not_configured' })
  if (mobile) await page.screenshot({ path: preview('mobile'), scale: 'css', animations: 'disabled' })
  await page.selectOption('#provider-select', 'gemini-live-1')
  assert.ok(await page.isEnabled('#btn-session'))
}

async function checkAudio(page) {
  // 先单独验证上行音调，再检查下行播放。
  await page.evaluate(() => rtc.mic.play())
  await page.waitForFunction(() => rtc.remoteLevel() > 0.01)
  await page.waitForFunction(() => rtc.received.some(e => e.type === 'session.thinking.append' &&
    e.text?.startsWith('[空间方位]')) && window.__ROVER_SIM__.getTrace().some(e => e.type === 'voice_push'))
  const { event, sensor } = await page.evaluate(() => ({
    event: rtc.received.find(e => e.type === 'session.thinking.append' && e.text?.startsWith('[空间方位]')),
    sensor: window.__ROVER_SIM__.getTrace().find(e => e.type === 'voice_push').sensor,
  }))
  const angle = Math.round(sensor.voice.angle_deg)
  assert.ok(sensor.voice.stereo && sensor.voice.direction === 'left' && Math.abs(angle - 82) <= 2,
    '双声道试音应在左侧 82° 附近，实测 ' + sensor.voice.angle_deg)
  assert.equal(sensor.head_deg, 0)
  assert.equal(sensor.voice.body_deg, sensor.voice.angle_deg)
  const { CameraCompass } = await import('../src/camera-compass.ts')
  const { sensorText } = await import('../shared/sensor.ts')
  assert.equal(event.text, sensorText(new CameraCompass(false).spatialState(0, sensor.voice)))
  assert.ok(!('content' in event))
  await page.evaluate(() => {
    rtc.mic.stop()
    rtc.remoteVolume.value = 0.4
  })
  await waitAudible(page)
}

async function checkAutoVideo(page) {
  assert.equal(await page.getAttribute('#btn-mute', 'aria-pressed'), 'false')
  assert.equal(await page.evaluate(() => rtc.peers[0].enabled), true)
  await page.waitForFunction(() => rtc.peers[0].pc.getSenders().some(s =>
    s.track?.kind === 'video' && s.track.readyState === 'live' && s.track.enabled))
  // 以应答端实际解码到画面为准。
  await page.evaluate(() => {
    const receiver = rtc.peers[0].server.getReceivers().find(r => r.track.kind === 'video')
    rtc.camera = rtc.peers[0].pc.getSenders().find(s => s.track?.kind === 'video').track
    const video = rtc.video = document.createElement('video')
    video.muted = true
    video.srcObject = new MediaStream([receiver.track])
    void video.play()
  })
  await page.waitForFunction(() => rtc.video.videoWidth > 0 && rtc.video.currentTime > 0)
  const decoded = await page.evaluate(async () => {
    const stats = await rtc.peers[0].server.getStats()
    const video = [...stats.values()].find(s => s.type === 'inbound-rtp' && s.kind === 'video' && s.framesDecoded > 0)
    return stats.get(video?.codecId)?.mimeType?.toLowerCase()
  })
  assert.equal(decoded, 'video/h264', '对端未实际解码 H.264 视频帧')
  assert.equal(await page.getAttribute('#btn-camera', 'aria-pressed'), 'true')
  assert.equal(await page.evaluate(() => rtc.received.some(e => e.type === 'session.thinking.append' &&
    e.text?.startsWith('前摄'))), false)
  await send(page, { type: 'session.resumed' })
  await page.waitForFunction(() => rtc.received.some(e => e.type === 'session.thinking.append' &&
    e.delegation_id === null && !('content' in e) && e.text === '前摄已开启，请根据新画面回答。'))
}

async function checkVirtualVoice(page) {
  // 一段连续试音中从左侧移到右侧。方向变化快于推送间隔，尾发应使用最新方位。
  await page.evaluate(() => window.__ROVER_SIM__.setHeadPosition(0.96, 0.34, 0.12))
  await page.waitForTimeout(160)
  await page.evaluate(() => window.__ROVER_SIM__.playHeadAudio({ durationMs: 1500 }))
  await page.waitForFunction(() => rtc.received.some(e => e.type === 'session.thinking.append' &&
    e.text?.startsWith('[空间方位]') && /说话声位于 (?:29\d|3[0-2]\d)°/.test(e.text)))
  await page.evaluate(() => window.__ROVER_SIM__.setHeadPosition(-0.96, 0.34, 0.12))
  await page.waitForFunction(() => rtc.remoteLevel() > 0.002)
  await page.waitForFunction(() => document.querySelector('#btn-head-test').ariaPressed === 'false' &&
    rtc.received.some(e => e.type === 'session.thinking.append' && e.text?.startsWith('[空间方位]') && /说话声位于 1\d\d°/.test(e.text)))
  await page.waitForTimeout(500)
  await page.waitForFunction(() => window.__ROVER_SIM__.getTrace().filter(e => e.type === 'voice_push').length ===
    rtc.voiceSends.length)
  const { pushes, received, sends } = await page.evaluate(() => ({
    pushes: window.__ROVER_SIM__.getTrace().filter(e => e.type === 'voice_push'),
    received: rtc.received.filter(e => e.type === 'session.thinking.append' && e.text?.startsWith('[空间方位]')),
    sends: rtc.voiceSends,
  }))
  const { CameraCompass } = await import('../src/camera-compass.ts')
  const { sensorText } = await import('../shared/sensor.ts')
  const compass = new CameraCompass(true)
  assert.ok(pushes.length >= 2)
  assert.ok(received.every(e => !('content' in e)))
  assert.equal(pushes.at(-1).sensor.voice.direction, 'right')
  assert.deepEqual(received.map(e => e.text), pushes.map(e => sensorText(compass.spatialState(0, e.sensor.voice))))
  assert.deepEqual(received.map(e => e.text), sends.map(e => e.text))
  for (let i = 1; i < sends.length; i++) {
    const gap = sends[i].time - sends[i - 1].time
    assert.ok(gap >= 400, 'OpenAI 声源推送间隔仅 ' + gap + 'ms')
  }
  await page.evaluate(() => window.__ROVER_SIM__.setHeadPosition(0, 0.34, 0.62))
}

async function checkVirtualVideo(page) {
  const diff = await page.evaluate(() => {
    const ctx = new OffscreenCanvas(90, 160).getContext('2d', { willReadFrequently: true })
    const top = source => {
      ctx.drawImage(source, 0, 0, 90, 160)
      return ctx.getImageData(0, 0, 90, 10).data
    }
    const preview = top(document.querySelector('#rover-camera'))
    const remote = top(rtc.video)
    let changed = 0
    for (let i = 0; i < preview.length; i += 4) if (Math.abs(preview[i] - remote[i]) > 40) changed++
    return changed / (90 * 10)
  })
  assert.ok(diff < 0.1, 'OpenAI 实收视频顶部与无叠字预览不一致')
  await page.evaluate(() => {
    const ctx = new OffscreenCanvas(45, 80).getContext('2d', { willReadFrequently: true })
    rtc.pixels = () => {
      ctx.drawImage(rtc.video, 0, 0, 45, 80)
      return ctx.getImageData(0, 0, 45, 80).data
    }
    rtc.front = rtc.pixels()
    rtc.frontDiff = () => {
      const frame = rtc.pixels()
      let changed = 0
      for (let i = 0; i < frame.length; i += 4) if (Math.abs(frame[i] - rtc.front[i]) > 32) changed++
      return changed / (45 * 80)
    }
  })
  await checkVirtualVoice(page)
  // 对端先收到试音结束后复位的正面画面，避免将声源位移误认成收起面板后转头。
  await page.waitForFunction(() => rtc.frontDiff() < 0.02)
  await page.click('#btn-panel-close')
  await page.waitForSelector('#app[data-panel-open="false"]')
  await send(page, ...delegation(4, ['look', 'turn', { azimuth_deg: 357 }]))
  assert.equal((await replies(page, 'turn')).turn.view_azimuth_deg, 357)
  await page.waitForFunction(() => rtc.frontDiff() > 0.03)
  assert.equal(await page.getAttribute('#app', 'data-panel-open'), 'false')
  assert.ok(await page.evaluate(() => rtc.tracks.every(t => t.kind !== 'video')))
}

async function stopVideo(page) {
  await page.click('#btn-camera')
  await page.waitForFunction(() => rtc.tracks.some(t => t.kind === 'video' && t.readyState === 'ended') &&
    !rtc.peers[0].pc.getSenders().some(s => s.track?.kind === 'video'))
  assert.equal(await page.getAttribute('#btn-camera', 'aria-pressed'), 'false')
  await page.waitForFunction(() => rtc.received.some(e => e.type === 'session.thinking.append' &&
    e.delegation_id === null && !('content' in e) && e.text === '前摄已关闭，之前的画面仅供回顾，当前没有实时画面。'))
}

export function delegation(n, ...calls) {
  const id = 'd' + n
  const response = { id: 'r' + n }
  const wrap = event => ({ type: 'response.event', delegation_id: id, event })
  return [
    { type: 'session.delegation.created', delegation: { id, target: 'responses', response_id: response.id } },
    wrap({ type: 'response.created', response }),
    ...calls.map(([name, call_id, args]) => wrap({
      type: 'response.output_item.done', item: { type: 'function_call', name, call_id, arguments: JSON.stringify(args) },
    })),
    wrap({ type: 'response.completed', response: { ...response, output: [] } }),
  ]
}

async function replies(page, ...ids) {
  await page.waitForFunction(() => rtc.received.some(e => e.type === 'response.create'))
  const batch = await page.evaluate(() => rtc.received.splice(0).filter(e => e.type.startsWith('response.')))
  assert.deepEqual(batch.map(e => e.type), [...ids.map(() => 'response.item.create'), 'response.create'])
  assert.ok(batch.every(e => e.event_id && !('delegation_id' in e)))
  const results = Object.fromEntries(batch.slice(0, -1).map(({ item }) => {
    assert.equal(item.type, 'function_call_output')
    return [item.call_id, JSON.parse(item.output)]
  }))
  assert.deepEqual(Object.keys(results).sort(), ids.sort())
  return results
}

async function checkTools({ page, sent }) {
  const move = ['move', 'first', { direction: 'forward', step: 'small' }]
  const first = delegation(1, move, ['emote', 'second', { preset: 'happy' }])
  // 静止时双方都在说话，已经创建的委派仍然有效。
  await send(page, ...first.slice(0, 2),
    { type: 'session.output_transcript.delta', delta: '准备好了' },
    { type: 'session.input_transcript.delta', start_ms: 0, end_ms: 320, delta: '前进' },
    ...first.slice(2))
  const results = await replies(page, 'first', 'second')
  assert.equal(results.first.direction, 'forward')
  assert.equal(results.second.preset, 'happy')
  const { epoch, pose } = (await snapshot(page)).state
  assert.ok(pose.travel_m > 0)

  assert.ok(!sent.some(m => m.type === 'interrupt'))
  await send(page, ...delegation(5, ['look', 'turning', { azimuth_deg: 344 }]))
  await page.waitForFunction(() => window.__ROVER_DEBUG__.state.pose.moving)
  const concurrent = delegation(2, ['move', 'concurrent', move[2]])
  await send(page, ...concurrent.slice(0, 2),
    { type: 'input_audio_buffer.speech_started', audio_start_ms: 580 },
    { type: 'session.input_transcript.delta', start_ms: 580, end_ms: 900, delta: '等等' })
  assert.equal((await replies(page, 'turning')).turning.view_azimuth_deg, 344)
  await send(page, ...concurrent.slice(2))
  assert.equal((await replies(page, 'concurrent')).concurrent.direction, 'forward')
  await send(page, ...delegation(3, ['look', 'fresh', { azimuth_deg: 320 }]))
  assert.equal((await replies(page, 'fresh')).fresh.view_azimuth_deg, 320)
  assert.ok(!sent.some(m => m.type === 'interrupt'))
  assert.equal((await snapshot(page)).state.epoch, epoch)
  assert.equal(await page.evaluate(() => document.querySelector('#remote-audio').muted), false)
  const traces = sent.filter(m => m.type === 'client_trace').map(m => m.event)
  assert.ok(traces.some(e => e.type === 'transcript' && e.source === 'user' && e.text === '等等'))
  assert.ok(traces.some(e => e.event?.type === 'function_call_output' && e.event.call_id === 'turning'))
}

async function verifyCall(fixture, input) {
  const { page, url, messages } = fixture
  await page.addInitScript(installPeer, { openai: true })
  await openRover(page, url)
  assert.ok(await page.evaluate(() => rtc.h264?.length), '当前浏览器未提供 H.264 解码能力')
  const { health } = messages.find(m => m.type === 'hello')
  assert.ok(health.openaiConfigured && health.openaiModel === model)
  assert.equal(await page.inputValue('#provider-select'), 'gemini-live-1')
  await page.selectOption('#provider-select', 'openai')
  await page.selectOption('#input-mode', input)
  await page.evaluate(() => { rtc.remoteVolume.value = 0 })
  const [issued] = await Promise.all([page.waitForResponse(url + '/api/session'), page.click('#btn-session')])
  assert.equal(issued.status(), 200)
  assert.equal(issued.request().method(), 'POST')
  const request = issued.request().postDataJSON()
  assert.ok(request.provider === 'openai' && request.callId && request.offerSdp?.startsWith('v=0'))
  await page.waitForFunction(() => rtc.peers[0]?.channel?.readyState === 'open')
  assert.equal(await page.evaluate(() => rtc.peers[0].channel.label), 'oai-events')
  assert.equal(await page.getAttribute('#status-word', 'data-active'), 'false')
  assert.ok(await page.isDisabled('#provider-select'))
  await send(page, { type: 'session.started', session: { id: sessionId, model } })
  await page.waitForSelector('#status-word[data-active="true"]')
  assert.ok(await page.isDisabled('#provider-select'))
  await checkAutoVideo(page)
  if (input === 'virtual') await checkVirtualVideo(page)
  else {
    await checkAudio(page)
    await stopVideo(page)
    await page.screenshot({ path: preview('desktop'), scale: 'css', animations: 'disabled' })
    await checkTools(fixture)
  }

  const before = (await snapshot(page)).state.epoch
  const [revoked] = await Promise.all([page.waitForResponse(url + '/api/session/revoke'), (async () => {
    await page.click('#btn-session')
    await page.waitForFunction(() => rtc.received.some(e => e.type === 'session.close'))
    assert.equal(await page.evaluate(() => rtc.peers[0].client.readyState), 'open')
    await send(page, { type: 'session.closed' })
  })()])
  assert.equal(revoked.request().method(), 'POST')
  assert.deepEqual(revoked.request().postDataJSON(), { provider: 'openai', sessionId })
  assert.equal((await revoked.json()).revoked, true)
  await waitStopped(page, before)
  await page.waitForFunction(() => !document.querySelector('#provider-select').disabled &&
    rtc.peers[0].pc.connectionState === 'closed' && rtc.peers[0].channel.readyState === 'closed' &&
    rtc.camera.readyState === 'ended' && rtc.tracks.every(t => t.readyState === 'ended'))
  assert.equal(await page.getAttribute('#btn-camera', 'aria-pressed'), 'false')
  assert.equal(await page.evaluate(() => rtc.cameraRequests), input === 'device' ? 1 : 0)
  assert.equal(await page.evaluate(() => rtc.frames.length), 0, 'OpenAI 不应发送 Gemini 图片帧')
  assert.deepEqual(await page.evaluate(() => rtc.errors), [])
  if (input === 'virtual') await page.click('#btn-panel')
  await page.selectOption('#provider-select', 'gemini-live-1')
  assert.ok(await page.isEnabled('#btn-session'))
  assert.match(await page.innerText('#btn-session'), /开始/)
}

export async function verifyOpenAI(browser) {
  let peer
  const upstream = []
  const openai = {
    apiKey: 'test-only', model, delegationModel: 'gpt-5.4-mini',
    async fetch(url, init) {
      upstream.push('create')
      const { transport } = await new Request(url, init).json()
      const sdp = await peer.evaluate(offer => rtc.answerSdp(offer), transport.sdp)
      return Response.json({ session: { id: sessionId }, transport: { type: 'webrtc', sdp } }, { status: 201 })
    },
    attach() {
      const ws = new EventEmitter()
      ws.send = data => {
        upstream.push(JSON.parse(data).type)
        queueMicrotask(() => ws.emit('message', Buffer.from('{"type":"session.closed"}')))
      }
      ws.terminate = () => {}
      queueMicrotask(() => ws.emit('open'))
      return ws
    },
  }
  await withRover(browser, { mobile: true }, unavailable)
  await withRover(browser, { openai, dryRun: true }, unavailable)
  assert.deepEqual(upstream, [])
  for (const input of ['device', 'virtual']) {
    await withRover(browser, { openai }, async fixture => {
      peer = fixture.page
      await verifyCall(fixture, input)
      assert.deepEqual(upstream.splice(0), ['create', 'session.close'])
    })
  }
  console.log('OpenAI 本机 WebRTC 验证通过，已检查服务切换、双向音频、视频轨、工具委派、并发转写和撤销')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const browser = await launchBrowser()
  try {
    await verifyOpenAI(browser)
  } finally {
    await browser.close()
  }
}
