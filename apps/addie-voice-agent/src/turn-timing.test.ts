import { describe, expect, it } from 'vitest';
import { TurnTimingTracker } from './turn-timing.js';

describe('TurnTimingTracker', () => {
  it('ignores the greeting and reports each answered user turn from end of speech', () => {
    const tracker = new TurnTimingTracker();
    expect(tracker.observe({ role: 'assistant', metrics: { ttsNodeTtfb: 0.2 } })).toBeNull();
    expect(tracker.observe({
      role: 'user',
      metrics: { stoppedSpeakingAt: 100, transcriptionDelay: 0.18, endOfTurnDelay: 0.42, onUserTurnCompletedDelay: 0.01 },
    })).toBeNull();

    expect(tracker.observe({
      role: 'assistant',
      metrics: { llmNodeTtft: 0.65, ttsNodeTtfb: 0.21, playbackLatency: 0.35, e2eLatency: 1.71 },
    })).toEqual({
      turn: 1,
      interrupted: false,
      eos_to_stt_final_ms: 180,
      eos_to_turn_end_ms: 420,
      eos_to_first_token_ms: 1080,
      eos_to_first_audio_ms: 1360,
      total_ms: 1710,
      llm_ttft_ms: 650,
      tts_ttfb_ms: 210,
      playback_latency_ms: 350,
    });
  });

  it('estimates first audio from TTFT + TTFB when playback timing is missing', () => {
    const tracker = new TurnTimingTracker();
    tracker.observe({ role: 'user', metrics: { transcriptionDelay: 0.2, endOfTurnDelay: 0.5 } });
    const turn = tracker.observe({ role: 'assistant', interrupted: true, metrics: { llmNodeTtft: 0.7, ttsNodeTtfb: 0.3 } });
    expect(turn).toMatchObject({
      turn: 1,
      interrupted: true,
      eos_to_first_token_ms: 1200,
      eos_to_first_audio_ms: 1500,
      total_ms: undefined,
    });
  });

  it('pairs each reply with only one user turn', () => {
    const tracker = new TurnTimingTracker();
    tracker.observe({ role: 'user', metrics: {} });
    expect(tracker.observe({ role: 'assistant', metrics: {} })?.turn).toBe(1);
    expect(tracker.observe({ role: 'assistant', metrics: {} })).toBeNull();
  });
});
