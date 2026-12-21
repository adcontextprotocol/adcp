/**
 * v6 CreativeAdServerPlatform for the `/creative` tenant.
 *
 * Single-specialism platform claiming `creative-ad-server`. Implements
 * 5 methods: buildCreative, previewCreative, listCreatives,
 * getCreativeDelivery, syncCreatives.
 *
 * Spike-grade port: shim through to v5 handlers via `translateV5Result`.
 */

import {
  AdcpError,
  type DecisioningPlatform,
  type CreativeAdServerPlatform,
  type LegacyCreativeHandlers,
  type AccountStore,
} from '@adcp/sdk/server';
import {
  handleBuildCreative,
  handlePreviewCreative,
  handleListCreatives,
  handleListCreativeFormats,
  handleGetCreativeDelivery,
  handleSyncCreatives,
  projectListCreativesCompatibilityWire,
  resolveServedAdcpVersion,
} from './task-handlers.js';
import { syncAccountsUpsert } from './v6-account-helpers.js';
import { trainingBuyerAgentRegistry } from './buyer-agent-registry.js';
import type { ToolArgs, TrainingContext } from './types.js';
import { TRAINING_AGENT_CROSS_MAJOR_CANDIDATE_CAPABILITIES } from './types.js';

interface TrainingCreativeMeta {
  brand_domain?: string;
  [key: string]: unknown;
}

interface TrainingCreativeConfig {
  strict: boolean;
}

function buildTrainingCtx(
  ctx: {
    account?: unknown;
    authInfo?: { clientId?: string };
    agent?: { agent_url: string };
    input?: unknown;
    servedAdcpVersion?: string;
  } | undefined,
  storyboardCompat?: TrainingContext['storyboardCompat'],
): TrainingContext {
  const account = ctx?.account as { authInfo?: { principal?: string } } | undefined;
  // The release the caller is served, as the sales platform resolves it, so
  // handlers can shape responses to it (3.x field names, #9122).
  const requestInput = ctx?.input && typeof ctx.input === 'object' && !Array.isArray(ctx.input)
    ? ctx.input as Record<string, unknown>
    : undefined;
  const requestVersion = requestInput !== undefined
    && (requestInput.adcp_version !== undefined || requestInput.adcp_major_version !== undefined)
    ? resolveServedAdcpVersion(requestInput)
    : undefined;
  const servedAdcpVersion = ctx?.servedAdcpVersion
    ?? (requestVersion?.ok ? requestVersion.servedVersion : undefined);
  const legacySessionBrandDomain = storyboardCompat?.version === '3.0'
    ? (ctx?.account as { ctx_metadata?: TrainingCreativeMeta } | undefined)?.ctx_metadata?.brand_domain
    : undefined;
  return {
    mode: 'open',
    tenantId: 'creative',
    principal: ctx?.authInfo?.clientId ?? account?.authInfo?.principal ?? 'anonymous',
    ...(ctx?.agent?.agent_url && { authenticatedAgentUrl: ctx.agent.agent_url }),
    creativeBillsThroughAdcp: false,
    ...(legacySessionBrandDomain && { legacySessionBrandDomain }),
    ...(storyboardCompat && { storyboardCompat }),
    ...(servedAdcpVersion && { servedAdcpVersion }),
  };
}

function translateV5Result<T extends object>(result: unknown): T {
  const errs = (result as {
    errors?: Array<{
      code: string;
      message: string;
      field?: string;
      details?: unknown;
      recovery?: string;
    }>;
  } | undefined)?.errors;
  if (Array.isArray(errs) && errs.length > 0) {
    const first = errs[0]!;
    const recovery = (first.recovery === 'transient' || first.recovery === 'correctable' || first.recovery === 'terminal')
      ? first.recovery
      : 'correctable';
    throw new AdcpError(first.code, {
      recovery,
      message: first.message,
      ...(first.field !== undefined && { field: first.field }),
      ...(first.details !== undefined && { details: first.details as Record<string, unknown> }),
    });
  }
  return result as T;
}

const trainingCreativeAccounts: AccountStore<TrainingCreativeMeta> = {
  resolution: 'explicit',
  resolve: async (ref, ctx) => {
    const principal = ctx?.authInfo?.clientId;
    const authInfo = {
      kind: 'api_key' as const,
      ...(principal && { principal }),
    };
    if (ref == null) {
      return {
        id: 'public_sandbox',
        name: 'Public Sandbox',
        status: 'active',
        mode: 'sandbox',
        ctx_metadata: {},
        sandbox: true,
        authInfo: { kind: 'public' as const, ...(principal && { principal }) },
      };
    }
    const brandDomain =
      'brand' in ref && ref.brand && typeof ref.brand === 'object' && 'domain' in ref.brand
        ? (ref.brand.domain as string | undefined)
        : undefined;
    const accountId =
      'account_id' in ref && typeof ref.account_id === 'string' ? ref.account_id : undefined;
    const id = accountId ?? `synthetic_${brandDomain ?? 'anon'}`;
    return {
      id,
      name: brandDomain ?? id,
      status: 'active',
      mode: 'sandbox',
      ...(brandDomain != null && { brand: { domain: brandDomain } }),
      ...('operator' in ref && typeof ref.operator === 'string' && { operator: ref.operator }),
      ctx_metadata: { brand_domain: brandDomain },
      sandbox: true,
      authInfo,
    };
  },
  upsert: syncAccountsUpsert,
};

