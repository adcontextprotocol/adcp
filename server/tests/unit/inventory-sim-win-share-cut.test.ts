/**
 * The win share cut: a sandbox fault that makes the caller's auction lines keep
 * only a fraction of what they win, on the cells in scope for a date window.
 */
import { describe, expect, it } from 'vitest';
import {
  ADSERVER_SEASON,
  EngineError,
  InventorySimulation,
  coversCell,
  simulationTruth,
  trafficFor,
  validateWinShareCut,
  type CellSlot,
  type WinShareCutInput,
} from '../../src/training-agent/inventory-sim/engine/index.js';

const at = (iso: string) => Date.parse(iso);
const NOW = at('2026-11-30T12:00:00Z');
const FLIGHT = { flight_start_ms: at('2026-12-01T00:00:00Z'), flight_end_ms: at('2026-12-30T00:00:00Z') };
/** The season day of the flight's first date. */
const DAY_1 = trafficFor(ADSERVER_SEASON).calendar.dayOfDate('2026-12-01');
const AFTER_DAY = (date: string) => at(`${date}T00:00:00Z`) + 24 * 3_600_000;

const cutInput = (overrides: Partial<WinShareCutInput> = {}): WinShareCutInput => ({
  cut_id: 'outbid-1',
  win_share: 0.5,
  start_date: '2026-12-01',
  end_date: '2026-12-30',
  ...overrides,
});

/** A line that bids on everything it can reach and never runs out of budget. */
const unbounded = { budget: 1_000_000_000, bid_cpm: 3 };

function newSim(): InventorySimulation {
  return InventorySimulation.create(ADSERVER_SEASON, NOW);
}

function bookAuction(sim: InventorySimulation, booking_id = 'n', extra: { budget?: number; bid_cpm?: number } = {}) {
  return sim.book({ booking_id, product_id: 'ros_display_auction', ...FLIGHT, budget: 6000, bid_cpm: 3, ...extra }, NOW);
}

/** Impressions the booking served on a season day. */
function servedOn(sim: InventorySimulation, bookingId: string, day: number): number {
  return sim.booking(bookingId).days.find(record => record.day === day)?.impressions ?? 0;
}

function cellsOn(sim: InventorySimulation, bookingId: string, day: number): Map<number, number> {
  return new Map(sim.booking(bookingId).days.find(record => record.day === day)?.cells ?? []);
}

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

describe('coversCell', () => {
  const slot: CellSlot = { index: 0, region_id: 'us_south', property_id: 'pinnacle_news', placement_id: 'leaderboard', profile_id: 'p' };

  it('covers every cell when the scope is empty', () => {
    expect(coversCell({}, slot)).toBe(true);
  });

  it('needs every named dimension to match', () => {
    expect(coversCell({ placement_ids: ['leaderboard'] }, slot)).toBe(true);
    expect(coversCell({ placement_ids: ['medium_rectangle'] }, slot)).toBe(false);
    expect(coversCell({ placement_ids: ['leaderboard'], region_ids: ['ca'] }, slot)).toBe(false);
    expect(coversCell({ property_ids: ['pinnacle_news'], region_ids: ['us_south'] }, slot)).toBe(true);
  });
});

describe('win share cut: unused', () => {
  it('leaves no trace on a market that never had a cut', () => {
    const sim = newSim();
    bookAuction(sim);
    sim.advanceTo(AFTER_DAY('2026-12-03'));
    expect(sim.state.win_share_cuts).toBeUndefined();
    expect('win_share_cuts' in sim.state).toBe(false);
    expect(sim.winShareCuts()).toEqual([]);
  });

  it('delivers exactly what a market that never heard of cuts delivers when a cut is set and cleared before it starts', () => {
    const control = newSim();
    bookAuction(control);
    const touched = newSim();
    bookAuction(touched);
    touched.setWinShareCut(cutInput(), NOW);
    touched.clearWinShareCuts('outbid-1', NOW);
    const later = AFTER_DAY('2026-12-08');
    control.advanceTo(later);
    touched.advanceTo(later);
    expect(touched.state).toEqual(control.state);
    expect('win_share_cuts' in touched.state).toBe(false);
  });
});

