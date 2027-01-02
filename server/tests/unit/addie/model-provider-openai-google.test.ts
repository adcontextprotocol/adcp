import { describe, expect, it, vi, onTestFinished } from 'vitest';
import type { Response } from 'openai/resources/responses/responses';
import type { GenerateContentResponse } from '@google/genai';
import { collectModelResponse } from '../../../src/addie/model-providers/events.js';
import {
  OPENAI_ROUTER_MODEL,
  OPENAI_DIRECT_FULL_SUITE_MODELS,
  OpenAIResponsesProvider,
  normalizeOpenAIResponse,
  prepareOpenAIResponsesEvaluationRequest,
  type OpenAIResponsesTransport,
} from '../../../src/addie/model-providers/openai-responses-provider.js';
import {
  GOOGLE_DIRECT_FULL_SUITE_MODEL,
  GOOGLE_RESPONSE_MODEL,
  GOOGLE_ROUTER_MODEL,
  GoogleGenerateContentProvider,
  googleReturnedModelIdentityMatches,
  normalizeGoogleResponse,
  prepareGoogleGenerateContentEvaluationRequest,
  type GoogleGenerateContentTransport,
} from '../../../src/addie/model-providers/google-generate-content-provider.js';
import {
  MODEL_PROVIDER_ADAPTER_FAILURE_MESSAGE,
  modelProviderAdapterFailure,
  UnexpectedModelIdentityError,
  UnsupportedModelCapabilityError,
  type ModelRequest,
} from '../../../src/addie/model-providers/model-provider.js';
import * as capabilitiesModule from '../../../src/addie/model-providers/capabilities.js';
import {
  addieMatchedV4RouterWireSurface,
  addieMatchedV4WireSurface,
} from '../../../src/addie/eval/matched-v4-runtime-surface.js';
import {
  executeReadOnlyToolLoop,
  ReadOnlyToolLoopBoundaryError,
} from '../../../src/addie/model-providers/read-only-tool-loop.js';
import { createOfficialDocsReadOnlyToolBoundary } from '../../../src/addie/jobs/official-docs-read-only-tools.js';
import { executeFixedTraceToolLoop } from '../../../src/addie/eval/fixed-trace-tool-loop.js';
import { FIXED_TRACE_SUITE } from '../../../src/addie/eval/fixed-trace-suite.js';
import { BudgetedFixedTraceProvider, FixedTraceBudget, fixedTraceResponsePricingPolicy } from '../../../src/addie/eval/fixed-trace-budget.js';
import { datedPricingProfilesForFixedTrace } from '../../../src/addie/eval/dated-pricing-cohort.js';
import { EVAL_PRICING_TEST_NOW } from '../../helpers/fixed-clock.js';

const { googleGenAIConstructor } = vi.hoisted(() => ({
  googleGenAIConstructor: vi.fn(function FakeGoogleGenAI() {
    return { models: { generateContent: vi.fn() } };
  }),
}));

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  return { ...actual, GoogleGenAI: googleGenAIConstructor };
});

const normalizationWarnings = vi.hoisted(() => vi.fn());
vi.mock('../../../src/logger.js', () => {
  const logger = { warn: normalizationWarnings, info: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => logger };
  return { createLogger: () => logger, logger };
});

function request(model: string, overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    model,
    system: [{ text: 'Route this request.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [],
    maxOutputTokens: 300,
    ...overrides,
  };
}

const allowPureLocalTool = () => ({ allowed: true as const });

function openAIResponse(overrides: Record<string, unknown> = {}): Response {
  return {
    id: 'resp_1',
    model: OPENAI_ROUTER_MODEL,
    status: 'completed',
    incomplete_details: null,
    output: [{
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: '{"action":"ignore","reason":"done"}', annotations: [] }],
    }],
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_tokens_details: { cached_tokens: 2, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 1 },
    },
    ...overrides,
  } as Response;
}

