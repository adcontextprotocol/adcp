/**
 * The event/member mode of a voice session comes only from the signing domain
 * of its server-issued token, confirmed by the stored binding and thread. No
 * claim edit, stored-context edit or cross-use of tokens can turn an event
 * session into a member session or the reverse.
 */
import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ queryWithTimeout: vi.fn() }));

vi.mock('../../src/db/authorization-epoch-db.js', () => ({ getAuthorizationFingerprint: vi.fn() }));
vi.mock('../../src/auth/workos-client.js', () => ({ getAuthorizationEnforcementWorkos: vi.fn() }));
vi.mock('../../src/db/client.js', () => ({
  queryWithTimeout: mocks.queryWithTimeout,
  withDatabaseDeadline: (_deadline: number, work: () => unknown) => work(),
}));

import {
  EVENT_VOICE_SESSION_MAX_DURATION_SECONDS,
  issueVoiceCallbackBinding,
  resolveVoiceCallback,
  VoiceAuthorizationUnavailableError,
} from '../../src/addie/voice-authorization.js';
import { EVENT_GUEST_PRINCIPAL_ID } from '../../src/addie/event-voice-principal.js';

const threadId = '44444444-4444-4444-8444-444444444444';
const externalId = `addie-${threadId}`;
const marker = {
  version: 1,
  mode: 'event',
  event_id: '55555555-5555-4555-8555-555555555555',
  label: 'Party',
  transport: 'tavus',
  created_at: '2026-12-29T17:00:00.000Z',
};

function eventThread(binding: object) {
  return {
    thread_id: threadId,
    channel: 'video',
    external_id: externalId,
    user_type: 'anonymous',
    user_id: EVENT_GUEST_PRINCIPAL_ID,
    context: {
      event_session: { ...marker },
      voice_callback_binding: { ...binding, provider_conversation_id: 'tavus-event' },
      tavus_conversation_id: 'tavus-event',
    },
  };
}

function memberThread(binding: object) {
  return {
    thread_id: threadId,
    channel: 'video',
    external_id: externalId,
    user_type: 'workos',
    user_id: 'user_member',
    context: {
      voice_callback_binding: { ...binding, provider_conversation_id: 'tavus-event' },
      tavus_conversation_id: 'tavus-event',
    },
  };
}

/** Sign arbitrary claims the way an attacker holding the secret's output would need to. */
function resign(token: string, mutate: (claims: Record<string, unknown>) => void, domain: string): string {
  const [payload] = token.split('.');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  mutate(claims);
  const encoded = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const mac = crypto.createHmac('sha256', process.env.TAVUS_LLM_SECRET!).update(domain).update(encoded).digest('base64url');
  return `${encoded}.${mac}`;
}

