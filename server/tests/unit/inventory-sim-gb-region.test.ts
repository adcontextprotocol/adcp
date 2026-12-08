/**
 * The GB region of the hosted ad server season. The engine tests below prove
 * the US and Canada cells are bit-identical with and without `gb`;
 * the tenant tests drive a GB-targeted buy end to end. Cell indices shift
 * when a region is added, so every comparison is keyed by slot, never by
 * index.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import http from 'node:http';

process.env.PUBLIC_TEST_AGENT_TOKEN = 'inventory-gb-region-test-public-token';

import { stopSessionCleanup } from '../../src/training-agent/state.js';
import { setSandboxWallClockForTesting } from '../../src/training-agent/account-sandbox.js';
import { seasonFingerprint } from '../../src/training-agent/inventory-sim/season-file.js';
import { placeSystem, placeType } from '../../src/training-agent/inventory-sim/targeting.js';
import {
  ADSERVER_SEASON,
  InventorySimulation,
  trafficFor,
  type BookingDay,
  type CellSlot,
  type SeasonSeed,
  type SeasonTraffic,
} from '../../src/training-agent/inventory-sim/engine/index.js';

const at = (iso: string) => Date.parse(iso);
const DAY_MS = 24 * 60 * 60 * 1000;

const withoutGb: SeasonSeed = { ...ADSERVER_SEASON, regions: ADSERVER_SEASON.regions.filter(region => region.region_id !== 'gb') };

const slotKey = (slot: CellSlot) =>
  `${slot.region_id}/${slot.property_id}/${slot.placement_id}/${slot.profile_id}/${slot.installment_id ?? ''}`;

/** Slot key to cell index. */
function indexBySlot(traffic: SeasonTraffic): Map<string, number> {
  const index = new Map<string, number>();
  for (const slot of traffic.slots) index.set(slotKey(slot), slot.index);
  return index;
}

/** A booking day's cells as slot key to impressions. */
function cellsBySlot(traffic: SeasonTraffic, day: BookingDay): Map<string, number> {
  return new Map(day.cells.map(([cell, impressions]) => [slotKey(traffic.slots[cell]), impressions]));
}

