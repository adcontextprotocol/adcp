/**
 * The optional bid landscape of a placement: bounds and presence checks, the
 * win rate it implies, its seeded day-to-day wobble and the price guidance
 * a product publishes from it.
 */
import { standardNormal } from './rng.js';
import type { SeedProblem } from './traffic.js';
import type { SeasonSeed, SeedPlacement, SeedProduct } from './types.js';

/** The largest median competing CPM. */
const MAX_MEDIAN_CPM = 10_000;

/** The largest spread of a log-price draw (`sigma`, `daily_sigma`): `exp` of a draw stays finite. */
const MAX_LANDSCAPE_SIGMA = 5;

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** Every problem with the bid landscapes of a seed, each with its season-file path.
 * Each check is positive, so a missing or NaN value fails. */
export function bidLandscapeProblems(seed: SeasonSeed): SeedProblem[] {
  const problems: SeedProblem[] = [];
  seed.placements.forEach((placement, i) => {
    const landscape = placement.bid_landscape;
    if (landscape === undefined) return;
    const at = `placements[${i}].bid_landscape`;
    if (landscape === null || typeof landscape !== 'object') {
      problems.push({ path: at, message: 'must be an object' });
      return;
    }
    if (!(finite(landscape.median_cpm) && landscape.median_cpm > 0 && landscape.median_cpm <= MAX_MEDIAN_CPM)) {
      problems.push({ path: `${at}.median_cpm`, message: `must be above 0 and at most ${MAX_MEDIAN_CPM}` });
    }
    if (!(finite(landscape.sigma) && landscape.sigma > 0 && landscape.sigma <= MAX_LANDSCAPE_SIGMA)) {
      problems.push({ path: `${at}.sigma`, message: `must be above 0 and at most ${MAX_LANDSCAPE_SIGMA}` });
    }
    if (!(finite(landscape.daily_sigma) && landscape.daily_sigma >= 0 && landscape.daily_sigma <= MAX_LANDSCAPE_SIGMA)) {
      problems.push({ path: `${at}.daily_sigma`, message: `must be 0 or more and at most ${MAX_LANDSCAPE_SIGMA}` });
    }
  });
  return problems;
}

/** Whether any placement of the season has a bid landscape. */
export function seasonHasBidLandscape(seed: SeasonSeed): boolean {
  return seed.placements.some(placement => placement.bid_landscape !== undefined);
}

/**
 * The standard normal CDF, Hart's algorithm 5666 in double precision as published by
 * G. West, "Better approximations to cumulative normal functions" (2005). A rational
 * approximation using only arithmetic and one `Math.exp`, accurate to about 1e-15
 * over the whole line and exactly 0.5 at 0.
 */
export function normalCdf(x: number): number {
  const z = Math.abs(x);
  let tail = 0;
  if (z <= 37) {
    const e = Math.exp((-z * z) / 2);
    if (z < 7.07106781186547) {
      let n = 3.52624965998911e-2 * z + 0.700383064443688;
      n = n * z + 6.37396220353165;
      n = n * z + 33.912866078383;
      n = n * z + 112.079291497871;
      n = n * z + 221.213596169931;
      n = n * z + 220.206867912376;
      let d = 8.83883476483184e-2 * z + 1.75566716318264;
      d = d * z + 16.064177579207;
      d = d * z + 86.7807322029461;
      d = d * z + 296.564248779674;
      d = d * z + 637.333633378831;
      d = d * z + 793.826512519948;
      d = d * z + 440.413735824752;
      tail = (e * n) / d;
    } else {
      let b = z + 0.65;
      b = z + 4 / b;
      b = z + 3 / b;
      b = z + 2 / b;
      b = z + 1 / b;
      tail = e / b / 2.506628274631;
    }
  }
  return x > 0 ? 1 - tail : tail;
}

/** The share of impressions a bid wins against competing clearing prices lognormal around `median`:
 * the chance a draw falls below the bid. 0 for a bid that is not positive. */
export function winRate(bid: number, median: number, sigma: number): number {
  if (!(bid > 0)) return 0;
  return normalCdf((Math.log(bid) - Math.log(median)) / sigma);
}

/**
 * The median competing clearing CPM of a placement with a landscape on a day: its
 * `median_cpm` times a seeded lognormal wobble of spread `daily_sigma`. Each value is a pure
 * function of the seed, placement and day, so it depends on no booking, bid or call order.
 * The draw is the engine's normal (Irwin-Hall, bounded to +-6), so the wobble stays within
 * `exp(+-6 * daily_sigma)` of the median.
 */
export function dailyMedian(seed: SeasonSeed, placement: SeedPlacement, day: number): number {
  const landscape = placement.bid_landscape!;
  if (!(landscape.daily_sigma > 0)) return landscape.median_cpm;
  return landscape.median_cpm * Math.exp(landscape.daily_sigma * standardNormal(`${seed.rng_seed}|bid-day|${placement.placement_id}|${day}`));
}

/** Standard normal quantiles of the published percentiles. */
export const GUIDANCE_Z = {
  p25: -0.6744897501960817,
  p50: 0,
  p75: 0.6744897501960817,
  p90: 1.2815515655446004,
} as const;

/** The competing clearing price percentiles a product publishes, in CPM, and its floor. */
export interface PriceGuidance {
  floor: number;
  p25: number;
  p50: number;
  p75: number;
  p90: number;
}

/**
 * The competing clearing price percentiles of an auction product, from its placements'
 * baseline landscape (no wobble, no fault). Published only when every placement of the
 * product has a landscape and all share one median and sigma; otherwise there is no single
 * distribution to describe and nothing is published. Values are in cents and never below
 * the product's lowest placement floor, since a winning price cannot be.
 */
export function priceGuidance(seed: SeasonSeed, product: SeedProduct): PriceGuidance | undefined {
  if (product.delivery_type !== 'non_guaranteed' || product.placement_ids.length === 0) return undefined;
  const placements = product.placement_ids.map(id => seed.placements.find(placement => placement.placement_id === id));
  const first = placements[0]?.bid_landscape;
  if (first === undefined) return undefined;
  for (const placement of placements) {
    const landscape = placement?.bid_landscape;
    if (landscape === undefined || landscape.median_cpm !== first.median_cpm || landscape.sigma !== first.sigma) return undefined;
  }
  const floor = Math.min(...placements.map(placement => placement!.floor_cpm));
  const at = (z: number) => Math.max(floor, Math.round(first.median_cpm * Math.exp(first.sigma * z) * 100) / 100);
  return { floor, p25: at(GUIDANCE_Z.p25), p50: at(GUIDANCE_Z.p50), p75: at(GUIDANCE_Z.p75), p90: at(GUIDANCE_Z.p90) };
}
