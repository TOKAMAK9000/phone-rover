import '@fontsource-variable/geist'
import './style.css'
import { DEFAULT_GEMINI_VOICE, isGeminiModel, isRecord } from '../shared/protocol.ts'
import {
  DESK_PRESET_POSE, FLOOR_PRESET_POSE, isFloorHeight, isOnDeskPose, type SimPoseInput,
} from '../shared/sim.ts'
import type { SensorSnapshot } from '../shared/sensor.ts'
import type {
  CallSelection,
  ClientMessage,
  ClientTrace,
  VoiceDirection,
  EmotePreset,
  GeminiVoice,
  HealthInfo,
  LiveProvider,
  ModelInfo,
  ModelList,
  RoverStateSnapshot,
  ServerMessage,
  ToolConfirmation,
  ToolResult,
} from '../shared/protocol.ts'
import { iconSvg } from './icons.ts'
import { VIDEO_HEIGHT, VIDEO_WIDTH } from './camera-jpeg.ts'
import { Live2DStage } from './live2d-stage.ts'
import { RoverSimulator } from './rover-sim.ts'
import { SpatialAudioEngine } from './spatial-audio.ts'
import { noVoice } from './sound-localization.ts'
import { heading, VoiceSensor } from './voice-sensor.ts'
import { installSimApi, serializeClientTrace } from './sim-api.ts'
import { GeminiLiveClient as LiveClient, type LiveSessionState } from './gemini-client.ts'
import { DeviceGuard } from './device-guard.ts'

interface RoverDebugSnapshot {
  readonly live2dReady: boolean
  readonly roverGlbReady: boolean
  readonly mouthOpen: number
  readonly coreMouthOpen: number | null
  readonly firstRemotePlayUserActive: boolean | null
  readonly getInboundAudioStats: () => Promise<{ packetsReceived: number, totalAudioEnergy: number }>
  readonly state: RoverStateSnapshot
  readonly lastToolResult: ToolResult | null
  readonly wsConnected: boolean
  readonly wakeLockActive: boolean
  readonly lanUrls: string[]
  readonly headPosition: Readonly<{ x: number, y: number, z: number }>
  readonly headScreen: Readonly<{ x: number, y: number }>
  readonly roverScreen: Readonly<{ x: number, y: number }>
  readonly placeMode: boolean
  readonly virtualMicLevel: number
  readonly headLevel: number
  readonly inputMode: 'virtual' | 'device'
  readonly mediaKind: string
  readonly videoPlaying: boolean
}

declare global {
  interface Window {
    readonly __ROVER_DEBUG__: RoverDebugSnapshot
  }
}

const INITIAL_STATE: RoverStateSnapshot = {
  epoch: 1,
  emote: 'neutral',
  pose: {
    x_m: 0,
    y_m: 0,
    z_m: 0.05,
    pitch_rad: 0,
    roll_rad: 0,
    fallen: false,
    turn_rad: 0,
    head_deg: 0,
    targetHead_deg: 0,
    leftPwm: 0,
    rightPwm: 0,
    travel_m: 0,
    moving: false,
  },
  stopState: 'ready',
  motionArmed: true,
}

const VOICE_OPTIONS: Array<{ value: GeminiVoice, label: string }> = [
  { value: 'Nika', label: 'Nika' },
  { value: 'Zephyr', label: 'Zephyr' },
  { value: 'Cleo', label: 'Cleo' },
  { value: 'Kore', label: 'Kore' },
  { value: 'Autonoe', label: 'Autonoe' },
]

function isSelectableVoice(value: string | null): value is '' | GeminiVoice {
  return value === '' || VOICE_OPTIONS.some(item => item.value === value)
}

const EMOTE_BUTTONS: Array<{ preset: EmotePreset, label: string }> = [
  { preset: 'happy', label: '开心' },
  { preset: 'curious', label: '好奇' },
  { preset: 'surprised', label: '惊讶' },
  { preset: 'sad', label: '难过' },
  { preset: 'shy', label: '害羞' },
]

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => window.setTimeout(resolve, ms))
}

const root = document.querySelector<HTMLElement>('#app')
if (!root) throw new Error('缺少根节点')

const desktop = window.matchMedia('(min-width: 960px)')
const headPresets = [
  { id: 'front', label: '正前', x: 0, z: 0.62 },
  { id: 'left', label: '桌左', x: 0.96, z: 0.12 },
  { id: 'right', label: '桌右', x: -0.96, z: 0.12 },
  { id: 'far', label: '远距', x: 0, z: 1.4 },
]

