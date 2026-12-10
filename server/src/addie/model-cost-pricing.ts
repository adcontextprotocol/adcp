/**
 * Reviewed live pricing for provider-normalized Addie model usage.
 *
 * This is deliberately a static, exact provider/model registry. A provider
 * activation must add its rate here in the same reviewed change; it must not
 * inherit another provider's fallback rate.
 */

import {
  CLAUDE_PRICING_VERSION,
  costUsdMicros,
  resolveKnownClaudePricingModel,
} from './claude-pricing.js';
import {
  GOOGLE_RESPONSE_CANARY_MODEL,
  GOOGLE_RESPONSE_MODEL,
  isGoogleRouterModelRevision,
} from './model-providers/google-generate-content-provider.js';
import type { ModelProviderId, ModelUsage } from './model-providers/model-provider.js';
import { OPENAI_ROUTER_MODEL } from './model-providers/openai-responses-provider.js';

export const GOOGLE_GEMINI_3_7_FLASH_PRICING_VERSION =
  'google-gemini-3.7-flash-through-2026-12-31' as const;
export const GOOGLE_GEMINI_3_8_FLASH_PRICING_VERSION =
  'google-gemini-3.8-flash-through-2026-12-31' as const;
export const GOOGLE_GEMINI_3_8_FLASH_2027_PRICING_VERSION =
  'google-gemini-3.8-flash-from-2027-01-01' as const;
export const GOOGLE_GEMINI_4_HYDROGEN_PRICING_VERSION =
  'google-gemini-4-hydrogen-from-2026-11-12' as const;
/** First instant of Gemini 4 Hydrogen's reviewed Standard-tier rate. */
export const GOOGLE_GEMINI_4_HYDROGEN_PRICE_START_ISO = '2026-11-12T00:00:00.000Z';

/** Google's published Gemini 3.8 Flash Standard-tier price change. */
export const GOOGLE_GEMINI_2027_PRICE_CHANGE_ISO = '2027-01-01T00:00:00.000Z';
const GOOGLE_GEMINI_2027_PRICE_CHANGE_MS = Date.parse(GOOGLE_GEMINI_2027_PRICE_CHANGE_ISO);

export interface ModelCostPricing {
  provider: ModelProviderId;
  model: string;
  version: string;
  /** First instant this reviewed rate applies; null when it has no start. */
  validFrom: Date | null;
  /** First instant this reviewed rate no longer applies; null when open-ended. */
  validBefore: Date | null;
  estimateCostMicros: (usage: ModelUsage) => number;
}

/** True when `pricing` is a reviewed rate that applies at `at` (epoch ms). */
export function isPricingValidAt(
  pricing: ModelCostPricing | null,
  at: number,
): pricing is ModelCostPricing {
  return pricing !== null
    && (pricing.validFrom === null || at >= pricing.validFrom.getTime())
    && (pricing.validBefore === null || at < pricing.validBefore.getTime());
}

interface GoogleFlashRates {
  inputPerMillion: number;
  cachedInputPerMillion: number;
  outputPerMillion: number;
}

/**
 * Gemini Flash Standard-tier charge for one normalized usage tuple. Google
 * publishes a single rate per token class for these models (no long-context
 * tier), and output includes thinking tokens. Rates are USD per 1M tokens,
 * which is numerically micros per token. Explicit-cache storage is not
 * charged: this adapter uses implicit caching and has no storage lifecycle.
 * A cache-read count above input is charged in addition to all input,
 * rather than deriving a negative uncached-input count.
 */
function googleFlashCostMicros(usage: ModelUsage, rates: GoogleFlashRates): number {
  const cacheReadTokens = usage.cacheReadTokens ?? 0;
  const cacheWriteTokens = usage.cacheWriteTokens ?? 0;
  const uncachedInput = cacheReadTokens <= usage.inputTokens
    ? usage.inputTokens - cacheReadTokens
    : usage.inputTokens;
  return Math.ceil(
    uncachedInput * rates.inputPerMillion
    + cacheReadTokens * rates.cachedInputPerMillion
    + cacheWriteTokens * rates.inputPerMillion
    + usage.outputTokens * rates.outputPerMillion,
  );
}

