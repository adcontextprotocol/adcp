/**
 * Season files: load a `SeasonSeed` from YAML or JSON.
 *
 * A file over `MAX_SEASON_FILE_BYTES` is refused before it is read.
 * Loading makes four passes, each reporting every problem it finds:
 * 1. A zod pass checks the shape, dates, number ranges and the values tenants put on the wire
 *    (currency code, domains, formats present, floors), with the path of each problem.
 *    For `forecast_error`, `traffic.month_shape`, `traffic.truth_daily_sigma` and a placement's
 *    `bid_landscape` it checks the shape only; their ranges come from the engine's
 *    `forecastErrorProblems` and `bidLandscapeProblems`.
 * 2. A reference pass checks what the engine leaves unchecked: product
 *    properties, product collections, the ids traffic events target, that
 *    every collection's installments and postponements fall inside the season
 *    and, when the host lists the formats it supports, placement formats. It
 *    also reports every `forecastErrorProblems` and `bidLandscapeProblems` problem, with its path and,
 *    for each build budget the host sets, the work the world would need
 *    (`seasonWork`), worked out from the validated data before any traffic is built.
 * 3. The engine's own checks run through `trafficFor` (region shares are positive,
 *    profile shares sum to 1, ids resolve), which also primes the traffic cache
 *    for the returned seed.
 * 4. Every product must cover some inventory.
 * Nothing is defaulted here, so a loaded seed equals the one that was written.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { parseAllDocuments, stringify } from 'yaml';
import { z } from 'zod';
import {
  DAY_MS,
  EngineError,
  SeasonCalendar,
  bidLandscapeProblems,
  forecastErrorProblems,
  audienceCurve,
  isInstallmentChannel,
  parseDate,
  publisherCount,
  revisionDraws,
  trafficFor,
  type SeasonSeed,
} from './engine/index.js';

const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

/** True when a `YYYY-MM-DD` string names a real day (2027-02-30 does not).
 * A string of any other shape passes, so the shape message speaks alone. */
function isCalendarDate(date: string): boolean {
  if (!DATE_SHAPE.test(date)) return true;
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) === date;
}

const channel = z.enum(['display', 'olv', 'podcast', 'newsletter', 'creator_video']);
const deliveryType = z.enum(['guaranteed', 'non_guaranteed']);
/** The channels a placement may name. */
export const SEASON_CHANNELS: readonly string[] = channel.options;
/** The delivery types a product may name. */
export const SEASON_DELIVERY_TYPES: readonly string[] = deliveryType.options;
const isoDate = z
  .string()
  .regex(DATE_SHAPE, 'must be a YYYY-MM-DD date')
  .refine(isCalendarDate, 'not a calendar date');
/** The AdCP currency code and publisher domain patterns: tenants send both
 * as they are in the season. */
const currencyCode = z.string().regex(/^[A-Z]{3}$/, 'must be a three-letter upper-case currency code such as USD');
const publisherDomain = z
  .string()
  .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/, 'must be a lower-case hostname such as news.example');
const installmentChannel = z.enum(['podcast', 'newsletter', 'creator_video']);

/** Range checks. Each stays a `number`, so the schema keeps matching `SeasonSeed`. */
const atLeastZero = z.number().min(0, 'must be 0 or more');
const wholeDays = (min: number) =>
  z
    .number()
    .int(`must be a whole number, ${min} or more`)
    .min(min, `must be a whole number, ${min} or more`);
const rate = z.number().min(0, 'must be between 0 and 1').max(1, 'must be between 0 and 1');

const cellRates = z.strictObject({
  viewability: rate,
  click_rate: rate,
  completion_rate: rate,
  conversion_rate: rate,
});

const rateMultipliers = z.strictObject({
  viewability: atLeastZero,
  click_rate: atLeastZero,
  completion_rate: atLeastZero,
  conversion_rate: atLeastZero,
});

const region = z.strictObject({
  region_id: z.string(),
  country: z.string(),
  subdivision: z.string().optional(),
  name: z.string(),
  share: z.number(),
});

const audienceProfile = z.strictObject({
  profile_id: z.string(),
  name: z.string(),
  share: z.number(),
  rate_multipliers: rateMultipliers.partial().optional(),
});

