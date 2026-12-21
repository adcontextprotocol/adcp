import type { Agent, AgentHealth, AgentStats, ProbeErrorKind } from "./types.js";
import { Cache } from "./cache.js";
import { getPropertyIndex } from "@adcp/sdk";
import { FormatsService } from "./formats.js";
import { AAO_UA_HEALTH_CHECK } from "./config/user-agents.js";
import { logOutboundRequest } from "./db/outbound-log-db.js";
import { safeFetch } from "./utils/url-security.js";
import { logger } from "./logger.js";
import { promises as dnsPromises } from "node:dns";
import { agentConfigAuthFields, type SdkAuth } from "./services/sdk-auth-adapter.js";
import {
  AddieTransientTransportError,
  readTransientTransportMetadata,
  withSdkSafeTransport,
  type TransientTransportMetadata,
} from "./utils/sdk-safe-fetch.js";
import { isComplianceRefreshAccessFailure } from "./services/compliance-refresh-authorization.js";
import { A2A_AGENT_CARD_PATH } from "./lib/a2a-agent-card.js";

export interface ClassifiedProbeError {
  kind: ProbeErrorKind;
  /** Actionable hint for humans — what to fix, not what failed */
  message: string;
  /** Raw underlying error string for debugging / detail expansion */
  raw: string;
}

/**
 * Walk an Error's `cause` chain and collect codes / messages so the SDK's
 * wrapped errors (e.g. "Failed to discover MCP endpoint" wrapping a real
 * ENOTFOUND) can still be classified by the original cause.
 */
function collectErrorChain(error: unknown): { codes: Set<string | number>; messages: string[]; names: Set<string> } {
  const codes = new Set<string | number>();
  const messages: string[] = [];
  const names = new Set<string>();
  let current: unknown = error;
  let depth = 0;
  while (current && depth < 8) {
    if (current instanceof Error) {
      if (current.name) names.add(current.name);
      if (current.message) messages.push(current.message);
      const code = (current as { code?: string | number }).code;
      if (code !== undefined) codes.add(code);
      current = (current as { cause?: unknown }).cause;
    } else if (typeof current === 'string') {
      messages.push(current);
      break;
    } else {
      break;
    }
    depth++;
  }
  return { codes, messages, names };
}

/**
 * Translate an MCP probe failure into a structured classification with an
 * actionable hint for humans. Registration mismatches (wrong path, missing
 * auth, A2A advertised at the host root) and network failures all surface
 * as opaque "MCP connection failed" errors today; this classifier puts the
 * likely cause up front so dashboard users notice. See adcp#3066.
 */
export function classifyMCPError(error: unknown): ClassifiedProbeError {
  const { codes, messages, names } = collectErrorChain(error);
  const joined = messages.join(' | ');
  const raw = messages[0] || String(error ?? '');

  // Network reachability — checked first because the SDK wraps DNS errors
  // into a generic "Failed to discover MCP endpoint" string. The cause
  // chain still surfaces ENOTFOUND / ECONNREFUSED / ETIMEDOUT codes.
  const NETWORK_CODES = new Set(['ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNRESET']);
  for (const c of codes) if (typeof c === 'string' && NETWORK_CODES.has(c)) {
    return {
      kind: 'unreachable',
      message: 'Agent host is unreachable. Check that the URL is correct and the host is running.',
      raw,
    };
  }
  // Some SDK paths surface DNS failures as a literal `getaddrinfo ENOTFOUND` line.
  if (/getaddrinfo|enotfound|econnrefused|etimedout|fetch failed.*timeout|host.*unreachable/i.test(joined)) {
    return {
      kind: 'unreachable',
      message: 'Agent host is unreachable. Check that the URL is correct and the host is running.',
      raw,
    };
  }

  // SDK auth errors — endpoint exists but requires credentials. Anchor on
  // typed error names and explicit phrasing; avoid bare "401" matches that
  // would false-positive on stack traces or response bodies that mention
  // status codes incidentally.
  if (
    names.has('AuthenticationRequiredError') ||
    names.has('AuthenticationCredentialsRejectedError') ||
    names.has('NeedsAuthorizationError') ||
    /\brequires?\b.*\b(auth|authoriz)/i.test(joined) ||
    /\bauthentication\s+required\b/i.test(joined) ||
    /\bwww-authenticate\b/i.test(joined) ||
    /\bunauthorized\b/i.test(joined) ||
    /\bforbidden\b/i.test(joined)
  ) {
    return {
      kind: 'auth_required',
      message: 'MCP endpoint requires authentication. Save an auth token or OAuth client credentials, then re-probe.',
      raw,
    };
  }

  // SDK couldn't find an MCP endpoint at any of the candidate paths.
  // Anchor on the SDK's explicit phrasing — bare "404" matches were too
  // loose (a successful handshake whose tool call later 404s would have
  // been mis-classified).
  if (/\b(failed\s+to\s+)?discover\s+mcp\s+endpoint\b/i.test(joined) ||
      /\bno\s+mcp\s+endpoint\b/i.test(joined)) {
    return {
      kind: 'wrong_path',
      message: `No MCP endpoint at this URL. The agent may live at a sub-path (e.g. /mcp, /adcp/mcp) or be advertised as A2A in ${A2A_AGENT_CARD_PATH} — check the registered URL.`,
      raw,
    };
  }

  return { kind: 'unknown', message: `MCP connection failed: ${raw}`, raw };
}

