import type { SensorSnapshot } from './sensor.ts'
import type { SimTraceEvent } from './sim.ts'

export const EMOTES = ['neutral', 'happy', 'curious', 'surprised', 'sad', 'shy'] as const
const LOOK_DIRECTIONS = ['left', 'right', 'center'] as const
const MOVE_DIRECTIONS = ['forward', 'backward', 'left', 'right'] as const
const STEPS = ['small', 'normal'] as const

export type EmotePreset = typeof EMOTES[number]
export type EmoteArgs = { preset: EmotePreset }
export type LookArgs = { direction?: typeof LOOK_DIRECTIONS[number], angle_deg?: number, azimuth_deg?: number }
export type MoveArgs = { direction: typeof MOVE_DIRECTIONS[number], step?: typeof STEPS[number], distance_cm?: number, angle_deg?: number }
export type StopArgs = Record<string, never>
export type ToolArgs = { emote: EmoteArgs, look: LookArgs, move: MoveArgs, stop: StopArgs }
export type ToolName = keyof ToolArgs
export type ValidatedTool = { [K in ToolName]: { name: K, args: ToolArgs[K] } }[ToolName]

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function member<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && values.some(item => item === value)
}

function finiteNumber(value: unknown) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined
}

function angle(value: unknown, min: number) {
  const n = finiteNumber(value)
  return n === undefined ? undefined : Math.max(min, Math.min(180, n))
}

export function validateTool(name: string, args: unknown): ValidatedTool | null {
  if (name === 'stop') return { name, args: {} }
  if (!isRecord(args)) return null
  const { preset, direction, angle_deg, step } = args
  switch (name) {
    case 'emote':
      return member(EMOTES, preset) ? { name, args: { preset } } : null
    case 'look': {
      const delta = angle(angle_deg, -180)
      if (delta !== undefined) return { name, args: { angle_deg: delta } }
      const azimuth = finiteNumber(args.azimuth_deg)
      if (azimuth !== undefined) return { name, args: { azimuth_deg: ((azimuth % 360) + 360) % 360 } }
      return member(LOOK_DIRECTIONS, direction) ? { name, args: { direction } } : null
    }
    case 'move': {
      if (!member(MOVE_DIRECTIONS, direction) || (step !== undefined && !member(STEPS, step))) return null
      const move: MoveArgs = { direction, step }
      if ((direction === 'forward' || direction === 'backward') && args.distance_cm !== undefined) {
        const cm = finiteNumber(args.distance_cm)
        if (cm === undefined || cm <= 0) return null
        move.distance_cm = Math.max(1, Math.min(100, Math.round(cm * 10) / 10))
      }
      if ((direction === 'left' || direction === 'right') && angle_deg !== undefined) {
        const degrees = angle(angle_deg, 5)
        if (degrees === undefined) return null
        move.angle_deg = degrees
      }
      return { name, args: move }
    }
    default: return null
  }
}

export { DEFAULT_SYSTEM_INSTRUCTION } from './grace-persona.ts'

type ToolProperty = { type: 'string' | 'number', description: string, enum?: readonly string[] }

function tool(name: ToolName, description: string, properties: Record<string, ToolProperty>, required?: string[]) {
  const parameters = { type: 'object' as const, properties, ...(required && { required }) }
  return { type: 'function' as const, name, description, parameters }
}

export const LIVE_TOOLS = [
  tool('look', '将视线中心转向目标绝对方位角（0 到 360 度），与画面方位刻度尺、VIEW 当前朝向、unseen_azimuth_deg 未看区间及 VOICE 声源方位同坐标系，底层自动走最短路径转头或转身。', {
    azimuth_deg: { type: 'number', description: '目标绝对方位角（0 到 360 度），可直接填入 VOICE 或未看区间中的刻度。' },
  }, ['azimuth_deg']),
  tool('move', '朝当前视线方向前进或后退指定距离（厘米），停稳后自动结束。想朝其他方向移动时，先用 look 转向该方位再移动。', {
    direction: { type: 'string', enum: ['forward', 'backward'], description: '前进或后退。' },
    distance_cm: { type: 'number', description: '移动距离（厘米），例如小幅微调 5～10，常规挪位 15～40。' },
  }, ['direction', 'distance_cm']),
  tool('emote', '切换脸上的表情神态。', {
    preset: { type: 'string', enum: EMOTES, description: '要显示的表情。' },
  }, ['preset']),
  tool('stop', '立即停止当前正在进行的转动或移动。', {}),
]

export const VOICE_TTL_MS = 20_000
export interface VoiceDirection {
  detected: boolean
  stereo: boolean
  direction: typeof LOOK_DIRECTIONS[number] | null
  angle_deg: number | null
  confidence: number
  timestamp_ms: number
  /** 仅控制端上报，采样时的车身转角与手机角之和，归一到 [-180, 180]。 */
  sample_heading_deg?: number
  left_rms: number
  right_rms: number
}
export function soundDirection(angle: number) {
  return Math.abs(angle) <= 12 ? 'center' : angle > 0 ? 'left' : 'right'
}

