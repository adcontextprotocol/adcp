/**
 * The `sandbox_world` controller scenario and the caller's stored world: how a
 * world is accepted, kept in the caller's sandbox session, found again as the
 * effective season of a market, and refused when it does not fit.
 */
import fs from 'node:fs';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { AdcpError } from '@adcp/sdk/server';
import { flushDirtySessions, getSession, runWithSessionContext, stopSessionCleanup } from '../../src/training-agent/state.js';
import { loadSandbox, sandboxSessionKey } from '../../src/training-agent/account-sandbox.js';
import { ADSERVER_SEASON, ADSERVER_US_SEASON, CONTENT_SEASON, ENGINE_VERSION, type SeasonSeed } from '../../src/training-agent/inventory-sim/engine/index.js';
import { advanceMarket, openMarket, withCallerMarkets } from '../../src/training-agent/inventory-sim/market-store.js';
import { handleSandboxClock } from '../../src/training-agent/inventory-sim/sandbox-clock.js';
import { handleSimulationTruth } from '../../src/training-agent/inventory-sim/truth-scenario.js';
import { parseSeasonSeed, seasonFingerprint } from '../../src/training-agent/inventory-sim/season-file.js';
import {
  MAX_SANDBOX_WORLD_BYTES,
  SANDBOX_WORLD_SCENARIO,
  clearWorldCacheForTesting,
  effectiveSeed,
  effectiveSeedIn,
  handleSandboxWorld,
  readWorld,
  resetWorld,
  type WorldDocument,
} from '../../src/training-agent/inventory-sim/sandbox-world.js';

vi.mock('../../src/training-agent/inventory-sim/season-file.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/training-agent/inventory-sim/season-file.js')>();
  return { ...actual, parseSeasonSeed: vi.fn(actual.parseSeasonSeed) };
});

type Json = Record<string, unknown>;

const ADSERVER = 'inventory-adserver';
const CONTENT = 'inventory-content';
const ADSERVER_US = 'adserver-us';
const NEUTRAL_CORRUPT = 'This sandbox market cannot be loaded. Call reset_state.';

const small = (): Json => parseYaml(fs.readFileSync(new URL('../fixtures/inventory-sim/small-season.yaml', import.meta.url), 'utf8'), { schema: 'core' }) as Json;
const plain = (seed: SeasonSeed): Json => JSON.parse(JSON.stringify(seed)) as Json;
const reply = (value: unknown): Json => value as Json;
const worldOf = (value: unknown): Json => reply(reply(value).sandbox_world);

let counter = 0;
/** A per-run demo credential: its principal is its own. */
const demoPrincipal = (): string => `static:demo:demo-apostra-sim-run${++counter}-${(counter * 7919).toString(16).padStart(6, '0')}-v1`;

const unused = async (): Promise<string | undefined> => undefined;
const used = (reason: string) => async (): Promise<string | undefined> => reason;

/** One `sandbox_world` request as the router serves it: a market request of the caller. */
function call(tenantId: string, tenantSeed: SeasonSeed, principal: string | undefined, params: Json, usedReason = unused): Promise<Json> {
  return runWithSessionContext(() => withCallerMarkets(principal, () => handleSandboxWorld(params, { tenantId, seed: tenantSeed }, principal, usedReason)));
}

const put = (principal: string | undefined, season: unknown, tenantId = ADSERVER, tenantSeed: SeasonSeed = ADSERVER_SEASON, usedReason = unused) =>
  call(tenantId, tenantSeed, principal, { operation: 'put', season }, usedReason);
const get = (principal: string | undefined, tenantId = ADSERVER, tenantSeed: SeasonSeed = ADSERVER_SEASON) =>
  call(tenantId, tenantSeed, principal, { operation: 'get' });

const parseCalls = () => vi.mocked(parseSeasonSeed).mock.calls.length;

