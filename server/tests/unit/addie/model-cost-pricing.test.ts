import { describe, expect, it } from 'vitest';
import { AddieModelConfig } from '../../../src/config/models.js';
import { resolveModelCostPricing } from '../../../src/addie/model-cost-pricing.js';
import {
  GOOGLE_RESPONSE_REDIRECT_MODEL,
  GOOGLE_ROUTER_MODEL,
} from '../../../src/addie/model-providers/google-generate-content-provider.js';

describe('live Luna router pricing', () => {
  const price = resolveModelCostPricing('openai', 'gpt-5.6-luna')!;

  it('accounts for cache reads and writes as subsets of input, and reasoning as part of output', () => {
    expect(price.estimateCostMicros({
      inputTokens: 1000, outputTokens: 200, cacheReadTokens: 200, cacheWriteTokens: 100, reasoningTokens: 100,
    })).toBe(409);
  });

  it('applies the long-context premium only above the documented threshold', () => {
    expect(price.estimateCostMicros({ inputTokens: 272_000, outputTokens: 1000 })).toBe(55_600);
    expect(price.estimateCostMicros({ inputTokens: 272_001, outputTokens: 1000 })).toBe(110_601);
  });

  it.each(['gpt-5.6-luna-unknown', 'gpt-5.6-terra', 'gpt-5.6-sol'])('does not infer a rate for %s', model => {
    expect(resolveModelCostPricing('openai', model)).toBeNull();
  });
});

describe('live Gemini 3.7 implicit-cache pricing', () => {
  const price = resolveModelCostPricing('google', 'gemini-3.7-flash')!;

  it('prices cache reads as a discounted subset of input and includes thinking in output', () => {
    expect(price.estimateCostMicros({
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      reasoningTokens: 250_000,
    })).toBe(3_825_000);
  });

  it('does not require a cache-write receipt for an implicit cache hit', () => {
    expect(price.estimateCostMicros({
      inputTokens: 10,
      outputTokens: 0,
      cacheReadTokens: 7,
    })).toBe(3);
  });
});

describe('live Gemini 3.8 response redirect pricing', () => {
  it('uses the independently reviewed 3.8 rate and cutoff for the actual returned identity', () => {
    const price = resolveModelCostPricing('google', 'gemini-3.8-flash')!;
    expect(price.version).toBe('google-gemini-3.8-flash-through-2026-12-31');
    expect(price.validBefore?.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(price.estimateCostMicros({
      inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000,
    })).toBe(3_825_000);
  });

  it.each(['gemini-3.8-pro', 'gemini-3.8-flash-20260801', 'gemini-3.9-flash'])('does not infer a price for %s', model => {
    expect(resolveModelCostPricing('google', model)).toBeNull();
  });
});

// checkCostCap refuses every turn whose non-Anthropic price has lapsed, before
// any user-tier exemption, and that refusal never falls back to Sonnet. A
// lapsed production price is therefore a full response outage. This guard
// runs on the real clock so CI turns red EXPIRY_WARNING_DAYS before the cliff,
// not on the day itself (#9320).
describe('production response model pricing stays reviewed ahead of expiry', () => {
  const EXPIRY_WARNING_DAYS = 21;
  const productionResponseModels = [
    // Gemini policy: the cost pre-check prices the requested model.
    { provider: 'google', model: GOOGLE_ROUTER_MODEL, role: 'Gemini primary (requested identity)' },
    // Google serves deprecated 3.7 requests with 3.8; accounting prices the returned identity.
    { provider: 'google', model: GOOGLE_RESPONSE_REDIRECT_MODEL, role: 'Gemini redirect (returned identity)' },
    // Sonnet policy and emergency fallback.
    { provider: 'anthropic', model: AddieModelConfig.chat, role: 'Sonnet policy / fallback' },
  ] as const;

  it.each(productionResponseModels)(`$role ($provider/$model) has a reviewed price valid for ${EXPIRY_WARNING_DAYS}+ days`, ({ provider, model }) => {
    const price = resolveModelCostPricing(provider, model);
    expect(price, `${provider}/${model} has no reviewed price; every turn would be refused`).not.toBeNull();
    if (price!.validBefore === null) return;
    const daysLeft = (price!.validBefore.getTime() - Date.now()) / 86_400_000;
    expect(
      daysLeft,
      `${provider}/${model} pricing (${price!.version}) lapses at ${price!.validBefore.toISOString()}, `
        + `${Math.floor(daysLeft)} days from now. After that checkCostCap refuses every turn on this model. `
        + 'Review the provider\'s published rate and add a new entry in server/src/addie/model-cost-pricing.ts, '
        + 'or switch ADDIE_RESPONSE_PROVIDER per docs/runbooks/addie-gemini-direct.md. See #9320.',
    ).toBeGreaterThan(EXPIRY_WARNING_DAYS);
  });
});
