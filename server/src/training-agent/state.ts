/**
 * Session state for the training agent.
 *
 * Sessions are keyed by account identifier (open mode) or userId+moduleId
 * (training mode). Backed by @adcp/sdk's AdcpStateStore so state survives
 * across Fly.io machines (in production, via PostgresStateStore).
 *
 * Per request we cache loaded sessions in AsyncLocalStorage so multiple
 * handler calls within the same request share state without re-querying
 * the DB. Mutated sessions are flushed at the end of the request by
 * flushDirtySessions(), called from the MCP endpoint wrapper.
 *
 * Tests use InMemoryStateStore (no DB) — behaviour is identical from the
 * handlers' perspective.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type {
  SessionState, AccountRef, BrandRef, ComplyDeliveryAccumulator, CreativeState, MediaBuyState, PackageState,
} from './types.js';
import { TRAINING_GEO_BREAKDOWN_SUPPORT } from './delivery-breakdowns.js';
import { accountScopeFromRef, canonicalizeAccountRef } from './account-scope.js';
import { cleanupExpiredTasks } from '@adcp/sdk/server';
import {
  InMemoryStateStore,
  PostgresStateStore,
  structuredSerialize,
  structuredDeserialize,
  cleanupExpiredIdempotency,
  type AdcpStateStore,
} from '@adcp/sdk/server';
import { isDatabaseInitialized, getPool } from '../db/client.js';
import { createLogger } from '../logger.js';
import { REPLAY_TTL_SECONDS } from './idempotency.js';
import { TRAINING_REPORTING_SCHEMA } from './gcs-reporting-config.js';

const logger = createLogger('training-agent-state');

const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const SESSION_RETENTION_MARGIN_SECONDS = 60 * 60;
/**
 * Durable sandbox resources outlive the full idempotency replay window.
 *
 * The one-hour margin is deliberately larger than the five-minute cleanup
 * cadence plus the replay store's clock-skew allowance. Retention is based on
 * the last persisted mutation (`adcp_state.updated_at`); read-only requests do
 * not refresh it or generate a write.
 */
export const SESSION_RETENTION_MS =
  (REPLAY_TTL_SECONDS + SESSION_RETENTION_MARGIN_SECONDS) * 1000;
export const SESSION_STORE_UNAVAILABLE_MESSAGE =
  'Training session state is temporarily unavailable. Retry the request.';
const MAX_MEDIA_BUYS_PER_SESSION = 100;
const MAX_CREATIVES_PER_SESSION = 500;
const MAX_PROPERTY_LISTS_PER_SESSION = 100;
const MAX_CONTENT_STANDARDS_PER_SESSION = 100;
const MAX_RIGHTS_GRANTS_PER_SESSION = 100;
const MAX_USAGE_RECORDS_PER_SESSION = 1000;
const SESSIONS_COLLECTION = 'training_sessions';
/** Property list reference index: SHA-256(token) -> { session_key, list_id }.
 * See property-list-reference-credentials.ts. */
const PROPERTY_LIST_REFERENCES_COLLECTION = 'training_property_list_references';

export {
  MAX_MEDIA_BUYS_PER_SESSION,
  MAX_CREATIVES_PER_SESSION,
  MAX_USAGE_RECORDS_PER_SESSION,
  MAX_PROPERTY_LISTS_PER_SESSION,
  MAX_CONTENT_STANDARDS_PER_SESSION,
  MAX_RIGHTS_GRANTS_PER_SESSION,
};

// ── Store factory ────────────────────────────────────────────────

let storeInstance: AdcpStateStore | null = null;
const knownSessionKeys = new Set<string>();
const MAX_KNOWN_IN_MEMORY_SESSION_KEYS = 10_000;
const projectedFixtureMaps = new WeakMap<SessionState, {
  seededProducts: SessionState['complyExtensions']['seededProducts'];
  seededProductAvailability: SessionState['complyExtensions']['seededProductAvailability'];
  seededPricingOptions: SessionState['complyExtensions']['seededPricingOptions'];
  seededMeasurementCatalogs: SessionState['complyExtensions']['seededMeasurementCatalogs'];
}>();

function trackInMemorySessionKey(key: string): void {
  if (isDatabaseInitialized()) return;
  // Refresh insertion order so the bounded index behaves as an LRU. The
  // backing in-memory/custom store remains authoritative; this index only
  // supports keyed cross-session scans where the SDK list API omits IDs.
  knownSessionKeys.delete(key);
  knownSessionKeys.add(key);
  if (knownSessionKeys.size > MAX_KNOWN_IN_MEMORY_SESSION_KEYS) {
    const oldest = knownSessionKeys.values().next().value as string | undefined;
    if (oldest) knownSessionKeys.delete(oldest);
  }
}

function getStore(): AdcpStateStore {
  if (storeInstance) return storeInstance;
  storeInstance = isDatabaseInitialized()
    ? new PostgresStateStore(getPool())
    : new InMemoryStateStore();
  return storeInstance;
}

/** Override the store (tests only — refuses to run in production). */
export function setStateStore(store: AdcpStateStore | null): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('setStateStore is not allowed in production');
  }
  storeInstance = store;
  knownSessionKeys.clear();
}

// ── Per-request cache via AsyncLocalStorage ──────────────────────

interface RequestSessionCtx {
  sessions: Map<string, SessionState>;
  /** Serialized snapshot taken at load time. Compared at flush to detect real mutations. */
  snapshots: Map<string, string>;
}

const requestCtx = new AsyncLocalStorage<RequestSessionCtx>();

/** Wrap a request so getSession()/flushDirtySessions() use a per-request cache. */
export function runWithSessionContext<T>(fn: () => Promise<T>): Promise<T> {
  const ctx: RequestSessionCtx = { sessions: new Map(), snapshots: new Map() };
  return requestCtx.run(ctx, fn);
}

/** Force the next getSession() in this request to read durable state again.
 * Lifecycle handlers call this after acquiring their shared mutex because
 * account-scope derivation may have populated the request cache before a
 * competing writer finished. */
export function evictSessionFromRequestCache(key: string): void {
  const ctx = requestCtx.getStore();
  ctx?.sessions.delete(key);
  ctx?.snapshots.delete(key);
}

/**
 * Persist sessions that were actually mutated during the current request.
 *
 * Mutation is detected by comparing the current serialized shape to a snapshot
 * taken when the session was first loaded. Read-only accesses do not write,
 * eliminating unnecessary DB traffic on `get_*` / `list_*` tools.
 *
 * Size enforcement (5 MB default) and key validation live in the SDK's
 * state store — `store.put` throws `StateError('PAYLOAD_TOO_LARGE')` or
 * `StateError('INVALID_ID')` automatically. Failures bubble to the MCP
 * transport layer so operators notice in alert pipelines.
 *
 * Concurrent requests merge disjoint top-level session fields. Requests that
 * mutate the same top-level field still use last-writer-wins semantics, which
 * is acceptable for the sandbox training agent where storyboards are
 * sequential. Production sellers should use per-entity collections via
 * @adcp/sdk's createAdcpServer instead.
 */
