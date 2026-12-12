import express from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  queryWithTimeout: vi.fn(),
  addMessage: vi.fn(),
  getOrCreateThread: vi.fn(),
  getThreadByExternalId: vi.fn(),
  patchThreadContext: vi.fn(),
  claimClientTurn: vi.fn(),
  getMessagesByClientRequestId: vi.fn(),
  renewClientTurnLease: vi.fn(),
  setClientTurnStatus: vi.fn(),
  processMessageStream: vi.fn(),
  getWebMemberContext: vi.fn(),
  isAdmin: vi.fn(),
  captureVoiceAuthorization: vi.fn(),
  resolveVoiceAuthorization: vi.fn(),
  getCommitteesLedByUser: vi.fn(),
  checkCostCap: vi.fn(),
  sessionUser: null as null | {
    id: string;
    authWorkosUserId?: string;
    firstName?: string;
    lastName?: string;
    email: string;
  },
  routeLog: [] as Array<{ level: string; args: unknown[] }>,
  tavusInfo: [] as unknown[],
}));

vi.mock('express-rate-limit', () => ({
  default: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  ipKeyGenerator: (ip: string) => ip,
}));

vi.mock('../../src/middleware/pg-rate-limit-store.js', () => ({
  CachedPostgresStore: class {},
}));

vi.mock('../../src/middleware/auth.js', () => ({
  optionalAuth: (req: Record<string, unknown>, _res: unknown, next: () => void) => {
    if (mocks.sessionUser) req.user = { ...mocks.sessionUser };
    next();
  },
}));

vi.mock('../../src/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/logger.js')>();
  const capture = (level: string) => (...args: unknown[]) => { mocks.routeLog.push({ level, args }); };
  return {
    ...actual,
    createLogger: (context: string) => {
      if (context === 'livekit-video-routes') {
        return { info: capture('info'), warn: capture('warn'), error: capture('error'), debug: capture('debug') };
      }
      const real = actual.createLogger(context);
      if (context !== 'tavus-routes') return real;
      // Record the Tavus route's info lines (turn timing) without silencing them.
      return new Proxy(real, {
        get(target, prop, receiver) {
          if (prop === 'info') return (...args: unknown[]) => { mocks.tavusInfo.push(args[0]); return target.info(...(args as [object])); };
          return Reflect.get(target, prop, receiver);
        },
      });
    },
  };
});

vi.mock('../../src/db/client.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/db/client.js')>(),
  queryWithTimeout: mocks.queryWithTimeout,
}));

vi.mock('../../src/addie/thread-service.js', () => ({
  getThreadService: () => ({
    addMessage: mocks.addMessage,
    getOrCreateThread: mocks.getOrCreateThread,
    getThreadByExternalId: mocks.getThreadByExternalId,
    patchThreadContext: mocks.patchThreadContext,
    claimClientTurn: mocks.claimClientTurn,
    getMessagesByClientRequestId: mocks.getMessagesByClientRequestId,
    renewClientTurnLease: mocks.renewClientTurnLease,
    setClientTurnStatus: mocks.setClientTurnStatus,
  }),
}));

vi.mock('../../src/addie/claude-client.js', () => ({
  AddieClaudeClient: class {
    registerTool() {}
    processMessageStream(...args: unknown[]) {
      return mocks.processMessageStream(...args);
    }
  },
}));

vi.mock('../../src/addie/claude-cost-tracker.js', () => ({
  checkCostCap: mocks.checkCostCap,
  resolveUserTierFromDb: vi.fn().mockResolvedValue('member_free'),
}));

vi.mock('../../src/addie/member-context.js', () => ({
  getWebMemberContext: mocks.getWebMemberContext,
  formatMemberContextForPrompt: () => '',
}));

vi.mock('../../src/addie/mcp/knowledge-search.js', () => ({
  initializeKnowledgeSearch: vi.fn().mockResolvedValue(undefined),
  KNOWLEDGE_TOOLS: [],
  createKnowledgeToolHandlers: () => new Map(),
  createSlackKnowledgeRequestTools: () => ({ tools: [], handlers: new Map() }),
  isSlackKnowledgeTool: () => false,
}));

