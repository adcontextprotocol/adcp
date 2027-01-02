/**
 * Immutable, credential-free price evidence for the prospective Addie model
 * evaluation. This is accounting input only: it does not construct a provider
 * or authorize a dispatch.
 */
import { createHash } from 'node:crypto';
import { types as utilTypes } from 'node:util';
import { ModelConfig } from '../../config/models.js';
import { resolveKnownClaudePricingModel } from '../claude-pricing.js';
import {
  GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL,
  GOOGLE_DIRECT_FULL_SUITE_MODEL,
  GOOGLE_ROUTER_MODEL,
  googleReturnedModelIdentityMatches,
} from '../model-providers/google-generate-content-provider.js';
import {
  OPENAI_ROUTER_MODEL,
  openaiReturnedModelIdentityMatches,
} from '../model-providers/openai-responses-provider.js';
import type { ModelProviderId } from '../model-providers/model-provider.js';
import { isDeepFrozenJsonData } from '../model-providers/capabilities.js';

const COHORT_DIGEST_DOMAIN = 'adcp:addie:dated-prospective-pricing-cohort:v1\0';
const PROFILE_DIGEST_DOMAIN = 'adcp:addie:dated-prospective-pricing-profile:v1\0';
const CHECKED_AT = '2026-09-05T23:55:26.000Z';
/** Separate evidence date for the direct full-suite-only candidate expansion. */
const DIRECT_FULL_SUITE_CHECKED_AT = '2026-09-08T09:00:00.000Z';
/** Evidence date of the reviewed 2027 Gemini 3.8 Flash rate (model-cost-pricing.ts). */
const GOOGLE_3_8_2027_CHECKED_AT = '2026-12-04T00:00:00.000Z';
/** Evidence date of the Hydrogen A/B approval that recorded the candidate rate. */
const GOOGLE_HYDROGEN_CHECKED_AT = '2026-12-09T00:00:00.000Z';
/** Evidence date of the Claude Sonnet 5.5 rate on the Anthropic pricing page. */
const ANTHROPIC_SONNET_5_5_CHECKED_AT = '2026-12-08T00:00:00.000Z';
/** Evidence date of the GPT-5.6 Sol standard rate and the GPT-6.2 Sol rate on OpenAI's model pages. */
const OPENAI_SOL_2026_12_CHECKED_AT = '2026-12-14T00:00:00.000Z';
/** GPT-5.6 Sol promotional pricing ran through 2026-11-30; standard pricing applies from here. */
const OPENAI_GPT_5_6_SOL_STANDARD_FROM = '2026-12-01T00:00:00.000Z';

export type EvaluationPricingCandidateId =
  | 'anthropic-router'
  | 'anthropic-generation'
  | 'openai-router-generator'
  | 'openai-direct-full-suite-terra'
  | 'openai-direct-full-suite-sol'
  | 'google-router-generator'
  | 'google-direct-full-suite-3-8'
  | 'google-direct-full-suite-3-8-from-2027'
  | 'google-direct-full-suite-hydrogen'
  | 'anthropic-direct-full-suite-opus'
  | 'anthropic-direct-full-suite-sonnet-5-5'
  | 'openai-direct-full-suite-sol-from-2026-12-01'
  | 'openai-direct-full-suite-sol-6-2';
export type CacheAccounting = 'additive' | 'subset' | 'unsupported';

export interface OfficialPricingSource {
  readonly provider: ModelProviderId;
  readonly url: string;
  readonly retrievedAt: string;
  readonly unit: 'USD per 1M tokens';
  readonly serviceTier: 'standard';
  readonly currency: 'USD';
  readonly evidence: string;
}

export interface DatedPricingRecord {
  readonly candidateId: EvaluationPricingCandidateId;
  readonly provider: ModelProviderId;
  readonly model: string;
  readonly serviceTier: 'standard';
  /** First instant this reviewed cohort, rather than an inferred provider rate, is usable. */
  readonly effectiveFrom: string;
  /** Exclusive upper bound; null only where the official evidence has no expiry. */
  readonly effectiveBefore: string | null;
  readonly profileId: string;
  readonly rates: {
    readonly inputUsdPerMillionTokens: number;
    readonly outputUsdPerMillionTokens: number;
    readonly cacheReadUsdPerMillionTokens: number | null;
    readonly cacheWriteUsdPerMillionTokens: number | null;
    readonly cacheReadAccounting: CacheAccounting;
    readonly cacheWriteAccounting: CacheAccounting;
  };
  readonly source: OfficialPricingSource;
  /** The pre-existing fixed-trace ledger description, retained for artifact compatibility. */
  readonly sourceLabel: string;
  readonly identityDependency: 'not_required' | 'exact_returned_model_identity_enforced';
}

export interface DatedPricingProfile {
  readonly candidateId: EvaluationPricingCandidateId;
  readonly provider: ModelProviderId;
  readonly model: string;
  readonly serviceTier: 'standard';
  readonly profileId: string;
  readonly inputUsdPerMillionTokens: number;
  readonly outputUsdPerMillionTokens: number;
  readonly cacheReadUsdPerMillionTokens: number | null;
  readonly cacheWriteUsdPerMillionTokens: number | null;
  readonly cacheReadAccounting: CacheAccounting;
  readonly cacheWriteAccounting: CacheAccounting;
  readonly source: string;
  readonly sourceEvidence: OfficialPricingSource;
  readonly effectiveFrom: string;
  readonly effectiveBefore: string | null;
  readonly identityDependency: DatedPricingRecord['identityDependency'];
}

/**
 * Module-issued identity for an immutable profile. It prevents a diagnostic
 * ledger from accepting a frozen lookalike at admission or settlement.
 */
export interface DatedPricingProfileIdentity {
  readonly digest: string;
  readonly candidateId: EvaluationPricingCandidateId;
  readonly profileId: string;
  readonly provider: ModelProviderId;
  readonly model: string;
}

export interface DatedPricingUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

/**
 * The rate-bearing portion of a dated profile.  Keep this structural so every
 * diagnostic ledger can use the same cache accounting model without copying
 * provider-specific arithmetic.
 */
export interface DatedPricingCostProfile {
  readonly inputUsdPerMillionTokens: number;
  readonly outputUsdPerMillionTokens: number;
  readonly cacheReadUsdPerMillionTokens?: number | null;
  readonly cacheWriteUsdPerMillionTokens?: number | null;
  readonly cacheReadAccounting?: CacheAccounting;
  readonly cacheWriteAccounting?: CacheAccounting;
}

