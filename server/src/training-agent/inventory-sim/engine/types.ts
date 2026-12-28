/**
 * Types for the deterministic inventory delivery engine.
 *
 * The engine has no imports from the rest of the training agent, so it can
 * move into `@adcp/sdk` later. Every type here is plain JSON: a season seed
 * is data a simulator can write by hand, and a simulation state is data a
 * host can persist between calls.
 */
import type { FaultDeliveryType } from './faults.js';

/** Channels whose audience builds up after an installment is published. */
export type InstallmentChannel = 'podcast' | 'newsletter' | 'creator_video';

/** Every channel a placement can serve. */
export type PlacementChannel = 'display' | 'olv' | InstallmentChannel;

/** Per-impression rates a cell carries. Click and conversion rates are per
 * impression and per click respectively; completion applies to video and
 * audio. */
export interface CellRates {
  viewability: number;
  click_rate: number;
  completion_rate: number;
  conversion_rate: number;
}

export interface SeedRegion {
  region_id: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
  /** ISO 3166-2 subdivision, when the region is one. */
  subdivision?: string;
  name: string;
  /** The region's share of each placement's base traffic: its `base_daily_impressions`, or an installment's `expected_audience`. Region shares need not sum to 1, so a region added to a season adds traffic. */
  share: number;
}

/** A non-overlapping slice of the audience. A reader is in exactly one. */
export interface SeedAudienceProfile {
  profile_id: string;
  name: string;
  /** Share of traffic. Profile shares sum to 1. */
  share: number;
  /** Multipliers on the placement's base rates. */
  rate_multipliers?: Partial<CellRates>;
}

/** A targetable segment: a set of profiles. Two segments that share a
 * profile overlap, and targeting both counts each reader once. */
export interface SeedSegment {
  segment_id: string;
  name: string;
  profile_ids: string[];
}

export interface SeedProperty {
  property_id: string;
  name: string;
  domain: string;
  /** Scales every placement's base traffic on this property. Default 1. */
  traffic_multiplier?: number;
  /** Groups properties into one publisher for the forecast error: a publisher's
   * properties share its bias, its spikes and its same-day and revision deviations. Default: the property's own id. */
  publisher_id?: string;
}

/** What competes with an auction line on a placement: the clearing CPM of competing demand, lognormal around a median. */
export interface SeedBidLandscape {
  /** Median competing clearing CPM. Above 0. */
  median_cpm: number;
  /** Spread of ln(clearing price) across impressions. Above 0. */
  sigma: number;
  /** Spread of ln(median) day to day, seeded. 0 or more. */
  daily_sigma: number;
}

export interface SeedPlacement {
  placement_id: string;
  name: string;
  channel: PlacementChannel;
  property_ids: string[];
  /** Labels for the creative formats the placement serves; the host maps
   * them onto its own format catalogue. Format belongs to the placement; it
   * is not a targeting dimension. */
  formats: string[];
  /** Daily impressions per property before region, profile, weekday and
   * trend shaping. Absent for installment placements, whose traffic comes
   * from their collections. */
  base_daily_impressions?: number;
  /** Lowest CPM an auction bid must reach. */
  floor_cpm: number;
  rates: CellRates;
  /** Days after a day closes before its delivery is reported. 0 means the
   * next day. */
  reporting_lag_days: number;
  /** Competing demand on this placement's auction. Absent: the placement has no price model. */
  bid_landscape?: SeedBidLandscape;
}

export type SeedDeliveryType = 'guaranteed' | 'non_guaranteed';

export interface SeedProduct {
  product_id: string;
  name: string;
  description: string;
  delivery_type: SeedDeliveryType;
  placement_ids: string[];
  /** Narrows the placements' properties. Default: all of them. */
  property_ids?: string[];
  /** Restricts the product to one segment. Default: every profile. */
  segment_id?: string;
  /** Fixed CPM for guaranteed products. */
  rate_cpm?: number;
  /** Share of every covered cell a booking takes, for share-of-voice
   * products such as a takeover or an episode sponsorship. */
  share_of_voice?: number;
  /** Collections whose installments the product sells. */
  collection_ids?: string[];
}

export interface SeedCollection {
  collection_id: string;
  name: string;
  channel: InstallmentChannel;
  property_id: string;
  placement_id: string;
  /** First installment's date, `YYYY-MM-DD`. */
  first_date: string;
  cadence_days: number;
  count: number;
  /** Expected audience of one installment, over its whole curve. */
  expected_audience: number;
  /** Spread of an installment's actual audience around expected. No forecast knows it. */
  audience_sigma: number;
}

