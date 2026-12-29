/**
 * Training-agent wrapper around the SDK's comply_test_controller.
 *
 * The SDK owns the scenario dispatcher, response envelope, and per-scenario
 * supported-scenario dispatch (`@adcp/sdk` exports `handleTestControllerRequest`,
 * `CONTROLLER_SCENARIOS`, `TOOL_INPUT_SHAPE`, `enforceMapCap`). This file
 * adds the two things the SDK intentionally leaves to the seller: a sandbox
 * gate on the top-level `account.sandbox` flag, and a per-request
 * `TestControllerStore` bound to our JSONB-persisted `SessionState`.
 */

import { FORCE_HOLD_UNAVAILABLE, forceHoldUnavailable, holdsServed } from './holds/service.js';
import { promoteStagedUpdate, stagedOnRejection } from './live-creative-updates.js';
import {
  TestControllerError,
  SESSION_ENTRY_CAP,
  createSeedFixtureCache,
  enforceMapCap,
  handleTestControllerRequest,
} from '@adcp/sdk';
import type { TestControllerStore } from '@adcp/sdk';
import type { WebhookAuthentication, WebhookEmitResult } from '@adcp/sdk/server';
import type { BrandReference } from '@adcp/sdk';
import type {
  TrainingContext,
  ToolArgs,
  SessionState,
  MediaBuyState,
  MediaBuyAvailableActionState,
  PackageState,
  CreativeState,
  GovernancePlanState,
  RightsGrantState,
  AccountRef,
  BrandRef,
  ComplyDeliveryAccumulator,
  ComplyDatedDeliverySimulation,
  ComplyBudgetSimulation,
  SeededProductAvailability,
} from './types.js';
import {
  atLeastAdcpVersion,
  supportsAccountChangeFeed,
  supportsAccountSurfaces33,
  supportsGetProductsRejected,
  supportsReliableReporting,
  supportsSalesFixedRate,
  TERMINAL_MEDIA_BUY_STATUSES,
  TRAINING_AGENT_CURRENT_ADCP_VERSION,
} from './types.js';
import {
  clearSession,
  findSessionsMatching,
  findSessionMatching,
  controllerFixturePrincipal,
  getSession,
  sessionKeyFromArgs,
} from './state.js';
import { getAgentUrl } from './config.js';
import { randomUUID } from 'node:crypto';
import {
  clearAccountStoreForSession,
  emitAccountChangeRecordedWebhook,
  expireAccountChangeCursors,
  getAccountNotificationSubscribers,
  recordAccountChange,
  registerSharedPublicBrandPartitionForAccountId,
  resolveAccountIdForRef,
  resolveGovernanceAgentsForAccount,
  sandboxAccountRefForId,
  seedAccountFixture,
} from './account-handlers.js';
import { clearCatalogEventStoresForSession } from './catalog-event-handlers.js';
import {
  canonicalizeAccountRef,
  normalizeControllerAccountRef,
  syntheticAccountIdFromRef,
  type CanonicalAccountRef,
} from './account-scope.js';
import {
  verifyGovernanceToken as inspectGovernanceTokenForTraining,
  mintRevokedDemoToken,
  mintWrongAudDemoToken,
} from './governance-verify.js';
import { listingNamesForRelease } from './served-listing-names.js';
import { emitAccountNotificationWebhook } from './webhooks.js';
import { handleSeedCollection, SEED_COLLECTION_SCENARIO } from './collections/seed-collection.js';
import {
  getSharedAccountCreative,
  removeSharedAccountCreative,
  upsertSharedAccountCreative,
} from './shared-account-resources.js';
import { buildCatalog } from './product-factory.js';
import { getAllSignals } from './signal-providers.js';
import { validateProtocolSchema } from '../services/protocol-schema-validator.js';
import {
  findAudienceInSession,
  forceAudienceStatusInSession,
  type TrainingAudienceStatus,
} from './audience-handlers.js';
import { validateViewedSecondsDistributionSemantics } from './delivery-metrics-semantics.js';
import { resetAccountRequests } from './account-requests.js';
import { handleReportingSubscriptionProbe, REPORTING_SUBSCRIPTION_PROBE, resetReportingSubscriptionProbe } from './subscription-probe.js';
import {
  taskRegistryNamespaceForTenant,
  type TaskRegistryTenant,
  type TrainingTaskRegistryScope,
} from './task-registry-scope.js';
import {
  advancePastConsumerMismatchEscalationProbe,
  advancePastConsumerStatusDeadlineProbe,
  advanceReportingCoreLifecycleProbe,
  omitReportingCoreObligationProbe,
  prepareReportingCoreLifecycleProbe,
  prepareReliableReportingManagedDeliveryProbe,
  prepareReliableReportingReconciledBillingProbe,
  prepareReliableReportingCoreIntegrityProbe,
  publishReliableReportingReconciledAdjustments,
  publishReliableReportingCoreIntegrityCorrection,
  publishReportingCoreLifecycleProbeVector,
  publishZeroRowReportingCoreLifecycleProbe,
  restateAfterReceivedReportingCoreLifecycleProbe,
  restateReportingCoreLifecycleProbeSnapshot,
  probeReportingSourceCalendarDst,
  reportingDayStart,
  resolveReportingAccountDurably,
  updateReliableReportingManagedDeliveryProbe,
  withDurableReportingLedger,
} from './reporting-reliability.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type NaturalAccountIdentity = Extract<CanonicalAccountRef, { kind: 'natural' }>;

function mediaBuySandboxIdentity(
  mediaBuy: MediaBuyState,
  principal: string | undefined,
): NaturalAccountIdentity | undefined {
  const ref = mediaBuy.accountRef;
  if (!ref) return undefined;
  try {
    const account = canonicalizeAccountRef(ref);
    if (account.kind === 'account_id') {
      const resolved = sandboxAccountRefForId(account.account_id, principal);
      if (!resolved) return undefined;
      const identity = canonicalizeAccountRef(resolved);
      return identity.kind === 'natural' ? identity : undefined;
    }
    if (account.sandbox) return account;
    // Public/static training traffic is already confined to the shared demo
    // sandbox. Ordinary task calls may omit the controller-only sandbox flag,
    // but the controller must still be able to mutate resources created by
    // the same complete natural identity. Authenticated callers remain
    // fail-closed unless their persisted resource is explicitly sandboxed.
    return !principal || principal.startsWith('static:')
      ? { ...account, sandbox: true }
      : undefined;
  } catch {
    return undefined;
  }
}

function sameBrandIdentity(a: NaturalAccountIdentity, b: NaturalAccountIdentity): boolean {
  return a.brand.domain === b.brand.domain
    && a.brand.brand_id === b.brand.brand_id;
}

function sandboxControllerIdentity(account: ToolArgs['account']): NaturalAccountIdentity | undefined {
  try {
    const canonical = canonicalizeAccountRef(account);
    return canonical.kind === 'natural' && canonical.sandbox ? canonical : undefined;
  } catch {
    return undefined;
  }
}

