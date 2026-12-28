/**
 * Worker configuration, read from the environment. Pure: no LiveKit imports,
 * so it is unit-testable and decides inertness before any plugin loads.
 */

import { resolveVocabulary } from './vocabulary.js';

export const DEFAULT_AGENT_NAME = 'addie-voice';

export type SttProvider = 'livekit' | 'deepgram' | 'openai' | 'gemini';
export type TtsProvider = 'livekit' | 'cartesia' | 'elevenlabs' | 'openai';
export type TurnDetectorKind = 'audio' | 'vad';

export interface WorkerConfig {
  agentName: string;
  /** Base URL of Addie's OpenAI-compatible endpoint, ending in /api/addie/v1. */
  addieLlmBaseUrl: string;
  /** Bearer credential the endpoint accepts as LIVEKIT_LLM_SECRET. */
  addieLlmSecret: string;
  stt: {
    provider: SttProvider;
    model?: string;
    /** BCP-47 default (ADDIE_LIVEKIT_STT_LANGUAGE); a lab session's language overrides it. */
    language?: string;
    /** Gemini API key (GEMINI_API_KEY), only for the gemini provider. */
    apiKey?: string;
    vocabulary: string[];
  };
  tts: { provider: TtsProvider; model?: string; voice?: string };
  turnDetector: TurnDetectorKind;
  avatar: { provider: 'tavus'; faceId?: string; palId: string } | { provider: 'none' };
}

export type WorkerConfigResult =
  | { status: 'inert'; reason: string }
  | { status: 'invalid'; errors: string[] }
  | { status: 'ready'; config: WorkerConfig };

const STT_PROVIDERS: readonly SttProvider[] = ['livekit', 'deepgram', 'openai', 'gemini'];
const TTS_PROVIDERS: readonly TtsProvider[] = ['livekit', 'cartesia', 'elevenlabs', 'openai'];
const TURN_DETECTORS: readonly TurnDetectorKind[] = ['audio', 'vad'];

/** API key each self-hosted provider plugin reads from the environment. */
const PROVIDER_KEY: Record<string, string> = {
  deepgram: 'DEEPGRAM_API_KEY',
  openai: 'OPENAI_API_KEY',
  cartesia: 'CARTESIA_API_KEY',
  elevenlabs: 'ELEVEN_API_KEY',
  // Same variable name the main server uses for Addie's Gemini key.
  gemini: 'GEMINI_API_KEY',
};

function trimmed(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function pick<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T): T | null {
  if (value === undefined) return fallback;
  return (allowed as readonly string[]).includes(value) ? value as T : null;
}

/** Normalize ADDIE_API_BASE_URL (site origin) to the chat-completions base. */
export function addieLlmBaseUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return null;
  const path = url.pathname.replace(/\/+$/, '');
  const base = path.endsWith('/api/addie/v1') ? path : `${path}/api/addie/v1`;
  return `${url.origin}${base}`;
}