/** Delays before each MCP probe retry after a transient transport failure. */
const DEFAULT_TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [500, 1500];
/**
 * No retry starts once the probe has run this long, so the retries stay
 * inside the crawler's 10s health race and do not keep running after it.
 */
const DEFAULT_TRANSIENT_RETRY_BUDGET_MS = 6000;
/**
 * The longest Retry-After the probe waits out. A longer one, and any 429,
 * ends the probe instead: retrying would only spend more of the request
 * budget of an agent that is asking us to back off.
 */
const MAX_TRANSIENT_RETRY_DELAY_MS = 2000;
/** How long a transient failure stays cached, so repeated reads cannot multiply probes. */
const TRANSIENT_HEALTH_CACHE_TTL_MS = 60_000;

/**
 * The transient transport failure behind a probe error, if any: an
 * AddieTransientTransportError raised by the SDK safe fetch, the SDK's own
 * rate-limit error, or a retryable network code or status in the cause
 * chain. Network policy refusals (SSRF blocks) are never transient.
 */
function transientTransportFailure(error: unknown): TransientTransportMetadata | null {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth += 1) {
    if (current instanceof AddieTransientTransportError) return current.metadata;
    if ((current as { name?: unknown }).name === 'AgentRateLimitedError') {
      const { status, retryAfterMs } = current as { status?: unknown; retryAfterMs?: unknown };
      return {
        status: typeof status === 'number' ? status : 429,
        ...(typeof retryAfterMs === 'number' && { retryAfterMs }),
      };
    }
    current = (current as { cause?: unknown }).cause;
  }
  return readTransientTransportMetadata(error);
}

function describeTransientFailure(failure: TransientTransportMetadata): string {
  if (failure.status === 429) return 'rate limited (HTTP 429)';
  if (failure.status !== undefined) return `HTTP ${failure.status}`;
  if (failure.code && /TIMEDOUT|TIMEOUT/.test(failure.code)) return `timed out (${failure.code})`;
  if (failure.code) return `connection error (${failure.code})`;
  return 'transport error';
}

/**
 * Classify an MCP probe that failed transiently on every attempt. The SDK
 * folds these failures into its generic "Failed to discover MCP endpoint",
 * which would otherwise read as a wrong registration (adcp#9583).
 */
export function classifyTransientProbeFailure(
  failure: TransientTransportMetadata,
  attempts: number,
  raw: string,
): ClassifiedProbeError {
  const detail = describeTransientFailure(failure);
  return {
    kind: 'transient',
    message:
      `Agent was temporarily unavailable during the health check: ${detail} on ` +
      `${attempts} attempt${attempts === 1 ? '' : 's'}. This is usually temporary; the registry re-checks automatically.`,
    raw: raw ? `${detail}; ${raw}` : detail,
  };
}

/**
 * The delay before retrying after `failure`, or undefined when the agent
 * asked us to back off (any 429, or a Retry-After beyond the cap).
 */
