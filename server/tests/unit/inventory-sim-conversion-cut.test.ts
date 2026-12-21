/**
 * The conversion cut: a sandbox fault that scales the conversions of every line
 * a caller has served, for a date window, as if a landing page had broken.
 * Impressions, spend, clicks and every other metric are untouched.
 */
import { describe, expect, it } from 'vitest';
import {
  ADSERVER_SEASON,
  EngineError,
  InventorySimulation,
  simulationTruth,
  trafficFor,
  validateConversionCut,
  type BookingDay,
  type ConversionCutInput,
} from '../../src/training-agent/inventory-sim/engine/index.js';
import { conversionFactorOn, cutConversions } from '../../src/training-agent/inventory-sim/engine/conversion-cut.js';
import type { FaultDeliveryType } from '../../src/training-agent/inventory-sim/engine/faults.js';
import type { ConversionCut } from '../../src/training-agent/inventory-sim/engine/types.js';

const at = (iso: string) => Date.parse(iso);
const NOW = at('2026-11-30T12:00:00Z');
const FLIGHT = { flight_start_ms: at('2026-12-01T00:00:00Z'), flight_end_ms: at('2026-12-30T00:00:00Z') };
const TRAFFIC = trafficFor(ADSERVER_SEASON);
/** The season day of the flight's first date. */
const DAY_1 = TRAFFIC.calendar.dayOfDate('2026-12-01');
const LAST_DATE = TRAFFIC.calendar.dateOf(TRAFFIC.calendar.days - 1);
const AFTER_DAY = (date: string) => at(`${date}T00:00:00Z`) + 24 * 3_600_000;
const dayOf = (date: string) => TRAFFIC.calendar.dayOfDate(date);

const cutInput = (overrides: Partial<ConversionCutInput> = {}): ConversionCutInput => ({
  cut_id: 'landing-1',
  conversion_factor: 0.2,
  start_date: '2026-12-01',
  end_date: '2026-12-30',
  delivery_types: ['non_guaranteed', 'guaranteed'],
  ...overrides,
});

const newSim = (): InventorySimulation => InventorySimulation.create(ADSERVER_SEASON, NOW);

/** One line of each kind: auction, guaranteed goal and share of voice. */
const BOOKINGS = ['n', 'g', 't'] as const;
function bookAll(sim: InventorySimulation): void {
  sim.book({ booking_id: 'n', product_id: 'ros_display_auction', ...FLIGHT, budget: 6000, bid_cpm: 3 }, NOW);
  sim.book({ booking_id: 'g', product_id: 'ros_display_guaranteed', ...FLIGHT, budget: 50_000, impression_goal: 3_000_000 }, NOW);
  sim.book({
    booking_id: 't', product_id: 'homepage_takeover_daily',
    flight_start_ms: at('2026-12-02T00:00:00Z'), flight_end_ms: at('2026-12-06T00:00:00Z'), budget: 2000,
  }, NOW);
}

function bookAuction(sim: InventorySimulation, booking_id = 'n'): void {
  sim.book({ booking_id, product_id: 'ros_display_auction', ...FLIGHT, budget: 6000, bid_cpm: 3 }, NOW);
}

/** The unrounded conversions a record's cells produced: the sum, in cell order, of count × click rate × conversion rate. */
function rawOf(sim: InventorySimulation, record: BookingDay): number {
  let raw = 0;
  for (const [cell, count] of record.cells) {
    const rates = sim.traffic.rates(record.day, cell);
    raw += count * rates.click_rate * rates.conversion_rate;
  }
  return raw;
}

interface ReplayedDay {
  record: BookingDay;
  raw: number;
  expected: number;
  /** What the carry rule records for the day. */
  conversions: number;
  /** The carry after the day. */
  carry: number;
  faulted: boolean;
}

/**
 * A booking's served days replayed with the carry rule from the cell rates alone: on a day `factorsOn`
 * names factors for, expected = raw times each factor in turn, exact = expected + carry, recorded =
 * max(0, round(exact)), carry = exact - recorded; any other day rounds raw and leaves the carry.
 */
function replay(sim: InventorySimulation, id: string, factorsOn: (day: number) => number[]): ReplayedDay[] {
  let carry = 0;
  return sim.booking(id).days.filter(record => !record.simulated).map(record => {
    const raw = rawOf(sim, record);
    const factors = factorsOn(record.day);
    if (factors.length === 0) return { record, raw, expected: raw, conversions: Math.round(raw), carry, faulted: false };
    let expected = raw;
    for (const factor of factors) expected *= factor;
    const exact = expected + carry;
    const conversions = Math.max(0, Math.round(exact));
    carry = exact - conversions;
    return { record, raw, expected, conversions, carry, faulted: true };
  });
}

const throughout = (...factors: number[]) => () => factors;
const between = (first: string, last: string, ...factors: number[]) => (day: number) => (day >= dayOf(first) && day <= dayOf(last) ? factors : []);
const hasAtMostTwoDecimals = (value: number) => Math.round(value * 100) / 100 === value;

/** Raw minus expected conversions over every booking-day the replays hold: what the cuts together removed. */
const removedBy = (replays: ReplayedDay[][]): number =>
  replays.reduce((sum, days) => sum + days.reduce((daySum, day) => daySum + (day.raw - day.expected), 0), 0);
const bookingDays = (replays: ReplayedDay[][]): number => replays.reduce((sum, days) => sum + days.length, 0);

const withoutConversions = ({ conversions: _conversions, ...rest }: BookingDay) => rest;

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

describe('conversion cut: unused', () => {
  it('leaves no trace on a market that never had a cut', () => {
    const sim = newSim();
    bookAll(sim);
    sim.advanceTo(AFTER_DAY('2026-12-03'));
    expect(sim.state.conversion_cuts).toBeUndefined();
    expect('conversion_cuts' in sim.state).toBe(false);
    expect(sim.conversionCuts()).toEqual([]);
    for (const id of BOOKINGS) expect('conversion_carry' in sim.booking(id)).toBe(false);
  });

  it('delivers exactly what a market that never heard of cuts delivers when a cut is set and cleared before it starts', () => {
    const control = newSim();
    bookAll(control);
    const touched = newSim();
    bookAll(touched);
    touched.setConversionCut(cutInput(), NOW);
    touched.clearConversionCuts('landing-1', NOW);
    const later = AFTER_DAY('2026-12-08');
    control.advanceTo(later);
    touched.advanceTo(later);
    expect(touched.state).toEqual(control.state);
    expect('conversion_cuts' in touched.state).toBe(false);
  });
});

