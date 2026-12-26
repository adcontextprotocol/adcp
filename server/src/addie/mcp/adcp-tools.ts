/**
 * AdCP Protocol Tools — Meta-Tool Pattern
 *
 * Three tools replace 43 individual tool definitions:
 * - ask_about_adcp_task: Search SKILL.md docs for task parameters, workflows, concepts
 * - call_adcp_task: Execute any AdCP task against an agent
 * - get_adcp_capabilities: Discover agent capabilities (unchanged)
 *
 * Task definitions live in ADCP_TASK_REGISTRY. Documentation lives in skills/adcp-{area}/SKILL.md.
 * Use debug=true to see protocol-level details (requests, responses, schema validation).
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createLogger } from '../../logger.js';

const logger = createLogger('adcp-tools');
import type { AddieTool } from '../types.js';
import type { MemberContext } from '../member-context.js';
import { AgentContextDatabase } from '../../db/agent-context-db.js';
import {
  AuthenticationRequiredError,
  isListedMode,
  type AdcpTaskName,
  type AgentClient,
  type TaskRequestFor,
} from '@adcp/sdk';
import { buildAgentOAuthAuthorizeUrl, isOAuthRequiredError } from '../../routes/helpers/agent-oauth-prompt.js';
import { isOAuthOwnerReauthorizationError } from '../../routes/helpers/oauth-error-detection.js';
import { TRAINING_AGENT_HOSTNAMES } from '../../training-agent/config.js';
import {
  PROPOSAL_NEGOTIATION_PROFILES,
  TRAINING_AGENT_CURRENT_ADCP_VERSION,
  type TrainingContext,
  type ProposalNegotiationProfile,
} from '../../training-agent/types.js';
import { agentConfigAuthFields, assertOwnerOAuthReady, type SdkAuth } from '../../services/sdk-auth-adapter.js';
import {
  ADDIE_TRANSIENT_TRANSPORT_ERROR_CODE,
  withSdkSafeTransport,
} from '../../utils/sdk-safe-fetch.js';
import type { StructuredToolResult, ToolHandlerResult, ToolResultStatus, ToolErrorCategory } from '../tool-result-contract.js';
import { isMutatingTool, validateKeyFormat } from '../../training-agent/idempotency.js';

// Tool handler type (matches claude-client.ts internal type)
type ToolHandler = (input: Record<string, unknown>) => Promise<ToolHandlerResult>;

const TRANSIENT_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
]);
const MAX_TRANSIENT_RETRY_DELAY_MS = 2_000;

export class AdcpTransientRetryExhaustedError extends Error {
  readonly attempts = 2;
  constructor(readonly failure: unknown) {
    super('AdCP transient transport retry exhausted');
    this.name = 'AdcpTransientRetryExhaustedError';
  }
}

function safeErrorMetadata(error: unknown): { code?: string; status?: number; retryAfterMs?: number } {
  if (error instanceof AdcpTransientRetryExhaustedError) return safeErrorMetadata(error.failure);
  if (!error || typeof error !== 'object') return {};
  const candidate = error as Record<string, unknown>;
  const code = typeof candidate.code === 'string' ? candidate.code : undefined;
  const status = typeof candidate.status === 'number'
    ? candidate.status
    : typeof candidate.statusCode === 'number' ? candidate.statusCode : undefined;
  const retryAfterSeconds = typeof candidate.retryAfter === 'number'
    ? candidate.retryAfter
    : typeof candidate.retryAfter === 'string' && /^\d+(?:\.\d+)?$/.test(candidate.retryAfter)
      ? Number(candidate.retryAfter)
      : undefined;
  const retryAfterMs = typeof candidate.retryAfterMs === 'number'
    ? candidate.retryAfterMs
    : retryAfterSeconds === undefined ? undefined : retryAfterSeconds * 1_000;
  return { code, status, retryAfterMs };
}

export function isTypedTransientAdcpFailure(error: unknown): boolean {
  if (error instanceof AdcpTransientRetryExhaustedError) return isTypedTransientAdcpFailure(error.failure);
  const { code, status } = safeErrorMetadata(error);
  return code === ADDIE_TRANSIENT_TRANSPORT_ERROR_CODE
    || (code !== undefined && TRANSIENT_CODES.has(code))
    || status === 429 || status === 502 || status === 503 || status === 504;
}

interface SdkTransientTransportResultMetadata {
  retryAfterMs?: number;
}

/**
 * @adcp/sdk converts most protocol-dispatch exceptions into failed TaskResults.
 * Retry only the private marker installed by our safe-fetch boundary; a seller
 * protocol error with `recovery: transient` remains model-visible and is never
 * automatically replayed here.
 */
export function typedSdkTransientTransportResult(
  result: unknown,
): SdkTransientTransportResultMetadata | null {
  if (!result || typeof result !== 'object') return null;
  const candidate = result as Record<string, unknown>;
  if (candidate.success !== false || !candidate.adcpError || typeof candidate.adcpError !== 'object') {
    return null;
  }
  const adcpError = candidate.adcpError as Record<string, unknown>;
  if (
    adcpError.code !== ADDIE_TRANSIENT_TRANSPORT_ERROR_CODE
    || adcpError.recovery !== 'transient'
  ) return null;
  const retryAfterMs = typeof adcpError.retryAfterMs === 'number'
    ? adcpError.retryAfterMs
    : undefined;
  return { ...(retryAfterMs !== undefined && { retryAfterMs }) };
}

function adcpRetryIsFenced(task: string, params: Record<string, unknown>): boolean {
  return !isMutatingTool(task) || validateKeyFormat(params.idempotency_key);
}

export async function executeWithTransientAdcpRetry<T>(options: {
  task: string;
  params: Record<string, unknown>;
  execute: () => Promise<T>;
  sleep?: (delayMs: number) => Promise<void>;
}): Promise<{ value: T; attempts: number }> {
  const safeToRetry = adcpRetryIsFenced(options.task, options.params);
  const sleep = options.sleep ?? (delayMs => new Promise(resolve => setTimeout(resolve, delayMs)));
  let value: T;
  try {
    value = await options.execute();
  } catch (error) {
    if (!safeToRetry || !isTypedTransientAdcpFailure(error)) throw error;
    const requestedDelay = safeErrorMetadata(error).retryAfterMs ?? 250;
    if (!Number.isFinite(requestedDelay) || requestedDelay < 0 || requestedDelay > MAX_TRANSIENT_RETRY_DELAY_MS) throw error;
    await sleep(requestedDelay);
    try {
      return { value: await options.execute(), attempts: 2 };
    } catch (retryError) {
      throw new AdcpTransientRetryExhaustedError(retryError);
    }
  }

  const resultFailure = typedSdkTransientTransportResult(value);
  if (!safeToRetry || !resultFailure) return { value, attempts: 1 };
  const requestedDelay = resultFailure.retryAfterMs ?? 250;
  if (!Number.isFinite(requestedDelay) || requestedDelay < 0 || requestedDelay > MAX_TRANSIENT_RETRY_DELAY_MS) {
    return { value, attempts: 1 };
  }
  await sleep(requestedDelay);
  try {
    return { value: await options.execute(), attempts: 2 };
  } catch (retryError) {
    throw new AdcpTransientRetryExhaustedError(retryError);
  }
}

function structuredAdcpResult(options: {
  status: ToolResultStatus;
  operation: string;
  modelContext: string;
  userSummary: string;
  code?: string;
  category?: ToolErrorCategory;
  retryable?: boolean;
  retryAfterMs?: number;
  attempts?: number;
}): StructuredToolResult {
  return {
    status: options.status,
    model_context: options.modelContext,
    user_summary: options.userSummary,
    telemetry: {
      operation: options.operation,
      ...(options.code && { error_code: options.code }),
      ...(options.category && { error_category: options.category }),
      ...(options.retryable !== undefined && { retryable: options.retryable }),
      ...(options.retryAfterMs !== undefined && { retry_after_ms: options.retryAfterMs }),
      attempts: options.attempts ?? 1,
    },
  };
}

function safeProtocolJson(value: unknown): string {
  const redact = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(redact);
    if (typeof input === 'string') {
      return input
        .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
        .replace(/([?&](?:access_token|token|api_key|key|secret)=)[^&\s]+/gi, '$1[redacted]')
        .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted-jwt]');
    }
    if (!input || typeof input !== 'object') return input;
    return Object.fromEntries(Object.entries(input as Record<string, unknown>).map(([key, item]) => [
      key,
      /token|authorization|cookie|secret|credential|api[_-]?key/i.test(key) ? '[redacted]' : redact(item),
    ]));
  };
  return JSON.stringify(redact(value), null, 2);
}

