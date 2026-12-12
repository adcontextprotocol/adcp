/**
 * Admin-only creation of a Tavus event session: a live video call in which
 * every turn runs as the public event guest, never as the admin who started
 * it and never as any member. See `addie/event-voice-session.ts`.
 *
 * Mounted at /api/admin/addie/video:
 *   POST /api/admin/addie/video/event-session
 */
import { Router, type Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { createLogger } from '../logger.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { CachedPostgresStore } from '../middleware/pg-rate-limit-store.js';
import {
  bindEventVoiceSessionProvider,
  createEventVoiceSession,
  EventBriefingInvalidError,
  parseEventBriefing,
} from '../addie/event-voice-session.js';
import {
  persistVoiceCallbackBinding,
  VoiceAuthorizationUnavailableError,
} from '../addie/voice-authorization.js';
import {
  boundedTrimmedTavusSetting,
  createTavusSessionGuidance,
  escapeTavusContextText,
  resolveEventPersonaId,
  TAVUS_SETTING_LIMITS,
} from '../services/tavus-conversational-context.js';
import { tavusLanguagesForSetting } from './tavus.js';

const logger = createLogger('tavus-event-session');

/** Tavus counts the replica as a participant, so 2 is the floor. */
export const EVENT_MIN_PARTICIPANTS = 2;
export const EVENT_MAX_PARTICIPANTS = 20;
/** Always bound the room: an omitted value must not leave Tavus's default in force. */
export const EVENT_DEFAULT_PARTICIPANTS = 10;
/** Our Tavus plan (Builder) caps calls at 15 minutes, so that is the default; admins may ask for up to the event cap. */
export const TAVUS_EVENT_DEFAULT_DURATION_SEC = 900;
const TAVUS_CREATE_TIMEOUT_MS = 15_000;

const eventSessionRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  store: new CachedPostgresStore('tavus-event-session:'),
  keyGenerator: (req) => (req as Request & { user?: { id: string } }).user?.id || ipKeyGenerator(req.ip || ''),
  message: { error: 'Too many requests' },
  standardHeaders: true,
  legacyHeaders: false,
});

export { resolveEventPersonaId };

export function clampEventMaxParticipants(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return EVENT_DEFAULT_PARTICIPANTS;
  return Math.max(EVENT_MIN_PARTICIPANTS, Math.min(EVENT_MAX_PARTICIPANTS, Math.round(value)));
}

