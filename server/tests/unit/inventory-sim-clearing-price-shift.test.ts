/**
 * The clearing price shift: a sandbox fault that raises the median competing
 * clearing price of the placements that have a bid landscape, on the cells in
 * scope for a date window, so the caller's auction lines win less.
 */
import { describe, expect, it } from 'vitest';
import {
  ADSERVER_SEASON,
  ADSERVER_US_SEASON,
  EngineError,
  InventorySimulation,
  dailyMedian,
  priceGuidance,
  trafficFor,
  validateClearingPriceShift,
  winRate,
  type ClearingPriceShiftInput,
  type SeasonSeed,
  type SeedBidLandscape,
  type WinShareCutInput,
} from '../../src/training-agent/inventory-sim/engine/index.js';
import { shiftsCovering } from '../../src/training-agent/inventory-sim/engine/clearing-price-shift.js';

const at = (iso: string) => Date.parse(iso);
const NOW = at('2026-11-30T12:00:00Z');
const FLIGHT = { flight_start_ms: at('2026-12-01T00:00:00Z'), flight_end_ms: at('2026-12-30T00:00:00Z') };
const AFTER_DAY = (date: string) => at(`${date}T00:00:00Z`) + 24 * 3_600_000;

const LANDSCAPE: SeedBidLandscape = { median_cpm: 2.62, sigma: 0.35, daily_sigma: 0.05 };

function withLandscapes(seed: SeasonSeed, landscapes: Record<string, SeedBidLandscape>): SeasonSeed {
  const clone = structuredClone(seed);
  for (const placement of clone.placements) {
    const landscape = landscapes[placement.placement_id];
    if (landscape) placement.bid_landscape = { ...landscape };
  }
  return clone;
}

/** One auction placement with a landscape, Northstar; two guaranteed publishers without one. */
const US = withLandscapes(ADSERVER_US_SEASON, { northstar: LANDSCAPE });
/** Two landscape placements and one without, with a goal product and a share-of-voice product. */
const RUN = withLandscapes(ADSERVER_SEASON, {
  leaderboard: { median_cpm: 3.1, sigma: 0.3, daily_sigma: 0.05 },
  medium_rectangle: { median_cpm: 2.6, sigma: 0.35, daily_sigma: 0.05 },
});

const DAY_1 = trafficFor(US).calendar.dayOfDate('2026-12-01');
const dayOfDate = (date: string) => DAY_1 + Number(date.slice(-2)) - 1;

const shiftInput = (overrides: Partial<ClearingPriceShiftInput> = {}): ClearingPriceShiftInput => ({
  shift_id: 'squeeze-1',
  shift: 0.25,
  start_date: '2026-12-01',
  end_date: '2026-12-30',
  ...overrides,
});

const newSim = (seed: SeasonSeed = US) => InventorySimulation.create(seed, NOW);

/** A Northstar auction line that never runs out of budget. */
function bookNorthstar(sim: InventorySimulation, booking_id = 'n', extra: { budget?: number; bid_cpm?: number } = {}) {
  return sim.book({ booking_id, product_id: 'northstar_auction', ...FLIGHT, budget: 1_000_000_000, bid_cpm: 3, ...extra }, NOW);
}

function bookRun(sim: InventorySimulation, booking_id = 'r', extra: { budget?: number; bid_cpm?: number } = {}) {
  return sim.book({ booking_id, product_id: 'ros_display_auction', ...FLIGHT, budget: 1_000_000_000, bid_cpm: 4, ...extra }, NOW);
}

/** A market with a Northstar line, the given shifts set, run through `date`. */
function runUs(shifts: ClearingPriceShiftInput[], through: string, extra: { budget?: number; bid_cpm?: number } = {}): InventorySimulation {
  const sim = newSim();
  bookNorthstar(sim, 'n', extra);
  for (const shift of shifts) sim.setClearingPriceShift(shift, NOW);
  sim.advanceTo(AFTER_DAY(through));
  return sim;
}

const northstar = US.placements.find(placement => placement.placement_id === 'northstar')!;

const wonOn = (sim: InventorySimulation, id: string, day: number) => sim.booking(id).days.find(record => record.day === day)?.auction?.won ?? 0;
const wonTotal = (sim: InventorySimulation, id: string) => sim.booking(id).days.reduce((sum, record) => sum + (record.auction?.won ?? 0), 0);
const cellsOn = (sim: InventorySimulation, id: string, day: number) => new Map(sim.booking(id).days.find(record => record.day === day)?.cells ?? []);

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

describe('clearing price shift: unused', () => {
  it('leaves no trace on a market that never had a shift', () => {
    const sim = newSim();
    bookNorthstar(sim);
    sim.advanceTo(AFTER_DAY('2026-12-03'));
    expect(sim.state.clearing_price_shifts).toBeUndefined();
    expect('clearing_price_shifts' in sim.state).toBe(false);
    expect(sim.clearingPriceShifts()).toEqual([]);
  });

  it('runs exactly like a market that never heard of shifts when one is set and cleared before it starts', () => {
    const control = newSim();
    bookNorthstar(control);
    const touched = newSim();
    bookNorthstar(touched);
    touched.setClearingPriceShift(shiftInput(), NOW);
    touched.clearClearingPriceShifts('squeeze-1', NOW);
    const later = AFTER_DAY('2026-12-08');
    control.advanceTo(later);
    touched.advanceTo(later);
    expect(touched.state).toEqual(control.state);
    expect('clearing_price_shifts' in touched.state).toBe(false);
  });
});

