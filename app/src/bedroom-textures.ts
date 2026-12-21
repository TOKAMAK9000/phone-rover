import * as THREE from 'three'

type Brush = CanvasRenderingContext2D

// 所有纹理在建场景时绘制一次，固定种子让重载和前后摄切换保持一致。
function paint(w: number, h: number, draw: (ctx: Brush, random: () => number) => void) {
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  let seed = 373
  draw(canvas.getContext('2d')!, () => (seed = seed * 16807 % 2147483647) / 2147483647)
  const map = new THREE.CanvasTexture(canvas)
  map.colorSpace = THREE.SRGBColorSpace
  map.anisotropy = 4
  return map
}

export function weave(color: number, repeatX: number, repeatY: number) {
  const map = paint(256, 256, (ctx, rand) => {
    ctx.fillStyle = '#efebe5'
    ctx.fillRect(0, 0, 256, 256)
    for (let y = 0; y < 256; y += 4) {
      ctx.fillStyle = 'rgba(73,61,45,' + (0.08 + rand() * 0.14) + ')'
      ctx.fillRect(0, y, 256, 1)
      ctx.fillRect(y, 0, 1, 256)
      for (let x = y % 8; x < 256; x += 8) {
        ctx.fillStyle = rand() < 0.75 ? '#ffffff99' : '#71675d44'
        ctx.fillRect(x, y + 1, 4, 2)
      }
    }
  })
  map.wrapS = map.wrapT = THREE.RepeatWrapping
  map.repeat.set(repeatX, repeatY)
  return new THREE.MeshStandardMaterial({ color, map, roughness: 0.94 })
}

export function wood(floor = false) {
  const width = 1024, height = floor ? 1152 : 512
  const map = paint(width, height, (ctx, rand) => {
    ctx.fillStyle = '#99816c'
    ctx.fillRect(0, 0, width, height)
    const strip = floor ? 48 : height
    const length = floor ? 340 : width
    for (let y = 0; y < height; y += strip) {
      for (let x = floor ? -Math.floor(rand() * length) : 0; x < width; x += length) {
        ctx.save()
        ctx.translate(x, y)
        ctx.beginPath()
        ctx.rect(0, 0, length - (floor ? 1 : 0), strip - (floor ? 1 : 0))
        ctx.clip()
        ctx.fillStyle = floor ? ['#dcc8af', '#dbc6ab', '#e4cfb6', '#d7bea3'][Math.floor(rand() * 4)] : '#d9b993'
        ctx.fillRect(0, 0, length, strip)
        const phase = rand() * 6
        for (let i = 0; i < strip * 2; i++) {
          const base = strip * rand(), start = (rand() - 0.4) * length
          ctx.strokeStyle = rand() > 0.4 ? '#85491212' : '#fff8e627'
          ctx.lineWidth = rand() * 1.2 + 0.3
          ctx.beginPath()
          for (let t = start; t < start + length * 0.7; t += 8) {
            ctx.lineTo(t, base + 1.8 * Math.sin(phase + t / 83 + base / 20) + 0.5 * Math.sin(t / 40 + base / 26) + rand() * 0.7)
          }
          ctx.stroke()
        }
        ctx.restore()
      }
    }
    if (floor) {
      // 将固定家具的柔和落影烘到地板上，避免剖切时阴影面伸出房间。
      ctx.scale(width / 3.8, height / 4.2)
      ctx.translate(1.9, 0.52)
      for (const [x, z, w, d] of [[-0.86, -0.41, 1.65, 0.8], [0.2, 1.56, 1.56, 2.06], [-1.9, 1.95, 0.65, 1.21],
        [1.49, -0.45, 0.39, 0.76], [-0.32, 3.22, 0.51, 0.43]]) {
        ctx.shadowColor = '#532d1580'
        ctx.shadowBlur = 52
        ctx.fillStyle = '#5b38151c'
        ctx.fillRect(x, z, w, d)
      }
    }
  })
  return new THREE.MeshStandardMaterial({ map, roughness: 0.71 })
}

