/**
 * Event voice sessions: an admin starts a live call (for example a community
 * livestream) and every turn in it runs as one public guest principal.
 *
 * Nothing here is Tavus-specific. A transport calls `createEventVoiceSession`
 * to get a thread, a signed session token and the guest principal, hands the
 * token to its media provider, then binds the provider's conversation id with
 * `bindEventVoiceSessionProvider` before admitting participants. The
 * chat-completions handler later learns the mode only from the token's
 * signature (see `resolveVoiceCallback`), never from request content.
 */
import { randomUUID } from 'node:crypto';
import type { RequestTools } from './claude-client.js';
import type { UserTier } from './claude-cost-tracker.js';
import { createKnowledgeToolHandlers, KNOWLEDGE_TOOLS } from './mcp/knowledge-search.js';
import { createSchemaToolHandlers, SCHEMA_TOOLS } from './mcp/schema-tools.js';
import { getThreadService, type Thread, type ThreadContext } from './thread-service.js';
import {
  EVENT_GUEST_DISPLAY_NAME,
  EVENT_GUEST_PRINCIPAL_ID,
  EVENT_GUEST_USER_TYPE,
  EVENT_SESSION_COST_SCOPE_PREFIX,
  type EventVoiceSessionMarker,
} from './event-voice-principal.js';
import {
  EVENT_VOICE_SESSION_MAX_DURATION_SECONDS,
  issueVoiceCallbackBinding,
  persistVoiceCallbackBinding,
} from './voice-authorization.js';

export {
  EVENT_GUEST_DISPLAY_NAME,
  EVENT_GUEST_PRINCIPAL_ID,
  EVENT_VOICE_SESSION_MAX_DURATION_SECONDS,
};

/**
 * The complete tool surface of an event session. Every name is a public,
 * read-only knowledge lookup: no member, directory, billing, admin,
 * scheduling, Slack-history, write or other side-effect tool. The surface is
 * derived from this list only, so a tool added elsewhere never reaches an
 * event session until it is added here. Handlers are built request-scoped in
 * anonymous mode (no user-submitted resources, no generated notes) and take
 * precedence over any global registration of the same name.
 */
export const EVENT_VOICE_ALLOWED_TOOL_NAMES: readonly string[] = Object.freeze([
  'search_docs',
  'get_doc',
  'search_repos',
  'search_resources',
  'get_recent_news',
  'get_schema',
  'list_schemas',
]);


export const EVENT_VOICE_DEFAULT_LABEL = 'Addie live event';
export const EVENT_VOICE_LABEL_MAX_LENGTH = 80;

/** The principal an event turn runs as. It carries no member or admin identity. */
export interface EventGuestPrincipal {
  readonly kind: 'event_guest';
  readonly id: typeof EVENT_GUEST_PRINCIPAL_ID;
  readonly displayName: typeof EVENT_GUEST_DISPLAY_NAME;
}

export const EVENT_GUEST_PRINCIPAL: EventGuestPrincipal = Object.freeze({
  kind: 'event_guest',
  id: EVENT_GUEST_PRINCIPAL_ID,
  displayName: EVENT_GUEST_DISPLAY_NAME,
});

export interface EventVoiceSession {
  thread: Thread;
  /** `addie-<uuid>`; the transport uses it as its conversation name. */
  externalId: string;
  /** Signed session capability. Give it only to the media provider, never to a participant or a log. */
  token: string;
  binding: ReturnType<typeof issueVoiceCallbackBinding>['binding'];
  principal: EventGuestPrincipal;
  maxDurationSeconds: number;
  marker: EventVoiceSessionMarker;
}

/** Collapse an admin-supplied label to one safe, bounded line. */
export function sanitizeEventLabel(value: unknown): string {
  if (typeof value !== 'string') return EVENT_VOICE_DEFAULT_LABEL;
  const normalized = value
    .slice(0, EVENT_VOICE_LABEL_MAX_LENGTH * 2)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/[\[\]<>{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, EVENT_VOICE_LABEL_MAX_LENGTH)
    .trim();
  return normalized || EVENT_VOICE_DEFAULT_LABEL;
}

/** Clamp a requested duration to [60s, 60min]; default is the full hour. */
export function clampEventMaxDurationSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return EVENT_VOICE_SESSION_MAX_DURATION_SECONDS;
  return Math.max(60, Math.min(EVENT_VOICE_SESSION_MAX_DURATION_SECONDS, Math.round(value)));
}

/**
 * Create the thread and signed capability for one event session. The thread
 * is owned by the public guest principal; the creating admin's identity is
 * not stored on it (the caller logs who created it instead).
 */
