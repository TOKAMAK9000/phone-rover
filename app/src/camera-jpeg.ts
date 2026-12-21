import { sensorHud, type SensorSnapshot } from '../shared/sensor.ts'
import { SAMPLE_HEIGHT, SAMPLE_Y, CameraCompass, projectCompassTicks, type CompassTick } from './camera-compass.ts'

const DEVICE_QUALITY = [0.72, 0.52, 0.36]
const VIRTUAL_QUALITY = [...DEVICE_QUALITY, 0.2, 0.1]
const PREFIX = 'data:image/jpeg;base64,'

export const JPEG_WIDTH = 360
export const JPEG_HEIGHT = 640
export const VIDEO_WIDTH = 720
export const VIDEO_HEIGHT = 1280

export const HUD = { x: 12, height: 64, lineHeight: 32, baseline: 24, cell: 13, font: 'bold 22px monospace' }

function isSupportedCanvasSize(width: number, height: number): boolean {
  return (width === VIDEO_WIDTH && height === VIDEO_HEIGHT) ||
    (width === JPEG_WIDTH && height === JPEG_HEIGHT)
}

function sourceSize(source: HTMLCanvasElement | HTMLVideoElement): { width: number, height: number } | null {
  const width = 'videoWidth' in source ? source.videoWidth : source.width
  const height = 'videoHeight' in source ? source.videoHeight : source.height
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : null
}

// 尺寸比例匹配直接绘制；横向等非 9:16 设备帧按目标竖屏比例居中裁切，不拉伸也不旋转已正立画面。
function drawFrame(ctx: CanvasRenderingContext2D, source: HTMLCanvasElement | HTMLVideoElement, width: number, height: number) {
  const size = sourceSize(source)
  if (!size || Math.abs(size.width * height - size.height * width) <= Math.max(width, height)) {
    ctx.drawImage(source, 0, 0, width, height)
    return
  }
  if (size.width * height > size.height * width) {
    const cropWidth = size.height * width / height
    ctx.drawImage(source, (size.width - cropWidth) / 2, 0, cropWidth, size.height, 0, 0, width, height)
  } else {
    const cropHeight = size.width * height / width
    ctx.drawImage(source, 0, (size.height - cropHeight) / 2, size.width, cropHeight, 0, 0, width, height)
  }
}

export function splitSensorHud(line: string): string[] {
  const separator = line.indexOf(' | ')
  return separator >= 0 ? [line.slice(0, separator), line.slice(separator + 3)] : [line]
}

export function drawSensorLine(ctx: CanvasRenderingContext2D, line: string, width = JPEG_WIDTH) {
  const scale = width / JPEG_WIDTH
  const height = Math.round(HUD.height * scale)
  const lineHeight = Math.round(HUD.lineHeight * scale)
  const x = Math.round(HUD.x * scale)
  const baseline = Math.round(HUD.baseline * scale)
  const cell = Math.round(HUD.cell * scale)
  const columns = Math.floor((width - x) / cell)
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, width, height)
  ctx.font = scale === 1 ? HUD.font : `bold ${Math.round(22 * scale)}px monospace`
  ctx.textAlign = 'left'
  ctx.fillStyle = '#fff'
  // 竖屏将 VIEW 与 VOICE 分两行并固定每个字符位置，避免溢出和度数符号字体回退引起的偏移。
  const rows = splitSensorHud(line)
  for (let row = 0; row < rows.length && row < 2; row++) {
    const text = rows[row]
    const y = baseline + row * lineHeight
    const count = Math.min(text.length, columns)
    for (let i = 0; i < count; i++) ctx.fillText(text[i], x + i * cell, y, cell)
  }
}

function drawCompass(ctx: CanvasRenderingContext2D, ticks: CompassTick[], width = JPEG_WIDTH, height = JPEG_HEIGHT) {
  if (!ctx.save || !ctx.restore || !ctx.beginPath || !ctx.setLineDash || !ctx.measureText || !ctx.strokeText) return
  const scale = width / JPEG_WIDTH
  const hudHeight = Math.round(HUD.height * scale)
  const barHeight = Math.round(28 * scale)
  const barBottom = hudHeight + barHeight
  const bottomTickHeight = Math.round(8 * scale)
  const bottomTickY = height - bottomTickHeight
  const labelY = hudHeight + Math.round(24 * scale)
  const tickPad = Math.max(1, Math.round(scale))
  const labelGap = Math.round(4 * scale)
  const centerX = width / 2
  ctx.save()
  ctx.fillStyle = 'rgba(0,0,0,0.58)'
  ctx.fillRect(0, hudHeight, width, barHeight)
  ctx.font = `bold ${Math.round(15 * scale)}px monospace`
  ctx.textAlign = 'center'
  ctx.fillStyle = '#fff'
  ctx.strokeStyle = 'rgba(0,0,0,0.8)'
  ctx.lineWidth = 2 * scale
  ctx.beginPath()
  let lastLabelRight = -Infinity
  for (const tick of ticks) {
    const x = Math.max(tickPad, Math.min(width - tickPad, Math.round(tick.x)))
    if (!tick.major) {
      ctx.fillRect(x, hudHeight, tickPad, Math.round(6 * scale))
      continue
    }
    ctx.fillRect(x - tickPad, hudHeight, tickPad * 2, Math.round(11 * scale))
    ctx.fillStyle = 'rgba(0,0,0,0.42)'
    ctx.fillRect(x - tickPad * 2, bottomTickY, tickPad * 4, bottomTickHeight)
    ctx.fillStyle = '#fff'
    ctx.fillRect(x - tickPad, bottomTickY, tickPad * 2, bottomTickHeight)
    const label = tick.deg + '°'
    const halfWidth = Math.ceil(ctx.measureText(label).width / 2)
    const inset = halfWidth + labelGap
    const labelX = Math.max(inset, Math.min(width - inset, x))
    if (labelX - halfWidth >= lastLabelRight + labelGap) {
      ctx.strokeText(label, labelX, labelY)
      ctx.fillText(label, labelX, labelY)
      lastLabelRight = labelX + halfWidth
    }
    const lineX = scale === 1 ? x + 0.5 : x
    ctx.moveTo(lineX, barBottom)
    ctx.lineTo(lineX, bottomTickY)
  }
  ctx.setLineDash([6 * scale, 6 * scale])
  ctx.strokeStyle = 'rgba(0,0,0,0.28)'
  ctx.lineWidth = 3 * scale
  ctx.stroke()
  ctx.strokeStyle = 'rgba(255,255,255,0.72)'
  ctx.lineWidth = scale
  ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(centerX - 6 * scale, hudHeight)
  ctx.lineTo(centerX + 6 * scale, hudHeight)
  ctx.lineTo(centerX, hudHeight + 8 * scale)
  ctx.fill()
  ctx.restore()
}

