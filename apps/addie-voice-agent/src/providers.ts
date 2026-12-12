/**
 * Env-selected speech providers. `livekit` uses LiveKit Cloud Inference and
 * needs no keys beyond the LiveKit project; the others read their own API key
 * (see config.ts for which).
 */
import { inference, type stt as sttTypes, type tts as ttsTypes, type voice } from '@livekit/agents';
import * as cartesia from '@livekit/agents-plugin-cartesia';
import * as deepgram from '@livekit/agents-plugin-deepgram';
import * as elevenlabs from '@livekit/agents-plugin-elevenlabs';
import * as google from '@livekit/agents-plugin-google';
import * as openai from '@livekit/agents-plugin-openai';
import type { WorkerConfig } from './config.js';

export const DEFAULT_MODELS = {
  stt: { livekit: 'deepgram/nova-3', deepgram: 'nova-3', openai: 'gpt-4o-mini-transcribe', gemini: 'gemini-transcribe-live-1' },
  tts: { livekit: 'cartesia/sonic-3', cartesia: 'sonic-3', elevenlabs: 'eleven_flash_v2_5', openai: 'gpt-4o-mini-tts' },
} as const;

type TurnDetector = NonNullable<NonNullable<ConstructorParameters<typeof voice.AgentSession>[0]>['turnHandling']>['turnDetection'];

export function buildStt(config: WorkerConfig['stt'], language: string): sttTypes.STT {
  switch (config.provider) {
    case 'deepgram':
      return new deepgram.STT({ model: config.model ?? DEFAULT_MODELS.stt.deepgram, language });
    case 'openai':
      return new openai.STT({ model: config.model ?? DEFAULT_MODELS.stt.openai, language });
    case 'gemini':
      // Gemini Transcribe Live over the Gemini Live API with an API key (not
      // Vertex / Cloud Speech). The plugin streams interim and final
      // transcripts and reconnects when a session hits its duration limit.
      // The Live API has no `store` flag; sessions are not stored for reuse.
      return new google.beta.GeminiSTT({
        model: config.model ?? DEFAULT_MODELS.stt.gemini,
        language,
        customVocabulary: config.vocabulary,
        apiKey: config.apiKey,
        vertexai: false,
        sampleRate: 16000,
      });
    case 'livekit':
    default:
      return new inference.STT({ model: config.model ?? DEFAULT_MODELS.stt.livekit, language });
  }
}

export function buildTts(config: WorkerConfig['tts']): ttsTypes.TTS {
  switch (config.provider) {
    case 'cartesia':
      return new cartesia.TTS({
        model: config.model ?? DEFAULT_MODELS.tts.cartesia,
        ...(config.voice ? { voice: config.voice } : {}),
      });
    case 'elevenlabs':
      return new elevenlabs.TTS({
        model: config.model ?? DEFAULT_MODELS.tts.elevenlabs,
        ...(config.voice ? { voiceId: config.voice } : {}),
      });
    case 'openai':
      return new openai.TTS({
        model: config.model ?? DEFAULT_MODELS.tts.openai,
        ...(config.voice ? { voice: config.voice as openai.TTSVoices } : {}),
      });
    case 'livekit':
    default:
      return new inference.TTS({
        model: config.model ?? DEFAULT_MODELS.tts.livekit,
        ...(config.voice ? { voice: config.voice } : {}),
      });
  }
}

/**
 * End-of-turn detection. `audio` is LiveKit's audio end-of-turn model, which
 * 1.12 recommends over the deprecated text detectors in
 * @livekit/agents-plugin-livekit (not installed: it pulls in Transformers.js
 * and an unpatched sharp). `vad` ends the turn on silence alone.
 */
export function buildTurnDetector(kind: WorkerConfig['turnDetector']): TurnDetector {
  return kind === 'vad' ? 'vad' : new inference.TurnDetector();
}