root.innerHTML = `
  <header class="top-bar">
    <div class="top-row">
      <h1 id="panel-title">Grace</h1>
      <span id="status-word" data-active="false">连接中</span>
      <button id="btn-arm" class="primary" type="button" hidden disabled>解锁</button>
      <button id="btn-panel-stop" class="emergency" type="button" aria-label="面板急停">
        ${iconSvg('stop')}急停
      </button>
      <button id="btn-fullscreen" aria-label="全屏" class="icon-trigger" type="button" aria-pressed="false">
        ${iconSvg('fullscreen')}
      </button>
      <button id="btn-panel" class="icon-trigger" type="button" aria-label="桌面仿真" aria-expanded="false" aria-controls="side-panel" title="桌面仿真">
        ${iconSvg('panel')}
      </button>
      <button id="btn-panel-close" class="icon-trigger" type="button" aria-label="关闭" title="角色视图">
        ${iconSvg('close')}
      </button>
    </div>
    <div class="feedback">
      <span id="stop-status" role="alert"></span>
      <span id="panel-stop-status" role="alert"></span>
      <span id="stage-error" role="status"></span>
      <span id="media-error" role="status"></span>
      <span id="microphone-error" role="alert"></span>
      <span id="playback-error" role="alert"></span>
    </div>
  </header>

  <section class="stage-pane" aria-label="角色舞台">
    <div id="live2d-host"></div>
    <div id="edge-intent" aria-hidden="true"></div>
  </section>

  <div class="dock-wrap">
    <div class="dock" role="toolbar" aria-label="主控条">
      <button id="btn-mute" class="secondary" type="button" aria-pressed="false" aria-label="静音">
        ${iconSvg('mic')}<span class="btn-label">静音</span>
      </button>
      <button id="btn-session" class="primary" type="button">
        ${iconSvg('play')}<span class="btn-label">开始</span>
      </button>
      <button id="btn-stop" class="emergency" type="button">
        ${iconSvg('stop')}<span class="btn-label">急停</span>
      </button>
      <button id="btn-camera" class="secondary" type="button" aria-pressed="false" aria-label="画面">
        ${iconSvg('cameraOff')}<span class="btn-label">画面</span>
      </button>
    </div>
  </div>
  <div id="drawer-scrim" hidden></div>

  <aside id="side-panel" aria-label="桌面仿真" inert>
    <div class="button-grid call-pickers">
      <div class="picker">
        <select id="provider-select" aria-label="通话服务">
          <option value="gemini-live-1">Gemini Live 1</option>
          <option value="gemini-live-duplex-1">Gemini Duplex 1</option>
          <option value="openai">OpenAI 待检测</option>
        </select>
        ${iconSvg('chevronDown')}
      </div>
      <div class="picker">
        <select id="input-mode" aria-label="通话输入">
          <option value="virtual">虚拟音视频</option>
          <option value="device">设备音视频</option>
        </select>
        ${iconSvg('chevronDown')}
      </div>
      <div class="picker">
        <select id="voice-select" aria-label="音色">
          ${VOICE_OPTIONS.map(item => `<option value="${item.value}">${item.label}</option>`).join('')}
          <option value="">服务端默认</option>
        </select>
        ${iconSvg('chevronDown')}
      </div>
    </div>
    <section class="sim-block" aria-label="三维电脑桌">
      <div id="sim-host"></div>
      <div class="viewfinder">
        <canvas id="rover-camera" width="${VIDEO_WIDTH}" height="${VIDEO_HEIGHT}" aria-label="Grace 虚拟前摄"></canvas>
        <div class="preview-line">
          <span id="preview-label">Grace 视角</span>
          <div id="mic-level" role="meter" aria-label="虚拟收音" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div></div></div>
        </div>
      </div>
      <div class="sim-actions">
        <div id="sim-telemetry">估算 0° · 0 cm</div>
        <button id="btn-reset-sim" type="button">${iconSvg('reset')}<span>模拟复位</span></button>
      </div>
      <div class="rover-place-controls" role="group" aria-label="小车位置">
        <button type="button" data-place="desk" aria-pressed="true">桌面</button>
        <button type="button" data-place="floor" aria-pressed="false">地上</button>
        <button id="btn-place-mode" type="button" aria-pressed="false">${iconSvg('pin')}<span>放置</span></button>
      </div>
      <div class="head-controls" role="group" aria-label="头部位置">
        <div class="presets">
          ${headPresets.map(p => `<button data-head="${p.id}" type="button" aria-pressed="false">${p.label}</button>`).join('')}
        </div>
        <label for="head-height">高度
          <input id="head-height" type="range" min="0.18" max="0.72" step="0.01" value="0.34" />
          <output id="head-value" for="head-height">0.34 m</output>
        </label>
      </div>
    </section>

    <div class="panel-scroll">
      <div class="controls-stack">
        <div class="control-group">
          <div class="picker">
            <select id="model-select" aria-label="角色" disabled></select>
            ${iconSvg('chevronDown')}
          </div>
          <div class="button-grid" id="emote-grid" role="group" aria-label="表情">
            ${EMOTE_BUTTONS.map(item => `<button type="button" data-emote="${item.preset}">${item.label}</button>`).join('')}
          </div>
        </div>

        <div class="control-group" role="group" aria-label="显示器与空间音频">
          <div class="button-grid">
            <button id="btn-file" type="button">本地视频</button>
            <input id="media-file" type="file" accept="video/*" hidden />
            <button id="btn-playback" type="button" aria-pressed="false" disabled>播放</button>
          </div>
          <div class="sources">
            <button id="btn-head-mic" type="button" aria-pressed="false">头部麦克风</button>
            <button id="btn-head-test" type="button" aria-pressed="false">头部试音</button>
            <button id="btn-monitor" type="button" aria-pressed="false">空间监听</button>
          </div>
        </div>

        <div class="control-group" role="group" aria-label="动作">
          <div class="button-grid" id="motion-grid">
            <button type="button" data-look="left">左看</button>
            <button type="button" data-look="center">回正</button>
            <button type="button" data-look="right">右看</button>
            <button type="button" data-move="forward">前进</button>
            <button type="button" data-move="backward">后退</button>
            <button type="button" data-move="left">左转</button>
            <button type="button" data-move="right">右转</button>
          </div>
          <div class="button-grid">
            <button id="btn-speak" type="button">${iconSvg('volume')}试音</button>
            <button id="btn-drill" type="button" disabled>${iconSvg('bolt')}接替演练</button>
          </div>
          <p id="drill-status" aria-live="polite"></p>
        </div>

        <div id="lan-group" role="group" aria-label="手机接入" hidden>
          <div id="lan-list"></div>
        </div>
      </div>
    </div>
  </aside>

  <audio id="remote-audio" hidden autoplay playsinline></audio>
`

const live2dHost = document.querySelector<HTMLElement>('#live2d-host')!
const simHost = document.querySelector<HTMLElement>('#sim-host')!
const statusWord = document.querySelector<HTMLElement>('#status-word')!
const stopStatus = document.querySelector<HTMLElement>('#stop-status')!
const panelStopStatus = document.querySelector<HTMLElement>('#panel-stop-status')!
const stageError = document.querySelector<HTMLElement>('#stage-error')!
const panel = document.querySelector<HTMLElement>('#side-panel')!
const previewLabel = document.querySelector<HTMLElement>('#preview-label')!
const btnPanelStop = document.querySelector<HTMLButtonElement>('#btn-panel-stop')!
const moveButtons = document.querySelectorAll<HTMLButtonElement>('[data-move]')
const lookButtons = document.querySelectorAll<HTMLButtonElement>('[data-look]')
const btnPanel = document.querySelector<HTMLButtonElement>('#btn-panel')!
const btnFullscreen = document.querySelector<HTMLButtonElement>('#btn-fullscreen')!
const btnPanelClose = document.querySelector<HTMLButtonElement>('#btn-panel-close')!
const drawerScrim = document.querySelector<HTMLElement>('#drawer-scrim')!
const edgeIntent = document.querySelector<HTMLElement>('#edge-intent')!
const btnSession = document.querySelector<HTMLButtonElement>('#btn-session')!
const btnMute = document.querySelector<HTMLButtonElement>('#btn-mute')!
const btnCamera = document.querySelector<HTMLButtonElement>('#btn-camera')!
const btnStop = document.querySelector<HTMLButtonElement>('#btn-stop')!
const btnResetSim = document.querySelector<HTMLButtonElement>('#btn-reset-sim')!
const placeDeskBtn = document.querySelector<HTMLButtonElement>('[data-place="desk"]')!
const placeFloorBtn = document.querySelector<HTMLButtonElement>('[data-place="floor"]')!
const btnPlaceMode = document.querySelector<HTMLButtonElement>('#btn-place-mode')!
const simTelemetry = document.querySelector<HTMLElement>('#sim-telemetry')!
const modelSelect = document.querySelector<HTMLSelectElement>('#model-select')!
const btnSpeak = document.querySelector<HTMLButtonElement>('#btn-speak')!
const btnDrill = document.querySelector<HTMLButtonElement>('#btn-drill')!
const drillStatus = document.querySelector<HTMLElement>('#drill-status')!
const lanGroup = document.querySelector<HTMLElement>('#lan-group')!
const lanList = document.querySelector<HTMLElement>('#lan-list')!
const remoteAudio = document.querySelector<HTMLAudioElement>('#remote-audio')!
const preview = document.querySelector<HTMLCanvasElement>('#rover-camera')!
const providerSelect = document.querySelector<HTMLSelectElement>('#provider-select')!
const inputSelect = document.querySelector<HTMLSelectElement>('#input-mode')!
const voiceSelect = document.querySelector<HTMLSelectElement>('#voice-select')!
const headHeight = document.querySelector<HTMLInputElement>('#head-height')!
const headValue = document.querySelector<HTMLOutputElement>('#head-value')!
const headButtons = document.querySelectorAll<HTMLButtonElement>('[data-head]')
const micLevel = document.querySelector<HTMLElement>('#mic-level')!
const levelBar = micLevel.firstElementChild as HTMLElement
const btnHeadTest = document.querySelector<HTMLButtonElement>('#btn-head-test')!
const btnMonitor = document.querySelector<HTMLButtonElement>('#btn-monitor')!
const btnHeadMic = document.querySelector<HTMLButtonElement>('#btn-head-mic')!
const btnPlayback = document.querySelector<HTMLButtonElement>('#btn-playback')!
const btnFile = document.querySelector<HTMLButtonElement>('#btn-file')!
const mediaFile = document.querySelector<HTMLInputElement>('#media-file')!
const mediaError = document.querySelector<HTMLElement>('#media-error')!
const microphoneError = document.querySelector<HTMLElement>('#microphone-error')!
const playbackError = document.querySelector<HTMLElement>('#playback-error')!