describe('conversion cut: effect on every line', () => {
  const FACTOR = 0.2;
  const control = newSim();
  const cut = newSim();
  bookAll(control);
  bookAll(cut);
  cut.setConversionCut(cutInput({ conversion_factor: FACTOR }), NOW);
  const later = AFTER_DAY('2026-12-07');
  control.advanceTo(later);
  cut.advanceTo(later);

  it.each(BOOKINGS)('records the conversions of line %s on every served day as the carry rule gives, and keeps its carry', id => {
    const days = replay(cut, id, throughout(FACTOR));
    expect(days.length).toBeGreaterThanOrEqual(4);
    for (const day of days) expect(day.record.conversions).toBe(day.conversions);
    expect(cut.booking(id).conversion_carry).toBe(days[days.length - 1].carry);
    expect(Math.abs(cut.booking(id).conversion_carry!)).toBeLessThanOrEqual(0.5);
  });

  it.each(BOOKINGS)('keeps the cumulative conversions of line %s within half a conversion of the cumulative expected on every faulted day', id => {
    let recorded = 0;
    let expected = 0;
    for (const day of replay(cut, id, throughout(FACTOR))) {
      recorded += day.record.conversions;
      expected += day.expected;
      expect(Math.abs(recorded - expected)).toBeLessThanOrEqual(0.5 + 1e-9);
    }
  });

  it('removes a visible number of conversions from the lines that convert enough to show it', () => {
    for (const id of ['g', 't'] as const) {
      expect(cut.booking(id).days.some(record => record.conversions > 0)).toBe(true);
      expect(control.booking(id).delivered.conversions).toBeGreaterThan(cut.booking(id).delivered.conversions);
    }
  });

  it.each(BOOKINGS)('leaves impressions, spend, clicks, viewable, completed and cells of line %s identical to the control', id => {
    const cutDays = cut.booking(id).days;
    const controlDays = control.booking(id).days;
    expect(cutDays.map(withoutConversions)).toEqual(controlDays.map(withoutConversions));
    const { conversions: _c, ...delivered } = cut.booking(id).delivered;
    const { conversions: _d, ...controlDelivered } = control.booking(id).delivered;
    expect(delivered).toEqual(controlDelivered);
  });

  it('delivers fewer conversions than the control on every line', () => {
    for (const id of BOOKINGS) {
      expect(cut.booking(id).delivered.conversions).toBeLessThan(control.booking(id).delivered.conversions);
    }
  });

  it('keeps booking totals equal to the sum of the days', () => {
    for (const id of BOOKINGS) {
      const booking = cut.booking(id);
      expect(booking.delivered.conversions).toBe(booking.days.reduce((sum, record) => sum + record.conversions, 0));
    }
  });

  it('records as lost_conversions the unrounded conversions it removed from all lines together, to two decimals', () => {
    const replays = BOOKINGS.map(id => replay(cut, id, throughout(FACTOR)));
    const lost = cut.conversionCuts()[0].lost_conversions;
    expect(lost).toBeGreaterThan(0);
    expect(hasAtMostTwoDecimals(lost)).toBe(true);
    expect(Math.abs(lost - removedBy(replays))).toBeLessThanOrEqual(0.01 * bookingDays(replays));
  });
});

describe('conversion cut: a small factor on a line that books a few conversions a day', () => {
  const run = (factor: number, through: string) => {
    const sim = newSim();
    bookAuction(sim);
    sim.setConversionCut(cutInput({ conversion_factor: factor }), NOW);
    sim.advanceTo(AFTER_DAY(through));
    return sim;
  };

  it.each([0.05, 0.15, 0.25])('totals within half a conversion of %s times the raw conversions over 14 days', factor => {
    const sim = run(factor, '2026-12-14');
    const days = replay(sim, 'n', throughout(factor));
    expect(days).toHaveLength(14);
    const rawTotal = days.reduce((sum, day) => sum + day.raw, 0);
    const recorded = sim.booking('n').days.reduce((sum, record) => sum + record.conversions, 0);
    expect(rawTotal * factor).toBeGreaterThan(0.5);
    expect(Math.abs(recorded - rawTotal * factor)).toBeLessThanOrEqual(0.5 + 1e-9);
    expect(recorded).toBeGreaterThan(0);
    expect(sim.booking('n').delivered.conversions).toBe(recorded);
  });

  it('records no conversion on some days of a 0.15 cut, and still a total that is not zero', () => {
    const sim = run(0.15, '2026-12-14');
    const perDay = sim.booking('n').days.map(record => record.conversions);
    expect(perDay.filter(count => count === 0).length).toBeGreaterThan(0);
    expect(perDay.reduce((sum, count) => sum + count, 0)).toBeGreaterThan(0);
  });
});

describe('conversion cut: window', () => {
  const run = (input: Partial<ConversionCutInput>, through: string) => {
    const control = newSim();
    bookAll(control);
    const cut = newSim();
    bookAll(cut);
    cut.setConversionCut(cutInput(input), NOW);
    control.advanceTo(AFTER_DAY(through));
    cut.advanceTo(AFTER_DAY(through));
    return { control, cut };
  };

  it('includes the end date, and leaves the days before the start and after the end identical to the control', () => {
    const { control, cut } = run({ conversion_factor: 0.5, start_date: '2026-12-03', end_date: '2026-12-05' }, '2026-12-08');
    for (const id of BOOKINGS) {
      for (const record of cut.booking(id).days) {
        const controlRecord = control.booking(id).days.find(candidate => candidate.day === record.day)!;
        if (record.day >= dayOf('2026-12-03') && record.day <= dayOf('2026-12-05')) {
          expect(record.conversions).toBe(replay(cut, id, between('2026-12-03', '2026-12-05', 0.5)).find(day => day.record.day === record.day)!.conversions);
        } else {
          expect(record).toEqual(controlRecord);
        }
      }
    }
    const inWindow = cut.booking('n').days.filter(record => record.day >= dayOf('2026-12-03') && record.day <= dayOf('2026-12-05'));
    expect(inWindow).toHaveLength(3);
  });

  it('leaves the carry untouched on the days outside the window, before the first faulted day and after the last', () => {
    const cut = newSim();
    bookAll(cut);
    cut.setConversionCut(cutInput({ conversion_factor: 0.5, start_date: '2026-12-03', end_date: '2026-12-05' }), NOW);
    cut.advanceTo(AFTER_DAY('2026-12-02'));
    for (const id of BOOKINGS) expect('conversion_carry' in cut.booking(id)).toBe(false);
    cut.advanceTo(AFTER_DAY('2026-12-05'));
    const atEnd = BOOKINGS.map(id => cut.booking(id).conversion_carry);
    BOOKINGS.forEach((id, index) => {
      const days = replay(cut, id, between('2026-12-03', '2026-12-05', 0.5));
      expect(atEnd[index]).toBe(days[days.length - 1].carry);
    });
    cut.advanceTo(AFTER_DAY('2026-12-12'));
    expect(BOOKINGS.map(id => cut.booking(id).conversion_carry)).toEqual(atEnd);
    for (const id of BOOKINGS) {
      for (const day of replay(cut, id, between('2026-12-03', '2026-12-05', 0.5))) expect(day.record.conversions).toBe(day.conversions);
    }
  });

  it('hands the carry a first window leaves to a second, non-overlapping window, and rounds the days between it', () => {
    const FIRST = ['2026-12-03', '2026-12-05'] as const;
    const SECOND = ['2026-12-09', '2026-12-11'] as const;
    const factorsOn = (day: number) => [...between(...FIRST, 0.2)(day), ...between(...SECOND, 0.2)(day)];
    const sim = newSim();
    bookAuction(sim);
    sim.setConversionCut(cutInput({ cut_id: 'first', conversion_factor: 0.2, start_date: FIRST[0], end_date: FIRST[1] }), NOW);
    sim.setConversionCut(cutInput({ cut_id: 'second', conversion_factor: 0.2, start_date: SECOND[0], end_date: SECOND[1] }), NOW);
    sim.advanceTo(AFTER_DAY('2026-12-14'));
    const days = replay(sim, 'n', factorsOn);
    expect(days).toHaveLength(14);
    for (const day of days) expect(day.record.conversions).toBe(day.conversions);

    const inWindow = (window: readonly [string, string]) => days.filter(day => day.faulted && day.record.day >= dayOf(window[0]) && day.record.day <= dayOf(window[1]));
    const first = inWindow(FIRST);
    const second = inWindow(SECOND);
    expect(first).toHaveLength(3);
    expect(second).toHaveLength(3);
    const carryAfterFirst = first[first.length - 1].carry;
    expect(carryAfterFirst).not.toBe(0);
    const secondWindowStart = second[0];
    expect(secondWindowStart.conversions).toBe(Math.max(0, Math.round(secondWindowStart.expected + carryAfterFirst)));
    expect(secondWindowStart.conversions).not.toBe(Math.max(0, Math.round(secondWindowStart.expected)));

    const daysBetween = days.filter(day => day.record.day > dayOf(FIRST[1]) && day.record.day < dayOf(SECOND[0]));
    expect(daysBetween.length).toBeGreaterThan(0);
    for (const day of daysBetween) {
      expect(day.faulted).toBe(false);
      expect(day.record.conversions).toBe(Math.round(day.raw));
      expect(day.carry).toBe(carryAfterFirst);
    }
    expect(sim.booking('n').conversion_carry).toBe(second[second.length - 1].carry);
  });

  it('changes nothing before its first day, records nothing lost yet and leaves no carry', () => {
    const { control, cut } = run({ start_date: '2026-12-10', end_date: '2026-12-20' }, '2026-12-09');
    expect(cut.state.bookings).toEqual(control.state.bookings);
    expect(cut.conversionCuts()[0].lost_conversions).toBe(0);
    for (const id of BOOKINGS) expect('conversion_carry' in cut.booking(id)).toBe(false);
    control.advanceTo(AFTER_DAY('2026-12-10'));
    cut.advanceTo(AFTER_DAY('2026-12-10'));
    expect(cut.booking('n').delivered.conversions).toBeLessThan(control.booking('n').delivered.conversions);
  });

  it('cuts every day to the end of the season when end_date is omitted, and stores it omitted', () => {
    const { control, cut } = run({ conversion_factor: 0.4, start_date: '2026-12-03', end_date: undefined }, '2026-12-08');
    const stored = cut.conversionCuts()[0];
    expect('end_date' in stored).toBe(false);
    for (const record of cut.booking('n').days) {
      if (record.day >= dayOf('2026-12-03')) {
        expect(record.conversions).toBe(replay(cut, 'n', day => (day >= dayOf('2026-12-03') ? [0.4] : [])).find(day => day.record.day === record.day)!.conversions);
      }
      else expect(record).toEqual(control.booking('n').days.find(candidate => candidate.day === record.day));
    }
    expect(cut.booking('n').days.filter(record => record.day >= dayOf('2026-12-03')).length).toBeGreaterThan(3);
    expect(conversionFactorOn(TRAFFIC, [stored], TRAFFIC.calendar.days - 1, 'non_guaranteed')).toBe(0.4);
    expect(conversionFactorOn(TRAFFIC, [stored], TRAFFIC.calendar.days, 'non_guaranteed')).toBe(1);
    expect(conversionFactorOn(TRAFFIC, [stored], dayOf('2026-12-02'), 'non_guaranteed')).toBe(1);
  });
});

