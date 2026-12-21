import { randomBytes } from 'node:crypto'
import { GoogleGenAI } from '@google/genai'
import { DEFAULT_SYSTEM_INSTRUCTION, isGeminiVoice, LIVE_TOOLS, type GeminiVoice, type SessionInfo } from '../shared/protocol.ts'

const requestOptions = { timeout_ms: 10000, retries: { strategy: 'none' as const } }
export const defaultModel = 'gemini-live-1'
export const LIVE_SILENCE_DURATION_MS = 1000
const LIVE_THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high'])
const DUPLEX_THINKING_LEVELS = new Set(['low', 'medium', 'high'])
export type GeminiConfig = { apiKey: string, model: string, voice?: GeminiVoice, dryRun?: boolean, dryRunDuplex?: boolean }

export function resolveThinkingLevel(model: string, configured = process.env.GEMINI_THINKING_LEVEL) {
  const duplex = model === 'gemini-live-duplex-1'
  const candidate = configured?.trim().toLowerCase()
  const allowed = duplex ? DUPLEX_THINKING_LEVELS : LIVE_THINKING_LEVELS
  return candidate && allowed.has(candidate) ? candidate : (duplex ? 'medium' : 'low')
}

export function geminiConfig() {
  return {
    apiKey: process.env.GEMINI_API_KEY?.trim() || '',
    model: process.env.GEMINI_MODEL?.trim() || defaultModel,
  }
}

export async function createEphemeralSession({ apiKey, model, voice, dryRun, dryRunDuplex }: GeminiConfig = geminiConfig()): Promise<SessionInfo> {
  const selectedVoice = isGeminiVoice(voice) ? voice : undefined
  const thinkingLevel = resolveThinkingLevel(model)
  if (dryRun) return {
    configured: true, mode: 'live', dryRun: true, model, thinkingLevel,
    ...(selectedVoice && { voice: selectedVoice }),
    ...(dryRunDuplex && { dryRunDuplex: true as const }),
    interactionId: randomBytes(16).toString('hex'),
    authToken: 'auth_tokens/' + randomBytes(32).toString('base64url'),
    expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
  }
  if (!apiKey) return { configured: false, mode: 'mock', reason: 'missing_api_key' }
  const ai = new GoogleGenAI({ apiKey, apiVersion: 'v1beta' })
  const interaction = await ai.interactions.create({
    model,
    store: false,
    system_instruction: DEFAULT_SYSTEM_INSTRUCTION,
    tools: LIVE_TOOLS,
    generation_config: {
      thinking_level: thinkingLevel,
      ...(model === 'gemini-live-1' && {
        proactivity_config: { proactive_video: true },
        audio_config: {
          silence_duration_ms: LIVE_SILENCE_DURATION_MS,
          start_of_speech_sensitivity: 'high',
          end_of_speech_sensitivity: 'low',
        },
      }),
      ...(selectedVoice && { speech_config: [{ voice: selectedVoice }] }),
    },
    api_version: 'v1beta',
  }, requestOptions)
  if (!interaction.id) throw new Error('未取得会话标识')
  const token = await ai.interactions.authTokens.create(interaction.id, { api_version: 'v1beta' }, requestOptions)
  if (!token.auth_token) throw new Error('未取得临时凭证')
  // 仅返回会话级短期凭证，不透传 SDK 的原始响应或请求头。
  return {
    configured: true, mode: 'live', interactionId: interaction.id, authToken: token.auth_token,
    expiresAt: token.expires_at ?? null, model, thinkingLevel,
    ...(selectedVoice && { voice: selectedVoice }),
  }
}

export async function revokeEphemeralSession(interactionId: string, authToken: string, apiKey = geminiConfig().apiKey) {
  if (!apiKey) return { revoked: false }
  const ai = new GoogleGenAI({ apiKey, apiVersion: 'v1beta' })
  await ai.interactions.authTokens.delete(interactionId, authToken.replace(/^auth_tokens\//, ''), { api_version: 'v1beta' }, requestOptions)
  return { revoked: true }
}