const live2d = new Live2DStage(live2dHost)
const audio = new SpatialAudioEngine(change => {
  if (change === 'microphone-ended') {
    headMicDisconnected = inputMode === 'virtual' && (startingSession || isCalling(liveClient.currentState))
  }
  syncSources()
})
const roverSim = new RoverSimulator(simHost, preview, audio)
let inputMode: 'virtual' | 'device' = desktop.matches ? 'virtual' : 'device'
inputSelect.value = inputMode
// 默认固定 Live 1，有意避开 Duplex 动作调用缺失问题（https://github.com/googleapis/python-genai/issues/3577），手选偏好优先。
let callSelection: CallSelection = 'gemini-live-1'
try {
  const saved = localStorage.getItem('rover.liveProvider')
  if (saved === 'openai' || isGeminiModel(saved)) callSelection = saved
} catch {
  // 浏览器禁止持久化时仍可切换通话服务。
}
providerSelect.value = callSelection

let voiceSelection: '' | GeminiVoice = DEFAULT_GEMINI_VOICE
try {
  const savedVoice = localStorage.getItem('rover.geminiVoice')
  if (isSelectableVoice(savedVoice)) voiceSelection = savedVoice
} catch {
  // 浏览器禁止持久化时仍可切换音色。
}
voiceSelect.value = voiceSelection

function selectedProvider(): LiveProvider {
  return callSelection === 'openai' ? 'openai' : 'gemini'
}

let roverState: RoverStateSnapshot = structuredClone(INITIAL_STATE)
const voiceSensor = new VoiceSensor()
const getSensor = () => voiceSensor.read(roverState.pose)
const simApi = installSimApi({
  sim: roverSim,
  audio,
  getState: () => structuredClone(roverState),
  getInputMode: () => inputMode,
  getVoiceDirection,
  getSensor,
})
let lastToolResult: ToolResult | null = null
let ws: WebSocket | null = null
let wsConnected = false
let reqSeq = 0
let models: ModelInfo[] = []
let lanUrls: string[] = []
let panelOpen = false
let drillRunning = false
let health: HealthInfo | null = null
let speechTimer: number | undefined
let sessionGeneration = 0
let startingSession = false
let endingSession = false
let cameraPending = false
let cameraGeneration = 0
let cameraError = ''
let sessionError = false
const sessionWarningText = {
  tools_unavailable: '动作工具不可用',
  close_unconfirmed: '会话关闭未确认',
}
let sessionWarning: keyof typeof sessionWarningText | null = null
let disconnectError = ''
let micSilentWarning = ''
let modelError = ''
let simError = ''
let controlError = ''
let edgeHoverTimer: number | null = null
let sourceGeneration = 0
let micPending = false
let headMicDisconnected = false
let mediaPending = false
let meterFrame = 0
let placeAbort: AbortController | null = null

const pendingTools = new Map<string, {
  callId: string
  name: string
  sourceVersion: number
  resolve: (result: ToolResult) => void
}>()

// 回执可能在 OpenAI 的委派中等待其他动作。按对象绑定，重用停车 ID 也不会串单。
const confirmations = new WeakMap<ToolResult, ToolConfirmation & { sourceVersion: number }>()

function syncFullscreenButton(active: boolean): void {
  btnFullscreen.setAttribute('aria-label', active ? '退出全屏' : '全屏')
  btnFullscreen.setAttribute('aria-pressed', active ? 'true' : 'false')
  btnFullscreen.title = active ? '退出全屏' : '全屏'
  btnFullscreen.innerHTML = iconSvg(active ? 'fullscreenExit' : 'fullscreen')
}

const deviceGuard = new DeviceGuard({
  onFullscreenChange: active => {
    syncFullscreenButton(active)
    window.setTimeout(() => {
      live2d.resize()
      roverSim.resize()
    }, 120)
  },
})

if (!deviceGuard.fullscreenSupported) {
  btnFullscreen.hidden = true
}

// 暴露只读诊断快照供自动化验收断言
Object.defineProperty(window, '__ROVER_DEBUG__', {
  configurable: false,
  enumerable: true,
  get(): RoverDebugSnapshot {
    const snapshot: RoverDebugSnapshot = {
      live2dReady: live2d.isReady,
      roverGlbReady: roverSim.isReady,
      mouthOpen: live2d.mouthOpen,
      coreMouthOpen: live2d.coreMouthOpen,
      firstRemotePlayUserActive: liveClient.firstRemotePlayUserActive,
      getInboundAudioStats: () => liveClient.getInboundAudioStats(),
      state: structuredClone(roverState),
      lastToolResult: lastToolResult ? structuredClone(lastToolResult) : null,
      wsConnected,
      wakeLockActive: deviceGuard.isWakeLockActive,
      lanUrls: [...lanUrls],
      headPosition: Object.freeze({ ...roverSim.headPosition }),
      headScreen: Object.freeze({ ...roverSim.headScreen }),
      roverScreen: Object.freeze({ ...roverSim.roverScreen }),
      placeMode: roverSim.placeMode,
      virtualMicLevel: audio.virtualMicLevel,
      headLevel: audio.headLevel,
      inputMode,
      mediaKind: roverSim.mediaKind,
      videoPlaying: roverSim.videoPlaying,
    }
    // 诊断方法留在页面内，整份数值快照仍可通过 structuredClone 复制。
    Object.defineProperty(snapshot, 'getInboundAudioStats', { enumerable: false })
    return Object.freeze(snapshot)
  },
})

async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 非安全上下文或受限时回退到临时文本框复制
    }
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  textarea.remove()
  return ok
}

function renderLanUrls(urls: string[]): void {
  const cleaned = urls.filter(Boolean)
  // 优先展示真实局域网地址，存在时隐藏 Windows 169.254.x.x 自动链路地址。
  const nonLinkLocal = cleaned.filter(u => !/^https?:\/\/169\.254\./.test(u))
  lanUrls = nonLinkLocal.length > 0 ? nonLinkLocal : cleaned
  if (lanUrls.length === 0) {
    lanGroup.hidden = true
    lanList.innerHTML = ''
    return
  }

  lanGroup.hidden = false
  lanList.innerHTML = ''
  for (const url of lanUrls) {
    const row = document.createElement('div')
    row.className = 'lan-row'

    const text = document.createElement('span')
    text.className = 'lan-url'
    text.textContent = url
    text.title = url

    const btn = document.createElement('button')
    btn.className = 'lan-copy-btn'
    btn.type = 'button'
    btn.innerHTML = `${iconSvg('copy')}<span>复制</span>`
    btn.addEventListener('click', async () => {
      const ok = await copyText(url)
      if (!ok) return
      btn.dataset.copied = 'true'
      btn.innerHTML = `${iconSvg('check')}<span>已复制</span>`
      window.setTimeout(() => {
        delete btn.dataset.copied
        btn.innerHTML = `${iconSvg('copy')}<span>复制</span>`
      }, 1500)
    })

    row.append(text, btn)
    lanList.appendChild(row)
  }
}