describe('win share cut: effect on an auction line', () => {
  it('halves the first day and records exactly what it withheld', () => {
    const control = newSim();
    bookAuction(control);
    const cut = newSim();
    bookAuction(cut);
    cut.setWinShareCut(cutInput({ win_share: 0.5 }), NOW);
    const later = AFTER_DAY('2026-12-01');
    control.advanceTo(later);
    cut.advanceTo(later);

    const full = servedOn(control, 'n', DAY_1);
    const kept = servedOn(cut, 'n', DAY_1);
    expect(full).toBeGreaterThan(60_000);
    expect(Math.abs(kept - full / 2)).toBeLessThanOrEqual(1);
    expect(cut.winShareCuts()[0].withheld_impressions).toBe(full - kept);
  });

  it('delivers less than the control on each of the first seven days and never overspends', () => {
    const control = newSim();
    bookAuction(control);
    const cut = newSim();
    bookAuction(cut);
    cut.setWinShareCut(cutInput({ win_share: 0.5 }), NOW);
    for (let day = 1; day <= 7; day++) {
      const date = `2026-12-0${day}`;
      const instant = AFTER_DAY(date);
      const withCut = cut.delivery('n', instant).totals;
      const without = control.delivery('n', instant).totals;
      expect(withCut.impressions).toBeLessThan(without.impressions);
      for (const totals of [withCut, without]) {
        expect(totals.spend).toBeLessThanOrEqual(6000);
        // Spend is rounded to the cent: within half a cent of impressions × cpm / 1000.
        expect(Math.abs(totals.spend - totals.impressions * 3 / 1000)).toBeLessThanOrEqual(0.005 + 1e-9);
      }
    }
  });

  it('leaves a guaranteed goal line and a share-of-voice line untouched', () => {
    const books = (sim: InventorySimulation) => {
      sim.book({ booking_id: 'g', product_id: 'ros_display_guaranteed', ...FLIGHT, budget: 50_000, impression_goal: 3_000_000 }, NOW);
      sim.book({
        booking_id: 't', product_id: 'homepage_takeover_daily',
        flight_start_ms: at('2026-12-02T00:00:00Z'), flight_end_ms: at('2026-12-06T00:00:00Z'), budget: 2000,
      }, NOW);
      bookAuction(sim);
    };
    const control = newSim();
    books(control);
    const cut = newSim();
    books(cut);
    cut.setWinShareCut(cutInput({ win_share: 0.1 }), NOW);
    const later = AFTER_DAY('2026-12-08');
    control.advanceTo(later);
    cut.advanceTo(later);
    expect(cut.booking('g').days).toEqual(control.booking('g').days);
    expect(cut.booking('t').days).toEqual(control.booking('t').days);
    expect(cut.booking('t').delivered.impressions).toBeGreaterThan(0);
    expect(cut.booking('n').delivered.impressions).toBeLessThan(control.booking('n').delivered.impressions);
  });

  it('applies to every auction line of the market', () => {
    const control = newSim();
    const cut = newSim();
    for (const sim of [control, cut]) {
      bookAuction(sim, 'a', { budget: 1_000_000, bid_cpm: 4 });
      sim.book({ booking_id: 'b', product_id: 'preroll_auction', ...FLIGHT, budget: 1_000_000, bid_cpm: 10 }, NOW);
    }
    cut.setWinShareCut(cutInput({ win_share: 0.25 }), NOW);
    const later = AFTER_DAY('2026-12-01');
    control.advanceTo(later);
    cut.advanceTo(later);
    for (const id of ['a', 'b']) {
      expect(Math.abs(servedOn(cut, id, DAY_1) - servedOn(control, id, DAY_1) / 4)).toBeLessThanOrEqual(1);
    }
  });
});

