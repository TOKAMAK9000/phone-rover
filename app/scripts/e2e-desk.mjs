import assert from 'node:assert/strict'
import { openRover, snapshot, waitStopped } from './e2e-local.mjs'
import { installPeer } from './e2e-peer.mjs'
import { checkFrames, idle, live, speaking } from './e2e-webrtc.mjs'
import { makeVideo } from './e2e-video.mjs'
import { checkSimulation, simSnapshot, verifyTimeline } from './e2e-sim.mjs'

const { HUD, JPEG_HEIGHT, JPEG_WIDTH, VIDEO_HEIGHT, VIDEO_WIDTH } = await import('../src/camera-jpeg.ts')
const SAMPLE_WIDTH = JPEG_WIDTH / 4
const SAMPLE_HEIGHT = JPEG_HEIGHT / 4

async function toggle(page, id, on) {
  if (id === 'camera') await page.hover('#btn-session')
  const button = page.locator('#btn-' + id)
  assert.equal(await button.getAttribute('aria-pressed'), String(!on), id)
  await button.click()
  await page.locator(`#btn-${id}[aria-pressed="${on}"]`).waitFor({ state: 'attached' })
}

// 只在桌面离线页观察 Chromium 自带的模拟设备，不改双端通话页的采集禁令。
export async function checkFakeMic(page) {
  assert.equal(await page.getAttribute('#app', 'data-rover-mode'), 'mock')
  assert.equal(await page.getAttribute('#app', 'data-call-active'), 'false')
  const tracks = await page.evaluateHandle(() => {
    const devices = navigator.mediaDevices
    const capture = devices.getUserMedia.bind(devices)
    const tracks = []
    devices.getUserMedia = async constraints => {
      const stream = await capture(constraints)
      tracks.push(...stream.getTracks())
      return stream
    }
    return tracks
  })
  const states = () => tracks.evaluate(list => list.map(t => [t.kind, t.readyState]))
  await toggle(page, 'monitor', true)
  await toggle(page, 'head-mic', true)
  assert.equal(await page.getAttribute('#btn-monitor', 'aria-pressed'), 'false', '开麦后未自动关闭监听')
  assert.deepEqual(await states(), [['audio', 'live']])
  await toggle(page, 'head-mic', false)
  assert.deepEqual(await states(), [['audio', 'ended']], '关麦后未释放音轨')
  await tracks.dispose()
}

