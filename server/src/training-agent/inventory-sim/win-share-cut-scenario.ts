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

/** The params each operation accepts; any other key is refused, so a misspelt scope never widens a cut. */
const ALLOWED_PARAMS: Readonly<Record<'set' | 'clear', readonly string[]>> = {
  set: ['operation', 'cut_id', 'win_share', 'start_date', 'end_date', ...SCOPE_FIELDS],
  clear: ['operation', 'cut_id'],
};

const ENGINE_ERROR_CODES: Readonly<Record<string, string>> = {
  INVALID_WIN_SHARE_CUT: 'INVALID_PARAMS',
  WIN_SHARE_CUT_LOCKED: 'INVALID_TRANSITION',
};

type Request =
  | { operation: 'set'; input: WinShareCutInput }
  | { operation: 'clear'; cutId: string | undefined };

/** What the params ask for, or the failure naming the param that is not the right shape. */
type Parsed = { request: Request } | { failure: Json };

function failure(error: string, detail: string): Json {
  return { success: false, error, error_detail: detail };
}

function invalidParams(detail: string): Parsed {
  return { failure: failure('INVALID_PARAMS', detail) };
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? value as string[] : undefined;
}

function parseParams(params: Json): Parsed {
  const operation = params.operation;
  if (operation !== 'set' && operation !== 'clear') return invalidParams('params.operation must be "set" or "clear"');
  const stray = Object.keys(params).find(key => !ALLOWED_PARAMS[operation].includes(key));
  if (stray !== undefined) {
    return invalidParams(`params.${stray} is not a param of the ${operation} operation; it takes ${ALLOWED_PARAMS[operation].join(', ')}`);
  }

  if (operation === 'clear') {
    if (params.cut_id !== undefined && typeof params.cut_id !== 'string') return invalidParams('params.cut_id must be a string');
    return { request: { operation, cutId: params.cut_id } };
  }

  const { cut_id, win_share, start_date, end_date } = params;
  if (typeof cut_id !== 'string') return invalidParams('params.cut_id must be a string');
  if (typeof win_share !== 'number') return invalidParams('params.win_share must be a number');
  if (typeof start_date !== 'string') return invalidParams('params.start_date must be a string');
  if (typeof end_date !== 'string') return invalidParams('params.end_date must be a string');
  const input: WinShareCutInput = { cut_id, win_share, start_date, end_date };
  for (const field of SCOPE_FIELDS) {
    if (params[field] === undefined) continue;
    const ids = stringList(params[field]);
    if (!ids) return invalidParams(`params.${field} must be an array of ids`);
    input[field] = ids;
  }
  return { request: { operation, input } };
}

export async function handleWinShareCut(
  params: Json,
  market: { tenantId: string; seed: SeasonSeed },
  principal: string | undefined,
): Promise<Json> {
  const parsed = parseParams(params);
  if ('failure' in parsed) return parsed.failure;
  const { request } = parsed;

  const open = await openMarket(market.tenantId, market.seed, principal);
  try {
    if (request.operation === 'set') {
      const cut = open.sim.setWinShareCut(request.input, open.nowMs);
      open.save();
      return {
        success: true,
        win_share_cut: cut,
        win_share_cuts: structuredClone(open.sim.winShareCuts()),
        message: `Win share cut ${cut.cut_id} set: auction lines keep ${cut.win_share} of their wins from ${cut.start_date} to ${cut.end_date}`,
      };
    }
    const { cutId } = request;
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
