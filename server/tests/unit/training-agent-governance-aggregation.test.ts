/**
 * adcp#9083: aggregated committed spend. The key is the plan's owner principal
 * across every seller, `reallocation_threshold` is a spend-approval limit on
 * that aggregate, and an approved check counts until it settles or is released.
 * The cases mirror the conformance tables in the campaign governance
 * specification ("Aggregated-spend evaluation").
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialize the aggregate tool catalog before importing a leaf handler.
import '../../src/training-agent/task-handlers.js';
import {
  handleCheckGovernance,
  handleGetPlanAuditLogs,
  handleReportPlanOutcome,
  handleSyncPlans,
} from '../../src/training-agent/governance-handlers.js';
import {
  aggregatedCommittedSpend,
  GOVERNANCE_AGGREGATION_WINDOW_DAYS,
  withAggregationLock,
} from '../../src/training-agent/governance-aggregation.js';
import { getCanonicalBase } from '../../src/training-agent/canonical-base.js';
import { clearSessions, flushDirtySessions, runWithSessionContext } from '../../src/training-agent/state.js';
import type { SessionState, TrainingContext } from '../../src/training-agent/types.js';

const OWNER_A = 'https://buyer-a.example';
const OWNER_B = 'https://buyer-b.example';
const SELLER_1 = 'https://seller-one.example/mcp';
const SELLER_2 = 'https://seller-two.example/mcp';
const SELLER_3 = 'https://seller-three.example/mcp';
/** The training sales service: advertises online_execution_check for create_media_buy. */
const ONLINE_SELLER = `${getCanonicalBase()}/sales`;

type Result = Record<string, any>;

const ctx = (principal: string, servedAdcpVersion: string | undefined = '4.0'): TrainingContext =>
  ({ mode: 'open', authenticatedAgentUrl: principal, servedAdcpVersion });

/** One request: its own session context, persisted when it ends, as the router does. */
const request = (handle: () => unknown): Promise<Result> => runWithSessionContext(async () => {
  const result = await handle() as Result;
  await flushDirtySessions();
  return result;
});

async function syncPlan(
  planId: string,
  threshold: number | 'unlimited',
  owner = OWNER_A,
  currency = 'USD',
): Promise<void> {
  const result = await request(() => handleSyncPlans({
    plans: [{
      plan_id: planId,
      brand: { domain: 'nova-brands.example' },
      objectives: 'Aggregated spend conformance.',
      budget: {
        total: 1_000_000,
        currency,
        ...(threshold === 'unlimited'
          ? { reallocation_unlimited: true }
          : { reallocation_threshold: threshold }),
      },
      flight: { start: '2027-01-01T00:00:00Z', end: '2027-07-01T00:00:00Z' },
      countries: ['US'],
    }],
  }, ctx(owner)));
  expect(result.errors, JSON.stringify(result)).toBeUndefined();
}

function intent(
  planId: string,
  amount: number,
  seller: string,
  owner = OWNER_A,
  currency = 'USD',
): Promise<Result> {
  return request(() => handleCheckGovernance({
    plan_id: planId,
    caller: owner,
    target_agent: seller,
    tool: 'create_media_buy',
    purchase_type: 'media_buy',
    proposed_commitment: { amount, currency },
    payload: { total_budget: { amount, currency } },
  }, ctx(owner)));
}

async function approved(
  planId: string,
  amount: number,
  seller: string,
  owner = OWNER_A,
  currency = 'USD',
): Promise<Result> {
  const check = await intent(planId, amount, seller, owner, currency);
  expect(check.verdict, JSON.stringify(check)).toBe('approved');
  return check;
}

function executionCheck(check: Result, seller: string, extra: Record<string, unknown>): Promise<Result> {
  return request(() => handleCheckGovernance({
    caller: seller,
    governance_context: check.governance_context,
    phase: 'purchase',
    ...extra,
  }, ctx(seller)));
}

let reports = 0;
async function report(
  planId: string,
  check: Result,
  outcome: 'completed' | 'failed',
  owner = OWNER_A,
): Promise<Result> {
  const result = await request(() => handleReportPlanOutcome({
    plan_id: planId,
    check_id: check.check_id,
    governance_context: check.governance_context,
    idempotency_key: `aggregation-report-${String(++reports).padStart(6, '0')}`,
    outcome,
    ...(outcome === 'completed'
      ? { seller_response: { seller_reference: `mb_${reports}` } }
      : { error: { code: 'BUDGET_TOO_LOW', message: 'Approval not used.', classification_source: 'buyer_classification' } }),
  }, ctx(owner)));
  expect(result.errors, JSON.stringify(result)).toBeUndefined();
  return result;
}

