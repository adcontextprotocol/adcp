/**
 * v6 DecisioningPlatform skeleton for the training agent.
 *
 * Spike — feature-flagged behind TRAINING_AGENT_USE_V6. Coexists with
 * `framework-server.ts` (v5 createAdcpServer path); not the production
 * default until v6.0 GA.
 *
 * Spike strategy: shim v5 handlers into v6 platform method bodies. The
 * shim translates the v5 `(args, TrainingContext) → success | { errors }`
 * convention into the v6 `(req, ctx) → success | throw AdcpError`
 * convention. This lets us validate framework wiring + storyboard parity
 * without first porting handler bodies. Native v6 throws come later, one
 * handler at a time.
 */

import {
  AdcpError,
  type DecisioningPlatform,
  type SignalsPlatform,
  type AccountStore,
} from '@adcp/sdk/server';
import { handleGetSignals, handleActivateSignal } from './task-handlers.js';
import {
  syncAccountsUpsert,
  accountRefForResolution,
  assertDiscoveryAccountProvisioned,
  isIdentitylessControllerRef,
} from './v6-account-helpers.js';
import { rehydrateAccountById } from './account-handlers.js';
import { trainingBuyerAgentRegistry } from './buyer-agent-registry.js';
import { waitForForcedTaskCompletion } from './comply-test-controller.js';
import { taskRegistryScopeFromContext } from './task-registry-scope.js';
import { canonicalizeAccountRef, syntheticAccountIdFromRef } from './account-scope.js';
import type { ToolArgs, TrainingContext } from './types.js';
import { TRAINING_AGENT_CROSS_MAJOR_CANDIDATE_CAPABILITIES } from './types.js';

export interface TrainingConfig {
  /** Strict route advertises request-signing requirements for mutating operations. */
  strict: boolean;
}

export interface TrainingMeta {
  /** brand.domain when the wire request carried a brand reference. */
  brand_domain?: string;
  [key: string]: unknown;
}

/**
 * Synthetic-account constructor for the public-sandbox posture.
 *
 * v5 doesn't wire `resolveAccount` — sessions key off `brand.domain` directly
 * inside handlers. v6 requires `accounts.resolve()` on every request, so we
 * synthesize an Account from the wire reference (or from auth for no-account
 * tools like `provide_performance_feedback` / `list_creative_formats`).
 * An unprovisioned natural key on `get_signals` is ACCOUNT_NOT_FOUND — see
 * `assertDiscoveryAccountProvisioned`.
 */
function trainingAccountStore(
  { enforceDiscoveryProvisioning }: { enforceDiscoveryProvisioning: boolean },
): AccountStore<TrainingMeta> {
  return {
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
          authInfo: principal ? authInfo : { kind: 'public' as const },
        };
      }
      const toolName = (ctx as { toolName?: string } | undefined)?.toolName;
      if (isIdentitylessControllerRef(ref, toolName)) return null;
      const canonical = canonicalizeAccountRef(accountRefForResolution(ref, toolName));
      if (enforceDiscoveryProvisioning) {
        await assertDiscoveryAccountProvisioned(canonical, toolName, principal);
        if (canonical.kind === 'account_id') await rehydrateAccountById(principal, canonical.account_id);
      }
      const accountRef: ToolArgs['account'] = canonical.kind === 'account_id'
        ? { account_id: canonical.account_id }
        : {
            brand: canonical.brand,
            operator: canonical.operator,
            ...(canonical.operator_unit && { operator_unit: canonical.operator_unit }),
            ...(canonical.currency && { currency: canonical.currency }),
            ...(canonical.timezone && { timezone: canonical.timezone }),
            ...(canonical.sandbox && { sandbox: true }),
          };
      const brandDomain = canonical.kind === 'natural' ? canonical.brand.domain : undefined;
      const operator = canonical.kind === 'natural' ? canonical.operator : undefined;
      const id = canonical.kind === 'account_id'
        ? canonical.account_id
        : syntheticAccountIdFromRef(accountRef);
      return {
        id,
        name: brandDomain ?? id,
        status: 'active',
        mode: 'sandbox',
        ...(brandDomain != null && { brand: { domain: brandDomain } }),
        ...(operator && { operator }),
        ctx_metadata: {
          account_ref: accountRef,
          brand_domain: brandDomain,
          ...(operator && { operator }),
        },
        sandbox: true,
        authInfo,
      };
    },
    upsert: syncAccountsUpsert,
  };
}

const trainingAccounts = trainingAccountStore({ enforceDiscoveryProvisioning: true });
/** The frozen AdCP 3.0 compatibility surface predates the provisioning rule
 * and exposes no account fixture seeding, so it keeps the synthetic posture. */
const trainingAccountsThreeZeroCompat = trainingAccountStore({ enforceDiscoveryProvisioning: false });

/**
 * Translate a v5 handler return value into a v6-shaped response.
 *
 * v5 handlers return either the success body OR `{ errors: [{ code, message, ... }] }`
 * on failure. v6 platform methods return the success body OR throw `AdcpError`.
 * This translates the envelope-error path to a throw.
 */
