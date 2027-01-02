// First, so that every module and test below sees the fixed clock.
import '../helpers/training-agent-clock.js';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { handleCreateMediaBuy, handleSyncCreatives, handleValidateInput } from '../../src/training-agent/task-handlers.js';
import { buildCatalog } from '../../src/training-agent/product-factory.js';
import { withVideoDurationStandIns } from '../../src/training-agent/served-asset-maps.js';
import { clearSessions, runWithSessionContext, stopSessionCleanup } from '../../src/training-agent/state.js';
import type { ToolArgs, TrainingContext } from '../../src/training-agent/types.js';

// #5668: 4.0 requires duration_ms on hosted video assets. The training agent
// keeps accepting a video without it from 3.x callers and unversioned callers.

const video = { asset_type: 'video', url: 'https://cdn.acme.example/spot.mp4', width: 1920, height: 1080 };

async function validate(asset: Record<string, unknown>, servedAdcpVersion?: string): Promise<Record<string, any>> {
  const ctx: TrainingContext = { mode: 'open', ...(servedAdcpVersion && { servedAdcpVersion }) };
  return runWithSessionContext(async () => await handleValidateInput({
    manifest: { format_kind: 'video_hosted', assets: { video_main: asset } },
  } as unknown as ToolArgs, ctx) as Record<string, any>);
}

describe('hosted video duration at the served release', () => {
  beforeEach(clearSessions);
  afterAll(stopSessionCleanup);

  it('accepts a video without duration_ms from 3.x and unversioned callers', async () => {
    for (const version of ['3.2', '3.3', undefined]) {
      const result = await validate(video, version);
      expect(result.results[0].result_kind, JSON.stringify(result.results)).toBe('validated_pass');
    }
  });

  it('requires it from a 4.x caller', async () => {
    const result = await validate(video, '4.0');
    expect(result.results[0].result_kind).toBe('validated_fail');
    expect(result.results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'schema', expected: expect.stringContaining('duration_ms') }),
    ]));
    const passing = await validate({ ...video, duration_ms: 30000 }, '4.0');
    expect(passing.results[0].result_kind, JSON.stringify(passing.results)).toBe('validated_pass');
  });

  it('still rejects an invalid duration_ms from a 3.x caller', async () => {
    const result = await validate({ ...video, duration_ms: 0 }, '3.3');
    expect(result.results[0].result_kind).toBe('validated_fail');
  });

  it('adds stand-ins to nested video only, without touching the input', () => {
    const manifest = { assets: { cards: [{ asset_type: 'card', media: video }], tag: [{ asset_type: 'vast' }] } };
    expect(withVideoDurationStandIns(manifest)).toEqual({
      assets: { cards: [{ asset_type: 'card', media: { ...video, duration_ms: 1 } }], tag: [{ asset_type: 'vast' }] },
    });
    expect(manifest.assets.cards[0].media).toBe(video);
    expect(video).not.toHaveProperty('duration_ms');
  });

  // A creative sent inline is new content, so the caller's release decides. A
  // library creative may predate a 4.0 caller, so it is not refused for this.
  it('requires it on an inline creative from a 4.x caller, not on a library creative it assigns', async () => {
    const product = buildCatalog()[0].product as Record<string, any>;
    const account = { brand: { domain: 'inline-video.example' }, operator: 'inline-video.example', sandbox: true };
    const creative = {
      creative_id: 'cr_component_video',
      name: 'Component video',
      format_kind: product.format_options[0].format_kind,
      format_option_ref: { scope: 'product', format_option_id: product.format_options[0].format_option_id },
      assets: {},
      component_assets: { hero: { video_main: [video] } },
    };
    const issues = (version: string, pkg: Record<string, unknown>, syncFirst = false) => runWithSessionContext(async () => {
      const ctx = (servedAdcpVersion: string): TrainingContext => ({ mode: 'open', servedAdcpVersion });
      if (syncFirst) await handleSyncCreatives({ account, creatives: [creative] } as unknown as ToolArgs, ctx('3.3'));
      const result = await handleCreateMediaBuy({
        account,
        brand: account.brand,
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
        packages: [{
          product_id: product.product_id,
          pricing_option_id: product.pricing_options[0].pricing_option_id,
          budget: 50000,
          ...pkg,
        }],
      } as unknown as ToolArgs, ctx(version));
      const text = JSON.stringify(result);
      return { missingDuration: text.includes('duration_ms'), text };
    });

    expect((await issues('4.0', { creatives: [creative] })).missingDuration).toBe(true);
    clearSessions();
    expect((await issues('3.3', { creatives: [creative] })).missingDuration).toBe(false);
    clearSessions();
    const assigned = await issues('4.0', { creative_assignments: [{ creative_id: 'cr_component_video' }] }, true);
    expect(assigned.missingDuration, assigned.text).toBe(false);
    expect(assigned.text).not.toContain('CREATIVE_NOT_FOUND');
  });
});