export async function flushDirtySessions(): Promise<void> {
  const ctx = requestCtx.getStore();
  if (!ctx || ctx.sessions.size === 0) return;
  const store = getStore();
  const errors: Array<{ key: string; err: unknown }> = [];
  for (const [key, session] of ctx.sessions) {
    const current = serializeSession(session);
    const currentJson = stableStringify(current);
    const snapshotJson = ctx.snapshots.get(key);
    if (snapshotJson === currentJson) continue;
    try {
      // Merge top-level fields against the newest durable document. This
      // prevents a get_products proposal write from erasing an unrelated
      // media-buy/creative mutation (and vice versa) when both requests
      // loaded the same older snapshot. Same-field conflicts remain
      // last-writer-wins, which is sufficient for this sandbox store.
      const snapshot = snapshotJson
        ? JSON.parse(snapshotJson) as Record<string, unknown>
        : {};
      const merged = await persistMergedSession(store, key, snapshot, current);
      ctx.snapshots.set(key, stableStringify(merged));
      ctx.sessions.set(key, deserializeSession(merged));
    } catch (err) {
      // The response has already been sent, so we can't surface to the
      // caller. Collect for an aggregate throw so the MCP transport
      // layer sees the failure and operators notice in alert pipelines.
      logger.error({ err, key }, 'Failed to flush training-agent session');
      errors.push({ key, err });
    }
  }
  if (errors.length > 0) {
    throw new Error(
      `Failed to flush ${errors.length} session(s): ${errors.map(e => e.key).join(', ')}`,
    );
  }
}

async function persistMergedSession(
  store: AdcpStateStore,
  key: string,
  snapshot: Record<string, unknown>,
  current: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!store.getWithVersion || !store.putIfMatch) {
    const latest = await store.get<Record<string, unknown>>(SESSIONS_COLLECTION, key);
    const merged = latest ? mergeTopLevelSessionChanges(snapshot, current, latest) : current;
    await store.put(SESSIONS_COLLECTION, key, merged);
    return merged;
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    const latest = await store.getWithVersion<Record<string, unknown>>(SESSIONS_COLLECTION, key);
    const merged = latest
      ? mergeTopLevelSessionChanges(snapshot, current, latest.data)
      : current;
    const result = await store.putIfMatch(
      SESSIONS_COLLECTION,
      key,
      merged,
      latest?.version ?? null,
    );
    if (result.ok) return merged;
  }
  throw new Error(`Concurrent session update did not converge after 5 attempts: ${key}`);
}

function mergeTopLevelSessionChanges(
  snapshot: Record<string, unknown>,
  current: Record<string, unknown>,
  latest: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(snapshot), ...Object.keys(current), ...Object.keys(latest)]);
  for (const key of keys) {
    const changedLocally = stableStringify({ value: current[key] })
      !== stableStringify({ value: snapshot[key] });
    const value = !changedLocally
      ? latest[key]
      : ENTRY_MERGED_SESSION_FIELDS.has(key)
        ? mergeMapEntries(snapshot[key], current[key], latest[key])
        : current[key];
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/**
 * Session Maps whose entries are independent documents, written by different
 * requests: `principalConfigurations` holds the caller's sandbox document and
 * each inventory tenant's market. They merge entry by entry, so a request
 * that wrote one entry does not put back the stale copies of the others.
 */
const ENTRY_MERGED_SESSION_FIELDS = new Set(['principalConfigurations']);

type SerializedMap = { __adcpType: 'Map'; entries: Array<[unknown, unknown]> };

function isSerializedMap(value: unknown): value is SerializedMap {
  return typeof value === 'object' && value !== null
    && (value as { __adcpType?: unknown }).__adcpType === 'Map'
    && Array.isArray((value as { entries?: unknown }).entries);
}

/** Merge a serialized Map: entries this request changed (or removed) take its
 * value, every other entry takes the newest durable one. Anything that is not
 * a serialized Map on all three sides falls back to this request's value. */
function mergeMapEntries(snapshot: unknown, current: unknown, latest: unknown): unknown {
  const empty: SerializedMap = { __adcpType: 'Map', entries: [] };
  const base = snapshot === undefined ? empty : snapshot;
  const newest = latest === undefined ? empty : latest;
  if (!isSerializedMap(base) || !isSerializedMap(current) || !isSerializedMap(newest)) return current;
  const entryKey = (key: unknown) => stableStringify({ key });
  const before = new Map(base.entries.map(([key, value]) => [entryKey(key), value]));
  const mine = new Map(current.entries.map(([key, value]) => [entryKey(key), [key, value] as [unknown, unknown]]));
  const merged = new Map(newest.entries.map(([key, value]) => [entryKey(key), [key, value] as [unknown, unknown]]));
  for (const [id, value] of before) {
    if (!mine.has(id)) merged.delete(id);
    else if (stableStringify({ value: mine.get(id)![1] }) !== stableStringify({ value })) merged.set(id, mine.get(id)!);
  }
  for (const [id, entry] of mine) {
    if (!before.has(id)) merged.set(id, entry);
  }
  return { __adcpType: 'Map', entries: [...merged.values()] };
}

/**
 * Stable stringify for dirty-detection.
 *
 * Sort keys so object equality is positional-independent. Drop
 * `lastAccessedAt` — we update it on every read, so including it
 * would make every getSession() look dirty and defeat the
 * "only flush real mutations" invariant.
 */
function stableStringify(value: unknown): string {
  return JSON.stringify(value, (k, v) => {
    if (k === 'lastAccessedAt') return undefined;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) {
        if (key === 'lastAccessedAt') continue;
        sorted[key] = (v as Record<string, unknown>)[key];
      }
      return sorted;
    }
    return v;
  });
}

// ── Session shape helpers ────────────────────────────────────────

function createSession(): SessionState {
  const now = new Date();
  return {
    agentNotificationConfigs: new Map(),
    principalConfigurations: new Map(),
    mediaBuys: new Map(),
    governancePlans: new Map(),
    governanceChecks: new Map(),
    governanceOutcomes: new Map(),
    governanceAdjustments: new Map(),
    propertyLists: new Map(),
    propertyListCache: new Map(),
    collectionLists: new Map(),
    contentStandards: new Map(),
    rightsGrants: new Map(),
    negotiatedPricingOptions: new Map(),
    configuredProducts: new Map(),
    configuredProductTargeting: new Map(),
    configuredProductOwners: new Map(),
    proposalLifecycleLinks: new Map(),
    proposalRefinementRecords: new Map(),
    creatives: new Map(),
    signalActivations: new Map(),
    buildVariantTargets: new Map(),
    buildVariantGovernance: new Map(),
    usageRecords: [],
    complyExtensions: {
      accountStatuses: new Map(),
      siSessions: new Map(),
      forcedCreativeTerminalStates: new Map(),
      forcedMediaBuyTerminalStates: new Map(),
      deliverySimulations: new Map(),
      budgetSimulations: new Map(),
      seededProducts: new Map(),
      seededProductAvailability: new Map(),
      seededPricingOptions: new Map(),
      seededCreativeFormats: new Map(),
      seededMeasurementCatalogs: new Map(),
      provenanceAuditObservations: new Map(),
      forcedGetProductsRejections: new Map(),
    },
    createdAt: now,
    lastAccessedAt: now,
  };
}

/**
 * Canonical compliance creative fixtures.
 *
 * Conformance storyboards reference these IDs by hardcoded value — e.g. the
 * `creative_ad_server` storyboard calls `list_creatives` with no filter and
 * asserts `creatives[0].pricing_options`, then calls `build_creative` /
 * `report_usage` against `campaign_hero_video`. SDK 14 beta.15 auto-fires
 * `seed_creative` for storyboards that declare `controller_seeding: true`.
 *
 * Session handlers retain this map as a read-through fallback for direct
 * tool smoke tests and harnesses that intentionally opt out of controller
 * seeding:
 *  - `list_creatives` merges compliance fixtures in when the session has
 *    none synced (so storyboards that never sync still see them); filtered
 *    queries skip the fallback — an explicit `creative_ids` filter means
 *    the caller is asking for a specific, session-owned creative.
 *  - `build_creative` / `report_usage` fall through to the fixtures when a
 *    requested `creative_id` is not in the session map.
 *
 */
