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
  InventorySimulation,
  SeasonTraffic,
  allocateAuction,
  allocateLandscapeAuction,
  bidLandscapeProblems,
  dailyMedian,
  normalCdf,
  priceGuidance,
  seasonHasBidLandscape,
  simulationTruth,
  supplyOf,
  takeEqualShare,
  trafficFor,
  uniform,
  weightedShare,
  winRate,
  type AuctionDayMarket,
  type BidRequest,
  type CellCounts,
  type ClearingPriceShift,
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

describe('bid landscape: allocation', () => {
  const SIGMA = 0.35;
  const HUGE_BUDGET = 1_000_000_000;

  const counts = (entries: Array<[number, number]>): CellCounts => new Map(entries);
  const total = (map: CellCounts) => [...map.values()].reduce((sum, n) => sum + n, 0);

  function shift(shiftId: string, value: number): ClearingPriceShift {
    return { shift_id: shiftId, shift: value, start_date: '2026-01-01', end_date: '2026-12-31', lost_impressions: 0 };
  }

  interface FakeMarket {
    /** Placement of each cell. */
    placements: Record<number, string>;
    /** Landscape of each placement; a placement not listed has none. */
    landscapes: Record<string, SeedBidLandscape>;
    /** Floors by placement. */
    floors?: Record<string, number>;
    /** Shifts covering each cell, in shift_id order. */
    shifts?: Record<number, ClearingPriceShift[]>;
  }

  function marketOf(fake: FakeMarket): { market: AuctionDayMarket; floorOf: (cell: number) => number } {
    return {
      market: {
        placementOf: cell => fake.placements[cell],
        landscapeOf: placementId => fake.landscapes[placementId],
        baseMedianOf: placementId => fake.landscapes[placementId].median_cpm,
        shiftsCovering: cell => fake.shifts?.[cell] ?? [],
      },
      floorOf: cell => fake.floors?.[fake.placements[cell]] ?? 0,
    };
  }

  /** One placement `p` over cells 0 to 3, median 4. */
  const ONE_PLACEMENT: FakeMarket = {
    placements: { 0: 'p', 1: 'p', 2: 'p', 3: 'p' },
    landscapes: { p: { median_cpm: 4, sigma: SIGMA, daily_sigma: 0 } },
  };

  const line = (id: string, cells: number[], bid: number, budget = HUGE_BUDGET): BidRequest => ({
    id,
    cells,
    bid_cpm: bid,
    daily_budget: budget,
  });

  describe('weightedShare', () => {
    function randomMap(i: number): CellCounts {
      const size = 2 + Math.floor(uniform(`weighted-share|${i}|size`) * 8);
      const map: CellCounts = new Map();
      for (let c = 0; c < size; c++) map.set(c * 2 + 1, Math.floor(uniform(`weighted-share|${i}|rem|${c}`) * 60));
      return map;
    }

    it('equals takeEqualShare for equal weights on 200 seeded maps and targets', () => {
      for (let i = 0; i < 200; i++) {
        const map = randomMap(i);
        const cells = [...map.keys()].reverse();
        const supply = supplyOf(map, cells);
        const target = Math.floor(uniform(`weighted-share|${i}|target`) * (supply + 6));
        for (const weight of [1, 0.5]) {
          const scaledTarget = Math.min(Math.floor(target * weight), Math.floor(supply * weight));
          const viaEqual = takeEqualShare(new Map(map), cells, scaledTarget);
          const viaWeighted = weightedShare(map, cells, () => weight, scaledTarget);
          expect(viaWeighted, `map ${i}, weight ${weight}`).toEqual(viaEqual);
        }
      }
    });

    it('never exceeds a cell, totals exactly the target and gives zero-weight cells nothing', () => {
      for (let i = 0; i < 200; i++) {
        const map = randomMap(i);
        const cells = [...map.keys()];
        const weightOf = (cell: number) => (cell % 3 === 0 ? 0 : uniform(`weighted-share|${i}|w|${cell}`));
        const mass = cells.reduce((sum, cell) => sum + weightOf(cell) * (map.get(cell) ?? 0), 0);
        const target = Math.floor(uniform(`weighted-share|${i}|wtarget`) * (Math.floor(mass) + 1));
        const taken = weightedShare(map, cells, weightOf, target);
        expect(total(taken), `map ${i}`).toBe(target);
        for (const [cell, count] of taken) {
          expect(count).toBeGreaterThan(0);
          expect(count).toBeLessThanOrEqual(map.get(cell) ?? 0);
          expect(weightOf(cell)).toBeGreaterThan(0);
        }
      }
    });

    it('does not mutate its input', () => {
      const map = counts([[0, 10], [1, 20], [2, 5]]);
      const before = new Map(map);
      weightedShare(map, [0, 1, 2], () => 0.5, 7);
      expect(map).toEqual(before);
    });

    it('spreads in proportion to weight times remaining, leftovers to the largest remainder then the lower cell', () => {
      expect(weightedShare(counts([[0, 100], [1, 100]]), [0, 1], cell => (cell === 0 ? 1 : 0.5), 30)).toEqual(counts([[0, 20], [1, 10]]));
      expect(weightedShare(counts([[0, 3], [1, 3], [2, 3]]), [2, 1, 0], () => 0.5, 4)).toEqual(counts([[0, 2], [1, 1], [2, 1]]));
    });

    it('takes nothing for a zero target, no weight or no supply', () => {
      expect(weightedShare(counts([[0, 10]]), [0], () => 1, 0)).toEqual(new Map());
      expect(weightedShare(counts([[0, 10]]), [0], () => 0, 5)).toEqual(new Map());
      expect(weightedShare(counts([[0, 0]]), [0], () => 1, 5)).toEqual(new Map());
    });
  });

  describe('one line', () => {
    const REM = (): CellCounts => counts([[0, 120], [1, 80], [2, 200], [3, 50]]);
    const LANDSCAPE = { median_cpm: 2.62, sigma: SIGMA, daily_sigma: 0 };
    const market = () => marketOf({ placements: { 0: 'p', 1: 'p', 2: 'p', 3: 'p' }, landscapes: { p: LANDSCAPE } });

    it('wins floor(w x supply) spread equally when the budget is unbounded', () => {
      const remaining = REM();
      const w = winRate(3.2, 2.62, SIGMA);
      const { market: m, floorOf } = market();
      const result = allocateLandscapeAuction(remaining, [line('a', [0, 1, 2, 3], 3.2)], floorOf, m).get('a')!;
      expect(total(result.taken)).toBe(Math.floor(w * 450 + 1e-9));
      for (const [cell, rem] of REM()) expect(Math.abs((result.taken.get(cell) ?? 0) - w * rem)).toBeLessThan(1);
      expect(result.record).toEqual({
        bid_cpm: 3.2,
        median_cpm_realised: 2.62,
        win_rate: expect.closeTo(w, 12),
        remaining: 450,
        won: total(result.taken),
        limited_by: 'win_rate',
      });
      expect(result.lost).toBeUndefined();
      for (const [cell, rem] of REM()) expect(remaining.get(cell)).toBe(rem - (result.taken.get(cell) ?? 0));
    });

    it('wins what the budget affords when that is less, limited by budget', () => {
      const { market: m, floorOf } = market();
      const result = allocateLandscapeAuction(REM(), [line('a', [0, 1, 2, 3], 3.2, 0.1)], floorOf, m).get('a')!;
      expect(total(result.taken)).toBe(31);
      expect(result.record).toMatchObject({ won: 31, limited_by: 'budget', remaining: 450 });
    });

    it('does not report budget when the budget exactly covers the win', () => {
      const { market: m, floorOf } = market();
      const unbounded = total(allocateLandscapeAuction(REM(), [line('a', [0, 1, 2, 3], 3.2)], floorOf, m).get('a')!.taken);
      const budget = (unbounded * 3.2) / 1000;
      const result = allocateLandscapeAuction(REM(), [line('a', [0, 1, 2, 3], 3.2, budget)], floorOf, m).get('a')!;
      expect(result.record).toMatchObject({ won: unbounded, limited_by: 'win_rate' });
    });

    it('gives a record of zero for a line with no supply', () => {
      const { market: m, floorOf } = market();
      const result = allocateLandscapeAuction(counts([[0, 0], [1, 0]]), [line('a', [0, 1], 3.2)], floorOf, m).get('a')!;
      expect(result.taken).toEqual(new Map());
      expect(result.record).toMatchObject({ remaining: 0, win_rate: 0, won: 0, limited_by: 'win_rate' });
    });
  });

  describe('exact cell maps', () => {
    const REM = (): CellCounts => counts([[0, 100], [1, 200], [2, 50], [3, 150]]);

    it('two bids on the same cells: the higher bid first, the lower on what it left', () => {
      const { market, floorOf } = marketOf(ONE_PLACEMENT);
      const remaining = REM();
      const result = allocateLandscapeAuction(remaining, [line('b3', [0, 1, 2, 3], 3), line('b4', [0, 1, 2, 3], 4)], floorOf, market);
      // bid 4 sits on the median: w = 0.5, so half of every cell
      expect(result.get('b4')!.taken).toEqual(counts([[0, 50], [1, 100], [2, 25], [3, 75]]));
      // bid 3 wins w = 0.2056 of the 250 left, floor 51, proportional to what is left
      expect(result.get('b3')!.taken).toEqual(counts([[0, 10], [1, 21], [2, 5], [3, 15]]));
      expect(remaining).toEqual(counts([[0, 40], [1, 79], [2, 20], [3, 60]]));
      expect(result.get('b4')!.record).toMatchObject({ remaining: 500, won: 250, win_rate: 0.5 });
      expect(result.get('b3')!.record).toMatchObject({ remaining: 250, won: 51, limited_by: 'win_rate' });
    });

    it('several placements: the floor applies to each placement\'s weighted total', () => {
      const { market, floorOf } = marketOf({
        placements: { 0: 'p1', 1: 'p1', 2: 'p2', 3: 'p2' },
        landscapes: {
          p1: { median_cpm: 4, sigma: SIGMA, daily_sigma: 0 },
          p2: { median_cpm: 2, sigma: SIGMA, daily_sigma: 0 },
        },
      });
      const remaining = counts([[0, 10], [1, 21], [2, 30], [3, 41]]);
      const result = allocateLandscapeAuction(remaining, [line('a', [0, 1, 2, 3], 4)], floorOf, market).get('a')!;
      // p1: w 0.5 x 31 = 15.5, floor 15 -> [5, 10]; p2: w 0.9762 x 71 = 69.3, floor 69 -> [29, 40]
      expect(result.taken).toEqual(counts([[0, 5], [1, 10], [2, 29], [3, 40]]));
      expect(result.record!.remaining).toBe(102);
      expect(result.record!.won).toBe(84);
      expect(result.record!.win_rate).toBeCloseTo((0.5 * 31 + winRate(4, 2, SIGMA) * 71) / 102, 12);
      const expectedMedian = Math.exp((31 * Math.log(4) + 71 * Math.log(2)) / 102);
      expect(result.record!.median_cpm_realised).toBeCloseTo(expectedMedian, 12);
    });

    it('partial scope: lines on overlapping cells, equal bids ordered by id', () => {
      const { market, floorOf } = marketOf(ONE_PLACEMENT);
      const remaining = counts([[0, 100], [1, 100], [2, 100], [3, 100]]);
      const result = allocateLandscapeAuction(remaining, [line('c', [1, 2, 3], 4), line('a', [0, 1], 4)], floorOf, market);
      expect(result.get('a')!.taken).toEqual(counts([[0, 50], [1, 50]]));
      expect(result.get('c')!.taken).toEqual(counts([[1, 25], [2, 50], [3, 50]]));
      expect(remaining).toEqual(counts([[0, 50], [1, 25], [2, 50], [3, 50]]));
    });

    it('budget cap: the affordable count is taken as an equal share of the winnable cells', () => {
      const { market, floorOf } = marketOf(ONE_PLACEMENT);
      const capped = allocateLandscapeAuction(REM(), [line('a', [0, 1, 2, 3], 4, 0.4)], floorOf, market).get('a')!;
      expect(capped.taken).toEqual(counts([[0, 20], [1, 40], [2, 10], [3, 30]]));
      expect(capped.record).toMatchObject({ won: 100, limited_by: 'budget' });
      const withLeftover = allocateLandscapeAuction(REM(), [line('a', [0, 1, 2, 3], 4, 0.404)], floorOf, market).get('a')!;
      expect(withLeftover.taken).toEqual(counts([[0, 20], [1, 41], [2, 10], [3, 30]]));
    });

    it('equal remainders: the extra impression goes to the lowest cell, whatever the order of the cells', () => {
      const { market, floorOf } = marketOf({ placements: { 0: 'p', 1: 'p', 2: 'p' }, landscapes: ONE_PLACEMENT.landscapes });
      for (const cells of [[0, 1, 2], [2, 1, 0]]) {
        const result = allocateLandscapeAuction(counts([[0, 3], [1, 3], [2, 3]]), [line('a', cells, 4)], floorOf, market).get('a')!;
        // w 0.5 x 9 = 4.5, floor 4: one each plus the extra to cell 0
        expect(result.taken).toEqual(counts([[0, 2], [1, 1], [2, 1]]));
      }
    });

    it('floor: a bid below a placement\'s floor wins nothing there while its other cells still win', () => {
      const { market, floorOf } = marketOf({
        placements: { 0: 'p1', 1: 'p1', 2: 'p2', 3: 'p2' },
        landscapes: {
          p1: { median_cpm: 4, sigma: SIGMA, daily_sigma: 0 },
          p2: { median_cpm: 4, sigma: SIGMA, daily_sigma: 0 },
        },
        floors: { p1: 3.5, p2: 2 },
      });
      const remaining = counts([[0, 100], [1, 100], [2, 100], [3, 100]]);
      const result = allocateLandscapeAuction(remaining, [line('a', [0, 1, 2, 3], 3)], floorOf, market).get('a')!;
      expect(result.taken).toEqual(counts([[2, 21], [3, 20]]));
      expect(remaining.get(0)).toBe(100);
      expect(result.record!.remaining).toBe(400);
      expect(result.record!.won).toBe(41);
      expect(result.record!.win_rate).toBeCloseTo((winRate(3, 4, SIGMA) * 200) / 400, 12);
    });

    it('a bid equal to the floor is eligible', () => {
      const { market, floorOf } = marketOf({ ...ONE_PLACEMENT, floors: { p: 4 } });
      const result = allocateLandscapeAuction(counts([[0, 100], [1, 100]]), [line('a', [0, 1], 4)], floorOf, market).get('a')!;
      expect(result.taken).toEqual(counts([[0, 50], [1, 50]]));
    });
  });

  describe('lines without a landscape and degenerate lines', () => {
    const NO_LANDSCAPE: FakeMarket = { placements: { 0: 'p', 1: 'p', 2: 'q', 3: 'q' }, landscapes: {}, floors: { q: 3 } };

    it('a line whose cells have no landscape gets exactly allocateAuction\'s result and no record', () => {
      const requests = [line('a', [0, 1, 2, 3], 3.5, 0.2), line('b', [0, 2], 3.5), line('c', [1, 3], 2)];
      const base = (): CellCounts => counts([[0, 90], [1, 41], [2, 77], [3, 13]]);
      const viaPlain = allocateAuction(base(), requests, cell => NO_LANDSCAPE.floors?.[NO_LANDSCAPE.placements[cell]] ?? 0);
      const remaining = base();
      const { market, floorOf } = marketOf(NO_LANDSCAPE);
      const result = allocateLandscapeAuction(remaining, requests, floorOf, market);
      for (const request of requests) {
        expect(result.get(request.id)!.taken).toEqual(viaPlain.get(request.id));
        expect(result.get(request.id)!.record).toBeUndefined();
        expect(result.get(request.id)!.lost).toBeUndefined();
      }
      const afterPlain = base();
      allocateAuction(afterPlain, requests, floorOf);
      expect(remaining).toEqual(afterPlain);
    });

    it('a line with a landscape and a line without share the same supply in bid order', () => {
      const { market, floorOf } = marketOf({ placements: { 0: 'p', 1: 'p', 2: 'q', 3: 'q' }, landscapes: { p: ONE_PLACEMENT.landscapes.p } });
      const remaining = counts([[0, 100], [1, 100], [2, 100], [3, 100]]);
      const result = allocateLandscapeAuction(remaining, [line('plain', [2, 3], 5), line('auction', [0, 1, 2, 3], 4)], floorOf, market);
      expect(result.get('plain')!.taken).toEqual(counts([[2, 100], [3, 100]]));
      expect(result.get('plain')!.record).toBeUndefined();
      expect(result.get('auction')!.taken).toEqual(counts([[0, 50], [1, 50]]));
      expect(result.get('auction')!.record).toMatchObject({ remaining: 200, won: 100, win_rate: 0.5 });
    });

    it('a line that spans a landscape and a plain placement wins all of the plain supply it can afford', () => {
      const { market, floorOf } = marketOf({ placements: { 0: 'p', 1: 'q' }, landscapes: { p: ONE_PLACEMENT.landscapes.p } });
      const remaining = counts([[0, 100], [1, 60]]);
      const result = allocateLandscapeAuction(remaining, [line('a', [0, 1], 4, 0.1)], floorOf, market).get('a')!;
      // pool {0: 50, 1: 60}; affordable 25 -> equal share of 110
      expect(total(result.taken)).toBe(25);
      expect(result.record).toMatchObject({ won: 25, limited_by: 'budget' });
    });

    it.each([
      ['a bid of 0', 0],
      ['a negative bid', -1],
    ])('takes nothing for %s and records a limit by budget', (_label, bid) => {
      const { market, floorOf } = marketOf(ONE_PLACEMENT);
      const remaining = counts([[0, 100], [1, 50]]);
      const result = allocateLandscapeAuction(remaining, [line('a', [0, 1], bid, 5)], floorOf, market).get('a')!;
      expect(result.taken).toEqual(new Map());
      expect(result.record).toEqual({ bid_cpm: bid, median_cpm_realised: 4, win_rate: 0, remaining: 150, won: 0, limited_by: 'budget' });
      expect(remaining).toEqual(counts([[0, 100], [1, 50]]));
    });

    it.each([
      ['a budget of 0', 0],
      ['a negative budget', -3],
    ])('takes nothing for %s but still reports what the bid could win', (_label, budget) => {
      const { market, floorOf } = marketOf(ONE_PLACEMENT);
      const remaining = counts([[0, 100], [1, 50]]);
      const result = allocateLandscapeAuction(remaining, [line('a', [0, 1], 4, budget)], floorOf, market).get('a')!;
      const open = allocateLandscapeAuction(counts([[0, 100], [1, 50]]), [line('a', [0, 1], 4)], floorOf, market).get('a')!;
      expect(result.taken).toEqual(new Map());
      expect(result.record!.win_rate).toBeGreaterThan(0);
      expect(result.record).toEqual({ ...open.record, won: 0, limited_by: 'budget' });
      expect(remaining).toEqual(counts([[0, 100], [1, 50]]));
    });

    it('records the true win rate on a day the budget is spent, and a win rate of 0 only when the bid is below every floor', () => {
      const { market, floorOf } = marketOf({ ...ONE_PLACEMENT, floors: { p: 3 } });
      const spent = allocateLandscapeAuction(counts([[0, 100]]), [line('a', [0], 4, 0)], floorOf, market).get('a')!;
      expect(spent.record).toMatchObject({ won: 0, limited_by: 'budget' });
      expect(spent.record!.win_rate).toBeCloseTo(winRate(4, 4, SIGMA), 12);
      const below = allocateLandscapeAuction(counts([[0, 100]]), [line('a', [0], 2.5)], floorOf, market).get('a')!;
      expect(below.record).toMatchObject({ win_rate: 0, won: 0, limited_by: 'win_rate' });
    });

    it('records a degenerate line without a landscape cell as no record', () => {
      const { market, floorOf } = marketOf(NO_LANDSCAPE);
      const result = allocateLandscapeAuction(counts([[0, 10]]), [line('a', [0], 0)], floorOf, market).get('a')!;
      expect(result).toEqual({ taken: new Map() });
    });
  });

  describe('shift counterfactual', () => {
    const s1 = shift('a-first', 0.25);
    const s2 = shift('b-second', 0.2);
    const run = (shifts: FakeMarket['shifts'], requests: BidRequest[] = [line('a', [0, 1, 2, 3], 4)], extra: Partial<FakeMarket> = {}) => {
      const { market, floorOf } = marketOf({ ...ONE_PLACEMENT, ...extra, shifts });
      const remaining = counts([[0, 100], [1, 200], [2, 50], [3, 150]]);
      return allocateLandscapeAuction(remaining, requests, floorOf, market);
    };
    const everywhere = (...list: ClearingPriceShift[]) => ({ 0: list, 1: list, 2: list, 3: list });

    it('one shift: lost is what the line wins without it minus what it won', () => {
      const without = run({}).get('a')!;
      const withShift = run(everywhere(s1)).get('a')!;
      expect(withShift.lost).toEqual(new Map([['a-first', total(without.taken) - total(withShift.taken)]]));
      expect(withShift.lost!.get('a-first')).toBeGreaterThan(0);
      expect(withShift.record!.median_cpm_realised).toBe(4 * 1.25);
      expect(withShift.record!.won).toBe(total(withShift.taken));
      expect(without.lost).toBeUndefined();
    });

    it('what the line wins equals a market whose median already includes the shift', () => {
      const viaShift = run(everywhere(s1)).get('a')!;
      const { market, floorOf } = marketOf({ ...ONE_PLACEMENT, landscapes: { p: { median_cpm: 4 * 1.25, sigma: SIGMA, daily_sigma: 0 } } });
      const viaMedian = allocateLandscapeAuction(counts([[0, 100], [1, 200], [2, 50], [3, 150]]), [line('a', [0, 1, 2, 3], 4)], floorOf, market).get('a')!;
      expect(viaShift.taken).toEqual(viaMedian.taken);
    });

    it('overlapping shifts multiply in shift_id order; each counter removes only its own shift', () => {
      const both = run({ 0: [s1, s2], 1: [s1, s2], 2: [s1], 3: [s1] }).get('a')!;
      const onlyS1 = run({ 0: [s1], 1: [s1], 2: [s1], 3: [s1] }).get('a')!;
      const onlyS2 = run({ 0: [s2], 1: [s2] }).get('a')!;
      expect(both.lost!.get('a-first')).toBe(total(onlyS2.taken) - total(both.taken));
      expect(both.lost!.get('b-second')).toBe(total(onlyS1.taken) - total(both.taken));
      expect(both.lost!.get('a-first')!).toBeGreaterThanOrEqual(0);
      expect(both.lost!.get('b-second')!).toBeGreaterThanOrEqual(0);
      expect([...both.lost!.keys()]).toEqual(['a-first', 'b-second']);
      expect(both.record!.median_cpm_realised).toBeCloseTo(Math.exp((300 * Math.log(4 * 1.25 * 1.2) + 200 * Math.log(4 * 1.25)) / 500), 12);
    });

    it('a shift that covers none of the line\'s eligible landscape cells gets no entry', () => {
      const result = run(everywhere(s1), [line('a', [0, 1], 4)]).get('a')!;
      expect([...result.lost!.keys()]).toEqual(['a-first']);
      const elsewhere = run({ 2: [s1], 3: [s1] }, [line('a', [0, 1], 4)]).get('a')!;
      expect(elsewhere.lost).toBeUndefined();
      const belowFloor = run(everywhere(s1), [line('a', [0, 1, 2, 3], 3)], { floors: { p: 3.5 } }).get('a')!;
      expect(belowFloor.lost).toBeUndefined();
    });

    it('a shift on a placement without a landscape affects nothing', () => {
      const { market, floorOf } = marketOf({ placements: { 0: 'p', 1: 'q' }, landscapes: { p: ONE_PLACEMENT.landscapes.p }, shifts: { 1: [s1] } });
      const result = allocateLandscapeAuction(counts([[0, 100], [1, 100]]), [line('a', [0, 1], 4)], floorOf, market).get('a')!;
      expect(result.lost).toBeUndefined();
      expect(result.taken).toEqual(counts([[0, 50], [1, 100]]));
    });

    it('a budget-bound line loses nothing when it still fills its budget', () => {
      const result = run(everywhere(s1), [line('a', [0, 1, 2, 3], 4, 0.1)]).get('a')!;
      expect(total(result.taken)).toBe(25);
      expect(result.lost).toEqual(new Map([['a-first', 0]]));
      expect(result.record!.limited_by).toBe('budget');
    });

    it('measures each line on the supply earlier lines left', () => {
      const result = run(everywhere(s1), [line('hi', [0, 1, 2, 3], 5), line('lo', [0, 1, 2, 3], 4)]);
      const twin = run({}, [line('hi', [0, 1, 2, 3], 5), line('lo', [0, 1, 2, 3], 4)]);
      // the lower line starts from what the shifted higher line left, so its own loss compares like with like
      const lo = result.get('lo')!;
      const remainingAfterHi = counts([[0, 100], [1, 200], [2, 50], [3, 150]]);
      for (const [cell, count] of result.get('hi')!.taken) remainingAfterHi.set(cell, remainingAfterHi.get(cell)! - count);
      const { market, floorOf } = marketOf(ONE_PLACEMENT);
      const wonWithoutShift = total(allocateLandscapeAuction(remainingAfterHi, [line('lo', [0, 1, 2, 3], 4)], floorOf, market).get('lo')!.taken);
      expect(lo.lost!.get('a-first')).toBe(wonWithoutShift - total(lo.taken));
      expect(result.get('hi')!.lost!.get('a-first')).toBe(total(twin.get('hi')!.taken) - total(result.get('hi')!.taken));
    });
  });
});

