/**
 * Season loader budgets: a world's build cost is worked out from the validated
 * reference data and refused before the engine generates any traffic, and a
 * season survives a JSON round trip unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  ADSERVER_SEASON,
  ADSERVER_US_SEASON,
  CONTENT_SEASON,
  EngineError,
  revisionDraws,
  trafficFor,
  type SeasonSeed,
} from '../../src/training-agent/inventory-sim/engine/index.js';
import {
  MAX_WORLD_CELL_DAYS,
  MAX_WORLD_EVENT_CELL_SCANS,
  MAX_WORLD_INSTALLMENT_PLACEMENT_SCANS,
  MAX_WORLD_PRODUCT_CELL_CHECKS,
  MAX_WORLD_REVISION_DRAWS,
  WORLD_BUILD_BUDGET,
  parseSeasonSeed,
  seasonCellDays,
  seasonEventCellScans,
  seasonFingerprint,
  seasonInstallmentPlacementScans,
  seasonProductCellChecks,
  seasonWork,
} from '../../src/training-agent/inventory-sim/season-file.js';

vi.mock('../../src/training-agent/inventory-sim/engine/index.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/training-agent/inventory-sim/engine/index.js')>();
  return { ...actual, trafficFor: vi.fn(actual.trafficFor) };
});

const MINIMAL_YAML = `
seed_id: tiny
rng_seed: tiny-v1
start_date: 2027-01-01
days: 30
currency: USD
regions:
  - { region_id: r1, country: US, name: Region one, share: 1 }
audience_profiles:
  - { profile_id: p1, name: Profile one, share: 1 }
segments: []
properties:
  - { property_id: site, name: Site, domain: site.example }
placements:
  - placement_id: banner
    name: Banner
    channel: display
    property_ids: [site]
    formats: [display_300x250]
    base_daily_impressions: 10000
    floor_cpm: 2
    rates: { viewability: 0.6, click_rate: 0.01, completion_rate: 0, conversion_rate: 0.02 }
    reporting_lag_days: 0
products:
  - product_id: banner_open
    name: Banner
    description: Open auction banner
    delivery_type: non_guaranteed
    placement_ids: [banner]
traffic:
  weekday_shape: [1, 1, 1, 1, 1, 1, 1]
forecast_error:
  channel_sigma: { display: 0.05, podcast: 0.05 }
  ar1_phi: 0.5
  lead_time_tau_days: 14
  lead_time_horizon_days: 60
  log_clip: 0.6931471805599453
  cell_kappa: 0.5
  cell_min_impressions: 100
`;

/* eslint-disable @typescript-eslint/no-explicit-any */
const minimal = (): any => parseYaml(MINIMAL_YAML);

function refusal(fn: () => unknown): string {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  expect((caught as EngineError).code).toBe('INVALID_SEED');
  return (caught as EngineError).message;
}

function twoMoreRegions(seed: any): void {
  seed.regions = [
    { region_id: 'r1', country: 'US', name: 'Region one', share: 0.5 },
    { region_id: 'r2', country: 'US', name: 'Region two', share: 0.25 },
    { region_id: 'r3', country: 'US', name: 'Region three', share: 0.25 },
  ];
}

function withPodcast(seed: any): void {
  seed.placements.push({
    placement_id: 'pod',
    name: 'Pod',
    channel: 'podcast',
    property_ids: ['site'],
    formats: ['audio_30s'],
    floor_cpm: 18,
    rates: { viewability: 0.9, click_rate: 0.001, completion_rate: 0.8, conversion_rate: 0.01 },
    reporting_lag_days: 1,
  });
  seed.collections = [
    {
      collection_id: 'show',
      name: 'Show',
      channel: 'podcast',
      property_id: 'site',
      placement_id: 'pod',
      first_date: '2027-01-01',
      cadence_days: 7,
      count: 3,
      expected_audience: 1000,
      audience_sigma: 0.1,
    },
  ];
  seed.products.push({
    product_id: 'pod_sponsorship',
    name: 'Pod',
    description: 'Podcast sponsorship',
    delivery_type: 'non_guaranteed',
    placement_ids: ['pod'],
    collection_ids: ['show'],
  });
}

