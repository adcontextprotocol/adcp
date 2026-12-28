/**
 * The conversion cut: on the days a cut covers, the conversions of each line
 * whose product has a delivery type the cut lists are scaled by the cut's
 * factor for the day, as if a landing page had broken. Lines of other delivery
 * types are not touched. Only conversions move; the delivery that produced
 * them, cell traffic and forecasts never see a cut.
 *
 * A line books only a few conversions a day, so rounding each faulted day on its
 * own would flatten a small factor to zero. Each booking carries the rounding
 * remainder (expected minus recorded conversions) from one faulted day to the
 * next, so the recorded total over any run of faulted days stays within half a
 * conversion of the expected total.
 */
import { parseDate } from './calendar.js';
import { EngineError } from './errors.js';
import { deliveryTypesKey, faultListsType, parseDeliveryTypes, type FaultDeliveryType, type FaultSpec } from './faults.js';
import type { SeasonTraffic } from './traffic.js';
import type { ConversionCut, ConversionCutInput } from './types.js';

/** Conversion cuts a market holds at once. */
export const MAX_CONVERSION_CUTS = 10;

/**
 * How a market's conversion cuts are listed, retried and capped. An omitted end date and an explicit one are
 * different params; the same delivery types in another order are the same params.
 */
export const CONVERSION_CUT_FAULT: FaultSpec<ConversionCut> = {
  name: 'Conversion cut',
  plural: 'conversion cuts',
  max: MAX_CONVERSION_CUTS,
  idOf: cut => cut.cut_id,
  paramsOf: cut => JSON.stringify([cut.conversion_factor, cut.start_date, cut.end_date ?? null, deliveryTypesKey(cut.delivery_types)]),
  invalidCode: 'INVALID_CONVERSION_CUT',
  lockedCode: 'CONVERSION_CUT_LOCKED',
};

const CUT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The first and last season day a cut covers, computed on first use. */
interface CutWindow {
  first: number;
  last: number;
}
const windows = new WeakMap<ConversionCut, CutWindow>();

function invalid(message: string): never {
  throw new EngineError('INVALID_CONVERSION_CUT', message);
}

function dayOfDate(traffic: SeasonTraffic, field: 'start_date' | 'end_date', value: unknown): number {
  if (typeof value !== 'string') invalid(`${field} must be a YYYY-MM-DD date`);
  try {
    parseDate(value);
  } catch {
    return invalid(`${field} must be a real YYYY-MM-DD date, got ${JSON.stringify(value)}`);
  }
  return traffic.calendar.dayOfDate(value);
}

/**
 * The cut a valid input describes, with nothing lost yet. An omitted
 * `end_date` stays omitted in the stored cut and covers every day to the end
 * of the season. An omitted `delivery_types` is the default scope; a given one
 * is stored as given. Refuses with `INVALID_CONVERSION_CUT`, naming the field.
 */
export function validateConversionCut(traffic: SeasonTraffic, input: ConversionCutInput): ConversionCut {
  if (typeof input.cut_id !== 'string' || !CUT_ID.test(input.cut_id)) {
    invalid('cut_id must be 1 to 64 characters of lowercase letters, digits, "_" or "-", starting with a letter or digit');
  }
  if (typeof input.conversion_factor !== 'number' || !(input.conversion_factor > 0 && input.conversion_factor <= 1)) {
    invalid('conversion_factor must be a number above 0 and at most 1');
  }
  const first = dayOfDate(traffic, 'start_date', input.start_date);
  const last = input.end_date === undefined ? traffic.calendar.days - 1 : dayOfDate(traffic, 'end_date', input.end_date);
  if (last < 0 || first >= traffic.calendar.days) {
    invalid(`The window from ${input.start_date} to ${input.end_date ?? 'the end of the season'} does not overlap the season`);
  }
  if (last < first) invalid('start_date must not be after end_date');
  const scope = parseDeliveryTypes(input.delivery_types);
  if ('error' in scope) invalid(scope.error);
  return {
    cut_id: input.cut_id,
    conversion_factor: input.conversion_factor,
    start_date: input.start_date,
    ...(input.end_date !== undefined && { end_date: input.end_date }),
    delivery_types: scope.types,
    lost_conversions: 0,
  };
}

function windowOf(traffic: SeasonTraffic, cut: ConversionCut): CutWindow {
  let window = windows.get(cut);
  if (!window) {
    window = {
      first: traffic.calendar.dayOfDate(cut.start_date),
      last: cut.end_date === undefined ? traffic.calendar.days - 1 : traffic.calendar.dayOfDate(cut.end_date),
    };
    windows.set(cut, window);
  }
  return window;
}

const covers = (traffic: SeasonTraffic, cut: ConversionCut, day: number, deliveryType: FaultDeliveryType): boolean => {
  if (!faultListsType(cut, deliveryType)) return false;
  const { first, last } = windowOf(traffic, cut);
  return day >= first && day <= last;
};

/** What `cutConversions` decides for one booking-day. */
export interface CutConversions {
  /** The integer conversions the day records. */
  conversions: number;
  /** The booking's carry after the day: expected minus recorded conversions not yet recorded, within about half a conversion either way. */
  carry: number;
  /** Whether a cut that lists the booking's delivery type covered the day. When false, `carry` is the carry passed in. */
  applied: boolean;
}

const roundCents = (value: number): number => Math.round(value * 100) / 100;

/**
 * One booking-day's conversions after the cuts that cover `day` for a booking
 * of `deliveryType` (cuts that do not list it are skipped), given the
 * unrounded `raw` the day's cells produced and the `carry` the booking holds
 * from earlier faulted days. The cuts apply one at a time, in the order given,
 * to the running expected value. The recorded count is the expected value plus
 * the carry, rounded and floored at zero, and the part rounded away becomes the
 * new carry. Each cut's `lost_conversions` grows by the unrounded conversions
 * its step removed, rounded to two decimals at each addition, so the cuts'
 * totals add up to `raw` minus the expected value. When no cut covers the day
 * the result is `Math.round(raw)` and the carry is left as it was.
 */
export function cutConversions(
  traffic: SeasonTraffic,
  cuts: readonly ConversionCut[],
  day: number,
  raw: number,
  carry: number,
  deliveryType: FaultDeliveryType,
): CutConversions {
  let expected = raw;
  let applied = false;
  for (const cut of cuts) {
    if (!covers(traffic, cut, day, deliveryType)) continue;
    applied = true;
    const next = expected * cut.conversion_factor;
    cut.lost_conversions = roundCents(cut.lost_conversions + (expected - next));
    expected = next;
  }
  if (!applied) return { conversions: Math.round(raw), carry, applied };
  const exact = expected + carry;
  const conversions = Math.max(0, Math.round(exact));
  return { conversions, carry: exact - conversions, applied };
}

/** The product of the factors of the cuts covering `day` for a booking of `deliveryType`; 1 when none does. Changes nothing. */
export function conversionFactorOn(traffic: SeasonTraffic, cuts: readonly ConversionCut[], day: number, deliveryType: FaultDeliveryType): number {
  let factor = 1;
  for (const cut of cuts) if (covers(traffic, cut, day, deliveryType)) factor *= cut.conversion_factor;
  return factor;
}