export type ClientTrace =
  | { type: 'model_event', event: Record<string, unknown> }
  | { type: 'voice_push', sensor: SensorSnapshot }
  | { type: 'transcript_start', traceId: string }
  | { type: 'transcript', source: 'user' | 'model', text: string, traceId?: string, transcriptId?: string }
  | { type: 'client_tool_call', callId: string, name: string }
  | { type: 'unhandled_server_event', event_type: string }

export interface RoverPose {
  x_m: number
  y_m: number
  z_m: number
  /** 车身按 YXZ 顺序旋转，正俯仰角表示前倾。 */
  turn_rad: number
  pitch_rad: number
  roll_rad: number
  fallen: boolean
  fallEdge?: 'front' | 'back' | 'left' | 'right'
  head_deg: number
  targetHead_deg: number
  leftPwm: number
  rightPwm: number
  /** 车轮行驶距离，后退为负，离桌后的惯性位移不计入。 */
  travel_m: number
  moving: boolean
}

export interface RoverStateSnapshot {
  epoch: number
  emote: EmotePreset
  motionArmed: boolean
  pose: RoverPose
  /** 位姿反映模拟运动，实车零速请求是否已确认单独表示。 */
  stopState: 'ready' | 'stopping' | 'stop_failed'
}

export type LiveProvider = 'gemini' | 'openai'
export const GEMINI_MODELS = ['gemini-live-1', 'gemini-live-duplex-1'] as const
export type GeminiModel = typeof GEMINI_MODELS[number]
export const DEFAULT_GEMINI_VOICE = 'Nika' as const
export const GEMINI_VOICES = ['Nika', 'Zephyr', 'Cleo', 'Kore', 'Autonoe', 'Leda'] as const
export type GeminiVoice = typeof GEMINI_VOICES[number]
export type CallSelection = GeminiModel | 'openai'

export function isGeminiModel(value: unknown): value is GeminiModel {
  return member(GEMINI_MODELS, value)
}

export function isGeminiVoice(value: unknown): value is GeminiVoice {
  return member(GEMINI_VOICES, value)
}

export interface HealthInfo {
  ok: true
  roverMode: 'mock' | 'http'
  roverHost: string | null
  geminiConfigured: boolean
  geminiDryRun?: true
  geminiModel: string
  openaiConfigured: boolean
  openaiModel: string
  lanUrls: string[]
  epoch: number
}

export interface ModelInfo { id: string, name: string, url: string, expressions: string[] }
export interface ModelList { models: ModelInfo[], defaultModelId: string }
export type SessionInfo =
  | { configured: false, mode: 'mock', reason: 'missing_api_key' }
  | { configured: true, mode: 'live', dryRun?: true, dryRunDuplex?: true,
      interactionId: string, authToken: string, expiresAt: string | null, model: string, thinkingLevel?: string, voice?: GeminiVoice }

export interface OpenAILiveSessionInfo {
  configured: true
  mode: 'live'
  provider: 'openai'
  sessionId: string
  answerSdp: string
  model: string
  expiresAt: string | null
}

export interface ToolRequest {
  callId: string
  name: string
  args: Record<string, unknown>
  epoch?: number
}
export interface ToolResult {
  callId: string
  name: string
  isError: boolean
  result: Record<string, unknown>
}

export interface ToolConfirmation {
  epoch: number
  turn_rad: number
  /** 本次请求的版本与声源连接均匹配，允许在投递前更新方位。 */
  voiceCurrent: boolean
  receiptId?: string
}

export type ClientMessage =
  | ({ type: 'voice_direction', epoch?: number } & VoiceDirection)
  | { type: 'tool_voice', receiptId: string, voice: SensorSnapshot['voice'] }
  | { type: 'client_trace', event: ClientTrace }
  | ({ type: 'tool_call', reqId?: string, voice?: VoiceDirection } & ToolRequest)
  | { type: 'interrupt', reason: string, interruptId?: string }
  | { type: 'reset_sim' }

export type RoverEvent = 'tool_executed' | 'tool_rejected' | 'interrupted'
export type ServerMessage =
  | { type: 'voice_detached' }
  | { type: 'sim_trace_sync', events: SimTraceEvent[] }
  | { type: 'sim_trace', event: SimTraceEvent }
  | { type: 'sim_trace_clear' }
  | { type: 'hello', state: RoverStateSnapshot, health: HealthInfo }
  | { type: 'state', state: RoverStateSnapshot, poseReset?: boolean }
  | { type: 'event', event: RoverEvent, detail: Record<string, unknown>, state: RoverStateSnapshot }
  | ({ type: 'tool_result', reqId?: string, confirmation?: ToolConfirmation } & ToolResult)
