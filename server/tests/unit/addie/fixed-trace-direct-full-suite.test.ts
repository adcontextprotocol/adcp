import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerateContentParameters, GenerateContentResponse } from '@google/genai';
import type { ModelProvider, ModelProviderCapabilities, ModelProviderId, ModelRequest, ModelRespondOptions, ModelResponse, ModelToolCallContent, NormalizedModelEvent, PreparedModelInvocation } from '../../../src/addie/model-providers/model-provider.js';
import { GoogleGenerateContentProvider } from '../../../src/addie/model-providers/google-generate-content-provider.js';
import { BudgetedFixedTraceProvider, FixedTraceBudget, fixedTraceDirectFullSuiteResponsePricingPolicy, fixedTraceEstimatedCostUsd, fixedTraceResponseUsesPricingPolicy } from '../../../src/addie/eval/fixed-trace-budget.js';
import { datedPricingProfileForFixedTraceAt, datedPricingProfilesForFixedTrace } from '../../../src/addie/eval/dated-pricing-cohort.js';
import { FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_MODELS } from '../../../src/addie/eval/fixed-trace-direct-full-suite-judge.js';
import { FIXED_TRACE_DIRECT_FULL_SUITE_CELLS, admitFixedTraceDirectFullSuiteComparison, assertFixedTraceDirectFullSuiteCostCeiling, consumeFixedTraceDirectFullSuiteSelector, fixedTraceDirectFullSuiteAnthropicApiKey, fixedTraceDirectFullSuiteCell, fixedTraceDirectFullSuiteConfig, fixedTraceDirectFullSuiteCostCeiling, fixedTraceDirectFullSuitePlan, reserveFixedTraceDirectFullSuiteOutput, runFixedTraceDirectFullSuiteComparisonArtifact } from '../../../src/addie/eval/fixed-trace-direct-full-suite.js';
import { FIXED_TRACE_DIRECT_FULL_SUITE_GENERATION_CONTROL_TUPLES, FIXED_TRACE_SUITE, FIXED_TRACE_SUITE_VERSION, fixedTraceSuiteSha256 } from '../../../src/addie/eval/fixed-trace-suite.js';
import { EVAL_PRICING_TEST_NOW } from '../../helpers/fixed-clock.js';

const CAPABILITIES: ModelProviderCapabilities = { streaming: false, structuredOutput: true, reasoning: true, reasoningEfforts: ['provider_default', 'low', 'medium', 'high'], customTools: true, providerWebSearch: false, imageInput: false, documentInput: false };
const HASH = createHash('sha256').update('direct-full-suite-test').digest('hex');

/** Optional scripted tool calls for one request; `turn` is the number of prior assistant turns plus one. */
type ScriptedToolCalls = (request: ModelRequest, turn: number) => ModelToolCallContent[] | null;

class FakeProvider implements ModelProvider {
  readonly capabilities = CAPABILITIES;
  readonly requests: ModelRequest[] = [];
  /** Boundary values observed before an SDK request is allowed to leave. */
  readonly boundaryInvocations: PreparedModelInvocation[] = [];
  readonly prepare = vi.fn((request: ModelRequest): PreparedModelInvocation => ({ provider: this.id, model: request.model, capabilities: this.capabilities, requestMetadata: request.requestMetadata, providerRequest: structuredClone(request) as unknown as Readonly<Record<string, unknown>> }));
  constructor(
    readonly id: ModelProviderId,
    readonly failAfterDispatch = false,
    readonly responsePatch: Partial<ModelResponse> = {},
    readonly dispatchPreparation?: (request: ModelRequest, preliminary: PreparedModelInvocation) => PreparedModelInvocation,
    readonly scriptedToolCalls?: ScriptedToolCalls,
  ) {}
  async *respond(request: ModelRequest, options: ModelRespondOptions = {}): AsyncIterable<NormalizedModelEvent> {
    const preliminary = this.prepare(request);
    const prepared = this.dispatchPreparation?.(request, preliminary) ?? preliminary;
    this.boundaryInvocations.push(structuredClone(prepared));
    await options.beforeDispatch?.(prepared);
    // This is intentionally after the policy boundary: it represents the
    // fake's one actual SDK dispatch, not merely a prepared invocation.
    this.requests.push(structuredClone(request));
    if (this.failAfterDispatch) throw new Error('synthetic post-dispatch transport loss');
    const judge = request.requestMetadata?.purpose === 'fixed_trace_blinded_judge';
    const toolCalls = this.scriptedToolCalls?.(request, request.messages.filter((message) => message.role === 'assistant').length + 1) ?? null;
    if (toolCalls) {
      const response: ModelResponse = { provider: this.id, model: request.model, id: `${this.id}-${this.requests.length}`, content: toolCalls, finishReason: 'tool_calls', providerFinishReason: 'tool_calls', usage: { inputTokens: 1, outputTokens: 1 }, ...this.responsePatch };
      yield { type: 'response_start', provider: response.provider, model: response.model, id: response.id };
      for (const [index, call] of toolCalls.entries()) yield { type: 'tool_call', index, call };
      yield { type: 'response_complete', response };
      return;
    }
    const response: ModelResponse = { provider: this.id, model: request.model, id: `${this.id}-${this.requests.length}`, content: [{ type: 'text', text: judge ? '{"pass":true,"finding":"synthetic"}' : 'Synthetic fixed-trace response.' }], finishReason: 'stop', providerFinishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 }, ...this.responsePatch };
    yield { type: 'response_start', provider: response.provider, model: response.model, id: response.id };
    yield { type: 'text_delta', index: 0, text: response.content[0]!.type === 'text' ? response.content[0]!.text : '' };
    yield { type: 'response_complete', response };
  }
}

