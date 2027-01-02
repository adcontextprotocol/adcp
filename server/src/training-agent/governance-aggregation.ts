/**
 * Aggregated committed spend for dollar-valued governance thresholds
 * (governance/campaign/specification.mdx, "Aggregated-spend evaluation").
 *
 * The aggregation key is the plan's owner principal, across every seller and
 * plan. This sandbox treats each training session as its own governance
 * deployment, so the aggregate is computed inside one session: many visitors
 * share the public test credential, and one visitor's spend must not escalate
 * another's.
 *
 * Each threshold is compared in its own currency, the plan's `budget.currency`.
 * This agent has no exchange rates, so a commit in another currency, or with no
 * recorded currency, is never added to the sum. It is listed instead, and the
 * caller treats the threshold as exceeded, as the specification requires when
 * there is no rate.
 */

import type { PoolClient } from 'pg';
import { getPool, isDatabaseInitialized } from '../db/client.js';
import { getCanonicalBase } from './canonical-base.js';
import {
  servesReleaseBefore,
  TRAINING_AGENT_CURRENT_ADCP_VERSION,
  type GovernanceCheckState,
  type GovernanceOutcomeState,
  type SessionState,
} from './types.js';

export const GOVERNANCE_AGGREGATION_WINDOW_DAYS = 30;

const WINDOW_MS = GOVERNANCE_AGGREGATION_WINDOW_DAYS * 86_400_000;

/**
 * Whether the 4.0 spend rules apply to a caller. 3.x releases key the aggregate
 * differently, and their certification storyboards retry a denied buy without
 * reporting it, so 3.x callers, and callers with no served version, keep the
 * per-commit comparison they are graded against.
 */
export function appliesSpendApprovalRules(servedVersion: string | undefined): boolean {
  return !servesReleaseBefore(servedVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION, 4, 0);
}

/**
 * Whether the seller an intent was approved for advertises
 * `online_execution_check` for the task. A real governance agent reads the
 * seller's `get_adcp_capabilities`; this one knows only its own sales service,
 * which advertises the mode for `create_media_buy` and commits nothing without
 * an execution check. Any other seller is treated as not advertising it, so
 * its holds do not end at token expiry.
 */
function sellerChecksExecutionOnline(audience: string | undefined, task: string | undefined): boolean {
  return task === 'create_media_buy' && audience === `${getCanonicalBase()}/sales`;
}

/** An amount with no rate to the threshold's currency. */
export interface UnconvertedAmount {
  amount: number;
  /** Absent when no record says which currency the amount is in. */
  currency?: string;
}

export interface CommittedSpend {
  /** Sum of the commits in the threshold's currency. */
  total: number;
  /** Commits that count in the window but cannot be added to `total`. */
  unconverted: UnconvertedAmount[];
}

/** What one approved intent contributes to the aggregate at `now`. */
function contribution(
  intent: GovernanceCheckState,
  executions: GovernanceCheckState[],
  completed: GovernanceOutcomeState | undefined,
  failed: GovernanceOutcomeState | undefined,
  now: number,
): number {
  if (completed) return completed.committedBudget;

  const approved = executions.filter(check => check.status === 'approved');
  const narrowed = [...approved]
    .reverse()
    .find(check => check.authorizedBudget !== undefined)?.authorizedBudget;
  const amount = Math.min(intent.authorizedBudget ?? 0, narrowed ?? Number.POSITIVE_INFINITY);

  if (failed) {
    // A later check from the seller that shows the action went ahead
    // contradicts the failed report, so the action counts again.
    const reportedAt = Date.parse(failed.timestamp);
    const contradicted = executions.some(check =>
      Date.parse(check.timestamp) > reportedAt
      && (check.status === 'approved' || check.phase === 'delivery'));
    return contradicted ? amount : 0;
  }

  // The hold ends at token expiry only when the seller could not have
  // committed without an execution check and made none that was approved.
  const expired = intent.expiresAt !== undefined && Date.parse(intent.expiresAt) <= now;
  const reachedSeller = approved.length > 0 || executions.some(check => check.phase === 'delivery');
  if (expired && !reachedSeller && sellerChecksExecutionOnline(intent.targetAudience, intent.tool)) return 0;
  return amount;
}

/**
 * The currency of a commit: the one the action stated when it differs from the
 * plan's, else the one authorized at approval. A record saved with neither takes
 * the plan's currency while the plan is known, and is otherwise unknown.
 */
function commitCurrency(
  session: SessionState,
  ownerAgentUrl: string,
  planId: string,
  recorded: string | undefined,
): string | undefined {
  return recorded ?? [...session.governancePlans.values()]
    .find(plan => plan.ownerAgentUrl === ownerAgentUrl && plan.planId === planId)
    ?.budget.currency;
}

/**
 * Committed spend for one owner principal inside the trailing window: settled
 * commits plus approved checks that are neither settled nor released. Each
 * action counts once, dated when its intent was approved. Verified
 * decommitments do not reduce it. `currency` is the threshold's currency.
 */