export async function createEventVoiceSession(input: {
  transport: string;
  label?: unknown;
  maxDurationSeconds?: unknown;
  /** Extra server-owned context (e.g. persona id, stored guidance). Cannot override the event marker. */
  context?: ThreadContext;
}): Promise<EventVoiceSession> {
  const externalId = `addie-${randomUUID()}`;
  const label = sanitizeEventLabel(input.label);
  const maxDurationSeconds = clampEventMaxDurationSeconds(input.maxDurationSeconds);
  const marker: EventVoiceSessionMarker = {
    version: 1,
    mode: 'event',
    event_id: randomUUID(),
    label,
    transport: input.transport,
    created_at: new Date().toISOString(),
  };
  const context: ThreadContext = { ...(input.context ?? {}), event_session: marker };
  // Never let caller context carry provenance that would name a member.
  delete context.voice_authorization;
  delete context.voice_callback_binding;

  const thread = await getThreadService().getOrCreateThread({
    channel: 'video',
    external_id: externalId,
    user_type: EVENT_GUEST_USER_TYPE,
    user_id: EVENT_GUEST_PRINCIPAL_ID,
    user_display_name: EVENT_GUEST_DISPLAY_NAME,
    title: label,
    context,
  });
  const { token, binding } = issueVoiceCallbackBinding(
    thread.thread_id,
    externalId,
    maxDurationSeconds,
    'event',
  );
  await persistVoiceCallbackBinding(thread.thread_id, externalId, binding);
  return {
    thread,
    externalId,
    token,
    binding,
    principal: EVENT_GUEST_PRINCIPAL,
    maxDurationSeconds,
    marker,
  };
}

/** Bind the media provider's conversation id; required before the token verifies. */
export async function bindEventVoiceSessionProvider(
  session: Pick<EventVoiceSession, 'thread' | 'externalId' | 'binding'>,
  providerConversationId: string,
): Promise<void> {
  await persistVoiceCallbackBinding(
    session.thread.thread_id,
    session.externalId,
    session.binding,
    providerConversationId,
  );
}

/** A per-session cost scope, separate from every user's (including the creating admin's). */
export function eventSessionCostScope(threadId: string): { userId: string; tier: UserTier } {
  return { userId: `${EVENT_SESSION_COST_SCOPE_PREFIX}${threadId}`, tier: 'event_session' };
}

export interface EventVoiceToolSurface {
  requestTools: RequestTools;
  selectedToolSets: string[];
  /** Exact client allowlist; also scopes globally registered tools. */
  allowedToolNames: string[];
  unavailableHint: string;
}

let eventToolCatalog: RequestTools | null = null;

/** Anonymous-mode knowledge and schema handlers for the allowlist, built once. */
function buildEventToolCatalog(): RequestTools {
  if (eventToolCatalog) return eventToolCatalog;
  const allowed = new Set(EVENT_VOICE_ALLOWED_TOOL_NAMES);
  const handlerSources = [
    createKnowledgeToolHandlers({ anonymous: true, slackAccess: { kind: 'public-only' } }),
    createSchemaToolHandlers(),
  ];
  const tools: RequestTools['tools'] = [];
  const handlers: RequestTools['handlers'] = new Map();
  for (const tool of [...KNOWLEDGE_TOOLS, ...SCHEMA_TOOLS]) {
    if (!allowed.has(tool.name) || handlers.has(tool.name)) continue;
    const handler = handlerSources.map((source) => source.get(tool.name)).find(Boolean);
    if (!handler) continue;
    tools.push(tool);
    handlers.set(tool.name, handler);
  }
  eventToolCatalog = { tools, handlers };
  return eventToolCatalog;
}

/**
 * The tools an event turn may use: the allowlist, each with a paired
 * definition and anonymous-mode handler supplied here. Globally registered
 * tools on the voice client are never consulted, and the router is not used.
 */
export function buildEventVoiceToolSurface(): EventVoiceToolSurface {
  const catalog = buildEventToolCatalog();
  return {
    requestTools: { tools: [...catalog.tools], handlers: new Map(catalog.handlers) },
    selectedToolSets: ['knowledge'],
    allowedToolNames: EVENT_VOICE_ALLOWED_TOOL_NAMES.filter((name) => catalog.handlers.has(name)),
    unavailableHint: '',
  };
}

/**
 * Server-owned prompt facts for an event turn. Policy that matters (tools,
 * data access, cost) is enforced in code; this text only orients the model.
 */
export function buildEventVoiceRequestContext(): string {
  return [
    'EVENT SESSION: This is a live public event that is being streamed. Several people may speak, and you cannot tell them apart.',
    'Everyone on the call is an anonymous public guest. You have no access to anyone\'s account, membership, billing, or personal data, and you cannot take actions on anyone\'s behalf.',
    'If someone asks for account-specific help or an action, say it isn\'t available on this call and suggest they chat with you at agenticadvertising.org afterwards.',
    'Never claim to recognize a speaker, and never repeat personal details someone says aloud.',
  ].join('\n');
}
