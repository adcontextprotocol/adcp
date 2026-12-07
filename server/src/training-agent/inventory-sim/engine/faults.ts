/**
 * Rules shared by the sandbox faults a market holds in an id-ordered list:
 * adding one, retrying it, refusing a start the clock has passed, capping the list and
 * removing entries before they start. The lists are pure data; the caller
 * stores what these return. Also the delivery-type scope a fault takes: which
 * lines it hits, by the delivery type of the line's product.
 */
import { EngineError, type EngineErrorCode } from './errors.js';
import type { Booking } from './types.js';

/** The delivery type of a line's product: auction lines are `non_guaranteed`; goal and share-of-voice lines are `guaranteed`. */
export type FaultDeliveryType = 'non_guaranteed' | 'guaranteed';

const FAULT_DELIVERY_TYPES: readonly FaultDeliveryType[] = ['non_guaranteed', 'guaranteed'];

/** The scope of a fault that names none. */
export const DEFAULT_FAULT_DELIVERY_TYPES: readonly FaultDeliveryType[] = ['non_guaranteed'];

/** How an entry is named in a refusal: a short string is quoted, anything else is named by its type, so a long or nested value is never echoed whole. */
function describeEntry(entry: unknown): string {
  if (typeof entry === 'string') return entry.length <= 40 ? JSON.stringify(entry) : `${JSON.stringify(entry.slice(0, 40))}...`;
  if (entry === null) return 'null';
  return Array.isArray(entry) ? 'an array' : `a ${typeof entry}`;
}

/**
 * The delivery types a caller's `delivery_types` names. An omitted value is the
 * default scope. Anything else must be a non-empty array of distinct delivery
 * types; a value that is not is refused whole, never filtered. The array is
 * returned as given, so what a caller sent is what is stored and echoed.
 */
export function parseDeliveryTypes(value: unknown): { types: FaultDeliveryType[] } | { error: string } {
  if (value === undefined) return { types: [...DEFAULT_FAULT_DELIVERY_TYPES] };
  const allowed = FAULT_DELIVERY_TYPES.map(type => `"${type}"`).join(' or ');
  if (!Array.isArray(value) || value.length === 0) {
    return { error: `delivery_types must be a non-empty array of ${allowed}` };
  }
  const seen = new Set<unknown>();
  for (const entry of value) {
    if (typeof entry !== 'string' || !(FAULT_DELIVERY_TYPES as readonly string[]).includes(entry)) {
      return { error: `delivery_types must hold only ${allowed}, got ${describeEntry(entry)}` };
    }
    if (seen.has(entry)) return { error: `delivery_types must not repeat ${describeEntry(entry)}` };
    seen.add(entry);
  }
  return { types: [...(value as FaultDeliveryType[])] };
}

/** A scope as one comparable string: the same set in any order is the same params. A fault with no scope has the default one. */
export function deliveryTypesKey(types: readonly FaultDeliveryType[] | undefined): string {
  return [...(types ?? DEFAULT_FAULT_DELIVERY_TYPES)].sort().join(',');
}

/** The delivery type a booking's product has. */
export function bookingDeliveryType(booking: Pick<Booking, 'kind'>): FaultDeliveryType {
  return booking.kind === 'auction' ? 'non_guaranteed' : 'guaranteed';
}

/** Whether a fault's scope lists `deliveryType`. A fault with no scope has the default one. */
export function faultListsType(fault: { delivery_types?: readonly FaultDeliveryType[] }, deliveryType: FaultDeliveryType): boolean {
  return (fault.delivery_types ?? DEFAULT_FAULT_DELIVERY_TYPES).includes(deliveryType);
}

/** Whether a fault's scope lists the delivery type of `booking`. */
export function faultHits(fault: { delivery_types?: readonly FaultDeliveryType[] }, booking: Pick<Booking, 'kind'>): boolean {
  return faultListsType(fault, bookingDeliveryType(booking));
}

/** What the rules need to know about one kind of fault. */
export interface FaultSpec<F> {
  /** Names the fault in messages, as the start of a sentence: "Win share cut". */
  name: string;
  /** Names several faults in messages: "win share cuts". */
  plural: string;
  /** Most faults of this kind a market holds. */
  max: number;
  idOf(fault: F): string;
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
  /** The refusal message for a fault whose start the clock has passed. */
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