/**
 * Retry advice for a rejected state-changing call, keyed on AdCP
 * `mutation_outcome`. Only `not_applied` confirms nothing was written; an absent
 * or unrecognized value is as ambiguous as `unknown`.
 */
function mutationRetryGuidance(outcomes: unknown[]): string {
  return outcomes.length > 0 && outcomes.every(outcome => outcome === 'not_applied')
    ? 'The request was not applied. A corrected request is a new request: send it with a fresh idempotency_key. Reuse the key only to resend the identical request.'
    : 'It is not confirmed whether the request applied. Keep the same idempotency_key and do not change the request: read current state first, and resend only the identical request. Once current state shows it did not apply, send a corrected request with a fresh idempotency_key.';
}

/** Classify domain errors independently of transport success, for every task. */
export function adcpTaskResponse(task: string, data: unknown, sandbox = false, attempts = 1): StructuredToolResult {
  const payload = data && typeof data === 'object' ? data as Record<string, unknown> : {};
  // Submitted envelopes may carry advisory errors. They confirm acceptance,
  // never completion; the terminal task result still needs to be retrieved.
  const submitted = payload.status === 'submitted' && typeof payload.task_id === 'string' && payload.task_id.length > 0;
  const errors = Array.isArray(payload.errors) ? payload.errors : [];
  if (errors.length > 0 && !submitted) {
    const code = typeof errors[0]?.code === 'string' ? errors[0].code : 'ADCP_PROTOCOL_ERROR';
    return structuredAdcpResult({
      status: 'error', operation: task, code, category: 'protocol', retryable: false, attempts,
      modelContext: `Task ${task} returned a protocol error. Do not claim or teach successful completion. Preserve any partial results and report the errors.\nResponse:\n${safeProtocolJson(data)}\nRecovery: inspect all errors and details. ${mutationRetryGuidance(errors.map(error => error?.mutation_outcome))}`,
      userSummary: 'The agent returned protocol errors. The operation is not confirmed as successful.',
    });
  }
  return structuredAdcpResult({
    status: 'ok', operation: task, attempts,
    modelContext: submitted
      ? `Task ${task} was submitted, not completed. Follow up using task_id; surface any advisories.\nResponse:\n${safeProtocolJson(data)}`
      : `Task ${task} returned a response${sandbox ? ' (sandbox)' : ''}. Inspect per-item outcomes before claiming success; a batch may include failures.\nResponse:\n${safeProtocolJson(data)}`,
    userSummary: submitted ? 'The task was submitted; completion is pending.' : 'The agent returned a task result.',
  });
}

/**
 * Base URL for OAuth redirect URLs
 * Uses BASE_URL env var in production, falls back to localhost for development
 */
function getBaseUrl(): string {
  if (process.env.BASE_URL) {
    return process.env.BASE_URL;
  }
  const port = process.env.PORT || process.env.CONDUCTOR_PORT || '3000';
  return `http://localhost:${port}`;
}

// ============================================
// TASK REGISTRY
// ============================================

type ProtocolArea = 'media-buy' | 'creative' | 'signals' | 'governance' | 'si' | 'brand-protocol';

interface AdcpTaskMeta {
  area: ProtocolArea;
  description: string;
  validate?: (params: Record<string, unknown>) => string | null;
}

