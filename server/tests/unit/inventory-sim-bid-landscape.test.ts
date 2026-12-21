/**
 * The bid landscape: an optional per-placement description of the competing
 * clearing prices an auction line faces. This file covers the seed side:
 * validation and the guarantee that a season without one is untouched.
 */
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ADSERVER_SEASON,
  ADSERVER_US_SEASON,
  CONTENT_SEASON,
  EngineError,
  GUIDANCE_Z,
  SeasonTraffic,
  bidLandscapeProblems,
  dailyMedian,
  normalCdf,
  priceGuidance,
  seasonHasBidLandscape,
  trafficFor,
  winRate,
  type SeasonSeed,
  type SeedBidLandscape,
} from '../../src/training-agent/inventory-sim/engine/index.js';
import { readSeasonFile } from '../../src/training-agent/inventory-sim/season-file.js';

const SHIPPED: Array<[string, SeasonSeed]> = [
  ['ADSERVER_SEASON', ADSERVER_SEASON],
  ['CONTENT_SEASON', CONTENT_SEASON],
  ['ADSERVER_US_SEASON', ADSERVER_US_SEASON],
];

const LANDSCAPE: SeedBidLandscape = { median_cpm: 2.62, sigma: 0.35, daily_sigma: 0.05 };

function withLandscape(seed: SeasonSeed, landscape: unknown, placementId?: string): SeasonSeed {
  const clone = structuredClone(seed);
  const placement = placementId ? clone.placements.find(p => p.placement_id === placementId)! : clone.placements[0];
  (placement as { bid_landscape?: unknown }).bid_landscape = landscape;
  return clone;
}

function problemsFor(overrides: Partial<Record<keyof SeedBidLandscape, number>>) {
  return bidLandscapeProblems(withLandscape(ADSERVER_SEASON, { ...LANDSCAPE, ...overrides }));
}

