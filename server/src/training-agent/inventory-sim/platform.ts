/**
 * The media-buy surface of an inventory tenant (#9025 part B, #8993's
 * inventory role): get_products with forecasts, create_media_buy,
 * update_media_buy, get_media_buys and get_media_buy_delivery over a
 * simulated market (`market-store.ts`), plus the creative library a buyer or
 * storefront traffics its buys with (`creatives.ts`). No new tasks: AdCP
 * shapes as they are, filled from the delivery engine.
 */
import { AdcpError, type AccountStore, type DecisioningPlatform, type SalesPlatform } from '@adcp/sdk/server';
import { assertDiscoveryAccountProvisioned, syncAccountsUpsert } from '../v6-account-helpers.js';
import { canonicalizeAccountRef } from '../account-scope.js';
import { trainingBuyerAgentRegistry } from '../buyer-agent-registry.js';
import { getAgentUrl } from '../config.js';
import { decodeOffsetCursor, encodeOffsetCursor } from '../pagination.js';
import { reportingMetricIsAvailable } from '../task-handlers.js';
import { formatOptionsForTrainingFormats } from '../product-factory.js';
import {
  DAY_MS,
  EngineError,
  audienceCurve,
  priceGuidance,
  toAdcpForecast,
  trafficFor,
  type BookingTargeting,
  type ForecastResult,
  type Installment,
  InventorySimulation,
  type SeasonSeed,
  type SeedProduct,
} from './engine/index.js';
import { effectiveSeed } from './sandbox-world.js';
import { openMarket, withCallerMarkets, type DeliveryFinality, type MediaBuyRecord, type OpenMarket, type PackageRecord } from './market-store.js';
import { TestControllerError } from '@adcp/sdk/testing';
import {
  CreativeRequestError,
  assign,
  assignmentError,
  creativeApprovals,
  listCreatives,
  parseCreative,
  syncCreatives,
  upsertCreative,
  type CreativeCatalog,
  type CreativeError,
} from './creatives.js';
import {
  catalogIdOf,
  formatFilter,
  listSeedCreativeFormats,
  resolveCreativeFormat,
  resolveSeededCreativeFormat,
  seedFormatDeclarations,
  seededFormats,
  wireFormat,
  type FormatDeclaration,
} from './creative-wire.js';
import { TargetingError, parseOverlay, type ParsedOverlay, productTargetingFields, supportsOverlayRequirements, validateOverlayGlobally } from './targeting.js';
import { engineProducts, fixedPrice, floorPrice, seededPricing, wireOverrides, wirePricing, type SeededCatalog, type SeededPricingRecord, type SeededProductRecord } from './seeded-products.js';
import type { TrainingContext } from '../types.js';
import { TRAINING_AGENT_CROSS_MAJOR_CANDIDATE_CAPABILITIES, TRAINING_AGENT_CURRENT_ADCP_VERSION } from '../types.js';

export interface InventoryTenantProfile {
  tenantId: string;
  seed: SeasonSeed;
}

interface InventoryMeta {
  brand_domain?: string;
  [key: string]: unknown;
}

const DEFAULT_FORECAST_DAYS = 30;
/** How long past its curve a sponsorship keeps serving, so an installment
 * postponed by up to two weeks still delivers its audience. */
const POSTPONEMENT_ALLOWANCE_DAYS = 14;

/** Engine channels on the AdCP channel enum. */
const ADCP_CHANNEL: Record<string, string> = {
  display: 'display',
  olv: 'olv',
  podcast: 'podcast',
  newsletter: 'email',
  creator_video: 'influencer',
};

const REPORTED_METRICS = ['impressions', 'spend', 'clicks', 'ctr', 'viewable_impressions', 'conversions'];

type Ctx = { account?: unknown; authInfo?: { clientId?: string } };

function principalOf(ctx: Ctx): string | undefined {
  const account = ctx.account as { authInfo?: { principal?: unknown } } | undefined;
  const fromAccount = typeof account?.authInfo?.principal === 'string' ? account.authInfo.principal : undefined;
  return ctx.authInfo?.clientId ?? fromAccount;
}

function accountIdOf(ctx: Ctx): string {
  const id = (ctx.account as { id?: unknown } | undefined)?.id;
  return typeof id === 'string' ? id : 'public_sandbox';
}

function invalid(message: string, field?: string): AdcpError {
  return new AdcpError('INVALID_REQUEST', { recovery: 'correctable', message, ...(field && { field }) });
}

function isContext(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function creativeFailure(error: CreativeError): AdcpError {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new AdcpError(error.code as any, { recovery: 'correctable', message: error.message, ...(error.field && { field: error.field }), ...(error.details && { details: error.details }) });
}

function targetingFailure(error: unknown): unknown {
  if (!(error instanceof TargetingError)) return error;
  return new AdcpError(error.code, { recovery: 'correctable', message: error.message, field: error.field });
}

function fromEngine(error: unknown, field?: string): never {
  if (!(error instanceof EngineError)) throw error;
  switch (error.code) {
    case 'UNKNOWN_PRODUCT':
      throw new AdcpError('PRODUCT_NOT_FOUND', { recovery: 'correctable', message: error.message, ...(field && { field }) });
    case 'SOLD_OUT':
    case 'INSUFFICIENT_INVENTORY':
      throw new AdcpError('PRODUCT_UNAVAILABLE', { recovery: 'correctable', message: error.message, ...(field && { field }) });
    case 'BOOKING_NOT_FOUND':
      throw new AdcpError('PACKAGE_NOT_FOUND', { recovery: 'correctable', message: error.message, ...(field && { field }) });
    default:
      throw invalid(error.message, field);
  }
}

function parseInstant(value: unknown, field: string, nowMs: number): number {
  if (value === 'asap') return nowMs;
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) throw invalid(`${field} must be an ISO 8601 date-time`, field);
  return ms;
}

type FormatOptionRef = { scope?: unknown; format_option_id?: unknown; publisher_domain?: unknown };

/** Whether a wire product has a format option that `filters.format_option_refs`
 * names: a product-scoped ref by its id, a publisher-scoped one by id and
 * publisher domain. */
function servesFormatOptionRef(product: { format_options?: unknown }, refs: readonly FormatOptionRef[]): boolean {
  const options = Array.isArray(product.format_options) ? product.format_options as FormatOptionRef[] : [];
  return refs.some(ref => options.some(option => option.format_option_id === ref.format_option_id
    && (ref.scope !== 'publisher' || option.publisher_domain === ref.publisher_domain)));
}

/** Whether a wire product's reporting_capabilities cover every metric in
 * `filters.required_metrics`. */
function reportsAllMetrics(product: { reporting_capabilities?: unknown }, required: readonly string[]): boolean {
  const declared = new Set((product.reporting_capabilities as { available_metrics?: string[] } | undefined)?.available_metrics ?? []);
  return required.every(metric => reportingMetricIsAvailable(metric, declared));
}

/** `core/forecast-point.json` caps a point's label. */
const FORECAST_LABEL_MAX = 128;

/** The label of a forecast point priced at a product's first pricing option:
 * the option's id alone when the sentence would not fit, and its position
 * when the id would not either. */
function forecastLabel(pricingOptionId: string): string {
  const sentence = `Priced at pricing option ${pricingOptionId}`;
  if (sentence.length <= FORECAST_LABEL_MAX) return sentence;
  return pricingOptionId.length <= FORECAST_LABEL_MAX ? pricingOptionId : 'Priced at the first pricing option listed';
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

/** `total` whole units shared in proportion to `weights`, the largest
 * remainders taking the units left over. */
function apportion(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((acc, weight) => acc + weight, 0);
  const exact = weights.map(weight => (total * weight) / sum);
  const shares = exact.map(Math.floor);
  let left = total - shares.reduce((acc, share) => acc + share, 0);
  const byRemainder = exact.map((_, index) => index).sort((a, b) => (exact[b] - shares[b]) - (exact[a] - shares[a]) || a - b);
  for (const index of byRemainder) {
    if (left <= 0) break;
    shares[index] += 1;
    left -= 1;
  }
  return shares;
}

/** An RFC 3339 date-time with a time and an offset. */
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i;

/** A count a simulate_* scenario sends: absent is none. */
function controllerCount(params: Record<string, unknown>, key: string): number {
  const value = params[key];
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TestControllerError('INVALID_PARAMS', `${key} must be a non-negative integer`);
  }
  return value;
}

/** The finality simulate_delivery sets on a buy's reported delivery, or the
 * buy's current finality when it sends none of is_final, finalized_at and
 * measurement_window. finalized_at implies final; a buy made final without
 * one keeps the time it was already final at, or is final as of now. */
