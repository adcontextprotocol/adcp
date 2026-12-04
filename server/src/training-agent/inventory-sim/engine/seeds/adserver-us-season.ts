/**
 * Season seed for a US ad server: three publishers, Northstar, Meridian and
 * Harbor, each selling run of site 300x250 display. Northstar sells in an
 * open first-price auction; Meridian and Harbor sell guaranteed at a fixed CPM.
 * Sales regions are the three US regions. The rng_seed is shared with the
 * other ad server season on purpose, so the two seasons' noise is correlated.
 */
import type { SeasonSeed } from '../types.js';

// The publishers' own domains. Placeholders: swap for the operator's domains, together with the place system URI in tenants/inventory.ts.
const NORTHSTAR_DOMAIN = 'northstar.media';
const MERIDIAN_DOMAIN = 'meridian.media';
const HARBOR_DOMAIN = 'harbor.media';

export const ADSERVER_US_SEASON: SeasonSeed = {
  seed_id: 'adserver-us-2027',
  rng_seed: 'adserver-2027-v1',
  start_date: '2026-11-01',
  days: 730,
  currency: 'USD',
  regions: [
    { region_id: 'us_northeast', country: 'US', name: 'US Northeast', share: 0.35 },
    { region_id: 'us_south', country: 'US', name: 'US South', share: 0.35 },
    { region_id: 'us_west', country: 'US', name: 'US West', share: 0.3 },
  ],
  audience_profiles: [
    { profile_id: 'young_urban', name: 'Young urban', share: 0.3, rate_multipliers: { click_rate: 1.3, conversion_rate: 0.8 } },
    { profile_id: 'families', name: 'Families', share: 0.25 },
    { profile_id: 'professionals', name: 'Professionals', share: 0.3, rate_multipliers: { viewability: 1.05, conversion_rate: 1.3 } },
    { profile_id: 'retirees', name: 'Retirees', share: 0.15, rate_multipliers: { click_rate: 0.7, completion_rate: 1.1 } },
  ],
  segments: [
    { segment_id: 'sports_fans', name: 'Sports fans', profile_ids: ['young_urban', 'professionals'] },
    { segment_id: 'household_decision_makers', name: 'Household decision makers', profile_ids: ['families', 'professionals'] },
    { segment_id: 'news_loyalists', name: 'News loyalists', profile_ids: ['professionals', 'retirees'] },
  ],
  properties: [
    { property_id: 'northstar_site', name: 'Northstar', domain: NORTHSTAR_DOMAIN, publisher_id: 'northstar' },
    { property_id: 'meridian_site', name: 'Meridian', domain: MERIDIAN_DOMAIN, publisher_id: 'meridian' },
    { property_id: 'harbor_site', name: 'Harbor', domain: HARBOR_DOMAIN, publisher_id: 'harbor' },
  ],
  placements: [
    {
      placement_id: 'northstar',
      name: 'Northstar run of site',
      channel: 'display',
      property_ids: ['northstar_site'],
      formats: ['display_300x250'],
      base_daily_impressions: 500_000,
      floor_cpm: 2,
      rates: { viewability: 0.7, click_rate: 0.0028, completion_rate: 0, conversion_rate: 0.02 },
      reporting_lag_days: 0,
    },
    {
      placement_id: 'meridian',
      name: 'Meridian run of site',
      channel: 'display',
      property_ids: ['meridian_site'],
      formats: ['display_300x250'],
      base_daily_impressions: 320_000,
      floor_cpm: 2,
      rates: { viewability: 0.7, click_rate: 0.0035, completion_rate: 0, conversion_rate: 0.025 },
      reporting_lag_days: 0,
    },
    {
      placement_id: 'harbor',
      name: 'Harbor run of site',
      channel: 'display',
      property_ids: ['harbor_site'],
      formats: ['display_300x250'],
      base_daily_impressions: 200_000,
      floor_cpm: 2,
      rates: { viewability: 0.7, click_rate: 0.0038, completion_rate: 0, conversion_rate: 0.03 },
      reporting_lag_days: 0,
    },
  ],
  products: [
    {
      product_id: 'northstar_auction',
      name: 'Northstar auction',
      description: 'Run of site 300x250 display across Northstar. Sold in an open auction, first-price, above the 2 CPM floor.',
      delivery_type: 'non_guaranteed',
      placement_ids: ['northstar'],
    },
    {
      product_id: 'meridian_guaranteed',
      name: 'Meridian guaranteed',
      description: 'Guaranteed run of site 300x250 display across Meridian at a fixed 5 CPM, with an impression goal.',
      delivery_type: 'guaranteed',
      placement_ids: ['meridian'],
      rate_cpm: 5,
    },
    {
      product_id: 'harbor_guaranteed',
      name: 'Harbor guaranteed',
      description: 'Guaranteed run of site 300x250 display across Harbor at a fixed 6 CPM, with an impression goal.',
      delivery_type: 'guaranteed',
      placement_ids: ['harbor'],
      rate_cpm: 6,
    },
  ],
  traffic: {
    weekday_shape: [0.8, 1.05, 1.1, 1.1, 1.05, 1, 0.85],
    trend_per_day: 0.0002,
    truth_daily_sigma: 0.03,
  },
  forecast_error: {
    channel_sigma: { display: 0.06, olv: 0.06 },
    ar1_phi: 0.85,
    lead_time_tau_days: 14,
    lead_time_horizon_days: 60,
    log_clip: 0.6931471805599453,
    cell_kappa: 3.08,
    cell_min_impressions: 100,
    publishers: [
      { publisher_id: 'northstar', bias: -0.02 },
      { publisher_id: 'meridian', bias: -0.02 },
      { publisher_id: 'harbor', bias: -0.02 },
    ],
  },
  events: [],
};