export function legacyCreativeListHandler(
  storyboardCompat?: TrainingContext['storyboardCompat'],
): NonNullable<LegacyCreativeHandlers['listCreatives']> {
  return async (req, ctx) => {
    const response = await handleListCreatives(
      req as ToolArgs,
      buildTrainingCtx(ctx, storyboardCompat),
    );
    return projectListCreativesCompatibilityWire(
      response as { creatives?: Array<Record<string, unknown>>; errors?: unknown[] },
      req as unknown as Record<string, unknown>,
    ) as Awaited<ReturnType<NonNullable<LegacyCreativeHandlers['listCreatives']>>>;
  };
}

export function legacyCreativeSyncHandler(
  storyboardCompat?: TrainingContext['storyboardCompat'],
): NonNullable<LegacyCreativeHandlers['syncCreatives']> {
  return async (req, ctx) => await handleSyncCreatives(
    req as unknown as ToolArgs,
    buildTrainingCtx(ctx, storyboardCompat),
  ) as unknown as Awaited<ReturnType<NonNullable<LegacyCreativeHandlers['syncCreatives']>>>;
}

export class TrainingCreativePlatform
  implements DecisioningPlatform<TrainingCreativeConfig, TrainingCreativeMeta>
{
  constructor(private readonly storyboardCompat?: TrainingContext['storyboardCompat']) {}

  get capabilities() {
    return {
    ...TRAINING_AGENT_CROSS_MAJOR_CANDIDATE_CAPABILITIES,
    specialisms: ['creative-ad-server'] as const,
    creative_agents: [],
    channels: [] as const,
    pricingModels: ['cpm', 'cpa'] as const,
    requireOperatorAuth: this.storyboardCompat?.version === '3.0' ? true : false,
    supportedBillings: ['agent', 'operator'] as const,
    account: { sandbox: true },
    compliance_testing: {},
      config: { strict: false },
    };
  }

  statusMappers = {};
  accounts: AccountStore<TrainingCreativeMeta> = trainingCreativeAccounts;
  agentRegistry = trainingBuyerAgentRegistry;

  creative: CreativeAdServerPlatform<TrainingCreativeMeta> = {
    buildCreativeLegacy: async (req, ctx) => {
      // Frozen 3.0 build_creative schemas omit account, while sync_creatives
      // still resolves the caller account through the v6 context. Restore the
      // resolved brand fallback so both calls address the same legacy session.
      const brandDomain = (ctx.account as { ctx_metadata?: { brand_domain?: string } } | undefined)
        ?.ctx_metadata?.brand_domain;
      const resolvedAccountId = (ctx.account as { id?: unknown } | undefined)?.id;
      const accountId = typeof resolvedAccountId === 'string'
        && !resolvedAccountId.startsWith('synthetic_')
        && resolvedAccountId !== 'public_sandbox'
        ? resolvedAccountId
        : undefined;
      const input = req as unknown as Record<string, unknown>;
      const { account: _legacyAccount, ...withoutAccount } = input;
      const base = this.storyboardCompat?.version === '3.0' ? withoutAccount : input;
      const args = {
        ...base,
        ...(this.storyboardCompat?.version === '3.0' && accountId && { account: { account_id: accountId } }),
        ...(brandDomain && { brand: { domain: brandDomain } }),
      };
      const result = await handleBuildCreative(args as ToolArgs, buildTrainingCtx(ctx, this.storyboardCompat));
      // F16 (`bca20dfb`) — framework's discriminator passes through
      // pre-shaped BuildCreativeSuccess / BuildCreativeMultiSuccess
      // envelopes. v5 returns the envelope shape directly.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return translateV5Result(result) as any;
    },
    previewCreativeLegacy: async (req, ctx) => {
      const result = await handlePreviewCreative(req as ToolArgs, buildTrainingCtx(ctx, this.storyboardCompat));
      return translateV5Result(result);
    },
    listCreativeFormatsLegacy: async (req, ctx) => {
      const result = await handleListCreativeFormats(req as ToolArgs, buildTrainingCtx(ctx, this.storyboardCompat));
      return translateV5Result(result);
    },
    getCreativeDelivery: async (filter, ctx) => {
      const result = await handleGetCreativeDelivery(filter as ToolArgs, buildTrainingCtx(ctx, this.storyboardCompat));
      return translateV5Result(result);
    },
  } as CreativeAdServerPlatform<TrainingCreativeMeta>;
}