function finalityFrom(params: Record<string, unknown>, previous: DeliveryFinality | undefined, nowIso: string): DeliveryFinality | undefined {
  const { is_final: isFinal, finalized_at: finalizedAt, measurement_window: windowId } = params;
  if (isFinal === undefined && finalizedAt === undefined && windowId === undefined) return previous;
  if (isFinal !== undefined && typeof isFinal !== 'boolean') throw new TestControllerError('INVALID_PARAMS', 'is_final must be a boolean');
  if (finalizedAt !== undefined && (typeof finalizedAt !== 'string' || !DATE_TIME_RE.test(finalizedAt) || !Number.isFinite(Date.parse(finalizedAt)))) {
    throw new TestControllerError('INVALID_PARAMS', 'finalized_at must be an RFC 3339 date-time, such as 2027-01-04T12:00:00Z');
  }
  if (finalizedAt !== undefined && isFinal === false) throw new TestControllerError('INVALID_PARAMS', 'finalized_at is only for final delivery');
  if (windowId !== undefined && (typeof windowId !== 'string' || windowId.length === 0 || windowId.length > 50)) {
    throw new TestControllerError('INVALID_PARAMS', 'measurement_window must be a window_id of 1 to 50 characters');
  }
  const final = typeof isFinal === 'boolean' ? isFinal : finalizedAt !== undefined || (previous?.is_final ?? false);
  const window = windowId ?? previous?.measurement_window;
  return {
    is_final: final,
    ...(final && { finalized_at: typeof finalizedAt === 'string' ? new Date(Date.parse(finalizedAt)).toISOString() : previous?.finalized_at ?? nowIso }),
    ...(window !== undefined && { measurement_window: window }),
  };
}

function parseDateStart(value: unknown, field: string): number {
  const ms = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : Number.NaN;
  if (!Number.isFinite(ms)) throw invalid(`${field} must be a YYYY-MM-DD date`, field);
  return ms;
}

/** A season's format declarations and the creative catalogue built on them. */
interface CatalogEntry {
  declarations: FormatDeclaration[];
  catalog: CreativeCatalog;
}

export class InventoryPlatform implements DecisioningPlatform<{ strict: boolean }, InventoryMeta> {
  private readonly products: SeedProduct[];
  private readonly declarations: FormatDeclaration[];
  private readonly catalog: CreativeCatalog;
  /** format_option_id for each training catalogue format a placement names. */
  private readonly formatOptionIds: Map<string, string>;
  /** The catalogue of each season a market runs on. The tenant's own season
   * keeps the one built at construction; a caller's world gets one on first
   * use, over the tenant's declarations for the formats the world names. */
  private readonly catalogs = new WeakMap<SeasonSeed, CatalogEntry>();

  constructor(private readonly profile: InventoryTenantProfile) {
    this.products = profile.seed.products;
    this.declarations = seedFormatDeclarations(profile.seed.placements.flatMap(placement => placement.formats));
    // Placements name formats by training catalogue id; the creative library
    // keys them by format_option_id.
    this.formatOptionIds = new Map(this.declarations.map(declaration => [catalogIdOf(declaration), declaration.format_option_id]));
    this.catalog = this.buildCatalog(profile.seed, this.declarations);
    this.catalogs.set(profile.seed, { declarations: this.declarations, catalog: this.catalog });
  }

  private buildCatalog(seed: SeasonSeed, declarations: FormatDeclaration[]): CreativeCatalog {
    const optionIds = new Map(declarations.map(declaration => [catalogIdOf(declaration), declaration.format_option_id]));
    const productFormats = new Map(seed.products.map(product => [product.product_id, this.formatsOf(product, seed)]));
    const labels = new Map(declarations.map(declaration => [declaration.format_option_id, catalogIdOf(declaration)]));
    return {
      formats: new Set(optionIds.values()),
      productFormats: productId => productFormats.get(productId) ?? new Set(),
      label: formatOptionId => labels.get(formatOptionId) ?? formatOptionId,
      resolve: (input, field, allowed) => resolveCreativeFormat(declarations, input, field, allowed),
      wire: formatOptionId => wireFormat(declarations, formatOptionId),
      filter: filters => formatFilter(declarations, filters),
    };
  }

  private catalogEntry(seed: SeasonSeed): CatalogEntry {
    let entry = this.catalogs.get(seed);
    if (!entry) {
      const labels = new Set(seed.placements.flatMap(placement => placement.formats));
      const declarations = this.declarations.filter(declaration => labels.has(catalogIdOf(declaration)));
      entry = { declarations, catalog: this.buildCatalog(seed, declarations) };
      this.catalogs.set(seed, entry);
    }
    return entry;
  }

  /** The creative catalogue of a season a market runs on. */
  private catalogOf(seed: SeasonSeed): CreativeCatalog {
    return this.catalogEntry(seed).catalog;
  }

  get capabilities() {
    const channels = [...new Set(this.profile.seed.placements.map(placement => ADCP_CHANNEL[placement.channel]))];
    // Claim only the delivery types the seed sells: the content seed sells
    // guaranteed sponsorships only.
    const deliveryTypes = new Set(this.products.map(product => product.delivery_type));
    const specialisms = [
      ...(deliveryTypes.has('guaranteed') ? ['sales-guaranteed' as const] : []),
      ...(deliveryTypes.has('non_guaranteed') ? ['sales-non-guaranteed' as const] : []),
    ];
    return {
      ...TRAINING_AGENT_CROSS_MAJOR_CANDIDATE_CAPABILITIES,
      specialisms,
      creative_agents: [],
      channels: channels as never,
      pricingModels: ['cpm'] as const,
      targeting: { geo_countries: true },
      supportedBillings: ['agent', 'operator'] as const,
      account: { sandbox: true },
      // An inventory agent is read as a wholesale catalogue by the storefront
      // in front of it, as well as briefed directly.
      buyingModes: ['brief', 'wholesale'] as const,
      // A storefront calls with its own credential, not a per-buyer operator.
      requireOperatorAuth: false,
      // Creatives are synced to a library, or uploaded inline on a package,
      // and assigned to the packages that serve their format.
      creative: {
        hasCreativeLibrary: true,
        supportsCompliance: false,
        supportsGeneration: false,
        supportsTransformation: false,
        assignmentOperations: ['assign', 'unassign', 'replace'] as const,
      },
      features: { inlineCreativeManagement: true },
      // The router lists the scenarios (tenants/inventory.ts).
      compliance_testing: {},
      config: { strict: false },
    };
  }

  statusMappers = {};
  agentRegistry = trainingBuyerAgentRegistry;

  accounts: AccountStore<InventoryMeta> = {
    resolution: 'explicit',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    resolve: async (ref: any, ctx?: { authInfo?: { clientId?: string }; toolName?: string }) => {
      const principal = ctx?.authInfo?.clientId;
      const authInfo = principal ? { kind: 'api_key' as const, principal } : { kind: 'public' as const };
      if (ref == null) {
        return { id: 'public_sandbox', name: 'Public Sandbox', status: 'active', mode: 'sandbox', ctx_metadata: {}, sandbox: true, authInfo };
      }
      // get_products, the one discovery task these tenants serve, takes only
      // a natural key already provisioned with sync_accounts:
      // ACCOUNT_NOT_FOUND, never the public card. Other tasks keep resolving
      // any reference.
      const toolName = ctx?.toolName;
      if (toolName === 'get_products') {
        await assertDiscoveryAccountProvisioned(canonicalizeAccountRef(ref), toolName, principal);
      }
      const brandDomain = typeof ref.brand?.domain === 'string' ? (ref.brand.domain as string) : undefined;
      const id = typeof ref.account_id === 'string' ? (ref.account_id as string) : `synthetic_${brandDomain ?? 'anon'}`;
      return {
        id,
        name: brandDomain ?? id,
        status: 'active',
        mode: 'sandbox',
        ...(brandDomain && { brand: { domain: brandDomain } }),
        ctx_metadata: { brand_domain: brandDomain },
        sandbox: true,
        authInfo,
      };
    },
    upsert: syncAccountsUpsert,
  };

  private market(ctx: Ctx): Promise<OpenMarket> {
    return openMarket(this.profile.tenantId, this.profile.seed, principalOf(ctx));
  }

  /**
   * comply_test_controller `seed_product`: sell the fixture in the caller's
   * market on this tenant (`seeded-products.ts`). A replay stores the same
   * fixture again; the SDK refuses a divergent one.
   */
  seedProduct(principal: string | undefined, productId: string, fixture: Record<string, unknown>): Promise<void> {
    return this.seed(principal, (seeded, market) => {
      if (market.seed.products.some(product => product.product_id === productId)) {
        throw new TestControllerError('INVALID_PARAMS', `${productId} is one of this tenant's own products`);
      }
      seeded.products = [...(seeded.products ?? []).filter(record => record.product_id !== productId), { product_id: productId, fixture: structuredClone(fixture) }];
    });
  }

