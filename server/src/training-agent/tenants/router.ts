/**
 * Express router for path-routed multi-tenant training agent.
 *
 * Mounts:
 *   /<tenant>/mcp                   — MCP transport for the tenant
 *   /<tenant>/.well-known/brand.json — per-tenant brand discovery
 *
 * The host-level shared brand.json (listing all tenant public keys) is
 * mounted at the parent training-agent router level, not here.
 */

import { liveUpdatesCapability } from '../live-creative-updates.js';
import { createHash } from 'node:crypto';
import { Router, type Request, type Response, type RequestHandler } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { AdcpError, type AdcpCredential } from '@adcp/sdk/server';
import { createLogger } from '../../logger.js';
import { runWithAccountIdAliasScope, runWithSessionContext, flushDirtySessions } from '../state.js';
import { createRegistryHolder, pickStateStore, resolveTenantHost, type RegistryHolder } from './registry.js';
import { createIdentity33Runtime, type Identity33Runtime } from '../identity33/runtime.js';
import { requestPinsPreview, TRAINING_AGENT_SERVES_HOSTED_PREVIEW } from '../candidate-version.js';
import { IDENTITY33_ROUTE, PROPOSAL_NEGOTIATION_PROFILE_PATHS } from '../lab-route-paths.js';
import { getReplayStore } from '../request-signing.js';
import { advertiseIdentity33Capabilities, requireIdentity33, signedRequestUrl } from '../identity33/route.js';
import { getTrainingGovernanceIssuer } from '../canonical-base.js';
import {
  GOVERNANCE_AGENT_CREDENTIAL_EXTRA_KEY,
  HOSTED_GRADER_CREDENTIAL_EXTRA_KEY,
  governanceAgentCredentialFromRequest,
  hostedGraderCredentialFromRequest,
  isGovernanceAgentCredentialPrincipal,
  isGovernanceAgentCredentialRequestAllowed,
  isHostedGraderCredentialPrincipal,
  isHostedGraderCredentialRequestAllowed,
  type GovernanceAgentCredentialExtra,
  type HostedGraderCredentialExtra,
} from '../governance-agent-credentials.js';
import { buildSignedRevocationList } from '../governance-revocations.js';
import {
  PROPERTY_LIST_REFERENCE_EXTRA_KEY,
  isPropertyListReferencePrincipal,
  isPropertyListReferenceRequestAllowed,
  propertyListReferenceFromRequest,
  type PropertyListReferenceExtra,
} from '../property-list-reference-credentials.js';
import {
  resolveTrainingSalesRequestContext,
  salesCapabilityProjection,
  TRAINING_SALES_CAPABILITIES,
} from '../v6-sales-platform.js';
import {
  TRAINING_AGGREGATE_FREQUENCY_CAPPING,
  TRAINING_PACKAGE_FREQUENCY_CAPPING,
} from '../frequency-caps.js';
import { handleComplyTestController } from '../comply-test-controller.js';
import { TRAINING_ACCEPTED_GOVERNANCE_AGENTS } from '../account-handlers.js';
import {
  adcpError,
  acceptancePolicyDiscoveryCapability,
  creativePreviewCapability,
  resolveServedAdcpVersion,
  resolveServedAdcpVersionForTool,
  supportedCanonicalFormatsCapability,
} from '../task-handlers.js';
import { codesAsReceived, codesForServedRelease, runWithServedCodeRelease } from '../served-code-spelling.js';
import { sellerOptimizedDeclarationForVersion, sellerOptimizedFeatureFlags } from '../seller-optimized-budget.js';
import { supportsAccountChangeFeed, supportsAccountSurfaces33, TRAINING_AGENT_REGISTERS_ACCOUNT_SURFACES_33, supportsBiddingPolicyCapability, TRAINING_BIDDING_POLICY_CAPABILITY, supportsGetProductsRejected, supportsReliableReporting, supportsReportingStatus, supportsSalesFixedRate, supportsSellerGovernanceDiscovery, TRAINING_AGENT_CURRENT_ADCP_VERSION, TRAINING_AGENT_DEFAULT_ADCP_VERSION, TRAINING_AGENT_INVENTORY_SUPPORTED_RELEASE_VERSIONS, TRAINING_AGENT_STABLE_REGISTRY_VERSIONS, TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS, type TrainingContext } from '../types.js';
import { TRAINING_AGENT_URL, getAgentUrl, getIdentityBaseUrl } from '../config.js';
import { complianceScenariosForServedVersion } from '../compliance-scenarios.js';
import { omitFieldsAddedAfterRelease, servedLifecycleTools, servedReleaseEnum } from '../served-release-fields.js';
import { legacyHmacFallbackForServedRelease } from '../webhook-signing-capability.js';
import { toolsForTenant } from './tool-catalog.js';
import { runWithReleaseLineEcho } from './release-line-echo.js';
import { redactConflictEnvelopeInBody } from '../conflict-envelope.js';
import { proposalCapabilitiesForProfile } from '../proposal-negotiation-profiles.js';
import { runWithTrainingTaskScope, trainingTaskScope } from '../mcp-task-store.js';
import { PUBLISHERS } from '../publishers.js';
import { trainingBuyerAgentRegistry } from '../buyer-agent-registry.js';
import { TRAINING_AUDIENCE_ACTIVATION_METHODS } from '../product-factory.js';
import { PRINCIPAL_CAPABILITY, PRINCIPAL_SECTIONS_33, SELLER_WEBHOOK_SIGNING_ALGORITHMS } from '../principal.js';
import {
  REPORTING_SUBSCRIPTIONS_FEATURE,
  SUBSCRIPTIONS_CAPABILITY,
  subscriptionOfferings,
} from '../reporting-subscriptions.js';
import { ACCOUNT_REQUESTS_CAPABILITY, ACCOUNT_REQUESTS_FEATURE } from '../account-requests.js';
import { TRAINING_ASSIGNMENT_OPERATIONS } from '../assignment-operations.js';
import { applyHoldCapabilities } from '../holds/capabilities.js';
import { FORCE_HOLD_UNAVAILABLE, supportsHolds33 } from '../holds/service.js';
import { grantFor, grantPermits, loadSandbox } from '../account-sandbox.js';
import { projectCollectionCapabilities } from '../collections/capabilities.js';
import { supportsCollections33 } from '../collections/card-catalog.js';
import { SEED_COLLECTION_SCENARIO } from '../collections/seed-collection.js';
import { INVENTORY_COMPLY_SCENARIOS, INVENTORY_TENANT_IDS, INVENTORY_TENANT_PROFILES, handleInventorySandboxClock, handleInventorySandboxWorld, handleInventorySimulationTruth, handleInventoryWinShareCut, handleInventoryConversionCut, handleInventoryReportingGap, handleInventoryClearingPriceShift, isAdserverKindTenant, isInventoryTenant } from './inventory.js';
import { SIMULATION_TRUTH_SCENARIO } from '../inventory-sim/truth-scenario.js';
import { SANDBOX_WORLD_SCENARIO } from '../inventory-sim/sandbox-world.js';
import { PLACE_CATALOG_VERSION, placeSystem, placeType, resolveGeoPlaces } from '../inventory-sim/geo-places.js';
import { SANDBOX_CLOCK_SCENARIO } from '../inventory-sim/sandbox-clock.js';
import { WIN_SHARE_CUT_SCENARIO } from '../inventory-sim/win-share-cut-scenario.js';
import { CONVERSION_CUT_SCENARIO } from '../inventory-sim/conversion-cut-scenario.js';
import { REPORTING_GAP_SCENARIO } from '../inventory-sim/reporting-gap-scenario.js';
import { CLEARING_PRICE_SHIFT_SCENARIO } from '../inventory-sim/clearing-price-shift-scenario.js';

const logger = createLogger('training-agent-tenant-router');
const PRODUCT_WHOLESALE_EVENTS = ['product.created', 'product.updated', 'product.priced', 'product.removed'] as const;
const SIGNAL_WHOLESALE_EVENTS = ['signal.created', 'signal.updated', 'signal.priced', 'signal.removed'] as const;
const TRAINING_PUBLISHER_DOMAINS = PUBLISHERS.map(publisher => publisher.domain);
const TRAINING_PRIMARY_CHANNELS = Array.from(new Set(PUBLISHERS.flatMap(publisher => publisher.channels)));

// The SDK infers protocols from tool names. A few creative tools are shared
// with the media-buy package, so creative-only tenants otherwise inherit a
// false `media_buy` claim. Keep the public contract aligned with each route's
// actual protocol surface; conformance selection treats every claim as an
// obligation.
const TENANT_PROTOCOLS: Readonly<Record<string, readonly string[]>> = {
  sales: ['media_buy', 'creative'],
  signals: ['signals'],
  governance: ['governance'],
  creative: ['creative'],
  'creative-builder': ['creative'],
  brand: ['brand'],
  si: ['sponsored_intelligence'],
  ...Object.fromEntries(INVENTORY_TENANT_IDS.map(id => [id, ['media_buy']])),
};

const OPERATOR_UNIT_BRIDGE_TENANTS = new Set([
  'sales',
  'signals',
  'governance',
  'creative',
  'creative-builder',
]);
const OPERATOR_UNIT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

function isValidOperatorUnit(value: unknown): value is { id: string; name?: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const unit = value as Record<string, unknown>;
  if (Object.keys(unit).some(key => key !== 'id' && key !== 'name')) return false;
  if (
    typeof unit.id !== 'string'
    || unit.id.length === 0
    || unit.id.length > 255
    || !OPERATOR_UNIT_ID_RE.test(unit.id)
  ) return false;
  return unit.name === undefined
    || (typeof unit.name === 'string' && unit.name.length > 0 && unit.name.length <= 200);
}

function explicitlyRequestsPreOperatorUnitVersion(args: Record<string, unknown>): boolean {
  return typeof args.adcp_version === 'string' && /^3\.(?:0|1)(?:[.-]|$)/.test(args.adcp_version);
}

function installConflictEnvelopeRedaction(res: Response): void {
  const originalWriteHead = res.writeHead.bind(res);
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);
  let bufferedHead: unknown[] | undefined;
  const chunks: Buffer[] = [];
  const toBuffer = (chunk: unknown, encoding?: BufferEncoding): Buffer => {
    if (Buffer.isBuffer(chunk)) return chunk;
    if (typeof chunk === 'string') return Buffer.from(chunk, encoding);
    if (chunk instanceof Uint8Array) return Buffer.from(chunk);
    return Buffer.from(String(chunk), encoding);
  };

  res.writeHead = ((...args: unknown[]) => {
    const headers = (typeof args[1] === 'string' ? args[2] : args[1]) as Record<string, unknown> | undefined;
    const contentType = Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === 'content-type')?.[1];
    if (typeof contentType === 'string' && contentType.includes('application/json')) {
      const clonedHeaders = { ...headers };
      bufferedHead = typeof args[1] === 'string'
        ? [args[0], args[1], clonedHeaders]
        : [args[0], clonedHeaders];
      return res;
    }
    return Reflect.apply(originalWriteHead, res, args);
  }) as typeof res.writeHead;

  res.write = ((chunk: unknown, ...args: unknown[]) => {
    if (!bufferedHead) return Reflect.apply(originalWrite, res, [chunk, ...args]);
    const encoding = typeof args[0] === 'string' ? args[0] as BufferEncoding : undefined;
    chunks.push(toBuffer(chunk, encoding));
    const callback = args.find(value => typeof value === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  }) as typeof res.write;

  res.end = ((chunk?: unknown, ...args: unknown[]) => {
    if (!bufferedHead) return Reflect.apply(originalEnd, res, [chunk, ...args]);
    if (chunk !== undefined && chunk !== null) {
      const encoding = typeof args[0] === 'string' ? args[0] as BufferEncoding : undefined;
      chunks.push(toBuffer(chunk, encoding));
    }
    const rewritten = redactConflictEnvelopeInBody(Buffer.concat(chunks).toString('utf8'));
    const headersIndex = typeof bufferedHead[1] === 'string' ? 2 : 1;
    const headers = bufferedHead[headersIndex] as Record<string, unknown>;
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-length') delete headers[key];
    }
    headers['content-length'] = Buffer.byteLength(rewritten);
    Reflect.apply(originalWriteHead, res, bufferedHead);
    return Reflect.apply(originalEnd, res, [rewritten, ...args]);
  }) as typeof res.end;
}

