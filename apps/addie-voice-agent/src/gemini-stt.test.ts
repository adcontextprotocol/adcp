/**
 * The Gemini Transcribe Live STT as the worker builds it, against a mocked
 * Gemini Live API session: interim and final transcripts, a reconnect when a
 * session hits its duration limit, and abort.
 */
import { initializeLogger, stt } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildStt } from './providers.js';
import { ADDIE_VOCABULARY } from './vocabulary.js';

type LiveMessage = { serverContent: Record<string, unknown> };
type Script = { messages: LiveMessage[]; close: { code: number; reason: string } | 'hold' };

const live = vi.hoisted(() => ({
  scripts: [] as Script[],
  clientOptions: [] as unknown[],
  connects: [] as Array<{ model: string; config: Record<string, unknown> }>,
  sent: 0,
  sessionClose: vi.fn(),
}));

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  return {
    ...actual,
    GoogleGenAI: class {
      live = {
        connect: async ({ model, config, callbacks }: {
          model: string;
          config: Record<string, unknown>;
          callbacks: { onopen(): void; onmessage(m: unknown): void; onclose(e: { code: number; reason: string }): void };
        }) => {
          live.connects.push({ model, config });
          const script = live.scripts.shift() ?? { messages: [], close: { code: 1000, reason: '' } };
          callbacks.onopen();
          setTimeout(() => {
            for (const message of script.messages) callbacks.onmessage(message);
            if (script.close !== 'hold') callbacks.onclose(script.close);
          }, 5);
          return { sendRealtimeInput: () => { live.sent += 1; }, close: live.sessionClose };
        },
      };
      constructor(options: unknown) {
        live.clientOptions.push(options);
      }
    },
  };
});

const geminiConfig = {
  provider: 'gemini' as const,
  apiKey: 'test-gemini-key',
  vocabulary: [...ADDIE_VOCABULARY],
};
const fastRetry = { maxRetry: 3, retryIntervalMs: 0, timeoutMs: 10_000 };

function frame(samples = 160) {
  return new AudioFrame(new Int16Array(samples), 16_000, 1, samples);
}
const texts = (events: stt.SpeechEvent[], type: stt.SpeechEventType) =>
  events.filter((e) => e.type === type).map((e) => e.alternatives?.[0]?.text);

describe('Gemini Transcribe Live STT (mocked Live API)', () => {
  beforeAll(() => initializeLogger({ pretty: false, level: 'error' }));
  beforeEach(() => {
    live.scripts = [];
    live.clientOptions.length = 0;
    live.connects.length = 0;
    live.sent = 0;
    live.sessionClose.mockReset();
  });

  it('connects with the API key, model, language and AdCP vocabulary and streams interim then final text', async () => {
    live.scripts = [{
      messages: [
        { serverContent: { interimInputTranscription: { text: 'What is' } } },
        { serverContent: { interimInputTranscription: { text: 'What is AdCP' } } },
        { serverContent: { inputTranscription: { text: 'What is AdCP?' } } },
        { serverContent: { turnComplete: true } },
      ],
      close: { code: 1000, reason: '' },
    }];
    const stream = buildStt(geminiConfig, 'en-US').stream({ connOptions: fastRetry });
    stream.pushFrame(frame());
    stream.endInput();
    const events: stt.SpeechEvent[] = [];
    for await (const event of stream) events.push(event);

    expect(texts(events, stt.SpeechEventType.INTERIM_TRANSCRIPT)).toEqual(['What is', 'What is AdCP']);
    expect(texts(events, stt.SpeechEventType.FINAL_TRANSCRIPT)).toEqual(['What is AdCP?']);
    expect(live.sent).toBeGreaterThan(0);
    expect(live.clientOptions).toEqual([expect.objectContaining({ apiKey: 'test-gemini-key' })]);
    expect(live.clientOptions[0]).not.toHaveProperty('enterprise');
    expect(live.connects).toHaveLength(1);
    expect(live.connects[0].model).toBe('gemini-transcribe-live-1');
    expect(live.connects[0].config.inputAudioTranscription).toMatchObject({
      languageCodes: ['en-US'],
      customVocabulary: expect.arrayContaining(['AdCP', 'AAO', 'AgenticAdvertising.org', 'Scope3', 'LiveKit', 'Tavus']),
    });
  });

  it('reconnects when a session reaches its duration limit and keeps transcribing', async () => {
    live.scripts = [
      {
        messages: [{ serverContent: { inputTranscription: { text: 'First turn before the limit.' } } }],
        close: { code: 1011, reason: 'GoAway: maximum session duration reached' },
      },
      {
        messages: [
          { serverContent: { interimInputTranscription: { text: 'Second' } } },
          { serverContent: { inputTranscription: { text: 'Second turn after reconnect.' } } },
        ],
        close: { code: 1000, reason: '' },
      },
    ];
    const stream = buildStt(geminiConfig, 'en-US').stream({ connOptions: fastRetry });
    stream.pushFrame(frame());
    const events: stt.SpeechEvent[] = [];
    const reader = (async () => { for await (const event of stream) events.push(event); })();
    await vi.waitFor(() => expect(live.connects).toHaveLength(2), { timeout: 5000 });
    stream.endInput();
    await reader;

    expect(texts(events, stt.SpeechEventType.FINAL_TRANSCRIPT)).toEqual([
      'First turn before the limit.',
      'Second turn after reconnect.',
    ]);
    expect(texts(events, stt.SpeechEventType.INTERIM_TRANSCRIPT)).toEqual(['Second']);
    expect(live.connects.every((c) => c.model === 'gemini-transcribe-live-1')).toBe(true);
  });

  it('closes the live session and ends quietly when the stream is aborted', async () => {
    live.scripts = [{ messages: [{ serverContent: { interimInputTranscription: { text: 'half a sen' } } }], close: 'hold' }];
    const stream = buildStt(geminiConfig, 'en-US').stream({ connOptions: fastRetry });
    stream.pushFrame(frame());
    const events: stt.SpeechEvent[] = [];
    const reader = (async () => { for await (const event of stream) events.push(event); })();
    await vi.waitFor(() => expect(texts(events, stt.SpeechEventType.INTERIM_TRANSCRIPT)).toEqual(['half a sen']));

    stream.close();
    await reader;
    await vi.waitFor(() => expect(live.sessionClose).toHaveBeenCalled());
    expect(texts(events, stt.SpeechEventType.FINAL_TRANSCRIPT)).toEqual([]);
    expect(live.connects).toHaveLength(1);
  });
});