export function getComplianceCreatives(): CreativeState[] {
  return [
    {
      creativeId: 'campaign_hero_video',
      formatKind: 'video_vast',
      formatOptionRef: { scope: 'product', format_option_id: 'video_preroll_video_vast' },
      name: 'Campaign Hero Video',
      status: 'approved',
      syncedAt: new Date(0).toISOString(),
      pricingOptionId: 'po_vast_30s_cpm',
    },
  ];
}

export function getComplianceCreative(id: string): CreativeState | undefined {
  return getComplianceCreatives().find(c => c.creativeId === id);
}

const BROADCAST_FIXTURE_MEDIA_BUY_ID = 'seed_mb_broadcast_q4';
const BROADCAST_FIXTURE_PRODUCT_ID = 'seed_product_linear_tv';
const BROADCAST_FIXTURE_BUDGET = 120_000;

/**
 * Canonical compliance media-buy fixtures for the open sandbox mode.
 *
 * Read-through fallback returned by handleGetMediaBuys and
 * handleGetMediaBuyDelivery when the session has no caller-created buys.
 * Sessions that already have buys return only those — no mixing.
 *
 * Product IDs are training-agent-internal labels that don't resolve against
 * the live catalog; derivePricing falls back to the default $10 CPM rate,
 * which is intentional — the teaching goal is delivery-metric interpretation,
 * not catalog browsing. The reporting facts delivery needs for those labels
 * (channels, breakdown support, measurement windows) live in
 * COMPLIANCE_FIXTURE_PRODUCT_REPORTING below.
 *
 * AUTHORING NOTE: storyboard and lesson-plan authors MUST NOT reference the
 * fixture IDs (seed_mb_display_q2, seed_mb_video_q1, seed_mb_broadcast_q4) in
 * criterion text or criterion IDs — only in exercise scaffolds. Embedding a
 * fixture ID in a criterion string means that renaming a fixture would
 * silently break recertification triggers without surfacing as a criterion-ID
 * drift.
 *
 * Two buys cover the two primary B3 lesson states, and a third gives S1 a
 * broadcast buy whose audience is still maturing:
 *  - seed_mb_display_q2: active, partial delivery (default status filter);
 *    supports geo and device_type breakdowns
 *  - seed_mb_video_q1: completed, 100% delivery (requires status_filter: ['completed'])
 *  - seed_mb_broadcast_q4: completed linear TV flight whose last spots aired
 *    five days ago, so delivery reports the provisional C3 window
 *    (is_final: false) against a C7 guarantee (requires status_filter:
 *    ['completed'] or its ID)
 *
 * Dates are recomputed on each call so elapsed fractions remain realistic
 * across server restarts.
 */
export function getComplianceMediaBuys(): MediaBuyState[] {
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  const daysAgo = (n: number) => iso(now - n * 864e5);
  const daysOut = (n: number) => iso(now + n * 864e5);

  const displayPackage: PackageState = {
    packageId: 'seed_pkg_display_q2_a',
    productId: 'seed_product_display',
    pricingOptionId: 'seed_po_display_cpm',
    budget: 50000,
    paused: false,
    startTime: daysAgo(14),
    endTime: daysOut(44),
    creativeAssignments: ['campaign_hero_video'],
  };

  const socialPackage: PackageState = {
    packageId: 'seed_pkg_display_q2_b',
    productId: 'seed_product_social',
    pricingOptionId: 'seed_po_social_cpm',
    budget: 25000,
    paused: false,
    startTime: daysAgo(14),
    endTime: daysOut(44),
    creativeAssignments: ['campaign_hero_video'],
  };

  const videoPackage: PackageState = {
    packageId: 'seed_pkg_video_q1_a',
    productId: 'seed_product_video',
    pricingOptionId: 'seed_po_video_cpm',
    budget: 75000,
    paused: false,
    startTime: daysAgo(90),
    endTime: daysAgo(30),
    creativeAssignments: ['campaign_hero_video'],
    optimizationGoals: [{ kind: 'metric', metric: 'reach', reach_unit: 'devices' }],
  };

  const broadcastPackage: PackageState = {
    packageId: 'seed_pkg_broadcast_q4_a',
    productId: BROADCAST_FIXTURE_PRODUCT_ID,
    pricingOptionId: 'seed_po_linear_tv_cpm',
    budget: BROADCAST_FIXTURE_BUDGET,
    paused: false,
    startTime: daysAgo(12),
    endTime: daysAgo(5),
    creativeAssignments: ['campaign_hero_video'],
    agencyEstimateNumber: 'EST-2026-0412',
    // Billing settles on the C7 window; earlier windows are provisional reads.
    measurementTerms: {
      billing_measurement: {
        vendor: { domain: 'summit-measurement.example' },
        measurement_window: 'c7',
        max_variance_percent: 10,
      },
    },
  };

  const activeBrand: AccountRef = { account_id: 'demo', brand: { domain: 'demo.example.com' } };

  return [
    {
      mediaBuyId: 'seed_mb_display_q2',
      accountRef: activeBrand,
      brandRef: { domain: 'demo.example.com' },
      status: 'active',
      currency: 'USD',
      packages: [displayPackage, socialPackage],
      startTime: daysAgo(14),
      endTime: daysOut(44),
      revision: 1,
      confirmedAt: daysAgo(15),
      createdAt: daysAgo(15),
      updatedAt: daysAgo(14),
      history: [],
    },
    {
      mediaBuyId: 'seed_mb_video_q1',
      accountRef: activeBrand,
      brandRef: { domain: 'demo.example.com' },
      status: 'completed',
      currency: 'USD',
      packages: [videoPackage],
      startTime: daysAgo(90),
      endTime: daysAgo(30),
      revision: 2,
      confirmedAt: daysAgo(91),
      createdAt: daysAgo(91),
      updatedAt: daysAgo(30),
      history: [],
    },
    {
      mediaBuyId: BROADCAST_FIXTURE_MEDIA_BUY_ID,
      accountRef: activeBrand,
      brandRef: { domain: 'demo.example.com' },
      status: 'completed',
      currency: 'USD',
      packages: [broadcastPackage],
      startTime: daysAgo(12),
      endTime: daysAgo(5),
      revision: 1,
      confirmedAt: daysAgo(20),
      createdAt: daysAgo(20),
      updatedAt: daysAgo(5),
      history: [],
    },
  ];
}

export function getComplianceMediaBuy(id: string): MediaBuyState | undefined {
  return getComplianceMediaBuys().find(mb => mb.mediaBuyId === id);
}

/**
 * Default delivery state for read-through compliance fixtures that report
 * something other than elapsed-time pacing. Fixtures live outside every
 * session, so comply_test_controller cannot simulate delivery on them.
 *
 * The broadcast flight closed five days ago. Live and C3 reads are in for
 * every airing; C7 DVR accumulation for the last airings closes seven days
 * after air and lands a day later, so the package reports the provisional
 * C3 window at 87% of the planned audience. That shortfall is maturation by
 * design, not under-delivery: billing settles on C7.
 *
 * A dated read reports the share of the flight inside [start, end), spread
 * evenly across the flight; a period outside the flight reports nothing.
 */