const SALES_LEGACY_CAPABILITY_SCENARIOS = [
  'force_creative_status',
  'force_media_buy_status',
  'simulate_delivery',
  'simulate_budget_spend',
] as const;

const SALES_THREE_ZERO_COMPLY_SCENARIOS = [
  ...SALES_LEGACY_CAPABILITY_SCENARIOS,
  'force_create_media_buy_arm',
  'force_task_completion',
  'seed_product',
  'seed_pricing_option',
  'seed_creative',
  'seed_media_buy',
  'seed_creative_format',
] as const;

const SALES_CURRENT_SCENARIOS = [
  ...SALES_LEGACY_CAPABILITY_SCENARIOS,
  'force_create_media_buy_arm',
  'force_media_buy_confirmation',
  'force_get_products_arm',
  'force_task_completion',
  'force_creative_purge',
  'force_upstream_unavailable',
  'seed_account',
  'seed_product',
  'seed_pricing_option',
  'seed_creative',
  'seed_media_buy',
  'seed_creative_format',
  'seed_measurement_catalog',
  'compact_product_lifecycle_probe',
  'compact_direct_buy_lifecycle_probe',
  'reporting_core_lifecycle_probe',
  'reliable_reporting_core_integrity_probe',
  'reliable_reporting_managed_delivery_probe',
  'reliable_reporting_reconciled_billing_probe',
  'query_provenance_audit_observations',
  'evaluate_distributed_brand_resolution',
] as const;

function bearerToken(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const scheme = 'bearer';
    if (
      auth.length > scheme.length
      && auth.slice(0, scheme.length).toLowerCase() === scheme
      && (auth[scheme.length] === ' ' || auth[scheme.length] === '\t')
    ) {
      const token = auth.slice(scheme.length + 1).trim();
      if (token.length > 0) return token;
    }
  }
  const legacy = req.headers['x-adcp-auth'];
  return typeof legacy === 'string' && legacy.length > 0 ? legacy : undefined;
}

function apiKeyCredential(req: Request, principal: string): { kind: 'api_key'; key_id: string } {
  // Mirror @adcp/sdk's verifyApiKey key_id shape: SHA-256(token), truncated
  // to 32 hex chars. The tenant router uses custom Express middleware, so it
  // must bridge the credential field that serve().attachAuthInfo would have
  // stamped for the SDK's buyer-agent registry.
  const token = bearerToken(req) ?? principal;
  return {
    kind: 'api_key',
    key_id: createHash('sha256').update(token).digest('hex').slice(0, 32),
  };
}

function salesComplyScenarios(
  storyboardCompat: TrainingContext['storyboardCompat'] | undefined,
  servedVersion?: string,
): string[] {
  if (storyboardCompat?.version === '3.0') return [...SALES_THREE_ZERO_COMPLY_SCENARIOS];
  const withReporting = supportsReliableReporting(servedVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION)
    ? [...SALES_CURRENT_SCENARIOS]
    : SALES_CURRENT_SCENARIOS.filter(scenario => (
      scenario !== 'reporting_core_lifecycle_probe'
      && scenario !== 'reliable_reporting_core_integrity_probe'
      && scenario !== 'reliable_reporting_managed_delivery_probe'
      && scenario !== 'reliable_reporting_reconciled_billing_probe'
    ));
  // The hold scenario ships with `sales-fixed-rate`; older pins neither see
  // the specialism nor the scenario that grades it.
  const current = supportsSalesFixedRate(servedVersion)
    ? withReporting
    : withReporting.filter(scenario => scenario !== 'force_media_buy_confirmation');
  const withChangeFeed = supportsAccountChangeFeed(servedVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION)
    ? [...current, 'expire_account_change_cursor']
    : current;
  // Experimental 3.3: grants, account timezone, and the sandbox clock. A
  // seller that lists the probe MUST also list reset_state, which unpins the
  // clock and undoes the probe's changes before each storyboard.
  const withAccounts33 = supportsAccountSurfaces33(servedVersion)
    ? [...withChangeFeed, 'reporting_subscription_probe', 'reset_state']
    : withChangeFeed;
  // Experimental 3.3 collection cards: change cards to drive card webhooks.
  return supportsCollections33(servedVersion)
    ? [...withAccounts33, SEED_COLLECTION_SCENARIO]
    : withAccounts33;
}

function salesCapabilityScenarios(
  storyboardCompat: TrainingContext['storyboardCompat'] | undefined,
  servedVersion?: string,
): string[] {
  // Capability discovery advertises only the scenarios the served release's
  // schema allows. comply_test_controller list_scenarios is not limited by
  // that enum, so the frozen 3.0 facade still lists its seed scenarios there.
  return complianceScenariosForServedVersion(
    salesComplyScenarios(storyboardCompat, servedVersion),
    storyboardCompat?.version === '3.0' ? '3.0' : servedVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION,
  );
}

/**
 * Per-tenant connect-handle-close serializer.
 *
 * The framework hands us one `DecisioningAdcpServer` instance per tenant.
 * Each MCP request creates a fresh `StreamableHTTPServerTransport`,
 * `.connect()`s the shared server to it, handles the request, and
 * `.close()`s. Two requests against the same tenant overlap mid-handler
 * and the second `.connect()` throws "Already connected to a transport"
 * — surfaced as intermittent 500s under back-to-back load (adcp#4084).
 *
 * Serialize the connect-handle-close window per tenant so the shared
 * server only ever has one transport bound at a time. Throughput is
 * gated by the in-flight request's wallclock; the storyboard runner's
 * sequential dispatch makes this a non-issue in practice, and the
 * compliance heartbeat runs once per agent at a time. A future fix
 * could pool servers per tenant for true parallelism — this lock is
 * the minimum-mass correctness change.
 *
 * Lock scope intentionally includes `flushDirtySessions` (DB I/O) and
 * `server.close()`, not just `connect`/`handleRequest`. Session state
 * mutations from request N must be persisted before request N+1 runs
 * against the same shared server — narrowing the lock to just the
 * transport window would race on the in-memory session-context state
 * the v5 handlers mutate. DB-flush latency is acceptable here because
 * the training agent's call pattern is sequential per tenant in the
 * storyboard runner / heartbeat. Don't narrow the lock without first
 * partitioning session state per request.
 */
const tenantLocks = new Map<string, Promise<unknown>>();

async function withTenantLock<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  const previous = tenantLocks.get(tenantId) ?? Promise.resolve();
  // Chain this work after the prior in-flight request and store the new
  // tail in the map. `.catch(() => {})` keeps the chain alive if a prior
  // request rejects — the next waiter still gets to run. The original
  // caller's rejection propagates via the `next` promise we return below
  // (`.then(fn)` keeps the success/failure shape from `fn` itself); only
  // the chain-keepalive copy swallows the prior error. Don't "fix" the
  // catch by removing it: without it, one rejected request poisons every
  // subsequent same-tenant request via the shared map entry.
  //
  // The map entry is one promise per tenant; we don't GC because the
  // cost is constant in N tenants (small, fixed set: sales/signals/
  // governance/creative/creative-builder/brand) and the entry is
  // overwritten on every call.
  const next = previous.catch(() => {}).then(fn);
  tenantLocks.set(tenantId, next);
  return next;
}

function setCORSHeaders(res: Response): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, mcp-session-id, Signature, Signature-Input, Content-Digest');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Type');
}

/**
 * Tenant MCP handler. The tenantId is bound at route definition (each
 * tenant gets its own Express route — `parent.post('/${tenantId}/mcp')`),
 * so dispatch resolves against the canonical host + tenant path the
 * registry was registered with — independent of the actual request URL.
 * Same code path works for host-based dispatch
 * (`test-agent.adcontextprotocol.org/sales/mcp`) and the local mount
 * (`/api/training-agent/sales/mcp`).
 */