// Official Standard paid-tier pricing, checked 2026-09-17 (3.7) and
// 2026-11-06 (3.8): $0.75/M input, $0.075/M cached input and $3.75/M output
// (including thinking tokens), through 2026-12-31.
const GOOGLE_FLASH_RATES_THROUGH_2026: GoogleFlashRates = {
  inputPerMillion: 0.75,
  cachedInputPerMillion: 0.075,
  outputPerMillion: 3.75,
};
// https://aistudio.google.com/docs/pricing#gemini-3.8-flash (the
// ai.google.dev/gemini-api/docs/pricing URL redirects there), raw page
// checked 2026-12-04. Gemini 3.8 Flash, Standard paid tier, "starting
// January 1, 2027": $1.50/M input, $0.15/M context-caching (cached input) and
// $7.50/M output including thinking tokens. No long-context tier is listed.
// Explicit-cache storage rises to $1.00/M tokens/hour; not charged here (see
// googleFlashCostMicros). No later change or end date is published.
const GOOGLE_FLASH_RATES_FROM_2027: GoogleFlashRates = {
  inputPerMillion: 1.5,
  cachedInputPerMillion: 0.15,
  outputPerMillion: 7.5,
};

// Gemini 4 Hydrogen, Standard paid tier from 2026-11-12, open-ended: $1.50/M
// input, $0.075/M implicit-cache hit and $7.50/M output including thinking
// tokens; no long-context tier. The same reviewed rate the 2026-12-09 Hydrogen
// A/B used (server/src/addie/eval/dated-pricing-cohort.ts). Cached input is
// half the 3.8 Flash 2027 cached rate; input and output match it.
const GOOGLE_HYDROGEN_RATES: GoogleFlashRates = {
  inputPerMillion: 1.5,
  cachedInputPerMillion: 0.075,
  outputPerMillion: 7.5,
};

/** A complete provider-normalized usage tuple is required for live charging. */
export function hasCompleteModelUsage(usage: unknown): usage is ModelUsage {
  if (!usage || typeof usage !== 'object') return false;
  const value = usage as Record<string, unknown>;
  const isSafeCount = (count: unknown): count is number =>
    typeof count === 'number' && Number.isSafeInteger(count) && count >= 0;
  return isSafeCount(value.inputTokens)
    && isSafeCount(value.outputTokens)
    && (value.reasoningTokens === undefined || isSafeCount(value.reasoningTokens))
    && (value.cacheReadTokens === undefined || isSafeCount(value.cacheReadTokens))
    && (value.cacheWriteTokens === undefined || isSafeCount(value.cacheWriteTokens));
}

/**
 * Resolve only reviewed provider/model rates. Provider adapters may return an
 * explicitly accepted dated revision of their requested canonical model; that
 * revision is recorded verbatim, while this registry prices it by the one
 * reviewed canonical rate. No other provider/model family is inferred.
 *
 * A model with dated reviewed windows resolves to the window containing `at`.
 * Callers still check `isPricingValidAt` before charging live spend.
 */