// 用同一采样方式对比画面。远端只读取应答端数据通道实际收到的 JPEG。
async function pixels(page, index = null, nearFrame = false) {
  const data = await page.evaluate(async ({
    index, nearFrame, hudHeight, jpegWidth, jpegHeight, videoWidth, videoHeight, sampleWidth, sampleHeight,
  }) => {
    const canvas = document.createElement('canvas')
    canvas.width = sampleWidth
    canvas.height = sampleHeight
    const ctx = canvas.getContext('2d')
    let source = document.querySelector('#rover-camera')
    if (index === 'capture' || index === 'near') {
      const api = window.__ROVER_SIM__
      const { dataUrl, roverView } = api.captureRoverCamera()
      if (index === 'near' && roverView.monitorVisible !== true) throw new Error('近景截图未识别显示器')
      const view = api.getSnapshot().roverView
      if (!dataUrl.startsWith('data:image/jpeg;base64,') || atob(dataUrl.split(',')[1]).length >= 46 * 1024 ||
          Object.keys(view).some(key => view[key] !== roverView[key])) {
        throw new Error('截图或截图的视锥信息无效')
      }
      const img = new Image()
      img.src = dataUrl
      await img.decode()
      source = img
    } else if (index !== null) {
      const bytes = Uint8Array.from(atob(rtc.frames.at(index).data), c => c.charCodeAt(0))
      source = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }))
    } else {
      // 预览独立限帧，高刷新率显示器的两次动画回调可能仍早于下一次绘制。
      await new Promise(resolve => setTimeout(resolve, 65))
      await new Promise(requestAnimationFrame)
      if (!source.getContext('2d')) throw new Error('预览不可读取')
    }
    const expectedWidth = index === null ? videoWidth : jpegWidth
    const expectedHeight = index === null ? videoHeight : jpegHeight
    if (source.width !== expectedWidth || source.height !== expectedHeight) {
      throw new Error(`画面尺寸应为 ${expectedWidth}×${expectedHeight}`)
    }
    if (typeof index === 'number') {
      // 全分辨率检查实收图，缩小后白色笔画会与黑底混色。
      const top = new OffscreenCanvas(jpegWidth, hudHeight + 1).getContext('2d')
      top.drawImage(source, 0, 0)
      const rgba = top.getImageData(0, 0, jpegWidth, hudHeight + 1).data
      let dark = 0, white = 0
      for (let i = 0; i < jpegWidth * hudHeight * 4; i += 4) {
        if (Math.max(rgba[i], rgba[i + 1], rgba[i + 2]) < 70) dark++
        if (Math.min(rgba[i], rgba[i + 1], rgba[i + 2]) > 185) white++
      }
      const minWhite = Math.max(30, Math.round(80 * jpegWidth / 640))
      if (dark < jpegWidth * hudHeight * 0.65 || white < minWhite) throw new Error('实收 JPEG 顶部缺少黑底白字')
      if (nearFrame) {
        // 暂停的近景彩条足够亮，直接核对黑底下沿及预览上方的同一区域。
        const previewEl = document.querySelector('#rover-camera')
        const previewHudHeight = Math.round(hudHeight * previewEl.height / jpegHeight)
        const preview = previewEl.getContext('2d').getImageData(0, 0, previewEl.width, previewHudHeight).data
        const bright = (data, width, y) => {
          let n = 0
          for (let i = y * width * 4; i < (y + 1) * width * 4; i += 4) if (data[i + 1] > 140) n++
          return n
        }
        const maxHudBright = Math.round(100 * jpegWidth / 640)
        const minBodyBright = Math.round(500 * jpegWidth / 640)
        if (bright(rgba, jpegWidth, hudHeight - 1) > maxHudBright || bright(rgba, jpegWidth, hudHeight) < minBodyBright) {
          throw new Error('JPEG 黑底高度与 HUD 不符')
        }
        const minPreviewBright = Math.round(500 * previewEl.width / 640)
        for (let y = 0; y < previewHudHeight; y++) {
          if (bright(preview, previewEl.width, y) < minPreviewBright) throw new Error('预览被叠字遮挡')
        }
      }
    }
    ctx.drawImage(source, 0, 0, sampleWidth, sampleHeight)
    source.close?.()
    return btoa(String.fromCharCode(...ctx.getImageData(0, 0, sampleWidth, sampleHeight).data))
  }, {
    index,
    nearFrame,
    hudHeight: HUD.height,
    jpegWidth: JPEG_WIDTH,
    jpegHeight: JPEG_HEIGHT,
    videoWidth: VIDEO_WIDTH,
    videoHeight: VIDEO_HEIGHT,
    sampleWidth: SAMPLE_WIDTH,
    sampleHeight: SAMPLE_HEIGHT,
  })
  return Buffer.from(data, 'base64')
}

function changed(a, b) {
  let n = 0
  for (let i = 0; i < a.length; i += 4) {
    if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > 32) n++
  }
  return n * 4 / a.length
}

// 画面缩小到 1/4 后只跳过状态条，主体仍按原来的逐像素阈值比较。
function bodyDiff(a, b) {
  const offset = Math.ceil(HUD.height / 4) * SAMPLE_WIDTH * 4
  return changed(a.subarray(offset), b.subarray(offset))
}

async function preset(page, id) {
  await page.click(`[data-head="${id}"]`)
  return (await snapshot(page)).headPosition
}

