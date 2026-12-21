/**
 * The `clearing_price_shift` controller scenario and the bid landscape's
 * readout in `simulation_truth`, over MCP. The ad server tenant runs a season
 * file with a bid landscape; `/inventory-content` and `/adserver-us` run their
 * shipped seasons, which have none. The env var is set before the router
 * module loads, so this file keeps `tenants/inventory.ts` out of its static
 * imports.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { getCanonicalToolValidator } from '@adcp/sdk/schemas';

const FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fixtures/inventory-sim/landscape-season.yaml',
);
const ENV_VAR = 'TRAINING_AGENT_INVENTORY_ADSERVER_SEASON_FILE';
const previousSeasonFile = process.env[ENV_VAR];
process.env[ENV_VAR] = FIXTURE;
process.env.PUBLIC_TEST_AGENT_TOKEN = 'inventory-bid-landscape-test-public-token';

import { stopSessionCleanup } from '../../src/training-agent/state.js';
import { setSandboxWallClockForTesting } from '../../src/training-agent/account-sandbox.js';
import { setWorldBuildClockForTesting } from '../../src/training-agent/inventory-sim/sandbox-world.js';
import { parseSeasonSeed, readSeasonFile, seasonFingerprint } from '../../src/training-agent/inventory-sim/season-file.js';
import { TRAINING_FORMAT_LABELS } from '../../src/training-agent/product-factory.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const WALL_CLOCK = '2026-11-20T09:00:00Z';
const ACCOUNT = { brand: { domain: 'inventory-buyer.example' }, operator: 'inventory-buyer.example', sandbox: true };
const BRAND = { domain: 'inventory-buyer.example' };
const LANDSCAPE_TENANT = 'inventory-adserver';
const SHIPPED_TENANTS = ['inventory-content', 'adserver-us'];

type Structured = Record<string, any>;

function expectCanonical(tool: string, value: Structured): void {
  const validate = getCanonicalToolValidator(tool, 'sync', { adcpVersion: '3.2' }) as
    | (((payload: unknown) => boolean) & { errors?: unknown })
    | undefined;
  expect(validate, `no canonical validator for ${tool}`).toBeDefined();
  if (value.adcp_error || value.__envelope) throw new Error(`${tool} failed: ${JSON.stringify(value).slice(0, 1500)}`);
  const ok = validate!(value);
  expect(ok, `${tool}: ${JSON.stringify(validate!.errors)?.slice(0, 1500)}`).toBe(true);
}

describe('clearing_price_shift and the bid landscape on the inventory tenants', () => {
  let server: http.Server;
  let baseUrl: string;
  let rpcId = 0;
  let tokenCounter = 0;
  let keyCounter = 0;

  const freshToken = () => `demo-bid-landscape-t${++tokenCounter}-${(tokenCounter * 7919 + 0xabc).toString(16).padStart(8, '0')}-v1`;
  const flightStart = new Date(Date.parse(WALL_CLOCK.slice(0, 10)) + 2 * DAY_MS);
  const flightEnd = new Date(flightStart.getTime() + 30 * DAY_MS);
  const flightStartDate = flightStart.toISOString().slice(0, 10);
  const flightEndDate = flightEnd.toISOString().slice(0, 10);
  const afterFirstDay = new Date(flightStart.getTime() + DAY_MS).toISOString();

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

  const control = (token: string, scenario: string, params: Record<string, unknown>, on = LANDSCAPE_TENANT, account: Record<string, unknown> = ACCOUNT) =>
    call(on, 'comply_test_controller', { scenario, account, params }, token);
  const shift = (token: string, params: Record<string, unknown> = {}, on = LANDSCAPE_TENANT) =>
    control(token, 'clearing_price_shift', { operation: 'set', shift_id: 'squeeze-1', shift: 0.25, start_date: flightStartDate, end_date: flightEndDate, ...params }, on);
  const clear = (token: string, params: Record<string, unknown> = {}, on = LANDSCAPE_TENANT) =>
    control(token, 'clearing_price_shift', { operation: 'clear', ...params }, on);
  const advanceTo = (token: string, to: string, on = LANDSCAPE_TENANT) => control(token, 'sandbox_clock', { operation: 'advance_time', to }, on);
  const truthOf = (token: string, params: Record<string, unknown> = {}, on = LANDSCAPE_TENANT) => control(token, 'simulation_truth', params, on);

  const provision = async (token: string, on = LANDSCAPE_TENANT) => {
    const synced = await call(on, 'sync_accounts', {
      idempotency_key: `bid-landscape-provision-${on}-${token}`,
      accounts: [{ ...ACCOUNT, billing: 'operator' }],
    }, token);
    if (synced.adcp_error || synced.__envelope) throw new Error(`sync_accounts failed: ${JSON.stringify(synced).slice(0, 500)}`);
  };

  const book = async (token: string, packages: Array<Record<string, unknown>>, on = LANDSCAPE_TENANT) => {
    const booked = await call(on, 'create_media_buy', {
      idempotency_key: `bid-landscape-${token}-${++keyCounter}`, account: ACCOUNT, brand: BRAND,
      start_time: flightStart.toISOString(), end_time: flightEnd.toISOString(), packages,
    }, token);
    expect(booked.adcp_error, JSON.stringify(booked).slice(0, 400)).toBeUndefined();
    return booked;
  };
  const bookBannerAuction = (token: string) =>
    book(token, [{ product_id: 'banner_auction', pricing_option_id: 'banner_auction_cpm', budget: 30_000, bid_price: 3 }]);
  const bookGuaranteed = (token: string) =>
    book(token, [{ product_id: 'banner_guaranteed', pricing_option_id: 'banner_guaranteed_cpm', budget: 800, impressions: 100_000 }]);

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
    if (previousSeasonFile === undefined) delete process.env[ENV_VAR];
    else process.env[ENV_VAR] = previousSeasonFile;
    setSandboxWallClockForTesting();
    stopSessionCleanup();
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  describe('the scenario', () => {
    it('is listed on every inventory tenant and refuses a non-sandbox account', async () => {
      const token = freshToken();
      await provision(token);
      for (const on of [LANDSCAPE_TENANT, ...SHIPPED_TENANTS]) {
        const listed = await call(on, 'comply_test_controller', { scenario: 'list_scenarios', account: ACCOUNT }, token);
        expect(listed.scenarios, on).toContain('clearing_price_shift');
        const capabilities = await call(on, 'get_adcp_capabilities', {}, token);
        expect(capabilities.compliance_testing.scenarios, on).toContain('clearing_price_shift');
      }
      const refused = await control(token, 'clearing_price_shift', { operation: 'clear' }, LANDSCAPE_TENANT, { ...ACCOUNT, sandbox: false });
      expect(refused.success).toBe(false);
      expect(refused.error).toBe('FORBIDDEN');
    });

    it('refuses a set on a season with no landscape and lets a clear through', async () => {
      const token = freshToken();
      await provision(token);
      for (const on of SHIPPED_TENANTS) {
        const refused = await shift(token, {}, on);
        expect(refused, on).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
        expect(refused.error_detail, on).toContain('this market has no bid landscape');
        const cleared = await clear(token, {}, on);
        expect(cleared, on).toMatchObject({ success: true, clearing_price_shifts: [] });
        expect(await truthOf(token, {}, on), on).not.toHaveProperty('clearing_price_shifts');
      }
    });

    it('answers set and clear per the comply_test_controller schema', async () => {
      const token = freshToken();
      await provision(token);
      const set = await shift(token, { placement_ids: ['banner'] });
      expect(set.success, JSON.stringify(set)).toBe(true);
      expect(set.clearing_price_shift).toEqual({
        shift_id: 'squeeze-1', shift: 0.25, start_date: flightStartDate, end_date: flightEndDate,
        placement_ids: ['banner'], lost_impressions: 0,
      });
      expect(set.clearing_price_shifts).toEqual([set.clearing_price_shift]);
      expect(set.message).toContain('squeeze-1');
      expectCanonical('comply_test_controller', set);
      const cleared = await clear(token, { shift_id: 'squeeze-1' });
      expect(cleared).toMatchObject({ success: true, clearing_price_shifts: [] });
      expect(cleared).not.toHaveProperty('clearing_price_shift');
      expect(typeof cleared.message).toBe('string');
      expectCanonical('comply_test_controller', cleared);
    });

    it('accepts a scope that names a placement without a landscape, and refuses an unknown id by name', async () => {
      const token = freshToken();
      await provision(token);
      const sidebar = await shift(token, { placement_ids: ['sidebar'] });
      expect(sidebar.success, JSON.stringify(sidebar)).toBe(true);
      const unknown = await shift(token, { shift_id: 'squeeze-2', placement_ids: ['banner', 'no_such_placement'] });
      expect(unknown).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect(unknown.error_detail).toContain('no_such_placement');
    });

    it('refuses malformed params with INVALID_PARAMS naming the field', async () => {
      const token = freshToken();
      await provision(token);
      const refusedWith = async (params: Record<string, unknown>) => {
        const refused = await control(token, 'clearing_price_shift', params);
        expect(refused.success, JSON.stringify(params)).toBe(false);
        expect(refused.error, JSON.stringify(params)).toBe('INVALID_PARAMS');
        return refused.error_detail as string;
      };
      const base = { operation: 'set', shift_id: 'squeeze-1', shift: 0.25, start_date: flightStartDate, end_date: flightEndDate };
      expect(await refusedWith({ operation: 'pause' })).toContain('operation');
      expect(await refusedWith({ ...base, shift_id: 7 })).toContain('shift_id');
      expect(await refusedWith({ ...base, shift_id: 'Not Valid' })).toContain('shift_id');
      expect(await refusedWith({ ...base, shift: '0.25' })).toContain('shift');
      expect(await refusedWith({ ...base, shift: 0 })).toContain('shift');
      expect(await refusedWith({ ...base, shift: 1.5 })).toContain('shift');
      expect(await refusedWith({ ...base, start_date: '2026-02-30' })).toContain('start_date');
      expect(await refusedWith({ ...base, end_date: 20270101 })).toContain('end_date');
      expect(await refusedWith({ ...base, placement_ids: 'banner' })).toContain('placement_ids');
      expect(await refusedWith({ ...base, property_ids: [3] })).toContain('property_ids');
      expect(await refusedWith({ ...base, region_ids: [] })).toContain('region_ids');
      expect(await refusedWith({ operation: 'clear', shift_id: 7 })).toContain('shift_id');
      expect(await truthOf(token)).not.toHaveProperty('clearing_price_shifts');
    });

    it('refuses a param outside the allowed set, naming it, so a typo never widens a shift', async () => {
      const token = freshToken();
      await provision(token);
      const base = { operation: 'set', shift_id: 'squeeze-1', shift: 0.25, start_date: flightStartDate, end_date: flightEndDate };
      const typo = await control(token, 'clearing_price_shift', { ...base, placement_id: ['banner'] });
      expect(typo).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect(typo.error_detail).toContain('placement_id');
      const crossed = await control(token, 'clearing_price_shift', { operation: 'clear', shift_id: 'squeeze-1', shift: 0.25 });
      expect(crossed).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect(crossed.error_detail).toContain('shift');
      const misspelled = await control(token, 'clearing_price_shift', { operation: 'clear', shiftid: 'squeeze-1' });
      expect(misspelled).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect(misspelled.error_detail).toContain('shiftid');
      expect(await truthOf(token)).not.toHaveProperty('clearing_price_shifts');
    });

    it('treats an identical retry as a no-op after the clock moves, and refuses a changed duplicate, a past start and a started clear', async () => {
      const token = freshToken();
      await provision(token);
      await bookBannerAuction(token);
      const first = await shift(token);
      expect(first.success, JSON.stringify(first)).toBe(true);
      expect((await advanceTo(token, afterFirstDay)).success).toBe(true);
      const before = await truthOf(token);
      const retry = await shift(token);
      expect(retry.success, JSON.stringify(retry)).toBe(true);
      expect(retry.clearing_price_shift).toEqual(before.clearing_price_shifts[0]);
      expect(retry.clearing_price_shifts).toEqual(before.clearing_price_shifts);
      expect(await truthOf(token)).toEqual(before);

      const changed = await shift(token, { shift: 0.4 });
      expect(changed).toMatchObject({ success: false, error: 'INVALID_TRANSITION' });
      const past = await shift(token, { shift_id: 'squeeze-2' });
      expect(past).toMatchObject({ success: false, error: 'INVALID_TRANSITION' });
      const refused = await clear(token, { shift_id: 'squeeze-1' });
      expect(refused).toMatchObject({ success: false, error: 'INVALID_TRANSITION' });
      expect((await clear(token)).error).toBe('INVALID_TRANSITION');
      expect((await truthOf(token)).clearing_price_shifts).toHaveLength(1);
    });

    it('keeps a shift to its principal and its tenant', async () => {
      const tokenA = freshToken();
      const tokenB = freshToken();
      await provision(tokenA);
      await provision(tokenB);
      expect((await shift(tokenA)).success).toBe(true);
      expect(await truthOf(tokenB)).not.toHaveProperty('clearing_price_shifts');
      expect(await truthOf(tokenA, {}, 'inventory-content')).not.toHaveProperty('clearing_price_shifts');
      expect((await truthOf(tokenA)).clearing_price_shifts).toHaveLength(1);
    });

    it('counts a shift as market content when the clock starts, and reset_state removes it', async () => {
      const token = freshToken();
      await provision(token);
      expect((await shift(token)).success).toBe(true);
      const refused = await control(token, 'sandbox_clock', { operation: 'start', to: '2026-11-05T00:00:00Z' });
      expect(refused).toMatchObject({ success: false, error: 'INVALID_TRANSITION' });
      expect(refused.error_detail).toContain('clearing price shift');
      expect((await control(token, 'reset_state', {})).success).toBe(true);
      expect(await truthOf(token)).not.toHaveProperty('clearing_price_shifts');
      const started = await control(token, 'sandbox_clock', { operation: 'start', to: '2026-11-05T00:00:00Z' });
      expect(started.success, JSON.stringify(started)).toBe(true);
    });

    it('leaves the refusal text unchanged on a market that holds no shift', async () => {
      const token = freshToken();
      await provision(token);
      const cut = await control(token, 'conversion_cut', {
        operation: 'set', cut_id: 'landing-1', conversion_factor: 0.5, start_date: flightStartDate, end_date: flightEndDate,
      });
      expect(cut.success, JSON.stringify(cut)).toBe(true);
      const refused = await control(token, 'sandbox_clock', { operation: 'start', to: '2026-11-05T00:00:00Z' });
      expect(refused.error_detail).toBe(
        'start sets the clock of an unused sandbox only: inventory-adserver holds your media buys, creatives or seeded products, or a win share cut, a conversion cut or a reporting gap. Call reset_state on an inventory tenant, then start.',
      );
    });
  });

  describe('an uploaded world with a bid landscape', () => {
    const UPLOAD_TENANT = 'adserver-us';
    const landscapeWorld = (): Record<string, any> => ({
      ...(parseYaml(fs.readFileSync(FIXTURE, 'utf8'), { schema: 'core' }) as Record<string, any>),
      seed_id: 'landscape-upload-2027',
    });
    const withoutLandscape = (): Record<string, any> => {
      const world = landscapeWorld();
      for (const placement of world.placements) delete placement.bid_landscape;
      return world;
    };
    const fingerprintOf = (world: Record<string, any>) =>
      seasonFingerprint(parseSeasonSeed(world, 'world', { formats: TRAINING_FORMAT_LABELS }));
    const put = (token: string, season: unknown) => control(token, 'sandbox_world', { operation: 'put', season }, UPLOAD_TENANT);

    beforeEach(() => {
      let now = 0;
      setWorldBuildClockForTesting(() => (now += 1000));
    });
    afterEach(() => setWorldBuildClockForTesting());

    it('accepts a placement bid_landscape through put, and its fingerprint differs from the same world without one', async () => {
      const withLandscape = landscapeWorld();
      const without = withoutLandscape();
      expect(fingerprintOf(withLandscape)).not.toBe(fingerprintOf(without));

      const first = freshToken();
      const putWith = await put(first, withLandscape);
      expect(putWith.success, JSON.stringify(putWith).slice(0, 600)).toBe(true);
      expect(putWith.sandbox_world.season_fingerprint).toBe(fingerprintOf(withLandscape));

      const second = freshToken();
      const putWithout = await put(second, without);
      expect(putWithout.success, JSON.stringify(putWithout).slice(0, 600)).toBe(true);
      expect(putWithout.sandbox_world.season_fingerprint).toBe(fingerprintOf(without));
      expect(putWithout.sandbox_world.season_fingerprint).not.toBe(putWith.sandbox_world.season_fingerprint);

      const got = await control(first, 'sandbox_world', { operation: 'get' }, UPLOAD_TENANT);
      expect(got.sandbox_world.season_fingerprint).toBe(fingerprintOf(withLandscape));
    });

    it('refuses an uploaded landscape whose ranges are invalid', async () => {
      const world = landscapeWorld();
      world.placements[0].bid_landscape = { median_cpm: 2.62, sigma: -1 };
      const refused = await put(freshToken(), world);
      expect(refused.success).not.toBe(true);
      expect(JSON.stringify(refused)).toContain('bid_landscape');
    });

    it('sets a clearing_price_shift on a market running the uploaded world, and simulation_truth reports its landscape', async () => {
      const token = freshToken();
      await provision(token, UPLOAD_TENANT);
      const world = landscapeWorld();
      expect((await put(token, world)).success).toBe(true);

      const set = await shift(token, {}, UPLOAD_TENANT);
      expect(set.success, JSON.stringify(set).slice(0, 600)).toBe(true);

      const truth = await truthOf(token, {}, UPLOAD_TENANT);
      expect(truth.success, JSON.stringify(truth).slice(0, 600)).toBe(true);
      expect(truth.seed_id).toBe('landscape-upload-2027');
      expect(truth.season_fingerprint).toBe(fingerprintOf(world));
      expect(truth.bid_landscape).toEqual([{
        placement_id: 'banner', distribution: 'lognormal', median_cpm: 2.62, sigma: 0.35, daily_sigma: 0.05, floor_cpm: 2,
      }]);
      expect(truth.clearing_price_shifts).toHaveLength(1);
    });

    it('refuses a shift on a market running the uploaded world without a landscape', async () => {
      const token = freshToken();
      await provision(token, UPLOAD_TENANT);
      expect((await put(token, withoutLandscape())).success).toBe(true);
      const refused = await shift(token, {}, UPLOAD_TENANT);
      expect(refused.success).not.toBe(true);
      const truth = await truthOf(token, {}, UPLOAD_TENANT);
      expect(truth.bid_landscape).toBeUndefined();
    });
  });

  describe('simulation_truth', () => {
    /** A fresh principal's auction buy after its first serving day under a shift. */
    const shiftedFirstDay = async () => {
      const token = freshToken();
      await provision(token);
      const auction = await bookBannerAuction(token);
      const guaranteed = await bookGuaranteed(token);
      expect((await shift(token)).success).toBe(true);
      expect((await advanceTo(token, afterFirstDay)).success).toBe(true);
      return { token, auction, guaranteed };
    };

    it('reports the landscape, the shift and its lost impressions, and each auction package day', async () => {
      const { token } = await shiftedFirstDay();
      const truth = await truthOf(token, { include: ['auction_days'] });
      expect(truth.success, JSON.stringify(truth).slice(0, 400)).toBe(true);
      expect(truth.seed_id).toBe('landscape-season');
      expect(truth.season_fingerprint).toBe(seasonFingerprint(readSeasonFile(FIXTURE)));
      expect(truth.bid_landscape).toEqual([{
        placement_id: 'banner', distribution: 'lognormal', median_cpm: 2.62, sigma: 0.35, daily_sigma: 0.05, floor_cpm: 2,
      }]);
      expect(truth.clearing_price_shifts).toHaveLength(1);
      expect(truth.clearing_price_shifts[0].lost_impressions).toBeGreaterThan(0);
      const auctionPackage = truth.packages.find((pkg: Structured) => pkg.product_id === 'banner_auction');
      expect(auctionPackage.auction_days).toHaveLength(1);
      expect(Object.keys(auctionPackage.auction_days[0]).sort()).toEqual(
        ['bid_cpm', 'date', 'limited_by', 'median_cpm_realised', 'remaining', 'won', 'win_rate'].sort(),
      );
      expect(auctionPackage.auction_days[0].date).toBe(flightStartDate);
      expect(auctionPackage.auction_days[0].bid_cpm).toBe(3);
      const guaranteedPackage = truth.packages.find((pkg: Structured) => pkg.product_id === 'banner_guaranteed');
      expect(guaranteedPackage).not.toHaveProperty('auction_days');
      expectCanonical('comply_test_controller', truth);
    });

    it('gives an auction package on a placement without a landscape no auction_days, beside one that has them', async () => {
      const token = freshToken();
      await provision(token);
      await book(token, [
        { product_id: 'banner_auction', pricing_option_id: 'banner_auction_cpm', budget: 30_000, bid_price: 3 },
        { product_id: 'sidebar_auction', pricing_option_id: 'sidebar_auction_cpm', budget: 30_000, bid_price: 3 },
      ]);
      expect((await advanceTo(token, afterFirstDay)).success).toBe(true);
      const truth = await truthOf(token, { include: ['auction_days'] });
      expect(truth.success, JSON.stringify(truth).slice(0, 400)).toBe(true);
      const banner = truth.packages.find((pkg: Structured) => pkg.product_id === 'banner_auction');
      const sidebar = truth.packages.find((pkg: Structured) => pkg.product_id === 'sidebar_auction');
      expect(banner.auction_days).toHaveLength(1);
      expect(sidebar).not.toHaveProperty('auction_days');
    });

    it('carries the landscape without per-day detail unless auction_days is asked for', async () => {
      const { token } = await shiftedFirstDay();
      const truth = await truthOf(token);
      expect(truth.bid_landscape).toHaveLength(1);
      expect(truth.clearing_price_shifts).toHaveLength(1);
      for (const pkg of truth.packages) expect(pkg).not.toHaveProperty('auction_days');
      expect(truth).not.toHaveProperty('cell_daily_actuals');
    });

    it('accepts auction_days with cell_daily_actuals, and refuses any other include', async () => {
      const { token } = await shiftedFirstDay();
      const both = await truthOf(token, { include: ['cell_daily_actuals', 'auction_days'] });
      expect(both.success, JSON.stringify(both).slice(0, 400)).toBe(true);
      expect(both.cell_daily_actuals.length).toBeGreaterThan(0);
      expect(both.packages.find((pkg: Structured) => pkg.product_id === 'banner_auction').auction_days).toHaveLength(1);
      const refused = await truthOf(token, { include: ['foo'] });
      expect(refused).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect(refused.error_detail).toBe('params.include may only list cell_daily_actuals and auction_days');
    });

    it('limits auction_days to 92 days, and cell_daily_actuals keeps its own message', async () => {
      const token = freshToken();
      await provision(token);
      expect((await advanceTo(token, '2027-03-15T00:00:00Z')).success).toBe(true);
      const wide = await truthOf(token, { include: ['auction_days'], start_date: '2026-11-25', end_date: '2027-03-01' });
      expect(wide).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
      expect(wide.error_detail).toContain('auction_days covers at most 92 days');
      const wideBoth = await truthOf(token, { include: ['cell_daily_actuals', 'auction_days'], start_date: '2026-11-25', end_date: '2027-03-01' });
      expect(wideBoth.error_detail).toContain('cell_daily_actuals covers at most 92 days');
      const exact = await truthOf(token, { include: ['auction_days'], start_date: '2026-12-01', end_date: '2027-03-02' });
      expect(exact.success, JSON.stringify(exact).slice(0, 300)).toBe(true);
    });

    it('accepts auction_days on a season with no landscape, with no package carrying it', async () => {
      const token = freshToken();
      await provision(token);
      const booked = await call('adserver-us', 'create_media_buy', {
        idempotency_key: `bid-landscape-us-${token}`, account: ACCOUNT, brand: BRAND,
        start_time: flightStart.toISOString(), end_time: flightEnd.toISOString(),
        packages: [{ product_id: 'northstar_auction', pricing_option_id: 'northstar_auction_cpm', budget: 6000, bid_price: 3 }],
      }, token);
      expect(booked.adcp_error, JSON.stringify(booked).slice(0, 400)).toBeUndefined();
      expect((await advanceTo(token, afterFirstDay, 'adserver-us')).success).toBe(true);
      const truth = await truthOf(token, { include: ['auction_days'] }, 'adserver-us');
      expect(truth.success, JSON.stringify(truth).slice(0, 400)).toBe(true);
      expect(truth.packages).toHaveLength(1);
      expect(truth.packages[0]).not.toHaveProperty('auction_days');
      expect(truth).not.toHaveProperty('bid_landscape');
      expect(truth).not.toHaveProperty('clearing_price_shifts');
    });
  });

  describe('price guidance on the products', () => {
    const productsOf = async (token: string, on = LANDSCAPE_TENANT) => {
      const read = await call(on, 'get_products', { buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters: { start_date: flightStartDate, end_date: flightEndDate } }, token);
      expectCanonical('get_products', read);
      return read.products as Structured[];
    };
    const optionOf = (products: Structured[], id: string) => products.find(product => product.product_id === id)!.pricing_options[0];

    it('publishes the landscape percentiles on a landscape auction product only', async () => {
      const token = freshToken();
      await provision(token);
      const products = await productsOf(token);
      expect(optionOf(products, 'banner_auction')).toMatchObject({
        floor_price: 2,
        price_guidance: { floor: 2, p25: 2.07, p50: 2.62, p75: 3.32, p90: 4.1 },
      });
      for (const id of ['site_auction', 'sidebar_auction', 'banner_guaranteed']) {
        expect(optionOf(products, id), id).not.toHaveProperty('price_guidance');
      }
    });

    it('does not move with a shift or a day of auctions', async () => {
      const token = freshToken();
      await provision(token);
      const before = optionOf(await productsOf(token), 'banner_auction').price_guidance;
      expect(before).toBeDefined();
      await bookBannerAuction(token);
      expect((await shift(token, { shift: 0.5 })).success).toBe(true);
      expect((await advanceTo(token, afterFirstDay)).success).toBe(true);
      const after = optionOf(await productsOf(token), 'banner_auction').price_guidance;
      expect(after).toEqual(before);
    });

    it('is absent on the shipped seasons, which have no landscape', async () => {
      const token = freshToken();
      for (const on of SHIPPED_TENANTS) {
        await provision(token, on);
        const products = await productsOf(token, on);
        expect(products.length, on).toBeGreaterThan(0);
        for (const product of products) {
          for (const option of product.pricing_options) expect(option, `${on} ${product.product_id}`).not.toHaveProperty('price_guidance');
        }
      }
    });

    it('forecasts the default auction bid at the floor, where only part of the landscape clears', async () => {
      const token = freshToken();
      await provision(token);
      const products = await productsOf(token);
      const mid = (id: string) => products.find(product => product.product_id === id)!.forecast.points[0].metrics.impressions.mid as number;
      // The sidebar has no landscape, so its forecast is all of its traffic. Scaled to the banner's
      // daily traffic (100000 against 60000) it is what the banner would get with no landscape;
      // a bid at the 2.00 floor against a median of 2.62 and a sigma of 0.35 wins about 22% of it.
      const unconstrained = mid('sidebar_auction') * (100_000 / 60_000);
      expect(mid('banner_auction') / unconstrained).toBeGreaterThan(0.15);
      expect(mid('banner_auction') / unconstrained).toBeLessThan(0.3);
    });
  });

  describe('the AdCP reads', () => {
    const WORDS = ['clearing_price', 'shift', 'bid_landscape', 'median_cpm', 'win_rate', 'auction_days'];

    it('never show the shift, the landscape or an auction day, and still validate', async () => {
      const token = freshToken();
      await provision(token);
      const booked = await bookBannerAuction(token);
      expect((await shift(token, { shift: 0.123456, shift_id: 'squeeze-sealed' })).success).toBe(true);
      expect((await advanceTo(token, afterFirstDay)).success).toBe(true);
      const truth = await truthOf(token, { include: ['auction_days'] });
      expect(truth.clearing_price_shifts[0].lost_impressions).toBeGreaterThan(0);

      const reads: Array<[string, Structured]> = [
        ['get_products', await call(LANDSCAPE_TENANT, 'get_products', { buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters: { start_date: flightStartDate, end_date: flightEndDate } }, token)],
        ['get_media_buys', await call(LANDSCAPE_TENANT, 'get_media_buys', { account: ACCOUNT }, token)],
        ['get_media_buy_delivery', await call(LANDSCAPE_TENANT, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [booked.media_buy_id] }, token)],
        ['get_adcp_capabilities', await call(LANDSCAPE_TENANT, 'get_adcp_capabilities', {}, token)],
      ];
      for (const [tool, read] of reads) {
        expectCanonical(tool, read);
        // The scenario's own name is listed in the capabilities; nothing else of it may appear.
        const text = JSON.stringify(read).replace('"clearing_price_shift"', '');
        for (const word of WORDS) expect(text, `${tool} contains ${word}`).not.toContain(word);
        expect(text, tool).not.toContain('squeeze-sealed');
        expect(text, tool).not.toContain('0.123456');
      }
      const delivery = reads[2][1];
      expect(delivery.media_buy_deliveries[0].totals.impressions).toBeGreaterThan(0);
      for (const day of delivery.media_buy_deliveries[0].by_package.flatMap((pkg: Structured) => pkg.by_day ?? [])) {
        expect(day).not.toHaveProperty('auction');
      }
      expect(JSON.stringify(delivery)).not.toMatch(/"auction"\s*:/);
    });
  });
});