describe('conversion cut: overlapping cuts', () => {
  const run = (cuts: ConversionCutInput[]) => {
    const sim = newSim();
    bookAll(sim);
    for (const input of cuts) sim.setConversionCut(input, NOW);
    sim.advanceTo(AFTER_DAY('2026-12-05'));
    return sim;
  };
  const a = cutInput({ cut_id: 'a', conversion_factor: 0.5 });
  const b = cutInput({ cut_id: 'b', conversion_factor: 0.6 });

  it('applies the factors one at a time in cut_id order to the running expected value, and carries the remainder once', () => {
    const two = run([a, b]);
    for (const id of BOOKINGS) {
      const days = replay(two, id, throughout(0.5, 0.6));
      for (const day of days) expect(day.record.conversions).toBe(day.conversions);
      expect(two.booking(id).conversion_carry).toBe(days[days.length - 1].carry);
    }
  });

  it('records what a single cut of the product factor records on every booking day', () => {
    const two = run([a, b]);
    const one = run([cutInput({ cut_id: 'a', conversion_factor: 0.5 * 0.6 })]);
    for (const id of BOOKINGS) {
      expect(two.booking(id).days.map(record => record.conversions)).toEqual(one.booking(id).days.map(record => record.conversions));
      expect(two.booking(id).conversion_carry).toBeCloseTo(one.booking(id).conversion_carry!, 9);
    }
  });

  it('gives each cut its own unrounded lost_conversions, which sum to raw minus expected within a cent per booking-day', () => {
    const two = run([a, b]);
    const replays = BOOKINGS.map(id => replay(two, id, throughout(0.5, 0.6)));
    const tolerance = 0.01 * bookingDays(replays);
    const [first, second] = two.conversionCuts();
    expect(first.lost_conversions + second.lost_conversions).toBeCloseTo(removedBy(replays), 1);
    expect(Math.abs(first.lost_conversions + second.lost_conversions - removedBy(replays))).toBeLessThanOrEqual(tolerance);
    const rawTotal = replays.reduce((sum, days) => sum + days.reduce((daySum, day) => daySum + day.raw, 0), 0);
    expect(Math.abs(first.lost_conversions - rawTotal * 0.5)).toBeLessThanOrEqual(tolerance);
    expect(Math.abs(second.lost_conversions - rawTotal * 0.5 * 0.4)).toBeLessThanOrEqual(tolerance);
    expect(hasAtMostTwoDecimals(first.lost_conversions) && hasAtMostTwoDecimals(second.lost_conversions)).toBe(true);
    expect(second.lost_conversions).toBeGreaterThan(0);
  });

  it('sums to the same total whichever order the cuts were set in', () => {
    const forward = run([a, b]).conversionCuts();
    const backward = run([b, a]).conversionCuts();
    expect(backward.map(cut => cut.lost_conversions)).toEqual(forward.map(cut => cut.lost_conversions));
  });

  it('does not depend on the order the cuts were set', () => {
    const forward = run([a, b]);
    const backward = run([b, a]);
    expect(backward.state).toEqual(forward.state);
    expect(forward.conversionCuts().map(cut => cut.cut_id)).toEqual(['a', 'b']);
  });
});

describe('conversion cut: with a win share cut on the same auction line', () => {
  it('follows both: the win share cut sets the cells, the conversion cut scales what those cells convert', () => {
    const winOnly = newSim();
    const both = newSim();
    for (const sim of [winOnly, both]) {
      bookAuction(sim);
      sim.setWinShareCut({ cut_id: 'outbid-1', win_share: 0.5, start_date: '2026-12-01', end_date: '2026-12-30' }, NOW);
    }
    both.setConversionCut(cutInput({ conversion_factor: 0.3 }), NOW);
    const later = AFTER_DAY('2026-12-05');
    winOnly.advanceTo(later);
    both.advanceTo(later);
    const days = both.booking('n').days;
    expect(days).toHaveLength(5);
    days.forEach((record, index) => {
      const reference = winOnly.booking('n').days[index];
      expect(withoutConversions(record)).toEqual(withoutConversions(reference));
      expect(reference.conversions).toBe(Math.round(rawOf(winOnly, reference)));
    });
    const replayed = replay(both, 'n', throughout(0.3));
    replayed.forEach(day => expect(day.record.conversions).toBe(day.conversions));
    expect(both.winShareCuts()[0].withheld_impressions).toBe(winOnly.winShareCuts()[0].withheld_impressions);
    expect(Math.abs(both.conversionCuts()[0].lost_conversions - removedBy([replayed]))).toBeLessThanOrEqual(0.01 * replayed.length);
  });
});