function setPanelOpen(open: boolean): void {
  const wasInside = panel.contains(document.activeElement) || btnPanelClose === document.activeElement
  panelOpen = open
  panel.inert = !open
  root!.dataset.panelOpen = String(open)
  btnPanel.setAttribute('aria-expanded', String(open))
  if (open && desktop.matches) btnPanelStop.before(btnStop)
  else btnCamera.before(btnStop)
  if (!open && wasInside) btnPanel.focus({ preventScroll: true })
  syncSimulation()
  live2d.resize()
  renderControls()
}

function syncSimulation(): void {
  const active = panelOpen
  roverSim.setActive(active)
  cancelAnimationFrame(meterFrame)
  if (active) {
    roverSim.resize()
    updatePreview()
  }
}

function pressed(button: HTMLButtonElement, on: boolean): void {
  if (button.getAttribute('aria-pressed') !== String(on)) button.setAttribute('aria-pressed', String(on))
}

function updatePreview(): void {
  const { x, y, z } = roverSim.headPosition
  const height = y.toFixed(2)
  if (headHeight.valueAsNumber !== Number(height)) headHeight.value = height
  if (headValue.value !== height + ' m') headValue.value = height + ' m'
  headButtons.forEach((button, index) => {
    const preset = headPresets[index]
    pressed(button, Math.hypot(preset.x - x, preset.z - z) < 0.01)
  })
  const value = Math.min(100, Math.round(audio.virtualMicLevel * 500))
  if (micLevel.getAttribute('aria-valuenow') !== String(value)) {
    micLevel.setAttribute('aria-valuenow', String(value))
    levelBar.style.transform = `scaleX(${value / 100})`
  }
  syncSources()
  meterFrame = requestAnimationFrame(updatePreview)
}

function syncMicrophoneWarning(): void {
  const lost = headMicDisconnected && !audio.testVoiceOn
  const warning = lost ? '麦克风已断开，请重新开启头部麦克风' : ''
  if (microphoneError.textContent !== warning) microphoneError.textContent = warning
}

function syncSources(): void {
  pressed(btnHeadMic, audio.microphoneOn)
  if (audio.microphoneOn) headMicDisconnected = false
  syncMicrophoneWarning()
  pressed(btnMonitor, audio.monitoring)
  pressed(btnHeadTest, audio.testVoiceOn)
  pressed(btnPlayback, roverSim.videoPlaying)
  const label = roverSim.videoPlaying ? '暂停' : '播放'
  if (btnPlayback.textContent !== label) btnPlayback.textContent = label
  const disabled = endingSession || mediaPending || roverSim.mediaKind !== 'file'
  if (btnPlayback.disabled !== disabled) btnPlayback.disabled = disabled
}

function setMicSilent(silent: boolean): void {
  const previous = micSilentWarning
  micSilentWarning = silent ? '未检测到麦克风声音，请检查系统输入设备' : ''
  if (!mediaError.textContent || mediaError.textContent === previous) {
    mediaError.textContent = micSilentWarning
  }
}

function releaseSources(): void {
  sourceGeneration++
  setMicSilent(false)
  headMicDisconnected = false
  micPending = false
  mediaPending = false
  audio.stopInputs()
  resetVoiceReports()
  // 通话和控制连接的生命周期不同，显式通知控制端本次音源已断开。
  if (online()) sendWs({ type: 'voice_direction', ...noVoice(false) })
  roverSim.stopMedia()
  syncSources()
}

function isCalling(state: LiveSessionState): boolean {
  return state === 'live' || state === 'connecting' || state === 'reconnecting'
}

function updateTopStatus(state: LiveSessionState): void {
  if (state !== 'live') {
    playbackError.textContent = ''
    cameraGeneration++
    cameraPending = false
    cameraError = ''
  }
  const active = startingSession || isCalling(state)
  if (!active && headMicDisconnected) {
    headMicDisconnected = false
    syncSources()
  }
  root!.dataset.callActive = String(active)
  btnSession.innerHTML = `${iconSvg(active ? 'square' : 'play')}<span class="btn-label">${active ? '结束' : '开始'}</span>`
  syncCameraButton(liveClient.isCameraOn && state === 'live')
  syncMuteButton(liveClient.isMuted)
  renderControls()
}

function syncMuteButton(muted: boolean): void {
  btnMute.setAttribute('aria-pressed', muted ? 'true' : 'false')
  btnMute.innerHTML = `${iconSvg(muted ? 'micOff' : 'mic')}<span class="btn-label">静音</span>`
}

function syncCameraButton(enabled: boolean): void {
  btnCamera.setAttribute('aria-pressed', enabled ? 'true' : 'false')
  btnCamera.innerHTML = `${iconSvg(enabled ? 'camera' : 'cameraOff')}<span class="btn-label">画面</span>`
}

function online(): boolean {
  return wsConnected && ws?.readyState === WebSocket.OPEN
}

function canUseProvider(provider: LiveProvider): boolean {
  return provider === 'gemini' || (health?.openaiConfigured === true && health.geminiDryRun !== true)
}

function canStartSession(): boolean {
  return online() && canUseProvider(selectedProvider()) && !micPending && !endingSession
}

function stopLabel(): string {
  if (roverState.stopState === 'stop_failed') return '停车未确认，请断电或重试'
  if (roverState.stopState === 'stopping') return '停车中'
  if (!wsConnected) return health ? '停车未确认，请断电或重试' : ''
  return ''
}

