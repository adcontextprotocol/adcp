/**
 * #9025 part B: the training agent's inventory tenants over MCP. Products
 * carry engine forecasts, buys book into the caller's simulated market, and
 * every response matches the canonical AdCP schema for its task.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import http from 'node:http';
import { getCanonicalToolValidator } from '@adcp/sdk/schemas';

process.env.PUBLIC_TEST_AGENT_TOKEN = 'inventory-tenants-test-public-token';

import { flushDirtySessions, runWithSessionContext, stopSessionCleanup } from '../../src/training-agent/state.js';
import { setSandboxWallClockForTesting } from '../../src/training-agent/account-sandbox.js';
import { resetReportingSubscriptionProbe } from '../../src/training-agent/subscription-probe.js';
import { getAgentUrl } from '../../src/training-agent/config.js';
import { seasonFingerprint } from '../../src/training-agent/inventory-sim/season-file.js';
import { INVENTORY_TENANT_PROFILES } from '../../src/training-agent/tenants/inventory.js';
import { ADSERVER_SEASON, ENGINE_VERSION, InventorySimulation, toAdcpForecast } from '../../src/training-agent/inventory-sim/engine/index.js';
import { placeSystem, placeType } from '../../src/training-agent/inventory-sim/targeting.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Where an unpinned sandbox clock starts, so the seeds' scripted 2027
 * events stay ahead of it whenever the suite runs. */
const WALL_CLOCK = '2026-11-20T09:00:00Z';
const TOKEN = 'demo-inventory-tenants-v1';
const ACCOUNT = { brand: { domain: 'inventory-buyer.example' }, operator: 'inventory-buyer.example', sandbox: true };
const BRAND = { domain: 'inventory-buyer.example' };
/** The delivery types of every line a fault can hit. */
const BOTH_TYPES = ['non_guaranteed', 'guaranteed'];

type Structured = Record<string, any>;

function expectCanonical(tool: string, value: Structured, adcpVersion = '3.2'): void {
  const validate = getCanonicalToolValidator(tool, 'sync', { adcpVersion }) as
    | (((payload: unknown) => boolean) & { errors?: unknown })
    | undefined;
  expect(validate, `no canonical validator for ${tool}`).toBeDefined();
  if (value.adcp_error || value.__envelope) throw new Error(`${tool} failed: ${JSON.stringify(value).slice(0, 1500)}`);
  const ok = validate!(value);
  expect(ok, `${tool}: ${JSON.stringify(validate!.errors)?.slice(0, 1500)}`).toBe(true);
}

/** Validates against every AdCP version the tenants must satisfy. */
function expectCanonicalAll(tool: string, value: Structured): void {
  for (const version of ['3.2', '3.3.0-rc.3']) expectCanonical(tool, value, version);
}

