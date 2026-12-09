/**
 * The one-time, maintainer-approved local exception to the sealed direct
 * full-suite Google dispatch (docs/runbooks/addie-gemini-direct.md).
 *
 * Direct full-suite Google dispatch stays sealed to the matched-v4 authority.
 * This gate unseals exactly two cells of exactly one suite, only when the
 * operator names the approval in the environment, only before the approval
 * expires, and only under a per-cell provider hard stop small enough that the
 * pair cannot exceed the approved Gemini spend. It grants nothing else: other
 * cells, other suites, the OpenAI candidate path and the Gemini ablation stay
 * sealed, and production model selection is untouched.
 */
import { GOOGLE_LOCAL_DIRECT_FULL_SUITE_EXCEPTION_ID } from '../model-providers/google-generate-content-provider.js';
import type { FixedTraceDirectFullSuiteGenerationCellId } from './fixed-trace-runner.js';
import { FIXED_TRACE_SUITE, FIXED_TRACE_SUITE_VERSION, fixedTraceSuiteSha256 } from './fixed-trace-suite.js';

/** The operator sets this to the approval identifier, and nothing else. */
export const FIXED_TRACE_LOCAL_GOOGLE_EXCEPTION_ENV = 'ADDIE_EVAL_LOCAL_GOOGLE_EXCEPTION';

export const FIXED_TRACE_LOCAL_GOOGLE_EXCEPTION = Object.freeze({
  id: GOOGLE_LOCAL_DIRECT_FULL_SUITE_EXCEPTION_ID,
  approvedOn: '2026-12-09',
  /** Exclusive. A later run needs a new, separately reviewed approval. */
  expiresBefore: '2027-02-01T00:00:00.000Z',
  provider: 'google' as const,
  cells: Object.freeze([
    'generation:google:gemini-3.8-flash:low',
    'generation:google:gemini-4-hydrogen:low',
  ] as const satisfies readonly FixedTraceDirectFullSuiteGenerationCellId[]),
  suiteVersion: 'addie-fixed-traces-v32',
  suiteSha256: '5f7f0a6d653a4757991728a1d9de8aee69b40d580dafb65e98941c1f9e3fea83',
  suiteLength: 32,
  /** Total Gemini spend approved for the whole A/B pair (one capped key). */
  maxGeminiSpendUsd: 50,
  /**
   * Per-cell provider hard stop ceiling. Two cells at this ceiling cannot
   * exceed `maxGeminiSpendUsd` together, in either order, without any ledger
   * shared between the two processes.
   */
  maxHardStopUsdPerCell: 25,
});

export type FixedTraceLocalGoogleExceptionCellId = typeof FIXED_TRACE_LOCAL_GOOGLE_EXCEPTION.cells[number];

export interface FixedTraceLocalGoogleExceptionScope {
  readonly exceptionId: string;
  readonly cellId: FixedTraceLocalGoogleExceptionCellId;
  readonly provider: 'google';
  readonly hardStopUsd: number;
  readonly maxGeminiSpendUsd: number;
  readonly maxHardStopUsdPerCell: number;
  readonly suiteVersion: string;
  readonly suiteSha256: string;
  readonly expiresBefore: string;
}

/** A module-branded grant; only `admitFixedTraceLocalGoogleException` mints one. */
export interface FixedTraceLocalGoogleExceptionGrant extends FixedTraceLocalGoogleExceptionScope {
  readonly approvalPresent: true;
}

const grants = new WeakSet<object>();

/**
 * Validates everything except the operator's approval. Validate-only uses
 * this, so the free plan can be printed without the approval present.
 */
export function fixedTraceLocalGoogleExceptionScope(input: Readonly<{
  cellId: string;
  hardStopUsd: number;
  now?: Date;
}>): FixedTraceLocalGoogleExceptionScope {
  const exception = FIXED_TRACE_LOCAL_GOOGLE_EXCEPTION;
  if (!(exception.cells as readonly string[]).includes(input.cellId)) {
    throw new Error(`The local Google exception covers only ${exception.cells.join(' and ')}; every other cell stays sealed to the matched-v4 authority`);
  }
  if (FIXED_TRACE_SUITE_VERSION !== exception.suiteVersion
    || FIXED_TRACE_SUITE.length !== exception.suiteLength
    || fixedTraceSuiteSha256(FIXED_TRACE_SUITE) !== exception.suiteSha256) {
    throw new Error('The local Google exception is bound to a different fixed-trace suite');
  }
  if (!Number.isFinite(input.hardStopUsd) || input.hardStopUsd <= 0 || input.hardStopUsd > exception.maxHardStopUsdPerCell) {
    throw new RangeError(`The local Google exception requires a positive --hard-stop-usd no greater than ${exception.maxHardStopUsdPerCell}`);
  }
  const now = (input.now ?? new Date()).getTime();
  if (!Number.isFinite(now) || now >= Date.parse(exception.expiresBefore)) {
    throw new Error('The local Google exception has expired; a new approval is required');
  }
  return Object.freeze({
    exceptionId: exception.id,
    cellId: input.cellId as FixedTraceLocalGoogleExceptionCellId,
    provider: exception.provider,
    hardStopUsd: input.hardStopUsd,
    maxGeminiSpendUsd: exception.maxGeminiSpendUsd,
    maxHardStopUsdPerCell: exception.maxHardStopUsdPerCell,
    suiteVersion: exception.suiteVersion,
    suiteSha256: exception.suiteSha256,
    expiresBefore: exception.expiresBefore,
  });
}

/** The execute gate: the scope above plus the operator's exact approval. */
export function admitFixedTraceLocalGoogleException(input: Readonly<{
  environment: Readonly<Record<string, string | undefined>>;
  cellId: string;
  hardStopUsd: number;
  now?: Date;
}>): FixedTraceLocalGoogleExceptionGrant {
  if (input.environment[FIXED_TRACE_LOCAL_GOOGLE_EXCEPTION_ENV] !== FIXED_TRACE_LOCAL_GOOGLE_EXCEPTION.id) {
    throw new Error(`Direct full-suite Google dispatch is sealed to the matched-v4 authority; the one-time local exception requires ${FIXED_TRACE_LOCAL_GOOGLE_EXCEPTION_ENV} set to its approval identifier`);
  }
  const scope = fixedTraceLocalGoogleExceptionScope(input);
  const grant: FixedTraceLocalGoogleExceptionGrant = Object.freeze({ ...scope, approvalPresent: true as const });
  grants.add(grant);
  return grant;
}

export function isFixedTraceLocalGoogleExceptionGrant(value: unknown): value is FixedTraceLocalGoogleExceptionGrant {
  return typeof value === 'object' && value !== null && grants.has(value);
}
