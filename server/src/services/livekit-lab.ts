/**
 * Server-side LiveKit seam for the experimental /video/lab LiveKit pipeline.
 *
 * Everything here is inert until LIVEKIT_URL, LIVEKIT_API_KEY and
 * LIVEKIT_API_SECRET are all set: readLiveKitLabConfig() returns null and the
 * routes answer 503 without touching the LiveKit SDK.
 *
 * The worker that joins these rooms lives in apps/addie-voice-agent and calls
 * Addie's existing /api/addie/v1/chat/completions endpoint, so this module
 * only creates rooms, dispatches the agent, mints participant tokens and
 * drives RTMP egress.
 */
import {
  AccessToken,
  AgentDispatchClient,
  EgressClient,
  EgressStatus,
  RoomServiceClient,
  StreamOutput,
  StreamProtocol,
} from 'livekit-server-sdk';

export const DEFAULT_LIVEKIT_AGENT_NAME = 'addie-voice';
/** livekit-server-sdk's requestTimeout is in seconds. */
export const LIVEKIT_API_TIMEOUT_SEC = 10;

export interface LiveKitLabConfig {
  /** wss:// URL handed to the browser and used (as https://) for server APIs. */
  url: string;
  apiKey: string;
  apiSecret: string;
  /** Must match the worker's ADDIE_LIVEKIT_AGENT_NAME (explicit dispatch). */
  agentName: string;
}

export function readLiveKitLabConfig(env: NodeJS.ProcessEnv = process.env): LiveKitLabConfig | null {
  const url = env.LIVEKIT_URL?.trim();
  const apiKey = env.LIVEKIT_API_KEY?.trim();
  const apiSecret = env.LIVEKIT_API_SECRET?.trim();
  if (!url || !apiKey || !apiSecret) return null;
  if (!/^wss?:\/\/[^\s]+$/.test(url) && !/^https?:\/\/[^\s]+$/.test(url)) return null;
  const agentName = env.ADDIE_LIVEKIT_AGENT_NAME?.trim() || DEFAULT_LIVEKIT_AGENT_NAME;
  return { url, apiKey, apiSecret, agentName };
}

