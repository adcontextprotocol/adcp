/**
 * Dispatch metadata written by the server's POST /api/addie/video/lab/livekit/session
 * (server/src/routes/livekit-video.ts). Job metadata reaches the agent only;
 * it is never part of the browser's participant token.
 */
export interface AddieJobMetadata {
  voiceSession: string;
  conversationId: string;
  threadId: string;
  displayName: string;
  greeting: string;
  /** Session lifetime the server granted; the worker ends the call after it. */
  maxDurationSec: number;
  /**
   * Informational only (logs). The server enforces the mode on every turn
   * from the capability's signing domain; the worker never relies on this.
   */
  sessionMode: 'member' | 'event';
  language?: string;
}

export const DEFAULT_MAX_DURATION_SEC = 25 * 60;

const VOICE_SESSION_PATTERN = /^[A-Za-z0-9_.-]{1,1024}$/;
const CONVERSATION_PATTERN = /^addie-[0-9a-f-]{36}$/;

export function parseJobMetadata(raw: string | undefined): AddieJobMetadata | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return null;
  const { voice_session, conversation_id, thread_id, display_name, greeting, language, max_duration_sec, session_mode } = record;
  if (typeof voice_session !== 'string' || !VOICE_SESSION_PATTERN.test(voice_session)) return null;
  if (typeof conversation_id !== 'string' || !CONVERSATION_PATTERN.test(conversation_id)) return null;
  if (typeof thread_id !== 'string' || !/^[0-9a-f-]{36}$/.test(thread_id)) return null;
  return {
    voiceSession: voice_session,
    conversationId: conversation_id,
    threadId: thread_id,
    displayName: typeof display_name === 'string' ? display_name.slice(0, 200) : '',
    greeting: typeof greeting === 'string' && greeting.trim() ? greeting.slice(0, 500) : "Hi, I'm Addie! How can I help you today?",
    maxDurationSec: typeof max_duration_sec === 'number' && Number.isFinite(max_duration_sec)
      ? Math.max(60, Math.min(7200, Math.round(max_duration_sec)))
      : DEFAULT_MAX_DURATION_SEC,
    sessionMode: session_mode === 'event' ? 'event' : 'member',
    language: typeof language === 'string' && /^[a-z]{3,20}$/.test(language) ? language : undefined,
  };
}