describe('win share cut: scope', () => {
  const slotOf = (sim: InventorySimulation, cell: number) => sim.traffic.slots[cell];

  /** Runs the first flight day with and without the cut, returns the day's cells of line `n`. */
  function firstDay(input: Partial<WinShareCutInput>) {
    const control = newSim();
    bookAuction(control, 'n', unbounded);
    const cut = newSim();
    bookAuction(cut, 'n', unbounded);
    cut.setWinShareCut(cutInput(input), NOW);
    const later = AFTER_DAY('2026-12-01');
    control.advanceTo(later);
    cut.advanceTo(later);
    return { control, cut, full: cellsOn(control, 'n', DAY_1), kept: cellsOn(cut, 'n', DAY_1) };
  }

  const sumWhere = (cells: Map<number, number>, sim: InventorySimulation, inScope: (slot: CellSlot) => boolean) => {
    let total = 0;
    for (const [cell, count] of cells) if (inScope(slotOf(sim, cell))) total += count;
    return total;
  };

  const expectScope = (input: Partial<WinShareCutInput>, inScope: (slot: CellSlot) => boolean) => {
    const { control, cut, full, kept } = firstDay(input);
    const fullIn = sumWhere(full, control, inScope);
    const keptIn = sumWhere(kept, cut, inScope);
    expect(fullIn).toBeGreaterThan(0);
    expect(Math.abs(keptIn - fullIn / 2)).toBeLessThanOrEqual(1);
    for (const [cell, count] of full) {
      if (!inScope(slotOf(control, cell))) expect(kept.get(cell)).toBe(count);
    }
    expect([...full.keys()].some(cell => !inScope(slotOf(control, cell)))).toBe(true);
  };

  it('cuts only the cells of the named placements', () => {
    expectScope({ placement_ids: ['leaderboard'] }, slot => slot.placement_id === 'leaderboard');
  });

  it('cuts only the cells of the named properties', () => {
    expectScope({ property_ids: ['summit_sports'] }, slot => slot.property_id === 'summit_sports');
  });

  it('cuts only the cells of the named regions', () => {
    expectScope({ region_ids: ['ca', 'us_west'] }, slot => slot.region_id === 'ca' || slot.region_id === 'us_west');
  });

  it('spreads the kept wins equally over the cells in scope', () => {
    const { full, kept } = firstDay({});
    for (const [cell, count] of full) {
      expect(Math.abs((kept.get(cell) ?? 0) - count / 2)).toBeLessThanOrEqual(1);
    }
  });
});

describe('win share cut: window', () => {
  it('includes the end date and leaves the days after it uncut', () => {
    const control = newSim();
    bookAuction(control, 'n', unbounded);
    const cut = newSim();
    bookAuction(cut, 'n', unbounded);
    cut.setWinShareCut(cutInput({ win_share: 0.5, start_date: '2026-12-02', end_date: '2026-12-04' }), NOW);
    const later = AFTER_DAY('2026-12-07');
    control.advanceTo(later);
    cut.advanceTo(later);
    const day = (date: string) => DAY_1 + Number(date.slice(-2)) - 1;
    expect(servedOn(cut, 'n', day('2026-12-01'))).toBe(servedOn(control, 'n', day('2026-12-01')));
    for (const date of ['2026-12-02', '2026-12-03', '2026-12-04']) {
      expect(Math.abs(servedOn(cut, 'n', day(date)) - servedOn(control, 'n', day(date)) / 2)).toBeLessThanOrEqual(1);
    }
    for (const date of ['2026-12-05', '2026-12-06', '2026-12-07']) {
      expect(servedOn(cut, 'n', day(date))).toBe(servedOn(control, 'n', day(date)));
    }
    const withheld = cut.winShareCuts()[0].withheld_impressions;
    expect(withheld).toBe([2, 3, 4].reduce((sum, d) => sum + servedOn(control, 'n', DAY_1 + d - 1) - servedOn(cut, 'n', DAY_1 + d - 1), 0));
  });

  it('changes nothing before its first day', () => {
    const control = newSim();
    bookAuction(control);
    const cut = newSim();
    bookAuction(cut);
    cut.setWinShareCut(cutInput({ start_date: '2026-12-10' }), NOW);
    const before = AFTER_DAY('2026-12-09');
    control.advanceTo(before);
    cut.advanceTo(before);
    expect(cut.booking('n').days).toEqual(control.booking('n').days);
    expect(cut.winShareCuts()[0].withheld_impressions).toBe(0);
    control.advanceTo(AFTER_DAY('2026-12-10'));
    cut.advanceTo(AFTER_DAY('2026-12-10'));
    expect(cut.booking('n').delivered.impressions).toBeLessThan(control.booking('n').delivered.impressions);
  });
});