async function checkHead(page) {
  const { headPosition: start, headScreen: { x, y } } = await snapshot(page)
  const front = await pixels(page)
  const { roverView, audio } = await simSnapshot(page)
  assert.equal(audio.inputMode, 'virtual')
  assert.ok(roverView.userHeadVisible && !roverView.monitorVisible)
  assert.ok(Math.abs(roverView.headBearing_deg) < 1 && Math.abs(roverView.headDistance_m - 0.57) < 0.05)
  assert.ok(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.matches('#sim-host canvas'), { x, y }),
    '头部中心未落在可操作的三维场景内')
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 100, y - 40, { steps: 8 })
  await page.mouse.up()
  const { headPosition: end } = await snapshot(page)
  assert.ok(Math.hypot(end.x - start.x, end.z - start.z) > 0.06, '拖动未改变头部水平位置')
  assert.equal(end.y, start.y)
  await page.mouse.move(0, 0)
  assert.deepEqual((await snapshot(page)).headPosition, end, '松开指针后仍在拖动')
  assert.ok(changed(front, await pixels(page)) > 0.01, '拖动后前摄画面没有明显变化')
  assert.ok((await preset(page, 'left')).x > 0.5)
  assert.ok((await preset(page, 'right')).x < -0.5)
  assert.ok((await preset(page, 'far')).z > 1.2)
  await page.evaluate(() => window.__ROVER_SIM__.setHeadPosition(0.85, 0.32, 0.08))
  const side = await simSnapshot(page)
  assert.deepEqual(side.headPosition, { x: 0.85, y: 0.32, z: 0.08 })
  assert.ok(!side.roverView.userHeadVisible && Math.abs(side.roverView.headBearing_deg) > 70)
  await page.evaluate(({ x, y, z }) => window.__ROVER_SIM__.setHeadPosition(x, y, z), start)
  await preset(page, 'left')
  assert.deepEqual(await preset(page, 'front'), start)
  const height = page.locator('#head-height')
  await height.press('End')
  const high = (await snapshot(page)).headPosition
  assert.equal(high.y, Number(await height.inputValue()))
  assert.ok(high.y > 0.65)
  assert.ok(changed(front, await pixels(page)) > 0.01, '调整高度后前摄没有变化')
  await height.fill(String(start.y))
  assert.deepEqual((await snapshot(page)).headPosition, start)
  await toggle(page, 'monitor', true)
  await toggle(page, 'monitor', false)
}

async function checkStoppedVideo(page) {
  const counts = () => page.evaluate(() => [rtc.frames.length, rtc.encodes.length])
  const stopped = await counts()
  await page.waitForTimeout(1350)
  assert.deepEqual(await counts(), stopped, '关闭画面或挂断后仍在编码或发帧')
}

async function checkVirtualVideo(page) {
  await page.waitForFunction(() => rtc.frames.length >= 3)
  assert.equal(await page.getAttribute('#btn-camera', 'aria-pressed'), 'true')
  assert.equal(await page.getAttribute('#btn-mute', 'aria-pressed'), 'false')
  const preview = await pixels(page)
  checkFrames(await page.evaluate(() => rtc.frames.map(({ data, preview, ...info }) => info)))
  for (let i = 0; i < 3; i++) {
    const matching = await page.evaluate(i => rtc.frames[i].preview, i)
    assert.ok(matching, '未找到实收 JPEG 对应的同帧预览')
    const diff = bodyDiff(Buffer.from(matching, 'base64'), await pixels(page, i))
    assert.ok(diff < 0.01, `远端第 ${i + 1} 帧与头部预览不符，差异 ${diff}`)
  }
  // 收起面板后移动声源模型，不读取预览，验证发送端仍主动重绘。
  await page.click('#btn-panel-close')
  await page.waitForSelector('#app[data-panel-open="false"]')
  const count = await page.evaluate(() => {
    window.__ROVER_SIM__.setHeadPosition(0.16, 0.34, 0.62)
    return rtc.frames.length
  })
  await page.waitForFunction(n => rtc.frames.length >= n + 2, count)
  assert.ok(bodyDiff(preview, await pixels(page, -1)) > 0.01, '面板收起后仍在重复旧画面')
  assert.equal(await page.getAttribute('#app', 'data-panel-open'), 'false')
  await toggle(page, 'camera', false)
  await checkStoppedVideo(page)
  await page.click('#btn-panel')
  await preset(page, 'front')
  return preview
}

