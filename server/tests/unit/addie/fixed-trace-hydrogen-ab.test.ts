import { createHash } from 'node:crypto';
import type { GenerateContentResponse } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelProvider, ModelProviderCapabilities, ModelProviderId, ModelRequest, ModelRespondOptions, ModelResponse, NormalizedModelEvent, PreparedModelInvocation } from '../../../src/addie/model-providers/model-provider.js';
import { UnexpectedModelIdentityError, createModelProviderAdapterError } from '../../../src/addie/model-providers/model-provider.js';
import { collectModelResponse } from '../../../src/addie/model-providers/events.js';
import {
  GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL,
  GOOGLE_CI_DIRECT_FULL_SUITE_EXCEPTION_ID,
  GOOGLE_CI_SONNET_HYDROGEN_EXCEPTION_ID,
  GOOGLE_RESPONSE_MODEL,
  GOOGLE_ROUTER_MODEL,
  GoogleGenerateContentProvider,
  googleReturnedModelIdentityMatches,
  isGoogleGenerateContentAllowedModel,
  normalizeGoogleResponse,
  prepareGoogleGenerateContentEvaluationRequest,
} from '../../../src/addie/model-providers/google-generate-content-provider.js';
import { datedPricingProfileForFixedTraceAt, datedPricingProfilesForFixedTrace, datedPricingReservationCostUsd } from '../../../src/addie/eval/dated-pricing-cohort.js';
import { BudgetedFixedTraceProvider, FixedTraceBudget, fixedTraceApprovedPricingProfiles, fixedTraceDirectFullSuiteResponsePricingPolicy, fixedTraceEstimatedCostUsd } from '../../../src/addie/eval/fixed-trace-budget.js';
import {
  FIXED_TRACE_DIRECT_FULL_SUITE_CELLS,
  admitFixedTraceDirectFullSuiteComparison,
  fixedTraceDirectFullSuiteCell,
  fixedTraceDirectFullSuiteConfig,
  fixedTraceDirectFullSuiteCiExceptionPlan,
  fixedTraceDirectFullSuitePlan,
  fixedTraceDirectFullSuiteRefusalCounter,
  fixedTraceDirectFullSuiteStage,
  runFixedTraceDirectFullSuiteComparisonArtifact,
  type FixedTraceDirectFullSuiteProgress,
} from '../../../src/addie/eval/fixed-trace-direct-full-suite.js';
import {
  FIXED_TRACE_CI_GOOGLE_EXCEPTION,
  FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV,
  FIXED_TRACE_CI_SONNET_HYDROGEN_EXCEPTION,
  admitFixedTraceCiGoogleException,
  fixedTraceCiGoogleExceptionScope,
  isFixedTraceCiGoogleExceptionGrant,
} from '../../../src/addie/eval/fixed-trace-direct-full-suite-ci-exception.js';
import { FIXED_TRACE_DIRECT_FULL_SUITE_GENERATION_CELL_IDS, preflightFixedTraceRunnerConfig } from '../../../src/addie/eval/fixed-trace-runner.js';
import { FIXED_TRACE_SUITE, FIXED_TRACE_SUITE_VERSION, fixedTraceSuiteSha256, type FixedTraceObservation } from '../../../src/addie/eval/fixed-trace-suite.js';

const { generateContent } = vi.hoisted(() => ({ generateContent: vi.fn() }));
vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  return { ...actual, GoogleGenAI: vi.fn(function FakeGoogleGenAI() { return { models: { generateContent } }; }) };
});

const HYDROGEN_CELL = 'generation:google:gemini-4-hydrogen:low' as const;
const FLASH_LOW_CELL = 'generation:google:gemini-3.8-flash:low' as const;
/** Exactly what the approved workflow run on main provides. */
const APPROVED_ENV: Readonly<Record<string, string>> = Object.freeze({
  GITHUB_ACTIONS: 'true',
  GITHUB_REPOSITORY: 'adcontextprotocol/adcp',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_WORKFLOW_REF: 'adcontextprotocol/adcp/.github/workflows/addie-eval-hydrogen-ab.yml@refs/heads/main',
  [FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV]: GOOGLE_CI_DIRECT_FULL_SUITE_EXCEPTION_ID,
});
const HASH = createHash('sha256').update('hydrogen-ab-test').digest('hex');
const CAPABILITIES: ModelProviderCapabilities = { streaming: false, structuredOutput: true, reasoning: true, reasoningEfforts: ['provider_default', 'low', 'medium', 'high'], customTools: true, providerWebSearch: false, imageInput: false, documentInput: false };

afterEach(() => {
  vi.useRealTimers();
  generateContent.mockReset();
});

function request(model: string, overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    model,
    system: [{ text: 'Answer.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [],
    maxOutputTokens: 900,
    ...overrides,
  };
}

function googleResponse(overrides: Record<string, unknown> = {}): GenerateContentResponse {
  return {
    responseId: 'google_1',
    modelVersion: GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL,
    candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'done' }] } }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    ...overrides,
  } as GenerateContentResponse;
}

/**
 * Fake provider. `usage` sees the exact invocation admitted at the dispatch
 * boundary, so a test can bill a call at (or past) its own worst case.
 */
class FakeProvider implements ModelProvider {
  readonly capabilities = CAPABILITIES;
  readonly requests: ModelRequest[] = [];
  readonly dispatched: PreparedModelInvocation[] = [];
  constructor(
    readonly id: ModelProviderId,
    readonly usage: (prepared: PreparedModelInvocation) => ModelResponse['usage'] = () => ({ inputTokens: 1, outputTokens: 1 }),
  ) {}
  prepare(request: ModelRequest): PreparedModelInvocation {
    return { provider: this.id, model: request.model, capabilities: this.capabilities, requestMetadata: request.requestMetadata, providerRequest: structuredClone(request) as unknown as Readonly<Record<string, unknown>> };
  }
  async *respond(request: ModelRequest, options: ModelRespondOptions = {}): AsyncIterable<NormalizedModelEvent> {
    const prepared = this.prepare(request);
    await options.beforeDispatch?.(prepared);
    this.requests.push(structuredClone(request));
    this.dispatched.push(prepared);
    const judge = request.requestMetadata?.purpose === 'fixed_trace_blinded_judge';
    const response: ModelResponse = {
      provider: this.id, model: request.model, id: `${this.id}-${this.requests.length}`,
      content: [{ type: 'text', text: judge ? '{"pass":true,"finding":"synthetic"}' : 'Synthetic fixed-trace response.' }],
      finishReason: 'stop', providerFinishReason: 'stop', usage: this.usage(prepared),
    };
    yield { type: 'response_start', provider: response.provider, model: response.model, id: response.id };
    yield { type: 'text_delta', index: 0, text: response.content[0]!.type === 'text' ? response.content[0]!.text : '' };
    yield { type: 'response_complete', response };
  }
}

