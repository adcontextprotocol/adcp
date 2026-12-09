/**
 * Maintainer-approved exceptions to the sealed direct full-suite candidate
 * dispatch (docs/runbooks/addie-gemini-direct.md). The `Google` in the names
 * is historical: the first approval covered only Gemini candidates.
 *
 * Direct full-suite Google dispatch stays sealed to the matched-v4 authority.
 * Each approval unseals exactly its listed cells of exactly one suite, and
 * only inside the manually dispatched `addie-eval-hydrogen-ab.yml` workflow
 * run from `main`, which sets the approval identifier itself. It refuses on
 * a laptop. Every admitted cell runs under a per-cell hard stop on its
 * candidate's provider, small enough that the approval's cells cannot exceed
 * its approved spend for that provider. An approval grants nothing else:
 * other cells, other suites, the OpenAI candidate path and the Gemini
 * ablation stay sealed, and production model selection is untouched.
 */
import {
  GOOGLE_CI_DIRECT_FULL_SUITE_EXCEPTION_ID,
  GOOGLE_CI_SONNET_HYDROGEN_EXCEPTION_ID,
} from '../model-providers/google-generate-content-provider.js';
import type { FixedTraceDirectFullSuiteGenerationCellId } from './fixed-trace-runner.js';
import { FIXED_TRACE_SUITE, FIXED_TRACE_SUITE_VERSION, fixedTraceSuiteSha256 } from './fixed-trace-suite.js';

/**
 * Set by the workflow itself to the approval identifier of the option being
 * run, and nothing else. The name predates the Anthropic candidate approval.
 */
export const FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV = 'ADDIE_EVAL_GOOGLE_EXCEPTION';

type ExceptionProvider = 'google' | 'anthropic';

interface FixedTraceCiException {
  readonly id: string;
  readonly approvedOn: string;
  /** Exclusive. A later run needs a new, separately reviewed approval. */
  readonly expiresBefore: string;
  /** The only workflow run that may dispatch: this file, on main, by hand. */
  readonly repository: 'adcontextprotocol/adcp';
  readonly workflowRef: 'adcontextprotocol/adcp/.github/workflows/addie-eval-hydrogen-ab.yml@refs/heads/main';
  readonly eventName: 'workflow_dispatch';
  /** Each admitted cell and the provider its hard stop is on. */
  readonly cellProviders: Readonly<Partial<Record<FixedTraceDirectFullSuiteGenerationCellId, ExceptionProvider>>>;
  readonly cells: readonly FixedTraceDirectFullSuiteGenerationCellId[];
  readonly suiteVersion: 'addie-fixed-traces-v32';
  readonly suiteSha256: string;
  readonly suiteLength: 32;
  /** Total candidate spend approved per provider for all of this approval's cells. */
  readonly maxProviderSpendUsd: Readonly<Partial<Record<ExceptionProvider, number>>>;
  /**
   * Per-cell provider hard stop ceiling. All cells on one provider at this
   * ceiling cannot exceed that provider's approved spend together, in any
   * order, without any ledger shared between the processes.
   */
  readonly maxHardStopUsdPerCell: number;
}

const SUITE = Object.freeze({
  suiteVersion: 'addie-fixed-traces-v32' as const,
  suiteSha256: '5f7f0a6d653a4757991728a1d9de8aee69b40d580dafb65e98941c1f9e3fea83',
  suiteLength: 32 as const,
});
const WORKFLOW = Object.freeze({
  repository: 'adcontextprotocol/adcp' as const,
  workflowRef: 'adcontextprotocol/adcp/.github/workflows/addie-eval-hydrogen-ab.yml@refs/heads/main' as const,
  eventName: 'workflow_dispatch' as const,
});

