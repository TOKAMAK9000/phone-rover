import { WebSocket, type ClientOptions } from 'ws'
import { DEFAULT_SYSTEM_INSTRUCTION, isRecord, LIVE_TOOLS, type OpenAILiveSessionInfo } from '../shared/protocol.ts'

export type OpenAIOptions = {
  apiKey: string
  model?: string
  delegationModel?: string
  fetch?: typeof fetch
  attach?: (url: string, options: ClientOptions) => WebSocket
}

export function openaiConfig(options: OpenAIOptions = {
  apiKey: process.env.OPENAI_API_KEY ?? '',
  model: process.env.OPENAI_LIVE_MODEL,
  delegationModel: process.env.OPENAI_DELEGATION_MODEL,
}) {
  return {
    apiKey: options.apiKey.trim(),
    model: options.model?.trim() || 'gpt-live-1.2',
    delegationModel: options.delegationModel?.trim() || 'gpt-5.4-mini',
    fetch: options.fetch ?? fetch,
    attach: options.attach ?? ((url: string, opts: ClientOptions) => new WebSocket(url, opts)),
  }
}

export type OpenAIConfig = ReturnType<typeof openaiConfig>

export function isAudioSdp(value: unknown): value is string {
  return typeof value === 'string' && Buffer.byteLength(value) <= 65536 &&
    /^v=0\r?\n/.test(value) && /\nm=audio [^\r\n]+/.test(value) && !value.includes('\0')
}

function validSessionId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,255}$/.test(id)
}

export async function createOpenAISession(config: OpenAIConfig, offerSdp: string): Promise<OpenAILiveSessionInfo> {
  if (!config.apiKey || !isAudioSdp(offerSdp)) throw new Error('无效的会话请求')
  const session = {
    model: config.model, store: false,
    instructions: DEFAULT_SYSTEM_INSTRUCTION,
    wake_policy: { type: 'speech' }, idle_timeout_s: 60,
    client: {
      data_channel: {
        allowed_client_events: [
          'response.item.create', 'response.create', 'session.close',
          'session.instructions.append', 'session.thinking.append',
        ],
      },
    },
    delegation: {
      type: 'responses',
      responses: {
        model: config.delegationModel,
        instructions: DEFAULT_SYSTEM_INSTRUCTION,
        tool_choice: 'auto', parallel_tool_calls: true,
        // 关闭 strict 以保留 move 的可选字段。
        tools: LIVE_TOOLS.map(tool => ({ ...tool, strict: false })),
      },
    },
  }
  const response = await config.fetch('https://api.openai.com/v1/live/sessions', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, transport: { type: 'webrtc', sdp: offerSdp } }),
  })
  if (!response.ok) {
    const detail = await response.text()
    throw Object.assign(new Error(detail || '创建会话失败'), { status: response.status })
  }
  const data: unknown = await response.json()
  if (!isRecord(data) || !isRecord(data.session) || !validSessionId(data.session.id)) {
    throw new Error('未取得会话标识')
  }
  // 即使应答损坏，也让存储层先登记上游 ID，以便立即关闭并在失败后重试。
  const answer = isRecord(data.transport) && data.transport.type === 'webrtc' ? data.transport.sdp : null
  return {
    configured: true, mode: 'live', provider: 'openai', sessionId: data.session.id,
    answerSdp: isAudioSdp(answer) ? answer : '', model: config.model, expiresAt: null,
  }
}

// /hangup 仅用于 SIP。浏览器先行关闭或连接异常时，以服务端保存的 ID 连接旁路确认结束。
export async function closeOpenAISession(config: OpenAIConfig, sessionId: string): Promise<{ revoked: boolean }> {
  if (!config.apiKey || !validSessionId(sessionId)) return { revoked: false }
  return new Promise(resolve => {
    const ws = config.attach('wss://api.openai.com/v1/live/sessions/' + sessionId + '/attach', {
      headers: { Authorization: 'Bearer ' + config.apiKey },
      followRedirects: false, handshakeTimeout: 5000, maxPayload: 1024 * 1024,
    })
    const timer = setTimeout(() => finish(false), 10000)
    let done = false
    function finish(revoked: boolean) {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ revoked })
      ws.terminate()
    }
    ws.on('error', () => finish(false))
    ws.once('close', () => finish(false))
    ws.once('unexpected-response', (_, response) => {
      // 已结束的会话可能无法再附加。其他错误不作为关闭成功处理。
      finish(response.statusCode === 404 || response.statusCode === 410)
      response.destroy()
    })
    ws.on('message', raw => {
      try {
        const event: unknown = JSON.parse(raw.toString())
        if (isRecord(event) && event.type === 'session.closed') finish(true)
      } catch { finish(false) }
    })
    ws.once('open', () => {
      if (!done) ws.send(JSON.stringify({ type: 'session.close' }), error => { if (error) finish(false) })
    })
  })
}