describe('bid landscape: seed', () => {
  it.each(SHIPPED)('reports no problem for %s', (_name, seed) => {
    expect(bidLandscapeProblems(seed)).toEqual([]);
  });

  it('accepts a valid landscape and a daily_sigma of 0', () => {
    expect(bidLandscapeProblems(withLandscape(ADSERVER_SEASON, LANDSCAPE))).toEqual([]);
    expect(problemsFor({ daily_sigma: 0 })).toEqual([]);
  });

  it.each([
    ['0', 0],
    ['negative', -1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['above 10000', 10_001],
  ])('reports a median_cpm of %s with its path', (_label, value) => {
    const problems = problemsFor({ median_cpm: value });
    expect(problems.map(p => p.path)).toEqual(['placements[0].bid_landscape.median_cpm']);
  });

  it.each([
    ['0', 0],
    ['negative', -0.1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['above 5', 5.01],
  ])('reports a sigma of %s with its path', (_label, value) => {
    const problems = problemsFor({ sigma: value });
    expect(problems.map(p => p.path)).toEqual(['placements[0].bid_landscape.sigma']);
  });

  it.each([
    ['negative', -0.1],
    ['NaN', Number.NaN],
    ['above 5', 5.01],
  ])('reports a daily_sigma of %s with its path', (_label, value) => {
    const problems = problemsFor({ daily_sigma: value });
    expect(problems.map(p => p.path)).toEqual(['placements[0].bid_landscape.daily_sigma']);
  });

  it('accepts the bounds themselves', () => {
    expect(problemsFor({ median_cpm: 10_000, sigma: 5, daily_sigma: 5 })).toEqual([]);
  });

  it('reports the placement index of the landscape that is wrong', () => {
    const seed = withLandscape(ADSERVER_US_SEASON, { ...LANDSCAPE, sigma: 0 }, 'northstar');
    const index = seed.placements.findIndex(p => p.placement_id === 'northstar');
    expect(bidLandscapeProblems(seed).map(p => p.path)).toEqual([`placements[${index}].bid_landscape.sigma`]);
  });

  it('refuses to build traffic for a bad landscape, naming the first problem', () => {
    const seed = withLandscape(ADSERVER_SEASON, { ...LANDSCAPE, sigma: 0 });
    for (const build of [() => new SeasonTraffic(seed), () => trafficFor(seed)]) {
      let caught: unknown;
      try {
        build();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(EngineError);
      expect((caught as EngineError).code).toBe('INVALID_SEED');
      expect((caught as EngineError).message).toContain('placements[0].bid_landscape.sigma');
    }
  });

  it('knows whether a season has a landscape', () => {
    for (const [, seed] of SHIPPED) expect(seasonHasBidLandscape(seed)).toBe(false);
    expect(seasonHasBidLandscape(withLandscape(ADSERVER_SEASON, LANDSCAPE))).toBe(true);
  });

  it('leaves the traffic of every other stream undisturbed', () => {
    const clone = withLandscape(ADSERVER_US_SEASON, LANDSCAPE, 'northstar');
    const shipped = trafficFor(ADSERVER_US_SEASON);
    const withBids = trafficFor(clone);
    for (let day = 0; day <= 30; day++) {
      expect(withBids.day(day).actual).toEqual(shipped.day(day).actual);
      expect(withBids.day(day).expected).toEqual(shipped.day(day).expected);
    }
  });
});

// Reference values: the erf Taylor series summed in 120-digit decimal arithmetic, rounded to a double.
const PHI_REFERENCE: Array<[number, number]> = [
  [-6, 9.86587645037698e-10],
  [-5, 2.866515718791939e-7],
  [-4, 3.1671241833119924e-5],
  [-3, 0.0013498980316300946],
  [-2.5, 0.006209665325776135],
  [-2, 0.02275013194817921],
  [-1.5, 0.06680720126885807],
  [-1, 0.15865525393145705],
  [-0.5, 0.3085375387259869],
  [-0.1, 0.460172162722971],
  [0, 0.5],
  [0.1, 0.539827837277029],
  [0.5, 0.6914624612740131],
  [1, 0.8413447460685429],
  [1.5, 0.9331927987311419],
  [2, 0.9772498680518208],
  [2.5, 0.9937903346742238],
  [3, 0.9986501019683699],
  [4, 0.9999683287581669],
  [5, 0.9999997133484281],
  [6, 0.9999999990134123],
  [7, 0.9999999999987201],
  [7.5, 0.9999999999999681],
  [-0.6744897501960817, 0.25],
  [0.6744897501960817, 0.75],
  [1.2815515655446004, 0.9],
];

const FIXTURE = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../fixtures/inventory-sim/landscape-season.yaml');

function fixtureSeed(): SeasonSeed {
  return readSeasonFile(FIXTURE);
}

function productOf(seed: SeasonSeed, productId: string) {
  return seed.products.find(product => product.product_id === productId)!;
}

describe('bid landscape: math', () => {
  describe('normalCdf', () => {
    it.each(PHI_REFERENCE)('matches the reference at %s to 1e-12', (x, expected) => {
      expect(Math.abs(normalCdf(x) - expected)).toBeLessThan(1e-12);
    });

    it('is exactly 0.5 at 0', () => {
      expect(normalCdf(0)).toBe(0.5);
    });

    it('is symmetric on a grid', () => {
      for (let x = -10; x <= 10; x += 0.05) {
        expect(Math.abs(normalCdf(x) + normalCdf(-x) - 1)).toBeLessThan(1e-15);
      }
    });

    it('never decreases from -10 to 10', () => {
      let previous = normalCdf(-10);
      for (let i = -999; i <= 1000; i++) {
        const next = normalCdf(i / 100);
        expect(next).toBeGreaterThanOrEqual(previous);
        previous = next;
      }
    });

    it('has tails that are small but positive, and clamps far out', () => {
      expect(normalCdf(-8)).toBeGreaterThan(0);
      expect(normalCdf(-8)).toBeLessThan(1e-15);
      expect(normalCdf(40)).toBe(1);
      expect(normalCdf(-40)).toBe(0);
      expect(normalCdf(Number.POSITIVE_INFINITY)).toBe(1);
      expect(normalCdf(Number.NEGATIVE_INFINITY)).toBe(0);
    });
  });

  describe('winRate', () => {
    it('matches the calibration vector', () => {
      expect(winRate(3, 2.62, 0.35)).toBeCloseTo(0.6506, 4);
      expect(winRate(3, 3.275, 0.35)).toBeCloseTo(0.4011, 4);
      expect(Math.abs(winRate(3, 2.62, 0.35) - 0.6506091739971429)).toBeLessThan(1e-12);
      expect(Math.abs(winRate(3, 3.275, 0.35) - 0.4010665727375367)).toBeLessThan(1e-12);
    });

    it('is 0.5 when the bid is the median', () => {
      expect(winRate(2.62, 2.62, 0.35)).toBe(0.5);
    });

    it('is 0 for a bid that is not positive', () => {
      expect(winRate(0, 2.62, 0.35)).toBe(0);
      expect(winRate(-1, 2.62, 0.35)).toBe(0);
    });

    it('rises with the bid and falls with the median', () => {
      const bids = [0.5, 1, 2, 2.62, 3, 5, 10];
      for (let i = 1; i < bids.length; i++) {
        expect(winRate(bids[i], 2.62, 0.35)).toBeGreaterThan(winRate(bids[i - 1], 2.62, 0.35));
        expect(winRate(3, bids[i], 0.35)).toBeLessThan(winRate(3, bids[i - 1], 0.35));
      }
    });
  });

  describe('dailyMedian', () => {
    const withDailySigma = (dailySigma: number, rngSeed?: string): SeasonSeed => {
      const seed = fixtureSeed();
      seed.placements[0].bid_landscape!.daily_sigma = dailySigma;
      if (rngSeed !== undefined) seed.rng_seed = rngSeed;
      return seed;
    };

    it('is the median itself when daily_sigma is 0', () => {
      const seed = withDailySigma(0);
      for (let day = 0; day < 20; day++) expect(dailyMedian(seed, seed.placements[0], day)).toBe(2.62);
    });

    it('is the same on two separately built seeds', () => {
      const a = withDailySigma(0.05);
      const b = withDailySigma(0.05);
      for (let day = 0; day < 30; day++) expect(dailyMedian(a, a.placements[0], day)).toBe(dailyMedian(b, b.placements[0], day));
    });

    it('varies across days', () => {
      const seed = withDailySigma(0.05);
      const values = new Set<number>();
      for (let day = 0; day < 30; day++) values.add(dailyMedian(seed, seed.placements[0], day));
      expect(values.size).toBeGreaterThan(25);
    });

    it('varies across placements', () => {
      const seed = withDailySigma(0.05);
      seed.placements[1].bid_landscape = { median_cpm: 2.62, sigma: 0.35, daily_sigma: 0.05 };
      let differing = 0;
      for (let day = 0; day < 30; day++) {
        if (dailyMedian(seed, seed.placements[0], day) !== dailyMedian(seed, seed.placements[1], day)) differing++;
      }
      expect(differing).toBeGreaterThan(25);
    });

    it('changes with rng_seed', () => {
      const a = withDailySigma(0.05);
      const b = withDailySigma(0.05, 'another-seed');
      let differing = 0;
      for (let day = 0; day < 30; day++) {
        if (dailyMedian(a, a.placements[0], day) !== dailyMedian(b, b.placements[0], day)) differing++;
      }
      expect(differing).toBeGreaterThan(25);
    });

    it('stays within the median times exp(+-6 daily_sigma)', () => {
      const seed = withDailySigma(0.05);
      for (let day = 0; day < 365; day++) {
        const value = dailyMedian(seed, seed.placements[0], day);
        expect(value).toBeGreaterThanOrEqual(2.62 * Math.exp(-0.3) - 1e-12);
        expect(value).toBeLessThanOrEqual(2.62 * Math.exp(0.3) + 1e-12);
      }
    });

    it('has a log mean near 0 and a log spread near daily_sigma over a year', () => {
      const seed = withDailySigma(0.05);
      const logs: number[] = [];
      for (let day = 0; day < 365; day++) logs.push(Math.log(dailyMedian(seed, seed.placements[0], day) / 2.62));
      const mean = logs.reduce((sum, x) => sum + x, 0) / logs.length;
      const sd = Math.sqrt(logs.reduce((sum, x) => sum + (x - mean) ** 2, 0) / (logs.length - 1));
      expect(Math.abs(mean)).toBeLessThan(0.02);
      expect(Math.abs(sd - 0.05)).toBeLessThan(0.02);
    });
  });

  describe('priceGuidance', () => {
    it('gives the competing clearing price percentiles of the fixture product', () => {
      const seed = fixtureSeed();
      expect(priceGuidance(seed, productOf(seed, 'banner_auction'))).toEqual({ floor: 2, p25: 2.07, p50: 2.62, p75: 3.32, p90: 4.1 });
    });

    it('uses constants that are the quantiles of the normal', () => {
      expect(Object.keys(GUIDANCE_Z)).toEqual(['p25', 'p50', 'p75', 'p90']);
      const quantiles = { p25: 0.25, p50: 0.5, p75: 0.75, p90: 0.9 };
      for (const key of Object.keys(quantiles) as Array<keyof typeof quantiles>) {
        expect(Math.abs(normalCdf(GUIDANCE_Z[key]) - quantiles[key])).toBeLessThan(1e-12);
      }
    });

    it('lifts a percentile that falls below the floor up to it', () => {
      const seed = fixtureSeed();
      seed.placements[0].bid_landscape = { median_cpm: 1.5, sigma: 0.35, daily_sigma: 0.05 };
      const guidance = priceGuidance(seed, productOf(seed, 'banner_auction'))!;
      expect(guidance.floor).toBe(2);
      expect(guidance.p25).toBe(2);
      expect(guidance.p50).toBe(2);
      expect(guidance.p75).toBe(2);
      expect(guidance.p90).toBe(2.35);
    });

    it('is omitted when a placement of the product has no landscape', () => {
      const seed = fixtureSeed();
      expect(priceGuidance(seed, productOf(seed, 'site_auction'))).toBeUndefined();
      expect(priceGuidance(seed, productOf(seed, 'sidebar_auction'))).toBeUndefined();
    });

    it('is omitted for a guaranteed product', () => {
      const seed = fixtureSeed();
      expect(priceGuidance(seed, productOf(seed, 'banner_guaranteed'))).toBeUndefined();
    });

    it('is omitted when the product spans placements with different landscapes', () => {
      const seed = fixtureSeed();
      seed.placements[1].bid_landscape = { median_cpm: 3, sigma: 0.35, daily_sigma: 0.05 };
      expect(priceGuidance(seed, productOf(seed, 'site_auction'))).toBeUndefined();
      seed.placements[1].bid_landscape = { median_cpm: 2.62, sigma: 0.35, daily_sigma: 0.05 };
      expect(priceGuidance(seed, productOf(seed, 'site_auction'))).toEqual({ floor: 2, p25: 2.07, p50: 2.62, p75: 3.32, p90: 4.1 });
    });

    it.each(SHIPPED)('is omitted for every product of %s', (_name, seed) => {
      for (const product of seed.products) expect(priceGuidance(seed, product)).toBeUndefined();
    });
  });
});