beforeEach(() => {
  vi.mocked(trafficFor).mockClear();
});

describe('season JSON round trip', () => {
  it.each([
    ['ADSERVER_SEASON', ADSERVER_SEASON],
    ['CONTENT_SEASON', CONTENT_SEASON],
    ['ADSERVER_US_SEASON', ADSERVER_US_SEASON],
  ] as Array<[string, SeasonSeed]>)('keeps %s unchanged through JSON text and a reparse', (_name, season) => {
    const reparsed = parseSeasonSeed(JSON.parse(JSON.stringify(season)), 'round-trip');
    expect(seasonFingerprint(reparsed)).toBe(seasonFingerprint(season));
  });
});

describe('season work estimates', () => {
  it('counts cell-days as days x placement slots x regions x profiles', () => {
    const seed = minimal();
    expect(seasonCellDays(seed)).toBe(30);
    twoMoreRegions(seed);
    expect(seasonCellDays(seed)).toBe(90);
    withPodcast(seed);
    // Banner: 30 days on 1 property; podcast: 3 installments, each with traffic over its 30-day audience curve.
    expect(seasonCellDays(seed)).toBe(30 * 4 * 3 * 1);
  });

  it('counts revision draws as the engine budget does', () => {
    const seed = minimal();
    expect(revisionDraws(seed)).toBe(1 * (30 + 60) * 61);
    seed.days = 1100;
    seed.forecast_error.lead_time_horizon_days = 366;
    for (let i = 0; i < 40; i++) {
      seed.properties.push({ property_id: `extra_${i}`, name: `Extra ${i}`, domain: `extra-${i}.example` });
    }
    expect(revisionDraws(seed)).toBe(41 * (1100 + 366) * 367);
  });

  it('counts product-cell checks, event-cell scans and installment-placement scans', () => {
    const seed = minimal();
    twoMoreRegions(seed);
    seed.products.push({ ...seed.products[0], product_id: 'banner_two' });
    seed.events = [
      { type: 'traffic_multiplier', event_id: 'a', description: 'a', start_date: '2027-01-05', end_date: '2027-01-06', multiplier: 2 },
      { type: 'traffic_multiplier', event_id: 'b', description: 'b', start_date: '2027-01-07', end_date: '2027-01-08', multiplier: 2 },
    ];
    expect(seasonProductCellChecks(seed)).toBe(2 * 3);
    expect(seasonEventCellScans(seed)).toBe(2 * 90);
    expect(seasonInstallmentPlacementScans(seed)).toBe(0);
    withPodcast(seed);
    expect(seasonInstallmentPlacementScans(seed)).toBe(3 * 1);
  });

  it('groups every estimate in seasonWork', () => {
    const seed = minimal();
    expect(seasonWork(seed)).toEqual({
      cellDays: 30,
      revisionDraws: 5490,
      productCellChecks: 1,
      eventCellScans: 0,
      installmentPlacementScans: 0,
    });
  });
});

