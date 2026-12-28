import { describe, expect, it } from 'vitest';
import { AddieModelConfig } from '../../../src/config/models.js';
import {
  GOOGLE_GEMINI_2027_PRICE_CHANGE_ISO,
  GOOGLE_GEMINI_3_8_FLASH_2027_PRICING_VERSION,
  GOOGLE_GEMINI_3_8_FLASH_PRICING_VERSION,
  GOOGLE_GEMINI_4_HYDROGEN_PRICE_START_ISO,
  GOOGLE_GEMINI_4_HYDROGEN_PRICING_VERSION,
  isPricingValidAt,
  resolveModelCostPricing,
} from '../../../src/addie/model-cost-pricing.js';
import {
  GOOGLE_RESPONSE_CANARY_MODEL,
  GOOGLE_RESPONSE_MODEL,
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

// Rates are dated windows; price explicit instants rather than the CI clock.
const DEC_2026 = new Date('2026-12-15T12:00:00.000Z');
const JAN_2027 = new Date('2027-01-02T00:00:00.000Z');

describe('frozen evaluator Gemini 3.7 implicit-cache pricing', () => {
  const price = resolveModelCostPricing('google', 'gemini-3.7-flash', DEC_2026)!;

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

  it('is never extended past Google\'s last published 3.7 rate', () => {
    expect(price.validBefore?.toISOString()).toBe(GOOGLE_GEMINI_2027_PRICE_CHANGE_ISO);
    const later = resolveModelCostPricing('google', 'gemini-3.7-flash', JAN_2027);
    expect(isPricingValidAt(later, JAN_2027.getTime())).toBe(false);
  });
});

describe('production Gemini 3.8 Flash pricing (#9320)', () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 };

  it('prices events before 2027-01-01 at the reviewed 2026 rate and version', () => {
    const price = resolveModelCostPricing('google', GOOGLE_RESPONSE_MODEL, DEC_2026)!;
    expect(price.version).toBe(GOOGLE_GEMINI_3_8_FLASH_PRICING_VERSION);
    expect(price.validFrom).toBeNull();
    expect(price.validBefore?.toISOString()).toBe(GOOGLE_GEMINI_2027_PRICE_CHANGE_ISO);
    // $0.075/M cached input + $3.75/M output (thinking included).
    expect(price.estimateCostMicros(usage)).toBe(3_825_000);
    expect(price.estimateCostMicros({ inputTokens: 1_000_000, outputTokens: 0 })).toBe(750_000);
  });

  it('prices events from 2027-01-01 at the reviewed 2027 rate and a new version', () => {
    const price = resolveModelCostPricing('google', GOOGLE_RESPONSE_MODEL, JAN_2027)!;
    expect(price.version).toBe(GOOGLE_GEMINI_3_8_FLASH_2027_PRICING_VERSION);
    expect(price.validFrom?.toISOString()).toBe(GOOGLE_GEMINI_2027_PRICE_CHANGE_ISO);
    expect(price.validBefore).toBeNull();
    // $0.15/M cached input + $7.50/M output (thinking included).
    expect(price.estimateCostMicros(usage)).toBe(7_650_000);
    // $1.50/M uncached input, with no long-context tier.
    expect(price.estimateCostMicros({ inputTokens: 1_000_000, outputTokens: 0 })).toBe(1_500_000);
  });

  it('switches windows exactly at the price change with no gap', () => {
    const change = Date.parse(GOOGLE_GEMINI_2027_PRICE_CHANGE_ISO);
    const before = resolveModelCostPricing('google', GOOGLE_RESPONSE_MODEL, new Date(change - 1))!;
    const after = resolveModelCostPricing('google', GOOGLE_RESPONSE_MODEL, new Date(change))!;
    expect(isPricingValidAt(before, change - 1)).toBe(true);
    expect(isPricingValidAt(after, change)).toBe(true);
    expect(before.validBefore?.getTime()).toBe(after.validFrom?.getTime());
    expect(before.version).not.toBe(after.version);
  });

  it.each(['gemini-3.8-pro', 'gemini-3.8-flash-20260801', 'gemini-3.9-flash'])('does not infer a price for %s', model => {
    expect(resolveModelCostPricing('google', model, DEC_2026)).toBeNull();
    expect(resolveModelCostPricing('google', model, JAN_2027)).toBeNull();
  });
});