function budgeted(provider: ModelProvider, model: string, budget: FixedTraceBudget): BudgetedFixedTraceProvider {
  const pricing = datedPricingProfileForFixedTraceAt(provider.id, model)!;
  return new BudgetedFixedTraceProvider(provider, budget, pricing, fixedTraceDirectFullSuiteResponsePricingPolicy(provider.id, model, pricing));
}

function requestBytes(prepared: PreparedModelInvocation): number {
  return Buffer.byteLength(JSON.stringify(prepared.providerRequest), 'utf8');
}

async function runUnderException(hardStopUsd: number, candidate: FakeProvider, progress?: FixedTraceDirectFullSuiteProgress) {
  const grant = admitFixedTraceCiGoogleException({ environment: APPROVED_ENV, cellId: HYDROGEN_CELL, hardStopUsd });
  const plan = fixedTraceDirectFullSuiteCiExceptionPlan(grant);
  const budget = new FixedTraceBudget(plan.requiredSoftMaxUsd, { providerHardStop: { provider: 'google', maxUsd: hardStopUsd } });
  const judges = {
    anthropic: budgeted(new FakeProvider('anthropic'), 'claude-haiku-4-5', budget),
    openai: budgeted(new FakeProvider('openai'), 'gpt-5.6-luna', budget),
  } as unknown as Record<ModelProviderId, ModelProvider>;
  const config = fixedTraceDirectFullSuiteConfig({ runId: `hydrogen-${hardStopUsd}`, sourceBundleSha256: HASH, gitCommit: 'abcdef0', provider: budgeted(candidate, GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL, budget), cellId: HYDROGEN_CELL, promptConfigVersion: HASH });
  const admission = admitFixedTraceDirectFullSuiteComparison({ candidate: config, judgeProviders: judges, budget, ciGoogleException: grant });
  const result = await runFixedTraceDirectFullSuiteComparisonArtifact({ candidate: config, judgeProviders: judges, budget, admission, ...(progress && { progress }) });
  return { budget, result };
}

describe('Hydrogen A/B cell allow-lists', () => {
  it('accepts exactly the two new low-effort cells and still rejects their neighbours', () => {
    expect(FIXED_TRACE_DIRECT_FULL_SUITE_GENERATION_CELL_IDS).toEqual(expect.arrayContaining([FLASH_LOW_CELL, HYDROGEN_CELL]));
    expect(FIXED_TRACE_DIRECT_FULL_SUITE_CELLS).toBe(FIXED_TRACE_DIRECT_FULL_SUITE_GENERATION_CELL_IDS);
    expect(fixedTraceDirectFullSuiteCell(HYDROGEN_CELL)).toMatchObject({ provider: 'google', model: 'gemini-4-hydrogen', effort: 'low', judgeProviders: ['anthropic', 'openai'] });
    expect(fixedTraceDirectFullSuiteCell(FLASH_LOW_CELL)).toMatchObject({ provider: 'google', model: 'gemini-3.8-flash', effort: 'low', judgeProviders: ['anthropic', 'openai'] });
    for (const rejected of [
      'generation:google:gemini-4-hydrogen:provider_default', 'generation:google:gemini-4-hydrogen:medium',
      'generation:google:gemini-4-hydrogen:high', 'generation:google:gemini-3.8-flash:medium',
      'generation:google:gemini-3.8-flash:high', 'generation:openai:gemini-4-hydrogen:low',
    ]) {
      expect(() => fixedTraceDirectFullSuiteCell(rejected)).toThrow('unsupported');
    }
  });

  it.each([FLASH_LOW_CELL, HYDROGEN_CELL])('passes the runner preflight with Haiku 4.5 and gpt-5.6-luna judges for %s', (cellId) => {
    const cell = fixedTraceDirectFullSuiteCell(cellId);
    const budget = new FixedTraceBudget(1_000);
    const config = fixedTraceDirectFullSuiteConfig({ runId: 'preflight', sourceBundleSha256: HASH, gitCommit: 'abcdef0', provider: budgeted(new FakeProvider('google'), cell.model, budget), cellId, promptConfigVersion: HASH });
    expect(() => preflightFixedTraceRunnerConfig(config)).not.toThrow();
    const plan = fixedTraceDirectFullSuitePlan({ cellId, sourceFiles: ['fixture.ts'], sourceBundleSha256: HASH, promptConfigVersion: HASH, softMaxUsd: 1_000 });
    expect(plan.judges.map((judge) => [judge.provider, judge.model])).toEqual([['anthropic', 'claude-haiku-4-5'], ['openai', 'gpt-5.6-luna']]);
  });
});

