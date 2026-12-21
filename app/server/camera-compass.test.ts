import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CameraCompass, configuredHfov, DEFAULT_DEVICE_HFOV_DEG, projectCompassTicks, SAMPLE_HEIGHT, SAMPLE_WIDTH, SAMPLE_Y,
  VIRTUAL_CAMERA_HFOV_DEG, wrapSigned180, type CompassTick,
} from '../src/camera-compass.ts'
import {
  encodeCameraJpeg, encodeSensorJpeg, JPEG_HEIGHT, JPEG_WIDTH, paintSensorCanvas, VIDEO_HEIGHT, VIDEO_WIDTH,
} from '../src/camera-jpeg.ts'
import { simRendererSize } from '../src/rover-sim.ts'
import { sensorSnapshot, VIRTUAL_CAMERA_VFOV_DEG } from '../shared/sensor.ts'

const rad = Math.PI / 180
const majors = (ticks: CompassTick[]) => ticks.filter(tick => tick.major)

test('方位刻度向右递增，按当前总朝向取最短转角，查询不改变画面和覆盖率', () => {
  const compass = new CameraCompass(false, 94)
  assert.equal(compass.centerAt(135), 47)
  compass.update(135, undefined, true)
  assert.equal(compass.angleToAzimuth(90), -43)
  assert.equal(compass.angleToAzimuth(330), 77)
  assert.equal(compass.centerAt(-146), 328)
  assert.equal(compass.angleToAzimuth(88, -146), -120)
  assert.equal(compass.snapshot(-146).visible_azimuth_deg, '281..15')
  assert.deepEqual(compass.snapshot(), {
    center_azimuth_deg: 47, visible_azimuth_deg: '0..94',
    explored_percent: 0, unseen_azimuth_deg: ['0..360'],
  })
})

test('只按停稳帧的有效视场统计覆盖，合并跨零空缺并保留多段盲区', () => {
  const compass = new CameraCompass(false, 88)
  compass.update(0)
  assert.deepEqual(compass.snapshot(), {
    center_azimuth_deg: 44, visible_azimuth_deg: '0..88',
    explored_percent: 22, unseen_azimuth_deg: ['80..360'],
  })
  compass.update(-80, undefined, true)
  compass.update(-160)
  assert.deepEqual(compass.snapshot().unseen_azimuth_deg, ['80..160', '240..360'])
  for (const heading of [-160, -80, -240, -320]) compass.update(heading)
  assert.equal(compass.snapshot().explored_percent, 100)
  assert.deepEqual(compass.snapshot().unseen_azimuth_deg, [])

  const gap = new CameraCompass(false, 88)
  gap.centerAt(0)
  for (const heading of [-36, -116, -196, -236]) gap.update(heading)
  assert.deepEqual(gap.snapshot().unseen_azimuth_deg, ['320..40'])
  assert.equal(gap.snapshot().explored_percent, 78)

  const portrait = new CameraCompass(false, 36)
  portrait.update(0)
  assert.deepEqual(portrait.snapshot(), {
    center_azimuth_deg: 18, visible_azimuth_deg: '0..36',
    explored_percent: 8, unseen_azimuth_deg: ['30..360'],
  })
})

test('首帧从左边缘 0° 起，左右转向和绕一圈都对齐世界方向', () => {
  assert.equal(VIRTUAL_CAMERA_HFOV_DEG, 62)
  assert.ok(Math.abs(2 * Math.atan(Math.tan(VIRTUAL_CAMERA_VFOV_DEG * rad / 2) * 9 / 16) / rad - VIRTUAL_CAMERA_HFOV_DEG) < 1e-9)
  assert.ok(VIRTUAL_CAMERA_VFOV_DEG > 93.7 && VIRTUAL_CAMERA_VFOV_DEG < 93.9)
  const compass = new CameraCompass(true, 55)
  assert.equal(compass.hfovDeg, VIRTUAL_CAMERA_HFOV_DEG)
  const initial = compass.update(156)
  assert.deepEqual(initial[0], { x: 0, deg: 0, major: true })
  assert.deepEqual(majors(initial).map(t => t.deg), [0, 30, 60])
  assert.deepEqual(initial.slice(0, 4).map(t => t.deg), [0, 10, 20, 30])
  assert.deepEqual(compass.snapshot(), {
    center_azimuth_deg: 31, visible_azimuth_deg: '0..62',
    explored_percent: 17, unseen_azimuth_deg: ['60..360'],
  })
  const left = compass.update(-114)
  assert.deepEqual(majors(left).map(t => t.deg), [270, 300, 330])
  assert.equal(left[0].x, 0)
  assert.ok(left.at(-1)!.x > 330)
  assert.deepEqual(majors(compass.update(66)).map(t => t.deg), [90, 120, 150])
  assert.deepEqual(compass.update(516), initial)
})