export interface TrafficMultiplierEvent {
  type: 'traffic_multiplier';
  event_id: string;
  description: string;
  start_date: string;
  /** Inclusive. */
  end_date: string;
  multiplier: number;
  placement_ids?: string[];
  property_ids?: string[];
  region_ids?: string[];
}

export interface InstallmentPostponedEvent {
  type: 'installment_postponed';
  event_id: string;
  description: string;
  installment_id: string;
  to_date: string;
}

export interface InstallmentCancelledEvent {
  type: 'installment_cancelled';
  event_id: string;
  description: string;
  installment_id: string;
}

export type SeasonEvent = TrafficMultiplierEvent | InstallmentPostponedEvent | InstallmentCancelledEvent;

export interface SeasonSeed {
  seed_id: string;
  /** Mixed into every random draw. Change it to get a different season
   * with the same shape. */
  rng_seed: string;
  /** First day of the season, `YYYY-MM-DD`, UTC. */
  start_date: string;
  days: number;
  currency: string;
  regions: SeedRegion[];
  audience_profiles: SeedAudienceProfile[];
  segments: SeedSegment[];
  properties: SeedProperty[];
  placements: SeedPlacement[];
  products: SeedProduct[];
  collections?: SeedCollection[];
  traffic: {
    /** Seven multipliers, Sunday first (`Date#getUTCDay`). */
    weekday_shape: number[];
    /** Linear growth per day of the season. Default 0. */
    trend_per_day?: number;
    /** Twelve multipliers on traffic by calendar month, January first, each above 0. Default all 1. */
    month_shape?: number[];
    /** Standard deviation of the log day-to-day variation of each placement. It is in actual traffic only: no forecast knows it. 0 or more. Default 0. */
    truth_daily_sigma?: number;
  };
  /**
   * How wrong forecasts are. The errors live in actual traffic: its deviation from the expected pattern is
   * made of a same-day publisher deviation, revisions revealed on the days before the target day and a cell
   * deviation. A forecast carries the publisher bias as an offset and knows the revisions revealed before
   * its day and the past same-day deviations, never the rest. The sizes below are assumptions, easy to
   * change and to be recalibrated from real publisher data.
   */
  forecast_error: {
    /** Standard deviation, per channel, of the log deviation a publisher's traffic has on a day (shared by its channels, scaled by `error_scale`); revisions add to it. 0 or more. Needed for every channel a placement uses. */
    channel_sigma: Partial<Record<PlacementChannel, number>>;
    /** Day-to-day correlation of a publisher's same-day deviation and of each revision's carry-over to later days, from 0 up to but not including 1. */
    ar1_phi: number;
    /** Sets how much the revisions weigh: each is scaled by 1 / sqrt(this), so the error's variance grows with min(lead time, horizon) / this. Above 0. */
    lead_time_tau_days: number;
    /** How many days ahead of a day its revisions are revealed, so the lead time beyond which the revision part of the error stops growing. A whole number from 0 to 366, within the season's build budget. */
    lead_time_horizon_days: number;
    /** Limit, in either direction, on the deviation of actual traffic and, separately, on the forecast's known part of it. The error is within twice this; the bias sits outside it. Above 0. */
    log_clip: number;
    /** Strength of the per-cell deviation, which is small on busy cells and large on thin ones. No forecast knows it. 0 or more. */
    cell_kappa: number;
    /** Impressions at which a cell counts as busy: a cell expecting fewer is treated as having this many when sizing its deviation. 1 or more. */
    cell_min_impressions: number;
    /** Per-publisher settings. A publisher left out has no bias, bias spread or scale change. */
    publishers?: Array<{
      /** A `publisher_id` that at least one property has. Listed once. */
      publisher_id: string;
      /** How far actual traffic sits from this publisher's forecasts, as a log offset: negative means actual comes in below the forecast. Forecasts carry -bias as an offset; they do not correct for it. */
      bias: number;
      /** Standard deviation of a per-publisher bias drawn around `bias`. 0 or more. Default 0. */
      bias_sigma?: number;
      /** Multiplier on this publisher's deviation. 0 or more. Default 1. */
      error_scale?: number;
    }>;
    /** Sudden surges and slumps in actual traffic that decay over days. A forecast knows a spike only once it has started. */
    spikes?: {
      /** Fewest spikes a publisher has over the season. A whole number, 0 or more. */
      per_publisher_min: number;
      /** Most spikes a publisher has over the season. A whole number, at least the minimum and at most `days`. */
      per_publisher_max: number;
      /** Smallest relative size of a spike, above -1 (-0.5 is a 50% slump). */
      size_min: number;
      /** Largest relative size of a spike, at least `size_min`. */
      size_max: number;
      /** Share of a spike left each day after it starts, from 0 up to but not including 1. */
      decay: number;
      /** Standard deviation of the log error with which forecasts see a spike's decay. 0 or more. */
      decay_forecast_sigma: number;
    };
  };
  events?: SeasonEvent[];
}

