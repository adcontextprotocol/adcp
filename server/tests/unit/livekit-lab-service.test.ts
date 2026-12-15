import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  clients: [] as Array<{ kind: string; args: unknown[] }>,
  createRoom: vi.fn(),
  deleteRoom: vi.fn(),
  createDispatch: vi.fn(),
  startRoomCompositeEgress: vi.fn(),
  stopEgress: vi.fn(),
  tokens: [] as Array<{ args: unknown[]; grants: unknown[] }>,
}));

vi.mock('livekit-server-sdk', () => {
  class RoomServiceClient {
    constructor(...args: unknown[]) { sdk.clients.push({ kind: 'rooms', args }); }
    createRoom(...args: unknown[]) { return sdk.createRoom(...args); }
    deleteRoom(...args: unknown[]) { return sdk.deleteRoom(...args); }
  }
  class AgentDispatchClient {
    constructor(...args: unknown[]) { sdk.clients.push({ kind: 'dispatch', args }); }
    createDispatch(...args: unknown[]) { return sdk.createDispatch(...args); }
  }
  class EgressClient {
    constructor(...args: unknown[]) { sdk.clients.push({ kind: 'egress', args }); }
    startRoomCompositeEgress(...args: unknown[]) { return sdk.startRoomCompositeEgress(...args); }
    stopEgress(...args: unknown[]) { return sdk.stopEgress(...args); }
  }
  class AccessToken {
    private record: { args: unknown[]; grants: unknown[] };
    constructor(...args: unknown[]) {
      this.record = { args, grants: [] };
      sdk.tokens.push(this.record);
    }
    addGrant(grant: unknown) { this.record.grants.push(grant); }
    async toJwt() { return 'signed.jwt'; }
  }
  class StreamOutput {
    constructor(public readonly init: unknown) {}
  }
  return {
    RoomServiceClient,
    AgentDispatchClient,
    EgressClient,
    AccessToken,
    StreamOutput,
    StreamProtocol: { DEFAULT_PROTOCOL: 0, RTMP: 1 },
    EgressStatus: { 0: 'EGRESS_STARTING', 1: 'EGRESS_ACTIVE', EGRESS_STARTING: 0, EGRESS_ACTIVE: 1 },
  };
});

import {
  createLiveKitLabApi,
  liveKitApiHost,
  liveKitClientUrl,
  readLiveKitLabConfig,
  redactSecrets,
  resolveRtmpDestination,
} from '../../src/services/livekit-lab.js';

const CONFIG = { url: 'wss://addie-lab.livekit.cloud', apiKey: 'lk-key', apiSecret: 'lk-secret', agentName: 'addie-voice' };

describe('readLiveKitLabConfig', () => {
  it('is null unless URL, key and secret are all set', () => {
    expect(readLiveKitLabConfig({})).toBeNull();
    expect(readLiveKitLabConfig({ LIVEKIT_URL: 'wss://x.livekit.cloud', LIVEKIT_API_KEY: 'k' })).toBeNull();
    expect(readLiveKitLabConfig({ LIVEKIT_URL: 'not a url', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's' })).toBeNull();
    expect(readLiveKitLabConfig({ LIVEKIT_URL: 'wss://x.livekit.cloud', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's' }))
      .toEqual({ url: 'wss://x.livekit.cloud', apiKey: 'k', apiSecret: 's', agentName: 'addie-voice' });
    expect(readLiveKitLabConfig({ LIVEKIT_URL: 'wss://x', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's', ADDIE_LIVEKIT_AGENT_NAME: 'addie-staging' })?.agentName)
      .toBe('addie-staging');
  });

  it('converts between the API and client forms of the project URL', () => {
    expect(liveKitApiHost('wss://x.livekit.cloud')).toBe('https://x.livekit.cloud');
    expect(liveKitApiHost('ws://localhost:7880')).toBe('http://localhost:7880');
    expect(liveKitClientUrl('https://x.livekit.cloud')).toBe('wss://x.livekit.cloud');
  });
});