const segment = z.strictObject({
  segment_id: z.string(),
  name: z.string(),
  profile_ids: z.array(z.string()),
});

const property = z.strictObject({
  property_id: z.string(),
  name: z.string(),
  domain: publisherDomain,
  traffic_multiplier: atLeastZero.optional(),
  publisher_id: z.string().optional(),
});

/** The shape of a placement's bid landscape. Its ranges are checked by `bidLandscapeProblems`, which the engine shares. */
const bidLandscape = z.strictObject({
  median_cpm: z.number(),
  sigma: z.number(),
  daily_sigma: z.number(),
});

const placement = z.strictObject({
  placement_id: z.string(),
  name: z.string(),
  channel,
  property_ids: z.array(z.string()),
  formats: z.array(z.string()).min(1, 'needs at least one format'),
  base_daily_impressions: z.number().optional(),
  floor_cpm: atLeastZero,
  rates: cellRates,
  reporting_lag_days: wholeDays(0),
  bid_landscape: bidLandscape.optional(),
});

const product = z.strictObject({
  product_id: z.string(),
  name: z.string(),
  description: z.string(),
  delivery_type: deliveryType,
  placement_ids: z.array(z.string()),
  property_ids: z.array(z.string()).optional(),
  segment_id: z.string().optional(),
  rate_cpm: z.number().optional(),
  share_of_voice: z
    .number()
    .gt(0, 'must be above 0 and at most 1')
    .max(1, 'must be above 0 and at most 1')
    .optional(),
  collection_ids: z.array(z.string()).optional(),
});

const collection = z.strictObject({
  collection_id: z.string(),
  name: z.string(),
  channel: installmentChannel,
  property_id: z.string(),
  placement_id: z.string(),
  first_date: isoDate,
  cadence_days: wholeDays(1),
  count: wholeDays(1),
  expected_audience: atLeastZero,
  audience_sigma: atLeastZero,
});

/** The shape of the forecast error and of `traffic.month_shape` / `traffic.truth_daily_sigma`.
 * Their ranges are checked by `forecastErrorProblems`, which the engine shares. */
const publisherForecastError = z.strictObject({
  publisher_id: z.string(),
  bias: z.number(),
  bias_sigma: z.number().optional(),
  error_scale: z.number().optional(),
});

const spikes = z.strictObject({
  per_publisher_min: z.number(),
  per_publisher_max: z.number(),
  size_min: z.number(),
  size_max: z.number(),
  decay: z.number(),
  decay_forecast_sigma: z.number(),
});

const forecastError = z.strictObject({
  channel_sigma: z.partialRecord(channel, z.number()),
  ar1_phi: z.number(),
  lead_time_tau_days: z.number(),
  lead_time_horizon_days: z.number(),
  log_clip: z.number(),
  cell_kappa: z.number(),
  cell_min_impressions: z.number(),
  publishers: z.array(publisherForecastError).optional(),
  spikes: spikes.optional(),
});

const event = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('traffic_multiplier'),
    event_id: z.string(),
    description: z.string(),
    start_date: isoDate,
    end_date: isoDate,
    multiplier: z.number(),
    placement_ids: z.array(z.string()).optional(),
    property_ids: z.array(z.string()).optional(),
    region_ids: z.array(z.string()).optional(),
  }),
  z.strictObject({
    type: z.literal('installment_postponed'),
    event_id: z.string(),
    description: z.string(),
    installment_id: z.string(),
    to_date: isoDate,
  }),
  z.strictObject({
    type: z.literal('installment_cancelled'),
    event_id: z.string(),
    description: z.string(),
    installment_id: z.string(),
  }),
]);

export const seasonSeedSchema = z
  .strictObject({
    seed_id: z.string(),
    rng_seed: z.string(),
    start_date: isoDate,
    days: z.number(),
    currency: currencyCode,
    regions: z.array(region),
    audience_profiles: z.array(audienceProfile),
    segments: z.array(segment),
    properties: z.array(property),
    placements: z.array(placement).min(1, 'needs at least one placement'),
    products: z.array(product).min(1, 'needs at least one product'),
    collections: z.array(collection).optional(),
    traffic: z.strictObject({
      weekday_shape: z.array(atLeastZero),
      trend_per_day: z.number().optional(),
      month_shape: z.array(z.number()).optional(),
      truth_daily_sigma: z.number().optional(),
    }),
    forecast_error: forecastError,
    events: z.array(event).optional(),
  });