export function getComplianceDeliverySimulation(
  mediaBuyId: string,
  period?: { start: Date; end: Date },
): ComplyDeliveryAccumulator | undefined {
  if (mediaBuyId !== BROADCAST_FIXTURE_MEDIA_BUY_ID) return undefined;
  const fixture = getComplianceMediaBuy(mediaBuyId);
  if (!fixture) return undefined;
  const flightStart = Date.parse(fixture.startTime);
  const flightEnd = Date.parse(fixture.endTime);
  const overlap = period
    ? Math.max(0, Math.min(period.end.getTime(), flightEnd) - Math.max(period.start.getTime(), flightStart))
    : flightEnd - flightStart;
  const share = overlap / (flightEnd - flightStart);
  // At the fixture's $10 CPM the budget plans 12,000,000 impressions.
  const c3Spend = Math.round(BROADCAST_FIXTURE_BUDGET * 0.87 * share * 100) / 100;
  return {
    impressions: Math.round(c3Spend * 100),
    clicks: 0,
    plays: Math.round(48 * share),
    reportedSpend: { amount: c3Spend, currency: 'USD' },
    conversions: 0,
    measurementWindow: 'c3',
    isFinal: false,
  };
}

export interface ComplianceFixtureProductReporting {
  channels: string[];
  coverageCountries: string[];
  reportingCapabilities: Record<string, unknown>;
}

const SCREEN_FIXTURE_REPORTING = {
  supports_geo_breakdown: TRAINING_GEO_BREAKDOWN_SUPPORT,
  supports_device_type_breakdown: true,
};

/** Reporting facts for the compliance fixtures' internal product labels. */
const COMPLIANCE_FIXTURE_PRODUCT_REPORTING: Readonly<Record<string, ComplianceFixtureProductReporting>> = {
  seed_product_display: { channels: ['display'], coverageCountries: ['US'], reportingCapabilities: SCREEN_FIXTURE_REPORTING },
  seed_product_social: { channels: ['social'], coverageCountries: ['US'], reportingCapabilities: SCREEN_FIXTURE_REPORTING },
  seed_product_video: { channels: ['olv', 'ctv'], coverageCountries: ['US'], reportingCapabilities: SCREEN_FIXTURE_REPORTING },
  [BROADCAST_FIXTURE_PRODUCT_ID]: {
    channels: ['linear_tv'],
    coverageCountries: ['US'],
    reportingCapabilities: {
      supports_geo_breakdown: { country: true, metro: { nielsen_dma: true } },
      measurement_windows: [
        { window_id: 'live', description: 'Live viewing only', duration_days: 0, expected_availability_days: 1, is_guarantee_basis: false },
        { window_id: 'c3', description: 'Live plus 3 days of time-shifted viewing', duration_days: 3, expected_availability_days: 4, is_guarantee_basis: false },
        { window_id: 'c7', description: 'Live plus 7 days of time-shifted viewing', duration_days: 7, expected_availability_days: 8, is_guarantee_basis: true },
      ],
    },
  },
};

export function getComplianceFixtureProductReporting(productId: string): ComplianceFixtureProductReporting | undefined {
  const reporting = COMPLIANCE_FIXTURE_PRODUCT_REPORTING[productId];
  return reporting && structuredClone(reporting);
}

/**
 * Serialize a SessionState via the SDK's `structuredSerialize` (tagged
 * envelopes for Map/Date). Returns a JSON-safe Record.
 */
function serializeSession(session: SessionState): Record<string, unknown> {
  const localFixtures = projectedFixtureMaps.get(session);
  const proposalContext = session.lastGetProductsContext;
  const proposalProductIds = new Set(
    (proposalContext?.proposals ?? []).flatMap(proposal =>
      proposal.allocations.map(allocation => allocation.product_id),
    ),
  );
  const proposalProducts = (proposalContext?.products ?? []).filter(product =>
    proposalProductIds.has(product.product_id),
  );
  const persisted = {
    ...session,
    ...(localFixtures && {
      complyExtensions: {
        ...session.complyExtensions,
        ...localFixtures,
      },
    }),
    // Persist only the immutable product snapshots that support session-
    // specific proposals. Ordinary catalog results remain deterministic and
    // are re-derived, while controller-seeded proposal inputs survive the
    // request boundary required by account-less compact refinement.
    lastGetProductsContext: proposalContext?.proposals?.length
      ? {
          proposals: proposalContext.proposals,
          ...(proposalProducts.length > 0 && { products: proposalProducts }),
        }
      : undefined,
  };
  return structuredSerialize(persisted) as Record<string, unknown>;
}

/**
 * Hydrate a stored doc back into a SessionState.
 *
 * Security invariant (per #2283 security review): `structuredDeserialize`
 * walks untrusted JSONB via `Object.entries` and can reconstitute a Map
 * whose entries include a "constructor" or "__proto__" key. Those are safe
 * on Map lookups (`.get(k)` returns the stored value, not Object.prototype)
 * — but only as long as handlers never spread raw request payloads into
 * session state. A handler that does `session.propertyLists.set(id, req)`
 * verbatim would re-open the vector. Every existing handler builds
 * PropertyListState/MediaBuyState/etc field-by-field from validated
 * primitives, not raw spread. Maintainers: keep it that way.
 *
 * Map-field safety: each `SessionState` Map gets an explicit `asMap(...)`
 * override below. If you add a new Map field to `SessionState`, add a
 * matching line here or it will hydrate as a raw envelope object.
 */
