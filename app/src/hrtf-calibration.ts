// 各频带只保留双耳能量差和相对相位，消去发声内容、音量和共同延迟。
type Spectrum = { difference: Float64Array, real: Float64Array, imag: Float64Array, weights: Float64Array }
export type EarReference = { angle: number, spectrum: Spectrum }

function spectrum(left: Float32Array, right: Float32Array, rate: number, windowed: boolean): Spectrum {
  const n = left.length
  const l = left.slice(), r = right.slice()
  if (windowed) {
    for (let i = 0; i < n; i++) {
      const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n)
      l[i] *= w
      r[i] *= w
    }
  }
  // Goertzel 单频分析。低频密采相位，高频用头影造成的左右衰减差。
  const bands = 96
  const difference = new Float64Array(bands), real = new Float64Array(bands)
  const imag = new Float64Array(bands), weights = new Float64Array(bands)
  for (let k = 0; k < bands; k++) {
    const hz = k < 60 ? 100 + 25 * k : 1600 + 125 * (k - 60)
    if (hz >= rate * 0.5) break
    const omega = 2 * Math.PI * hz / rate
    const c = Math.cos(omega), s = Math.sin(omega)
    let l1 = 0, l2 = 0, r1 = 0, r2 = 0
    for (let i = 0; i < n; i++) {
      const a = l[i] + 2 * c * l1 - l2
      const b = r[i] + 2 * c * r1 - r2
      l2 = l1; l1 = a
      r2 = r1; r1 = b
    }
    const x = l1 - c * l2, y = s * l2, u = r1 - c * r2, v = s * r2
    const a = x * x + y * y, b = u * u + v * v, power = a + b
    if (power < 1e-14) continue
    difference[k] = (a - b) / power
    real[k] = 2 * (x * u + y * v) / power
    imag[k] = 2 * (y * u - x * v) / power
    weights[k] = Math.sqrt(power)
  }
  return { difference, real, imag, weights }
}

export function earReference(angle: number, left: Float32Array, right: Float32Array, rate: number): EarReference {
  return { angle, spectrum: spectrum(left, right, rate, false) }
}

export function matchEars(left: Float32Array, right: Float32Array, rate: number, references: EarReference[]) {
  const input = spectrum(left, right, rate, true)
  const total = input.weights.reduce((sum, weight) => sum + weight, 0)
  if (!total) return
  let best = -Infinity, angle = 0
  for (const ref of references) {
    const expected = ref.spectrum
    // 归一化互谱向量的点积为相似度。交换左右耳时，能量差和相位差同时反号。
    let even = 0, odd = 0
    for (let k = 0; k < input.weights.length; k++) {
      even += input.weights[k] * input.real[k] * expected.real[k]
      odd += input.weights[k] * (input.imag[k] * expected.imag[k] + input.difference[k] * expected.difference[k])
    }
    const score = (even + Math.abs(odd)) / total
    if (score > best) {
      best = score
      angle = odd < 0 ? -ref.angle : ref.angle
    }
  }
  if (best > 0.9) return { angle, score: Math.min(1, best) }
}

// 独立离线标定，只生成固定角度的单位脉冲，不接入场景、麦克风、扬声器或通话流。
// 仰角只用于覆盖浏览器的不同 HRTF 响应，匹配时不需要知道实际声源高度。
export async function calibrateHrtf(rate: number): Promise<EarReference[]> {
  const elevations = [-8, 5, 20, 35]
  // 侧面响应随角度变化较快，50° 后加密至每 2° 一次。
  const angles = Array.from({ length: 31 }, (_, i) => i < 10 ? i * 5 : 50 + (i - 10) * 2)
  const slot = Math.ceil(rate * 0.018)
  // 每一对声道并行渲染一组仰角，缩短首次发声前的标定时间。
  const ctx = new OfflineAudioContext(2 * elevations.length, slot * angles.length, rate)
  const merger = ctx.createChannelMerger(2 * elevations.length)
  merger.connect(ctx.destination)
  const pulse = ctx.createBuffer(1, 1, rate)
  pulse.getChannelData(0)[0] = 1
  const rad = Math.PI / 180
  for (const [row, elevation] of elevations.entries()) {
    for (const [column, angle] of angles.entries()) {
      const source = ctx.createBufferSource()
      source.buffer = pulse
      const panner = ctx.createPanner()
      panner.panningModel = 'HRTF'
      panner.rolloffFactor = 0
      panner.setPosition(-Math.sin(angle * rad), Math.tan(elevation * rad), -Math.cos(angle * rad))
      const ears = ctx.createChannelSplitter(2)
      source.connect(panner).connect(ears)
      ears.connect(merger, 0, row * 2)
      ears.connect(merger, 1, row * 2 + 1)
      source.start(column * slot / rate)
    }
  }
  const output = await ctx.startRendering()
  const bank = []
  for (let row = 0; row < elevations.length; row++) {
    for (const [column, angle] of angles.entries()) {
      const ear = (ch: number) => output.getChannelData(row * 2 + ch).subarray(column * slot, (column + 1) * slot)
      bank.push(earReference(angle, ear(0), ear(1), rate))
    }
  }
  return bank
}