describe('season build budgets', () => {
  it('builds a world over any limit when no limit is given', () => {
    const seed = minimal();
    expect(() => parseSeasonSeed(seed, 'open')).not.toThrow();
    expect(() => parseSeasonSeed(minimal(), 'open', {})).not.toThrow();
  });

  it('refuses cell-days over maxCellDays with the exact line, and accepts the limit itself', () => {
    expect(refusal(() => parseSeasonSeed(minimal(), 'cells', { maxCellDays: 29 }))).toBe(
      'Season cells is invalid:\n  the world builds 30 cell-days (30 days × 1 placement slots × 1 regions × 1 profiles); a world is limited to 29',
    );
    expect(() => parseSeasonSeed(minimal(), 'cells', { maxCellDays: 30 })).not.toThrow();
  });

  it('words the cell-days line for installments by their audience-curve days', () => {
    const seed = minimal();
    withPodcast(seed);
    expect(refusal(() => parseSeasonSeed(seed, 'curve', { maxCellDays: 119 }))).toBe(
      'Season curve is invalid:\n  the world builds 120 cell-days ((30 days × 1 placement slots + 90 installment-days) × 1 regions × 1 profiles); a world is limited to 119',
    );
    expect(() => parseSeasonSeed(seed, 'curve', { maxCellDays: 120 })).not.toThrow();
  });

  it('refuses revision draws over maxRevisionDraws with the exact line', () => {
    expect(refusal(() => parseSeasonSeed(minimal(), 'draws', { maxRevisionDraws: 5489 }))).toBe(
      'Season draws is invalid:\n  the world builds 5490 revision draws (1 publishers × (30 days + 60) × 61); a world is limited to 5489',
    );
    expect(() => parseSeasonSeed(minimal(), 'draws', { maxRevisionDraws: 5490 })).not.toThrow();
  });

  it('refuses product-cell checks over maxProductCellChecks with the exact line', () => {
    const seed = minimal();
    twoMoreRegions(seed);
    seed.products.push({ ...seed.products[0], product_id: 'banner_two' });
    expect(refusal(() => parseSeasonSeed(seed, 'checks', { maxProductCellChecks: 5 }))).toBe(
      'Season checks is invalid:\n  the world builds 6 product-cell checks (2 products × 3 cells); a world is limited to 5',
    );
    expect(() => parseSeasonSeed(seed, 'checks', { maxProductCellChecks: 6 })).not.toThrow();
  });

  it('refuses event-cell scans over maxEventCellScans with the exact line', () => {
    const seed = minimal();
    seed.events = [
      { type: 'traffic_multiplier', event_id: 'a', description: 'a', start_date: '2027-01-05', end_date: '2027-01-06', multiplier: 2 },
      { type: 'traffic_multiplier', event_id: 'b', description: 'b', start_date: '2027-01-07', end_date: '2027-01-08', multiplier: 2 },
    ];
    expect(refusal(() => parseSeasonSeed(seed, 'events', { maxEventCellScans: 59 }))).toBe(
      'Season events is invalid:\n  the world builds 60 event-cell scans (2 traffic events × 30 cell-days); a world is limited to 59',
    );
    expect(() => parseSeasonSeed(seed, 'events', { maxEventCellScans: 60 })).not.toThrow();
  });

  it('refuses installment-placement scans over maxInstallmentPlacementScans with the exact line', () => {
    const seed = minimal();
    withPodcast(seed);
    expect(refusal(() => parseSeasonSeed(seed, 'shows', { maxInstallmentPlacementScans: 2 }))).toBe(
      'Season shows is invalid:\n  the world builds 3 installment-placement scans (3 installments × 1 installment placements); a world is limited to 2',
    );
    expect(() => parseSeasonSeed(seed, 'shows', { maxInstallmentPlacementScans: 3 })).not.toThrow();
  });

  it('lists every budget line with the other reference problems, supported formats last', () => {
    const seed = minimal();
    seed.products[0].property_ids = ['nowhere'];
    expect(
      refusal(() =>
        parseSeasonSeed(seed, 'all', {
          formats: new Set(['display_728x90']),
          maxCellDays: 1,
          maxRevisionDraws: 1,
          maxProductCellChecks: 0,
        }),
      ),
    ).toBe(
      [
        'Season all is invalid:',
        '  placements[0].formats[0]: unsupported format display_300x250',
        '  products[0].property_ids[0]: unknown property nowhere',
        '  the world builds 30 cell-days (30 days × 1 placement slots × 1 regions × 1 profiles); a world is limited to 1',
        '  the world builds 5490 revision draws (1 publishers × (30 days + 60) × 61); a world is limited to 1',
        '  the world builds 1 product-cell checks (1 products × 1 cells); a world is limited to 0',
        '  supported formats: display_728x90',
      ].join('\n'),
    );
  });

  it('does not reach trafficFor when a budget refuses, and does when none does', () => {
    expect(() => parseSeasonSeed(minimal(), 'spy', { maxCellDays: 1 })).toThrow(EngineError);
    expect(trafficFor).not.toHaveBeenCalled();
    parseSeasonSeed(minimal(), 'spy', { maxCellDays: 30 });
    expect(trafficFor).toHaveBeenCalledTimes(1);
  });

  it('refuses a world far too large to build without building it', () => {
    const seed = minimal();
    seed.days = 1100;
    seed.regions = Array.from({ length: 40 }, (_, i) => ({ region_id: `r${i}`, country: 'US', name: `R${i}`, share: 1 / 40 }));
    seed.audience_profiles = Array.from({ length: 40 }, (_, i) => ({ profile_id: `p${i}`, name: `P${i}`, share: 1 / 40 }));
    const started = Date.now();
    const message = refusal(() => parseSeasonSeed(seed, 'huge', WORLD_BUILD_BUDGET));
    expect(message).toContain(`the world builds ${1100 * 40 * 40} cell-days (1100 days × 1 placement slots × 40 regions × 40 profiles); a world is limited to ${MAX_WORLD_CELL_DAYS}`);
    expect(Date.now() - started).toBeLessThan(500);
    expect(trafficFor).not.toHaveBeenCalled();
  });

  it('skips budgets it cannot work out when days are unusable, leaving the refusal to the engine', () => {
    const seed = minimal();
    seed.days = 5000;
    const message = refusal(() => parseSeasonSeed(seed, 'days', WORLD_BUILD_BUDGET));
    expect(message).toContain('days must be an integer from 1 to 1100');
    expect(message).not.toContain('the world builds');
  });
});