function renderControls(): void {
  const liveProvider = selectedProvider()
  const state = liveClient.currentState
  const real = health?.roverMode === 'http'
  const mock = health?.roverMode === 'mock'
  const labels = { idle: '待机', connecting: '连接中', live: '在线', reconnecting: '重连中', mock: '演练' }
  let label = labels[state]
  if (endingSession) label = '结束中'
  else if (startingSession && !isCalling(state)) label = '连接中'
  else if (sessionWarning === 'close_unconfirmed') label = '关闭未确认'
  else if (liveProvider === 'openai' && !isCalling(state) && !canUseProvider(liveProvider)) {
    label = health?.geminiDryRun ? '不可用' : '未配置'
  } else if (sessionError) label = '通话失败'
  else if (liveProvider === 'openai' && state === 'mock') label = '待机'
  else if (liveProvider === 'gemini' && !isCalling(state) && !health?.geminiConfigured) label = mock ? '演练' : '未配置通话'
  else if (real && state === 'mock') label = '未配置通话'
  if (liveProvider === 'openai' && sessionWarning !== 'close_unconfirmed') label = `OpenAI ${label}`
  if (!wsConnected) label = '控制未连接'
  if (liveProvider === 'gemini' && health?.geminiDryRun === true && label !== '演练') label += ' · 演练'
  const mode = inputMode === 'virtual' ? '虚拟输入' : '设备输入'
  const status = real ? `实车连接 · ${label}${panelOpen ? '' : ' · ' + mode}` : label
  if (statusWord.textContent !== status) statusWord.textContent = status
  statusWord.dataset.active = String(state === 'live' && !endingSession && wsConnected && sessionWarning !== 'close_unconfirmed')
  const stop = stopLabel()
  if (stopStatus.textContent !== stop) {
    stopStatus.textContent = stop
    panelStopStatus.textContent = stop
  }
  const fallen = mock && roverState.pose.fallen
  const actionError = fallen && controlError === '已跌落' ? '' : controlError
  const stageMessage = modelError || simError || actionError || (fallen && !panelOpen ? '已跌落' : '')
  const warning = sessionWarning ? sessionWarningText[sessionWarning] : ''
  const error = [warning, disconnectError, stageMessage, cameraError].filter(Boolean).join(' · ')
  if (stageError.textContent !== error) stageError.textContent = error

  btnSession.disabled = endingSession || (!startingSession && !isCalling(state) && !canStartSession())
  inputSelect.disabled = startingSession || endingSession || isCalling(state)
  providerSelect.disabled = inputSelect.disabled
  voiceSelect.disabled = inputSelect.disabled || liveProvider === 'openai'
  btnHeadMic.disabled = startingSession || endingSession || micPending || inputMode === 'device'
  btnMonitor.disabled = startingSession || endingSession || micPending
  btnHeadTest.disabled = startingSession || endingSession
  btnFile.disabled = endingSession || mediaPending
  btnCamera.disabled = state !== 'live' || cameraPending
  btnDrill.disabled = !mock || !online() || drillRunning || roverState.pose.moving || fallen
  btnResetSim.disabled = !real && !online()
  btnSpeak.disabled = drillRunning
  syncPlaceButtons()
  for (const el of moveButtons) el.disabled = !online() || fallen
  for (const el of lookButtons) el.disabled = !online()
  for (const el of document.querySelectorAll<HTMLButtonElement>('[data-emote]')) el.disabled = !online()
}

function syncPlaceButtons(): void {
  const canPlace = health?.roverMode === 'mock' && online()
  const fallen = roverState.pose.fallen
  pressed(placeDeskBtn, !fallen && isOnDeskPose(roverState.pose))
  pressed(placeFloorBtn, !fallen && isFloorHeight(roverState.pose.y_m))
  pressed(btnPlaceMode, roverSim.placeMode)
  placeDeskBtn.disabled = !canPlace
  placeFloorBtn.disabled = !canPlace
  btnPlaceMode.disabled = !canPlace
}

async function placeRover(input: SimPoseInput): Promise<void> {
  if (health?.roverMode !== 'mock' || !online()) {
    roverSim.forcePose(roverState.pose)
    syncPlaceButtons()
    return
  }
  placeAbort?.abort()
  const controller = new AbortController()
  placeAbort = controller
  try {
    const res = await fetch('/api/sim/pose', {
      method: 'POST',
      mode: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: controller.signal,
    })
    if (!res.ok) {
      // 后端拒绝时立即将 3D 姿态、预览和空间音频回滚到上次确认状态，杜绝前后端分歧。
      roverSim.forcePose(roverState.pose)
      syncPlaceButtons()
      return
    }
    const next = await res.json() as RoverStateSnapshot
    if (next.epoch > roverState.epoch) applyServerState(next, true)
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return
    roverSim.forcePose(roverState.pose)
    syncPlaceButtons()
  } finally {
    if (placeAbort === controller) placeAbort = null
  }
}

function applyHealth(info: HealthInfo): void {
  health = info
  providerSelect.options[0].textContent = info.geminiDryRun ? 'Gemini Live 1 演练' : 'Gemini Live 1'
  providerSelect.options[1].textContent = info.geminiDryRun ? 'Gemini Duplex 1 演练' : 'Gemini Duplex 1'
  providerSelect.options[2].textContent = info.geminiDryRun ? 'OpenAI 不可用'
    : info.openaiConfigured ? 'OpenAI' : 'OpenAI 未配置'
  const real = info.roverMode === 'http'
  const title = real ? '实车连接' : '模拟车'
  previewLabel.textContent = real ? '模拟画面' : 'Grace 视角'
  btnPanel.title = title
  btnPanel.setAttribute('aria-label', title)
  btnResetSim.querySelector('span')!.textContent = real ? '重置视角' : '模拟复位'
  root!.dataset.roverMode = info.roverMode
  roverSim.setPlacementHandler(
    info.roverMode === 'mock',
    pose => { void placeRover(pose) },
    active => {
      root!.dataset.placeMode = String(active)
      syncPlaceButtons()
    },
  )
  if (real) drillStatus.textContent = ''
  renderLanUrls(info.lanUrls)
}

function applyServerState(next: RoverStateSnapshot, poseReset = false): void {
  const justFell = !roverState.pose.fallen && next.pose.fallen
  if (next.epoch !== roverState.epoch) lastReport = undefined
  roverState = next
  if (!next.pose.fallen && controlError === '已跌落') controlError = ''
  renderControls()
  live2d.setEmote(next.emote)
  live2d.setHeadAngle(next.pose.head_deg)
  roverSim.updatePose(next.pose, poseReset)

  const deg = Math.round(next.pose.head_deg)
  const distCm = Math.round(next.pose.travel_m * 100)
  const fallen = health?.roverMode === 'mock' && next.pose.fallen
  root!.dataset.fallen = String(fallen)
  if (fallen && justFell && !desktop.matches) panel.scrollTop = 0
  simTelemetry.textContent = fallen ? '已跌落' : `${health?.roverMode === 'http' ? '模拟估算' : '估算'} ${deg}° · ${distCm} cm`
  for (const el of document.querySelectorAll<HTMLButtonElement>('[data-emote]')) {
    el.dataset.active = String(el.dataset.emote === next.emote)
  }
}

function sendWs(message: ClientMessage): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false
  try {
    ws.send(JSON.stringify(message))
    return true
  } catch {
    ws.close()
    return false
  }
}

function toolError(callId: string, name: string, error: string): ToolResult {
  lastToolResult = { callId, name, isError: true, result: { error } }
  return lastToolResult
}

function getVoiceDirection(): VoiceDirection {
  if (liveClient.isMuted) return noVoice(false)
  return inputMode === 'virtual' ? audio.voiceDirection : liveClient.deviceVoiceDirection ?? noVoice(false)
}

let lastReport: VoiceDirection | undefined
let sampleDirectionAfter = 0
function resetVoiceReports(): void {
  lastReport = undefined
  voiceSensor.reset()
  // 留出两个采样周期，让分析器的旧波形退出采样窗口。
  sampleDirectionAfter = performance.now() + 80
}

function syncVoice(urgent: boolean) {
  if (!online() || endingSession || liveClient.isMuted) return
  const voice = voiceSensor.report(lastReport, urgent)
  if (voice && sendWs({ type: 'voice_direction', ...voice, epoch: roverState.epoch })) lastReport = voice
}

function reportVoice(force = false) {
  if (!online() || endingSession || liveClient.isMuted || performance.now() < sampleDirectionAfter) return
  const voice = getVoiceDirection()
  const changed = voiceSensor.observe(voice, roverState.pose, liveClient.currentState === 'live')
  liveClient.observeVoice(voice)
  // 先向控制端排入新测量，再通知模型。动作期间每个新样本都立即同步。
  syncVoice(force || changed || pendingTools.size > 0)
  if (changed) liveClient.notifyVoiceChanged()
}