  /** comply_test_controller `seed_pricing_option`: price a seeded product. */
  seedPricingOption(principal: string | undefined, productId: string, pricingOptionId: string, fixture: Record<string, unknown>): Promise<void> {
    return this.seed(principal, seeded => {
      const others = (seeded.pricing_options ?? []).filter(record => record.product_id !== productId || record.pricing_option_id !== pricingOptionId);
      seeded.pricing_options = [...others, { product_id: productId, pricing_option_id: pricingOptionId, fixture: structuredClone(fixture) }];
    });
  }

  private seed(principal: string | undefined, change: (seeded: SeededCatalog, market: OpenMarket) => void): Promise<void> {
    return withCallerMarkets(principal, async () => {
      const market = await openMarket(this.profile.tenantId, this.profile.seed, principal);
      const seeded = structuredClone(market.doc.seeded ?? {});
      change(seeded, market);
      try {
        trafficFor(market.seed).withProducts(engineProducts(market.seed, seeded));
      } catch (error) {
        throw new TestControllerError('INVALID_PARAMS', error instanceof Error ? error.message : String(error));
      }
      market.doc.seeded = seeded;
      market.save();
    });
  }

  /** A buy in the caller's market that simulated delivery may land on, and
   * its live packages. */
  private simulationTarget(market: OpenMarket, mediaBuyId: unknown): { buy: MediaBuyRecord; packages: PackageRecord[] } {
    if (typeof mediaBuyId !== 'string') throw new TestControllerError('INVALID_PARAMS', 'params.media_buy_id is required');
    const buy = market.doc.media_buys.find(candidate => candidate.media_buy_id === mediaBuyId);
    if (!buy) throw new TestControllerError('NOT_FOUND', `Media buy ${mediaBuyId} not found`);
    const status = this.buyStatus(buy, market.nowMs);
    if (status === 'canceled' || status === 'completed') {
      throw new TestControllerError('INVALID_STATE', `Cannot simulate delivery for media buy in ${status} state`, status);
    }
    const packages = buy.packages.filter(pkg => !pkg.canceled);
    if (packages.length === 0) throw new TestControllerError('INVALID_STATE', `Media buy ${mediaBuyId} has no live packages`, status);
    return { buy, packages };
  }

  /**
   * comply_test_controller `simulate_delivery`: record the impressions,
   * clicks, conversions and spend given as engine delivery on the buy's live
   * packages, shared in proportion to their budgets and dated the caller's
   * sandbox day (`InventorySimulation#injectDelivery`). Reporting reads it
   * like served delivery, at once. Without reported_spend, a package spends
   * what its impressions cost at its rate. is_final, finalized_at and
   * measurement_window mark the buy's reported delivery from then on.
   */
  simulateDelivery(principal: string | undefined, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return withCallerMarkets(principal, async () => {
      const market = await openMarket(this.profile.tenantId, this.profile.seed, principal);
      const { buy, packages } = this.simulationTarget(market, params.media_buy_id);
      const impressions = controllerCount(params, 'impressions');
      const clicks = controllerCount(params, 'clicks');
      const conversions = controllerCount(params, 'conversions');
      const reported = params.reported_spend as { amount?: unknown; currency?: unknown } | undefined;
      if (reported !== undefined) {
        if (typeof reported?.amount !== 'number' || !Number.isFinite(reported.amount) || reported.amount < 0) {
          throw new TestControllerError('INVALID_PARAMS', 'reported_spend.amount must be a non-negative number');
        }
        if (reported.currency !== buy.currency) {
          throw new TestControllerError('INVALID_PARAMS', `Media buy ${buy.media_buy_id} is in ${buy.currency}, not ${String(reported.currency)}`);
        }
      }
      const previousFinality = buy.finality;
      const finality = finalityFrom(params, previousFinality, market.nowIso);
      const weights = packages.map(pkg => pkg.budget);
      const shares = {
        impressions: apportion(impressions, weights),
        clicks: apportion(clicks, weights),
        conversions: apportion(conversions, weights),
        cents: reported ? apportion(Math.round((reported.amount as number) * 100), weights) : undefined,
      };
      let spend = 0;
      packages.forEach((pkg, index) => {
        const cpm = market.sim.booking(pkg.package_id).cpm;
        const day = market.sim.injectDelivery(pkg.package_id, {
          impressions: shares.impressions[index],
          clicks: shares.clicks[index],
          conversions: shares.conversions[index],
          spend: shares.cents ? shares.cents[index] / 100 : roundMoney((shares.impressions[index] * cpm) / 1000),
          viewable_impressions: 0,
          completed_views: 0,
        }, market.nowMs);
        spend = roundMoney(spend + day.spend);
      });
      if (finality) buy.finality = finality;
      market.save();
      // Every simulated day on the buy, this one included.
      const cumulative = { impressions: 0, clicks: 0, conversions: 0, spend: 0 };
      for (const pkg of buy.packages) {
        for (const day of market.sim.booking(pkg.package_id).days.filter(record => record.simulated)) {
          cumulative.impressions += day.impressions;
          cumulative.clicks += day.clicks;
          cumulative.conversions += day.conversions;
          cumulative.spend = roundMoney(cumulative.spend + day.spend);
        }
      }
      return {
        success: true,
        simulated: {
          impressions,
          clicks,
          conversions,
          reported_spend: { amount: spend, currency: buy.currency },
          ...(finality !== previousFinality && finality),
        },
        cumulative: {
          impressions: cumulative.impressions,
          clicks: cumulative.clicks,
          conversions: cumulative.conversions,
          reported_spend: { amount: cumulative.spend, currency: buy.currency },
        },
        message: `Delivery simulated for ${buy.media_buy_id} on ${market.nowIso.slice(0, 10)}: ${impressions} impressions, ${buy.currency} ${spend.toFixed(2)} spend`,
      };
    });
  }

  /**
   * comply_test_controller `simulate_budget_spend`: bring each live package
   * of the buy (or of every buy on the account) to `spend_percentage` of its
   * budget, by recording the spend still missing, and the impressions it buys
   * at the package's rate, as engine delivery dated the caller's sandbox day.
   * Spend never goes down; the engine's pacing then serves only what budget
   * is left.
   */
  simulateBudgetSpend(principal: string | undefined, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return withCallerMarkets(principal, async () => {
      const percentage = params.spend_percentage;
      if (typeof percentage !== 'number' || !(percentage >= 0 && percentage <= 100)) {
        throw new TestControllerError('INVALID_PARAMS', 'spend_percentage must be between 0 and 100');
      }
      const market = await openMarket(this.profile.tenantId, this.profile.seed, principal);
      let targets: Array<{ buy: MediaBuyRecord; packages: PackageRecord[] }>;
      if (params.media_buy_id !== undefined) {
        targets = [this.simulationTarget(market, params.media_buy_id)];
      } else if (typeof params.account_id === 'string') {
        targets = market.doc.media_buys
          .filter(buy => buy.account_id === params.account_id && !['canceled', 'completed'].includes(this.buyStatus(buy, market.nowMs)))
          .map(buy => ({ buy, packages: buy.packages.filter(pkg => !pkg.canceled) }));
      } else {
        throw new TestControllerError('INVALID_PARAMS', 'simulate_budget_spend needs params.media_buy_id or params.account_id');
      }
      const entity = typeof params.media_buy_id === 'string' ? `media buy ${params.media_buy_id}` : `account ${String(params.account_id)}`;
      const live = targets.flatMap(target => target.packages);
      const budget = roundMoney(live.reduce((sum, pkg) => sum + pkg.budget, 0));
      if (budget <= 0) throw new TestControllerError('INVALID_PARAMS', `No live budget on ${entity}`);
      let computed = 0;
      for (const pkg of live) {
        const booking = market.sim.booking(pkg.package_id);
        const target = roundMoney((pkg.budget * percentage) / 100);
        computed = roundMoney(computed + target);
        const missing = roundMoney(target - booking.delivered.spend);
        if (missing <= 0) continue;
        market.sim.injectDelivery(pkg.package_id, {
          impressions: Math.floor((missing * 1000) / booking.cpm),
          spend: missing,
          clicks: 0,
          conversions: 0,
          viewable_impressions: 0,
          completed_views: 0,
        }, market.nowMs);
      }
      market.save();
      const currency = market.seed.currency;
      return {
        success: true,
        simulated: {
          spend_percentage: percentage,
          computed_spend: { amount: computed, currency },
          budget: { amount: budget, currency },
        },
        message: `Budget for ${entity} set to ${percentage}% consumed (${currency} ${computed.toFixed(2)} of ${budget.toFixed(2)})`,
      };
    });
  }

