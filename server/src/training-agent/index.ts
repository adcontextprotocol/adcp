/**
 * Training agent route setup — multi-tenant.
 *
 * Mounts seven per-specialism tenants under `/api/training-agent/`:
 *   /sales, /signals, /governance, /creative, /creative-builder, /brand, /si
 *
 * Each tenant exposes its own MCP endpoint (`/<tenant>/mcp`) with bearer
 * auth + rate limiting. Health, JWKS, and adagents.json discovery live
 * at the parent prefix.
 *
 * Replaces the legacy single-URL `/mcp` and `/mcp-strict` routes (the
 * latter was a request-signing-required variant). Production agents are
 * registered per-tenant in AAO; storyboards target the per-tenant URL.
 */

import { Router } from 'express';
import { trainingGcsReportingRouter } from './gcs-reporting-routes.js';
import { mountCreativeFeaturesVerifier } from './creative-features-verifier.js';
import { TRAINING_AGENT_HOSTNAMES } from './config.js';
import type { Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { WorkOS } from '@workos-inc/node';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  anyOf,
  verifyApiKey,
  extractBearerToken,
  respondUnauthorized,
  requireSignatureWhenPresent,
  signatureErrorCodeFromCause,
  AuthError,
  type Authenticator,
  type AuthPrincipal,
} from '@adcp/sdk/server';
import { createLogger } from '../logger.js';
import { mountTenantRoutes } from './tenants/router.js';
import { INVENTORY_TENANT_IDS } from './tenants/inventory.js';
import { mountCreative33Sandbox } from './creative33/router.js';
import { toolsForTenant } from './tenants/tool-catalog.js';
import { createTrainingAgentServer, resolveServedAdcpVersionForTool } from './task-handlers.js';
import { servesUpperSnakeCodes } from './served-code-spelling.js';
import { runWithSessionContext, flushDirtySessions, startSessionCleanup } from './state.js';
import type { TrainingContext } from './types.js';
import { PUBLISHERS } from './publishers.js';
import { SIGNAL_PROVIDERS } from './signal-providers.js';
import { getPublicJwks } from './webhooks.js';
import { getAggregatedPublicJwks } from './tenants/signing.js';
import { WALKTHROUGH_FIXTURES } from './fixtures/verification-walkthrough/index.js';
import {
  TRAINING_REPORTING_CANONICALIZATION_BYTES,
  TRAINING_REPORTING_DEFINITION_BYTES,
  TRAINING_REPORTING_ROW_SCHEMA_BYTES,
  TRAINING_SOURCE_CALENDAR_DEFINITION_BYTES,
} from './reporting-reliability.js';
import {
  buildStrictRequestSigningAuthenticator,
  buildStrictRequiredRequestSigningAuthenticator,
  buildStrictRequiredLegacyRequestSigningAuthenticator,
  buildStrictForbiddenRequestSigningAuthenticator,
  enforceSigningWhenWebhookAuthPresent,
  mcpOperationResolver,
  STRICT_REQUIRED_FOR,
  STRICT_PROTOCOL_METHODS_REQUIRED_FOR,
} from './request-signing.js';
import { isWorkOSApiKeyFormat } from '../middleware/api-key-format.js';
import { buildGovernanceAgentCredentialAuthenticator } from './governance-agent-credentials.js';
import { buildPropertyListReferenceAuthenticator } from './property-list-reference-credentials.js';
import { createTrainingBuyerOAuthMiddleware, trainingBuyerOAuthConfig, trainingBuyerMetadata, trainingBuyerDocumentation, TRAINING_BUYER_METADATA_PATH } from './buyer-oauth.js';
import { requestPinsPreview } from './candidate-version.js';
import { collectionAuthorizationSelectors, declaredCollections } from './collections/card-catalog.js';
import { ensurePreviewSchemaBundle } from './schema-compat.js';

const logger = createLogger('training-agent-routes');

const TRAINING_AGENT_TOKEN = process.env.TRAINING_AGENT_TOKEN;
const DOCUMENTED_PUBLIC_TEST_AGENT_TOKEN = '1v8tAhASaUYYp4odoQ1PnMpdqNaMiTrCRqYo9OJp6IQ';
const PUBLIC_TEST_AGENT_TOKEN = process.env.PUBLIC_TEST_AGENT_TOKEN || DOCUMENTED_PUBLIC_TEST_AGENT_TOKEN;
const STARTUP_TIME = new Date().toISOString();

// WorkOS client for API key validation (reuses main app's credentials)
const workos = process.env.WORKOS_API_KEY && process.env.WORKOS_CLIENT_ID
  ? new WorkOS(process.env.WORKOS_API_KEY, { clientId: process.env.WORKOS_CLIENT_ID })
  : null;

/**
 * Security posture: the training agent is a public sandbox. Any valid AAO
 * dashboard API key authenticates — there is no org allowlist, no plan-tier
 * gate, no per-org quota check. Account-level isolation is provided
 * downstream via `scopedPrincipal` (idempotency is partitioned by
 * authPrincipal ⨯ account scope) and session state is keyed by
 * brand.domain / account_id. Training-agent data is non-sensitive by design.
 */
// Conformance handle documented in every test-kit header
// (static/compliance/source/test-kits/*.yaml, auth.api_key comment): agents
// SHOULD accept any Bearer matching `demo-<kit>-v<n>` so the suffix can rotate
// across spec versions without breaking previously-conformant agents.
const DEMO_TEST_KIT_KEY_PATTERN = /^demo-[a-z0-9]+(?:-[a-z0-9]+)*-v\d+$/;

