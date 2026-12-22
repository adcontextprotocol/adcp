/**
 * Deterministic inventory delivery engine (adcontextprotocol/adcp#9025).
 *
 * Self-contained: nothing here imports from the rest of the training agent,
 * so the folder can move into `@adcp/sdk` unchanged.
 */
export * from './types.js';
export { EngineError, type EngineErrorCode } from './errors.js';
export { DAY_MS, SeasonCalendar, parseDate } from './calendar.js';
export { audienceCurve } from './curves.js';
export { hash32, uniform, standardNormal } from './rng.js';
export {
  allocateAuction,
  allocateFractionalHighWaterMark,
  allocateHighWaterMark,
  supplyOf,
  takeEqualShare,
  takeFractionalShare,
  takeFractionalShareOfVoice,
  takeShareOfVoice,
  weightedShare,
  type BidRequest,
  type CellCounts,
  type FractionalGoalRequest,
  type GoalRequest,
} from './allocation.js';
export {
  GUIDANCE_Z,
  allocateLandscapeAuction,
  bidLandscapeProblems,
  dailyMedian,
  normalCdf,
  priceGuidance,
  seasonHasBidLandscape,
  winRate,
  type AuctionDayMarket,
  type LandscapeAuctionResult,
  type PriceGuidance,
} from './bid-landscape.js';
export {
  SeasonTraffic,
  trafficFor,
  coversCell,
  isInstallmentChannel,
  forecastErrorProblems,
  MAX_REVISION_DRAWS,
  revisionDraws,
  publisherCount,
  MAX_SPIKES_PER_PUBLISHER,
  type CellScope,
  type DayTables,
  type SeedProblem,
} from './traffic.js';
export {
  InventorySimulation,
  type BookRequest,
  type BookingPatch,
  type DeliveryReport,
  type ForecastQuery,
  type ForecastResult,
  type InstallmentState,
  type InstallmentStatus,
} from './simulation.js';
export { validateWinShareCut } from './win-share-cut.js';
export { validateClearingPriceShift } from './clearing-price-shift.js';
export { validateConversionCut } from './conversion-cut.js';
export { validateReportingGap } from './reporting-gap.js';
export { simulationTruth, type SimulationTruth, type SimulationTruthOptions, type TruthAuctionDay, type TruthBidLandscape, type TruthBooking, type TruthCell } from './truth.js';
export { toAdcpForecast, type AdcpDeliveryForecast, type ForecastRange } from './forecast-shape.js';
export { ENGINE_VERSION } from './version.js';
export { ADSERVER_SEASON } from './seeds/adserver-season.js';
export { CONTENT_SEASON } from './seeds/content-season.js';
export { ADSERVER_US_SEASON } from './seeds/adserver-us-season.js';
