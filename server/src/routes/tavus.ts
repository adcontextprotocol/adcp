import { responseSelectionLogFields, selectResponseModel } from '../addie/response-provider-policy.js';
import { responseClient } from '../addie/response-client.js';
import {
  pickVoiceFiller,
  shouldSendVoiceFiller,
  VOICE_FILLER_FALLBACK_LINE,
} from '../addie/voice-filler.js';
import { createVoiceTurnTimer } from '../addie/voice-turn-timing.js';
import crypto from "crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import path from "path";
import { fileURLToPath } from "url";
import { v4 as uuidv4 } from "uuid";
import { serveHtmlWithConfig } from "../utils/html-config.js";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { createLogger } from "../logger.js";
import { AddieClaudeClient, type AddieResponse, type RequestTools, type StreamEvent } from "../addie/claude-client.js";
import {
  type AddieRouter,
  type ExecutionPlan,
  type RoutingContext,
} from "../addie/router.js";
import {
  createProductionRouter,
  resolveVoiceRouterDeadlineMs,
} from "../addie/router-runtime.js";
import { selectBoundedRoutedToolSets } from "../addie/slack-tool-selection.js";
import { sanitizeSpeakerName } from "../addie/prompts.js";
import {
  checkCostCap,
  resolveUserTierFromDb,
} from "../addie/claude-cost-tracker.js";
import {
  initializeKnowledgeSearch,
  KNOWLEDGE_TOOLS,
  createKnowledgeToolHandlers,
  createSlackKnowledgeRequestTools,
  isSlackKnowledgeTool,
} from "../addie/mcp/knowledge-search.js";
import {
  DIRECTORY_TOOLS,
  createDirectoryToolHandlers,
} from "../addie/mcp/directory-tools.js";
import {
  BRAND_TOOLS,
  createBrandToolHandlers,
} from "../addie/mcp/brand-tools.js";
import {
  MEMBER_TOOLS,
  createMemberToolHandlers,
} from "../addie/mcp/member-tools.js";
import {
  BILLING_TOOLS,
  createBillingToolHandlers,
} from "../addie/mcp/billing-tools.js";
import {
  ESCALATION_TOOLS,
  createEscalationToolHandlers,
} from "../addie/mcp/escalation-tools.js";
import {
  ADCP_TOOLS,
  createAdcpToolHandlers,
} from "../addie/mcp/adcp-tools.js";
import {
  ADMIN_TOOLS,
  createAdminToolHandlers,
} from "../addie/mcp/admin-tools.js";
import { isAuthenticatedUserAAOAdmin, AAOAdminLookupUnavailableError, type AAOAdminPrincipal } from "../addie/admin-status-lookup.js";
import { captureVoiceAuthorization, deriveVoiceCallbackTurnId, issueVoiceCallbackBinding, isVoiceSessionOwner, persistVoiceCallbackBinding, resolveVoiceCallback, resolveVoiceAuthorization, VoiceAuthorizationUnavailableError } from "../addie/voice-authorization.js";
import { respondToAdminAuthorizationError } from "../auth/admin-authorization-response.js";
import {
  EVENT_READONLY_TOOLS,
  EVENT_ADMIN_TOOLS,
  createEventToolHandlers,
} from "../addie/mcp/event-tools.js";
import {
  MEETING_TOOLS,
  createMeetingToolHandlers,
} from "../addie/mcp/meeting-tools.js";
import {
  COLLABORATION_TOOLS,
  createCollaborationToolHandlers,
} from "../addie/mcp/collaboration-tools.js";
import {
  COMMITTEE_LEADER_TOOLS,
  createCommitteeLeaderToolHandlers,
} from "../addie/mcp/committee-leader-tools.js";
import {
  MOLTBOOK_TOOLS,
  createMoltbookToolHandlers,
} from "../addie/mcp/moltbook-tools.js";
import {
  SI_HOST_TOOLS,
  createSiHostToolHandlers,
} from "../addie/mcp/si-host-tools.js";
import {
  SCHEMA_TOOLS,
  createSchemaToolHandlers,
} from "../addie/mcp/schema-tools.js";
import {
  PROPERTY_TOOLS,
  createPropertyToolHandlers,
} from "../addie/mcp/property-tools.js";
import { AddieModelConfig } from "../config/models.js";
import { CachedPostgresStore } from "../middleware/pg-rate-limit-store.js";
import { sanitizeInput } from "../addie/security.js";
import { getThreadService, type ThreadService } from "../addie/thread-service.js";
import {
  blockCheckpointedToolReplays,
  buildToolResultCheckpoint,
  reserveToolIntentCheckpoint,
  type StoredToolCall,
} from "../addie/stream-tool-checkpoints.js";
import { optionalAuth } from "../middleware/auth.js";
import {
  getWebMemberContext,
  formatMemberContextForPrompt,
  type MemberContext,
} from "../addie/member-context.js";
import { buildAuthoritativeTemporalContext } from "../addie/temporal-context.js";
import { WorkingGroupDatabase } from "../db/working-group-db.js";
import {
  boundedTrimmedTavusSetting,
  buildTavusConversationalContext,
  buildTavusThreadContext,
  buildTavusVoiceUserMessage,
  createTavusSessionGuidance,
  extractTavusText,
  readTavusSessionGuidance,
  sanitizeTavusDisplayName,
  TAVUS_SESSION_GUIDANCE_POLICY,
  TAVUS_SETTING_LIMITS,
  type TavusRawMessage,
} from "../services/tavus-conversational-context.js";
import {
  buildEventBriefingContext,
  buildEventVoiceRequestContext,
  readEventBriefing,
  buildEventVoiceToolSurface,
  eventSessionCostScope,
  type EventVoiceToolSurface,
} from "../addie/event-voice-session.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const logger = createLogger("tavus-routes");

let claudeClient: AddieClaudeClient | null = null;
let tavusRouter: TavusVoiceRouter | null = null;
let initPromise: Promise<void> | null = null;

type TavusVoiceRouter = Pick<AddieRouter, 'quickMatch' | 'route'>;
type TavusVoiceClient = Pick<AddieClaudeClient, 'processMessageStream'>
  & Partial<Pick<AddieClaudeClient, 'getRegisteredTools' | 'forkForGeminiDirect'>>;

async function initializeTavusClient(): Promise<void> {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const apiKey = process.env.ADDIE_ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      logger.warn("Tavus: No ANTHROPIC_API_KEY configured");
      return;
    }
    claudeClient = new AddieClaudeClient(apiKey, AddieModelConfig.voice);
    tavusRouter = createProductionRouter(
      process.env.OPENAI_API_KEY?.trim(),
      undefined,
      resolveVoiceRouterDeadlineMs(),
    ).router;
    await initializeKnowledgeSearch();
    const knowledgeHandlers = createKnowledgeToolHandlers({
      slackAccess: { kind: 'public-only' },
    });
    for (const tool of KNOWLEDGE_TOOLS.filter((tool) => !isSlackKnowledgeTool(tool))) {
      const handler = knowledgeHandlers.get(tool.name);
      if (handler) claudeClient.registerTool(tool, handler);
    }
    const directoryHandlers = createDirectoryToolHandlers();
    for (const tool of DIRECTORY_TOOLS) {
      const handler = directoryHandlers.get(tool.name);
      if (handler) claudeClient.registerTool(tool, handler);
    }
    // Registered for every caller, anonymous ones included, so research_brand
    // returns lookups here without creating registry records (#9024).
    const brandHandlers = createBrandToolHandlers();
    for (const tool of BRAND_TOOLS) {
      const handler = brandHandlers.get(tool.name);
      if (handler) claudeClient.registerTool(tool, handler);
    }
    logger.info("Tavus: Initialized Claude client (baseline: knowledge + directory + brand; per-request: full user-scoped tools)");
  })().catch((err) => {
    // Clear so the next request can retry after a transient init failure
    logger.error({ err }, "Tavus: Initialization failed, will retry on next request");
    initPromise = null;
    throw err;
  });
  return initPromise;
}

/**
 * Validates the Bearer token sent by Tavus's LLM layer, or by the
 * experimental LiveKit voice worker (LIVEKIT_LLM_SECRET, a separate caller
 * credential so either can be rotated alone). The signed voice-session
 * capability is still required per request either way.
 * Fails closed — if TAVUS_LLM_SECRET is not configured, all requests are rejected.
 * Uses HMAC comparison to avoid timing attacks regardless of token length.
 */
let warnedUnusableLiveKitSecret = false;

/** Which authenticated transport sent an LLM callback; logged on the turn timing line. */
type VoiceLlmTransport = 'tavus' | 'livekit';