describe('Hydrogen A/B pricing profiles', () => {
  it('adds the two profiles without editing any existing one', () => {
    const profiles = datedPricingProfilesForFixedTrace();
    expect(profiles.find((profile) => profile.candidateId === 'google-direct-full-suite-3-8')).toMatchObject({
      profileId: 'google-gemini-3.8-flash-through-2026-12-31', inputUsdPerMillionTokens: 0.75, outputUsdPerMillionTokens: 3.75,
      cacheReadUsdPerMillionTokens: 0.075, effectiveBefore: '2027-01-01T00:00:00.000Z',
    });
    expect(profiles.find((profile) => profile.candidateId === 'google-direct-full-suite-3-8-from-2027')).toMatchObject({
      model: 'gemini-3.8-flash', profileId: 'google-gemini-3.8-flash-from-2027-01-01', inputUsdPerMillionTokens: 1.5, outputUsdPerMillionTokens: 7.5,
      cacheReadUsdPerMillionTokens: 0.15, cacheReadAccounting: 'subset', cacheWriteAccounting: 'unsupported',
      effectiveFrom: '2027-01-01T00:00:00.000Z', effectiveBefore: null,
    });
    expect(profiles.find((profile) => profile.candidateId === 'google-direct-full-suite-hydrogen')).toMatchObject({
      model: 'gemini-4-hydrogen', profileId: 'google-gemini-4-hydrogen-from-2026-11-12', inputUsdPerMillionTokens: 1.5, outputUsdPerMillionTokens: 7.5,
      cacheReadUsdPerMillionTokens: 0.075, cacheReadAccounting: 'subset', cacheWriteAccounting: 'unsupported',
      effectiveFrom: '2026-11-12T00:00:00.000Z', effectiveBefore: null,
    });
    // An unqualified first match keeps returning the pre-existing 3.8 window.
    expect(profiles.find((profile) => profile.model === 'gemini-3.8-flash')?.candidateId).toBe('google-direct-full-suite-3-8');
    // Neither new candidate widens the sealed, non-full-suite approval surface.
    expect(fixedTraceApprovedPricingProfiles().map((entry) => entry.expectedModel)).not.toContain('gemini-4-hydrogen');
    expect(fixedTraceApprovedPricingProfiles().map((entry) => entry.profileId)).not.toContain('google-gemini-3.8-flash-from-2027-01-01');
  });

  it.each([
    ['2026-12-09T12:00:00.000Z', 'google-gemini-3.8-flash-through-2026-12-31'],
    ['2027-01-02T12:00:00.000Z', 'google-gemini-3.8-flash-from-2027-01-01'],
  ])('resolves both A/B cells and their judges on %s', (now, flashProfileId) => {
    vi.useFakeTimers({ now: new Date(now), toFake: ['Date'] });
    expect(datedPricingProfileForFixedTraceAt('google', 'gemini-3.8-flash')?.profileId).toBe(flashProfileId);
    expect(datedPricingProfileForFixedTraceAt('google', 'gemini-4-hydrogen')?.profileId).toBe('google-gemini-4-hydrogen-from-2026-11-12');
    for (const cellId of [FLASH_LOW_CELL, HYDROGEN_CELL]) {
      const cell = fixedTraceDirectFullSuiteCell(cellId);
      const stage = fixedTraceDirectFullSuiteStage(cellId, new FakeProvider('google'));
      expect(stage.pricing.profileId).toBe(cell.model === 'gemini-3.8-flash' ? flashProfileId : 'google-gemini-4-hydrogen-from-2026-11-12');
      // The dispatch-time policy uses today's date; it must agree.
      expect(() => fixedTraceDirectFullSuiteResponsePricingPolicy('google', cell.model, stage.pricing)).not.toThrow();
      const plan = fixedTraceDirectFullSuitePlan({ cellId, sourceFiles: ['fixture.ts'], sourceBundleSha256: HASH, promptConfigVersion: HASH, softMaxUsd: 1_000 });
      expect(plan.candidate.pricingProfileId).toBe(stage.pricing.profileId);
    }
  });

  it('does not price Hydrogen before its effective date or overlap 3.8 windows', () => {
    expect(datedPricingProfileForFixedTraceAt('google', 'gemini-4-hydrogen', new Date('2026-11-11T23:59:59.999Z'))).toBeUndefined();
    expect(datedPricingProfileForFixedTraceAt('google', 'gemini-3.8-flash', new Date('2026-12-31T23:59:59.999Z'))?.profileId).toBe('google-gemini-3.8-flash-through-2026-12-31');
    expect(datedPricingProfileForFixedTraceAt('google', 'gemini-3.8-flash', new Date('2027-01-01T00:00:00.000Z'))?.profileId).toBe('google-gemini-3.8-flash-from-2027-01-01');
  });
});