function controllerIdentityFromRequest(
  args: ToolArgs,
  ctx: TrainingContext,
): NaturalAccountIdentity | undefined {
  const explicit = sandboxControllerIdentity(args.account);
  if (explicit) return explicit;
  // Several universal controller vectors intentionally use the minimal
  // `{ account: { sandbox: true }, brand }` assertion. Only the public static
  // demo principal may promote that incomplete shape into a brand-scoped
  // lookup identity; authenticated callers must provide the full account.
  if (
    ctx.principal?.startsWith('static:')
    && args.account?.sandbox === true
    && typeof args.brand?.domain === 'string'
  ) {
    try {
      const canonical = canonicalizeAccountRef({
        brand: args.brand,
        operator: args.brand.domain,
        sandbox: true,
      });
      return canonical.kind === 'natural' ? canonical : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function controllerCanMutateMediaBuy(
  controller: NaturalAccountIdentity,
  mediaBuy: MediaBuyState,
  principal: string | undefined,
): boolean {
  const owner = mediaBuySandboxIdentity(mediaBuy, principal);
  if (!owner || !sameBrandIdentity(controller, owner)) return false;
  // Public/demo static credentials intentionally address one shared training
  // sandbox. Real principals must match the complete canonical account,
  // including operator and optional brand_id.
  return principal?.startsWith('static:') === true || controller.operator === owner.operator;
}

function creativeSandboxIdentity(
  creative: CreativeState,
  principal: string | undefined,
): NaturalAccountIdentity | undefined {
  const ref = creative.accountRef;
  if (!ref) return undefined;
  try {
    const account = canonicalizeAccountRef(ref);
    if (account.kind === 'account_id') {
      const resolved = sandboxAccountRefForId(account.account_id, principal);
      if (!resolved) return undefined;
      const identity = canonicalizeAccountRef(resolved);
      return identity.kind === 'natural' ? identity : undefined;
    }
    if (account.sandbox) return account;
    return !principal || principal.startsWith('static:')
      ? { ...account, sandbox: true }
      : undefined;
  } catch {
    return undefined;
  }
}

function controllerCanMutateCreative(
  controller: NaturalAccountIdentity,
  creative: CreativeState,
  principal: string | undefined,
): boolean {
  const owner = creativeSandboxIdentity(creative, principal);
  if (!owner || !sameBrandIdentity(controller, owner)) return false;
  return principal?.startsWith('static:') === true || controller.operator === owner.operator;
}

// ── State machine transition tables ───────────────────────────────

const CREATIVE_TRANSITIONS: Record<string, string[]> = {
  processing: ['pending_review', 'rejected'],
  pending_review: ['approved', 'rejected'],
  approved: ['pending_review', 'rejected', 'archived'],
  rejected: ['processing'],
  archived: ['approved'],
};
const AUDIENCE_TRANSITIONS: Record<string, string[]> = {
  processing: ['ready', 'too_small', 'suspended'],
  ready: ['processing', 'too_small', 'suspended'],
  too_small: ['processing', 'ready', 'suspended'],
  suspended: ['processing', 'ready'],
};

const AUDIENCE_IMPAIRMENT_REASONS = new Set([
  'policy_violation',
  'consent_expired',
  'ttl_expired',
  'pii_audit_failed',
  'seller_removed',
]);

const ACCOUNT_TRANSITIONS: Record<string, string[]> = {
  pending_approval: ['active', 'rejected'],
  active: ['payment_required', 'suspended', 'closed'],
  payment_required: ['active'],
  suspended: ['active', 'payment_required', 'closed'],
  rejected: [],
  closed: [],
};

const ACCOUNT_TERMINAL = new Set(['rejected', 'closed']);

const MEDIA_BUY_TRANSITIONS: Record<string, string[]> = {
  pending_creatives: ['pending_start', 'rejected', 'canceled'],
  pending_start: ['active', 'rejected', 'canceled'],
  active: ['paused', 'completed', 'canceled'],
  paused: ['active', 'completed', 'canceled'],
  completed: [],
  rejected: [],
  canceled: [],
};

const SI_SESSION_TRANSITIONS: Record<string, string[]> = {
  active: ['pending_handoff', 'complete', 'terminated'],
  pending_handoff: ['complete', 'terminated'],
  complete: [],
  terminated: [],
};

const SI_SESSION_TERMINAL = new Set(['complete', 'terminated']);

// ── Session accessors (used by other handlers) ──────────────────────

/** Get delivery simulation data for a media buy (used by get_media_buy_delivery). */
export function getDeliverySimulation(session: SessionState, mediaBuyId: string): ComplyDeliveryAccumulator | undefined {
  return session.complyExtensions.deliverySimulations.get(mediaBuyId);
}

/**
 * Get simulated delivery attributable to a half-open reporting period.
 * Undated legacy simulations retain their cumulative behavior until a caller
 * starts supplying delivery_date snapshots for the media buy.
 */
export function getDeliverySimulationForPeriod(
  session: SessionState,
  mediaBuyId: string,
  start: Date,
  end: Date,
  reportingTimezone = 'UTC',
): ComplyDeliveryAccumulator | undefined {
  const cumulative = getDeliverySimulation(session, mediaBuyId);
  if (!cumulative?.datedSimulations?.length) return cumulative;

  const filtered: ComplyDeliveryAccumulator = {
    impressions: 0,
    clicks: 0,
    reportedSpend: { amount: 0, currency: cumulative.reportedSpend.currency },
    conversions: 0,
  };
  for (const simulation of cumulative.datedSimulations) {
    // delivery_date is a calendar date in the product's reporting timezone.
    const timestamp = reportingDayStart(simulation.deliveryDate, reportingTimezone).getTime();
    if (timestamp < start.getTime() || timestamp >= end.getTime()) continue;
    const { impressions, clicks, plays, conversions, reportedSpend, ...extensions } = simulation.metrics;
    filtered.impressions += impressions;
    filtered.clicks += clicks;
    if (plays !== undefined) filtered.plays = (filtered.plays ?? 0) + plays;
    filtered.conversions += conversions;
    filtered.reportedSpend.amount += reportedSpend.amount;
    filtered.reportedSpend.currency = reportedSpend.currency;
    Object.assign(filtered, extensions);
  }
  // Property-grain rows are undated, so period filtering never excludes them.
  if (cumulative.propertyDelivery) filtered.propertyDelivery = cumulative.propertyDelivery;
  if (cumulative.installmentPropertyDelivery) filtered.installmentPropertyDelivery = cumulative.installmentPropertyDelivery;
  return filtered;
}

/**
 * The dated batches behind a delivery read, each with the creatives every
 * package had assigned when it was delivered (adcp#8897). A period read covers
 * the batches dated inside it; a lifetime read covers every batch, but only
 * when no undated simulation added to the totals. Returns undefined when the
 * batches can't account for the read, and the caller keeps its fallback.
 */
export function getDeliveryCreativeBatches(
  session: SessionState,
  mediaBuyId: string,
  period?: { start: Date; end: Date; reportingTimezone: string },
): ComplyDatedDeliverySimulation[] | undefined {
  const cumulative = getDeliverySimulation(session, mediaBuyId);
  if (!cumulative?.datedSimulations?.length) return undefined;
  if (!period && cumulative.hasUndatedSimulation) return undefined;
  const dated = cumulative.datedSimulations;
  const batches = period
    ? dated.filter(simulation => {
      const timestamp = reportingDayStart(simulation.deliveryDate, period.reportingTimezone).getTime();
      return timestamp >= period.start.getTime() && timestamp < period.end.getTime();
    })
    : dated;
  return batches.every(batch => batch.creativeAssignmentsByPackage !== undefined) ? batches : undefined;
}

/** Get budget simulation data for an entity (used by get_account_financials). */
export function getBudgetSimulation(session: SessionState, entityId: string): ComplyBudgetSimulation | undefined {
  return session.complyExtensions.budgetSimulations.get(entityId);
}

function getOrCreateDeliveryAccumulator(session: SessionState, mediaBuyId: string, currency: string): ComplyDeliveryAccumulator {
  const ext = session.complyExtensions;
  let cumulative = ext.deliverySimulations.get(mediaBuyId);
  if (!cumulative) {
    enforceMapCap(ext.deliverySimulations, mediaBuyId, 'delivery simulations');
    cumulative = {
      impressions: 0,
      clicks: 0,
      reportedSpend: { amount: 0, currency },
      conversions: 0,
    };
    ext.deliverySimulations.set(mediaBuyId, cumulative);
  }
  return cumulative;
}

function isCanonicalDeliveryDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function deliverySimulationSnapshot(
  params: Record<string, unknown>,
  currency: string,
): Omit<ComplyDeliveryAccumulator, 'datedSimulations'> {
  const reportedSpend = isRecord(params.reported_spend) ? params.reported_spend : undefined;
  const snapshot: Omit<ComplyDeliveryAccumulator, 'datedSimulations'> = {
    impressions: typeof params.impressions === 'number' ? params.impressions : 0,
    clicks: typeof params.clicks === 'number' ? params.clicks : 0,
    conversions: typeof params.conversions === 'number' ? params.conversions : 0,
    reportedSpend: {
      amount: typeof reportedSpend?.amount === 'number' ? reportedSpend.amount : 0,
      currency: typeof reportedSpend?.currency === 'string' ? reportedSpend.currency : currency,
    },
  };
  applyExtendedDeliveryParams(snapshot, params);
  if (typeof params.plays === 'number') snapshot.plays = params.plays;
  if (Array.isArray(params.vendor_metric_values)) {
    snapshot.vendorMetricValues = params.vendor_metric_values;
  }
  return snapshot;
}

type VendorMetricIdentity = {
  vendor: { domain: string; brand_id?: string };
  metric_id: string;
  qualifier?: Record<string, unknown>;
};

function normalizeVendorMetricIdentity(value: unknown): VendorMetricIdentity | null {
  if (!isRecord(value) || !isRecord(value.vendor)) return null;
  if (typeof value.vendor.domain !== 'string' || value.vendor.domain.length === 0) return null;
  if (typeof value.metric_id !== 'string' || value.metric_id.length === 0) return null;
  if (value.qualifier !== undefined && !isRecord(value.qualifier)) return null;
  return {
    vendor: {
      domain: value.vendor.domain,
      ...(typeof value.vendor.brand_id === 'string' && { brand_id: value.vendor.brand_id }),
    },
    metric_id: value.metric_id,
    ...(value.qualifier !== undefined && { qualifier: structuredClone(value.qualifier) }),
  };
}

function normalizeVendorMetricIdentities(value: unknown): VendorMetricIdentity[] | null {
  if (!Array.isArray(value)) return null;
  const normalized = value.map(normalizeVendorMetricIdentity);
  return normalized.every((entry): entry is VendorMetricIdentity => entry !== null) ? normalized : null;
}

function validatePackageMetricMap(
  value: unknown,
  mb: MediaBuyState,
  field: string,
  requireValue: boolean,
): string | null {
  if (value === undefined) return null;
  if (!isRecord(value)) return `${field} must be an object keyed by package_id`;
  const packageIds = new Set(mb.packages.map(pkg => pkg.packageId));
  for (const [packageId, entries] of Object.entries(value)) {
    if (!packageIds.has(packageId)) return `${field}.${packageId} references an unknown package_id`;
    if (normalizeVendorMetricIdentities(entries) === null) {
      return `${field}.${packageId} must contain valid vendor/metric_id entries`;
    }
    if (
      requireValue
      && (entries as unknown[]).some(entry => !isRecord(entry) || typeof entry.value !== 'number' || !Number.isFinite(entry.value))
    ) {
      return `${field}.${packageId} entries require a finite numeric value`;
    }
  }
  return null;
}

function applyExtendedDeliveryParams(cumulative: ComplyDeliveryAccumulator, params: Record<string, unknown>) {
  if (typeof params.is_final === 'boolean') cumulative.isFinal = params.is_final;
  if (typeof params.finalized_at === 'string') cumulative.finalizedAt = params.finalized_at;
  if (typeof params.measurement_window === 'string') cumulative.measurementWindow = params.measurement_window;
  if (typeof params.reach === 'number') cumulative.reach = params.reach;
  if (typeof params.frequency === 'number') cumulative.frequency = params.frequency;
  if (typeof params.reach_unit === 'string') cumulative.reachUnit = params.reach_unit;
  if (typeof params.conversion_value === 'number') cumulative.conversionValue = params.conversion_value;
  if (typeof params.commissionable_value === 'number') cumulative.commissionableValue = params.commissionable_value;
  if (params.reach_window && typeof params.reach_window === 'object' && !Array.isArray(params.reach_window)) {
    cumulative.reachWindow = params.reach_window as ComplyDeliveryAccumulator['reachWindow'];
  }
  if (params.viewability && typeof params.viewability === 'object' && !Array.isArray(params.viewability)) {
    cumulative.viewability = params.viewability as ComplyDeliveryAccumulator['viewability'];
  }
  if (isRecord(params.dooh_metrics)) {
    cumulative.doohMetrics = params.dooh_metrics;
  }
  if (Array.isArray(params.property_delivery)) {
    cumulative.propertyDelivery = params.property_delivery as Array<Record<string, unknown>>;
  }
  if (Array.isArray(params.installment_property_delivery)) {
    cumulative.installmentPropertyDelivery = params.installment_property_delivery as Array<Record<string, unknown>>;
  }
  if (Array.isArray(params.not_yet_measurable_vendor_metrics)) {
    cumulative.deferredVendorMetrics = normalizeVendorMetricIdentities(params.not_yet_measurable_vendor_metrics) ?? [];
  }
  if (isRecord(params.vendor_metric_values_by_package)) {
    cumulative.vendorMetricValuesByPackage = Object.fromEntries(
      Object.entries(params.vendor_metric_values_by_package).map(([packageId, values]) => [packageId, values as unknown[]]),
    );
  }
  if (isRecord(params.not_yet_measurable_vendor_metrics_by_package)) {
    cumulative.deferredVendorMetricsByPackage = Object.fromEntries(
      Object.entries(params.not_yet_measurable_vendor_metrics_by_package).map(([packageId, values]) => [
        packageId,
        normalizeVendorMetricIdentities(values) ?? [],
      ]),
    );
  }
}

function extendedDeliverySnapshot(cumulative: ComplyDeliveryAccumulator): Record<string, unknown> {
  return {
    ...(cumulative.isFinal !== undefined ? { is_final: cumulative.isFinal } : {}),
    ...(cumulative.finalizedAt ? { finalized_at: cumulative.finalizedAt } : {}),
    ...(cumulative.measurementWindow ? { measurement_window: cumulative.measurementWindow } : {}),
    ...(cumulative.reach !== undefined ? { reach: cumulative.reach } : {}),
    ...(cumulative.frequency !== undefined ? { frequency: cumulative.frequency } : {}),
    ...(cumulative.reachUnit ? { reach_unit: cumulative.reachUnit } : {}),
    ...(cumulative.conversionValue !== undefined ? { conversion_value: cumulative.conversionValue } : {}),
    ...(cumulative.commissionableValue !== undefined ? { commissionable_value: cumulative.commissionableValue } : {}),
    ...(cumulative.reachWindow ? { reach_window: cumulative.reachWindow } : {}),
    ...(cumulative.viewability ? { viewability: cumulative.viewability } : {}),
    ...(cumulative.plays !== undefined ? { plays: cumulative.plays } : {}),
    ...(cumulative.doohMetrics ? { dooh_metrics: cumulative.doohMetrics } : {}),
    ...(cumulative.propertyDelivery ? { property_delivery: cumulative.propertyDelivery } : {}),
    ...(cumulative.installmentPropertyDelivery ? { installment_property_delivery: cumulative.installmentPropertyDelivery } : {}),
    ...(cumulative.deferredVendorMetrics ? { not_yet_measurable_vendor_metrics: cumulative.deferredVendorMetrics } : {}),
    ...(cumulative.vendorMetricValuesByPackage ? { vendor_metric_values_by_package: cumulative.vendorMetricValuesByPackage } : {}),
    ...(cumulative.deferredVendorMetricsByPackage ? { not_yet_measurable_vendor_metrics_by_package: cumulative.deferredVendorMetricsByPackage } : {}),
  };
}

function normalizeSeedPackage(pkg: Record<string, unknown>, mbStart: string, mbEnd: string): PackageState {
  const packageId = String(pkg.packageId ?? pkg.package_id ?? `pkg_${randomUUID().slice(0, 8)}`);
  const hasProductId = pkg.productId !== undefined || pkg.product_id !== undefined;
  const productId = String(pkg.productId ?? pkg.product_id ?? 'seeded_product');
  const pricingOptionId = String(pkg.pricingOptionId ?? pkg.pricing_option_id ?? 'seeded_pricing');
  const creativeAssignments = pkg.creativeAssignments ?? pkg.creative_assignments;
  return {
    packageId,
    productId,
    budget: typeof pkg.budget === 'number' ? pkg.budget : 0,
    pricingOptionId,
    bidPrice: typeof pkg.bidPrice === 'number' ? pkg.bidPrice : typeof pkg.bid_price === 'number' ? pkg.bid_price : undefined,
    impressions: typeof pkg.impressions === 'number' ? pkg.impressions : undefined,
    paused: typeof pkg.paused === 'boolean' ? pkg.paused : false,
    canceled: typeof pkg.canceled === 'boolean' ? pkg.canceled : undefined,
    startTime: typeof pkg.startTime === 'string' ? pkg.startTime : typeof pkg.start_time === 'string' ? pkg.start_time : mbStart,
    endTime: typeof pkg.endTime === 'string' ? pkg.endTime : typeof pkg.end_time === 'string' ? pkg.end_time : mbEnd,
    formatIds: Array.isArray(pkg.formatIds) ? pkg.formatIds as PackageState['formatIds'] : Array.isArray(pkg.format_ids) ? pkg.format_ids as PackageState['formatIds'] : undefined,
    formatOptionRefs: Array.isArray(pkg.formatOptionRefs) ? pkg.formatOptionRefs : Array.isArray(pkg.format_option_refs) ? pkg.format_option_refs : undefined,
    formatKind: typeof pkg.formatKind === 'string' ? pkg.formatKind : typeof pkg.format_kind === 'string' ? pkg.format_kind : undefined,
    params: isRecord(pkg.params) ? pkg.params : undefined,
    creativeAssignments: Array.isArray(creativeAssignments) ? creativeAssignments.map(String) : [],
    targeting: (pkg.targeting ?? pkg.targeting_overlay) as PackageState['targeting'],
    context: isRecord(pkg.context) ? pkg.context : undefined,
    legacyOmitProductId: !hasProductId,
    optimizationGoals: Array.isArray(pkg.optimizationGoals) ? pkg.optimizationGoals as PackageState['optimizationGoals'] : Array.isArray(pkg.optimization_goals) ? pkg.optimization_goals as PackageState['optimizationGoals'] : undefined,
    committedMetrics: Array.isArray(pkg.committedMetrics) ? pkg.committedMetrics as PackageState['committedMetrics'] : Array.isArray(pkg.committed_metrics) ? pkg.committed_metrics as PackageState['committedMetrics'] : undefined,
  };
}

/**
 * Parse and validate seed_product's fixture.availability into the seller-
 * internal booking calendar used by windowed forecast partitioning
 * (offer_filters.availability_horizon) and buy-time PRODUCT_UNAVAILABLE
 * validation. Thrown errors surface as INVALID_PARAMS through the SDK's
 * comply_test_controller dispatch, matching the other seed scenarios' fail-fast
 * fixture validation.
 */
function parseSeededProductAvailability(productId: string, value: unknown): SeededProductAvailability {
  if (!isRecord(value)) {
    throw new TestControllerError(
      'INVALID_PARAMS',
      `seed_product fixture.availability must be an object for product ${productId}`,
    );
  }
  const minBookableDays = value.min_bookable_days;
  if (typeof minBookableDays !== 'number' || !Number.isFinite(minBookableDays) || minBookableDays < 0) {
    throw new TestControllerError(
      'INVALID_PARAMS',
      `seed_product fixture.availability.min_bookable_days must be a non-negative number for product ${productId}`,
    );
  }
  const rawWindows = value.booked_windows;
  if (rawWindows !== undefined && !Array.isArray(rawWindows)) {
    throw new TestControllerError(
      'INVALID_PARAMS',
      `seed_product fixture.availability.booked_windows must be an array for product ${productId}`,
    );
  }
  const bookedWindows = ((rawWindows ?? []) as unknown[]).map((window, index) => {
    if (
      !isRecord(window)
      || typeof window.start_time !== 'string'
      || typeof window.end_time !== 'string'
      || Number.isNaN(Date.parse(window.start_time))
      || Number.isNaN(Date.parse(window.end_time))
    ) {
      throw new TestControllerError(
        'INVALID_PARAMS',
        `seed_product fixture.availability.booked_windows[${index}] must have valid RFC3339 start_time/end_time for product ${productId}`,
      );
    }
    return { start_time: window.start_time, end_time: window.end_time };
  });
  return { min_bookable_days: minBookableDays, booked_windows: bookedWindows };
}

function normalizeAvailableActions(actions: unknown): MediaBuyAvailableActionState[] | undefined {
  if (!Array.isArray(actions)) return undefined;
  const normalized: MediaBuyAvailableActionState[] = [];
  for (const entry of actions) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const src = entry as Record<string, unknown>;
    if (typeof src.action !== 'string') continue;
    if (
      src.mode !== 'self_serve'
      && src.mode !== 'conditional_self_serve'
      && src.mode !== 'seller_managed'
      && src.mode !== 'requires_approval'
    ) continue;
    const mode = src.mode;
    const sla = src.sla && typeof src.sla === 'object' && !Array.isArray(src.sla)
      ? src.sla as Record<string, unknown>
      : undefined;
    normalized.push({
      action: src.action,
      mode,
      ...(sla && {
        sla: {
          ...(typeof sla.response_max === 'string' && { response_max: sla.response_max }),
          ...(typeof sla.completion_max === 'string' && { completion_max: sla.completion_max }),
        },
      }),
      ...(typeof src.change_term_id === 'string' && { change_term_id: src.change_term_id }),
      ...(typeof src.terms_ref === 'string' && { terms_ref: src.terms_ref }),
    });
  }
  return normalized.length ? normalized : undefined;
}

/** Get account status set by comply test controller. */
export function getAccountStatus(session: SessionState, accountId: string): string | undefined {
  return session.complyExtensions.accountStatuses.get(accountId);
}

// ── Helpers ───────────────────────────────────────────────────────

function findMediaBuy(session: SessionState, mediaBuyId: string): MediaBuyState | undefined {
  return session.mediaBuys.get(mediaBuyId);
}

/**
 * Propagate a creative status transition to any media buys whose packages
 * reference the creative. approved→rejected appends an impairment entry;
 * rejected→approved removes any matching open impairment. Idempotent on
 * re-emission of the same direction.
 *
 * Sibling resource types (audience, event_source, …) will get their own
 * propagators when their force_*_status scenarios land.
 */
function propagateCreativeImpairment(
  session: SessionState,
  creativeId: string,
  prev: string,
  next: string,
  reason?: string,
): void {
  const isOfflineTransition = next === 'rejected' && prev !== 'rejected';
  const isOnlineTransition = next !== 'rejected' && prev === 'rejected';
  if (!isOfflineTransition && !isOnlineTransition) return;

  for (const mb of session.mediaBuys.values()) {
    const dependentPackages = mb.packages
      .filter(pkg => pkg.creativeAssignments.includes(creativeId))
      .map(pkg => pkg.packageId);
    if (dependentPackages.length === 0) continue;

    if (isOfflineTransition) {
      const existing = (mb.impairments ?? []).find(
        i => i.resourceType === 'creative' && i.resourceId === creativeId,
      );
      if (existing) continue; // idempotent
      mb.impairments = [
        ...(mb.impairments ?? []),
        {
          impairmentId: `imp_${randomUUID().replace(/-/g, '')}`,
          resourceType: 'creative',
          resourceId: creativeId,
          packageIds: dependentPackages,
          transition: { from: prev, to: 'rejected' },
          reasonCode: 'content_rejected',
          ...(reason && { reason }),
          observedAt: new Date().toISOString(),
        },
      ];
      mb.updatedAt = new Date().toISOString();
    } else if (isOnlineTransition) {
      const before = mb.impairments?.length ?? 0;
      mb.impairments = (mb.impairments ?? []).filter(
        i => !(i.resourceType === 'creative' && i.resourceId === creativeId),
      );
      if (mb.impairments.length !== before) {
        mb.updatedAt = new Date().toISOString();
      }
    }
  }
}

function packageAudienceIds(pkg: PackageState): string[] {
  const targeting = pkg.targeting;
  if (!targeting) return [];
  return [
    ...(Array.isArray(targeting.audience_include) ? targeting.audience_include : []),
    ...(Array.isArray(targeting.audience_exclude) ? targeting.audience_exclude : []),
  ];
}

/** Propagate an audience suspension/recovery to every dependent package. */
function propagateAudienceImpairment(
  session: SessionState,
  audienceId: string,
  prev: string,
  next: string,
  reason?: string,
): void {
  const isOfflineTransition = next === 'suspended' && prev !== 'suspended';
  const isOnlineTransition = next !== 'suspended' && prev === 'suspended';
  if (!isOfflineTransition && !isOnlineTransition) return;

  for (const mb of session.mediaBuys.values()) {
    const dependentPackages = mb.packages
      .filter(pkg => packageAudienceIds(pkg).includes(audienceId))
      .map(pkg => pkg.packageId);
    if (dependentPackages.length === 0) continue;

    if (isOfflineTransition) {
      const existing = (mb.impairments ?? []).find(
        i => i.resourceType === 'audience' && i.resourceId === audienceId,
      );
      if (existing) continue;
      const reasonCode = reason && AUDIENCE_IMPAIRMENT_REASONS.has(reason)
        ? reason
        : 'policy_violation';
      mb.impairments = [
        ...(mb.impairments ?? []),
        {
          impairmentId: `imp_${randomUUID().replace(/-/g, '')}`,
          resourceType: 'audience',
          resourceId: audienceId,
          packageIds: dependentPackages,
          transition: { from: prev, to: 'suspended' },
          reasonCode,
          ...(reason && !AUDIENCE_IMPAIRMENT_REASONS.has(reason) && { reason }),
          observedAt: new Date().toISOString(),
        },
      ];
      mb.updatedAt = new Date().toISOString();
    } else {
      const before = mb.impairments?.length ?? 0;
      mb.impairments = (mb.impairments ?? []).filter(
        i => !(i.resourceType === 'audience' && i.resourceId === audienceId),
      );
      if (mb.impairments.length !== before) mb.updatedAt = new Date().toISOString();
    }
  }
}

function validateTransition(
  transitions: Record<string, string[]>,
  terminalSet: ReadonlySet<string>,
  currentStatus: string,
  targetStatus: string,
  entityType: string,
): void {
  const validTargets = transitions[currentStatus];
  if (!validTargets || !validTargets.includes(targetStatus)) {
    const detail = terminalSet.has(currentStatus)
      ? `Cannot transition ${entityType} from ${currentStatus} to ${targetStatus} — ${currentStatus} is terminal`
      : `Cannot transition ${entityType} from ${currentStatus} to ${targetStatus}`;
    throw new TestControllerError('INVALID_TRANSITION', detail, currentStatus);
  }
}

// ── TestControllerStore factory ───────────────────────────────────

function lifecycleReasonCode(prev: string, status: string): string {
  if (status === 'approved') return 'review_passed';
  if (status === 'pending_review') return 'seller_rereview';
  if (status === 'archived') return 'seller_archive';
  if (status === 'rejected') {
    if (prev === 'processing') return 'processing_failure';
    if (prev === 'pending_review') return 'review_failure';
    return 'policy_revocation';
  }
  return 'policy_revocation';
}

function webhookAuthenticationFromConfig(
  auth: { schemes: string[]; credentials?: string } | undefined,
): WebhookAuthentication | undefined {
  if (!auth?.credentials) return undefined;
  const schemes = auth.schemes.map(s => s.toLowerCase().replace(/-/g, '_'));
  if (schemes.includes('bearer')) return { type: 'bearer', token: auth.credentials };
  if (schemes.includes('hmac_sha256')) return { type: 'hmac_sha256', secret: auth.credentials };
  return undefined;
}

function redactWebhookActivityUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '[invalid-url]';
  }
}

function recordWebhookActivityResult(
  creative: CreativeState,
  base: Omit<NonNullable<CreativeState['webhookActivity']>[number], 'completed_at' | 'attempt' | 'status' | 'url' | 'http_status_code' | 'response_time_ms' | 'error_message'>,
  subscriberUrl: string,
  result: WebhookEmitResult | undefined,
  error: unknown,
): void {
  const errorMessage = error instanceof Error ? error.message : (error ? String(error) : undefined);
  recordCreativeWebhookActivity(creative, {
    ...base,
    completed_at: new Date().toISOString(),
    attempt: result?.attempts ?? 1,
    status: result?.delivered ? 'success' : 'failed',
    url: redactWebhookActivityUrl(subscriberUrl),
    ...(result?.final_status && { http_status_code: result.final_status }),
    response_time_ms: 0,
    payload_size_bytes: base.payload_size_bytes,
    error_message: errorMessage ?? (result?.errors.length ? result.errors.join('; ') : null),
  });
}

async function emitCreativeStatusChanged(
  sessionKey: string,
  principal: string | undefined,
  creative: CreativeState,
  prev: string,
  status: string,
  reasonDetail?: string,
): Promise<void> {
  if (!['processing', 'pending_review', 'approved'].includes(prev)) return;
  const subscribers = getAccountNotificationSubscribers(sessionKey, 'creative.status_changed', principal, creative.accountId, creative.accountRef);
  if (subscribers.length === 0) return;
  const firedAt = new Date().toISOString();
  const notificationId = `cs_${creative.creativeId}_${randomUUID()}`;
  for (const subscriber of subscribers) {
    const idempotencyKey = randomUUID();
    const payload: Record<string, unknown> = {
      idempotency_key: idempotencyKey,
      notification_id: notificationId,
      notification_type: 'creative.status_changed',
      fired_at: firedAt,
      subscriber_id: subscriber.subscriberId,
      account_id: subscriber.accountId,
      creative_id: creative.creativeId,
      transition: {
        from: prev,
        to: status,
        observed_at: firedAt,
      },
      reason_code: lifecycleReasonCode(prev, status),
      ...(reasonDetail && { reason_detail: reasonDetail }),
      initiator: 'seller',
    };
    const activityBase = {
      idempotency_key: idempotencyKey,
      subscriber_id: subscriber.subscriberId,
      fired_at: firedAt,
      notification_type: 'creative.status_changed',
      payload_size_bytes: Buffer.byteLength(JSON.stringify(payload), 'utf8'),
    } as const;
    try {
      const result = await emitAccountNotificationWebhook({
        url: subscriber.url,
        payload,
        operationId: `${subscriber.accountId}:${subscriber.subscriberId}:${notificationId}:${idempotencyKey}`,
        notificationType: 'creative.status_changed',
        authentication: webhookAuthenticationFromConfig(subscriber.authentication),
      });
      recordWebhookActivityResult(creative, activityBase, subscriber.url, result, undefined);
    } catch (err) {
      recordWebhookActivityResult(creative, activityBase, subscriber.url, undefined, err);
    }
  }
}

/**
 * Experimental (creative.live_updates): report the review outcome of a staged
 * update to subscribers that registered `creative.staged_update_changed`. The
 * creative's status does not transition on a staged outcome, so this never
 * rides on `creative.status_changed`.
 */
async function emitCreativeStagedUpdateChanged(
  sessionKey: string,
  principal: string | undefined,
  creative: CreativeState,
  outcome: 'promoted' | 'rejected',
  creativeStatus: string,
  rejectionReason?: string,
): Promise<void> {
  const subscribers = getAccountNotificationSubscribers(sessionKey, 'creative.staged_update_changed', principal, creative.accountId, creative.accountRef);
  if (subscribers.length === 0) return;
  const firedAt = new Date().toISOString();
  const notificationId = `su_${creative.creativeId}_${randomUUID()}`;
  for (const subscriber of subscribers) {
    const idempotencyKey = randomUUID();
    const payload: Record<string, unknown> = {
      idempotency_key: idempotencyKey,
      notification_id: notificationId,
      notification_type: 'creative.staged_update_changed',
      fired_at: firedAt,
      subscriber_id: subscriber.subscriberId,
      account_id: subscriber.accountId,
      creative_id: creative.creativeId,
      outcome,
      ...(outcome === 'rejected' && rejectionReason && { rejection_reason: rejectionReason }),
      creative_status: creativeStatus,
      observed_at: firedAt,
      initiator: 'seller',
    };
    const activityBase = {
      idempotency_key: idempotencyKey,
      subscriber_id: subscriber.subscriberId,
      fired_at: firedAt,
      notification_type: 'creative.staged_update_changed',
      payload_size_bytes: Buffer.byteLength(JSON.stringify(payload), 'utf8'),
    } as const;
    try {
      const result = await emitAccountNotificationWebhook({
        url: subscriber.url,
        payload,
        operationId: `${subscriber.accountId}:${subscriber.subscriberId}:${notificationId}:${idempotencyKey}`,
        notificationType: 'creative.staged_update_changed',
        authentication: webhookAuthenticationFromConfig(subscriber.authentication),
      });
      recordWebhookActivityResult(creative, activityBase, subscriber.url, result, undefined);
    } catch (err) {
      recordWebhookActivityResult(creative, activityBase, subscriber.url, undefined, err);
    }
  }
}