function approval(input: Omit<FixedTraceCiException, 'cells' | keyof typeof SUITE | keyof typeof WORKFLOW>): FixedTraceCiException {
  return Object.freeze({
    ...input, ...WORKFLOW, ...SUITE,
    cellProviders: Object.freeze({ ...input.cellProviders }),
    cells: Object.freeze(Object.keys(input.cellProviders) as FixedTraceDirectFullSuiteGenerationCellId[]),
    maxProviderSpendUsd: Object.freeze({ ...input.maxProviderSpendUsd }),
  });
}

/** The one-time Hydrogen A/B, approved 2026-12-09 (USD 50 of Gemini). */
export const FIXED_TRACE_CI_GOOGLE_EXCEPTION = approval({
  id: GOOGLE_CI_DIRECT_FULL_SUITE_EXCEPTION_ID,
  approvedOn: '2026-12-09',
  expiresBefore: '2027-02-01T00:00:00.000Z',
  cellProviders: {
    'generation:google:gemini-3.8-flash:low': 'google',
    'generation:google:gemini-4-hydrogen:low': 'google',
  },
  maxProviderSpendUsd: { google: 50 },
  maxHardStopUsdPerCell: 25,
});

/**
 * Production Sonnet 5.5 against Hydrogen, requested 2026-12-09. Merging the
 * change that adds this record is the maintainer's approval of its spend:
 * at most USD 25 of Anthropic for the Sonnet candidate and USD 25 of Gemini
 * for a Hydrogen re-run judged by the v3 judges. Judges keep their escrowed
 * whole-cell ceiling inside each run's soft limit.
 */
export const FIXED_TRACE_CI_SONNET_HYDROGEN_EXCEPTION = approval({
  id: GOOGLE_CI_SONNET_HYDROGEN_EXCEPTION_ID,
  approvedOn: '2026-12-09',
  expiresBefore: '2027-02-01T00:00:00.000Z',
  cellProviders: {
    'generation:anthropic:claude-sonnet-5-5:medium': 'anthropic',
    'generation:google:gemini-4-hydrogen:low': 'google',
  },
  maxProviderSpendUsd: { anthropic: 25, google: 25 },
  maxHardStopUsdPerCell: 25,
});

export const FIXED_TRACE_CI_EXCEPTIONS: readonly FixedTraceCiException[] = Object.freeze([
  FIXED_TRACE_CI_GOOGLE_EXCEPTION,
  FIXED_TRACE_CI_SONNET_HYDROGEN_EXCEPTION,
]);

