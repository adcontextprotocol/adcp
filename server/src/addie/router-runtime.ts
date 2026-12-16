import { AddieRouter } from './router.js';
import {
  OPENAI_ROUTER_MODEL,
  OpenAIResponsesProvider,
} from './model-providers/openai-responses-provider.js';
import { ProviderHealthController } from './model-providers/provider-health.js';
import { createLogger } from '../logger.js';

const logger = createLogger('addie-router-runtime');

export const LUNA_ROUTER_PRIMARY_DEADLINE_MS = 15_000;
/**
 * Live video (Tavus) routing budget. A miss answers from the knowledge-only
 * fast path instead of waiting, so this bounds the router's share of
 * time-to-first-word rather than failing the turn.
 */
export const LUNA_VOICE_ROUTER_PRIMARY_DEADLINE_MS = 1_000;
/** Operator override for the voice routing budget, in whole milliseconds. */
export const VOICE_ROUTER_DEADLINE_ENV = 'ADDIE_VOICE_ROUTER_DEADLINE_MS';
const MIN_VOICE_ROUTER_DEADLINE_MS = 100;
const MAX_VOICE_ROUTER_DEADLINE_MS = LUNA_ROUTER_PRIMARY_DEADLINE_MS;

let warnedVoiceDeadlineValue: string | null = null;

/**
 * The voice routing deadline: `ADDIE_VOICE_ROUTER_DEADLINE_MS` when it is an
 * integer from 100 to 15000, otherwise the default. Like the response canary
 * settings, an invalid value never takes voice down: it logs once and keeps
 * the default.
 */
export function resolveVoiceRouterDeadlineMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[VOICE_ROUTER_DEADLINE_ENV]?.trim();
  if (!raw) return LUNA_VOICE_ROUTER_PRIMARY_DEADLINE_MS;
  const value = /^\d{1,6}$/.test(raw) ? Number(raw) : NaN;
  if (value >= MIN_VOICE_ROUTER_DEADLINE_MS && value <= MAX_VOICE_ROUTER_DEADLINE_MS) return value;
  if (warnedVoiceDeadlineValue !== raw) {
    warnedVoiceDeadlineValue = raw;
    logger.warn({
      event: 'addie_voice_router_deadline_ignored',
      setting: VOICE_ROUTER_DEADLINE_ENV,
      value: raw.slice(0, 32),
      allowed: `integer ${MIN_VOICE_ROUTER_DEADLINE_MS}-${MAX_VOICE_ROUTER_DEADLINE_MS}`,
    }, 'Voice router deadline override ignored: invalid value');
  }
  return LUNA_VOICE_ROUTER_PRIMARY_DEADLINE_MS;
}

export interface ProductionRouterRuntime {
  router: AddieRouter;
  primaryProvider: 'openai';
  primaryDeadlineMs: number;
}

/** Builds the production Luna router. Routing failures propagate to the caller. */
export function createProductionRouter(
  openAiApiKey: string | undefined,
  providerHealth: ProviderHealthController = new ProviderHealthController(),
  primaryDeadlineMs: number = LUNA_ROUTER_PRIMARY_DEADLINE_MS,
): ProductionRouterRuntime {
  const normalizedOpenAiKey = openAiApiKey?.trim();
  if (!normalizedOpenAiKey) {
    throw new Error('OPENAI_API_KEY is required for the production Addie router');
  }

  return {
    primaryProvider: 'openai',
    primaryDeadlineMs,
    router: new AddieRouter(
      normalizedOpenAiKey,
      new OpenAIResponsesProvider(normalizedOpenAiKey),
      providerHealth,
      {
        model: OPENAI_ROUTER_MODEL,
        reasoning: { effort: 'none' },
        strictOutput: true,
        primaryDeadlineMs,
      },
    ),
  };
}
