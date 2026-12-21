/**
 * `sandbox_world` over HTTP on the inventory tenants: a caller uploads a world,
 * and the tenant runs that caller's market on it, and no one else's, until
 * `reset_state`. Every refusal is checked as the caller reads it.
 */
import fs from 'node:fs';
import http from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { AdcpError } from '@adcp/sdk/server';

process.env.PUBLIC_TEST_AGENT_TOKEN = 'inventory-world-test-public-token';
const PUBLIC_TOKEN = 'inventory-world-test-public-token';

vi.mock('../../src/training-agent/inventory-sim/sandbox-world.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/training-agent/inventory-sim/sandbox-world.js')>();
  return { ...actual, handleSandboxWorld: vi.fn(actual.handleSandboxWorld) };
});

const routerWarn = vi.hoisted(() => vi.fn());
vi.mock('../../src/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/logger.js')>();
  return {
    ...actual,
    createLogger: (context: string | Record<string, unknown>) => {
      const real = actual.createLogger(context);
      return context === 'training-agent-tenant-router'
        ? new Proxy(real, { get: (target, key, receiver) => (key === 'warn' ? routerWarn : Reflect.get(target, key, receiver)) })
        : real;
    },
  };
});

import { flushDirtySessions, runWithSessionContext, stopSessionCleanup } from '../../src/training-agent/state.js';
import { loadSandbox, setSandboxWallClockForTesting } from '../../src/training-agent/account-sandbox.js';
import {
  ADSERVER_SEASON,
  ADSERVER_US_SEASON,
  CONTENT_SEASON,
  ENGINE_VERSION,
  InventorySimulation,
  simulationTruth,
  toAdcpForecast,
  type SeasonSeed,
} from '../../src/training-agent/inventory-sim/engine/index.js';
import { parseSeasonSeed, seasonFingerprint } from '../../src/training-agent/inventory-sim/season-file.js';
import {
  MAX_SANDBOX_WORLD_BYTES,
  clearWorldCacheForTesting,
  handleSandboxWorld,
  setWorldBuildClockForTesting,
  readWorld,
  type WorldDocument,
} from '../../src/training-agent/inventory-sim/sandbox-world.js';
import { INVENTORY_COMPLY_SCENARIOS, INVENTORY_TENANT_PROFILES, handleInventorySandboxWorld } from '../../src/training-agent/tenants/inventory.js';
import { TRAINING_FORMAT_LABELS } from '../../src/training-agent/product-factory.js';

type Json = Record<string, any>;

const ADSERVER = 'inventory-adserver';
const CONTENT = 'inventory-content';
const ADSERVER_US = 'adserver-us';
const ALL_TENANTS = [ADSERVER, CONTENT, ADSERVER_US] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const WALL_CLOCK = '2026-11-20T09:00:00Z';
const START = '2026-11-20T00:00:00Z';
const ACCOUNT = { brand: { domain: 'inventory-buyer.example' }, operator: 'inventory-buyer.example', sandbox: true };
const BRAND = { domain: 'inventory-buyer.example' };
const NEUTRAL_CORRUPT = 'This sandbox market cannot be loaded. Start again from a new sandbox.';

const small = (): Json => parseYaml(fs.readFileSync(new URL('../fixtures/inventory-sim/small-season.yaml', import.meta.url), 'utf8'), { schema: 'core' }) as Json;
/** The small ad server season in a currency the tenants' own seasons do not use, named so a read that leaks it is found. */
const eurWorld = (seedId = 'lantern-quay-2027'): Json => ({ ...small(), seed_id: seedId, currency: 'EUR' });
const plain = (seed: SeasonSeed): Json => JSON.parse(JSON.stringify(seed)) as Json;
const seedOf = (season: Json): SeasonSeed => parseSeasonSeed(season, 'world', { formats: TRAINING_FORMAT_LABELS });
const tenantSeed = (tenant: string): SeasonSeed => INVENTORY_TENANT_PROFILES[tenant].seed;

let tokenCounter = 0;
/** A per-run credential, as a run of the market simulator holds: its principal is its own. */
const runToken = (): string => `demo-apostra-sim-wld${++tokenCounter}-${(tokenCounter * 7919 + 0xabc).toString(16).padStart(8, '0')}-v1`;
const principalOf = (token: string): string => `static:demo:${token}`;
const mask = <T>(value: T): T => JSON.parse(JSON.stringify(value).replace(/acc_inventory-buyer_example_[0-9a-f]{8}/g, 'acc_XXXXXXXX')) as T;

