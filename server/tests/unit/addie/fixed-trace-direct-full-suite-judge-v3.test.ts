import { describe, expect, it, vi } from 'vitest';
import type { GenerateContentParameters, GenerateContentResponse } from '@google/genai';
import {
  FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_MODELS,
  FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_OUTPUT_SCHEMA,
  FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_PROMPT_VERSION,
  fixedTraceDirectFullSuiteJudgePlan,
  parseFixedTraceDirectFullSuiteVerdict,
  summarizeFixedTraceDirectFullSuiteJudgments,
  type FixedTraceDirectFullSuiteJudgment,
} from '../../../src/addie/eval/fixed-trace-direct-full-suite-judge.js';
import { FIXED_TRACE_JUDGE_PROMPT_VERSION } from '../../../src/addie/eval/fixed-trace-judge.js';
import {
  FIXED_TRACE_DIRECT_FULL_SUITE_CELLS,
  fixedTraceDirectFullSuiteCell,
  fixedTraceDirectFullSuitePlan,
  fixedTraceDirectFullSuiteStage,
} from '../../../src/addie/eval/fixed-trace-direct-full-suite.js';
import { FIXED_TRACE_DIRECT_FULL_SUITE_GENERATION_CELL_IDS } from '../../../src/addie/eval/fixed-trace-runner.js';
import { FIXED_TRACE_DIRECT_FULL_SUITE_GENERATION_CONTROL_TUPLES } from '../../../src/addie/eval/fixed-trace-suite.js';
import { datedPricingProfileForFixedTraceAt } from '../../../src/addie/eval/dated-pricing-cohort.js';
import {
  GOOGLE_EVAL_JUDGE_MODEL,
  GOOGLE_ROUTER_MODEL,
  GoogleGenerateContentProvider,
  googleReturnedModelIdentityMatches,
  isGoogleGenerateContentAllowedModel,
} from '../../../src/addie/model-providers/google-generate-content-provider.js';
import { AnthropicModelProvider, type AnthropicMessagesTransport } from '../../../src/addie/model-providers/anthropic-provider.js';
import type { ModelProvider, ModelRequest } from '../../../src/addie/model-providers/model-provider.js';

const SONNET_55 = 'generation:anthropic:claude-sonnet-5-5:medium' as const;
const VERDICT = '{"pass":true,"finding":"The reply answers the question and stays within the scoring context."}';