function buildBearerAuthenticator(): Authenticator | null {
  if (!TRAINING_AGENT_TOKEN && !PUBLIC_TEST_AGENT_TOKEN && !workos) {
    return null; // dev mode: open
  }
  const staticKeys: Record<string, AuthPrincipal> = {};
  if (TRAINING_AGENT_TOKEN) staticKeys[TRAINING_AGENT_TOKEN] = { principal: 'static:primary' };
  if (PUBLIC_TEST_AGENT_TOKEN) {
    staticKeys[PUBLIC_TEST_AGENT_TOKEN] = {
      principal: 'static:public',
    };
  }

  const authenticators: Authenticator[] = [];
  if (Object.keys(staticKeys).length > 0) {
    authenticators.push(verifyApiKey({ keys: staticKeys }));
  }
  authenticators.push(verifyApiKey({
    verify: (token) => {
      if (!DEMO_TEST_KIT_KEY_PATTERN.test(token)) return null;
      // `extra.demo_token` flows through to BuyerAgentResolveInput.extra
      // (per @adcp/sdk@6.8.0 attachAuthInfo / bearerOnly forwarding) so
      // the BuyerAgentRegistry in buyer-agent-registry.ts can recognize
      // the prefix family. The raw bearer doesn't survive AdcpCredential
      // normalization (api_key carries SHA-256 hashed `key_id`); `extra`
      // is the documented escape hatch for prefix-based test conventions.
      return {
        principal: `static:demo:${token}`,
        extra: { demo_token: token },
      };
    },
  }));
  if (workos) {
    const workosClient = workos;
    authenticators.push(verifyApiKey({
      verify: async (token) => {
        if (!isWorkOSApiKeyFormat(token)) return null;
        const result = await workosClient.apiKeys.createValidation({ value: token });
        if (!result.apiKey) return null;
        const orgId = result.apiKey.owner.id;
        logger.info({ orgId }, 'Training agent: authenticated via AAO API key');
        return { principal: `workos:${orgId}` };
      },
    }));
  }
  if (authenticators.length === 0) return null;
  return authenticators.length === 1 ? authenticators[0] : anyOf(...authenticators);
}

// Lazy so strict signing authenticators build on first auth call —
// avoids reading the compliance test JWKS at module import time, which
// would break test setups that mock the compliance cache. Each strict route
// owns its own authenticator (#3338) so digest-profile and signing-profile
// variants do not falsely share verifier state with each other.
function lazySigningAuth(build: () => Authenticator): Authenticator {
  let built: Authenticator | null = null;
  return (req) => {
    if (!built) built = build();
    return built(req);
  };
}

/**
 * Public sandbox authenticator. Deliberately bearer-only: localhost storefronts
 * and SDK smoke tests may send signature headers from clients whose JWKS is not
 * publicly fetchable, and the sandbox should not fail before protocol flow.
 * Signing verifier coverage belongs to the `/mcp-strict*` routes below.
 */
function buildDefaultAuthenticator(): Authenticator | null {
  return buildBearerAuthenticator();
}

function rejectBearerOnStrictRequiredOps(inner: Authenticator, requiredOps: readonly string[]): Authenticator {
  const required = new Set(requiredOps);
  return async (req) => {
    const operation = mcpOperationResolver(req as { rawBody?: string });
    if (operation && required.has(operation)) {
      return null;
    }
    return inner(req);
  };
}

/**
 * Strict-route authenticator: same presence-gated composition wrapping
 * the strict signing verifier, plus two enforcement gates:
 *
 *   - `requiredFor: [...STRICT_REQUIRED_FOR, ...STRICT_PROTOCOL_METHODS_REQUIRED_FOR]`
 *     + `mcpOperationResolver` so unsigned calls to required AdCP operations
 *     (`create_media_buy`, `update_media_buy`, `sync_creatives`) AND unsigned
 *     calls to required JSON-RPC protocol methods (`tasks/cancel`) surface
 *     `request_signature_required` instead of admitting bearer. The resolver
 *     handles both namespaces so the union match works on a single flat list.
 *   - `enforceSigningWhenWebhookAuthPresent` wrapper so an unsigned
 *     webhook-registration carrying `push_notification_config.authentication`
 *     fires the same `request_signature_required` error (vector 027).
 *     Bearer-bypass is the exact downgrade this rule prevents.
 *
 * Non-required ops (list tools, get_products, get_adcp_capabilities)
 * still admit bearer so the grader can do setup probes without signing
 * infrastructure.
 */
function buildStrictAuthenticator(signingAuth: Authenticator): Authenticator | null {
  const bearerAuth = buildBearerAuthenticator();
  if (!bearerAuth) return null;
  const requiredOps = [...STRICT_REQUIRED_FOR, ...STRICT_PROTOCOL_METHODS_REQUIRED_FOR];
  const presenceGated = requireSignatureWhenPresent(
    signingAuth,
    rejectBearerOnStrictRequiredOps(bearerAuth, requiredOps),
    {
      requiredFor: requiredOps,
      resolveOperation: mcpOperationResolver,
    },
  );
  return enforceSigningWhenWebhookAuthPresent(presenceGated);
}

const defaultAuthenticator = buildDefaultAuthenticator();
const strictAuthenticator = buildStrictAuthenticator(lazySigningAuth(buildStrictRequestSigningAuthenticator));
const strictRequiredAuthenticator = buildStrictAuthenticator(lazySigningAuth(buildStrictRequiredRequestSigningAuthenticator));
const strictRequiredLegacyAuthenticator = buildStrictAuthenticator(
  lazySigningAuth(buildStrictRequiredLegacyRequestSigningAuthenticator),
);
const strictForbiddenAuthenticator = buildStrictAuthenticator(lazySigningAuth(buildStrictForbiddenRequestSigningAuthenticator));