function recordCreativeWebhookActivity(
  creative: CreativeState,
  record: NonNullable<CreativeState['webhookActivity']>[number],
): void {
  creative.webhookActivity = [record, ...(creative.webhookActivity ?? [])].slice(0, 50);
}

function createStore(
  session: SessionState,
  sessionKey: string,
  principal?: string,
  storyboardCompat?: TrainingContext['storyboardCompat'],
  controllerAccount?: NaturalAccountIdentity,
  controllerAccountRef?: AccountRef,
  controllerAccountId?: string,
  servedAdcpVersion?: string,
): TestControllerStore {
  // A seller review rejection can introduce buyer work before activation in
  // 3.3. Older profiles retain their published transition contract.
  const mediaBuyTransitions = atLeastAdcpVersion(servedAdcpVersion, '3.3-beta')
    ? { ...MEDIA_BUY_TRANSITIONS, pending_start: ['pending_creatives', ...MEDIA_BUY_TRANSITIONS.pending_start!] }
    : MEDIA_BUY_TRANSITIONS;
  return {
    async forceAudienceStatus(audienceId, status, reason) {
      const audience = findAudienceInSession(sessionKey, audienceId);
      if (!audience) {
        throw new TestControllerError('NOT_FOUND', `Audience ${audienceId} not found`, null);
      }

      const prev = audience.status;
      if (prev === status) {
        return { success: true, previous_state: prev, current_state: status, message: `Audience ${audienceId} is already ${status}` };
      }
      validateTransition(AUDIENCE_TRANSITIONS, new Set(), prev, status, 'audience');
      if (status === 'suspended' && !reason) {
        throw new TestControllerError('INVALID_PARAMS', 'reason is required when audience status = suspended', prev);
      }

      // Resolve the complete authorized fan-out before changing any state. A
      // storage failure must fail the controller call without leaving only a
      // subset of dependent buys impaired.
      let dependentSessions: SessionState[] = [];
      if (controllerAccount) {
        dependentSessions = await findSessionsMatching(candidate => (
          candidate !== session
          && Array.from(candidate.mediaBuys.values()).some(mediaBuy => (
            controllerCanMutateMediaBuy(controllerAccount, mediaBuy, principal)
            && mediaBuy.packages.some(pkg => packageAudienceIds(pkg).includes(audienceId))
          ))
        ));
      }
      const transition = forceAudienceStatusInSession(
        sessionKey,
        audienceId,
        status as TrainingAudienceStatus,
        reason,
      );
      if (!transition) {
        throw new TestControllerError('NOT_FOUND', `Audience ${audienceId} not found`, null);
      }
      propagateAudienceImpairment(session, audienceId, transition.previous, transition.current, reason);
      for (const dependentSession of dependentSessions) {
        propagateAudienceImpairment(
          dependentSession,
          audienceId,
          transition.previous,
          transition.current,
          reason,
        );
      }
      return {
        success: true,
        previous_state: transition.previous,
        current_state: transition.current,
        message: `Audience ${audienceId} transitioned from ${transition.previous} to ${transition.current}`,
      };
    },

    async forceCreativeStatus(creativeId, status, rejectionReason) {
      const creative = session.creatives.get(creativeId)
        ?? getSharedAccountCreative(controllerAccountId, creativeId);
      if (!creative) {
        const priorTerminalState = session.complyExtensions.forcedCreativeTerminalStates.get(creativeId);
        if (priorTerminalState) {
          validateTransition(CREATIVE_TRANSITIONS, new Set(), priorTerminalState, status, 'creative');
        }
        throw new TestControllerError('NOT_FOUND', `Creative ${creativeId} not found`, null);
      }

      const prev = creative.status;
      let stagedRejectionStops = false;
      // A pending staged update is the review in flight: approved promotes it,
      // rejected rejects it under the seller's on_rejection policy.
      // A rejected staged update is not under review: forcing a status then
      // acts on the serving version as usual.
      if (creative.stagedUpdate?.status === 'pending_review' && prev === 'approved' && (status === 'approved' || status === 'rejected')) {
        if (status === 'rejected' && !rejectionReason) {
          throw new TestControllerError('INVALID_PARAMS', 'rejection_reason is required when status = rejected', prev);
        }
        if (status === 'rejected' && stagedOnRejection() === 'stops') {
          delete creative.stagedUpdate;
          stagedRejectionStops = true;
        } else {
          if (status === 'approved') promoteStagedUpdate(creative);
          else creative.stagedUpdate = { ...creative.stagedUpdate, status: 'rejected', rejectionReason };
          const stagedAccountId = creative.accountId
            ?? resolveAccountIdForRef(sessionKey, principal, creative.accountRef);
          const outcome = status === 'approved' ? 'promoted' : 'rejected';
          if (stagedAccountId) {
            upsertSharedAccountCreative(stagedAccountId, creative);
            const change = recordAccountChange(principal, {
              resource: { type: 'creative', account_id: stagedAccountId, resource_id: creativeId },
              action: 'updated',
              origin: { kind: 'connected_platform', connection_id: 'conn_shared_training_platform' },
              changed_paths: outcome === 'promoted' ? ['/manifest', '/staged_update'] : ['/staged_update'],
              repair: { task: 'list_creatives' },
              reason: outcome === 'promoted' ? 'review_passed' : 'review_failure',
              summary: `Connected training platform ${outcome} a staged creative update.`,
            });
            await emitAccountChangeRecordedWebhook(principal, change);
          }
          await emitCreativeStagedUpdateChanged(sessionKey, principal, creative, outcome, 'approved', rejectionReason);
          return {
            success: true,
            previous_state: prev,
            current_state: 'approved',
            message: `Staged update for creative ${creativeId} ${outcome}`,
          };
        }
      }
      if (prev === status) {
        return { success: true, previous_state: prev, current_state: status, message: `Creative ${creativeId} is already ${status}` };
      }

      validateTransition(CREATIVE_TRANSITIONS, new Set(), prev, status, 'creative');

      if (status === 'rejected' && !rejectionReason) {
        throw new TestControllerError('INVALID_PARAMS', 'rejection_reason is required when status = rejected', prev);
      }

      creative.status = status;
      // Leaving approved discards a pending or rejected staged update.
      if (prev === 'approved' && status !== 'approved') delete creative.stagedUpdate;
      if (status === 'archived') {
        enforceMapCap(session.complyExtensions.forcedCreativeTerminalStates, creativeId, 'creative terminal states');
        session.complyExtensions.forcedCreativeTerminalStates.set(creativeId, status);
      } else {
        session.complyExtensions.forcedCreativeTerminalStates.delete(creativeId);
      }
      propagateCreativeImpairment(session, creativeId, prev, status, rejectionReason);
      const accountId = creative.accountId
        ?? resolveAccountIdForRef(sessionKey, principal, creative.accountRef);
      if (accountId) {
        // Session reads deserialize a new object per request. Publish that
        // updated object to the shared account library before its change record
        // and webhook become visible; list_creatives prefers the shared copy.
        upsertSharedAccountCreative(accountId, creative);
        const change = recordAccountChange(principal, {
          resource: {
            type: 'creative',
            account_id: accountId,
            resource_id: creativeId,
          },
          action: 'status_changed',
          origin: { kind: 'connected_platform', connection_id: 'conn_shared_training_platform' },
          changed_paths: ['/status'],
          repair: { task: 'list_creatives' },
          reason: lifecycleReasonCode(prev, status),
          summary: `Connected training platform changed creative status from ${prev} to ${status}.`,
        });
        await emitAccountChangeRecordedWebhook(principal, change);
      }
      await emitCreativeStatusChanged(sessionKey, principal, creative, prev, status, rejectionReason);
      // Under on_rejection stops the creative also leaves approved, which is
      // an ordinary status transition fired above; the staged outcome is
      // reported separately to subscribers that asked for it.
      if (stagedRejectionStops) {
        await emitCreativeStagedUpdateChanged(sessionKey, principal, creative, 'rejected', status, rejectionReason);
      }
      return { success: true, previous_state: prev, current_state: status, message: `Creative ${creativeId} transitioned from ${prev} to ${status}` };
    },

    async forceAccountStatus(accountId, status) {
      const ext = session.complyExtensions;
      const prev = ext.accountStatuses.get(accountId) ?? 'active';

      if (prev === status) {
        return { success: true, previous_state: prev, current_state: status, message: `Account ${accountId} is already ${status}` };
      }

      validateTransition(ACCOUNT_TRANSITIONS, ACCOUNT_TERMINAL, prev, status, 'account');
      enforceMapCap(ext.accountStatuses, accountId, 'account statuses');
      ext.accountStatuses.set(accountId, status);
      return { success: true, previous_state: prev, current_state: status, message: `Account ${accountId} transitioned from ${prev} to ${status}` };
    },

    async forceMediaBuyStatus(mediaBuyId, status, rejectionReason) {
      const mb = findMediaBuy(session, mediaBuyId);
      if (!mb) {
        const priorTerminalState = session.complyExtensions.forcedMediaBuyTerminalStates.get(mediaBuyId);
        if (priorTerminalState) {
          validateTransition(mediaBuyTransitions, TERMINAL_MEDIA_BUY_STATUSES, priorTerminalState, status, 'media buy');
        }
        throw new TestControllerError('NOT_FOUND', `Media buy ${mediaBuyId} not found`, null);
      }

      // A provisional buy (confirmed_at null) is held pending seller review and
      // is never active, whatever its stored lifecycle flag says. Validate the
      // transition from its pending state so rejection of a held buy is legal.
      const prev = mb.confirmedAt === null && (mb.status === 'active' || mb.status === 'paused')
        ? 'pending_start'
        : mb.status;
      if (prev === status) {
        return { success: true, previous_state: prev, current_state: status, message: `Media buy ${mediaBuyId} is already ${status}` };
      }

      validateTransition(mediaBuyTransitions, TERMINAL_MEDIA_BUY_STATUSES, prev, status, 'media buy');

      if (status === 'rejected' && !rejectionReason) {
        throw new TestControllerError('INVALID_PARAMS', 'rejection_reason is required when status = rejected', prev);
      }

      const now = new Date().toISOString();
      mb.status = status;
      if (TERMINAL_MEDIA_BUY_STATUSES.has(status)) {
        enforceMapCap(session.complyExtensions.forcedMediaBuyTerminalStates, mediaBuyId, 'media buy terminal states');
        session.complyExtensions.forcedMediaBuyTerminalStates.set(mediaBuyId, status);
      } else {
        session.complyExtensions.forcedMediaBuyTerminalStates.delete(mediaBuyId);
      }
      mb.complyControllerForced = true;
      mb.updatedAt = now;

      if (status === 'canceled') {
        mb.canceledAt = now;
        mb.canceledBy = 'seller';
        mb.cancellationReason = rejectionReason || 'Forced by comply test controller';
      }

      mb.history.push({
        revision: mb.revision,
        timestamp: now,
        actor: 'seller',
        action: `status_forced_to_${status}`,
        summary: `Comply test controller forced status to ${status}`,
      });

      const accountId = resolveAccountIdForRef(sessionKey, principal, mb.accountRef);
      if (accountId) {
        const change = recordAccountChange(principal, {
          resource: {
            type: 'media_buy',
            account_id: accountId,
            resource_id: mediaBuyId,
          },
          action: 'status_changed',
          origin: { kind: 'connected_platform', connection_id: 'conn_shared_training_platform' },
          resource_revision: mb.revision,
          changed_paths: ['/status'],
          repair: { task: 'get_media_buys' },
          summary: `Connected training platform changed media buy status from ${prev} to ${status}.`,
        });
        await emitAccountChangeRecordedWebhook(principal, change);
      }

      return { success: true, previous_state: prev, current_state: status, message: `Media buy ${mediaBuyId} transitioned from ${prev} to ${status}` };
    },

    async forceSessionStatus(sessionId, status, terminationReason) {
      const ext = session.complyExtensions;
      const siSession = ext.siSessions.get(sessionId);

      if (!siSession) {
        // Unknown sessions are implicitly active
        if (status === 'terminated' && !terminationReason) {
          throw new TestControllerError('INVALID_PARAMS', 'termination_reason is required when status = terminated');
        }
        enforceMapCap(ext.siSessions, sessionId, 'si sessions');
        ext.siSessions.set(sessionId, { status, terminationReason });
        return { success: true, previous_state: 'active', current_state: status, message: `Session ${sessionId} transitioned from active to ${status}` };
      }

      const prev = siSession.status;
      if (prev === status) {
        return { success: true, previous_state: prev, current_state: status, message: `Session ${sessionId} is already ${status}` };
      }

      validateTransition(SI_SESSION_TRANSITIONS, SI_SESSION_TERMINAL, prev, status, 'session');

      if (status === 'terminated' && !terminationReason) {
        throw new TestControllerError('INVALID_PARAMS', 'termination_reason is required when status = terminated');
      }

      siSession.status = status;
      if (terminationReason) siSession.terminationReason = terminationReason;
      return { success: true, previous_state: prev, current_state: status, message: `Session ${sessionId} transitioned from ${prev} to ${status}` };
    },

    async simulateDelivery(mediaBuyId, params) {
      const mb = findMediaBuy(session, mediaBuyId);
      if (!mb) {
        throw new TestControllerError('NOT_FOUND', `Media buy ${mediaBuyId} not found`, null);
      }

      if (TERMINAL_MEDIA_BUY_STATUSES.has(mb.status)) {
        throw new TestControllerError('INVALID_STATE', `Cannot simulate delivery for media buy in ${mb.status} state`, mb.status);
      }

      const impressions = params.impressions || 0;
      const clicks = params.clicks || 0;
      const conversions = params.conversions || 0;
      const reportedSpend = params.reported_spend;
      const typedParams = params as Record<string, unknown>;

      if (typedParams.viewability !== undefined && mb.packages.length !== 1) {
        throw new TestControllerError(
          'INVALID_PARAMS',
          'media-buy-scoped viewability is unambiguous only for a single-package buy',
        );
      }

      const deliveryDate = typedParams.delivery_date;
      if (deliveryDate !== undefined && !isCanonicalDeliveryDate(deliveryDate)) {
        throw new TestControllerError('INVALID_PARAMS', 'delivery_date must be a real calendar date in YYYY-MM-DD format');
      }

      if (typedParams.viewability !== undefined) {
        const schemaResult = await validateProtocolSchema(
          '/schemas/core/delivery-metrics.json',
          { viewability: typedParams.viewability },
        );
        if (!schemaResult.valid) {
          const first = schemaResult.errors[0];
          throw new TestControllerError(
            'INVALID_PARAMS',
            `viewability schema: ${first?.instancePath || '/viewability'} ${first?.message ?? 'is invalid'}`,
          );
        }
      }

      for (const [field, rowSchema] of [
        ['property_delivery', '/schemas/core/property-delivery-metrics.json'],
        ['installment_property_delivery', '/schemas/core/installment-property-delivery-metrics.json'],
      ] as const) {
        const rows = typedParams[field];
        if (rows === undefined) continue;
        if (mb.packages.length !== 1) {
          throw new TestControllerError('INVALID_PARAMS', `media-buy-scoped ${field} is unambiguous only for a single-package buy`);
        }
        if (deliveryDate !== undefined) {
          throw new TestControllerError('INVALID_PARAMS', `${field} is undated and cannot be combined with delivery_date`);
        }
        if (!Array.isArray(rows) || rows.length === 0) {
          throw new TestControllerError('INVALID_PARAMS', `${field} must be a non-empty array`);
        }
        for (const [index, row] of rows.entries()) {
          const schemaResult = await validateProtocolSchema(rowSchema, row);
          if (!schemaResult.valid) {
            const first = schemaResult.errors[0];
            throw new TestControllerError(
              'INVALID_PARAMS',
              `${field}[${index}] schema: ${first?.instancePath || '/'} ${first?.message ?? 'is invalid'}`,
            );
          }
        }
      }

      const distributionViolations = validateViewedSecondsDistributionSemantics(typedParams.viewability);
      if (distributionViolations.length > 0) {
        const first = distributionViolations[0];
        throw new TestControllerError(
          'INVALID_PARAMS',
          `${first.rule}: ${first.field} expected ${String(first.expected ?? 'valid distribution semantics')}`,
        );
      }

      const existing = getDeliverySimulation(session, mediaBuyId);
      if (deliveryDate !== undefined && (existing?.datedSimulations?.length ?? 0) >= SESSION_ENTRY_CAP) {
        throw new TestControllerError(
          'INVALID_STATE',
          `Cannot add more than ${SESSION_ENTRY_CAP} dated delivery simulations to one media buy`,
        );
      }

      const cumulative = getOrCreateDeliveryAccumulator(session, mediaBuyId, reportedSpend?.currency || mb.currency);

      cumulative.impressions += impressions;
      cumulative.clicks += clicks;
      if (typeof typedParams.plays === 'number') {
        cumulative.plays = (cumulative.plays ?? 0) + typedParams.plays;
      }
      cumulative.conversions += conversions;
      if (reportedSpend) {
        cumulative.reportedSpend.amount += reportedSpend.amount;
        cumulative.reportedSpend.currency = reportedSpend.currency;
      }
      applyExtendedDeliveryParams(cumulative, typedParams);
      if (deliveryDate !== undefined) {
        cumulative.datedSimulations ??= [];
        cumulative.datedSimulations.push({
          deliveryDate,
          metrics: deliverySimulationSnapshot(typedParams, reportedSpend?.currency || mb.currency),
          creativeAssignmentsByPackage: Object.fromEntries(
            mb.packages.map(pkg => [pkg.packageId, [...pkg.creativeAssignments]]),
          ),
        });
      } else {
        cumulative.hasUndatedSimulation = true;
      }

      const simulated: Record<string, unknown> = {};
      if (impressions) simulated.impressions = impressions;
      if (clicks) simulated.clicks = clicks;
      if (reportedSpend) simulated.reported_spend = reportedSpend;
      if (conversions) simulated.conversions = conversions;
      if (typedParams.conversion_value !== undefined) simulated.conversion_value = typedParams.conversion_value;
      if (typedParams.commissionable_value !== undefined) simulated.commissionable_value = typedParams.commissionable_value;
      if (typedParams.reach !== undefined) simulated.reach = typedParams.reach;
      if (typedParams.frequency !== undefined) simulated.frequency = typedParams.frequency;
      if (typedParams.reach_unit !== undefined) simulated.reach_unit = typedParams.reach_unit;
      if (typedParams.reach_window !== undefined) simulated.reach_window = typedParams.reach_window;
      if (typedParams.viewability !== undefined) simulated.viewability = typedParams.viewability;
      if (typedParams.plays !== undefined) simulated.plays = typedParams.plays;
      if (typedParams.dooh_metrics !== undefined) simulated.dooh_metrics = typedParams.dooh_metrics;
      if (typedParams.property_delivery !== undefined) simulated.property_delivery = typedParams.property_delivery;
      if (typedParams.installment_property_delivery !== undefined) simulated.installment_property_delivery = typedParams.installment_property_delivery;
      if (typedParams.is_final !== undefined) simulated.is_final = typedParams.is_final;
      if (typedParams.finalized_at !== undefined) simulated.finalized_at = typedParams.finalized_at;
      if (typedParams.measurement_window !== undefined) simulated.measurement_window = typedParams.measurement_window;
      if (deliveryDate !== undefined) simulated.delivery_date = deliveryDate;

      return {
        success: true,
        simulated,
        cumulative: {
          impressions: cumulative.impressions,
          clicks: cumulative.clicks,
          reported_spend: cumulative.reportedSpend,
          conversions: cumulative.conversions,
          ...extendedDeliverySnapshot(cumulative),
        },
        message: `Delivery simulated for ${mediaBuyId}: ${impressions} impressions, ${clicks} clicks${reportedSpend ? `, $${reportedSpend.amount.toFixed(2)} spend` : ''}`,
      };
    },

    async simulateBudgetSpend(params) {
      const { account_id: accountId, media_buy_id: mediaBuyId, spend_percentage: spendPercentage } = params;

      if (spendPercentage < 0 || spendPercentage > 100) {
        throw new TestControllerError('INVALID_PARAMS', 'spend_percentage must be between 0 and 100');
      }

      let budgetAmount = 0;
      let currency = 'USD';
      const entityId = mediaBuyId || accountId!;

      if (mediaBuyId) {
        const mb = findMediaBuy(session, mediaBuyId);
        if (!mb) {
          throw new TestControllerError('NOT_FOUND', `Media buy ${mediaBuyId} not found`, null);
        }
        budgetAmount = mb.packages.reduce((sum, pkg) => sum + pkg.budget, 0);
        currency = mb.currency;
      } else {
        for (const [, mb] of session.mediaBuys) {
          if (mb.accountRef?.account_id === accountId) {
            budgetAmount += mb.packages.reduce((sum, pkg) => sum + pkg.budget, 0);
            currency = mb.currency;
          }
        }
      }

      if (budgetAmount <= 0) {
        throw new TestControllerError('INVALID_PARAMS', `No budget configured for ${mediaBuyId ? 'media buy' : 'account'} ${entityId}`);
      }

      const computedSpend = Math.round(budgetAmount * (spendPercentage / 100) * 100) / 100;

      const ext = session.complyExtensions;
      enforceMapCap(ext.budgetSimulations, entityId, 'budget simulations');
      ext.budgetSimulations.set(entityId, {
        spendPercentage,
        computedSpend: { amount: computedSpend, currency },
        budget: { amount: budgetAmount, currency },
      });

      return {
        success: true,
        simulated: {
          spend_percentage: spendPercentage,
          computed_spend: { amount: computedSpend, currency },
          budget: { amount: budgetAmount, currency },
        },
        message: `Budget for ${entityId} set to ${spendPercentage}% consumed ($${computedSpend.toFixed(2)} of $${budgetAmount.toFixed(2)})`,
      };
    },

    // ── Seed scenarios (spec: storyboard fixtures block) ──────────────
    // Fixtures are permissive objects (spec: additionalProperties: true).
    // Each seed method merges the fixture on top of sensible defaults and
    // stores in the session. Idempotency (same ID + equivalent fixture
    // returns success, same ID + different fixture returns INVALID_STATE)
    // is enforced by the SDK's seed cache wired in handleComplyTestController.

    async seedProduct(productId, fixture) {
      const ext = session.complyExtensions;
      enforceMapCap(ext.seededProducts, productId, 'seeded products');
      // fixture.availability is seller-internal booking calendar state (spec:
      // flexible-window availability discovery), not a Product response field.
      // Split it out so it never round-trips through get_products/list_products.
      const { availability, ...productFields } = (fixture ?? {}) as Record<string, unknown> & {
        availability?: unknown;
      };
      ext.seededProducts.set(productId, { product_id: productId, ...productFields });
      if (availability !== undefined) {
        ext.seededProductAvailability.set(productId, parseSeededProductAvailability(productId, availability));
      }
    },

    async seedPricingOption(productId, pricingOptionId, fixture) {
      const ext = session.complyExtensions;
      const key = `${productId}:${pricingOptionId}`;
      enforceMapCap(ext.seededPricingOptions, key, 'seeded pricing options');
      ext.seededPricingOptions.set(key, {
        product_id: productId,
        pricing_option_id: pricingOptionId,
        ...(fixture ?? {}),
      });
    },

    async seedCreative(creativeId, fixture) {
      const fx = (fixture ?? {}) as Record<string, unknown>;
      enforceMapCap(session.creatives, creativeId, 'creatives');
      const existing = session.creatives.get(creativeId)
        ?? getSharedAccountCreative(controllerAccountId, creativeId);
      const now = new Date().toISOString();
      const fixtureFormatId = fx.format_id as CreativeState['formatId'];
      const formatKind = (fx.format_kind as string | undefined)
        ?? existing?.formatKind
        ?? (storyboardCompat?.version !== '3.0' && fixtureFormatId?.id === 'existing_post'
          ? 'video_hosted'
          : undefined)
        ?? (storyboardCompat?.version !== '3.0' && fixtureFormatId?.id === 'html5_bundle'
          ? 'html5'
          : undefined)
        ?? (fixtureFormatId || existing?.formatId ? undefined : 'image');
      const formatOptionRef = (fx.format_option_ref as Record<string, unknown> | undefined) ?? existing?.formatOptionRef;
      const formatId = fixtureFormatId ?? existing?.formatId;
      const storedCreative: CreativeState = {
        creativeId,
        ...(controllerAccountId && { accountId: controllerAccountId }),
        ...(controllerAccountRef && { accountRef: controllerAccountRef }),
        controllerSeeded: true,
        ...(formatId && { formatId }),
        formatKind,
        formatOptionRef,
        name: (fx.name as string | undefined) ?? existing?.name,
        status: (fx.status as string | undefined) ?? existing?.status ?? 'approved',
        syncedAt: existing?.syncedAt ?? now,
        manifest: (fx.manifest as CreativeState['manifest']) ?? existing?.manifest,
        pricingOptionId: (fx.pricing_option_id as string | undefined) ?? existing?.pricingOptionId,
      };
      session.creatives.set(creativeId, storedCreative);
      if (controllerAccountId) {
        upsertSharedAccountCreative(controllerAccountId, storedCreative);
        const change = recordAccountChange(principal, {
          resource: {
            type: 'creative',
            account_id: controllerAccountId,
            resource_id: creativeId,
          },
          action: existing ? 'updated' : 'created',
          origin: { kind: 'connected_platform', connection_id: 'conn_shared_training_platform' },
          changed_paths: existing ? ['/name', '/status', '/manifest'] : undefined,
          repair: { task: 'list_creatives' },
          summary: existing
            ? 'Connected training platform updated a creative.'
            : 'Connected training platform added a creative.',
        });
        await emitAccountChangeRecordedWebhook(principal, change);
      }
    },

    async seedPlan(planId, fixture) {
      const fx = (fixture ?? {}) as Record<string, unknown>;
      enforceMapCap(session.governancePlans, planId, 'governance plans');
      const existing = session.governancePlans.get(planId);
      const fxBudget = (fx.budget as Record<string, unknown> | undefined) ?? {};
      const fxFlight = (fx.flight as { start?: string; end?: string } | undefined) ?? {};
      const now = new Date().toISOString();
      const defaultFlightEnd = new Date(Date.now() + 90 * 86_400_000).toISOString();
      session.governancePlans.set(planId, {
        planId,
        ownerAgentUrl: existing?.ownerAgentUrl ?? principal ?? 'https://agenticadvertising.org/training-controller',
        version: (fx.version as number | undefined) ?? existing?.version ?? 1,
        status: (fx.status as GovernancePlanState['status']) ?? existing?.status ?? 'active',
        brand: (fx.brand as BrandReference) ?? existing?.brand ?? { domain: 'acmeoutdoor.example' },
        objectives: (fx.objectives as string | undefined) ?? existing?.objectives ?? 'seeded plan',
        budget: {
          total: (fxBudget.total as number | undefined) ?? existing?.budget.total ?? 0,
          currency: (fxBudget.currency as string | undefined) ?? existing?.budget.currency ?? 'USD',
          reallocationThreshold:
            (fxBudget.reallocation_threshold as number | undefined)
            ?? existing?.budget.reallocationThreshold
            ?? 0,
          reallocationUnlimited:
            (fxBudget.reallocation_unlimited as boolean | undefined)
            ?? existing?.budget.reallocationUnlimited
            ?? false,
          accountingMode:
            (fxBudget.accounting_mode as GovernancePlanState['budget']['accountingMode'] | undefined)
            ?? existing?.budget.accountingMode
            ?? 'gross_commitment',
          perSellerMaxPct:
            (fxBudget.per_seller_max_pct as number | undefined) ?? existing?.budget.perSellerMaxPct,
          allocations:
            (fxBudget.allocations as GovernancePlanState['budget']['allocations'])
            ?? existing?.budget.allocations,
        },
        humanReviewRequired:
          (fx.human_review_required as boolean | undefined) ?? existing?.humanReviewRequired ?? false,
        humanReviewAutoFlippedBy: existing?.humanReviewAutoFlippedBy ?? [],
        humanOverride: existing?.humanOverride,
        policyCategories: (fx.policy_categories as string[] | undefined) ?? existing?.policyCategories,
        revisionHistory: existing?.revisionHistory ?? [],
        flight: {
          start: fxFlight.start ?? existing?.flight.start ?? now,
          end: fxFlight.end ?? existing?.flight.end ?? defaultFlightEnd,
        },
        mode: (fx.mode as GovernancePlanState['mode']) ?? existing?.mode ?? 'enforce',
        committedBudget: existing?.committedBudget ?? 0,
        committedByType: existing?.committedByType ?? {},
        syncedAt: existing?.syncedAt ?? now,
        planAsSupplied: existing?.planAsSupplied ?? (fx as Record<string, unknown>),
      });
    },

    async seedMediaBuy(mediaBuyId, fixture) {
      const fx = (fixture ?? {}) as Record<string, unknown>;
      enforceMapCap(session.mediaBuys, mediaBuyId, 'media buys');
      const existing = session.mediaBuys.get(mediaBuyId);
      const now = new Date().toISOString();
      const startTime = (fx.start_time as string | undefined) ?? existing?.startTime ?? now;
      const endTime =
        (fx.end_time as string | undefined)
        ?? existing?.endTime
        ?? new Date(Date.now() + 30 * 86_400_000).toISOString();
      const packages = Array.isArray(fx.packages)
        ? fx.packages
            .filter(pkg => pkg && typeof pkg === 'object' && !Array.isArray(pkg))
            .map(pkg => normalizeSeedPackage(pkg as Record<string, unknown>, startTime, endTime))
        : existing?.packages ?? [];
      const acceptedProposal = isRecord(fx.accepted_proposal)
        ? structuredClone(fx.accepted_proposal) as unknown as NonNullable<MediaBuyState['acceptedProposal']>
        : existing?.acceptedProposal;
      session.mediaBuys.set(mediaBuyId, {
        mediaBuyId,
        accountRef:
          (fx.account as AccountRef | undefined)
          ?? existing?.accountRef
          ?? { brand: { domain: 'acmeoutdoor.example' } },
        brandRef: (fx.brand as BrandRef | undefined) ?? existing?.brandRef,
        status: (fx.status as string | undefined) ?? existing?.status ?? 'active',
        currency: (fx.currency as string | undefined) ?? existing?.currency ?? 'USD',
        packages,
        ...(acceptedProposal && { acceptedProposal }),
        availableActions: normalizeAvailableActions(fx.available_actions) ?? existing?.availableActions,
        startTime,
        endTime,
        revision: existing?.revision ?? 1,
        confirmedAt: existing?.confirmedAt ?? now,
        context: isRecord(fx.context) ? fx.context : existing?.context,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        history: existing?.history ?? [{
          revision: 1,
          timestamp: now,
          actor: 'seller',
          action: 'seeded',
          summary: 'Media buy seeded via comply_test_controller.seed_media_buy',
        }],
      });
    },
  };
}

