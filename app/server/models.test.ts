import assert from 'node:assert/strict'
import { Dirent } from 'node:fs'
import fs from 'node:fs/promises'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { scanModels } from './models.ts'

async function temporary(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'phone-rover-models-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function writeModel(root: string, relativePath: string) {
  const file = join(root, ...relativePath.split('/'))
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify({
    FileReferences: { Expressions: [{ Name: 'F01' }, { Name: 2 }, null, { Name: 'F02' }] },
  }))
  return file
}

test('保留一级模型 ID 和默认模型，递归扫描嵌套模型且 ID 唯一', async t => {
  const root = await temporary(t)
  for (const file of [
    'Haru/Haru.model3.json', 'Haru/alternate.model3.json',
    'pack/item.model3.json', 'pack/item/item.model3.json',
    'other/item/item.model3.json', 'pack/中文 # &/Haru/Haru.model3.json',
    'root.model3.json', '.cache/Haru/Haru.model3.json',
    'pack/.hidden/Haru.model3.json', 'pack/.hidden.model3.json',
  ]) await writeModel(root, file)
  await writeFile(join(root, 'pack', 'invalid.model3.json'), '{}')

  const result = await scanModels(root)
  const expected = new Map([
    ['Haru', 'Haru/Haru.model3.json'],
    ['Haru/alternate', 'Haru/alternate.model3.json'],
    ['pack/item', 'pack/item.model3.json'],
    ['pack/item/item', 'pack/item/item.model3.json'],
    ['other/item/item', 'other/item/item.model3.json'],
    ['pack/中文 # &/Haru/Haru', 'pack/中文 # &/Haru/Haru.model3.json'],
  ])
  assert.equal(result.defaultModelId, 'Haru')
  assert.equal(result.models.length, expected.size)
  const ids = result.models.map(model => model.id)
  assert.equal(new Set(ids).size, expected.size)
  assert.deepEqual(ids, [...expected.keys()].sort((a, b) => a.localeCompare(b, 'en')))
  for (const model of result.models) {
    const file = expected.get(model.id)
    assert.ok(file)
    assert.equal(model.name, file.split('/').at(-1)?.slice(0, -'.model3.json'.length))
    assert.equal(model.url, '/live2d/models/' + file.split('/').map(encodeURIComponent).join('/'))
    assert.deepEqual(model.expressions, ['F01', 'F02'])
  }
})

test('一级 grace_ver7 优先于 grace_ver6april、Haru 和排序首项，嵌套同名模型不影响默认选择', async t => {
  const root = await temporary(t)
  await writeModel(root, 'A/grace_ver7.model3.json')
  await writeModel(root, 'A/grace_ver6april.model3.json')
  await writeModel(root, 'Haru/Haru.model3.json')
  assert.equal((await scanModels(root)).defaultModelId, 'Haru')
  await writeModel(root, 'grace_ver6april/grace_ver6april.model3.json')
  assert.equal((await scanModels(root)).defaultModelId, 'grace_ver6april')
  await writeModel(root, 'grace_ver7/grace_ver7.model3.json')
  assert.equal((await scanModels(root)).defaultModelId, 'grace_ver7')
})

test('缺失目录返回空列表，无一级 Haru 时沿用排序首项作为默认模型', async t => {
  const root = await temporary(t)
  assert.deepEqual(await scanModels(join(root, 'missing')), { models: [], defaultModelId: '' })
  await writeModel(root, 'B/Haru/Haru.model3.json')
  await writeModel(root, 'A/other.model3.json')
  assert.equal((await scanModels(root)).defaultModelId, 'A/other')
})

test('跳过目录软链、循环链接和链接形式的扫描根目录', async t => {
  const base = await temporary(t)
  const root = join(base, 'models')
  const outside = join(base, 'outside')
  await writeModel(root, 'Haru/Haru.model3.json')
  await writeModel(outside, 'External/External.model3.json')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(outside, join(root, 'external'), linkType)
  await symlink(root, join(root, 'Haru', 'cycle'), linkType)
  await symlink(root, join(base, 'linked-root'), linkType)
  assert.deepEqual((await scanModels(root)).models.map(model => model.id), ['Haru'])
  assert.deepEqual(await scanModels(join(base, 'linked-root')), { models: [], defaultModelId: '' })
})

test('跳过模型入口文件软链', async t => {
  const base = await temporary(t)
  const root = join(base, 'models')
  await writeModel(root, 'Haru/Haru.model3.json')
  const outside = await writeModel(base, 'outside/External.model3.json')
  const linked = join(root, 'Haru', 'linked.model3.json')
  try {
    await symlink(outside, linked, 'file')
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw error
    }
    // 在无法创建文件软链的 Windows 环境，使用可读取的同名文件模拟软链目录项。
    await writeModel(root, 'Haru/linked.model3.json')
    const isSymbolicLink = Dirent.prototype.isSymbolicLink
    t.mock.method(Dirent.prototype, 'isSymbolicLink', function (this: Dirent) {
      return this.name === 'linked.model3.json' || isSymbolicLink.call(this)
    })
  }
  const read = t.mock.method(fs, 'readFile')
  syncBuiltinESMExports()
  try {
    assert.deepEqual((await scanModels(root)).models.map(model => model.id), ['Haru'])
    assert.deepEqual(read.mock.calls.map(call => call.arguments[0]), [join(root, 'Haru', 'Haru.model3.json')])
  } finally {
    read.mock.restore()
    syncBuiltinESMExports()
  }
})