export function createTavusEventSessionRouter(): Router {
  const router = Router();

  router.post('/event-session', requireAuth, requireAdmin, eventSessionRateLimiter, async (req, res) => {
    const tavusApiKey = process.env.TAVUS_API_KEY;
    const { personaId, source: personaSource } = resolveEventPersonaId();
    if (!tavusApiKey || !personaId) {
      return res.status(503).json({ error: 'Video chat not configured' });
    }

    const body = (req.body ?? {}) as {
      label?: unknown;
      greeting?: unknown;
      extraContext?: unknown;
      maxDurationSec?: unknown;
      maxParticipants?: unknown;
      language?: unknown;
      briefing?: unknown;
    };
    let briefing: string | undefined;
    try {
      briefing = parseEventBriefing(body.briefing);
    } catch (error) {
      if (error instanceof EventBriefingInvalidError) {
        return res.status(400).json({ error: error.code, reason: error.reason });
      }
      throw error;
    }
    const greeting = boundedTrimmedTavusSetting(body.greeting, TAVUS_SETTING_LIMITS.greeting)
      || "Hi everyone, I'm Addie! Happy to be here.";
    // Same mapping as member sessions: the deprecated `language` becomes `languages`.
    const languages = tavusLanguagesForSetting(body.language);
    const maxParticipants = clampEventMaxParticipants(body.maxParticipants);
    // Admin guidance is still stored as caller guidance and reaches the model
    // only at user priority, adjacent to each spoken turn.
    const sessionGuidance = createTavusSessionGuidance(body.extraContext);

    let session: Awaited<ReturnType<typeof createEventVoiceSession>>;
    try {
      session = await createEventVoiceSession({
        transport: 'tavus',
        label: body.label,
        briefing,
        maxDurationSeconds: typeof body.maxDurationSec === 'number' ? body.maxDurationSec : TAVUS_EVENT_DEFAULT_DURATION_SEC,
        context: {
          persona_id: personaId,
          ...(sessionGuidance ? { video_session_guidance: sessionGuidance } : {}),
        },
      });
    } catch (err) {
      if (err instanceof VoiceAuthorizationUnavailableError) {
        res.setHeader('Retry-After', '5');
        return res.status(503).json({ error: err.code });
      }
      logger.error({ err }, 'Tavus event session: failed to create thread');
      return res.status(500).json({ error: 'Internal error' });
    }

    // Who created the event is an operational fact for logs, not part of the
    // public transcript, which never names a member.
    logger.info({
      threadId: session.thread.thread_id,
      eventId: session.marker.event_id,
      createdBy: req.user?.id ?? req.adminAccessMechanism ?? 'unknown',
      personaSource,
      maxDurationSeconds: session.maxDurationSeconds,
      maxParticipants,
    }, 'Tavus event session created');

    const conversationalContext =
      `[conductor:thread_id=${session.thread.thread_id}] ` +
      `This is a live public event (${escapeTavusContextText(session.marker.label)}) with several participants.` +
      `\n[conductor:voice_session=${session.token}]`;
    const tavusBody: Record<string, unknown> = {
      persona_id: personaId,
      conversation_name: session.externalId,
      custom_greeting: greeting,
      conversational_context: conversationalContext,
      max_participants: maxParticipants,
      properties: {
        max_call_duration: session.maxDurationSeconds,
        ...(languages ? { languages } : {}),
      },
    };

    let data: { conversation_url?: unknown; conversation_id?: unknown };
    try {
      const response = await fetch('https://tavusapi.com/v2/conversations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': tavusApiKey },
        body: JSON.stringify(tavusBody),
        // Bounded like the /end calls. On timeout the catch below revokes the
        // session token, so a late-created conversation cannot reach Addie.
        signal: AbortSignal.timeout(TAVUS_CREATE_TIMEOUT_MS),
      });
      if (!response.ok) {
        // Provider error bodies may echo the signed session capability.
        logger.error({ status: response.status }, 'Tavus event session: failed to create conversation');
        await persistVoiceCallbackBinding(session.thread.thread_id, session.externalId, null).catch(() => undefined);
        return res.status(502).json({ error: 'Failed to create video session' });
      }
      data = (await response.json()) as typeof data;
    } catch (err) {
      logger.error({ err }, 'Tavus event session: provider request failed');
      await persistVoiceCallbackBinding(session.thread.thread_id, session.externalId, null).catch(() => undefined);
      return res.status(502).json({ error: 'Failed to create video session' });
    }

    if (typeof data.conversation_id !== 'string' || !data.conversation_id
      || typeof data.conversation_url !== 'string' || !data.conversation_url) {
      await persistVoiceCallbackBinding(session.thread.thread_id, session.externalId, null).catch(() => undefined);
      return res.status(502).json({ error: 'Failed to create video session' });
    }
    const providerConversationId = data.conversation_id;
    try {
      await bindEventVoiceSessionProvider(session, providerConversationId);
    } catch {
      // Fail closed and release the billable provider session.
      await fetch(`https://tavusapi.com/v2/conversations/${encodeURIComponent(providerConversationId)}/end`, {
        method: 'POST', headers: { 'x-api-key': tavusApiKey }, signal: AbortSignal.timeout(5000),
      }).catch(() => undefined);
      res.setHeader('Retry-After', '5');
      return res.status(503).json({ error: 'voice_authorization_unavailable' });
    }

    return res.json({
      mode: 'event',
      conversation_url: data.conversation_url,
      conversation_id: session.externalId,
      thread_id: session.thread.thread_id,
      event_id: session.marker.event_id,
      label: session.marker.label,
      persona: personaSource,
      max_call_duration: session.maxDurationSeconds,
      max_participants: maxParticipants,
    });
  });

  return router;
}
