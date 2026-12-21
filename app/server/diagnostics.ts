import { randomUUID } from 'node:crypto'
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { isDiagnosticCallId, sanitizeDiagnostic } from '../shared/diagnostics.ts'
import { isRecord, type LiveProvider, type OpenAILiveSessionInfo, type SessionInfo } from '../shared/protocol.ts'

export function diagnostics(file: string) {
  let queue = Promise.resolve()
  let directoryReady = false
  let warned = false

  function record(fields: Record<string, unknown>) {
    const now = Date.now()
    const entry = { ts: new Date(now).toISOString(), ...fields }
    const line = JSON.stringify(entry) + '\n'
    try { console.info('[diag]', line.trimEnd()) } catch { /* 控制台不可用时仍尝试写盘。 */ }
    queue = queue.then(async () => {
      try {
        if (!directoryReady) {
          await mkdir(dirname(file), { recursive: true, mode: 0o700 })
          directoryReady = true
        }
        await appendFile(file, line, { mode: 0o600 })
        warned = false
      } catch {
        directoryReady = false
        if (!warned) {
          warned = true
          try { console.warn('[diag] 写入诊断文件失败') } catch { /* 不影响后续记录。 */ }
        }
      }
    })
  }

  function report(input: unknown) {
    const fields = sanitizeDiagnostic(input)
    if (!fields) return 400
    record(fields)
    return 200
  }

  function sessionIssued(callId: unknown, session: Extract<SessionInfo, { configured: true }> | OpenAILiveSessionInfo) {
    const expires = Date.parse(session.expiresAt ?? '')
    if (!Number.isFinite(expires)) return
    record({
      event: 'session_issued',
      callId: isDiagnosticCallId(callId) ? callId : randomUUID(),
      model: session.model,
      ...('sessionId' in session ? { sessionId: session.sessionId }
        : { interactionId: session.interactionId, thinkingLevel: session.thinkingLevel }),
      expiresAt: new Date(expires).toISOString(),
      ttlMs: Math.max(0, expires - Date.now()),
    })
  }

  function sessionFailed(callId: unknown, provider: LiveProvider, model: string, error: unknown) {
    // 只取上游错误字段，避免把 SDK 的请求头和配置一起写入日志。
    const { name, message, status, code } = isRecord(error) ? error : { message: String(error) }
    record({
      event: 'session_failed',
      callId: isDiagnosticCallId(callId) ? callId : randomUUID(),
      provider, model, name, message, status, code,
    })
  }

  return { report, sessionIssued, sessionFailed, flush: () => queue }
}