describe('conversion cut: validation', () => {
  it.each([
    ['factor 0', { conversion_factor: 0 }, 'conversion_factor'],
    ['factor above 1', { conversion_factor: 1.1 }, 'conversion_factor'],
    ['negative factor', { conversion_factor: -0.1 }, 'conversion_factor'],
    ['NaN factor', { conversion_factor: NaN }, 'conversion_factor'],
    ['infinite factor', { conversion_factor: Infinity }, 'conversion_factor'],
    ['string factor', { conversion_factor: '0.5' as unknown as number }, 'conversion_factor'],
    ['bad start date', { start_date: '2026-13-01' }, 'start_date'],
    ['malformed end date', { end_date: 'tomorrow' }, 'end_date'],
    ['null end date', { end_date: null as unknown as string }, 'end_date'],
    ['numeric end date', { end_date: 20261230 as unknown as string }, 'end_date'],
    ['non-string start date', { start_date: 20261201 as unknown as string }, 'start_date'],
    ['missing start date', { start_date: undefined as unknown as string }, 'start_date'],
    ['start after end', { start_date: '2026-12-10', end_date: '2026-12-09' }, 'start_date'],
    ['window before the season', { start_date: '2026-01-01', end_date: '2026-01-10' }, 'season'],
    ['window after the season', { start_date: '2030-01-01', end_date: '2030-01-10' }, 'season'],
    ['open window after the season', { start_date: '2030-01-01', end_date: undefined }, 'season'],
    ['uppercase cut_id', { cut_id: 'Landing' }, 'cut_id'],
    ['empty cut_id', { cut_id: '' }, 'cut_id'],
    ['leading dash cut_id', { cut_id: '-x' }, 'cut_id'],
    ['65-character cut_id', { cut_id: 'a'.repeat(65) }, 'cut_id'],
    ['non-string cut_id', { cut_id: 7 as unknown as string }, 'cut_id'],
  ] as Array<[string, Partial<ConversionCutInput>, string]>)('refuses %s', (_label, overrides, part) => {
    expectEngineError(() => newSim().setConversionCut(cutInput(overrides), NOW), 'INVALID_CONVERSION_CUT', part);
    expectEngineError(() => validateConversionCut(TRAFFIC, cutInput(overrides)), 'INVALID_CONVERSION_CUT', part);
  });

  it('accepts a factor of 1 and a window that runs past the end of the season', () => {
    const sim = newSim();
    expect(sim.setConversionCut(cutInput({ conversion_factor: 1 }), NOW).conversion_factor).toBe(1);
    expect(sim.setConversionCut(cutInput({ cut_id: 'edge', start_date: '2026-12-30', end_date: '2030-01-01' }), NOW).cut_id).toBe('edge');
    expect(sim.setConversionCut(cutInput({ cut_id: 'last', start_date: LAST_DATE, end_date: LAST_DATE }), NOW).cut_id).toBe('last');
  });

  it('refuses an 11th cut and holds exactly ten', () => {
    const sim = newSim();
    for (let i = 0; i < 10; i++) sim.setConversionCut(cutInput({ cut_id: `c${String(i).padStart(2, '0')}` }), NOW);
    expect(sim.conversionCuts()).toHaveLength(10);
    expectEngineError(() => sim.setConversionCut(cutInput({ cut_id: 'one-too-many' }), NOW), 'INVALID_CONVERSION_CUT', '10');
    expect(sim.conversionCuts()).toHaveLength(10);
  });

  it('refuses a start before the sandbox day as locked', () => {
    expectEngineError(() => newSim().setConversionCut(cutInput({ start_date: '2026-11-29' }), NOW), 'CONVERSION_CUT_LOCKED', 'sandbox day');
    expect(newSim().setConversionCut(cutInput({ start_date: '2026-11-30' }), NOW).start_date).toBe('2026-11-30');
  });

  it('stores a normalised record that carries nothing lost yet, with no end_date key when omitted', () => {
    const stored = newSim().setConversionCut({ ...cutInput(), extra: 'ignored' } as ConversionCutInput, NOW);
    expect(stored).toStrictEqual({
      cut_id: 'landing-1', conversion_factor: 0.2, start_date: '2026-12-01', end_date: '2026-12-30',
      delivery_types: ['non_guaranteed', 'guaranteed'], lost_conversions: 0,
    });
    const open = newSim().setConversionCut(cutInput({ end_date: undefined }), NOW);
    expect(open).toStrictEqual({
      cut_id: 'landing-1', conversion_factor: 0.2, start_date: '2026-12-01', delivery_types: ['non_guaranteed', 'guaranteed'], lost_conversions: 0,
    });
    expect(Object.keys(open)).not.toContain('end_date');
  });
});