describe('shipped seasons against the world caps', () => {
  it.each([
    ['ADSERVER_SEASON', ADSERVER_SEASON],
    ['CONTENT_SEASON', CONTENT_SEASON],
    ['ADSERVER_US_SEASON', ADSERVER_US_SEASON],
  ] as Array<[string, SeasonSeed]>)('keeps %s under every cap', (_name, season) => {
    const work = seasonWork(season);
    expect(work.cellDays).toBeLessThanOrEqual(MAX_WORLD_CELL_DAYS / 8);
    expect(work.revisionDraws).toBeLessThanOrEqual(MAX_WORLD_REVISION_DRAWS);
    expect(work.productCellChecks).toBeLessThanOrEqual(MAX_WORLD_PRODUCT_CELL_CHECKS);
    expect(work.eventCellScans).toBeLessThanOrEqual(MAX_WORLD_EVENT_CELL_SCANS);
    expect(work.installmentPlacementScans).toBeLessThanOrEqual(MAX_WORLD_INSTALLMENT_PLACEMENT_SCANS);
    expect(() => parseSeasonSeed(JSON.parse(JSON.stringify(season)), 'shipped', WORLD_BUILD_BUDGET)).not.toThrow();
  });

  it('names the caps in the budget options', () => {
    expect(WORLD_BUILD_BUDGET).toEqual({
      maxCellDays: MAX_WORLD_CELL_DAYS,
      maxRevisionDraws: MAX_WORLD_REVISION_DRAWS,
      maxProductCellChecks: MAX_WORLD_PRODUCT_CELL_CHECKS,
      maxEventCellScans: MAX_WORLD_EVENT_CELL_SCANS,
      maxInstallmentPlacementScans: MAX_WORLD_INSTALLMENT_PLACEMENT_SCANS,
    });
    expect(MAX_WORLD_CELL_DAYS).toBe(1_000_000);
    expect(MAX_WORLD_REVISION_DRAWS).toBe(2_000_000);
  });
});
