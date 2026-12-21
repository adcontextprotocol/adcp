/**
 * The optional `account` on refine_proposals (#9533).
 *
 * When a caller names the account its refinements act for, a source proposal
 * the seller issued for a different account is invisible to the request: the
 * entry returns `unable` with `source_unavailable`, as an unknown proposal
 * does. finalize and extend_hold batches are all-or-none, so their other
 * entries return `batch_aborted`; revise entries are independent, so the rest
 * run as usual and their results keep request order.
 *
 * A request without `account` is unchanged: proposal identity plus the
 * authenticated caller remain the lookup key.
 *
 * Accounts compare in the resolver's id form: an account_id as sent, a
 * natural key as its synthetic id. The training agent does not map one form
 * to the other, so a proposal issued under one form and refined under the
 * other, or issued without an account (public_sandbox), is not compared.
 */
import { getSession } from './state.js';
import { compactProposalSessionKey } from './task-handlers.js';
import type { TrainingContext } from './types.js';

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isSynthetic = (accountId: string) => accountId.startsWith('synthetic_');

export async function withRequestAccountScope(
  args: Json,
  ctx: TrainingContext,
  requestAccountId: string | undefined,
  run: (args: Json) => Promise<Json>,
): Promise<Json> {
  const refinements = Array.isArray(args.refinements) ? args.refinements : [];
  if (requestAccountId === undefined || refinements.length === 0) return run(args);
  const session = await getSession(compactProposalSessionKey(ctx));
  const foreign = new Set<number>();
  refinements.forEach((entry, index) => {
    const proposalId = isRecord(entry) ? entry.proposal_id : undefined;
    const owner = typeof proposalId === 'string'
      ? session.proposalRefinementRecords.get(proposalId)?.ownerAccountId
      : undefined;
    if (
      owner !== undefined
      && owner !== 'public_sandbox'
      && isSynthetic(owner) === isSynthetic(requestAccountId)
      && owner !== requestAccountId
    ) {
      foreign.add(index);
    }
  });
  if (foreign.size === 0) return run(args);

  const sourceId = (entry: unknown) => (isRecord(entry) ? entry.proposal_id : undefined);
  const unavailable = (entry: unknown) => ({
    source_proposal_id: sourceId(entry),
    outcome: 'unable',
    reason_code: 'source_unavailable',
    reason: 'The source proposal was not found for this account.',
  });
  const atomic = refinements.some(entry => isRecord(entry) && entry.action !== 'revise');
  if (atomic || foreign.size === refinements.length) {
    return {
      results: refinements.map((entry, index) => (foreign.has(index)
        ? unavailable(entry)
        : {
            source_proposal_id: sourceId(entry),
            outcome: 'unable',
            reason_code: 'batch_aborted',
            reason: 'Not committed because another entry in this all-or-none batch failed.',
          })),
      products: [],
    };
  }

  const result = await run({ ...args, refinements: refinements.filter((_, index) => !foreign.has(index)) });
  if (!Array.isArray(result.results)) return result;
  const kept = [...result.results];
  return {
    ...result,
    results: refinements.map((entry, index) => (foreign.has(index) ? unavailable(entry) : kept.shift())),
  };
}
