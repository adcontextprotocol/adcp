/**
 * The `reporting_gap` controller scenario, served by the inventory tenants.
 * It pauses the caller's delivery reports over a window of days, as if the
 * seller's reporting had an outage:
 *
 *   { "scenario": "reporting_gap", "params": { "operation": "set", "gap_id": "outage-1", "start_date": "2027-03-13", "end_date": "2027-03-15" } }
 *   { "scenario": "reporting_gap", "params": { "operation": "clear", "gap_id": "outage-1" } }
 *
 * Both dates are required and inclusive, and a gap covers 1 to 7 days. On the
 * sandbox days it covers the delivery a buyer reads stops advancing; delivery,
 * spend and pacing carry on, and the first read after the gap carries every
 * day it held back. It is sandbox-only and changes the caller's market on this
 * tenant only. A gap's `start_date` must be after the sandbox day (the first
 * day not yet run), so a gap never holds back a report the buyer could already
 * read; a start on or before the sandbox day is refused as INVALID_TRANSITION,
 * and such a gap cannot be cleared once the sandbox day has reached its start.
 * The gap shows up in `simulation_truth` and nowhere on the AdCP reads.
 */
import type { ReportingGapInput, SeasonSeed } from './engine/index.js';
import { handleFaultScenario, invalidParams, type FaultScenarioSpec, type Json } from './fault-scenario.js';

export const REPORTING_GAP_SCENARIO = 'reporting_gap';

const SPEC: FaultScenarioSpec<ReportingGapInput> = {
  idParam: 'gap_id',
  allowed: {
    set: ['operation', 'gap_id', 'start_date', 'end_date'],
    clear: ['operation', 'gap_id'],
  },
  errorCodes: {
    INVALID_REPORTING_GAP: 'INVALID_PARAMS',
    REPORTING_GAP_LOCKED: 'INVALID_TRANSITION',
  },
  parseSet(params) {
    const { gap_id, start_date, end_date } = params;
    if (typeof gap_id !== 'string') return invalidParams('params.gap_id must be a string');
    if (typeof start_date !== 'string') return invalidParams('params.start_date must be a string');
    if (typeof end_date !== 'string') return invalidParams('params.end_date must be a string');
    return { input: { gap_id, start_date, end_date } };
  },
  set(open, input) {
    const gap = open.sim.setReportingGap(input, open.nowMs);
    return {
      success: true,
      reporting_gap: gap,
      reporting_gaps: structuredClone(open.sim.reportingGaps()),
      message: `Reporting gap ${gap.gap_id} set: delivery reports pause from ${gap.start_date} to ${gap.end_date} and the held days are reported in full on the day after`,
    };
  },
  clear(open, gapId) {
    const left = open.sim.clearReportingGaps(gapId, open.nowMs);
    return {
      success: true,
      reporting_gaps: left,
      message: gapId === undefined ? 'Every reporting gap cleared' : `Reporting gap ${gapId} cleared`,
    };
  },
};

export function handleReportingGap(
  params: Json,
  market: { tenantId: string; seed: SeasonSeed },
  principal: string | undefined,
): Promise<Json> {
  return handleFaultScenario(params, market, principal, SPEC);
}