// 略过声源切换和网络缓冲，跨多个音节采样，避免把音节间的静音算作距离衰减。
async function levels(page, duration = 1000) {
  await page.waitForTimeout(350)
  return page.evaluate(async duration => {
    const samples = []
    const until = performance.now() + duration
    do {
      const { headRms, virtualMicRms } = window.__ROVER_SIM__.getSnapshot().audio
      const { headLevel, virtualMicLevel } = window.__ROVER_DEBUG__
      samples.push([headRms, virtualMicRms, rtc.remoteLevel(), headLevel, virtualMicLevel])
      await new Promise(resolve => setTimeout(resolve, 30))
    } while (performance.now() < until || samples.length < 10)
    const rms = i => Math.sqrt(samples.reduce((sum, row) => sum + row[i] ** 2, 0) / samples.length)
    return { head: rms(0), mix: rms(1), remote: rms(2), headLevel: rms(3), virtualMicLevel: rms(4) }
  }, duration)
}

async function playHeadWav(page, sample) {
  // 一秒单声道 PCM，8 kHz、16 位。
  const wav = Buffer.alloc(44 + 16000)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24)
  wav.writeUInt32LE(16000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  for (let i = 0; i < 8000; i++) wav.writeInt16LE(sample(i), 44 + 2 * i)
  await page.evaluate(async base64 => {
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
    const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }))
    try {
      await window.__ROVER_SIM__.playHeadAudio(url)
    } finally {
      URL.revokeObjectURL(url)
    }
  }, wav.toString('base64'))
}

async function checkHeadCalibration(page) {
  // 同一段变调人声的基频与多次谐波一起通过浏览器 HRTF，按整段 RMS 调整输入。
  let phase = 0
  const voice = Float64Array.from({ length: 8000 }, (_, i) => {
    phase += 2 * Math.PI * (180 + 25 * Math.sin(2 * Math.PI * 5 * i / 8000)) / 8000
    return Math.sin(phase) + 0.48 * Math.sin(2 * phase) + 0.32 * Math.sin(3 * phase) +
      0.24 * Math.sin(4 * phase) + 0.18 * Math.sin(7 * phase) + 0.12 * Math.sin(12 * phase)
  })
  const rms = Math.sqrt(voice.reduce((sum, x) => sum + x * x, 0) / voice.length)
  const peak = voice.reduce((max, x) => Math.max(max, Math.abs(x)), 0)
  const full = rms * 32700 / (peak * 32768)
  async function measure(target) {
    await playHeadWav(page, i => Math.round(voice[i] * target * 32768 / rms))
    const { head, mix, remote } = await levels(page, 320)
    return { target, head, mix, remote, ratio: mix / head }
  }
  const readings = []
  for (const target of [0.02, 0.035, 0.05]) readings.push(await measure(target))
  const near = await measure(full)
  await preset(page, 'far')
  const far = await measure(full)
  await preset(page, 'front')
  console.log('头部多谐波 WAV 校准', JSON.stringify({ readings, near, far }))
  for (const sample of [...readings, near, far]) {
    const detail = JSON.stringify(sample)
    assert.ok(Math.abs(sample.head / sample.target - 1) < 0.06, '头部原始电平异常 ' + detail)
  }
  for (const sample of readings) {
    assert.ok(sample.ratio >= 0.8 && sample.ratio <= 1, '正前混音增益异常 ' + JSON.stringify(sample))
  }
  assert.ok(near.mix < 0.96 && far.mix > 0.01 && near.ratio > far.ratio * 1.8,
    '满幅远距衰减异常 ' + JSON.stringify({ near, far }))
}

