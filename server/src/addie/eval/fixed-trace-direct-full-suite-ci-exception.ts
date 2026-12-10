/**
 * The one-time, maintainer-approved exception to the sealed direct full-suite
 * Google dispatch (docs/runbooks/addie-gemini-direct.md).
 *
 * Direct full-suite Google dispatch stays sealed to the matched-v4 authority.
 * This gate unseals exactly two cells of exactly one suite, and only inside
 * the manually dispatched `addie-eval-hydrogen-ab.yml` workflow run from
 * `main`, which sets the approval identifier itself. It refuses on a laptop.
 * Every admitted cell runs under a per-cell provider hard stop small enough
 * that the pair cannot exceed the approved Gemini spend. It grants nothing
 * else: other cells, other suites, the OpenAI candidate path and the Gemini
 * ablation stay sealed, and production model selection is untouched.
 */
import { GOOGLE_CI_DIRECT_FULL_SUITE_EXCEPTION_ID } from '../model-providers/google-generate-content-provider.js';
import type { FixedTraceDirectFullSuiteGenerationCellId } from './fixed-trace-runner.js';
import { FIXED_TRACE_SUITE, FIXED_TRACE_SUITE_VERSION, fixedTraceSuiteSha256 } from './fixed-trace-suite.js';

/** Set by the workflow itself to the approval identifier, and nothing else. */
export const FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV = 'ADDIE_EVAL_GOOGLE_EXCEPTION';

export const FIXED_TRACE_CI_GOOGLE_EXCEPTION = Object.freeze({
  id: GOOGLE_CI_DIRECT_FULL_SUITE_EXCEPTION_ID,
  approvedOn: '2026-12-09',
  /** Exclusive. A later run needs a new, separately reviewed approval. */
  expiresBefore: '2027-02-01T00:00:00.000Z',
  provider: 'google' as const,
  /** The only workflow run that may dispatch: this file, on main, by hand. */
  repository: 'adcontextprotocol/adcp',
  workflowRef: 'adcontextprotocol/adcp/.github/workflows/addie-eval-hydrogen-ab.yml@refs/heads/main',
  eventName: 'workflow_dispatch',
  cells: Object.freeze([
    'generation:google:gemini-3.8-flash:low',
    'generation:google:gemini-4-hydrogen:low',
  ] as const satisfies readonly FixedTraceDirectFullSuiteGenerationCellId[]),
  suiteVersion: 'addie-fixed-traces-v32',
  suiteSha256: '5f7f0a6d653a4757991728a1d9de8aee69b40d580dafb65e98941c1f9e3fea83',
  suiteLength: 32,
  /** Total Gemini spend approved for the whole A/B pair. */
  maxGeminiSpendUsd: 50,
  /**
   * Per-cell provider hard stop ceiling. Two cells at this ceiling cannot
   * exceed `maxGeminiSpendUsd` together, in either order, without any ledger
   * shared between the two processes.
   */
  maxHardStopUsdPerCell: 25,
});

export type FixedTraceCiGoogleExceptionCellId = typeof FIXED_TRACE_CI_GOOGLE_EXCEPTION.cells[number];

export interface FixedTraceCiGoogleExceptionScope {
  readonly exceptionId: string;
  readonly cellId: FixedTraceCiGoogleExceptionCellId;
  readonly provider: 'google';
  readonly hardStopUsd: number;
  readonly maxGeminiSpendUsd: number;
  readonly maxHardStopUsdPerCell: number;
  readonly suiteVersion: string;
  readonly suiteSha256: string;
  readonly expiresBefore: string;
}

/** A module-branded grant; only `admitFixedTraceCiGoogleException` mints one. */
export interface FixedTraceCiGoogleExceptionGrant extends FixedTraceCiGoogleExceptionScope {
  readonly workflowRef: string;
}

const grants = new WeakSet<object>();

/**
 * Validates the cell, suite, hard stop and expiry, but not where it runs.
 * Validate-only uses this, so the free plan can be printed anywhere.
 */
export function fixedTraceCiGoogleExceptionScope(input: Readonly<{
  cellId: string;
  hardStopUsd: number;
  now?: Date;
}>): FixedTraceCiGoogleExceptionScope {
  const exception = FIXED_TRACE_CI_GOOGLE_EXCEPTION;
  if (!(exception.cells as readonly string[]).includes(input.cellId)) {
    throw new Error(`The Hydrogen A/B exception covers only ${exception.cells.join(' and ')}; every other cell stays sealed to the matched-v4 authority`);
  }
  if (FIXED_TRACE_SUITE_VERSION !== exception.suiteVersion
    || FIXED_TRACE_SUITE.length !== exception.suiteLength
    || fixedTraceSuiteSha256(FIXED_TRACE_SUITE) !== exception.suiteSha256) {
    throw new Error('The Hydrogen A/B exception is bound to a different fixed-trace suite');
  }
  if (!Number.isFinite(input.hardStopUsd) || input.hardStopUsd <= 0 || input.hardStopUsd > exception.maxHardStopUsdPerCell) {
    throw new RangeError(`The Hydrogen A/B exception requires a positive --hard-stop-usd no greater than ${exception.maxHardStopUsdPerCell}`);
  }
  const now = (input.now ?? new Date()).getTime();
  if (!Number.isFinite(now) || now >= Date.parse(exception.expiresBefore)) {
    throw new Error('The Hydrogen A/B exception has expired; a new approval is required');
  }
  return Object.freeze({
    exceptionId: exception.id,
    cellId: input.cellId as FixedTraceCiGoogleExceptionCellId,
    provider: exception.provider,
    hardStopUsd: input.hardStopUsd,
    maxGeminiSpendUsd: exception.maxGeminiSpendUsd,
    maxHardStopUsdPerCell: exception.maxHardStopUsdPerCell,
    suiteVersion: exception.suiteVersion,
    suiteSha256: exception.suiteSha256,
    expiresBefore: exception.expiresBefore,
  });
}

/**
 * The execute gate: the scope above, inside the approved workflow only.
 * These are the runner-provided GitHub Actions variables; together with the
 * repository secrets existing only there, they keep execution off laptops.
 */
export function admitFixedTraceCiGoogleException(input: Readonly<{
  environment: Readonly<Record<string, string | undefined>>;
  cellId: string;
  hardStopUsd: number;
  now?: Date;
}>): FixedTraceCiGoogleExceptionGrant {
  const exception = FIXED_TRACE_CI_GOOGLE_EXCEPTION;
  const environment = input.environment;
  if (environment.GITHUB_ACTIONS !== 'true'
    || environment.GITHUB_REPOSITORY !== exception.repository
    || environment.GITHUB_EVENT_NAME !== exception.eventName
    || environment.GITHUB_WORKFLOW_REF !== exception.workflowRef) {
    throw new Error(`Direct full-suite Google dispatch is sealed to the matched-v4 authority; the one-time Hydrogen A/B runs only in the manually dispatched ${exception.workflowRef} workflow`);
  }
  if (environment[FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV] !== exception.id) {
    throw new Error(`Direct full-suite Google dispatch is sealed to the matched-v4 authority; the Hydrogen A/B workflow must set ${FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV} to its approval identifier`);
  }
  const scope = fixedTraceCiGoogleExceptionScope(input);
  const grant: FixedTraceCiGoogleExceptionGrant = Object.freeze({ ...scope, workflowRef: exception.workflowRef });
  grants.add(grant);
  return grant;
}

export function isFixedTraceCiGoogleExceptionGrant(value: unknown): value is FixedTraceCiGoogleExceptionGrant {
  return typeof value === 'object' && value !== null && grants.has(value);
}
