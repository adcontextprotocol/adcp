/**
 * Sandbox readout of what the simulated world actually did: the seed's
 * regions, profiles and segments, each booking's delivery by cell, and
 * optionally the day-by-day actual traffic. It reads only processed days
 * and never forecasts, so it reveals nothing about days still to come.
 */
import type { InventorySimulation } from './simulation.js';
import { seasonHasBidLandscape } from './bid-landscape.js';
import { conversionFactorOn } from './conversion-cut.js';
import { bookingDeliveryType } from './faults.js';
import type { AuctionDay, Booking, BookingKind, BookingStatus, BookingTargeting, CellRates, ClearingPriceShift, ConversionCut, DeliveryMetrics, ReportingGap, WinShareCut } from './types.js';

export interface SimulationTruthOptions {
  /** Only these bookings. Default: all of them. */
  bookingIds?: string[];
  /** Season day window `[startDay, endDay)` of actual impressions per cell. */
  dailyActuals?: { startDay: number; endDay: number };
  /** Season day window `[startDay, endDay)` of each auction booking's daily auction record. */
  auctionDays?: { startDay: number; endDay: number };
}

/** One auction booking's day against the bid landscape. `won` is the auction win before any win share cut. */
export interface TruthAuctionDay extends AuctionDay {
  date: string;
}

/** A placement's competing clearing prices as the simulation draws them. */
export interface TruthBidLandscape {
  placement_id: string;
  distribution: 'lognormal';
  median_cpm: number;
  sigma: number;
  daily_sigma: number;
  floor_cpm: number;
}

export interface TruthCell {
  region_id: string;
  property_id: string;
  placement_id: string;
  profile_id: string;
  installment_id?: string;
  impressions: number;
  /** Unrounded sums over the days served of count × that day's rate. */
  clicks: number;
  viewable_impressions: number;
  completed_views: number;
  conversions: number;
  /** The rates the cell is drawn around. */
  rates: CellRates;
  /** Rates the booking actually saw: viewability, click and completion are
   * impression-weighted; conversion is conversions over clicks. */
  delivered_rates: CellRates;
}

export interface TruthBooking {
  booking_id: string;
  product_id: string;
  kind: BookingKind;
  status: BookingStatus;
  impression_goal?: number;
  cpm: number;
  targeting: BookingTargeting;
  /** Delivery reported so far, days still inside the reporting lag and days a reporting gap holds back included: the cells' served delivery plus `simulated`. */
  delivered: DeliveryMetrics;
  /** Delivery the host injected on the booking. It is part of `delivered` but
   * has no cell. Absent when nothing was injected. */
  simulated?: DeliveryMetrics;
  /** Served days only. */
  cells: TruthCell[];
  /** Per served day inside the requested window, oldest first. Only on an auction booking of a market with a bid landscape, and only when the window is asked for. */
  auction_days?: TruthAuctionDay[];
}

export interface SimulationTruth {
  seed_id: string;
  processed_through_day: number;
  world: {
    regions: Array<{ region_id: string; country: string; share: number }>;
    audience_profiles: Array<{ profile_id: string; share: number; rate_multipliers: Partial<CellRates> }>;
    segments: Array<{ segment_id: string; profile_ids: string[] }>;
  };
  bookings: TruthBooking[];
  /** The market's win share cuts with what each has withheld. Absent when there are none. */
  win_share_cuts?: WinShareCut[];
  /** The market's conversion cuts with what each has removed. Absent when there are none. */
  conversion_cuts?: ConversionCut[];
  /** The market's reporting gaps. Absent when there are none. */
  reporting_gaps?: ReportingGap[];
  /** The competing clearing prices of each placement that has a bid landscape, in season order. Absent when no placement has one. */
  bid_landscape?: TruthBidLandscape[];
  /** The market's clearing price shifts with what each has cost the auction lines. Absent when there are none. */
  clearing_price_shifts?: ClearingPriceShift[];
  dailyActuals?: {
    cell_index: Array<{
      cell_id: number;
      region_id: string;
      property_id: string;
      placement_id: string;
      profile_id: string;
      installment_id?: string;
    }>;
    cell_daily_actuals: Array<{ date: string; actuals: Array<[number, number]> }>;
  };
}