function finalizeTool(reply: ToolResult): Record<string, unknown> {
  const { result } = reply
  const confirmation = confirmations.get(reply)
  const previous = result.voice as SensorSnapshot['voice'] | undefined
  if (reply.isError || typeof result.head_deg !== 'number' || !previous) return result
  // 停车允许跨连接及旧版本执行，但这种回执不能使用任何一端的声源。
  const active = confirmation?.voiceCurrent === true && confirmation.epoch === roverState.epoch &&
    online() && !endingSession && !liveClient.isMuted && liveClient.currentState === 'live'
  // 设备分析器可能在最后一次轮询之后又锁存了新帧。这里只读取缓存，不执行采样。
  if (active) reportVoice(true)
  const pose = { head_deg: result.head_deg, turn_rad: confirmation?.turn_rad ?? 0 }
  const voice = voiceSensor.receipt(previous, pose, active && confirmation.sourceVersion === voiceSensor.sourceVersion)
  if (voice !== previous) {
    result.voice = voice
    if (confirmation?.receiptId && online() && (!voice.detected || voice.timestamp_ms > previous.timestamp_ms)) {
      sendWs({ type: 'tool_voice', receiptId: confirmation.receiptId, voice })
    }
  }
  return result
}

function reportTrace(event: ClientTrace) {
  if (ws?.readyState !== WebSocket.OPEN) return
  try {
    const json = serializeClientTrace(event)
    if (json) ws.send(json)
  } catch {
    // 单条观测失败不关闭控制连接。
  }
}

async function executeToolViaWs(
  callId: string,
  name: string,
  args: Record<string, unknown>,
  epoch: number,
): Promise<ToolResult> {
  if (name !== 'stop') {
    // 首个动作可能重新取得麦克风归属。即使停声后没有新帧，也要在这条连接上重报缓存。
    // 不能在收到 voice_detached 时就重报，否则两个空闲页面会互相抢占。
    lastReport = undefined
    reportVoice(true)
  }
  const reqId = `req_${++reqSeq}`
  if (name === 'stop') epoch = roverState.epoch
  const payload: ClientMessage = { type: 'tool_call', reqId, callId, name, args, epoch,
    ...(name === 'stop' && online() && !liveClient.isMuted && { voice: voiceSensor.cached() }) }
  if (!sendWs(payload)) {
    if (name !== 'stop') return toolError(callId, name, 'control_lost')
    try {
      const response = await fetch('/api/tool', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ callId, name: 'stop', args: {} }), keepalive: true,
      })
      if (response.ok) {
        lastToolResult = await response.json() as ToolResult
        return lastToolResult
      }
    } catch {
      // 断开期间不能确认停车，保留故障提示。
    }
    return toolError(callId, name, 'stop_failed')
  }

  return new Promise<ToolResult>(resolve => {
    pendingTools.set(reqId, { callId, name, sourceVersion: voiceSensor.sourceVersion, resolve })
  })
}

function triggerInterrupt(reason: string) {
  const message: ClientMessage = { type: 'interrupt', reason }
  if (!sendWs(message)) {
    void fetch('/api/interrupt', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(message), keepalive: true,
    }).catch(error => console.error('停车失败', error))
  }
}

function endSession(reason: 'user_hangup' | 'control_lost' = 'user_hangup'): void {
  sessionGeneration++
  startingSession = false
  releaseSources()
  if (endingSession) return
  endingSession = true
  renderControls()
  void liveClient.stop(reason).catch(() => { sessionError = true }).finally(() => {
    endingSession = false
    updateTopStatus(liveClient.currentState)
  })
}

function disconnectReason(reason: string): string {
  if (reason === 'control_lost') return '控制连接中断'
  if (reason === 'protocol_error') return '通话协议错误'
  if (reason.startsWith('server_terminal:')) return '远端结束会话'
  if (reason.startsWith('ice_failed:') || reason === 'connect_failed:network') return '网络连接中断'
  if (reason === 'datachannel_closed') return '数据通道已关闭'
  if (reason === 'token_expired') return '临时凭证到期'
  if (reason === 'mic_ended') return '麦克风输入已结束'
  if (reason === 'send_failed') return '消息发送失败'
  if (reason === 'connect_failed:timeout') return '连接超时'
  if (reason.startsWith('connect_failed:')) return '重新连接失败'
  return '连接意外中断'
}

const liveClient: LiveClient = new LiveClient(remoteAudio, {
  onTrace: event => {
    if (event.type === 'voice_push') {
      voiceSensor.sent(event.sensor.voice.angle_deg)
      syncVoice(true)
    }
    reportTrace(event)
  },
  getHeading: reply => {
    const confirmation = reply && confirmations.get(reply)
    return confirmation && typeof reply.result.head_deg === 'number'
      ? heading({ turn_rad: confirmation.turn_rad, head_deg: reply.result.head_deg })
      : heading(roverState.pose)
  },
  onDeviceVoiceLost: () => {
    voiceSensor.observe(noVoice(false), roverState.pose, false)
    syncVoice(true)
  },
  getSensor,
  onVideoFrame: (bytes, sensor) => {
    // 定时画面和 OpenAI 节流后的推送可能取到比触发通知时更新的测量。
    syncVoice(true)
    simApi.onVideoFrame(bytes, sensor)
  },
  onCameraChanged: syncCameraButton,
  getEpoch: () => roverState.epoch,
  getMouthOpen: () => live2d.mouthOpen,
  executeTool: executeToolViaWs,
  finalizeTool,
  onCameraEnded: () => {
    cameraGeneration++
    cameraPending = false
    if (liveClient.currentState === 'live') cameraError = '画面不可用'
    syncCameraButton(false)
    renderControls()
  },
  onModelSpeechStart: () => {
    live2d.resumeRemoteSpeech()
  },
  onPlaybackBlocked: blocked => {
    playbackError.textContent = blocked ? '远端音频播放受阻，请点击页面重试' : ''
  },
  onUnexpectedDisconnect: reason => {
    releaseSources()
    disconnectError = '通话已断开，' + disconnectReason(reason)
    setMicSilent(false)
    renderControls()
  },
  onWarning: reason => {
    if (sessionWarning === 'close_unconfirmed') return
    sessionWarning = reason
    renderControls()
  },
  onMicSilent: setMicSilent,
  onRemoteStream: (stream, audioEl) => live2d.attachRemoteStream(stream, audioEl),
  onStateChange: state => {
    updateTopStatus(state)
    if (state === 'reconnecting') {
      audio.resetDirection()
      resetVoiceReports()
    }
    if (state === 'live') reportVoice(true)
  },
})

window.setInterval(() => {
  if (endingSession || performance.now() < sampleDirectionAfter) return
  if (liveClient.isMuted) return
  if (inputMode === 'virtual') audio.sampleDirection(heading(roverState.pose))
  reportVoice()
}, 40)