function transientRetryDelayMs(baseMs: number, failure: TransientTransportMetadata): number | undefined {
  if (failure.status === 429) return undefined;
  const requested = failure.retryAfterMs ?? 0;
  if (requested > MAX_TRANSIENT_RETRY_DELAY_MS) return undefined;
  return Math.max(baseMs, requested);
}

/**
 * How long a previously confirmed-online agent keeps its online status
 * through transient probe failures. Measured from the last successful
 * check, so an agent that stays unreachable goes offline after this window
 * instead of on the first blip. 13h carries an agent through two
 * consecutive 6-hourly crawls, with room for crawl drift.
 */
export const TRANSIENT_ONLINE_GRACE_MS = 13 * 60 * 60 * 1000;

/** The persisted fields of the previous health snapshot that carry-over reads. */
export interface PreviousHealthSnapshot {
  online: boolean;
  checked_at: Date | string;
  response_time_ms: number | null;
  tools_count: number | null;
  resources_count: number | null;
}

/**
 * Settle a transient probe failure against the agent's previous snapshot.
 * A transient failure is not evidence that the agent is gone: an agent
 * confirmed online within {@link TRANSIENT_ONLINE_GRACE_MS} stays online
 * with its last confirmed check time and tool counts, and the transient
 * failure is reported in `error`. Every other result passes through.
 */
export function settleTransientHealth(
  health: AgentHealth,
  previous: PreviousHealthSnapshot | undefined,
  now: Date = new Date(),
): AgentHealth {
  if (health.online || health.error_kind !== 'transient' || !previous?.online) return health;
  const lastConfirmed = new Date(previous.checked_at);
  const age = now.getTime() - lastConfirmed.getTime();
  if (!Number.isFinite(age) || age < 0 || age > TRANSIENT_ONLINE_GRACE_MS) return health;
  return {
    online: true,
    checked_at: lastConfirmed.toISOString(),
    ...(previous.response_time_ms !== null && { response_time_ms: previous.response_time_ms }),
    ...(previous.tools_count !== null && { tools_count: previous.tools_count }),
    ...(previous.resources_count !== null && { resources_count: previous.resources_count }),
    error: `Last health check failed transiently; showing the last confirmed status. ${health.error ?? ''}`.trim(),
    error_kind: 'transient',
    ...(health.error_detail !== undefined && { error_detail: health.error_detail }),
  };
}

/**
 * The SDK sometimes wraps DNS / connection failures into a generic outer
 * message ("Failed to discover MCP endpoint" listing the candidate paths
 * it tried) without exposing the underlying cause. The cause-chain walk in
 * `classifyMCPError` cannot recover the original `ENOTFOUND` in that case,
 * so a registered host that doesn't resolve mis-classifies as `wrong_path`.
 *
 * Disambiguate with a quick DNS lookup. Run only when the classifier already
 * said `wrong_path` so successful probes pay no extra cost. Returns true if
 * the hostname genuinely doesn't resolve, in which case the caller upgrades
 * the classification to `unreachable`.
 */
async function isHostUnreachableDns(url: string, timeoutMs = 1500): Promise<boolean> {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return false;
  }
  try {
    await Promise.race([
      dnsPromises.lookup(hostname),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('dns_lookup_timeout')), timeoutMs),
      ),
    ]);
    return false;
  } catch (err: any) {
    return err?.code === 'ENOTFOUND' || err?.code === 'EAI_NONAME' || err?.code === 'EAI_AGAIN';
  }
}

function healthProbeHeaders(auth?: SdkAuth): Record<string, string> {
  const headers: Record<string, string> = { 'User-Agent': AAO_UA_HEALTH_CHECK };
  const authFields = agentConfigAuthFields(auth);
  if (authFields.auth_token) {
    headers['Authorization'] = `Bearer ${authFields.auth_token}`;
  } else if (authFields.headers?.Authorization) {
    headers['Authorization'] = authFields.headers.Authorization;
  } else if (authFields.oauth_tokens?.access_token) {
    headers['Authorization'] = `Bearer ${authFields.oauth_tokens.access_token}`;
  }
  return headers;
}