/** A settled commit: approved intent, then a completed outcome. */
async function committed(
  planId: string,
  amount: number,
  seller: string,
  owner = OWNER_A,
  currency = 'USD',
): Promise<void> {
  const check = await approved(planId, amount, seller, owner, currency);
  await report(planId, check, 'completed', owner);
}

const escalates = (check: Result): void => {
  expect(check.verdict, JSON.stringify(check)).toBe('denied');
  expect(check.findings.map((f: Result) => f.category_id)).toContain('human_review');
};

const passes = (check: Result): void => {
  expect(check.verdict, JSON.stringify(check)).toBe('approved');
};

const minutesAfter = (start: Date, minutes: number): Date => new Date(start.getTime() + minutes * 60_000);

describe('aggregated committed spend (adcp#9083)', () => {
  const start = new Date('2027-02-01T12:00:00Z');

  beforeEach(async () => {
    await clearSessions();
    // Only the clock is faked, so token expiry and the window can be moved.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await clearSessions();
  });

  describe('callers before 4.0 keep the per-commit comparison', () => {
    for (const served of ['3.3', '3.2', undefined]) {
      it(`does not add earlier spend for a caller served ${served ?? 'no version'}`, async () => {
        await syncPlan('plan-1', 10_000);
        await committed('plan-1', 8_000, SELLER_1);
        passes(await request(() => handleCheckGovernance({
          plan_id: 'plan-1',
          caller: OWNER_A,
          target_agent: SELLER_2,
          tool: 'create_media_buy',
          purchase_type: 'media_buy',
          proposed_commitment: { amount: 2_500, currency: 'USD' },
          payload: { total_budget: { amount: 2_500, currency: 'USD' } },
        }, { mode: 'open', authenticatedAgentUrl: OWNER_A, servedAdcpVersion: served })));
      });
    }
  });

  describe('one aggregate per owner principal, across sellers', () => {
    it('auto-approves $2,500 after $4,000 under a $10,000 limit', async () => {
      await syncPlan('plan-1', 10_000);
      await committed('plan-1', 4_000, SELLER_1);
      passes(await intent('plan-1', 2_500, SELLER_1));
    });

    it('escalates $2,500 after $8,000 with one seller', async () => {
      await syncPlan('plan-1', 10_000);
      await committed('plan-1', 4_000, SELLER_1);
      await committed('plan-1', 4_000, SELLER_1);
      escalates(await intent('plan-1', 2_500, SELLER_1));
    });

    it('escalates $2,500 at a third seller after $8,000 across two', async () => {
      await syncPlan('plan-1', 10_000);
      await committed('plan-1', 4_000, SELLER_1);
      await committed('plan-1', 4_000, SELLER_2);
      escalates(await intent('plan-1', 2_500, SELLER_3));
    });

    it('sums the owner\'s other plans, and not another owner\'s', async () => {
      await syncPlan('plan-1', 10_000);
      await syncPlan('plan-2', 10_000);
      await syncPlan('plan-b', 10_000, OWNER_B);
      await committed('plan-1', 4_000, SELLER_1);
      await committed('plan-1', 4_000, SELLER_2);

      // Owned by A: $10,500 across two plans.
      escalates(await intent('plan-2', 2_500, SELLER_3));
      // Owned by B: $2,500.
      passes(await intent('plan-b', 2_500, SELLER_3, OWNER_B));
    });

    it('stops counting a commit once it leaves the window', async () => {
      await syncPlan('plan-1', 10_000);
      await committed('plan-1', 8_000, SELLER_1);
      vi.setSystemTime(new Date(start.getTime() + (GOVERNANCE_AGGREGATION_WINDOW_DAYS * 86_400_000) - 1_000));
      escalates(await intent('plan-1', 2_500, SELLER_2));
      vi.setSystemTime(new Date(start.getTime() + (GOVERNANCE_AGGREGATION_WINDOW_DAYS * 86_400_000)));
      passes(await intent('plan-1', 2_500, SELLER_2));
    });
  });

  describe('reallocation_threshold', () => {
    it('set to 0, escalates the first spend commit', async () => {
      await syncPlan('plan-1', 0);
      escalates(await intent('plan-1', 1, SELLER_1));
    });

    it('does not escalate an amount equal to the limit', async () => {
      await syncPlan('plan-1', 10_000);
      passes(await intent('plan-1', 10_000, SELLER_1));
    });

    it('does not apply when reallocation_unlimited is set, even past the plan total in aggregate', async () => {
      await syncPlan('plan-1', 'unlimited');
      await syncPlan('plan-2', 'unlimited');
      await committed('plan-1', 900_000, SELLER_1);
      passes(await intent('plan-2', 900_000, SELLER_2));
    });
  });

  describe('holds: approved checks that are neither settled nor released', () => {
    /** $20,000 limit; $15,000 approved at seller A, expired and unreported. */
    async function expiredApproval(seller: string, withExecutionCheck = false): Promise<Result> {
      await syncPlan('plan-1', 20_000);
      const check = await approved('plan-1', 15_000, seller);
      if (withExecutionCheck) {
        const execution = await executionCheck(check, seller, {
          planned_delivery: { total_budget: 15_000, currency: 'USD' },
        });
        passes(execution);
      }
      vi.setSystemTime(minutesAfter(start, 20));
      return check;
    }

    it('keeps the hold when seller A\'s execution check was approved', async () => {
      await expiredApproval(ONLINE_SELLER, true);
      escalates(await intent('plan-1', 15_000, SELLER_2));
    });

    it('releases the hold when seller A advertises online execution checks and made none', async () => {
      await expiredApproval(ONLINE_SELLER);
      passes(await intent('plan-1', 15_000, SELLER_2));
    });

    it('keeps the hold when seller A does not advertise online execution checks', async () => {
      await expiredApproval(SELLER_1);
      escalates(await intent('plan-1', 15_000, SELLER_2));
    });

    it('keeps the hold before the token expires, whoever the seller is', async () => {
      await syncPlan('plan-1', 20_000);
      await approved('plan-1', 15_000, ONLINE_SELLER);
      vi.setSystemTime(minutesAfter(start, 14));
      escalates(await intent('plan-1', 15_000, SELLER_2));
    });

    it('releases the hold on a failed outcome', async () => {
      await syncPlan('plan-1', 20_000);
      const check = await approved('plan-1', 15_000, SELLER_1);
      await report('plan-1', check, 'failed');
      passes(await intent('plan-1', 15_000, SELLER_2));
    });

    it('counts the action again when the seller\'s later check contradicts the failed report', async () => {
      await syncPlan('plan-1', 20_000);
      const check = await approved('plan-1', 15_000, ONLINE_SELLER);
      await report('plan-1', check, 'failed');
      vi.setSystemTime(minutesAfter(start, 1));
      passes(await executionCheck(check, ONLINE_SELLER, {
        planned_delivery: { total_budget: 15_000, currency: 'USD' },
      }));
      escalates(await intent('plan-1', 15_000, SELLER_2));
    });

    it('narrows the hold to the amount of an approved execution check', async () => {
      await syncPlan('plan-1', 20_000);
      const check = await approved('plan-1', 15_000, ONLINE_SELLER);
      passes(await executionCheck(check, ONLINE_SELLER, {
        planned_delivery: { total_budget: 5_000, currency: 'USD' },
      }));
      passes(await intent('plan-1', 15_000, SELLER_2));
    });

    it('does not hold anything for a denied check', async () => {
      await syncPlan('plan-1', 20_000);
      escalates(await intent('plan-1', 25_000, SELLER_1));
      passes(await intent('plan-1', 20_000, SELLER_2));
    });

    it('approves only one of two checks that arrive together', async () => {
      await syncPlan('plan-1', 20_000);
      const checks = await Promise.all([
        intent('plan-1', 15_000, SELLER_1),
        intent('plan-1', 15_000, SELLER_2),
      ]);
      expect(checks.map(check => check.verdict).sort(), JSON.stringify(checks)).toEqual(['approved', 'denied']);
    });

    it.each([
      { amount: 3_000, expected: passes, name: 'passes $3,000' },
      { amount: 5_000, expected: escalates, name: 'escalates $5,000' },
    ])('$name at seller B just before and just after seller A settles $6,000', async ({ amount, expected }) => {
      // Separate runs, so the first request at B leaves no hold behind.
      for (const settleFirst of [false, true]) {
        await clearSessions();
        await syncPlan('plan-1', 10_000);
        const atA = await approved('plan-1', 6_000, SELLER_1);
        if (settleFirst) await report('plan-1', atA, 'completed');
        expected(await intent('plan-1', amount, SELLER_2));
      }
    });
  });

  describe('each threshold is compared in its own currency', () => {
    const NO_RATE_FOR_EUR = 'No rate for currency EUR, so reallocation_threshold of 10000 USD counts as exceeded.';

    beforeEach(async () => {
      await syncPlan('usd', 10_000);
      await syncPlan('eur', 10_000, OWNER_A, 'EUR');
    });

    const currencyFinding = (check: Result): Result | undefined =>
      check.findings?.find((f: Result) => f.category_id === 'currency_conversion');

    /** A create intent that states its amount only in the payload. */
    const payloadOnly = (
      currency: string,
      served = '4.0',
      extra: Record<string, unknown> = {},
    ): Promise<Result> => request(() => handleCheckGovernance({
      plan_id: 'usd',
      caller: OWNER_A,
      target_agent: SELLER_1,
      tool: 'create_media_buy',
      purchase_type: 'media_buy',
      payload: { total_budget: { amount: 500, currency } },
      ...extra,
    }, ctx(OWNER_A, served)));

    it('escalates a small commit after an earlier one in another currency, and records it in the audit entry', async () => {
      await committed('eur', 1_000, SELLER_1, OWNER_A, 'EUR');
      const check = await intent('usd', 500, SELLER_2);

      escalates(check);
      expect(currencyFinding(check)).toEqual({
        category_id: 'currency_conversion',
        severity: 'info',
        explanation: NO_RATE_FOR_EUR,
      });
      expect(check.explanation).toContain('No rate for currency EUR');

      const audit = await request(() => handleGetPlanAuditLogs(
        { plan_ids: ['usd'], include_entries: true },
        ctx(OWNER_A),
      ));
      const entry = audit.plans[0].entries.find((e: Result) => e.id === check.check_id);
      expect(currencyFinding(entry)?.details).toEqual({
        threshold_currency: 'USD',
        amounts_without_rate: [{ amount: 1_000, currency: 'EUR' }],
      });
    });

    it('counts an unsettled hold in another currency', async () => {
      await approved('eur', 1_000, SELLER_1, OWNER_A, 'EUR');
      const check = await intent('usd', 500, SELLER_2);
      escalates(check);
      expect(currencyFinding(check)?.explanation).toBe(NO_RATE_FOR_EUR);
    });

    it('sums commits in the threshold\'s currency as before', async () => {
      await committed('eur', 4_000, SELLER_1, OWNER_A, 'EUR');
      const under = await intent('eur', 2_500, SELLER_2, OWNER_A, 'EUR');
      passes(under);
      expect(currencyFinding(under)).toBeUndefined();

      const over = await intent('eur', 4_000, SELLER_3, OWNER_A, 'EUR');
      escalates(over);
      expect(currencyFinding(over)).toBeUndefined();
      expect(over.explanation).toContain('Committed spend, including this commit, exceeds');
    });

    it('treats an incoming commit stated in another currency as exceeded, then counts it in that currency', async () => {
      const denied = await payloadOnly('EUR');
      escalates(denied);
      expect(currencyFinding(denied)?.explanation).toBe(NO_RATE_FOR_EUR);

      passes(await payloadOnly('EUR', '4.0', {
        human_approval: {
          approved_by: 'human-reviewer-1',
          approved_at: start.toISOString(),
          approval_reference: denied.check_id,
        },
      }));
      escalates(await intent('usd', 500, SELLER_2));
    });

    it.each([
      { name: 'released by a failed outcome', seller: SELLER_1, release: async (check: Result) => { await report('eur', check, 'failed'); } },
      { name: 'released at token expiry', seller: ONLINE_SELLER, release: async () => { vi.setSystemTime(minutesAfter(start, 20)); } },
      {
        name: 'outside the window',
        // This seller's holds do not end at token expiry, so only the window applies.
        seller: SELLER_1,
        release: async () => {
          vi.setSystemTime(new Date(start.getTime() + GOVERNANCE_AGGREGATION_WINDOW_DAYS * 86_400_000));
        },
      },
    ])('does not escalate on another-currency hold that is $name', async ({ seller, release }) => {
      const hold = await approved('eur', 1_000, seller, OWNER_A, 'EUR');
      await release(hold);
      const check = await intent('usd', 500, SELLER_2);
      passes(check);
      expect(currencyFinding(check)).toBeUndefined();
    });

    for (const served of ['3.3', '3.2']) {
      it(`ignores currencies for a caller served ${served}`, async () => {
        await committed('eur', 1_000, SELLER_1, OWNER_A, 'EUR');
        for (const currency of ['USD', 'EUR']) {
          const check = await payloadOnly(currency, served);
          passes(check);
          expect(currencyFinding(check)).toBeUndefined();
        }
      });
    }
  });

  describe('the currency of a recorded commit', () => {
    const base = { planId: 'plan-1', planOwnerAgentUrl: OWNER_A, governanceBindingId: 'gb-1' };
    const intentRecord = {
      ...base,
      checkId: 'chk-1',
      binding: 'proposed',
      status: 'approved',
      authorizedBudget: 1_000,
      timestamp: start.toISOString(),
    };
    const session = (
      planCurrency: string | undefined,
      checks: Array<Record<string, unknown>> = [intentRecord],
      outcomes: Array<Record<string, unknown>> = [],
    ): SessionState => ({
      governancePlans: new Map(planCurrency === undefined ? [] : [[
        'plan-1',
        { planId: 'plan-1', ownerAgentUrl: OWNER_A, budget: { currency: planCurrency } },
      ]]),
      governanceChecks: new Map(checks.map((check, i) => [String(i), check])),
      governanceOutcomes: new Map(outcomes.map((outcome, i) => [String(i), outcome])),
    }) as unknown as SessionState;
    const spend = (state: SessionState) => aggregatedCommittedSpend(state, OWNER_A, 'USD', start.getTime());
    const settled = {
      ...base,
      outcomeId: 'out-1',
      outcomeType: 'completed',
      committedBudget: 1_000,
      timestamp: start.toISOString(),
    };

    it('takes the plan\'s currency when none is stored', () => {
      expect(spend(session('USD'))).toEqual({ total: 1_000, unconverted: [] });
      expect(spend(session('EUR'))).toEqual({ total: 0, unconverted: [{ amount: 1_000, currency: 'EUR' }] });
    });

    it('is unknown, so never summed, when none is stored and the plan is gone', () => {
      expect(spend(session(undefined))).toEqual({ total: 0, unconverted: [{ amount: 1_000 }] });
      expect(spend(session(undefined, [], [settled]))).toEqual({ total: 0, unconverted: [{ amount: 1_000 }] });
    });

    it('prefers the stored currency to the plan\'s current one', () => {
      expect(spend(session('USD', [{ ...intentRecord, authorizedCurrency: 'EUR' }])))
        .toEqual({ total: 0, unconverted: [{ amount: 1_000, currency: 'EUR' }] });
      expect(spend(session('USD', [], [{ ...settled, committedCurrency: 'EUR' }])))
        .toEqual({ total: 0, unconverted: [{ amount: 1_000, currency: 'EUR' }] });
    });

    it('lists an approved execution in another currency in place of the intent', () => {
      const execution = {
        ...base,
        checkId: 'chk-2',
        binding: 'committed',
        status: 'approved',
        authorizedBudget: 900,
        statedCurrency: 'EUR',
        timestamp: start.toISOString(),
      };
      expect(spend(session('USD', [intentRecord, execution])))
        .toEqual({ total: 0, unconverted: [{ amount: 900, currency: 'EUR' }] });
    });
  });
});

describe('one governance check at a time', () => {
  it('reports a stuck check to the next caller and still keeps the order', async () => {
    const events: string[] = [];
    let finish!: () => void;
    const stuck = withAggregationLock(async () => {
      events.push('first starts');
      await new Promise<void>(resolve => { finish = resolve; });
      events.push('first ends');
    });
    await expect(withAggregationLock(async () => { events.push('second'); }, 20))
      .rejects.toThrow('Retry this check');
    const third = withAggregationLock(async () => { events.push('third'); });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(events).toEqual(['first starts']);
    finish();
    await Promise.all([stuck, third]);
    expect(events).toEqual(['first starts', 'first ends', 'third']);
  });
});