  /** Run a market handler as the caller's only market request
   * (`withCallerMarkets`). Every handler takes its context last. */
  private serialized<A extends unknown[], R>(handler: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
    return (...args: A) => withCallerMarkets(principalOf((args[args.length - 1] ?? {}) as Ctx), () => handler(...args));
  }

  private pricingOptionId(product: SeedProduct): string {
    return `${product.product_id}_cpm`;
  }

  /** The format_option_ids a product's placements serve. */
  private formatsOf(product: SeedProduct, seed: SeasonSeed): Set<string> {
    return new Set(product.placement_ids.flatMap(id =>
      (seed.placements.find(placement => placement.placement_id === id)?.formats ?? []).map(label => this.formatOptionIds.get(label)!)));
  }

  /** What the caller seeded for a product, if it is a seeded one. */
  private seededProduct(market: OpenMarket, productId: string): { record: SeededProductRecord; pricing: SeededPricingRecord[] } | undefined {
    const record = market.doc.seeded?.products?.find(candidate => candidate.product_id === productId);
    return record && { record, pricing: seededPricing(market.doc.seeded!, productId) };
  }

  /** The pricing option ids a product sells under: a seeded product's
   * seeded ones, when it has any, otherwise its CPM. */
  private pricingOptionIds(market: OpenMarket, product: SeedProduct): string[] {
    const seeded = this.seededProduct(market, product.product_id)?.pricing ?? [];
    return seeded.length > 0 ? seeded.map(option => option.pricing_option_id) : [this.pricingOptionId(product)];
  }

  /** The CPM a package books at under a pricing option when it names no bid:
   * a guaranteed option's fixed price, an auction option's floor, otherwise
   * the product's own rate or its placements' lowest floor in `seed`, the
   * season the caller's simulation runs on. */
  private optionCpm(product: SeedProduct, option: SeededPricingRecord | undefined, seed: SeasonSeed): number {
    if (product.delivery_type === 'guaranteed') return (option && fixedPrice(option)) ?? product.rate_cpm!;
    return (option && floorPrice(option))
      ?? Math.min(...product.placement_ids.map(id => seed.placements.find(placement => placement.placement_id === id)!.floor_cpm));
  }

  /** The AdCP channels a product sells: a seeded product's own, when its
   * fixture names them, otherwise its placements'. */
  private channelsOf(market: OpenMarket, product: SeedProduct): string[] {
    const channels = this.seededProduct(market, product.product_id)?.record.fixture.channels;
    if (Array.isArray(channels)) return channels.map(String);
    return product.placement_ids.map(id => ADCP_CHANNEL[market.seed.placements.find(placement => placement.placement_id === id)!.channel]);
  }

  /** The creative catalogue for a caller's market. A product the caller
   * seeded serves the formats of the placements it sells on and the format
   * options its fixture declares, and creatives may be in those options too. */
  private catalogFor(market: OpenMarket): CreativeCatalog {
    const { declarations: own, catalog: base } = this.catalogEntry(market.seed);
    const records = market.doc.seeded?.products ?? [];
    if (records.length === 0) return base;
    const { declarations: seeded, byProduct } = seededFormats(records);
    const all = [...own, ...seeded];
    const labels = new Map(seeded.map(declaration => [declaration.format_option_id, catalogIdOf(declaration)]));
    return {
      formats: new Set([...base.formats, ...seeded.map(declaration => declaration.format_option_id)]),
      productFormats: productId => {
        const ownFormats = base.productFormats(productId);
        if (ownFormats.size > 0 || !market.sim.traffic.products.has(productId)) return ownFormats;
        return new Set([...this.formatsOf(market.sim.traffic.requireProduct(productId), market.seed), ...(byProduct.get(productId) ?? [])]);
      },
      label: formatOptionId => labels.get(formatOptionId) ?? base.label(formatOptionId),
      resolve: (input, field, allowed) => resolveSeededCreativeFormat(own, seeded, input, field, allowed),
      wire: formatOptionId => wireFormat(all, formatOptionId),
      // Named formats are the seller's own.
      filter: base.filter,
    };
  }

  /** A product's engine targeting and echoed overlay for a request's
   * `targeting_overlay`; a refusal becomes the AdCP error with the same code
   * and field. */
  private parseTargeting(overlay: unknown, seed: SeasonSeed, product: SeedProduct, field: string): ParsedOverlay {
    try {
      return parseOverlay(overlay, seed, product, field);
    } catch (error) {
      throw targetingFailure(error);
    }
  }

  /** Installments a collection product sells that are scheduled within the
   * flight: what a sponsorship package over that flight buys. */
  private installmentsIn(product: SeedProduct, sim: InventorySimulation, startMs: number, endMs: number): Installment[] {
    const first = sim.traffic.calendar.dayOf(startMs);
    const last = Math.ceil((endMs - sim.traffic.calendar.startMs) / DAY_MS);
    return sim.traffic.productInstallments(product.product_id)
      .filter(installment => installment.scheduled_day >= first && installment.scheduled_day < last);
  }

  /** When the audience of the last of these installments has built up. */
  private audienceEndMs(installments: Installment[], sim: InventorySimulation): number {
    const ends = installments.map(installment => {
      const channel = sim.traffic.collections.get(installment.collection_id)!.channel;
      return installment.scheduled_day + audienceCurve(channel).length + POSTPONEMENT_ALLOWANCE_DAYS;
    });
    return sim.traffic.calendar.startMs + Math.max(...ends) * DAY_MS;
  }

  private wireInstallments(product: SeedProduct, installments: Installment[], sim: InventorySimulation, nowMs: number) {
    const known = new Map(sim.installmentStatuses(nowMs, product.product_id).map(status => [status.installment_id, status]));
    return installments.map(installment => {
      const collection = sim.traffic.collections.get(installment.collection_id)!;
      const status = known.get(installment.installment_id)!;
      const domain = sim.seed.properties.find(property => property.property_id === collection.property_id)!.domain;
      return {
        installment_id: installment.installment_id,
        collection_ref: { publisher_domain: domain, collection_id: collection.collection_id },
        name: `${collection.name} #${installment.sequence}`,
        installment_number: String(installment.sequence),
        scheduled_at: `${status.rescheduled_date ?? installment.scheduled_date}T00:00:00Z`,
        status: status.state,
      };
    });
  }