function deserializeSession(data: Record<string, unknown>): SessionState {
  const hydrated = structuredDeserialize(data) as Partial<SessionState> & { lastGetProductsContext?: unknown };
  const fresh = createSession();
  const asMap = <V>(v: unknown, fallback: Map<string, V>): Map<string, V> =>
    v instanceof Map ? (v as Map<string, V>) : fallback;
  const hydratedComply = (hydrated.complyExtensions ?? {}) as Partial<SessionState['complyExtensions']>;
  return {
    ...fresh,
    ...hydrated,
    agentNotificationConfigs: asMap(hydrated.agentNotificationConfigs, fresh.agentNotificationConfigs),
    principalConfigurations: asMap(hydrated.principalConfigurations, fresh.principalConfigurations),
    mediaBuys: asMap(hydrated.mediaBuys, fresh.mediaBuys),
    creatives: asMap(hydrated.creatives, fresh.creatives),
    signalActivations: asMap(hydrated.signalActivations, fresh.signalActivations),
    governancePlans: asMap(hydrated.governancePlans, fresh.governancePlans),
    governanceChecks: asMap(hydrated.governanceChecks, fresh.governanceChecks),
    governanceOutcomes: asMap(hydrated.governanceOutcomes, fresh.governanceOutcomes),
    governanceAdjustments: asMap(hydrated.governanceAdjustments, fresh.governanceAdjustments),
    propertyLists: asMap(hydrated.propertyLists, fresh.propertyLists),
    propertyListCache: asMap(hydrated.propertyListCache, fresh.propertyListCache),
    collectionLists: asMap(hydrated.collectionLists, fresh.collectionLists),
    contentStandards: asMap(hydrated.contentStandards, fresh.contentStandards),
    rightsGrants: asMap(hydrated.rightsGrants, fresh.rightsGrants),
    negotiatedPricingOptions: asMap(hydrated.negotiatedPricingOptions, fresh.negotiatedPricingOptions),
    configuredProducts: asMap(hydrated.configuredProducts, fresh.configuredProducts),
    configuredProductTargeting: asMap(
      hydrated.configuredProductTargeting,
      fresh.configuredProductTargeting,
    ),
    configuredProductOwners: asMap(
      hydrated.configuredProductOwners,
      fresh.configuredProductOwners,
    ),
    proposalLifecycleLinks: asMap(hydrated.proposalLifecycleLinks, fresh.proposalLifecycleLinks),
    proposalRefinementRecords: asMap(hydrated.proposalRefinementRecords, fresh.proposalRefinementRecords),
    buildVariantTargets: asMap(hydrated.buildVariantTargets, fresh.buildVariantTargets),
    buildVariantGovernance: asMap(hydrated.buildVariantGovernance, fresh.buildVariantGovernance),
    usageRecords: Array.isArray(hydrated.usageRecords) ? hydrated.usageRecords : [],
    complyExtensions: {
      accountStatuses: asMap(hydratedComply.accountStatuses, fresh.complyExtensions.accountStatuses),
      siSessions: asMap(hydratedComply.siSessions, fresh.complyExtensions.siSessions),
      forcedCreativeTerminalStates: asMap(hydratedComply.forcedCreativeTerminalStates, fresh.complyExtensions.forcedCreativeTerminalStates),
      forcedMediaBuyTerminalStates: asMap(hydratedComply.forcedMediaBuyTerminalStates, fresh.complyExtensions.forcedMediaBuyTerminalStates),
      deliverySimulations: asMap(hydratedComply.deliverySimulations, fresh.complyExtensions.deliverySimulations),
      budgetSimulations: asMap(hydratedComply.budgetSimulations, fresh.complyExtensions.budgetSimulations),
      seededProducts: asMap(hydratedComply.seededProducts, fresh.complyExtensions.seededProducts),
      seededProductAvailability: asMap(hydratedComply.seededProductAvailability, fresh.complyExtensions.seededProductAvailability),
      seededPricingOptions: asMap(hydratedComply.seededPricingOptions, fresh.complyExtensions.seededPricingOptions),
      seededCreativeFormats: asMap(hydratedComply.seededCreativeFormats, fresh.complyExtensions.seededCreativeFormats),
      seededMeasurementCatalogs: asMap(hydratedComply.seededMeasurementCatalogs, fresh.complyExtensions.seededMeasurementCatalogs),
      provenanceAuditObservations: asMap(hydratedComply.provenanceAuditObservations, fresh.complyExtensions.provenanceAuditObservations),
      forcedCreateMediaBuyArm: hydratedComply.forcedCreateMediaBuyArm,
      forcedMediaBuyHold: hydratedComply.forcedMediaBuyHold,
      forcedGetSignalsArm: hydratedComply.forcedGetSignalsArm,
      forcedGetProductsArm: hydratedComply.forcedGetProductsArm,
      forcedGetProductsRejections: asMap(hydratedComply.forcedGetProductsRejections, fresh.complyExtensions.forcedGetProductsRejections),
      forcedUpstreamUnavailable: hydratedComply.forcedUpstreamUnavailable,
    },
    lastGetProductsContext: (hydrated.lastGetProductsContext as SessionState['lastGetProductsContext']) ?? undefined,
    createdAt: hydrated.createdAt instanceof Date ? hydrated.createdAt : fresh.createdAt,
    lastAccessedAt: hydrated.lastAccessedAt instanceof Date ? hydrated.lastAccessedAt : fresh.lastAccessedAt,
  };
}

// ── Public session API (async) ───────────────────────────────────

/**
 * Get or create a session for the given key.
 *
 * Within a single request (wrapped by runWithSessionContext), the same
 * SessionState object is returned on repeat calls, letting handlers mutate
 * freely. Mutations are persisted at end of request by flushDirtySessions().
 *
 * Between requests, a fresh read from the store happens, so different Fly
 * machines see each other's writes.
 */
export async function getSession(key: string, controllerFixtureSessionKey?: string): Promise<SessionState> {
  const ctx = requestCtx.getStore();
  if (ctx) {
    const cached = ctx.sessions.get(key);
    if (cached) return cached;
  }

  let storedShape: Record<string, unknown> | null;
  let sharedFixtureShape: Record<string, unknown> | null = null;
  try {
    const store = getStore();
    storedShape = await store.get<Record<string, unknown>>(SESSIONS_COLLECTION, key);

    // Callers may opt into one exact, principal-bound controller fixture
    // session after validating the target is an authorized sandbox account.
    // Only the explicitly tagged fixture maps are projected; no account state,
    // proposals, media buys, or force directives cross the boundary.
    if (controllerFixtureSessionKey && controllerFixtureSessionKey !== key) {
      const cached = ctx?.sessions.get(controllerFixtureSessionKey);
      sharedFixtureShape = cached
        ? serializeSession(cached)
        : await store.get<Record<string, unknown>>(
          SESSIONS_COLLECTION,
          controllerFixtureSessionKey,
        );
    }
  } catch (err) {
    // Never turn an unavailable durable store into an apparent cache miss.
    // Creating and later flushing a fresh session here could overwrite the
    // caller's existing resources after a transient Postgres read failure.
    logger.error({ err, key }, 'Failed to load training-agent session');
    throw new Error(SESSION_STORE_UNAVAILABLE_MESSAGE, { cause: err });
  }

  // Only an authoritative missing-row result creates a fresh session.
  const session = storedShape ? deserializeSession(storedShape) : createSession();
  if (sharedFixtureShape) {
    const shared = deserializeSession(sharedFixtureShape).complyExtensions;
    const local = session.complyExtensions;
    projectedFixtureMaps.set(session, {
      seededProducts: local.seededProducts,
      seededProductAvailability: local.seededProductAvailability,
      seededPricingOptions: local.seededPricingOptions,
      seededMeasurementCatalogs: local.seededMeasurementCatalogs,
    });
    local.seededProducts = new Map([...shared.seededProducts, ...local.seededProducts]);
    local.seededProductAvailability = new Map([
      ...shared.seededProductAvailability,
      ...local.seededProductAvailability,
    ]);
    local.seededPricingOptions = new Map([
      ...shared.seededPricingOptions,
      ...local.seededPricingOptions,
    ]);
    local.seededMeasurementCatalogs = new Map([
      ...shared.seededMeasurementCatalogs,
      ...local.seededMeasurementCatalogs,
    ]);
  }
  session.lastAccessedAt = new Date();
  trackInMemorySessionKey(key);

  if (ctx) {
    ctx.sessions.set(key, session);
    // Snapshot the round-trip shape (serialize after deserialize) so any
    // normalization done by (de)serialize doesn't register as a mutation.
    // stableStringify drops lastAccessedAt so "touch-only" reads don't flush.
    ctx.snapshots.set(key, stableStringify(serializeSession(session)));
  }
  return session;
}

/** Return an already-authoritatively-loaded session for synchronous policy
 * checks. Security-sensitive callers must not interpret a missing cache entry
 * as an empty durable record. */
export function getCachedSession(key: string): SessionState | undefined {
  return requestCtx.getStore()?.sessions.get(key);
}

/** Read a session that already exists, for authentication. Unlike getSession
 * it never creates, caches, or tracks a session, so a key taken from a
 * presented credential cannot leave state behind. Returns null when absent;
 * a store failure throws. */
export async function readExistingSession(key: string): Promise<SessionState | null> {
  const cached = requestCtx.getStore()?.sessions.get(key);
  if (cached) return cached;
  const stored = await getStore().get<Record<string, unknown>>(SESSIONS_COLLECTION, key);
  return stored ? deserializeSession(stored) : null;
}

// ── Property list reference index ─────────────────────────────────
//
// A property list's reference token is opaque, so the governance tenant finds
// its list through this index, kept in the same durable store as the sessions
// so every machine resolves it. Rows are keyed by SHA-256 of the token, never
// the token itself. A row only locates a list: resolution also requires the
// token to equal the one stored on that list, so a stale row resolves nothing.
// Rows are removed with their list (delete_property_list), with their session
// (clearSession, which reset_state uses), and by the expiry sweep.

