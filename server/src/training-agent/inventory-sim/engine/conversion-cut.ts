/**
 * The conversion cut: on the days a cut covers, each line's conversions for the
 * day are scaled by the cut's factor, as if a landing page had broken. Only
 * conversions move; the delivery that produced them, cell traffic and forecasts
 * never see a cut.
 */
import { parseDate } from './calendar.js';
import { EngineError } from './errors.js';
import type { FaultSpec } from './faults.js';
import type { SeasonTraffic } from './traffic.js';
import type { ConversionCut, ConversionCutInput } from './types.js';

/** Conversion cuts a market holds at once. */
export const MAX_CONVERSION_CUTS = 10;

/** How a market's conversion cuts are listed, retried and capped. An omitted end date and an explicit one are different params. */
export const CONVERSION_CUT_FAULT: FaultSpec<ConversionCut> = {
  name: 'Conversion cut',
  plural: 'conversion cuts',
  max: MAX_CONVERSION_CUTS,
  idOf: cut => cut.cut_id,
  startDateOf: cut => cut.start_date,
  paramsOf: cut => JSON.stringify([cut.conversion_factor, cut.start_date, cut.end_date ?? null]),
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
 * of the season. Refuses with `INVALID_CONVERSION_CUT`, naming the field.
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
  return {
    cut_id: input.cut_id,
    conversion_factor: input.conversion_factor,
    start_date: input.start_date,
    ...(input.end_date !== undefined && { end_date: input.end_date }),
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

const covers = (traffic: SeasonTraffic, cut: ConversionCut, day: number): boolean => {
  const { first, last } = windowOf(traffic, cut);
  return day >= first && day <= last;
};

/**
 * One booking-day's conversions after the cuts that cover `day`, given the
 * unrounded `raw` the day's cells produced. The cuts apply one at a time, in
 * the order given, to the running value, and the result is rounded once at the
 * end. Each cut's `lost_conversions` grows by the whole conversions its step
 * removed, so the cuts' totals add up to everything removed. Returns
 * `Math.round(raw)` when no cut covers the day.
 */
export function cutConversions(traffic: SeasonTraffic, cuts: readonly ConversionCut[], day: number, raw: number): number {
  let running = raw;
  for (const cut of cuts) {
    if (!covers(traffic, cut, day)) continue;
    const next = running * cut.conversion_factor;
    cut.lost_conversions += Math.round(running) - Math.round(next);
    running = next;
  }
  return Math.round(running);
}

/** The product of the factors of the cuts covering `day`; 1 when none does. Changes nothing. */
export function conversionFactorOn(traffic: SeasonTraffic, cuts: readonly ConversionCut[], day: number): number {
  let factor = 1;
  for (const cut of cuts) if (covers(traffic, cut, day)) factor *= cut.conversion_factor;
  return factor;
}
