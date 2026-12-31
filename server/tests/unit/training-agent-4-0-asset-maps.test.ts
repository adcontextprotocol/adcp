import crypto from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  clearTaskStore,
  handleListCreatives,
  handleSyncCreatives,
  invalidateCache,
} from '../../src/training-agent/task-handlers.js';
import { assetMapsForServedRelease, manifestPathAsSent, slotAssets, withArrayAssetSlots, withUrlTypeForSchemaValidation } from '../../src/training-agent/served-asset-maps.js';
import { clearSessions, flushDirtySessions, runWithSessionContext, stopSessionCleanup } from '../../src/training-agent/state.js';
import { clearIdempotencyCache } from '../../src/training-agent/idempotency.js';
import type { ToolArgs, TrainingContext } from '../../src/training-agent/types.js';

// #9463: 4.0 removes the single-object creative asset slot value (#8477). The
// training agent accepts both forms from every caller. A caller served 4.x
// gets every asset map as arrays; a 3.x caller, or one with no served
// version, gets exactly what it got before, less the 4.0-only url_type "file".

type Result = Record<string, any>;
const THREE_X = ['3.2', '3.3', undefined];
const FOUR_X = ['4.0', '4.0-beta.1'];

const image = { asset_type: 'image', url: 'https://cdn.example/hero.png', width: 300, height: 250 };
const click = { asset_type: 'url', url_type: 'clickthrough', url: 'https://acme.example/landing' };

describe('creative asset maps at the served release', () => {
  const listing = () => ({
    creatives: [{
      creative_id: 'cr_1',
      assets: { image_main: image, landing_page_url: [click] },
      component_assets: { hero: { image_main: image } },
      localization: { variants: [{ locale_variant_id: 'fr', assets: { headline: { asset_type: 'text', content: 'Bonjour' } } }] },
    }],
  });

  it('returns the result itself for 3.x and for no served version', () => {
    for (const version of THREE_X) {
      const result = listing();
      expect(assetMapsForServedRelease(result, version)).toBe(result);
    }
  });

  it('wraps every single-object slot from 4.0 without touching the input', () => {
    for (const version of FOUR_X) {
      const result = listing();
      const projected = assetMapsForServedRelease(result, version);
      expect(projected.creatives[0].assets).toEqual({ image_main: [image], landing_page_url: [click] });
      expect(projected.creatives[0].component_assets).toEqual({ hero: { image_main: [image] } });
      expect(projected.creatives[0].localization.variants[0].assets).toEqual({ headline: [{ asset_type: 'text', content: 'Bonjour' }] });
      expect(result.creatives[0].assets.image_main).toBe(image);
    }
    const arraysOnly = { creatives: [{ assets: { image_main: [image] } }] };
    expect(assetMapsForServedRelease(arraysOnly, '4.0')).toBe(arraysOnly);
  });

  it('leaves url_type off a file URL for 3.x and keeps it from 4.0, without touching the input', () => {
    const captions = { asset_type: 'url', url: 'https://cdn.example/spot.en.vtt' };
    const typed = { ...captions, url_type: 'file' };
    const result = { creatives: [{ assets: { subtitle_file: typed, landing_page_url: [click] } }] };
    for (const version of THREE_X) {
      expect(assetMapsForServedRelease(result, version).creatives[0].assets)
        .toEqual({ subtitle_file: captions, landing_page_url: [click] });
    }
    for (const version of FOUR_X) {
      expect(assetMapsForServedRelease(result, version).creatives[0].assets)
        .toEqual({ subtitle_file: [typed], landing_page_url: [click] });
    }
    expect(result.creatives[0].assets.subtitle_file).toBe(typed);
  });

  it('validates any caller\'s manifest in the array form and reports the path it sent', () => {
    const manifest = { format_kind: 'image', assets: { image_main: image, pool: [image] }, component_assets: { hero: { logo: image } } };
    expect(withArrayAssetSlots(manifest).assets).toEqual({ image_main: [image], pool: [image] });
    expect(manifestPathAsSent(manifest, ['assets', 'image_main', 0, 'url'])).toEqual(['assets', 'image_main', 'url']);
    expect(manifestPathAsSent(manifest, ['assets', 'pool', 0, 'url'])).toEqual(['assets', 'pool', 0, 'url']);
    expect(manifestPathAsSent(manifest, ['component_assets', 'hero', 'logo', 0])).toEqual(['component_assets', 'hero', 'logo']);
    expect(manifestPathAsSent(manifest, ['format_kind'])).toEqual(['format_kind']);
  });

  it('fills url_type only in the schema-validation copy of a pre-4.0 manifest', () => {
    const untyped = { asset_type: 'url', url: 'https://acme.example/landing' };
    const manifest = { format_kind: 'image', assets: { landing_page_url: [untyped] } };
    for (const version of THREE_X) {
      expect(withUrlTypeForSchemaValidation(manifest, version).assets.landing_page_url[0]).toHaveProperty('url_type');
      expect(untyped).not.toHaveProperty('url_type');
    }
    for (const version of FOUR_X) {
      expect(withUrlTypeForSchemaValidation(manifest, version)).toBe(manifest);
    }
  });

  it('reads a slot in either form', () => {
    expect(slotAssets(image)).toEqual([image]);
    expect(slotAssets([image, click])).toEqual([image, click]);
    expect(slotAssets([image, click], true)).toEqual([]);
    expect(slotAssets([image], true)).toEqual([image]);
    expect(slotAssets(undefined)).toEqual([]);
  });
});