function shouldSendHealthFallbackAuth(agent: Agent): boolean {
  if (!agent.health_check_url) return false;
  try {
    const healthUrl = new URL(agent.health_check_url);
    const agentUrl = new URL(agent.url);
    return healthUrl.protocol === 'https:' && healthUrl.origin === agentUrl.origin;
  } catch {
    return false;
  }
}

export class HealthChecker {
  private healthCache: Cache<AgentHealth>;
  private statsCache: Cache<AgentStats>;
  private formatsService: FormatsService;
  private transientRetryDelaysMs: readonly number[];
  private transientRetryBudgetMs: number;

  constructor(
    cacheTtlMinutes: number = 15,
    options: { transientRetryDelaysMs?: readonly number[]; transientRetryBudgetMs?: number } = {},
  ) {
    this.healthCache = new Cache<AgentHealth>(cacheTtlMinutes);
    this.statsCache = new Cache<AgentStats>(cacheTtlMinutes);
    this.formatsService = new FormatsService();
    this.transientRetryDelaysMs = options.transientRetryDelaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
    this.transientRetryBudgetMs = options.transientRetryBudgetMs ?? DEFAULT_TRANSIENT_RETRY_BUDGET_MS;
  }

  async checkHealth(agent: Agent, auth?: SdkAuth, forceRefresh = false, checkpoint?: () => Promise<void>): Promise<AgentHealth> {
    // Skip cache when auth is provided — manual owner-triggered refresh
    // wants fresh data. Periodic crawls (no auth) keep the cache.
    // `forceRefresh` covers the same intent for a manual refresh of an
    // agent with no saved auth, which would otherwise still read the
    // stale unauthed cache entry.
    if (!auth && !forceRefresh) {
      const cached = this.healthCache.get(agent.url);
      if (cached) return cached;
    }

    const health = await this.performHealthCheck(agent, auth, checkpoint);
    await checkpoint?.();
    // Don't write authed probe results back to the shared cache —
    // tools_count discovered with credentials may differ from what
    // the agent exposes publicly, and the cache feeds unauthed reads.
    // A transient failure is cached only briefly, so the next crawl or
    // owner refresh re-probes while repeated public reads cannot multiply
    // probes against an agent that is already struggling.
    if (!auth) {
      if (health.error_kind === 'transient') this.healthCache.set(agent.url, health, TRANSIENT_HEALTH_CACHE_TTL_MS);
      else this.healthCache.set(agent.url, health);
    }
    return health;
  }

  private async performHealthCheck(agent: Agent, auth?: SdkAuth, checkpoint?: () => Promise<void>): Promise<AgentHealth> {
    const startTime = Date.now();
    const protocol = agent.protocol || "mcp";

    // Only try the protocol the agent declares
    const health = protocol === "a2a"
      ? await this.tryA2A(agent, startTime, auth, checkpoint)
      : await this.tryMCP(agent, startTime, auth, checkpoint);

    logOutboundRequest({
      agent_url: agent.url,
      request_type: 'health_check',
      user_agent: AAO_UA_HEALTH_CHECK,
      response_time_ms: health.response_time_ms ?? (Date.now() - startTime),
      success: health.online,
      error_message: health.error,
    });

    return health;
  }

  /**
   * One MCP probe through the SSRF-safe SDK transport. Every transient
   * failure the transport raises is recorded in `observed`, because the
   * SDK's endpoint discovery folds those errors into a generic
   * "Failed to discover MCP endpoint" that no longer carries them.
   */
  private async getMCPAgentInfo(
    agent: Agent,
    auth: SdkAuth | undefined,
    observed: TransientTransportMetadata[],
    checkpoint?: () => Promise<void>,
  ) {
    // Use AdCPClient to handle MCP protocol complexity (sessions, SSE, etc.)
    const { AdCPClient } = await import("@adcp/sdk");
    const options = withSdkSafeTransport({ userAgent: AAO_UA_HEALTH_CHECK });
    const safeFetchFn = options.transport.fetchFn;
    // Observe only: the request still goes through the SDK safe fetch, so
    // its private-address, redirect and size checks apply to every attempt.
    options.transport.fetchFn = (async (input, init) => {
      try {
        return await safeFetchFn(input, init);
      } catch (error) {
        if (error instanceof AddieTransientTransportError) observed.push(error.metadata);
        throw error;
      }
    }) as typeof fetch;
    const multiClient = new AdCPClient([{
      id: "health-check",
      name: "Health Checker",
      agent_uri: agent.url,
      protocol: "mcp",
      ...agentConfigAuthFields(auth),
    }], options);
    const client = multiClient.agent("health-check");

    await checkpoint?.();
    return client.getAgentInfo();
  }

