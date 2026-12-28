/**
 * Multi-tenant TenantRegistry setup.
 *
 * Six per-specialism tenants — `/sales`, `/signals`, `/governance`,
 * `/creative`, `/creative-builder`, `/brand` — each with its own
 * `DecisioningPlatform` impl, ephemeral signing key, and specialism
 * declarations. Path-routed: tenants register with `agentUrl` like
 * `${CANONICAL_BASE}/<tenantId>`, the router binds tenantId at route
 * definition and dispatches via `registry.resolveByRequest(canonicalHost,
 * '/<tenantId>/mcp')` — independent of the actual request URL so the same
 * handlers work under host-based dispatch
 * (`test-agent.adcontextprotocol.org/sales/mcp`) and under the local
 * Express mount (`/api/training-agent/sales/mcp` — Express strips the
 * prefix before the router runs).
 *
 * Sandbox semantics: session state and idempotency keys are partitioned
 * by `account.brand.domain` / `account.account_id` in open mode, and by
 * `training:<userId>:<moduleId>` in training mode (see
 * `state.ts:sessionKeyFromArgs`). Neither path includes tenantId — cross-
 * tenant scenarios (a buyer creating a media buy on `/sales/mcp` and
 * checking governance on `/governance/mcp` for the same brand) intentionally
 * share session state. Production sellers that need tenant isolation should
 * key by their authenticated principal upstream of the training agent.
 */

import type { Request } from 'express';
import {
  createTenantRegistry,
  createPostgresTaskRegistry,
  createInMemoryTaskRegistry,
  InMemoryStateStore,
  PostgresStateStore,
  type AdcpStateStore,
  type TenantRegistry,
  type TaskRegistry,
  type CreateAdcpServerFromPlatformOptions,
} from '@adcp/sdk/server';
import {
  withSellerManagedIdempotencyReplay,
  withSellerManagedTaskReplay,
} from '../seller-managed-control-jobs.js';
import { getPool } from '../../db/client.js';
import { getSdkIdempotencyStore, scopedPrincipal } from '../idempotency.js';
import { getWebhookSigningMaterial } from '../webhooks.js';
import { isWebhookTestOrDevelopment } from '../webhook-fetch.js';
import { buildSignalsTenantConfig } from './signals.js';
import { buildSalesTenantConfig } from './sales.js';
import { buildGovernanceTenantConfig } from './governance.js';
import { buildCreativeTenantConfig } from './creative.js';
import { buildCreativeBuilderTenantConfig } from './creative-builder.js';
import { buildBrandTenantConfig } from './brand.js';
import { buildSiTenantConfig } from './si.js';
import { INVENTORY_TENANT_IDS, buildInventoryTenantConfig } from './inventory.js';
import { createLogger } from '../../logger.js';
import { TRAINING_AGENT_CURRENT_ADCP_VERSION, type TrainingContext } from '../types.js';
import { TRAINING_AGENT_CANDIDATE_ADCP_VERSION, TRAINING_AGENT_HOSTED_PREVIEW } from '../candidate-version.js';
import { trainingResponseEnhancer } from './release-line-echo.js';
import { getCanonicalBase } from '../canonical-base.js';
import { creativeProjectionAdapters } from '../task-handlers.js';
import { sharedTrainingTaskStore } from '../mcp-task-store.js';
import { taskRegistryNamespaceForTenant } from '../task-registry-scope.js';
import { ensurePreviewSchemaBundle, ensureTrainingAgentSchemaBundle } from '../schema-compat.js';

export { getCanonicalBase } from '../canonical-base.js';

const logger = createLogger('training-agent-tenants');