function tenantMcpHandler(
  holder: RegistryHolder,
  tenantId: string,
  storyboardCompat?: TrainingContext['storyboardCompat'],
  proposalNegotiationProfile?: TrainingContext['proposalNegotiationProfile'],
  previewHolder?: RegistryHolder,
) {
  // Releases this route serves: inventory registries accept bundled GA lines;
  // a route with a preview registry serves every advertised release; every
  // other route uses the stable registry's releases.
  const routeVersions = isInventoryTenant(tenantId)
    ? TRAINING_AGENT_INVENTORY_SUPPORTED_RELEASE_VERSIONS
    : previewHolder
      ? TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS
      : TRAINING_AGENT_STABLE_REGISTRY_VERSIONS;
  return async (req: Request, res: Response): Promise<void> => {
    setCORSHeaders(res);

    wrapTenantToolDiscoveryProjection(req, res, tenantId, storyboardCompat);
    wrapTenantCapabilitiesProjection(
      req,
      res,
      tenantId,
      storyboardCompat,
      proposalNegotiationProfile,
      routeVersions,
    );
    // Bridge `res.locals.trainingPrincipal` (set by the upstream
    // `requireAuth` middleware) onto `req.auth` so the framework's MCP
    // transport surfaces it as `ctx.authInfo` to platform handlers
    // (`accounts.upsert`, `accounts.list`, etc.). Without this bridge,
    // the framework runs without auth context and per-buyer-agent
    // billing gates can't read the calling principal.
    //
    // Shape mirrors what `serve({ authenticate })` would set in
    // @adcp/sdk's serve.js — `clientId` carries the principal string,
    // `scopes` is empty (api-key path doesn't surface OAuth scopes).
    // The training-agent's bearer auth produces `static:demo:<token>`
    // / `static:primary` / `workos:<orgId>` principal shapes; downstream
    // gates dispatch on those prefixes.
    const principal = res.locals.trainingPrincipal as string | undefined;
    // A minted governance-agent credential authenticates as exactly one
    // seller URL, only on the governance tenant, and only for the seller's
    // side of the governance loop. Re-verify it here and stamp the verified
    // scope on the trusted auth bridge; nothing request-supplied reaches it.
    let governanceAgentCredential: GovernanceAgentCredentialExtra | undefined;
    if (isGovernanceAgentCredentialPrincipal(principal)) {
      const claims = tenantId === 'governance' ? governanceAgentCredentialFromRequest(req) : null;
      if (!claims) {
        setCORSHeaders(res);
        res.status(401).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'This credential is not valid for this endpoint.' },
        });
        return;
      }
      if (!isGovernanceAgentCredentialRequestAllowed(req.body)) {
        setCORSHeaders(res);
        res.status(403).json({
          jsonrpc: '2.0',
          id: (req.body as { id?: unknown } | undefined)?.id ?? null,
          error: {
            code: -32001,
            message: 'A seller governance credential may only call check_governance (execution checks) and report_plan_adjustment.',
          },
        });
        return;
      }
      governanceAgentCredential = { agent_url: claims.agentUrl, nonce: claims.nonce };
    }
    // A minted hosted-grader credential authenticates as the one fixed
    // hosted-grader buyer agent, only on the governance tenant, and only for
    // the buyer side of its own run (#7758). Same re-verification and trusted
    // stamping as the seller credential above.
    let hostedGraderCredential: HostedGraderCredentialExtra | undefined;
    if (isHostedGraderCredentialPrincipal(principal)) {
      const claims = tenantId === 'governance' ? hostedGraderCredentialFromRequest(req) : null;
      if (!claims) {
        setCORSHeaders(res);
        res.status(401).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'This credential is not valid for this endpoint.' },
        });
        return;
      }
      if (!isHostedGraderCredentialRequestAllowed(req.body)) {
        setCORSHeaders(res);
        res.status(403).json({
          jsonrpc: '2.0',
          id: (req.body as { id?: unknown } | undefined)?.id ?? null,
          error: {
            code: -32001,
            message: 'A hosted-grader credential may only call sync_plans, check_governance (intent checks), get_plan_audit_logs, and report_plan_outcome.',
          },
        });
        return;
      }
      hostedGraderCredential = { agent_url: claims.agentUrl, nonce: claims.nonce };
    }
    // A property list's reference credential (create_property_list
    // `auth_token`) authenticates only on the governance tenant and only for
    // read-only get_property_list; the handler confines it to its own list.
    // Re-resolve it here and stamp the grant on the trusted auth bridge.
    let propertyListReference: PropertyListReferenceExtra | undefined;
    if (isPropertyListReferencePrincipal(principal)) {
      // The grant is stamped on the auth bridge below, which only this router
      // builds. A request that already carries auth could not receive it, so
      // refuse rather than dispatch without the grant.
      const preAuthenticated = Boolean((req as { auth?: unknown }).auth);
      const grant = tenantId === 'governance' && !preAuthenticated ? await propertyListReferenceFromRequest(req) : null;
      if (!grant) {
        setCORSHeaders(res);
        res.status(401).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'This credential is not valid for this endpoint.' },
        });
        return;
      }
      if (!isPropertyListReferenceRequestAllowed(req.body)) {
        // RFC 6750 shape: the token is valid but its scope does not cover
        // this call (other tools, list enumeration, mutations).
        const description = 'A property list reference credential may only call get_property_list for its own list.';
        setCORSHeaders(res);
        res.setHeader('WWW-Authenticate', `Bearer error="insufficient_scope", error_description="${description}"`);
        res.status(403).json({
          jsonrpc: '2.0',
          id: (req.body as { id?: unknown } | undefined)?.id ?? null,
          error: { code: -32001, message: description },
        });
        return;
      }
      propertyListReference = { session_key: grant.sessionKey, list_id: grant.listId };
    }
    if (principal && !(req as { auth?: unknown }).auth) {
      // Shape mirrors @adcp/sdk@6.7.0 server/serve.js attachAuthInfo —
      // `token: ''` matches the framework's no-token path verbatim, so any
      // future shape-check that asserts field presence holds against this
      // bridged value the same as against the framework's own.
      const demoToken = principal.startsWith('static:demo:')
        ? principal.slice('static:demo:'.length)
        : undefined;
      (req as {
        auth: {
          token: string;
          clientId: string;
          scopes: string[];
          extra: Record<string, unknown>;
        };
      }).auth = {
        token: '',
        clientId: principal,
        scopes: [],
        extra: {
          ...(demoToken !== undefined && { demo_token: demoToken }),
          ...(governanceAgentCredential && {
            [GOVERNANCE_AGENT_CREDENTIAL_EXTRA_KEY]: governanceAgentCredential,
          }),
          ...(hostedGraderCredential && {
            [HOSTED_GRADER_CREDENTIAL_EXTRA_KEY]: hostedGraderCredential,
          }),
          ...(propertyListReference && {
            [PROPERTY_LIST_REFERENCE_EXTRA_KEY]: propertyListReference,
          }),
          credential: apiKeyCredential(req, principal),
        },
      };
    }

    const host = resolveTenantHost(req);
    // Only a request pinned exactly to the hosted preview reaches its
    // registry; every other request is served as if the preview did not
    // exist (versioning.mdx, "Pre-release pins").
    const servingHolder = previewHolder && requestPinsPreview(req.body) ? previewHolder : holder;
    const registry = await servingHolder.get().catch((err: unknown) => {
      // Surfacing the rejection here is what makes #3854 / #3869-class
      // init bugs visible. Without it the rejection escapes to Express's
      // default error handler — the smoke sees an HTML 500 with no JSON
      // body and no log entry tying the error to the rejected promise.
      logger.error(
        {
          err,
          errMessage: err instanceof Error ? err.message : String(err),
          errName: err instanceof Error ? err.name : undefined,
          errStack: err instanceof Error ? err.stack : undefined,
          errCause: err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined,
          tenantId,
          host,
        },
        'tenant registry init rejected — request failed before dispatch',
      );
      // 503 + Retry-After matches the SDK's documented contract for
      // pending tenants (`tenant-registry.d.ts`: "host transport should
      // respond 503 + Retry-After"). 5s is short enough that the smoke's
      // 8s retry catches a transient warmup, long enough for a fresh
      // Fly machine to finish per-tenant register.
      res.setHeader('Retry-After', '5');
      res.status(503).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Tenant registry warming up; retry shortly' },
      });
      return null;
    });
    if (registry === null) return;
    const resolved = registry.resolveByRequest(host, `/${tenantId}/mcp`);
    if (!resolved) {
      logger.warn(
        {
          host,
          tenantId,
          registered: registry.list().map(s => ({ id: s.tenantId, health: s.health, agentUrl: s.agentUrl })),
        },
        'no tenant match',
      );
      res.status(404).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: `Tenant '${tenantId}' is not registered` },
      });
      return;
    }

    // MCP transport Accept-header workaround (mirror v5 — clients sending
    // only `application/json` need text/event-stream added so the
    // StreamableHTTP transport's Accept check passes).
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

    // Serialize the connect/handle/close window per tenant — see
    // `withTenantLock` above for the race this prevents (adcp#4084).
    await withTenantLock(resolved.tenantId, async () => {
      // Handlers match codes in their 3.x spelling; a 4.x caller's codes are
      // read that way, and work the call triggers (webhooks) is spelled for
      // its served release (served-code-spelling.ts).
      readToolCallCodesAsReceived(req.body);
      const codeRelease = toolCallServedRelease(req.body, routeVersions);
      if (
        principal
        && req.body?.method === 'tools/call'
        && req.body?.params?.name === 'comply_test_controller'
        && req.body.params.arguments
        && typeof req.body.params.arguments === 'object'
      ) {
        // Internal scope is derived only from the authenticated credential.
        // Scrub any caller value even when no buyer agent resolves.
        delete req.body.params.arguments.__training_task_owner_scope;
        req.body.params.arguments.__training_principal = principal;
        const auth = (req as Request & { auth?: AuthInfo }).auth;
        // Use the same upstream-authenticated credential and actor metadata
        // as ordinary SDK tasks, including OAuth's organization/client scope.
        const credential = (auth?.extra?.credential as AdcpCredential | undefined)
          ?? apiKeyCredential(req, principal);
        const demoToken = principal.startsWith('static:demo:')
          ? principal.slice('static:demo:'.length)
          : undefined;
        const buyerAgent = await trainingBuyerAgentRegistry.resolve({
          credential,
          extra: { ...(demoToken && { demo_token: demoToken }), ...auth?.extra },
          input: req.body.params.arguments,
        });
        // taskOwnerScopeFor() prioritizes the resolved buyer-agent identity.
        // Re-resolve from the same trusted credential inputs here so the
        // administrative controller can address only this caller's task.
        if (buyerAgent?.agent_url) {
          req.body.params.arguments.__training_task_owner_scope = `agent:${buyerAgent.agent_url}`;
        }
      }

      if (
        OPERATOR_UNIT_BRIDGE_TENANTS.has(resolved.tenantId)
        && req.body?.method === 'tools/call'
        && req.body?.params?.name === 'comply_test_controller'
        && req.body.params.arguments
        && typeof req.body.params.arguments === 'object'
      ) {
        const controllerArgs = req.body.params.arguments as Record<string, unknown>;
        const account = controllerArgs.account;
        const ext = controllerArgs.ext && typeof controllerArgs.ext === 'object' && !Array.isArray(controllerArgs.ext)
          ? { ...controllerArgs.ext as Record<string, unknown> }
          : {};
        // @adcp/sdk 14.0.0-rc.35's v6 decisioning wrapper replaces the
        // controller's extensible account schema with an older strict shape
        // that predates operator_unit. Preserve the current AccountRef field
        // through its open `ext` bag, then restore it in the tenant adapter.
        // Delete any caller-provided bridge value first: only a schema-valid
        // value moved from the top-level account is trusted by the adapter.
        delete ext.__training_operator_unit;
        if (account && typeof account === 'object' && !Array.isArray(account)) {
          const bridgedAccount = { ...account as Record<string, unknown> };
          if (bridgedAccount.operator_unit !== undefined && (
            !isValidOperatorUnit(bridgedAccount.operator_unit)
            || storyboardCompat?.version === '3.0'
            || explicitlyRequestsPreOperatorUnitVersion(controllerArgs)
          )) {
            res.json({
              jsonrpc: '2.0',
              id: req.body.id ?? null,
              error: { code: -32602, message: 'account.operator_unit must be valid and requires AdCP 3.2 or later.' },
            });
            return;
          }
          if (
            isValidOperatorUnit(bridgedAccount.operator_unit)
            && !explicitlyRequestsPreOperatorUnitVersion(controllerArgs)
          ) {
            ext.__training_operator_unit = bridgedAccount.operator_unit;
            delete bridgedAccount.operator_unit;
            controllerArgs.account = bridgedAccount;
          }
        }
        if (Object.keys(ext).length > 0) controllerArgs.ext = ext;
        else delete controllerArgs.ext;
      }

      if (await runWithServedCodeRelease(codeRelease, () => tryHandleInventoryComplyScenario(req, res, resolved.tenantId, principal, routeVersions))) {
        return;
      }
      if (await runWithServedCodeRelease(codeRelease, () => tryHandleLocalComplyScenario(req, res, resolved.tenantId, principal, storyboardCompat, routeVersions))) {
        return;
      }
      if (await tryRefuseByAccountGrant(req, res, principal, storyboardCompat, routeVersions)) {
        return;
      }
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      try {
        await resolved.server.connect(transport);
        logger.debug({ tenantId: resolved.tenantId, method: req.body?.method }, 'tenant MCP request');
        installConflictEnvelopeRedaction(res);
        await runWithReleaseLineEcho(req.body, () => runWithTrainingTaskScope(
          trainingTaskScope(resolved.tenantId, principal ?? 'anonymous'),
          () => withStableAccountIdScope(principal, storyboardCompat, () => runWithServedCodeRelease(codeRelease, () => runWithSessionContext(async () => {
            await transport.handleRequest(req, res, req.body);
            await flushDirtySessions();
          }))),
        ));
      } catch (err) {
        logger.error({ err, tenantId: resolved.tenantId }, 'tenant MCP error');
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32603, message: 'Internal server error' },
          });
        }
      } finally {
        // Close server connection after handling — tenant servers are
        // per-request transient, matching the v5 pattern.
        await resolved.server.close().catch(() => {});
      }
    });
  };
}

function toolCallOf(body: unknown): { name: string; arguments: Record<string, unknown> } | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const call = body as { method?: unknown; params?: { name?: unknown; arguments?: unknown } };
  if (call.method !== 'tools/call' || typeof call.params?.name !== 'string') return undefined;
  const args = call.params.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  return { name: call.params.name, arguments: args as Record<string, unknown> };
}

/**
 * Read a `tools/call`'s codes in their 3.x spelling, in place: the SDK and
 * the local controller paths read `req.body` (served-code-spelling.ts).
 */
function readToolCallCodesAsReceived(body: unknown): void {
  const call = toolCallOf(body);
  if (call) (body as { params: { arguments: unknown } }).params.arguments = codesAsReceived(call.arguments);
}

/** The release a `tools/call` is served at, or undefined for anything else. */
function toolCallServedRelease(body: unknown, routeVersions: readonly string[]): string | undefined {
  const call = toolCallOf(body);
  if (!call) return undefined;
  const { context: _context, ...versionArgs } = call.arguments;
  const resolution = resolveServedAdcpVersionForTool(call.name, versionArgs, routeVersions);
  return resolution.ok ? resolution.servedVersion : undefined;
}

/**
 * Current tenant routes declare account.stable_account_id, so they key a
 * principal's `{ account_id }` to the same session state as its natural key.
 * The frozen 3.0 surface does not declare the capability and keeps the opaque
 * `a:<account_id>` partition.
 */
function withStableAccountIdScope<T>(
  principal: string | undefined,
  storyboardCompat: TrainingContext['storyboardCompat'] | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return storyboardCompat?.version === '3.0' || !principal
    ? fn()
    : runWithAccountIdAliasScope(principal, fn);
}