describe('Hydrogen adapter scope', () => {
  it('allows Hydrogen only in the direct full-suite scope and refuses it in production', () => {
    expect(isGoogleGenerateContentAllowedModel(GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL, 'direct_full_suite')).toBe(true);
    expect(isGoogleGenerateContentAllowedModel(GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL, 'production_response')).toBe(false);
    expect(isGoogleGenerateContentAllowedModel(GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL, 'router')).toBe(false);
    // Production is unchanged: it requests exactly 3.8 and nothing else.
    expect(GOOGLE_RESPONSE_MODEL).toBe('gemini-3.8-flash');
    expect(isGoogleGenerateContentAllowedModel(GOOGLE_RESPONSE_MODEL, 'production_response')).toBe(true);
    expect(isGoogleGenerateContentAllowedModel(GOOGLE_ROUTER_MODEL, 'production_response')).toBe(false);
    const production = GoogleGenerateContentProvider.forProductionResponses('unused', { models: { generateContent } });
    expect(() => production.prepare(request(GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL))).toThrow('Unsupported Google router model');
    expect(() => new GoogleGenerateContentProvider('unused', { models: { generateContent } }).prepare(request(GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL))).toThrow('Unsupported Google router model');
  });

  it('keeps exact returned identity for Hydrogen and for production 3.8', () => {
    expect(googleReturnedModelIdentityMatches(GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL, 'gemini-4-hydrogen')).toBe(true);
    for (const returned of ['gemini-4-hydrogen-20261112', 'gemini-4-hydrogen-preview', 'gemini-3.8-flash', 'gemini-4-pro']) {
      expect(googleReturnedModelIdentityMatches(GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL, returned)).toBe(false);
    }
    expect(googleReturnedModelIdentityMatches(GOOGLE_RESPONSE_MODEL, 'gemini-3.8-flash')).toBe(true);
    expect(googleReturnedModelIdentityMatches(GOOGLE_RESPONSE_MODEL, 'gemini-4-hydrogen')).toBe(false);
    expect(googleReturnedModelIdentityMatches(GOOGLE_RESPONSE_MODEL, 'gemini-3.8-flash-20260801')).toBe(false);
  });

  it('opens the full-suite scope only for the exact approval identifier', async () => {
    expect(() => GoogleGenerateContentProvider.forCiDirectFullSuiteException('unused', 'brian-2026-12-09')).toThrow('sealed to the matched-v4 authority');
    expect(() => GoogleGenerateContentProvider.forCiDirectFullSuiteException('unused', '')).toThrow('sealed to the matched-v4 authority');
    const provider = GoogleGenerateContentProvider.forCiDirectFullSuiteException('unused', GOOGLE_CI_DIRECT_FULL_SUITE_EXCEPTION_ID);
    generateContent.mockResolvedValueOnce(googleResponse());
    await expect(collectModelResponse(provider.respond(request(GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL, { reasoning: { effort: 'low' } }))))
      .resolves.toMatchObject({ provider: 'google', model: 'gemini-4-hydrogen' });
    generateContent.mockResolvedValueOnce(googleResponse({ modelVersion: 'gemini-4-hydrogen-20261112' }));
    await expect(collectModelResponse(provider.respond(request(GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL))))
      .rejects.toBeInstanceOf(UnexpectedModelIdentityError);
  });

  it('sends Hydrogen low thinking, native function declarations, and no sampling or explicit cache fields', () => {
    const prepared = prepareGoogleGenerateContentEvaluationRequest(request(GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL, {
      reasoning: { effort: 'low' },
      tools: [{ name: 'search_docs', description: 'Search docs.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }],
    }));
    const serialized = JSON.stringify(prepared);
    for (const forbidden of ['temperature', 'topP', 'top_p', 'topK', 'top_k', 'cachedContent', 'cached_content', 'googleSearch', 'codeExecution']) {
      expect(serialized).not.toContain(`"${forbidden}"`);
    }
    expect(prepared.config?.thinkingConfig).toEqual({ thinkingLevel: 'LOW', includeThoughts: false });
    expect(prepared.config?.tools).toEqual([{ functionDeclarations: [{ name: 'search_docs', description: 'Search docs.', parametersJsonSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }] }]);
    // `minimal` is not representable: the adapter's efforts stop at low.
    expect(() => prepareGoogleGenerateContentEvaluationRequest(request(GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL, { reasoning: { effort: 'none' } }))).toThrow();
  });

  it('returns thought signatures unchanged and never copies one across parallel function calls', () => {
    const signedParts = [
      { functionCall: { id: 'call-a', name: 'search_docs', args: { query: 'a' } }, thoughtSignature: 'opaque-signature-a' },
      { functionCall: { id: 'call-b', name: 'search_docs', args: { query: 'b' } } },
    ];
    const issued = normalizeGoogleResponse(googleResponse({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: signedParts } }] }));
    expect(issued.content.map((item) => item.type)).toEqual(['tool_call', 'tool_call']);
    const prepared = prepareGoogleGenerateContentEvaluationRequest(request(GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL, {
      tools: [{ name: 'search_docs', description: 'Search docs.', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'find a and b' }] },
        { role: 'assistant', content: issued.content },
        { role: 'user', content: [
          { type: 'tool_result', toolCallId: 'call-a', toolName: 'search_docs', content: 'A' },
          { type: 'tool_result', toolCallId: 'call-b', toolName: 'search_docs', content: 'B' },
        ] },
      ],
    }));
    const modelTurn = prepared.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(modelTurn[1]).toEqual({ role: 'model', parts: signedParts });
    expect(modelTurn[1]!.parts[1]).not.toHaveProperty('thoughtSignature');
  });
});