// ── Local scenarios (not in SDK's CONTROLLER_SCENARIOS yet) ───────

/** Scenarios this wrapper handles before delegating to the SDK dispatcher. The SDK's
 * internal `CONTROLLER_SCENARIOS` registry is finite; new scenarios from spec PRs
 * land here until the SDK adopts them. Merged into list_scenarios responses so
 * storyboards can detect support, while the wire input remains an open string.
 *
 * TODO: when the SDK ships native `force_create_media_buy_arm` (tracked at
 * adcontextprotocol/adcp-client — the dedup below means it is safe to leave this
 * entry in place during the transition; remove once a release has landed and the
 * cross-impl tests no longer rely on it). */
const LOCAL_SCENARIOS = [
  'reset_state',
  'reporting_subscription_probe',
  'expire_account_change_cursor',
  'force_create_media_buy_arm',
  'force_media_buy_confirmation',
  'force_get_products_arm',
  'force_get_signals_arm',
  'force_task_completion',
  'force_creative_purge',
  'force_wholesale_feed_webhook',
  'seed_account',
  'seed_rights_grant',
  'seed_creative_format',
  'seed_measurement_catalog',
  'compact_product_lifecycle_probe',
  'compact_direct_buy_lifecycle_probe',
  'reporting_core_lifecycle_probe',
  'reliable_reporting_core_integrity_probe',
  'reliable_reporting_managed_delivery_probe',
  'reliable_reporting_reconciled_billing_probe',
  'query_provenance_audit_observations',
  'query_account_governance_binding',
  'evaluate_distributed_brand_resolution',
  'verify_governance_token',
  'force_hold_unavailable',
] as const;

async function resolveOrCreateReportingProbeAccount(
  args: ToolArgs,
  ctx: TrainingContext,
): Promise<{ accountId: string; account: AccountRef }> {
  if (!args.account || args.account.sandbox !== true) throw new Error('Reporting probes require a sandbox account.');
  const account = normalizeControllerAccountRef(args.account);
  const existing = await resolveReportingAccountDurably(ctx.principal, account);
  if (existing) return { accountId: existing.accountId, account: existing.account };
  const accountId = typeof account.account_id === 'string' && account.account_id.length > 0
    ? account.account_id
    : 'reporting_core_lab';
  return { accountId, account };
}

async function handleCompactLifecycleProbe(
  scenario: 'compact_product_lifecycle_probe' | 'compact_direct_buy_lifecycle_probe',
  fixtureSession: SessionState,
  params: Record<string, unknown>,
  ctx: TrainingContext,
): Promise<object> {
  const lifecycleSession = await getSession(sessionKeyFromArgs(
    {},
    ctx.mode,
    ctx.userId,
    ctx.moduleId,
    ctx.principal ?? 'anonymous',
  ));
  const operation = typeof params.operation === 'string' ? params.operation : undefined;
  if (operation === 'prepare') {
    const productId = typeof params.product_id === 'string' ? params.product_id : undefined;
    if (!productId) {
      return {
        success: false,
        error: 'INVALID_PARAMS',
        error_detail: `${scenario} prepare requires params.product_id`,
      };
    }
    const product = fixtureSession.complyExtensions.seededProducts.get(productId);
    const pricing = [...fixtureSession.complyExtensions.seededPricingOptions]
      .filter(([key]) => key.startsWith(`${productId}:`));
    if (!product || pricing.length === 0) {
      return {
        success: false,
        error: 'INVALID_STATE',
        error_detail: `Fixture pre-flight did not seed product and pricing for ${productId}`,
      };
    }
    // Compact proposal operations intentionally omit account after the first
    // request and address state by authenticated principal. Promote only the
    // explicitly prepared fixture into that principal partition; never copy
    // unrelated controller fixtures or entity state across the boundary.
    enforceMapCap(lifecycleSession.complyExtensions.seededProducts, productId, 'seeded products');
    const preparedProduct = structuredClone(product);
    if (scenario === 'compact_product_lifecycle_probe') {
      const allowedActions = Array.isArray(preparedProduct.allowed_actions)
        ? preparedProduct.allowed_actions
        : [];
      if (!allowedActions.some(action => (
        isRecord(action)
        && action.action === 'decrease_budget'
        && Array.isArray(action.modes)
        && action.modes.includes('self_serve')
      ))) {
        preparedProduct.allowed_actions = [
          ...allowedActions,
          { action: 'decrease_budget', modes: ['self_serve'] },
        ];
      }
    }
    fixtureSession.complyExtensions.seededProducts.set(productId, structuredClone(preparedProduct));
    lifecycleSession.complyExtensions.seededProducts.set(productId, preparedProduct);
    for (const [key, option] of pricing) {
      enforceMapCap(lifecycleSession.complyExtensions.seededPricingOptions, key, 'seeded pricing options');
      lifecycleSession.complyExtensions.seededPricingOptions.set(key, structuredClone(option));
    }
    return {
      success: true,
      simulated: {
        prepared: true,
        product_id: productId,
      },
      message: `Prepared ${productId} for the compact lifecycle storyboard`,
    };
  }

  if (scenario === 'compact_product_lifecycle_probe' && operation === 'expire_proposal') {
    const proposalId = typeof params.proposal_id === 'string' ? params.proposal_id : undefined;
    if (!proposalId) {
      return {
        success: false,
        error: 'INVALID_PARAMS',
        error_detail: 'compact_product_lifecycle_probe expire_proposal requires params.proposal_id',
      };
    }
    const proposalSession = await getSession(sessionKeyFromArgs(
      { account: { account_id: ctx.proposalRefinementScope?.account_id ?? 'public_sandbox' } },
      ctx.mode,
      ctx.userId,
      ctx.moduleId,
      ctx.proposalRefinementScope?.principal_id
        ?? (ctx.authenticatedAgentUrl ? `agent:${ctx.authenticatedAgentUrl}` : ctx.principal)
        ?? 'anonymous',
    ));
    const scopedRecord = proposalSession.proposalRefinementRecords.get(proposalId);
    const recordSession = scopedRecord ? proposalSession : lifecycleSession;
    const record = scopedRecord
      ?? lifecycleSession.proposalRefinementRecords.get(proposalId);
    if (!record) {
      return {
        success: false,
        error: 'NOT_FOUND',
        error_detail: `Proposal ${proposalId} was not found`,
      };
    }
    const expiresAt = record.proposal.expires_at;
    if (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))) {
      return {
        success: false,
        error: 'INVALID_STATE',
        error_detail: `Proposal ${proposalId} has no valid expires_at`,
      };
    }
    const targetTime = new Date(Date.parse(expiresAt) + 1_000).toISOString();
    // The training sandbox does not own a virtual process clock. Persist an
    // already-past deadline so every subsequent execution path observes the
    // same processed lapse represented by target_time.
    const expiredAt = new Date(Date.now() - 1_000).toISOString();
    recordSession.proposalRefinementRecords.set(proposalId, {
      ...record,
      version: record.version + 1,
      activeHold: undefined,
      proposal: { ...record.proposal, expires_at: expiredAt },
    });
    if (recordSession.lastGetProductsContext?.proposals) {
      recordSession.lastGetProductsContext = {
        ...recordSession.lastGetProductsContext,
        proposals: recordSession.lastGetProductsContext.proposals.map(proposal => (
          proposal.proposal_id === proposalId
            ? { ...proposal, expires_at: expiredAt }
            : proposal
        )),
      };
    }
    return {
      success: true,
      simulated: {
        expiry_processed: true,
        proposal_id: proposalId,
        target_time: targetTime,
      },
      message: `Processed proposal ${proposalId} after its hold deadline`,
    };
  }

  return {
    success: false,
    error: 'INVALID_PARAMS',
    error_detail: `Unsupported ${scenario} operation: ${String(operation)}`,
  };
}

/**
 * Deterministic reporting lab: the virtual clock starts after a closed
 * period but before its SLA, can cross the overdue boundaries, then publishes
 * a successful empty report. It is intentionally controller-only: normal
 * reporting configurations use the real clock and never backdate activation.
 */