/** Index key for a reference token, and the form stored on its list.
 * Tokens carry 256 random bits, so an unkeyed hash cannot be inverted or
 * guessed. */
export function propertyListReferenceTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface PropertyListReferenceIndexEntry {
  sessionKey: string;
  listId: string;
}

export async function putPropertyListReferenceIndex(
  tokenHash: string,
  entry: PropertyListReferenceIndexEntry,
): Promise<void> {
  await getStore().put(PROPERTY_LIST_REFERENCES_COLLECTION, tokenHash, {
    session_key: entry.sessionKey,
    list_id: entry.listId,
  });
}

export async function getPropertyListReferenceIndex(tokenHash: string): Promise<PropertyListReferenceIndexEntry | null> {
  const row = await getStore().get<Record<string, unknown>>(PROPERTY_LIST_REFERENCES_COLLECTION, tokenHash);
  if (!row || typeof row.session_key !== 'string' || typeof row.list_id !== 'string') return null;
  return { sessionKey: row.session_key, listId: row.list_id };
}

export async function deletePropertyListReferenceIndex(tokenHash: string): Promise<void> {
  await getStore().delete(PROPERTY_LIST_REFERENCES_COLLECTION, tokenHash);
}

/** Remove the index rows of every list a session holds (the session is being cleared). */
async function deletePropertyListReferencesOf(session: SessionState | null | undefined): Promise<void> {
  if (!session) return;
  for (const list of session.propertyLists.values()) {
    if (typeof list.authTokenHash === 'string' && list.authTokenHash) {
      await deletePropertyListReferenceIndex(list.authTokenHash);
    }
  }
}


const MAX_DOMAIN_LEN = 253; // RFC 1035 max hostname length
const MAX_ACCOUNT_ID_LEN = 128;
const SAFE_DOMAIN_RE = /^[a-z0-9.-]+$/i;
const SAFE_ACCOUNT_ID_RE = /^[a-zA-Z0-9._-]+$/;

function safeKey(value: string | undefined, max: number, pattern: RegExp): string | null {
  if (!value || value.length === 0 || value.length > max) return null;
  if (!pattern.test(value)) return null;
  return value;
}

function principalDigest(principal: string): string {
  return createHash('sha256').update(principal).digest('hex');
}

/** Public/demo static keys all address the same non-production sandbox. */
export function controllerFixturePrincipal(principal: string | undefined): string | undefined {
  return principal?.startsWith('static:') ? 'static:sandbox-fixtures' : principal;
}

function principalScopedOpenKey(principal: string, scope: string): string {
  const prefix = `open:p:${principalDigest(principal)}:`;
  const candidate = `${prefix}${scope}`;
  // The SDK state store caps IDs at 256 characters. Preserve readable scopes
  // when possible and hash only the canonical scope when a maximal pair of
  // domains (or an opaque seller account id) would exceed that limit.
  if (candidate.length <= 256 && /^[A-Za-z0-9_.\-:]+$/.test(candidate)) return candidate;
  return `${prefix}h:${createHash('sha256').update(scope).digest('hex')}`;
}

function canonicalOpenKey(scope: string, preferred?: string): string {
  const candidate = preferred ?? `open:${scope}`;
  if (candidate.length <= 256 && /^[A-Za-z0-9_.\-:]+$/.test(candidate)) return candidate;
  return `open:h:${createHash('sha256').update(scope).digest('hex')}`;
}

const trustedSessionPartitionHint = Symbol('trustedSessionPartitionHint');

/**
 * Maps a seller-assigned account_id to the natural AccountRef of the account
 * it names, within one principal's accounts. Routes that declare
 * `account.stable_account_id` run requests inside `runWithAccountIdAliasScope`
 * so `{ account_id }` and the natural key reach the same stored state.
 * account-handlers.ts registers the resolver (it owns the account store).
 * Outside a scope (legacy, strict, and frozen 3.0 routes), or when the
 * resolver returns undefined, the id keeps its opaque `a:` partition.
 */
export type AccountIdAliasResolver = (accountId: string, principal: string) => AccountRef | undefined;

let accountIdAliasResolver: AccountIdAliasResolver | undefined;

export function setAccountIdAliasResolver(resolver: AccountIdAliasResolver | undefined): void {
  accountIdAliasResolver = resolver;
}

const accountIdAliasScope = new AsyncLocalStorage<{ principal: string }>();

/** Run `fn` with account_id aliasing enabled for the authenticated principal. */
export function runWithAccountIdAliasScope<T>(principal: string, fn: () => T): T {
  return accountIdAliasScope.run({ principal }, fn);
}

function accountIdAlias(accountId: string): AccountRef | undefined {
  const scope = accountIdAliasScope.getStore();
  return scope ? accountIdAliasResolver?.(accountId, scope.principal) : undefined;
}

/** Attach a framework-derived storage hint without changing the AccountRef the
 * business layer receives. The WeakMap prevents callers from forging the hint
 * through wire input and avoids persisting transport-only partition metadata. */
export function registerSharedPublicBrandPartition<T extends object>(
  args: T,
  brandDomain: string,
): T {
  Object.defineProperty(args, trustedSessionPartitionHint, {
    configurable: false,
    enumerable: true,
    writable: false,
    value: { sharedPublicBrandDomain: brandDomain.toLowerCase() },
  });
  return args;
}

/** Derive a session key from the request context.
 *
 * Rejects malformed domain/account_id values — they become part of a Postgres
 * primary key, so we bound length and restrict charset to prevent bloating
 * the adcp_state table with arbitrary caller-supplied data.
 *
 * Open mode preference order: brand.domain (when present) > account.account_id
 * > plans[0].brand.domain > 'default'. Brand-domain-first matches what the
 * @adcp/sdk storyboard runner injects via `applyBrandInvariant` on every
 * request — so a chain like `create_media_buy(account.account_id+brand)`
 * → `get_media_buys(brand only)` stays in one session instead of writing
 * to `open:<account_id>` and then reading from `open:<brand.domain>`.
 *
 * plans[0].brand.domain is a last-resort fallback for `sync_plans` calls that
 * carry brand identity inside the plans array rather than at the top level —
 * the sync-plans-request schema defines `brand` on each plan and forbids
 * `account` inside plan items. Callers should still prefer top-level `brand`
 * or `account.brand` when possible; this exists so existing governance
 * storyboards don't land in `open:default`. Mixed-brand `plans` batches
 * collapse to the first plan's brand, which is fine for training-agent
 * semantics (single-tenant per session).
 *
 * Sandbox-style storyboards mix the two shapes across steps; production
 * sellers that key by account_id should run outside this codepath (or set
 * the spec's `account` invariant on every step).
 */