describe('win share cut: overlapping cuts', () => {
  const run = (cuts: WinShareCutInput[]) => {
    const sim = newSim();
    bookAuction(sim, 'n', unbounded);
    for (const cut of cuts) sim.setWinShareCut(cut, NOW);
    sim.advanceTo(AFTER_DAY('2026-12-01'));
    return sim;
  };

  it('multiplies the shares cell by cell', () => {
    const two = run([cutInput({ cut_id: 'a', win_share: 0.5 }), cutInput({ cut_id: 'b', win_share: 0.6 })]);
    const one = run([cutInput({ cut_id: 'a', win_share: 0.3 })]);
    expect(Math.abs(servedOn(two, 'n', DAY_1) - servedOn(one, 'n', DAY_1))).toBeLessThanOrEqual(1);
    const twoCells = cellsOn(two, 'n', DAY_1);
    const oneCells = cellsOn(one, 'n', DAY_1);
    for (const [cell, count] of oneCells) expect(Math.abs((twoCells.get(cell) ?? 0) - count)).toBeLessThanOrEqual(2);
  });

  it('accounts each cut its own withheld total, summing to what was lost', () => {
    const control = newSim();
    bookAuction(control, 'n', unbounded);
    control.advanceTo(AFTER_DAY('2026-12-01'));
    const two = run([cutInput({ cut_id: 'a', win_share: 0.5 }), cutInput({ cut_id: 'b', win_share: 0.6 })]);
    const [a, b] = two.winShareCuts();
    expect(a.withheld_impressions + b.withheld_impressions).toBe(servedOn(control, 'n', DAY_1) - servedOn(two, 'n', DAY_1));
    expect(b.withheld_impressions).toBeGreaterThan(0);
  });

  it('does not depend on the order the cuts were set', () => {
    const a = cutInput({ cut_id: 'a', win_share: 0.5 });
    const b = cutInput({ cut_id: 'b', win_share: 0.6, placement_ids: ['leaderboard'] });
    const forward = run([a, b]);
    const backward = run([b, a]);
    expect(backward.state).toEqual(forward.state);
    expect(forward.winShareCuts().map(cut => cut.cut_id)).toEqual(['a', 'b']);
  });
});

