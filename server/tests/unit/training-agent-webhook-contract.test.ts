import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  handleAcquireRights,
  handleUpdateRights,
} from '../../src/training-agent/brand-handlers.js';
import {
  TOOL_TO_PROTOCOL,
  TOOL_TO_TASK_TYPE,
} from '../../src/training-agent/webhooks.js';
import { respellTaskRecordProtocols, servedProtocol } from '../../src/training-agent/protocol-spelling.js';
import {
  flushDirtySessions,
  runWithSessionContext,
} from '../../src/training-agent/state.js';

describe('training-agent completion webhook contract', () => {
  it('keeps mapped task types aligned with the canonical task-type enum', () => {
    const schema = JSON.parse(readFileSync(
      join(process.cwd(), 'static/schemas/source/enums/task-type.json'),
      'utf8',
    )) as { enum: string[] };

    expect(Object.keys(TOOL_TO_PROTOCOL).sort()).toEqual(Object.keys(TOOL_TO_TASK_TYPE).sort());
    expect(Object.values(TOOL_TO_TASK_TYPE).every(taskType => schema.enum.includes(taskType))).toBe(true);
    expect(TOOL_TO_TASK_TYPE).toMatchObject({
      get_products: 'get_products',
      request_proposals: 'request_proposals',
      refine_proposals: 'refine_proposals',
      decline_proposals: 'decline_proposals',
      build_creative: 'build_creative',
      update_rights: 'update_rights',
    });
    const protocols = JSON.parse(readFileSync(
      join(process.cwd(), 'static/schemas/source/enums/adcp-protocol.json'),
      'utf8',
    )) as { enum: string[] };
    expect(Object.values(TOOL_TO_PROTOCOL).every(protocol => protocols.enum.includes(protocol))).toBe(true);
    expect(TOOL_TO_PROTOCOL).toMatchObject({
      get_products: 'media_buy',
      request_proposals: 'media_buy',
      refine_proposals: 'media_buy',
      decline_proposals: 'media_buy',
      build_creative: 'creative',
      update_rights: 'brand',
    });
  });

  it('serves the 4.0 protocol spelling only to 4.x callers', () => {
    expect(servedProtocol('media_buy', '4.0')).toBe('media_buy');
    expect(servedProtocol('sponsored_intelligence', '4.0-beta.1')).toBe('sponsored_intelligence');
    expect(servedProtocol('media_buy', '3.3')).toBe('media-buy');
    expect(servedProtocol('media_buy', undefined)).toBe('media-buy');
    expect(servedProtocol('signals', '4.0')).toBe('signals');
  });

  it('respells SDK task records only for 4.x callers', () => {
    const record = { protocol: 'media-buy', error: { details: { protocol: 'sponsored-intelligence' } }, tasks: [{ domain: 'media-buy' }, { domain: 'signals' }] };
    const kept = structuredClone(record);
    expect(respellTaskRecordProtocols(kept, '3.3')).toBe(false);
    expect(kept).toEqual(record);
    expect(respellTaskRecordProtocols(record, '4.0')).toBe(true);
    expect(record).toEqual({ protocol: 'media_buy', error: { details: { protocol: 'sponsored_intelligence' } }, tasks: [{ domain: 'media_buy' }, { domain: 'signals' }] });
  });

  it('accepts update_rights callbacks now that its task type is routable', async () => {
    const acquired = await runWithSessionContext(async () => {
      const result = await handleAcquireRights({
        rights_id: 'janssen_likeness_voice',
        pricing_option_id: 'monthly_exclusive',
        buyer: { domain: 'webhook-contract.example' },
        campaign: {
          description: 'Restaurant campaign for webhook contract coverage',
          uses: ['likeness'],
          countries: ['NL'],
        },
      }, { mode: 'open' });
      await flushDirtySessions();
      return result;
    });
    expect(acquired).toMatchObject({ rights_status: 'acquired' });

    const result = await runWithSessionContext(() => handleUpdateRights({
      rights_id: 'janssen_likeness_voice',
      push_notification_config: { url: 'https://webhook.example.com/rights' },
    }, { mode: 'open' }));

    expect(result).toMatchObject({ rights_id: 'janssen_likeness_voice' });
    expect(result).not.toHaveProperty('errors');
  });
});
