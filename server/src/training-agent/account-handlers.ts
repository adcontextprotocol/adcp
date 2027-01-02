/**
 * Account tool definitions and handlers for the training agent.
 *
 * Implements sync_accounts and sync_governance per the AdCP account schema.
 * Accounts are stored in session state; governance agents are stored per-account.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { canonicalTargetUri } from '@adcp/sdk/signing';
import { AdcpError, type WebhookAuthentication } from '@adcp/sdk/server';
import type { TrainingContext, ToolArgs, AccountRef, OperatorUnit } from './types.js';
import { atLeastAdcpVersion, supportsAccountSurfaces33, TRAINING_AGENT_CURRENT_ADCP_VERSION } from './types.js';
import {
  GOVERNANCE_AGENT_ARRAY_REMOVED_MESSAGE,
  governanceAgentForServedRelease,
  SERVES_GOVERNANCE_AGENT_OBJECT,
  servesGovernanceAgentArray,
} from './served-field-renames.js';
import { accountScopeFromRef, canonicalizeAccountRef } from './account-scope.js';
import {
  getSession,
  SESSION_STORE_UNAVAILABLE_MESSAGE,
  registerSharedPublicBrandPartition,
  sessionKeyFromArgs,
  setAccountIdAliasResolver,
} from './state.js';
import { buildCatalog } from './product-factory.js';
import {
  clearInMemoryGovernanceBindings,
  governanceBindingStore,
  type GovernanceBindingRecord,
} from './governance-binding-store.js';
import { getAgentUrl, TRAINING_AGENT_URL } from './config.js';
import { encodeOffsetCursor, decodeOffsetCursor } from './pagination.js';
import { getCommercialRelationship } from './commercial-relationships.js';
import { isPerAccountBillingRestricted } from './account-billing-relationships.js';
import {
  assertPublicTarget,
  isWebhookTestOrDevelopment,
  SsrfRefusedError,
} from './webhook-fetch.js';
import {
  accountWebhookProofTuple,
  normalizeAccountWebhookUrl,
  proveAccountWebhookControl,
} from './webhook-challenge.js';
import { emitAccountNotificationWebhook } from './webhooks.js';
import { isCollectionCardEventType, supportsCollections33 } from './collections/card-catalog.js';
import { clearSharedAccountResources } from './shared-account-resources.js';
import { createLogger } from '../logger.js';
import {
  authorizationFor,
  ensureGrant,
  grantFor,
  isRevoked,
  loadSandbox,
  sandboxNowIso,
} from './account-sandbox.js';
import { isPrivateHostname, normalizeExternalHostname } from '../utils/url-security.js';
import {
  UnsupportedReportingFeatureError,
  bindReportingAccountDurably,
  clearReportingReliabilityStore,
  clearSeededReportingAccountsForSessionDurably,
  listReportingAccountsDurably,
  projectedReportingConfigurationStates,
  replaceReportingConfigurationsDurably,
  resolveReportingAccountDurably,
  reportingConfigurationStatesForAccountDurably,
  reportingMediaBuyCandidatesForAccountDurably,
  validateReportingConfigurationReplacementDurably,
  validateReportingConfigurationScopes,
  validateReportingConfigurations,
  type ReportingMediaBuyCandidate,
} from './reporting-reliability.js';

const logger = createLogger('training-agent-accounts');

// One account may legitimately use the protocol's full 16-subscriber fan-out.
// Larger multi-account activations must be split by account so a single call
// cannot amplify into thousands of signed outbound requests.
export const MAX_ACCOUNT_WEBHOOK_PROOF_CANDIDATES_PER_SYNC = 16;
const ACCOUNT_WEBHOOK_PROOF_SYNC_DEADLINE_MS = 30_000;

/**
 * Deterministic governance-agent allowlist used by the public training seller.
 *
 * The first endpoint is the normative acceptance/rejection conformance fixture.
 * The remaining endpoints are the multi-agent runner's governance service and
 * the legacy storyboard fixture. Keeping this list explicit makes the
 * advertised capability and binding-time decision use one source of truth.
 */
const TRAINING_ACCEPTED_GOVERNANCE_AGENT_INPUT_URLS = [
  'https://governance.example/mcp',
  TRAINING_AGENT_URL,
  'https://governance.pinnacle-agency.example',
] as const;

export const TRAINING_ACCEPTED_GOVERNANCE_AGENT_URLS = TRAINING_ACCEPTED_GOVERNANCE_AGENT_INPUT_URLS
  .map(agentUrl => canonicalTargetUri(agentUrl));
const TRAINING_ACCEPTED_GOVERNANCE_AGENT_URL_SET = new Set(TRAINING_ACCEPTED_GOVERNANCE_AGENT_URLS);

/**
 * The accepted entry that names this training agent's own governance service
 * (the `/governance` tenant the multi-agent runner drives). Its tokens are not
 * discovered through buyer brand.json: this deployment signs them, so once a
 * buyer registers this entry through sync_governance, a governed tenant
 * verifies them against the deployment's own governance issuer and the one
 * sandbox governance key it publishes. Every other accepted authority keeps
 * the byte-for-byte `iss` = registered URL rule and remote key discovery.
 */
const TRAINING_SELF_GOVERNANCE_AGENT_URL = canonicalTargetUri(TRAINING_AGENT_URL);

export function isTrainingSelfGovernanceAuthority(agentUrl: string): boolean {
  return agentUrl === TRAINING_SELF_GOVERNANCE_AGENT_URL;
}

export const TRAINING_ACCEPTED_GOVERNANCE_AGENTS = {
  any_of: TRAINING_ACCEPTED_GOVERNANCE_AGENT_URLS.map(agent_url => ({
    kind: 'agent_url' as const,
    agent_url,
  })),
};

// ── Types ────────────────────────────────────────────────────────

interface SyncAccountsInput extends ToolArgs {
  idempotency_key?: string;
  accounts: SyncAccountInput[];
  dry_run?: boolean;
}

interface SyncAccountInput {
  account?: AccountRef;
  brand?: { domain: string; brand_id?: string; countries?: string[]; name?: string };
  operator?: string;
  operator_unit?: OperatorUnit;
  currency?: string;
  timezone?: string;
  billing?: 'operator' | 'agent' | 'advertiser';
  billing_entity?: Record<string, unknown>;
  payment_terms?: string;
  sandbox?: boolean;
  notification_configs?: NotificationConfigInput[];
  reporting_delivery_configs?: unknown[];
}

interface AccountState {
  /** Trusted controller seed origin, never projected onto the wire. */
  seedFixtureSessionKey?: string;
  /** Internal seller scope. Equal wire IDs do not imply shared access. */
  changeScopeId: string;
  accountId: string;
  brand: { domain: string; brand_id?: string; countries?: string[]; name?: string };
  operator: string;
  operatorUnit?: OperatorUnit;
  currency?: string;
  timezone?: string;
  billing: string;
  billingEntity?: Record<string, unknown>;
  paymentTerms: string;
  status: string;
  accountScope: string;
  sandbox: boolean;
  rateCard?: string;
  creditLimit?: { amount: number; currency: string };
  governanceAgents: GovernanceAgentEntry[];
  notificationConfigs: NotificationConfigState[];
  notificationConfigsTouched?: boolean;
  syncedAt: string;
  /** Optimistic-concurrency revision (account.json `revision`). Absent means 1. */
  revision?: number;
  /** Attribute values changed after opening (request_account changes, the
   * reporting_subscription_probe timezone change). The store keeps the account
   * under the attributes it opened with, so its session partition and durable
   * binding never move; the wire shows these values instead. */
  attributeOverrides?: { countries?: string[]; timezone?: string };
}

export interface TrainingAccountChange {
  change_id: string;
  recorded_at: string;
  occurred_at?: string;
  batch_id?: string;
  resource: {
    type: string;
    account_id: string;
    resource_id: string;
    parent_ids?: Record<string, string>;
  };
  action: string;
  origin: {
    kind: 'adcp' | 'seller_operator' | 'seller_system' | 'connected_platform' | 'unknown';
    connection_id?: string;
  };
  /** Echo of the originating request's idempotency_key. Held only for
   * `adcp` origin; served solely to the principal that sent the request. */
  idempotency_key?: string;
  resource_revision?: number | string;
  changed_paths?: string[];
  repair: {
    task: string;
    available?: boolean;
    unavailable_reason?: string;
  };
  reason?: string;
  summary?: string;
}

interface StoredAccountChange {
  sequence: number;
  change: TrainingAccountChange;
  /** Principal that sent the originating request. Never serialized. */
  originPrincipal?: string;
}

/** Project a stored record for one reader: the idempotency_key echo reaches
 * only the principal that sent the originating request. */
function accountChangeForReader(entry: StoredAccountChange, readerPrincipal: string | undefined): TrainingAccountChange {
  const { idempotency_key: idempotencyKey, ...rest } = entry.change;
  if (
    idempotencyKey !== undefined
    && entry.change.origin.kind === 'adcp'
    && readerPrincipal !== undefined
    && entry.originPrincipal === principalScope(readerPrincipal)
  ) {
    return { ...rest, idempotency_key: idempotencyKey };
  }
  return rest;
}

interface AccountChangeCursor {
  principal: string;
  accountScopeId: string;
  visibilityEpoch: string;
  accountId: string;
  resourceTypes: string[];
  sequence: number;
}

export interface GovernanceAgentEntry {
  url: string;
  /** Outbound credentials are retained for seller-side execution checks but
   * are never projected back through sync_governance or list_accounts. */
  authentication: {
    schemes: string[];
    credentials: string;
  };
}

interface NotificationConfigInput {
  subscriber_id?: string;
  url?: string;
  event_types?: string[];
  authentication?: {
    schemes?: string[];
    credentials?: string;
  };
  active?: boolean;
  ext?: unknown;
}

export interface NotificationConfigState {
  subscriberId: string;
  url: string;
  eventTypes: string[];
  authentication?: {
    schemes: string[];
    credentials?: string;
  };
  active: boolean;
}

interface SyncGovernanceInput extends ToolArgs {
  accounts: SyncGovernanceAccountInput[];
}

interface SyncGovernanceAccountInput {
  account: AccountRef;
  /** 4.0 shape. */
  governance_agent?: GovernanceAgentInput;
  /** 3.x shape: one item. */
  governance_agents?: GovernanceAgentInput[];
}

interface GovernanceAgentInput {
  url: string;
  authentication: { schemes: string[]; credentials: string };
}

const GOVERNANCE_AGENT_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    url: { type: 'string', format: 'uri' },
    authentication: {
      type: 'object',
      properties: {
        schemes: { type: 'array', items: { type: 'string' } },
        credentials: { type: 'string' },
      },
      required: ['schemes', 'credentials'],
    },
  },
  required: ['url', 'authentication'],
};

function isGovernanceAgentInput(value: unknown): value is GovernanceAgentInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { url, authentication } = value as { url?: unknown; authentication?: unknown };
  if (typeof url !== 'string' || typeof authentication !== 'object' || authentication === null) return false;
  const { schemes, credentials } = authentication as { schemes?: unknown; credentials?: unknown };
  return Array.isArray(schemes)
    && schemes.every(scheme => typeof scheme === 'string')
    && typeof credentials === 'string';
}

/**
 * Request-shape errors for sync_governance, by served release. They reject the
 * whole request before any account is touched; per-account errors[] are for
 * valid-shape, business-rule failures. Messages never quote the request,
 * which carries credentials.
 */
function governanceAgentShapeError(
  accounts: SyncGovernanceAccountInput[],
  servedVersion: string | undefined,
): { code: string; message: string; field?: string } | undefined {
  if (servesGovernanceAgentArray(servedVersion)) {
    // 3.x: governance_agents has maxItems: 1 (#3015).
    const violations = accounts.filter(
      a => Array.isArray(a.governance_agents) && a.governance_agents.length !== 1,
    ).length;
    return violations === 0 ? undefined : {
      code: 'INVALID_REQUEST',
      message: `governance_agents must contain exactly 1 entry per account; ${violations} account(s) violated this constraint. An account binds to a single governance agent that owns the full lifecycle (purchase / modification / delivery phases). Specialist review composes inside the agent, not across multiple registrations.`,
    };
  }
  const index = accounts.findIndex(a => !isGovernanceAgentInput(a?.governance_agent));
  if (index < 0) return undefined;
  const sentOnlyArray = accounts[index]?.governance_agent === undefined
    && accounts[index]?.governance_agents !== undefined;
  return {
    code: 'INVALID_REQUEST',
    message: sentOnlyArray
      ? GOVERNANCE_AGENT_ARRAY_REMOVED_MESSAGE
      : 'governance_agent is required and must be one object with url and authentication { schemes, credentials }.',
    field: `accounts[${index}].governance_agent`,
  };
}

// ── Session state extension ──────────────────────────────────────

// Account state is stored alongside the existing session state using a
// module-level Map keyed by session key → account key → AccountState.
// This avoids modifying the shared SessionState interface.
const accountStore = new Map<string, Map<string, AccountState>>();
const accountChangeStore = new Map<string, StoredAccountChange[]>();
const accountChangeNextSequence = new Map<string, number>();
const accountChangeAvailableFrom = new Map<string, number>();
const accountChangeVisibilityEpochs = new Map<string, number>();
const ACCOUNT_CHANGE_CURSOR_SECRET = randomUUID();
const ACCOUNT_CHANGE_IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{16,255}$/;
const ACCOUNT_CHANGE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

function principalAccountChangeScope(principal: string | undefined, accountId: string): string {
  return `principal:${principalScope(principal)}:${accountId}`;
}

function accountChanges(accountScopeId: string): StoredAccountChange[] {
  const key = accountScopeId;
  let changes = accountChangeStore.get(key);
  if (!changes) {
    changes = [];
    accountChangeStore.set(key, changes);
    accountChangeNextSequence.set(key, 0);
    accountChangeAvailableFrom.set(key, Date.now());
  }
  return changes;
}

function pruneExpiredAccountChanges(accountScopeId: string, nowMs: number): void {
  const changes = accountChanges(accountScopeId);
  const cutoff = nowMs - ACCOUNT_CHANGE_RETENTION_MS;
  let expiredCount = 0;
  while (expiredCount < changes.length) {
    const recordedAt = Date.parse(changes[expiredCount].change.recorded_at);
    if (!Number.isFinite(recordedAt) || recordedAt >= cutoff) break;
    expiredCount += 1;
  }
  if (expiredCount > 0) changes.splice(0, expiredCount);
}

function accountChangeAvailableSince(accountScopeId: string, nowMs: number): string {
  const adoptedAt = accountChangeAvailableFrom.get(accountScopeId) ?? nowMs;
  return new Date(Math.max(adoptedAt, nowMs - ACCOUNT_CHANGE_RETENTION_MS)).toISOString();
}