vi.mock('../../src/addie/admin-status-lookup.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/addie/admin-status-lookup.js')>(),
  isAuthenticatedUserAAOAdmin: mocks.isAdmin,
}));

vi.mock('../../src/addie/voice-authorization.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/addie/voice-authorization.js')>(),
  captureVoiceAuthorization: mocks.captureVoiceAuthorization,
  resolveVoiceAuthorization: mocks.resolveVoiceAuthorization,
}));

vi.mock('../../src/db/working-group-db.js', () => ({
  WorkingGroupDatabase: class {
    getCommitteesLedByUser(userId: string) {
      return mocks.getCommitteesLedByUser(userId);
    }
  },
}));

import { createLiveKitVideoRouter } from '../../src/routes/livekit-video.js';
import { createTavusRouter } from '../../src/routes/tavus.js';
import { AAOAdminLookupUnavailableError } from '../../src/addie/admin-status-lookup.js';
import type { DispatchMetadata, LiveKitLabApi, LiveKitLabConfig } from '../../src/services/livekit-lab.js';

const THREAD_ID = '11111111-1111-4111-8111-111111111111';
const TAVUS_SECRET = 'test-tavus-llm-secret';
const LIVEKIT_SECRET = 'livekit-llm-secret-0123456789abcdefghijklmnop';
const STREAM_KEY = 'live_sk_SUPERSECRET0123456789';
const RTMP_URL = 'rtmps://live.example.test:443/app';
const CONFIG: LiveKitLabConfig = {
  url: 'wss://addie-lab.livekit.cloud',
  apiKey: 'lk-key',
  apiSecret: 'lk-secret',
  agentName: 'addie-voice',
};
const VOICE_AUTHORIZATION = {
  version: 1,
  authenticated_workos_user_id: 'admin-user',
  authorization_fingerprint: '',
};
const ADMIN = { id: 'admin-user', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.test' };

function fakeApi() {
  const dispatched: Array<{ roomName: string; agentName: string; metadata: DispatchMetadata }> = [];
  const api = {
    createRoom: vi.fn(async () => undefined),
    deleteRoom: vi.fn(async () => undefined),
    dispatchAgent: vi.fn(async (input: { roomName: string; agentName: string; metadata: DispatchMetadata }) => {
      dispatched.push(input);
      return { dispatchId: 'AD_test' };
    }),
    createParticipantToken: vi.fn(async () => 'participant.jwt'),
    startRtmpEgress: vi.fn(async () => ({ egressId: 'EG_abc123', status: 'EGRESS_STARTING' })),
    stopEgress: vi.fn(async () => ({ egressId: 'EG_abc123', status: 'EGRESS_ENDING' })),
  } satisfies LiveKitLabApi;
  return { api, dispatched };
}

function mountApp(options: { api?: LiveKitLabApi; config?: LiveKitLabConfig | null } = {}) {
  const app = express();
  app.use(express.json());
  const tavus = createTavusRouter({
    voiceClient: {
      processMessageStream(...args: unknown[]) {
        return mocks.processMessageStream(...args);
      },
      getRegisteredTools: () => [],
    },
    router: null,
  });
  const config = options.config === undefined ? CONFIG : options.config;
  app.use('/api/addie/video/lab/livekit', createLiveKitVideoRouter({
    readConfig: () => config,
    createApi: () => options.api ?? fakeApi().api,
  }));
  app.use('/api/addie/v1', tavus.llmRouter);
  return app;
}

describe('LiveKit lab routes', () => {
  const originalEnv = {
    TAVUS_LLM_SECRET: process.env.TAVUS_LLM_SECRET,
    LIVEKIT_LLM_SECRET: process.env.LIVEKIT_LLM_SECRET,
    LIVEKIT_URL: process.env.LIVEKIT_URL,
    LIVEKIT_API_KEY: process.env.LIVEKIT_API_KEY,
    LIVEKIT_API_SECRET: process.env.LIVEKIT_API_SECRET,
    LIVEKIT_EGRESS_RTMP_URL: process.env.LIVEKIT_EGRESS_RTMP_URL,
    LIVEKIT_EGRESS_STREAM_KEY: process.env.LIVEKIT_EGRESS_STREAM_KEY,
  };
  let storedContext: Record<string, unknown>;
  let externalId: string;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.routeLog.length = 0;
    mocks.tavusInfo.length = 0;
    process.env.ADDIE_RESPONSE_PROVIDER = 'sonnet';
    process.env.TAVUS_LLM_SECRET = TAVUS_SECRET;
    process.env.LIVEKIT_LLM_SECRET = LIVEKIT_SECRET;
    delete process.env.LIVEKIT_URL;
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    delete process.env.LIVEKIT_EGRESS_RTMP_URL;
    delete process.env.LIVEKIT_EGRESS_STREAM_KEY;
    mocks.sessionUser = { ...ADMIN };
    storedContext = {};
    externalId = '';

    const thread = () => ({
      thread_id: THREAD_ID,
      external_id: externalId,
      user_type: 'workos',
      user_id: 'admin-user',
      user_display_name: 'Ada Lovelace',
      channel: 'video',
      context: storedContext,
    });
    mocks.getOrCreateThread.mockImplementation(async (input: { context: Record<string, unknown>; external_id: string }) => {
      externalId = input.external_id;
      storedContext = { ...input.context };
      return thread();
    });
    mocks.getThreadByExternalId.mockImplementation(async () => (externalId ? thread() : null));
    mocks.queryWithTimeout.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.startsWith('UPDATE')) {
        const expectedNonce = params[3];
        if (expectedNonce !== null && (storedContext.voice_callback_binding as { nonce?: string } | null)?.nonce !== expectedNonce) {
          return { rows: [], rowCount: 0 };
        }
        storedContext = { ...storedContext, ...JSON.parse(params[2] as string) };
        return { rows: [{ thread_id: THREAD_ID }], rowCount: 1 };
      }
      return { rows: [thread()] };
    });
    mocks.patchThreadContext.mockImplementation(async (_threadId: string, patch: Record<string, unknown>) => {
      storedContext = { ...storedContext, ...patch };
    });
    mocks.isAdmin.mockResolvedValue(true);
    mocks.captureVoiceAuthorization.mockResolvedValue(VOICE_AUTHORIZATION);
    mocks.resolveVoiceAuthorization.mockResolvedValue({
      status: 'authorized',
      principal: { id: 'admin-user', authWorkosUserId: 'admin-user', email: 'ada@example.test' },
    });
    mocks.addMessage.mockResolvedValue(undefined);
    mocks.claimClientTurn.mockResolvedValue({ state: 'claimed', leaseId: '11111111-1111-4111-8111-111111111112' });
    mocks.getMessagesByClientRequestId.mockResolvedValue([]);
    mocks.renewClientTurnLease.mockResolvedValue(true);
    mocks.setClientTurnStatus.mockResolvedValue(true);
    mocks.getWebMemberContext.mockResolvedValue(null);
    mocks.getCommitteesLedByUser.mockResolvedValue([]);
    mocks.checkCostCap.mockResolvedValue({ ok: true, tier: 'member_free' });
    mocks.processMessageStream.mockImplementation(async function* () {
      yield { type: 'text', text: 'AdCP is the Ad Context Protocol.' };
      yield {
        type: 'done',
        response: {
          text: 'AdCP is the Ad Context Protocol.',
          tools_used: [],
          tool_executions: [],
          flagged: false,
          model_execution: { source: 'provider', requested_provider: 'anthropic', requested_model: 'claude', provider: 'anthropic', model: 'claude', model_resolution: 'exact', fallback_reason: null },
        },
      };
    });
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  describe('inertness without LiveKit env', () => {
    it('answers 503 from the default router without touching LiveKit or creating a thread', async () => {
      const createApi = vi.fn();
      const app = express();
      app.use(express.json());
      // Default readConfig reads LIVEKIT_* from the (cleared) environment.
      app.use('/lab', createLiveKitVideoRouter({ createApi }));

      const session = await request(app).post('/lab/session').send({});
      const egress = await request(app).post('/lab/egress').send({ conversation_id: `addie-${THREAD_ID}` });
      const status = await request(app).get('/lab/status');

      expect(session.status).toBe(503);
      expect(session.body.error).toBe('livekit_not_configured');
      expect(egress.status).toBe(503);
      expect(status.body).toEqual({ available: false, configured: false });
      expect(createApi).not.toHaveBeenCalled();
      expect(mocks.getOrCreateThread).not.toHaveBeenCalled();
      expect(mocks.captureVoiceAuthorization).not.toHaveBeenCalled();
    });

    it('tells admins the Tavus guest session is available, independent of LiveKit config', async () => {
      const saved = { key: process.env.TAVUS_API_KEY, persona: process.env.TAVUS_EVENT_PERSONA_ID };
      process.env.TAVUS_API_KEY = 'tavus-key';
      process.env.TAVUS_EVENT_PERSONA_ID = 'party-persona';
      try {
        const app = express();
        app.use('/lab', createLiveKitVideoRouter({ createApi: vi.fn() }));
        expect((await request(app).get('/lab/status')).body)
          .toEqual({ available: false, configured: false, tavus_event_session: true });
        mocks.isAdmin.mockResolvedValue(false);
        expect((await request(app).get('/lab/status')).body).toEqual({ available: false });
      } finally {
        if (saved.key === undefined) delete process.env.TAVUS_API_KEY; else process.env.TAVUS_API_KEY = saved.key;
        if (saved.persona === undefined) delete process.env.TAVUS_EVENT_PERSONA_ID; else process.env.TAVUS_EVENT_PERSONA_ID = saved.persona;
      }
    });

    it('treats a partial LiveKit env as unconfigured', async () => {
      process.env.LIVEKIT_URL = 'wss://addie-lab.livekit.cloud';
      process.env.LIVEKIT_API_KEY = 'lk-key';
      const app = express();
      app.use('/lab', createLiveKitVideoRouter({ createApi: vi.fn() }));
      expect((await request(app).get('/lab/status')).body).toEqual({ available: false, configured: false });
    });
  });

  describe('session endpoint auth', () => {
    it('requires a signed-in user', async () => {
      mocks.sessionUser = null;
      const { api } = fakeApi();
      const response = await request(mountApp({ api })).post('/api/addie/video/lab/livekit/session').send({});
      expect(response.status).toBe(401);
      expect(api.createRoom).not.toHaveBeenCalled();
    });

    it('is limited to AAO admins even though /video/lab is open to any signed-in user', async () => {
      mocks.isAdmin.mockResolvedValue(false);
      const { api } = fakeApi();
      const app = mountApp({ api });
      const response = await request(app).post('/api/addie/video/lab/livekit/session').send({});
      expect(response.status).toBe(403);
      expect((await request(app).get('/api/addie/video/lab/livekit/status')).body).toEqual({ available: false });
      expect(api.createRoom).not.toHaveBeenCalled();
      expect(mocks.getOrCreateThread).not.toHaveBeenCalled();
    });

    it('returns a retryable 503 when the admin lookup is unavailable', async () => {
      mocks.isAdmin.mockRejectedValue(new AAOAdminLookupUnavailableError());
      const response = await request(mountApp()).post('/api/addie/video/lab/livekit/session').send({});
      expect(response.status).toBe(503);
      expect(response.headers['retry-after']).toBe('5');
    });
  });

  describe('session creation', () => {
    it('creates the thread, room, dispatch and participant token without exposing the capability', async () => {
      const { api, dispatched } = fakeApi();
      const response = await request(mountApp({ api }))
        .post('/api/addie/video/lab/livekit/session')
        .send({ greeting: 'Happy birthday, Addie!', maxDurationSec: 900, language: 'spanish', disableFillers: true });

      expect(response.status).toBe(200);
      const roomName = response.body.conversation_id as string;
      expect(roomName).toMatch(/^addie-[0-9a-f-]{36}$/);
      expect(response.body).toEqual({
        server_url: 'wss://addie-lab.livekit.cloud',
        participant_token: 'participant.jwt',
        conversation_id: roomName,
        thread_id: THREAD_ID,
        display_name: 'Ada Lovelace',
        max_duration_sec: 900,
      });

      expect(mocks.getOrCreateThread).toHaveBeenCalledWith(expect.objectContaining({
        channel: 'video',
        external_id: roomName,
        user_id: 'admin-user',
        context: expect.objectContaining({ voice_provider: 'livekit', voice_authorization: VOICE_AUTHORIZATION, disable_fillers: true }),
      }));
      expect(api.createRoom).toHaveBeenCalledWith({ name: roomName, emptyTimeoutSec: 300, maxParticipants: 8 });
      // The room is the provider conversation the callback binding checks.
      expect(storedContext.tavus_conversation_id).toBe(roomName);
      expect((storedContext.voice_callback_binding as { provider_conversation_id?: string }).provider_conversation_id).toBe(roomName);

      expect(dispatched).toHaveLength(1);
      const [{ agentName, metadata }] = dispatched;
      expect(agentName).toBe('addie-voice');
      expect(metadata).toMatchObject({
        version: 1,
        conversation_id: roomName,
        thread_id: THREAD_ID,
        display_name: 'Ada Lovelace',
        greeting: 'Happy birthday, Addie!',
        max_duration_sec: 900,
        language: 'spanish',
      });
      expect(metadata.voice_session).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      expect(api.createParticipantToken).toHaveBeenCalledWith({
        roomName,
        identity: `aao-${THREAD_ID}`,
        name: 'Ada Lovelace',
        ttlSec: 1200,
      });
      expect(JSON.stringify(response.body)).not.toContain(metadata.voice_session);
      expect(JSON.stringify(mocks.routeLog)).not.toContain(metadata.voice_session);
    });

    it('revokes the capability and deletes the room when dispatch fails', async () => {
      const { api } = fakeApi();
      api.dispatchAgent.mockRejectedValueOnce(new Error('agent dispatch unavailable'));
      const response = await request(mountApp({ api })).post('/api/addie/video/lab/livekit/session').send({});

      expect(response.status).toBe(502);
      expect(storedContext.voice_callback_binding).toBeNull();
      expect(api.deleteRoom).toHaveBeenCalledWith(externalId);
      expect(api.createParticipantToken).not.toHaveBeenCalled();
    });
  });

  describe('the worker calling the existing chat-completions endpoint', () => {
    async function createSession() {
      const { api, dispatched } = fakeApi();
      const app = mountApp({ api });
      const created = await request(app).post('/api/addie/video/lab/livekit/session').send({});
      expect(created.status).toBe(200);
      return { app, metadata: dispatched[0].metadata };
    }

    // The request shape apps/addie-voice-agent sends (see its addie-llm.ts).
    function workerTurn(app: express.Express, metadata: DispatchMetadata, secret: string) {
      return request(app)
        .post('/api/addie/v1/chat/completions')
        .set('Authorization', `Bearer ${secret}`)
        .send({
          model: 'addie',
          stream: true,
          stream_options: { include_usage: true },
          conversation_id: metadata.conversation_id,
          messages: [
            { role: 'system', content: `[conductor:voice_session=${metadata.voice_session}]` },
            { role: 'system', content: 'You are Addie, speaking on a live video call.' },
            { role: 'assistant', content: "Hi Ada, I'm Addie! How can I help you today?" },
            { role: 'user', content: 'What is AdCP?' },
          ],
        });
    }

    it('accepts LIVEKIT_LLM_SECRET with the dispatched voice-session capability', async () => {
      const { app, metadata } = await createSession();
      const response = await workerTurn(app, metadata, LIVEKIT_SECRET);

      expect(response.status).toBe(200);
      expect(response.text).toContain('AdCP is the Ad Context Protocol.');
      expect(response.text).toContain('data: [DONE]');
      expect(mocks.processMessageStream).toHaveBeenCalledTimes(1);
      expect(mocks.addMessage).toHaveBeenCalledWith(expect.objectContaining({
        thread_id: THREAD_ID, role: 'user', content: 'What is AdCP?', message_source: 'voice',
      }));
    });

    it('streams sentence by sentence to the worker in OpenAI chat-completion chunks', async () => {
      const answer = 'AdCP is the Ad Context Protocol. Agents use it to buy media.';
      mocks.processMessageStream.mockImplementationOnce(async function* () {
        yield { type: 'text', text: 'AdCP is the Ad Context Protocol. ', incremental: true };
        yield { type: 'text', text: 'Agents use it to buy media.' };
        yield { type: 'done', response: { text: answer, tools_used: [], tool_executions: [], flagged: false,
          model_execution: { source: 'provider', requested_provider: 'anthropic', requested_model: 'claude-sonnet-5',
            provider: 'anthropic', model: 'claude-sonnet-5', model_resolution: 'exact', fallback_reason: null } } };
      });
      const { app, metadata } = await createSession();
      const response = await workerTurn(app, metadata, LIVEKIT_SECRET);
      expect(response.status).toBe(200);
      expect(mocks.processMessageStream.mock.calls[0][3]).toMatchObject({ incrementalTextDelivery: 'sentence' });
      // The livekit-plugins-openai client parses standard chat.completion.chunk frames.
      const chunks = response.text.split('\n')
        .filter((line) => line.startsWith('data: {'))
        .map((line) => JSON.parse(line.slice('data: '.length)) as {
          object: string; choices: Array<{ index: number; delta: { content?: string }; finish_reason: string | null }>;
        });
      for (const chunk of chunks) {
        expect(chunk.object).toBe('chat.completion.chunk');
        expect(chunk.choices[0].index).toBe(0);
      }
      const contents = chunks.map((chunk) => chunk.choices[0].delta.content).filter((content) => content);
      expect(contents.slice(-2)).toEqual(['AdCP is the Ad Context Protocol. ', 'Agents use it to buy media.']);
      expect(chunks.at(-1)?.choices[0].finish_reason).toBe('stop');
      expect(response.text.trimEnd().endsWith('data: [DONE]')).toBe(true);
    });

    it('records first_token on a LiveKit turn when the first streamed sentence is sent', async () => {
      let clock = 0;
      const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
      try {
        mocks.processMessageStream.mockImplementationOnce(async function* () {
          clock = 100;
          yield { type: 'text', text: 'AdCP is open. ', incremental: true };
          clock = 5000;
          yield { type: 'text', text: 'Agents use it.' };
          yield { type: 'done', response: { text: 'AdCP is open. Agents use it.', tools_used: [], tool_executions: [], flagged: false,
          model_execution: { source: 'provider', requested_provider: 'anthropic', requested_model: 'claude-sonnet-5',
            provider: 'anthropic', model: 'claude-sonnet-5', model_resolution: 'exact', fallback_reason: null } } };
        });
        const { app, metadata } = await createSession();
        clock = 0;
        mocks.tavusInfo.length = 0;
        expect((await workerTurn(app, metadata, LIVEKIT_SECRET)).status).toBe(200);
        const timingLines = () => mocks.tavusInfo.filter(
          (line): line is Record<string, unknown> => (line as { event?: string })?.event === 'addie_voice_turn_timing',
        );
        await vi.waitFor(() => expect(timingLines()).toHaveLength(1));
        const [line] = timingLines();
        expect(line).toMatchObject({ transport: 'livekit', first_token_ms: expect.any(Number) });
        expect(line.first_token_ms).toBeLessThan(5000);
        expect(line.total_ms).toBeGreaterThanOrEqual(5000);
      } finally {
        now.mockRestore();
      }
    });

    it('tags the turn timing line with the authenticated transport', async () => {
      const { app, metadata } = await createSession();
      expect((await workerTurn(app, metadata, LIVEKIT_SECRET)).status).toBe(200);
      expect((await workerTurn(app, { ...metadata }, TAVUS_SECRET)).status).toBe(200);
      const timingLines = () => mocks.tavusInfo.filter(
        (line): line is { event: string; transport: string } => (line as { event?: string })?.event === 'addie_voice_turn_timing',
      );
      await vi.waitFor(() => expect(timingLines()).toHaveLength(2));
      expect(timingLines().map((line) => line.transport)).toEqual(['livekit', 'tavus']);
    });

    it('still accepts the Tavus secret and rejects any other bearer', async () => {
      const { app, metadata } = await createSession();
      expect((await workerTurn(app, metadata, 'not-the-secret-0123456789abcdefghijklmnop')).status).toBe(401);
      expect((await workerTurn(app, metadata, TAVUS_SECRET)).status).toBe(200);
    });

    it('ignores a LIVEKIT_LLM_SECRET that is too short to be a real credential', async () => {
      process.env.LIVEKIT_LLM_SECRET = 'short';
      const { app, metadata } = await createSession();
      expect((await workerTurn(app, metadata, 'short')).status).toBe(401);
    });

    it('rejects the secret without a valid capability for this room', async () => {
      const { app, metadata } = await createSession();
      const response = await workerTurn(app, { ...metadata, conversation_id: `addie-${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}` }, LIVEKIT_SECRET);
      expect(response.status).toBe(409);
      expect(mocks.processMessageStream).not.toHaveBeenCalled();
    });
  });

  describe('ending a session', () => {
    it('lets the owner end it: capability revoked, room deleted', async () => {
      const { api } = fakeApi();
      const app = mountApp({ api });
      const created = await request(app).post('/api/addie/video/lab/livekit/session').send({});
      mocks.isAdmin.mockResolvedValue(false);

      const response = await request(app).post(`/api/addie/video/lab/livekit/session/${created.body.conversation_id}/end`);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ended: true });
      expect(storedContext.voice_callback_binding).toBeNull();
      expect(api.deleteRoom).toHaveBeenCalledWith(created.body.conversation_id);
    });

    it('forbids other non-admin users and ignores non-LiveKit threads', async () => {
      const { api } = fakeApi();
      const app = mountApp({ api });
      const created = await request(app).post('/api/addie/video/lab/livekit/session').send({});
      mocks.isAdmin.mockResolvedValue(false);
      mocks.sessionUser = { id: 'someone-else', email: 'eve@example.test' };
      expect((await request(app).post(`/api/addie/video/lab/livekit/session/${created.body.conversation_id}/end`)).status).toBe(403);

      storedContext = { ...storedContext, voice_provider: undefined };
      mocks.sessionUser = { ...ADMIN };
      expect((await request(app).post(`/api/addie/video/lab/livekit/session/${created.body.conversation_id}/end`)).status).toBe(404);
      expect(api.deleteRoom).not.toHaveBeenCalled();
    });
  });

  describe('RTMP egress', () => {
    const EGRESS = '/api/addie/video/lab/livekit/egress';

    async function startCall(api: LiveKitLabApi) {
      const app = mountApp({ api });
      const created = await request(app).post('/api/addie/video/lab/livekit/session').send({});
      expect(created.status).toBe(200);
      return { app, room: created.body.conversation_id as string };
    }

    it('is admin-only', async () => {
      const { api } = fakeApi();
      const { app, room } = await startCall(api);
      mocks.isAdmin.mockResolvedValue(false);
      const start = await request(app).post(EGRESS).send({ conversation_id: room, stream_url: RTMP_URL, stream_key: STREAM_KEY });
      const stop = await request(app).post(`${EGRESS}/EG_abc123/stop`).send({ conversation_id: room });
      expect(start.status).toBe(403);
      expect(stop.status).toBe(403);
      expect(api.startRtmpEgress).not.toHaveBeenCalled();
      expect(api.stopEgress).not.toHaveBeenCalled();
    });

    it("refuses another admin's call and rooms that are not LiveKit lab calls", async () => {
      const { api } = fakeApi();
      const { app, room } = await startCall(api);
      mocks.sessionUser = { id: 'other-admin', email: 'grace@example.test' };
      expect((await request(app).post(EGRESS).send({ conversation_id: room, stream_url: RTMP_URL })).status).toBe(403);

      mocks.sessionUser = { ...ADMIN };
      storedContext = { ...storedContext, voice_provider: undefined };
      expect((await request(app).post(EGRESS).send({ conversation_id: room, stream_url: RTMP_URL })).status).toBe(404);
      expect(api.startRtmpEgress).not.toHaveBeenCalled();
    });

    it('starts from env destination, records the egress, never returning or logging the stream key', async () => {
      process.env.LIVEKIT_EGRESS_RTMP_URL = RTMP_URL;
      process.env.LIVEKIT_EGRESS_STREAM_KEY = STREAM_KEY;
      const { api } = fakeApi();
      const { app, room } = await startCall(api);
      const response = await request(app).post(EGRESS).send({ conversation_id: room, layout: 'grid' });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ egress_id: 'EG_abc123', status: 'EGRESS_STARTING' });
      expect(api.startRtmpEgress).toHaveBeenCalledWith({ roomName: room, rtmpUrl: `${RTMP_URL}/${STREAM_KEY}`, layout: 'grid' });
      expect(storedContext.livekit_egress_ids).toEqual(['EG_abc123']);
      expect(JSON.stringify(response.body)).not.toContain(STREAM_KEY);
      expect(mocks.routeLog.some((entry) => entry.level === 'info')).toBe(true);
      expect(JSON.stringify(mocks.routeLog)).not.toContain(STREAM_KEY);
      expect(JSON.stringify(mocks.routeLog)).not.toContain('live.example.test');
    });

    it('never sends the configured stream key to a caller-supplied ingest URL', async () => {
      process.env.LIVEKIT_EGRESS_RTMP_URL = RTMP_URL;
      process.env.LIVEKIT_EGRESS_STREAM_KEY = STREAM_KEY;
      const { api } = fakeApi();
      const { app, room } = await startCall(api);
      const response = await request(app).post(EGRESS).send({ conversation_id: room, stream_url: 'rtmp://attacker.example.test/live' });

      expect(response.status).toBe(200);
      expect(api.startRtmpEgress).toHaveBeenCalledWith({ roomName: room, rtmpUrl: 'rtmp://attacker.example.test/live', layout: 'speaker' });
      expect(JSON.stringify(api.startRtmpEgress.mock.calls)).not.toContain(STREAM_KEY);
    });

    it('redacts the key and URL from provider errors before logging', async () => {
      const { api } = fakeApi();
      api.startRtmpEgress.mockRejectedValueOnce(new Error(`could not connect to ${RTMP_URL}/${STREAM_KEY} (key ${STREAM_KEY})`));
      const { app, room } = await startCall(api);
      const response = await request(app).post(EGRESS).send({ conversation_id: room, stream_url: RTMP_URL, stream_key: STREAM_KEY });

      expect(response.status).toBe(502);
      expect(JSON.stringify(response.body)).not.toContain(STREAM_KEY);
      const logged = JSON.stringify(mocks.routeLog);
      expect(logged).toContain('LiveKit: RTMP egress start failed');
      expect(logged).not.toContain(STREAM_KEY);
      expect(logged).not.toContain('live.example.test');
    });

    it('validates the destination and the egress id', async () => {
      const { api } = fakeApi();
      const { app, room } = await startCall(api);
      expect((await request(app).post(EGRESS).send({ conversation_id: room })).body.error).toBe('rtmp_url_required');
      expect((await request(app).post(EGRESS).send({ conversation_id: room, stream_url: 'https://not-rtmp.example.test' })).body.error).toBe('rtmp_url_invalid');
      expect((await request(app).post(EGRESS).send({ conversation_id: room, stream_url: RTMP_URL, stream_key: 'a b' })).body.error).toBe('stream_key_invalid');
      expect((await request(app).post(EGRESS).send({ conversation_id: 'room-x', stream_url: RTMP_URL })).status).toBe(400);
      expect((await request(app).post(`${EGRESS}/not-an-id/stop`).send({ conversation_id: room })).status).toBe(400);
      expect(api.startRtmpEgress).not.toHaveBeenCalled();
    });

    it('stops only egresses this call started', async () => {
      const { api } = fakeApi();
      const { app, room } = await startCall(api);
      expect((await request(app).post(`${EGRESS}/EG_someoneelse/stop`).send({ conversation_id: room })).status).toBe(404);
      expect(api.stopEgress).not.toHaveBeenCalled();

      await request(app).post(EGRESS).send({ conversation_id: room, stream_url: RTMP_URL, stream_key: STREAM_KEY });
      const response = await request(app).post(`${EGRESS}/EG_abc123/stop`).send({ conversation_id: room });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ egress_id: 'EG_abc123', status: 'EGRESS_ENDING' });
      expect(api.stopEgress).toHaveBeenCalledWith('EG_abc123');
      expect(storedContext.livekit_egress_ids).toEqual([]);
    });
  });
});