describe('inventory tenants', () => {
  let server: http.Server;
  let baseUrl: string;
  let rpcId = 0;

  const call = async (tenant: string, name: string, args: Record<string, unknown>, token = TOKEN): Promise<Structured> => {
    rpcId += 1;
    const response = await fetch(`${baseUrl}/${tenant}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name, arguments: args } }),
    });
    const envelope = await response.json() as Record<string, any>;
    return (envelope.result?.structuredContent ?? { __envelope: envelope }) as Structured;
  };

  /** A storefront's first call: provision the buyer's account, so get_products
   * can price for it. */
  const provision = async (token: string) => {
    const synced = await call('inventory-adserver', 'sync_accounts', {
      idempotency_key: `inventory-tenants-provision-${token}`,
      accounts: [{ ...ACCOUNT, billing: 'operator' }],
    }, token);
    if (synced.adcp_error || synced.__envelope) throw new Error(`sync_accounts failed: ${JSON.stringify(synced).slice(0, 500)}`);
  };

  beforeAll(async () => {
    const { createTrainingAgentRouter } = await import('../../src/training-agent/index.js');
    const app = express();
    app.use(express.json({ limit: '5mb' }));
    app.use('/api/training-agent', createTrainingAgentRouter({ disableRateLimit: true }));
    server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    baseUrl = `http://127.0.0.1:${address.port}/api/training-agent`;
    const offset = Date.parse(WALL_CLOCK) - Date.now();
    setSandboxWallClockForTesting(() => Date.now() + offset);
  }, 90_000);

  afterAll(async () => {
    setSandboxWallClockForTesting();
    stopSessionCleanup();
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  describe('/inventory-adserver', () => {
    const tenant = 'inventory-adserver';
    beforeAll(() => provision(TOKEN));
    const start = new Date(Date.parse(WALL_CLOCK.slice(0, 10)) + 2 * DAY_MS);
    const end = new Date(start.getTime() + 30 * DAY_MS);
    const day = (date: Date) => date.toISOString().slice(0, 10);

    it('declares a media-buy seller with guaranteed and non-guaranteed specialisms', async () => {
      const capabilities = await call(tenant, 'get_adcp_capabilities', {});
      expect(capabilities.supported_protocols).toContain('media_buy');
      expect(capabilities.specialisms).toEqual(expect.arrayContaining(['sales-guaranteed', 'sales-non-guaranteed']));
      // A storefront reads an inventory agent as a wholesale catalogue, with
      // its own credential rather than a per-buyer operator.
      expect(capabilities.media_buy.buying_modes).toEqual(expect.arrayContaining(['brief', 'wholesale']));
      // false is the schema default, so the SDK may omit it.
      expect(capabilities.account.require_operator_auth ?? false).toBe(false);
      // The tenant serves sandbox accounts, so it declares them: buyers that
      // honour account.sandbox refuse a sandbox advertiser's buy otherwise.
      expect(capabilities.account.sandbox).toBe(true);
    });

    it('returns products with forecasts for the requested flight', async () => {
      const result = await call(tenant, 'get_products', {
        buying_mode: 'wholesale',
        account: ACCOUNT,
        brand: BRAND,
        filters: { start_date: day(start), end_date: day(new Date(end.getTime() - DAY_MS)) },
      });
      expectCanonical("get_products", result);
      const ids = result.products.map((product: Structured) => product.product_id);
      expect(ids).toEqual(expect.arrayContaining(['homepage_takeover_daily', 'ros_display_guaranteed', 'ros_display_auction']));
      const guaranteed = result.products.find((product: Structured) => product.product_id === 'ros_display_guaranteed');
      expect(guaranteed.delivery_type).toBe('guaranteed');
      expect(guaranteed.forecast.method).toBe('guaranteed');
      expect(guaranteed.forecast.points[0].metrics.impressions.mid).toBeGreaterThan(1_000_000);
      expect(guaranteed.pricing_options[0].fixed_price).toBe(9);
      const auction = result.products.find((product: Structured) => product.product_id === 'ros_display_auction');
      expect(auction.pricing_options[0].floor_price).toBe(2);
    });

    it('books a guaranteed and a non-guaranteed buy, reduces the forecast, and pauses one', async () => {
      const before = await call(tenant, 'get_products', {
        buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters: { start_date: day(start), end_date: day(new Date(end.getTime() - DAY_MS)), delivery_type: 'guaranteed' },
      });
      const available = (products: Structured[]) =>
        products.find(product => product.product_id === 'sports_hero_guaranteed').forecast.points[0].metrics.impressions.mid as number;

      const guaranteed = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-tenants-guaranteed-0001',
        account: ACCOUNT,
        brand: BRAND,
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        packages: [{ product_id: 'sports_hero_guaranteed', pricing_option_id: 'sports_hero_guaranteed_cpm', budget: 2000, impressions: 100_000 }],
      });
      expectCanonical('create_media_buy', guaranteed);
      // No package has a creative yet, so none can begin delivery.
      expect(guaranteed.media_buy_status).toBe('pending_creatives');
      expect(guaranteed.packages[0].impressions).toBe(100_000);

      const after = await call(tenant, 'get_products', {
        buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters: { start_date: day(start), end_date: day(new Date(end.getTime() - DAY_MS)), delivery_type: 'guaranteed' },
      });
      expect(available(before.products) - available(after.products)).toBeGreaterThan(95_000);

      const auction = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-tenants-auction-00001',
        account: ACCOUNT,
        brand: BRAND,
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        packages: [{
          product_id: 'ros_display_auction', pricing_option_id: 'ros_display_auction_cpm', budget: 5000, bid_price: 3,
          targeting_overlay: { geo_countries: ['CA'] },
        }],
      });
      expectCanonical('create_media_buy', auction);

      const listed = await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [guaranteed.media_buy_id, auction.media_buy_id] });
      expectCanonical('get_media_buys', listed);
      expect(listed.media_buys).toHaveLength(2);

      const paused = await call(tenant, 'update_media_buy', {
        idempotency_key: 'inventory-tenants-pause-0000001',
        account: ACCOUNT,
        media_buy_id: auction.media_buy_id,
        paused: true,
      });
      expectCanonical('update_media_buy', paused);
      expect(paused.media_buy_status).toBe('paused');
      expect(paused.revision).toBe(2);

      const delivery = await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [guaranteed.media_buy_id] });
      expectCanonical('get_media_buy_delivery', delivery);
      expect(delivery.media_buy_deliveries[0].totals.impressions).toBe(0);
    });

    it('echoes each package context unchanged on create, read-back and update', async () => {
      const context = { buyer_ref: 'sf_pkg_0001', nested: { trace: ['a', 1, null], flag: false } };
      const created = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-tenants-pkg-context-01',
        account: ACCOUNT,
        brand: BRAND,
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        packages: [{ product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 1000, impressions: 40_000, context }],
      });
      expectCanonical('create_media_buy', created);
      expect(created.packages[0].context).toEqual(context);

      const listed = await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [created.media_buy_id] });
      expectCanonical('get_media_buys', listed);
      expect(listed.media_buys[0].packages[0].context).toEqual(context);

      const replaced = { buyer_ref: 'sf_pkg_0001_v2' };
      const updated = await call(tenant, 'update_media_buy', {
        idempotency_key: 'inventory-tenants-pkg-context-02',
        account: ACCOUNT,
        media_buy_id: created.media_buy_id,
        packages: [{ package_id: created.packages[0].package_id, context: replaced }],
      });
      expectCanonical('update_media_buy', updated);
      expect(updated.affected_packages[0].context).toEqual(replaced);
      const reread = await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [created.media_buy_id] });
      expect(reread.media_buys[0].packages[0].context).toEqual(replaced);
    });

    it('echoes the media buy context unchanged on create and every read-back', async () => {
      const context = { storefront_media_buy_id: 'sf_mb_0001', nested: { trace: ['a', 1, null], flag: false } };
      const created = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-tenants-buy-context-01',
        account: ACCOUNT,
        brand: BRAND,
        context,
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        packages: [{ product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 1000, impressions: 40_000 }],
      });
      expectCanonical('create_media_buy', created);
      expect(created.context).toEqual(context);

      const listed = await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [created.media_buy_id] });
      expectCanonical('get_media_buys', listed);
      expect(listed.media_buys[0].context).toEqual(context);

      // An update's context is its own operation's, echoed on its response;
      // it never replaces the buy's.
      const operation = { request_ref: 'update-0001' };
      const updated = await call(tenant, 'update_media_buy', {
        idempotency_key: 'inventory-tenants-buy-context-02',
        account: ACCOUNT,
        media_buy_id: created.media_buy_id,
        context: operation,
        paused: true,
      });
      expectCanonical('update_media_buy', updated);
      expect(updated.context).toEqual(operation);
      const reread = await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [created.media_buy_id] });
      expect(reread.media_buys[0].context).toEqual(context);

      const plain = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-tenants-buy-context-03',
        account: ACCOUNT,
        brand: BRAND,
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        packages: [{ product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 1000, impressions: 40_000 }],
      });
      const plainRead = await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [plain.media_buy_id] });
      expect(plainRead.media_buys[0]).not.toHaveProperty('context');
    });

    it('answers an account-less wholesale read with the public card', async () => {
      const filters = { start_date: day(start), end_date: day(new Date(end.getTime() - DAY_MS)), delivery_type: 'guaranteed' };
      const hero = (result: Structured) => result.products.find((product: Structured) => product.product_id === 'sports_hero_guaranteed')
        .forecast.points[0].metrics.impressions.mid as number;
      const open = await call(tenant, 'get_products', { buying_mode: 'wholesale', filters });
      expectCanonical('get_products', open);
      expect(open.cache_scope).toBe('public');
      const scoped = await call(tenant, 'get_products', { buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters });
      expect(scoped.cache_scope).toBe('account');
      // The earlier test booked 100,000 hero impressions in this caller's
      // market; only the account-scoped forecast nets them out.
      expect(hero(open) - hero(scoped)).toBeGreaterThan(95_000);
    });

    it('answers ACCOUNT_NOT_FOUND for an account it never provisioned, and prices it once synced', async () => {
      // The public token is one caller; its own flow (sync, then discover)
      // is the one a storefront runs.
      const token = process.env.PUBLIC_TEST_AGENT_TOKEN!;
      const account = { brand: { domain: 'never-synced-inventory.example' }, operator: 'unprovisioned-agency.example', sandbox: true };
      const filters = { start_date: day(start), end_date: day(new Date(end.getTime() - DAY_MS)) };
      const rejected = await call(tenant, 'get_products', { buying_mode: 'wholesale', account, filters }, token);
      expect(rejected.adcp_error?.code).toBe('ACCOUNT_NOT_FOUND');
      expect(rejected).not.toHaveProperty('products');

      // The read did not provision it.
      const again = await call(tenant, 'get_products', { buying_mode: 'wholesale', account, filters }, token);
      expect(again.adcp_error?.code).toBe('ACCOUNT_NOT_FOUND');

      const synced = await call(tenant, 'sync_accounts', {
        idempotency_key: 'inventory-tenants-unprovisioned-sync-01', accounts: [{ ...account, billing: 'operator' }],
      }, token);
      expect(synced.adcp_error).toBeUndefined();
      const priced = await call(tenant, 'get_products', { buying_mode: 'wholesale', account, filters }, token);
      expectCanonical('get_products', priced);
      expect(priced.cache_scope).toBe('account');

      // Without an account, discovery still answers with the public card.
      const open = await call(tenant, 'get_products', { buying_mode: 'wholesale', filters }, token);
      expectCanonical('get_products', open);
      expect(open.cache_scope).toBe('public');
    });

    it('filters by format_option_refs and pages with max_results and a cursor', async () => {
      const filters = { format_option_refs: [{ scope: 'product', format_option_id: 'display_300x250_image' }] };
      const all = await call(tenant, 'get_products', { buying_mode: 'wholesale', filters });
      expectCanonical('get_products', all);
      const serving = all.products.map((product: Structured) => product.product_id);
      expect(serving).toEqual(['ros_display_guaranteed', 'sports_fans_display_guaranteed', 'ros_display_auction']);
      // Without pagination the response is unchanged: every match, no pagination block.
      expect(all).not.toHaveProperty('pagination');

      const first = await call(tenant, 'get_products', { buying_mode: 'wholesale', filters, pagination: { max_results: 2 } });
      expectCanonical('get_products', first);
      expect(first.products.map((product: Structured) => product.product_id)).toEqual(serving.slice(0, 2));
      expect(first.pagination).toMatchObject({ has_more: true, total_count: 3 });
      const second = await call(tenant, 'get_products', {
        buying_mode: 'wholesale', filters, pagination: { max_results: 2, cursor: first.pagination.cursor },
      });
      expect(second.products.map((product: Structured) => product.product_id)).toEqual(serving.slice(2));
      expect(second.pagination).toEqual({ has_more: false, total_count: 3 });

      const malformed = await call(tenant, 'get_products', { buying_mode: 'wholesale', filters, pagination: { cursor: 'not-a-cursor' } });
      expect(malformed.adcp_error?.code ?? malformed.errors?.[0]?.code).toBe('INVALID_REQUEST');
    });

    it('answers NOT_CANCELLABLE to a second cancel, and INVALID_STATE to any other change after one', async () => {
      const create = (key: string) => call(tenant, 'create_media_buy', {
        idempotency_key: key, account: ACCOUNT, brand: BRAND, start_time: start.toISOString(), end_time: end.toISOString(),
        packages: [
          { product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 100 },
          { product_id: 'ros_display_auction', pricing_option_id: 'ros_display_auction_cpm', budget: 100 },
        ],
      });
      const update = (key: string, patch: Record<string, unknown>) => call(tenant, 'update_media_buy', {
        idempotency_key: key, account: ACCOUNT, ...patch,
      });

      const buy = await create('inventory-tenants-recancel-buy-01');
      expect((await update('inventory-tenants-recancel-first-01', { media_buy_id: buy.media_buy_id, canceled: true })).media_buy_status).toBe('canceled');
      const again = await update('inventory-tenants-recancel-again-01', { media_buy_id: buy.media_buy_id, canceled: true });
      expect(again.adcp_error ?? again.errors?.[0]).toMatchObject({ code: 'NOT_CANCELLABLE' });
      const paused = await update('inventory-tenants-recancel-pause-01', { media_buy_id: buy.media_buy_id, paused: true });
      expect((paused.adcp_error ?? paused.errors?.[0])?.code).toBe('INVALID_STATE');

      const other = await create('inventory-tenants-recancel-buy-02');
      const pkg = other.packages[0].package_id;
      await update('inventory-tenants-recancel-pkg-first', { media_buy_id: other.media_buy_id, packages: [{ package_id: pkg, canceled: true }] });
      const pkgAgain = await update('inventory-tenants-recancel-pkg-again', { media_buy_id: other.media_buy_id, packages: [{ package_id: pkg, canceled: true }] });
      expect(pkgAgain.adcp_error ?? pkgAgain.errors?.[0]).toMatchObject({ code: 'NOT_CANCELLABLE', field: 'packages[0].canceled' });
      const pkgBudget = await update('inventory-tenants-recancel-pkg-budget', { media_buy_id: other.media_buy_id, packages: [{ package_id: pkg, budget: 200 }] });
      expect((pkgBudget.adcp_error ?? pkgBudget.errors?.[0])?.code).toBe('INVALID_STATE');
    });

    it('filters by required_metrics, keeping only products that report every one', async () => {
      const ids = async (required: string[]) => (await call(tenant, 'get_products', {
        buying_mode: 'wholesale', filters: { required_metrics: required },
      })).products.map((product: Structured) => product.product_id);
      expect(await ids(['completed_views'])).toEqual(['preroll_guaranteed', 'preroll_auction']);
      // The season declares the viewable_impressions leaf, not the viewability
      // container, so it cannot satisfy the sibling viewable_rate leaf.
      expect(await ids(['viewable_rate'])).toEqual([]);
      expect((await ids([])).length).toBeGreaterThan(2);
    });

    it('refuses an unknown product and a wrong pricing option', async () => {
      const unknown = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-tenants-unknown-00001',
        account: ACCOUNT, brand: BRAND, start_time: start.toISOString(), end_time: end.toISOString(),
        packages: [{ product_id: 'nope', pricing_option_id: 'nope_cpm', budget: 100 }],
      });
      expect(unknown.errors?.[0]?.code).toBe('PRODUCT_NOT_FOUND');
      const wrongPrice = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-tenants-wrongprice-01',
        account: ACCOUNT, brand: BRAND, start_time: start.toISOString(), end_time: end.toISOString(),
        packages: [{ product_id: 'ros_display_guaranteed', pricing_option_id: 'other', budget: 100 }],
      });
      expect(wrongPrice.errors?.[0]?.code).toBe('INVALID_PRICING_OPTION');
    });

    it('reports a negative budget as invalid before looking the product up', async () => {
      const negative = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-tenants-negative-00001',
        account: ACCOUNT, brand: BRAND, start_time: start.toISOString(), end_time: end.toISOString(),
        packages: [{ product_id: 'nope', pricing_option_id: 'nope_cpm', budget: -500 }],
      });
      expect(negative.errors?.[0]).toMatchObject({ code: 'INVALID_REQUEST', field: 'packages[0].budget' });
    });
  });

  describe('sandbox_clock on the inventory tenants', () => {
    const tenant = 'inventory-adserver';
    const CLOCK_TOKEN = 'demo-inventory-clock-v1';
    beforeAll(() => provision(CLOCK_TOKEN));
    const controller = (params: Record<string, unknown>, scenario = 'sandbox_clock') =>
      call(tenant, 'comply_test_controller', { scenario, account: ACCOUNT, params }, CLOCK_TOKEN);
    const flight = { start_time: '2027-01-01T00:00:00Z', end_time: '2027-01-31T00:00:00Z' };

    it('is listed and discoverable', async () => {
      const listed = await call(tenant, 'comply_test_controller', { scenario: 'list_scenarios', account: ACCOUNT }, CLOCK_TOKEN);
      expect(listed.scenarios).toEqual(expect.arrayContaining(['sandbox_clock', 'reset_state']));
      const capabilities = await call(tenant, 'get_adcp_capabilities', {}, CLOCK_TOKEN);
      expect(capabilities.compliance_testing.scenarios).toEqual(expect.arrayContaining(['sandbox_clock', 'reset_state']));
    });

    it('delivers a month of buys over simulated time', async () => {
      const initial = await controller({ operation: 'get' });
      expect(initial.success).toBe(true);
      expect(initial.simulated.simulated_now.slice(0, 10)).toBe(WALL_CLOCK.slice(0, 10));
      expect(initial.simulated.pinned).toBe(false);
      expect(initial.simulated.seed_id).toBe(INVENTORY_TENANT_PROFILES[tenant].seed.seed_id);
      expect(initial.simulated.season_fingerprint).toBe(seasonFingerprint(INVENTORY_TENANT_PROFILES[tenant].seed));
      expect(initial.simulated.engine_version).toBe(ENGINE_VERSION);

      const pinned = await controller({ operation: 'advance_time', to: '2026-12-31T12:00:00Z' });
      expect(pinned.simulated.simulated_now).toBe('2026-12-31T12:00:00.000Z');

      const guaranteed = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-clock-guaranteed-00001', account: ACCOUNT, brand: BRAND, ...flight,
        packages: [{ product_id: 'sports_hero_guaranteed', pricing_option_id: 'sports_hero_guaranteed_cpm', budget: 3000, impressions: 180_000 }],
      }, CLOCK_TOKEN);
      expectCanonical('create_media_buy', guaranteed);
      const forecast = await call(tenant, 'get_products', {
        buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND,
        filters: { start_date: '2027-01-01', end_date: '2027-01-30', delivery_type: 'non_guaranteed' },
      }, CLOCK_TOKEN);
      const forecastMid = forecast.products.find((product: Structured) => product.product_id === 'preroll_auction')
        .forecast.points[0].metrics.impressions.mid as number;
      // A budget no day can spend: the bid takes every pre-roll impression
      // that arrives, so its delivery is the actual traffic.
      const auction = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-clock-auction-0000001', account: ACCOUNT, brand: BRAND, ...flight,
        packages: [{ product_id: 'preroll_auction', pricing_option_id: 'preroll_auction_cpm', budget: 1_000_000, bid_price: 10 }],
      }, CLOCK_TOKEN);
      expectCanonical('create_media_buy', auction);

      const advanced = await controller({ operation: 'advance_time', by: 'P31D' });
      expect(advanced.success).toBe(true);
      expect(advanced.simulated.simulated_now).toBe('2027-01-31T12:00:00.000Z');
      expect(advanced.simulated.days_crossed).toBe(31);
      expect(advanced.simulated).toMatchObject({ seed_id: initial.simulated.seed_id, season_fingerprint: initial.simulated.season_fingerprint, engine_version: ENGINE_VERSION });

      const delivery = await call(tenant, 'get_media_buy_delivery', {
        account: ACCOUNT, media_buy_ids: [guaranteed.media_buy_id, auction.media_buy_id],
      }, CLOCK_TOKEN);
      expectCanonical('get_media_buy_delivery', delivery);
      const [g, a] = delivery.media_buy_deliveries;
      expect(g.status).toBe('completed');

      // The hero unit loses three quarters of its traffic 2027-01-08..12 and
      // the guarantee falls behind, then catches up on the days after.
      const daily = new Map<string, number>(g.daily_breakdown.map((row: Structured) => [row.date, row.impressions]));
      expect(daily.get('2027-01-09')!).toBeLessThan(daily.get('2027-01-06')! / 2);
      const average = (from: number, to: number) => {
        let total = 0;
        for (let d = from; d <= to; d++) total += daily.get(`2027-01-${String(d).padStart(2, '0')}`)!;
        return total / (to - from + 1);
      };
      expect(average(13, 30)).toBeGreaterThan(average(1, 7) * 1.1);
      expect(g.totals.impressions).toBeGreaterThan(180_000 * 0.97);
      expect(g.totals.impressions).toBeLessThanOrEqual(180_000);

      // Actual traffic differs from the forecast, within the model's error. The
      // forecast is read on 2026-12-31 (day 60 of the season) for 30 January
      // days, so lead times run 1 to 30 days. ln(actual / forecast) over the
      // flight is:
      //  - the publisher bias, -0.02 on both publishers;
      //  - the election spike, a scripted truth-only event: 1.8x on Pinnacle
      //    News for 3 of 30 days, and Pinnacle carries about 0.64 of the
      //    pre-roll forecast (Summit Sports has traffic_multiplier 0.6), so
      //    ln(1 + 0.8 * 0.064) = +0.049;
      //  - the second-order mean of a log of a sum, 1/2 (sum w v - V) = +0.006,
      //    with weights w = F / W and v the unknown variance of a cell-day;
      //  - the error nobody can see yet, zero-mean with variance V = 0.00123
      //    (sd 0.035): per publisher, the same-day AR(1) shock beyond what the
      //    closed days reveal, with variance a^2 (1 - phi^(2(h+1))), plus the
      //    revision shocks, a^2 min(h, 60) / 14, at a = 0.06 and phi = 0.85,
      //    averaged over 30 days and over two independent publishers; the cell
      //    shock (cell_kappa 3.08) and the daily wobble add about 0.00003 to V.
      // The centre is -0.02 + 0.049 + 0.006 = +0.035 and the bound is three sd
      // either side. The ln 2 log clip is far outside it, so it does not bind.
      const logError = Math.log(a.totals.impressions / forecastMid);
      expect(a.totals.impressions).not.toBe(forecastMid);
      expect(logError).toBeGreaterThan(0.035 - 3 * 0.035);
      expect(logError).toBeLessThan(0.035 + 3 * 0.035);
      expect(a.totals.spend).toBeCloseTo((a.totals.impressions * 10) / 1000, 0);
    });

    it('only moves forward, and reset_state unpins it', async () => {
      const backwards = await controller({ operation: 'advance_time', to: '2027-01-01T00:00:00Z' });
      expect(backwards.success).toBe(false);
      expect(backwards.error).toBe('INVALID_TRANSITION');
      const badDuration = await controller({ operation: 'advance_time', by: 'P1M' });
      expect(badDuration.error).toBe('INVALID_PARAMS');

      const reset = await call(tenant, 'comply_test_controller', { scenario: 'reset_state', account: ACCOUNT }, CLOCK_TOKEN);
      expect(reset.success, JSON.stringify(reset).slice(0, 500)).toBe(true);
      const after = await controller({ operation: 'get' });
      expect(after.simulated.pinned).toBe(false);
      const buys = await call(tenant, 'get_media_buys', { account: ACCOUNT }, CLOCK_TOKEN);
      expect(buys.media_buys).toHaveLength(0);
    });

    it('starts a market fresh when another tenant unpins the shared clock', async () => {
      await controller({ operation: 'advance_time', to: '2026-12-31T12:00:00Z' });
      await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-clock-fresh-market-001', account: ACCOUNT, brand: BRAND, ...flight,
        packages: [{ product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 1000, impressions: 50_000 }],
      }, CLOCK_TOKEN);
      await controller({ operation: 'advance_time', by: 'P5D' });
      expect((await call(tenant, 'get_media_buys', { account: ACCOUNT }, CLOCK_TOKEN)).media_buys).toHaveLength(1);

      // The reset /sales reset_state runs unpins the same clock; this market
      // had run days the wall clock has not reached, so it belongs to a
      // discarded timeline.
      await runWithSessionContext(async () => {
        await resetReportingSubscriptionProbe({ mode: 'open', principal: `static:demo:${CLOCK_TOKEN}` });
        await flushDirtySessions();
      });
      expect((await controller({ operation: 'get' })).simulated.pinned).toBe(false);
      expect((await call(tenant, 'get_media_buys', { account: ACCOUNT }, CLOCK_TOKEN)).media_buys).toHaveLength(0);
    });
  });

  describe('sandbox_clock start on the inventory tenants', () => {
    const tenant = 'inventory-adserver';
    // The 3.3 line serves the account authorization stamps and the
    // reporting-subscription probe (the retired hosted preview served them at
    // 3.3-rc.3, which this tenant's registry does not negotiate).
    const V33 = '3.3';
    let tokenCounter = 0;
    const freshToken = () => `demo-inventory-clock-start-t${++tokenCounter}-v1`;
    const control = (token: string, params: Record<string, unknown>, scenario = 'sandbox_clock', on = tenant) =>
      call(on, 'comply_test_controller', { scenario, account: ACCOUNT, params }, token);
    const startAt = (token: string, to: string, on = tenant) => control(token, { operation: 'start', to }, 'sandbox_clock', on);
    const listAccounts = (token: string) => call(tenant, 'list_accounts', { adcp_version: V33 }, token);

    it('starts an unused sandbox at a past instant', async () => {
      const token = freshToken();
      const started = await startAt(token, '2026-11-05T00:00:00Z');
      expect(started).toMatchObject({
        success: true,
        simulated: { simulated_now: '2026-11-05T00:00:00.000Z', pinned: true },
        message: 'Sandbox clock started at 2026-11-05T00:00:00.000Z',
      });
      expect(Math.abs(Date.parse(started.simulated.previous_simulated_now) - Date.parse(WALL_CLOCK))).toBeLessThan(10 * 60_000);
      const read = await control(token, { operation: 'get' });
      expect(read.simulated).toMatchObject({ simulated_now: '2026-11-05T00:00:00.000Z', pinned: true });
    });

    it('starts an unused sandbox at a future instant', async () => {
      const token = freshToken();
      const started = await startAt(token, '2026-12-06T00:00:00Z');
      expect(started.success, JSON.stringify(started)).toBe(true);
      expect(started.simulated).toMatchObject({ simulated_now: '2026-12-06T00:00:00.000Z', pinned: true });
      expect((await control(token, { operation: 'get' })).simulated.simulated_now).toBe('2026-12-06T00:00:00.000Z');
    });

    it('reports the season and engine on a start reply', async () => {
      const token = freshToken();
      const started = await startAt(token, '2026-11-05T00:00:00Z');
      expect(started.success, JSON.stringify(started)).toBe(true);
      const read = await control(token, { operation: 'get' });
      expect(started.simulated.seed_id).toBe(read.simulated.seed_id);
      expect(started.simulated.season_fingerprint).toBe(read.simulated.season_fingerprint);
      expect(started.simulated.engine_version).toBe(read.simulated.engine_version);
      expect(started.simulated.engine_version).toBe(ENGINE_VERSION);
      expect(started.simulated.seed_id).toBe(INVENTORY_TENANT_PROFILES[tenant].seed.seed_id);
    });

    it('refuses a second start', async () => {
      const token = freshToken();
      await startAt(token, '2026-11-05T00:00:00Z');
      const second = await startAt(token, '2026-11-06T00:00:00Z');
      expect(second.success).toBe(false);
      expect(second.error).toBe('INVALID_TRANSITION');
      expect(second.simulated).toBeUndefined();
      expect(second.error_detail).toContain('2026-11-05T00:00:00.000Z');
      expect(second.error_detail).toContain('reset_state on an inventory tenant');
    });

    it('refuses start after advance_time', async () => {
      const token = freshToken();
      await control(token, { operation: 'advance_time', to: '2026-11-21T09:00:00Z' });
      const refused = await startAt(token, '2026-11-05T00:00:00Z');
      expect(refused.error).toBe('INVALID_TRANSITION');
      expect(refused.error_detail).toContain('the clock is already pinned at 2026-11-21T09:00:00.000Z');
    });

    it('refuses start as already pinned when the clock is pinned beyond ten years from the wall clock', async () => {
      const token = freshToken();
      for (let i = 0; i < 2; i++) {
        expect((await control(token, { operation: 'advance_time', by: 'P3000D' })).success).toBe(true);
      }
      const refused = await startAt(token, '2026-11-05T00:00:00Z');
      expect(refused.error).toBe('INVALID_TRANSITION');
      expect(refused.error_detail).toContain('the clock is already pinned at');
    });

    it('starts after an untouched 3.3 sync_accounts and re-stamps the grant', async () => {
      const token = freshToken();
      const synced = await call(tenant, 'sync_accounts', {
        adcp_version: V33, idempotency_key: `inventory-clock-start-sync-${token}`, accounts: [{ ...ACCOUNT, billing: 'operator' }],
      }, token);
      expect(synced.adcp_error, JSON.stringify(synced).slice(0, 400)).toBeUndefined();
      const before = (await listAccounts(token)).accounts[0].authorization.authorized_at;
      expect(Math.abs(Date.parse(before) - Date.parse(WALL_CLOCK))).toBeLessThan(10 * 60_000);

      const started = await startAt(token, '2026-11-05T00:00:00Z');
      expect(started.success, JSON.stringify(started)).toBe(true);
      expect((await listAccounts(token)).accounts[0].authorization.authorized_at).toBe('2026-11-05T00:00:00.000Z');
    });

    it('refuses start after a grant is revoked', async () => {
      const token = freshToken();
      const synced = await call(tenant, 'sync_accounts', {
        adcp_version: V33, idempotency_key: `inventory-clock-start-revoke-${token}`, accounts: [{ ...ACCOUNT, billing: 'operator' }],
      }, token);
      expect(synced.adcp_error, JSON.stringify(synced).slice(0, 400)).toBeUndefined();
      const account = (await listAccounts(token)).accounts[0];
      const revoked = await call('sales', 'comply_test_controller', {
        adcp_version: V33, scenario: 'reporting_subscription_probe', account: ACCOUNT, params: { operation: 'revoke_grant', account_id: account.account_id },
      }, token);
      expect(revoked.success, JSON.stringify(revoked).slice(0, 400)).toBe(true);
      // The probe pinned nothing: a revocation records itself at the wall clock.
      expect((await control(token, { operation: 'get' })).simulated.pinned).toBe(false);
      const refused = await startAt(token, '2026-11-05T00:00:00Z');
      expect(refused.error).toBe('INVALID_TRANSITION');
      expect(refused.error_detail).toContain(`your grant on ${account.account_id} has changed since 2026-11-20T09:`);
    });

    it("refuses start while a tenant holds the caller's buys", async () => {
      const token = freshToken();
      await provision(token);
      const booked = await call('inventory-content', 'create_media_buy', {
        idempotency_key: `inventory-clock-start-buy-${token}`, account: ACCOUNT, brand: BRAND,
        start_time: '2027-01-01T00:00:00Z', end_time: '2027-02-01T00:00:00Z',
        packages: [{ product_id: 'morning_brief_midroll', pricing_option_id: 'morning_brief_midroll_cpm', budget: 5000 }],
      }, token);
      expect(booked.adcp_error, JSON.stringify(booked).slice(0, 400)).toBeUndefined();
      const refused = await startAt(token, '2026-11-05T00:00:00Z', 'inventory-adserver');
      expect(refused.error).toBe('INVALID_TRANSITION');
      expect(refused.error_detail).toContain('inventory-content holds your media buys, creatives or seeded products');
    });

    it('refuses start after an account timezone change', async () => {
      const token = freshToken();
      const synced = await call(tenant, 'sync_accounts', {
        adcp_version: V33, idempotency_key: `inventory-clock-start-tz-${token}`, accounts: [{ ...ACCOUNT, billing: 'operator' }],
      }, token);
      expect(synced.adcp_error, JSON.stringify(synced).slice(0, 400)).toBeUndefined();
      const account = (await listAccounts(token)).accounts[0];
      const changed = await call('sales', 'comply_test_controller', {
        adcp_version: V33, scenario: 'reporting_subscription_probe', account: ACCOUNT,
        params: { operation: 'set_account_timezone', account_id: account.account_id, timezone: 'America/Los_Angeles' },
      }, token);
      expect(changed.success, JSON.stringify(changed).slice(0, 400)).toBe(true);
      const refused = await startAt(token, '2026-11-05T00:00:00Z');
      expect(refused.error).toBe('INVALID_TRANSITION');
      expect(refused.error_detail).toContain('account timezone changes are recorded');
    });

    it('refuses start while a tenant holds only seeded products', async () => {
      const token = freshToken();
      await provision(token);
      const seeded = await control(token, {
        product_id: 'seeded_rectangle',
        fixture: {
          delivery_type: 'non_guaranteed', channels: ['display'], name: 'Seeded rectangle',
          format_options: [{ format_option_id: 'display_300x250', format_kind: 'image', params: { width: 300, height: 250 } }],
        },
      }, 'seed_product', 'inventory-content');
      expect(seeded.success, JSON.stringify(seeded).slice(0, 400)).toBe(true);
      const refused = await startAt(token, '2026-11-05T00:00:00Z', 'inventory-adserver');
      expect(refused.error).toBe('INVALID_TRANSITION');
      expect(refused.error_detail).toContain('inventory-content holds your media buys, creatives or seeded products');
    });

    it('starts after a plain get_products', async () => {
      const token = freshToken();
      await provision(token);
      const products = await call(tenant, 'get_products', { buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND }, token);
      expect(products.products.length).toBeGreaterThan(0);
      const started = await startAt(token, '2026-11-05T00:00:00Z');
      expect(started.success, JSON.stringify(started)).toBe(true);
    });

    it('refuses start with by, or a missing, malformed or far-off to', async () => {
      const token = freshToken();
      for (const params of [
        { operation: 'start', by: 'P1D' },
        { operation: 'start', to: '2026-11-05T00:00:00Z', by: 'P1D' },
        { operation: 'start' },
        { operation: 'start', to: 'yesterday' },
        { operation: 'start', to: '2026-12-06' },
        { operation: 'start', to: '2026-12-06T00:00:00' },
        { operation: 'start', to: 20261105 },
        { operation: 'start', to: '2040-01-01T00:00:00Z' },
        { operation: 'start', to: '2010-01-01T00:00:00Z' },
        { operation: 'start', to: '2026-02-30T00:00:00Z' },
        { operation: 'start', to: '2026-02-29T00:00:00Z' },
        { operation: 'start', to: '2026-04-31T00:00:00Z' },
        { operation: 'start', to: '2026-01-01T24:00:00Z' },
        { operation: 'start', to: '2026-01-01T00:00:60Z' },
      ]) {
        const refused = await control(token, params);
        expect(refused.success, JSON.stringify(params)).toBe(false);
        expect(refused.error, JSON.stringify(params)).toBe('INVALID_PARAMS');
      }
      expect((await control(token, { operation: 'get' })).simulated.pinned).toBe(false);
    });

    it('accepts a valid leap day and pins an offset start at the right UTC instant', async () => {
      const leap = await startAt(freshToken(), '2028-02-29T00:00:00Z');
      expect(leap.success, JSON.stringify(leap)).toBe(true);
      expect(leap.simulated.simulated_now).toBe('2028-02-29T00:00:00.000Z');
      const offset = await startAt(freshToken(), '2026-11-05T05:30:00+05:30');
      expect(offset.success, JSON.stringify(offset)).toBe(true);
      expect(offset.simulated.simulated_now).toBe('2026-11-05T00:00:00.000Z');
    });

    const bookGuaranteed = (token: string, key: string, start_time: string, end_time: string, impressions = 180_000) =>
      call(tenant, 'create_media_buy', {
        idempotency_key: `inventory-clock-start-${key}-${token}`, account: ACCOUNT, brand: BRAND, start_time, end_time,
        packages: [{ product_id: 'sports_hero_guaranteed', pricing_option_id: 'sports_hero_guaranteed_cpm', budget: impressions / 60, impressions }],
      }, token);

    it('runs a season from a started clock in the past', async () => {
      const token = freshToken();
      expect((await control(token, {}, 'reset_state')).success).toBe(true);
      const started = await startAt(token, '2026-11-05T00:00:00Z');
      expect(started.success, JSON.stringify(started)).toBe(true);
      await provision(token);
      const products = await call(tenant, 'get_products', {
        buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters: { start_date: '2026-11-06', end_date: '2026-11-30' },
      }, token);
      expectCanonical('get_products', products);
      expect(products.products.map((product: Structured) => product.product_id)).toContain('sports_hero_guaranteed');

      const booked = await bookGuaranteed(token, 'season', '2026-11-06T00:00:00Z', '2026-11-30T00:00:00Z');
      expectCanonical('create_media_buy', booked);
      for (let i = 0; i < 3; i++) {
        const advanced = await control(token, { operation: 'advance_time', by: 'P1D' });
        expect(advanced.success, JSON.stringify(advanced)).toBe(true);
      }
      expect((await control(token, { operation: 'get' })).simulated.simulated_now).toBe('2026-11-08T00:00:00.000Z');

      const delivery = await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [booked.media_buy_id] }, token);
      expectCanonical('get_media_buy_delivery', delivery);
      expect(delivery.media_buy_deliveries[0].totals.impressions).toBeGreaterThan(0);

      const second = await startAt(token, '2026-11-05T00:00:00Z');
      expect(second.error).toBe('INVALID_TRANSITION');
      expect(second.error_detail).toContain('the clock is already pinned at 2026-11-08T00:00:00.000Z');

      expect((await control(token, {}, 'reset_state')).success).toBe(true);
      const third = await startAt(token, '2026-11-05T00:00:00Z');
      expect(third.success, JSON.stringify(third)).toBe(true);
      expect(third.simulated.simulated_now).toBe('2026-11-05T00:00:00.000Z');
    });

    it('runs empty days when started before the season', async () => {
      const token = freshToken();
      const started = await startAt(token, '2026-10-25T00:00:00Z');
      expect(started.success, JSON.stringify(started)).toBe(true);
      await provision(token);
      const booked = await bookGuaranteed(token, 'preseason', '2026-10-26T00:00:00Z', '2026-11-10T00:00:00Z', 50_000);
      expectCanonical('create_media_buy', booked);
      const advanced = await control(token, { operation: 'advance_time', to: '2026-11-03T00:00:00Z' });
      expect(advanced.success, JSON.stringify(advanced)).toBe(true);

      const delivery = await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [booked.media_buy_id] }, token);
      expectCanonical('get_media_buy_delivery', delivery);
      const daily = delivery.media_buy_deliveries[0].daily_breakdown as Structured[];
      const delivered = daily.filter(row => row.impressions > 0).map(row => row.date as string);
      expect(delivered.length).toBeGreaterThan(0);
      expect(delivered.filter(date => date < '2026-11-01')).toEqual([]);
      expect(delivered.some(date => date >= '2026-11-01')).toBe(true);
    });
  });

  describe('creatives on /inventory-adserver', () => {
    const tenant = 'inventory-adserver';
    const CREATIVE_TOKEN = 'demo-inventory-creatives-v1';
    beforeAll(() => provision(CREATIVE_TOKEN));
    // The format ids a buyer copies from this tenant's products.
    const formatId = (id: string) => ({ agent_url: getAgentUrl(), id });
    const banner = (id: string, format = 'display_300x250') => ({
      creative_id: id, name: `Banner ${id}`, format_id: formatId(format),
      assets: {
        image: { asset_type: 'image', url: `https://cdn.inventory-buyer.example/${id}.png`, width: 300, height: 250 },
        click_url: { asset_type: 'url', url: 'https://inventory-buyer.example/landing' },
      },
    });
    let key = 0;
    const sync = (args: Record<string, unknown>) =>
      call(tenant, 'sync_creatives', { idempotency_key: `inventory-creatives-sync-${String(++key).padStart(6, '0')}`, account: ACCOUNT, ...args }, CREATIVE_TOKEN);
    let mediaBuyId: string;
    let displayPackage: string;

    beforeAll(async () => {
      const buy = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-creatives-buy-000001', account: ACCOUNT, brand: BRAND,
        start_time: '2027-04-01T00:00:00Z', end_time: '2027-05-01T00:00:00Z',
        packages: [
          { product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 1000, impressions: 50_000 },
          { product_id: 'preroll_guaranteed', pricing_option_id: 'preroll_guaranteed_cpm', budget: 1000, impressions: 20_000 },
        ],
      }, CREATIVE_TOKEN);
      expectCanonical('create_media_buy', buy);
      mediaBuyId = buy.media_buy_id;
      displayPackage = buy.packages[0].package_id;
    });

    it('lists the creative tools and declares a creative library', async () => {
      rpcId += 1;
      const response = await fetch(`${baseUrl}/${tenant}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${CREATIVE_TOKEN}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/list' }),
      });
      const tools = ((await response.json()) as Structured).result.tools.map((tool: Structured) => tool.name);
      expect(tools).toEqual(expect.arrayContaining(['sync_creatives', 'list_creatives', 'list_creative_formats']));
      const capabilities = await call(tenant, 'get_adcp_capabilities', {}, CREATIVE_TOKEN);
      expect(capabilities.creative?.has_creative_library).toBe(true);
    });

    it('lists only the formats its placements serve', async () => {
      const formats = await call(tenant, 'list_creative_formats', {}, CREATIVE_TOKEN);
      expectCanonical('list_creative_formats', formats);
      expect(formats.formats.map((format: Structured) => format.format_id.id).sort())
        .toEqual(['display_300x250', 'display_728x90', 'display_image', 'video_30s', 'video_preroll']);
      const none = await call(tenant, 'list_creative_formats', { format_ids: [formatId('audio_spot')] }, CREATIVE_TOKEN);
      expect(none.formats).toEqual([]);
    });

    it('syncs a creative and assigns it to a booked package', async () => {
      const status = async () => (await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [mediaBuyId] }, CREATIVE_TOKEN)).media_buys[0].status;
      expect(await status()).toBe('pending_creatives');
      const result = await sync({
        creatives: [banner('banner_a')],
        assignment_operations: [{ operation: 'assign', creative_id: 'banner_a', package_id: displayPackage, weight: 60 }],
      });
      expectCanonical('sync_creatives', result);
      expect(result.creatives).toEqual([expect.objectContaining({ creative_id: 'banner_a', action: 'created', status: 'approved', assigned_to: [displayPackage] })]);

      const listed = await call(tenant, 'list_creatives', { account: ACCOUNT }, CREATIVE_TOKEN);
      expectCanonical('list_creatives', listed);
      expect(listed.creatives[0].assignments).toEqual({
        assignment_count: 1,
        assigned_packages: [expect.objectContaining({ package_id: displayPackage, media_buy_id: mediaBuyId, approval_status: 'approved' })],
      });
      const buys = await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [mediaBuyId] }, CREATIVE_TOKEN);
      expectCanonical('get_media_buys', buys);
      expect(buys.media_buys[0].packages[0].creative_approvals).toEqual([{ creative_id: 'banner_a', approval_status: 'approved' }]);
      expect(buys.media_buys[0].packages[1].creative_approvals).toBeUndefined();
      // One package can now begin delivery, so the buy waits only on its start.
      expect(await status()).toBe('pending_start');

      const again = await sync({ creatives: [banner('banner_a')] });
      expect(again.creatives[0].action).toBe('unchanged');
    });

    it('applies assignment operations all or nothing, and checks the package serves the format', async () => {
      const rejected = await sync({
        creatives: [banner('banner_b')],
        assignment_operations: [
          { operation: 'assign', creative_id: 'banner_b', package_id: displayPackage },
          { operation: 'assign', creative_id: 'banner_b', package_id: 'pkg_missing' },
        ],
      });
      expect(rejected.errors[0]).toMatchObject({ code: 'PACKAGE_NOT_FOUND', field: 'assignment_operations[1]' });
      const listed = await call(tenant, 'list_creatives', { account: ACCOUNT, filters: { creative_ids: ['banner_b'] } }, CREATIVE_TOKEN);
      expect(listed.creatives).toEqual([]);

      const video = await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [mediaBuyId] }, CREATIVE_TOKEN);
      const prerollPackage = video.media_buys[0].packages[1].package_id;
      const mismatch = await sync({ assignment_operations: [{ operation: 'assign', creative_id: 'banner_a', package_id: prerollPackage }] });
      expect(mismatch.errors[0]).toMatchObject({ code: 'FORMAT_NOT_SUPPORTED' });

      const merge = await sync({ assignment_operations: [{ operation: 'merge', creative_id: 'banner_a', package_id: displayPackage, merged_creative_id: 'x' }] });
      expect(merge.errors[0].code).toBe('UNSUPPORTED_FEATURE');
    });

    it('replaces and unassigns, reports deprecated assignment errors per package, and honors dry_run', async () => {
      await sync({ creatives: [banner('banner_c', 'display_728x90')] });
      const replaced = await sync({
        assignment_operations: [{ operation: 'replace', creative_id: 'banner_c', replaces_creative_id: 'banner_a', package_id: displayPackage }],
      });
      expectCanonical('sync_creatives', replaced);
      const rows = Object.fromEntries(replaced.creatives.map((row: Structured) => [row.creative_id, row]));
      expect(rows.banner_c.assigned_to).toEqual([displayPackage]);
      expect(rows.banner_a.assigned_to).toEqual([]);

      const legacy = await sync({ assignments: [{ creative_id: 'banner_a', package_id: 'pkg_missing' }] });
      expectCanonical('sync_creatives', legacy);
      expect(legacy.creatives[0].assignment_errors).toEqual({ pkg_missing: 'Unknown package pkg_missing' });

      const dry = await sync({ dry_run: true, assignment_operations: [{ operation: 'unassign', creative_id: 'banner_c', package_id: displayPackage }] });
      expect(dry.dry_run).toBe(true);
      expect(dry.creatives[0].assigned_to).toEqual([]);
      const still = await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [mediaBuyId] }, CREATIVE_TOKEN);
      expect(still.media_buys[0].packages[0].creative_approvals).toEqual([{ creative_id: 'banner_c', approval_status: 'approved' }]);
    });

    it('resolves canonical image creatives by format_kind and params alone, without a format_id', async () => {
      const canonical = (id: string, width: number, height: number, params?: Record<string, unknown>) => ({
        creative_id: id, name: `Canonical ${id}`, format_kind: 'image', ...(params && { params }),
        assets: {
          image: { asset_type: 'image', url: `https://cdn.inventory-buyer.example/${id}.png`, width, height },
          click_url: { asset_type: 'url', url: 'https://inventory-buyer.example/landing' },
        },
      });
      const leaderboard = await sync({
        creatives: [canonical('leaderboard', 728, 90, { width: 728, height: 90 })],
        assignment_operations: [{ operation: 'assign', creative_id: 'leaderboard', package_id: displayPackage }],
      });
      expectCanonical('sync_creatives', leaderboard);
      expect(leaderboard.creatives[0]).toMatchObject({ creative_id: 'leaderboard', action: 'created', assigned_to: [displayPackage] });
      // Without params, the image asset's size picks the format.
      const rectangle = await sync({ creatives: [canonical('rectangle', 300, 250)] });
      expect(rectangle.creatives[0].action).toBe('created');
      const listed = await call(tenant, 'list_creatives', { account: ACCOUNT, filters: { creative_ids: ['leaderboard', 'rectangle'] } }, CREATIVE_TOKEN);
      expect(Object.fromEntries(listed.creatives.map((creative: Structured) => [creative.creative_id, creative.format_id.id])))
        .toEqual({ leaderboard: 'display_728x90', rectangle: 'display_300x250' });

      // Still ambiguous: refused, naming the candidates.
      const ambiguous = await sync({ creatives: [canonical('unsized', 300, 250, {})] });
      expect(ambiguous.errors[0].code).toBe('INVALID_REQUEST');
      expect(ambiguous.errors[0].message).toContain('display_728x90');
      expect(ambiguous.errors[0].message).toContain('display_300x250');
      // The takeover image is unsized, so it takes a size no sized format has.
      const skyscraper = await sync({ creatives: [canonical('skyscraper', 160, 600, { width: 160, height: 600 })] });
      expect(skyscraper.creatives[0].action).toBe('created');
      const onRos = await sync({ assignment_operations: [{ operation: 'assign', creative_id: 'skyscraper', package_id: displayPackage }] });
      expect(onRos.errors[0].code).toBe('FORMAT_NOT_SUPPORTED');
      const unserved = await sync({ creatives: [{ ...canonical('html_ad', 300, 250), format_kind: 'html' }] });
      expect(unserved.errors[0].code).toBe('FORMAT_NOT_SUPPORTED');

      // Inline on create_media_buy, the same params pick the 728x90 of a ROS
      // display product that also serves 300x250.
      const buy = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-creatives-canonical-01', account: ACCOUNT, brand: BRAND,
        start_time: '2027-04-01T00:00:00Z', end_time: '2027-05-01T00:00:00Z',
        packages: [{
          product_id: 'ros_display_auction', pricing_option_id: 'ros_display_auction_cpm', budget: 500, bid_price: 3,
          creatives: [canonical('inline_leaderboard', 728, 90, { width: 728, height: 90 })],
        }],
      }, CREATIVE_TOKEN);
      expectCanonical('create_media_buy', buy);
      const inline = await call(tenant, 'list_creatives', { account: ACCOUNT, filters: { creative_ids: ['inline_leaderboard'] } }, CREATIVE_TOKEN);
      expect(inline.creatives[0].format_id.id).toBe('display_728x90');
    });

    it('validates leniently on request and rejects formats the seller does not serve', async () => {
      const strict = await sync({ creatives: [banner('banner_d'), banner('podcast_ad', 'audio_spot')] });
      expect(strict.errors[0]).toMatchObject({ code: 'FORMAT_NOT_SUPPORTED', field: 'creatives[1].format_id' });
      const lenient = await sync({ validation_mode: 'lenient', creatives: [banner('banner_d'), banner('podcast_ad', 'audio_spot')] });
      expectCanonical('sync_creatives', lenient);
      expect(lenient.creatives.map((row: Structured) => [row.creative_id, row.action])).toEqual([['banner_d', 'created'], ['podcast_ad', 'failed']]);

      // delete_missing keeps a resent creative that fails lenient validation.
      await sync({ creatives: [banner('banner_keep')] });
      const resent = await sync({
        validation_mode: 'lenient', delete_missing: true, dry_run: true,
        creatives: [banner('banner_d'), { ...banner('banner_keep'), format_id: formatId('audio_spot') }],
      });
      const actions = Object.fromEntries(resent.creatives.map((row: Structured) => [row.creative_id, row.action]));
      expect(actions.banner_keep).toBe('failed');
      expect(actions.banner_a).toBe('deleted');
    });

    it('takes inline creatives and replacement assignments on create_media_buy and update_media_buy', async () => {
      const created = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-creatives-inline-0001', account: ACCOUNT, brand: BRAND,
        start_time: '2027-04-01T00:00:00Z', end_time: '2027-05-01T00:00:00Z',
        packages: [{
          product_id: 'ros_display_auction', pricing_option_id: 'ros_display_auction_cpm', budget: 500, bid_price: 3,
          creatives: [banner('banner_inline')],
          creative_assignments: [{ creative_id: 'banner_d', weight: 40 }],
        }],
      }, CREATIVE_TOKEN);
      expectCanonical('create_media_buy', created);
      const packageId = created.packages[0].package_id;
      const read = async () => (await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [created.media_buy_id] }, CREATIVE_TOKEN))
        .media_buys[0].packages[0].creative_approvals.map((approval: Structured) => approval.creative_id);
      expect(await read()).toEqual(['banner_inline', 'banner_d']);

      const updated = await call(tenant, 'update_media_buy', {
        idempotency_key: 'inventory-creatives-update-0001', account: ACCOUNT, media_buy_id: created.media_buy_id,
        packages: [{ package_id: packageId, creative_assignments: [{ creative_id: 'banner_c' }] }],
      }, CREATIVE_TOKEN);
      expectCanonical('update_media_buy', updated);
      expect(await read()).toEqual(['banner_c']);

      const wrongFormat = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-creatives-inline-0002', account: ACCOUNT, brand: BRAND,
        start_time: '2027-04-01T00:00:00Z', end_time: '2027-05-01T00:00:00Z',
        packages: [{ product_id: 'preroll_auction', pricing_option_id: 'preroll_auction_cpm', budget: 500, bid_price: 8, creatives: [banner('banner_on_video')] }],
      }, CREATIVE_TOKEN);
      expect(JSON.stringify(wrongFormat)).toContain('FORMAT_NOT_SUPPORTED');
    });
  });

  describe('/inventory-adserver region and segment targeting', () => {
    const tenant = 'inventory-adserver';
    const start = new Date(Date.parse(WALL_CLOCK.slice(0, 10)) + 2 * DAY_MS);
    const end = new Date(start.getTime() + 30 * DAY_MS);
    const day = (date: Date) => date.toISOString().slice(0, 10);
    const filters = { start_date: day(start), end_date: day(new Date(end.getTime() - DAY_MS)) };
    const segment = (id: string, mode: 'any' | 'none' = 'any') => ({
      operator: 'all',
      groups: [{ operator: mode, signals: [{ signal_ref: { scope: 'product', signal_id: id }, value_type: 'binary', value: true }] }],
    });
    const products = (token: string, extra: Record<string, unknown> = {}) => call(tenant, 'get_products', {
      buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters, ...extra,
    }, token);
    const book = (token: string, key: string, productId: string, overlay?: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      call(tenant, 'create_media_buy', {
        idempotency_key: `inventory-targeting-${key}`,
        account: ACCOUNT,
        brand: BRAND,
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        packages: [{
          product_id: productId, pricing_option_id: `${productId}_cpm`, budget: 2000, impressions: 100_000,
          ...(overlay && { targeting_overlay: overlay }), ...extra,
        }],
      }, token);
    const failure = (result: Structured) => (result.adcp_error ?? result.errors?.[0] ?? result) as Structured;
    const mid = (result: Structured, productId: string) =>
      result.products.find((product: Structured) => product.product_id === productId).forecast.points[0].metrics.impressions.mid as number;

    it('declares geo_countries targeting in its capabilities', async () => {
      const token = 'demo-targeting-capabilities-v1';
      await provision(token);
      const capabilities = await call(tenant, 'get_adcp_capabilities', {}, token);
      expectCanonicalAll('get_adcp_capabilities', capabilities);
      expect(capabilities.media_buy.execution.targeting.geo_countries).toBe(true);
    });

    it('books a segment-targeted package, echoes its overlay, and forecasts for it', async () => {
      const token = 'demo-targeting-segment-v1';
      await provision(token);
      const overlay = { signal_targeting_groups: segment('household_decision_makers') };

      const before = await products(token, { targeting_overlay: overlay });
      expectCanonicalAll('get_products', before);
      const sim = InventorySimulation.create(ADSERVER_SEASON, Date.parse(WALL_CLOCK));
      const profileIds = ADSERVER_SEASON.segments.find(candidate => candidate.segment_id === 'household_decision_makers')!.profile_ids;
      const expected = toAdcpForecast(sim.forecast({
        product_id: 'ros_display_guaranteed',
        targeting: { profile_ids: profileIds },
        flight_start_ms: start.getTime(),
        flight_end_ms: end.getTime(),
      }, Date.parse(WALL_CLOCK)), { guaranteed: true, generatedAt: '2026-11-20T09:00:00Z', validUntil: '2026-11-21T09:00:00Z' });
      const wire = before.products.find((product: Structured) => product.product_id === 'ros_display_guaranteed');
      expect(wire.forecast.points).toEqual(expected.points);
      const untargeted = await products(token);
      expect(mid(before, 'ros_display_guaranteed')).toBeLessThan(mid(untargeted, 'ros_display_guaranteed'));

      const created = await book(token, 'segment-00000001', 'ros_display_guaranteed', overlay);
      expectCanonicalAll('create_media_buy', created);
      expect(created.packages[0].targeting_overlay).toEqual(overlay);
      const listed = await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [created.media_buy_id] }, token);
      expect(listed.media_buys[0].packages[0].targeting_overlay).toEqual(overlay);
    });

    it('forecasts a targeted overlay lower after a competing segment booking', async () => {
      const token = 'demo-targeting-competing-v1';
      await provision(token);
      const overlay = { signal_targeting_groups: segment('household_decision_makers') };
      const before = await products(token, { targeting_overlay: overlay });
      // The dry run only counts what delivery needs, so the competing goal
      // takes all of its own forecast and must reach the shared cells.
      const sports = mid(await products(token), 'sports_fans_display_guaranteed');
      const competing = await book(token, 'competing-0000001', 'sports_fans_display_guaranteed', undefined, {
        impressions: sports, budget: Math.ceil((sports * 12) / 1000) + 1,
      });
      expectCanonicalAll('create_media_buy', competing);
      const after = await products(token, { targeting_overlay: overlay });
      expect(mid(after, 'ros_display_guaranteed')).toBeLessThan(mid(before, 'ros_display_guaranteed'));
    });

    it('books a geo_places package and echoes the place system version', async () => {
      const token = 'demo-targeting-places-v1';
      await provision(token);
      const entry = { country: 'US', system: placeSystem(), place_type: placeType(placeSystem()), values: ['us_west'] };
      const created = await book(token, 'places-000000001', 'ros_display_guaranteed', { geo_places: [entry] });
      expectCanonicalAll('create_media_buy', created);
      expect(created.packages[0].targeting_overlay.geo_places).toEqual([{ ...entry, system_version: '1' }]);
    });

    it('refuses countries with no inventory on create and omits the product from get_products', async () => {
      const token = 'demo-targeting-fr-v1';
      await provision(token);
      const created = await book(token, 'fr-0000000000001', 'ros_display_guaranteed', { geo_countries: ['FR'] });
      expect(failure(created).code).toBe('PRODUCT_UNAVAILABLE');
      const offered = await products(token, { targeting_overlay: { geo_countries: ['FR'] } });
      expectCanonicalAll('get_products', offered);
      expect(offered.products).toEqual([]);
    });

    it('refuses what the product does not take', async () => {
      const token = 'demo-targeting-refusals-v1';
      await provision(token);
      const device = await book(token, 'device-0000000001', 'ros_display_guaranteed', { device_type: ['mobile'] });
      expect(failure(device).code).toBe('UNSUPPORTED_FEATURE');
      expect(failure(device).field).toBe('packages[0].targeting_overlay.device_type');

      const takeover = await book(token, 'takeover-00000001', 'homepage_takeover_daily', { signal_targeting_groups: segment('sports_fans') });
      expect(failure(takeover).code).toBe('UNSUPPORTED_FEATURE');

      const unknown = await book(token, 'region-000000001', 'ros_display_guaranteed', {
        geo_places: [{ country: 'US', system: placeSystem(), place_type: placeType(placeSystem()), values: ['atlantis'] }],
      });
      expect(failure(unknown).code).toBe('INVALID_REQUEST');

      const created = await book(token, 'plain-0000000001', 'ros_display_guaranteed');
      const updated = await call(tenant, 'update_media_buy', {
        idempotency_key: 'inventory-targeting-update-000001',
        account: ACCOUNT,
        media_buy_id: created.media_buy_id,
        packages: [{ package_id: created.packages[0].package_id, paused: true, targeting_overlay: { geo_countries: ['US'] } }],
      }, token);
      expect(failure(updated).code).toBe('UNSUPPORTED_FEATURE');
      expect(failure(updated).field).toBe('packages[0].targeting_overlay');
      const after = await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [created.media_buy_id] }, token);
      expect(after.media_buys[0].packages[0].paused).toBe(false);
    });

    it('refuses the overlay fields earlier servers ignored, naming each', async () => {
      const token = 'demo-targeting-ignored-v1';
      await provision(token);
      const ignored: Array<[string, Record<string, unknown>]> = [
        ['frequency_cap', { frequency_cap: { max_impressions: 3, per: 1, window: { interval: 1, unit: 'days' } } }],
        ['property_list', { property_list: { agent_url: 'https://lists.example', list_id: 'list_a' } }],
        ['device_platform', { device_platform: ['ios'] }],
        ['audience_include', { audience_include: [{ audience_id: 'a' }] }],
      ];
      let attempt = 0;
      for (const [field, overlay] of ignored) {
        for (const product of ['ros_display_guaranteed', 'homepage_takeover_daily']) {
          attempt += 1;
          const refused = await book(token, `ignored-${String(attempt).padStart(8, '0')}`, product, overlay);
          expect(failure(refused), `${field} on ${product}`).toMatchObject({ code: 'UNSUPPORTED_FEATURE', field: `packages[0].targeting_overlay.${field}` });
        }
      }
      const listed = await call(tenant, 'get_media_buys', { account: ACCOUNT }, token);
      expect(listed.media_buys).toEqual([]);
    });

    it('filters get_products by the overlay, an unknown segment, and required_overlay_support', async () => {
      const token = 'demo-targeting-discovery-v1';
      await provision(token);
      const withSignals = await products(token, { targeting_overlay: { signal_targeting_groups: segment('household_decision_makers') } });
      const ids = withSignals.products.map((product: Structured) => product.product_id);
      expect(ids).toContain('ros_display_guaranteed');
      expect(ids).not.toContain('homepage_takeover_daily');

      const unknown = await products(token, { targeting_overlay: { signal_targeting_groups: segment('no_such_segment') } });
      expect(failure(unknown).code).toBe('INVALID_REQUEST');

      const required = await products(token, { required_overlay_support: { signal_targeting_groups: true } });
      expectCanonicalAll('get_products', required);
      const requiredIds = required.products.map((product: Structured) => product.product_id);
      expect(requiredIds).toContain('ros_display_guaranteed');
      expect(requiredIds).not.toContain('homepage_takeover_daily');
      for (const product of required.products) expect(product.overlay_support.signal_targeting_groups).toBe(true);
    });

    it('echoes geo_countries on a package stored with only countries', async () => {
      const token = 'demo-targeting-legacy-v1';
      await provision(token);
      const created = await book(token, 'legacy-000000001', 'ros_display_guaranteed', { geo_countries: ['us'] });
      expectCanonicalAll('create_media_buy', created);
      expect(created.packages[0].targeting_overlay).toEqual({ geo_countries: ['US'] });

      const { openMarket } = await import('../../src/training-agent/inventory-sim/market-store.js');
      await runWithSessionContext(async () => {
        const market = await openMarket(tenant, ADSERVER_SEASON, `static:demo:${token}`);
        const stored = market.doc.media_buys[0].packages[0];
        delete stored.targeting_overlay;
        stored.countries = ['CA'];
        market.save();
        await flushDirtySessions();
      });
      const listed = await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [created.media_buy_id] }, token);
      expectCanonical('get_media_buys', listed);
      expect(listed.media_buys[0].packages[0].targeting_overlay).toEqual({ geo_countries: ['CA'] });
    });

    it('treats legacy filters.countries as a region filter and names the bad entry', async () => {
      const token = 'demo-targeting-countries-v1';
      await provision(token);
      const query = (countries: string[]) => call(tenant, 'get_products', {
        buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters: { countries },
      }, token);
      const outside = await query(['FR']);
      expect(outside.products).toEqual([]);
      const invalid = await query(['USA']);
      expect(failure(invalid).code).toBe('INVALID_REQUEST');
      expect(failure(invalid).field).toBe('filters.countries[0]');
    });
  });

  describe('simulation_truth and the geo-place resolver', () => {
    const tenant = 'inventory-adserver';
    const truthStart = new Date(Date.parse(WALL_CLOCK.slice(0, 10)) + 2 * DAY_MS);
    const truthEnd = new Date(truthStart.getTime() + 30 * DAY_MS);
    const flight = { start_time: truthStart.toISOString(), end_time: truthEnd.toISOString() };
    const segment = (id: string) => ({
      operator: 'all',
      groups: [{ operator: 'any', signals: [{ signal_ref: { scope: 'product', signal_id: id }, value_type: 'binary', value: true }] }],
    });
    const controller = (token: string, scenario: string, params: Record<string, unknown>, account: Record<string, unknown> = ACCOUNT) =>
      call(tenant, 'comply_test_controller', { scenario, account, params }, token);
    const advanceTo = (token: string, to: string) => controller(token, 'sandbox_clock', { operation: 'advance_time', to });
    const book = (token: string, key: string, packages: Array<Record<string, unknown>>) =>
      call(tenant, 'create_media_buy', {
        idempotency_key: `inventory-truth-${key}`, account: ACCOUNT, brand: BRAND, ...flight, packages,
      }, token);
    const productMid = async (token: string, productId: string) => {
      const result = await call(tenant, 'get_products', {
        buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND,
        filters: { start_date: truthStart.toISOString().slice(0, 10), end_date: new Date(truthEnd.getTime() - DAY_MS).toISOString().slice(0, 10) },
      }, token);
      return result.products.find((product: Structured) => product.product_id === productId)
        .forecast.points[0].metrics.impressions.mid as number;
    };

    it('is listed, and refuses a non-sandbox account', async () => {
      const token = 'demo-truth-listed-v1';
      await provision(token);
      const listed = await call(tenant, 'comply_test_controller', { scenario: 'list_scenarios', account: ACCOUNT }, token);
      expect(listed.scenarios).toContain('simulation_truth');
      const capabilities = await call(tenant, 'get_adcp_capabilities', {}, token);
      expect(capabilities.compliance_testing.scenarios).toContain('simulation_truth');

      const refused = await controller(token, 'simulation_truth', {}, { ...ACCOUNT, sandbox: false });
      expect(refused.success).toBe(false);
      expect(refused.error).toBe('FORBIDDEN');
    });

    it('leaves a scenario name outside its table to the SDK, whatever the name', async () => {
      const token = 'demo-scenario-names-v1';
      await provision(token);
      for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', 'get', 'has', 'not_a_scenario']) {
        const refused = await controller(token, name, {});
        expect(refused.success, name).toBe(false);
        expect(refused.error, name).toBe('UNKNOWN_SCENARIO');
      }
    });

    it('reads per-cell truth for targeted packages and nothing past the processed day', async () => {
      const token = 'demo-truth-cells-v1';
      await provision(token);
      const segmentBuy = await book(token, 'segment-00000001', [{
        product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 2000, impressions: 100_000,
        targeting_overlay: { signal_targeting_groups: segment('household_decision_makers') },
      }]);
      expectCanonicalAll('create_media_buy', segmentBuy);
      const placeBuy = await book(token, 'places-000000001', [{
        product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 2000, impressions: 100_000,
        targeting_overlay: { geo_places: [{ country: 'US', system: placeSystem(), place_type: placeType(placeSystem()), values: ['us_west'] }] },
      }]);
      expectCanonicalAll('create_media_buy', placeBuy);

      const flightEndPlusOne = new Date(truthEnd.getTime() + DAY_MS).toISOString();
      const advanced = await advanceTo(token, flightEndPlusOne);
      expect(advanced.success).toBe(true);

      const truth = await controller(token, 'simulation_truth', { include: ['cell_daily_actuals'], start_date: truthStart.toISOString().slice(0, 10), end_date: truthEnd.toISOString().slice(0, 10) });
      expect(truth.success, JSON.stringify(truth).slice(0, 500)).toBe(true);
      expect(truth.seed_id).toBe(ADSERVER_SEASON.seed_id);
      expect(truth.season_fingerprint).toBe(seasonFingerprint(INVENTORY_TENANT_PROFILES[tenant].seed));
      expect(truth.engine_version).toBe(ENGINE_VERSION);
      const clockNow = await controller(token, 'sandbox_clock', { operation: 'get' });
      expect(clockNow.simulated).toMatchObject({ seed_id: truth.seed_id, season_fingerprint: truth.season_fingerprint, engine_version: truth.engine_version });
      expect(truth.processed_through_date).toBe(truthEnd.toISOString().slice(0, 10));
      expect(truth.world.regions.map((region: Structured) => region.region_id)).toContain('us_west');
      expect(truth.packages).toHaveLength(2);

      const bySegment = truth.packages.find((pkg: Structured) => pkg.package_id === segmentBuy.packages[0].package_id);
      expect(bySegment.media_buy_id).toBe(segmentBuy.media_buy_id);
      expect(bySegment.account_id).toBeTruthy();
      expect(bySegment.cells.length).toBeGreaterThan(0);
      const segmentProfiles = new Set(ADSERVER_SEASON.segments.find(candidate => candidate.segment_id === 'household_decision_makers')!.profile_ids);
      for (const cell of bySegment.cells) expect(segmentProfiles.has(cell.profile_id), cell.profile_id).toBe(true);
      expect(new Set(bySegment.cells.map((cell: Structured) => cell.profile_id))).toEqual(segmentProfiles);
      expect(bySegment.cells[0].delivered_rates).toBeDefined();

      const byPlace = truth.packages.find((pkg: Structured) => pkg.package_id === placeBuy.packages[0].package_id);
      expect(byPlace.cells.length).toBeGreaterThan(0);
      for (const cell of byPlace.cells) expect(cell.region_id).toBe('us_west');

      const dates = truth.cell_daily_actuals.map((row: Structured) => row.date) as string[];
      expect(dates.length).toBeGreaterThan(0);
      expect(dates.every(date => date <= truth.processed_through_date)).toBe(true);
      expect(truth.cell_index.length).toBeGreaterThan(0);

      const before = await controller(token, 'sandbox_clock', { operation: 'get' });
      const again = await controller(token, 'simulation_truth', {});
      expect(again.cell_daily_actuals).toBeUndefined();
      expect(again.cell_index).toBeUndefined();
      const after = await controller(token, 'sandbox_clock', { operation: 'get' });
      expect(after.simulated.simulated_now).toBe(before.simulated.simulated_now);

      const filtered = await controller(token, 'simulation_truth', { media_buy_ids: [placeBuy.media_buy_id] });
      expect(filtered.packages.map((pkg: Structured) => pkg.media_buy_id)).toEqual([placeBuy.media_buy_id]);
      const missing = await controller(token, 'simulation_truth', { media_buy_ids: ['no_such_buy'] });
      expect(missing.success).toBe(false);
      expect(missing.error).toBe('NOT_FOUND');

      for (const bad of [{ start_date: '2026-02-30' }, { end_date: '2026-13-01' }, { start_date: '2026-12-10', end_date: '2026-12-01' }]) {
        const refusedDates = await controller(token, 'simulation_truth', { include: ['cell_daily_actuals'], ...bad });
        expect(refusedDates.success, JSON.stringify(bad)).toBe(false);
        expect(refusedDates.error).toBe('INVALID_PARAMS');
      }
    });

    it('returns a response that matches the comply_test_controller schema', async () => {
      const token = 'demo-truth-schema-v1';
      await provision(token);
      const bought = await book(token, 'schema-0000000001', [{
        product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 2000, impressions: 100_000,
      }]);
      expectCanonicalAll('create_media_buy', bought);
      const advanced = await advanceTo(token, new Date(truthEnd.getTime() + DAY_MS).toISOString());
      expect(advanced.success).toBe(true);

      const summary = await controller(token, 'simulation_truth', {});
      expect(summary.success).toBe(true);
      expectCanonicalAll('comply_test_controller', summary);
      const detailed = await controller(token, 'simulation_truth', { include: ['cell_daily_actuals'], start_date: truthStart.toISOString().slice(0, 10), end_date: truthEnd.toISOString().slice(0, 10) });
      expect(detailed.cell_daily_actuals.length).toBeGreaterThan(0);
      expectCanonicalAll('comply_test_controller', detailed);
    });

    it('limits daily actuals to 92 days and a response to 200 packages', async () => {
      const token = 'demo-truth-limits-v1';
      await provision(token);
      const many = await book(token, 'many-000000001', Array.from({ length: 201 }, () => ({
        product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 10, impressions: 1000,
      })));
      expectCanonicalAll('create_media_buy', many);
      const advanced = await advanceTo(token, '2027-04-01T00:00:00Z');
      expect(advanced.success).toBe(true);

      const crowded = await controller(token, 'simulation_truth', {});
      expect(crowded.success).toBe(false);
      expect(crowded.error).toBe('INVALID_PARAMS');
      expect(crowded.error_detail).toContain('media_buy_ids');

      const wide = await controller(token, 'simulation_truth', { media_buy_ids: [], include: ['cell_daily_actuals'], start_date: '2026-11-25', end_date: '2027-03-01' });
      expect(wide.success).toBe(false);
      expect(wide.error).toBe('INVALID_PARAMS');
      const malformed = await controller(token, 'simulation_truth', { media_buy_ids: [], start_date: 'tomorrow', end_date: '2026-12-01' });
      expect(malformed.error).toBe('INVALID_PARAMS');
      expect(malformed.error_detail).toContain('params.start_date must be a YYYY-MM-DD date');
      const reversed = await controller(token, 'simulation_truth', { media_buy_ids: [], start_date: '2026-12-02', end_date: '2026-12-01' });
      expect(reversed.error).toBe('INVALID_PARAMS');
      expect(reversed.error_detail).toContain('must not be after');
      const exact = await controller(token, 'simulation_truth', { media_buy_ids: [], include: ['cell_daily_actuals'], start_date: '2026-12-01', end_date: '2027-03-02' });
      expect(exact.success, JSON.stringify(exact).slice(0, 300)).toBe(true);
      expect(exact.cell_daily_actuals).toHaveLength(92);
      const dflt = await controller(token, 'simulation_truth', { media_buy_ids: [], include: ['cell_daily_actuals'] });
      expect(dflt.cell_daily_actuals).toHaveLength(92);
      expect(dflt.cell_daily_actuals.at(-1).date).toBe('2027-03-31');
    });

    it('keeps its fields off every AdCP read', async () => {
      const token = 'demo-truth-leak-v1';
      await provision(token);
      const created = await book(token, 'leak-0000000001', [{
        product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 2000, impressions: 100_000,
      }]);
      await advanceTo(token, new Date(truthEnd.getTime() + DAY_MS).toISOString());
      const truth = await controller(token, 'simulation_truth', { include: ['cell_daily_actuals'] });
      expect(truth.success).toBe(true);

      const reads = [
        await call(tenant, 'get_products', { buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND }, token),
        await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [created.media_buy_id] }, token),
        await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [created.media_buy_id] }, token),
        await call(tenant, 'get_adcp_capabilities', {}, token),
      ];
      for (const read of reads) {
        const text = JSON.stringify(read);
        for (const field of ['profile_id', 'cells', 'rate_multipliers', 'delivered_rates', 'cell_daily_actuals', 'season_fingerprint', 'engine_version']) {
          expect(text, field).not.toContain(field);
        }
      }
    });

    describe('product_cell_shares', () => {
      const tenants = ['inventory-adserver', 'inventory-content', 'adserver-us'];
      const shares = (on: string, token: string, include: unknown = ['product_cell_shares'], account: Record<string, unknown> = ACCOUNT) =>
        call(on, 'comply_test_controller', { scenario: 'simulation_truth', account, params: include === null ? {} : { include } }, token);
      /** The clock is unpinned, so `simulated_now` moves with the wall clock between calls. */
      const untimed = ({ simulated_now: _now, ...rest }: Structured) => rest;
      const provisionOn = async (on: string, token: string) => {
        const synced = await call(on, 'sync_accounts', {
          idempotency_key: `inventory-shares-provision-${on}-${token}`, accounts: [{ ...ACCOUNT, billing: 'operator' }],
        }, token);
        if (synced.adcp_error || synced.__envelope) throw new Error(`sync_accounts failed: ${JSON.stringify(synced).slice(0, 500)}`);
      };

      it.each(tenants)('splits every season product of %s over its cells, each summing to one', async on => {
        const token = `demo-truth-shares-${on}-v1`;
        await provisionOn(on, token);
        const truth = await shares(on, token);
        expect(truth.success, JSON.stringify(truth).slice(0, 400)).toBe(true);
        const listed = truth.product_cell_shares as Structured[];
        const seasonProducts = INVENTORY_TENANT_PROFILES[on].seed.products.map(product => product.product_id);
        expect(listed.length).toBeGreaterThan(0);
        const ids = listed.map(entry => entry.product_id);
        expect(ids).toEqual([...ids].sort());
        for (const id of ids) expect(seasonProducts, id).toContain(id);
        for (const entry of listed) {
          expect(entry.cells.length, entry.product_id).toBeGreaterThan(0);
          expect(entry.cells.reduce((sum: number, cell: Structured) => sum + Math.round(cell.share * 1_000_000), 0), entry.product_id).toBe(1_000_000);
          for (const cell of entry.cells) expect(Object.keys(cell)).toEqual(['region_id', 'profile_id', 'share']);
        }
        expect(Object.keys(truth).at(-1)).toBe('product_cell_shares');
        expectCanonicalAll('comply_test_controller', truth);
      });

      it('is constant for a season, whatever the caller has booked, seeded or run', async () => {
        const token = 'demo-truth-shares-constant-v1';
        await provision(token);
        const before = (await shares(tenant, token)).product_cell_shares;
        const seeded = await call(tenant, 'comply_test_controller', {
          scenario: 'seed_product', account: ACCOUNT,
          params: {
            product_id: 'seeded_shares_rectangle',
            fixture: {
              delivery_type: 'non_guaranteed', channels: ['display'], name: 'Seeded rectangle',
              format_options: [{ format_option_id: 'display_300x250', format_kind: 'image', params: { width: 300, height: 250 } }],
            },
          },
        }, token);
        expect(seeded.success, JSON.stringify(seeded).slice(0, 300)).toBe(true);
        const bought = await book(token, 'shares-0000000001', [{
          product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 2000, impressions: 100_000,
        }]);
        expectCanonicalAll('create_media_buy', bought);
        expect((await advanceTo(token, new Date(truthEnd.getTime() + DAY_MS).toISOString())).success).toBe(true);
        const after = (await shares(tenant, token)).product_cell_shares as Structured[];
        expect(after).toEqual(before);
        expect(after.map(entry => entry.product_id)).not.toContain('seeded_shares_rectangle');
        const other = (await shares(tenant, 'demo-truth-shares-constant-other-v1')).product_cell_shares;
        expect(other).toEqual(before);
      });

      it('adds nothing without the include, however an empty include is spelled', async () => {
        const token = 'demo-truth-shares-absent-v1';
        await provision(token);
        const absent = await shares(tenant, token, null);
        expect(absent.success).toBe(true);
        expect(absent).not.toHaveProperty('product_cell_shares');
        expect(untimed(await shares(tenant, token, []))).toEqual(untimed(absent));
        const daily = await shares(tenant, token, ['cell_daily_actuals']);
        expect(daily).not.toHaveProperty('product_cell_shares');
        const both = await shares(tenant, token, ['product_cell_shares', 'cell_daily_actuals', 'product_cell_shares']);
        expect(both.success).toBe(true);
        const { product_cell_shares: asked, ...rest } = both;
        expect(asked.length).toBeGreaterThan(0);
        expect(untimed(rest)).toEqual(untimed(daily));
        expect(Object.keys(both).slice(0, -1)).toEqual(Object.keys(daily));
        expect(Object.keys(both).at(-1)).toBe('product_cell_shares');
      });

      it('refuses an unknown include, and a non-sandbox account', async () => {
        const token = 'demo-truth-shares-refused-v1';
        await provision(token);
        for (const include of [['product_cell_shares', 'whatever'], ['cell_shares'], 'product_cell_shares', [1]]) {
          const refused = await shares(tenant, token, include);
          expect(refused.success, JSON.stringify(include)).toBe(false);
          expect(refused.error).toBe('INVALID_PARAMS');
        }
        const named = await shares(tenant, token, ['whatever']);
        expect(named.error_detail).toBe('params.include may only list cell_daily_actuals or product_cell_shares');
        const forbidden = await shares(tenant, token, ['product_cell_shares'], { ...ACCOUNT, sandbox: false });
        expect(forbidden.success).toBe(false);
        expect(forbidden.error).toBe('FORBIDDEN');
      });

      it('stays off every AdCP read', async () => {
        const token = 'demo-truth-shares-leak-v1';
        await provision(token);
        const created = await book(token, 'shares-leak-00001', [{
          product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 2000, impressions: 100_000,
        }]);
        await advanceTo(token, new Date(truthEnd.getTime() + DAY_MS).toISOString());
        expect((await shares(tenant, token)).product_cell_shares.length).toBeGreaterThan(0);
        const reads = [
          await call(tenant, 'get_products', { buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND }, token),
          await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [created.media_buy_id] }, token),
          await call(tenant, 'get_adcp_capabilities', {}, token),
        ];
        for (const read of reads) expect(JSON.stringify(read)).not.toContain('product_cell_shares');
      });
    });

    it('answers the place resolver per its schema, and only for the ad server', async () => {
      const resolver = `${baseUrl}/inventory-adserver/geo-places`;
      const byQuery = await fetch(`${resolver}?q=west&country=US`);
      expect(byQuery.status).toBe(200);
      const body = await byQuery.json() as Structured;
      expect(body.system).toBe(placeSystem());
      expect(body.system_version).toBe('1');
      expect(body.matches).toEqual([expect.objectContaining({ value: 'us_west', country: 'US', place_type: placeType(placeSystem()) })]);

      const byValue = await (await fetch(`${resolver}?value=ca&country=CA`)).json() as Structured;
      expect(byValue.matches.map((match: Structured) => match.value)).toEqual(['ca']);
      const none = await (await fetch(`${resolver}?value=ca&country=US`)).json() as Structured;
      expect(none.matches).toEqual([]);

      const bad = await fetch(`${resolver}?country=US`);
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({ error: expect.any(String) });

      expect((await fetch(`${baseUrl}/inventory-content/geo-places?q=west&country=US`)).status).toBe(404);
    });

    it('declares geo_places on the ad server, and not on the content tenant', async () => {
      const token = 'demo-truth-capabilities-v1';
      await provision(token);
      const capabilities = await call(tenant, 'get_adcp_capabilities', {}, token);
      expectCanonicalAll('get_adcp_capabilities', capabilities);
      const targeting = capabilities.media_buy.execution.targeting;
      expect(targeting.geo_countries).toBe(true);
      const system = placeSystem();
      expect(targeting.geo_places[system].countries).toEqual({ US: [placeType(system)], CA: [placeType(system)], GB: [placeType(system)] });
      expect(targeting.geo_places[system].catalog).toEqual({
        current_version: '1',
        supported_versions: ['1'],
        resolver: { url: expect.stringMatching(/^https:\/\/.*\/inventory-adserver\/geo-places$/), auth: 'none', protocol: 'adcp_geo_place_resolver_v1' },
      });

      const content = await call('inventory-content', 'get_adcp_capabilities', {}, token);
      expect(content.media_buy?.execution?.targeting?.geo_places).toBeUndefined();
    });

    it('reports injected delivery as simulated, so the cells plus simulated reconcile to delivered', async () => {
      const token = 'demo-truth-simulated-v1';
      await provision(token);
      const mid = await productMid(token, 'ros_display_guaranteed');
      const goal = await book(token, 'simulated-goal-0001', [{
        product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 5000, impressions: Math.floor(mid / 2),
      }]);
      expectCanonicalAll('create_media_buy', goal);
      const packageId = goal.packages[0].package_id;
      const read = async () => {
        const truth = await controller(token, 'simulation_truth', { media_buy_ids: [goal.media_buy_id] });
        expect(truth.success, JSON.stringify(truth).slice(0, 500)).toBe(true);
        return truth.packages.find((pkg: Structured) => pkg.package_id === packageId) as Structured;
      };
      const cellImpressions = (pkg: Structured) => pkg.cells.reduce((sum: number, cell: Structured) => sum + cell.impressions, 0);

      expect((await advanceTo(token, new Date(truthStart.getTime() + 5 * DAY_MS).toISOString())).success).toBe(true);
      const served = await read();
      expect(served.delivered.impressions).toBeGreaterThan(0);
      expect(served).not.toHaveProperty('simulated');
      expect(cellImpressions(served)).toBe(served.delivered.impressions);

      const injected = await controller(token, 'simulate_delivery', {
        media_buy_id: goal.media_buy_id, impressions: 1001, clicks: 11, conversions: 3, reported_spend: { amount: 100.01, currency: 'USD' },
      });
      expect(injected.success, JSON.stringify(injected).slice(0, 500)).toBe(true);

      const truth = await read();
      expect(truth.simulated).toMatchObject({ impressions: 1001, clicks: 11, conversions: 3, spend: 100.01 });
      expect(truth.delivered.impressions).toBe(served.delivered.impressions + 1001);
      expect(cellImpressions(truth) + truth.simulated.impressions).toBe(truth.delivered.impressions);
      expect(cellImpressions(truth)).toBe(cellImpressions(served));
      expect(Math.round((truth.delivered.spend - truth.simulated.spend) * 100) / 100).toBe(served.delivered.spend);
      expect(truth.cells).toEqual(served.cells);

      const full = await controller(token, 'simulation_truth', { media_buy_ids: [goal.media_buy_id] });
      expect(full.packages[0].simulated).toBeDefined();
      expectCanonicalAll('comply_test_controller', full);
    });

    it('serves a sports-fans package ahead of run-of-site demand, which then falls short of its goal', async () => {
      const token = 'demo-truth-tension-v1';
      await provision(token);
      const impressionsFor = async (productId: string, rateCpm: number) => {
        const mid = await productMid(token, productId);
        return { product_id: productId, pricing_option_id: `${productId}_cpm`, impressions: mid, budget: Math.ceil((mid * rateCpm) / 1000) + 1 };
      };
      const sports = await book(token, 'tension-sports-01', [await impressionsFor('sports_fans_display_guaranteed', 12)]);
      expectCanonicalAll('create_media_buy', sports);
      const ros = await book(token, 'tension-ros-00001', [await impressionsFor('ros_display_guaranteed', 9)]);
      expectCanonicalAll('create_media_buy', ros);

      await advanceTo(token, new Date(truthEnd.getTime() + DAY_MS).toISOString());
      const truth = await controller(token, 'simulation_truth', {});
      const rosTruth = truth.packages.find((pkg: Structured) => pkg.package_id === ros.packages[0].package_id);
      const sportsProfiles = new Set(ADSERVER_SEASON.segments.find(candidate => candidate.segment_id === 'sports_fans')!.profile_ids);
      const total = rosTruth.cells.reduce((sum: number, cell: Structured) => sum + cell.impressions, 0);
      const sportsShare = rosTruth.cells
        .filter((cell: Structured) => sportsProfiles.has(cell.profile_id))
        .reduce((sum: number, cell: Structured) => sum + cell.impressions, 0);
      expect(total).toBeGreaterThan(0);
      expect(sportsShare / total).toBeLessThan(0.1);
      expect(total).toBeLessThan(rosTruth.impression_goal);
    });
  });

  describe('win_share_cut on the inventory tenants', () => {
    const tenant = 'inventory-adserver';
    const flightStart = new Date(Date.parse(WALL_CLOCK.slice(0, 10)) + 2 * DAY_MS);
    const flightEnd = new Date(flightStart.getTime() + 30 * DAY_MS);
    const flightStartDate = flightStart.toISOString().slice(0, 10);
    const flightEndDate = flightEnd.toISOString().slice(0, 10);
    const afterFirstDay = new Date(flightStart.getTime() + DAY_MS).toISOString();
    let tokenCounter = 0;
    const freshToken = () => `demo-win-share-cut-t${++tokenCounter}-v1`;
    const control = (token: string, scenario: string, params: Record<string, unknown>, on = tenant, account: Record<string, unknown> = ACCOUNT) =>
      call(on, 'comply_test_controller', { scenario, account, params }, token);
    const cut = (token: string, params: Record<string, unknown>, on = tenant) =>
      control(token, 'win_share_cut', { operation: 'set', cut_id: 'outbid-1', win_share: 0.5, start_date: flightStartDate, end_date: flightEndDate, ...params }, on);
    const clear = (token: string, params: Record<string, unknown> = {}, on = tenant) =>
      control(token, 'win_share_cut', { operation: 'clear', ...params }, on);
    const advanceTo = (token: string, to: string) => control(token, 'sandbox_clock', { operation: 'advance_time', to });
    let keyCounter = 0;
    const bookAuction = async (token: string) => {
      const booked = await call(tenant, 'create_media_buy', {
        idempotency_key: `inventory-win-share-cut-${token}-${++keyCounter}`, account: ACCOUNT, brand: BRAND,
        start_time: flightStart.toISOString(), end_time: flightEnd.toISOString(),
        packages: [{ product_id: 'ros_display_auction', pricing_option_id: 'ros_display_auction_cpm', budget: 6000, bid_price: 3 }],
      }, token);
      expect(booked.adcp_error, JSON.stringify(booked).slice(0, 400)).toBeUndefined();
      return booked;
    };
    const delivered = async (token: string): Promise<number> => {
      const truth = await control(token, 'simulation_truth', {});
      expect(truth.success, JSON.stringify(truth).slice(0, 400)).toBe(true);
      return truth.packages[0].delivered.impressions as number;
    };
    /** A fresh principal's auction buy after the first serving day, with a cut when `withCut` is set. */
    const firstDay = async (withCut: boolean) => {
      const token = freshToken();
      await provision(token);
      await bookAuction(token);
      if (withCut) expect((await cut(token)).success).toBe(true);
      expect((await advanceTo(token, afterFirstDay)).success).toBe(true);
      return { token, impressions: await delivered(token) };
    };

    it('is listed on both tenants and refuses a non-sandbox account', async () => {
      const token = freshToken();
      await provision(token);
      for (const on of ['inventory-adserver', 'inventory-content']) {
        const listed = await call(on, 'comply_test_controller', { scenario: 'list_scenarios', account: ACCOUNT }, token);
        expect(listed.scenarios).toContain('win_share_cut');
        const capabilities = await call(on, 'get_adcp_capabilities', {}, token);
        expect(capabilities.compliance_testing.scenarios).toContain('win_share_cut');
      }
      const refused = await control(token, 'win_share_cut', { operation: 'clear' }, tenant, { ...ACCOUNT, sandbox: false });
      expect(refused.success).toBe(false);
      expect(refused.error).toBe('FORBIDDEN');
    });

    it('halves what the auction line wins on a cut day, leaving other principals untouched', async () => {
      const control1 = await firstDay(false);
      const cutRun = await firstDay(true);
      const control2 = await firstDay(false);
      expect(control1.impressions).toBeGreaterThan(10_000);
      expect(cutRun.impressions / control1.impressions).toBeGreaterThan(0.49);
      expect(cutRun.impressions / control1.impressions).toBeLessThan(0.51);
      expect(control2.impressions).toBe(control1.impressions);
    });

    it('reports the cut and what it withheld on simulation_truth, and changes nothing else', async () => {
      const plain = await firstDay(false);
      const cutRun = await firstDay(true);
      const truthOf = (token: string) => control(token, 'simulation_truth', {});
      const withCut = await truthOf(cutRun.token);
      const without = await truthOf(plain.token);
      expect(without).not.toHaveProperty('win_share_cuts');
      expect(withCut.win_share_cuts).toEqual([{
        cut_id: 'outbid-1', win_share: 0.5, start_date: flightStartDate, end_date: flightEndDate,
        withheld_impressions: withCut.win_share_cuts[0].withheld_impressions,
      }]);
      expect(withCut.win_share_cuts[0].withheld_impressions).toBeGreaterThan(0);
      expect(withCut.win_share_cuts[0].withheld_impressions).toBe(plain.impressions - cutRun.impressions);
      const { win_share_cuts: _cuts, packages: cutPackages, ...cutRest } = withCut;
      const { packages: plainPackages, ...plainRest } = without;
      expect(cutRest).toEqual(plainRest);
      // Only delivery differs between the two packages; the accounts are each principal's own.
      const undelivered = ({ account_id: _account, delivered: _delivered, cells: _cells, ...rest }: Structured) => rest;
      expect(undelivered(cutPackages[0])).toEqual(undelivered(plainPackages[0]));
      expectCanonicalAll('comply_test_controller', withCut);
    });

    it('answers set and clear per the comply_test_controller schema', async () => {
      const token = freshToken();
      await provision(token);
      const set = await cut(token, { placement_ids: ['leaderboard', 'medium_rectangle'] });
      expect(set.success, JSON.stringify(set)).toBe(true);
      expect(set.win_share_cut).toEqual({
        cut_id: 'outbid-1', win_share: 0.5, start_date: flightStartDate, end_date: flightEndDate,
        placement_ids: ['leaderboard', 'medium_rectangle'], withheld_impressions: 0,
      });
      expect(set.win_share_cuts).toEqual([set.win_share_cut]);
      expectCanonicalAll('comply_test_controller', set);
      const cleared = await clear(token, { cut_id: 'outbid-1' });
      expect(cleared).toMatchObject({ success: true, win_share_cuts: [] });
      expect(cleared).not.toHaveProperty('win_share_cut');
      expectCanonicalAll('comply_test_controller', cleared);
    });

    it('never shows the cut on an AdCP read', async () => {
      const token = freshToken();
      await provision(token);
      const booked = await bookAuction(token);
      expect((await cut(token, { win_share: 0.123456 })).success).toBe(true);
      expect((await advanceTo(token, afterFirstDay)).success).toBe(true);
      const reads = [
        await call(tenant, 'get_products', { buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters: { start_date: flightStartDate, end_date: flightEndDate } }, token),
        await call(tenant, 'get_media_buys', { account: ACCOUNT }, token),
        await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [booked.media_buy_id] }, token),
        await call(tenant, 'get_adcp_capabilities', {}, token),
      ];
      const [products, buys, delivery, capabilities] = reads;
      for (const read of reads) expect(read.adcp_error, JSON.stringify(read).slice(0, 400)).toBeUndefined();
      expect(products.products.length).toBeGreaterThan(0);
      expect(buys.media_buys).toHaveLength(1);
      expect(delivery.media_buy_deliveries).toHaveLength(1);
      expect(capabilities.compliance_testing.scenarios).toContain('win_share_cut');
      for (const read of reads) {
        // The scenario's name is listed in the capabilities; nothing else of it may appear.
        const text = JSON.stringify(read).replace('"win_share_cut"', '');
        expect(text).not.toContain('outbid-1');
        expect(text).not.toContain('0.123456');
        expect(text).not.toContain('win_share');
        expect(text).not.toContain('withheld');
      }
    });

    it('reset_state discards the cut, and a rebooked buy delivers normally', async () => {
      const plain = await firstDay(false);
      const cutRun = await firstDay(true);
      expect((await control(cutRun.token, 'reset_state', {})).success).toBe(true);
      expect((await clear(cutRun.token)).win_share_cuts).toEqual([]);
      await bookAuction(cutRun.token);
      expect((await advanceTo(cutRun.token, afterFirstDay)).success).toBe(true);
      expect(await delivered(cutRun.token)).toBe(plain.impressions);
      expect(await control(cutRun.token, 'simulation_truth', {})).not.toHaveProperty('win_share_cuts');
    });

    it('counts a cut as market content when the clock starts, and lets it start once cleared', async () => {
      const token = freshToken();
      expect((await cut(token)).success).toBe(true);
      const refused = await control(token, 'sandbox_clock', { operation: 'start', to: '2026-11-05T00:00:00Z' });
      expect(refused.success).toBe(false);
      expect(refused.error).toBe('INVALID_TRANSITION');
      expect(refused.error_detail).toContain('inventory-adserver holds your media buys, creatives or seeded products');
      expect(refused.error_detail).toContain('win share cut');
      expect((await clear(token)).success).toBe(true);
      const started = await control(token, 'sandbox_clock', { operation: 'start', to: '2026-11-05T00:00:00Z' });
      expect(started.success, JSON.stringify(started)).toBe(true);
    });

    it('keeps a cut on one tenant out of the other', async () => {
      const token = freshToken();
      await provision(token);
      expect((await cut(token)).success).toBe(true);
      const content = await clear(token, {}, 'inventory-content');
      expect(content).toMatchObject({ success: true, win_share_cuts: [] });
      expect(await control(token, 'simulation_truth', {}, 'inventory-content')).not.toHaveProperty('win_share_cuts');
      expect((await control(token, 'simulation_truth', {})).win_share_cuts).toHaveLength(1);
    });

    it('refuses malformed params with INVALID_PARAMS naming the field', async () => {
      const token = freshToken();
      await provision(token);
      const refusedWith = async (params: Record<string, unknown>) => {
        const refused = await control(token, 'win_share_cut', params);
        expect(refused.success, JSON.stringify(params)).toBe(false);
        expect(refused.error, JSON.stringify(params)).toBe('INVALID_PARAMS');
        return refused.error_detail as string;
      };
      const base = { operation: 'set', cut_id: 'outbid-1', win_share: 0.5, start_date: flightStartDate, end_date: flightEndDate };
      expect(await refusedWith({ operation: 'pause' })).toContain('operation');
      expect(await refusedWith({})).toContain('operation');
      expect(await refusedWith({ ...base, win_share: 1 })).toContain('win_share');
      expect(await refusedWith({ ...base, win_share: '0.5' })).toContain('win_share');
      expect(await refusedWith({ ...base, cut_id: 7 })).toContain('cut_id');
      expect(await refusedWith({ ...base, cut_id: 'Not Valid' })).toContain('cut_id');
      expect(await refusedWith({ ...base, start_date: '2026-02-30' })).toContain('start_date');
      expect(await refusedWith({ ...base, end_date: 20270101 })).toContain('end_date');
      expect(await refusedWith({ ...base, start_date: flightEndDate, end_date: flightStartDate })).toContain('start_date');
      expect(await refusedWith({ ...base, placement_ids: 'leaderboard' })).toContain('placement_ids');
      expect(await refusedWith({ ...base, property_ids: [3] })).toContain('property_ids');
      expect(await refusedWith({ ...base, region_ids: [] })).toContain('region_ids');
      expect(await refusedWith({ ...base, placement_ids: ['leaderboard', 'no_such_placement'] })).toContain('no_such_placement');
      expect(await refusedWith({ operation: 'clear', cut_id: 7 })).toContain('cut_id');
      expect((await control(token, 'simulation_truth', {}))).not.toHaveProperty('win_share_cuts');
    });

    it('refuses a param outside the allowed set, naming it, so a typo never widens a cut', async () => {
      const token = freshToken();
      await provision(token);
      await bookAuction(token);
      const base = { operation: 'set', cut_id: 'outbid-1', win_share: 0.5, start_date: flightStartDate, end_date: flightEndDate };
      const typo = await control(token, 'win_share_cut', { ...base, placement_id: ['leaderboard'] });
      expect(typo).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect(typo.error_detail).toContain('placement_id');
      const extra = await control(token, 'win_share_cut', { ...base, window: 3 });
      expect(extra).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect(extra.error_detail).toContain('window');
      // A key that belongs to the other operation is not allowed either.
      const crossed = await control(token, 'win_share_cut', { operation: 'clear', cut_id: 'outbid-1', win_share: 0.5 });
      expect(crossed).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect(crossed.error_detail).toContain('win_share');
      const misspelled = await control(token, 'win_share_cut', { operation: 'clear', cutid: 'outbid-1' });
      expect(misspelled).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect(misspelled.error_detail).toContain('cutid');
      expect(await control(token, 'simulation_truth', {})).not.toHaveProperty('win_share_cuts');
      // The same requests without the stray keys go through, and a clear that named a cut keeps it.
      expect((await cut(token)).success).toBe(true);
      expect((await control(token, 'win_share_cut', { operation: 'clear', cutid: 'outbid-1' })).success).toBe(false);
      expect((await control(token, 'simulation_truth', {})).win_share_cuts).toHaveLength(1);
    });

    it('refuses a start in the past and a changed duplicate with INVALID_TRANSITION, and treats an identical set as a retry', async () => {
      const token = freshToken();
      await provision(token);
      expect((await advanceTo(token, new Date(flightStart.getTime() + 3 * DAY_MS).toISOString())).success).toBe(true);
      const past = await cut(token);
      expect(past.success).toBe(false);
      expect(past.error).toBe('INVALID_TRANSITION');

      const later = new Date(flightStart.getTime() + 10 * DAY_MS).toISOString().slice(0, 10);
      const first = await cut(token, { start_date: later });
      expect(first.success, JSON.stringify(first)).toBe(true);
      const retry = await cut(token, { start_date: later });
      expect(retry).toMatchObject({ success: true, win_share_cut: first.win_share_cut, win_share_cuts: first.win_share_cuts });
      const changed = await cut(token, { start_date: later, win_share: 0.4 });
      expect(changed.success).toBe(false);
      expect(changed.error).toBe('INVALID_TRANSITION');
      expect((await control(token, 'simulation_truth', {})).win_share_cuts).toEqual([first.win_share_cut]);
    });

    it('treats an identical set after the clock passed its start_date as a retry that changes nothing', async () => {
      const token = freshToken();
      await provision(token);
      await bookAuction(token);
      const first = await cut(token);
      expect(first.success, JSON.stringify(first)).toBe(true);
      expect((await advanceTo(token, afterFirstDay)).success).toBe(true);
      const before = await control(token, 'simulation_truth', {});
      expect(before.win_share_cuts[0].withheld_impressions).toBeGreaterThan(0);
      const retry = await cut(token);
      expect(retry.success, JSON.stringify(retry)).toBe(true);
      expect(retry.win_share_cut).toEqual(before.win_share_cuts[0]);
      expect(retry.win_share_cuts).toEqual(before.win_share_cuts);
      expect(await control(token, 'simulation_truth', {})).toEqual(before);
    });

    it('clears a cut that has not started, and refuses one that has, keeping it', async () => {
      const token = freshToken();
      await provision(token);
      await bookAuction(token);
      expect((await cut(token)).success).toBe(true);
      expect((await cut(token, { cut_id: 'outbid-2', win_share: 0.9 })).win_share_cuts).toHaveLength(2);
      expect((await clear(token, { cut_id: 'outbid-2' })).win_share_cuts).toHaveLength(1);
      expect((await clear(token, { cut_id: 'never-set' })).success).toBe(true);

      expect((await advanceTo(token, afterFirstDay)).success).toBe(true);
      const refused = await clear(token, { cut_id: 'outbid-1' });
      expect(refused.success).toBe(false);
      expect(refused.error).toBe('INVALID_TRANSITION');
      const refusedAll = await clear(token);
      expect(refusedAll.error).toBe('INVALID_TRANSITION');
      expect((await control(token, 'simulation_truth', {})).win_share_cuts).toHaveLength(1);
    });
  });

  describe('conversion_cut on the inventory tenants', () => {
    const tenant = 'inventory-adserver';
    const FACTOR = 0.5;
    const flightStart = new Date(Date.parse(WALL_CLOCK.slice(0, 10)) + 2 * DAY_MS);
    const flightEnd = new Date(flightStart.getTime() + 30 * DAY_MS);
    const flightStartDate = flightStart.toISOString().slice(0, 10);
    const flightEndDate = flightEnd.toISOString().slice(0, 10);
    const afterFirstDay = new Date(flightStart.getTime() + DAY_MS).toISOString();
    const afterTenDays = new Date(flightStart.getTime() + 10 * DAY_MS).toISOString();
    let tokenCounter = 0;
    const freshToken = () => `demo-conversion-cut-t${++tokenCounter}-v1`;
    const control = (token: string, scenario: string, params: Record<string, unknown>, on = tenant, account: Record<string, unknown> = ACCOUNT) =>
      call(on, 'comply_test_controller', { scenario, account, params }, token);
    /** A `set` that leaves `delivery_types` to the caller's params, so the scenario's own default applies when it is not given. */
    const scopedCut = (token: string, params: Record<string, unknown> = {}, on = tenant) =>
      control(token, 'conversion_cut', { operation: 'set', cut_id: 'landing-1', conversion_factor: FACTOR, start_date: flightStartDate, end_date: flightEndDate, ...params }, on);
    /** A cut on every line, whatever its delivery type. */
    const cut = (token: string, params: Record<string, unknown> = {}, on = tenant) =>
      scopedCut(token, { delivery_types: BOTH_TYPES, ...params }, on);
    const clear = (token: string, params: Record<string, unknown> = {}, on = tenant) =>
      control(token, 'conversion_cut', { operation: 'clear', ...params }, on);
    const advanceTo = (token: string, to: string) => control(token, 'sandbox_clock', { operation: 'advance_time', to });
    let keyCounter = 0;
    /** The M2 buyer's auction line and guaranteed line, booked as one buy. */
    const bookBoth = async (token: string) => {
      const booked = await call(tenant, 'create_media_buy', {
        idempotency_key: `inventory-conversion-cut-${token}-${++keyCounter}`, account: ACCOUNT, brand: BRAND,
        start_time: flightStart.toISOString(), end_time: flightEnd.toISOString(),
        packages: [
          { product_id: 'ros_display_auction', pricing_option_id: 'ros_display_auction_cpm', budget: 6000, bid_price: 3 },
          { product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 3600, impressions: 400_000 },
        ],
      }, token);
      expect(booked.adcp_error, JSON.stringify(booked).slice(0, 400)).toBeUndefined();
      return booked;
    };
    const deliveryOf = async (token: string, mediaBuyId: string) => {
      const read = await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [mediaBuyId] }, token);
      expectCanonical('get_media_buy_delivery', read);
      return read.media_buy_deliveries[0] as Structured;
    };
    /** A fresh principal's two lines after `through`, with a cut from the first flight day when `withCut` is set. */
    const run = async (withCut: boolean, through = afterTenDays, factor = FACTOR) => {
      const token = freshToken();
      await provision(token);
      const booked = await bookBoth(token);
      if (withCut) expect((await cut(token, { conversion_factor: factor })).success).toBe(true);
      expect((await advanceTo(token, through)).success).toBe(true);
      const delivery = await deliveryOf(token, booked.media_buy_id);
      const truth = await control(token, 'simulation_truth', {});
      expect(truth.success, JSON.stringify(truth).slice(0, 400)).toBe(true);
      return { token, booked, delivery, truth };
    };
    const metrics = (row: Structured) => ({
      impressions: row.impressions, spend: row.spend, clicks: row.clicks, viewable_impressions: row.viewable_impressions,
    });
    const servedDaysOf = (delivery: Structured) => (delivery.daily_breakdown as Structured[]).filter(row => row.impressions > 0).length;
    /** The unrounded conversions a truth package's cells carry: what the package would convert with every cut applied but nothing rounded. */
    const cellConversions = (truth: Structured, productId: string) =>
      ((truth.packages as Structured[]).find(pkg => pkg.product_id === productId)!.cells as Structured[])
        .reduce((sum, cell) => sum + (cell.conversions as number), 0);
    const hasAtMostTwoDecimals = (value: number) => Math.round(value * 100) / 100 === value;
    /** A fresh principal's two lines after `through` with a cut set from `cutParams` (the scenario's own `delivery_types` default when it leaves that out), or no cut when undefined. */
    const runScoped = async (cutParams: Record<string, unknown> | undefined, through = afterTenDays) => {
      const token = freshToken();
      await provision(token);
      const booked = await bookBoth(token);
      if (cutParams) {
        const set = await scopedCut(token, cutParams);
        expect(set.success, JSON.stringify(set)).toBe(true);
      }
      expect((await advanceTo(token, through)).success).toBe(true);
      const delivery = await deliveryOf(token, booked.media_buy_id);
      const truth = await control(token, 'simulation_truth', {});
      expect(truth.success, JSON.stringify(truth).slice(0, 400)).toBe(true);
      const rowOf = (productId: string) => {
        const id = (truth.packages as Structured[]).find(pkg => pkg.product_id === productId)!.package_id;
        return (delivery.by_package as Structured[]).find(row => row.package_id === id)!;
      };
      return { token, delivery, truth, auction: rowOf('ros_display_auction'), guaranteed: rowOf('ros_display_guaranteed') };
    };
    const contentTenant = 'inventory-content';
    const podcastStart = '2027-01-01T00:00:00Z';
    const podcastEnd = '2027-02-01T00:00:00Z';
    /** A podcast sponsorship on the content tenant, whose season's products are all guaranteed. */
    const bookPodcast = async (token: string) => {
      const booked = await call(contentTenant, 'create_media_buy', {
        idempotency_key: `inventory-conversion-cut-content-${token}-${++keyCounter}`, account: ACCOUNT, brand: BRAND,
        start_time: podcastStart, end_time: podcastEnd,
        packages: [{ product_id: 'morning_brief_midroll', pricing_option_id: 'morning_brief_midroll_cpm', budget: 5000 }],
      }, token);
      expect(booked.adcp_error, JSON.stringify(booked).slice(0, 400)).toBeUndefined();
      return booked;
    };
    const contentRun = async (cutParams: Record<string, unknown> | undefined) => {
      const token = freshToken();
      await provision(token);
      const booked = await bookPodcast(token);
      if (cutParams) {
        const set = await control(token, 'conversion_cut', {
          operation: 'set', cut_id: 'landing-1', conversion_factor: FACTOR, start_date: '2027-01-01', end_date: '2027-03-15', ...cutParams,
        }, contentTenant);
        expect(set.success, JSON.stringify(set)).toBe(true);
      }
      expect((await control(token, 'sandbox_clock', { operation: 'advance_time', to: '2027-03-15T00:00:00Z' }, contentTenant)).success).toBe(true);
      const read = await call(contentTenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [booked.media_buy_id] }, token);
      expectCanonical('get_media_buy_delivery', read);
      const truth = await control(token, 'simulation_truth', {}, contentTenant);
      expect(truth.success, JSON.stringify(truth).slice(0, 400)).toBe(true);
      return { token, delivery: read.media_buy_deliveries[0] as Structured, truth };
    };

    it('is listed on both tenants and refuses a non-sandbox account', async () => {
      const token = freshToken();
      await provision(token);
      for (const on of ['inventory-adserver', 'inventory-content']) {
        const listed = await call(on, 'comply_test_controller', { scenario: 'list_scenarios', account: ACCOUNT }, token);
        expect(listed.scenarios).toContain('conversion_cut');
        const capabilities = await call(on, 'get_adcp_capabilities', {}, token);
        expect(capabilities.compliance_testing.scenarios).toContain('conversion_cut');
      }
      const refused = await control(token, 'conversion_cut', { operation: 'clear' }, tenant, { ...ACCOUNT, sandbox: false });
      expect(refused.success).toBe(false);
      expect(refused.error).toBe('FORBIDDEN');
    });

    it('scales the conversions of both lines to within the carried remainder, leaving other principals untouched', async () => {
      const control1 = await run(false);
      const cutRun = await run(true);
      const control2 = await run(false);
      const servedDays = servedDaysOf(cutRun.delivery);
      expect(servedDays).toBeGreaterThanOrEqual(10);

      const rows = (delivery: Structured) => delivery.by_package as Structured[];
      expect(rows(control1.delivery)).toHaveLength(2);
      expect(control2.delivery.by_package).toEqual(control1.delivery.by_package);
      expect(control2.delivery.totals).toEqual(control1.delivery.totals);
      for (let i = 0; i < 2; i++) {
        const plainRow = rows(control1.delivery)[i];
        const cutRow = rows(cutRun.delivery)[i];
        expect(plainRow.impressions).toBeGreaterThan(0);
        expect(metrics(cutRow)).toEqual(metrics(plainRow));
        // The cut records within half a conversion of its expected total; the control's per-day rounding moves its own total by at most half a conversion a day.
        expect(Math.abs(cutRow.conversions - FACTOR * plainRow.conversions)).toBeLessThanOrEqual(0.5 + 0.5 * FACTOR * servedDays);
        // The delivery a buyer reads is the market's own record of it.
        const truthRow = (cutRun.truth.packages as Structured[]).find(pkg => pkg.package_id === cutRow.package_id)!;
        expect(cutRow.conversions).toBe(truthRow.delivered.conversions);
      }
      expect(control1.delivery.totals.conversions).toBeGreaterThan(10);
      expect(cutRun.delivery.totals.conversions).toBeLessThan(control1.delivery.totals.conversions);
      expect(cutRun.delivery.totals).toMatchObject({
        impressions: control1.delivery.totals.impressions, spend: control1.delivery.totals.spend, clicks: control1.delivery.totals.clicks,
      });
    });

    it.each([0.05, 0.15, 0.25])('keeps a factor of %s on the auction line from rounding to nothing over 14 days', async factor => {
      const through = new Date(flightStart.getTime() + 14 * DAY_MS).toISOString();
      const plain = await run(false, through);
      const cutRun = await run(true, through, factor);
      const auction = (delivery: Structured, truth: Structured) => {
        const id = (truth.packages as Structured[]).find(pkg => pkg.product_id === 'ros_display_auction')!.package_id;
        return (delivery.by_package as Structured[]).find(row => row.package_id === id)!;
      };
      const plainRow = auction(plain.delivery, plain.truth);
      const cutRow = auction(cutRun.delivery, cutRun.truth);
      const expectedTotal = cellConversions(cutRun.truth, 'ros_display_auction');
      expect(expectedTotal).toBeCloseTo(factor * cellConversions(plain.truth, 'ros_display_auction'), 9);
      expect(expectedTotal).toBeGreaterThan(0.5);
      expect(Math.abs(cutRow.conversions - expectedTotal)).toBeLessThanOrEqual(0.5);
      expect(cutRow.conversions).toBeGreaterThan(0);
      expect(Math.abs(cutRow.conversions - factor * plainRow.conversions)).toBeLessThanOrEqual(0.5 + 0.5 * factor * servedDaysOf(cutRun.delivery));
      const truthRow = (cutRun.truth.packages as Structured[]).find(pkg => pkg.product_id === 'ros_display_auction')!;
      expect(cutRow.conversions).toBe(truthRow.delivered.conversions);
      expect(hasAtMostTwoDecimals(cutRun.truth.conversion_cuts[0].lost_conversions)).toBe(true);
      expect(cutRun.truth.conversion_cuts[0].lost_conversions).toBeGreaterThan(0);
    });

    it('reports the cut and what it removed on simulation_truth, and changes nothing else', async () => {
      const plain = await run(false);
      const cutRun = await run(true);
      expect(plain.truth).not.toHaveProperty('conversion_cuts');
      expect(cutRun.truth.conversion_cuts).toEqual([{
        cut_id: 'landing-1', conversion_factor: FACTOR, start_date: flightStartDate, end_date: flightEndDate, delivery_types: BOTH_TYPES,
        lost_conversions: cutRun.truth.conversion_cuts[0].lost_conversions,
      }]);
      const lost = cutRun.truth.conversion_cuts[0].lost_conversions as number;
      expect(lost).toBeGreaterThan(0);
      expect(hasAtMostTwoDecimals(lost)).toBe(true);
      // The cut removes the unrounded difference between what the lines would convert and what the cut leaves them.
      const unrounded = (truth: Structured) => cellConversions(truth, 'ros_display_auction') + cellConversions(truth, 'ros_display_guaranteed');
      expect(Math.abs(lost - (unrounded(plain.truth) - unrounded(cutRun.truth)))).toBeLessThanOrEqual(0.01 * 2 * servedDaysOf(cutRun.delivery));
      const { conversion_cuts: _cuts, packages: cutPackages, ...cutRest } = cutRun.truth;
      const { packages: plainPackages, ...plainRest } = plain.truth;
      expect(cutRest).toEqual(plainRest);
      // Only delivery differs between the two packages; the accounts are each principal's own.
      const undelivered = ({ account_id: _account, delivered: _delivered, cells: _cells, ...rest }: Structured) => rest;
      expect(cutPackages.map(undelivered)).toEqual(plainPackages.map(undelivered));
      for (let i = 0; i < 2; i++) {
        const { conversions: cutConversions, ...cutOthers } = cutPackages[i].delivered;
        const { conversions: _plainConversions, ...plainOthers } = plainPackages[i].delivered;
        expect(cutOthers).toEqual(plainOthers);
        // A package that rounds to nothing every day without the cut can still record a conversion with it: the carry pays out what the cut expects.
        expect(Math.abs(cutConversions - cutPackages[i].cells.reduce((sum: number, cell: Structured) => sum + cell.conversions, 0))).toBeLessThanOrEqual(0.5);
      }
      expect(JSON.stringify(cutRun.truth)).not.toContain('conversion_carry');
      expectCanonicalAll('comply_test_controller', cutRun.truth);
    });

    it('answers set and clear per the comply_test_controller schema', async () => {
      const token = freshToken();
      await provision(token);
      const set = await cut(token);
      expect(set.success, JSON.stringify(set)).toBe(true);
      expect(set.conversion_cut).toEqual({
        cut_id: 'landing-1', conversion_factor: FACTOR, start_date: flightStartDate, end_date: flightEndDate, delivery_types: BOTH_TYPES, lost_conversions: 0,
      });
      expect(set.conversion_cuts).toEqual([set.conversion_cut]);
      expect(set.message).toContain(`from ${flightStartDate} to ${flightEndDate}`);
      expectCanonicalAll('comply_test_controller', set);
      const cleared = await clear(token, { cut_id: 'landing-1' });
      expect(cleared).toMatchObject({ success: true, conversion_cuts: [] });
      expect(cleared).not.toHaveProperty('conversion_cut');
      expectCanonicalAll('comply_test_controller', cleared);
    });

    it('runs a cut with no end_date to the end of the season and stores it without one', async () => {
      const token = freshToken();
      await provision(token);
      const open = await control(token, 'conversion_cut', { operation: 'set', cut_id: 'landing-1', conversion_factor: FACTOR, start_date: flightStartDate });
      expect(open.success, JSON.stringify(open)).toBe(true);
      expect(open.conversion_cut).toEqual({
        cut_id: 'landing-1', conversion_factor: FACTOR, start_date: flightStartDate, delivery_types: ['non_guaranteed'], lost_conversions: 0,
      });
      expect(open.conversion_cut).not.toHaveProperty('end_date');
      expect(open.message).toContain('to the end of the season');
      expectCanonicalAll('comply_test_controller', open);
      expect((await control(token, 'simulation_truth', {})).conversion_cuts).toEqual([open.conversion_cut]);
    });

    it('never shows the cut on an AdCP read', async () => {
      const token = freshToken();
      await provision(token);
      const booked = await bookBoth(token);
      expect((await cut(token, { conversion_factor: 0.123456 })).success).toBe(true);
      expect((await advanceTo(token, afterFirstDay)).success).toBe(true);
      const reads = [
        await call(tenant, 'get_products', { buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters: { start_date: flightStartDate, end_date: flightEndDate } }, token),
        await call(tenant, 'get_media_buys', { account: ACCOUNT }, token),
        await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [booked.media_buy_id] }, token),
        await call(tenant, 'get_adcp_capabilities', {}, token),
      ];
      const [products, buys, delivery, capabilities] = reads;
      for (const read of reads) expect(read.adcp_error, JSON.stringify(read).slice(0, 400)).toBeUndefined();
      expect(products.products.length).toBeGreaterThan(0);
      expect(buys.media_buys).toHaveLength(1);
      expect(delivery.media_buy_deliveries).toHaveLength(1);
      expect(capabilities.compliance_testing.scenarios).toContain('conversion_cut');
      for (const read of reads) {
        // The scenario's name is listed in the capabilities; nothing else of it may appear.
        const text = JSON.stringify(read).replace('"conversion_cut"', '');
        expect(text).not.toContain('landing-1');
        expect(text).not.toContain('0.123456');
        expect(text).not.toContain('conversion_cut');
        expect(text).not.toContain('conversion_factor');
        expect(text).not.toContain('lost_conversions');
        expect(text).not.toContain('conversion_carry');
      }
    });

    it('reset_state discards the cut, and a rebooked buy delivers normally', async () => {
      const plain = await run(false);
      const cutRun = await run(true);
      expect((await control(cutRun.token, 'reset_state', {})).success).toBe(true);
      expect((await clear(cutRun.token)).conversion_cuts).toEqual([]);
      const rebooked = await bookBoth(cutRun.token);
      expect((await advanceTo(cutRun.token, afterTenDays)).success).toBe(true);
      expect((await deliveryOf(cutRun.token, rebooked.media_buy_id)).by_package).toEqual(plain.delivery.by_package);
      expect(await control(cutRun.token, 'simulation_truth', {})).not.toHaveProperty('conversion_cuts');
    });

    it('counts a cut as market content when the clock starts, and lets it start once cleared', async () => {
      const token = freshToken();
      expect((await cut(token)).success).toBe(true);
      const refused = await control(token, 'sandbox_clock', { operation: 'start', to: '2026-11-05T00:00:00Z' });
      expect(refused.success).toBe(false);
      expect(refused.error).toBe('INVALID_TRANSITION');
      expect(refused.error_detail).toContain('inventory-adserver holds your media buys, creatives or seeded products');
      expect(refused.error_detail).toContain('win share cut');
      expect(refused.error_detail).toContain('conversion cut');
      expect((await clear(token)).success).toBe(true);
      const started = await control(token, 'sandbox_clock', { operation: 'start', to: '2026-11-05T00:00:00Z' });
      expect(started.success, JSON.stringify(started)).toBe(true);
    });

    it('keeps a cut on one tenant out of the other', async () => {
      const token = freshToken();
      await provision(token);
      expect((await cut(token)).success).toBe(true);
      const content = await clear(token, {}, 'inventory-content');
      expect(content).toMatchObject({ success: true, conversion_cuts: [] });
      expect(await control(token, 'simulation_truth', {}, 'inventory-content')).not.toHaveProperty('conversion_cuts');
      expect((await control(token, 'simulation_truth', {})).conversion_cuts).toHaveLength(1);
    });

    it('refuses malformed params with INVALID_PARAMS naming the field', async () => {
      const token = freshToken();
      await provision(token);
      const refusedWith = async (params: Record<string, unknown>) => {
        const refused = await control(token, 'conversion_cut', params);
        expect(refused.success, JSON.stringify(params)).toBe(false);
        expect(refused.error, JSON.stringify(params)).toBe('INVALID_PARAMS');
        return refused.error_detail as string;
      };
      const base = { operation: 'set', cut_id: 'landing-1', conversion_factor: FACTOR, start_date: flightStartDate, end_date: flightEndDate };
      expect(await refusedWith({ operation: 'pause' })).toContain('operation');
      expect(await refusedWith({})).toContain('operation');
      expect(await refusedWith({ ...base, conversion_factor: 0 })).toContain('conversion_factor');
      expect(await refusedWith({ ...base, conversion_factor: 1.5 })).toContain('conversion_factor');
      expect(await refusedWith({ ...base, conversion_factor: '0.2' })).toContain('conversion_factor');
      expect(await refusedWith({ ...base, cut_id: 7 })).toContain('cut_id');
      expect(await refusedWith({ ...base, cut_id: 'Not Valid' })).toContain('cut_id');
      expect(await refusedWith({ ...base, start_date: '2026-02-30' })).toContain('start_date');
      expect(await refusedWith({ ...base, start_date: undefined })).toContain('start_date');
      expect(await refusedWith({ ...base, end_date: 20270101 })).toContain('end_date');
      expect(await refusedWith({ ...base, end_date: null })).toContain('end_date');
      expect(await refusedWith({ ...base, start_date: flightEndDate, end_date: flightStartDate })).toContain('start_date');
      expect(await refusedWith({ operation: 'clear', cut_id: 7 })).toContain('cut_id');
      expect((await control(token, 'simulation_truth', {}))).not.toHaveProperty('conversion_cuts');
    });

    it('refuses a param outside the allowed set, naming it, scope ids included', async () => {
      const token = freshToken();
      await provision(token);
      await bookBoth(token);
      const base = { operation: 'set', cut_id: 'landing-1', conversion_factor: FACTOR, start_date: flightStartDate, end_date: flightEndDate };
      for (const stray of [
        { placement_ids: ['leaderboard'] }, { property_ids: ['pinnacle_news'] }, { region_ids: [] }, { window: 3 }, { win_share: 0.5 },
      ]) {
        const refused = await control(token, 'conversion_cut', { ...base, ...stray });
        expect(refused, JSON.stringify(stray)).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
        expect(refused.error_detail).toContain(Object.keys(stray)[0]);
      }
      // A key that belongs to the other operation is not allowed either.
      const crossed = await control(token, 'conversion_cut', { operation: 'clear', cut_id: 'landing-1', conversion_factor: FACTOR });
      expect(crossed).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect(crossed.error_detail).toContain('conversion_factor');
      const misspelled = await control(token, 'conversion_cut', { operation: 'clear', cutid: 'landing-1' });
      expect(misspelled).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect(misspelled.error_detail).toContain('cutid');
      expect(await control(token, 'simulation_truth', {})).not.toHaveProperty('conversion_cuts');
      // The same requests without the stray keys go through, and a clear that named a cut keeps it.
      expect((await cut(token)).success).toBe(true);
      expect((await control(token, 'conversion_cut', { operation: 'clear', cutid: 'landing-1' })).success).toBe(false);
      expect((await control(token, 'simulation_truth', {})).conversion_cuts).toHaveLength(1);
    });

    it('refuses a start in the past and a changed duplicate with INVALID_TRANSITION, and treats an identical set as a retry', async () => {
      const token = freshToken();
      await provision(token);
      expect((await advanceTo(token, new Date(flightStart.getTime() + 3 * DAY_MS).toISOString())).success).toBe(true);
      const past = await cut(token);
      expect(past.success).toBe(false);
      expect(past.error).toBe('INVALID_TRANSITION');

      const later = new Date(flightStart.getTime() + 10 * DAY_MS).toISOString().slice(0, 10);
      const first = await cut(token, { start_date: later });
      expect(first.success, JSON.stringify(first)).toBe(true);
      const retry = await cut(token, { start_date: later });
      expect(retry).toMatchObject({ success: true, conversion_cut: first.conversion_cut, conversion_cuts: first.conversion_cuts });
      const changed = await cut(token, { start_date: later, conversion_factor: 0.4 });
      expect(changed.success).toBe(false);
      expect(changed.error).toBe('INVALID_TRANSITION');
      // An omitted end_date and an explicit one are different params.
      const open = await control(token, 'conversion_cut', { operation: 'set', cut_id: 'landing-1', conversion_factor: FACTOR, start_date: later });
      expect(open.success).toBe(false);
      expect(open.error).toBe('INVALID_TRANSITION');
      expect((await control(token, 'simulation_truth', {})).conversion_cuts).toEqual([first.conversion_cut]);
    });

    it('treats an identical set after the clock passed its start_date as a retry that changes nothing', async () => {
      const token = freshToken();
      await provision(token);
      await bookBoth(token);
      const first = await cut(token);
      expect(first.success, JSON.stringify(first)).toBe(true);
      expect((await advanceTo(token, afterFirstDay)).success).toBe(true);
      const before = await control(token, 'simulation_truth', {});
      expect(before.conversion_cuts[0].lost_conversions).toBeGreaterThan(0);
      const retry = await cut(token);
      expect(retry.success, JSON.stringify(retry)).toBe(true);
      expect(retry.conversion_cut).toEqual(before.conversion_cuts[0]);
      expect(retry.conversion_cuts).toEqual(before.conversion_cuts);
      expect(await control(token, 'simulation_truth', {})).toEqual(before);
    });

    it('clears a cut that has not started, and refuses one that has, keeping it', async () => {
      const token = freshToken();
      await provision(token);
      await bookBoth(token);
      expect((await cut(token)).success).toBe(true);
      expect((await cut(token, { cut_id: 'landing-2', conversion_factor: 0.9 })).conversion_cuts).toHaveLength(2);
      expect((await clear(token, { cut_id: 'landing-2' })).conversion_cuts).toHaveLength(1);
      expect((await clear(token, { cut_id: 'never-set' })).success).toBe(true);

      expect((await advanceTo(token, afterFirstDay)).success).toBe(true);
      const refused = await clear(token, { cut_id: 'landing-1' });
      expect(refused.success).toBe(false);
      expect(refused.error).toBe('INVALID_TRANSITION');
      const refusedAll = await clear(token);
      expect(refusedAll.error).toBe('INVALID_TRANSITION');
      expect((await control(token, 'simulation_truth', {})).conversion_cuts).toHaveLength(1);
    });

    describe('delivery_types', () => {
      const bad: Array<[string, unknown]> = [
        ['a string', 'guaranteed'], ['null', null], ['an empty array', []], ['an unknown type', ['auction']],
        ['a repeated type', ['guaranteed', 'guaranteed']], ['a known and an unknown type', ['non_guaranteed', 'auction']],
        ['a capitalised type', ['Guaranteed']], ['an object', {}], ['a non-string entry', [1]],
      ];

      it('defaults to the auction lines, echoing non_guaranteed in the reply, the list and the truth readout', async () => {
        const token = freshToken();
        await provision(token);
        const set = await scopedCut(token);
        expect(set.success, JSON.stringify(set)).toBe(true);
        expect(set.conversion_cut.delivery_types).toEqual(['non_guaranteed']);
        expect(set.conversion_cuts[0].delivery_types).toEqual(['non_guaranteed']);
        expect(set.message).toContain('non_guaranteed lines');
        expectCanonicalAll('comply_test_controller', set);
        const truth = await control(token, 'simulation_truth', {});
        expect(truth.conversion_cuts).toEqual([set.conversion_cut]);
        expect(truth.conversion_cuts[0].delivery_types).toEqual(['non_guaranteed']);
      });

      it.each([
        [['guaranteed']], [['non_guaranteed', 'guaranteed']], [['guaranteed', 'non_guaranteed']],
      ])('stores %j and echoes it in the order given', async types => {
        const token = freshToken();
        await provision(token);
        const set = await scopedCut(token, { delivery_types: types });
        expect(set.success, JSON.stringify(set)).toBe(true);
        expect(set.conversion_cut.delivery_types).toEqual(types);
        expect(set.message).toContain(`${types.join(' and ')} lines`);
        expectCanonicalAll('comply_test_controller', set);
        expect((await control(token, 'simulation_truth', {})).conversion_cuts[0].delivery_types).toEqual(types);
      });

      it.each(bad)('refuses %s with INVALID_PARAMS and stores nothing', async (_label, value) => {
        const token = freshToken();
        await provision(token);
        const refused = await scopedCut(token, { delivery_types: value });
        expect(refused).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
        expect(refused.error_detail).toContain('delivery_types');
        expect(await control(token, 'simulation_truth', {})).not.toHaveProperty('conversion_cuts');
      });

      it('refuses delivery_types on a clear, keeping the cut', async () => {
        const token = freshToken();
        await provision(token);
        expect((await scopedCut(token)).success).toBe(true);
        const refused = await clear(token, { cut_id: 'landing-1', delivery_types: ['non_guaranteed'] });
        expect(refused).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
        expect(refused.error_detail).toContain('delivery_types');
        expect((await control(token, 'simulation_truth', {})).conversion_cuts).toHaveLength(1);
      });

      it('still refuses a non-sandbox account with FORBIDDEN', async () => {
        const token = freshToken();
        await provision(token);
        const refused = await control(
          token, 'conversion_cut',
          { operation: 'set', cut_id: 'landing-1', conversion_factor: FACTOR, start_date: flightStartDate, delivery_types: ['guaranteed'] },
          tenant, { ...ACCOUNT, sandbox: false },
        );
        expect(refused).toMatchObject({ success: false, error: 'FORBIDDEN' });
      });

      it('treats an omitted delivery_types and an explicit non_guaranteed as the same retry, in any order, and locks a different scope', async () => {
        const token = freshToken();
        await provision(token);
        const first = await scopedCut(token);
        expect(first.success, JSON.stringify(first)).toBe(true);
        const explicit = await scopedCut(token, { delivery_types: ['non_guaranteed'] });
        expect(explicit).toMatchObject({ success: true, conversion_cut: first.conversion_cut });
        const other = await scopedCut(token, { delivery_types: ['guaranteed'] });
        expect(other).toMatchObject({ success: false, error: 'INVALID_TRANSITION' });

        const both = await scopedCut(token, { cut_id: 'landing-2', delivery_types: ['guaranteed', 'non_guaranteed'] });
        expect(both.success, JSON.stringify(both)).toBe(true);
        const reordered = await scopedCut(token, { cut_id: 'landing-2', delivery_types: ['non_guaranteed', 'guaranteed'] });
        expect(reordered.success, JSON.stringify(reordered)).toBe(true);
        // The stored cut keeps the order of the request that made it.
        expect(reordered.conversion_cut.delivery_types).toEqual(['guaranteed', 'non_guaranteed']);
      });

      // The guaranteed line converts under half a conversion a day, so the control records none of them while a
      // cut's carried remainder can pay one out: the scope tests compare the unrounded cell conversions, which
      // the cut scales exactly, and the delivered record, which stays within the carry of them.
      const expectHit = (cutRun: Awaited<ReturnType<typeof runScoped>>, plain: Awaited<ReturnType<typeof runScoped>>, productId: string, row: Structured) => {
        const expected = cellConversions(plain.truth, productId);
        expect(expected).toBeGreaterThan(1);
        expect(cellConversions(cutRun.truth, productId)).toBeCloseTo(FACTOR * expected, 9);
        expect(Math.abs(row.conversions - FACTOR * expected)).toBeLessThanOrEqual(0.5);
        expect(metrics(row)).toEqual(metrics(plain.delivery.by_package.find((other: Structured) => other.package_id === row.package_id)));
      };
      const expectUntouched = (cutRun: Awaited<ReturnType<typeof runScoped>>, plain: Awaited<ReturnType<typeof runScoped>>, productId: string, row: Structured) => {
        expect(cellConversions(cutRun.truth, productId)).toBe(cellConversions(plain.truth, productId));
        expect(row).toEqual(plain.delivery.by_package.find((other: Structured) => other.package_id === row.package_id));
      };

      it('cuts the auction line only by default, leaving the guaranteed line as an untouched principal reads it', async () => {
        const plain = await runScoped(undefined);
        const cutRun = await runScoped({});
        expect(cutRun.auction.conversions).toBeLessThan(plain.auction.conversions);
        expectHit(cutRun, plain, 'ros_display_auction', cutRun.auction);
        expectUntouched(cutRun, plain, 'ros_display_guaranteed', cutRun.guaranteed);
        expect(cutRun.delivery.totals.conversions).toBe(cutRun.auction.conversions + cutRun.guaranteed.conversions);
        const lost = cutRun.truth.conversion_cuts[0].lost_conversions as number;
        const expectedLoss = cellConversions(plain.truth, 'ros_display_auction') - cellConversions(cutRun.truth, 'ros_display_auction');
        expect(lost).toBeGreaterThan(0);
        expect(Math.abs(lost - expectedLoss)).toBeLessThanOrEqual(0.01 * servedDaysOf(cutRun.delivery));
      });

      it('cuts the guaranteed line only when it lists guaranteed', async () => {
        const plain = await runScoped(undefined);
        const cutRun = await runScoped({ delivery_types: ['guaranteed'] });
        expectHit(cutRun, plain, 'ros_display_guaranteed', cutRun.guaranteed);
        expectUntouched(cutRun, plain, 'ros_display_auction', cutRun.auction);
        const lost = cutRun.truth.conversion_cuts[0].lost_conversions as number;
        const expectedLoss = cellConversions(plain.truth, 'ros_display_guaranteed') - cellConversions(cutRun.truth, 'ros_display_guaranteed');
        expect(lost).toBeGreaterThan(0);
        expect(Math.abs(lost - expectedLoss)).toBeLessThanOrEqual(0.01 * servedDaysOf(cutRun.delivery));
      });

      it('cuts both lines when it lists both', async () => {
        const plain = await runScoped(undefined);
        const cutRun = await runScoped({ delivery_types: ['non_guaranteed', 'guaranteed'] });
        expectHit(cutRun, plain, 'ros_display_auction', cutRun.auction);
        expectHit(cutRun, plain, 'ros_display_guaranteed', cutRun.guaranteed);
      });

      it('applies two overlapping cuts of different scopes to each line separately', async () => {
        const token = freshToken();
        await provision(token);
        const booked = await bookBoth(token);
        expect((await scopedCut(token, { cut_id: 'landing-1', delivery_types: ['non_guaranteed'] })).success).toBe(true);
        expect((await scopedCut(token, { cut_id: 'landing-2', delivery_types: ['non_guaranteed', 'guaranteed'], conversion_factor: 0.8 })).success).toBe(true);
        expect((await advanceTo(token, afterTenDays)).success).toBe(true);
        const truth = await control(token, 'simulation_truth', {});
        const plain = await runScoped(undefined);
        const byId = Object.fromEntries((truth.conversion_cuts as Structured[]).map(entry => [entry.cut_id, entry.lost_conversions as number]));
        const unrounded = (productId: string) => cellConversions(truth, productId);
        const removed = (productId: string) => cellConversions(plain.truth, productId) - unrounded(productId);
        // The guaranteed line meets only the second cut; the auction line meets both.
        expect(unrounded('ros_display_guaranteed')).toBeCloseTo(0.8 * cellConversions(plain.truth, 'ros_display_guaranteed'), 6);
        expect(unrounded('ros_display_auction')).toBeCloseTo(0.4 * cellConversions(plain.truth, 'ros_display_auction'), 6);
        const days = servedDaysOf(await deliveryOf(token, booked.media_buy_id));
        expect(Math.abs(byId['landing-1'] + byId['landing-2'] - removed('ros_display_auction') - removed('ros_display_guaranteed'))).toBeLessThanOrEqual(0.01 * 2 * days);
      });

      it('never shows the scope on an AdCP read', async () => {
        const token = freshToken();
        await provision(token);
        const booked = await bookBoth(token);
        expect((await scopedCut(token, { delivery_types: ['guaranteed'] })).success).toBe(true);
        expect((await advanceTo(token, afterFirstDay)).success).toBe(true);
        const reads = [
          await call(tenant, 'get_media_buys', { account: ACCOUNT }, token),
          await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [booked.media_buy_id] }, token),
        ];
        for (const read of reads) {
          const text = JSON.stringify(read);
          expect(text).not.toContain('delivery_types');
          expect(text).not.toContain('conversion_cut');
          expect(text).not.toContain('landing-1');
        }
      });

      describe('on the content tenant, whose season\'s products are all guaranteed', () => {
        it('hits nothing by default, yet the cut shows in the truth readout with nothing lost, and still blocks the clock start', async () => {
          const plain = await contentRun(undefined);
          const cutRun = await contentRun({});
          expect(cellConversions(plain.truth, 'morning_brief_midroll')).toBeGreaterThan(0);
          expect(cellConversions(cutRun.truth, 'morning_brief_midroll')).toBe(cellConversions(plain.truth, 'morning_brief_midroll'));
          expect(cutRun.delivery.by_package).toEqual(plain.delivery.by_package);
          expect(cutRun.delivery.totals).toEqual(plain.delivery.totals);
          expect(cutRun.delivery.daily_breakdown).toEqual(plain.delivery.daily_breakdown);
          expect(cutRun.truth.conversion_cuts).toEqual([{
            cut_id: 'landing-1', conversion_factor: FACTOR, start_date: '2027-01-01', end_date: '2027-03-15',
            delivery_types: ['non_guaranteed'], lost_conversions: 0,
          }]);
          expectCanonicalAll('comply_test_controller', cutRun.truth);

          const token = freshToken();
          const set = await control(token, 'conversion_cut', {
            operation: 'set', cut_id: 'landing-1', conversion_factor: FACTOR, start_date: '2027-01-01',
          }, contentTenant);
          expect(set.success, JSON.stringify(set)).toBe(true);
          const refused = await control(token, 'sandbox_clock', { operation: 'start', to: '2026-11-05T00:00:00Z' }, contentTenant);
          expect(refused).toMatchObject({ success: false, error: 'INVALID_TRANSITION' });
          expect(refused.error_detail).toContain('conversion cut');
        });

        it('hits the lines when it lists guaranteed', async () => {
          const plain = await contentRun(undefined);
          const cutRun = await contentRun({ delivery_types: ['guaranteed'] });
          const expected = cellConversions(plain.truth, 'morning_brief_midroll');
          expect(expected).toBeGreaterThan(0);
          expect(cellConversions(cutRun.truth, 'morning_brief_midroll')).toBeCloseTo(FACTOR * expected, 9);
          expect(cutRun.delivery.totals.impressions).toBe(plain.delivery.totals.impressions);
          expect(cutRun.truth.conversion_cuts[0].lost_conversions).toBeGreaterThan(0);
        });
      });
    });

    it('refuses an eleventh cut with INVALID_PARAMS', async () => {
      const token = freshToken();
      await provision(token);
      for (let index = 0; index < 10; index++) {
        const set = await cut(token, { cut_id: `landing-${index}` });
        expect(set.success, JSON.stringify(set)).toBe(true);
      }
      const eleventh = await cut(token, { cut_id: 'landing-10' });
      expect(eleventh).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect((await control(token, 'simulation_truth', {})).conversion_cuts).toHaveLength(10);
    });
  });

  describe('reporting_gap on the inventory tenants', () => {
    const tenant = 'inventory-adserver';
    const flightStart = new Date(Date.parse(WALL_CLOCK.slice(0, 10)) + 2 * DAY_MS);
    const flightEnd = new Date(flightStart.getTime() + 30 * DAY_MS);
    const dayOfFlight = (index: number) => new Date(flightStart.getTime() + index * DAY_MS);
    const dateOfFlight = (index: number) => dayOfFlight(index).toISOString().slice(0, 10);
    /** A three-day gap on flight days 4 to 6. */
    const GAP_START = dateOfFlight(4);
    const GAP_END = dateOfFlight(6);
    let tokenCounter = 0;
    const freshToken = () => `demo-reporting-gap-t${++tokenCounter}-v1`;
    const control = (token: string, scenario: string, params: Record<string, unknown>, on = tenant, account: Record<string, unknown> = ACCOUNT) =>
      call(on, 'comply_test_controller', { scenario, account, params }, token);
    /** A `set` that leaves `delivery_types` to the caller's params, so the scenario's own default applies when it is not given. */
    const scopedGap = (token: string, params: Record<string, unknown> = {}, on = tenant) =>
      control(token, 'reporting_gap', { operation: 'set', gap_id: 'outage-1', start_date: GAP_START, end_date: GAP_END, ...params }, on);
    /** A gap on every line, whatever its delivery type. */
    const gap = (token: string, params: Record<string, unknown> = {}, on = tenant) =>
      scopedGap(token, { delivery_types: BOTH_TYPES, ...params }, on);
    const clear = (token: string, params: Record<string, unknown> = {}, on = tenant) =>
      control(token, 'reporting_gap', { operation: 'clear', ...params }, on);
    const advanceTo = (token: string, to: string) => control(token, 'sandbox_clock', { operation: 'advance_time', to });
    const advanceToFlightDay = (token: string, index: number) => advanceTo(token, dayOfFlight(index).toISOString());
    let keyCounter = 0;
    /** The M2 buyer's auction line and guaranteed line, booked as one buy. */
    const bookBoth = async (token: string) => {
      const booked = await call(tenant, 'create_media_buy', {
        idempotency_key: `inventory-reporting-gap-${token}-${++keyCounter}`, account: ACCOUNT, brand: BRAND,
        start_time: flightStart.toISOString(), end_time: flightEnd.toISOString(),
        packages: [
          { product_id: 'ros_display_auction', pricing_option_id: 'ros_display_auction_cpm', budget: 6000, bid_price: 3 },
          { product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 3600, impressions: 400_000 },
        ],
      }, token);
      expect(booked.adcp_error, JSON.stringify(booked).slice(0, 400)).toBeUndefined();
      return booked;
    };
    const deliveryOf = async (token: string, mediaBuyId: string) => {
      const read = await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [mediaBuyId] }, token);
      expectCanonical('get_media_buy_delivery', read);
      return read.media_buy_deliveries[0] as Structured;
    };
    /** What a gap changes in a read; `reporting_period.end` and `status` keep moving with the clock. */
    const reported = (delivery: Structured) => ({
      by_package: delivery.by_package, totals: delivery.totals, daily_breakdown: delivery.daily_breakdown,
    });
    const truthPackages = async (token: string) => {
      const truth = await control(token, 'simulation_truth', {});
      expect(truth.success, JSON.stringify(truth).slice(0, 400)).toBe(true);
      return (truth.packages as Structured[]).map(({ account_id: _account, ...rest }) => rest);
    };
    const principalWithBuy = async () => {
      const token = freshToken();
      await provision(token);
      const booked = await bookBoth(token);
      return { token, mediaBuyId: booked.media_buy_id as string };
    };
    /** A fresh principal's two lines read at flight day `through`, with a gap from flight day 4 when `withGap` is set. */
    const run = async (withGap: boolean, through = 10) => {
      const { token, mediaBuyId } = await principalWithBuy();
      if (withGap) expect((await gap(token)).success).toBe(true);
      expect((await advanceToFlightDay(token, through)).success).toBe(true);
      const delivery = await deliveryOf(token, mediaBuyId);
      const truth = await control(token, 'simulation_truth', {});
      expect(truth.success, JSON.stringify(truth).slice(0, 400)).toBe(true);
      return { token, mediaBuyId, delivery, truth };
    };

    it('is listed on both tenants and refuses a non-sandbox account', async () => {
      const token = freshToken();
      await provision(token);
      for (const on of ['inventory-adserver', 'inventory-content']) {
        const listed = await call(on, 'comply_test_controller', { scenario: 'list_scenarios', account: ACCOUNT }, token);
        expect(listed.scenarios).toContain('reporting_gap');
        const capabilities = await call(on, 'get_adcp_capabilities', {}, token);
        expect(capabilities.compliance_testing.scenarios).toContain('reporting_gap');
      }
      const refused = await control(token, 'reporting_gap', { operation: 'clear' }, tenant, { ...ACCOUNT, sandbox: false });
      expect(refused.success).toBe(false);
      expect(refused.error).toBe('FORBIDDEN');
    });

    it('freezes the reports on the gap days, then backfills them in full, while an untouched principal reads normally', async () => {
      const gapped = await principalWithBuy();
      const untouched = await principalWithBuy();
      expect((await gap(gapped.token)).success).toBe(true);

      let beforeGap: Structured | undefined;
      let truthBefore: Structured[] | undefined;
      for (let index = 1; index <= 8; index++) {
        for (const who of [gapped, untouched]) expect((await advanceToFlightDay(who.token, index)).success).toBe(true);
        const mine = reported(await deliveryOf(gapped.token, gapped.mediaBuyId));
        const theirs = reported(await deliveryOf(untouched.token, untouched.mediaBuyId));
        const rows = mine.by_package as Structured[];
        const rowImpressions = rows.reduce((sum, row) => sum + row.impressions, 0);
        const dailyImpressions = (mine.daily_breakdown as Structured[]).reduce((sum, row) => sum + row.impressions, 0);
        expect(dailyImpressions, `flight day ${index}`).toBe(rowImpressions);
        expect(mine.totals.impressions).toBe(rowImpressions);

        if (index <= 3) {
          expect(mine, `flight day ${index}`).toEqual(theirs);
          if (index === 3) {
            beforeGap = mine;
            truthBefore = await truthPackages(gapped.token);
            expect(rowImpressions).toBeGreaterThan(0);
          }
        } else if (index <= 6) {
          // The days the gap covers: the report holds at what the day before it showed, and delivery goes on.
          expect(mine, `flight day ${index}`).toEqual(beforeGap);
          expect(theirs.totals.impressions, `flight day ${index}`).toBeGreaterThan((beforeGap as Structured).totals.impressions);
          const truthNow = await truthPackages(gapped.token);
          expect(truthNow).toEqual(await truthPackages(untouched.token));
          for (let i = 0; i < truthNow.length; i++) {
            expect(truthNow[i].delivered.impressions).toBeGreaterThan((truthBefore as Structured[])[i].delivered.impressions);
          }
          truthBefore = truthNow;
        } else {
          // The first report after the gap carries every held day, as an untouched principal's does.
          expect(mine, `flight day ${index}`).toEqual(theirs);
        }
      }
    });

    it('leaves an untouched principal identical to a run with no gap anywhere', async () => {
      const first = await run(false);
      const gapRun = await run(true);
      const second = await run(false);
      expect(reported(second.delivery)).toEqual(reported(first.delivery));
      expect(second.truth.packages.map(({ account_id: _a, ...rest }: Structured) => rest))
        .toEqual(first.truth.packages.map(({ account_id: _a, ...rest }: Structured) => rest));
      // Past the gap the gapped principal reads what the others do.
      expect(reported(gapRun.delivery)).toEqual(reported(first.delivery));
    });

    it('reports the gap on simulation_truth, and changes nothing else', async () => {
      const plain = await run(false, 5);
      const gapRun = await run(true, 5);
      expect(plain.truth).not.toHaveProperty('reporting_gaps');
      expect(gapRun.truth.reporting_gaps).toEqual([{ gap_id: 'outage-1', start_date: GAP_START, end_date: GAP_END, delivery_types: BOTH_TYPES }]);
      const { reporting_gaps: _gaps, packages: gapPackages, ...gapRest } = gapRun.truth;
      const { packages: plainPackages, ...plainRest } = plain.truth;
      expect(gapRest).toEqual(plainRest);
      const withoutAccount = ({ account_id: _account, ...rest }: Structured) => rest;
      expect(gapPackages.map(withoutAccount)).toEqual(plainPackages.map(withoutAccount));
      // The read is behind the truth while the gap holds.
      expect(gapRun.delivery.totals.impressions).toBeLessThan(plain.delivery.totals.impressions);
      expectCanonicalAll('comply_test_controller', gapRun.truth);
    });

    it('answers set and clear per the comply_test_controller schema', async () => {
      const token = freshToken();
      await provision(token);
      const set = await gap(token);
      expect(set.success, JSON.stringify(set)).toBe(true);
      expect(set.reporting_gap).toEqual({ gap_id: 'outage-1', start_date: GAP_START, end_date: GAP_END, delivery_types: BOTH_TYPES });
      expect(set.reporting_gaps).toEqual([set.reporting_gap]);
      expect(set.message).toContain(`${GAP_START} to ${GAP_END}`);
      expectCanonicalAll('comply_test_controller', set);
      const cleared = await clear(token, { gap_id: 'outage-1' });
      expect(cleared).toMatchObject({ success: true, reporting_gaps: [] });
      expect(cleared).not.toHaveProperty('reporting_gap');
      expectCanonicalAll('comply_test_controller', cleared);
    });

    it('never shows the gap on an AdCP read', async () => {
      const { token, mediaBuyId } = await principalWithBuy();
      expect((await gap(token, { gap_id: 'outage-seven' })).success).toBe(true);
      expect((await advanceToFlightDay(token, 5)).success).toBe(true);
      const reads = [
        await call(tenant, 'get_products', { buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters: { start_date: dateOfFlight(0), end_date: dateOfFlight(30) } }, token),
        await call(tenant, 'get_media_buys', { account: ACCOUNT }, token),
        await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [mediaBuyId] }, token),
        await call(tenant, 'get_adcp_capabilities', {}, token),
      ];
      const [products, buys, delivery, capabilities] = reads;
      for (const read of reads) expect(read.adcp_error, JSON.stringify(read).slice(0, 400)).toBeUndefined();
      expect(products.products.length).toBeGreaterThan(0);
      expect(buys.media_buys).toHaveLength(1);
      expect(delivery.media_buy_deliveries).toHaveLength(1);
      expect(capabilities.compliance_testing.scenarios).toContain('reporting_gap');
      for (const read of reads) {
        // The scenario's name is listed in the capabilities; nothing else of it may appear.
        const text = JSON.stringify(read).replace('"reporting_gap"', '');
        expect(text).not.toContain('outage-seven');
        expect(text).not.toContain('reporting_gap');
        expect(text).not.toContain('gap_id');
      }
    });

    it('reset_state discards the gap, and a rebooked buy reports normally', async () => {
      const plain = await run(false, 5);
      const gapRun = await run(true, 5);
      expect(gapRun.delivery.totals.impressions).toBeLessThan(plain.delivery.totals.impressions);
      expect((await control(gapRun.token, 'reset_state', {})).success).toBe(true);
      expect((await clear(gapRun.token)).reporting_gaps).toEqual([]);
      const rebooked = await bookBoth(gapRun.token);
      expect((await advanceToFlightDay(gapRun.token, 5)).success).toBe(true);
      expect(reported(await deliveryOf(gapRun.token, rebooked.media_buy_id))).toEqual(reported(plain.delivery));
      expect(await control(gapRun.token, 'simulation_truth', {})).not.toHaveProperty('reporting_gaps');
    });

    it('counts a gap as market content when the clock starts, and lets it start once cleared', async () => {
      const token = freshToken();
      expect((await gap(token)).success).toBe(true);
      const refused = await control(token, 'sandbox_clock', { operation: 'start', to: '2026-11-05T00:00:00Z' });
      expect(refused.success).toBe(false);
      expect(refused.error).toBe('INVALID_TRANSITION');
      expect(refused.error_detail).toContain('inventory-adserver holds your media buys, creatives or seeded products');
      expect(refused.error_detail).toContain('win share cut');
      expect(refused.error_detail).toContain('reporting gap');
      expect((await clear(token)).success).toBe(true);
      const started = await control(token, 'sandbox_clock', { operation: 'start', to: '2026-11-05T00:00:00Z' });
      expect(started.success, JSON.stringify(started)).toBe(true);
    });

    it('keeps a gap on one tenant out of the other', async () => {
      const token = freshToken();
      await provision(token);
      expect((await gap(token)).success).toBe(true);
      const content = await clear(token, {}, 'inventory-content');
      expect(content).toMatchObject({ success: true, reporting_gaps: [] });
      expect(await control(token, 'simulation_truth', {}, 'inventory-content')).not.toHaveProperty('reporting_gaps');
      expect((await control(token, 'simulation_truth', {})).reporting_gaps).toHaveLength(1);
    });

    it('refuses malformed params with INVALID_PARAMS naming the field', async () => {
      const token = freshToken();
      await provision(token);
      const refusedWith = async (params: Record<string, unknown>) => {
        const refused = await control(token, 'reporting_gap', params);
        expect(refused.success, JSON.stringify(params)).toBe(false);
        expect(refused.error, JSON.stringify(params)).toBe('INVALID_PARAMS');
        return refused.error_detail as string;
      };
      const base = { operation: 'set', gap_id: 'outage-1', start_date: GAP_START, end_date: GAP_END };
      expect(await refusedWith({ operation: 'pause' })).toContain('operation');
      expect(await refusedWith({})).toContain('operation');
      expect(await refusedWith({ ...base, gap_id: 7 })).toContain('gap_id');
      expect(await refusedWith({ ...base, gap_id: 'Not Valid' })).toContain('gap_id');
      expect(await refusedWith({ ...base, end_date: undefined })).toContain('end_date');
      expect(await refusedWith({ ...base, end_date: null })).toContain('end_date');
      expect(await refusedWith({ ...base, end_date: 20270101 })).toContain('end_date');
      expect(await refusedWith({ ...base, start_date: undefined })).toContain('start_date');
      expect(await refusedWith({ ...base, start_date: 20270101 })).toContain('start_date');
      expect(await refusedWith({ ...base, start_date: '2026-02-30' })).toContain('start_date');
      expect(await refusedWith({ ...base, end_date: '2026-13-01' })).toContain('end_date');
      expect(await refusedWith({ ...base, start_date: GAP_END, end_date: GAP_START })).toContain('start_date');
      expect(await refusedWith({ ...base, end_date: dateOfFlight(11) })).toContain('7');
      expect(await refusedWith({ operation: 'clear', gap_id: 7 })).toContain('gap_id');
      expect(await control(token, 'simulation_truth', {})).not.toHaveProperty('reporting_gaps');
    });

    it('refuses a gap of eight days but accepts seven', async () => {
      const token = freshToken();
      await provision(token);
      const eight = await gap(token, { end_date: dateOfFlight(11) });
      expect(eight).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      const seven = await gap(token, { end_date: dateOfFlight(10) });
      expect(seven.success, JSON.stringify(seven)).toBe(true);
    });

    describe('delivery_types', () => {
      const bad: Array<[string, unknown]> = [
        ['a string', 'guaranteed'], ['null', null], ['an empty array', []], ['an unknown type', ['auction']],
        ['a repeated type', ['guaranteed', 'guaranteed']], ['a known and an unknown type', ['non_guaranteed', 'auction']],
        ['a capitalised type', ['Guaranteed']], ['an object', {}], ['a non-string entry', [1]],
      ];
      const LAST_DAY = 8;

      it('defaults to the auction lines, echoing non_guaranteed in the reply, the list and the truth readout', async () => {
        const token = freshToken();
        await provision(token);
        const set = await scopedGap(token);
        expect(set.success, JSON.stringify(set)).toBe(true);
        expect(set.reporting_gap.delivery_types).toEqual(['non_guaranteed']);
        expect(set.reporting_gaps[0].delivery_types).toEqual(['non_guaranteed']);
        expect(set.message).toContain('non_guaranteed lines');
        expectCanonicalAll('comply_test_controller', set);
        const truth = await control(token, 'simulation_truth', {});
        expect(truth.reporting_gaps).toEqual([set.reporting_gap]);
        expect(truth.reporting_gaps[0].delivery_types).toEqual(['non_guaranteed']);
      });

      it.each([
        [['guaranteed']], [['non_guaranteed', 'guaranteed']], [['guaranteed', 'non_guaranteed']],
      ])('stores %j and echoes it in the order given', async types => {
        const token = freshToken();
        await provision(token);
        const set = await scopedGap(token, { delivery_types: types });
        expect(set.success, JSON.stringify(set)).toBe(true);
        expect(set.reporting_gap.delivery_types).toEqual(types);
        expect(set.message).toContain(`${types.join(' and ')} lines`);
        expectCanonicalAll('comply_test_controller', set);
        expect((await control(token, 'simulation_truth', {})).reporting_gaps[0].delivery_types).toEqual(types);
      });

      it.each(bad)('refuses %s with INVALID_PARAMS and stores nothing', async (_label, value) => {
        const token = freshToken();
        await provision(token);
        const refused = await scopedGap(token, { delivery_types: value });
        expect(refused).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
        expect(refused.error_detail).toContain('delivery_types');
        expect(await control(token, 'simulation_truth', {})).not.toHaveProperty('reporting_gaps');
      });

      it('refuses delivery_types on a clear, keeping the gap', async () => {
        const token = freshToken();
        await provision(token);
        expect((await scopedGap(token)).success).toBe(true);
        const refused = await clear(token, { gap_id: 'outage-1', delivery_types: ['non_guaranteed'] });
        expect(refused).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
        expect(refused.error_detail).toContain('delivery_types');
        expect((await control(token, 'simulation_truth', {})).reporting_gaps).toHaveLength(1);
      });

      it('still refuses a non-sandbox account with FORBIDDEN', async () => {
        const token = freshToken();
        await provision(token);
        const refused = await control(
          token, 'reporting_gap',
          { operation: 'set', gap_id: 'outage-1', start_date: GAP_START, end_date: GAP_END, delivery_types: ['guaranteed'] },
          tenant, { ...ACCOUNT, sandbox: false },
        );
        expect(refused).toMatchObject({ success: false, error: 'FORBIDDEN' });
      });

      it('treats an omitted delivery_types and an explicit non_guaranteed as the same retry, in any order, and locks a different scope', async () => {
        const token = freshToken();
        await provision(token);
        const first = await scopedGap(token);
        expect(first.success, JSON.stringify(first)).toBe(true);
        const explicit = await scopedGap(token, { delivery_types: ['non_guaranteed'] });
        expect(explicit).toMatchObject({ success: true, reporting_gap: first.reporting_gap });
        const other = await scopedGap(token, { delivery_types: ['guaranteed'] });
        expect(other).toMatchObject({ success: false, error: 'INVALID_TRANSITION' });

        const both = await scopedGap(token, { gap_id: 'outage-2', delivery_types: ['guaranteed', 'non_guaranteed'] });
        expect(both.success, JSON.stringify(both)).toBe(true);
        const reordered = await scopedGap(token, { gap_id: 'outage-2', delivery_types: ['non_guaranteed', 'guaranteed'] });
        expect(reordered.success, JSON.stringify(reordered)).toBe(true);
        // The stored gap keeps the order of the request that made it.
        expect(reordered.reporting_gap.delivery_types).toEqual(['guaranteed', 'non_guaranteed']);
      });

      /** The M2 buy read on each flight day 1 to LAST_DAY by a principal with a gap and by one without, the auction row first. */
      const walk = async (gapParams: Record<string, unknown>) => {
        const gapped = await principalWithBuy();
        const untouched = await principalWithBuy();
        const set = await scopedGap(gapped.token, gapParams);
        expect(set.success, JSON.stringify(set)).toBe(true);
        const days: Array<{ mine: Structured; theirs: Structured }> = [];
        for (let index = 1; index <= LAST_DAY; index++) {
          for (const who of [gapped, untouched]) expect((await advanceToFlightDay(who.token, index)).success).toBe(true);
          days[index] = {
            mine: await deliveryOf(gapped.token, gapped.mediaBuyId),
            theirs: await deliveryOf(untouched.token, untouched.mediaBuyId),
          };
        }
        return days;
      };
      const rowsOf = (delivery: Structured) => delivery.by_package as Structured[];
      const dailySum = (delivery: Structured) => (delivery.daily_breakdown as Structured[]).reduce((sum, row) => sum + row.impressions, 0);
      const insideGap = [4, 5, 6];
      const afterGap = [7, 8];

      it('holds only the auction line by default: the guaranteed line, the totals and the pacing keep moving', async () => {
        const days = await walk({});
        const frozen = rowsOf(days[3].mine)[0];
        expect(rowsOf(days[3].mine)[1].pacing_index).toBeDefined();
        for (const index of [1, 2, 3, ...afterGap]) expect(reported(days[index].mine), `flight day ${index}`).toEqual(reported(days[index].theirs));
        for (const index of insideGap) {
          const { mine, theirs } = days[index];
          const [auction, guaranteed] = rowsOf(mine);
          expect(auction, `flight day ${index}`).toEqual(frozen);
          // The guaranteed line reads as an untouched principal's does, pacing included.
          expect(guaranteed, `flight day ${index}`).toEqual(rowsOf(theirs)[1]);
          expect(guaranteed.pacing_index).toBe(rowsOf(theirs)[1].pacing_index);
          // The totals and the daily rows are the sum of what is reported, so they move with the unheld line.
          expect(mine.totals.impressions).toBe(auction.impressions + guaranteed.impressions);
          expect(mine.totals.spend).toBeCloseTo(auction.spend + guaranteed.spend, 2);
          expect(dailySum(mine)).toBe(mine.totals.impressions);
          expect(mine.totals.impressions).toBeLessThan(theirs.totals.impressions);
        }
        expect(rowsOf(days[6].mine)[1].impressions).toBeGreaterThan(rowsOf(days[3].mine)[1].impressions);
        expect(days[6].mine.totals.impressions).toBeGreaterThan(days[3].mine.totals.impressions);
        expect(days[6].mine.daily_breakdown.length).toBeGreaterThan(days[3].mine.daily_breakdown.length);
      });

      it('reports a held date as a partial daily row that grows when the held line backfills', async () => {
        const days = await walk({});
        const byDate = (delivery: Structured) => new Map((delivery.daily_breakdown as Structured[]).map(row => [row.date as string, row]));
        const mineAtGap = byDate(days[6].mine);
        const theirsAtGap = byDate(days[6].theirs);
        const partial = [...theirsAtGap.keys()].filter(date => {
          const mine = mineAtGap.get(date);
          return mine !== undefined && mine.impressions > 0 && mine.impressions < theirsAtGap.get(date)!.impressions;
        });
        expect(partial.length).toBeGreaterThan(0);
        // The first read after the gap carries the held days in full.
        const mineAfter = byDate(days[7].mine);
        for (const date of partial) expect(mineAfter.get(date), date).toEqual(byDate(days[7].theirs).get(date));
        expect(days[7].mine.daily_breakdown).toEqual(days[7].theirs.daily_breakdown);
      });

      it('holds the goal line and its pacing, then catches up, when it lists guaranteed', async () => {
        const days = await walk({ delivery_types: ['guaranteed'] });
        const frozen = rowsOf(days[3].mine)[1];
        for (const index of [1, 2, 3, ...afterGap]) expect(reported(days[index].mine), `flight day ${index}`).toEqual(reported(days[index].theirs));
        for (const index of insideGap) {
          const { mine, theirs } = days[index];
          const [auction, guaranteed] = rowsOf(mine);
          expect(guaranteed, `flight day ${index}`).toEqual(frozen);
          expect(guaranteed.pacing_index).toBe(frozen.pacing_index);
          expect(auction, `flight day ${index}`).toEqual(rowsOf(theirs)[0]);
          expect(mine.totals.impressions).toBe(auction.impressions + guaranteed.impressions);
          expect(dailySum(mine)).toBe(mine.totals.impressions);
          expect(mine.totals.impressions).toBeLessThan(theirs.totals.impressions);
        }
        expect(rowsOf(days[6].mine)[0].impressions).toBeGreaterThan(rowsOf(days[3].mine)[0].impressions);
        expect(rowsOf(days[6].theirs)[1].impressions).toBeGreaterThan(frozen.impressions);
      });

      it('holds both lines when it lists both', async () => {
        const days = await walk({ delivery_types: ['guaranteed', 'non_guaranteed'] });
        for (const index of insideGap) expect(reported(days[index].mine), `flight day ${index}`).toEqual(reported(days[3].mine));
        for (const index of afterGap) expect(reported(days[index].mine), `flight day ${index}`).toEqual(reported(days[index].theirs));
      });

      it('never shows the scope on an AdCP read', async () => {
        const { token, mediaBuyId } = await principalWithBuy();
        expect((await scopedGap(token, { delivery_types: ['guaranteed'] })).success).toBe(true);
        expect((await advanceToFlightDay(token, 5)).success).toBe(true);
        const reads = [
          await call(tenant, 'get_media_buys', { account: ACCOUNT }, token),
          await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [mediaBuyId] }, token),
        ];
        for (const read of reads) {
          const text = JSON.stringify(read);
          expect(text).not.toContain('delivery_types');
          expect(text).not.toContain('reporting_gap');
          expect(text).not.toContain('outage-1');
        }
      });

      describe('on the content tenant, whose season\'s products are all guaranteed', () => {
        const contentTenant = 'inventory-content';
        const clockOn = (token: string, to: string) => control(token, 'sandbox_clock', { operation: 'advance_time', to }, contentTenant);
        /** A podcast sponsorship on the content tenant, read on `readOn` by a principal whose gap (or none) is set first. */
        const contentRead = async (gapParams: Record<string, unknown> | undefined, readOn: string) => {
          const token = freshToken();
          await provision(token);
          const booked = await call(contentTenant, 'create_media_buy', {
            idempotency_key: `inventory-reporting-gap-content-${token}-${++keyCounter}`, account: ACCOUNT, brand: BRAND,
            start_time: '2027-01-01T00:00:00Z', end_time: '2027-02-01T00:00:00Z',
            packages: [{ product_id: 'morning_brief_midroll', pricing_option_id: 'morning_brief_midroll_cpm', budget: 5000 }],
          }, token);
          expect(booked.adcp_error, JSON.stringify(booked).slice(0, 400)).toBeUndefined();
          if (gapParams) {
            const set = await control(token, 'reporting_gap', {
              operation: 'set', gap_id: 'outage-1', start_date: '2027-01-12', end_date: '2027-01-14', ...gapParams,
            }, contentTenant);
            expect(set.success, JSON.stringify(set)).toBe(true);
          }
          expect((await clockOn(token, readOn)).success).toBe(true);
          const read = await call(contentTenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [booked.media_buy_id] }, token);
          expectCanonical('get_media_buy_delivery', read);
          return { token, delivery: read.media_buy_deliveries[0] as Structured };
        };

        it('hits nothing by default, yet the gap shows in the truth readout and still blocks the clock start', async () => {
          const plain = await contentRead(undefined, '2027-01-14T00:00:00Z');
          const gapped = await contentRead({}, '2027-01-14T00:00:00Z');
          expect(plain.delivery.totals.impressions).toBeGreaterThan(0);
          expect(reported(gapped.delivery)).toEqual(reported(plain.delivery));
          const truth = await control(gapped.token, 'simulation_truth', {}, contentTenant);
          expect(truth.reporting_gaps).toEqual([{ gap_id: 'outage-1', start_date: '2027-01-12', end_date: '2027-01-14', delivery_types: ['non_guaranteed'] }]);
          expectCanonicalAll('comply_test_controller', truth);

          const token = freshToken();
          const set = await control(token, 'reporting_gap', {
            operation: 'set', gap_id: 'outage-1', start_date: '2027-01-12', end_date: '2027-01-14',
          }, contentTenant);
          expect(set.success, JSON.stringify(set)).toBe(true);
          const refused = await control(token, 'sandbox_clock', { operation: 'start', to: '2026-11-05T00:00:00Z' }, contentTenant);
          expect(refused).toMatchObject({ success: false, error: 'INVALID_TRANSITION' });
          expect(refused.error_detail).toContain('reporting gap');
        });

        it('holds the lines when it lists guaranteed, then reports them in full the day after', async () => {
          const plain = await contentRead(undefined, '2027-01-14T00:00:00Z');
          const gapped = await contentRead({ delivery_types: ['guaranteed'] }, '2027-01-14T00:00:00Z');
          expect(gapped.delivery.totals.impressions).toBeLessThan(plain.delivery.totals.impressions);
          const plainAfter = await contentRead(undefined, '2027-01-15T00:00:00Z');
          const gappedAfter = await contentRead({ delivery_types: ['guaranteed'] }, '2027-01-15T00:00:00Z');
          expect(reported(gappedAfter.delivery)).toEqual(reported(plainAfter.delivery));
        });
      });
    });

    it('refuses an eleventh gap with INVALID_PARAMS', async () => {
      const token = freshToken();
      await provision(token);
      for (let index = 0; index < 10; index++) {
        const set = await gap(token, { gap_id: `outage-${index}` });
        expect(set.success, JSON.stringify(set)).toBe(true);
      }
      const eleventh = await gap(token, { gap_id: 'outage-10' });
      expect(eleventh).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect((await control(token, 'simulation_truth', {})).reporting_gaps).toHaveLength(10);
    });

    it('refuses a param outside the allowed set, naming it', async () => {
      const token = freshToken();
      await provision(token);
      await bookBoth(token);
      const base = { operation: 'set', gap_id: 'outage-1', start_date: GAP_START, end_date: GAP_END };
      for (const stray of [
        { placement_ids: ['leaderboard'] }, { property_ids: ['pinnacle_news'] }, { conversion_factor: 0.5 }, { window: 3 },
      ]) {
        const refused = await control(token, 'reporting_gap', { ...base, ...stray });
        expect(refused, JSON.stringify(stray)).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
        expect(refused.error_detail).toContain(Object.keys(stray)[0]);
      }
      // A key that belongs to the other operation is not allowed either.
      const crossed = await control(token, 'reporting_gap', { operation: 'clear', gap_id: 'outage-1', end_date: GAP_END });
      expect(crossed).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect(crossed.error_detail).toContain('end_date');
      const misspelled = await control(token, 'reporting_gap', { operation: 'clear', gapid: 'outage-1' });
      expect(misspelled).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect(misspelled.error_detail).toContain('gapid');
      expect(await control(token, 'simulation_truth', {})).not.toHaveProperty('reporting_gaps');
      // The same requests without the stray keys go through, and a clear that named a gap keeps it.
      expect((await gap(token)).success).toBe(true);
      expect((await control(token, 'reporting_gap', { operation: 'clear', gapid: 'outage-1' })).success).toBe(false);
      expect((await control(token, 'simulation_truth', {})).reporting_gaps).toHaveLength(1);
    });

    it('refuses a start before the sandbox day and a changed duplicate with INVALID_TRANSITION, and treats an identical set as a retry', async () => {
      const token = freshToken();
      await provision(token);
      expect((await advanceToFlightDay(token, 8)).success).toBe(true);
      const past = await gap(token);
      expect(past.success).toBe(false);
      expect(past.error).toBe('INVALID_TRANSITION');

      const later = { start_date: dateOfFlight(12), end_date: dateOfFlight(13) };
      const first = await gap(token, later);
      expect(first.success, JSON.stringify(first)).toBe(true);
      const retry = await gap(token, later);
      expect(retry).toMatchObject({ success: true, reporting_gap: first.reporting_gap, reporting_gaps: first.reporting_gaps });
      const changed = await gap(token, { ...later, end_date: dateOfFlight(14) });
      expect(changed.success).toBe(false);
      expect(changed.error).toBe('INVALID_TRANSITION');
      expect((await control(token, 'simulation_truth', {})).reporting_gaps).toEqual([first.reporting_gap]);
    });

    it('treats an identical set after the clock passed its start_date as a retry that changes nothing', async () => {
      const token = freshToken();
      await provision(token);
      await bookBoth(token);
      const first = await gap(token);
      expect(first.success, JSON.stringify(first)).toBe(true);
      expect((await advanceToFlightDay(token, 7)).success).toBe(true);
      const before = await control(token, 'simulation_truth', {});
      const retry = await gap(token);
      expect(retry.success, JSON.stringify(retry)).toBe(true);
      expect(retry.reporting_gap).toEqual(before.reporting_gaps[0]);
      expect(await control(token, 'simulation_truth', {})).toEqual(before);
    });

    it('clears a gap that has not started, and refuses one that has, keeping it', async () => {
      const token = freshToken();
      await provision(token);
      await bookBoth(token);
      expect((await gap(token)).success).toBe(true);
      expect((await gap(token, { gap_id: 'outage-2', start_date: dateOfFlight(9), end_date: dateOfFlight(9) })).reporting_gaps).toHaveLength(2);
      expect((await clear(token, { gap_id: 'outage-2' })).reporting_gaps).toHaveLength(1);
      expect((await clear(token, { gap_id: 'never-set' })).success).toBe(true);

      expect((await advanceToFlightDay(token, 5)).success).toBe(true);
      const refused = await clear(token, { gap_id: 'outage-1' });
      expect(refused.success).toBe(false);
      expect(refused.error).toBe('INVALID_TRANSITION');
      const refusedAll = await clear(token);
      expect(refusedAll.error).toBe('INVALID_TRANSITION');
      expect((await control(token, 'simulation_truth', {})).reporting_gaps).toHaveLength(1);
    });

    describe('a gap starts strictly after the sandbox day', () => {
      const T = 6;
      const window = (start: number, end = start + 1) => ({ start_date: dateOfFlight(start), end_date: dateOfFlight(end) });
      /** A principal with both lines booked and read on flight day T. */
      const readOnDayT = async () => {
        const { token, mediaBuyId } = await principalWithBuy();
        expect((await advanceToFlightDay(token, T)).success).toBe(true);
        const dayT = reported(await deliveryOf(token, mediaBuyId));
        return { token, mediaBuyId, dayT };
      };

      it('refuses a gap that starts on the sandbox day after a read on it, naming the day', async () => {
        const { token } = await readOnDayT();
        const refused = await gap(token, window(T));
        expect(refused.success).toBe(false);
        expect(refused.error).toBe('INVALID_TRANSITION');
        expect(refused.error_detail).toContain(`start_date ${dateOfFlight(T)} is not after the sandbox day ${dateOfFlight(T)}`);
        expect(await control(token, 'simulation_truth', {})).not.toHaveProperty('reporting_gaps');
      });

      it('accepts a gap that starts the day after and leaves the reports already read unchanged', async () => {
        const { token, mediaBuyId, dayT } = await readOnDayT();
        const set = await gap(token, window(T + 1));
        expect(set.success, JSON.stringify(set)).toBe(true);
        expect(reported(await deliveryOf(token, mediaBuyId))).toEqual(dayT);
        expect((await advanceToFlightDay(token, T + 1)).success).toBe(true);
        expect(reported(await deliveryOf(token, mediaBuyId))).toEqual(dayT);
      });

      it('treats an identical retry as a no-op once the clock has passed the start', async () => {
        const { token } = await readOnDayT();
        const first = await gap(token, window(T + 1));
        expect(first.success).toBe(true);
        expect((await advanceToFlightDay(token, T + 3)).success).toBe(true);
        const retry = await gap(token, window(T + 1));
        expect(retry).toMatchObject({ success: true, reporting_gap: first.reporting_gap, reporting_gaps: first.reporting_gaps });
      });

      it('clears a gap that starts the day after, and refuses to clear it once the sandbox day reaches its start', async () => {
        const { token } = await readOnDayT();
        expect((await gap(token, window(T + 1))).success).toBe(true);
        expect((await clear(token, { gap_id: 'outage-1' })).reporting_gaps).toEqual([]);
        expect((await gap(token, window(T + 1))).success).toBe(true);
        expect((await advanceToFlightDay(token, T + 1)).success).toBe(true);
        const refused = await clear(token, { gap_id: 'outage-1' });
        expect(refused.success).toBe(false);
        expect(refused.error).toBe('INVALID_TRANSITION');
        expect((await control(token, 'simulation_truth', {})).reporting_gaps).toHaveLength(1);
      });
    });
  });

  describe('/inventory-content', () => {
    const tenant = 'inventory-content';
    const CONTENT_TOKEN = 'demo-inventory-content-v1';
    beforeAll(() => provision(CONTENT_TOKEN));
    const clock = (params: Record<string, unknown>) =>
      call(tenant, 'comply_test_controller', { scenario: 'sandbox_clock', account: ACCOUNT, params }, CONTENT_TOKEN);
    const products = (startDate: string, endDate: string) => call(tenant, 'get_products', {
      buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters: { start_date: startDate, end_date: endDate },
    }, CONTENT_TOKEN);
    const episode = (result: Structured, id: string) => result.products
      .find((product: Structured) => product.product_id === 'morning_brief_midroll')
      .installments.find((installment: Structured) => installment.installment_id === id);

    it('declares only the guaranteed specialism it sells', async () => {
      const capabilities = await call(tenant, 'get_adcp_capabilities', {}, CONTENT_TOKEN);
      expect(capabilities.specialisms).toEqual(['sales-guaranteed']);
      expect(capabilities.account.sandbox).toBe(true);
    });

    it('has no GB region: a GB-targeted get_products returns no products and a GB buy is refused', async () => {
      const token = 'demo-content-gb-v1';
      await provision(token);
      await call(tenant, 'comply_test_controller', {
        scenario: 'sandbox_clock', account: ACCOUNT, params: { operation: 'advance_time', to: '2026-12-31T12:00:00Z' },
      }, token);
      const query = (extra: Record<string, unknown>) => call(tenant, 'get_products', {
        buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND,
        filters: { start_date: '2027-01-01', end_date: '2027-01-31' }, ...extra,
      }, token);
      expect((await query({ targeting_overlay: { geo_countries: ['US'] } })).products.length).toBeGreaterThan(0);
      const offered = await query({ targeting_overlay: { geo_countries: ['GB'] } });
      expectCanonical('get_products', offered);
      expect(offered.products).toEqual([]);

      const refused = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-content-gb-refused-001', account: ACCOUNT, brand: BRAND,
        start_time: '2027-01-01T00:00:00Z', end_time: '2027-02-01T00:00:00Z',
        packages: [{
          product_id: 'morning_brief_midroll', pricing_option_id: 'morning_brief_midroll_cpm', budget: 5000,
          targeting_overlay: { geo_countries: ['GB'] },
        }],
      }, token);
      expect((refused.adcp_error ?? refused.errors?.[0] ?? refused).code).toBe('PRODUCT_UNAVAILABLE');
    });

    it('sells episode sponsorships, cancels a seeded episode, and delivers listens as they build', async () => {
      await clock({ operation: 'advance_time', to: '2026-12-31T12:00:00Z' });
      const offer = await products('2027-01-01', '2027-01-31');
      expectCanonical('get_products', offer);
      const podcast = offer.products.find((product: Structured) => product.product_id === 'morning_brief_midroll');
      expect(podcast.channels).toEqual(['podcast']);
      expect(podcast.collections).toEqual([{ publisher_domain: 'morning-brief.example', collection_ids: ['morning_brief'] }]);
      expect(podcast.installments.map((installment: Structured) => installment.installment_id))
        .toEqual(['morning_brief_010', 'morning_brief_011', 'morning_brief_012', 'morning_brief_013']);
      expect(episode(offer, 'morning_brief_012').status).toBe('scheduled');
      const forecastMid = podcast.forecast.points[0].metrics.impressions.mid as number;
      expect(forecastMid).toBeGreaterThan(150_000);

      const buy = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-content-podcast-00001', account: ACCOUNT, brand: BRAND,
        start_time: '2027-01-01T00:00:00Z', end_time: '2027-02-01T00:00:00Z',
        packages: [{ product_id: 'morning_brief_midroll', pricing_option_id: 'morning_brief_midroll_cpm', budget: 5000 }],
      }, CONTENT_TOKEN);
      expectCanonical('create_media_buy', buy);
      const soldOut = await products('2027-01-01', '2027-01-31');
      expect(soldOut.products.find((product: Structured) => product.product_id === 'morning_brief_midroll')
        .forecast.points[0].metrics.impressions.mid).toBe(0);

      await clock({ operation: 'advance_time', to: '2027-01-19T06:00:00Z' });
      const after = await products('2027-01-01', '2027-01-31');
      expect(episode(after, 'morning_brief_012').status).toBe('cancelled');
      expect(episode(after, 'morning_brief_011').status).toBe('published');

      // Listens for the last January episode build over 30 days.
      await clock({ operation: 'advance_time', to: '2027-03-15T00:00:00Z' });
      const delivery = await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [buy.media_buy_id] }, CONTENT_TOKEN);
      expectCanonical('get_media_buy_delivery', delivery);
      const delivered = delivery.media_buy_deliveries[0].totals.impressions as number;
      // Forecasts never know a cancellation, so delivery is the three episodes
      // that ran over the four forecast: 3 / 4 = 0.75, times the mean of three
      // audience shocks A_i (audience_sigma 0.12, so sd 0.12 / sqrt(3) = 0.07).
      // channel_sigma is 0, and per-cell noise (cell_kappa 0.4, about 0.04 per
      // cell-day) and the daily truth variation average out or cancel. Three sd
      // is 0.75 x (1 +/- 0.21) = 0.59 to 0.91; the bounds below, 0.6 and 0.9, sit just inside that.
      expect(delivered / forecastMid).toBeGreaterThan(0.6);
      expect(delivered / forecastMid).toBeLessThan(0.9);
      const daily = (delivery.media_buy_deliveries[0].daily_breakdown as Structured[]).filter(row => row.impressions > 0);
      expect(daily[0].date).toBe('2027-01-04');
      expect(daily.at(-1)!.date > '2027-02-15').toBe(true);
    });

    it('discards the caller\'s markets on both inventory tenants on reset_state', async () => {
      await call('inventory-adserver', 'create_media_buy', {
        idempotency_key: 'inventory-content-cross-reset01', account: ACCOUNT, brand: BRAND,
        start_time: '2027-03-20T00:00:00Z', end_time: '2027-04-20T00:00:00Z',
        packages: [{ product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 1000, impressions: 50_000 }],
      }, CONTENT_TOKEN);
      expect((await call('inventory-adserver', 'get_media_buys', { account: ACCOUNT }, CONTENT_TOKEN)).media_buys).toHaveLength(1);
      const reset = await call(tenant, 'comply_test_controller', { scenario: 'reset_state', account: ACCOUNT }, CONTENT_TOKEN);
      expect(reset.success, JSON.stringify(reset).slice(0, 500)).toBe(true);
      expect((await call('inventory-adserver', 'get_media_buys', { account: ACCOUNT }, CONTENT_TOKEN)).media_buys).toHaveLength(0);
      expect((await call(tenant, 'get_media_buys', { account: ACCOUNT }, CONTENT_TOKEN)).media_buys).toHaveLength(0);
    });

    it('takes a sponsorship creative inline on create_media_buy, in the format the product serves', async () => {
      const buy = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-content-inline-crv01', account: ACCOUNT, brand: BRAND,
        start_time: '2027-02-01T00:00:00Z', end_time: '2027-03-01T00:00:00Z',
        packages: [{
          product_id: 'weekly_dispatch_sponsor', pricing_option_id: 'weekly_dispatch_sponsor_cpm', budget: 3000,
          creatives: [{ creative_id: 'dispatch_read', name: 'Dispatch sponsor read', format_id: { agent_url: getAgentUrl(), id: 'email_sponsored' }, assets: { headline: { asset_type: 'text', content: 'Brought to you by an example brand' } } }],
        }],
      }, CONTENT_TOKEN);
      expectCanonical('create_media_buy', buy);
      const listed = await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [buy.media_buy_id] }, CONTENT_TOKEN);
      expect(listed.media_buys[0].packages[0].creative_approvals).toEqual([{ creative_id: 'dispatch_read', approval_status: 'approved' }]);
    });

    it('reports a postponed installment at its new date', async () => {
      await clock({ operation: 'advance_time', to: '2027-01-24T00:00:00Z' });
      const offer = await products('2027-01-15', '2027-01-20');
      const video = offer.products.find((product: Structured) => product.product_id === 'maker_studio_integration');
      const moved = video.installments.find((installment: Structured) => installment.installment_id === 'maker_studio_006');
      expect(moved.status).toBe('published');
      expect(moved.scheduled_at).toBe('2027-01-23T00:00:00Z');
    });
  });

  describe('test controller seeds', () => {
    const SEED_TOKEN = 'demo-inventory-seeds-v1';
    const UNSEEDED_TOKEN = 'demo-inventory-unseeded-v1';
    const flight = { start_date: '2027-02-01', end_date: '2027-02-28' };
    const controller = (tenant: string, scenario: string, params: Record<string, unknown>, token = SEED_TOKEN) =>
      call(tenant, 'comply_test_controller', { scenario, account: ACCOUNT, params }, token);
    const displayFixture = {
      delivery_type: 'non_guaranteed',
      channels: ['display'],
      name: 'Seeded rectangle',
      format_options: [{ format_option_id: 'display_300x250', format_kind: 'image', params: { width: 300, height: 250 } }],
    };
    const products = (tenant: string, token: string) =>
      call(tenant, 'get_products', { buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters: flight }, token);
    // Forecast timestamps follow the moving wall clock; everything else must
    // not change.
    const stable = (value: Structured): Structured => JSON.parse(JSON.stringify(value, (key, field) =>
      key === 'generated_at' || key === 'valid_until' ? undefined : field));

    // A storefront provisions the account before naming it on get_products.
    beforeAll(async () => {
      for (const token of [SEED_TOKEN, UNSEEDED_TOKEN]) {
        const synced = await call('inventory-adserver', 'sync_accounts', {
          idempotency_key: `inventory-seeds-provision-${token}`, accounts: [{ ...ACCOUNT, billing: 'operator' }],
        }, token);
        expect(synced.adcp_error).toBeUndefined();
      }
    });

    it('lists the seed scenarios', async () => {
      const listed = await controller('inventory-adserver', 'list_scenarios', {});
      expect(listed.scenarios).toEqual(expect.arrayContaining(['seed_account', 'seed_product', 'seed_pricing_option']));
    });

    it('sells a seeded product at its seeded price, only to the caller that seeded it', async () => {
      const tenant = 'inventory-adserver';
      const before = stable(await products(tenant, UNSEEDED_TOKEN));

      expect((await controller(tenant, 'seed_product', { product_id: 'seeded_rectangle', fixture: displayFixture })).success).toBe(true);
      expect((await controller(tenant, 'seed_pricing_option', {
        product_id: 'seeded_rectangle', pricing_option_id: 'cpm_seeded', fixture: { pricing_model: 'cpm', currency: 'USD', floor_price: 8 },
      })).success).toBe(true);
      // A replay with the same fixture succeeds; a divergent one is refused.
      expect((await controller(tenant, 'seed_product', { product_id: 'seeded_rectangle', fixture: displayFixture })).success).toBe(true);
      expect((await controller(tenant, 'seed_product', { product_id: 'seeded_rectangle', fixture: { ...displayFixture, name: 'Other' } })).success).toBe(false);

      const offer = await products(tenant, SEED_TOKEN);
      expectCanonical('get_products', offer);
      const seeded = offer.products.find((product: Structured) => product.product_id === 'seeded_rectangle');
      expect(seeded.name).toBe('Seeded rectangle');
      expect(seeded.format_options).toEqual(displayFixture.format_options);
      expect(seeded.pricing_options).toEqual([{ pricing_option_id: 'cpm_seeded', pricing_model: 'cpm', currency: 'USD', floor_price: 8 }]);
      expect(seeded.forecast.points[0].metrics.impressions.mid).toBeGreaterThan(0);

      // A caller that never seeded sees exactly what it saw before.
      expect(stable(await products(tenant, UNSEEDED_TOKEN))).toEqual(before);
      // The public card never carries a caller's seeds, even the seeder's own.
      const publicCard = await call(tenant, 'get_products', { buying_mode: 'wholesale', filters: flight }, SEED_TOKEN);
      expect(publicCard.cache_scope).toBe('public');
      expect(publicCard.products.map((product: Structured) => product.product_id)).not.toContain('seeded_rectangle');

      const wrongPrice = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-seeds-wrong-price-01', account: ACCOUNT, brand: BRAND,
        start_time: '2027-02-01T00:00:00Z', end_time: '2027-02-28T00:00:00Z',
        packages: [{ product_id: 'seeded_rectangle', pricing_option_id: 'seeded_rectangle_cpm', budget: 1000 }],
      }, SEED_TOKEN);
      expect(wrongPrice.adcp_error?.code).toBe('INVALID_PRICING_OPTION');
      const buy = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-seeds-buy-0001', account: ACCOUNT, brand: BRAND,
        start_time: '2027-02-01T00:00:00Z', end_time: '2027-02-28T00:00:00Z',
        packages: [{ product_id: 'seeded_rectangle', pricing_option_id: 'cpm_seeded', budget: 1000, bid_price: 9 }],
      }, SEED_TOKEN);
      expectCanonical('create_media_buy', buy);
      expect(buy.packages[0].pricing_option_id).toBe('cpm_seeded');

      // The other caller cannot buy it.
      const foreign = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-seeds-foreign-01', account: ACCOUNT, brand: BRAND,
        start_time: '2027-02-01T00:00:00Z', end_time: '2027-02-28T00:00:00Z',
        packages: [{ product_id: 'seeded_rectangle', pricing_option_id: 'cpm_seeded', budget: 1000 }],
      }, UNSEEDED_TOKEN);
      expect(foreign.adcp_error?.code).toBe('PRODUCT_NOT_FOUND');

      // reset_state discards the seeds with the rest of the market.
      await controller(tenant, 'reset_state', {});
      const reset = await products(tenant, SEED_TOKEN);
      expect(reset.products.map((product: Structured) => product.product_id)).not.toContain('seeded_rectangle');
    });

    it('offers and books targeting on a seeded product like any other full-targeting product', async () => {
      const tenant = 'inventory-adserver';
      expect((await controller(tenant, 'seed_product', { product_id: 'seeded_targetable', fixture: displayFixture })).success).toBe(true);
      expect((await controller(tenant, 'seed_pricing_option', {
        product_id: 'seeded_targetable', pricing_option_id: 'cpm_targetable', fixture: { pricing_model: 'cpm', currency: 'USD', floor_price: 8 },
      })).success).toBe(true);
      const offer = await products(tenant, SEED_TOKEN);
      expectCanonical('get_products', offer);
      const find = (id: string) => offer.products.find((product: Structured) => product.product_id === id);
      const seeded = find('seeded_targetable');
      const stock = find('ros_display_auction');
      expect(seeded.overlay_support).toEqual(stock.overlay_support);
      expect(seeded.overlay_support.geo_places).toBeDefined();
      expect(seeded.signal_targeting_allowed).toBe(stock.signal_targeting_allowed);
      expect(seeded.signal_targeting_options).toEqual(stock.signal_targeting_options);

      const overlay = { geo_places: [{ country: 'US', system: placeSystem(), place_type: placeType(placeSystem()), values: ['us_west'] }] };
      const buy = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-seeds-targeting-01', account: ACCOUNT, brand: BRAND,
        start_time: '2027-02-01T00:00:00Z', end_time: '2027-02-28T00:00:00Z',
        packages: [{ product_id: 'seeded_targetable', pricing_option_id: 'cpm_targetable', budget: 1000, bid_price: 9, targeting_overlay: overlay }],
      }, SEED_TOKEN);
      expectCanonical('create_media_buy', buy);
      expect(buy.packages[0].targeting_overlay.geo_places).toEqual([expect.objectContaining(overlay.geo_places[0])]);
      await controller(tenant, 'reset_state', {});
    });

    it('sells a seeded product on the content platform\'s nearest placement', async () => {
      const tenant = 'inventory-content';
      expect((await controller(tenant, 'seed_product', { product_id: 'seeded_content_display', fixture: displayFixture })).success).toBe(true);
      const offer = await products(tenant, SEED_TOKEN);
      expectCanonical('get_products', offer);
      const seeded = offer.products.find((product: Structured) => product.product_id === 'seeded_content_display');
      expect(seeded.channels).toEqual(['display']);
      expect(seeded.pricing_options[0].pricing_option_id).toBe('seeded_content_display_cpm');
      const buy = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-seeds-content-01', account: ACCOUNT, brand: BRAND,
        start_time: '2027-02-01T00:00:00Z', end_time: '2027-02-28T00:00:00Z',
        packages: [{ product_id: 'seeded_content_display', pricing_option_id: 'seeded_content_display_cpm', budget: 1000 }],
      }, SEED_TOKEN);
      expectCanonical('create_media_buy', buy);
    });

    it('sells a seeded product whose channel the season lacks entirely', async () => {
      // The ad server has no audio or installment placements at all.
      const tenant = 'inventory-adserver';
      const audioFixture = {
        delivery_type: 'non_guaranteed',
        channels: ['streaming_audio'],
        format_options: [{ format_option_id: 'seeded_audio_spot', format_kind: 'audio_hosted', params: {} }],
      };
      expect((await controller(tenant, 'seed_product', { product_id: 'seeded_audio', fixture: audioFixture })).success).toBe(true);
      const offer = await products(tenant, SEED_TOKEN);
      expectCanonical('get_products', offer);
      const seeded = offer.products.find((product: Structured) => product.product_id === 'seeded_audio');
      expect(seeded.channels).toEqual(['streaming_audio']);
      expect(seeded.forecast.points[0].metrics.impressions.mid).toBeGreaterThan(0);
    });

    it('provisions a seeded account for the caller, so get_products prices for it without a sync', async () => {
      const token = 'demo-inventory-seed-account-v1';
      const account = { brand: { domain: 'seeded-account.example' }, operator: 'seed-agency.example', operator_unit: { id: 'seeded-unit' }, sandbox: true };
      const before = await call('inventory-adserver', 'get_products', { buying_mode: 'wholesale', account, filters: flight }, token);
      expect(before.adcp_error?.code).toBe('ACCOUNT_NOT_FOUND');
      const seeded = await call('inventory-adserver', 'comply_test_controller', {
        scenario: 'seed_account', account, params: { account_id: 'acct_seeded_account_example', fixture: { ...account, billing: 'operator', status: 'active' } },
      }, token);
      expect(seeded.success, JSON.stringify(seeded)).toBe(true);
      const after = await call('inventory-adserver', 'get_products', { buying_mode: 'wholesale', account, filters: flight }, token);
      expectCanonical('get_products', after);
      expect(after.cache_scope).toBe('account');
    });

    it('reports the reporting_capabilities a seeded product declares, over the tenant defaults', async () => {
      const tenant = 'inventory-adserver';
      const declared = ['impressions', 'spend', 'clicks', 'viewability'];
      expect((await controller(tenant, 'seed_product', {
        product_id: 'seeded_reporting', fixture: { ...displayFixture, reporting_capabilities: { available_metrics: declared } },
      })).success).toBe(true);
      const offer = await products(tenant, SEED_TOKEN);
      expectCanonical('get_products', offer);
      const seeded = offer.products.find((product: Structured) => product.product_id === 'seeded_reporting');
      expect(seeded.reporting_capabilities.available_metrics).toEqual(declared);
      expect(seeded.reporting_capabilities.available_reporting_frequencies).toEqual(['daily']);
    });

    it('lets a declared viewability container satisfy its leaves under required_metrics, but not a sibling leaf', async () => {
      const tenant = 'inventory-adserver';
      const seed = (id: string, metrics: string[]) => controller(tenant, 'seed_product', {
        product_id: id, fixture: { ...displayFixture, reporting_capabilities: { available_metrics: ['impressions', 'spend', ...metrics] } },
      });
      expect((await seed('seeded_container', ['viewability'])).success).toBe(true);
      expect((await seed('seeded_leaf', ['viewable_rate'])).success).toBe(true);
      const matching = async (required: string[]) => (await call(tenant, 'get_products', {
        buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters: { ...flight, required_metrics: required },
      }, SEED_TOKEN)).products.map((product: Structured) => product.product_id).filter((id: string) => id.startsWith('seeded_container') || id.startsWith('seeded_leaf'));
      expect(await matching(['viewable_rate'])).toEqual(['seeded_container', 'seeded_leaf']);
      expect(await matching(['viewable_rate', 'viewed_seconds'])).toEqual(['seeded_container']);
    });

    it('rejects a seeded product that reuses one of the tenant\'s own ids', async () => {
      const refused = await controller('inventory-adserver', 'seed_product', { product_id: 'ros_display_guaranteed', fixture: displayFixture });
      expect(refused.success).toBe(false);
    });
  });

  // A goal the forecast cannot cover is refused, not capped (#9198).
  describe('goals over the forecast', () => {
    const flight = { start_date: '2027-02-01', end_date: '2027-02-28' };
    const times = { start_time: '2027-02-01T00:00:00Z', end_time: '2027-03-01T00:00:00Z' };
    const errorOf = (result: Structured): Structured => (result.adcp_error ?? result.errors?.[0] ?? {}) as Structured;

    const prepare = async (tenant: string, token: string) => {
      await provision(token);
      const clock = await call(tenant, 'comply_test_controller', {
        scenario: 'sandbox_clock', account: ACCOUNT, params: { operation: 'advance_time', to: '2026-12-31T12:00:00Z' },
      }, token);
      expect(clock.success, JSON.stringify(clock).slice(0, 500)).toBe(true);
    };
    const available = async (tenant: string, token: string, productId: string) => {
      const offer = await call(tenant, 'get_products', { buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters: flight }, token);
      return offer.products.find((product: Structured) => product.product_id === productId).forecast.points[0].metrics.impressions.mid as number;
    };
    const book = (tenant: string, token: string, key: string, productId: string, pricingOptionId: string, impressions: number) =>
      call(tenant, 'create_media_buy', {
        idempotency_key: key, account: ACCOUNT, brand: BRAND, ...times,
        packages: [{ product_id: productId, pricing_option_id: pricingOptionId, budget: 1_000_000, impressions }],
      }, token);

    describe('/inventory-adserver', () => {
      const tenant = 'inventory-adserver';
      const TOKEN_GOAL = 'demo-inventory-goal-adserver-v1';
      const product = 'ros_display_guaranteed';
      const option = 'ros_display_guaranteed_cpm';
      beforeAll(() => prepare(tenant, TOKEN_GOAL));

      it('refuses a second 75% goal and a raise past what is left, and accepts a decrease', async () => {
        const open = await available(tenant, TOKEN_GOAL, product);
        const share = Math.floor(open * 0.75);
        const first = await book(tenant, TOKEN_GOAL, 'inventory-goal-adserver-a-0001', product, option, share);
        expectCanonical('create_media_buy', first);
        const left = await available(tenant, TOKEN_GOAL, product);
        // The first goal paces to expected traffic, so the remainder reads under `open - share`. The bisection stops within
        // 0.05% of the largest goal that fits, so it reads at most that far under the exact remainder.
        expect(left).toBeLessThan(open - share);
        expect(left).toBeLessThanOrEqual(3_460_753);
        expect(left).toBeGreaterThanOrEqual(3_460_753 - Math.max(1, Math.floor(0.0005 * open)));

        const second = await book(tenant, TOKEN_GOAL, 'inventory-goal-adserver-b-0001', product, option, share);
        expect(errorOf(second)).toMatchObject({ code: 'PRODUCT_UNAVAILABLE', field: 'packages[0].impressions', recovery: 'correctable' });
        expect(errorOf(second).message).toContain(String(share));
        expect(errorOf(second).message).toContain(String(left));
        // The refusal books nothing.
        expect(await available(tenant, TOKEN_GOAL, product)).toBe(left);

        const update = (key: string, impressions: number) => call(tenant, 'update_media_buy', {
          idempotency_key: key, account: ACCOUNT, media_buy_id: first.media_buy_id,
          packages: [{ package_id: first.packages[0].package_id, impressions }],
        }, TOKEN_GOAL);
        const raised = await update('inventory-goal-adserver-raise-01', open + 1);
        expect(errorOf(raised)).toMatchObject({ code: 'PRODUCT_UNAVAILABLE', field: 'packages[0].impressions' });
        expect(await available(tenant, TOKEN_GOAL, product)).toBe(left);

        const lowered = await update('inventory-goal-adserver-lower-01', Math.floor(share / 2));
        expectCanonical('update_media_buy', lowered);
        expect(await available(tenant, TOKEN_GOAL, product)).toBeGreaterThan(left);
      });

      it('names the budget when the goal came from it', async () => {
        const open = await available(tenant, TOKEN_GOAL, product);
        // The rate is $9 CPM, so a budget this size buys more than is open.
        const budget = Math.ceil(((open + 1_000_000) * 9) / 1000);
        const result = await call(tenant, 'create_media_buy', {
          idempotency_key: 'inventory-goal-adserver-budget-1', account: ACCOUNT, brand: BRAND, ...times,
          packages: [{ product_id: product, pricing_option_id: option, budget }],
        }, TOKEN_GOAL);
        expect(errorOf(result)).toMatchObject({ code: 'PRODUCT_UNAVAILABLE', field: 'packages[0].budget' });
      });
    });

    // A guaranteed product with several fixed prices books at the one chosen (#9208).
    describe('/inventory-adserver selected pricing option', () => {
      const tenant = 'inventory-adserver';
      const TOKEN_PRICE = 'demo-inventory-goal-price-v1';
      const controller = (scenario: string, params: Record<string, unknown>) =>
        call(tenant, 'comply_test_controller', { scenario, account: ACCOUNT, params }, TOKEN_PRICE);
      beforeAll(async () => {
        await prepare(tenant, TOKEN_PRICE);
        expect((await controller('seed_product', {
          product_id: 'seeded_two_rates',
          fixture: {
            delivery_type: 'guaranteed',
            channels: ['display'],
            name: 'Seeded two rates',
            format_options: [{ format_option_id: 'display_300x250', format_kind: 'image', params: { width: 300, height: 250 } }],
          },
        })).success).toBe(true);
        for (const [id, fixed_price] of [['cpm_one', 1], ['cpm_ten', 10]] as const) {
          expect((await controller('seed_pricing_option', {
            product_id: 'seeded_two_rates', pricing_option_id: id, fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price },
          })).success).toBe(true);
        }
      });

      const seedOne = async (productId: string, delivery_type: string, options: Record<string, unknown>) => {
        expect((await controller('seed_product', {
          product_id: productId,
          fixture: {
            delivery_type,
            channels: ['display'],
            name: productId,
            format_options: [{ format_option_id: 'display_300x250', format_kind: 'image', params: { width: 300, height: 250 } }],
          },
        })).success).toBe(true);
        for (const [id, price] of Object.entries(options)) {
          expect((await controller('seed_pricing_option', {
            product_id: productId, pricing_option_id: id, fixture: { pricing_model: 'cpm', currency: 'USD', ...(delivery_type === 'guaranteed' ? { fixed_price: price } : { floor_price: price }) },
          })).success).toBe(true);
        }
      };
      const forecastOf = async (productId: string, budget: number) => {
        const offer = await call(tenant, 'get_products', {
          buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters: { ...flight, budget_range: { max: budget } },
        }, TOKEN_PRICE);
        expectCanonical('get_products', offer);
        return offer.products.find((product: Structured) => product.product_id === productId).forecast as Structured;
      };
      const bookAt = async (key: string, pricingOptionId: string, budget: number, productId = 'seeded_two_rates') => {
        const buy = await call(tenant, 'create_media_buy', {
          idempotency_key: key, account: ACCOUNT, brand: BRAND, ...times,
          packages: [{ product_id: productId, pricing_option_id: pricingOptionId, budget }],
        }, TOKEN_PRICE);
        expectCanonical('create_media_buy', buy);
        return buy;
      };

      it('prices a single-rate forecast without a label, and booking matches it', async () => {
        await seedOne('seeded_one_rate', 'guaranteed', { cpm_only: 10 });
        const forecast = await forecastOf('seeded_one_rate', 1000);
        expect(forecast.forecast_range_unit).toBe('spend');
        expect(forecast.points[0].budget).toBe(1000);
        expect(forecast.points[0].label).toBeUndefined();
        expect(forecast.points[0].metrics.impressions.mid).toBe(100_000);
        expect(forecast.points[0].metrics.spend.mid).toBe(1000);
        const buy = await bookAt('inventory-forecast-one-rate-001', 'cpm_only', 1000, 'seeded_one_rate');
        expect(buy.packages[0].impressions).toBe(forecast.points[0].metrics.impressions.mid);
      });

      it('prices the forecast without a label when several options share one rate', async () => {
        await seedOne('seeded_equal_rates', 'guaranteed', { cpm_a: 10, cpm_b: 10 });
        const forecast = await forecastOf('seeded_equal_rates', 1000);
        expect(forecast.forecast_range_unit).toBe('spend');
        expect(forecast.points[0].budget).toBe(1000);
        expect(forecast.points[0].label).toBeUndefined();
        expect(forecast.points[0].metrics.spend.mid).toBe(1000);
        const buy = await bookAt('inventory-forecast-equal-rates-1', 'cpm_b', 1000, 'seeded_equal_rates');
        expect(buy.packages[0].impressions).toBe(forecast.points[0].metrics.impressions.mid);
      });

      it('labels an auction forecast with the first floor it is priced at', async () => {
        await seedOne('seeded_two_floors', 'non_guaranteed', { floor_one: 1, floor_ten: 10 });
        const forecast = await forecastOf('seeded_two_floors', 1000);
        expect(forecast.forecast_range_unit).toBe('spend');
        expect(forecast.points[0].budget).toBe(1000);
        expect(forecast.points[0].label).toBe('Priced at pricing option floor_one');
        expect(forecast.points[0].metrics.spend).toBeDefined();
      });

      it('labels the forecast with the full sentence when it is exactly 128 characters', async () => {
        const firstId = 'p'.repeat(103);
        await seedOne('seeded_label_103', 'guaranteed', { [firstId]: 1, cpm_ten_label: 10 });
        const forecast = await forecastOf('seeded_label_103', 1000);
        expect(forecast.points[0].label).toBe(`Priced at pricing option ${firstId}`);
        expect(forecast.points[0].label).toHaveLength(128);
        expect(forecast.points[0].metrics.impressions.mid).toBe(1_000_000);
      });

      it('falls back to the bare id when the sentence would pass 128 characters', async () => {
        const firstId = 'q'.repeat(104);
        await seedOne('seeded_label_104', 'guaranteed', { [firstId]: 1, cpm_ten_label: 10 });
        const forecast = await forecastOf('seeded_label_104', 1000);
        expect(forecast.points[0].label).toBe(firstId);
        expect(forecast.points[0].metrics.impressions.mid).toBe(1_000_000);
      });

      it('labels the forecast by position when the first option\'s id is too long to name', async () => {
        await seedOne('seeded_label_129', 'guaranteed', { ['r'.repeat(129)]: 1, ['s'.repeat(129)]: 10 });
        const forecast = await forecastOf('seeded_label_129', 100);
        expect(forecast.points[0].label).toBe('Priced at the first pricing option listed');
        expect(forecast.points[0].metrics.impressions.mid).toBe(100_000);
        expect(forecast.points[0].metrics.spend.mid).toBe(100);
        const buy = await bookAt('inventory-forecast-long-id-0001', 'r'.repeat(129), 100, 'seeded_label_129');
        expect(buy.packages[0].impressions).toBe(forecast.points[0].metrics.impressions.mid);
      });

      it('prices an auction forecast at the placements\' lowest floor when the first option has none', async () => {
        expect((await controller('seed_product', {
          product_id: 'seeded_no_floor',
          fixture: {
            delivery_type: 'non_guaranteed',
            channels: ['display'],
            name: 'seeded_no_floor',
            format_options: [{ format_option_id: 'display_300x250', format_kind: 'image', params: { width: 300, height: 250 } }],
          },
        })).success).toBe(true);
        for (const [id, fixture] of [
          ['floor_none', { pricing_model: 'cpm', currency: 'USD' }],
          ['floor_ten', { pricing_model: 'cpm', currency: 'USD', floor_price: 10 }],
        ] as const) {
          const seeded = await controller('seed_pricing_option', { product_id: 'seeded_no_floor', pricing_option_id: id, fixture });
          expect(seeded.success, JSON.stringify(seeded).slice(0, 300)).toBe(true);
        }
        const forecast = await forecastOf('seeded_no_floor', 1000);
        expect(forecast.points[0].label).toBe('Priced at pricing option floor_none');
        expect(forecast.points[0].metrics.spend.mid).toBe(1000);
        // A $10 floor would buy exactly 100,000 at most.
        expect(forecast.points[0].metrics.impressions.mid).toBeGreaterThan(100_000);
      });

      const delivered = async (mediaBuyId: string) => {
        const delivery = await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [mediaBuyId] }, TOKEN_PRICE);
        expectCanonical('get_media_buy_delivery', delivery);
        return delivery.media_buy_deliveries[0].totals as Structured;
      };

      it('derives the goal and spend from the selected option, not the first', async () => {
        const budget = 1000;
        // Discovery prices the forecast at the first option and names it.
        const forecast = await forecastOf('seeded_two_rates', budget);
        expect(forecast.forecast_range_unit).toBe('spend');
        expect(forecast.points[0].budget).toBe(budget);
        expect(forecast.points[0].label).toBe('Priced at pricing option cpm_one');
        expect(forecast.points[0].metrics.spend.mid).toBe(budget);
        expect(forecast.points[0].metrics.impressions.mid).toBe(1_000_000);
        const second = await bookAt('inventory-goal-price-second-1', 'cpm_ten', budget);
        expect(second.packages[0].impressions).toBe(Math.floor((budget * 1000) / 10));
        const first = await bookAt('inventory-goal-price-first-01', 'cpm_one', budget);
        expect(first.packages[0].impressions).toBe(Math.floor((budget * 1000) / 1));
        expect(first.packages[0].impressions).toBe(forecast.points[0].metrics.impressions.mid);

        const clock = await controller('sandbox_clock', { operation: 'advance_time', by: 'P40D' });
        expect(clock.success, JSON.stringify(clock).slice(0, 500)).toBe(true);
        const priced = await delivered(second.media_buy_id);
        expect(priced.impressions).toBeGreaterThan(0);
        expect(priced.spend).toBeCloseTo((priced.impressions * 10) / 1000, 0);
        const cheap = await delivered(first.media_buy_id);
        expect(cheap.spend).toBeCloseTo((cheap.impressions * 1) / 1000, 0);
      });
    });

    describe('/inventory-adserver multi-package updates', () => {
      const tenant = 'inventory-adserver';
      const TOKEN_GOAL = 'demo-inventory-goal-update-v1';
      const product = 'ros_display_guaranteed';
      const option = 'ros_display_guaranteed_cpm';
      beforeAll(() => prepare(tenant, TOKEN_GOAL));
      const update = (key: string, patch: Record<string, unknown>) =>
        call(tenant, 'update_media_buy', { idempotency_key: key, account: ACCOUNT, ...patch }, TOKEN_GOAL);
      const reread = async (id: string) =>
        (await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [id] }, TOKEN_GOAL)).media_buys[0] as Structured;
      const pair = async (key: string, goals: number[]) => {
        const created = await call(tenant, 'create_media_buy', {
          idempotency_key: key, account: ACCOUNT, brand: BRAND, ...times,
          packages: goals.map(impressions => ({ product_id: product, pricing_option_id: option, budget: 1_000_000, impressions })),
        }, TOKEN_GOAL);
        expectCanonical('create_media_buy', created);
        return created;
      };

      it('applies raises after the decreases of the same request, in either package order', async () => {
        const open = await available(tenant, TOKEN_GOAL, product);
        const a = Math.floor(open / 2);
        // What is left beside the first half: the half paces to expected traffic, so it reads a little under the exact remainder.
        const first = await pair('inventory-goal-update-half-001', [a]);
        const b = await available(tenant, TOKEN_GOAL, product);
        expect(b).toBeLessThan(open - a);
        expect(b).toBeGreaterThan(Math.floor((open - a) * 0.9));
        expectCanonical('update_media_buy', await update('inventory-goal-update-half-002', { media_buy_id: first.media_buy_id, canceled: true }));
        const created = await pair('inventory-goal-update-pair-001', [a, b]);
        const [idA, idB] = created.packages.map((pkg: Structured) => pkg.package_id);
        // Steps wider than the tolerance, so the exchange does not depend on where the bisection stopped.
        const step = Math.max(1, Math.floor(0.0005 * open));
        expect(await available(tenant, TOKEN_GOAL, product)).toBeLessThanOrEqual(Math.max(1, Math.floor(0.0005 * open)));

        const swap = await update('inventory-goal-update-swap-001', {
          media_buy_id: created.media_buy_id,
          packages: [{ package_id: idA, impressions: a + step }, { package_id: idB, impressions: b - 2 * step }],
        });
        expectCanonical('update_media_buy', swap);
        const back = await update('inventory-goal-update-swap-002', {
          media_buy_id: created.media_buy_id,
          packages: [{ package_id: idB, impressions: b }, { package_id: idA, impressions: a }],
        });
        expectCanonical('update_media_buy', back);
        expect((await reread(created.media_buy_id)).packages.map((pkg: Structured) => pkg.impressions)).toEqual([a, b]);

        const both = await update('inventory-goal-update-both-0001', {
          media_buy_id: created.media_buy_id,
          packages: [{ package_id: idA, impressions: a + step }, { package_id: idB, impressions: b + step }],
        });
        expect(errorOf(both)).toMatchObject({ code: 'PRODUCT_UNAVAILABLE' });
        expect((await reread(created.media_buy_id)).packages.map((pkg: Structured) => pkg.impressions)).toEqual([a, b]);
        expect(await available(tenant, TOKEN_GOAL, product)).toBeLessThanOrEqual(Math.max(1, Math.floor(0.0005 * open)));
        // Free the market for the next test.
        expectCanonical('update_media_buy', await update('inventory-goal-update-free-0001', { media_buy_id: created.media_buy_id, canceled: true }));
      });

      it('lets a cancellation take precedence over the other fields of its level', async () => {
        const open = await available(tenant, TOKEN_GOAL, product);
        const rootBuy = await pair('inventory-goal-update-root-0001', [1000]);
        const root = await update('inventory-goal-update-root-0002', {
          media_buy_id: rootBuy.media_buy_id, canceled: true,
          packages: [{ package_id: rootBuy.packages[0].package_id, impressions: open * 10 }],
        });
        expectCanonical('update_media_buy', root);
        expect((await reread(rootBuy.media_buy_id)).status).toBe('canceled');

        const pkgBuy = await pair('inventory-goal-update-pkg-00001', [1000, 1000]);
        const [x, y] = pkgBuy.packages.map((pkg: Structured) => pkg.package_id);
        const pkgCancel = await update('inventory-goal-update-pkg-00002', {
          media_buy_id: pkgBuy.media_buy_id, packages: [{ package_id: x, canceled: true, impressions: open * 10 }],
        });
        expectCanonical('update_media_buy', pkgCancel);
        const packages = (await reread(pkgBuy.media_buy_id)).packages as Structured[];
        expect(packages.find(pkg => pkg.package_id === x)).toMatchObject({ canceled: true });
        expect(packages.find(pkg => pkg.package_id === y)?.canceled).not.toBe(true);
      });
    });

    describe('/inventory-adserver flight-end changes', () => {
      const tenant = 'inventory-adserver';
      const TOKEN_GOAL = 'demo-inventory-goal-flightend-v1';
      const product = 'ros_display_guaranteed';
      const option = 'ros_display_guaranteed_cpm';
      const twoWeeks = '2027-02-15T00:00:00Z';
      beforeAll(() => prepare(tenant, TOKEN_GOAL));
      const update = (key: string, patch: Record<string, unknown>) =>
        call(tenant, 'update_media_buy', { idempotency_key: key, account: ACCOUNT, ...patch }, TOKEN_GOAL);
      const reread = async (id: string) =>
        (await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [id] }, TOKEN_GOAL)).media_buys[0] as Structured;
      const goalOf = (buy: Structured) => buy.packages[0].impressions as number;
      const bookShare = async (key: string, share: number) => {
        const open = await available(tenant, TOKEN_GOAL, product);
        const created = await book(tenant, TOKEN_GOAL, key, product, option, Math.floor(open * share));
        expectCanonical('create_media_buy', created);
        return { created, goal: Math.floor(open * share) };
      };

      it('refuses a shortened end a goal cannot fit, and leaves the buy as it was', async () => {
        const { created, goal } = await bookShare('inventory-goal-end-refuse-001', 0.75);
        const before = await reread(created.media_buy_id);
        const refused = await update('inventory-goal-end-refuse-002', { media_buy_id: created.media_buy_id, end_time: twoWeeks });
        expect(errorOf(refused)).toMatchObject({ code: 'PRODUCT_UNAVAILABLE', field: 'end_time', recovery: 'correctable' });
        const after = await reread(created.media_buy_id);
        expect(after).toEqual(before);
        expect(goalOf(after)).toBe(goal);
        expectCanonical('update_media_buy', await update('inventory-goal-end-refuse-003', { media_buy_id: created.media_buy_id, canceled: true }));
      });

      it('accepts a shortened end the goal still fits', async () => {
        const { created } = await bookShare('inventory-goal-end-fit-00001', 0.2);
        const shortened = await update('inventory-goal-end-fit-00002', { media_buy_id: created.media_buy_id, end_time: twoWeeks });
        expectCanonical('update_media_buy', shortened);
        expect((await reread(created.media_buy_id)).end_time).toBe('2027-02-15T00:00:00.000Z');
        expectCanonical('update_media_buy', await update('inventory-goal-end-fit-00003', { media_buy_id: created.media_buy_id, canceled: true }));
      });

      it('accepts a shortened end together with a lowered goal that fits it', async () => {
        const { created } = await bookShare('inventory-goal-end-lower-0001', 0.75);
        const lowered = Math.floor((await available(tenant, TOKEN_GOAL, product)) * 0.1);
        const both = await update('inventory-goal-end-lower-0002', {
          media_buy_id: created.media_buy_id, end_time: twoWeeks,
          packages: [{ package_id: created.packages[0].package_id, impressions: lowered }],
        });
        expectCanonical('update_media_buy', both);
        const after = await reread(created.media_buy_id);
        expect(goalOf(after)).toBe(lowered);
        expect(after.end_time).toBe('2027-02-15T00:00:00.000Z');
        expectCanonical('update_media_buy', await update('inventory-goal-end-lower-0003', { media_buy_id: created.media_buy_id, canceled: true }));
      });

      it('weighs a raised goal and a shortened end together', async () => {
        const { created, goal } = await bookShare('inventory-goal-end-raise-0001', 0.2);
        const originalEnd = times.end_time;
        const open = goal * 5;
        const raise = Math.floor(open * 0.7);
        const packages = [{ package_id: created.packages[0].package_id, impressions: raise }];
        // Each change fits on its own.
        expectCanonical('update_media_buy', await update('inventory-goal-end-raise-0002', { media_buy_id: created.media_buy_id, packages }));
        expectCanonical('update_media_buy', await update('inventory-goal-end-raise-0003', {
          media_buy_id: created.media_buy_id, packages: [{ package_id: created.packages[0].package_id, impressions: goal }],
        }));
        expectCanonical('update_media_buy', await update('inventory-goal-end-raise-0004', { media_buy_id: created.media_buy_id, end_time: twoWeeks }));
        expectCanonical('update_media_buy', await update('inventory-goal-end-raise-0005', { media_buy_id: created.media_buy_id, end_time: originalEnd }));
        const before = await reread(created.media_buy_id);
        const together = await update('inventory-goal-end-raise-0006', { media_buy_id: created.media_buy_id, end_time: twoWeeks, packages });
        expect(errorOf(together)).toMatchObject({ code: 'PRODUCT_UNAVAILABLE' });
        expect(await reread(created.media_buy_id)).toEqual(before);
        expectCanonical('update_media_buy', await update('inventory-goal-end-raise-0007', { media_buy_id: created.media_buy_id, canceled: true }));
      });
    });

    describe('/inventory-adserver share-of-voice flight-end changes', () => {
      const tenant = 'inventory-adserver';
      const TOKEN_SOV = 'demo-inventory-sov-end-v1';
      const product = 'homepage_takeover_daily';
      const option = 'homepage_takeover_daily_cpm';
      beforeAll(() => prepare(tenant, TOKEN_SOV));
      const update = (key: string, patch: Record<string, unknown>) =>
        call(tenant, 'update_media_buy', { idempotency_key: key, account: ACCOUNT, ...patch }, TOKEN_SOV);
      const reread = async (id: string) =>
        (await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [id] }, TOKEN_SOV)).media_buys[0] as Structured;
      const takeover = async (key: string, start: string, end: string) => {
        const created = await call(tenant, 'create_media_buy', {
          idempotency_key: key, account: ACCOUNT, brand: BRAND, start_time: start, end_time: end,
          packages: [{ product_id: product, pricing_option_id: option, budget: 50_000 }],
        }, TOKEN_SOV);
        expectCanonical('create_media_buy', created);
        return created;
      };
      const cancel = async (key: string, id: string) =>
        expectCanonical('update_media_buy', await update(key, { media_buy_id: id, canceled: true }));

      it('refuses an extension into days another takeover has sold, and leaves the buy as it was', async () => {
        const first = await takeover('inventory-sov-end-sold-a-001', '2027-02-01T00:00:00Z', '2027-02-11T00:00:00Z');
        const second = await takeover('inventory-sov-end-sold-b-001', '2027-02-21T00:00:00Z', '2027-03-01T00:00:00Z');
        const before = await reread(first.media_buy_id);
        const refused = await update('inventory-sov-end-sold-a-002', { media_buy_id: first.media_buy_id, end_time: '2027-02-26T00:00:00Z' });
        expect(errorOf(refused)).toMatchObject({ code: 'PRODUCT_UNAVAILABLE', field: 'end_time', recovery: 'correctable' });
        expect(await reread(first.media_buy_id)).toEqual(before);
        await cancel('inventory-sov-end-sold-a-003', first.media_buy_id);
        await cancel('inventory-sov-end-sold-b-002', second.media_buy_id);
      });

      it('accepts an extension that stops short of the next takeover, and a shortening', async () => {
        const first = await takeover('inventory-sov-end-fit-a-0001', '2027-02-01T00:00:00Z', '2027-02-11T00:00:00Z');
        const second = await takeover('inventory-sov-end-fit-b-0001', '2027-02-21T00:00:00Z', '2027-03-01T00:00:00Z');
        const extended = await update('inventory-sov-end-fit-a-0002', { media_buy_id: first.media_buy_id, end_time: '2027-02-21T00:00:00Z' });
        expectCanonical('update_media_buy', extended);
        expect((await reread(first.media_buy_id)).end_time).toBe('2027-02-21T00:00:00.000Z');
        const shortened = await update('inventory-sov-end-fit-a-0003', { media_buy_id: first.media_buy_id, end_time: '2027-02-06T00:00:00Z' });
        expectCanonical('update_media_buy', shortened);
        expect((await reread(first.media_buy_id)).end_time).toBe('2027-02-06T00:00:00.000Z');
        await cancel('inventory-sov-end-fit-a-0004', first.media_buy_id);
        await cancel('inventory-sov-end-fit-b-0002', second.media_buy_id);
      });
    });

    describe('/inventory-content share-of-voice flight-end changes', () => {
      const tenant = 'inventory-content';
      const TOKEN_SOV = 'demo-inventory-sov-content-v1';
      const podcast = { product_id: 'morning_brief_midroll', pricing_option_id: 'morning_brief_midroll_cpm', budget: 5000 };
      const newsletter = { product_id: 'weekly_dispatch_sponsor', pricing_option_id: 'weekly_dispatch_sponsor_cpm', budget: 5000 };
      beforeAll(() => prepare(tenant, TOKEN_SOV));

      // A podcast sponsorship serves until its audience has built over 30 days and a newsletter's over 3, so one end_time
      // shortens one of the two and extends the other.
      // This guards acceptance in both package orders, not the sort itself.
      it.each([
        ['podcast then newsletter', [podcast, newsletter]],
        ['newsletter then podcast', [newsletter, podcast]],
      ])('accepts one end_time that shortens one sponsorship and extends the other (%s)', async (label, packages) => {
        const key = label.split(' ')[0];
        const created = await call(tenant, 'create_media_buy', {
          idempotency_key: `inventory-sov-content-${key}-0001`, account: ACCOUNT, brand: BRAND, ...times, packages,
        }, TOKEN_SOV);
        expectCanonical('create_media_buy', created);
        const moved = await call(tenant, 'update_media_buy', {
          idempotency_key: `inventory-sov-content-${key}-0002`, account: ACCOUNT, media_buy_id: created.media_buy_id, end_time: '2027-03-15T00:00:00Z',
        }, TOKEN_SOV);
        expectCanonical('update_media_buy', moved);
        const reread = (await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [created.media_buy_id] }, TOKEN_SOV)).media_buys[0] as Structured;
        expect(reread.packages.map((pkg: Structured) => pkg.end_time)).toEqual(['2027-03-15T00:00:00.000Z', '2027-03-15T00:00:00.000Z']);
        expectCanonical('update_media_buy', await call(tenant, 'update_media_buy', {
          idempotency_key: `inventory-sov-content-${key}-0003`, account: ACCOUNT, media_buy_id: created.media_buy_id, canceled: true,
        }, TOKEN_SOV));
      });
    });

    describe('/inventory-adserver resent end_time on a drifted buy', () => {
      const tenant = 'inventory-adserver';
      const TOKEN_GOAL = 'demo-inventory-goal-resend-v1';
      const product = 'ros_display_guaranteed';
      const option = 'ros_display_guaranteed_cpm';
      beforeAll(() => prepare(tenant, TOKEN_GOAL));

      it('accepts a resend of the current end_time on a two-package buy that has fallen behind', async () => {
        const open = await available(tenant, TOKEN_GOAL, product);
        // The first package paces to expected traffic and leaves about 4% less than the subtraction, so the pair fits up to 48.9% each.
        const goal = Math.floor(open * 0.48);
        const created = await call(tenant, 'create_media_buy', {
          idempotency_key: 'inventory-goal-resend-a-0001', account: ACCOUNT, brand: BRAND, ...times,
          packages: [
            { product_id: product, pricing_option_id: option, budget: 1_000_000, impressions: goal },
            { product_id: product, pricing_option_id: option, budget: 1_000_000, impressions: goal },
          ],
        }, TOKEN_GOAL);
        expectCanonical('create_media_buy', created);

        const clock = await call(tenant, 'comply_test_controller', {
          scenario: 'sandbox_clock', account: ACCOUNT, params: { operation: 'advance_time', to: '2027-02-12T00:00:00Z' },
        }, TOKEN_GOAL);
        expect(clock.success, JSON.stringify(clock).slice(0, 500)).toBe(true);

        const resent = await call(tenant, 'update_media_buy', {
          idempotency_key: 'inventory-goal-resend-a-0002', account: ACCOUNT, media_buy_id: created.media_buy_id, end_time: times.end_time,
        }, TOKEN_GOAL);
        expectCanonical('update_media_buy', resent);
        expectCanonical('update_media_buy', await call(tenant, 'update_media_buy', {
          idempotency_key: 'inventory-goal-resend-a-0003', account: ACCOUNT, media_buy_id: created.media_buy_id, canceled: true,
        }, TOKEN_GOAL));
      });
    });

    describe('/inventory-adserver mid-flight window', () => {
      const tenant = 'inventory-adserver';
      const TOKEN_GOAL = 'demo-inventory-goal-window-v1';
      const product = 'ros_display_guaranteed';
      beforeAll(() => prepare(tenant, TOKEN_GOAL));

      it('holds only the in-window part of a booking when the forecast opens mid-flight', async () => {
        const mid = async (window: Record<string, string>) => {
          const offer = await call(tenant, 'get_products', { buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters: window }, TOKEN_GOAL);
          return offer.products.find((p: Structured) => p.product_id === product).forecast.points[0].metrics.impressions.mid as number;
        };
        const late = { start_date: '2027-02-15', end_date: '2027-02-28' };
        const open = await available(tenant, TOKEN_GOAL, product);
        const lateBefore = await mid(late);
        const share = Math.floor(open * 0.75);
        expectCanonical('create_media_buy', await book(tenant, TOKEN_GOAL, 'inventory-goal-window-a-00001', product, 'ros_display_guaranteed_cpm', share));

        const lateAfter = await mid(late);
        // The whole goal used to land in the late window, leaving nothing.
        expect(lateAfter).toBeGreaterThan(0);
        expect(lateAfter).toBeGreaterThan(lateBefore - share);
        expect(lateAfter).toBeLessThan(lateBefore);
      });
    });

    describe('/inventory-content', () => {
      const tenant = 'inventory-content';
      const TOKEN_GOAL = 'demo-inventory-goal-content-v1';
      const product = 'seeded_goal_display';
      const option = 'seeded_goal_display_cpm';
      beforeAll(async () => {
        await prepare(tenant, TOKEN_GOAL);
        // Every built-in product here is an exclusive sponsorship; a seeded
        // guaranteed product is the one that books against an impression goal.
        const seeded = await call(tenant, 'comply_test_controller', {
          scenario: 'seed_product', account: ACCOUNT,
          params: {
            product_id: product,
            fixture: {
              delivery_type: 'guaranteed',
              channels: ['display'],
              name: 'Seeded goal display',
              format_options: [{ format_option_id: 'display_300x250', format_kind: 'image', params: { width: 300, height: 250 } }],
            },
          },
        }, TOKEN_GOAL);
        expect(seeded.success, JSON.stringify(seeded).slice(0, 500)).toBe(true);
      });

      it('refuses a goal over the forecast and a second 75% goal', async () => {
        const open = await available(tenant, TOKEN_GOAL, product);
        expect(open).toBeGreaterThan(0);
        const over = open + 1;
        const refused = await book(tenant, TOKEN_GOAL, 'inventory-goal-content-over-0001', product, option, over);
        expect(errorOf(refused)).toMatchObject({ code: 'PRODUCT_UNAVAILABLE', field: 'packages[0].impressions' });

        const share = Math.floor(open * 0.75);
        expectCanonical('create_media_buy', await book(tenant, TOKEN_GOAL, 'inventory-goal-content-a-00001', product, option, share));
        const second = await book(tenant, TOKEN_GOAL, 'inventory-goal-content-b-00001', product, option, share);
        expect(errorOf(second)).toMatchObject({ code: 'PRODUCT_UNAVAILABLE', field: 'packages[0].impressions' });
      });

      it('refuses a sponsorship that would leave a goal on the same cells short', async () => {
        const open = await available(tenant, TOKEN_GOAL, product);
        const goal = await book(tenant, TOKEN_GOAL, 'inventory-goal-content-c-00001', product, option, open);
        expectCanonical('create_media_buy', goal);
        const sponsorship = await call(tenant, 'create_media_buy', {
          idempotency_key: 'inventory-goal-content-sov-0001', account: ACCOUNT, brand: BRAND, ...times,
          packages: [{ product_id: 'weekly_dispatch_sponsor', pricing_option_id: 'weekly_dispatch_sponsor_cpm', budget: 5000 }],
        }, TOKEN_GOAL);
        expect(errorOf(sponsorship)).toMatchObject({ code: 'PRODUCT_UNAVAILABLE' });
        expect(errorOf(sponsorship).message).toContain('other guaranteed bookings short');
        const kept = (await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [goal.media_buy_id] }, TOKEN_GOAL)).media_buys[0];
        expect(kept.packages[0].impressions).toBe(open);
      });
    });
  });

  describe('simulated delivery (#9151)', () => {
    const tenant = 'inventory-adserver';
    const SIM_TOKEN = 'demo-inventory-simulate-v1';
    const flight = { start_time: '2027-01-01T00:00:00Z', end_time: '2027-01-31T00:00:00Z' };
    const controller = (scenario: string, params: Record<string, unknown>, token = SIM_TOKEN) =>
      call(tenant, 'comply_test_controller', { scenario, account: ACCOUNT, params }, token);
    const advance = async (params: Record<string, unknown>) => {
      const moved = await controller('sandbox_clock', { operation: 'advance_time', ...params });
      expect(moved.success, JSON.stringify(moved).slice(0, 500)).toBe(true);
    };
    let n = 0;
    const book = async (packages: Array<Record<string, unknown>>) => {
      const buy = await call(tenant, 'create_media_buy', {
        idempotency_key: `inventory-simulate-buy-${String(++n).padStart(8, '0')}`, account: ACCOUNT, brand: BRAND, ...flight, packages,
      }, SIM_TOKEN);
      expectCanonical('create_media_buy', buy);
      return buy;
    };
    const twoPackages = () => book([
      { product_id: 'sports_hero_guaranteed', pricing_option_id: 'sports_hero_guaranteed_cpm', budget: 3000, impressions: 5000 },
      { product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 1000, impressions: 2500 },
    ]);
    const delivery = async (...ids: string[]) => {
      const result = await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: ids }, SIM_TOKEN);
      expectCanonical('get_media_buy_delivery', result);
      return result.media_buy_deliveries as Structured[];
    };

    beforeAll(async () => {
      await provision(SIM_TOKEN);
      await advance({ to: '2026-12-31T12:00:00Z' });
    });

    it('lists simulate_delivery and simulate_budget_spend in list_scenarios and the capabilities', async () => {
      const listed = await controller('list_scenarios', {});
      expect(listed.scenarios).toEqual(expect.arrayContaining(['simulate_delivery', 'simulate_budget_spend']));
      const capabilities = await call(tenant, 'get_adcp_capabilities', {}, SIM_TOKEN);
      expect(capabilities.compliance_testing.scenarios).toEqual(expect.arrayContaining(['simulate_delivery', 'simulate_budget_spend']));
    });

    it('splits delivery across the live packages by budget, exactly, and reports it at once', async () => {
      const buy = await twoPackages();
      const [hero, ros] = buy.packages.map((pkg: Structured) => pkg.package_id);
      const result = await controller('simulate_delivery', {
        media_buy_id: buy.media_buy_id, impressions: 1001, clicks: 11, conversions: 3, reported_spend: { amount: 100.01, currency: 'USD' },
      });
      expect(result.success, JSON.stringify(result).slice(0, 500)).toBe(true);
      expect(result.simulated).toMatchObject({ impressions: 1001, clicks: 11, conversions: 3, reported_spend: { amount: 100.01, currency: 'USD' } });
      expect(result.cumulative).toMatchObject({ impressions: 1001, reported_spend: { amount: 100.01, currency: 'USD' } });

      const [row] = await delivery(buy.media_buy_id);
      const byPackage = Object.fromEntries(row.by_package.map((entry: Structured) => [entry.package_id, entry]));
      // 3000:1000, so 750.75 and 250.25; the largest remainder takes the odd one.
      expect(byPackage[hero].impressions).toBe(751);
      expect(byPackage[ros].impressions).toBe(250);
      expect(byPackage[hero].spend).toBe(75.01);
      expect(byPackage[ros].spend).toBe(25);
      expect(row.totals.impressions).toBe(1001);
      expect(row.totals.spend).toBe(100.01);
      expect(row.totals.clicks).toBe(11);
      expect(row.totals.conversions).toBe(3);

      // A second call adds to what is there.
      const again = await controller('simulate_delivery', { media_buy_id: buy.media_buy_id, impressions: 1000, reported_spend: { amount: 20, currency: 'USD' } });
      expect(again.cumulative).toMatchObject({ impressions: 2001, reported_spend: { amount: 120.01, currency: 'USD' } });
      expect((await delivery(buy.media_buy_id))[0].totals.impressions).toBe(2001);
    });

    it('prices impressions at each package rate when no reported_spend is given', async () => {
      const buy = await twoPackages();
      const result = await controller('simulate_delivery', { media_buy_id: buy.media_buy_id, impressions: 4000 });
      expect(result.success, JSON.stringify(result).slice(0, 500)).toBe(true);
      const [row] = await delivery(buy.media_buy_id);
      for (const entry of row.by_package) {
        expect(entry.spend).toBeCloseTo((entry.impressions * entry.rate) / 1000, 2);
      }
      expect(row.totals.spend).toBeCloseTo(row.by_package.reduce((sum: number, entry: Structured) => sum + entry.spend, 0), 2);
    });

    it('marks delivery final on the row and each package, and leaves provisional rows without finalized_at', async () => {
      const buy = await twoPackages();
      const id = buy.media_buy_id;
      await controller('simulate_delivery', { media_buy_id: id, impressions: 1000 });
      const [untouched] = await delivery(id);
      expect(untouched.is_final).toBeUndefined();
      expect(untouched.by_package[0].is_final).toBeUndefined();

      const provisional = await controller('simulate_delivery', { media_buy_id: id, impressions: 10, is_final: false, measurement_window: 'c7' });
      expect(provisional.success, JSON.stringify(provisional).slice(0, 500)).toBe(true);
      const [open] = await delivery(id);
      expect(open.is_final).toBe(false);
      expect(open.finalized_at).toBeUndefined();
      for (const entry of open.by_package) {
        expect(entry.is_final).toBe(false);
        expect(entry.finalized_at).toBeUndefined();
        expect(entry.measurement_window).toBe('c7');
      }

      const final = await controller('simulate_delivery', { media_buy_id: id, impressions: 10, is_final: true });
      expect(final.success).toBe(true);
      const [closed] = await delivery(id);
      expect(closed.is_final).toBe(true);
      expect(Number.isFinite(Date.parse(closed.finalized_at))).toBe(true);
      for (const entry of closed.by_package) {
        expect(entry).toMatchObject({ is_final: true, finalized_at: closed.finalized_at, measurement_window: 'c7' });
      }
    });

    it('takes finalized_at as final, and refuses it together with is_final false', async () => {
      const buy = await twoPackages();
      const id = buy.media_buy_id;
      const finalizedAt = '2026-12-31T06:00:00Z';
      const result = await controller('simulate_delivery', { media_buy_id: id, impressions: 10, finalized_at: finalizedAt });
      expect(result.success, JSON.stringify(result).slice(0, 500)).toBe(true);
      const [row] = await delivery(id);
      expect(row.is_final).toBe(true);
      expect(Date.parse(row.finalized_at)).toBe(Date.parse(finalizedAt));

      const conflict = await controller('simulate_delivery', { media_buy_id: id, impressions: 10, finalized_at: finalizedAt, is_final: false });
      expect(conflict.success).toBe(false);
      expect(conflict.error).toBe('INVALID_PARAMS');
    });

    it('refuses a currency mismatch, an unknown buy and a canceled buy', async () => {
      const buy = await twoPackages();
      const mismatch = await controller('simulate_delivery', { media_buy_id: buy.media_buy_id, impressions: 10, reported_spend: { amount: 5, currency: 'EUR' } });
      expect(mismatch.success).toBe(false);
      expect(mismatch.error).toBe('INVALID_PARAMS');
      expect((await delivery(buy.media_buy_id))[0].totals.impressions).toBe(0);

      const unknown = await controller('simulate_delivery', { media_buy_id: 'mb_does_not_exist', impressions: 10 });
      expect(unknown.success).toBe(false);
      expect(unknown.error).toBe('NOT_FOUND');

      const canceled = await call(tenant, 'update_media_buy', {
        idempotency_key: `inventory-simulate-cancel-${String(++n).padStart(8, '0')}`, account: ACCOUNT, media_buy_id: buy.media_buy_id, canceled: true,
      }, SIM_TOKEN);
      expect(canceled.media_buy_status).toBe('canceled');
      const refused = await controller('simulate_delivery', { media_buy_id: buy.media_buy_id, impressions: 10 });
      expect(refused.success).toBe(false);
      expect(refused.error).toBe('INVALID_STATE');
    });

    it('brings spend to exactly 95 then 100 percent of budget, and never lowers it', async () => {
      const buy = await twoPackages();
      const id = buy.media_buy_id;
      const spent = async () => {
        const [row] = await delivery(id);
        return Object.fromEntries(row.by_package.map((entry: Structured) => [entry.package_id, entry.spend]));
      };
      const [hero, ros] = buy.packages.map((pkg: Structured) => pkg.package_id);

      const at95 = await controller('simulate_budget_spend', { media_buy_id: id, spend_percentage: 95 });
      expect(at95.success, JSON.stringify(at95).slice(0, 500)).toBe(true);
      expect(at95.simulated).toMatchObject({ spend_percentage: 95, computed_spend: { amount: 3800, currency: 'USD' }, budget: { amount: 4000, currency: 'USD' } });
      expect(await spent()).toEqual({ [hero]: 2850, [ros]: 950 });

      const at100 = await controller('simulate_budget_spend', { media_buy_id: id, spend_percentage: 100 });
      expect(at100.success).toBe(true);
      expect(await spent()).toEqual({ [hero]: 3000, [ros]: 1000 });

      const lower = await controller('simulate_budget_spend', { media_buy_id: id, spend_percentage: 50 });
      expect(lower.success).toBe(true);
      expect(await spent()).toEqual({ [hero]: 3000, [ros]: 1000 });
      const [row] = await delivery(id);
      const impressions = row.totals.impressions;
      await controller('simulate_budget_spend', { media_buy_id: id, spend_percentage: 10 });
      expect((await delivery(id))[0].totals.impressions).toBe(impressions);
    });

    it('refuses a spend_percentage outside 0 to 100', async () => {
      const buy = await twoPackages();
      for (const spend_percentage of [-1, 100.5, 101]) {
        const result = await controller('simulate_budget_spend', { media_buy_id: buy.media_buy_id, spend_percentage });
        expect(result.success, String(spend_percentage)).toBe(false);
        expect(result.error).toBe('INVALID_PARAMS');
      }
      expect((await delivery(buy.media_buy_id))[0].totals.spend).toBe(0);
    });

    it('spends every live buy on an account when given account_id', async () => {
      const first = await twoPackages();
      const second = await book([{ product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 500, impressions: 1000 }]);
      // A natural-key account resolves to a synthetic id on the brand domain.
      const result = await controller('simulate_budget_spend', { account_id: `synthetic_${BRAND.domain}`, spend_percentage: 100 });
      expect(result.success, JSON.stringify(result).slice(0, 500)).toBe(true);
      const rows = await delivery(first.media_buy_id, second.media_buy_id);
      expect(rows.map(row => row.totals.spend)).toEqual([4000, 500]);
    });

    it('never pushes an auction package past its budget as the clock advances after an injection', async () => {
      const buy = await book([{ product_id: 'preroll_auction', pricing_option_id: 'preroll_auction_cpm', budget: 1000, bid_price: 10 }]);
      const id = buy.media_buy_id;
      const injected = await controller('simulate_budget_spend', { media_buy_id: id, spend_percentage: 60 });
      expect(injected.success, JSON.stringify(injected).slice(0, 500)).toBe(true);
      await advance({ to: '2027-02-05T12:00:00Z' });
      const [row] = await delivery(id);
      expect(row.totals.spend).toBeGreaterThanOrEqual(600);
      expect(row.totals.spend).toBeLessThanOrEqual(1000);
      for (const entry of row.by_package) expect(entry.spend).toBeLessThanOrEqual(1000);
      // Spend is the change in rounded cumulative spend, so the days add up to the total.
      const days = row.daily_breakdown.reduce((sum: number, day: Structured) => sum + day.spend, 0);
      expect(days).toBeCloseTo(row.totals.spend, 2);
    });

    it('discards simulated delivery with the market on reset_state', async () => {
      const RESET_TOKEN = 'demo-inventory-simulate-reset-v1';
      await provision(RESET_TOKEN);
      const run = (scenario: string, params: Record<string, unknown>) =>
        call(tenant, 'comply_test_controller', { scenario, account: ACCOUNT, params }, RESET_TOKEN);
      expect((await run('sandbox_clock', { operation: 'advance_time', to: '2026-12-31T12:00:00Z' })).success).toBe(true);
      const buy = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-simulate-reset-buy-001', account: ACCOUNT, brand: BRAND, ...flight,
        packages: [{ product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 1000, impressions: 50_000 }],
      }, RESET_TOKEN);
      expect((await run('simulate_delivery', { media_buy_id: buy.media_buy_id, impressions: 500 })).success).toBe(true);
      const reported = await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [buy.media_buy_id] }, RESET_TOKEN);
      expect(reported.media_buy_deliveries[0].totals.impressions).toBe(500);

      expect((await run('reset_state', {})).success).toBe(true);
      expect((await call(tenant, 'get_media_buys', { account: ACCOUNT }, RESET_TOKEN)).media_buys).toHaveLength(0);
      expect((await run('simulate_delivery', { media_buy_id: buy.media_buy_id, impressions: 500 })).error).toBe('NOT_FOUND');
    });
  });

  describe('seeded format options (#9152)', () => {
    const FORMAT_TOKEN = 'demo-inventory-seeded-formats-v1';
    const PLAIN_TOKEN = 'demo-inventory-seeded-formats-plain-v1';
    const formatId = (id: string) => ({ agent_url: getAgentUrl(), id });
    const CTAS = ['SHOP_NOW', 'LEARN_MORE'];
    const fixture = {
      delivery_type: 'non_guaranteed',
      channels: ['display'],
      name: 'Seeded feed and carousel',
      format_options: [
        { format_option_id: 'seeded_carousel', format_kind: 'image_carousel', params: { cta_values: CTAS } },
        { format_option_id: 'seeded_native', format_kind: 'native_in_feed', params: { title_max_chars: 20, cta_values: CTAS } },
        { format_option_id: 'seeded_rect', format_kind: 'image', params: { width: 300, height: 250 } },
        { format_option_id: 'seeded_pub_carousel', format_kind: 'image_carousel', publisher_domain: 'pub.example', params: {} },
      ],
    };
    const controller = (tenant: string, scenario: string, params: Record<string, unknown>, token = FORMAT_TOKEN) =>
      call(tenant, 'comply_test_controller', { scenario, account: ACCOUNT, params }, token);
    let key = 0;
    const sync = (tenant: string, creatives: Structured[], token = FORMAT_TOKEN, extra: Record<string, unknown> = {}) =>
      call(tenant, 'sync_creatives', { idempotency_key: `inventory-seeded-formats-${String(++key).padStart(8, '0')}`, account: ACCOUNT, creatives, ...extra }, token);
    const carousel = (id: string, ctas: string[], option = 'seeded_carousel') => ({
      creative_id: id, name: id, format_kind: 'image_carousel', format_option_ref: { scope: 'product', format_option_id: option },
      assets: {
        cards: ctas.map((cta, index) => ({
          asset_type: 'card', headline: `Card ${index + 1}`, cta,
          media: { asset_type: 'image', url: `https://cdn.inventory-buyer.example/${id}-${index}.jpg`, width: 1080, height: 1080 },
        })),
      },
    });
    const native = (id: string, title = 'Short title') => ({
      creative_id: id, name: id, format_kind: 'native_in_feed', format_option_ref: { scope: 'product', format_option_id: 'seeded_native' },
      assets: {
        title: { asset_type: 'text', content: title },
        cta: { asset_type: 'text', content: 'SHOP_NOW' },
        landing_page_url: { asset_type: 'url', url: 'https://inventory-buyer.example/landing' },
      },
    });
    const image300 = (id: string) => ({
      creative_id: id, name: id, format_kind: 'image',
      assets: {
        image: { asset_type: 'image', url: `https://cdn.inventory-buyer.example/${id}.png`, width: 300, height: 250 },
        click_url: { asset_type: 'url', url: 'https://inventory-buyer.example/landing' },
      },
    });

    beforeAll(async () => {
      await provision(FORMAT_TOKEN);
      await provision(PLAIN_TOKEN);
      for (const tenant of ['inventory-adserver', 'inventory-content']) {
        const seeded = await controller(tenant, 'seed_product', { product_id: 'seeded_formats', fixture });
        expect(seeded.success, JSON.stringify(seeded).slice(0, 500)).toBe(true);
        expect((await controller(tenant, 'seed_pricing_option', {
          product_id: 'seeded_formats', pricing_option_id: 'cpm_formats', fixture: { pricing_model: 'cpm', currency: 'USD', floor_price: 4 },
        })).success).toBe(true);
      }
    });

    it('refuses a carousel card cta outside cta_values, naming the field and the allowed values', async () => {
      const result = await sync('inventory-adserver', [carousel('carousel_bad', ['SHOP_NOW', 'SHOP_NOW', 'BUY_ME'])]);
      const error = result.errors?.[0] ?? result.adcp_error;
      expect(error, JSON.stringify(result).slice(0, 800)).toMatchObject({ code: 'CREATIVE_VALUE_NOT_ALLOWED', field: 'creatives[0].assets.cards[2].cta' });
      expect(error.details.allowed_values).toEqual(CTAS);
    });

    it('accepts a carousel with declared ctas and lists it by format_kind and format_option_ref', async () => {
      const result = await sync('inventory-adserver', [carousel('carousel_good', ['SHOP_NOW', 'LEARN_MORE'])]);
      expect(result.errors, JSON.stringify(result).slice(0, 800)).toBeUndefined();
      expect(result.creatives[0]).toMatchObject({ creative_id: 'carousel_good', action: 'created' });
      const listed = await call('inventory-adserver', 'list_creatives', { account: ACCOUNT, filters: { creative_ids: ['carousel_good'] } }, FORMAT_TOKEN);
      expectCanonical('list_creatives', listed);
      expect(listed.creatives[0]).toMatchObject({ format_kind: 'image_carousel', format_option_ref: { scope: 'product', format_option_id: 'seeded_carousel' } });
      expect(listed.creatives[0].format_id).toBeUndefined();
    });

    it('lists a publisher-catalog option with scope publisher', async () => {
      const ref = { scope: 'publisher', publisher_domain: 'pub.example', format_option_id: 'seeded_pub_carousel' };
      const creative = { ...carousel('carousel_pub', ['ANYTHING']), format_option_ref: ref };
      const result = await sync('inventory-adserver', [creative]);
      expect(result.errors, JSON.stringify(result).slice(0, 800)).toBeUndefined();
      const listed = await call('inventory-adserver', 'list_creatives', { account: ACCOUNT, filters: { creative_ids: ['carousel_pub'] } }, FORMAT_TOKEN);
      expect(listed.creatives[0].format_option_ref).toEqual(ref);
    });

    it('holds a native creative to the declared params, and accepts a conforming one on both tenants', async () => {
      for (const tenant of ['inventory-adserver', 'inventory-content']) {
        const ok = await sync(tenant, [native('native_ok')]);
        expect(ok.errors, `${tenant}: ${JSON.stringify(ok).slice(0, 800)}`).toBeUndefined();
        expect(ok.creatives[0]).toMatchObject({ creative_id: 'native_ok', action: 'created' });
        const listed = await call(tenant, 'list_creatives', { account: ACCOUNT, filters: { creative_ids: ['native_ok'] } }, FORMAT_TOKEN);
        expect(listed.creatives[0]).toMatchObject({ format_kind: 'native_in_feed', format_option_ref: { scope: 'product', format_option_id: 'seeded_native' } });

        const long = await sync(tenant, [native('native_long', 'A title well over twenty characters')]);
        expect((long.errors?.[0] ?? long.adcp_error)?.field, tenant).toBe('creatives[0].assets.title.content');
      }
    });

    it('lets a creative in a seeded option be assigned to the seeded product package', async () => {
      const tenant = 'inventory-adserver';
      const buy = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-seeded-formats-buy-001', account: ACCOUNT, brand: BRAND,
        start_time: '2027-02-01T00:00:00Z', end_time: '2027-02-28T00:00:00Z',
        packages: [{ product_id: 'seeded_formats', pricing_option_id: 'cpm_formats', budget: 1000, bid_price: 5 }],
      }, FORMAT_TOKEN);
      expectCanonical('create_media_buy', buy);
      const result = await sync(tenant, [carousel('carousel_assigned', ['SHOP_NOW'])], FORMAT_TOKEN, {
        assignment_operations: [{ operation: 'assign', creative_id: 'carousel_assigned', package_id: buy.packages[0].package_id }],
      });
      expect(result.errors, JSON.stringify(result).slice(0, 800)).toBeUndefined();
      expect(result.creatives[0].assigned_to).toEqual([buy.packages[0].package_id]);
    });

    it('still refuses a format outside the season for a caller that seeded nothing', async () => {
      const formatted = {
        creative_id: 'audio_plain', name: 'audio', format_id: formatId('audio_spot'),
        assets: { audio: { asset_type: 'audio', url: 'https://cdn.inventory-buyer.example/a.mp3' } },
      };
      const plain = await sync('inventory-adserver', [formatted], PLAIN_TOKEN);
      expect(plain.errors[0]).toMatchObject({ code: 'FORMAT_NOT_SUPPORTED', field: 'creatives[0].format_id' });
      const carouselPlain = await sync('inventory-adserver', [carousel('carousel_plain', ['SHOP_NOW'])], PLAIN_TOKEN);
      expect((carouselPlain.errors?.[0] ?? carouselPlain.adcp_error)?.code).toBe('FORMAT_NOT_SUPPORTED');
    });

    it('keeps a plain 300x250 image on the season format even though a seeded option is also 300x250', async () => {
      const result = await sync('inventory-adserver', [image300('rect_plain')]);
      expect(result.errors, JSON.stringify(result).slice(0, 800)).toBeUndefined();
      expect(result.creatives[0].action).toBe('created');
      const listed = await call('inventory-adserver', 'list_creatives', { account: ACCOUNT, filters: { creative_ids: ['rect_plain'] } }, FORMAT_TOKEN);
      expect(listed.creatives[0].format_id.id).toBe('display_300x250');
      expect(listed.creatives[0].format_option_ref).toBeUndefined();
    });
  });

  describe('review regressions: simulated finality (#9151)', () => {
    const tenant = 'inventory-adserver';
    const TOKEN_FIN = 'demo-inventory-simulate-finality-v1';
    const flight = { start_time: '2027-01-01T00:00:00Z', end_time: '2027-01-31T00:00:00Z' };
    const controller = (scenario: string, params: Record<string, unknown>) =>
      call(tenant, 'comply_test_controller', { scenario, account: ACCOUNT, params }, TOKEN_FIN);
    const billing = (window: string) => ({
      billing_measurement: { vendor: { domain: 'measurementvendor.example' }, measurement_window: window, max_variance_percent: 5 },
    });
    let n = 0;
    const book = async (packages: Array<Record<string, unknown>>) => {
      const buy = await call(tenant, 'create_media_buy', {
        idempotency_key: `inventory-simulate-finality-buy-${String(++n).padStart(8, '0')}`, account: ACCOUNT, brand: BRAND, ...flight, packages,
      }, TOKEN_FIN);
      expectCanonical('create_media_buy', buy);
      return buy;
    };
    const finalityPackage = (extra: Record<string, unknown> = {}) => ({
      product_id: 'billing_finality_video', pricing_option_id: 'cpm_billing_finality', budget: 1000, bid_price: 20, ...extra,
    });
    const row = async (id: string) => {
      const result = await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [id] }, TOKEN_FIN);
      expectCanonical('get_media_buy_delivery', result);
      return result.media_buy_deliveries[0] as Structured;
    };

    beforeAll(async () => {
      await provision(TOKEN_FIN);
      expect((await controller('sandbox_clock', { operation: 'advance_time', to: '2026-12-31T12:00:00Z' })).success).toBe(true);
      const seeded = await controller('seed_product', {
        product_id: 'billing_finality_video',
        fixture: {
          delivery_type: 'non_guaranteed', channels: ['olv'], name: 'Billing finality video',
          format_options: [{ format_option_id: 'video_15s', format_kind: 'video_hosted', params: { duration_ms_exact: 15000 } }],
          reporting_capabilities: {
            available_metrics: ['impressions', 'clicks', 'spend'],
            measurement_windows: [
              { window_id: 'post_givt', description: 'After GIVT filtering', duration_days: 0, expected_availability_days: 1, is_guarantee_basis: false },
              { window_id: 'post_sivt', description: 'After SIVT filtering', duration_days: 0, expected_availability_days: 3, is_guarantee_basis: true },
            ],
          },
        },
      });
      expect(seeded.success, JSON.stringify(seeded).slice(0, 500)).toBe(true);
      expect((await controller('seed_pricing_option', {
        product_id: 'billing_finality_video', pricing_option_id: 'cpm_billing_finality', fixture: { pricing_model: 'cpm', currency: 'USD', floor_price: 18 },
      })).success).toBe(true);
    });

    it('leaves the row provisional while the buy is final for a window other than the package billing window', async () => {
      const buy = await book([finalityPackage({ measurement_terms: billing('post_sivt') })]);
      const id = buy.media_buy_id;

      const early = await controller('simulate_delivery', { media_buy_id: id, impressions: 100, is_final: true, measurement_window: 'post_givt' });
      expect(early.success, JSON.stringify(early).slice(0, 500)).toBe(true);
      const provisional = await row(id);
      // The package row shows the finality as set, the buy row is not final.
      expect(provisional.by_package[0]).toMatchObject({ is_final: true, measurement_window: 'post_givt' });
      expect(provisional.by_package[0].finalized_at).toBeDefined();
      expect(provisional.is_final).toBe(false);
      expect(provisional.finalized_at).toBeUndefined();

      const billed = await controller('simulate_delivery', { media_buy_id: id, impressions: 10, is_final: true, measurement_window: 'post_sivt' });
      expect(billed.success, JSON.stringify(billed).slice(0, 500)).toBe(true);
      const final = await row(id);
      expect(final.is_final).toBe(true);
      expect(Number.isFinite(Date.parse(final.finalized_at))).toBe(true);
      expect(final.by_package[0]).toMatchObject({ is_final: true, measurement_window: 'post_sivt' });
    });

    it('does not let a package without a billing window hold the row back', async () => {
      const buy = await book([finalityPackage()]);
      const result = await controller('simulate_delivery', { media_buy_id: buy.media_buy_id, impressions: 50, is_final: true, measurement_window: 'post_givt' });
      expect(result.success, JSON.stringify(result).slice(0, 500)).toBe(true);
      const final = await row(buy.media_buy_id);
      expect(final.is_final).toBe(true);
      expect(final.finalized_at).toBeDefined();
    });

    it('holds the row to every package billing window, ignoring packages that name none', async () => {
      const buy = await book([
        finalityPackage({ measurement_terms: billing('post_sivt') }),
        finalityPackage({ measurement_terms: billing('post_givt') }),
        finalityPackage(),
      ]);
      await controller('simulate_delivery', { media_buy_id: buy.media_buy_id, impressions: 90, is_final: true, measurement_window: 'post_sivt' });
      expect((await row(buy.media_buy_id)).is_final).toBe(false);
    });

    it('refuses a finalized_at that is not a date-time with an offset', async () => {
      const buy = await book([finalityPackage()]);
      for (const finalized_at of ['2027-01-04', '2027-01-04T12:00:00', 'Jan 4 2027', '20270104T120000Z', 7]) {
        const result = await controller('simulate_delivery', { media_buy_id: buy.media_buy_id, impressions: 10, finalized_at });
        expect(result.success, String(finalized_at)).toBe(false);
        expect(result.error, String(finalized_at)).toBe('INVALID_PARAMS');
      }
      expect((await row(buy.media_buy_id)).totals.impressions).toBe(0);
    });

    it('emits finalized_at normalized to UTC', async () => {
      const buy = await book([finalityPackage()]);
      const result = await controller('simulate_delivery', { media_buy_id: buy.media_buy_id, impressions: 10, finalized_at: '2027-01-04T12:00:00+02:00' });
      expect(result.success, JSON.stringify(result).slice(0, 500)).toBe(true);
      const final = await row(buy.media_buy_id);
      expect(final.finalized_at).toBe('2027-01-04T10:00:00.000Z');
      expect(final.by_package[0].finalized_at).toBe('2027-01-04T10:00:00.000Z');
    });
  });

  describe('review regressions: simulated delivery on a canceled package (#9151)', () => {
    const tenant = 'inventory-adserver';
    const TOKEN_CANCEL = 'demo-inventory-simulate-canceled-package-v1';

    it('apportions simulated delivery to the live package only', async () => {
      await provision(TOKEN_CANCEL);
      const run = (scenario: string, params: Record<string, unknown>) =>
        call(tenant, 'comply_test_controller', { scenario, account: ACCOUNT, params }, TOKEN_CANCEL);
      expect((await run('sandbox_clock', { operation: 'advance_time', to: '2026-12-31T12:00:00Z' })).success).toBe(true);
      const buy = await call(tenant, 'create_media_buy', {
        idempotency_key: 'inventory-simulate-canceled-package-01', account: ACCOUNT, brand: BRAND,
        start_time: '2027-01-01T00:00:00Z', end_time: '2027-01-31T00:00:00Z',
        packages: [
          { product_id: 'sports_hero_guaranteed', pricing_option_id: 'sports_hero_guaranteed_cpm', budget: 3000, impressions: 5000 },
          { product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', budget: 1000, impressions: 2500 },
        ],
      }, TOKEN_CANCEL);
      expectCanonical('create_media_buy', buy);
      const [hero, ros] = buy.packages.map((pkg: Structured) => pkg.package_id);
      const canceled = await call(tenant, 'update_media_buy', {
        idempotency_key: 'inventory-simulate-canceled-package-02', account: ACCOUNT, media_buy_id: buy.media_buy_id,
        packages: [{ package_id: hero, canceled: true }],
      }, TOKEN_CANCEL);
      expectCanonical('update_media_buy', canceled);

      const result = await run('simulate_delivery', { media_buy_id: buy.media_buy_id, impressions: 1000, clicks: 10 });
      expect(result.success, JSON.stringify(result).slice(0, 500)).toBe(true);
      const delivered = await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [buy.media_buy_id] }, TOKEN_CANCEL);
      const entries = Object.fromEntries(delivered.media_buy_deliveries[0].by_package.map((entry: Structured) => [entry.package_id, entry]));
      expect(entries[ros].impressions).toBe(1000);
      expect(entries[hero]?.impressions ?? 0).toBe(0);
      expect(delivered.media_buy_deliveries[0].totals.impressions).toBe(1000);
    });
  });

  describe('review regressions: seeded format options (#9152)', () => {
    const tenant = 'inventory-adserver';
    const TOKEN_FMT = 'demo-inventory-seeded-regressions-v1';
    const TOKEN_NATIVE = 'demo-inventory-seeded-regressions-native-v1';
    const TOKEN_AMBIGUOUS = 'demo-inventory-seeded-regressions-ambiguous-v1';
    const controller = (token: string, scenario: string, params: Record<string, unknown>) =>
      call(tenant, 'comply_test_controller', { scenario, account: ACCOUNT, params }, token);
    const seed = async (token: string, productId: string, formatOptions: Structured[]) => {
      const seeded = await controller(token, 'seed_product', {
        product_id: productId,
        fixture: { delivery_type: 'non_guaranteed', channels: ['display'], name: productId, format_options: formatOptions },
      });
      expect(seeded.success, `${productId}: ${JSON.stringify(seeded).slice(0, 500)}`).toBe(true);
      const priced = await controller(token, 'seed_pricing_option', {
        product_id: productId, pricing_option_id: `${productId}_cpm`, fixture: { pricing_model: 'cpm', currency: 'USD', floor_price: 4 },
      });
      expect(priced.success, `${productId}: ${JSON.stringify(priced).slice(0, 500)}`).toBe(true);
    };
    let key = 0;
    const sync = (token: string, creatives: Structured[], extra: Record<string, unknown> = {}) =>
      call(tenant, 'sync_creatives', { idempotency_key: `inventory-seeded-regress-${String(++key).padStart(8, '0')}`, account: ACCOUNT, creatives, ...extra }, token);
    const errorOf = (result: Structured) => result.errors?.[0] ?? result.adcp_error;
    const listed = async (token: string, id: string) =>
      (await call(tenant, 'list_creatives', { account: ACCOUNT, filters: { creative_ids: [id] } }, token)).creatives[0] as Structured;
    const image = (id: string, ref: Structured, width: number, height: number) => ({
      creative_id: id, name: id, format_kind: 'image', format_option_ref: ref,
      assets: {
        image: { asset_type: 'image', url: `https://cdn.inventory-buyer.example/${id}.png`, width, height },
        click_url: { asset_type: 'url', url: 'https://inventory-buyer.example/landing' },
      },
    });
    const video = (id: string, ref: Structured, durationMs: number) => ({
      creative_id: id, name: id, format_kind: 'video_hosted', format_option_ref: ref,
      assets: { video: { asset_type: 'video', url: `https://cdn.inventory-buyer.example/${id}.mp4`, duration_ms: durationMs } },
    });
    const publisher = (domain: string, id: string) => ({ scope: 'publisher', publisher_domain: domain, format_option_id: id });
    const product = (id: string) => ({ scope: 'product', format_option_id: id });
    const buyOf = (token: string, productId: string, keySuffix: string, extra: Record<string, unknown> = {}) =>
      call(tenant, 'create_media_buy', {
        idempotency_key: `inventory-seeded-regress-buy-${keySuffix}`, account: ACCOUNT, brand: BRAND,
        start_time: '2027-02-01T00:00:00Z', end_time: '2027-02-28T00:00:00Z',
        packages: [{ product_id: productId, pricing_option_id: `${productId}_cpm`, budget: 1000, bid_price: 5, ...extra }],
      }, token);

    beforeAll(async () => {
      await provision(TOKEN_FMT);
      await provision(TOKEN_NATIVE);
      await provision(TOKEN_AMBIGUOUS);
      await seed(TOKEN_FMT, 'pub_a', [{ format_option_id: 'banner', format_kind: 'image', publisher_domain: 'a.example', params: { width: 300, height: 250 } }]);
      await seed(TOKEN_FMT, 'pub_b', [{ format_option_id: 'banner', format_kind: 'image', publisher_domain: 'b.example', params: { width: 728, height: 90 } }]);
      await seed(TOKEN_FMT, 'tile_a', [{ format_option_id: 'tile', format_kind: 'image', params: { width: 320, height: 50 } }]);
      await seed(TOKEN_FMT, 'tile_b', [{ format_option_id: 'tile', format_kind: 'image', params: { width: 160, height: 600 } }]);
      await seed(TOKEN_FMT, 'twin_a', [{ format_option_id: 'twin', format_kind: 'image', params: { width: 120, height: 600 } }]);
      await seed(TOKEN_FMT, 'twin_b', [{ format_option_id: 'twin', format_kind: 'image', params: { width: 120, height: 600 } }]);
      await seed(TOKEN_FMT, 'clips', [
        { format_option_id: 'clip_15s', format_kind: 'video_hosted', params: { duration_ms_exact: 15000 } },
        { format_option_id: 'clip_short', format_kind: 'video_hosted', params: { duration_ms_range: [null, 30000] } },
      ]);
      await seed(TOKEN_NATIVE, 'idless_native', [{ format_kind: 'native_in_feed', params: { title_max_chars: 20 } }]);
      await seed(TOKEN_AMBIGUOUS, 'native_one', [{ format_option_id: 'feed_one', format_kind: 'native_in_feed', params: { title_max_chars: 20 } }]);
      await seed(TOKEN_AMBIGUOUS, 'native_two', [{ format_option_id: 'feed_two', format_kind: 'native_in_feed', params: { title_max_chars: 40 } }]);
    });

    it('resolves a publisher ref to the option that publisher declares, and lists it back under that publisher', async () => {
      const ref = publisher('b.example', 'banner');
      const result = await sync(TOKEN_FMT, [image('banner_b', ref, 728, 90)]);
      expect(result.errors, JSON.stringify(result).slice(0, 800)).toBeUndefined();
      expect((await listed(TOKEN_FMT, 'banner_b')).format_option_ref).toEqual(ref);
      const other = publisher('a.example', 'banner');
      expect((await sync(TOKEN_FMT, [image('banner_a', other, 300, 250)])).errors).toBeUndefined();
      expect((await listed(TOKEN_FMT, 'banner_a')).format_option_ref).toEqual(other);
    });

    it('refuses a publisher ref for a publisher that declares no such option', async () => {
      const result = await sync(TOKEN_FMT, [image('banner_c', publisher('c.example', 'banner'), 300, 250)]);
      expect(errorOf(result), JSON.stringify(result).slice(0, 800)).toMatchObject({ code: 'FORMAT_NOT_SUPPORTED', field: 'creatives[0].format_option_ref' });
    });

    it('refuses a product-scope ref to an id only a publisher option has', async () => {
      const result = await sync(TOKEN_FMT, [image('banner_product', product('banner'), 300, 250)]);
      expect(errorOf(result), JSON.stringify(result).slice(0, 800)).toMatchObject({ code: 'FORMAT_NOT_SUPPORTED', field: 'creatives[0].format_option_ref' });
    });

    it('calls a library creative ambiguous when two products declare different product-local options by one id', async () => {
      const result = await sync(TOKEN_FMT, [image('tile_library', product('tile'), 320, 50)]);
      expect(errorOf(result), JSON.stringify(result).slice(0, 800)).toMatchObject({ code: 'INVALID_REQUEST', field: 'creatives[0].format_option_ref' });
    });

    it('resolves the same ref inline to the option of the package product, on create_media_buy and update_media_buy', async () => {
      const created = await buyOf(TOKEN_FMT, 'tile_a', 'tile-a-01', { creatives: [image('tile_inline_a', product('tile'), 320, 50)] });
      expectCanonical('create_media_buy', created);
      expect(created.packages[0].package_id).toBeDefined();
      expect(await listed(TOKEN_FMT, 'tile_inline_a')).toMatchObject({ format_kind: 'image', format_option_ref: product('tile') });

      // Product B's tile is 160x600, so A's size is refused in B's package.
      const refused = await buyOf(TOKEN_FMT, 'tile_b', 'tile-b-01', { creatives: [image('tile_inline_wrong', product('tile'), 320, 50)] });
      expect(errorOf(refused) ?? refused, JSON.stringify(refused).slice(0, 800)).toMatchObject({ code: 'CREATIVE_SIZE_MISMATCH' });
      const accepted = await buyOf(TOKEN_FMT, 'tile_b', 'tile-b-02', { creatives: [image('tile_inline_b', product('tile'), 160, 600)] });
      expectCanonical('create_media_buy', accepted);

      const updated = await call(tenant, 'update_media_buy', {
        idempotency_key: 'inventory-seeded-regress-update-01', account: ACCOUNT, media_buy_id: created.media_buy_id,
        packages: [{ package_id: created.packages[0].package_id, creatives: [image('tile_update_a', product('tile'), 320, 50)] }],
      }, TOKEN_FMT);
      expectCanonical('update_media_buy', updated);
      expect(await listed(TOKEN_FMT, 'tile_update_a')).toMatchObject({ format_option_ref: product('tile') });

      const wrong = await call(tenant, 'update_media_buy', {
        idempotency_key: 'inventory-seeded-regress-update-02', account: ACCOUNT, media_buy_id: created.media_buy_id,
        packages: [{ package_id: created.packages[0].package_id, creatives: [image('tile_update_wrong', product('tile'), 160, 600)] }],
      }, TOKEN_FMT);
      expect(JSON.stringify(wrong)).toContain('CREATIVE_SIZE_MISMATCH');
    });

    it('treats an option two products declare identically as one format, assignable to either package', async () => {
      const first = await buyOf(TOKEN_FMT, 'twin_a', 'twin-a');
      const second = await buyOf(TOKEN_FMT, 'twin_b', 'twin-b');
      expectCanonical('create_media_buy', first);
      expectCanonical('create_media_buy', second);
      const synced = await sync(TOKEN_FMT, [image('twin_creative', product('twin'), 120, 600)]);
      expect(synced.errors, JSON.stringify(synced).slice(0, 800)).toBeUndefined();
      for (const buy of [first, second]) {
        const assigned = await sync(TOKEN_FMT, [], {
          assignment_operations: [{ operation: 'assign', creative_id: 'twin_creative', package_id: buy.packages[0].package_id }],
        });
        expect(assigned.errors, JSON.stringify(assigned).slice(0, 800)).toBeUndefined();
      }
      const check = await call(tenant, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [first.media_buy_id, second.media_buy_id] }, TOKEN_FMT);
      for (const buy of check.media_buys) {
        expect(buy.packages[0].creative_approvals.map((approval: Structured) => approval.creative_id)).toEqual(['twin_creative']);
      }
    });

    it('serves an option without a format_option_id by kind, and lists it with a format_kind but no format_option_ref', async () => {
      const creative = {
        creative_id: 'idless_ok', name: 'idless_ok', format_kind: 'native_in_feed',
        assets: {
          title: { asset_type: 'text', content: 'Short title' },
          cta: { asset_type: 'text', content: 'SHOP_NOW' },
          landing_page_url: { asset_type: 'url', url: 'https://inventory-buyer.example/landing' },
        },
      };
      const result = await sync(TOKEN_NATIVE, [creative]);
      expect(result.errors, JSON.stringify(result).slice(0, 800)).toBeUndefined();
      const read = await listed(TOKEN_NATIVE, 'idless_ok');
      expect(read.format_kind).toBe('native_in_feed');
      expect(read.format_option_ref).toBeUndefined();
      expect(read.format_id).toBeUndefined();
    });

    it('refuses an image in a seeded option of another size, naming the allowed size', async () => {
      const ref = publisher('a.example', 'banner');
      const wrong = await sync(TOKEN_FMT, [image('size_wrong', ref, 728, 90)]);
      expect(errorOf(wrong), JSON.stringify(wrong).slice(0, 800)).toMatchObject({
        code: 'CREATIVE_SIZE_MISMATCH', field: 'creatives[0].assets.image',
      });
      expect(errorOf(wrong).details.allowed_sizes).toEqual([{ width: 300, height: 250 }]);
      const right = await sync(TOKEN_FMT, [image('size_right', ref, 300, 250)]);
      expect(right.errors, JSON.stringify(right).slice(0, 800)).toBeUndefined();
    });

    it('refuses a size stated in params, on the params field', async () => {
      const creative = { ...image('size_params', publisher('a.example', 'banner'), 300, 250), params: { width: 728, height: 90 } };
      const result = await sync(TOKEN_FMT, [creative]);
      expect(errorOf(result), JSON.stringify(result).slice(0, 800)).toMatchObject({ code: 'CREATIVE_SIZE_MISMATCH', field: 'creatives[0].params' });
    });

    it('does not refuse a creative that states no size', async () => {
      const bare = image('size_unstated', publisher('a.example', 'banner'), 300, 250);
      const { width: _width, height: _height, ...unsized } = bare.assets.image;
      const result = await sync(TOKEN_FMT, [{ ...bare, assets: { ...bare.assets, image: unsized } }]);
      expect(result.errors, JSON.stringify(result).slice(0, 800)).toBeUndefined();
    });

    it('holds a video to the option duration: exactly, or inside a range with an open end', async () => {
      const exact = product('clip_15s');
      expect((await sync(TOKEN_FMT, [video('clip_15_ok', exact, 15000)])).errors).toBeUndefined();
      const long = await sync(TOKEN_FMT, [video('clip_15_long', exact, 30000)]);
      expect(errorOf(long), JSON.stringify(long).slice(0, 800)).toMatchObject({ code: 'VALIDATION_ERROR', field: 'creatives[0].assets.video.duration_ms' });

      const range = product('clip_short');
      expect((await sync(TOKEN_FMT, [video('clip_short_ok', range, 15000)])).errors).toBeUndefined();
      const over = await sync(TOKEN_FMT, [video('clip_short_over', range, 45000)]);
      expect(errorOf(over), JSON.stringify(over).slice(0, 800)).toMatchObject({ code: 'VALIDATION_ERROR', field: 'creatives[0].assets.video.duration_ms' });
    });

    it('returns the seeded ambiguity, naming both options, when the season has no format of the kind', async () => {
      const creative = {
        creative_id: 'native_unnamed', name: 'native_unnamed', format_kind: 'native_in_feed',
        assets: {
          title: { asset_type: 'text', content: 'Short title' },
          cta: { asset_type: 'text', content: 'SHOP_NOW' },
          landing_page_url: { asset_type: 'url', url: 'https://inventory-buyer.example/landing' },
        },
      };
      const result = await sync(TOKEN_AMBIGUOUS, [creative]);
      const error = errorOf(result);
      expect(error, JSON.stringify(result).slice(0, 800)).toMatchObject({ code: 'INVALID_REQUEST' });
      expect(JSON.stringify(error)).toContain('feed_one');
      expect(JSON.stringify(error)).toContain('feed_two');
    });
  });

  describe('second-round review regressions: seeded format options (#9152)', () => {
    const tenant = 'inventory-adserver';
    const TOKEN_TYPO = 'demo-inventory-seeded-round2-typo-v1';
    const TOKEN_COLLIDE = 'demo-inventory-seeded-round2-collide-v1';
    const TOKEN_SIZES = 'demo-inventory-seeded-round2-sizes-v1';
    const TOKEN_ORDER = 'demo-inventory-seeded-round2-order-v1';
    const TOKEN_ARRAYS = 'demo-inventory-seeded-round2-arrays-v1';
    const TOKEN_NATIVE = 'demo-inventory-seeded-round2-native-arrays-v1';
    const controller = (token: string, scenario: string, params: Record<string, unknown>) =>
      call(tenant, 'comply_test_controller', { scenario, account: ACCOUNT, params }, token);
    const seed = async (token: string, productId: string, formatOptions: Structured[]) => {
      const seeded = await controller(token, 'seed_product', {
        product_id: productId,
        fixture: { delivery_type: 'non_guaranteed', channels: ['display'], name: productId, format_options: formatOptions },
      });
      expect(seeded.success, `${productId}: ${JSON.stringify(seeded).slice(0, 500)}`).toBe(true);
      const priced = await controller(token, 'seed_pricing_option', {
        product_id: productId, pricing_option_id: `${productId}_cpm`, fixture: { pricing_model: 'cpm', currency: 'USD', floor_price: 4 },
      });
      expect(priced.success, `${productId}: ${JSON.stringify(priced).slice(0, 500)}`).toBe(true);
    };
    let key = 0;
    const sync = (token: string, creatives: Structured[], extra: Record<string, unknown> = {}) =>
      call(tenant, 'sync_creatives', { idempotency_key: `inventory-seeded-round2-${String(++key).padStart(8, '0')}`, account: ACCOUNT, creatives, ...extra }, token);
    const errorOf = (result: Structured) => result.errors?.[0] ?? result.adcp_error;
    const listed = async (token: string, id: string) =>
      (await call(tenant, 'list_creatives', { account: ACCOUNT, filters: { creative_ids: [id] } }, token)).creatives[0] as Structured;
    const image = (id: string, ref: Structured | undefined, width: number, height: number, extra: Record<string, unknown> = {}) => ({
      creative_id: id, name: id, format_kind: 'image', ...(ref ? { format_option_ref: ref } : {}), ...extra,
      assets: {
        image: { asset_type: 'image', url: `https://cdn.inventory-buyer.example/${id}.png`, width, height },
        click_url: { asset_type: 'url', url: 'https://inventory-buyer.example/landing' },
      },
    });
    const native = (id: string, ref?: Structured) => ({
      creative_id: id, name: id, format_kind: 'native_in_feed', ...(ref ? { format_option_ref: ref } : {}),
      assets: {
        title: { asset_type: 'text', content: 'Short title' },
        cta: { asset_type: 'text', content: 'SHOP_NOW' },
        landing_page_url: { asset_type: 'url', url: 'https://inventory-buyer.example/landing' },
      },
    });
    const product = (id: string) => ({ scope: 'product', format_option_id: id });
    const buyOf = (token: string, productId: string, keySuffix: string) =>
      call(tenant, 'create_media_buy', {
        idempotency_key: `inventory-seeded-round2-buy-${keySuffix}`, account: ACCOUNT, brand: BRAND,
        start_time: '2027-02-01T00:00:00Z', end_time: '2027-02-28T00:00:00Z',
        packages: [{ product_id: productId, pricing_option_id: `${productId}_cpm`, budget: 1000, bid_price: 5 }],
      }, token);

    beforeAll(async () => {
      for (const token of [TOKEN_TYPO, TOKEN_COLLIDE, TOKEN_SIZES, TOKEN_ORDER, TOKEN_ARRAYS, TOKEN_NATIVE]) await provision(token);
      await seed(TOKEN_TYPO, 'only_feed', [{ format_option_id: 'real_feed', format_kind: 'native_in_feed', params: { title_max_chars: 20 } }]);
      await seed(TOKEN_COLLIDE, 'collide', [{
        format_option_id: 'display_300x250_image', format_kind: 'image', publisher_domain: 'b.example', params: { width: 300, height: 250 },
      }]);
      await seed(TOKEN_SIZES, 'sized', [{ format_option_id: 'sized_rect', format_kind: 'image', params: { width: 300, height: 250 } }]);
      await seed(TOKEN_ARRAYS, 'arrays', [
        { format_option_id: 'rect', format_kind: 'image', params: { width: 300, height: 250 } },
        { format_option_id: 'clip_15s', format_kind: 'video_hosted', params: { duration_ms_exact: 15000 } },
      ]);
      await seed(TOKEN_NATIVE, 'native_arrays', [
        { format_option_id: 'native', format_kind: 'native_in_feed', params: { title_max_chars: 10, cta_values: ['SHOP_NOW'] } },
      ]);
      await seed(TOKEN_ORDER, 'order_a', [{ format_option_id: 'rect', format_kind: 'image', params: { width: 300, height: 250, extra: { a: 1, b: 2 } } }]);
      await seed(TOKEN_ORDER, 'order_b', [{ format_option_id: 'rect', format_kind: 'image', params: { extra: { b: 2, a: 1 }, height: 250, width: 300 } }]);
    });

    it('does not pick the only seeded option by kind for an explicit ref that names none', async () => {
      const typo = await sync(TOKEN_TYPO, [native('typo_ref', product('typo'))]);
      expect(errorOf(typo), JSON.stringify(typo).slice(0, 800)).toMatchObject({ code: 'FORMAT_NOT_SUPPORTED' });
      const bare = await sync(TOKEN_TYPO, [native('typo_bare')]);
      expect(bare.errors, JSON.stringify(bare).slice(0, 800)).toBeUndefined();
    });

    it('keeps a publisher ref apart from a season option id, and a product ref on the season format', async () => {
      const ref = { scope: 'publisher', publisher_domain: 'b.example', format_option_id: 'display_300x250_image' };
      const result = await sync(TOKEN_COLLIDE, [image('collide_pub', ref, 300, 250)]);
      expect(result.errors, JSON.stringify(result).slice(0, 800)).toBeUndefined();
      const publisherListed = await listed(TOKEN_COLLIDE, 'collide_pub');
      expect(publisherListed).toMatchObject({ format_kind: 'image', format_option_ref: ref });
      expect(publisherListed.format_id).toBeUndefined();

      const own = await sync(TOKEN_COLLIDE, [image('collide_own', product('display_300x250_image'), 300, 250)]);
      expect(own.errors, JSON.stringify(own).slice(0, 800)).toBeUndefined();
      expect((await listed(TOKEN_COLLIDE, 'collide_own')).format_id).toBeDefined();
    });

    it('refuses an asset of another size even when the params match the seeded option', async () => {
      const creative = image('sized_conflict', product('sized_rect'), 728, 90, { params: { width: 300, height: 250 } });
      const result = await sync(TOKEN_SIZES, [creative]);
      expect(errorOf(result), JSON.stringify(result).slice(0, 800)).toMatchObject({
        code: 'CREATIVE_SIZE_MISMATCH', field: 'creatives[0].assets.image',
      });
    });

    it('treats the same params in another key order as one option, assignable to either package', async () => {
      const first = await buyOf(TOKEN_ORDER, 'order_a', 'a');
      const second = await buyOf(TOKEN_ORDER, 'order_b', 'b');
      expectCanonical('create_media_buy', first);
      expectCanonical('create_media_buy', second);
      const synced = await sync(TOKEN_ORDER, [image('order_creative', product('rect'), 300, 250)]);
      expect(synced.errors, JSON.stringify(synced).slice(0, 800)).toBeUndefined();
      for (const buy of [first, second]) {
        const assigned = await sync(TOKEN_ORDER, [], {
          assignment_operations: [{ operation: 'assign', creative_id: 'order_creative', package_id: buy.packages[0].package_id }],
        });
        expect(assigned.errors, JSON.stringify(assigned).slice(0, 800)).toBeUndefined();
      }
    });

    it('checks the seeded size on an array-valued asset slot and reports the element index', async () => {
      const arrayImage = (id: string, width: number, height: number, extra: Record<string, unknown> = {}) => {
        const base = image(id, product('rect'), width, height, extra);
        return { ...base, assets: { ...base.assets, image: [base.assets.image] } };
      };
      const wrong = await sync(TOKEN_ARRAYS, [arrayImage('arr_wrong', 728, 90)]);
      expect(errorOf(wrong), JSON.stringify(wrong).slice(0, 800)).toMatchObject({
        code: 'CREATIVE_SIZE_MISMATCH', field: 'creatives[0].assets.image[0]',
      });
      const withParams = await sync(TOKEN_ARRAYS, [arrayImage('arr_params', 728, 90, { params: { width: 300, height: 250 } })]);
      expect(errorOf(withParams), JSON.stringify(withParams).slice(0, 800)).toMatchObject({
        code: 'CREATIVE_SIZE_MISMATCH', field: 'creatives[0].assets.image[0]',
      });
      const ok = await sync(TOKEN_ARRAYS, [arrayImage('arr_ok', 300, 250)]);
      expect(ok.errors, JSON.stringify(ok).slice(0, 800)).toBeUndefined();
    });

    it('checks the seeded duration on an array-valued video slot', async () => {
      const arrayVideo = (id: string, durationMs: number) => ({
        creative_id: id, name: id, format_kind: 'video_hosted', format_option_ref: product('clip_15s'),
        assets: {
          video: [{ asset_type: 'video', url: `https://cdn.example/${id}.mp4`, width: 1920, height: 1080, duration_ms: durationMs }],
        },
      });
      const long = await sync(TOKEN_ARRAYS, [arrayVideo('arr_long', 30000)]);
      expect(errorOf(long), JSON.stringify(long).slice(0, 800)).toMatchObject({
        code: 'VALIDATION_ERROR', field: 'creatives[0].assets.video[0].duration_ms',
      });
      const ok = await sync(TOKEN_ARRAYS, [arrayVideo('arr_exact', 15000)]);
      expect(ok.errors, JSON.stringify(ok).slice(0, 800)).toBeUndefined();
    });

    it('checks declared native_in_feed cta_values and title limit on array-valued text slots', async () => {
      const arrayNative = (id: string, title: string, cta: string) => ({
        creative_id: id, name: id, format_kind: 'native_in_feed', format_option_ref: product('native'),
        assets: {
          title: [{ asset_type: 'text', content: title }],
          cta: [{ asset_type: 'text', content: cta }],
          landing_page_url: { asset_type: 'url', url: 'https://inventory-buyer.example/landing' },
        },
      });
      const badCta = await sync(TOKEN_NATIVE, [arrayNative('arr_bad_cta', 'Short', 'BUY_ME')]);
      expect(errorOf(badCta), JSON.stringify(badCta).slice(0, 800)).toMatchObject({
        code: 'CREATIVE_VALUE_NOT_ALLOWED', field: 'creatives[0].assets.cta[0].content',
      });
      const longTitle = await sync(TOKEN_NATIVE, [arrayNative('arr_long_title', 'Far too long a title', 'SHOP_NOW')]);
      expect(errorOf(longTitle), JSON.stringify(longTitle).slice(0, 800)).toMatchObject({
        code: 'VALIDATION_ERROR', field: 'creatives[0].assets.title[0].content',
      });
      const ok = await sync(TOKEN_NATIVE, [arrayNative('arr_native_ok', 'Short', 'SHOP_NOW')]);
      expect(ok.errors, JSON.stringify(ok).slice(0, 800)).toBeUndefined();
    });
  });
});