export function recordAccountChange(
  principal: string | undefined,
  input: Omit<TrainingAccountChange, 'change_id' | 'recorded_at'> & {
    change_id?: string;
    recorded_at?: string;
  },
): TrainingAccountChange {
  const change: TrainingAccountChange = {
    change_id: input.change_id ?? `chg_${randomUUID()}`,
    recorded_at: input.recorded_at ?? new Date().toISOString(),
    ...(input.occurred_at && { occurred_at: input.occurred_at }),
    ...(input.batch_id && { batch_id: input.batch_id }),
    resource: {
      ...input.resource,
      ...(input.resource.parent_ids && { parent_ids: { ...input.resource.parent_ids } }),
    },
    action: input.action,
    origin: { ...input.origin },
    ...(input.origin.kind === 'adcp'
      && typeof input.idempotency_key === 'string'
      && ACCOUNT_CHANGE_IDEMPOTENCY_KEY.test(input.idempotency_key)
      && { idempotency_key: input.idempotency_key }),
    ...(input.resource_revision !== undefined && { resource_revision: input.resource_revision }),
    ...(input.changed_paths && { changed_paths: [...input.changed_paths] }),
    repair: {
      ...input.repair,
    },
    ...(input.reason && { reason: input.reason }),
    ...(input.summary && { summary: input.summary }),
  };
  const ownedAccount = findAccountByIdAcrossSessions(change.resource.account_id, principal);
  const accountScopeId = ownedAccount?.changeScopeId
    ?? (getComplianceAccounts().some(account => account.account_id === change.resource.account_id)
      ? `fixture:${change.resource.account_id}`
      : principalAccountChangeScope(principal, change.resource.account_id));
  const changes = accountChanges(accountScopeId);
  const sequence = (accountChangeNextSequence.get(accountScopeId) ?? 0) + 1;
  accountChangeNextSequence.set(accountScopeId, sequence);
  // Anonymous callers share one scope, so they cannot be told apart: never
  // match them as the originating principal.
  changes.push({ sequence, change, ...(principal && { originPrincipal: principalScope(principal) }) });
  return change;
}

function ensureExistingAccountChangeSeed(accountScopeId: string, principal: string | undefined, account: AccountWireShape): void {
  accountChanges(accountScopeId);
  // Seed only when the feed is first adopted for this fixture. An empty
  // retained array after pruning is not permission to fabricate new history.
  if ((accountChangeNextSequence.get(accountScopeId) ?? 0) > 0) return;
  recordAccountChange(principal, {
    resource: {
      type: 'account',
      account_id: account.account_id,
      resource_id: account.account_id,
    },
    action: 'updated',
    origin: {
      kind: 'connected_platform',
      connection_id: 'conn_shared_training_platform',
    },
    changed_paths: ['/status'],
    repair: {
      task: 'list_accounts',
    },
    summary: 'Existing shared training account observed from a connected platform.',
  });
}

function principalScope(principal: string | undefined): string {
  return principal && principal.length > 0 ? principal : 'anonymous';
}

function scopedStoreKey(sessionKey: string, principal: string | undefined): string {
  return `${principalScope(principal)}\u001F${sessionKey}`;
}

function getAccountMap(sessionKey: string, principal?: string): Map<string, AccountState> {
  const key = scopedStoreKey(sessionKey, principal);
  let map = accountStore.get(key);
  if (!map) {
    map = new Map();
    accountStore.set(key, map);
  }
  return map;
}

function accountKey(
  brand: { domain: string; brand_id?: string; countries?: string[] },
  operator: string,
  operatorUnit?: OperatorUnit,
  currency?: string,
  sandbox = false,
  timezone?: string,
): string {
  return accountScopeFromRef({
    brand: {
      domain: brand.domain,
      ...(brand.brand_id && { brand_id: brand.brand_id }),
      ...(brand.countries && { countries: brand.countries }),
    },
    operator,
    ...(operatorUnit && { operator_unit: operatorUnit }),
    ...(currency && { currency }),
    ...(timezone && { timezone }),
    sandbox,
  });
}

function findAccountByRef(accounts: Map<string, AccountState>, ref: AccountRef): AccountState | undefined {
  if (ref.account_id) {
    for (const [, acct] of accounts) {
      if (acct.accountId === ref.account_id) return acct;
    }
    return undefined;
  }
  if (ref.brand?.domain && ref.operator) {
    return accounts.get(accountKey(
      ref.brand,
      ref.operator,
      ref.operator_unit,
      ref.currency,
      ref.sandbox === true,
      ref.timezone,
    ));
  }
  return undefined;
}

function findAccountByIdAcrossSessions(accountId: string, principal?: string): AccountState | undefined {
  const prefix = `${principalScope(principal)}\u001F`;
  for (const [key, accounts] of accountStore) {
    if (!key.startsWith(prefix)) continue;
    for (const acct of accounts.values()) {
      if (acct.accountId === accountId) return acct;
    }
  }
  return undefined;
}

function reportingAccountRef(account: AccountState): AccountRef {
  return {
    brand: {
      domain: account.brand.domain,
      ...(account.brand.brand_id && { brand_id: account.brand.brand_id }),
      ...(account.brand.countries && { countries: [...account.brand.countries] }),
    },
    operator: account.operator,
    ...(account.operatorUnit && { operator_unit: structuredClone(account.operatorUnit) }),
    ...(account.currency && { currency: account.currency }),
    ...(account.timezone && { timezone: account.timezone }),
    sandbox: account.sandbox,
  };
}

function accountStateFromReportingBinding(
  binding: { accountId: string; account: AccountRef; accountState?: Record<string, unknown> },
  principal: string | undefined,
  now: string,
): AccountState | undefined {
  if (
    binding.accountState?.accountId === binding.accountId
    && typeof binding.accountState.operator === 'string'
    && binding.accountState.brand !== null
    && typeof binding.accountState.brand === 'object'
  ) {
    return structuredClone(binding.accountState) as unknown as AccountState;
  }
  const canonical = canonicalizeAccountRef(binding.account);
  if (canonical.kind !== 'natural') return undefined;
  return {
    changeScopeId: principalAccountChangeScope(principal, binding.accountId),
    accountId: binding.accountId,
    brand: structuredClone(canonical.brand),
    operator: canonical.operator,
    ...(canonical.operator_unit && { operatorUnit: structuredClone(canonical.operator_unit) }),
    ...(canonical.currency && { currency: canonical.currency }),
    ...(canonical.timezone && { timezone: canonical.timezone }),
    billing: 'operator',
    paymentTerms: 'net_30',
    status: canonical.sandbox ? 'active' : 'pending_approval',
    accountScope: 'operator_brand',
    sandbox: canonical.sandbox,
    rateCard: canonical.sandbox ? 'sandbox' : 'standard',
    ...(!canonical.sandbox && {
      creditLimit: { amount: 100000, currency: canonical.currency ?? 'USD' },
    }),
    governanceAgents: [],
    notificationConfigs: [],
    syncedAt: now,
  };
}

async function reportingMediaBuyCandidates(
  ctx: TrainingContext,
  account: AccountState,
): Promise<ReportingMediaBuyCandidate[]> {
  const session = await getSession(sessionKeyFromArgs(
    { account: reportingAccountRef(account) },
    ctx.mode,
    ctx.userId,
    ctx.moduleId,
    ctx.principal,
  ));
  const products = new Map(buildCatalog().map(entry => [entry.product.product_id, entry.product]));
  for (const [productId, product] of session.configuredProducts) products.set(productId, product);
  const live = [...session.mediaBuys.values()].map(mediaBuy => ({
    mediaBuyId: mediaBuy.mediaBuyId,
    startTime: mediaBuy.startTime,
    endTime: mediaBuy.canceledAt && mediaBuy.canceledAt < mediaBuy.endTime
      ? mediaBuy.canceledAt
      : mediaBuy.endTime,
    knownAt: mediaBuy.confirmedAt || mediaBuy.createdAt,
    effectiveAt: mediaBuy.updatedAt,
    packages: mediaBuy.packages.filter(pkg => !pkg.canceled).map(pkg => {
      const capabilities = products.get(pkg.productId)?.reporting_capabilities as {
        reporting_delivery_offering_ids?: string[];
      } | undefined;
      const acceptedOfferingIds = mediaBuy.reportingOfferingIdsByPackage?.[pkg.packageId]
        ?? capabilities?.reporting_delivery_offering_ids
        ?? [];
      return {
        packageId: pkg.packageId,
        offeringIds: [...acceptedOfferingIds],
      };
    }),
  }));
  // Accepted purchases are captured under the authenticated reporting account,
  // independently of legacy task-session partitions. Preserve those immutable
  // facts after a restart and when the live catalog/session has changed.
  const accepted = await reportingMediaBuyCandidatesForAccountDurably(ctx.principal, account.accountId);
  return [...new Map([...live, ...accepted].map(candidate => [candidate.mediaBuyId, candidate])).values()];
}

/** Resolve a principal-owned sandbox account id to its trusted brand domain. */
export function sandboxBrandDomainForAccountId(
  accountId: string,
  principal: string | undefined,
): string | undefined {
  const account = findAccountByIdAcrossSessions(accountId, principal);
  return account?.sandbox === true ? account.brand.domain.toLowerCase() : undefined;
}

/** Resolve a principal-owned account id to its natural identity regardless
 * of sandbox status. Callers that need the sandbox guarantee use
 * sandboxAccountRefForId; this variant lets read and mutation paths recognize
 * that an opaque id and a natural reference name the same synced account. */
export function accountRefForId(
  accountId: string,
  principal: string | undefined,
): AccountRef | undefined {
  const account = findAccountByIdAcrossSessions(accountId, principal);
  return account ? naturalAccountRef(account) : undefined;
}

function naturalAccountRef(account: AccountState): AccountRef {
  return {
    brand: {
      domain: account.brand.domain.toLowerCase(),
      ...(account.brand.brand_id && { brand_id: account.brand.brand_id }),
      ...(account.brand.countries && { countries: [...account.brand.countries] }),
    },
    operator: account.operator.toLowerCase(),
    ...(account.operatorUnit && { operator_unit: { ...account.operatorUnit } }),
    ...(account.currency && { currency: account.currency }),
    ...(account.timezone && { timezone: account.timezone }),
    ...(account.sandbox && { sandbox: true }),
  };
}

/**
 * Natural AccountRef for an account_id this principal provisioned through
 * sync_accounts or seed_account (or touched by id in sync_accounts settings
 * mode). The lookup is principal-scoped: another principal's id, or an id
 * this principal never saw, returns undefined and keeps its opaque partition.
 * Registered as the session-key alias for `{ account_id }` on routes that
 * declare account.stable_account_id.
 */
export function provisionedNaturalRefForAccountId(
  accountId: string,
  principal: string | undefined,
): AccountRef | undefined {
  return accountRefForId(accountId, principal);
}

setAccountIdAliasResolver(provisionedNaturalRefForAccountId);

/**
 * Public static credentials share one brand-owned sandbox partition for task
 * state (`registerSharedPublicBrandPartition`). A buyer read and a controller
 * write that name a sandbox account by account_id join that same partition,
 * so this is the one place the rule is applied to opaque ids. No-op for other
 * principals, non-sandbox accounts, and ids the principal does not own.
 */
export function registerSharedPublicBrandPartitionForAccountId<T extends object>(
  args: T,
  accountId: string,
  principal: string | undefined,
): T {
  if (!principal?.startsWith('static:')) return args;
  const domain = sandboxBrandDomainForAccountId(accountId, principal);
  return domain ? registerSharedPublicBrandPartition(args, domain) : args;
}

/**
 * Reload a provisioned account into the in-memory store from its durable
 * reporting binding, so an `{ account_id }` reference keeps resolving to the
 * account's natural partition after the process store is lost.
 */
export async function rehydrateAccountById(
  principal: string | undefined,
  accountId: string,
): Promise<void> {
  const local = findAccountByIdAcrossSessions(accountId, principal);
  if (local && !local.seedFixtureSessionKey) return;
  if (getComplianceAccounts().some(account => account.account_id === accountId)) return;
  let binding: Awaited<ReturnType<typeof resolveReportingAccountDurably>>;
  try {
    binding = await resolveReportingAccountDurably(principal, { account_id: accountId }, Boolean(local?.seedFixtureSessionKey));
  } catch (err) {
    // Fail closed. Without the binding the id would key its opaque partition:
    // a read would miss the account's state, and a write would be stranded
    // where later natural-partition reads never see it. A transient error lets
    // the buyer retry once the durable store recovers.
    logger.warn({ err, accountId }, 'Failed to rehydrate account by account_id');
    throw new AdcpError('SERVICE_UNAVAILABLE', {
      recovery: 'transient',
      message: 'Account state is temporarily unavailable. Retry the request.',
    });
  }
  if (!binding || binding.accountId !== accountId) {
    if (local?.seedFixtureSessionKey) evictSeededAccountViews(principal, new Set([accountId]));
    return;
  }
  const state = accountStateFromReportingBinding(binding, principal, new Date().toISOString());
  if (!state) return;
  if (state.seedFixtureSessionKey) evictSeededAccountViews(principal, new Set([accountId]));
  getAccountMap(sessionKeyFromArgs({ brand: state.brand }, 'open'), principal).set(accountKey(
    state.brand,
    state.operator,
    state.operatorUnit,
    state.currency,
    state.sandbox,
    state.timezone,
  ), state);
}

/** Resolve a principal-owned account id to its complete sandbox identity. */
export function sandboxAccountRefForId(
  accountId: string,
  principal: string | undefined,
): AccountRef | undefined {
  const account = findAccountByIdAcrossSessions(accountId, principal);
  if (!account?.sandbox) return undefined;
  return {
    brand: {
      domain: account.brand.domain.toLowerCase(),
      ...(account.brand.brand_id && { brand_id: account.brand.brand_id }),
      ...(account.brand.countries && { countries: [...account.brand.countries] }),
    },
    operator: account.operator.toLowerCase(),
    ...(account.operatorUnit && { operator_unit: { ...account.operatorUnit } }),
    ...(account.currency && { currency: account.currency }),
    ...(account.timezone && { timezone: account.timezone }),
    sandbox: true,
  };
}

function accountsForPrincipal(principal?: string): AccountState[] {
  const prefix = `${principalScope(principal)}\u001F`;
  const accounts = new Map<string, AccountState>();
  for (const [key, scopedAccounts] of accountStore) {
    if (!key.startsWith(prefix)) continue;
    for (const account of scopedAccounts.values()) accounts.set(account.accountId, account);
  }
  return [...accounts.values()];
}

function accountMapsForPrincipal(sessionKey: string, principal?: string): Map<string, AccountState>[] {
  const scopedKey = scopedStoreKey(sessionKey, principal);
  const maps: Map<string, AccountState>[] = [];
  const primary = accountStore.get(scopedKey);
  if (primary) maps.push(primary);

  const prefix = `${principalScope(principal)}\u001F`;
  for (const [key, scopedAccounts] of accountStore) {
    if (key === scopedKey || !key.startsWith(prefix)) continue;
    maps.push(scopedAccounts);
  }
  return maps;
}

function accountStateFromWire(wire: AccountWireShape, now: string): AccountState {
  return {
    changeScopeId: `fixture:${wire.account_id}`,
    accountId: wire.account_id,
    brand: wire.brand,
    operator: wire.operator,
    operatorUnit: wire.operator_unit,
    currency: wire.currency,
    timezone: wire.timezone,
    billing: wire.billing,
    paymentTerms: wire.payment_terms ?? 'net_30',
    status: wire.status,
    accountScope: wire.account_scope,
    sandbox: wire.sandbox === true,
    rateCard: wire.rate_card,
    creditLimit: wire.credit_limit,
    governanceAgents: [],
    notificationConfigs: [],
    notificationConfigsTouched: false,
    syncedAt: now,
  };
}

function findComplianceAccountById(accountId: string, now: string): AccountState | undefined {
  const fixture = getComplianceAccounts().find(account => account.account_id === accountId);
  return fixture ? accountStateFromWire(fixture, now) : undefined;
}

/** Simulate a process restart without erasing the authoritative binding store. */
export function clearProcessLocalAccountStore(): void {
  accountStore.clear();
  accountChangeStore.clear();
  accountChangeNextSequence.clear();
  accountChangeAvailableFrom.clear();
  accountChangeVisibilityEpochs.clear();
  clearSharedAccountResources();
}

function evictSeededAccountViews(principal: string | undefined, accountIds: Set<string>): void {
  const prefix = `${principalScope(principal)}\u001f`;
  for (const [scope, accounts] of accountStore) {
    if (!scope.startsWith(prefix)) continue;
    for (const [key, account] of accounts) {
      if (account.seedFixtureSessionKey && accountIds.has(account.accountId)) accounts.delete(key);
    }
  }
}