/** One region × property × placement × profile (× installment) column of
 * the traffic tables. A cell is a slot on a day. */
export interface CellSlot {
  index: number;
  region_id: string;
  property_id: string;
  placement_id: string;
  profile_id: string;
  installment_id?: string;
}

export interface Installment {
  installment_id: string;
  collection_id: string;
  /** 1-based position in the collection. */
  sequence: number;
  scheduled_date: string;
  scheduled_day: number;
  /** Day it actually runs, or undefined when cancelled. */
  actual_day?: number;
  outcome: 'runs' | 'postponed' | 'cancelled';
  expected_audience: number;
}

export type BookingKind = 'goal' | 'share_of_voice' | 'auction';

export type BookingStatus = 'active' | 'paused' | 'canceled';

export interface BookingTargeting {
  region_ids?: string[];
  segment_ids?: string[];
  /** Audience profiles to serve. Intersects with segments and the product's
   * segment. A defined empty list matches no cell. */
  profile_ids?: string[];
  installment_ids?: string[];
}

export interface DeliveryMetrics {
  impressions: number;
  spend: number;
  clicks: number;
  viewable_impressions: number;
  completed_views: number;
  conversions: number;
}

export interface BookingDay extends DeliveryMetrics {
  day: number;
  date: string;
  /** Daily target for goal bookings. */
  target?: number;
  /** An auction line's day against the season's bid landscape. Engine state only: never on an AdCP read. */
  auction?: AuctionDay;
  /** Impressions per cell slot, as [slot index, impressions] pairs. */
  cells: Array<[number, number]>;
  /** Delivery the host injected (`InventorySimulation#injectDelivery`)
   * rather than served from cells. */
  simulated?: true;
}

export interface Booking {
  booking_id: string;
  product_id: string;
  kind: BookingKind;
  status: BookingStatus;
  targeting: BookingTargeting;
  flight_start_day: number;
  /** Exclusive. */
  flight_end_day: number;
  /** Day the booking was confirmed on. It serves from the next day. */
  confirmed_day: number;
  impression_goal?: number;
  share_of_voice?: number;
  /** Price paid per thousand: the fixed rate, or the auction bid. */
  cpm: number;
  budget: number;
  delivered: DeliveryMetrics;
  /** Unrounded spend to date. Each day's spend is the change in its rounded
   * value, so daily rounding never drifts the total. Absent in states saved
   * before it existed; `delivered.spend` stands in. */
  spend_exact?: number;
  /** Conversions a conversion cut has left unrecorded on this line: expected
   * minus recorded over its faulted days, within about half a conversion
   * either way. Absent until a cut first covers a day the line serves. Engine
   * state only: no read or truth reply carries it. */
  conversion_carry?: number;
  days: BookingDay[];
}

export interface DayLog {
  day: number;
  date: string;
  actual_impressions: number;
  sold_impressions: number;
  installments: Array<{ installment_id: string; outcome: 'ran' | 'postponed' | 'cancelled'; to_date?: string }>;
}

/**
 * A sandbox fault on the caller's auction lines: on the cells in scope, for
 * the dates `start_date` to `end_date` inclusive, each auction line keeps only
 * `win_share` of what it wins, as if it had been outbid. Omitted scope lists
 * mean every placement, property or region.
 */
export interface WinShareCut {
  cut_id: string;
  /** The fraction of its wins an affected line keeps: `0 <= win_share < 1`. */
  win_share: number;
  start_date: string;
  end_date: string;
  placement_ids?: string[];
  property_ids?: string[];
  region_ids?: string[];
  /** Impressions this cut has taken from auction lines on the days that ran. */
  withheld_impressions: number;
}

/** What a caller supplies to set a cut. */
export type WinShareCutInput = Omit<WinShareCut, 'withheld_impressions'>;

/**
 * A sandbox fault on the clearing prices of competing demand: on the cells in
 * scope, for the dates `start_date` to `end_date` inclusive, the median
 * clearing CPM of every placement with a bid landscape is multiplied by
 * `1 + shift`. Omitted scope lists mean every placement, property or region.
 */