export type DatedPricingUnavailabilityReason =
  | 'candidate_model_drift'
  | 'returned_model_identity_unproven'
  | 'pricing_record_missing'
  | 'pricing_record_invalid'
  | 'pricing_outside_effective_interval';

export interface DatedPricingCohort {
  readonly checkedAt: string;
  readonly requestedAt: string;
  readonly digest: string;
  readonly profiles: readonly DatedPricingProfile[];
}

export type ResolveDatedPricingCohortResult =
  | { readonly status: 'available'; readonly cohort: DatedPricingCohort }
  | {
    readonly status: 'unavailable';
    readonly reasons: readonly { readonly candidateId: EvaluationPricingCandidateId; readonly reason: DatedPricingUnavailabilityReason }[];
  };

/** Candidate ownership is part of the reviewed cohort, not live configuration. */
const CANDIDATE_PROVIDERS: Readonly<Record<EvaluationPricingCandidateId, ModelProviderId>> = Object.freeze({
  'anthropic-router': 'anthropic',
  'anthropic-generation': 'anthropic',
  'openai-router-generator': 'openai',
  'openai-direct-full-suite-terra': 'openai',
  'openai-direct-full-suite-sol': 'openai',
  'google-router-generator': 'google',
  'google-direct-full-suite-3-8': 'google',
  'google-direct-full-suite-3-8-from-2027': 'google',
  'google-direct-full-suite-hydrogen': 'google',
  'anthropic-direct-full-suite-opus': 'anthropic',
  'anthropic-direct-full-suite-sonnet-5-5': 'anthropic',
  'openai-direct-full-suite-sol-from-2026-12-01': 'openai',
  'openai-direct-full-suite-sol-6-2': 'openai',
});