describe('the GB region on the ad server season', () => {
  it('moves the season fingerprint and ships the GB seed id', () => {
    expect(ADSERVER_SEASON.seed_id).toBe('adserver-2027-lead-time-gb');
    expect(ADSERVER_SEASON.regions.map(region => region.region_id)).toEqual(['us_northeast', 'us_south', 'us_west', 'ca', 'gb']);
    expect(ADSERVER_SEASON.regions.at(-1)).toMatchObject({ region_id: 'gb', country: 'GB', share: 0.25 });
    expect(seasonFingerprint(ADSERVER_SEASON)).not.toBe(seasonFingerprint(withoutGb));
  });

  describe('leaves the US and Canada cells bit-identical', () => {
    const full = trafficFor(ADSERVER_SEASON);
    const base = trafficFor(withoutGb);
    const fullIndex = indexBySlot(full);
    const baseIndex = indexBySlot(base);
    const nonGb = [...fullIndex].filter(([key]) => !key.startsWith('gb/'));

    it('has the non-GB cells plus a block of GB cells, and nothing else', () => {
      const gbKeys = [...fullIndex.keys()].filter(key => key.startsWith('gb/'));
      expect(gbKeys.length).toBeGreaterThan(0);
      expect(nonGb).toHaveLength(baseIndex.size);
      expect(new Set(nonGb.map(([key]) => key))).toEqual(new Set(baseIndex.keys()));
      expect(fullIndex.size).toBe(baseIndex.size + gbKeys.length);
      expect(full.calendar.days).toBe(base.calendar.days);
    });

    it('draws the same expected and actual impressions on every cell and day', () => {
      const days = full.calendar.days;
      let compared = 0;
      for (let day = 0; day < days; day += 1) {
        const fullDay = full.day(day);
        const baseDay = base.day(day);
        let nonGbEntries = 0;
        for (const [key, fullCell] of nonGb) {
          const baseCell = baseIndex.get(key)!;
          if (fullDay.expected.get(fullCell) !== baseDay.expected.get(baseCell)) {
            expect.fail(`expected differs on ${key} day ${day}: ${fullDay.expected.get(fullCell)} vs ${baseDay.expected.get(baseCell)}`);
          }
          if (fullDay.actual.get(fullCell) !== baseDay.actual.get(baseCell)) {
            expect.fail(`actual differs on ${key} day ${day}: ${fullDay.actual.get(fullCell)} vs ${baseDay.actual.get(baseCell)}`);
          }
          if (fullDay.expected.has(fullCell)) nonGbEntries += 1;
          compared += 1;
        }
        // No non-GB cell appears or disappears: the base day holds exactly the entries the full day holds outside GB.
        expect(baseDay.expected.size).toBe(nonGbEntries);
      }
      expect(compared).toBe(days * nonGb.length);
    });

    it('reads the same forecast on every cell and day, as known on several days', () => {
      const days = full.calendar.days;
      let nonZero = 0;
      for (let day = 0; day < days; day += 1) {
        const asOfDays = [...new Set([0, 1, Math.max(0, day - 60), Math.max(0, day - 14), Math.max(0, day - 1), day, Math.min(days - 1, day + 3)])];
        for (const [key, fullCell] of nonGb) {
          const baseCell = baseIndex.get(key)!;
          for (const asOf of asOfDays) {
            const a = full.forecastValue(day, fullCell, asOf);
            const b = base.forecastValue(day, baseCell, asOf);
            if (a !== b) expect.fail(`forecastValue differs on ${key} day ${day} as of ${asOf}: ${a} vs ${b}`);
            if (a > 0) nonZero += 1;
          }
        }
      }
      expect(nonZero).toBeGreaterThan(0);
    });

    it('draws the same rates, floors and publisher parameters on every cell', () => {
      const days = full.calendar.days;
      for (let day = 0; day < days; day += 7) {
        for (const [key, fullCell] of nonGb) {
          const baseCell = baseIndex.get(key)!;
          expect(full.rates(day, fullCell), `${key} day ${day}`).toEqual(base.rates(day, baseCell));
        }
      }
      for (const [key, fullCell] of nonGb) {
        const baseCell = baseIndex.get(key)!;
        expect(full.expectedRates(fullCell), key).toEqual(base.expectedRates(baseCell));
        expect(full.floorOf(fullCell), key).toBe(base.floorOf(baseCell));
        expect(full.publisherOf(fullCell), key).toBe(base.publisherOf(baseCell));
        expect(full.publisherScale(fullCell), key).toBe(base.publisherScale(baseCell));
        expect(full.cellSigma(40, fullCell), key).toBe(base.cellSigma(40, baseCell));
        expect(full.spikeTailSpread(300, fullCell, 200), key).toBe(base.spikeTailSpread(300, baseCell, 200));
      }
    });
  });

  describe('delivers and forecasts identically for US and Canada targeting', () => {
    const now = at('2026-11-10T12:00:00Z');
    const flight = { flight_start_ms: at('2026-12-01T00:00:00Z'), flight_end_ms: at('2026-12-31T00:00:00Z') };
    const later = at('2027-01-05T12:00:00Z');
    const script = [
      { booking_id: 'guaranteed', product_id: 'ros_display_guaranteed', targeting: { region_ids: ['us_west', 'us_south'] }, budget: 40_000, impression_goal: 2_000_000 },
      { booking_id: 'auction', product_id: 'ros_display_auction', targeting: { region_ids: ['us_northeast', 'ca'] }, budget: 1_000_000, bid_cpm: 10 },
      { booking_id: 'segment', product_id: 'sports_fans_display_guaranteed', targeting: { region_ids: ['ca', 'us_west'] }, budget: 10_000, impression_goal: 400_000 },
    ];
    const runScript = (seed: SeasonSeed) => {
      const sim = InventorySimulation.create(seed, now);
      for (const booking of script) sim.book({ ...booking, ...flight }, now);
      sim.advanceTo(later);
      return sim;
    };
    const full = runScript(ADSERVER_SEASON);
    const base = runScript(withoutGb);

    it('delivers the same impressions per package per day, cell by cell', () => {
      let servedDays = 0;
      for (const { booking_id } of script) {
        const a = full.booking(booking_id);
        const b = base.booking(booking_id);
        expect(a.days.length, booking_id).toBe(b.days.length);
        expect(a.delivered, booking_id).toEqual(b.delivered);
        for (const [position, day] of a.days.entries()) {
          const other = b.days[position];
          expect(day.date).toBe(other.date);
          expect(day.impressions, `${booking_id} ${day.date}`).toBe(other.impressions);
          expect(day.spend, `${booking_id} ${day.date}`).toBe(other.spend);
          expect(day.clicks, `${booking_id} ${day.date}`).toBe(other.clicks);
          expect(day.viewable_impressions, `${booking_id} ${day.date}`).toBe(other.viewable_impressions);
          expect(day.completed_views, `${booking_id} ${day.date}`).toBe(other.completed_views);
          expect(day.conversions, `${booking_id} ${day.date}`).toBe(other.conversions);
          expect(day.target, `${booking_id} ${day.date}`).toBe(other.target);
          expect(cellsBySlot(full.traffic, day), `${booking_id} ${day.date}`).toEqual(cellsBySlot(base.traffic, other));
          if (day.impressions > 0) servedDays += 1;
        }
        const reportA = full.delivery(booking_id, later);
        const reportB = base.delivery(booking_id, later);
        expect(reportA.totals, booking_id).toEqual(reportB.totals);
        expect(reportA.expected_impressions, booking_id).toBe(reportB.expected_impressions);
      }
      expect(servedDays).toBeGreaterThan(30);
      for (const { booking_id } of script) expect(full.booking(booking_id).delivered.impressions).toBeGreaterThan(0);
    });

    it('serves no booking in a GB cell', () => {
      for (const { booking_id } of script) {
        for (const day of full.booking(booking_id).days) {
          for (const key of cellsBySlot(full.traffic, day).keys()) expect(key.startsWith('gb/'), `${booking_id} ${day.date} ${key}`).toBe(false);
        }
      }
    });

    it('applies win share cuts on US and Canada cells identically', () => {
      const cuts = [
        { cut_id: 'a-regions', win_share: 0.5, start_date: '2026-12-05', end_date: '2026-12-20', region_ids: ['us_northeast', 'ca'] },
        { cut_id: 'b-placement', win_share: 0.7, start_date: '2026-12-10', end_date: '2026-12-25', placement_ids: ['leaderboard', 'medium_rectangle'] },
        { cut_id: 'c-all', win_share: 0.9, start_date: '2026-12-15', end_date: '2026-12-31' },
      ];
      const runWithCuts = (seed: SeasonSeed) => {
        const sim = InventorySimulation.create(seed, now);
        for (const cut of cuts) sim.setWinShareCut(cut, now);
        for (const booking of script) sim.book({ ...booking, ...flight }, now);
        sim.advanceTo(later);
        return sim;
      };
      const cutFull = runWithCuts(ADSERVER_SEASON);
      const cutBase = runWithCuts(withoutGb);
      const uncut = runScript(ADSERVER_SEASON);
      for (const { booking_id } of script) {
        const a = cutFull.booking(booking_id);
        const b = cutBase.booking(booking_id);
        expect(a.delivered, booking_id).toEqual(b.delivered);
        expect(a.days.length, booking_id).toBe(b.days.length);
        for (const [position, day] of a.days.entries()) {
          const other = b.days[position];
          expect(day.impressions, `${booking_id} ${day.date}`).toBe(other.impressions);
          expect(day.spend, `${booking_id} ${day.date}`).toBe(other.spend);
          expect(cellsBySlot(cutFull.traffic, day), `${booking_id} ${day.date}`).toEqual(cellsBySlot(cutBase.traffic, other));
        }
      }
      expect(cutFull.winShareCuts()).toEqual(cutBase.winShareCuts());
      for (const cut of cutFull.winShareCuts()) expect(cut.withheld_impressions, cut.cut_id).toBeGreaterThan(0);
      expect(cutFull.booking('auction').delivered.impressions).toBeLessThan(uncut.booking('auction').delivered.impressions);
    });

    it('applies conversion cuts and reporting gaps to US and Canada lines identically', () => {
      const bothTypes: Array<'guaranteed' | 'non_guaranteed'> = ['guaranteed', 'non_guaranteed'];
      const cut = { cut_id: 'landing-1', conversion_factor: 0.3, start_date: '2026-12-05', end_date: '2026-12-25', delivery_types: bothTypes };
      const gap = { gap_id: 'outage-1', start_date: '2026-12-10', end_date: '2026-12-14', delivery_types: bothTypes };
      const runFaulted = (seed: SeasonSeed) => {
        const sim = InventorySimulation.create(seed, now);
        sim.setConversionCut(cut, now);
        sim.setReportingGap(gap, now);
        for (const booking of script) sim.book({ ...booking, ...flight }, now);
        sim.advanceTo(later);
        return sim;
      };
      const faultedFull = runFaulted(ADSERVER_SEASON);
      const faultedBase = runFaulted(withoutGb);
      const reads = ['2026-12-09', '2026-12-12', '2026-12-15', '2026-12-31', '2027-01-05'].map(date => at(`${date}T12:00:00Z`));
      const view = (sim: InventorySimulation, report: ReturnType<InventorySimulation['delivery']>) => ({
        totals: report.totals,
        reported_through_day: report.reported_through_day,
        expected_impressions: report.expected_impressions,
        days: report.days.map(({ cells: _cells, ...metrics }) => metrics),
        cells: report.days.map(day => cellsBySlot(sim.traffic, day)),
      });
      let heldReads = 0;
      let conversionsCut = 0;
      for (const { booking_id } of script) {
        const control = runScript(ADSERVER_SEASON);
        for (const read of reads) {
          const a = view(faultedFull, faultedFull.delivery(booking_id, read));
          const b = view(faultedBase, faultedBase.delivery(booking_id, read));
          expect(a, `${booking_id} read ${new Date(read).toISOString()}`).toEqual(b);
          if (a.days.length < view(control, control.delivery(booking_id, read)).days.length) heldReads += 1;
        }
        const withCut = faultedFull.booking(booking_id).delivered.conversions;
        conversionsCut += control.booking(booking_id).delivered.conversions - withCut;
        expect(withCut, booking_id).toBe(faultedBase.booking(booking_id).delivered.conversions);
        expect(faultedFull.booking(booking_id).delivered.impressions, booking_id).toBe(control.booking(booking_id).delivered.impressions);
      }
      expect(heldReads).toBeGreaterThan(0);
      expect(conversionsCut).toBeGreaterThan(0);
      expect(faultedFull.conversionCuts()).toEqual(faultedBase.conversionCuts());
      for (const stored of faultedFull.conversionCuts()) expect(stored.lost_conversions, stored.cut_id).toBeGreaterThan(0);
      expect(faultedFull.reportingGaps()).toEqual(faultedBase.reportingGaps());
    });

    it('forecasts the same for the same US and Canada targeting', () => {
      const queries = [
        { product_id: 'ros_display_guaranteed', targeting: { region_ids: ['us_west', 'us_south', 'us_northeast'] } },
        { product_id: 'ros_display_guaranteed', targeting: { region_ids: ['ca'] } },
        { product_id: 'ros_display_auction', targeting: { region_ids: ['us_northeast', 'ca'] }, bid_cpm: 3.5 },
        { product_id: 'sports_hero_guaranteed', targeting: { region_ids: ['us_south', 'ca'] } },
        { product_id: 'preroll_auction', targeting: { region_ids: ['us_west'] }, bid_cpm: 3.5 },
      ];
      for (const query of queries) {
        const forecastFlight = { flight_start_ms: at('2027-01-10T00:00:00Z'), flight_end_ms: at('2027-02-09T00:00:00Z') };
        const a = full.forecast({ ...query, ...forecastFlight }, later);
        const b = base.forecast({ ...query, ...forecastFlight }, later);
        expect(a.capacity, query.product_id).toBeGreaterThan(0);
        expect(a, `${query.product_id} ${query.targeting.region_ids.join(',')}`).toEqual(b);
      }
    });

    it('documents the one exception: an untargeted forecast includes GB', () => {
      const query = { product_id: 'ros_display_auction', bid_cpm: 3.5, flight_start_ms: at('2027-01-10T00:00:00Z'), flight_end_ms: at('2027-02-09T00:00:00Z') };
      const a = full.forecast(query, later);
      const b = base.forecast(query, later);
      expect(a.capacity).toBeGreaterThan(b.capacity);
      expect(a.impressions).toBeGreaterThan(b.impressions);
    });
  });

  describe('forecasts GB on its own', () => {
    it('has positive capacity and availability for GB-only targeting', () => {
      const now = at('2026-11-10T12:00:00Z');
      const sim = InventorySimulation.create(ADSERVER_SEASON, now);
      const flight = { flight_start_ms: at('2027-01-10T00:00:00Z'), flight_end_ms: at('2027-02-09T00:00:00Z') };
      for (const product_id of ['ros_display_guaranteed', 'ros_display_auction']) {
        const result = sim.forecast({ product_id, targeting: { region_ids: ['gb'] }, ...flight, ...(product_id.endsWith('auction') ? { bid_cpm: 3.5 } : {}) }, now);
        expect(result.capacity, product_id).toBeGreaterThan(0);
        expect(result.available, product_id).toBeGreaterThan(0);
        expect(result.impressions, product_id).toBeGreaterThan(0);
      }
    });
  });
});