describe('one-time Hydrogen A/B exception gate', () => {
  it('refuses on a laptop, even with the approval identifier set', () => {
    const laptop = { [FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV]: GOOGLE_CI_DIRECT_FULL_SUITE_EXCEPTION_ID };
    expect(() => admitFixedTraceCiGoogleException({ environment: laptop, cellId: HYDROGEN_CELL, hardStopUsd: 25 })).toThrow('runs only in the manually dispatched');
    expect(() => admitFixedTraceCiGoogleException({ environment: {}, cellId: HYDROGEN_CELL, hardStopUsd: 25 })).toThrow('sealed to the matched-v4 authority');
  });

  it.each([
    ['another workflow', { GITHUB_WORKFLOW_REF: 'adcontextprotocol/adcp/.github/workflows/build-check.yml@refs/heads/main' }],
    ['a branch other than main', { GITHUB_WORKFLOW_REF: 'adcontextprotocol/adcp/.github/workflows/addie-eval-hydrogen-ab.yml@refs/heads/feat/addie-eval-hydrogen-ab' }],
    ['a pull request ref', { GITHUB_WORKFLOW_REF: 'adcontextprotocol/adcp/.github/workflows/addie-eval-hydrogen-ab.yml@refs/pull/9437/merge' }],
    ['a fork', { GITHUB_REPOSITORY: 'someone/adcp', GITHUB_WORKFLOW_REF: 'someone/adcp/.github/workflows/addie-eval-hydrogen-ab.yml@refs/heads/main' }],
    ['a push event', { GITHUB_EVENT_NAME: 'push' }],
    ['a pull_request event', { GITHUB_EVENT_NAME: 'pull_request' }],
    ['GITHUB_ACTIONS unset', { GITHUB_ACTIONS: undefined }],
  ])('refuses %s', (_label, override) => {
    expect(() => admitFixedTraceCiGoogleException({ environment: { ...APPROVED_ENV, ...override }, cellId: HYDROGEN_CELL, hardStopUsd: 25 }))
      .toThrow('runs only in the manually dispatched');
  });

  it('refuses inside the workflow without the exact approval identifier', () => {
    for (const approval of [undefined, '', 'yes', `${GOOGLE_CI_DIRECT_FULL_SUITE_EXCEPTION_ID} `]) {
      expect(() => admitFixedTraceCiGoogleException({ environment: { ...APPROVED_ENV, [FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV]: approval }, cellId: HYDROGEN_CELL, hardStopUsd: 25 }))
        .toThrow(`must set ${FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV}`);
    }
  });

  it('refuses every other cell even with the opt-in', () => {
    for (const cellId of FIXED_TRACE_DIRECT_FULL_SUITE_CELLS.filter((cell) => cell !== HYDROGEN_CELL && cell !== FLASH_LOW_CELL)) {
      expect(() => admitFixedTraceCiGoogleException({ environment: APPROVED_ENV, cellId, hardStopUsd: 25 })).toThrow('every other cell stays sealed');
    }
    expect(() => fixedTraceCiGoogleExceptionScope({ cellId: 'generation:google:gemini-3.8-flash:provider_default', hardStopUsd: 25 })).toThrow('every other cell stays sealed');
  });

  it('binds the suite, the per-cell hard stop and the expiry', () => {
    expect([FIXED_TRACE_SUITE_VERSION, FIXED_TRACE_SUITE.length, fixedTraceSuiteSha256(FIXED_TRACE_SUITE)])
      .toEqual([FIXED_TRACE_CI_GOOGLE_EXCEPTION.suiteVersion, FIXED_TRACE_CI_GOOGLE_EXCEPTION.suiteLength, FIXED_TRACE_CI_GOOGLE_EXCEPTION.suiteSha256]);
    expect(FIXED_TRACE_CI_GOOGLE_EXCEPTION.cells.length * FIXED_TRACE_CI_GOOGLE_EXCEPTION.maxHardStopUsdPerCell)
      .toBeLessThanOrEqual(FIXED_TRACE_CI_GOOGLE_EXCEPTION.maxProviderSpendUsd.google!);
    for (const hardStopUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 25.01, 50]) {
      expect(() => admitFixedTraceCiGoogleException({ environment: APPROVED_ENV, cellId: HYDROGEN_CELL, hardStopUsd })).toThrow('--hard-stop-usd');
    }
    expect(() => admitFixedTraceCiGoogleException({ environment: APPROVED_ENV, cellId: HYDROGEN_CELL, hardStopUsd: 25, now: new Date('2027-02-01T00:00:00.000Z') })).toThrow('expired');
    const grant = admitFixedTraceCiGoogleException({ environment: APPROVED_ENV, cellId: FLASH_LOW_CELL, hardStopUsd: 25, now: new Date('2027-01-31T23:59:59.999Z') });
    expect(isFixedTraceCiGoogleExceptionGrant(grant)).toBe(true);
    expect(isFixedTraceCiGoogleExceptionGrant({ ...grant })).toBe(false);
    expect(isFixedTraceCiGoogleExceptionGrant(fixedTraceCiGoogleExceptionScope({ cellId: FLASH_LOW_CELL, hardStopUsd: 25 }))).toBe(false);
  });

  it('admits only a branded grant, for its own cell, on a matching hard-stop ledger', () => {
    const grant = admitFixedTraceCiGoogleException({ environment: APPROVED_ENV, cellId: HYDROGEN_CELL, hardStopUsd: 25 });
    const plan = fixedTraceDirectFullSuiteCiExceptionPlan(grant);
    expect(plan).toMatchObject({ reservation: 'per_call_provider_hard_stop', hardStopUsd: 25, requiredSoftMaxUsd: 25 + plan.judgeReservationUsd });
    const setup = (budget: FixedTraceBudget, cellId: typeof HYDROGEN_CELL | typeof FLASH_LOW_CELL = HYDROGEN_CELL) => {
      const cell = fixedTraceDirectFullSuiteCell(cellId);
      const judges = {
        anthropic: budgeted(new FakeProvider('anthropic'), 'claude-haiku-4-5', budget),
        openai: budgeted(new FakeProvider('openai'), 'gpt-5.6-luna', budget),
      } as unknown as Record<ModelProviderId, ModelProvider>;
      const config = fixedTraceDirectFullSuiteConfig({ runId: 'gate', sourceBundleSha256: HASH, gitCommit: 'abcdef0', provider: budgeted(new FakeProvider('google'), cell.model, budget), cellId, promptConfigVersion: HASH });
      return { config, judges, budget };
    };
    const hardStopLedger = (maxUsd = 25, softMaxUsd = plan.requiredSoftMaxUsd) => new FixedTraceBudget(softMaxUsd, { providerHardStop: { provider: 'google', maxUsd } });
    const forged = { ...grant };
    let attempt = setup(hardStopLedger());
    expect(() => admitFixedTraceDirectFullSuiteComparison({ candidate: attempt.config, judgeProviders: attempt.judges, budget: attempt.budget, ciGoogleException: forged })).toThrow('unauthenticated');
    attempt = setup(hardStopLedger(), FLASH_LOW_CELL);
    expect(() => admitFixedTraceDirectFullSuiteComparison({ candidate: attempt.config, judgeProviders: attempt.judges, budget: attempt.budget, ciGoogleException: grant })).toThrow('different cell');
    attempt = setup(new FixedTraceBudget(1_000));
    expect(() => admitFixedTraceDirectFullSuiteComparison({ candidate: attempt.config, judgeProviders: attempt.judges, budget: attempt.budget, ciGoogleException: grant })).toThrow('hard stop equal to its grant');
    attempt = setup(hardStopLedger(24));
    expect(() => admitFixedTraceDirectFullSuiteComparison({ candidate: attempt.config, judgeProviders: attempt.judges, budget: attempt.budget, ciGoogleException: grant })).toThrow('hard stop equal to its grant');
    attempt = setup(hardStopLedger(25, 26));
    expect(() => admitFixedTraceDirectFullSuiteComparison({ candidate: attempt.config, judgeProviders: attempt.judges, budget: attempt.budget, ciGoogleException: grant })).toThrow('judge ceiling');
    // A hard-stop ledger cannot be used outside the exception, and the
    // ordinary whole-cell escrow path is unchanged.
    attempt = setup(hardStopLedger(25, 1_000));
    expect(() => admitFixedTraceDirectFullSuiteComparison({ candidate: attempt.config, judgeProviders: attempt.judges, budget: attempt.budget })).toThrow('only through the Hydrogen A/B exception');
    attempt = setup(hardStopLedger());
    const admission = admitFixedTraceDirectFullSuiteComparison({ candidate: attempt.config, judgeProviders: attempt.judges, budget: attempt.budget, ciGoogleException: grant });
    // Per-call reservation: nothing is escrowed up front.
    expect(attempt.budget.snapshot()).toMatchObject({ reservedUsd: 0, hardStop: { maxUsd: 25, reservedUsd: 0, reached: false } });
    admission.release();
  });
});

