/**
 * Inventory tenants (#9025 part B; the inventory role of #8993): simulated
 * systems that forecast, book and deliver over simulated time, driven by the
 * deterministic engine in `../inventory-sim/engine/` and the caller's sandbox
 * clock.
 *
 * - `/inventory-adserver` — display, video and a homepage takeover, sold
 *   guaranteed and in a first-price auction.
 * - `/inventory-content` — a podcast, a newsletter and a creator series,
 *   sold as exclusive sponsorships of the installments scheduled in a
 *   package's flight. Installments run, are postponed or are cancelled on
 *   their dates, and each builds its audience over its channel's curve.
 * - `/adserver-us` — an ad server of the same kind as `/inventory-adserver`
 *   with its own season: run of site 300x250 display on three US publishers,
 *   Northstar in an open auction, Meridian and Harbor guaranteed at a fixed
 *   CPM, sold in US regions.
 *
 * Their `comply_test_controller` serves `sandbox_clock` (get, start and advance
 * the caller's sandbox clock), `simulation_truth` (a sandbox readout of what
 * the caller's market actually did), `win_share_cut` (a sandbox fault that
 * makes the caller's auction lines win a fraction of their normal wins over a
 * window of days), `conversion_cut` (a sandbox fault that scales the
 * conversions of the caller's lines over a window of days),
 * `reporting_gap` (a sandbox fault that pauses the delivery reports of the
 * caller's lines over a window of days) and `clearing_price_shift` (a sandbox
 * fault that raises the clearing prices of the competing demand, on a season
 * with a bid landscape). `conversion_cut` and `reporting_gap`
 * act on the auction lines unless their `delivery_types` param names others.
 * `sandbox_world` (put or get the world, a season the caller supplies, that
 * the tenant runs the caller's markets on in place of its own season).
 * The router intercepts all seven, as the SDK's controller config has no slot
 * for them. It also serves `reset_state`
 * (unpin the clock and discard the caller's markets and worlds on every
 * inventory tenant), seeds accounts, products and pricing options, and serves
 * `simulate_delivery` and `simulate_budget_spend` as delivery recorded in the
 * engine.
 *
 * They speak the media-buy protocol as it is; no new tasks. They are not in
 * the host's brand.json or adagents.json tenant listings.
 */

import type { TenantConfig } from '@adcp/sdk/server';
import { ADSERVER_SEASON, ADSERVER_US_SEASON, CONTENT_SEASON, type SeasonSeed } from '../inventory-sim/engine/index.js';
import { InventoryPlatform, type InventoryTenantProfile } from '../inventory-sim/platform.js';
import { readSeasonFile } from '../inventory-sim/season-file.js';
import { TRAINING_FORMAT_LABELS } from '../product-factory.js';
import { createLogger } from '../../logger.js';
import { callerMarketContents, resetMarket, withCallerMarkets } from '../inventory-sim/market-store.js';
import { SANDBOX_CLOCK_SCENARIO, handleSandboxClock } from '../inventory-sim/sandbox-clock.js';
import type { GrantRecord, LoadedSandbox } from '../account-sandbox.js';
import { SIMULATION_TRUTH_SCENARIO, handleSimulationTruth } from '../inventory-sim/truth-scenario.js';
import { SANDBOX_WORLD_SCENARIO, handleSandboxWorld, resetWorld } from '../inventory-sim/sandbox-world.js';
import { WIN_SHARE_CUT_SCENARIO, handleWinShareCut } from '../inventory-sim/win-share-cut-scenario.js';
import { CONVERSION_CUT_SCENARIO, handleConversionCut } from '../inventory-sim/conversion-cut-scenario.js';
import { REPORTING_GAP_SCENARIO, handleReportingGap } from '../inventory-sim/reporting-gap-scenario.js';
import { CLEARING_PRICE_SHIFT_SCENARIO, handleClearingPriceShift } from '../inventory-sim/clearing-price-shift-scenario.js';
import { resetReportingSubscriptionProbe } from '../subscription-probe.js';
import { getTenantSigningMaterial } from './signing.js';
import { listAccountsTool } from './account-tools.js';
import type { TrainingContext } from '../types.js';
import { creativeProjectionAdapters } from '../task-handlers.js';
import { SALES_COMPLY_INPUT_SCHEMA, createPrincipalScopedSeedCache, seedAccountAdapter } from './comply.js';

export const INVENTORY_ADSERVER_TENANT_ID = 'inventory-adserver';
export const INVENTORY_CONTENT_TENANT_ID = 'inventory-content';
export const INVENTORY_ADSERVER_US_TENANT_ID = 'adserver-us';

