import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  checkCostCap,
  checkModelCostCap,
  recordCost,
  recordModelCost,
  formatCapExceededMessage,
  releaseCertificationReserve,
  resolveUserTier,
  buildSlackCostOptions,
  DAILY_BUDGET_USD,
  __setCostTrackerStore,
  __createInMemoryCostStore,
} from '../../src/addie/claude-cost-tracker.js';

/**
 * #2790 — per-user daily USD budget at the claude-client boundary.
 * Unit tests swap in an in-memory store via the DI seam so no DB
 * connection is needed.
 */

beforeEach(() => {
  __setCostTrackerStore(__createInMemoryCostStore());
});

describe('checkCostCap', () => {
  it('skips the cap when userId is missing (anonymous, unauthenticated paths)', async () => {
    const result = await checkCostCap(undefined, 'member_paid');
    expect(result.ok).toBe(true);
  });

  it('exempts known system users', async () => {
    const result = await checkCostCap('system:addie', 'member_paid');
    expect(result.ok).toBe(true);
  });

  it('allows calls while under the tier budget', async () => {
    const result = await checkCostCap('u1', 'member_free');
    expect(result.ok).toBe(true);
    expect(result.remainingUsd).toBe(DAILY_BUDGET_USD.member_free);
    expect(result.spentCents).toBe(0);
  });

  it('uses a bounded certification reserve after the normal tier budget', async () => {
    // $5.50 exceeds the free-member budget but stays within a $1 completion reserve.
    await recordCost('u-certification', 'claude-sonnet-4-6', {
      input_tokens: 1_833_334,
      output_tokens: 0,
    });

    expect((await checkCostCap('u-certification', 'member_free')).ok).toBe(false);
    const withReserve = await checkCostCap('u-certification', 'member_free', {
      certificationReserveUsd: 1,
    });
    expect(withReserve.ok).toBe(true);
    expect(withReserve.usedCertificationReserve).toBe(true);
    expect(withReserve.remainingUsd).toBeCloseTo(0.5, 4);
  });

  it('admits only one concurrent completion-reserve call per user', async () => {
    await recordCost('u-reserve-lease', 'claude-sonnet-4-6', {
      input_tokens: 1_833_334,
      output_tokens: 0,
    });
    const first = await checkCostCap('u-reserve-lease', 'member_free', {
      certificationReserveUsd: 1,
    });
    const concurrent = await checkCostCap('u-reserve-lease', 'member_free', {
      certificationReserveUsd: 1,
    });

    expect(first.ok).toBe(true);
    expect(first.certificationLeaseId).toBeTruthy();
    expect(concurrent.ok).toBe(false);
    expect(concurrent.reserveBusy).toBe(true);

    await releaseCertificationReserve('u-reserve-lease', first.certificationLeaseId);
    expect((await checkCostCap('u-reserve-lease', 'member_free', {
      certificationReserveUsd: 1,
    })).ok).toBe(true);
  });

  it('blocks the call that crosses the daily budget', async () => {
    // Burn just over the anonymous budget ($3 in current config) with one
    // big Opus charge. Opus input is $5/M-token, so compute the exact
    // number of input tokens needed to land just above the cap.
    const tokensToExceedCap = Math.ceil((DAILY_BUDGET_USD.anonymous * 1_000_000) / 5) + 1;
    await recordCost('u-cap', 'claude-opus-5', { input_tokens: tokensToExceedCap, output_tokens: 0 });
    const result = await checkCostCap('u-cap', 'anonymous');
    expect(result.ok).toBe(false);
    expect(result.remainingUsd).toBe(0);
    expect(result.spentCents).toBeGreaterThanOrEqual(DAILY_BUDGET_USD.anonymous * 100);
    expect(result.retryAfterMs).toBeGreaterThan(0);
    expect(result.tier).toBe('anonymous');
  });

  it('tracks users independently', async () => {
    const tokensToExceedCap = Math.ceil((DAILY_BUDGET_USD.anonymous * 1_000_000) / 5) + 1;
    await recordCost('u-heavy', 'claude-opus-5', { input_tokens: tokensToExceedCap, output_tokens: 0 });
    expect((await checkCostCap('u-heavy', 'anonymous')).ok).toBe(false);
    expect((await checkCostCap('u-light', 'anonymous')).ok).toBe(true);
  });

  it('applies different budgets per tier — paying members get more headroom', async () => {
    // Burn an amount that exceeds anonymous + member_free but stays under
    // member_paid. member_free is $5, anonymous is $3, member_paid is $25.
    // Sonnet input is $3/M-token; 2_000_000 tokens = $6 — over both lower
    // tiers, well under member_paid.
    await recordCost('u-tier', 'claude-sonnet-4-6', { input_tokens: 2_000_000, output_tokens: 0 });
    expect((await checkCostCap('u-tier', 'anonymous')).ok).toBe(false);
    expect((await checkCostCap('u-tier', 'member_free')).ok).toBe(false);
    expect((await checkCostCap('u-tier', 'member_paid')).ok).toBe(true);
  });

  it('does not cap AAO team usage', async () => {
    await recordCost('u-aao-team', 'claude-opus-5', { input_tokens: 10_000_000, output_tokens: 10_000_000 });
    const result = await checkCostCap('u-aao-team', 'aao_team');
    expect(result.ok).toBe(true);
    expect(result.tier).toBe('aao_team');
  });

  it('aggregates multiple recorded calls into the running total', async () => {
    // 10× small Haiku calls (10 * 100 micros = 1000 micros = $0.001)
    for (let i = 0; i < 10; i++) {
      await recordCost('u-sum', 'claude-haiku-4-5', { input_tokens: 100, output_tokens: 0 });
    }
    const result = await checkCostCap('u-sum', 'member_free');
    expect(result.ok).toBe(true);
    expect(result.spentCents).toBe(0); // under 1 cent
  });
});