/** Compile-time check that the schema and `SeasonSeed` are the same type,
 * optional fields included: a field added to one and not the other fails
 * `npm run typecheck`. */
type Equals<A, B> = (<X>() => X extends A ? 1 : 2) extends (<X>() => X extends B ? 1 : 2) ? true : false;
const schemaMatchesType: Equals<z.infer<typeof seasonSeedSchema>, SeasonSeed> = true;
void schemaMatchesType;

/** Refuse a season. `omitted` counts problems found but left out of `lines`; they are reported as a last line. */
function invalid(source: string, lines: string[], omitted = 0): never {
  const shown = omitted > 0 ? [...lines, `...and ${omitted} more`] : lines;
  throw new EngineError('INVALID_SEED', `Season ${source} is invalid:\n${shown.map(line => `  ${line}`).join('\n')}`);
}

/** The most shape problems a refusal names; the rest are counted. */
const MAX_REPORTED_SHAPE_PROBLEMS = 100;

function dottedPath(path: ReadonlyArray<PropertyKey>): string {
  let out = '';
  for (const part of path) {
    if (typeof part === 'number') out += `[${part}]`;
    else out += out ? `.${String(part)}` : String(part);
  }
  return out || '(root)';
}

/** The largest season file the loader reads. */
export const MAX_SEASON_FILE_BYTES = 5_000_000;

/** What the host that loads a season can serve. */
export interface SeasonFileOptions {
  /** The format labels the host maps onto its format catalogue. When given,
   * a placement format outside it is refused. */
  formats?: ReadonlySet<string>;
  /** The most cell-days (days × cells) the world may build. */
  maxCellDays?: number;
  /** The most forecast-error revision draws the world may build. */
  maxRevisionDraws?: number;
  /** The most product-cell checks (products × cells) coverage may make. */
  maxProductCellChecks?: number;
  /** The most event-cell scans (traffic events × cell-days) the world may make. */
  maxEventCellScans?: number;
  /** The most installment-placement scans (installments × installment placements) the world may make. */
  maxInstallmentPlacementScans?: number;
  /** The most placements, properties, products, regions, audience profiles, segments, events, collections
   * and installments (the sum of the collections' counts) the world may name. Checked before any other
   * reference check, so a list too long to walk is refused first. */
  maxPlacements?: number;
  maxProperties?: number;
  maxProducts?: number;
  maxRegions?: number;
  maxAudienceProfiles?: number;
  maxSegments?: number;
  maxEvents?: number;
  maxCollections?: number;
  maxInstallments?: number;
  /** The most ids any one id list (a product's placements, a placement's properties, an event's scope ...) may hold. */
  maxIdListLength?: number;
}

/** What a world costs to build, each measure worked out from the season's reference data alone. */
export interface SeasonWork {
  /** The cell-days the traffic tables hold. */
  cellDays: number;
  /** Forecast-error revision draws. */
  revisionDraws: number;
  /** Products × cells: the cells coverage and eligibility scan. */
  productCellChecks: number;
  /** Traffic events × cell-days: the events each cell-day is tested against. */
  eventCellScans: number;
  /** Installments × installment placements: the scans that lay installments onto placements. */
  installmentPlacementScans: number;
}

/** The most cell-days a hosted world may build; the largest shipped season uses under two thirds of it. */
export const MAX_WORLD_CELL_DAYS = 200_000;
/** The most revision draws a hosted world may build. */
export const MAX_WORLD_REVISION_DRAWS = 2_000_000;
/** The most product-cell checks a hosted world may make. */
export const MAX_WORLD_PRODUCT_CELL_CHECKS = 2_000_000;
/** The most event-cell scans a hosted world may make. */
export const MAX_WORLD_EVENT_CELL_SCANS = 5_000_000;
/** The most installment-placement scans a hosted world may make. */
export const MAX_WORLD_INSTALLMENT_PLACEMENT_SCANS = 100_000;