const OFFICIAL_PRICING_RECORDS: readonly DatedPricingRecord[] = deepFreeze([
  {
    candidateId: 'anthropic-router', provider: 'anthropic', model: 'claude-haiku-4-5',
    serviceTier: 'standard', effectiveFrom: CHECKED_AT, effectiveBefore: null,
    profileId: 'anthropic-standard-2026-09:claude-haiku-4-5',
    rates: {
      inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 5,
      cacheReadUsdPerMillionTokens: 0.1, cacheWriteUsdPerMillionTokens: 1.25,
      cacheReadAccounting: 'additive', cacheWriteAccounting: 'additive',
    },
    source: {
      provider: 'anthropic', url: 'https://platform.claude.com/docs/en/about-claude/pricing',
      retrievedAt: CHECKED_AT, unit: 'USD per 1M tokens', serviceTier: 'standard', currency: 'USD',
      evidence: 'Claude API standard rates; cache reads are 0.1x and five-minute writes are 1.25x base input.',
    },
    sourceLabel: 'Anthropic pricing page: Claude Haiku 4.5, checked 2026-09-05.',
    identityDependency: 'not_required',
  },
  {
    candidateId: 'anthropic-direct-full-suite-opus', provider: 'anthropic', model: 'claude-opus-5',
    serviceTier: 'standard', effectiveFrom: DIRECT_FULL_SUITE_CHECKED_AT, effectiveBefore: null,
    profileId: 'anthropic-standard-2026-09:claude-opus-5',
    rates: {
      inputUsdPerMillionTokens: 5, outputUsdPerMillionTokens: 25,
      cacheReadUsdPerMillionTokens: 0.5, cacheWriteUsdPerMillionTokens: 6.25,
      cacheReadAccounting: 'additive', cacheWriteAccounting: 'additive',
    },
    source: {
      provider: 'anthropic', url: 'https://platform.claude.com/docs/en/about-claude/pricing',
      retrievedAt: DIRECT_FULL_SUITE_CHECKED_AT, unit: 'USD per 1M tokens', serviceTier: 'standard', currency: 'USD',
      evidence: 'Claude Opus 5 standard rate; cache reads are 0.1x and five-minute cache writes are 1.25x base input, both additive provider usage categories.',
    },
    sourceLabel: 'Anthropic pricing page: Claude Opus 5 standard (5-minute cache write), checked 2026-09-08.',
    identityDependency: 'not_required',
  },
  {
    candidateId: 'anthropic-generation', provider: 'anthropic', model: 'claude-sonnet-5',
    serviceTier: 'standard', effectiveFrom: '2026-09-01T00:00:00.000Z', effectiveBefore: null,
    profileId: 'anthropic-standard-2026-09:claude-sonnet-5',
    rates: {
      inputUsdPerMillionTokens: 2, outputUsdPerMillionTokens: 10,
      cacheReadUsdPerMillionTokens: 0.2, cacheWriteUsdPerMillionTokens: 2.5,
      cacheReadAccounting: 'additive', cacheWriteAccounting: 'additive',
    },
    source: {
      provider: 'anthropic', url: 'https://platform.claude.com/docs/en/about-claude/pricing',
      retrievedAt: CHECKED_AT, unit: 'USD per 1M tokens', serviceTier: 'standard', currency: 'USD',
      evidence: 'Claude Sonnet 5 standard rate; five-minute cache writes are 1.25x base input and reads are 0.1x.',
    },
    sourceLabel: 'Anthropic pricing page: Claude Sonnet 5 standard (5-minute cache write), checked 2026-09-05.',
    identityDependency: 'not_required',
  },
  {
    candidateId: 'openai-router-generator', provider: 'openai', model: 'gpt-5.6-luna',
    serviceTier: 'standard', effectiveFrom: CHECKED_AT, effectiveBefore: null,
    profileId: 'openai-gpt-5.6-luna-standard-2026-09-05',
    rates: {
      inputUsdPerMillionTokens: 0.2, outputUsdPerMillionTokens: 1.2,
      cacheReadUsdPerMillionTokens: 0.02, cacheWriteUsdPerMillionTokens: 0.25,
      // Responses reports these as portions of input_tokens. Cached reads
      // replace their input rate; cache writes replace it at the documented
      // 1.25x multiplier rather than adding a second input charge.
      cacheReadAccounting: 'subset', cacheWriteAccounting: 'subset',
    },
    source: {
      provider: 'openai', url: 'https://developers.openai.com/api/docs/models/gpt-5.6-luna',
      retrievedAt: CHECKED_AT, unit: 'USD per 1M tokens', serviceTier: 'standard', currency: 'USD',
      evidence: 'Responses API model card lists input, cached-input, and output rates, and states cache writes are billed at 1.25x uncached input. The normalized cache read/write categories are portions of input_tokens.',
    },
    sourceLabel: 'OpenAI gpt-5.6-luna standard, checked 2026-09-05.',
    // origin/main@712ddc676 routes this same typed predicate through the
    // Responses adapter before it emits a normalized result.
    identityDependency: 'exact_returned_model_identity_enforced',
  },
  {
    candidateId: 'openai-direct-full-suite-terra', provider: 'openai', model: 'gpt-5.6-terra',
    serviceTier: 'standard', effectiveFrom: DIRECT_FULL_SUITE_CHECKED_AT, effectiveBefore: null,
    profileId: 'openai-gpt-5.6-terra-standard-2026-09-08',
    rates: {
      inputUsdPerMillionTokens: 2, outputUsdPerMillionTokens: 12,
      cacheReadUsdPerMillionTokens: 0.2, cacheWriteUsdPerMillionTokens: 2.5,
      cacheReadAccounting: 'subset', cacheWriteAccounting: 'subset',
    },
    source: {
      provider: 'openai', url: 'https://developers.openai.com/api/docs/models/gpt-5.6-terra',
      retrievedAt: DIRECT_FULL_SUITE_CHECKED_AT, unit: 'USD per 1M tokens', serviceTier: 'standard', currency: 'USD',
      evidence: 'Responses API model card lists input, cached-input, and output rates; cache writes are billed at 1.25x uncached input and are a subset of input_tokens.',
    },
    sourceLabel: 'OpenAI gpt-5.6-terra standard, checked 2026-09-08.',
    identityDependency: 'exact_returned_model_identity_enforced',
  },
  // The rate checked on 2026-09-08 was OpenAI's promotional price, which ran
  // through 2026-11-30. Its window now closes there; the rates, profileId and
  // evidence are unchanged, so dispatches before 1 December price as before.
  {
    candidateId: 'openai-direct-full-suite-sol', provider: 'openai', model: 'gpt-5.6-sol',
    serviceTier: 'standard', effectiveFrom: DIRECT_FULL_SUITE_CHECKED_AT, effectiveBefore: OPENAI_GPT_5_6_SOL_STANDARD_FROM,
    profileId: 'openai-gpt-5.6-sol-standard-2026-09-08',
    rates: {
      inputUsdPerMillionTokens: 4, outputUsdPerMillionTokens: 20,
      cacheReadUsdPerMillionTokens: 0.4, cacheWriteUsdPerMillionTokens: 5,
      cacheReadAccounting: 'subset', cacheWriteAccounting: 'subset',
    },
    source: {
      provider: 'openai', url: 'https://developers.openai.com/api/docs/models/gpt-5.6-sol',
      retrievedAt: DIRECT_FULL_SUITE_CHECKED_AT, unit: 'USD per 1M tokens', serviceTier: 'standard', currency: 'USD',
      evidence: 'Responses API model card lists input, cached-input, and output rates; cache writes are billed at 1.25x uncached input and are a subset of input_tokens.',
    },
    sourceLabel: 'OpenAI gpt-5.6-sol standard, checked 2026-09-08.',
    identityDependency: 'exact_returned_model_identity_enforced',
  },
  // Successor window for the same model, starting where the promotional
  // window ends. Requests stay below 272K input tokens (the prepared request
  // is capped at 262,144 bytes), so the long-context tier never applies.
  {
    candidateId: 'openai-direct-full-suite-sol-from-2026-12-01', provider: 'openai', model: 'gpt-5.6-sol',
    serviceTier: 'standard', effectiveFrom: OPENAI_GPT_5_6_SOL_STANDARD_FROM, effectiveBefore: null,
    profileId: 'openai-gpt-5.6-sol-standard-from-2026-12-01',
    rates: {
      inputUsdPerMillionTokens: 5, outputUsdPerMillionTokens: 30,
      cacheReadUsdPerMillionTokens: 0.5, cacheWriteUsdPerMillionTokens: 6.25,
      cacheReadAccounting: 'subset', cacheWriteAccounting: 'subset',
    },
    source: {
      provider: 'openai', url: 'https://developers.openai.com/api/docs/models/gpt-5.6-sol',
      retrievedAt: OPENAI_SOL_2026_12_CHECKED_AT, unit: 'USD per 1M tokens', serviceTier: 'standard', currency: 'USD',
      evidence: 'Standard pricing from 2026-12-01, after the promotional rate that ran through 2026-11-30: $5 input, $0.50 cached input, $30 output, $6.25 cache write (1.25x uncached input, 30-minute lifetime) per 1M tokens for requests up to 272K input tokens. Cache reads and writes are subsets of input_tokens.',
    },
    sourceLabel: 'OpenAI gpt-5.6-sol standard from 2026-12-01, checked 2026-12-14.',
    identityDependency: 'exact_returned_model_identity_enforced',
  },
  // Direct full-suite-only candidate. Additive window from the evidence date,
  // open-ended; it does not replace gpt-5.6-sol, which past runs still use.
  {
    candidateId: 'openai-direct-full-suite-sol-6-2', provider: 'openai', model: 'gpt-6.2-sol',
    serviceTier: 'standard', effectiveFrom: OPENAI_SOL_2026_12_CHECKED_AT, effectiveBefore: null,
    profileId: 'openai-gpt-6.2-sol-standard-2026-12-14',
    rates: {
      inputUsdPerMillionTokens: 2, outputUsdPerMillionTokens: 10,
      cacheReadUsdPerMillionTokens: 0.1, cacheWriteUsdPerMillionTokens: 2.5,
      cacheReadAccounting: 'subset', cacheWriteAccounting: 'subset',
    },
    source: {
      provider: 'openai', url: 'https://developers.openai.com/api/docs/models/gpt-6.2-sol',
      retrievedAt: OPENAI_SOL_2026_12_CHECKED_AT, unit: 'USD per 1M tokens', serviceTier: 'standard', currency: 'USD',
      evidence: 'Responses API model card: $2 input, $0.10 cached input, $10 output, $2.50 cache write (30-minute retention, 1.25x uncached input) per 1M tokens for requests up to 272K input tokens. Cache reads and writes are subsets of input_tokens.',
    },
    sourceLabel: 'OpenAI gpt-6.2-sol standard, checked 2026-12-14.',
    identityDependency: 'exact_returned_model_identity_enforced',
  },
  {
    candidateId: 'google-router-generator', provider: 'google', model: 'gemini-3.7-flash',
    serviceTier: 'standard', effectiveFrom: CHECKED_AT, effectiveBefore: '2027-01-01T00:00:00.000Z',
    profileId: 'google-gemini-3.7-flash-through-2026-12-31',
    rates: {
      inputUsdPerMillionTokens: 0.75, outputUsdPerMillionTokens: 3.75,
      cacheReadUsdPerMillionTokens: 0.075, cacheWriteUsdPerMillionTokens: null,
      cacheReadAccounting: 'subset', cacheWriteAccounting: 'unsupported',
    },
    source: {
      provider: 'google', url: 'https://ai.google.dev/gemini-api/docs/pricing',
      retrievedAt: CHECKED_AT, unit: 'USD per 1M tokens', serviceTier: 'standard', currency: 'USD',
      evidence: 'Paid standard introductory rates through December 31, 2026; output includes thinking tokens and the adapter exposes only cached-content reads, not a cache-write token category.',
    },
    sourceLabel: 'Google Gemini 3.7 Flash introductory standard, checked 2026-09-05.',
    identityDependency: 'not_required',
  },
  {
    candidateId: 'google-direct-full-suite-3-8', provider: 'google', model: GOOGLE_DIRECT_FULL_SUITE_MODEL,
    serviceTier: 'standard', effectiveFrom: DIRECT_FULL_SUITE_CHECKED_AT, effectiveBefore: '2027-01-01T00:00:00.000Z',
    profileId: 'google-gemini-3.8-flash-through-2026-12-31',
    rates: {
      inputUsdPerMillionTokens: 0.75, outputUsdPerMillionTokens: 3.75,
      cacheReadUsdPerMillionTokens: 0.075, cacheWriteUsdPerMillionTokens: null,
      cacheReadAccounting: 'subset', cacheWriteAccounting: 'unsupported',
    },
    source: {
      provider: 'google', url: 'https://ai.google.dev/gemini-api/docs/pricing',
      retrievedAt: DIRECT_FULL_SUITE_CHECKED_AT, unit: 'USD per 1M tokens', serviceTier: 'standard', currency: 'USD',
      evidence: 'Paid standard introductory rates through December 31, 2026; output includes thinking tokens and the adapter exposes only cached-content reads, not a cache-write token category.',
    },
    sourceLabel: 'Google Gemini 3.8 Flash introductory standard, checked 2026-09-08.',
    identityDependency: 'exact_returned_model_identity_enforced',
  },
  // Additive successor window. The through-2026 record above is unchanged so
  // evidence priced under it stays comparable; this one starts where it ends.
  {
    candidateId: 'google-direct-full-suite-3-8-from-2027', provider: 'google', model: GOOGLE_DIRECT_FULL_SUITE_MODEL,
    serviceTier: 'standard', effectiveFrom: '2027-01-01T00:00:00.000Z', effectiveBefore: null,
    profileId: 'google-gemini-3.8-flash-from-2027-01-01',
    rates: {
      inputUsdPerMillionTokens: 1.5, outputUsdPerMillionTokens: 7.5,
      cacheReadUsdPerMillionTokens: 0.15, cacheWriteUsdPerMillionTokens: null,
      cacheReadAccounting: 'subset', cacheWriteAccounting: 'unsupported',
    },
    source: {
      provider: 'google', url: 'https://ai.google.dev/gemini-api/docs/pricing',
      retrievedAt: GOOGLE_3_8_2027_CHECKED_AT, unit: 'USD per 1M tokens', serviceTier: 'standard', currency: 'USD',
      evidence: 'Standard paid tier starting January 1, 2027: $1.50 input, $0.15 cached input, $7.50 output including thinking tokens; no long-context tier and no published end date. Same evidence as the production 2027 window in model-cost-pricing.ts.',
    },
    sourceLabel: 'Google Gemini 3.8 Flash standard from 2027-01-01, checked 2026-12-04.',
    identityDependency: 'exact_returned_model_identity_enforced',
  },
  // Evaluator-only candidate priced for the one-time Hydrogen A/B.
  // Implicit-cache hits are a subset of prompt tokens; explicit caching is
  // never requested by the adapter, so there is no cache-write category.
  {
    candidateId: 'google-direct-full-suite-hydrogen', provider: 'google', model: GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL,
    serviceTier: 'standard', effectiveFrom: '2026-11-12T00:00:00.000Z', effectiveBefore: null,
    profileId: 'google-gemini-4-hydrogen-from-2026-11-12',
    rates: {
      inputUsdPerMillionTokens: 1.5, outputUsdPerMillionTokens: 7.5,
      cacheReadUsdPerMillionTokens: 0.075, cacheWriteUsdPerMillionTokens: null,
      cacheReadAccounting: 'subset', cacheWriteAccounting: 'unsupported',
    },
    source: {
      provider: 'google', url: 'https://ai.google.dev/gemini-api/docs/pricing',
      retrievedAt: GOOGLE_HYDROGEN_CHECKED_AT, unit: 'USD per 1M tokens', serviceTier: 'standard', currency: 'USD',
      evidence: 'Gemini 4 Hydrogen standard paid tier from 2026-11-12, open-ended: $1.50 input, $0.075 implicit-cache hit, $7.50 output including thinking tokens. Recorded in the 2026-12-09 approval for the one-time Hydrogen A/B.',
    },
    sourceLabel: 'Google Gemini 4 Hydrogen standard from 2026-11-12, recorded 2026-12-09.',
    identityDependency: 'exact_returned_model_identity_enforced',
  },
  // Direct full-suite-only candidate. Additive window from the evidence date,
  // open-ended; nothing earlier was edited. Sonnet 5.5 keeps Sonnet 5's
  // input/output rates but halves cache reads.
  {
    candidateId: 'anthropic-direct-full-suite-sonnet-5-5', provider: 'anthropic', model: 'claude-sonnet-5-5',
    serviceTier: 'standard', effectiveFrom: ANTHROPIC_SONNET_5_5_CHECKED_AT, effectiveBefore: null,
    profileId: 'anthropic-standard-2026-12:claude-sonnet-5-5',
    rates: {
      inputUsdPerMillionTokens: 2, outputUsdPerMillionTokens: 10,
      cacheReadUsdPerMillionTokens: 0.1, cacheWriteUsdPerMillionTokens: 2.5,
      cacheReadAccounting: 'additive', cacheWriteAccounting: 'additive',
    },
    source: {
      provider: 'anthropic', url: 'https://platform.claude.com/docs/en/about-claude/pricing',
      retrievedAt: ANTHROPIC_SONNET_5_5_CHECKED_AT, unit: 'USD per 1M tokens', serviceTier: 'standard', currency: 'USD',
      evidence: 'Claude Sonnet 5.5 standard rate: $2 input, $10 output, $0.10 cache read (0.05x base input) and $2.50 five-minute cache write (1.25x base input), both additive provider usage categories.',
    },
    sourceLabel: 'Anthropic pricing page: Claude Sonnet 5.5 standard (5-minute cache write), checked 2026-12-08.',
    identityDependency: 'not_required',
  },
]);

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  return Object.freeze(value);
}