const logger = createLogger('training-agent-inventory-tenants');

interface InventoryTenantEntry {
  id: string;
  kind: 'adserver' | 'content';
  /** Env var naming the season file that replaces the tenant's shipped season. */
  seasonFileEnv: string;
  shipped: SeasonSeed;
  label: string;
  /** MCP server name reported on initialize. Default: the platform's. */
  serverName?: string;
  /** Prefix of the tenant's signing key id. Default: the platform's. */
  kidPrefix?: string;
}

const INVENTORY_TENANTS: readonly InventoryTenantEntry[] = [
  {
    id: INVENTORY_ADSERVER_TENANT_ID,
    kind: 'adserver',
    seasonFileEnv: 'TRAINING_AGENT_INVENTORY_ADSERVER_SEASON_FILE',
    shipped: ADSERVER_SEASON,
    label: 'Training agent — inventory: ad server',
  },
  {
    id: INVENTORY_CONTENT_TENANT_ID,
    kind: 'content',
    seasonFileEnv: 'TRAINING_AGENT_INVENTORY_CONTENT_SEASON_FILE',
    shipped: CONTENT_SEASON,
    label: 'Training agent — inventory: content',
  },
  {
    // The id is part of every stored market document's key; it is final once deployed.
    id: INVENTORY_ADSERVER_US_TENANT_ID,
    kind: 'adserver',
    seasonFileEnv: 'TRAINING_AGENT_INVENTORY_ADSERVER_US_SEASON_FILE',
    shipped: ADSERVER_US_SEASON,
    label: 'Ad server: Northstar, Meridian and Harbor',
    serverName: 'northstar-meridian-harbor-adserver',
    kidPrefix: '',
  },
];

/** Env var naming the season file that replaces a tenant's shipped season. */
export const INVENTORY_SEASON_FILE_ENV: Readonly<Record<string, string>> = Object.fromEntries(
  INVENTORY_TENANTS.map(tenant => [tenant.id, tenant.seasonFileEnv]),
);

