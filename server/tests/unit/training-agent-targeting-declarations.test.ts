import { beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createTrainingAgentServer, clearTaskStore, invalidateCache } from '../../src/training-agent/task-handlers.js';
import { clearSessions } from '../../src/training-agent/state.js';
import { clearIdempotencyCache } from '../../src/training-agent/idempotency.js';
import { validateSourceSchema } from '../../src/training-agent/source-schema.js';
import { CAPABILITIES_FIELDS_RENAMED_IN_4_0, namesIn4_0 } from '../../src/training-agent/served-field-renames.js';
import { TrainingSalesPlatform } from '../../src/training-agent/v6-sales-platform.js';

// Seller-wide targeting rollups gate the optional targeting_aware_discovery
// phases, so declare only what the training seller executes: placement refs
// are checked against the product's own placements, and radius proximity is
// held to the product's entry limit. Buyer collection lists are never fetched,
// and the sales tenant does not yet meet the canonical demographic contract,
// so neither is declared.
const DECLARED = {
  placement_selection: true,
  geo_proximity: { radius: true },
};
const UNDECLARED = ['collection_list', 'collection_list_exclude', 'demographics'];

describe('training seller targeting declarations', () => {
  beforeEach(async () => {
    await clearSessions();
    clearIdempotencyCache();
    clearTaskStore();
    invalidateCache();
  });

  async function capabilities(args: Record<string, unknown>) {
    const server = createTrainingAgentServer({ mode: 'open', authenticatedAgentUrl: 'https://buyer.example' });
    const handler = (server as unknown as { _requestHandlers: Map<string, Function> })._requestHandlers.get('tools/call')!;
    const response = await handler({ method: 'tools/call', params: {
      name: 'get_adcp_capabilities', arguments: { idempotency_key: randomUUID(), ...args },
    } }, {});
    return (response.structuredContent ?? JSON.parse(response.content[0].text)) as Record<string, any>;
  }

  it('declares placement selection and radius proximity in get_adcp_capabilities', async () => {
    const result = await capabilities({ adcp_version: '3.2' });
    const targeting = result.media_buy.execution.targeting;
    expect(targeting).toMatchObject(DECLARED);
    expect(targeting.geo_proximity).toEqual({ radius: true });
    for (const field of UNDECLARED) expect(targeting).not.toHaveProperty(field);
    // A 3.x response carries the 3.x names (#8902): grade its shape under the 4.0 names.
    const validation = validateSourceSchema('protocol/get-adcp-capabilities-response.json', namesIn4_0(result, CAPABILITIES_FIELDS_RENAMED_IN_4_0));
    expect(validation.valid, JSON.stringify(validation.errors)).toBe(true);
  });

  it('declares the same rollups on the sales tenant platform', () => {
    const targeting = new TrainingSalesPlatform().capabilities.targeting as Record<string, unknown>;
    expect(targeting).toMatchObject(DECLARED);
    for (const field of UNDECLARED) expect(targeting).not.toHaveProperty(field);
  });

  it('keeps the frozen 3.0 targeting block unchanged', () => {
    const targeting = new TrainingSalesPlatform({ version: '3.0' }).capabilities.targeting as Record<string, unknown>;
    for (const field of Object.keys(DECLARED)) expect(targeting).not.toHaveProperty(field);
    expect(targeting.geo_countries).toBe(true);
  });
});
