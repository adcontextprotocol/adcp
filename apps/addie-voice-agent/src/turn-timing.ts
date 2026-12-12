/**
 * Per-turn latency, derived from the MetricsReport that LiveKit Agents
 * attaches to each conversation item (values in seconds). Pure, so the math
 * is unit-tested without a room.
 *
 * All durations are measured from the moment the user stopped speaking:
 *   eos_to_stt_final_ms      STT final transcript available
 *   eos_to_turn_end_ms       turn detector committed the end of turn
 *   eos_to_first_token_ms    first token from Addie's endpoint
 *   eos_to_first_audio_ms    first TTS audio forwarded to the avatar
 *   total_ms                 avatar (or room) started playing Addie's reply
 */
export interface TurnMetricsReport {
  startedSpeakingAt?: number;
  stoppedSpeakingAt?: number;
  transcriptionDelay?: number;
  endOfTurnDelay?: number;
  onUserTurnCompletedDelay?: number;
  llmNodeTtft?: number;
  ttsNodeTtfb?: number;
  playbackLatency?: number;
  e2eLatency?: number;
}

export interface TimedItem {
  role: string;
  interrupted?: boolean;
  metrics?: TurnMetricsReport;
}

export interface TurnTiming {
  turn: number;
  interrupted: boolean;
  eos_to_stt_final_ms?: number;
  eos_to_turn_end_ms?: number;
  eos_to_first_token_ms?: number;
  eos_to_first_audio_ms?: number;
  total_ms?: number;
  llm_ttft_ms?: number;
  tts_ttfb_ms?: number;
  playback_latency_ms?: number;
}

const ms = (seconds: number | undefined): number | undefined =>
  typeof seconds === 'number' && Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined;

export class TurnTimingTracker {
  private pendingUser: TurnMetricsReport | null = null;
  private turns = 0;

  /**
   * Feed every conversation item. Returns a timing record when an assistant
   * reply completes a user turn; greetings and other unprompted speech
   * return null.
   */
  observe(item: TimedItem): TurnTiming | null {
    if (item.role === 'user') {
      this.pendingUser = item.metrics ?? {};
      return null;
    }
    if (item.role !== 'assistant' || !this.pendingUser) return null;
    const user = this.pendingUser;
    this.pendingUser = null;
    const assistant = item.metrics ?? {};
    this.turns += 1;

    const turnEnd = (user.endOfTurnDelay ?? 0) + (user.onUserTurnCompletedDelay ?? 0);
    const firstToken = assistant.llmNodeTtft !== undefined && user.endOfTurnDelay !== undefined
      ? turnEnd + assistant.llmNodeTtft
      : undefined;
    let firstAudio: number | undefined;
    if (assistant.e2eLatency !== undefined && assistant.playbackLatency !== undefined) {
      firstAudio = assistant.e2eLatency - assistant.playbackLatency;
    } else if (firstToken !== undefined && assistant.ttsNodeTtfb !== undefined) {
      firstAudio = firstToken + assistant.ttsNodeTtfb;
    }

    return {
      turn: this.turns,
      interrupted: item.interrupted === true,
      eos_to_stt_final_ms: ms(user.transcriptionDelay),
      eos_to_turn_end_ms: ms(user.endOfTurnDelay),
      eos_to_first_token_ms: ms(firstToken),
      eos_to_first_audio_ms: ms(firstAudio),
      total_ms: ms(assistant.e2eLatency),
      llm_ttft_ms: ms(assistant.llmNodeTtft),
      tts_ttfb_ms: ms(assistant.ttsNodeTtfb),
      playback_latency_ms: ms(assistant.playbackLatency),
    };
  }
}
