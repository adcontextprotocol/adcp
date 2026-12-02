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

const roundedChain = (raw: number, factors: number[]): number => {
  let running = raw;
  for (const factor of factors) running *= factor;
  return Math.round(running);
};

const totalConversions = (sim: InventorySimulation): number =>
  BOOKINGS.reduce((sum, id) => sum + sim.booking(id).days.reduce((daySum, record) => daySum + record.conversions, 0), 0);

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

  it.each(BOOKINGS)('scales the conversions of line %s on every served day to exactly round(raw * factor)', id => {
    const days = cut.booking(id).days;
    expect(days.length).toBeGreaterThanOrEqual(4);
    for (const record of days) {
      expect(record.conversions).toBe(Math.round(rawOf(cut, record) * FACTOR));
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

  it('records as lost_conversions exactly what it removed from all lines together', () => {
    const lost = cut.conversionCuts()[0].lost_conversions;
    expect(lost).toBe(totalConversions(control) - totalConversions(cut));
    expect(lost).toBeGreaterThan(0);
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
          expect(record.conversions).toBe(Math.round(rawOf(cut, record) * 0.5));
        } else {
          expect(record).toEqual(controlRecord);
        }
      }
    }
    const inWindow = cut.booking('n').days.filter(record => record.day >= dayOf('2026-12-03') && record.day <= dayOf('2026-12-05'));
    expect(inWindow).toHaveLength(3);
  });

  it('changes nothing before its first day and records nothing lost yet', () => {
    const { control, cut } = run({ start_date: '2026-12-10', end_date: '2026-12-20' }, '2026-12-09');
    expect(cut.state.bookings).toEqual(control.state.bookings);
    expect(cut.conversionCuts()[0].lost_conversions).toBe(0);
    control.advanceTo(AFTER_DAY('2026-12-10'));
    cut.advanceTo(AFTER_DAY('2026-12-10'));
    expect(cut.booking('n').delivered.conversions).toBeLessThan(control.booking('n').delivered.conversions);
  });

  it('cuts every day to the end of the season when end_date is omitted, and stores it omitted', () => {
    const { control, cut } = run({ conversion_factor: 0.4, start_date: '2026-12-03', end_date: undefined }, '2026-12-08');
    const stored = cut.conversionCuts()[0];
    expect('end_date' in stored).toBe(false);
    for (const record of cut.booking('n').days) {
      if (record.day >= dayOf('2026-12-03')) expect(record.conversions).toBe(Math.round(rawOf(cut, record) * 0.4));
      else expect(record).toEqual(control.booking('n').days.find(candidate => candidate.day === record.day));
    }
    expect(cut.booking('n').days.filter(record => record.day >= dayOf('2026-12-03')).length).toBeGreaterThan(3);
    expect(conversionFactorOn(TRAFFIC, [stored], TRAFFIC.calendar.days - 1)).toBe(0.4);
    expect(conversionFactorOn(TRAFFIC, [stored], TRAFFIC.calendar.days)).toBe(1);
    expect(conversionFactorOn(TRAFFIC, [stored], dayOf('2026-12-02'))).toBe(1);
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

  it('applies the factors one at a time in cut_id order to the running value, rounding once at the end', () => {
    const two = run([a, b]);
    for (const id of BOOKINGS) {
      for (const record of two.booking(id).days) {
        expect(record.conversions).toBe(roundedChain(rawOf(two, record), [0.5, 0.6]));
      }
    }
  });

  it('stays within 1 of a single cut of the product factor on every booking day', () => {
    const two = run([a, b]);
    const one = run([cutInput({ cut_id: 'a', conversion_factor: 0.5 * 0.6 })]);
    for (const id of BOOKINGS) {
      const oneDays = one.booking(id).days;
      two.booking(id).days.forEach((record, index) => {
        expect(Math.abs(record.conversions - oneDays[index].conversions)).toBeLessThanOrEqual(1);
      });
    }
  });

  it('gives each cut its own lost_conversions, which sum exactly to the total removed', () => {
    const control = newSim();
    bookAll(control);
    control.advanceTo(AFTER_DAY('2026-12-05'));
    const two = run([a, b]);
    const [first, second] = two.conversionCuts();
    expect(first.lost_conversions + second.lost_conversions).toBe(totalConversions(control) - totalConversions(two));
    let expectedFirst = 0;
    let expectedSecond = 0;
    for (const id of BOOKINGS) {
      for (const record of two.booking(id).days) {
        const raw = rawOf(two, record);
        expectedFirst += Math.round(raw) - Math.round(raw * 0.5);
        expectedSecond += Math.round(raw * 0.5) - Math.round(raw * 0.5 * 0.6);
      }
    }
    expect(first.lost_conversions).toBe(expectedFirst);
    expect(second.lost_conversions).toBe(expectedSecond);
    expect(second.lost_conversions).toBeGreaterThan(0);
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
      expect(record.conversions).toBe(Math.round(rawOf(both, record) * 0.3));
      expect(reference.conversions).toBe(Math.round(rawOf(winOnly, reference)));
    });
    expect(both.winShareCuts()[0].withheld_impressions).toBe(winOnly.winShareCuts()[0].withheld_impressions);
    expect(both.conversionCuts()[0].lost_conversions).toBe(winOnly.booking('n').delivered.conversions - both.booking('n').delivered.conversions);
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
      cut_id: 'landing-1', conversion_factor: 0.2, start_date: '2026-12-01', end_date: '2026-12-30', lost_conversions: 0,
    });
    const open = newSim().setConversionCut(cutInput({ end_date: undefined }), NOW);
    expect(open).toStrictEqual({ cut_id: 'landing-1', conversion_factor: 0.2, start_date: '2026-12-01', lost_conversions: 0 });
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
    cut_id: 'a', conversion_factor: 0.5, start_date: '2026-12-03', end_date: '2026-12-05', lost_conversions: 0, ...overrides,
  });

  it('returns Math.round(raw) and touches nothing when no cut covers the day', () => {
    const cuts = [cut({})];
    expect(cutConversions(TRAFFIC, cuts, dayOf('2026-12-02'), 10.5)).toBe(Math.round(10.5));
    expect(cutConversions(TRAFFIC, cuts, dayOf('2026-12-06'), 7.4)).toBe(7);
    expect(cutConversions(TRAFFIC, [], dayOf('2026-12-04'), 7.5)).toBe(8);
    expect(cuts[0].lost_conversions).toBe(0);
  });

  it('covers its first and last day inclusive', () => {
    const cuts = [cut({})];
    expect(conversionFactorOn(TRAFFIC, cuts, dayOf('2026-12-02'))).toBe(1);
    expect(conversionFactorOn(TRAFFIC, cuts, dayOf('2026-12-03'))).toBe(0.5);
    expect(conversionFactorOn(TRAFFIC, cuts, dayOf('2026-12-05'))).toBe(0.5);
    expect(conversionFactorOn(TRAFFIC, cuts, dayOf('2026-12-06'))).toBe(1);
  });

  it('multiplies the covering factors without changing any cut', () => {
    const cuts = [cut({ cut_id: 'a', conversion_factor: 0.5 }), cut({ cut_id: 'b', conversion_factor: 0.6, start_date: '2026-12-04' })];
    expect(conversionFactorOn(TRAFFIC, cuts, dayOf('2026-12-03'))).toBe(0.5);
    expect(conversionFactorOn(TRAFFIC, cuts, dayOf('2026-12-04'))).toBe(0.5 * 0.6);
    expect(cuts.map(candidate => candidate.lost_conversions)).toEqual([0, 0]);
  });

  it('accumulates each cut\'s lost_conversions from the running value', () => {
    const cuts = [cut({ cut_id: 'a', conversion_factor: 0.5 }), cut({ cut_id: 'b', conversion_factor: 0.6 })];
    const result = cutConversions(TRAFFIC, cuts, dayOf('2026-12-04'), 10.4);
    expect(result).toBe(Math.round(10.4 * 0.5 * 0.6));
    expect(cuts[0].lost_conversions).toBe(Math.round(10.4) - Math.round(10.4 * 0.5));
    expect(cuts[1].lost_conversions).toBe(Math.round(10.4 * 0.5) - Math.round(10.4 * 0.5 * 0.6));
    expect(cuts[0].lost_conversions + cuts[1].lost_conversions).toBe(Math.round(10.4) - result);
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
    expect(truthOf.conversion_cuts![0].lost_conversions).toBe(totalConversions(control) - totalConversions(cut));
    expect(truthOf.conversion_cuts![0].lost_conversions).toBeGreaterThan(0);
    const copy = simulationTruth(cut);
    copy.conversion_cuts![0].conversion_factor = 0.99;
    expect(cut.conversionCuts()[0].conversion_factor).toBe(FACTOR);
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