describe('win share cut: validation', () => {
  const sim = () => newSim();

  it.each([
    ['win_share 1', { win_share: 1 }, 'win_share'],
    ['negative win_share', { win_share: -0.1 }, 'win_share'],
    ['NaN win_share', { win_share: NaN }, 'win_share'],
    ['string win_share', { win_share: '0.5' as unknown as number }, 'win_share'],
    ['bad start date', { start_date: '2026-13-01' }, 'start_date'],
    ['malformed end date', { end_date: 'tomorrow' }, 'end_date'],
    ['non-string date', { start_date: 20261201 as unknown as string }, 'start_date'],
    ['start after end', { start_date: '2026-12-10', end_date: '2026-12-09' }, 'start_date'],
    ['window before the season', { start_date: '2026-01-01', end_date: '2026-01-10' }, 'season'],
    ['window after the season', { start_date: '2030-01-01', end_date: '2030-01-10' }, 'season'],
    ['unknown placement', { placement_ids: ['leaderboard', 'nowhere'] }, 'nowhere'],
    ['unknown property', { property_ids: ['ghost_site'] }, 'ghost_site'],
    ['unknown region', { region_ids: ['atlantis'] }, 'atlantis'],
    ['empty placement list', { placement_ids: [] }, 'placement_ids'],
    ['non-array region list', { region_ids: 'ca' as unknown as string[] }, 'region_ids'],
    ['uppercase cut_id', { cut_id: 'Outbid' }, 'cut_id'],
    ['empty cut_id', { cut_id: '' }, 'cut_id'],
    ['leading dash cut_id', { cut_id: '-x' }, 'cut_id'],
    ['65-character cut_id', { cut_id: 'a'.repeat(65) }, 'cut_id'],
  ] as Array<[string, Partial<WinShareCutInput>, string]>)('refuses %s', (_label, overrides, part) => {
    expectEngineError(() => sim().setWinShareCut(cutInput(overrides), NOW), 'INVALID_WIN_SHARE_CUT', part);
    expectEngineError(() => validateWinShareCut(trafficFor(ADSERVER_SEASON), cutInput(overrides)), 'INVALID_WIN_SHARE_CUT', part);
  });

  it('accepts a win_share of 0 and a window that runs past the end of the season', () => {
    const s = sim();
    expect(s.setWinShareCut(cutInput({ win_share: 0 }), NOW).win_share).toBe(0);
    expect(s.setWinShareCut(cutInput({ cut_id: 'edge', start_date: '2026-12-30', end_date: '2030-01-01' }), NOW).cut_id).toBe('edge');
  });

  it('refuses a 21st cut', () => {
    const s = sim();
    for (let i = 0; i < 20; i++) s.setWinShareCut(cutInput({ cut_id: `c${String(i).padStart(2, '0')}` }), NOW);
    expect(s.winShareCuts()).toHaveLength(20);
    expectEngineError(() => s.setWinShareCut(cutInput({ cut_id: 'one-too-many' }), NOW), 'INVALID_WIN_SHARE_CUT', '20');
    expect(s.winShareCuts()).toHaveLength(20);
  });

  it('refuses a start before the sandbox day as locked', () => {
    expectEngineError(() => sim().setWinShareCut(cutInput({ start_date: '2026-11-29' }), NOW), 'WIN_SHARE_CUT_LOCKED');
    expect(sim().setWinShareCut(cutInput({ start_date: '2026-11-30' }), NOW).start_date).toBe('2026-11-30');
  });

  it('stores a normalised record that carries no withheld total yet', () => {
    const stored = sim().setWinShareCut({ ...cutInput({ placement_ids: ['leaderboard'] }), extra: 'ignored' } as WinShareCutInput, NOW);
    expect(stored).toEqual({
      cut_id: 'outbid-1', win_share: 0.5, start_date: '2026-12-01', end_date: '2026-12-30',
      placement_ids: ['leaderboard'], withheld_impressions: 0,
    });
  });
});

