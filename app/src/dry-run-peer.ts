import type { Interactions, ServerEvent } from '@google/genai'
import { isRecord, type ValidatedTool } from '../shared/protocol.ts'
import { createHudReader, type ReceivedHud } from './dry-run-hud.ts'

const turns = [
  { name: 'look', args: { azimuth_deg: 12 } },
  { name: 'move', args: { direction: 'forward', distance_cm: 3.5 } },
  { name: 'look', args: { azimuth_deg: 47 } },
  { name: 'stop', args: {} },
  { name: 'look', args: { azimuth_deg: 12 } },
] as const satisfies readonly ValidatedTool[]

type CallName = typeof turns[number]['name']
type Receipt = Readonly<{ call_id: string, name: CallName, is_error: boolean, frameNo?: number }>
type Onset = Readonly<{ atMs: number, rms: number }>
// 只允许控制事件。实时 completed 同时携带 SDK 生命周期事件的 interaction。
type PeerEvent =
  | { event_type: 'step.start', index: number, step: { type: 'function_call', id: string, name: string, arguments: object } }
  | { event_type: 'step.delta', index: number, delta: { type: 'arguments_delta', arguments: string } }
  | { event_type: 'step.stop', index: number, step_usage: object }
  | Extract<ServerEvent, { event_type: 'function_call' | 'error' | 'interaction.status_update'
      | 'interaction.connected' | 'output.audio.start'
      | 'output.transcript.start' | 'output.transcript.delta' | 'output.transcript.stop' }>
  | (Extract<ServerEvent, { event_type: 'interaction.completed' }> & Interactions.InteractionCompletedEvent)

type Snapshot = Readonly<{
  peakRms: number
  replyCount: number
  onsets: readonly Onset[]
  events: readonly PeerEvent['event_type'][]
  results: readonly Receipt[]
  videoFrames: readonly number[]
  videoSensors: readonly ReceivedHud[]
  completeReceived: boolean
  invalidResults: number
}>

declare global {
  interface Window {
    readonly __ROVER_DRY_RUN__?: Snapshot
    readonly __ROVER_LAST_DRY_RUN__?: Snapshot
  }
}

function jpegBytes(event: Record<string, unknown>): number {
  if (event.mime_type !== 'image/jpeg' || typeof event.data !== 'string') return 0
  try {
    const jpeg = atob(event.data)
    return jpeg.startsWith('\xff\xd8\xff') && jpeg.endsWith('\xff\xd9') ? jpeg.length : 0
  } catch {
    return 0
  }
}

// 后半句用短停顿和变调分节。
function synthesizeReply(ctx: AudioContext): AudioBuffer {
  const buffer = ctx.createBuffer(1, Math.round(ctx.sampleRate * 2.5), ctx.sampleRate)
  const samples = buffer.getChannelData(0)
  const syllables = [
    // 起始时间、时长、基频、共振峰谐波
    [0, 0.46, 205, 3], [0.46, 0.23, 235, 4], [0.69, 0.32, 186, 3],
    [1.13, 0.29, 202, 4], [1.42, 0.24, 226, 3], [1.66, 0.26, 211, 5],
    [1.98, 0.22, 193, 4], [2.20, 0.30, 164, 3],
  ]
  for (const [start, duration, hz, harmonic] of syllables) {
    const offset = Math.round(start * ctx.sampleRate)
    const length = Math.round(duration * ctx.sampleRate)
    let phase = 0
    for (let i = 0; i < length; i++) {
      const t = i / length
      const envelope = Math.min(1, t * 20, (1 - t) * 9)
      // 按整句时间计算增益，前 600 ms 轻声，随后用 200 ms 平滑升至 0.30。
      const ramp = Math.min(1, Math.max(0, ((offset + i) / ctx.sampleRate - 0.6) / 0.2))
      const gain = 0.14 + (0.30 - 0.14) * ramp * ramp * (3 - 2 * ramp)
      phase += 2 * Math.PI * hz * (1 + 0.12 * Math.sin(Math.PI * t) - 0.1 * t) / ctx.sampleRate
      samples[offset + i] = gain * envelope * (0.26 * Math.sin(phase) + 0.12 * Math.sin(2 * phase) +
        0.09 * Math.sin(harmonic * phase) + 0.04 * Math.sin(8 * phase))
    }
  }
  return buffer
}

