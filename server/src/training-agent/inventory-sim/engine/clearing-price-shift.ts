/**
 * The clearing price shift: on the days a shift covers, the median competing
 * clearing price of every placement with a bid landscape, on the cells in
 * scope, is multiplied by `1 + shift`, so auction lines win less of what is
 * left to them. Guaranteed lines, cell traffic, forecasts and price guidance
 * never see a shift. A scope that names a placement without a landscape is
 * valid and covers nothing that prices against one.
 */
import { parseDate } from './calendar.js';
import { EngineError } from './errors.js';
import type { FaultSpec } from './faults.js';
import { coversCell, type SeasonTraffic } from './traffic.js';
import type { ClearingPriceShift, ClearingPriceShiftInput } from './types.js';

/** Shifts a market holds at once. */
export const MAX_CLEARING_PRICE_SHIFTS = 20;

/** How a market's shifts are listed, retried and capped. The same ids in another order are the same params; what a shift has lost is not a param. */
export const CLEARING_PRICE_SHIFT_FAULT: FaultSpec<ClearingPriceShift> = {
  name: 'Clearing price shift',
  plural: 'clearing price shifts',
  max: MAX_CLEARING_PRICE_SHIFTS,
  idOf: shift => shift.shift_id,
  paramsOf: shift =>
    JSON.stringify([shift.shift, shift.start_date, shift.end_date, shift.placement_ids ?? null, shift.property_ids ?? null, shift.region_ids ?? null]),
  invalidCode: 'INVALID_CLEARING_PRICE_SHIFT',
  lockedCode: 'CLEARING_PRICE_SHIFT_LOCKED',
};

const SHIFT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SCOPE_FIELDS = ['placement_ids', 'property_ids', 'region_ids'] as const;

/** What a shift covers: its first and last season day and its cells, computed on first use. */
interface ShiftScope {
  first: number;
  last: number;
  cells: Set<number>;
}
/** A scope depends on the season's calendar and slots as well as the shift, so it is cached per season traffic and per shift object. */
const scopes = new WeakMap<SeasonTraffic, WeakMap<ClearingPriceShift, ShiftScope>>();

function invalid(message: string): never {
  throw new EngineError('INVALID_CLEARING_PRICE_SHIFT', message);
}

function dayOfField(traffic: SeasonTraffic, input: ClearingPriceShiftInput, field: 'start_date' | 'end_date'): number {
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
 * The shift a valid input describes, with nothing lost yet. Each id list is
 * stored sorted and without repeats, so two inputs naming the same ids describe
 * the same shift. Refuses with `INVALID_CLEARING_PRICE_SHIFT`, naming the field
 * or the unknown id.
 */
export function validateClearingPriceShift(traffic: SeasonTraffic, input: ClearingPriceShiftInput): ClearingPriceShift {
  if (typeof input.shift_id !== 'string' || !SHIFT_ID.test(input.shift_id)) {
    invalid('shift_id must be 1 to 64 characters of lowercase letters, digits, "_" or "-", starting with a letter or digit');
  }
  if (typeof input.shift !== 'number' || !(input.shift > 0 && input.shift <= 1)) {
    invalid('shift must be a number above 0, up to and including 1');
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
  const shift: ClearingPriceShift = {
    shift_id: input.shift_id,
    shift: input.shift,
    start_date: input.start_date,
    end_date: input.end_date,
    lost_impressions: 0,
  };
  for (const field of SCOPE_FIELDS) {
    const ids = input[field];
    if (ids === undefined) continue;
    if (!Array.isArray(ids) || ids.length === 0 || ids.some(id => typeof id !== 'string')) {
      invalid(`${field} must be a non-empty list of ids; omit it to cover every one`);
    }
    for (const id of ids) if (!known[field](id)) invalid(`Unknown id ${id} in ${field}`);
    shift[field] = [...new Set(ids)].sort();
  }
  return shift;
}

function scopeOf(traffic: SeasonTraffic, shift: ClearingPriceShift): ShiftScope {
  let forTraffic = scopes.get(traffic);
  if (!forTraffic) {
    forTraffic = new WeakMap();
    scopes.set(traffic, forTraffic);
  }
  let scope = forTraffic.get(shift);
  if (!scope) {
    scope = {
      first: traffic.calendar.dayOfDate(shift.start_date),
      last: traffic.calendar.dayOfDate(shift.end_date),
      cells: new Set(traffic.slots.filter(slot => coversCell(shift, slot)).map(slot => slot.index)),
    };
    forTraffic.set(shift, scope);
  }
  return scope;
}

/** The shifts whose window includes `day` and whose scope includes `cell`, in the order given (`shift_id` order). */
export function shiftsCovering(
  traffic: SeasonTraffic,
  shifts: readonly ClearingPriceShift[],
  day: number,
  cell: number,
): ClearingPriceShift[] {
  return shifts.filter(shift => {
    const scope = scopeOf(traffic, shift);
    return day >= scope.first && day <= scope.last && scope.cells.has(cell);
  });
}