type Structured = Record<string, any>;

describe('the GB region over the ad server tenant', () => {
  const WALL_CLOCK = '2026-11-20T09:00:00Z';
  const TOKEN = 'demo-gb-region-v1';
  const tenant = 'inventory-adserver';
  const ACCOUNT = { brand: { domain: 'inventory-buyer.example' }, operator: 'inventory-buyer.example', sandbox: true };
  const BRAND = { domain: 'inventory-buyer.example' };
  const start = new Date(Date.parse(WALL_CLOCK.slice(0, 10)) + 2 * DAY_MS);
  const end = new Date(start.getTime() + 30 * DAY_MS);
  const day = (date: Date) => date.toISOString().slice(0, 10);
  const filters = { start_date: day(start), end_date: day(new Date(end.getTime() - DAY_MS)) };
  const system = placeSystem();
  const gbPlace = (values: string[], country = 'GB') => ({ country, system, place_type: placeType(system), values });

  let server: http.Server;
  let baseUrl: string;
  let rpcId = 0;

  const call = async (name: string, args: Record<string, unknown>, token = TOKEN): Promise<Structured> => {
    rpcId += 1;
    const response = await fetch(`${baseUrl}/${tenant}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name, arguments: args } }),
    });
    const envelope = await response.json() as Record<string, any>;
    return (envelope.result?.structuredContent ?? { __envelope: envelope }) as Structured;
  };
  const failure = (result: Structured) => (result.adcp_error ?? result.errors?.[0] ?? result) as Structured;
  const products = (extra: Record<string, unknown> = {}, token = TOKEN) =>
    call('get_products', { buying_mode: 'wholesale', account: ACCOUNT, brand: BRAND, filters, ...extra }, token);
  const book = (key: string, productId: string, overlay: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}, token = TOKEN) =>
    call('create_media_buy', {
      idempotency_key: `inventory-gb-${key}`,
      account: ACCOUNT,
      brand: BRAND,
      start_time: start.toISOString(),
      end_time: end.toISOString(),
      packages: [{
        product_id: productId, pricing_option_id: `${productId}_cpm`, budget: 2000, impressions: 100_000,
        ...(overlay && { targeting_overlay: overlay }), ...extra,
      }],
    }, token);
  const controller = (scenario: string, params: Record<string, unknown>, token = TOKEN) =>
    call('comply_test_controller', { scenario, account: ACCOUNT, params }, token);

  beforeAll(async () => {
    const { createTrainingAgentRouter } = await import('../../src/training-agent/index.js');
    const app = express();
    app.use(express.json({ limit: '5mb' }));
    app.use('/api/training-agent', createTrainingAgentRouter({ disableRateLimit: true }));
    server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    baseUrl = `http://127.0.0.1:${address.port}/api/training-agent`;
    const offset = Date.parse(WALL_CLOCK) - Date.now();
    setSandboxWallClockForTesting(() => Date.now() + offset);
    const synced = await call('sync_accounts', {
      idempotency_key: `inventory-gb-provision-${TOKEN}`,
      accounts: [{ ...ACCOUNT, billing: 'operator' }],
    });
    if (synced.adcp_error || synced.__envelope) throw new Error(`sync_accounts failed: ${JSON.stringify(synced).slice(0, 500)}`);
  }, 90_000);

  afterAll(async () => {
    setSandboxWallClockForTesting();
    stopSessionCleanup();
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it('offers ad server products for GB, with a forecast and GB in the place support', async () => {
    const offered = await products({ targeting_overlay: { geo_countries: ['GB'] } });
    expect(offered.adcp_error ?? offered.__envelope).toBeUndefined();
    const ids = offered.products.map((product: Structured) => product.product_id);
    expect(ids).toEqual(expect.arrayContaining(['ros_display_guaranteed', 'ros_display_auction']));
    for (const product of offered.products) {
      expect(product.forecast.points[0].metrics.impressions.mid, product.product_id).toBeGreaterThan(0);
    }
    const guaranteed = offered.products.find((product: Structured) => product.product_id === 'ros_display_guaranteed');
    expect(guaranteed.overlay_support.geo_places.systems[system].countries.GB).toEqual([placeType(system)]);
    expect(guaranteed.overlay_support.geo_countries).toBe(true);
    expect(guaranteed.pricing_options.length).toBeGreaterThan(0);
    for (const option of guaranteed.pricing_options) expect(option.currency).toBe('USD');
  });

  it('offers GB-eligible products for the legacy filters.countries', async () => {
    const legacy = await products({ filters: { ...filters, countries: ['GB'] } });
    expect(legacy.adcp_error ?? legacy.__envelope).toBeUndefined();
    const modern = await products({ targeting_overlay: { geo_countries: ['GB'] } });
    expect(legacy.products.length).toBeGreaterThan(0);
    expect(legacy.products.map((product: Structured) => product.product_id).sort())
      .toEqual(modern.products.map((product: Structured) => product.product_id).sort());
    const untargeted = await products();
    const mid = (result: Structured, productId: string) =>
      result.products.find((product: Structured) => product.product_id === productId).forecast.points[0].metrics.impressions.mid as number;
    expect(mid(legacy, 'ros_display_auction')).toBe(mid(modern, 'ros_display_auction'));
    expect(mid(legacy, 'ros_display_auction')).toBeLessThan(mid(untargeted, 'ros_display_auction'));
  });

  it('forecasts a GB-only overlay below the untargeted forecast, and above zero', async () => {
    const targeted = await products({ targeting_overlay: { geo_countries: ['GB'] } });
    const untargeted = await products();
    const mid = (result: Structured, productId: string) =>
      result.products.find((product: Structured) => product.product_id === productId).forecast.points[0].metrics.impressions.mid as number;
    for (const productId of ['ros_display_guaranteed', 'ros_display_auction']) {
      expect(mid(targeted, productId), productId).toBeGreaterThan(0);
      expect(mid(targeted, productId), productId).toBeLessThan(mid(untargeted, productId));
    }
    const viaPlaces = await products({ targeting_overlay: { geo_places: [gbPlace(['gb'])] } });
    expect(mid(viaPlaces, 'ros_display_auction')).toBe(mid(targeted, 'ros_display_auction'));
  });

  it('books a GB place package and refuses a US place under GB', async () => {
    const accepted = await book('place-000000001', 'ros_display_guaranteed', { geo_places: [gbPlace(['gb'])] });
    expect(accepted.adcp_error ?? accepted.__envelope ?? accepted.errors).toBeUndefined();
    expect(accepted.packages[0].targeting_overlay.geo_places).toEqual([{ ...gbPlace(['gb']), system_version: '1' }]);

    const wrongCountry = await book('place-000000002', 'ros_display_guaranteed', { geo_places: [gbPlace(['us_west'])] });
    expect(failure(wrongCountry).code).toBe('INVALID_REQUEST');
    expect(failure(wrongCountry).message).toContain('Place us_west is in US, not GB');
  });

  it('refuses a country with no inventory', async () => {
    const created = await book('fr-0000000000001', 'ros_display_guaranteed', { geo_countries: ['FR'] });
    expect(failure(created).code).toBe('PRODUCT_UNAVAILABLE');
    const offered = await products({ targeting_overlay: { geo_countries: ['FR'] } });
    expect(offered.products).toEqual([]);
  });

  it('resolves GB places and declares GB in the place system countries', async () => {
    const resolver = `${baseUrl}/${tenant}/geo-places`;
    const byQuery = await (await fetch(`${resolver}?q=united&country=GB`)).json() as Structured;
    expect(byQuery.matches).toEqual([expect.objectContaining({ value: 'gb', country: 'GB', place_type: placeType(system), label: 'United Kingdom' })]);
    const byValue = await (await fetch(`${resolver}?value=gb&country=GB`)).json() as Structured;
    expect(byValue.matches.map((match: Structured) => match.value)).toEqual(['gb']);
    const wrongCountry = await (await fetch(`${resolver}?value=gb&country=US`)).json() as Structured;
    expect(wrongCountry.matches).toEqual([]);

    const capabilities = await call('get_adcp_capabilities', {});
    expect(capabilities.media_buy.execution.targeting.geo_places[system].countries.GB).toEqual([placeType(system)]);
  });

  it('delivers a GB-targeted auction line from GB cells only, and reports GB in the world', async () => {
    const created = await book('auction-0000000001', 'ros_display_auction', { geo_countries: ['GB'] }, { budget: 1_000_000, bid_price: 10, impressions: undefined });
    expect(created.adcp_error ?? created.__envelope ?? created.errors).toBeUndefined();
    expect(created.packages[0].targeting_overlay).toEqual({ geo_countries: ['GB'] });

    const advanced = await controller('sandbox_clock', { operation: 'advance_time', to: new Date(end.getTime() + DAY_MS).toISOString() });
    expect(advanced.success, JSON.stringify(advanced).slice(0, 400)).toBe(true);

    const delivery = await call('get_media_buy_delivery', { account: ACCOUNT, media_buy_ids: [created.media_buy_id] });
    expect(delivery.media_buy_deliveries[0].totals.impressions).toBeGreaterThan(0);

    const truth = await controller('simulation_truth', { media_buy_ids: [created.media_buy_id] });
    expect(truth.success, JSON.stringify(truth).slice(0, 400)).toBe(true);
    expect(truth.packages).toHaveLength(1);
    const cells = truth.packages[0].cells as Structured[];
    expect(cells.length).toBeGreaterThan(0);
    for (const cell of cells) expect(cell.region_id).toBe('gb');
    expect(cells.reduce((sum, cell) => sum + cell.impressions, 0)).toBeGreaterThan(0);
    expect(truth.world.regions).toContainEqual(expect.objectContaining({ region_id: 'gb', country: 'GB', share: 0.25 }));
  });
});
