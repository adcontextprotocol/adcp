export type EngineErrorCode =
  | 'INVALID_SEED'
  | 'UNKNOWN_PRODUCT'
  | 'INVALID_TARGETING'
  | 'INVALID_BOOKING'
  | 'SOLD_OUT'
  | 'INSUFFICIENT_INVENTORY'
  | 'BOOKING_NOT_FOUND'
  | 'DUPLICATE_BOOKING'
  | 'CLOCK_BACKWARDS'
  | 'INVALID_WIN_SHARE_CUT'
  | 'WIN_SHARE_CUT_LOCKED'
  | 'INVALID_CLEARING_PRICE_SHIFT'
  | 'CLEARING_PRICE_SHIFT_LOCKED'
  | 'INVALID_CONVERSION_CUT'
  | 'CONVERSION_CUT_LOCKED'
  | 'INVALID_REPORTING_GAP'
  | 'REPORTING_GAP_LOCKED';

/** A refusal the host maps onto its own error vocabulary. */
export class EngineError extends Error {
  constructor(readonly code: EngineErrorCode, message: string) {
    super(message);
    this.name = 'EngineError';
  }
}