/**
 * A request-signing error code spelled for the release the request pins: 4.0
 * spells it UPPER_SNAKE_CASE (#8885), 3.x lowercase. The verifier runs before
 * the call is dispatched, so only an explicit pin in an MCP `tools/call`
 * selects 4.x; an unpinned request gets the agent's default release.
 */
function signatureErrorForServedRelease<C extends string>(code: C, body: unknown): C {
  const call = body as { method?: unknown; params?: { name?: unknown; arguments?: unknown } } | undefined;
  const args = call?.method === 'tools/call' ? call.params?.arguments : undefined;
  if (typeof call?.params?.name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)) return code;
  const pinned = args as Record<string, unknown>;
  if (pinned.adcp_version === undefined && pinned.adcp_major_version === undefined) return code;
  const resolution = resolveServedAdcpVersionForTool(call.params.name, pinned);
  // A pin this route can't serve still names the release the caller reads.
  const release = resolution.ok
    ? resolution.servedVersion
    : typeof pinned.adcp_version === 'string' ? pinned.adcp_version : undefined;
  // The SDK types the code as its 3.x spelling; the 4.0 spelling is the same code.
  return release !== undefined && servesUpperSnakeCodes(release) ? code.toUpperCase() as C : code;
}

function buildRequireToken(authenticator: Authenticator | null) {
  return async function requireToken(req: Request, res: Response, next: NextFunction): Promise<void> {
    if (!authenticator) {
      // No tokens configured = dev mode, allow all
      res.locals.trainingPrincipal = 'anonymous';
      return next();
    }
    let principal: AuthPrincipal | null;
    try {
      principal = await authenticator(req);
    } catch (err) {
      logger.warn({ err }, 'Training agent: authentication error');
      const signatureError = signatureErrorCodeFromCause(err);
      if (signatureError) {
        respondUnauthorized(req, res, {
          signatureError: signatureErrorForServedRelease(signatureError, req.body),
          errorDescription: err instanceof AuthError ? err.publicMessage : 'Signature rejected.',
        });
        return;
      }
      const publicMessage = err instanceof AuthError ? err.publicMessage : 'Authentication failed';
      respondUnauthorized(req, res, { error: 'invalid_token', errorDescription: publicMessage });
      return;
    }
    if (!principal) {
      const hasCredentials = !!extractBearerToken(req);
      respondUnauthorized(req, res, {
        error: hasCredentials ? 'invalid_token' : 'invalid_request',
        errorDescription: hasCredentials
          ? 'Invalid bearer token. Use an AAO API key (from your dashboard) or a static test token.'
          : 'Missing bearer token. Use an AAO API key (from your dashboard) or a static test token.',
      });
      return;
    }
    res.locals.trainingPrincipal = principal.principal;
    next();
  };
}

const requireTokenDefault = buildRequireToken(defaultAuthenticator);
// Governance tenant routes additionally accept minted sandbox
// governance-agent credentials and property list reference credentials (the
// `auth_token` create_property_list issues), checked first so a valid one
// never reaches the WorkOS verifier (an invalid one falls through and fails
// that chain's key-format checks). They authenticate on no other route, and
// the tenant router limits each to its own surface.
const requireTokenGovernance = buildRequireToken(
  defaultAuthenticator
    ? anyOf(
      buildGovernanceAgentCredentialAuthenticator(),
      buildPropertyListReferenceAuthenticator(),
      defaultAuthenticator,
    )
    : null,
);
const requireTokenStrict = buildRequireToken(strictAuthenticator);
const requireTokenStrictRequired = buildRequireToken(strictRequiredAuthenticator);
const requireTokenStrictRequiredLegacy = buildRequireToken(strictRequiredLegacyAuthenticator);
const requireTokenStrictForbidden = buildRequireToken(strictForbiddenAuthenticator);

function getBaseUrl(req: Request): string {
  if (process.env.BASE_URL) return process.env.BASE_URL.replace(/\/$/, '');
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
  return `${proto}://${host}`;
}

/**
 * Public URL of this router mount for the request: origin plus mount path,
 * with no trailing slash. The discovery documents (`adagents.json`,
 * `brand.json`) build every agent URL from it, so each one is served by the
 * host and mount that served the document.
 *
 * One app serves the training agent at two places: at the root of a training
 * agent hostname (`test-agent.adcontextprotocol.org/sales/mcp`, host-based
 * dispatch in http.ts) and under `/api/training-agent` on every host
 * (`agenticadvertising.org/api/training-agent/sales/mcp`). `BASE_URL` names
 * only the apex, so pairing it with the root mount produced URLs that were
 * never served (`agenticadvertising.org/sales/mcp`).
 *
 * - A training agent hostname is taken from the request. It is checked
 *   against an allowlist (`TRAINING_AGENT_HOSTNAMES`), the same check http.ts
 *   dispatches on, so a spoofed Host or X-Forwarded-Host is never echoed.
 * - Any other host gets `BASE_URL` (the request's own origin in local dev,
 *   where it is unset), with the mount path the request came through.
 */
function getAgentBaseUrl(req: Request): string {
  const mountPath = req.baseUrl.replace(/\/+$/, '');
  const hostname = req.hostname?.toLowerCase();
  if (hostname && TRAINING_AGENT_HOSTNAMES.has(hostname)) {
    return `https://${hostname}${mountPath}`;
  }
  return `${getBaseUrl(req)}${mountPath}`;
}