function googleResponse(overrides: Record<string, unknown> = {}): GenerateContentResponse {
  return {
    responseId: 'google_1',
    modelVersion: GOOGLE_ROUTER_MODEL,
    candidates: [{
      finishReason: 'STOP',
      content: { role: 'model', parts: [{ text: '{"action":"ignore","reason":"done"}' }] },
    }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    ...overrides,
  } as GenerateContentResponse;
}

describe('OpenAIResponsesProvider', () => {
  it('keeps the runtime adapter pinned to Luna', () => {
    const provider = new OpenAIResponsesProvider('unused', {} as OpenAIResponsesTransport);
    expect(provider.prepare(request(OPENAI_ROUTER_MODEL)).providerRequest).toMatchObject({ model: OPENAI_ROUTER_MODEL });
    expect(() => provider.prepare(request('gpt-5.6-terra'))).toThrow('Unsupported OpenAI router model');
    expect(() => provider.prepare(request('gpt-6.2-sol'))).toThrow('Unsupported OpenAI router model');
  });

  it('adds gpt-6.2-sol to the direct full-suite pool without dropping gpt-5.6-sol', () => {
    expect(OPENAI_DIRECT_FULL_SUITE_MODELS).toEqual(['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-6.2-sol']);
  });

  it.each(OPENAI_DIRECT_FULL_SUITE_MODELS)('allows only the reviewed exact direct full-suite OpenAI request ID %s', (model) => {
    expect(prepareOpenAIResponsesEvaluationRequest(request(model))).toMatchObject({ model });
  });

  it.each([
    [{ type: 'auto' as const }, 'auto'],
    [{ type: 'required' as const }, 'required'],
    [{ type: 'tool' as const, name: 'search_docs' }, { type: 'function', name: 'search_docs' }],
  ])('translates canonical %o tool choice', (toolChoice, expected) => {
    const provider = new OpenAIResponsesProvider('unused', {} as OpenAIResponsesTransport);
    const prepared = provider.prepare(request(OPENAI_ROUTER_MODEL, {
      tools: [{ name: 'search_docs', description: 'Search.', inputSchema: { type: 'object' } }],
      toolChoice,
    }));

    expect(prepared.providerRequest).toMatchObject({ tool_choice: expected });
  });

  it('builds a frozen, store-free structured-output request', () => {
    const provider = new OpenAIResponsesProvider('unused', {} as OpenAIResponsesTransport);
    const prepared = provider.prepare(request(OPENAI_ROUTER_MODEL, {
      outputSchema: {
        name: 'plan',
        schema: { type: 'object', properties: { action: { type: 'string' } } },
      },
      reasoning: { effort: 'low' },
    }));
    expect(prepared.providerRequest).toEqual({
      model: OPENAI_ROUTER_MODEL,
      instructions: 'Route this request.',
      input: [{ type: 'message', role: 'user', content: 'hello' }],
      max_output_tokens: 300,
      store: false,
      background: false,
      stream: false,
      truncation: 'disabled',
      parallel_tool_calls: false,
      tools: [],
      text: {
        format: {
          type: 'json_schema',
          name: 'plan',
          schema: { type: 'object', properties: { action: { type: 'string' } } },
          strict: true,
        },
      },
      reasoning: { effort: 'low' },
    });
    expect(Object.isFrozen(prepared.providerRequest)).toBe(true);
    expect(Object.isFrozen(prepared.providerRequest.input)).toBe(true);
  });

  it.each(['none', 'low', 'medium', 'high'] as const)(
    'sends the production-reviewed OpenAI reasoning control %s without changing provider-default semantics',
    (effort) => {
      const provider = new OpenAIResponsesProvider('unused', {} as OpenAIResponsesTransport);
      expect(provider.prepare(request(OPENAI_ROUTER_MODEL, { reasoning: { effort } })).providerRequest)
        .toMatchObject({ reasoning: { effort } });
      expect(provider.prepare(request(OPENAI_ROUTER_MODEL, { reasoning: { effort: 'provider_default' } })).providerRequest)
        .not.toHaveProperty('reasoning');
    },
  );

  it.each(['xhigh', 'max'] as const)('rejects unreviewed OpenAI reasoning control %s in runtime and evaluation projections', (effort) => {
    const runtime = new OpenAIResponsesProvider('unused', {} as OpenAIResponsesTransport);
    const evaluationRequest = request(OPENAI_ROUTER_MODEL, { reasoning: { effort } as never });
    expect(() => runtime.prepare(evaluationRequest)).toThrow('reasoning');
    expect(() => prepareOpenAIResponsesEvaluationRequest(evaluationRequest)).toThrow('reasoning');
    expect(prepareOpenAIResponsesEvaluationRequest(request(OPENAI_ROUTER_MODEL, { reasoning: { effort: 'provider_default' } })))
      .not.toHaveProperty('reasoning');
  });

  it('dispatches exactly once with SDK retries disabled', async () => {
    const create = vi.fn().mockResolvedValue(openAIResponse());
    const provider = new OpenAIResponsesProvider('unused', { responses: { create } });
    const beforeDispatch = vi.fn();
    const normalized = await collectModelResponse(
      provider.respond(request(OPENAI_ROUTER_MODEL), { beforeDispatch }),
      'openai',
    );
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][1]).toEqual({ maxRetries: 0, signal: undefined });
    expect(beforeDispatch).toHaveBeenCalledTimes(1);
    expect(normalized.model).toBe(OPENAI_ROUTER_MODEL);
    expect(normalized.finishReason).toBe('stop');
    expect(normalized.usage).toEqual({ inputTokens: 10, outputTokens: 5, reasoningTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 0 });
  });

  it.each([
    'gpt-5.6-luna-attacker-controlled',
    'gpt-5.6-luna-2026-01-01',
    'gpt-5.6-luna-latest',
    'gpt-5.6-terra',
    'anthropic-gpt-5.6-luna',
  ])('rejects the unapproved returned OpenAI model identity %s', async (model) => {
    const provider = new OpenAIResponsesProvider('unused', {
      responses: { create: vi.fn().mockResolvedValue(openAIResponse({ model })) },
    });

    await expect(collectModelResponse(provider.respond(request(OPENAI_ROUTER_MODEL))))
      .rejects.toMatchObject({
        name: 'UnexpectedModelIdentityError',
        provider: 'openai',
        expectedModel: OPENAI_ROUTER_MODEL,
        actualModel: model,
      });
  });

  it.each(OPENAI_DIRECT_FULL_SUITE_MODELS)('requires the same exact returned OpenAI model ID for %s', async (model) => {
    expect(normalizeOpenAIResponse(openAIResponse({ model }))).toMatchObject({ model });
  });

  it.each(['gpt-5.6-luna-latest', 'gpt-5.6-terra-20260901', 'gpt-5.6-sol-preview', 'gpt-6.2-sol-latest'])('rejects an OpenAI request alias %s', (model) => {
    const provider = new OpenAIResponsesProvider('unused', {} as OpenAIResponsesTransport);
    expect(() => provider.prepare(request(model))).toThrow('Unsupported OpenAI router model');
  });

  it.each([
    { model: '', label: 'empty' },
    { model: undefined, label: 'missing' },
  ])('rejects a $label returned OpenAI model identity', async ({ model }) => {
    const provider = new OpenAIResponsesProvider('unused', {
      responses: { create: vi.fn().mockResolvedValue(openAIResponse({ model })) },
    });

    await expect(collectModelResponse(provider.respond(request(OPENAI_ROUTER_MODEL))))
      .rejects.toThrow(`Malformed OpenAI response model`);
  });

  it('projects custom tools and stateless function-call continuation exactly', () => {
    const provider = new OpenAIResponsesProvider('unused', {} as OpenAIResponsesTransport);
    const prepared = provider.prepare(request(OPENAI_ROUTER_MODEL, {
      tools: [{
        name: 'search_docs',
        description: 'Search official docs.',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
          additionalProperties: false,
        },
      }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Find the task model.' }] },
        { role: 'assistant', content: [{
          type: 'tool_call',
          id: 'call_1',
          name: 'search_docs',
          input: { query: 'task model' },
        }] },
        { role: 'user', content: [{
          type: 'tool_result',
          toolCallId: 'call_1',
          toolName: 'search_docs',
          content: 'The protocol is task based.',
        }] },
      ],
    }));

    expect(prepared.providerRequest).toMatchObject({
      input: [
        { type: 'message', role: 'user', content: 'Find the task model.' },
        { type: 'function_call', call_id: 'call_1', name: 'search_docs', arguments: '{"query":"task model"}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'The protocol is task based.' },
      ],
      tools: [{
        type: 'function',
        name: 'search_docs',
        description: 'Search official docs.',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
          additionalProperties: false,
        },
        strict: false,
      }],
      parallel_tool_calls: false,
    });
  });

  it('marks failed tool results explicitly in Responses continuation output', () => {
    const provider = new OpenAIResponsesProvider('unused', {} as OpenAIResponsesTransport);
    const prepared = provider.prepare(request(OPENAI_ROUTER_MODEL, {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Find the task model.' }] },
        { role: 'assistant', content: [{
          type: 'tool_call', id: 'call_1', name: 'search_docs', input: { query: 'task model' },
        }] },
        { role: 'user', content: [{
          type: 'tool_result', toolCallId: 'call_1', toolName: 'search_docs', content: '', isError: true,
        }] },
      ],
    }));

    expect(prepared.providerRequest.input).toEqual([
      { type: 'message', role: 'user', content: 'Find the task model.' },
      { type: 'function_call', call_id: 'call_1', name: 'search_docs', arguments: '{"query":"task model"}' },
      { type: 'function_call_output', call_id: 'call_1', output: '[Tool execution error]\nNo error details provided.' },
    ]);
  });

  it('normalizes and emits function calls through the shared event boundary', async () => {
    const create = vi.fn().mockResolvedValue(openAIResponse({
      output: [{
        id: 'fc_1',
        type: 'function_call',
        call_id: 'call_1',
        name: 'search_docs',
        arguments: '{"query":"task model"}',
        status: 'completed',
      }],
    }));
    const provider = new OpenAIResponsesProvider('unused', { responses: { create } });
    const normalized = await collectModelResponse(provider.respond(request(OPENAI_ROUTER_MODEL, {
      tools: [{ name: 'search_docs', description: 'Search.', inputSchema: { type: 'object' } }],
    })), 'openai');

    expect(normalized).toMatchObject({
      finishReason: 'tool_calls',
      content: [{
        type: 'tool_call',
        id: 'call_1',
        name: 'search_docs',
        input: { query: 'task model' },
      }],
    });
  });

  it('round-trips function results through the normalized fixed-trace loop', async () => {
    const create = vi.fn()
      .mockResolvedValueOnce(openAIResponse({
        id: 'resp_tool',
        output: [{
          id: 'fc_1',
          type: 'function_call',
          call_id: 'call_1',
          name: 'search_docs',
          arguments: '{"query":"task model"}',
          status: 'completed',
        }],
      }))
      .mockResolvedValueOnce(openAIResponse({
        id: 'resp_final',
        output: [{
          id: 'msg_final',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'The protocol uses task-based interactions.', annotations: [] }],
        }],
      }));
    const provider = new OpenAIResponsesProvider('unused', { responses: { create } });
    const trace = FIXED_TRACE_SUITE.find((candidate) => candidate.id === 'knowledge-task-model')!;
    const definitions = trace.toolFixtures.map((fixture) => ({
      name: fixture.name,
      description: `Synthetic ${fixture.name}.`,
      replaySafety: 'pure_local' as const,
      input_schema: fixture.name === 'search_docs'
        ? {
            type: 'object' as const,
            properties: { query: { type: 'string' } },
            required: ['query'],
            additionalProperties: false,
          }
        : {
            type: 'object' as const,
            properties: { doc_id: { type: 'string' } },
            required: ['doc_id'],
            additionalProperties: false,
          },
    }));

    const result = await executeFixedTraceToolLoop(
      provider,
      request(OPENAI_ROUTER_MODEL),
      trace,
      definitions,
      { maxIterations: 3 },
    );

    expect(result).toMatchObject({
      iterations: 2,
      text: 'The protocol uses task-based interactions.',
      usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 4, cacheWriteTokens: 0 },
      tools: [{ name: 'search_docs', simulated: true, policyDisposition: 'allowed' }],
    });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0]).toMatchObject({
      input: expect.arrayContaining([
        { type: 'function_call', call_id: 'call_1', name: 'search_docs', arguments: '{"query":"task model"}' },
        {
          type: 'function_call_output',
          call_id: 'call_1',
          output: expect.stringContaining('Official docs: A buyer agent calls a defined task on a seller agent'),
        },
      ]),
    });
  });

  it('fails closed when streaming transport is requested', async () => {
    const provider = new OpenAIResponsesProvider('unused', {} as OpenAIResponsesTransport);
    await expect(collectModelResponse(
      provider.respond(request(OPENAI_ROUTER_MODEL), { stream: true }),
    )).rejects.toBeInstanceOf(UnsupportedModelCapabilityError);
  });

  it('rejects a non-dated returned Google model suffix', async () => {
    const transport: GoogleGenerateContentTransport = {
      models: { generateContent: vi.fn().mockResolvedValue(googleResponse({
        modelVersion: 'gemini-3.7-flash-preview',
      })) },
    };
    const provider = new GoogleGenerateContentProvider('unused', transport);
    await expect(collectModelResponse(provider.respond(request(GOOGLE_ROUTER_MODEL))))
      .rejects.toBeInstanceOf(UnexpectedModelIdentityError);
  });

  it('keeps the ordinary evaluator/replay adapter pinned to Gemini 3.7 Flash', () => {
    const provider = new GoogleGenerateContentProvider('unused', {} as GoogleGenerateContentTransport);
    expect(provider.prepare(request(GOOGLE_ROUTER_MODEL)).providerRequest).toMatchObject({ model: GOOGLE_ROUTER_MODEL });
    expect(() => provider.prepare(request(GOOGLE_DIRECT_FULL_SUITE_MODEL))).toThrow('Unsupported Google router model');
  });

  it.each([false, true])('production requests gemini-3.8-flash directly and accepts it back exactly (stream=%s)', async stream => {
    const response = googleResponse({ modelVersion: 'gemini-3.8-flash' });
    const generateContent = vi.fn().mockResolvedValue(response);
    const transport: GoogleGenerateContentTransport = { models: {
      generateContent,
      generateContentStream: async () => (async function* () { yield response; })(),
    } };
    const production = GoogleGenerateContentProvider.forProductionResponses('unused', transport);
    expect(GOOGLE_RESPONSE_MODEL).toBe('gemini-3.8-flash');
    expect(production.prepare(request(GOOGLE_RESPONSE_MODEL)).providerRequest)
      .toMatchObject({ model: GOOGLE_RESPONSE_MODEL });
    await expect(collectModelResponse(production.respond(request(GOOGLE_RESPONSE_MODEL), { stream })))
      .resolves.toMatchObject({ provider: 'google', model: 'gemini-3.8-flash' });
    // Production no longer requests the retired 3.7 identity, so the old
    // redirect-acceptance path is gone with it.
    expect(() => production.prepare(request(GOOGLE_ROUTER_MODEL))).toThrow('Unsupported Google router model');
    const frozen = new GoogleGenerateContentProvider('unused', transport);
    expect(() => frozen.prepare(request(GOOGLE_RESPONSE_MODEL))).toThrow('Unsupported Google router model');
    await expect(collectModelResponse(frozen.respond(request(GOOGLE_ROUTER_MODEL), { stream })))
      .rejects.toBeInstanceOf(UnexpectedModelIdentityError);
    expect(googleReturnedModelIdentityMatches(GOOGLE_ROUTER_MODEL, 'gemini-3.8-flash')).toBe(false);
    expect(googleReturnedModelIdentityMatches(GOOGLE_RESPONSE_MODEL, 'gemini-3.8-flash')).toBe(true);
  });

  it.each(['gemini-3.7-flash', 'gemini-3.7-flash-20260801', 'gemini-3.8-pro', 'gemini-3.8-flash-20260801', 'gemini-3.9-flash'])(
    'rejects an unreviewed production returned identity %s',
    async modelVersion => {
      const provider = GoogleGenerateContentProvider.forProductionResponses('unused', { models: {
        generateContent: vi.fn().mockResolvedValue(googleResponse({ modelVersion })),
      } });
      await expect(collectModelResponse(provider.respond(request(GOOGLE_RESPONSE_MODEL))))
        .rejects.toBeInstanceOf(UnexpectedModelIdentityError);
    },
  );

  it('allows Gemini 3.8 Flash only in the direct full-suite adapter scope', () => {
    expect(prepareGoogleGenerateContentEvaluationRequest(request(GOOGLE_DIRECT_FULL_SUITE_MODEL)))
      .toMatchObject({ model: GOOGLE_DIRECT_FULL_SUITE_MODEL });
  });

  it.each([
    GOOGLE_ROUTER_MODEL,
    'gemini-3.7-flash-20260801',
    'gemini-3.8-flash-20260801',
    'gemini-3.8-pro',
  ])('rejects non-exact, cross-family, and dated Google 3.8 returned identities: %s', async (model) => {
    expect(googleReturnedModelIdentityMatches(GOOGLE_DIRECT_FULL_SUITE_MODEL, model)).toBe(false);
  });

  it('accepts only the existing reviewed Google 3.7 dated revision', async () => {
    const provider = new GoogleGenerateContentProvider('unused', {
      models: { generateContent: vi.fn().mockResolvedValue(googleResponse({ modelVersion: 'gemini-3.7-flash-20260801' })) },
    });
    await expect(collectModelResponse(provider.respond(request(GOOGLE_ROUTER_MODEL))))
      .resolves.toMatchObject({ model: 'gemini-3.7-flash-20260801' });
  });

  it.each(['gemini-3.8-flash-20260801', 'gemini-3.7-flash-20260801', 'gemini-3.8-pro'])('rejects unreviewed Google request ID %s', (model) => {
    const provider = new GoogleGenerateContentProvider('unused', {} as GoogleGenerateContentTransport);
    expect(() => provider.prepare(request(model))).toThrow('Unsupported Google router model');
  });

  it('omits unavailable optional cache usage fields', () => {
    const withoutEither = normalizeOpenAIResponse(openAIResponse({
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        input_tokens_details: {},
        output_tokens_details: { reasoning_tokens: 1 },
      },
    }));
    const withoutWrite = normalizeOpenAIResponse(openAIResponse({
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        input_tokens_details: { cached_tokens: 2 },
        output_tokens_details: { reasoning_tokens: 1 },
      },
    }));
    const withoutRead = normalizeOpenAIResponse(openAIResponse({
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        input_tokens_details: { cache_write_tokens: 3 },
        output_tokens_details: { reasoning_tokens: 1 },
      },
    }));
    expect(withoutEither.usage).toEqual({ inputTokens: 10, outputTokens: 5, reasoningTokens: 1 });
    expect(withoutWrite.usage).toEqual({ inputTokens: 10, outputTokens: 5, reasoningTokens: 1, cacheReadTokens: 2 });
    expect(withoutRead.usage).toEqual({ inputTokens: 10, outputTokens: 5, reasoningTokens: 1, cacheWriteTokens: 3 });
  });

  it('fails closed on unsupported models, provider tools, cache hints, and unsupported input', () => {
    const provider = new OpenAIResponsesProvider('unused', {} as OpenAIResponsesTransport);
    expect(() => provider.prepare(request('gpt-other'))).toThrow('Unsupported OpenAI router model');
    expect(() => provider.prepare(request(OPENAI_ROUTER_MODEL, { providerTools: [{ type: 'web_search' }] }))).toThrow('providerWebSearch');
    expect(() => provider.prepare(request(OPENAI_ROUTER_MODEL, { system: [{ text: 'x', cacheHint: 'ephemeral' }] }))).toThrow('cache hints');
    expect(() => provider.prepare(request(OPENAI_ROUTER_MODEL, { messages: [{ role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'x' }] }] }))).toThrow();
    expect(() => provider.prepare(request(OPENAI_ROUTER_MODEL, { messages: [{ role: 'user', content: [{ type: 'tool_call', id: 'x', name: 'x', input: {} }] }] }))).toThrow('does not support tool_call');
    expect(() => provider.prepare(request(OPENAI_ROUTER_MODEL, { messages: [{ role: 'user', content: [] }] }))).toThrow('non-empty');
  });

  it('rejects incomplete, unexpected, and malformed responses', () => {
    expect(() => normalizeOpenAIResponse(openAIResponse({ status: 'queued' }))).toThrow('Nonterminal');
    expect(() => normalizeOpenAIResponse(openAIResponse({ output: [{ type: 'function_call' }] }))).toThrow('Malformed');
    expect(() => normalizeOpenAIResponse(openAIResponse({
      output: [{
        type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search_docs',
        arguments: 'not-json', status: 'completed',
      }],
    }))).toThrow('arguments');
    expect(() => normalizeOpenAIResponse(openAIResponse({
      output: [{
        type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search_docs',
        arguments: '[]', status: 'completed',
      }],
    }))).toThrow('arguments');
    expect(() => normalizeOpenAIResponse(openAIResponse({
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [{
        type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search_docs',
        arguments: '{}', status: 'completed',
      }],
    }))).toThrow('before function calls were terminal');
    expect(() => normalizeOpenAIResponse(openAIResponse({ usage: undefined }))).toThrow('usage');
    expect(normalizeOpenAIResponse(openAIResponse({
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'incomplete', content: [] }],
    })).finishReason).toBe('length');
    expect(normalizeOpenAIResponse(openAIResponse({
      status: 'incomplete',
      incomplete_details: { reason: 'content_filter' },
      output: [],
    })).finishReason).toBe('refusal');
  });
});

