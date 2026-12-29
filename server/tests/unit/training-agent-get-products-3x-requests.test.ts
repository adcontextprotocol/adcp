import { beforeEach, describe, expect, it } from 'vitest';
import { executeTrainingAgentTool, invalidateCache } from '../../src/training-agent/task-handlers.js';
import { clearSessions } from '../../src/training-agent/state.js';
import { clearIdempotencyCache } from '../../src/training-agent/idempotency.js';
import { TRAINING_AGENT_CURRENT_ADCP_VERSION, type TrainingContext } from '../../src/training-agent/types.js';

const CTX: TrainingContext = { mode: 'open' };
const BRAND = { domain: 'three-x-buyer.example' };

async function getProducts(args: Record<string, unknown>) {
  const executed = await executeTrainingAgentTool('get_products', {
    adcp_version: TRAINING_AGENT_CURRENT_ADCP_VERSION,
    account: { brand: BRAND, operator: 'buyer.example', sandbox: true },
    brand: BRAND,
    buying_mode: 'brief',
    brief: 'Display inventory.',
    ...args,
  }, CTX);
  return { ...executed, products: (executed.data?.products ?? []) as Array<Record<string, unknown>> };
}

// AdCP 4.0 removed these request forms and the SDK's generated parser with
// them. AdCP 3.x still defines both, so 3.x buyers keep sending them.
describe('get_products request forms that only AdCP 3.x defines', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
    clearIdempotencyCache();
  });

  it('takes `true` for required_overlay_support.demographics, the 3.2 shorthand for age', async () => {
    const shorthand = await getProducts({ required_overlay_support: { demographics: true } });
    expect(shorthand.error).toBeUndefined();
    expect(shorthand.success).toBe(true);

    const object = await getProducts({ required_overlay_support: { demographics: { age: true } } });
    expect(shorthand.products.map(product => product.product_id))
      .toEqual(object.products.map(product => product.product_id));
  });

  it('takes a list of filters.format_ids and refuses a malformed one', async () => {
    const accepted = await getProducts({
      filters: { format_ids: [{ agent_url: 'https://creative.example', id: 'display_300x250' }] },
    });
    expect(accepted.error).toBeUndefined();
    expect(accepted.success).toBe(true);

    for (const format_ids of ['display_300x250', [], [{ id: 'display_300x250' }]]) {
      const refused = await getProducts({ filters: { format_ids } });
      expect(refused.success).toBe(false);
      expect(refused.error).toContain('filters.format_ids');
    }
  });
});