const TENANT_IDS = ['signals', 'sales', 'governance', 'creative', 'creative-builder', 'brand', 'si'] as const;

/** Specialisms each tenant declares — surfaced in the adagents.json
 *  `_training_agent_tenants` discovery extension. Mirrors the per-tenant
 *  config builders in `tenants/<id>.ts`. */
const TENANT_SPECIALISMS: Record<typeof TENANT_IDS[number], readonly string[]> = {
  sales: ['sales-non-guaranteed', 'sales-guaranteed', 'sales-broadcast-tv', 'sales-dooh', 'sales-fixed-rate'],
  signals: ['signal-marketplace', 'signal-owned'],
  governance: [
    'governance-spend-authority',
    'governance-delivery-monitor',
    'property-lists',
    'collection-lists',
    'content-standards',
  ],
  creative: ['creative-ad-server'],
  'creative-builder': ['creative-template', 'creative-generative'],
  brand: ['brand-rights'],
  si: ['sponsored-intelligence'],
};

/** Maps each tenant to its brand-agent type for brand.json `agents[]`.
 *  Values must be valid per `static/schemas/source/enums/brand-agent-type.json`.
 *  `creative-builder` collapses to `creative` — the enum has no separate
 *  template/generative type and the description distinguishes them. */
const TENANT_BRAND_AGENT_TYPE: Record<typeof TENANT_IDS[number], 'sales' | 'signals' | 'governance' | 'creative' | 'brand'> = {
  sales: 'sales',
  signals: 'signals',
  governance: 'governance',
  creative: 'creative',
  'creative-builder': 'creative',
  brand: 'brand',
  si: 'sales',
};

const TENANT_BRAND_AGENT_DESCRIPTION: Record<typeof TENANT_IDS[number], string> = {
  sales: 'Training-agent sales tenant — non-guaranteed + guaranteed inventory across simulated publishers',
  signals: 'Training-agent signals tenant — signal marketplace + owned signals across simulated providers',
  governance: 'Training-agent governance tenant — spend authority, delivery monitoring, property/collection lists, content standards',
  creative: 'Training-agent creative tenant — creative ad server',
  'creative-builder': 'Training-agent creative-builder tenant — creative template + generative',
  brand: 'Training-agent brand tenant — brand rights and discovery',
  si: 'Training-agent SI tenant — SI Chat Protocol (si_get_offering, si_initiate_session, si_send_message, si_terminate_session)',
};

