import { createHash } from 'node:crypto';
import { AddieModelConfig } from '../config/models.js';
import { createLogger } from '../logger.js';
import {
  GOOGLE_RESPONSE_CANARY_MODEL,
  GOOGLE_RESPONSE_MODEL,
  isGoogleResponseCanaryModel,
  type GoogleResponseCanaryModel,
} from './model-providers/google-generate-content-provider.js';

const logger = createLogger('addie-response-provider-policy');

/** Response generation only. Internal routing/classification jobs keep their own models. */
export function getResponseProviderPolicy(env = process.env) {
  const provider = env.ADDIE_RESPONSE_PROVIDER ?? 'gemini';
  if (provider !== 'gemini' && provider !== 'sonnet') {
    throw new Error('ADDIE_RESPONSE_PROVIDER must be gemini or sonnet');
  }
  const fallback = env.ADDIE_RESPONSE_AUTOMATIC_FALLBACK ?? 'false';
  if (fallback !== 'true' && fallback !== 'false') {
    throw new Error('ADDIE_RESPONSE_AUTOMATIC_FALLBACK must be true or false');
  }
  return { provider, automaticFallback: fallback === 'true' } as const;
}

/** The control model every turn requests when no canary applies. */
export function responseProviderModel(): string {
  return getResponseProviderPolicy().provider === 'gemini' ? GOOGLE_RESPONSE_MODEL : AddieModelConfig.chat;
}

export function responseProviderId(): 'google' | 'anthropic' {
  return getResponseProviderPolicy().provider === 'gemini' ? 'google' : 'anthropic';
}

/**
 * Production Gemini response canary (docs/runbooks/addie-gemini-direct.md).
 *
 * - `ADDIE_GEMINI_RESPONSE_CANARY_MODEL`: unset, or exactly `gemini-4-hydrogen`.
 * - `ADDIE_GEMINI_RESPONSE_CANARY_PERCENT`: an integer 0-100, default 0.
 *
 * A canary must never take responses down, so an invalid value disables the
 * canary (all turns stay on the control model) and logs a warning instead of
 * failing closed the way `ADDIE_RESPONSE_PROVIDER` does. A canary needs both
 * settings; `ADDIE_RESPONSE_PROVIDER=sonnet` overrides it entirely.
 */
export interface ResponseCanaryPolicy {
  model: GoogleResponseCanaryModel | null;
  /** Effective share of bucketed conversations; 0 whenever `model` is null. */
  percent: number;
}

const MAX_LOGGED_SETTING_CHARS = 64;
const warnedSettings = new Set<string>();
function warnOnce(key: string, fields: Record<string, unknown>, message: string): void {
  if (warnedSettings.has(key)) return;
  warnedSettings.add(key);
  logger.warn({ event: 'addie_response_canary_setting_ignored', ...fields }, message);
}

export function getResponseCanaryPolicy(env = process.env): ResponseCanaryPolicy {
  const rawModel = env.ADDIE_GEMINI_RESPONSE_CANARY_MODEL?.trim() ?? '';
  const rawPercent = env.ADDIE_GEMINI_RESPONSE_CANARY_PERCENT?.trim() ?? '';
  let model: GoogleResponseCanaryModel | null = null;
  if (rawModel) {
    if (isGoogleResponseCanaryModel(rawModel)) model = rawModel;
    else warnOnce(`model:${rawModel}`, {
      setting: 'ADDIE_GEMINI_RESPONSE_CANARY_MODEL',
      value: rawModel.slice(0, MAX_LOGGED_SETTING_CHARS),
      allowed: GOOGLE_RESPONSE_CANARY_MODEL,
    }, 'Addie response canary disabled: unsupported canary model');
  }
  let percent = 0;
  if (rawPercent) {
    if (/^\d{1,3}$/.test(rawPercent) && Number(rawPercent) <= 100) percent = Number(rawPercent);
    else warnOnce(`percent:${rawPercent}`, {
      setting: 'ADDIE_GEMINI_RESPONSE_CANARY_PERCENT',
      value: rawPercent.slice(0, MAX_LOGGED_SETTING_CHARS),
      allowed: 'integer 0-100',
    }, 'Addie response canary disabled: invalid canary percent');
  }
  if (percent > 0 && !model) {
    warnOnce('percent_without_model', {
      setting: 'ADDIE_GEMINI_RESPONSE_CANARY_PERCENT',
      allowed: `requires ADDIE_GEMINI_RESPONSE_CANARY_MODEL=${GOOGLE_RESPONSE_CANARY_MODEL}`,
    }, 'Addie response canary disabled: percent set without a canary model');
  }
  return { model, percent: model ? percent : 0 };
}