export function sessionKeyFromArgs(
  args: { account?: AccountRef; brand?: BrandRef; plans?: unknown; accounts?: unknown },
  mode: 'open' | 'training',
  userId?: string,
  moduleId?: string,
  principal?: string,
): string {
  if (mode === 'training' && userId) {
    const safeUser = safeKey(userId, 128, SAFE_ACCOUNT_ID_RE) ?? 'default';
    const safeModule = safeKey(moduleId, 128, SAFE_ACCOUNT_ID_RE) ?? 'default';
    return `training:${safeUser}:${safeModule}`;
  }
  const account = args.account;
  if (account !== undefined) {
    try {
      const canonical = canonicalizeAccountRef(account);
      if (canonical.kind === 'account_id') {
        // One account, one partition: key a known account_id exactly as its
        // natural key. The spread keeps the trusted partition hint symbol.
        const alias = accountIdAlias(canonical.account_id);
        if (alias) {
          return sessionKeyFromArgs({ ...args, account: alias }, mode, userId, moduleId, principal);
        }
      }
      const scope = accountScopeFromRef(account);
      // The symbol is framework-owned, cannot be forged by JSON input, and is
      // intentionally enumerable so the ordinary handler argument spreads
      // retain it until storage partitioning occurs.
      const partitionHint = (args as typeof args & {
        [trustedSessionPartitionHint]?: { sharedPublicBrandDomain: string };
      })[trustedSessionPartitionHint];
      if (principal) return principalScopedOpenKey(principal, scope);
      if (canonical.kind === 'account_id') {
        return canonicalOpenKey(scope);
      }
      if (partitionHint?.sharedPublicBrandDomain === canonical.brand.domain.toLowerCase()) {
        return canonicalOpenKey(scope, `open:${canonical.brand.domain.toLowerCase()}`);
      }
      if (
        canonical.brand.brand_id === undefined
        && canonical.operator === canonical.brand.domain
        && canonical.sandbox === false
      ) {
        return canonicalOpenKey(scope, `open:${canonical.brand.domain}`);
      }
      return canonicalOpenKey(scope);
    } catch (error) {
      if (principal) throw error;
      // Legacy training fixtures predate AccountRef and may carry only a
      // brand, or combine account_id with the storyboard brand invariant.
      // Production dispatch validates get_products before reaching here.
    }
  }
  // Dispatcher paths that opt into authenticated scoping also partition
  // brand/plans fallbacks. Callers without a principal retain legacy keys.
  if (principal) {
    const fallbackDomain = args.brand?.domain
      ?? (Array.isArray(args.plans) && args.plans.length > 0
        ? (args.plans[0] as { brand?: BrandRef } | undefined)?.brand?.domain
        : undefined)
      ?? (Array.isArray(args.accounts) && args.accounts.length > 0
        ? ((args.accounts[0] as { brand?: BrandRef; account?: AccountRef } | undefined)?.brand?.domain
          ?? (args.accounts[0] as { account?: AccountRef } | undefined)?.account?.brand?.domain)
        : undefined);
    const safeFallback = safeKey(fallbackDomain, MAX_DOMAIN_LEN, SAFE_DOMAIN_RE);
    if (safeFallback) {
      return principalScopedOpenKey(principal, `b:${safeFallback.toLowerCase()}`);
    }
    if (fallbackDomain) {
      logger.debug({ domain: fallbackDomain }, 'Rejected fallback brand.domain as session key; falling back');
    }
    return principalScopedOpenKey(principal, 'default');
  }
  const domain = account?.brand?.domain ?? args.brand?.domain;
  const safeDomain = safeKey(domain, MAX_DOMAIN_LEN, SAFE_DOMAIN_RE);
  if (safeDomain) {
    // DNS is case-insensitive — normalise so Example.com and example.com share a session.
    return `open:${safeDomain.toLowerCase()}`;
  }
  if (domain && !safeDomain) {
    logger.debug({ domain }, 'Rejected brand.domain as session key; falling back');
  }
  if (account?.account_id) {
    const safe = safeKey(account.account_id, MAX_ACCOUNT_ID_LEN, SAFE_ACCOUNT_ID_RE);
    if (safe) return `open:${safe}`;
  }
  if (Array.isArray(args.plans) && args.plans.length > 0) {
    const first = args.plans[0] as { brand?: BrandRef } | undefined;
    const planDomain = first?.brand?.domain;
    const safePlanDomain = safeKey(planDomain, MAX_DOMAIN_LEN, SAFE_DOMAIN_RE);
    if (safePlanDomain) return `open:${safePlanDomain.toLowerCase()}`;
    if (planDomain && !safePlanDomain) {
      logger.debug({ domain: planDomain }, 'Rejected plans[0].brand.domain as session key; falling back');
    }
  }
  if (Array.isArray(args.accounts) && args.accounts.length > 0) {
    const first = args.accounts[0] as { brand?: BrandRef; account?: AccountRef } | undefined;
    const accountDomain = first?.brand?.domain ?? first?.account?.brand?.domain;
    const safeAccountDomain = safeKey(accountDomain, MAX_DOMAIN_LEN, SAFE_DOMAIN_RE);
    if (safeAccountDomain) return `open:${safeAccountDomain.toLowerCase()}`;
    if (accountDomain && !safeAccountDomain) {
      logger.debug({ domain: accountDomain }, 'Rejected accounts[0].brand.domain as session key; falling back');
    }
  }
  return 'open:default';
}

/** Canonical account partition for get_products proposal and replay state. */
export function getProductsSessionKeyFromArgs(
  args: { account?: AccountRef; brand?: BrandRef },
  mode: 'open' | 'training',
  userId?: string,
  moduleId?: string,
): string {
  return sessionKeyFromArgs(args, mode, userId, moduleId);
}

// ── TTL cleanup ──────────────────────────────────────────────────

let cleanupTimer: ReturnType<typeof setInterval> | null = null;

/** Exact cutoff used by the strict `<` cleanup query. */
export function sessionRetentionCutoff(nowMs = Date.now()): Date {
  return new Date(nowMs - SESSION_RETENTION_MS);
}

/** Preserve accepted business state while its private reporting destination is
 * authorized. The replay TTL alone is shorter than a full post-install UTC
 * day plus its delivery SLA. Revocation releases the session to normal GC;
 * read-only requests still never extend updated_at. */
export async function cleanupExpiredSessions(): Promise<number> {
  // Authorization remains authoritative when delivery is paused or the
  // configured canary principal changes. Older stores can lack this schema.
  const { rows } = await getPool().query<{ reporting_grants: string | null }>(
    'SELECT to_regclass($1)::text AS reporting_grants',
    [`${TRAINING_REPORTING_SCHEMA}.host_grants`],
  );
  if (rows.length !== 1 || (rows[0].reporting_grants !== null && typeof rows[0].reporting_grants !== 'string')) {
    throw new Error(SESSION_STORE_UNAVAILABLE_MESSAGE);
  }
  const reportingProtection = rows[0]?.reporting_grants ? `
    AND NOT EXISTS (
      SELECT 1
        FROM ${TRAINING_REPORTING_SCHEMA}.host_accounts binding
        JOIN ${TRAINING_REPORTING_SCHEMA}.host_grants destination_grant
          ON destination_grant.account_id = binding.account_id
         AND destination_grant.destination_ref = binding.destination_ref
        JOIN ${TRAINING_REPORTING_SCHEMA}.adcp_reporting_destination_authorizations auth
          ON auth.account_id = destination_grant.account_id
         AND auth.destination_ref = destination_grant.destination_ref
         AND auth.generation = destination_grant.generation
       WHERE auth.revoked_at IS NULL
         AND stored_session.data->'mediaBuys'->>'__adcpType' = 'Map'
         AND EXISTS (
           SELECT 1 FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(stored_session.data->'mediaBuys'->'entries') = 'array'
               THEN stored_session.data->'mediaBuys'->'entries' ELSE '[]'::jsonb END
           ) AS buy_entry(value)
           WHERE binding.media_buy_ids ? (buy_entry.value->>0)
             AND buy_entry.value->>0 = buy_entry.value->1->>'mediaBuyId'
         )
    )` : '';
  const { rowCount } = await getPool().query(
    `DELETE FROM adcp_state stored_session WHERE collection = $1 AND updated_at < $2${reportingProtection}`,
    [SESSIONS_COLLECTION, sessionRetentionCutoff()],
  );
  // Reference index rows resolve nothing unless their session still holds
  // their list under the same token hash (the row id). Drop the rest: rows
  // whose session expired or was cleared, whose list was deleted, or whose
  // list no longer carries that token.
  await getPool().query(
    `DELETE FROM adcp_state ref
      WHERE ref.collection = $1
        AND NOT EXISTS (
          SELECT 1 FROM adcp_state stored_session
           WHERE stored_session.collection = $2
             AND stored_session.id = ref.data->>'session_key'
             AND jsonb_typeof(stored_session.data->'propertyLists'->'entries') = 'array'
             AND EXISTS (
               SELECT 1 FROM jsonb_array_elements(stored_session.data->'propertyLists'->'entries') AS list_entry(value)
                WHERE list_entry.value->>0 = ref.data->>'list_id'
                  AND list_entry.value->1->>'authTokenHash' = ref.id
             )
        )`,
    [PROPERTY_LIST_REFERENCES_COLLECTION, SESSIONS_COLLECTION],
  );
  return rowCount ?? 0;
}