async function handleReportingCoreLifecycleProbe(
  args: ToolArgs,
  params: Record<string, unknown>,
  ctx: TrainingContext,
): Promise<object> {
  const operation = typeof params.operation === 'string' ? params.operation : undefined;
  let accountId: string;
  let account: AccountRef;
  try {
    ({ accountId, account } = await resolveOrCreateReportingProbeAccount(args, ctx));
  } catch {
    return {
      success: false,
      error: 'INVALID_STATE',
      error_detail: 'reporting_core_lifecycle_probe requires a caller-owned sandbox account with reporting configured',
    };
  }
  return await withDurableReportingLedger(ctx.principal, accountId, true, () => {
  try {
    if (operation === 'prepare') {
      return {
        success: true,
        simulated: prepareReportingCoreLifecycleProbe(ctx.principal, accountId),
        message: 'Prepared one elapsed reporting period before its delivery SLA; it is visible with no revision.',
      };
    }
    if (operation === 'probe_scheduler_dst') {
      return {
        success: true,
        simulated: probeReportingSourceCalendarDst(ctx.principal, accountId),
        message: 'Ran the installed source-timezone scheduler across both 2026 DST transitions.',
      };
    }
    if (operation === 'advance_time') {
      const targetHealth = params.target_health;
      if (targetHealth !== 'delayed' && targetHealth !== 'action_required') {
        return {
          success: false,
          error: 'INVALID_PARAMS',
          error_detail: 'reporting_core_lifecycle_probe advance_time requires params.target_health: delayed or action_required',
        };
      }
      return {
        success: true,
        simulated: advanceReportingCoreLifecycleProbe(ctx.principal, accountId, targetHealth),
        message: `Advanced the reporting ledger clock to ${targetHealth}.`,
      };
    }
    if (operation === 'publish_zero_row') {
      return {
        success: true,
        simulated: publishZeroRowReportingCoreLifecycleProbe(ctx.principal, accountId),
        message: 'Published a zero-row immutable Core revision for the original obligation.',
      };
    }
    if (operation === 'publish_nonempty') {
      return {
        success: true,
        simulated: publishReportingCoreLifecycleProbeVector(ctx.principal, accountId),
        message: 'Published a deterministic non-empty immutable Core revision for exact-read verification.',
      };
    }
    if (operation === 'restate_snapshot') {
      return {
        success: true,
        simulated: restateReportingCoreLifecycleProbeSnapshot(ctx.principal, accountId),
        message: 'Published a new immutable snapshot revision superseding the current snapshot.',
      };
    }
    if (operation === 'restate_after_received') {
      const receivedRevisionId = params.received_reporting_revision_id;
      const advanceTo = params.advance_to ?? 'within_grace';
      if (typeof receivedRevisionId !== 'string' || receivedRevisionId.length === 0) {
        return {
          success: false,
          error: 'INVALID_PARAMS',
          error_detail: 'reporting_core_lifecycle_probe restate_after_received requires params.received_reporting_revision_id',
        };
      }
      if (advanceTo !== 'within_grace' && advanceTo !== 'past_grace') {
        return {
          success: false,
          error: 'INVALID_PARAMS',
          error_detail: 'reporting_core_lifecycle_probe restate_after_received accepts params.advance_to: within_grace or past_grace',
        };
      }
      return {
        success: true,
        simulated: restateAfterReceivedReportingCoreLifecycleProbe(ctx.principal, accountId, receivedRevisionId, advanceTo),
        message: `Restated the revision the caller received and left the clock ${advanceTo === 'past_grace' ? 'past' : 'inside'} the stale-received grace window.`,
      };
    }
    if (operation === 'omit_obligation') {
      return {
        success: true,
        simulated: omitReportingCoreObligationProbe(ctx.principal, accountId),
        message: 'Prepared a deliberately omitted elapsed obligation for buyer-side denominator reconciliation.',
      };
    }
    if (operation === 'advance_past_status_deadline') {
      return {
        success: true,
        simulated: advancePastConsumerStatusDeadlineProbe(ctx.principal, accountId),
        message: 'Advanced past the buyer consumer-status deadline without recording any statement.',
      };
    }
    if (operation === 'advance_past_escalation') {
      return {
        success: true,
        simulated: advancePastConsumerMismatchEscalationProbe(ctx.principal, accountId),
        message: 'Advanced past the open consumer-status mismatch escalation boundary.',
      };
    }
  } catch (error) {
    return {
      success: false,
      error: 'INVALID_STATE',
      error_detail: error instanceof Error ? error.message : 'Unable to update reporting lifecycle fixture',
    };
  }
  return {
    success: false,
    error: 'INVALID_PARAMS',
    error_detail: 'reporting_core_lifecycle_probe requires params.operation: prepare, advance_time, publish_zero_row, publish_nonempty, restate_snapshot, restate_after_received, omit_obligation, advance_past_status_deadline, or advance_past_escalation',
  };
  }, account);
}

async function handleReliableReportingCoreIntegrityProbe(
  args: ToolArgs,
  params: Record<string, unknown>,
  ctx: TrainingContext,
): Promise<object> {
  const operation = typeof params.operation === 'string' ? params.operation : undefined;
  let accountId: string;
  let account: AccountRef;
  try {
    ({ accountId, account } = await resolveOrCreateReportingProbeAccount(args, ctx));
  } catch {
    return {
      success: false,
      error: 'INVALID_STATE',
      error_detail: 'reliable_reporting_core_integrity_probe requires a caller-owned sandbox account',
    };
  }
  return withDurableReportingLedger(ctx.principal, accountId, true, () => {
    try {
      if (operation === 'prepare') {
        return {
          success: true,
          simulated: prepareReliableReportingCoreIntegrityProbe(ctx.principal, accountId),
          message: 'Prepared one daily official Core obligation in the upstream source timezone.',
        };
      }
      if (operation === 'probe_scheduler_dst') {
        return {
          success: true,
          simulated: probeReportingSourceCalendarDst(ctx.principal, accountId),
          message: 'Ran the installed source-timezone scheduler across both 2026 DST transitions.',
        };
      }
      if (operation === 'publish_official_adjustment') {
        return {
          success: true,
          simulated: publishReliableReportingCoreIntegrityCorrection(ctx.principal, accountId),
          message: 'Published the official close and a later Core adjustment with out-of-order duplicate doorbells.',
        };
      }
    } catch (error) {
      return {
        success: false,
        error: 'INVALID_STATE',
        error_detail: error instanceof Error ? error.message : 'Unable to update Reliable Reporting integrity fixture',
      };
    }
    return {
      success: false,
      error: 'INVALID_PARAMS',
    error_detail: 'reliable_reporting_core_integrity_probe requires params.operation: prepare, probe_scheduler_dst, or publish_official_adjustment',
    };
  }, account);
}

async function handleReliableReportingManagedDeliveryProbe(
  args: ToolArgs,
  params: Record<string, unknown>,
  ctx: TrainingContext,
): Promise<object> {
  const operation = typeof params.operation === 'string' ? params.operation : undefined;
  let accountId: string;
  let account: AccountRef;
  try {
    ({ accountId, account } = await resolveOrCreateReportingProbeAccount(args, ctx));
  } catch {
    return { success: false, error: 'INVALID_STATE', error_detail: 'Managed Delivery probe requires a caller-owned sandbox account.' };
  }
  return withDurableReportingLedger(ctx.principal, accountId, true, () => {
    try {
      if (operation === 'prepare') {
        return {
          success: true,
          simulated: prepareReliableReportingManagedDeliveryProbe(ctx.principal, accountId),
          message: 'Prepared one verified managed dataset materialization.',
        };
      }
      if (operation === 'suppress_readiness' || operation === 'advance_within_retention' || operation === 'revoke_access') {
        return {
          success: true,
          simulated: updateReliableReportingManagedDeliveryProbe(ctx.principal, accountId, operation),
          message: `Applied Managed Delivery probe operation ${operation}.`,
        };
      }
    } catch (error) {
      return { success: false, error: 'INVALID_STATE', error_detail: error instanceof Error ? error.message : 'Managed Delivery probe failed.' };
    }
    return { success: false, error: 'INVALID_PARAMS', error_detail: 'Managed Delivery probe requires prepare, suppress_readiness, advance_within_retention, or revoke_access.' };
  }, account);
}

async function handleReliableReportingReconciledBillingProbe(
  args: ToolArgs,
  params: Record<string, unknown>,
  ctx: TrainingContext,
): Promise<object> {
  const operation = typeof params.operation === 'string' ? params.operation : undefined;
  let accountId: string;
  let account: AccountRef;
  try {
    ({ accountId, account } = await resolveOrCreateReportingProbeAccount(args, ctx));
  } catch {
    return { success: false, error: 'INVALID_STATE', error_detail: 'Reconciled Billing probe requires a caller-owned sandbox account.' };
  }
  return withDurableReportingLedger(ctx.principal, accountId, true, () => {
    try {
      if (operation === 'prepare') {
        return {
          success: true,
          simulated: prepareReliableReportingReconciledBillingProbe(ctx.principal, accountId),
          message: 'Prepared one verified official billing revision and materialization.',
        };
      }
      if (operation === 'publish_adjustment') {
        return {
          success: true,
          simulated: publishReliableReportingReconciledAdjustments(ctx.principal, accountId),
          message: 'Published two content-addressed post-official billing adjustments.',
        };
      }
    } catch (error) {
      return { success: false, error: 'INVALID_STATE', error_detail: error instanceof Error ? error.message : 'Reconciled Billing probe failed.' };
    }
    return { success: false, error: 'INVALID_PARAMS', error_detail: 'Reconciled Billing probe requires prepare or publish_adjustment.' };
  }, account);
}

function localScenariosFor(ctx: TrainingContext): string[] {
  const scenarios = ctx.storyboardCompat?.version === '3.0'
    ? LOCAL_SCENARIOS.filter(s => s !== 'force_creative_purge' && s !== 'force_wholesale_feed_webhook' && s !== 'seed_rights_grant' && s !== 'query_provenance_audit_observations' && s !== 'query_account_governance_binding' && s !== 'force_media_buy_confirmation')
    : supportsSalesFixedRate(ctx.servedAdcpVersion)
      ? [...LOCAL_SCENARIOS]
      : LOCAL_SCENARIOS.filter(s => s !== 'force_media_buy_confirmation');
  const currentOnly = supportsReliableReporting(ctx.servedAdcpVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION)
    ? scenarios
    : scenarios.filter(s => (
      s !== 'reporting_core_lifecycle_probe'
      && s !== 'reliable_reporting_core_integrity_probe'
      && s !== 'reliable_reporting_managed_delivery_probe'
      && s !== 'reliable_reporting_reconciled_billing_probe'
    ));
  const withChangeFeed = supportsAccountChangeFeed(ctx.servedAdcpVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION)
    ? currentOnly
    : currentOnly.filter(s => s !== 'expire_account_change_cursor');
  // Experimental 3.3 holds (media_buy.hold_policy).
  return holdsServed(ctx) ? withChangeFeed : withChangeFeed.filter(s => s !== FORCE_HOLD_UNAVAILABLE);
}

/**
 * verify_governance_token — run the JWS-profile seller verification checklist
 * against a supplied governance_context and return a per-step pass/fail trace.
 * The training agent is otherwise an issuer with no verification surface, so
 * this is what lets an S6 learner observe a token being ACCEPTED (valid) or
 * REJECTED (tampered → signature; wrong seller → aud; revoked kid → revocation).
 *
 * The verifier always checks against this seller's own fixed canonical aud —
 * the caller never supplies the reference value of a security check. The
 * rejection demos are shown by MINTING the offending token, not by moving the
 * verifier's goalposts.
 *
 * params: { token?, mode?: 'verify'|'revoked_demo'|'wrong_aud_demo',
 *           tamper?: 'signature'|'sub'|<anything-else> }
 */
// This is a sandbox teaching fixture, not an authorization guard for the
// controller route. Name it accordingly so static analysis does not mistake
// scenario dispatch for a user-controlled permission check.
async function handleInspectGovernanceTokenFixture(rawArgs: Record<string, unknown>): Promise<object> {
  const params = (rawArgs.params ?? {}) as Record<string, unknown>;
  const mode = typeof params.mode === 'string' ? params.mode : 'verify';
  let token = typeof params.token === 'string' ? params.token : undefined;
  let note: string | undefined;
  if (mode === 'revoked_demo') {
    token = await mintRevokedDemoToken();
    note = 'Minted a token signed under a deliberately-revoked sandbox governance kid — watch the revocation step reject it.';
  } else if (mode === 'wrong_aud_demo') {
    token = await mintWrongAudDemoToken();
    note = 'Minted a validly-signed token bound to a different seller (aud) — watch the aud step reject it (confused deputy).';
  }
  if (!token) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'Provide params.token (a governance_context from sync_plans -> intent check_governance), or set params.mode to "revoked_demo" (revocation rejection) or "wrong_aud_demo" (confused-deputy aud rejection) to mint a demo token to verify. Add params.tamper to mutate a claim and watch the signature step reject it.',
    };
  }
  const tamper = typeof params.tamper === 'string' ? params.tamper : undefined;
  if (tamper) token = tamperGovernanceToken(token, tamper);
  const result = await inspectGovernanceTokenForTraining(token);
  return {
    success: true,
    verdict: result.verdict,
    error_code: result.error_code,
    checklist: result.steps,
    ...(note ? { note } : {}),
    ...(tamper ? { tampered: tamper } : {}),
  };
}

/** Mutate a token to demonstrate rejection. Any payload edit breaks the signature
 * (step 7); 'signature' corrupts the signature segment directly. */
function tamperGovernanceToken(token: string, what: string): string {
  const parts = token.split('.');
  if (parts.length !== 3) return token;
  if (what === 'signature') {
    const sig = parts[2];
    return `${parts[0]}.${parts[1]}.${sig.slice(0, -1)}${sig.slice(-1) === 'A' ? 'B' : 'A'}`;
  }
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    // Mutate a FIXED claim (never a user-controlled property name — that would
    // be property injection). Any payload edit breaks the signature, which is
    // the whole teaching point; `what` only selects which fixed claim to alter.
    if (what === 'sub') claims.sub = 'plan-swapped';
    else claims.aud = 'https://attacker.example/sales';
    return `${parts[0]}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${parts[2]}`;
  } catch {
    return token;
  }
}

// ── Tool definition ───────────────────────────────────────────────

// JSON Schema equivalent of the SDK's `TOOL_INPUT_SHAPE`, extended with
// top-level `account` (sandbox gate) and `brand` (session keying) — both
// exempt extensions per the SDK's documented wrapper pattern.
export const COMPLY_TEST_CONTROLLER_TOOL = {
  name: 'comply_test_controller',
  description: 'Forces seller-side state transitions that a buyer agent cannot trigger directly — creative review outcomes, account status changes, delivery data, budget consumption. Sandbox only (requires account.sandbox: true). NOT for normal buyer operations. Call with scenario: "list_scenarios" first to see available scenarios and required params.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  execution: { taskSupport: 'forbidden' as const },
  inputSchema: {
    type: 'object' as const,
    properties: {
      scenario: {
        type: 'string',
        description: 'The seller-side transition to trigger. Call list_scenarios to discover supported values.',
      },
      params: {
        type: 'object',
        description: 'Scenario-specific parameters. Call list_scenarios to see required and optional params per scenario. Omit for list_scenarios.',
      },
      account: {
        type: 'object',
        properties: {
          sandbox: { type: 'boolean', const: true },
        },
        required: ['sandbox'],
        additionalProperties: true,
      },
      brand: { type: 'object' },
    },
    required: ['scenario', 'account'],
  },
};

// ── Main handler ──────────────────────────────────────────────────

