import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isRecord, type ModelList, type ModelInfo } from '../shared/protocol.ts'

export async function scanModels(root: string): Promise<ModelList> {
  const models: ModelInfo[] = []
  const rootInfo = await lstat(root).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  async function walk(dir: string, folders: string[]) {
    for (const file of await readdir(dir, { withFileTypes: true })) {
      if (file.name.startsWith('.') || file.isSymbolicLink()) continue
      const filePath = join(dir, file.name)
      if (file.isDirectory()) {
        await walk(filePath, [...folders, file.name])
        continue
      }
      if (!folders.length || !file.isFile() || !file.name.endsWith('.model3.json')) continue
      try {
        const data: unknown = JSON.parse(await readFile(filePath, 'utf8'))
        if (!isRecord(data) || !isRecord(data.FileReferences)) continue
        const list = data.FileReferences.Expressions
        const expressions = Array.isArray(list) ? list.flatMap(e =>
          isRecord(e) && typeof e.Name === 'string' ? [e.Name] : []) : []
        const name = file.name.slice(0, -'.model3.json'.length)
        // 保留一级目录的历史 ID。嵌套模型始终使用完整相对路径，避免与一级 ID 冲突。
        const id = folders.length === 1 && name === folders[0] ? name : [...folders, name].join('/')
        const url = '/live2d/models/' + [...folders, file.name].map(encodeURIComponent).join('/')
        models.push({ id, name, url, expressions })
      } catch {
        console.warn('跳过无法读取的模型入口：', [...folders, file.name].join('/'))
      }
    }
  }
  if (rootInfo && !rootInfo.isSymbolicLink()) await walk(root, [])
  models.sort((a, b) => a.id.localeCompare(b.id, 'en'))
  const defaultModelId = models.find(m => m.id === 'grace_ver7')?.id ??
    models.find(m => m.id === 'grace_ver6april')?.id ??
    models.find(m => m.id === 'Haru')?.id ?? models[0]?.id ?? ''
  return { models, defaultModelId }
}