/**
 * No-op JWKS validator for the training agent. The SDK's default validator
 * fetches `{agentUrl}/.well-known/brand.json`, which for path-routed tenants
 * resolves to the host-root brand.json (RFC 5785) — our aggregated brand.json
 * lives under the parent training-agent router rather than the host root,
 * so the default validator can't reach it.
 *
 * Without a passing validator, tenants are stuck in `'pending'` and the
 * registry refuses traffic. We trade pre-flight validation for functionality
 * because the training agent is a sandbox where the public keys are already
 * advertised at the parent router. Production agents that ship their own
 * deployment should write a path-aware validator (or move brand.json to
 * host root and drop the no-op).
 *
 * No production guard. An earlier version threw under `NODE_ENV=production`
 * unless `ALLOW_NOOP_JWKS_VALIDATOR=1` was set, on the theory that an adopter
 * might accidentally import the no-op into a production tenant registry that
 * should be enforcing JWKS validation. In practice the only consumer of this
 * file is THIS training agent's production deployment — and that deployment
 * uses the no-op by design (path-mounted brand.json). The guard fired in
 * production, marked every tenant `disabled`, and `resolveByRequest` returned
 * null for every per-tenant POST. Removed.
 */
const noopJwksValidator = {
  async validate() {
    return { ok: true as const };
  },
};

/**
 * Canonical agent URL used as each tenant's `agentUrl` and advertised in
 * `brand.json`. In production this is `https://test-agent.adcontextprotocol.org`;
 * locally it falls back to `http://localhost`. Tenants register at
 * `${CANONICAL_BASE}/<tenantId>` so the path prefix matches `/sales/mcp`,
 * `/signals/mcp`, etc. — the same path Express routes resolve to inside
 * the router regardless of whether the request arrived via host-based
 * dispatch (`test-agent.adcontextprotocol.org/sales/mcp`) or the local
 * mount (`/api/training-agent/sales/mcp` — Express strips the prefix
 * before the router runs).
 */
const CANONICAL_BASE = getCanonicalBase();

const CANONICAL_HOST = new URL(CANONICAL_BASE).host;

function buildHostBaseUrl(): string {
  return CANONICAL_BASE;
}

/**
 * Canonical base URL the training agent registers tenants under. Exported so
 * the governance tenant can construct stable JWS `iss` claims pointing at the
 * `/governance` tenant root — the same URL value a buyer's brand.json points
 * at for this agent.
 */
/**
 * Host the registry should match against. Always the canonical host
 * (matching what tenants register with) regardless of the actual Host
 * header on the request — supertest, storyboard runner, and production
 * proxies present different host values, none of which are interesting
 * for tenant resolution.
 */
export function resolveTenantHost(_req: Request): string {
  return CANONICAL_HOST;
}

/**
 * Pick the task registry based on env. Production / staging-like envs MUST
 * use Postgres — we run multiple Fly machines and an in-memory registry
 * would lose task state across instances (buyer creates a media buy on
 * machine A, polls on machine B, sees task-not-found). Test / dev fall back
 * to in-memory: tests don't initialize the postgres pool.
 *
 * The pool is resolved lazily through a `PgQueryable` adapter so
 * `getPool()` doesn't fire at construction. `mountTenantRoutes()` runs
 * before `initializeDatabase()` in the boot order — calling `getPool()`
 * eagerly threw "Database not initialized," and the catch silently
 * downgraded production to the in-memory registry on every cold boot,
 * defeating the whole point of the Postgres backend. Deferring the
 * lookup to first query keeps construction safe and lets the Postgres
 * registry actually be used after the DB is up.
 *
 * The scoped v2 table is created by
 * `server/src/db/migrations/560_scope_adcp_decisioning_tasks.sql`.
 */
function pickTaskRegistry(tenantId: string): TaskRegistry {
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    return createInMemoryTaskRegistry();
  }
  const lazyPool = {
    query: (text: string, values?: unknown[]) => getPool().query(text, values),
  };
  return createPostgresTaskRegistry({
    pool: lazyPool,
    namespace: taskRegistryNamespaceForTenant(tenantId),
    tableName: 'adcp_decisioning_tasks_v2',
  });
}

