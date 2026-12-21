import type { Fetch } from '@google/genai'
import { sanitizeDiagnostic } from '../shared/diagnostics.ts'
import { isRecord } from '../shared/protocol.ts'

type Fields = Record<string, unknown>
type ConnectStage = 'session' | 'microphone' | 'sdp' | 'reconnect'

export function connectFailure(error: unknown, stage: ConnectStage): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError' ||
        error.message.startsWith('Timed out waiting for WebRTC')) return 'connect_failed:timeout'
    if (error.message.startsWith('WebRTC events data channel closed before opening')) return 'datachannel_closed'
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') return 'connect_failed:permissions'
    if (error.name === 'NetworkError' || (stage === 'session' && error instanceof TypeError)) {
      return 'connect_failed:network'
    }
  }
  return `connect_failed:${stage}`
}

function audioStats(report: RTCStatsReport) {
  const stats = {
    packetsSent: 0,
    bytesSent: 0,
    packetsReceived: 0,
    bytesReceived: 0,
    inboundAudioEnergy: 0,
    videoPacketsSent: 0,
    videoBytesSent: 0,
    framesSent: 0,
  }
  report.forEach(entry => {
    const kind = entry.kind ?? entry.mediaType
    if (kind === 'audio') {
      if (entry.type === 'outbound-rtp') {
        if (Number.isFinite(entry.packetsSent)) stats.packetsSent += entry.packetsSent
        if (Number.isFinite(entry.bytesSent)) stats.bytesSent += entry.bytesSent
      } else if (entry.type === 'inbound-rtp') {
        if (Number.isFinite(entry.packetsReceived)) stats.packetsReceived += entry.packetsReceived
        if (Number.isFinite(entry.bytesReceived)) stats.bytesReceived += entry.bytesReceived
        if (Number.isFinite(entry.totalAudioEnergy)) stats.inboundAudioEnergy += entry.totalAudioEnergy
      }
    } else if (kind === 'video' && entry.type === 'outbound-rtp') {
      if (Number.isFinite(entry.packetsSent)) stats.videoPacketsSent += entry.packetsSent
      if (Number.isFinite(entry.bytesSent)) stats.videoBytesSent += entry.bytesSent
      if (Number.isFinite(entry.framesSent)) stats.framesSent += entry.framesSent
    }
  })
  return stats
}

function selectedPair(report: RTCStatsReport) {
  let selectedId: string | undefined
  let nominated: RTCIceCandidatePairStats | undefined
  report.forEach(entry => {
    if (entry.type === 'transport' && entry.selectedCandidatePairId) selectedId = entry.selectedCandidatePairId
    if (entry.type === 'candidate-pair' && entry.state === 'succeeded' && (entry.nominated || entry.selected)) {
      nominated = entry
    }
  })
  const pair = selectedId ? report.get(selectedId) : nominated
  if (!pair) return
  const local = report.get(pair.localCandidateId)
  const remote = report.get(pair.remoteCandidateId)
  return { localType: local?.candidateType, remoteType: remote?.candidateType, protocol: local?.protocol ?? remote?.protocol }
}

// 每次 start 独占一个实例。换连沿用 callId，PC 和采样窗口按连接隔离。
export class LiveDiagnostics {
  readonly callId = crypto.randomUUID()
  private peer?: RTCPeerConnection
  private timer?: number
  private iceKey = ''
  private pair?: ReturnType<typeof selectedPair>
  private previous?: ReturnType<typeof audioStats>
  private headRms = 0
  private mixRms = 0
  signalingFailure?: string

  constructor(private readonly audio: HTMLAudioElement, private readonly mouthOpen?: () => number) {}

  private post(event: string, fields: Fields): void {
    if (typeof window === 'undefined' || !window.location) return
    try {
      const data = sanitizeDiagnostic({ ...fields, event, callId: this.callId })
      if (!data) return
      void fetch('/api/diag', {
        method: 'POST', mode: 'same-origin', redirect: 'error', keepalive: event === 'call_end',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      }).then(response => {
        if (!response.ok) console.warn('[diag]', response.status, event)
      }).catch(error => console.warn('[diag]', error))
    } catch (error) {
      console.warn('[diag]', error)
    }
  }

  start(inputMode: 'virtual' | 'device', track: MediaStreamTrack): void {
    const { sampleRate, channelCount } = track.getSettings?.() ?? {}
    this.post('call_start', {
      inputMode, readyState: track.readyState, enabled: track.enabled, muted: track.muted, sampleRate, channelCount,
    })
  }