/** Tools that answer for a revoked or reduced grant themselves, or that are
 * not account-scoped tasks. */
const GRANT_SELF_ENFORCING_TOOLS: ReadonlySet<string> = new Set([
  'comply_test_controller',
  'get_adcp_capabilities',
  'list_accounts',
  'request_account',
  'sync_accounts',
]);

/**
 * Enforce the caller's sandbox grant (account-sandbox.ts) on account-scoped
 * tasks. A revoked account is unknown, exactly as an account the caller never
 * held; a reduced grant refuses the tasks it drops with SCOPE_INSUFFICIENT.
 * Grants change only through the reporting_subscription_probe controller
 * scenario, so a caller that never used it is never refused here.
 */
async function tryRefuseByAccountGrant(
  req: Request,
  res: Response,
  principal: string | undefined,
  storyboardCompat: TrainingContext['storyboardCompat'] | undefined,
  routeVersions: readonly string[],
): Promise<boolean> {
  if (storyboardCompat?.version === '3.0') return false;
  if (req.body?.method !== 'tools/call') return false;
  const name = req.body?.params?.name;
  if (typeof name !== 'string' || GRANT_SELF_ENFORCING_TOOLS.has(name)) return false;
  const args = (req.body.params.arguments ?? {}) as Record<string, unknown>;
  const account = args.account as { account_id?: unknown } | undefined;
  const accountId = typeof account?.account_id === 'string' ? account.account_id : undefined;
  if (!accountId) return false;
  // Grants change only through the 3.3 controller scenario. A process that
  // never serves the 3.3 wire skips the per-call sandbox read.
  const version = resolveServedAdcpVersion(args, routeVersions);
  if (!TRAINING_AGENT_REGISTERS_ACCOUNT_SURFACES_33 && !(version.ok && supportsAccountSurfaces33(version.servedVersion))) {
    return false;
  }
  const sandbox = await runWithSessionContext(() => loadSandbox(principal));
  const grant = grantFor(sandbox.doc, accountId);
  if (!grant) return false;
  let error: Parameters<typeof adcpError>[1] & { code: string };
  if (grant.unauthorized_at) {
    // get_reporting_status answers an unknown account with its own
    // unavailable shape; it checks the grant itself.
    if (name === 'get_reporting_status') return false;
    error = { code: 'ACCOUNT_NOT_FOUND', message: 'Account not found.', field: 'account', recovery: 'correctable' };
  } else if (!grantPermits(grant, name)) {
    error = {
      code: 'SCOPE_INSUFFICIENT',
      message: `Your grant on this account does not include ${name}.`,
      field: 'account',
      recovery: 'correctable',
      details: { task: name },
    };
  } else {
    return false;
  }
  const { code, ...rest } = error;
  res.json({
    jsonrpc: '2.0',
    id: req.body.id ?? null,
    result: adcpError(code, rest, args.context),
  });
  return true;
}

type InventoryScenarioHandler = (
  tenantId: string,
  params: Record<string, unknown>,
  principal: string | undefined,
) => Promise<Record<string, unknown>>;

const INVENTORY_SCENARIO_HANDLERS: ReadonlyMap<string, InventoryScenarioHandler> = new Map([
  [SIMULATION_TRUTH_SCENARIO, handleInventorySimulationTruth],
  [WIN_SHARE_CUT_SCENARIO, handleInventoryWinShareCut],
  [CONVERSION_CUT_SCENARIO, handleInventoryConversionCut],
  [REPORTING_GAP_SCENARIO, handleInventoryReportingGap],
  [CLEARING_PRICE_SHIFT_SCENARIO, handleInventoryClearingPriceShift],
  [SANDBOX_CLOCK_SCENARIO, handleInventorySandboxClock],
  [SANDBOX_WORLD_SCENARIO, handleInventorySandboxWorld],
]);

/** The handler for a scenario name the table holds, found by comparing the name against the table's own keys so no request-supplied string indexes the table. */
function inventoryScenarioHandler(name: unknown): InventoryScenarioHandler | undefined {
  for (const [known, handler] of INVENTORY_SCENARIO_HANDLERS) {
    if (known === name) return handler;
  }
  return undefined;
}

/**
 * Inventory tenants (#9025): the controller scenarios named in
 * `INVENTORY_SCENARIO_HANDLERS` and a `list_scenarios` that names them,
 * answered here because the SDK's controller config has no slot for a
 * scenario of our own. A scenario name is one table entry from scenario name
 * to handler; a name outside the table, other than `list_scenarios`, is left
 * to the SDK, which also serves `reset_state`.
 */
async function tryHandleInventoryComplyScenario(
  req: Request,
  res: Response,
  tenantId: string,
  principal: string | undefined,
  routeVersions: readonly string[],
): Promise<boolean> {
  if (!isInventoryTenant(tenantId)) return false;
  if (req.body?.method !== 'tools/call' || req.body?.params?.name !== 'comply_test_controller') return false;
  const rawArgs = (req.body.params.arguments ?? {}) as Record<string, unknown>;
  const scenarioName = rawArgs.scenario;
  const scenarioHandler = inventoryScenarioHandler(scenarioName);
  if (!scenarioHandler && scenarioName !== 'list_scenarios') return false;
  const { context, ...handlerArgs } = rawArgs;
  const versionResolution = resolveServedAdcpVersion(handlerArgs, routeVersions);
  if (!versionResolution.ok) {
    res.json({
      jsonrpc: '2.0',
      id: req.body.id ?? null,
      result: adcpError('VERSION_UNSUPPORTED', {
        message: versionResolution.message,
        details: versionResolution.details,
        field: versionResolution.field,
      }, context),
    });
    return true;
  }
  const account = rawArgs.account as { sandbox?: unknown } | undefined;
  let result: Record<string, unknown>;
  try {
    result = !scenarioHandler
      ? { success: true, scenarios: [...INVENTORY_COMPLY_SCENARIOS] }
      : account && typeof account === 'object' && account.sandbox === false
        ? { success: false, error: 'FORBIDDEN', error_detail: `${String(scenarioName)} is sandbox only` }
        : await runWithSessionContext(async () => {
          const params = rawArgs.params && typeof rawArgs.params === 'object' && !Array.isArray(rawArgs.params)
            ? rawArgs.params as Record<string, unknown>
            : {};
          const body = await scenarioHandler(tenantId, params, principal);
          await flushDirtySessions();
          return body;
        });
  } catch (error) {
    // A handler throws AdcpError for what a controller reply has no shape for: a
    // stored world that no longer loads, or a market another request holds. It
    // answers as the AdCP error the caller can act on, as any other task of the
    // tenant does, rather than as an internal error.
    if (!(error instanceof AdcpError)) throw error;
    logger.warn({ code: error.code, tenantId, scenario: String(scenarioName) }, 'inventory controller scenario refused with an AdCP error');
    res.json({
      jsonrpc: '2.0',
      id: req.body.id ?? null,
      result: adcpError(error.code, {
        message: error.message,
        recovery: error.recovery,
        ...(error.field !== undefined && { field: error.field }),
        ...(error.retry_after !== undefined && { retry_after: error.retry_after }),
      }, context, versionResolution.servedVersion),
    });
    return true;
  }
  res.json({
    jsonrpc: '2.0',
    id: req.body.id ?? null,
    result: {
      content: [{ type: 'text', text: `Compliance scenario ${String(rawArgs.scenario)} completed.` }],
      structuredContent: {
        status: 'completed',
        adcp_version: versionResolution.servedVersion,
        ...codesForServedRelease(result, versionResolution.servedVersion),
        ...(context !== undefined && { context }),
      },
    },
  });
  return true;
}

async function tryHandleLocalComplyScenario(
  req: Request,
  res: Response,
  tenantId: string,
  principal: string | undefined,
  storyboardCompat: TrainingContext['storyboardCompat'] | undefined,
  routeVersions: readonly string[],
): Promise<boolean> {
  if (req.body?.method !== 'tools/call') return false;
  if (req.body?.params?.name !== 'comply_test_controller') return false;

  const rawArgs = (req.body.params.arguments ?? {}) as Record<string, unknown>;
  const isAccountGovernanceBindingProbe = rawArgs.scenario === 'query_account_governance_binding';
  if (tenantId !== 'sales' && !isAccountGovernanceBindingProbe) return false;
  const isThreeZeroCompat = storyboardCompat?.version === '3.0';
  const isRejectedGetProductsDirective = rawArgs.scenario === 'force_get_products_arm'
    && (rawArgs.params as Record<string, unknown> | undefined)?.arm === 'rejected';
  const isCompactLifecycleProbe = rawArgs.scenario === 'compact_product_lifecycle_probe'
    || rawArgs.scenario === 'compact_direct_buy_lifecycle_probe';
  const isReportingLifecycleProbe = rawArgs.scenario === 'reporting_core_lifecycle_probe'
    || rawArgs.scenario === 'reliable_reporting_core_integrity_probe'
    || rawArgs.scenario === 'reliable_reporting_managed_delivery_probe'
    || rawArgs.scenario === 'reliable_reporting_reconciled_billing_probe';
  if (
    rawArgs.scenario !== 'seed_measurement_catalog'
    && rawArgs.scenario !== 'expire_account_change_cursor'
    && rawArgs.scenario !== 'force_creative_purge'
    && rawArgs.scenario !== 'query_provenance_audit_observations'
    && rawArgs.scenario !== 'evaluate_distributed_brand_resolution'
    && rawArgs.scenario !== 'compact_product_lifecycle_probe'
    && rawArgs.scenario !== 'compact_direct_buy_lifecycle_probe'
    && rawArgs.scenario !== 'reporting_core_lifecycle_probe'
    && rawArgs.scenario !== 'reliable_reporting_core_integrity_probe'
    && rawArgs.scenario !== 'reliable_reporting_managed_delivery_probe'
    && rawArgs.scenario !== 'reliable_reporting_reconciled_billing_probe'
    && rawArgs.scenario !== 'query_account_governance_binding'
    && rawArgs.scenario !== 'force_media_buy_confirmation'
    && rawArgs.scenario !== 'reporting_subscription_probe'
    && rawArgs.scenario !== FORCE_HOLD_UNAVAILABLE
    && rawArgs.scenario !== SEED_COLLECTION_SCENARIO
    && rawArgs.scenario !== 'list_scenarios'
    && !isCompactLifecycleProbe
    && !isRejectedGetProductsDirective
  ) return false;
  if (
    isThreeZeroCompat
    && (
      rawArgs.scenario === 'seed_measurement_catalog'
      || rawArgs.scenario === 'expire_account_change_cursor'
      || rawArgs.scenario === 'force_creative_purge'
      || rawArgs.scenario === 'query_provenance_audit_observations'
      || rawArgs.scenario === 'evaluate_distributed_brand_resolution'
      || rawArgs.scenario === 'compact_product_lifecycle_probe'
      || rawArgs.scenario === 'compact_direct_buy_lifecycle_probe'
      || rawArgs.scenario === 'reporting_core_lifecycle_probe'
      || rawArgs.scenario === 'reliable_reporting_core_integrity_probe'
      || rawArgs.scenario === 'reliable_reporting_managed_delivery_probe'
      || rawArgs.scenario === 'reliable_reporting_reconciled_billing_probe'
      || rawArgs.scenario === 'query_account_governance_binding'
      || rawArgs.scenario === 'force_media_buy_confirmation'
      || rawArgs.scenario === 'reporting_subscription_probe'
      || rawArgs.scenario === FORCE_HOLD_UNAVAILABLE
      || rawArgs.scenario === SEED_COLLECTION_SCENARIO
      || isRejectedGetProductsDirective
    )
  ) return false;

  const bridgeExt = rawArgs.ext && typeof rawArgs.ext === 'object' && !Array.isArray(rawArgs.ext)
    ? { ...rawArgs.ext as Record<string, unknown> }
    : undefined;
  const bridgedUnit = bridgeExt?.__training_operator_unit;
  if (
    bridgedUnit
    && typeof bridgedUnit === 'object'
    && !Array.isArray(bridgedUnit)
    && rawArgs.account
    && typeof rawArgs.account === 'object'
    && !Array.isArray(rawArgs.account)
  ) {
    rawArgs.account = { ...rawArgs.account as Record<string, unknown>, operator_unit: bridgedUnit };
    delete bridgeExt!.__training_operator_unit;
    if (Object.keys(bridgeExt!).length > 0) rawArgs.ext = bridgeExt;
    else delete rawArgs.ext;
  }

  const { context, ...handlerArgs } = rawArgs;
  const versionResolution = resolveServedAdcpVersion(handlerArgs, routeVersions);
  if (!versionResolution.ok) {
    res.json({
      jsonrpc: '2.0',
      id: req.body.id ?? null,
      result: adcpError('VERSION_UNSUPPORTED', {
        message: versionResolution.message,
        details: versionResolution.details,
        field: versionResolution.field,
      }, context),
    });
    return true;
  }
  if (isReportingLifecycleProbe && !supportsReliableReporting(versionResolution.servedVersion)) {
    return false;
  }

  const result = await withStableAccountIdScope(principal, storyboardCompat, () => runWithSessionContext(async () => {
    // force_hold_unavailable addresses the same compact proposal partition.
    const isCompactLifecycleScenario = rawArgs.scenario === 'compact_product_lifecycle_probe'
      || rawArgs.scenario === 'compact_direct_buy_lifecycle_probe'
      || rawArgs.scenario === FORCE_HOLD_UNAVAILABLE;
    const auth = (req as unknown as {
      auth?: { clientId?: string; scopes?: string[]; extra?: Record<string, unknown> };
    }).auth;
    const localContext = isCompactLifecycleScenario
      ? await resolveTrainingSalesRequestContext(handlerArgs, auth, storyboardCompat)
      : {
          mode: 'open' as const,
          principal: principal ?? 'anonymous',
          ...(storyboardCompat && { storyboardCompat }),
        };
    const body = rawArgs.scenario === 'list_scenarios'
      ? {
          success: true,
          scenarios: [
            ...salesComplyScenarios(storyboardCompat, versionResolution.servedVersion),
            ...(storyboardCompat?.version !== '3.0' && supportsHolds33(versionResolution.servedVersion)
              ? [FORCE_HOLD_UNAVAILABLE]
              : []),
          ],
        }
      : await handleComplyTestController(handlerArgs, {
          ...localContext,
          servedAdcpVersion: versionResolution.servedVersion,
        });
    await flushDirtySessions();
    return body as Record<string, unknown>;
  }));
  const structuredContent = {
    status: 'completed',
    adcp_version: versionResolution.servedVersion,
    ...codesForServedRelease(result, versionResolution.servedVersion),
    ...(context !== undefined && { context }),
  };
  res.json({
    jsonrpc: '2.0',
    id: req.body.id ?? null,
    result: {
      content: [{
        type: 'text',
        text: `Compliance scenario ${String(rawArgs.scenario)} completed.`,
      }],
      structuredContent,
    },
  });
  return true;
}