/** A complete durable inventory replaces every seeded alias, including IDs
 * retained with new state by another web, before local views are merged. */
function discardCachedSeededAccountViews(principal: string | undefined): void {
  evictSeededAccountViews(principal, new Set(accountsForPrincipal(principal)
    .filter(account => account.seedFixtureSessionKey)
    .map(account => account.accountId)));
}

/** Reset fixture-origin bindings, then the caller's process-local session view. */
export async function clearAccountStoreForSession(sessionKey: string, principal?: string): Promise<void> {
  const ids = await clearSeededReportingAccountsForSessionDurably(principal, sessionKey);
  evictSeededAccountViews(principal, new Set(ids));
  accountStore.delete(scopedStoreKey(sessionKey, principal));
}

/** Exported for isolated tests/manual storyboards — clear all account state. */
export function clearAccountStore(): void {
  clearProcessLocalAccountStore();
  clearInMemoryGovernanceBindings();
  clearReportingReliabilityStore();
}

interface AccountWireShape {
  account_id: string;
  name: string;
  advertiser: string;
  // brand-ref.json defines this object; it carries domain + optional brand_id/countries
  // only — `name` is not in the schema and additionalProperties is false.
  brand: { domain: string; brand_id?: string; countries?: string[] };
  operator: string;
  operator_unit?: OperatorUnit;
  currency?: string;
  timezone?: string;
  billing: string;
  account_scope: string;
  status: string;
  payment_terms?: string;
  rate_card?: string;
  credit_limit?: { amount: number; currency: string };
  sandbox?: true;
  billing_entity?: Record<string, unknown>;
  notification_configs?: Array<Record<string, unknown>>;
  reporting_delivery_configs?: Array<Record<string, unknown>>;
  revision?: number;
  authorization?: Record<string, unknown>;
}

function accountStateToWire(account: AccountState): AccountWireShape {
  const advertiser = account.brand.name ?? account.brand.domain;
  const displayName = account.brand.domain === account.operator
    ? account.operatorUnit?.name ? `${advertiser} — ${account.operatorUnit.name}` : advertiser
    : `${advertiser} c/o ${account.operatorUnit?.name ?? account.operator}`;
  // brand-ref.json forbids `name` on the wire (additionalProperties: false),
  // so emit only the schema-declared fields. AccountState.brand.name is an
  // operational hint we use to derive `name`/`advertiser` above; it never
  // reaches the buyer.
  const wireBrand: { domain: string; brand_id?: string; countries?: string[] } = { domain: account.brand.domain };
  if (account.brand.brand_id !== undefined) wireBrand.brand_id = account.brand.brand_id;
  const countries = account.attributeOverrides?.countries ?? account.brand.countries;
  if (countries !== undefined) wireBrand.countries = [...countries];
  const timezone = account.attributeOverrides?.timezone ?? account.timezone;
  const wire: AccountWireShape = {
    account_id: account.accountId,
    name: displayName,
    advertiser,
    brand: wireBrand,
    operator: account.operator,
    ...(account.operatorUnit && { operator_unit: { ...account.operatorUnit } }),
    ...(account.currency && { currency: account.currency }),
    ...(timezone && { timezone }),
    billing: account.billing,
    account_scope: account.accountScope,
    status: account.status,
    payment_terms: account.paymentTerms,
  };
  if (account.billingEntity) {
    // Bank details are write-only.
    const { bank: _bank, ...billingEntity } = account.billingEntity as Record<string, unknown>;
    wire.billing_entity = billingEntity;
  }
  if (account.rateCard) wire.rate_card = account.rateCard;
  if (account.creditLimit) wire.credit_limit = account.creditLimit;
  if (account.sandbox) wire.sandbox = true;
  if (account.notificationConfigs.length > 0 || account.notificationConfigsTouched) {
    wire.notification_configs = sanitizeNotificationConfigs(account.notificationConfigs);
  }
  return wire;
}

export const ACCOUNT_ANCHORED_NOTIFICATION_TYPE_VALUES = [
  'creative.status_changed',
  'creative.purged',
  'creative.staged_update_changed',
  'account.change_recorded',
  'product.created',
  'product.updated',
  'product.priced',
  'product.removed',
  'signal.created',
  'signal.updated',
  'signal.priced',
  'signal.removed',
  'wholesale_feed.bulk_change',
] as const;

export type AccountAnchoredNotificationType = typeof ACCOUNT_ANCHORED_NOTIFICATION_TYPE_VALUES[number];

const ACCOUNT_ANCHORED_NOTIFICATION_TYPES = new Set<string>(ACCOUNT_ANCHORED_NOTIFICATION_TYPE_VALUES);

function sanitizeNotificationConfigs(configs: NotificationConfigState[]): Array<Record<string, unknown>> {
  return configs.map(config => ({
    subscriber_id: config.subscriberId,
    url: config.url,
    event_types: [...config.eventTypes],
    ...(config.authentication?.schemes?.length
      ? { authentication: { schemes: [...config.authentication.schemes] } }
      : {}),
    active: config.active,
  }));
}

function validationFailure(
  input: SyncAccountInput,
  field: string,
  message: string,
  code = 'VALIDATION_ERROR',
): Record<string, unknown> {
  return {
    ...(input.account
      ? { account: input.account }
      : {
          brand: input.brand,
          operator: input.operator,
          ...(input.operator_unit && { operator_unit: input.operator_unit }),
          ...(input.currency && { currency: input.currency }),
        }),
    action: 'failed',
    status: 'rejected',
    errors: [{ code, field, message }],
  };
}

/**
 * A configuration that names a reserved-but-unimplemented capability is a
 * well-formed request for something this seller does not offer, so it answers
 * UNSUPPORTED_FEATURE rather than VALIDATION_ERROR.
 */
function reportingConfigurationsAreValid(
  input: SyncAccountInput,
): { message: string; code: string } | undefined {
  if (input.reporting_delivery_configs === undefined) return undefined;
  if (!Array.isArray(input.reporting_delivery_configs)) {
    return { message: 'reporting_delivery_configs must be an array', code: 'VALIDATION_ERROR' };
  }
  try {
    validateReportingConfigurations(input.reporting_delivery_configs);
  } catch (error) {
    return {
      message: error instanceof Error ? error.message : 'reporting_delivery_configs is invalid',
      code: error instanceof UnsupportedReportingFeatureError ? error.code : 'VALIDATION_ERROR',
    };
  }
  return undefined;
}

function durableAccountIdentityError(ctx: TrainingContext): { errors: Array<{ code: string; message: string; recovery: string }> } | null {
  if (ctx.mode === 'open' && ctx.principal === 'static:public:shared') {
    return {
      errors: [{
        code: 'AUTH_REQUIRED',
        message: 'Durable account tools require a caller-unique credential; the published public test token is shared.',
        recovery: 'correctable',
      }],
    };
  }
  return null;
}

async function normalizeNotificationConfigs(
  input: SyncAccountInput,
  options: {
    accountId: string;
    existing: NotificationConfigState[];
    dryRun: boolean;
    proofDeadlineMs: number;
    /** Collection card events (experimental, 3.3) are registrable only on
     * the 3.3 wire, where the seller declares them. */
    servedAdcpVersion?: string;
  },
): Promise<NotificationConfigState[] | { error: Record<string, unknown> } | undefined> {
  if (input.notification_configs === undefined) return undefined;
  if (!Array.isArray(input.notification_configs)) {
    return { error: validationFailure(input, 'notification_configs', 'notification_configs must be an array') };
  }
  if (input.notification_configs.length > 16) {
    return { error: validationFailure(input, 'notification_configs', 'notification_configs must contain at most 16 entries') };
  }

  const seen = new Set<string>();
  const out: NotificationConfigState[] = [];
  for (let i = 0; i < input.notification_configs.length; i++) {
    const config = input.notification_configs[i];
    const field = `notification_configs[${i}]`;
    if (!config || typeof config !== 'object') {
      return { error: validationFailure(input, field, 'notification config must be an object') };
    }
    if (!config.subscriber_id) {
      return { error: validationFailure(input, `${field}.subscriber_id`, 'subscriber_id is required') };
    }
    if (seen.has(config.subscriber_id)) {
      return { error: validationFailure(input, `${field}.subscriber_id`, 'subscriber_id must be unique within an account') };
    }
    seen.add(config.subscriber_id);
    if (!config.url) {
      return { error: validationFailure(input, `${field}.url`, 'url is required') };
    }
    let parsed: URL;
    try {
      parsed = new URL(config.url);
    } catch {
      return { error: validationFailure(input, `${field}.url`, 'url must be a valid URL') };
    }
    const isLocalWebhook = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(isWebhookTestOrDevelopment(process.env.NODE_ENV) && isLocalWebhook)) {
      return { error: validationFailure(input, `${field}.url`, 'url must use HTTPS') };
    }
    if (parsed.username || parsed.password) {
      return { error: validationFailure(input, `${field}.url`, 'url must not include userinfo credentials') };
    }
    const isDocumentationHost = parsed.hostname === 'example.com' || parsed.hostname.endsWith('.example.com');
    if (parsed.protocol === 'https:' && !isDocumentationHost) {
      try {
        await assertPublicTarget(parsed);
      } catch (err) {
        const reason = err instanceof SsrfRefusedError ? err.reason : 'localhost or private network target';
        return { error: validationFailure(input, `${field}.url`, `url rejected by SSRF guard: ${reason}`) };
      }
    }
    if (!Array.isArray(config.event_types) || config.event_types.length === 0) {
      return { error: validationFailure(input, `${field}.event_types`, 'event_types must contain at least one notification type') };
    }
    const seenEventTypes = new Set<string>();
    for (let j = 0; j < config.event_types.length; j += 1) {
      const eventType = config.event_types[j];
      if (seenEventTypes.has(eventType)) {
        return { error: validationFailure(input, `${field}.event_types[${j}]`, 'event_types must be unique within a subscriber') };
      }
      seenEventTypes.add(eventType);
    }
    const invalidIndex = config.event_types.findIndex(t => !ACCOUNT_ANCHORED_NOTIFICATION_TYPES.has(t)
      && !(isCollectionCardEventType(t) && supportsCollections33(options.servedAdcpVersion)));
    if (invalidIndex !== -1) {
      return {
        error: validationFailure(
          input,
          `${field}.event_types[${invalidIndex}]`,
          `${config.event_types[invalidIndex]} is not valid on account-level notification_configs[]`,
        ),
      };
    }
    if (config.authentication?.schemes?.length && !config.authentication.credentials) {
      return { error: validationFailure(input, `${field}.authentication.credentials`, 'authentication.credentials is required when authentication.schemes is present') };
    }
    if (config.authentication?.schemes?.length) {
      const supportedSchemes = ['Bearer', 'HMAC-SHA256'];
      if (config.authentication.schemes.length !== 1 || !supportedSchemes.includes(config.authentication.schemes[0])) {
        return { error: validationFailure(input, `${field}.authentication.schemes`, 'authentication.schemes must contain exactly one supported legacy scheme') };
      }
      if (typeof config.authentication.credentials !== 'string' || config.authentication.credentials.length < 32) {
        return { error: validationFailure(input, `${field}.authentication.credentials`, 'authentication.credentials must be at least 32 characters') };
      }
    }

    const normalizedConfig: NotificationConfigState = {
      subscriberId: config.subscriber_id,
      url: normalizeAccountWebhookUrl(config.url),
      // Preserve caller order in the persisted/echoed representation. Proof
      // tuple construction canonicalizes independently, so ordering does not
      // weaken substitution resistance.
      eventTypes: [...config.event_types],
      authentication: config.authentication?.schemes?.length
        ? {
            schemes: [...config.authentication.schemes],
            credentials: config.authentication.credentials,
          }
        : undefined,
      active: config.active !== false,
    };

    if (normalizedConfig.active && !options.dryRun) {
      const challengeConfig = {
        accountId: options.accountId,
        subscriberId: normalizedConfig.subscriberId,
        url: normalizedConfig.url,
        eventTypes: normalizedConfig.eventTypes,
        authentication: normalizedConfig.authentication,
      };
      const existing = options.existing.find(
        candidate => candidate.subscriberId === normalizedConfig.subscriberId,
      );
      const canReuseProof = existing?.active === true
        && accountWebhookProofTuple(options.accountId, challengeConfig)
          === accountWebhookProofTuple(options.accountId, {
            accountId: options.accountId,
            subscriberId: existing.subscriberId,
            url: existing.url,
            eventTypes: existing.eventTypes,
            authentication: existing.authentication,
          });
      if (!canReuseProof) {
        const remainingMs = options.proofDeadlineMs - Date.now();
        const proof = remainingMs > 0
          ? await proveAccountWebhookControl(challengeConfig, { timeoutMs: remainingMs })
          : { ok: false as const };
        if (!proof.ok) {
          return {
            error: validationFailure(
              input,
              `${field}.url`,
              'webhook endpoint proof of control failed',
            ),
          };
        }
        normalizedConfig.url = proof.normalizedUrl;
      }
    }

    out.push(normalizedConfig);
  }
  return out;
}

export interface AccountNotificationSubscriber {
  accountId: string;
  subscriberId: string;
  url: string;
  eventTypes: string[];
  authentication?: NotificationConfigState['authentication'];
}

export function getAccountNotificationSubscribers(
  sessionKey: string,
  notificationType: AccountAnchoredNotificationType,
  principal?: string,
  accountId?: string,
  accountRef?: AccountRef,
): AccountNotificationSubscriber[] {
  const accountMaps = accountMapsForPrincipal(sessionKey, principal);
  if (accountMaps.length === 0) return [];
  const canUseNaturalKey = Boolean(accountRef?.brand?.domain && accountRef.operator);
  const totalAccounts = accountMaps.reduce((count, accounts) => count + accounts.size, 0);
  if (!accountId && !canUseNaturalKey && totalAccounts !== 1) return [];
  const out: AccountNotificationSubscriber[] = [];
  const seen = new Set<string>();
  for (const accounts of accountMaps) {
    for (const account of accounts.values()) {
      if (accountId && account.accountId !== accountId) continue;
      if (
        !accountId
        && canUseNaturalKey
        && accountKey(
          accountRef!.brand!,
          accountRef!.operator!,
          accountRef!.operator_unit,
          accountRef!.currency,
          accountRef!.sandbox === true,
          accountRef!.timezone,
        ) !== accountKey(
          account.brand,
          account.operator,
          account.operatorUnit,
          account.currency,
          account.sandbox,
          account.timezone,
        )
      ) continue;
      for (const config of account.notificationConfigs) {
        if (!config.active || !config.eventTypes.includes(notificationType)) continue;
        const subscriberKey = `${account.accountId}\u001F${config.subscriberId}\u001F${notificationType}`;
        if (seen.has(subscriberKey)) continue;
        seen.add(subscriberKey);
        out.push({
          accountId: account.accountId,
          subscriberId: config.subscriberId,
          url: config.url,
          eventTypes: [...config.eventTypes],
          authentication: config.authentication,
        });
      }
    }
  }
  return out;
}

/**
 * Every active subscriber to `notificationType` on any account the principal
 * holds, across its session partitions. For seller-wide changes the
 * principal can see on every account, such as its collection cards.
 */
export function getPrincipalNotificationSubscribers(
  principal: string | undefined,
  notificationType: string,
): AccountNotificationSubscriber[] {
  const prefix = `${principalScope(principal)}\u001F`;
  const out: AccountNotificationSubscriber[] = [];
  const seen = new Set<string>();
  for (const [storeKey, accounts] of accountStore) {
    if (!storeKey.startsWith(prefix)) continue;
    for (const account of accounts.values()) {
      for (const config of account.notificationConfigs) {
        if (!config.active || !config.eventTypes.includes(notificationType)) continue;
        const subscriberKey = `${account.accountId}\u001F${config.subscriberId}`;
        if (seen.has(subscriberKey)) continue;
        seen.add(subscriberKey);
        out.push({
          accountId: account.accountId,
          subscriberId: config.subscriberId,
          url: config.url,
          eventTypes: [...config.eventTypes],
          authentication: config.authentication,
        });
      }
    }
  }
  return out;
}