describe('training agent creative library across served releases', () => {
  const ACCOUNT = { brand: { domain: 'asset-maps.example' }, operator: 'asset-maps.example', sandbox: true };
  const ctx = (servedAdcpVersion?: string): TrainingContext => ({ mode: 'open', ...(servedAdcpVersion && { servedAdcpVersion }) });

  async function sync(creatives: Result[], servedAdcpVersion?: string): Promise<Result> {
    return runWithSessionContext(async () => {
      const result = await handleSyncCreatives({
        account: ACCOUNT,
        idempotency_key: `asset-maps-${crypto.randomUUID()}`,
        creatives,
      } as unknown as ToolArgs, ctx(servedAdcpVersion));
      await flushDirtySessions();
      return result as Result;
    });
  }

  async function list(servedAdcpVersion: string | undefined, filters: Result = {}): Promise<Result[]> {
    return runWithSessionContext(async () => {
      const result = await handleListCreatives({ account: ACCOUNT, filters } as unknown as ToolArgs, ctx(servedAdcpVersion)) as Result;
      expect(result.errors, JSON.stringify(result.errors)).toBeUndefined();
      return result.creatives as Result[];
    });
  }

  const creative = (creativeId: string, assets: Result) => ({ creative_id: creativeId, name: creativeId, format_kind: 'image', assets });

  beforeEach(async () => {
    await clearSessions();
    clearIdempotencyCache();
    invalidateCache();
    clearTaskStore();
  });

  afterAll(stopSessionCleanup);

  it('accepts both forms from 3.x and 4.x callers', async () => {
    for (const version of [...THREE_X, ...FOUR_X]) {
      const result = await sync([
        creative(`single_${version}`, { image_main: image }),
        creative(`array_${version}`, { image_main: [image] }),
      ], version);
      expect(result.errors, JSON.stringify(result.errors)).toBeUndefined();
      for (const row of result.creatives as Result[]) expect(row.action, JSON.stringify(row)).not.toBe('failed');
    }
  });

  it('lists a single-object slot as sent to 3.x and as a one-item array to 4.x', async () => {
    await sync([creative('single_slot', { image_main: image })], '3.3');
    for (const version of THREE_X) {
      const [row] = await list(version, { creative_ids: ['single_slot'] });
      expect(row.assets.image_main).toEqual(image);
    }
    for (const version of FOUR_X) {
      const [row] = await list(version, { creative_ids: ['single_slot'] });
      expect(row.assets.image_main).toEqual([image]);
    }
  });

  it('matches asset_types over slot arrays from 4.0, and over one-item arrays for 3.x', async () => {
    await sync([
      creative('one_item', { image_main: [image] }),
      creative('pool', { image_main: [image, { ...image, url: 'https://cdn.example/alt.png' }] }),
    ], '4.0');
    const ids = (rows: Result[]) => rows.map(row => row.creative_id).sort();
    const filters = { creative_ids: ['one_item', 'pool'], asset_types: ['image'] };
    for (const version of THREE_X) expect(ids(await list(version, filters))).toEqual(['one_item']);
    for (const version of FOUR_X) expect(ids(await list(version, filters))).toEqual(['one_item', 'pool']);
  });
});