function connectWebSocket(): void {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(`${protocol}//${window.location.host}/ws`)
  ws = socket

  socket.addEventListener('close', () => {
    if (ws !== socket) return
    ws = null
    if (wsConnected) {
      wsConnected = false
      for (const pending of pendingTools.values()) {
        pending.resolve(toolError(pending.callId, pending.name, 'control_lost'))
      }
      pendingTools.clear()
    }
    renderControls()
    window.setTimeout(connectWebSocket, 1200)
  })

  socket.addEventListener('error', () => socket.close())
  socket.addEventListener('message', event => {
    if (ws !== socket) return
    let msg: ServerMessage
    try {
      msg = JSON.parse(String(event.data)) as ServerMessage
    } catch {
      return
    }

    simApi.onMessage(msg)
    if (msg.type === 'voice_detached') {
      voiceSensor.detach()
      return
    }
    if (msg.type === 'hello') {
      lastReport = undefined
      wsConnected = true
      applyHealth(msg.health)
      applyServerState(msg.state)
      return
    }
    if (msg.type === 'state' || msg.type === 'event') {
      if (msg.state.epoch < roverState.epoch) return
      if (msg.type === 'event') {
        if (msg.event === 'tool_rejected') {
          const { error: directError, result } = msg.detail
          const error = isRecord(result) && typeof result.error === 'string' ? result.error : directError
          if (error === 'feed_failed' || error === 'head_failed' || error === 'driver_failed') {
            controlError = error === 'head_failed' ? '转头失败' : '动作失败'
          }
        }
      }
      applyServerState(msg.state, msg.type === 'state' && msg.poseReset === true)
      if (msg.type === 'state' && msg.poseReset === true) {
        liveClient.resetCompass()
        liveClient.resetDeviceDirection()
        audio.resetDirection()
        resetVoiceReports()
      }
      return
    }
    if (msg.type === 'tool_result') {
      const result: ToolResult = {
        callId: msg.callId,
        name: msg.name,
        isError: msg.isError,
        result: msg.result,
      }
      lastToolResult = result
      if (msg.reqId) {
        const pending = pendingTools.get(msg.reqId)
        if (pending) {
          pendingTools.delete(msg.reqId)
          if (!result.isError && msg.confirmation) {
            confirmations.set(result, { ...msg.confirmation, sourceVersion: pending.sourceVersion })
          }
          pending.resolve(result)
        }
      }
    }
  })
}

// 绑定主控与面板交互事件
desktop.addEventListener('change', () => setPanelOpen(desktop.matches))
btnPanel.addEventListener('click', () => setPanelOpen(!panelOpen))
btnFullscreen.addEventListener('click', () => {
  void deviceGuard.armWakeLock()
  void deviceGuard.toggleFullscreen()
})
btnPanelClose.addEventListener('click', () => setPanelOpen(false))
drawerScrim.addEventListener('click', () => setPanelOpen(false))

edgeIntent.addEventListener('mouseenter', () => {
  if (panelOpen) return
  edgeHoverTimer = window.setTimeout(() => setPanelOpen(true), 180)
})
edgeIntent.addEventListener('mouseleave', () => {
  if (edgeHoverTimer !== null) {
    window.clearTimeout(edgeHoverTimer)
    edgeHoverTimer = null
  }
})

window.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (roverSim.placeMode) {
      roverSim.setPlaceMode(false)
      return
    }
    if (panelOpen) setPanelOpen(false)
  }
})

btnSession.addEventListener('click', async () => {
  void deviceGuard.armWakeLock()
  if (startingSession || isCalling(liveClient.currentState)) {
    triggerInterrupt('hangup')
    endSession()
    return
  }
  if (!canStartSession()) return
  const provider = selectedProvider()
  const geminiModel = callSelection === 'openai' ? undefined : callSelection
  const geminiVoice = provider === 'gemini' && voiceSelection ? voiceSelection : undefined
  const generation = ++sessionGeneration
  const autoMic = inputMode === 'virtual' && !audio.microphoneOn && !audio.testVoiceOn
  startingSession = true
  sessionError = false
  sessionWarning = null
  disconnectError = ''
  mediaError.textContent = ''
  updateTopStatus(liveClient.currentState)
  try {
    // 必须在点击手势内准备播放，不能等麦克风授权或 WebRTC 协商完成。
    liveClient.preparePlayback()
    live2d.prepareAudio()
    if (autoMic) {
      try {
        await audio.setMicrophone(true)
      } catch (error) {
        if (generation !== sessionGeneration) return
        syncSources()
        mediaError.textContent = error instanceof Error && error.name === 'NotAllowedError'
          ? '请允许麦克风访问后重试' : '麦克风不可用，请检查设备和权限'
        return
      }
      if (generation !== sessionGeneration) return
      syncSources()
      if (!audio.microphoneOn) {
        mediaError.textContent = '麦克风未开启，请重试'
        return
      }
    } else if (inputMode === 'virtual') {
      await audio.resume()
    }
    if (generation !== sessionGeneration || !online() || !canUseProvider(provider)) return
    const res = await liveClient.start(inputMode, inputMode === 'virtual'
      ? { audio, getCameraCanvas: () => roverSim.getCameraCanvas() }
      : undefined, provider, geminiModel, geminiVoice)
    if (generation !== sessionGeneration) return
    if (!res.configured && health?.roverMode === 'mock') setPanelOpen(true)
  } catch {
    if (generation !== sessionGeneration) return
    releaseSources()
    sessionError = true
  } finally {
    if (generation === sessionGeneration) {
      // 演练或启动中止后没有挂断入口，只回收本次自动开启的头麦。
      if (autoMic && !isCalling(liveClient.currentState) && audio.microphoneOn) {
        void audio.setMicrophone(false)
        syncSources()
      }
      startingSession = false
      updateTopStatus(liveClient.currentState)
    }
  }
})

providerSelect.addEventListener('change', () => {
  const value = providerSelect.value
  if (providerSelect.disabled || (value !== 'openai' && !isGeminiModel(value))) {
    providerSelect.value = callSelection
    return
  }
  callSelection = value
  try {
    localStorage.setItem('rover.liveProvider', callSelection)
  } catch {
    // 持久化不可用时保留本次页面的选择。
  }
  sessionError = false
  disconnectError = ''
  renderControls()
})

voiceSelect.addEventListener('change', () => {
  const value = voiceSelect.value
  if (voiceSelect.disabled || !isSelectableVoice(value)) {
    voiceSelect.value = voiceSelection
    return
  }
  voiceSelection = value
  try {
    localStorage.setItem('rover.geminiVoice', voiceSelection)
  } catch {
    // 持久化不可用时保留本次页面的选择。
  }
})

inputSelect.addEventListener('change', () => {
  if (inputSelect.disabled) {
    inputSelect.value = inputMode
    return
  }
  inputMode = inputSelect.value === 'virtual' ? 'virtual' : 'device'
  audio.resetDirection()
  resetVoiceReports()
  if (online()) sendWs({ type: 'voice_direction', ...noVoice(false) })
  if (inputMode === 'device') {
    void audio.setMicrophone(false)
    audio.setMonitoring(false)
  }
  syncSources()
  renderControls()
})

headButtons.forEach((button, index) => {
  button.addEventListener('click', () => {
    const { x, z } = headPresets[index]
    roverSim.setHeadPosition(x, roverSim.headPosition.y, z)
  })
})

headHeight.addEventListener('input', () => {
  const { x, z } = roverSim.headPosition
  roverSim.setHeadPosition(x, headHeight.valueAsNumber, z)
})

btnHeadMic.addEventListener('click', async () => {
  if (btnHeadMic.disabled || !panelOpen) return
  micPending = true
  mediaError.textContent = micSilentWarning
  renderControls()
  const generation = sourceGeneration
  try {
    await audio.setMicrophone(!audio.microphoneOn)
  } catch {
    if (generation === sourceGeneration) mediaError.textContent = '麦克风不可用'
  } finally {
    if (generation === sourceGeneration) {
      micPending = false
      syncSources()
      renderControls()
    }
  }
})

