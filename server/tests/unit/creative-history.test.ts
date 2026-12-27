import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import {
  createTrainingAgentServer,
  invalidateCache,
  clearTaskStore,
} from '../../src/training-agent/task-handlers.js';
import { clearSessions } from '../../src/training-agent/state.js';
import { MUTATING_TOOLS, clearIdempotencyCache } from '../../src/training-agent/idempotency.js';
import { clearAccountStore } from '../../src/training-agent/account-handlers.js';

// adcp#8897: per-creative delivery for a past window must not change when the
// package's creative assignments change later. Each case delivers creative-A
// alone on day one and creative-B alone on day two, then assigns both and
// rereads the same windows at the same simulated time. The assignment update
// is the only call between the two reads of day two.

type Server = ReturnType<typeof createTrainingAgentServer>;

const PRODUCT_ID = 'history-product';
const PRICING_OPTION_ID = 'history-cpm';

async function call(server: Server, account: Record<string, unknown>, toolName: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const handler = ((server as any)._requestHandlers as Map<string, Function>).get('tools/call')!;
  const withScope = { account, brand: { domain: (account.brand as { domain: string }).domain }, ...args };
  const withKey = MUTATING_TOOLS.has(toolName) ? { ...withScope, idempotency_key: `test-${crypto.randomUUID()}` } : withScope;
  const response = await handler({ method: 'tools/call', params: { name: toolName, arguments: withKey } }, {});
  const text = response.content?.[0]?.text;
  const parsed = response.structuredContent ?? (text ? JSON.parse(text) : {});
  expect(parsed.adcp_error ?? parsed.errors?.[0], `${toolName}: ${JSON.stringify(parsed)}`).toBeUndefined();
  return parsed;
}

describe('per-creative delivery history after a later assignment change (adcp#8897)', () => {
  beforeEach(() => {
    clearSessions();
    invalidateCache();
    clearTaskStore();
    clearIdempotencyCache();
    clearAccountStore();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-01T10:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    [80, 20],
    [20, 80],
    [50, 50],
  ])('day one A=%i, day two B=%i: past windows keep their creative rows', async (a, b) => {
    const server = createTrainingAgentServer({ mode: 'open' });
    const account = { brand: { domain: `history-${a}-${b}.example` }, operator: `history-${a}-${b}.example`, sandbox: true };
    const tool = (name: string, args: Record<string, unknown>) => call(server, account, name, args);
    const seed = (scenario: string, params: Record<string, unknown>) => tool('comply_test_controller', { scenario, params });

    await seed('seed_product', {
      product_id: PRODUCT_ID,
      fixture: {
        delivery_type: 'non_guaranteed',
        channels: ['display'],
        reporting_capabilities: { available_metrics: ['impressions', 'spend', 'conversions'] },
      },
    });
    await seed('seed_pricing_option', {
      product_id: PRODUCT_ID,
      pricing_option_id: PRICING_OPTION_ID,
      fixture: { pricing_model: 'cpm', currency: 'USD', floor_price: 5 },
    });
    const buy = await tool('create_media_buy', {
      start_time: 'asap',
      end_time: '2099-07-01T00:00:00Z',
      packages: [{ product_id: PRODUCT_ID, pricing_option_id: PRICING_OPTION_ID, budget: 1000, bid_price: 5 }],
    });
    const mediaBuyId = buy.media_buy_id;
    const packageId = buy.packages[0].package_id;
    await tool('sync_creatives', {
      creatives: ['creative-A', 'creative-B'].map((id) => ({ creative_id: id, name: id, format_kind: 'image', assets: {} })),
    });

    async function assign(ids: string[]) {
      const updated = await tool('update_media_buy', {
        media_buy_id: mediaBuyId,
        packages: [{ package_id: packageId, creative_assignments: ids.map((creative_id) => ({ creative_id })) }],
      });
      const pkg = updated.affected_packages.find((p: any) => p.package_id === packageId);
      expect(pkg.creative_assignments.map((c: any) => c.creative_id)).toEqual(ids);
    }
    // The training seller emits creative rows only when the window has a
    // conversion, so each day's batch carries one.
    const deliver = (impressions: number, delivery_date: string) =>
      seed('simulate_delivery', { media_buy_id: mediaBuyId, impressions, conversions: 1, delivery_date });
    async function rows(start_date: string, end_date: string): Promise<[number, number]> {
      const r = await tool('get_media_buy_delivery', {
        media_buy_ids: [mediaBuyId],
        start_date,
        end_date,
        requested_metrics: ['impressions'],
      });
      const byCreative = Object.fromEntries(
        r.media_buy_deliveries[0].by_package[0].by_creative.map((c: any) => [c.creative_id, c.impressions]),
      );
      return [byCreative['creative-A'] ?? 0, byCreative['creative-B'] ?? 0];
    }

    await assign(['creative-A']);
    await deliver(a, '2027-01-01');
    expect(await rows('2027-01-01', '2027-01-02')).toEqual([a, 0]);

    vi.setSystemTime(new Date('2027-01-02T10:00:00Z'));
    await assign(['creative-B']);
    await deliver(b, '2027-01-02');
    expect(await rows('2027-01-02', '2027-01-03')).toEqual([0, b]);

    vi.setSystemTime(new Date('2027-01-03T10:00:00Z'));
    expect(await rows('2027-01-02', '2027-01-03')).toEqual([0, b]);
    await assign(['creative-A', 'creative-B']);

    // Same requests, same simulated time; only the assignment changed.
    expect.soft(await rows('2027-01-01', '2027-01-02'), 'day one after reassignment').toEqual([a, 0]);
    expect.soft(await rows('2027-01-02', '2027-01-03'), 'day two after reassignment').toEqual([0, b]);
    expect.soft(await rows('2027-01-01', '2027-01-03'), 'both days after reassignment').toEqual([a, b]);
  });
});