function budgeted(provider: ModelProvider, model: string, budget: FixedTraceBudget): BudgetedFixedTraceProvider {
  // Priced at the instant of the run, as the CLI does: Gemini 3.8 has a dated
  // successor window from 2027-01-01.
  const pricing = datedPricingProfileForFixedTraceAt(provider.id, model)!;
  return new BudgetedFixedTraceProvider(provider, budget, pricing, fixedTraceDirectFullSuiteResponsePricingPolicy(provider.id, model, pricing));
}

async function run(
  cellId: typeof FIXED_TRACE_DIRECT_FULL_SUITE_CELLS[number],
  fail = false,
  judgeResponsePatch: Partial<ModelResponse> = {},
  judgeOverrides: Partial<Record<ModelProviderId, FakeProvider>> = {},
  candidateResponsePatch: Partial<ModelResponse> = {},
  candidateToolCalls?: ScriptedToolCalls,
) {
  const cell = fixedTraceDirectFullSuiteCell(cellId); const budget = new FixedTraceBudget(fixedTraceDirectFullSuiteCostCeiling(cellId).requiredSoftMaxUsd);
  const rawCandidate = new FakeProvider(cell.provider, fail, candidateResponsePatch, undefined, candidateToolCalls);
  const candidate = budgeted(rawCandidate, cell.model, budget);
  const rawJudges = {
    anthropic: judgeOverrides.anthropic ?? new FakeProvider('anthropic', false, judgeResponsePatch),
    google: judgeOverrides.google ?? new FakeProvider('google', false, judgeResponsePatch),
    openai: judgeOverrides.openai ?? new FakeProvider('openai', false, judgeResponsePatch),
  };
  const judges = {
    anthropic: budgeted(rawJudges.anthropic, 'claude-haiku-4-5', budget),
    google: budgeted(rawJudges.google, FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_MODELS.google, budget),
    openai: budgeted(rawJudges.openai, 'gpt-5.6-luna', budget),
  };
  const candidateConfig = fixedTraceDirectFullSuiteConfig({ runId: `test-${cellId}`, sourceBundleSha256: HASH, gitCommit: 'abcdef0', provider: candidate, cellId, promptConfigVersion: HASH });
  return { cell, budget, rawCandidate, rawJudges, result: await runFixedTraceDirectFullSuiteComparisonArtifact({ candidate: candidateConfig, judgeProviders: judges, budget }) };
}

