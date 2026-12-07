/**
 * The `/adserver-us` inventory tenant: a second ad-server-kind tenant with its
 * own shipped season (three US publishers, one auction line and two guaranteed
 * lines). Covers the season, that the first tenants are untouched, what the
 * tenant serves, a booking round trip, the controller scenarios and what a
 * buyer can read from it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { getCanonicalToolValidator } from '@adcp/sdk/schemas';

process.env.PUBLIC_TEST_AGENT_TOKEN = 'adserver-us-test-public-token';

import { stopSessionCleanup } from '../../src/training-agent/state.js';
import { setSandboxWallClockForTesting } from '../../src/training-agent/account-sandbox.js';
import { seasonFingerprint, readSeasonFile } from '../../src/training-agent/inventory-sim/season-file.js';
import { TRAINING_FORMAT_LABELS } from '../../src/training-agent/product-factory.js';
import {
  INVENTORY_ADSERVER_US_TENANT_ID,
  INVENTORY_COMPLY_SCENARIOS,
  INVENTORY_TENANT_IDS,
  INVENTORY_TENANT_PROFILES,
  buildInventoryTenantConfig,
  isAdserverKindTenant,
} from '../../src/training-agent/tenants/inventory.js';
import {
  ADSERVER_SEASON,
  ADSERVER_US_SEASON,
  CONTENT_SEASON,
  ENGINE_VERSION,
} from '../../src/training-agent/inventory-sim/engine/index.js';
import { placeSystem, placeType } from '../../src/training-agent/inventory-sim/geo-places.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Where an unpinned sandbox clock starts. */
const WALL_CLOCK = '2026-11-20T09:00:00Z';
const TENANT = 'adserver-us';
const FIRST_TENANT = 'inventory-adserver';
const ACCOUNT = { brand: { domain: 'inventory-buyer.example' }, operator: 'inventory-buyer.example', sandbox: true };
const BRAND = { domain: 'inventory-buyer.example' };
/** The buyer used where responses are scanned for wording: its own strings
 * must not trip the scan when a response echoes them. */
const PLAIN_ACCOUNT = { brand: { domain: 'acme-buyer.com' }, operator: 'acme-buyer.com', sandbox: true };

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

function expectCanonicalAll(tool: string, value: Structured): void {
  for (const version of ['3.2', '3.3.0-rc.3']) expectCanonical(tool, value, version);
}

/** The publishers' own domains, the only strings that may carry the word
 * 'example', and only as whole strings. */
const PUBLISHER_DOMAINS = ['northstar.example', 'meridian.example', 'harbor.example'];
const PUBLISHER_DOMAIN_PATTERN = new RegExp(`(?<![\\w.-])(?:${PUBLISHER_DOMAINS.map(domain => domain.replace('.', '\\.')).join('|')})(?![\\w.-])`, 'g');

const BANNED = /\b(sim\w*|test\w*|game\w*|scenario\w*|fault\w*|m2|draft\w*|demo\w*|example\w*|stand-in|milestone\w*)\b/i;

function stringsOf(value: unknown, into: string[] = []): string[] {
  if (typeof value === 'string') into.push(value);
  else if (Array.isArray(value)) for (const item of value) stringsOf(item, into);
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      into.push(key);
      stringsOf(item, into);
    }
  }
  return into;
}