describe('conversion cut: retries and clearing', () => {
  it('treats the same set again as a no-op, even after the clock moved past the start', () => {
    const sim = newSim();
    bookAll(sim);
    const first = sim.setConversionCut(cutInput(), NOW);
    const later = AFTER_DAY('2026-12-04');
    sim.advanceTo(later);
    const lost = sim.conversionCuts()[0].lost_conversions;
    expect(lost).toBeGreaterThan(0);
    const again = sim.setConversionCut(cutInput(), later);
    expect(again).toEqual({ ...first, lost_conversions: lost });
    expect(sim.conversionCuts()).toHaveLength(1);
    expect(sim.conversionCuts()[0].lost_conversions).toBe(lost);
  });

  it('refuses the same id with different params as locked', () => {
    const sim = newSim();
    sim.setConversionCut(cutInput(), NOW);
    expectEngineError(() => sim.setConversionCut(cutInput({ conversion_factor: 0.4 }), NOW), 'CONVERSION_CUT_LOCKED', 'already exists');
    expectEngineError(() => sim.setConversionCut(cutInput({ start_date: '2026-12-02' }), NOW), 'CONVERSION_CUT_LOCKED');
    expectEngineError(() => sim.setConversionCut(cutInput({ end_date: '2026-12-29' }), NOW), 'CONVERSION_CUT_LOCKED');
    expect(sim.conversionCuts()[0].conversion_factor).toBe(0.2);
  });

  it('treats an omitted end date and an explicit last season date as different params', () => {
    const open = newSim();
    open.setConversionCut(cutInput({ end_date: undefined }), NOW);
    expectEngineError(() => open.setConversionCut(cutInput({ end_date: LAST_DATE }), NOW), 'CONVERSION_CUT_LOCKED');
    const explicit = newSim();
    explicit.setConversionCut(cutInput({ end_date: LAST_DATE }), NOW);
    expectEngineError(() => explicit.setConversionCut(cutInput({ end_date: undefined }), NOW), 'CONVERSION_CUT_LOCKED');
    const again = open.setConversionCut(cutInput({ end_date: undefined }), NOW);
    expect('end_date' in again).toBe(false);
  });

  it('keeps the cuts in cut_id order', () => {
    const sim = newSim();
    for (const cut_id of ['b', 'c', 'a']) sim.setConversionCut(cutInput({ cut_id }), NOW);
    expect(sim.conversionCuts().map(cut => cut.cut_id)).toEqual(['a', 'b', 'c']);
  });

  it('removes a cut that has not started and drops the key with the last one', () => {
    const sim = newSim();
    sim.setConversionCut(cutInput({ cut_id: 'a' }), NOW);
    sim.setConversionCut(cutInput({ cut_id: 'b' }), NOW);
    expect(sim.clearConversionCuts('a', NOW).map(cut => cut.cut_id)).toEqual(['b']);
    expect(sim.clearConversionCuts('b', NOW)).toEqual([]);
    expect('conversion_cuts' in sim.state).toBe(false);
  });

  it('refuses to clear a cut that has started', () => {
    const sim = newSim();
    bookAll(sim);
    sim.setConversionCut(cutInput({ start_date: '2026-12-01' }), NOW);
    sim.advanceTo(AFTER_DAY('2026-12-01'));
    expectEngineError(() => sim.clearConversionCuts('landing-1', AFTER_DAY('2026-12-01')), 'CONVERSION_CUT_LOCKED', 'has started');
    expect(sim.conversionCuts()).toHaveLength(1);
  });

  it('clears an absent id, or an empty market, without complaint', () => {
    const sim = newSim();
    expect(sim.clearConversionCuts('nothing', NOW)).toEqual([]);
    expect(sim.clearConversionCuts(undefined, NOW)).toEqual([]);
    sim.setConversionCut(cutInput({ cut_id: 'a' }), NOW);
    expect(sim.clearConversionCuts('nothing', NOW).map(cut => cut.cut_id)).toEqual(['a']);
  });

  it('clears every cut when no id is given, or refuses all of it if one has started', () => {
    const sim = newSim();
    sim.setConversionCut(cutInput({ cut_id: 'a', start_date: '2026-12-01' }), NOW);
    sim.setConversionCut(cutInput({ cut_id: 'b', start_date: '2026-12-20' }), NOW);
    expect(sim.clearConversionCuts(undefined, NOW)).toEqual([]);
    sim.setConversionCut(cutInput({ cut_id: 'a', start_date: '2026-12-01' }), NOW);
    sim.setConversionCut(cutInput({ cut_id: 'b', start_date: '2026-12-20' }), NOW);
    sim.advanceTo(AFTER_DAY('2026-12-02'));
    expectEngineError(() => sim.clearConversionCuts(undefined, AFTER_DAY('2026-12-02')), 'CONVERSION_CUT_LOCKED');
    expect(sim.conversionCuts().map(cut => cut.cut_id)).toEqual(['a', 'b']);
  });

  it('returns copies: editing a returned cut does not touch the market', () => {
    const sim = newSim();
    const stored = sim.setConversionCut(cutInput(), NOW);
    stored.conversion_factor = 0.9;
    expect(sim.conversionCuts()[0].conversion_factor).toBe(0.2);
    const left = sim.clearConversionCuts('nothing', NOW);
    left[0].conversion_factor = 0.9;
    expect(sim.conversionCuts()[0].conversion_factor).toBe(0.2);
  });
});

describe('conversion cut: cutConversions and conversionFactorOn', () => {
  const cut = (overrides: Partial<ConversionCut>): ConversionCut => ({
    cut_id: 'a', conversion_factor: 0.5, start_date: '2026-12-03', end_date: '2026-12-05', delivery_types: ['non_guaranteed', 'guaranteed'], lost_conversions: 0, ...overrides,
  });

  it('returns Math.round(raw), the carry it was given and touches nothing when no cut covers the day', () => {
    const cuts = [cut({})];
    expect(cutConversions(TRAFFIC, cuts, dayOf('2026-12-02'), 10.5, 0.3, 'non_guaranteed')).toEqual({ conversions: Math.round(10.5), carry: 0.3, applied: false });
    expect(cutConversions(TRAFFIC, cuts, dayOf('2026-12-06'), 7.4, -0.2, 'non_guaranteed')).toEqual({ conversions: 7, carry: -0.2, applied: false });
    expect(cutConversions(TRAFFIC, [], dayOf('2026-12-04'), 7.5, 0, 'non_guaranteed')).toEqual({ conversions: 8, carry: 0, applied: false });
    expect(cuts[0].lost_conversions).toBe(0);
  });

  it('covers its first and last day inclusive', () => {
    const cuts = [cut({})];
    expect(conversionFactorOn(TRAFFIC, cuts, dayOf('2026-12-02'), 'non_guaranteed')).toBe(1);
    expect(conversionFactorOn(TRAFFIC, cuts, dayOf('2026-12-03'), 'non_guaranteed')).toBe(0.5);
    expect(conversionFactorOn(TRAFFIC, cuts, dayOf('2026-12-05'), 'non_guaranteed')).toBe(0.5);
    expect(conversionFactorOn(TRAFFIC, cuts, dayOf('2026-12-06'), 'non_guaranteed')).toBe(1);
    expect(cutConversions(TRAFFIC, cuts, dayOf('2026-12-03'), 4, 0, 'non_guaranteed').applied).toBe(true);
    expect(cutConversions(TRAFFIC, cuts, dayOf('2026-12-05'), 4, 0, 'non_guaranteed').applied).toBe(true);
  });

  it('multiplies the covering factors without changing any cut', () => {
    const cuts = [cut({ cut_id: 'a', conversion_factor: 0.5 }), cut({ cut_id: 'b', conversion_factor: 0.6, start_date: '2026-12-04' })];
    expect(conversionFactorOn(TRAFFIC, cuts, dayOf('2026-12-03'), 'non_guaranteed')).toBe(0.5);
    expect(conversionFactorOn(TRAFFIC, cuts, dayOf('2026-12-04'), 'non_guaranteed')).toBe(0.5 * 0.6);
    expect(cuts.map(candidate => candidate.lost_conversions)).toEqual([0, 0]);
  });

  it('records round(expected + carry) and keeps the remainder as the new carry', () => {
    const cuts = [cut({ conversion_factor: 0.2 })];
    const day = dayOf('2026-12-03');
    // Expected 0.4 a day: nothing recorded until the carry reaches half a conversion.
    const first = cutConversions(TRAFFIC, cuts, day, 2, 0, 'non_guaranteed');
    expect(first.conversions).toBe(0);
    expect(first.carry).toBeCloseTo(0.4, 12);
    const second = cutConversions(TRAFFIC, cuts, day, 2, first.carry, 'non_guaranteed');
    expect(second.conversions).toBe(1);
    expect(second.carry).toBeCloseTo(-0.2, 12);
    const third = cutConversions(TRAFFIC, cuts, day, 2, second.carry, 'non_guaranteed');
    expect(third.conversions).toBe(0);
    expect(third.carry).toBeCloseTo(0.2, 12);
    expect(first.conversions + second.conversions + third.conversions).toBe(1);
  });

  it('floors the recorded conversions at zero and keeps a negative carry', () => {
    const cuts = [cut({ conversion_factor: 0.1 })];
    const result = cutConversions(TRAFFIC, cuts, dayOf('2026-12-03'), 1, -0.45, 'non_guaranteed');
    expect(result.conversions).toBe(0);
    expect(result.carry).toBeCloseTo(0.1 - 0.45, 12);
  });

  it('accumulates each cut\'s lost_conversions unrounded from the running expected value, to two decimals', () => {
    const cuts = [cut({ cut_id: 'a', conversion_factor: 0.5 }), cut({ cut_id: 'b', conversion_factor: 0.6 })];
    const result = cutConversions(TRAFFIC, cuts, dayOf('2026-12-04'), 10.4, 0, 'non_guaranteed');
    expect(result.conversions).toBe(Math.round(10.4 * 0.5 * 0.6));
    expect(cuts[0].lost_conversions).toBe(5.2);
    expect(cuts[1].lost_conversions).toBe(2.08);
    expect(cuts[0].lost_conversions + cuts[1].lost_conversions).toBeCloseTo(10.4 - 10.4 * 0.5 * 0.6, 9);
    cutConversions(TRAFFIC, cuts, dayOf('2026-12-04'), 1.111, 0, 'non_guaranteed');
    expect(cuts[0].lost_conversions).toBe(Math.round((5.2 + 1.111 * 0.5) * 100) / 100);
    expect(hasAtMostTwoDecimals(cuts[0].lost_conversions) && hasAtMostTwoDecimals(cuts[1].lost_conversions)).toBe(true);
  });
});