describe('event voice session token mode', () => {
  const previousSecret = process.env.TAVUS_LLM_SECRET;

  beforeEach(() => {
    vi.resetAllMocks();
    process.env.TAVUS_LLM_SECRET = 'test-callback-secret';
  });

  afterEach(() => {
    if (previousSecret === undefined) delete process.env.TAVUS_LLM_SECRET;
    else process.env.TAVUS_LLM_SECRET = previousSecret;
  });

  it('verifies an event token for its guest-owned, marked thread as event mode', async () => {
    const issued = issueVoiceCallbackBinding(threadId, externalId, 3600, 'event');
    expect(issued.binding.mode).toBe('event');
    mocks.queryWithTimeout.mockResolvedValue({ rows: [eventThread(issued.binding)] });
    const decision = await resolveVoiceCallback(issued.token, 'tavus-event');
    expect(decision.status).toBe('verified');
    expect(decision.status === 'verified' && decision.mode).toBe('event');
  });

  it('keeps existing member tokens in member mode', async () => {
    const issued = issueVoiceCallbackBinding(threadId, externalId, 3600);
    expect(issued.binding).not.toHaveProperty('mode');
    mocks.queryWithTimeout.mockResolvedValue({ rows: [memberThread(issued.binding)] });
    const decision = await resolveVoiceCallback(issued.token);
    expect(decision.status === 'verified' && decision.mode).toBe('member');
  });

  it('never verifies a member token against an event thread, even with its binding', async () => {
    const issued = issueVoiceCallbackBinding(threadId, externalId, 3600);
    mocks.queryWithTimeout.mockResolvedValue({ rows: [eventThread(issued.binding)] });
    await expect(resolveVoiceCallback(issued.token)).resolves.toEqual({ status: 'invalid' });
  });

  it('never verifies an event token against a member-owned thread', async () => {
    const issued = issueVoiceCallbackBinding(threadId, externalId, 3600, 'event');
    mocks.queryWithTimeout.mockResolvedValue({ rows: [memberThread(issued.binding)] });
    await expect(resolveVoiceCallback(issued.token)).resolves.toEqual({ status: 'invalid' });
  });

  it.each([
    ['event claims stripped of mode under the event MAC', (c: Record<string, unknown>) => { delete c.mode; }, 'adcp:tavus-callback:event:v1\0', 'event'],
    ['member claims given an event mode under the member MAC', (c: Record<string, unknown>) => { c.mode = 'event'; }, 'adcp:tavus-callback:v1\0', 'member'],
    ['member claims given a member mode label', (c: Record<string, unknown>) => { c.mode = 'member'; }, 'adcp:tavus-callback:v1\0', 'member'],
  ] as const)('rejects %s', async (_label, mutate, domain, issuedMode) => {
    const issued = issueVoiceCallbackBinding(threadId, externalId, 3600, issuedMode);
    const forged = resign(issued.token, mutate, domain);
    mocks.queryWithTimeout.mockResolvedValue({
      rows: [issuedMode === 'event' ? eventThread(issued.binding) : memberThread(issued.binding)],
    });
    await expect(resolveVoiceCallback(forged)).resolves.toEqual({ status: 'invalid' });
  });

  it('rejects an event token whose MAC is re-labelled with the member payload', async () => {
    const event = issueVoiceCallbackBinding(threadId, externalId, 3600, 'event');
    const member = issueVoiceCallbackBinding(threadId, externalId, 3600);
    const spliced = `${member.token.split('.')[0]}.${event.token.split('.')[1]}`;
    await expect(resolveVoiceCallback(spliced)).resolves.toEqual({ status: 'invalid' });
    expect(mocks.queryWithTimeout).not.toHaveBeenCalled();
  });

  it.each(['marker_removed', 'marker_malformed', 'owner_not_guest', 'owner_type_workos', 'binding_mode_removed'])(
    'fails closed when the stored event thread is altered: %s', async (condition) => {
      const issued = issueVoiceCallbackBinding(threadId, externalId, 3600, 'event');
      const thread = eventThread(issued.binding) as ReturnType<typeof eventThread> & Record<string, unknown>;
      const context = thread.context as Record<string, unknown>;
      if (condition === 'marker_removed') delete context.event_session;
      if (condition === 'marker_malformed') context.event_session = { mode: 'event' };
      if (condition === 'owner_not_guest') thread.user_id = 'user_admin';
      if (condition === 'owner_type_workos') thread.user_type = 'workos';
      if (condition === 'binding_mode_removed') {
        const { mode: _mode, ...rest } = context.voice_callback_binding as Record<string, unknown>;
        context.voice_callback_binding = rest;
      }
      mocks.queryWithTimeout.mockResolvedValue({ rows: [thread] });
      await expect(resolveVoiceCallback(issued.token)).resolves.toEqual({ status: 'invalid' });
    },
  );

  it('rejects a member thread that carries any event marker key', async () => {
    const issued = issueVoiceCallbackBinding(threadId, externalId, 3600);
    const thread = memberThread(issued.binding);
    (thread.context as Record<string, unknown>).event_session = null;
    mocks.queryWithTimeout.mockResolvedValue({ rows: [thread] });
    await expect(resolveVoiceCallback(issued.token)).resolves.toEqual({ status: 'invalid' });
  });

  it('bounds event sessions to one hour', () => {
    expect(EVENT_VOICE_SESSION_MAX_DURATION_SECONDS).toBe(3600);
    expect(() => issueVoiceCallbackBinding(threadId, externalId, 3601, 'event'))
      .toThrow(VoiceAuthorizationUnavailableError);
    expect(() => issueVoiceCallbackBinding(threadId, externalId, 3601)).not.toThrow();
  });
});