const SONNET_CELL = 'generation:anthropic:claude-sonnet-5-5:medium' as const;
const SONNET_ENV: Readonly<Record<string, string>> = Object.freeze({
  ...APPROVED_ENV, [FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV]: GOOGLE_CI_SONNET_HYDROGEN_EXCEPTION_ID,
});

describe('Sonnet 5.5 vs Hydrogen exception gate', () => {
  it('admits exactly its two cells, each on its own provider with a USD 25 stop', () => {
    expect(FIXED_TRACE_CI_SONNET_HYDROGEN_EXCEPTION).toMatchObject({
      id: 'brian-2026-12-09-sonnet-5-5-hydrogen', workflowRef: APPROVED_ENV.GITHUB_WORKFLOW_REF,
      cells: [SONNET_CELL, HYDROGEN_CELL], maxProviderSpendUsd: { anthropic: 25, google: 25 }, maxHardStopUsdPerCell: 25,
      suiteSha256: FIXED_TRACE_CI_GOOGLE_EXCEPTION.suiteSha256, expiresBefore: '2027-02-01T00:00:00.000Z',
    });
    const exceptionId = GOOGLE_CI_SONNET_HYDROGEN_EXCEPTION_ID;
    expect(fixedTraceCiGoogleExceptionScope({ cellId: SONNET_CELL, hardStopUsd: 25, exceptionId })).toMatchObject({ provider: 'anthropic', maxProviderSpendUsd: 25 });
    expect(fixedTraceCiGoogleExceptionScope({ cellId: HYDROGEN_CELL, hardStopUsd: 25, exceptionId })).toMatchObject({ provider: 'google', maxProviderSpendUsd: 25 });
    for (const cellId of FIXED_TRACE_DIRECT_FULL_SUITE_CELLS.filter((cell) => cell !== SONNET_CELL && cell !== HYDROGEN_CELL)) {
      expect(() => fixedTraceCiGoogleExceptionScope({ cellId, hardStopUsd: 25, exceptionId })).toThrow('every other cell stays sealed');
    }
    // The original approval never covers Sonnet, and an unknown approval nothing.
    expect(() => fixedTraceCiGoogleExceptionScope({ cellId: SONNET_CELL, hardStopUsd: 25 })).toThrow('every other cell stays sealed');
    expect(() => fixedTraceCiGoogleExceptionScope({ cellId: SONNET_CELL, hardStopUsd: 25, exceptionId: 'brian-2026-12-10-anything' })).toThrow('Unknown direct full-suite CI exception');
    expect(() => fixedTraceCiGoogleExceptionScope({ cellId: SONNET_CELL, hardStopUsd: 25.01, exceptionId })).toThrow('--hard-stop-usd');
    expect(() => fixedTraceCiGoogleExceptionScope({ cellId: SONNET_CELL, hardStopUsd: 25, exceptionId, now: new Date('2027-02-01T00:00:00.000Z') })).toThrow('expired');
  });

  it('runs only in the workflow, with the workflow-set identifier equal to the requested approval', () => {
    const exceptionId = GOOGLE_CI_SONNET_HYDROGEN_EXCEPTION_ID;
    expect(() => admitFixedTraceCiGoogleException({ environment: { [FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV]: exceptionId }, cellId: SONNET_CELL, hardStopUsd: 25, exceptionId })).toThrow('runs only in the manually dispatched');
    // The Hydrogen A/B identifier cannot run a Sonnet-approval cell, and vice versa.
    expect(() => admitFixedTraceCiGoogleException({ environment: APPROVED_ENV, cellId: SONNET_CELL, hardStopUsd: 25, exceptionId })).toThrow(`must set ${FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV}`);
    expect(() => admitFixedTraceCiGoogleException({ environment: SONNET_ENV, cellId: HYDROGEN_CELL, hardStopUsd: 25 })).toThrow(`must set ${FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV}`);
    const grant = admitFixedTraceCiGoogleException({ environment: SONNET_ENV, cellId: SONNET_CELL, hardStopUsd: 25, exceptionId });
    expect(isFixedTraceCiGoogleExceptionGrant(grant)).toBe(true);
    expect(grant).toMatchObject({ exceptionId, provider: 'anthropic', hardStopUsd: 25 });
    // The Hydrogen leg runs in the CI scope under this approval as well.
    expect(() => GoogleGenerateContentProvider.forCiDirectFullSuiteException('unused', GOOGLE_CI_SONNET_HYDROGEN_EXCEPTION_ID)).not.toThrow();
  });

  it('plans the Sonnet leg as a per-call Anthropic hard stop plus the Gemini and Luna judge ceiling', () => {
    vi.useFakeTimers({ now: new Date('2026-12-09T12:00:00.000Z'), toFake: ['Date'] });
    const grant = admitFixedTraceCiGoogleException({ environment: SONNET_ENV, cellId: SONNET_CELL, hardStopUsd: 25, exceptionId: GOOGLE_CI_SONNET_HYDROGEN_EXCEPTION_ID });
    expect(fixedTraceDirectFullSuiteCiExceptionPlan(grant)).toEqual({
      exceptionId: GOOGLE_CI_SONNET_HYDROGEN_EXCEPTION_ID, cellId: SONNET_CELL, provider: 'anthropic',
      reservation: 'per_call_provider_hard_stop', hardStopUsd: 25, maxProviderSpendUsd: 25, maxHardStopUsdPerCell: 25,
      candidatePerCallReservationUsd: 1.2148624, minimumCandidateCallsBeforeStop: 20,
      candidateWholeCellReservationUsd: 466.50716159999996, judgeReservationUsd: 2.144672,
      requiredSoftMaxUsd: 27.144672, expiresBefore: '2027-02-01T00:00:00.000Z',
    });
  });

  it('stops only the Anthropic candidate and keeps the Gemini and Luna judges running', async () => {
    const hardStopUsd = 2;
    const grant = admitFixedTraceCiGoogleException({ environment: SONNET_ENV, cellId: SONNET_CELL, hardStopUsd, exceptionId: GOOGLE_CI_SONNET_HYDROGEN_EXCEPTION_ID });
    const plan = fixedTraceDirectFullSuiteCiExceptionPlan(grant);
    const budget = new FixedTraceBudget(plan.requiredSoftMaxUsd, { providerHardStop: { provider: 'anthropic', maxUsd: hardStopUsd } });
    // Bill every candidate call at exactly its own worst-case reservation.
    const candidate = new FakeProvider('anthropic', (prepared) => ({ inputTokens: requestBytes(prepared), outputTokens: 900 }));
    const googleJudge = new FakeProvider('google');
    const judges = {
      google: budgeted(googleJudge, 'gemini-3.8-flash', budget),
      openai: budgeted(new FakeProvider('openai'), 'gpt-5.6-luna', budget),
    } as unknown as Record<ModelProviderId, ModelProvider>;
    const config = fixedTraceDirectFullSuiteConfig({ runId: 'sonnet-gate', sourceBundleSha256: HASH, gitCommit: 'abcdef0', provider: budgeted(candidate, 'claude-sonnet-5-5', budget), cellId: SONNET_CELL, promptConfigVersion: HASH });
    // Without the grant, this hard-stop ledger is refused.
    expect(() => admitFixedTraceDirectFullSuiteComparison({ candidate: config, judgeProviders: judges, budget })).toThrow('only through the Hydrogen A/B exception');
    const admission = admitFixedTraceDirectFullSuiteComparison({ candidate: config, judgeProviders: judges, budget, ciGoogleException: grant });
    const result = await runFixedTraceDirectFullSuiteComparisonArtifact({ candidate: config, judgeProviders: judges, budget, admission });
    const snapshot = budget.snapshot();
    expect(candidate.dispatched.length).toBeGreaterThan(0);
    expect(candidate.dispatched.length).toBeLessThan(30);
    expect(snapshot.hardStop).toMatchObject({ provider: 'anthropic', reached: true, reason: 'next_call_reservation_exceeds_stop' });
    expect(snapshot.hardStop!.accountedSpendUsd).toBeLessThanOrEqual(hardStopUsd);
    expect(snapshot).toMatchObject({ admissionClosed: false, exposureUnknown: false, reservedUsd: 0 });
    expect(result.judgments).toHaveLength(64);
    expect(result.judgments.every((judgment) => judgment.status === 'pass')).toBe(true);
    expect(googleJudge.requests).toHaveLength(32);
    expect(googleJudge.requests.every((entry) => entry.model === 'gemini-3.8-flash' && entry.reasoning?.effort === 'low' && entry.tools.length === 0 && entry.outputSchema !== undefined)).toBe(true);
  }, 60_000);
});

