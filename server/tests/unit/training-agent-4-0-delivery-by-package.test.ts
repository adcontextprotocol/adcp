import { beforeEach, describe, expect, it } from 'vitest';
import { handleComplyTestController } from '../../src/training-agent/comply-test-controller.js';
import { validateSourceSchema } from '../../src/training-agent/source-schema.js';
import { clearSessions, flushDirtySessions, runWithSessionContext } from '../../src/training-agent/state.js';
import { handleGetMediaBuyDelivery } from '../../src/training-agent/task-handlers.js';
import type { ToolArgs, TrainingContext } from '../../src/training-agent/types.js';

// #8973: from 4.0 a delivery row that reports delivery has at least one
// by_package row. 3.x callers get exactly what 3.x always sent.
const account = { brand: { domain: 'by-package.example.com' }, operator: 'by-package.example.com', sandbox: true };
const ctx = (servedAdcpVersion?: string): TrainingContext => ({ mode: 'open', ...(servedAdcpVersion && { servedAdcpVersion }) });

async function seed(mediaBuyId: string, fixture: Record<string, unknown>) {
  await runWithSessionContext(async () => {
    const result = await handleComplyTestController({
      account,
      brand: account.brand,
      scenario: 'seed_media_buy',
      params: { media_buy_id: mediaBuyId, fixture },
    } as unknown as ToolArgs, ctx());
    expect(result).toMatchObject({ success: true });
    await flushDirtySessions();
  });
}

async function read(mediaBuyId: string, servedAdcpVersion?: string, extra: Record<string, unknown> = {}) {
  return handleGetMediaBuyDelivery(
    { account, brand: account.brand, media_buy_ids: [mediaBuyId], ...extra } as unknown as ToolArgs,
    ctx(servedAdcpVersion),
  );
}

function rows(response: Record<string, unknown>) {
  return response.media_buy_deliveries as Array<{ status: string; by_package: Array<Record<string, unknown>> }>;
}

describe('get_media_buy_delivery by_package at the served release', () => {
  beforeEach(async () => {
    await clearSessions();
  });

  it('keeps the empty array for a buy with no packages on 3.x and with no served version', async () => {
    await seed('mb_no_packages', { status: 'active', currency: 'USD' });
    for (const version of ['3.0', '3.3', undefined]) {
      const response = await read('mb_no_packages', version);
      expect(response).not.toHaveProperty('errors');
      expect(rows(response)).toHaveLength(1);
      expect(rows(response)[0].by_package).toEqual([]);
    }
  });

  it('returns an error instead of a row without packages to a 4.x caller', async () => {
    await seed('mb_no_packages', { status: 'active', currency: 'USD' });
    for (const version of ['4.0', '4.0-beta.1']) {
      const response = await read('mb_no_packages', version);
      expect(response).toEqual({
        errors: [expect.objectContaining({ code: 'INVALID_STATE', field: 'media_buy_ids' })],
      });
    }
  });

  it.each([
    ['a canceled buy', 'mb_canceled', { status: 'canceled', packages: [{ package_id: 'pkg_1', budget: 1000 }] }, {}],
    ['a canceled package', 'mb_canceled_package', { packages: [{ package_id: 'pkg_1', budget: 1000, canceled: true }] }, {}],
    ['a paused package', 'mb_paused_package', { packages: [{ package_id: 'pkg_1', budget: 1000, paused: true }] }, {}],
    ['a metric-filtered read', 'mb_filtered', { packages: [{ package_id: 'pkg_1', budget: 1000 }] }, { requested_metrics: ['clicks'] }],
  ])('returns a package row that satisfies the 4.0 schema for %s', async (_name, mediaBuyId, fixture, extra) => {
    await seed(mediaBuyId, { status: 'active', currency: 'USD', ...fixture });
    const response = await read(mediaBuyId, '4.0', extra);
    expect(rows(response)[0].by_package).toEqual([expect.objectContaining({ package_id: 'pkg_1' })]);
    const validation = validateSourceSchema('media-buy/get-media-buy-delivery-response.json', {
      status: 'completed',
      ...response,
    });
    expect(validation.errors).toEqual([]);
  });
});