function wrapTenantCapabilitiesProjection(
  req: Request,
  res: Response,
  tenantId: string,
  storyboardCompat: TrainingContext['storyboardCompat'] | undefined,
  proposalNegotiationProfile: TrainingContext['proposalNegotiationProfile'] | undefined,
  routeVersions: readonly string[],
): void {
  if (req.body?.method !== 'tools/call') return;
  if (req.body?.params?.name !== 'get_adcp_capabilities') return;

  const capabilityArgs = (req.body.params.arguments ?? {}) as Record<string, unknown>;
  const hasVersionSelector = capabilityArgs.adcp_version !== undefined
    || capabilityArgs.adcp_major_version !== undefined;
  const requestedVersion = hasVersionSelector
    ? resolveServedAdcpVersion(capabilityArgs, routeVersions)
    : proposalNegotiationProfile
      ? { ok: true as const, servedVersion: TRAINING_AGENT_CURRENT_ADCP_VERSION }
      : undefined;

  const origEnd = res.end.bind(res);
  const chunks: Buffer[] = [];
  stripContentLengthOnWriteHead(res);

  (res as unknown as { write: (...args: unknown[]) => boolean }).write = (chunk: unknown, ...rest: unknown[]) => {
    if (chunk !== null && chunk !== undefined) chunks.push(toBuffer(chunk));
    const cb = rest.find(arg => typeof arg === 'function') as (() => void) | undefined;
    if (cb) queueMicrotask(cb);
    return true;
  };

  (res as unknown as { end: (...args: unknown[]) => Response }).end = (chunk?: unknown, ...rest: unknown[]) => {
    if (chunk !== null && chunk !== undefined) chunks.push(toBuffer(chunk));
    const body = Buffer.concat(chunks);
    const patched = projectTenantCapabilities(
      body,
      tenantId,
      storyboardCompat,
      proposalNegotiationProfile,
      requestedVersion?.ok ? requestedVersion.servedVersion : undefined,
      routeVersions,
    );
    if (patched !== body && !res.headersSent) {
      res.setHeader('content-length', String(patched.length));
    }
    return origEnd(patched, ...rest as []);
  };
}

function wrapTenantToolDiscoveryProjection(
  req: Request,
  res: Response,
  tenantId: string,
  storyboardCompat?: TrainingContext['storyboardCompat'],
): void {
  if (req.body?.method !== 'tools/list') return;

  const origEnd = res.end.bind(res);
  const chunks: Buffer[] = [];
  stripContentLengthOnWriteHead(res);

  (res as unknown as { write: (...args: unknown[]) => boolean }).write = (chunk: unknown, ...rest: unknown[]) => {
    if (chunk !== null && chunk !== undefined) chunks.push(toBuffer(chunk));
    const cb = rest.find(arg => typeof arg === 'function') as (() => void) | undefined;
    if (cb) queueMicrotask(cb);
    return true;
  };

  (res as unknown as { end: (...args: unknown[]) => Response }).end = (chunk?: unknown, ...rest: unknown[]) => {
    if (chunk !== null && chunk !== undefined) chunks.push(toBuffer(chunk));
    const body = Buffer.concat(chunks);
    const patched = projectTenantToolDiscovery(body, tenantId, storyboardCompat);
    if (patched !== body && !res.headersSent) {
      res.setHeader('content-length', String(patched.length));
    }
    return origEnd(patched, ...rest as []);
  };
}

function projectTenantToolDiscovery(
  body: Buffer,
  tenantId: string,
  storyboardCompat?: TrainingContext['storyboardCompat'],
): Buffer {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as {
      result?: {
        tools?: Array<{
          name?: string;
          inputSchema?: {
            properties?: Record<string, unknown>;
            required?: unknown;
            [key: string]: unknown;
          };
          annotations?: Record<string, unknown>;
          execution?: { taskSupport?: string };
        }>;
      };
    };
    const tools = parsed.result?.tools;
    if (!Array.isArray(tools)) return body;
    if (tenantId === 'sales') {
      const getProducts = tools.find(tool => tool.name === 'get_products');
      if (getProducts) {
        const inputSchema = getProducts.inputSchema ?? {};
        const required = Array.isArray(inputSchema.required)
          ? inputSchema.required.filter((value): value is string => typeof value === 'string')
          : [];
        const properties = { ...(inputSchema.properties ?? {}) };
        const isThreeZeroCompat = storyboardCompat?.version === '3.0';
        if (isThreeZeroCompat) {
          delete properties.idempotency_key;
        } else {
          properties.idempotency_key = {
            type: 'string',
            minLength: 16,
            maxLength: 255,
            pattern: '^[A-Za-z0-9_.:-]{16,255}$',
            description: 'Client-generated key for this logical request. Reuse it unchanged for retries.',
          };
        }
        getProducts.inputSchema = {
          ...inputSchema,
          properties,
          required: required.filter(field => field !== 'idempotency_key'),
        };
        getProducts.annotations = {
          ...(getProducts.annotations ?? {}),
          readOnlyHint: isThreeZeroCompat,
          idempotentHint: true,
        };

      }
      // Experimental 3.3 include_collections (#8181): only a listing served
      // at 3.3 or later advertises the flag. The SDK stamps the listing's
      // release on the result; under the `all` tool profile it does not shape
      // input schemas to it. get_products never advertises it: the flag was
      // withdrawn from the deprecated task in 3.3 (adcp#8501).
      const listingMeta = (parsed.result as { _meta?: { adcp_version?: unknown } } | undefined)?._meta;
      for (const tool of tools) {
        const listedAt = listingMeta?.adcp_version ?? (tool as { _meta?: { adcp_version?: unknown } })._meta?.adcp_version;
        const properties = tool.inputSchema?.properties;
        if (!properties || !('include_collections' in properties)) continue;
        if (tool.name !== 'get_products'
          && supportsCollections33(typeof listedAt === 'string' ? listedAt : undefined)) continue;
        const { include_collections: _flag, ...rest } = properties;
        tool.inputSchema = { ...tool.inputSchema, properties: rest };
      }
      // The experimental 3.3 account and collection tools register on every
      // sales registry once the current line is 3.3, but a listing served
      // below 3.3 does not advertise them; their handlers refuse such callers.
      parsed.result!.tools = tools.filter(tool => {
        if (tool.name !== 'request_account' && tool.name !== 'list_collections') return true;
        const listedAt = listingMeta?.adcp_version ?? (tool as { _meta?: { adcp_version?: unknown } })._meta?.adcp_version;
        if (typeof listedAt !== 'string') return true;
        return tool.name === 'request_account' ? supportsAccountSurfaces33(listedAt) : supportsCollections33(listedAt);
      });
    }
    if (storyboardCompat?.version === '3.0') {
      parsed.result!.tools = tools.filter(tool => tool.name !== 'validate_input');
    }
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch {
    return body;
  }
}

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  return Buffer.from(String(chunk), 'utf8');
}

function stripContentLengthOnWriteHead(res: Response): void {
  const original = res.writeHead.bind(res) as unknown as (...args: unknown[]) => Response;
  (res as unknown as { writeHead: (...args: unknown[]) => Response }).writeHead = (...args: unknown[]) => {
    if (!res.headersSent) {
      res.removeHeader('content-length');
    }
    const next = [...args];
    for (let i = 1; i < next.length; i += 1) {
      const value = next[i];
      if (Array.isArray(value)) {
        next[i] = value.filter((entry, index, array) => {
          if (index % 2 === 1) return String(array[index - 1]).toLowerCase() !== 'content-length';
          return String(entry).toLowerCase() !== 'content-length';
        });
      } else if (value && typeof value === 'object') {
        const headers = { ...(value as Record<string, unknown>) };
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === 'content-length') delete headers[key];
        }
        next[i] = headers;
      }
    }
    return original(...next);
  };
}

/** Declares an ad server's place system under `execution.targeting.geo_places`,
 * beside whatever targeting the SDK declared. */
function advertiseGeoPlaces(mediaBuy: Record<string, unknown>, tenantId: string): void {
  const seed = INVENTORY_TENANT_PROFILES[tenantId].seed;
  const system = placeSystem();
  const type = placeType(system);
  const countries: Record<string, string[]> = {};
  for (const region of seed.regions) countries[region.country] = [type];
  const agentUrl = getAgentUrl();
  const base = agentUrl.startsWith('https://') ? agentUrl : TRAINING_AGENT_URL;
  const execution = (mediaBuy.execution && typeof mediaBuy.execution === 'object' ? mediaBuy.execution : {}) as Record<string, unknown>;
  const targeting = (execution.targeting && typeof execution.targeting === 'object' ? execution.targeting : {}) as Record<string, unknown>;
  mediaBuy.execution = {
    ...execution,
    targeting: {
      ...targeting,
      geo_places: {
        [system]: {
          countries,
          catalog: {
            current_version: PLACE_CATALOG_VERSION,
            supported_versions: [PLACE_CATALOG_VERSION],
            resolver: {
              url: `${base}/${tenantId}/geo-places`,
              auth: 'none',
              protocol: 'adcp_geo_place_resolver_v1',
            },
          },
        },
      },
    },
  };
}