// Sanitizer note: the framework path registers this tool via `customTools`,
// which bypasses the SDK dispatcher's `finalize()` + `sanitizeAdcpErrorEnvelope`
// applied to spec tools. Today this handler never emits an `adcp_error`
// envelope (its only error shape is the scenario-level `{ success: false,
// error: '<code>' }` shape handleTestControllerRequest owns, plus the
// hand-rolled `{ success: false, error: 'FORBIDDEN' }` below), so the missing
// sanitizer is not a live leak. If a future edit ever returns `{ adcp_error:
// { code: 'IDEMPOTENCY_CONFLICT', recovery, ... } }` (or any code with a
// restricted ADCP_ERROR_FIELD_ALLOWLIST entry), route it through
// `@adcp/sdk/server`'s `adcpError()` builder — the builder filters at
// construction time and gives the dispatcher's invariant the same guarantee
// spec tools get for free.
export async function handleComplyTestController(args: ToolArgs, ctx: TrainingContext): Promise<object> {
  const rawArgs = args as Record<string, unknown>;

  // Sandbox gate — the caller's assertion is required but is not itself an
  // authorization grant. The training agent is sandbox-only, so requiring
  // the explicit flag keeps this reference implementation fail-closed and
  // aligned with the published comply_test_controller request schema.
  const account = rawArgs.account as { sandbox?: boolean } | undefined;
  const params = (rawArgs.params ?? {}) as Record<string, unknown>;
  const isLiveModeProbe = rawArgs.scenario === 'force_creative_status'
    && params.creative_id === 'comply-live-mode-probe-000';
  if (!account || account.sandbox !== true) {
    return {
      success: false,
      error: 'FORBIDDEN',
      // Learners usually hold the account_id that sync_accounts returned;
      // show that the assertion rides on that same reference.
      error_detail: 'comply_test_controller requires account.sandbox: true. Add it to the account reference you already use, for example {"account_id": "<id>", "sandbox": true} or {"brand": {"domain": "<domain>"}, "operator": "<operator>", "sandbox": true}.',
    };
  }
  if (isLiveModeProbe) {
    return {
      success: false,
      error: 'FORBIDDEN',
      error_detail: 'comply_test_controller is unavailable for live accounts',
    };
  }

  const scenario = rawArgs.scenario;
  const targetsGetProductsState = scenario === 'force_get_products_arm'
    || (scenario === 'force_upstream_unavailable' && params.tool === 'get_products');
  const targetsControllerFixtureState = scenario === 'reset_state'
    || scenario === 'seed_product'
    || scenario === 'seed_pricing_option'
    || scenario === 'seed_measurement_catalog'
    || (
      (scenario === 'compact_product_lifecycle_probe' || scenario === 'compact_direct_buy_lifecycle_probe')
      && params.operation === 'prepare'
    );
  const targetsPublicTaskState = scenario === 'seed_media_buy'
    || scenario === 'seed_creative'
    || scenario === 'force_create_media_buy_arm'
    || scenario === 'force_media_buy_confirmation';
  // The frozen 3.0 runner injects a synthetic natural account into controller
  // and fixture calls, sometimes without copying its brand to the top level.
  // Platform methods on that compatibility surface historically key by brand.
  // Preserve opaque account IDs, but project natural refs back to their brand
  // so directives and fixtures reach the same legacy session.
  const legacyNaturalBrandDomain = ctx.storyboardCompat?.version === '3.0'
    && args.account
    && !args.account.account_id
    ? args.brand?.domain ?? args.account.brand?.domain
    : undefined;
  const opaqueAccountId = typeof args.account?.account_id === 'string'
    ? args.account.account_id
    : undefined;
  let staticFixtureAccount: ToolArgs['account'] | undefined;
  let staticTaskAccount: ToolArgs['account'] | undefined;
  if ((targetsGetProductsState || targetsControllerFixtureState || targetsPublicTaskState)
    && ctx.principal?.startsWith('static:')
    && args.account) {
    try {
      const canonical = canonicalizeAccountRef(args.account);
      if (canonical.kind === 'natural' && canonical.sandbox) {
        // Public/demo credentials share one non-production fixture sandbox.
        // The SDK controller seeds with operator=brand.domain, while authored
        // task examples may name the buyer operator. Canonicalize only this
        // fixture projection to the brand-owned sandbox partition; real
        // principals keep the complete natural account identity.
        const brandOwnedAccount = {
          brand: canonical.brand,
          operator: canonical.brand.domain,
        };
        if (targetsGetProductsState || targetsControllerFixtureState) {
          staticFixtureAccount = { ...brandOwnedAccount, sandbox: true };
        } else {
          // The SDK strips the controller-only sandbox assertion before
          // ordinary media-buy reads. Store public demo entity fixtures in
          // that exact brand-owned task partition so seed_media_buy and
          // seed_creative remain observable without projecting entity state
          // across the isolated controller-fixture boundary.
          staticTaskAccount = { ...brandOwnedAccount, sandbox: false };
        }
      }
    } catch {
      staticFixtureAccount = undefined;
    }
  }
  const sessionArgs = legacyNaturalBrandDomain
    ? { ...args, account: undefined, brand: { domain: legacyNaturalBrandDomain } }
    : opaqueAccountId
      // Controller requests carry `sandbox: true` alongside their account
      // assertion, while canonical opaque AccountRef values contain only the
      // seller-assigned ID. Strip the assertion before session-key derivation
      // so controller mutations and ordinary account-scoped calls share one
      // partition: `a:<account_id>`, or the account's natural partition on
      // routes that alias account_id (state.ts runWithAccountIdAliasScope),
      // with the same static-credential brand rule the buyer-side read
      // applies. A top-level storyboard brand must not override that identity.
      ? registerSharedPublicBrandPartitionForAccountId(
        { ...args, account: { account_id: opaqueAccountId }, brand: undefined },
        opaqueAccountId,
        ctx.principal,
      )
      : staticFixtureAccount
        ? { ...args, account: staticFixtureAccount }
        : staticTaskAccount
          ? { ...args, account: staticTaskAccount }
          : args;
  let sessionKey = targetsGetProductsState && ctx.principal?.startsWith('static:')
    ? sessionKeyFromArgs({}, ctx.mode, ctx.userId, ctx.moduleId, ctx.principal)
    : targetsGetProductsState
      ? sessionKeyFromArgs(
          sessionArgs,
          ctx.mode,
          ctx.userId,
          ctx.moduleId,
          ctx.principal?.startsWith('static:')
            ? controllerFixturePrincipal(ctx.principal)
            : undefined,
        )
    : sessionKeyFromArgs(
      sessionArgs,
      ctx.mode,
      ctx.userId,
      ctx.moduleId,
      targetsControllerFixtureState ? controllerFixturePrincipal(ctx.principal) : undefined,
    );
  if (scenario === SEED_COLLECTION_SCENARIO) {
    if (ctx.storyboardCompat?.version === '3.0') {
      return { success: false, error: 'UNKNOWN_SCENARIO', error_detail: 'seed_collection is an experimental AdCP 3.3 scenario' };
    }
    return handleSeedCollection(rawArgs, ctx);
  }
  if (scenario === REPORTING_SUBSCRIPTION_PROBE) {
    if (ctx.storyboardCompat?.version === '3.0' || !supportsAccountSurfaces33(ctx.servedAdcpVersion)) {
      return {
        success: false,
        error: 'UNKNOWN_SCENARIO',
        error_detail: 'reporting_subscription_probe is an experimental AdCP 3.3 scenario',
      };
    }
    return handleReportingSubscriptionProbe(params, ctx);
  }
  if (scenario === FORCE_HOLD_UNAVAILABLE) {
    return forceHoldUnavailable(params, ctx);
  }
  if (scenario === 'reset_state') {
    // The caller's sandbox clock, grants, timezone changes, and account
    // requests reset too (reporting_subscription_probe reset effects).
    await resetReportingSubscriptionProbe(ctx);
    await resetAccountRequests(ctx);
    // These stores intentionally use the same keys as their public handlers,
    // which differ from the principal-aware controller-fixture session above.
    const accountSessionKey = sessionKeyFromArgs({}, ctx.mode, ctx.userId, ctx.moduleId);
    const catalogSessionKey = sessionKeyFromArgs(args, ctx.mode, ctx.userId, ctx.moduleId);
    await clearSession(sessionKey);
    await clearAccountStoreForSession(accountSessionKey, ctx.principal);
    clearCatalogEventStoresForSession(catalogSessionKey);
    clearForcedTaskCompletionsForScope(ctx.taskRegistryScope);
    SEED_CACHES.delete(sessionKey);
    return { success: true };
  }
  let session = await getSession(sessionKey);
  if (
    scenario === 'simulate_delivery'
    || scenario === 'force_media_buy_status'
    || scenario === 'force_media_buy_confirmation'
    || scenario === 'simulate_budget_spend'
  ) {
    const mediaBuyId = isRecord(rawArgs.params) && typeof rawArgs.params.media_buy_id === 'string'
      ? rawArgs.params.media_buy_id
      : undefined;
    if (mediaBuyId && !session.mediaBuys.has(mediaBuyId)) {
      const controllerAccount = controllerIdentityFromRequest(args, ctx);
      if (controllerAccount) {
        session = await findSessionMatching(candidate => {
          const mediaBuy = candidate.mediaBuys.get(mediaBuyId);
          return mediaBuy !== undefined
            && controllerCanMutateMediaBuy(controllerAccount, mediaBuy, ctx.principal);
        }) ?? session;
      }
    }
  }
  if (scenario === 'force_creative_status') {
    const creativeId = typeof params.creative_id === 'string' ? params.creative_id : undefined;
    if (creativeId && !session.creatives.has(creativeId)) {
      const controllerAccount = controllerIdentityFromRequest(args, ctx);
      if (controllerAccount) {
        const ownerSession = await findSessionMatching(candidate => {
          const creative = candidate.creatives.get(creativeId);
          return creative !== undefined
            && controllerCanMutateCreative(controllerAccount, creative, ctx.principal);
        });
        if (ownerSession) {
          session = ownerSession;
          const ownerRef = ownerSession.creatives.get(creativeId)?.accountRef;
          if (ownerRef) {
            const ownerSessionArgs = ctx.storyboardCompat?.version === '3.0'
              && ownerRef.brand?.domain
              ? { brand: { domain: ownerRef.brand.domain } }
              : { account: ownerRef };
            sessionKey = sessionKeyFromArgs(
              ownerSessionArgs,
              ctx.mode,
              ctx.userId,
              ctx.moduleId,
            );
          }
        }
      }
    }
  }

  // Pre-dispatch local scenarios the SDK doesn't know about yet. The SDK's
  // dispatcher would return UNKNOWN_SCENARIO for these, so handle them before
  // we delegate. New scenarios from spec PRs land here until adopted upstream.
  if (scenario === 'force_create_media_buy_arm') {
    return handleForceCreateMediaBuyArm(session, rawArgs);
  }
  if (scenario === 'force_media_buy_confirmation') {
    return handleForceMediaBuyConfirmation(session, rawArgs, ctx);
  }
  if (scenario === 'force_get_signals_arm') {
    return handleForceGetSignalsArm(session, rawArgs);
  }
  if (scenario === 'force_get_products_arm' && params.arm === 'submitted') {
    return handleForceGetProductsArm(session, rawArgs);
  }
  if (
    scenario === 'compact_product_lifecycle_probe'
    || scenario === 'compact_direct_buy_lifecycle_probe'
  ) {
    return handleCompactLifecycleProbe(scenario, session, params, ctx);
  }
  if (scenario === 'reporting_core_lifecycle_probe') {
    return handleReportingCoreLifecycleProbe(args, params, ctx);
  }
  if (scenario === 'reliable_reporting_core_integrity_probe') {
    return handleReliableReportingCoreIntegrityProbe(args, params, ctx);
  }
  if (scenario === 'reliable_reporting_managed_delivery_probe') {
    return handleReliableReportingManagedDeliveryProbe(args, params, ctx);
  }
  if (scenario === 'reliable_reporting_reconciled_billing_probe') {
    return handleReliableReportingReconciledBillingProbe(args, params, ctx);
  }
  if (scenario === 'force_get_products_arm' && params.arm === 'rejected') {
    if (!supportsGetProductsRejected(ctx.servedAdcpVersion)) {
      return {
        success: false,
        error: 'UNKNOWN_SCENARIO',
        error_detail: "force_get_products_arm with arm='rejected' requires AdCP 3.2 or later",
      };
    }
    return handleForceGetProductsRejection(session, ctx.principal ?? 'anonymous', params);
  }
  if (scenario === 'force_task_completion') {
    const completionScope = ctx.taskRegistryScope ?? controllerTaskRegistryScope(sessionArgs, ctx);
    return handleForceTaskCompletion(completionScope, rawArgs);
  }
  if (scenario === 'expire_account_change_cursor') {
    if (!supportsAccountChangeFeed(ctx.servedAdcpVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION)) {
      return {
        success: false,
        error: 'UNKNOWN_SCENARIO',
        error_detail: 'expire_account_change_cursor requires AdCP 3.2 or later',
      };
    }
    if (!args.account) {
      return {
        success: false,
        error: 'INVALID_PARAMS',
        error_detail: 'expire_account_change_cursor requires account',
      };
    }
    const expired = expireAccountChangeCursors(ctx.principal, args.account);
    if (!expired) {
      return {
        success: false,
        error: 'INVALID_STATE',
        error_detail: 'The requested account is not visible to this principal',
      };
    }
    return {
      success: true,
      previous_state: 'current',
      current_state: 'authorization_scope_changed',
      account_id: expired.accountId,
      message: 'Previously issued account change cursors now require snapshot rebootstrap.',
    };
  }
  if (scenario === 'evaluate_distributed_brand_resolution') {
    const params = isRecord(rawArgs.params) ? rawArgs.params : {};
    return {
      success: true,
      action: 'distributed_brand_resolution_evaluated',
      variant: typeof params.variant === 'string' ? params.variant : 'default',
      message: 'Distributed brand-resolution fixture evaluated successfully.',
    };
  }
  if (scenario === 'verify_governance_token') {
    return handleInspectGovernanceTokenFixture(rawArgs);
  }
  if (scenario === 'query_account_governance_binding') {
    const accountRef = isRecord(params.account) ? params.account as AccountRef : undefined;
    if (!accountRef) {
      return {
        success: false,
        error: 'INVALID_PARAMS',
        error_detail: 'params.account is required for query_account_governance_binding',
      };
    }
    return {
      success: true,
      simulated: {
        account: structuredClone(accountRef),
        governance_agents: (await resolveGovernanceAgentsForAccount(sessionKey, ctx.principal, accountRef))
          .map(agent => ({ url: agent.url })),
      },
    };
  }
  if (scenario === 'force_upstream_unavailable') {
    const params = (rawArgs.params ?? {}) as Record<string, unknown>;
    const tool = typeof params.tool === 'string' ? params.tool : undefined;
    if (!tool) {
      return { success: false, error: 'INVALID_PARAMS', error_detail: 'params.tool is required for force_upstream_unavailable' };
    }
    if (
      params.cache_age_seconds !== undefined
      && (!Number.isInteger(params.cache_age_seconds) || (params.cache_age_seconds as number) < 0)
    ) {
      return { success: false, error: 'INVALID_PARAMS', error_detail: 'params.cache_age_seconds must be a non-negative integer' };
    }
    session.complyExtensions.forcedUpstreamUnavailable = {
      tool,
      upstreamName: typeof params.upstream_name === 'string' ? params.upstream_name : undefined,
      cacheAgeSeconds: typeof params.cache_age_seconds === 'number' ? params.cache_age_seconds : undefined,
      createdAt: new Date().toISOString(),
    };
    return {
      success: true,
      action: 'upstream_forced_unavailable',
      summary: `Forced ${params.upstream_name ?? 'upstream'} unavailable for ${tool}`,
    };
  }
  if (scenario === 'force_creative_purge') {
    if (ctx.storyboardCompat?.version === '3.0') {
      return {
        success: false,
        error: 'UNKNOWN_SCENARIO',
        error_detail: 'force_creative_purge is not available in AdCP 3.0 compatibility mode',
      };
    }
    return handleForceCreativePurge(session, sessionKey, ctx.principal, rawArgs);
  }
  if (scenario === 'force_wholesale_feed_webhook') {
    if (ctx.storyboardCompat?.version === '3.0') {
      return {
        success: false,
        error: 'UNKNOWN_SCENARIO',
        error_detail: 'force_wholesale_feed_webhook is not available in AdCP 3.0 compatibility mode',
      };
    }
    return handleForceWholesaleFeedWebhook(sessionKey, ctx.principal, rawArgs);
  }
  if (scenario === 'seed_account') {
    return seedAccountFixture(rawArgs as ToolArgs, ctx);
  }
  if (scenario === 'seed_rights_grant') {
    const params = (rawArgs.params ?? {}) as Record<string, unknown>;
    const rightsId = typeof params.rights_id === 'string' ? params.rights_id : undefined;
    if (!rightsId) {
      return { success: false, error: 'INVALID_PARAMS', error_detail: 'params.rights_id is required for seed_rights_grant' };
    }
    const fixture = isRecord(params.fixture) ? params.fixture : {};
    const seeded: RightsGrantState = {
      grantId: rightsId,
      rightsId,
      brandId: typeof fixture.brand_id === 'string' ? fixture.brand_id : 'daan_janssen',
      buyerDomain: typeof fixture.buyer_domain === 'string' ? fixture.buyer_domain : 'pinnacle-agency.example',
      status: 'acquired',
      pricingOptionId: typeof fixture.pricing_option_id === 'string' ? fixture.pricing_option_id : 'monthly_exclusive',
      startDate: typeof fixture.start_date === 'string' ? fixture.start_date : '2099-04-01',
      endDate: typeof fixture.end_date === 'string' ? fixture.end_date : '2099-06-30',
      ...(typeof fixture.impression_cap === 'number' && { impressionCap: fixture.impression_cap }),
      paused: fixture.paused === true,
      createdAt: typeof fixture.created_at === 'string' ? fixture.created_at : '2099-01-01T00:00:00Z',
    };
    const seedFingerprint = JSON.stringify(seeded);
    seeded.seedFingerprint = seedFingerprint;
    // The SDK runner intentionally normalizes controller calls to the
    // brand-owned sandbox operator. Rights grants belong to the acquiring
    // buyer, so seed the partition named by fixture.buyer_domain instead;
    // update_rights then reaches the same account-scoped state.
    const grantAccount = args.account?.brand
      ? { ...args.account, operator: seeded.buyerDomain }
      : args.account;
    const grantSessionKey = sessionKeyFromArgs(
      { ...args, account: grantAccount },
      ctx.mode,
      ctx.userId,
      ctx.moduleId,
    );
    const grantSession = grantSessionKey === sessionKey
      ? session
      : await getSession(grantSessionKey);
    const existing = grantSession.rightsGrants.get(rightsId);
    if (existing) {
      if (existing.seedFingerprint !== seedFingerprint) {
        return { success: false, error: 'INVALID_STATE', error_detail: `rights_id "${rightsId}" was already seeded with a different fixture — seed_rights_grant is idempotent` };
      }
      return { success: true, message: `rights_id "${rightsId}" already seeded with the same fixture` };
    }
    enforceMapCap(grantSession.rightsGrants, rightsId, 'rights grants');
    grantSession.rightsGrants.set(rightsId, seeded);
    return { success: true, message: `Rights grant "${rightsId}" seeded` };
  }
  if (scenario === 'seed_measurement_catalog') {
    return handleSeedMeasurementCatalog(session, rawArgs);
  }
  if (scenario === 'query_provenance_audit_observations') {
    if (ctx.storyboardCompat?.version === '3.0') {
      return {
        success: false,
        error: 'UNKNOWN_SCENARIO',
        error_detail: 'query_provenance_audit_observations is not available in AdCP 3.0 compatibility mode',
      };
    }
    const creativeId = typeof params.creative_id === 'string' ? params.creative_id : undefined;
    if (creativeId && !session.creatives.has(creativeId)) {
      let controllerAccount: NaturalAccountIdentity | undefined;
      try {
        const canonical = canonicalizeAccountRef(args.account);
        if (canonical.kind === 'natural' && canonical.sandbox) controllerAccount = canonical;
      } catch {
        controllerAccount = undefined;
      }
      if (controllerAccount) {
        session = await findSessionMatching(candidate => {
          const creative = candidate.creatives.get(creativeId);
          return creative !== undefined
            && controllerCanMutateCreative(controllerAccount, creative, ctx.principal);
        }) ?? session;
      }
    }
    return handleQueryProvenanceAuditObservations(session, rawArgs);
  }
  // seed_creative_format is a training-agent extension not in the SDK's
  // CONTROLLER_SCENARIOS. Handle it before the SDK dispatcher so the SDK
  // doesn't return UNKNOWN_SCENARIO. Idempotency (same ID + same fixture
  // succeeds; same ID + different fixture → INVALID_STATE) is enforced
  // inline to match the guarantee handleTestControllerRequest provides for
  // the other seed_* scenarios via the session-scoped seed cache. agent_url is stamped at
  // write time so any future reader gets a schema-valid format_id without
  // knowing the agent's URL.
  if (scenario === 'seed_creative_format') {
    const params = (rawArgs.params ?? {}) as Record<string, unknown>;
    const formatId = params.format_id as string | undefined;
    if (!formatId) {
      return { success: false, error: 'INVALID_PARAMS', error_detail: 'params.format_id is required for seed_creative_format' };
    }
    const fixture = (params.fixture ?? {}) as Record<string, unknown>;
    const stored: Record<string, unknown> = {
      ...fixture,
      format_id: { agent_url: getAgentUrl(), id: formatId },
    };
    // Process-global pool (not session-scoped) — list_creative_formats has no
    // tenant identity in its request schema, so a session-scoped seed cannot
    // reliably reach the listing call. The training agent is sandbox-only and
    // the controller is process-scoped anyway, so global scope is correct
    // here. Other seed_* scenarios (seed_creative, seed_media_buy) target
    // entities the listing call carries identity for and stay session-scoped.
    const existing = SEEDED_CREATIVE_FORMATS.get(formatId);
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(stored)) {
        return { success: false, error: 'INVALID_STATE', error_detail: `format_id "${formatId}" was already seeded with a different fixture — seed_creative_format is idempotent` };
      }
      return { success: true, message: `format_id "${formatId}" already seeded with the same fixture` };
    }
    if (SEEDED_CREATIVE_FORMATS.size >= MAX_SEEDED_CREATIVE_FORMATS) {
      return { success: false, error: 'INVALID_STATE', error_detail: `seeded creative formats cap reached (${MAX_SEEDED_CREATIVE_FORMATS})` };
    }
    SEEDED_CREATIVE_FORMATS.set(formatId, stored);
    // Mirror into session state so existing tests/inspection paths still see it.
    session.complyExtensions.seededCreativeFormats.set(formatId, stored);
    return { success: true, message: `Creative format "${formatId}" seeded — list_creative_formats will use the seeded catalog process-wide` };
  }

  // Validate local simulate_delivery extensions before dispatch. Persist them
  // only after the SDK confirms success so a rejected simulation cannot leave
  // values or deferrals behind in session state.
  if (scenario === 'simulate_delivery') {
    const params = (rawArgs.params ?? {}) as Record<string, unknown>;
    const mediaBuyId = params.media_buy_id as string | undefined;
    const mb = mediaBuyId ? findMediaBuy(session, mediaBuyId) : undefined;
    if (mb) {
      if (
        mb.packages.length > 1
        && (
          params.vendor_metric_values !== undefined
          || params.not_yet_measurable_vendor_metrics !== undefined
          || params.plays !== undefined
          || params.dooh_metrics !== undefined
          || params.property_delivery !== undefined
          || params.installment_property_delivery !== undefined
        )
      ) {
        return {
          success: false,
          error: 'INVALID_PARAMS',
          error_detail: 'Multi-package buys require package-scoped simulation values; plays, dooh_metrics, property_delivery, and installment_property_delivery are supported only for single-package buys',
        };
      }
      if (
        params.not_yet_measurable_vendor_metrics !== undefined
        && normalizeVendorMetricIdentities(params.not_yet_measurable_vendor_metrics) === null
      ) {
        return { success: false, error: 'INVALID_PARAMS', error_detail: 'not_yet_measurable_vendor_metrics must contain valid vendor/metric_id entries' };
      }
      for (const field of ['vendor_metric_values_by_package', 'not_yet_measurable_vendor_metrics_by_package'] as const) {
        const error = validatePackageMetricMap(params[field], mb, field, field === 'vendor_metric_values_by_package');
        if (error) return { success: false, error: 'INVALID_PARAMS', error_detail: error };
      }
    }
  }

  const controllerAccountId = resolveAccountIdForRef(sessionKey, ctx.principal, args.account)
    ?? opaqueAccountId;
  const store = createStore(
    session,
    sessionKey,
    ctx.principal,
    ctx.storyboardCompat,
    sandboxControllerIdentity(args.account),
    args.account,
    controllerAccountId,
    ctx.servedAdcpVersion,
  );
  const sdkResponse = await handleTestControllerRequest(store, rawArgs, {
    seedCache: seedCacheForSession(sessionKey),
  });

  if (
    scenario === 'simulate_delivery'
    && sdkResponse
    && typeof sdkResponse === 'object'
    && (sdkResponse as { success?: boolean }).success === true
  ) {
    const params = (rawArgs.params ?? {}) as Record<string, unknown>;
    const mediaBuyId = params.media_buy_id as string | undefined;
    const cumulative = mediaBuyId ? getDeliverySimulation(session, mediaBuyId) : undefined;
    if (cumulative) {
      applyExtendedDeliveryParams(cumulative, params);
      if (Array.isArray(params.vendor_metric_values)) {
        cumulative.vendorMetricValues = params.vendor_metric_values;
      }
    }
    const simulatedExtras: Record<string, unknown> = {};
    if (params.reach !== undefined) simulatedExtras.reach = params.reach;
    if (params.frequency !== undefined) simulatedExtras.frequency = params.frequency;
    if (params.reach_unit !== undefined) simulatedExtras.reach_unit = params.reach_unit;
    if (params.conversion_value !== undefined) simulatedExtras.conversion_value = params.conversion_value;
    if (params.commissionable_value !== undefined) simulatedExtras.commissionable_value = params.commissionable_value;
    if (params.reach_window !== undefined) simulatedExtras.reach_window = params.reach_window;
    if (params.viewability !== undefined) simulatedExtras.viewability = params.viewability;
    if (params.plays !== undefined) simulatedExtras.plays = params.plays;
    if (params.dooh_metrics !== undefined) simulatedExtras.dooh_metrics = params.dooh_metrics;
    if (params.property_delivery !== undefined) simulatedExtras.property_delivery = params.property_delivery;
    if (params.installment_property_delivery !== undefined) simulatedExtras.installment_property_delivery = params.installment_property_delivery;
    if (params.is_final !== undefined) simulatedExtras.is_final = params.is_final;
    if (params.finalized_at !== undefined) simulatedExtras.finalized_at = params.finalized_at;
    if (params.measurement_window !== undefined) simulatedExtras.measurement_window = params.measurement_window;
    if (params.not_yet_measurable_vendor_metrics !== undefined) {
      simulatedExtras.not_yet_measurable_vendor_metrics = params.not_yet_measurable_vendor_metrics;
    }
    if (params.vendor_metric_values_by_package !== undefined) {
      simulatedExtras.vendor_metric_values_by_package = params.vendor_metric_values_by_package;
    }
    if (params.not_yet_measurable_vendor_metrics_by_package !== undefined) {
      simulatedExtras.not_yet_measurable_vendor_metrics_by_package = params.not_yet_measurable_vendor_metrics_by_package;
    }
    if (Object.keys(simulatedExtras).length > 0 || cumulative) {
      const response = sdkResponse as unknown as Record<string, unknown>;
      return {
        ...response,
        simulated: {
          ...((response.simulated && typeof response.simulated === 'object') ? response.simulated as Record<string, unknown> : {}),
          ...simulatedExtras,
        },
        cumulative: {
          ...((response.cumulative && typeof response.cumulative === 'object') ? response.cumulative as Record<string, unknown> : {}),
          ...(cumulative ? extendedDeliverySnapshot(cumulative) : {}),
        },
      };
    }
  }

  // Augment list_scenarios with our local scenarios so storyboards detect support.
  // The SDK answers from store-method presence, which doesn't see the local handlers.
  // Dedup via Set so the day the SDK adopts a LOCAL_SCENARIOS entry natively, the
  // response doesn't carry the same name twice.
  if (
    scenario === 'list_scenarios'
    && sdkResponse
    && typeof sdkResponse === 'object'
    && (sdkResponse as { success?: boolean }).success === true
    && Array.isArray((sdkResponse as { scenarios?: unknown }).scenarios)
  ) {
    const r = sdkResponse as unknown as { success: true; scenarios: string[] } & Record<string, unknown>;
    return { ...r, scenarios: Array.from(new Set([...r.scenarios, ...localScenariosFor(ctx)])) };
  }

  return sdkResponse;
}