/** The most placements a hosted world may name; the largest shipped season has 5. */
export const MAX_WORLD_PLACEMENTS = 50;
/** The most properties a hosted world may name; the largest shipped season has 3. */
export const MAX_WORLD_PROPERTIES = 50;
/** The most products a hosted world may name; the largest shipped season has 7. */
export const MAX_WORLD_PRODUCTS = 100;
/** The most regions a hosted world may name; the largest shipped season has 5. */
export const MAX_WORLD_REGIONS = 50;
/** The most audience profiles a hosted world may name; the largest shipped season has 4. */
export const MAX_WORLD_AUDIENCE_PROFILES = 50;
/** The most segments a hosted world may name; the largest shipped season has 3. */
export const MAX_WORLD_SEGMENTS = 50;
/** The most events a hosted world may name; the largest shipped season has 2. */
export const MAX_WORLD_EVENTS = 100;
/** The most collections a hosted world may name; the largest shipped season has 3. */
export const MAX_WORLD_COLLECTIONS = 50;
/** The most installments a hosted world may schedule; the largest shipped season has 250. */
export const MAX_WORLD_INSTALLMENTS = 5_000;
/** The most ids one id list of a hosted world may hold; the longest in a shipped season has 2. */
export const MAX_WORLD_ID_LIST_LENGTH = 100;

/** The build budgets a host passes for a season it receives from a caller. */
export const WORLD_BUILD_BUDGET = {
  maxCellDays: MAX_WORLD_CELL_DAYS,
  maxRevisionDraws: MAX_WORLD_REVISION_DRAWS,
  maxProductCellChecks: MAX_WORLD_PRODUCT_CELL_CHECKS,
  maxEventCellScans: MAX_WORLD_EVENT_CELL_SCANS,
  maxInstallmentPlacementScans: MAX_WORLD_INSTALLMENT_PLACEMENT_SCANS,
  maxPlacements: MAX_WORLD_PLACEMENTS,
  maxProperties: MAX_WORLD_PROPERTIES,
  maxProducts: MAX_WORLD_PRODUCTS,
  maxRegions: MAX_WORLD_REGIONS,
  maxAudienceProfiles: MAX_WORLD_AUDIENCE_PROFILES,
  maxSegments: MAX_WORLD_SEGMENTS,
  maxEvents: MAX_WORLD_EVENTS,
  maxCollections: MAX_WORLD_COLLECTIONS,
  maxInstallments: MAX_WORLD_INSTALLMENTS,
  maxIdListLength: MAX_WORLD_ID_LIST_LENGTH,
} as const satisfies SeasonFileOptions;

/** The terms every estimate is built from. A placement on a property is one slot with traffic every day;
 * an installment placement has a slot per installment, with traffic over the audience curve of its channel. */
function workTerms(seed: SeasonSeed) {
  const collections = seed.collections ?? [];
  const installmentsByPlacement = new Map<string, number>();
  let installments = 0;
  for (const collection of collections) {
    installments += collection.count;
    installmentsByPlacement.set(collection.placement_id, (installmentsByPlacement.get(collection.placement_id) ?? 0) + collection.count);
  }
  const installmentPlacementIds = new Set(seed.placements.filter(p => isInstallmentChannel(p.channel)).map(p => p.placement_id));
  let propertySlots = 0;
  let installmentSlots = 0;
  for (const placement of seed.placements) {
    if (isInstallmentChannel(placement.channel)) installmentSlots += installmentsByPlacement.get(placement.placement_id) ?? 0;
    else propertySlots += placement.property_ids.length;
  }
  let installmentSlotDays = 0;
  for (const collection of collections) {
    if (!installmentPlacementIds.has(collection.placement_id)) continue;
    installmentSlotDays += collection.count * Math.min(seed.days, audienceCurve(collection.channel).length);
  }
  const regions = seed.regions.length;
  const profiles = seed.audience_profiles.length;
  const slotDays = seed.days * propertySlots + installmentSlotDays;
  const cells = (propertySlots + installmentSlots) * regions * profiles;
  return {
    days: seed.days,
    propertySlots,
    installmentSlotDays,
    regions,
    profiles,
    cells,
    cellDays: slotDays * regions * profiles,
    products: seed.products.length,
    trafficEvents: (seed.events ?? []).filter(event => event.type === 'traffic_multiplier').length,
    installments,
    installmentPlacements: Math.max(1, installmentPlacementIds.size),
  };
}

