/**
 * Entrypoint for the experimental Addie LiveKit worker.
 *
 *   npm run dev              # connect to LiveKit Cloud, hot reload
 *   npm run start            # production (after npm run build)
 *   npm run download-files   # fetch VAD / turn-detector weights (livekit-agents CLI)
 *
 * Inert without LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET: the
 * process logs why and exits 0 instead of registering with LiveKit.
 */
import { fileURLToPath } from 'node:url';
import { cli, ServerOptions } from '@livekit/agents';
import { readWorkerConfig } from './config.js';

const result = readWorkerConfig();

if (result.status === 'inert') {
  console.log(`[addie-voice-agent] inert: ${result.reason}. Nothing to do.`);
  process.exit(0);
}
if (result.status === 'invalid') {
  console.error(`[addie-voice-agent] invalid configuration:\n  - ${result.errors.join('\n  - ')}`);
  process.exit(1);
}

// Job processes import the agent module directly; keep it side-effect free.
const agentFile = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './agent.ts' : './agent.js', import.meta.url));

cli.runApp(new ServerOptions({
  agent: agentFile,
  // Explicit dispatch only: the server names this agent when it creates a
  // lab room, so the worker never auto-joins unrelated rooms.
  agentName: result.config.agentName,
}));
