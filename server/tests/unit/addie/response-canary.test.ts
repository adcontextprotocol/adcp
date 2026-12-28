import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThinkingLevel, type GenerateContentParameters, type GenerateContentResponse, type Part } from '@google/genai';

const mocks = vi.hoisted(() => ({
  recordCost: vi.fn(), checkCostCap: vi.fn(), info: vi.fn(), warn: vi.fn(), notifySystemError: vi.fn(),
}));
vi.mock('../../../src/db/addie-db.js', () => ({ AddieDatabase: class {} }));
vi.mock('../../../src/addie/error-notifier.js', () => ({ notifySystemError: mocks.notifySystemError, notifyToolError: vi.fn() }));
vi.mock('../../../src/logger.js', () => ({
  createLogger: () => ({ info: mocks.info, warn: mocks.warn, error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../src/addie/config-version.js', () => ({ getCurrentConfigVersionId: vi.fn().mockResolvedValue(123) }));
vi.mock('../../../src/addie/rules/index.js', () => ({
  loadCoreRules: () => 'You are Addie.', loadScopedRules: () => '',
  loadConstraintRules: () => 'Use tools honestly.', loadResponseStyle: () => 'Answer clearly.', invalidateRulesCache: vi.fn(),
}));
vi.mock('../../../src/addie/claude-cost-tracker.js', () => ({
  recordCost: mocks.recordCost, checkCostCap: mocks.checkCostCap,
  releaseCertificationReserve: vi.fn(), renewCertificationReserve: vi.fn(), formatCapExceededMessage: () => 'Daily cap reached.',
}));

import { AddieClaudeClient, type AddieResponse, type ProcessMessageOptions, type StreamEvent } from '../../../src/addie/claude-client.js';
import {
  GoogleGenerateContentProvider,
  GOOGLE_RESPONSE_CANARY_MODEL,
  GOOGLE_RESPONSE_MODEL,
  googleReturnedModelIdentityMatches,
  isGoogleGenerateContentAllowedModel,
} from '../../../src/addie/model-providers/google-generate-content-provider.js';
import { UnexpectedModelIdentityError, type ModelRequest } from '../../../src/addie/model-providers/model-provider.js';
import { collectModelResponse } from '../../../src/addie/model-providers/events.js';
import { ProviderHealthController } from '../../../src/addie/model-providers/provider-health.js';
import { responseClient } from '../../../src/addie/response-client.js';
import {
  getResponseCanaryPolicy,
  responseCanaryBucket,
  selectResponseModel,
} from '../../../src/addie/response-provider-policy.js';
import { AddieModelConfig } from '../../../src/config/models.js';

const HYDROGEN = GOOGLE_RESPONSE_CANARY_MODEL;
const SURFACES = ['web', 'slack', 'mcp', 'email', 'tavus'] as const;
// Pinned bucket vectors: changing the bucketing salt or hash reshuffles every
// live conversation between models, which must be a deliberate change.
const CANARY_AT_5 = 'thread-22'; // bucket 255
const CONTROL_AT_5 = 'thread-0'; // bucket 7690
const CANARY_ON = {
  ADDIE_RESPONSE_PROVIDER: 'gemini',
  ADDIE_GEMINI_RESPONSE_CANARY_MODEL: HYDROGEN,
  ADDIE_GEMINI_RESPONSE_CANARY_PERCENT: '5',
};

const sonnetAnswer: AddieResponse = {
  text: 'Fallback answer.', tools_used: [], tool_executions: [],
  model_execution: { source: 'provider', requested_provider: 'anthropic', requested_model: AddieModelConfig.chat,
    provider: 'anthropic', model: AddieModelConfig.chat, model_resolution: 'exact', fallback_reason: null },
};

function receipt(model: string, parts: Part[] = [{ text: 'Verified answer.' }]): GenerateContentResponse {
  return { responseId: `response-${model}`, modelVersion: model,
    candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, thoughtsTokenCount: 4 },
  } as GenerateContentResponse;
}
const call = (id: string, signature?: string): Part => ({
  functionCall: { id, name: 'search_docs', args: { query: id } },
  ...(signature !== undefined && { thoughtSignature: signature }),
});
const unavailable = () => Object.assign(new Error('unavailable'), { status: 503 });

type Reply = GenerateContentResponse | Error;
function transport(replies: Reply[]) {
  const dispatch = vi.fn(async (_request: GenerateContentParameters) => {
    const next = replies.shift();
    if (!next || next instanceof Error) throw next ?? new Error('No response');
    return next;
  });
  return {
    dispatch,
    models: {
      generateContent: dispatch,
      generateContentStream: async (request: GenerateContentParameters) => (async function* () { yield await dispatch(request); })(),
    },
  };
}

/**
 * A parent client with one control fork (3.8, shared circuit) and one canary
 * fork (Hydrogen, own circuit), each on an injected transport. Fork creation
 * is observed so a test can prove which arm was constructed.
 */
function fixture(control: Reply[] = [receipt(GOOGLE_RESPONSE_MODEL)], canary: Reply[] = [receipt(HYDROGEN)]) {
  const health = new ProviderHealthController({ failureThreshold: 1 });
  const client = new AddieClaudeClient('unused', AddieModelConfig.chat, health);
  const read = vi.fn().mockResolvedValue('Verified documentation.');
  const action = vi.fn().mockResolvedValue('Action completed.');
  for (const [name, handler] of [['search_docs', read], ['send_invoice', action]] as const) {
    client.registerTool({ name, description: name, input_schema: { type: 'object', properties: {} } }, handler);
  }
  const controlTransport = transport(control);
  const canaryTransport = transport(canary);
  const controlFork = client.forkForGeminiDirect(GoogleGenerateContentProvider.forProductionResponses('unused', controlTransport));
  const canaryFork = client.forkForGeminiDirect(
    GoogleGenerateContentProvider.forProductionResponses('unused', canaryTransport, { canaryModel: HYDROGEN }),
    { canaryModel: HYDROGEN },
  );
  const forks = vi.spyOn(client, 'forkForGeminiDirect')
    .mockImplementation((_provider, options) => options?.canaryModel === HYDROGEN ? canaryFork : controlFork);
  const fallback = vi.spyOn(client, 'processMessage').mockResolvedValue(sonnetAnswer);
  const fallbackStream = vi.spyOn(client, 'processMessageStream').mockImplementation(async function* () {
    yield { type: 'text', text: sonnetAnswer.text }; yield { type: 'done', response: sonnetAnswer };
  });
  const options: ProcessMessageOptions = {
    allowedToolNames: ['search_docs', 'send_invoice'], selectedToolSetNames: ['knowledge'],
    modelOverride: 'specialist-must-not-select-response', maxIterations: 5,
    costScope: { userId: 'scoped-user', tier: 'anonymous' }, requestContext: 'Trusted context.',
    reserveSideEffect: vi.fn().mockResolvedValue(undefined),
  };
  return { client, health, read, action, controlTransport, canaryTransport, forks, fallback, fallbackStream, options };
}
async function collect(events: AsyncIterable<StreamEvent>) {
  const result: StreamEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}
function stubEnv(env: Record<string, string>) {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
}
const completionLogs = () => mocks.info.mock.calls
  .filter(([fields]) => fields?.event === 'addie_response_provider').map(([fields]) => fields);

beforeEach(() => {
  vi.stubEnv('ADDIE_RESPONSE_PROVIDER', 'gemini');
  vi.stubEnv('ADDIE_RESPONSE_AUTOMATIC_FALLBACK', 'false');
  vi.stubEnv('ADDIE_GEMINI_RESPONSE_CANARY_MODEL', '');
  vi.stubEnv('ADDIE_GEMINI_RESPONSE_CANARY_PERCENT', '');
  vi.stubEnv('GEMINI_API_KEY', 'unused');
  mocks.checkCostCap.mockReset().mockResolvedValue({ ok: true });
  mocks.recordCost.mockClear(); mocks.info.mockClear(); mocks.warn.mockClear(); mocks.notifySystemError.mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe('response canary settings', () => {
  it('is off by default: no setting alone selects Hydrogen for any conversation', () => {
    expect(getResponseCanaryPolicy({})).toEqual({ model: null, percent: 0 });
    for (const env of [
      {},
      { ADDIE_GEMINI_RESPONSE_CANARY_MODEL: HYDROGEN },
      { ADDIE_GEMINI_RESPONSE_CANARY_MODEL: HYDROGEN, ADDIE_GEMINI_RESPONSE_CANARY_PERCENT: '0' },
      { ADDIE_GEMINI_RESPONSE_CANARY_PERCENT: '100' },
    ]) {
      for (let i = 0; i < 2_000; i++) {
        expect(selectResponseModel(`conversation-${i}`, env)).toMatchObject({
          provider: 'gemini', providerId: 'google', model: GOOGLE_RESPONSE_MODEL, canaryArm: 'off', canaryBucket: null,
        });
      }
    }
  });

  it.each([
    ['ADDIE_GEMINI_RESPONSE_CANARY_MODEL', 'gemini-3.9-flash'],
    ['ADDIE_GEMINI_RESPONSE_CANARY_MODEL', 'GEMINI-4-HYDROGEN'],
    ['ADDIE_GEMINI_RESPONSE_CANARY_MODEL', 'gemini-4-hydrogen-20261201'],
    ['ADDIE_GEMINI_RESPONSE_CANARY_PERCENT', '5.5'],
    ['ADDIE_GEMINI_RESPONSE_CANARY_PERCENT', '-1'],
    ['ADDIE_GEMINI_RESPONSE_CANARY_PERCENT', '101'],
    ['ADDIE_GEMINI_RESPONSE_CANARY_PERCENT', 'five'],
  ])('ignores invalid %s=%s with a warning and keeps every turn on 3.8', (setting, value) => {
    const env = { ADDIE_GEMINI_RESPONSE_CANARY_MODEL: HYDROGEN, ADDIE_GEMINI_RESPONSE_CANARY_PERCENT: '100', [setting]: value };
    expect(selectResponseModel(CANARY_AT_5, env)).toMatchObject({ model: GOOGLE_RESPONSE_MODEL, canaryArm: 'off' });
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'addie_response_canary_setting_ignored', setting }), expect.any(String));
  });

  it('warns once per invalid value rather than on every turn', () => {
    const env = { ADDIE_GEMINI_RESPONSE_CANARY_MODEL: 'gemini-once-only', ADDIE_GEMINI_RESPONSE_CANARY_PERCENT: '5' };
    for (let i = 0; i < 10; i++) selectResponseModel(`conversation-${i}`, env);
    expect(mocks.warn.mock.calls.filter(([fields]) => fields?.value === 'gemini-once-only')).toHaveLength(1);
  });

  it('is overridden entirely by the Sonnet rollback', () => {
    const env = { ...CANARY_ON, ADDIE_GEMINI_RESPONSE_CANARY_PERCENT: '100', ADDIE_RESPONSE_PROVIDER: 'sonnet' };
    expect(selectResponseModel(CANARY_AT_5, env)).toMatchObject({
      provider: 'sonnet', providerId: 'anthropic', model: AddieModelConfig.chat, canaryArm: 'off', canaryBucket: null,
    });
  });
});

describe('sticky canary bucketing', () => {
  it('pins the bucketing function, so a deploy cannot silently reshuffle conversations', () => {
    expect(responseCanaryBucket(CANARY_AT_5)).toBe(255);
    expect(responseCanaryBucket(CONTROL_AT_5)).toBe(7690);
    expect(responseCanaryBucket('thread-test')).toBe(5884);
  });

  it('keeps every turn of a conversation on the same model', () => {
    for (const id of [CANARY_AT_5, CONTROL_AT_5]) {
      const first = selectResponseModel(id, CANARY_ON);
      for (let turn = 0; turn < 20; turn++) expect(selectResponseModel(id, CANARY_ON)).toEqual(first);
    }
    expect(selectResponseModel(CANARY_AT_5, CANARY_ON)).toMatchObject({ model: HYDROGEN, canaryArm: 'canary', canaryBucket: 255 });
    expect(selectResponseModel(CONTROL_AT_5, CANARY_ON)).toMatchObject({ model: GOOGLE_RESPONSE_MODEL, canaryArm: 'control', canaryBucket: 7690 });
  });

  it.each([[0, 0], [5, 0.05], [100, 1]] as const)('respects %i percent', (percent, share) => {
    const env = { ...CANARY_ON, ADDIE_GEMINI_RESPONSE_CANARY_PERCENT: String(percent) };
    const total = 20_000;
    let canary = 0;
    for (let i = 0; i < total; i++) {
      const selection = selectResponseModel(`conversation-${i}`, env);
      expect(selection.model).toBe(selection.canaryArm === 'canary' ? HYDROGEN : GOOGLE_RESPONSE_MODEL);
      if (selection.canaryArm === 'canary') canary++;
    }
    // 5% of 20,000 has a standard deviation of about 31 conversations.
    expect(Math.abs(canary / total - share)).toBeLessThanOrEqual(0.005);
    if (percent === 0) expect(canary).toBe(0);
    if (percent === 100) expect(canary).toBe(total);
  });

  it('only adds conversations when the percent rises, and never moves a canary thread back', () => {
    for (let i = 0; i < 5_000; i++) {
      const id = `conversation-${i}`;
      if (selectResponseModel(id, CANARY_ON).canaryArm === 'canary') {
        expect(selectResponseModel(id, { ...CANARY_ON, ADDIE_GEMINI_RESPONSE_CANARY_PERCENT: '10' }).canaryArm).toBe('canary');
      }
    }
  });

  it('keeps a turn with no conversation id on 3.8 and labels it unbucketed', () => {
    for (const id of [null, undefined, '', '   ']) {
      expect(selectResponseModel(id, { ...CANARY_ON, ADDIE_GEMINI_RESPONSE_CANARY_PERCENT: '100' }))
        .toMatchObject({ model: GOOGLE_RESPONSE_MODEL, canaryArm: 'unbucketed', canaryBucket: null });
    }
  });

  it('keeps live video on the control model even for a canary-bucketed thread', () => {
    const everyone = { ...CANARY_ON, ADDIE_GEMINI_RESPONSE_CANARY_PERCENT: '100' };
    for (const id of [CANARY_AT_5, CONTROL_AT_5, 'conversation-1']) {
      expect(selectResponseModel(id, everyone, { surface: 'tavus' }))
        .toMatchObject({ provider: 'gemini', model: GOOGLE_RESPONSE_MODEL, canaryArm: 'excluded', canaryBucket: null });
    }
    // The same thread on any other surface keeps its canary bucket.
    expect(selectResponseModel(CANARY_AT_5, CANARY_ON, { surface: 'tavus' }).model).toBe(GOOGLE_RESPONSE_MODEL);
    for (const surface of SURFACES.filter((name) => name !== 'tavus')) {
      expect(selectResponseModel(CANARY_AT_5, CANARY_ON, { surface }))
        .toMatchObject({ model: HYDROGEN, canaryArm: 'canary', canaryBucket: 255 });
    }
    // With the canary off, video is labelled like every other surface.
    expect(selectResponseModel(CANARY_AT_5, { ADDIE_RESPONSE_PROVIDER: 'gemini' }, { surface: 'tavus' }))
      .toMatchObject({ model: GOOGLE_RESPONSE_MODEL, canaryArm: 'off' });
  });
});

describe('production scope and exact identity', () => {
  const request = (model: string): ModelRequest => ({
    model, system: [{ text: 'You are Addie.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
    tools: [{ name: 'search_docs', description: 'Search docs', inputSchema: { type: 'object', properties: {} } }],
    reasoning: { effort: 'low' }, maxOutputTokens: 8_192,
  });

  it('accepts Hydrogen in production only on an adapter built for the configured canary', () => {
    expect(isGoogleGenerateContentAllowedModel(HYDROGEN, 'production_response')).toBe(false);
    expect(isGoogleGenerateContentAllowedModel(HYDROGEN, 'production_response', HYDROGEN)).toBe(true);
    expect(isGoogleGenerateContentAllowedModel(GOOGLE_RESPONSE_MODEL, 'production_response', HYDROGEN)).toBe(true);
    expect(isGoogleGenerateContentAllowedModel(HYDROGEN, 'router', HYDROGEN)).toBe(false);
    expect(isGoogleGenerateContentAllowedModel('gemini-3.9-flash', 'production_response', 'gemini-3.9-flash' as typeof HYDROGEN)).toBe(false);
    expect(() => GoogleGenerateContentProvider.forProductionResponses('unused', transport([]))
      .prepare(request(HYDROGEN))).toThrow('Unsupported Google router model');
    expect(() => GoogleGenerateContentProvider.forProductionResponses('unused', transport([]), { canaryModel: 'gemini-3.9-flash' }))
      .toThrow('Unsupported Google production response canary model');
    expect(() => new AddieClaudeClient('unused').forkForGeminiDirect(
      GoogleGenerateContentProvider.forProductionResponses('unused', transport([])), { canaryModel: 'gemini-3.9-flash' },
    )).toThrow('Unsupported Gemini response canary model');
  });

  it('builds the Hydrogen request without sampling params or explicit cache, with low thinking and native declarations', () => {
    const provider = GoogleGenerateContentProvider.forProductionResponses('unused', transport([]), { canaryModel: HYDROGEN });
    const prepared = provider.prepare(request(HYDROGEN)).providerRequest as unknown as GenerateContentParameters;
    expect(prepared.model).toBe(HYDROGEN);
    for (const key of ['temperature', 'topP', 'topK', 'cachedContent', 'candidateCount', 'seed']) {
      expect(prepared.config).not.toHaveProperty(key);
    }
    expect(prepared.config?.thinkingConfig).toEqual({ thinkingLevel: ThinkingLevel.LOW, includeThoughts: false });
    expect(prepared.config?.maxOutputTokens).toBe(8_192);
    expect(prepared.config?.tools?.[0]).toEqual({
      functionDeclarations: [{ name: 'search_docs', description: 'Search docs', parametersJsonSchema: { type: 'object', properties: {} } }],
    });
  });

  it.each([GOOGLE_RESPONSE_MODEL, `${HYDROGEN}-20261201`, 'gemini-4-helium'])('refuses a Hydrogen request answered as %s', async returned => {
    expect(googleReturnedModelIdentityMatches(HYDROGEN, returned)).toBe(false);
    const provider = GoogleGenerateContentProvider.forProductionResponses('unused', transport([receipt(returned)]), { canaryModel: HYDROGEN });
    await expect(collectModelResponse(provider.respond(request(HYDROGEN)))).rejects.toBeInstanceOf(UnexpectedModelIdentityError);
  });

  it('accepts Hydrogen back as exactly itself', async () => {
    expect(googleReturnedModelIdentityMatches(HYDROGEN, HYDROGEN)).toBe(true);
    const provider = GoogleGenerateContentProvider.forProductionResponses('unused', transport([receipt(HYDROGEN)]), { canaryModel: HYDROGEN });
    await expect(collectModelResponse(provider.respond(request(HYDROGEN)))).resolves.toMatchObject({ model: HYDROGEN });
  });
});

describe('response client canary arm', () => {
  it.each(SURFACES)('%s with the default configuration requests only 3.8 and never builds the canary', async surface => {
    const f = fixture();
    const response = await responseClient(f.client, surface, undefined, selectResponseModel(`${surface}-thread`))
      .processMessage('Hello', [], undefined, undefined, f.options);
    expect(response.model_execution).toMatchObject({ requested_model: GOOGLE_RESPONSE_MODEL, model: GOOGLE_RESPONSE_MODEL, model_resolution: 'exact' });
    expect(f.controlTransport.dispatch.mock.calls[0][0].model).toBe(GOOGLE_RESPONSE_MODEL);
    expect(f.canaryTransport.dispatch).not.toHaveBeenCalled();
    expect(f.forks.mock.calls.every(([, options]) => options === undefined)).toBe(true);
    expect(completionLogs()).toEqual([expect.objectContaining({ surface, response_model: GOOGLE_RESPONSE_MODEL, canary_arm: 'off' })]);
  });

  it.each(['web', 'slack', 'email', 'tavus'] as const)('%s canary turns request Hydrogen with the same treatment, cost admission and provenance', async surface => {
    stubEnv(CANARY_ON);
    const f = fixture();
    const response = await responseClient(f.client, surface, undefined, selectResponseModel(CANARY_AT_5))
      .processMessage('Hello', [], undefined, undefined, f.options);
    expect(response.model_execution).toMatchObject({
      source: 'provider', requested_provider: 'google', requested_model: HYDROGEN,
      provider: 'google', model: HYDROGEN, model_resolution: 'exact', fallback_reason: null,
    });
    const sent = f.canaryTransport.dispatch.mock.calls[0][0];
    expect(sent.model).toBe(HYDROGEN);
    expect(sent.config).toMatchObject({ maxOutputTokens: 8_192, thinkingConfig: { thinkingLevel: ThinkingLevel.LOW, includeThoughts: false } });
    for (const key of ['temperature', 'topP', 'topK', 'cachedContent']) expect(sent.config).not.toHaveProperty(key);
    expect(f.controlTransport.dispatch).not.toHaveBeenCalled();
    expect(mocks.checkCostCap).toHaveBeenCalledWith('scoped-user', 'anonymous',
      expect.objectContaining({ selection: { provider: 'google', model: HYDROGEN } }));
    expect(mocks.recordCost).toHaveBeenCalledWith('scoped-user', expect.objectContaining({ provider: 'google', model: HYDROGEN }));
    expect(f.fallback).not.toHaveBeenCalled();
  });

  it('keeps control-bucket conversations on 3.8 and labels them as the concurrent control', async () => {
    stubEnv(CANARY_ON);
    const f = fixture();
    await responseClient(f.client, 'slack', undefined, selectResponseModel(CONTROL_AT_5))
      .processMessage('Hello', [], undefined, undefined, f.options);
    expect(f.controlTransport.dispatch.mock.calls[0][0].model).toBe(GOOGLE_RESPONSE_MODEL);
    expect(f.canaryTransport.dispatch).not.toHaveBeenCalled();
    expect(completionLogs()).toEqual([expect.objectContaining({ response_model: GOOGLE_RESPONSE_MODEL, canary_arm: 'control' })]);
  });

  it('keeps MCP, which has no conversation id, on 3.8 even at 100 percent', async () => {
    stubEnv({ ...CANARY_ON, ADDIE_GEMINI_RESPONSE_CANARY_PERCENT: '100' });
    const f = fixture();
    await responseClient(f.client, 'mcp', undefined, selectResponseModel(null))
      .processMessage('Hello', [], undefined, undefined, f.options);
    expect(f.controlTransport.dispatch.mock.calls[0][0].model).toBe(GOOGLE_RESPONSE_MODEL);
    expect(completionLogs()).toEqual([expect.objectContaining({ surface: 'mcp', canary_arm: 'unbucketed' })]);
  });

  it('returns each parallel call\'s signature unchanged and never copies one onto a sibling call', async () => {
    stubEnv(CANARY_ON);
    const f = fixture([], [receipt(HYDROGEN, [call('call-1', 'sig-first'), call('call-2')]), receipt(HYDROGEN)]);
    const response = await responseClient(f.client, 'web', undefined, selectResponseModel(CANARY_AT_5))
      .processMessage('Find two docs', [], undefined, undefined, f.options);
    expect(response.model_execution).toMatchObject({ model: HYDROGEN });
    expect(f.read).toHaveBeenCalledTimes(2);
    const continuation = f.canaryTransport.dispatch.mock.calls[1][0];
    const modelTurn = (continuation.contents as Array<{ role: string; parts: Part[] }>).find(content => content.role === 'model')!;
    const calls = modelTurn.parts.filter(part => part.functionCall);
    expect(calls).toEqual([call('call-1', 'sig-first'), call('call-2')]);
    expect(calls[1]).not.toHaveProperty('thoughtSignature');
  });

  it('emits content-free telemetry fields for comparing the arms', async () => {
    stubEnv(CANARY_ON);
    const f = fixture([], [receipt(HYDROGEN, [call('call-1', 'sig')]), receipt(HYDROGEN)]);
    await responseClient(f.client, 'email', undefined, selectResponseModel(CANARY_AT_5))
      .processMessage('A private question about invoice 42', [], undefined, undefined, f.options);
    const [fields] = completionLogs();
    expect(fields).toMatchObject({
      surface: 'email', provider: 'gemini', automaticFallback: false,
      response_model: HYDROGEN, canary_arm: 'canary',
      tool_calls: 1, tool_errors: 0, empty_response: false, output_truncation_source: null, flagged: false,
      model_execution: expect.objectContaining({ model: HYDROGEN }),
    });
    expect(fields.iterations).toEqual(expect.any(Number));
    expect(fields.total_llm_ms).toEqual(expect.any(Number));
    const logged = JSON.stringify(mocks.info.mock.calls);
    expect(logged).not.toContain('invoice 42');
    expect(logged).not.toContain('Verified answer.');
    expect(logged).not.toContain(CANARY_AT_5);
  });
});

describe('circuit labels', () => {
  const failure = () => Object.assign(new Error('unavailable'), { status: 503 });

  it('leaves the shared circuit\'s logs and alert sources unchanged', () => {
    const shared = new ProviderHealthController({ failureThreshold: 1 });
    shared.recordFailure('google', 'chat', failure());
    expect(mocks.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'provider_circuit_opened' }), expect.any(String));
    expect(mocks.warn.mock.calls.find(([fields]) => fields?.event === 'provider_circuit_opened')?.[0]).not.toHaveProperty('circuit');
    expect(mocks.notifySystemError).toHaveBeenCalledWith(expect.objectContaining({ source: 'google-chat-circuit-open' }));
    expect(mocks.notifySystemError.mock.calls[0][0].errorMessage).not.toContain('circuit=');
  });

  it('labels a billing exhaustion on the canary circuit', () => {
    const canary = new ProviderHealthController({ failureThreshold: 1, label: 'response_canary' });
    canary.recordFailure('google', 'chat', Object.assign(new Error('billing'), { status: 402 }));
    expect(mocks.notifySystemError).toHaveBeenCalledWith(expect.objectContaining({
      source: 'google-response_canary-billing-exhausted',
    }));
  });
});

describe('fallback and circuit isolation in the canary arm', () => {
  it.each(['json', 'stream'] as const)('falls back to Sonnet before any action, exactly as the control arm does (%s)', async delivery => {
    stubEnv({ ...CANARY_ON, ADDIE_RESPONSE_AUTOMATIC_FALLBACK: 'true' });
    const f = fixture([], [unavailable()]);
    const selected = responseClient(f.client, 'slack', undefined, selectResponseModel(CANARY_AT_5));
    const response = delivery === 'json'
      ? await selected.processMessage('Hello', [], undefined, undefined, f.options)
      : (await collect(selected.processMessageStream('Hello', [], undefined, f.options))).find(event => event.type === 'done')?.response;
    expect(response?.model_execution).toMatchObject({
      requested_provider: 'google', requested_model: HYDROGEN,
      provider: 'anthropic', model: AddieModelConfig.chat, model_resolution: 'fallback', fallback_reason: 'primary_unavailable',
    });
    const sonnetOptions = delivery === 'json' ? f.fallback.mock.calls[0]?.[4] : f.fallbackStream.mock.calls[0]?.[3];
    expect(sonnetOptions).toMatchObject({ modelOverride: AddieModelConfig.chat, directToolSession: undefined });
    expect(mocks.warn).toHaveBeenCalledWith(expect.objectContaining({
      event: 'addie_response_provider_failure', canary_arm: 'canary', response_model: HYDROGEN, reason: 'provider_error',
    }), expect.any(String));
  });

  it('does not fall back when automatic fallback is off, as in the control arm', async () => {
    stubEnv(CANARY_ON);
    const f = fixture([], [unavailable()]);
    await expect(responseClient(f.client, 'web', undefined, selectResponseModel(CANARY_AT_5))
      .processMessage('Hello', [], undefined, undefined, f.options)).rejects.toThrow('Addie response provider unavailable');
    expect(f.fallback).not.toHaveBeenCalled();
  });

  it('never restarts a reserved action on Sonnet in the canary arm', async () => {
    stubEnv({ ...CANARY_ON, ADDIE_RESPONSE_AUTOMATIC_FALLBACK: 'true' });
    const f = fixture([], [
      receipt(HYDROGEN, [{ functionCall: { id: 'invoice', name: 'send_invoice', args: {} }, thoughtSignature: 'sig' }]),
      unavailable(),
    ]);
    await expect(responseClient(f.client, 'web', undefined, selectResponseModel(CANARY_AT_5))
      .processMessage('Send it', [], undefined, undefined, f.options)).rejects.toThrow('after an action reservation');
    expect(f.action).toHaveBeenCalledOnce();
    expect(f.fallback).not.toHaveBeenCalled();
  });

  it('refuses a canary answer that does not come back as Hydrogen, falling back like any provider failure', async () => {
    stubEnv({ ...CANARY_ON, ADDIE_RESPONSE_AUTOMATIC_FALLBACK: 'true' });
    const f = fixture([], [receipt(GOOGLE_RESPONSE_MODEL)]);
    const response = await responseClient(f.client, 'web', undefined, selectResponseModel(CANARY_AT_5))
      .processMessage('Hello', [], undefined, undefined, f.options);
    expect(response.model_execution).toMatchObject({ provider: 'anthropic', requested_model: HYDROGEN, model_resolution: 'fallback' });
  });

  it('keeps its own Google circuit, so canary failures do not open the control model\'s circuit', async () => {
    stubEnv({ ...CANARY_ON, ADDIE_RESPONSE_AUTOMATIC_FALLBACK: 'true' });
    const f = fixture([receipt(GOOGLE_RESPONSE_MODEL)], Array.from({ length: 5 }, unavailable));
    for (let i = 0; i < 5; i++) {
      const response = await responseClient(f.client, 'slack', undefined, selectResponseModel(CANARY_AT_5))
        .processMessage('Hello', [], undefined, undefined, f.options);
      expect(response.model_execution).toMatchObject({ provider: 'anthropic', model_resolution: 'fallback' });
    }
    expect(f.health.acquire('google', 'chat')).toMatchObject({ allowed: true, status: 'healthy' });
    // The canary's circuit did open, and says so under its own label.
    expect(mocks.warn).toHaveBeenCalledWith(expect.objectContaining({
      event: 'provider_circuit_opened', provider: 'google', service: 'chat', circuit: 'response_canary',
    }), expect.any(String));
    expect(mocks.notifySystemError).toHaveBeenCalledWith(expect.objectContaining({
      source: 'google-chat-response_canary-circuit-open',
      errorMessage: expect.stringContaining('circuit=response_canary'),
    }));
    const control = await responseClient(f.client, 'slack', undefined, selectResponseModel(CONTROL_AT_5))
      .processMessage('Hello', [], undefined, undefined, f.options);
    expect(control.model_execution).toMatchObject({ provider: 'google', model: GOOGLE_RESPONSE_MODEL, model_resolution: 'exact' });
  });
});