describe('recordCost', () => {
  it('is a no-op when userId is missing', async () => {
    await recordCost(undefined, 'claude-haiku-4-5', { input_tokens: 1000, output_tokens: 500 });
    expect((await checkCostCap('u-noop', 'member_free')).spentCents).toBe(0);
  });

  it('is a no-op for system users (they shouldn\'t count toward any per-user cap)', async () => {
    await recordCost('system:addie', 'claude-opus-5', { input_tokens: 100_000, output_tokens: 50_000 });
    // Any non-system user starts fresh.
    expect((await checkCostCap('u-fresh', 'anonymous')).spentCents).toBe(0);
  });

  it('accumulates cost across calls for a single user', async () => {
    await recordCost('u-accum', 'claude-haiku-4-5', { input_tokens: 10_000, output_tokens: 5000 });
    await recordCost('u-accum', 'claude-sonnet-4-6', { input_tokens: 10_000, output_tokens: 5000 });
    const result = await checkCostCap('u-accum', 'member_paid');
    // Haiku: 10_000*1 + 5000*5 = 35_000 micros
    // Sonnet: 10_000*3 + 5000*15 = 105_000 micros
    // Total = 140_000 micros = $0.14 = 14 cents
    expect(result.spentCents).toBe(14);
  });
});

describe('provider-neutral live cost accounting', () => {
  // Gemini rates are dated windows, so pin the clock inside the reviewed
  // 2026 window rather than depending on the day CI runs.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T12:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('admits and records a reviewed Anthropic model with the established price', async () => {
    const admission = await checkModelCostCap('u-live-anthropic', 'member_free', {
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
    });
    expect(admission.ok).toBe(true);

    expect(await recordModelCost('u-live-anthropic', {
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      usage: { inputTokens: 10_000, outputTokens: 5_000 },
    })).toBe(true);

    expect((await checkCostCap('u-live-anthropic', 'member_free')).spentCents).toBe(11);
  });

  it('admits and records the explicit reviewed Gemini price against the same daily cap', async () => {
    const admission = await checkModelCostCap('u-live-gemini', 'anonymous', {
      provider: 'google',
      model: 'gemini-3.8-flash',
    });
    expect(admission.ok).toBe(true);

    expect(await recordModelCost('u-live-gemini', {
      provider: 'google',
      model: 'gemini-3.8-flash',
      usage: { inputTokens: 4_000_000, outputTokens: 0 },
    })).toBe(true);

    expect((await checkCostCap('u-live-gemini', 'anonymous')).ok).toBe(false);
  });

  it('records the frozen evaluator Gemini 3.7 dated revision at its canonical reviewed rate', async () => {
    // Evaluators still pin 3.7 and its reviewed dated revision. They must
    // resolve to the same reviewed rate, while the exact returned identifier
    // is retained.
    expect(await recordModelCost('u-live-gemini-revision', {
      provider: 'google',
      model: 'gemini-3.7-flash-20260801',
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    })).toBe(true);

    expect((await checkCostCap('u-live-gemini-revision', 'member_free')).spentCents).toBe(75);
  });

  it.each(['gemini-3.7-flash-preview', 'gemini-3.8-flash-20260801'])(
    'rejects unreviewed same-family model suffix %s rather than guessing its rate',
    async (model) => {
      const selection = { provider: 'google' as const, model };
      await expect(checkModelCostCap('u-unreviewed-suffix', 'member_free', selection))
        .resolves.toMatchObject({ ok: false, pricingUnsupported: true });
      expect(await recordModelCost('u-unreviewed-suffix', {
        ...selection,
        usage: { inputTokens: 1_000, outputTokens: 1_000 },
      })).toBe(false);
    },
  );

  it('rejects unknown provider/model pairs before admission and does not record them', async () => {
    const selection = { provider: 'openai', model: 'gpt-unreviewed' } as const;
    const admission = await checkModelCostCap('u-unknown-provider', 'member_free', selection);
    expect(admission).toMatchObject({ ok: false, pricingUnsupported: true });
    await expect(checkModelCostCap('u-unknown-model', 'member_free', {
      provider: 'google',
      model: 'gemini-unreviewed',
    })).resolves.toMatchObject({ ok: false, pricingUnsupported: true });
    expect(await recordModelCost('u-unknown-provider', {
      ...selection,
      usage: { inputTokens: 1_000, outputTokens: 1_000 },
    })).toBe(false);
    expect((await checkCostCap('u-unknown-provider', 'member_free')).spentCents).toBe(0);
  });

  it('rejects incomplete normalized usage without silently recording zero cost', async () => {
    expect(await recordModelCost('u-incomplete-usage', {
      provider: 'google',
      model: 'gemini-3.8-flash',
      usage: { inputTokens: 1_000 } as never,
    })).toBe(false);
    expect((await checkCostCap('u-incomplete-usage', 'member_free')).spentCents).toBe(0);
  });

  it('fails closed when the frozen Gemini 3.7 evaluator price expires', async () => {
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
    const event = {
      provider: 'google' as const,
      model: 'gemini-3.7-flash',
      usage: { inputTokens: 1_000, outputTokens: 0 },
    };
    await expect(checkModelCostCap('u-expired-gemini', 'member_free', event))
      .resolves.toMatchObject({ ok: false, pricingUnsupported: true });
    await expect(checkCostCap('u-expired-gemini', 'aao_team', { selection: event }))
      .resolves.toMatchObject({ ok: false, pricingUnsupported: true });
    await expect(recordModelCost('u-expired-gemini', event)).resolves.toBe(false);
  });

  // #9320: production requests gemini-3.8-flash, whose reviewed rate doubles
  // on 2027-01-01. The turn must still be admitted, at the new rate.
  it.each([
    // [instant, micros for 1M input + 1M output]
    ['2026-12-31T23:59:59.999Z', 4_500_000],
    ['2027-01-01T00:00:00.000Z', 9_000_000],
    ['2027-01-02T12:00:00.000Z', 9_000_000],
  ] as const)('admits a Gemini 3.8 production turn at %s at the rate in force', async (instant, micros) => {
    vi.setSystemTime(new Date(instant));
    const selection = { provider: 'google' as const, model: 'gemini-3.8-flash' };
    // The pre-dispatch check that runs before every exemption.
    await expect(checkCostCap('u-gemini-2027', 'member_free', { selection }))
      .resolves.toMatchObject({ ok: true });
    await expect(checkModelCostCap('u-gemini-2027', 'member_free', selection))
      .resolves.toMatchObject({ ok: true });
    expect(await recordModelCost('u-gemini-2027', {
      ...selection,
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    })).toBe(true);
    expect((await checkCostCap('u-gemini-2027', 'member_paid')).spentCents)
      .toBe(Math.round(micros / 10_000));
  });

  // The response canary requests gemini-4-hydrogen. Without a reviewed price
  // checkCostCap refuses every canary turn before any exemption.
  it.each([
    // [instant, micros for 1M input + 1M output]
    ['2026-12-09T12:00:00.000Z', 9_000_000],
    ['2027-01-02T12:00:00.000Z', 9_000_000],
  ] as const)('admits a Hydrogen canary turn at %s at its reviewed rate', async (instant, micros) => {
    vi.setSystemTime(new Date(instant));
    const selection = { provider: 'google' as const, model: 'gemini-4-hydrogen' };
    await expect(checkCostCap('u-hydrogen', 'member_free', { selection }))
      .resolves.toMatchObject({ ok: true });
    await expect(checkCostCap('u-hydrogen-team', 'aao_team', { selection }))
      .resolves.toMatchObject({ ok: true });
    await expect(checkModelCostCap('u-hydrogen', 'member_free', selection))
      .resolves.toMatchObject({ ok: true });
    expect(await recordModelCost('u-hydrogen', {
      ...selection,
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    })).toBe(true);
    expect((await checkCostCap('u-hydrogen', 'member_paid')).spentCents)
      .toBe(Math.round(micros / 10_000));
  });

  it('refuses Hydrogen before its reviewed price starts, and any other Gemini 4 identity', async () => {
    vi.setSystemTime(new Date('2026-11-11T23:59:59.999Z'));
    await expect(checkCostCap('u-hydrogen-early', 'aao_team', {
      selection: { provider: 'google', model: 'gemini-4-hydrogen' },
    })).resolves.toMatchObject({ ok: false, pricingUnsupported: true });
    vi.setSystemTime(new Date('2026-12-09T12:00:00.000Z'));
    for (const model of ['gemini-4-hydrogen-20261201', 'gemini-4-helium', 'gemini-4']) {
      await expect(checkCostCap('u-gemini-4', 'aao_team', { selection: { provider: 'google', model } }))
        .resolves.toMatchObject({ ok: false, pricingUnsupported: true });
    }
  });

  it('accumulates Anthropic and Gemini spend in one user/day budget', async () => {
    await recordModelCost('u-mixed-provider', {
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    });
    await recordModelCost('u-mixed-provider', {
      provider: 'google',
      model: 'gemini-3.8-flash',
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    });

    const result = await checkCostCap('u-mixed-provider', 'member_free');
    expect(result.spentCents).toBe(375);
    expect(result.remainingUsd).toBeCloseTo(1.25, 4);
  });
});