/**
 * Server-internal fan-out for account business changes. Unlike the
 * request-principal helper above, this enumerates every independently proven
 * subscriber on the shared account so a mutation by one principal wakes the
 * others. Callers cannot invoke this enumeration through a protocol task.
 */
export function getAccountChangeSubscribersAcrossPrincipals(
  accountScopeId: string,
): AccountNotificationSubscriber[] {
  const out: AccountNotificationSubscriber[] = [];
  const seen = new Set<string>();
  for (const [storeKey, accounts] of accountStore) {
    for (const account of accounts.values()) {
      // The stored scope is the seller-issued access grant. A matching wire
      // account_id alone never authorizes cross-principal fan-out.
      if (account.changeScopeId !== accountScopeId) continue;
      for (const config of account.notificationConfigs) {
        if (!config.active || !config.eventTypes.includes('account.change_recorded')) continue;
        const subscriberKey = `${storeKey}\u001F${config.subscriberId}`;
        if (seen.has(subscriberKey)) continue;
        seen.add(subscriberKey);
        out.push({
          accountId: account.accountId,
          subscriberId: config.subscriberId,
          url: config.url,
          eventTypes: [...config.eventTypes],
          authentication: config.authentication,
        });
      }
    }
  }
  return out;
}

function accountChangeWebhookAuthentication(
  auth: NotificationConfigState['authentication'] | undefined,
): WebhookAuthentication | undefined {
  if (!auth?.credentials) return undefined;
  const schemes = auth.schemes.map(scheme => scheme.toLowerCase().replace(/-/g, '_'));
  if (schemes.includes('bearer')) return { type: 'bearer', token: auth.credentials };
  if (schemes.includes('hmac_sha256')) return { type: 'hmac_sha256', secret: auth.credentials };
  return undefined;
}

export async function emitAccountChangeRecordedWebhook(
  principal: string | undefined,
  change: TrainingAccountChange,
): Promise<void> {
  const ownedAccount = findAccountByIdAcrossSessions(change.resource.account_id, principal);
  const accountScopeId = ownedAccount?.changeScopeId
    ?? (getComplianceAccounts().some(account => account.account_id === change.resource.account_id)
      ? `fixture:${change.resource.account_id}`
      : principalAccountChangeScope(principal, change.resource.account_id));
  const subscribers = getAccountChangeSubscribersAcrossPrincipals(accountScopeId);
  await Promise.allSettled(subscribers.map(async subscriber => {
    const idempotencyKey = randomUUID();
    const payload: Record<string, unknown> = {
      idempotency_key: idempotencyKey,
      notification_id: change.change_id,
      notification_type: 'account.change_recorded',
      fired_at: new Date().toISOString(),
      subscriber_id: subscriber.subscriberId,
      account_id: change.resource.account_id,
      change_id: change.change_id,
      recorded_at: change.recorded_at,
      resource: {
        type: change.resource.type,
        resource_id: change.resource.resource_id,
        ...(change.resource.parent_ids && { parent_ids: change.resource.parent_ids }),
      },
      action: change.action,
    };
    await emitAccountNotificationWebhook({
      url: subscriber.url,
      payload,
      operationId: `${subscriber.accountId}:${subscriber.subscriberId}:${change.change_id}:${idempotencyKey}`,
      notificationType: 'account.change_recorded',
      authentication: accountChangeWebhookAuthentication(subscriber.authentication),
    });
  }));
}

export function resolveAccountIdForRef(
  sessionKey: string,
  principal: string | undefined,
  ref: AccountRef | undefined,
): string | undefined {
  if (!ref) return undefined;
  for (const accounts of accountMapsForPrincipal(sessionKey, principal)) {
    const account = findAccountByRef(accounts, ref);
    if (account) return account.accountId;
  }
  return ref.account_id
    ? findAccountByIdAcrossSessions(ref.account_id, principal)?.accountId
      ?? getComplianceAccounts().find(account => account.account_id === ref.account_id)?.account_id
    : undefined;
}

/**
 * Whether this principal has provisioned the complete buyer-declared natural
 * key: synced through `sync_accounts` (failed rows are never stored), seeded
 * through `comply_test_controller` `seed_account` (which storyboard
 * `fixtures.accounts` use), restored from a durable reporting binding, or one
 * of the shared compliance fixture accounts `list_accounts` already exposes.
 * Matching is on the canonical account scope, so brand domain, brand_id,
 * countries, operator, operator_unit.id, currency, timezone, and sandbox must
 * all agree. See docs/accounts/overview.mdx "Account references before
 * provisioning".
 */
export async function isNaturalAccountRefProvisioned(
  principal: string | undefined,
  ref: AccountRef,
): Promise<boolean> {
  const scope = accountScopeFromRef(ref);
  const sameScope = (
    brand: { domain: string; brand_id?: string; countries?: string[] },
    operator: string,
    operatorUnit: OperatorUnit | undefined,
    currency: string | undefined,
    sandbox: boolean,
    timezone: string | undefined,
  ): boolean => {
    try {
      return accountKey(brand, operator, operatorUnit, currency, sandbox, timezone) === scope;
    } catch {
      return false;
    }
  };
  for (const account of accountsForPrincipal(principal)) {
    if (sameScope(
      account.brand,
      account.operator,
      account.operatorUnit,
      account.currency,
      account.sandbox,
      account.timezone,
    )) {
      if (!account.seedFixtureSessionKey) return true;
      const binding = await resolveReportingAccountDurably(principal, ref, true);
      if (binding?.accountId !== account.accountId) evictSeededAccountViews(principal, new Set([account.accountId]));
      return binding !== undefined;
    }
  }
  for (const fixture of getComplianceAccounts()) {
    if (sameScope(
      fixture.brand,
      fixture.operator,
      fixture.operator_unit,
      fixture.currency,
      fixture.sandbox === true,
      fixture.timezone,
    )) return true;
  }
  return (await resolveReportingAccountDurably(principal, ref)) !== undefined;
}

/** Resolve the immutable currency of a currency-bound advertiser account. */
export function resolveAccountCurrencyForRef(
  sessionKey: string,
  principal: string | undefined,
  ref: AccountRef | undefined,
): string | undefined {
  if (!ref) return undefined;
  if (ref.currency) return ref.currency;
  for (const accounts of accountMapsForPrincipal(sessionKey, principal)) {
    const account = findAccountByRef(accounts, ref);
    if (account) return account.currency;
  }
  return ref.account_id
    ? findAccountByIdAcrossSessions(ref.account_id, principal)?.currency
    : undefined;
}

function governanceBindingAgents(binding: GovernanceBindingRecord | null): GovernanceAgentEntry[] {
  return binding?.agents.map(agent => structuredClone(agent)) ?? [];
}

export async function resolveGovernanceAgentsForAccount(
  _sessionKey: string,
  principal: string | undefined,
  ref: AccountRef | undefined,
): Promise<GovernanceAgentEntry[]> {
  if (!ref) return [];
  const scopedPrincipal = principalScope(principal);
  try {
    const store = governanceBindingStore();
    // Controller-seeded legacy buys can carry a dual identity. account_id is
    // seller-issued and remains the strongest unambiguous alias in that shape.
    if (typeof ref.account_id === 'string' && ref.account_id.length > 0) {
      return governanceBindingAgents(await store.getByAccountId(scopedPrincipal, ref.account_id));
    }

    let canonical;
    try {
      canonical = canonicalizeAccountRef(ref);
    } catch {
      // A few legacy fixtures retain only brand identity. Resolve that alias
      // only when it identifies exactly one authoritative binding. Multiple
      // matches are ambiguous and fail closed. Zero matches means there is no
      // authoritative governed state to recover; ordinary ungoverned legacy
      // buys must remain operable in a fresh worker.
      const brandDomain = ref.brand?.domain?.toLowerCase();
      if (!brandDomain) throw new Error(SESSION_STORE_UNAVAILABLE_MESSAGE);
      const matches = await store.findByBrandDomain(scopedPrincipal, brandDomain, 2);
      if (matches.length === 0) return [];
      if (matches.length !== 1) throw new Error(SESSION_STORE_UNAVAILABLE_MESSAGE);
      return governanceBindingAgents(matches[0]);
    }
    if (canonical.kind === 'account_id') {
      return governanceBindingAgents(await store.getByAccountId(scopedPrincipal, canonical.account_id));
    }
    return governanceBindingAgents(await store.getByAccountScope(
      scopedPrincipal,
      accountScopeFromRef(ref),
    ));
  } catch (error) {
    if (error instanceof Error && error.message === SESSION_STORE_UNAVAILABLE_MESSAGE) throw error;
    throw new Error(SESSION_STORE_UNAVAILABLE_MESSAGE, { cause: error });
  }
}

/** Resolve the seller's principal-scoped account record to the buyer identity
 * used for brand.json governance-authority verification. Never trust the
 * request's inline brand when an account record is available. */
export function resolveAccountBrandForRef(
  sessionKey: string,
  principal: string | undefined,
  ref: AccountRef | undefined,
): { domain: string; brand_id?: string; countries?: string[] } | undefined {
  if (!ref) return undefined;
  for (const accounts of accountMapsForPrincipal(sessionKey, principal)) {
    const account = findAccountByRef(accounts, ref);
    if (account) return structuredClone(account.brand);
  }
  if (ref.account_id) {
    const account = findAccountByIdAcrossSessions(ref.account_id, principal);
    if (account) return structuredClone(account.brand);
  }
  return undefined;
}

class SeedAccountConflictError extends Error {}

export async function seedAccountFixture(
  args: ToolArgs,
  ctx: TrainingContext,
): Promise<{ success: boolean; message?: string; error?: string; error_detail?: string }> {
  const identityError = durableAccountIdentityError(ctx);
  if (identityError) {
    return {
      success: false,
      error: identityError.errors[0]?.code ?? 'AUTH_REQUIRED',
      error_detail: identityError.errors[0]?.message ?? 'Durable account tools require caller identity',
    };
  }

  const params = ((args as Record<string, unknown>).params ?? {}) as Record<string, unknown>;
  const accountId = params.account_id;
  if (typeof accountId !== 'string' || accountId.length === 0) {
    return { success: false, error: 'INVALID_PARAMS', error_detail: 'params.account_id is required for seed_account' };
  }
  if (getComplianceAccounts().some(account => account.account_id === accountId)) {
    return {
      success: false,
      error: 'INVALID_PARAMS',
      error_detail: `account_id "${accountId}" is a built-in compliance fixture and cannot be seeded`,
    };
  }

  const fixture = (params.fixture ?? {}) as Record<string, unknown>;
  const brand = fixture.brand as { domain?: string; brand_id?: string; countries?: string[]; name?: string } | undefined;
  const operator = fixture.operator;
  const operatorUnit = fixture.operator_unit && typeof fixture.operator_unit === 'object'
    ? fixture.operator_unit as unknown as OperatorUnit
    : undefined;
  const currency = typeof fixture.currency === 'string' ? fixture.currency : undefined;
  const timezone = typeof fixture.timezone === 'string' ? fixture.timezone : undefined;
  if (!brand?.domain) {
    return { success: false, error: 'INVALID_PARAMS', error_detail: 'params.fixture.brand.domain is required for seed_account' };
  }
  if (typeof operator !== 'string' || operator.length === 0) {
    return { success: false, error: 'INVALID_PARAMS', error_detail: 'params.fixture.operator is required for seed_account' };
  }

  const billing = typeof fixture.billing === 'string' ? fixture.billing : 'operator';
  const status = typeof fixture.status === 'string' ? fixture.status : 'active';
  const now = new Date().toISOString();
  const sessionKey = sessionKeyFromArgs({}, ctx.mode, ctx.userId, ctx.moduleId);
  const accounts = getAccountMap(sessionKey, ctx.principal);
  const sandbox = fixture.sandbox !== false;
  const key = accountKey(
    brand as { domain: string; brand_id?: string; countries?: string[] },
    operator,
    operatorUnit,
    currency,
    sandbox,
    timezone,
  );
  const existing = accounts.get(key)
    ?? findAccountByIdAcrossSessions(accountId, ctx.principal);

  let state: AccountState = {
    seedFixtureSessionKey: sessionKey,
    changeScopeId: principalAccountChangeScope(ctx.principal, accountId),
    accountId,
    brand: brand as { domain: string; brand_id?: string; countries?: string[]; name?: string },
    operator,
    operatorUnit,
    currency,
    timezone,
    billing,
    paymentTerms: typeof fixture.payment_terms === 'string' ? fixture.payment_terms : 'net_30',
    status,
    accountScope: typeof fixture.account_scope === 'string' ? fixture.account_scope : 'operator_brand',
    sandbox,
    rateCard: typeof fixture.rate_card === 'string' ? fixture.rate_card : 'sandbox',
    creditLimit: undefined,
    governanceAgents: [],
    notificationConfigs: [],
    notificationConfigsTouched: false,
    syncedAt: now,
  };

  const fixtureWire = JSON.stringify(accountStateToWire(state));
  let replayed = false;
  const preserveMatchingState = (prior: AccountState): Record<string, unknown> => {
    if (accountScopeFromRef(reportingAccountRef(prior)) !== key
      || JSON.stringify(accountStateToWire(prior)) !== fixtureWire) {
      throw new SeedAccountConflictError();
    }
    replayed = true;
    // Preserve revision, governance and other non-fixture settings on replay.
    state = structuredClone(prior);
    return state as unknown as Record<string, unknown>;
  };
  try {
    await bindReportingAccountDurably(ctx.principal, accountId, reportingAccountRef(state), binding => {
      if (binding) {
        if (binding.accountId !== accountId || accountScopeFromRef(binding.account) !== key || !binding.accountState) {
          throw new SeedAccountConflictError();
        }
        return preserveMatchingState(binding.accountState as unknown as AccountState);
      }
      // A missing locked row can be a reset from another web process. Its
      // tagged local copy is not authority to reject or resurrect that fixture.
      if (existing && !existing.seedFixtureSessionKey) return preserveMatchingState(existing);
      return state as unknown as Record<string, unknown>;
    }, sessionKey);
  } catch (error) {
    const scopeConflict = error !== null && typeof error === 'object'
      && 'code' in error && error.code === '23505'
      && 'constraint' in error && error.constraint === 'training_reporting_ledgers_principal_scope_unique';
    if (error instanceof SeedAccountConflictError || scopeConflict) {
      return {
        success: false,
        error: 'INVALID_STATE',
        error_detail: `account_id "${accountId}" was already seeded with a different fixture - seed_account is idempotent`,
      };
    }
    throw error;
  }

  evictSeededAccountViews(ctx.principal, new Set([accountId]));
  getAccountMap(sessionKey, ctx.principal).set(key, state);
  return { success: true, message: replayed
    ? `account_id "${accountId}" already seeded with the same fixture`
    : `Account "${accountId}" seeded` };
}