test('每转 7° 检查可见主刻度和透视逆投影，窄视场不补画视野外的刻度', () => {
  for (const fov of [DEFAULT_DEVICE_HFOV_DEG, VIRTUAL_CAMERA_HFOV_DEG, 78, 93.75, 120]) {
    const compass = new CameraCompass(false, fov)
    const minMajors = fov >= 60 ? 2 : 1
    for (let turn = 0; turn <= 360; turn += 7) {
      const ticks = compass.update(turn)
      assert.ok(majors(ticks).length >= minMajors)
      for (const { x, deg } of ticks) {
        assert.ok(x >= 0 && x <= SAMPLE_WIDTH)
        const ray = Math.atan((x / (SAMPLE_WIDTH / 2) - 1) * Math.tan(fov * rad / 2)) / rad
        assert.ok(Math.abs(wrapSigned180(fov / 2 - turn + ray - deg)) <= 0.350001)
      }
    }
    assert.equal(compass.update(360)[0].x, 0)
  }
  assert.deepEqual(majors(projectCompassTicks(30, 36)).map(t => t.deg), [30])
})

test('真机按水平视场、35mm 等效焦距、环境配置的优先级选取合法参数', () => {
  assert.equal(DEFAULT_DEVICE_HFOV_DEG, 49)
  assert.equal(configuredHfov('?hfov=68&focal35=18', '52'), 68)
  assert.ok(Math.abs(configuredHfov('?hfov=121&focal35=18', '52')! - 2 * Math.atan(9 / 16) / rad) < 1e-9)
  assert.ok(Math.abs(configuredHfov('?focal35=22.22')! - 49) < 0.05)
  assert.equal(configuredHfov('?hfov=29&focal35=-1', '52'), 52)
  assert.equal(configuredHfov('?hfov=abc', '150'), undefined)
  const compass = new CameraCompass(false, 56)
  compass.update(0, scene(72, 0))
  compass.update(20, scene(72, 20))
  assert.equal(compass.hfovDeg, 56)
})

// 按每个像素的视线方向采样两组不同的世界纹理，两带也可独立移动。
function scene(hfov: number, top: number, bottom = top) {
  const pixels = new Uint8ClampedArray(SAMPLE_WIDTH * SAMPLE_HEIGHT * 4)
  for (let x = 0; x < SAMPLE_WIDTH; x++) {
    const ray = Math.atan(((x + 0.5) / (SAMPLE_WIDTH / 2) - 1) * Math.tan(hfov * rad / 2)) / rad
    for (let band = 0; band < 2; band++) {
      const a = ray - (band ? bottom : top) + 13 * band
      const gray = 125 + 32 * Math.sin(a * 0.41) + 24 * Math.sin(a * 1.13)
        + 27 * Math.cos(a * 0.76 + band) + 20 * Math.sin(a * 1.87 + 0.006 * a * a)
      for (let y = band * (SAMPLE_HEIGHT / 2); y < (band + 1) * (SAMPLE_HEIGHT / 2); y++) {
        const i = (y * SAMPLE_WIDTH + x) * 4
        pixels[i] = pixels[i + 1] = pixels[i + 2] = gray
        pixels[i + 3] = 255
      }
    }
  }
  return pixels
}

test('未知前摄视场仅凭两帧和转角标定，修正焦距不移动初始世界方向', () => {
  for (const fov of [40, 49, 62, 78]) {
    for (const turn of [18, -22]) {
      const compass = new CameraCompass()
      assert.equal(compass.hfovDeg, 49)
      compass.update(172, scene(fov, 0))
      compass.update(wrapSigned180(172 + turn), scene(fov, turn))
      assert.ok(Math.abs(compass.hfovDeg - fov) < 2, `视场 ${fov}°，转动 ${turn}°，估计 ${compass.hfovDeg}°`)
      assert.equal(compass.centerAzimuthDeg, 24.5 - turn)
      compass.update(172)
      assert.equal(compass.centerAzimuthDeg, 24.5)
    }
  }
})