  serverEvent(event: Fields): void {
    this.post('server_event', { eventType: event.event_type ?? event.type, raw: sanitizeDiagnostic(event) })
  }

  sentEvent(event: Fields): void {
    this.post('client_event', { eventType: event.event_type ?? event.type, raw: sanitizeDiagnostic(event) })
  }

  // SDK 3.11.1 仅在 :webrtc 交换时使用此实例的 fetch，成功时不读取 SDP 正文。
  observeSdp(send: Fetch): Fetch {
    this.signalingFailure = undefined
    return async (input, init) => {
      const pc = this.peer
      const start = performance.now()
      let response: Response
      try {
        response = await send(input, init)
      } catch (error) {
        if (pc && this.peer === pc) {
          const timedOut = init?.signal?.aborted || (error instanceof Error &&
            (error.name === 'TimeoutError' || error.name === 'AbortError' || /timed?\s*out/i.test(error.message)))
          const message = timedOut ? 'timeout' : 'network'
          this.signalingFailure = `connect_failed:${message}`
          this.post('sdp_exchange', { ok: false, durationMs: Math.round(performance.now() - start),
            message: error instanceof Error ? error.message : String(error) })
        }
        throw error
      }
      const durationMs = Math.round(performance.now() - start)
      let detail: Fields = {}
      if (!response.ok) {
        try {
          const body: unknown = await response.clone().json()
          if (isRecord(body)) detail = { ...isRecord(body.error) ? body.error : body, raw: body }
        } catch {
          detail.message = await response.clone().text().catch(() => '')
        }
      }
      if (pc && this.peer === pc) {
        this.post('sdp_exchange', {
          ok: response.ok, durationMs, httpStatus: response.status,
          raw: detail.raw, serverCode: detail.code, status: detail.status, message: detail.message,
        })
      }
      return response
    }
  }

  attach(pc: RTCPeerConnection): void {
    this.peer = pc
    this.iceKey = ''
    this.pair = undefined
    this.previous = undefined
    this.iceState(pc)
  }

  iceState(pc: RTCPeerConnection): void {
    if (pc !== this.peer) return
    const state = { iceConnectionState: pc.iceConnectionState, connectionState: pc.connectionState, ...this.pair }
    const key = JSON.stringify(state)
    if (key === this.iceKey) return
    this.iceKey = key
    this.post('ice_state', state)
  }

  live(): void {
    const pc = this.peer
    if (!pc) return
    void this.sample(pc, false)
    this.timer = window.setInterval(() => {
      if (this.peer === pc) void this.sample(pc, false)
    }, 2000)
  }

  level(head: number, mix: number): void {
    this.headRms = Math.max(this.headRms, head)
    this.mixRms = Math.max(this.mixRms, mix)
  }

  private async sample(pc: RTCPeerConnection | undefined, final: boolean, audioMuted = this.audio.muted): Promise<void> {
    const fields = { headRms: this.headRms, mixRms: this.mixRms, audioPaused: this.audio.paused, audioMuted, final }
    this.headRms = this.mixRms = 0
    let mouthOpen: number | undefined
    let stats = this.previous
    let timer: number | undefined
    try {
      mouthOpen = this.mouthOpen?.()
      if (pc) {
        // 已关闭的 PC 可能无法完成 getStats，不能丢失 call_end。
        const timeout = new Promise<undefined>(resolve => {
          timer = window.setTimeout(() => resolve(undefined), 500)
        })
        const report = await Promise.race([pc.getStats(), timeout])
        if (report?.size) {
          stats = audioStats(report)
          if (this.peer === pc) {
            this.previous = stats
            this.pair = selectedPair(report) ?? this.pair
            this.iceState(pc)
          }
        }
      }
    } catch {
      // 终止事件可能已让 SDK 关闭 PC，保留最近一次的计数。
    } finally {
      if (timer !== undefined) window.clearTimeout(timer)
    }
    if (final || !pc || this.peer === pc) this.post('media_stats', { ...fields, ...stats, mouthOpen })
  }

  detach(audioMuted: boolean, switching = false): Promise<void> {
    if (this.timer !== undefined) window.clearInterval(this.timer)
    this.timer = undefined
    const pc = this.peer
    if (!pc) return Promise.resolve()
    this.iceState(pc)
    this.peer = undefined
    // 同一通话换连时同步写出旧连接最后的快照，异步统计不得混入下一段连接。
    return this.sample(switching ? undefined : pc, !switching, audioMuted)
  }

  end(reason: string): void {
    this.post('call_end', { reason })
  }
}
