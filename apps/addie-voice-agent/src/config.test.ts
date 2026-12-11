import { describe, expect, it } from 'vitest';
import { addieLlmBaseUrl, languageCode, readWorkerConfig } from './config.js';

const LIVEKIT = {
  LIVEKIT_URL: 'wss://example.livekit.cloud',
  LIVEKIT_API_KEY: 'key',
  LIVEKIT_API_SECRET: 'secret',
};
const READY = {
  ...LIVEKIT,
  ADDIE_API_BASE_URL: 'https://agenticadvertising.org',
  LIVEKIT_LLM_SECRET: 'x'.repeat(48),
  TAVUS_API_KEY: 'tavus-key',
  ADDIE_LIVEKIT_TAVUS_PAL_ID: 'p_echo_livekit',
};

describe('readWorkerConfig', () => {
  it('is inert when any LiveKit credential is missing', () => {
    expect(readWorkerConfig({})).toEqual({
      status: 'inert',
      reason: 'LiveKit is not configured (missing LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET)',
    });
    expect(readWorkerConfig({ ...READY, LIVEKIT_API_SECRET: ' ' }).status).toBe('inert');
  });

  it('defaults to LiveKit Inference speech, the audio turn detector and the Tavus avatar', () => {
    const result = readWorkerConfig(READY);
    expect(result).toEqual({
      status: 'ready',
      config: {
        agentName: 'addie-voice',
        addieLlmBaseUrl: 'https://agenticadvertising.org/api/addie/v1',
        addieLlmSecret: 'x'.repeat(48),
        stt: { provider: 'livekit', model: undefined },
        tts: { provider: 'livekit', model: undefined, voice: undefined },
        turnDetector: 'audio',
        avatar: { provider: 'tavus', palId: 'p_echo_livekit', faceId: undefined },
      },
    });
  });

  it('requires the LLM base URL, a strong LLM secret and provider keys', () => {
    const result = readWorkerConfig({
      ...LIVEKIT,
      LIVEKIT_LLM_SECRET: 'short',
      ADDIE_LIVEKIT_STT: 'deepgram',
      ADDIE_LIVEKIT_TTS: 'cartesia',
      ADDIE_LIVEKIT_AVATAR: 'none',
    });
    expect(result.status).toBe('invalid');
    expect(result.status === 'invalid' && result.errors).toEqual([
      'ADDIE_API_BASE_URL is required (e.g. https://agenticadvertising.org)',
      'LIVEKIT_LLM_SECRET is required and must be at least 32 characters',
      'DEEPGRAM_API_KEY is required for the deepgram provider',
      'CARTESIA_API_KEY is required for the cartesia provider',
    ]);
  });

  it('never falls back to the production Tavus persona for the LiveKit avatar', () => {
    const { ADDIE_LIVEKIT_TAVUS_PAL_ID: _unused, ...withoutPal } = READY;
    const result = readWorkerConfig({ ...withoutPal, TAVUS_PERSONA_ID: 'p_production_full_pipeline' });
    expect(result.status).toBe('invalid');
    expect(result.status === 'invalid' && result.errors).toContain(
      'ADDIE_LIVEKIT_TAVUS_PAL_ID is required: an echo-mode pal with LiveKit transport',
    );
  });

  it('rejects unknown provider names', () => {
    const result = readWorkerConfig({ ...READY, ADDIE_LIVEKIT_STT: 'whisper.cpp', ADDIE_LIVEKIT_TURN_DETECTOR: 'magic' });
    expect(result.status === 'invalid' && result.errors).toEqual([
      'ADDIE_LIVEKIT_STT must be one of livekit, deepgram, openai',
      'ADDIE_LIVEKIT_TURN_DETECTOR must be one of audio, multilingual, english, vad',
    ]);
  });
});

describe('addieLlmBaseUrl', () => {
  it('normalizes a site origin to the chat-completions base', () => {
    expect(addieLlmBaseUrl('https://agenticadvertising.org')).toBe('https://agenticadvertising.org/api/addie/v1');
    expect(addieLlmBaseUrl('https://agenticadvertising.org/')).toBe('https://agenticadvertising.org/api/addie/v1');
    expect(addieLlmBaseUrl('https://staging.example.test/api/addie/v1/')).toBe('https://staging.example.test/api/addie/v1');
    expect(addieLlmBaseUrl('http://localhost:3000')).toBe('http://localhost:3000/api/addie/v1');
  });

  it('refuses plaintext HTTP outside localhost', () => {
    expect(addieLlmBaseUrl('http://agenticadvertising.org')).toBeNull();
    expect(addieLlmBaseUrl('not a url')).toBeNull();
  });
});

describe('languageCode', () => {
  it('maps lab language names to ISO codes, defaulting to English', () => {
    expect(languageCode('spanish')).toBe('es');
    expect(languageCode(undefined)).toBe('en');
    expect(languageCode('klingon')).toBe('en');
  });
});
