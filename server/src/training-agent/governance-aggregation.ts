/**
 * Aggregated committed spend for dollar-valued governance thresholds
 * (governance/campaign/specification.mdx, "Aggregated-spend evaluation").
 *
 * The aggregation key is the plan's owner principal, across every seller and
 * plan. This sandbox treats each training session as its own governance
 * deployment, so the aggregate is computed inside one session: many visitors
 * share the public test credential, and one visitor's spend must not escalate
 * another's. Amounts are summed as numbers; currency conversion is not
 * modelled.
 */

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
 * Committed spend for one owner principal inside the trailing window: settled
 * commits plus approved checks that are neither settled nor released. Each
 * action counts once, dated when its intent was approved. Verified
 * decommitments do not reduce it.
 */
export function aggregatedCommittedSpend(
  session: SessionState,
  ownerAgentUrl: string,
  now: number = Date.now(),
): number {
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

  const windowStart = now - WINDOW_MS;
  let total = 0;
  for (const [action, intent] of intents) {
    if (Date.parse(intent.timestamp) <= windowStart) continue;
    total += contribution(intent, executions.get(action) ?? [], completed.get(action), failed.get(action), now);
  }
  // Settled commits whose intent this session no longer holds still count.
  for (const [action, outcome] of completed) {
    if (intents.has(action) || Date.parse(outcome.timestamp) <= windowStart) continue;
    total += outcome.committedBudget;
  }
  return total;
}

const LOCK_NAME = 'training-governance-aggregation';
let lockQueue: Promise<unknown> = Promise.resolve();

/**
 * Run one intent check at a time, so that reading the aggregate, deciding and
 * recording the hold are one step for every aggregation key. One lock for all
 * keys is enough at sandbox volume. The queue covers this process and the
 * advisory lock covers other machines sharing the session store.
 */
export function withAggregationLock<T>(evaluate: () => Promise<T>): Promise<T> {
  const run = lockQueue.then(async () => {
    if (!isDatabaseInitialized()) return evaluate();
    const client = await getPool().connect();
    try {
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [LOCK_NAME]);
      try {
        return await evaluate();
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [LOCK_NAME]);
      }
    } finally {
      client.release();
    }
  });
  lockQueue = run.catch(() => {});
  return run;
}
