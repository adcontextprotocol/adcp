import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerateContentResponse, Part } from '@google/genai';

/**
 * Live voice (Tavus) releases Addie's answer one sentence at a time while the
 * provider is still generating. These tests pin the release rules: sentence
 * segmentation, per-sentence safety (ritual stripping, claim checks),
 * whole-turn buffering for turns that could take an action, tool loops, the
 * spoken == stored transcript invariant, both response providers, and that
 * every other surface stays buffered exactly as before.
 */

const mocks = vi.hoisted(() => ({
  recordCost: vi.fn(), checkCostCap: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
  anthropicStream: vi.fn(),
}));
vi.mock('../../../src/logger.js', () => {
  const logger = { info: mocks.info, warn: mocks.warn, error: mocks.error, debug: vi.fn(), child: () => logger };
  return { logger, createLogger: () => logger };
});
vi.mock('../../../src/db/addie-db.js', () => ({ AddieDatabase: class {} }));
vi.mock('../../../src/addie/error-notifier.js', () => ({ notifySystemError: vi.fn(), notifyToolError: vi.fn() }));
vi.mock('../../../src/addie/config-version.js', () => ({ getCurrentConfigVersionId: vi.fn().mockResolvedValue(123) }));
vi.mock('../../../src/addie/rules/index.js', () => ({
  loadCoreRules: () => 'You are Addie.', loadScopedRules: () => '',
  loadConstraintRules: () => 'Use tools honestly.', loadResponseStyle: () => 'Answer clearly.', invalidateRulesCache: vi.fn(),
}));
vi.mock('../../../src/addie/claude-cost-tracker.js', () => ({
  recordCost: mocks.recordCost, checkCostCap: mocks.checkCostCap,
  releaseCertificationReserve: vi.fn(), renewCertificationReserve: vi.fn(), formatCapExceededMessage: () => 'Daily cap reached.',
}));
vi.mock('@anthropic-ai/sdk', () => ({
  APIError: class APIError extends Error {},
  APIConnectionError: class APIConnectionError extends Error {},
  default: class {
    beta = {
      messages: {
        create: vi.fn(),
        stream: (payload: Record<string, unknown>) => {
          const stream = mocks.anthropicStream(payload);
          return {
            [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
            finalMessage: async () => ({ id: 'msg_voice', model: String(payload.model), ...await stream.finalMessage() }),
          };
        },
      },
    };
  },
}));

import { AddieClaudeClient, type AddieResponse, type ProcessMessageOptions, type StreamEvent } from '../../../src/addie/claude-client.js';
import { GoogleGenerateContentProvider, GOOGLE_RESPONSE_MODEL } from '../../../src/addie/model-providers/google-generate-content-provider.js';
import { responseClient } from '../../../src/addie/response-client.js';
import { selectResponseModel } from '../../../src/addie/response-provider-policy.js';
import { AddieModelConfig } from '../../../src/config/models.js';
import { stripBannedRituals } from '../../../src/addie/response-postprocess.js';
import { DIRECT_SUPPORT } from '../../../src/addie/outcome-claims.js';
import { FAILED_LOOKUP_EVIDENCE_RESPONSE } from '../../../src/addie/failed-lookup-evidence.js';
import { MEMBER_TOOLS } from '../../../src/addie/mcp/member-tools.js';
import { OUTPUT_TRUNCATION_SUFFIX } from '../../../src/addie/security.js';
import {
  findSentenceBoundaries,
  invocationMayStream,
  isExplicitlyReadOnlyTool,
  isSideEffectCapableTool,
  planSentenceDelivery,
  SentenceReleaser,
} from '../../../src/addie/voice-sentence-stream.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Split text at the confirmed boundaries; the unconfirmed tail comes last. */
function segment(text: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  for (const boundary of findSentenceBoundaries(text)) {
    pieces.push(text.slice(start, boundary));
    start = boundary;
  }
  if (start < text.length) pieces.push(text.slice(start));
  return pieces;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

type GoogleStep = Part[] | { pause: Promise<void> } | { fail: Error };
/** One Gemini response streamed as chunks; the last chunk carries the finish. */
function googleTurn(steps: GoogleStep[], finishReason = 'STOP') {
  return async function* (signal?: AbortSignal): AsyncGenerator<GenerateContentResponse> {
    const chunks = steps.filter((step): step is Part[] => Array.isArray(step));
    let sent = 0;
    for (const step of steps) {
      if ('pause' in step) {
        // Like the real transport, an abort rejects a pending read.
        await Promise.race([step.pause, new Promise((_, reject) => {
          if (signal?.aborted) reject(signal.reason);
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })]);
        continue;
      }
      if ('fail' in step) throw step.fail;
      sent++;
      const last = sent === chunks.length;
      yield {
        responseId: 'google-voice', modelVersion: GOOGLE_RESPONSE_MODEL,
        candidates: [{ content: { role: 'model', parts: step }, ...(last && { finishReason }) }],
        ...(last && { usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10 } }),
      } as GenerateContentResponse;
    }
  };
}
const text = (value: string): Part => ({ text: value });
const call = (name: string): Part => ({ functionCall: { id: `call-${name}`, name, args: { query: 'adcp' } }, thoughtSignature: 'sig' });

const answer: AddieResponse = {
  text: 'Sonnet fallback answer.', tools_used: [], tool_executions: [],
  model_execution: { source: 'provider', requested_provider: 'anthropic', requested_model: AddieModelConfig.chat,
    provider: 'anthropic', model: AddieModelConfig.chat, model_resolution: 'exact', fallback_reason: null },
};

function geminiFixture(turns: Array<(signal?: AbortSignal) => AsyncGenerator<GenerateContentResponse>>, handlers: Record<string, () => Promise<string>> = {}) {
  const queue = [...turns];
  const payloads: unknown[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const provider = GoogleGenerateContentProvider.forProductionResponses('unused', {
    models: {
      generateContent: vi.fn(),
      generateContentStream: async (payload: unknown, transport?: { signal?: AbortSignal }) => {
        payloads.push(payload);
        signals.push(transport?.signal);
        const next = queue.shift();
        if (!next) throw new Error('No scripted Gemini response');
        return next(transport?.signal);
      },
    },
  });
  const client = new AddieClaudeClient('unused', AddieModelConfig.chat);
  const tools: Record<string, () => Promise<string>> = {
    search_docs: async () => 'AdCP 3.3 is the current stable release.',
    list_working_groups: async () => 'Working groups: Media buy, Creative.',
    send_invoice: async () => 'Invoice sent.',
    ...handlers,
  };
  for (const [name, handler] of Object.entries(tools)) {
    client.registerTool({ name, description: name, input_schema: { type: 'object', properties: {} } }, vi.fn(handler));
  }
  const fork = client.forkForGeminiDirect(provider);
  vi.spyOn(client, 'forkForGeminiDirect').mockReturnValue(fork);
  const fallbackStream = vi.spyOn(client, 'processMessageStream').mockImplementation(async function* () {
    yield { type: 'text', text: answer.text };
    yield { type: 'done', response: answer };
  });
  return { client, fork, fallbackStream, payloads, signals };
}

function voiceOptions(overrides: ProcessMessageOptions = {}): ProcessMessageOptions {
  return {
    // A read-only surface with no tool that could change the terminal checks.
    allowedToolNames: ['list_working_groups'], selectedToolSetNames: ['community_group_discovery'], maxIterations: 5,
    costScope: { userId: 'voice-user', tier: 'member_free' }, requestContext: 'VOICE MODE',
    reserveSideEffect: vi.fn().mockResolvedValue(undefined),
    incrementalTextDelivery: 'sentence',
    ...overrides,
  };
}

async function collect(events: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const result: StreamEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

function spoken(events: StreamEvent[]): string {
  return events.flatMap((event) => event.type === 'text' ? [event.text] : []).join('');
}
function incremental(events: StreamEvent[]): string[] {
  return events.flatMap((event) => event.type === 'text' && event.incremental ? [event.text] : []);
}
function done(events: StreamEvent[]): AddieResponse {
  const event = events.find((candidate) => candidate.type === 'done');
  if (!event || event.type !== 'done') throw new Error('No done event');
  return event.response;
}

function voiceStream(client: AddieClaudeClient, message: string, options: ProcessMessageOptions, surface: 'tavus' | 'web' = 'tavus') {
  return responseClient(client, surface, undefined, selectResponseModel('voice-thread'))
    .processMessageStream(message, [], undefined, options);
}

beforeEach(() => {
  vi.stubEnv('ADDIE_RESPONSE_PROVIDER', 'gemini');
  vi.stubEnv('ADDIE_RESPONSE_AUTOMATIC_FALLBACK', 'true');
  vi.stubEnv('GEMINI_API_KEY', 'unused');
  mocks.checkCostCap.mockReset().mockResolvedValue({ ok: true });
  mocks.recordCost.mockReset().mockResolvedValue(undefined);
  mocks.info.mockReset(); mocks.warn.mockReset(); mocks.error.mockReset();
  mocks.anthropicStream.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Segmentation
// ---------------------------------------------------------------------------

describe('findSentenceBoundaries', () => {
  it('splits plain sentences and holds the last one until the next sentence starts', () => {
    expect(segment('AdCP is open. Agents use it! Want more? Sure')).toEqual([
      'AdCP is open. ', 'Agents use it! ', 'Want more? ', 'Sure',
    ]);
    // A terminator at the very end is not confirmed yet: "3." might become "3.3".
    expect(segment('It shipped in version 3.')).toEqual(['It shipped in version 3.']);
    expect(segment('Done. ')).toEqual(['Done. ']);
  });

  it('does not split abbreviations such as e.g., i.e. and vs.', () => {
    expect(segment('Use a seller agent, e.g. a publisher. It answers i.e. directly. Buyer vs. seller matters. Next')).toEqual([
      'Use a seller agent, e.g. a publisher. ', 'It answers i.e. directly. ', 'Buyer vs. seller matters. ', 'Next',
    ]);
    expect(segment('Talk to Dr. Smith today. Then')).toEqual(['Talk to Dr. Smith today. ', 'Then']);
    expect(segment('Ask Acme Corp. or Nova Brands, etc. They know')).toEqual(['Ask Acme Corp. or Nova Brands, etc. ', 'They know']);
  });

  it('keeps versions and decimals intact', () => {
    expect(segment('AdCP 3.3 adds new fields. CPMs near $1.50 are common. Version 2.5.3 is old. We moved to 3.3. Next')).toEqual([
      'AdCP 3.3 adds new fields. ', 'CPMs near $1.50 are common. ', 'Version 2.5.3 is old. ', 'We moved to 3.3. ', 'Next',
    ]);
  });

  it('keeps URLs intact, including one that ends a sentence', () => {
    expect(segment('See adcontextprotocol.org/docs/intro for details. Or visit https://adcontextprotocol.org. Then ask')).toEqual([
      'See adcontextprotocol.org/docs/intro for details. ', 'Or visit https://adcontextprotocol.org. ', 'Then ask',
    ]);
  });

  it('treats list items as sentences without splitting on the item number', () => {
    expect(segment('Three steps:\n1. Discover products.\n2. Create a buy\n3. Sync creatives\nThat is it')).toEqual([
      'Three steps:\n', '1. Discover products.\n', '2. Create a buy\n', '3. Sync creatives\n', 'That is it',
    ]);
  });

  it('handles ellipses, closing quotes and number references', () => {
    expect(segment('So... the short answer is yes. Well... Here it is')).toEqual([
      'So... the short answer is yes. ', 'Well... ', 'Here it is',
    ]);
    // After a closing quote or emphasis the terminal checks do not split, so neither do we.
    expect(segment('She said "it works." Then she left')).toEqual(['She said "it works." Then she left']);
    expect(segment('**Short answer: yes.** Next one. Then')).toEqual(['**Short answer: yes.** Next one. ', 'Then']);
    expect(segment('A quote: "done."\nNext line')).toEqual(['A quote: "done."\n', 'Next line']);
    expect(segment('See No. 5 for that. No. That is wrong')).toEqual(['See No. 5 for that. ', 'No. ', 'That is wrong']);
  });
});

// ---------------------------------------------------------------------------
// Releaser and per-sentence stripping
// ---------------------------------------------------------------------------

describe('SentenceReleaser', () => {
  const ritualGate = (raw: string) => ({ text: stripBannedRituals(raw), clean: true });

  it('strips ritual phrases per sentence so none is ever released', () => {
    const releaser = new SentenceReleaser(ritualGate);
    releaser.beginIteration('');
    const raw = "Great question. AdCP 3.3 adds e.g. new fields. To be clear, it is free. That's a fair question, honestly. Done.";
    const released: string[] = [];
    for (const delta of raw.match(/.{1,7}/gs)!) released.push(...releaser.appendIterationText(0, delta));
    releaser.acceptIteration(raw);
    const final = releaser.reconcileTerminal(stripBannedRituals(raw), raw, (rest) => stripBannedRituals(rest));
    for (const chunk of released) {
      expect(chunk.toLowerCase()).not.toMatch(/great question|to be clear|fair question/);
    }
    // The first sentence was ritual-only, so nothing was spoken for it.
    expect(released[0]).toBe(stripBannedRituals('AdCP 3.3 adds e.g. new fields. '));
    expect(released.join('') + final.remainder).toBe(stripBannedRituals(raw));
    expect(final.transcript).toBe(stripBannedRituals(raw));
  });

  it('halts for the rest of the turn when the pipeline would rewrite anything', () => {
    let calls = 0;
    const releaser = new SentenceReleaser((raw) => ({ text: raw, clean: ++calls < 2 }));
    releaser.beginIteration('');
    expect(releaser.appendIterationText(0, 'First fact. Second claim. Third fact. ')).toEqual(['First fact. ']);
    expect(releaser.halted).toBe('pipeline_rewrite');
    expect(releaser.appendIterationText(0, 'Fourth fact. Fifth')).toEqual([]);
  });

  it('never splits an open code fence', () => {
    const releaser = new SentenceReleaser(ritualGate);
    releaser.beginIteration('');
    expect(releaser.appendIterationText(0, 'Here is JSON.\n```json\n{"a": 1}. Still code.\nMore')).toEqual(['Here is JSON.\n']);
  });

  it('treats test_io_execution as a mutation that forces buffering', () => {
    const definition = MEMBER_TOOLS.find((tool) => tool.name === 'test_io_execution');
    expect(definition?.replaySafety).toBe('mutation');
    expect(isExplicitlyReadOnlyTool(definition!)).toBe(false);
    expect(planSentenceDelivery({
      operationalExecution: true, githubIssueCreationRequested: false, hasDirectReplayContract: false,
      tools: [{ name: 'search_docs' }, definition!],
    })).toEqual({ kind: 'buffer', reason: 'action_tools' });
  });

  it('holds text while a check-affecting tool is unsettled', () => {
    const ok = { tool_name: 'search_docs', is_error: false };
    const failed = { tool_name: 'search_docs', is_error: true };
    expect(invocationMayStream(['list_working_groups'], [])).toBe(true);
    expect(invocationMayStream([], [])).toBe(true);
    // A lookup could still fail and trigger the failed-lookup boundary.
    expect(invocationMayStream(['search_docs'], [])).toBe(false);
    expect(invocationMayStream(['search_docs'], [failed])).toBe(false);
    // Once any tool succeeded, that boundary can no longer fire.
    expect(invocationMayStream(['search_docs', 'get_doc'], [failed, ok])).toBe(true);
    // validate_json and certification receipts settle only once they ran.
    expect(invocationMayStream(['validate_json'], [ok])).toBe(false);
    expect(invocationMayStream(['validate_json'], [ok, { tool_name: 'validate_json', is_error: false }])).toBe(true);
    expect(invocationMayStream(['get_learner_progress'], [ok])).toBe(false);
  });

  it('reconciles a terminal answer that trimmed the spoken trailing space', () => {
    const releaser = new SentenceReleaser((raw) => ({ text: raw, clean: true }));
    releaser.beginIteration('');
    expect(releaser.appendIterationText(0, 'AdCP is a protocol. It has tasks. Sellers expose prod')).toEqual([
      'AdCP is a protocol. ', 'It has tasks. ',
    ]);
    const terminal = 'AdCP is a protocol. It has tasks.\n\n… Reply “continue” for the rest.';
    const result = releaser.reconcileTerminal(terminal, 'AdCP is a protocol. It has tasks. Sellers expose prod', () => {
      throw new Error('must not re-run the pipeline over the unspoken remainder');
    });
    expect(result).toEqual({
      remainder: '\n\n… Reply “continue” for the rest.',
      transcript: 'AdCP is a protocol. It has tasks. \n\n… Reply “continue” for the rest.',
      diverged: false,
    });
  });

  it('never repeats spoken text after the provider text disagrees with the streamed deltas', () => {
    const releaser = new SentenceReleaser((raw) => ({ text: raw, clean: true }));
    releaser.beginIteration('');
    expect(releaser.appendIterationText(0, 'First sentence. Second')).toEqual(['First sentence. ']);
    releaser.acceptIteration('Different first sentence. Second sentence.');
    expect(releaser.halted).toBe('provider_text_mismatch');
    const logical = 'Different first sentence. Second sentence.';
    const result = releaser.reconcileTerminal(logical, logical, (rest) => rest);
    expect(result.transcript).toBe('First sentence. ');
    expect(result.remainder).toBe('');
  });

  it('classifies side-effect capable tools exactly as the executor reserves them', () => {
    expect(isSideEffectCapableTool({ name: 'search_docs' })).toBe(false);
    expect(isSideEffectCapableTool({ name: 'get_doc', replaySafety: 'pure_local' })).toBe(false);
    for (const name of ['send_invoice', 'rsvp_to_meeting', 'save_brand', 'call_adcp_task', 'test_out_modules']) {
      expect(isSideEffectCapableTool({ name })).toBe(true);
    }
    expect(isSideEffectCapableTool({ name: 'odd_writer', replaySafety: 'mutation' })).toBe(true);
  });

  it('streams read-only surfaces, withholds escape hatches, and buffers router-chosen actions', () => {
    const plan = (names: string[], overrides: Partial<Parameters<typeof planSentenceDelivery>[0]> = {}) => planSentenceDelivery({
      operationalExecution: true, githubIssueCreationRequested: false, hasDirectReplayContract: false,
      tools: names.map((name) => ({ name })), ...overrides,
    });
    expect(plan(['search_docs', 'get_doc'])).toEqual({ kind: 'stream', withheld: [] });
    expect(plan(['search_docs', 'escalate_to_admin', 'get_escalation_status', 'set_outreach_preference'])).toEqual({
      kind: 'stream', withheld: ['escalate_to_admin', 'set_outreach_preference'],
    });
    expect(plan(['search_docs', 'escalate_to_admin', 'rsvp_to_meeting'])).toEqual({ kind: 'buffer', reason: 'action_tools' });
    expect(plan(['search_docs', 'call_adcp_task'])).toEqual({ kind: 'buffer', reason: 'action_tools' });
    // Allowlist, not denylist: an unannotated, unreviewed tool keeps the turn buffered.
    expect(plan(['search_docs', 'evaluate_agent_quality'])).toEqual({ kind: 'buffer', reason: 'unreviewed_tools' });
    expect(planSentenceDelivery({
      operationalExecution: true, githubIssueCreationRequested: false, hasDirectReplayContract: false,
      tools: [{ name: 'some_new_reader', replaySafety: 'public_read' }],
    })).toEqual({ kind: 'stream', withheld: [] });
    expect(plan([], { githubIssueCreationRequested: true })).toEqual({ kind: 'buffer', reason: 'github_issue_creation' });
    expect(plan([], { operationalExecution: false })).toEqual({ kind: 'buffer', reason: 'isolated_execution' });
    expect(plan([], { hasDirectReplayContract: true })).toEqual({ kind: 'buffer', reason: 'direct_replay_contract' });
    // Asking for what an escape hatch does keeps it, buffered.
    for (const userMessage of ['Can I talk to a human?', 'Please escalate this', 'Stop emailing me']) {
      expect(plan(['search_docs', 'escalate_to_admin', 'set_outreach_preference'], { userMessage }))
        .toEqual({ kind: 'buffer', reason: 'escape_hatch_intent' });
    }
    for (const userMessage of ['Can I speak to a person?', 'I want to talk to somebody about my invoice',
      'Please stop sending me these emails.', 'Remove me from your mailing list', 'Opt me out',
      'I need help from an actual person', 'Can someone from AAO call me back?', 'Please quit emailing me',
      "I don't want any more newsletters"]) {
      expect(plan(['search_docs', 'escalate_to_admin', 'set_outreach_preference'], { userMessage }))
        .toEqual({ kind: 'buffer', reason: 'escape_hatch_intent' });
    }
    // Confirming Addie's own offer counts as asking.
    for (const previousAssistantText of ['Want me to escalate this to the team?',
      'Would you like me to pass this along to someone who can help?', 'Should I let the admins know?']) {
      expect(plan(['search_docs', 'escalate_to_admin'], { userMessage: 'Yes please, do that.', previousAssistantText }))
        .toEqual({ kind: 'buffer', reason: 'escape_hatch_intent' });
    }
    expect(plan(['search_docs', 'escalate_to_admin'], { userMessage: 'What is AdCP?', previousAssistantText: 'AdCP is open.' }))
      .toEqual({ kind: 'stream', withheld: ['escalate_to_admin'] });
  });
});

// ---------------------------------------------------------------------------
// Client integration: Gemini (production) provider
// ---------------------------------------------------------------------------

describe('voice sentence streaming with Gemini', () => {
  it('speaks the first sentence before the provider finishes, and stores exactly what was spoken', async () => {
    const gate = deferred();
    const f = geminiFixture([googleTurn([
      [text('AdCP is an open protocol for advertising agents. It ')],
      { pause: gate.promise },
      [text('lets buyers and sellers transact. Version 3.3 is current.')],
    ])]);
    const iterator = voiceStream(f.client, 'What is AdCP?', voiceOptions())[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toEqual({ type: 'text', text: 'AdCP is an open protocol for advertising agents. ', incremental: true });
    gate.resolve();
    const rest: StreamEvent[] = [first.value as StreamEvent];
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) rest.push(next.value);
    expect(incremental(rest)).toEqual([
      'AdCP is an open protocol for advertising agents. ',
      'It lets buyers and sellers transact. ',
    ]);
    const response = done(rest);
    expect(response.text).toBe('AdCP is an open protocol for advertising agents. It lets buyers and sellers transact. Version 3.3 is current.');
    expect(spoken(rest)).toBe(response.text);
    expect(f.fallbackStream).not.toHaveBeenCalled();
  });

  it('never speaks a ritual phrase and matches the buffered answer', async () => {
    const script = () => googleTurn([
      [text('Great question. AdCP 3.3 adds new fields, e.g. ')],
      [text('reporting ones. To be clear, it is free to use. ')],
      [text('That is the gist.')],
    ]);
    const streamed = await collect(voiceStream(geminiFixture([script()]).client, 'What changed?', voiceOptions()));
    const buffered = await collect(voiceStream(geminiFixture([script()]).client, 'What changed?', voiceOptions({ incrementalTextDelivery: undefined })));
    for (const chunk of incremental(streamed)) expect(chunk.toLowerCase()).not.toMatch(/great question|to be clear/);
    expect(incremental(streamed).length).toBeGreaterThan(0);
    expect(done(streamed).text).toBe(done(buffered).text);
    expect(spoken(streamed)).toBe(done(streamed).text);
  });

  it('keeps a turn buffered when any tool on its surface can take an action', async () => {
    const f = geminiFixture([googleTurn([[text('Your invoice is ready. ')], [text('I can send it now.')]])]);
    const events = await collect(voiceStream(f.client, 'Send my invoice', voiceOptions({ allowedToolNames: ['list_working_groups', 'send_invoice'] })));
    expect(incremental(events)).toEqual([]);
    expect(events.filter((event) => event.type === 'text')).toEqual([{ type: 'text', text: done(events).text }]);
    expect(mocks.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'addie_voice_sentence_stream_plan', plan: 'buffer', reason: 'action_tools' }),
      expect.any(String),
    );
  });

  it('streams on a read-only surface by withholding the always-available escalation tools', async () => {
    const f = geminiFixture([googleTurn([[text('AdCP is open. '), text('Anyone can use it.')]])], {
      escalate_to_admin: async () => 'Escalated.',
    });
    const events = await collect(voiceStream(f.client, 'What is AdCP?', voiceOptions({ allowedToolNames: ['list_working_groups', 'escalate_to_admin'] })));
    expect(incremental(events)).toEqual(['AdCP is open. ']);
    expect(spoken(events)).toBe(done(events).text);
    // The model is offered only read-only functions on this turn.
    const config = (f.payloads[0] as { config: { tools: Array<{ functionDeclarations: Array<{ name: string }> }>;
      toolConfig: { functionCallingConfig: { allowedFunctionNames: string[] } } } }).config;
    expect(config.tools.flatMap((tool) => tool.functionDeclarations.map((declaration) => declaration.name))).toEqual(['list_working_groups']);
    expect(config.toolConfig.functionCallingConfig.allowedFunctionNames).toEqual(['list_working_groups']);
    expect(mocks.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'addie_voice_sentence_stream_plan', plan: 'stream', withheld_tools: ['escalate_to_admin'] }),
      expect.any(String),
    );
  });

  it('holds narration before a lookup, then streams the post-tool answer with it', async () => {
    const script = () => [
      googleTurn([[text('Let me check the docs.')], [call('search_docs')]]),
      googleTurn([[text('AdCP 3.3 is the current stable release. It shipped this month.')]]),
    ];
    const options = voiceOptions({ allowedToolNames: ['search_docs'], selectedToolSetNames: ['knowledge'] });
    const f = geminiFixture(script());
    const events = await collect(voiceStream(f.client, 'Which AdCP version is current?', options));
    const order = events.map((event) => event.type === 'text' && event.incremental ? 'incremental' : event.type);
    // Nothing is spoken before the lookup settles; the filler covers the wait.
    expect(order.indexOf('incremental')).toBeGreaterThan(order.indexOf('tool_end'));
    expect(incremental(events)[0]).toBe('Let me check the docs.\n\nAdCP 3.3 is the current stable release. ');
    const response = done(events);
    expect(response.text).toBe('Let me check the docs.\n\nAdCP 3.3 is the current stable release. It shipped this month.');
    expect(spoken(events)).toBe(response.text);
    const buffered = await collect(voiceStream(geminiFixture(script()).client, 'Which AdCP version is current?',
      { ...options, incrementalTextDelivery: undefined }));
    expect(done(buffered).text).toBe(response.text);
  });

  it('holds a direct answer while an unused lookup tool is still on the surface', async () => {
    const f = geminiFixture([googleTurn([[text('AdCP is open. '), text('Anyone can use it.')]])]);
    const events = await collect(voiceStream(f.client, 'What is AdCP?', voiceOptions({ allowedToolNames: ['search_docs'] })));
    expect(incremental(events)).toEqual([]);
    expect(spoken(events)).toBe(done(events).text);
  });

  it('holds an unsupported outcome claim and delivers the checked answer', async () => {
    const f = geminiFixture([googleTurn([
      [text('Sorry about the sign-up problem. I have escalated this to the support team. ')],
      [text('They will reach out soon.')],
    ])]);
    const events = await collect(voiceStream(f.client, 'My registration is broken', voiceOptions()));
    expect(incremental(events)).toEqual(['Sorry about the sign-up problem. ']);
    const response = done(events);
    expect(response.text).toContain(DIRECT_SUPPORT);
    expect(response.text.toLowerCase()).not.toContain('escalated this');
    expect(spoken(events)).toBe(response.text);
  });

  it('never speaks narration before lookups that all fail', async () => {
    const script = () => [
      googleTurn([[text('AdCP 3.3 renamed buyer_ref to buyer_id. Let me confirm.')], [call('search_docs')]]),
      googleTurn([[text('Confirmed. It was renamed in 1999.')]]),
    ];
    const failing = { search_docs: async () => { throw new Error('search backend down'); } };
    const options = voiceOptions({ allowedToolNames: ['search_docs'], selectedToolSetNames: ['knowledge'] });
    const events = await collect(voiceStream(geminiFixture(script(), failing).client, 'What did 3.3 rename?', options));
    expect(incremental(events)).toEqual([]);
    expect(done(events).text).toBe(FAILED_LOOKUP_EVIDENCE_RESPONSE);
    expect(spoken(events)).toBe(FAILED_LOOKUP_EVIDENCE_RESPONSE);
    const buffered = await collect(voiceStream(geminiFixture(script(), failing).client, 'What did 3.3 rename?',
      { ...options, incrementalTextDelivery: undefined }));
    expect(done(buffered).text).toBe(done(events).text);
  });

  it('never speaks a support claim that later context would make the check replace', async () => {
    const f = geminiFixture([googleTurn([
      [text("I've flagged this issue. ")],
      [text('Your sign-up should work after that.')],
    ])]);
    const events = await collect(voiceStream(f.client, 'Something is off', voiceOptions()));
    expect(incremental(events)).toEqual([]);
    const response = done(events);
    expect(response.text).toContain(DIRECT_SUPPORT);
    expect(spoken(events)).toBe(response.text);
    expect(spoken(events).toLowerCase()).not.toContain('flagged');
  });

  it('never speaks an emphasized sentence the check would judge together with a later claim', async () => {
    const f = geminiFixture([googleTurn([
      [text("**Short answer: yes.** I've flagged this to the team. ")],
      [text('Anything else?')],
    ])]);
    const events = await collect(voiceStream(f.client, 'Is this a bug?', voiceOptions()));
    const buffered = await collect(voiceStream(geminiFixture([googleTurn([
      [text("**Short answer: yes.** I've flagged this to the team. ")],
      [text('Anything else?')],
    ])]).client, 'Is this a bug?', voiceOptions({ incrementalTextDelivery: undefined })));
    expect(incremental(events)).toEqual([]);
    expect(done(events).text).toBe(done(buffered).text);
    expect(spoken(events)).toBe(done(events).text);
  });

  it('never speaks a JSON validation claim or payload early', async () => {
    const script = () => [
      googleTurn([[text('Here is the product:\n```json\n{"name": "Spring"}\n```\nChecking it now.')], [call('validate_json')]]),
      googleTurn([[text('Validation succeeded. Here is one more:\n```json\n{"name": "Fall"}\n```\nThat is all for now.')]]),
    ];
    const handlers = { validate_json: async () => '✅ **Valid!** The JSON validates successfully against https://adcontextprotocol.org/schemas/3.1.0/core/product.json' };
    const options = voiceOptions({ allowedToolNames: ['validate_json'], selectedToolSetNames: ['schema_reference'] });
    const events = await collect(voiceStream(geminiFixture(script(), handlers).client, 'Validate these', options));
    const buffered = await collect(voiceStream(geminiFixture(script(), handlers).client, 'Validate these',
      { ...options, incrementalTextDelivery: undefined }));
    for (const chunk of incremental(events)) expect(chunk.toLowerCase()).not.toMatch(/validat|```/);
    expect(done(events).text).toBe(done(buffered).text);
    expect(spoken(events)).toBe(done(events).text);
  });

  it('never speaks a half-sentence when the answer is truncated after release', async () => {
    const f = geminiFixture([googleTurn([
      [text('AdCP is a protocol. It has tasks. ')],
      [text('Sellers expose prod')],
    ], 'MAX_TOKENS')]);
    const events = await collect(voiceStream(f.client, 'What is AdCP?', voiceOptions()));
    expect(incremental(events)).toEqual(['AdCP is a protocol. ', 'It has tasks. ']);
    const response = done(events);
    expect(spoken(events)).toBe(response.text);
    expect(response.text).not.toContain('Sellers expose');
    expect(response.text.endsWith(OUTPUT_TRUNCATION_SUFFIX)).toBe(true);
  });

  it('aborts the in-flight provider call when the consumer closes mid-answer', async () => {
    const gate = deferred();
    const f = geminiFixture([googleTurn([
      [text('AdCP is an open protocol. It ')],
      { pause: gate.promise },
      [text('lets agents transact.')],
    ])]);
    const iterator = voiceStream(f.client, 'What is AdCP?', voiceOptions())[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toMatchObject({ type: 'text', incremental: true });
    await iterator.return(undefined);
    expect(f.signals[0]?.aborted).toBe(true);
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'addie_voice_sentence_stream_abandoned' }), expect.any(String),
    );
    expect(f.fallbackStream).not.toHaveBeenCalled();
  });

  it('keeps test_io_execution turns buffered', async () => {
    const f = geminiFixture([googleTurn([[text('I can run that IO for you. '), text('Shall I?')]])]);
    f.fork.registerTool(MEMBER_TOOLS.find((tool) => tool.name === 'test_io_execution')!, vi.fn());
    const events = await collect(voiceStream(f.client, 'Test my IO', voiceOptions({ allowedToolNames: ['list_working_groups', 'test_io_execution'] })));
    expect(incremental(events)).toEqual([]);
    expect(mocks.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'addie_voice_sentence_stream_plan', plan: 'buffer', reason: 'action_tools' }),
      expect.any(String),
    );
  });

  it('does not fall back to another provider once a sentence was spoken', async () => {
    const f = geminiFixture([googleTurn([
      [text('AdCP is an open protocol. It ')],
      { fail: new Error('connection reset') },
    ])]);
    const events = await collect(voiceStream(f.client, 'What is AdCP?', voiceOptions()));
    expect(incremental(events)).toEqual(['AdCP is an open protocol. ']);
    expect(events.at(-1)).toMatchObject({ type: 'stream_error' });
    expect(events.some((event) => event.type === 'done')).toBe(false);
    expect(f.fallbackStream).not.toHaveBeenCalled();
  });

  it('still falls back before anything is spoken', async () => {
    const f = geminiFixture([googleTurn([{ fail: new Error('connection reset') }])]);
    const events = await collect(voiceStream(f.client, 'What is AdCP?', voiceOptions()));
    expect(f.fallbackStream).toHaveBeenCalledOnce();
    expect(f.fallbackStream.mock.calls[0]![3]).toMatchObject({ incrementalTextDelivery: 'sentence' });
    expect(done(events).text).toBe(answer.text);
  });

  it('leaves every other surface on whole-turn buffering, byte for byte', async () => {
    const script = () => googleTurn([[text('AdCP is open. ')], [text('Agents use it. Great question.')]]);
    const withOption = await collect(voiceStream(geminiFixture([script()]).client, 'What is AdCP?', voiceOptions(), 'web'));
    const without = await collect(voiceStream(geminiFixture([script()]).client, 'What is AdCP?', voiceOptions({ incrementalTextDelivery: undefined }), 'web'));
    expect(incremental(withOption)).toEqual([]);
    expect(withOption.map((event) => event.type)).toEqual(without.map((event) => event.type));
    expect(spoken(withOption)).toBe(spoken(without));
    expect(done(withOption).text).toBe(done(without).text);
  });
});

// ---------------------------------------------------------------------------
// Client integration: Sonnet (rollback) provider
// ---------------------------------------------------------------------------

describe('voice sentence streaming with Sonnet', () => {
  function anthropicTurn(deltas: string[], pause?: Promise<void>) {
    return {
      async *[Symbol.asyncIterator]() {
        for (const [index, delta] of deltas.entries()) {
          if (pause && index === 1) await pause;
          yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } };
        }
      },
      finalMessage: async () => ({
        type: 'message', role: 'assistant', stop_reason: 'end_turn', stop_sequence: null,
        content: [{ type: 'text', text: deltas.join('') }],
        usage: { input_tokens: 10, output_tokens: 10 },
      }),
    };
  }

  it('releases sentences live and stores exactly what was spoken', async () => {
    vi.stubEnv('ADDIE_RESPONSE_PROVIDER', 'sonnet');
    const gate = deferred();
    mocks.anthropicStream.mockReturnValueOnce(anthropicTurn([
      'Great question. AdCP is an open protocol. It ', 'lets agents buy media. Ask me more.',
    ], gate.promise));
    const client = new AddieClaudeClient('unused', AddieModelConfig.chat);
    client.registerTool({ name: 'list_working_groups', description: 'groups', input_schema: { type: 'object', properties: {} } }, vi.fn());
    const iterator = voiceStream(client, 'What is AdCP?', voiceOptions())[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toEqual({ type: 'text', text: 'AdCP is an open protocol. ', incremental: true });
    gate.resolve();
    const events: StreamEvent[] = [first.value as StreamEvent];
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) events.push(next.value);
    const response = done(events);
    expect(response.text).toBe('AdCP is an open protocol. It lets agents buy media. Ask me more.');
    expect(spoken(events)).toBe(response.text);
  });

  it('keeps action-capable Sonnet turns buffered', async () => {
    vi.stubEnv('ADDIE_RESPONSE_PROVIDER', 'sonnet');
    mocks.anthropicStream.mockReturnValueOnce(anthropicTurn(['I can do that. ', 'Shall I send it?']));
    const client = new AddieClaudeClient('unused', AddieModelConfig.chat);
    for (const name of ['list_working_groups', 'send_invoice']) {
      client.registerTool({ name, description: name, input_schema: { type: 'object', properties: {} } }, vi.fn());
    }
    const events = await collect(voiceStream(client, 'Send my invoice', voiceOptions({ allowedToolNames: ['list_working_groups', 'send_invoice'] })));
    expect(incremental(events)).toEqual([]);
    expect(spoken(events)).toBe(done(events).text);
  });
});