describe('buildSlackCostOptions', () => {
  it('charges a public home-workspace discussion to a bounded community scope, not the speaker', async () => {
    await recordCost('slack:U-PUBLIC', 'claude-opus-5', {
      input_tokens: 10_000_000,
      output_tokens: 10_000_000,
    });
    expect((await checkCostCap('slack:U-PUBLIC', 'member_free')).ok).toBe(false);

    const options = await buildSlackCostOptions(undefined, 'U-PUBLIC', {
      channelId: 'C-PUBLIC',
      isPrivate: false,
      isShared: false,
      isOrgShared: false,
    });

    expect(options).toEqual({
      costScope: {
        userId: 'slack-public-community',
        tier: 'public_community',
      },
    });
    await expect(buildSlackCostOptions(undefined, 'U-OTHER', {
      channelId: 'C-OTHER',
      isPrivate: false,
      isShared: false,
      isOrgShared: false,
    })).resolves.toEqual(options);
    expect((await checkCostCap(
      options.costScope.userId,
      options.costScope.tier,
    )).ok).toBe(true);

    await recordCost(options.costScope.userId, 'claude-opus-5', {
      input_tokens: 10_000_000,
      output_tokens: 10_000_000,
    });
    expect((await checkCostCap(
      options.costScope.userId,
      options.costScope.tier,
    )).ok).toBe(false);
  });

  it.each([
    ['DM / unresolved', undefined],
    ['private channel', { channelId: 'G-PRIVATE', isPrivate: true, isShared: false, isOrgShared: false }],
    ['Slack Connect channel', { channelId: 'C-SHARED', isPrivate: false, isShared: true, isOrgShared: false }],
    ['org-shared channel', { channelId: 'C-ORG', isPrivate: false, isShared: false, isOrgShared: true }],
    ['pending Slack Connect channel', { channelId: 'C-PENDING', isPrivate: false, isShared: false, isOrgShared: false, isPendingExtShared: true }],
    ['unknown sharing state', { channelId: 'C-UNKNOWN', isPrivate: false, isShared: undefined, isOrgShared: undefined }],
  ] as const)('keeps %s user-scoped', async (_label, channelContext) => {
    const options = await buildSlackCostOptions(undefined, 'U-PRIVATE', channelContext);

    expect(options).toEqual({
      costScope: { userId: 'slack:U-PRIVATE', tier: 'member_free' },
    });
  });
});