const datedPricingProfileIdentities = new WeakMap<DatedPricingProfile, DatedPricingProfileIdentity>();

function canonicalProfile(profile: DatedPricingProfile): Record<string, unknown> {
  return {
    candidateId: profile.candidateId, provider: profile.provider, model: profile.model, profileId: profile.profileId,
    effectiveFrom: profile.effectiveFrom, effectiveBefore: profile.effectiveBefore, identityDependency: profile.identityDependency,
    rates: {
      input: profile.inputUsdPerMillionTokens, output: profile.outputUsdPerMillionTokens,
      cacheRead: profile.cacheReadUsdPerMillionTokens, cacheWrite: profile.cacheWriteUsdPerMillionTokens,
      cacheReadAccounting: profile.cacheReadAccounting, cacheWriteAccounting: profile.cacheWriteAccounting,
    },
    source: profile.sourceEvidence,
  };
}

function bindDatedPricingProfile(profile: DatedPricingProfile): DatedPricingProfile {
  const identity = Object.freeze({
    digest: `sha256:${createHash('sha256').update(PROFILE_DIGEST_DOMAIN, 'utf8').update(JSON.stringify(canonicalProfile(profile)), 'utf8').digest('hex')}`,
    candidateId: profile.candidateId,
    profileId: profile.profileId,
    provider: profile.provider,
    model: profile.model,
  });
  datedPricingProfileIdentities.set(profile, identity);
  return profile;
}

