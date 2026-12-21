/**
 * The optional bid landscape of a placement: bounds and presence checks.
 */
import type { SeedProblem } from './traffic.js';
import type { SeasonSeed } from './types.js';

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
