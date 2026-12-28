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
    // 3.x callers still get webhooks for the tasks 4.0 removes (adcp#8757),
    // so their task types come from the last 3.x release.
    const released3x = JSON.parse(readFileSync(
      join(process.cwd(), 'dist/schemas/3.3.7/enums/task-type.json'),
      'utf8',
    )) as { enum: string[] };
    const removedIn40 = ['get_products', 'create_media_buy', 'update_media_buy'];
    const taskTypes = [...schema.enum, ...released3x.enum.filter(taskType => removedIn40.includes(taskType))];

    expect(Object.keys(TOOL_TO_PROTOCOL).sort()).toEqual(Object.keys(TOOL_TO_TASK_TYPE).sort());
    expect(Object.values(TOOL_TO_TASK_TYPE).every(taskType => taskTypes.includes(taskType))).toBe(true);
    expect(TOOL_TO_TASK_TYPE).toMatchObject({
      get_products: 'get_products',
      request_proposals: 'request_proposals',
      refine_proposals: 'refine_proposals',
      decline_proposals: 'decline_proposals',
      build_creative: 'build_creative',
      update_rights: 'update_rights',
    });
    expect(TOOL_TO_PROTOCOL).toMatchObject({
      get_products: 'media-buy',
      request_proposals: 'media-buy',
      refine_proposals: 'media-buy',
      decline_proposals: 'media-buy',
      build_creative: 'creative',
      update_rights: 'brand',
    });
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