  private wireProduct(product: SeedProduct, sim: InventorySimulation, nowMs: number, flight: { startMs: number; endMs: number }, targeting: BookingTargeting, budget?: number, seeded?: { record: SeededProductRecord; pricing: SeededPricingRecord[] }) {
    const seed = sim.seed;
    const installments = product.collection_ids ? this.installmentsIn(product, sim, flight.startMs, flight.endMs) : undefined;
    const placements = product.placement_ids.map(id => seed.placements.find(placement => placement.placement_id === id)!);
    const propertyIds = new Set(product.property_ids ?? placements.flatMap(placement => placement.property_ids));
    const properties = seed.properties.filter(property => propertyIds.has(property.property_id));
    const lag = Math.max(...placements.map(placement => placement.reporting_lag_days));
    const guaranteed = product.delivery_type === 'guaranteed';
    // The guidance is read from the season the caller's simulation runs on,
    // at its baseline: a shift or the daily wobble never moves it. Its
    // percentiles are the competing clearing prices of that baseline landscape.
    // Its `floor` is an extra key repeating the option's `floor_price`; AdCP's
    // price-guidance object defines only p25, p50, p75 and p90.
    const guidance = guaranteed ? undefined : priceGuidance(sim.seed, product);
    // Each pricing option books at its own CPM. The forecast is priced at the
    // first option's, and when another option books at a different rate its
    // point is labelled with the option it is for: the forecast schema has no
    // field that references one.
    const options = seeded?.pricing ?? [];
    const rate = this.optionCpm(product, options[0], seed);
    const label = options.some(option => this.optionCpm(product, option, seed) !== rate) ? forecastLabel(options[0].pricing_option_id) : undefined;
    const forecast: ForecastResult = installments?.length === 0
      ? { ...sim.forecast({ product_id: product.product_id, flight_start_ms: flight.startMs, flight_end_ms: flight.endMs }, nowMs), available: 0, impressions: 0, low: 0, high: 0, spend: 0, clicks: 0, viewable_impressions: 0, completed_views: 0, conversions: 0 }
      : sim.forecast({
        product_id: product.product_id,
        targeting: installments ? { ...targeting, installment_ids: installments.map(installment => installment.installment_id) } : targeting,
        flight_start_ms: flight.startMs,
        // A sponsorship's audience keeps arriving after the flight.
        flight_end_ms: installments ? Math.max(flight.endMs, this.audienceEndMs(installments, sim)) : flight.endMs,
        ...(budget !== undefined && { budget }),
        ...(guaranteed ? { rate_cpm: rate } : { bid_cpm: rate }),
      }, nowMs);
    const agentUrl = getAgentUrl();
    return {
      product_id: product.product_id,
      name: product.name,
      description: product.description,
      publisher_properties: properties.map(property => ({ publisher_domain: property.domain, selection_type: 'all' as const })),
      channels: [...new Set(placements.map(placement => ADCP_CHANNEL[placement.channel]))],
      format_options: formatOptionsForTrainingFormats([...new Set(placements.flatMap(placement => placement.formats))], agentUrl),
      delivery_type: product.delivery_type,
      ...(product.share_of_voice && { exclusivity: product.share_of_voice >= 1 ? 'exclusive' : 'non_exclusive' }),
      pricing_options: seeded?.pricing.length ? seeded.pricing.map(option => wirePricing(option, seed.currency)) : [{
        pricing_option_id: this.pricingOptionId(product),
        pricing_model: 'cpm' as const,
        currency: seed.currency,
        ...(guaranteed ? { fixed_price: product.rate_cpm! } : { floor_price: this.optionCpm(product, undefined, seed) }),
        ...(guidance && { price_guidance: guidance }),
      }],
      forecast: toAdcpForecast(forecast, {
        guaranteed,
        ...(budget !== undefined && { budget }),
        ...(label !== undefined && { label }),
        generatedAt: new Date(nowMs).toISOString(),
        validUntil: new Date(nowMs + DAY_MS).toISOString(),
      }),
      reporting_capabilities: {
        available_reporting_frequencies: ['daily'],
        expected_delay_minutes: (lag + 1) * 24 * 60,
        timezone: 'UTC',
        supports_webhooks: false,
        available_metrics: placements.some(placement => placement.rates.completion_rate > 0)
          ? [...REPORTED_METRICS, 'completed_views', 'completion_rate']
          : REPORTED_METRICS,
        date_range_support: 'date_range' as const,
        // A seeded product reports what its fixture declares (its metrics,
        // say) over these defaults, which fill the fields the schema requires.
        ...(seeded && isContext(seeded.record.fixture.reporting_capabilities) && structuredClone(seeded.record.fixture.reporting_capabilities)),
      },
      ...productTargetingFields(seed, product),
      ...(installments && {
        collections: (product.collection_ids ?? []).map(id => {
          const collection = sim.traffic.collections.get(id)!;
          const domain = seed.properties.find(property => property.property_id === collection.property_id)!.domain;
          return { publisher_domain: domain, collection_ids: [id] };
        }),
        installments: this.wireInstallments(product, installments, sim, nowMs),
      }),
      ...(seeded && wireOverrides(seeded.record)),
    };
  }

  private buyStatus(buy: MediaBuyRecord, nowMs: number): string {
    if (buy.canceled) return 'canceled';
    if (nowMs >= Date.parse(buy.end_time)) return 'completed';
    if (buy.paused) return 'paused';
    // No live package has a creative, so none can begin delivery: the buyer
    // has to act. The simulation still delivers the bookings as seeded.
    const live = buy.packages.filter(pkg => !pkg.canceled);
    if (live.length > 0 && live.every(pkg => !pkg.creative_assignments?.length)) return 'pending_creatives';
    if (nowMs < Date.parse(buy.start_time)) return 'pending_start';
    return 'active';
  }

  private wirePackage(pkg: PackageRecord, currency: string) {
    const overlay = pkg.targeting_overlay ?? (pkg.countries && { geo_countries: pkg.countries });
    return {
      package_id: pkg.package_id,
      product_id: pkg.product_id,
      pricing_option_id: pkg.pricing_option_id,
      budget: pkg.budget,
      currency,
      ...(pkg.impressions !== undefined && { impressions: pkg.impressions }),
      ...(pkg.bid_price !== undefined && { bid_price: pkg.bid_price }),
      ...(overlay && { targeting_overlay: overlay }),
      start_time: pkg.start_time,
      end_time: pkg.end_time,
      paused: pkg.paused,
      canceled: pkg.canceled,
      // Opaque buyer correlation data: kept unchanged, never interpreted.
      ...(pkg.context && { context: pkg.context }),
    };
  }

  /** This seed's formats as product format declarations, for the SDK's
   * creative format projection (`tenants/inventory.ts`): canonical inline
   * creatives in them then reach create_media_buy as these options. */
  formatDeclarations(): Record<string, unknown>[] {
    return this.declarations as unknown as Record<string, unknown>[];
  }

  /**
   * A package's inline creatives and creative_assignments. Inline creatives
   * join the caller's library; both must exist and be in a format the
   * package's product serves. create_media_buy adds, update_media_buy
   * replaces the package's assignments.
   */
  private applyPackageCreatives(market: OpenMarket, accountId: string, record: PackageRecord, pkg: Record<string, unknown>, field: string, replace: boolean): boolean {
    const inline = Array.isArray(pkg.creatives) ? pkg.creatives as unknown[] : undefined;
    const assignments = Array.isArray(pkg.creative_assignments) ? pkg.creative_assignments as unknown[] : undefined;
    if (!inline && !assignments) return false;
    const catalog = this.catalogFor(market);
    const weightOf = (value: unknown, at: string) => {
      if (value === undefined) return undefined;
      if (typeof value !== 'number' || !(value >= 0 && value <= 100)) throw invalid('weight must be a number from 0 to 100', at);
      return value;
    };
    const wanted: Array<{ creative_id: string; weight?: number }> = [];
    try {
      inline?.forEach((input, index) => {
        const at = `${field}.creatives[${index}]`;
        // The SDK hands these over canonicalized (format_option_ref and
        // format_kind); a kind matches only among the product's formats.
        const parsed = parseCreative(input, at, catalog, catalog.productFormats(record.product_id));
        if ('error' in parsed) throw creativeFailure(parsed.error);
        upsertCreative(market.doc, accountId, parsed.creative, market.nowIso);
        wanted.push({ creative_id: parsed.creative.creative_id, weight: weightOf((input as Record<string, unknown>).weight, `${at}.weight`) });
      });
    } catch (error) {
      if (error instanceof CreativeRequestError) throw creativeFailure(error.errors[0]);
      throw error;
    }
    assignments?.forEach((input, index) => {
      const at = `${field}.creative_assignments[${index}]`;
      const assignment = input as Record<string, unknown> | null;
      if (typeof assignment !== 'object' || assignment === null || typeof assignment.creative_id !== 'string') throw invalid('Each creative assignment needs a creative_id', at);
      if (assignment.placement_ids !== undefined || assignment.placement_refs !== undefined) {
        throw new AdcpError('UNSUPPORTED_FEATURE', { recovery: 'correctable', message: 'Products here do not declare placements to route creatives to', field: `${at}.placement_ids` });
      }
      wanted.push({ creative_id: assignment.creative_id, weight: weightOf(assignment.weight, `${at}.weight`) });
    });
    for (const { creative_id } of wanted) {
      const error = assignmentError(market.doc, accountId, catalog, creative_id, record, record.package_id, field);
      if (error) throw creativeFailure(error);
    }
    if (replace) delete record.creative_assignments;
    for (const { creative_id, weight } of wanted) assign(record, creative_id, weight, market.nowIso);
    return true;
  }

  private requireBuy(market: OpenMarket, mediaBuyId: string, ctx: Ctx): MediaBuyRecord {
    const buy = market.doc.media_buys.find(candidate => candidate.media_buy_id === mediaBuyId && candidate.account_id === accountIdOf(ctx));
    if (!buy) throw new AdcpError('MEDIA_BUY_NOT_FOUND', { recovery: 'correctable', message: `Unknown media buy ${mediaBuyId}`, field: 'media_buy_id' });
    return buy;
  }

