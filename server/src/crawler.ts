import type { Agent, FederatedAgent, ResolvedBrand } from "./types.js";
import type { Client, PoolClient } from "pg";
import { PropertyCrawler, getPropertyIndex, type AgentInfo, type CrawlResult } from "@adcp/sdk";
import { sanitizeAdagentsProperty } from "./discovery/property-index-guard.js";
import { FederatedIndexService } from "./federated-index.js";
import type { DiscoveredAgent } from "./db/federated-index-db.js";
import { AdAgentsManager, type AdAgentsValidationResult } from "./adagents-manager.js";
import { BrandManager, type BrandValidationResult, type HousePortfolioVariant } from "./brand-manager.js";
import { BrandDatabase } from "./db/brand-db.js";
import {
  AdagentsManifestProvenanceError,
  AdagentsManifestRollbackError,
  PublisherCrawlLeaseLostError,
  PublisherDatabase,
  adagentsChangedFields,
  canonicalizeAgentUrl,
  publisherPropertiesFanoutChildDomains,
  type AdagentsManifest,
  type AdagentsAuthorizedAgent,
  type AdagentsMissingCheckResult,
  type UpsertAdagentsCacheResult,
} from "./db/publisher-db.js";
import { registryAgentUrlLookupKey } from "./db/registry-agent-url-key.js";
import { SupplyPathAuthorityChangeUnconfirmedError } from './services/supply-path-authority-state.js';
import { canonicalizePublisherDomain } from "./services/publisher-domain.js";
import { MemberDatabase } from "./db/member-db.js";
import { CapabilityDiscovery } from "./capabilities.js";
import { HealthChecker, settleTransientHealth } from "./health.js";
import { AgentSnapshotDatabase, type AgentCapabilitiesSnapshotRow } from "./db/agent-snapshot-db.js";
import { AgentContextDatabase } from "./db/agent-context-db.js";
import { AAO_HOST } from "./config/aao.js";
import { AAO_UA_DISCOVERY } from "./config/user-agents.js";
import { createLogger } from "./logger.js";
import type { CatalogEventsDatabase, WriteEventInput } from "./db/catalog-events-db.js";
import {
  agentProfileChangedFields,
  type AgentInventoryProfile,
  type AgentInventoryProfilesDatabase,
  type ProfileUpsertInput,
} from "./db/agent-inventory-profiles-db.js";
import { getClient, getDedicatedClient, query, withDatabaseDeadline } from "./db/client.js";
import { PropertyDatabase } from "./db/property-db.js";
import { verifyHostedPropertyOrigin } from "./services/hosted-property-origin-verifier.js";
import { insertTypeReclassification } from "./db/type-reclassification-log-db.js";
import { resolveUserAgentAuth } from "./routes/helpers/resolve-user-agent-auth.js";
import { adaptAuthForSdk, type SdkAuth } from "./services/sdk-auth-adapter.js";
import { isComplianceRefreshAccessFailure, type ComplianceRefreshAuthorizationGuard } from "./services/compliance-refresh-authorization.js";
import {
  PublisherCrawlRequestsDatabase,
  REVALIDATION_SWEEP_SOURCE,
  type CreatePublisherCrawlRequestInput,
  type PublisherCrawlRequest,
  type ClaimedPublisherCrawlRequest,
  type PublisherCrawlReconcileCounts,
  type RevalidationSweepEnqueueResult,
} from "./db/publisher-crawl-requests-db.js";

const log = createLogger('crawler');
// Inventory profiles are a derived search projection, not the authorization
// source of truth. Avoid a registry-wide property expansion for network agents
// during a crawl; the publisher/auth rows have already been persisted by this
// point. A dedicated aggregate profile query can replace this guard later.
const INVENTORY_PROFILE_PUBLISHER_FANOUT_CAP = 1_000;
const SINGLE_DOMAIN_CRAWL_DB_DEADLINE_MS = 60_000;
const PUBLISHER_CRAWL_QUEUE_CONCURRENCY = 4;
const PUBLISHER_CRAWL_LEASE_MS = 2 * 60_000;
const PUBLISHER_CRAWL_HEARTBEAT_MS = 30_000;
const PUBLISHER_CRAWL_DEFER_MS = 30_000;
const PUBLISHER_CRAWL_RETENTION_MS = 30 * 24 * 60 * 60_000;
// Consecutive re-validation sweep checks that must find a publisher's
// adagents.json missing (404/410) before its cached manifest is cleared.
const PUBLISHER_ADAGENTS_MISSING_CLEAR_THRESHOLD = 2;
const CRAWL_EXECUTION_LOCK_OPERATION_TIMEOUT_MS = 10_000;
const FULL_CRAWL_INTENT_LOCK_WAIT_MS = 10_000;
// A single house manifest must not monopolize a crawl request. Pointer fetches
// already have a 10-second transport timeout; this cap and small concurrency
// bound keep the worst-case fan-out within the single-domain crawl budget.
const HOUSE_PORTFOLIO_REF_SCAN_LIMIT = 20;
const HOUSE_PORTFOLIO_REF_SCAN_CONCURRENCY = 4;

export type SingleDomainCrawlOutcome = 'completed' | 'invalid';

export function isPublisherCrawlQueueEnabled(): boolean {
  return process.env.PUBLISHER_CRAWL_QUEUE_ENABLED === 'true';
}

// ── Publisher re-validation sweep configuration ──────────────────────
//
// The hourly crawl only re-checks publishers that a crawled agent or a
// member profile still claims. The sweep re-validates every other publisher
// on a schedule by enqueueing the stalest ones into publisher_crawl_requests.
// Each knob is an env var so it can change without a code change:
//
//   PUBLISHER_REVALIDATION_SWEEP_ENABLED           'false' turns the sweep off (default on)
//   PUBLISHER_REVALIDATION_SWEEP_STALE_DAYS        re-check once last_validated is older (default 7)
//   PUBLISHER_REVALIDATION_SWEEP_HOURLY_LIMIT      domains enqueued per rolling hour, all instances (default 300)
//   PUBLISHER_REVALIDATION_SWEEP_INTERVAL_MINUTES  minutes between runs, 1-60 (default 15)
//
// Each run enqueues at most HOURLY_LIMIT * INTERVAL / 60 domains (75 by
// default) and spreads them over the interval, so the queue worker's bounded
// concurrency (PUBLISHER_CRAWL_QUEUE_CONCURRENCY) drains them about one at a
// time instead of in a burst.
const PUBLISHER_REVALIDATION_SWEEP_DEFAULT_STALE_DAYS = 7;
const PUBLISHER_REVALIDATION_SWEEP_DEFAULT_HOURLY_LIMIT = 300;
const PUBLISHER_REVALIDATION_SWEEP_DEFAULT_INTERVAL_MINUTES = 15;
// One retry a minute later for a transient origin failure; after that the
// domain waits for the sweep's own backoff instead of the queue's 2-hour tail.
// A completed but unusable origin answer (crawl_origin_unusable) is not
// retried at all.
const PUBLISHER_REVALIDATION_SWEEP_MAX_ATTEMPTS = 2;
const PUBLISHER_REVALIDATION_SWEEP_INITIAL_DELAY_MS = 60_000;

export interface PublisherRevalidationSweepConfig {
  enabled: boolean;
  staleAfterDays: number;
  hourlyLimit: number;
  intervalMinutes: number;
  perRunLimit: number;
}

function sweepIntegerSetting(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  maximum: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    log.warn({ setting: name, value: raw, fallback, maximum }, 'Ignoring invalid publisher re-validation sweep setting');
    return fallback;
  }
  return parsed;
}

export function publisherRevalidationSweepConfig(
  env: NodeJS.ProcessEnv = process.env,
): PublisherRevalidationSweepConfig {
  const staleAfterDays = sweepIntegerSetting(
    env, 'PUBLISHER_REVALIDATION_SWEEP_STALE_DAYS', PUBLISHER_REVALIDATION_SWEEP_DEFAULT_STALE_DAYS, 365,
  );
  const hourlyLimit = sweepIntegerSetting(
    env, 'PUBLISHER_REVALIDATION_SWEEP_HOURLY_LIMIT', PUBLISHER_REVALIDATION_SWEEP_DEFAULT_HOURLY_LIMIT, 10_000,
  );
  const intervalMinutes = sweepIntegerSetting(
    env, 'PUBLISHER_REVALIDATION_SWEEP_INTERVAL_MINUTES', PUBLISHER_REVALIDATION_SWEEP_DEFAULT_INTERVAL_MINUTES, 60,
  );
  return {
    enabled: env.PUBLISHER_REVALIDATION_SWEEP_ENABLED !== 'false',
    staleAfterDays,
    hourlyLimit,
    intervalMinutes,
    perRunLimit: Math.max(1, Math.ceil((hourlyLimit * intervalMinutes) / 60)),
  };
}

function crawlRequestEventAttribution(source: string | undefined): { actor: string; source: string } {
  return source === REVALIDATION_SWEEP_SOURCE
    ? { actor: 'pipeline:revalidation_sweep', source: REVALIDATION_SWEEP_SOURCE }
    : { actor: 'api:crawl-request', source: 'crawl_request' };
}

function unknownClassificationProbeDue(
  snapshot: AgentCapabilitiesSnapshotRow | undefined,
  now: Date = new Date(),
): boolean {
  if (!snapshot) return true;
  if (snapshot.inferred_type !== null) return true;
  if (snapshot.probe_terminal_state) return false;
  if (!snapshot.next_probe_after) return true;
  return new Date(snapshot.next_probe_after).getTime() <= now.getTime();
}

/**
 * Compare a freshly-fetched adagents.json against the previously-cached
 * body for the same domain. Every semantic top-level section participates,
 * including formats and placements. Transport/version metadata (`$schema`
 * and `last_updated`) is ignored. Arrays compare positionally; nested object
 * keys are sorted so two semantically identical manifests with different key
 * insertion order match.
 */
export function manifestContentChanged(
  previous: AdagentsManifest | null,
  next: AdagentsManifest,
): boolean {
  return manifestChangedFields(previous, next).length > 0;
}

/**
 * Return the semantic top-level adagents.json fields that changed. Missing
 * catalog arrays and empty arrays are equivalent, matching schema defaults.
 * On first discovery, every present semantic section is returned.
 */
export function manifestChangedFields(
  previous: AdagentsManifest | null,
  next: AdagentsManifest,
): string[] {
  return adagentsChangedFields(previous, next);
}

type ManifestProperty = {
  property_id?: string;
  property_type: string;
  name: string;
  identifiers: Array<{ type: string; value: string }>;
  tags?: string[];
  publisher_domain?: string;
};

export interface PublisherAdagentsRevalidationResult {
  domain: string;
  adagents_valid: boolean;
  checked_at: string;
  error?: string;
  issues?: {
    errors: AdAgentsValidationResult['errors'];
    warnings: AdAgentsValidationResult['warnings'];
  };
  properties_count?: number;
  authorized_agents_count?: number;
  status_code?: number;
  response_bytes?: number;
  resolved_url?: string;
  discovery_method?: AdAgentsValidationResult['discovery_method'];
  manager_domain?: string;
}

export interface SingleDomainCrawlContext {
  requestId?: string;
  source?: string;
  leaseToken?: string;
  isLeaseValid?: () => boolean;
  /**
   * Filled in when the crawl completes with a cached manifest: the
   * authorizations its reconcile removed. The queue worker records these on
   * the request so they can be attributed to its source.
   */
  reconcileCounts?: PublisherCrawlReconcileCounts;
  /**
   * Filled in when a re-validation sweep check found the publisher's
   * adagents.json missing: whether it counted, and whether it cleared the
   * cache. The database write already recorded it on the request.
   */
  missingManifestCheck?: AdagentsMissingCheckResult;
}

interface CrawlExecutionLock {
  isValid(): boolean;
  release(): Promise<void>;
}

class CrawlExecutionLockLostError extends Error {
  readonly code = 'crawl_execution_lock_lost';

  constructor() {
    super('Crawl execution lock ownership was lost');
    this.name = 'CrawlExecutionLockLostError';
  }
}

function isCrawlOwnershipLoss(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return error instanceof CrawlExecutionLockLostError ||
    error instanceof PublisherCrawlLeaseLostError ||
    code === 'crawl_execution_lock_lost' ||
    code === 'crawl_lease_lost';
}

export class CrawlerService {
  private crawler: PropertyCrawler;
  private crawling: boolean = false;
  private lastCrawl: Date | null = null;
  private lastResult: CrawlResult | null = null;
  private intervalId: NodeJS.Timeout | null = null;
  private initialCrawlTimeoutId: NodeJS.Timeout | null = null;
  private fullCrawlLockRetryTimer: NodeJS.Timeout | null = null;
  private fullCrawlIntentLock: CrawlExecutionLock | null = null;
  private fullCrawlIntentLockAcquisition: Promise<CrawlExecutionLock | null> | null = null;
  private fullCrawlCoordinationInProgress: boolean = false;
  private crawlerSchedulersStopping: boolean = false;
  private federatedIndex: FederatedIndexService;
  private adAgentsManager: AdAgentsManager;
  private brandManager: BrandManager;
  private brandDb: BrandDatabase;
  private publisherDb: PublisherDatabase;
  private memberDb: MemberDatabase;
  private capabilityDiscovery: CapabilityDiscovery;
  private healthChecker: HealthChecker;
  private snapshotDb: AgentSnapshotDatabase;
  private agentContextDb: AgentContextDatabase;
  private eventsDb?: CatalogEventsDatabase;
  private profilesDb?: AgentInventoryProfilesDatabase;
  private crawlRequestsDb: PublisherCrawlRequestsDatabase;
  private publisherCrawlWorkerId: string;
  private coordinateCrawlsAcrossInstances: boolean;
  private crawlLockClientFactory?: () => Promise<Client>;

  constructor(options?: {
    eventsDb?: CatalogEventsDatabase;
    profilesDb?: AgentInventoryProfilesDatabase;
    crawlRequestsDb?: PublisherCrawlRequestsDatabase;
    crawlWorkerId?: string;
  }) {
    this.crawler = new PropertyCrawler({ logLevel: (process.env.LOG_LEVEL as 'debug' | 'info' | 'warn' | 'error') || 'error', userAgent: AAO_UA_DISCOVERY });
    this.federatedIndex = new FederatedIndexService();
    this.adAgentsManager = new AdAgentsManager();
    this.brandManager = new BrandManager();
    this.brandDb = new BrandDatabase();
    this.publisherDb = new PublisherDatabase();
    this.memberDb = new MemberDatabase();
    this.capabilityDiscovery = new CapabilityDiscovery();
    this.healthChecker = new HealthChecker();
    this.snapshotDb = new AgentSnapshotDatabase();
    this.agentContextDb = new AgentContextDatabase();
    this.eventsDb = options?.eventsDb;
    this.profilesDb = options?.profilesDb;
    this.crawlRequestsDb = options?.crawlRequestsDb ?? new PublisherCrawlRequestsDatabase();
    this.coordinateCrawlsAcrossInstances = true;
    this.publisherCrawlWorkerId = options?.crawlWorkerId
      ?? process.env.FLY_MACHINE_ID
      ?? `worker-${process.pid}-${Date.now().toString(36)}`;
  }

