/**
 * The `conversion_cut` controller scenario, served by the inventory tenants.
 * It makes every line of the caller convert a fraction of what it normally
 * converts over a window of days, as if a landing page had broken:
 *
 *   { "scenario": "conversion_cut", "params": { "operation": "set", "cut_id": "landing-1", "conversion_factor": 0.15, "start_date": "2027-03-13", "end_date": "2027-03-31" } }
 *   { "scenario": "conversion_cut", "params": { "operation": "clear", "cut_id": "landing-1" } }
 *
 * `end_date` is optional: without it the cut runs to the last day of the
 * season. It is sandbox-only and changes the caller's market on this tenant
 * only. Impressions, spend and clicks are unchanged. Each line carries the
 * rounding remainder from one faulted day to the next, so a small factor still
 * removes conversions from a line that books only a few a day. The cut shows
 * up in `simulation_truth`, with the unrounded `lost_conversions` it has
 * removed, and nowhere on the AdCP reads.
 */
import type { ConversionCutInput, SeasonSeed } from './engine/index.js';
import { handleFaultScenario, invalidParams, type FaultScenarioSpec, type Json } from './fault-scenario.js';

export const CONVERSION_CUT_SCENARIO = 'conversion_cut';

const SPEC: FaultScenarioSpec<ConversionCutInput> = {
  idParam: 'cut_id',
  allowed: {
    set: ['operation', 'cut_id', 'conversion_factor', 'start_date', 'end_date'],
    clear: ['operation', 'cut_id'],
  },
  errorCodes: {
    INVALID_CONVERSION_CUT: 'INVALID_PARAMS',
    CONVERSION_CUT_LOCKED: 'INVALID_TRANSITION',
  },
  parseSet(params) {
    const { cut_id, conversion_factor, start_date, end_date } = params;
    if (typeof cut_id !== 'string') return invalidParams('params.cut_id must be a string');
    if (typeof conversion_factor !== 'number') return invalidParams('params.conversion_factor must be a number');
    if (typeof start_date !== 'string') return invalidParams('params.start_date must be a string');
    if (end_date === undefined) return { input: { cut_id, conversion_factor, start_date } };
    if (typeof end_date !== 'string') return invalidParams('params.end_date must be a string when given');
    return { input: { cut_id, conversion_factor, start_date, end_date } };
  },
  set(open, input) {
    const cut = open.sim.setConversionCut(input, open.nowMs);
    return {
      success: true,
      conversion_cut: cut,
      conversion_cuts: structuredClone(open.sim.conversionCuts()),
      message: `Conversion cut ${cut.cut_id} set: conversions fall to ${cut.conversion_factor} of normal from ${cut.start_date} to ${cut.end_date ?? 'the end of the season'}`,
    };
  },
  clear(open, cutId) {
    const left = open.sim.clearConversionCuts(cutId, open.nowMs);
    return {
      success: true,
      conversion_cuts: left,
      message: cutId === undefined ? 'Every conversion cut cleared' : `Conversion cut ${cutId} cleared`,
    };
  },
};

export function handleConversionCut(
  params: Json,
  market: { tenantId: string; seed: SeasonSeed },
  principal: string | undefined,
): Promise<Json> {
  return handleFaultScenario(params, market, principal, SPEC);
}