  sales: SalesPlatform<InventoryMeta> = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getProducts: this.serialized(async (req: any, ctx) => {
      const market = await this.market(ctx);
      const filters = (req.filters ?? {}) as Record<string, unknown>;
      const startMs = filters.start_date !== undefined ? parseDateStart(filters.start_date, 'filters.start_date') : market.nowMs;
      const endMs = filters.end_date !== undefined
        ? parseDateStart(filters.end_date, 'filters.end_date') + DAY_MS
        : startMs + DEFAULT_FORECAST_DAYS * DAY_MS;
      if (endMs <= startMs) throw invalid('filters.end_date must not be before filters.start_date', 'filters.end_date');
      const countries = Array.isArray(filters.countries) ? filters.countries : undefined;
      const requestOverlay = req.targeting_overlay;
      if (requestOverlay !== undefined && requestOverlay !== null) {
        try {
          validateOverlayGlobally(requestOverlay, market.seed, 'targeting_overlay');
        } catch (error) {
          throw targetingFailure(error);
        }
      }
      const requiredOverlaySupport = req.required_overlay_support;
      /** The targeting a product is forecast under: the request's overlay
       * intersected with legacy `filters.countries`; undefined when the
       * product cannot serve it. */
      const targetingFor = (product: SeedProduct): BookingTargeting | undefined => {
        try {
          const { targeting } = this.parseTargeting(requestOverlay, market.seed, product, 'targeting_overlay');
          if (!countries) return targeting;
          let wanted: string[];
          try {
            wanted = parseOverlay({ geo_countries: countries }, market.seed, product, 'filters').targeting.region_ids ?? [];
          } catch (error) {
            if (error instanceof TargetingError) {
              throw new TargetingError(error.code, error.message, error.field.replace(/^filters\.geo_countries/, 'filters.countries'));
            }
            throw error;
          }
          const regionIds = targeting.region_ids ? targeting.region_ids.filter(id => wanted.includes(id)) : wanted;
          return regionIds.length > 0 ? { ...targeting, region_ids: regionIds } : undefined;
        } catch (error) {
          const refusal = targetingFailure(error);
          if (refusal instanceof AdcpError && (refusal.code === 'UNSUPPORTED_FEATURE' || refusal.code === 'PRODUCT_UNAVAILABLE')) return undefined;
          throw refusal;
        }
      };
      const budgetMax = (filters.budget_range as { max?: unknown } | undefined)?.max;
      const budget = typeof budgetMax === 'number' && budgetMax > 0 ? budgetMax : undefined;
      const channels = Array.isArray(filters.channels) ? new Set(filters.channels as string[]) : undefined;
      // With an account, forecasts net out the caller's own bookings, an
      // account-specific overlay, and the catalogue carries the caller's
      // seeded products. Without one the seller MUST answer with the public
      // card: the season's products against an empty market, the same for
      // every caller at the same simulated time.
      const scoped = req.account !== undefined && req.account !== null;
      const sim = scoped ? market.sim : InventorySimulation.create(market.seed, market.nowMs);
      const pagination = req.pagination as { max_results?: unknown; cursor?: string } | undefined;
      const offset = pagination ? decodeOffsetCursor('products', pagination.cursor) : 0;
      if (offset === null) throw invalid('pagination.cursor is malformed', 'pagination.cursor');
      const formatRefs = Array.isArray(filters.format_option_refs) ? filters.format_option_refs as FormatOptionRef[] : undefined;
      const requiredMetrics = Array.isArray(filters.required_metrics) && filters.required_metrics.length > 0 ? filters.required_metrics as string[] : undefined;
      // A caller's seeded products come first: a storyboard that seeds the
      // products it pages through reads them before the season's.
      const seededIds = new Set((market.doc.seeded?.products ?? []).map(record => record.product_id));
      const catalogue = [...sim.traffic.products.values()];
      const products = [...catalogue.filter(product => seededIds.has(product.product_id)), ...catalogue.filter(product => !seededIds.has(product.product_id))]
        .filter(product => filters.delivery_type === undefined || product.delivery_type === filters.delivery_type)
        .filter(product => !channels || this.channelsOf(market, product).some(channel => channels.has(channel)))
        .flatMap(product => {
          const targeting = targetingFor(product);
          return targeting ? [this.wireProduct(product, sim, market.nowMs, { startMs, endMs }, targeting, budget, this.seededProduct(market, product.product_id))] : [];
        })
        .filter(product => supportsOverlayRequirements((product as { overlay_support?: unknown }).overlay_support, requiredOverlaySupport))
        .filter(product => !formatRefs || servesFormatOptionRef(product, formatRefs))
        // Filter, never fail: a product must report every required metric, a
        // declared container (viewability) covering its leaves (viewable_rate).
        .filter(product => !requiredMetrics || reportsAllMetrics(product, requiredMetrics));
      market.save();
      if (!pagination) return { products, cache_scope: scoped ? 'account' : 'public' } as never;
      // Same page sizes as the sales tenant: 50 by default, at most 100.
      const maxResults = Math.min(typeof pagination.max_results === 'number' && pagination.max_results >= 1 ? pagination.max_results : 50, 100);
      const pageEnd = Math.min(offset + maxResults, products.length);
      const hasMore = pageEnd < products.length;
      return {
        products: products.slice(offset, pageEnd),
        cache_scope: scoped ? 'account' : 'public',
        pagination: { has_more: hasMore, total_count: products.length, ...(hasMore && { cursor: encodeOffsetCursor('products', pageEnd) }) },
      } as never;
    }),

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    createMediaBuy: this.serialized(async (req: any, ctx) => {
      const market = await this.market(ctx);
      const packages = Array.isArray(req.packages) ? req.packages : [];
      if (packages.length === 0) throw invalid('create_media_buy needs at least one package', 'packages');
      const buyStart = parseInstant(req.start_time, 'start_time', market.nowMs);
      const buyEnd = parseInstant(req.end_time, 'end_time', market.nowMs);
      if (buyEnd <= buyStart) throw invalid('end_time must be after start_time', 'end_time');
      const mediaBuyId = market.nextId('mb');
      const records: PackageRecord[] = [];
      packages.forEach((pkg: Record<string, unknown>, index: number) => {
        const field = `packages[${index}]`;
        // A request that can never be valid is rejected before any lookup, so
        // a negative budget reads as one whatever product it names.
        const budget = typeof pkg.budget === 'number' ? pkg.budget : Number.NaN;
        if (!(budget > 0)) throw invalid('Each package needs a positive budget', `${field}.budget`);
        const product = typeof pkg.product_id === 'string' ? market.sim.traffic.products.get(pkg.product_id) : undefined;
        if (!product) throw new AdcpError('PRODUCT_NOT_FOUND', { recovery: 'correctable', message: `Unknown product ${String(pkg.product_id)}`, field: `${field}.product_id` });
        const pricingIds = this.pricingOptionIds(market, product);
        if (typeof pkg.pricing_option_id !== 'string' || !pricingIds.includes(pkg.pricing_option_id)) {
          throw new AdcpError('INVALID_PRICING_OPTION', { recovery: 'correctable', message: `Product ${product.product_id} is priced by ${pricingIds.join(', ')}`, field: `${field}.pricing_option_id` });
        }
        const pricingOptionId = pkg.pricing_option_id;
        const seededOption = this.seededProduct(market, product.product_id)?.pricing
          .find(option => option.pricing_option_id === pricingOptionId);
        // A booking pays the price of the option chosen, not the first one the
        // product lists.
        const rate = this.optionCpm(product, seededOption, market.seed);
        const startMs = pkg.start_time !== undefined ? parseInstant(pkg.start_time, `${field}.start_time`, market.nowMs) : buyStart;
        const endMs = pkg.end_time !== undefined ? parseInstant(pkg.end_time, `${field}.end_time`, market.nowMs) : buyEnd;
        const { targeting, echo } = this.parseTargeting(pkg.targeting_overlay, market.seed, product, `${field}.targeting_overlay`);
        const bid = typeof pkg.bid_price === 'number' ? pkg.bid_price : undefined;
        const impressions = typeof pkg.impressions === 'number' ? pkg.impressions : undefined;
        let bookingEndMs = endMs;
        if (product.collection_ids) {
          // A sponsorship buys every installment scheduled in its flight, and
          // serves until their audience has built up.
          const installments = this.installmentsIn(product, market.sim, startMs, endMs);
          if (installments.length === 0) throw invalid(`No ${product.name} installments are scheduled in this flight`, `${field}.start_time`);
          targeting.installment_ids = installments.map(installment => installment.installment_id);
          bookingEndMs = Math.max(endMs, this.audienceEndMs(installments, market.sim));
        }
        const packageId = market.nextId('pkg');
        try {
          market.sim.book({
            booking_id: packageId,
            product_id: product.product_id,
            targeting,
            flight_start_ms: startMs,
            flight_end_ms: bookingEndMs,
            budget,
            ...(impressions !== undefined && { impression_goal: impressions }),
            ...(product.delivery_type === 'guaranteed' ? { rate_cpm: rate } : { bid_cpm: bid ?? rate }),
          }, market.nowMs);
        } catch (error) {
          // A goal the forecast cannot cover is the impressions asked for, or
          // what the budget buys when none were.
          const goalField = impressions !== undefined ? `${field}.impressions` : `${field}.budget`;
          fromEngine(error, error instanceof EngineError && error.code === 'INSUFFICIENT_INVENTORY' ? goalField : field);
        }
        const booking = market.sim.booking(packageId);
        const billingWindow = (pkg.measurement_terms as { billing_measurement?: { measurement_window?: unknown } } | undefined)
          ?.billing_measurement?.measurement_window;
        records.push({
          package_id: packageId,
          product_id: product.product_id,
          pricing_option_id: pricingOptionId,
          budget,
          ...(booking.impression_goal !== undefined && { impressions: booking.impression_goal }),
          ...(booking.kind === 'auction' && { bid_price: booking.cpm }),
          ...(targeting.installment_ids && { installment_ids: targeting.installment_ids }),
          ...(echo && { targeting_overlay: echo }),
          start_time: new Date(startMs).toISOString(),
          end_time: new Date(endMs).toISOString(),
          paused: false,
          canceled: false,
          ...(isContext(pkg.context) && { context: structuredClone(pkg.context) }),
          ...(typeof billingWindow === 'string' && { billing_measurement_window: billingWindow }),
        });
        this.applyPackageCreatives(market, accountIdOf(ctx), records[records.length - 1], pkg, field, false);
      });
      const buy: MediaBuyRecord = {
        media_buy_id: mediaBuyId,
        account_id: accountIdOf(ctx),
        ...(typeof req.name === 'string' && { name: req.name }),
        currency: market.seed.currency,
        start_time: new Date(buyStart).toISOString(),
        end_time: new Date(buyEnd).toISOString(),
        confirmed_at: market.nowIso,
        updated_at: market.nowIso,
        revision: 1,
        paused: false,
        canceled: false,
        packages: records,
        ...(isContext(req.context) && { context: structuredClone(req.context) }),
      };
      market.doc.media_buys.push(buy);
      market.save();
      return {
        media_buy_id: buy.media_buy_id,
        media_buy_status: this.buyStatus(buy, market.nowMs),
        confirmed_at: buy.confirmed_at,
        revision: buy.revision,
        currency: buy.currency,
        total_budget: records.reduce((sum, pkg) => sum + pkg.budget, 0),
        packages: records.map(pkg => this.wirePackage(pkg, buy.currency)),
        sandbox: true,
      } as never;
    }),

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    updateMediaBuy: this.serialized(async (buyId: string, patch: any, ctx) => {
      const market = await this.market(ctx);
      const buy = this.requireBuy(market, buyId, ctx);
      if (buy.canceled) {
        // Cancelling again is its own refusal; any other change is an invalid state.
        if (patch.canceled === true) throw new AdcpError('NOT_CANCELLABLE', { recovery: 'terminal', message: `Media buy ${buyId} is already canceled`, field: 'canceled' });
        throw new AdcpError('INVALID_STATE', { recovery: 'terminal', message: `Media buy ${buyId} is canceled` });
      }
      if (typeof patch.revision === 'number' && patch.revision !== buy.revision) {
        throw new AdcpError('CONFLICT', { recovery: 'correctable', message: `Media buy ${buyId} is at revision ${buy.revision}`, field: 'revision' });
      }
      // Targeting is set when a package is booked: refuse it before any change applies.
      (Array.isArray(patch.packages) ? patch.packages : []).forEach((change: Record<string, unknown>, index: number) => {
        if (change.targeting_overlay !== undefined) {
          throw new AdcpError('UNSUPPORTED_FEATURE', { recovery: 'correctable', message: 'A booked package\'s targeting_overlay cannot be changed', field: `packages[${index}].targeting_overlay` });
        }
      });
      const affected = new Set<string>();
      const apply = (pkg: PackageRecord, change: Parameters<InventorySimulation['update']>[1], field: string) => {
        try {
          market.sim.update(pkg.package_id, change, market.nowMs);
        } catch (error) {
          fromEngine(error, field);
        }
        affected.add(pkg.package_id);
      };
      if (patch.canceled === true) {
        // Root cancellation takes precedence over every other field.
        buy.canceled = true;
        for (const pkg of buy.packages) {
          if (pkg.canceled) continue;
          pkg.canceled = true;
          apply(pkg, { status: 'canceled' }, 'canceled');
        }
      } else {
        // Raised goals and flight-end changes go in after every other change, so
        // each is weighed against what the whole request leaves, whatever its
        // package order. A package's raise and end change land as one update.
        const deferred = new Map<string, { pkg: PackageRecord; impressions?: number; endMs?: number; impressionsField?: string }>();
        const defer = (pkg: PackageRecord, change: { impressions?: number; endMs?: number; impressionsField?: string }) => {
          const entry = deferred.get(pkg.package_id);
          if (entry) Object.assign(entry, change);
          else deferred.set(pkg.package_id, { pkg, ...change });
        };
        if (patch.end_time !== undefined) {
          const endMs = parseInstant(patch.end_time, 'end_time', market.nowMs);
          buy.end_time = new Date(endMs).toISOString();
          const { calendar } = market.sim.traffic;
          const endDay = Math.ceil((endMs - calendar.startMs) / DAY_MS);
          for (const pkg of buy.packages) {
            if (pkg.canceled) continue;
            // A package whose end day is unchanged keeps its flight and is not re-weighed.
            if (endDay === market.sim.booking(pkg.package_id).flight_end_day) pkg.end_time = new Date(endMs).toISOString();
            else defer(pkg, { endMs });
          }
        }
        (Array.isArray(patch.packages) ? patch.packages : []).forEach((change: Record<string, unknown>, index: number) => {
          const field = `packages[${index}]`;
          const pkg = buy.packages.find(candidate => candidate.package_id === change.package_id);
          if (!pkg) throw new AdcpError('PACKAGE_NOT_FOUND', { recovery: 'correctable', message: `Unknown package ${String(change.package_id)}`, field: `${field}.package_id` });
          if (pkg.canceled) {
            if (change.canceled === true) throw new AdcpError('NOT_CANCELLABLE', { recovery: 'terminal', message: `Package ${pkg.package_id} is already canceled`, field: `${field}.canceled` });
            throw new AdcpError('INVALID_STATE', { recovery: 'terminal', message: `Package ${pkg.package_id} is canceled`, field });
          }
          if (change.canceled === true) {
            // A package's cancellation takes precedence over its other fields.
            pkg.canceled = true;
            apply(pkg, { status: 'canceled' }, `${field}.canceled`);
            return;
          }
          if (typeof change.budget === 'number') {
            pkg.budget = change.budget;
            apply(pkg, { budget: change.budget }, `${field}.budget`);
          }
          if (typeof change.impressions === 'number') {
            if (change.impressions > (market.sim.booking(pkg.package_id).impression_goal ?? Number.POSITIVE_INFINITY)) {
              defer(pkg, { impressions: change.impressions, impressionsField: `${field}.impressions` });
            } else {
              pkg.impressions = change.impressions;
              apply(pkg, { impression_goal: change.impressions }, `${field}.impressions`);
            }
          }
          if (typeof change.bid_price === 'number') {
            pkg.bid_price = change.bid_price;
            apply(pkg, { bid_cpm: change.bid_price }, `${field}.bid_price`);
          }
          if (typeof change.paused === 'boolean') {
            pkg.paused = change.paused;
            apply(pkg, { status: change.paused || buy.paused ? 'paused' : 'active' }, `${field}.paused`);
          }
          if (this.applyPackageCreatives(market, accountIdOf(ctx), pkg, change, field, true)) affected.add(pkg.package_id);
          if (isContext(change.context)) {
            pkg.context = structuredClone(change.context);
            affected.add(pkg.package_id);
          }
        });
        if (typeof patch.paused === 'boolean') {
          buy.paused = patch.paused;
          for (const pkg of buy.packages) {
            if (!pkg.canceled) apply(pkg, { status: patch.paused || pkg.paused ? 'paused' : 'active' }, 'paused');
          }
        }
        // A package canceled later in the request takes no deferred change.
        // Shortened ends go in first, so the extensions and raises after them are weighed against the inventory they free.
        const frees = (entry: { pkg: PackageRecord; impressions?: number; endMs?: number }) => {
          if (entry.endMs === undefined || entry.impressions !== undefined) return false;
          const endDay = Math.ceil((entry.endMs - market.sim.traffic.calendar.startMs) / DAY_MS);
          return endDay < market.sim.booking(entry.pkg.package_id).flight_end_day;
        };
        const live = [...deferred.values()].filter(entry => !entry.pkg.canceled)
          .map(entry => ({ entry, frees: frees(entry) }))
          .sort((a, b) => Number(b.frees) - Number(a.frees))
          .map(({ entry }) => entry);
        const fieldOf = (entry: { impressions?: number; impressionsField?: string }) =>
          entry.impressions !== undefined && entry.impressionsField ? entry.impressionsField : 'end_time';
        for (const entry of live) {
          const { pkg, impressions, endMs } = entry;
          const change: Parameters<InventorySimulation['update']>[1] = {};
          if (impressions !== undefined) {
            pkg.impressions = impressions;
            change.impression_goal = impressions;
          }
          if (endMs !== undefined) {
            pkg.end_time = new Date(endMs).toISOString();
            change.flight_end_ms = endMs;
          }
          apply(pkg, change, fieldOf(entry));
        }
        // Each deferred change (a raised goal or a moved flight end) was weighed
        // before the ones after it went in; weigh them all again against the
        // state they leave together.
        if (live.length > 1) {
          for (const entry of live) {
            try {
              market.sim.requireGoalAvailable(entry.pkg.package_id, market.nowMs);
            } catch (error) {
              fromEngine(error, fieldOf(entry));
            }
          }
        }
      }
      buy.revision += 1;
      buy.updated_at = market.nowIso;
      market.save();
      return {
        media_buy_id: buy.media_buy_id,
        media_buy_status: this.buyStatus(buy, market.nowMs),
        revision: buy.revision,
        currency: buy.currency,
        total_budget: buy.packages.reduce((sum, pkg) => sum + pkg.budget, 0),
        affected_packages: buy.packages.filter(pkg => affected.has(pkg.package_id)).map(pkg => this.wirePackage(pkg, buy.currency)),
        sandbox: true,
      } as never;
    }),

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getMediaBuys: this.serialized(async (req: any, ctx) => {
      const market = await this.market(ctx);
      const ids = Array.isArray(req.media_buy_ids) ? new Set(req.media_buy_ids as string[]) : undefined;
      const buys = market.doc.media_buys.filter(buy => buy.account_id === accountIdOf(ctx) && (!ids || ids.has(buy.media_buy_id)));
      market.save();
      return {
        media_buys: buys.map(buy => ({
          media_buy_id: buy.media_buy_id,
          ...(buy.name && { name: buy.name }),
          status: this.buyStatus(buy, market.nowMs),
          currency: buy.currency,
          total_budget: buy.packages.reduce((sum, pkg) => sum + pkg.budget, 0),
          start_time: buy.start_time,
          end_time: buy.end_time,
          confirmed_at: buy.confirmed_at,
          created_at: buy.confirmed_at,
          updated_at: buy.updated_at,
          revision: buy.revision,
          ...(buy.context && { context: buy.context }),
          packages: buy.packages.map(pkg => {
            const approvals = creativeApprovals(pkg);
            return { ...this.wirePackage(pkg, buy.currency), ...(approvals && { creative_approvals: approvals }) };
          }),
        })),
        sandbox: true,
      } as never;
    }),

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getMediaBuyDelivery: this.serialized(async (filter: any, ctx) => {
      const market = await this.market(ctx);
      const ids = Array.isArray(filter.media_buy_ids) ? new Set(filter.media_buy_ids as string[]) : undefined;
      const buys = market.doc.media_buys.filter(buy => buy.account_id === accountIdOf(ctx) && (!ids || ids.has(buy.media_buy_id)));
      const fromDate = typeof filter.start_date === 'string' ? filter.start_date : undefined;
      const toDate = typeof filter.end_date === 'string' ? filter.end_date : undefined;
      const inRange = (date: string) => (!fromDate || date >= fromDate) && (!toDate || date < toDate);
      const deliveries = buys.map(buy => {
        // One finality covers every package of the buy. The row is final only
        // when that is final for the window each package's billing reconciles
        // on: a package final for an earlier window leaves the row provisional.
        const finality = buy.finality && {
          is_final: buy.finality.is_final,
          ...(buy.finality.finalized_at && { finalized_at: buy.finality.finalized_at }),
        };
        const rowFinal = buy.finality?.is_final === true && buy.packages.every(pkg =>
          pkg.billing_measurement_window === undefined || pkg.billing_measurement_window === buy.finality!.measurement_window);
        const rowFinality = finality && (rowFinal ? finality : { is_final: false });
        const daily = new Map<string, { impressions: number; spend: number }>();
        const byPackage = buy.packages.map(pkg => {
          const report = market.sim.delivery(pkg.package_id, market.nowMs);
          const days = report.days.filter(day => inRange(day.date));
          const sum = (key: 'impressions' | 'spend' | 'clicks' | 'viewable_impressions' | 'completed_views' | 'conversions') =>
            days.reduce((total, day) => total + day[key], 0);
          for (const day of days) {
            const row = daily.get(day.date) ?? { impressions: 0, spend: 0 };
            row.impressions += day.impressions;
            row.spend = Math.round((row.spend + day.spend) * 100) / 100;
            daily.set(day.date, row);
          }
          const impressions = sum('impressions');
          const expected = report.expected_impressions;
          return {
            package_id: pkg.package_id,
            impressions,
            spend: Math.round(sum('spend') * 100) / 100,
            clicks: sum('clicks'),
            ...(impressions > 0 && { ctr: sum('clicks') / impressions }),
            viewable_impressions: sum('viewable_impressions'),
            ...(sum('completed_views') > 0 && { completed_views: sum('completed_views') }),
            conversions: sum('conversions'),
            pricing_model: 'cpm',
            rate: report.booking.cpm,
            currency: buy.currency,
            ...(expected !== undefined && expected > 0 && !fromDate && !toDate && { pacing_index: Math.round((impressions / expected) * 1000) / 1000 }),
            ...finality,
            ...(buy.finality?.measurement_window && { measurement_window: buy.finality.measurement_window }),
          };
        });
        const totals = byPackage.reduce((acc, row) => ({
          impressions: acc.impressions + row.impressions,
          spend: Math.round((acc.spend + row.spend) * 100) / 100,
          clicks: acc.clicks + row.clicks,
          conversions: acc.conversions + row.conversions,
        }), { impressions: 0, spend: 0, clicks: 0, conversions: 0 });
        return {
          media_buy_id: buy.media_buy_id,
          currency: buy.currency,
          status: this.buyStatus(buy, market.nowMs),
          pricing_model: 'cpm',
          ...rowFinality,
          totals,
          by_package: byPackage,
          daily_breakdown: [...daily.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, row]) => ({ date, ...row })),
        };
      });
      const starts = buys.map(buy => Date.parse(buy.start_time));
      const periodStart = fromDate ? Date.parse(`${fromDate}T00:00:00Z`) : starts.length > 0 ? Math.min(...starts) : market.nowMs;
      const periodEnd = toDate ? Math.min(Date.parse(`${toDate}T00:00:00Z`), market.nowMs) : market.nowMs;
      market.save();
      return {
        reporting_period: {
          start: new Date(Math.min(periodStart, periodEnd)).toISOString(),
          end: new Date(periodEnd).toISOString(),
        },
        currency: market.seed.currency,
        media_buy_deliveries: deliveries,
        sandbox: true,
      } as never;
    }),
  };

  /**
   * sync_creatives, list_creatives and list_creative_formats. They register as
   * raw media-buy handlers because sync_creatives needs the whole request:
   * the SDK hands `sales.syncCreatives` only the creatives, without the
   * assignments.
   */
  creativeHandlers(storyboardCompat?: TrainingContext['storyboardCompat']) {
    return {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      syncCreatives: this.serialized(async (req: any, ctx: Ctx) => {
        const market = await this.market(ctx);
        const { payload, persist } = syncCreatives(market.doc, accountIdOf(ctx), req, this.catalogFor(market), market.nowIso);
        if (persist) market.save();
        return payload as never;
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      listCreatives: this.serialized(async (req: any, ctx: Ctx) => {
        const market = await this.market(ctx);
        const payload = listCreatives(market.doc, accountIdOf(ctx), req, this.catalogFor(market));
        market.save();
        return payload as never;
      }),
      // The training creative catalogue, limited to the formats the caller's
      // season serves. Read-only: it opens no market.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      listCreativeFormats: async (req: any, ctx: Ctx) => {
        const principal = principalOf(ctx);
        // The catalogue is built at 3.3; the tenant response enhancer gives it
        // the served release's field names (accepts_params, max_chars at
        // 4.0; #8902).
        const training: TrainingContext = {
          mode: 'open',
          principal: principal ?? 'anonymous',
          servedAdcpVersion: TRAINING_AGENT_CURRENT_ADCP_VERSION,
          ...(storyboardCompat && { storyboardCompat }),
        };
        const seed = await effectiveSeed(this.profile.tenantId, principal, this.profile.seed);
        return await listSeedCreativeFormats(this.catalogEntry(seed).declarations, req ?? {}, training) as never;
      },
    };
  }
}