test('电机朝向不变时跟踪双带一致的手动旋转，忽略单带移动和纯色墙面', () => {
  const compass = new CameraCompass()
  compass.update(0, scene(49, 0))
  compass.update(0, scene(49, 16.5))
  assert.ok(Math.abs(compass.centerAzimuthDeg - 8) < 0.5)
  compass.update(0, scene(49, -6))
  assert.ok(Math.abs(compass.centerAzimuthDeg - 30.5) < 0.5)
  const center = compass.centerAzimuthDeg
  compass.update(0, scene(49, 12, -6))
  compass.update(0, scene(49, 19, 5))
  assert.equal(compass.centerAzimuthDeg, center)
  const wall = new Uint8ClampedArray(SAMPLE_WIDTH * SAMPLE_HEIGHT * 4).fill(158)
  compass.update(0, wall)
  compass.update(0, wall)
  compass.update(20, wall)
  assert.equal(compass.hfovDeg, 49)
  assert.ok(Math.abs(compass.centerAzimuthDeg - (center - 20)) < 1e-9)
})

test('手动转动修正镜头刻度后不改写旧声源，新样本按采样时的朝向重新定位', () => {
  const compass = new CameraCompass(false, 49)
  compass.update(135, scene(49, 0))
  const sample = { detected: true, stereo: true, direction: 'right' as const, angle_deg: -41,
    timestamp_ms: 1000, sample_heading_deg: 135, confidence: 1, left_rms: 0.1, right_rms: 0.2 }
  compass.observeVoice(sample, 145)
  const voice = sensorSnapshot(sample, 0, 0, 50, true).voice
  assert.equal(compass.spatialState(135, voice).voice_azimuth_deg, 66)
  compass.update(135, scene(49, 16.5))
  compass.observeVoice(sample, 135)
  assert.ok(compass.spatialState(135, voice).view_azimuth_deg < 12)
  assert.equal(compass.spatialState(135, voice).voice_azimuth_deg, 66)
  compass.observeVoice({ ...sample, timestamp_ms: 1200 }, 135)
  const next = compass.spatialState(135, { ...voice, timestamp_ms: 1200 })
  assert.equal(next.voice_azimuth_deg, next.view_azimuth_deg + 41)
})

test('离屏编码在状态条之前采样，运动中跳过采样，简化画布仍能发送 JPEG', () => {
  const sensor = sensorSnapshot(undefined, 0, 0, 0, false)
  const calls: string[] = []
  let lastY: number | undefined
  const ctx = {
    drawImage() { calls.push('画面'); lastY = undefined },
    getImageData(x: number, y: number, width: number, height: number) {
      calls.push([x, y, width, height].join(','))
      lastY = undefined
      return { data: scene(49, 0) }
    },
    fillRect() { lastY = undefined },
    fillText(text: string, _x: number, y: number) {
      if (y !== lastY) {
        calls.push('')
        lastY = y
      }
      calls[calls.length - 1] += text
    },
  }
  const source = {} as HTMLCanvasElement
  const target = { width: JPEG_WIDTH, height: JPEG_HEIGHT, getContext: () => ctx,
    toDataURL: () => 'data:image/jpeg;base64,AQID' } as unknown as HTMLCanvasElement
  const compass = new CameraCompass()
  assert.equal(SAMPLE_WIDTH, 360)
  assert.equal(SAMPLE_Y, 212)
  assert.equal(SAMPLE_HEIGHT, 216)
  assert.ok(encodeSensorJpeg(source, target, false, sensor, compass, 10))
  const before = compass.snapshot().unseen_azimuth_deg
  assert.ok(encodeSensorJpeg(source, target, false, sensor, compass, 30, true))
  assert.deepEqual(compass.snapshot().unseen_azimuth_deg, before)
  assert.deepEqual(calls, [
    '画面', '0,212,360,216', 'VIEW: 25° (0°..49°)', 'VOICE: NONE',
    '画面', 'VIEW: 5° (340°..29°)', 'VOICE: NONE',
  ])
  assert.equal(compass.centerAzimuthDeg, 4.5)
  target.toDataURL = () => 'data:,'
  assert.equal(encodeSensorJpeg(source, target, false, sensor, compass, -135), null)
  assert.deepEqual(compass.snapshot().unseen_azimuth_deg, before)
})