async function expectCorrupt(run: () => unknown): Promise<void> {
  let thrown: unknown;
  try {
    await run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(AdcpError);
  expect((thrown as AdcpError).code).toBe('INVALID_STATE');
  expect((thrown as AdcpError).message).toContain(NEUTRAL_CORRUPT);
}

/** Edit the stored world document of a caller, as a corrupted store would. */
async function tamper(principal: string, tenantId: string, edit: (doc: WorldDocument) => void): Promise<void> {
  await runWithSessionContext(async () => {
    const { session } = await loadSandbox(principal);
    const doc = readWorld(session, tenantId, principal);
    expect(doc).toBeDefined();
    edit(doc!);
    await flushDirtySessions();
  });
}

beforeEach(() => {
  clearWorldCacheForTesting();
  vi.mocked(parseSeasonSeed).mockClear();
});
afterAll(() => stopSessionCleanup());

describe('the effective season', () => {
  it('is the tenant seed object itself when the caller has no world', async () => {
    const principal = demoPrincipal();
    await runWithSessionContext(async () => {
      const { session } = await loadSandbox(principal);
      expect(effectiveSeedIn(session, ADSERVER, principal, ADSERVER_SEASON)).toBe(ADSERVER_SEASON);
      expect(await effectiveSeed(ADSERVER, principal, ADSERVER_SEASON)).toBe(ADSERVER_SEASON);
      expect(await effectiveSeed(CONTENT, undefined, CONTENT_SEASON)).toBe(CONTENT_SEASON);
    });
    expect(parseCalls()).toBe(0);
  });

  it('is the stored world, with the fingerprint put returned, and the same object on the next call', async () => {
    const principal = demoPrincipal();
    const stored = worldOf(await put(principal, small()));
    expect(stored.uploaded).toBe(true);
    await runWithSessionContext(async () => {
      const { session } = await loadSandbox(principal);
      const first = effectiveSeedIn(session, ADSERVER, principal, ADSERVER_SEASON);
      expect(first).not.toBe(ADSERVER_SEASON);
      expect(first.seed_id).toBe('small-season');
      expect(seasonFingerprint(first)).toBe(stored.season_fingerprint);
      expect(effectiveSeedIn(session, ADSERVER, principal, ADSERVER_SEASON)).toBe(first);
      expect(await effectiveSeed(ADSERVER, principal, ADSERVER_SEASON)).toBe(first);
    });
  });

  it('is only the caller\'s own: another credential and another tenant keep the tenant seed', async () => {
    const owner = demoPrincipal();
    const other = demoPrincipal();
    await put(owner, small());
    await runWithSessionContext(async () => {
      expect((await effectiveSeed(ADSERVER, owner, ADSERVER_SEASON)).seed_id).toBe('small-season');
      expect(await effectiveSeed(ADSERVER, other, ADSERVER_SEASON)).toBe(ADSERVER_SEASON);
      expect(await effectiveSeed(ADSERVER_US, owner, ADSERVER_US_SEASON)).toBe(ADSERVER_US_SEASON);
    });
  });

  it('re-parses the stored season after the cache loses it, to an equal season', async () => {
    const principal = demoPrincipal();
    const stored = worldOf(await put(principal, small()));
    const before = parseCalls();
    clearWorldCacheForTesting();
    await runWithSessionContext(async () => {
      const seed = await effectiveSeed(ADSERVER, principal, ADSERVER_SEASON);
      expect(seasonFingerprint(seed)).toBe(stored.season_fingerprint);
      expect(await effectiveSeed(ADSERVER, principal, ADSERVER_SEASON)).toBe(seed);
    });
    expect(parseCalls()).toBe(before + 1);
  });

  it('does not trust a warm cache over a stored season that changed', async () => {
    const principal = demoPrincipal();
    await put(principal, small());
    await runWithSessionContext(async () => {
      expect((await effectiveSeed(ADSERVER, principal, ADSERVER_SEASON)).seed_id).toBe('small-season');
    });
    await tamper(principal, ADSERVER, doc => {
      (doc.season as Json).currency = 'EUR';
    });
    await runWithSessionContext(() => expectCorrupt(() => effectiveSeed(ADSERVER, principal, ADSERVER_SEASON)));
  });

  it('refuses a stored fingerprint that is not the stored season\'s, cold or warm, with a neutral message', async () => {
    const principal = demoPrincipal();
    await put(principal, small());
    await tamper(principal, ADSERVER, doc => {
      doc.season_fingerprint = 'sha256:0000';
    });
    await runWithSessionContext(() => expectCorrupt(() => effectiveSeed(ADSERVER, principal, ADSERVER_SEASON)));
    clearWorldCacheForTesting();
    await runWithSessionContext(() => expectCorrupt(() => effectiveSeed(ADSERVER, principal, ADSERVER_SEASON)));
  });

  it('refuses a stored season the validator no longer accepts, and one that is not an object', async () => {
    const principal = demoPrincipal();
    await put(principal, small());
    await tamper(principal, ADSERVER, doc => {
      doc.season = 'not a season' as unknown as Json;
    });
    await runWithSessionContext(() => expectCorrupt(() => effectiveSeed(ADSERVER, principal, ADSERVER_SEASON)));
  });

  it('does not reuse a cached world on another tenant it does not fit', async () => {
    const principal = demoPrincipal();
    const stored = worldOf(await put(principal, small(), ADSERVER, ADSERVER_SEASON));
    await runWithSessionContext(async () => {
      const { session } = await loadSandbox(principal);
      expect((await effectiveSeed(ADSERVER, principal, ADSERVER_SEASON)).seed_id).toBe('small-season');
      // The same stored world, copied under the content tenant's key.
      const doc = readWorld(session, ADSERVER, principal)!;
      session.principalConfigurations.set(`inventory_world\u001f${CONTENT}\u001f${principal}`, structuredClone(doc));
      expect(doc.season_fingerprint).toBe(stored.season_fingerprint);
      await flushDirtySessions();
    });
    await runWithSessionContext(() => expectCorrupt(() => effectiveSeed(CONTENT, principal, CONTENT_SEASON)));
  });

  it('keeps the four most recently used worlds and reloads an evicted one to an equal season', async () => {
    const principals = Array.from({ length: 5 }, demoPrincipal);
    const fingerprints: string[] = [];
    for (const [i, principal] of principals.entries()) {
      const season = small();
      season.seed_id = `world-${i}`;
      fingerprints.push(worldOf(await put(principal, season)).season_fingerprint as string);
    }
    let before = parseCalls();
    await runWithSessionContext(async () => {
      for (const principal of principals.slice(1)) await effectiveSeed(ADSERVER, principal, ADSERVER_SEASON);
    });
    expect(parseCalls()).toBe(before);
    before = parseCalls();
    await runWithSessionContext(async () => {
      const reloaded = await effectiveSeed(ADSERVER, principals[0], ADSERVER_SEASON);
      expect(seasonFingerprint(reloaded)).toBe(fingerprints[0]);
    });
    expect(parseCalls()).toBe(before + 1);
  });

  it('is what a market opens on and advances on', async () => {
    const principal = demoPrincipal();
    const stored = worldOf(await put(principal, small()));
    await runWithSessionContext(async () => {
      const open = await openMarket(ADSERVER, ADSERVER_SEASON, principal);
      expect(open.seed.seed_id).toBe('small-season');
      expect(open.doc.seed_id).toBe('small-season');
      expect(open.doc.season_fingerprint).toBe(stored.season_fingerprint);
      expect(open.sim.seed).toBe(open.seed);
      open.save();
      await flushDirtySessions();
    });
    await runWithSessionContext(async () => {
      const plainOpen = await openMarket(ADSERVER, ADSERVER_SEASON, demoPrincipal());
      expect(plainOpen.seed).toBe(ADSERVER_SEASON);
      expect(await advanceMarket(ADSERVER, ADSERVER_SEASON, principal)).toBe(0);
    });
  });
});

describe('clock provenance and truth follow the effective season', () => {
  const ctx = (principal: string) => ({ mode: 'open' as const, principal });

  it('reports the world on every clock operation and in the truth', async () => {
    const principal = demoPrincipal();
    const stored = worldOf(await put(principal, small()));
    const clock = await runWithSessionContext(() => withCallerMarkets(principal, () =>
      handleSandboxClock({ operation: 'get' }, ctx(principal), { tenantId: ADSERVER, seed: ADSERVER_SEASON }, unused)));
    expect(reply(clock.simulated)).toMatchObject({ seed_id: 'small-season', season_fingerprint: stored.season_fingerprint, engine_version: ENGINE_VERSION });
    const truth = await runWithSessionContext(() => withCallerMarkets(principal, () =>
      handleSimulationTruth({}, { tenantId: ADSERVER, seed: ADSERVER_SEASON }, principal)));
    expect(truth).toMatchObject({ success: true, seed_id: 'small-season', season_fingerprint: stored.season_fingerprint, engine_version: ENGINE_VERSION });
  });

  it('refuses a bad clock operation without resolving the world', async () => {
    const principal = demoPrincipal();
    await put(principal, small());
    await tamper(principal, ADSERVER, doc => {
      doc.season_fingerprint = 'sha256:0000';
    });
    const clock = await runWithSessionContext(() => withCallerMarkets(principal, () =>
      handleSandboxClock({ operation: 'rewind' }, ctx(principal), { tenantId: ADSERVER, seed: ADSERVER_SEASON }, unused)));
    expect(clock).toEqual({ success: false, error: 'INVALID_PARAMS', error_detail: 'sandbox_clock requires params.operation: get, start or advance_time' });
  });

  it('reports the tenant season when the caller has no world', async () => {
    const principal = demoPrincipal();
    const clock = await runWithSessionContext(() => withCallerMarkets(principal, () =>
      handleSandboxClock({ operation: 'get' }, ctx(principal), { tenantId: ADSERVER, seed: ADSERVER_SEASON }, unused)));
    expect(reply(clock.simulated)).toMatchObject({ seed_id: ADSERVER_SEASON.seed_id, season_fingerprint: seasonFingerprint(ADSERVER_SEASON) });
    const truth = await runWithSessionContext(() => handleSimulationTruth({}, { tenantId: ADSERVER, seed: ADSERVER_SEASON }, principal));
    expect(truth).toMatchObject({ seed_id: ADSERVER_SEASON.seed_id, season_fingerprint: seasonFingerprint(ADSERVER_SEASON) });
  });
});

describe('sandbox_world get', () => {
  it('names the tenant\'s own season, uploaded false and no season, when nothing is uploaded', async () => {
    const principal = demoPrincipal();
    const result = await get(principal);
    expect(result).toMatchObject({ success: true });
    expect(result.sandbox_world).toEqual({
      seed_id: ADSERVER_SEASON.seed_id,
      season_fingerprint: seasonFingerprint(ADSERVER_SEASON),
      engine_version: ENGINE_VERSION,
      uploaded: false,
    });
    expect(typeof result.message).toBe('string');
  });

  it('returns the uploaded season with uploaded true', async () => {
    const principal = demoPrincipal();
    const stored = worldOf(await put(principal, small()));
    const result = await get(principal);
    expect(result.success).toBe(true);
    const world = worldOf(result);
    expect(world).toMatchObject({ seed_id: 'small-season', season_fingerprint: stored.season_fingerprint, engine_version: ENGINE_VERSION, uploaded: true });
    expect(world.season).toEqual(small());
  });

  it('is open to the shared credential and to a caller with no credential', async () => {
    for (const principal of ['static:public', 'static:primary', 'static:public:shared', 'anonymous', undefined]) {
      const result = await get(principal);
      expect(result.success).toBe(true);
      expect(worldOf(result).uploaded).toBe(false);
    }
  });

  it('refuses a param get does not take', async () => {
    expect(await call(ADSERVER, ADSERVER_SEASON, demoPrincipal(), { operation: 'get', season: {} })).toEqual({
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: 'params.season is not a param of the get operation; it takes operation',
    });
  });
});

describe('sandbox_world put: params and checks', () => {
  const failure = (error: string, detail: string) => ({ success: false, error, error_detail: detail });

  it('requires an operation of put or get', async () => {
    const principal = demoPrincipal();
    for (const params of [{}, { operation: 'clear' }, { operation: 3 }]) {
      expect(await call(ADSERVER, ADSERVER_SEASON, principal, params)).toEqual(
        failure('INVALID_PARAMS', 'sandbox_world requires params.operation: put or get'),
      );
    }
  });

  it('refuses a param put does not take', async () => {
    expect(await call(ADSERVER, ADSERVER_SEASON, demoPrincipal(), { operation: 'put', season: small(), seed_id: 'x' })).toEqual(
      failure('INVALID_PARAMS', 'params.seed_id is not a param of the put operation; it takes operation, season'),
    );
  });

  it('requires a season that is a plain object', async () => {
    const principal = demoPrincipal();
    for (const season of [undefined, null, 'a season', 7, ['a'], true]) {
      expect(await put(principal, season)).toEqual(
        failure('INVALID_PARAMS', 'put requires params.season, a season (SeasonSeed) as a JSON object'),
      );
    }
  });

  it('lists every problem of an invalid season under the Season ... is invalid header', async () => {
    const season = small();
    season.currency = 'usd';
    const result = await put(demoPrincipal(), season);
    expect(result.success).toBe(false);
    expect(result.error).toBe('INVALID_PARAMS');
    expect(result.error_detail).toBe('Season params.season is invalid:\n  currency: must be a three-letter upper-case currency code such as USD');
  });

  it('keeps at most 50 problem lines and counts the rest', async () => {
    const season = small();
    for (let i = 0; i < 60; i += 1) season[`extra_${String(i).padStart(2, '0')}`] = 1;
    const result = await put(demoPrincipal(), season);
    const lines = String(result.error_detail).split('\n');
    expect(lines[0]).toBe('Season params.season is invalid:');
    expect(lines).toHaveLength(1 + 50 + 1);
    expect(lines[1]).toBe('  extra_00: unrecognized key');
    expect(lines[51]).toBe('  ...and 10 more');
  });

  it('prints every problem when there are exactly 50', async () => {
    const season = small();
    for (let i = 0; i < 50; i += 1) season[`extra_${String(i).padStart(2, '0')}`] = 1;
    const lines = String((await put(demoPrincipal(), season)).error_detail).split('\n');
    expect(lines).toHaveLength(1 + 50);
    expect(lines.at(-1)).toBe('  extra_49: unrecognized key');
  });

  it('refuses the build budget inside the same list', async () => {
    const season = small();
    season.days = 1100;
    season.regions = Array.from({ length: 40 }, (_, i) => ({ region_id: `r${i}`, country: 'US', name: `Region ${i}`, share: 1 }));
    season.properties = Array.from({ length: 12 }, (_, i) => ({ property_id: `site_${i}`, name: `Site ${i}`, domain: `site-${i}.example` }));
    (season.placements as Json[])[0].property_ids = (season.properties as Json[]).map(property => property.property_id);
    const result = await put(demoPrincipal(), season);
    expect(result.error).toBe('INVALID_PARAMS');
    expect(String(result.error_detail)).toMatch(/^Season params\.season is invalid:\n {2}the world builds \d+ cell-days/);
  });

  describe('size cap', () => {
    function padded(bytes: number, filler: string): Json {
      const season = small();
      const product = (season.products as Json[])[0];
      product.description = '';
      const base = Buffer.byteLength(JSON.stringify(season), 'utf8');
      const width = Buffer.byteLength(filler, 'utf8');
      const count = Math.floor((bytes - base) / width);
      product.description = filler.repeat(count);
      const rest = bytes - Buffer.byteLength(JSON.stringify(season), 'utf8');
      product.description += 'a'.repeat(rest);
      expect(Buffer.byteLength(JSON.stringify(season), 'utf8')).toBe(bytes);
      return season;
    }

    it('is 262144 bytes', () => {
      expect(MAX_SANDBOX_WORLD_BYTES).toBe(262_144);
    });

    it('passes a season of exactly the cap on to validation', async () => {
      const result = await put(demoPrincipal(), padded(MAX_SANDBOX_WORLD_BYTES, 'a'));
      expect(result).toMatchObject({ success: true });
    });

    it('refuses a season one byte over the cap before validating it', async () => {
      const season = padded(MAX_SANDBOX_WORLD_BYTES + 1, 'a');
      season.currency = 'usd';
      const before = parseCalls();
      expect(await put(demoPrincipal(), season)).toEqual(
        failure('INVALID_PARAMS', 'params.season is 262145 bytes; a world is limited to 262144 bytes'),
      );
      expect(parseCalls()).toBe(before);
    });

    it('counts UTF-8 bytes, not characters', async () => {
      const season = padded(MAX_SANDBOX_WORLD_BYTES + 1, 'é');
      expect(JSON.stringify(season).length).toBeLessThan(MAX_SANDBOX_WORLD_BYTES);
      expect(await put(demoPrincipal(), season)).toEqual(
        failure('INVALID_PARAMS', 'params.season is 262145 bytes; a world is limited to 262144 bytes'),
      );
      expect(await put(demoPrincipal(), padded(MAX_SANDBOX_WORLD_BYTES, 'é'))).toMatchObject({ success: true });
    });
  });
});

describe('tenant fit', () => {
  it('refuses a channel the tenant does not serve', async () => {
    const season = small();
    (season.placements as Json[])[0].channel = 'podcast';
    const result = await put(demoPrincipal(), season);
    expect(result.error).toBe('INVALID_PARAMS');
    expect(String(result.error_detail)).toBe('Season params.season is invalid:\n  placements[0].channel: podcast is not a channel this tenant serves; it serves display, olv');
    expect(String(result.error_detail)).toContain('placements[0].channel: podcast is not a channel this tenant serves; it serves display, olv');
  });

  it('lists every fit problem and counts the ones past 50', async () => {
    const season = small();
    const placement = (season.placements as Json[])[0];
    season.placements = Array.from({ length: 60 }, (_, i) => ({ ...placement, placement_id: `pod_${i}`, channel: 'podcast' }));
    const lines = String((await put(demoPrincipal(), season)).error_detail).split('\n');
    expect(lines[0]).toBe('Season params.season is invalid:');
    expect(lines).toHaveLength(1 + 50 + 1);
    expect(lines[1]).toContain('placements[0].channel: podcast is not a channel this tenant serves');
    expect(lines[50]).toContain('placements[49].channel');
    expect(lines[51]).toBe('  ...and 10 more');
  });

  it('refuses a world that does not fit the tenant before it builds any traffic', async () => {
    const season = small();
    (season.placements as Json[])[0].channel = 'podcast';
    const before = parseCalls();
    const result = await put(demoPrincipal(), season);
    expect(result.error).toBe('INVALID_PARAMS');
    expect(parseCalls()).toBe(before);
  });

  it('refuses a format outside the tenant\'s, with the formats it supports', async () => {
    const season = small();
    (season.placements as Json[])[0].formats = ['audio_spot'];
    const result = await put(demoPrincipal(), season);
    expect(result.error).toBe('INVALID_PARAMS');
    expect(String(result.error_detail)).toContain('placements[0].formats[0]: unsupported format audio_spot');
    expect(String(result.error_detail)).toContain('supported formats: display_300x250, display_728x90, display_image, video_30s, video_preroll');
  });

  it('refuses formats the tenant does not declare even when the catalogue knows them', async () => {
    const season = small();
    (season.placements as Json[])[0].formats = ['video_preroll'];
    const result = await put(demoPrincipal(), season, ADSERVER_US, ADSERVER_US_SEASON);
    expect(String(result.error_detail)).toContain('placements[0].formats[0]: unsupported format video_preroll');
    expect(String(result.error_detail)).toContain('supported formats: display_300x250');
  });

  it('refuses a delivery type the tenant does not sell', async () => {
    const season = plain(CONTENT_SEASON);
    (season.products as Json[])[0].delivery_type = 'non_guaranteed';
    const result = await put(demoPrincipal(), season, CONTENT, CONTENT_SEASON);
    expect(result.error).toBe('INVALID_PARAMS');
    expect(String(result.error_detail)).toContain('products[0].delivery_type: non_guaranteed is not a delivery type this tenant sells; it sells guaranteed');
  });

  it('accepts a world that fits: its own shipped season on each tenant, and the small season on the ad servers', async () => {
    expect(await put(demoPrincipal(), plain(ADSERVER_SEASON))).toMatchObject({ success: true });
    expect(await put(demoPrincipal(), plain(ADSERVER_US_SEASON), ADSERVER_US, ADSERVER_US_SEASON)).toMatchObject({ success: true });
    expect(await put(demoPrincipal(), plain(CONTENT_SEASON), CONTENT, CONTENT_SEASON)).toMatchObject({ success: true });
    expect(await put(demoPrincipal(), small(), ADSERVER_US, ADSERVER_US_SEASON)).toMatchObject({ success: true });
  });

  it('stores nothing for a refused world', async () => {
    const principal = demoPrincipal();
    const season = small();
    (season.placements as Json[])[0].channel = 'podcast';
    await put(principal, season);
    await runWithSessionContext(async () => {
      const { session } = await loadSandbox(principal);
      expect(readWorld(session, ADSERVER, principal)).toBeUndefined();
    });
  });
});

describe('put: store, no-op retry and the unused-sandbox rule', () => {
  it('stores the world and replies with its identity', async () => {
    const principal = demoPrincipal();
    const result = await put(principal, small());
    expect(result.success).toBe(true);
    const world = worldOf(result);
    expect(world).toEqual({
      seed_id: 'small-season',
      season_fingerprint: world.season_fingerprint,
      engine_version: ENGINE_VERSION,
      uploaded: true,
    });
    expect(String(world.season_fingerprint)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.message).toBe(`World small-season is in force on ${ADSERVER} until reset_state`);
    await runWithSessionContext(async () => {
      const { session } = await loadSandbox(principal);
      const doc = readWorld(session, ADSERVER, principal)!;
      expect(doc.seed_id).toBe('small-season');
      expect(doc.season_fingerprint).toBe(world.season_fingerprint);
      expect(doc.season).toEqual(small());
      const keys = [...session.principalConfigurations.keys()].filter(key => key.startsWith('inventory_world'));
      expect(keys).toEqual([`inventory_world\u001f${ADSERVER}\u001f${principal}`]);
    });
  });

  it('persists a world when the first put is the tenant\'s own shipped season', async () => {
    const principal = demoPrincipal();
    const result = await put(principal, plain(ADSERVER_SEASON));
    expect(worldOf(result)).toMatchObject({ seed_id: ADSERVER_SEASON.seed_id, season_fingerprint: seasonFingerprint(ADSERVER_SEASON), uploaded: true });
    expect(result.message).toBe(`World ${ADSERVER_SEASON.seed_id} is in force on ${ADSERVER} until reset_state`);
    expect(worldOf(await get(principal)).uploaded).toBe(true);
    await runWithSessionContext(async () => {
      const { session } = await loadSandbox(principal);
      expect(readWorld(session, ADSERVER, principal)).toBeDefined();
    });
  });

  it('answers the same world again as a no-op, without parsing it and even once the sandbox is used', async () => {
    const principal = demoPrincipal();
    const first = await put(principal, small());
    const before = parseCalls();
    const reordered = Object.fromEntries(Object.entries(small()).reverse());
    const again = await put(principal, reordered, ADSERVER, ADSERVER_SEASON, used('the clock is already pinned at 2026-12-01T00:00:00.000Z'));
    expect(again.success).toBe(true);
    expect(worldOf(again)).toEqual(worldOf(first));
    expect(again.message).toBe(`World small-season is already in force on ${ADSERVER}`);
    expect(parseCalls()).toBe(before);
  });

  it('does not call a retry of a world that is not stored a no-op', async () => {
    const principal = demoPrincipal();
    const result = await put(principal, small(), ADSERVER, ADSERVER_SEASON, used('the clock is already pinned at 2026-12-01T00:00:00.000Z'));
    expect(result).toEqual({
      success: false,
      error: 'INVALID_TRANSITION',
      error_detail: 'put sets the world of an unused sandbox only: the clock is already pinned at 2026-12-01T00:00:00.000Z. Call reset_state on an inventory tenant, then put.',
    });
    await runWithSessionContext(async () => {
      const { session } = await loadSandbox(principal);
      expect(readWorld(session, ADSERVER, principal)).toBeUndefined();
    });
  });

  it('refuses a different world once the sandbox is used, and keeps the one in force', async () => {
    const principal = demoPrincipal();
    await put(principal, small());
    const other = small();
    other.seed_id = 'other-season';
    const result = await put(principal, other, ADSERVER, ADSERVER_SEASON, used('ad servers hold your media buys'));
    expect(result.error).toBe('INVALID_TRANSITION');
    expect(worldOf(await get(principal)).seed_id).toBe('small-season');
  });

  it('checks the unused-sandbox rule before it parses', async () => {
    const before = parseCalls();
    const season = small();
    season.currency = 'usd';
    const result = await put(demoPrincipal(), season, ADSERVER, ADSERVER_SEASON, used('x'));
    expect(result.error).toBe('INVALID_TRANSITION');
    expect(parseCalls()).toBe(before);
  });

  it('replaces the world of a still-unused sandbox and discards this tenant\'s empty market', async () => {
    const principal = demoPrincipal();
    await put(principal, small());
    await runWithSessionContext(async () => {
      const open = await openMarket(ADSERVER, ADSERVER_SEASON, principal);
      open.save();
      await flushDirtySessions();
    });
    await runWithSessionContext(async () => {
      const { session } = await loadSandbox(principal);
      expect([...session.principalConfigurations.keys()].some(key => key.startsWith(`inventory_market\u001f${ADSERVER}`))).toBe(true);
    });
    const other = small();
    other.seed_id = 'replacement';
    const result = await put(principal, other);
    expect(result.success).toBe(true);
    expect(worldOf(await get(principal)).seed_id).toBe('replacement');
    await runWithSessionContext(async () => {
      const { session } = await loadSandbox(principal);
      expect([...session.principalConfigurations.keys()].some(key => key.startsWith(`inventory_market\u001f${ADSERVER}`))).toBe(false);
    });
  });

  it('leaves another tenant\'s market and world alone', async () => {
    const principal = demoPrincipal();
    await put(principal, plain(CONTENT_SEASON), CONTENT, CONTENT_SEASON);
    await runWithSessionContext(async () => {
      const open = await openMarket(CONTENT, CONTENT_SEASON, principal);
      open.save();
      await flushDirtySessions();
    });
    await put(principal, small());
    await runWithSessionContext(async () => {
      const { session } = await loadSandbox(principal);
      expect(readWorld(session, CONTENT, principal)).toBeDefined();
      expect(session.principalConfigurations.has(`inventory_market\u001f${CONTENT}\u001f${principal}`)).toBe(true);
    });
  });

  it('is removed by resetWorld', async () => {
    const principal = demoPrincipal();
    await put(principal, small());
    await runWithSessionContext(async () => {
      await resetWorld(ADSERVER, principal);
      await flushDirtySessions();
    });
    expect(worldOf(await get(principal)).uploaded).toBe(false);
  });
});

describe('shared credentials', () => {
  const refusal = {
    success: false,
    error: 'INVALID_PARAMS',
    error_detail: 'sandbox_world put needs a credential of your own; the shared credential is not accepted',
  };

  it('refuses put on the public token, the operator token, the shared public sandbox and on no credential, and stores nothing', async () => {
    for (const principal of ['static:public', 'static:primary', 'static:public:shared', 'anonymous', undefined, '']) {
      expect(await put(principal, small())).toEqual(refusal);
    }
    await runWithSessionContext(async () => {
      for (const principal of ['static:public', 'static:primary', 'static:public:shared', 'anonymous']) {
        const { session } = await loadSandbox(principal);
        expect([...session.principalConfigurations.keys()].some(key => key.startsWith('inventory_world'))).toBe(false);
      }
    });
  });

  it('refuses a shared credential before it looks at the season', async () => {
    expect(await put('static:public', 'not a season')).toEqual(refusal);
  });

  it('still checks the operation and params first', async () => {
    expect((await call(ADSERVER, ADSERVER_SEASON, 'static:public', { operation: 'put', nope: 1 })).error_detail).toContain('params.nope is not a param');
  });

  it('accepts a per-run demo token', async () => {
    const principal = 'static:demo:demo-apostra-sim-20261201-a1b2c3-v1';
    expect(await put(principal, small())).toMatchObject({ success: true, sandbox_world: { uploaded: true } });
    expect(worldOf(await get(principal)).uploaded).toBe(true);
  });

  it('keeps two per-run demo tokens apart', async () => {
    const a = 'static:demo:demo-apostra-sim-runa-aaaaaa-v1';
    const b = 'static:demo:demo-apostra-sim-runb-bbbbbb-v1';
    await put(a, small());
    expect(worldOf(await get(a)).uploaded).toBe(true);
    expect(worldOf(await get(b))).toMatchObject({ uploaded: false, seed_id: ADSERVER_SEASON.seed_id });
    const other = small();
    other.seed_id = 'b-world';
    await put(b, other);
    expect(worldOf(await get(a)).seed_id).toBe('small-season');
    expect(worldOf(await get(b)).seed_id).toBe('b-world');
  });
});

describe('world builds', () => {
  it('answers a put that arrives while another world is being built with a transient conflict', async () => {
    const a = demoPrincipal();
    const b = demoPrincipal();
    const results = await Promise.allSettled([put(a, small()), put(b, small())]);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const error = rejected[0].reason as AdcpError;
    expect(error).toBeInstanceOf(AdcpError);
    expect(error.code).toBe('CONFLICT');
    expect(error.recovery).toBe('transient');
    // The build slot is free again.
    expect(await put(b, small())).toMatchObject({ success: true });
  });

  it('frees the build slot after a refused world', async () => {
    const season = small();
    season.currency = 'usd';
    expect((await put(demoPrincipal(), season)).success).toBe(false);
    expect(await put(demoPrincipal(), small())).toMatchObject({ success: true });
  });
});

describe('the session keys', () => {
  it('holds the world beside the markets in the caller\'s sandbox session, under its own key', async () => {
    const principal = demoPrincipal();
    await put(principal, small());
    const session = await runWithSessionContext(() => getSession(sandboxSessionKey(principal)));
    expect(SANDBOX_WORLD_SCENARIO).toBe('sandbox_world');
    expect(session.principalConfigurations.has(`inventory_world\u001f${ADSERVER}\u001f${principal}`)).toBe(true);
  });
});