export async function checkHeadWav(page) {
  await playHeadWav(page, i => 9000 * Math.sin(2 * Math.PI * 440 * i / 8000))
  const playing = await levels(page, 320)
  assert.ok(playing.head > 0.05 && playing.mix > 0.01 && playing.remote > 0.01,
    '头部 WAV 未送达远端 ' + JSON.stringify(playing))
  await page.locator('#btn-head-test[aria-pressed="false"]').waitFor({ state: 'attached' })
  const ended = await levels(page, 320)
  assert.ok(ended.head < 0.001 && ended.mix < 0.001 && ended.remote < 0.003, 'WAV 播完后仍有声音')
}

async function checkDistance(page) {
  await toggle(page, 'head-test', true)
  const readings = []
  for (const id of ['front', 'far', 'front', 'far']) {
    await preset(page, id)
    readings.push(await levels(page, 1200))
  }
  await toggle(page, 'head-test', false)
  await preset(page, 'front')
  for (const sample of readings) {
    assert.ok(sample.head > 0.02 && sample.headLevel > 0.02 &&
      sample.mix > 0.002 && sample.virtualMicLevel > 0.002 && sample.remote > 0.002,
      '头部、混音或远端没有收到试音 ' + JSON.stringify(sample))
  }
  for (const key of ['mix', 'remote']) {
    const [near1, far1, near2, far2] = readings.map(r => r[key])
    assert.ok(Math.min(near1, near2) > Math.max(far1, far2) * 1.4,
      key + ' 两次近距与远距采样未显示明显衰减 ' + JSON.stringify(readings))
  }
  console.log('头部试音远端实收均方根（近、远、近、远）', readings.map(r => r.remote.toFixed(4)))
}

async function faceScreen(page) {
  assert.equal(await page.getAttribute('#app', 'data-rover-mode'), 'mock')
  let angle = (await snapshot(page)).state.pose.turn_rad
  for (let i = 0; i < 12 && angle < Math.PI - 0.16; i++) {
    await page.click('[data-move="left"]')
    await page.waitForFunction(before => {
      const { pose, stopState } = window.__ROVER_DEBUG__.state
      return !pose.moving && stopState === 'ready' && pose.turn_rad > before
    }, angle)
    angle = (await snapshot(page)).state.pose.turn_rad
  }
  assert.ok(Math.abs(angle - Math.PI) < 0.2, '模拟车未转向桌后显示器')
  const { roverView } = await simSnapshot(page)
  assert.ok(roverView.monitorVisible && !roverView.userHeadVisible)
}

