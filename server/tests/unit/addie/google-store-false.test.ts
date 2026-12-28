import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectModelResponse } from '../../../src/addie/model-providers/events.js';
import {
  GOOGLE_RESPONSE_MODEL,
  GoogleGenerateContentProvider,
  prepareGoogleGenerateContentEvaluationRequest,
} from '../../../src/addie/model-providers/google-generate-content-provider.js';
import type { ModelRequest } from '../../../src/addie/model-providers/model-provider.js';

vi.mock('../../../src/logger.js', () => {
  const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => logger };
  return { createLogger: () => logger, logger };
});

// Wire-level check against the real @google/genai client (not mocked here):
// every Addie Gemini request must carry a top-level `store: false`, so Google
// does not log the conversation even when the project-level default is on.

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    model: GOOGLE_RESPONSE_MODEL,
    system: [{ text: 'You are Addie.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [],
    maxOutputTokens: 64,
    ...overrides,
  };
}

const okPayload = {
  candidates: [{ content: { role: 'model', parts: [{ text: 'hi there' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
  modelVersion: GOOGLE_RESPONSE_MODEL,
  responseId: 'resp-store-false',
};

function captureFetch() {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    if (String(url).includes('streamGenerateContent')) {
      return new Response(`data: ${JSON.stringify(okPayload)}\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    return new Response(JSON.stringify(okPayload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Gemini requests opt out of Google request logging', () => {
  it.each([false, true])('sends store:false on the wire (stream=%s)', async (stream) => {
    const calls = captureFetch();
    const provider = GoogleGenerateContentProvider.forProductionResponses('test-key');

    await expect(collectModelResponse(provider.respond(request(), { stream })))
      .resolves.toMatchObject({ provider: 'google', model: GOOGLE_RESPONSE_MODEL });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain(stream ? ':streamGenerateContent' : ':generateContent');
    expect(calls[0].body.store).toBe(false);
  });

  it('keeps store:false on requests with tools and structured output', () => {
    const provider = GoogleGenerateContentProvider.forProductionResponses('unused');
    const withTools = provider.prepare(request({
      tools: [{ name: 'search_docs', description: 'Search docs', inputSchema: { type: 'object' } }],
    }));
    expect(withTools.providerRequest).toMatchObject({ config: { store: false } });

    const structured = provider.prepare(request({ outputSchema: { name: 'plan', schema: { type: 'object' } } }));
    expect(structured.providerRequest).toMatchObject({ config: { store: false } });
  });

  it('keeps store:false on evaluation requests', () => {
    expect(prepareGoogleGenerateContentEvaluationRequest(request()))
      .toMatchObject({ config: { store: false } });
  });
});
