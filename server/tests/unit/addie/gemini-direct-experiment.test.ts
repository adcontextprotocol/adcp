import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerateContentParameters, GenerateContentResponse, Part } from '@google/genai';

const mocks = vi.hoisted(() => ({
  query: vi.fn(), recordCost: vi.fn(), checkCostCap: vi.fn(), notifyToolError: vi.fn(),
  logError: vi.fn(),
}));
vi.mock('../../../src/logger.js', () => {
  const logger = { error: mocks.logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn(), child: () => logger };
  return { logger, createLogger: () => logger };
});
vi.mock('../../../src/db/client.js', () => ({ query: mocks.query }));
vi.mock('../../../src/db/addie-db.js', () => ({ AddieDatabase: class {} }));
vi.mock('../../../src/addie/error-notifier.js', () => ({
  notifySystemError: vi.fn(), notifyToolError: mocks.notifyToolError,
}));
vi.mock('../../../src/addie/config-version.js', () => ({ getCurrentConfigVersionId: vi.fn().mockResolvedValue(123) }));
vi.mock('../../../src/addie/rules/index.js', () => ({
  loadCoreRules: () => 'You are Addie.', loadScopedRules: () => '',
  loadConstraintRules: () => 'Use tools honestly.', loadResponseStyle: () => 'Answer clearly.',
  invalidateRulesCache: vi.fn(),
}));
vi.mock('../../../src/addie/claude-cost-tracker.js', () => ({
  recordCost: mocks.recordCost, checkCostCap: mocks.checkCostCap,
  releaseCertificationReserve: vi.fn(), renewCertificationReserve: vi.fn(),
  formatCapExceededMessage: () => 'Daily cap reached.',
}));

import { AddieClaudeClient, type AddieResponse, type ProcessMessageOptions, type RequestTools, type StreamEvent } from '../../../src/addie/claude-client.js';
import { GoogleGenerateContentProvider, GOOGLE_RESPONSE_MODEL } from '../../../src/addie/model-providers/google-generate-content-provider.js';
import { collectModelResponse } from '../../../src/addie/model-providers/events.js';
import { createGeminiDirectTools } from '../../../src/addie/gemini-direct-tools.js';
import {
  GEMINI_HYDROGEN_PRIMARY_POLICY,
  GEMINI_PRIMARY_POLICY,
  geminiAnonymousWebAssignment,
  geminiDirectAssignment,
  getGeminiDirectResults,
  prepareGeminiDirectTurn,
} from '../../../src/addie/gemini-direct-experiment.js';
import { AddieModelConfig } from '../../../src/config/models.js';
import { ADMIN_ANALYTICS_TOOL } from '../../../src/addie/mcp/admin-analytics.js';
import { getToolsForSets, getValidToolSetNames, TOOL_SETS } from '../../../src/addie/tool-sets.js';
import { MAX_OUTPUT_LENGTH } from '../../../src/addie/security.js';
import { responseClient } from '../../../src/addie/response-client.js';
import { selectResponseModel } from '../../../src/addie/response-provider-policy.js';

function receipt(parts: Part[], id = 'google-response'): GenerateContentResponse {
  return {
    responseId: id, modelVersion: GOOGLE_RESPONSE_MODEL,
    candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10, thoughtsTokenCount: 5 },
  } as GenerateContentResponse;
}
const call = (name: string, args: Record<string, unknown> = {}, id = `call-${name}`): Part => ({
  functionCall: { id, name, args }, thoughtSignature: 'opaque-signature',
});
const answer: AddieResponse = {
  text: 'The full workflow answered.', tools_used: [], tool_executions: [],
  model_execution: { source: 'provider', requested_provider: 'anthropic', requested_model: AddieModelConfig.chat,
    provider: 'anthropic', model: AddieModelConfig.chat, model_resolution: 'exact', fallback_reason: null },
};
const options: ProcessMessageOptions = { costScope: { userId: 'user-test', tier: 'member_free' } };

function fixture(responses: (GenerateContentResponse | GenerateContentResponse[])[]) {
  const dispatch = vi.fn(async function* (_payload: GenerateContentParameters) {
    const next = responses.shift();
    if (!next) throw new Error('No response');
    yield* Array.isArray(next) ? next : [next];
  });
  const provider = GoogleGenerateContentProvider.forProductionResponses('unused', {
    models: { generateContent: vi.fn(), generateContentStream: async (payload: GenerateContentParameters) => dispatch(payload) },
  });
  const client = new AddieClaudeClient('unused');
  const handlers = new Map(['search_docs', 'get_schema', 'get_recent_news', 'send_invoice'].map(name => [name, vi.fn().mockResolvedValue('A verified fact.')]));
  for (const [name, handler] of handlers) client.registerTool({ name, description: name, input_schema: { type: 'object', properties: {} } }, handler);
  const fork = client.forkForGeminiDirect(provider);
  vi.spyOn(client, 'forkForGeminiDirect').mockReturnValue(fork);
  const control = vi.spyOn(client, 'processMessageStream').mockImplementation(async function* (_message, _history, _tools, processOptions) {
    processOptions?.onUsageAccounted?.({ provider: 'anthropic', model: AddieModelConfig.chat, usage: { inputTokens: 5, outputTokens: 3 } });
    yield { type: 'text', text: answer.text };
    yield { type: 'done', response: answer };
  });
  const getControlTools = vi.fn().mockResolvedValue({
    requestTools: { tools: [], handlers: new Map() }, selectedToolSets: ['knowledge'],
    allowedToolNames: ['search_docs'], unavailableHint: 'Control catalog.', routerMs: 123,
  });
  const input = {
    client, userId: 'user-test', isAdmin: true, threadId: 'thread-test', hasPriorAssistant: false,
    startedAt: Date.now(), requestTools: { tools: [], handlers: new Map() } as RequestTools,
    baseRequestContext: 'Trusted member context.', getControlTools,
  };
  return { client, fork, provider, dispatch, handlers, control, input, getControlTools };
}

async function run(
  input: Parameters<typeof prepareGeminiDirectTurn>[0],
  overrides: ProcessMessageOptions = {},
  stages?: { relationshipAnalyticsScheduleMs?: number; memberContextMs: number; workosContextMs?: number; experimentRoutingMs: number; preProviderMs: number },
) {
  const turn = await prepareGeminiDirectTurn(input);
  if (stages) turn.experiment?.recordPreProviderStages(stages);
  const events: StreamEvent[] = [];
  for await (const event of turn.client.processMessageStream('Help with AdCP.', [], turn.selection?.requestTools, {
    ...options, allowedToolNames: turn.selection?.allowedToolNames, selectedToolSetNames: turn.selection?.selectedToolSets, ...overrides,
  })) events.push(event);
  return { turn, events, response: events.find(event => event.type === 'done')?.response };
}

beforeEach(() => {
  vi.stubEnv('ADDIE_RESPONSE_PROVIDER', 'gemini');
  vi.stubEnv('ADDIE_RESPONSE_AUTOMATIC_FALLBACK', 'true');
  vi.stubEnv('ADDIE_GEMINI_DIRECT_MODE', 'staff');
  vi.stubEnv('GEMINI_API_KEY', 'unused');
  vi.stubEnv('ANONYMOUS_SESSION_CAPABILITY_SECRET', 'test-anonymous-assignment-secret-that-is-at-least-32-bytes');
  mocks.recordCost.mockReset().mockResolvedValue(undefined);
  mocks.checkCostCap.mockReset().mockResolvedValue({ ok: true });
  mocks.notifyToolError.mockReset();
  mocks.logError.mockReset();
  const assignments = new Map<string, unknown>();
  mocks.query.mockReset().mockImplementation(async (sql: string, parameters: unknown[]) => {
    if (sql.startsWith('UPDATE addie_threads')) {
      const thread = String(parameters[0]);
      if (!assignments.has(thread) && parameters[2] !== null) {
        assignments.set(thread, JSON.parse(String(parameters[2])));
      }
      return { rows: [{ assignment: assignments.get(thread) }] };
    }
    return { rows: [] };
  });
});
afterEach(() => vi.unstubAllEnvs());

