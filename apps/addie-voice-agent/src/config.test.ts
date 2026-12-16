import { describe, expect, it } from 'vitest';
import { addieLlmBaseUrl, languageCode, readWorkerConfig } from './config.js';
import { ADDIE_VOCABULARY } from './vocabulary.js';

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
        stt: { provider: 'livekit', model: undefined, language: undefined, vocabulary: [...ADDIE_VOCABULARY] },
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
      'ADDIE_LIVEKIT_STT must be one of livekit, deepgram, openai, gemini',
      'ADDIE_LIVEKIT_TURN_DETECTOR must be one of audio, vad',
    ]);
  });
});

describe('Gemini speech-to-text selection', () => {
  it('selects Gemini Transcribe Live with the worker GEMINI_API_KEY, language and vocabulary', () => {
    const result = readWorkerConfig({
      ...READY,
      ADDIE_LIVEKIT_STT: 'gemini',
      GEMINI_API_KEY: 'gemini-key',
      ADDIE_LIVEKIT_STT_LANGUAGE: 'en-US',
      ADDIE_LIVEKIT_STT_VOCABULARY: 'Pinnacle Media, adcp , Nova Brands',
    });
    expect(result.status).toBe('ready');
    const stt = result.status === 'ready' ? result.config.stt : null;
    expect(stt).toMatchObject({ provider: 'gemini', model: undefined, language: 'en-US', apiKey: 'gemini-key' });
    // Built-in terms first, extras appended, case-insensitive duplicates dropped.
    expect(stt?.vocabulary).toEqual([...ADDIE_VOCABULARY, 'Pinnacle Media', 'Nova Brands']);
  });

  it('fails at startup without GEMINI_API_KEY, with a clear message', () => {
    const result = readWorkerConfig({ ...READY, ADDIE_LIVEKIT_STT: 'gemini', GOOGLE_API_KEY: 'not-the-one-we-read' });
    expect(result).toEqual({ status: 'invalid', errors: ['GEMINI_API_KEY is required for the gemini provider'] });
  });

  it('honours a model override and rejects a bad language code or oversized vocabulary', () => {
    const ok = readWorkerConfig({ ...READY, ADDIE_LIVEKIT_STT: 'gemini', GEMINI_API_KEY: 'k', ADDIE_LIVEKIT_STT_MODEL: 'gemini-3.5-transcribe-live' });
    expect(ok.status === 'ready' && ok.config.stt.model).toBe('gemini-3.5-transcribe-live');

    const many = Array.from({ length: 1000 }, (_, i) => `term${i}`).join(',');
    const bad = readWorkerConfig({
      ...READY, ADDIE_LIVEKIT_STT: 'gemini', GEMINI_API_KEY: 'k',
      ADDIE_LIVEKIT_STT_LANGUAGE: 'English please', ADDIE_LIVEKIT_STT_VOCABULARY: many,
    });
    expect(bad.status === 'invalid' && bad.errors).toEqual([
      'ADDIE_LIVEKIT_STT_LANGUAGE must be a BCP-47 language code such as en or en-US',
      `STT vocabulary has ${1000 + ADDIE_VOCABULARY.length} terms; the limit is 1000`,
    ]);
  });

  it('does not attach the Gemini key to other providers', () => {
    const result = readWorkerConfig({ ...READY, GEMINI_API_KEY: 'k' });
    expect(result.status === 'ready' && result.config.stt.apiKey).toBeUndefined();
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