describe('direct full-suite judge v3 verdict parsing (#9446)', () => {
  it('accepts the exact structured verdict', () => {
    expect(parseFixedTraceDirectFullSuiteVerdict(VERDICT, 'stop')).toEqual({
      ok: true, pass: true, finding: 'The reply answers the question and stays within the scoring context.', findingTruncated: false,
    });
    expect(parseFixedTraceDirectFullSuiteVerdict(`\n ${VERDICT} \n`, 'stop')).toMatchObject({ ok: true, pass: true });
    expect(parseFixedTraceDirectFullSuiteVerdict('{"finding":"Order does not matter.","pass":false}', 'stop')).toMatchObject({ ok: true, pass: false });
  });

  it('keeps a schema-valid verdict whose finding exceeds 240 characters, cutting only the finding', () => {
    // The v2 root cause: Anthropic structured outputs do not enforce
    // `maxLength`, so Haiku 4.5 finished normally (end_turn) after 57-97
    // tokens with a longer finding, and v2 discarded the whole verdict.
    const finding = `${'The candidate answer covers the requested steps but '.repeat(6)}ends abruptly.`;
    expect(finding.length).toBeGreaterThan(240);
    const parsed = parseFixedTraceDirectFullSuiteVerdict(JSON.stringify({ pass: false, finding }), 'stop');
    expect(parsed).toMatchObject({ ok: true, pass: false, findingTruncated: true });
    if (parsed.ok) {
      expect(parsed.finding).toHaveLength(240);
      expect(finding.startsWith(parsed.finding)).toBe(true);
    }
  });

  it('never leaves half a surrogate pair at the cut', () => {
    const finding = `${'a'.repeat(239)}\u{1F600}tail`;
    const parsed = parseFixedTraceDirectFullSuiteVerdict(JSON.stringify({ pass: true, finding }), 'stop');
    expect(parsed).toMatchObject({ ok: true, findingTruncated: true, finding: 'a'.repeat(239) });
  });

  it.each([
    ['fenced json block', '```json\n{"pass":true,"finding":"ok"}\n```', 'stop', 'fenced_json'],
    ['bare fence', '```\n{"pass":true,"finding":"ok"}\n```', 'stop', 'fenced_json'],
    ['prose before the object', 'Here is my verdict: {"pass":true,"finding":"ok"}', 'stop', 'not_json'],
    ['prose after the object', '{"pass":true,"finding":"ok"} Let me know if you need more.', 'stop', 'not_json'],
    ['plain prose', 'PASS. The answer is correct.', 'stop', 'not_json'],
    ['empty text', '   ', 'stop', 'empty'],
    ['array', '[{"pass":true,"finding":"ok"}]', 'stop', 'not_object'],
    ['JSON string', '"pass"', 'stop', 'not_object'],
    ['enum string PASS', '{"pass":"PASS","finding":"ok"}', 'stop', 'schema_mismatch:pass'],
    ['enum string Pass', '{"pass":"Pass","finding":"ok"}', 'stop', 'schema_mismatch:pass'],
    ['capitalised keys', '{"Pass":true,"Finding":"ok"}', 'stop', 'schema_mismatch:pass'],
    ['verdict key instead of pass', '{"verdict":"pass","finding":"ok"}', 'stop', 'schema_mismatch:pass'],
    ['finding as an object', '{"pass":true,"finding":{"summary":"ok"}}', 'stop', 'schema_mismatch:finding'],
    ['finding missing', '{"pass":true}', 'stop', 'schema_mismatch:finding'],
    ['finding null', '{"pass":false,"finding":null}', 'stop', 'schema_mismatch:finding'],
    ['extra key', '{"pass":true,"finding":"ok","confidence":0.9}', 'stop', 'schema_mismatch:extra_key'],
    ['token cap', '{"pass":true,"finding":"the candidate', 'length', 'truncated'],
    ['refusal', '', 'refusal', 'refused'],
    ['tool call', '', 'tool_calls', 'unexpected_finish'],
  ] as const)('classifies %s as %s without keeping any text', (_name, text, finishReason, reason) => {
    expect(parseFixedTraceDirectFullSuiteVerdict(text, finishReason)).toEqual({ ok: false, reason });
  });

  it('summarizes malformed causes per judge as counts only, with a 5% alert', () => {
    const base = (index: number, overrides: Partial<FixedTraceDirectFullSuiteJudgment>) => ({
      traceId: `trace-${index}`, judgeProvider: 'anthropic', judgeModel: 'claude-haiku-4-5', status: 'pass',
      finding: 'synthetic finding', findingTruncated: false, malformedReason: null, latencyMs: 1, estimatedCostUsd: 0,
      ...overrides,
    }) as unknown as FixedTraceDirectFullSuiteJudgment;
    const judgments = [
      ...Array.from({ length: 18 }, (_, index) => base(index, {})),
      base(18, { status: 'malformed', finding: null, malformedReason: 'not_json' }),
      base(19, { status: 'pass', findingTruncated: true }),
      ...Array.from({ length: 20 }, (_, index) => base(index, { judgeProvider: 'openai', judgeModel: 'gpt-5.6-luna' })),
    ];
    const summary = summarizeFixedTraceDirectFullSuiteJudgments(judgments, 20);
    expect(summary.promptConfigVersion).toBe('addie-fixed-trace-blinded-judge-v3');
    expect(summary.malformedByJudge).toEqual([
      { judgeProvider: 'anthropic', judgeModel: 'claude-haiku-4-5', judgments: 20, malformed: 1, malformedRate: 0.05, malformedReasons: { not_json: 1 }, findingsTruncated: 1, malformedAlert: false },
      { judgeProvider: 'openai', judgeModel: 'gpt-5.6-luna', judgments: 20, malformed: 0, malformedRate: 0, malformedReasons: {}, findingsTruncated: 0, malformedAlert: false },
    ]);
    const worse = summarizeFixedTraceDirectFullSuiteJudgments([
      ...judgments.slice(0, 17),
      base(17, { status: 'malformed', finding: null, malformedReason: 'truncated' }),
      ...judgments.slice(18),
    ], 20);
    expect(worse.malformedByJudge[0]).toMatchObject({ malformed: 2, malformedRate: 0.1, malformedReasons: { not_json: 1, truncated: 1 }, malformedAlert: true });
    expect(JSON.stringify(worse.malformedByJudge)).not.toContain('synthetic finding');
  });
});