describe('formatCapExceededMessage', () => {
  it('gives a clean member-facing message without internal dollar amounts', () => {
    const msg = formatCapExceededMessage({
      ok: false,
      spentCents: 550,
      remainingUsd: 0,
      retryAfterMs: 45 * 60 * 1000,
      tier: 'member_free',
    });
    expect(msg).toContain('daily conversation limit');
    expect(msg).toContain('try again in about 1 hour');
    expect(msg).toContain('/dashboard/membership');
    expect(msg).toContain('Upgrade');
    expect(msg).not.toContain('$5.50');
    expect(msg).not.toContain('5 USD');
  });

  it('tells paying members to ping the team instead of upgrade', () => {
    const msg = formatCapExceededMessage({
      ok: false,
      spentCents: 2500,
      retryAfterMs: 60 * 60 * 1000,
      tier: 'member_paid',
    });
    expect(msg).toContain('AgenticAdvertising.org team');
    expect(msg).not.toContain('Upgrade');
  });

  it('describes a public channel capacity limit without blaming or upselling a participant', () => {
    const msg = formatCapExceededMessage({
      ok: false,
      spentCents: 2500,
      retryAfterMs: 60 * 60 * 1000,
      tier: 'public_community',
    });
    expect(msg).toContain('Public Addie discussions');
    expect(msg).toContain('conversation capacity');
    expect(msg).not.toContain('Upgrade');
    expect(msg).not.toContain('/dashboard/membership');
  });
});