describe('production Gemini 4 Hydrogen canary pricing', () => {
  it('prices the canary at the reviewed open-ended rate from 2026-11-12', () => {
    expect(GOOGLE_RESPONSE_CANARY_MODEL).toBe('gemini-4-hydrogen');
    for (const at of [DEC_2026, JAN_2027]) {
      const price = resolveModelCostPricing('google', GOOGLE_RESPONSE_CANARY_MODEL, at)!;
      expect(price.version).toBe(GOOGLE_GEMINI_4_HYDROGEN_PRICING_VERSION);
      expect(price.validFrom?.toISOString()).toBe(GOOGLE_GEMINI_4_HYDROGEN_PRICE_START_ISO);
      expect(price.validBefore).toBeNull();
      expect(isPricingValidAt(price, at.getTime())).toBe(true);
      // $1.50/M input, $7.50/M output (thinking included).
      expect(price.estimateCostMicros({ inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBe(9_000_000);
      // $0.075/M implicit-cache hit: a subset of input, never charged twice.
      expect(price.estimateCostMicros({ inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 1_000_000 })).toBe(75_000);
      expect(price.estimateCostMicros({
        inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 400_000, reasoningTokens: 600_000,
      })).toBe(900_000 + 30_000 + 7_500_000);
    }
  });

  it('is not valid before its start, so the canary cannot run on an unreviewed rate', () => {
    const start = Date.parse(GOOGLE_GEMINI_4_HYDROGEN_PRICE_START_ISO);
    const early = resolveModelCostPricing('google', GOOGLE_RESPONSE_CANARY_MODEL, new Date(start - 1));
    expect(isPricingValidAt(early, start - 1)).toBe(false);
    expect(isPricingValidAt(early, start)).toBe(true);
  });

  it.each(['gemini-4-hydrogen-20261201', 'gemini-4-helium', 'gemini-4'])('does not infer a price for %s', model => {
    expect(resolveModelCostPricing('google', model, DEC_2026)).toBeNull();
  });

  it('is never borrowed by another provider', () => {
    expect(resolveModelCostPricing('openai', GOOGLE_RESPONSE_CANARY_MODEL, DEC_2026)).toBeNull();
  });
});

const EXPIRY_WARNING_DAYS = 21;
const DAY_MS = 86_400_000;

/**
 * Walk the reviewed windows for one model from `from` until the horizon.
 * Returns null when every instant in [from, from + days] is priced, or the
 * first unpriced instant and the window that lapsed into it.
 */
function firstPricingGap(provider: string, model: string, from: number, days: number) {
  const horizon = from + days * DAY_MS;
  let at = from;
  let lapsed: string | undefined;
  for (let step = 0; step < 32; step += 1) {
    const price = resolveModelCostPricing(provider, model, new Date(at));
    if (!isPricingValidAt(price, at)) return { at, lapsed };
    if (price.validBefore === null || price.validBefore.getTime() > horizon) return null;
    lapsed = price.version;
    at = price.validBefore.getTime();
  }
  return { at, lapsed };
}

// checkCostCap refuses every turn whose non-Anthropic price has lapsed, before
// any user-tier exemption, and that refusal never falls back to Sonnet. A
// lapsed production price is therefore a full response outage. This guard
// runs on the real clock so CI turns red EXPIRY_WARNING_DAYS before the cliff,
// not on the day itself (#9320). It walks dated windows, so a reviewed
// successor window (such as the 2027 Gemini rate) counts as coverage.
describe('production response model pricing stays reviewed ahead of expiry', () => {
  const productionResponseModels = [
    // Gemini policy: production requests and is returned exactly this model.
    { provider: 'google', model: GOOGLE_RESPONSE_MODEL, role: 'Gemini primary' },
    // Response canary (ADDIE_GEMINI_RESPONSE_CANARY_MODEL), when enabled.
    { provider: 'google', model: GOOGLE_RESPONSE_CANARY_MODEL, role: 'Gemini response canary' },
    // Sonnet policy and emergency fallback.
    { provider: 'anthropic', model: AddieModelConfig.chat, role: 'Sonnet policy / fallback' },
  ] as const;

  it.each(productionResponseModels)(`$role ($provider/$model) has reviewed pricing for the next ${EXPIRY_WARNING_DAYS} days`, ({ provider, model }) => {
    const gap = firstPricingGap(provider, model, Date.now(), EXPIRY_WARNING_DAYS);
    expect(
      gap,
      gap === null ? '' : `${provider}/${model} has no reviewed price from ${new Date(gap.at).toISOString()}`
        + `${gap.lapsed ? ` (after ${gap.lapsed} lapses)` : ''}, `
        + `${Math.floor((gap.at - Date.now()) / DAY_MS)} days from now. After that checkCostCap refuses every turn on this model. `
        + 'Review the provider\'s published rate and add a dated window in server/src/addie/model-cost-pricing.ts, '
        + 'or switch ADDIE_RESPONSE_PROVIDER per docs/runbooks/addie-gemini-direct.md. See #9320.',
    ).toBeNull();
  });

  it('detects a lapse with no reviewed successor inside the warning window', () => {
    // The frozen 3.7 identity has no successor window: from mid-December it
    // must be reported, which is what kept production off it.
    expect(firstPricingGap('google', 'gemini-3.7-flash', DEC_2026.getTime(), EXPIRY_WARNING_DAYS))
      .toEqual({ at: Date.parse(GOOGLE_GEMINI_2027_PRICE_CHANGE_ISO), lapsed: 'google-gemini-3.7-flash-through-2026-12-31' });
    expect(firstPricingGap('google', GOOGLE_RESPONSE_MODEL, DEC_2026.getTime(), EXPIRY_WARNING_DAYS)).toBeNull();
  });
});