/** Returns the module-issued identity only for an exact immutable cohort profile. */
export function datedPricingProfileIdentity(profile: DatedPricingProfile): DatedPricingProfileIdentity {
  const identity = datedPricingProfileIdentities.get(profile);
  if (!identity || !Object.isFrozen(profile) || !Object.isFrozen(profile.sourceEvidence)) {
    throw new Error('Dated pricing profile must be an immutable dated cohort profile');
  }
  return identity;
}

function safeDate(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return null;
  const instant = Date.parse(value);
  return Number.isSafeInteger(instant) && new Date(instant).toISOString() === value ? instant : null;
}

function safeRequestedAt(value: unknown): string | null {
  try {
    const instant = Date.prototype.getTime.call(value);
    return Number.isFinite(instant) ? new Date(instant).toISOString() : null;
  } catch {
    return null;
  }
}

/** Read only own data descriptors so hostile arrays cannot run a getter while being validated. */
function ownArrayValues(value: unknown): unknown[] | null {
  if (!Array.isArray(value) || utilTypes.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
  const length = Object.getOwnPropertyDescriptor(value, 'length');
  if (!length || !('value' in length) || !Number.isSafeInteger(length.value) || length.value < 0) return null;
  const values: unknown[] = [];
  for (let index = 0; index < length.value; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !('value' in descriptor) || descriptor.get || descriptor.set) return null;
    values.push(descriptor.value);
  }
  return values;
}

function ownData(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object' || utilTypes.isProxy(value)) throw new Error('record is not a plain data object');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error('record has an unexpected prototype');
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !('value' in descriptor) || descriptor.get || descriptor.set) throw new Error(`record field ${key} is missing or accessor-backed`);
  return descriptor.value;
}

function assertOfficialSource(source: unknown, provider: ModelProviderId): asserts source is OfficialPricingSource {
  const sourceProvider = ownData(source, 'provider');
  const url = ownData(source, 'url');
  const retrievedAt = ownData(source, 'retrievedAt');
  const unit = ownData(source, 'unit');
  const serviceTier = ownData(source, 'serviceTier');
  const currency = ownData(source, 'currency');
  const evidence = ownData(source, 'evidence');
  if (sourceProvider !== provider || unit !== 'USD per 1M tokens' || serviceTier !== 'standard' || currency !== 'USD'
    || typeof evidence !== 'string' || !evidence.trim() || safeDate(retrievedAt) === null || typeof url !== 'string') throw new Error('official source fields are invalid');
  const allowedHost: Record<ModelProviderId, string> = {
    anthropic: 'platform.claude.com', openai: 'developers.openai.com', google: 'ai.google.dev',
  };
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Error('official source URL is invalid'); }
  if (parsed.protocol !== 'https:' || parsed.hostname !== allowedHost[provider] || parsed.username || parsed.password || parsed.hash) {
    throw new Error('official source URL is not provider-owned HTTPS');
  }
}

function assertRecord(record: unknown): asserts record is DatedPricingRecord {
  const candidateId = ownData(record, 'candidateId');
  const provider = ownData(record, 'provider');
  const model = ownData(record, 'model');
  const serviceTier = ownData(record, 'serviceTier');
  const effectiveFrom = ownData(record, 'effectiveFrom');
  const effectiveBefore = ownData(record, 'effectiveBefore');
  const profileId = ownData(record, 'profileId');
  const rates = ownData(record, 'rates');
  const source = ownData(record, 'source');
  const sourceLabel = ownData(record, 'sourceLabel');
  const identityDependency = ownData(record, 'identityDependency');
  if (!['anthropic-router', 'anthropic-generation', 'openai-router-generator', 'openai-direct-full-suite-terra', 'openai-direct-full-suite-sol', 'google-router-generator', 'google-direct-full-suite-3-8', 'google-direct-full-suite-3-8-from-2027', 'google-direct-full-suite-hydrogen', 'anthropic-direct-full-suite-opus', 'anthropic-direct-full-suite-sonnet-5-5', 'openai-direct-full-suite-sol-from-2026-12-01', 'openai-direct-full-suite-sol-6-2'].includes(candidateId as string)
    || !['anthropic', 'openai', 'google'].includes(provider as string)
    || typeof model !== 'string' || !model.trim() || serviceTier !== 'standard'
    || typeof profileId !== 'string' || !profileId.trim() || typeof sourceLabel !== 'string' || !sourceLabel.trim()
    || !['not_required', 'exact_returned_model_identity_enforced'].includes(identityDependency as string)) throw new Error('pricing record identity is invalid');
  if (CANDIDATE_PROVIDERS[candidateId as EvaluationPricingCandidateId] !== provider) {
    throw new Error('pricing record candidate provider is invalid');
  }
  const start = safeDate(effectiveFrom);
  const end = effectiveBefore === null ? null : safeDate(effectiveBefore);
  if (start === null || (effectiveBefore !== null && end === null) || (end !== null && end <= start)) throw new Error('pricing effective interval is invalid');
  assertOfficialSource(source, provider as ModelProviderId);
  const values = [
    ownData(rates, 'inputUsdPerMillionTokens'), ownData(rates, 'outputUsdPerMillionTokens'),
    ownData(rates, 'cacheReadUsdPerMillionTokens'), ownData(rates, 'cacheWriteUsdPerMillionTokens'),
  ];
  const readAccounting = ownData(rates, 'cacheReadAccounting');
  const writeAccounting = ownData(rates, 'cacheWriteAccounting');
  if (!Number.isFinite(values[0]) || (values[0] as number) < 0 || !Number.isFinite(values[1]) || (values[1] as number) < 0
    || !['additive', 'subset', 'unsupported'].includes(readAccounting as string)
    || !['additive', 'subset', 'unsupported'].includes(writeAccounting as string)) throw new Error('pricing token categories are invalid');
  for (const [value, accounting] of [[values[2], readAccounting], [values[3], writeAccounting]] as const) {
    if ((accounting === 'unsupported') !== (value === null)
      || (value !== null && (!Number.isFinite(value) || (value as number) < 0))) throw new Error('pricing cache category is invalid');
  }
}