describe('bid landscape: a simulated day', () => {
  const at = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
  const NOW = Date.parse('2026-11-30T12:00:00Z');
  const FLIGHT = { flight_start_ms: at('2026-12-01'), flight_end_ms: at('2026-12-30') };
  const END = at('2026-12-31');
  const roundMoney = (value: number) => Math.round(value * 100) / 100;
  /** Below what a $3 bid wins on the quietest day of the flight (about $620), so the budget always binds. */
  const DAILY_BUDGET = 600;

  const landscapeSeed = (landscape: unknown = LANDSCAPE, placementId = 'northstar') => withLandscape(ADSERVER_US_SEASON, landscape, placementId);

  function market(seed: SeasonSeed, lines: Record<string, { bid_cpm: number; budget?: number }>, product = 'northstar_auction'): InventorySimulation {
    const sim = InventorySimulation.create(seed, NOW);
    for (const [booking_id, line] of Object.entries(lines)) {
      sim.book({ booking_id, product_id: product, ...FLIGHT, budget: line.budget ?? 1_000_000_000, bid_cpm: line.bid_cpm }, NOW);
    }
    sim.advanceTo(END);
    return sim;
  }

  const daysOf = (sim: InventorySimulation, id: string) => sim.booking(id).days;

  it('wins the share of what is left that the landscape gives the bid', () => {
    const seed = landscapeSeed();
    const northstar = seed.placements.find(placement => placement.placement_id === 'northstar')!;
    const sim = market(seed, { n: { bid_cpm: 3 } });
    const days = daysOf(sim, 'n');
    expect(days.length).toBeGreaterThan(20);
    for (const record of days) {
      const auction = record.auction!;
      const expected = winRate(3, dailyMedian(seed, northstar, record.day), 0.35);
      expect(auction.bid_cpm).toBe(3);
      expect(auction.win_rate).toBeCloseTo(expected, 12);
      expect(auction.median_cpm_realised).toBe(dailyMedian(seed, northstar, record.day));
      expect(auction.won).toBe(record.impressions);
      expect(auction.won).toBe(Math.floor(auction.win_rate * auction.remaining + 1e-9));
      expect(auction.limited_by).toBe('win_rate');
    }
  });

  it('repeats the same days from separate seed clones and wobbles the median from day to day', () => {
    const first = market(landscapeSeed(), { n: { bid_cpm: 3 } });
    const second = market(landscapeSeed(), { n: { bid_cpm: 3 } });
    expect(second.state).toEqual(first.state);
    const medians = daysOf(first, 'n').map(record => record.auction!.median_cpm_realised);
    expect(new Set(medians).size).toBeGreaterThan(1);
  });

  it('holds the median still without a daily spread', () => {
    const sim = market(landscapeSeed({ ...LANDSCAPE, daily_sigma: 0 }), { n: { bid_cpm: 3 } });
    for (const record of daysOf(sim, 'n')) expect(record.auction!.median_cpm_realised).toBe(2.62);
  });

  it('charges the bid on every impression won, as the change in rounded cumulative spend', () => {
    const sim = market(landscapeSeed(), { n: { bid_cpm: 3.5 } });
    let exact = 0;
    let rounded = 0;
    for (const record of daysOf(sim, 'n')) {
      exact += (record.auction!.won * 3.5) / 1000;
      const spend = roundMoney(roundMoney(exact) - rounded);
      rounded = roundMoney(exact);
      expect(record.spend).toBe(spend);
      expect(record.impressions).toBeGreaterThan(0);
      expect((record.spend / record.impressions) * 1000).toBeCloseTo(3.5, 1);
    }
    const lower = market(landscapeSeed(), { n: { bid_cpm: 3 } });
    for (const record of daysOf(lower, 'n')) expect((record.spend / record.impressions) * 1000).toBeCloseTo(3, 1);
    expect(sim.booking('n').delivered.spend / sim.booking('n').delivered.impressions)
      .toBeGreaterThan(lower.booking('n').delivered.spend / lower.booking('n').delivered.impressions);
  });

  it('stops a line at its daily budget when the budget buys less than it could win', () => {
    const base = market(landscapeSeed(), { n: { bid_cpm: 3, budget: 1 } });
    const flightDays = base.booking('n').flight_end_day - base.booking('n').flight_start_day;
    const sim = market(landscapeSeed(), { n: { bid_cpm: 3, budget: DAILY_BUDGET * flightDays } });
    for (const record of daysOf(sim, 'n')) {
      expect(record.auction!.limited_by).toBe('budget');
      expect(record.spend).toBeCloseTo(DAILY_BUDGET, 0);
      expect(record.impressions).toBeCloseTo((DAILY_BUDGET * 1000) / 3, -1);
    }
  });

  it('serves each line on what higher bids left', () => {
    const sim = market(landscapeSeed(), { hi: { bid_cpm: 4 }, lo: { bid_cpm: 3 } });
    const high = daysOf(sim, 'hi');
    const low = daysOf(sim, 'lo');
    expect(low.length).toBe(high.length);
    high.forEach((record, i) => {
      expect(low[i].auction!.remaining).toBe(record.auction!.remaining - record.auction!.won);
      expect(record.auction!.won).toBeGreaterThan(0);
    });
  });

  it('wins nothing below the floor and records a win rate of 0', () => {
    const sim = market(landscapeSeed(), { n: { bid_cpm: 1.5 } });
    for (const record of daysOf(sim, 'n')) {
      expect(record.impressions).toBe(0);
      expect(record.spend).toBe(0);
      expect(record.auction).toMatchObject({ bid_cpm: 1.5, win_rate: 0, won: 0 });
    }
  });

  it('leaves guaranteed lines as they are on the shipped season', () => {
    const run = (seed: SeasonSeed) => {
      const sim = InventorySimulation.create(seed, NOW);
      sim.book({ booking_id: 'g', product_id: 'harbor_guaranteed', ...FLIGHT, budget: 100_000, impression_goal: 5_000_000 }, NOW);
      sim.book({ booking_id: 'n', product_id: 'northstar_auction', ...FLIGHT, budget: 1_000_000, bid_cpm: 3 }, NOW);
      sim.advanceTo(END);
      return sim;
    };
    const shipped = run(ADSERVER_US_SEASON);
    const landscape = run(landscapeSeed());
    expect(daysOf(landscape, 'g').length).toBeGreaterThan(20);
    expect(daysOf(landscape, 'g')).toEqual(daysOf(shipped, 'g'));
    expect(daysOf(landscape, 'g').every(record => record.auction === undefined)).toBe(true);
  });

  describe('without a landscape', () => {
    const lines = { hi: { bid_cpm: 4, budget: 60_000 }, lo: { bid_cpm: 3, budget: 60_000 } };

    it('writes no auction record on the shipped season', () => {
      const sim = market(ADSERVER_US_SEASON, lines);
      for (const id of ['hi', 'lo']) {
        expect(daysOf(sim, id).length).toBeGreaterThan(20);
        for (const record of daysOf(sim, id)) expect(Object.keys(record)).not.toContain('auction');
      }
    });

    it('runs as the shipped season when the landscape sits on a placement no line bids on', () => {
      const shipped = market(ADSERVER_US_SEASON, lines);
      const unused = market(landscapeSeed(LANDSCAPE, 'harbor'), lines);
      expect(unused.state).toEqual(shipped.state);
    });

    it('runs as the shipped season for a line only on a placement without a landscape', () => {
      const extended = (landscape: boolean): SeasonSeed => {
        const seed = landscape ? landscapeSeed() : structuredClone(ADSERVER_US_SEASON);
        seed.products.push({
          product_id: 'harbor_auction',
          name: 'Harbor auction',
          description: 'Run of site 300x250 display across Harbor, sold in an open auction.',
          delivery_type: 'non_guaranteed',
          placement_ids: ['harbor'],
        });
        return seed;
      };
      const shipped = market(extended(false), lines, 'harbor_auction');
      const landscaped = market(extended(true), lines, 'harbor_auction');
      expect(daysOf(landscaped, 'hi').length).toBeGreaterThan(20);
      expect(landscaped.state).toEqual(shipped.state);
      for (const record of daysOf(landscaped, 'hi')) expect(Object.keys(record)).not.toContain('auction');
    });
  });
});