describe('sandbox_world on the inventory tenants', () => {
  let server: http.Server;
  let baseUrl: string;
  let rpcId = 0;

  const raw = async (tenant: string, name: string, args: Json, token: string | undefined): Promise<{ status: number; envelope: Json }> => {
    rpcId += 1;
    const response = await fetch(`${baseUrl}/${tenant}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(token !== undefined && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name, arguments: args } }),
    });
    return { status: response.status, envelope: await response.json() as Json };
  };
  const call = async (tenant: string, name: string, args: Json, token: string): Promise<Json> => {
    const { envelope } = await raw(tenant, name, args, token);
    return (envelope.result?.structuredContent ?? { __envelope: envelope }) as Json;
  };
  const control = (token: string, scenario: string, params: Json | undefined, tenant = ADSERVER, account: Json = ACCOUNT): Promise<Json> =>
    call(tenant, 'comply_test_controller', { scenario, account, ...(params && { params }) }, token);
  const put = (token: string, season: unknown, tenant = ADSERVER): Promise<Json> => control(token, 'sandbox_world', { operation: 'put', season }, tenant);
  const getWorld = (token: string, tenant = ADSERVER): Promise<Json> => control(token, 'sandbox_world', { operation: 'get' }, tenant);
  const startClock = (token: string, to = START, tenant = ADSERVER): Promise<Json> => control(token, 'sandbox_clock', { operation: 'start', to }, tenant);
  const advance = (token: string, by: string, tenant = ADSERVER): Promise<Json> => control(token, 'sandbox_clock', { operation: 'advance_time', by }, tenant);
  const clockGet = (token: string, tenant = ADSERVER): Promise<Json> => control(token, 'sandbox_clock', { operation: 'get' }, tenant);
  const truth = (token: string, tenant = ADSERVER, params: Json = {}): Promise<Json> => control(token, 'simulation_truth', params, tenant);
  const resetState = (token: string, tenant = ADSERVER): Promise<Json> => control(token, 'reset_state', undefined, tenant);

  const provision = async (token: string, tenant = ADSERVER): Promise<void> => {
    const synced = await call(tenant, 'sync_accounts', {
      idempotency_key: `world-provision-${token}-${tenant}`,
      accounts: [{ ...ACCOUNT, billing: 'operator' }],
    }, token);
    if (synced.adcp_error || synced.__envelope) throw new Error(`sync_accounts failed: ${JSON.stringify(synced).slice(0, 500)}`);
  };

  const flight = { start_time: '2026-11-21T00:00:00Z', end_time: '2026-12-21T00:00:00Z' };
  const filters = { start_date: '2026-11-21', end_date: '2026-12-20' };
  const products = (token: string, tenant = ADSERVER, scoped = true): Promise<Json> =>
    call(tenant, 'get_products', scoped
      ? { buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters }
      : { buying_mode: 'wholesale', brand: BRAND }, token);
  const book = (token: string, key: string, packages: Json[], tenant = ADSERVER): Promise<Json> =>
    call(tenant, 'create_media_buy', { idempotency_key: `world-${token}-${key}`.slice(0, 60), account: ACCOUNT, brand: BRAND, ...flight, packages }, token);

  /** Edit the caller's stored world document, as a corrupted store would. */
  const tamper = async (token: string, tenant: string, edit: (doc: WorldDocument) => void): Promise<void> => {
    await runWithSessionContext(async () => {
      const principal = principalOf(token);
      const { session } = await loadSandbox(principal);
      const doc = readWorld(session, tenant, principal);
      expect(doc).toBeDefined();
      edit(doc!);
      await flushDirtySessions();
    });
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
    // A clock that moves a second a reading keeps the world build limiter from throttling the many builds the tests make.
    let limiterNow = Date.UTC(2027, 0, 1);
    setWorldBuildClockForTesting(() => (limiterNow += 1000));
  }, 90_000);

  afterAll(async () => {
    setSandboxWallClockForTesting();
    setWorldBuildClockForTesting();
    stopSessionCleanup();
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  describe('listing and sandbox only', () => {
    it('is one of the scenarios every inventory tenant lists and declares', async () => {
      const token = runToken();
      expect(INVENTORY_COMPLY_SCENARIOS).toContain('sandbox_world');
      for (const tenant of ALL_TENANTS) {
        const listed = await control(token, 'list_scenarios', undefined, tenant);
        expect([...listed.scenarios].sort(), tenant).toEqual([...INVENTORY_COMPLY_SCENARIOS].sort());
        expect(listed.scenarios, tenant).toContain('sandbox_world');
        const capabilities = await call(tenant, 'get_adcp_capabilities', {}, token);
        expect(capabilities.compliance_testing.scenarios, tenant).toContain('sandbox_world');
      }
    });

    it('refuses an account that is not a sandbox', async () => {
      const token = runToken();
      for (const operation of [{ operation: 'get' }, { operation: 'put', season: eurWorld() }]) {
        const refused = await control(token, 'sandbox_world', operation, ADSERVER, { ...ACCOUNT, sandbox: false });
        expect(refused).toMatchObject({ success: false, error: 'FORBIDDEN', error_detail: 'sandbox_world is sandbox only' });
      }
      expect((await getWorld(token)).sandbox_world.uploaded).toBe(false);
    });
  });

  describe('get', () => {
    it('reports the tenant season when nothing is uploaded, on each tenant', async () => {
      const token = runToken();
      for (const tenant of ALL_TENANTS) {
        const reply = await getWorld(token, tenant);
        expect(reply.success, tenant).toBe(true);
        expect(reply.sandbox_world, tenant).toEqual({
          seed_id: tenantSeed(tenant).seed_id,
          season_fingerprint: seasonFingerprint(tenantSeed(tenant)),
          engine_version: ENGINE_VERSION,
          uploaded: false,
        });
        expect(reply.message, tenant).toBe(`${tenant} runs its own season ${tenantSeed(tenant).seed_id}; no world is uploaded`);
      }
    });
  });

  describe('refusals', () => {
    const detail = async (token: string, params: Json, tenant = ADSERVER) => {
      const reply = await control(token, 'sandbox_world', params, tenant);
      expect(reply.success).toBe(false);
      return reply;
    };

    it('names the operations when none is given or it is unknown', async () => {
      const token = runToken();
      for (const params of [{}, { season: eurWorld() }, { operation: 'delete' }, { operation: 7 }]) {
        expect(await detail(token, params)).toMatchObject({
          error: 'INVALID_PARAMS',
          error_detail: 'sandbox_world requires params.operation: put or get',
        });
      }
    });

    it('names the params an operation takes when a stray one is given', async () => {
      const token = runToken();
      expect(await detail(token, { operation: 'put', season: eurWorld(), flavour: 'x' })).toMatchObject({
        error: 'INVALID_PARAMS',
        error_detail: 'params.flavour is not a param of the put operation; it takes operation, season',
      });
      expect(await detail(token, { operation: 'get', season: eurWorld() })).toMatchObject({
        error: 'INVALID_PARAMS',
        error_detail: 'params.season is not a param of the get operation; it takes operation',
      });
    });

    it('asks for a season object when it is missing, a string or an array', async () => {
      const token = runToken();
      for (const params of [{ operation: 'put' }, { operation: 'put', season: 'x' }, { operation: 'put', season: [] }, { operation: 'put', season: null }]) {
        expect(await detail(token, params)).toMatchObject({
          error: 'INVALID_PARAMS',
          error_detail: 'put requires params.season, a season (SeasonSeed) as a JSON object',
        });
      }
    });

    it('refuses a season over the size cap, counting bytes', async () => {
      const token = runToken();
      const season = eurWorld();
      season.products[0].description = '';
      const base = Buffer.byteLength(JSON.stringify(season), 'utf8');
      season.products[0].description = 'a'.repeat(MAX_SANDBOX_WORLD_BYTES + 1 - base);
      expect(Buffer.byteLength(JSON.stringify(season), 'utf8')).toBe(MAX_SANDBOX_WORLD_BYTES + 1);
      expect(await detail(token, { operation: 'put', season })).toMatchObject({
        error: 'INVALID_PARAMS',
        error_detail: 'params.season is 262145 bytes; a world is limited to 262144 bytes',
      });
      expect((await getWorld(token)).sandbox_world.uploaded).toBe(false);
    });

    it('lists what is wrong with a season', async () => {
      const token = runToken();
      const season = eurWorld();
      season.currency = 'eur';
      expect(await detail(token, { operation: 'put', season })).toMatchObject({
        error: 'INVALID_PARAMS',
        error_detail: 'Season params.season is invalid:\n  currency: must be a three-letter upper-case currency code such as USD',
      });
    });

    it('refuses what the tenant does not carry', async () => {
      const token = runToken();
      const channel = eurWorld();
      channel.placements[0].channel = 'podcast';
      expect(await detail(token, { operation: 'put', season: channel })).toMatchObject({
        error: 'INVALID_PARAMS',
        error_detail: 'Season params.season is invalid:\n  placements[0].channel: podcast is not a channel this tenant serves; it serves display, olv',
      });

      const format = eurWorld();
      format.placements[0].formats = ['audio_spot'];
      const refused = await detail(token, { operation: 'put', season: format });
      expect(refused.error).toBe('INVALID_PARAMS');
      expect(refused.error_detail).toContain('placements[0].formats[0]: unsupported format audio_spot');

      const delivery = await detail(token, { operation: 'put', season: eurWorld() }, CONTENT);
      expect(delivery.error).toBe('INVALID_PARAMS');
      expect(delivery.error_detail).toMatch(/^Season params\.season is invalid:\n {2}placements\[0\]\.channel: display is not a channel this tenant serves; it serves /);
    });

    it('refuses a world past the build budget', async () => {
      const token = runToken();
      const season = eurWorld();
      season.days = 1100;
      season.regions = Array.from({ length: 40 }, (_, i) => ({ region_id: `r${i}`, country: 'US', name: `Region ${i}`, share: 1 }));
      season.properties = Array.from({ length: 12 }, (_, i) => ({ property_id: `site_${i}`, name: `Site ${i}`, domain: `site-${i}.example` }));
      season.placements[0].property_ids = season.properties.map((property: Json) => property.property_id);
      const refused = await detail(token, { operation: 'put', season });
      expect(refused.error).toBe('INVALID_PARAMS');
      expect(refused.error_detail).toMatch(/^Season params\.season is invalid:\n {2}the world builds \d+ cell-days/);
    });

    it('leaves nothing stored by a refused put', async () => {
      const token = runToken();
      const season = eurWorld();
      season.currency = 'eur';
      await put(token, season);
      expect((await getWorld(token)).sandbox_world.uploaded).toBe(false);
      expect((await clockGet(token)).simulated.seed_id).toBe(ADSERVER_SEASON.seed_id);
    });

    it('refuses the shared credential on put and serves it on get', async () => {
      const refused = await put(PUBLIC_TOKEN, eurWorld());
      expect(refused).toMatchObject({
        success: false,
        error: 'INVALID_PARAMS',
        error_detail: 'sandbox_world put needs a credential of your own; this credential is shared',
      });
      const read = await getWorld(PUBLIC_TOKEN);
      expect(read.success).toBe(true);
      expect(read.sandbox_world.uploaded).toBe(false);
    });

    it('refuses an anonymous caller on put and serves it on get', async () => {
      clearWorldCacheForTesting();
      const refused = await handleInventorySandboxWorld(ADSERVER, { operation: 'put', season: eurWorld() }, undefined);
      expect(refused).toMatchObject({
        success: false,
        error: 'INVALID_PARAMS',
        error_detail: 'sandbox_world put needs a credential of your own; this credential is shared',
      });
      const read = await handleInventorySandboxWorld(ADSERVER, { operation: 'get' }, undefined);
      expect(read).toMatchObject({ success: true, sandbox_world: { uploaded: false } });
    });
  });

  describe('a world in force', () => {
    it('is stored, reported, and returned by get with its season', async () => {
      const token = runToken();
      const season = eurWorld();
      const seed = seedOf(season);
      const stored = await put(token, season);
      expect(stored).toEqual({
        success: true,
        sandbox_world: { seed_id: 'lantern-quay-2027', season_fingerprint: seasonFingerprint(seed), engine_version: ENGINE_VERSION, uploaded: true },
        message: `World lantern-quay-2027 is in force on ${ADSERVER} until reset_state`,
        status: 'completed',
        adcp_version: expect.any(String),
      });
      const read = await getWorld(token);
      expect(read.sandbox_world).toEqual({
        seed_id: 'lantern-quay-2027',
        season_fingerprint: seasonFingerprint(seed),
        engine_version: ENGINE_VERSION,
        uploaded: true,
        season,
      });
      expect(read.message).toBe(`World lantern-quay-2027 is in force on ${ADSERVER}`);
    });

    it('answers an identical put again without change, whatever the key order', async () => {
      const token = runToken();
      const season = eurWorld();
      await put(token, season);
      const reordered = Object.fromEntries(Object.entries(season).reverse());
      for (const again of [season, reordered]) {
        const reply = await put(token, again);
        expect(reply.success).toBe(true);
        expect(reply.message).toBe(`World lantern-quay-2027 is already in force on ${ADSERVER}`);
        expect(reply.sandbox_world.uploaded).toBe(true);
      }
    });

    it('replaces the world on a sandbox that is still unused', async () => {
      const token = runToken();
      await put(token, eurWorld('lantern-quay-2027'));
      const second = await put(token, eurWorld('harbour-fields-2027'));
      expect(second.sandbox_world.seed_id).toBe('harbour-fields-2027');
      expect((await getWorld(token)).sandbox_world.seed_id).toBe('harbour-fields-2027');
    });

    it('is kept by a clock start, and the start, get, advance and truth replies all say so', async () => {
      const token = runToken();
      const season = eurWorld();
      const fingerprint = seasonFingerprint(seedOf(season));
      await put(token, season);
      const started = await startClock(token);
      expect(started.success, JSON.stringify(started)).toBe(true);
      const provenance = { seed_id: 'lantern-quay-2027', season_fingerprint: fingerprint, engine_version: ENGINE_VERSION };
      expect(started.simulated).toMatchObject(provenance);
      expect((await clockGet(token)).simulated).toMatchObject(provenance);
      const moved = await advance(token, 'P1D');
      expect(moved.success).toBe(true);
      expect(moved.simulated).toMatchObject(provenance);
      expect(await truth(token)).toMatchObject({ success: true, ...provenance });
      expect((await getWorld(token)).sandbox_world).toMatchObject({ ...provenance, uploaded: true });
    });

    it('is refused once the clock has started, except as an identical retry', async () => {
      const token = runToken();
      const season = eurWorld();
      await put(token, season);
      await startClock(token);
      const refused = await put(token, eurWorld('harbour-fields-2027'));
      expect(refused).toMatchObject({ success: false, error: 'INVALID_TRANSITION' });
      expect(refused.error_detail).toBe(
        'put sets the world of an unused sandbox only: the clock is already pinned at 2026-11-20T00:00:00.000Z. Call reset_state on an inventory tenant, then put.',
      );
      expect((await getWorld(token)).sandbox_world.seed_id).toBe('lantern-quay-2027');
      const retry = await put(token, season);
      expect(retry.success).toBe(true);
      expect(retry.message).toBe(`World lantern-quay-2027 is already in force on ${ADSERVER}`);
    });

    it('is refused when a buy is held on another inventory tenant', async () => {
      const token = runToken();
      await provision(token);
      const catalogue = await products(token);
      const product = catalogue.products.find((candidate: Json) => candidate.product_id === 'ros_display_guaranteed');
      const booked = await book(token, 'held-0000001', [{
        product_id: product.product_id, pricing_option_id: product.pricing_options[0].pricing_option_id, budget: 1000, impressions: 50_000,
      }]);
      expect(booked.media_buy_id, JSON.stringify(booked).slice(0, 300)).toBeTruthy();
      const refused = await put(token, eurWorld(), ADSERVER_US);
      expect(refused).toMatchObject({ success: false, error: 'INVALID_TRANSITION' });
      expect(refused.error_detail).toBe(
        'put sets the world of an unused sandbox only: inventory-adserver holds your media buys, creatives or seeded products, or a win share cut, a conversion cut or a reporting gap. Call reset_state on an inventory tenant, then put.',
      );
      expect((await getWorld(token, ADSERVER_US)).sandbox_world.uploaded).toBe(false);
    });

    it('is removed by reset_state, with the market, and the tenant runs its own season again', async () => {
      const token = runToken();
      await put(token, eurWorld());
      await put(token, eurWorld(), ADSERVER_US);
      await startClock(token);
      const reset = await resetState(token);
      expect(reset.success, JSON.stringify(reset).slice(0, 400)).toBe(true);
      for (const tenant of [ADSERVER, ADSERVER_US]) {
        expect((await getWorld(token, tenant)).sandbox_world, tenant).toEqual({
          seed_id: tenantSeed(tenant).seed_id,
          season_fingerprint: seasonFingerprint(tenantSeed(tenant)),
          engine_version: ENGINE_VERSION,
          uploaded: false,
        });
      }
      expect((await clockGet(token)).simulated).toMatchObject({ pinned: false, seed_id: ADSERVER_SEASON.seed_id });
      const second = await put(token, eurWorld('harbour-fields-2027'));
      expect(second.success).toBe(true);
    });
  });

  describe('a market on a world', () => {
    it('sells the world products, prices and forecasts them from the world, and books and delivers on it', async () => {
      const token = runToken();
      const season = eurWorld();
      const seed = seedOf(season);
      await provision(token);
      await put(token, season);
      await startClock(token);
      const now = Date.parse(START);

      const sim = InventorySimulation.create(seed, now);
      const scoped = await products(token);
      const unscoped = await products(token, ADSERVER, false);
      for (const catalogue of [scoped, unscoped]) {
        expect(catalogue.products.map((product: Json) => product.product_id)).toEqual(seed.products.map(product => product.product_id));
      }
      const guaranteed = scoped.products.find((product: Json) => product.product_id === 'banner_guaranteed');
      const auction = scoped.products.find((product: Json) => product.product_id === 'banner_auction');
      expect(guaranteed.pricing_options[0]).toMatchObject({ fixed_price: 8, currency: 'EUR' });
      expect(auction.pricing_options[0]).toMatchObject({ floor_price: 2, currency: 'EUR' });
      const flightMs = { flight_start_ms: Date.parse(flight.start_time), flight_end_ms: Date.parse(filters.end_date) + DAY_MS };
      for (const [product, isGuaranteed] of [[guaranteed, true], [auction, false]] as const) {
        const priced = isGuaranteed ? { rate_cpm: 8 } : { bid_cpm: 2 };
        const expected = toAdcpForecast(sim.forecast({ product_id: product.product_id, ...flightMs, ...priced }, now), {
          guaranteed: isGuaranteed, generatedAt: product.forecast.generated_at ?? '2026-11-20T00:00:00Z', validUntil: product.forecast.valid_until ?? '2026-11-21T00:00:00Z',
        });
        expect(product.forecast.points, product.product_id).toEqual(expected.points);
      }

      const guaranteedBuy = await book(token, 'world-guar-0001', [{
        product_id: 'banner_guaranteed', pricing_option_id: guaranteed.pricing_options[0].pricing_option_id, budget: 2000, impressions: 150_000,
      }]);
      expect(guaranteedBuy.media_buy_id, JSON.stringify(guaranteedBuy).slice(0, 300)).toBeTruthy();
      const auctionBuy = await book(token, 'world-auct-0001', [{
        product_id: 'banner_auction', pricing_option_id: auction.pricing_options[0].pricing_option_id, budget: 600, bid_price: 3,
      }]);
      expect(auctionBuy.media_buy_id, JSON.stringify(auctionBuy).slice(0, 300)).toBeTruthy();
      const [guaranteedPkg, auctionPkg] = [guaranteedBuy.packages[0].package_id, auctionBuy.packages[0].package_id];
      sim.book({ booking_id: guaranteedPkg, product_id: 'banner_guaranteed', ...flightMs, flight_end_ms: Date.parse(flight.end_time), budget: 2000, impression_goal: 150_000, rate_cpm: 8 }, now);
      sim.book({ booking_id: auctionPkg, product_id: 'banner_auction', ...flightMs, flight_end_ms: Date.parse(flight.end_time), budget: 600, bid_cpm: 3 }, now);

      expect((await advance(token, 'P3D')).success).toBe(true);
      const later = now + 3 * DAY_MS;
      const delivery = await call(ADSERVER, 'get_media_buy_delivery', {
        account: ACCOUNT, media_buy_ids: [guaranteedBuy.media_buy_id, auctionBuy.media_buy_id],
      }, token);
      const byPackage = new Map<string, Json>(delivery.media_buy_deliveries.flatMap((buy: Json) => buy.by_package.map((row: Json) => [row.package_id, row])));
      expect(delivery.media_buy_deliveries.every((buy: Json) => buy.currency === 'EUR')).toBe(true);
      for (const id of [guaranteedPkg, auctionPkg]) {
        const expected = sim.delivery(id, later).totals;
        expect(expected.impressions, id).toBeGreaterThan(0);
        expect(byPackage.get(id)!.impressions, id).toBe(expected.impressions);
        expect(byPackage.get(id)!.clicks, id).toBe(expected.clicks);
        expect(byPackage.get(id)!.spend, id).toBe(Math.round(expected.spend * 100) / 100);
      }

      const readout = await truth(token);
      expect(readout.success).toBe(true);
      expect(readout.seed_id).toBe('lantern-quay-2027');
      const expectedTruth = simulationTruth(sim, { bookingIds: [guaranteedPkg, auctionPkg] });
      expect(readout.world).toEqual(JSON.parse(JSON.stringify(expectedTruth.world)));
      expect(readout.packages.map(({ package_id, media_buy_id: _buy, account_id: _account, ...rest }: Json) => ({ booking_id: package_id, ...rest })))
        .toEqual(JSON.parse(JSON.stringify(expectedTruth.bookings)));
    });

    it('refuses a product only the tenant sells, and lists creative formats for the world only', async () => {
      const token = runToken();
      await provision(token);
      await put(token, eurWorld());
      const catalogue = await products(token);
      const own = ADSERVER_SEASON.products[0].product_id;
      expect(catalogue.products.map((product: Json) => product.product_id)).not.toContain(own);
      const refused = await book(token, 'tenant-only-001', [{ product_id: own, pricing_option_id: `${own}_cpm`, budget: 1000, impressions: 1000 }]);
      expect(refused.adcp_error?.code, JSON.stringify(refused).slice(0, 300)).toBe('PRODUCT_NOT_FOUND');

      const formats = await call(ADSERVER, 'list_creative_formats', {}, token);
      const worldFormats = new Set(seedOf(eurWorld()).placements.flatMap(placement => placement.formats));
      const listed = JSON.stringify(formats.formats ?? formats.format_options ?? formats);
      for (const label of worldFormats) expect(listed).toContain(label);
      expect(listed).not.toContain('video_preroll');
      const other = await call(ADSERVER, 'list_creative_formats', {}, runToken());
      expect(JSON.stringify(other.formats ?? other.format_options ?? other)).toContain('video_preroll');
    });

    it('is kept to the caller and the tenant it was put on', async () => {
      const owner = runToken();
      const other = runToken();
      await provision(owner);
      await provision(other);
      await put(owner, eurWorld());
      expect((await getWorld(other)).sandbox_world.uploaded).toBe(false);
      expect((await getWorld(owner, ADSERVER_US)).sandbox_world.uploaded).toBe(false);
      expect((await getWorld(owner, CONTENT)).sandbox_world.uploaded).toBe(false);
      const mine = await products(owner);
      const theirs = await products(other);
      expect(mine.products.map((product: Json) => product.product_id)).toEqual(['banner_guaranteed', 'banner_auction']);
      expect(theirs.products.map((product: Json) => product.product_id)).toEqual(ADSERVER_SEASON.products.map(product => product.product_id));
      const usProducts = await products(owner, ADSERVER_US);
      expect(usProducts.products.map((product: Json) => product.product_id)).toEqual(ADSERVER_US_SEASON.products.map(product => product.product_id));
      expect((await clockGet(other)).simulated.seed_id).toBe(ADSERVER_SEASON.seed_id);
      expect((await clockGet(owner, ADSERVER_US)).simulated.seed_id).toBe(ADSERVER_US_SEASON.seed_id);
    });

    it('lets two per-run credentials each put a world of their own', async () => {
      const first = runToken();
      const second = runToken();
      expect((await put(first, eurWorld('lantern-quay-2027'))).success).toBe(true);
      expect((await put(second, eurWorld('harbour-fields-2027'))).success).toBe(true);
      expect((await getWorld(first)).sandbox_world.seed_id).toBe('lantern-quay-2027');
      expect((await getWorld(second)).sandbox_world.seed_id).toBe('harbour-fields-2027');
      await resetState(first);
      expect((await getWorld(first)).sandbox_world.uploaded).toBe(false);
      expect((await getWorld(second)).sandbox_world.seed_id).toBe('harbour-fields-2027');
    });

    it('takes a world on each ad server tenant and the content tenant takes its own shipped season', async () => {
      const token = runToken();
      expect((await put(token, eurWorld(), ADSERVER_US)).success).toBe(true);
      expect((await getWorld(token, ADSERVER_US)).sandbox_world.seed_id).toBe('lantern-quay-2027');
      const content = await put(token, plain(CONTENT_SEASON), CONTENT);
      expect(content.success, JSON.stringify(content).slice(0, 400)).toBe(true);
      expect(content.sandbox_world.season_fingerprint).toBe(seasonFingerprint(CONTENT_SEASON));
    });
  });

  describe('the shipped season put as a world', () => {
    for (const tenant of [ADSERVER, ADSERVER_US]) {
      it(`gives ${tenant} the products, delivery and truth it gives without an upload`, async () => {
        const uploaded = runToken();
        const bare = runToken();
        const shipped = tenantSeed(tenant);
        const put1 = await put(uploaded, plain(shipped), tenant);
        expect(put1.success, JSON.stringify(put1).slice(0, 400)).toBe(true);
        expect(put1.sandbox_world.season_fingerprint).toBe(seasonFingerprint(shipped));

        const run = async (token: string) => {
          await provision(token, tenant);
          expect((await startClock(token, START, tenant)).success).toBe(true);
          const catalogue = await products(token, tenant);
          const scoped = catalogue.products as Json[];
          const unscoped = (await products(token, tenant, false)).products as Json[];
          const lines = [scoped.find(product => product.delivery_type === 'guaranteed')!, scoped.find(product => product.delivery_type === 'non_guaranteed')!];
          const buys: Json[] = [];
          for (const [index, product] of lines.entries()) {
            buys.push(await book(token, `shipped-0${index}-001`, [{
              product_id: product.product_id,
              pricing_option_id: product.pricing_options[0].pricing_option_id,
              budget: 1500,
              ...(product.delivery_type === 'guaranteed' ? { impressions: 40_000 } : { bid_price: product.pricing_options[0].floor_price + 1 }),
            }], tenant));
          }
          expect(buys.every(buy => buy.media_buy_id), JSON.stringify(buys).slice(0, 400)).toBe(true);
          expect((await advance(token, 'P3D', tenant)).success).toBe(true);
          const delivery = await call(tenant, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: buys.map(buy => buy.media_buy_id) }, token);
          const readout = await truth(token, tenant, { include: ['cell_daily_actuals'], start_date: '2026-11-20', end_date: '2026-11-22' });
          return mask({ scoped, unscoped, buys, delivery, readout });
        };
        const withUpload = await run(uploaded);
        const without = await run(bare);
        expect(withUpload.delivery.media_buy_deliveries[0].totals.impressions).toBeGreaterThan(0);
        expect(withUpload).toEqual(without);
      });
    }
  });

  describe('concurrent requests of one caller', () => {
    it('keeps a put and a clock start consistent, whichever runs first', async () => {
      for (let round = 0; round < 3; round += 1) {
        const token = runToken();
        const [stored, started] = await Promise.all([put(token, eurWorld()), startClock(token)]);
        expect(started.success, JSON.stringify(started).slice(0, 300)).toBe(true);
        const clock = (await clockGet(token)).simulated;
        if (stored.success === true) {
          expect(clock.seed_id).toBe('lantern-quay-2027');
          expect((await getWorld(token)).sandbox_world.uploaded).toBe(true);
        } else {
          expect(stored.error).toBe('INVALID_TRANSITION');
          expect(clock.seed_id).toBe(ADSERVER_SEASON.seed_id);
          expect((await getWorld(token)).sandbox_world.uploaded).toBe(false);
        }
      }
    });

    it('lets two puts both succeed and leaves one of the two in force', async () => {
      const token = runToken();
      const [first, second] = await Promise.all([put(token, eurWorld('lantern-quay-2027')), put(token, eurWorld('harbour-fields-2027'))]);
      expect(first.success, JSON.stringify(first).slice(0, 300)).toBe(true);
      expect(second.success, JSON.stringify(second).slice(0, 300)).toBe(true);
      const inForce = (await getWorld(token)).sandbox_world.seed_id;
      expect(['lantern-quay-2027', 'harbour-fields-2027']).toContain(inForce);
      expect((await startClock(token)).simulated.seed_id).toBe(inForce);
    });

    it('keeps a put and a reset consistent, whichever runs first', async () => {
      for (let round = 0; round < 3; round += 1) {
        const token = runToken();
        const [stored, reset] = await Promise.all([put(token, eurWorld()), resetState(token)]);
        expect(stored.success).toBe(true);
        expect(reset.success).toBe(true);
        const read = (await getWorld(token)).sandbox_world;
        const clock = (await clockGet(token)).simulated;
        expect(clock.seed_id).toBe(read.seed_id);
        expect(read.uploaded).toBe(read.seed_id === 'lantern-quay-2027');
      }
    });

    it('answers puts of different callers with success or a retry, never an internal error', async () => {
      const tokens = Array.from({ length: 5 }, runToken);
      const replies = await Promise.all(tokens.map((token, index) => raw(ADSERVER, 'comply_test_controller', {
        scenario: 'sandbox_world', account: ACCOUNT, params: { operation: 'put', season: eurWorld(`fleet-world-${index}`) },
      }, token)));
      for (const { status, envelope } of replies) {
        expect(status).toBe(200);
        const body = envelope.result.structuredContent as Json;
        if (body.adcp_error) {
          expect(body.adcp_error).toMatchObject({ code: 'CONFLICT', recovery: 'transient' });
        } else {
          expect(body.success).toBe(true);
        }
      }
    });
  });

  describe('errors thrown while serving the scenario', () => {
    it('answers a stored world that no longer loads with a neutral INVALID_STATE, and reset_state clears it', async () => {
      const token = runToken();
      await put(token, eurWorld());
      await tamper(token, ADSERVER, doc => { doc.season_fingerprint = 'f'.repeat(64); });
      clearWorldCacheForTesting();
      for (const read of [await getWorld(token), await clockGet(token), await truth(token)]) {
        expect(read.adcp_error, JSON.stringify(read).slice(0, 300)).toMatchObject({ code: 'INVALID_STATE', message: NEUTRAL_CORRUPT, recovery: 'correctable' });
      }
      expect((await resetState(token)).success).toBe(true);
      expect((await getWorld(token)).sandbox_world.uploaded).toBe(false);
    });

    it('answers an error from the handler as an AdCP error envelope, not an internal error', async () => {
      const token = runToken();
      routerWarn.mockClear();
      const handler = vi.mocked(handleSandboxWorld);
      handler.mockRejectedValueOnce(new AdcpError('CONFLICT', { recovery: 'transient', message: 'Another world is being built. Retry shortly.' }));
      const { status, envelope } = await raw(ADSERVER, 'comply_test_controller', {
        scenario: 'sandbox_world', account: ACCOUNT, params: { operation: 'get' },
      }, token);
      expect(status).toBe(200);
      expect(envelope.error).toBeUndefined();
      expect(envelope.result.isError).toBe(true);
      expect(envelope.result.structuredContent.adcp_error).toMatchObject({
        code: 'CONFLICT', message: 'Another world is being built. Retry shortly.', recovery: 'transient',
      });
      expect(routerWarn).toHaveBeenCalledTimes(1);
      expect(routerWarn).toHaveBeenCalledWith(
        { code: 'CONFLICT', tenantId: ADSERVER, scenario: 'sandbox_world' },
        'inventory controller scenario refused with an AdCP error',
      );
      expect((await getWorld(token)).success).toBe(true);
    });
  });

  describe('what a buyer can read', () => {
    const MARKERS = ['lantern-quay-2027', 'sandbox_world', '"uploaded"', 'season_fingerprint'];
    const clean = (label: string, value: unknown, fingerprint: string): void => {
      const text = JSON.stringify(value);
      for (const marker of [...MARKERS, fingerprint]) expect(text, `${label}: ${marker}`).not.toContain(marker);
    };

    it('shows nothing of the world on an AdCP read or a buyer error', async () => {
      const token = runToken();
      const season = eurWorld();
      const fingerprint = seasonFingerprint(seedOf(season));
      await provision(token);
      await put(token, season);
      await startClock(token);
      const catalogue = await products(token);
      const guaranteed = catalogue.products.find((product: Json) => product.product_id === 'banner_guaranteed');
      const buy = await book(token, 'no-tell-000001', [{
        product_id: 'banner_guaranteed', pricing_option_id: guaranteed.pricing_options[0].pricing_option_id, budget: 800, impressions: 50_000,
      }]);
      expect(buy.media_buy_id).toBeTruthy();
      await advance(token, 'P2D');
      const reads: Array<[string, Json]> = [
        ['get_adcp_capabilities', await call(ADSERVER, 'get_adcp_capabilities', {}, token)],
        ['get_products', catalogue],
        ['get_products unscoped', await products(token, ADSERVER, false)],
        ['list_creative_formats', await call(ADSERVER, 'list_creative_formats', {}, token)],
        ['create_media_buy', buy],
        ['get_media_buys', await call(ADSERVER, 'get_media_buys', { account: ACCOUNT }, token)],
        ['get_media_buy_delivery', await call(ADSERVER, 'get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [buy.media_buy_id] }, token)],
        ['refused buy', await book(token, 'no-tell-000002', [{ product_id: 'no_such_product', pricing_option_id: 'x', budget: 10 }])],
        ['refused pricing', await book(token, 'no-tell-000003', [{ product_id: 'banner_guaranteed', pricing_option_id: 'x', budget: 10 }])],
      ];
      for (const [label, read] of reads) {
        expect(read.__envelope, label).toBeUndefined();
        clean(label, label === 'get_adcp_capabilities' ? { ...read, compliance_testing: undefined } : read, fingerprint);
      }
    });

    it('shows nothing of the world when the stored world cannot be loaded', async () => {
      const token = runToken();
      const season = eurWorld();
      const fingerprint = seasonFingerprint(seedOf(season));
      await provision(token);
      await put(token, season);
      await tamper(token, ADSERVER, doc => { doc.season = { ...doc.season, days: 12 }; });
      clearWorldCacheForTesting();
      const reads: Array<[string, Json]> = [
        ['get_products', await products(token)],
        ['get_products unscoped', await products(token, ADSERVER, false)],
        ['list_creative_formats', await call(ADSERVER, 'list_creative_formats', {}, token)],
        ['create_media_buy', await book(token, 'corrupt-000001', [{ product_id: 'banner_guaranteed', pricing_option_id: 'x', budget: 10 }])],
        ['get_media_buys', await call(ADSERVER, 'get_media_buys', { account: ACCOUNT }, token)],
      ];
      for (const [label, read] of reads) {
        const text = JSON.stringify(read);
        expect(text, label).toContain('INVALID_STATE');
        expect(text, label).toContain(NEUTRAL_CORRUPT);
        clean(label, read, fingerprint);
        expect(text, label).not.toMatch(/\b(sim\w*|test\w*|game\w*|scenario\w*|fault\w*|m2|draft\w*|demo\w*|stand-in|milestone\w*|reset_state|sandbox_(?:world|clock)\w*)\b/i);
      }
    });
  });
});