/** Cell-days: each slot repeats for every region and audience profile; a property slot has a cell-day per season day,
 * an installment slot one per day of its channel's audience curve. */
export function seasonCellDays(seed: SeasonSeed): number {
  return workTerms(seed).cellDays;
}

/** Products × cells: coverage and eligibility test every cell against each product. */
export function seasonProductCellChecks(seed: SeasonSeed): number {
  const terms = workTerms(seed);
  return terms.products * terms.cells;
}

/** Traffic events × cell-days: each cell-day is tested against every traffic event. */
export function seasonEventCellScans(seed: SeasonSeed): number {
  const terms = workTerms(seed);
  return terms.trafficEvents * terms.cellDays;
}

/** Installments × installment placements: each installment placement walks every installment. */
export function seasonInstallmentPlacementScans(seed: SeasonSeed): number {
  const terms = workTerms(seed);
  return terms.installments === 0 ? 0 : terms.installments * terms.installmentPlacements;
}

/** Every build measure of a season. Meaningful once `days` and the forecast-error horizon are whole numbers. */
export function seasonWork(seed: SeasonSeed): SeasonWork {
  return {
    cellDays: seasonCellDays(seed),
    revisionDraws: revisionDraws(seed),
    productCellChecks: seasonProductCellChecks(seed),
    eventCellScans: seasonEventCellScans(seed),
    installmentPlacementScans: seasonInstallmentPlacementScans(seed),
  };
}

/** One refusal line per budget the world exceeds. */
function budgetProblems(seed: SeasonSeed, options: SeasonFileOptions): string[] {
  const terms = workTerms(seed);
  const horizon = seed.forecast_error.lead_time_horizon_days;
  const horizonUsable = Number.isInteger(horizon) && horizon >= 0 && horizon <= 366;
  const problems: string[] = [];
  const check = (limit: number | undefined, used: number, what: string, formula: string) => {
    if (limit !== undefined && used > limit) {
      problems.push(`the world builds ${used} ${what} (${formula}); a world is limited to ${limit}`);
    }
  };
  const slotDays = terms.installmentSlotDays === 0
    ? `${terms.days} days × ${terms.propertySlots} placement slots`
    : `(${terms.days} days × ${terms.propertySlots} placement slots + ${terms.installmentSlotDays} installment-days)`;
  check(options.maxCellDays, terms.cellDays, 'cell-days', `${slotDays} × ${terms.regions} regions × ${terms.profiles} profiles`);
  if (horizonUsable) {
    check(
      options.maxRevisionDraws,
      revisionDraws(seed),
      'revision draws',
      `${publisherCount(seed)} publishers × (${seed.days} days + ${horizon}) × ${horizon + 1}`,
    );
  }
  check(options.maxProductCellChecks, terms.products * terms.cells, 'product-cell checks', `${terms.products} products × ${terms.cells} cells`);
  check(
    options.maxEventCellScans,
    terms.trafficEvents * terms.cellDays,
    'event-cell scans',
    `${terms.trafficEvents} traffic events × ${terms.cellDays} cell-days`,
  );
  check(
    options.maxInstallmentPlacementScans,
    seasonInstallmentPlacementScans(seed),
    'installment-placement scans',
    `${terms.installments} installments × ${terms.installmentPlacements} installment placements`,
  );
  return problems;
}

const MAX_DATE_MS = 8.64e15;

/** A day's ISO date, or undefined when the instant is beyond JavaScript's Date range. */
function dateIfRepresentable(calendar: SeasonCalendar, day: number): string | undefined {
  return Math.abs(calendar.startMs + day * DAY_MS) <= MAX_DATE_MS ? calendar.dateOf(day) : undefined;
}

/** Whether the host set any limit: a season supplied by a caller is then also refused duplicate ids in its lists. */
function inBudgetMode(options: SeasonFileOptions): boolean {
  return Object.entries(options).some(([key, value]) => key.startsWith('max') && value !== undefined);
}

/** The most size problems reported: each is found in constant time per list, so the scan stops here. */
const MAX_SIZE_PROBLEMS = 50;