// Compliance fixture pool — used when the session has no synced accounts, so
// storyboards that rely on stable account IDs work without prior sync_accounts.
function getComplianceAccounts(): AccountWireShape[] {
  return [
    {
      account_id: 'acc_luma_shared',
      name: 'Luma Outdoor — shared connected-platform sandbox',
      advertiser: 'Luma Outdoor',
      brand: { domain: 'luma-outdoor.example' },
      operator: 'pinnacle-agency.example',
      billing: 'operator',
      account_scope: 'operator_brand',
      status: 'active',
      sandbox: true,
    },
    {
      account_id: 'acc_pagination_integrity_1',
      name: 'Acme Outdoor c/o Pinnacle',
      advertiser: 'Acme Outdoor',
      brand: { domain: 'acmeoutdoor.example', brand_id: 'acme_outdoor' },
      operator: 'pinnacle-agency.example',
      billing: 'operator',
      account_scope: 'operator_brand',
      status: 'active',
      sandbox: true,
    },
    {
      account_id: 'acc_pagination_integrity_2',
      name: 'Acme Outdoor Trail c/o Trailhead',
      advertiser: 'Acme Outdoor',
      brand: { domain: 'acmeoutdoor.example', brand_id: 'acme_outdoor' },
      operator: 'trailhead-agency.example',
      billing: 'operator',
      account_scope: 'operator_brand',
      status: 'active',
      sandbox: true,
    },
    {
      account_id: 'acc_pagination_integrity_3',
      name: 'Acme Outdoor Direct',
      advertiser: 'Acme Outdoor',
      brand: { domain: 'acmeoutdoor.example', brand_id: 'acme_outdoor' },
      operator: 'acmeoutdoor.example',
      billing: 'operator',
      account_scope: 'brand',
      status: 'active',
      sandbox: true,
    },
  ];
}

// ── Tool definitions ─────────────────────────────────────────────

export const ACCOUNT_REF_SCHEMA = {
  type: 'object',
  oneOf: [
    {
      properties: { account_id: { type: 'string' } },
      required: ['account_id'],
      additionalProperties: false,
    },
    {
      properties: {
        brand: {
          type: 'object',
          properties: {
            domain: { type: 'string' },
            brand_id: { type: 'string' },
            countries: {
              type: 'array',
              items: { type: 'string', pattern: '^[A-Z]{2}$' },
              minItems: 1,
              uniqueItems: true,
            },
          },
          required: ['domain'],
          additionalProperties: false,
        },
        operator: { type: 'string' },
        operator_unit: {
          type: 'object',
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[A-Za-z0-9][A-Za-z0-9._:/-]*$' },
            name: { type: 'string', minLength: 1, maxLength: 200 },
          },
          required: ['id'],
          additionalProperties: false,
        },
        currency: { type: 'string', pattern: '^[A-Z]{3}$' },
        timezone: { type: 'string', minLength: 1 },
        sandbox: { type: 'boolean' },
      },
      required: ['brand', 'operator'],
      additionalProperties: false,
    },
  ],
};

export const ACCOUNT_TOOLS = [
  {
    name: 'list_accounts',
    description: 'List accounts accessible to the authenticated agent. Supports status and sandbox filtering with cursor-based pagination.',
    annotations: { readOnlyHint: true, idempotentHint: true },
    execution: { taskSupport: 'forbidden' as const },
    inputSchema: {
      type: 'object' as const,
      properties: {
        status: {
          type: 'string',
          enum: ['active', 'pending_approval', 'rejected', 'payment_required', 'suspended', 'closed'],
          description: 'Filter accounts by status. Omit to return accounts in all statuses.',
        },
        account: {
          ...ACCOUNT_REF_SCHEMA,
          description: 'Optional exact account filter. Use account_id or a brand/operator natural key to return one matching account visible to the caller.',
        },
        sandbox: {
          type: 'boolean',
          description: 'Filter by sandbox status. Omit to return all accounts.',
        },
        pagination: {
          type: 'object',
          properties: {
            max_results: { type: 'integer', minimum: 1, maximum: 100, description: 'Max accounts per page (default 50, cap 100).' },
            cursor: { type: 'string', description: 'Continuation token from a previous list_accounts response.' },
          },
        },
      },
      required: [],
    },
  },
  {
    name: 'sync_accounts',
    description: 'Sync advertiser accounts with this seller. Declare which brands and operators you represent, and receive account IDs and status. Sandbox accounts are provisioned instantly; non-sandbox accounts may require human approval.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    execution: { taskSupport: 'optional' as const },
    inputSchema: {
      type: 'object' as const,
      properties: {
        accounts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              brand: {
                type: 'object',
                properties: {
                  domain: { type: 'string' },
                  brand_id: { type: 'string' },
                  countries: {
                    type: 'array',
                    items: { type: 'string', pattern: '^[A-Z]{2}$' },
                    minItems: 1,
                    uniqueItems: true,
                  },
                  name: { type: 'string' },
                },
                required: ['domain'],
              },
              account: ACCOUNT_REF_SCHEMA,
              operator: { type: 'string' },
              operator_unit: {
                type: 'object',
                properties: {
                  id: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[A-Za-z0-9][A-Za-z0-9._:/-]*$' },
                  name: { type: 'string', minLength: 1, maxLength: 200 },
                },
                required: ['id'],
                additionalProperties: false,
              },
              currency: { type: 'string', pattern: '^[A-Z]{3}$' },
              timezone: { type: 'string', minLength: 1 },
              billing: { type: 'string', enum: ['operator', 'agent', 'advertiser'] },
              billing_entity: { type: 'object' },
              payment_terms: { type: 'string', enum: ['net_15', 'net_30', 'net_45', 'net_60', 'net_90', 'prepay'] },
              sandbox: { type: 'boolean' },
              notification_configs: {
                type: 'array',
                maxItems: 16,
                items: {
                  type: 'object',
                  properties: {
                    subscriber_id: { type: 'string' },
                    url: { type: 'string', format: 'uri' },
                    event_types: { type: 'array', items: { type: 'string' } },
                    authentication: {
                      type: 'object',
                      properties: {
                        schemes: { type: 'array', items: { type: 'string' } },
                        credentials: { type: 'string' },
                      },
                      required: ['schemes', 'credentials'],
                    },
                    active: {
                      type: 'boolean',
                      description: 'Defaults to true. Active registrations require a successful signed proof-of-control challenge; false persists the registration without firing or challenging it. The training sandbox accepts at most 16 active entries across all accounts in one non-dry-run call; split larger multi-account replacements by account.',
                    },
                  },
                  required: ['subscriber_id', 'url', 'event_types'],
                },
              },
            },
            oneOf: [
              { required: ['brand', 'operator', 'billing'], not: { required: ['account'] } },
              {
                required: ['account'],
                allOf: [
                  { not: { required: ['brand'] } },
                  { not: { required: ['operator'] } },
                  { not: { required: ['operator_unit'] } },
                  { not: { required: ['currency'] } },
                  { not: { required: ['timezone'] } },
                  { not: { required: ['billing'] } },
                ],
              },
            ],
          },
        },
        dry_run: { type: 'boolean' },
      },
      required: ['accounts'],
    },
  },
  {
    name: 'sync_governance',
    description: 'Register governance agent endpoints on accounts. The seller calls these agents via check_governance during media buy lifecycle events. Uses replace semantics: each call replaces previously synced agents on the specified accounts.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    execution: { taskSupport: 'forbidden' as const },
    inputSchema: {
      type: 'object' as const,
      properties: {
        accounts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              account: ACCOUNT_REF_SCHEMA,
              governance_agents: {
                type: 'array',
                minItems: 1,
                maxItems: 1,
                items: GOVERNANCE_AGENT_INPUT_SCHEMA,
              },
              ...(SERVES_GOVERNANCE_AGENT_OBJECT && { governance_agent: GOVERNANCE_AGENT_INPUT_SCHEMA }),
            },
            ...(SERVES_GOVERNANCE_AGENT_OBJECT
              ? {
                required: ['account'],
                // 4.x callers send governance_agent, 3.x callers governance_agents.
                anyOf: [{ required: ['governance_agent'] }, { required: ['governance_agents'] }],
              }
              : { required: ['account', 'governance_agents'] }),
          },
        },
      },
      required: ['accounts'],
    },
  },
];

// ── Handler implementations ─────────────────────────────────────

const SUPPORTED_PAYMENT_TERMS = ['net_15', 'net_30', 'net_45', 'net_60', 'net_90', 'prepay'];

// Seller-wide capability for the legacy /mcp route. Consumed both here
// (for the BILLING_NOT_SUPPORTED capability gate) and by
// task-handlers.ts (for the `supported_billing` advertisement on
// get_adcp_capabilities) — exported so the two surfaces are
// mechanically locked rather than comment-coupled. Submitting a value
// not in this list rejects with BILLING_NOT_SUPPORTED +
// error.details.scope: "capability". Per-tenant v6 routes carry their
// own supportedBillings declaration (see v6-*-platform.ts); the gate
// plumbing for those lands when accounts.upsert is wired on those
// platforms.
export const SUPPORTED_BILLINGS = ['agent', 'operator', 'advertiser'] as const;
type SupportedBilling = typeof SUPPORTED_BILLINGS[number];