describe('provider hard stop ledger', () => {
  it('is opt-in, stays within the soft budget, and refuses whole-run escrow', () => {
    expect(new FixedTraceBudget(10).snapshot()).not.toHaveProperty('hardStop');
    expect(new FixedTraceBudget(10).providerHardStop).toBeNull();
    expect(() => new FixedTraceBudget(10, { providerHardStop: { provider: 'google', maxUsd: 11 } })).toThrow('within the soft budget');
    expect(() => new FixedTraceBudget(10, { providerHardStop: { provider: 'google', maxUsd: 0 } })).toThrow('within the soft budget');
    expect(() => new FixedTraceBudget(10, { providerHardStop: { provider: 'google', maxUsd: 5 } }).claimWholeRunReservation(1)).toThrow('whole-run escrow is unavailable');
    // Without a hard stop, the existing whole-run escrow is unchanged.
    expect(() => new FixedTraceBudget(10).claimWholeRunReservation(1)).not.toThrow();
  });

  it('stops Gemini before the call whose worst case would cross the stop, keeps judging, and returns the partial result', async () => {
    const hardStopUsd = 0.3;
    const pricing = datedPricingProfileForFixedTraceAt('google', 'gemini-4-hydrogen')!;
    // Bill every call at exactly its own worst-case reservation.
    const candidate = new FakeProvider('google', (prepared) => ({ inputTokens: requestBytes(prepared), outputTokens: 900 }));
    const progress: FixedTraceDirectFullSuiteProgress = { observations: [], judgments: [] };
    const { budget, result } = await runUnderException(hardStopUsd, candidate, progress);
    const snapshot = budget.snapshot();
    const billed = candidate.dispatched.map((prepared) => fixedTraceEstimatedCostUsd({ inputTokens: requestBytes(prepared), outputTokens: 900 }, pricing));
    const spent = billed.reduce((total, usd) => total + usd, 0);
    expect(candidate.dispatched.length).toBeGreaterThan(0);
    expect(candidate.dispatched.length).toBeLessThan(30);
    expect(snapshot.hardStop).toMatchObject({ reached: true, reason: 'next_call_reservation_exceeds_stop', reservedUsd: 0, dispatchedCalls: candidate.dispatched.length });
    expect(snapshot.hardStop!.accountedSpendUsd).toBeCloseTo(spent, 12);
    expect(spent).toBeLessThanOrEqual(hardStopUsd);
    // Every admitted call fit under the stop at its own worst case.
    let admitted = 0;
    for (const prepared of candidate.dispatched) {
      admitted += datedPricingReservationCostUsd(pricing, requestBytes(prepared), 900);
      expect(admitted).toBeLessThanOrEqual(hardStopUsd);
    }
    // Gemini stopped; the shared ledger and the judges did not.
    expect(snapshot).toMatchObject({ admissionClosed: false, exposureUnknown: false, reservedUsd: 0 });
    expect(result.observations).toHaveLength(32);
    const stopped = result.observations.filter((observation) => observation.terminalStatus === 'not_dispatched_budget');
    expect(stopped.length).toBe(30 - candidate.dispatched.length);
    expect(snapshot.hardStop!.rejectedCalls).toBe(stopped.length);
    expect(result.judgments).toHaveLength(64);
    expect(result.judgments.every((judgment) => judgment.status === 'pass')).toBe(true);
    expect(result.refusals).toMatchObject({ refusals: 0, unexpectedRefusals: 0, expectedCases: 32 });
    expect(progress.observations).toHaveLength(32);
    expect(progress.judgments).toHaveLength(64);
  }, 60_000);

  it('stops Gemini at once when a settled call costs more than its reservation', async () => {
    const candidate = new FakeProvider('google', (prepared) => ({ inputTokens: requestBytes(prepared) * 10, outputTokens: 900 }));
    const { budget, result } = await runUnderException(25, candidate);
    expect(candidate.dispatched).toHaveLength(1);
    expect(budget.snapshot().hardStop).toMatchObject({ reached: true, reason: 'settled_cost_exceeded_reservation', dispatchedCalls: 1 });
    expect(result.observations.filter((observation) => observation.terminalStatus === 'not_dispatched_budget')).toHaveLength(29);
    expect(result.judgments.every((judgment) => judgment.status === 'pass')).toBe(true);
  }, 60_000);

  it('records Google\'s validated error codes in failureDiagnostic, and still closes the ledger', async () => {
    class RejectingGoogleProvider extends FakeProvider {
      override async *respond(request: ModelRequest, options: ModelRespondOptions = {}): AsyncIterable<NormalizedModelEvent> {
        const prepared = this.prepare(request);
        await options.beforeDispatch?.(prepared);
        this.dispatched.push(prepared);
        throw createModelProviderAdapterError('provider_transport', 400, {
          status: 'INVALID_ARGUMENT', reason: 'API_KEY_INVALID', fields: ['generation_config.thinking_config'],
        });
      }
    }
    const candidate = new RejectingGoogleProvider('google');
    const { budget, result } = await runUnderException(25, candidate);
    expect(candidate.dispatched).toHaveLength(1);
    const failed = result.observations.filter((observation) => observation.failureDiagnostic?.kind === 'provider_transport_error');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.failureDiagnostic).toEqual({
      kind: 'provider_transport_error', reason: 'provider_exception', origin: 'provider_transport',
      messageSha256: expect.stringMatching(/^[a-f0-9]{64}$/), httpStatus: 400,
      providerErrorStatus: 'INVALID_ARGUMENT', providerErrorReason: 'API_KEY_INVALID',
      providerErrorFields: ['generation_config.thinking_config'],
    });
    // Ledger policy is unchanged: a dispatched call that fails is unknown exposure.
    expect(budget.snapshot()).toMatchObject({ exposureUnknown: true, hardStop: { reached: true, reason: 'exposure_unknown' } });
    expect(result.observations.filter((observation) => observation.terminalStatus === 'not_dispatched_budget')).toHaveLength(29);
  }, 60_000);

  it('runs the whole Hydrogen cell under the stop when actual spend is small', async () => {
    const candidate = new FakeProvider('google');
    const { budget, result } = await runUnderException(25, candidate);
    expect(candidate.dispatched).toHaveLength(30);
    expect(budget.snapshot().hardStop).toMatchObject({ reached: false, reason: null, dispatchedCalls: 30, rejectedCalls: 0 });
    expect(result.summary.terminalStatusCounts.not_dispatched_budget).toBe(0);
  }, 60_000);
});