function profileFrom(record: DatedPricingRecord): DatedPricingProfile {
  return bindDatedPricingProfile(deepFreeze({
    candidateId: record.candidateId, provider: record.provider, model: record.model, serviceTier: record.serviceTier, profileId: record.profileId,
    ...record.rates, source: record.sourceLabel, sourceEvidence: { ...record.source },
    effectiveFrom: record.effectiveFrom, effectiveBefore: record.effectiveBefore,
    identityDependency: record.identityDependency,
  }));
}

/** Validates a copied registry before it can become a cohort; no caller object is retained. */
export function buildDatedPricingCohort(
  records: unknown,
  requestedAt: unknown,
): ResolveDatedPricingCohortResult {
  const requestedAtIso = safeRequestedAt(requestedAt);
  const recordValues = ownArrayValues(records);
  if (!requestedAtIso || !recordValues) {
    return { status: 'unavailable', reasons: deepFreeze([{ candidateId: 'anthropic-router', reason: 'pricing_record_invalid' }]) };
  }
  try {
    const copied = validatedProfiles(recordValues);
    const at = Date.parse(requestedAtIso);
    const reasons = copied
      .filter((profile) => at < Date.parse(profile.effectiveFrom)
        || (profile.effectiveBefore !== null && at >= Date.parse(profile.effectiveBefore)))
      .map((profile) => ({ candidateId: profile.candidateId, reason: 'pricing_outside_effective_interval' as const }));
    if (reasons.length) return { status: 'unavailable', reasons: deepFreeze(reasons.sort(byCandidate)) };
    const profiles = copied.sort(byCandidate);
    const digest = cohortDigest(profiles);
    return { status: 'available', cohort: deepFreeze({ checkedAt: CHECKED_AT, requestedAt: requestedAtIso, digest, profiles }) };
  } catch {
    return { status: 'unavailable', reasons: deepFreeze([{ candidateId: 'anthropic-router', reason: 'pricing_record_invalid' }]) };
  }
}

/** Validate and copy every record; throws on any invalid or duplicate record. */
function validatedProfiles(recordValues: readonly unknown[]): DatedPricingProfile[] {
  const copied = recordValues.map((record) => {
    assertRecord(record);
    return profileFrom(record);
  });
  const keys = new Set<string>();
  for (const profile of copied) {
    const key = `${profile.provider}\0${profile.model}\0${profile.serviceTier ?? 'standard'}\0${profile.effectiveFrom}\0${profile.effectiveBefore ?? ''}`;
    if (keys.has(key)) throw new Error('duplicate price record');
    keys.add(key);
  }
  return copied;
}

function byCandidate<T extends { candidateId: string }>(left: T, right: T): number {
  return left.candidateId.localeCompare(right.candidateId);
}

function cohortDigest(profiles: readonly DatedPricingProfile[]): string {
  const canonical = profiles.map(canonicalProfile);
  return `sha256:${createHash('sha256').update(COHORT_DIGEST_DOMAIN, 'utf8').update(JSON.stringify(canonical), 'utf8').digest('hex')}`;
}

/**
 * Candidates whose evidence postdates the fixed-trace registry date. Each is
 * an additive window; no earlier profile was edited to make room for it.
 */
const DATED_SUCCESSOR_CANDIDATES = new Set<EvaluationPricingCandidateId>([
  'google-direct-full-suite-3-8-from-2027',
  'google-direct-full-suite-hydrogen',
  'anthropic-direct-full-suite-sonnet-5-5',
  'openai-direct-full-suite-sol-from-2026-12-01',
  'openai-direct-full-suite-sol-6-2',
]);

let fixedTraceProfiles: readonly DatedPricingProfile[] | undefined;

/**
 * Review-only profiles for fixed-trace artifact validation; this grants no
 * provider admission. Every record is validated, and each profile keeps its
 * own effective interval: a successor window does not have to be effective
 * yet (nor a predecessor still effective) to be listed. Callers that price a
 * dispatch select by instant with `datedPricingProfileForFixedTraceAt`.
 */
export function datedPricingProfilesForFixedTrace(): readonly DatedPricingProfile[] {
  if (fixedTraceProfiles) return fixedTraceProfiles;
  let profiles: DatedPricingProfile[];
  try {
    profiles = validatedProfiles(OFFICIAL_PRICING_RECORDS);
  } catch {
    throw new Error('built-in dated pricing registry is invalid');
  }
  if (profiles.some((profile) => Date.parse(profile.effectiveFrom) > Date.parse(DIRECT_FULL_SUITE_CHECKED_AT)
    && !DATED_SUCCESSOR_CANDIDATES.has(profile.candidateId))) {
    throw new Error('built-in dated pricing registry is invalid');
  }
  const result = deepFreeze(profiles.sort(byCandidate));
  // A pure function of frozen constants: keep the frozen result once both the
  // records and the profiles are proven deep-frozen JSON data. Only a success
  // is kept, so an invalid registry still throws on every call.
  if (isDeepFrozenJsonData(OFFICIAL_PRICING_RECORDS) && isDeepFrozenJsonData(result)) {
    fixedTraceProfiles = result;
  }
  return result;
}