async function checkPlayback(page) {
  const before = (await snapshot(page)).state.epoch
  const lastVoice = (await simSnapshot(page)).voiceDirection.timestamp_ms
  assert.equal((await snapshot(page)).mediaKind, 'idle')
  assert.equal(await page.getAttribute('#media-file', 'accept'), 'video/*')
  const idleScreen = await pixels(page)
  let dark = 0
  for (let i = 0; i < idleScreen.length; i += 4) {
    if (Math.max(idleScreen[i], idleScreen[i + 1], idleScreen[i + 2]) < 105) dark++
  }
  assert.ok(dark > idleScreen.length / 4 * 0.16, '未选择视频时没有看到深灰屏幕')
  assert.ok(changed(idleScreen, await pixels(page)) < 0.005, '空闲屏幕不应有动画')

  const file = await makeVideo(page)
  await speaking(page, 'desk-video')
  const chooser = page.waitForEvent('filechooser')
  await page.click('#btn-file')
  await (await chooser).setFiles(file)
  await page.waitForFunction(() => window.__ROVER_DEBUG__.mediaKind === 'file' && window.__ROVER_DEBUG__.videoPlaying)
  const playing = await levels(page)
  assert.ok(playing.head < 0.001 && playing.mix < 0.001,
    '播放含音轨视频时虚拟麦克风未保持静音 ' + JSON.stringify(playing))
  const frame = await pixels(page)
  assert.ok(changed(idleScreen, frame) > 0.15, '载入视频后前摄未拍到明显画面变化')
  assertPattern(frame)

  await toggle(page, 'playback', false)
  const still = await pixels(page)
  assertPattern(still)
  await page.waitForTimeout(450)
  assert.ok(changed(still, await pixels(page)) < 0.002, '暂停视频后画面仍在变化')
  await toggle(page, 'playback', true)
  let motion = 0
  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(150)
    motion = Math.max(motion, changed(still, await pixels(page)))
  }
  assert.ok(motion > 0.025, '恢复播放后未看到移动的白色图案')
  const resumed = await levels(page, 500)
  assert.ok(resumed.head < 0.001 && resumed.mix < 0.001, '恢复播放后虚拟麦克风未保持静音')
  await toggle(page, 'playback', false)
  await page.evaluate(() => window.__ROVER_SIM__.loadMonitorVideo('/assets/sample.mp4'))
  await page.locator('#btn-playback[aria-pressed="true"]').waitFor()
  await page.waitForTimeout(250)
  assert.ok(changed(still, await pixels(page)) > 0.10, '同源 MP4 未替换显示器上的彩条')
  await toggle(page, 'playback', false)
  await page.evaluate(async base64 => {
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
    const url = URL.createObjectURL(new Blob([bytes], { type: 'video/webm' }))
    try {
      await window.__ROVER_SIM__.loadMonitorVideo(url)
    } finally {
      URL.revokeObjectURL(url)
    }
  }, file.buffer.toString('base64'))
  const injected = await levels(page, 600)
  assert.ok(injected.head < 0.001 && injected.mix < 0.001, '脚本载入视频后虚拟麦克风未保持静音')
  assertPattern(await pixels(page))
  assert.equal((await snapshot(page)).state.epoch, before, '播放视频误触发打断')
  const afterVoice = (await simSnapshot(page)).voiceDirection
  assert.ok(!afterVoice.detected || afterVoice.timestamp_ms === lastVoice, '播放视频影响了用户声源方位')
  // 固定同一帧，避免把运动图案的位移误判为 JPEG 与预览不一致。
  await toggle(page, 'playback', false)
  await page.waitForTimeout(300)
}

function assertPattern(frame) {
  const counts = [0, 0, 0]
  for (let i = 0; i < frame.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      if (frame[i + c] > 80 + Math.max(frame[i + (c + 1) % 3], frame[i + (c + 2) % 3])) counts[c]++
    }
  }
  assert.ok(counts.every(n => n > frame.length / 4 * 0.012), '前摄未拍到视频彩条 ' + counts)
}

async function checkNearMonitor(page, far) {
  const target = { x_m: 0.19, z_m: -0.22, turn_rad: Math.PI }
  await page.evaluate(pose => window.__ROVER_SIM__.setRoverPose(pose), target)
  const { pose, roverView } = await simSnapshot(page)
  for (const [key, value] of Object.entries(target)) assert.equal(pose[key], value)
  assert.equal(roverView.monitorVisible, true, '近景快照未识别占满画面的显示器')
  const preview = await pixels(page)
  assert.ok(changed(far, preview) > 0.3, '靠近显示器后仍是远景')
  // 此处视锥只覆盖暂停彩条的最右侧黄条及可能经过的白色矩形。
  let matches = 0
  for (let i = 0; i < preview.length; i += 4) {
    if (preview[i] > 210 && preview[i + 1] > 180 && (preview[i + 2] < 80 || preview[i + 2] > 210)) matches++
  }
  assert.ok(matches > preview.length / 4 * 0.9, '近景预览与视频右侧图案不符')
  assert.ok(changed(preview, await pixels(page, 'near')) < 0.01, '近景截图与预览不符')
  const index = await page.evaluate(() => rtc.frames.length)
  await page.waitForFunction(i => rtc.frames.length > i, index)
  assert.ok(bodyDiff(preview, await pixels(page, index, true)) < 0.01, '近景远端 JPEG 主体与预览不符')
  return { index, roverView }
}