describe('bid landscape: forecasts', () => {
  const at = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
  const NOW = Date.parse('2026-11-30T12:00:00Z');
  const FLIGHT = { flight_start_ms: at('2026-12-01'), flight_end_ms: at('2026-12-30') };

  // Win rates of the 2.62 / 0.35 landscape, computed with `erf` outside the engine.
  const W_AT_FLOOR = 0.2202035021966981;
  const W_AT_3 = 0.650609173997143;

  const stripped = (seed: SeasonSeed): SeasonSeed => {
    const clone = structuredClone(seed);
    for (const placement of clone.placements) delete placement.bid_landscape;
    return clone;
  };
  const sims = (seed: SeasonSeed) => InventorySimulation.create(seed, NOW);

  describe('on a season whose auction placement has a landscape', () => {
    const landscape = withLandscape(ADSERVER_US_SEASON, LANDSCAPE, 'northstar');
    const query = { product_id: 'northstar_auction', ...FLIGHT, budget: 1_000_000_000 };

    it('weights what is available by the win rate of the bid, at 3 and at the floor', () => {
      const shipped = sims(ADSERVER_US_SEASON).forecast({ ...query, bid_cpm: 3 }, NOW);
      expect(shipped.available).toBeGreaterThan(1_000_000);
      for (const [bid, w] of [[3, W_AT_3], [2, W_AT_FLOOR]] as const) {
        const forecast = sims(landscape).forecast({ ...query, bid_cpm: bid }, NOW);
        expect(Math.abs(forecast.available - Math.round(w * shipped.available))).toBeLessThanOrEqual(1);
        expect(forecast.impressions).toBe(forecast.available);
      }
    });

    it('forecasts nothing below the floor', () => {
      const forecast = sims(landscape).forecast({ ...query, bid_cpm: 1.5 }, NOW);
      expect(forecast).toMatchObject({ available: 0, impressions: 0, low: 0, high: 0, spend: 0 });
      expect(forecast.capacity).toBeGreaterThan(0);
    });

    it('caps impressions at what the budget buys and keeps low and high around them', () => {
      const shipped = sims(ADSERVER_US_SEASON).forecast({ ...query, bid_cpm: 3 }, NOW);
      const open = sims(landscape).forecast({ ...query, bid_cpm: 3 }, NOW);
      const budget = 1500;
      const capped = sims(landscape).forecast({ ...query, budget, bid_cpm: 3 }, NOW);
      expect(capped.available).toBe(open.available);
      expect(capped.impressions).toBe(Math.floor((budget * 1000) / 3));
      expect(capped.impressions).toBeLessThan(capped.available);
      expect(capped.low).toBeLessThanOrEqual(capped.impressions);
      expect(capped.high).toBeGreaterThanOrEqual(capped.impressions);
      expect(open.low).toBeLessThanOrEqual(open.impressions);
      expect(open.high).toBeGreaterThanOrEqual(open.impressions);
      expect(open.capacity).toBe(shipped.capacity);
      expect(open.booked).toBe(shipped.booked);
    });

    it('does not move with the daily spread', () => {
      const steady = sims(withLandscape(ADSERVER_US_SEASON, { ...LANDSCAPE, daily_sigma: 0 }, 'northstar'));
      const wobbly = sims(withLandscape(ADSERVER_US_SEASON, { ...LANDSCAPE, daily_sigma: 0.05 }, 'northstar'));
      expect(wobbly.forecast({ ...query, bid_cpm: 3 }, NOW)).toEqual(steady.forecast({ ...query, bid_cpm: 3 }, NOW));
    });

    it('does not move with a clearing price shift, nor does the price guidance', () => {
      const control = sims(landscape);
      const shifted = sims(landscape);
      shifted.setClearingPriceShift({ shift_id: 'squeeze', shift: 0.5, start_date: '2026-12-01', end_date: '2026-12-30' }, NOW);
      for (const bid_cpm of [2, 3, 4]) {
        expect(shifted.forecast({ ...query, bid_cpm }, NOW)).toEqual(control.forecast({ ...query, bid_cpm }, NOW));
      }
      const product = landscape.products.find(candidate => candidate.product_id === 'northstar_auction')!;
      expect(priceGuidance(shifted.seed, product)).toEqual(priceGuidance(control.seed, product));
    });

    it('is untouched on the guaranteed products of the season', () => {
      for (const product_id of ['harbor_guaranteed', 'meridian_guaranteed']) {
        const guaranteed = { product_id, ...FLIGHT, budget: 100_000 };
        expect(sims(landscape).forecast(guaranteed, NOW)).toEqual(sims(ADSERVER_US_SEASON).forecast(guaranteed, NOW));
      }
    });
  });

  describe('against bookings and mixed placements', () => {
    const seed = fixtureSeed();
    const plain = stripped(seed);
    const GOAL = { booking_id: 'g', product_id: 'banner_guaranteed', ...FLIGHT, budget: 100_000, impression_goal: 1_500_000 };
    const BID = 3;
    const BUDGET = 2000;

    const forecastOn = (season: SeasonSeed, productId: string, extra: { bid_cpm?: number; budget?: number } = {}) => {
      const sim = sims(season);
      sim.book(GOAL, NOW);
      return sim.forecast({ product_id: productId, ...FLIGHT, ...extra }, NOW);
    };

    it('weights only what the bookings left on a placement with a landscape', () => {
      const raw = forecastOn(plain, 'banner_auction');
      const forecast = forecastOn(seed, 'banner_auction', { bid_cpm: BID });
      // The booking holds part of the banner; weighting the whole forecast and then subtracting the booking would land far from the residual's weight.
      expect(raw.booked).toBeGreaterThan(1_000_000);
      expect(raw.available).toBe(raw.capacity - raw.booked);
      expect(Math.abs(forecast.available - Math.round(W_AT_3 * raw.available))).toBeLessThanOrEqual(1);
      expect(Math.abs(forecast.available - Math.round(W_AT_3 * raw.capacity - raw.booked))).toBeGreaterThan(100_000);
      expect(forecast.capacity).toBe(raw.capacity);
      expect(forecast.booked).toBe(raw.booked);
    });

    it('counts a placement without a landscape in full beside one with', () => {
      const rawBanner = forecastOn(plain, 'banner_auction');
      const rawSidebar = forecastOn(plain, 'sidebar_auction');
      const rawSite = forecastOn(plain, 'site_auction');
      expect(rawSite.available).toBe(rawBanner.available + rawSidebar.available);
      // The sidebar is nobody's booking and has no landscape: the bid does not thin it.
      expect(rawSidebar.available).toBe(rawSidebar.capacity);

      const handComputed = W_AT_3 * rawBanner.available + rawSidebar.available;
      const site = forecastOn(seed, 'site_auction', { bid_cpm: BID });
      expect(Math.abs(site.available - Math.round(handComputed))).toBeLessThanOrEqual(1);
      expect(forecastOn(seed, 'sidebar_auction', { bid_cpm: BID }).available).toBe(rawSidebar.available);
      expect(site.capacity).toBe(rawSite.capacity);
      expect(site.booked).toBe(rawSite.booked);
    });

    it('is the smaller of the weighted residual and what the budget buys', () => {
      const rawBanner = forecastOn(plain, 'banner_auction');
      const rawSidebar = forecastOn(plain, 'sidebar_auction');
      const weighted = W_AT_3 * rawBanner.available + rawSidebar.available;
      const affordable = Math.floor((BUDGET * 1000) / BID);
      expect(affordable).toBeLessThan(weighted);
      const capped = forecastOn(seed, 'site_auction', { bid_cpm: BID, budget: BUDGET });
      expect(capped.impressions).toBe(affordable);
      expect(capped.spend).toBe(BUDGET);
      expect(Math.abs(capped.available - Math.round(weighted))).toBeLessThanOrEqual(1);
      expect(capped.low).toBeLessThanOrEqual(affordable);
      expect(capped.high).toBeLessThanOrEqual(affordable);

      const open = forecastOn(seed, 'site_auction', { bid_cpm: BID });
      expect(open.impressions).toBe(open.available);
      expect(open.low).toBeLessThanOrEqual(open.impressions);
      expect(open.high).toBeGreaterThanOrEqual(open.impressions);
    });

    it('wins nothing below the floor on any placement, and all of a placement without a landscape from its floor up', () => {
      const rawSidebar = forecastOn(plain, 'sidebar_auction');
      const rawBanner = forecastOn(plain, 'banner_auction');
      for (const product_id of ['banner_auction', 'sidebar_auction', 'site_auction']) {
        expect(forecastOn(seed, product_id, { bid_cpm: 1.5 })).toMatchObject({ available: 0, impressions: 0, low: 0, high: 0 });
      }
      const atFloor = forecastOn(seed, 'site_auction', { bid_cpm: 2 });
      expect(Math.abs(atFloor.available - Math.round(W_AT_FLOOR * rawBanner.available + rawSidebar.available))).toBeLessThanOrEqual(1);
      expect(forecastOn(seed, 'sidebar_auction', { bid_cpm: 2 }).available).toBe(rawSidebar.available);
    });

    it('leaves goal and share-of-voice forecasts as on the season without a landscape', () => {
      const withShare = (season: SeasonSeed): SeasonSeed => {
        const clone = structuredClone(season);
        clone.products.push({
          product_id: 'banner_takeover',
          name: 'Banner takeover',
          description: 'Half the banner impressions',
          delivery_type: 'guaranteed',
          placement_ids: ['banner'],
          rate_cpm: 10,
          share_of_voice: 0.5,
        });
        return clone;
      };
      const forecastWith = (season: SeasonSeed, product_id: string, booked: boolean) => {
        const sim = sims(withShare(season));
        if (booked) sim.book(GOAL, NOW);
        return sim.forecast({ product_id, ...FLIGHT, budget: 50_000 }, NOW);
      };
      for (const product_id of ['banner_guaranteed', 'banner_takeover']) {
        expect(forecastWith(seed, product_id, false).available).toBeGreaterThan(0);
        for (const booked of [false, true]) {
          expect(forecastWith(seed, product_id, booked)).toEqual(forecastWith(plain, product_id, booked));
        }
      }
      // A bid on a guaranteed product changes nothing either.
      expect(forecastOn(seed, 'banner_guaranteed', { bid_cpm: BID })).toEqual(forecastOn(plain, 'banner_guaranteed', { bid_cpm: BID }));
    });

    it('reads the plain forecast when no bid is given', () => {
      expect(forecastOn(seed, 'site_auction')).toEqual(forecastOn(plain, 'site_auction'));
    });
  });
});