const DOMAIN_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const BRAND_ID_PATTERN = /^[a-z0-9_]+$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{16,255}$/;
const BRAND_REF_PROPERTIES = new Set([
  'domain',
  'brand_id',
  'industries',
  'data_subject_contestation',
  'brand_kit_override',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateIdempotencyKey(params: Record<string, unknown>): string | null {
  if (typeof params.idempotency_key !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(params.idempotency_key)) {
    return 'idempotency_key is required and must be 16-255 characters matching [A-Za-z0-9_.:-].';
  }
  return null;
}

export function validateGetProductsParams(params: Record<string, unknown>): string | null {
  const keyError = validateIdempotencyKey(params);
  if (keyError) return keyError;
  const mode = params.buying_mode;
  if (mode !== 'brief' && mode !== 'refine' && !isListedMode(mode)) {
    return 'buying_mode is required and must be "brief", "wholesale" ("listed" in AdCP 4.0), or "refine".';
  }
  const hasBrief = typeof params.brief === 'string' && params.brief.trim().length > 0;
  const hasRefine = Array.isArray(params.refine) && params.refine.length > 0;
  if (mode === 'brief' && !hasBrief) return 'brief is required when buying_mode is "brief".';
  if (mode !== 'brief' && params.brief !== undefined) return `brief is not allowed when buying_mode is "${String(mode)}".`;
  if (mode === 'refine' && !hasRefine) return 'refine is required and must be a non-empty array when buying_mode is "refine".';
  if (mode !== 'refine' && params.refine !== undefined) return `refine is not allowed when buying_mode is "${String(mode)}".`;
  return null;
}

function validateTotalBudget(totalBudget: unknown): string | null {
  if (!isRecord(totalBudget)) {
    return 'total_budget must be an object with amount and currency.';
  }
  const extra = Object.keys(totalBudget).filter((key) => !['amount', 'currency'].includes(key));
  if (extra.length > 0) {
    return `total_budget must not include additional fields: ${extra.join(', ')}.`;
  }
  if (typeof totalBudget.amount !== 'number' || totalBudget.amount < 0) {
    return 'total_budget.amount must be a non-negative number.';
  }
  if (typeof totalBudget.currency !== 'string' || totalBudget.currency.trim() === '') {
    return 'total_budget.currency must be a non-empty string.';
  }
  return null;
}

export function validateAccountRefParam(account: unknown): string | null {
  if (!isRecord(account)) {
    return 'account is required and must be an object: { account_id } OR { brand: { domain }, operator: "operator.example" }.';
  }

  const hasAccountId = account.account_id !== undefined;
  const hasNaturalKey =
    account.brand !== undefined ||
    account.operator !== undefined ||
    account.sandbox !== undefined;

  if (hasAccountId && hasNaturalKey) {
    if (account.sandbox !== undefined && account.brand === undefined && account.operator === undefined) {
      return 'account.sandbox is only valid with the natural-key AccountRef: { brand: { domain }, operator: "operator.example", sandbox?: true }.';
    }
    return 'account must use exactly one AccountRef variant: { account_id } OR { brand: { domain }, operator: "operator.example" }. Do not combine account_id with brand/operator/sandbox.';
  }

  if (hasAccountId) {
    if (typeof account.account_id !== 'string' || account.account_id.trim() === '') {
      return 'account.account_id must be a non-empty string.';
    }
    const extra = Object.keys(account).filter((key) => key !== 'account_id');
    if (extra.length > 0) {
      return `account with account_id must not include additional fields: ${extra.join(', ')}.`;
    }
    return null;
  }

  if (!isRecord(account.brand)) {
    return 'account.brand must be an object with domain: { brand: { domain: "brand.example" }, operator: "operator.example" }.';
  }
  const brandExtra = Object.keys(account.brand).filter((key) => !BRAND_REF_PROPERTIES.has(key));
  if (brandExtra.length > 0) {
    return `account.brand contains fields not allowed by BrandRef: ${brandExtra.join(', ')}.`;
  }
  if (typeof account.brand.domain !== 'string' || !DOMAIN_PATTERN.test(account.brand.domain)) {
    return 'account.brand.domain must be a valid lowercase domain.';
  }
  if (account.brand.brand_id !== undefined && (typeof account.brand.brand_id !== 'string' || !BRAND_ID_PATTERN.test(account.brand.brand_id))) {
    return 'account.brand.brand_id must be a lowercase alphanumeric string with underscores only.';
  }
  if (account.brand.industries !== undefined && (!Array.isArray(account.brand.industries) || !account.brand.industries.every((value) => typeof value === 'string'))) {
    return 'account.brand.industries must be an array of strings when present.';
  }
  if (account.brand.data_subject_contestation !== undefined && !isRecord(account.brand.data_subject_contestation)) {
    return 'account.brand.data_subject_contestation must be an object when present.';
  }
  if (account.brand.brand_kit_override !== undefined && !isRecord(account.brand.brand_kit_override)) {
    return 'account.brand.brand_kit_override must be an object when present.';
  }
  if (Array.isArray(account.operator)) {
    return 'account.operator must be a string domain, not an array. Use "operator.example", not ["operator.example"].';
  }
  if (typeof account.operator !== 'string' || !DOMAIN_PATTERN.test(account.operator)) {
    return 'account.operator must be a valid lowercase domain string.';
  }
  if (account.sandbox !== undefined && typeof account.sandbox !== 'boolean') {
    return 'account.sandbox must be a boolean when present.';
  }
  const extra = Object.keys(account).filter((key) => !['brand', 'operator', 'sandbox'].includes(key));
  if (extra.length > 0) {
    return `natural-key account must not include additional fields: ${extra.join(', ')}.`;
  }
  return null;
}

export const ADCP_TASK_REGISTRY: Record<string, AdcpTaskMeta> = {
  // Media Buy
  list_products: {
    area: 'media-buy',
    description: 'List versioned published offers without asking the seller to construct a plan',
  },
  request_proposals: {
    area: 'media-buy',
    description: 'Ask a seller to create immutable draft media plans from a campaign brief',
    validate: validateIdempotencyKey,
  },
  refine_proposals: {
    area: 'media-buy',
    description: 'Create immutable proposal revisions or finalize drafts into inventory holds',
    validate: validateIdempotencyKey,
  },
  decline_proposals: {
    area: 'media-buy',
    description: 'Terminally decline immutable proposals and record structured disposition feedback',
    validate: validateIdempotencyKey,
  },
  buy_products: {
    area: 'media-buy',
    description: 'Buy exact published offers using their feed and pricing versions',
    validate: validateIdempotencyKey,
  },
  accept_proposal: {
    area: 'media-buy',
    description: 'Accept a committed proposal hold into a new, amended, or canceled MediaBuy',
    validate: validateIdempotencyKey,
  },
  control_media_buy: {
    area: 'media-buy',
    description: 'Apply revision-checked operational controls inside accepted commercial terms',
    validate: validateIdempotencyKey,
  },
  get_products: {
    area: 'media-buy',
    description: 'Discover advertising products from a sales agent using natural language briefs',
    validate: validateGetProductsParams,
  },
  create_media_buy: {
    area: 'media-buy',
    description: 'Create an advertising campaign from selected products',
    validate: (params) => {
      const idempotencyError = validateIdempotencyKey(params);
      if (idempotencyError) return idempotencyError;
      const accountError = validateAccountRefParam(params.account);
      if (accountError) return accountError;
      if (!params.brand) return 'brand is required (with domain).';
      if (params.packages !== undefined && !Array.isArray(params.packages)) return 'packages must be a non-empty array when provided.';
      if (Array.isArray(params.packages) && params.packages.length === 0) return 'packages must be a non-empty array when provided.';
      if (params.proposal_id !== undefined && (typeof params.proposal_id !== 'string' || params.proposal_id.length === 0)) return 'proposal_id must be a non-empty string when provided.';
      const hasPackages = Array.isArray(params.packages) && params.packages.length > 0;
      const hasProposal = typeof params.proposal_id === 'string' && params.proposal_id.length > 0;
      if (!hasPackages && !hasProposal) return 'Either packages array or proposal_id must be provided.';
      if (hasPackages && hasProposal) return 'Use either packages array or proposal_id + total_budget, not both.';
      if (!hasProposal && params.total_budget !== undefined) return 'total_budget is only valid with proposal_id.';
      if (hasProposal && params.total_budget === undefined) return 'total_budget is required when proposal_id is provided.';
      if (params.total_budget !== undefined) {
        const totalBudgetError = validateTotalBudget(params.total_budget);
        if (totalBudgetError) return totalBudgetError;
      }
      if (typeof params.start_time !== 'string' || !params.start_time) return 'start_time must be "asap" or an ISO 8601 datetime string.';
      if (typeof params.end_time !== 'string' || !params.end_time) return 'end_time must be an ISO 8601 datetime string.';
      return null;
    },
  },
  sync_creatives: {
    area: 'media-buy',
    description: 'Upload and manage creative assets for a campaign',
    validate: (params) => {
      if (!params.creatives || !Array.isArray(params.creatives)) return 'creatives array is required.';
      return null;
    },
  },
  sync_catalogs: { area: 'media-buy', description: 'Sync product catalogs, store locations, job postings, and other structured feeds to a seller account' },
  list_creative_formats: { area: 'media-buy', description: 'Deprecated 3.x named-format compatibility task; new workflows use get_products format_options or get_adcp_capabilities creative.supported_formats' },
  get_media_buys: { area: 'media-buy', description: 'Retrieve media buy state: status, valid_actions, creative approvals, pending formats' },
  get_media_buy_delivery: { area: 'media-buy', description: 'Retrieve performance metrics for a campaign' },
  update_media_buy: {
    area: 'media-buy',
    description: 'Modify an existing media buy (dates, pause/resume, cancel, budget, targeting, creatives)',
    validate: (params) => {
      const idempotencyError = validateIdempotencyKey(params);
      if (idempotencyError) return idempotencyError;
      const accountError = validateAccountRefParam(params.account);
      if (accountError) return accountError;
      if (!params.media_buy_id) return 'media_buy_id is required to identify the media buy to update.';
      return null;
    },
  },
  list_creatives: { area: 'media-buy', description: 'Query and search the creative library with filtering, sorting, and pagination' },
  provide_performance_feedback: { area: 'media-buy', description: 'Share performance outcomes with publishers to enable optimization' },

  // Creative
  build_creative: { area: 'creative', description: 'Generate a creative from a brief or transform an existing creative to a different format' },
  preview_creative: {
    area: 'creative',
    description: 'Generate visual previews of creative manifests',
    validate: (params) => {
      if (!params.request_type) return 'request_type is required (single, batch, or variant).';
      if (params.request_type === 'single' && !params.creative_manifest) return 'creative_manifest is required for single mode.';
      if (params.request_type === 'batch' && !params.requests) return 'requests array is required for batch mode.';
      if (params.request_type === 'variant' && !params.variant_id) return 'variant_id is required for variant mode.';
      return null;
    },
  },
  get_creative_delivery: { area: 'creative', description: 'Retrieve variant-level creative delivery data from a creative agent' },

  // Signals
  get_signals: { area: 'signals', description: 'Discover audience signals using natural language' },
  activate_signal: { area: 'signals', description: 'Activate a signal for use on a specific platform or agent' },

  // Governance — Property Lists
  create_property_list: {
    area: 'governance',
    description: 'Create a property list for brand safety and inventory targeting',
    validate: (params) => {
      if (!params.name) return 'name is required.';
      return null;
    },
  },
  update_property_list: { area: 'governance', description: 'Modify an existing property list' },
  get_property_list: { area: 'governance', description: 'Retrieve a property list with optional resolution of filters' },
  list_property_lists: { area: 'governance', description: 'List all property lists accessible to the authenticated principal' },
  delete_property_list: { area: 'governance', description: 'Delete a property list' },

  // Governance — Collection Lists
  create_collection_list: { area: 'governance', description: 'Create a collection list for program-level brand safety' },
  update_collection_list: { area: 'governance', description: 'Modify an existing collection list' },
  get_collection_list: { area: 'governance', description: 'Retrieve a collection list with optional resolution' },
  list_collection_lists: { area: 'governance', description: 'List all collection lists accessible to the authenticated principal' },
  delete_collection_list: { area: 'governance', description: 'Delete a collection list' },

  // Governance — Content Standards
  create_content_standards: {
    area: 'governance',
    description: 'Create content standards (brand safety rules) for campaign compliance',
    validate: (params) => {
      const scope = params.scope as { languages_any?: unknown } | undefined;
      if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return 'scope is required (object with languages_any, optional countries_all/channels_any/description).';
      if (!Array.isArray(scope.languages_any) || scope.languages_any.length === 0) return 'scope.languages_any is required (non-empty array of language codes).';
      const hasPolicy = typeof params.policy === 'string' && params.policy.length > 0;
      const hasPolicies = Array.isArray(params.policies) && params.policies.length > 0;
      const hasRegistryIds = Array.isArray(params.registry_policy_ids) && params.registry_policy_ids.length > 0;
      if (!hasPolicy && !hasPolicies && !hasRegistryIds) return "at least one of 'policy', 'policies', or 'registry_policy_ids' is required.";
      return null;
    },
  },
  get_content_standards: { area: 'governance', description: 'Retrieve content standards by ID' },
  update_content_standards: { area: 'governance', description: 'Modify existing content standards' },
  list_content_standards: { area: 'governance', description: 'List all content standards accessible to the authenticated principal' },
  calibrate_content: { area: 'governance', description: 'Test content samples against content standards to validate configuration' },
  get_media_buy_artifacts: { area: 'governance', description: 'Get creative artifacts from a media buy for compliance review' },
  validate_content_delivery: { area: 'governance', description: 'Validate delivered content against content standards' },

  // Sponsored Intelligence (SI)
  si_initiate_session: {
    area: 'si',
    description: 'Start a conversational session with a brand agent',
    validate: (params) => {
      const idempotencyError = validateIdempotencyKey(params);
      if (idempotencyError) return idempotencyError;
      if (typeof params.intent !== 'string' || !params.intent.trim()) return 'intent is required.';
      if (
        typeof params.identity !== 'object'
        || params.identity === null
        || typeof (params.identity as Record<string, unknown>).consent_granted !== 'boolean'
      ) {
        return 'identity.consent_granted must be a boolean.';
      }
      return null;
    },
  },
  si_send_message: {
    area: 'si',
    description: 'Send a message within an active SI session',
    validate: (params) => {
      const idempotencyError = validateIdempotencyKey(params);
      if (idempotencyError) return idempotencyError;
      if (!params.message && !params.action_response) return 'Either message or action_response must be provided.';
      return null;
    },
  },
  si_get_offering: { area: 'si', description: 'Get offering details and availability before initiating a session' },
  si_terminate_session: { area: 'si', description: 'End an SI session' },

  // Brand Protocol
  get_brand_identity: { area: 'brand-protocol', description: 'Get brand identity data from a brand agent' },
  get_rights: { area: 'brand-protocol', description: 'Search for licensable rights (talent, IP, content) from a brand agent' },
  acquire_rights: {
    area: 'brand-protocol',
    description: 'Acquire rights from a brand agent for a campaign',
    validate: (params) => {
      if (!params.rights_id) return 'rights_id is required (from get_rights response).';
      if (!params.pricing_option_id) return 'pricing_option_id is required.';
      if (!params.buyer) return 'buyer is required (with domain).';
      if (!params.campaign) return 'campaign is required (with description and uses).';
      return null;
    },
  },
  update_rights: { area: 'brand-protocol', description: 'Update an existing rights grant (extend dates, adjust caps, pause/resume)' },

  // Note: get_adcp_capabilities is NOT in this registry — it has its own dedicated
  // tool definition and handler. Using call_adcp_task for it would be redundant.
};

const TASK_NAMES = Object.keys(ADCP_TASK_REGISTRY);

export const CANONICAL_ADCP_TASK_NAMES = [
  'get_products',
  'list_products',
  'request_proposals',
  'refine_proposals',
  'decline_proposals',
  'buy_products',
  'accept_proposal',
  'control_media_buy',
  'create_media_buy',
  'update_media_buy',
  'sync_creatives',
  'list_creatives',
  'get_media_buys',
  'get_media_buy_delivery',
  'get_creative_delivery',
  'provide_performance_feedback',
  'get_signals',
  'activate_signal',
  'get_adcp_capabilities',
  'create_property_list',
  'get_property_list',
  'update_property_list',
  'list_property_lists',
  'delete_property_list',
  'si_get_offering',
  'si_initiate_session',
  'si_send_message',
  'si_terminate_session',
  'get_brand_identity',
] as const satisfies readonly AdcpTaskName[];

export const LEGACY_ADCP_TASK_NAMES = [
  'list_creative_formats',
  'build_creative',
  'preview_creative',
  'create_content_standards',
  'get_content_standards',
  'update_content_standards',
  'list_content_standards',
  'calibrate_content',
  'get_media_buy_artifacts',
  'validate_content_delivery',
  'get_rights',
  'acquire_rights',
  'update_rights',
] as const;

// Current protocol tasks not yet represented in the SDK's typed task map.
// These are vendor/custom from the SDK's perspective, not legacy format APIs.
export const CUSTOM_ADCP_TASK_NAMES = [
  'sync_catalogs',
  'create_collection_list',
  'update_collection_list',
  'get_collection_list',
  'list_collection_lists',
  'delete_collection_list',
] as const;

const canonicalAdcpTasks = new Set<string>(CANONICAL_ADCP_TASK_NAMES);
const legacyAdcpTasks = new Set<string>(LEGACY_ADCP_TASK_NAMES);

export type AdcpExecutionMode = 'canonical' | 'legacy' | 'custom';

export function adcpExecutionMode(task: string): AdcpExecutionMode {
  if (canonicalAdcpTasks.has(task)) return 'canonical';
  if (legacyAdcpTasks.has(task)) return 'legacy';
  return 'custom';
}

function isCanonicalAdcpTask(task: string): task is AdcpTaskName {
  return canonicalAdcpTasks.has(task);
}

function executeCanonicalAdcpTask(
  client: AgentClient,
  task: AdcpTaskName,
  params: Record<string, unknown>,
  debug: boolean,
) {
  // call_adcp_task is an untyped MCP boundary. The SDK performs the canonical
  // task-specific runtime validation and projection after this single cast.
  return client.executeTask(task, params as TaskRequestFor<typeof task>, undefined, { debug });
}

// ============================================
// SKILL.MD DOCUMENTATION LOADER
// ============================================

interface SkillSection {
  area: string;
  heading: string;
  content: string;
  keywords: string[];
}

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'shall',
  'should', 'may', 'might', 'must', 'can', 'could', 'to', 'of', 'in',
  'for', 'on', 'with', 'at', 'by', 'from', 'as', 'into', 'through',
  'during', 'before', 'after', 'about', 'between', 'out', 'up',
  'what', 'which', 'who', 'whom', 'this', 'that', 'these', 'those',
  'am', 'or', 'and', 'but', 'if', 'not', 'no', 'so', 'than', 'too',
  'very', 'just', 'how', 'i', 'me', 'my', 'we', 'our', 'you', 'your',
  'it', 'its', 'they', 'them', 'their',
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 1 && !STOP_WORDS.has(w));
}