/* Guards for tp-jyw.6. A cached OpenAI tool projection is valid only for a tool
 * proven deep-frozen, data-only, proxy-free JSON (isDeepFrozenJsonData in
 * model-providers/capabilities.ts). Every other input keeps today's uncached
 * projection, so its wire request reflects the input's current state. */

/** Test fixture freezer: freezes every own data property (symbols included)
 * through descriptors, so fixture getters are never invoked. */
function deepFrozenFixture<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value;
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && 'value' in descriptor) deepFrozenFixture(descriptor.value);
  }
  return Object.freeze(value);
}

type ToolDefinition = ModelRequest['tools'][number];

function searchToolDefinition(name = 'search_docs'): ToolDefinition {
  return {
    name,
    description: `Search fixture for ${name}.`,
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Query text.' } },
      required: ['query'],
      additionalProperties: false,
    },
  };
}

/** A frozen tool shell and frozen inputSchema shell over MUTABLE `properties`. */
function shallowFrozenToolOverMutableProperties(): {
  tool: ToolDefinition;
  properties: Record<string, Record<string, unknown>>;
} {
  const properties: Record<string, Record<string, unknown>> = {
    query: { type: 'string', description: 'Query text.' },
  };
  const tool = Object.freeze({
    name: 'search_docs',
    description: 'Search fixture for search_docs.',
    inputSchema: Object.freeze({
      type: 'object',
      properties,
      additionalProperties: false,
    }),
  }) as unknown as ToolDefinition;
  return { tool, properties };
}