export function createDryRunPeer({ interactionId, authToken, duplex = false }: {
  interactionId: string, authToken: string, duplex?: boolean,
}) {
  if (!interactionId || !authToken) throw new Error('缺少本地会话凭证')
  const pc = new RTCPeerConnection({ iceServers: [] })
  const ctx = new AudioContext()
  const output = ctx.createMediaStreamDestination()
  const analyser = ctx.createAnalyser()
  const samples = new Float32Array(analyser.fftSize)
  const sink = new Audio()
  sink.muted = true
  const lifetime = new AbortController()
  const { signal } = lifetime
  let offered = false
  let channel: RTCDataChannel | undefined
  let input: MediaStreamAudioSourceNode | undefined
  let replyBuffer: AudioBuffer | undefined
  let voice: AudioBufferSourceNode | undefined
  let meterTimer: number | undefined
  const callTimers = new Set<number>()
  let closeTimer: number | undefined
  let lastSound = -Infinity
  let aboveSince: number | undefined
  let armed = true
  let peakRms = 0
  const onsets: Onset[] = []
  let completeReceived = false
  let invalidResults = 0
  const events: PeerEvent['event_type'][] = []
  const results: Receipt[] = []
  const videoFrames: number[] = []
  const videoSensors: ReceivedHud[] = []
  const readHud = duplex ? createHudReader() : undefined
  let lastFrameTime = -Infinity
  const pending = new Map<string, { name: CallName, transcriptId?: string, frameNo?: number }>()
  let nextStep = 0
  const snapshot = (): Snapshot => Object.freeze({
    peakRms, replyCount: onsets.length, onsets: Object.freeze([...onsets]),
    events: Object.freeze([...events]), results: Object.freeze([...results]),
    videoFrames: Object.freeze([...videoFrames]), videoSensors: Object.freeze([...videoSensors]), completeReceived, invalidResults,
  })
  Object.defineProperty(window, '__ROVER_DRY_RUN__', { configurable: true, get: snapshot })

  function stopVoice(): void {
    if (!voice) return
    voice.onended = null
    voice.stop()
    voice.disconnect()
    voice = undefined
  }

  function stopReplies(): void {
    window.clearInterval(meterTimer)
    for (const timer of callTimers) window.clearTimeout(timer)
    callTimers.clear()
    stopVoice()
  }

  function close(): void {
    if (signal.aborted) return
    lifetime.abort()
    stopReplies()
    window.clearTimeout(closeTimer)
    input?.disconnect()
    analyser.disconnect()
    sink.pause()
    sink.srcObject = null
    for (const track of output.stream.getTracks()) track.stop()
    channel?.close()
    pc.onicegatheringstatechange = null
    pc.close()
    void ctx.close().catch(() => {})
    if (Object.getOwnPropertyDescriptor(window, '__ROVER_DRY_RUN__')?.get === snapshot) {
      Object.defineProperty(window, '__ROVER_LAST_DRY_RUN__', { configurable: true, value: snapshot() })
      Reflect.deleteProperty(window, '__ROVER_DRY_RUN__')
    }
  }

  function send(event: PeerEvent): boolean {
    if (signal.aborted || channel?.readyState !== 'open') return false
    try {
      channel.send(JSON.stringify(event))
      events.push(event.event_type)
      return true
    } catch {
      close()
      return false
    }
  }

  function callTool(name: CallName, args: Record<string, unknown>, transcriptId?: string) {
    const callId = crypto.randomUUID()
    // 记录决策时实际读到的 JPEG。动作完成前可能已收到角度不同的新画面。
    pending.set(callId, { name, transcriptId, frameNo: transcriptId ? videoSensors.length : undefined })
    if (duplex) {
      const index = nextStep++
      const json = JSON.stringify(args)
      send({ event_type: 'step.start', index, step: { type: 'function_call', id: callId, name, arguments: {} } })
      for (const part of [json.slice(0, 8), json.slice(8)]) {
        send({ event_type: 'step.delta', index, delta: { type: 'arguments_delta', arguments: part } })
      }
      send({ event_type: 'step.stop', index, step_usage: { output_tokens: 5 } })
    }
    send({ event_type: 'function_call', call_id: callId, name, arguments: args })
  }

  function endTranscript(transcript_id: string) {
    send({ event_type: 'output.transcript.stop', transcript_id })
    // 双工下模型字幕可能缺少 stop，只有 idle 表示这一轮结束。
    send({ event_type: 'interaction.status_update', interaction_id: interactionId, status: 'idle' })
  }

  function faceVoice(transcriptId: string, onset: number) {
    const hud = videoSensors.at(-1)
    // 等本次发言的画面，不借用上一句，按接收时间挑选样本。
    if (lastFrameTime < Math.max(onset, lastSound - 0.08) || ctx.currentTime - lastSound < 0.22) {
      if (ctx.currentTime - lastSound > 3) return endTranscript(transcriptId)
      const timer = window.setTimeout(() => {
        callTimers.delete(timer)
        faceVoice(transcriptId, onset)
      }, 80)
      callTimers.add(timer)
      return
    }
    // 由帧内标出的样本年龄推算采样时刻，给上行缓冲和十分之一秒的舍入留出余量。
    if (!hud || hud.voice_deg === null || hud.age_s === null || lastFrameTime - hud.age_s < onset - 0.22) {
      return endTranscript(transcriptId)
    }
    callTool('look', { azimuth_deg: hud.voice_deg }, transcriptId)
  }

  function reply(atMs: number, rms: number): void {
    const turn = onsets.length % turns.length
    const { name, args } = turns[turn]
    const transcriptId = duplex ? crypto.randomUUID() : undefined
    if (transcriptId) {
      if (!send({ event_type: 'output.transcript.start', source: 'user', transcript_id: transcriptId })) return
      send({ event_type: 'output.transcript.delta', transcript_id: transcriptId, text: '我在哪边？' })
      send({ event_type: 'output.transcript.delta', transcript_id: transcriptId, text: '转向我。' })
    }

    // 新发言撤销还没有发出的旧动作，已送达的工具仍须匹配回执。
    for (const timer of callTimers) window.clearTimeout(timer)
    callTimers.clear()
    stopVoice()
    const source = ctx.createBufferSource()
    replyBuffer ??= synthesizeReply(ctx)
    source.buffer = replyBuffer
    source.connect(output)
    source.onended = () => {
      source.disconnect()
      if (voice === source) voice = undefined
    }
    voice = source
    // 第二轮只播首音节。第三轮给途中抢话、第五轮给静止开口留出时间，工具独立计时。
    const audioDelay = turn === 2 ? 0.25 : turn === 4 ? 0.4 : 0
    source.start(ctx.currentTime + audioDelay, 0, turn === 1 ? 0.46 : replyBuffer.duration)
    onsets.push(Object.freeze({ atMs, rms }))
    if (duplex) {
      if (!send({ event_type: 'error', error: { message: '本地非致命错误' } })) return
      const transcript_id = crypto.randomUUID()
      send({ event_type: 'output.transcript.start', source: 'model', transcript_id })
      send({ event_type: 'output.transcript.delta', transcript_id, text: '收到。' })
      if (!send({ event_type: 'interaction.status_update', interaction_id: interactionId, status: 'incomplete' })) return
    }
    const timer = window.setTimeout(() => {
      callTimers.delete(timer)
      if (transcriptId) faceVoice(transcriptId, atMs / 1000)
      else callTool(name, args)
    }, duplex || turn === 0 ? 1650 : name === 'move' ? 960 : 700)
    callTimers.add(timer)
  }

  function receiveResult(event: Record<string, unknown>): void {
    const { call_id, name, is_error } = event
    const call = typeof call_id === 'string' ? pending.get(call_id) : undefined
    if (!call || typeof call_id !== 'string' || name !== call.name || typeof is_error !== 'boolean' ||
        !isRecord(event.result)) {
      invalidResults++
      return
    }
    pending.delete(call_id)
    results.push(Object.freeze({ call_id, name: call.name, is_error, frameNo: call.frameNo }))
    if (call.transcriptId) endTranscript(call.transcriptId)
  }

  pc.addEventListener('track', ({ track }) => {
    if (track.kind !== 'audio' || input) return
    const stream = new MediaStream([track])
    // 保持浏览器解码，不把上行音频播放到扬声器或回传到下行。
    sink.srcObject = stream
    void sink.play().catch(() => {})
    input = ctx.createMediaStreamSource(stream)
    input.connect(analyser)
    meterTimer = window.setInterval(() => {
      if (ctx.state !== 'running') return
      analyser.getFloatTimeDomainData(samples)
      let sum = 0
      for (const sample of samples) sum += sample * sample
      const rms = Math.sqrt(sum / samples.length)
      const now = ctx.currentTime
      peakRms = Math.max(peakRms, rms)
      if (rms <= 0.003) {
        aboveSince = undefined
        if (now - lastSound >= 0.4) armed = true
        return
      }
      // 两个阈值之间的残音既打断静音计时，也不能累计为新一轮发声。
      if (now - lastSound > 0.05) aboveSince = undefined
      lastSound = now
      if (rms <= 0.015) {
        aboveSince = undefined
        return
      }
      aboveSince ??= now
      if (!armed || now - aboveSince < 0.02 || channel?.readyState !== 'open') return
      armed = false
      reply(Math.round(now * 1000), rms)
    }, 20)
  }, { signal })

  pc.addEventListener('datachannel', ({ channel: incoming }) => {
    if (channel || incoming.label !== 'events') {
      incoming.close()
      return
    }
    channel = incoming
    const connected = () => {
      if (!send({ event_type: 'interaction.connected' })) return
      // 会话常驻通道不带 stream_id，也不逐轮发送 audio.stop。
      send({ event_type: 'output.audio.start' })
    }
    if (incoming.readyState === 'open') connected()
    else incoming.addEventListener('open', connected, { signal, once: true })
    incoming.addEventListener('close', close, { signal })
    incoming.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string' || completeReceived) return
      let event: unknown
      try { event = JSON.parse(data) } catch { return }
      if (!isRecord(event)) return
      if (event.event_type === 'function_result') {
        receiveResult(event)
      } else if (event.event_type === 'input.video.append') {
        const bytes = jpegBytes(event)
        if (!bytes || bytes >= 46 * 1024) return
        const index = videoFrames.push(bytes) - 1
        const received = ctx.currentTime
        if (readHud && typeof event.data === 'string') {
          void readHud(event.data).catch(() => null).then(hud => {
            if (signal.aborted) return
            videoSensors[index] = hud
            if (index === videoFrames.length - 1) lastFrameTime = received
          })
        }
      } else if (event.event_type === 'interaction.complete') {
        completeReceived = true
        stopReplies()
        // 等客户端收到确认后关闭通道，超时则自行回收。
        closeTimer = window.setTimeout(close, 1200)
        send({ event_type: 'interaction.completed', interaction: { id: interactionId, status: 'completed' } })
      }
    }, { signal })
  }, { signal })
  pc.addEventListener('connectionstatechange', () => {
    if (pc.connectionState === 'failed') close()
  }, { signal })

  async function answer(sdp: string): Promise<Response> {
    await ctx.resume()
    signal.throwIfAborted()
    // 仅让同页 SDK 通过 answer 的主机候选发起连通性检查，避免探测 offer 指定的外部地址。
    const localOffer = sdp.replace(/^a=candidate:[^\r\n]*(?:\r?\n|$)/gim, '')
    await pc.setRemoteDescription({ type: 'offer', sdp: localOffer })
    pc.addTrack(output.stream.getAudioTracks()[0], output.stream)
    await pc.setLocalDescription(await pc.createAnswer())
    signal.throwIfAborted()
    if (pc.iceGatheringState !== 'complete') {
      await new Promise<void>(resolve => {
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete') resolve()
        }
      })
      pc.onicegatheringstatechange = null
    }
    signal.throwIfAborted()
    return Response.json({ answer_sdp: pc.localDescription!.sdp })
  }

  async function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const path = `/v1beta/interactions/${encodeURIComponent(interactionId)}:webrtc`
    if (url.origin !== location.origin || url.pathname !== path || url.search ||
        request.method !== 'POST' || request.headers.get('x-goog-api-key') !== authToken) {
      throw new TypeError('拒绝非本地会话信令')
    }
    const body: unknown = await request.json()
    if (!isRecord(body) || typeof body.offer_sdp !== 'string' || !body.offer_sdp) {
      throw new TypeError('缺少本地 SDP offer')
    }
    signal.throwIfAborted()
    request.signal.throwIfAborted()
    if (offered) throw new Error('本地连接已使用')
    offered = true
    request.signal.addEventListener('abort', close, { once: true })
    try {
      // 连接关闭时浏览器可能不再完成正在进行的 SDP 操作。
      return await Promise.race([
        answer(body.offer_sdp),
        new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        }),
      ])
    } catch (error) {
      close()
      throw error
    } finally {
      request.signal.removeEventListener('abort', close)
    }
  }

  return { fetch, close }
}