describe('Gemini Direct production integration', () => {
  it('includes safe adapter receipts in streaming alerts without exposing provider errors', async () => {
    const f = fixture([]);
    f.dispatch.mockImplementation(async function* () {
      throw Object.assign(new Error('private provider request payload'), { status: 400 });
    });
    const { response } = await run(f.input);
    expect(response?.text).toBe(answer.text);
    expect(f.control).toHaveBeenCalledOnce();
    expect(mocks.logError).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'google', model: GOOGLE_RESPONSE_MODEL, kind: 'provider_transport', httpStatus: 400,
    }), 'Addie Stream: Error during streaming');
    expect(JSON.stringify(mocks.logError.mock.calls)).not.toContain('private provider request payload');
  });

  it('reports exact recovery, observed containment, unresolved errors, and historical coverage separately', async () => {
    const results = await getGeminiDirectResults();
    const sql = String(mocks.query.mock.calls.at(-1)?.[0]);
    expect(sql).toContain('median_pre_provider_ms');
    expect(sql).toContain('p95_provider_ms');
    expect(sql).toContain('relationship_analytics_pending');
    expect(sql).toContain('recovered_tool_errors');
    expect(sql).toContain('unrecovered_tool_errors');
    expect(sql).toContain('SUM(contained_tool_errors)::int AS contained_tool_errors');
    expect(sql).toContain('SUM(unrecovered_tool_errors - contained_tool_errors)::int AS unresolved_tool_errors');
    expect(sql).toContain('SUM(tool_errors - recovered_tool_errors) FILTER (WHERE contained_tool_errors IS NULL)');
    expect(sql).toContain('tool_recovery_classified_turns');
    expect(results.tool_recovery_definitions.contained_tool_errors).toContain('not original-operation success');
  });

  it('reports 3.8 global-policy turns under their own cohort, apart from the 3.7 history (#9320)', async () => {
    expect(GEMINI_PRIMARY_POLICY).toBe('gemini-3.8-primary-v1');
    const results = await getGeminiDirectResults();
    expect(results.global_policy.experiment).toBe('gemini-3.8-primary-v1');
    expect(results.previous_global_policies).toEqual([
      { experiment: 'gemini-3.7-primary-v1', cohorts: [] },
    ]);
    const reported = mocks.query.mock.calls.map(([, parameters]) => (parameters as unknown[] | undefined)?.[0]);
    expect(reported).toEqual(expect.arrayContaining(['gemini-3.8-primary-v1', 'gemini-3.7-primary-v1']));
  });

  it.each([
    // A turn that starts before the 2027 price change keeps the 2026 rate
    // even when it is persisted afterwards; one that starts after gets 2027.
    ['2026-12-31T23:59:59.000Z', 4_500_000],
    ['2027-01-01T00:00:01.000Z', 9_000_000],
  ] as const)('prices a Gemini 3.8 turn that started at %s at the rate in force then', async (startedAt, micros) => {
    const f = fixture([]);
    const turn = await prepareGeminiDirectTurn({ ...f.input, startedAt: Date.parse(startedAt) });
    turn.experiment?.options().onUsageAccounted?.({
      provider: 'google', model: GOOGLE_RESPONSE_MODEL, usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    });
    await turn.experiment?.finish(answer);
    const finish = mocks.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE addie_chat_experiment_turns SET\n        completed_at'))!;
    expect(finish[1][5]).toBe(micros); // estimated_cost_micros
    expect(finish[1][6]).toBe(true); // usage_complete
  });

  it.each([
    ['complete answer', {}, false, 1],
    ['flagged answer', { flagged: true }, false, 0],
    ['empty answer', { text: ' ' }, false, 0],
    ['truncated answer', { output_truncation: { source: 'provider_output_limit' as const } }, false, 0],
    ['failed turn', {}, true, 0],
  ])('persists conservative containment for a %s', async (_label, overrides, failed, expectedContained) => {
    const f = fixture([]);
    const turn = await prepareGeminiDirectTurn(f.input);
    const toolExecutions: AddieResponse['tool_executions'] = [
      {
        tool_name: 'call_adcp_task', parameters: { task: 'request_proposals', agent_url: 'https://agent.example/mcp' },
        result: 'Unsupported.', is_error: true, duration_ms: 1, sequence: 1,
        normalized_result: { status: 'invalid_input', user_summary: 'Unsupported.', source: 'structured',
          telemetry: { operation: 'request_proposals', error_category: 'validation' } },
      },
      {
        tool_name: 'call_adcp_task', parameters: { task: 'get_products', agent_url: 'https://agent.example/mcp' },
        result: 'Products.', is_error: false, duration_ms: 1, sequence: 2,
        normalized_result: { status: 'ok', user_summary: 'Products.', source: 'structured', telemetry: { operation: 'get_products' } },
      },
    ];
    await turn.experiment?.finish({ ...answer, tool_executions: toolExecutions, ...overrides }, undefined, failed);
    const finish = mocks.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE addie_chat_experiment_turns SET\n        completed_at'))!;
    expect(finish[1][11]).toBe(1); // total errors
    expect(finish[1].slice(29, 32)).toEqual([0, 1, expectedContained]); // exact, unrecovered, contained
  });

  it('keeps exactly recovered errors out of the contained/unresolved partition', async () => {
    const f = fixture([]);
    const turn = await prepareGeminiDirectTurn(f.input);
    await turn.experiment?.finish({ ...answer, tool_executions: [{
      tool_name: 'call_adcp_task', parameters: { task: 'get_products', agent_url: 'https://agent.example/mcp' },
      result: 'Correct the request.', is_error: true, duration_ms: 1, sequence: 1,
      normalized_result: { status: 'invalid_input', user_summary: 'Correct the request.', source: 'structured',
        telemetry: { operation: 'get_products', error_category: 'validation', recovered_by_later_success: true } },
    }] });
    const finish = mocks.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE addie_chat_experiment_turns SET\n        completed_at'))!;
    expect(finish[1].slice(29, 32)).toEqual([1, 0, 0]);
  });

  it('persists preparation, provider, tool, and relationship stage timing separately', async () => {
    const f = fixture([receipt([{ text: 'Prepared response.' }])]);
    const stages = { relationshipAnalyticsScheduleMs: 2, memberContextMs: 91, workosContextMs: 55, experimentRoutingMs: 13, preProviderMs: 140 };
    const result = await run(f.input, {}, stages);
    await result.turn.experiment?.recordRelationshipAnalytics({ outcome: 'completed', processingMs: 109_000 });

    const finish = mocks.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE addie_chat_experiment_turns SET\n        completed_at'))!;
    expect(finish[1].slice(22, 29)).toEqual([2, 91, 55, 13, 140, expect.any(Number), expect.any(Number)]);
    const relationship = mocks.query.mock.calls.find(([sql]) => sql.includes('relationship_analytics_processing_ms'))!;
    expect(relationship[1]).toEqual([expect.any(String), 109_000, 'completed']);
  });

  it('keeps registration available after loading a different tool group during intake', async () => {
    const f = fixture([
      receipt([call('load_tool_group', { group: 'industry_research' })]),
      receipt([call('save_agent', { agent_url: 'https://sales.streamhaus.example/mcp', type: 'sales', configure_auth_in_dashboard: true })]),
      receipt([{ text: 'Registered. Enter credentials on your agent card.' }]),
    ]);
    const save = vi.fn().mockResolvedValue('Saved agent registration. Configure authentication on the dashboard.');
    const reserve = vi.fn();
    const result = await run({ ...f.input, isAdmin: false, modelPreference: 'gemini', activeAgentRegistration: true,
      requestTools: {
        tools: [{ name: 'save_agent', description: 'Register', input_schema: { type: 'object', properties: {} } }],
        handlers: new Map([['save_agent', save]]),
      },
    }, { reserveSideEffect: reserve });
    expect(JSON.stringify(f.dispatch.mock.calls[0][0].config?.tools)).toContain('save_agent');
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ configure_auth_in_dashboard: true }));
    expect(reserve).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'save_agent' }));
    expect(result.response?.tool_executions?.find(execution => execution.tool_name === 'save_agent')?.is_error).toBe(false);
    expect(f.getControlTools).not.toHaveBeenCalled();
    expect(f.control).not.toHaveBeenCalled();
  });

  it('lists and resolves an authorized escalation on Gemini without routing or Sonnet', async () => {
    const f = fixture([
      receipt([call('list_escalations', { status: 'open' })]),
      receipt([call('resolve_escalation', { escalation_id: 583 })], 'resolve'),
      receipt([{ text: 'Escalation 583 was resolved and the user was notified.' }], 'answer'),
    ]);
    const list = vi.fn().mockResolvedValue('{"escalations":[{"id":583,"status":"open"}]}');
    const resolve = vi.fn().mockResolvedValue(JSON.stringify({ success: true, status: 'resolved', escalation_id: 583, notification_sent: true, notification_channel: 'email' }));
    const reserve = vi.fn();
    const requestTools = {
      tools: ['list_escalations', 'resolve_escalation'].map(name => ({ name, description: name, input_schema: { type: 'object', properties: {} } })),
      handlers: new Map([['list_escalations', list], ['resolve_escalation', resolve]]),
    };
    const result = await run({ ...f.input, requestTools, modelPreference: 'gemini' }, { reserveSideEffect: reserve });
    expect(result.response?.model_execution).toMatchObject({ provider: 'google', fallback_reason: null });
    expect(list).toHaveBeenCalledExactlyOnceWith({ status: 'open' });
    expect(resolve).toHaveBeenCalledExactlyOnceWith({ escalation_id: 583 });
    expect(result.response?.text).toBe('Escalation #583 is marked as resolved. The user notification was sent via email.');
    expect(reserve).toHaveBeenCalledExactlyOnceWith({ toolName: 'resolve_escalation', parameters: { escalation_id: 583 } });
    expect(f.getControlTools).not.toHaveBeenCalled();
    expect(f.control).not.toHaveBeenCalled();
    expect(JSON.stringify(f.dispatch.mock.calls)).not.toContain('handoff_to_addie');
    const outcome = mocks.query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE addie_chat_experiment_turns')).at(-1)?.[1];
    expect(outcome[3]).toBe(0);
    expect(outcome[7]).toBeNull();
  });

  it('includes the Luna router cost in a complete Sonnet comparison record', async () => {
    vi.stubEnv('ADDIE_RESPONSE_PROVIDER', 'sonnet');
    const f = fixture([]);
    f.getControlTools.mockResolvedValue({
      requestTools: { tools: [], handlers: new Map() }, selectedToolSets: ['knowledge'],
      allowedToolNames: ['search_docs'], routerMs: 123, routerUsageComplete: true,
      routerUsage: { provider: 'openai', model: 'gpt-5.6-luna', usage: { inputTokens: 1000, outputTokens: 0 } },
    });
    await run({ ...f.input, modelPreference: 'sonnet' });
    const update = mocks.query.mock.calls.find(([sql]) => sql.startsWith('UPDATE addie_chat_experiment_turns'))!;
    expect(update).toBeDefined();
    expect(update[1][3]).toBe(123);
    expect(update[1][5]).toBeGreaterThan(200); // $0.0002 router plus Sonnet
    expect(update[1][6]).toBe(true);
    expect(JSON.parse(String(update[1][12]))).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'openai', model: 'gpt-5.6-luna' }),
      expect.objectContaining({ provider: 'anthropic', model: AddieModelConfig.chat }),
    ]));
  });

  it('applies global Gemini to a non-admin without enrolling their thread or granting admin tools', async () => {
    const f = fixture([receipt([call('query_admin_analytics')]), receipt([{ text: 'Admin access required.' }])]);
    const analytics = vi.fn();
    const result = await run({ ...f.input, isAdmin: false, modelPreference: 'gemini',
      requestTools: { tools: [ADMIN_ANALYTICS_TOOL], handlers: new Map([[ADMIN_ANALYTICS_TOOL.name, analytics]]) } });
    expect(result.response?.model_execution.provider).toBe('google');
    expect(analytics).not.toHaveBeenCalled();
    expect(f.getControlTools).not.toHaveBeenCalled();
    expect(mocks.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE addie_threads'))).toBe(false);
    expect(mocks.query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO addie_chat_experiment_turns'))?.[1].slice(4, 7))
      .toEqual(['gemini', 'eligible', null]);
  });

  it('rolls back to Sonnet and resumes Gemini without replacing the historical assignment', async () => {
    const f = fixture([receipt([{ text: 'First Gemini answer.' }]), receipt([{ text: 'Default Gemini answer.' }])]);
    await run(f.input);
    vi.stubEnv('ADDIE_RESPONSE_PROVIDER', 'sonnet');
    const sonnet = await run({ ...f.input, hasPriorAssistant: true, modelPreference: 'sonnet' });
    expect(sonnet.response?.model_execution.provider).toBe('anthropic');
    expect(f.control).toHaveBeenCalledOnce();
    vi.stubEnv('ADDIE_RESPONSE_PROVIDER', 'gemini');
    const restored = await run({ ...f.input, hasPriorAssistant: true, modelPreference: 'default' });
    expect(restored.response?.model_execution.provider).toBe('google');
    expect(mocks.query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE addie_threads'))).toHaveLength(0);
    expect(mocks.query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO addie_chat_experiment_turns'))
      .map(([, args]) => args.slice(4, 6))).toEqual([['gemini', 'eligible'], ['control', 'existing'], ['gemini', 'existing']]);
  });

  it.each(['rollback', 'missing_key'])('honors global rollback or enabled emergency fallback: %s', async mode => {
    if (mode === 'rollback') vi.stubEnv('ADDIE_RESPONSE_PROVIDER', 'sonnet');
    else vi.stubEnv('GEMINI_API_KEY', '');
    const f = fixture([]);
    const result = await run({ ...f.input, modelPreference: 'gemini' });
    expect(result.response?.model_execution.provider).toBe('anthropic');
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.client.forkForGeminiDirect).not.toHaveBeenCalled();
    expect(result.response?.model_execution.model_resolution).toBe(mode === 'rollback' ? 'exact' : 'fallback');
  });

  it('leaves isolated evaluation execution outside the global response policy', async () => {
    const f = fixture([]);
    await run({ ...f.input, evaluation: true, modelPreference: 'gemini' });
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('retains normal cost admission on explicit Gemini turns', async () => {
    mocks.checkCostCap.mockResolvedValue({ ok: false, reason: 'cap_exceeded' });
    const f = fixture([]);
    const result = await run({ ...f.input, modelPreference: 'gemini' });
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(result.response?.text).toBe('Daily cap reached.');
  });

  it('preserves Markdown and version numbers across real shared-loop stream fragments', async () => {
    const text = 'In AdCP 3.2 (3.2.0-rc.1), **Reliable Reporting** has three tiers.\n\n'
      + '- **Core**: Poll `get_media_buy_delivery` and use `reporting_webhook`.\n'
      + '- **Managed Delivery**: Adds file delivery.\n'
      + '- **Reconciled Billing**: Adds receipts.\n\n'
      + 'Enable `media_buy.reporting_delivery` with version `"1.0"`.';
    const streamed = (parts: Part[], id: string) => parts.map((part, index) => {
      const chunk = receipt([part], id);
      if (index < parts.length - 1) {
        delete chunk.candidates![0].finishReason;
        delete chunk.usageMetadata;
      }
      return chunk;
    });
    const toolParts = [{ text: '', thoughtSignature: 'signed-empty' }, call('search_docs')];
    // Single-character chunks include whitespace-only deltas and split every
    // Markdown delimiter, API identifier, and decimal/version number.
    const f = fixture([
      streamed(toolParts, 'lookup'),
      streamed(Array.from(text, text => ({ text })), 'answer'),
    ]);
    const result = await run(f.input);
    expect(result.response?.text).toBe(text);
    expect(result.events.filter(event => event.type === 'text').map(event => event.text).join('')).toBe(text);
    expect(f.handlers.get('search_docs')).toHaveBeenCalledOnce();
    expect(f.dispatch.mock.calls[1][0].contents).toEqual(expect.arrayContaining([
      { role: 'model', parts: toolParts },
    ]));
  });

  it('records provider output limits without classifying the experiment turn as failed', async () => {
    const partial = receipt([{ text: 'A useful partial answer.' }], 'provider-output-limit');
    partial.candidates![0].finishReason = 'MAX_TOKENS';
    const f = fixture([partial]);

    const result = await run(f.input);

    expect(result.response).toMatchObject({
      flagged: false,
      flag_reason: 'Response truncated: MAX_TOKENS',
      output_truncation: {
        source: 'provider_output_limit',
        provider_reason: 'MAX_TOKENS',
      },
    });
    const outcome = mocks.query.mock.calls
      .filter(([sql]) => sql.startsWith('UPDATE addie_chat_experiment_turns'))
      .at(-1)?.[1];
    expect(outcome[10]).toBe(false);
    expect(outcome.slice(18, 22)).toEqual([
      'provider_output_limit', 'MAX_TOKENS', 24, 58,
    ]);
  });

  it('persists local character shaping as a distinct typed truncation', async () => {
    const original = `${'A'.repeat(MAX_OUTPUT_LENGTH - 20)}. ${'B'.repeat(100)}.`;
    const f = fixture([receipt([{ text: original }], 'local-output-limit')]);

    const result = await run(f.input);

    expect(result.response?.output_truncation).toMatchObject({
      source: 'local_character_limit',
      original_length: original.length,
    });
    const outcome = mocks.query.mock.calls
      .filter(([sql]) => sql.startsWith('UPDATE addie_chat_experiment_turns'))
      .at(-1)?.[1];
    expect(outcome[18]).toBe('local_character_limit');
    expect(outcome[19]).toBeNull();
    expect(outcome[20]).toBe(original.length);
    expect(outcome[21]).toBeLessThanOrEqual(MAX_OUTPUT_LENGTH);
  });

  it('executes real shared-loop tools with production accounting and skips the router', async () => {
    const f = fixture([receipt([call('search_docs')]), receipt([{ text: 'A verified fact.' }], 'answer')]);
    const result = await run(f.input);
    expect(result.response?.model_execution).toMatchObject({ source: 'provider', provider: 'google', model: GOOGLE_RESPONSE_MODEL });
    expect(f.handlers.get('search_docs')).toHaveBeenCalledOnce();
    expect(f.dispatch).toHaveBeenCalledTimes(2);
    expect(f.dispatch.mock.calls[0][0].config?.thinkingConfig?.thinkingLevel).toBe('LOW');
    expect(f.dispatch.mock.calls[0][0].config?.maxOutputTokens).toBe(8_192);
    expect(f.getControlTools).not.toHaveBeenCalled();
    expect(f.control).not.toHaveBeenCalled();
    expect(mocks.recordCost).toHaveBeenCalledExactlyOnceWith('user-test', expect.objectContaining({ provider: 'google', usage: { inputTokens: 40, outputTokens: 30, reasoningTokens: 10 } }));
    const second = f.dispatch.mock.calls[1][0] as GenerateContentParameters;
    expect(second.config?.systemInstruction).toBe(f.dispatch.mock.calls[0][0].config?.systemInstruction);
    expect(second.config?.tools).toEqual(f.dispatch.mock.calls[0][0].config?.tools);
    expect(JSON.stringify(second.contents)).toContain('opaque-signature');
    expect(JSON.stringify(second.contents)).toContain('functionResponse');
  });

  it('extends only while tools make progress, then reserves a final answer at the hard ceiling', async () => {
    const successfulToolTurns = Array.from({ length: 16 }, (_, index) => receipt([
      call('search_docs', { query: `term-${index}` }, `call-search-docs-${index}`),
    ], `tool-${index}`));
    const f = fixture([
      ...successfulToolTurns,
      receipt([{ text: 'The completed lookups support this answer.' }], 'final-answer'),
    ]);

    const result = await run(f.input);

    expect(f.dispatch).toHaveBeenCalledTimes(17);
    expect(f.handlers.get('search_docs')).toHaveBeenCalledTimes(16);
    expect(result.response).toMatchObject({
      text: 'The completed lookups support this answer.',
      flagged: false,
      timing: { iterations: 17 },
    });
    const finalRequest = f.dispatch.mock.calls[16][0];
    expect(finalRequest.config?.tools).toBeUndefined();
    expect(finalRequest.config?.maxOutputTokens).toBe(8_192);
    expect(finalRequest.config?.systemInstruction).toContain('The bounded tool budget is exhausted.');
    expect(f.control).not.toHaveBeenCalled();
    const outcome = mocks.query.mock.calls
      .filter(([sql]) => sql.startsWith('UPDATE addie_chat_experiment_turns SET\n        completed_at'))
      .at(-1)?.[1];
    expect(outcome.slice(14, 18)).toEqual([17, 6, 1, 0]);
  });

  it('uses the reserved synthesis turn after progress stalls at an extended boundary', async () => {
    const f = fixture([
      receipt([call('search_docs')], 'successful-tool'),
      receipt([call('tool_not_in_catalog')], 'blocked-tool'),
      receipt([{ text: 'The first lookup succeeded; the later step could not be completed.' }], 'final-answer'),
    ]);

    const result = await run(f.input, { maxIterations: 1 });

    expect(f.dispatch).toHaveBeenCalledTimes(3);
    expect(f.handlers.get('search_docs')).toHaveBeenCalledOnce();
    expect(f.dispatch.mock.calls[2][0].config?.tools).toBeUndefined();
    expect(result.response).toMatchObject({
      text: 'The first lookup succeeded; the later step could not be completed.',
      flagged: false,
      timing: { iterations: 3 },
    });
  });

  it('reserves final synthesis without a progress extension after the processing budget is spent', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture([
        receipt([call('search_docs')], 'successful-slow-tool'),
        receipt([{ text: 'The completed slow lookup supports this answer.' }], 'final-answer'),
      ]);
      f.handlers.get('search_docs')!.mockImplementationOnce(async () => {
        vi.advanceTimersByTime(60_000);
        return 'A verified fact.';
      });

      const result = await run(f.input, { maxIterations: 1 });

      expect(f.dispatch).toHaveBeenCalledTimes(2);
      expect(f.handlers.get('search_docs')).toHaveBeenCalledOnce();
      expect(f.dispatch.mock.calls[1][0].config?.tools).toBeUndefined();
      expect(result.response).toMatchObject({
        text: 'The completed slow lookup supports this answer.',
        flagged: false,
        timing: { iterations: 2 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not extend the loop when its last tool request made no successful progress', async () => {
    const f = fixture([
      receipt([call('tool_not_in_catalog')], 'blocked-tool'),
    ]);

    const result = await run(f.input, { maxIterations: 1 });

    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(result.response).toMatchObject({
      flagged: true,
      flag_reason: 'Max tool iterations reached',
      timing: { iterations: 1 },
    });
    expect(f.control).not.toHaveBeenCalled();
  });

  it('rejects a tool request returned during the earned final-answer opportunity', async () => {
    const successfulToolTurns = Array.from({ length: 7 }, (_, index) => receipt([
      call('search_docs', {}, `call-search-docs-${index}`),
    ], `tool-${index}`));
    const f = fixture([
      ...successfulToolTurns,
      receipt([call('search_docs')], 'forbidden-final-tool'),
    ]);

    const result = await run(f.input, { maxIterations: 1 });

    expect(f.dispatch).toHaveBeenCalledTimes(8);
    expect(f.handlers.get('search_docs')).toHaveBeenCalledTimes(7);
    expect(f.dispatch.mock.calls[7][0].config?.tools).toBeUndefined();
    expect(result.response).toMatchObject({
      flagged: true,
      flag_reason: 'Max tool iterations reached',
      timing: { iterations: 8 },
    });
    expect(result.response?.tool_executions).toHaveLength(8);
    expect(result.response?.tool_executions.at(-1)).toMatchObject({
      tool_name: 'search_docs',
      is_error: true,
      blocked_by_policy: true,
    });
    expect(mocks.notifyToolError).not.toHaveBeenCalled();
    const outcome = mocks.query.mock.calls
      .filter(([sql]) => sql.startsWith('UPDATE addie_chat_experiment_turns SET\n        completed_at'))
      .at(-1)?.[1];
    expect(outcome.slice(14, 18)).toEqual([8, 6, 1, 1]);
  });

  it('loads authorized domains on demand without admitting an unbound admin handler', async () => {
    const f = fixture([
      receipt([call('load_tool_group', { group: 'industry_research' })]),
      receipt([call('get_recent_news')], 'news'), receipt([{ text: 'A verified fact.' }], 'answer'),
    ]);
    await run(f.input);
    const names = (index: number) => f.dispatch.mock.calls[index][0].config?.tools?.flatMap(tool => tool.functionDeclarations?.map(fn => fn.name) ?? []);
    expect(names(0)).not.toContain('get_recent_news');
    expect(names(1)).toContain('get_recent_news');
    expect(names(1)).not.toContain('send_invoice');
    expect(f.handlers.get('get_recent_news')).toHaveBeenCalledOnce();
    expect(f.handlers.get('send_invoice')).not.toHaveBeenCalled();
  });

  it('gives an authorized admin live counts on the first Gemini invocation without a handoff', async () => {
    const f = fixture([
      receipt([call('query_admin_analytics', { view: 'platform_stats' })]),
      receipt([{ text: 'There are 212 active paying memberships.' }], 'answer'),
    ]);
    const analytics = vi.fn().mockResolvedValue('{"memberships":{"active":212}}');
    f.input.requestTools = {
      tools: [ADMIN_ANALYTICS_TOOL],
      handlers: new Map([[ADMIN_ANALYTICS_TOOL.name, analytics]]),
    };
    const result = await run(f.input);
    const names = f.dispatch.mock.calls[0][0].config?.tools?.flatMap(tool => tool.functionDeclarations?.map(fn => fn.name) ?? []);
    expect(names).toContain('query_admin_analytics');
    expect(analytics).toHaveBeenCalledExactlyOnceWith({ view: 'platform_stats' });
    expect(result.response?.text).toBe('There are 212 active paying memberships.');
    expect(f.getControlTools).not.toHaveBeenCalled();
    expect(f.control).not.toHaveBeenCalled();
  });

  it('keeps authorized analytics available after loading a different group', async () => {
    const f = fixture([
      receipt([call('load_tool_group', { group: 'industry_research' })]),
      receipt([call('query_admin_analytics', { view: 'platform_stats' })], 'counts'),
      receipt([{ text: 'There are 212 active paying memberships.' }], 'answer'),
    ]);
    const analytics = vi.fn().mockResolvedValue('{"memberships":{"active":212}}');
    f.input.requestTools = {
      tools: [ADMIN_ANALYTICS_TOOL],
      handlers: new Map([[ADMIN_ANALYTICS_TOOL.name, analytics]]),
    };
    await run(f.input);
    expect(analytics).toHaveBeenCalledOnce();
    const names = f.dispatch.mock.calls[1][0].config?.tools?.flatMap(tool => tool.functionDeclarations?.map(fn => fn.name) ?? []);
    expect(names).toContain('query_admin_analytics');
    expect(names).toContain('get_recent_news');
    expect(names).not.toContain('send_invoice');
  });

  it('does not give an enrolled non-admin access to analytics even if supplied a handler', async () => {
    vi.stubEnv('ADDIE_GEMINI_DIRECT_MODE', 'eligible');
    vi.stubEnv('ADDIE_GEMINI_DIRECT_PERCENT', '100');
    const f = fixture([
      receipt([call('query_admin_analytics', { view: 'platform_stats' })]),
      receipt([{ text: 'This lookup needs administrator access.' }], 'answer'),
    ]);
    f.input.isAdmin = false;
    const analytics = vi.fn().mockResolvedValue('Must not run.');
    f.input.requestTools = {
      tools: [ADMIN_ANALYTICS_TOOL],
      handlers: new Map([[ADMIN_ANALYTICS_TOOL.name, analytics]]),
    };
    const result = await run(f.input);
    expect(analytics).not.toHaveBeenCalled();
    const names = f.dispatch.mock.calls[0][0].config?.tools?.flatMap(tool => tool.functionDeclarations?.map(fn => fn.name) ?? []);
    expect(names).not.toContain('query_admin_analytics');
    expect(result.response?.tool_executions[0]).toMatchObject({ tool_name: 'query_admin_analytics', is_error: true });
  });

  it('blocks a model calling an unloaded tool even when its handler exists', async () => {
    const f = fixture([receipt([call('get_recent_news')]), receipt([{ text: 'No news lookup was performed.' }], 'answer')]);
    const result = await run(f.input);
    expect(f.handlers.get('get_recent_news')).not.toHaveBeenCalled();
    expect(result.response?.tool_executions[0]).toMatchObject({ blocked_by_policy: true, is_error: true });
  });

  it('falls back on provider failure and records both providers without a capability handoff', async () => {
    const f = fixture([]);
    const result = await run(f.input);
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.getControlTools).toHaveBeenCalledOnce();
    expect(f.control).toHaveBeenCalledOnce();
    expect(result.response?.model_execution).toMatchObject({ requested_provider: 'google', provider: 'anthropic', model_resolution: 'fallback', fallback_reason: 'primary_unavailable' });
    expect(f.control.mock.calls[0][3]).toMatchObject({ modelOverride: AddieModelConfig.chat, directToolSession: undefined, allowedToolNames: ['search_docs'] });
    const outcome = mocks.query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE addie_chat_experiment_turns')).at(-1)?.[1];
    expect(outcome[7]).toBe('provider_error');
    expect(outcome[6]).toBe(false);
  });

  it('falls back after a failed continuation without losing settled usage or exposing a partial answer', async () => {
    const f = fixture([receipt([call('search_docs')])]);
    const result = await run(f.input);
    expect(result.response?.text).toBe(answer.text);
    expect(f.dispatch).toHaveBeenCalledTimes(2);
    expect(f.handlers.get('search_docs')).toHaveBeenCalledOnce();
    expect(mocks.recordCost).toHaveBeenCalledOnce();
    expect(result.events.filter(event => event.type === 'text')).toEqual([{ type: 'text', text: answer.text }]);
    const outcome = mocks.query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE addie_chat_experiment_turns')).at(-1)?.[1];
    expect(outcome[6]).toBe(false); // A failed dispatch may have unreported usage.
  });

  it('does not bypass cost admission through fallback', async () => {
    mocks.checkCostCap.mockResolvedValue({ ok: false });
    const f = fixture([]);
    const result = await run(f.input);
    expect(result.response?.model_execution).toMatchObject({ reason: 'cost_cap_exceeded' });
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.control).not.toHaveBeenCalled();
  });

  it.each(['no_reservation', 'reservation_failed', 'policy_denied'] as const)('preserves the action guard: %s', async failure => {
    const f = fixture([receipt([call('resolve_escalation')]), receipt([{ text: 'The action could not be completed.' }])]);
    const handler = vi.fn();
    const reserve = failure === 'reservation_failed' ? vi.fn().mockRejectedValue(new Error('Checkpoint unavailable')) : vi.fn();
    const result = await run({ ...f.input, requestTools: {
      tools: [{ name: 'resolve_escalation', description: 'Resolve', input_schema: { type: 'object' } }],
      handlers: new Map([['resolve_escalation', handler]]),
    } }, {
      ...(failure !== 'no_reservation' && { reserveSideEffect: reserve }),
      ...(failure === 'policy_denied' && { toolExecutionPolicy: async () => ({ allowed: false }) }),
    });
    expect(handler).not.toHaveBeenCalled();
    expect(result.response?.tool_executions[0]).toMatchObject({ blocked_by_policy: true, is_error: true });
    if (failure === 'policy_denied') expect(reserve).not.toHaveBeenCalled();
    expect(f.control).not.toHaveBeenCalled();
  });

  it.each([false, true])('never restarts on Sonnet after a reserved action (handler throws: %s)', async throws => {
    const f = fixture([receipt([call('resolve_escalation', { escalation_id: 583 })])]);
    const handler = throws ? vi.fn().mockRejectedValue(new Error('Outcome unknown')) : vi.fn().mockResolvedValue('{"status":"resolved"}');
    const result = await run({ ...f.input, requestTools: {
      tools: [{ name: 'resolve_escalation', description: 'Resolve', input_schema: { type: 'object' } }],
      handlers: new Map([['resolve_escalation', handler]]),
    } }, { reserveSideEffect: vi.fn() });
    expect(handler).toHaveBeenCalledOnce();
    expect(f.control).not.toHaveBeenCalled();
    expect(f.getControlTools).not.toHaveBeenCalled();
    expect(result.response).toBeUndefined();
    expect(result.events.filter(event => event.type === 'tool_end')).toHaveLength(1);
    expect(result.events.at(-1)).toMatchObject({ type: 'stream_error', tool_executions: [expect.objectContaining({ tool_name: 'resolve_escalation' })] });
    expect(result.events.filter(event => event.type === 'text')).toHaveLength(0);
    const outcome = mocks.query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE addie_chat_experiment_turns')).at(-1)?.[1];
    expect(outcome[7]).toBe('provider_error_after_action');
    expect(outcome[10]).toBe(true);
  });

  it('keeps durable retry policy and within-turn duplicate suppression on Gemini', async () => {
    const f = fixture([
      receipt([call('resolve_escalation', { escalation_id: 583 })]),
      receipt([call('resolve_escalation', { escalation_id: 583 })], 'duplicate'),
      receipt([{ text: 'The recorded outcome was retained.' }], 'answer'),
    ]);
    const handler = vi.fn().mockResolvedValue('{"status":"resolved"}');
    const reserve = vi.fn();
    const result = await run({ ...f.input, requestTools: {
      tools: [{ name: 'resolve_escalation', description: 'Resolve', input_schema: { type: 'object' } }],
      handlers: new Map([['resolve_escalation', handler]]),
    } }, { reserveSideEffect: reserve });
    expect(handler).toHaveBeenCalledOnce();
    expect(reserve).toHaveBeenCalledOnce();
    expect(result.response?.tool_executions[1]).toMatchObject({ blocked_by_policy: true, is_error: true });
    expect(f.control).not.toHaveBeenCalled();
  });

  it('stops before another provider call when the delivery checkpoint fails', async () => {
    const f = fixture([
      receipt([call('resolve_escalation', { escalation_id: 583 })]),
      receipt([call('resolve_escalation', { escalation_id: 584 })], 'must-not-run'),
    ]);
    const handler = vi.fn().mockResolvedValue('{"status":"resolved"}');
    const turn = await prepareGeminiDirectTurn({ ...f.input, requestTools: {
      tools: [{ name: 'resolve_escalation', description: 'Resolve', input_schema: { type: 'object' } }],
      handlers: new Map([['resolve_escalation', handler]]),
    } });
    await expect((async () => {
      for await (const event of turn.client.processMessageStream('Resolve the duplicates.', [], turn.selection?.requestTools, {
        ...options, allowedToolNames: turn.selection?.allowedToolNames, reserveSideEffect: vi.fn(),
      })) {
        if (event.type === 'tool_end') throw new Error('Delivery checkpoint failed');
      }
    })()).rejects.toThrow('Delivery checkpoint failed');
    expect(handler).toHaveBeenCalledOnce();
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.control).not.toHaveBeenCalled();
  });

  it.each([
    { type: 'image' as const, media_type: 'image/png', data: 'cG5n', filename: 'diagram.png' },
    { type: 'document' as const, media_type: 'application/pdf', data: 'cGRm', filename: 'deck.pdf' },
  ])('keeps uploaded $type input on the selected Gemini model', async attachment => {
    const f = fixture([receipt([{ text: 'I reviewed the attachment.' }])]);
    const result = await run(f.input, { inputAttachments: [attachment] });
    expect(result.response?.model_execution.provider).toBe('google');
    expect(JSON.stringify(f.dispatch.mock.calls[0][0].contents)).toContain('inlineData');
    expect(f.control).not.toHaveBeenCalled();
  });

  it.each([
    { activeCertificationKind: 'learning' as const },
    { sponsoredIntelligenceContextKind: 'session' as const },
  ])('keeps trusted active workflows on Gemini: %j', async context => {
    const f = fixture([receipt([{ text: 'Continuing your workflow.' }])]);
    const result = await run({ ...f.input, ...context });
    expect(result.response?.model_execution.provider).toBe('google');
    expect(f.getControlTools).not.toHaveBeenCalled();
    expect(f.control).not.toHaveBeenCalled();
  });

  it('keeps the ordinary alternate-provider guard and requires a bounded production session', async () => {
    const f = fixture([]);
    const isolated = f.client.forkForIsolatedProvider(GOOGLE_RESPONSE_MODEL, { provider: f.provider });
    await expect(isolated.processMessage('Hello', [], undefined, undefined, options)).rejects.toThrow('restricted to isolated');
    await expect(collect(f.fork.processMessageStream('Hello', [], undefined, options))).rejects.toThrow('restricted to isolated');
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it('provides the same direct path to non-streaming callers', async () => {
    const f = fixture([receipt([{ text: 'A verified fact.' }])]);
    const turn = await prepareGeminiDirectTurn(f.input);
    const response = await turn.client.processMessage('Hello', [], turn.selection?.requestTools, undefined, { ...options, allowedToolNames: turn.selection?.allowedToolNames });
    expect(response.text).toBe('A verified fact.');
    expect(f.getControlTools).not.toHaveBeenCalled();
  });

  it('continues a saved conversation without fabricating Google tool signatures', async () => {
    const f = fixture([receipt([{ text: 'The earlier result was a verified fact.' }])]);
    const turn = await prepareGeminiDirectTurn(f.input);
    const response = await turn.client.processMessage('What did the lookup say?', [{
      user: 'Addie', text: 'A verified fact.',
      toolCalls: [{ name: 'search_docs', input: {}, result: 'A verified fact.' }],
    }], turn.selection?.requestTools, undefined, { ...options, allowedToolNames: turn.selection?.allowedToolNames });
    expect(response.model_execution).toMatchObject({ provider: 'google' });
    const contents = JSON.stringify(f.dispatch.mock.calls[0][0].contents);
    expect(contents).toContain('Earlier tool results');
    expect(contents).not.toContain('functionCall');
    expect(f.handlers.get('search_docs')).not.toHaveBeenCalled();
  });
});

/** A Gemini MAX_TOKENS receipt whose reasoning (or a cut-off call) consumed the whole allowance. */
function capped(parts: Part[] | undefined, id = 'capped', usage: Record<string, number> = { promptTokenCount: 20, thoughtsTokenCount: 32 }): GenerateContentResponse {
  return {
    responseId: id, modelVersion: GOOGLE_RESPONSE_MODEL,
    candidates: [{ content: parts ? { role: 'model', parts } : { role: 'model' }, finishReason: 'MAX_TOKENS' }],
    usageMetadata: usage,
  } as GenerateContentResponse;
}
const googleCosts = () => mocks.recordCost.mock.calls.filter(([, event]) => event.provider === 'google').map(([, event]) => event.usage);

describe('Gemini output cap without visible text', () => {
  it('reruns on Sonnet after an empty MAX_TOKENS turn and accounts the Gemini usage', async () => {
    const f = fixture([capped(undefined)]);
    const result = await run(f.input);
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.control).toHaveBeenCalledOnce();
    expect(result.response).toMatchObject({ text: answer.text, model_execution: { requested_provider: 'google', provider: 'anthropic', model_resolution: 'fallback' } });
    expect(googleCosts()).toEqual([{ inputTokens: 20, outputTokens: 32, reasoningTokens: 32 }]);
  });

  it('never executes a function call cut off by MAX_TOKENS; it reruns on Sonnet with usage accounted', async () => {
    const f = fixture([capped([call('search_docs', { query: 'adca' })], 'cut-call', { promptTokenCount: 20, candidatesTokenCount: 6, thoughtsTokenCount: 26 })]);
    const result = await run(f.input);
    expect(f.handlers.get('search_docs')).not.toHaveBeenCalled();
    expect(result.events.filter(event => event.type === 'tool_start')).toHaveLength(0);
    expect(f.control).toHaveBeenCalledOnce();
    expect(result.response?.text).toBe(answer.text);
    expect(googleCosts()).toEqual([{ inputTokens: 20, outputTokens: 32, reasoningTokens: 26 }]);
  });

  it('still delivers partial text with a truncation notice and no Sonnet rerun', async () => {
    const f = fixture([capped([{ text: 'A useful partial answer' }], 'partial', { promptTokenCount: 20, candidatesTokenCount: 30, thoughtsTokenCount: 2 })]);
    const result = await run(f.input);
    expect(f.control).not.toHaveBeenCalled();
    expect(result.response).toMatchObject({ flag_reason: 'Response truncated: MAX_TOKENS', model_execution: { provider: 'google' } });
    // Today's delivery: the partial text, trimmed to a word boundary, plus the continue notice.
    expect(result.response?.text).toMatch(/^A useful partial[\s\S]*continue/);
    expect(googleCosts()).toEqual([{ inputTokens: 20, outputTokens: 32, reasoningTokens: 2 }]);
  });

  it('keeps the reserved-action error after an action and still accounts every Gemini call', async () => {
    const f = fixture([receipt([call('resolve_escalation', { escalation_id: 583 })]), capped(undefined, 'capped-after-action')]);
    const handler = vi.fn().mockResolvedValue('{"status":"resolved"}');
    const result = await run({ ...f.input, requestTools: {
      tools: [{ name: 'resolve_escalation', description: 'Resolve', input_schema: { type: 'object' } }],
      handlers: new Map([['resolve_escalation', handler]]),
    } }, { reserveSideEffect: vi.fn() });
    expect(handler).toHaveBeenCalledOnce();
    expect(f.control).not.toHaveBeenCalled();
    expect(result.response).toBeUndefined();
    expect(result.events.at(-1)).toMatchObject({ type: 'stream_error', tool_executions: [expect.objectContaining({ tool_name: 'resolve_escalation' })] });
    // One accounted event for the turn: the tool call (20/15/5) plus the capped turn (20/32/32).
    expect(googleCosts()).toEqual([{ inputTokens: 40, outputTokens: 47, reasoningTokens: 37 }]);
  });

  it('gives non-streaming callers the same Sonnet rerun and accounting', async () => {
    // Slack, email and MCP use the non-streaming production path directly.
    const generateContent = vi.fn().mockResolvedValue(capped(undefined));
    const client = new AddieClaudeClient('unused');
    const fork = client.forkForGeminiDirect(GoogleGenerateContentProvider.forProductionResponses('unused', { models: { generateContent } }));
    vi.spyOn(client, 'forkForGeminiDirect').mockReturnValue(fork);
    const sonnet = vi.spyOn(client, 'processMessage').mockResolvedValue(answer);
    const response = await responseClient(client, 'slack', undefined, selectResponseModel('test-thread')).processMessage('Hello', [], undefined, undefined, options);
    expect(generateContent).toHaveBeenCalledOnce();
    expect(sonnet).toHaveBeenCalledOnce();
    expect(response).toMatchObject({ text: answer.text, model_execution: { requested_provider: 'google', model_resolution: 'fallback' } });
    expect(googleCosts()).toEqual([{ inputTokens: 20, outputTokens: 32, reasoningTokens: 32 }]);
  });
});

async function collect(events: AsyncIterable<StreamEvent>) { for await (const _event of events) { /* exhaust */ } }

describe('assignment and rollback', () => {
  it.each([false, true])('offers the same registered custom-tool domains as routed chat (admin: %s)', isAdmin => {
    const allNames = getToolsForSets([...getValidToolSetNames(true)], true).filter(name => name !== 'web_search');
    const direct = createGeminiDirectTools({
      tools: allNames.map(name => ({ name, description: name, input_schema: { type: 'object' } })),
      handlers: new Map(allNames.map(name => [name, vi.fn()])),
    }, [], isAdmin);
    const expected = getToolsForSets([...getValidToolSetNames(isAdmin)], isAdmin).filter(name => name !== 'web_search');
    expect(direct.allowedToolNames.filter(name => name !== 'load_tool_group').sort()).toEqual(expected.sort());
    expect(direct.session.visibleToolNames().has('resolve_escalation')).toBe(isAdmin);
    const discovery = direct.tools.tools.find(tool => tool.name === 'load_tool_group')!;
    expect(JSON.stringify(discovery.input_schema)).not.toContain('"admin_workflows"');
    expect(direct.allowedToolNames).not.toContain('handoff_to_addie');
  });

  it('loads a member action on demand and replaces optional tools without losing baseline access', async () => {
    const names = ['search_docs', 'set_outreach_preference', 'update_my_profile', 'get_recent_news'];
    const direct = createGeminiDirectTools({
      tools: names.map(name => ({ name, description: name, input_schema: { type: 'object' } })),
      handlers: new Map(names.map(name => [name, vi.fn()])),
    }, []);
    expect(direct.session.visibleToolNames().has('update_my_profile')).toBe(false);
    const profileGroup = [...getValidToolSetNames()].find(name => TOOL_SETS[name].tools.includes('update_my_profile'))!;
    await direct.tools.handlers.get('load_tool_group')!({ group: profileGroup });
    expect(direct.session.visibleToolNames().has('update_my_profile')).toBe(true);
    await direct.tools.handlers.get('load_tool_group')!({ group: 'industry_research' });
    expect(direct.session.visibleToolNames().has('update_my_profile')).toBe(false);
    expect(direct.session.visibleToolNames().has('get_recent_news')).toBe(true);
    expect(direct.session.visibleToolNames().has('set_outreach_preference')).toBe(true);
  });

  it('retains the trusted certification workflow without exposing unrelated action groups', () => {
    const names = ['start_certification_module', 'checkpoint_teaching_progress', 'search_docs', 'get_schema', 'resolve_escalation', 'update_member_logo'];
    const direct = createGeminiDirectTools({
      tools: names.map(name => ({ name, description: name, input_schema: { type: 'object' } })),
      handlers: new Map(names.map(name => [name, vi.fn()])),
    }, [], true, { activeCertificationKind: 'learning' });
    expect(direct.session.visibleToolNames().has('checkpoint_teaching_progress')).toBe(true);
    expect(direct.allowedToolNames).not.toContain('update_member_logo');
    expect(direct.session.visibleToolNames().has('resolve_escalation')).toBe(true);
  });

  it('is stable per user with a roughly 10% cohort, including across threads', () => {
    const env = { ADDIE_GEMINI_DIRECT_MODE: 'eligible', ADDIE_GEMINI_DIRECT_PERCENT: '10' };
    const assignments = Array.from({ length: 1000 }, (_, index) => geminiDirectAssignment(`user-${index}`, false, false, env));
    const treated = assignments.filter(value => value?.arm === 'gemini').length;
    expect(treated).toBeGreaterThan(60);
    expect(treated).toBeLessThan(140);
    expect(geminiDirectAssignment('user-42', false, false, env)).toEqual(assignments[42]);
  });

  it('uses a separate deterministic 25% HMAC cohort for anonymous web owners', () => {
    const env = {
      ADDIE_GEMINI_DIRECT_MODE: 'eligible',
      ADDIE_GEMINI_DIRECT_ANONYMOUS_WEB_ENABLED: 'true',
      ADDIE_GEMINI_DIRECT_ANONYMOUS_WEB_PERCENT: '25',
    };
    const assignments = Array.from({ length: 1000 }, (_, index) =>
      geminiAnonymousWebAssignment(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, false, env));
    const treated = assignments.filter(value => value?.arm === 'gemini').length;
    expect(treated).toBeGreaterThan(190);
    expect(treated).toBeLessThan(310);
    expect(geminiAnonymousWebAssignment('anonymous-owner', false, env))
      .toEqual(geminiAnonymousWebAssignment('anonymous-owner', false, env));
    expect(geminiAnonymousWebAssignment('anonymous-owner', true, env)).toMatchObject({
      arm: 'control', cohort: 'existing',
    });
    expect(geminiAnonymousWebAssignment('anonymous-owner', false, {
      ...env, ADDIE_GEMINI_DIRECT_ANONYMOUS_WEB_ENABLED: 'false',
    })).toBeNull();
  });

  it('records anonymous global policy metadata without storing the owner UUID or rewriting assignments', async () => {
    vi.stubEnv('ADDIE_GEMINI_DIRECT_MODE', 'eligible');
    vi.stubEnv('ADDIE_GEMINI_DIRECT_ANONYMOUS_WEB_ENABLED', 'true');
    vi.stubEnv('ADDIE_GEMINI_DIRECT_ANONYMOUS_WEB_PERCENT', '100');
    const f = fixture([]);
    const ownerId = '11111111-1111-4111-8111-111111111111';

    const turn = await prepareGeminiDirectTurn({
      ...f.input, userId: undefined, isAdmin: false, anonymousOwnerId: ownerId,
    });

    expect(turn.model).toBe(GOOGLE_RESPONSE_MODEL);
    expect(mocks.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE addie_threads'))).toBe(false);
    const insert = mocks.query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO addie_chat_experiment_turns'))!;
    expect(insert[1][1]).toBe(GEMINI_PRIMARY_POLICY);
    expect(insert[1][3]).toMatch(/^anonymous:[0-9a-f]{64}$/);
    expect(insert[1][3]).not.toContain(ownerId);
    expect(insert[1].slice(4, 12)).toEqual([
      'gemini', 'eligible', null, expect.any(Date),
      'web', 'anonymous', 'anonymous_owner', 'global_gemini_v1',
    ]);
  });

  describe('Hydrogen response canary', () => {
    const insertFor = (threadId: string) => mocks.query.mock.calls
      .filter(([sql, parameters]) => sql.startsWith('INSERT INTO addie_chat_experiment_turns') && parameters[2] === threadId)
      .at(-1)!;
    const enableCanary = () => {
      vi.stubEnv('ADDIE_GEMINI_RESPONSE_CANARY_MODEL', 'gemini-4-hydrogen');
      vi.stubEnv('ADDIE_GEMINI_RESPONSE_CANARY_PERCENT', '5');
    };

    it('records a default-configuration turn exactly as before, on 3.8', async () => {
      vi.stubEnv('ADDIE_GEMINI_RESPONSE_CANARY_MODEL', '');
      vi.stubEnv('ADDIE_GEMINI_RESPONSE_CANARY_PERCENT', '');
      const f = fixture([]);
      // thread-22 buckets into the canary whenever it is on.
      const turn = await prepareGeminiDirectTurn({ ...f.input, threadId: 'thread-22' });
      expect(turn.model).toBe(GOOGLE_RESPONSE_MODEL);
      const insert = insertFor('thread-22');
      expect(insert[1][1]).toBe(GEMINI_PRIMARY_POLICY);
      expect(insert[1].slice(4, 12)).toEqual([
        'gemini', 'eligible', null, expect.any(Date), 'web', 'authenticated', 'user', 'global_gemini_v1',
      ]);
    });

    it('records canary turns under their own label and requests Hydrogen for every turn of the thread', async () => {
      enableCanary();
      const f = fixture([]);
      for (const hasPriorAssistant of [false, true]) {
        const turn = await prepareGeminiDirectTurn({ ...f.input, threadId: 'thread-22', hasPriorAssistant });
        expect(turn.model).toBe('gemini-4-hydrogen');
        const insert = insertFor('thread-22');
        expect(insert[1][1]).toBe(GEMINI_HYDROGEN_PRIMARY_POLICY);
        expect(insert[1].slice(4, 12)).toEqual([
          'gemini', hasPriorAssistant ? 'existing' : 'eligible', null, expect.any(Date),
          'web', 'authenticated', 'user', 'global_gemini_canary_v1',
        ]);
      }
    });

    it('labels the concurrent control separately from the pre-canary cohort', async () => {
      enableCanary();
      const f = fixture([]);
      const turn = await prepareGeminiDirectTurn({ ...f.input, threadId: 'thread-0' });
      expect(turn.model).toBe(GOOGLE_RESPONSE_MODEL);
      const insert = insertFor('thread-0');
      expect(insert[1][1]).toBe(GEMINI_PRIMARY_POLICY);
      expect(insert[1][11]).toBe('global_gemini_canary_control_v1');
    });

    it('records the Sonnet rollback as before, even with the canary configured', async () => {
      enableCanary();
      vi.stubEnv('ADDIE_RESPONSE_PROVIDER', 'sonnet');
      const f = fixture([]);
      const turn = await prepareGeminiDirectTurn({ ...f.input, threadId: 'thread-22' });
      expect(turn.model).toBe(AddieModelConfig.chat);
      const insert = insertFor('thread-22');
      expect(insert[1][1]).toBe(GEMINI_PRIMARY_POLICY);
      expect(insert[1].slice(4, 5)).toEqual(['control']);
      expect(insert[1][11]).toBe('global_sonnet_v1');
    });

    it('reports canary cohorts and settings separately from the 3.8 policy', async () => {
      enableCanary();
      const results = await getGeminiDirectResults();
      expect(results.response_canary).toEqual({
        experiment: 'gemini-4-hydrogen-primary-v1',
        settings: { model: 'gemini-4-hydrogen', percent: 5 },
        cohorts: [],
      });
      expect(mocks.query.mock.calls.some(([, parameters]) => parameters?.[0] === GEMINI_HYDROGEN_PRIMARY_POLICY)).toBe(true);
      expect(results.global_policy.experiment).toBe(GEMINI_PRIMARY_POLICY);
    });
  });

  it('retains concurrent anonymous assignments across percentage changes', async () => {
    vi.stubEnv('ADDIE_GEMINI_DIRECT_MODE', 'eligible');
    vi.stubEnv('ADDIE_GEMINI_DIRECT_ANONYMOUS_WEB_ENABLED', 'true');
    vi.stubEnv('ADDIE_GEMINI_DIRECT_ANONYMOUS_WEB_PERCENT', '100');
    const f = fixture([]);
    const input = { ...f.input, userId: undefined, isAdmin: false, anonymousOwnerId: 'anonymous-owner' };

    const [first, concurrent] = await Promise.all([
      prepareGeminiDirectTurn(input), prepareGeminiDirectTurn(input),
    ]);
    expect(first.model).toBe(GOOGLE_RESPONSE_MODEL);
    expect(concurrent.model).toBe(GOOGLE_RESPONSE_MODEL);

    vi.stubEnv('ADDIE_GEMINI_DIRECT_ANONYMOUS_WEB_PERCENT', '0');
    const later = await prepareGeminiDirectTurn({ ...input, hasPriorAssistant: true });
    expect(later.model).toBe(GOOGLE_RESPONSE_MODEL);
  });

  it('supersedes the old anonymous surface switch without erasing a stored assignment', async () => {
    vi.stubEnv('ADDIE_GEMINI_DIRECT_MODE', 'eligible');
    vi.stubEnv('ADDIE_GEMINI_DIRECT_ANONYMOUS_WEB_ENABLED', 'true');
    vi.stubEnv('ADDIE_GEMINI_DIRECT_ANONYMOUS_WEB_PERCENT', '100');
    const f = fixture([]);
    const input = { ...f.input, userId: undefined, isAdmin: false, anonymousOwnerId: 'anonymous-owner' };
    expect((await prepareGeminiDirectTurn(input)).model).toBe(GOOGLE_RESPONSE_MODEL);

    vi.stubEnv('ADDIE_GEMINI_DIRECT_ANONYMOUS_WEB_ENABLED', 'false');
    const disabled = await prepareGeminiDirectTurn({ ...input, hasPriorAssistant: true });
    expect(disabled.model).toBe(GOOGLE_RESPONSE_MODEL);
    const assignmentWrites = mocks.query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE addie_threads'));
    expect(assignmentWrites).toHaveLength(0);
    const insert = mocks.query.mock.calls
      .filter(([sql]) => sql.startsWith('INSERT INTO addie_chat_experiment_turns'))
      .at(-1)!;
    expect(insert[1].slice(4, 7)).toEqual(['gemini', 'existing', null]);
  });

  it('preserves an anonymous assignment after sign-in and reports auth_transition', async () => {
    vi.stubEnv('ADDIE_GEMINI_DIRECT_MODE', 'eligible');
    vi.stubEnv('ADDIE_GEMINI_DIRECT_ANONYMOUS_WEB_ENABLED', 'true');
    vi.stubEnv('ADDIE_GEMINI_DIRECT_ANONYMOUS_WEB_PERCENT', '100');
    const f = fixture([]);
    await prepareGeminiDirectTurn({
      ...f.input, userId: undefined, isAdmin: false, anonymousOwnerId: 'anonymous-owner',
    });

    const transitioned = await prepareGeminiDirectTurn({
      ...f.input, userId: 'signed-in-user', isAdmin: false,
      anonymousOrigin: true, hasPriorAssistant: true,
    });

    expect(transitioned.model).toBe(GOOGLE_RESPONSE_MODEL);
    const insert = mocks.query.mock.calls
      .filter(([sql]) => sql.startsWith('INSERT INTO addie_chat_experiment_turns'))
      .at(-1)!;
    expect(insert[1][3]).toBe('signed-in-user');
    expect(insert[1].slice(8, 12)).toEqual([
      'web', 'auth_transition', 'anonymous_owner', 'global_gemini_v1',
    ]);
  });

  it('moves an existing unassigned anonymous thread to Gemini', async () => {
    vi.stubEnv('ADDIE_GEMINI_DIRECT_MODE', 'eligible');
    vi.stubEnv('ADDIE_GEMINI_DIRECT_ANONYMOUS_WEB_ENABLED', 'true');
    vi.stubEnv('ADDIE_GEMINI_DIRECT_ANONYMOUS_WEB_PERCENT', '100');
    const f = fixture([]);
    const turn = await prepareGeminiDirectTurn({
      ...f.input, userId: undefined, isAdmin: false,
      anonymousOwnerId: 'anonymous-owner', hasPriorAssistant: true,
    });
    expect(turn.model).toBe(GOOGLE_RESPONSE_MODEL);
    const insert = mocks.query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO addie_chat_experiment_turns'))!;
    expect(insert[1].slice(4, 6)).toEqual(['gemini', 'existing']);
  });

  it('atomically retains an existing thread assignment during concurrent requests and rollout changes', async () => {
    const f = fixture([]);
    const [first, concurrent] = await Promise.all([prepareGeminiDirectTurn(f.input), prepareGeminiDirectTurn(f.input)]);
    expect(first.model).toBe(GOOGLE_RESPONSE_MODEL);
    expect(concurrent.model).toBe(GOOGLE_RESPONSE_MODEL);
    vi.stubEnv('ADDIE_GEMINI_DIRECT_PERCENT', '0');
    vi.stubEnv('ADDIE_GEMINI_DIRECT_MODE', 'eligible');
    const later = await prepareGeminiDirectTurn({ ...f.input, hasPriorAssistant: true });
    expect(later.model).toBe(GOOGLE_RESPONSE_MODEL);
    expect(mocks.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE addie_threads'))).toBe(false);
  });

  it('ignores the old kill switch while leaving evaluation outside global policy accounting', async () => {
    const f = fixture([]);
    vi.stubEnv('ADDIE_GEMINI_DIRECT_MODE', 'off');
    expect((await prepareGeminiDirectTurn(f.input)).model).toBe(GOOGLE_RESPONSE_MODEL);
    vi.stubEnv('ADDIE_GEMINI_DIRECT_MODE', 'staff');
    mocks.query.mockClear();
    expect((await prepareGeminiDirectTurn({ ...f.input, evaluation: true })).model).toBeUndefined();
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('uses Gemini on pre-existing conversations even when telemetry persistence fails', async () => {
    const f = fixture([]);
    expect((await prepareGeminiDirectTurn({ ...f.input, hasPriorAssistant: true })).model).toBe(GOOGLE_RESPONSE_MODEL);
    mocks.query.mockRejectedValue(new Error('Database unavailable'));
    expect((await prepareGeminiDirectTurn(f.input)).model).toBe(GOOGLE_RESPONSE_MODEL);
  });

  it('does not expose groups whose user-scoped handlers are absent', () => {
    const direct = createGeminiDirectTools({ tools: [], handlers: new Map() }, ['search_docs']);
    expect(direct.allowedToolNames).toEqual(['search_docs', 'load_tool_group']);
  });

  it.each([
    { definition: false, handler: false },
    { definition: true, handler: false },
    { definition: false, handler: true },
  ])('requires both an authorized request definition and handler for admin analytics: %j', ({ definition, handler }) => {
    const direct = createGeminiDirectTools({
      tools: definition ? [ADMIN_ANALYTICS_TOOL] : [],
      handlers: new Map(handler ? [[ADMIN_ANALYTICS_TOOL.name, vi.fn()]] : []),
    }, ['search_docs', ADMIN_ANALYTICS_TOOL.name], true);
    expect(direct.allowedToolNames).not.toContain(ADMIN_ANALYTICS_TOOL.name);
    expect(direct.session.visibleToolNames().has(ADMIN_ANALYTICS_TOOL.name)).toBe(false);
  });
});

describe('native Google streaming', () => {
  it.each([false, true])('combines text and preserves signed empty continuation parts (stream=%s)', async stream => {
    const progress = vi.fn();
    const tools = [{ name: 'search_docs', description: 'Search docs', inputSchema: { type: 'object' as const } }];
    const provider = GoogleGenerateContentProvider.forProductionResponses('unused', { models: {
      generateContent: vi.fn().mockResolvedValue(receipt([{ text: 'Hello' }, { text: '', thoughtSignature: 'signed-empty' }], 'stream')),
      generateContentStream: async () => (async function* () {
        yield { responseId: 'stream', modelVersion: GOOGLE_RESPONSE_MODEL, candidates: [{ content: { role: 'model', parts: [{ text: 'Hello' }] } }] } as GenerateContentResponse;
        yield receipt([{ text: '', thoughtSignature: 'signed-empty' }], 'stream');
      })(),
    } });
    const response = await collectModelResponse(provider.respond({ model: GOOGLE_RESPONSE_MODEL, system: [], tools, messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }], maxOutputTokens: 100 }, { stream, onStreamProgress: progress }));
    expect(response.content).toEqual([{ type: 'text', text: 'Hello' }]);
    for (const candidate of [response, provider.snapshotResponse(response)]) {
      const continuation = provider.prepare({ model: GOOGLE_RESPONSE_MODEL, system: [], tools,
        messages: [{ role: 'assistant', content: candidate.content }], maxOutputTokens: 100 });
      expect(continuation.providerRequest.contents).toEqual([
        { role: 'model', parts: [{ text: 'Hello' }, { text: '', thoughtSignature: 'signed-empty' }] },
      ]);
    }
    expect(response.usage.outputTokens).toBe(15);
    expect(progress).toHaveBeenCalledTimes(stream ? 2 : 0);
  });

  it.each(['missing_finish', 'changed_identity', 'missing_usage'])('rejects %s before any partial tool request can execute', async fault => {
    const response = receipt([call('search_docs')]);
    if (fault === 'missing_finish') delete response.candidates![0].finishReason;
    if (fault === 'missing_usage') delete response.usageMetadata;
    const provider = GoogleGenerateContentProvider.forProductionResponses('unused', { models: {
      generateContent: vi.fn(), generateContentStream: async () => (async function* () {
        if (fault === 'changed_identity') yield { responseId: 'different', modelVersion: GOOGLE_RESPONSE_MODEL } as GenerateContentResponse;
        yield response;
      })(),
    } });
    const emitted: string[] = [];
    await expect((async () => {
      for await (const event of provider.respond({ model: GOOGLE_RESPONSE_MODEL, system: [], tools: [],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Search' }] }], maxOutputTokens: 100,
      }, { stream: true })) emitted.push(event.type);
    })()).rejects.toThrow();
    expect(emitted).toEqual([]);
  });
});