/**
 * The size of every list in a season against the host's count and list-length limits, and, in budget
 * mode, duplicate ids in the lists. Runs before any check that walks the lists, so the walks only ever
 * see lists within the limits. Each check costs one pass over a list.
 */
function sizeProblems(seed: SeasonSeed, options: SeasonFileOptions): string[] {
  const problems: string[] = [];
  const full = () => problems.length >= MAX_SIZE_PROBLEMS;
  const count = (limit: number | undefined, used: number, what: string, where: string) => {
    if (limit !== undefined && used > limit) problems.push(`the world builds ${used} ${what} (${where}); a world is limited to ${limit}`);
  };
  count(options.maxPlacements, seed.placements.length, 'placements', 'placements');
  count(options.maxProperties, seed.properties.length, 'properties', 'properties');
  count(options.maxProducts, seed.products.length, 'products', 'products');
  count(options.maxRegions, seed.regions.length, 'regions', 'regions');
  count(options.maxAudienceProfiles, seed.audience_profiles.length, 'audience profiles', 'audience_profiles');
  count(options.maxSegments, seed.segments.length, 'segments', 'segments');
  count(options.maxEvents, (seed.events ?? []).length, 'events', 'events');
  const collections = seed.collections ?? [];
  count(options.maxCollections, collections.length, 'collections', 'collections');
  count(
    options.maxInstallments,
    collections.reduce((sum, collection) => sum + collection.count, 0),
    'installments',
    'sum of collections[].count',
  );
  const duplicates = inBudgetMode(options);
  const list = (ids: readonly string[] | undefined, path: string, noun: string, kind: string) => {
    if (!ids || full()) return;
    count(options.maxIdListLength, ids.length, `${noun} ids`, path);
    if (!duplicates || (options.maxIdListLength !== undefined && ids.length > options.maxIdListLength)) return;
    const seen = new Set<string>();
    ids.forEach((id, j) => {
      if (seen.has(id)) problems.push(`${path}[${j}]: duplicate ${kind} ${id}`);
      seen.add(id);
    });
  };
  seed.placements.forEach((placement, i) => list(placement.property_ids, `placements[${i}].property_ids`, 'property', 'property'));
  seed.products.forEach((product, i) => {
    list(product.placement_ids, `products[${i}].placement_ids`, 'placement', 'placement');
    list(product.property_ids, `products[${i}].property_ids`, 'property', 'property');
    list(product.collection_ids, `products[${i}].collection_ids`, 'collection', 'collection');
  });
  seed.segments.forEach((segment, i) => list(segment.profile_ids, `segments[${i}].profile_ids`, 'profile', 'profile'));
  (seed.events ?? []).forEach((event, i) => {
    if (event.type !== 'traffic_multiplier') return;
    list(event.placement_ids, `events[${i}].placement_ids`, 'placement', 'placement');
    list(event.property_ids, `events[${i}].property_ids`, 'property', 'property');
    list(event.region_ids, `events[${i}].region_ids`, 'region', 'region');
  });
  return problems.slice(0, MAX_SIZE_PROBLEMS);
}

/** References the engine does not resolve: a product's `property_ids` and
 * `collection_ids`, the ids a traffic event targets and the installments and
 * postponements that fall outside the season; each would load and then match
 * nothing. Then every forecast error and traffic shape problem, from the engine's
 * own `forecastErrorProblems`, and every `bidLandscapeProblems` problem. With `formats`, also placement formats the host
 * does not know, followed by the supported-formats line. Budget lines come before that last line. */