describe('clearing price shift: a market with no bid landscape', () => {
  it('refuses to set a shift, saying so, and stores nothing', () => {
    const sim = InventorySimulation.create(ADSERVER_SEASON, NOW);
    const before = structuredClone(sim.state);
    expectEngineError(() => sim.setClearingPriceShift(shiftInput(), NOW), 'INVALID_CLEARING_PRICE_SHIFT');
    let message = '';
    try {
      sim.setClearingPriceShift(shiftInput(), NOW);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe('this market has no bid landscape');
    expect(sim.state).toEqual(before);
    expect('clearing_price_shifts' in sim.state).toBe(false);
  });

  it('clears nothing without complaint', () => {
    const sim = InventorySimulation.create(ADSERVER_SEASON, NOW);
    const before = structuredClone(sim.state);
    expect(sim.clearClearingPriceShifts(undefined, NOW)).toEqual([]);
    expect(sim.clearClearingPriceShifts('anything', NOW)).toEqual([]);
    expect(sim.state).toEqual(before);
    expect('clearing_price_shifts' in sim.state).toBe(false);
  });
});

describe('clearing price shift: effect on an auction line', () => {
  it('raises the median the line faces by the shift on every day it covers', () => {
    const sim = runUs([shiftInput({ shift: 0.25 })], '2026-12-05');
    const days = sim.booking('n').days;
    expect(days.length).toBe(5);
    for (const record of days) {
      const median = dailyMedian(US, northstar, record.day);
      expect(record.auction!.median_cpm_realised).toBe(median * 1.25);
      expect(record.auction!.win_rate).toBeCloseTo(winRate(3, median * 1.25, 0.35), 12);
    }
  });

  it('wins less than the same line without the shift, and counts exactly what it lost', () => {
    const control = runUs([], '2026-12-05');
    const shifted = runUs([shiftInput({ shift: 0.25 })], '2026-12-05');
    for (const record of shifted.booking('n').days) {
      expect(record.auction!.won).toBeLessThan(wonOn(control, 'n', record.day));
      expect(record.auction!.won).toBe(record.impressions);
    }
    const lost = wonTotal(control, 'n') - wonTotal(shifted, 'n');
    expect(lost).toBeGreaterThan(0);
    expect(shifted.clearingPriceShifts()[0].lost_impressions).toBe(lost);
  });

  it('loses nothing to a shift on a line its budget already holds below what it could win', () => {
    // About $400 a day buys ~133k impressions at 3; the line could win far more even after the shift.
    const control = runUs([], '2026-12-03', { budget: 12_000 });
    const shifted = runUs([shiftInput({ shift: 0.25 })], '2026-12-03', { budget: 12_000 });
    for (const record of shifted.booking('n').days) {
      expect(record.auction!.limited_by).toBe('budget');
      expect(record.auction!.won).toBe(wonOn(control, 'n', record.day));
    }
    expect(shifted.clearingPriceShifts()[0].lost_impressions).toBe(0);
  });

  it('accounts no loss before the window opens', () => {
    const sim = runUs([shiftInput({ start_date: '2026-12-10' })], '2026-12-09');
    expect(sim.clearingPriceShifts()[0].lost_impressions).toBe(0);
  });
});

describe('clearing price shift: overlapping shifts', () => {
  const a = shiftInput({ shift_id: 'a', shift: 0.25 });
  const b = shiftInput({ shift_id: 'b', shift: 0.2 });

  it('multiplies the medians, in shift_id order', () => {
    const sim = runUs([a, b], '2026-12-02');
    for (const record of sim.booking('n').days) {
      const median = dailyMedian(US, northstar, record.day);
      expect(record.auction!.median_cpm_realised).toBe(median * (1 + 0.25) * (1 + 0.2));
    }
  });

  it('counts for each shift what the line would have won with only that shift removed', () => {
    const both = runUs([a, b], '2026-12-04');
    const onlyA = runUs([a], '2026-12-04');
    const onlyB = runUs([b], '2026-12-04');
    const [storedA, storedB] = both.clearingPriceShifts();
    expect(storedA.lost_impressions).toBe(wonTotal(onlyB, 'n') - wonTotal(both, 'n'));
    expect(storedB.lost_impressions).toBe(wonTotal(onlyA, 'n') - wonTotal(both, 'n'));
    expect(storedA.lost_impressions).toBeGreaterThan(0);
    expect(storedB.lost_impressions).toBeGreaterThan(0);
  });

  it('gives the same state whatever order the shifts were set in', () => {
    const forward = runUs([a, b], '2026-12-03');
    const backward = runUs([b, a], '2026-12-03');
    expect(backward.state).toEqual(forward.state);
    expect(forward.clearingPriceShifts().map(shift => shift.shift_id)).toEqual(['a', 'b']);
  });
});

describe('clearing price shift: with a win share cut', () => {
  it('sets what the line wins, then lets the cut trim it', () => {
    const shiftOnly = runUs([shiftInput({ shift: 0.25 })], '2026-12-03');
    const both = newSim();
    bookNorthstar(both);
    both.setClearingPriceShift(shiftInput({ shift: 0.25 }), NOW);
    const cut: WinShareCutInput = { cut_id: 'outbid-1', win_share: 0.5, start_date: '2026-12-01', end_date: '2026-12-30' };
    both.setWinShareCut(cut, NOW);
    both.advanceTo(AFTER_DAY('2026-12-03'));

    let withheld = 0;
    for (const record of both.booking('n').days) {
      expect(record.auction!.won).toBe(wonOn(shiftOnly, 'n', record.day));
      expect(record.impressions).toBe(Math.floor(0.5 * record.auction!.won + 1e-9));
      withheld += record.auction!.won - record.impressions;
    }
    expect(both.winShareCuts()[0].withheld_impressions).toBe(withheld);
    expect(both.clearingPriceShifts()[0].lost_impressions).toBe(shiftOnly.clearingPriceShifts()[0].lost_impressions);
    expect(both.clearingPriceShifts()[0].lost_impressions).toBeGreaterThan(0);
  });
});

describe('clearing price shift: only auction lines', () => {
  const books = (sim: InventorySimulation) => {
    sim.book({ booking_id: 'g', product_id: 'ros_display_guaranteed', ...FLIGHT, budget: 50_000, impression_goal: 3_000_000 }, NOW);
    sim.book({
      booking_id: 't', product_id: 'homepage_takeover_daily',
      flight_start_ms: at('2026-12-02T00:00:00Z'), flight_end_ms: at('2026-12-06T00:00:00Z'), budget: 2000,
    }, NOW);
    bookRun(sim);
  };

  it('leaves a goal line and a share-of-voice line exactly as they were', () => {
    const control = newSim(RUN);
    books(control);
    const shifted = newSim(RUN);
    books(shifted);
    shifted.setClearingPriceShift(shiftInput({ shift: 0.5 }), NOW);
    const later = AFTER_DAY('2026-12-08');
    control.advanceTo(later);
    shifted.advanceTo(later);
    expect(shifted.booking('g').days).toEqual(control.booking('g').days);
    expect(shifted.booking('t').days).toEqual(control.booking('t').days);
    expect(shifted.booking('t').delivered.impressions).toBeGreaterThan(0);
    expect(shifted.booking('r').delivered.impressions).toBeLessThan(control.booking('r').delivered.impressions);
  });

  it('never touches the shared season traffic', () => {
    const traffic = trafficFor(RUN);
    const snapshot = (day: number) => JSON.stringify([...traffic.day(day).actual].sort((x, y) => x[0] - y[0]));
    const before = [DAY_1, DAY_1 + 1, DAY_1 + 5].map(snapshot);
    const sim = newSim(RUN);
    books(sim);
    sim.setClearingPriceShift(shiftInput({ shift: 0.5 }), NOW);
    sim.advanceTo(AFTER_DAY('2026-12-08'));
    expect([DAY_1, DAY_1 + 1, DAY_1 + 5].map(snapshot)).toEqual(before);
  });

  it('never changes a forecast or the published price guidance', () => {
    const control = newSim(RUN);
    books(control);
    const shifted = newSim(RUN);
    books(shifted);
    shifted.setClearingPriceShift(shiftInput({ shift: 0.5 }), NOW);
    const reads = (sim: InventorySimulation, nowMs: number) => ({
      auction: sim.forecast({ product_id: 'ros_display_auction', ...FLIGHT, budget: 6000, bid_cpm: 4 }, nowMs),
      guaranteed: sim.forecast({ product_id: 'ros_display_guaranteed', ...FLIGHT }, nowMs),
      available: sim.bookingAvailable('g', nowMs),
    });
    for (const nowMs of [NOW, AFTER_DAY('2026-12-03'), AFTER_DAY('2026-12-10')]) {
      expect(reads(shifted, nowMs)).toEqual(reads(control, nowMs));
    }
    const product = RUN.products.find(candidate => candidate.product_id === 'ros_display_auction')!;
    expect(priceGuidance(shifted.seed, product)).toEqual(priceGuidance(control.seed, product));
  });
});

describe('clearing price shift: scope', () => {
  const runDayOne = (shifts: ClearingPriceShiftInput[], seed: SeasonSeed = RUN, book = bookRun) => {
    const sim = newSim(seed);
    book(sim);
    for (const shift of shifts) sim.setClearingPriceShift(shift, NOW);
    sim.advanceTo(AFTER_DAY('2026-12-01'));
    return sim;
  };
  const sumWhere = (sim: InventorySimulation, cells: Map<number, number>, inScope: (slot: { placement_id: string; property_id: string; region_id: string }) => boolean) => {
    let total = 0;
    for (const [cell, count] of cells) if (inScope(sim.traffic.slots[cell])) total += count;
    return total;
  };

  it('moves only the cells of the named placements', () => {
    const control = runDayOne([]);
    const shifted = runDayOne([shiftInput({ placement_ids: ['leaderboard'] })]);
    const full = cellsOn(control, 'r', DAY_1);
    const kept = cellsOn(shifted, 'r', DAY_1);
    const isBoard = (slot: { placement_id: string }) => slot.placement_id === 'leaderboard';
    expect(sumWhere(shifted, kept, isBoard)).toBeLessThan(sumWhere(control, full, isBoard));
    for (const [cell, count] of full) {
      if (!isBoard(control.traffic.slots[cell])) expect(kept.get(cell)).toBe(count);
    }
    expect([...full.keys()].some(cell => !isBoard(control.traffic.slots[cell]))).toBe(true);
  });

  it('moves only the cells of the named regions, give or take the rounding of whole impressions', () => {
    const control = runDayOne([]);
    const shifted = runDayOne([shiftInput({ region_ids: ['ca'] })]);
    const full = cellsOn(control, 'r', DAY_1);
    const kept = cellsOn(shifted, 'r', DAY_1);
    const inCa = (slot: { region_id: string }) => slot.region_id === 'ca';
    expect(sumWhere(shifted, kept, inCa)).toBeLessThan(sumWhere(control, full, inCa));
    for (const [cell, count] of full) {
      if (!inCa(control.traffic.slots[cell])) expect(Math.abs((kept.get(cell) ?? 0) - count)).toBeLessThanOrEqual(2);
    }
  });

  it('moves only the cells of the named properties, give or take the rounding of whole impressions', () => {
    const control = runDayOne([]);
    const shifted = runDayOne([shiftInput({ property_ids: ['summit_sports'] })]);
    const full = cellsOn(control, 'r', DAY_1);
    const kept = cellsOn(shifted, 'r', DAY_1);
    const inSummit = (slot: { property_id: string }) => slot.property_id === 'summit_sports';
    expect(sumWhere(shifted, kept, inSummit)).toBeLessThan(sumWhere(control, full, inSummit));
    for (const [cell, count] of full) {
      if (!inSummit(control.traffic.slots[cell])) expect(Math.abs((kept.get(cell) ?? 0) - count)).toBeLessThanOrEqual(2);
    }
  });

  it('accepts a known placement that has no landscape and changes nothing for any line', () => {
    const control = runDayOne([]);
    const shifted = newSim(RUN);
    bookRun(shifted);
    const stored = shifted.setClearingPriceShift(shiftInput({ placement_ids: ['instream_preroll'] }), NOW);
    expect(stored.placement_ids).toEqual(['instream_preroll']);
    shifted.advanceTo(AFTER_DAY('2026-12-01'));
    expect(shifted.booking('r').days).toEqual(control.booking('r').days);
    expect(shifted.clearingPriceShifts()[0].lost_impressions).toBe(0);
  });

  it('does not touch a line on a placement without a landscape, whatever the scope', () => {
    const books = (sim: InventorySimulation) => sim.book({ booking_id: 'p', product_id: 'preroll_auction', ...FLIGHT, budget: 1_000_000, bid_cpm: 12 }, NOW);
    const control = runDayOne([], RUN, books);
    const shifted = runDayOne([shiftInput({ shift: 1 })], RUN, books);
    expect(shifted.booking('p').days).toEqual(control.booking('p').days);
    expect(shifted.booking('p').days.every(record => record.auction === undefined)).toBe(true);
    expect(shifted.clearingPriceShifts()[0].lost_impressions).toBe(0);
  });

  it('counts a mixed line only on the cells it shifts', () => {
    const control = runDayOne([]);
    const shifted = runDayOne([shiftInput({ placement_ids: ['medium_rectangle'] })]);
    expect(shifted.clearingPriceShifts()[0].lost_impressions).toBe(wonTotal(control, 'r') - wonTotal(shifted, 'r'));
    expect(shifted.clearingPriceShifts()[0].lost_impressions).toBeGreaterThan(0);
  });
});

describe('clearing price shift: scope of a shift object used on two seasons', () => {
  it('is worked out per season, so a reused shift object covers the cells of each', () => {
    const small = trafficFor(US);
    const large = trafficFor(RUN);
    expect(large.slots.length).toBeGreaterThan(small.slots.length);
    const shift = validateClearingPriceShift(small, shiftInput());
    const day = small.calendar.dayOfDate('2026-12-01');
    const lastSmall = small.slots.length - 1;
    const lastLarge = large.slots.length - 1;
    expect(shiftsCovering(small, [shift], day, lastSmall)).toEqual([shift]);
    expect(shiftsCovering(large, [shift], large.calendar.dayOfDate('2026-12-01'), lastLarge)).toEqual([shift]);
    expect(shiftsCovering(small, [shift], day, lastLarge)).toEqual([]);
  });
});

describe('clearing price shift: a budget-bound line with a scoped shift', () => {
  const FIRST_DAY = '2026-12-01';
  const BID_US = 3;
  const BID_RUN = 4;

  type Slot = { placement_id: string; property_id: string; region_id: string };

  function runOneDay(seed: SeasonSeed, book: (sim: InventorySimulation) => unknown, shift?: ClearingPriceShiftInput): InventorySimulation {
    const sim = newSim(seed);
    book(sim);
    if (shift) sim.setClearingPriceShift(shift, NOW);
    sim.advanceTo(AFTER_DAY(FIRST_DAY));
    return sim;
  }

  /**
   * What the day's record has to say about the shifted cells: the line's win rate and realised median are the
   * remaining-weighted summaries over its landscape cells, with the shifted cells' median raised by `1 + shift`.
   */
  function expectedSummary(sim: InventorySimulation, seed: SeasonSeed, bid: number, placementIds: string[], covers: (slot: Slot) => boolean, shift: number) {
    const day = dayOfDate(FIRST_DAY);
    let supply = 0;
    let weighted = 0;
    let logMedian = 0;
    for (const [cell, count] of sim.traffic.day(day).actual) {
      const slot = sim.traffic.slots[cell];
      if (!placementIds.includes(slot.placement_id)) continue;
      const placement = seed.placements.find(candidate => candidate.placement_id === slot.placement_id)!;
      const median = dailyMedian(seed, placement, day) * (covers(slot) ? 1 + shift : 1);
      supply += count;
      weighted += count * winRate(bid, median, placement.bid_landscape!.sigma);
      logMedian += count * Math.log(median);
    }
    return { remaining: supply, win_rate: weighted / supply, median_cpm_realised: Math.exp(logMedian / supply) };
  }

  /**
   * The shift is exact where it covers: the line prices those cells against the raised median, and the record's
   * win rate and median are the weighted summaries of that. The budget still binds, so the line wins what it
   * always won and loses nothing to the shift. It spends that budget differently, though: a bound line takes an
   * equal share of what it could win on each cell, so the shifted cells' pool shrinks and the cells out of scope
   * pick up exactly what they gave up. Out-of-scope cells therefore never lose and the covered ones never gain.
   */
  function expectBudgetReallocation(
    seed: SeasonSeed,
    book: (sim: InventorySimulation) => unknown,
    bid: number,
    placementIds: string[],
    scope: Partial<ClearingPriceShiftInput>,
    covers: (slot: Slot) => boolean,
  ): void {
    const control = runOneDay(seed, book);
    const shifted = runOneDay(seed, book, shiftInput({ shift: 0.5, ...scope }));
    const day = dayOfDate(FIRST_DAY);
    const before = control.booking('n').days.find(record => record.day === day)!;
    const after = shifted.booking('n').days.find(record => record.day === day)!;
    expect(before.auction!.limited_by).toBe('budget');
    expect(after.auction!.limited_by).toBe('budget');
    expect(after.auction!.won).toBe(before.auction!.won);
    expect(shifted.clearingPriceShifts()[0].lost_impressions).toBe(0);

    const expected = expectedSummary(shifted, seed, bid, placementIds, covers, 0.5);
    expect(after.auction!.remaining).toBe(expected.remaining);
    expect(after.auction!.win_rate).toBeCloseTo(expected.win_rate, 12);
    expect(after.auction!.median_cpm_realised).toBeCloseTo(expected.median_cpm_realised, 12);
    expect(after.auction!.win_rate).toBeLessThan(before.auction!.win_rate);

    const kept = new Map(after.cells);
    const full = new Map(before.cells);
    let given = 0;
    let gained = 0;
    for (const [cell, count] of full) {
      const now = kept.get(cell) ?? 0;
      if (covers(control.traffic.slots[cell])) {
        expect(now).toBeLessThan(count);
        given += count - now;
      } else {
        expect(now).toBeGreaterThanOrEqual(count);
        gained += now - count;
      }
    }
    expect(given).toBeGreaterThan(0);
    expect(gained).toBe(given);
  }

  // Daily budgets (about $600 and $900) sit well under what each bid could win on the first day, so they bind with and without the shift.
  const northstarBook = (sim: InventorySimulation) => bookNorthstar(sim, 'n', { budget: 600 * 29, bid_cpm: BID_US });
  const runBook = (sim: InventorySimulation) => sim.book({ booking_id: 'n', product_id: 'ros_display_auction', ...FLIGHT, budget: 900 * 29, bid_cpm: BID_RUN }, NOW);

  it('reallocates a region-scoped shift to the regions it leaves alone', () => {
    expectBudgetReallocation(US, northstarBook, BID_US, ['northstar'], { region_ids: ['us_west'] }, slot => slot.region_id === 'us_west');
  });

  it('reallocates a placement-scoped shift to the placements it leaves alone', () => {
    expectBudgetReallocation(RUN, runBook, BID_RUN, ['leaderboard', 'medium_rectangle'], { placement_ids: ['leaderboard'] }, slot => slot.placement_id === 'leaderboard');
  });

  it('is shielded from loss only while the budget still binds: a shift on every cell leaves the line winning less', () => {
    const control = runOneDay(US, northstarBook);
    const shifted = runOneDay(US, northstarBook, shiftInput({ shift: 1, property_ids: ['northstar_site'] }));
    const lost = wonOn(control, 'n', dayOfDate(FIRST_DAY)) - wonOn(shifted, 'n', dayOfDate(FIRST_DAY));
    expect(lost).toBeGreaterThan(0);
    expect(shifted.clearingPriceShifts()[0].lost_impressions).toBe(lost);
  });
});

describe('clearing price shift: the clock advanced in steps', () => {
  const stepped = (seed: SeasonSeed, book: (sim: InventorySimulation) => unknown, shifts: ClearingPriceShiftInput[], through: number, byDay: boolean) => {
    const sim = newSim(seed);
    book(sim);
    for (const shift of shifts) sim.setClearingPriceShift(shift, NOW);
    if (byDay) for (let day = 1; day <= through; day++) sim.advanceTo(AFTER_DAY(`2026-12-${String(day).padStart(2, '0')}`));
    else sim.advanceTo(AFTER_DAY(`2026-12-${String(through).padStart(2, '0')}`));
    return sim;
  };

  const expectSameRun = (seed: SeasonSeed, book: (sim: InventorySimulation) => unknown, shifts: ClearingPriceShiftInput[], id: string) => {
    const once = stepped(seed, book, shifts, 12, false);
    const daily = stepped(seed, book, shifts, 12, true);
    expect(daily.clearingPriceShifts()).toEqual(once.clearingPriceShifts());
    expect(daily.booking(id).delivered).toEqual(once.booking(id).delivered);
    expect(daily.booking(id).days).toEqual(once.booking(id).days);
    expect(daily.state).toEqual(once.state);
    expect(once.clearingPriceShifts().every(shift => shift.lost_impressions > 0)).toBe(true);
  };

  it('ends with the same losses and delivery as one multi-day advance, one shift partway through the window', () => {
    expectSameRun(US, sim => bookNorthstar(sim), [shiftInput({ start_date: '2026-12-04', end_date: '2026-12-09' })], 'n');
  });

  it('does the same with overlapping shifts on a two-placement line that a budget binds', () => {
    const book = (sim: InventorySimulation) => sim.book({ booking_id: 'r', product_id: 'ros_display_auction', ...FLIGHT, budget: 900 * 29, bid_cpm: 4 }, NOW);
    expectSameRun(
      RUN,
      book,
      [
        shiftInput({ shift_id: 'a', shift: 0.25, placement_ids: ['leaderboard'] }),
        shiftInput({ shift_id: 'b', shift: 0.4, start_date: '2026-12-03', end_date: '2026-12-10' }),
      ],
      'r',
    );
  });
});

describe('clearing price shift: window', () => {
  it('includes the end date and leaves the days after it alone', () => {
    const control = runUs([], '2026-12-07');
    const shifted = runUs([shiftInput({ start_date: '2026-12-02', end_date: '2026-12-04' })], '2026-12-07');
    // Spend is the change in a cumulative total rounded to the cent, so it can differ by a cent once earlier days did.
    const days = (sim: InventorySimulation) => new Map(sim.booking('n').days.map(record => [record.day, { ...record, spend: 0 }]));
    const before = days(control);
    const after = days(shifted);
    expect(after.get(dayOfDate('2026-12-01'))).toEqual(before.get(dayOfDate('2026-12-01')));
    for (const date of ['2026-12-02', '2026-12-03', '2026-12-04']) {
      expect(after.get(dayOfDate(date))!.auction!.won).toBeLessThan(before.get(dayOfDate(date))!.auction!.won);
    }
    for (const date of ['2026-12-05', '2026-12-06', '2026-12-07']) {
      expect(after.get(dayOfDate(date))).toEqual(before.get(dayOfDate(date)));
    }
    const lost = [2, 3, 4].reduce((sum, d) => sum + wonOn(control, 'n', DAY_1 + d - 1) - wonOn(shifted, 'n', DAY_1 + d - 1), 0);
    expect(shifted.clearingPriceShifts()[0].lost_impressions).toBe(lost);
  });

  it('changes nothing before its first day', () => {
    const control = runUs([], '2026-12-09');
    const shifted = runUs([shiftInput({ start_date: '2026-12-10' })], '2026-12-09');
    expect(shifted.booking('n').days).toEqual(control.booking('n').days);
  });
});

describe('clearing price shift: validation', () => {
  const traffic = trafficFor(US);

  it.each([
    ['uppercase shift_id', { shift_id: 'Squeeze' }, 'shift_id'],
    ['empty shift_id', { shift_id: '' }, 'shift_id'],
    ['leading dash shift_id', { shift_id: '-x' }, 'shift_id'],
    ['65-character shift_id', { shift_id: 'a'.repeat(65) }, 'shift_id'],
    ['non-string shift_id', { shift_id: 7 as unknown as string }, 'shift_id'],
    ['shift 0', { shift: 0 }, 'shift'],
    ['negative shift', { shift: -0.1 }, 'shift'],
    ['shift above 1', { shift: 1.0001 }, 'shift'],
    ['NaN shift', { shift: Number.NaN }, 'shift'],
    ['infinite shift', { shift: Number.POSITIVE_INFINITY }, 'shift'],
    ['string shift', { shift: '0.5' as unknown as number }, 'shift'],
    ['bad start date', { start_date: '2026-13-01' }, 'start_date'],
    ['malformed end date', { end_date: 'tomorrow' }, 'end_date'],
    ['non-string date', { start_date: 20261201 as unknown as string }, 'start_date'],
    ['start after end', { start_date: '2026-12-10', end_date: '2026-12-09' }, 'start_date'],
    ['window before the season', { start_date: '2026-01-01', end_date: '2026-01-10' }, 'season'],
    ['window after the season', { start_date: '2030-01-01', end_date: '2030-01-10' }, 'season'],
    ['unknown placement', { placement_ids: ['northstar', 'nowhere'] }, 'nowhere'],
    ['unknown property', { property_ids: ['ghost_site'] }, 'ghost_site'],
    ['unknown region', { region_ids: ['atlantis'] }, 'atlantis'],
    ['empty placement list', { placement_ids: [] }, 'placement_ids'],
    ['non-array region list', { region_ids: 'us_west' as unknown as string[] }, 'region_ids'],
  ] as Array<[string, Partial<ClearingPriceShiftInput>, string]>)('refuses %s', (_label, overrides, part) => {
    expectEngineError(() => newSim().setClearingPriceShift(shiftInput(overrides), NOW), 'INVALID_CLEARING_PRICE_SHIFT', part);
    expectEngineError(() => validateClearingPriceShift(traffic, shiftInput(overrides)), 'INVALID_CLEARING_PRICE_SHIFT', part);
  });

  it('accepts a shift of 1 and a window that runs past the end of the season', () => {
    const sim = newSim();
    expect(sim.setClearingPriceShift(shiftInput({ shift: 1 }), NOW).shift).toBe(1);
    expect(sim.setClearingPriceShift(shiftInput({ shift_id: 'edge', start_date: '2026-12-30', end_date: '2030-01-01' }), NOW).shift_id).toBe('edge');
  });

  it('accepts a known placement that has no landscape', () => {
    const stored = newSim().setClearingPriceShift(shiftInput({ placement_ids: ['harbor'] }), NOW);
    expect(stored.placement_ids).toEqual(['harbor']);
  });

  it('refuses a 21st shift', () => {
    const sim = newSim();
    for (let i = 0; i < 20; i++) sim.setClearingPriceShift(shiftInput({ shift_id: `s${String(i).padStart(2, '0')}` }), NOW);
    expect(sim.clearingPriceShifts()).toHaveLength(20);
    expectEngineError(() => sim.setClearingPriceShift(shiftInput({ shift_id: 'one-too-many' }), NOW), 'INVALID_CLEARING_PRICE_SHIFT', '20');
    expect(sim.clearingPriceShifts()).toHaveLength(20);
  });

  it('refuses a start before the sandbox day as locked, naming the day', () => {
    expectEngineError(() => newSim().setClearingPriceShift(shiftInput({ start_date: '2026-11-29' }), NOW), 'CLEARING_PRICE_SHIFT_LOCKED', 'is before the sandbox day 2026-11-30');
    expect(newSim().setClearingPriceShift(shiftInput({ start_date: '2026-11-30' }), NOW).start_date).toBe('2026-11-30');
  });

  it('stores a normalised record that has lost nothing yet', () => {
    const stored = newSim().setClearingPriceShift({ ...shiftInput({ placement_ids: ['northstar'] }), extra: 'ignored' } as ClearingPriceShiftInput, NOW);
    expect(stored).toEqual({
      shift_id: 'squeeze-1', shift: 0.25, start_date: '2026-12-01', end_date: '2026-12-30',
      placement_ids: ['northstar'], lost_impressions: 0,
    });
  });
});

describe('clearing price shift: retries and clearing', () => {
  it('treats the same set again as a no-op returning the stored shift, even after the clock moved past the start', () => {
    const sim = newSim();
    bookNorthstar(sim);
    sim.setClearingPriceShift(shiftInput(), NOW);
    const later = AFTER_DAY('2026-12-04');
    sim.advanceTo(later);
    const lost = sim.clearingPriceShifts()[0].lost_impressions;
    expect(lost).toBeGreaterThan(0);
    const again = sim.setClearingPriceShift(shiftInput(), later);
    expect(again).toEqual({ ...shiftInput(), lost_impressions: lost });
    expect(sim.clearingPriceShifts()).toHaveLength(1);
    expect(sim.clearingPriceShifts()[0].lost_impressions).toBe(lost);
  });

  it('refuses the same id with different params as locked', () => {
    const sim = newSim();
    sim.setClearingPriceShift(shiftInput(), NOW);
    expectEngineError(() => sim.setClearingPriceShift(shiftInput({ shift: 0.4 }), NOW), 'CLEARING_PRICE_SHIFT_LOCKED');
    expectEngineError(() => sim.setClearingPriceShift(shiftInput({ placement_ids: ['northstar'] }), NOW), 'CLEARING_PRICE_SHIFT_LOCKED');
    expect(sim.clearingPriceShifts()[0].shift).toBe(0.25);
  });

  it('stores each id list sorted and without repeats, and treats a reordered retry as the same params', () => {
    const sim = newSim();
    bookNorthstar(sim);
    const first = sim.setClearingPriceShift(shiftInput({ placement_ids: ['northstar', 'harbor', 'northstar'] }), NOW);
    expect(first.placement_ids).toEqual(['harbor', 'northstar']);
    sim.advanceTo(AFTER_DAY('2026-12-03'));
    const retry = sim.setClearingPriceShift(shiftInput({ placement_ids: ['northstar', 'harbor', 'harbor'] }), AFTER_DAY('2026-12-03'));
    expect(retry).toEqual(sim.clearingPriceShifts()[0]);
    expect(sim.clearingPriceShifts()).toHaveLength(1);
    expectEngineError(() => sim.setClearingPriceShift(shiftInput({ placement_ids: ['northstar'] }), AFTER_DAY('2026-12-03')), 'CLEARING_PRICE_SHIFT_LOCKED');
  });

  it('removes a shift that has not started and drops the key with the last one', () => {
    const sim = newSim();
    sim.setClearingPriceShift(shiftInput({ shift_id: 'a' }), NOW);
    sim.setClearingPriceShift(shiftInput({ shift_id: 'b' }), NOW);
    expect(sim.clearClearingPriceShifts('a', NOW).map(shift => shift.shift_id)).toEqual(['b']);
    expect(sim.clearClearingPriceShifts('b', NOW)).toEqual([]);
    expect('clearing_price_shifts' in sim.state).toBe(false);
  });

  it('refuses to clear a shift that has started', () => {
    const sim = newSim();
    bookNorthstar(sim);
    sim.setClearingPriceShift(shiftInput({ start_date: '2026-12-01' }), NOW);
    sim.advanceTo(AFTER_DAY('2026-12-01'));
    expectEngineError(() => sim.clearClearingPriceShifts('squeeze-1', AFTER_DAY('2026-12-01')), 'CLEARING_PRICE_SHIFT_LOCKED', 'has started');
    expect(sim.clearingPriceShifts()).toHaveLength(1);
  });

  it('clears an absent id, or an empty market, without complaint', () => {
    const sim = newSim();
    expect(sim.clearClearingPriceShifts('nothing', NOW)).toEqual([]);
    expect(sim.clearClearingPriceShifts(undefined, NOW)).toEqual([]);
    sim.setClearingPriceShift(shiftInput({ shift_id: 'a' }), NOW);
    expect(sim.clearClearingPriceShifts('nothing', NOW).map(shift => shift.shift_id)).toEqual(['a']);
  });

  it('clears every shift when no id is given, or refuses all of it if one has started', () => {
    const sim = newSim();
    sim.setClearingPriceShift(shiftInput({ shift_id: 'a', start_date: '2026-12-01' }), NOW);
    sim.setClearingPriceShift(shiftInput({ shift_id: 'b', start_date: '2026-12-20' }), NOW);
    expect(sim.clearClearingPriceShifts(undefined, NOW)).toEqual([]);
    sim.setClearingPriceShift(shiftInput({ shift_id: 'a', start_date: '2026-12-01' }), NOW);
    sim.setClearingPriceShift(shiftInput({ shift_id: 'b', start_date: '2026-12-20' }), NOW);
    sim.advanceTo(AFTER_DAY('2026-12-02'));
    expectEngineError(() => sim.clearClearingPriceShifts(undefined, AFTER_DAY('2026-12-02')), 'CLEARING_PRICE_SHIFT_LOCKED');
    expect(sim.clearingPriceShifts().map(shift => shift.shift_id)).toEqual(['a', 'b']);
  });

  it('returns copies: editing a returned shift does not touch the market', () => {
    const sim = newSim();
    const stored = sim.setClearingPriceShift(shiftInput({ placement_ids: ['northstar'] }), NOW);
    stored.shift = 0.9;
    stored.placement_ids!.push('harbor');
    const left = sim.clearClearingPriceShifts('nothing', NOW);
    left[0].shift = 0.8;
    expect(sim.clearingPriceShifts()[0].shift).toBe(0.25);
    expect(sim.clearingPriceShifts()[0].placement_ids).toEqual(['northstar']);
  });
});

describe('clearing price shift: determinism', () => {
  it('gives the same state, to the impression, for the same seed and calls', () => {
    const run = () => {
      const sim = newSim(withLandscapes(ADSERVER_US_SEASON, { northstar: LANDSCAPE }));
      bookNorthstar(sim);
      sim.setClearingPriceShift(shiftInput({ shift_id: 'a', shift: 0.3 }), NOW);
      sim.setClearingPriceShift(shiftInput({ shift_id: 'b', shift: 0.15, region_ids: ['us_west'] }), NOW);
      sim.advanceTo(AFTER_DAY('2026-12-15'));
      return sim.state;
    };
    expect(run()).toEqual(run());
  });
});