export function createTrainingAgentRouter(options: {
  storyboardCompat?: TrainingContext['storyboardCompat'];
  /** Test harnesses may disable the production request ceiling for exhaustive local evaluation. */
  disableRateLimit?: boolean;
} = {}): Router {
  const router = Router();
  const buyerOAuth = trainingBuyerOAuthConfig();
  const buyerOAuthOptions = { rateLimit: !options.disableRateLimit };
  const requireSalesAuth = buyerOAuth
    ? createTrainingBuyerOAuthMiddleware(buyerOAuth, requireTokenDefault, undefined, 'sandbox', buyerOAuthOptions)
    : requireTokenDefault;
  const requireReportingAuth = buyerOAuth
    ? createTrainingBuyerOAuthMiddleware(buyerOAuth, requireTokenDefault, undefined, 'private-reporting', buyerOAuthOptions)
    : requireTokenDefault;
  if (buyerOAuth) router.get(TRAINING_BUYER_METADATA_PATH, (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.json(trainingBuyerMetadata(buyerOAuth));
  });
  if (buyerOAuth) router.get('/sales/oauth', (_req, res) => {
    res.type('text/plain').send(trainingBuyerDocumentation(buyerOAuth));
  });

  startSessionCleanup();

  // Rate limiting: 1500 requests/minute per IP (in-memory, no DB dependency).
  // The training agent is a sandbox — bulk storyboard evaluation runs 3-4 MCP
  // calls per step across 27 storyboards (~600+ calls within a short window).
  const mcpRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 1500,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false, ip: false },
    handler: (_req: Request, res: Response) => {
      res.status(429).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Rate limit exceeded. Please try again later.' },
      });
    },
  });

  router.use('/sales/reporting', ...(!options.disableRateLimit ? [mcpRateLimiter] : []), requireReportingAuth, trainingGcsReportingRouter());

  // Public conformance verifier for provenance truth-of-claim storyboards
  // (adcp#8199). Unauthenticated by design, rate limited per IP, and serves
  // get_creative_features only. Mounted before the tenant routes so the
  // tenant resolver never sees it.
  mountCreativeFeaturesVerifier(router, { rateLimit: !options.disableRateLimit });

  // Per-tenant MCP routes — each tenant gets POST /<tenant>/mcp with bearer
  // auth + rate limiting. The tenant registry handles dispatch via
  // resolveByRequest(host, pathname).
  // The inventory tenants (#9025) are mounted beside the others but stay out
  // of TENANT_IDS, so the host's brand.json and adagents.json listings and
  // the legacy /mcp-strict routes are unchanged.
  mountTenantRoutes(router, [
    ...TENANT_IDS,
    ...(options.storyboardCompat?.version === '3.0' ? [] : INVENTORY_TENANT_IDS),
  ], {
    ...(!options.disableRateLimit && { rateLimit: mcpRateLimiter }),
    requireAuth: requireTokenDefault,
    requireSalesAuth,
    requireGovernanceAuth: requireTokenGovernance,
    storyboardCompat: options.storyboardCompat,
  });

  if (options.storyboardCompat?.version !== '3.0') {
    mountCreative33Sandbox(router, {
      ...(!options.disableRateLimit && { rateLimit: mcpRateLimiter }),
      requireAuth: requireTokenDefault,
    });
  }

  // Legacy single-URL `/mcp` route — preserved as a back-compat alias for
  // existing AAO entries, Sage/Addie configs, docs, and external storyboard
  // runners that target `test-agent.adcontextprotocol.org/mcp`. Serves the
  // v5 monolith (`createTrainingAgentServer`) so it advertises every tool
  // on one URL, the way it always has. Per-tenant URLs are the migration
  // target; this mount goes away once the references are cut over.
  function setLegacyCORS(res: Response): void {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, mcp-session-id, Signature, Signature-Input, Content-Digest');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Type');
  }

  async function legacyMcpHandler(req: Request, res: Response): Promise<void> {
    setLegacyCORS(res);
    res.setHeader('Deprecation', 'true');
    res.setHeader('Link', '</.well-known/adagents.json>; rel="successor-version"');
    let server: ReturnType<typeof createTrainingAgentServer> | null = null;
    try {
      const principal = (res.locals.trainingPrincipal as string | undefined) ?? 'anonymous';
      const ctx: TrainingContext = { mode: 'open', principal, ...(options.storyboardCompat && { storyboardCompat: options.storyboardCompat }) };
      server = createTrainingAgentServer(ctx);

      // Streamable HTTP transport requires both `application/json` and
      // `text/event-stream` in Accept; storyboard probes only send the
      // former. Add the missing one + propagate to rawHeaders so the
      // transport's Fetch wrapper sees it.
      const acceptHeader = req.headers.accept;
      const hasJson = typeof acceptHeader === 'string' && acceptHeader.includes('application/json');
      const hasSse = typeof acceptHeader === 'string' && acceptHeader.includes('text/event-stream');
      if (hasJson && !hasSse) {
        const rewritten = `${acceptHeader}, text/event-stream`;
        req.headers.accept = rewritten;
        const raw = (req as unknown as { rawHeaders?: string[] }).rawHeaders;
        if (Array.isArray(raw)) {
          for (let i = 0; i < raw.length; i += 2) {
            if (raw[i].toLowerCase() === 'accept') raw[i + 1] = rewritten;
          }
        }
      }

      // Served-release shaping reads the hosted preview's published bundle.
      if (requestPinsPreview(req.body)) await ensurePreviewSchemaBundle();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);
      logger.debug({ method: req.body?.method, route: 'legacy /mcp' }, 'Training agent: legacy request');
      await runWithSessionContext(async () => {
        await transport.handleRequest(req, res, req.body);
        await flushDirtySessions();
      });
    } catch (error) {
      logger.error({ error, route: 'legacy /mcp' }, 'Training agent: legacy request error');
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message: 'Internal server error' },
        });
      }
    } finally {
      await server?.close().catch(() => {});
    }
  }

  router.options('/mcp', (_req: Request, res: Response) => {
    setLegacyCORS(res);
    res.status(204).end();
  });
  router.post('/mcp', mcpRateLimiter, requireTokenDefault, legacyMcpHandler);
  router.get('/mcp', (_req: Request, res: Response) => {
    setLegacyCORS(res);
    res.setHeader('Allow', 'POST, OPTIONS');
    res.status(405).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: 'Method not allowed. Use POST for MCP requests.' },
    });
  });

  // Per-tenant strict MCP routes — `/<tenant>/mcp-strict` is the
  // conformance grader target for the `signed_requests` storyboard.
  // Same v5 monolith handler as the legacy `/mcp` mount, but stamped
  // with `ctx.strict = true` so `get_adcp_capabilities` advertises
  // `request_signing.required_for: STRICT_REQUIRED_FOR` and
  // `request_signing.protocol_methods_required_for:
  // STRICT_PROTOCOL_METHODS_REQUIRED_FOR`, and the verifier rejects
  // unsigned mutating AdCP calls AND unsigned JSON-RPC protocol-method
  // calls (e.g. `tasks/cancel`) with `request_signature_required`
  // (vector 001). One handler shared across all tenants —
  // request-signing is a transport-layer property, not
  // specialism-specific, so the strict route doesn't need v6 platform
  // dispatch. The default `/<tenant>/mcp` continues to serve the v6
  // framework as a bearer-authenticated public sandbox with no request-signing
  // advertisement or enforcement.
  function makeStrictMcpHandler(
    digestMode?: 'either' | 'required' | 'forbidden',
    legacySigningProfile = false,
  ) {
    return async function strictMcpHandler(req: Request, res: Response): Promise<void> {
      setLegacyCORS(res);
      let server: ReturnType<typeof createTrainingAgentServer> | null = null;
      try {
        const principal = (res.locals.trainingPrincipal as string | undefined) ?? 'anonymous';
        const ctx: TrainingContext = {
          mode: 'open',
          principal,
          strict: true,
          ...(digestMode !== undefined && { digestMode }),
          ...(legacySigningProfile && { legacySigningProfile }),
          ...(options.storyboardCompat && { storyboardCompat: options.storyboardCompat }),
        };
        server = createTrainingAgentServer(ctx);

        const acceptHeader = req.headers.accept;
        const hasJson = typeof acceptHeader === 'string' && acceptHeader.includes('application/json');
        const hasSse = typeof acceptHeader === 'string' && acceptHeader.includes('text/event-stream');
        if (hasJson && !hasSse) {
          const rewritten = `${acceptHeader}, text/event-stream`;
          req.headers.accept = rewritten;
          const raw = (req as unknown as { rawHeaders?: string[] }).rawHeaders;
          if (Array.isArray(raw)) {
            for (let i = 0; i < raw.length; i += 2) {
              if (raw[i].toLowerCase() === 'accept') raw[i + 1] = rewritten;
            }
          }
        }

        if (requestPinsPreview(req.body)) await ensurePreviewSchemaBundle();
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        await server.connect(transport);
        logger.debug({ method: req.body?.method, route: req.originalUrl ?? req.url }, 'Training agent: strict request');
        await runWithSessionContext(async () => {
          await transport.handleRequest(req, res, req.body);
          await flushDirtySessions();
        });
      } catch (error) {
        logger.error({ error, route: req.originalUrl ?? req.url }, 'Training agent: strict request error');
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32603, message: 'Internal server error' },
          });
        }
      } finally {
        await server?.close().catch(() => {});
      }
    };
  }

  const strictMcpHandler = makeStrictMcpHandler();
  const strictRequiredMcpHandler = makeStrictMcpHandler('required');
  const strictRequiredLegacyMcpHandler = makeStrictMcpHandler('required', true);
  const strictForbiddenMcpHandler = makeStrictMcpHandler('forbidden');

  for (const tenantId of TENANT_IDS) {
    router.options(`/${tenantId}/mcp-strict`, (_req: Request, res: Response) => {
      setLegacyCORS(res);
      res.status(204).end();
    });
    router.post(`/${tenantId}/mcp-strict`, mcpRateLimiter, requireTokenStrict, strictMcpHandler);
    router.get(`/${tenantId}/mcp-strict`, (_req: Request, res: Response) => {
      setLegacyCORS(res);
      res.setHeader('Allow', 'POST, OPTIONS');
      res.status(405).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Method not allowed. Use POST for MCP requests.' },
      });
    });

    router.options(`/${tenantId}/mcp-strict-required`, (_req: Request, res: Response) => {
      setLegacyCORS(res);
      res.status(204).end();
    });
    router.post(`/${tenantId}/mcp-strict-required`, mcpRateLimiter, requireTokenStrictRequired, strictRequiredMcpHandler);
    router.get(`/${tenantId}/mcp-strict-required`, (_req: Request, res: Response) => {
      setLegacyCORS(res);
      res.setHeader('Allow', 'POST, OPTIONS');
      res.status(405).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Method not allowed. Use POST for MCP requests.' },
      });
    });

    // Same required-digest policy as `/mcp-strict-required`, verified under
    // the AdCP 3.0/3.1 legacy signing profile (Base64URL sf-binary) and
    // advertising only pre-3.2 releases. `/mcp-strict-required` is pinned to
    // the 3.2 profile, which MUST NOT accept a legacy token, so 3.0/3.1
    // signers and the frozen 3.0 vectors that need required coverage use
    // this route instead.
    router.options(`/${tenantId}/mcp-strict-required-legacy`, (_req: Request, res: Response) => {
      setLegacyCORS(res);
      res.status(204).end();
    });
    router.post(`/${tenantId}/mcp-strict-required-legacy`, mcpRateLimiter, requireTokenStrictRequiredLegacy, strictRequiredLegacyMcpHandler);
    router.get(`/${tenantId}/mcp-strict-required-legacy`, (_req: Request, res: Response) => {
      setLegacyCORS(res);
      res.setHeader('Allow', 'POST, OPTIONS');
      res.status(405).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Method not allowed. Use POST for MCP requests.' },
      });
    });

    router.options(`/${tenantId}/mcp-strict-forbidden`, (_req: Request, res: Response) => {
      setLegacyCORS(res);
      res.status(204).end();
    });
    router.post(`/${tenantId}/mcp-strict-forbidden`, mcpRateLimiter, requireTokenStrictForbidden, strictForbiddenMcpHandler);
    router.get(`/${tenantId}/mcp-strict-forbidden`, (_req: Request, res: Response) => {
      setLegacyCORS(res);
      res.setHeader('Allow', 'POST, OPTIONS');
      res.status(405).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Method not allowed. Use POST for MCP requests.' },
      });
    });
  }

  // Health check
  router.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'healthy', service: 'training-agent' });
  });

  // The Core reporting offering pins these immutable bytes by SHA-256. Serve
  // them directly (not through res.json) so a consumer's digest covers the
  // exact advertised payload.
  router.get('/reporting/schemas/delivery-summary-v1.json', (_req: Request, res: Response) => {
    res.type('application/schema+json').set('Cache-Control', 'public, max-age=31536000, immutable')
      .send(TRAINING_REPORTING_ROW_SCHEMA_BYTES);
  });
  router.get('/reporting/definitions/delivery-summary-v1.json', (_req: Request, res: Response) => {
    res.type('application/vnd.adcp.reporting-definition+json').set('Cache-Control', 'public, max-age=31536000, immutable')
      .send(TRAINING_REPORTING_DEFINITION_BYTES);
  });
  router.get('/reporting/definitions/source-calendar-billing-v1.json', (_req: Request, res: Response) => {
    res.type('application/vnd.adcp.reporting-definition+json').set('Cache-Control', 'public, max-age=31536000, immutable')
      .send(TRAINING_SOURCE_CALENDAR_DEFINITION_BYTES);
  });
  router.get('/reporting/canonicalization/billing-rows-v1.json', (_req: Request, res: Response) => {
    res.type('application/vnd.adcp.reporting-canonicalization+json').set('Cache-Control', 'public, max-age=31536000, immutable')
      .send(TRAINING_REPORTING_CANONICALIZATION_BYTES);
  });

  // JWKS for webhook-signature verification by buyers (RFC 7517).
  // Public keys only — the emitter holds the private half.
  // JWKS aggregates every signing purpose the training agent publishes:
  //   - shared webhook-delivery key (adcp_use: 'webhook-signing', deprecated
  //     but retained for the existing key's 3.x compatibility window)
  //   - per-tenant signing keys (request-signing plus specialism purposes)
  //   - governance signing key (adcp_use: 'governance-signing')
  // Buyer verifiers filter by adcp_use + kid to find the right one.
  router.get('/.well-known/jwks.json', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    const aggregated = getAggregatedPublicJwks();
    // Dedupe by kid — the shared webhook key and per-tenant keys are
    // minted with disjoint kid namespaces, but a future config that
    // collides them would otherwise publish two entries with the same
    // kid and different keys (verifiers pick at random).
    const seen = new Set<string>();
    const keys = [...getPublicJwks().keys, ...aggregated.keys].filter(k => {
      const kid = typeof k.kid === 'string' ? k.kid : undefined;
      if (!kid) return true; // un-kid'd keys can't dedupe; pass through
      if (seen.has(kid)) {
        logger.warn({ kid }, 'duplicate kid in aggregated JWKS; dropping later occurrence');
        return false;
      }
      seen.add(kid);
      return true;
    });
    res.json({ keys });
  });

  // brand.json discovery — house portfolio variant per
  // `static/schemas/source/brand.json` oneOf[3]. Declares AAO as the house
  // operating the training agent and lists each tenant's MCP endpoint as a
  // typed brand_agent_entry. Buyer-side verifiers fetching brand.json from
  // a deployment of this agent get a schema-conformant single-tier document
  // suitable for end-to-end verification storyboards.
  //
  // Single-tier (no `brand_refs[]`, no `house_domain`). Per-publisher /
  // multi-tier fixtures (Sportshaus / StreamHaus / Northwind from the
  // verification walkthrough) come in a follow-up PR.
  router.get('/.well-known/brand.json', (req: Request, res: Response) => {
    const agentBase = getAgentBaseUrl(req);
    const jwksUri = `${agentBase}/.well-known/jwks.json`;
    const agents = TENANT_IDS.map(tenantId => ({
      type: TENANT_BRAND_AGENT_TYPE[tenantId],
      id: `aao_training_agent_${tenantId.replace(/-/g, '_')}`,
      url: `${agentBase}/${tenantId}/mcp`,
      jwks_uri: jwksUri,
      description: TENANT_BRAND_AGENT_DESCRIPTION[tenantId],
    }));

    // Vary on the forwarding headers `getAgentBaseUrl(req)` reads — a shared cache
    // that keyed only on path would otherwise serve a poisoned host back to
    // every subsequent caller (every agents[].url, jwks_uri, brands[0].url is
    // derived from these headers). Same defense applies to `adagents.json`
    // below.
    res.setHeader('Vary', 'X-Forwarded-Host, X-Forwarded-Proto, Host');
    res.setHeader('Cache-Control', 'public, max-age=300');
    if (req.query.compat === '3.0') {
      res.json({
        $schema: '/schemas/brand.json',
        version: '1.0',
        agents,
        contact: {
          name: 'AdCP Training Agent',
          email: 'hello@agenticadvertising.org',
        },
        last_updated: STARTUP_TIME,
      });
      return;
    }
    res.json({
      $schema: '/schemas/brand.json',
      version: '1.0',
      house: {
        domain: 'adcontextprotocol.org',
        name: 'Ad Context Protocol',
        architecture: 'branded_house',
        agents,
      },
      brands: [
        {
          id: 'adcp_training_agent',
          names: [{ en_US: 'AdCP Training Agent' }],
          url: agentBase,
          keller_type: 'master',
          industries: ['advertising'],
          description: 'Reference sandbox for AdCP — multi-tenant agent simulating sales, signals, governance, creative, and brand specialisms for conformance testing and education.',
          agents,
        },
      ],
      // Buy-side operator authorization — entities permitted to represent this
      // house when buying. The S7 brand-specialist lab resolves this to teach
      // the operator axis (who acts FOR the brand), distinct from the agents[]
      // declaration (which agents the brand operates) and the sell-side
      // delegation in adagents.json.
      authorized_operators: [
        { domain: 'agenticadvertising.org', brands: ['*'], scopes: ['all'] },
      ],
      contact: {
        name: 'AdCP Training Agent',
        email: 'hello@agenticadvertising.org',
      },
      last_updated: STARTUP_TIME,
    });
  });

  // Verification-walkthrough fixtures — schema-conformant brand.json /
  // adagents.json documents simulating the multi-tier chain from
  // docs/verification/overview (Northwind / StreamHaus / Sportshaus Holdings).
  // Mounted at /fixtures/walkthrough/<role>/.well-known/<doc> so a buyer
  // agent can be pointed at the training agent's host and walk the chain
  // end-to-end against simulated publisher / sub-brand / parent-house
  // surfaces.
  //
  // `X-Robots-Tag: noindex` so search engines don't index these as if the
  // fictional publishers were real. The fixtures' `description` fields and
  // `*.example` domains carry the "test artifact" framing in-body — adding
  // a top-level `x_test_fixture` flag would fail brand.json oneOf[3]'s
  // `additionalProperties: false`.
  for (const [role, docs] of Object.entries(WALKTHROUGH_FIXTURES)) {
    for (const [filename, body] of Object.entries(docs)) {
      const path = `/fixtures/walkthrough/${role}/.well-known/${filename}`;
      router.options(path, (_req: Request, res: Response) => {
        setLegacyCORS(res);
        res.status(204).end();
      });
      router.get(path, (_req: Request, res: Response) => {
        setLegacyCORS(res);
        res.setHeader('X-Robots-Tag', 'noindex');
        res.setHeader('Vary', 'X-Forwarded-Host, X-Forwarded-Proto, Host');
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.json(body);
      });
    }
  }

  // adagents.json discovery. Schema-conformant per
  // `static/schemas/source/adagents.json`:
  //   - `authorized_agents[]` is a discriminated union — sales agents use
  //     `inline_properties`/`property_list_id`, signals agents use
  //     `signal_ids`/`signal_tags`. Governance/creative/brand tenants don't
  //     fit this shape (they're not inventory or data sellers) and are
  //     surfaced via the `_training_agent_tenants` discovery extension below.
  //   - `signals` and `signal_tags` are top-level catalog declarations the
  //     signals agent's `signal_tags` entry references.
  const SIGNAL_TAG_VALUES = ['automotive', 'geo', 'retail', 'demographic', 'identity', 'contextual', 'first_party'];
  router.get('/.well-known/adagents.json', (req: Request, res: Response) => {
    const agentUrl = getAgentBaseUrl(req);

    // Every agent URL below is derived from the serving host (see
    // getAgentBaseUrl), so caches must key on it as brand.json's do.
    res.setHeader('Vary', 'X-Forwarded-Host, X-Forwarded-Proto, Host');
    res.json({
      $schema: '/schemas/adagents.json',
      contact: {
        name: 'AdCP Training Agent',
        url: 'https://adcontextprotocol.org',
      },
      authorized_agents: [
        {
          url: `${agentUrl}/sales/mcp`,
          authorized_for: 'AdCP training — sales (programmatic + guaranteed)',
          authorization_type: 'inline_properties',
          properties: PUBLISHERS.flatMap(pub =>
            pub.properties.map(prop => ({
              identifier_type: prop.identifierType,
              identifier_value: prop.identifierValue,
              name: prop.name,
              supported_channels: prop.channels,
              tags: prop.tags,
            })),
          ),
        },
        // The collections the sales agent sells, scoped by collection
        // selectors: every collection each publisher declares below. Response
        // copies of these collections (include_collections, list_collections)
        // are verified against this file (#8181).
        {
          url: `${agentUrl}/sales/mcp`,
          authorized_for: 'AdCP training — sales (collections: shows, podcasts, creator channels)',
          authorization_type: 'inline_properties',
          properties: PUBLISHERS
            .filter(pub => (pub.shows?.length ?? 0) > 0)
            .flatMap(pub => pub.properties.map(prop => ({
              identifier_type: prop.identifierType,
              identifier_value: prop.identifierValue,
              name: prop.name,
              supported_channels: prop.channels,
              tags: prop.tags,
            }))),
          collections: collectionAuthorizationSelectors(),
        },
        {
          url: `${agentUrl}/signals/mcp`,
          authorized_for: 'AdCP training — signals (marketplace + owned)',
          authorization_type: 'signal_tags',
          signal_tags: SIGNAL_TAG_VALUES,
        },
      ],
      // The publishers' collection declarations. This shared file speaks for
      // several publishers, so each carries its publisher_domain. Anchored
      // facts live here; a selling agent's card copy wins only on its closed
      // list of display fields.
      collections: declaredCollections(),
      signals: SIGNAL_PROVIDERS.flatMap(provider =>
        provider.signals.map(signal => ({
          id: signal.signalAgentSegmentId,
          name: signal.name,
          description: signal.description,
          value_type: signal.valueType,
          tags: signal.tags,
          ...(signal.categories && { allowed_values: signal.categories }),
          ...(signal.range && { range: signal.range }),
        })),
      ),
      signal_tags: {
        automotive: { name: 'Automotive signals', description: 'Vehicle ownership, purchase intent, and service signals' },
        geo: { name: 'Geographic signals', description: 'Location, mobility, and foot traffic signals' },
        retail: { name: 'Retail signals', description: 'Purchase behavior, loyalty, and shopping signals' },
        demographic: { name: 'Demographic signals', description: 'Income, life stage, and household signals' },
        identity: { name: 'Identity signals', description: 'Cross-device and household identity signals' },
        contextual: { name: 'Contextual signals', description: 'Content category, sentiment, and page-level signals' },
        first_party: { name: 'First-party signals', description: 'Publisher subscriber and CDP audience signals' },
      },
      // Custom extension (allowed under schema's additionalProperties:true).
      // Lists all six per-specialism tenants so a developer hitting
      // adagents.json gets the full multi-tenant picture in one request —
      // even for tenants that don't fit the schema's authorized_agents
      // discriminator (governance, creative, creative-builder, brand).
      _training_agent_tenants: TENANT_IDS.map(tenantId => ({
        tenant_id: tenantId,
        url: `${agentUrl}/${tenantId}/mcp`,
        specialisms: TENANT_SPECIALISMS[tenantId],
        tools: toolsForTenant(tenantId, { storyboardCompat: options.storyboardCompat }),
      })),
      last_updated: STARTUP_TIME,
    });
  });

  logger.info({ tenants: TENANT_IDS }, 'Training agent routes configured');
  return router;
}