function entityTypeForWholesaleEvent(eventType: string): 'product' | 'signal' | 'feed' | null {
  if (eventType.startsWith('product.')) return 'product';
  if (eventType.startsWith('signal.')) return 'signal';
  if (eventType === 'wholesale_feed.bulk_change') return 'feed';
  return null;
}

function defaultWholesaleProduct(productId: string): Record<string, unknown> {
  const product = buildCatalog()[0]?.product;
  return product
    ? { ...product, product_id: productId }
    : {
      product_id: productId,
      name: 'Training wholesale product',
      description: 'Synthetic wholesale feed product emitted by the training agent.',
      channels: ['display'],
      delivery_type: 'non_guaranteed',
      pricing_options: [{ pricing_option_id: 'po_training_cpm', pricing_model: 'cpm', currency: 'USD', fixed_price: 12 }],
    };
}

function defaultWholesaleSignal(signalId: string): Record<string, unknown> {
  const signal = getAllSignals()[0];
  const providerDomain = signal?.providerDomain ?? 'training-signals.example';
  return {
    signal_agent_segment_id: signalId,
    signal_ref: {
      scope: 'data_provider',
      data_provider_domain: providerDomain,
      signal_id: signalId,
    },
    name: signal?.name ?? 'Training wholesale signal',
    description: signal?.description ?? 'Synthetic wholesale feed signal emitted by the training agent.',
    value_type: signal?.valueType ?? 'binary',
    signal_type: signal?.signalType ?? 'marketplace',
    data_provider: signal?.providerName ?? 'Training Signals',
    coverage_percentage: signal?.coveragePercentage ?? 10,
    deployments: [{
      type: 'agent',
      agent_url: getAgentUrl(),
      is_live: false,
      estimated_activation_duration_minutes: 0,
    }],
    pricing_options: (signal?.pricingOptions ?? [{ pricingOptionId: 'po_training_signal_cpm', model: 'cpm', cpm: 1.5, currency: 'USD' }]).map(po => ({
      pricing_option_id: po.pricingOptionId,
      model: po.model,
      currency: po.currency,
      ...(po.model === 'cpm' && { cpm: po.cpm }),
      ...(po.model === 'percent_of_media' && { percent: po.percent, ...(po.maxCpm !== undefined && { max_cpm: po.maxCpm }) }),
      ...(po.model === 'flat_fee' && { amount: po.amount, period: po.period }),
    })),
    ...(signal?.valueType === 'categorical' && signal.categories ? { categories: signal.categories } : {}),
    ...(signal?.valueType === 'numeric' && signal.range ? { range: signal.range } : {}),
  };
}

function defaultWholesaleEventPayload(eventType: string, entityId: string, appliesTo: Record<string, unknown>): Record<string, unknown> {
  if (eventType === 'product.created' || eventType === 'product.updated') {
    return {
      product_id: entityId,
      product: defaultWholesaleProduct(entityId),
      ...(eventType === 'product.updated' && { changed_fields: ['pricing_options'] }),
      applies_to: appliesTo,
    };
  }
  if (eventType === 'product.priced') {
    return {
      product_id: entityId,
      pricing_options: [{ pricing_option_id: 'po_training_cpm', pricing_model: 'cpm', currency: 'USD', fixed_price: 12 }],
      applies_to: appliesTo,
    };
  }
  if (eventType === 'signal.created' || eventType === 'signal.updated') {
    return {
      signal_agent_segment_id: entityId,
      signal_ref: {
        scope: 'data_provider',
        data_provider_domain: getAllSignals()[0]?.providerDomain ?? 'training-signals.example',
        signal_id: entityId,
      },
      signal: defaultWholesaleSignal(entityId),
      ...(eventType === 'signal.updated' && { changed_fields: ['pricing_options'] }),
      applies_to: appliesTo,
    };
  }
  if (eventType === 'signal.priced') {
    return {
      signal_agent_segment_id: entityId,
      pricing_options: [{ pricing_option_id: 'po_training_signal_cpm', model: 'cpm', cpm: 1.5, currency: 'USD' }],
      applies_to: appliesTo,
    };
  }
  if (eventType === 'wholesale_feed.bulk_change') {
    return {
      summary: 'Training wholesale feed refresh',
      affected_entity_type: entityId === 'signal' ? 'signal' : 'product',
      affected_count: 1,
      recommendation: 'wholesale_resync',
      applies_to: appliesTo,
    };
  }
  if (eventType.startsWith('product.')) return { product_id: entityId, applies_to: appliesTo };
  if (eventType.startsWith('signal.')) return { signal_agent_segment_id: entityId, applies_to: appliesTo };
  return { applies_to: appliesTo };
}

async function handleForceWholesaleFeedWebhook(
  sessionKey: string,
  principal: string | undefined,
  rawArgs: Record<string, unknown>,
): Promise<object> {
  const params = (rawArgs.params ?? {}) as Record<string, unknown>;
  const eventType = typeof params.event_type === 'string' ? params.event_type : undefined;
  if (!eventType) {
    return { success: false, error: 'INVALID_PARAMS', error_detail: 'force_wholesale_feed_webhook requires params.event_type' };
  }
  const entityType = entityTypeForWholesaleEvent(eventType);
  if (!entityType) {
    return { success: false, error: 'INVALID_PARAMS', error_detail: `Unsupported wholesale feed event type: ${eventType}` };
  }
  const notificationType = eventType as Parameters<typeof getAccountNotificationSubscribers>[1];
  const accountRef = (rawArgs.account ?? params.account) as AccountRef | undefined;
  const subscribers = getAccountNotificationSubscribers(sessionKey, notificationType, principal, undefined, accountRef);
  const firedAt = new Date().toISOString();
  const notificationId = randomUUID();
  const cacheScope = params.cache_scope === 'account' ? 'account' : 'public';
  const appliesTo = cacheScope === 'account'
    ? { scope: 'account', ...(typeof params.account_id === 'string' ? { account_ids: [params.account_id] } : {}) }
    : { scope: 'public' };
  const entityId = typeof params.entity_id === 'string'
    ? params.entity_id
    : entityType === 'product'
      ? 'prod_training_wholesale'
      : entityType === 'signal'
        ? 'seg_training_wholesale'
        : 'product';
  const eventPayload = (params.payload && typeof params.payload === 'object')
    ? params.payload as Record<string, unknown>
    : defaultWholesaleEventPayload(eventType, entityId, appliesTo);
  const event = {
    event_id: notificationId,
    event_type: eventType,
    entity_type: entityType,
    entity_id: entityId,
    created_at: firedAt,
    payload: eventPayload,
  };
  const basePayload = {
    notification_id: notificationId,
    notification_type: eventType,
    fired_at: firedAt,
    wholesale_feed_version: typeof params.wholesale_feed_version === 'string' ? params.wholesale_feed_version : `training-${eventType}-v1`,
    cache_scope: cacheScope,
    event,
  };

  let delivered = 0;
  const failures: string[] = [];
  for (const subscriber of subscribers) {
    const idempotencyKey = `whk_${randomUUID()}`;
    const payload = listingNamesForRelease({
      ...basePayload,
      idempotency_key: idempotencyKey,
      subscriber_id: subscriber.subscriberId,
      account_id: subscriber.accountId,
    }, subscriber.servedAdcpVersion);
    try {
      const result = await emitAccountNotificationWebhook({
        url: subscriber.url,
        payload,
        operationId: `${subscriber.accountId}:${subscriber.subscriberId}:${notificationId}:${idempotencyKey}`,
        notificationType: eventType,
        authentication: webhookAuthenticationFromConfig(subscriber.authentication),
      });
      if (result.delivered) {
        delivered += 1;
      } else {
        failures.push(...result.errors);
      }
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
    }
  }

  return {
    success: failures.length === 0,
    notification_type: eventType,
    subscribers: subscribers.length,
    delivered,
    ...(failures.length > 0 && { failures }),
  };
}

function measurementVendorCatalogKey(vendor: { domain?: unknown; brand_id?: unknown }): string | null {
  const domain = vendor.domain;
  if (typeof domain !== 'string' || domain.length === 0) return null;
  const brandId = typeof vendor.brand_id === 'string' ? vendor.brand_id : '';
  return `${domain.toLowerCase()}|${brandId}`;
}

