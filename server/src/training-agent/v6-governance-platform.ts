/**
 * v6 governance-tier platform for the `/governance` tenant.
 *
 * Bundles four specialisms that share governance/buyer-side
 * responsibilities — campaign governance (spend-authority +
 * delivery-monitor), property-lists, collection-lists, content-standards.
 * Single tenant rather than four because the governance storyboards
 * frequently span these surfaces (e.g., property-lists policy cited in
 * a check_governance finding).
 *
 * Spike-grade port: bodies shim through to v5 handlers via
 * `translateV5Result` — same approach as `/signals` and `/sales`.
 */

import { randomUUID } from 'node:crypto';
import {
  AdcpError,
  type DecisioningPlatform,
  type CampaignGovernancePlatform,
  type PropertyListsPlatform,
  type CollectionListsPlatform,
  type ContentStandardsPlatform,
  type AccountStore,
} from '@adcp/sdk/server';
import {
  handleSyncPlans,
  handleCheckGovernance,
  handleReportPlanOutcome,
  handleGetPlanAuditLogs,
} from './governance-handlers.js';
import {
  handleCreatePropertyList,
  handleListPropertyLists,
  handleGetPropertyList,
  handleUpdatePropertyList,
  handleDeletePropertyList,
} from './property-handlers.js';
import {
  handleCreateCollectionList,
  handleGetCollectionList,
  handleUpdateCollectionList,
  handleListCollectionLists,
  handleDeleteCollectionList,
} from './inventory-governance-handlers.js';
import {
  handleCreateContentStandards,
  handleListContentStandards,
  handleGetContentStandards,
  handleUpdateContentStandards,
  handleCalibrateContent,
  handleValidateContentDelivery,
} from './content-standards-handlers.js';
import { handleGetCreativeFeatures, TRAINING_CREATIVE_FEATURES } from './task-handlers.js';
import { getAgentUrl } from './config.js';
import { syncAccountsUpsert } from './v6-account-helpers.js';
import { trainingBuyerAgentRegistry } from './buyer-agent-registry.js';
import { governanceAgentCredentialFromExtra, hostedGraderCredentialFromExtra } from './governance-agent-credentials.js';
import { isPropertyListReferencePrincipal, propertyListReferenceFromExtra } from './property-list-reference-credentials.js';
import type { ToolArgs, TrainingContext } from './types.js';
import { TRAINING_AGENT_CROSS_MAJOR_CANDIDATE_CAPABILITIES } from './types.js';
import { projectTaskOutcomeForRelease } from './served-outcome-status.js';

interface TrainingGovernanceMeta {
  brand_domain?: string;
  [key: string]: unknown;
}

interface TrainingGovernanceConfig {
  strict: boolean;
}

function buildTrainingCtx(account: { authInfo?: { principal?: string } } | undefined): TrainingContext {
  return {
    mode: 'open',
    principal: account?.authInfo?.principal ?? 'anonymous',
  };
}