export interface FixedTraceCiGoogleExceptionScope {
  readonly exceptionId: string;
  readonly cellId: FixedTraceDirectFullSuiteGenerationCellId;
  /** The candidate's provider; the ledger's hard stop is on it. */
  readonly provider: ExceptionProvider;
  readonly hardStopUsd: number;
  /** Total approved for this provider across the approval's cells. */
  readonly maxProviderSpendUsd: number;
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

function exceptionFor(exceptionId: string): FixedTraceCiException {
  const exception = FIXED_TRACE_CI_EXCEPTIONS.find((candidate) => candidate.id === exceptionId);
  if (!exception) throw new Error('Unknown direct full-suite CI exception; every cell stays sealed to the matched-v4 authority');
  return exception;
}

/**
 * Validates the approval, cell, suite, hard stop and expiry, but not where it
 * runs. Validate-only uses this, so the free plan can be printed anywhere.
 * Without an `exceptionId` it is the original Hydrogen A/B approval.
 */
export function fixedTraceCiGoogleExceptionScope(input: Readonly<{
  cellId: string;
  hardStopUsd: number;
  exceptionId?: string;
  now?: Date;
}>): FixedTraceCiGoogleExceptionScope {
  const exception = exceptionFor(input.exceptionId ?? FIXED_TRACE_CI_GOOGLE_EXCEPTION.id);
  const provider = exception.cellProviders[input.cellId as FixedTraceDirectFullSuiteGenerationCellId];
  if (provider === undefined) {
    throw new Error(`The ${exception.id} exception covers only ${exception.cells.join(' and ')}; every other cell stays sealed to the matched-v4 authority`);
  }
  if (input.cellId.split(':')[1] !== provider) throw new Error('Direct full-suite CI exception provider drift');
  if (FIXED_TRACE_SUITE_VERSION !== exception.suiteVersion
    || FIXED_TRACE_SUITE.length !== exception.suiteLength
    || fixedTraceSuiteSha256(FIXED_TRACE_SUITE) !== exception.suiteSha256) {
    throw new Error(`The ${exception.id} exception is bound to a different fixed-trace suite`);
  }
  const maxProviderSpendUsd = exception.maxProviderSpendUsd[provider];
  const sameProviderCells = exception.cells.filter((cellId) => exception.cellProviders[cellId] === provider).length;
  if (maxProviderSpendUsd === undefined || sameProviderCells * exception.maxHardStopUsdPerCell > maxProviderSpendUsd) {
    throw new Error(`The ${exception.id} exception's hard stops can exceed its approved ${provider} spend`);
  }
  if (!Number.isFinite(input.hardStopUsd) || input.hardStopUsd <= 0 || input.hardStopUsd > exception.maxHardStopUsdPerCell) {
    throw new RangeError(`The ${exception.id} exception requires a positive --hard-stop-usd no greater than ${exception.maxHardStopUsdPerCell}`);
  }
  const now = (input.now ?? new Date()).getTime();
  if (!Number.isFinite(now) || now >= Date.parse(exception.expiresBefore)) {
    throw new Error(`The ${exception.id} exception has expired; a new approval is required`);
  }
  return Object.freeze({
    exceptionId: exception.id,
    cellId: input.cellId as FixedTraceDirectFullSuiteGenerationCellId,
    provider,
    hardStopUsd: input.hardStopUsd,
    maxProviderSpendUsd,
    maxHardStopUsdPerCell: exception.maxHardStopUsdPerCell,
    suiteVersion: exception.suiteVersion,
    suiteSha256: exception.suiteSha256,
    expiresBefore: exception.expiresBefore,
  });
}

/**
 * The execute gate: the scope above, inside the approved workflow only, with
 * the workflow-set approval identifier equal to the requested one. These are
 * the runner-provided GitHub Actions variables; together with the repository
 * secrets existing only there, they keep execution off laptops.
 */
export function admitFixedTraceCiGoogleException(input: Readonly<{
  environment: Readonly<Record<string, string | undefined>>;
  cellId: string;
  hardStopUsd: number;
  exceptionId?: string;
  now?: Date;
}>): FixedTraceCiGoogleExceptionGrant {
  const exception = exceptionFor(input.exceptionId ?? FIXED_TRACE_CI_GOOGLE_EXCEPTION.id);
  const environment = input.environment;
  if (environment.GITHUB_ACTIONS !== 'true'
    || environment.GITHUB_REPOSITORY !== exception.repository
    || environment.GITHUB_EVENT_NAME !== exception.eventName
    || environment.GITHUB_WORKFLOW_REF !== exception.workflowRef) {
    throw new Error(`Direct full-suite dispatch is sealed to the matched-v4 authority; the ${exception.id} exception runs only in the manually dispatched ${exception.workflowRef} workflow`);
  }
  if (environment[FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV] !== exception.id) {
    throw new Error(`Direct full-suite dispatch is sealed to the matched-v4 authority; the workflow must set ${FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV} to the ${exception.id} approval identifier`);
  }
  const scope = fixedTraceCiGoogleExceptionScope({ ...input, exceptionId: exception.id });
  const grant: FixedTraceCiGoogleExceptionGrant = Object.freeze({ ...scope, workflowRef: exception.workflowRef });
  grants.add(grant);
  return grant;
}

export function isFixedTraceCiGoogleExceptionGrant(value: unknown): value is FixedTraceCiGoogleExceptionGrant {
  return typeof value === 'object' && value !== null && grants.has(value);
}