describe('bid landscape: simulation truth', () => {
  const at = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
  const NOW = Date.parse('2026-11-30T12:00:00Z');
  const FLIGHT = { flight_start_ms: at('2026-12-01'), flight_end_ms: at('2026-12-30') };
  const after = (date: string) => at(date) + 24 * 3_600_000;
  const dayOf = (seed: SeasonSeed, date: string) => trafficFor(seed).calendar.dayOfDate(date);
  const window = (seed: SeasonSeed, from: string, to: string) => ({ startDay: dayOf(seed, from), endDay: dayOf(seed, to) });
  const seed = withLandscape(ADSERVER_US_SEASON, LANDSCAPE, 'northstar');

  function run(through: string, shifts: Array<{ shift_id: string; shift: number }> = []): InventorySimulation {
    const sim = InventorySimulation.create(seed, NOW);
    sim.book({ booking_id: 'n', product_id: 'northstar_auction', ...FLIGHT, budget: 1_000_000_000, bid_cpm: 3 }, NOW);
    sim.book({ booking_id: 'g', product_id: 'harbor_guaranteed', ...FLIGHT, budget: 100_000, impression_goal: 5_000_000 }, NOW);
    for (const shift of shifts) sim.setClearingPriceShift({ ...shift, start_date: '2026-12-01', end_date: '2026-12-30' }, NOW);
    sim.advanceTo(after(through));
    return sim;
  }

  describe('bid_landscape', () => {
    it('lists each landscape placement in seed order with its floor and lognormal distribution', () => {
      const clone = withLandscape(withLandscape(ADSERVER_US_SEASON, LANDSCAPE, 'harbor'), { median_cpm: 4, sigma: 0.2, daily_sigma: 0 }, 'northstar');
      const truth = simulationTruth(InventorySimulation.create(clone, NOW));
      const expected = clone.placements
        .filter(placement => placement.bid_landscape !== undefined)
        .map(placement => ({
          placement_id: placement.placement_id,
          distribution: 'lognormal',
          median_cpm: placement.bid_landscape!.median_cpm,
          sigma: placement.bid_landscape!.sigma,
          daily_sigma: placement.bid_landscape!.daily_sigma,
          floor_cpm: placement.floor_cpm,
        }));
      expect(expected.map(entry => entry.placement_id)).toEqual(['northstar', 'harbor']);
      expect(truth.bid_landscape).toEqual(expected);
    });

    it('reads the landscape off the simulation\'s own seed, not the shipped one', () => {
      const truth = simulationTruth(InventorySimulation.create(seed, NOW));
      expect(truth.bid_landscape).toEqual([
        { placement_id: 'northstar', distribution: 'lognormal', ...LANDSCAPE, floor_cpm: 2 },
      ]);
    });

    it.each(SHIPPED)('is absent on %s, with no key at all', (_name, shipped) => {
      const truth = simulationTruth(InventorySimulation.create(shipped, NOW));
      expect(Object.keys(truth)).not.toContain('bid_landscape');
      expect(Object.keys(truth)).not.toContain('clearing_price_shifts');
    });

    it('does not change when the market runs', () => {
      const before = simulationTruth(InventorySimulation.create(seed, NOW)).bid_landscape;
      expect(simulationTruth(run('2026-12-05')).bid_landscape).toEqual(before);
    });
  });

  describe('clearing_price_shifts', () => {
    it('is absent while the market holds none', () => {
      expect(Object.keys(simulationTruth(run('2026-12-05')))).not.toContain('clearing_price_shifts');
    });

    it('copies each shift with what it has lost, which is more than 0 after a faulted day', () => {
      const sim = run('2026-12-05', [{ shift_id: 'squeeze', shift: 0.4 }]);
      const truth = simulationTruth(sim);
      expect(truth.clearing_price_shifts).toEqual(sim.clearingPriceShifts());
      expect(truth.clearing_price_shifts![0].lost_impressions).toBeGreaterThan(0);
      truth.clearing_price_shifts![0].lost_impressions = -1;
      expect(sim.clearingPriceShifts()[0].lost_impressions).toBeGreaterThan(0);
    });

    it('reports 0 lost before any faulted day has run', () => {
      const sim = InventorySimulation.create(seed, NOW);
      sim.setClearingPriceShift({ shift_id: 'squeeze', shift: 0.4, start_date: '2026-12-01', end_date: '2026-12-30' }, NOW);
      expect(simulationTruth(sim).clearing_price_shifts).toEqual([
        expect.objectContaining({ shift_id: 'squeeze', lost_impressions: 0 }),
      ]);
    });
  });

  describe('auction_days', () => {
    const sim = run('2026-12-05');
    const days = (options = window(seed, '2026-12-01', '2026-12-31')) =>
      Object.fromEntries(simulationTruth(sim, { auctionDays: options }).bookings.map(booking => [booking.booking_id, booking]));

    it('gives an auction booking one entry per served day in the window, copied from the stored records', () => {
      const entries = days().n.auction_days!;
      const stored = sim.booking('n').days;
      expect(entries.map(entry => entry.date)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05']);
      expect(entries).toEqual(
        stored.map(record => {
          const { bid_cpm, median_cpm_realised, win_rate, remaining, won, limited_by } = record.auction!;
          return { date: record.date, bid_cpm, median_cpm_realised, win_rate, remaining, won, limited_by };
        }),
      );
      expect(entries.every(entry => entry.limited_by === 'win_rate' && entry.won > 0)).toBe(true);
    });

    it('gives goal and share-of-voice bookings none, as no key', () => {
      const truth = days();
      expect(Object.keys(truth.g)).not.toContain('auction_days');
    });

    it('gives an auction booking none when none of its placements has a landscape, but [] when one does and no day falls in the window', () => {
      const mixed = structuredClone(seed);
      mixed.products.push({ product_id: 'harbor_auction', name: 'Harbor auction', description: 'Harbor, auctioned.', delivery_type: 'non_guaranteed', placement_ids: ['harbor'] });
      const both = InventorySimulation.create(mixed, NOW);
      both.book({ booking_id: 'n', product_id: 'northstar_auction', ...FLIGHT, budget: 1_000_000_000, bid_cpm: 3 }, NOW);
      both.book({ booking_id: 'h', product_id: 'harbor_auction', ...FLIGHT, budget: 1_000_000_000, bid_cpm: 3 }, NOW);
      both.advanceTo(after('2026-12-05'));
      const byId = (options: { startDay: number; endDay: number }) =>
        Object.fromEntries(simulationTruth(both, { auctionDays: options }).bookings.map(booking => [booking.booking_id, booking]));
      const inWindow = byId(window(mixed, '2026-12-01', '2026-12-31'));
      expect(inWindow.n.auction_days).toHaveLength(5);
      expect(Object.keys(inWindow.h)).not.toContain('auction_days');
      const outside = byId(window(mixed, '2026-12-08', '2026-12-20'));
      expect(outside.n.auction_days).toEqual([]);
      expect(Object.keys(outside.h)).not.toContain('auction_days');
    });

    it('adds no key without the option, and leaves the rest of the truth as it was', () => {
      const plain = simulationTruth(sim);
      expect(plain.bookings.every(booking => !('auction_days' in booking))).toBe(true);
      const withDays = simulationTruth(sim, { auctionDays: window(seed, '2026-12-01', '2026-12-31') });
      expect({ ...withDays, bookings: withDays.bookings.map(({ auction_days: _days, ...rest }) => rest) }).toEqual(plain);
    });

    it('clips the window to the processed days and to its own bounds', () => {
      expect(days(window(seed, '2026-12-03', '2026-12-31')).n.auction_days!.map(entry => entry.date)).toEqual(['2026-12-03', '2026-12-04', '2026-12-05']);
      expect(days(window(seed, '2026-12-02', '2026-12-04')).n.auction_days!.map(entry => entry.date)).toEqual(['2026-12-02', '2026-12-03']);
      expect(days({ startDay: -5, endDay: dayOf(seed, '2026-12-02') }).n.auction_days!.map(entry => entry.date)).toEqual(['2026-12-01']);
      expect(days(window(seed, '2026-12-08', '2026-12-20')).n.auction_days).toEqual([]);
    });

    it('shows the new bid from the day it changed', () => {
      const changed = run('2026-12-03');
      changed.update('n', { bid_cpm: 4 }, after('2026-12-03'));
      changed.advanceTo(after('2026-12-05'));
      const entries = simulationTruth(changed, { auctionDays: window(seed, '2026-12-01', '2026-12-31') }).bookings.find(b => b.booking_id === 'n')!.auction_days!;
      expect(entries.map(entry => [entry.date, entry.bid_cpm])).toEqual([
        ['2026-12-01', 3],
        ['2026-12-02', 3],
        ['2026-12-03', 3],
        ['2026-12-04', 4],
        ['2026-12-05', 4],
      ]);
    });

    it('marks a line held by its daily budget', () => {
      const budgeted = InventorySimulation.create(seed, NOW);
      budgeted.book({ booking_id: 'n', product_id: 'northstar_auction', ...FLIGHT, budget: 600 * 29, bid_cpm: 3 }, NOW);
      budgeted.advanceTo(after('2026-12-03'));
      const entries = simulationTruth(budgeted, { auctionDays: window(seed, '2026-12-01', '2026-12-31') }).bookings[0].auction_days!;
      expect(entries).toHaveLength(3);
      expect(entries.every(entry => entry.limited_by === 'budget')).toBe(true);
    });

    it('keeps the true win rate on the days after the budget is spent, with nothing won', () => {
      const spent = InventorySimulation.create(seed, NOW);
      spent.book({ booking_id: 'n', product_id: 'northstar_auction', ...FLIGHT, budget: 1_000_000_000, bid_cpm: 3 }, NOW);
      spent.advanceTo(after('2026-12-02'));
      spent.update('n', { budget: 1 }, after('2026-12-02'));
      spent.advanceTo(after('2026-12-05'));
      const entries = simulationTruth(spent, { auctionDays: window(seed, '2026-12-01', '2026-12-31') }).bookings[0].auction_days!;
      const idle = entries.filter(entry => entry.won === 0);
      expect(idle.map(entry => entry.date)).toEqual(['2026-12-03', '2026-12-04', '2026-12-05']);
      expect(entries.filter(entry => entry.won > 0).length).toBeGreaterThan(0);
      for (const entry of idle) {
        expect(entry.limited_by).toBe('budget');
        expect(entry.win_rate).toBeGreaterThan(0);
        expect(entry.remaining).toBeGreaterThan(0);
      }
    });

    it('reports the shifted median on the days a shift covers', () => {
      const shifted = run('2026-12-03', [{ shift_id: 'squeeze', shift: 0.5 }]);
      const control = run('2026-12-03');
      const window3 = window(seed, '2026-12-01', '2026-12-31');
      const a = simulationTruth(shifted, { auctionDays: window3 }).bookings.find(b => b.booking_id === 'n')!.auction_days!;
      const b = simulationTruth(control, { auctionDays: window3 }).bookings.find(b => b.booking_id === 'n')!.auction_days!;
      a.forEach((entry, i) => {
        expect(entry.median_cpm_realised).toBeCloseTo(b[i].median_cpm_realised * 1.5, 12);
        expect(entry.win_rate).toBeLessThan(b[i].win_rate);
      });
    });

    it('is absent on every booking of a shipped season, even when asked for', () => {
      const shipped = InventorySimulation.create(ADSERVER_US_SEASON, NOW);
      shipped.book({ booking_id: 'n', product_id: 'northstar_auction', ...FLIGHT, budget: 1_000_000, bid_cpm: 3 }, NOW);
      shipped.advanceTo(after('2026-12-05'));
      const truth = simulationTruth(shipped, { auctionDays: window(ADSERVER_US_SEASON, '2026-12-01', '2026-12-31') });
      expect(truth.bookings.every(booking => !('auction_days' in booking))).toBe(true);
      expect(truth).toEqual(simulationTruth(shipped));
    });

    it('respects the bookingIds filter and combines with dailyActuals', () => {
      const truth = simulationTruth(sim, {
        bookingIds: ['n'],
        auctionDays: window(seed, '2026-12-01', '2026-12-31'),
        dailyActuals: window(seed, '2026-12-01', '2026-12-03'),
      });
      expect(truth.bookings.map(booking => booking.booking_id)).toEqual(['n']);
      expect(truth.bookings[0].auction_days).toHaveLength(5);
      expect(truth.dailyActuals!.cell_daily_actuals).toHaveLength(2);
    });
  });
});