function translateV5Result<T extends object>(result: unknown): T {
  const errs = (result as { errors?: Array<{ code: string; message: string; field?: string; details?: unknown; recovery?: string }> } | undefined)?.errors;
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

/**
 * Build a TrainingContext from the v6 request context auth bridge.
 *
 * `sync_accounts` persists v5 account state under the auth principal via
 * v6-account-helpers. The synthetic resolver stamps that same value onto
 * `ctx.account.authInfo.principal`; some SDK callback paths also expose it
 * as `ctx.authInfo.clientId`, so prefer that when present.
 */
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
    tenantId: 'signals',
    principal: ctx?.authInfo?.clientId ?? ctx?.account?.authInfo?.principal ?? 'anonymous',
    ...(ctx?.agent?.agent_url && { authenticatedAgentUrl: ctx.agent.agent_url }),
    ...(storyboardCompat && { storyboardCompat }),
    // The release the SDK serves this request at, for release-shaped fields
    // (3.x field names, #8902).
    ...(ctx?.servedAdcpVersion && { servedAdcpVersion: ctx.servedAdcpVersion }),
  };
}

/**
 * v6 TrainingPlatform.
 *
 * Specialism fields are populated incrementally — currently `signals` only.
 * Other domains stay in the merge seam (`opts.mediaBuy / creative / governance
 * / accounts / brandRights / customTools`) until they're ported.
 */
export class TrainingPlatform implements DecisioningPlatform<TrainingConfig, TrainingMeta> {
  constructor(private readonly storyboardCompat?: TrainingContext['storyboardCompat']) {}

  // Claim only the specialism we've ported. RequiredPlatformsFor<S> compile-
  // checks that signal-marketplace + signal-owned ⇒ this.signals exists.
  get capabilities() {
    return {
    ...TRAINING_AGENT_CROSS_MAJOR_CANDIDATE_CAPABILITIES,
    specialisms: ['signal-marketplace', 'signal-owned'] as const,
    creative_agents: [],
    channels: [] as const,
    pricingModels: ['cpm', 'cpa'] as const,
    targeting: {
      geo_countries: true,
      geo_regions: true,
      geo_metros: { nielsen_dma: true },
      geo_postal_areas: { us_zip: true },
      language: true,
      keyword_targets: { supported_match_types: ['broad', 'phrase', 'exact'] as const },
      negative_keywords: { supported_match_types: ['broad', 'phrase', 'exact'] as const },
    },
    audience_targeting: {
      supported_identifier_types: ['hashed_email' as const],
      minimum_audience_size: 100,
    },
    conversion_tracking: {
      supported_event_types: ['purchase' as const, 'add_to_cart' as const, 'lead' as const, 'page_view' as const],
      supported_hashed_identifiers: ['hashed_email' as const],
      supported_action_sources: ['website' as const, 'app' as const],
    },
    requireOperatorAuth: this.storyboardCompat?.version === '3.0' ? true : false,
    supportedBillings: ['agent', 'operator'] as const,
    account: { sandbox: true },
    compliance_testing: {},
      config: { strict: false },
    };
  }

  statusMappers = {};

  get accounts(): AccountStore<TrainingMeta> {
    return this.storyboardCompat?.version === '3.0' ? trainingAccountsThreeZeroCompat : trainingAccounts;
  }

  agentRegistry = trainingBuyerAgentRegistry;

  signals: SignalsPlatform<TrainingMeta> = {
    getSignals: async (req, ctx) => {
      const trainingCtx = buildTrainingCtx(ctx, this.storyboardCompat);
      const rawAccount = ctx.input && typeof ctx.input === 'object'
        ? (ctx.input as { account?: ToolArgs['account'] }).account
        : undefined;
      const resolvedBrand = ctx.account?.brand
        ?? (typeof ctx.account?.ctx_metadata?.brand_domain === 'string'
          ? { domain: ctx.account.ctx_metadata.brand_domain }
          : undefined);
      const resolvedAccount = resolvedBrand
        ? {
            brand: resolvedBrand,
            ...(ctx.account.operator && { operator: ctx.account.operator }),
            ...(ctx.account.sandbox && { sandbox: true }),
          }
        : undefined;
      const args = {
        ...(req as ToolArgs),
        ...((rawAccount ?? resolvedAccount) && { account: rawAccount ?? resolvedAccount }),
      };
      const result = await handleGetSignals(args, trainingCtx);
      if (
        result && typeof result === 'object'
        && (result as { status?: unknown }).status === 'submitted'
        && typeof (result as { task_id?: unknown }).task_id === 'string'
      ) {
        const submitted = result as { task_id: string };
        const completionScope = taskRegistryScopeFromContext(ctx, 'signals');
        return ctx.handoffToTask(
          async () => await waitForForcedTaskCompletion(submitted.task_id, completionScope),
          { task_id: submitted.task_id },
        );
      }
      return translateV5Result(result);
    },

    activateSignal: async (req, ctx) => {
      const trainingCtx = buildTrainingCtx(ctx, this.storyboardCompat);
      const result = await handleActivateSignal(req as ToolArgs, trainingCtx);
      const errs = (result as { errors?: unknown[] } | undefined)?.errors;
      if (Array.isArray(errs) && errs.length > 0) {
        // Return errors in body (not as thrown AdcpError) so the storyboard's
        // error_code + field_present path:"context" validators can inspect the
        // response body. Mirrors ERROR_IN_BODY_TOOLS on the legacy /mcp path.
        const body: Record<string, unknown> = { errors: errs };
        const callerCtx = (req as { context?: unknown }).context;
        if (callerCtx !== undefined) body.context = callerCtx;
        return body as never;
      }
      return translateV5Result(result);
    },
  };
}