function buildGovernanceTrainingCtx(ctx: {
  account?: { authInfo?: { principal?: string } };
  agent?: { agent_url: string };
  authInfo?: { extra?: Record<string, unknown> };
  servedAdcpVersion?: string;
} | undefined): TrainingContext {
  const governanceAgentCredential = governanceAgentCredentialFromExtra(ctx?.authInfo?.extra);
  const hostedGraderCredential = hostedGraderCredentialFromExtra(ctx?.authInfo?.extra);
  return {
    ...buildTrainingCtx(ctx?.account),
    // The release the SDK negotiated for this request. Response shapes that
    // changed between releases follow it.
    ...(ctx?.servedAdcpVersion && { servedAdcpVersion: ctx.servedAdcpVersion }),
    // Resolved by BuyerAgentRegistry from the authenticated credential.
    ...(ctx?.agent?.agent_url && { authenticatedAgentUrl: ctx.agent.agent_url }),
    // Seller-scoped sandbox credential; the handlers restrict what it may
    // do. Always carried when present so the restrictions cannot lapse.
    ...(governanceAgentCredential && { governanceAgentCredential }),
    // Hosted-grader buyer credential; same always-carried rule.
    ...(hostedGraderCredential && { hostedGraderCredential }),
    // The release the SDK serves this request at, for release-shaped fields
    // (a 3.0 or 3.1 conditions verdict carries expires_at).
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

/** Whether the request authenticated with a property list reference token. */
function isPropertyListReferenceCaller(ctx: {
  account?: { authInfo?: { principal?: string } };
  authInfo?: { clientId?: string };
} | undefined): boolean {
  return isPropertyListReferencePrincipal(ctx?.authInfo?.clientId)
    || isPropertyListReferencePrincipal(ctx?.account?.authInfo?.principal);
}

const trainingGovernanceAccounts: AccountStore<TrainingGovernanceMeta> = {
  resolution: 'explicit',
  resolve: async (ref, _ctx) => {
    if (ref == null) {
      return {
        id: 'public_sandbox',
        name: 'Public Sandbox',
        status: 'active',
        mode: 'sandbox',
        ctx_metadata: {},
        sandbox: true,
        authInfo: { kind: 'public' },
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
      authInfo: { kind: 'api_key' },
    };
  },
  upsert: syncAccountsUpsert,
};

export class TrainingGovernancePlatform
  implements DecisioningPlatform<TrainingGovernanceConfig, TrainingGovernanceMeta>
{
  constructor(private readonly storyboardCompat?: TrainingContext['storyboardCompat']) {}

  get capabilities() {
    return {
    ...TRAINING_AGENT_CROSS_MAJOR_CANDIDATE_CAPABILITIES,
    specialisms: [
      'governance-spend-authority',
      'governance-delivery-monitor',
      'property-lists',
      'collection-lists',
      'content-standards',
    ] as const,
    creative_agents: [],
    channels: [] as const,
    pricingModels: ['cpm', 'cpa'] as const,
    requireOperatorAuth: this.storyboardCompat?.version === '3.0' ? true : false,
    supportedBillings: ['agent', 'operator'] as const,
    account: { sandbox: true },
    compliance_testing: {},
    overrides: {
      governance: { creative_features: TRAINING_CREATIVE_FEATURES.map(feature => ({ ...feature })) },
    },
      config: { strict: false },
    };
  }

  statusMappers = {};
  accounts: AccountStore<TrainingGovernanceMeta> = trainingGovernanceAccounts;
  agentRegistry = trainingBuyerAgentRegistry;

  campaignGovernance: CampaignGovernancePlatform<TrainingGovernanceMeta> = {
    syncPlans: async (req, ctx) => {
      const result = await handleSyncPlans(req as ToolArgs, buildGovernanceTrainingCtx(ctx));
      return translateV5Result(result);
    },
    checkGovernance: async (req, ctx) => {
      const result = await handleCheckGovernance(req as ToolArgs, buildGovernanceTrainingCtx(ctx));
      return translateV5Result(projectTaskOutcomeForRelease('check_governance', result, ctx?.servedAdcpVersion));
    },
    reportPlanOutcome: async (req, ctx) => {
      const result = await handleReportPlanOutcome(req as ToolArgs, buildGovernanceTrainingCtx(ctx));
      return translateV5Result(projectTaskOutcomeForRelease('report_plan_outcome', result, ctx?.servedAdcpVersion));
    },
    getPlanAuditLogs: async (req, ctx) => {
      const result = await handleGetPlanAuditLogs(req as ToolArgs, buildGovernanceTrainingCtx(ctx));
      return translateV5Result(result);
    },
  };

  propertyLists: PropertyListsPlatform<TrainingGovernanceMeta> = {
    createPropertyList: async (req, ctx) => {
      const result = await handleCreatePropertyList(req as ToolArgs, buildTrainingCtx(ctx.account));
      return translateV5Result(result);
    },
    updatePropertyList: async (req, ctx) => {
      const result = await handleUpdatePropertyList(req as ToolArgs, buildTrainingCtx(ctx.account));
      return translateV5Result(result);
    },
    getPropertyList: async (req, ctx) => {
      // Stamped by the tenant router only after it verified a list's
      // reference credential; the handler confines the read to that list.
      const propertyListReference = propertyListReferenceFromExtra(ctx?.authInfo?.extra);
      // Fail closed: a reference-token caller without its verified grant must
      // never fall through to account-keyed lookup.
      if (!propertyListReference && isPropertyListReferenceCaller(ctx)) {
        throw new AdcpError('PERMISSION_DENIED', {
          recovery: 'terminal',
          message: 'This property list reference credential could not be verified for this request.',
        });
      }
      const result = await handleGetPropertyList(req as ToolArgs, {
        ...buildTrainingCtx(ctx.account),
        ...(propertyListReference && { propertyListReference }),
      });
      return translateV5Result(result);
    },
    listPropertyLists: async (req, ctx) => {
      const result = await handleListPropertyLists(req as ToolArgs, buildTrainingCtx(ctx.account));
      return translateV5Result(result);
    },
    deletePropertyList: async (req, ctx) => {
      const result = await handleDeletePropertyList(req as ToolArgs, buildTrainingCtx(ctx.account));
      return translateV5Result(result);
    },
  };

  collectionLists: CollectionListsPlatform<TrainingGovernanceMeta> = {
    createCollectionList: async (req, ctx) => {
      const result = await handleCreateCollectionList(req as ToolArgs, buildTrainingCtx(ctx.account));
      return translateV5Result(result);
    },
    updateCollectionList: async (req, ctx) => {
      const result = await handleUpdateCollectionList(req as ToolArgs, buildTrainingCtx(ctx.account));
      return translateV5Result(result);
    },
    getCollectionList: async (req, ctx) => {
      const result = await handleGetCollectionList(req as ToolArgs, buildTrainingCtx(ctx.account));
      return translateV5Result(result);
    },
    listCollectionLists: async (req, ctx) => {
      const result = await handleListCollectionLists(req as ToolArgs, buildTrainingCtx(ctx.account));
      return translateV5Result(result);
    },
    deleteCollectionList: async (req, ctx) => {
      const result = await handleDeleteCollectionList(req as ToolArgs, buildTrainingCtx(ctx.account));
      return translateV5Result(result);
    },
  };

  contentStandards: ContentStandardsPlatform<TrainingGovernanceMeta> = {
    listContentStandardsLegacy: async (req, ctx) => {
      const result = await handleListContentStandards(req as ToolArgs, buildTrainingCtx(ctx.account));
      return translateV5Result(result);
    },
    getContentStandardsLegacy: async (req, ctx) => {
      const result = await handleGetContentStandards(req as ToolArgs, buildTrainingCtx(ctx.account));
      return translateV5Result(result);
    },
    createContentStandardsLegacy: async (req, ctx) => {
      const result = await handleCreateContentStandards(req as ToolArgs, buildTrainingCtx(ctx.account));
      return translateV5Result(result);
    },
    updateContentStandardsLegacy: async (req, ctx) => {
      const result = await handleUpdateContentStandards(req as ToolArgs, buildTrainingCtx(ctx.account));
      return translateV5Result(result);
    },
    calibrateContentLegacy: async (req, ctx) => {
      const result = await handleCalibrateContent(req as ToolArgs, buildTrainingCtx(ctx.account));
      return translateV5Result(result);
    },
    validateContentDeliveryLegacy: async (req, ctx) => {
      const result = await handleValidateContentDelivery(req as ToolArgs, buildTrainingCtx(ctx.account));
      return translateV5Result(result);
    },
    getCreativeFeaturesLegacy: async (req, ctx) => {
      const result = await handleGetCreativeFeatures(req as ToolArgs, buildTrainingCtx(ctx.account));
      // Audit observations name the governance agent that produced them: this
      // tenant's MCP URL, not the training agent's bare origin.
      const agentUrl = `${getAgentUrl()}/governance/mcp`;
      const audit_observations = result.audit_observations?.map(observation => ({
        ...observation,
        details: { ...observation.details, agent_url: agentUrl },
      }));
      // The shared handler stays a stateless fixture oracle for the public
      // verifier route; this tenant names each accepted evaluation, and keyed
      // retries replay the stored response with the same identity.
      return translateV5Result({
        evaluation_id: `eval_${randomUUID()}`,
        ...result,
        ...(audit_observations && { audit_observations }),
      });
    },
  };
}