test('720x1280 竖屏画布按等比例原生绘制两行状态条与罗盘刻度，不改写 360x640 JPEG 通道', () => {
  const sensor = sensorSnapshot(undefined, 0, 0, 0, false)
  const compass = new CameraCompass(true)
  const draws: unknown[][] = []
  const rects: unknown[][] = []
  const hudRow0: { text: string, x: number, y: number, maxWidth?: number, font: string }[] = []
  const hudRow1: { text: string, x: number, y: number, maxWidth?: number, font: string }[] = []
  const labels: { text: string, x: number, y: number, font: string }[] = []
  const dashes: number[][] = []
  const moves: [number, number][] = []
  const lines: [number, number][] = []
  const ctx = {
    font: '',
    textAlign: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    save() {},
    restore() {},
    beginPath() {},
    stroke() {},
    fill() {},
    strokeText() {},
    setLineDash(dash: number[]) { dashes.push(dash) },
    measureText(text: string) { return { width: text.length * 18 } },
    drawImage(...args: unknown[]) { draws.push(args) },
    fillRect(...args: unknown[]) { rects.push(args) },
    moveTo(x: number, y: number) { moves.push([x, y]) },
    lineTo(x: number, y: number) { lines.push([x, y]) },
    fillText(text: string, x: number, y: number, maxWidth?: number) {
      if (y === 48) hudRow0.push({ text, x, y, maxWidth, font: this.font })
      else if (y === 112) hudRow1.push({ text, x, y, maxWidth, font: this.font })
      else labels.push({ text, x, y, font: this.font })
    },
  }
  const source = { width: VIDEO_WIDTH, height: VIDEO_HEIGHT } as HTMLCanvasElement
  const target = { width: VIDEO_WIDTH, height: VIDEO_HEIGHT, getContext: () => ctx } as unknown as HTMLCanvasElement
  assert.equal(paintSensorCanvas(source, target, true, sensor, compass, 0), true)
  assert.deepEqual(draws, [[source, 0, 0, 720, 1280]])
  assert.deepEqual(rects.slice(0, 2), [[0, 0, 720, 128], [0, 128, 720, 56]])
  assert.equal(hudRow0.map(c => c.text).join(''), 'VIEW: 31° (0°..62°)')
  assert.equal(hudRow1.map(c => c.text).join(''), 'VOICE: NONE')
  assert.ok(hudRow0.every((c, i) => c.font === 'bold 44px monospace' && c.x === 24 + i * 26 && c.maxWidth === 26))
  assert.ok(hudRow1.every((c, i) => c.font === 'bold 44px monospace' && c.x === 24 + i * 26 && c.maxWidth === 26))
  assert.deepEqual(labels.map(l => l.text), ['0°', '30°', '60°'])
  assert.ok(labels.every(l => l.font === 'bold 30px monospace' && l.y === 176 && l.x >= 0 && l.x <= 720))
  assert.deepEqual(dashes, [[12, 12]])
  // 中心三角指向 720px 的正中 360px。
  assert.deepEqual(moves.at(-1), [348, 128])
  assert.deepEqual(lines.slice(-2), [[372, 128], [360, 144]])
  assert.equal(paintSensorCanvas(source, { width: 800, height: 450, getContext: () => ctx } as unknown as HTMLCanvasElement, true, sensor, compass, 0), false)
})

test('encodeCameraJpeg 对 720x1280 源画布自动缩放到 360x640 并保持 44 KiB 上限，拒绝非法尺寸', t => {
  const created: { width: number, height: number, draws: unknown[][] }[] = []
  const oldDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement() {
        const draws: unknown[][] = []
        const canvas = {
          width: 0,
          height: 0,
          draws,
          getContext: () => ({ drawImage: (...args: unknown[]) => { draws.push(args) } }),
          toDataURL: () => 'data:image/jpeg;base64,AQID',
        }
        created.push(canvas)
        return canvas
      },
    },
  })
  t.after(() => {
    if (oldDoc) Object.defineProperty(globalThis, 'document', oldDoc)
    else Reflect.deleteProperty(globalThis, 'document')
  })

  const hdSource = { width: VIDEO_WIDTH, height: VIDEO_HEIGHT } as HTMLCanvasElement
  assert.deepEqual(encodeCameraJpeg(hdSource, true), { data: 'AQID', bytes: 3 })
  assert.equal(created.length, 1)
  assert.deepEqual([created[0].width, created[0].height], [JPEG_WIDTH, JPEG_HEIGHT])
  assert.deepEqual(created[0].draws, [[hdSource, 0, 0, JPEG_WIDTH, JPEG_HEIGHT]])
  assert.equal(encodeCameraJpeg({ width: 320, height: 180 } as HTMLCanvasElement, true), null)
})

test('虚拟渲染画布按轴保底 720x1280，避免窄屏或扁屏按比例放大导致画布过大', () => {
  assert.deepEqual(simRendererSize(320, 560, 2), { width: 720, height: 1280 })
  assert.deepEqual(simRendererSize(680, 188, 2), { width: 1190, height: 1280 })
  assert.deepEqual(simRendererSize(200, 600, 1), { width: 720, height: 1280 })
  assert.deepEqual(simRendererSize(920, 780, 2), { width: 1610, height: 1365 })
})
