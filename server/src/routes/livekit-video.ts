/**
 * Experimental LiveKit pipeline for /video/lab (admin only).
 *
 * The browser joins a LiveKit room; a LiveKit Agents worker
 * (apps/addie-voice-agent) is explicitly dispatched into it with the same
 * signed voice-session capability the Tavus path hands to Tavus. The worker
 * calls POST /api/addie/v1/chat/completions, so auth, cost caps, transcripts
 * and routing stay in the existing endpoint.
 *
 * Inert until LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET are set.
 * The Tavus routes in ./tavus.ts are untouched by this module.
 */
import { Router, type Request, type Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { v4 as uuidv4 } from 'uuid';
import { createLogger } from '../logger.js';
import { optionalAuth } from '../middleware/auth.js';
import { CachedPostgresStore } from '../middleware/pg-rate-limit-store.js';
import { getThreadService } from '../addie/thread-service.js';
import {
  bindEventVoiceSessionProvider,
  createEventVoiceSession,
  EventBriefingInvalidError,
  parseEventBriefing,
} from '../addie/event-voice-session.js';
import {
  EVENT_GUEST_PRINCIPAL_ID,
  EVENT_GUEST_USER_TYPE,
  readEventVoiceSessionMarker,
} from '../addie/event-voice-principal.js';
import { isAuthenticatedUserAAOAdmin } from '../addie/admin-status-lookup.js';
import { respondToAdminAuthorizationError } from '../auth/admin-authorization-response.js';
import {
  captureVoiceAuthorization,
  issueVoiceCallbackBinding,
  isVoiceSessionOwner,
  persistVoiceCallbackBinding,
  VoiceAuthorizationUnavailableError,
} from '../addie/voice-authorization.js';
import {
  boundedTrimmedTavusSetting,
  createTavusSessionGuidance,
  isTavusEventSessionConfigured,
  sanitizeTavusDisplayName,
  TAVUS_SETTING_LIMITS,
} from '../services/tavus-conversational-context.js';
import {
  createLiveKitLabApi,
  liveKitClientUrl,
  readLiveKitLabConfig,
  redactSecrets,
  resolveRtmpDestination,
  type EgressLayout,
  type LiveKitLabApi,
  type DispatchMetadata,
  type LiveKitLabConfig,
} from '../services/livekit-lab.js';

const logger = createLogger('livekit-video-routes');

const CONVERSATION_NAME_PATTERN = /^addie-[0-9a-f-]{36}$/;
const EGRESS_ID_PATTERN = /^EG_[A-Za-z0-9]{4,64}$/;
const EGRESS_LAYOUTS: readonly EgressLayout[] = ['speaker', 'grid', 'single-speaker'];
const DEFAULT_MAX_DURATION_SEC = 25 * 60;
/** Event (guest) sessions default to 15 minutes, matching the Tavus Builder plan's call cap. */
export const LIVEKIT_EVENT_DEFAULT_DURATION_SEC = 15 * 60;

type SessionUser = NonNullable<Request['user']>;

/**
 * The provider-neutral half of a voice session: the Addie thread, its
 * persisted authorization provenance, and the signed callback capability.
 */
export interface PreparedVoiceSession {
  threadId: string;
  conversationName: string;
  displayName: string;
  greeting: string;
  maxDurationSec: number;
  language?: string;
  callback: ReturnType<typeof issueVoiceCallbackBinding>;
}

/**
 * Seam for the reusable session-creation function (e.g. an admin-created
 * guest "event session"). A replacement must create a `video` thread whose
 * external_id is `conversationName` and issue its callback binding.
 */
export type VoiceSessionFactory = (input: {
  user: SessionUser;
  body: unknown;
  provider: 'livekit';
}) => Promise<PreparedVoiceSession>;

/** Mirrors the Tavus session route's thread + capability creation. */
export const prepareLabVoiceSession: VoiceSessionFactory = async ({ user, body, provider }) => {
  const settings = (body && typeof body === 'object' ? body : {}) as {
    greeting?: unknown;
    extraContext?: unknown;
    maxDurationSec?: unknown;
    language?: unknown;
    disableFillers?: unknown;
  };
  const conversationName = `addie-${uuidv4()}`;
  const rawDisplayName = [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email;
  const displayName = sanitizeTavusDisplayName(rawDisplayName);
  const greeting = boundedTrimmedTavusSetting(settings.greeting, TAVUS_SETTING_LIMITS.greeting)
    || `Hi ${displayName.split(' ')[0]}, I'm Addie! How can I help you today?`;
  const maxDurationSec = typeof settings.maxDurationSec === 'number' && Number.isFinite(settings.maxDurationSec)
    ? Math.max(60, Math.min(7200, Math.round(settings.maxDurationSec)))
    : DEFAULT_MAX_DURATION_SEC;
  const language = typeof settings.language === 'string' && /^[a-z]{3,20}$/.test(settings.language)
    ? settings.language
    : undefined;
  const sessionGuidance = createTavusSessionGuidance(settings.extraContext);

  const threadContext: Record<string, unknown> = {
    voice_provider: provider,
    voice_authorization: await captureVoiceAuthorization(user),
  };
  if (settings.disableFillers === true) threadContext.disable_fillers = true;
  if (sessionGuidance) threadContext.video_session_guidance = sessionGuidance;

  const thread = await getThreadService().getOrCreateThread({
    channel: 'video',
    external_id: conversationName,
    user_type: 'workos',
    user_id: user.id,
    user_display_name: displayName,
    context: threadContext,
  });
  const callback = issueVoiceCallbackBinding(thread.thread_id, conversationName, maxDurationSec);
  await persistVoiceCallbackBinding(thread.thread_id, conversationName, callback.binding);
  return {
    threadId: thread.thread_id,
    conversationName,
    displayName,
    greeting,
    maxDurationSec,
    language,
    callback,
  };
};

const sessionRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  store: new CachedPostgresStore('livekit-session:'),
  keyGenerator: (req) => (req as Request & { user?: { id: string } }).user?.id || ipKeyGenerator(req.ip || ''),
  message: { error: 'Too many requests' },
  standardHeaders: true,
  legacyHeaders: false,
});

const controlRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  store: new CachedPostgresStore('livekit-control:'),
  keyGenerator: (req) => (req as Request & { user?: { id: string } }).user?.id || ipKeyGenerator(req.ip || ''),
  message: { error: 'Too many requests' },
  standardHeaders: true,
  legacyHeaders: false,
});

export interface LiveKitVideoRouterOptions {
  /** Test seam; production reads LIVEKIT_* from the environment per request. */
  readConfig?: () => LiveKitLabConfig | null;
  /** Test seam; production wraps livekit-server-sdk. */
  createApi?: (config: LiveKitLabConfig) => LiveKitLabApi;
  /** Pluggable thread + capability creation (see VoiceSessionFactory). */
  sessionFactory?: VoiceSessionFactory;
}

/**
 * Create the room, bind the session capability to it, dispatch the agent
 * with the capability in job metadata (agent only, never in the browser's
 * token) and mint the host's participant token. The binding commits before
 * dispatch so the worker's first callback verifies.
 */
async function launchRoom(api: LiveKitLabApi, config: LiveKitLabConfig, input: {
  roomName: string;
  bindRoom: () => Promise<void>;
  onRoomCreated: () => void;
  metadata: DispatchMetadata;
  participantName: string;
}): Promise<{ dispatchId: string; participantToken: string }> {
  await api.createRoom({ name: input.roomName, emptyTimeoutSec: 300, maxParticipants: 8 });
  input.onRoomCreated();
  await input.bindRoom();
  const { dispatchId } = await api.dispatchAgent({
    roomName: input.roomName,
    agentName: config.agentName,
    metadata: input.metadata,
  });
  const participantToken = await api.createParticipantToken({
    roomName: input.roomName,
    identity: `aao-${input.metadata.thread_id}`,
    name: input.participantName,
    ttlSec: input.metadata.max_duration_sec + 300,
  });
  return { dispatchId, participantToken };
}