/**
 * Pick the state store. Mirrors `pickTaskRegistry` policy: Postgres in
 * production, in-memory in dev/test.
 *
 * SDK 6.0.1 hard-refuses the module-singleton `InMemoryStateStore`
 * default outside `{NODE_ENV=test, development}` because multi-tenant
 * deployments would silently share state across resolved tenants. Each
 * tenant `register()` runs `createAdcpServer` for that tenant's platform
 * and trips this guard if `stateStore` is absent. Wire `PostgresStateStore`
 * in production; use a fresh `InMemoryStateStore` in dev/test.
 *
 * The pool is resolved lazily through a `PgQueryable` adapter — calling
 * `getPool()` at construction would fail because `mountTenantRoutes()`
 * runs before `initializeDatabase()` in the boot order. Deferring the
 * lookup to first query lets construction succeed; by the time a tool
 * actually touches `ctx.store`, the pool is initialized.
 *
 * Migration: `server/src/db/migrations/466_adcp_state.sql`.
 */
export function pickStateStore(): AdcpStateStore {
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    return new InMemoryStateStore();
  }
  const lazyPool = {
    query: (text: string, values?: unknown[]) => getPool().query(text, values),
  };
  return new PostgresStateStore(lazyPool);
}

function buildDefaultServerOptions(
  storyboardCompat: TrainingContext['storyboardCompat'] | undefined,
  taskRegistry: TaskRegistry,
  identity33?: CreateAdcpServerFromPlatformOptions['identity33'],
  preview?: boolean,
): CreateAdcpServerFromPlatformOptions {
  const projectionAdapters = creativeProjectionAdapters();
  return {
    name: 'adcp-training-agent',
    version: '1.0.0',
    // The experimental identity route speaks 3.3: the SDK binds identity33
    // to the 3.3 schemas, and Web Bot Auth is a 3.3 profile. The hosted
    // preview registry serves only requests pinned exactly to the preview
    // (tenants/router.ts routes them); every other request stays on a stable
    // registry configured as if the preview did not exist, because the SDK
    // shapes each response down from its configured ceiling.
    adcpVersion: identity33
      ? '3.3'
      : storyboardCompat?.version === '3.0'
        ? '3.0'
        : preview && TRAINING_AGENT_HOSTED_PREVIEW
          ? TRAINING_AGENT_HOSTED_PREVIEW.wireVersion
          : TRAINING_AGENT_CANDIDATE_ADCP_VERSION ?? TRAINING_AGENT_CURRENT_ADCP_VERSION,
    ...(!identity33 && !preview && TRAINING_AGENT_CANDIDATE_ADCP_VERSION && storyboardCompat?.version !== '3.0' && {
      defaultAdcpVersion: TRAINING_AGENT_CURRENT_ADCP_VERSION,
    }),
    ...(identity33 && { identity33 }),
    // @adcp/sdk 17.1.0 serves a `3.3-rc.3` pin as 3.3 by default. The
    // training agent keeps its own policy for that pin: the routes that list
    // the retained preview serve it from its own bundle, and the other tenant
    // registries refuse it (served-release-shape.test.ts).
    wireVersionAliases: false,
    idempotency: withSellerManagedIdempotencyReplay(getSdkIdempotencyStore(), taskRegistry),
    webhooks: getWebhookSigningMaterial(),
    // Preserve terminal inline callbacks when supported by the SDK; actual
    // task handoffs always use the durable framework emitter configured above.
    autoEmitCompletionWebhooks: true,
    taskStore: sharedTrainingTaskStore,
    stateStore: pickStateStore(),
    mergeSeam: 'log-once',
    // Keep the SDK facade's legacy and canonical wire projections on the
    // same catalog-backed identity map used by the raw compatibility handlers.
    // This survives multi-step flows without making legacy identity a
    // current-path persistence primitive.
    legacyCreativeFormatConverter: projectionAdapters.legacyFormatConverter,
    canonicalFormatLegacyResolver: projectionAdapters.canonicalFormatLegacyResolver,
    exposeToolSchemas: true,
    // Echo the negotiated `3.2` release line instead of the SDK bundle label.
    // Also spells codes for the served release (served-code-spelling.ts).
    responseEnhancer: trainingResponseEnhancer,
    validation: storyboardCompat?.version === '3.0'
      ? { requests: 'off', responses: 'off' }
      // @adcp/sdk 17.0.0's identity33 validator compiles the 3.3.0 GA tool
      // schemas without the documents their absolute `$ref`s name
      // (core/version-envelope.json), so every 3.3 call on this route throws
      // "can't resolve reference" instead of validating. 17.0.0-beta.40, on
      // the 3.3.0-rc.3 bundle, did not. Validation stays on for every other
      // registry; restore it here once the SDK resolves those refs.
      : identity33
        ? { requests: 'off', responses: 'off' }
      // SDK 14 surfaces several useful legacy-response diagnostics, but a
      // global strict gate would reject otherwise compatible non-compact
      // tenant flows. Roll those findings down in warning mode while the new
      // compact lifecycle keeps dedicated strict contract coverage.
      : { requests: 'warn', responses: 'warn' },
    // F11 — accept loopback push_notification_config.url only in explicit
    // test/development environments.
    // Conformance storyboards bind a loopback HTTP receiver and supply
    // `http://127.0.0.1:<port>/webhook`; production and unknown runtimes keep
    // the SSRF-safe rejection. The framework emits a footgun warning if this
    // is set in production without an ack env, which we tolerate (the warning
    // surfaces operator misconfig).
    allowPrivateWebhookUrls: isWebhookTestOrDevelopment(process.env.NODE_ENV),
    resolveIdempotencyPrincipal: (
      ctx: { authInfo?: { clientId?: string } },
      params: Record<string, unknown>,
      _toolName: string,
    ) => {
      const auth = ctx.authInfo?.clientId ?? 'anonymous';
      if (auth !== 'static:public' && auth !== 'static:public:shared') return auth;
      const usageAccount = Array.isArray(params.usage)
        ? (params.usage[0] as { account?: unknown } | undefined)?.account
        : undefined;
      const account = (params.account ?? usageAccount) as { account_id?: string; brand?: { domain?: string } } | undefined;
      const accountScope = account?.account_id
        ? `a:${account.account_id}`
        : account?.brand?.domain
          ? `b:${account.brand.domain.toLowerCase()}`
          : undefined;
      return scopedPrincipal(auth, accountScope);
    },
  };
}

