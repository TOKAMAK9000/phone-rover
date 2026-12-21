// 通过 addInitScript 在受测页面运行。使用生产 SDK、真实浏览器音轨和数据通道，
// 仅在本页处理临时凭证、SDP、媒体授权和故障注入。
export function installPeer({ virtual = false, openai = false, captureFrames = virtual } = {}) {
  const rtc = window.rtc = {
    issued: [], revoked: [], peers: [], tracks: [], received: [], timeline: [],
    frames: [], encodes: [], waiting: {}, faults: {}, errors: [], ttl: 120_000,
    cameraRequests: 0, voiceSends: [],
    send(event) {
      this.peers.at(-1).channel.send(JSON.stringify(event))
    },
    release(key) {
      this.waiting[key]()
      delete this.waiting[key]
    },
    // 只在指定的故障用例里拦截远端元素。禁止 autoplay 绕过 play() 的策略拒绝。
    blockPlayback() {
      const audio = document.querySelector('#remote-audio')
      const { play, autoplay } = audio
      const policy = this.playback = { denied: 0, clicked: false, retries: 0 }
      const onClick = event => {
        if (event.isTrusted && policy.denied) policy.clicked = true
      }
      window.addEventListener('click', onClick, true)
      audio.autoplay = false
      audio.play = function () {
        if (!this.srcObject?.getAudioTracks().length) return play.call(this)
        if (!policy.clicked) {
          policy.denied++
          this.pause()
          return Promise.reject(new DOMException('模拟播放策略拒绝', 'NotAllowedError'))
        }
        policy.retries++
        return play.call(this)
      }
      this.restorePlayback = () => {
        window.removeEventListener('click', onClick, true)
        delete audio.play
        audio.autoplay = autoplay
        delete this.playback
        delete this.restorePlayback
      }
    },
  }

  async function gate(key) {
    const fault = rtc.faults[key]
    delete rtc.faults[key]
    if (fault === 'delay') await new Promise(resolve => { rtc.waiting[key] = resolve })
    if (fault === 'offline') throw new TypeError('模拟断网')
    if (fault === 'deny') throw new DOMException('模拟拒绝授权', 'NotAllowedError')
    return fault
  }

  const audio = new AudioContext()
  // 虚拟输入不调用 getUserMedia，需在首次真实点击时唤醒对端的音频分析器。
  function resumePeerAudio(event) {
    if (!event.isTrusted) return
    window.removeEventListener('click', resumePeerAudio, true)
    if (audio.state !== 'running') {
      void audio.resume().catch(() => rtc.errors.push('对端音频上下文唤醒失败'))
    }
  }
  window.addEventListener('click', resumePeerAudio, true)

  function tone(hz, level) {
    const oscillator = audio.createOscillator()
    const gain = audio.createGain()
    const output = audio.createMediaStreamDestination()
    gain.gain.value = level
    oscillator.frequency.value = hz
    oscillator.connect(gain).connect(output)
    oscillator.start()
    return { stream: output.stream, volume: gain.gain }
  }
  // 远端默认持续发声。桌面声源实验可单独关闭下行音调。
  const remote = tone(390, 0.4)
  rtc.remoteVolume = remote.volume
  // 合成一秒循环双声道音轨。右耳晚 808 微秒且振幅减半，按设备估角曲线约为左侧 82°。
  function stereoMic() {
    const rate = audio.sampleRate
    const buffer = audio.createBuffer(2, rate, rate)
    const left = buffer.getChannelData(0), right = buffer.getChannelData(1)
    for (let i = 0; i < rate; i++) {
      left[i] = Math.sin(2 * Math.PI * 260 * i / rate)
      right[i] = 0.5 * Math.sin(2 * Math.PI * 260 * (i / rate - 0.000808))
    }
    const source = audio.createBufferSource()
    source.buffer = buffer
    source.loop = true
    const gain = audio.createGain()
    const output = audio.createMediaStreamDestination()
    gain.gain.value = 0
    source.connect(gain).connect(output)
    source.start()
    const [track] = output.stream.getAudioTracks()
    const settings = track.getSettings()
    // 部分浏览器未为合成流报告声道数，按输出节点的实际配置补齐。
    if (settings.channelCount === undefined) track.getSettings = () => ({ ...settings, channelCount: output.channelCount })
    return {
      stream: output.stream,
      play() {
        // 缓慢越过检测阈值，避免首个采样窗只有几个非零样本。
        const t = audio.currentTime
        gain.gain.setValueAtTime(0, t)
        gain.gain.linearRampToValueAtTime(0.008, t + 0.3)
        gain.gain.linearRampToValueAtTime(0.5, t + 0.4)
      },
      stop() { source.stop() },
    }
  }
  const fakeCapture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
  navigator.mediaDevices.getUserMedia = async constraints => {
    const video = !!constraints.video
    if (video) rtc.cameraRequests++
    if (virtual || (video && document.querySelector('#input-mode')?.value === 'virtual')) {
      rtc.errors.push('虚拟输入请求了物理设备')
      throw new DOMException('禁止物理采集', 'NotAllowedError')
    }
    await gate(video ? 'camera' : 'mic')
    await audio.resume()
    const stereo = openai && document.querySelector('#input-mode')?.value === 'device'
    const stream = video ? await fakeCapture(constraints) : (rtc.mic = stereo ? stereoMic() : tone(260, 0)).stream
    rtc.tracks.push(...stream.getTracks())
    return stream
  }

  // 真实编码和边界注入走相同的发送路径，保留 base64 补位和完整封装长度。
  const sample = captureFrames ? new OffscreenCanvas(90, 160).getContext('2d', { willReadFrequently: true }) : null
  const encode = HTMLCanvasElement.prototype.toDataURL
  HTMLCanvasElement.prototype.toDataURL = function (type, quality) {
    if (captureFrames && type === 'image/jpeg' && this !== document.querySelector('#rover-camera')) {
      // 同步记录编码时的仿真读数，用完整 JPEG 对应实收帧，排除超限重试和预览截图。
      const { sensor } = window.__ROVER_SIM__.getSnapshot()
      // 头部会随试音和眨眼变化，必须在同一绘制周期取预览，不能事后补拍。
      sample.drawImage(document.querySelector('#rover-camera'), 0, 0, 90, 160)
      const preview = btoa(String.fromCharCode(...sample.getImageData(0, 0, 90, 160).data))
      const url = encode.call(this, type, quality)
      rtc.encodes.push({ data: url.split(',')[1], sensor, preview })
      return url
    }
    if (type !== 'image/jpeg' || !rtc.frameBytes) return encode.call(this, type, quality)
    rtc.encodes.push({ bytes: rtc.frameBytes, quality })
    return 'data:image/jpeg;base64,' + btoa('a'.repeat(rtc.frameBytes))
  }

  document.addEventListener('volumechange', ({ target }) => {
    if (target.id === 'remote-audio' && target.muted) rtc.errors.push('远端音轨被静音')
  }, true)
  const send = WebSocket.prototype.send
  WebSocket.prototype.send = function (raw) {
    if (new URL(this.url).pathname === '/ws') {
      const message = JSON.parse(raw)
      if (message.type === 'interrupt') {
        rtc.timeline.push(message.reason)
      }
    }
    return send.call(this, raw)
  }

  // 记录应用一侧的轨道和通道，便于验证发送前的静音状态、通道异常和清理顺序。
  const Peer = RTCPeerConnection
  window.RTCPeerConnection = class extends Peer {
    constructor(config) {
      const requestedIceServers = structuredClone(config?.iceServers)
      super({ ...config, iceServers: [] })
      this.requestedIceServers = requestedIceServers
    }
    createDataChannel(...args) {
      const client = super.createDataChannel(...args)
      if (openai) {
        // 以发送时钟核对节流，避免接收端排队影响间隔。内容仍以对端实收为准。
        const transmit = client.send.bind(client)
        client.send = data => {
          const time = performance.now()
          const event = JSON.parse(data)
          transmit(data)
          if (event.type === 'session.thinking.append' && event.text?.startsWith('[空间方位]')) {
            rtc.voiceSends.push({ time, text: event.text })
          }
        }
      }
      const sender = this.getSenders().find(sender => sender.track?.kind === 'audio')
      rtc.peers.push({ client, pc: this, enabled: sender?.track.enabled })
      return client
    }
    close() {
      rtc.timeline.push('close')
      super.close()
    }
  }

  async function answer(request) {
    const peer = rtc.peers.at(-1)
    const offer = await request.json()
    peer.request = {
      method: request.method, url: request.url, key: request.headers.get('x-goog-api-key'),
      revision: request.headers.get('api-revision'), type: request.headers.get('content-type'),
    }
    rtc.timeline.push('sdp')
    const failure = await gate('sdp')
    if (failure?.code) return Response.json({ error: failure }, { status: failure.code })
    return Response.json({ answer_sdp: await answerSdp(offer.offer_sdp) })
  }

  async function answerSdp(sdp) {
    const peer = rtc.peers.at(-1)
    const server = peer.server = new Peer({ iceServers: [] })
    if (virtual || rtc.measureNextUplink) {
      delete rtc.measureNextUplink
      // 只测应答端从网络解码后的音轨，不能用发送端音量或本地试音代替。
      server.ontrack = ({ track }) => {
        if (track.kind !== 'audio') return
        const stream = new MediaStream([track])
        peer.sink = new Audio()
        peer.sink.muted = true
        peer.sink.srcObject = stream
        void peer.sink.play()
        const analyser = audio.createAnalyser()
        audio.createMediaStreamSource(stream).connect(analyser)
        const samples = new Float32Array(analyser.fftSize)
        rtc.remoteLevel = () => {
          analyser.getFloatTimeDomainData(samples)
          let sum = 0
          for (const sample of samples) sum += sample * sample
          return Math.sqrt(sum / samples.length)
        }
      }
    }
    server.ondatachannel = ({ channel }) => {
      peer.channel = channel
      channel.onmessage = ({ data }) => {
        const event = JSON.parse(data)
        const time = performance.now()
        if (event.event_type === 'input.video.append') {
          const raw = atob(event.data)
          const encoded = captureFrames && rtc.encodes.findLast(e => e.data === event.data)
          rtc.frames.push({
            time, bytes: raw.length, wire: new TextEncoder().encode(data).length,
            mime: event.mime_type, jpeg: raw.startsWith('\xff\xd8') && raw.endsWith('\xff\xd9'),
            ...(captureFrames ? { data: event.data, sensor: encoded?.sensor, preview: encoded?.preview } : {}),
          })
          return
        }
        rtc.received.push(event)
        if (event.event_type === 'interaction.complete') {
          peer.complete = time
          if (!rtc.noAck) {
            channel.send(JSON.stringify({ event_type: 'interaction.completed' }))
            peer.ack = true
          }
        }
      }
      channel.onclose = () => {
        peer.closed = performance.now()
        server.close()
      }
    }
    await server.setRemoteDescription({ type: 'offer', sdp })
    if (openai) {
      const video = server.getTransceivers().find(t => t.receiver.track.kind === 'video')
      video.setCodecPreferences(rtc.h264)
    }
    server.addTrack(remote.stream.getAudioTracks()[0], remote.stream)
    await server.setLocalDescription(await server.createAnswer())
    if (server.iceGatheringState !== 'complete') {
      await new Promise(resolve => {
        server.onicegatheringstatechange = () => {
          if (server.iceGatheringState === 'complete') resolve()
        }
      })
    }
    return server.localDescription.sdp
  }

  // OpenAI 走本地服务的签发和撤销接口，仅由测试上游调用浏览器对端应答。
  if (openai) {
    rtc.h264 = RTCRtpReceiver.getCapabilities('video')?.codecs.filter(c => c.mimeType.toLowerCase() === 'video/h264')
    rtc.answerSdp = answerSdp
    rtc.measureNextUplink = true
    return
  }

  const fetchLocal = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href)
    if (url.origin === location.origin) {
      if (url.pathname === '/api/session') {
        const { callId, model } = await new Request(input, init).json()
        await gate('session')
        const n = rtc.issued.length + 1
        const info = {
          configured: true, mode: 'live', model: model || 'gemini-live-duplex-1',
          interactionId: 'local-' + n, authToken: 'auth_tokens/test-' + n,
          expiresAt: new Date(Date.now() + rtc.ttl).toISOString(),
        }
        rtc.issued.push({ ...info, callId })
        return Response.json(info)
      }
      if (url.pathname === '/api/session/revoke') {
        rtc.revoked.push(await new Request(input, init).json())
        return Response.json({ revoked: true })
      }
      return fetchLocal(input, init)
    }
    if (url.hostname === 'generativelanguage.googleapis.com' && url.pathname.endsWith(':webrtc')) {
      return answer(new Request(input, init))
    }
    rtc.errors.push('意外外部请求')
    throw new Error('禁止访问外部网络')
  }
}