export function createLiveKitVideoRouter(options: LiveKitVideoRouterOptions = {}): Router {
  const readConfig = options.readConfig ?? (() => readLiveKitLabConfig());
  const createApi = options.createApi ?? createLiveKitLabApi;
  const sessionFactory = options.sessionFactory ?? prepareLabVoiceSession;
  const router = Router();

  /**
   * Resolve the caller to an AAO admin. Answers the response itself (401,
   * 403, retryable 503) and returns null when the caller may not proceed.
   */
  const requireAdmin = async (req: Request, res: Response): Promise<SessionUser | null> => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return null;
    }
    try {
      if (!await isAuthenticatedUserAAOAdmin(req.user)) {
        res.status(403).json({ error: 'The LiveKit lab is limited to AgenticAdvertising.org admins.' });
        return null;
      }
    } catch (error) {
      if (respondToAdminAuthorizationError(error, res)) return null;
      throw error;
    }
    return req.user;
  };

  const requireConfig = (res: Response): LiveKitLabConfig | null => {
    const config = readConfig();
    if (!config) {
      res.status(503).json({ error: 'livekit_not_configured', message: 'The LiveKit pipeline is not configured on this server.' });
      return null;
    }
    return config;
  };

  // Feature probe for the lab page. Never errors: anyone who cannot use the
  // LiveKit mode simply sees it as unavailable.
  router.get('/status', optionalAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.user) return res.json({ available: false });
    const admin = await isAuthenticatedUserAAOAdmin(req.user).catch(() => false);
    if (!admin) return res.json({ available: false });
    const configured = readConfig() !== null;
    // The lab page also offers the Tavus guest session from this admin-only
    // answer; the event route itself still enforces requireAdmin.
    return res.json({
      available: configured,
      configured,
      ...(isTavusEventSessionConfigured() ? { tavus_event_session: true } : {}),
    });
  });

  router.post('/session', optionalAuth, sessionRateLimiter, async (req, res) => {
    const user = await requireAdmin(req, res);
    if (!user) return;
    const config = requireConfig(res);
    if (!config) return;

    let prepared: PreparedVoiceSession | null = null;
    let roomCreated = false;
    let api: LiveKitLabApi;
    try {
      api = createApi(config);
    } catch (error) {
      logger.error({ errorName: (error as Error)?.name }, 'LiveKit: client construction failed');
      return res.status(503).json({ error: 'livekit_not_configured' });
    }
    try {
      prepared = await sessionFactory({ user, body: req.body, provider: 'livekit' });
      const roomName = prepared.conversationName;

      const callback = prepared.callback;
      const { dispatchId, participantToken } = await launchRoom(api, config, {
        roomName,
        // The provider conversation id is the room name.
        bindRoom: () => persistVoiceCallbackBinding(prepared!.threadId, roomName, callback.binding, roomName),
        onRoomCreated: () => { roomCreated = true; },
        metadata: {
          version: 1,
          voice_session: callback.token,
          conversation_id: roomName,
          thread_id: prepared.threadId,
          display_name: prepared.displayName,
          greeting: prepared.greeting,
          max_duration_sec: prepared.maxDurationSec,
          session_mode: 'member',
          ...(prepared.language ? { language: prepared.language } : {}),
        },
        participantName: prepared.displayName,
      });

      logger.info({ conversationName: roomName, threadId: prepared.threadId, dispatchId }, 'LiveKit: lab session created');
      return res.json({
        server_url: liveKitClientUrl(config.url),
        participant_token: participantToken,
        conversation_id: roomName,
        thread_id: prepared.threadId,
        display_name: prepared.displayName,
        max_duration_sec: prepared.maxDurationSec,
      });
    } catch (error) {
      if (prepared) {
        await persistVoiceCallbackBinding(prepared.threadId, prepared.conversationName, null).catch(() => undefined);
        if (roomCreated) await api.deleteRoom(prepared.conversationName).catch(() => undefined);
      }
      if (error instanceof VoiceAuthorizationUnavailableError) {
        res.setHeader('Retry-After', '5');
        return res.status(503).json({ error: error.code, message: 'Voice authorization is temporarily unavailable. Please try again.' });
      }
      // Provider errors are logged by class only; messages can carry request data.
      logger.error({ errorName: (error as Error)?.name, conversationName: prepared?.conversationName }, 'LiveKit: lab session creation failed');
      return res.status(502).json({ error: 'Failed to create LiveKit session' });
    }
  });

  // A LiveKit party/recording session in which every turn runs as the
  // public event guest (#9502): knowledge-only tools, no member context, no
  // router, the event cost scope. The mode is fixed by the token's signing
  // domain; nothing the browser sends can select or clear it later.
  router.post('/event-session', optionalAuth, sessionRateLimiter, async (req, res) => {
    const user = await requireAdmin(req, res);
    if (!user) return;
    const config = requireConfig(res);
    if (!config) return;
    const body = (req.body ?? {}) as { label?: unknown; greeting?: unknown; extraContext?: unknown; maxDurationSec?: unknown; briefing?: unknown };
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
    const sessionGuidance = createTavusSessionGuidance(body.extraContext);

    let api: LiveKitLabApi;
    try {
      api = createApi(config);
    } catch (error) {
      logger.error({ errorName: (error as Error)?.name }, 'LiveKit: client construction failed');
      return res.status(503).json({ error: 'livekit_not_configured' });
    }
    let session: Awaited<ReturnType<typeof createEventVoiceSession>> | null = null;
    let roomCreated = false;
    try {
      session = await createEventVoiceSession({
        transport: 'livekit',
        label: body.label,
        briefing,
        // 15 minutes unless the admin asks for more; the factory caps it at the event limit.
        maxDurationSeconds: typeof body.maxDurationSec === 'number' ? body.maxDurationSec : LIVEKIT_EVENT_DEFAULT_DURATION_SEC,
        context: {
          voice_provider: 'livekit',
          ...(sessionGuidance ? { video_session_guidance: sessionGuidance } : {}),
        },
      });
      const eventSession = session;
      const roomName = eventSession.externalId;
      const { dispatchId, participantToken } = await launchRoom(api, config, {
        roomName,
        bindRoom: () => bindEventVoiceSessionProvider(eventSession, roomName),
        onRoomCreated: () => { roomCreated = true; },
        metadata: {
          version: 1,
          voice_session: eventSession.token,
          conversation_id: roomName,
          thread_id: eventSession.thread.thread_id,
          display_name: '',
          greeting,
          max_duration_sec: eventSession.maxDurationSeconds,
          session_mode: 'event',
        },
        participantName: 'Event host',
      });
      // Who started it is an operational fact for logs only (as for Tavus events).
      logger.info({
        conversationName: roomName,
        threadId: eventSession.thread.thread_id,
        eventId: eventSession.marker.event_id,
        createdBy: user.id,
        dispatchId,
        maxDurationSeconds: eventSession.maxDurationSeconds,
      }, 'LiveKit: event session created');
      return res.json({
        mode: 'event',
        server_url: liveKitClientUrl(config.url),
        participant_token: participantToken,
        conversation_id: roomName,
        thread_id: eventSession.thread.thread_id,
        event_id: eventSession.marker.event_id,
        label: eventSession.marker.label,
        max_duration_sec: eventSession.maxDurationSeconds,
      });
    } catch (error) {
      if (session) {
        await persistVoiceCallbackBinding(session.thread.thread_id, session.externalId, null).catch(() => undefined);
        if (roomCreated) await api.deleteRoom(session.externalId).catch(() => undefined);
      }
      if (error instanceof VoiceAuthorizationUnavailableError) {
        res.setHeader('Retry-After', '5');
        return res.status(503).json({ error: error.code, message: 'Voice authorization is temporarily unavailable. Please try again.' });
      }
      logger.error({ errorName: (error as Error)?.name, conversationName: session?.externalId }, 'LiveKit: event session creation failed');
      return res.status(502).json({ error: 'Failed to create LiveKit session' });
    }
  });

  router.post('/session/:conversationName/end', optionalAuth, controlRateLimiter, async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    const config = requireConfig(res);
    if (!config) return;
    const conversationName = String(req.params.conversationName);
    if (!CONVERSATION_NAME_PATTERN.test(conversationName)) {
      return res.status(400).json({ error: 'Invalid conversation id' });
    }
    const thread = await getThreadService().getThreadByExternalId('video', conversationName).catch(() => null);
    if (!thread || thread.context?.voice_provider !== 'livekit') {
      return res.status(404).json({ error: 'Conversation not found' });
    }
    if (!isVoiceSessionOwner(thread.context?.voice_authorization, req.user)) {
      try {
        if (!await isAuthenticatedUserAAOAdmin(req.user)) return res.status(403).json({ error: 'Forbidden' });
      } catch (error) {
        if (respondToAdminAuthorizationError(error, res)) return;
        throw error;
      }
    }
    // Revoke the callback capability before tearing down the room so a
    // lingering worker cannot keep calling Addie for this session.
    try {
      await persistVoiceCallbackBinding(thread.thread_id, thread.external_id, null);
    } catch {
      res.setHeader('Retry-After', '5');
      return res.status(503).json({ error: 'voice_authorization_unavailable' });
    }
    try {
      await createApi(config).deleteRoom(conversationName);
    } catch (error) {
      // A room that already emptied out is fine; the capability is revoked.
      logger.warn({ errorName: (error as Error)?.name, conversationName }, 'LiveKit: room delete failed');
      return res.json({ ended: false, reason: 'not_active' });
    }
    logger.info({ conversationName }, 'LiveKit: lab session ended');
    return res.json({ ended: true });
  });

  /**
   * Load the LiveKit lab thread for a room and require that the caller owns
   * it. Answers the response itself and returns null otherwise.
   */
  const loadOwnedLiveKitThread = async (res: Response, user: SessionUser, roomName: unknown) => {
    if (typeof roomName !== 'string' || !CONVERSATION_NAME_PATTERN.test(roomName)) {
      res.status(400).json({ error: 'Invalid conversation id' });
      return null;
    }
    const thread = await getThreadService().getThreadByExternalId('video', roomName).catch(() => null);
    if (!thread || thread.context?.voice_provider !== 'livekit') {
      res.status(404).json({ error: 'Conversation not found' });
      return null;
    }
    // Event (guest) sessions belong to no member, so any admin may stream
    // them; the egress routes are admin-only before this point.
    // Same test as resolveVoiceCallback: guest-owned with a valid server marker.
    const eventSession = thread.user_type === EVENT_GUEST_USER_TYPE
      && thread.user_id === EVENT_GUEST_PRINCIPAL_ID
      && readEventVoiceSessionMarker(thread.context) !== null;
    if (!eventSession && !isVoiceSessionOwner(thread.context?.voice_authorization, user)) {
      res.status(403).json({ error: 'Only the admin who started this call can stream it.' });
      return null;
    }
    return thread;
  };

  const recordedEgressIds = (context: Record<string, unknown> | null | undefined): string[] => {
    const ids = context?.livekit_egress_ids;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  };

  // RTMP egress (e.g. LinkedIn Live / YouTube). Admin only, and only for a
  // LiveKit lab call the caller started. The ingest URL and stream key are
  // secrets: never logged, never returned.
  router.post('/egress', optionalAuth, controlRateLimiter, async (req, res) => {
    const user = await requireAdmin(req, res);
    if (!user) return;
    const config = requireConfig(res);
    if (!config) return;
    const body = (req.body ?? {}) as { conversation_id?: unknown; stream_url?: unknown; stream_key?: unknown; layout?: unknown };
    const thread = await loadOwnedLiveKitThread(res, user, body.conversation_id);
    if (!thread) return;
    const roomName = thread.external_id;
    const layout: EgressLayout = EGRESS_LAYOUTS.includes(body.layout as EgressLayout)
      ? body.layout as EgressLayout
      : 'speaker';
    const destination = resolveRtmpDestination({ requestUrl: body.stream_url, requestKey: body.stream_key });
    if (!destination.ok) return res.status(400).json({ error: destination.reason });
    const api = createApi(config);
    let started: { egressId: string; status: string };
    try {
      started = await api.startRtmpEgress({ roomName, rtmpUrl: destination.rtmpUrl, layout });
    } catch (error) {
      const message = error instanceof Error ? redactSecrets(error.message, destination.secrets) : 'unknown';
      logger.error({ errorName: (error as Error)?.name, message, conversationName: roomName }, 'LiveKit: RTMP egress start failed');
      return res.status(502).json({ error: 'Failed to start stream' });
    }
    try {
      // Stop may only act on egresses recorded here.
      await getThreadService().patchThreadContext(thread.thread_id, {
        livekit_egress_ids: [...recordedEgressIds(thread.context), started.egressId],
      });
    } catch {
      await api.stopEgress(started.egressId).catch(() => undefined);
      logger.error({ conversationName: roomName, egressId: started.egressId }, 'LiveKit: could not record egress; stopped it');
      return res.status(503).json({ error: 'Failed to start stream' });
    }
    logger.info({ conversationName: roomName, egressId: started.egressId, layout, adminUserId: user.id }, 'LiveKit: RTMP egress started');
    return res.json({ egress_id: started.egressId, status: started.status });
  });

  router.post('/egress/:egressId/stop', optionalAuth, controlRateLimiter, async (req, res) => {
    const user = await requireAdmin(req, res);
    if (!user) return;
    const config = requireConfig(res);
    if (!config) return;
    const egressId = String(req.params.egressId);
    if (!EGRESS_ID_PATTERN.test(egressId)) return res.status(400).json({ error: 'Invalid egress id' });
    const thread = await loadOwnedLiveKitThread(res, user, (req.body ?? {}).conversation_id);
    if (!thread) return;
    const recorded = recordedEgressIds(thread.context);
    if (!recorded.includes(egressId)) return res.status(404).json({ error: 'Stream not found for this call' });
    try {
      const stopped = await createApi(config).stopEgress(egressId);
      await getThreadService().patchThreadContext(thread.thread_id, {
        livekit_egress_ids: recorded.filter((id) => id !== egressId),
      }).catch(() => undefined);
      logger.info({ egressId, adminUserId: user.id }, 'LiveKit: RTMP egress stopped');
      return res.json({ egress_id: stopped.egressId, status: stopped.status });
    } catch (error) {
      // Stop errors can echo egress info, including the destination.
      logger.error({ errorName: (error as Error)?.name, egressId }, 'LiveKit: RTMP egress stop failed');
      return res.status(502).json({ error: 'Failed to stop stream' });
    }
  });

  return router;
}