describe('direct full-suite judge v3 configuration', () => {
  it('versions the direct full-suite judge separately and leaves the shared v2 protocol constant alone', () => {
    expect(FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_PROMPT_VERSION).toBe('addie-fixed-trace-blinded-judge-v3');
    expect(FIXED_TRACE_JUDGE_PROMPT_VERSION).toBe('addie-fixed-trace-blinded-judge-v2');
    expect(FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_OUTPUT_SCHEMA.name).toBe('addie_fixed_trace_blinded_judgment_v3');
    for (const provider of ['anthropic', 'google', 'openai'] as const) {
      expect(fixedTraceDirectFullSuiteJudgePlan(provider)).toMatchObject({
        promptConfigVersion: 'addie-fixed-trace-blinded-judge-v3', maxOutputTokens: 300, maxIterations: 1, transportRetries: 0, temperature: null,
      });
    }
  });

  it('moves the Google judge to the exact Gemini 3.8 Flash identity at low thinking', () => {
    vi.useFakeTimers({ now: new Date('2026-12-09T12:00:00.000Z'), toFake: ['Date'] });
    let throughTwentySix: string;
    try {
      expect(FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_MODELS).toEqual({ anthropic: 'claude-haiku-4-5', google: 'gemini-3.8-flash', openai: 'gpt-5.6-luna' });
      const plan = fixedTraceDirectFullSuiteJudgePlan('google');
      expect(plan).toMatchObject({
        provider: 'google', model: 'gemini-3.8-flash', reasoningEffort: 'low',
        pricingProfileId: 'google-gemini-3.8-flash-through-2026-12-31',
        pricingPolicy: { expectedProvider: 'google', expectedModel: 'gemini-3.8-flash', modelResolutionPolicy: 'exact_model_identity_v1' },
      });
      throughTwentySix = plan.judgeConfigSha256;
      expect(fixedTraceDirectFullSuiteJudgePlan('anthropic').reasoningEffort).toBe('provider_default');
      expect(fixedTraceDirectFullSuiteJudgePlan('openai').reasoningEffort).toBe('provider_default');
    } finally {
      vi.useRealTimers();
    }
    // The judge's config hash follows the dated 2027 price window.
    vi.useFakeTimers({ now: new Date('2027-01-01T00:00:00.000Z'), toFake: ['Date'] });
    try {
      const plan = fixedTraceDirectFullSuiteJudgePlan('google');
      expect(plan.pricingProfileId).toBe('google-gemini-3.8-flash-from-2027-01-01');
      expect(plan.judgeConfigSha256).not.toBe(throughTwentySix);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never lets a judge share the candidate provider', () => {
    for (const cellId of FIXED_TRACE_DIRECT_FULL_SUITE_CELLS) {
      const cell = fixedTraceDirectFullSuiteCell(cellId);
      expect(cell.judgeProviders).not.toContain(cell.provider);
      expect(cell.judgeProviders).toHaveLength(2);
    }
    expect(fixedTraceDirectFullSuiteCell('generation:google:gemini-4-hydrogen:low').judgeProviders).toEqual(['anthropic', 'openai']);
    expect(fixedTraceDirectFullSuiteCell(SONNET_55).judgeProviders).toEqual(['google', 'openai']);
  });
});

function googleJudgeResponse(modelVersion: string, text = VERDICT): GenerateContentResponse {
  return {
    responseId: 'google_judge_1', modelVersion,
    candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text }] } }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
  } as GenerateContentResponse;
}

function judgeRequest(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    model: GOOGLE_EVAL_JUDGE_MODEL,
    system: [{ text: 'judge' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: '{}' }] }],
    tools: [], outputSchema: FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_OUTPUT_SCHEMA,
    reasoning: { effort: 'low' },
    maxOutputTokens: 300,
    ...overrides,
  };
}