/** A deep-frozen tool whose nested description is a (frozen) getter. */
function frozenToolWithGetter(read: () => string): ToolDefinition {
  const query = { type: 'string' } as Record<string, unknown>;
  Object.defineProperty(query, 'description', { enumerable: true, get: read });
  return deepFrozenFixture({
    name: 'search_docs',
    description: 'Search fixture for search_docs.',
    inputSchema: { type: 'object', properties: { query }, additionalProperties: false },
  }) as unknown as ToolDefinition;
}

const openAIProjections = {
  runtime: (tools: readonly ToolDefinition[]) => new OpenAIResponsesProvider(
    'unused',
    {} as OpenAIResponsesTransport,
  ).prepare(request(OPENAI_ROUTER_MODEL, { tools: tools as ToolDefinition[] })).providerRequest,
  evaluation: (tools: readonly ToolDefinition[]) => prepareOpenAIResponsesEvaluationRequest(
    request(OPENAI_ROUTER_MODEL, { tools: tools as ToolDefinition[] }),
  ),
} as const;

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('Expected the projection to throw');
}

function wireParameters(providerRequest: Readonly<Record<string, unknown>>): unknown {
  return (providerRequest.tools as Array<{ parameters: unknown }>)[0].parameters;
}

describe.each(Object.entries(openAIProjections))('OpenAI %s tool projection reuse', (_label, project) => {
  it('reflects a nested mutation under a frozen tool shell and frozen schema shell', () => {
    const { tool, properties } = shallowFrozenToolOverMutableProperties();
    const first = project([tool]);
    expect(wireParameters(first)).toEqual({
      type: 'object',
      properties: { query: { type: 'string', description: 'Query text.' } },
      additionalProperties: false,
    });

    properties.query.description = 'Mutated query text.';
    properties.limit = { type: 'integer' };
    const second = project([tool]);

    expect(wireParameters(second)).toEqual({
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Mutated query text.' },
        limit: { type: 'integer' },
      },
      additionalProperties: false,
    });
    // The earlier wire request is an immutable snapshot of the earlier state.
    expect(wireParameters(first)).toEqual({
      type: 'object',
      properties: { query: { type: 'string', description: 'Query text.' } },
      additionalProperties: false,
    });
  });

  it('re-reads a frozen getter on every projection instead of caching its value', () => {
    let description = 'First description.';
    const tool = frozenToolWithGetter(() => description);
    expect(wireParameters(project([tool]))).toEqual({
      type: 'object',
      properties: { query: { type: 'string', description: 'First description.' } },
      additionalProperties: false,
    });
    description = 'Second description.';
    expect(wireParameters(project([tool]))).toEqual({
      type: 'object',
      properties: { query: { type: 'string', description: 'Second description.' } },
      additionalProperties: false,
    });
  });

  it('throws the same DataCloneError for a proxied schema, even after its target was projected', () => {
    const target = deepFrozenFixture(searchToolDefinition().inputSchema);
    // Warm any projection state with the proxy's deep-frozen target first.
    project([deepFrozenFixture({ ...searchToolDefinition(), inputSchema: target })]);
    const proxied = Object.freeze({
      ...searchToolDefinition(),
      inputSchema: new Proxy(target, {}),
    }) as ToolDefinition;

    for (let attempt = 0; attempt < 2; attempt++) {
      const error = thrownBy(() => project([proxied]));
      expect(error).toBeInstanceOf(DOMException);
      expect(error).toMatchObject({ name: 'DataCloneError', message: '#<Object> could not be cloned.' });
    }
  });

  it('serializes verified-frozen tools exactly like unfrozen copies, alone and mixed', () => {
    const surface = addieMatchedV4WireSurface('broad', 'openai').tools;
    const verified = surface.slice(0, 12);
    const unfrozen = structuredClone(verified) as ToolDefinition[];
    expect(Object.isFrozen(unfrozen[0])).toBe(false);

    expect(JSON.stringify(project(verified))).toBe(JSON.stringify(project(unfrozen)));
    // Repeating the verified projection must not drift from the uncached bytes.
    expect(JSON.stringify(project(verified))).toBe(JSON.stringify(project(unfrozen)));

    const mixed = [verified[0], unfrozen[1], verified[2]];
    expect(JSON.stringify(project(mixed))).toBe(JSON.stringify(project(unfrozen.slice(0, 3))));
    expect(JSON.stringify(project(Object.freeze([])))).toBe(JSON.stringify(project([])));
    expect(JSON.stringify(project(surface))).toBe(JSON.stringify(project(structuredClone(surface) as ToolDefinition[])));
  });

  it('shares one frozen projection per verified tool across prepares', () => {
    const verified = addieMatchedV4WireSurface('clean', 'openai').tools;
    expect(verified.length).toBeGreaterThan(1);
    const first = project(verified).tools as readonly object[];
    const second = project(verified).tools as readonly object[];

    expect(first).toHaveLength(verified.length);
    expect(second).toHaveLength(verified.length);
    for (const [index, projected] of first.entries()) {
      expect(second[index]).toBe(projected);
      expect(Object.isFrozen(projected)).toBe(true);
      expect(Object.isFrozen((projected as { parameters: object }).parameters)).toBe(true);
    }
  });
});

const capabilitiesExports = capabilitiesModule as unknown as Record<string, unknown>;

/** The exported predicate under test; asserts its presence so a missing export
 * fails as an assertion. */
function isDeepFrozenJsonData(value: unknown): boolean {
  expect(
    capabilitiesExports.isDeepFrozenJsonData,
    'model-providers/capabilities.ts must export isDeepFrozenJsonData',
  ).toBeTypeOf('function');
  return (capabilitiesExports.isDeepFrozenJsonData as (candidate: unknown) => boolean)(value);
}

function frozenChain(depth: number): unknown {
  let node: unknown = 'leaf';
  for (let level = 0; level < depth; level++) node = Object.freeze({ child: node });
  return node;
}

