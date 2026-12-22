/**
 * The `clearing_price_shift` controller scenario, served by the inventory
 * tenants. It raises the clearing prices of the competing demand over a window
 * of days, so the caller's auction lines win less of what is left to them:
 *
 *   { "scenario": "clearing_price_shift", "params": { "operation": "set", "shift_id": "squeeze-1", "shift": 0.25, "start_date": "2027-03-11", "end_date": "2027-03-31", "placement_ids": ["leaderboard"] } }
 *   { "scenario": "clearing_price_shift", "params": { "operation": "clear", "shift_id": "squeeze-1" } }
 *
 * `shift` is the fractional rise of the median clearing price: 0.25 means
 * clearing prices 25% higher. It acts on placements that have a bid landscape;
 * a market whose season has none refuses every shift. The shift is
 * sandbox-only and changes the caller's market on this tenant only. It shows
 * up in `simulation_truth`, with the impressions it has cost the auction
 * lines, and nowhere on the AdCP reads.
 */
import type { ClearingPriceShiftInput, SeasonSeed } from './engine/index.js';
import { handleFaultScenario, invalidParams, type FaultScenarioSpec, type Json } from './fault-scenario.js';

export const CLEARING_PRICE_SHIFT_SCENARIO = 'clearing_price_shift';

const SCOPE_FIELDS = ['placement_ids', 'property_ids', 'region_ids'] as const;

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? value as string[] : undefined;
}

const SPEC: FaultScenarioSpec<ClearingPriceShiftInput> = {
  idParam: 'shift_id',
  allowed: {
    set: ['operation', 'shift_id', 'shift', 'start_date', 'end_date', ...SCOPE_FIELDS],
    clear: ['operation', 'shift_id'],
  },
  errorCodes: {
    INVALID_CLEARING_PRICE_SHIFT: 'INVALID_PARAMS',
    CLEARING_PRICE_SHIFT_LOCKED: 'INVALID_TRANSITION',
  },
  parseSet(params) {
    const { shift_id, shift, start_date, end_date } = params;
    if (typeof shift_id !== 'string') return invalidParams('params.shift_id must be a string');
    if (typeof shift !== 'number') return invalidParams('params.shift must be a number');
    if (typeof start_date !== 'string') return invalidParams('params.start_date must be a string');
    if (typeof end_date !== 'string') return invalidParams('params.end_date must be a string');
    const input: ClearingPriceShiftInput = { shift_id, shift, start_date, end_date };
    for (const field of SCOPE_FIELDS) {
      if (params[field] === undefined) continue;
      const ids = stringList(params[field]);
      if (!ids) return invalidParams(`params.${field} must be an array of ids`);
      input[field] = ids;
    }
    return { input };
  },
  set(open, input) {
    const stored = open.sim.setClearingPriceShift(input, open.nowMs);
    return {
      success: true,
      clearing_price_shift: stored,
      clearing_price_shifts: structuredClone(open.sim.clearingPriceShifts()),
      message: `Clearing price shift ${stored.shift_id} set: clearing prices ${stored.shift} higher from ${stored.start_date} to ${stored.end_date}`,
    };
  },
  clear(open, shiftId) {
    const left = open.sim.clearClearingPriceShifts(shiftId, open.nowMs);
    return {
      success: true,
      clearing_price_shifts: left,
      message: shiftId === undefined ? 'Every clearing price shift cleared' : `Clearing price shift ${shiftId} cleared`,
    };
  },
};

export function handleClearingPriceShift(
  params: Json,
  market: { tenantId: string; seed: SeasonSeed },
  principal: string | undefined,
): Promise<Json> {
  return handleFaultScenario(params, market, principal, SPEC);
}