// 墙面局部坐标以米计。四角、画框和搁板的环境阴影随各自墙体一起剖切。
export function plaster(width: number, shadows: number[][]) {
  const map = paint(Math.round(width * 240), 648, (ctx, rand) => {
    ctx.scale(240, -240)
    ctx.translate(width / 2, -1.96)
    ctx.fillStyle = '#f5f2eb'
    ctx.fillRect(-width / 2, -0.74, width, 2.7)
    for (let i = 0; i < 35000; i++) {
      ctx.fillStyle = rand() > 0.5 ? '#ffffff44' : '#7053390b'
      ctx.fillRect((rand() - 0.5) * width, rand() * 2.7 - 0.74, 0.006, 0.006)
    }
    ctx.shadowColor = '#47322280'
    ctx.shadowBlur = 54
    ctx.lineWidth = 0.1
    ctx.strokeRect(-width / 2 - 0.05, -0.79, width + 0.1, 2.8)
    for (const [x, y, w, h, blur] of shadows) {
      // 把实体移出画布，只保留其模糊投影。
      ctx.shadowOffsetX = 1200
      ctx.shadowBlur = blur
      ctx.shadowOffsetY = blur * 0.34
      ctx.fillStyle = '#68513abc'
      ctx.fillRect(x - w / 2 - 5, y - h / 2, w, h)
    }
  })
  return new THREE.MeshStandardMaterial({ map, roughness: 1 })
}

export function viewOutside() {
  return paint(768, 768, (ctx, rand) => {
    const sky = ctx.createLinearGradient(0, 0, 0, 680)
    sky.addColorStop(0, '#a8cfe9')
    sky.addColorStop(0.72, '#e1f0f5')
    sky.addColorStop(1, '#fff9e6')
    ctx.fillStyle = sky
    ctx.fillRect(0, 0, 768, 768)
    for (let i = 0; i < 90; i++) {
      ctx.fillStyle = '#ffffff18'
      ctx.beginPath()
      ctx.ellipse(rand() * 768, 168 + Math.sin(i) * 92 + rand() * 58, 26 + rand() * 110, rand() * 18, -0.09, 0, Math.PI * 2)
      ctx.fill()
    }
    for (let layer = 0; layer < 3; layer++) {
      for (let i = 0; i < 42; i++) {
        const cx = rand() * 850 - 40, cy = 550 + layer * 74 + 108 * Math.sin(cx / 149) + 132 * rand()
        ctx.strokeStyle = '#60746555'
        ctx.lineWidth = 4
        ctx.beginPath()
        ctx.moveTo(cx + 14, 768)
        ctx.lineTo(cx, cy)
        ctx.stroke()
        for (let j = 0; j < 260; j++) {
          const a = rand() * 2 * Math.PI, r = rand() ** 0.45
          ctx.fillStyle = rand() > 0.66 ? '#dce7b777' : ['#adc4ba77', '#87a78788', '#68897188'][layer]
          ctx.beginPath()
          ctx.arc(cx + Math.cos(a) * r * 60, cy + Math.sin(a) * r * 96, rand() * 10 + 1, 0, Math.PI * 2)
          ctx.fill()
        }
      }
    }
  })
}

export function printArt(wide: boolean) {
  return paint(768, wide ? 366 : 992, (ctx, rand) => {
    ctx.fillStyle = '#fffaf1'
    ctx.fillRect(0, 0, 768, 992)
    ctx.fillStyle = '#cc8056'
    ctx.beginPath()
    ctx.arc(wide ? 480 : 484, wide ? 127 : 302, wide ? 58 : 108, 0, 2 * Math.PI)
    ctx.fill()
    ctx.beginPath()
    ctx.rect(56, 48, 656, wide ? 270 : 860)
    ctx.clip()
    for (const [i, color] of ['#dfc8ad', '#a5b0a0', '#67847c', '#334f53'].entries()) {
      ctx.fillStyle = color
      ctx.beginPath()
      ctx.moveTo(0, 992)
      for (let x = 0; x <= 768; x += 2) {
        const height = 163 + i * 36 + 34 * Math.sin(x / 112 + i * 1.7) + 13 * Math.cos(x / 76 + i) + rand() * 2
        ctx.lineTo(x, wide ? height : height * 2.7)
      }
      ctx.lineTo(768, 992)
      ctx.fill()
    }
  })
}
