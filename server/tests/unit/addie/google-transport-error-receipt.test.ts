import { ApiError, type GenerateContentResponse } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import { collectModelResponse } from '../../../src/addie/model-providers/events.js';
import {
  GOOGLE_ROUTER_MODEL,
  GoogleGenerateContentProvider,
  googleTransportErrorReceipt,
} from '../../../src/addie/model-providers/google-generate-content-provider.js';
import {
  MODEL_PROVIDER_ADAPTER_FAILURE_MESSAGE,
  createModelProviderAdapterError,
  modelProviderAdapterErrorReceipt,
  modelProviderAdapterFailure,
  type ModelRequest,
} from '../../../src/addie/model-providers/model-provider.js';

const request: ModelRequest = {
  model: GOOGLE_ROUTER_MODEL,
  system: [{ text: 'Route this request.' }],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  tools: [],
  maxOutputTokens: 300,
};

/** What `@google/genai` throws for a JSON error response. */
function apiError(status: number, body: unknown): ApiError {
  return new ApiError({ message: JSON.stringify(body), status });
}

const INVALID_KEY_BODY = {
  error: {
    code: 400,
    message: 'API key not valid. Please pass a valid API key.',
    status: 'INVALID_ARGUMENT',
    details: [
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID', domain: 'googleapis.com', metadata: { service: 'generativelanguage.googleapis.com' } },
      { '@type': 'type.googleapis.com/google.rpc.LocalizedMessage', locale: 'en-US', message: 'API key not valid. Please pass a valid API key.' },
    ],
  },
};

function badRequest(fields: unknown[]) {
  return {
    error: {
      code: 400, message: 'Invalid JSON payload received.', status: 'INVALID_ARGUMENT',
      details: [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: fields.map((field) => ({ field, description: 'secret description text' })) }],
    },
  };
}

function rejectingProvider(error: unknown) {
  return new GoogleGenerateContentProvider('unused', { models: { generateContent: vi.fn().mockRejectedValue(error) } });
}

async function adapterErrorFor(error: unknown): Promise<unknown> {
  return collectModelResponse(rejectingProvider(error).respond(request)).then(() => { throw new Error('expected rejection'); }, (caught: unknown) => caught);
}