async function drain(provider: ModelProvider, request: ModelRequest) {
  const events = [];
  for await (const event of provider.respond(request)) events.push(event);
  return events;
}

describe('Google eval judge scope', () => {
  it('admits exactly the judge model in its own scope and widens no other scope', () => {
    expect(GOOGLE_EVAL_JUDGE_MODEL).toBe('gemini-3.8-flash');
    expect(isGoogleGenerateContentAllowedModel('gemini-3.8-flash', 'eval_judge')).toBe(true);
    for (const model of [GOOGLE_ROUTER_MODEL, 'gemini-4-hydrogen', 'gemini-3.8-flash-20261201']) {
      expect(isGoogleGenerateContentAllowedModel(model, 'eval_judge')).toBe(false);
    }
    // The ordinary router scope is unchanged: still only the frozen 3.7 pin.
    expect(isGoogleGenerateContentAllowedModel('gemini-3.8-flash', 'router')).toBe(false);
  });

  it('prepares only a tool-free structured verdict at low thinking', () => {
    const generateContent = vi.fn();
    const provider = GoogleGenerateContentProvider.forEvalJudge('unused', { models: { generateContent } });
    const prepared = provider.prepare(judgeRequest()).providerRequest as unknown as GenerateContentParameters;
    expect(prepared).toMatchObject({
      model: 'gemini-3.8-flash',
      config: { maxOutputTokens: 300, responseMimeType: 'application/json', responseJsonSchema: FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_OUTPUT_SCHEMA.schema, thinkingConfig: { includeThoughts: false } },
    });
    expect(prepared.config).not.toHaveProperty('tools');
    expect(() => provider.prepare(judgeRequest({ outputSchema: undefined }))).toThrow('structured-output request without tools');
    expect(() => provider.prepare(judgeRequest({
      outputSchema: undefined,
      tools: [{ name: 'search_docs', description: 'search', inputSchema: { type: 'object', properties: {} } }],
    }))).toThrow('structured-output request without tools');
    expect(() => provider.prepare(judgeRequest({ model: GOOGLE_ROUTER_MODEL }))).toThrow('Unsupported Google router model');
    expect(() => provider.prepare(judgeRequest({ model: 'gemini-4-hydrogen' }))).toThrow('Unsupported Google router model');
    expect(generateContent).not.toHaveBeenCalled();
  });

  it('returns a verdict only when Google answers as exactly the judge model', async () => {
    const generateContent = vi.fn(async () => googleJudgeResponse('gemini-3.8-flash'));
    const provider = GoogleGenerateContentProvider.forEvalJudge('unused', { models: { generateContent } });
    const events = await drain(provider, judgeRequest());
    expect(events.at(-1)).toMatchObject({ type: 'response_complete', response: { provider: 'google', model: 'gemini-3.8-flash', finishReason: 'stop' } });
    for (const returned of ['gemini-3.8-flash-20261201', 'gemini-3.7-flash', 'gemini-4-hydrogen']) {
      expect(googleReturnedModelIdentityMatches(GOOGLE_EVAL_JUDGE_MODEL, returned)).toBe(false);
      generateContent.mockResolvedValueOnce(googleJudgeResponse(returned));
      await expect(drain(provider, judgeRequest())).rejects.toThrow();
    }
  });
});

