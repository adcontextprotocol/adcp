/**
 * The reporting gap: a sandbox fault that holds back a caller's delivery
 * reports for a date window. Delivery, spend and pacing carry on; the reports
 * skip the gap days and the first report after the gap carries everything held.
 */
import { describe, expect, it } from 'vitest';
import {
  ADSERVER_SEASON,
  CONTENT_SEASON,
  EngineError,
  InventorySimulation,
  simulationTruth,
  trafficFor,
  validateReportingGap,
  type DeliveryReport,
  type SeasonSeed,
} from '../../src/training-agent/inventory-sim/engine/index.js';
import { MAX_GAP_DAYS, MAX_REPORTING_GAPS, releaseDay } from '../../src/training-agent/inventory-sim/engine/reporting-gap.js';
import type { ConversionCutInput, ReportingGap, ReportingGapInput } from '../../src/training-agent/inventory-sim/engine/types.js';

const at = (iso: string) => Date.parse(iso);
const NOW = at('2026-11-30T12:00:00Z');
const FLIGHT = { flight_start_ms: at('2026-12-01T00:00:00Z'), flight_end_ms: at('2026-12-30T00:00:00Z') };
const TRAFFIC = trafficFor(ADSERVER_SEASON);
const LAST_DATE = TRAFFIC.calendar.dateOf(TRAFFIC.calendar.days - 1);
const DAY_MS = 24 * 3_600_000;
/** Noon on a date: the sandbox day is that date. */
const noon = (date: string) => at(`${date}T12:00:00Z`);
const AFTER_DAY = (date: string) => at(`${date}T00:00:00Z`) + DAY_MS;
const dateAfter = (date: string, days: number) => new Date(at(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const dateRange = (from: string, count: number) => Array.from({ length: count }, (_, index) => dateAfter(from, index));

const gapInput = (overrides: Partial<ReportingGapInput> = {}): ReportingGapInput => ({
  gap_id: 'outage-1',
  start_date: '2026-12-05',
  end_date: '2026-12-07',
  delivery_types: ['non_guaranteed', 'guaranteed'],
  ...overrides,
});

const newSim = (seed: SeasonSeed = ADSERVER_SEASON, nowMs = NOW): InventorySimulation => InventorySimulation.create(seed, nowMs);

/** One line of each kind: auction, guaranteed goal and share of voice. */
function bookAll(sim: InventorySimulation): void {
  sim.book({ booking_id: 'n', product_id: 'ros_display_auction', ...FLIGHT, budget: 6000, bid_cpm: 3 }, NOW);
  sim.book({ booking_id: 'g', product_id: 'ros_display_guaranteed', ...FLIGHT, budget: 50_000, impression_goal: 3_000_000 }, NOW);
  sim.book({
    booking_id: 't', product_id: 'homepage_takeover_daily',
    flight_start_ms: at('2026-12-02T00:00:00Z'), flight_end_ms: at('2026-12-06T00:00:00Z'), budget: 2000,
  }, NOW);
}
const BOOKINGS = ['n', 'g', 't'] as const;

/** What a buyer reads from a report: everything but the booking summary, which holds the real delivery. */
const reportedOf = ({ totals, days, reported_through_day, expected_impressions }: DeliveryReport) =>
  ({ totals, days, reported_through_day, expected_impressions });

function expectEngineError(fn: () => unknown, code: string, messagePart?: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EngineError);
  expect((caught as EngineError).code).toBe(code);
  if (messagePart !== undefined) expect((caught as EngineError).message).toContain(messagePart);
}

describe('reporting gap: unused', () => {
  it('leaves no trace on a market that never had a gap', () => {
    const sim = newSim();
    bookAll(sim);
    sim.advanceTo(AFTER_DAY('2026-12-03'));
    expect(sim.state.reporting_gaps).toBeUndefined();
    expect('reporting_gaps' in sim.state).toBe(false);
    expect(sim.reportingGaps()).toEqual([]);
  });

  it('reports exactly what a market that never heard of gaps reports when a gap is set and cleared before it starts', () => {
    const control = newSim();
    bookAll(control);
    const touched = newSim();
    bookAll(touched);
    touched.setReportingGap(gapInput(), NOW);
    touched.clearReportingGaps('outage-1', NOW);
    expect('reporting_gaps' in touched.state).toBe(false);
    for (const date of dateRange('2026-12-02', 10)) {
      for (const id of BOOKINGS) expect(touched.delivery(id, noon(date))).toEqual(control.delivery(id, noon(date)));
    }
    expect(touched.state).toEqual(control.state);
  });

  it('reports the same with a gap that has not opened yet', () => {
    const control = newSim();
    bookAll(control);
    const gapped = newSim();
    bookAll(gapped);
    gapped.setReportingGap(gapInput({ start_date: '2026-12-20', end_date: '2026-12-22' }), NOW);
    for (const date of dateRange('2026-12-02', 18)) {
      for (const id of BOOKINGS) expect(gapped.delivery(id, noon(date))).toEqual(control.delivery(id, noon(date)));
    }
  });
});

describe('releaseDay', () => {
  const gap = (gap_id: string, first: number, last: number): ReportingGap => ({
    gap_id, start_date: TRAFFIC.calendar.dateOf(first), end_date: TRAFFIC.calendar.dateOf(last), delivery_types: ['non_guaranteed'],
  });
  const FIRST = 100;

  it('returns the release day untouched with no gaps', () => {
    expect(releaseDay(TRAFFIC, [], FIRST)).toBe(FIRST);
  });

  it('moves a release day inside a gap to the day after it, first and last day included', () => {
    const gaps = [gap('a', FIRST + 5, FIRST + 7)];
    expect(releaseDay(TRAFFIC, gaps, FIRST + 4)).toBe(FIRST + 4);
    expect(releaseDay(TRAFFIC, gaps, FIRST + 5)).toBe(FIRST + 8);
    expect(releaseDay(TRAFFIC, gaps, FIRST + 6)).toBe(FIRST + 8);
    expect(releaseDay(TRAFFIC, gaps, FIRST + 7)).toBe(FIRST + 8);
    expect(releaseDay(TRAFFIC, gaps, FIRST + 8)).toBe(FIRST + 8);
  });

  it('holds a served day of a lag 0 product when the day after it falls in the gap', () => {
    const gaps = [gap('a', FIRST + 5, FIRST + 7)];
    const lag = 0;
    const releases = [3, 4, 7, 8].map(offset => releaseDay(TRAFFIC, gaps, FIRST + offset + lag + 1));
    expect(releases).toEqual([FIRST + 4, FIRST + 8, FIRST + 8, FIRST + 9]);
  });

  it('holds a served day of a lag 1 product when two days after it fall in the gap', () => {
    const gaps = [gap('a', FIRST + 5, FIRST + 7)];
    const lag = 1;
    const releases = [2, 3, 6, 7].map(offset => releaseDay(TRAFFIC, gaps, FIRST + offset + lag + 1));
    expect(releases).toEqual([FIRST + 4, FIRST + 8, FIRST + 8, FIRST + 9]);
  });

  it('waits for both of two overlapping gaps', () => {
    const gaps = [gap('a', FIRST + 5, FIRST + 8), gap('b', FIRST + 7, FIRST + 10)];
    expect(releaseDay(TRAFFIC, gaps, FIRST + 6)).toBe(FIRST + 11);
    expect(releaseDay(TRAFFIC, gaps, FIRST + 9)).toBe(FIRST + 11);
    expect(releaseDay(TRAFFIC, gaps, FIRST + 11)).toBe(FIRST + 11);
  });

  it('waits for both of two adjacent gaps, whatever order they are listed in', () => {
    const a = gap('a', FIRST + 5, FIRST + 7);
    const b = gap('b', FIRST + 8, FIRST + 9);
    expect(releaseDay(TRAFFIC, [a, b], FIRST + 6)).toBe(FIRST + 10);
    expect(releaseDay(TRAFFIC, [b, a], FIRST + 6)).toBe(FIRST + 10);
    expect(releaseDay(TRAFFIC, [b, a], FIRST + 9)).toBe(FIRST + 10);
  });

  it('releases on the day between two separated gaps and after the later one', () => {
    const gaps = [gap('a', FIRST + 5, FIRST + 6), gap('b', FIRST + 8, FIRST + 9)];
    expect(releaseDay(TRAFFIC, gaps, FIRST + 5)).toBe(FIRST + 7);
    expect(releaseDay(TRAFFIC, gaps, FIRST + 7)).toBe(FIRST + 7);
    expect(releaseDay(TRAFFIC, gaps, FIRST + 8)).toBe(FIRST + 10);
  });
});

describe('reporting gap: reports held and backfilled', () => {
  const GAP = { start_date: '2026-12-05', end_date: '2026-12-07' };
  const READS = dateRange('2026-12-02', 12);

  const control = newSim();
  const gapped = newSim();
  bookAll(control);
  bookAll(gapped);
  gapped.setReportingGap(gapInput(GAP), NOW);
  const reads = new Map<string, { gapped: Record<string, DeliveryReport>; control: Record<string, DeliveryReport> }>();
  for (const date of READS) {
    const entry = { gapped: {} as Record<string, DeliveryReport>, control: {} as Record<string, DeliveryReport> };
    for (const id of BOOKINGS) {
      entry.gapped[id] = gapped.delivery(id, noon(date));
      entry.control[id] = control.delivery(id, noon(date));
    }
    reads.set(date, entry);
  }
  const readOn = (date: string) => reads.get(date)!;
  const gapDates = dateRange(GAP.start_date, 3);

  it.each(BOOKINGS)('reports line %s as the control does on every day before the gap', id => {
    for (const date of READS.filter(candidate => candidate < GAP.start_date)) {
      expect(readOn(date).gapped[id]).toEqual(readOn(date).control[id]);
    }
  });

  it.each(BOOKINGS)('repeats the report of the day before the gap on every gap day for line %s', id => {
    const held = readOn('2026-12-04').gapped[id];
    for (const date of gapDates) {
      expect(reportedOf(readOn(date).gapped[id])).toEqual(reportedOf(held));
    }
  });

  it('repeats the totals, days, reported_through_day and expected_impressions of the day before the gap', () => {
    const held = readOn('2026-12-04').gapped.g;
    expect(held.days.length).toBeGreaterThan(0);
    expect(held.reported_through_day).toBeDefined();
    expect(held.expected_impressions).toBeGreaterThan(0);
    for (const date of gapDates) {
      const report = readOn(date).gapped.g;
      expect(report.totals).toEqual(held.totals);
      expect(report.days).toEqual(held.days);
      expect(report.reported_through_day).toBe(held.reported_through_day);
      expect(report.expected_impressions).toBe(held.expected_impressions);
    }
  });

  it('keeps delivering through the gap, in the control, in the held booking and in the truth', () => {
    const held = readOn('2026-12-04').gapped.g.totals.impressions;
    for (const date of gapDates) {
      const control = readOn(date).control.g;
      expect(control.totals.impressions).toBeGreaterThan(held);
      expect(readOn(date).gapped.g.booking.delivered).toEqual(control.booking.delivered);
    }
    const last = readOn('2026-12-07');
    expect(last.control.g.totals.impressions).toBeGreaterThan(readOn('2026-12-06').control.g.totals.impressions);
    const truth = simulationTruth(gapped, { bookingIds: ['g'] }).bookings[0];
    expect(truth.delivered).toEqual(simulationTruth(control, { bookingIds: ['g'] }).bookings[0].delivered);
    expect(truth.delivered.impressions).toBeGreaterThan(readOn('2026-12-07').gapped.g.totals.impressions);
  });

  it('reports less expected pacing during the gap than the control does', () => {
    for (const date of gapDates) {
      expect(readOn(date).gapped.g.expected_impressions!).toBeLessThan(readOn(date).control.g.expected_impressions!);
    }
  });

  it.each(BOOKINGS)('backfills line %s in full the day after the gap, every day with its original numbers', id => {
    for (const date of READS.filter(candidate => candidate > GAP.end_date)) {
      expect(readOn(date).gapped[id]).toEqual(readOn(date).control[id]);
    }
    const backfill = readOn('2026-12-08');
    const heldDays = readOn('2026-12-04').gapped[id].days;
    expect(backfill.gapped[id].days.length).toBeGreaterThanOrEqual(heldDays.length + 2);
    expect(backfill.gapped[id].days.slice(0, heldDays.length)).toEqual(heldDays);
    for (const record of backfill.gapped[id].days) {
      expect(record).toEqual(gapped.booking(id).days.find(candidate => candidate.day === record.day));
    }
    const dates = backfill.gapped[id].days.map(record => record.date);
    expect(dates).toEqual([...dates].sort());
  });

  it('moves delivery, spend and pacing exactly as a market without the gap does, on every day', () => {
    const plain = newSim();
    const withGap = newSim();
    bookAll(plain);
    bookAll(withGap);
    withGap.setReportingGap(gapInput(GAP), NOW);
    for (const date of READS) {
      plain.advanceTo(noon(date));
      withGap.advanceTo(noon(date));
      expect(withGap.state.bookings).toEqual(plain.state.bookings);
      expect(withGap.state.log).toEqual(plain.state.log);
      expect(withGap.state.processed_through_day).toBe(plain.state.processed_through_day);
    }
  });
});

describe('reporting gap: a product with a reporting lag', () => {
  const NOW_CONTENT = at('2026-12-31T12:00:00Z');
  const PRODUCT = 'morning_brief_midroll';
  const GAP = { start_date: '2027-01-15', end_date: '2027-01-17' };
  const READS = dateRange('2027-01-12', 12);
  const book = (sim: InventorySimulation) =>
    sim.book({
      booking_id: 'ran', product_id: PRODUCT, targeting: { installment_ids: ['morning_brief_011'] },
      flight_start_ms: at('2027-01-01T00:00:00Z'), flight_end_ms: at('2027-03-01T00:00:00Z'), budget: 5000,
    }, NOW_CONTENT);

  const control = newSim(CONTENT_SEASON, NOW_CONTENT);
  const gapped = newSim(CONTENT_SEASON, NOW_CONTENT);
  book(control);
  book(gapped);
  gapped.setReportingGap(gapInput({ gap_id: 'outage-1', ...GAP }), NOW_CONTENT);
  const lag = gapped.traffic.reportingLagDays(PRODUCT);
  const reads = READS.map(date => ({ date, gapped: gapped.delivery('ran', noon(date)), control: control.delivery('ran', noon(date)) }));

  it('sells a product whose report lags the day by one', () => {
    expect(lag).toBe(1);
  });

  it('reports each served day on its release day, or the day after the gap that covers it', () => {
    const { calendar } = gapped.traffic;
    const first = calendar.dayOfDate(GAP.start_date);
    const last = calendar.dayOfDate(GAP.end_date);
    for (const { date, gapped: report } of reads) {
      const today = calendar.dayOfDate(date);
      const expected = gapped.booking('ran').days
        .filter(record => {
          const release = record.day + lag + 1;
          return (release >= first && release <= last ? last + 1 : release) <= today;
        })
        .map(record => record.date);
      expect(report.days.map(record => record.date)).toEqual(expected);
    }
    expect(reads.some(read => read.gapped.days.length > 0)).toBe(true);
  });

  it('repeats the report of the day before the gap on every gap day', () => {
    const held = reads.find(read => read.date === '2027-01-14')!.gapped;
    expect(held.days.length).toBeGreaterThan(0);
    for (const read of reads.filter(candidate => candidate.date >= GAP.start_date && candidate.date <= GAP.end_date)) {
      expect(reportedOf(read.gapped)).toEqual(reportedOf(held));
      expect(read.control.totals.impressions).toBeGreaterThan(held.totals.impressions);
    }
  });

  it('equals the control before the gap and from the day after it', () => {
    for (const read of reads.filter(candidate => candidate.date < GAP.start_date || candidate.date > GAP.end_date)) {
      expect(read.gapped).toEqual(read.control);
    }
  });
});

describe('reporting gap: several gaps', () => {
  const run = (gaps: ReportingGapInput[]) => {
    const control = newSim();
    const gapped = newSim();
    bookAll(control);
    bookAll(gapped);
    for (const gap of gaps) gapped.setReportingGap(gap, NOW);
    return { control, gapped };
  };
  const reportsOn = (sim: InventorySimulation, date: string) => BOOKINGS.map(id => reportedOf(sim.delivery(id, noon(date))));

  it('holds the report across two overlapping gaps and backfills the day after both', () => {
    const { control, gapped } = run([
      gapInput({ gap_id: 'a', start_date: '2026-12-05', end_date: '2026-12-07' }),
      gapInput({ gap_id: 'b', start_date: '2026-12-06', end_date: '2026-12-09' }),
    ]);
    const held = reportsOn(gapped, '2026-12-04');
    expect(held).toEqual(reportsOn(control, '2026-12-04'));
    for (const date of dateRange('2026-12-05', 5)) expect(reportsOn(gapped, date)).toEqual(held);
    expect(reportsOn(control, '2026-12-09')).not.toEqual(held);
    expect(reportsOn(gapped, '2026-12-10')).toEqual(reportsOn(control, '2026-12-10'));
  });

  it('holds the report across two adjacent gaps and backfills the day after both', () => {
    const { control, gapped } = run([
      gapInput({ gap_id: 'a', start_date: '2026-12-05', end_date: '2026-12-06' }),
      gapInput({ gap_id: 'b', start_date: '2026-12-07', end_date: '2026-12-08' }),
    ]);
    const held = reportsOn(gapped, '2026-12-04');
    for (const date of dateRange('2026-12-05', 4)) expect(reportsOn(gapped, date)).toEqual(held);
    expect(reportsOn(gapped, '2026-12-09')).toEqual(reportsOn(control, '2026-12-09'));
  });

  it('reports again on the day between two separated gaps', () => {
    const { control, gapped } = run([
      gapInput({ gap_id: 'a', start_date: '2026-12-05', end_date: '2026-12-06' }),
      gapInput({ gap_id: 'b', start_date: '2026-12-08', end_date: '2026-12-09' }),
    ]);
    const held = reportsOn(gapped, '2026-12-04');
    expect(reportsOn(gapped, '2026-12-05')).toEqual(held);
    expect(reportsOn(gapped, '2026-12-06')).toEqual(held);
    expect(reportsOn(gapped, '2026-12-07')).toEqual(reportsOn(control, '2026-12-07'));
    const between = reportsOn(gapped, '2026-12-07');
    expect(between).not.toEqual(held);
    expect(reportsOn(gapped, '2026-12-08')).toEqual(between);
    expect(reportsOn(gapped, '2026-12-09')).toEqual(between);
    expect(reportsOn(gapped, '2026-12-10')).toEqual(reportsOn(control, '2026-12-10'));
  });
});

describe('reporting gap: injected delivery', () => {
  const metrics = { impressions: 40_000, spend: 120, clicks: 800, viewable_impressions: 30_000, completed_views: 0, conversions: 100 };

  it('is reported at once on a gap day while the served days stay held', () => {
    const sim = newSim();
    bookAll(sim);
    sim.setReportingGap(gapInput(), NOW);
    const held = sim.delivery('g', noon('2026-12-04'));
    const day = noon('2026-12-06');
    sim.injectDelivery('g', metrics, day);
    const report = sim.delivery('g', day);
    expect(report.days.filter(record => !record.simulated)).toEqual(held.days);
    const injected = report.days.filter(record => record.simulated);
    expect(injected).toHaveLength(1);
    expect(injected[0]).toMatchObject({ impressions: 40_000, spend: 120, conversions: 100, simulated: true });
    expect(report.totals.impressions).toBe(held.totals.impressions + 40_000);
    expect(report.totals.conversions).toBe(held.totals.conversions + 100);
    expect(report.reported_through_day).toBe(held.reported_through_day);
  });
});

describe('reporting gap: validation', () => {
  it.each([
    ['8 days', { start_date: '2026-12-05', end_date: '2026-12-12' }, 'at most'],
    ['a month', { start_date: '2026-12-05', end_date: '2027-01-05' }, 'at most'],
    ['start after end', { start_date: '2026-12-10', end_date: '2026-12-09' }, 'start_date'],
    ['bad start date', { start_date: '2026-13-01' }, 'start_date'],
    ['malformed end date', { end_date: 'tomorrow' }, 'end_date'],
    ['missing end date', { end_date: undefined as unknown as string }, 'end_date'],
    ['null end date', { end_date: null as unknown as string }, 'end_date'],
    ['numeric end date', { end_date: 20261207 as unknown as string }, 'end_date'],
    ['missing start date', { start_date: undefined as unknown as string }, 'start_date'],
    ['window before the season', { start_date: '2026-01-01', end_date: '2026-01-03' }, 'season'],
    ['window after the season', { start_date: '2030-01-01', end_date: '2030-01-03' }, 'season'],
    ['uppercase gap_id', { gap_id: 'Outage' }, 'gap_id'],
    ['empty gap_id', { gap_id: '' }, 'gap_id'],
    ['leading dash gap_id', { gap_id: '-x' }, 'gap_id'],
    ['65-character gap_id', { gap_id: 'a'.repeat(65) }, 'gap_id'],
    ['non-string gap_id', { gap_id: 7 as unknown as string }, 'gap_id'],
  ] as Array<[string, Partial<ReportingGapInput>, string]>)('refuses %s', (_label, overrides, part) => {
    expectEngineError(() => newSim().setReportingGap(gapInput(overrides), NOW), 'INVALID_REPORTING_GAP', part);
    expectEngineError(() => validateReportingGap(TRAFFIC, gapInput(overrides)), 'INVALID_REPORTING_GAP', part);
  });

  it('accepts a gap of 1 day and of 7 days, and holds the limit in a constant', () => {
    expect(MAX_GAP_DAYS).toBe(7);
    const sim = newSim();
    expect(sim.setReportingGap(gapInput({ gap_id: 'one', start_date: '2026-12-05', end_date: '2026-12-05' }), NOW).gap_id).toBe('one');
    expect(sim.setReportingGap(gapInput({ gap_id: 'seven', start_date: '2026-12-10', end_date: '2026-12-16' }), NOW).gap_id).toBe('seven');
  });

  it('accepts a window that runs past the end of the season', () => {
    const sim = newSim();
    const lastTwo = dateAfter(LAST_DATE, -1);
    expect(sim.setReportingGap(gapInput({ gap_id: 'edge', start_date: lastTwo, end_date: dateAfter(LAST_DATE, 3) }), NOW).gap_id).toBe('edge');
  });

  it('refuses an 11th gap and holds exactly ten', () => {
    expect(MAX_REPORTING_GAPS).toBe(10);
    const sim = newSim();
    for (let i = 0; i < 10; i++) sim.setReportingGap(gapInput({ gap_id: `g${String(i).padStart(2, '0')}` }), NOW);
    expect(sim.reportingGaps()).toHaveLength(10);
    expectEngineError(() => sim.setReportingGap(gapInput({ gap_id: 'one-too-many' }), NOW), 'INVALID_REPORTING_GAP', '10');
    expect(sim.reportingGaps()).toHaveLength(10);
  });

  it('refuses a start before the sandbox day as locked', () => {
    expectEngineError(() => newSim().setReportingGap(gapInput({ start_date: '2026-11-29', end_date: '2026-12-02' }), NOW), 'REPORTING_GAP_LOCKED', 'sandbox day');
    expectEngineError(() => newSim().setReportingGap(gapInput({ start_date: '2026-11-01', end_date: '2026-11-03' }), NOW), 'REPORTING_GAP_LOCKED');
  });

  it('stores a normalised record, without the fields it does not define', () => {
    const stored = newSim().setReportingGap({ ...gapInput(), extra: 'ignored' } as ReportingGapInput, NOW);
    expect(stored).toStrictEqual({
      gap_id: 'outage-1', start_date: '2026-12-05', end_date: '2026-12-07', delivery_types: ['non_guaranteed', 'guaranteed'],
    });
  });
});

describe('reporting gap: retries and clearing', () => {
  it('treats the same set again as a no-op, even after the clock moved past the start', () => {
    const sim = newSim();
    const first = sim.setReportingGap(gapInput({ start_date: '2026-12-02', end_date: '2026-12-03' }), NOW);
    const later = noon('2026-12-10');
    sim.advanceTo(later);
    const again = sim.setReportingGap(gapInput({ start_date: '2026-12-02', end_date: '2026-12-03' }), later);
    expect(again).toEqual(first);
    expect(sim.reportingGaps()).toEqual([first]);
  });

  it('refuses the same id with different params as locked, before and after the clock moves', () => {
    const sim = newSim();
    sim.setReportingGap(gapInput(), NOW);
    expectEngineError(() => sim.setReportingGap(gapInput({ end_date: '2026-12-08' }), NOW), 'REPORTING_GAP_LOCKED', 'already exists');
    expectEngineError(() => sim.setReportingGap(gapInput({ start_date: '2026-12-04' }), NOW), 'REPORTING_GAP_LOCKED');
    const later = noon('2026-12-10');
    expectEngineError(() => sim.setReportingGap(gapInput({ end_date: '2026-12-08' }), later), 'REPORTING_GAP_LOCKED', 'already exists');
    expect(sim.reportingGaps()).toEqual([gapInput()]);
  });

  it('keeps the gaps in gap_id order', () => {
    const sim = newSim();
    for (const gap_id of ['b', 'c', 'a']) sim.setReportingGap(gapInput({ gap_id }), NOW);
    expect(sim.reportingGaps().map(gap => gap.gap_id)).toEqual(['a', 'b', 'c']);
  });

  it('removes a gap that has not started and drops the key with the last one', () => {
    const sim = newSim();
    sim.setReportingGap(gapInput({ gap_id: 'a' }), NOW);
    sim.setReportingGap(gapInput({ gap_id: 'b' }), NOW);
    expect(sim.clearReportingGaps('a', NOW).map(gap => gap.gap_id)).toEqual(['b']);
    expect(sim.clearReportingGaps('b', NOW)).toEqual([]);
    expect('reporting_gaps' in sim.state).toBe(false);
  });

  it('refuses to clear a gap that has started', () => {
    const sim = newSim();
    bookAll(sim);
    sim.setReportingGap(gapInput({ start_date: '2026-12-02', end_date: '2026-12-03' }), NOW);
    const later = noon('2026-12-05');
    sim.advanceTo(later);
    expectEngineError(() => sim.clearReportingGaps('outage-1', later), 'REPORTING_GAP_LOCKED', 'has started');
    expect(sim.reportingGaps()).toHaveLength(1);
  });

  it('clears an absent id, or an empty market, without complaint', () => {
    const sim = newSim();
    expect(sim.clearReportingGaps('nothing', NOW)).toEqual([]);
    expect(sim.clearReportingGaps(undefined, NOW)).toEqual([]);
    sim.setReportingGap(gapInput({ gap_id: 'a' }), NOW);
    expect(sim.clearReportingGaps('nothing', NOW).map(gap => gap.gap_id)).toEqual(['a']);
  });

  it('clears every gap when no id is given, or refuses all of it if one has started', () => {
    const sim = newSim();
    sim.setReportingGap(gapInput({ gap_id: 'a', start_date: '2026-12-02', end_date: '2026-12-03' }), NOW);
    sim.setReportingGap(gapInput({ gap_id: 'b', start_date: '2026-12-20', end_date: '2026-12-21' }), NOW);
    expect(sim.clearReportingGaps(undefined, NOW)).toEqual([]);
    sim.setReportingGap(gapInput({ gap_id: 'a', start_date: '2026-12-02', end_date: '2026-12-03' }), NOW);
    sim.setReportingGap(gapInput({ gap_id: 'b', start_date: '2026-12-20', end_date: '2026-12-21' }), NOW);
    const later = noon('2026-12-05');
    sim.advanceTo(later);
    expectEngineError(() => sim.clearReportingGaps(undefined, later), 'REPORTING_GAP_LOCKED');
    expect(sim.reportingGaps().map(gap => gap.gap_id)).toEqual(['a', 'b']);
  });

  it('returns copies: editing a returned gap does not touch the market', () => {
    const sim = newSim();
    const stored = sim.setReportingGap(gapInput(), NOW);
    stored.end_date = '2026-12-30';
    expect(sim.reportingGaps()[0].end_date).toBe('2026-12-07');
    const left = sim.clearReportingGaps('nothing', NOW);
    left[0].end_date = '2026-12-30';
    expect(sim.reportingGaps()[0].end_date).toBe('2026-12-07');
  });
});

describe('reporting gap: starts strictly after the sandbox day', () => {
  const T = '2026-12-05';
  const NEXT = '2026-12-06';
  const reportsOn = (sim: InventorySimulation, date: string) => BOOKINGS.map(id => reportedOf(sim.delivery(id, noon(date))));

  /** A market with every line booked, read on the day before T and on T. */
  const onDayT = () => {
    const sim = newSim();
    bookAll(sim);
    const before = { dayBefore: reportsOn(sim, dateAfter(T, -1)), dayT: reportsOn(sim, T) };
    return { sim, before };
  };

  it('refuses a start on the sandbox day after a read on it', () => {
    const { sim } = onDayT();
    expectEngineError(() => sim.setReportingGap(gapInput({ start_date: T, end_date: NEXT }), noon(T)), 'REPORTING_GAP_LOCKED', `start_date ${T} is not after the sandbox day ${T}`);
    expect(sim.reportingGaps()).toEqual([]);
    expect('reporting_gaps' in sim.state).toBe(false);
  });

  it('refuses a start the day before the sandbox day', () => {
    const { sim } = onDayT();
    expectEngineError(() => sim.setReportingGap(gapInput({ start_date: dateAfter(T, -1), end_date: T }), noon(T)), 'REPORTING_GAP_LOCKED', 'is not after the sandbox day');
  });

  it('accepts a start the day after the sandbox day and leaves the reports already readable unchanged', () => {
    const { sim, before } = onDayT();
    const set = sim.setReportingGap(gapInput({ start_date: NEXT, end_date: dateAfter(NEXT, 1) }), noon(T));
    expect(set).toMatchObject({ gap_id: 'outage-1', start_date: NEXT });
    expect(reportsOn(sim, dateAfter(T, -1))).toEqual(before.dayBefore);
    expect(reportsOn(sim, T)).toEqual(before.dayT);
  });

  it('holds the report from the start day on, repeating the report of the sandbox day it was set on', () => {
    const { sim, before } = onDayT();
    sim.setReportingGap(gapInput({ start_date: NEXT, end_date: dateAfter(NEXT, 1) }), noon(T));
    expect(reportsOn(sim, NEXT)).toEqual(before.dayT);
    expect(reportsOn(sim, dateAfter(NEXT, 1))).toEqual(before.dayT);
    expect(reportsOn(sim, dateAfter(NEXT, 2))).not.toEqual(before.dayT);
  });

  it('treats an identical retry of the accepted gap as a no-op once the clock has passed its start', () => {
    const { sim } = onDayT();
    const first = sim.setReportingGap(gapInput({ start_date: NEXT, end_date: dateAfter(NEXT, 1) }), noon(T));
    for (const date of [NEXT, dateAfter(NEXT, 1), dateAfter(NEXT, 5)]) {
      const again = sim.setReportingGap(gapInput({ start_date: NEXT, end_date: dateAfter(NEXT, 1) }), noon(date));
      expect(again).toEqual(first);
    }
    expect(sim.reportingGaps()).toEqual([first]);
  });

  it('still refuses the same id with other params once the clock has passed the start', () => {
    const { sim } = onDayT();
    sim.setReportingGap(gapInput({ start_date: NEXT, end_date: dateAfter(NEXT, 1) }), noon(T));
    expectEngineError(() => sim.setReportingGap(gapInput({ start_date: NEXT, end_date: dateAfter(NEXT, 2) }), noon(NEXT)), 'REPORTING_GAP_LOCKED', 'already exists');
  });

  it('clears a gap that starts the day after the sandbox day', () => {
    const { sim, before } = onDayT();
    sim.setReportingGap(gapInput({ start_date: NEXT, end_date: dateAfter(NEXT, 1) }), noon(T));
    expect(sim.clearReportingGaps('outage-1', noon(T))).toEqual([]);
    expect('reporting_gaps' in sim.state).toBe(false);
    expect(reportsOn(sim, T)).toEqual(before.dayT);
  });

  it('refuses to clear a gap once the sandbox day has reached its start', () => {
    const { sim } = onDayT();
    sim.setReportingGap(gapInput({ start_date: NEXT, end_date: dateAfter(NEXT, 1) }), noon(T));
    expectEngineError(() => sim.clearReportingGaps('outage-1', noon(NEXT)), 'REPORTING_GAP_LOCKED', 'has started');
    expectEngineError(() => sim.clearReportingGaps(undefined, noon(dateAfter(NEXT, 3))), 'REPORTING_GAP_LOCKED', 'has started');
    expect(sim.reportingGaps()).toHaveLength(1);
  });

  it('refuses a gap that starts on the sandbox day on the content season too', () => {
    const sim = newSim(CONTENT_SEASON);
    expectEngineError(() => sim.setReportingGap(gapInput({ start_date: '2026-12-05', end_date: '2026-12-06' }), noon('2026-12-05')), 'REPORTING_GAP_LOCKED', 'is not after the sandbox day');
    expect(sim.setReportingGap(gapInput({ start_date: '2026-12-06', end_date: '2026-12-07' }), noon('2026-12-05'))).toMatchObject({ start_date: '2026-12-06' });
  });
});

describe('reporting gap: determinism', () => {
  it('gives the same state and the same reports for the same seed and calls', () => {
    const run = () => {
      const sim = newSim();
      bookAll(sim);
      sim.setReportingGap(gapInput({ gap_id: 'a' }), NOW);
      sim.setReportingGap(gapInput({ gap_id: 'b', start_date: '2026-12-09', end_date: '2026-12-10' }), NOW);
      const reports = dateRange('2026-12-02', 12).map(date => BOOKINGS.map(id => sim.delivery(id, noon(date))));
      return { state: sim.state, reports };
    };
    expect(run()).toEqual(run());
  });

  it('never touches the shared season traffic, a forecast or a goal line\'s availability', () => {
    const snapshot = (day: number) => JSON.stringify([...TRAFFIC.day(day).actual].sort((a, b) => a[0] - b[0]));
    const days = [TRAFFIC.calendar.dayOfDate('2026-12-01'), TRAFFIC.calendar.dayOfDate('2026-12-06')];
    const before = days.map(snapshot);
    const control = newSim();
    const gapped = newSim();
    bookAll(control);
    bookAll(gapped);
    gapped.setReportingGap(gapInput(), NOW);
    const reads = (sim: InventorySimulation, nowMs: number) => ({
      auction: sim.forecast({ product_id: 'ros_display_auction', ...FLIGHT, budget: 6000, bid_cpm: 3 }, nowMs),
      available: sim.bookingAvailable('g', nowMs),
    });
    for (const date of ['2026-12-03', '2026-12-06', '2026-12-10']) expect(reads(gapped, noon(date))).toEqual(reads(control, noon(date)));
    expect(days.map(snapshot)).toEqual(before);
  });
});

describe('reporting gap: together with a conversion cut', () => {
  const CUT: ConversionCutInput = {
    cut_id: 'landing-1', conversion_factor: 0.3, start_date: '2026-12-01', end_date: '2026-12-30', delivery_types: ['non_guaranteed', 'guaranteed'],
  };
  const READS = dateRange('2026-12-02', 10);

  it('reports the cut conversions, held through the gap and backfilled after it', () => {
    const cutOnly = newSim();
    const both = newSim();
    const gapOnly = newSim();
    for (const sim of [cutOnly, both, gapOnly]) bookAll(sim);
    cutOnly.setConversionCut(CUT, NOW);
    both.setConversionCut(CUT, NOW);
    both.setReportingGap(gapInput(), NOW);
    gapOnly.setReportingGap(gapInput(), NOW);
    for (const date of READS) {
      for (const id of BOOKINGS) {
        const report = both.delivery(id, noon(date));
        const reference = cutOnly.delivery(id, noon(date));
        const plain = gapOnly.delivery(id, noon(date));
        const held = date >= '2026-12-05' && date <= '2026-12-07';
        if (held) {
          const dayBefore = both.delivery(id, noon('2026-12-04'));
          expect(reportedOf(report)).toEqual(reportedOf(dayBefore));
        } else {
          expect(report).toEqual(reference);
        }
        expect(report.days.map(record => record.date)).toEqual(plain.days.map(record => record.date));
      }
    }
    const backfilled = both.delivery('g', noon('2026-12-08'));
    const uncut = gapOnly.delivery('g', noon('2026-12-08'));
    expect(backfilled.totals.conversions).toBeLessThan(uncut.totals.conversions);
    expect(backfilled.totals.impressions).toBe(uncut.totals.impressions);
    expect(backfilled.totals.conversions).toBe(backfilled.days.reduce((sum, record) => sum + record.conversions, 0));
  });
});

describe('reporting gap: simulation truth', () => {
  const run = () => {
    const control = newSim();
    const gapped = newSim();
    bookAll(control);
    bookAll(gapped);
    gapped.setReportingGap(gapInput(), NOW);
    const later = noon('2026-12-06');
    control.advanceTo(later);
    gapped.advanceTo(later);
    return { control, gapped };
  };

  it('reports each gap, as copies', () => {
    const { gapped } = run();
    const truth = simulationTruth(gapped);
    expect(truth.reporting_gaps).toEqual(gapped.reportingGaps());
    truth.reporting_gaps![0].end_date = '2026-12-30';
    expect(gapped.reportingGaps()[0].end_date).toBe('2026-12-07');
  });

  it('omits the key when no gap exists, or none remains', () => {
    const { control } = run();
    expect('reporting_gaps' in simulationTruth(control)).toBe(false);
    const sim = newSim();
    sim.setReportingGap(gapInput(), NOW);
    sim.clearReportingGaps('outage-1', NOW);
    expect('reporting_gaps' in simulationTruth(sim)).toBe(false);
  });

  it('reports the real delivery, as a market without the gap does, apart from the key', () => {
    const { control, gapped } = run();
    const { reporting_gaps: _gaps, ...truth } = simulationTruth(gapped);
    expect(truth).toEqual(simulationTruth(control));
  });
});

describe('reporting gap: delivery type scope', () => {
  const GAP = { start_date: '2026-12-05', end_date: '2026-12-07' };
  const READS = dateRange('2026-12-02', 12);
  const gapDates = dateRange(GAP.start_date, 3);
  const AUCTION = ['n'] as const;
  const GUARANTEED = ['g', 't'] as const;

  const withGap = (...gaps: ReportingGapInput[]) => {
    const control = newSim();
    const gapped = newSim();
    bookAll(control);
    bookAll(gapped);
    for (const gap of gaps) gapped.setReportingGap(gap, NOW);
    return { control, gapped };
  };
  const scoped = (delivery_types?: unknown[]) => {
    const { delivery_types: _scope, ...rest } = gapInput(GAP);
    return withGap(delivery_types === undefined ? rest : { ...rest, delivery_types });
  };

  const expectHeld = (sim: InventorySimulation, control: InventorySimulation, ids: readonly string[]) => {
    for (const id of ids) {
      const held = sim.delivery(id, noon('2026-12-04'));
      for (const date of gapDates) {
        expect(reportedOf(sim.delivery(id, noon(date)))).toEqual(reportedOf(held));
        expect(control.delivery(id, noon(date)).totals.impressions).toBeGreaterThan(held.totals.impressions);
      }
    }
  };
  const expectUntouched = (sim: InventorySimulation, control: InventorySimulation, ids: readonly string[]) => {
    for (const id of ids) {
      for (const date of READS) expect(sim.delivery(id, noon(date))).toEqual(control.delivery(id, noon(date)));
    }
  };
  const expectBackfilled = (sim: InventorySimulation, control: InventorySimulation, ids: readonly string[]) => {
    for (const id of ids) {
      for (const date of READS.filter(candidate => candidate < GAP.start_date || candidate > GAP.end_date)) {
        expect(sim.delivery(id, noon(date))).toEqual(control.delivery(id, noon(date)));
      }
    }
  };

  it('holds only the auction line when the scope is omitted', () => {
    const { control, gapped } = scoped();
    expectHeld(gapped, control, AUCTION);
    expectBackfilled(gapped, control, AUCTION);
    expectUntouched(gapped, control, GUARANTEED);
  });

  it('holds the goal line and the share-of-voice line, not the auction line, for guaranteed', () => {
    const { control, gapped } = scoped(['guaranteed']);
    expectHeld(gapped, control, GUARANTEED);
    expectBackfilled(gapped, control, GUARANTEED);
    expectUntouched(gapped, control, AUCTION);
  });

  it('holds every line for both delivery types, in either order', () => {
    for (const types of [['non_guaranteed', 'guaranteed'], ['guaranteed', 'non_guaranteed']]) {
      const { control, gapped } = scoped(types);
      expectHeld(gapped, control, BOOKINGS);
      expectBackfilled(gapped, control, BOOKINGS);
    }
  });

  it('keeps the guaranteed line growing while the auction line is held, and backfills the auction line in full the day after', () => {
    const { control, gapped } = scoped();
    const frozen = gapped.delivery('n', noon('2026-12-04'));
    let previous = gapped.delivery('g', noon('2026-12-04')).totals.impressions;
    for (const date of gapDates) {
      expect(gapped.delivery('n', noon(date)).totals).toEqual(frozen.totals);
      const grown = gapped.delivery('g', noon(date)).totals.impressions;
      expect(grown).toBeGreaterThan(previous);
      previous = grown;
    }
    const backfill = gapped.delivery('n', noon('2026-12-08'));
    expect(backfill).toEqual(control.delivery('n', noon('2026-12-08')));
    expect(backfill.days.length).toBeGreaterThanOrEqual(frozen.days.length + 3);
    expect(backfill.totals.impressions).toBeGreaterThan(frozen.totals.impressions);
  });

  it('shows a gap scoped to a delivery type with no booking of that type in truth, and holds nothing', () => {
    const control = newSim();
    const gapped = newSim();
    for (const sim of [control, gapped]) {
      sim.book({ booking_id: 'n', product_id: 'ros_display_auction', ...FLIGHT, budget: 6000, bid_cpm: 3 }, NOW);
    }
    gapped.setReportingGap(gapInput({ ...GAP, delivery_types: ['guaranteed'] }), NOW);
    expect(simulationTruth(gapped).reporting_gaps).toEqual([expect.objectContaining({ gap_id: 'outage-1', delivery_types: ['guaranteed'] })]);
    for (const date of READS) expect(gapped.delivery('n', noon(date))).toEqual(control.delivery('n', noon(date)));
  });

  it('computes the release day of each line from only the gaps that list its delivery type', () => {
    const { control, gapped } = withGap(
      gapInput({ gap_id: 'a', start_date: '2026-12-05', end_date: '2026-12-07', delivery_types: ['non_guaranteed'] }),
      gapInput({ gap_id: 'b', start_date: '2026-12-06', end_date: '2026-12-09', delivery_types: ['guaranteed'] }),
    );
    const auctionHeld = gapped.delivery('n', noon('2026-12-04'));
    for (const date of dateRange('2026-12-05', 3)) {
      expect(reportedOf(gapped.delivery('n', noon(date)))).toEqual(reportedOf(auctionHeld));
    }
    expect(gapped.delivery('n', noon('2026-12-08'))).toEqual(control.delivery('n', noon('2026-12-08')));
    expect(gapped.delivery('n', noon('2026-12-09'))).toEqual(control.delivery('n', noon('2026-12-09')));
    for (const id of GUARANTEED) {
      expect(gapped.delivery(id, noon('2026-12-05'))).toEqual(control.delivery(id, noon('2026-12-05')));
      const held = gapped.delivery(id, noon('2026-12-05'));
      for (const date of dateRange('2026-12-06', 4)) {
        expect(reportedOf(gapped.delivery(id, noon(date)))).toEqual(reportedOf(held));
      }
      expect(gapped.delivery(id, noon('2026-12-10'))).toEqual(control.delivery(id, noon('2026-12-10')));
    }
  });

  it('chains two overlapping gaps that list the same delivery type', () => {
    const { control, gapped } = withGap(
      gapInput({ gap_id: 'a', start_date: '2026-12-05', end_date: '2026-12-07', delivery_types: ['guaranteed'] }),
      gapInput({ gap_id: 'b', start_date: '2026-12-06', end_date: '2026-12-09', delivery_types: ['non_guaranteed', 'guaranteed'] }),
    );
    const held = gapped.delivery('g', noon('2026-12-04'));
    for (const date of dateRange('2026-12-05', 5)) expect(reportedOf(gapped.delivery('g', noon(date)))).toEqual(reportedOf(held));
    expect(gapped.delivery('g', noon('2026-12-10'))).toEqual(control.delivery('g', noon('2026-12-10')));
    const auctionHeld = gapped.delivery('n', noon('2026-12-05'));
    expect(auctionHeld).toEqual(control.delivery('n', noon('2026-12-05')));
    for (const date of dateRange('2026-12-06', 4)) expect(reportedOf(gapped.delivery('n', noon(date)))).toEqual(reportedOf(auctionHeld));
  });

  it('leaves delivery, spend and pacing in the market untouched whatever the scope', () => {
    for (const delivery_types of [undefined, ['guaranteed'], ['non_guaranteed', 'guaranteed']]) {
      const plain = newSim();
      bookAll(plain);
      const { gapped } = scoped(delivery_types);
      for (const date of READS) {
        plain.advanceTo(noon(date));
        gapped.advanceTo(noon(date));
        expect(gapped.state.bookings).toEqual(plain.state.bookings);
        expect(gapped.state.log).toEqual(plain.state.log);
      }
    }
  });
});

describe('reporting gap: delivery_types validation', () => {
  it.each([
    ['an empty array', []],
    ['the auction booking kind', ['auction']],
    ['a repeated type', ['guaranteed', 'guaranteed']],
    ['a string', 'guaranteed'],
    ['a number in an array', [1]],
    ['null', null],
    ['a mix of a valid and an invalid type', ['non_guaranteed', 'auction']],
    ['a wrong case', 'Guaranteed'],
    ['a wrong case in an array', ['Guaranteed']],
    ['an object', {}],
  ] as Array<[string, unknown]>)('refuses %s', (_label, delivery_types) => {
    const input = gapInput({ delivery_types });
    const sim = newSim();
    expectEngineError(() => sim.setReportingGap(input, NOW), 'INVALID_REPORTING_GAP', 'delivery_types');
    expectEngineError(() => validateReportingGap(TRAFFIC, input), 'INVALID_REPORTING_GAP', 'delivery_types');
    expect(sim.reportingGaps()).toEqual([]);
    expect('reporting_gaps' in sim.state).toBe(false);
  });

  it('does not echo a long or structured entry back in the message', () => {
    const long = 'x'.repeat(500);
    for (const entry of [long, { nested: long }, [long]]) {
      let message = '';
      try {
        validateReportingGap(TRAFFIC, gapInput({ delivery_types: [entry] }));
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('delivery_types');
      expect(message.length).toBeLessThan(200);
      expect(message).not.toContain(long);
    }
  });

  it('fills the default scope when delivery_types is omitted', () => {
    const { delivery_types: _scope, ...omitted } = gapInput();
    expect(validateReportingGap(TRAFFIC, omitted).delivery_types).toEqual(['non_guaranteed']);
  });

  it('treats a stored gap with no delivery_types as the default scope: retrying it with the default set is a no-op', () => {
    const sim = newSim();
    const { delivery_types: _scope, ...legacy } = sim.setReportingGap(gapInput(), NOW);
    sim.state.reporting_gaps = [legacy as ReportingGap];
    const again = sim.setReportingGap(gapInput({ delivery_types: undefined }), NOW);
    expect(again).toEqual(legacy);
    expect(sim.state.reporting_gaps).toEqual([legacy]);
    expect(sim.reportingGaps()).toHaveLength(1);
    expectEngineError(() => sim.setReportingGap(gapInput({ delivery_types: ['guaranteed'] }), NOW), 'REPORTING_GAP_LOCKED', 'already exists');
  });

  it('treats an omitted scope and an explicit ["non_guaranteed"] as the same params', () => {
    const { delivery_types: _scope, ...omitted } = gapInput();
    const sim = newSim();
    const first = sim.setReportingGap(omitted, NOW);
    const later = noon('2026-12-10');
    sim.advanceTo(later);
    expect(sim.setReportingGap(gapInput({ delivery_types: ['non_guaranteed'] }), later)).toEqual(first);
    expect(sim.reportingGaps()).toEqual([first]);
  });

  it('treats the same set in another order as a no-op and keeps the order first given', () => {
    const sim = newSim();
    const first = sim.setReportingGap(gapInput({ delivery_types: ['non_guaranteed', 'guaranteed'] }), NOW);
    const again = sim.setReportingGap(gapInput({ delivery_types: ['guaranteed', 'non_guaranteed'] }), NOW);
    expect(again).toEqual(first);
    expect(sim.reportingGaps()[0].delivery_types).toEqual(['non_guaranteed', 'guaranteed']);
  });

  it('refuses the same id with a different set as locked', () => {
    const sim = newSim();
    sim.setReportingGap(gapInput({ delivery_types: ['guaranteed'] }), NOW);
    expectEngineError(() => sim.setReportingGap(gapInput({ delivery_types: ['non_guaranteed'] }), NOW), 'REPORTING_GAP_LOCKED', 'already exists');
    expectEngineError(() => sim.setReportingGap(gapInput({ delivery_types: ['non_guaranteed', 'guaranteed'] }), NOW), 'REPORTING_GAP_LOCKED');
    expect(sim.reportingGaps()[0].delivery_types).toEqual(['guaranteed']);
  });

  it('echoes the delivery types in truth in the order given, and the default when omitted', () => {
    const sim = newSim();
    const { delivery_types: _scope, ...omitted } = gapInput({ gap_id: 'a' });
    sim.setReportingGap(omitted, NOW);
    sim.setReportingGap(gapInput({ gap_id: 'b', delivery_types: ['guaranteed', 'non_guaranteed'] }), NOW);
    sim.setReportingGap(gapInput({ gap_id: 'c', delivery_types: ['guaranteed'] }), NOW);
    expect(simulationTruth(sim).reporting_gaps!.map(gap => [gap.gap_id, gap.delivery_types])).toEqual([
      ['a', ['non_guaranteed']],
      ['b', ['guaranteed', 'non_guaranteed']],
      ['c', ['guaranteed']],
    ]);
  });
});