  private async tryAcquireCrawlExecutionLock(
    domain?: string,
    waitMs: number = 0,
  ): Promise<CrawlExecutionLock | null> {
    const client: Client = await (this.crawlLockClientFactory
      ? this.crawlLockClientFactory()
      : getDedicatedClient());
    const globalKey = 'registry:crawl-execution';
    const intentKey = 'registry:crawl-intent';
    const publisherKey = domain ? `registry:publisher:${canonicalizePublisherDomain(domain)}` : null;
    let sharedIntentAcquired = false;
    let lockConnectionValid = true;
    let keepaliveInFlight = false;
    const onConnectionError = (error: Error) => {
      if (!lockConnectionValid) return;
      lockConnectionValid = false;
      log.error({ error, domain }, 'Crawl execution lock connection failed; ownership lost');
    };
    const destroyConnection = (): void => {
      if (!client.connection.stream.destroyed) client.connection.stream.destroy();
    };
    const runBounded = async <T>(
      operation: () => Promise<T>,
      label: string,
      timeoutMs: number = CRAWL_EXECUTION_LOCK_OPERATION_TIMEOUT_MS,
    ): Promise<T> => {
      let timeout: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          const error = Object.assign(
            new Error(`Crawl execution lock ${label} exceeded ${timeoutMs}ms`),
            { code: 'crawl_lock_operation_timeout' },
          );
          onConnectionError(error);
          destroyConnection();
          reject(error);
        }, timeoutMs);
      });
      try {
        return await Promise.race([operation(), deadline]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    };
    const closeClient = async (): Promise<void> => {
      try {
        await runBounded(() => client.end(), 'connection close');
      } catch {
        destroyConnection();
      }
    };
    client.on('error', onConnectionError);
    try {
      // A publisher holds the shared intent lock only for its execution-lock
      // admission handshake. Once a full crawl has queued for the exclusive
      // intent lock, PostgreSQL prevents later publishers from bypassing it.
      if (domain) {
        const intent = await runBounded(() => client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_lock_shared(hashtextextended($1, 0)) AS acquired',
          [intentKey],
        ), 'shared intent lock acquisition');
        if (!intent.rows[0]?.acquired) {
          client.off('error', onConnectionError);
          await closeClient();
          return null;
        }
        sharedIntentAcquired = true;
      }

      if (!domain && waitMs > 0) {
        await runBounded(() => client.query("SELECT set_config('lock_timeout', $1, false)", [
          `${Math.max(1, Math.min(waitMs, 300_000))}ms`,
        ]), 'lock timeout setup');
        await runBounded(
          () => client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [globalKey]),
          'global lock acquisition',
          Math.min(waitMs + CRAWL_EXECUTION_LOCK_OPERATION_TIMEOUT_MS, 310_000),
        );
      }
      const global = !domain && waitMs > 0
        ? { rows: [{ acquired: true }] }
        : await runBounded(() => client.query<{ acquired: boolean }>(
            domain
              ? 'SELECT pg_try_advisory_lock_shared(hashtextextended($1, 0)) AS acquired'
              : 'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired',
            [globalKey],
          ), 'global lock acquisition');
      if (!global.rows[0]?.acquired) {
        if (sharedIntentAcquired) {
          await runBounded(
            () => client.query('SELECT pg_advisory_unlock_shared(hashtextextended($1, 0))', [intentKey]),
            'shared intent lock release after contention',
          );
        }
        client.off('error', onConnectionError);
        await closeClient();
        return null;
      }

      if (publisherKey) {
        const publisher = await runBounded(() => client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired',
          [publisherKey],
        ), 'publisher lock acquisition');
        if (!publisher.rows[0]?.acquired) {
          await runBounded(
            () => client.query('SELECT pg_advisory_unlock_shared(hashtextextended($1, 0))', [globalKey]),
            'global lock release after contention',
          );
          if (sharedIntentAcquired) {
            await runBounded(
              () => client.query('SELECT pg_advisory_unlock_shared(hashtextextended($1, 0))', [intentKey]),
              'shared intent lock release after publisher contention',
            );
          }
          client.off('error', onConnectionError);
          await closeClient();
          return null;
        }
      }

      if (sharedIntentAcquired) {
        await runBounded(
          () => client.query('SELECT pg_advisory_unlock_shared(hashtextextended($1, 0))', [intentKey]),
          'shared intent lock release after admission',
        );
      }

      let released = false;
      const keepalive = setInterval(() => {
        if (keepaliveInFlight || !lockConnectionValid) return;
        keepaliveInFlight = true;
        runBounded(() => client.query('SELECT 1'), 'keepalive')
          .catch((error) => onConnectionError(error instanceof Error ? error : new Error('Lock keepalive failed')))
          .finally(() => { keepaliveInFlight = false; });
      }, 15_000);
      keepalive.unref();
      return {
        isValid: () => lockConnectionValid,
        release: async () => {
          if (released) return;
          released = true;
          clearInterval(keepalive);
          try {
            if (publisherKey) {
              await runBounded(
                () => client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [publisherKey]),
                'publisher lock release',
              );
              await runBounded(
                () => client.query('SELECT pg_advisory_unlock_shared(hashtextextended($1, 0))', [globalKey]),
                'global lock release',
              );
            } else {
              await runBounded(
                () => client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [globalKey]),
                'global lock release',
              );
              if (waitMs > 0) {
                await runBounded(() => client.query('RESET lock_timeout'), 'lock timeout reset');
              }
            }
          } catch (error) {
            log.error({ error, domain }, 'Failed to release crawl execution lock; connection discarded');
          } finally {
            client.off('error', onConnectionError);
            await closeClient();
          }
        },
      };
    } catch (error) {
      client.off('error', onConnectionError);
      await closeClient();
      if (error && typeof error === 'object' && 'code' in error && error.code === '55P03') {
        return null;
      }
      throw error;
    }
  }

  /**
   * Announce a pending full crawl across worker instances before waiting for
   * active publisher crawls. This lock deliberately survives execution-lock
   * timeouts and retry gaps; session loss releases it automatically.
   */
  private async tryAcquireFullCrawlIntentLock(): Promise<CrawlExecutionLock | null> {
    const client: Client = await (this.crawlLockClientFactory
      ? this.crawlLockClientFactory()
      : getDedicatedClient());
    const intentKey = 'registry:crawl-intent';
    let connectionValid = true;
    let keepaliveInFlight = false;
    let acquired = false;
    const destroyConnection = (): void => {
      if (!client.connection.stream.destroyed) client.connection.stream.destroy();
    };
    const onConnectionError = (error: Error) => {
      if (!connectionValid) return;
      connectionValid = false;
      log.error({ error }, 'Full crawl intent lock connection failed; ownership lost');
    };
    const runBounded = async <T>(
      operation: () => Promise<T>,
      label: string,
      timeoutMs: number = CRAWL_EXECUTION_LOCK_OPERATION_TIMEOUT_MS,
    ): Promise<T> => {
      let timeout: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          const error = Object.assign(
            new Error(`Full crawl intent lock ${label} exceeded ${timeoutMs}ms`),
            { code: 'crawl_intent_lock_operation_timeout' },
          );
          onConnectionError(error);
          destroyConnection();
          reject(error);
        }, timeoutMs);
      });
      try {
        return await Promise.race([operation(), deadline]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    };
    const closeClient = async (): Promise<void> => {
      try {
        await runBounded(() => client.end(), 'connection close');
      } catch {
        destroyConnection();
      }
    };

    client.on('error', onConnectionError);
    try {
      await runBounded(() => client.query("SELECT set_config('lock_timeout', $1, false)", [
        `${FULL_CRAWL_INTENT_LOCK_WAIT_MS}ms`,
      ]), 'lock timeout setup');
      await runBounded(
        () => client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [intentKey]),
        'acquisition',
        FULL_CRAWL_INTENT_LOCK_WAIT_MS + CRAWL_EXECUTION_LOCK_OPERATION_TIMEOUT_MS,
      );
      acquired = true;
      await runBounded(() => client.query('RESET lock_timeout'), 'lock timeout reset');

      let released = false;
      const keepalive = setInterval(() => {
        if (keepaliveInFlight || !connectionValid) return;
        keepaliveInFlight = true;
        runBounded(() => client.query('SELECT 1'), 'keepalive')
          .catch((error) => onConnectionError(
            error instanceof Error ? error : new Error('Intent lock keepalive failed'),
          ))
          .finally(() => { keepaliveInFlight = false; });
      }, 15_000);
      keepalive.unref();

      return {
        isValid: () => connectionValid,
        release: async () => {
          if (released) return;
          released = true;
          clearInterval(keepalive);
          try {
            if (connectionValid) {
              await runBounded(
                () => client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [intentKey]),
                'release',
              );
            }
          } catch (error) {
            log.error({ error }, 'Failed to release full crawl intent lock; connection discarded');
          } finally {
            client.off('error', onConnectionError);
            await closeClient();
          }
        },
      };
    } catch (error) {
      client.off('error', onConnectionError);
      await closeClient();
      if (!acquired && error && typeof error === 'object' && 'code' in error && error.code === '55P03') {
        return null;
      }
      throw error;
    }
  }

  private async ensureFullCrawlIntentLock(): Promise<boolean> {
    if (this.fullCrawlIntentLock?.isValid()) return true;
    if (this.fullCrawlIntentLock) {
      await this.fullCrawlIntentLock.release();
      this.fullCrawlIntentLock = null;
    }
    if (!this.fullCrawlIntentLockAcquisition) {
      this.fullCrawlIntentLockAcquisition = (async () => {
        const lock = await this.tryAcquireFullCrawlIntentLock();
        if (!lock) return null;
        if (this.crawlerSchedulersStopping) {
          await lock.release();
          return null;
        }
        this.fullCrawlIntentLock = lock;
        return lock;
      })();
    }
    const acquisition = this.fullCrawlIntentLockAcquisition;
    try {
      return (await acquisition) !== null;
    } finally {
      if (this.fullCrawlIntentLockAcquisition === acquisition) {
        this.fullCrawlIntentLockAcquisition = null;
      }
    }
  }

  private async releaseFullCrawlIntentLock(): Promise<void> {
    const lock = this.fullCrawlIntentLock;
    this.fullCrawlIntentLock = null;
    await lock?.release();
  }

  private scheduleFullCrawlLockRetry(agents: Agent[], reason: string): void {
    if (this.fullCrawlLockRetryTimer || this.crawlerSchedulersStopping) return;
    log.warn({ reason }, 'Full crawl coordination unavailable; retrying shortly');
    this.fullCrawlLockRetryTimer = setTimeout(() => {
      this.fullCrawlLockRetryTimer = null;
      this.crawlAllAgents(agents).catch((err) => {
        log.error({ err, reason }, 'Full crawl coordination retry failed');
      });
    }, 30_000);
    this.fullCrawlLockRetryTimer.unref();
  }

  /**
   * Resolve any saved owner auth for an agent URL so probes don't get 401'd
   * by agents that gate discovery/health behind authentication. Returns
   * `undefined` when no org has registered credentials for the URL, which
   * preserves the historical anonymous-probe behavior for purely external
   * agents. Errors are swallowed and logged: a credential lookup failure
   * must never block a heartbeat.
   */
  private async resolveProbeAuth(agentUrl: string): Promise<SdkAuth | undefined> {
    try {
      const ownerOrgId = await this.agentContextDb.findOwnerOrgWithSavedAuth(agentUrl);
      if (!ownerOrgId) return undefined;
      const auth = await resolveUserAgentAuth(this.agentContextDb, ownerOrgId, agentUrl, log);
      return await adaptAuthForSdk(auth, { tokenEndpointLabel: `crawler:${agentUrl}` });
    } catch (err) {
      log.warn({ err, agentUrl }, 'Failed to resolve owner auth for periodic probe; falling back to anonymous');
      return undefined;
    }
  }

  async crawlAllAgents(agents: Agent[]): Promise<CrawlResult> {
    if (this.crawlerSchedulersStopping) {
      log.debug('Crawler schedulers are stopping; skipping full crawl');
      return this.lastResult || this.emptyResult();
    }
    if (this.crawling || this.fullCrawlCoordinationInProgress) {
      log.debug('Crawl already in progress, skipping');
      return this.lastResult || this.emptyResult();
    }

    this.fullCrawlCoordinationInProgress = true;
    let executionLock: CrawlExecutionLock | null = null;
    let retainIntentForRetry = false;
    let coordinating = true;
    const assertExecutionLock = (): void => {
      if (executionLock && !executionLock.isValid()) throw new CrawlExecutionLockLostError();
      if (this.fullCrawlIntentLock && !this.fullCrawlIntentLock.isValid()) {
        throw new CrawlExecutionLockLostError();
      }
    };

    try {
      if (this.coordinateCrawlsAcrossInstances) {
        const hasIntent = await this.ensureFullCrawlIntentLock();
        if (!hasIntent) {
          this.scheduleFullCrawlLockRetry(agents, 'intent_lock_contended');
          return this.lastResult || this.emptyResult();
        }
        if (this.crawlerSchedulersStopping) return this.lastResult || this.emptyResult();
        executionLock = await this.tryAcquireCrawlExecutionLock(undefined, PUBLISHER_CRAWL_LEASE_MS);
        if (!executionLock) {
          this.scheduleFullCrawlLockRetry(agents, 'execution_lock_contended');
          retainIntentForRetry = !this.crawlerSchedulersStopping
            && this.fullCrawlLockRetryTimer !== null
            && (this.fullCrawlIntentLock?.isValid() ?? false);
          return this.lastResult || this.emptyResult();
        }
        if (this.crawlerSchedulersStopping) return this.lastResult || this.emptyResult();
        assertExecutionLock();
      }
      if (this.fullCrawlLockRetryTimer) {
        clearTimeout(this.fullCrawlLockRetryTimer);
        this.fullCrawlLockRetryTimer = null;
      }

      this.crawling = true;
      coordinating = false;

      // Filter out agents whose owners have paused monitoring
      const pausedUrls = await this.getPausedAgentUrls();
      const activeAgents = agents.filter(a => !pausedUrls.has(a.url));
      if (activeAgents.length < agents.length) {
        log.info({ paused: agents.length - activeAgents.length, active: activeAgents.length }, 'Skipping paused agents');
      }
      log.info({ agentCount: activeAgents.length }, 'Starting crawl');

      // Convert our Agent type to AgentInfo for the crawler, starting with config-seeded agents
      const seenAgentUrls = new Set<string>(activeAgents.map(a => a.url));
      const agentInfos: AgentInfo[] = activeAgents.map((agent) => ({
        agent_url: agent.url,
        protocol: agent.protocol || "mcp",
      }));

      // Merge in DB-discovered sales agents from prior crawl cycles so their
      // list_authorized_properties is called by the PropertyCrawler and their
      // publisher claims enter the PropertyIndex for step 2 (adcp#4849).
      try {
        const discoveredSales = await this.federatedIndex.listDiscoveredAgents('sales');
        let added = 0;
        for (const da of discoveredSales) {
          if (seenAgentUrls.has(da.agent_url) || pausedUrls.has(da.agent_url)) continue;
          seenAgentUrls.add(da.agent_url);
          agentInfos.push({
            agent_url: da.agent_url,
            protocol: (da.protocol as 'mcp' | 'a2a') || 'mcp',
          });
          added++;
        }
        if (added > 0) {
          log.debug({ count: added }, 'Including discovered sales agents in PropertyCrawler pass');
        }
      } catch (err) {
        log.warn({ err }, 'Failed to fetch discovered sales agents; proceeding with config agents only');
      }

      // Fetch sales_candidate agents discovered via publisher_properties fan-out.
      // These get included in the same crawlAgents call so the SDK probes their
      // list_authorized_properties alongside registered and confirmed sales agents.
      let salesCandidates: DiscoveredAgent[] = [];
      try {
        salesCandidates = await this.federatedIndex.getSalesCandidatesForProbe();
        let added = 0;
        for (const candidate of salesCandidates) {
          if (seenAgentUrls.has(candidate.agent_url) || pausedUrls.has(candidate.agent_url)) continue;
          seenAgentUrls.add(candidate.agent_url);
          agentInfos.push({
            agent_url: candidate.agent_url,
            protocol: (candidate.protocol as 'mcp' | 'a2a') || 'mcp',
          });
          added++;
        }
        if (added > 0) {
          log.debug({ count: added }, 'Including sales_candidate agents in PropertyCrawler pass');
        }
      } catch (err) {
        log.warn({ err }, 'Failed to fetch sales_candidate agents; proceeding without candidate probes');
      }

      const result = await this.crawler.crawlAgents(agentInfos);
      assertExecutionLock();

      this.lastCrawl = new Date();
      this.lastResult = result;
      log.info({
        totalProperties: result.totalProperties,
        successfulAgents: result.successfulAgents,
        totalAgents: agents.length,
        publisherDomains: result.totalPublisherDomains,
      }, 'Crawl complete');

      if (result.failedAgents > 0) {
        log.warn({ failedAgents: result.failedAgents }, 'Some agents failed (no adagents.json)');
      }

      if (result.errors.length > 0) {
        const errorsByDomain: Record<string, string[]> = {};
        for (const err of result.errors) {
          (errorsByDomain[err.agent_url] ??= []).push(err.error);
        }
        log.warn({ errorsByDomain }, 'Crawl errors');
      }

      if (result.warnings && result.warnings.length > 0) {
        log.warn({ warnings: result.warnings }, 'Crawl warnings');
      }

      // Snapshot pre-crawl state for diffing
      const preCrawlAgents = await this.snapshotAgentState();
      // Capture previously-persisted profiles BEFORE buildInventoryProfiles()
      // overwrites them via upsertProfiles() — this is the only point in the
      // crawl where the "before" values are still readable (see
      // agentProfileChangedFields).
      const previousProfiles = this.profilesDb
        ? await this.profilesDb.getProfilesByUrls([...preCrawlAgents.keys()])
        : [];
      const previousProfilesByUrl = new Map(previousProfiles.map(profile => [profile.agent_url, profile]));
      assertExecutionLock();

      // Populate federated index from PropertyIndex and adagents.json files,
      // including any publisher-domain claims returned by sales_candidate probes.
      const crawledDomains = await this.populateFederatedIndex(agents, assertExecutionLock);
      assertExecutionLock();

      // Promote or back off sales_candidates based on positive PropertyIndex evidence.
      // Absence of an error is not sufficient — the agent must have returned publisher-domain
      // authorizations (non-empty publisher_domains) to earn promotion to 'sales'.
      if (salesCandidates.length > 0) {
        const index = getPropertyIndex();
        for (const candidate of salesCandidates) {
          assertExecutionLock();
          const auth = index.getAgentAuthorizations(candidate.agent_url);
          try {
            if (auth && auth.publisher_domains.length > 0) {
              await this.federatedIndex.promoteSalesCandidateToSales(candidate.agent_url);
              log.debug({ agentUrl: candidate.agent_url }, 'sales_candidate promoted to sales');
            } else {
              await this.federatedIndex.recordSalesCandidateProbeFailure(candidate.agent_url);
            }
          } catch (err) {
            log.warn(
              { agentUrl: candidate.agent_url, err: err instanceof Error ? err.message : err },
              'sales_candidate probe outcome recording failed',
            );
          }
        }
      }

      // Build and upsert inventory profiles
      assertExecutionLock();
      const builtProfiles = await this.buildInventoryProfiles();

      // Diff and produce events (after profiles are built so discovery events include profile data)
      assertExecutionLock();
      await this.produceEventsFromDiff(preCrawlAgents, builtProfiles, previousProfilesByUrl);

      // Scan brand.json for all crawled domains + all hosted brand domains
      const hostedDomains = await this.brandDb.listAllHostedBrandDomains();
      const brandDomains = [...new Set([...crawledDomains, ...hostedDomains])];
      assertExecutionLock();
      await this.scanBrandsForDomains(brandDomains, assertExecutionLock);

      // Brands that name a house without a published brand.json get their
      // verdict from stored records, after the scan has refreshed the houses.
      assertExecutionLock();
      await this.computeUnpublishedHouseRelationshipTrust();

      return result;
    } catch (error) {
      log.error({ err: error }, 'Crawl failed');
      if (error instanceof CrawlExecutionLockLostError || coordinating) {
        this.scheduleFullCrawlLockRetry(
          agents,
          error instanceof CrawlExecutionLockLostError
            ? 'execution_lock_lost'
            : 'coordination_error',
        );
        retainIntentForRetry = !this.crawlerSchedulersStopping
          && this.fullCrawlLockRetryTimer !== null
          && (this.fullCrawlIntentLock?.isValid() ?? false);
      }
      throw error;
    } finally {
      this.crawling = false;
      try {
        await executionLock?.release();
      } finally {
        try {
          if (!retainIntentForRetry) await this.releaseFullCrawlIntentLock();
        } finally {
          this.fullCrawlCoordinationInProgress = false;
        }
      }
    }
  }

  startPeriodicCrawl(
    getAgents: () => Promise<Agent[]>,
    intervalMinutes: number = 60,
    initialDelaySeconds: number = 0,
  ) {
    this.crawlerSchedulersStopping = false;
    const run = () =>
      getAgents()
        .then(agents => this.crawlAllAgents(agents))
        .catch(err => log.error({ err }, 'Periodic crawl failed'));

    if (initialDelaySeconds > 0) {
      this.initialCrawlTimeoutId = setTimeout(() => {
        this.initialCrawlTimeoutId = null;
        run();
      }, initialDelaySeconds * 1_000);
      this.initialCrawlTimeoutId.unref();
    } else {
      run();
    }
    this.intervalId = setInterval(run, intervalMinutes * 60 * 1000);
    // Background loop; never block process (or a vitest worker) exit.
    this.intervalId?.unref();

    log.info({ intervalMinutes, initialDelaySeconds }, 'Periodic crawl started');
  }

  stopPeriodicCrawl() {
    this.crawlerSchedulersStopping = true;
    if (this.initialCrawlTimeoutId) {
      clearTimeout(this.initialCrawlTimeoutId);
      this.initialCrawlTimeoutId = null;
    }
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
      log.info('Periodic crawl stopped');
    }
    if (this.fullCrawlLockRetryTimer) {
      clearTimeout(this.fullCrawlLockRetryTimer);
      this.fullCrawlLockRetryTimer = null;
    }
  }

  getStatus() {
    const index = getPropertyIndex();
    const stats = index.getStats();
    return {
      crawling: this.crawling,
      lastCrawl: this.lastCrawl?.toISOString() || null,
      lastResult: this.lastResult,
      indexStats: stats,
    };
  }

  private async getPausedAgentUrls(): Promise<Set<string>> {
    try {
      const result = await query(
        `SELECT agent_url FROM agent_registry_metadata WHERE monitoring_paused = TRUE`,
      );
      return new Set(result.rows.map((r: { agent_url: string }) => r.agent_url));
    } catch (err) {
      log.warn({ err }, 'Failed to fetch paused agents, treating all as active');
      return new Set();
    }
  }

  private extractDomain(url: string): string {
    try {
      const parsed = new URL(url);
      return parsed.hostname;
    } catch {
      return url;
    }
  }

  private emptyResult(): CrawlResult {
    return {
      totalProperties: 0,
      totalPublisherDomains: 0,
      successfulAgents: 0,
      failedAgents: 0,
      errors: [],
      warnings: [],
    };
  }

  /**
   * Scan brand.json for each domain. Verifies pointer files pointing back to AAO
   * (setting domain_verified on brands) and upserts live authoritative
   * brand.json files into brands.
   */
  /**
   * Scan a single domain for brand.json and upsert discovered/verified brand data.
   */
  async scanBrandForDomain(domain: string, assertExecutionLock?: () => void): Promise<{
    found: boolean;
    valid: boolean;
    variant: BrandValidationResult['variant'] | null;
    manifestPersisted: boolean;
  }> {
    const result = await this.brandManager.validateDomain(domain, { skipCache: true });
    assertExecutionLock?.();
    if (!result.valid || !result.raw_data) {
      return {
        found: result.status_code !== undefined && result.status_code !== 404,
        valid: false,
        variant: result.variant ?? null,
        manifestPersisted: false,
      };
    }

    let manifestPersisted = false;

    if (result.variant === 'authoritative_location') {
      const data = result.raw_data as { authoritative_location: string };
      try {
        const url = new URL(data.authoritative_location);
        const hosted = await this.brandDb.getHostedBrandByDomain(domain);
        if (hosted) {
          const pointsToAaoHostedBrand = url.hostname === AAO_HOST &&
            url.pathname === `/brands/${domain}/brand.json`;
          // Any valid pointer read from the publisher's origin is terminal
          // origin evidence, including central hosting on a third-party CDN.
          // Only the exact AAO-hosted pointer may also promote ownership.
          await this.brandDb.updateHostedBrand(hosted.id, {
            ...(pointsToAaoHostedBrand ? { verified_by_brand_json_pointer: true as const } : {}),
            origin_validated: true,
          });
          if (pointsToAaoHostedBrand && !hosted.domain_verified) {
            log.debug({ domain }, 'Brand verified');
          }
        }
      } catch {
        // Invalid URL in authoritative_location — skip
      }
    } else if (result.variant === 'house_portfolio' ||
               result.variant === 'brand_canonical' ||
               result.variant === 'brand_agent' ||
               result.variant === 'house_redirect') {
      const brandName = this.extractBrandName(result.raw_data, domain);
      const manifest = result.variant === 'house_portfolio' || result.variant === 'brand_canonical'
        ? this.stripLegacyCompatibilityMetadata(result.raw_data as Record<string, unknown>)
        : undefined;
      manifestPersisted = Boolean(manifest);
      // A verified owner's record refuses discovered-brand writes, but a
      // document served from the domain itself is the owner's own statement:
      // it replaces the hosted record.
      const ownerHosted = manifest ? await this.brandDb.getHostedBrandByDomain(domain) : null;
      if (manifest && ownerHosted?.workos_organization_id && ownerHosted.domain_verified) {
        await this.brandDb.updateHostedBrand(ownerHosted.id, {
          brand_json: manifest,
          brand_name: brandName,
          origin_validated: true,
        });
      } else {
        await this.brandDb.upsertDiscoveredBrand({
          domain,
          brand_name: brandName,
          has_brand_manifest: Boolean(manifest),
          brand_manifest: manifest,
          source_type: 'brand_json',
        });
      }

      // Extract properties from brand.json and upsert into catalog
      if (result.variant === 'house_portfolio' || result.variant === 'brand_canonical') {
        await this.upsertBrandProperties(domain, result.raw_data as Record<string, unknown>);
      }

      // A leaf-only crawl cannot discover a house-side-only assertion. Index
      // each portfolio pointer from the house context so referenced leaves are
      // persisted as `house_only` when they do not reciprocate.
      if (result.variant === 'house_portfolio') {
        await this.persistHousePortfolioRelationships(
          result.raw_data as HousePortfolioVariant,
          assertExecutionLock,
        );
      }

      // Compute and persist relationship trust. resolveBrand() re-fetches via
      // its own skipCache path (validateDomain used skipCache:true above so the
      // validation cache is cold), records any relationship declarations, and
      // returns the trust verdict. The double-fetch is acceptable for a
      // background crawler that runs on a schedule.
      try {
        const resolved = await this.brandManager.resolveBrand(domain, { skipCache: true });
        assertExecutionLock?.();
        if (resolved?.relationship_trust) {
          await this.persistResolvedBrandTrust(domain, resolved);
          assertExecutionLock?.();
        }
        // If resolved but trust is absent, leave stale trust and computed_at
        // in place — it is better to serve a stale verified verdict than to
        // silently clear it on an inconclusive resolution pass.
      } catch (err) {
        if (isCrawlOwnershipLoss(err)) throw err;
        log.warn({ domain, err }, 'Trust computation failed during brand scan');
      }
    }

    return {
      found: true,
      valid: true,
      variant: result.variant ?? null,
      manifestPersisted,
    };
  }

  private async persistHousePortfolioRelationships(
    portfolio: HousePortfolioVariant,
    assertExecutionLock?: () => void,
  ): Promise<void> {
    const allRefs = portfolio.brand_refs ?? [];
    const refs = allRefs.slice(0, HOUSE_PORTFOLIO_REF_SCAN_LIMIT);
    if (allRefs.length > refs.length) {
      log.warn(
        {
          houseDomain: portfolio.house.domain,
          totalRefs: allRefs.length,
          scannedRefs: refs.length,
        },
        'House portfolio relationship scan capped',
      );
    }

    for (let offset = 0; offset < refs.length; offset += HOUSE_PORTFOLIO_REF_SCAN_CONCURRENCY) {
      assertExecutionLock?.();
      await Promise.all(
        refs.slice(offset, offset + HOUSE_PORTFOLIO_REF_SCAN_CONCURRENCY).map(async (ref) => {
          try {
            assertExecutionLock?.();
            const resolved = await this.brandManager.resolveHouseBrandReference(
              ref,
              portfolio.house.domain,
              { skipCache: true },
            );
            assertExecutionLock?.();
            if (!resolved?.relationship_trust) return;

            // The pointer resolver has validated the leaf's canonical document, so
            // persist that authoritative identity before caching the relationship.
            await this.brandDb.upsertDiscoveredBrand({
              domain: ref.domain,
              brand_id: ref.brand_id,
              canonical_domain: resolved.canonical_domain,
              brand_name: resolved.brand_name,
              brand_names: resolved.names,
              keller_type: resolved.keller_type,
              parent_brand: resolved.parent_brand,
              brand_agent_url: resolved.brand_agent_url,
              has_brand_manifest: Boolean(resolved.brand_manifest),
              brand_manifest: resolved.brand_manifest,
              source_type: 'brand_json',
            });
            assertExecutionLock?.();
            await this.persistResolvedBrandTrust(ref.domain, resolved);
            assertExecutionLock?.();
          } catch (err) {
            if (isCrawlOwnershipLoss(err)) throw err;
            log.warn(
              { err, houseDomain: portfolio.house.domain, leafDomain: ref.domain },
              'Failed to index house portfolio relationship',
            );
          }
        }),
      );
    }
  }

  private async computeUnpublishedHouseRelationshipTrust(): Promise<void> {
    try {
      const updated = await this.brandDb.computeUnpublishedHouseRelationshipTrust();
      log.info({ updated }, 'Computed relationship trust for unpublished house links');
    } catch (err) {
      log.warn({ err }, 'Failed to compute relationship trust for unpublished house links');
    }
  }

  private async persistResolvedBrandTrust(domain: string, resolved: ResolvedBrand): Promise<void> {
    if (!resolved.relationship_trust) return;
    const isMutualOrInline = resolved.relationship_trust === 'mutual' ||
      resolved.relationship_trust === 'inline';
    const trustedHouseDomain = isMutualOrInline &&
      resolved.house_domain?.toLowerCase() !== domain.toLowerCase()
      ? resolved.house_domain
      : null;
    await this.brandDb.updateRelationshipTrust(domain, {
      relationship_trust: resolved.relationship_trust,
      relationship_verified_at: resolved.relationship_verified_at
        ? new Date(resolved.relationship_verified_at)
        : null,
      // For fully verified states there is no unverified claim. Other states
      // preserve the leaf's own declaration when one exists.
      claimed_house_domain: isMutualOrInline ? null : (resolved.claimed_house_domain ?? null),
      // Passing null is deliberate: transitions away from mutual/inline must
      // clear a previously trusted house edge. An inline master brand can name
      // its own domain as the portfolio house; that is not a hierarchy edge.
      house_domain: trustedHouseDomain,
    });
  }

  /**
   * Extract properties from brand.json and upsert them into the property catalog.
   * brand.json = "what I own" — the brand declares its properties.
   */
  private async upsertBrandProperties(domain: string, brandJson: Record<string, unknown>): Promise<void> {
    const brands = Array.isArray(brandJson.brands) ? brandJson.brands as Array<Record<string, unknown>> : [];
    // Also check top-level properties (for simple brand.json without brands array)
    const topProperties = Array.isArray(brandJson.properties) ? brandJson.properties as Array<Record<string, unknown>> : [];

    const allProperties: Array<{ type: string; identifier: string }> = [];
    for (const brand of brands) {
      const props = Array.isArray(brand.properties) ? brand.properties as Array<Record<string, unknown>> : [];
      for (const p of props) {
        if (typeof p.identifier === 'string' && typeof p.type === 'string') {
          allProperties.push({ type: p.type, identifier: p.identifier.toLowerCase() });
        }
      }
    }
    for (const p of topProperties) {
      if (typeof p.identifier === 'string' && typeof p.type === 'string') {
        allProperties.push({ type: p.type, identifier: p.identifier.toLowerCase() });
      }
    }

    if (allProperties.length === 0) return;

    // Map brand.json property types to catalog identifier types
    const typeMap: Record<string, string> = {
      website: 'domain',
      mobile_app: 'bundle_id',
      ctv_app: 'bundle_id',
      desktop_app: 'bundle_id',
      dooh: 'domain',
      podcast: 'domain',
      radio: 'domain',
      streaming_audio: 'domain',
    };

    try {
      const { uuidv7 } = await import('./db/uuid.js');
      for (const prop of allProperties) {
        const identifierType = typeMap[prop.type] || 'domain';

        // Check if this identifier already exists in the catalog
        const existing = await query<{ property_rid: string }>(
          'SELECT property_rid FROM catalog_identifiers WHERE identifier_type = $1 AND identifier_value = $2',
          [identifierType, prop.identifier]
        );

        if (existing.rows.length > 0) {
          // Property already in catalog — just update the source timestamp
          await query(
            'UPDATE catalog_properties SET source_updated_at = NOW(), updated_at = NOW() WHERE property_rid = $1',
            [existing.rows[0].property_rid]
          );
        } else {
          // New property — insert into catalog
          const rid = uuidv7();
          await query(
            `INSERT INTO catalog_properties (property_rid, classification, source, status, created_by)
             VALUES ($1, 'property', 'contributed', 'active', $2)`,
            [rid, `brand_json:${domain}`]
          );
          await query(
            `INSERT INTO catalog_identifiers (id, property_rid, identifier_type, identifier_value, evidence, confidence)
             VALUES ($1, $2, $3, $4, 'brand_json', 'strong')
             ON CONFLICT (identifier_type, identifier_value) DO NOTHING`,
            [uuidv7(), rid, identifierType, prop.identifier]
          );
        }
      }
      log.debug({ domain, propertyCount: allProperties.length }, 'Upserted brand.json properties to catalog');
    } catch (err) {
      log.warn({ domain, err: err instanceof Error ? err.message : err }, 'Failed to upsert brand properties to catalog');
    }
  }

  private async scanBrandsForDomains(
    domains: string[],
    assertExecutionLock?: () => void,
  ): Promise<void> {
    const CONCURRENCY = 5;
    log.debug({ domainCount: domains.length }, 'Scanning brand.json');

    for (let i = 0; i < domains.length; i += CONCURRENCY) {
      await Promise.all(domains.slice(i, i + CONCURRENCY).map(async (domain) => {
        try {
          assertExecutionLock?.();
          await this.scanBrandForDomain(domain, assertExecutionLock);
        } catch (err) {
          if (isCrawlOwnershipLoss(err)) throw err;
          log.warn({ domain, err: err instanceof Error ? err.message : err }, 'Brand scan failed');
        }
      }));
    }

    log.info({ domainCount: domains.length }, 'Brand scan complete');
  }

  private extractBrandName(data: unknown, fallback: string): string {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj?.names)) {
      for (const localized of obj.names) {
        if (!localized || typeof localized !== 'object' || Array.isArray(localized)) continue;
        const value = Object.values(localized as Record<string, unknown>)
          .find((entry): entry is string => typeof entry === 'string');
        if (value) return value;
      }
    }
    if (typeof obj?.house === 'object' && obj.house !== null) {
      const house = obj.house as Record<string, unknown>;
      if (typeof house.name === 'string') return house.name;
    }
    return fallback;
  }

  private stripLegacyCompatibilityMetadata(
    data: Record<string, unknown>
  ): Record<string, unknown> {
    const { legacy_metadata: _metadata, legacy_properties: _properties, ...publicData } = data;
    return publicData;
  }

  /**
   * Populate the federated index with discovered agents and publishers.
   * This is called after the PropertyCrawler finishes to persist data to PostgreSQL.
   * Returns the set of domains that were crawled (for brand scanning).
   */
  private async populateFederatedIndex(
    agents: Agent[],
    assertExecutionLock: () => void = () => undefined,
  ): Promise<Set<string>> {
    log.debug('Populating federated index');
    const index = getPropertyIndex();

    // Track domains we've already processed to avoid duplicates
    const processedDomains = new Set<string>();

    // 1. Crawl registered publishers' adagents.json files. Walk every
    // profile — the publisher-level `pubConfig.is_public` flag below is
    // the gate; `member_profiles.is_public` is the member-directory
    // listing flag and shouldn't gate publisher discovery.
    const profiles = await this.memberDb.listProfiles({});
    const registeredPublisherDomains: string[] = [];
    for (const profile of profiles) {
      for (const pubConfig of profile.publishers || []) {
        if (pubConfig.is_public && pubConfig.domain) {
          registeredPublisherDomains.push(pubConfig.domain);
        }
      }
    }
    log.debug({ count: registeredPublisherDomains.length }, 'Crawling registered publishers');

    for (const profile of profiles) {
      for (const pubConfig of profile.publishers || []) {
        if (!pubConfig.is_public || !pubConfig.domain) continue;
        if (processedDomains.has(pubConfig.domain)) continue;

        try {
          const validation = await this.adAgentsManager.validateDomain(pubConfig.domain);
          assertExecutionLock();

          if (validation.valid && validation.raw_data?.authorized_agents) {
            const agentCount = validation.raw_data.authorized_agents.length;
            const propCount = validation.raw_data.properties?.length || 0;
            log.debug({ domain: pubConfig.domain, agentCount, propCount }, 'Domain crawled');

            const cachePersisted = await this.cacheAdagentsManifest(
              pubConfig.domain,
              validation.raw_data as AdagentsManifest,
              {
                statusCode: validation.status_code,
                responseBytes: validation.response_bytes,
                resolvedUrl: validation.resolved_url,
                discoveryMethod: validation.discovery_method,
                managerDomain: validation.manager_domain,
              },
            );
            if (!cachePersisted) {
              continue;
            }
            processedDomains.add(pubConfig.domain);

            // Record agents
            for (const authorizedAgent of validation.raw_data.authorized_agents) {
              assertExecutionLock();
              if (!authorizedAgent.url) continue;

              await this.federatedIndex.recordAgentFromAdagentsJson(
                authorizedAgent.url,
                pubConfig.domain,
                authorizedAgent.authorized_for,
                authorizedAgent.property_ids
              );

              // Record properties and link to this agent
              await this.recordPropertiesForAgent(
                this.propertiesForValidation(validation, pubConfig.domain, authorizedAgent),
                pubConfig.domain,
                authorizedAgent.url,
                authorizedAgent.authorized_for
              );

              // Fan out publisher_properties[].publisher_domains[] into
              // per-child rows so the AAO directory inverse-lookup
              // (adcp#4823) returns one row per represented publisher
              // instead of one row for the manager. See adcp#4825 for the
              // inline-resolution rule this implements.
              //
              // Skip when the crawl source is a delegating child (the
              // file lives at the manager via ads.txt MANAGERDOMAIN). In
              // that case the manager's own crawl handles fan-out with
              // correct attribution; firing fan-out here would overwrite
              // siblings' manager_domain with the delegating child's name.
              if (validation.discovery_method !== 'ads_txt_managerdomain') {
                await this.fanOutPublisherPropertiesAuthorizations(
                  authorizedAgent,
                  pubConfig.domain,
                );
              }
            }
            await this.reconcileLegacyAdagentsAgents(pubConfig.domain, validation.raw_data as AdagentsManifest);
          } else {
            log.debug({ domain: pubConfig.domain }, 'No valid adagents.json');
            // Record failed-fetch metadata so the verifier UI can show
            // "Last attempted at <ts> · HTTP <code>" even when no
            // manifest was cached. validation.status_code is set even
            // for non-200 responses; missing only when a network error
            // prevented any HTTP response (recordFailedAdagentsFetch
            // accepts undefined and writes NULL).
            await this.recordFailedAdagentsFetch(pubConfig.domain, {
              statusCode: validation.status_code,
              responseBytes: validation.response_bytes,
              resolvedUrl: validation.resolved_url,
            });
          }
        } catch (err) {
          if (err instanceof CrawlExecutionLockLostError) throw err;
          log.warn({ domain: pubConfig.domain, err: err instanceof Error ? err.message : err }, 'Publisher crawl failed');
        }
      }
    }

    // 2. Record publishers discovered from each sales agent's list_authorized_properties
    log.debug('Processing sales agent discovered publishers');
    for (const agent of agents) {
      if (agent.type !== "sales") continue;

      const auth = index.getAgentAuthorizations(agent.url);
      if (!auth || auth.publisher_domains.length === 0) continue;

      for (const domain of auth.publisher_domains) {
        try {
          // Check if domain has valid adagents.json
          const validation = await this.adAgentsManager.validateDomain(domain);
          assertExecutionLock();
          if (!validation.valid || !validation.raw_data?.authorized_agents) {
            await this.federatedIndex.recordPublisherFromAgent(domain, agent.url, false);
            continue;
          }
          // A prior successful cache admission is the only reason a processed
          // domain may accept another agent claim without repeating the write.
          if (processedDomains.has(domain)) {
            await this.federatedIndex.recordPublisherFromAgent(domain, agent.url, true);
            continue;
          }

          // If valid and not already processed, record agents and properties from adagents.json
          {
            const cachePersisted = await this.cacheAdagentsManifest(
              domain,
              validation.raw_data as AdagentsManifest,
              {
                statusCode: validation.status_code,
                responseBytes: validation.response_bytes,
                resolvedUrl: validation.resolved_url,
                discoveryMethod: validation.discovery_method,
                managerDomain: validation.manager_domain,
              },
            );
            if (!cachePersisted) continue;
            await this.federatedIndex.recordPublisherFromAgent(domain, agent.url, true);
            await this.federatedIndex.markPublisherHasValidAdagents(domain);
            processedDomains.add(domain);

            for (const authorizedAgent of validation.raw_data.authorized_agents) {
              assertExecutionLock();
              if (!authorizedAgent.url) continue;

              await this.federatedIndex.recordAgentFromAdagentsJson(
                authorizedAgent.url,
                domain,
                authorizedAgent.authorized_for,
                authorizedAgent.property_ids
              );

              // Record properties and link to this agent
              await this.recordPropertiesForAgent(
                this.propertiesForValidation(validation, domain, authorizedAgent),
                domain,
                authorizedAgent.url,
                authorizedAgent.authorized_for
              );

              // Skip fan-out when the source publisher delegates via
              // ads.txt MANAGERDOMAIN — see L482 for rationale.
              if (validation.discovery_method !== 'ads_txt_managerdomain') {
                await this.fanOutPublisherPropertiesAuthorizations(authorizedAgent, domain);
              }
            }
            await this.reconcileLegacyAdagentsAgents(domain, validation.raw_data as AdagentsManifest);
          }
        } catch (err) {
          if (err instanceof CrawlExecutionLockLostError) throw err;
          log.error({ domain, err }, 'Failed to process domain');
        }
      }
    }

    // 2b. Walk DB-discovered agents through the PropertyIndex. The type filter
    //     is intentionally absent — `index.getAgentAuthorizations` acts as the gate:
    //     confirmed sales agents and due sales_candidates included in the
    //     PropertyCrawler pass have publisher_domains; others are skipped.
    log.debug('Processing DB-discovered agents via PropertyIndex');
    try {
      const discoveredSalesAgents = await this.federatedIndex.listDiscoveredAgents();
      for (const da of discoveredSalesAgents) {
        const auth = index.getAgentAuthorizations(da.agent_url);
        if (!auth || auth.publisher_domains.length === 0) continue;

        for (const domain of auth.publisher_domains) {
          try {
            const validation = await this.adAgentsManager.validateDomain(domain);
            assertExecutionLock();
            if (!validation.valid || !validation.raw_data?.authorized_agents) {
              await this.federatedIndex.recordPublisherFromAgent(domain, da.agent_url, false);
              continue;
            }
            if (processedDomains.has(domain)) {
              await this.federatedIndex.recordPublisherFromAgent(domain, da.agent_url, true);
              continue;
            }

            {
              const cachePersisted = await this.cacheAdagentsManifest(domain, validation.raw_data as AdagentsManifest, {
                statusCode: validation.status_code,
                responseBytes: validation.response_bytes,
                resolvedUrl: validation.resolved_url,
                discoveryMethod: validation.discovery_method,
                managerDomain: validation.manager_domain,
              });
              if (!cachePersisted) continue;
              await this.federatedIndex.recordPublisherFromAgent(domain, da.agent_url, true);
              await this.federatedIndex.markPublisherHasValidAdagents(domain);
              processedDomains.add(domain);

              for (const authorizedAgent of validation.raw_data.authorized_agents) {
                assertExecutionLock();
                if (!authorizedAgent.url) continue;
                await this.federatedIndex.recordAgentFromAdagentsJson(
                  authorizedAgent.url, domain,
                  authorizedAgent.authorized_for, authorizedAgent.property_ids
                );
                await this.recordPropertiesForAgent(
                  this.propertiesForValidation(validation, domain, authorizedAgent), domain,
                  authorizedAgent.url, authorizedAgent.authorized_for
                );
                // Skip fan-out when the source publisher delegates via
                // ads.txt MANAGERDOMAIN — see step 1/2 guards for rationale.
                if (validation.discovery_method !== 'ads_txt_managerdomain') {
                  await this.fanOutPublisherPropertiesAuthorizations(authorizedAgent, domain);
                }
              }
              // Safe to reconcile here: the `processedDomains.has(domain)` guard above
              // ensures each domain is handled exactly once across steps 1, 2, and 2b.
              await this.reconcileLegacyAdagentsAgents(domain, validation.raw_data as AdagentsManifest);
            }
          } catch (err) {
            if (err instanceof CrawlExecutionLockLostError) throw err;
            log.error({ domain, agentUrl: da.agent_url, err }, 'Failed to process DB-discovered sales agent domain');
          }
        }
      }
    } catch (err) {
      if (err instanceof CrawlExecutionLockLostError) throw err;
      log.warn({ err }, 'Failed to process DB-discovered sales agents; skipping step 2b');
    }

    // 2c. Sweep discovered agents no publisher authorizes any more. Step 1's
    //     reconcile prunes the agents a crawl de-authorizes; this catches the
    //     ones no reconcile will revisit, so they stop being probed in step 3.
    try {
      assertExecutionLock();
      await this.federatedIndex.sweepOrphanedAdagentsAgents();
    } catch (err) {
      if (err instanceof CrawlExecutionLockLostError) throw err;
      log.warn({ err: err instanceof Error ? err.message : err }, 'Orphaned discovered-agent sweep failed; skipping step 2c');
    }

    // Log stats
    try {
      assertExecutionLock();
      const stats = await this.federatedIndex.getStats();
      log.info({
        agents: stats.discovered_agents,
        publishers: stats.discovered_publishers,
        properties: stats.discovered_properties,
        propertiesByType: stats.properties_by_type,
        authorizations: stats.authorizations,
        verified: stats.authorizations_by_source.adagents_json,
        claims: stats.authorizations_by_source.agent_claim,
      }, 'Federated index populated');
    } catch {
      // Stats are optional
    }

    // 3. Probe all agents to discover capabilities+health, write snapshots,
    //    and update type for any still-unknown agents.
    await this.refreshAgentSnapshots(agents);

    return processedDomains;
  }

  /**
   * Probe every known agent to refresh capability + health snapshots in the DB,
   * and fill in agent type for any that are still `unknown`. The registry
   * page reads these snapshot tables instead of calling agents live, so this
   * pass is the materialization step that keeps the public API fast.
   *
   * Type indicators (SALES_TOOLS / CREATIVE_TOOLS / SIGNALS_TOOLS) live in
   * CapabilityDiscovery; inferTypeFromProfile collapses them to one.
   */
  private async refreshAgentSnapshots(agents: Agent[]): Promise<void> {
    log.debug('Refreshing agent health + capability snapshots');

    // listAllProbeableAgents unions member-profile registrations with
    // adagents_json-sourced discovered_agents so manager-file-only agents
    // (e.g., interchange.io, named only in cafemedia.com's selector with
    // no seed-set registration of its own) still get periodic probes.
    // Excludes agent_claim (list_authorized_properties) discoveries
    // intentionally — those are unverified peer claims. (adcp#4849)
    const allAgents = await this.federatedIndex.listAllProbeableAgents();
    const knownTypes = new Map<string, string>();
    for (const a of allAgents) {
      if (a.type && a.type !== 'unknown') {
        knownTypes.set(a.url, a.type);
      }
    }

    // Build one probe entry per unique URL; prefer registered-agent metadata
    // (name/protocol) when we have it, else derive from URL.
    const pausedUrls = await this.getPausedAgentUrls();
    const seen = new Set<string>();
    const toProbe: Agent[] = [];
    for (const src of [...agents, ...allAgents.map(a => ({
      name: a.name || a.url,
      url: a.url,
      type: (a.type as Agent['type']) || 'unknown',
      protocol: (a.protocol as 'mcp' | 'a2a') || 'mcp',
      description: '',
      mcp_endpoint: a.url,
      contact: { name: '', email: '', website: '' },
      added_date: new Date().toISOString().split('T')[0],
      ...(a.health_check_url ? { health_check_url: a.health_check_url } : {}),
    } satisfies Agent))]) {
      if (seen.has(src.url) || pausedUrls.has(src.url)) continue;
      seen.add(src.url);
      toProbe.push(src);
    }

    if (toProbe.length === 0) {
      log.debug('No agents to probe');
      return;
    }

    const existingSnapshots = await this.snapshotDb.bulkGetCapabilities(toProbe.map(a => a.url));
    const now = new Date();
    const dueToProbe: Agent[] = [];
    let skippedBackoff = 0;
    let skippedTerminal = 0;

    for (const agent of toProbe) {
      const knownType = knownTypes.get(agent.url);
      if (knownType && knownType !== 'unknown') {
        dueToProbe.push(agent);
        continue;
      }

      const snapshot = existingSnapshots.get(agent.url);
      if (unknownClassificationProbeDue(snapshot, now)) {
        dueToProbe.push(agent);
      } else if (snapshot?.probe_terminal_state) {
        skippedTerminal++;
      } else {
        skippedBackoff++;
      }
    }

    if (dueToProbe.length === 0) {
      log.info(
        { skippedBackoff, skippedTerminal, probed: 0, candidates: toProbe.length },
        'No agents due for snapshot refresh',
      );
      return;
    }

    const CONCURRENCY = 5;
    const PROBE_TIMEOUT_MS = 10000;
    let typesUpdated = 0;
    let snapshotsWritten = 0;
    let failed = 0;
    let unknownFailuresRecorded = 0;

    for (let i = 0; i < dueToProbe.length; i += CONCURRENCY) {
      const batch = dueToProbe.slice(i, i + CONCURRENCY);
      const results = await Promise.allSettled(
        batch.map(async (agent) => {
          // Use saved owner credentials when the agent has any — keeps the
          // snapshot's `oauth_required` consistent with what the owner sees
          // after /connect, instead of clobbering it back to `true` on every
          // anonymous heartbeat. Falls back to anonymous for purely external
          // agents with no registered credentials.
          const auth = await this.resolveProbeAuth(agent.url);

          const profile = await Promise.race([
            this.capabilityDiscovery.discoverCapabilities(agent, auth),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('Probe timeout')), PROBE_TIMEOUT_MS)
            ),
          ]);

          const inferredType = this.capabilityDiscovery.inferTypeFromProfile(profile);
          const effectiveType = knownTypes.get(agent.url) || inferredType;
          const agentForHealth: Agent = { ...agent, type: effectiveType as Agent['type'], protocol: profile.protocol };
          const knownType = knownTypes.get(agent.url);
          const trackUnknownProbe = !knownType || knownType === 'unknown';

          const healthTimeout = new Error('Health timeout');
          const [health, stats] = await Promise.all([
            Promise.race([
              this.healthChecker.checkHealth(agentForHealth, auth),
              new Promise<never>((_, reject) =>
                setTimeout(() => reject(healthTimeout), PROBE_TIMEOUT_MS)
              ),
            ]).catch((err): import('./types.js').AgentHealth => ({
              online: false,
              checked_at: new Date().toISOString(),
              error: err instanceof Error ? err.message : 'health check failed',
              // Running out of the probe budget is a timeout, not evidence
              // that the agent is gone. A probe that ends in a definitive
              // failure after the budget is also reported this way.
              ...(err === healthTimeout && { error_kind: 'transient' as const }),
            })),
            Promise.race([
              this.healthChecker.getStats(agentForHealth, auth),
              new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error('Stats timeout')), PROBE_TIMEOUT_MS)
              ),
            ]).catch((): import('./types.js').AgentStats => ({})),
          ]);

          // A transient probe failure does not take a recently confirmed
          // agent offline: it keeps its last confirmed status for a bounded
          // grace window (adcp#9583). Manual refreshes report the live result.
          const settledHealth = health.error_kind === 'transient'
            ? settleTransientHealth(health, (await this.snapshotDb.bulkGetHealth([agent.url])).get(agent.url))
            : health;

          await Promise.all([
            this.snapshotDb.upsertCapabilities(
              profile,
              inferredType === 'unknown' ? null : inferredType,
              { trackUnknownProbe },
            ),
            this.snapshotDb.upsertHealth(agent.url, settledHealth, stats),
          ]);

          // Type-update policy:
          //   - No stored type or stored 'unknown' + probe gave a non-unknown type → promote.
          //   - Stored non-unknown disagrees with probe → log; do NOT auto-flip.
          //     Operator runs the backfill script to flip explicitly. Single
          //     probes can be wrong; auto-flipping would corrupt good rows on
          //     a transient bad probe. See #3538.
          const canPromote = inferredType !== 'unknown' && (!knownType || knownType === 'unknown');
          const isDisagreement =
            !!knownType && knownType !== 'unknown' && inferredType !== 'unknown' && knownType !== inferredType;

          if (isDisagreement) {
            log.warn(
              { url: agent.url, knownType, inferredType },
              'Agent type disagreement: stored vs probed. Run backfill to reconcile.'
            );
            // The disagreement event itself is what the audit log captures —
            // we deliberately do NOT auto-flip here (see #3538). Failure to
            // log is swallowed by the helper; no try/catch needed.
            await insertTypeReclassification({
              agentUrl: agent.url,
              oldType: knownType ?? null,
              newType: inferredType,
              source: 'crawler_promote',
              notes: { decision: 'logged_only_no_promote' },
            });
          }

          if (canPromote) {
            await this.federatedIndex.updateAgentMetadata(agent.url, {
              agent_type: inferredType,
              protocol: profile.protocol,
            });
            return 'type_updated';
          }
          return 'snapshot_only';
        })
      );

      for (let j = 0; j < results.length; j++) {
        const result = results[j];
        if (result.status === 'fulfilled') {
          snapshotsWritten++;
          if (result.value === 'type_updated') typesUpdated++;
        } else {
          failed++;
          const agent = batch[j];
          const knownType = agent ? knownTypes.get(agent.url) : undefined;
          if (agent && (!knownType || knownType === 'unknown')) {
            const error = result.reason instanceof Error ? result.reason.message : String(result.reason);
            await this.snapshotDb.recordUnknownProbeFailure(
              agent.url,
              (agent.protocol as 'mcp' | 'a2a') || 'mcp',
              error,
            );
            unknownFailuresRecorded++;
          }
        }
      }
    }

    log.info(
      {
        snapshotsWritten,
        typesUpdated,
        unreachable: failed,
        unknownFailuresRecorded,
        skippedBackoff,
        skippedTerminal,
        probed: dueToProbe.length,
        candidates: toProbe.length,
      },
      'Agent snapshots refreshed',
    );
  }

  /**
   * Get the federated index service (for API access)
   */
  getFederatedIndex(): FederatedIndexService {
    return this.federatedIndex;
  }

  private async findRegisteredAgentForOrg(orgId: string, agentUrl: string): Promise<FederatedAgent | undefined> {
    const profile = await this.memberDb.getProfileByOrgId(orgId);
    if (!profile) return undefined;
    const key = canonicalizeAgentUrl(agentUrl) ?? agentUrl;
    const agentConfig = (profile.agents || []).find((a) => (canonicalizeAgentUrl(a.url) ?? a.url) === key);
    if (!agentConfig) return undefined;
    return {
      url: key,
      name: agentConfig.name || profile.display_name,
      type: agentConfig.type,
      protocol: 'mcp',
      ...(agentConfig.health_check_url ? { health_check_url: agentConfig.health_check_url } : {}),
      member: {
        slug: profile.slug,
        display_name: profile.display_name,
      },
    };
  }

  /**
   * Probe one agent and refresh both snapshot tables (health + capabilities)
   * for it. Used by `POST /api/registry/agents/{encodedUrl}/refresh` so an
   * owner can pull a fresh online/tools/type readout without waiting for the
   * 60-min periodic crawl.
   *
   * Mirrors the per-agent block of `refreshAgentSnapshots`: same 10s probe
   * timeout, same type-promotion policy (only promote when stored is unknown
   * — disagreement is logged, not auto-flipped, see #3538).
   *
   * Returns the resulting snapshot fields the caller needs to render the
   * registry row. Throws on probe failure with a descriptive message — the
   * route handler maps that to a 502 so the user sees why the refresh
   * couldn't happen (timeout, DNS, OAuth wall, etc).
   */
  async refreshSingleAgent(agentUrl: string, options: {
    auth?: SdkAuth;
    ownerOrgId?: string;
    authorization?: ComplianceRefreshAuthorizationGuard;
  } = {}): Promise<{
    online: boolean;
    tools_count: number | null;
    response_time_ms: number | null;
    inferred_type: string;
    type_promoted: boolean;
    oauth_required: boolean;
    checked_at: string;
    error?: string;
  }> {
    const PROBE_TIMEOUT_MS = 10000;
    const { auth, ownerOrgId, authorization } = options;

    const pausedUrls = await this.getPausedAgentUrls();
    if (pausedUrls.has(agentUrl)) {
      throw new Error('Monitoring paused for this agent');
    }

    // `includeMembersOnly: true` — owners can refresh their own private /
    // members-only agents (the route-level ownership check already gated
    // who got here). `refreshAgentSnapshots` uses public-only because the
    // periodic crawl probes everything in the federated index regardless.
    const allAgents = await this.federatedIndex.listAllAgents(undefined, { includeMembersOnly: true });
    const known = ownerOrgId
      ? await this.findRegisteredAgentForOrg(ownerOrgId, agentUrl)
      : allAgents.find(a => a.url === agentUrl);
    const knownType = known?.type && known.type !== 'unknown' ? known.type : undefined;

    const agent: Agent = {
      name: known?.name || agentUrl,
      url: agentUrl,
      type: (known?.type as Agent['type']) || 'unknown',
      protocol: (known?.protocol as 'mcp' | 'a2a') || 'mcp',
      description: '',
      mcp_endpoint: agentUrl,
      contact: { name: '', email: '', website: '' },
      added_date: new Date().toISOString().split('T')[0],
      ...(known?.health_check_url ? { health_check_url: known.health_check_url } : {}),
    };

    // `forceRefresh: true` — this method backs the manual "Recheck Status"
    // action, which must always hit the live endpoint. Without it, an agent
    // with no saved owner auth would still read the shared 15-minute
    // capability/health cache and keep reporting a fixed-then-redeployed
    // issue as unresolved (#5777).
    await authorization?.checkpoint();
    const profile = await Promise.race([
      this.capabilityDiscovery.discoverCapabilities(agent, auth, true, authorization?.checkpoint),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Probe timeout')), PROBE_TIMEOUT_MS)
      ),
    ]);
    await authorization?.checkpoint();
    if (authorization && profile.agent_url !== agentUrl) {
      throw Object.assign(new Error('Capability profile did not match the refresh target'), { code: 'probe_failed' });
    }

    const inferredType = this.capabilityDiscovery.inferTypeFromProfile(profile);
    const effectiveType = knownType || inferredType;
    const agentForHealth: Agent = { ...agent, type: effectiveType as Agent['type'], protocol: profile.protocol };

    const healthTimeout = new Error('Health timeout');
    const [health, stats] = await Promise.all([
      Promise.race([
        this.healthChecker.checkHealth(agentForHealth, auth, true, authorization?.checkpoint),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(healthTimeout), PROBE_TIMEOUT_MS)
        ),
      ]).catch((err): import('./types.js').AgentHealth => {
        if (isComplianceRefreshAccessFailure(err)) throw err;
        return {
          online: false,
          checked_at: new Date().toISOString(),
          error: err instanceof Error ? err.message : 'health check failed',
          ...(err === healthTimeout && { error_kind: 'transient' as const }),
        };
      }),
      Promise.race([
        this.healthChecker.getStats(agentForHealth, auth, true, authorization?.checkpoint),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Stats timeout')), PROBE_TIMEOUT_MS)
        ),
      ]).catch((err): import('./types.js').AgentStats => {
        if (isComplianceRefreshAccessFailure(err)) throw err;
        return {};
      }),
    ]);
    await authorization?.checkpoint();

    // The caller sees the live result, but a transient failure is stored
    // the same way the periodic crawl stores it, so a refresh during a blip
    // cannot take a recently confirmed agent offline (adcp#9583).
    const storedHealth = health.error_kind === 'transient'
      ? settleTransientHealth(health, (await this.snapshotDb.bulkGetHealth([agentUrl])).get(agentUrl))
      : health;

    // Same type-promotion policy as refreshAgentSnapshots: promote when
    // stored is unknown; log disagreement without auto-flipping (see #3538).
    const canPromote = inferredType !== 'unknown' && !knownType;
    const isDisagreement =
      !!knownType && inferredType !== 'unknown' && knownType !== inferredType;

    const writeSnapshotsAndType = async (client?: PoolClient) => {
      await Promise.all([
        this.snapshotDb.upsertCapabilities(
          profile,
          inferredType === 'unknown' ? null : inferredType,
          { trackUnknownProbe: !knownType, ...(client ? { client } : {}) },
        ),
        this.snapshotDb.upsertHealth(agentUrl, storedHealth, stats, client),
      ]);
      if (isDisagreement) {
        log.warn(
          { url: agentUrl, knownType, inferredType },
          'Agent type disagreement: stored vs probed. Run backfill to reconcile.'
        );
        await insertTypeReclassification({
          agentUrl,
          oldType: knownType ?? null,
          newType: inferredType,
          source: 'crawler_promote',
          notes: { decision: 'logged_only_no_promote', triggered_by: 'manual_refresh' },
        }, client);
      }
      if (canPromote) {
        await this.federatedIndex.updateAgentMetadata(agentUrl, {
          agent_type: inferredType,
          protocol: profile.protocol,
        }, client);
      }
    };
    if (authorization) {
      // Keep authorization locks and every mutation on the same connection.
      // Losing this transaction cannot leave a detached writer committing.
      const client = await getClient();
      try {
        await client.query('BEGIN');
        await authorization.beforeWrite(client, agentUrl);
        await writeSnapshotsAndType(client);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    } else {
      await writeSnapshotsAndType();
    }

    return {
      online: health.online,
      tools_count: health.tools_count ?? null,
      response_time_ms: health.response_time_ms ?? null,
      inferred_type: inferredType,
      type_promoted: canPromote,
      oauth_required: profile.oauth_required ?? false,
      checked_at: health.checked_at,
      error: health.error,
    };
  }

  /**
   * Cache a validated adagents.json manifest into the publishers overlay and
   * project its properties into the property catalog. The writer runs as one
   * transaction with per-property savepoints, so a malformed property is
   * skipped without losing the rest of the manifest.
   *
   * Failure of the entire transaction is logged but does not abort the crawl:
   * the legacy discovered_properties / agent_property_authorizations writes
   * happen separately via recordPropertiesForAgent and remain authoritative
   * until catalog readers take over.
   */
  private async cacheAdagentsManifest(
    domain: string,
    manifest: AdagentsManifest,
    meta?: {
      statusCode?: number;
      responseBytes?: number;
      resolvedUrl?: string;
      discoveryMethod?: string;
      managerDomain?: string;
      eventActor?: string;
      eventSource?: string;
      crawlRequestId?: string;
      crawlRequestLeaseToken?: string;
    },
  ): Promise<UpsertAdagentsCacheResult | null> {
    try {
      // The database writer locks this publisher and atomically compares,
      // caches, and emits the revision event. The returned fields gate the
      // separately durable manager fan-out queue.
      const result = await this.publisherDb.upsertAdagentsCache({
        domain,
        manifest,
        statusCode: meta?.statusCode,
        responseBytes: meta?.responseBytes,
        resolvedUrl: meta?.resolvedUrl,
        discoveryMethod: meta?.discoveryMethod,
        managerDomain: meta?.managerDomain,
        eventsDb: this.eventsDb,
        collectionEventActor: meta?.discoveryMethod === 'ads_txt_managerdomain'
          ? 'pipeline:manager_revalidation'
          : 'pipeline:catalog_crawl',
        publisherEventActor: meta?.eventActor,
        publisherEventSource: meta?.eventSource,
        crawlRequestId: meta?.crawlRequestId,
        crawlRequestLeaseToken: meta?.crawlRequestLeaseToken,
      });

      // The writer atomically enqueues MANAGERDOMAIN dependants with the
      // cache revision and change event; this log is observability only.
      if (result.managerRevalidationsEnqueued > 0) {
        log.info(
          { managerDomain: domain, enqueued: result.managerRevalidationsEnqueued },
          'Manager adagents.json changed; enqueued delegating publishers for re-validation',
        );
      }
      return result;
    } catch (err) {
      if (err instanceof CrawlExecutionLockLostError) throw err;
      if (err instanceof PublisherCrawlLeaseLostError) throw err;
      // Security admission failures must stop every caller before any legacy
      // or federated projection outside the cache transaction can run.
      if (err instanceof SupplyPathAuthorityChangeUnconfirmedError) throw err;
      if (err instanceof AdagentsManifestProvenanceError) throw err;
      if (err instanceof AdagentsManifestRollbackError) throw err;
      log.warn({ domain, err: err instanceof Error ? err.message : err }, 'Publisher cache write failed');
      return null;
    }
  }

  /**
   * Record a failed fetch on the publishers row so the verifier UI can
   * show "Last attempted: <ts> · HTTP <code>" even when no manifest
   * was cached. Best-effort — a failure to record metadata must not
   * abort the rest of the crawl.
   */
  private async recordFailedAdagentsFetch(
    domain: string,
    meta: { statusCode?: number; responseBytes?: number; resolvedUrl?: string },
  ): Promise<void> {
    try {
      await this.publisherDb.recordFailedAdagentsFetch({ domain, ...meta });
    } catch (err) {
      log.warn({ domain, err: err instanceof Error ? err.message : err }, 'Publisher failed-fetch record failed');
    }
  }

  /**
   * Reconcile legacy adagents_json authorization rows for a publisher
   * after a successful crawl: agents that were in a prior manifest but
   * are no longer in the freshly-fetched one get hard-deleted from the
   * legacy table. The catalog-side reconcile happens inside
   * upsertAdagentsCache. agent_claim rows are untouched. Best-effort —
   * a reconcile failure must not abort the rest of the crawl.
   *
   * Returns how many legacy rows the reconcile removed, or null when that
   * is unknown (the reconcile or the count failed).
   */
  private async reconcileLegacyAdagentsAgents(domain: string, manifest: AdagentsManifest): Promise<number | null> {
    const entries = Array.isArray(manifest.authorized_agents) ? manifest.authorized_agents : [];
    // An entry that cannot be keyed drops out of the keep-set, so the
    // reconcile deletes whatever it used to authorize. Say so — the registry
    // key is stricter than the pre-#7830 one, so an entry that keyed fine
    // before can start disappearing silently.
    const canonical: string[] = [];
    for (const entry of entries) {
      if (!entry?.url || typeof entry.url !== 'string') continue;
      const key = canonicalizeAgentUrl(entry.url);
      if (key === null) {
        log.warn(
          { domain, agentUrl: entry.url },
          'Manifest agent_url failed canonicalization: its legacy authorization rows will be deleted',
        );
        continue;
      }
      canonical.push(key);
    }
    const removable = await this.countLegacyAuthorizationsToReconcile(domain, canonical);
    try {
      await this.federatedIndex.reconcileAdagentsAuthorizations(domain, canonical);
    } catch (err) {
      log.warn({ domain, err: err instanceof Error ? err.message : err }, 'Adagents legacy reconcile failed');
      return null;
    }
    return removable;
  }

  /**
   * Count the legacy adagents_json rows the reconcile is about to delete,
   * with the same registry-key comparison it uses. Callers hold the
   * publisher's crawl execution lock, so no other crawl of this publisher
   * writes between the count and the delete.
   */
  private async countLegacyAuthorizationsToReconcile(
    domain: string,
    currentAgentUrls: string[],
  ): Promise<number | null> {
    try {
      const keep = new Set(currentAgentUrls.map((url) => registryAgentUrlLookupKey(url)));
      const stored = await query<{ agent_url: string }>(
        `SELECT agent_url
           FROM agent_publisher_authorizations
          WHERE publisher_domain = $1
            AND source = 'adagents_json'`,
        [domain],
      );
      return new Set(stored.rows
        .map((row) => row.agent_url)
        .filter((agentUrl) => !keep.has(registryAgentUrlLookupKey(agentUrl)))).size;
    } catch (err) {
      log.debug({ domain, err: err instanceof Error ? err.message : err }, 'Legacy reconcile count unavailable');
      return null;
    }
  }

  private validationIssues(validation: AdAgentsValidationResult): {
    errors: AdAgentsValidationResult['errors'];
    warnings: AdAgentsValidationResult['warnings'];
  } {
    return {
      errors: validation.errors,
      warnings: validation.warnings,
    };
  }

  private isTransientPublisherAdagentsFailure(validation: AdAgentsValidationResult): boolean {
    // Network fetch failures come from classifySafeFetchError in
    // utils/url-security.ts. Keep every known transport bucket and
    // inconclusive 200 responses non-destructive: only completed
    // publisher-origin negatives may clear cached adagents-derived projections.
    const hasTransientError = validation.errors.some((error) =>
      error.field === 'timeout'
      || error.field === 'connection'
      || error.field === 'network'
      || error.field === 'unknown'
      || error.field === 'json'
      || error.field === 'authoritative_location'
      || /HTTP (401|403|408|429|451|5\d\d)\b/i.test(error.message)
      || /Redirect \(HTTP 3\d\d\)/i.test(error.message)
      || /timed out|timeout|Cannot connect|ECONN|ENOTFOUND|EAI_/i.test(error.message)
    );
    if (hasTransientError) return true;

    if (validation.status_code !== undefined) {
      return validation.status_code !== 200
        && validation.status_code !== 404
        && validation.status_code !== 410;
    }

    return false;
  }

  /**
   * Whether a transient (non-destructive) publisher-origin failure could
   * clear on a retry minutes later: no completed response (timeout, DNS,
   * connect, TLS or other transport failure), HTTP 408, 425, 429 or 5xx, an
   * ads.txt MANAGERDOMAIN lookup that could not finish or whose manager did
   * not validate, or a failure behind an authoritative_location pointer.
   *
   * A completed origin answer that is simply unusable is not retryable: a 200
   * whose body is not JSON (a soft-404 page, or a redirect to the home page),
   * a redirect the fetcher will not follow, or 401, 403, 451 or another 4xx.
   * Fetching it again a minute later gets the same answer. It stays
   * non-destructive all the same: callers use this only to decide whether to
   * retry, never to count a missing file or clear a cache.
   */
  private isRetryablePublisherOriginFailure(validation: AdAgentsValidationResult): boolean {
    const status = validation.status_code;
    if (status === undefined) return true;
    if (status === 408 || status === 425 || status === 429 || status >= 500) return true;
    if (validation.managerdomain_lookup === 'unavailable' || validation.managerdomain_lookup === 'declared') {
      return true;
    }
    return validation.errors.some((error) =>
      error.field === 'timeout'
      || error.field === 'connection'
      || error.field === 'network'
      || error.field === 'unknown'
      || error.field === 'authoritative_location'
      || /HTTP (408|425|429|5\d\d)\b/i.test(error.message)
      || /timed out|timeout|Cannot connect|ECONN|ENOTFOUND|EAI_/i.test(error.message)
    );
  }

  /**
   * Whether a failed validation says the publisher's own
   * /.well-known/adagents.json is gone: that fetch completed with HTTP 404
   * or 410.
   *
   * `status_code` is the publisher's own response whenever
   * `discovery_method` is still `direct` on a failed result: a MANAGERDOMAIN
   * fallback that validated reports `ads_txt_managerdomain` (and the
   * manager's status), one that failed returns the publisher's own response,
   * and a broken `authoritative_location` keeps the stub's 200. So a 404 on
   * a manager's or an authoritative file never reaches this as a 404.
   */
  private isPublisherAdagentsMissing(validation: AdAgentsValidationResult): boolean {
    if (validation.valid) return false;
    if (validation.discovery_method !== 'direct') return false;
    if (validation.status_code !== 404 && validation.status_code !== 410) return false;
    return !this.isTransientPublisherAdagentsFailure(validation);
  }

  /**
   * Count a re-validation sweep check that found the publisher's
   * adagents.json missing, and at the threshold clear the cached manifest
   * and its authorizations (the admin revalidate path's clear), then prune
   * the agents no publisher authorizes any more and refresh their inventory
   * profiles. The count, the clear and its attribution on the request commit
   * together; the prune and the profile refresh after it are best-effort
   * (the hourly orphan sweep catches a missed prune).
   *
   * A manifest cached through ads.txt MANAGERDOMAIN counts only when the
   * publisher's own file answered 410, or its ads.txt was read and names no
   * manager any more (`managerdomain_lookup: 'none'`). A delegating
   * publisher's own origin answers 404 by design, and when ads.txt still
   * names a manager whose file is missing, that is the manager's file
   * missing, not the publisher's.
   */
  private async recordMissingPublisherAdagents(
    domain: string,
    validation: AdAgentsValidationResult,
    context: SingleDomainCrawlContext,
    request: { id: string; leaseToken: string },
    assertLease: () => void,
    lifecycleContext: Record<string, unknown>,
  ): Promise<void> {
    const result = await this.publisherDb.recordAdagentsMissingCheck({
      domain,
      statusCode: validation.status_code,
      responseBytes: validation.response_bytes,
      resolvedUrl: validation.resolved_url,
      error: validation.errors[0]?.message,
      issues: this.validationIssues(validation),
      crawlRequestId: request.id,
      crawlRequestLeaseToken: request.leaseToken,
      clearThreshold: PUBLISHER_ADAGENTS_MISSING_CLEAR_THRESHOLD,
      delegationWithdrawn: validation.status_code === 410 || validation.managerdomain_lookup === 'none',
    });
    context.missingManifestCheck = result;
    const missingContext = {
      ...lifecycleContext,
      http_status: validation.status_code,
      missing_check_outcome: result.outcome,
      consecutive_missing_checks: result.strike ?? result.consecutiveMissing,
    };
    if (result.outcome !== 'cleared') {
      log.info(missingContext, 'Re-validation sweep found adagents.json missing');
      return;
    }
    log.warn(
      {
        ...missingContext,
        cleared_catalog_authorizations_retired: result.catalogAuthorizationsRetired,
        cleared_legacy_authorizations_removed: result.legacyAuthorizationsRemoved,
      },
      'Cleared cached adagents.json after consecutive missing re-validation checks',
    );
    if (result.legacyAgentUrlsRemoved.length === 0) return;
    try {
      await this.federatedIndex.pruneAgentsAfterAuthorizationRemoval(domain, result.legacyAgentUrlsRemoved);
    } catch (err) {
      log.warn(
        { ...lifecycleContext, err: err instanceof Error ? err.message : err },
        'Orphaned agent prune after the missing-manifest clear failed; the hourly orphan sweep retries it',
      );
    }
    try {
      assertLease();
      await this.buildInventoryProfiles({
        agentUrls: [...new Set(result.legacyAgentUrlsRemoved.map((url) => canonicalizeAgentUrl(url) ?? url))],
        deleteStale: false,
      });
    } catch (err) {
      if (isCrawlOwnershipLoss(err)) throw err;
      log.warn(
        { ...lifecycleContext, err: err instanceof Error ? err.message : err },
        'Inventory profile refresh after the missing-manifest clear failed',
      );
    }
  }

  private summarizePublisherAdagentsRevalidation(
    domain: string,
    validation: AdAgentsValidationResult,
    checkedAt: Date,
  ): PublisherAdagentsRevalidationResult {
    const manifest = validation.raw_data as AdagentsManifest | undefined;
    const valid = validation.valid && Array.isArray(manifest?.authorized_agents);
    const error = validation.errors[0]?.message;
    const hasIssues = !valid || validation.warnings.length > 0;
    return {
      domain,
      adagents_valid: valid,
      checked_at: checkedAt.toISOString(),
      ...(valid ? {} : { error: error ?? 'Invalid adagents.json' }),
      ...(hasIssues ? { issues: this.validationIssues(validation) } : {}),
      properties_count: Array.isArray(manifest?.properties) ? manifest.properties.length : 0,
      authorized_agents_count: Array.isArray(manifest?.authorized_agents) ? manifest.authorized_agents.length : 0,
      ...(validation.status_code !== undefined ? { status_code: validation.status_code } : {}),
      ...(validation.response_bytes !== undefined ? { response_bytes: validation.response_bytes } : {}),
      ...(validation.resolved_url ? { resolved_url: validation.resolved_url } : {}),
      discovery_method: validation.discovery_method,
      ...(validation.manager_domain ? { manager_domain: validation.manager_domain } : {}),
    };
  }

  private async persistPublisherAdagentsValidation(
    domain: string,
    validation: AdAgentsValidationResult,
    actor: string,
  ): Promise<{ valid: boolean; affectedAgentUrls: Set<string> }> {
    const affectedAgentUrls = new Set<string>();
    const existingAuthorizations = await this.federatedIndex.getAuthorizationsForDomain(domain);
    for (const auth of existingAuthorizations) {
      if (auth.source !== 'adagents_json') continue;
      affectedAgentUrls.add(canonicalizeAgentUrl(auth.agent_url) ?? auth.agent_url);
    }

    if (!validation.valid || !Array.isArray(validation.raw_data?.authorized_agents)) {
      if (this.isTransientPublisherAdagentsFailure(validation)) {
        await this.publisherDb.recordFailedAdagentsFetch({
          domain,
          statusCode: validation.status_code,
          responseBytes: validation.response_bytes,
          resolvedUrl: validation.resolved_url,
        });
        return { valid: false, affectedAgentUrls: new Set() };
      }

      // Authoritative-negative revalidation is intentionally destructive:
      // it changes the registry's cached publisher-origin verdict, then
      // reconciles legacy indexes to match. The writes are ordered so stale
      // public auth/property projections are removed only after the failed
      // verdict is durably recorded.
      await this.publisherDb.recordAdagentsValidationFailure({
        domain,
        statusCode: validation.status_code,
        responseBytes: validation.response_bytes,
        resolvedUrl: validation.resolved_url,
        error: validation.errors[0]?.message,
        issues: this.validationIssues(validation),
      });
      return { valid: false, affectedAgentUrls };
    }

    const manifest = validation.raw_data as AdagentsManifest;
    const cachePersisted = await this.cacheAdagentsManifest(
      domain,
      manifest,
      {
        statusCode: validation.status_code,
        responseBytes: validation.response_bytes,
        resolvedUrl: validation.resolved_url,
        discoveryMethod: validation.discovery_method,
        managerDomain: validation.manager_domain,
        eventActor: actor,
        eventSource: 'publisher_revalidation',
      },
    );
    if (!cachePersisted) {
      throw new Error(`Publisher cache write failed for ${domain}`);
    }
    await this.federatedIndex.markPublisherHasValidAdagents(domain);

    for (const authorizedAgent of manifest.authorized_agents ?? []) {
      if (!authorizedAgent.url) continue;
      affectedAgentUrls.add(canonicalizeAgentUrl(authorizedAgent.url) ?? authorizedAgent.url);

      await this.federatedIndex.recordAgentFromAdagentsJson(
        authorizedAgent.url,
        domain,
        authorizedAgent.authorized_for,
        authorizedAgent.property_ids,
      );

      await this.recordPropertiesForAgent(
        this.propertiesForValidation(validation, domain, authorizedAgent),
        domain,
        authorizedAgent.url,
        authorizedAgent.authorized_for,
      );

      if (validation.discovery_method !== 'ads_txt_managerdomain') {
        await this.fanOutPublisherPropertiesAuthorizations(authorizedAgent, domain);
      }
    }
    await this.reconcileLegacyAdagentsAgents(domain, manifest);

    return { valid: true, affectedAgentUrls };
  }

  async revalidatePublisherAdagents(
    domain: string,
    options: { force?: boolean } = {},
  ): Promise<PublisherAdagentsRevalidationResult> {
    const normalizedDomain = canonicalizePublisherDomain(domain);
    const executionLock = this.coordinateCrawlsAcrossInstances
      ? await this.tryAcquireCrawlExecutionLock(normalizedDomain)
      : null;
    if (this.coordinateCrawlsAcrossInstances && !executionLock) {
      throw Object.assign(new Error('Another crawl owns this publisher'), {
        code: 'crawl_deferred',
      });
    }
    const assertExecutionLock = (): void => {
      if (executionLock && !executionLock.isValid()) {
        throw Object.assign(new Error('Publisher crawl execution lock was lost'), {
          code: 'crawl_execution_lock_lost',
        });
      }
    };
    try {
    if (options.force) {
      log.info({ domain: normalizedDomain }, 'Force revalidation requested; live origin validation is always performed');
    }
    const checkedAt = new Date();
    const validation = await this.adAgentsManager.validateDomain(normalizedDomain);
    assertExecutionLock();
    const persisted = await this.persistPublisherAdagentsValidation(
      normalizedDomain,
      validation,
      'api:adagents-revalidate',
    );

    try {
      await this.scanBrandForDomain(normalizedDomain, assertExecutionLock);
    } catch (err) {
      if (isCrawlOwnershipLoss(err)) throw err;
      log.warn({ domain: normalizedDomain, err: err instanceof Error ? err.message : err }, 'Brand scan during adagents revalidation failed');
    }

    if (persisted.affectedAgentUrls.size > 0) {
      assertExecutionLock();
      await this.buildInventoryProfiles({
        agentUrls: [...persisted.affectedAgentUrls],
        deleteStale: false,
      });
    }

    return this.summarizePublisherAdagentsRevalidation(normalizedDomain, validation, checkedAt);
    } finally {
      await executionLock?.release();
    }
  }

  /**
   * Resolve an authorized_agents[] selector to the concrete manifest
   * properties that should be written into the legacy property auth graph.
   */
  private propertiesForValidation(
    validation: AdAgentsValidationResult,
    publisherDomain: string,
    authorizedAgent: AdagentsAuthorizedAgent,
  ): ManifestProperty[] {
    const manifest = validation.raw_data as AdagentsManifest | undefined;
    const properties = Array.isArray(manifest?.properties) ? manifest.properties as ManifestProperty[] : [];
    const restrictToSourcePublisher = validation.discovery_method === 'ads_txt_managerdomain';
    return this.selectPropertiesForAuthorizedAgent(properties, publisherDomain, authorizedAgent, restrictToSourcePublisher);
  }

  private selectPropertiesForAuthorizedAgent(
    properties: ManifestProperty[],
    publisherDomain: string,
    authorizedAgent: AdagentsAuthorizedAgent,
    restrictToSourcePublisher: boolean,
  ): ManifestProperty[] {
    const sourcePublisher = canonicalizePublisherDomain(publisherDomain);
    const sourceProperties = (candidates: ManifestProperty[]) => restrictToSourcePublisher
      ? candidates.filter((property) => this.propertyPublisherDomain(property, sourcePublisher) === sourcePublisher)
      : candidates;
    const byId = (ids: string[] | undefined, candidates = properties) => {
      const idSet = new Set((ids || []).filter((id): id is string => typeof id === 'string' && id.length > 0));
      if (idSet.size === 0) return [];
      return sourceProperties(candidates).filter((property) => typeof property.property_id === 'string' && idSet.has(property.property_id));
    };
    const byTag = (tags: string[] | undefined, candidates = properties) => {
      const tagSet = new Set((tags || []).filter((tag): tag is string => typeof tag === 'string' && tag.length > 0));
      if (tagSet.size === 0) return [];
      return sourceProperties(candidates).filter((property) => (property.tags || []).some((tag) => tagSet.has(tag)));
    };

    switch (authorizedAgent.authorization_type) {
      case 'property_ids':
        return byId(authorizedAgent.property_ids);
      case 'property_tags':
        return byTag(authorizedAgent.property_tags);
      case 'inline_properties':
        return sourceProperties(Array.isArray(authorizedAgent.properties) ? authorizedAgent.properties as ManifestProperty[] : []);
      case 'publisher_properties':
        return this.selectPublisherProperties(properties, sourcePublisher, authorizedAgent, restrictToSourcePublisher);
      case 'signal_ids':
      case 'signal_tags':
        return [];
      default:
        return sourceProperties(properties);
    }
  }

  private selectPublisherProperties(
    properties: ManifestProperty[],
    sourcePublisher: string,
    authorizedAgent: AdagentsAuthorizedAgent,
    restrictToSourcePublisher: boolean,
  ): ManifestProperty[] {
    const selected = new Map<string, ManifestProperty>();
    const selectors = Array.isArray(authorizedAgent.publisher_properties) ? authorizedAgent.publisher_properties : [];
    for (const selector of selectors) {
      if (!selector || typeof selector !== 'object') continue;
      const hasSingular = typeof selector.publisher_domain === 'string' && selector.publisher_domain.length > 0;
      const hasPlural = Array.isArray(selector.publisher_domains) && selector.publisher_domains.length > 0;
      if (hasSingular === hasPlural) continue;

      const selectorDomains = new Set<string>();
      if (hasSingular) {
        selectorDomains.add(canonicalizePublisherDomain(selector.publisher_domain!));
      } else {
        for (const domain of selector.publisher_domains || []) {
          if (typeof domain === 'string' && domain.length > 0) {
            selectorDomains.add(canonicalizePublisherDomain(domain));
          }
        }
      }
      if (restrictToSourcePublisher && !selectorDomains.has(sourcePublisher)) continue;
      if (hasPlural && selector.selection_type === 'by_id') continue;

      const domainProperties = properties.filter((property) => {
        const propertyPublisher = this.propertyPublisherDomain(property, sourcePublisher);
        return restrictToSourcePublisher
          ? propertyPublisher === sourcePublisher
          : selectorDomains.has(propertyPublisher);
      });

      let matches: ManifestProperty[] = [];
      if (selector.selection_type === 'all') {
        matches = domainProperties;
      } else if (selector.selection_type === 'by_id') {
        const ids = new Set((selector.property_ids || []).filter((id): id is string => typeof id === 'string' && id.length > 0));
        matches = domainProperties.filter((property) => typeof property.property_id === 'string' && ids.has(property.property_id));
      } else if (selector.selection_type === 'by_tag') {
        const tags = new Set((selector.property_tags || []).filter((tag): tag is string => typeof tag === 'string' && tag.length > 0));
        matches = domainProperties.filter((property) => (property.tags || []).some((tag) => tags.has(tag)));
      }

      for (const property of matches) {
        const key = `${this.propertyPublisherDomain(property, sourcePublisher)}:${property.property_id || property.name}:${property.property_type}`;
        selected.set(key, property);
      }
    }
    return [...selected.values()];
  }

  private propertyPublisherDomain(property: { publisher_domain?: string }, fallbackPublisher: string): string {
    return typeof property.publisher_domain === 'string' && property.publisher_domain.trim().length > 0
      ? canonicalizePublisherDomain(property.publisher_domain)
      : fallbackPublisher;
  }

  /**
   * Fan publisher_properties[].publisher_domains[] out into per-child
   * rows so the AAO directory inverse-lookup endpoint
   * (GET /v1/agents/{agent_url}/publishers, adcp#4823) returns one row
   * per represented publisher, not one row per manager file.
   *
   * For a manager file like cafemedia's 6,800-publisher network, the
   * `authorized_agents[*].publisher_properties[*]` selector lists every
   * represented publisher. Without this fan-out the manager-only row in
   * `agent_publisher_authorizations` is the only edge the directory sees,
   * and `properties_total / properties_authorized` come out as 0 because
   * the cafemedia properties carry child `publisher_domain` values.
   *
   * Writes:
   *   - one `agent_publisher_authorizations` row per child publisher
   *     (source='adagents_json' — the manager file IS the authoritative
   *     declaration per adcp#4825 inline resolution rule)
   *   - one `publishers` row per child with discovery_method=
   *     'adagents_authoritative' and manager_domain=<host>. NO blob
   *     cached — the child's own origin was never fetched.
   *
   * Idempotent. The `by_id` selector form is intentionally excluded
   * (property IDs are publisher-scoped, so the compact `publisher_domains[]`
   * form is invalid for it per the publisher-property-selector schema).
   */
  private async fanOutPublisherPropertiesAuthorizations(
    authorizedAgent: AdagentsAuthorizedAgent,
    managerDomain: string,
  ): Promise<void> {
    if (authorizedAgent.authorization_type !== 'publisher_properties') return;
    if (!Array.isArray(authorizedAgent.publisher_properties)) return;
    const agentUrl = authorizedAgent.url;
    if (!agentUrl) return;

    // The selector rule (singular/plural XOR, no by_id with the compact form,
    // the manager itself excluded) lives in publisherPropertiesFanoutChildDomains,
    // shared with the missing-file cache clear so both agree on what this
    // fan-out authorizes.
    const managerCanonical = canonicalizePublisherDomain(managerDomain);
    const childDomains = publisherPropertiesFanoutChildDomains(authorizedAgent, managerDomain);
    for (const childCanonical of childDomains) {
      try {
        await this.publisherDb.recordChildPublisherFromManager({
          childDomain: childCanonical,
          managerDomain: managerCanonical,
        });
        await this.federatedIndex.recordAgentFromAdagentsJson(
          agentUrl,
          childCanonical,
          authorizedAgent.authorized_for,
          undefined, // property_ids: managed-network children authorize via tags, not IDs
        );
        // Catalog projection (#4841) — partner sync endpoints read
        // catalog_agent_authorizations, not the legacy edge table.
        // Without this row they miss the manager-asserted child.
        await this.publisherDb.recordCatalogFanoutAuthorization({
          agentUrl,
          childDomain: childCanonical,
          authorizedFor: authorizedAgent.authorized_for,
        });
      } catch (err) {
        // Per-child failures must not abort the rest of the fan-out —
        // partial progress beats silent total failure on a 6,800-domain
        // network. Logged so a poisoned row doesn't get lost.
        log.warn(
          { managerDomain, childDomain: childCanonical, agentUrl, err: err instanceof Error ? err.message : err },
          'publisher_properties fan-out: per-child write failed',
        );
      }
    }

    // Register the declaring agent as a sales_candidate so the next periodic
    // crawl probes it via list_authorized_properties. Only takes effect when
    // the agent has no confirmed type yet — upsertSalesCandidate will not
    // downgrade a row already classified as 'sales', 'creative', etc.
    if (childDomains.size > 0) {
      try {
        await this.federatedIndex.upsertSalesCandidate(agentUrl, managerCanonical);
      } catch (err) {
        log.warn(
          { agentUrl, managerDomain: managerCanonical, err: err instanceof Error ? err.message : err },
          'publisher_properties fan-out: sales_candidate registration failed',
        );
      }
    }
  }

  private async recordPropertiesForAgent(
    properties: Array<{
      property_id?: string;
      property_type: string;
      name: string;
      identifiers: Array<{ type: string; value: string }>;
      tags?: string[];
      publisher_domain?: string;
    }>,
    publisherDomain: string,
    agentUrl: string,
    authorizedFor?: string,
    limitToPropertyIds?: string[]
  ): Promise<void> {
    for (const rawProp of properties) {
      const prop = sanitizeAdagentsProperty(rawProp, { publisherDomain, agentUrl });
      if (!prop) continue;

      // If agent has specific property_ids, only record those
      if (limitToPropertyIds && limitToPropertyIds.length > 0) {
        if (!prop.property_id || !limitToPropertyIds.includes(prop.property_id)) {
          continue;
        }
      }

      await this.federatedIndex.recordProperty(
        {
          property_id: prop.property_id,
          publisher_domain: prop.publisher_domain || publisherDomain,
          property_type: prop.property_type,
          name: prop.name,
          identifiers: prop.identifiers,
          tags: prop.tags,
        },
        agentUrl,
        authorizedFor
      );
    }
  }

  // ── State Snapshot & Diffing ─────────────────────────────────────

  private async snapshotAgentState(): Promise<Map<string, { domains: Set<string> }>> {
    // Single query for all agent→domain pairs instead of O(N) per-agent queries
    const agentDomains = await this.federatedIndex.getAllAgentDomainPairs();
    const snapshot = new Map<string, { domains: Set<string> }>();
    for (const [agentUrl, domains] of agentDomains) {
      snapshot.set(agentUrl, { domains });
    }
    return snapshot;
  }

  private async produceEventsFromDiff(
    preCrawlAgents: Map<string, { domains: Set<string> }>,
    profiles: Map<string, ProfileUpsertInput>,
    previousProfilesByUrl: Map<string, AgentInventoryProfile> = new Map()
  ): Promise<void> {
    if (!this.eventsDb) return;

    const events: WriteEventInput[] = [];
    const postCrawlAgents = await this.snapshotAgentState();

    // Detect new agents — include full profile in the event so RegistrySync
    // clients get a complete agent without waiting for next bootstrap
    for (const [url] of postCrawlAgents) {
      if (!preCrawlAgents.has(url)) {
        const profile = profiles.get(url);
        events.push({
          event_type: 'agent.discovered',
          entity_type: 'agent',
          entity_id: url,
          payload: {
            agent_url: url,
            ...(profile ? {
              channels: profile.channels,
              property_types: profile.property_types,
              markets: profile.markets,
              categories: profile.categories,
              tags: profile.tags,
              delivery_types: profile.delivery_types,
              format_kinds: profile.format_kinds,
              property_count: profile.property_count,
              publisher_count: profile.publisher_count,
              has_tmp: profile.has_tmp,
            } : {}),
          },
          actor: 'pipeline:crawler',
        });
      }
    }

    // Detect removed agents (global aggregation: gone from ALL publishers)
    for (const [url] of preCrawlAgents) {
      if (!postCrawlAgents.has(url)) {
        events.push({
          event_type: 'agent.removed',
          entity_type: 'agent',
          entity_id: url,
          payload: { agent_url: url },
          actor: 'pipeline:crawler',
        });
      }
    }

    // Detect authorization changes per agent
    for (const [url, postState] of postCrawlAgents) {
      const preState = preCrawlAgents.get(url);
      const preDomains = preState?.domains ?? new Set<string>();

      // New authorizations
      for (const domain of postState.domains) {
        if (!preDomains.has(domain)) {
          events.push({
            event_type: 'authorization.granted',
            entity_type: 'authorization',
            entity_id: `${url}:${domain}`,
            payload: { agent_url: url, publisher_domain: domain },
            actor: 'pipeline:crawler',
          });
        }
      }

      // Revoked authorizations
      for (const domain of preDomains) {
        if (!postState.domains.has(domain)) {
          events.push({
            event_type: 'authorization.revoked',
            entity_type: 'authorization',
            entity_id: `${url}:${domain}`,
            payload: { agent_url: url, publisher_domain: domain },
            actor: 'pipeline:crawler',
          });
        }
      }
    }

    // Detect profile changes for already-known agents that are still present.
    // Newly discovered agents are covered by agent.discovered above (their
    // full profile ships there instead); removed agents have no new profile
    // to diff against.
    for (const [url] of postCrawlAgents) {
      if (!preCrawlAgents.has(url)) continue;
      const profile = profiles.get(url);
      if (!profile) continue;
      const changedFields = agentProfileChangedFields(previousProfilesByUrl.get(url), profile);
      if (changedFields.length === 0) continue;
      events.push({
        event_type: 'agent.profile_updated',
        entity_type: 'agent',
        entity_id: url,
        payload: {
          agent_url: url,
          channels: profile.channels,
          property_types: profile.property_types,
          markets: profile.markets,
          categories: profile.categories,
          tags: profile.tags,
          delivery_types: profile.delivery_types,
          format_kinds: profile.format_kinds,
          property_count: profile.property_count,
          publisher_count: profile.publisher_count,
          has_tmp: profile.has_tmp,
          category_taxonomy: profile.category_taxonomy ?? null,
          changed_fields: changedFields,
        },
        actor: 'pipeline:crawler',
      });
    }

    if (events.length > 0) {
      await this.eventsDb.writeEvents(events);
      log.info({ eventCount: events.length }, 'Catalog events produced from crawl diff');
    }
  }

  // ── Inventory Profile Building ───────────────────────────────────

  private async buildInventoryProfiles(
    options: { agentUrls?: string[]; deleteStale?: boolean } = {},
  ): Promise<Map<string, ProfileUpsertInput>> {
    const profileMap = new Map<string, ProfileUpsertInput>();
    if (!this.profilesDb) return profileMap;

    const agents = await this.federatedIndex.listAllAgents();
    const agentUrlFilter = options.agentUrls ? new Set(options.agentUrls) : null;
    const profiles: ProfileUpsertInput[] = [];
    const emptyAgentUrls: string[] = [];
    const preservedAgentUrls: string[] = [];

    for (const agent of agents) {
      if (agentUrlFilter && !agentUrlFilter.has(agent.url)) continue;

      const domains = await this.federatedIndex.getDomainsForAgent(agent.url);
      if (domains.length === 0) {
        if (agentUrlFilter) emptyAgentUrls.push(agent.url);
        continue;
      }
      if (domains.length > INVENTORY_PROFILE_PUBLISHER_FANOUT_CAP) {
        preservedAgentUrls.push(agent.url);
        log.warn(
          {
            agent_url: agent.url,
            publisher_count: domains.length,
            publisher_fanout_cap: INVENTORY_PROFILE_PUBLISHER_FANOUT_CAP,
          },
          'Inventory profile refresh skipped for high-fanout agent',
        );
        continue;
      }

      const markets = new Set<string>();
      const propertyTypes = new Set<string>();
      const tags = new Set<string>();
      const deliveryTypes = new Set<string>();
      const publisherDomains = new Set<string>(domains);
      let propertyCount = 0;

      // Get properties for this agent
      const properties = await this.federatedIndex.getPropertiesForAgent(agent.url);
      for (const prop of properties) {
        propertyCount++;
        if (prop.property_type) propertyTypes.add(prop.property_type);
        if (prop.tags) prop.tags.forEach(t => tags.add(t));
      }

      // Derive channels from property types
      const channels = new Set<string>();
      if (propertyTypes.has('website')) channels.add('display');
      if (propertyTypes.has('ctv_app')) channels.add('ctv');
      if (propertyTypes.has('mobile_app')) channels.add('mobile');
      if (propertyTypes.has('audio_stream') || propertyTypes.has('podcast')) channels.add('audio');
      if (propertyTypes.has('dooh_screen')) channels.add('dooh');

      const profile: ProfileUpsertInput = {
        agent_url: agent.url,
        channels: [...channels],
        property_types: [...propertyTypes],
        markets: [...markets],
        categories: [],  // Populated when collections have genre_taxonomy
        tags: [...tags],
        delivery_types: [...deliveryTypes],
        property_count: propertyCount,
        publisher_count: publisherDomains.size,
        has_tmp: false,  // Updated when TMP registration data is available
      };
      profiles.push(profile);
      profileMap.set(agent.url, profile);
    }

    if (profiles.length > 0) {
      const persistedProfiles = await this.profilesDb.upsertProfiles(profiles);
      for (const persisted of persistedProfiles) {
        const profile = profileMap.get(persisted.agent_url);
        if (profile) {
          profileMap.set(persisted.agent_url, {
            ...profile,
            format_kinds: persisted.format_kinds ?? [],
          });
        }
      }
      if (options.deleteStale !== false && !agentUrlFilter) {
        // A high-fanout profile was deliberately not recomputed, so preserve
        // its last-known-good projection during full-crawl stale cleanup.
        const currentUrls = [
          ...profiles.map(p => p.agent_url),
          ...preservedAgentUrls,
        ];
        const staleDeleted = await this.profilesDb.deleteStaleProfiles(currentUrls);
        if (staleDeleted > 0) {
          log.info({ deleted: staleDeleted }, 'Stale inventory profiles cleaned up');
        }
      }
      log.info({ profileCount: profiles.length }, 'Inventory profiles updated');
    }
    if (agentUrlFilter && emptyAgentUrls.length > 0) {
      const deleted = await this.profilesDb.deleteProfiles(emptyAgentUrls);
      if (deleted > 0) {
        log.info({ deleted }, 'Empty inventory profiles cleaned up');
      }
    }

    return profileMap;
  }

  // ── Single Domain Crawl ──────────────────────────────────────────

  /**
   * Atomically admit a fire-and-forget single-domain crawl.
   *
   * Returning null lets HTTP callers reject the request before emitting a
   * misleading 202 while a full crawl owns the crawler. There is no await
   * between this check and crawlSingleDomain's own admission check.
   */
  tryStartSingleDomainCrawl(
    domain: string,
    context: SingleDomainCrawlContext = {},
  ): Promise<SingleDomainCrawlOutcome> | null {
    if (this.crawling) return null;
    return this.crawlSingleDomain(domain, context);
  }

  async crawlSingleDomain(
    domain: string,
    context: SingleDomainCrawlContext = {},
  ): Promise<SingleDomainCrawlOutcome> {
    const startedAt = Date.now();
    let stage = 'admission';
    const lifecycleContext = {
      domain,
      crawl_request_id: context.requestId,
      crawl_source: context.source,
    };
    if (this.crawling) {
      log.warn(
        {
          ...lifecycleContext,
          crawl_status: 'skipped',
          crawl_stage: stage,
          reason: 'full_crawl_in_progress',
          duration_ms: Date.now() - startedAt,
        },
        'Single domain crawl skipped',
      );
      throw Object.assign(new Error('Full crawl in progress; single-domain crawl deferred'), {
        code: 'crawl_deferred',
      });
    }

    const executionLock = this.coordinateCrawlsAcrossInstances
      ? await this.tryAcquireCrawlExecutionLock(domain)
      : null;
    if (this.coordinateCrawlsAcrossInstances && !executionLock) {
      throw Object.assign(new Error('Another crawl owns this publisher'), {
        code: 'crawl_deferred',
      });
    }

    const assertLease = (): void => {
      if (executionLock && !executionLock.isValid()) {
        throw Object.assign(new Error('Publisher crawl execution lock was lost'), {
          code: 'crawl_execution_lock_lost',
        });
      }
      if (context.isLeaseValid && !context.isLeaseValid()) {
        throw Object.assign(new PublisherCrawlLeaseLostError(), { code: 'crawl_lease_lost' });
      }
    };

    log.info(
      { ...lifecycleContext, crawl_status: 'running', crawl_stage: stage },
      'Single domain crawl started',
    );

    try {
      return await withDatabaseDeadline(Date.now() + SINGLE_DOMAIN_CRAWL_DB_DEADLINE_MS, async () => {
      stage = 'origin_validation';
      const validation = await this.adAgentsManager.validateDomain(domain);
      assertLease();

      if (!validation.valid || !validation.raw_data?.authorized_agents) {
        await this.recordFailedAdagentsFetch(domain, {
          statusCode: validation.status_code,
          responseBytes: validation.response_bytes,
          resolvedUrl: validation.resolved_url,
        });
        if (this.isTransientPublisherAdagentsFailure(validation)) {
          const originDetail = {
            originHttpStatus: validation.status_code ?? null,
            originErrorField: validation.errors[0]?.field ?? null,
          };
          // The sweep re-checks every publisher days later whatever this
          // request ends as, so a completed origin answer that a retry would
          // only repeat (a soft-404 page, a WAF 403) ends the request now
          // under its own code instead of being fetched again and reported
          // as an outage. Neither code counts a missing file or clears
          // anything.
          if (
            context.source === REVALIDATION_SWEEP_SOURCE
            && !this.isRetryablePublisherOriginFailure(validation)
          ) {
            throw Object.assign(new Error('Publisher origin returned no usable adagents.json'), {
              code: 'crawl_origin_unusable',
              ...originDetail,
            });
          }
          throw Object.assign(new Error('Publisher origin was temporarily unavailable'), {
            code: 'crawl_origin_temporarily_unavailable',
            ...originDetail,
          });
        }
        // Only the scheduled sweep counts a missing file toward clearing the
        // cache, so the count has one meaning and its checks are days apart;
        // a user's crawl request or the hourly crawl never counts (two hourly
        // 404s an hour apart must not wipe a member's authorizations during a
        // bad deploy). The sweep re-checks member-registered publishers too:
        // its selection does not back off a 404/410. Any path's valid fetch
        // resets the count (upsertAdagentsCache).
        if (
          context.source === REVALIDATION_SWEEP_SOURCE
          && context.requestId
          && context.leaseToken
          && this.isPublisherAdagentsMissing(validation)
        ) {
          stage = 'missing_manifest_check';
          assertLease();
          await this.recordMissingPublisherAdagents(
            domain,
            validation,
            context,
            { id: context.requestId, leaseToken: context.leaseToken },
            assertLease,
            lifecycleContext,
          );
        }
        log.warn(
          {
            ...lifecycleContext,
            crawl_status: 'completed_invalid',
            crawl_stage: stage,
            duration_ms: Date.now() - startedAt,
          },
          'No valid adagents.json for domain',
        );
        return 'invalid' as const;
      }

      stage = 'publisher_cache_write';
      const eventAttribution = crawlRequestEventAttribution(context.source);
      const cachePersisted = await this.cacheAdagentsManifest(
        domain,
        validation.raw_data as AdagentsManifest,
        {
          statusCode: validation.status_code,
          responseBytes: validation.response_bytes,
          resolvedUrl: validation.resolved_url,
          discoveryMethod: validation.discovery_method,
          managerDomain: validation.manager_domain,
          eventActor: eventAttribution.actor,
          eventSource: eventAttribution.source,
          crawlRequestId: context.requestId,
          crawlRequestLeaseToken: context.leaseToken,
        },
      );
      if (!cachePersisted) {
        throw new Error(`Publisher cache write failed for ${domain}`);
      }
      const catalogAuthorizationsRetired = cachePersisted.catalogAuthorizationsRetired ?? 0;

      stage = 'authorization_projection';
      assertLease();
      const affectedAgentUrls = new Set<string>();
      const existingAuthorizations = await this.federatedIndex.getAuthorizationsForDomain(domain);
      for (const auth of existingAuthorizations) {
        if (auth.source !== 'adagents_json') continue;
        affectedAgentUrls.add(canonicalizeAgentUrl(auth.agent_url) ?? auth.agent_url);
      }

      // Record agents and properties
      for (const authorizedAgent of validation.raw_data.authorized_agents) {
        assertLease();
        if (!authorizedAgent.url) continue;
        affectedAgentUrls.add(canonicalizeAgentUrl(authorizedAgent.url) ?? authorizedAgent.url);

        await this.federatedIndex.recordAgentFromAdagentsJson(
          authorizedAgent.url,
          domain,
          authorizedAgent.authorized_for,
          authorizedAgent.property_ids
        );

        await this.recordPropertiesForAgent(
          this.propertiesForValidation(validation, domain, authorizedAgent),
          domain,
          authorizedAgent.url,
          authorizedAgent.authorized_for
        );

        // Skip fan-out when the source publisher delegates via ads.txt
        // MANAGERDOMAIN — the manager's own crawl handles the fan-out.
        if (validation.discovery_method !== 'ads_txt_managerdomain') {
          await this.fanOutPublisherPropertiesAuthorizations(authorizedAgent, domain);
        }
      }
      const legacyAuthorizationsRemoved = await this.reconcileLegacyAdagentsAgents(
        domain,
        validation.raw_data as AdagentsManifest,
      );
      const reconcileCounts: PublisherCrawlReconcileCounts = {
        catalogAuthorizationsRetired,
        legacyAuthorizationsRemoved,
      };
      if (context.reconcileCounts) Object.assign(context.reconcileCounts, reconcileCounts);
      if (catalogAuthorizationsRetired > 0 || (legacyAuthorizationsRemoved ?? 0) > 0) {
        log.info(
          {
            ...lifecycleContext,
            catalog_authorizations_retired: catalogAuthorizationsRetired,
            legacy_authorizations_removed: legacyAuthorizationsRemoved,
          },
          'Publisher reconcile removed authorizations its manifest no longer lists',
        );
      }
      assertLease();

      // Scan brand.json for this domain
      stage = 'brand_scan';
      try {
        await this.scanBrandForDomain(domain, assertLease);
      } catch (err) {
        if (isCrawlOwnershipLoss(err)) throw err;
        log.warn({ domain, err: err instanceof Error ? err.message : err }, 'Brand scan during single domain crawl failed');
      }

      // Rebuild profiles for affected agents
      stage = 'inventory_profile_refresh';
      assertLease();
      await this.buildInventoryProfiles({
        agentUrls: [...affectedAgentUrls],
        deleteStale: false,
      });

      log.info(
        {
          ...lifecycleContext,
          crawl_status: 'completed',
          crawl_stage: 'complete',
          catalog_authorizations_retired: reconcileCounts.catalogAuthorizationsRetired,
          legacy_authorizations_removed: reconcileCounts.legacyAuthorizationsRemoved,
          duration_ms: Date.now() - startedAt,
        },
        'Single domain crawl complete',
      );
      return 'completed' as const;
      }, { readOnly: false });
    } catch (err) {
      const errorCode = err && typeof err === 'object' && 'code' in err
        ? err.code
        : undefined;
      const logContext = {
        ...lifecycleContext,
        crawl_status: 'failed',
        crawl_stage: stage,
        duration_ms: Date.now() - startedAt,
        err,
      };
      if (errorCode === 'crawl_origin_temporarily_unavailable' || errorCode === 'crawl_origin_unusable') {
        // Publisher outages are expected external failures and do not require
        // operator action per attempt. Durable requests escalate only after
        // exhausting retries; best-effort callers retain the warning here.
        const origin = err as { originHttpStatus?: number | null; originErrorField?: string | null };
        log.warn(
          {
            ...logContext,
            origin_http_status: origin.originHttpStatus ?? null,
            origin_error_field: origin.originErrorField ?? null,
          },
          errorCode === 'crawl_origin_unusable'
            ? 'Single domain crawl got an unusable publisher-origin response'
            : 'Single domain crawl hit a retryable publisher-origin failure',
        );
      } else {
        log.error(logContext, 'Single domain crawl failed');
      }
      throw err;
    } finally {
      await executionLock?.release();
    }
  }

  // ── Durable Publisher Crawl Requests ─────────────────────────

  async enqueuePublisherCrawlRequest(
    input: CreatePublisherCrawlRequestInput,
  ): Promise<PublisherCrawlRequest> {
    return this.crawlRequestsDb.create(input);
  }

  async getPublisherCrawlRequest(id: string): Promise<PublisherCrawlRequest | null> {
    return this.crawlRequestsDb.getById(id);
  }

  private publisherCrawlQueueIntervalId: NodeJS.Timeout | null = null;
  private publisherCrawlQueueProcessing = false;
  private publisherCrawlLastRetentionAt = 0;
  private publisherCrawlLastHealthLogAt = 0;

  startPeriodicPublisherCrawlRequests(intervalSeconds: number = 5): boolean {
    if (!isPublisherCrawlQueueEnabled()) {
      log.info('Durable publisher crawl request queue disabled by rollout gate');
      return false;
    }
    const run = () => {
      this.processPublisherCrawlRequestQueue().catch((err) => {
        log.error({ err }, 'Publisher crawl request queue tick failed');
      });
    };
    run();
    this.publisherCrawlQueueIntervalId = setInterval(run, intervalSeconds * 1_000);
    this.publisherCrawlQueueIntervalId.unref();
    log.info({ intervalSeconds }, 'Durable publisher crawl request queue started');
    return true;
  }

  stopPeriodicPublisherCrawlRequests(): void {
    if (this.publisherCrawlQueueIntervalId) {
      clearInterval(this.publisherCrawlQueueIntervalId);
      this.publisherCrawlQueueIntervalId = null;
    }
  }

  async processPublisherCrawlRequestQueue(): Promise<{
    claimed: number;
    completed: number;
    invalid: number;
    retried: number;
    failed: number;
    deferred: number;
    lostLease: number;
  }> {
    const stats = {
      claimed: 0,
      completed: 0,
      invalid: 0,
      retried: 0,
      failed: 0,
      deferred: 0,
      lostLease: 0,
    };
    // Claim even while an in-process full crawl is active. crawlSingleDomain()
    // will take the existing contention path and persist the request as
    // deferred without consuming an attempt. Returning here instead leaves
    // accepted work invisibly queued for the entire full crawl and, if that
    // crawl wedges, forever.
    if (this.publisherCrawlQueueProcessing) return stats;

    this.publisherCrawlQueueProcessing = true;
    try {
      const claim = await this.crawlRequestsDb.claimDue(
        this.publisherCrawlWorkerId,
        PUBLISHER_CRAWL_QUEUE_CONCURRENCY,
        PUBLISHER_CRAWL_LEASE_MS,
      );
      const requests = claim.requests;
      stats.claimed = requests.length;
      const reclaimed = requests.filter((request) => request.was_reclaimed).length;
      if (reclaimed > 0 || claim.terminalizedExpired > 0) {
        log.warn(
          {
            crawl_queue_reclaimed: reclaimed,
            crawl_queue_terminalized_expired: claim.terminalizedExpired,
            crawl_worker_id: this.publisherCrawlWorkerId,
          },
          'Publisher crawl request leases expired',
        );
      }
      if (requests.length === 0) {
        await this.maybeLogPublisherCrawlQueueHealth();
        await this.maybeRetainPublisherCrawlRequests();
        return stats;
      }

      log.info(
        {
          crawl_queue_claimed: requests.length,
          crawl_worker_id: this.publisherCrawlWorkerId,
          oldest_request_age_ms: Math.max(...requests.map((request) => Date.now() - request.created_at.getTime())),
        },
        'Publisher crawl request batch claimed',
      );

      const results = await this.processWithConcurrency(
        requests,
        PUBLISHER_CRAWL_QUEUE_CONCURRENCY,
        (request) => this.processClaimedPublisherCrawlRequest(request),
      );
      for (const result of results) stats[result]++;

      log.info(
        { ...stats, crawl_worker_id: this.publisherCrawlWorkerId },
        'Publisher crawl request batch complete',
      );
      await this.maybeLogPublisherCrawlQueueHealth();
      await this.maybeRetainPublisherCrawlRequests();
      return stats;
    } finally {
      this.publisherCrawlQueueProcessing = false;
    }
  }

  private async processClaimedPublisherCrawlRequest(
    request: ClaimedPublisherCrawlRequest,
  ): Promise<'completed' | 'invalid' | 'retried' | 'failed' | 'deferred' | 'lostLease'> {
    let heartbeatInFlight = false;
    let leaseValid = true;
    let leaseExpiresAtMs = request.lease_expires_at.getTime();
    const heartbeat = setInterval(() => {
      if (heartbeatInFlight) return;
      heartbeatInFlight = true;
      this.crawlRequestsDb
        .heartbeat(request.id, request.lease_token, PUBLISHER_CRAWL_LEASE_MS)
        .then((renewed) => {
          if (!renewed) {
            leaseValid = false;
            log.warn(
              { crawl_request_id: request.id, domain: request.publisher_domain },
              'Publisher crawl request lease was not renewed',
            );
          } else {
            leaseExpiresAtMs = Date.now() + PUBLISHER_CRAWL_LEASE_MS;
          }
        })
        .catch((err) => {
          if (Date.now() >= leaseExpiresAtMs) leaseValid = false;
          log.warn(
            { err, crawl_request_id: request.id, domain: request.publisher_domain },
            'Publisher crawl request heartbeat failed',
          );
        })
        .finally(() => {
          heartbeatInFlight = false;
        });
    }, PUBLISHER_CRAWL_HEARTBEAT_MS);
    heartbeat.unref();

    try {
      const reconcileCounts: PublisherCrawlReconcileCounts = {
        catalogAuthorizationsRetired: 0,
        legacyAuthorizationsRemoved: 0,
      };
      const crawlContext: SingleDomainCrawlContext = {
        requestId: request.id,
        source: request.source,
        leaseToken: request.lease_token,
        isLeaseValid: () => leaseValid && Date.now() < leaseExpiresAtMs,
        reconcileCounts,
      };
      const outcome = await this.crawlSingleDomain(request.publisher_domain, crawlContext);
      const missingCheck = crawlContext.missingManifestCheck;
      const recorded = await this.crawlRequestsDb.markCompleted(
        request.id,
        request.lease_token,
        outcome,
        outcome === 'completed' ? reconcileCounts : undefined,
      );
      if (!recorded) {
        log.warn(
          { crawl_request_id: request.id, domain: request.publisher_domain, crawl_status: outcome },
          'Publisher crawl request completion lost its lease',
        );
        return 'lostLease';
      } else {
        log.info(
          {
            crawl_request_id: request.id,
            crawl_source: request.source,
            domain: request.publisher_domain,
            crawl_status: outcome,
            crawl_attempts: request.attempts,
            ...(outcome === 'completed'
              ? {
                catalog_authorizations_retired: reconcileCounts.catalogAuthorizationsRetired,
                legacy_authorizations_removed: reconcileCounts.legacyAuthorizationsRemoved,
              }
              : {}),
            // An already_counted retry did not write the request's missing-check
            // columns this attempt, so it reports only its outcome: the stored
            // row, not this log line, says whether the earlier attempt cleared.
            ...(missingCheck
              ? {
                missing_check_outcome: missingCheck.outcome,
                ...(missingCheck.outcome === 'counted' || missingCheck.outcome === 'cleared'
                  ? { cache_cleared_missing: missingCheck.outcome === 'cleared' }
                  : {}),
                ...(missingCheck.outcome === 'cleared'
                  ? {
                    cleared_catalog_authorizations_retired: missingCheck.catalogAuthorizationsRetired,
                    cleared_legacy_authorizations_removed: missingCheck.legacyAuthorizationsRemoved,
                  }
                  : {}),
              }
              : {}),
            accepted_to_terminal_ms: Date.now() - request.created_at.getTime(),
          },
          'Durable publisher crawl request reached terminal state',
        );
      }
      return outcome;
    } catch (error) {
      if (error instanceof PublisherCrawlLeaseLostError
        || (error && typeof error === 'object' && 'code' in error && error.code === 'crawl_lease_lost')) {
        log.warn(
          { crawl_request_id: request.id, domain: request.publisher_domain },
          'Publisher crawl request stopped after losing its lease',
        );
        return 'lostLease';
      }
      const errorCode = error && typeof error === 'object' && 'code' in error
        && typeof error.code === 'string' && /^[a-zA-Z0-9_.:-]{1,100}$/.test(error.code)
        ? error.code
        : 'crawl_failed';
      const originUnusable = errorCode === 'crawl_origin_unusable';
      const errorMessage = errorCode === 'crawl_origin_temporarily_unavailable'
        ? 'Publisher origin was temporarily unavailable'
        : originUnusable
          ? 'Publisher origin returned no usable adagents.json'
          : errorCode === 'crawl_deferred'
            ? 'Full crawl in progress; publisher crawl deferred'
            : 'Publisher crawl execution failed';
      if (errorCode === 'crawl_deferred') {
        const deferred = await this.crawlRequestsDb.markDeferred(
          request.id,
          request.lease_token,
          PUBLISHER_CRAWL_DEFER_MS,
          errorMessage,
        );
        if (!deferred) return 'lostLease';
        return 'deferred';
      }

      // An unusable origin answer would only repeat on a retry: end the
      // request on this attempt, as an expected outcome rather than an error.
      const updated = originUnusable
        ? await this.crawlRequestsDb.markFailedAttempt(
          request.id,
          request.lease_token,
          errorCode,
          errorMessage,
          { terminal: true },
        )
        : await this.crawlRequestsDb.markFailedAttempt(
          request.id,
          request.lease_token,
          errorCode,
          errorMessage,
        );
      if (!updated) {
        log.warn(
          { crawl_request_id: request.id, domain: request.publisher_domain },
          'Publisher crawl request failure lost its lease',
        );
        return 'lostLease';
      }
      if (originUnusable) {
        log.warn(
          {
            crawl_request_id: request.id,
            crawl_source: request.source,
            domain: request.publisher_domain,
            crawl_status: updated.status,
            crawl_attempts: updated.attempts,
            max_attempts: updated.max_attempts,
            error_code: updated.last_error_code,
            accepted_to_outcome_ms: Date.now() - request.created_at.getTime(),
          },
          'Durable publisher crawl request ended on an unusable publisher-origin response',
        );
        return updated.status === 'failed' ? 'failed' : 'retried';
      }
      log[updated.status === 'failed' ? 'error' : 'warn'](
        {
          crawl_request_id: request.id,
          domain: request.publisher_domain,
          crawl_status: updated.status,
          crawl_attempts: updated.attempts,
          max_attempts: updated.max_attempts,
          error_code: updated.last_error_code,
          accepted_to_outcome_ms: Date.now() - request.created_at.getTime(),
        },
        updated.status === 'failed'
          ? 'Durable publisher crawl request exhausted retries'
          : 'Durable publisher crawl request scheduled for retry',
      );
      return updated.status === 'failed' ? 'failed' : 'retried';
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async maybeRetainPublisherCrawlRequests(): Promise<void> {
    const now = Date.now();
    if (now - this.publisherCrawlLastRetentionAt < 60 * 60_000) return;
    const batchSize = 1_000;
    let deleted = 0;
    let lastBatch = 0;
    for (let batch = 0; batch < 10; batch++) {
      lastBatch = await this.crawlRequestsDb.deleteTerminalBefore(
        new Date(now - PUBLISHER_CRAWL_RETENTION_MS),
        batchSize,
      );
      deleted += lastBatch;
      if (lastBatch < batchSize) break;
    }
    // A full final batch means more history may remain. Schedule another
    // bounded drain in one minute instead of waiting an hour.
    this.publisherCrawlLastRetentionAt = lastBatch === batchSize
      ? now - 59 * 60_000
      : now;
    if (deleted > 0) {
      log.info({ deleted, retention_backlog_remaining: lastBatch === batchSize }, 'Expired publisher crawl request history removed');
    }
  }

  private async maybeLogPublisherCrawlQueueHealth(): Promise<void> {
    const now = Date.now();
    if (now - this.publisherCrawlLastHealthLogAt < 60_000) return;
    const health = await this.crawlRequestsDb.getQueueHealth();
    this.publisherCrawlLastHealthLogAt = now;
    const oldestDueLatenessMs = health.oldest_due_at
      ? now - health.oldest_due_at.getTime()
      : 0;
    const context = {
      ...health,
      oldest_due_at: health.oldest_due_at?.toISOString() ?? null,
      oldest_due_lateness_ms: oldestDueLatenessMs,
      oldest_running_at: health.oldest_running_at?.toISOString() ?? null,
      crawl_worker_id: this.publisherCrawlWorkerId,
    };
    if (health.expired_leases > 0 || oldestDueLatenessMs > 5 * 60_000) {
      log.warn(context, 'Publisher crawl request queue requires attention');
    } else {
      log.info(context, 'Publisher crawl request queue healthy');
    }
  }

  // ── Publisher Re-validation Sweep ─────────────────────────────
  //
  // Re-validates publishers nothing else re-checks: each run enqueues the
  // publishers whose last_validated is oldest (never-validated first) into
  // publisher_crawl_requests with source 'revalidation_sweep'. The existing
  // queue worker then crawls them through crawlSingleDomain, with its leases,
  // retries, per-publisher execution locks and bounded concurrency, and
  // records on each request how many authorizations the reconcile removed.
  // Selection, the hourly budget and the backoff live in
  // PublisherCrawlRequestsDatabase.enqueueRevalidationSweep.

  private publisherRevalidationSweepIntervalId: NodeJS.Timeout | null = null;
  private publisherRevalidationSweepInitialTimeoutId: NodeJS.Timeout | null = null;
  private publisherRevalidationSweepRunning = false;

  startPeriodicPublisherRevalidationSweep(
    config: PublisherRevalidationSweepConfig = publisherRevalidationSweepConfig(),
  ): boolean {
    if (!config.enabled) {
      log.info('Publisher re-validation sweep disabled by PUBLISHER_REVALIDATION_SWEEP_ENABLED');
      return false;
    }
    if (!isPublisherCrawlQueueEnabled()) {
      log.info('Publisher re-validation sweep needs the durable publisher crawl queue; not started');
      return false;
    }
    const run = () => {
      this.runPublisherRevalidationSweep(config).catch((err) => {
        log.error({ err }, 'Publisher re-validation sweep run failed');
      });
    };
    // Every machine restarts on deploy. The budget is counted in the
    // database, so the first run is safe to take at once; the short delay
    // only keeps it out of the startup path.
    this.publisherRevalidationSweepInitialTimeoutId = setTimeout(() => {
      this.publisherRevalidationSweepInitialTimeoutId = null;
      run();
    }, PUBLISHER_REVALIDATION_SWEEP_INITIAL_DELAY_MS);
    this.publisherRevalidationSweepInitialTimeoutId.unref();
    this.publisherRevalidationSweepIntervalId = setInterval(run, config.intervalMinutes * 60_000);
    this.publisherRevalidationSweepIntervalId.unref();
    log.info(
      {
        stale_after_days: config.staleAfterDays,
        hourly_limit: config.hourlyLimit,
        interval_minutes: config.intervalMinutes,
        per_run_limit: config.perRunLimit,
      },
      'Publisher re-validation sweep started',
    );
    return true;
  }

  stopPeriodicPublisherRevalidationSweep(): void {
    if (this.publisherRevalidationSweepInitialTimeoutId) {
      clearTimeout(this.publisherRevalidationSweepInitialTimeoutId);
      this.publisherRevalidationSweepInitialTimeoutId = null;
    }
    if (this.publisherRevalidationSweepIntervalId) {
      clearInterval(this.publisherRevalidationSweepIntervalId);
      this.publisherRevalidationSweepIntervalId = null;
    }
  }

  /**
   * One sweep run: enqueue the next batch and log it, with how the previous
   * batch fared. Returns null when a run is already in progress here.
   */
  async runPublisherRevalidationSweep(
    config: PublisherRevalidationSweepConfig = publisherRevalidationSweepConfig(),
  ): Promise<RevalidationSweepEnqueueResult | null> {
    if (this.publisherRevalidationSweepRunning) return null;
    this.publisherRevalidationSweepRunning = true;
    try {
      const intervalMs = config.intervalMinutes * 60_000;
      const result = await this.crawlRequestsDb.enqueueRevalidationSweep({
        staleAfterMs: config.staleAfterDays * 24 * 60 * 60_000,
        hourlyLimit: config.hourlyLimit,
        perRunLimit: config.perRunLimit,
        spreadMs: intervalMs,
        historyWindowMs: PUBLISHER_CRAWL_RETENTION_MS,
        maxAttempts: PUBLISHER_REVALIDATION_SWEEP_MAX_ATTEMPTS,
      });
      if (!result.lockAcquired) {
        log.info(
          { crawl_worker_id: this.publisherCrawlWorkerId },
          'Publisher re-validation sweep skipped: another instance is running it',
        );
        return result;
      }
      const previous = result.previousBatch;
      log.info(
        {
          crawl_worker_id: this.publisherCrawlWorkerId,
          crawl_source: REVALIDATION_SWEEP_SOURCE,
          selected: result.selected,
          never_validated: result.neverValidated,
          oldest_last_validated: result.oldestLastValidated?.toISOString() ?? null,
          budget: result.budget,
          enqueued_last_hour: result.enqueuedLastHour,
          outstanding_before_run: result.outstanding,
          stale_after_days: config.staleAfterDays,
          hourly_limit: config.hourlyLimit,
          per_run_limit: config.perRunLimit,
          ...(previous
            ? {
              previous_batch_enqueued_at: previous.enqueuedAt.toISOString(),
              previous_batch_selected: previous.selected,
              previous_batch_validated: previous.completed,
              previous_batch_invalid: previous.invalid,
              previous_batch_failed: previous.failed,
              previous_batch_outstanding: previous.outstanding,
              previous_batch_catalog_authorizations_retired: previous.catalogAuthorizationsRetired,
              previous_batch_legacy_authorizations_removed: previous.legacyAuthorizationsRemoved,
              previous_batch_missing_counted: previous.missingCounted,
              previous_batch_caches_cleared_missing: previous.cachesClearedMissing,
              previous_batch_cleared_catalog_authorizations_retired: previous.clearedCatalogAuthorizationsRetired,
              previous_batch_cleared_legacy_authorizations_removed: previous.clearedLegacyAuthorizationsRemoved,
            }
            : {}),
        },
        'Publisher re-validation sweep run',
      );
      return result;
    } finally {
      this.publisherRevalidationSweepRunning = false;
    }
  }

  // ── Catalog Domain Crawl ──────────────────────────────────────

  private catalogCrawlIntervalId: NodeJS.Timeout | null = null;
  private catalogCrawling = false;

  startPeriodicCatalogCrawl(intervalMinutes: number = 30) {
    // Don't run immediately — let the main crawl finish first
    this.catalogCrawlIntervalId = setInterval(() => {
      this.crawlCatalogDomains();
    }, intervalMinutes * 60 * 1000);
    this.catalogCrawlIntervalId?.unref();

    log.info({ intervalMinutes }, 'Periodic catalog domain crawl started');
  }

  stopPeriodicCatalogCrawl(): void {
    if (this.catalogCrawlIntervalId) {
      clearInterval(this.catalogCrawlIntervalId);
      this.catalogCrawlIntervalId = null;
    }
  }

  async crawlCatalogDomains(): Promise<{ checked: number; found: number }> {
    if (this.catalogCrawling || this.crawling) {
      log.debug('Crawl already in progress, skipping catalog crawl');
      return { checked: 0, found: 0 };
    }

    this.catalogCrawling = true;
    const BATCH_SIZE = 100;
    const CONCURRENCY = 20;

    try {
      // Pull domains from queue, oldest requests first, respecting backoff
      const rows = await query<{ identifier_type: string; identifier_value: string }>(
        `SELECT identifier_type, identifier_value
         FROM catalog_crawl_queue
         WHERE identifier_type = 'domain'
           AND next_crawl_after <= NOW()
           AND found_adagents = FALSE
         ORDER BY crawl_requested_at ASC
         LIMIT $1`,
        [BATCH_SIZE]
      );

      if (rows.rows.length === 0) {
        this.catalogCrawling = false;
        return { checked: 0, found: 0 };
      }

      log.info({ count: rows.rows.length }, 'Catalog domain crawl batch');

      let found = 0;
      const domains = rows.rows.map(r => r.identifier_value);

      // Process with concurrency limit
      const results = await this.processWithConcurrency(
        domains,
        CONCURRENCY,
        async (domain) => {
          try {
            const validation = await this.adAgentsManager.validateDomain(domain);
            return { domain, valid: validation.valid && !!validation.raw_data?.authorized_agents };
          } catch {
            return { domain, valid: false };
          }
        }
      );

      for (const { domain, valid } of results) {
        if (valid) {
          // Run full single-domain crawl to record agents/properties
          let persisted = false;
          try {
            persisted = await this.crawlSingleDomainForCatalog(domain);
          } catch (err) {
            log.error({ domain, err }, 'Catalog domain crawl failed for domain');
          }
          if (!persisted) continue;
          found++;

          // Mark as found in queue
          await query(
            `UPDATE catalog_crawl_queue
             SET found_adagents = TRUE, last_crawled_at = NOW()
             WHERE identifier_type = 'domain' AND identifier_value = $1`,
            [domain]
          );

          // Upgrade catalog property source to discovered
          await query(
            `UPDATE catalog_properties SET source = 'authoritative', updated_at = NOW()
             WHERE property_rid IN (
               SELECT property_rid FROM catalog_identifiers
               WHERE identifier_type = 'domain' AND identifier_value = $1
             ) AND source = 'contributed'`,
            [domain]
          );
        } else {
          // Exponential backoff: 1 day, 1 week, 1 month
          await query(
            `UPDATE catalog_crawl_queue
             SET last_crawled_at = NOW(),
                 next_crawl_after = NOW() + CASE
                   WHEN last_crawled_at IS NULL THEN INTERVAL '1 day'
                   WHEN last_crawled_at > NOW() - INTERVAL '2 days' THEN INTERVAL '7 days'
                   ELSE INTERVAL '30 days'
                 END
             WHERE identifier_type = 'domain' AND identifier_value = $1`,
            [domain]
          );
        }
      }

      log.info({ checked: domains.length, found }, 'Catalog domain crawl batch complete');
      return { checked: domains.length, found };
    } finally {
      this.catalogCrawling = false;
    }
  }

  // ── Manager Re-validation Queue ───────────────────────────────
  //
  // When a manager domain rotates its adagents.json, every publisher
  // delegating via ads.txt MANAGERDOMAIN needs to be re-validated so
  // their authorized_agents view stays in sync. Inline fan-out from
  // cacheAdagentsManifest() would saturate crawler concurrency at
  // managed-network scale (Raptive ≈ 6K publishers), so we persist
  // the work in manager_revalidation_queue (migration 471) and drain
  // it at a bounded rate per tick here.

  private managerRevalidationIntervalId: NodeJS.Timeout | null = null;
  private managerRevalidationProcessing = false;

  startPeriodicManagerRevalidation(intervalMinutes: number = 5) {
    this.managerRevalidationIntervalId = setInterval(() => {
      this.processManagerRevalidationQueue().catch((err) => {
        log.error({ err }, 'Manager revalidation tick failed');
      });
    }, intervalMinutes * 60 * 1000);
    this.managerRevalidationIntervalId?.unref();

    log.info({ intervalMinutes }, 'Periodic manager revalidation queue started');
  }

  stopPeriodicManagerRevalidation(): void {
    if (this.managerRevalidationIntervalId) {
      clearInterval(this.managerRevalidationIntervalId);
      this.managerRevalidationIntervalId = null;
    }
  }

  async processManagerRevalidationQueue(): Promise<{ processed: number; succeeded: number; failed: number }> {
    if (this.managerRevalidationProcessing) {
      log.debug('Manager revalidation already in progress, skipping tick');
      return { processed: 0, succeeded: 0, failed: 0 };
    }

    this.managerRevalidationProcessing = true;
    // Bounded per-tick batch — caps concurrency budget regardless of
    // queue depth. Keep concurrent full domain crawls below the default
    // database pool size so background revalidation leaves headroom for
    // health checks and foreground requests.
    const BATCH_SIZE = 50;
    const CONCURRENCY = 4;

    try {
      const rows = await this.publisherDb.dequeueRevalidationBatch(BATCH_SIZE);
      if (rows.length === 0) {
        return { processed: 0, succeeded: 0, failed: 0 };
      }

      log.info({ count: rows.length }, 'Manager revalidation batch');

      const results = await this.processWithConcurrency(
        rows,
        CONCURRENCY,
        async (row) => {
          try {
            // Full single-domain crawl re-runs adagents validation
            // (which will hit the managerdomain fallback again) and
            // refreshes the publisher's catalog projection.
            await this.crawlSingleDomain(row.publisher_domain);
            return { row, ok: true as const };
          } catch (err) {
            if (err instanceof Error && (err as Error & { code?: string }).code === 'crawl_deferred') {
              return { row, ok: null };
            }
            return {
              row,
              ok: false as const,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        },
      );

      let succeeded = 0;
      let failed = 0;
      for (const result of results) {
        if (result.ok) {
          await this.publisherDb.markRevalidationSucceeded(result.row.publisher_domain);
          succeeded++;
        } else if (result.ok === false) {
          await this.publisherDb.markRevalidationFailed(result.row.publisher_domain, result.error);
          failed++;
        } else {
          log.info(
            { publisherDomain: result.row.publisher_domain, reason: 'full_crawl_in_progress' },
            'Manager revalidation deferred without advancing failure backoff',
          );
        }
      }

      log.info(
        { processed: rows.length, succeeded, failed },
        'Manager revalidation batch complete',
      );
      return { processed: rows.length, succeeded, failed };
    } finally {
      this.managerRevalidationProcessing = false;
    }
  }

  // ── Hosted-origin Re-verification (bind-on-verify lapse) ──────────
  //
  // An AAO-hosted property is bound to its owner only while its origin
  // pointer still points at AAO (bind-on-verify, #5752). Domains change
  // hands and publishers remove pointers, so a verified row must be
  // re-checked on a TTL: when the origin no longer points at us, the
  // verifier clears origin_verified_at — releasing the owner lock and
  // making the domain re-claimable (bindOwnerFromVerifiedClaim allows a new
  // owner once origin_verified_at IS NULL). The row itself is never deleted.

  private hostedReverifyDb = new PropertyDatabase();
  private hostedReverifyIntervalId: NodeJS.Timeout | null = null;
  private hostedReverifyProcessing = false;

  startPeriodicHostedOriginReverification(intervalMinutes: number = 60) {
    this.hostedReverifyIntervalId = setInterval(() => {
      this.processHostedOriginReverification().catch((err) => {
        log.error({ err }, 'Hosted-origin re-verification tick failed');
      });
    }, intervalMinutes * 60 * 1000);
    this.hostedReverifyIntervalId?.unref();
    log.info({ intervalMinutes }, 'Periodic hosted-origin re-verification started');
  }

  stopPeriodicHostedOriginReverification() {
    if (this.hostedReverifyIntervalId) {
      clearInterval(this.hostedReverifyIntervalId);
      this.hostedReverifyIntervalId = null;
    }
  }

  async stopPeriodicCrawlers(): Promise<void> {
    this.stopPeriodicPublisherRevalidationSweep();
    this.stopPeriodicPublisherCrawlRequests();
    this.stopPeriodicCrawl();
    this.stopPeriodicCatalogCrawl();
    this.stopPeriodicManagerRevalidation();
    this.stopPeriodicHostedOriginReverification();
    // Intent acquisition has a bounded deadline. Wait for it to settle so a
    // late continuation cannot recreate a lock session after database drain.
    await this.fullCrawlIntentLockAcquisition?.catch(() => null);
    await this.releaseFullCrawlIntentLock();
  }

  async processHostedOriginReverification(): Promise<{ processed: number; lapsed: number }> {
    if (this.hostedReverifyProcessing) {
      log.debug('Hosted-origin re-verification already in progress, skipping tick');
      return { processed: 0, lapsed: 0 };
    }
    this.hostedReverifyProcessing = true;
    // Re-check each verified origin at most once per TTL; bounded batch per tick
    // so background re-verification leaves DB/network headroom for foreground.
    const BATCH_SIZE = 50;
    const CONCURRENCY = 4;
    const TTL_HOURS = 24;
    try {
      const staleBefore = new Date(Date.now() - TTL_HOURS * 60 * 60 * 1000);
      const due = await this.hostedReverifyDb.getHostedPropertiesDueForReverification(staleBefore, BATCH_SIZE);
      if (due.length === 0) {
        return { processed: 0, lapsed: 0 };
      }

      const outcomes = await this.processWithConcurrency(due, CONCURRENCY, async (hosted) => {
        const outcome = await verifyHostedPropertyOrigin({ hosted });
        // A permanent failure on a previously-verified row clears
        // origin_verified_at inside the verifier — the owner lock lapses.
        // Transient failures (5xx / 429 / timeout) leave verified state intact.
        return !outcome.verified && outcome.reason !== 'transient';
      });
      const lapsed = outcomes.filter(Boolean).length;

      log.info({ processed: due.length, lapsed }, 'Hosted-origin re-verification batch complete');
      return { processed: due.length, lapsed };
    } finally {
      this.hostedReverifyProcessing = false;
    }
  }

  private async crawlSingleDomainForCatalog(domain: string): Promise<boolean> {
    const executionLock = this.coordinateCrawlsAcrossInstances
      ? await this.tryAcquireCrawlExecutionLock(domain)
      : null;
    if (this.coordinateCrawlsAcrossInstances && !executionLock) return false;
    const assertExecutionLock = (): void => {
      if (executionLock && !executionLock.isValid()) {
        throw Object.assign(new Error('Publisher crawl execution lock was lost'), {
          code: 'crawl_execution_lock_lost',
        });
      }
    };
    try {
    const validation = await this.adAgentsManager.validateDomain(domain);
    assertExecutionLock();
    if (!validation.valid || !validation.raw_data?.authorized_agents) {
      await this.recordFailedAdagentsFetch(domain, {
        statusCode: validation.status_code,
        responseBytes: validation.response_bytes,
        resolvedUrl: validation.resolved_url,
      });
      return false;
    }

    const cachePersisted = await this.cacheAdagentsManifest(
      domain,
      validation.raw_data as AdagentsManifest,
      {
        statusCode: validation.status_code,
        responseBytes: validation.response_bytes,
        resolvedUrl: validation.resolved_url,
        discoveryMethod: validation.discovery_method,
        managerDomain: validation.manager_domain,
        eventActor: 'pipeline:catalog_crawl',
        eventSource: 'catalog_crawl',
      },
    );
    if (!cachePersisted) return false;

    for (const authorizedAgent of validation.raw_data.authorized_agents) {
      assertExecutionLock();
      if (!authorizedAgent.url) continue;

      await this.federatedIndex.recordAgentFromAdagentsJson(
        authorizedAgent.url,
        domain,
        authorizedAgent.authorized_for,
        authorizedAgent.property_ids
      );

      await this.recordPropertiesForAgent(
        this.propertiesForValidation(validation, domain, authorizedAgent),
        domain,
        authorizedAgent.url,
        authorizedAgent.authorized_for
      );

      // Skip fan-out when the source publisher delegates via ads.txt
      // MANAGERDOMAIN — the manager's own crawl handles the fan-out.
      if (validation.discovery_method !== 'ads_txt_managerdomain') {
        await this.fanOutPublisherPropertiesAuthorizations(authorizedAgent, domain);
      }
    }
    await this.reconcileLegacyAdagentsAgents(domain, validation.raw_data as AdagentsManifest);
    return true;
    } finally {
      await executionLock?.release();
    }
  }

  private async processWithConcurrency<T, R>(
    items: T[],
    concurrency: number,
    fn: (item: T) => Promise<R>
  ): Promise<R[]> {
    const results: R[] = [];
    const errors: unknown[] = [];
    let index = 0;

    async function worker() {
      while (index < items.length) {
        const i = index++;
        try {
          results[i] = await fn(items[i]);
        } catch (error) {
          errors.push(error);
        }
      }
    }

    const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
    await Promise.all(workers);
    if (errors.length > 0) {
      throw new AggregateError(errors, `${errors.length} publisher crawl worker(s) failed`);
    }
    return results;
  }
}