export function resolveModelCostPricing(
  provider: ModelProviderId | string,
  model: string,
  /** The instant being priced: the event time, defaulting to now. */
  at: Date = new Date(Date.now()),
): ModelCostPricing | null {
  const canonicalAnthropicModel = provider === 'anthropic'
    ? resolveKnownClaudePricingModel(model)
    : null;
  if (provider === 'anthropic' && canonicalAnthropicModel) {
    return {
      provider: 'anthropic',
      model,
      version: `${CLAUDE_PRICING_VERSION}:${canonicalAnthropicModel}`,
      validFrom: null,
      validBefore: null,
      estimateCostMicros: (usage) => costUsdMicros(canonicalAnthropicModel, {
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        cache_read_input_tokens: usage.cacheReadTokens,
        cache_creation_input_tokens: usage.cacheWriteTokens,
      }),
    };
  }
  // Exact identity matches the Responses adapter's allowlist. Do not guess a
  // price for another OpenAI model or an unreviewed dated revision.
  if (provider === 'openai' && model === OPENAI_ROUTER_MODEL) {
    return {
      provider: 'openai', model,
      version: 'openai-gpt-5.6-luna-standard-2026-09-11',
      validFrom: null,
      validBefore: null,
      // https://developers.openai.com/api/docs/models/gpt-5.6-luna
      // Checked 2026-09-11: $0.20/M input, $0.02/M cached input,
      // $1.20/M output; cache writes replace input at 1.25x its rate.
      // Above 272K input tokens, input is 2x and output is 1.5x.
      estimateCostMicros: (usage) => {
        const reads = usage.cacheReadTokens ?? 0;
        const writes = usage.cacheWriteTokens ?? 0;
        const uncachedInput = reads + writes <= usage.inputTokens
          ? usage.inputTokens - reads - writes : usage.inputTokens;
        const longContext = usage.inputTokens > 272_000;
        // Reasoning is already included in normalized outputTokens.
        return Math.ceil(
          (uncachedInput * 0.2 + reads * 0.02 + writes * 0.25) * (longContext ? 2 : 1)
          + usage.outputTokens * 1.2 * (longContext ? 1.5 : 1),
        );
      },
    };
  }
  // Frozen evaluator/replay identity: Gemini 3.7 Flash and its reviewed
  // eight-digit dated revisions (for example `...-20260801`). Google retired
  // 3.7 and no longer publishes a rate for it, so this entry is never
  // extended; production requests 3.8 (#9320). Evaluators price their
  // historical events against this window.
  if (provider === 'google' && isGoogleRouterModelRevision(model)) {
    return {
      provider: 'google',
      model,
      version: GOOGLE_GEMINI_3_7_FLASH_PRICING_VERSION,
      validFrom: null,
      validBefore: new Date(GOOGLE_GEMINI_2027_PRICE_CHANGE_MS),
      estimateCostMicros: (usage) => googleFlashCostMicros(usage, GOOGLE_FLASH_RATES_THROUGH_2026),
    };
  }
  // Production response model, exact identity only. Two contiguous reviewed
  // windows selected by the priced instant, so an event before 2027-01-01
  // keeps the old rate and its own version string.
  if (provider === 'google' && model === GOOGLE_RESPONSE_MODEL) {
    return at.getTime() < GOOGLE_GEMINI_2027_PRICE_CHANGE_MS
      ? {
          provider: 'google',
          model,
          version: GOOGLE_GEMINI_3_8_FLASH_PRICING_VERSION,
          validFrom: null,
          validBefore: new Date(GOOGLE_GEMINI_2027_PRICE_CHANGE_MS),
          estimateCostMicros: (usage) => googleFlashCostMicros(usage, GOOGLE_FLASH_RATES_THROUGH_2026),
        }
      : {
          provider: 'google',
          model,
          version: GOOGLE_GEMINI_3_8_FLASH_2027_PRICING_VERSION,
          validFrom: new Date(GOOGLE_GEMINI_2027_PRICE_CHANGE_MS),
          // Open-ended like the other reviewed non-Anthropic rates: Google
          // publishes no later change. Re-review and add a dated window when
          // it does; the expiry guard in model-cost-pricing.test.ts walks
          // these windows.
          validBefore: null,
          estimateCostMicros: (usage) => googleFlashCostMicros(usage, GOOGLE_FLASH_RATES_FROM_2027),
        };
  }
  // Production response canary model, exact identity only. Without a reviewed
  // price checkCostCap refuses every canary turn, which would be an outage for
  // the canary arm. Open-ended like the 3.8 Flash 2027 window; the expiry guard
  // in model-cost-pricing.test.ts walks it too.
  if (provider === 'google' && model === GOOGLE_RESPONSE_CANARY_MODEL) {
    return {
      provider: 'google',
      model,
      version: GOOGLE_GEMINI_4_HYDROGEN_PRICING_VERSION,
      validFrom: new Date(GOOGLE_GEMINI_4_HYDROGEN_PRICE_START_ISO),
      validBefore: null,
      estimateCostMicros: (usage) => googleFlashCostMicros(usage, GOOGLE_HYDROGEN_RATES),
    };
  }
  return null;
}
