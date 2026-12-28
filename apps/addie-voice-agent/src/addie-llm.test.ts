import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { initializeLogger, llm } from '@livekit/agents';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAddieLlm, withVoiceSession } from './addie-llm.js';

const SECRET = 'livekit-llm-secret-0123456789abcdefghijklmnop';
const VOICE_SESSION = 'eyJ0aHJlYWRfaWQiOiJ4In0.c2lnbmF0dXJl';
const CONVERSATION_ID = 'addie-11111111-1111-4111-8111-111111111111';

interface CapturedRequest {
  method?: string;
  url?: string;
  authorization?: string;
  body: Record<string, unknown>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

/** A stand-in for Addie's POST /api/addie/v1/chat/completions SSE stream. */
function startFakeAddie(captured: CapturedRequest[]): Promise<Server> {
  const server = createServer(async (req, res) => {
    const raw = await readBody(req);
    captured.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      body: JSON.parse(raw) as Record<string, unknown>,
    });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) => res.write(`data: ${JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'addie',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`);
    chunk({ role: 'assistant', content: '' });
    chunk({ content: 'AdCP is ' });
    chunk({ content: 'the Ad Context Protocol.' });
    chunk({}, 'stop');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

describe('Addie LLM node', () => {
  const captured: CapturedRequest[] = [];
  let server: Server;
  let baseURL: string;

  beforeAll(async () => {
    initializeLogger({ pretty: false, level: 'warn' });
    server = await startFakeAddie(captured);
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/addie/v1`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('calls the chat-completions endpoint with the LiveKit secret and the voice-session capability', async () => {
    const addie = createAddieLlm({
      baseURL,
      secret: SECRET,
      binding: { voiceSession: VOICE_SESSION, conversationId: CONVERSATION_ID },
    });
    const chatCtx = llm.ChatContext.empty();
    chatCtx.addMessage({ role: 'system', content: 'agent instructions' });
    chatCtx.addMessage({ role: 'assistant', content: "Hi Ada, I'm Addie!" });
    chatCtx.addMessage({ role: 'user', content: 'What is AdCP?' });

    let text = '';
    const stream = addie.chat({ chatCtx });
    for await (const chunk of stream) {
      text += chunk.delta?.content ?? '';
    }

    expect(text).toBe('AdCP is the Ad Context Protocol.');
    expect(captured).toHaveLength(1);
    const [request] = captured;
    expect(request.method).toBe('POST');
    expect(request.url).toBe('/api/addie/v1/chat/completions');
    expect(request.authorization).toBe(`Bearer ${SECRET}`);
    expect(request.body.model).toBe('addie');
    expect(request.body.stream).toBe(true);
    expect(request.body.conversation_id).toBe(CONVERSATION_ID);

    const messages = request.body.messages as Array<{ role: string; content: unknown }>;
    // Exactly one capability marker, in its own leading system message —
    // the shape the endpoint's `[conductor:voice_session=…]` scan accepts.
    expect(messages[0]).toEqual({ role: 'system', content: `[conductor:voice_session=${VOICE_SESSION}]` });
    const markers = JSON.stringify(messages).match(/\[conductor:voice_session=/g) ?? [];
    expect(markers).toHaveLength(1);
    expect(messages.at(-1)).toEqual({ role: 'user', content: 'What is AdCP?' });
    expect(messages.some((m) => m.role === 'assistant' && m.content === "Hi Ada, I'm Addie!")).toBe(true);
  });
});

describe('withVoiceSession', () => {
  it('reports a revoked or expired capability so the worker can end the call', async () => {
    const revoked = vi.fn();
    const respond = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
    const url = 'https://example.test/api/addie/v1/chat/completions';
    const init = { method: 'POST', body: JSON.stringify({ messages: [] }) };

    const reauth = withVoiceSession(respond(409, { error: { code: 'voice_reauthentication_required' } }), {
      voiceSession: VOICE_SESSION, conversationId: CONVERSATION_ID, onSessionRevoked: revoked,
    });
    const response = await reauth(url, init);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { code: 'voice_reauthentication_required' } });
    expect(revoked).toHaveBeenCalledTimes(1);

    // A turn already in progress elsewhere is a retryable 409, not a revocation.
    await withVoiceSession(respond(409, { error: { code: 'voice_turn_in_progress' } }), {
      voiceSession: VOICE_SESSION, conversationId: CONVERSATION_ID, onSessionRevoked: revoked,
    })(url, init);
    expect(revoked).toHaveBeenCalledTimes(1);
  });

  it('leaves non chat-completions requests untouched', async () => {
    const seen: Array<{ url: string; body?: unknown }> = [];
    const wrapped = withVoiceSession(async (input, init) => {
      seen.push({ url: String(input), body: init?.body });
      return new Response('{}');
    }, { voiceSession: VOICE_SESSION, conversationId: CONVERSATION_ID });

    await wrapped('https://example.test/api/addie/v1/models', { method: 'GET' });
    await wrapped('https://example.test/api/addie/v1/chat/completions', { method: 'POST', body: 'not json' });

    expect(seen).toEqual([
      { url: 'https://example.test/api/addie/v1/models', body: undefined },
      { url: 'https://example.test/api/addie/v1/chat/completions', body: 'not json' },
    ]);
  });
});