function referenceProblems(seed: SeasonSeed, options: SeasonFileOptions): string[] {
  const { formats } = options;
  const sizes = sizeProblems(seed, options);
  if (sizes.length > 0) return sizes;
  const problems: string[] = [];
  let unsupported = false;
  if (formats) {
    seed.placements.forEach((placement, i) => {
      placement.formats.forEach((format, j) => {
        if (formats.has(format)) return;
        unsupported = true;
        problems.push(`placements[${i}].formats[${j}]: unsupported format ${format}`);
      });
    });
  }
  const propertyIds = new Set(seed.properties.map(p => p.property_id));
  const placementIds = new Set(seed.placements.map(p => p.placement_id));
  const regionIds = new Set(seed.regions.map(r => r.region_id));
  const placements = new Map(seed.placements.map(p => [p.placement_id, p]));
  const check = (path: string, ids: string[] | undefined, known: Set<string>, kind: string) => {
    ids?.forEach((id, j) => {
      if (!known.has(id)) problems.push(`${path}[${j}]: unknown ${kind} ${id}`);
    });
  };
  // Each placement's properties as a set, and each distinct set of placements' properties, are built once,
  // so a list that repeats an id costs what its distinct entries cost.
  const placementProperties = new Map<string, Set<string>>();
  const propertiesOfPlacement = (id: string): Set<string> => {
    let properties = placementProperties.get(id);
    if (!properties) {
      properties = new Set(placements.get(id)!.property_ids);
      placementProperties.set(id, properties);
    }
    return properties;
  };
  const servedBy = new Map<string, Set<string>>();
  const propertiesServed = (distinct: ReadonlySet<string>): Set<string> => {
    const key = [...distinct].sort().join('\0');
    let served = servedBy.get(key);
    if (!served) {
      served = new Set();
      for (const id of distinct) for (const property of propertiesOfPlacement(id)) served.add(property);
      servedBy.set(key, served);
    }
    return served;
  };
  const productPlacements = seed.products.map(product => new Set(product.placement_ids));
  seed.products.forEach((product, i) => {
    if (!product.property_ids) return;
    const distinct = productPlacements[i];
    const placementsKnown = [...distinct].every(id => placements.has(id));
    product.property_ids.forEach((id, j) => {
      const path = `products[${i}].property_ids[${j}]`;
      if (!propertyIds.has(id)) problems.push(`${path}: unknown property ${id}`);
      else if (placementsKnown && !propertiesServed(distinct).has(id)) problems.push(`${path}: property ${id} is not on any of the product's placements`);
    });
  });
  const collections = new Map((seed.collections ?? []).map(c => [c.collection_id, c]));
  seed.products.forEach((product, i) => {
    if (![...productPlacements[i]].every(id => placements.has(id))) return;
    product.collection_ids?.forEach((id, j) => {
      const collection = collections.get(id);
      if (collection && !productPlacements[i].has(collection.placement_id)) {
        problems.push(`products[${i}].collection_ids[${j}]: collection ${id} is not on any of the product's placements`);
      }
    });
  });
  const calendar = new SeasonCalendar(seed.start_date, seed.days);
  const daysUsable = Number.isInteger(seed.days) && seed.days >= 1 && seed.days <= 1100;
  (daysUsable ? seed.collections ?? [] : []).forEach((collection, i) => {
    const first = (parseDate(collection.first_date) - calendar.startMs) / DAY_MS;
    if (first < 0) {
      problems.push(`collections[${i}]: installment 1 on ${collection.first_date} falls before the season starts (${seed.start_date})`);
      return;
    }
    const lastDay = first + (collection.count - 1) * collection.cadence_days;
    if (lastDay < seed.days) return;
    const firstPast = Math.max(Math.floor((seed.days - 1 - first) / collection.cadence_days) + 1, 0);
    const day = first + firstPast * collection.cadence_days;
    const date = dateIfRepresentable(calendar, day);
    const lastDate = calendar.dateOf(seed.days - 1);
    problems.push(
      date
        ? `collections[${i}]: installment ${firstPast + 1} on ${date} falls after the season ends (${lastDate})`
        : `collections[${i}]: installment ${firstPast + 1} falls ${day} days after the season starts, past its end (${lastDate})`,
    );
  });
  (seed.events ?? []).forEach((event, i) => {
    if (event.type === 'installment_postponed' && daysUsable && parseDate(event.to_date) - calendar.startMs >= seed.days * DAY_MS) {
      problems.push(`events[${i}].to_date: ${event.to_date} falls after the season ends (${calendar.dateOf(seed.days - 1)})`);
    }
    if (event.type !== 'traffic_multiplier') return;
    check(`events[${i}].placement_ids`, event.placement_ids, placementIds, 'placement');
    check(`events[${i}].property_ids`, event.property_ids, propertyIds, 'property');
    check(`events[${i}].region_ids`, event.region_ids, regionIds, 'region');
  });
  problems.push(...forecastErrorProblems(seed).map(p => `${p.path}: ${p.message}`));
  problems.push(...bidLandscapeProblems(seed).map(p => `${p.path}: ${p.message}`));
  if (daysUsable) problems.push(...budgetProblems(seed, options));
  if (unsupported && formats) problems.push(`supported formats: ${[...formats].sort().join(', ')}`);
  return problems;
}