describe('conversion cut: determinism and isolation', () => {
  it('gives the same state, to the conversion, for the same seed and calls', () => {
    const run = () => {
      const sim = newSim();
      bookAll(sim);
      sim.setConversionCut(cutInput({ cut_id: 'a', conversion_factor: 0.55, end_date: '2026-12-04' }), NOW);
      sim.setConversionCut(cutInput({ cut_id: 'b', conversion_factor: 0.8, end_date: undefined }), NOW);
      sim.advanceTo(AFTER_DAY('2026-12-15'));
      return sim.state;
    };
    expect(run()).toEqual(run());
  });

  it('never touches the shared season traffic', () => {
    const snapshot = (day: number) => JSON.stringify([...TRAFFIC.day(day).actual].sort((a, b) => a[0] - b[0]));
    const days = [DAY_1, DAY_1 + 1, DAY_1 + 5];
    const before = days.map(snapshot);
    const sim = newSim();
    bookAll(sim);
    sim.setConversionCut(cutInput({ conversion_factor: 0.05 }), NOW);
    sim.advanceTo(AFTER_DAY('2026-12-08'));
    expect(days.map(snapshot)).toEqual(before);
  });

  it('never changes a forecast value, a forecast or a goal line\'s availability', () => {
    const control = newSim();
    bookAll(control);
    const cut = newSim();
    bookAll(cut);
    cut.setConversionCut(cutInput({ conversion_factor: 0.1 }), NOW);
    const reads = (sim: InventorySimulation, nowMs: number) => ({
      auction: sim.forecast({ product_id: 'ros_display_auction', ...FLIGHT, budget: 6000, bid_cpm: 3 }, nowMs),
      guaranteed: sim.forecast({ product_id: 'ros_display_guaranteed', ...FLIGHT }, nowMs),
      available: sim.bookingAvailable('g', nowMs),
    });
    for (const nowMs of [NOW, AFTER_DAY('2026-12-03'), AFTER_DAY('2026-12-10')]) {
      expect(reads(cut, nowMs)).toEqual(reads(control, nowMs));
    }
    for (const [day, cell, asOf] of [[DAY_1 + 3, 0, DAY_1], [DAY_1 + 10, 5, DAY_1 + 2], [DAY_1 + 20, 9, DAY_1 + 9]] as const) {
      expect(cut.traffic.forecastValue(day, cell, asOf)).toBe(control.traffic.forecastValue(day, cell, asOf));
    }
    expect(cut.booking('n').delivered.conversions).toBeLessThan(control.booking('n').delivered.conversions);
    expect(cut.conversionCuts()[0].lost_conversions).toBeGreaterThan(0);
  });

  it('leaves injected delivery untouched, in the booking and in the truth', () => {
    const metrics = { impressions: 40_000, spend: 120, clicks: 800, viewable_impressions: 30_000, completed_views: 0, conversions: 100 };
    const sim = newSim();
    bookAll(sim);
    sim.setConversionCut(cutInput({ conversion_factor: 0.1 }), NOW);
    const inWindow = AFTER_DAY('2026-12-03');
    const injected = sim.injectDelivery('g', metrics, inWindow);
    expect(injected.conversions).toBe(100);
    const record = sim.booking('g').days.find(candidate => candidate.simulated)!;
    expect(record.conversions).toBe(100);
    expect(sim.delivery('g', inWindow).days.find(candidate => candidate.simulated)!.conversions).toBe(100);
    const lostBefore = sim.conversionCuts()[0].lost_conversions;
    sim.advanceTo(AFTER_DAY('2026-12-04'));
    expect(sim.booking('g').days.find(candidate => candidate.simulated)!.conversions).toBe(100);
    expect(sim.conversionCuts()[0].lost_conversions).toBeGreaterThanOrEqual(lostBefore);
    expect(simulationTruth(sim, { bookingIds: ['g'] }).bookings[0].simulated!.conversions).toBe(100);
  });
});

describe('conversion cut: simulation truth', () => {
  const FACTOR = 0.25;
  const window = { start_date: '2026-12-03', end_date: '2026-12-05' };
  const later = AFTER_DAY('2026-12-07');
  const control = newSim();
  const cut = newSim();
  bookAll(control);
  bookAll(cut);
  cut.setConversionCut(cutInput({ conversion_factor: FACTOR, ...window }), NOW);
  control.advanceTo(later);
  cut.advanceTo(later);
  const truthOf = simulationTruth(cut);
  const controlTruth = simulationTruth(control);

  it('reports each cut with its lost conversions, as copies', () => {
    expect(truthOf.conversion_cuts).toEqual(cut.conversionCuts());
    const replays = BOOKINGS.map(id => replay(cut, id, between(window.start_date, window.end_date, FACTOR)));
    const lost = truthOf.conversion_cuts![0].lost_conversions;
    expect(Math.abs(lost - removedBy(replays))).toBeLessThanOrEqual(0.01 * bookingDays(replays));
    expect(lost).toBeGreaterThan(0);
    expect(hasAtMostTwoDecimals(lost)).toBe(true);
    const copy = simulationTruth(cut);
    copy.conversion_cuts![0].conversion_factor = 0.99;
    expect(cut.conversionCuts()[0].conversion_factor).toBe(FACTOR);
  });

  it('never carries the booking\'s conversion carry, and neither does a delivery read', () => {
    expect(cut.booking('n').conversion_carry).toBeDefined();
    expect(JSON.stringify(truthOf)).not.toContain('carry');
    for (const id of BOOKINGS) {
      const report = cut.delivery(id, later);
      expect('conversion_carry' in report.booking).toBe(false);
      expect(JSON.stringify(report)).not.toContain('carry');
    }
  });

  it('omits the key when no cut exists, or none remains', () => {
    expect('conversion_cuts' in controlTruth).toBe(false);
    const sim = newSim();
    bookAuction(sim);
    sim.advanceTo(AFTER_DAY('2026-12-03'));
    expect('conversion_cuts' in simulationTruth(sim)).toBe(false);
    sim.setConversionCut(cutInput({ start_date: '2026-12-20' }), AFTER_DAY('2026-12-03'));
    sim.clearConversionCuts('landing-1', AFTER_DAY('2026-12-03'));
    expect('conversion_cuts' in simulationTruth(sim)).toBe(false);
  });

  it('reports package delivered conversions as the faulted booking days', () => {
    for (const booking of truthOf.bookings) {
      expect(booking.delivered.conversions).toBe(cut.booking(booking.booking_id).days.reduce((sum, record) => sum + record.conversions, 0));
    }
  });

  it('includes the break in each cell\'s conversions and delivered conversion rate, day by day', () => {
    for (const booking of truthOf.bookings) {
      const expected = new Map<number, number>();
      for (const record of cut.booking(booking.booking_id).days) {
        const factor = record.day >= dayOf(window.start_date) && record.day <= dayOf(window.end_date) ? FACTOR : 1;
        for (const [cell, count] of record.cells) {
          const rates = cut.traffic.rates(record.day, cell);
          expected.set(cell, (expected.get(cell) ?? 0) + count * rates.click_rate * rates.conversion_rate * factor);
        }
      }
      const controlBooking = controlTruth.bookings.find(candidate => candidate.booking_id === booking.booking_id)!;
      expect(booking.cells.length).toBe(controlBooking.cells.length);
      booking.cells.forEach((truthCell, index) => {
        const slot = cut.traffic.slots.findIndex(candidate => candidate.region_id === truthCell.region_id
          && candidate.property_id === truthCell.property_id && candidate.placement_id === truthCell.placement_id
          && candidate.profile_id === truthCell.profile_id && candidate.installment_id === truthCell.installment_id);
        expect(truthCell.conversions).toBeCloseTo(expected.get(slot)!, 9);
        expect(truthCell.delivered_rates.conversion_rate).toBeCloseTo(truthCell.conversions / truthCell.clicks, 12);
        const controlCell = controlBooking.cells[index];
        expect(truthCell.impressions).toBe(controlCell.impressions);
        expect(truthCell.clicks).toBe(controlCell.clicks);
        expect(truthCell.rates).toEqual(controlCell.rates);
        expect(truthCell.delivered_rates.click_rate).toBe(controlCell.delivered_rates.click_rate);
      });
      expect(booking.cells.reduce((sum, truthCell) => sum + truthCell.conversions, 0)).toBeLessThan(controlBooking.cells.reduce((sum, truthCell) => sum + truthCell.conversions, 0));
    }
  });

  it('reports the same world, rates and totals as a no-fault run apart from the conversions it changes', () => {
    const { conversion_cuts: _cuts, bookings, ...rest } = truthOf;
    const { bookings: controlBookings, ...controlRest } = controlTruth;
    expect(rest).toEqual(controlRest);
    bookings.forEach((booking, index) => {
      const { delivered, cells: _cells, ...bookingRest } = booking;
      const { delivered: controlDelivered, cells: _controlCells, ...controlBookingRest } = controlBookings[index];
      expect(bookingRest).toEqual(controlBookingRest);
      const { conversions: _conv, ...deliveredRest } = delivered;
      const { conversions: _controlConv, ...controlDeliveredRest } = controlDelivered;
      expect(deliveredRest).toEqual(controlDeliveredRest);
    });
  });
});