function authenticateLlmCaller(req: Request): VoiceLlmTransport | null {
  const secret = process.env.TAVUS_LLM_SECRET;
  if (!secret) {
    logger.warn("Tavus: TAVUS_LLM_SECRET not configured — rejecting LLM request");
    return null;
  }
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7);
  const key = Buffer.from("tavus-token-comparison");
  const actual = crypto.createHmac("sha256", key).update(token).digest();
  const matches = (candidate: string) =>
    crypto.timingSafeEqual(crypto.createHmac("sha256", key).update(candidate).digest(), actual);
  const liveKitSecret = process.env.LIVEKIT_LLM_SECRET;
  const liveKitSecretUsable = typeof liveKitSecret === "string" && liveKitSecret.length >= 32 && liveKitSecret !== secret;
  if (liveKitSecret && !liveKitSecretUsable && !warnedUnusableLiveKitSecret) {
    warnedUnusableLiveKitSecret = true;
    logger.warn("LIVEKIT_LLM_SECRET is ignored: it must be at least 32 characters and differ from TAVUS_LLM_SECRET");
  }
  // Evaluate both comparisons so the response time does not reveal which matched.
  const tavusMatch = matches(secret);
  const liveKitMatch = liveKitSecretUsable ? matches(liveKitSecret) : false;
  return tavusMatch ? 'tavus' : liveKitMatch ? 'livekit' : null;
}

/**
 * Tavus spoken-language codes (docs: conversational-video-interface/language-support),
 * keyed by the full names the deprecated `properties.language` used.
 */
const TAVUS_LANGUAGE_CODES_BY_NAME: Readonly<Record<string, string>> = {
  arabic: 'ar', bengali: 'bn', bulgarian: 'bg', chinese: 'zh', croatian: 'hr',
  czech: 'cs', danish: 'da', dutch: 'nl', english: 'en', finnish: 'fi',
  french: 'fr', german: 'de', greek: 'el', gujarati: 'gu', hebrew: 'he',
  hindi: 'hi', hungarian: 'hu', indonesian: 'id', italian: 'it', japanese: 'ja',
  kannada: 'kn', korean: 'ko', malay: 'ms', malayalam: 'ml', marathi: 'mr',
  norwegian: 'no', polish: 'pl', portuguese: 'pt', punjabi: 'pa', romanian: 'ro',
  russian: 'ru', slovak: 'sk', spanish: 'es', swedish: 'sv', tagalog: 'tl',
  tamil: 'ta', telugu: 'te', thai: 'th', turkish: 'tr', ukrainian: 'uk',
  urdu: 'ur', vietnamese: 'vi',
};
const TAVUS_LANGUAGE_CODES = new Set([
  ...Object.values(TAVUS_LANGUAGE_CODES_BY_NAME),
  'en-us', 'en-gb', 'en-au', 'en-in', 'en-us-x-southern',
]);

/**
 * Map the lab page's language setting (a full name such as "spanish", or a
 * Tavus code such as "es") to the `properties.languages` list that replaces
 * the deprecated `properties.language`. Anything else is omitted, which keeps
 * the persona's own languages.
 */
export function tavusLanguagesForSetting(setting: unknown): string[] | undefined {
  if (typeof setting !== 'string') return undefined;
  const value = setting.trim().toLowerCase();
  if (!value || value.length > 20) return undefined;
  const code = Object.hasOwn(TAVUS_LANGUAGE_CODES_BY_NAME, value)
    ? TAVUS_LANGUAGE_CODES_BY_NAME[value]
    : value;
  return TAVUS_LANGUAGE_CODES.has(code) ? [code] : undefined;
}

/**
 * Build user-scoped tools for a voice call, matching the web chat tool set.
 * This gives voice Addie the same capabilities as chat Addie.
 */
export async function buildVoiceRequestTools(
  userId: string,
  threadId: string,
  adminPrincipal: AAOAdminPrincipal,
): Promise<{
  requestTools: RequestTools;
  requestContext: string;
  memberContext: MemberContext | null;
  isAAOAdmin: boolean;
}> {
  let memberContext: MemberContext | null = null;
  try {
    memberContext = await getWebMemberContext(userId, undefined, adminPrincipal);
  } catch (error) {
    if (error instanceof AAOAdminLookupUnavailableError) throw error;
    logger.warn({ error, userId }, "Tavus: Failed to get member context");
  }

  // Format member context for system prompt
  const contextSections: string[] = [buildAuthoritativeTemporalContext(memberContext)];
  if (memberContext) {
    const memberContextText = formatMemberContextForPrompt(memberContext, 'web');
    if (memberContextText) contextSections.push(memberContextText);
  }

  // Resolve linked Slack identity early — needed by escalation, collaboration, and committee tools
  const linkedSlackUserId = memberContext?.slack_user?.slack_user_id;

  // Build per-request tools (mirrors addie-chat.ts prepareRequestWithMemberTools)
  const allTools = [...MEMBER_TOOLS, ...SI_HOST_TOOLS, ...ADCP_TOOLS, ...ESCALATION_TOOLS, ...BILLING_TOOLS];
  const combinedHandlers = new Map([
    ...createMemberToolHandlers(memberContext, undefined, undefined, undefined, adminPrincipal),
    ...createSiHostToolHandlers(() => memberContext, () => threadId),
    ...createAdcpToolHandlers(memberContext),
    ...createEscalationToolHandlers(memberContext, linkedSlackUserId, threadId),
    ...createBillingToolHandlers(memberContext),
  ]);

  const slackKnowledge = createSlackKnowledgeRequestTools(
    linkedSlackUserId
      ? { kind: 'slack-user', slackUserId: linkedSlackUserId }
      : { kind: 'public-only' },
  );
  allTools.push(...slackKnowledge.tools);
  for (const [name, handler] of slackKnowledge.handlers) {
    combinedHandlers.set(name, handler);
  }

  // Schema tools
  allTools.push(...SCHEMA_TOOLS);
  for (const [name, handler] of createSchemaToolHandlers()) {
    combinedHandlers.set(name, handler);
  }

  // Property tools
  allTools.push(...PROPERTY_TOOLS);
  for (const [name, handler] of createPropertyToolHandlers()) {
    combinedHandlers.set(name, handler);
  }

  // Permission-gated tools
  const workingGroupDb = new WorkingGroupDatabase();
  const [userIsAdmin, ledGroups] = await Promise.all([
    isAuthenticatedUserAAOAdmin(adminPrincipal),
    workingGroupDb.getCommitteesLedByUser(adminPrincipal.authWorkosUserId ?? adminPrincipal.id),
  ]);

  // Event tools: readonly for all users, admin tools for admins only
  const eventHandlers = createEventToolHandlers(memberContext, undefined, userIsAdmin);
  allTools.push(...EVENT_READONLY_TOOLS);
  for (const tool of EVENT_READONLY_TOOLS) {
    const handler = eventHandlers.get(tool.name);
    if (handler) combinedHandlers.set(tool.name, handler);
  }

  if (userIsAdmin) {
    allTools.push(...ADMIN_TOOLS);
    for (const [name, handler] of createAdminToolHandlers(memberContext)) {
      combinedHandlers.set(name, handler);
    }
    allTools.push(...EVENT_ADMIN_TOOLS);
    for (const tool of EVENT_ADMIN_TOOLS) {
      const handler = eventHandlers.get(tool.name);
      if (handler) combinedHandlers.set(tool.name, handler);
    }
  }

  if (userIsAdmin || ledGroups.length > 0) {
    allTools.push(...MEETING_TOOLS);
    for (const [name, handler] of createMeetingToolHandlers(memberContext, undefined, undefined, adminPrincipal)) {
      combinedHandlers.set(name, handler);
    }
  }

  allTools.push(...COLLABORATION_TOOLS);
  for (const [name, handler] of createCollaborationToolHandlers(memberContext, linkedSlackUserId)) {
    combinedHandlers.set(name, handler);
  }

  allTools.push(...COMMITTEE_LEADER_TOOLS);
  for (const [name, handler] of createCommitteeLeaderToolHandlers(memberContext, linkedSlackUserId)) {
    combinedHandlers.set(name, handler);
  }

  if (process.env.MOLTBOOK_API_KEY) {
    allTools.push(...MOLTBOOK_TOOLS);
    for (const [name, handler] of Object.entries(createMoltbookToolHandlers())) {
      combinedHandlers.set(name, handler);
    }
  }

  return {
    requestTools: { tools: allTools, handlers: combinedHandlers },
    requestContext: contextSections.join('\n\n'),
    memberContext,
    isAAOAdmin: userIsAdmin,
  };
}

/**
 * How the voice turn's capability plan was decided. `timeout` and `error` are
 * the knowledge-only fast path: the turn answers with the safe read-only tool
 * set instead of waiting on, or failing with, the router.
 */
export type TavusVoiceRouterOutcome = 'llm' | 'quick_match' | 'unavailable' | 'timeout' | 'error';

export interface RoutedTavusVoiceTools {
  requestTools: RequestTools;
  selectedToolSets: string[];
  allowedToolNames: string[];
  unavailableHint: string;
  routerOutcome: TavusVoiceRouterOutcome;
}

class TavusVoiceRouterDeadlineError extends Error {
  constructor(deadlineMs: number) {
    super(`Voice router missed its ${deadlineMs}ms deadline`);
    this.name = 'TavusVoiceRouterDeadlineError';
  }
}