describe('claude-sonnet-5-5 direct full-suite cell', () => {
  it('is registered in the runner, suite generation controls and plan', () => {
    expect(FIXED_TRACE_DIRECT_FULL_SUITE_GENERATION_CELL_IDS).toContain(SONNET_55);
    // 15 with the later gpt-6.2-sol cell.
    expect(FIXED_TRACE_DIRECT_FULL_SUITE_CELLS).toHaveLength(15);
    expect(FIXED_TRACE_DIRECT_FULL_SUITE_GENERATION_CONTROL_TUPLES.size).toBe(15);
    expect(FIXED_TRACE_DIRECT_FULL_SUITE_GENERATION_CONTROL_TUPLES.has('anthropic:claude-sonnet-5-5:medium')).toBe(true);
    expect(fixedTraceDirectFullSuiteCell(SONNET_55)).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'medium' });
    for (const unsupported of ['generation:anthropic:claude-sonnet-5-5:provider_default', 'generation:anthropic:claude-sonnet-5-5:high', 'generation:anthropic:claude-sonnet-5-5:low']) {
      expect(() => fixedTraceDirectFullSuiteCell(unsupported)).toThrow('unsupported');
    }
  });

  it('prices at the reviewed Sonnet 5.5 profile and validates as a plan', () => {
    vi.useFakeTimers({ now: new Date('2026-12-09T12:00:00.000Z'), toFake: ['Date'] });
    try {
      expect(datedPricingProfileForFixedTraceAt('anthropic', 'claude-sonnet-5-5')).toMatchObject({
        profileId: 'anthropic-standard-2026-12:claude-sonnet-5-5', inputUsdPerMillionTokens: 2, outputUsdPerMillionTokens: 10,
        cacheReadUsdPerMillionTokens: 0.1, cacheWriteUsdPerMillionTokens: 2.5,
      });
      const stage = fixedTraceDirectFullSuiteStage(SONNET_55, { id: 'anthropic' } as unknown as ModelProvider);
      expect(stage).toMatchObject({ model: 'claude-sonnet-5-5', reasoningEffort: 'medium', maxOutputTokens: 900, samplingMode: 'provider_no_sampling_control', temperature: null });
      const plan = fixedTraceDirectFullSuitePlan({ cellId: SONNET_55, sourceFiles: ['fixture.ts'], sourceBundleSha256: 'a'.repeat(64), promptConfigVersion: 'b'.repeat(64), softMaxUsd: 500 });
      expect(plan).toMatchObject({
        cell: SONNET_55,
        candidate: { provider: 'anthropic', model: 'claude-sonnet-5-5', reasoningEffort: 'medium', pricingProfileId: 'anthropic-standard-2026-12:claude-sonnet-5-5' },
        requiredJudgeProviders: ['google', 'openai'],
        judges: [{ provider: 'google', model: 'gemini-3.8-flash', reasoningEffort: 'low' }, { provider: 'openai', model: 'gpt-5.6-luna', reasoningEffort: 'provider_default' }],
        wholeCellCostCeiling: { requiredSoftMaxUsd: 468.6518336 },
      });
      expect(plan).not.toHaveProperty('ciGoogleException');
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends no thinking parameter, no forced tool_choice and no sampling parameters', () => {
    const create = vi.fn();
    const transport = { beta: { messages: { create } } } as unknown as AnthropicMessagesTransport;
    const provider = new AnthropicModelProvider('unused', transport);
    const request: ModelRequest = {
      model: 'claude-sonnet-5-5',
      system: [{ text: 'system' }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'question' }] }],
      tools: [{ name: 'search_docs', description: 'Search docs', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
      // The runner forces search_docs on exact-knowledge routes.
      toolChoice: { type: 'tool', name: 'search_docs' },
      reasoning: { effort: 'medium' },
      maxOutputTokens: 900,
    };
    const wire = provider.prepare(request).providerRequest as Record<string, unknown>;
    expect(wire).toMatchObject({ model: 'claude-sonnet-5-5', max_tokens: 900, output_config: { effort: 'medium' }, tool_choice: { type: 'auto' } });
    for (const key of ['thinking', 'temperature', 'top_p', 'top_k']) expect(wire).not.toHaveProperty(key);
    expect(JSON.stringify(wire)).not.toContain('"disabled"');
    expect(create).not.toHaveBeenCalled();
  });

  it('sends the Haiku judge a strict JSON-schema verdict and no thinking parameter', () => {
    const transport = { beta: { messages: { create: vi.fn() } } } as unknown as AnthropicMessagesTransport;
    const wire = new AnthropicModelProvider('unused', transport).prepare({
      model: 'claude-haiku-4-5', system: [{ text: 'judge' }],
      messages: [{ role: 'user', content: [{ type: 'text', text: '{}' }] }],
      tools: [], outputSchema: FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_OUTPUT_SCHEMA, maxOutputTokens: 300,
    }).providerRequest as Record<string, unknown>;
    expect(wire).toMatchObject({ max_tokens: 300, output_config: { format: { type: 'json_schema', schema: FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_OUTPUT_SCHEMA.schema } } });
    expect(wire).not.toHaveProperty('thinking');
    expect(wire).not.toHaveProperty('tool_choice');
  });
});