/**
 * Locate the skills/ directory across dev (tsx watch from server/src) and
 * production (node dist/) layouts. Exported for tests.
 */
export function resolveSkillsDir(): string | null {
  // Source layout: server/src/addie/mcp → 4 ups to repo root.
  // Built layout:  dist/addie/mcp        → 3 ups to /app.
  // CWD fallback for both `npm run` and Docker `node dist/index.js`.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, '../../../../skills'),
    path.join(here, '../../../skills'),
    path.join(process.cwd(), 'skills'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch { /* not a directory; try next */ }
  }
  return null;
}

interface SkillFrontmatter {
  name?: string;
  type?: string;
}

function parseFrontmatter(raw: string): { frontmatter: SkillFrontmatter; body: string } {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n/);
  if (!match) return { frontmatter: {}, body: raw };
  const fm: SkillFrontmatter = {};
  for (const line of match[1].split('\n')) {
    const kv = line.match(/^(\w+):\s*"?([^"]*)"?\s*$/);
    if (kv) fm[kv[1] as keyof SkillFrontmatter] = kv[2].trim();
  }
  return { frontmatter: fm, body: raw.slice(match[0].length) };
}

/**
 * Map a skill's frontmatter to a search area.
 * - `type: cross-cutting` → 'buyer' (the cross-cutting buyer skill)
 * - `name: adcp-<X>`      → '<X>'   (per-protocol skills)
 * - otherwise              → null (skip — not an AdCP skill)
 */
function areaForSkill(fm: SkillFrontmatter): string | null {
  if (fm.type === 'cross-cutting') return 'buyer';
  if (fm.name?.startsWith('adcp-')) return fm.name.slice('adcp-'.length);
  return null;
}