export async function handleSyncAccounts(args: ToolArgs, ctx: TrainingContext) {
  const req = args as unknown as SyncAccountsInput;
  const identityError = durableAccountIdentityError(ctx);
  if (identityError) return identityError;

  if (!req.accounts || !Array.isArray(req.accounts) || req.accounts.length === 0) {
    return {
      errors: [{ code: 'INVALID_REQUEST', message: 'accounts array is required and must not be empty' }],
    };
  }

  const proofCandidateCount = req.accounts.reduce((count, input) => {
    if (!Array.isArray(input?.notification_configs)) return count;
    return count + input.notification_configs.filter(config => config?.active !== false).length;
  }, 0);
  if (!req.dry_run && proofCandidateCount > MAX_ACCOUNT_WEBHOOK_PROOF_CANDIDATES_PER_SYNC) {
    return {
      errors: [{
        code: 'VALIDATION_ERROR',
        message: `At most ${MAX_ACCOUNT_WEBHOOK_PROOF_CANDIDATES_PER_SYNC} active webhook registrations may be submitted per sync_accounts call; split larger activations across calls.`,
        field: 'accounts',
        recovery: 'correctable',
        details: { limit: MAX_ACCOUNT_WEBHOOK_PROOF_CANDIDATES_PER_SYNC },
      }],
    };
  }

  const sessionKey = sessionKeyFromArgs(req, ctx.mode, ctx.userId, ctx.moduleId);
  const accounts = getAccountMap(sessionKey, ctx.principal);
  const agentUrl = getAgentUrl();
  const now = new Date().toISOString();
  const proofDeadlineMs = Date.now() + ACCOUNT_WEBHOOK_PROOF_SYNC_DEADLINE_MS;
  const results: Record<string, unknown>[] = [];

  for (const input of req.accounts) {
    if (input.account) {
      if (input.operator !== undefined) {
        results.push({
          account: input.account,
          action: 'failed',
          status: 'rejected',
          errors: [{
            code: 'INVALID_REQUEST',
            message: 'Settings-update mode must not include operator: a different operator opens its own account',
            field: 'operator',
            recovery: 'correctable',
          }],
        });
        continue;
      }
      // Account attributes are settable in settings-update mode. This
      // training agent keys its account store by them, so it declines the
      // change with UNSUPPORTED_FEATURE and leaves the account unchanged.
      const attributeChanges = [
        input.brand !== undefined && 'brand',
        input.operator_unit !== undefined && 'operator_unit',
        input.currency !== undefined && 'currency',
        input.timezone !== undefined && 'timezone',
        input.billing !== undefined && 'billing',
        input.sandbox !== undefined && 'sandbox',
      ].filter(Boolean);
      if (attributeChanges.length > 0) {
        results.push({
          account: input.account,
          action: 'failed',
          errors: [{
            code: 'UNSUPPORTED_FEATURE',
            message: `This seller does not change account attributes after opening: ${attributeChanges.join(', ')}`,
            field: String(attributeChanges[0]),
            recovery: 'correctable',
          }],
        });
        continue;
      }
      const durableReportingAccount = await resolveReportingAccountDurably(ctx.principal, input.account);
      const localAccount = findAccountByRef(accounts, input.account)
        ?? (input.account.account_id ? findAccountByIdAcrossSessions(input.account.account_id, ctx.principal) : undefined);
      if (localAccount?.seedFixtureSessionKey) {
        evictSeededAccountViews(ctx.principal, new Set([localAccount.accountId]));
      }
      const existing = findAccountByRef(accounts, input.account)
        ?? (input.account.account_id ? findAccountByIdAcrossSessions(input.account.account_id, ctx.principal) : undefined)
        ?? (input.account.account_id ? findComplianceAccountById(input.account.account_id, now) : undefined)
        ?? (durableReportingAccount
          ? accountStateFromReportingBinding(durableReportingAccount, ctx.principal, now)
          : undefined);
      if (!existing) {
        results.push({
          account: input.account,
          action: 'failed',
          status: 'rejected',
          errors: [{
            code: 'ACCOUNT_NOT_FOUND',
            message: 'Account not found. Settings-update mode can only update accounts previously provisioned or discovered by this caller.',
          }],
        });
        continue;
      }
      if (!req.dry_run && !findAccountByRef(accounts, input.account)) {
        accounts.set(accountKey(
          existing.brand,
          existing.operator,
          existing.operatorUnit,
          existing.currency,
          existing.sandbox,
          existing.timezone,
        ), existing);
      }

      if (input.payment_terms && !SUPPORTED_PAYMENT_TERMS.includes(input.payment_terms)) {
        results.push({
          account: input.account,
          action: 'failed',
          status: 'rejected',
          errors: [{
            code: 'PAYMENT_TERMS_NOT_SUPPORTED',
            message: `Payment terms '${input.payment_terms}' are not available. Supported: ${SUPPORTED_PAYMENT_TERMS.join(', ')}.`,
          }],
        });
        continue;
      }

      const notificationConfigs = await normalizeNotificationConfigs(input, {
        accountId: existing.accountId,
        existing: existing.notificationConfigs,
        dryRun: req.dry_run === true,
        proofDeadlineMs,
        servedAdcpVersion: ctx.servedAdcpVersion,
      });
      if (notificationConfigs && 'error' in notificationConfigs) {
        results.push(notificationConfigs.error);
        continue;
      }
      const notificationConfigsProvided = Array.isArray(notificationConfigs);
      const nextNotificationConfigs = notificationConfigsProvided
        ? notificationConfigs
        : existing.notificationConfigs;
      const nextAccountState = structuredClone(existing);
      if (input.payment_terms) nextAccountState.paymentTerms = input.payment_terms;
      if (input.billing_entity) nextAccountState.billingEntity = input.billing_entity;
      if (notificationConfigsProvided) {
        nextAccountState.notificationConfigs = nextNotificationConfigs;
        nextAccountState.notificationConfigsTouched = true;
      }
      nextAccountState.syncedAt = now;
      const reportingConfigError = reportingConfigurationsAreValid(input);
      if (reportingConfigError) {
        results.push(validationFailure(input, 'reporting_delivery_configs', reportingConfigError.message, reportingConfigError.code));
        continue;
      }
      let reportingCandidates: ReportingMediaBuyCandidate[] | undefined;
      if (input.reporting_delivery_configs !== undefined) {
        try {
          reportingCandidates = await reportingMediaBuyCandidates(ctx, existing);
          validateReportingConfigurationScopes(input.reporting_delivery_configs, reportingCandidates);
          await validateReportingConfigurationReplacementDurably(ctx.principal, existing.accountId, input.reporting_delivery_configs);
        } catch (error) {
          results.push(validationFailure(input, 'reporting_delivery_configs', error instanceof Error ? error.message : 'reporting_delivery_configs is invalid'));
          continue;
        }
      }
      if (!req.dry_run && input.reporting_delivery_configs !== undefined) {
        await replaceReportingConfigurationsDurably(
          ctx.principal,
          existing.accountId,
          input.reporting_delivery_configs,
          now,
          reportingAccountRef(existing),
          reportingCandidates,
          nextAccountState as unknown as Record<string, unknown>,
        );
      } else if (!req.dry_run) {
        await bindReportingAccountDurably(
          ctx.principal,
          existing.accountId,
          reportingAccountRef(existing),
          nextAccountState as unknown as Record<string, unknown>,
        );
      }
      const reportingDeliveryConfigs = req.dry_run && input.reporting_delivery_configs !== undefined
        ? projectedReportingConfigurationStates(input.reporting_delivery_configs, now, reportingCandidates)
        : await reportingConfigurationStatesForAccountDurably(ctx.principal, existing.accountId);
      const changedPaths: string[] = [];
      if (input.payment_terms && input.payment_terms !== existing.paymentTerms) {
        changedPaths.push('/payment_terms');
      }
      if (
        notificationConfigsProvided
        && JSON.stringify(sanitizeNotificationConfigs(notificationConfigs))
          !== JSON.stringify(sanitizeNotificationConfigs(existing.notificationConfigs))
      ) {
        changedPaths.push('/notification_configs');
      }
      if (input.reporting_delivery_configs !== undefined) changedPaths.push('/reporting_delivery_configs');

      // From 3.2 a settings-update row is identified by the echoed `account`
      // alone and MUST NOT also carry brand/operator; 3.0 and 3.1 have no
      // `account` echo and identify the row by its natural key.
      const naturalKeyIdentity = !atLeastAdcpVersion(ctx.servedAdcpVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION, '3.2');
      const result: Record<string, unknown> = {
        account_id: existing.accountId,
        account: input.account,
        ...(naturalKeyIdentity && { brand: existing.brand, operator: existing.operator }),
        ...(existing.operatorUnit && { operator_unit: existing.operatorUnit }),
        ...(existing.currency && { currency: existing.currency }),
        ...(existing.timezone && { timezone: existing.timezone }),
        action: 'updated',
        status: existing.status,
        billing: existing.billing,
        account_scope: existing.accountScope,
        payment_terms: input.payment_terms ?? existing.paymentTerms,
        notification_configs: sanitizeNotificationConfigs(nextNotificationConfigs),
        reporting_delivery_configs: reportingDeliveryConfigs,
      };
      if (req.dry_run) {
        results.push(result);
        continue;
      }

      if (changedPaths.some(path => path !== '/notification_configs' && path !== '/reporting_delivery_configs')) {
        // A persisted settings change advances the account revision; caller
        // configuration (webhooks, reporting configs) does not.
        nextAccountState.revision = (existing.revision ?? 1) + 1;
      }
      Object.assign(existing, nextAccountState);
      if (changedPaths.length > 0) {
        const change = recordAccountChange(ctx.principal, {
          resource: {
            type: 'account',
            account_id: existing.accountId,
            resource_id: existing.accountId,
          },
          action: 'updated',
          origin: { kind: 'adcp' },
          idempotency_key: req.idempotency_key,
          changed_paths: changedPaths,
          repair: { task: 'list_accounts' },
          summary: 'Account settings changed through sync_accounts.',
        });
        await emitAccountChangeRecordedWebhook(ctx.principal, change);
      }
      results.push(result);
      continue;
    }

    if (!input.brand?.domain) {
      results.push({
        brand: input.brand,
        operator: input.operator,
        action: 'failed',
        status: 'rejected',
        errors: [{ code: 'INVALID_REQUEST', message: 'brand.domain is required' }],
      });
      continue;
    }

    if (!input.operator) {
      results.push({
        brand: input.brand,
        operator: input.operator,
        action: 'failed',
        status: 'rejected',
        errors: [{ code: 'INVALID_REQUEST', message: 'operator is required' }],
      });
      continue;
    }

    // Validate payment terms
    if (input.payment_terms && !SUPPORTED_PAYMENT_TERMS.includes(input.payment_terms)) {
      results.push({
        brand: input.brand,
        operator: input.operator,
        action: 'failed',
        status: 'rejected',
        errors: [{
          code: 'PAYMENT_TERMS_NOT_SUPPORTED',
          message: `Payment terms '${input.payment_terms}' are not available. Supported: ${SUPPORTED_PAYMENT_TERMS.join(', ')}.`,
        }],
      });
      continue;
    }

    // Capability gate (BILLING_NOT_SUPPORTED, scope: "capability"). The
    // schema enum on `billing` already rejects anything outside operator/
    // agent/advertiser at validation time; this gate fires when the value
    // is structurally valid but not in the seller's advertised
    // `supported_billing` capability list. See
    // error-details/billing-not-supported.json.
    if (!SUPPORTED_BILLINGS.includes(input.billing as SupportedBilling)) {
      results.push({
        brand: input.brand,
        operator: input.operator,
        action: 'failed',
        status: 'rejected',
        errors: [{
          code: 'BILLING_NOT_SUPPORTED',
          message: `Billing model '${input.billing}' is not supported by this seller. Supported: ${SUPPORTED_BILLINGS.join(', ')}.`,
          recovery: 'correctable',
          details: {
            scope: 'capability',
            supported_billing: [...SUPPORTED_BILLINGS],
          },
        }],
      });
      continue;
    }

    // Per-account-relationship gate (BILLING_NOT_SUPPORTED, scope: "account").
    // Distinct from the capability gate above: the seller's capability
    // accepts the value, but the seller has no direct billing
    // relationship for THIS specific operator on THIS account. See
    // account-billing-relationships.ts for the operator-domain
    // convention the training-agent uses to simulate per-(operator,
    // billing) onboarding state. Recovery advice: same as the
    // capability gate (try the next-most-permissive value the seller's
    // supported_billing allows).
    if (isPerAccountBillingRestricted(input.operator, input.billing!)) {
      results.push({
        brand: input.brand,
        operator: input.operator,
        action: 'failed',
        status: 'rejected',
        errors: [{
          code: 'BILLING_NOT_SUPPORTED',
          message: `Operator '${input.operator}' has no direct billing relationship for '${input.billing}' billing. Try a different supported value.`,
          recovery: 'correctable',
          details: {
            scope: 'account',
            supported_billing: [...SUPPORTED_BILLINGS],
          },
        }],
      });
      continue;
    }

    // Per-buyer-agent commercial gate (BILLING_NOT_PERMITTED_FOR_AGENT).
    // The seller's capability accepts the value, but the calling buyer
    // agent's commercial relationship with the seller does not. Bright
    // line: emit only when agent identity has been established AND a
    // commercial-relationship record exists. `getCommercialRelationship`
    // returns undefined for principals without an onboarded record,
    // which falls through to no per-agent gate — preventing the code
    // from acting as an onboarding oracle for unrecognized callers.
    // See error-details/billing-not-permitted-for-agent.json (the
    // additionalProperties: false clamp on this details shape closes
    // the per-agent commercial-state oracle vector).
    const relationship = getCommercialRelationship(ctx.principal);
    if (relationship === 'passthrough_only' && input.billing !== 'operator') {
      results.push({
        brand: input.brand,
        operator: input.operator,
        action: 'failed',
        status: 'rejected',
        errors: [{
          code: 'BILLING_NOT_PERMITTED_FOR_AGENT',
          message: 'This buyer agent is onboarded as passthrough-only; only operator billing is permitted.',
          recovery: 'correctable',
          details: {
            rejected_billing: input.billing,
            suggested_billing: 'operator',
          },
        }],
      });
      continue;
    }

    const key = accountKey(
      input.brand,
      input.operator,
      input.operator_unit,
      input.currency,
      input.sandbox === true,
      input.timezone,
    );
    const requestedReportingAccount: AccountRef = {
      brand: {
        domain: input.brand.domain,
        ...(input.brand.brand_id && { brand_id: input.brand.brand_id }),
        ...(input.brand.countries && { countries: [...input.brand.countries] }),
      },
      operator: input.operator,
      ...(input.operator_unit && { operator_unit: structuredClone(input.operator_unit) }),
      ...(input.currency && { currency: input.currency }),
      ...(input.timezone && { timezone: input.timezone }),
      sandbox: input.sandbox === true,
    };
    const durableReportingAccount = await resolveReportingAccountDurably(
      ctx.principal,
      requestedReportingAccount,
    );
    const localAccount = accounts.get(key);
    if (localAccount?.seedFixtureSessionKey) {
      evictSeededAccountViews(ctx.principal, new Set([localAccount.accountId]));
    }
    const existing = accounts.get(key)
      ?? (durableReportingAccount
        ? accountStateFromReportingBinding(durableReportingAccount, ctx.principal, now)
        : undefined);
    const isSandbox = input.sandbox === true;
    const accountId = existing?.accountId || `acc_${input.brand.domain.replace(/\./g, '_')}_${randomUUID().slice(0, 8)}`;
    const notificationConfigs = await normalizeNotificationConfigs(input, {
      accountId,
      existing: existing?.notificationConfigs ?? [],
      dryRun: req.dry_run === true,
      proofDeadlineMs,
      servedAdcpVersion: ctx.servedAdcpVersion,
    });
    if (notificationConfigs && 'error' in notificationConfigs) {
      results.push(notificationConfigs.error);
      continue;
    }
    const reportingConfigError = reportingConfigurationsAreValid(input);
    if (reportingConfigError) {
      results.push(validationFailure(input, 'reporting_delivery_configs', reportingConfigError.message, reportingConfigError.code));
      continue;
    }
    let reportingCandidates: ReportingMediaBuyCandidate[] | undefined;
    if (input.reporting_delivery_configs !== undefined) {
      try {
        reportingCandidates = existing
          ? await reportingMediaBuyCandidates(ctx, existing)
          : [];
        validateReportingConfigurationScopes(input.reporting_delivery_configs, reportingCandidates);
        await validateReportingConfigurationReplacementDurably(ctx.principal, accountId, input.reporting_delivery_configs);
      } catch (error) {
        results.push(validationFailure(input, 'reporting_delivery_configs', error instanceof Error ? error.message : 'reporting_delivery_configs is invalid'));
        continue;
      }
    }

    if (req.dry_run) {
      results.push({
        ...(existing && { account_id: accountId }),
        brand: input.brand,
        operator: input.operator,
        ...(input.operator_unit && { operator_unit: input.operator_unit }),
        ...(input.currency && { currency: input.currency }),
        ...(input.timezone && { timezone: input.timezone }),
        action: existing ? 'updated' : 'created',
        status: isSandbox ? 'active' : 'pending_approval',
        billing: input.billing,
        account_scope: 'operator_brand',
        sandbox: isSandbox || undefined,
        ...(
          Array.isArray(notificationConfigs)
            ? { notification_configs: sanitizeNotificationConfigs(notificationConfigs) }
            : existing?.notificationConfigs?.length
              ? { notification_configs: sanitizeNotificationConfigs(existing.notificationConfigs) }
              : {}
        ),
        reporting_delivery_configs: input.reporting_delivery_configs !== undefined
          ? projectedReportingConfigurationStates(input.reporting_delivery_configs, now, reportingCandidates)
          : await reportingConfigurationStatesForAccountDurably(ctx.principal, accountId),
      });
      continue;
    }

    const action = existing ? 'updated' : 'created';

    // Sandbox accounts are active immediately; non-sandbox may need approval
    const status = isSandbox ? 'active' : (existing?.status === 'active' ? 'active' : 'pending_approval');

    const previousWire = existing ? JSON.stringify(accountStateToWire(existing)) : undefined;
    const state: AccountState = {
      ...(existing?.seedFixtureSessionKey && { seedFixtureSessionKey: existing.seedFixtureSessionKey }),
      changeScopeId: existing?.changeScopeId
        ?? principalAccountChangeScope(ctx.principal, accountId),
      accountId,
      brand: input.brand,
      operator: input.operator,
      operatorUnit: input.operator_unit,
      currency: input.currency,
      timezone: input.timezone,
      billing: input.billing!,
      billingEntity: input.billing_entity,
      paymentTerms: input.payment_terms || 'net_30',
      status,
      accountScope: 'operator_brand',
      sandbox: isSandbox,
      rateCard: isSandbox ? 'sandbox' : 'standard',
      creditLimit: isSandbox ? undefined : { amount: 100000, currency: input.currency ?? 'USD' },
      governanceAgents: existing?.governanceAgents || [],
      notificationConfigs: Array.isArray(notificationConfigs)
        ? notificationConfigs
        : existing?.notificationConfigs || [],
      notificationConfigsTouched: Array.isArray(notificationConfigs)
        ? true
        : existing?.notificationConfigsTouched,
      syncedAt: now,
      revision: existing?.revision ?? 1,
      ...(existing?.attributeOverrides && { attributeOverrides: structuredClone(existing.attributeOverrides) }),
    };
    const provisioningChangedPaths = existing
      ? [
          ...(existing.billing !== state.billing ? ['/billing'] : []),
          ...(existing.paymentTerms !== state.paymentTerms ? ['/payment_terms'] : []),
          ...(existing.status !== state.status ? ['/status'] : []),
          ...(
            JSON.stringify(sanitizeNotificationConfigs(existing.notificationConfigs))
              !== JSON.stringify(sanitizeNotificationConfigs(state.notificationConfigs))
              ? ['/notification_configs']
              : []
          ),
        ]
      : undefined;

    if (input.reporting_delivery_configs !== undefined) {
      await replaceReportingConfigurationsDurably(
        ctx.principal,
        accountId,
        input.reporting_delivery_configs,
        now,
        reportingAccountRef(state),
        reportingCandidates,
        state as unknown as Record<string, unknown>,
      );
    } else {
      await bindReportingAccountDurably(
        ctx.principal,
        accountId,
        reportingAccountRef(state),
        state as unknown as Record<string, unknown>,
      );
    }
    accounts.set(key, state);
    if (!existing && supportsAccountSurfaces33(ctx.servedAdcpVersion)) {
      await recordCallerAccountGrant(ctx.principal, accountId);
    }
    const reportingDeliveryConfigs = await reportingConfigurationStatesForAccountDurably(ctx.principal, accountId);
    const currentWire = JSON.stringify(accountStateToWire(state));
    if (!existing || previousWire !== currentWire) {
      const change = recordAccountChange(ctx.principal, {
        resource: {
          type: 'account',
          account_id: accountId,
          resource_id: accountId,
        },
        action: existing ? 'updated' : 'created',
        origin: { kind: 'adcp' },
        idempotency_key: req.idempotency_key,
        changed_paths: provisioningChangedPaths?.length ? provisioningChangedPaths : [''],
        repair: { task: 'list_accounts' },
        summary: existing
          ? 'Account configuration changed through sync_accounts.'
          : 'Account created through sync_accounts.',
      });
      await emitAccountChangeRecordedWebhook(ctx.principal, change);
    }

    const result: Record<string, unknown> = {
      account_id: accountId,
      brand: input.brand,
      operator: input.operator,
      ...(input.operator_unit && { operator_unit: input.operator_unit }),
      ...(input.currency && { currency: input.currency }),
      ...(input.timezone && { timezone: input.timezone }),
      name: input.operator_unit?.name
        ? `${input.brand.name || input.brand.domain} (via ${input.operator_unit.name})`
        : `${input.brand.name || input.brand.domain} (via ${input.operator})`,
      action,
      status,
      billing: input.billing,
      account_scope: 'operator_brand',
      payment_terms: state.paymentTerms,
      rate_card: state.rateCard,
      reporting_delivery_configs: reportingDeliveryConfigs,
    };

    if (input.billing_entity) {
      // Echo billing entity without bank details (write-only)
      const { bank, ...safe } = input.billing_entity as Record<string, unknown>;
      result.billing_entity = safe;
    }

    if (state.creditLimit) {
      result.credit_limit = state.creditLimit;
    }

    if (isSandbox) {
      result.sandbox = true;
    }

    if (state.notificationConfigs.length > 0 || input.notification_configs !== undefined) {
      result.notification_configs = sanitizeNotificationConfigs(state.notificationConfigs);
    }

    if (status === 'pending_approval') {
      result.setup = {
        url: `${agentUrl.replace('/mcp', '')}/account-setup/${accountId}`,
        message: 'Complete advertiser registration and credit application. A sales representative will review your account within 1 business day.',
        expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      };
    }

    results.push(result);
  }

  return {
    ...(req.dry_run && { dry_run: true }),
    accounts: results,
  };
}

