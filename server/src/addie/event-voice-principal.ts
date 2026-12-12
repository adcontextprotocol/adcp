/**
 * The public guest principal that every event voice session runs as.
 *
 * An event session (for example a community livestream where several people
 * talk to Addie on one call) is created by an admin, but no turn in it runs
 * with the admin's authority or any member's. Its thread, transcript, tool
 * surface and cost scope all belong to this one dedicated principal.
 *
 * This module has no imports so the token verifier and the session factory
 * can both depend on it without a cycle.
 */

/** Thread `user_id` for every event session. Never a WorkOS or Slack id. */
export const EVENT_GUEST_PRINCIPAL_ID = 'addie-event-guest';

/** Thread `user_type` for event sessions: a public guest, not a member. */
export const EVENT_GUEST_USER_TYPE = 'anonymous' as const;

/** Speaker label stored on event transcript turns in place of any member name. */
export const EVENT_GUEST_DISPLAY_NAME = 'Event guest';

/** Cost scopes for event sessions use this prefix plus the thread id. */
export const EVENT_SESSION_COST_SCOPE_PREFIX = 'event-session:';

export type VoiceSessionMode = 'member' | 'event';

/** Server-written thread marker. Its presence is what marks an event transcript. */
export interface EventVoiceSessionMarker {
  version: 1;
  mode: 'event';
  event_id: string;
  label: string;
  transport: string;
  created_at: string;
}

const EVENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Read the event marker from persisted thread context, or null when absent or malformed. */
export function readEventVoiceSessionMarker(context: unknown): EventVoiceSessionMarker | null {
  if (!context || typeof context !== 'object') return null;
  const marker = (context as { event_session?: unknown }).event_session;
  if (!marker || typeof marker !== 'object') return null;
  const value = marker as Partial<EventVoiceSessionMarker>;
  if (value.version !== 1
    || value.mode !== 'event'
    || typeof value.event_id !== 'string' || !EVENT_ID_PATTERN.test(value.event_id)
    || typeof value.label !== 'string'
    || typeof value.transport !== 'string'
    || typeof value.created_at !== 'string') {
    return null;
  }
  return value as EventVoiceSessionMarker;
}

/** True when any event marker key is present, even a malformed one. */
export function hasEventVoiceSessionKey(context: unknown): boolean {
  return !!context && typeof context === 'object'
    && Object.hasOwn(context as object, 'event_session');
}
