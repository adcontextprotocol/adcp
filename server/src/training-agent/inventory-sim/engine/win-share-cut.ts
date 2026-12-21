/**
 * The win share cut: after a day's allocation, an auction line keeps only a
 * fraction of what it won on the cells a cut covers. The impressions it gives
 * up are unsold. Guaranteed lines, cell traffic and forecasts never see a cut.
 */
import { takeEqualShare, type CellCounts } from './allocation.js';
import { parseDate } from './calendar.js';
import { EngineError } from './errors.js';
import { coversCell, type SeasonTraffic } from './traffic.js';
import type { WinShareCut, WinShareCutInput } from './types.js';

/** Cuts a market holds at once. */
export const MAX_WIN_SHARE_CUTS = 20;

const CUT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SCOPE_FIELDS = ['placement_ids', 'property_ids', 'region_ids'] as const;

/** What a cut covers: its first and last season day and its cells, computed on first use. */
interface CutScope {
  first: number;
  last: number;
  cells: Set<number>;
}
const scopes = new WeakMap<WinShareCut, CutScope>();

function invalid(message: string): never {
  throw new EngineError('INVALID_WIN_SHARE_CUT', message);
}

function dayOfField(traffic: SeasonTraffic, input: WinShareCutInput, field: 'start_date' | 'end_date'): number {
  const value: unknown = input[field];
  if (typeof value !== 'string') invalid(`${field} must be a YYYY-MM-DD date`);
  try {
    parseDate(value);
  } catch {
    return invalid(`${field} must be a real YYYY-MM-DD date, got ${JSON.stringify(value)}`);
  }
  return traffic.calendar.dayOfDate(value);
}

/**
 * The cut a valid input describes, with nothing withheld yet. Each id list is
 * stored sorted and without repeats, so two inputs naming the same ids describe
 * the same cut. Refuses with `INVALID_WIN_SHARE_CUT`, naming the field or the
 * unknown id.
 */
export function validateWinShareCut(traffic: SeasonTraffic, input: WinShareCutInput): WinShareCut {
  if (typeof input.cut_id !== 'string' || !CUT_ID.test(input.cut_id)) {
    invalid('cut_id must be 1 to 64 characters of lowercase letters, digits, "_" or "-", starting with a letter or digit');
  }
  if (typeof input.win_share !== 'number' || !(input.win_share >= 0 && input.win_share < 1)) {
    invalid('win_share must be a number from 0 up to, but not including, 1');
  }
  const first = dayOfField(traffic, input, 'start_date');
  const last = dayOfField(traffic, input, 'end_date');
  if (last < first) invalid('start_date must not be after end_date');
  if (last < 0 || first >= traffic.calendar.days) {
    invalid(`The window ${input.start_date} to ${input.end_date} does not overlap the season`);
  }

  const known = {
    placement_ids: (id: string) => traffic.placements.has(id),
    property_ids: (id: string) => traffic.slots.some(slot => slot.property_id === id),
    region_ids: (id: string) => traffic.regions.has(id),
  };
  const cut: WinShareCut = {
    cut_id: input.cut_id,
    win_share: input.win_share,
    start_date: input.start_date,
    end_date: input.end_date,
    withheld_impressions: 0,
  };
  for (const field of SCOPE_FIELDS) {
    const ids = input[field];
    if (ids === undefined) continue;
    if (!Array.isArray(ids) || ids.length === 0 || ids.some(id => typeof id !== 'string')) {
      invalid(`${field} must be a non-empty list of ids; omit it to cover every one`);
    }
    for (const id of ids) if (!known[field](id)) invalid(`Unknown id ${id} in ${field}`);
    cut[field] = [...new Set(ids)].sort();
  }
  return cut;
}

function scopeOf(traffic: SeasonTraffic, cut: WinShareCut): CutScope {
  let scope = scopes.get(cut);
  if (!scope) {
    scope = {
      first: traffic.calendar.dayOfDate(cut.start_date),
      last: traffic.calendar.dayOfDate(cut.end_date),
      cells: new Set(traffic.slots.filter(slot => coversCell(cut, slot)).map(slot => slot.index)),
    };
    scopes.set(cut, scope);
  }
  return scope;
}

/**
 * Apply the cuts that cover `day`, one at a time in `cut_id` order, to one
 * auction line's wins for the day (`taken`, edited in place). A cut leaves the
 * line `floor(win_share × its wins on the cells in scope)` whole impressions,
 * spread over those cells as `takeEqualShare` spreads them, so overlapping
 * cuts multiply cell by cell. Each cut's `withheld_impressions` grows by what
 * it took. Returns the impressions withheld in all.
 */
export function cutWins(traffic: SeasonTraffic, cuts: readonly WinShareCut[], day: number, taken: CellCounts): number {
  let withheldToday = 0;
  for (const cut of cuts) {
    const scope = scopeOf(traffic, cut);
    if (day < scope.first || day > scope.last) continue;
    const scratch: CellCounts = new Map();
    let total = 0;
    for (const cell of scope.cells) {
      const count = taken.get(cell) ?? 0;
      if (count <= 0) continue;
      scratch.set(cell, count);
      total += count;
    }
    if (total === 0) continue;
    const cells = [...scratch.keys()];
    const kept = takeEqualShare(scratch, cells, Math.floor(total * cut.win_share + 1e-9));
    let keptTotal = 0;
    for (const cell of cells) {
      const count = kept.get(cell) ?? 0;
      if (count > 0) taken.set(cell, count);
      else taken.delete(cell);
      keptTotal += count;
    }
    cut.withheld_impressions += total - keptTotal;
    withheldToday += total - keptTotal;
  }
  return withheldToday;
}
