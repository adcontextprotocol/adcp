/**
 * The bid landscape: an optional per-placement description of the competing
 * clearing prices an auction line faces. This file covers the seed side:
 * validation and the guarantee that a season without one is untouched.
 */
import { describe, expect, it } from 'vitest';
import {
  ADSERVER_SEASON,
  ADSERVER_US_SEASON,
  CONTENT_SEASON,
  EngineError,
  SeasonTraffic,
  bidLandscapeProblems,
  seasonHasBidLandscape,
  trafficFor,
  type SeasonSeed,
  type SeedBidLandscape,
} from '../../src/training-agent/inventory-sim/engine/index.js';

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