describe('resolveUserTier', () => {
  it('returns anonymous for unauthenticated paths', () => {
    expect(resolveUserTier({ isAnonymous: true })).toBe('anonymous');
  });

  it('returns member_paid for active subscribers', () => {
    expect(resolveUserTier({ hasActiveSubscription: true })).toBe('member_paid');
  });

  it('returns aao_team for AAO staff/admin users regardless of subscription status', () => {
    expect(resolveUserTier({ isAAOTeam: true })).toBe('aao_team');
    expect(resolveUserTier({ isAAOTeam: true, hasActiveSubscription: true })).toBe('aao_team');
  });

  it('returns member_free when authenticated but no subscription', () => {
    expect(resolveUserTier({})).toBe('member_free');
    expect(resolveUserTier({ hasActiveSubscription: false })).toBe('member_free');
  });
});

describe('calendar-day (UTC midnight) reset semantics', () => {
  // #6048 — the daily budget resets at UTC midnight, not 24h after the
  // triggering charge. A user capped at 6pm UTC must be unblocked at
  // the next UTC midnight, not at 6pm the following day. Uses fake
  // timers so we can fast-forward across the boundary without a real
  // DB TTL.
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-22T18:00:00Z'));
    __setCostTrackerStore(__createInMemoryCostStore());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stays blocked until UTC midnight even if 24h has not elapsed since the charge', async () => {
    const tokensToExceedCap = Math.ceil((DAILY_BUDGET_USD.anonymous * 1_000_000) / 5) + 1;
    await recordCost('u-cal', 'claude-opus-5', { input_tokens: tokensToExceedCap, output_tokens: 0 });
    expect((await checkCostCap('u-cal', 'anonymous')).ok).toBe(false);

    // 14h later (08:00 UTC the next day) is well short of 24h since
    // the charge, but past UTC midnight — the cap must have reset.
    vi.setSystemTime(new Date('2026-04-23T08:00:00Z'));
    const result = await checkCostCap('u-cal', 'anonymous');
    expect(result.ok).toBe(true);
    expect(result.spentCents).toBe(0);
  });

  it('stays capped right up to 23:59:59.999 UTC on the day of the charge', async () => {
    const tokensToExceedCap = Math.ceil((DAILY_BUDGET_USD.anonymous * 1_000_000) / 5) + 1;
    await recordCost('u-cal2', 'claude-opus-5', { input_tokens: tokensToExceedCap, output_tokens: 0 });

    vi.setSystemTime(new Date('2026-04-22T23:59:59.999Z'));
    expect((await checkCostCap('u-cal2', 'anonymous')).ok).toBe(false);

    vi.setSystemTime(new Date('2026-04-23T00:00:00.000Z'));
    expect((await checkCostCap('u-cal2', 'anonymous')).ok).toBe(true);
  });

  it('retryAfterMs reflects time until the next UTC midnight, not a per-charge anniversary', async () => {
    // At 18:00 UTC, next midnight is 6h away regardless of when
    // within today's window the charges landed.
    const perChargeTokens = Math.ceil((DAILY_BUDGET_USD.anonymous * 1_000_000) / 5 / 3) + 1;
    await recordCost('u-slide', 'claude-opus-5', { input_tokens: perChargeTokens, output_tokens: 0 });
    vi.advanceTimersByTime(30 * 60 * 1000);
    await recordCost('u-slide', 'claude-opus-5', { input_tokens: perChargeTokens, output_tokens: 0 });
    vi.advanceTimersByTime(30 * 60 * 1000);
    await recordCost('u-slide', 'claude-opus-5', { input_tokens: perChargeTokens, output_tokens: 0 });

    const result = await checkCostCap('u-slide', 'anonymous');
    expect(result.ok).toBe(false);
    // Now is 19:00 UTC (18:00 + two 30min advances) → 5h to midnight.
    const retryHours = (result.retryAfterMs ?? 0) / 3_600_000;
    expect(retryHours).toBeGreaterThan(4.9);
    expect(retryHours).toBeLessThan(5.1);
  });

  it('does not count a charge from a previous UTC day toward today\'s budget', async () => {
    await recordCost('u-yesterday', 'claude-opus-5', { input_tokens: 10_000_000, output_tokens: 0 });
    expect((await checkCostCap('u-yesterday', 'anonymous')).ok).toBe(false);

    vi.setSystemTime(new Date('2026-04-23T00:00:01.000Z'));
    const result = await checkCostCap('u-yesterday', 'anonymous');
    expect(result.ok).toBe(true);
    expect(result.spentCents).toBe(0);
  });
});

