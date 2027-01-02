/**
 * The inventory platform reads the season of the caller's market: a caller's
 * stored world where it has one, the tenant's own season otherwise.
 */
// First, so that every module and test below sees the fixed clock.
import '../helpers/training-agent-clock.js';
import fs from 'node:fs';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { runWithSessionContext, stopSessionCleanup } from '../../src/training-agent/state.js';
import { ADSERVER_SEASON } from '../../src/training-agent/inventory-sim/engine/index.js';
import { withCallerMarkets } from '../../src/training-agent/inventory-sim/market-store.js';
import { InventoryPlatform } from '../../src/training-agent/inventory-sim/platform.js';
import { clearWorldCacheForTesting, handleSandboxWorld, setWorldBuildClockForTesting } from '../../src/training-agent/inventory-sim/sandbox-world.js';

type Json = Record<string, any>;

const TENANT = 'inventory-adserver';
const ACCOUNT = { account_id: 'acc_world_platform' };

/** The small ad server season, in a currency the tenant's own season does not use. */
const world = (): Json => {
  const season = parseYaml(fs.readFileSync(new URL('../fixtures/inventory-sim/small-season.yaml', import.meta.url), 'utf8'), { schema: 'core' }) as Json;
  return { ...season, currency: 'EUR' };
};

let counter = 0;
const principalOf = (): string => `static:demo:demo-apostra-sim-plat${++counter}-${(counter * 7919).toString(16).padStart(8, '0')}-v1`;

const platform = new InventoryPlatform({ tenantId: TENANT, seed: ADSERVER_SEASON });
const ctxOf = (principal: string) => ({ authInfo: { clientId: principal }, account: { id: ACCOUNT.account_id } });
const inSession = <T>(run: () => Promise<T>): Promise<T> => runWithSessionContext(run);

async function putWorld(principal: string): Promise<void> {
  const result = await inSession(() => withCallerMarkets(principal, () =>
    handleSandboxWorld({ operation: 'put', season: world() }, { tenantId: TENANT, seed: ADSERVER_SEASON }, principal, async () => undefined)));
  expect(result.success).toBe(true);
}

const products = async (principal: string, scoped: boolean): Promise<Json[]> => {
  const reply = await inSession(() => platform.sales.getProducts(scoped ? { account: ACCOUNT } : {}, ctxOf(principal) as never)) as unknown as Json;
  return reply.products;
};

const formatsOf = async (principal: string): Promise<Json[]> => {
  const reply = await inSession(() => platform.creativeHandlers().listCreativeFormats({}, ctxOf(principal))) as unknown as Json;
  return reply.formats ?? reply.format_options ?? [];
};

beforeEach(() => {
  // A clock that moves a second a reading keeps the world build limiter from throttling the many builds a test makes.
  let now = Date.UTC(2027, 0, 1);
  setWorldBuildClockForTesting(() => (now += 1000));
  clearWorldCacheForTesting();
});

afterAll(() => {
  setWorldBuildClockForTesting();
  stopSessionCleanup();
});

describe('a market on the tenant season', () => {
  it('sells the tenant products, scoped or not', async () => {
    const principal = principalOf();
    const tenantIds = ADSERVER_SEASON.products.map(product => product.product_id);
    expect((await products(principal, true)).map(product => product.product_id)).toEqual(tenantIds);
    expect((await products(principal, false)).map(product => product.product_id)).toEqual(tenantIds);
  });

  it('uses the catalogue built at construction', () => {
    const internals = platform as unknown as { catalogOf(seed: unknown): unknown; catalog: unknown };
    expect(internals.catalogOf(ADSERVER_SEASON)).toBe(internals.catalog);
  });

  it('refuses to seed one of the tenant own products', async () => {
    const principal = principalOf();
    const own = ADSERVER_SEASON.products[0].product_id;
    await expect(platform.seedProduct(principal, own, {})).rejects.toThrow(`${own} is one of this tenant's own products`);
  });
});

describe('a market on a caller world', () => {
  it('sells the world products and prices them from the world, scoped or not', async () => {
    const principal = principalOf();
    await putWorld(principal);
    for (const scoped of [true, false]) {
      const sold = await products(principal, scoped);
      expect(sold.map(product => product.product_id)).toEqual(['banner_guaranteed', 'banner_auction']);
      const pricing = sold.flatMap(product => product.pricing_options as Json[]);
      expect(pricing.length).toBeGreaterThan(0);
      expect(new Set(pricing.map(option => option.currency))).toEqual(new Set(['EUR']));
    }
  });

  it('leaves another caller on the tenant season', async () => {
    const withWorld = principalOf();
    const without = principalOf();
    await putWorld(withWorld);
    expect((await products(without, true)).map(product => product.product_id)).toEqual(ADSERVER_SEASON.products.map(product => product.product_id));
  });

  it('refuses to seed a product the world sells and accepts one only the tenant sells', async () => {
    const principal = principalOf();
    await putWorld(principal);
    await expect(platform.seedProduct(principal, 'banner_guaranteed', {})).rejects.toThrow("banner_guaranteed is one of this tenant's own products");
    const tenantOnly = ADSERVER_SEASON.products[0].product_id;
    await expect(platform.seedProduct(principal, tenantOnly, { name: 'Seeded', delivery_type: 'guaranteed' })).resolves.toBeUndefined();
  });

  it('books on the world and reports in its currency', async () => {
    const principal = principalOf();
    await putWorld(principal);
    const ctx = ctxOf(principal) as never;
    const [guaranteed] = await products(principal, true);
    const created = await inSession(() => platform.sales.createMediaBuy({
      account: ACCOUNT,
      start_time: '2027-01-05T00:00:00Z',
      end_time: '2027-01-15T00:00:00Z',
      packages: [{ product_id: guaranteed.product_id, pricing_option_id: guaranteed.pricing_options[0].pricing_option_id, budget: 100 }],
    } as never, ctx)) as unknown as Json;
    expect(created.media_buy_id).toBeDefined();
    const delivery = await inSession(() => platform.sales.getMediaBuyDelivery({} as never, ctx)) as unknown as Json;
    expect(delivery.currency).toBe('EUR');
  });

  it('lists only the creative formats the world names', async () => {
    const principal = principalOf();
    const tenantFormats = await formatsOf(principal);
    await putWorld(principal);
    const worldFormats = await formatsOf(principal);
    expect(tenantFormats.length).toBeGreaterThan(worldFormats.length);
    expect(worldFormats.length).toBeGreaterThan(0);
    const tenantIds = new Set(tenantFormats.map(format => JSON.stringify(format)));
    for (const format of worldFormats) expect(tenantIds.has(JSON.stringify(format))).toBe(true);
  });
});