/**
 * The one reviewed profile for a provider/model whose effective interval
 * contains `at` (inclusive start, exclusive end), or undefined. Overlapping
 * windows for one identity are a registry defect and fail closed.
 */
export function datedPricingProfileForFixedTraceAt(
  provider: ModelProviderId,
  model: string,
  at: Date = new Date(),
): DatedPricingProfile | undefined {
  const instant = at.getTime();
  if (!Number.isFinite(instant)) throw new Error('Dated pricing instant is invalid');
  const matches = datedPricingProfilesForFixedTrace().filter((profile) => (
    profile.provider === provider
    && profile.model === model
    && instant >= Date.parse(profile.effectiveFrom)
    && (profile.effectiveBefore === null || instant < Date.parse(profile.effectiveBefore))
  ));
  if (matches.length > 1) throw new Error('Dated pricing windows overlap for one model identity');
  return matches[0];
}

/** Immutable evidence copies for audit and deterministic downstream planning. */
export function officialDatedPricingRecordsForAudit(): readonly DatedPricingRecord[] {
  return deepFreeze(structuredClone(OFFICIAL_PRICING_RECORDS));
}

/** Exact candidates are derived from the live configuration and adapter constants. */
export function currentEvaluationPricingCandidates(): readonly Readonly<{
  candidateId: EvaluationPricingCandidateId;
  provider: ModelProviderId;
  model: string;
}>[] {
  return deepFreeze([
    { candidateId: 'anthropic-router', provider: 'anthropic', model: ModelConfig.fast },
    { candidateId: 'anthropic-generation', provider: 'anthropic', model: ModelConfig.evaluationGeneration },
    { candidateId: 'openai-router-generator', provider: 'openai', model: OPENAI_ROUTER_MODEL },
    { candidateId: 'google-router-generator', provider: 'google', model: GOOGLE_ROUTER_MODEL },
  ]);
}

/**
 * Returns a complete cohort only if every current candidate is interval-valid
 * and its returned-model identity prerequisite is independently proven.
 */
export function resolveCurrentEvaluationPricingCohort(
  requestedAt: Date = new Date(),
  candidateIds: readonly EvaluationPricingCandidateId[] = currentEvaluationPricingCandidates().map((candidate) => candidate.candidateId),
): ResolveDatedPricingCohortResult {
  const candidateValues = ownArrayValues(candidateIds);
  const allowed = new Set<EvaluationPricingCandidateId>([
    'anthropic-router', 'anthropic-generation', 'openai-router-generator', 'openai-direct-full-suite-terra', 'openai-direct-full-suite-sol', 'google-router-generator', 'google-direct-full-suite-3-8', 'google-direct-full-suite-3-8-from-2027', 'google-direct-full-suite-hydrogen', 'anthropic-direct-full-suite-opus', 'anthropic-direct-full-suite-sonnet-5-5', 'openai-direct-full-suite-sol-from-2026-12-01', 'openai-direct-full-suite-sol-6-2',
  ]);
  if (!candidateValues || candidateValues.length === 0
    || candidateValues.some((candidate) => typeof candidate !== 'string' || !allowed.has(candidate as EvaluationPricingCandidateId))
    || new Set(candidateValues).size !== candidateValues.length) {
    return { status: 'unavailable', reasons: deepFreeze([{ candidateId: 'anthropic-router', reason: 'pricing_record_invalid' }]) };
  }
  const selected = new Set(candidateValues as EvaluationPricingCandidateId[]);
  const selectedRecords = [...selected].map((candidateId) => (
    OFFICIAL_PRICING_RECORDS.find((record) => record.candidateId === candidateId)
  ));
  const missing = selectedRecords
    .map((record, index) => record === undefined
      ? { candidateId: candidateValues[index] as EvaluationPricingCandidateId, reason: 'pricing_record_missing' as const }
      : null)
    .filter((reason): reason is { candidateId: EvaluationPricingCandidateId; reason: 'pricing_record_missing' } => reason !== null);
  if (missing.length) return { status: 'unavailable', reasons: deepFreeze(missing.sort(byCandidate)) };
  const base = buildDatedPricingCohort(selectedRecords, requestedAt);
  if (base.status !== 'available') return base;
  const current = currentEvaluationPricingCandidates();
  const reasons: Array<{ candidateId: EvaluationPricingCandidateId; reason: DatedPricingUnavailabilityReason }> = [];
  for (const candidate of current) {
    if (!selected.has(candidate.candidateId)) continue;
    const profile = base.cohort.profiles.find((item) => item.candidateId === candidate.candidateId);
    if (!profile || profile.provider !== candidate.provider || profile.model !== candidate.model) {
      reasons.push({ candidateId: candidate.candidateId, reason: 'candidate_model_drift' });
      continue;
    }
    if (profile.identityDependency === 'exact_returned_model_identity_enforced' && (
      !openaiReturnedModelIdentityMatches(profile.model, profile.model)
      || openaiReturnedModelIdentityMatches(profile.model, `${profile.model}-unreviewed-alias`)
    )) {
      reasons.push({ candidateId: candidate.candidateId, reason: 'returned_model_identity_unproven' });
    }
  }
  if (reasons.length) return { status: 'unavailable', reasons: deepFreeze(reasons.sort(byCandidate)) };
  return { status: 'available', cohort: deepFreeze({ ...base.cohort, profiles: base.cohort.profiles.filter((profile) => selected.has(profile.candidateId)) }) };
}

export function pricingProfileForCandidate(
  cohort: DatedPricingCohort,
  candidateId: EvaluationPricingCandidateId,
): DatedPricingProfile {
  const profile = cohort.profiles.find((entry) => entry.candidateId === candidateId);
  if (!profile) throw new Error(`Dated pricing cohort is missing ${candidateId}`);
  return profile;
}

function decimalFraction(rate: number): readonly [number, number] {
  const text = String(rate);
  if (!/^\d+(?:\.\d+)?$/.test(text)) throw new Error('pricing rate is not a finite decimal');
  const decimals = text.split('.')[1]?.length ?? 0;
  const denominator = 10 ** decimals;
  const numerator = Number(text.replace('.', ''));
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator)) throw new Error('pricing rate exceeds exact accounting range');
  return [numerator, denominator];
}