function toggleAudio(button: HTMLButtonElement, change: (on: boolean) => void): void {
  button.addEventListener('click', () => {
    if (button.disabled || !panelOpen) return
    const on = button.getAttribute('aria-pressed') !== 'true'
    mediaError.textContent = micSilentWarning
    try {
      if (on) void audio.resume().catch(() => { mediaError.textContent = '音频不可用' })
      change(on)
      syncSources()
    } catch {
      mediaError.textContent = '音频不可用'
    }
  })
}

toggleAudio(btnHeadTest, on => audio.setTestVoice(on))
toggleAudio(btnMonitor, on => audio.setMonitoring(on))

async function playVideo(file?: File): Promise<void> {
  if (!panelOpen || mediaPending || endingSession) return
  const generation = sourceGeneration
  mediaPending = true
  mediaError.textContent = micSilentWarning
  syncSources()
  renderControls()
  try {
    if (file) await roverSim.playFile(file)
    else await roverSim.togglePlayback()
  } catch {
    if (generation === sourceGeneration) mediaError.textContent = '视频播放失败'
  } finally {
    if (generation === sourceGeneration) {
      mediaPending = false
      syncSources()
      renderControls()
    }
  }
}

btnFile.addEventListener('click', () => mediaFile.click())
mediaFile.addEventListener('change', () => {
  const file = mediaFile.files?.[0]
  mediaFile.value = ''
  if (file) void playVideo(file)
})
btnPlayback.addEventListener('click', () => { void playVideo() })

btnMute.addEventListener('click', () => {
  liveClient.setMuted(!liveClient.isMuted)
  audio.resetDirection()
  resetVoiceReports()
  if (liveClient.isMuted && online()) sendWs({ type: 'voice_direction', ...noVoice(false) })
  syncMuteButton(liveClient.isMuted)
})

btnCamera.addEventListener('click', async () => {
  if (liveClient.currentState !== 'live' || cameraPending) return
  const enabled = !liveClient.isCameraOn
  const generation = ++cameraGeneration
  cameraPending = true
  cameraError = ''
  renderControls()
  try {
    const cameraOn = await liveClient.setCameraEnabled(enabled)
    if (generation === cameraGeneration && enabled && !cameraOn) cameraError = '画面不可用'
  } catch {
    if (generation === cameraGeneration && enabled) cameraError = '画面不可用'
  } finally {
    if (generation === cameraGeneration) {
      cameraPending = false
      syncCameraButton(liveClient.isCameraOn)
      renderControls()
    }
  }
})

for (const button of [btnStop, btnPanelStop]) {
  button.addEventListener('click', () => triggerInterrupt('emergency_stop'))
}

btnResetSim.addEventListener('click', () => {
  if (!panelOpen || btnResetSim.disabled) return
  roverSim.setPlaceMode(false)
  if (health?.roverMode === 'mock') {
    if (!online()) return
    sendWs({ type: 'reset_sim' })
  }
  roverSim.resetCamera()
  drillStatus.textContent = ''
})

placeDeskBtn.addEventListener('click', () => {
  if (!panelOpen || placeDeskBtn.disabled) return
  roverSim.setPlaceMode(false)
  void placeRover(DESK_PRESET_POSE)
})

placeFloorBtn.addEventListener('click', () => {
  if (!panelOpen || placeFloorBtn.disabled) return
  roverSim.setPlaceMode(false)
  void placeRover(FLOOR_PRESET_POSE)
})

btnPlaceMode.addEventListener('click', () => {
  if (!panelOpen || btnPlaceMode.disabled) return
  roverSim.setPlaceMode(!roverSim.placeMode)
})

async function selectModel(chosen: ModelInfo): Promise<void> {
  modelSelect.disabled = true
  modelError = ''
  renderControls()
  try {
    await live2d.loadModel(chosen)
    modelSelect.value = chosen.id
  } catch {
    modelSelect.value = live2d.modelId
    modelError = '角色加载失败'
    renderControls()
  } finally {
    modelSelect.disabled = false
  }
}

modelSelect.addEventListener('change', () => {
  const chosen = models.find(item => item.id === modelSelect.value)
  if (chosen) void selectModel(chosen)
})

for (const el of document.querySelectorAll<HTMLButtonElement>('[data-emote], [data-look], [data-move]')) {
  el.addEventListener('click', async () => {
    if (!panelOpen || !online() || el.disabled) return
    const { emote, look, move } = el.dataset
    const name = move ? 'move' : look ? 'look' : 'emote'
    const args = move ? { direction: move, step: 'small' } : look ? { direction: look } : { preset: emote }
    controlError = ''
    const result = await executeToolViaWs(`${name}_${crypto.randomUUID()}`, name, args, roverState.epoch)
    if (result.isError && result.result.error !== 'stop_failed') {
      controlError = result.result.error === 'fallen' ? '已跌落' : '动作失败'
    }
    renderControls()
  })
}

btnSpeak.addEventListener('click', () => {
  if (!panelOpen) return
  window.clearTimeout(speechTimer)
  live2d.playSyntheticSpeech(1800)
  drillStatus.textContent = '发声中'
  speechTimer = window.setTimeout(() => {
    if (drillStatus.textContent === '发声中') drillStatus.textContent = ''
  }, 1800)
})

btnDrill.addEventListener('click', async () => {
  if (!panelOpen || btnDrill.disabled || health?.roverMode !== 'mock' || !online()) return
  drillRunning = true
  renderControls()
  try {
    drillStatus.textContent = '演练中'
    live2d.playSyntheticSpeech(2000)
    const moving = executeToolViaWs(crypto.randomUUID(), 'move', { direction: 'forward', step: 'normal' }, roverState.epoch)
    await sleep(220)
    const look = await executeToolViaWs(crypto.randomUUID(), 'look', { direction: 'center' }, roverState.epoch)
    drillStatus.textContent = (await moving).result.superseded && !look.isError ? '已接替' : '演练结束'
  } finally {
    if (drillStatus.textContent === '演练中') drillStatus.textContent = ''
    drillRunning = false
    renderControls()
  }
})

function bootstrap(): void {
  setPanelOpen(desktop.matches)
  syncFullscreenButton(deviceGuard.isFullscreen)
  updateTopStatus(liveClient.currentState)
  connectWebSocket()

  void roverSim.load('/assets/Phone_Rover.glb').catch(() => {
    simError = '小车模型加载失败'
    renderControls()
  })

  void fetch('/api/models')
    .then(async res => {
      if (!res.ok) throw new Error('角色列表请求失败')
      return await res.json() as ModelList
    })
    .then(async list => {
      models = list.models
      modelSelect.replaceChildren(...models.map(model => {
        const option = document.createElement('option')
        option.value = model.id
        option.textContent = model.name
        return option
      }))
      const initial = models.find(m => m.id === list.defaultModelId) ?? models[0]
      if (!initial) throw new Error('未找到角色')
      await selectModel(initial)
    })
    .catch(() => {
      modelError = '角色列表加载失败'
      renderControls()
    })
}

window.addEventListener('pagehide', event => {
  if (event.isTrusted && !event.persisted) audio.destroy()
})

bootstrap()