describe('isDeepFrozenJsonData', () => {
  it('accepts the frozen fixed-trace suite and every matched-v4 wire-surface tool', () => {
    expect(isDeepFrozenJsonData(FIXED_TRACE_SUITE)).toBe(true);
    for (const trace of FIXED_TRACE_SUITE) expect(isDeepFrozenJsonData(trace)).toBe(true);
    for (const provider of ['anthropic', 'openai', 'google'] as const) {
      for (const surface of ['broad', 'clean'] as const) {
        const tools = addieMatchedV4WireSurface(surface, provider).tools;
        expect(tools.length).toBeGreaterThan(0);
        expect(isDeepFrozenJsonData(tools)).toBe(true);
        for (const tool of tools) expect(isDeepFrozenJsonData(tool)).toBe(true);
      }
      expect(isDeepFrozenJsonData(addieMatchedV4RouterWireSurface(provider).tools)).toBe(true);
    }
  });

  it('accepts JSON primitives, null-prototype records and shared (acyclic) frozen subtrees', () => {
    for (const primitive of [null, 'text', 0, -1.5, true, false]) {
      expect(isDeepFrozenJsonData(primitive)).toBe(true);
    }
    const record = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1, b: ['x'] });
    expect(isDeepFrozenJsonData(deepFrozenFixture(record))).toBe(true);
    const shared = deepFrozenFixture({ type: 'string' });
    expect(isDeepFrozenJsonData(Object.freeze({ left: shared, right: shared, list: Object.freeze([shared, shared]) })))
      .toBe(true);
    expect(isDeepFrozenJsonData(frozenChain(90))).toBe(true);
    expect(isDeepFrozenJsonData(Object.freeze(Array.from({ length: 10_000 }, (_, index) => index)))).toBe(true);
  });

  it('rejects shallow-frozen shells, including a frozen request shell over a mutable message', () => {
    expect(isDeepFrozenJsonData({ type: 'object' })).toBe(false);
    expect(isDeepFrozenJsonData(Object.freeze({ properties: { query: { type: 'string' } } }))).toBe(false);
    expect(isDeepFrozenJsonData(shallowFrozenToolOverMutableProperties().tool)).toBe(false);
    expect(isDeepFrozenJsonData(Object.freeze([{ mutable: true }]))).toBe(false);

    const message = { role: 'user', content: [{ type: 'text', text: 'hello' }] };
    const requestShell = Object.freeze({
      ...request(OPENAI_ROUTER_MODEL),
      system: deepFrozenFixture([{ text: 'Route this request.' }]),
      tools: Object.freeze([]),
      messages: Object.freeze([message]),
    });
    expect(isDeepFrozenJsonData(requestShell)).toBe(false);
    expect(isDeepFrozenJsonData(deepFrozenFixture(structuredClone(requestShell)))).toBe(true);
  });

  it('rejects accessors without invoking them', () => {
    let reads = 0;
    const withGetter = frozenToolWithGetter(() => {
      reads++;
      return 'Getter description.';
    });
    expect(isDeepFrozenJsonData(withGetter)).toBe(false);
    expect(reads).toBe(0);
  });

  it('rejects proxies without invoking any trap', () => {
    let trapCalls = 0;
    const handler = new Proxy({}, {
      get: () => {
        trapCalls++;
        return undefined;
      },
    });
    const target = deepFrozenFixture({ type: 'object', properties: { query: { type: 'string' } } });
    expect(isDeepFrozenJsonData(new Proxy(target, handler))).toBe(false);
    expect(isDeepFrozenJsonData(Object.freeze({ inputSchema: new Proxy(target, handler) }))).toBe(false);
    expect(trapCalls).toBe(0);
  });

  it('rejects sparse arrays, extra array properties, undefined, non-finite numbers and non-JSON values', () => {
    const sparse = new Array<unknown>(3);
    sparse[0] = 'a';
    sparse[2] = 'c';
    expect(isDeepFrozenJsonData(Object.freeze(sparse))).toBe(false);
    const extra = Object.assign(['a'], { extra: 'b' });
    expect(isDeepFrozenJsonData(Object.freeze(extra))).toBe(false);
    for (const value of [undefined, Number.NaN, Number.POSITIVE_INFINITY, 1n, Symbol('s'), () => 'f']) {
      expect(isDeepFrozenJsonData(value)).toBe(false);
      expect(isDeepFrozenJsonData(Object.freeze({ value }))).toBe(false);
      expect(isDeepFrozenJsonData(Object.freeze([value]))).toBe(false);
    }
  });

  it('rejects symbol keys, non-enumerable properties and non-plain prototypes', () => {
    expect(isDeepFrozenJsonData(Object.freeze({ [Symbol('key')]: 'value', a: 1 }))).toBe(false);
    const hidden = { a: 1 };
    Object.defineProperty(hidden, 'b', { value: 2, enumerable: false });
    expect(isDeepFrozenJsonData(Object.freeze(hidden))).toBe(false);
    class Schema { type = 'object'; }
    for (const value of [new Date(0), /x/u, new Map(), new Set(), new Schema(), new Uint8Array(0)]) {
      expect(isDeepFrozenJsonData(Object.freeze(value))).toBe(false);
    }
  });

  it('returns false for cycles and over-limit inputs instead of throwing', () => {
    const left: Record<string, unknown> = {};
    const right: Record<string, unknown> = { left };
    left.right = right;
    Object.freeze(left);
    Object.freeze(right);
    expect(isDeepFrozenJsonData(left)).toBe(false);
    expect(isDeepFrozenJsonData(left)).toBe(false);
    expect(isDeepFrozenJsonData(Object.freeze({ wrapped: right }))).toBe(false);

    expect(() => isDeepFrozenJsonData(frozenChain(150))).not.toThrow();
    expect(isDeepFrozenJsonData(frozenChain(150))).toBe(false);
    expect(isDeepFrozenJsonData(frozenChain(5_000))).toBe(false);
    expect(isDeepFrozenJsonData(Object.freeze(Array.from({ length: 25_000 }, (_, index) => index)))).toBe(false);
  });

  it('never memoizes a partial or failed verification', () => {
    const shared = deepFrozenFixture({ type: 'string' });
    const mutableSibling = { type: 'integer' };
    const parentWithMutableSibling = Object.freeze({ shared, sibling: mutableSibling });
    expect(isDeepFrozenJsonData(shared)).toBe(true);
    expect(isDeepFrozenJsonData(parentWithMutableSibling)).toBe(false);

    const child = { type: 'string' };
    const parent = Object.freeze({ child });
    expect(isDeepFrozenJsonData(parent)).toBe(false);
    Object.freeze(child);
    expect(isDeepFrozenJsonData(parent)).toBe(true);
    expect(isDeepFrozenJsonData(parentWithMutableSibling)).toBe(false);
  });
});