/** Exact integer-micro accounting for a cohort profile; fractional micros round up once. */
function pricedUsageCategories(
  profile: DatedPricingCostProfile,
  usage: DatedPricingUsage,
): Array<readonly [number, number | null]> {
  const token = (value: unknown, name: string): number => {
    if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`Invalid ${name}`);
    return value as number;
  };
  const input = token(usage.inputTokens, 'input token count');
  const output = token(usage.outputTokens, 'output token count');
  const read = token(usage.cacheReadTokens ?? 0, 'cache-read token count');
  const write = token(usage.cacheWriteTokens ?? 0, 'cache-write token count');
  const readAccounting = profile.cacheReadAccounting ?? 'unsupported';
  const writeAccounting = profile.cacheWriteAccounting ?? 'unsupported';
  const readRate = profile.cacheReadUsdPerMillionTokens ?? null;
  const writeRate = profile.cacheWriteUsdPerMillionTokens ?? null;
  if (!(['additive', 'subset', 'unsupported'] as const).includes(readAccounting)) {
    throw new Error('Cache-read accounting is invalid');
  }
  if (!(['additive', 'subset', 'unsupported'] as const).includes(writeAccounting)) {
    throw new Error('Cache-write accounting is invalid');
  }
  for (const [rate, name] of [
    [profile.inputUsdPerMillionTokens, 'input'],
    [profile.outputUsdPerMillionTokens, 'output'],
    [readRate, 'cache-read'],
    [writeRate, 'cache-write'],
  ] as const) {
    if (rate !== null && (!Number.isFinite(rate) || rate < 0)) throw new Error(`Invalid ${name} pricing rate`);
  }
  if ((readAccounting === 'unsupported') !== (readRate === null)) throw new Error('Cache-read pricing is ambiguous');
  if ((writeAccounting === 'unsupported') !== (writeRate === null)) throw new Error('Cache-write pricing is ambiguous');
  if (readAccounting === 'unsupported' && read > 0) throw new Error('Cache-read pricing is unavailable');
  if (writeAccounting === 'unsupported' && write > 0) throw new Error('Cache-write pricing is unavailable');
  if (readAccounting === 'subset' && read > input) throw new Error('Subset cache-read usage exceeds input');
  if (writeAccounting === 'subset' && write > input - (readAccounting === 'subset' ? read : 0)) {
    throw new Error('Subset cache-write usage exceeds input');
  }
  return [
    [input - (readAccounting === 'subset' ? read : 0) - (writeAccounting === 'subset' ? write : 0), profile.inputUsdPerMillionTokens],
    [output, profile.outputUsdPerMillionTokens], [read, readRate], [write, writeRate],
  ];
}

function pricingCostFraction(
  profile: DatedPricingCostProfile,
  usage: DatedPricingUsage,
): readonly [number, number] {
  const categories = pricedUsageCategories(profile, usage);
  let denominator = 1;
  const fractions = categories.map(([count, rate]) => {
    if (rate === null && count !== 0) throw new Error('Cache pricing is unavailable');
    const [numerator, nextDenominator] = decimalFraction(rate ?? 0);
    denominator = Math.max(denominator, nextDenominator);
    return [count, numerator, nextDenominator] as const;
  });
  const total = fractions.reduce((sum, [count, numerator, rateDenominator]) => {
    const contribution = count * numerator * (denominator / rateDenominator);
    if (!Number.isSafeInteger(contribution) || !Number.isSafeInteger(sum + contribution)) throw new Error('Pricing cost exceeds exact accounting range');
    return sum + contribution;
  }, 0);
  return [total, denominator];
}

/** Provider-profiled, unrounded accounting used by live diagnostic ledgers. */
export function datedPricingCostUsd(profile: DatedPricingCostProfile, usage: DatedPricingUsage): number {
  const [total, denominator] = pricingCostFraction(profile, usage);
  return total / denominator / 1_000_000;
}

/**
 * Worst-case supported cache exposure for one request. Subset categories
 * replace input charges, so use the highest priced mutually-exclusive subset
 * bucket; additive categories can each consume the complete input ceiling.
 */
export function datedPricingReservationCostUsd(
  profile: DatedPricingCostProfile,
  inputTokens: number,
  outputTokens: number,
): number {
  const input = Number.isSafeInteger(inputTokens) && inputTokens >= 0 ? inputTokens : null;
  const output = Number.isSafeInteger(outputTokens) && outputTokens >= 0 ? outputTokens : null;
  if (input === null || output === null) throw new Error('Invalid reservation token count');
  const candidates: Array<readonly ['cacheReadTokens' | 'cacheWriteTokens' | null, number]> = [[null, profile.inputUsdPerMillionTokens]];
  if (profile.cacheReadAccounting === 'subset' && profile.cacheReadUsdPerMillionTokens !== null && profile.cacheReadUsdPerMillionTokens !== undefined) {
    candidates.push(['cacheReadTokens', profile.cacheReadUsdPerMillionTokens]);
  }
  if (profile.cacheWriteAccounting === 'subset' && profile.cacheWriteUsdPerMillionTokens !== null && profile.cacheWriteUsdPerMillionTokens !== undefined) {
    candidates.push(['cacheWriteTokens', profile.cacheWriteUsdPerMillionTokens]);
  }
  const [subsetField] = candidates.reduce((highest, candidate) => candidate[1] > highest[1] ? candidate : highest);
  return datedPricingCostUsd(profile, {
    inputTokens: input,
    outputTokens: output,
    ...(profile.cacheReadAccounting === 'additive' ? { cacheReadTokens: input } : {}),
    ...(profile.cacheWriteAccounting === 'additive' ? { cacheWriteTokens: input } : {}),
    ...(subsetField === null ? {} : { [subsetField]: input }),
  });
}

/** Exact integer-micro accounting for a cohort profile; fractional micros round up once. */
export function datedPricingCostMicros(profile: DatedPricingCostProfile, usage: DatedPricingUsage): number {
  const [total, denominator] = pricingCostFraction(profile, usage);
  return Math.ceil(total / denominator);
}

/** Existing adapter-specific identity rules remain the only alias authority. */
export function cohortReturnedModelMatches(profile: DatedPricingProfile, returnedModel: string): boolean {
  if (profile.provider === 'anthropic') return resolveKnownClaudePricingModel(returnedModel) === profile.model;
  if (profile.provider === 'google') return googleReturnedModelIdentityMatches(profile.model, returnedModel);
  return openaiReturnedModelIdentityMatches(profile.model, returnedModel);
}
