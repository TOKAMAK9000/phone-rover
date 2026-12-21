import { isRecord } from './protocol.ts'

export function isDiagnosticCallId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function sanitizeImageParts(parts: unknown[]): unknown[] {
  let changed = false
  const next = parts.map(part => {
    if (isRecord(part) && part.type === 'image' && typeof part.data === 'string' && part.data.length > 4096) {
      changed = true
      return { ...part, data: { base64Length: part.data.length } }
    }
    return part
  })
  return changed ? next : parts
}

// 仅压缩媒体块。工具参数里的 data、错误正文及未知字段保持原样。
export function sanitizeDiagnostic(input: unknown): Record<string, unknown> | null {
  if (!isRecord(input)) return null
  const type = input.event_type ?? input.type ?? input.eventType
  const compressTopData = (type === 'output.audio.append' || type === 'input.video.append' || type === 'input.audio.append') &&
    typeof input.data === 'string' && input.data.length > 4096
  const content = Array.isArray(input.content) ? sanitizeImageParts(input.content) : input.content
  const result = Array.isArray(input.result) ? sanitizeImageParts(input.result) : input.result
  if (!compressTopData && content === input.content && result === input.result) return input
  return {
    ...input,
    ...(compressTopData && { data: { base64Length: (input.data as string).length } }),
    ...(Array.isArray(input.content) && content !== input.content && { content }),
    ...(Array.isArray(input.result) && result !== input.result && { result }),
  }
}