function seasonFor(tenant: InventoryTenantEntry, env: NodeJS.ProcessEnv): SeasonSeed {
  const envVar = tenant.seasonFileEnv;
  const file = env[envVar]?.trim();
  if (!file) return tenant.shipped;
  let seed: SeasonSeed;
  try {
    seed = readSeasonFile(file, { formats: TRAINING_FORMAT_LABELS });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${envVar}=${file}: ${reason}`, { cause: error });
  }
  logger.info(`${tenant.id}: season ${seed.seed_id} from ${file}`);
  return seed;
}

/** Each inventory tenant's profile: the season file its env var names, else
 * the shipped season (the same object, so hosted output is unchanged). A bad
 * file throws, naming the env var and the path. */
export function resolveInventoryTenantProfiles(env: NodeJS.ProcessEnv): Record<string, InventoryTenantProfile> {
  const profiles: Record<string, InventoryTenantProfile> = {};
  for (const tenant of INVENTORY_TENANTS) {
    const seed = seasonFor(tenant, env);
    profiles[tenant.id] = { tenantId: tenant.id, seed };
  }
  return profiles;
}

export const INVENTORY_TENANT_PROFILES: Readonly<Record<string, InventoryTenantProfile>> =
  resolveInventoryTenantProfiles(process.env);

export const INVENTORY_TENANT_IDS: readonly string[] = Object.keys(INVENTORY_TENANT_PROFILES);

/** Inventory tenants that are ad servers, whichever season they run. */
export const INVENTORY_ADSERVER_KIND_TENANT_IDS: readonly string[] =
  INVENTORY_TENANTS.filter(tenant => tenant.kind === 'adserver').map(tenant => tenant.id);

const TENANT_ENTRIES: Readonly<Record<string, InventoryTenantEntry>> = Object.fromEntries(
  INVENTORY_TENANTS.map(tenant => [tenant.id, tenant]),
);

export function isAdserverKindTenant(tenantId: string): boolean {
  return INVENTORY_ADSERVER_KIND_TENANT_IDS.includes(tenantId);
}

export function isInventoryTenant(tenantId: string): boolean {
  return INVENTORY_TENANT_IDS.includes(tenantId);
}

/** Controller scenarios an inventory tenant lists. */
export const INVENTORY_COMPLY_SCENARIOS: readonly string[] = [
  'reset_state', SANDBOX_CLOCK_SCENARIO, SANDBOX_WORLD_SCENARIO, SIMULATION_TRUTH_SCENARIO, WIN_SHARE_CUT_SCENARIO, CONVERSION_CUT_SCENARIO, REPORTING_GAP_SCENARIO, CLEARING_PRICE_SHIFT_SCENARIO, 'seed_account', 'seed_product', 'seed_pricing_option',
  'simulate_delivery', 'simulate_budget_spend',
];

function grantUntouched(grant: GrantRecord): boolean {
  return grant.unauthorized_at === undefined
    && grant.regranted_at === undefined
    && grant.allowed_tasks === undefined
    && grant.reporting_unauthorized_at === undefined
    && grant.read_only !== true
    && grant.history.length === 1
    && grant.history[0].unauthorized_at === undefined;
}

/**
 * Why the caller's sandbox is not unused, or undefined when it is. Reads only.
 *
 * Grants, timezone changes and markets are stamped from the clock, and a clock
 * moved behind a stamp leaves it in the future. A sandbox is unused while the
 * clock is unpinned, no timezone changed, every grant is untouched and no
 * inventory tenant holds the caller's buys, creatives, seeded products, win
 * share cuts, conversion cuts, reporting gaps or clearing price shifts.
 */
async function usedSandboxReason(sandbox: LoadedSandbox, principal: string | undefined): Promise<string | undefined> {
  const { doc } = sandbox;
  if (doc.simulated_now !== undefined) return `the clock is already pinned at ${doc.simulated_now}`;
  if (doc.timezone_changes.some(entry => entry.changes.length > 0)) return 'account timezone changes are recorded';
  const changed = doc.grants.find(grant => !grantUntouched(grant));
  if (changed) return `your grant on ${changed.account_id} has changed since ${changed.authorized_at}`;
  const markets = await callerMarketContents(principal, INVENTORY_TENANT_IDS);
  const holding = markets.find(market => market.hasContent);
  if (holding) {
    const faults = holding.hasClearingPriceShift
      ? 'a win share cut, a conversion cut, a reporting gap or a clearing price shift'
      : 'a win share cut, a conversion cut or a reporting gap';
    return `${holding.tenantId} holds your media buys, creatives or seeded products, or ${faults}`;
  }
  return undefined;
}

/**
 * Claim the caller's sandbox for a clock start. Returns why it cannot be
 * claimed, or undefined when it can.
 *
 * Claiming it also clears state: the untouched grants (recreated at the
 * started clock on the next account read) and empty stored markets are removed
 * from the document and the store. The caller saves the document. A stored
 * world is not market content and stays.
 */
async function claimUnusedSandbox(sandbox: LoadedSandbox, principal: string | undefined): Promise<string | undefined> {
  const reason = await usedSandboxReason(sandbox, principal);
  if (reason) return reason;
  sandbox.doc.grants = [];
  for (const tenantId of INVENTORY_TENANT_IDS) await resetMarket(tenantId, principal);
  return undefined;
}

/** `sandbox_clock` for a caller, called on one inventory tenant. Moving the
 * clock runs the market's days, so it is one of the caller's market requests. */
export function handleInventorySandboxClock(tenantId: string, params: Record<string, unknown>, principal: string | undefined) {
  return withCallerMarkets(principal, () => handleSandboxClock(
    params,
    { mode: 'open', principal: principal ?? 'anonymous' },
    INVENTORY_TENANT_PROFILES[tenantId],
    sandbox => claimUnusedSandbox(sandbox, principal),
  ));
}

/** `sandbox_world` for a caller, called on one inventory tenant. A put checks the
 * sandbox, stores the world and discards the tenant's empty market, and a get
 * reads the stored world, so each is one of the caller's market requests. */
export function handleInventorySandboxWorld(tenantId: string, params: Record<string, unknown>, principal: string | undefined) {
  return withCallerMarkets(principal, () => handleSandboxWorld(
    params,
    INVENTORY_TENANT_PROFILES[tenantId],
    principal,
    sandbox => usedSandboxReason(sandbox, principal),
  ));
}

/** `simulation_truth` for a caller, called on one inventory tenant. Opening
 * the market catches it up to the clock, so it is one of the caller's market
 * requests; nothing is saved. */
export function handleInventorySimulationTruth(tenantId: string, params: Record<string, unknown>, principal: string | undefined) {
  return withCallerMarkets(principal, () => handleSimulationTruth(params, INVENTORY_TENANT_PROFILES[tenantId], principal));
}

/** `win_share_cut` for a caller, called on one inventory tenant. Opening the
 * market catches it up to the clock, so it is one of the caller's market
 * requests; the engine's accepted change is saved. */
export function handleInventoryWinShareCut(tenantId: string, params: Record<string, unknown>, principal: string | undefined) {
  return withCallerMarkets(principal, () => handleWinShareCut(params, INVENTORY_TENANT_PROFILES[tenantId], principal));
}

/** `conversion_cut` for a caller, called on one inventory tenant. Opening the
 * market catches it up to the clock, so it is one of the caller's market
 * requests; the engine's accepted change is saved. */
export function handleInventoryConversionCut(tenantId: string, params: Record<string, unknown>, principal: string | undefined) {
  return withCallerMarkets(principal, () => handleConversionCut(params, INVENTORY_TENANT_PROFILES[tenantId], principal));
}

/** `reporting_gap` for a caller, called on one inventory tenant. Opening the
 * market catches it up to the clock, so it is one of the caller's market
 * requests; the engine's accepted change is saved. */
export function handleInventoryReportingGap(tenantId: string, params: Record<string, unknown>, principal: string | undefined) {
  return withCallerMarkets(principal, () => handleReportingGap(params, INVENTORY_TENANT_PROFILES[tenantId], principal));
}

/** `clearing_price_shift` for a caller, called on one inventory tenant. Opening
 * the market catches it up to the clock, so it is one of the caller's market
 * requests; the engine's accepted change is saved. */
export function handleInventoryClearingPriceShift(tenantId: string, params: Record<string, unknown>, principal: string | undefined) {
  return withCallerMarkets(principal, () => handleClearingPriceShift(params, INVENTORY_TENANT_PROFILES[tenantId], principal));
}

/** `reset_state`: unpin the caller's clock, which every tenant shares, and
 * discard the caller's market and world on every inventory tenant with it. */
async function resetInventoryCaller(principal: string | undefined): Promise<void> {
  await withCallerMarkets(principal, async () => {
    await resetReportingSubscriptionProbe({ mode: 'open', principal: principal ?? 'anonymous' });
    for (const id of INVENTORY_TENANT_IDS) {
      await resetMarket(id, principal);
      await resetWorld(id, principal);
    }
  });
}

function callerOf(ctx: { authInfo?: unknown }): string | undefined {
  return (ctx.authInfo as { clientId?: string } | undefined)?.clientId;
}

export function buildInventoryTenantConfig(
  tenantId: string,
  host: string,
  options: { storyboardCompat?: TrainingContext['storyboardCompat'] } = {},
): { tenantId: string; config: TenantConfig } {
  const profile = INVENTORY_TENANT_PROFILES[tenantId];
  if (!profile) throw new Error(`Unknown inventory tenant ${tenantId}`);
  const entry = TENANT_ENTRIES[tenantId];
  const material = getTenantSigningMaterial(tenantId, entry.kidPrefix);
  const platform = new InventoryPlatform(profile);
  // Project the seed's own formats too, so canonical creatives in them
  // (inline on create_media_buy) map to the formats this tenant serves.
  const projection = creativeProjectionAdapters(platform.formatDeclarations());
  return {
    tenantId,
    config: {
      agentUrl: `${host}/${tenantId}`,
      signingKey: material.signingKey,
      label: entry.label,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      platform: platform as any,
      serverOptions: {
        ...(entry.serverName === undefined ? {} : { name: entry.serverName }),
        legacyCreativeFormatConverter: projection.legacyFormatConverter,
        canonicalFormatLegacyResolver: projection.canonicalFormatLegacyResolver,
        legacyHandlers: {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          mediaBuy: platform.creativeHandlers(options.storyboardCompat) as any,
        },
        customTools: {
          list_accounts: listAccountsTool(options.storyboardCompat),
        },
        complyTest: {
          // The sales schema keeps the router-stamped caller field, so
          // seed_account provisions for the bearer's principal, not anonymous.
          inputSchema: SALES_COMPLY_INPUT_SCHEMA,
          seedCache: createPrincipalScopedSeedCache(),
          // Seeds a storyboard's fixtures. Accounts go to the shared account
          // store; products and pricing options to the caller's market here,
          // which reset_state discards.
          seed: {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            account: seedAccountAdapter(options.storyboardCompat) as any,
            product: async (params, ctx) => {
              await platform.seedProduct(callerOf(ctx), params.product_id, params.fixture ?? {});
            },
            pricing_option: async (params, ctx) => {
              await platform.seedPricingOption(callerOf(ctx), params.product_id, params.pricing_option_id, params.fixture ?? {});
            },
          },
          // Simulated delivery and spend land in the caller's market as
          // engine delivery, which reset_state discards with the market.
          simulate: {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            delivery: (params, ctx) => platform.simulateDelivery(callerOf(ctx), params) as any,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            budget_spend: (params, ctx) => platform.simulateBudgetSpend(callerOf(ctx), params) as any,
          },
          resetState: async ctx => {
            await resetInventoryCaller(callerOf(ctx));
          },
        },
      },
    },
  };
}