export function paintSensorCanvas(
  source: HTMLCanvasElement | HTMLVideoElement,
  target: HTMLCanvasElement,
  virtual: boolean,
  sensor: SensorSnapshot,
  compass = new CameraCompass(virtual),
  headingDeg = sensor.head_deg,
): boolean {
  if (source === target || !isSupportedCanvasSize(target.width, target.height)) return false
  const ctx = target.getContext('2d', { alpha: false })
  if (!ctx) return false
  drawFrame(ctx, source, target.width, target.height)
  drawSensorLine(ctx, sensorHud(compass.spatialState(headingDeg, sensor.voice)), target.width)
  drawCompass(
    ctx,
    projectCompassTicks(compass.centerAt(headingDeg), compass.hfovDeg, target.width),
    target.width,
    target.height,
  )
  return true
}

export function encodeSensorJpeg(source: HTMLCanvasElement | HTMLVideoElement, target: HTMLCanvasElement,
  virtual: boolean, sensor: SensorSnapshot, compass = new CameraCompass(virtual), headingDeg = sensor.head_deg,
  moving = false): ReturnType<typeof encodeCameraJpeg> {
  if (source === target || target.width !== JPEG_WIDTH || target.height !== JPEG_HEIGHT) return null
  const ctx = target.getContext('2d', { alpha: false, willReadFrequently: !virtual })
  if (!ctx) return null
  drawFrame(ctx, source, target.width, target.height)
  let strip: Uint8ClampedArray | undefined
  if (!virtual && !moving && ctx.getImageData) {
    try {
      strip = ctx.getImageData(0, SAMPLE_Y, JPEG_WIDTH, SAMPLE_HEIGHT).data
    } catch {
      // 无法读取像素时仍按车身和云台朝向投影。
    }
  }
  let jpeg: ReturnType<typeof encodeCameraJpeg> = null
  compass.update(headingDeg, strip, moving, ticks => {
    drawSensorLine(ctx, sensorHud(compass.spatialState(headingDeg, sensor.voice)), JPEG_WIDTH)
    drawCompass(ctx, ticks, JPEG_WIDTH, JPEG_HEIGHT)
    jpeg = encodeCameraJpeg(target, virtual)
    return jpeg !== null
  })
  return jpeg
}

function prepareJpegCanvas(canvas: HTMLCanvasElement): HTMLCanvasElement | null {
  if (canvas.width === JPEG_WIDTH && canvas.height === JPEG_HEIGHT) return canvas
  if (canvas.width !== VIDEO_WIDTH || canvas.height !== VIDEO_HEIGHT) return null
  if (typeof document === 'undefined') return null
  const scaled = document.createElement('canvas')
  scaled.width = JPEG_WIDTH
  scaled.height = JPEG_HEIGHT
  const ctx = scaled.getContext('2d', { alpha: false })
  if (!ctx) return null
  ctx.drawImage(canvas, 0, 0, JPEG_WIDTH, JPEG_HEIGHT)
  return scaled
}

export function encodeCameraJpeg(canvas: HTMLCanvasElement, virtual: boolean): { data: string, bytes: number } | null {
  const target = prepareJpegCanvas(canvas)
  if (!target) return null
  // 保持分辨率不变，逐级压缩。按补位计算原始字节，达到 44 KiB 就丢弃，为多模态 JSON 外壳留出 SCTP 单包余量。
  for (const quality of virtual ? VIRTUAL_QUALITY : DEVICE_QUALITY) {
    const url = target.toDataURL('image/jpeg', quality)
    if (!url.startsWith(PREFIX)) continue
    const data = url.slice(PREFIX.length)
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
    const bytes = data.length * 3 / 4 - padding
    if (bytes > 0 && bytes < 44 * 1024) return { data, bytes }
  }
  return null
}