function canonicalJson(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? String(value);
  if (seen.has(value)) return '"__cycle__"';
  seen.add(value);
  if (Array.isArray(value)) return `[${value.map(v => canonicalJson(v, seen)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .map(k => `${JSON.stringify(k)}:${canonicalJson(record[k], seen)}`);
  return `{${entries.join(',')}}`;
}

function handleSeedMeasurementCatalog(session: SessionState, rawArgs: Record<string, unknown>): object {
  const params = rawArgs.params as Record<string, unknown> | undefined;
  if (!params || typeof params !== 'object') {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'seed_measurement_catalog requires params',
    };
  }

  const vendor = params.vendor as { domain?: unknown; brand_id?: unknown } | undefined;
  const key = vendor ? measurementVendorCatalogKey(vendor) : null;
  if (!vendor || !key) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'seed_measurement_catalog requires params.vendor.domain',
    };
  }
  const vendorDomain = (vendor.domain as string).toLowerCase();

  const rawMetrics = params.metrics;
  if (!Array.isArray(rawMetrics)) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'seed_measurement_catalog requires params.metrics[]',
    };
  }
  if (rawMetrics.length === 0) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'seed_measurement_catalog requires at least one metric',
    };
  }

  const metrics: Array<{ metric_id: string; [key: string]: unknown }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawMetrics.length; i++) {
    const metric = rawMetrics[i];
    if (!metric || typeof metric !== 'object' || Array.isArray(metric)) {
      return {
        success: false,
        error: 'INVALID_PARAMS',
        error_detail: `seed_measurement_catalog params.metrics[${i}] must be an object`,
      };
    }
    const entry = metric as Record<string, unknown>;
    if (typeof entry.metric_id !== 'string' || entry.metric_id.length === 0) {
      return {
        success: false,
        error: 'INVALID_PARAMS',
        error_detail: `seed_measurement_catalog params.metrics[${i}].metric_id is required`,
      };
    }
    if (seen.has(entry.metric_id)) {
      return {
        success: false,
        error: 'INVALID_PARAMS',
        error_detail: `seed_measurement_catalog duplicate metric_id "${entry.metric_id}"`,
      };
    }
    seen.add(entry.metric_id);
    metrics.push({ ...entry, metric_id: entry.metric_id });
  }
  metrics.sort((a, b) => a.metric_id.localeCompare(b.metric_id));

  const nextCatalog = {
    vendor: {
      domain: vendorDomain,
      ...(typeof vendor.brand_id === 'string' && { brand_id: vendor.brand_id }),
    },
    metrics,
  };
  const existing = session.complyExtensions.seededMeasurementCatalogs.get(key);
  if (existing) {
    if (canonicalJson(existing) !== canonicalJson(nextCatalog)) {
      return {
        success: false,
        error: 'INVALID_PARAMS',
        error_detail: `Measurement catalog for ${vendorDomain} diverges from the previously seeded fixture`,
      };
    }
    return {
      success: true,
      message: 'Fixture re-seeded (equivalent)',
    };
  }

  enforceMapCap(session.complyExtensions.seededMeasurementCatalogs, key, 'seeded measurement catalogs');
  session.complyExtensions.seededMeasurementCatalogs.set(key, nextCatalog);

  return {
    success: true,
    message: `Measurement catalog for ${vendorDomain} seeded with ${metrics.length} metric(s)`,
  };
}

function purgeReasonCode(kind: 'soft' | 'hard', supplied: unknown): string {
  if (typeof supplied === 'string' && supplied.length > 0) return supplied;
  return kind === 'hard' ? 'legal_erasure' : 'retention_expired';
}

async function emitCreativePurged(
  sessionKey: string,
  principal: string | undefined,
  creative: CreativeState,
  purgeKind: 'soft' | 'hard',
  reasonCode: string,
  purgedAt: string,
  reasonDetail?: string,
): Promise<void> {
  const subscribers = getAccountNotificationSubscribers(sessionKey, 'creative.purged', principal, creative.accountId, creative.accountRef);
  if (subscribers.length === 0) return;
  const notificationId = `cp_${creative.creativeId}_${randomUUID()}`;
  for (const subscriber of subscribers) {
    const idempotencyKey = randomUUID();
    const payload: Record<string, unknown> = {
      idempotency_key: idempotencyKey,
      notification_id: notificationId,
      notification_type: 'creative.purged',
      fired_at: purgedAt,
      subscriber_id: subscriber.subscriberId,
      account_id: subscriber.accountId,
      creative_id: creative.creativeId,
      purge_kind: purgeKind,
      purged_at: purgedAt,
      reason_code: reasonCode,
      ...(reasonDetail && { reason_detail: reasonDetail }),
      initiator: purgeKind === 'hard' ? 'seller' : 'system',
    };
    const activityBase = {
      idempotency_key: idempotencyKey,
      subscriber_id: subscriber.subscriberId,
      fired_at: purgedAt,
      notification_type: 'creative.purged',
      payload_size_bytes: Buffer.byteLength(JSON.stringify(payload), 'utf8'),
    } as const;
    try {
      const result = await emitAccountNotificationWebhook({
        url: subscriber.url,
        payload,
        operationId: `${subscriber.accountId}:${subscriber.subscriberId}:${notificationId}:${idempotencyKey}`,
        notificationType: 'creative.purged',
        authentication: webhookAuthenticationFromConfig(subscriber.authentication),
      });
      recordWebhookActivityResult(creative, activityBase, subscriber.url, result, undefined);
    } catch (err) {
      recordWebhookActivityResult(creative, activityBase, subscriber.url, undefined, err);
    }
  }
}

async function handleForceCreativePurge(session: SessionState, sessionKey: string, principal: string | undefined, rawArgs: Record<string, unknown>): Promise<object> {
  const params = rawArgs.params as Record<string, unknown> | undefined;
  if (!params || typeof params !== 'object') {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'force_creative_purge requires params',
    };
  }

  const creativeId = params.creative_id;
  if (typeof creativeId !== 'string' || creativeId.length === 0) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'creative_id is required',
    };
  }
  const accountRef = rawArgs.account as AccountRef | undefined;
  const accountId = resolveAccountIdForRef(sessionKey, principal, accountRef);
  const creative = session.creatives.get(creativeId)
    ?? getSharedAccountCreative(accountId, creativeId);
  if (!creative) {
    return {
      success: false,
      error: 'NOT_FOUND',
      current_state: null,
      error_detail: `Creative ${creativeId} not found`,
    };
  }

  const rawKind = params.purge_kind ?? 'soft';
  if (rawKind !== 'soft' && rawKind !== 'hard') {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      current_state: creative.status,
      error_detail: "purge_kind must be 'soft' or 'hard'",
    };
  }
  const purgeKind = rawKind;
  const reasonCode = purgeReasonCode(purgeKind, params.reason_code);
  const reasonDetail = typeof params.reason_detail === 'string' ? params.reason_detail : undefined;
  const purgedAt = new Date().toISOString();
  const previousState = creative.purge ? 'purged' : creative.status;
  if (creative.purge) {
    return {
      success: true,
      previous_state: previousState,
      current_state: 'purged',
      message: `Creative ${creativeId} is already purged`,
    };
  }

  if (purgeKind === 'hard') {
    session.creatives.delete(creativeId);
    removeSharedAccountCreative(accountId, creativeId);
    session.complyExtensions.provenanceAuditObservations.delete(creativeId);
  } else {
    creative.purge = {
      kind: 'soft',
      at: purgedAt,
      reasonCode,
    };
  }
  if (accountId) {
    const change = recordAccountChange(principal, {
      resource: {
        type: 'creative',
        account_id: accountId,
        resource_id: creativeId,
      },
      action: 'purged',
      origin: { kind: 'connected_platform', connection_id: 'conn_shared_training_platform' },
      changed_paths: ['/purge'],
      repair: {
        task: 'list_creatives',
        available: purgeKind !== 'hard',
        ...(purgeKind === 'hard' && { unavailable_reason: 'purged' }),
      },
      reason: reasonCode,
      summary: `Connected training platform ${purgeKind}-purged a creative.`,
    });
    await emitAccountChangeRecordedWebhook(principal, change);
  }
  await emitCreativePurged(sessionKey, principal, creative, purgeKind, reasonCode, purgedAt, reasonDetail);

  return {
    success: true,
    previous_state: previousState,
    current_state: 'purged',
    purged: { creative_id: creativeId, purge_kind: purgeKind, purged_at: purgedAt, reason_code: reasonCode },
    message: `Creative ${creativeId} purged (${purgeKind})`,
  };
}

/**
 * Register a single-shot directive that shapes the next create_media_buy call from
 * this session into a specific arm. Spec: `force_create_media_buy_arm` in
 * `comply-test-controller-request.json` and `docs/building/implementation/comply-test-controller.mdx`.
 *
 * Implements `arm: 'submitted'` only. `arm: 'input-required'` is reserved in the
 * spec but cannot be modeled today: there's no `INPUT_REQUIRED` value in the
 * canonical error-code enum (it's a task-status), and `create-media-buy-response.json`
 * does not yet have a fourth oneOf branch for the input-required envelope. Resolving
 * either of those is a spec change tracked separately; until then the training-agent
 * rejects the arm with INVALID_PARAMS so callers see a clear failure rather than an
 * off-spec response shape.
 *
 * The directive is consumed by `handleCreateMediaBuy` on the next call and cleared.
 * A second `force_create_media_buy_arm` before consumption overwrites the prior
 * directive — matches the spec's "the next call" semantics. Buyer-side
 * `idempotency_key` replay still wins for the submitted arm: the SDK's request-
 * idempotency cache wraps the handler, so a replayed create_media_buy returns the
 * cached submitted response without re-evaluating the empty directive slot.
 */
function handleForceCreateMediaBuyArm(session: SessionState, rawArgs: Record<string, unknown>): object {
  const params = rawArgs.params as Record<string, unknown> | undefined;
  if (!params || typeof params !== 'object') {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'force_create_media_buy_arm requires params',
    };
  }

  const arm = params.arm;
  if (arm === 'input-required') {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail:
        "arm: 'input-required' is reserved in the spec but not yet implementable on a conformant response shape. "
        + "Use arm: 'submitted' or omit force_create_media_buy_arm.",
    };
  }
  if (arm !== 'submitted') {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: `Invalid arm: ${String(arm)}. Must be 'submitted'.`,
    };
  }

  const taskId = params.task_id;
  if (typeof taskId !== 'string' || taskId.length === 0) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: "task_id is required when arm = 'submitted'",
    };
  }
  if (taskId.length > 128) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'task_id exceeds maxLength 128',
    };
  }

  const message = params.message;
  if (message !== undefined && (typeof message !== 'string' || message.length > 2000)) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'message must be a string up to 2000 characters',
    };
  }

  session.complyExtensions.forcedCreateMediaBuyArm = {
    arm,
    taskId,
    message: typeof message === 'string' ? message : undefined,
  };

  return {
    success: true,
    forced: { arm, task_id: taskId },
    message: `Next create_media_buy call from this sandbox account will return the submitted arm with task_id ${taskId}`,
  };
}

/**
 * force_media_buy_confirmation: drive the optional seller-review hold of a
 * fixed-rate seller. Spec: `force_media_buy_confirmation` in
 * `comply-test-controller-request.json` and
 * `docs/building/by-layer/L3/comply-test-controller.mdx`.
 *
 * - `hold` registers a single-shot directive; `handleCreateMediaBuy` consumes it
 *   when it creates a media buy and returns synchronous success with
 *   `confirmed_at: null`.
 * - `confirm` commits a held buy: sets `confirmed_at` once and increments
 *   `revision`. Confirming an already confirmed buy is an idempotent no-op.
 */
function handleForceMediaBuyConfirmation(
  session: SessionState,
  rawArgs: Record<string, unknown>,
  ctx: TrainingContext,
): object {
  if (ctx.storyboardCompat?.version === '3.0' || !supportsSalesFixedRate(ctx.servedAdcpVersion)) {
    return {
      success: false,
      error: 'UNKNOWN_SCENARIO',
      error_detail: 'force_media_buy_confirmation requires AdCP 3.2 or later',
    };
  }
  const params = rawArgs.params as Record<string, unknown> | undefined;
  if (!params || typeof params !== 'object') {
    return { success: false, error: 'INVALID_PARAMS', error_detail: 'force_media_buy_confirmation requires params' };
  }
  const action = params.action;
  if (action === 'hold') {
    session.complyExtensions.forcedMediaBuyHold = true;
    return {
      success: true,
      simulated: { action: 'hold' },
      message: 'Next create_media_buy call from this sandbox account will return synchronous success with confirmed_at null',
    };
  }
  if (action !== 'confirm') {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: `Invalid action: ${String(action)}. Must be 'hold' or 'confirm'.`,
    };
  }
  const mediaBuyId = params.media_buy_id;
  if (typeof mediaBuyId !== 'string' || mediaBuyId.length === 0) {
    return { success: false, error: 'INVALID_PARAMS', error_detail: "media_buy_id is required when action = 'confirm'" };
  }
  const mb = session.mediaBuys.get(mediaBuyId);
  if (!mb) {
    return { success: false, error: 'NOT_FOUND', error_detail: `Media buy ${mediaBuyId} not found`, current_state: null };
  }
  if (mb.confirmedAt !== null) {
    return {
      success: true,
      previous_state: 'confirmed',
      current_state: 'confirmed',
      message: `Media buy ${mediaBuyId} is already confirmed`,
    };
  }
  if (mb.canceledAt || mb.status === 'rejected' || mb.status === 'canceled' || mb.status === 'completed') {
    return {
      success: false,
      error: 'INVALID_TRANSITION',
      error_detail: `Cannot confirm media buy ${mediaBuyId}: it already reached a terminal state`,
      current_state: 'unconfirmed',
    };
  }
  const now = new Date().toISOString();
  mb.confirmedAt = now;
  mb.revision += 1;
  mb.updatedAt = now;
  mb.history.push({
    revision: mb.revision,
    timestamp: now,
    actor: 'seller',
    action: 'confirmed',
    summary: 'Seller committed to the media buy (confirmed_at set)',
  });
  return {
    success: true,
    previous_state: 'unconfirmed',
    current_state: 'confirmed',
    message: `Media buy ${mediaBuyId} confirmed; revision incremented to ${mb.revision}`,
  };
}

function handleForceGetSignalsArm(session: SessionState, rawArgs: Record<string, unknown>): object {
  const params = rawArgs.params as Record<string, unknown> | undefined;
  if (!params || params.arm !== 'submitted') {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: "force_get_signals_arm requires params.arm = 'submitted'",
    };
  }
  const taskId = params.task_id;
  if (typeof taskId !== 'string' || taskId.length === 0 || taskId.length > 128) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'task_id is required and must contain at most 128 characters',
    };
  }
  const message = params.message;
  if (message !== undefined && (typeof message !== 'string' || message.length > 2000)) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'message must be a string up to 2000 characters',
    };
  }
  session.complyExtensions.forcedGetSignalsArm = {
    arm: 'submitted',
    taskId,
    ...(typeof message === 'string' && { message }),
  };
  return {
    success: true,
    forced: { arm: 'submitted', task_id: taskId },
    message: `Next brief-mode get_signals call will return the submitted arm with task_id ${taskId}`,
  };
}

function handleForceGetProductsArm(session: SessionState, rawArgs: Record<string, unknown>): object {
  const params = rawArgs.params as Record<string, unknown> | undefined;
  if (!params || params.arm !== 'submitted') {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: "force_get_products_arm requires params.arm = 'submitted'",
    };
  }
  const taskId = params.task_id;
  if (typeof taskId !== 'string' || taskId.length === 0 || taskId.length > 128) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'task_id is required and must contain at most 128 characters',
    };
  }
  const message = params.message;
  if (message !== undefined && (typeof message !== 'string' || message.length > 2000)) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'message must be a string up to 2000 characters',
    };
  }
  session.complyExtensions.forcedGetProductsArm = {
    arm: 'submitted',
    taskId,
    ...(typeof message === 'string' && { message }),
  };
  return {
    success: true,
    forced: { arm: 'submitted', task_id: taskId },
    message: `Next brief-mode get_products call will return the submitted arm with task_id ${taskId}`,
  };
}

function handleForceGetProductsRejection(
  session: SessionState,
  principal: string,
  params: Record<string, unknown>,
): object {
  const reason = params.reason;
  if (typeof reason !== 'string' || reason.length === 0 || reason.length > 2000) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'reason must be a non-empty string up to 2000 characters',
    };
  }

  const rawSuggestions = params.suggestions;
  if (
    rawSuggestions !== undefined
    && (
      !Array.isArray(rawSuggestions)
      || rawSuggestions.length === 0
      || rawSuggestions.length > 20
      || rawSuggestions.some(item => typeof item !== 'string' || item.length === 0 || item.length > 1000)
    )
  ) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'suggestions must contain between 1 and 20 non-empty strings up to 1000 characters each',
    };
  }

  const suggestions = rawSuggestions as string[] | undefined;
  enforceMapCap(session.complyExtensions.forcedGetProductsRejections, principal, 'forced get_products rejections');
  session.complyExtensions.forcedGetProductsRejections.set(principal, {
    reason,
    ...(suggestions && { suggestions: [...suggestions] }),
  });

  return {
    success: true,
    forced: {
      arm: 'rejected',
      reason,
      ...(suggestions && { suggestions: [...suggestions] }),
    },
    message: 'Next brief/refine get_products call from this sandbox account will return the rejected arm',
  };
}

/**
 * Resolve a previously-registered task to `completed` with a buyer-supplied
 * result payload. Spec: `force_task_completion` in
 * `comply-test-controller-request.json` and the matching mdx section.
 *
 * The training-agent records completions in a process-global Map keyed by
 * (account + task-registry owner scope + caller-supplied task_id). Cross-account calls return
 * NOT_FOUND (per the spec MUST). Tasks already at `completed` with the same
 * result are idempotent no-ops; tasks at any other terminal state return
 * INVALID_TRANSITION.
 *
 * The v6 sales facade registers forced submitted tasks through handoffToTask
 * and waits on waitForForcedTaskCompletion below. Resolving that waiter lets
 * the SDK project the same task through get_task_status and list_tasks; the
 * tenant controller adapter also completes the shared registry before it
 * returns so the next polling step cannot race the background handoff.
 */
interface ForcedTaskCompletionRecord {
  result: Record<string, unknown>;
  scope: TrainingTaskRegistryScope;
  completedAt: string;
}

const FORCED_TASK_COMPLETIONS = new Map<string, ForcedTaskCompletionRecord>();
const MAX_FORCED_TASK_COMPLETIONS = 1000;
const FORCED_TASK_COMPLETION_TIMEOUT_MS = 15 * 60 * 1000;
interface PendingForcedTaskCompletion {
  scope: TrainingTaskRegistryScope;
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}
const PENDING_FORCED_TASK_COMPLETIONS = new Map<string, PendingForcedTaskCompletion>();

function forcedTaskCompletionKey(taskId: string, scope: TrainingTaskRegistryScope): string {
  return JSON.stringify([scope.registryNamespace, scope.accountId, scope.ownerScope, taskId]);
}

function controllerTaskRegistryScope(
  args: ToolArgs,
  ctx: TrainingContext,
): TrainingTaskRegistryScope {
  const accountRef = normalizeControllerAccountRef(args.account);
  const canonical = canonicalizeAccountRef(accountRef);
  const accountId = canonical.kind === 'account_id'
    ? canonical.account_id
    : syntheticAccountIdFromRef(accountRef);
  const ownerScope = ctx.authenticatedAgentUrl
    ? `agent:${ctx.authenticatedAgentUrl}`
    : ctx.principal && ctx.principal !== 'anonymous'
      ? `client:${ctx.principal}`
      : `account:${accountId}`;
  const tenantId: TaskRegistryTenant = ctx.tenantId === 'signals' ? 'signals' : 'sales';
  return {
    registryNamespace: taskRegistryNamespaceForTenant(tenantId),
    accountId,
    ownerScope,
  };
}

/**
 * Register the background half of a forceable async task. The v6 task
 * framework owns the buyer-visible task registry; resolving this promise lets
 * that framework write the terminal result to get_task_status/list_tasks.
 */
export function waitForForcedTaskCompletion(
  taskId: string,
  scope: TrainingTaskRegistryScope,
): Promise<Record<string, unknown>> {
  const completionKey = forcedTaskCompletionKey(taskId, scope);
  const completed = FORCED_TASK_COMPLETIONS.get(completionKey);
  if (completed) {
    return Promise.resolve(completed.result);
  }

  const pending = PENDING_FORCED_TASK_COMPLETIONS.get(completionKey);
  if (pending) {
    return Promise.reject(new Error(`Task "${taskId}" already has a pending completion waiter`));
  }

  if (PENDING_FORCED_TASK_COMPLETIONS.size >= MAX_FORCED_TASK_COMPLETIONS) {
    return Promise.reject(new Error(`Pending forced-completion cap reached (${MAX_FORCED_TASK_COMPLETIONS})`));
  }

  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timeout = setTimeout(() => {
      PENDING_FORCED_TASK_COMPLETIONS.delete(completionKey);
      reject(new Error(`Task "${taskId}" was not completed within the 15-minute compliance window`));
    }, FORCED_TASK_COMPLETION_TIMEOUT_MS);
    timeout.unref();
    PENDING_FORCED_TASK_COMPLETIONS.set(completionKey, { scope, resolve, reject, timeout });
  });
}

/** Test-only: clear the forced-completion pool. */
export function clearForcedTaskCompletions(): void {
  FORCED_TASK_COMPLETIONS.clear();
  for (const pending of PENDING_FORCED_TASK_COMPLETIONS.values()) {
    clearTimeout(pending.timeout);
    pending.reject(new Error('Forced task completion state was reset'));
  }
  PENDING_FORCED_TASK_COMPLETIONS.clear();
}

function clearForcedTaskCompletionsForScope(
  scope: TrainingContext['taskRegistryScope'],
): void {
  if (!scope) return;
  const matches = (candidate: TrainingTaskRegistryScope): boolean =>
    candidate.registryNamespace === scope.registryNamespace
      && candidate.accountId === scope.accountId
      && candidate.ownerScope === scope.ownerScope;
  for (const [key, completed] of FORCED_TASK_COMPLETIONS) {
    if (matches(completed.scope)) FORCED_TASK_COMPLETIONS.delete(key);
  }
  for (const [key, pending] of PENDING_FORCED_TASK_COMPLETIONS) {
    if (!matches(pending.scope)) continue;
    clearTimeout(pending.timeout);
    pending.reject(new Error('Forced task completion state was reset'));
    PENDING_FORCED_TASK_COMPLETIONS.delete(key);
  }
}

/** Test-only: read the forced-completion pool. */
export function getForcedTaskCompletions(): ReadonlyMap<string, ForcedTaskCompletionRecord> {
  return FORCED_TASK_COMPLETIONS;
}

function handleForceTaskCompletion(scope: TrainingTaskRegistryScope, rawArgs: Record<string, unknown>): object {
  const params = rawArgs.params as Record<string, unknown> | undefined;
  if (!params || typeof params !== 'object') {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'force_task_completion requires params',
    };
  }

  const taskId = params.task_id;
  if (typeof taskId !== 'string' || taskId.length === 0) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'task_id is required',
    };
  }
  if (taskId.length > 128) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'task_id exceeds maxLength 128',
    };
  }

  const result = params.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'result is required and must be an object (validates against async-response-data.json)',
    };
  }

  // Soft 256 KB cap on result payloads, per the spec's recommendation. Bounds
  // sandbox-amplified storage/echo DoS against the seller's task store.
  const resultBytes = JSON.stringify(result).length;
  if (resultBytes > 256 * 1024) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: `result payload exceeds 256 KB (${resultBytes} bytes)`,
    };
  }

  const completionKey = forcedTaskCompletionKey(taskId, scope);
  const existing = FORCED_TASK_COMPLETIONS.get(completionKey);
  if (existing) {
    // Idempotent replay: same params → no-op success.
    if (JSON.stringify(existing.result) === JSON.stringify(result)) {
      return {
        success: true,
        previous_state: 'completed',
        current_state: 'completed',
        message: `Task ${taskId} already completed with the same result`,
      };
    }
    // Diverging replay against a terminal task: INVALID_TRANSITION.
    return {
      success: false,
      error: 'INVALID_TRANSITION',
      error_detail: `Task "${taskId}" is already terminal (completed); cannot re-complete with diverging result`,
      current_state: 'completed',
    };
  }

  const pending = PENDING_FORCED_TASK_COMPLETIONS.get(completionKey);
  if (!pending) {
    return {
      success: false,
      error: 'NOT_FOUND',
      error_detail: `Task "${taskId}" is not awaiting forced completion for this sandbox account`,
    };
  }

  if (FORCED_TASK_COMPLETIONS.size >= MAX_FORCED_TASK_COMPLETIONS) {
    return {
      success: false,
      error: 'INVALID_STATE',
      error_detail: `Forced-completion cap reached (${MAX_FORCED_TASK_COMPLETIONS})`,
    };
  }

  FORCED_TASK_COMPLETIONS.set(completionKey, {
    result: result as Record<string, unknown>,
    scope,
    completedAt: new Date().toISOString(),
  });
  if (pending) {
    clearTimeout(pending.timeout);
    PENDING_FORCED_TASK_COMPLETIONS.delete(completionKey);
    pending.resolve(result as Record<string, unknown>);
  }

  return {
    success: true,
    previous_state: 'submitted',
    current_state: 'completed',
    message: `Task ${taskId} transitioned from submitted to completed`,
  };
}

function handleQueryProvenanceAuditObservations(session: SessionState, rawArgs: Record<string, unknown>): object {
  const params = rawArgs.params as Record<string, unknown> | undefined;
  if (!params || typeof params !== 'object') {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'query_provenance_audit_observations requires params',
    };
  }

  const creativeId = params.creative_id;
  if (typeof creativeId !== 'string' || creativeId.length === 0) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'creative_id is required',
    };
  }

  if (!session.creatives.has(creativeId)) {
    return {
      success: false,
      error: 'NOT_FOUND',
      error_detail: `Creative "${creativeId}" not found in this sandbox session`,
    };
  }

  return {
    success: true,
    creative_id: creativeId,
    audit_observations: session.complyExtensions.provenanceAuditObservations.get(creativeId) ?? [],
  };
}

// Seed-fixture equivalence is scoped to the same caller session as the seeded
// entities. A reset can therefore discard one run without touching another.
const SEED_CACHES = new Map<string, ReturnType<typeof createSeedFixtureCache>>();

function seedCacheForSession(sessionKey: string): ReturnType<typeof createSeedFixtureCache> {
  let cache = SEED_CACHES.get(sessionKey);
  if (!cache) {
    enforceMapCap(SEED_CACHES, sessionKey, 'seed fixture sessions');
    cache = createSeedFixtureCache();
    SEED_CACHES.set(sessionKey, cache);
  }
  return cache;
}

// Process-global pool for seed_creative_format. list_creative_formats has no
// tenant identity in its request schema (it's a global catalog read), so a
// session-scoped seed pool cannot reliably reach the listing call. Mirrored
// into session state so any test that reads complyExtensions.seededCreativeFormats
// still sees it. Test-only — sandbox controller is process-scoped by design.
const SEEDED_CREATIVE_FORMATS = new Map<string, Record<string, unknown>>();
const MAX_SEEDED_CREATIVE_FORMATS = 100;

/** Test-only: clear the process-global seeded creative formats pool. */
export function clearSeededCreativeFormats(): void {
  SEEDED_CREATIVE_FORMATS.clear();
}

/** Test-only: read the process-global seeded creative formats pool. */
export function getSeededCreativeFormats(): ReadonlyMap<string, Record<string, unknown>> {
  return SEEDED_CREATIVE_FORMATS;
}