function loadSkillDocs(): SkillSection[] {
  const sections: SkillSection[] = [];
  const skillsDir = resolveSkillsDir();

  if (!skillsDir) {
    logger.warn({ cwd: process.cwd() }, 'Could not locate skills directory');
    return sections;
  }

  let dirs: string[];
  try {
    dirs = fs.readdirSync(skillsDir).filter(d =>
      fs.statSync(path.join(skillsDir, d)).isDirectory()
    );
  } catch {
    logger.warn({ skillsDir }, 'Could not read skills directory');
    return sections;
  }

  for (const dir of dirs) {
    const skillPath = path.join(skillsDir, dir, 'SKILL.md');
    let raw: string;
    try {
      raw = fs.readFileSync(skillPath, 'utf-8');
    } catch {
      continue;
    }

    const { frontmatter, body: content } = parseFrontmatter(raw);
    const area = areaForSkill(frontmatter);
    if (!area) continue;

    // Split by ## and ### headings
    const lines = content.split('\n');
    let currentHeading = area;
    let currentContent: string[] = [];

    for (const line of lines) {
      const headingMatch = line.match(/^#{2,3}\s+(.+)/);
      if (headingMatch) {
        // Save previous section
        if (currentContent.length > 0) {
          const text = currentContent.join('\n').trim();
          if (text) {
            sections.push({
              area,
              heading: currentHeading,
              content: text,
              keywords: tokenize(`${currentHeading} ${text}`),
            });
          }
        }
        currentHeading = headingMatch[1];
        currentContent = [];
      } else {
        currentContent.push(line);
      }
    }

    // Save last section
    if (currentContent.length > 0) {
      const text = currentContent.join('\n').trim();
      if (text) {
        sections.push({
          area,
          heading: currentHeading,
          content: text,
          keywords: tokenize(`${currentHeading} ${text}`),
        });
      }
    }
  }

  return sections;
}

// Load once at module init
const skillSections = loadSkillDocs();

function searchSkillDocs(question: string): string {
  const queryTokens = tokenize(question);

  if (queryTokens.length === 0) {
    return formatAvailableAreas();
  }

  // Score each section by keyword overlap
  const scored = skillSections.map(section => {
    let score = 0;
    for (const qt of queryTokens) {
      for (const kw of section.keywords) {
        if (kw === qt) { score += 3; break; }
        if (kw.includes(qt) || qt.includes(kw)) { score += 1; break; }
      }
      // Bonus for heading match
      if (section.heading.toLowerCase().includes(qt)) score += 5;
    }
    return { section, score };
  });

  // Filter and sort
  const matches = scored
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);

  if (matches.length === 0) {
    return formatAvailableAreas();
  }

  // Build Matching Tasks section first so we can reserve space for it
  const registryMatches = TASK_NAMES.filter(name => {
    const meta = ADCP_TASK_REGISTRY[name];
    return queryTokens.some(qt =>
      name.includes(qt) || meta.description.toLowerCase().includes(qt)
    );
  });

  let registrySection = '';
  if (registryMatches.length > 0) {
    registrySection = '## Matching Tasks\n\n';
    for (const name of registryMatches) {
      registrySection += `- **${name}** (${ADCP_TASK_REGISTRY[name].area}): ${ADCP_TASK_REGISTRY[name].description}\n`;
    }
  }

  // Build response with character limit, reserving space for the buyer
  // rules preamble (always-on cross-cutting rules) and the registry section.
  const MAX_CHARS = 6000;
  const docBudget = MAX_CHARS - registrySection.length - BUYER_RULES_PREAMBLE.length;
  let result = BUYER_RULES_PREAMBLE;

  for (const { section } of matches) {
    const entry = `## ${section.heading} (${section.area})\n\n${section.content}\n\n---\n\n`;
    if (result.length + entry.length > docBudget) break;
    result += entry;
  }

  result += registrySection;
  return result.trim();
}

/**
 * Buyer-side rule preamble injected on every search response. Single source
 * of truth for the cross-cutting rules every AdCP caller must follow.
 */
const BUYER_RULES_PREAMBLE = [
  '## Buyer-side rules (apply to every AdCP call)',
  '',
  '- **idempotency_key**: REQUIRED on every mutating task (UUID). Same key resends the identical request. New key for a changed one only once the original did not apply.',
  '- **account is oneOf**: pick ONE variant — `{account_id}` OR `{brand:{domain}, operator}`. Don\'t merge fields across variants.',
  '- **brand uses {domain}**, not `{brand_id}`.',
  '- **budget is a number**; currency is implied by `pricing_option_id`.',
  '- **format identity is canonical**: use `format_kind`, `format_options`, and `format_option_refs`. Named-format `{agent_url, id}` objects are legacy compatibility only.',
  '- **Async response `{status:"submitted", task_id}`** = queued, NOT done. Poll the task_id.',
  '- **On adcp_error**: read `issues[]`. For oneOf failures, `issues[].variants[]` gives the exact valid shape — patch and retry, do not re-guess.',
  '',
  'Full skill: `skills/call-adcp-agent/SKILL.md`. Per-task shapes: search by task name below.',
  '',
  '---',
  '',
].join('\n');

function formatAvailableAreas(): string {
  const areas = new Map<string, string[]>();
  for (const [name, meta] of Object.entries(ADCP_TASK_REGISTRY)) {
    if (!areas.has(meta.area)) areas.set(meta.area, []);
    areas.get(meta.area)!.push(name);
  }

  let result = BUYER_RULES_PREAMBLE;
  result += '## Available AdCP protocol areas\n\n';
  for (const [area, tasks] of areas) {
    result += `**${area}**: ${tasks.join(', ')}\n\n`;
  }
  result += 'Ask about a specific area or task to get detailed documentation.';
  return result;
}

// ============================================
// TOOL DEFINITIONS
// ============================================

const askAboutAdcpTaskTool: AddieTool = {
  name: 'ask_about_adcp_task',
  description:
    'Search AdCP protocol documentation for task parameters, workflows, concepts, or buyer rules. Call this BEFORE call_adcp_task when you need full parameter shapes for an uncommon task, or when an adcp_error response leaves you unsure how to recover.',
  usage_hints:
    'use to look up AdCP task parameters or cross-cutting buyer rules',
  input_schema: {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        description: 'What you want to know (e.g., "how do I create a media buy?", "get_signals parameters", "what does status submitted mean", "how do I recover from oneOf validation error")',
      },
    },
    required: ['question'],
  },
};

const callAdcpTaskTool: AddieTool = {
  name: 'call_adcp_task',
  description: [
    'Execute any registered AdCP protocol task against an agent. For uncommon tasks or when unsure about parameters, call ask_about_adcp_task first.',
    'Does NOT include capability discovery — use the `get_adcp_capabilities` tool directly for that (it is not a task).',
    '',
    'Two rules a search round-trip cannot rescue you from after a mutating call:',
    '• idempotency_key: REQUIRED on every mutating task (UUID). Same key resends the identical request. New key for a changed one only once the original did not apply.',
    '• On adcp_error: read issues[].variants[] before retrying. It lists the exact valid shape — do not re-guess.',
    '',
    'Full buyer rules: ask_about_adcp_task with area="buyer".',
  ].join('\n'),
  usage_hints:
    'use when executing any AdCP protocol operation against a sales, creative, signals, governance, SI, or brand agent',
  input_schema: {
    type: 'object',
    properties: {
      agent_url: {
        type: 'string',
        description: 'The agent URL (must be HTTPS)',
      },
      task: {
        type: 'string',
        enum: TASK_NAMES,
        description: 'The AdCP task to execute',
      },
      params: {
        type: 'object',
        description: [
          'Task-specific parameters. Quick reference for common tasks:',
          '• list_products: { adcp_version, adcp_major_version: 3, account?, brand?, criteria?, cursor?, max_results? }',
          '• request_proposals: { adcp_version, adcp_major_version: 3, idempotency_key, brand: { domain }, brief, criteria? }',
          '• refine_proposals: { adcp_version, adcp_major_version: 3, idempotency_key, refinements: [{ proposal_id, action: "revise" | "finalize", ... }] }',
          '• decline_proposals: { adcp_version, adcp_major_version: 3, idempotency_key, declines: [{ proposal_id, reason, detail? }] }',
          '• buy_products: { adcp_version, adcp_major_version: 3, idempotency_key, account, brand?, feed_version, pricing_version?, purchases: [...], start_time: "asap" | ISO-8601, end_time: ISO-8601 }',
          '• accept_proposal: { adcp_version, adcp_major_version: 3, idempotency_key, account, proposal_id, proposal_terms_digest }',
          '• control_media_buy: { adcp_version, adcp_major_version: 3, idempotency_key, account, media_buy_id, revision, ...control }',
          '• get_products: prefer the typed call_adcp_get_products tool. This adapter requires a stable idempotency_key. brief is required only in "brief" mode and forbidden in "wholesale"/"refine"; refine is required only in "refine" mode.',
          '• create_media_buy: { idempotency_key, account: { account_id } OR { brand:{domain}, operator: "operator.example" }, brand: { domain }, packages: [...] OR proposal_id + total_budget, start_time: "asap" | "2024-06-01T00:00:00Z", end_time: "2024-06-30T23:59:59Z" }',
          '• update_media_buy: { idempotency_key, account: { account_id } OR { brand:{domain}, operator }, media_buy_id, paused?, canceled?, packages?: [{ package_id, budget? }] }',
          '• sync_creatives: { idempotency_key, creatives: [{ creative_id, format_kind, format_option_ref?, assets }], assignments? }',
          '• build_creative: { message, target_capability_id, brand?: { domain } }',
          '• get_signals: { signal_spec, destinations?, countries? }',
          '• activate_signal: { idempotency_key, signal_agent_segment_id, destinations: [{type, ...}] }',
          'For other tasks, call ask_about_adcp_task first.',
        ].join('\n'),
      },
      debug: {
        type: 'boolean',
        description: 'Enable debug logging to see protocol-level details',
      },
    },
    required: ['agent_url', 'task'],
  },
};