interface ListAccountsRequest extends ToolArgs {
  account?: AccountRef;
  status?: string;
  sandbox?: boolean;
  pagination?: { max_results?: number; cursor?: string };
}

interface ListAccountChangesRequest extends ToolArgs {
  account: AccountRef;
  cursor?: string;
  starting_position?: 'earliest' | 'latest';
  resource_types?: string[];
  max_results?: number;
}

function wireAccountMatchesRef(account: AccountWireShape, ref: AccountRef): boolean {
  if (ref.account_id) return account.account_id === ref.account_id;
  if (!ref.brand?.domain || !ref.operator) return false;
  if (account.brand.domain !== ref.brand.domain) return false;
  if (ref.brand.brand_id !== undefined && account.brand.brand_id !== ref.brand.brand_id) return false;
  if (
    JSON.stringify([...(account.brand.countries ?? [])].sort())
    !== JSON.stringify([...(ref.brand.countries ?? [])].sort())
  ) return false;
  if (account.operator !== ref.operator) return false;
  if ((account.operator_unit?.id ?? undefined) !== (ref.operator_unit?.id ?? undefined)) return false;
  if ((account.currency ?? undefined) !== (ref.currency ?? undefined)) return false;
  if ((account.timezone ?? undefined) !== (ref.timezone ?? undefined)) return false;
  if (typeof ref.sandbox === 'boolean') return (account.sandbox === true) === ref.sandbox;
  return true;
}

function hasExactAccountFilter(ref: AccountRef | undefined): ref is AccountRef {
  return Boolean(ref?.account_id || (ref?.brand?.domain && ref.operator));
}

function mergeAccountFixtures(accounts: AccountWireShape[], fixtures: AccountWireShape[]): AccountWireShape[] {
  const seen = new Set(accounts.map(account => account.account_id));
  const merged = [...accounts];
  for (const fixture of fixtures) {
    if (seen.has(fixture.account_id)) continue;
    merged.push(fixture);
    seen.add(fixture.account_id);
  }
  return merged;
}

export async function handleListAccounts(args: ToolArgs, ctx: TrainingContext): Promise<object> {
  const req = args as unknown as ListAccountsRequest;
  const identityError = durableAccountIdentityError(ctx);
  if (identityError) return identityError;
  const sessionKey = sessionKeyFromArgs({}, ctx.mode, ctx.userId, ctx.moduleId);
  const accountMap = getAccountMap(sessionKey, ctx.principal);
  const bindings = await listReportingAccountsDurably(ctx.principal);
  discardCachedSeededAccountViews(ctx.principal);
  for (const binding of bindings) {
    const restored = accountStateFromReportingBinding(binding, ctx.principal, new Date().toISOString());
    if (!restored) continue;
    accountMap.set(accountKey(
      restored.brand,
      restored.operator,
      restored.operatorUnit,
      restored.currency,
      restored.sandbox,
      restored.timezone,
    ), restored);
  }
  const preferFixtureAccounts = ctx.storyboardCompat?.version === '3.0';
  const complianceAccounts = preferFixtureAccounts
    ? getComplianceAccounts().filter(account => account.account_id !== 'acc_luma_shared')
    : getComplianceAccounts();
  const exactAccountFilter = hasExactAccountFilter(req.account)
    && (req.sandbox !== true || Boolean(req.account?.account_id));
  const scopedAccounts = accountsForPrincipal(ctx.principal);

  let accounts: AccountWireShape[] = preferFixtureAccounts
    ? scopedAccounts.length > 0
      ? scopedAccounts.map(accountStateToWire)
      : complianceAccounts
    : scopedAccounts.length > 0
      ? scopedAccounts.map(accountStateToWire)
      : accountMap.size > 0
        ? Array.from(accountMap.values()).map(accountStateToWire)
        : complianceAccounts;

  if (!preferFixtureAccounts && req.sandbox === true && !exactAccountFilter) {
    accounts = mergeAccountFixtures(accounts, complianceAccounts);
  }
  if (!preferFixtureAccounts && exactAccountFilter) {
    accounts = accounts.filter(a => wireAccountMatchesRef(a, req.account!));
  }
  if (!preferFixtureAccounts && req.status) {
    accounts = accounts.filter(a => a.status === req.status);
  }
  if (!preferFixtureAccounts && typeof req.sandbox === 'boolean') {
    accounts = req.sandbox
      ? accounts.filter(a => a.sandbox === true)
      : accounts.filter(a => !a.sandbox);
  }
  // 3.3: each account carries the caller's authorization (with the chain
  // start the reporting-subscription coverage rule reads) and its revision. A
  // revoked account is unknown, so it is not listed.
  const accountSurfaces33 = supportsAccountSurfaces33(ctx.servedAdcpVersion);
  const sandbox = accountSurfaces33 ? await loadSandbox(ctx.principal) : undefined;
  if (sandbox) {
    accounts = accounts.filter(account => !isRevoked(sandbox.doc, account.account_id));
    const revisions = new Map(scopedAccounts.map(account => [account.accountId, account.revision ?? 1]));
    let recorded = false;
    accounts = accounts.map(account => {
      recorded = ensureGrant(sandbox.doc, account.account_id, sandboxNowIso(sandbox.doc)) || recorded;
      return {
        ...account,
        revision: revisions.get(account.account_id) ?? 1,
        authorization: authorizationFor(grantFor(sandbox.doc, account.account_id)!),
      };
    });
    if (recorded) sandbox.save();
  }

  const totalMatching = accounts.length;
  const requestedMax = req.pagination?.max_results;
  const maxResults = Math.min(typeof requestedMax === 'number' ? requestedMax : 50, 100);
  const offset = decodeOffsetCursor('accounts', req.pagination?.cursor);
  if (offset === null) {
    return { errors: [{ code: 'INVALID_REQUEST', message: 'pagination.cursor is malformed' }] };
  }
  const pageEnd = Math.min(offset + maxResults, totalMatching);
  // The durable configuration set is caller-owned even when the account ID
  // happens to be known by another buyer. Project only this principal's
  // secret-free states for the requested page; credentials and destination
  // grants never enter the response, and accounts outside the page do not
  // consume a locked database transaction.
  const pageAccounts = await Promise.all(accounts.slice(offset, pageEnd).map(async account => ({
    ...account,
    reporting_delivery_configs: await reportingConfigurationStatesForAccountDurably(ctx.principal, account.account_id),
  })));
  const hasMore = pageEnd < totalMatching;

  return {
    accounts: pageAccounts,
    pagination: {
      has_more: hasMore,
      total_count: totalMatching,
      ...(hasMore && { cursor: encodeOffsetCursor('accounts', pageEnd) }),
    },
  };
}

function resolveAccountForChangeFeed(
  ref: AccountRef,
  principal?: string,
): { account: AccountWireShape; scopeId: string } | undefined {
  const scoped = accountsForPrincipal(principal)
    .find(account => wireAccountMatchesRef(accountStateToWire(account), ref));
  if (scoped) return { account: accountStateToWire(scoped), scopeId: scoped.changeScopeId };
  const fixture = getComplianceAccounts().find(account => wireAccountMatchesRef(account, ref));
  return fixture ? { account: fixture, scopeId: `fixture:${fixture.account_id}` } : undefined;
}

function normalizeResourceTypes(types: string[] | undefined): string[] {
  return [...new Set(types ?? [])].sort();
}