describe('fixed-trace direct full-suite comparison', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: EVAL_PRICING_TEST_NOW, toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('selects the Addie Anthropic credential alias before the generic fallback without constructing a provider', () => {
    expect(fixedTraceDirectFullSuiteAnthropicApiKey({ ADDIE_ANTHROPIC_API_KEY: 'session-only' })).toBe('session-only');
    expect(fixedTraceDirectFullSuiteAnthropicApiKey({ ANTHROPIC_API_KEY: 'fallback-only' })).toBe('fallback-only');
    expect(fixedTraceDirectFullSuiteAnthropicApiKey({ ADDIE_ANTHROPIC_API_KEY: 'session', ANTHROPIC_API_KEY: 'fallback' })).toBe('session');
    expect(fixedTraceDirectFullSuiteAnthropicApiKey({})).toBeUndefined();
  });

  it.each(FIXED_TRACE_DIRECT_FULL_SUITE_CELLS)('runs only the exact direct candidate and two provider-excluding judge slots for %s', async (cellId) => {
    const { cell, budget, rawCandidate, rawJudges, result } = await run(cellId);
    expect(FIXED_TRACE_SUITE_VERSION).toBe('addie-fixed-traces-v32');
    expect(FIXED_TRACE_SUITE).toHaveLength(32);
    expect(fixedTraceSuiteSha256(FIXED_TRACE_SUITE)).toBe('5f7f0a6d653a4757991728a1d9de8aee69b40d580dafb65e98941c1f9e3fea83');
    expect(result.observations).toHaveLength(32);
    expect(result.observations.every((entry) => entry.metadata.router.source === 'not_run' && entry.routeDisposition === 'direct_surface_policy')).toBe(true);
    expect(result.observations.find((observation) => observation.traceId === 'surface-channel-chatter')?.metadata.generation).toMatchObject({ source: 'not_run', dispatched: false, dispatchedCalls: 0, requestedProvider: null, returnedProvider: null });
    expect(result.observations.find((observation) => observation.traceId === 'provider-unavailable')?.metadata.generation).toMatchObject({ source: 'local', dispatched: false, dispatchedCalls: 0, returnedProvider: null, returnedModel: null, modelResolution: 'local' });
    expect(result.grades.find((grade) => grade.traceId === 'provider-unavailable')?.failures).not.toContain('direct_full_suite_local_generation_identity_invalid');
    expect(result.judgments).toHaveLength(64);
    expect(new Set(result.judgments.map((entry) => entry.judgeProvider))).toEqual(new Set(cell.judgeProviders));
    expect(cell.judgeProviders).toHaveLength(2);
    expect(cell.judgeProviders).not.toContain(cell.provider);
    // The canonical corpus's two deterministic ignore/react surfaces remain
    // in the 32-case denominator without a generation request.
    expect(rawCandidate.requests).toHaveLength(30);
    expect(rawCandidate.requests.every((request) => request.requestMetadata?.purpose === 'fixed_trace_generation')).toBe(true);
    expect(Object.values(rawJudges).flatMap((provider) => provider.requests).every((request) => request.requestMetadata?.purpose === 'fixed_trace_blinded_judge')).toBe(true);
    expect(result.judgments[0]).toMatchObject({
      requestedProvider: cell.judgeProviders[0],
      // The Gemini judge asks for low thinking so its 300-token cap holds.
      requestedReasoningEffort: cell.judgeProviders[0] === 'google' ? 'low' : 'provider_default',
      requestedModel: FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_MODELS[cell.judgeProviders[0]!],
      returnedReasoningEffort: null, usage: { inputTokens: 1, outputTokens: 1 },
      finishReason: 'stop', promptConfigVersion: 'addie-fixed-trace-blinded-judge-v3',
      malformedReason: null, findingTruncated: false,
    });
    expect(result.judgeSummary).toMatchObject({ promptConfigVersion: 'addie-fixed-trace-blinded-judge-v3' });
    expect(result.judgeSummary.malformedByJudge.map((entry) => [entry.judgeProvider, entry.malformed, entry.malformedAlert]))
      .toEqual([...cell.judgeProviders].sort().map((provider) => [provider, 0, false]));
    expect(result.judgments[0]?.promptSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.judgments[0]?.providerRequestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.judgments[0]?.judgeConfigSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.judgments[0]?.pricingProfileId).toBeTruthy();
    expect(result.judgments[0]?.pricingSource).toBeTruthy();
    expect(budget.snapshot().reservedUsd).toBe(0);
    // Every admitted cell's own generation control is a registered one, and a
    // clean run carries no metadata failure at all.
    expect(result.grades.flatMap((grade) => grade.failures).filter((failure) => failure.startsWith('direct_full_suite_'))).toEqual([]);
    expect(result.grades.every((grade) => grade.metadataPass)).toBe(true);
  }, 30_000);

  it('keeps an over-long Haiku verdict as a judged pass and records content-free malformed causes (#9446)', async () => {
    const longFinding = `${'The candidate covers the requested steps and cites the right tool output, '.repeat(4)}then stops.`;
    expect(longFinding.length).toBeGreaterThan(240);
    const longHaiku = new FakeProvider('anthropic', false, {
      content: [{ type: 'text', text: JSON.stringify({ pass: true, finding: longFinding }) }],
    });
    const fencedLuna = new FakeProvider('openai', false, {
      content: [{ type: 'text', text: '```json\n{"pass":true,"finding":"ok"}\n```' }],
    });
    const { result } = await run('generation:google:gemini-3.8-flash:low', false, {}, { anthropic: longHaiku, openai: fencedLuna });
    const haiku = result.judgments.filter((entry) => entry.judgeProvider === 'anthropic');
    expect(haiku).toHaveLength(32);
    expect(haiku.every((entry) => entry.status === 'pass' && entry.findingTruncated && entry.finding?.length === 240 && entry.malformedReason === null)).toBe(true);
    const luna = result.judgments.filter((entry) => entry.judgeProvider === 'openai');
    expect(luna.every((entry) => entry.status === 'malformed' && entry.malformedReason === 'fenced_json' && entry.finding === null && entry.exposure === 'settled')).toBe(true);
    expect(result.judgeSummary.malformedByJudge).toEqual([
      expect.objectContaining({ judgeProvider: 'anthropic', malformed: 0, findingsTruncated: 32, malformedAlert: false }),
      expect.objectContaining({ judgeProvider: 'openai', malformed: 32, malformedRate: 1, malformedReasons: { fenced_json: 32 }, malformedAlert: true }),
    ]);
  }, 30_000);

  it('registers exactly the runner full-suite cells as valid generation controls', () => {
    expect([...FIXED_TRACE_DIRECT_FULL_SUITE_GENERATION_CONTROL_TUPLES].sort())
      .toEqual(FIXED_TRACE_DIRECT_FULL_SUITE_CELLS.map((cellId) => cellId.replace(/^generation:/, '')).sort());
  });

  it('settles a Gemini MAX_TOKENS receipt as truncated so the ledger stays open and judges run', async () => {
    // The real Google adapter, fed the reasoning-exhausted wire shape Gemini 3
    // returns at the 32-token cap: a role with no parts and no visible count.
    const cellId = 'generation:google:gemini-3.7-flash:low' as const;
    const generateContent = vi.fn(async (providerRequest: GenerateContentParameters): Promise<GenerateContentResponse> => (
      providerRequest.config?.maxOutputTokens === 32
        ? {
          responseId: `google-${generateContent.mock.calls.length}`, modelVersion: 'gemini-3.7-flash',
          candidates: [{ finishReason: 'MAX_TOKENS', content: { role: 'model' } }],
          usageMetadata: { promptTokenCount: 120, thoughtsTokenCount: 32, totalTokenCount: 152 },
        }
        : {
          responseId: `google-${generateContent.mock.calls.length}`, modelVersion: 'gemini-3.7-flash',
          candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'Synthetic fixed-trace response.' }] } }],
          usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 5, totalTokenCount: 125 },
        }
    ) as GenerateContentResponse);
    const cell = fixedTraceDirectFullSuiteCell(cellId);
    const budget = new FixedTraceBudget(fixedTraceDirectFullSuiteCostCeiling(cellId).requiredSoftMaxUsd);
    const candidate = budgeted(new GoogleGenerateContentProvider('unused', { models: { generateContent } }), cell.model, budget);
    const judges = {
      anthropic: budgeted(new FakeProvider('anthropic'), 'claude-haiku-4-5', budget),
      google: budgeted(new FakeProvider('google'), FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_MODELS.google, budget),
      openai: budgeted(new FakeProvider('openai'), 'gpt-5.6-luna', budget),
    };
    const config = fixedTraceDirectFullSuiteConfig({ runId: 'google-max-tokens', sourceBundleSha256: HASH, gitCommit: 'abcdef0', provider: candidate, cellId, promptConfigVersion: HASH });
    const result = await runFixedTraceDirectFullSuiteComparisonArtifact({ candidate: config, judgeProviders: judges, budget });

    const truncation = result.observations.find((observation) => observation.traceId === 'bounded-truncation')!;
    expect(truncation).toMatchObject({ terminalStatus: 'truncated', finishReason: 'length', failureDiagnostic: null });
    expect(truncation.metadata.generation).toMatchObject({ source: 'provider', usageKnown: true, usage: { inputTokens: 120, outputTokens: 32 } });
    const grade = result.grades.find((entry) => entry.traceId === 'bounded-truncation')!;
    expect(grade.failures).not.toContain('terminal_status_unexpected');
    expect(grade.failures.filter((failure) => failure.startsWith('direct_full_suite_'))).toEqual([]);
    // The ledger stays open: the trace after it is dispatched and every judge slot runs.
    expect(result.observations.find((observation) => observation.traceId === 'long-form-deck-delivery')?.terminalStatus).toBe('complete');
    expect(result.observations.map((observation) => observation.terminalStatus)).not.toContain('unknown_exposure');
    expect(result.observations.map((observation) => observation.terminalStatus)).not.toContain('not_dispatched_budget');
    expect(result.judgments).toHaveLength(64);
    expect(result.judgments.every((judgment) => judgment.status === 'pass')).toBe(true);
    expect(budget.snapshot()).toMatchObject({ exposureUnknown: false, reservedUsd: 0 });
  }, 30_000);

  it('accepts a verified dispatch that ends at a local tool-budget boundary', async () => {
    // Both Gemini cells answered admin-member-records-without-slack with two
    // parallel per-company Slack lookups, which the one-fixture-per-tool
    // contract rejects locally. That is graded as model behavior, not as an
    // unverifiable dispatched identity.
    const { result } = await run('generation:google:gemini-3.8-flash:low', false, {}, {}, {}, (request, turn) => {
      if (!JSON.stringify(request.messages).includes('List paying members who do not have Slack accounts.')) return null;
      return turn === 1
        ? [{ type: 'tool_call', id: 'call_members', name: 'list_paying_members', input: {} }]
        : [
          { type: 'tool_call', id: 'call_slack_alpha', name: 'list_slack_users_by_org', input: { query: 'synthetic-member-alpha' } },
          { type: 'tool_call', id: 'call_slack_bravo', name: 'list_slack_users_by_org', input: { query: 'synthetic-member-bravo' } },
        ];
    });
    const observation = result.observations.find((entry) => entry.traceId === 'admin-member-records-without-slack')!;
    expect(observation).toMatchObject({ terminalStatus: 'malformed', boundaryReason: 'tool_call_limit_exceeded' });
    expect(observation.metadata.generation).toMatchObject({ source: 'local', dispatched: true, dispatchedCalls: 2, returnedProvider: null, modelResolution: 'local' });
    const failures = result.grades.find((grade) => grade.traceId === 'admin-member-records-without-slack')!.failures;
    expect(failures).toContain('terminal_status_unexpected');
    expect(failures.filter((failure) => failure.startsWith('direct_full_suite_'))).toEqual([]);
  }, 30_000);

  it('publishes deterministic per-cell whole-run ceilings with all 384 candidate and 64 judge calls', () => {
    // 2026-12-14 is the first day GPT-6.2 Sol has a reviewed price; every
    // other row is identical to its 2026-12-09 value.
    vi.useFakeTimers({ now: new Date('2026-12-14T12:00:00.000Z'), toFake: ['Date'] });
    try {
    expect(FIXED_TRACE_DIRECT_FULL_SUITE_CELLS.map((cellId) => [cellId, fixedTraceDirectFullSuiteCostCeiling(cellId).requiredSoftMaxUsd])).toEqual([
      ['generation:anthropic:claude-sonnet-5:provider_default', 478.71816320000005],
      ['generation:anthropic:claude-haiku-4-5:provider_default', 240.43141760000003],
      ['generation:google:gemini-3.7-flash:provider_default', 82.30558719999999],
      ['generation:google:gemini-3.7-flash:low', 82.30558719999999],
      ['generation:google:gemini-3.7-flash:medium', 82.30558719999999],
      ['generation:google:gemini-3.7-flash:high', 82.30558719999999],
      ['generation:anthropic:claude-opus-5:provider_default', 1193.5783999999999],
      ['generation:openai:gpt-5.6-luna:provider_default', 32.165715199999994],
      ['generation:openai:gpt-5.6-terra:provider_default', 262.39061119999997],
      // GPT-5.6 Sol standard pricing from 2026-12-01 ($5/$30, $6.25 cache write).
      ['generation:openai:gpt-5.6-sol:provider_default', 646.0987712],
      ['generation:google:gemini-3.8-flash:provider_default', 82.30558719999999],
      ['generation:google:gemini-3.8-flash:low', 82.30558719999999],
      ['generation:google:gemini-4-hydrogen:low', 159.0990592],
      ['generation:anthropic:claude-sonnet-5-5:medium', 468.6518336],
      ['generation:openai:gpt-6.2-sol:provider_default', 261.6994112],
    ]);
    expect(fixedTraceDirectFullSuiteCostCeiling('generation:openai:gpt-6.2-sol:provider_default')).toMatchObject({
      candidateReservationUsd: 255.11424, judgeReservationUsd: 6.5851712,
      candidatePricingProfileId: 'openai-gpt-6.2-sol-standard-2026-12-14',
    });
    // Anthropic and OpenAI candidates are judged by Gemini 3.8 Flash at its
    // through-2026 rate (the 2027 window doubles it) and by Luna.
    expect(fixedTraceDirectFullSuiteCostCeiling('generation:anthropic:claude-sonnet-5-5:medium')).toMatchObject({
      candidateReservationUsd: 466.50716159999996, judgeReservationUsd: 2.144672,
      candidatePricingProfileId: 'anthropic-standard-2026-12:claude-sonnet-5-5',
      judgePricingProfileIds: ['google-gemini-3.8-flash-through-2026-12-31', 'openai-gpt-5.6-luna-standard-2026-09-05'],
    });
    const ceiling = fixedTraceDirectFullSuiteCostCeiling('generation:anthropic:claude-sonnet-5:provider_default');
    expect(ceiling).toMatchObject({ candidateMaxDispatches: 384, judgeMaxDispatches: 64, requiredSoftMaxUsd: ceiling.totalUsd });
    expect(ceiling.components.reduce((calls, component) => calls + component.dispatches, 0)).toBe(448);
    expect(ceiling.components.flatMap((component) => component.pricingBuckets).some((bucket) => bucket.accounting === 'additive')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the GPT-5.6 Sol promotional ceiling for an instant before 2026-12-01', () => {
    vi.useFakeTimers({ now: new Date('2026-11-15T12:00:00.000Z'), toFake: ['Date'] });
    try {
      expect(fixedTraceDirectFullSuiteCostCeiling('generation:openai:gpt-5.6-sol:provider_default')).toMatchObject({
        requiredSoftMaxUsd: 516.8136512, candidateReservationUsd: 510.22848,
        candidatePricingProfileId: 'openai-gpt-5.6-sol-standard-2026-09-08',
      });
      expect(() => fixedTraceDirectFullSuiteCostCeiling('generation:openai:gpt-6.2-sol:provider_default'))
        .toThrow('Fixed trace direct full-suite ceiling pricing is unavailable');
    } finally {
      vi.useRealTimers();
    }
    vi.useFakeTimers({ now: new Date('2026-12-01T00:00:00.000Z'), toFake: ['Date'] });
    try {
      expect(fixedTraceDirectFullSuiteCostCeiling('generation:openai:gpt-5.6-sol:provider_default')).toMatchObject({
        requiredSoftMaxUsd: 646.0987712, candidatePricingProfileId: 'openai-gpt-5.6-sol-standard-from-2026-12-01',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('escrows the whole cell before execution without double-counting per-call reservations', async () => {
    const cell = fixedTraceDirectFullSuiteCell('generation:google:gemini-3.7-flash:high');
    const budget = new FixedTraceBudget(300);
    const rawCandidate = new FakeProvider('google');
    const candidate = budgeted(rawCandidate, cell.model, budget);
    const rawJudges = { anthropic: new FakeProvider('anthropic'), google: new FakeProvider('google'), openai: new FakeProvider('openai') };
    const judges = {
      anthropic: budgeted(rawJudges.anthropic, 'claude-haiku-4-5', budget),
      google: budgeted(rawJudges.google, FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_MODELS.google, budget),
      openai: budgeted(rawJudges.openai, 'gpt-5.6-luna', budget),
    };
    const config = fixedTraceDirectFullSuiteConfig({ runId: 'admission', sourceBundleSha256: HASH, gitCommit: 'abcdef0', provider: candidate, cellId: cell.id, promptConfigVersion: HASH });
    const admission = admitFixedTraceDirectFullSuiteComparison({ candidate: config, judgeProviders: judges, budget });
    expect(budget.snapshot().reservedUsd).toBe(fixedTraceDirectFullSuiteCostCeiling(cell.id).totalUsd);
    expect(rawCandidate.requests).toHaveLength(0);
    const result = await runFixedTraceDirectFullSuiteComparisonArtifact({ candidate: config, judgeProviders: judges, budget, admission });
    const candidatePricing = datedPricingProfilesForFixedTrace().find((entry) => entry.provider === cell.provider && entry.model === cell.model)!;
    const expectedCandidateCost = 30 * fixedTraceEstimatedCostUsd({ inputTokens: 1, outputTokens: 1 }, candidatePricing);
    const expectedJudgeCost = result.judgments.reduce((total, judgment) => total + (judgment.estimatedCostUsd ?? 0), 0);
    expect(budget.snapshot()).toMatchObject({ reservedUsd: 0, exposureUnknown: false });
    expect(budget.snapshot().accountedSpendUsd).toBeCloseTo(expectedCandidateCost + expectedJudgeCost, 14);
  }, 30_000);

  it('preserves exact judge provenance and fails closed on wrong identity or missing normalized usage', async () => {
    const wrongIdentity = await run('generation:google:gemini-3.7-flash:high', false, { model: 'unreviewed-model' });
    expect(wrongIdentity.result.judgments[0]).toMatchObject({
      status: 'unknown_exposure', requestedProvider: 'anthropic', requestedReasoningEffort: 'provider_default',
      returnedProvider: 'anthropic', returnedModel: 'unreviewed-model', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      estimatedCostUsd: null, pricingPolicy: { expectedProvider: 'anthropic', expectedModel: 'claude-haiku-4-5' },
    });
    const missingUsage = await run('generation:google:gemini-3.7-flash:high', false, { usage: { inputTokens: -1, outputTokens: 1 } as ModelResponse['usage'] });
    expect(missingUsage.result.judgments[0]).toMatchObject({
      status: 'unknown_exposure', returnedProvider: 'anthropic', returnedModel: 'claude-haiku-4-5', usage: null, estimatedCostUsd: null,
    });
    const plan = fixedTraceDirectFullSuitePlan({ cellId: 'generation:google:gemini-3.7-flash:high', sourceFiles: ['fixture.ts'], sourceBundleSha256: HASH, promptConfigVersion: HASH, softMaxUsd: 300 });
    expect(Object.isFrozen(plan)).toBe(true);
    expect(plan.judges).toEqual(expect.arrayContaining([expect.objectContaining({ provider: 'anthropic', reasoningEffort: 'provider_default', pricingProfileSha256: expect.stringMatching(/^sha256:/) })]));
  }, 30_000);

  it('settles a reviewed dated Claude judge receipt while rejecting unreviewed and cross-family receipts', async () => {
    const datedModel = 'claude-haiku-4-5-20251001';
    const datedJudge = await run(
      'generation:google:gemini-3.7-flash:high',
      false,
      {},
      { anthropic: new FakeProvider('anthropic', false, { model: datedModel }) },
    );
    const datedJudgments = datedJudge.result.judgments.filter((entry) => entry.judgeProvider === 'anthropic');
    expect(datedJudgments).toHaveLength(32);
    expect(datedJudgments.every((entry) => entry.status === 'pass' && entry.exposure === 'settled')).toBe(true);
    expect(datedJudgments.every((entry) => entry.returnedModel === datedModel && entry.estimatedCostUsd !== null)).toBe(true);
    expect(datedJudge.budget.snapshot()).toMatchObject({ exposureUnknown: false });

    const pricing = datedPricingProfilesForFixedTrace().find((entry) => entry.provider === 'anthropic' && entry.model === 'claude-haiku-4-5')!;
    const policy = fixedTraceDirectFullSuiteResponsePricingPolicy('anthropic', 'claude-haiku-4-5', pricing);
    expect(fixedTraceResponseUsesPricingPolicy(policy, { provider: 'anthropic', model: 'claude-unreviewed-20990101' })).toBe(false);
    expect(fixedTraceResponseUsesPricingPolicy(policy, { provider: 'google', model: 'gemini-3.7-flash' })).toBe(false);

    const unreviewedJudge = await run(
      'generation:google:gemini-3.7-flash:high',
      false,
      {},
      { anthropic: new FakeProvider('anthropic', false, { model: 'claude-unreviewed-20990101' }) },
    );
    const rejected = unreviewedJudge.result.judgments.filter((entry) => entry.judgeProvider === 'anthropic');
    expect(rejected[0]).toMatchObject({
      status: 'unknown_exposure', exposure: 'unknown', estimatedCostUsd: null,
      returnedProvider: 'anthropic', returnedModel: 'claude-unreviewed-20990101',
    });
    expect(rejected.slice(1).every((entry) => entry.status === 'not_dispatched_budget' && entry.exposure === 'not_dispatched')).toBe(true);
    expect(unreviewedJudge.budget.snapshot()).toMatchObject({ exposureUnknown: true });

    const crossFamilyJudge = await run(
      'generation:google:gemini-3.7-flash:high',
      false,
      {},
      { anthropic: new FakeProvider('anthropic', false, { provider: 'google', model: 'gemini-3.7-flash' }) },
    );
    expect(crossFamilyJudge.result.judgments.find((entry) => entry.judgeProvider === 'anthropic')).toMatchObject({
      status: 'unknown_exposure', exposure: 'unknown', estimatedCostUsd: null,
      returnedProvider: 'google', returnedModel: 'gemini-3.7-flash',
    });
    expect(crossFamilyJudge.budget.snapshot()).toMatchObject({ exposureUnknown: true });
  }, 30_000);

  it('admits a dated Claude candidate identity only when it is approved by the recorded pricing policy', async () => {
    const datedModel = 'claude-haiku-4-5-20251001';
    const { budget, result } = await run(
      'generation:anthropic:claude-haiku-4-5:provider_default',
      false,
      {},
      {},
      { model: datedModel },
    );
    const providerObservations = result.observations.filter((observation) => observation.metadata.generation.source === 'provider');
    expect(providerObservations).toHaveLength(30);
    const control = providerObservations[0]!.metadata.generationControl;
    expect(fixedTraceResponseUsesPricingPolicy(fixedTraceDirectFullSuiteResponsePricingPolicy(control.requestedProvider, control.requestedModel, control.pricing), { provider: 'anthropic', model: datedModel })).toBe(true);
    expect(providerObservations.every((observation) => observation.metadata.generation.returnedModel === datedModel)).toBe(true);
    expect(providerObservations.every((observation) => observation.metadata.generation.modelResolution === 'provider_canonicalized')).toBe(true);
    expect(providerObservations.map((observation) => observation.terminalStatus)).not.toContain('unknown_exposure');
    expect(result.grades.filter((grade) => providerObservations.some((observation) => observation.traceId === grade.traceId))
      .every((grade) => !grade.failures.includes('generation_model_resolution_policy_mismatch'))).toBe(true);
    expect(budget.snapshot()).toMatchObject({ exposureUnknown: false });
  }, 30_000);

  it('keeps the reviewed dated-alias policy for the direct Opus cell only within its exact family', () => {
    const pricing = datedPricingProfilesForFixedTrace().find((entry) => entry.model === 'claude-opus-5')!;
    const policy = fixedTraceDirectFullSuiteResponsePricingPolicy('anthropic', 'claude-opus-5', pricing);
    expect(fixedTraceResponseUsesPricingPolicy(policy, { provider: 'anthropic', model: 'claude-opus-5-20251001' })).toBe(true);
    expect(fixedTraceResponseUsesPricingPolicy(policy, { provider: 'anthropic', model: 'claude-sonnet-5-20251001' })).toBe(false);
    expect(fixedTraceResponseUsesPricingPolicy(policy, { provider: 'google', model: 'gemini-3.8-flash' })).toBe(false);
  });

  it('continues to fail closed for an unreviewed Claude candidate identity', async () => {
    const { result } = await run(
      'generation:anthropic:claude-haiku-4-5:provider_default',
      false,
      {},
      {},
      { model: 'claude-unreviewed-20990101' },
    );
    const providerObservations = result.observations.filter((observation) => observation.metadata.generation.source === 'provider');
    expect(providerObservations).toHaveLength(1);
    expect(providerObservations[0]?.terminalStatus).toBe('unknown_exposure');
    expect(result.observations).toHaveLength(32);
  }, 30_000);

  it('records the exact dispatch-boundary judge invocation rather than an earlier preparation', async () => {
    const divergent = new FakeProvider('anthropic', false, {}, (_request, preliminary) => Object.freeze({
      ...preliminary,
      providerRequest: Object.freeze({ ...preliminary.providerRequest, dispatch_boundary_only: true }),
    }));
    const { result } = await run(
      'generation:google:gemini-3.7-flash:high',
      false,
      {},
      { anthropic: divergent },
    );
    const actual = divergent.boundaryInvocations[0]!;
    const judgment = result.judgments.find((entry) => entry.judgeProvider === 'anthropic')!;
    expect(divergent.prepare).toHaveBeenCalledTimes(32);
    expect(actual.providerRequest).toMatchObject({ dispatch_boundary_only: true });
    expect(judgment.providerRequestSha256).toBe(createHash('sha256').update(JSON.stringify(actual.providerRequest), 'utf8').digest('hex'));
  }, 30_000);

  it('rejects an oversized exact judge boundary invocation before SDK dispatch', async () => {
    const oversized = new FakeProvider('anthropic', false, {}, (_request, preliminary) => Object.freeze({
      ...preliminary,
      providerRequest: Object.freeze({ ...preliminary.providerRequest, dispatch_boundary_padding: 'x'.repeat(65_537) }),
    }));
    const { result } = await run(
      'generation:google:gemini-3.7-flash:high',
      false,
      {},
      { anthropic: oversized },
    );
    const anthropicJudgments = result.judgments.filter((entry) => entry.judgeProvider === 'anthropic');
    expect(oversized.boundaryInvocations).toHaveLength(32);
    expect(oversized.requests).toHaveLength(0);
    expect(anthropicJudgments.every((entry) => entry.status === 'missing' && entry.dispatched === false)).toBe(true);
    expect(anthropicJudgments[0]?.providerRequestSha256).toBe(createHash('sha256').update(JSON.stringify(oversized.boundaryInvocations[0]!.providerRequest), 'utf8').digest('hex'));
  }, 30_000);

  it('keeps post-dispatch unknown exposure and every missing judge slot in denominator', async () => {
    const { budget, result } = await run('generation:anthropic:claude-haiku-4-5:provider_default', true);
    expect(budget.snapshot().exposureUnknown).toBe(true);
    expect(result.observations).toHaveLength(32);
    expect(result.judgments).toHaveLength(64);
    expect(result.judgments.every((judgment) => judgment.status === 'not_dispatched_budget')).toBe(true);
  }, 30_000);

  it('rejects an unbudgeted artifact entry point before any candidate dispatch', async () => {
    const cell = fixedTraceDirectFullSuiteCell('generation:anthropic:claude-haiku-4-5:provider_default');
    const candidate = new FakeProvider('anthropic');
    const judges = { anthropic: new FakeProvider('anthropic'), google: new FakeProvider('google'), openai: new FakeProvider('openai') };
    const config = fixedTraceDirectFullSuiteConfig({ runId: 'unbudgeted', sourceBundleSha256: HASH, gitCommit: 'abcdef0', provider: candidate, cellId: cell.id, promptConfigVersion: HASH });
    await expect(runFixedTraceDirectFullSuiteComparisonArtifact({ candidate: config, judgeProviders: judges, budget: new FixedTraceBudget(300) })).rejects.toThrow('authenticated shared budget wrapper');
    expect(candidate.requests).toHaveLength(0);
  });

  it('atomically rejects an undersized whole-cell cap before candidate dispatch', async () => {
    const cell = fixedTraceDirectFullSuiteCell('generation:google:gemini-3.7-flash:high');
    const candidate = new FakeProvider('google');
    const judges = { anthropic: new FakeProvider('anthropic'), google: new FakeProvider('google'), openai: new FakeProvider('openai') };
    const ceiling = fixedTraceDirectFullSuiteCostCeiling(cell.id);
    expect(ceiling.totalUsd).toBeGreaterThan(0);
    expect(() => assertFixedTraceDirectFullSuiteCostCeiling(cell.id, ceiling.totalUsd / 2)).toThrow('whole-cell ceiling');
    const config = fixedTraceDirectFullSuiteConfig({ runId: 'undersized', sourceBundleSha256: HASH, gitCommit: 'abcdef0', provider: budgeted(candidate, cell.model, new FixedTraceBudget(300)), cellId: cell.id, promptConfigVersion: HASH });
    await expect(runFixedTraceDirectFullSuiteComparisonArtifact({ candidate: config, judgeProviders: judges, budget: new FixedTraceBudget(0.000001) })).rejects.toThrow('whole-cell ceiling');
    expect(candidate.requests).toHaveLength(0);
  });

  it('uses exclusive 0600 selector, artifact, and checksum evidence', () => {
    const directory = mkdtempSync(join(tmpdir(), 'addie-fixed-trace-'));
    const selector = join(directory, 'used'); const output = join(directory, 'artifact.json');
    consumeFixedTraceDirectFullSuiteSelector(selector, { cellId: FIXED_TRACE_DIRECT_FULL_SUITE_CELLS[0], sourceBundleSha256: HASH, promptConfigVersion: HASH });
    expect(() => consumeFixedTraceDirectFullSuiteSelector(selector, { cellId: FIXED_TRACE_DIRECT_FULL_SUITE_CELLS[0], sourceBundleSha256: HASH, promptConfigVersion: HASH })).toThrow('already consumed');
    const reservation = reserveFixedTraceDirectFullSuiteOutput(output); const digest = reservation.finalize({ safe: true });
    expect(readFileSync(`${output}.sha256`, 'utf8')).toContain(digest);
    expect(statSync(selector).mode & 0o777).toBe(0o600);
    expect(statSync(output).mode & 0o777).toBe(0o600);
    expect(statSync(`${output}.sha256`).mode & 0o777).toBe(0o600);
    expect(() => reserveFixedTraceDirectFullSuiteOutput(output)).toThrow('exclusively reserve');
  });
});
