/**
 * sync_plans fails closed when the hosted policy registry lookup fails
 * (adcp#9084). With a database configured, `policy_ids` resolve through
 * `bulkResolve`; if that throws, the plan is refused as retryable instead of
 * being accepted with unresolved policies, and a warn log records the failure
 * without the policy IDs themselves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { warn, bulkResolve } = vi.hoisted(() => ({
  warn: vi.fn(),
  bulkResolve: vi.fn(),
}));

// Only the policy registry sees a configured database. Session state and the
// other training-agent stores keep their in-memory backends.
vi.mock('../../src/db/client.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/db/client.js')>()),
  isDatabaseInitialized: () => (new Error().stack ?? '').includes('training-agent/governance-policy-registry.ts'),
}));
vi.mock('../../src/db/policies-db.js', () => ({ bulkResolve }));
vi.mock('../../src/logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/logger.js')>();
  return {
    ...actual,
    createLogger: (name: string) => name === 'training-agent-policy-registry'
      ? { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() }
      : actual.createLogger(name),
  };
});

import '../../src/training-agent/task-handlers.js';
import { handleSyncPlans } from '../../src/training-agent/governance-handlers.js';
import { clearSessions, runWithSessionContext } from '../../src/training-agent/state.js';
import type { TrainingContext } from '../../src/training-agent/types.js';

const OWNER_CTX: TrainingContext = { mode: 'open', authenticatedAgentUrl: 'https://owner.example' };
const PLAN = {
  plan_id: 'plan-registry-unavailable',
  brand: { domain: 'registry.example' },
  objectives: 'A plan whose registry policies must resolve before it is accepted.',
  budget: { total: 10_000, currency: 'USD', reallocation_unlimited: true },
  flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
};

type Result = Record<string, any>;

describe('sync_plans policy registry failure', () => {
  beforeEach(() => {
    clearSessions();
    warn.mockReset();
    bulkResolve.mockReset();
  });

  afterEach(() => {
    clearSessions();
  });

  it('refuses the plan as retryable, leaves the plan unchanged and logs a warning', async () => {
    await runWithSessionContext(async () => {
      const first = await handleSyncPlans({ plans: [PLAN] }, OWNER_CTX) as Result;
      expect(first.errors).toBeUndefined();
      expect(first.plans[0].version).toBe(1);

      bulkResolve.mockRejectedValueOnce(new TypeError('connection terminated'));
      const refused = await handleSyncPlans({
        plans: [{ ...PLAN, objectives: 'Changed objectives.', policy_ids: ['eu_dsa_political_targeting'] }],
      }, OWNER_CTX) as Result;
      expect(refused.errors).toEqual([expect.objectContaining({
        code: 'SERVICE_UNAVAILABLE',
        recovery: 'transient',
        field: 'plans[0].policy_ids',
      })]);
      expect(refused.plans).toBeUndefined();

      expect(warn).toHaveBeenCalledTimes(1);
      const [fields] = warn.mock.calls[0];
      expect(fields).toEqual({ errorType: 'TypeError', policyIdCount: 1 });
      expect(JSON.stringify(warn.mock.calls[0])).not.toContain('eu_dsa_political_targeting');

      // The refused sync did not write: the next accepted sync is version 2.
      const next = await handleSyncPlans({ plans: [{ ...PLAN, objectives: 'Third objectives.' }] }, OWNER_CTX) as Result;
      expect(next.errors).toBeUndefined();
      expect(next.plans[0].version).toBe(2);
    });
  });

  it('resolves through bulkResolve alone when a database is configured', async () => {
    bulkResolve.mockResolvedValueOnce({ uk_hfss: { policy_id: 'uk_hfss' }, adcp_conformance_unregistered_policy: null });
    const result = await handleSyncPlans({
      plans: [{ ...PLAN, policy_ids: ['uk_hfss', 'adcp_conformance_unregistered_policy'] }],
    }, OWNER_CTX) as Result;
    expect(result.errors).toEqual([expect.objectContaining({ code: 'REFERENCE_NOT_FOUND', field: 'plans[0].policy_ids' })]);
    expect(result.errors[0].message).toContain('adcp_conformance_unregistered_policy');
    expect(result.errors[0].message).not.toContain('uk_hfss');
    expect(warn).not.toHaveBeenCalled();
  });
});