describe('adserver-us inventory tenant', () => {
  let server: http.Server;
  let baseUrl: string;
  let rpcId = 0;
  let keyCounter = 0;
  const key = (label: string) => `adserver-us-${label}-${String(++keyCounter).padStart(6, '0')}`;

  const call = async (tenant: string, name: string, args: Record<string, unknown>, token: string): Promise<Structured> => {
    rpcId += 1;
    const response = await fetch(`${baseUrl}/${tenant}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name, arguments: args } }),
    });
    const envelope = await response.json() as Record<string, any>;
    return (envelope.result?.structuredContent ?? { __envelope: envelope }) as Structured;
  };

  const provision = async (token: string, account: Record<string, unknown> = ACCOUNT) => {
    const synced = await call(TENANT, 'sync_accounts', {
      idempotency_key: key('provision'),
      accounts: [{ ...account, billing: 'operator' }],
    }, token);
    if (synced.adcp_error || synced.__envelope) throw new Error(`sync_accounts failed: ${JSON.stringify(synced).slice(0, 500)}`);
  };

  const control = (token: string, scenario: string, params: Record<string, unknown>, on = TENANT, account: Record<string, unknown> = ACCOUNT) =>
    call(on, 'comply_test_controller', { scenario, account, params }, token);
  const advanceTo = (token: string, to: string, on = TENANT) => control(token, 'sandbox_clock', { operation: 'advance_time', to }, on);

  const flightStart = new Date(Date.parse(WALL_CLOCK.slice(0, 10)) + 2 * DAY_MS);
  const flightEnd = new Date(flightStart.getTime() + 30 * DAY_MS);
  const day = (date: Date) => date.toISOString().slice(0, 10);

  const productsOf = (token: string, account: Record<string, unknown> = ACCOUNT, on = TENANT) => call(on, 'get_products', {
    buying_mode: 'wholesale', account, brand: account.brand,
    filters: { start_date: day(flightStart), end_date: day(new Date(flightEnd.getTime() - DAY_MS)) },
  }, token);

  const pricingOptionOf = (products: Structured, productId: string): string =>
    products.products.find((product: Structured) => product.product_id === productId).pricing_options[0].pricing_option_id;

  /** Books the Meridian guaranteed line and the Northstar auction line in one
   * buy each, and returns both package ids. */
  const bookBoth = async (token: string, account: Record<string, unknown> = ACCOUNT, on = TENANT) => {
    const products = await productsOf(token, account, on);
    const guaranteed = await call(on, 'create_media_buy', {
      idempotency_key: key('guaranteed'), account, brand: account.brand,
      start_time: flightStart.toISOString(), end_time: flightEnd.toISOString(),
      packages: [{ product_id: 'meridian_guaranteed', pricing_option_id: pricingOptionOf(products, 'meridian_guaranteed'), budget: 1000, impressions: 100_000 }],
    }, token);
    expectCanonical('create_media_buy', guaranteed);
    const auction = await call(on, 'create_media_buy', {
      idempotency_key: key('auction'), account, brand: account.brand,
      start_time: flightStart.toISOString(), end_time: flightEnd.toISOString(),
      packages: [{ product_id: 'northstar_auction', pricing_option_id: pricingOptionOf(products, 'northstar_auction'), budget: 6000, bid_price: 3 }],
    }, token);
    expectCanonical('create_media_buy', auction);
    return { guaranteed, auction };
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

  describe('season', () => {
    it('round-trips through the strict season-file loader', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adserver-us-season-'));
      const file = path.join(dir, 'season.json');
      try {
        fs.writeFileSync(file, JSON.stringify(ADSERVER_US_SEASON));
        const loaded = readSeasonFile(file, { formats: TRAINING_FORMAT_LABELS });
        expect(loaded).toEqual(ADSERVER_US_SEASON);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('is US only, in USD', () => {
      expect(ADSERVER_US_SEASON.seed_id).toBe('adserver-us-2027');
      expect(ADSERVER_US_SEASON.currency).toBe('USD');
      expect(ADSERVER_US_SEASON.regions).toHaveLength(3);
      for (const region of ADSERVER_US_SEASON.regions) expect(region.country).toBe('US');
    });

    it('sells an auction line and two guaranteed lines at fixed rates', () => {
      const byId = new Map(ADSERVER_US_SEASON.products.map(product => [product.product_id, product]));
      expect([...byId.keys()].sort()).toEqual(['harbor_guaranteed', 'meridian_guaranteed', 'northstar_auction']);
      const northstar = byId.get('northstar_auction')!;
      expect(northstar.delivery_type).toBe('non_guaranteed');
      expect(northstar).not.toHaveProperty('rate_cpm');
      expect(byId.get('meridian_guaranteed')).toMatchObject({ delivery_type: 'guaranteed', rate_cpm: 5 });
      expect(byId.get('harbor_guaranteed')).toMatchObject({ delivery_type: 'guaranteed', rate_cpm: 6 });
      expect(ADSERVER_US_SEASON.placements.find(placement => placement.placement_id === 'northstar')!.floor_cpm).toBe(2);
      expect(ADSERVER_US_SEASON.properties.map(property => property.publisher_id).sort()).toEqual(['harbor', 'meridian', 'northstar']);
    });

    it('has a fingerprint of its own', () => {
      const own = seasonFingerprint(ADSERVER_US_SEASON);
      expect(own).not.toBe(seasonFingerprint(ADSERVER_SEASON));
      expect(own).not.toBe(seasonFingerprint(CONTENT_SEASON));
    });
  });

  describe('the first inventory tenants', () => {
    it('still run their own seasons on the same engine', () => {
      expect(INVENTORY_TENANT_PROFILES[FIRST_TENANT].seed).toBe(ADSERVER_SEASON);
      expect(INVENTORY_TENANT_PROFILES['inventory-content'].seed).toBe(CONTENT_SEASON);
      expect(ENGINE_VERSION).toBe('3');
    });
  });

  describe('listing and serving', () => {
    const TOKEN = 'demo-adserver-us-serving-v1';
    beforeAll(() => provision(TOKEN));

    it('lists the tenant and classes it as an ad server', () => {
      expect(INVENTORY_TENANT_IDS).toContain(TENANT);
      expect(INVENTORY_ADSERVER_US_TENANT_ID).toBe(TENANT);
      expect(isAdserverKindTenant(TENANT)).toBe(true);
      expect(isAdserverKindTenant(FIRST_TENANT)).toBe(true);
      expect(isAdserverKindTenant('inventory-content')).toBe(false);
      expect(INVENTORY_TENANT_PROFILES[TENANT].seed).toBe(ADSERVER_US_SEASON);
    });

    it('declares a media-buy seller with every controller scenario and its own resolver', async () => {
      const capabilities = await call(TENANT, 'get_adcp_capabilities', {}, TOKEN);
      expectCanonicalAll('get_adcp_capabilities', capabilities);
      expect(capabilities.supported_protocols).toContain('media_buy');
      expect(capabilities.compliance_testing.scenarios).toEqual(expect.arrayContaining([...INVENTORY_COMPLY_SCENARIOS]));
      const targeting = capabilities.media_buy.execution.targeting;
      const system = placeSystem();
      expect(Object.keys(targeting.geo_places)).toEqual([system]);
      expect(targeting.geo_places[system].countries).toEqual({ US: [placeType(system)] });
      expect(targeting.geo_places[system].catalog.resolver).toEqual({
        url: expect.stringMatching(/\/adserver-us\/geo-places$/), auth: 'none', protocol: 'adcp_geo_place_resolver_v1',
      });
    });

    it('advertises the same place system as the first ad server', async () => {
      const us = await call(TENANT, 'get_adcp_capabilities', {}, TOKEN);
      const first = await call(FIRST_TENANT, 'get_adcp_capabilities', {}, TOKEN);
      expect(Object.keys(us.media_buy.execution.targeting.geo_places)).toEqual(Object.keys(first.media_buy.execution.targeting.geo_places));
      expect(Object.keys(us.media_buy.execution.targeting.geo_places)).toEqual([placeSystem()]);
      const usBody = await (await fetch(`${baseUrl}/${TENANT}/geo-places?q=us&country=US`)).json() as Structured;
      const firstBody = await (await fetch(`${baseUrl}/${FIRST_TENANT}/geo-places?q=us&country=US`)).json() as Structured;
      expect(usBody.system).toBe(firstBody.system);
    });

    it('has each ad-server tenant name its own resolver', async () => {
      const first = await call(FIRST_TENANT, 'get_adcp_capabilities', {}, TOKEN);
      const system = placeSystem();
      expect(first.media_buy.execution.targeting.geo_places[system].catalog.resolver.url).toMatch(/\/inventory-adserver\/geo-places$/);
      expect(first.media_buy.execution.targeting.geo_places[system].catalog.resolver.url).not.toContain('/adserver-us/');
    });

    it('serves the three US regions from its resolver, and nothing for another country', async () => {
      const resolver = `${baseUrl}/${TENANT}/geo-places`;
      const all = await fetch(`${resolver}?q=us&country=US`);
      expect(all.status).toBe(200);
      const body = await all.json() as Structured;
      expect(body.system).toBe(placeSystem());
      expect(body.matches.map((match: Structured) => match.value).sort()).toEqual(['us_northeast', 'us_south', 'us_west']);
      for (const match of body.matches) expect(match.country).toBe('US');

      const byValue = await (await fetch(`${resolver}?value=us_west&country=US`)).json() as Structured;
      expect(byValue.matches.map((match: Structured) => match.value)).toEqual(['us_west']);

      // The resolver answers an unserved country with an empty page, not an error.
      const canada = await fetch(`${resolver}?q=us&country=CA`);
      expect(canada.status).toBe(200);
      expect((await canada.json() as Structured).matches).toEqual([]);
      const canadianValue = await (await fetch(`${resolver}?value=ca&country=CA`)).json() as Structured;
      expect(canadianValue.matches).toEqual([]);

      // A query needs q or value.
      expect((await fetch(`${resolver}?country=US`)).status).toBe(400);
    });

    it('returns exactly three products, priced in USD', async () => {
      const result = await productsOf(TOKEN);
      expectCanonical('get_products', result);
      expect(result.products.map((product: Structured) => product.product_id).sort()).toEqual(['harbor_guaranteed', 'meridian_guaranteed', 'northstar_auction']);
      for (const product of result.products as Structured[]) {
        for (const option of product.pricing_options) expect(option.currency).toBe('USD');
      }
      const byId = (id: string) => result.products.find((product: Structured) => product.product_id === id);
      expect(byId('meridian_guaranteed').delivery_type).toBe('guaranteed');
      expect(byId('meridian_guaranteed').pricing_options[0].fixed_price).toBe(5);
      expect(byId('harbor_guaranteed').delivery_type).toBe('guaranteed');
      expect(byId('harbor_guaranteed').pricing_options[0].fixed_price).toBe(6);
      expect(byId('northstar_auction').delivery_type).toBe('non_guaranteed');
      expect(byId('northstar_auction').pricing_options[0].floor_price).toBe(2);
    });
  });

  describe('booking', () => {
    const TOKEN = 'demo-adserver-us-booking-v1';
    beforeAll(() => provision(TOKEN));

    it('books a guaranteed and an auction package, runs the market forward and reads delivery', async () => {
      const { guaranteed, auction } = await bookBoth(TOKEN);
      expect(guaranteed.packages[0].impressions).toBe(100_000);
      expect(guaranteed.packages[0].budget).toBe(1000);

      const listed = await call(TENANT, 'get_media_buys', { account: ACCOUNT, media_buy_ids: [guaranteed.media_buy_id, auction.media_buy_id] }, TOKEN);
      expectCanonical('get_media_buys', listed);
      expect(listed.media_buys).toHaveLength(2);

      const advanced = await advanceTo(TOKEN, new Date(flightStart.getTime() + 5 * DAY_MS).toISOString());
      expect(advanced.success, JSON.stringify(advanced)).toBe(true);
      expect(advanced.simulated.seed_id).toBe('adserver-us-2027');
      expect(advanced.simulated.season_fingerprint).toBe(seasonFingerprint(ADSERVER_US_SEASON));

      const delivery = await call(TENANT, 'get_media_buy_delivery', {
        account: ACCOUNT, media_buy_ids: [guaranteed.media_buy_id, auction.media_buy_id],
      }, TOKEN);
      expectCanonical('get_media_buy_delivery', delivery);
      const [g, a] = delivery.media_buy_deliveries;
      expect(g.totals.impressions).toBeGreaterThan(0);
      expect(g.totals.impressions).toBeLessThanOrEqual(100_000);
      expect(a.totals.impressions).toBeGreaterThan(0);
      // The guaranteed line bills at its fixed rate and the auction line at the bid.
      expect(g.totals.spend).toBeCloseTo((g.totals.impressions * 5) / 1000, 0);
      expect(a.totals.spend).toBeCloseTo((a.totals.impressions * 3) / 1000, 0);
    });

    it('wins nothing for a bid below the Northstar floor', async () => {
      const token = 'demo-adserver-us-floor-v1';
      await provision(token);
      const products = await productsOf(token);
      const low = await call(TENANT, 'create_media_buy', {
        idempotency_key: key('low-bid'), account: ACCOUNT, brand: BRAND,
        start_time: flightStart.toISOString(), end_time: flightEnd.toISOString(),
        packages: [{ product_id: 'northstar_auction', pricing_option_id: pricingOptionOf(products, 'northstar_auction'), budget: 1000, bid_price: 1 }],
      }, token);
      expectCanonical('create_media_buy', low);
      expect((await advanceTo(token, new Date(flightStart.getTime() + 3 * DAY_MS).toISOString())).success).toBe(true);
      const delivery = await call(TENANT, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [low.media_buy_id] }, token);
      expectCanonical('get_media_buy_delivery', delivery);
      expect(delivery.media_buy_deliveries[0].totals.impressions).toBe(0);
    });
  });

  describe('controller scenarios', () => {
    it('lists the same scenarios as the other inventory tenants', async () => {
      const token = 'demo-adserver-us-scenarios-v1';
      await provision(token);
      const listed = await call(TENANT, 'comply_test_controller', { scenario: 'list_scenarios', account: ACCOUNT }, token);
      expect([...listed.scenarios].sort()).toEqual([...INVENTORY_COMPLY_SCENARIOS].sort());
      const first = await call(FIRST_TENANT, 'comply_test_controller', { scenario: 'list_scenarios', account: ACCOUNT }, token);
      expect([...listed.scenarios].sort()).toEqual([...first.scenarios].sort());
    });

    describe('win_share_cut', () => {
      let counter = 0;
      const afterFirstDay = new Date(flightStart.getTime() + DAY_MS).toISOString();
      const cut = (token: string, params: Record<string, unknown> = {}) =>
        control(token, 'win_share_cut', {
          operation: 'set', cut_id: 'outbid-1', win_share: 0.5, start_date: day(flightStart), end_date: day(flightEnd), ...params,
        });
      /** A fresh principal's two buys after the first serving day. */
      const firstDay = async (withCut: boolean) => {
        const token = `demo-adserver-us-cut-t${++counter}-v1`;
        await provision(token);
        const { guaranteed, auction } = await bookBoth(token);
        if (withCut) expect((await cut(token)).success).toBe(true);
        expect((await advanceTo(token, afterFirstDay)).success).toBe(true);
        const truth = await control(token, 'simulation_truth', {});
        expect(truth.success, JSON.stringify(truth).slice(0, 400)).toBe(true);
        const delivered = (packageId: string) => truth.packages.find((pkg: Structured) => pkg.package_id === packageId).delivered.impressions as number;
        return {
          truth,
          guaranteed: delivered(guaranteed.packages[0].package_id),
          auction: delivered(auction.packages[0].package_id),
        };
      };

      it('halves what the auction line wins and reports the cut, leaving the guaranteed line alone', async () => {
        const plain = await firstDay(false);
        const cutRun = await firstDay(true);
        expect(plain.auction).toBeGreaterThan(10_000);
        expect(cutRun.auction / plain.auction).toBeGreaterThan(0.49);
        expect(cutRun.auction / plain.auction).toBeLessThan(0.51);
        expect(cutRun.guaranteed).toBe(plain.guaranteed);

        expect(plain.truth).not.toHaveProperty('win_share_cuts');
        expect(cutRun.truth.win_share_cuts).toEqual([{
          cut_id: 'outbid-1', win_share: 0.5, start_date: day(flightStart), end_date: day(flightEnd),
          withheld_impressions: plain.auction - cutRun.auction,
        }]);
        expect(cutRun.truth.win_share_cuts[0].withheld_impressions).toBeGreaterThan(0);
        expectCanonicalAll('comply_test_controller', cutRun.truth);
      });
    });

    describe('conversion_cut', () => {
      const FACTOR = 0.5;
      const BOTH = ['non_guaranteed', 'guaranteed'];
      const afterTenDays = new Date(flightStart.getTime() + 10 * DAY_MS).toISOString();
      let counter = 0;
      const setCut = (token: string, params: Record<string, unknown> = {}, on = TENANT) =>
        control(token, 'conversion_cut', {
          operation: 'set', cut_id: 'landing-1', conversion_factor: FACTOR, start_date: day(flightStart), end_date: day(flightEnd), ...params,
        }, on);
      /** The unrounded conversions a package's cells carry: what the cut scales exactly. */
      const cellConversions = (truth: Structured, productId: string) =>
        ((truth.packages as Structured[]).find(pkg => pkg.product_id === productId)!.cells as Structured[])
          .reduce((sum, cell) => sum + (cell.conversions as number), 0);
      const deliveredConversions = (truth: Structured, productId: string) =>
        (truth.packages as Structured[]).find(pkg => pkg.product_id === productId)!.delivered.conversions as number;
      /** A fresh principal's two buys after ten flight days, with a cut from `cutParams` (the scenario's own delivery_types default when it leaves that out) or none when undefined. */
      const run = async (cutParams: Record<string, unknown> | undefined) => {
        const token = `demo-adserver-us-conv-t${++counter}-v1`;
        await provision(token);
        await bookBoth(token);
        if (cutParams) {
          const set = await setCut(token, cutParams);
          expect(set.success, JSON.stringify(set)).toBe(true);
        }
        expect((await advanceTo(token, afterTenDays)).success).toBe(true);
        const truth = await control(token, 'simulation_truth', {});
        expect(truth.success, JSON.stringify(truth).slice(0, 400)).toBe(true);
        return truth;
      };
      const expectHit = (cutRun: Structured, plain: Structured, productId: string) => {
        const expected = cellConversions(plain, productId);
        expect(expected, productId).toBeGreaterThan(0);
        expect(cellConversions(cutRun, productId)).toBeCloseTo(FACTOR * expected, 9);
        // The record stays within the carried remainder of what the cut expects.
        expect(Math.abs(deliveredConversions(cutRun, productId) - FACTOR * expected)).toBeLessThanOrEqual(0.5);
      };
      const expectUntouched = (cutRun: Structured, plain: Structured, productId: string) => {
        expect(cellConversions(cutRun, productId)).toBe(cellConversions(plain, productId));
        expect(deliveredConversions(cutRun, productId)).toBe(deliveredConversions(plain, productId));
      };

      it('cuts the auction line only by default, and reports non_guaranteed', async () => {
        const plain = await run(undefined);
        const cutRun = await run({});
        expectHit(cutRun, plain, 'northstar_auction');
        expectUntouched(cutRun, plain, 'meridian_guaranteed');
        expect(plain).not.toHaveProperty('conversion_cuts');
        expect(cutRun.conversion_cuts).toEqual([{
          cut_id: 'landing-1', conversion_factor: FACTOR, start_date: day(flightStart), end_date: day(flightEnd),
          delivery_types: ['non_guaranteed'], lost_conversions: cutRun.conversion_cuts[0].lost_conversions,
        }]);
        const expectedLoss = cellConversions(plain, 'northstar_auction') - cellConversions(cutRun, 'northstar_auction');
        expect(cutRun.conversion_cuts[0].lost_conversions).toBeGreaterThan(0);
        expect(Math.abs(cutRun.conversion_cuts[0].lost_conversions - expectedLoss)).toBeLessThanOrEqual(0.01 * 10);
        expectCanonicalAll('comply_test_controller', cutRun);
      });

      it('cuts the guaranteed line only when it lists guaranteed', async () => {
        const plain = await run(undefined);
        const cutRun = await run({ delivery_types: ['guaranteed'] });
        expectHit(cutRun, plain, 'meridian_guaranteed');
        expectUntouched(cutRun, plain, 'northstar_auction');
        expect(cutRun.conversion_cuts[0].delivery_types).toEqual(['guaranteed']);
        const expectedLoss = cellConversions(plain, 'meridian_guaranteed') - cellConversions(cutRun, 'meridian_guaranteed');
        expect(cutRun.conversion_cuts[0].lost_conversions).toBeGreaterThan(0);
        expect(Math.abs(cutRun.conversion_cuts[0].lost_conversions - expectedLoss)).toBeLessThanOrEqual(0.01 * 10);
        expectCanonicalAll('comply_test_controller', cutRun);
      });

      it('cuts both lines when it lists both, echoing the order given', async () => {
        const plain = await run(undefined);
        const cutRun = await run({ delivery_types: BOTH });
        expectHit(cutRun, plain, 'northstar_auction');
        expectHit(cutRun, plain, 'meridian_guaranteed');
        expect(cutRun.conversion_cuts[0].delivery_types).toEqual(BOTH);
        expect(cutRun.conversion_cuts[0].lost_conversions).toBeGreaterThan(0);
        expectCanonicalAll('comply_test_controller', cutRun);
      });

      it.each([
        ['an unknown type', ['bogus']], ['an empty array', []], ['a repeated type', ['guaranteed', 'guaranteed']],
      ])('refuses %s with INVALID_PARAMS and stores nothing', async (_label, value) => {
        const token = `demo-adserver-us-conv-t${++counter}-v1`;
        await provision(token);
        const refused = await setCut(token, { delivery_types: value });
        expect(refused).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
        expect(refused.error_detail).toContain('delivery_types');
        expect(await control(token, 'simulation_truth', {})).not.toHaveProperty('conversion_cuts');
      });

      it('refuses a non-sandbox account with FORBIDDEN', async () => {
        const token = `demo-adserver-us-conv-t${++counter}-v1`;
        await provision(token);
        const refused = await control(token, 'conversion_cut', {
          operation: 'set', cut_id: 'landing-1', conversion_factor: FACTOR, start_date: day(flightStart), delivery_types: ['guaranteed'],
        }, TENANT, { ...ACCOUNT, sandbox: false });
        expect(refused).toMatchObject({ success: false, error: 'FORBIDDEN' });
      });

      it('keeps a cut on this tenant out of the first ad server', async () => {
        const token = `demo-adserver-us-conv-t${++counter}-v1`;
        await provision(token);
        expect((await setCut(token)).success).toBe(true);
        const first = await control(token, 'simulation_truth', {}, FIRST_TENANT);
        expect(first.success, JSON.stringify(first).slice(0, 400)).toBe(true);
        expect(first).not.toHaveProperty('conversion_cuts');
        expect((await control(token, 'simulation_truth', {})).conversion_cuts).toHaveLength(1);
      });
    });

    describe('reporting_gap', () => {
      const BOTH = ['non_guaranteed', 'guaranteed'];
      const dayOfFlight = (index: number) => new Date(flightStart.getTime() + index * DAY_MS);
      /** A three-day gap on flight days 4 to 6. */
      const GAP_START = day(dayOfFlight(4));
      const GAP_END = day(dayOfFlight(6));
      let counter = 0;
      const nextToken = () => `demo-adserver-us-gap-t${++counter}-v1`;
      const setGap = (token: string, params: Record<string, unknown> = {}, on = TENANT) =>
        control(token, 'reporting_gap', { operation: 'set', gap_id: 'outage-1', start_date: GAP_START, end_date: GAP_END, ...params }, on);
      /** What a gap changes in a read; `reporting_period.end` and `status` keep moving with the clock. */
      const reported = (delivery: Structured) => ({
        by_package: delivery.by_package, totals: delivery.totals, daily_breakdown: delivery.daily_breakdown,
      });
      const principalWithBuys = async () => {
        const token = nextToken();
        await provision(token);
        const { guaranteed, auction } = await bookBoth(token);
        return { token, guaranteedId: guaranteed.media_buy_id as string, auctionId: auction.media_buy_id as string };
      };
      const read = async (who: Awaited<ReturnType<typeof principalWithBuys>>) => {
        const delivery = await call(TENANT, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [who.guaranteedId, who.auctionId] }, who.token);
        expectCanonical('get_media_buy_delivery', delivery);
        const byId = (id: string) => delivery.media_buy_deliveries.find((entry: Structured) => entry.media_buy_id === id) as Structured;
        return { guaranteed: byId(who.guaranteedId), auction: byId(who.auctionId) };
      };
      /** Both buys read on flight days 3, 5, 6 and 7 by a principal with a gap and by one without. */
      const walk = async (gapParams: Record<string, unknown>) => {
        const gapped = await principalWithBuys();
        const untouched = await principalWithBuys();
        const set = await setGap(gapped.token, gapParams);
        expect(set.success, JSON.stringify(set)).toBe(true);
        const days: Record<number, { mine: Awaited<ReturnType<typeof read>>; theirs: Awaited<ReturnType<typeof read>> }> = {};
        for (const index of [3, 5, 6, 7]) {
          for (const who of [gapped, untouched]) expect((await advanceTo(who.token, dayOfFlight(index).toISOString())).success).toBe(true);
          days[index] = { mine: await read(gapped), theirs: await read(untouched) };
        }
        expect(days[3].mine.auction.totals.impressions).toBeGreaterThan(0);
        expect(days[3].mine.guaranteed.totals.impressions).toBeGreaterThan(0);
        return { days, gapped };
      };
      type Line = 'auction' | 'guaranteed';
      const expectHeld = (days: Awaited<ReturnType<typeof walk>>['days'], line: Line) => {
        for (const index of [5, 6]) {
          expect(reported(days[index].mine[line]), `${line} flight day ${index}`).toEqual(reported(days[3].mine[line]));
          expect(days[index].theirs[line].totals.impressions, `${line} flight day ${index}`).toBeGreaterThan(days[3].mine[line].totals.impressions);
        }
        // The first report after the gap carries every held day.
        expect(reported(days[7].mine[line])).toEqual(reported(days[7].theirs[line]));
      };
      const expectMoving = (days: Awaited<ReturnType<typeof walk>>['days'], line: Line) => {
        for (const index of [5, 6, 7]) expect(reported(days[index].mine[line]), `${line} flight day ${index}`).toEqual(reported(days[index].theirs[line]));
        expect(days[6].mine[line].totals.impressions).toBeGreaterThan(days[3].mine[line].totals.impressions);
        expect(days[6].mine[line].daily_breakdown.length).toBeGreaterThan(days[3].mine[line].daily_breakdown.length);
      };

      it('holds only the auction line by default, and reports non_guaranteed', async () => {
        const { days, gapped } = await walk({});
        expectHeld(days, 'auction');
        expectMoving(days, 'guaranteed');
        const truth = await control(gapped.token, 'simulation_truth', {});
        expect(truth.reporting_gaps).toEqual([{ gap_id: 'outage-1', start_date: GAP_START, end_date: GAP_END, delivery_types: ['non_guaranteed'] }]);
        expectCanonicalAll('comply_test_controller', truth);
      });

      it('holds the guaranteed line only when it lists guaranteed', async () => {
        const { days, gapped } = await walk({ delivery_types: ['guaranteed'] });
        expectHeld(days, 'guaranteed');
        expectMoving(days, 'auction');
        const truth = await control(gapped.token, 'simulation_truth', {});
        expect(truth.reporting_gaps).toEqual([{ gap_id: 'outage-1', start_date: GAP_START, end_date: GAP_END, delivery_types: ['guaranteed'] }]);
        expectCanonicalAll('comply_test_controller', truth);
      });

      it('holds both lines when it lists both, echoing the order given', async () => {
        const { days, gapped } = await walk({ delivery_types: BOTH });
        expectHeld(days, 'auction');
        expectHeld(days, 'guaranteed');
        const truth = await control(gapped.token, 'simulation_truth', {});
        expect(truth.reporting_gaps).toEqual([{ gap_id: 'outage-1', start_date: GAP_START, end_date: GAP_END, delivery_types: BOTH }]);
        expectCanonicalAll('comply_test_controller', truth);
      });

      it.each([
        ['an unknown type', ['bogus']], ['an empty array', []], ['a repeated type', ['guaranteed', 'guaranteed']],
      ])('refuses %s with INVALID_PARAMS and stores nothing', async (_label, value) => {
        const token = nextToken();
        await provision(token);
        const refused = await setGap(token, { delivery_types: value });
        expect(refused).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
        expect(refused.error_detail).toContain('delivery_types');
        expect(await control(token, 'simulation_truth', {})).not.toHaveProperty('reporting_gaps');
      });

      it('refuses a non-sandbox account with FORBIDDEN', async () => {
        const token = nextToken();
        await provision(token);
        const refused = await control(token, 'reporting_gap', {
          operation: 'set', gap_id: 'outage-1', start_date: GAP_START, end_date: GAP_END, delivery_types: ['guaranteed'],
        }, TENANT, { ...ACCOUNT, sandbox: false });
        expect(refused).toMatchObject({ success: false, error: 'FORBIDDEN' });
      });

      it('keeps a gap on this tenant out of the first ad server', async () => {
        const token = nextToken();
        await provision(token);
        expect((await setGap(token)).success).toBe(true);
        const first = await control(token, 'simulation_truth', {}, FIRST_TENANT);
        expect(first.success, JSON.stringify(first).slice(0, 400)).toBe(true);
        expect(first).not.toHaveProperty('reporting_gaps');
        expect((await control(token, 'simulation_truth', {})).reporting_gaps).toHaveLength(1);
      });
    });

    it('keeps its market apart from the first ad server, and reset_state clears both', async () => {
      const token = 'demo-adserver-us-markets-v1';
      await provision(token);
      const { guaranteed } = await bookBoth(token);

      const firstBuys = await call(FIRST_TENANT, 'get_media_buys', { account: ACCOUNT }, token);
      expect(firstBuys.media_buys).toHaveLength(0);
      const buys = await call(TENANT, 'get_media_buys', { account: ACCOUNT }, token);
      expect(buys.media_buys).toHaveLength(2);
      expect(buys.media_buys.map((buy: Structured) => buy.media_buy_id)).toContain(guaranteed.media_buy_id);

      const firstProducts = await productsOf(token, ACCOUNT, FIRST_TENANT);
      const booked = await call(FIRST_TENANT, 'create_media_buy', {
        idempotency_key: key('first'), account: ACCOUNT, brand: BRAND,
        start_time: flightStart.toISOString(), end_time: flightEnd.toISOString(),
        packages: [{ product_id: 'ros_display_guaranteed', pricing_option_id: pricingOptionOf(firstProducts, 'ros_display_guaranteed'), budget: 1000, impressions: 40_000 }],
      }, token);
      expectCanonical('create_media_buy', booked);
      const firstAfter = await call(FIRST_TENANT, 'get_media_buys', { account: ACCOUNT }, token);
      expect(firstAfter.media_buys).toHaveLength(1);
      const usAfter = await call(TENANT, 'get_media_buys', { account: ACCOUNT }, token);
      const productsIn = (buys: Structured[]) => buys.flatMap(buy => buy.packages.map((pkg: Structured) => pkg.product_id)).sort();
      expect(productsIn(usAfter.media_buys)).toEqual(['meridian_guaranteed', 'northstar_auction']);
      expect(productsIn(firstAfter.media_buys)).toEqual(['ros_display_guaranteed']);

      const reset = await call(TENANT, 'comply_test_controller', { scenario: 'reset_state', account: ACCOUNT }, token);
      expect(reset.success, JSON.stringify(reset).slice(0, 500)).toBe(true);
      expect((await call(TENANT, 'get_media_buys', { account: ACCOUNT }, token)).media_buys).toHaveLength(0);
      expect((await call(FIRST_TENANT, 'get_media_buys', { account: ACCOUNT }, token)).media_buys).toHaveLength(0);
    });

    it('starts the clock of an unused sandbox on the tenant, then refuses while it holds a buy', async () => {
      const fresh = 'demo-adserver-us-start-fresh-v1';
      await provision(fresh);
      const started = await control(fresh, 'sandbox_clock', { operation: 'start', to: '2026-11-05T00:00:00Z' });
      expect(started).toMatchObject({ success: true, simulated: { simulated_now: '2026-11-05T00:00:00.000Z', pinned: true } });
      expect(started.simulated.seed_id).toBe('adserver-us-2027');
      expect(started.simulated.season_fingerprint).toBe(seasonFingerprint(ADSERVER_US_SEASON));
      expect(started.simulated.engine_version).toBe(ENGINE_VERSION);

      const held = 'demo-adserver-us-start-held-v1';
      await provision(held);
      await bookBoth(held);
      for (const on of [TENANT, FIRST_TENANT]) {
        const refused = await control(held, 'sandbox_clock', { operation: 'start', to: '2026-11-05T00:00:00Z' }, on);
        expect(refused.success, on).toBe(false);
        expect(refused.error, on).toBe('INVALID_TRANSITION');
        expect(refused.error_detail, on).toContain('adserver-us holds your media buys, creatives or seeded products');
      }
    });
  });

  describe('what a buyer can read', () => {
    const TOKEN = 'demo-adserver-us-wording-v1';
    const HOST = /test-agent\.adcontextprotocol\.org/g;
    /** Platform-owned names: the controller tool, its capability block and the
     * scenario names every inventory tenant declares. */
    const PLATFORM_NAMES = new RegExp(
      ['compliance_testing', 'comply_test_controller', ...INVENTORY_COMPLY_SCENARIOS].map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
      'g',
    );
    const scrub = (text: string) => text.replace(HOST, '').replace(PLATFORM_NAMES, '').replace(PUBLISHER_DOMAIN_PATTERN, '');
    const hits = (text: string) => [...scrub(text).matchAll(new RegExp(BANNED.source, 'gi'))].map(match => match[0]);

    const initialize = async (): Promise<Structured> => {
      const response = await fetch(`${baseUrl}/${TENANT}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2025-03-26', clientInfo: { name: 'buyer-agent', version: '1.0.0' }, capabilities: {} },
        }),
      });
      const text = await response.text();
      const data = text.startsWith('{') ? text : text.split('\n').find(line => line.startsWith('data:'))?.slice(5) ?? '{}';
      return JSON.parse(data) as Structured;
    };

    beforeAll(() => provision(TOKEN, PLAIN_ACCOUNT));

    it('scans for what it should, and strips only the platform names', () => {
      expect(hits('a simulated example, scenario one')).toEqual(['simulated', 'example', 'scenario']);
      expect(hits('https://test-agent.adcontextprotocol.org/x comply_test_controller sandbox_clock simulation_truth')).toEqual([]);
      expect(hits('a test of the tenant')).toEqual(['test']);
    });

    it('allows the three publisher domains as whole strings and no other example', () => {
      expect(hits('northstar.example meridian.example harbor.example')).toEqual([]);
      expect(hits('"domain":"harbor.example"')).toEqual([]);
      for (const other of ['other.example', 'northstar.example.com', 'www.northstar.example', 'xmeridian.example', 'harbor.examples', 'inventory-buyer.example', 'example']) {
        expect(hits(other), other).not.toEqual([]);
      }
    });

    it('keeps the season, tenant id and label free of the banned words', () => {
      expect(hits(JSON.stringify(ADSERVER_US_SEASON))).toEqual([]);
      for (const text of stringsOf(ADSERVER_US_SEASON)) {
        if (PUBLISHER_DOMAINS.includes(text)) continue;
        expect(text, text).not.toMatch(BANNED);
      }
      expect(ADSERVER_US_SEASON.properties.map(property => property.domain).sort()).toEqual([...PUBLISHER_DOMAINS].sort());
      for (const product of ADSERVER_US_SEASON.products) expect(product.product_id).not.toMatch(BANNED);
      expect(TENANT).not.toMatch(BANNED);
      expect(INVENTORY_ADSERVER_US_TENANT_ID).not.toMatch(BANNED);
      expect(INVENTORY_TENANT_PROFILES[TENANT].seed.seed_id).not.toMatch(BANNED);
    });

    it('keeps the label free of the banned words', () => {
      // The label is configuration, not a response: read it through the tenant config builder.
      const { config } = buildInventoryTenantConfig(TENANT, 'https://tenant.invalid');
      expect(config.label).toBeDefined();
      expect(config.label).not.toMatch(BANNED);
    });

    it('serves clean initialize, capabilities, products, formats and resolver bodies', async () => {
      const init = await initialize();
      expect(init.result?.serverInfo, JSON.stringify(init).slice(0, 400)).toBeDefined();
      expect(init.result.serverInfo.name).not.toBe('adcp-training-agent');
      expect(hits(JSON.stringify(init.result.serverInfo))).toEqual([]);

      const capabilities = await call(TENANT, 'get_adcp_capabilities', {}, TOKEN);
      // The controller's capability block is the platform's own: its key and
      // the scenario names every inventory tenant declares.
      const { compliance_testing: _controller, ...declared } = capabilities;
      expect(hits(JSON.stringify(declared))).toEqual([]);

      const products = await productsOf(TOKEN, PLAIN_ACCOUNT);
      expectCanonical('get_products', products);
      expect(hits(JSON.stringify(products))).toEqual([]);

      const formats = await call(TENANT, 'list_creative_formats', {}, TOKEN);
      expect(formats.adcp_error ?? formats.__envelope).toBeUndefined();
      expect(hits(JSON.stringify(formats))).toEqual([]);

      const resolver = await (await fetch(`${baseUrl}/${TENANT}/geo-places?q=us&country=US`)).text();
      expect(hits(resolver)).toEqual([]);
    });

    it('serves clean booking, listing and delivery bodies', async () => {
      // The buyer is the plain one: the main buyer's own strings would trip the scan when echoed.
      const { guaranteed, auction } = await bookBoth(TOKEN, PLAIN_ACCOUNT);
      const ids = [guaranteed.media_buy_id, auction.media_buy_id];
      expect(hits(JSON.stringify(guaranteed))).toEqual([]);
      expect(hits(JSON.stringify(auction))).toEqual([]);

      const listed = await call(TENANT, 'get_media_buys', { account: PLAIN_ACCOUNT, media_buy_ids: ids }, TOKEN);
      expectCanonical('get_media_buys', listed);
      expect(hits(JSON.stringify(listed))).toEqual([]);

      const advanced = await control(TOKEN, 'sandbox_clock', { operation: 'advance_time', to: new Date(flightStart.getTime() + 5 * DAY_MS).toISOString() }, TENANT, PLAIN_ACCOUNT);
      expect(advanced.success, JSON.stringify(advanced)).toBe(true);
      const delivery = await call(TENANT, 'get_media_buy_delivery', { account: PLAIN_ACCOUNT, media_buy_ids: ids }, TOKEN);
      expectCanonical('get_media_buy_delivery', delivery);
      expect(hits(JSON.stringify(delivery))).toEqual([]);
    });

    it('has a signing key id without the platform prefix', async () => {
      const kid = buildInventoryTenantConfig(TENANT, 'http://localhost').config.signingKey.keyId;
      expect(kid).toBeTruthy();
      expect(kid).not.toContain('training');
      expect(kid).not.toMatch(BANNED);
      const jwks = await (await fetch(`${baseUrl}/.well-known/jwks.json`)).json() as { keys: Array<{ kid?: string }> };
      expect(jwks.keys.map(entry => entry.kid)).toContain(kid);
    });
  });
});