describe('createLiveKitLabApi (mocked livekit-server-sdk)', () => {
  beforeEach(() => {
    sdk.clients.length = 0;
    sdk.tokens.length = 0;
    vi.clearAllMocks();
  });

  it('builds clients against the HTTPS API host', () => {
    createLiveKitLabApi(CONFIG);
    expect(sdk.clients).toEqual([
      { kind: 'rooms', args: ['https://addie-lab.livekit.cloud', 'lk-key', 'lk-secret', { requestTimeout: 10 }] },
      { kind: 'dispatch', args: ['https://addie-lab.livekit.cloud', 'lk-key', 'lk-secret', { requestTimeout: 10 }] },
      { kind: 'egress', args: ['https://addie-lab.livekit.cloud', 'lk-key', 'lk-secret', { requestTimeout: 10 }] },
    ]);
  });

  it('creates rooms, dispatches with JSON metadata and mints a room-scoped token', async () => {
    sdk.createDispatch.mockResolvedValue({ id: 'AD_1' });
    const api = createLiveKitLabApi(CONFIG);
    await api.createRoom({ name: 'addie-room', emptyTimeoutSec: 300, maxParticipants: 8 });
    const metadata = {
      version: 1 as const,
      voice_session: 'cap.mac',
      conversation_id: 'addie-room',
      thread_id: 't',
      display_name: 'Ada',
      greeting: 'Hi',
      max_duration_sec: 1500,
    };
    await expect(api.dispatchAgent({ roomName: 'addie-room', agentName: 'addie-voice', metadata })).resolves.toEqual({ dispatchId: 'AD_1' });
    await expect(api.createParticipantToken({ roomName: 'addie-room', identity: 'aao-t', name: 'Ada', ttlSec: 1800 })).resolves.toBe('signed.jwt');

    expect(sdk.createRoom).toHaveBeenCalledWith({ name: 'addie-room', emptyTimeout: 300, departureTimeout: 20, maxParticipants: 8 });
    expect(sdk.createDispatch).toHaveBeenCalledWith('addie-room', 'addie-voice', { metadata: JSON.stringify(metadata) });
    expect(sdk.tokens).toEqual([{
      args: ['lk-key', 'lk-secret', { identity: 'aao-t', name: 'Ada', ttl: 1800 }],
      grants: [{ roomJoin: true, room: 'addie-room', canPublish: true, canSubscribe: true, canPublishData: true }],
    }]);
  });

  it('starts RTMP room-composite egress and reports a status name', async () => {
    sdk.startRoomCompositeEgress.mockResolvedValue({ egressId: 'EG_1', status: 0 });
    sdk.stopEgress.mockResolvedValue({ egressId: 'EG_1', status: 1 });
    const api = createLiveKitLabApi(CONFIG);
    await expect(api.startRtmpEgress({ roomName: 'addie-room', rtmpUrl: 'rtmp://ingest/app/key', layout: 'speaker' }))
      .resolves.toEqual({ egressId: 'EG_1', status: 'EGRESS_STARTING' });
    await expect(api.stopEgress('EG_1')).resolves.toEqual({ egressId: 'EG_1', status: 'EGRESS_ACTIVE' });
    const [room, output, options] = sdk.startRoomCompositeEgress.mock.calls[0];
    expect(room).toBe('addie-room');
    expect((output as { init: unknown }).init).toEqual({ protocol: 1, urls: ['rtmp://ingest/app/key'] });
    expect(options).toEqual({ layout: 'speaker' });
  });
});

describe('resolveRtmpDestination', () => {
  it('prefers request values, falls back to env, and joins the key', () => {
    const env = { LIVEKIT_EGRESS_RTMP_URL: 'rtmps://env.example.test/live/', LIVEKIT_EGRESS_STREAM_KEY: 'envkey' };
    expect(resolveRtmpDestination({ env })).toEqual({
      ok: true,
      rtmpUrl: 'rtmps://env.example.test/live/envkey',
      secrets: ['rtmps://env.example.test/live/envkey', 'rtmps://env.example.test/live/', 'envkey'],
    });
    expect(resolveRtmpDestination({ env, requestUrl: 'rtmp://req.example.test/app', requestKey: 'reqkey' }))
      .toMatchObject({ ok: true, rtmpUrl: 'rtmp://req.example.test/app/reqkey' });
    // The configured key is only ever paired with the configured URL.
    expect(resolveRtmpDestination({ env, requestUrl: 'rtmp://other.example.test/live' }))
      .toEqual({ ok: true, rtmpUrl: 'rtmp://other.example.test/live', secrets: ['rtmp://other.example.test/live', 'rtmp://other.example.test/live'] });
    expect(resolveRtmpDestination({ env: {}, requestUrl: 'rtmp://ingest.example.test/app/full-key-in-url' }))
      .toMatchObject({ ok: true, rtmpUrl: 'rtmp://ingest.example.test/app/full-key-in-url' });
  });

  it('rejects missing or malformed destinations', () => {
    expect(resolveRtmpDestination({ env: {} })).toEqual({ ok: false, reason: 'rtmp_url_required' });
    expect(resolveRtmpDestination({ env: {}, requestUrl: 'https://example.test' })).toEqual({ ok: false, reason: 'rtmp_url_invalid' });
    expect(resolveRtmpDestination({ env: {}, requestUrl: 'rtmp://x/app', requestKey: 'a/b' })).toEqual({ ok: false, reason: 'stream_key_invalid' });
  });
});

describe('redactSecrets', () => {
  it('removes every secret and any rtmp URL', () => {
    expect(redactSecrets('dial rtmp://h/app/k1 failed for k1', ['rtmp://h/app/k1', 'k1']))
      .toBe('dial [redacted] failed for [redacted]');
    expect(redactSecrets('normalized rtmps://other/app/xyz', [])).toBe('normalized rtmp://[redacted]');
  });
});