const callAdcpGetProductsTool: AddieTool = {
  name: 'call_adcp_get_products',
  replaySafety: 'external_read',
  description: [
    'Execute get_products with a machine-checkable request shape.',
    'idempotency_key is required by this adapter; it is reused only to resend the identical request.',
    'For buying_mode="brief", provide brief and omit refine. For "wholesale", omit both brief and refine. For "refine", provide refine and omit brief.',
  ].join('\n'),
  usage_hints: 'use instead of call_adcp_task for get_products product discovery',
  input_schema: {
    type: 'object',
    properties: {
      agent_url: { type: 'string', description: 'The HTTPS agent URL' },
      idempotency_key: { type: 'string', minLength: 16, maxLength: 255, pattern: '^[A-Za-z0-9_.:-]+$', description: 'Caller-created stable key; reuse only to resend the identical request.' },
      buying_mode: { type: 'string', enum: ['brief', 'wholesale', 'refine'] },
      brief: { type: 'string', description: 'Required only for brief mode; omit for wholesale/refine.' },
      refine: { type: 'array', minItems: 1, items: { type: 'object' }, description: 'Non-empty change-request array required only for refine mode; omit for brief/wholesale.' },
      brand: { type: 'object' },
      acceptance_context: { type: 'object' },
      catalog: { type: 'object' },
      account: { type: 'object' },
      preferred_delivery_types: { type: 'array', minItems: 1, items: { type: 'string' } },
      filters: { type: 'object' },
      targeting_overlay: { type: 'object' },
      media_buy_frequency_cap: { type: 'object' },
      required_overlay_support: { type: 'object' },
      required_media_buy_support: { type: 'object' },
      property_list: { type: 'object' },
      fields: { type: 'array', minItems: 1, items: { type: 'string' } },
      time_budget: { type: 'string', description: 'ISO 8601 duration budget.' },
      push_notification_config: { type: 'object' },
      pagination: { type: 'object' },
      if_wholesale_feed_version: { type: 'string' },
      if_pricing_version: { type: 'string' },
      context: { type: 'object' },
      required_policies: { type: 'array', items: { type: 'string' } },
      ext: { type: 'object' },
      adcp_version: { type: 'string' },
      adcp_major_version: { type: 'integer' },
      debug: { type: 'boolean' },
    },
    required: ['agent_url', 'idempotency_key', 'buying_mode'],
    additionalProperties: false,
  },
};

const getAdcpCapabilitiesTool: AddieTool = {
  name: 'get_adcp_capabilities',
  description:
    'Discover an agent\'s AdCP protocol support and capabilities. Returns supported tasks, domains, features, and configuration.',
  usage_hints:
    'use to discover an agent\'s supported tasks and features — call this tool directly, NOT via call_adcp_task',
  input_schema: {
    type: 'object',
    properties: {
      agent_url: {
        type: 'string',
        description: 'The agent URL to query (must be HTTPS)',
      },
      debug: { type: 'boolean' },
      adcp_version: {
        type: 'string',
        description: 'Optional release pin, for example "3.3"',
      },
      adcp_major_version: {
        type: 'integer',
        description: 'Deprecated compatibility selector; send 3 alongside a 3.x adcp_version when required by the peer',
      },
    },
    required: ['agent_url'],
  },
};

// ============================================
// ALL ADCP TOOLS
// ============================================

export const ADCP_TOOLS: AddieTool[] = [
  askAboutAdcpTaskTool,
  callAdcpTaskTool,
  callAdcpGetProductsTool,
  getAdcpCapabilitiesTool,
];

export interface AdcpToolAccess {
  /** Restrict protocol execution to the embedded public training agent. */
  trainingAgentOnly?: boolean;
  /** Trusted server-generated partition for anonymous training-agent state. */
  trainingPrincipal?: string;
}

// ============================================
// TOOL HANDLERS
// ============================================

/**
 * Create handlers for AdCP protocol tools.
 * These wrap the AdCPClient to execute tasks with proper parameter mapping.
 */