describe('win share cut: retries and clearing', () => {
  it('treats the same set again as a no-op, even after the clock moved past the start', () => {
    const s = newSim();
    bookAuction(s);
    const first = s.setWinShareCut(cutInput(), NOW);
    const later = AFTER_DAY('2026-12-04');
    s.advanceTo(later);
    const withheld = s.winShareCuts()[0].withheld_impressions;
    expect(withheld).toBeGreaterThan(0);
    const again = s.setWinShareCut(cutInput(), later);
    expect(again).toEqual({ ...first, withheld_impressions: withheld });
    expect(s.winShareCuts()).toHaveLength(1);
    expect(s.winShareCuts()[0].withheld_impressions).toBe(withheld);
  });

  it('refuses the same id with different params as locked', () => {
    const s = newSim();
    s.setWinShareCut(cutInput(), NOW);
    expectEngineError(() => s.setWinShareCut(cutInput({ win_share: 0.4 }), NOW), 'WIN_SHARE_CUT_LOCKED');
    expectEngineError(() => s.setWinShareCut(cutInput({ placement_ids: ['leaderboard'] }), NOW), 'WIN_SHARE_CUT_LOCKED');
    expect(s.winShareCuts()[0].win_share).toBe(0.5);
  });

  it('stores each id list sorted and without duplicates', () => {
    const s = newSim();
    const stored = s.setWinShareCut(cutInput({ placement_ids: ['medium_rectangle', 'leaderboard', 'medium_rectangle'] }), NOW);
    expect(stored.placement_ids).toEqual(['leaderboard', 'medium_rectangle']);
    expect(s.winShareCuts()[0].placement_ids).toEqual(['leaderboard', 'medium_rectangle']);
  });

  it('treats a retry with the ids reordered or repeated as a no-op, even after the clock moved', () => {
    const s = newSim();
    bookAuction(s);
    const first = s.setWinShareCut(cutInput({ placement_ids: ['leaderboard', 'medium_rectangle'] }), NOW);
    s.advanceTo(AFTER_DAY('2026-12-03'));
    const retry = s.setWinShareCut(cutInput({ placement_ids: ['medium_rectangle', 'leaderboard', 'leaderboard'] }), AFTER_DAY('2026-12-03'));
    expect(retry).toEqual(s.winShareCuts()[0]);
    expect(retry.placement_ids).toEqual(first.placement_ids);
    expect(s.winShareCuts()).toHaveLength(1);
  });

  it('still refuses a retry that names different ids', () => {
    const s = newSim();
    s.setWinShareCut(cutInput({ placement_ids: ['leaderboard', 'medium_rectangle'] }), NOW);
    expectEngineError(() => s.setWinShareCut(cutInput({ placement_ids: ['leaderboard'] }), NOW), 'WIN_SHARE_CUT_LOCKED');
  });

  it('removes a cut that has not started and drops the key with the last one', () => {
    const s = newSim();
    s.setWinShareCut(cutInput({ cut_id: 'a' }), NOW);
    s.setWinShareCut(cutInput({ cut_id: 'b' }), NOW);
    expect(s.clearWinShareCuts('a', NOW).map(cut => cut.cut_id)).toEqual(['b']);
    expect(s.clearWinShareCuts('b', NOW)).toEqual([]);
    expect('win_share_cuts' in s.state).toBe(false);
  });

  it('refuses to clear a cut that has started', () => {
    const s = newSim();
    bookAuction(s);
    s.setWinShareCut(cutInput({ start_date: '2026-12-01' }), NOW);
    s.advanceTo(AFTER_DAY('2026-12-01'));
    expectEngineError(() => s.clearWinShareCuts('outbid-1', AFTER_DAY('2026-12-01')), 'WIN_SHARE_CUT_LOCKED');
    expect(s.winShareCuts()).toHaveLength(1);
  });

  it('clears an absent id, or an empty market, without complaint', () => {
    const s = newSim();
    expect(s.clearWinShareCuts('nothing', NOW)).toEqual([]);
    expect(s.clearWinShareCuts(undefined, NOW)).toEqual([]);
    s.setWinShareCut(cutInput({ cut_id: 'a' }), NOW);
    expect(s.clearWinShareCuts('nothing', NOW).map(cut => cut.cut_id)).toEqual(['a']);
  });

  it('clears every cut when no id is given, or refuses all of it if one has started', () => {
    const s = newSim();
    s.setWinShareCut(cutInput({ cut_id: 'a', start_date: '2026-12-01' }), NOW);
    s.setWinShareCut(cutInput({ cut_id: 'b', start_date: '2026-12-20' }), NOW);
    expect(s.clearWinShareCuts(undefined, NOW)).toEqual([]);
    s.setWinShareCut(cutInput({ cut_id: 'a', start_date: '2026-12-01' }), NOW);
    s.setWinShareCut(cutInput({ cut_id: 'b', start_date: '2026-12-20' }), NOW);
    s.advanceTo(AFTER_DAY('2026-12-02'));
    expectEngineError(() => s.clearWinShareCuts(undefined, AFTER_DAY('2026-12-02')), 'WIN_SHARE_CUT_LOCKED');
    expect(s.winShareCuts().map(cut => cut.cut_id)).toEqual(['a', 'b']);
  });

  it('returns copies: editing a returned cut does not touch the market', () => {
    const s = newSim();
    const stored = s.setWinShareCut(cutInput({ placement_ids: ['leaderboard'] }), NOW);
    stored.win_share = 0.9;
    stored.placement_ids!.push('medium_rectangle');
    expect(s.winShareCuts()[0].win_share).toBe(0.5);
    expect(s.winShareCuts()[0].placement_ids).toEqual(['leaderboard']);
  });
});