describe('Google transport error receipt', () => {
  it('extracts only Google status and ErrorInfo.reason from an SDK ApiError', () => {
    expect(googleTransportErrorReceipt(apiError(400, INVALID_KEY_BODY))).toEqual({ status: 'INVALID_ARGUMENT', reason: 'API_KEY_INVALID' });
  });

  it('extracts BadRequest field paths only, capped at five, without descriptions', () => {
    const fields = ['contents[0].parts[1].function_call', 'generation_config.thinking_config.thinking_level', 'tools[0].function_declarations[2].parameters', 'a', 'b', 'c', 'd'];
    const receipt = googleTransportErrorReceipt(apiError(400, badRequest(fields)));
    expect(receipt).toEqual({ status: 'INVALID_ARGUMENT', fields: fields.slice(0, 5) });
    expect(JSON.stringify(receipt)).not.toContain('description');
  });

  it.each([
    ['a lowercase reason', { error: { status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'api_key_invalid' }] } }, { status: 'INVALID_ARGUMENT' }],
    ['an injection-like reason', { error: { status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID\n::error::x' }] } }, { status: 'INVALID_ARGUMENT' }],
    ['an over-long status', { error: { status: 'A'.repeat(65) } }, undefined],
    ['a numeric status', { error: { status: 400 } }, undefined],
    ['an object reason', { error: { details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: { code: 'X' } }] } }, undefined],
    ['a status with spaces', { error: { status: 'Bad Request' } }, undefined],
    ['a non-object body', ['INVALID_ARGUMENT'], undefined],
    ['a field list with one bad path', badRequest(['contents[0].parts', 'contents; drop']), { status: 'INVALID_ARGUMENT' }],
    ['an over-long field path', badRequest([`a${'.b'.repeat(64)}`]), { status: 'INVALID_ARGUMENT' }],
    ['non-string fields', badRequest([7, null]), { status: 'INVALID_ARGUMENT' }],
    ['too many field violations', badRequest(Array.from({ length: 65 }, (_, index) => `field_${index}`)), { status: 'INVALID_ARGUMENT' }],
  ])('rejects %s rather than truncating it', (_label, body, expected) => {
    expect(googleTransportErrorReceipt(apiError(400, body))).toEqual(expected);
  });

  it('ignores oversized, non-JSON and non-error inputs', () => {
    expect(googleTransportErrorReceipt(new ApiError({ message: JSON.stringify({ error: { status: 'INVALID_ARGUMENT', pad: 'x'.repeat(16_384) } }), status: 400 }))).toBeUndefined();
    expect(googleTransportErrorReceipt(new ApiError({ message: 'Bad Request', status: 400 }))).toBeUndefined();
    expect(googleTransportErrorReceipt(new Error('{"error":"INVALID_ARGUMENT"}'))).toBeUndefined();
    expect(googleTransportErrorReceipt('{"error":{"status":"INVALID_ARGUMENT"}}')).toBeUndefined();
    expect(googleTransportErrorReceipt(null)).toBeUndefined();
  });

  it('never invokes a message getter or a hostile proxy trap', () => {
    const getter = vi.fn(() => JSON.stringify(INVALID_KEY_BODY));
    const accessor = {};
    Object.defineProperty(accessor, 'message', { get: getter });
    expect(googleTransportErrorReceipt(accessor)).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
    const hostile = new Proxy({}, { getOwnPropertyDescriptor: () => { throw new Error('trap'); } });
    expect(googleTransportErrorReceipt(hostile)).toBeUndefined();
  });

  it('puts the receipt on the adapter error without changing its message or failure() shape', async () => {
    const caught = await adapterErrorFor(apiError(400, INVALID_KEY_BODY));
    expect((caught as Error).message).toBe(MODEL_PROVIDER_ADAPTER_FAILURE_MESSAGE);
    // Production logs spread failure(); it keeps exactly its two fields.
    expect(modelProviderAdapterFailure(caught)).toEqual({ kind: 'provider_transport', httpStatus: 400 });
    expect(modelProviderAdapterErrorReceipt(caught)).toEqual({ status: 'INVALID_ARGUMENT', reason: 'API_KEY_INVALID' });
    expect(JSON.stringify(caught)).not.toContain('API_KEY_INVALID');
    expect(String(caught)).not.toContain('API key not valid');
  });

  it('does not inspect a rejection after the signal aborted', async () => {
    const trap = vi.fn(() => { throw new Error('trap'); });
    const hostile = new Proxy(new Error('x'), { get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap, has: trap, ownKeys: trap });
    const controller = new AbortController();
    const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent: vi.fn(async () => { controller.abort(); throw hostile; }) } });
    const caught = await collectModelResponse(provider.respond(request, { signal: controller.signal })).then(() => undefined, (error: unknown) => error);
    expect(trap).not.toHaveBeenCalled();
    expect(modelProviderAdapterFailure(caught)).toEqual({ kind: 'provider_transport' });
    expect(modelProviderAdapterErrorReceipt(caught)).toBeUndefined();
  });

  it('re-validates a receipt passed directly to the adapter error factory', () => {
    expect(modelProviderAdapterErrorReceipt(createModelProviderAdapterError('provider_transport', 400, { status: 'invalid', reason: 'OK_REASON', fields: ['ok.path', 'bad path'] })))
      .toEqual({ reason: 'OK_REASON' });
    expect(modelProviderAdapterErrorReceipt(createModelProviderAdapterError('provider_transport', 400, {}))).toBeUndefined();
    expect(modelProviderAdapterErrorReceipt(new Error('plain'))).toBeUndefined();
  });

  it('keeps a successful response unaffected', async () => {
    const response = { responseId: 'r', modelVersion: GOOGLE_ROUTER_MODEL, candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } } as GenerateContentResponse;
    const provider = new GoogleGenerateContentProvider('unused', { models: { generateContent: vi.fn().mockResolvedValue(response) } });
    await expect(collectModelResponse(provider.respond(request))).resolves.toMatchObject({ model: GOOGLE_ROUTER_MODEL });
  });
});
