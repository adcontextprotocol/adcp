/**
 * The Addie voice agent, run once per dispatched job. No module-level side
 * effects: LiveKit job processes import this file directly.
 *
 * Pipeline: Silero VAD + LiveKit end-of-turn detector -> STT -> Addie's own
 * chat-completions endpoint (the "brain") -> TTS -> Tavus avatar.
 */
import { defineAgent, log, voice, type JobContext, type JobProcess } from '@livekit/agents';
import * as silero from '@livekit/agents-plugin-silero';
import * as tavus from '@livekit/agents-plugin-tavus';
import { createAddieLlm } from './addie-llm.js';
import { languageCode, readWorkerConfig } from './config.js';
import { parseJobMetadata } from './job-metadata.js';
import { ADDIE_KEYTERMS, buildStt, buildTts, buildTurnDetector } from './providers.js';
import { TurnTimingTracker, type TimedItem } from './turn-timing.js';

// The server builds Addie's real prompt; this only satisfies the framework.
// Instructions are not forwarded as authority by the endpoint.
const AGENT_INSTRUCTIONS = 'You are Addie, the AgenticAdvertising.org assistant, speaking on a live video call.';

/** RPC the lab page calls to stop Addie mid-sentence (server/public/js/video-lab-livekit.js). */
export const INTERRUPT_RPC_METHOD = 'addie.interrupt';

export default defineAgent({
  prewarm: async (proc: JobProcess) => {
    proc.userData.vad = await silero.VAD.load();
  },
  entry: async (ctx: JobContext) => {
    const logger = log().child({ component: 'addie-voice-agent' });
    const configResult = readWorkerConfig();
    if (configResult.status !== 'ready') {
      logger.error({ status: configResult.status }, 'worker configuration is not ready; leaving job');
      ctx.shutdown('worker not configured');
      return;
    }
    const config = configResult.config;
    const metadata = parseJobMetadata(ctx.job.metadata);
    if (!metadata) {
      // Never log the raw metadata: it carries the voice-session capability.
      logger.error({ roomName: ctx.job.room?.name }, 'job metadata missing or invalid; leaving job');
      ctx.shutdown('invalid job metadata');
      return;
    }
    const conversationId = metadata.conversationId;
    if (ctx.job.room?.name && ctx.job.room.name !== conversationId) {
      logger.error({ roomName: ctx.job.room.name, conversationId }, 'job metadata does not match room; leaving job');
      ctx.shutdown('room mismatch');
      return;
    }

    await ctx.connect();

    const session = new voice.AgentSession({
      vad: ctx.proc.userData.vad as silero.VAD,
      stt: buildStt(config.stt, languageCode(metadata.language)),
      llm: createAddieLlm({
        baseURL: config.addieLlmBaseUrl,
        secret: config.addieLlmSecret,
        binding: { voiceSession: metadata.voiceSession, conversationId },
      }),
      tts: buildTts(config.tts),
      turnHandling: {
        turnDetection: await buildTurnDetector(config.turnDetector),
        interruption: { enabled: true },
        // Each speculative generation would be a real, billed Addie turn
        // with a persisted user message. Generate only on a committed turn.
        preemptiveGeneration: { enabled: false },
      },
      connOptions: {
        llmConnOptions: { maxRetry: 1, retryIntervalMs: 1500, timeoutMs: 30_000 },
      },
      keytermsOptions: { keyterms: ADDIE_KEYTERMS },
    });

    const timing = new TurnTimingTracker();
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (event) => {
      const item = event.item as unknown as TimedItem & { type?: string };
      if (item.type !== undefined && item.type !== 'message') return;
      const turn = timing.observe(item);
      if (turn) logger.info({ conversationId, ...turn }, 'addie voice turn timing');
    });
    session.on(voice.AgentSessionEventTypes.Error, (event) => {
      logger.warn({ conversationId, source: (event.source as { constructor?: { name?: string } } | undefined)?.constructor?.name }, 'agent session error');
    });

    if (config.avatar.provider === 'tavus') {
      const avatar = new tavus.AvatarSession({
        palId: config.avatar.palId,
        ...(config.avatar.faceId ? { faceId: config.avatar.faceId } : {}),
        avatarParticipantIdentity: 'addie-avatar',
        avatarParticipantName: 'Addie',
      });
      await avatar.start(session, ctx.room);
    }

    await session.start({
      agent: new voice.Agent({ instructions: AGENT_INSTRUCTIONS }),
      room: ctx.room,
      // Keep transcripts and audio out of LiveKit Cloud; Addie's thread is the record.
      record: false,
      inputOptions: { closeOnDisconnect: true },
    });

    // Push-to-interrupt from the lab page (Space / ✋). Only the session's own
    // participant (identity minted by the server) may call it.
    const labIdentity = `aao-${metadata.threadId}`;
    ctx.room.localParticipant?.registerRpcMethod(INTERRUPT_RPC_METHOD, async (data) => {
      if (data.callerIdentity !== labIdentity) return 'forbidden';
      await session.interrupt();
      return 'ok';
    });

    logger.info({ conversationId, threadId: metadata.threadId }, 'addie voice session started');
    // Spoken directly by TTS (no LLM turn), like the Tavus custom greeting.
    session.say(metadata.greeting, { allowInterruptions: true });
  },
});