/**
 * - `off`: no canary applies (canary disabled, or the Sonnet policy).
 * - `canary`: the conversation is bucketed into the canary model.
 * - `control`: the canary is on and the conversation stays on the control model.
 * - `unbucketed`: the canary is on, but the surface has no stable conversation
 *   id to bucket on, so the turn stays on the control model.
 * - `excluded`: the canary is on, but the surface never takes part in it (see
 *   `RESPONSE_CANARY_EXCLUDED_SURFACES`), so the turn stays on the control model.
 */
export type ResponseCanaryArm = 'off' | 'canary' | 'control' | 'unbucketed' | 'excluded';

/** Delivery surfaces that request responses through this policy. */
export type ResponseSurface = 'web' | 'slack' | 'mcp' | 'email' | 'tavus';

/**
 * Surfaces that always request the control model. Live video (Tavus) is
 * latency-bound and the canary model's voice latency is unmeasured, so a video
 * turn never joins the canary, whatever its thread's bucket.
 */
export const RESPONSE_CANARY_EXCLUDED_SURFACES: ReadonlySet<ResponseSurface> = new Set(['tavus']);

export interface ResponseModelSelection {
  readonly provider: 'gemini' | 'sonnet';
  readonly automaticFallback: boolean;
  readonly providerId: 'google' | 'anthropic';
  /** The exact model this turn requests: cost admission, provenance and logs use it. */
  readonly model: string;
  readonly canaryArm: ResponseCanaryArm;
  /** 0-9999 when the conversation was bucketed; null otherwise. Never an identifier. */
  readonly canaryBucket: number | null;
}

const frozen = (selection: ResponseModelSelection): ResponseModelSelection => Object.freeze(selection);

export const RESPONSE_CANARY_BUCKETS = 10_000;
// Changing the salt reshuffles every conversation; bump it only deliberately.
const RESPONSE_CANARY_SALT = 'addie-response-canary:v1';

/**
 * Stable bucket for one conversation. A conversation keeps its bucket for its
 * whole life, so it keeps its model while the settings are unchanged, and
 * raising the percent only adds conversations to the canary.
 */
export function responseCanaryBucket(conversationId: string): number {
  return createHash('sha256').update(`${RESPONSE_CANARY_SALT}:${conversationId}`)
    .digest().readUInt32BE(0) % RESPONSE_CANARY_BUCKETS;
}

/**
 * Snapshot the response policy and model for one turn. `conversationId` is the
 * durable thread id (web, Slack, email, Tavus); pass null where a surface has
 * none (MCP), which keeps the turn on the control model. A `surface` in
 * `RESPONSE_CANARY_EXCLUDED_SURFACES` always gets the control model.
 */
export function selectResponseModel(
  conversationId: string | null | undefined,
  env = process.env,
  options: { surface?: ResponseSurface } = {},
): ResponseModelSelection {
  const policy = getResponseProviderPolicy(env);
  if (policy.provider === 'sonnet') {
    return frozen({
      ...policy, providerId: 'anthropic', model: AddieModelConfig.chat, canaryArm: 'off', canaryBucket: null,
    });
  }
  const control = { ...policy, providerId: 'google', model: GOOGLE_RESPONSE_MODEL } as const;
  const canary = getResponseCanaryPolicy(env);
  if (!canary.model || canary.percent === 0) {
    return frozen({ ...control, canaryArm: 'off', canaryBucket: null });
  }
  if (options.surface && RESPONSE_CANARY_EXCLUDED_SURFACES.has(options.surface)) {
    return frozen({ ...control, canaryArm: 'excluded', canaryBucket: null });
  }
  const id = conversationId?.trim();
  if (!id) return frozen({ ...control, canaryArm: 'unbucketed', canaryBucket: null });
  const bucket = responseCanaryBucket(id);
  return frozen(bucket < canary.percent * (RESPONSE_CANARY_BUCKETS / 100)
    ? { ...control, model: canary.model, canaryArm: 'canary', canaryBucket: bucket }
    : { ...control, canaryArm: 'control', canaryBucket: bucket });
}

/** Content-free log fields that let the two arms be compared. */
export function responseSelectionLogFields(selection: ResponseModelSelection) {
  return {
    provider: selection.provider,
    automaticFallback: selection.automaticFallback,
    response_model: selection.model,
    canary_arm: selection.canaryArm,
  };
}