describe('GoogleGenerateContentProvider', () => {
  it('preserves image and PDF bytes in user input and named multimodal tool results', () => {
    const provider = new GoogleGenerateContentProvider('unused', {} as GoogleGenerateContentTransport);
    const signedParts = [{ functionCall: { id: 'call-file', name: 'read_slack_file', args: {} }, thoughtSignature: 'opaque' }];
    const issued = normalizeGoogleResponse(googleResponse({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: signedParts } }] }));
    const prepared = provider.prepare(request(GOOGLE_ROUTER_MODEL, { messages: [{ role: 'user', content: [
      { type: 'image', mediaType: 'image/png', data: 'cG5n' },
      { type: 'document', mediaType: 'application/pdf', data: 'cGRm' },
    ] }, { role: 'assistant', content: issued.content }, { role: 'user', content: [
      { type: 'tool_result', toolCallId: 'call-file', toolName: 'read_slack_file', content: [
        { type: 'text', text: 'Attached diagram.' },
        { type: 'image', mediaType: 'image/png', data: 'cG5n' },
        { type: 'document', mediaType: 'application/pdf', data: 'cGRm' },
      ] },
    ] }] }));
    expect(prepared.providerRequest.contents).toEqual([{ role: 'user', parts: [
      { inlineData: { mimeType: 'image/png', data: 'cG5n' } },
      { inlineData: { mimeType: 'application/pdf', data: 'cGRm' } },
    ] }, { role: 'model', parts: signedParts }, { role: 'user', parts: [
      { functionResponse: { id: 'call-file', name: 'read_slack_file', response: {
        output: 'Attached diagram.', media: [{ $ref: 'tool-result-1.png' }, { $ref: 'tool-result-2.pdf' }],
      }, parts: [
        { inlineData: { mimeType: 'image/png', data: 'cG5n', displayName: 'tool-result-1.png' } },
        { inlineData: { mimeType: 'application/pdf', data: 'cGRm', displayName: 'tool-result-2.pdf' } },
      ] } },
    ] }]);
  });

  it.each([
    [{ type: 'auto' as const }, 'VALIDATED', ['search_docs', 'get_doc']],
    [{ type: 'required' as const }, 'ANY', ['search_docs', 'get_doc']],
    [{ type: 'tool' as const, name: 'search_docs' }, 'ANY', ['search_docs']],
  ])('translates canonical %o tool choice', (toolChoice, mode, allowedFunctionNames) => {
    const provider = new GoogleGenerateContentProvider('unused', {} as GoogleGenerateContentTransport);
    const prepared = provider.prepare(request(GOOGLE_ROUTER_MODEL, {
      tools: [
        { name: 'search_docs', description: 'Search.', inputSchema: { type: 'object' } },
        { name: 'get_doc', description: 'Read.', inputSchema: { type: 'object' } },
      ],
      toolChoice,
    }));

    expect(prepared.providerRequest).toMatchObject({
      config: { toolConfig: { functionCallingConfig: { mode, allowedFunctionNames } } },
    });
  });

  it('disables SDK retries in the default transport', () => {
    googleGenAIConstructor.mockClear();
    new GoogleGenerateContentProvider('test-key');
    expect(googleGenAIConstructor).toHaveBeenCalledWith({
      apiKey: 'test-key',
      httpOptions: { retryOptions: { attempts: 1 } },
    });
  });

  it('fails before dispatch when an injected transport has no streaming implementation', async () => {
    const generateContent = vi.fn();
    const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent } });
    await expect(collectModelResponse(
      provider.respond(request(GOOGLE_ROUTER_MODEL), { stream: true }),
    )).rejects.toThrow('does not support streaming');
    expect(generateContent).not.toHaveBeenCalled();
  });

  it('builds the exact frozen generateContent request', () => {
    const provider = new GoogleGenerateContentProvider('unused', {} as GoogleGenerateContentTransport);
    const prepared = provider.prepare(request(GOOGLE_ROUTER_MODEL, {
      outputSchema: { name: 'plan', schema: { type: 'object' } },
    }));
    expect(prepared.providerRequest).toEqual({
      model: GOOGLE_ROUTER_MODEL,
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      config: {
        store: false,
        systemInstruction: 'Route this request.',
        maxOutputTokens: 300,
        responseMimeType: 'application/json',
        responseJsonSchema: { type: 'object' },
      },
    });
    expect(Object.isFrozen(prepared.providerRequest)).toBe(true);
    expect(Object.isFrozen(prepared.providerRequest.contents)).toBe(true);
    expect(provider.prepare(request(GOOGLE_ROUTER_MODEL, { reasoning: { effort: 'low' } })).providerRequest).toMatchObject({
      config: { thinkingConfig: { thinkingLevel: 'LOW', includeThoughts: false } },
    });
  });

  it('dispatches exactly once and normalizes usage', async () => {
    const generateContent = vi.fn().mockResolvedValue(googleResponse({
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 3, totalTokenCount: 18 },
      candidates: [{
        finishReason: 'STOP',
        content: { role: 'model', parts: [{ text: '{"action":"ignore","reason":"done"}', thoughtSignature: 'opaque', thought: false }] },
      }],
    }));
    const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent } });
    const beforeDispatch = vi.fn();
    const normalized = await collectModelResponse(
      provider.respond(request(GOOGLE_ROUTER_MODEL), { beforeDispatch }),
      'google',
    );
    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(beforeDispatch).toHaveBeenCalledTimes(1);
    expect(normalized.finishReason).toBe('stop');
    expect(normalized.usage).toEqual({ inputTokens: 10, outputTokens: 8, reasoningTokens: 3 });
  });

  it('records implicit cache hits as reads without inventing cache writes', async () => {
    const generateContent = vi.fn().mockResolvedValue(googleResponse({
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: 5,
        cachedContentTokenCount: 7,
        totalTokenCount: 15,
      },
    }));
    const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent } });

    const normalized = await collectModelResponse(
      provider.respond(request(GOOGLE_ROUTER_MODEL)),
      'google',
    );

    expect(normalized.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 7,
    });
    expect(normalized.usage).not.toHaveProperty('cacheWriteTokens');
    expect(generateContent.mock.calls[0][0]).not.toHaveProperty('cachedContent');
  });

  it('preserves the 32-token ceiling and classifies a high-thinking transport rejection once', async () => {
    const secret = 'synthetic-provider-body-secret';
    const generateContent = vi.fn(async (providerRequest: {
      config?: { maxOutputTokens?: number; thinkingConfig?: { thinkingLevel?: unknown } };
    }) => {
      if (
        providerRequest.config?.maxOutputTokens === 32
        && providerRequest.config.thinkingConfig?.thinkingLevel === 'HIGH'
      ) throw Object.assign(new Error(secret), { status: 400 });
      return googleResponse({
        candidates: [{ finishReason: 'MAX_TOKENS', content: { role: 'model', parts: [] } }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 32, totalTokenCount: 36 },
      });
    });
    const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent } });

    for (const effort of ['low', 'medium'] as const) {
      await expect(collectModelResponse(provider.respond(request(GOOGLE_ROUTER_MODEL, {
        maxOutputTokens: 32,
        reasoning: { effort },
      })))).resolves.toMatchObject({ finishReason: 'length', usage: { outputTokens: 32 } });
    }

    let thrown: unknown;
    try {
      await collectModelResponse(provider.respond(request(GOOGLE_ROUTER_MODEL, {
        maxOutputTokens: 32,
        reasoning: { effort: 'high' },
      })));
    } catch (error) {
      thrown = error;
    }

    expect(modelProviderAdapterFailure(thrown)).toEqual({ kind: 'provider_transport', httpStatus: 400 });
    expect(thrown).toMatchObject({ message: MODEL_PROVIDER_ADAPTER_FAILURE_MESSAGE });
    expect(JSON.stringify(thrown)).not.toContain(secret);
    expect(generateContent).toHaveBeenCalledTimes(3);
    expect(generateContent.mock.calls.map(([entry]) => entry.config?.maxOutputTokens)).toEqual([32, 32, 32]);
  });

  it('does not inspect a hostile transport error while classifying its boundary', async () => {
    const secret = 'synthetic-hostile-provider-secret';
    const hostile = new Proxy(Object.assign(new Error(secret), { status: 400 }), {
      get: () => { throw new Error('hostile provider error property'); },
      getOwnPropertyDescriptor: () => { throw new Error('hostile provider error descriptor'); },
    });
    const generateContent = vi.fn().mockRejectedValue(hostile);
    const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent } });

    let thrown: unknown;
    try {
      await collectModelResponse(provider.respond(request(GOOGLE_ROUTER_MODEL)));
    } catch (error) {
      thrown = error;
    }

    expect(modelProviderAdapterFailure(thrown)).toEqual({ kind: 'provider_transport' });
    expect(thrown).toMatchObject({ message: MODEL_PROVIDER_ADAPTER_FAILURE_MESSAGE });
    expect(generateContent).toHaveBeenCalledOnce();
  });

  it('sanitizes primitive transport rejections into a safe transport boundary', async () => {
    const secret = 'synthetic-primitive-provider-secret';
    const generateContent = vi.fn().mockRejectedValue(secret);
    const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent } });

    let thrown: unknown;
    try {
      await collectModelResponse(provider.respond(request(GOOGLE_ROUTER_MODEL)));
    } catch (error) {
      thrown = error;
    }

    expect(modelProviderAdapterFailure(thrown)).toEqual({ kind: 'provider_transport' });
    expect(thrown).toMatchObject({ message: MODEL_PROVIDER_ADAPTER_FAILURE_MESSAGE });
    expect(JSON.stringify(thrown)).not.toContain(secret);
    expect(generateContent).toHaveBeenCalledOnce();
  });

  it.each([
    ['a string', '503'],
    ['a fraction', 503.5],
    ['an out-of-range value', 600],
  ])('fails closed for malformed transport status %s', async (_description, status) => {
    const generateContent = vi.fn().mockRejectedValue(Object.assign(new Error('provider body'), { status }));
    const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent } });

    let thrown: unknown;
    try {
      await collectModelResponse(provider.respond(request(GOOGLE_ROUTER_MODEL)));
    } catch (error) {
      thrown = error;
    }

    expect(modelProviderAdapterFailure(thrown)).toEqual({ kind: 'provider_transport' });
  });

  it('fails closed when a proxy prevents safe transport-status inspection', async () => {
    const providerError = new Proxy(Object.assign(new Error('provider body'), { status: 429 }), {
      getOwnPropertyDescriptor: () => { throw new Error('hostile status descriptor'); },
    });
    const generateContent = vi.fn().mockRejectedValue(providerError);
    const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent } });

    let thrown: unknown;
    try {
      await collectModelResponse(provider.respond(request(GOOGLE_ROUTER_MODEL)));
    } catch (error) {
      thrown = error;
    }

    expect(modelProviderAdapterFailure(thrown)).toEqual({ kind: 'provider_transport' });
  });

  it('marks malformed Gemini responses as adapter normalization failures', async () => {
    const provider = new GoogleGenerateContentProvider('unused', {
      models: { generateContent: vi.fn().mockResolvedValue(googleResponse({ candidates: [] })) },
    });

    let thrown: unknown;
    try {
      await collectModelResponse(provider.respond(request(GOOGLE_ROUTER_MODEL)));
    } catch (error) {
      thrown = error;
    }

    expect(modelProviderAdapterFailure(thrown)).toEqual({ kind: 'adapter_response_normalization' });
    expect(thrown).toMatchObject({ message: MODEL_PROVIDER_ADAPTER_FAILURE_MESSAGE });
  });

  it('fails closed on unsupported capabilities and malformed responses', () => {
    const provider = new GoogleGenerateContentProvider('unused', {} as GoogleGenerateContentTransport);
    expect(() => provider.prepare(request('gemini-other'))).toThrow('Unsupported Google router model');
    expect(() => provider.prepare(request(GOOGLE_ROUTER_MODEL, { reasoning: { effort: 'none' } }))).toThrow();
    expect(() => normalizeGoogleResponse(googleResponse({ candidates: [] }))).toThrow('exactly one');
    expect(() => normalizeGoogleResponse(googleResponse({ usageMetadata: { promptTokenCount: -1, candidatesTokenCount: 1 } }))).toThrow('usage');
    expect(() => normalizeGoogleResponse(googleResponse({ candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: { name: 'x' } }] } }] }))).toThrow('Malformed Google function call');
    expect(() => normalizeGoogleResponse(googleResponse({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'hidden', functionCall: { id: 'x', name: 'search_docs', args: {} } }] } }] }))).toThrow('exactly one payload');
    expect(() => normalizeGoogleResponse(googleResponse({ candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: { id: 'x', name: 'search_docs', args: [] } }] } }] }))).toThrow('Malformed Google function call');
    // A call cut off by MAX_TOKENS is discarded, never executed: the receipt stays truncated.
    expect(normalizeGoogleResponse(googleResponse({ candidates: [{ finishReason: 'MAX_TOKENS', content: { role: 'model', parts: [{ functionCall: { id: 'x', name: 'search_docs', args: {} }, thoughtSignature: 'sig' }] } }] })))
      .toMatchObject({ finishReason: 'length', content: [] });
    expect(normalizeGoogleResponse(googleResponse({
      candidates: [{ finishReason: 'MAX_TOKENS', content: { role: 'model', parts: [] } }],
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 32, totalTokenCount: 36 },
    }))).toMatchObject({ finishReason: 'length', content: [], usage: { inputTokens: 4, outputTokens: 32 } });
    expect(() => normalizeGoogleResponse(googleResponse({
      candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [] } }],
    }))).toThrow('Empty Google response output');
    expect(normalizeGoogleResponse(googleResponse({
      candidates: [],
      promptFeedback: { blockReason: 'SAFETY' },
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 0, totalTokenCount: 4 },
    })).finishReason).toBe('refusal');
    expect(normalizeGoogleResponse(googleResponse({
      candidates: [{ finishReason: 'SAFETY', content: { role: 'model', parts: [] } }],
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 0, totalTokenCount: 4 },
    })).finishReason).toBe('refusal');
    expect(() => normalizeGoogleResponse(googleResponse({
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1, thoughtsTokenCount: -1 },
    }))).toThrow('thought usage');
  });

  it('accepts omitted Gemini content only for a bounded response', () => {
    expect(normalizeGoogleResponse(googleResponse({
      candidates: [{ finishReason: 'MAX_TOKENS' }],
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 32, totalTokenCount: 36 },
    }))).toMatchObject({ finishReason: 'length', content: [], usage: { inputTokens: 4, outputTokens: 32 } });

    expect(() => normalizeGoogleResponse(googleResponse({
      candidates: [{ finishReason: 'STOP' }],
    }))).toThrow('Malformed Google response content');
    expect(() => normalizeGoogleResponse(googleResponse({
      candidates: [{ finishReason: 'SAFETY' }],
    }))).toThrow('Malformed Google response content');
    // Gemini 3 reports a reasoning-exhausted cap as a role with no parts.
    expect(normalizeGoogleResponse(googleResponse({
      candidates: [{ finishReason: 'MAX_TOKENS', content: { role: 'model' } }],
    }))).toMatchObject({ finishReason: 'length', content: [] });
    expect(() => normalizeGoogleResponse(googleResponse({
      candidates: [{ finishReason: 'STOP', content: { role: 'model' } }],
    }))).toThrow('Malformed Google response content');
  });

  it.each([
    ['empty content', { role: 'model', parts: [] }],
    ['omitted content', undefined],
  ])('accepts a MAX_TOKENS receipt with omitted visible output usage and %s', (_description, content) => {
    const candidate = content === undefined
      ? { finishReason: 'MAX_TOKENS' }
      : { finishReason: 'MAX_TOKENS', content };
    expect(normalizeGoogleResponse(googleResponse({
      candidates: [candidate],
      usageMetadata: { promptTokenCount: 4, thoughtsTokenCount: 32, totalTokenCount: 36 },
    }))).toMatchObject({
      finishReason: 'length',
      content: [],
      usage: { inputTokens: 4, outputTokens: 32 },
    });
  });

  it.each([
    ['visible text', { role: 'model', parts: [{ text: 'visible' }] }],
    ['a function call', { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'search_docs', args: {} }, thoughtSignature: 'sig' }] }],
  ])('rejects a MAX_TOKENS receipt with omitted visible output usage and %s', (_description, content) => {
    expect(() => normalizeGoogleResponse(googleResponse({
      candidates: [{ finishReason: 'MAX_TOKENS', content }],
      usageMetadata: { promptTokenCount: 4, thoughtsTokenCount: 32, totalTokenCount: 36 },
    }))).toThrow('output usage');
  });

  it.each([
    ['STOP', { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'visible' }] } }] }],
    ['SAFETY', { candidates: [{ finishReason: 'SAFETY', content: { role: 'model', parts: [] } }] }],
    ['RECITATION', { candidates: [{ finishReason: 'RECITATION', content: { role: 'model', parts: [] } }] }],
    ['prompt SAFETY', { candidates: [], promptFeedback: { blockReason: 'SAFETY' } }],
  ])('rejects omitted visible output usage for a %s refusal or terminal receipt', (_description, response) => {
    expect(() => normalizeGoogleResponse(googleResponse({
      ...response,
      usageMetadata: { promptTokenCount: 4, thoughtsTokenCount: 32, totalTokenCount: 36 },
    }))).toThrow('output usage');
  });

  it('propagates an abort signal in the exact request seen before dispatch', async () => {
    const generateContent = vi.fn().mockRejectedValue(new Error('aborted'));
    const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent } });
    const controller = new AbortController();
    let seenRequest: unknown;
    const consumed = collectModelResponse(provider.respond(request(GOOGLE_ROUTER_MODEL), {
      signal: controller.signal,
      beforeDispatch: (prepared) => { seenRequest = prepared.providerRequest; },
    }), 'google');
    await expect(consumed).rejects.toMatchObject({
      message: MODEL_PROVIDER_ADAPTER_FAILURE_MESSAGE,
    });
    expect(generateContent.mock.calls[0][0]).toBe(seenRequest);
    expect(generateContent.mock.calls[0][0].config.abortSignal).toBeUndefined();
    expect(generateContent.mock.calls[0][1]).toEqual({ signal: controller.signal });
  });

  it('completes a provider-neutral read-only tool loop with exact Gemini continuation state', async () => {
    vi.useFakeTimers({ now: EVAL_PRICING_TEST_NOW, toFake: ['Date'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const generateContent = vi.fn()
      .mockResolvedValueOnce(googleResponse({
        responseId: 'google_tool_1',
        candidates: [{
          finishReason: 'STOP',
          content: {
            role: 'model',
            parts: [{
              functionCall: {
                id: 'call_1',
                name: 'search_docs',
                args: { query: 'protocol versions' },
              },
              thoughtSignature: 'opaque-signature',
            }],
          },
        }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 2 },
      }))
      .mockResolvedValueOnce(googleResponse({
        responseId: 'google_tool_2',
        candidates: [{
          finishReason: 'STOP',
          content: { role: 'model', parts: [{ text: 'AdCP has versioned documentation.' }] },
        }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 },
      }));
    const rawProvider = new GoogleGenerateContentProvider('unused', { models: { generateContent } });
    const pricing = datedPricingProfilesForFixedTrace().find((profile) => (
      profile.provider === 'google' && profile.model === GOOGLE_ROUTER_MODEL
    ))!;
    const provider = new BudgetedFixedTraceProvider(
      rawProvider,
      new FixedTraceBudget(1),
      pricing,
      fixedTraceResponsePricingPolicy('google', GOOGLE_ROUTER_MODEL, pricing),
    );
    const handler = vi.fn().mockResolvedValue('Found the versioning guide.');
    const handlerFactory = vi.fn().mockReturnValue(new Map([
      ['search_docs', handler],
      ['get_doc', vi.fn().mockResolvedValue('Full document.')],
    ]));
    const beforeDispatch = vi.fn();
    const boundary = createOfficialDocsReadOnlyToolBoundary(handlerFactory);

    const result = await executeReadOnlyToolLoop(
      provider,
      request(GOOGLE_ROUTER_MODEL),
      boundary.tools,
      { beforeDispatch, authorizeToolExecution: boundary.authorizeToolExecution },
    );

    expect(handlerFactory).toHaveBeenCalledWith({ disableSearchTelemetry: true });
    expect(handler).toHaveBeenCalledWith({ query: 'protocol versions' });
    expect(generateContent).toHaveBeenCalledTimes(2);
    expect(beforeDispatch).toHaveBeenCalledTimes(2);
    expect(generateContent.mock.calls[0][0].config).toMatchObject({
      tools: [{ functionDeclarations: [{ name: 'search_docs' }, { name: 'get_doc' }] }],
      toolConfig: {
        functionCallingConfig: {
          mode: 'VALIDATED',
          allowedFunctionNames: ['search_docs', 'get_doc'],
        },
      },
    });
    expect(generateContent.mock.calls[1][0].contents).toEqual([
      { role: 'user', parts: [{ text: 'hello' }] },
      {
        role: 'model',
        parts: [{
          functionCall: {
            id: 'call_1',
            name: 'search_docs',
            args: { query: 'protocol versions' },
          },
          thoughtSignature: 'opaque-signature',
        }],
      },
      {
        role: 'user',
        parts: [{
          functionResponse: {
            id: 'call_1',
            name: 'search_docs',
            response: { output: 'Found the versioning guide.' },
          },
        }],
      },
    ]);
    expect(result.text).toBe('AdCP has versioned documentation.');
    expect(result.iterations).toBe(2);
    expect(result.usage).toEqual({ inputTokens: 30, outputTokens: 11, reasoningTokens: 2 });
    expect(result.toolExecutions).toEqual([{
      sequence: 1,
      toolName: 'search_docs',
      disposition: 'succeeded',
    }]);
  });

  it('blocks unsafe and unknown tools before their handlers execute', async () => {
    const unsafeDispatch = vi.fn();
    const unsafeProvider = new GoogleGenerateContentProvider('unused', {
      models: { generateContent: unsafeDispatch },
    });
    await expect(executeReadOnlyToolLoop(unsafeProvider, request(GOOGLE_ROUTER_MODEL), [{
      definition: { name: 'mutate', description: 'mutate', inputSchema: { type: 'object' } },
      replaySafety: 'mutation',
      handler: vi.fn(),
    }], { authorizeToolExecution: allowPureLocalTool })).rejects.toMatchObject({ reason: 'unsafe_tool_classification' });
    expect(unsafeDispatch).not.toHaveBeenCalled();

    const generateContent = vi.fn().mockResolvedValue(googleResponse({
      candidates: [{
        finishReason: 'STOP',
        content: { role: 'model', parts: [{ functionCall: { id: 'x', name: 'unknown', args: {} }, thoughtSignature: 'sig' }] },
      }],
    }));
    const handler = vi.fn();
    const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent } });
    await expect(executeReadOnlyToolLoop(provider, request(GOOGLE_ROUTER_MODEL), [{
      definition: { name: 'search_docs', description: 'search', inputSchema: { type: 'object' } },
      replaySafety: 'pure_local',
      handler,
    }], { authorizeToolExecution: allowPureLocalTool })).rejects.toEqual(new ReadOnlyToolLoopBoundaryError('unknown_tool_call'));
    expect(handler).not.toHaveBeenCalled();

    const invalidHandler = vi.fn();
    const invalidProvider = new GoogleGenerateContentProvider('unused', {
      models: {
        generateContent: vi.fn().mockResolvedValue(googleResponse({
          candidates: [{
            finishReason: 'STOP',
            content: { role: 'model', parts: [{ functionCall: { id: 'x', name: 'search_docs', args: {} }, thoughtSignature: 'sig' }] },
          }],
        })),
      },
    });
    await expect(executeReadOnlyToolLoop(invalidProvider, request(GOOGLE_ROUTER_MODEL), [{
      definition: {
        name: 'search_docs',
        description: 'search',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      },
      replaySafety: 'pure_local',
      handler: invalidHandler,
    }], { authorizeToolExecution: allowPureLocalTool })).rejects.toEqual(new ReadOnlyToolLoopBoundaryError('tool_input_invalid'));
    expect(invalidHandler).not.toHaveBeenCalled();
  });

  it('rejects a missing Gemini thought signature before tool execution', async () => {
    const generateContent = vi.fn().mockResolvedValue(googleResponse({
      candidates: [{
        finishReason: 'STOP',
        content: {
          role: 'model',
          parts: [{ functionCall: { id: 'x', name: 'search_docs', args: { query: 'stable' } } }],
        },
      }],
    }));
    const handler = vi.fn();
    const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent } });

    await expect(executeReadOnlyToolLoop(provider, request(GOOGLE_ROUTER_MODEL), [{
      definition: {
        name: 'search_docs',
        description: 'search',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      },
      replaySafety: 'pure_local',
      handler,
    }], { authorizeToolExecution: allowPureLocalTool })).rejects.toMatchObject({
      message: MODEL_PROVIDER_ADAPTER_FAILURE_MESSAGE,
    });
    expect(generateContent).toHaveBeenCalledOnce();
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects non-model Gemini candidates before tool execution', async () => {
    for (const role of ['user', undefined]) {
      const generateContent = vi.fn().mockResolvedValue(googleResponse({
        candidates: [{
          finishReason: 'STOP',
          content: {
            ...(role !== undefined && { role }),
            parts: [{
              functionCall: { id: 'x', name: 'search_docs', args: { query: 'stable' } },
              thoughtSignature: 'sig',
            }],
          },
        }],
      }));
      const handler = vi.fn();
      const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent } });

      await expect(executeReadOnlyToolLoop(provider, request(GOOGLE_ROUTER_MODEL), [{
        definition: {
          name: 'search_docs',
          description: 'search',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
          },
        },
        replaySafety: 'pure_local',
        handler,
      }], { authorizeToolExecution: allowPureLocalTool })).rejects.toMatchObject({
        message: MODEL_PROVIDER_ADAPTER_FAILURE_MESSAGE,
      });
      expect(generateContent).toHaveBeenCalledOnce();
      expect(handler).not.toHaveBeenCalled();
    }
  });

  it('rejects forged or mismatched Gemini continuation state', () => {
    const provider = new GoogleGenerateContentProvider('unused', {} as GoogleGenerateContentTransport);
    const definition = {
      name: 'search_docs',
      description: 'Search docs.',
      inputSchema: { type: 'object' },
    };
    expect(() => provider.prepare(request(GOOGLE_ROUTER_MODEL, {
      tools: [definition],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool_call', id: 'call_1', name: 'search_docs', input: {} }],
        },
      ],
    }))).toThrow('was not issued by this adapter');

    const issuedCall = normalizeGoogleResponse(googleResponse({
      candidates: [{
        finishReason: 'STOP',
        content: {
          role: 'model',
          parts: [{ functionCall: { id: 'call_1', name: 'search_docs', args: {} }, thoughtSignature: 'sig' }],
        },
      }],
    })).content[0];
    expect(() => provider.prepare(request(GOOGLE_ROUTER_MODEL, {
      tools: [definition],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { role: 'assistant', content: [issuedCall] },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            toolCallId: 'call_1',
            toolName: 'get_doc',
            content: 'wrong result',
          }],
        },
      ],
    }))).toThrow('does not match its call');
  });

  it('does not dispatch when the invocation policy rejects the request', async () => {
    const generateContent = vi.fn();
    const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent } });
    await expect(executeReadOnlyToolLoop(provider, request(GOOGLE_ROUTER_MODEL), [{
      definition: { name: 'search_docs', description: 'search', inputSchema: { type: 'object' } },
      replaySafety: 'pure_local',
      handler: vi.fn(),
    }], {
      authorizeToolExecution: allowPureLocalTool,
      beforeDispatch: () => { throw new Error('policy_rejected'); },
    })).rejects.toThrow('policy_rejected');
    expect(generateContent).not.toHaveBeenCalled();
  });
});