/** Start the TTL cleanup interval. Deletes stale sessions from the store. */
export function startSessionCleanup(): void {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(async () => {
    try {
      if (isDatabaseInitialized()) {
        const deleted = await cleanupExpiredSessions();
        if (deleted > 0) {
          logger.info({ deleted }, 'Cleaned up expired training-agent sessions');
        }
        const taskDeleted = await cleanupExpiredTasks(getPool());
        if (taskDeleted > 0) {
          logger.info({ deleted: taskDeleted }, 'Cleaned up expired MCP tasks');
        }
        const idempDeleted = await cleanupExpiredIdempotency(getPool());
        if (idempDeleted > 0) {
          logger.info({ deleted: idempDeleted }, 'Cleaned up expired idempotency entries');
        }
      }
    } catch (err) {
      logger.warn({ err }, 'Session/task cleanup failed');
    }
  }, CLEANUP_INTERVAL_MS);
  if (cleanupTimer.unref) cleanupTimer.unref();
}

export function stopSessionCleanup(): void {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
}

/**
 * Search every persisted session for the first one that matches a
 * predicate. Tools whose published input schema omits `account` (SDK
 * auto-generated schemas for log_event, provide_performance_feedback,
 * report_plan_outcome, etc.) land on `open:default` while earlier
 * writes by sync_event_sources / create_media_buy / sync_plans went to
 * `open:<brand.domain>`. This helper lets handlers keep their primary
 * session lookup and fall back to a cross-session scan.
 *
 * Iterates the per-request cache first (fresh writes), then the
 * persisted store (listed in pages of 100).
 */
export async function findSessionMatching(predicate: (s: SessionState) => boolean): Promise<SessionState | null> {
  const ctx = requestCtx.getStore();
  if (ctx) {
    for (const session of ctx.sessions.values()) {
      if (predicate(session)) return session;
    }
  }
  try {
    if (isDatabaseInitialized()) {
      // The generic SDK list API intentionally omits document IDs. Query the
      // training store directly so legacy/pre-deploy rows remain attachable
      // to RequestSessionCtx and mutations are durably flushed. Keyset paging
      // avoids the old first-100-sessions blind spot.
      let afterId = '';
      for (;;) {
        const { rows } = await getPool().query<{ id: string; data: Record<string, unknown> }>(
          `SELECT id, data
             FROM adcp_state
            WHERE collection = $1 AND id > $2
            ORDER BY id
            LIMIT 100`,
          [SESSIONS_COLLECTION, afterId],
        );
        for (const row of rows) {
          if (predicate(deserializeSession(row.data))) return getSession(row.id);
        }
        if (rows.length < 100) break;
        afterId = rows[rows.length - 1].id;
      }
      return null;
    }

    // In-memory/custom stores are process-local in the training agent. Track
    // every key opened through getSession so lookups keep the real key and are
    // never performed on a detached deserialized copy.
    for (const key of [...knownSessionKeys]) {
      const session = await getSession(key);
      if (predicate(session)) return session;
    }
  } catch (err) {
    logger.warn({ err }, 'findSessionMatching: keyed session scan failed');
  }
  return null;
}

/** Search every persisted session and return all matches. Unlike
 * `findSessionMatching`, this is intended for fan-out mutations such as
 * propagating an impairment to every authorized dependent media buy. Results
 * are attached to the current request context so later dirty-session flushing
 * persists each mutation under its real store key. A scan/load failure is
 * propagated: callers must not mutate a partial result set and report success. */
export async function findSessionsMatching(
  predicate: (s: SessionState) => boolean,
): Promise<SessionState[]> {
  const ctx = requestCtx.getStore();
  const matches = new Map<string, SessionState>();
  if (ctx) {
    for (const [key, session] of ctx.sessions) {
      if (predicate(session)) matches.set(key, session);
    }
  }
  try {
    if (isDatabaseInitialized()) {
      let afterId = '';
      for (;;) {
        const { rows } = await getPool().query<{ id: string; data: Record<string, unknown> }>(
          `SELECT id, data
             FROM adcp_state
            WHERE collection = $1 AND id > $2
            ORDER BY id
            LIMIT 100`,
          [SESSIONS_COLLECTION, afterId],
        );
        for (const row of rows) {
          if (matches.has(row.id)) continue;
          if (predicate(deserializeSession(row.data))) {
            matches.set(row.id, await getSession(row.id));
          }
        }
        if (rows.length < 100) break;
        afterId = rows[rows.length - 1].id;
      }
    } else {
      for (const key of [...knownSessionKeys]) {
        if (matches.has(key)) continue;
        const session = await getSession(key);
        if (predicate(session)) matches.set(key, session);
      }
    }
  } catch (err) {
    logger.warn({ err }, 'findSessionsMatching: keyed session scan failed');
    throw err;
  }
  return [...matches.values()];
}

export function findMediaBuyAcrossSessions(mediaBuyId: string): Promise<SessionState | null> {
  return findSessionMatching(s => s.mediaBuys.has(mediaBuyId));
}

export function findGovernancePlanAcrossSessions(planId: string): Promise<SessionState | null> {
  return findSessionMatching(s =>
    [...s.governancePlans.values()].some(plan => plan.planId === planId));
}

/** Delete one caller-owned session without disturbing concurrent sandboxes. */
export async function clearSession(key: string): Promise<void> {
  const ctx = requestCtx.getStore();
  // Revoke the session's property list reference tokens with it.
  await deletePropertyListReferencesOf(ctx?.sessions.get(key));
  const stored = await getStore().get<Record<string, unknown>>(SESSIONS_COLLECTION, key);
  if (stored) await deletePropertyListReferencesOf(deserializeSession(stored));
  ctx?.sessions.delete(key);
  ctx?.snapshots.delete(key);
  knownSessionKeys.delete(key);
  await getStore().delete(SESSIONS_COLLECTION, key);
}

/** Clear all sessions (tests only). */
export async function clearSessions(): Promise<void> {
  const ctx = requestCtx.getStore();
  if (ctx) {
    ctx.sessions.clear();
    ctx.snapshots.clear();
  }
  knownSessionKeys.clear();
  const store = storeInstance;
  if (!store) return;
  if (store instanceof InMemoryStateStore) {
    store.clear();
  } else if (store instanceof PostgresStateStore) {
    await store.clearCollection(SESSIONS_COLLECTION);
    await store.clearCollection(PROPERTY_LIST_REFERENCES_COLLECTION);
  }
  // Other AdcpStateStore implementations: no-op. Tests should inject a known store.
}