function projectTenantCapabilities(
  body: Buffer,
  tenantId: string,
  storyboardCompat?: TrainingContext['storyboardCompat'],
  proposalNegotiationProfile?: TrainingContext['proposalNegotiationProfile'],
  servedVersionOverride?: string,
  routeVersions: readonly string[] = TRAINING_AGENT_STABLE_REGISTRY_VERSIONS,
): Buffer {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as {
      result?: {
        content?: Array<{ type?: string; text?: string }>;
        structuredContent?: {
          adcp_version?: unknown;
          adcp?: Record<string, unknown>;
          specialisms?: unknown;
          supported_protocols?: unknown;
          experimental_features?: unknown;
          creative?: Record<string, unknown>;
          media_buy?: Record<string, unknown>;
          signals?: Record<string, unknown>;
          governance?: Record<string, unknown>;
          wholesale_feed_versioning?: Record<string, unknown>;
          wholesale_feed_webhooks?: Record<string, unknown>;
          webhook_signing?: Record<string, unknown>;
          identity?: Record<string, unknown>;
          account?: Record<string, unknown>;
          compliance_testing?: Record<string, unknown>;
        };
      };
    };
    const structured = parsed.result?.structuredContent;
    if (!structured || typeof structured !== 'object') return body;
    // Dedicated profile routes default unpinned capability discovery to their
    // exact beta contract. Pinned requests use the normal resolver, so a
    // stable `3.2` selector is never silently mapped to this prerelease.
    const servedVersion = servedVersionOverride
      ?? (typeof structured.adcp_version === 'string'
        ? structured.adcp_version
        : TRAINING_AGENT_DEFAULT_ADCP_VERSION);
    structured.adcp_version = servedVersion;
    // `specialisms` is a closed enum in every release, so a consumer served an
    // older release never sees an id added after it (DR-0024): the 3.3
    // `sales-fixed-rate` below 3.3, the 3.2 `sales-dooh` below 3.2.
    const allowedSpecialisms = Array.isArray(structured.specialisms)
      ? servedReleaseEnum('enums/specialism.json', storyboardCompat?.version === '3.0' ? '3.0' : servedVersion)
      : null;
    if (allowedSpecialisms && Array.isArray(structured.specialisms)) {
      structured.specialisms = structured.specialisms.filter(
        (id): id is string => typeof id === 'string' && allowedSpecialisms.has(id),
      );
    }
    const adcp = structured.adcp && typeof structured.adcp === 'object'
      ? structured.adcp
      : {};
    structured.adcp = {
      ...adcp,
      // A route with the preview registry advertises the preview with its
      // stable releases; the stable registry itself never lists it.
      supported_versions: routeVersions !== TRAINING_AGENT_STABLE_REGISTRY_VERSIONS || !Array.isArray(adcp.supported_versions)
        ? [...routeVersions]
        : adcp.supported_versions,
    };
    const tenantProtocols = TENANT_PROTOCOLS[tenantId];
    // Frozen 3.0 capability projection predates the route-specific protocol
    // claims and still carries the shared media_buy targeting block used by
    // legacy signals clients. Keep that released surface intact; the exact
    // per-route protocol contract applies to current capability discovery.
    if (tenantProtocols && storyboardCompat?.version !== '3.0') {
      structured.supported_protocols = [...tenantProtocols];
      if (!tenantProtocols.includes('media_buy')) {
        delete structured.media_buy;
      }
    }
    // The governance tenant enforces plan budget periods (adcp#7956); a 3.0
    // projection predates the field, so it keeps the released capability shape.
    if (tenantId === 'governance' && storyboardCompat?.version !== '3.0') {
      structured.governance = { ...structured.governance, supports_budget_periods: true };
    }
    if (tenantId === 'sales' && storyboardCompat?.version !== '3.0') {
      structured.adcp.capability_changes = {
        capabilities_version: `training-agent-${TRAINING_AGENT_CURRENT_ADCP_VERSION}`,
        last_modified: '2026-08-24T00:00:00.000Z',
        cache_ttl_seconds: 300,
        notifications: {
          supported: true,
          registration_task: 'sync_agent_notification_configs',
          event_types: ['capabilities.changed'],
          coalescence_window_seconds: 300,
        },
      };
      structured.adcp.principal = structuredClone(PRINCIPAL_CAPABILITY);
      if (supportsAccountSurfaces33(servedVersion)) {
        (structured.adcp.principal as { supported_sections: string[] }).supported_sections = [...PRINCIPAL_SECTIONS_33];
      }
      const principalFeatures = Array.isArray(structured.experimental_features)
        ? structured.experimental_features.filter((feature): feature is string => typeof feature === 'string')
        : [];
      if (!principalFeatures.includes('protocol.principal')) principalFeatures.push('protocol.principal');
      structured.experimental_features = principalFeatures;
    }
    if (storyboardCompat?.version !== '3.0') {
      const account = structured.account && typeof structured.account === 'object'
        ? structured.account
        : {};
      structured.account = {
        ...account,
        supported_account_currency_modes: ['fixed', 'per_media_buy'],
        // Accounts are shared across tenants (v6-account-helpers.ts). These
        // routes key { account_id } to the account's natural partition
        // (withStableAccountIdScope) and rehydrate the account from its durable
        // binding on any machine, so the id is one durable AccountRef. The v5
        // /mcp and /mcp-strict* routes do not declare the capability.
        stable_account_id: true,
      };
      if (tenantId === 'sales' && supportsAccountSurfaces33(servedVersion)) {
        // Experimental account requests (request_account, account_requests[]
        // on list_accounts, and the caller-anchored account_request.changed).
        structured.account.requests = structuredClone(ACCOUNT_REQUESTS_CAPABILITY);
        const features = Array.isArray(structured.experimental_features)
          ? structured.experimental_features.filter((feature): feature is string => typeof feature === 'string')
          : [];
        if (!features.includes(ACCOUNT_REQUESTS_FEATURE)) features.push(ACCOUNT_REQUESTS_FEATURE);
        structured.experimental_features = features;
      }
      const governanceTasks: Record<string, Array<{
        task: string;
        modes: Array<'signed_context' | 'online_execution_check'>;
      }>> = {
        sales: supportsGetProductsRejected(servedVersion)
          ? [
              { task: 'buy_products', modes: ['signed_context'] },
              { task: 'accept_proposal', modes: ['signed_context'] },
              { task: 'control_media_buy', modes: ['signed_context'] },
              { task: 'create_media_buy', modes: ['signed_context', 'online_execution_check'] },
            ]
          : [{ task: 'create_media_buy', modes: ['signed_context', 'online_execution_check'] }],
        signals: [{ task: 'activate_signal', modes: ['signed_context'] }],
        brand: [{ task: 'acquire_rights', modes: ['signed_context'] }],
        creative: [{ task: 'build_creative', modes: ['signed_context'] }],
        'creative-builder': [{ task: 'build_creative', modes: ['signed_context'] }],
      };
      const tasks = governanceTasks[tenantId];
      if (tasks) {
        structured.adcp = {
          ...structured.adcp,
          governance_enforcement: {
            tasks,
            ...(supportsSellerGovernanceDiscovery(servedVersion) && {
              accepted_governance_agents: TRAINING_ACCEPTED_GOVERNANCE_AGENTS,
            }),
          },
        };
        const experimentalFeatures = Array.isArray(structured.experimental_features)
          ? structured.experimental_features.filter((feature): feature is string => typeof feature === 'string')
          : [];
        if (!experimentalFeatures.includes('governance.campaign')) {
          experimentalFeatures.push('governance.campaign');
        }
        structured.experimental_features = experimentalFeatures;
      }
    }
    if ((tenantId === 'creative' || tenantId === 'creative-builder') && storyboardCompat?.version !== '3.0') {
      const creative = structured.creative && typeof structured.creative === 'object'
        ? structured.creative
        : {};
      const supportedFormats = supportedCanonicalFormatsCapability();
      structured.creative = {
        ...creative,
        ...(tenantId === 'creative' ? { bills_through_adcp: false } : {}),
        ...(tenantId === 'creative' && {
          has_creative_library: true,
          localization: { locale_matching: 'rfc4647_lookup' },
        }),
        supported_formats: supportedFormats,
        preview: creativePreviewCapability(supportedFormats),
        canonical_catalog_version: '3.1',
        supports_transformers: true,
        supports_refinement: true,
        refinable_retention_seconds: 3600,
        multiplicity: {
          supports_catalog_fanout: false,
          supports_variants: true,
          max_variants_limit: 10,
          variant_dimensions: ['voice', 'theme', 'best_of_n', 'transformer_config', 'custom'],
        },
      };
    }
    if (tenantId === 'sales') {
      const experimentalFeatures = Array.isArray(structured.experimental_features)
        ? structured.experimental_features.filter((feature): feature is string => typeof feature === 'string')
        : [];
      if (!experimentalFeatures.includes('measurement.core')) {
        experimentalFeatures.push('measurement.core');
      }
      if (
        supportsGetProductsRejected(servedVersion)
        && !experimentalFeatures.includes('media_buy.audience_activation')
      ) {
        experimentalFeatures.push('media_buy.audience_activation');
      }
      if (
        supportsGetProductsRejected(servedVersion)
        && !experimentalFeatures.includes('media_buy.product_identity')
      ) {
        experimentalFeatures.push('media_buy.product_identity');
      }
      structured.experimental_features = experimentalFeatures;
      const mediaBuy = structured.media_buy && typeof structured.media_buy === 'object'
        ? structured.media_buy
        : {};
      if (!supportsGetProductsRejected(servedVersion)) {
        delete mediaBuy.lifecycle_tools;
        delete mediaBuy.proposal_refinement;
        delete mediaBuy.supports_proposals;
        delete mediaBuy.availability_horizon;
        delete mediaBuy.outcome_target;
      }
      const salesProjection = salesCapabilityProjection();
      const lifecycleTools = servedLifecycleTools(
        toolsForTenant(tenantId, { storyboardCompat, adcpVersion: servedVersion }),
        servedVersion,
      );
      structured.media_buy = {
        ...mediaBuy,
        ...salesProjection,
        // Package caps: independent counter per package within these
        // seller-wide units; products inherit omitted structured fields from
        // this declaration. Root MediaBuy caps are advertised separately as
        // the complete executable domain (3.2+).
        frequency_capping: structuredClone(TRAINING_PACKAGE_FREQUENCY_CAPPING),
        ...(supportsGetProductsRejected(servedVersion) && {
          aggregate_frequency_capping: structuredClone(TRAINING_AGGREGATE_FREQUENCY_CAPPING),
        }),
        ...(acceptancePolicyDiscoveryCapability(servedVersion, 'sales') && {
          acceptance_policy_discovery: acceptancePolicyDiscoveryCapability(servedVersion, 'sales'),
        }),
        portfolio: {
          ...(
            mediaBuy.portfolio && typeof mediaBuy.portfolio === 'object'
              ? mediaBuy.portfolio as Record<string, unknown>
              : {}
          ),
          publisher_domains: TRAINING_PUBLISHER_DOMAINS,
          primary_channels: TRAINING_PRIMARY_CHANNELS,
          primary_countries: ['US', 'CA', 'GB'],
        },
        ...(supportsGetProductsRejected(servedVersion) && {
          // Exactly the compact lifecycle tools this route lists (adcp#8981).
          lifecycle_tools: lifecycleTools,
          // Flexible-window availability discovery: the platform parses
          // offer_filters.availability_horizon and answers with
          // time-dimensioned forecast points (see handleGetProductsUnlocked).
          availability_horizon: true,
          // Reverse-forecast planning: the platform parses
          // criteria.outcome_target and answers with total_budget_guidance
          // plus a forecast (see computeOutcomeTargetPlan).
          outcome_target: true,
        }),
        ...(proposalNegotiationProfile && supportsGetProductsRejected(servedVersion) && {
          supports_proposals: true,
          proposal_refinement: proposalCapabilitiesForProfile(proposalNegotiationProfile),
        }),
        features: {
          ...(
            mediaBuy.features && typeof mediaBuy.features === 'object'
              ? mediaBuy.features as Record<string, unknown>
              : {}
          ),
          ...salesProjection.features,
          // Fixed media-buy cost_per, the policy outcome_target cost answers
          // use (3.2 bundles only; earlier features allow booleans only).
          ...(storyboardCompat?.version !== '3.0' && supportsBiddingPolicyCapability(servedVersion) && {
            bidding_policy: structuredClone(TRAINING_BIDDING_POLICY_CAPABILITY),
          }),
          // Shared seller-optimized budgets: only the controls create/update
          // enforce (undeclared ones answer UNSUPPORTED_FEATURE).
          ...(storyboardCompat?.version !== '3.0' && sellerOptimizedFeatureFlags(sellerOptimizedDeclarationForVersion(servedVersion))),
          // Rollups for the per-product property breakdown flags. The
          // reference seller echoes property rows injected through
          // comply_test_controller and never derives them from catalog
          // eligibility.
          ...(storyboardCompat?.version !== '3.0' && {
            supports_property_breakdown: true,
            supports_installment_property_breakdown: true,
          }),
        },
        ...(supportsGetProductsRejected(servedVersion) && {
          audience_targeting: {
            ...(
              mediaBuy.audience_targeting && typeof mediaBuy.audience_targeting === 'object'
                ? mediaBuy.audience_targeting as Record<string, unknown>
                : {}
            ),
            supported_activation_methods: structuredClone(TRAINING_AUDIENCE_ACTIVATION_METHODS),
          },
        }),
      };
      // A major-only caller is shaped by @adcp/sdk at the oldest release of the
      // major, which drops reporting_delivery and its feature id, while this
      // projection serves (and echoes) the current line. Restore both so the
      // response is consistent with the release it echoes: from 3.3 the
      // reporting_subscriptions principal section requires
      // reporting_delivery.subscriptions, and reporting_delivery requires its
      // feature id. The frozen 3.0 projection declares neither the principal
      // sections nor reporting_delivery, so it is left as it is.
      if (
        storyboardCompat?.version !== '3.0'
        && supportsReportingStatus(servedVersion)
        && structured.media_buy.reporting_delivery === undefined
      ) {
        structured.media_buy.reporting_delivery = structuredClone(TRAINING_SALES_CAPABILITIES.overrides.media_buy.reporting_delivery);
        for (const feature of TRAINING_SALES_CAPABILITIES.overrides.experimental_features) {
          if (!experimentalFeatures.includes(feature)) experimentalFeatures.push(feature);
        }
      }
      if (!supportsReportingStatus(servedVersion)) delete structured.media_buy.reporting_delivery;
      else if (!supportsReliableReporting(servedVersion) && structured.media_buy.reporting_delivery) {
        const legacyReporting = structured.media_buy.reporting_delivery as Record<string, unknown>;
        for (const field of ['reliable_reporting_version', 'revision_content_task', 'managed_delivery', 'reconciled_billing', 'receipt_task', 'resource_retention_days', 'authorization_revocation_seconds']) delete legacyReporting[field];
        if (Array.isArray(legacyReporting.offerings)) legacyReporting.offerings = legacyReporting.offerings.filter(offering => !('method' in (offering as Record<string, unknown>)));
      }
      const reportingDelivery = structured.media_buy.reporting_delivery as Record<string, unknown> | undefined;
      if (reportingDelivery && supportsAccountSurfaces33(servedVersion)) {
        // Experimental 3.3 principal-level reporting subscriptions: register
        // through sync_principal (or account-level sync_accounts), and every
        // offering publishes its breakdown in the standard vocabulary.
        reportingDelivery.configuration_tasks = ['sync_principal', 'sync_accounts'];
        reportingDelivery.subscriptions = structuredClone(SUBSCRIPTIONS_CAPABILITY);
        reportingDelivery.offerings = subscriptionOfferings();
        if (!experimentalFeatures.includes(REPORTING_SUBSCRIPTIONS_FEATURE)) {
          experimentalFeatures.push(REPORTING_SUBSCRIPTIONS_FEATURE);
        }
      }
      if (!supportsGetProductsRejected(servedVersion) || lifecycleTools.length === 0) {
        delete structured.media_buy.lifecycle_tools;
      }
      // proposal_refinement describes refine_proposals, so the schema requires
      // that tool among the declared lifecycle tools.
      if (!(structured.media_buy.lifecycle_tools as string[] | undefined)?.includes('refine_proposals')) {
        delete structured.media_buy.proposal_refinement;
      }
      const creative = structured.creative && typeof structured.creative === 'object'
        ? structured.creative
        : {};
      const supportedFormats = supportedCanonicalFormatsCapability();
      structured.creative = {
        ...creative,
        bills_through_adcp: false,
        // The seller hosts a creative library: it exposes sync_creatives and
        // list_creatives and retains creatives by creative_id on every served
        // release. The declaration is unconditional — it describes the tenant,
        // not an optional surface built on top of it such as the account
        // change feed — and omitFieldsAddedAfterRelease below withholds it
        // from any release whose capabilities schema lacks the field.
        has_creative_library: true,
        // The seller publishes creative policies, enforces provenance, and
        // rejects per registry policy during sync_creatives. Older release
        // shapes omit these 3.3 flags below.
        supports_provenance: true,
        supports_registry_policy_enforcement: true,
        // sync_creatives assignment_operations the seller accepts (3.3). The
        // list is exact; merge is refused. live_updates below requires replace.
        assignment_operations: [...TRAINING_ASSIGNMENT_OPERATIONS],
        supported_formats: supportedFormats,
        preview: creativePreviewCapability(supportedFormats),
        canonical_catalog_version: '3.1',
      };
      if (supportsAccountChangeFeed(servedVersion)) {
        // Account change invalidations are repaired through the creative
        // library declared above.
        const account = structured.account && typeof structured.account === 'object'
          ? structured.account
          : {};
        structured.account = {
          ...account,
          change_feed: {
            supported: true,
            read_task: 'list_account_changes',
            registration_task: 'sync_accounts',
            event_type: 'account.change_recorded',
            retention_days: 90,
            // The reference seller claims only the family whose AdCP writes,
            // controller-side creates/updates, status changes, purges, and
            // shared-account reads are all instrumented end to end.
            resource_types: ['creative'],
          },
        };
        // The feed is experimental in 3.2 (RFC #6810): advertising the block
        // requires the matching experimental_features declaration.
        if (!experimentalFeatures.includes('account.change_feed')) {
          experimentalFeatures.push('account.change_feed');
        }
        // Live creative updates (experimental, #8404) need the library and
        // the media buys that make a creative live, so only /sales declares.
        structured.creative.live_updates = liveUpdatesCapability(servedVersion);
        // Assignment-scoped trackers and landing pages (3.3): sync_creatives
        // assign/replace, create/update media buy rows, and readback.
        structured.creative.supports_assignment_trackers = true;
        structured.creative.supports_assignment_landing_page = true;
        if (!experimentalFeatures.includes('creative.live_updates')) {
          experimentalFeatures.push('creative.live_updates');
        }
      }
      const complianceTesting = structured.compliance_testing && typeof structured.compliance_testing === 'object'
        ? structured.compliance_testing
        : {};
      const capabilityScenarios = salesCapabilityScenarios(storyboardCompat, servedVersion);
      const existingCapabilityScenarios = Array.isArray((complianceTesting as { scenarios?: unknown }).scenarios)
        ? (complianceTesting as { scenarios: unknown[] }).scenarios.filter((s): s is string => typeof s === 'string')
        : [];
      const scenarios = new Set(
        storyboardCompat?.version === '3.0'
          ? capabilityScenarios
          : existingCapabilityScenarios,
      );
      for (const scenario of capabilityScenarios) {
        scenarios.add(scenario);
      }
      structured.compliance_testing = {
        ...complianceTesting,
        scenarios: [...scenarios],
      };
      // Experimental 3.3 holds: hold_policy, extend_hold, ranking, installment holds.
      applyHoldCapabilities(structured, servedVersion, proposalNegotiationProfile, storyboardCompat);
    }
    if (isInventoryTenant(tenantId)) {
      structured.compliance_testing = {
        ...(structured.compliance_testing && typeof structured.compliance_testing === 'object' ? structured.compliance_testing : {}),
        scenarios: [...INVENTORY_COMPLY_SCENARIOS],
      };
      if (isAdserverKindTenant(tenantId) && structured.media_buy && typeof structured.media_buy === 'object') {
        advertiseGeoPlaces(structured.media_buy, tenantId);
      }
    }
    // Every tenant: a release whose capabilities schema closes the scenario
    // enum (3.0) never sees scenarios added after it, whichever projection
    // above or SDK derivation contributed them.
    if (structured.compliance_testing && typeof structured.compliance_testing === 'object') {
      const listed = (structured.compliance_testing as { scenarios?: unknown }).scenarios;
      if (Array.isArray(listed)) {
        const scenarios = complianceScenariosForServedVersion(
          listed.filter((s): s is string => typeof s === 'string'),
          storyboardCompat?.version === '3.0' ? '3.0' : servedVersion,
        );
        // The schema requires a non-empty list; with nothing left to claim,
        // drop the block rather than advertise an invalid one.
        if (scenarios.length > 0) {
          structured.compliance_testing = { ...structured.compliance_testing, scenarios };
        } else {
          delete structured.compliance_testing;
        }
      }
    }
    projectWholesaleCapabilities(structured, tenantId, storyboardCompat?.version === '3.0' ? '3.0' : servedVersion, storyboardCompat);
    // Experimental 3.3 collection cards, catalog and brand links (#8181).
    if (storyboardCompat?.version !== '3.0') projectCollectionCapabilities(structured, tenantId, servedVersion);
    // Every tenant, last: withhold fields added after the served release
    // (3.3 account.stable_account_id, governance.supports_budget_periods,
    // the property-breakdown feature flags, ...), whichever projection above
    // or SDK derivation contributed them.
    parsed.result!.structuredContent = omitFieldsAddedAfterRelease(
      structured,
      'protocol/get-adcp-capabilities-response.json',
      storyboardCompat?.version === '3.0' ? '3.0' : servedVersion,
    );
    const firstText = parsed.result?.content?.[0];
    if (firstText?.type === 'text') {
      firstText.text = 'Capabilities retrieved successfully.';
    }
    return Buffer.from(JSON.stringify(parsed), 'utf8');
  } catch {
    return body;
  }
}