export interface ClearingPriceShift {
  shift_id: string;
  /** The fractional rise of the median clearing price: `0 < shift <= 1`. */
  shift: number;
  start_date: string;
  end_date: string;
  placement_ids?: string[];
  property_ids?: string[];
  region_ids?: string[];
  /** Impressions the auction lines lost to this shift on the days that ran. */
  lost_impressions: number;
}

/** What a caller supplies to set a shift. */
export type ClearingPriceShiftInput = Omit<ClearingPriceShift, 'lost_impressions'>;

/**
 * One auction line's day against the bid landscape. The scalars summarise
 * the line's landscape cells: `median_cpm_realised` and `win_rate` are exact
 * for a line whose landscape cells share one realised median and sigma, and
 * for a line that mixes them are summaries weighted by the supply each cell
 * had left (`median_cpm_realised` the weighted geometric mean of the cells'
 * medians, `win_rate` the share of `remaining` the cells could win, a cell
 * without a landscape counting as won in full and a cell below the line's
 * floor as lost in full).
 */
export interface AuctionDay {
  bid_cpm: number;
  /** The median competing clearing CPM the line faced: the placement's
   * median that day, wobble and shifts applied. */
  median_cpm_realised: number;
  /** The share of `remaining` the bid could win before the budget bound, 0 to 1. */
  win_rate: number;
  /** Impressions still unsold on the line's cells when its turn came. */
  remaining: number;
  /** Impressions the line won at auction, before any `win_share_cut`. */
  won: number;
  /** What stopped the line winning more: its daily budget, or the win rate. */
  limited_by: 'win_rate' | 'budget';
}

/**
 * A sandbox fault on the conversions of the caller's lines whose product has a
 * delivery type in `delivery_types`: for the dates `start_date` to `end_date`
 * inclusive, each such line's conversions on a day are scaled by
 * `conversion_factor`, as if a landing page had broken. Lines of other
 * delivery types are not touched. Each line carries the rounding remainder
 * from one faulted day to the next, so the conversions it records over the
 * window stay within half a conversion of the scaled total. Impressions, spend
 * and clicks are untouched. An omitted `end_date` runs to the season's last
 * day.
 */
export interface ConversionCut {
  cut_id: string;
  /** The fraction of its conversions an affected line keeps: `0 < conversion_factor <= 1`. */
  conversion_factor: number;
  start_date: string;
  end_date?: string;
  /** The delivery types of the products whose lines the cut hits, as the caller gave them. */
  delivery_types: FaultDeliveryType[];
  /** Conversions this cut's step has removed from the lines on the days that
   * ran, unrounded and summed to two decimals. Not an integer: overlapping cuts
   * apply one after another, so their totals add up to the expected
   * conversions without the cuts minus the expected conversions with them. */
  lost_conversions: number;
}

/** What a caller supplies to set a conversion cut. */
export type ConversionCutInput = Omit<ConversionCut, 'lost_conversions' | 'delivery_types'> & {
  /** Checked by the engine; omitted means the default scope. */
  delivery_types?: unknown;
};

/**
 * A sandbox fault on a caller's delivery reports: for the sandbox days
 * `start_date` to `end_date` inclusive, the report of each line whose product
 * has a delivery type in `delivery_types` does not advance. Delivery itself
 * carries on; the days the gap holds back are reported in full once it ends.
 * Lines of other delivery types report as if the gap were not there.
 * `start_date` must be after the sandbox day when the gap is set, so a gap
 * never holds back a report that was already readable; a gap whose start is
 * on or before the sandbox day can no longer be cleared.
 */
export interface ReportingGap {
  gap_id: string;
  start_date: string;
  end_date: string;
  /** The delivery types of the products whose reports the gap holds, as the caller gave them. */
  delivery_types: FaultDeliveryType[];
}

/** What a caller supplies to set a reporting gap. */
export type ReportingGapInput = Omit<ReportingGap, 'delivery_types'> & {
  /** Checked by the engine; omitted means the default scope. */
  delivery_types?: unknown;
};

/** Everything a host persists for one simulated market. */
export interface SimulationState {
  seed_id: string;
  /** Days before this index have been run. */
  processed_through_day: number;
  bookings: Booking[];
  log: DayLog[];
  /** In `cut_id` order. Absent when the market has none. */
  win_share_cuts?: WinShareCut[];
  /** In `shift_id` order. Absent when the market has none. */
  clearing_price_shifts?: ClearingPriceShift[];
  /** In `cut_id` order. Absent when the market has none. */
  conversion_cuts?: ConversionCut[];
  /** In `gap_id` order. Absent when the market has none. */
  reporting_gaps?: ReportingGap[];
}