export function createAdcpToolHandlers(
  memberContext: MemberContext | null,
  trainingModuleContext?: { moduleId?: string },
  access: AdcpToolAccess = {},
): Map<string, ToolHandler> {
  const handlers = new Map<string, ToolHandler>();
  const agentContextDb = new AgentContextDatabase();

  // Helper to get auth credentials for an agent (checks OAuth first, then static token)
  async function getAuthInfo(agentUrl: string): Promise<SdkAuth | undefined> {
    const organizationId = memberContext?.organization?.workos_organization_id;
    if (!organizationId) return undefined;

    try {
      // Preserve this tool's established OAuth-first precedence while passing
      // the full refresh shape to the SDK. A saved static token remains the
      // fallback when no usable OAuth grant exists.
      const context = await agentContextDb.getByOrgAndUrl(organizationId, agentUrl);
      if (context?.has_oauth_token) {
        const tokens = await agentContextDb.getOAuthTokensByOrgAndUrl(organizationId, agentUrl);
        if (tokens?.access_token) {
          const refreshToken = tokens.refresh_token;
          const unexpired = !tokens.expires_at || tokens.expires_at.getTime() - Date.now() > 5 * 60 * 1000;
          if (refreshToken) {
            const client = await agentContextDb.getOAuthClient(context.id);
            return {
              type: 'oauth',
              tokens: {
                access_token: tokens.access_token,
                refresh_token: refreshToken,
                ...(tokens.expires_at && { expires_at: tokens.expires_at.toISOString() }),
                ...(tokens.issuer !== undefined && { issuer: tokens.issuer }),
              },
              ...(client && {
                client: {
                  client_id: client.client_id,
                  ...(client.client_secret && { client_secret: client.client_secret }),
                  ...(client.issuer !== undefined && { issuer: client.issuer }),
                },
              }),
            };
          }
          if (unexpired) return { type: 'bearer', token: tokens.access_token };
        }
      }

      if (context?.has_oauth_client_credentials) {
        const credentials = await agentContextDb.getOAuthClientCredentialsByOrgAndUrl(organizationId, agentUrl);
        if (credentials) return { type: 'oauth_client_credentials', credentials };
      }

      const staticAuth = await agentContextDb.getAuthInfoByOrgAndUrl(organizationId, agentUrl);
      if (!staticAuth) return undefined;
      if (staticAuth.authType === 'basic') {
        const decoded = Buffer.from(staticAuth.token, 'base64').toString();
        const separator = decoded.indexOf(':');
        if (separator <= 0) return undefined;
        return {
          type: 'basic',
          username: decoded.slice(0, separator),
          password: decoded.slice(separator + 1),
        };
      }
      return { type: 'bearer', token: staticAuth.token };
    } catch (error) {
      logger.debug({ error, agentUrl }, 'Failed to get auth info for agent');
      return undefined;
    }
  }

  // The training agent is served at multiple hostnames and as an internal path
  // on the main server. Recognize any of them for the in-process shortcut.
  function isTrainingAgentUrl(url: URL): boolean {
    if (TRAINING_AGENT_HOSTNAMES.has(url.hostname)) return true;
    if (!url.pathname.startsWith('/api/training-agent')) return false;
    try {
      return url.hostname === new URL(getBaseUrl()).hostname;
    } catch {
      return false;
    }
  }

  function proposalNegotiationProfileFromUrl(
    url: URL,
  ): ProposalNegotiationProfile | undefined {
    const match = url.pathname.match(
      /(?:^|\/)sales\/profiles\/([^/]+)\/mcp\/?$/,
    );
    const candidate = match?.[1];
    if (
      !candidate
      || candidate === 'ask-only'
      || !PROPOSAL_NEGOTIATION_PROFILES.includes(
        candidate as ProposalNegotiationProfile,
      )
    ) {
      return undefined;
    }
    return candidate as ProposalNegotiationProfile;
  }

  function trainingTenantFromUrl(url: URL): TrainingContext['tenantId'] {
    const tenantIds = new Set<NonNullable<TrainingContext['tenantId']>>([
      'sales',
      'signals',
      'governance',
      'creative',
      'creative-builder',
      'brand',
      'si',
    ]);
    return url.pathname
      .split('/')
      .filter(Boolean)
      .find((segment): segment is NonNullable<TrainingContext['tenantId']> => (
        tenantIds.has(segment as NonNullable<TrainingContext['tenantId']>)
      ));
  }

  // Helper to validate agent URL
  function validateAgentUrl(agentUrl: string): string | null {
    try {
      const url = new URL(agentUrl);

      // Allow the embedded training agent (same-origin or dedicated hostname)
      if (isTrainingAgentUrl(url)) {
        return null;
      }

      if (access.trainingAgentOnly) {
        return 'The anonymous demo can only call the AdCP training agent. Sign in to connect Addie to another agent.';
      }

      if (url.protocol !== 'https:') {
        return 'Agent URL must use HTTPS protocol.';
      }

      const hostname = url.hostname.toLowerCase();
      if (
        hostname === 'localhost' ||
        hostname === '127.0.0.1' ||
        hostname === '::1' ||
        hostname.endsWith('.local') ||
        hostname.endsWith('.internal') ||
        hostname.startsWith('10.') ||
        hostname.startsWith('192.168.') ||
        hostname.match(/^172\.(1[6-9]|2\d|3[01])\./) ||
        hostname === '169.254.169.254'
      ) {
        return 'Agent URL cannot point to internal or private networks.';
      }

      return null; // Valid
    } catch {
      return 'Invalid agent URL format.';
    }
  }

  // Helper to execute AdCP task
  async function executeTask(
    agentUrl: string,
    task: string,
    params: Record<string, unknown>,
    debug: boolean = false
  ): Promise<StructuredToolResult> {
    const validationError = validateAgentUrl(agentUrl);
    if (validationError) {
      return structuredAdcpResult({ status: 'invalid_input', operation: task, code: 'INVALID_AGENT_URL', category: 'validation', retryable: false, modelContext: validationError, userSummary: 'The agent URL is invalid.' });
    }
    if (access.trainingAgentOnly && !access.trainingPrincipal && task !== 'get_adcp_capabilities') {
      return structuredAdcpResult({ status: 'access_denied', operation: task, code: 'ANONYMOUS_SANDBOX_UNAVAILABLE', category: 'authorization', retryable: false, modelContext: 'The anonymous sandbox session is unavailable. Start a new chat and try again.', userSummary: 'The anonymous sandbox session is unavailable.' });
    }

    // Keep the caller-supplied key visible and stable through the training
    // shortcut, network execution, and any OAuth continuation. Hidden key
    // generation would make an ambiguous timeout impossible to retry safely.
    const requestParams = params;

    // In-process shortcut for training agent (avoids HTTP round-trip and localhost restrictions)
    try {
      const parsedUrl = new URL(agentUrl);
      if (isTrainingAgentUrl(parsedUrl)) {
        const { executeTrainingAgentTool } = await import('../../training-agent/task-handlers.js');
        const proposalNegotiationProfile = proposalNegotiationProfileFromUrl(parsedUrl);
        const tenantId = trainingTenantFromUrl(parsedUrl);
        const userId = memberContext?.workos_user?.workos_user_id;
        const memberModuleId = memberContext?.certification?.status === 'in_progress'
          ? memberContext.certification.module_id ?? undefined
          : undefined;
        const ctx = {
          mode: 'training' as const,
          userId,
          ...(access.trainingPrincipal && { principal: access.trainingPrincipal }),
          moduleId: trainingModuleContext?.moduleId ?? memberModuleId,
          ...(tenantId && { tenantId }),
          ...(proposalNegotiationProfile && { proposalNegotiationProfile }),
        };
        const trainingRequestParams = task === 'get_adcp_capabilities'
          && proposalNegotiationProfile
          && requestParams.adcp_version === undefined
          && requestParams.adcp_major_version === undefined
          ? {
              ...requestParams,
              adcp_version: TRAINING_AGENT_CURRENT_ADCP_VERSION,
              adcp_major_version: 3,
            }
          : requestParams;
        const result = await executeTrainingAgentTool(task, trainingRequestParams, ctx);
        if (!result.success) {
          return structuredAdcpResult({
            status: 'invalid_input', operation: task, code: 'TRAINING_AGENT_VALIDATION', category: 'validation', retryable: false,
            modelContext: `Task ${task} failed: ${result.error}\nRecovery: inspect adcp_error.issues[].variants[] and correct the request. ${mutationRetryGuidance(['not_applied'])}`,
            userSummary: 'The training agent rejected the request parameters.',
          });
        }
        return adcpTaskResponse(task, result.data, true);
      }
    } catch (err) {
      logger.warn({ error: err, agentUrl, task }, 'Training agent in-process shortcut failed');
      return structuredAdcpResult({
        status: 'error', operation: task, code: 'TRAINING_AGENT_EXECUTION_ERROR', category: 'application', retryable: false,
        modelContext: `The local training-agent execution for ${task} failed. Do not replay the operation automatically; preserve the same idempotency_key for manual reconciliation.`,
        userSummary: 'The training agent could not complete the request.',
      });
    }

    const authInfo = await getAuthInfo(agentUrl);

    logger.info({ agentUrl, task, hasAuth: !!authInfo, authType: authInfo?.type, debug }, `AdCP: executing ${task}`);

    try {
      await assertOwnerOAuthReady(authInfo, agentUrl);
      const { AdCPClient } = await import('@adcp/sdk');
      const { getRequestSigningProvider } = await import('../../security/gcp-kms-signer.js');

      // Sign outbound AdCP requests with the GCP KMS-backed Ed25519 key
      // when configured. Verifiers fetch the public key from
      // `${BASE_URL}/.well-known/jwks.json` (kid: aao-signing-2026-04).
      //
      // Init failures (KMS unreachable, wrong algorithm, tripwire mismatch,
      // bad SA JSON) are fail-closed: structured-log the full error for
      // operators, surface a generic message to the LLM. KMS error chains
      // include the project ID, IAM principal email, and resource paths;
      // those don't belong in the model's context window or in the tool
      // result rendered to the end user.
      let signingProvider;
      try {
        signingProvider = await getRequestSigningProvider();
      } catch (kmsErr) {
        logger.error({ err: kmsErr, agentUrl, task }, 'GCP KMS signing provider init failed');
        return structuredAdcpResult({ status: 'error', operation: task, code: 'SIGNING_CONFIGURATION', category: 'configuration', retryable: false, modelContext: 'Outbound AdCP signing is unavailable. Ask an operator to check the signing configuration.', userSummary: 'The AdCP connection is misconfigured.' });
      }

      const agentConfig = {
        id: 'target',
        name: 'target',
        agent_uri: agentUrl,
        protocol: 'mcp' as const,
        ...agentConfigAuthFields(authInfo),
        ...(signingProvider
          ? {
              request_signing: {
                kind: 'provider' as const,
                provider: signingProvider,
                agent_url: getBaseUrl(),
              },
            }
          : {}),
      };

      const multiClient = new AdCPClient(
        [agentConfig],
        withSdkSafeTransport({ debug }),
      );
      const client = multiClient.agent('target');

      const executionMode = adcpExecutionMode(task);
      const executed = await executeWithTransientAdcpRetry({
        task,
        params: requestParams,
        execute: () => isCanonicalAdcpTask(task)
          ? executeCanonicalAdcpTask(client, task, requestParams, debug)
          : executionMode === 'legacy'
            ? client.executeTaskLegacy(task, requestParams, undefined, { debug })
            : client.executeCustomTask(task, requestParams, undefined, { debug }),
      });
      const result = executed.value;

      if (!result.success) {
        if (result.debug_logs?.length) logger.debug({ agentUrl, task, debugLogCount: result.debug_logs.length }, 'AdCP protocol debug logs captured');
        const transportFailure = typedSdkTransientTransportResult(result);
        if (transportFailure) {
          const retryable = adcpRetryIsFenced(task, requestParams);
          return structuredAdcpResult({
            status: 'recoverable_error', operation: task,
            code: ADDIE_TRANSIENT_TRANSPORT_ERROR_CODE, category: 'transport', retryable,
            retryAfterMs: transportFailure.retryAfterMs, attempts: executed.attempts,
            modelContext: executed.attempts > 1
              ? `Task ${task} could not reach the agent after one bounded retry. Retry later with the identical request and idempotency_key.`
              : `Task ${task} could not reach the agent. Automatic replay was not safe; preserve the identical request and idempotency_key before retrying.`,
            userSummary: 'The agent is temporarily unreachable.',
          });
        }
        const protocolError = result.error as { code?: string } | undefined;
        return structuredAdcpResult({
          status: 'error', operation: task, code: protocolError?.code ?? 'ADCP_PROTOCOL_ERROR', category: 'protocol', retryable: false, attempts: executed.attempts,
          modelContext: `Task ${task} returned an AdCP error:\n${safeProtocolJson(result.error)}\nRecovery: inspect issues and variants. ${mutationRetryGuidance([result.adcpError?.mutation_outcome])}`,
          userSummary: 'The agent rejected the protocol request.',
        });
      }
      if (debug && result.debug_logs?.length) logger.debug({ agentUrl, task, debugLogCount: result.debug_logs.length }, 'AdCP protocol debug logs captured');
      return adcpTaskResponse(task, result.data, false, executed.attempts);
    } catch (error) {
      logger.warn({ error, agentUrl, task }, `AdCP: ${task} failed`);

      // Handle AuthenticationRequiredError from @adcp/sdk (includes OAuth metadata)
      if (isOAuthRequiredError(error)) {
        const organizationId = memberContext?.organization?.workos_organization_id;
        if (isOAuthOwnerReauthorizationError(error) || (error instanceof AuthenticationRequiredError && error.hasOAuth)) {
          const authUrl = await buildAgentOAuthAuthorizeUrl(
            agentUrl,
            organizationId,
            agentContextDb,
            { pendingTask: task, pendingParams: requestParams, authorizationError: error },
          );
          if (authUrl) {
            return structuredAdcpResult({ status: 'access_denied', operation: task, code: 'OAUTH_AUTHORIZATION_REQUIRED', category: 'authentication', retryable: false, modelContext: `${isOAuthOwnerReauthorizationError(error) ? "Saved OAuth credentials require an explicit owner sign-in. If the authorization server changed, confirm independently trusted client configuration; saved clients are not rebound automatically." : "OAuth authorization is required."} Ask the user to authorize using this one-time link, then retry ${task}: ${authUrl}`, userSummary: 'Authorize the agent, then try the request again.' });
          }
        }

        // OAuth not available or couldn't set up flow
        return structuredAdcpResult({ status: 'access_denied', operation: task, code: 'AUTHENTICATION_REQUIRED', category: 'authentication', retryable: false, modelContext: 'The agent requires authentication. Ask the user to connect or authorize the agent before retrying.', userSummary: 'Authentication is required for this agent.' });
      }
      const transient = isTypedTransientAdcpFailure(error);
      const metadata = safeErrorMetadata(error);
      return structuredAdcpResult({
        status: transient ? 'recoverable_error' : 'error', operation: task,
        code: metadata.code ?? (transient ? 'TRANSIENT_TRANSPORT_FAILURE' : 'ADCP_EXECUTION_ERROR'),
        category: transient ? 'transport' : 'application', retryable: transient,
        retryAfterMs: metadata.retryAfterMs, attempts: error instanceof AdcpTransientRetryExhaustedError ? 2 : 1,
        modelContext: transient
          ? `Task ${task} could not reach the agent after one bounded retry. Retry later with the identical request and idempotency_key.`
          : `Task ${task} failed unexpectedly. Do not retry blindly; inspect operator logs or protocol guidance. ${mutationRetryGuidance([])}`,
        userSummary: transient ? 'The agent is temporarily unreachable.' : 'The AdCP task failed.',
      });
    }
  }

  // ask_about_adcp_task handler
  handlers.set('ask_about_adcp_task', async (input: Record<string, unknown>) => {
    const question = input.question as string;
    if (!question) return '**Error:** question is required.';
    return searchSkillDocs(question);
  });

  // call_adcp_task handler
  handlers.set('call_adcp_task', async (input: Record<string, unknown>) => {
    const agentUrl = input.agent_url as string;
    const task = input.task as string;
    const params = (input.params as Record<string, unknown>) || {};
    const debug = input.debug as boolean | undefined;

    if (!agentUrl) return structuredAdcpResult({ status: 'invalid_input', operation: task || 'unknown', code: 'AGENT_URL_REQUIRED', category: 'validation', retryable: false, modelContext: 'agent_url is required.', userSummary: 'An agent URL is required.' });
    if (!task) return structuredAdcpResult({ status: 'invalid_input', operation: 'unknown', code: 'TASK_REQUIRED', category: 'validation', retryable: false, modelContext: 'task is required.', userSummary: 'An AdCP operation is required.' });

    // Defense-in-depth: fires if the MCP layer skips enum validation.
    // In well-formed requests this branch is unreachable because 'get_adcp_capabilities'
    // is not in TASK_NAMES and will be rejected by the input schema first.
    if (task === 'get_adcp_capabilities') {
      return structuredAdcpResult({ status: 'invalid_input', operation: task, code: 'USE_CAPABILITIES_TOOL', category: 'validation', retryable: false, modelContext: 'get_adcp_capabilities is a protocol handshake; use the dedicated get_adcp_capabilities tool.', userSummary: 'Use capability discovery for this request.' });
    }

    const meta = ADCP_TASK_REGISTRY[task];
    if (!meta) {
      return structuredAdcpResult({ status: 'invalid_input', operation: task, code: 'UNKNOWN_TASK', category: 'validation', retryable: false, modelContext: `Unknown task "${task}". Valid tasks: ${TASK_NAMES.join(', ')}`, userSummary: 'The requested AdCP operation is unknown.' });
    }

    if (meta.validate) {
      const error = meta.validate(params);
      if (error) return structuredAdcpResult({ status: 'invalid_input', operation: task, code: task === 'get_products' ? 'INVALID_GET_PRODUCTS_REQUEST' : 'INVALID_TASK_INPUT', category: 'validation', retryable: false, modelContext: `${error} Correct the request and, for the same logical operation, retain the caller-provided idempotency_key.`, userSummary: 'The request parameters need correction.' });
    }

    return executeTask(agentUrl, task, params, debug);
  });

  handlers.set('call_adcp_get_products', async (input: Record<string, unknown>) => {
    const agentUrl = input.agent_url as string;
    const debug = input.debug as boolean | undefined;
    const params = Object.fromEntries(Object.entries(input).filter(([key]) => !['agent_url', 'debug'].includes(key)));
    if (!agentUrl) return structuredAdcpResult({ status: 'invalid_input', operation: 'get_products', code: 'AGENT_URL_REQUIRED', category: 'validation', retryable: false, modelContext: 'agent_url is required.', userSummary: 'An agent URL is required.' });
    const error = validateGetProductsParams(params);
    if (error) return structuredAdcpResult({ status: 'invalid_input', operation: 'get_products', code: 'INVALID_GET_PRODUCTS_REQUEST', category: 'validation', retryable: false, modelContext: `${error} Correct the shape and preserve the same idempotency_key for this logical request.`, userSummary: 'The product request parameters need correction.' });
    return executeTask(agentUrl, 'get_products', params, debug);
  });

  // get_adcp_capabilities handler
  handlers.set('get_adcp_capabilities', async (input: Record<string, unknown>) => {
    const agentUrl = input.agent_url as string;
    const debug = input.debug as boolean | undefined;
    const params = {
      ...(typeof input.adcp_version === 'string' && {
        adcp_version: input.adcp_version,
      }),
      ...(typeof input.adcp_major_version === 'number' && {
        adcp_major_version: input.adcp_major_version,
      }),
    };
    return executeTask(agentUrl, 'get_adcp_capabilities', params, debug);
  });

  return handlers;
}