describe('conversion cut: delivery types', () => {
  const FACTOR = 0.2;
  const later = AFTER_DAY('2026-12-07');
  const AUCTION = ['n'] as const;
  const GUARANTEED = ['g', 't'] as const;
  const run = (overrides: Partial<ConversionCutInput>) => {
    const control = newSim();
    const cut = newSim();
    bookAll(control);
    bookAll(cut);
    cut.setConversionCut(cutInput({ conversion_factor: FACTOR, ...overrides }), NOW);
    control.advanceTo(later);
    cut.advanceTo(later);
    return { control, cut };
  };
  const expectCut = (cut: InventorySimulation, ids: readonly string[]) => {
    for (const id of ids) {
      const days = replay(cut, id, throughout(FACTOR));
      expect(days.length).toBeGreaterThanOrEqual(4);
      for (const day of days) expect(day.record.conversions).toBe(day.conversions);
      expect(cut.booking(id).conversion_carry).toBe(days[days.length - 1].carry);
    }
  };
  const expectUntouched = (cut: InventorySimulation, control: InventorySimulation, ids: readonly string[]) => {
    for (const id of ids) {
      expect(cut.booking(id)).toEqual(control.booking(id));
      expect('conversion_carry' in cut.booking(id)).toBe(false);
    }
  };

  it('hits the auction line alone when delivery_types is omitted', () => {
    const { control, cut } = run({ delivery_types: undefined });
    expectCut(cut, AUCTION);
    expect(cut.booking('n').delivered.conversions).toBeLessThan(control.booking('n').delivered.conversions);
    expectUntouched(cut, control, GUARANTEED);
  });

  it('counts only the hit lines in lost_conversions under the default scope', () => {
    const { cut } = run({ delivery_types: undefined });
    const replays = AUCTION.map(id => replay(cut, id, throughout(FACTOR)));
    const lost = cut.conversionCuts()[0].lost_conversions;
    expect(lost).toBeGreaterThan(0);
    expect(Math.abs(lost - removedBy(replays))).toBeLessThanOrEqual(0.01 * bookingDays(replays));
  });

  it('hits the goal and share of voice lines alone for ["guaranteed"]', () => {
    const { control, cut } = run({ delivery_types: ['guaranteed'] });
    expectCut(cut, GUARANTEED);
    for (const id of GUARANTEED) expect(cut.booking(id).delivered.conversions).toBeLessThan(control.booking(id).delivered.conversions);
    expectUntouched(cut, control, AUCTION);
    const replays = GUARANTEED.map(id => replay(cut, id, throughout(FACTOR)));
    expect(Math.abs(cut.conversionCuts()[0].lost_conversions - removedBy(replays))).toBeLessThanOrEqual(0.01 * bookingDays(replays));
  });

  it('hits every line for both delivery types, in either order', () => {
    for (const delivery_types of [['non_guaranteed', 'guaranteed'], ['guaranteed', 'non_guaranteed']] as const) {
      const { cut } = run({ delivery_types: [...delivery_types] });
      expectCut(cut, BOOKINGS);
    }
  });

  it('leaves lost_conversions at 0 and every carry unset when no booked line has a listed delivery type', () => {
    const sim = newSim();
    bookAuction(sim);
    sim.setConversionCut(cutInput({ delivery_types: ['guaranteed'] }), NOW);
    sim.advanceTo(later);
    expect(sim.conversionCuts()[0].lost_conversions).toBe(0);
    expect('conversion_carry' in sim.booking('n')).toBe(false);
  });

  it('records the same state as a market with no cut apart from the cut itself when the cut scopes out every line', () => {
    const control = newSim();
    const scoped = newSim();
    bookAuction(control);
    bookAuction(scoped);
    scoped.setConversionCut(cutInput({ delivery_types: ['guaranteed'] }), NOW);
    control.advanceTo(later);
    scoped.advanceTo(later);
    const { conversion_cuts: cuts, ...rest } = scoped.state;
    expect(cuts).toHaveLength(1);
    expect(rest).toEqual(control.state);
  });

  it('applies two overlapping cuts with different scopes per line type, with separate carries', () => {
    const sim = newSim();
    bookAll(sim);
    sim.setConversionCut(cutInput({ cut_id: 'a', conversion_factor: 0.5, delivery_types: ['non_guaranteed'] }), NOW);
    sim.setConversionCut(cutInput({ cut_id: 'b', conversion_factor: 0.6, delivery_types: ['guaranteed', 'non_guaranteed'] }), NOW);
    sim.advanceTo(AFTER_DAY('2026-12-05'));
    const expected: Record<string, number[]> = { n: [0.5, 0.6], g: [0.6], t: [0.6] };
    const replays = BOOKINGS.map(id => replay(sim, id, throughout(...expected[id])));
    BOOKINGS.forEach((id, index) => {
      for (const day of replays[index]) expect(day.record.conversions).toBe(day.conversions);
      expect(sim.booking(id).conversion_carry).toBe(replays[index][replays[index].length - 1].carry);
    });
    const [a, b] = sim.conversionCuts();
    const tolerance = 0.01 * bookingDays(replays);
    expect(Math.abs(a.lost_conversions + b.lost_conversions - removedBy(replays))).toBeLessThanOrEqual(tolerance);
    const rawOf = (index: number) => replays[index].reduce((sum, day) => sum + day.raw, 0);
    expect(Math.abs(a.lost_conversions - rawOf(0) * 0.5)).toBeLessThanOrEqual(tolerance);
    expect(Math.abs(b.lost_conversions - (rawOf(0) * 0.5 * 0.4 + (rawOf(1) + rawOf(2)) * 0.4))).toBeLessThanOrEqual(tolerance);
  });

  describe('validation', () => {
    it.each([
      ['an empty array', []],
      ['an unknown value', ['auction']],
      ['a duplicate', ['guaranteed', 'guaranteed']],
      ['a string', 'guaranteed'],
      ['a number in an array', [1]],
      ['null', null],
      ['a valid and an unknown value', ['non_guaranteed', 'auction']],
      ['a wrongly cased value', 'Guaranteed'],
      ['a wrongly cased value in an array', ['Guaranteed']],
      ['an object', {}],
    ] as Array<[string, unknown]>)('refuses %s', (_label, value) => {
      const input = cutInput({ delivery_types: value });
      expectEngineError(() => newSim().setConversionCut(input, NOW), 'INVALID_CONVERSION_CUT', 'delivery_types');
      expectEngineError(() => validateConversionCut(TRAFFIC, input), 'INVALID_CONVERSION_CUT', 'delivery_types');
    });

    it('does not echo a long or structured entry back in the message', () => {
      const long = 'x'.repeat(500);
      for (const entry of [long, { nested: long }, [long]]) {
        const message = (() => {
          try {
            validateConversionCut(TRAFFIC, cutInput({ delivery_types: [entry] }));
          } catch (error) {
            return (error as Error).message;
          }
          return '';
        })();
        expect(message).toContain('delivery_types');
        expect(message.length).toBeLessThan(200);
        expect(message).not.toContain(long);
      }
    });

    it('stores the array as given and defaults it when omitted', () => {
      expect(newSim().setConversionCut(cutInput({ delivery_types: ['guaranteed', 'non_guaranteed'] }), NOW).delivery_types).toEqual(['guaranteed', 'non_guaranteed']);
      expect(newSim().setConversionCut(cutInput({ delivery_types: undefined }), NOW).delivery_types).toEqual(['non_guaranteed']);
    });

    it('does not hold the caller\'s array or the shared default', () => {
      const given: FaultDeliveryType[] = ['guaranteed'];
      const sim = newSim();
      sim.setConversionCut(cutInput({ delivery_types: given }), NOW);
      given.push('non_guaranteed');
      expect(sim.conversionCuts()[0].delivery_types).toEqual(['guaranteed']);
      const first = newSim().setConversionCut(cutInput({ delivery_types: undefined }), NOW);
      first.delivery_types.push('guaranteed');
      expect(newSim().setConversionCut(cutInput({ delivery_types: undefined }), NOW).delivery_types).toEqual(['non_guaranteed']);
    });
  });

  describe('retries', () => {
    it('treats an omitted delivery_types and an explicit ["non_guaranteed"] as the same params', () => {
      const omitted = newSim();
      const held = omitted.setConversionCut(cutInput({ delivery_types: undefined }), NOW);
      expect(omitted.setConversionCut(cutInput({ delivery_types: ['non_guaranteed'] }), NOW)).toEqual(held);
      const explicit = newSim();
      explicit.setConversionCut(cutInput({ delivery_types: ['non_guaranteed'] }), NOW);
      expect(explicit.setConversionCut(cutInput({ delivery_types: undefined }), NOW).delivery_types).toEqual(['non_guaranteed']);
      expect(explicit.conversionCuts()).toHaveLength(1);
    });

    it('treats the same set in another order as a no-op that keeps the order first given', () => {
      const sim = newSim();
      sim.setConversionCut(cutInput({ delivery_types: ['non_guaranteed', 'guaranteed'] }), NOW);
      const again = sim.setConversionCut(cutInput({ delivery_types: ['guaranteed', 'non_guaranteed'] }), NOW);
      expect(again.delivery_types).toEqual(['non_guaranteed', 'guaranteed']);
      expect(sim.conversionCuts()[0].delivery_types).toEqual(['non_guaranteed', 'guaranteed']);
    });

    it('treats a stored cut with no delivery_types as the default scope: retrying it with the default set is a no-op', () => {
      const sim = newSim();
      const { delivery_types: _scope, ...legacy } = sim.setConversionCut(cutInput(), NOW);
      sim.state.conversion_cuts = [legacy as ConversionCut];
      const again = sim.setConversionCut(cutInput({ delivery_types: undefined }), NOW);
      expect(again).toEqual(legacy);
      expect(sim.state.conversion_cuts).toEqual([legacy]);
      expect(sim.conversionCuts()).toHaveLength(1);
      expectEngineError(() => sim.setConversionCut(cutInput({ delivery_types: ['guaranteed'] }), NOW), 'CONVERSION_CUT_LOCKED', 'already exists');
    });

    it('refuses a different set under the same id as locked', () => {
      const sim = newSim();
      sim.setConversionCut(cutInput({ delivery_types: undefined }), NOW);
      expectEngineError(() => sim.setConversionCut(cutInput({ delivery_types: ['guaranteed'] }), NOW), 'CONVERSION_CUT_LOCKED', 'already exists');
      expectEngineError(() => sim.setConversionCut(cutInput({ delivery_types: ['non_guaranteed', 'guaranteed'] }), NOW), 'CONVERSION_CUT_LOCKED');
      expect(sim.conversionCuts()[0].delivery_types).toEqual(['non_guaranteed']);
    });
  });

  describe('simulation truth', () => {
    it('echoes delivery_types in the order given, and the default when omitted', () => {
      const sim = newSim();
      sim.setConversionCut(cutInput({ cut_id: 'a', delivery_types: ['guaranteed', 'non_guaranteed'] }), NOW);
      sim.setConversionCut(cutInput({ cut_id: 'b', delivery_types: undefined }), NOW);
      sim.setConversionCut(cutInput({ cut_id: 'c', delivery_types: ['guaranteed'] }), NOW);
      expect(simulationTruth(sim).conversion_cuts!.map(cut => cut.delivery_types)).toEqual([
        ['guaranteed', 'non_guaranteed'], ['non_guaranteed'], ['guaranteed'],
      ]);
    });

    it('reports a hit line\'s cells scaled and an unhit line\'s cells as a no-fault run reports them', () => {
      const { control, cut } = run({ delivery_types: undefined });
      const truth = simulationTruth(cut);
      const controlTruth = simulationTruth(control);
      const conversionsOf = (cells: Array<{ conversions: number }>) => cells.reduce((sum, cell) => sum + cell.conversions, 0);
      for (const booking of truth.bookings) {
        const controlBooking = controlTruth.bookings.find(candidate => candidate.booking_id === booking.booking_id)!;
        if (booking.booking_id === 'n') expect(conversionsOf(booking.cells)).toBeLessThan(conversionsOf(controlBooking.cells));
        else expect(booking).toEqual(controlBooking);
      }
    });
  });
});