/** Validate `input` as a season seed. `source` names it in error messages. */
export function parseSeasonSeed(input: unknown, source: string, options: SeasonFileOptions = {}): SeasonSeed {
  const parsed = seasonSeedSchema.safeParse(input);
  if (!parsed.success) {
    // A season can carry tens of thousands of bad entries: format the first ones only and count the rest.
    const lines: string[] = [];
    let total = 0;
    for (const issue of parsed.error.issues) {
      const keys = issue.code === 'unrecognized_keys' ? issue.keys : [undefined];
      for (const key of keys) {
        total += 1;
        if (lines.length >= MAX_REPORTED_SHAPE_PROBLEMS) continue;
        lines.push(key === undefined ? `${dottedPath(issue.path)}: ${issue.message}` : `${dottedPath([...issue.path, key])}: unrecognized key`);
      }
    }
    invalid(source, lines, total - lines.length);
  }
  const seed: SeasonSeed = parsed.data;
  const problems = referenceProblems(seed, options);
  if (problems.length > 0) invalid(source, problems);
  let traffic;
  try {
    traffic = trafficFor(seed);
  } catch (error) {
    if (error instanceof Error) invalid(source, [error.message]);
    throw error;
  }
  const uncovered = seed.products
    .map((product, i) => ({ product, i }))
    .filter(({ product }) => traffic.eligibleCells(product.product_id).length === 0)
    .map(({ product, i }) => `products[${i}]: product ${product.product_id} covers no inventory`);
  if (uncovered.length > 0) invalid(source, uncovered);
  return seed;
}

/** Read a YAML or JSON season file (JSON is valid YAML). */
export function readSeasonFile(path: string, options: SeasonFileOptions = {}): SeasonSeed {
  // Check and read through one descriptor, so the file can't change between the two.
  const fd = fs.openSync(path, 'r');
  let text: string;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) invalid(path, ['not a regular file']);
    const { size } = stat;
    if (size > MAX_SEASON_FILE_BYTES) invalid(path, [`the file is ${size} bytes; season files are limited to 5 MB`]);
    text = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  const read = Buffer.byteLength(text, 'utf8');
  if (read > MAX_SEASON_FILE_BYTES) invalid(path, [`the file is ${read} bytes; season files are limited to 5 MB`]);
  const documents = parseAllDocuments(text, { schema: 'core' });
  if (documents.length > 1) invalid(path, ['a season file must hold one document, found several']);
  const document = documents[0];
  if (!document || document.contents === null) invalid(path, ['the file is empty']);
  if (document.errors.length > 0) {
    invalid(path, document.errors.map(error => {
      const pos = error.linePos?.[0];
      return `${path}${pos ? `:${pos.line}:${pos.col}` : ''}: ${error.message.split('\n')[0]}`;
    }));
  }
  let value: unknown;
  try {
    value = document.toJS();
  } catch (error) {
    if (error instanceof Error) invalid(path, [error.message.split('\n')[0]]);
    throw error;
  }
  return parseSeasonSeed(value, path, options);
}

/** Serialize a season as YAML that `readSeasonFile` loads back unchanged. */
export function seasonToYaml(seed: SeasonSeed): string {
  return stringify(seed, { schema: 'core' });
}

/** The value as JSON with object keys sorted at every depth, arrays in order, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const fingerprints = new WeakMap<SeasonSeed, string>();

/**
 * `sha256:` and the hex SHA-256 of the season's canonical JSON (object keys
 * sorted at every depth, arrays in order, no whitespace). Results record it
 * beside `seed_id`, so two runs name the same season only when every value
 * matches. Computed once per seed object.
 */
export function seasonFingerprint(seed: SeasonSeed): string {
  let fingerprint = fingerprints.get(seed);
  if (fingerprint === undefined) {
    fingerprint = `sha256:${createHash('sha256').update(canonicalJson(seed)).digest('hex')}`;
    fingerprints.set(seed, fingerprint);
  }
  return fingerprint;
}