function projectWholesaleCapabilities(
  structured: {
    media_buy?: Record<string, unknown>;
    signals?: Record<string, unknown>;
    wholesale_feed_versioning?: Record<string, unknown>;
    wholesale_feed_webhooks?: Record<string, unknown>;
    webhook_signing?: Record<string, unknown>;
    identity?: Record<string, unknown>;
  },
  tenantId: string,
  servedVersion: string,
  storyboardCompat?: TrainingContext['storyboardCompat'],
): void {
  const addBrandIdentity = (): void => {
    const brandJsonUrl = storyboardCompat?.version === '3.0'
      ? `${getIdentityBaseUrl()}/.well-known/brand.json?compat=3.0`
      : `${getIdentityBaseUrl()}/.well-known/brand.json`;
    structured.identity = {
      ...(structured.identity ?? {}),
      brand_json_url: brandJsonUrl,
    };
  };

  const addWebhookSigning = (): void => {
    structured.webhook_signing = {
      supported: true,
      profile: 'adcp/webhook-signing/v1',
      algorithms: [...SELLER_WEBHOOK_SIGNING_ALGORITHMS],
      legacy_hmac_fallback: legacyHmacFallbackForServedRelease(servedVersion),
      delivery_retry_horizon_seconds: 86400,
    };
  };

  // Every training-agent tenant is represented by the same published brand
  // identity, even when it does not implement wholesale-feed webhooks.
  addBrandIdentity();

  if (storyboardCompat?.version === '3.0') {
    delete structured.wholesale_feed_versioning;
    delete structured.wholesale_feed_webhooks;
    addWebhookSigning();
    return;
  }

  const productWholesale = tenantId === 'sales';
  const signalWholesale = tenantId === 'signals';
  if (!productWholesale && !signalWholesale) {
    delete structured.wholesale_feed_versioning;
    delete structured.wholesale_feed_webhooks;
    return;
  }

  if (productWholesale) {
    const mediaBuy = structured.media_buy && typeof structured.media_buy === 'object' ? structured.media_buy : {};
    structured.media_buy = { ...mediaBuy, buying_modes: ['brief', 'wholesale', 'refine'] };
    delete structured.signals;
  }

  if (signalWholesale) {
    const signals = structured.signals && typeof structured.signals === 'object' ? structured.signals : {};
    const features = signals.features && typeof signals.features === 'object' ? signals.features as Record<string, unknown> : {};
    structured.signals = {
      ...signals,
      discovery_modes: ['brief', 'wholesale'],
      features: { ...features, catalog_signals: true },
    };
  }

  structured.wholesale_feed_versioning = {
    supported: true,
    pricing_version_separate: true,
    cache_scope_account: true,
  };
  structured.wholesale_feed_webhooks = {
    supported: true,
    event_types: [
      ...(productWholesale ? PRODUCT_WHOLESALE_EVENTS : []),
      ...(signalWholesale ? SIGNAL_WHOLESALE_EVENTS : []),
      'wholesale_feed.bulk_change',
    ],
  };
  addWebhookSigning();
}