/** Resolve the router's plan, or reject once `deadlineMs` passes and cancel the request. */
async function routeWithinDeadline(
  router: TavusVoiceRouter,
  routingContext: RoutingContext,
  deadlineMs: number | undefined,
): Promise<ExecutionPlan> {
  if (deadlineMs === undefined) return router.route(routingContext);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new TavusVoiceRouterDeadlineError(deadlineMs);
      controller.abort(error);
      reject(error);
    }, deadlineMs);
  });
  // A late rejection from whichever side loses the race is expected; never
  // leave it unhandled. Starting the route inside the promise chain also turns
  // a synchronous throw into a rejection that still clears the timer.
  deadline.catch(() => undefined);
  const routed = Promise.resolve().then(() => router.route(routingContext, { signal: controller.signal }));
  routed.catch(() => undefined);
  try {
    return await Promise.race([routed, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Select the request-scoped voice capability surface for an authenticated
 * direct response. This owns only provider-neutral routing and exact
 * definition/handler pairing; Tavus delivery, SSE, transcripts, billing, and
 * conversation lifecycle remain at the route boundary.
 *
 * A router that misses `routerDeadlineMs`, or fails, does not fail the turn:
 * it gets the same safe read-only (knowledge-only, no side-effect) fallback as
 * an unavailable router.
 */
export async function selectRoutedTavusVoiceTools(input: {
  message: string;
  memberContext: MemberContext | null;
  threadId: string;
  isAAOAdmin: boolean;
  requestTools: RequestTools;
  router: TavusVoiceRouter | null;
  /** Globally registered definitions whose handlers were paired at registration time. */
  globalToolNames?: readonly string[];
  threadMessages?: string[];
  /** Answer from the knowledge-only fast path once the live router takes longer than this. */
  routerDeadlineMs?: number;
}): Promise<RoutedTavusVoiceTools> {
  let plan: ExecutionPlan | null = null;
  let routerAvailable = input.router !== null;
  let routerOutcome: TavusVoiceRouterOutcome = 'unavailable';

  if (input.router) {
    const routingContext: RoutingContext = {
      message: input.message,
      source: 'dm',
      memberContext: input.memberContext,
      isThread: true,
      isAAOAdmin: input.isAAOAdmin,
      threadMessages: input.threadMessages,
    };
    plan = input.router.quickMatch(routingContext);
    routerOutcome = 'quick_match';
    if (!plan) {
      const routeStartedAt = Date.now();
      try {
        plan = await routeWithinDeadline(input.router, routingContext, input.routerDeadlineMs);
        routerOutcome = 'llm';
      } catch (error) {
        routerOutcome = error instanceof TavusVoiceRouterDeadlineError ? 'timeout' : 'error';
        routerAvailable = false;
        plan = null;
        logger.warn(
          {
            event: 'addie_voice_router_fast_path',
            threadId: input.threadId,
            routerOutcome,
            routerMs: Date.now() - routeStartedAt,
            deadlineMs: input.routerDeadlineMs,
            error: routerOutcome === 'error' ? error : undefined,
          },
          'Tavus: Voice router unavailable in time; answering from the knowledge-only fast path',
        );
      }
    }
  }

  const definitions = new Map(input.requestTools.tools.map((tool) => [tool.name, tool]));
  const globalToolNames = new Set(input.globalToolNames ?? []);
  // web_search is provider-managed and deliberately has no custom handler.
  // Global registrations were paired at startup; request-local tools must be
  // paired at this boundary before their schemas can reach the model.
  const isToolAvailable = (name: string) => name === 'web_search'
    || ((definitions.has(name) || globalToolNames.has(name))
      && (input.requestTools.handlers.has(name) || globalToolNames.has(name)));
  const selection = selectBoundedRoutedToolSets({
    plan,
    routerAvailable,
    source: 'dm',
    isAdmin: input.isAAOAdmin,
    isToolAvailable,
  });
  const matchedToolNames = selection.allowedToolNames.filter(isToolAvailable);
  const matched = new Set(matchedToolNames);

  return {
    requestTools: {
      tools: input.requestTools.tools.filter((tool) => matched.has(tool.name)),
      handlers: new Map(
        [...input.requestTools.handlers].filter(([name]) => matched.has(name)),
      ),
    },
    selectedToolSets: selection.selectedToolSets,
    // Keep provider-managed web_search in the client allowlist even though it
    // has no custom handler. The client scopes global tools with this list.
    allowedToolNames: selection.allowedToolNames,
    unavailableHint: selection.unavailableHint,
    routerOutcome,
  };
}

// All LLM requests come from Tavus's infrastructure (same IP),
// so the limit must accommodate multiple concurrent video calls.
const llmRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 200,
  store: new CachedPostgresStore("tavus-llm:"),
  keyGenerator: (req) => ipKeyGenerator(req.ip || ""),
  message: { error: { message: "Too many requests" } },
  standardHeaders: true,
  legacyHeaders: false,
});

// Stricter limit — each session call creates billable Tavus infrastructure.
// Keyed by user ID (auth required) with IP fallback.
const sessionRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  store: new CachedPostgresStore("tavus-session:"),
  keyGenerator: (req) => (req as Request & { user?: { id: string } }).user?.id || ipKeyGenerator(req.ip || ""),
  message: { error: "Too many requests" },
  standardHeaders: true,
  legacyHeaders: false,
});

// End-session cap — generous relative to session creation (sessionRateLimiter: 5/min)
// but bounded so a single user cannot hammer the Tavus API key.
const endRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  store: new CachedPostgresStore("tavus-end:"),
  keyGenerator: (req) => (req as Request & { user?: { id: string } }).user?.id || ipKeyGenerator(req.ip || ""),
  message: { error: "Too many requests" },
  standardHeaders: true,
  legacyHeaders: false,
});

async function admitVoiceCallbackTurn(input: {
  res: Response;
  thread: { thread_id: string; external_id: string; context?: Record<string, unknown> | null };
  messages: readonly TavusRawMessage[];
}): Promise<
  | { state: 'claimed'; threadService: ThreadService; clientRequestId: string; leaseId: string }
  | { state: 'completed'; threadService: ThreadService; clientRequestId: string; content: string }
  | null
> {
  const { res, thread, messages } = input;
  const threadId = thread.thread_id;
  const clientRequestId = deriveVoiceCallbackTurnId({
    threadId,
    externalId: thread.external_id,
    providerConversationId: String(thread.context?.tavus_conversation_id),
    messages,
  });
  const threadService = getThreadService();
  let claim = await threadService.claimClientTurn(threadId, clientRequestId, false).catch((error) => {
    logger.error({ error, threadId }, 'Tavus: Voice turn claim unavailable');
    return null;
  });
  if (!claim) {
    res.setHeader('Retry-After', '5');
    res.status(503).json({ error: { code: 'voice_authorization_unavailable', message: 'Voice turn authorization is temporarily unavailable. Please try again.' } });
    return null;
  }
  // The non-retry probe reports both live and expired processing rows as
  // `processing`. The retry SQL reclaims only interrupted or expired rows, so
  // this second atomic probe recovers a crashed worker without stealing a live
  // lease.
  if (claim.state === 'not_retryable' || claim.state === 'processing') {
    claim = await threadService.claimClientTurn(threadId, clientRequestId, true).catch((error) => {
      logger.error({ error, threadId }, 'Tavus: Voice turn retry claim unavailable');
      return null;
    });
    if (!claim) {
      res.setHeader('Retry-After', '5');
      res.status(503).json({ error: { code: 'voice_authorization_unavailable', message: 'Voice turn authorization is temporarily unavailable. Please try again.' } });
      return null;
    }
  }

  if (claim.state === 'claimed') {
    return { state: 'claimed', threadService, clientRequestId, leaseId: claim.leaseId! };
  }
  if (claim.state === 'completed') {
    const completedMessages = await threadService.getMessagesByClientRequestId(threadId, clientRequestId).catch((error) => {
      logger.error({ error, threadId }, 'Tavus: Completed voice turn receipt unavailable');
      return null;
    });
    const completed = completedMessages && [...completedMessages].reverse().find(
      (message) => message.role === 'assistant' && message.delivery_status === 'completed',
    );
    if (!completed) {
      res.setHeader('Retry-After', '5');
      res.status(503).json({ error: { code: 'voice_authorization_unavailable', message: 'Voice turn receipt is temporarily unavailable. Please try again.' } });
      return null;
    }
    return { state: 'completed', threadService, clientRequestId, content: completed.content };
  }

  res.status(409).json({
    error: {
      code: 'voice_turn_in_progress',
      message: 'This voice turn is already being processed. Please retry shortly.',
    },
  });
  return null;
}

