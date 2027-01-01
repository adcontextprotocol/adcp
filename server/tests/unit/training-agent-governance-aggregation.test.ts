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
  handleReportPlanOutcome,
  handleSyncPlans,
} from '../../src/training-agent/governance-handlers.js';
import { GOVERNANCE_AGGREGATION_WINDOW_DAYS } from '../../src/training-agent/governance-aggregation.js';
import { getCanonicalBase } from '../../src/training-agent/canonical-base.js';
import { clearSessions, flushDirtySessions, runWithSessionContext } from '../../src/training-agent/state.js';
import type { TrainingContext } from '../../src/training-agent/types.js';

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
): Promise<void> {
  const result = await request(() => handleSyncPlans({
    plans: [{
      plan_id: planId,
      brand: { domain: 'nova-brands.example' },
      objectives: 'Aggregated spend conformance.',
      budget: {
        total: 1_000_000,
        currency: 'USD',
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

function intent(planId: string, amount: number, seller: string, owner = OWNER_A): Promise<Result> {
  return request(() => handleCheckGovernance({
    plan_id: planId,
    caller: owner,
    target_agent: seller,
    tool: 'create_media_buy',
    purchase_type: 'media_buy',
    proposed_commitment: { amount, currency: 'USD' },
    payload: { total_budget: { amount, currency: 'USD' } },
  }, ctx(owner)));
}

async function approved(planId: string, amount: number, seller: string, owner = OWNER_A): Promise<Result> {
  const check = await intent(planId, amount, seller, owner);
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
async function committed(planId: string, amount: number, seller: string, owner = OWNER_A): Promise<void> {
  const check = await approved(planId, amount, seller, owner);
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
});
