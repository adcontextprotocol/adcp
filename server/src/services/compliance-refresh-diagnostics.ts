/**
 * Log fields for a failed compliance refresh admission.
 *
 * The refresh route answers most failures with a generic 503, and the
 * authorization layer deliberately folds unexpected lookup faults into
 * `authorization_unavailable`. Both are right for the requester and useless
 * for whoever has to find the fault, so the log line carries the original
 * error's identity: its class, its code (a PostgreSQL SQLSTATE when it came
 * from the database), the database object involved, and the same for the
 * error it wraps. `detail` is left out because PostgreSQL puts row values in it.
 */
export type RefreshAdmissionStage =
  | 'validate'
  | 'resolve_owner'
  | 'capture_authorization'
  | 'enqueue'
  | 'respond';

export interface RefreshAdmissionErrorDetails {
  error_name?: string;
  error_code?: string;
  error_message?: string;
  pg_constraint?: string;
  pg_table?: string;
  pg_routine?: string;
  cause_name?: string;
  cause_code?: string;
  cause_message?: string;
}

const MAX_MESSAGE_LENGTH = 500;

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, MAX_MESSAGE_LENGTH) : undefined;
}

function describe(error: unknown): {
  name?: string;
  code?: string;
  message?: string;
  constraint?: string;
  table?: string;
  routine?: string;
} {
  if (!error || typeof error !== 'object') {
    return { message: stringField(typeof error === 'string' ? error : undefined) };
  }
  const record = error as Record<string, unknown>;
  return {
    name: error instanceof Error ? error.name : stringField(record.name),
    code: stringField(record.code),
    message: stringField(record.message),
    constraint: stringField(record.constraint),
    table: stringField(record.table),
    routine: stringField(record.routine),
  };
}

export function refreshAdmissionErrorDetails(error: unknown): RefreshAdmissionErrorDetails {
  const outer = describe(error);
  const cause = error && typeof error === 'object' && 'cause' in error
    ? describe((error as { cause?: unknown }).cause)
    : {};
  const details: RefreshAdmissionErrorDetails = {
    error_name: outer.name,
    error_code: outer.code,
    error_message: outer.message,
    pg_constraint: outer.constraint ?? cause.constraint,
    pg_table: outer.table ?? cause.table,
    pg_routine: outer.routine ?? cause.routine,
    cause_name: cause.name,
    cause_code: cause.code,
    cause_message: cause.message,
  };
  return Object.fromEntries(
    Object.entries(details).filter(([, value]) => value !== undefined),
  ) as RefreshAdmissionErrorDetails;
}
