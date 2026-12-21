import { drawSensorLine, HUD, JPEG_HEIGHT, JPEG_WIDTH } from './camera-jpeg.ts'

// 从实际收到的竖屏 JPEG 逐格匹配两行字符，再还原为单行 sensorHud 字符串。位数不同、视野跨零或声源缺失时使用同一组模板。
export function createHudReader() {
  const canvas = document.createElement('canvas')
  canvas.width = JPEG_WIDTH
  canvas.height = HUD.height
  const ctx = canvas.getContext('2d', { willReadFrequently: true, alpha: false })!
  const columns = Math.floor((canvas.width - HUD.x) / HUD.cell)
  const alphabet = [...new Set('VIEW: 0123456789°().CONs')]
  drawSensorLine(ctx, alphabet.join(''))
  const templates = alphabet.map((char, i) => ({
    char, pixels: ctx.getImageData(HUD.x + i * HUD.cell, 0, HUD.cell, HUD.lineHeight).data,
  }))

  function match(pixels: Uint8ClampedArray, column: number) {
    let best = '', error = Infinity
    for (const template of templates) {
      let diff = 0
      for (let y = 0; y < HUD.lineHeight && diff < error; y++) {
        let p = 4 * (y * columns + column) * HUD.cell + 1
        let q = 4 * y * HUD.cell + 1
        for (let x = 0; x < HUD.cell; x++, p += 4, q += 4) {
          diff += (pixels[p] - template.pixels[q]) ** 2
        }
      }
      if (diff < error) {
        error = diff
        best = template.char
      }
    }
    return best
  }

  function readRow(row: number) {
    const pixels = ctx.getImageData(HUD.x, row * HUD.lineHeight, columns * HUD.cell, HUD.lineHeight).data
    let text = ''
    for (let i = 0; i < columns; i++) text += match(pixels, i)
    return text.trimEnd()
  }

  return async (data: string) => {
    const bytes = Uint8Array.from(atob(data), ch => ch.charCodeAt(0))
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }))
    try {
      if (image.width !== JPEG_WIDTH || image.height !== JPEG_HEIGHT) return null
      ctx.drawImage(image, 0, 0)
      const line = `${readRow(0)} | ${readRow(1)}`
      const fields = /^VIEW: (\d{1,3})° \((\d{1,3})°\.\.(\d{1,3})°\) \| VOICE: (?:NONE|(\d{1,3})° \((\d{1,2}\.\d)s\))$/.exec(line)
      if (!fields || fields.slice(1, 5).some(value => Number(value) >= 360)) return null
      const view_deg = Number(fields[1])
      const voice_deg = fields[4] === undefined ? null : Number(fields[4])
      const age_s = fields[5] === undefined ? null : Number(fields[5])
      return Object.freeze({ line, view_deg, voice_deg, age_s })
    } finally {
      image.close()
    }
  }
}

export type ReceivedHud = Awaited<ReturnType<ReturnType<typeof createHudReader>>>