interface CellSums {
  impressions: number;
  clicks: number;
  viewable: number;
  completed: number;
  conversions: number;
}

/** Whether any cell a booking can serve on belongs to a placement with a bid landscape: the only bookings that have auction days to report. */
function hasLandscapeCell(traffic: InventorySimulation['traffic'], booking: Pick<Booking, 'product_id' | 'targeting'>): boolean {
  return traffic
    .eligibleCells(booking.product_id, booking.targeting)
    .some(cell => traffic.placements.get(traffic.placementOf(cell))?.bid_landscape !== undefined);
}

export function simulationTruth(sim: InventorySimulation, options: SimulationTruthOptions = {}): SimulationTruth {
  const { traffic, state } = sim;
  const slotLabels = (cell: number) => {
    const { region_id, property_id, placement_id, profile_id, installment_id } = traffic.slots[cell];
    return { region_id, property_id, placement_id, profile_id, ...(installment_id !== undefined && { installment_id }) };
  };

  // A cut covering a day that has run can be neither added (a window opening before the
  // sandbox day is refused) nor removed (a started cut is locked), so the cuts held now are
  // the cuts that shaped every day already run.
  const conversionCuts = state.conversion_cuts ?? [];
  const auctionWindow = options.auctionDays && seasonHasBidLandscape(sim.seed)
    ? {
        first: Math.max(0, options.auctionDays.startDay),
        last: Math.min(options.auctionDays.endDay, state.processed_through_day, traffic.calendar.days),
      }
    : undefined;
  const wanted = options.bookingIds ? new Set(options.bookingIds) : undefined;
  const bookings: TruthBooking[] = state.bookings
    .filter(booking => !wanted || wanted.has(booking.booking_id))
    .map(booking => {
      const sums = new Map<number, CellSums>();
      const deliveryType = bookingDeliveryType(booking);
      let simulated: DeliveryMetrics | undefined;
      for (const day of booking.days) {
        if (day.simulated) {
          simulated ??= { impressions: 0, spend: 0, clicks: 0, viewable_impressions: 0, completed_views: 0, conversions: 0 };
          simulated.impressions += day.impressions;
          simulated.spend = Math.round((simulated.spend + day.spend) * 100) / 100;
          simulated.clicks += day.clicks;
          simulated.viewable_impressions += day.viewable_impressions;
          simulated.completed_views += day.completed_views;
          simulated.conversions += day.conversions;
          continue;
        }
        const conversionFactor = conversionCuts.length > 0 ? conversionFactorOn(traffic, conversionCuts, day.day, deliveryType) : 1;
        for (const [cell, count] of day.cells) {
          if (count <= 0) continue;
          const rates = traffic.rates(day.day, cell);
          const sum = sums.get(cell) ?? { impressions: 0, clicks: 0, viewable: 0, completed: 0, conversions: 0 };
          sum.impressions += count;
          sum.clicks += count * rates.click_rate;
          sum.viewable += count * rates.viewability;
          sum.completed += count * rates.completion_rate;
          const conversions = count * rates.click_rate * rates.conversion_rate;
          sum.conversions += conversionCuts.length > 0 ? conversions * conversionFactor : conversions;
          sums.set(cell, sum);
        }
      }
      const cells: TruthCell[] = [...sums]
        .filter(([, sum]) => sum.impressions > 0)
        .sort((a, b) => a[0] - b[0])
        .map(([cell, sum]) => ({
          ...slotLabels(cell),
          impressions: sum.impressions,
          clicks: sum.clicks,
          viewable_impressions: sum.viewable,
          completed_views: sum.completed,
          conversions: sum.conversions,
          rates: traffic.expectedRates(cell),
          delivered_rates: {
            viewability: sum.viewable / sum.impressions,
            click_rate: sum.clicks / sum.impressions,
            completion_rate: sum.completed / sum.impressions,
            conversion_rate: sum.clicks > 0 ? sum.conversions / sum.clicks : 0,
          },
        }));
      return {
        booking_id: booking.booking_id,
        product_id: booking.product_id,
        kind: booking.kind,
        status: booking.status,
        ...(booking.impression_goal !== undefined && { impression_goal: booking.impression_goal }),
        cpm: booking.cpm,
        targeting: structuredClone(booking.targeting),
        delivered: { ...booking.delivered },
        ...(simulated && { simulated }),
        cells,
        ...(auctionWindow && booking.kind === 'auction' && hasLandscapeCell(traffic, booking) && {
          auction_days: booking.days
            .filter(day => day.auction !== undefined && day.day >= auctionWindow.first && day.day < auctionWindow.last)
            .map(({ date, auction }) => {
              const { bid_cpm, median_cpm_realised, win_rate, remaining, won, limited_by } = auction!;
              return { date, bid_cpm, median_cpm_realised, win_rate, remaining, won, limited_by };
            }),
        }),
      };
    });

  const truth: SimulationTruth = {
    seed_id: state.seed_id,
    processed_through_day: state.processed_through_day,
    world: {
      regions: [...traffic.regions.values()].map(({ region_id, country, share }) => ({ region_id, country, share })),
      audience_profiles: [...traffic.profiles.values()].map(profile => ({
        profile_id: profile.profile_id,
        share: profile.share,
        rate_multipliers: { ...profile.rate_multipliers },
      })),
      segments: sim.seed.segments.map(segment => ({ segment_id: segment.segment_id, profile_ids: [...segment.profile_ids] })),
    },
    bookings,
  };

  if (state.win_share_cuts?.length) truth.win_share_cuts = structuredClone(state.win_share_cuts);
  if (conversionCuts.length > 0) truth.conversion_cuts = structuredClone(conversionCuts);
  if (state.reporting_gaps?.length) truth.reporting_gaps = structuredClone(state.reporting_gaps);
  if (seasonHasBidLandscape(sim.seed)) {
    truth.bid_landscape = sim.seed.placements
      .filter(placement => placement.bid_landscape !== undefined)
      .map(({ placement_id, bid_landscape, floor_cpm }) => ({
        placement_id,
        distribution: 'lognormal',
        median_cpm: bid_landscape!.median_cpm,
        sigma: bid_landscape!.sigma,
        daily_sigma: bid_landscape!.daily_sigma,
        floor_cpm,
      }));
  }
  if (state.clearing_price_shifts?.length) truth.clearing_price_shifts = structuredClone(state.clearing_price_shifts);

  if (options.dailyActuals) {
    const first = Math.max(0, options.dailyActuals.startDay);
    const last = Math.min(options.dailyActuals.endDay, state.processed_through_day, traffic.calendar.days);
    const used = new Set<number>();
    const cell_daily_actuals: Array<{ date: string; actuals: Array<[number, number]> }> = [];
    for (let day = first; day < last; day++) {
      const actuals: Array<[number, number]> = [];
      for (const [cell, count] of [...traffic.day(day).actual].sort((a, b) => a[0] - b[0])) {
        if (count <= 0) continue;
        actuals.push([cell, count]);
        used.add(cell);
      }
      cell_daily_actuals.push({ date: traffic.calendar.dateOf(day), actuals });
    }
    truth.dailyActuals = {
      cell_index: [...used].sort((a, b) => a - b).map(cell => ({ cell_id: cell, ...slotLabels(cell) })),
      cell_daily_actuals,
    };
  }
  return truth;
}
