import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const root = resolve(import.meta.dirname, '../public/live2d')
const { values: { 'verify-only': verifyOnly } } = parseArgs({ options: { 'verify-only': { type: 'boolean' } } })
// 固定现有 Core 和 Haru 全量字节摘要。上游 URL 变化时拒绝不同内容。
const hashes = JSON.parse(await readFile(resolve(import.meta.dirname, 'assets-sha256.json'), 'utf8'))
const base = 'https://cdn.jsdelivr.net/gh/Live2D/CubismWebSamples@b1de66b0b1f1cb881d95fb6158622aeb6a2827bd/Samples/Resources/Haru/'
let downloaded = 0

function verify(file, bytes) {
  const name = relative(root, file).split(sep).join('/')
  const expected = Object.hasOwn(hashes, name) ? hashes[name] : undefined
  if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error('缺少固定 SHA-256 摘要：' + name)
  }
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error('SHA-256 不匹配：' + name)
  }
  if (file.endsWith('.json')) {
    const data = JSON.parse(bytes.toString('utf8'))
    if (file.endsWith('.model3.json')) {
      const refs = data.FileReferences
      if (!refs.Moc || !refs.Physics || !refs.Pose || !refs.DisplayInfo || !refs.Textures?.length) {
        throw new Error('Haru 文件清单不完整')
      }
      for (let i = 1; i <= 8; i++) {
        const name = 'F0' + i
        if (!refs.Expressions.some(e => e.Name === name && e.File === 'expressions/' + name + '.exp3.json')) {
          throw new Error('Haru 缺少表情 ' + name)
        }
      }
      return data
    }
    const fields = { exp3: 'Parameters', cdi3: 'Parameters', physics3: 'PhysicsSettings',
      pose3: 'Groups', userdata3: 'UserData', motion3: 'Curves' }
    const field = fields[file.split('.').at(-2)]
    if (field && Array.isArray(data[field]) && data[field].length) return data
  }
  if (file.endsWith('.js') && bytes.length > 180 * 1024 && bytes.includes('Live2DCubismCore')) return
  if (file.endsWith('.png') && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
      bytes.subarray(-8).toString('hex') === '49454e44ae426082') return
  if (file.endsWith('.moc3') && bytes.length > 300000 && bytes.toString('ascii', 0, 4) === 'MOC3' &&
      bytes.includes('ParamMouthOpenY')) return
  if (file.endsWith('.wav') && bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WAVE' && bytes.readUInt32LE(4) + 8 === bytes.length) return
  throw new Error('文件未通过校验：' + file)
}

async function ensure(file, url) {
  try {
    return verify(file, await readFile(file))
  } catch (error) {
    if (error.code && error.code !== 'ENOENT') throw error
    if (verifyOnly) throw error
  }
  await mkdir(dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.tmp'
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000) })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      const bytes = Buffer.from(await res.arrayBuffer())
      const value = verify(file, bytes)
      // 先校验再替换，避免下载中断污染下次运行。
      await writeFile(tmp, bytes)
      await rename(tmp, file)
      downloaded++
      return value
    } catch (error) {
      await rm(tmp, { force: true })
      if (attempt >= 3) throw new Error('无法下载 ' + url, { cause: error })
      await delay(attempt * 500)
    }
  }
}

function haru(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_./-]+$/.test(name) || name.startsWith('/') || name.split('/').includes('..')) {
    throw new Error('非法模型路径：' + name)
  }
  return ensure(resolve(root, 'models/Haru', name), base + name)
}

await ensure(resolve(root, 'live2dcubismcore.min.js'),
  'https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js')
const { FileReferences: refs } = await haru('Haru.model3.json')
const motions = Object.values(refs.Motions ?? {}).flat()
const files = new Set([
  refs.Moc, ...refs.Textures, refs.Physics, refs.Pose, refs.DisplayInfo,
  ...refs.Expressions.map(e => e.File),
  ...motions.flatMap(m => m.Sound ? [m.File, m.Sound] : [m.File]),
])
if (refs.UserData) files.add(refs.UserData)
const expectedFiles = ['live2dcubismcore.min.js', 'models/Haru/Haru.model3.json',
  ...[...files].map(name => 'models/Haru/' + name)]
if (Object.keys(hashes).length !== expectedFiles.length || expectedFiles.some(name => !Object.hasOwn(hashes, name))) {
  throw new Error('SHA-256 清单与完整 Haru 资源引用不一致')
}
const queue = [...files]
while (queue.length) await Promise.all(queue.splice(0, 5).map(haru))
console.log(`SHA-256 校验通过：Core、Haru 入口和 ${files.size} 个关联文件（${refs.Expressions.length} 个表情、${motions.length} 个动作）。本次下载 ${downloaded} 个文件。`)