describe('scope-key shape independence', () => {
  // Different identity schemes (WorkOS user IDs, Slack namespaced,
  // anonymous IP-hashed) must key independently — charging one
  // shouldn't exhaust another's budget.
  beforeEach(() => __setCostTrackerStore(__createInMemoryCostStore()));

  it('keys Slack, WorkOS, and anonymous scopes as distinct users', async () => {
    // Burn a WorkOS-style user's budget. Need >cap × $1M-tokens / $5-per-M
    // to exceed the anonymous cap with one Opus charge.
    const tokensToExceedCap = Math.ceil((DAILY_BUDGET_USD.anonymous * 1_000_000) / 5) + 1;
    await recordCost('user_01H9ABCDEFG', 'claude-opus-5', { input_tokens: tokensToExceedCap, output_tokens: 0 });
    expect((await checkCostCap('user_01H9ABCDEFG', 'anonymous')).ok).toBe(false);

    // A Slack-namespaced caller on the same underlying Slack user
    // is a separate key — their budget is untouched.
    expect((await checkCostCap('slack:U07ABCDEF', 'anonymous')).ok).toBe(true);

    // Anonymous IP-hashed scope is its own key too.
    expect((await checkCostCap('anon:abc123hash', 'anonymous')).ok).toBe(true);
  });

  it('keeps system users exempt even when a non-system caller with the same prefix is blocked', async () => {
    // A would-be spoofer that happens to have a `system:` prefix
    // but isn't on the literal allowlist gets limited like anyone
    // else (matches the tool-rate-limiter's literal-allowlist rule).
    const tokensToExceedCap = Math.ceil((DAILY_BUDGET_USD.anonymous * 1_000_000) / 5) + 1;
    await recordCost('system:fake', 'claude-opus-5', { input_tokens: tokensToExceedCap, output_tokens: 0 });
    expect((await checkCostCap('system:fake', 'anonymous')).ok).toBe(false);

    // The real system user is still exempt and runs uncapped.
    for (let i = 0; i < 100; i++) {
      expect((await checkCostCap('system:addie', 'anonymous')).ok).toBe(true);
    }
  });
});

describe('guards against bad usage inputs (claude-pricing)', () => {
  // costUsdMicros is the pricing helper, but its guards matter here
  // because a malformed upstream `usage` shouldn't poison the
  // per-user running total or disable the cap for everyone else.
  beforeEach(() => __setCostTrackerStore(__createInMemoryCostStore()));

  it('records zero for a NaN/negative/Infinity usage field rather than poisoning the total', async () => {
    await recordCost('u-bad', 'claude-sonnet-4-6', {
      input_tokens: Number.NaN,
      output_tokens: -100,
      cache_read_input_tokens: Infinity,
    });
    const result = await checkCostCap('u-bad', 'member_paid');
    expect(result.ok).toBe(true);
    expect(result.spentCents).toBe(0);
  });
});