describe('win share cut: determinism and isolation', () => {
  it('gives the same state, to the impression, for the same seed and calls', () => {
    const run = () => {
      const s = newSim();
      bookAuction(s);
      s.setWinShareCut(cutInput({ cut_id: 'a', win_share: 0.55, placement_ids: ['leaderboard'] }), NOW);
      s.setWinShareCut(cutInput({ cut_id: 'b', win_share: 0.8, region_ids: ['ca'] }), NOW);
      s.advanceTo(AFTER_DAY('2026-12-15'));
      return s.state;
    };
    expect(run()).toEqual(run());
  });

  it('never touches the shared season traffic', () => {
    const traffic = trafficFor(ADSERVER_SEASON);
    const snapshot = (day: number) => JSON.stringify([...traffic.day(day).actual].sort((a, b) => a[0] - b[0]));
    const before = [DAY_1, DAY_1 + 1, DAY_1 + 5].map(snapshot);
    const s = newSim();
    bookAuction(s);
    s.setWinShareCut(cutInput({ win_share: 0.2 }), NOW);
    s.advanceTo(AFTER_DAY('2026-12-08'));
    expect([DAY_1, DAY_1 + 1, DAY_1 + 5].map(snapshot)).toEqual(before);
  });

  it('never changes a forecast or a goal line\'s availability', () => {
    const books = (sim: InventorySimulation) => {
      sim.book({ booking_id: 'g', product_id: 'ros_display_guaranteed', ...FLIGHT, budget: 50_000, impression_goal: 3_000_000 }, NOW);
      bookAuction(sim);
    };
    const control = newSim();
    books(control);
    const cut = newSim();
    books(cut);
    cut.setWinShareCut(cutInput({ win_share: 0.2 }), NOW);

    // What a forecast and a goal line's availability read: dry runs skip auction
    // lines, and the guaranteed line's own days do not depend on them, so an auction
    // line that wins less moves none of it. The cut itself is never read.
    const reads = (sim: InventorySimulation, nowMs: number) => ({
      auction: sim.forecast({ product_id: 'ros_display_auction', ...FLIGHT, budget: 6000, bid_cpm: 3 }, nowMs),
      guaranteed: sim.forecast({ product_id: 'ros_display_guaranteed', ...FLIGHT }, nowMs),
      available: sim.bookingAvailable('g', nowMs),
    });
    // Before any day has run, mid flight, and after the cut's first week.
    for (const nowMs of [NOW, AFTER_DAY('2026-12-03'), AFTER_DAY('2026-12-10')]) {
      expect(reads(cut, nowMs)).toEqual(reads(control, nowMs));
    }
    expect(cut.booking('n').delivered.impressions).toBeLessThan(control.booking('n').delivered.impressions);
    expect(cut.winShareCuts()[0].withheld_impressions).toBeGreaterThan(0);
  });
});

describe('win share cut: simulation truth', () => {
  it('reports each cut with its withheld impressions, as copies', () => {
    const s = newSim();
    bookAuction(s);
    s.setWinShareCut(cutInput({ placement_ids: ['leaderboard'] }), NOW);
    s.advanceTo(AFTER_DAY('2026-12-03'));
    const truth = simulationTruth(s);
    expect(truth.win_share_cuts).toEqual(s.winShareCuts());
    expect(truth.win_share_cuts![0].withheld_impressions).toBeGreaterThan(0);
    truth.win_share_cuts![0].win_share = 0.99;
    expect(s.winShareCuts()[0].win_share).toBe(0.5);
  });

  it('omits the key when no cut exists', () => {
    const s = newSim();
    bookAuction(s);
    s.advanceTo(AFTER_DAY('2026-12-03'));
    expect('win_share_cuts' in simulationTruth(s)).toBe(false);
    s.setWinShareCut(cutInput({ start_date: '2026-12-20' }), AFTER_DAY('2026-12-03'));
    s.clearWinShareCuts('outbid-1', AFTER_DAY('2026-12-03'));
    expect('win_share_cuts' in simulationTruth(s)).toBe(false);
  });
});