export function readWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfigResult {
  const missingLiveKit = ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'].filter((name) => !trimmed(env, name));
  if (missingLiveKit.length > 0) {
    return { status: 'inert', reason: `LiveKit is not configured (missing ${missingLiveKit.join(', ')})` };
  }

  const errors: string[] = [];
  const rawBase = trimmed(env, 'ADDIE_API_BASE_URL');
  const baseUrl = rawBase ? addieLlmBaseUrl(rawBase) : null;
  if (!rawBase) errors.push('ADDIE_API_BASE_URL is required (e.g. https://agenticadvertising.org)');
  else if (!baseUrl) errors.push('ADDIE_API_BASE_URL must be an https URL (http only for localhost)');

  const secret = trimmed(env, 'LIVEKIT_LLM_SECRET');
  if (!secret || secret.length < 32) errors.push('LIVEKIT_LLM_SECRET is required and must be at least 32 characters');

  const sttProvider = pick(trimmed(env, 'ADDIE_LIVEKIT_STT'), STT_PROVIDERS, 'livekit');
  if (!sttProvider) errors.push(`ADDIE_LIVEKIT_STT must be one of ${STT_PROVIDERS.join(', ')}`);
  const ttsProvider = pick(trimmed(env, 'ADDIE_LIVEKIT_TTS'), TTS_PROVIDERS, 'livekit');
  if (!ttsProvider) errors.push(`ADDIE_LIVEKIT_TTS must be one of ${TTS_PROVIDERS.join(', ')}`);
  const turnDetector = pick(trimmed(env, 'ADDIE_LIVEKIT_TURN_DETECTOR'), TURN_DETECTORS, 'audio');
  if (!turnDetector) errors.push(`ADDIE_LIVEKIT_TURN_DETECTOR must be one of ${TURN_DETECTORS.join(', ')}`);

  const sttLanguage = trimmed(env, 'ADDIE_LIVEKIT_STT_LANGUAGE');
  if (sttLanguage && !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(sttLanguage)) {
    errors.push('ADDIE_LIVEKIT_STT_LANGUAGE must be a BCP-47 language code such as en or en-US');
  }
  const vocabulary = resolveVocabulary(env.ADDIE_LIVEKIT_STT_VOCABULARY);
  errors.push(...vocabulary.errors);

  for (const provider of [sttProvider, ttsProvider]) {
    const keyName = provider ? PROVIDER_KEY[provider] : undefined;
    if (keyName && !trimmed(env, keyName)) errors.push(`${keyName} is required for the ${provider} provider`);
  }

  const avatarKind = trimmed(env, 'ADDIE_LIVEKIT_AVATAR') ?? 'tavus';
  let avatar: WorkerConfig['avatar'] = { provider: 'none' };
  if (avatarKind === 'tavus') {
    const palId = trimmed(env, 'ADDIE_LIVEKIT_TAVUS_PAL_ID');
    if (!trimmed(env, 'TAVUS_API_KEY')) errors.push('TAVUS_API_KEY is required for the Tavus avatar (or set ADDIE_LIVEKIT_AVATAR=none)');
    // Never fall back to TAVUS_PERSONA_ID: the production Tavus persona runs
    // its own LLM pipeline, while the LiveKit avatar needs an echo-mode pal.
    if (!palId) errors.push('ADDIE_LIVEKIT_TAVUS_PAL_ID is required: an echo-mode pal with LiveKit transport');
    else avatar = { provider: 'tavus', palId, faceId: trimmed(env, 'ADDIE_LIVEKIT_TAVUS_FACE_ID') };
  } else if (avatarKind !== 'none') {
    errors.push('ADDIE_LIVEKIT_AVATAR must be tavus or none');
  }

  if (errors.length > 0 || !baseUrl || !secret || !sttProvider || !ttsProvider || !turnDetector) {
    return { status: 'invalid', errors };
  }
  return {
    status: 'ready',
    config: {
      agentName: trimmed(env, 'ADDIE_LIVEKIT_AGENT_NAME') ?? DEFAULT_AGENT_NAME,
      addieLlmBaseUrl: baseUrl,
      addieLlmSecret: secret,
      stt: {
        provider: sttProvider,
        model: trimmed(env, 'ADDIE_LIVEKIT_STT_MODEL'),
        language: sttLanguage,
        ...(sttProvider === 'gemini' ? { apiKey: trimmed(env, 'GEMINI_API_KEY') } : {}),
        vocabulary: vocabulary.terms,
      },
      tts: {
        provider: ttsProvider,
        model: trimmed(env, 'ADDIE_LIVEKIT_TTS_MODEL'),
        voice: trimmed(env, 'ADDIE_LIVEKIT_TTS_VOICE'),
      },
      turnDetector,
      avatar,
    },
  };
}

/**
 * Lab language names (matching the Tavus lab's select values) to the ISO
 * codes STT providers expect. Unknown names fall back to English.
 */
const LANGUAGE_CODES: Record<string, string> = {
  english: 'en',
  spanish: 'es',
  french: 'fr',
  german: 'de',
  italian: 'it',
  portuguese: 'pt',
  japanese: 'ja',
  korean: 'ko',
  chinese: 'zh',
};

export function languageCode(name: string | undefined): string {
  return (name && LANGUAGE_CODES[name]) || 'en';
}