/**
 * Mount tenant routes under the training-agent router. Each tenant gets:
 *   POST /<tenant>/mcp   — MCP endpoint
 *   OPTIONS /<tenant>/mcp — CORS preflight
 */
export interface TenantRouteMiddleware {
  /** Rate limiter applied to every tenant POST. */
  rateLimit?: RequestHandler;
  /** Bearer-auth middleware applied to every tenant POST (sets `res.locals.trainingPrincipal`). */
  requireAuth?: RequestHandler;
  /** Resource-bound user OAuth only on the canonical sales endpoint. */
  requireSalesAuth?: RequestHandler;
  /**
   * Bearer-auth middleware for the governance tenant's routes. Accepts the
   * shared credentials plus minted sandbox governance-agent credentials
   * (governance-agent-credentials.ts), which authenticate nowhere else.
   * Falls back to `requireAuth`.
   */
  requireGovernanceAuth?: RequestHandler;
  /** Local storyboard-runner compatibility shims. Never set in deployed routes. */
  storyboardCompat?: TrainingContext['storyboardCompat'];
}

export const PROPOSAL_NEGOTIATION_PROFILE_ROUTES = [
  { path: PROPOSAL_NEGOTIATION_PROFILE_PATHS[0], profile: 'typed-negotiation' },
  { path: PROPOSAL_NEGOTIATION_PROFILE_PATHS[1], profile: 'constrained-seller' },
  { path: PROPOSAL_NEGOTIATION_PROFILE_PATHS[2], profile: 'finalization-failure' },
] as const satisfies ReadonlyArray<{
  path: string;
  profile: Exclude<NonNullable<TrainingContext['proposalNegotiationProfile']>, 'ask-only'>;
}>;

export { IDENTITY33_ROUTE };

/** Production deployments opt in, as for the proposal-profile lab routes. */
export function identity33RouteEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const configured = env.ENABLE_ADCP_3_3_IDENTITY_ROUTE;
  if (configured !== undefined) return configured === '1' || configured.toLowerCase() === 'true';
  return env.NODE_ENV !== 'production';
}

/** Production deployments opt in so private installations do not expose public lab routes unintentionally. */
export function proposalNegotiationProfilesEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const configured = env.ENABLE_ADCP_3_2_PROPOSAL_PROFILES;
  if (configured !== undefined) return configured === '1' || configured.toLowerCase() === 'true';
  return env.NODE_ENV !== 'production';
}

export function mountTenantRoutes(
  parent: Router,
  tenantIds: readonly string[],
  middleware: TenantRouteMiddleware = {},
): void {
  const holder = createRegistryHolder({ storyboardCompat: middleware.storyboardCompat });
  const profileHolders = new Map(
    PROPOSAL_NEGOTIATION_PROFILE_ROUTES.map(({ profile }) => [
      profile,
      createRegistryHolder({
        storyboardCompat: middleware.storyboardCompat,
        proposalNegotiationProfile: profile,
      }),
    ]),
  );
  // Eagerly start the 6-tenant registry init at mount time (server boot)
  // instead of waiting for the first request. On a fresh Fly machine the
  // cold init takes 30–60s — longer than the post-deploy smoke's 16s
  // retry budget — which made every deploy fail the smoke even though
  // production was healthy minutes later. Pre-warming shifts that work
  // to before traffic arrives and lets the smoke catch real init bugs
  // (#3854 in-memory task registry, #3869 noopJwksValidator under
  // NODE_ENV=production) without false-failing on cold-start latency.
  //
  // The promise is fire-and-forget here: per-request handlers await the
  // same in-flight promise via `holder.get()`, so a slow init still
  // serves correctly — the eager call only ensures the work has started.
  // Errors are logged; the holder resets `pendingInit` on rejection so
  // the next request retries.
  holder.get().catch((err) => {
    logger.error(
      {
        err,
        errMessage: err instanceof Error ? err.message : String(err),
        errName: err instanceof Error ? err.name : undefined,
        errStack: err instanceof Error ? err.stack : undefined,
        errCause: err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined,
      },
      'Eager tenant registry init failed at boot; per-request init will retry',
    );
  });
  if (middleware.storyboardCompat?.version !== '3.0' && proposalNegotiationProfilesEnabled()) {
    for (const [profile, profileHolder] of profileHolders) {
      profileHolder.get().catch(err => {
        logger.error({ err, profile }, 'Proposal-profile tenant registry prewarm failed');
      });
    }
  }
  // The hosted 3.3 preview (#8181) has its own registry, so stable requests
  // keep exactly the stable configuration: the SDK shapes every response
  // down from its configured ceiling. Built on the first preview-pinned
  // request; production prewarms it once the stable registry is up.
  const previewHolder = TRAINING_AGENT_SERVES_HOSTED_PREVIEW && middleware.storyboardCompat?.version !== '3.0'
    ? createRegistryHolder({ storyboardCompat: middleware.storyboardCompat, preview: true, tenantIds })
    : undefined;
  if (previewHolder && process.env.NODE_ENV === 'production') {
    holder.get().then(() => previewHolder.get()).catch(err => {
      logger.error({ err }, 'Preview tenant registry prewarm failed; the first preview request will retry');
    });
  }
  const mw: RequestHandler[] = [];
  if (middleware.rateLimit) mw.push(middleware.rateLimit);
  if (middleware.requireAuth) mw.push(middleware.requireAuth);
  const salesMw: RequestHandler[] = [];
  if (middleware.rateLimit) salesMw.push(middleware.rateLimit);
  const salesAuth = middleware.requireSalesAuth ?? middleware.requireAuth;
  if (salesAuth) salesMw.push(salesAuth);
  const governanceMw: RequestHandler[] = [];
  if (middleware.rateLimit) governanceMw.push(middleware.rateLimit);
  const governanceAuth = middleware.requireGovernanceAuth ?? middleware.requireAuth;
  if (governanceAuth) governanceMw.push(governanceAuth);
  for (const tenantId of tenantIds) {
    parent.options(`/${tenantId}/mcp`, (_req, res) => {
      setCORSHeaders(res);
      res.status(204).end();
    });
    parent.post(
      `/${tenantId}/mcp`,
      ...(tenantId === 'governance' ? governanceMw : tenantId === 'sales' ? salesMw : mw),
      tenantMcpHandler(holder, tenantId, middleware.storyboardCompat, undefined, previewHolder),
    );
    if (isAdserverKindTenant(tenantId)) {
      // The place resolver an ad server's capabilities advertise. Public: it
      // publishes the seed's region catalogue and nothing per caller.
      parent.get(`/${tenantId}/geo-places`, (req, res) => {
        setCORSHeaders(res);
        const result = resolveGeoPlaces(INVENTORY_TENANT_PROFILES[tenantId].seed, req.query as Record<string, unknown>);
        res.status(result.status).json(result.body);
      });
    }
    parent.get(`/${tenantId}/mcp`, (_req, res) => {
      setCORSHeaders(res);
      res.setHeader('Allow', 'POST, OPTIONS');
      res.status(405).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Method not allowed. Use POST for MCP requests.' },
      });
    });
  }

  // The training agent's own URL is the governance agent the storyboards
  // register (`governance_agent_url: https://test-agent.adcontextprotocol.org`)
  // and the `iss` its governance tokens carry. A seller calls
  // `check_governance` at that registered URL over MCP, so the root serves
  // the governance tenant. Browsers' GET / is untouched.
  if (tenantIds.includes('governance')) {
    parent.options('/', (_req, res) => {
      setCORSHeaders(res);
      res.status(204).end();
    });
    parent.post('/', ...governanceMw, tenantMcpHandler(holder, 'governance', middleware.storyboardCompat, undefined, previewHolder));
  }

  if (
    tenantIds.includes('sales')
    && middleware.storyboardCompat?.version !== '3.0'
    && proposalNegotiationProfilesEnabled()
  ) {
    for (const { path, profile } of PROPOSAL_NEGOTIATION_PROFILE_ROUTES) {
      parent.options(path, (_req, res) => {
        setCORSHeaders(res);
        res.status(204).end();
      });
      parent.post(
        path,
        ...mw,
        tenantMcpHandler(profileHolders.get(profile)!, 'sales', middleware.storyboardCompat, profile),
      );
      parent.get(path, (_req, res) => {
        setCORSHeaders(res);
        res.setHeader('Allow', 'POST, OPTIONS');
        res.status(405).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: 'Method not allowed. Use POST for MCP requests.' },
        });
      });
    }
  }

  if (tenantIds.includes('sales') && middleware.storyboardCompat?.version !== '3.0' && identity33RouteEnabled()) {
    // Built on first use: routes mount before the database is initialized,
    // and the shared replay store needs the pool (a boot-time call throws in
    // production, as lazySigningAuth avoids for the RFC 9421 routes).
    let built: Identity33Runtime | undefined;
    const build = () => (built ??= createIdentity33Runtime({
      stateStore: pickStateStore(),
      replayStore: getReplayStore(),
      getUrl: signedRequestUrl,
    }));
    const runtime: Identity33Runtime = {
      authenticate: req => build().authenticate(req),
      authorize: (ctx, tool, params) => build().authorize(ctx, tool, params),
    };
    const identityHolder = createRegistryHolder({ identity33: { authorize: runtime.authorize }, tenantIds: ['sales'] });
    parent.options(IDENTITY33_ROUTE, (_req, res) => {
      setCORSHeaders(res);
      res.status(204).end();
    });
    parent.post(
      IDENTITY33_ROUTE,
      ...(middleware.rateLimit ? [middleware.rateLimit] : []),
      requireIdentity33(runtime),
      advertiseIdentity33Capabilities(),
      tenantMcpHandler(identityHolder, 'sales', middleware.storyboardCompat),
    );
  }

  // brand.json discovery is mounted at the parent training-agent router in
  // `../index.ts` (schema-conformant per `static/schemas/source/brand.json`
  // oneOf[3]). `getAggregatedPublicJwks()` remains exported for direct
  // callers (governance-signing tests) — buyer-side fetchers walk the
  // chain via brand.json `agents[].jwks_uri` pointers instead of an
  // aggregated top-level JWKS.

  // Signed governance revocation list. Spec requires governance agents to
  // publish this at `{origin of iss}/.well-known/governance-revocations.json`;
  // sellers and auditors poll on the cadence declared in `next_update` and
  // reject any token whose jti or kid appears in the list. The training
  // agent's list is signed-empty by design — the sandbox does not exercise
  // revocation but the endpoint must exist for the JWS profile's fetch-and-
  // parse conformance tests to pass.
  parent.get('/.well-known/governance-revocations.json', async (_req, res, next) => {
    try {
      const signed = await buildSignedRevocationList(getTrainingGovernanceIssuer());
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.json(signed);
    } catch (err) {
      next(err);
    }
  });
}