/**
 * Per-router-instance registry holder. Created on first request to capture
 * the actual host (ephemeral port for tests, BASE_URL host in production).
 * One holder per `createTrainingAgentRouter()` call — necessary so multiple
 * server instances in the same process (e.g., test isolation) don't share
 * a cached registry pinned to a stale port.
 */
export interface RegistryHolder {
  /**
   * Resolve the (possibly in-flight) tenant registry. Per-request handlers
   * call this; the first caller triggers init, subsequent callers reuse
   * the same promise.
   */
  get(): Promise<TenantRegistry>;
}

export function createRegistryHolder(options: {
  storyboardCompat?: TrainingContext['storyboardCompat'];
  proposalNegotiationProfile?: TrainingContext['proposalNegotiationProfile'];
  /** Experimental 3.3 identity authorization; serves AdCP 3.3. */
  identity33?: CreateAdcpServerFromPlatformOptions['identity33'];
  /** Serve the hosted 3.3 preview (candidate-version.ts). The router sends
   * this registry only requests pinned exactly to it. */
  preview?: boolean;
  /** Register only these tenants. Defaults to every tenant. */
  tenantIds?: readonly string[];
} = {}): RegistryHolder {
  let registry: TenantRegistry | null = null;
  let pendingInit: Promise<TenantRegistry> | null = null;

  return {
    async get(): Promise<TenantRegistry> {
      if (registry) return registry;
      if (pendingInit) return pendingInit;
      const promise = (async () => {
        await ensureTrainingAgentSchemaBundle();
        if (options.preview) await ensurePreviewSchemaBundle();
        const t0 = Date.now();
        logger.info('Tenant registry init starting');
        const hostBase = buildHostBaseUrl();
        const signalsTaskRegistry = pickTaskRegistry('signals');
        const salesTaskRegistry = withSellerManagedTaskReplay(pickTaskRegistry('sales'));
        const reg = createTenantRegistry({
          defaultServerOptions: buildDefaultServerOptions(options.storyboardCompat, salesTaskRegistry, options.identity33, options.preview),
          jwksValidator: noopJwksValidator,
          autoValidate: true,
        });
        const tCreate = Date.now();
        const configs = [
          { id: 'signals', taskRegistry: signalsTaskRegistry, cfg: buildSignalsTenantConfig(hostBase, options, signalsTaskRegistry) },
          { id: 'sales', taskRegistry: salesTaskRegistry, cfg: buildSalesTenantConfig(hostBase, options, salesTaskRegistry) },
          { id: 'governance', taskRegistry: pickTaskRegistry('governance'), cfg: buildGovernanceTenantConfig(hostBase, options) },
          { id: 'creative', taskRegistry: pickTaskRegistry('creative'), cfg: buildCreativeTenantConfig(hostBase, options) },
          { id: 'creative-builder', taskRegistry: pickTaskRegistry('creative-builder'), cfg: buildCreativeBuilderTenantConfig(hostBase, options) },
          { id: 'brand', taskRegistry: pickTaskRegistry('brand'), cfg: buildBrandTenantConfig(hostBase, options) },
          { id: 'si', taskRegistry: pickTaskRegistry('si'), cfg: buildSiTenantConfig(hostBase, options) },
          // Inventory tenants serve only the current wire, never the 3.0 compat route.
          ...(options.storyboardCompat?.version === '3.0' ? [] : INVENTORY_TENANT_IDS.map(id => (
            { id, taskRegistry: pickTaskRegistry(id), cfg: buildInventoryTenantConfig(id, hostBase, options), optional: true }
          ))),
        ].filter(({ id }) => !options.tenantIds || options.tenantIds.includes(id));
        const tConfigs = Date.now();
        // awaitFirstValidation:true blocks until the no-op validator
        // promotes the tenant to 'healthy'. Without it the first request
        // would race the background validation and see 'pending' (refused
        // traffic) for the first ~10ms.
        await Promise.all(
          configs.map(async ({ id, taskRegistry, cfg, ...entry }) => {
            const start = Date.now();
            try {
              await reg.register(cfg.tenantId, {
                ...cfg.config,
                serverOptions: {
                  ...cfg.config.serverOptions,
                  taskRegistry,
                },
              }, { awaitFirstValidation: true });
              logger.info({ tenantId: id, elapsedMs: Date.now() - start }, 'Tenant registered');
            } catch (err) {
              logger.error(
                {
                  err,
                  errMessage: err instanceof Error ? err.message : String(err),
                  errStack: err instanceof Error ? err.stack : undefined,
                  tenantId: id,
                  elapsedMs: Date.now() - start,
                },
                'Tenant register failed',
              );
              // An inventory tenant (#9025) that fails to register stays
              // down without taking the other tenants with it.
              if ('optional' in entry && entry.optional) return;
              throw err;
            }
          }),
        );
        logger.info(
          {
            hostBase,
            createMs: tCreate - t0,
            configBuildMs: tConfigs - tCreate,
            registerMs: Date.now() - tConfigs,
            totalMs: Date.now() - t0,
            tenants: configs.map(c => c.id),
          },
          'Tenant registry initialized',
        );
        registry = reg;
        return reg;
      })();
      // Reset pendingInit on rejection so a transient init failure (e.g.,
      // DNS hiccup during the no-op validator's first probe) doesn't
      // poison every subsequent request with the same rejected promise
      // until machine restart.
      promise.catch(() => { pendingInit = null; });
      pendingInit = promise;
      return promise;
    },
  };
}