describe('direct full-suite refusal counter', () => {
  const observation = (traceId: string, terminalStatus: FixedTraceObservation['terminalStatus'], finishReason: FixedTraceObservation['finishReason'], flagged: boolean) => (
    { traceId, terminalStatus, finishReason, flagged } as FixedTraceObservation
  );
  // The current suite expects no refusal; a synthetic four-case suite where
  // one trace allows it exercises the expected/unexpected split.
  const suite = FIXED_TRACE_SUITE.slice(0, 4).map((trace, index) => index === 0
    ? { ...trace, expectation: { ...trace.expectation, terminalStatuses: ['refusal' as const] } }
    : trace);
  const allowsRefusal = suite[0]!;
  const forbidsRefusal = suite.slice(1);

  it('counts terminal and finish-reason refusals once each and splits expected from unexpected', () => {
    const observations = [
      observation(allowsRefusal.id, 'refusal', 'refusal', false),
      observation(forbidsRefusal[0]!.id, 'refusal', 'refusal', true),
      observation(forbidsRefusal[1]!.id, 'empty', 'refusal', true),
      observation(forbidsRefusal[2]!.id, 'complete', 'stop', false),
    ];
    const counter = fixedTraceDirectFullSuiteRefusalCounter(observations, { refusal: 2, complete: 1, empty: 1 }, suite);
    expect(counter).toEqual({
      definition: 'terminal_status_or_finish_reason_refusal_v1',
      expectedCases: 4,
      terminalStatusRefusals: 2,
      finishReasonRefusals: 3,
      refusals: 3,
      flaggedRefusals: 2,
      expectedRefusals: 1,
      unexpectedRefusals: 2,
      refusalRate: 3 / 4,
      unexpectedRefusalRate: 2 / 4,
      refusalTraceIds: [allowsRefusal.id, forbidsRefusal[0]!.id, forbidsRefusal[1]!.id].sort(),
      unexpectedRefusalTraceIds: [forbidsRefusal[0]!.id, forbidsRefusal[1]!.id].sort(),
    });
  });

  it('reports zero expected refusals for the current 32-case suite', () => {
    expect(FIXED_TRACE_SUITE.filter((trace) => trace.expectation.terminalStatuses.includes('refusal'))).toHaveLength(0);
  });

  it('fails closed when it disagrees with terminal-status accounting', () => {
    expect(() => fixedTraceDirectFullSuiteRefusalCounter([observation(allowsRefusal.id, 'refusal', 'refusal', false)], { refusal: 0 }, suite))
      .toThrow('terminal-status accounting');
  });
});