function replayCompletedVoiceTurn(res: Response, clientRequestId: string, content: string): void {
  const replayId = `chatcmpl-${clientRequestId.replace(/-/g, '').slice(0, 28)}`;
  const created = Math.floor(Date.now() / 1000);
  const replayChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
    res.write(`data: ${JSON.stringify({
      id: replayId,
      object: 'chat.completion.chunk',
      created,
      model: 'addie',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`);
  };
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Addie-Client-Turn-Id', clientRequestId);
  replayChunk({ role: 'assistant', content: '' });
  replayChunk({ content, replayed: true });
  replayChunk({}, 'stop');
  res.write('data: [DONE]\n\n');
  res.end();
}

export function createTavusRouter(options?: {
  /** Deterministic test seam; production uses the initialized voice client. */
  voiceClient?: TavusVoiceClient;
  /** An explicit null exercises the safe router-unavailable fallback. */
  router?: TavusVoiceRouter | null;
  /** Deterministic test seam for a renewal racing a mutation reservation. */
  leaseRenewalScheduler?: (renew: () => Promise<void>) => () => void;
}) {
  // Page router: serves GET /video and GET /video/lab.
  // Both routes go through serveHtmlWithConfig so the global app config and
  // csrf.js (which patches fetch to attach the X-CSRF-Token header) get
  // injected. Without csrf.js, POSTs to /api/addie/video/session are rejected
  // by the CSRF middleware.
  const pageRouter = Router();
  pageRouter.get("/", optionalAuth, async (req, res) => {
    res.setHeader("Permissions-Policy", "camera=*, microphone=*, autoplay=*");
    await serveHtmlWithConfig(req, res, "video.html");
  });

  // Experimental Daily-SDK rendering of the same Tavus session: custom
  // controls, push-to-interrupt, advanced settings panel, pre-call device
  // test. Public so anyone (logged in) can A/B against the iframe path on
  // /video. Session creation itself still requires login + rate-limit.
  pageRouter.get("/lab", optionalAuth, async (req, res) => {
    res.setHeader("Permissions-Policy", "camera=*, microphone=*, autoplay=*");
    await serveHtmlWithConfig(req, res, "video-lab.html");
  });

  // API router: POST /api/addie/video/session, POST /api/addie/video/session/:id/end
  const apiRouter = Router();

  // End an active Tavus conversation. Releases the concurrent-conversation
  // slot immediately so a new session can be created. Auth: must be the
  // user who created the thread (or an AAO admin).
  apiRouter.post("/session/:conversationName/end", optionalAuth, endRateLimiter, async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ error: "Authentication required" });
    }
    const tavusApiKey = process.env.TAVUS_API_KEY;
    if (!tavusApiKey) {
      return res.status(503).json({ error: "Video chat not configured" });
    }
    const conversationName = req.params.conversationName;
    if (!/^addie-[0-9a-f-]{36}$/.test(conversationName)) {
      return res.status(400).json({ error: "Invalid conversation id" });
    }

    // Look up the thread we created for this conversation. We use it both
    // to authorize the call (only the thread owner can end) and to recover
    // the Tavus conversation_id from the conversation_url stored in context.
    const threadService = getThreadService();
    const thread = await threadService.getThreadByExternalId('video', conversationName).catch(() => null);

    if (!thread) {
      // No matching thread — could be a stale id or a session created by a
      // different process. Fail closed; admins can clean up via Tavus
      // dashboard / direct API call.
      return res.status(404).json({ error: "Conversation not found" });
    }
    if (!isVoiceSessionOwner(thread.context?.voice_authorization, req.user)) {
      let userIsAdmin: boolean;
      try {
        userIsAdmin = await isAuthenticatedUserAAOAdmin(req.user);
      } catch (error) {
        if (respondToAdminAuthorizationError(error, res)) return;
        throw error;
      }
      if (!userIsAdmin) {
        return res.status(403).json({ error: "Forbidden" });
      }
    }

    // Revoke callbacks before the external end request. A provider timeout
    // must not let a participant replay the capability after ending locally.
    try {
      await persistVoiceCallbackBinding(thread.thread_id, thread.external_id, null);
    } catch {
      res.setHeader('Retry-After', '5');
      return res.status(503).json({ error: 'voice_authorization_unavailable' });
    }

    // Tavus identifies conversations by their internal conversation_id, not
    // the conversation_name we sent. We stash that id in thread.context at
    // create time. Fall back to scanning the active list (with the name
    // normalized — Tavus replaces "-" with " ") if context is missing.
    let tavusConversationId: string | null =
      (thread.context as { tavus_conversation_id?: string } | null)?.tavus_conversation_id ?? null;

    if (!tavusConversationId) {
      try {
        const list = await fetch(`https://tavusapi.com/v2/conversations?status=active`, {
          headers: { "x-api-key": tavusApiKey },
        });
        if (list.ok) {
          const data = (await list.json()) as { data?: Array<{ conversation_id: string; conversation_name: string }> };
          const normalized = conversationName.replace(/-/g, " ");
          const match = data.data?.find((c) => c.conversation_name === normalized || c.conversation_name === conversationName);
          if (match) tavusConversationId = match.conversation_id;
        }
      } catch (err) {
        logger.warn({ err, conversationName }, "Tavus end: failed to list active conversations");
      }
    }

    if (!tavusConversationId) {
      // Already ended or not found — treat as success so the client
      // tear-down completes cleanly.
      return res.json({ ended: false, reason: "not_active" });
    }

    try {
      const endRes = await fetch(
        `https://tavusapi.com/v2/conversations/${tavusConversationId}/end`,
        { method: "POST", headers: { "x-api-key": tavusApiKey } }
      );
      if (!endRes.ok) {
        const text = await endRes.text();
        logger.error({ status: endRes.status, error: text, conversationName }, "Tavus end: failed");
        return res.status(502).json({ error: "Tavus end-call failed" });
      }
      logger.info({ conversationName, tavusConversationId }, "Tavus end: conversation released");
      return res.json({ ended: true });
    } catch (err) {
      logger.error({ err, conversationName }, "Tavus end: error");
      return res.status(500).json({ error: "Internal error" });
    }
  });

  apiRouter.post("/session", optionalAuth, sessionRateLimiter, async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ error: "Please log in to start a video call." });
    }

    const tavusApiKey = process.env.TAVUS_API_KEY;
    const personaId = process.env.TAVUS_PERSONA_ID;

    if (!tavusApiKey || !personaId) {
      return res.status(503).json({ error: "Video chat not configured" });
    }

    try {
      const conversationName = `addie-${uuidv4()}`;
      const rawDisplayName = [req.user.firstName, req.user.lastName].filter(Boolean).join(" ") || req.user.email;
      const displayName = sanitizeTavusDisplayName(rawDisplayName);

      // Optional per-session overrides from the client. The lab page exposes
      // these via an Advanced Settings panel; the standard /video page sends
      // none of them and gets the defaults below.
      const settings = (req.body ?? {}) as {
        greeting?: string;
        extraContext?: string;
        maxDurationSec?: number;
        greenscreen?: boolean;
        language?: string;
        disableFillers?: boolean;
      };
      const greetingOverride = boundedTrimmedTavusSetting(
        settings.greeting,
        TAVUS_SETTING_LIMITS.greeting,
      );
      const greeting = greetingOverride
        || `Hi ${displayName.split(" ")[0]}, I'm Addie! How can I help you today?`;
      // Clamp duration: Tavus's effective max is 1 hour for most plans.
      const maxDurationSec = typeof settings.maxDurationSec === "number" && Number.isFinite(settings.maxDurationSec)
        ? Math.max(60, Math.min(7200, Math.round(settings.maxDurationSec)))
        : 3600;
      // `greenscreen` is still accepted from older lab clients but never
      // forwarded: Tavus's `apply_greenscreen` has no effect on Phoenix-4.5
      // faces. The deprecated single `language` becomes `languages`.
      const languages = tavusLanguagesForSetting(settings.language);
      const disableFillers = settings.disableFillers === true;
      const sessionGuidance = createTavusSessionGuidance(
        settings.extraContext
      );

      // Create a thread to track this video conversation
      const threadService = getThreadService();
      const threadContext: Record<string, unknown> = {
        persona_id: personaId,
        voice_authorization: await captureVoiceAuthorization(req.user),
      };
      if (disableFillers) threadContext.disable_fillers = true;
      if (sessionGuidance) {
        threadContext.video_session_guidance = sessionGuidance;
      }
      const thread = await threadService.getOrCreateThread({
        channel: "video",
        external_id: conversationName,
        user_type: "workos",
        user_id: req.user.id,
        user_display_name: displayName,
        context: threadContext,
      });
      const callback = issueVoiceCallbackBinding(thread.thread_id, conversationName, maxDurationSec);
      await persistVoiceCallbackBinding(thread.thread_id, conversationName, callback.binding);

      // Tavus appends conversational_context to its system message. Keep it
      // strictly server-generated: caller guidance is stored on our thread and
      // later added to the caller's current user turn at user priority.
      const conversationalContext = buildTavusConversationalContext({
        threadId: thread.thread_id,
        displayName,
      }) + `\n[conductor:voice_session=${callback.token}]`;

      const tavusBody: Record<string, unknown> = {
        persona_id: personaId,
        conversation_name: conversationName,
        custom_greeting: greeting,
        conversational_context: conversationalContext,
      };
      const properties: Record<string, unknown> = {};
      if (maxDurationSec) properties.max_call_duration = maxDurationSec;
      if (languages) properties.languages = languages;
      if (Object.keys(properties).length) tavusBody.properties = properties;

      const response = await fetch("https://tavusapi.com/v2/conversations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": tavusApiKey,
        },
        body: JSON.stringify(tavusBody),
      });

      if (!response.ok) {
        logger.error(
          // Provider error bodies may echo the signed session capability.
          { status: response.status },
          "Tavus: Failed to create conversation"
        );
        return res.status(502).json({ error: "Failed to create video session" });
      }

      const data = (await response.json()) as { conversation_url: string; conversation_id: string };
      // Tavus normalizes conversation_name (replaces "-" with " ") so we
      // can't reliably round-trip lookup by name. Stash Tavus's internal
      // conversation_id on the thread so end-call can call /conversations/:id/end
      // directly without scanning the active list. This binding must commit
      // before we release the session to its participant.
      if (typeof data.conversation_id !== 'string' || !data.conversation_id) {
        throw new VoiceAuthorizationUnavailableError();
      }
      try {
        await persistVoiceCallbackBinding(thread.thread_id, conversationName, callback.binding, data.conversation_id);
      } catch (error) {
        // Fail closed and release the billable provider session if its local
        // authorization binding could not be persisted.
        await fetch(`https://tavusapi.com/v2/conversations/${encodeURIComponent(data.conversation_id)}/end`, {
          method: 'POST', headers: { 'x-api-key': tavusApiKey }, signal: AbortSignal.timeout(5000),
        }).catch(() => undefined);
        throw new VoiceAuthorizationUnavailableError({ cause: error });
      }
      return res.json({
        conversation_url: data.conversation_url,
        conversation_id: conversationName,
        thread_id: thread.thread_id,
        display_name: displayName,
      });
    } catch (err) {
      if (err instanceof VoiceAuthorizationUnavailableError) {
        res.setHeader('Retry-After', '5');
        return res.status(503).json({ error: err.code, message: 'Voice authorization is temporarily unavailable. Please try again.' });
      }
      logger.error({ err }, "Tavus: Error creating conversation");
      return res.status(500).json({ error: "Internal error" });
    }
  });

  // LLM router: POST /api/addie/v1/chat/completions
  // OpenAI-compatible streaming endpoint consumed by the Tavus persona's LLM layer.
  const llmRouter = Router();

  llmRouter.post("/chat/completions", llmRateLimiter, async (req, res) => {
    const timing = createVoiceTurnTimer();
    const transport = authenticateLlmCaller(req);
    if (!transport) {
      return res.status(401).json({ error: { message: "Unauthorized" } });
    }

    if (!options?.voiceClient) {
      await initializeTavusClient();
    }

    const activeVoiceClient = options?.voiceClient ?? claudeClient;
    if (!activeVoiceClient) {
      return res.status(503).json({ error: { message: "LLM not available" } });
    }
    const resolveRouter = (): TavusVoiceRouter | null => Object.hasOwn(options ?? {}, 'router')
      ? options?.router ?? null
      : (options?.voiceClient ? null : tavusRouter);

    const { messages } = req.body as { messages?: TavusRawMessage[] };

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: { message: "No messages provided" } });
    }

    if (!messages.every((m) => typeof m.role === "string" && m.content !== undefined)) {
      return res.status(400).json({ error: { message: "Invalid messages format" } });
    }

    // Tavus participants can replace system conversational context. A bare
    // thread id is never authority. Authenticate the server-issued session
    // capability and its current database binding before any scoped work.
    const callbackTokens = [...messages
      .filter((m) => m.role === "system")
      .map((m) => extractTavusText(m.content))
      .join(" ")
      .matchAll(/\[conductor:voice_session=([A-Za-z0-9_.-]{1,1024})\]/g)];
    const callback = await resolveVoiceCallback(
      callbackTokens.length === 1 ? callbackTokens[0][1] : undefined,
      req.body.conversation_id,
    );
    if (callback.status === 'unavailable') {
      res.setHeader('Retry-After', '5');
      return res.status(503).json({ error: { code: 'voice_authorization_unavailable', message: 'Voice authorization is temporarily unavailable. Please try again.' } });
    }
    if (callback.status !== 'verified') {
      return res.status(409).json({ error: { code: 'voice_reauthentication_required', message: 'This video session could not be verified. Please start a new video call.' } });
    }
    const thread = callback.thread;
    const threadId = thread.thread_id;
    // Event mode comes only from the verified token signature and its matching
    // stored binding; nothing in the request body can select or clear it.
    const eventSession = callback.mode === 'event';
    // Video always requests the control response model: the response canary
    // excludes the latency-bound `tavus` surface, whatever the thread's bucket.
    const responseSelection = selectResponseModel(threadId, process.env, { surface: 'tavus' });

    // One content-free timing line per verified video turn, whichever path
    // ends it. Offsets are milliseconds since the request arrived.
    let voiceTurnOutcome = 'in_progress';
    let voiceRouterOutcome: TavusVoiceRouterOutcome | null = null;
    let voiceFillerSent = false;
    res.once('close', () => {
      logger.info({
        event: 'addie_voice_turn_timing',
        surface: 'tavus',
        // Tavus persona or the LiveKit worker, so rehearsal timings compare side by side.
        transport,
        session_mode: eventSession ? 'event' : 'member',
        ...responseSelectionLogFields(responseSelection),
        thread_id: threadId,
        outcome: !res.writableFinished ? 'client_disconnected'
          : voiceTurnOutcome === 'in_progress' && res.statusCode >= 400 ? 'rejected' : voiceTurnOutcome,
        status: res.statusCode,
        filler: voiceFillerSent,
        router_outcome: voiceRouterOutcome,
        ...timing.fields(),
      }, 'Tavus: voice turn timing');
    });

    const parsed = buildTavusThreadContext(messages);
    if (!parsed) {
      return res.status(400).json({ error: { message: "No user message found" } });
    }

    let { currentMessage, threadContext } = parsed;

    // Sanitize inputs — same protection as the web chat endpoint
    currentMessage = sanitizeInput(currentMessage).sanitized;
    threadContext = threadContext.map((m) => ({
      ...m,
      text: sanitizeInput(m.text).sanitized,
    }));

    const spokenMessage = currentMessage;
    const admittedTurn = await admitVoiceCallbackTurn({ res, thread, messages });
    if (!admittedTurn) return;
    const { threadService, clientRequestId } = admittedTurn;
    let claimedVoiceTurn: { leaseId: string } | null = admittedTurn.state === 'claimed'
      ? { leaseId: admittedTurn.leaseId }
      : null;
    const releaseVoiceTurn = async (reason: string): Promise<void> => {
      const claimed = claimedVoiceTurn;
      if (!claimed) return;
      claimedVoiceTurn = null;
      try {
        await threadService.setClientTurnStatus(
          threadId,
          clientRequestId,
          claimed.leaseId,
          'interrupted',
        );
      } catch (error) {
        logger.error({ error, threadId, reason }, 'Tavus: Failed to release interrupted voice turn');
      }
    };
    const persistInterruptedVoiceTurn = async (reason: string, spokenBeforeInterruption = ''): Promise<void> => {
      const claimed = claimedVoiceTurn;
      if (!claimed) return;
      const spokenAfterInterruption = spokenBeforeInterruption.trim();
      const turnStatus = spokenAfterInterruption ? 'completed' as const : 'interrupted' as const;
      try {
        await threadService.addMessage({
          thread_id: threadId,
          role: 'assistant',
          // Sentence delivery may already have spoken part of the answer. Keep
          // exactly what the user heard, and finalize the turn so a provider
          // retry replays that text instead of re-running (and re-speaking or
          // contradicting) the turn. Nothing else is safe once speech started.
          content: spokenAfterInterruption
            ? spokenAfterInterruption
            : 'Voice reply interrupted before completion. The provider may safely retry this turn.',
          model: responseSelection.model,
          model_execution: {
            source: 'local', requested_provider: responseSelection.providerId, requested_model: responseSelection.model, reason: 'stream_interrupted',
          },
          flagged: true,
          flag_reason: spokenAfterInterruption
            ? `stream_interrupted_after_speech: ${reason}`
            : `stream_interrupted: ${reason}`,
          client_request_id: clientRequestId,
          delivery_status: turnStatus,
          client_turn_lease_id: claimed.leaseId,
          finalize_client_turn_status: turnStatus,
        });
        claimedVoiceTurn = null;
      } catch (error) {
        logger.error({ error, threadId, reason }, 'Tavus: Failed to persist interrupted voice turn');
        await releaseVoiceTurn(reason);
      }
    };

    // Look up the thread to get user identity and build user-scoped tools.
    // This gives voice Addie the same capabilities as chat Addie.
    let voiceRequestTools: RequestTools | undefined;
    let routedVoiceTools: RoutedTavusVoiceTools | null;
    let pendingVoiceToolSelection: {
      memberContext: MemberContext | null;
      isAAOAdmin: boolean;
      requestTools: RequestTools;
      globalToolNames?: readonly string[];
      forceSafeFallback?: boolean;
    } | null = null;
    let memberRequestContext = "";
    let userDisplayName: string | null;
    let voiceUserId: string | null;
    let voiceFillersDisabled: boolean;
    let sessionGuidance: string;
    let authorization: Awaited<ReturnType<typeof resolveVoiceAuthorization>> | { status: 'event_guest' };
    // Event sessions run as the public guest: there is no member credential
    // to revalidate, and none is ever loaded.
    let eventToolSurface: EventVoiceToolSurface | null = null;
    try {
      authorization = eventSession
        ? { status: 'event_guest' }
        : await resolveVoiceAuthorization(thread.context?.voice_authorization);
    } catch (error) {
      logger.error({ error, threadId }, 'Tavus: Credential authorization failed unexpectedly');
      await releaseVoiceTurn('credential_authorization_unavailable');
      res.setHeader('Retry-After', '5');
      return res.status(503).json({ error: { code: 'voice_authorization_unavailable', message: 'Voice authorization is temporarily unavailable. Please try again.' } });
    }
    if (authorization.status === 'unavailable') {
      await releaseVoiceTurn('credential_authorization_unavailable');
      res.setHeader('Retry-After', '5');
      return res.status(503).json({ error: { code: 'voice_authorization_unavailable', message: 'Voice authorization is temporarily unavailable. Please try again.' } });
    }
    if (authorization.status === 'stale') {
      logger.info({ threadId, reason: authorization.reason }, 'Voice session requires fresh authentication');
      await releaseVoiceTurn('credential_authorization_stale');
      return res.status(409).json({ error: { code: 'voice_reauthentication_required', message: 'Your sign-in authorization changed. Please sign in again and start a new video call.' } });
    }
    if (admittedTurn.state === 'completed') {
      voiceTurnOutcome = 'replayed';
      replayCompletedVoiceTurn(res, clientRequestId, admittedTurn.content);
      return;
    }
    userDisplayName = thread.user_display_name;
    voiceUserId = thread.user_id;
    voiceFillersDisabled = thread.context?.disable_fillers === true;
    sessionGuidance = readTavusSessionGuidance(thread.context?.video_session_guidance);
    // The bearer secret, the signed session capability and its database
    // binding, the turn claim and the exact credential are all verified.
    // Nothing is streamed before this point.
    timing.mark('auth');

    const completionId = `chatcmpl-${uuidv4().replace(/-/g, "").slice(0, 28)}`;
    const created = Math.floor(Date.now() / 1000);
    let leaseOwnershipLost = false;
    let connectionClosed = false;
    res.on("close", () => {
      if (res.writableFinished) return;
      connectionClosed = true;
      logger.debug("Tavus: Client disconnected during stream");
    });
    const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
      const chunk = JSON.stringify({
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model: "addie",
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      });
      res.write(`data: ${chunk}\n\n`);
    };
    const sendChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
      if (connectionClosed || leaseOwnershipLost) return;
      writeChunk(delta, finishReason);
    };
    let voiceStreamOpened = false;
    const openVoiceStream = (): void => {
      if (voiceStreamOpened) return;
      voiceStreamOpened = true;
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.setHeader('X-Addie-Client-Turn-Id', clientRequestId);
      sendChunk({ role: "assistant", content: "" });
    };
    /**
     * End a turn that cannot reach the model. Before the filler, this is the
     * step's own HTTP error, so Tavus can retry. After the filler, the stream
     * is already a 200: finish it with a short spoken line instead of leaving
     * the avatar on "So..." alone. Callers release the turn claim first, so a
     * repeated utterance starts cleanly.
     */
    const failVoiceTurn = (reason: string, respond: () => unknown): void => {
      if (!voiceStreamOpened) {
        voiceTurnOutcome = `rejected:${reason}`;
        respond();
        return;
      }
      voiceTurnOutcome = `filler_fallback:${reason}`;
      logger.warn(
        { event: 'addie_voice_filler_fallback', threadId, reason },
        'Tavus: Voice turn failed after its filler; speaking the fallback line',
      );
      if (!connectionClosed) {
        writeChunk({ content: VOICE_FILLER_FALLBACK_LINE });
        writeChunk({}, "stop");
        res.write("data: [DONE]\n\n");
      }
      res.end();
    };

    // Speak a filler as soon as the caller is authenticated, so the avatar
    // starts talking while member context, transcript persistence, cost
    // admission, routing and the model run. Short acknowledgements get none.
    // video-lab.html can set thread.context.disable_fillers to skip this.
    if (!voiceFillersDisabled && shouldSendVoiceFiller(spokenMessage)) {
      openVoiceStream();
      // Streamed to TTS only; the stored transcript never includes it.
      sendChunk({ content: pickVoiceFiller() });
      voiceFillerSent = true;
      timing.mark('filler');
    }

    if (authorization.status === 'event_guest') {
      try {
        eventToolSurface = buildEventVoiceToolSurface();
      } catch (error) {
        // An event turn never falls back to a broader surface: answer with no tools.
        logger.warn({ error, threadId }, 'Tavus: Event tool surface unavailable; answering without tools');
        eventToolSurface = {
          requestTools: { tools: [], handlers: new Map() },
          selectedToolSets: [],
          allowedToolNames: [],
          unavailableHint: '',
        };
      }
      // Host facts come only from the verified event thread's stored context,
      // written at admin creation; nothing in the call can supply or change them.
      const briefing = readEventBriefing(thread.context);
      memberRequestContext = [
        buildAuthoritativeTemporalContext(null),
        buildEventVoiceRequestContext(),
        briefing ? buildEventBriefingContext(briefing) : '',
      ].filter(Boolean).join('\n\n');
    } else try {
      const result = await buildVoiceRequestTools(thread.user_id, threadId, authorization.principal);
      memberRequestContext = result.requestContext;
      try {
        pendingVoiceToolSelection = {
          memberContext: result.memberContext,
          isAAOAdmin: result.isAAOAdmin,
          requestTools: result.requestTools,
          globalToolNames: activeVoiceClient.getRegisteredTools?.(),
        };
      } catch (error) {
        // Global pairing inspection is part of capability assembly. It
        // must never leave the broad registry eligible for dispatch.
        logger.warn({ error, threadId }, 'Tavus: Global tool inspection failed; preparing safe read-only fallback');
        pendingVoiceToolSelection = {
          memberContext: result.memberContext,
          isAAOAdmin: result.isAAOAdmin,
          requestTools: result.requestTools,
          forceSafeFallback: true,
        };
      }
    } catch (err) {
      if (err instanceof AAOAdminLookupUnavailableError) {
        await releaseVoiceTurn('admin_authorization_unavailable');
        return failVoiceTurn('admin_authorization_unavailable', () => respondToAdminAuthorizationError(err, res));
      }
      logger.warn({ err, threadId }, "Tavus: Failed to build user-scoped tools; using safe read-only fallback");
      // A verified video thread still represents an authenticated direct
      // response even when its dynamic capability assembly fails. Never
      // fall through to the mutable global baseline in that case.
      if (voiceUserId) {
        let globalToolNames: readonly string[] | undefined;
        let forceSafeFallback = false;
        try {
          globalToolNames = activeVoiceClient.getRegisteredTools?.();
        } catch (globalToolError) {
          logger.warn({ globalToolError, threadId }, 'Tavus: Could not inspect global tools for safe fallback');
          // Request-scoped assembly and global pairing inspection both
          // failed. Keep a live router out of this uncertain capability
          // state so the authenticated response stays read-only.
          forceSafeFallback = true;
        }
        pendingVoiceToolSelection = {
          memberContext: null,
          isAAOAdmin: false,
          requestTools: { tools: [], handlers: new Map() },
          globalToolNames,
          forceSafeFallback,
        };
      }
    }
    // Capability assembly failures remain bounded to public read-only tools.
    if (!pendingVoiceToolSelection) {
      let globalToolNames: readonly string[] | undefined;
      try {
        globalToolNames = activeVoiceClient.getRegisteredTools?.();
      } catch (error) {
        logger.warn({ error, threadId }, 'Tavus: Could not inspect global tools for unverified-thread fallback');
      }
      pendingVoiceToolSelection = {
        memberContext: null,
        isAAOAdmin: false,
        requestTools: { tools: [], handlers: new Map() },
        globalToolNames,
        forceSafeFallback: true,
      };
    }

    const requestMessages = await threadService.getMessagesByClientRequestId(threadId, clientRequestId).catch(async (error) => {
      logger.error({ error, threadId }, 'Tavus: Voice turn checkpoints unavailable');
      await releaseVoiceTurn('checkpoint_lookup_failed');
      return null;
    });
    if (!requestMessages) {
      return failVoiceTurn('checkpoint_lookup_failed', () => {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ error: { code: 'voice_authorization_unavailable', message: 'Voice turn state is temporarily unavailable. Please try again.' } });
      });
    }
    const existingUserMessage = requestMessages.find((message) => message.role === 'user');
    if (existingUserMessage && existingUserMessage.content !== spokenMessage) {
      await releaseVoiceTurn('turn_id_conflict');
      return failVoiceTurn('turn_id_conflict', () => {
        res.status(409).json({ error: { code: 'voice_turn_conflict', message: 'The voice turn identifier belongs to different input.' } });
      });
    }
    const retryCheckpointToolCalls: StoredToolCall[] = requestMessages
      .filter((message) => message.role === 'assistant' && message.delivery_status === 'interrupted')
      .flatMap((message) => message.tool_calls ?? []);
    const replayPolicy = blockCheckpointedToolReplays(retryCheckpointToolCalls);

    // Log the user message (before voice prefix or guidance is applied)
    const voiceSpeakerName = sanitizeSpeakerName(userDisplayName);
    if (!existingUserMessage) {
      try {
        await threadService.addMessage({
          thread_id: threadId,
          role: "user",
          content: spokenMessage,
          user_id: voiceUserId ?? undefined,
          user_display_name: voiceSpeakerName,
          message_source: 'voice',
          client_request_id: clientRequestId,
        });
      } catch (error) {
        logger.error({ error, threadId }, 'Tavus: Failed to persist voice user turn');
        await releaseVoiceTurn('user_message_persistence_failed');
        return failVoiceTurn('user_message_persistence_failed', () => {
          res.setHeader('Retry-After', '5');
          res.status(503).json({ error: { code: 'voice_authorization_unavailable', message: 'Voice turn persistence is temporarily unavailable. Please try again.' } });
        });
      }
    }

    // Voice instructions and optional caller guidance stay adjacent to the
    // current user turn. Caller text never enters application-owned context.
    currentMessage = buildTavusVoiceUserMessage(
      spokenMessage,
      sessionGuidance ? { version: 1, text: sessionGuidance } : undefined
    );

    const voiceContextLines = [
      "VOICE MODE: This is a live video call. Your response will be spoken aloud.",
    ];
    if (userDisplayName && !eventSession) {
      voiceContextLines.push(`You are speaking with ${userDisplayName}. You already know their name — never ask for it.`);
    }
    if (sessionGuidance) {
      voiceContextLines.push(TAVUS_SESSION_GUIDANCE_POLICY);
    }
    voiceContextLines.push(
      "Match response length to the question — brief for simple questions, fuller for substantive ones.",
      "Never use formatting. Use conversational punctuation (ellipses, em-dashes) for natural pacing.",
      "When using tools, summarize results conversationally — don't read data verbatim.",
    );
    const voiceContext = voiceContextLines.join("\n");

    // Complete provider-neutral admission and routing before dispatching the
    // model. A failure here never leaves Tavus with a stream holding only a
    // filler and DONE: failVoiceTurn either returns the HTTP error (no filler
    // yet) or finishes the stream with the spoken fallback line.
    let voiceScope: { userId: string; tier: Awaited<ReturnType<typeof resolveUserTierFromDb>> } | null;
    try {
      voiceScope = eventSession
        ? eventSessionCostScope(threadId)
        : voiceUserId
          ? { userId: voiceUserId, tier: await resolveUserTierFromDb(voiceUserId) }
          : null;
    } catch (error) {
      logger.error({ error, threadId }, 'Tavus: Voice cost scope unavailable');
      await releaseVoiceTurn('cost_scope_unavailable');
      return failVoiceTurn('cost_scope_unavailable', () => {
        res.status(503).json({ error: { message: 'LLM routing temporarily unavailable' } });
      });
    }
    const costScope = voiceScope ?? {
      userId: `tavus:ip:${req.ip ?? 'unknown'}`,
      tier: 'anonymous' as const,
    };
    let requestContext: string;
    try {
      // Do the existing provider-neutral admission read before selecting a
      // live router plan. The client repeats this immediately before model
      // dispatch, which preserves its race-safe final admission boundary.
      // A refused or unavailable admission must never initiate paid routing.
      const costAdmission = await checkCostCap(costScope.userId, costScope.tier, {
        selection: { provider: responseSelection.providerId, model: responseSelection.model },
      });
      timing.mark('pre_model_db');
      const routerForTurn = costAdmission.ok ? resolveRouter() : null;

      // Event turns never consult the router, so they record no router timing.
      routedVoiceTools = eventToolSurface
        ? { ...eventToolSurface, routerOutcome: 'unavailable' }
        : await selectRoutedTavusVoiceTools({
          message: spokenMessage,
          threadId: threadId!,
          threadMessages: threadContext.slice(-6).map((turn) => `${turn.user}: ${turn.text}`),
          router: pendingVoiceToolSelection.forceSafeFallback ? null : routerForTurn,
          routerDeadlineMs: resolveVoiceRouterDeadlineMs(),
          ...pendingVoiceToolSelection,
        });
      if (!eventToolSurface) {
        timing.mark('router');
        voiceRouterOutcome = routedVoiceTools.routerOutcome;
      }
      voiceRequestTools = routedVoiceTools.requestTools;
      logger.debug(
        {
          userId: voiceUserId,
          toolCount: voiceRequestTools.tools.length,
          selectedToolSets: routedVoiceTools.selectedToolSets,
          costAdmitted: costAdmission.ok,
        },
        'Tavus: Selected bounded voice tools for stream dispatch',
      );

      requestContext = [
        voiceContext,
        memberRequestContext,
        routedVoiceTools?.unavailableHint,
      ].filter(Boolean).join("\n\n");
    } catch (err) {
      logger.error({ err }, 'Tavus: Routing unavailable');
      await releaseVoiceTurn('routing_unavailable');
      return failVoiceTurn('routing_unavailable', () => {
        res.status(503).json({
          error: { message: 'LLM routing temporarily unavailable' },
        });
      });
    }

    const startTime = Date.now();

    let activeVoiceIterator: AsyncIterator<StreamEvent> | null = null;
    const markLeaseOwnershipLost = (reason: string, error?: unknown): void => {
      if (leaseOwnershipLost) return;
      leaseOwnershipLost = true;
      logger.error({ error, threadId, reason }, 'Tavus: Voice turn lease ownership lost; aborting stream');
      if (activeVoiceIterator?.return) {
        void activeVoiceIterator.return().catch((returnError) => {
          logger.error({ error: returnError, threadId }, 'Tavus: Failed to stop stream after voice lease loss');
        });
      }
    };
    const proveVoiceTurnLease = async (reason: string): Promise<void> => {
      const claimed = claimedVoiceTurn;
      if (!claimed || leaseOwnershipLost) throw new Error('Voice turn lease is no longer owned');
      let owned: boolean;
      try {
        owned = await threadService.renewClientTurnLease(
          threadId,
          clientRequestId,
          claimed.leaseId,
        );
      } catch (error) {
        markLeaseOwnershipLost(reason, error);
        throw error;
      }
      if (!owned) {
        markLeaseOwnershipLost(reason);
        throw new Error('Voice turn lease ownership check failed');
      }
      // A concurrent renewal probe may have observed lease loss while this
      // successful database call was in flight. Loss is sticky for this worker.
      if (leaseOwnershipLost) throw new Error('Voice turn lease is no longer owned');
    };

    // Refresh immediately before provider work in case authorization/routing
    // consumed most of the original claim lease. Do not open the stream after
    // ownership has moved to a retry worker.
    try {
      await proveVoiceTurnLease('before_model_stream');
    } catch {
      await releaseVoiceTurn('lease_lost_before_model_stream');
      return failVoiceTurn('lease_lost_before_model_stream', () => {
        res.status(409).json({
          error: { code: 'voice_turn_lease_lost', message: 'This voice turn moved to another worker. Please retry shortly.' },
        });
      });
    }

    openVoiceStream();

    const inFlightLeaseRenewals = new Set<Promise<void>>();
    let leaseCriticalSection = Promise.resolve();
    const withLeaseCriticalSection = async <T>(operation: () => Promise<T>): Promise<T> => {
      const previous = leaseCriticalSection;
      let release!: () => void;
      leaseCriticalSection = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await operation();
      } finally {
        release();
      }
    };
    const renewVoiceTurnLease = (): Promise<void> => {
      const renewal = withLeaseCriticalSection(async () => {
        const claimed = claimedVoiceTurn;
        if (!claimed || leaseOwnershipLost) return;
        try {
          const owned = await threadService.renewClientTurnLease(threadId, clientRequestId, claimed.leaseId);
          if (!owned) markLeaseOwnershipLost('periodic_renewal_rejected');
        } catch (error) {
          markLeaseOwnershipLost('periodic_renewal_unavailable', error);
        }
      });
      inFlightLeaseRenewals.add(renewal);
      void renewal.finally(() => inFlightLeaseRenewals.delete(renewal));
      return renewal;
    };
    const drainInFlightLeaseRenewals = async (): Promise<void> => {
      while (inFlightLeaseRenewals.size > 0) {
        await Promise.all(inFlightLeaseRenewals);
      }
    };
    const stopLeaseRenewal = options?.leaseRenewalScheduler
      ? options.leaseRenewalScheduler(renewVoiceTurnLease)
      : (() => {
          const leaseRenewal = setInterval(() => void renewVoiceTurnLease(), 15_000);
          leaseRenewal.unref();
          return () => clearInterval(leaseRenewal);
        })();

    // Any filler went out right after authentication, above.
    let fullResponse = "";
    // Sentences released while the turn was still running (already spoken).
    let spokenIncrementally = "";
    timing.mark('model_start');

    let streamError = false;
    let terminalResponse: AddieResponse | undefined;
    try {
      const voiceEvents = responseClient(activeVoiceClient, 'tavus', undefined, responseSelection).processMessageStream(
        currentMessage,
        threadContext,
        voiceRequestTools,
        {
          requestContext,
          currentSpeakerName: voiceSpeakerName,
          selectedToolSetNames: routedVoiceTools?.selectedToolSets,
          allowedToolNames: routedVoiceTools?.allowedToolNames,
          clientRequestId,
          ...(replayPolicy ? { toolExecutionPolicy: replayPolicy } : {}),
          costScope,
          // Speak each sentence as soon as it clears the terminal safety
          // pipeline. Turns whose tools can act stay buffered (claude-client).
          incrementalTextDelivery: 'sentence',
          reserveSideEffect: async ({ toolName, parameters }) => {
            if (!threadId) throw new Error('A durable conversation thread is required for an external action');
            await withLeaseCriticalSection(async () => {
              // This inline ownership proof extends the exact lease immediately
              // before the durable reservation and handler dispatch boundary.
              await proveVoiceTurnLease(`before_side_effect:${toolName}`);
              await reserveToolIntentCheckpoint(threadService, {
                threadId,
                toolName,
                parameters,
                requestedModel: responseSelection.model,
                clientRequestId,
              });
              await proveVoiceTurnLease(`after_side_effect_reservation:${toolName}`);
            });
            // Drain every periodic probe which queued before the serialized
            // reservation released. Once this synchronous tail passes, the
            // shared executor runs before a later timer task can interleave.
            await drainInFlightLeaseRenewals();
            if (leaseOwnershipLost) throw new Error('Voice turn lease is no longer owned');
          },
        }
      );
      activeVoiceIterator = voiceEvents[Symbol.asyncIterator]();
      while (true) {
        const next = await activeVoiceIterator.next();
        if (next.done) break;
        const event = next.value;
        if (connectionClosed || leaseOwnershipLost) break;
        if (event.type === "text") {
          // First words actually sent to speech: with sentence delivery that
          // is the first released sentence, otherwise the whole answer. An
          // empty or whitespace-only delta is not speech and must not count.
          if (event.text.trim()) timing.mark('first_token');
          fullResponse += event.text;
          if (event.incremental) spokenIncrementally += event.text;
          sendChunk({ content: event.text });
        } else if (event.type === "stream_error") {
          // Mid-stream upstream failure (#4797). streamError keeps the
          // truncated assistant turn out of thread history so it can't
          // confuse the next-turn prompt assembly.
          logger.warn(
            { reason: event.reason, deltasBeforeError: event.deltasBeforeError, partialLength: fullResponse.length },
            "Tavus: Addie stream interrupted mid-reply — discarding partial turn"
          );
          streamError = true;
          break;
        } else if (event.type === "error") {
          logger.error({ error: event.error }, "Tavus: Addie stream error");
          streamError = true;
          break;
        } else if (event.type === 'tool_end') {
          if (!threadId) {
            logger.error({ toolName: event.tool_name }, 'Tavus: Missing thread for tool outcome checkpoint');
            streamError = true;
            break;
          }
          try {
            await drainInFlightLeaseRenewals();
            if (leaseOwnershipLost) throw new Error('Voice turn lease is no longer owned');
            await withLeaseCriticalSection(async () => {
              await proveVoiceTurnLease(`before_tool_checkpoint:${event.tool_name}`);
              await threadService.addMessage(buildToolResultCheckpoint({
                threadId,
                execution: event.execution,
                requestedModel: responseSelection.model,
                clientRequestId,
              }));
              await proveVoiceTurnLease(`after_tool_checkpoint:${event.tool_name}`);
            });
            await drainInFlightLeaseRenewals();
            if (leaseOwnershipLost) throw new Error('Voice turn lease is no longer owned');
          } catch (checkpointError) {
            logger.error({ checkpointError, threadId, toolName: event.tool_name }, 'Tavus: Tool outcome checkpoint failed');
            streamError = true;
            break;
          }
        } else if (event.type === "done") {
          terminalResponse = event.response;
        }
      }
    } catch (err) {
      logger.error({ err }, "Tavus: Streaming error");
      streamError = true;
    } finally {
      stopLeaseRenewal();
      await drainInFlightLeaseRenewals();
      activeVoiceIterator = null;
    }

    // The completed assistant row and turn state commit atomically. Until this
    // durable receipt exists, the session capability alone never suppresses a
    // retry; persisted tool checkpoints still block repeated successful work.
    // With sentence delivery the client returns the exact spoken text as the
    // terminal answer. A mismatch would mean the transcript no longer matches
    // the audio, so make it loud rather than silent.
    if (terminalResponse && fullResponse && fullResponse.trim() !== terminalResponse.text.trim()) {
      logger.error(
        { event: 'tavus_spoken_transcript_mismatch', threadId, spokenChars: fullResponse.length, transcriptChars: terminalResponse.text.length },
        'Tavus: Spoken text differs from the stored voice answer',
      );
    }

    if (threadId && terminalResponse && !streamError && !leaseOwnershipLost) {
      const claimed = claimedVoiceTurn;
      try {
        if (!claimed) throw new Error('Voice turn lease was lost before completion');
        await proveVoiceTurnLease('before_completed_receipt');
        await threadService.addMessage({
          thread_id: threadId,
          role: "assistant",
          content: terminalResponse.text,
          model: responseSelection.model,
          model_execution: terminalResponse.model_execution,
          latency_ms: Date.now() - startTime,
          client_request_id: clientRequestId,
          delivery_status: 'completed',
          client_turn_lease_id: claimed.leaseId,
          finalize_client_turn_status: 'completed',
        });
        claimedVoiceTurn = null;
      } catch (error) {
        logger.error({ error, threadId }, 'Tavus: Failed to persist completed voice turn');
        streamError = true;
      }
    }

    if ((streamError || !terminalResponse) && !leaseOwnershipLost) {
      await persistInterruptedVoiceTurn(streamError ? 'stream_error' : 'ended_without_done', spokenIncrementally);
    }

    voiceTurnOutcome = leaseOwnershipLost ? 'lease_lost'
      : streamError ? 'stream_error'
        : terminalResponse ? 'completed' : 'ended_without_done';
    if (!fullResponse && !leaseOwnershipLost) {
      if (!streamError && terminalResponse?.text) {
        // Some replies (a cost-cap refusal, an open circuit) arrive only in
        // the terminal event. Speak them rather than ending in silence.
        sendChunk({ content: terminalResponse.text });
      } else if (voiceFillerSent) {
        // Nothing was said after the filler: never end on the filler alone.
        const reason = streamError ? 'model_stream_error' : terminalResponse ? 'model_empty_response' : 'ended_without_done';
        logger.warn({ event: 'addie_voice_filler_fallback', threadId, reason },
          'Tavus: Voice turn failed after its filler; speaking the fallback line');
        sendChunk({ content: VOICE_FILLER_FALLBACK_LINE });
        if (streamError) sendChunk({}, "stop");
      }
    }
    if (!streamError && !leaseOwnershipLost) {
      sendChunk({}, "stop");
    }
    if (!leaseOwnershipLost) res.write("data: [DONE]\n\n");
    res.end();
  });

  // Express 5 forwards an unexpected rejection here. Once a filler has gone
  // out the response is already a 200 stream, so close it with the spoken
  // fallback line rather than cutting the avatar off mid-filler.
  llmRouter.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (!res.headersSent || res.writableEnded) return next(err);
    logger.error(
      { err, event: 'addie_voice_filler_fallback', reason: 'unexpected_error' },
      'Tavus: Unexpected voice turn failure after the stream opened; speaking the fallback line',
    );
    const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => res.write(`data: ${JSON.stringify({
      id: `chatcmpl-${uuidv4().replace(/-/g, '').slice(0, 28)}`,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'addie',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`);
    if (!res.destroyed) {
      chunk({ content: VOICE_FILLER_FALLBACK_LINE });
      chunk({}, 'stop');
      res.write('data: [DONE]\n\n');
    }
    res.end();
  });

  return { pageRouter, apiRouter, llmRouter };
}