  private async tryMCP(agent: Agent, startTime: number, auth?: SdkAuth, checkpoint?: () => Promise<void>): Promise<AgentHealth> {
    let lastError: unknown;
    let transient: TransientTransportMetadata | null = null;
    let attempts = 0;
    for (;;) {
      attempts += 1;
      const observed: TransientTransportMetadata[] = [];
      try {
        const agentInfo = await this.getMCPAgentInfo(agent, auth, observed, checkpoint);
        const responseTime = Date.now() - startTime;

        return {
          online: true,
          checked_at: new Date().toISOString(),
          response_time_ms: responseTime,
          tools_count: agentInfo.tools.length,
          resources_count: (agentInfo as any).resources?.length || 0,
        };
      } catch (error: unknown) {
        if (isComplianceRefreshAccessFailure(error)) throw error;
        lastError = error;
        const kind = classifyMCPError(error).kind;
        // The SDK's generic discovery failure carries no cause, so a
        // transient failure seen on any candidate path makes "no MCP
        // endpoint" unproven. Any other outcome is transient only when the
        // final error itself is: a protocol error after a successful
        // connection is not masked by a blip seen on the way.
        transient = transientTransportFailure(error)
          ?? (kind === 'wrong_path' ? observed.at(-1) ?? null : null);
        // A missing or rejected credential is a definitive answer.
        if (!transient || kind === 'auth_required') break;
        const baseDelay = this.transientRetryDelaysMs[attempts - 1];
        const delayMs = baseDelay === undefined ? undefined : transientRetryDelayMs(baseDelay, transient);
        if (delayMs === undefined || Date.now() - startTime + delayMs > this.transientRetryBudgetMs) break;
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }

    await checkpoint?.();
    let classified = classifyMCPError(lastError);
    // A transient transport failure says nothing about the registered
    // path, so it must not surface as "No MCP endpoint at this URL".
    if (transient && classified.kind !== 'auth_required' && classified.kind !== 'unreachable') {
      classified = classifyTransientProbeFailure(transient, attempts, classified.raw);
    }
    // Disambiguate `wrong_path` vs unreachable: when the SDK swallows
    // the DNS cause, a non-resolving host looks identical to a host
    // that's up but missing the MCP endpoint. A targeted DNS probe is
    // the only signal left.
    if (classified.kind === 'wrong_path' && await isHostUnreachableDns(agent.url)) {
      classified = {
        kind: 'unreachable',
        message: 'Agent host is unreachable. Check that the URL is correct and the host is running.',
        raw: classified.raw,
      };
    }
    const fallback = await this.tryHealthCheckFallback(agent, startTime, classified, auth, checkpoint);
    if (fallback) return fallback;
    return {
      online: false,
      checked_at: new Date().toISOString(),
      error: classified.message,
      error_kind: classified.kind,
      error_detail: classified.raw,
    };
  }

  /**
   * Liveness-only fallback for MCP probe failures. Sellers blocked by other
   * discovery issues (path-prefixed MCP endpoints, auth-required handshakes,
   * etc.) can register a health_check_url; we GET it and treat any 2xx as
   * "online." The fallback never populates type or tools — protocol probe
   * is still the source of truth for capabilities. See adcp#3066.
   *
   * Routed through `safeFetch` so the validated URL can't be redirected to
   * cloud metadata or RFC1918 ranges between save time and dial time.
   */
  private async tryHealthCheckFallback(
    agent: Agent,
    startTime: number,
    classified: ClassifiedProbeError,
    auth?: SdkAuth,
    checkpoint?: () => Promise<void>,
  ): Promise<AgentHealth | null> {
    if (!agent.health_check_url) return null;
    try {
      await checkpoint?.();
      const response = await safeFetch(agent.health_check_url, {
        method: "GET",
        headers: healthProbeHeaders(shouldSendHealthFallbackAuth(agent) ? auth : undefined),
        signal: AbortSignal.timeout(5000),
        maxRedirects: 0,
      });
      if (!response.ok) return null;
      return {
        online: true,
        checked_at: new Date().toISOString(),
        response_time_ms: Date.now() - startTime,
        // tools_count / resources_count intentionally absent — fallback
        // is liveness-only; the surfaced error preserves the underlying
        // MCP failure so dashboards can still flag the discovery gap.
        error: `Liveness via health_check_url; protocol probe failed: ${classified.message}`,
        error_kind: classified.kind,
        error_detail: classified.raw,
      };
    } catch (err) {
      if (isComplianceRefreshAccessFailure(err)) throw err;
      // Don't surface fallback fetch failures to the dashboard — the MCP
      // error is the load-bearing signal. Log for debuggability.
      logger.debug({ err, agentUrl: agent.url, healthUrl: agent.health_check_url }, 'health_check_url fallback failed');
      return null;
    }
  }

  private async tryA2A(agent: Agent, startTime: number, auth?: SdkAuth, checkpoint?: () => Promise<void>): Promise<AgentHealth> {
    try {
      const agentCardUrl = `${agent.url.replace(/\/$/, "")}${A2A_AGENT_CARD_PATH}`;
      const headers = healthProbeHeaders(auth);
      await checkpoint?.();
      const response = await fetch(agentCardUrl, {
        headers,
        signal: AbortSignal.timeout(5000),
        // Don't let the saved Authorization header travel to a different
        // origin via a 302 — if the agent host gets compromised that's a
        // credential exfil vector.
        redirect: 'error',
      });

      if (!response.ok) {
        return {
          online: false,
          checked_at: new Date().toISOString(),
          error: `A2A agent card not found (HTTP ${response.status})`,
        };
      }

      const agentCard = (await response.json()) as any;
      const responseTime = Date.now() - startTime;

      // Agent card exists, agent supports A2A
      const toolsCount = agentCard.tools?.length || agentCard.capabilities?.length || 0;

      return {
        online: true,
        checked_at: new Date().toISOString(),
        response_time_ms: responseTime,
        tools_count: toolsCount,
      };
    } catch (error) {
      if (isComplianceRefreshAccessFailure(error)) throw error;
      return {
        online: false,
        checked_at: new Date().toISOString(),
        error: error instanceof Error ? error.message : "A2A connection failed",
      };
    }
  }

  async getStats(agent: Agent, auth?: SdkAuth, forceRefresh = false, checkpoint?: () => Promise<void>): Promise<AgentStats> {
    if (!auth && !forceRefresh) {
      const cached = this.statsCache.get(agent.url);
      if (cached) return cached;
    }

    const stats = await this.fetchStats(agent, auth, forceRefresh, checkpoint);
    await checkpoint?.();
    if (!auth) this.statsCache.set(agent.url, stats);
    return stats;
  }

  private async fetchStats(agent: Agent, auth?: SdkAuth, forceRefresh = false, checkpoint?: () => Promise<void>): Promise<AgentStats> {
    const stats: AgentStats = {};

    try {
      if (agent.type === "sales") {
        // Use PropertyIndex if available (populated by crawler)
        const index = getPropertyIndex();
        const authorizations = index.getAgentAuthorizations(agent.url);

        if (authorizations && authorizations.properties.length > 0) {
          stats.property_count = authorizations.properties.length;
          stats.publishers = authorizations.publisher_domains;
          stats.publisher_count = authorizations.publisher_domains.length;
        }
      } else if (agent.type === "creative") {
        // For creative agents, get format count from FormatsService
        try {
          await checkpoint?.();
          const formatsProfile = await this.formatsService.getFormatsForAgent(agent, auth, forceRefresh);
          if (formatsProfile.formats && formatsProfile.formats.length > 0) {
            stats.creative_formats = formatsProfile.formats.length;
          }
        } catch (error) {
          if (isComplianceRefreshAccessFailure(error)) throw error;
          // Creative format listing failed
        }
      }
    } catch (error) {
      if (isComplianceRefreshAccessFailure(error)) throw error;
      // Stats are optional, failure is ok
    }

    return stats;
  }

  clearCache(): void {
    this.healthCache.clear();
    this.statsCache.clear();
  }
}