export async function verifyDesk(fixture) {
  assert.deepEqual([VIDEO_WIDTH, VIDEO_HEIGHT, JPEG_WIDTH, JPEG_HEIGHT], [720, 1280, 360, 640])
  assert.ok(HUD.x >= 0 && HUD.lineHeight > 0 && HUD.height === HUD.lineHeight * 2 &&
    HUD.baseline > 0 && HUD.baseline < HUD.lineHeight && HUD.cell > 0 &&
    typeof HUD.font === 'string' && HUD.font.length > 0)
  const { page, url, sent } = fixture
  await page.addInitScript(installPeer, { virtual: true })
  await openRover(page, url)
  assert.equal((await snapshot(page)).inputMode, 'virtual')
  assert.equal(await page.getAttribute('#btn-head-mic', 'aria-pressed'), 'false')
  await checkHead(page)
  // 以试音启动，保持本实验禁止设备采集。测量独立声源时远端保持安静。
  await page.evaluate(() => { rtc.remoteVolume.value = 0 })
  await toggle(page, 'head-test', true)
  await page.click('#btn-session')
  await live(page)
  await page.waitForFunction(() => window.__ROVER_SIM__.getSnapshot().sensor.voice.detected)
  await toggle(page, 'head-test', false)
  // 经真实数据通道注入未知事件及重复调用，检查回显去重。
  await page.evaluate(() => {
    const emote = { event_type: 'function_call', call_id: 'desk-repeat', name: 'emote', arguments: { preset: 'curious' } }
    rtc.send({ events: [{ event_type: 'sim.unexpected' }, emote, emote] })
  })
  await page.waitForFunction(() => {
    const trace = window.__ROVER_SIM__.getTrace()
    return trace.some(e => e.type === 'function_result' && e.call_id === 'desk-repeat')
  })
  assert.equal(sent.filter(m => m.type === 'tool_call' && m.callId === 'desk-repeat').length, 1)
  const front = await checkVirtualVideo(page)
  await checkHeadCalibration(page)
  await checkHeadWav(page)
  await checkDistance(page)
  await faceScreen(page)
  await page.evaluate(() => { rtc.remoteVolume.value = 0.4 })
  await checkPlayback(page)
  assert.ok(!sent.some(msg => msg.type === 'interrupt'), '播放视频误触发打断')
  const capture = await pixels(page, 'capture')
  assertPattern(capture)
  assert.ok(changed(await pixels(page), capture) < 0.01, '截图接口返回画面与预览不符')
  const count = await page.evaluate(() => rtc.frames.length)
  await toggle(page, 'camera', true)
  await page.waitForFunction(n => rtc.frames.length > n, count)
  const screen = await pixels(page, -1)
  assertPattern(screen)
  assert.ok(bodyDiff(front, screen) > 0.12, '转向后收到旧画面')
  assert.ok(bodyDiff(await pixels(page), screen) < 0.01, '远端 JPEG 主体与显示器预览不符')
  const near = await checkNearMonitor(page, screen)

  const before = (await snapshot(page)).state.epoch
  const [voice] = await Promise.all([
    levels(page, 550),
    page.evaluate(() => window.__ROVER_SIM__.playHeadAudio({ durationMs: 1400 })),
  ])
  assert.ok(voice.head > 0.02 && voice.remote > 0.002, '脚本注入的头部试音未送达')
  assert.equal((await snapshot(page)).state.epoch, before, '静止时试音不应打断')
  assert.ok(!sent.some(msg => msg.type === 'interrupt'))
  await page.click('#btn-session')
  await waitStopped(page, before)
  await idle(page)
  await checkStoppedVideo(page)
  assert.equal(await page.evaluate(() => rtc.cameraRequests), 0)
  assert.deepEqual(await page.evaluate(() => rtc.errors), [])
  await verifyTimeline(fixture, count, near)
  await checkSimulation(fixture, pixels, changed)
  console.log('桌面仿真验证通过，已检查拖动、预览、显示器、空间衰减、双端虚拟音视频和静止发言')
}
