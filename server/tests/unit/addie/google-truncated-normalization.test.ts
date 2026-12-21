import { describe, expect, it, vi } from 'vitest';
import type { GenerateContentResponse } from '@google/genai';
import { collectModelResponse } from '../../../src/addie/model-providers/events.js';
import {
  GOOGLE_RESPONSE_MODEL,
  GoogleGenerateContentProvider,
  normalizeGoogleResponse,
} from '../../../src/addie/model-providers/google-generate-content-provider.js';
import type { ModelRequest } from '../../../src/addie/model-providers/model-provider.js';
import { inspectModelTurn } from '../../../src/addie/model-providers/model-turn.js';

const warnings = vi.hoisted(() => vi.fn());
vi.mock('../../../src/logger.js', () => {
  const logger = { warn: warnings, info: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => logger };
  return { createLogger: () => logger, logger };
});

/** A Gemini `MAX_TOKENS` receipt; every case below is a shape the API can return when the output cap is hit. */
function truncated(
  candidate: Record<string, unknown>,
  usageMetadata: Record<string, unknown> = { promptTokenCount: 40, candidatesTokenCount: 12, thoughtsTokenCount: 20, totalTokenCount: 72 },
): GenerateContentResponse {
  return {
    responseId: 'google_truncated_1',
    modelVersion: GOOGLE_RESPONSE_MODEL,
    candidates: [{ finishReason: 'MAX_TOKENS', ...candidate }],
    usageMetadata,
  } as GenerateContentResponse;
}

const THOUGHTS_ONLY_USAGE = { promptTokenCount: 40, thoughtsTokenCount: 32, totalTokenCount: 72 };

describe('Google MAX_TOKENS normalization', () => {
  it('normalizes a cut-off text reply to a truncated response with its partial text and usage', () => {
    const normalized = normalizeGoogleResponse(truncated({
      content: { role: 'model', parts: [{ text: 'The protocol defines three ' }, { text: 'roles: buy' }] },
    }));
    expect(normalized).toMatchObject({
      finishReason: 'length',
      providerFinishReason: 'MAX_TOKENS',
      content: [{ type: 'text', text: 'The protocol defines three roles: buy' }],
      usage: { inputTokens: 40, outputTokens: 32, reasoningTokens: 20 },
    });
    expect(inspectModelTurn(normalized).action).toBe('truncated');
  });

  it.each([
    ['content with a role and no parts array', { content: { role: 'model' } }],
    ['an empty content object', { content: {} }],
    ['an empty parts array', { content: { role: 'model', parts: [] } }],
    ['omitted content', {}],
    ['a signature-only part', { content: { role: 'model', parts: [{ thoughtSignature: 'sig-only' }] } }],
    ['an empty signed text part', { content: { role: 'model', parts: [{ text: '', thoughtSignature: 'sig-empty' }] } }],
    ['a thought-only part', { content: { role: 'model', parts: [{ text: 'private reasoning', thought: true }] } }],
  ])('normalizes a thoughts-only receipt with %s to an empty truncated response', (_label, candidate) => {
    const normalized = normalizeGoogleResponse(truncated(candidate, THOUGHTS_ONLY_USAGE));
    expect(normalized.finishReason).toBe('length');
    expect(normalized.usage).toEqual({ inputTokens: 40, outputTokens: 32, reasoningTokens: 32 });
    expect(normalized.content.every((item) => item.type === 'text' && item.text === '')).toBe(true);
    // Thought text is provider-internal and must never become reply text.
    expect(JSON.stringify(normalized.content)).not.toContain('private reasoning');
  });

  it('keeps visible text but drops thought parts in a truncated reply', () => {
    const normalized = normalizeGoogleResponse(truncated({
      content: { role: 'model', parts: [{ text: 'private reasoning', thought: true }, { text: 'Visible start' }] },
    }));
    expect(normalized.content).toEqual([{ type: 'text', text: 'Visible start' }]);
  });

  it.each([
    ['a complete signed call', { functionCall: { id: 'call_1', name: 'search_docs', args: { query: 'adcp' } }, thoughtSignature: 'sig' }],
    ['a call with partial streamed arguments', { functionCall: { id: 'call_1', name: 'search_docs', partialArgs: [{ jsonPath: '$.query', stringValue: 'ad' }], willContinue: true }, thoughtSignature: 'sig' }],
    ['a call without arguments or an ID', { functionCall: { name: 'search_docs' } }],
    ['a call with non-object arguments', { functionCall: { id: 'call_1', name: 'search_docs', args: 'query=ad' } }],
    ['an unsigned call', { functionCall: { id: 'call_1', name: 'search_docs', args: {} } }],
  ])('never surfaces %s cut off by MAX_TOKENS as an executable tool call', (_label, part) => {
    const normalized = normalizeGoogleResponse(truncated({
      content: { role: 'model', parts: [{ text: 'Let me look that up.' }, part] },
    }));
    expect(normalized.finishReason).toBe('length');
    expect(normalized.content).toEqual([{ type: 'text', text: 'Let me look that up.' }]);
    expect(normalized.content.some((item) => item.type === 'tool_call')).toBe(false);
    expect(inspectModelTurn(normalized)).toMatchObject({ action: 'truncated', toolCalls: [] });
    expect(normalized.usage).toMatchObject({ inputTokens: 40, outputTokens: 32 });
  });

  it('still rejects visible output whose output usage was omitted', () => {
    expect(() => normalizeGoogleResponse(truncated(
      { content: { role: 'model', parts: [{ text: 'visible' }] } },
      THOUGHTS_ONLY_USAGE,
    ))).toThrow('output usage');
    expect(() => normalizeGoogleResponse(truncated(
      { content: { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'search_docs', args: {} }, thoughtSignature: 'sig' }] } },
      THOUGHTS_ONLY_USAGE,
    ))).toThrow('output usage');
  });

  it('keeps the strict contract for non-truncated responses', () => {
    const stop = (candidate: Record<string, unknown>) => ({ ...truncated(candidate), candidates: [{ finishReason: 'STOP', ...candidate }] }) as GenerateContentResponse;
    expect(() => normalizeGoogleResponse(stop({ content: { role: 'model' } }))).toThrow('Malformed Google response content');
    expect(() => normalizeGoogleResponse(stop({ content: { role: 'model', parts: [{ thoughtSignature: 'sig' }] } }))).toThrow('exactly one payload');
    expect(() => normalizeGoogleResponse(stop({ content: { role: 'model', parts: [{ text: 'x', thought: true }] } }))).toThrow('thought content');
    expect(() => normalizeGoogleResponse(stop({ content: { role: 'model', parts: [{ functionCall: { name: 'search_docs' } }] } }))).toThrow('Malformed Google function call');
    expect(() => normalizeGoogleResponse(truncated({ content: { role: 'user', parts: [{ text: 'x' }] } }))).toThrow('response role');
    expect(() => normalizeGoogleResponse(truncated({ content: { role: 'model', parts: [{ text: 'x', inlineData: {} }] } }))).toThrow('Unexpected Google response content');
  });
});

