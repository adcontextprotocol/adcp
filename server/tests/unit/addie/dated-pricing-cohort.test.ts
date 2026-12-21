import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildDatedPricingCohort,
  cohortReturnedModelMatches,
  datedPricingCostMicros,
  datedPricingProfileForFixedTraceAt,
  datedPricingProfilesForFixedTrace,
  officialDatedPricingRecordsForAudit,
  pricingProfileForCandidate,
  resolveCurrentEvaluationPricingCohort,
} from '../../../src/addie/eval/dated-pricing-cohort.js';

const AT = new Date('2026-09-08T12:00:00.000Z');

function records() {
  return structuredClone(officialDatedPricingRecordsForAudit());
}

describe('dated prospective evaluation pricing cohort', () => {
  it('derives exact configured candidates and admits OpenAI only through the merged literal-identity boundary', () => {
    const all = resolveCurrentEvaluationPricingCohort(AT);
    expect(all.status).toBe('available');
    if (all.status !== 'available') return;
    expect(pricingProfileForCandidate(all.cohort, 'openai-router-generator').identityDependency)
      .toBe('exact_returned_model_identity_enforced');
    expect(pricingProfileForCandidate(all.cohort, 'openai-router-generator')).toMatchObject({
      cacheReadUsdPerMillionTokens: 0.02,
      cacheReadAccounting: 'subset',
      cacheWriteUsdPerMillionTokens: 0.25,
      cacheWriteAccounting: 'subset',
    });

    const available = resolveCurrentEvaluationPricingCohort(AT, ['anthropic-router', 'anthropic-generation', 'google-router-generator']);
    expect(available.status).toBe('available');
    if (available.status !== 'available') return;
    expect(available.cohort.profiles.map((profile) => [profile.candidateId, profile.model])).toEqual([
      ['anthropic-generation', 'claude-sonnet-5'],
      ['anthropic-router', 'claude-haiku-4-5'],
      ['google-router-generator', 'gemini-3.7-flash'],
    ]);
    const sonnet = pricingProfileForCandidate(available.cohort, 'anthropic-generation');
    expect(sonnet).toMatchObject({
      inputUsdPerMillionTokens: 2, outputUsdPerMillionTokens: 10,
      cacheWriteUsdPerMillionTokens: 2.5, cacheReadUsdPerMillionTokens: 0.2,
      effectiveFrom: '2026-09-01T00:00:00.000Z', effectiveBefore: null,
    });
    expect(sonnet.sourceEvidence.url).toBe('https://platform.claude.com/docs/en/about-claude/pricing');
    expect(sonnet.sourceEvidence.retrievedAt).toBe('2026-09-05T23:55:26.000Z');
    expect(officialDatedPricingRecordsForAudit().map((record) => record.source.url)).toEqual([
      'https://platform.claude.com/docs/en/about-claude/pricing',
      'https://platform.claude.com/docs/en/about-claude/pricing',
      'https://platform.claude.com/docs/en/about-claude/pricing',
      'https://developers.openai.com/api/docs/models/gpt-5.6-luna',
      'https://developers.openai.com/api/docs/models/gpt-5.6-terra',
      'https://developers.openai.com/api/docs/models/gpt-5.6-sol',
      'https://developers.openai.com/api/docs/models/gpt-5.6-sol',
      'https://developers.openai.com/api/docs/models/gpt-6.2-sol',
      'https://ai.google.dev/gemini-api/docs/pricing',
      'https://ai.google.dev/gemini-api/docs/pricing',
      'https://ai.google.dev/gemini-api/docs/pricing',
      'https://ai.google.dev/gemini-api/docs/pricing',
      'https://platform.claude.com/docs/en/about-claude/pricing',
    ]);
  });

  it('records Claude Sonnet 5.5 as an additive, open-ended direct full-suite window', () => {
    const profiles = datedPricingProfilesForFixedTrace().filter((profile) => profile.model === 'claude-sonnet-5-5');
    expect(profiles).toEqual([expect.objectContaining({
      candidateId: 'anthropic-direct-full-suite-sonnet-5-5', provider: 'anthropic',
      profileId: 'anthropic-standard-2026-12:claude-sonnet-5-5',
      inputUsdPerMillionTokens: 2, outputUsdPerMillionTokens: 10,
      cacheReadUsdPerMillionTokens: 0.1, cacheWriteUsdPerMillionTokens: 2.5,
      cacheReadAccounting: 'additive', cacheWriteAccounting: 'additive',
      effectiveFrom: '2026-12-08T00:00:00.000Z', effectiveBefore: null,
      identityDependency: 'not_required',
    })]);
    const sonnet55 = profiles[0]!;
    expect(cohortReturnedModelMatches(sonnet55, 'claude-sonnet-5-5')).toBe(true);
    expect(cohortReturnedModelMatches(sonnet55, 'claude-sonnet-5')).toBe(false);
    // Sonnet 5's own profile is untouched.
    expect(datedPricingProfilesForFixedTrace().find((profile) => profile.model === 'claude-sonnet-5')).toMatchObject({ cacheReadUsdPerMillionTokens: 0.2 });
    const resolved = resolveCurrentEvaluationPricingCohort(new Date('2026-12-09T00:00:00.000Z'), ['anthropic-direct-full-suite-sonnet-5-5']);
    expect(resolved.status).toBe('available');
    expect(resolveCurrentEvaluationPricingCohort(new Date('2026-12-07T23:59:59.999Z'), ['anthropic-direct-full-suite-sonnet-5-5']))
      .toMatchObject({ status: 'unavailable', reasons: [{ candidateId: 'anthropic-direct-full-suite-sonnet-5-5', reason: 'pricing_outside_effective_interval' }] });
  });

  it('prices GPT-5.6 Sol at the promotional rate before 2026-12-01 and the standard rate from then', () => {
    const profiles = datedPricingProfilesForFixedTrace().filter((profile) => profile.model === 'gpt-5.6-sol');
    expect(profiles).toEqual([
      expect.objectContaining({
        candidateId: 'openai-direct-full-suite-sol', profileId: 'openai-gpt-5.6-sol-standard-2026-09-08',
        inputUsdPerMillionTokens: 4, cacheReadUsdPerMillionTokens: 0.4, outputUsdPerMillionTokens: 20, cacheWriteUsdPerMillionTokens: 5,
        effectiveFrom: '2026-09-08T09:00:00.000Z', effectiveBefore: '2026-12-01T00:00:00.000Z',
      }),
      expect.objectContaining({
        candidateId: 'openai-direct-full-suite-sol-from-2026-12-01', profileId: 'openai-gpt-5.6-sol-standard-from-2026-12-01',
        inputUsdPerMillionTokens: 5, cacheReadUsdPerMillionTokens: 0.5, outputUsdPerMillionTokens: 30, cacheWriteUsdPerMillionTokens: 6.25,
        cacheReadAccounting: 'subset', cacheWriteAccounting: 'subset',
        effectiveFrom: '2026-12-01T00:00:00.000Z', effectiveBefore: null,
        identityDependency: 'exact_returned_model_identity_enforced',
      }),
    ]);
    expect(profiles[1]!.sourceEvidence).toMatchObject({
      url: 'https://developers.openai.com/api/docs/models/gpt-5.6-sol', retrievedAt: '2026-12-14T00:00:00.000Z',
    });
    const at = (instant: string) => datedPricingProfileForFixedTraceAt('openai', 'gpt-5.6-sol', new Date(instant))?.profileId;
    // A run before 1 December keeps its original price, so past experiment costs do not move.
    expect(at('2026-10-15T12:00:00.000Z')).toBe('openai-gpt-5.6-sol-standard-2026-09-08');
    expect(at('2026-11-30T23:59:59.999Z')).toBe('openai-gpt-5.6-sol-standard-2026-09-08');
    expect(at('2026-12-01T00:00:00.000Z')).toBe('openai-gpt-5.6-sol-standard-from-2026-12-01');
    expect(at('2026-12-14T12:00:00.000Z')).toBe('openai-gpt-5.6-sol-standard-from-2026-12-01');
    expect(at('2026-09-08T08:59:59.999Z')).toBeUndefined();
    // 1M uncached input, 100K cached input, 50K cache write and 100K output.
    const usage = { inputTokens: 1_150_000, outputTokens: 100_000, cacheReadTokens: 100_000, cacheWriteTokens: 50_000 };
    expect(datedPricingCostMicros(profiles[0]!, usage)).toBe(6_290_000);
    expect(datedPricingCostMicros(profiles[1]!, usage)).toBe(8_362_500);
    expect(resolveCurrentEvaluationPricingCohort(new Date('2026-12-01T00:00:00.000Z'), ['openai-direct-full-suite-sol']))
      .toMatchObject({ status: 'unavailable', reasons: [{ candidateId: 'openai-direct-full-suite-sol', reason: 'pricing_outside_effective_interval' }] });
    expect(resolveCurrentEvaluationPricingCohort(new Date('2026-12-01T00:00:00.000Z'), ['openai-direct-full-suite-sol-from-2026-12-01']).status)
      .toBe('available');
    expect(resolveCurrentEvaluationPricingCohort(new Date('2026-11-30T23:59:59.999Z'), ['openai-direct-full-suite-sol-from-2026-12-01']))
      .toMatchObject({ status: 'unavailable', reasons: [{ candidateId: 'openai-direct-full-suite-sol-from-2026-12-01', reason: 'pricing_outside_effective_interval' }] });
  });

  it('records GPT-6.2 Sol as an additive, open-ended direct full-suite window', () => {
    const profiles = datedPricingProfilesForFixedTrace().filter((profile) => profile.model === 'gpt-6.2-sol');
    expect(profiles).toEqual([expect.objectContaining({
      candidateId: 'openai-direct-full-suite-sol-6-2', provider: 'openai',
      profileId: 'openai-gpt-6.2-sol-standard-2026-12-14',
      inputUsdPerMillionTokens: 2, outputUsdPerMillionTokens: 10,
      cacheReadUsdPerMillionTokens: 0.1, cacheWriteUsdPerMillionTokens: 2.5,
      cacheReadAccounting: 'subset', cacheWriteAccounting: 'subset',
      effectiveFrom: '2026-12-14T00:00:00.000Z', effectiveBefore: null,
      identityDependency: 'exact_returned_model_identity_enforced',
    })]);
    const sol62 = profiles[0]!;
    expect(sol62.sourceEvidence).toMatchObject({
      url: 'https://developers.openai.com/api/docs/models/gpt-6.2-sol', retrievedAt: '2026-12-14T00:00:00.000Z',
    });
    expect(cohortReturnedModelMatches(sol62, 'gpt-6.2-sol')).toBe(true);
    expect(cohortReturnedModelMatches(sol62, 'gpt-5.6-sol')).toBe(false);
    expect(cohortReturnedModelMatches(sol62, 'gpt-6.2-sol-2026-12-01')).toBe(false);
    expect(datedPricingCostMicros(sol62, { inputTokens: 1_150_000, outputTokens: 100_000, cacheReadTokens: 100_000, cacheWriteTokens: 50_000 }))
      .toBe(3_135_000);
    expect(datedPricingProfileForFixedTraceAt('openai', 'gpt-6.2-sol', new Date('2026-12-14T00:00:00.000Z'))?.profileId)
      .toBe('openai-gpt-6.2-sol-standard-2026-12-14');
    expect(datedPricingProfileForFixedTraceAt('openai', 'gpt-6.2-sol', new Date('2026-12-13T23:59:59.999Z'))).toBeUndefined();
    expect(resolveCurrentEvaluationPricingCohort(new Date('2026-12-14T00:00:00.000Z'), ['openai-direct-full-suite-sol-6-2']).status).toBe('available');
    expect(resolveCurrentEvaluationPricingCohort(new Date('2026-12-13T23:59:59.999Z'), ['openai-direct-full-suite-sol-6-2']))
      .toMatchObject({ status: 'unavailable', reasons: [{ candidateId: 'openai-direct-full-suite-sol-6-2', reason: 'pricing_outside_effective_interval' }] });
  });

  it('records the exact direct full-suite rates and identity boundaries', () => {
    const profiles = datedPricingProfilesForFixedTrace();
    expect(profiles.filter((profile) => profile.model === 'claude-opus-5')).toEqual([expect.objectContaining({
      inputUsdPerMillionTokens: 5, outputUsdPerMillionTokens: 25,
      cacheReadUsdPerMillionTokens: 0.5, cacheWriteUsdPerMillionTokens: 6.25,
      cacheReadAccounting: 'additive', cacheWriteAccounting: 'additive',
    })]);
    expect(profiles.filter((profile) => profile.model === 'gpt-5.6-terra' || profile.model === 'gpt-5.6-sol').map((profile) => [
      profile.model, profile.inputUsdPerMillionTokens, profile.cacheReadUsdPerMillionTokens,
      profile.outputUsdPerMillionTokens, profile.cacheWriteUsdPerMillionTokens,
    ])).toEqual([
      // Promotional rate through 2026-11-30, then standard from 2026-12-01.
      ['gpt-5.6-sol', 4, 0.4, 20, 5],
      ['gpt-5.6-sol', 5, 0.5, 30, 6.25],
      ['gpt-5.6-terra', 2, 0.2, 12, 2.5],
    ]);
    const google38 = profiles.find((profile) => profile.model === 'gemini-3.8-flash')!;
    expect(google38).toMatchObject({
      inputUsdPerMillionTokens: 0.75, cacheReadUsdPerMillionTokens: 0.075,
      outputUsdPerMillionTokens: 3.75, cacheReadAccounting: 'subset',
      cacheWriteAccounting: 'unsupported', effectiveBefore: '2027-01-01T00:00:00.000Z',
    });
    expect(cohortReturnedModelMatches(google38, 'gemini-3.8-flash')).toBe(true);
    expect(cohortReturnedModelMatches(google38, 'gemini-3.7-flash-20260801')).toBe(false);
    expect(cohortReturnedModelMatches(google38, 'gemini-3.8-flash-20260801')).toBe(false);
  });

  it('uses an inclusive lower bound and exclusive effective-before bound', () => {
    const source = records().find((record) => record.candidateId === 'google-router-generator')!;
    expect(buildDatedPricingCohort([source], new Date(source.effectiveFrom)).status).toBe('available');
    expect(buildDatedPricingCohort([source], new Date(source.effectiveBefore!))).toEqual({
      status: 'unavailable',
      reasons: [{ candidateId: 'google-router-generator', reason: 'pricing_outside_effective_interval' }],
    });
    expect(buildDatedPricingCohort([source], new Date('2026-08-12T23:59:59.999Z')).status).toBe('unavailable');
    expect(resolveCurrentEvaluationPricingCohort(AT, []).status).toBe('unavailable');
    expect(resolveCurrentEvaluationPricingCohort(AT, ['anthropic-router', 'anthropic-router']).status).toBe('unavailable');
  });

  it('evaluates only selected records, so an expired unrelated record cannot block a valid cohort', () => {
    const afterGoogleExpiry = new Date('2027-01-01T00:00:00.000Z');
    const anthropic = resolveCurrentEvaluationPricingCohort(afterGoogleExpiry, ['anthropic-router']);
    expect(anthropic.status).toBe('available');
    expect(resolveCurrentEvaluationPricingCohort(afterGoogleExpiry, ['google-router-generator'])).toEqual({
      status: 'unavailable',
      reasons: [{ candidateId: 'google-router-generator', reason: 'pricing_outside_effective_interval' }],
    });
  });

  it('fails closed for missing fields, unowned URLs, malformed intervals, duplicate records, and invalid rates', () => {
    const sample = records()[0]!;
    const invalids: unknown[][] = [
      [{ ...sample, source: { ...sample.source, url: 'https://example.test/pricing' } }],
      [{ ...sample, source: { ...sample.source, url: 'http://platform.claude.com/docs' } }],
      [{ ...sample, effectiveBefore: sample.effectiveFrom }],
      [{ ...sample, rates: { ...sample.rates, inputUsdPerMillionTokens: Number.NaN } }],
      [{ ...sample, rates: { ...sample.rates, outputUsdPerMillionTokens: -1 } }],
      [{ ...sample, rates: { ...sample.rates, cacheReadAccounting: 'unsupported' } }],
      [{ ...sample, source: { ...sample.source, currency: 'EUR' } }],
      [{ ...sample, model: '' }],
      [{ ...sample, provider: 'google' }],
      [sample, structuredClone(sample)],
    ];
    for (const invalid of invalids) {
      expect(buildDatedPricingCohort(invalid, AT).status).toBe('unavailable');
    }
    const missing = structuredClone(sample) as Record<string, unknown>;
    delete missing.source;
    expect(buildDatedPricingCohort([missing], AT).status).toBe('unavailable');
  });

  it('rejects accessors, foreign prototypes, and proxy inputs without invoking them', () => {
    const sample = records()[0]!;
    const accessor = Object.create(null);
    Object.assign(accessor, sample);
    Object.defineProperty(accessor, 'model', { enumerable: true, get: () => { throw new Error('getter invoked'); } });
    expect(buildDatedPricingCohort([accessor], AT).status).toBe('unavailable');
    expect(buildDatedPricingCohort([new (class RecordLike {})()], AT).status).toBe('unavailable');
    expect(buildDatedPricingCohort(new Proxy([sample], {}), AT).status).toBe('unavailable');
    expect(buildDatedPricingCohort([new Proxy(sample, {})], AT).status).toBe('unavailable');
    const getterArray: unknown[] = [];
    Object.defineProperty(getterArray, '0', { enumerable: true, get: () => { throw new Error('array getter invoked'); } });
    getterArray.length = 1;
    expect(buildDatedPricingCohort(getterArray, AT).status).toBe('unavailable');
    expect(resolveCurrentEvaluationPricingCohort(AT, new Proxy(['anthropic-router'], {}))).toEqual({
      status: 'unavailable',
      reasons: [{ candidateId: 'anthropic-router', reason: 'pricing_record_invalid' }],
    });
  });

  it('uses only existing adapter alias rules for returned identities', () => {
    const profiles = datedPricingProfilesForFixedTrace();
    const anthropic = profiles.find((profile) => profile.candidateId === 'anthropic-router')!;
    const google = profiles.find((profile) => profile.candidateId === 'google-router-generator')!;
    const openai = profiles.find((profile) => profile.candidateId === 'openai-router-generator')!;
    expect(cohortReturnedModelMatches(anthropic, 'claude-haiku-4-5-20251001')).toBe(true);
    expect(cohortReturnedModelMatches(anthropic, 'claude-sonnet-5-20260801')).toBe(false);
    expect(cohortReturnedModelMatches(google, 'gemini-3.7-flash-20260801')).toBe(true);
    expect(cohortReturnedModelMatches(google, 'gemini-3.7-flash-20271231')).toBe(false);
    expect(cohortReturnedModelMatches(google, 'gemini-3.7-pro-20260801')).toBe(false);
    expect(cohortReturnedModelMatches(openai, 'gpt-5.6-luna-20260801')).toBe(false);
  });

  it('canonicalizes order, freezes snapshots, and domain-separates the digest', () => {
    const directSuiteAt = new Date('2026-09-08T09:00:00.000Z');
    // Successor windows (3.8 from 2027, Hydrogen from 2026-11-12, Sonnet 5.5
    // from 2026-12-08, GPT-5.6 Sol standard from 2026-12-01, GPT-6.2 Sol from
    // 2026-12-14) are not effective at the registry date, so a cohort at that
    // instant omits them.
    const effective = () => records().filter((record) => Date.parse(record.effectiveFrom) <= directSuiteAt.getTime());
    expect(records().length - effective().length).toBe(5);
    const first = buildDatedPricingCohort(effective(), directSuiteAt);
    const reordered = buildDatedPricingCohort(effective().reverse(), directSuiteAt);
    expect(first.status).toBe('available');
    expect(reordered.status).toBe('available');
    if (first.status !== 'available' || reordered.status !== 'available') return;
    expect(first.cohort.digest).toBe(reordered.cohort.digest);
    expect(Object.isFrozen(first.cohort)).toBe(true);
    expect(Object.isFrozen(first.cohort.profiles)).toBe(true);
    expect(() => { (first.cohort.profiles[0] as { model: string }).model = 'forged'; }).toThrow();
    const unseparated = `sha256:${createHash('sha256').update(JSON.stringify(first.cohort.profiles)).digest('hex')}`;
    expect(first.cohort.digest).not.toBe(unseparated);
    const altered = effective();
    altered[0]!.rates.inputUsdPerMillionTokens = 1.001;
    const changed = buildDatedPricingCohort(altered, directSuiteAt);
    expect(changed.status).toBe('available');
    if (changed.status === 'available') expect(changed.cohort.digest).not.toBe(first.cohort.digest);
  });

  it('keeps fractional token rates in integer micros and rounds only the final total', () => {
    const profiles = datedPricingProfilesForFixedTrace();
    const google = profiles.find((profile) => profile.candidateId === 'google-router-generator')!;
    const sonnet = profiles.find((profile) => profile.candidateId === 'anthropic-generation')!;
    expect(datedPricingCostMicros(google, { inputTokens: 1, outputTokens: 0, cacheReadTokens: 1 })).toBe(1);
    expect(datedPricingCostMicros(google, { inputTokens: 4, outputTokens: 0 })).toBe(3);
    expect(datedPricingCostMicros(sonnet, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1, cacheWriteTokens: 1 })).toBe(3);
    expect(() => datedPricingCostMicros(google, { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1 })).toThrow('Cache-write');
    expect(() => datedPricingCostMicros(google, { inputTokens: 1, outputTokens: 0, cacheReadTokens: 2 })).toThrow('Subset cache-read');
  });
});
