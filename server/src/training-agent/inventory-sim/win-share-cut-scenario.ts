/**
 * The `win_share_cut` controller scenario, served by the inventory tenants.
 * It makes the caller's auction lines win a fraction of what they normally
 * win over a window of days, as if outbid:
 *
 *   { "scenario": "win_share_cut", "params": { "operation": "set", "cut_id": "outbid-1", "win_share": 0.55, "start_date": "2027-03-11", "end_date": "2027-03-31", "placement_ids": ["leaderboard"] } }
 *   { "scenario": "win_share_cut", "params": { "operation": "clear", "cut_id": "outbid-1" } }
 *
 * It is sandbox-only and changes the caller's market on this tenant only. The
 * market is opened caught up to the clock, and saved only when the engine
 * accepts the change. The cut shows up in `simulation_truth` and nowhere on
 * the AdCP reads.
 */
import { EngineError, type SeasonSeed, type WinShareCutInput } from './engine/index.js';
import { openMarket } from './market-store.js';

export const WIN_SHARE_CUT_SCENARIO = 'win_share_cut';

type Json = Record<string, unknown>;

const SCOPE_FIELDS = ['placement_ids', 'property_ids', 'region_ids'] as const;

const ENGINE_ERROR_CODES: Readonly<Record<string, string>> = {
  INVALID_WIN_SHARE_CUT: 'INVALID_PARAMS',
  WIN_SHARE_CUT_LOCKED: 'INVALID_TRANSITION',
};

function failure(error: string, detail: string): Json {
  return { success: false, error, error_detail: detail };
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? value as string[] : undefined;
}

/** The cut a `set` describes, or the failure naming the field that is not the right shape. */
function parseSet(params: Json): WinShareCutInput | Json {
  for (const field of ['cut_id', 'start_date', 'end_date'] as const) {
    if (typeof params[field] !== 'string') return failure('INVALID_PARAMS', `params.${field} must be a string`);
  }
  if (typeof params.win_share !== 'number') return failure('INVALID_PARAMS', 'params.win_share must be a number');
  const input: WinShareCutInput = {
    cut_id: params.cut_id as string,
    win_share: params.win_share,
    start_date: params.start_date as string,
    end_date: params.end_date as string,
  };
  for (const field of SCOPE_FIELDS) {
    if (params[field] === undefined) continue;
    const ids = stringList(params[field]);
    if (!ids) return failure('INVALID_PARAMS', `params.${field} must be an array of ids`);
    input[field] = ids;
  }
  return input;
}

export async function handleWinShareCut(
  params: Json,
  market: { tenantId: string; seed: SeasonSeed },
  principal: string | undefined,
): Promise<Json> {
  const operation = params.operation;
  if (operation !== 'set' && operation !== 'clear') {
    return failure('INVALID_PARAMS', 'params.operation must be "set" or "clear"');
  }
  let input: WinShareCutInput | undefined;
  if (operation === 'set') {
    const parsed = parseSet(params);
    if ('success' in parsed) return parsed;
    input = parsed as WinShareCutInput;
  } else if (params.cut_id !== undefined && typeof params.cut_id !== 'string') {
    return failure('INVALID_PARAMS', 'params.cut_id must be a string');
  }

  const open = await openMarket(market.tenantId, market.seed, principal);
  try {
    if (input) {
      const cut = open.sim.setWinShareCut(input, open.nowMs);
      open.save();
      return {
        success: true,
        win_share_cut: cut,
        win_share_cuts: structuredClone(open.sim.winShareCuts()),
        message: `Win share cut ${cut.cut_id} set: auction lines keep ${cut.win_share} of their wins from ${cut.start_date} to ${cut.end_date}`,
      };
    }
    const cutId = params.cut_id as string | undefined;
    const left = open.sim.clearWinShareCuts(cutId, open.nowMs);
    open.save();
    return {
      success: true,
      win_share_cuts: left,
      message: cutId === undefined ? 'Every win share cut cleared' : `Win share cut ${cutId} cleared`,
    };
  } catch (error) {
    const code = error instanceof EngineError ? ENGINE_ERROR_CODES[error.code] : undefined;
    if (code) return failure(code, (error as Error).message);
    throw error;
  }
}