function productionRequest(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    model: GOOGLE_RESPONSE_MODEL,
    system: [{ text: 'You are Addie.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Give a detailed overview of the protocol.' }] }],
    tools: [{ name: 'search_docs', description: 'Search docs.', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
    reasoning: { effort: 'low' },
    maxOutputTokens: 8_192,
    ...overrides,
  };
}

describe('production Gemini response provider at the output cap', () => {
  it('delivers a cut-off streamed reply as a truncated response instead of an adapter error', async () => {
    const chunks: GenerateContentResponse[] = [
      { responseId: 'r1', modelVersion: GOOGLE_RESPONSE_MODEL, candidates: [{ content: { role: 'model', parts: [{ text: 'AdCP has ' }] } }] } as GenerateContentResponse,
      {
        responseId: 'r1', modelVersion: GOOGLE_RESPONSE_MODEL,
        candidates: [{ finishReason: 'MAX_TOKENS', content: { role: 'model', parts: [{ text: 'three parts' }] } }],
        usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 8_000, thoughtsTokenCount: 192, totalTokenCount: 9_092 },
      } as GenerateContentResponse,
    ];
    const generateContentStream = vi.fn(async () => (async function* () { yield* chunks; })());
    const provider = GoogleGenerateContentProvider.forProductionResponses('unused', {
      models: { generateContent: vi.fn(), generateContentStream },
    });
    const response = await collectModelResponse(provider.respond(productionRequest(), { stream: true }), 'google');
    expect(response).toMatchObject({
      model: GOOGLE_RESPONSE_MODEL,
      finishReason: 'length',
      content: [{ type: 'text', text: 'AdCP has three parts' }],
      usage: { inputTokens: 900, outputTokens: 8_192, reasoningTokens: 192 },
    });
    expect(inspectModelTurn(response).action).toBe('truncated');
  });

  it('returns a cut-off function call as a billed, non-executable truncated turn', async () => {
    const generateContent = vi.fn(async () => truncated({
      content: { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'search_docs', partialArgs: [], willContinue: true }, thoughtSignature: 'sig' }] },
    }));
    const provider = GoogleGenerateContentProvider.forProductionResponses('unused', { models: { generateContent } });
    const response = await collectModelResponse(provider.respond(productionRequest()), 'google');
    expect(response).toMatchObject({ finishReason: 'length', content: [], usage: { inputTokens: 40, outputTokens: 32 } });
    expect(inspectModelTurn(response)).toMatchObject({ action: 'truncated', toolCalls: [] });
    expect(warnings).toHaveBeenCalledWith({ droppedToolCalls: 1 }, 'Google truncated function call discarded');
  });
});