/** Server APIs use the HTTP(S) form of the project URL. */
export function liveKitApiHost(url: string): string {
  return url.replace(/^ws(s?):\/\//, 'http$1://');
}

/** Browsers connect with the WebSocket form of the project URL. */
export function liveKitClientUrl(url: string): string {
  return url.replace(/^http(s?):\/\//, 'ws$1://');
}

export interface DispatchMetadata {
  version: 1;
  /** Signed voice-session capability, same contract Tavus receives. */
  voice_session: string;
  conversation_id: string;
  thread_id: string;
  display_name: string;
  greeting: string;
  /** The worker ends the session (deletes the room) when this runs out. */
  max_duration_sec: number;
  /**
   * Informational for the worker (logging). Authority comes only from the
   * capability's signing domain, checked on every chat-completions turn.
   */
  session_mode: 'member' | 'event';
  language?: string;
}

export type EgressLayout = 'speaker' | 'grid' | 'single-speaker';

/**
 * The narrow LiveKit surface the routes use. Tests inject a fake; production
 * wraps livekit-server-sdk.
 */
export interface LiveKitLabApi {
  createRoom(input: { name: string; emptyTimeoutSec: number; maxParticipants: number }): Promise<void>;
  deleteRoom(name: string): Promise<void>;
  dispatchAgent(input: { roomName: string; agentName: string; metadata: DispatchMetadata }): Promise<{ dispatchId: string }>;
  createParticipantToken(input: {
    roomName: string;
    identity: string;
    name: string;
    ttlSec: number;
  }): Promise<string>;
  startRtmpEgress(input: { roomName: string; rtmpUrl: string; layout: EgressLayout }): Promise<{ egressId: string; status: string }>;
  stopEgress(egressId: string): Promise<{ egressId: string; status: string }>;
}

function egressStatusName(status: EgressStatus | undefined): string {
  return status === undefined ? 'unknown' : (EgressStatus[status] ?? `status_${status}`);
}

export function createLiveKitLabApi(config: LiveKitLabConfig): LiveKitLabApi {
  const host = liveKitApiHost(config.url);
  // Bounded like the Tavus provider calls: a hung control-plane request must
  // not hold an admin's request open.
  const clientOptions = { requestTimeout: LIVEKIT_API_TIMEOUT_SEC };
  const rooms = new RoomServiceClient(host, config.apiKey, config.apiSecret, clientOptions);
  const dispatch = new AgentDispatchClient(host, config.apiKey, config.apiSecret, clientOptions);
  const egress = new EgressClient(host, config.apiKey, config.apiSecret, clientOptions);
  return {
    async createRoom({ name, emptyTimeoutSec, maxParticipants }) {
      await rooms.createRoom({ name, emptyTimeout: emptyTimeoutSec, departureTimeout: 20, maxParticipants });
    },
    async deleteRoom(name) {
      await rooms.deleteRoom(name);
    },
    async dispatchAgent({ roomName, agentName, metadata }) {
      const created = await dispatch.createDispatch(roomName, agentName, { metadata: JSON.stringify(metadata) });
      return { dispatchId: created.id };
    },
    async createParticipantToken({ roomName, identity, name, ttlSec }) {
      const token = new AccessToken(config.apiKey, config.apiSecret, { identity, name, ttl: ttlSec });
      token.addGrant({
        roomJoin: true,
        room: roomName,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
      });
      return token.toJwt();
    },
    async startRtmpEgress({ roomName, rtmpUrl, layout }) {
      const output = new StreamOutput({ protocol: StreamProtocol.RTMP, urls: [rtmpUrl] });
      const info = await egress.startRoomCompositeEgress(roomName, output, { layout });
      return { egressId: info.egressId, status: egressStatusName(info.status) };
    },
    async stopEgress(egressId) {
      const info = await egress.stopEgress(egressId);
      return { egressId: info.egressId, status: egressStatusName(info.status) };
    },
  };
}

/**
 * Resolve the RTMP destination for a stream. The ingest URL and stream key
 * come from the request or from env; the result is a secret and must never
 * be logged or returned.
 */
export function resolveRtmpDestination(input: {
  requestUrl?: unknown;
  requestKey?: unknown;
  env?: NodeJS.ProcessEnv;
}): { ok: true; rtmpUrl: string; secrets: string[] } | { ok: false; reason: string } {
  const env = input.env ?? process.env;
  const requestUrl = typeof input.requestUrl === 'string' && input.requestUrl.trim() ? input.requestUrl.trim() : undefined;
  const requestKey = typeof input.requestKey === 'string' && input.requestKey.trim() ? input.requestKey.trim() : undefined;
  // The configured stream key belongs to the configured ingest URL only.
  // A caller-supplied URL must bring its own key (or none), otherwise the
  // org's key would be pushed to a server the caller chose.
  const rawUrl = requestUrl ?? env.LIVEKIT_EGRESS_RTMP_URL?.trim();
  const rawKey = requestUrl ? requestKey : (requestKey ?? (env.LIVEKIT_EGRESS_STREAM_KEY?.trim() || undefined));
  if (!rawUrl) return { ok: false, reason: 'rtmp_url_required' };
  if (rawUrl.length > 1024 || !/^rtmps?:\/\/[^\s/]+(\/[^\s]*)?$/.test(rawUrl)) {
    return { ok: false, reason: 'rtmp_url_invalid' };
  }
  if (rawKey !== undefined && (rawKey.length > 512 || /[\s/?#]/.test(rawKey))) {
    return { ok: false, reason: 'stream_key_invalid' };
  }
  const rtmpUrl = rawKey ? `${rawUrl.replace(/\/+$/, '')}/${rawKey}` : rawUrl;
  return { ok: true, rtmpUrl, secrets: [rtmpUrl, rawUrl, ...(rawKey ? [rawKey] : [])] };
}

/** Remove every secret occurrence from a provider error message before logging. */
export function redactSecrets(message: string, secrets: readonly string[]): string {
  let out = message;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret) out = out.split(secret).join('[redacted]');
  }
  // Belt and braces: an rtmp URL can be echoed in a normalized form.
  return out.replace(/rtmps?:\/\/\S+/g, 'rtmp://[redacted]');
}
