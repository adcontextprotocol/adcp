/**
 * The optional bid landscape of a placement: bounds and presence checks, the
 * win rate it implies, its seeded day-to-day wobble and the price guidance
 * a product publishes from it.
 */
import { EPSILON, supplyOf, takeEqualShare, weightedShare, type BidRequest, type CellCounts } from './allocation.js';
import { standardNormal } from './rng.js';
import type { SeasonTraffic, SeedProblem } from './traffic.js';
import type { AuctionDay, ClearingPriceShift, SeasonSeed, SeedBidLandscape, SeedPlacement, SeedProduct } from './types.js';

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
 * The share of a cell's impressions a bid wins on the baseline landscape, the one a forecast
 * reads: the placement's own `median_cpm` with no daily wobble and no shift. 0 when the bid is
 * below the cell's floor, as in the auction; 1 for a cell whose placement has no landscape.
 */
export function baselineWinRateOf(traffic: SeasonTraffic, cell: number, bid: number): number {
  if (bid + EPSILON < traffic.floorOf(cell)) return 0;
  const landscape = traffic.placements.get(traffic.placementOf(cell))?.bid_landscape;
  return landscape === undefined ? 1 : winRate(bid, landscape.median_cpm, landscape.sigma);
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

/** What `allocateLandscapeAuction` reads of a market on one day. */
export interface AuctionDayMarket {
  /** Placement of a cell's slot. */
  placementOf(cell: number): string;
  landscapeOf(placementId: string): SeedBidLandscape | undefined;
  /** The placement's median today, wobble applied, before any shift. */
  baseMedianOf(placementId: string): number;
  /** Shifts covering the cell today, in shift_id order. */
  shiftsCovering(cell: number): readonly ClearingPriceShift[];
}

export interface LandscapeAuctionResult {
  taken: CellCounts;
  /** Present when any of the line's cells has a landscape. */
  record?: AuctionDay;
  /** Per shift covering an eligible landscape cell of the line: what the line would have won
   * without that one shift (every other shift kept) minus what it won. Counters of overlapping
   * shifts need not add up to the loss of all of them together. */
  lost?: Map<string, number>;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** What one auction line could win on the supply left to it: per landscape placement the floor of the
 * weighted total, whole impressions spread by weight, and every cell of a placement without a
 * landscape in full. */
function winnable(
  remaining: CellCounts,
  eligible: readonly number[],
  bid: number,
  market: AuctionDayMarket,
  medianOf: (cell: number) => number,
): { pool: CellCounts; total: number; weighted: number } {
  const groups = new Map<string, number[]>();
  for (const cell of [...new Set(eligible)].sort((a, b) => a - b)) {
    const placementId = market.placementOf(cell);
    const group = groups.get(placementId);
    if (group) group.push(cell);
    else groups.set(placementId, [cell]);
  }
  const pool: CellCounts = new Map();
  let total = 0;
  let weighted = 0;
  for (const [placementId, cells] of groups) {
    const landscape = market.landscapeOf(placementId);
    if (landscape === undefined) {
      for (const cell of cells) {
        const available = remaining.get(cell) ?? 0;
        if (available <= 0) continue;
        pool.set(cell, available);
        total += available;
        weighted += available;
      }
      continue;
    }
    const weights = new Map(cells.map(cell => [cell, winRate(bid, medianOf(cell), landscape.sigma)]));
    let mass = 0;
    for (const cell of cells) mass += (weights.get(cell) ?? 0) * (remaining.get(cell) ?? 0);
    weighted += mass;
    const share = weightedShare(remaining, cells, cell => weights.get(cell) ?? 0, Math.floor(mass + EPSILON));
    for (const [cell, count] of share) {
      pool.set(cell, count);
      total += count;
    }
  }
  return { pool, total, weighted };
}

/**
 * The median competing clearing CPM a line faced: the common realised median of its landscape
 * cells, or for cells that differ their geometric mean weighted by the supply each had left
 * (unweighted over the distinct medians when none had any).
 */
function summaryMedian(cells: readonly number[], remaining: CellCounts, medianOf: (cell: number) => number): number {
  const medians = cells.map(cell => ({ median: medianOf(cell), supply: remaining.get(cell) ?? 0 }));
  const first = medians[0].median;
  if (medians.every(entry => entry.median === first)) return first;
  const supply = medians.reduce((sum, entry) => sum + entry.supply, 0);
  if (supply > 0) {
    return Math.exp(medians.reduce((sum, entry) => sum + entry.supply * Math.log(entry.median), 0) / supply);
  }
  const distinct = [...new Set(medians.map(entry => entry.median))];
  return Math.exp(distinct.reduce((sum, median) => sum + Math.log(median), 0) / distinct.length);
}

/**
 * First-price allocation of what guaranteed bookings left, against a bid landscape. Highest bid
 * first, ties by id; each line works on what earlier lines left. On a cell with a landscape a line
 * can win the share `winRate(bid, realised median, sigma)` of what is left, so per placement it
 * can win the floor of the weighted total (spread by weight); a cell without a landscape is won in
 * full. The line then takes at most what its daily budget buys as an equal share of those winnable
 * cells, and only cells whose floor its bid meets take part. A line with no landscape cell gets
 * exactly what `allocateAuction` gives it and no record.
 *
 * A line with a landscape cell gets a record. `won` is the auction win: a later
 * `win_share_cut` trims it, it does not change it. For each shift covering an eligible landscape
 * cell, the line is rerun on the same supply and budget without that shift alone.
 */
export function allocateLandscapeAuction(
  remaining: CellCounts,
  requests: readonly BidRequest[],
  floorOf: (cell: number) => number,
  market: AuctionDayMarket,
): Map<string, LandscapeAuctionResult> {
  const ordered = [...requests].sort((a, b) => b.bid_cpm - a.bid_cpm || compareIds(a.id, b.id));
  const result = new Map<string, LandscapeAuctionResult>();
  for (const request of ordered) {
    const bid = request.bid_cpm;
    const landscapeCells = [...new Set(request.cells)]
      .sort((a, b) => a - b)
      .filter(cell => market.landscapeOf(market.placementOf(cell)) !== undefined);
    const medianWithout = (excluded?: string) => (cell: number) => {
      let median = market.baseMedianOf(market.placementOf(cell));
      for (const shift of market.shiftsCovering(cell)) {
        if (shift.shift_id !== excluded) median *= 1 + shift.shift;
      }
      return median;
    };
    const medianOf = medianWithout();
    const seen = supplyOf(remaining, request.cells);
    const summary = landscapeCells.length > 0 ? summaryMedian(landscapeCells, remaining, medianOf) : 0;

    if (bid <= 0) {
      const entry: LandscapeAuctionResult = { taken: new Map() };
      if (landscapeCells.length > 0) {
        entry.record = {
          bid_cpm: bid,
          median_cpm_realised: summary,
          win_rate: 0,
          remaining: seen,
          won: 0,
          limited_by: 'budget',
        };
      }
      result.set(request.id, entry);
      continue;
    }

    const eligible = request.cells.filter(cell => bid + EPSILON >= floorOf(cell));
    // A line with no budget left wins nothing, but its record still says what the bid could have won.
    const spent = request.daily_budget <= 0;
    const affordable = spent ? 0 : Math.floor((request.daily_budget * 1000) / bid + EPSILON);
    if (landscapeCells.length === 0) {
      result.set(request.id, { taken: takeEqualShare(remaining, eligible, affordable) });
      continue;
    }

    const reachable = winnable(remaining, eligible, bid, market, medianOf);
    const taken = takeEqualShare(reachable.pool, eligible, affordable);
    const won = [...taken.values()].reduce((sum, count) => sum + count, 0);

    const shiftIds = new Set<string>();
    for (const cell of eligible) {
      if (market.landscapeOf(market.placementOf(cell)) === undefined) continue;
      for (const shift of market.shiftsCovering(cell)) shiftIds.add(shift.shift_id);
    }
    let lost: Map<string, number> | undefined;
    if (shiftIds.size > 0) {
      lost = new Map();
      for (const shiftId of [...shiftIds].sort(compareIds)) {
        const without = winnable(remaining, eligible, bid, market, medianWithout(shiftId));
        lost.set(shiftId, Math.max(0, Math.min(affordable, without.total) - won));
      }
    }

    for (const [cell, count] of taken) remaining.set(cell, (remaining.get(cell) ?? 0) - count);
    const entry: LandscapeAuctionResult = {
      taken,
      record: {
        bid_cpm: bid,
        median_cpm_realised: summary,
        win_rate: seen > 0 ? reachable.weighted / seen : 0,
        remaining: seen,
        won,
        limited_by: spent || affordable < reachable.total ? 'budget' : 'win_rate',
      },
    };
    if (lost) entry.lost = lost;
    result.set(request.id, entry);
  }
  return result;
}
