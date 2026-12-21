import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { SpatialAudioEngine } from '../src/spatial-audio.ts'

class NodeProbe {
  inputs: NodeProbe[] = []
  curve?: Float32Array
  panningModel?: string
  channelCount?: number
  channelCountMode?: string
  connect(node: NodeProbe) {
    node.inputs.push(this)
    return node
  }
  setPosition() {}
  setOrientation() {}
}

async function graph(t: TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext')
  const headMeter = new NodeProbe()
  const mix = new NodeProbe()
  const meters = [headMeter, mix]
  const head = new NodeProbe()
  const splitter = new NodeProbe()
  const shaper = new NodeProbe()
  const output = Object.assign(new NodeProbe(), { stream: { getTracks: () => [] } })
  const createPanner = t.mock.fn(() => head)
  Reflect.set(globalThis, 'AudioContext', class {
    state = 'running'
    listener = new NodeProbe()
    createAnalyser() { return meters.shift() ?? new NodeProbe() }
    createChannelSplitter(count: number) { assert.equal(count, 2); return splitter }
    createPanner = createPanner
    createWaveShaper() { return shaper }
    createMediaStreamDestination() { return output }
    async close() {}
  })
  const engine = new SpatialAudioEngine()
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'AudioContext', previous)
    else Reflect.deleteProperty(globalThis, 'AudioContext')
    engine.destroy()
  })
  await engine.resume()
  assert.equal(createPanner.mock.callCount(), 1)
  return { headMeter, head, splitter, shaper, mix, output }
}

test('虚拟麦克风只接收经 HRTF 和双声道增益补偿的头部人声', async t => {
  const { headMeter, head, splitter, shaper, mix, output } = await graph(t)
  function onlyInput(node: NodeProbe, source: NodeProbe) {
    assert.equal(node.inputs.length, 1)
    assert.equal(node.inputs[0], source)
  }
  onlyInput(head, headMeter)
  assert.equal(head.panningModel, 'HRTF')
  onlyInput(splitter, head)
  onlyInput(shaper, head)
  assert.equal(shaper.channelCountMode, 'explicit')
  assert.equal(shaper.channelCount, 2)
  onlyInput(mix, shaper)
  onlyInput(output, mix)
})

test('头部增益对人声区间线性，保留两耳振幅比，满幅平滑限幅', async t => {
  const { curve } = (await graph(t)).shaper
  assert.ok(curve)
  // 按 WaveShaper 对相邻采样点线性插值，检查生产图实际加载的曲线。
  const output = (x: number) => {
    const index = (x + 1) * (curve.length - 1) / 2
    const i = Math.floor(index)
    return curve[i] + (curve[Math.ceil(index)] - curve[i]) * (index - i)
  }
  assert.equal(output(0), 0)
  for (const x of [0.02, 0.035, 0.05]) {
    assert.ok(Math.abs(output(x) / x - 1.35) < 1e-5)
    assert.ok(Math.abs(output(x) / output(-x / 3) + 3) < 1e-5)
  }
  assert.ok(output(1) > 0.9 && output(1) <= 0.96)
  for (let i = 1; i < curve.length; i++) {
    assert.ok(curve[i] >= curve[i - 1])
    assert.equal(curve[i] + curve[curve.length - 1 - i], 0)
  }
})