describe('sanitized Google normalization diagnostics', () => {
  it.each([
    ['candidate_count', { candidates: [] }],
    ['finish_reason', { candidates: [{ finishReason: 'private-customer@example.test Bearer secret-value' }] }],
    ['tool_call_signature', { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ functionCall: { id: 'private-id', name: 'private-name', args: { email: 'private-customer@example.test' } } }] } }] }],
    ['unknown_structure', { candidates: [null] }],
  ])('logs only the structural reason %s', async (reason, overrides) => {
    normalizationWarnings.mockClear();
    const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent: vi.fn().mockResolvedValue(googleResponse(overrides)) } });
    await expect(collectModelResponse(provider.respond(request(GOOGLE_ROUTER_MODEL))))
      .rejects.toThrow(MODEL_PROVIDER_ADAPTER_FAILURE_MESSAGE);
    expect(normalizationWarnings).toHaveBeenCalledExactlyOnceWith({ reason }, 'Google response normalization failed');
    expect(JSON.stringify(normalizationWarnings.mock.calls)).not.toMatch(/private|secret-value/);
  });
});


it('contains hostile exceptions raised while reading a provider response', async () => {
  normalizationWarnings.mockClear();
  const untrusted = new Proxy({}, { getPrototypeOf() { throw new Error('private-provider-value'); } });
  const response = Object.defineProperty(googleResponse(), 'responseId', { get() { throw untrusted; } });
  const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent: vi.fn().mockResolvedValue(response) } });
  await expect(collectModelResponse(provider.respond(request(GOOGLE_ROUTER_MODEL))))
    .rejects.toThrow(MODEL_PROVIDER_ADAPTER_FAILURE_MESSAGE);
  expect(normalizationWarnings).toHaveBeenCalledExactlyOnceWith({ reason: 'unknown_structure' }, 'Google response normalization failed');
});