function sameStringArray(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function accountChangeVisibilityEpochKey(principal: string | undefined, accountScopeId: string): string {
  return `${principalScope(principal)}\u001F${accountScopeId}`;
}

function accountChangeVisibilityEpoch(principal: string | undefined, accountScopeId: string): string {
  // This reference seller grants immutable full-account visibility for the
  // lifetime of one internal access scope. Sellers with mutable partial
  // visibility must rotate this value whenever that visible set changes.
  const epochKey = accountChangeVisibilityEpochKey(principal, accountScopeId);
  return `full-account:${accountScopeId}:${accountChangeVisibilityEpochs.get(epochKey) ?? 0}`;
}

/** Sandbox conformance hook: rotate the caller's authorization-scope epoch so
 * every previously issued cursor for this account expires. This models a
 * visibility-set change without revoking the controller's ability to finish
 * the recovery exercise. Ordinary seller code rotates the same epoch when its
 * real authorization projection changes. */
export function expireAccountChangeCursors(
  principal: string | undefined,
  accountRef: AccountRef,
): { accountId: string; visibilityEpoch: string } | undefined {
  const access = resolveAccountForChangeFeed(accountRef, principal);
  if (!access) return undefined;
  const epochKey = accountChangeVisibilityEpochKey(principal, access.scopeId);
  const next = (accountChangeVisibilityEpochs.get(epochKey) ?? 0) + 1;
  accountChangeVisibilityEpochs.set(epochKey, next);
  return {
    accountId: access.account.account_id,
    visibilityEpoch: accountChangeVisibilityEpoch(principal, access.scopeId),
  };
}

function issueAccountChangeCursor(cursor: AccountChangeCursor): string {
  const payload = Buffer.from(JSON.stringify(cursor)).toString('base64url');
  const signature = createHmac('sha256', ACCOUNT_CHANGE_CURSOR_SECRET)
    .update(payload)
    .digest('base64url');
  return `accchg_${payload}.${signature}`;
}

function readAccountChangeCursor(token: string): AccountChangeCursor | undefined {
  if (!token.startsWith('accchg_')) return undefined;
  const [payload, suppliedSignature] = token.slice('accchg_'.length).split('.');
  if (!payload || !suppliedSignature) return undefined;
  const expectedSignature = createHmac('sha256', ACCOUNT_CHANGE_CURSOR_SECRET)
    .update(payload)
    .digest('base64url');
  const supplied = Buffer.from(suppliedSignature);
  const expected = Buffer.from(expectedSignature);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return undefined;
  try {
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<AccountChangeCursor>;
    if (
      typeof value.principal !== 'string'
      || typeof value.accountScopeId !== 'string'
      || typeof value.visibilityEpoch !== 'string'
      || typeof value.accountId !== 'string'
      || !Array.isArray(value.resourceTypes)
      || !value.resourceTypes.every(item => typeof item === 'string')
      || !Number.isSafeInteger(value.sequence)
      || (value.sequence ?? -1) < 0
    ) return undefined;
    return value as AccountChangeCursor;
  } catch {
    return undefined;
  }
}

function accountChangeFailure(error: Record<string, unknown>): object {
  return {
    status: 'failed',
    adcp_error: error,
    errors: [error],
  };
}

export function handleListAccountChanges(args: ToolArgs, ctx: TrainingContext): object {
  const req = args as unknown as ListAccountChangesRequest;
  const identityError = durableAccountIdentityError(ctx);
  if (identityError) {
    return accountChangeFailure(identityError.errors[0] as unknown as Record<string, unknown>);
  }
  if (!req.account) {
    return accountChangeFailure({ code: 'INVALID_REQUEST', message: 'account is required', field: 'account', recovery: 'correctable' });
  }
  if (req.cursor && req.starting_position) {
    return accountChangeFailure({ code: 'INVALID_REQUEST', message: 'cursor and starting_position are mutually exclusive', field: 'cursor', recovery: 'correctable' });
  }

  const access = resolveAccountForChangeFeed(req.account, ctx.principal);
  if (!access) {
    return accountChangeFailure({ code: 'ACCOUNT_NOT_FOUND', message: 'Account is not visible to the authenticated principal', recovery: 'terminal' });
  }
  const { account, scopeId: accountScopeId } = access;
  ensureExistingAccountChangeSeed(accountScopeId, ctx.principal, account);

  const resourceTypes = normalizeResourceTypes(req.resource_types);
  const visibilityEpoch = accountChangeVisibilityEpoch(ctx.principal, accountScopeId);
  const changes = accountChanges(accountScopeId);
  const nowMs = Date.now();
  pruneExpiredAccountChanges(accountScopeId, nowMs);
  const currentHighWater = accountChangeNextSequence.get(accountScopeId) ?? 0;
  const retainedFloor = changes[0]?.sequence !== undefined
    ? changes[0].sequence - 1
    : currentHighWater;
  let afterSequence = req.starting_position === 'latest' ? currentHighWater : 0;

  if (req.cursor) {
    const cursor = readAccountChangeCursor(req.cursor);
    if (!cursor) {
      return accountChangeFailure({
          code: 'CURSOR_EXPIRED',
          message: 'The account change cursor is no longer available; rebuild authoritative snapshots from a new latest checkpoint',
          recovery: 'correctable',
          details: {
            available_since: accountChangeAvailableSince(accountScopeId, nowMs),
            restart_with: { starting_position: 'latest' },
          },
      });
    }
    if (
      cursor.principal !== principalScope(ctx.principal)
      || cursor.accountScopeId !== accountScopeId
      || cursor.accountId !== account.account_id
      || !sameStringArray(cursor.resourceTypes, resourceTypes)
    ) {
      return accountChangeFailure({
          code: 'INVALID_REQUEST',
          message: 'cursor is scoped to a different principal, account, or resource_types filter',
          field: 'cursor',
          recovery: 'correctable',
      });
    }
    if (cursor.visibilityEpoch !== visibilityEpoch) {
      return accountChangeFailure({
        code: 'CURSOR_EXPIRED',
        message: 'The authorization scope for this account changed; rebuild authoritative snapshots from a new latest checkpoint',
        field: 'cursor',
        recovery: 'correctable',
        details: {
          reason: 'authorization_scope_changed',
          available_since: accountChangeAvailableSince(accountScopeId, nowMs),
          restart_with: { starting_position: 'latest' },
        },
      });
    }
    if (cursor.sequence < retainedFloor) {
      return accountChangeFailure({
        code: 'CURSOR_EXPIRED',
        message: 'The account change cursor predates the retained change window; rebuild authoritative snapshots from a new latest checkpoint',
        recovery: 'correctable',
        details: {
          available_since: accountChangeAvailableSince(accountScopeId, nowMs),
          restart_with: { starting_position: 'latest' },
        },
      });
    }
    if (cursor.sequence > currentHighWater) {
      return accountChangeFailure({
        code: 'INVALID_REQUEST',
        message: 'cursor checkpoint is ahead of the current account change high-water',
        field: 'cursor',
        recovery: 'correctable',
      });
    }
    afterSequence = cursor.sequence;
  }

  const maxResults = Math.min(Math.max(req.max_results ?? 50, 1), 100);
  const filter = new Set(resourceTypes);
  const matches = (entry: StoredAccountChange) => filter.size === 0 || filter.has(entry.change.resource.type);
  const page: StoredAccountChange[] = [];
  let scannedSequence = afterSequence;
  for (const entry of changes) {
    if (entry.sequence <= afterSequence) continue;
    scannedSequence = entry.sequence;
    if (matches(entry)) page.push(entry);
    if (page.length === maxResults) break;
  }
  if (page.length < maxResults) scannedSequence = currentHighWater;
  const hasMore = changes.some(entry => entry.sequence > scannedSequence && matches(entry));
  // A terminal filtered page is caught up to seller ingestion, even when the
  // final records were nonmatching. Persist the true account high-water so a
  // later poll never rescans changes this page already classified.
  if (!hasMore) scannedSequence = currentHighWater;
  const cursor = issueAccountChangeCursor({
    principal: principalScope(ctx.principal),
    accountScopeId,
    visibilityEpoch,
    accountId: account.account_id,
    resourceTypes,
    sequence: scannedSequence,
  });

  return {
    status: 'completed',
    changes: page.map(entry => accountChangeForReader(entry, ctx.principal)),
    cursor,
    has_more: hasMore,
    available_since: accountChangeAvailableSince(accountScopeId, nowMs),
    generated_at: new Date(nowMs).toISOString(),
    source_coverage: [
      {
        source_id: 'seller',
        kind: 'seller',
        status: 'current',
        resource_types: ['creative'],
      },
      ...(accountScopeId.startsWith('fixture:') ? [{
        source_id: 'conn_shared_training_platform',
        kind: 'connected_platform',
        status: 'current',
        coverage_start: accountChangeAvailableSince(accountScopeId, nowMs),
        observed_through: new Date(nowMs).toISOString(),
        last_successful_sync_at: new Date(nowMs).toISOString(),
        stale_after_seconds: 300,
        resource_types: ['creative'],
      }] : []),
    ],
  };
}

export async function handleSyncGovernance(args: ToolArgs, ctx: TrainingContext) {
  const req = args as unknown as SyncGovernanceInput;
  const identityError = durableAccountIdentityError(ctx);
  if (identityError) return identityError;

  if (!req.accounts || !Array.isArray(req.accounts) || req.accounts.length === 0) {
    return {
      errors: [{ code: 'INVALID_REQUEST', message: 'accounts array is required and must not be empty' }],
    };
  }

  // Handlers hold one agent. The caller's release decides which field carries
  // it and which shape the answer takes; the other release's field is an
  // unknown key and is never read, so it cannot pick the agent.
  const shapeError = governanceAgentShapeError(req.accounts, ctx.servedAdcpVersion);
  if (shapeError) return { errors: [shapeError] };
  const arrayShape = servesGovernanceAgentArray(ctx.servedAdcpVersion);
  const agentField = arrayShape ? 'governance_agents[]' : 'governance_agent';

  const sessionKey = sessionKeyFromArgs(req, ctx.mode, ctx.userId, ctx.moduleId);
  const results: Record<string, unknown>[] = [];

  for (const input of req.accounts) {
    const acctRef = input.account;
    let acct: AccountState | undefined;
    for (const accounts of accountMapsForPrincipal(sessionKey, ctx.principal)) {
      acct = findAccountByRef(accounts, acctRef);
      if (acct) break;
    }
    acct ??= acctRef.account_id
      ? findAccountByIdAcrossSessions(acctRef.account_id, ctx.principal)
      : undefined;

    if (!acct) {
      // Account not found — return a useful error
      const refDesc = acctRef.account_id
        ? `account_id '${acctRef.account_id}'`
        : `brand '${acctRef.brand?.domain}' / operator '${acctRef.operator}'`;
      results.push({
        account: acctRef,
        status: 'failed',
        errors: [{
          code: 'ACCOUNT_NOT_FOUND',
          message: `Account ${refDesc} does not exist. Call sync_accounts first to establish the account relationship.`,
        }],
      });
      continue;
    }

    // Validate and canonicalize before comparing. Userinfo is rejected rather
    // than stripped because it may contain credentials; rejected endpoints are
    // never echoed or persisted.
    const agent = (arrayShape ? input.governance_agents![0] : input.governance_agent)!;
    if (!agent.url) {
      results.push({
        account: acctRef,
        status: 'failed',
        errors: [{ code: 'INVALID_REQUEST', message: `${agentField}.url is required` }],
      });
      continue;
    }
    let canonicalAgentUrl: string;
    try {
      const governanceEndpoint = new URL(agent.url);
      const governanceHostname = normalizeExternalHostname(governanceEndpoint.hostname);
      if (
        governanceEndpoint.protocol !== 'https:'
        || governanceEndpoint.username !== ''
        || governanceEndpoint.password !== ''
        || !governanceHostname
        || isPrivateHostname(governanceHostname)
      ) {
        throw new TypeError('governance agent endpoints require a public HTTPS URL without userinfo');
      }
      canonicalAgentUrl = canonicalTargetUri(governanceEndpoint.toString());
    } catch {
      results.push({
        account: acctRef,
        status: 'failed',
        errors: [{
          code: 'INVALID_REQUEST',
          message: `${agentField}.url must be a public HTTPS endpoint without embedded credentials.`,
        }],
      });
      continue;
    }
    if (
      agent.authentication.schemes.length !== 1
      || agent.authentication.schemes[0]?.toLowerCase() !== 'bearer'
    ) {
      results.push({
        account: acctRef,
        status: 'failed',
        errors: [{
          code: 'INVALID_REQUEST',
          message: `${agentField}.authentication.schemes must contain exactly Bearer.`,
        }],
      });
      continue;
    }
    const validAgents: GovernanceAgentEntry[] = [{
      url: canonicalAgentUrl,
      authentication: {
        schemes: ['Bearer'],
        credentials: agent.authentication.credentials,
      },
    }];

    // Binding policy is a seller-side authorization decision. It must not be
    // weakened by a caller-selected protocol version.
    if (!TRAINING_ACCEPTED_GOVERNANCE_AGENT_URL_SET.has(canonicalAgentUrl)) {
      results.push({
        account: acctRef,
        status: 'failed',
        errors: [{
          code: 'GOVERNANCE_AGENT_NOT_ACCEPTED',
          message: 'The proposed governance agent does not satisfy this account\'s seller policy',
          recovery: 'correctable',
          // The reference seller deliberately exercises progressive disclosure:
          // neither the private allowlist nor the rejected URL is reflected.
          details: { disclosure: 'opaque' },
        }],
      });
      continue;
    }

    const completeAccountRef: AccountRef = {
      brand: {
        domain: acct.brand.domain,
        ...(acct.brand.brand_id && { brand_id: acct.brand.brand_id }),
        ...(acct.brand.countries && { countries: [...acct.brand.countries] }),
      },
      operator: acct.operator,
      ...(acct.operatorUnit && { operator_unit: { ...acct.operatorUnit } }),
      ...(acct.currency && { currency: acct.currency }),
      ...(acct.timezone && { timezone: acct.timezone }),
      sandbox: acct.sandbox,
    };
    const durableBinding: GovernanceBindingRecord = {
      principal: principalScope(ctx.principal),
      accountId: acct.accountId,
      accountScope: accountScopeFromRef(completeAccountRef),
      brandDomain: acct.brand.domain.toLowerCase(),
      account: completeAccountRef,
      agents: validAgents.map(value => structuredClone(value)),
      updatedAt: new Date().toISOString(),
    };
    // One atomic authoritative row serves both account_id and complete-natural
    // aliases. Do not mutate the process-local account projection until the
    // durable replacement succeeds.
    await governanceBindingStore().upsert(durableBinding);
    const nextAccountState = {
      ...structuredClone(acct),
      governanceAgents: structuredClone(validAgents),
      syncedAt: durableBinding.updatedAt,
    };
    await bindReportingAccountDurably(
      ctx.principal,
      acct.accountId,
      completeAccountRef,
      nextAccountState as unknown as Record<string, unknown>,
    );
    Object.assign(acct, nextAccountState);

    results.push({
      account: acctRef,
      status: 'synced',
      ...governanceAgentForServedRelease(validAgents[0], ctx.servedAdcpVersion),
    });
  }

  return { accounts: results };
}

// ── Experimental 3.3 account requests: caller-scoped account access ──
//
// request_account (account-requests.ts) and the reporting_subscription_probe
// controller scenario open and change accounts through these helpers, so an
// account they touch is the same AccountState sync_accounts and list_accounts
// use. Attribute changes that would move the store key (countries, timezone)
// are kept in `attributeOverrides`: the account keeps its account_id, session
// partition, media buys, and durable binding.

export type CallerAccountState = AccountState;

/** Record the caller's default grant on an account it just opened. */
export async function recordCallerAccountGrant(principal: string | undefined, accountId: string): Promise<void> {
  const sandbox = await loadSandbox(principal);
  if (ensureGrant(sandbox.doc, accountId, sandboxNowIso(sandbox.doc))) sandbox.save();
}

/** Every account the caller holds, live or durably bound. */
export async function callerAccountStates(ctx: TrainingContext): Promise<AccountState[]> {
  const bindings = await listReportingAccountsDurably(ctx.principal);
  discardCachedSeededAccountViews(ctx.principal);
  const byId = new Map(accountsForPrincipal(ctx.principal).map(account => [account.accountId, account]));
  for (const binding of bindings) {
    if (byId.has(binding.accountId) && !byId.get(binding.accountId)?.seedFixtureSessionKey) continue;
    const restored = accountStateFromReportingBinding(binding, ctx.principal, new Date().toISOString());
    if (restored) byId.set(restored.accountId, restored);
  }
  return [...byId.values()];
}

/** The account the caller holds under `accountId`, loaded into its live map. */
export async function findCallerAccount(ctx: TrainingContext, accountId: string): Promise<AccountState | undefined> {
  const live = findAccountByIdAcrossSessions(accountId, ctx.principal);
  if (live && !live.seedFixtureSessionKey) return live;
  const binding = await resolveReportingAccountDurably(ctx.principal, { account_id: accountId }, Boolean(live?.seedFixtureSessionKey));
  if (!binding || binding.accountId !== accountId) {
    if (live?.seedFixtureSessionKey) evictSeededAccountViews(ctx.principal, new Set([accountId]));
    return undefined;
  }
  const restored = accountStateFromReportingBinding(binding, ctx.principal, new Date().toISOString());
  if (!restored) return undefined;
  if (restored.seedFixtureSessionKey) evictSeededAccountViews(ctx.principal, new Set([accountId]));
  const sessionKey = sessionKeyFromArgs({}, ctx.mode, ctx.userId, ctx.moduleId);
  getAccountMap(sessionKey, ctx.principal).set(accountKey(
    restored.brand,
    restored.operator,
    restored.operatorUnit,
    restored.currency,
    restored.sandbox,
    restored.timezone,
  ), restored);
  return restored;
}

/** The natural reference an account's session partition and durable binding use. */
export function callerAccountRef(state: AccountState): AccountRef {
  return reportingAccountRef(state);
}

/** The account's wire shape, with its revision and current attributes. */
export function callerAccountWire(state: AccountState): Record<string, unknown> {
  return { ...accountStateToWire(state), revision: state.revision ?? 1 };
}

/** Effective (wire) attributes used to compare accounts. */
export function callerAccountAttributes(state: AccountState): {
  domain: string;
  brand_id?: string;
  countries: string[];
  operator: string;
  operator_unit_id?: string;
  currency?: string;
  timezone?: string;
  sandbox: boolean;
} {
  return {
    domain: state.brand.domain,
    ...(state.brand.brand_id !== undefined && { brand_id: state.brand.brand_id }),
    countries: [...(state.attributeOverrides?.countries ?? state.brand.countries ?? [])].sort(),
    operator: state.operator,
    ...(state.operatorUnit?.id !== undefined && { operator_unit_id: state.operatorUnit.id }),
    ...(state.currency !== undefined && { currency: state.currency }),
    ...((state.attributeOverrides?.timezone ?? state.timezone) !== undefined && {
      timezone: state.attributeOverrides?.timezone ?? state.timezone,
    }),
    sandbox: state.sandbox,
  };
}

export interface CallerAccountPatch {
  countries?: string[];
  timezone?: string;
  billing?: string;
  billingEntity?: Record<string, unknown>;
  paymentTerms?: string;
  status?: string;
}

/**
 * Apply attribute changes to an account the caller holds, as one persisted
 * settings change: the revision advances, the durable binding is refreshed,
 * and the change is recorded in the account change feed. Returns the changed
 * paths (empty when nothing changed, in which case the revision is kept).
 */
export async function updateCallerAccount(
  ctx: TrainingContext,
  accountId: string,
  patch: CallerAccountPatch,
  options: { summary: string; idempotencyKey?: string; bumpRevision?: boolean } = { summary: 'Account changed.' },
): Promise<{ state: AccountState; changedPaths: string[] } | undefined> {
  const state = await findCallerAccount(ctx, accountId);
  if (!state) return undefined;
  const changedPaths: string[] = [];
  const effective = callerAccountAttributes(state);
  if (patch.countries !== undefined
    && JSON.stringify([...patch.countries].sort()) !== JSON.stringify(effective.countries)) {
    state.attributeOverrides = { ...state.attributeOverrides, countries: [...patch.countries] };
    changedPaths.push('/brand/countries');
  }
  if (patch.timezone !== undefined && patch.timezone !== effective.timezone) {
    state.attributeOverrides = { ...state.attributeOverrides, timezone: patch.timezone };
    changedPaths.push('/timezone');
  }
  if (patch.billing !== undefined && patch.billing !== state.billing) {
    state.billing = patch.billing;
    changedPaths.push('/billing');
  }
  if (patch.billingEntity !== undefined
    && JSON.stringify(patch.billingEntity) !== JSON.stringify(state.billingEntity ?? null)) {
    state.billingEntity = structuredClone(patch.billingEntity);
    changedPaths.push('/billing_entity');
  }
  if (patch.paymentTerms !== undefined && patch.paymentTerms !== state.paymentTerms) {
    state.paymentTerms = patch.paymentTerms;
    changedPaths.push('/payment_terms');
  }
  if (patch.status !== undefined && patch.status !== state.status) {
    state.status = patch.status;
    changedPaths.push('/status');
  }
  if (changedPaths.length === 0) return { state, changedPaths };
  if (options.bumpRevision !== false) state.revision = (state.revision ?? 1) + 1;
  state.syncedAt = new Date().toISOString();
  await bindReportingAccountDurably(
    ctx.principal,
    state.accountId,
    reportingAccountRef(state),
    state as unknown as Record<string, unknown>,
  );
  const change = recordAccountChange(ctx.principal, {
    resource: { type: 'account', account_id: state.accountId, resource_id: state.accountId },
    action: 'updated',
    origin: { kind: 'adcp' },
    ...(options.idempotencyKey && { idempotency_key: options.idempotencyKey }),
    changed_paths: changedPaths,
    repair: { task: 'list_accounts' },
    summary: options.summary,
  });
  await emitAccountChangeRecordedWebhook(ctx.principal, change);
  return { state, changedPaths };
}

export interface OpenCallerAccountInput {
  brand: { domain: string; brand_id?: string; countries?: string[] };
  operator: string;
  operator_unit?: OperatorUnit;
  currency?: string;
  timezone?: string;
  sandbox?: boolean;
  billing: string;
  billing_entity?: Record<string, unknown>;
  payment_terms?: string;
}

/**
 * Open an account for the caller through the sync_accounts provisioning path,
 * then make it active: an account request resolves to a usable account. Returns
 * the provisioned state, or the provisioning errors.
 */
export async function openCallerAccount(
  ctx: TrainingContext,
  input: OpenCallerAccountInput,
  idempotencyKey: string,
): Promise<{ state: AccountState } | { errors: Array<Record<string, unknown>> }> {
  const result = await handleSyncAccounts({
    idempotency_key: idempotencyKey,
    accounts: [structuredClone(input)],
  } as unknown as ToolArgs, ctx) as { accounts?: Array<Record<string, unknown>>; errors?: Array<Record<string, unknown>> };
  const row = result.accounts?.[0];
  const accountId = typeof row?.account_id === 'string' ? row.account_id : undefined;
  if (!accountId) {
    const errors = (row?.errors as Array<Record<string, unknown>> | undefined) ?? result.errors ?? [];
    return { errors: errors.length > 0 ? errors : [{ code: 'INVALID_REQUEST', message: 'The account could not be opened.' }] };
  }
  const state = await findCallerAccount(ctx, accountId);
  if (!state) return { errors: [{ code: 'SERVICE_UNAVAILABLE', message: 'The opened account could not be read back.', recovery: 'transient' }] };
  if (state.status !== 'active') {
    state.status = 'active';
    await bindReportingAccountDurably(
      ctx.principal,
      state.accountId,
      reportingAccountRef(state),
      state as unknown as Record<string, unknown>,
    );
  }
  return { state };
}