export function aggregatedCommittedSpend(
  session: SessionState,
  ownerAgentUrl: string,
  currency: string,
  now: number = Date.now(),
): CommittedSpend {
  const completed = new Map<string, GovernanceOutcomeState>();
  const failed = new Map<string, GovernanceOutcomeState>();
  for (const outcome of session.governanceOutcomes.values()) {
    if (outcome.planOwnerAgentUrl !== ownerAgentUrl) continue;
    const action = outcome.governanceBindingId ?? outcome.outcomeId;
    if (outcome.outcomeType === 'completed') completed.set(action, outcome);
    else if (outcome.outcomeType === 'failed') failed.set(action, outcome);
  }

  const intents = new Map<string, GovernanceCheckState>();
  const executions = new Map<string, GovernanceCheckState[]>();
  for (const check of session.governanceChecks.values()) {
    if (check.planOwnerAgentUrl !== ownerAgentUrl || !check.governanceBindingId) continue;
    if (check.binding === 'proposed') {
      if (check.status === 'approved') intents.set(check.governanceBindingId, check);
      continue;
    }
    const seen = executions.get(check.governanceBindingId);
    if (seen) seen.push(check);
    else executions.set(check.governanceBindingId, [check]);
  }

  const spend: CommittedSpend = { total: 0, unconverted: [] };
  const count = (amount: number, recorded: string | undefined, planId: string): void => {
    if (amount === 0) return;
    const stated = commitCurrency(session, ownerAgentUrl, planId, recorded);
    if (stated === currency) spend.total += amount;
    else spend.unconverted.push({ amount, ...(stated !== undefined && { currency: stated }) });
  };

  const windowStart = now - WINDOW_MS;
  for (const [action, intent] of intents) {
    if (Date.parse(intent.timestamp) <= windowStart) continue;
    const checks = executions.get(action) ?? [];
    const settled = completed.get(action);
    const amount = contribution(intent, checks, settled, failed.get(action), now);
    // An execution that a non-enforcing mode approved in another currency is the
    // commit until the action settles.
    const foreign = settled || amount === 0
      ? undefined
      : checks.find(check => check.status === 'approved'
        && check.statedCurrency !== undefined && check.statedCurrency !== currency);
    if (foreign) count(foreign.authorizedBudget ?? amount, foreign.statedCurrency, intent.planId);
    else {
      count(
        amount,
        settled?.committedCurrency ?? intent.statedCurrency ?? intent.authorizedCurrency,
        intent.planId,
      );
    }
  }
  // Settled commits whose intent this session no longer holds still count.
  for (const [action, outcome] of completed) {
    if (intents.has(action) || Date.parse(outcome.timestamp) <= windowStart) continue;
    count(outcome.committedBudget, outcome.committedCurrency, outcome.planId);
  }
  return spend;
}

const LOCK_NAME = 'training-governance-aggregation';
const LOCK_WAIT_MS = 20_000;
let lockQueue: Promise<unknown> = Promise.resolve();

function lockWaitExceeded(cause?: unknown): Error {
  return new Error(
    'Another governance check is still being recorded. Retry this check.',
    cause === undefined ? undefined : { cause },
  );
}

async function waitForTurn(turn: Promise<unknown>, waitMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      turn,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(lockWaitExceeded()), waitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Take the session-level advisory lock. SET LOCAL ends with the transaction, so
 * the pooled connection keeps its own lock_timeout; the lock outlives it.
 */
async function acquireLock(client: PoolClient, waitMs: number): Promise<void> {
  await client.query('BEGIN');
  await client.query("SELECT set_config('lock_timeout', $1, true)", [`${waitMs}ms`]);
  try {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [LOCK_NAME]);
  } catch (error) {
    // 55P03: lock_not_available, raised when lock_timeout passes.
    throw (error as { code?: string }).code === '55P03' ? lockWaitExceeded(error) : error;
  }
  await client.query('COMMIT');
}

/**
 * Run one intent check at a time, so that reading the aggregate, deciding and
 * recording the hold are one step for every aggregation key. One lock for all
 * keys is enough at sandbox volume. The queue covers this process and the
 * advisory lock covers other machines sharing the session store.
 *
 * A check that can't start within `waitMs` fails without evaluating, so a stuck
 * check is reported to the callers behind it instead of stalling them.
 */
export function withAggregationLock<T>(evaluate: () => Promise<T>, waitMs = LOCK_WAIT_MS): Promise<T> {
  const turn = lockQueue;
  const deadline = Date.now() + waitMs;
  const run = (async () => {
    await waitForTurn(turn, waitMs);
    if (!isDatabaseInitialized()) return evaluate();
    const client = await getPool().connect();
    let reusable = false;
    try {
      await acquireLock(client, Math.max(1, deadline - Date.now()));
      try {
        return await evaluate();
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [LOCK_NAME]);
        reusable = true;
      }
    } finally {
      // Closing the connection ends an open transaction and drops a lock that
      // could not be released.
      client.release(!reusable);
    }
  })();
  // A check that gave up does not let later checks pass the one still running.
  lockQueue = Promise.allSettled([turn, run]);
  return run;
}
