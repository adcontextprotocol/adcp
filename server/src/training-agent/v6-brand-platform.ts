/**
 * v6 BrandRightsPlatform for the `/brand` tenant.
 *
 * Single-specialism platform claiming `brand-rights`. Implements 3 methods
 * the spec ships with stable schemas in `AdcpToolMap`: getBrandIdentity,
 * getRights, acquireRights. The two related surfaces (`update_rights`,
 * `creative_approval`) are spec-published but not yet in `AdcpToolMap`,
 * so they ride the merge seam (`opts.customTools`) until v6.1+.
 *
 * Spike-grade port: shim through to v5 handlers via `translateV5Result`.
 */

import {
  AdcpError,
  type DecisioningPlatform,
  type BrandRightsPlatform,
  type AccountStore,
} from '@adcp/sdk/server';
import {
  handleGetBrandIdentity,
  handleGetRights,
  handleAcquireRights,
  handleUpdateRights,
} from './brand-handlers.js';
import { syncAccountsUpsert } from './v6-account-helpers.js';
import { trainingBuyerAgentRegistry } from './buyer-agent-registry.js';
import type { ToolArgs, TrainingContext } from './types.js';
import { TRAINING_AGENT_CROSS_MAJOR_CANDIDATE_CAPABILITIES } from './types.js';
import { projectTaskOutcomeForRelease } from './served-outcome-status.js';

interface TrainingBrandMeta {
  brand_domain?: string;
  [key: string]: unknown;
}

interface TrainingBrandConfig {
  strict: boolean;
}

function buildTrainingCtx(
  ctx: {
    account?: { authInfo?: { principal?: string } };
    authInfo?: { clientId?: string };
    agent?: { agent_url: string };
    servedAdcpVersion?: string;
  } | undefined,
  storyboardCompat?: TrainingContext['storyboardCompat'],
): TrainingContext {
  return {
    mode: 'open',
    tenantId: 'brand',
    principal: ctx?.authInfo?.clientId ?? ctx?.account?.authInfo?.principal ?? 'anonymous',
    ...(ctx?.agent?.agent_url && { authenticatedAgentUrl: ctx.agent.agent_url }),
    ...(storyboardCompat && { storyboardCompat }),
    // The release the SDK serves this request at, for release-shaped fields.
    ...(ctx?.servedAdcpVersion && { servedAdcpVersion: ctx.servedAdcpVersion }),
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

const trainingBrandAccounts: AccountStore<TrainingBrandMeta> = {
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

export class TrainingBrandPlatform
  implements DecisioningPlatform<TrainingBrandConfig, TrainingBrandMeta>
{
  constructor(private readonly storyboardCompat?: TrainingContext['storyboardCompat']) {}

  get capabilities() {
    return {
    ...TRAINING_AGENT_CROSS_MAJOR_CANDIDATE_CAPABILITIES,
    specialisms: ['brand-rights'] as const,
    creative_agents: [],
    channels: [] as const,
    pricingModels: ['cpm', 'cpa'] as const,
    requireOperatorAuth: this.storyboardCompat?.version === '3.0' ? true : false,
    supportedBillings: ['agent', 'operator'] as const,
    account: { sandbox: true },
    // brand-rights claims require capabilities.brand block per
    // RequiredCapabilitiesFor<S>. Empty inner object opts in;
    // BrandRightsPlatform impl below auto-derives `brand.rights: true`.
    brand: {},
      config: { strict: false },
    };
  }

  statusMappers = {};
  accounts: AccountStore<TrainingBrandMeta> = trainingBrandAccounts;
  agentRegistry = trainingBuyerAgentRegistry;

  brandRights: BrandRightsPlatform<TrainingBrandMeta> = {
    getBrandIdentity: async (req, ctx) => {
      const result = await handleGetBrandIdentity(req as ToolArgs, buildTrainingCtx(ctx, this.storyboardCompat));
      return translateV5Result(result);
    },
    getRightsLegacy: async (req, ctx) => {
      const result = await handleGetRights(req as ToolArgs, buildTrainingCtx(ctx, this.storyboardCompat));
      return translateV5Result(result);
    },
    acquireRightsLegacy: async (req, ctx) => {
      const result = await handleAcquireRights(req as ToolArgs, buildTrainingCtx(ctx, this.storyboardCompat));
      return translateV5Result(projectTaskOutcomeForRelease('acquire_rights', result, ctx?.servedAdcpVersion));
    },
    updateRightsLegacy: async (req, ctx) => {
      const result = await handleUpdateRights(req as ToolArgs, buildTrainingCtx(ctx, this.storyboardCompat));
      return translateV5Result(result);
    },
    reviewCreativeApproval: async () => {
      // Webhook handler — the spec models creative approval as an HTTP
      // webhook (POST to the seller's approval_webhook URL). The training
      // agent is a single-process MCP/A2A server with no public HTTP
      // surface for buyer-initiated webhooks, so this method is wired but
      // not reachable. Throw a structured error so anything that does
      // dispatch here gets a clean rejection rather than a silent stub.
      throw new AdcpError('NOT_IMPLEMENTED', {
        message:
          'Training agent does not expose a creative-approval webhook receiver. ' +
          'Production sellers mount this method behind the approval_webhook URL ' +
          'they returned from acquire_rights.',
        recovery: 'terminal',
      });
    },
  };
}
