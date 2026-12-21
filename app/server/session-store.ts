import { randomBytes } from 'node:crypto'
import { type IncomingMessage, type ServerResponse } from 'node:http'
import { TLSSocket } from 'node:tls'
import { isGeminiModel, isGeminiVoice, type OpenAILiveSessionInfo, type SessionInfo } from '../shared/protocol.ts'
import { createEphemeralSession, revokeEphemeralSession, type GeminiConfig } from './gemini-session.ts'
import { closeOpenAISession, createOpenAISession, isAudioSdp, type OpenAIConfig } from './openai-session.ts'

type Live = Extract<SessionInfo, { configured: true }>
type ActiveSession = {
  credentials: Live | Pick<OpenAILiveSessionInfo, 'sessionId' | 'expiresAt'>
  cookie: string
  timer?: NodeJS.Timeout
  revoking?: Promise<boolean>
}

function owns(req: IncomingMessage, session: ActiveSession) {
  return req.headers.cookie?.split(';').some(item => item.trim() === session.cookie)
}

export function sessionStore(config: GeminiConfig, openai: OpenAIConfig) {
  let active: ActiveSession | undefined
  const pending = new Set<Promise<SessionInfo | OpenAILiveSessionInfo>>()
  const sessions = new Set<ActiveSession>()
  let closed = false
  let latest = 0

  // 手动撤销、响应中途断开、凭证到期及停服复用同一请求，失败保留记录供重试。
  function release(session: ActiveSession): Promise<boolean> {
    if (session.revoking) return session.revoking
    clearTimeout(session.timer)
    const { credentials } = session
    const openaiSession = 'sessionId' in credentials
    const revoke = openaiSession ? closeOpenAISession(openai, credentials.sessionId) :
      credentials.dryRun ? Promise.resolve({ revoked: true }) :
        revokeEphemeralSession(credentials.interactionId, credentials.authToken, config.apiKey)
    session.revoking = revoke
      .then(result => result.revoked ? null : '未确认凭证撤销', error => error ?? '撤销失败')
      .then(reason => {
        const revoked = reason === null
        session.revoking = undefined
        if (revoked) console.info(openaiSession ? 'OpenAI 会话已结束' : '临时会话凭证已撤销')
        else console.error('[session]', '撤销失败', reason)
        // OpenAI 的截止时间是本地清理策略，不代表上游已终止，失败时后台重试。
        const remaining = Date.parse(credentials.expiresAt!) - Date.now()
        if (revoked || (!openaiSession && remaining <= 0)) {
          sessions.delete(session)
          if (active === session) active = undefined
        } else if (!closed) {
          const retry = openaiSession ? 30000 : Math.min(remaining, 30000)
          session.timer = setTimeout(() => void release(session), retry).unref()
        }
        return revoked
      })
    return session.revoking
  }

  async function issue(req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>) {
    if (closed) return { status: 503, body: { error: 'closed' } }
    let offer: string | undefined
    let gemini = config
    if (body.provider === 'openai') {
      if (config.dryRun || !openai.apiKey) return { status: 503, body: { error: 'openai_not_configured' } }
      if (!isAudioSdp(body.offerSdp) || typeof body.callId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.callId) ||
          Object.keys(body).some(key => !['provider', 'offerSdp', 'callId'].includes(key))) {
        return { status: 400, body: { error: 'invalid_request' } }
      }
      offer = body.offerSdp
    } else if (body.provider !== undefined && body.provider !== 'gemini') {
      return { status: 400, body: { error: 'invalid_provider' } }
    } else {
      if (body.model !== undefined) {
        if (!isGeminiModel(body.model)) return { status: 400, body: { error: 'invalid_model' } }
        gemini = { ...gemini, model: body.model }
      }
      if (body.voice !== undefined) {
        if (!isGeminiVoice(body.voice)) return { status: 400, body: { error: 'invalid_voice' } }
        gemini = { ...gemini, voice: body.voice }
      }
    }
    if (!offer && !gemini.dryRun && !gemini.apiKey) return { status: 200, body: await createEphemeralSession(gemini) }
    const serial = ++latest
    if (active) {
      void release(active)
      active = undefined
    }
    const creation = offer ? createOpenAISession(openai, offer) : createEphemeralSession(gemini)
    pending.add(creation)
    try {
      const credentials = await creation
      if (!credentials.configured) return { status: 200, body: credentials }
      const secure = req.socket instanceof TLSSocket
      const cookie = 'rover_session_' + req.socket.localPort + '=' + randomBytes(32).toString('base64url')
      let expires = Date.parse(credentials.expiresAt ?? '')
      if (!Number.isFinite(expires)) {
        expires = Date.now() + 30 * 60 * 1000
        credentials.expiresAt = new Date(expires).toISOString()
      }
      // 只保留撤销所需信息，避免缓存 SDP 中的网络地址和临时凭证。
      const session: ActiveSession = { cookie, credentials: 'sessionId' in credentials
        ? { sessionId: credentials.sessionId, expiresAt: credentials.expiresAt } : credentials }
      sessions.add(session)
      if (serial === latest) active = session
      if ('sessionId' in credentials && !credentials.answerSdp) {
        await release(session)
        return { status: 502, body: { error: 'invalid_answer' } }
      }
      if (serial !== latest || closed || res.destroyed || expires <= Date.now()) {
        await release(session)
        return { status: 503, body: { error: 'session_unavailable' } }
      }
      const ttl = expires - Date.now()
      session.timer = setTimeout(() => void release(session), Math.min(ttl, 2147483647)).unref()
      res.once('close', () => {
        if (!res.writableFinished && active === session) void release(session)
      })
      res.setHeader('Set-Cookie', cookie + '; HttpOnly; SameSite=Strict; Path=/api/session' + (secure ? '; Secure' : ''))
      return { status: 200, body: credentials }
    } finally {
      pending.delete(creation)
    }
  }

  async function revoke(req: IncomingMessage, body: Record<string, unknown>) {
    const { provider, sessionId, interactionId, authToken } = body
    if (provider === 'openai') {
      if (typeof sessionId !== 'string' || !sessionId || Object.keys(body).some(key => !['provider', 'sessionId'].includes(key))) {
        return { status: 400, body: { error: 'invalid_credentials' } }
      }
      if (!active || !owns(req, active) || !('sessionId' in active.credentials) ||
          active.credentials.sessionId !== sessionId) return { status: 403, body: { error: 'forbidden' } }
    } else {
      if (provider !== undefined && provider !== 'gemini') return { status: 400, body: { error: 'invalid_provider' } }
      if (typeof interactionId !== 'string' || !interactionId || typeof authToken !== 'string' || !authToken) {
        return { status: 400, body: { error: 'invalid_credentials' } }
      }
      if (!active || !owns(req, active) || !('interactionId' in active.credentials) ||
          active.credentials.interactionId !== interactionId || active.credentials.authToken !== authToken) {
        return { status: 403, body: { error: 'forbidden' } }
      }
    }
    const revoked = await release(active)
    return { status: revoked ? 200 : 502, body: { revoked } }
  }

  async function close() {
    closed = true
    await Promise.allSettled(pending)
    if ((await Promise.all(Array.from(sessions, release))).includes(false)) throw new Error('停服时未确认凭证撤销')
  }
  return { issue, revoke, close }
}
