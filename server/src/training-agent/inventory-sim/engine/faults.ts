/**
 * Rules shared by the sandbox faults a market holds in an id-ordered list:
 * adding one, retrying it, refusing a start the clock has passed, capping the list and
 * removing entries before they start. The lists are pure data; the caller
 * stores what these return.
 */
import { EngineError, type EngineErrorCode } from './errors.js';

/** What the rules need to know about one kind of fault. */
export interface FaultSpec<F> {
  /** Names the fault in messages, as the start of a sentence: "Win share cut". */
  name: string;
  /** Names several faults in messages: "win share cuts". */
  plural: string;
  /** Most faults of this kind a market holds. */
  max: number;
  idOf(fault: F): string;
  startDateOf(fault: F): string;
  /** The fault's params as one comparable string; anything the engine fills in as it runs is not a param. */
  paramsOf(fault: F): string;
  /** Raised for a list that is full. */
  invalidCode: EngineErrorCode;
  /** Raised for a changed duplicate, a start the clock has passed and clearing a started fault. */
  lockedCode: EngineErrorCode;
}

/** Where the market's clock stands: which faults have started, and what refusing a late start says. */
export interface FaultClock<F> {
  hasStarted(fault: F): boolean;
  /** The message for a fault whose start has started. */
  lateStartMessage(fault: F): string;
}

const byId = <F>(spec: FaultSpec<F>) => (a: F, b: F): number => (spec.idOf(a) < spec.idOf(b) ? -1 : 1);

/**
 * The list with `fault` added, in id order, and the fault it holds. An id that
 * exists with the same params is a no-op and returns the held fault, whatever
 * the clock says; the same id with other params is refused, as is a fault that
 * starts too late for the clock (`lateStartMessage`) or a full list.
 */
export function addFault<F>(
  list: readonly F[],
  fault: F,
  spec: FaultSpec<F>,
  clock: FaultClock<F>,
): { list: F[]; fault: F } {
  const id = spec.idOf(fault);
  const existing = list.find(candidate => spec.idOf(candidate) === id);
  if (existing) {
    if (spec.paramsOf(existing) === spec.paramsOf(fault)) return { list: [...list], fault: existing };
    throw new EngineError(spec.lockedCode, `${spec.name} ${id} already exists with other params`);
  }
  if (clock.hasStarted(fault)) throw new EngineError(spec.lockedCode, clock.lateStartMessage(fault));
  if (list.length >= spec.max) {
    throw new EngineError(spec.invalidCode, `A market holds at most ${spec.max} ${spec.plural}`);
  }
  return { list: [...list, fault].sort(byId(spec)), fault };
}

/**
 * The list left after removing the fault named `id`, or every fault when `id`
 * is undefined. A fault that has started cannot be removed, and nothing is
 * removed if any named fault has. An id with no fault is not an error.
 */
export function removeFaults<F>(list: readonly F[], id: string | undefined, spec: FaultSpec<F>, clock: Pick<FaultClock<F>, 'hasStarted'>): F[] {
  const doomed = list.filter(fault => id === undefined || spec.idOf(fault) === id);
  const started = doomed.find(fault => clock.hasStarted(fault));
  if (started) throw new EngineError(spec.lockedCode, `${spec.name} ${spec.idOf(started)} has started and cannot be cleared`);
  return list.filter(fault => !doomed.includes(fault));
}
