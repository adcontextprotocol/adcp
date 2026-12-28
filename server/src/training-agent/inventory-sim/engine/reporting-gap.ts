/**
 * The reporting gap: on the sandbox days a gap covers, the delivery report of
 * each line whose product has a delivery type the gap lists does not advance.
 * Delivery, spend and pacing carry on untouched; the days a gap holds back are
 * reported in full on the first day after it. Lines of other delivery types
 * report as if the gap were not there. Only the reading of delivery sees a
 * gap. A gap starts strictly after the sandbox day when it is set, so it never
 * holds back a report a buyer could already read.
 */
import { parseDate } from './calendar.js';
import { EngineError } from './errors.js';
import { deliveryTypesKey, parseDeliveryTypes, type FaultSpec } from './faults.js';
import type { SeasonTraffic } from './traffic.js';
import type { ReportingGap, ReportingGapInput } from './types.js';

/** Reporting gaps a market holds at once. */
export const MAX_REPORTING_GAPS = 10;

/** Most sandbox days one gap covers. */
export const MAX_GAP_DAYS = 7;

/** How a market's reporting gaps are listed, retried and capped. */
export const REPORTING_GAP_FAULT: FaultSpec<ReportingGap> = {
  name: 'Reporting gap',
  plural: 'reporting gaps',
  max: MAX_REPORTING_GAPS,
  idOf: gap => gap.gap_id,
  paramsOf: gap => JSON.stringify([gap.start_date, gap.end_date, deliveryTypesKey(gap.delivery_types)]),
  invalidCode: 'INVALID_REPORTING_GAP',
  lockedCode: 'REPORTING_GAP_LOCKED',
};

const GAP_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The first and last sandbox day a gap covers, computed on first use. */
interface GapWindow {
  first: number;
  last: number;
}
const windows = new WeakMap<ReportingGap, GapWindow>();

function invalid(message: string): never {
  throw new EngineError('INVALID_REPORTING_GAP', message);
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
 * The gap a valid input describes. Both dates are required and inclusive, the
 * window covers 1 to `MAX_GAP_DAYS` days and overlaps the season. An omitted
 * `delivery_types` is the default scope; one given must be a non-empty array of
 * distinct delivery types. Refuses with `INVALID_REPORTING_GAP`, naming the
 * field.
 */
export function validateReportingGap(traffic: SeasonTraffic, input: ReportingGapInput): ReportingGap {
  if (typeof input.gap_id !== 'string' || !GAP_ID.test(input.gap_id)) {
    invalid('gap_id must be 1 to 64 characters of lowercase letters, digits, "_" or "-", starting with a letter or digit');
  }
  const first = dayOfDate(traffic, 'start_date', input.start_date);
  const last = dayOfDate(traffic, 'end_date', input.end_date);
  if (last < first) invalid('start_date must not be after end_date');
  if (last - first + 1 > MAX_GAP_DAYS) invalid(`A gap covers at most ${MAX_GAP_DAYS} days`);
  if (last < 0 || first >= traffic.calendar.days) {
    invalid(`The window ${input.start_date} to ${input.end_date} does not overlap the season`);
  }
  const scope = parseDeliveryTypes(input.delivery_types);
  if ('error' in scope) invalid(scope.error);
  return { gap_id: input.gap_id, start_date: input.start_date, end_date: input.end_date, delivery_types: scope.types };
}

function windowOf(traffic: SeasonTraffic, gap: ReportingGap): GapWindow {
  let window = windows.get(gap);
  if (!window) {
    window = { first: traffic.calendar.dayOfDate(gap.start_date), last: traffic.calendar.dayOfDate(gap.end_date) };
    windows.set(gap, window);
  }
  return window;
}

/**
 * The sandbox day a served day is reported, given the day `release` it would
 * be reported with no gap (its day plus the product's lag plus one). While a
 * gap covers the release day it moves to the day after that gap, so a day held
 * past the end of one gap and into another waits for both. `gaps` are the gaps
 * that hold the line the day belongs to.
 */
export function releaseDay(traffic: SeasonTraffic, gaps: readonly ReportingGap[], release: number): number {
  let day = release;
  let held = true;
  while (held) {
    held = false;
    for (const gap of gaps) {
      const { first, last } = windowOf(traffic, gap);
      if (day >= first && day <= last) {
        day = last + 1;
        held = true;
      }
    }
  }
  return day;
}
