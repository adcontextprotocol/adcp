/**
 * The worker's LLM node: the stock OpenAI-compatible LLM from
 * @livekit/agents-plugin-openai, pointed at Addie's own
 * POST /api/addie/v1/chat/completions. Addie's brain, tools, cost caps,
 * transcripts and router all stay server-side.
 *
 * The signed voice-session capability is injected at the HTTP boundary as its
 * own system message (the same `[conductor:voice_session=…]` contract Tavus
 * uses) rather than living in the agent's instructions, so it never enters the
 * agent's chat context, transcripts or recordings.
 */
import { OpenAI } from 'openai';
import * as openai from '@livekit/agents-plugin-openai';

export const ADDIE_MODEL = 'addie';

export interface VoiceSessionBinding {
  voiceSession: string;
  conversationId: string;
  /**
   * Called when the endpoint answers 409 voice_reauthentication_required:
   * the capability expired or was revoked, so every later turn would fail too.
   */
  onSessionRevoked?: () => void;
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/**
 * Wrap fetch so every chat-completions request carries the session
 * capability and the provider conversation id (an extra consistency check the
 * endpoint enforces). Other requests pass through untouched.
 */
export function withVoiceSession(baseFetch: FetchLike, binding: VoiceSessionBinding): FetchLike {
  const marker = `[conductor:voice_session=${binding.voiceSession}]`;
  return async (input, init) => {
    if (!requestUrl(input).endsWith('/chat/completions') || typeof init?.body !== 'string') {
      return baseFetch(input, init);
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(init.body) as Record<string, unknown>;
    } catch {
      return baseFetch(input, init);
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    body.messages = [{ role: 'system', content: marker }, ...messages];
    body.conversation_id = binding.conversationId;
    const response = await baseFetch(input, { ...init, body: JSON.stringify(body) });
    if (response.status === 409 && binding.onSessionRevoked) {
      const payload = await response.clone().json().catch(() => null) as { error?: { code?: unknown } } | null;
      if (payload?.error?.code === 'voice_reauthentication_required') binding.onSessionRevoked();
    }
    return response;
  };
}

export function createAddieOpenAIClient(input: {
  baseURL: string;
  secret: string;
  binding: VoiceSessionBinding;
  fetch?: FetchLike;
}): OpenAI {
  return new OpenAI({
    baseURL: input.baseURL,
    apiKey: input.secret,
    // Addie's endpoint already de-duplicates retried turns, but a retry after
    // a user interruption would only replay a reply nobody is waiting for.
    maxRetries: 0,
    timeout: 60_000,
    fetch: withVoiceSession(input.fetch ?? globalThis.fetch, input.binding),
  });
}

export function createAddieLlm(input: {
  baseURL: string;
  secret: string;
  binding: VoiceSessionBinding;
  fetch?: FetchLike;
}): openai.LLM {
  return new openai.LLM({
    model: ADDIE_MODEL,
    client: createAddieOpenAIClient(input),
  });
}
