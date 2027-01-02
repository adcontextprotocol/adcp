/**
 * The training agent reads protocol vocabularies from the source schemas
 * rather than restating them. Each case sends a value the schema defines that
 * a hand-kept copy in the agent once lacked, through the tool surface.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { executeTrainingAgentTool } from '../../src/training-agent/task-handlers.js';
import { clearSessions } from '../../src/training-agent/state.js';
import type { TrainingContext } from '../../src/training-agent/types.js';

const CTX: TrainingContext = { mode: 'open', authenticatedAgentUrl: 'https://buyer.example' };
const ACCOUNT = { brand: { domain: 'vocabulary-test.example' }, operator: 'vocabulary-tester', sandbox: true };

function sourceEnum(relativePath: string, ...keys: string[]): string[] {
  const document = JSON.parse(readFileSync(path.join(process.cwd(), 'static/schemas/source', relativePath), 'utf8'));
  return keys.reduce((node, key) => node[key], document).enum;
}

describe('training agent vocabularies follow the source schemas', () => {
  afterEach(() => clearSessions());

  it('sync_catalogs accepts every catalog type the schema defines', async () => {
    const types = sourceEnum('enums/catalog-type.json');
    expect(types).toContain('app');
    const result = await executeTrainingAgentTool('sync_catalogs', {
      idempotency_key: 'vocabulary-sync-catalogs-0001',
      account: ACCOUNT,
      catalogs: types.map(type => ({ catalog_id: `vocab_${type}`, type, name: type, items: [] })),
    }, CTX);
    expect(result.success, result.error).toBe(true);
    const outcomes = (result.data as { catalogs: Array<{ catalog_id: string; action: string }> }).catalogs;
    expect(outcomes.filter(outcome => outcome.action === 'failed')).toEqual([]);
  });

  it('list_creatives accepts every asset content type as an asset_types filter', async () => {
    const assetTypes = sourceEnum('enums/asset-content-type.json');
    expect(assetTypes).toContain('video_brief');
    const result = await executeTrainingAgentTool('list_creatives', {
      account: ACCOUNT,
      filters: { asset_types: assetTypes },
    }, CTX);
    expect(result.success, result.error).toBe(true);
  });

  it('list_products accepts every field its request schema declares', async () => {
    const result = await executeTrainingAgentTool('list_products', {
      brand: { domain: 'vocabulary-test.example' },
      include_execution_readiness: true,
    }, CTX);
    expect(result.error ?? '').not.toMatch(/is not supported by list_products/);
  });

  it('refine_proposals refuses an unlisted typed dimension as unsupported, not unknown', async () => {
    const requested = await executeTrainingAgentTool('request_proposals', {
      idempotency_key: 'vocabulary-request-proposals-0001',
      brand: { domain: 'vocabulary-test.example' },
      brief: 'Plan a display campaign',
    }, CTX);
    expect(requested.success, requested.error).toBe(true);
    const proposal = (requested.data?.proposals as Array<Record<string, unknown>>)[0];
    const refined = await executeTrainingAgentTool('refine_proposals', {
      idempotency_key: 'vocabulary-refine-proposals-0001',
      refinements: [{
        proposal_id: proposal.proposal_id,
        action: 'revise',
        installment_changes: [{
          product_id: 'vocabulary_product',
          installment_ref: {
            collection_ref: { publisher_domain: 'vocabulary-test.example', collection_id: 'vocabulary_show' },
            installment_id: 'vocabulary_episode_1',
          },
          action: 'include',
        }],
      }],
    }, CTX);
    expect(refined.success).toBe(false);
    expect(refined.error).toMatch(/^UNSUPPORTED_FEATURE at refinements\.0\.installment_changes/);
  });
});
