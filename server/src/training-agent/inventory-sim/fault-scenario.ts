/**
 * The request handling the sandbox fault scenarios share: a `set` or `clear`
 * operation on a market's list of one kind of fault. A fault scenario is a
 * `FaultScenarioSpec`: the params it allows, how its `set` params become an
 * engine input, which engine calls it makes and what it replies.
 *
 * The handler checks the operation, refuses any param the operation does not
 * allow, opens the caller's market caught up to the clock, and saves it only
 * when the engine accepts the change. A fault shows up in `simulation_truth`
 * and nowhere on the AdCP reads.
 */
import { EngineError, type SeasonSeed } from './engine/index.js';
import { openMarket, type OpenMarket } from './market-store.js';

export type Json = Record<string, unknown>;

/** What a `set` asks for, or the failure naming the param that is not the right shape. */
export type ParsedInput<Input> = { input: Input } | { failure: Json };

export interface FaultScenarioSpec<Input> {
  /** The param that names a fault: `cut_id`. */
  idParam: string;
  /** The params each operation accepts; any other key is refused. */
  allowed: Readonly<Record<'set' | 'clear', readonly string[]>>;
  /** Engine error code to controller error code. A code missing here is not an expected failure and is rethrown. */
  errorCodes: Readonly<Record<string, string>>;
  /** The engine input for a `set`, from params that already passed the allowed-key check. */
  parseSet(params: Json): ParsedInput<Input>;
  /** Make the engine's change for a `set` and build the reply. */
  set(open: OpenMarket, input: Input): Json;
  /** Make the engine's change for a `clear` of one fault, or every fault when `id` is undefined, and build the reply. */
  clear(open: OpenMarket, id: string | undefined): Json;
}

export function failure(error: string, detail: string): Json {
  return { success: false, error, error_detail: detail };
}

export function invalidParams(detail: string): { failure: Json } {
  return { failure: failure('INVALID_PARAMS', detail) };
}

export async function handleFaultScenario<Input>(
  params: Json,
  market: { tenantId: string; seed: SeasonSeed },
  principal: string | undefined,
  spec: FaultScenarioSpec<Input>,
): Promise<Json> {
  const operation = params.operation;
  if (operation !== 'set' && operation !== 'clear') return failure('INVALID_PARAMS', 'params.operation must be "set" or "clear"');
  const stray = Object.keys(params).find(key => !spec.allowed[operation].includes(key));
  if (stray !== undefined) {
    return failure('INVALID_PARAMS', `params.${stray} is not a param of the ${operation} operation; it takes ${spec.allowed[operation].join(', ')}`);
  }

  let input: Input | undefined;
  let clearId: string | undefined;
  if (operation === 'set') {
    const parsed = spec.parseSet(params);
    if ('failure' in parsed) return parsed.failure;
    input = parsed.input;
  } else {
    const id = params[spec.idParam];
    if (id !== undefined && typeof id !== 'string') return failure('INVALID_PARAMS', `params.${spec.idParam} must be a string`);
    clearId = id;
  }

  const open = await openMarket(market.tenantId, market.seed, principal);
  try {
    const reply = operation === 'set' ? spec.set(open, input as Input) : spec.clear(open, clearId);
    open.save();
    return reply;
  } catch (error) {
    const code = error instanceof EngineError ? spec.errorCodes[error.code] : undefined;
    if (code) return failure(code, (error as Error).message);
    throw error;
  }
}
