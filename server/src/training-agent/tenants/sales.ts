/**
 * /sales tenant — non-guaranteed, guaranteed, fixed-rate, broadcast TV, and DOOH sales specialisms.
 *
 * Distinct platform from /signals (single-specialism per tenant). Buyers
 * call sales-track tools at this URL; signals tools live on /signals.
 */

import { z } from 'zod';
import type { TaskRegistry, TenantConfig } from '@adcp/sdk/server';
import { TOOL_INPUT_SHAPES } from '@adcp/sdk/schemas';
import {
  TrainingSalesPlatform,
  legacyGetProductsHandler,
  legacyListCreativesHandler,
  legacySyncCreativesHandler,
  reportingStatusForCustomTool,
  syncReportingReceiptsForCustomTool,
  syncReportingStatusForCustomTool,
} from '../v6-sales-platform.js';
import { getTenantSigningMaterial } from './signing.js';
import { buildSalesComplyConfig } from './comply.js';
import { listAccountChangesTool, listAccountsTool, requestAccountTool, syncGovernanceTool } from './account-tools.js';
import { listCollectionsTool } from '../collections/list-collections.js';
import { reportUsageTool } from './report-usage-tool.js';
import { validateInputTool } from './validate-input-tool.js';
import { buildCreativeTool, previewCreativeTool } from './creative-tools.js';
import { customToolFor } from './custom-tool-helper.js';
import { handleSyncCatalogs } from '../catalog-event-handlers.js';
import {
  supportsAccountChangeFeed,
  TRAINING_AGENT_REGISTERS_ACCOUNT_SURFACES_33,
  type TrainingContext,
} from '../types.js';
import { syncAgentNotificationConfigsLegacy } from '../agent-notification-configs.js';
import { getPrincipalLegacy, syncPrincipalLegacy } from '../principal.js';

const TENANT_ID = 'sales';

// sync_governance rides opts.customTools (same merge seam as /signals) until
// the SDK promotes it to a first-class AccountStore method. Every media_buy_seller
// specialism (sales-guaranteed, sales-non-guaranteed, sales-broadcast-tv,
// sales-catalog-driven, sales-social, governance-aware-seller) registers a
// governance agent on the account before spend moves, then consults it via
// check_governance during the media buy lifecycle.
const ACCOUNT_REF = z.object({
  account_id: z.string().optional(),
  brand: z.object({ domain: z.string().optional() }).passthrough().optional(),
  operator: z.string().optional(),
}).passthrough();

const GET_REPORTING_STATUS_SCHEMA = {
  account: ACCOUNT_REF,
  view: z.enum(['summary', 'periods', 'revision']),
  adcp_version: z.string().optional(),
  adcp_major_version: z.number().int().optional(),
  media_buy_ids: z.array(z.string().min(1)).min(1).max(100).optional(),
  delivery_config_ids: z.array(z.string().min(1)).min(1).max(16).optional(),
  feed_purposes: z.array(z.string()).min(1).optional(),
  period: z.object({ start: z.string(), end: z.string() }).optional(),
  health: z.array(z.string()).min(1).optional(),
  finality: z.array(z.string()).min(1).optional(),
  reporting_revision_id: z.string().min(1).max(255).optional(),
  pagination: z.any().optional(),
  context: z.any().optional(),
  ext: z.any().optional(),
};
// `tools/list` cannot see an individual request's negotiated wire version, so
// the current RC.1 surface advertises the complete Reliable Reporting input.
const RELIABLE_GET_REPORTING_STATUS_SCHEMA = {
  ...GET_REPORTING_STATUS_SCHEMA,
  changes_after: z.string().min(1).max(2048).optional(),
};

// These primitives deliberately mirror the RC.1 source schemas so the MCP
// projection cannot accept a receipt that the published contract rejects.
const RECEIPT_ID = z.string().min(16).max(255).regex(/^[A-Za-z0-9_.:-]{16,255}$/);
const REFERENCE_ID = z.string().min(1).max(255).regex(/^[A-Za-z0-9_.:-]{1,255}$/);
const CONTROL_TOTAL_NAME = z.string().min(1).max(128).regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/);
const CONTROL_TOTAL_UNIT = z.string().min(1).max(32);
const INTEGER_CONTROL_VALUE = z.string().regex(/^-?(?:0|[1-9][0-9]*)$/);
const DECIMAL_CONTROL_VALUE = z.string().regex(/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/);
const CONTROL_TOTAL = z.union([
  z.object({ name: CONTROL_TOTAL_NAME, value: INTEGER_CONTROL_VALUE, value_type: z.literal('integer'), unit: CONTROL_TOTAL_UNIT.optional() }).strict(),
  z.object({ name: CONTROL_TOTAL_NAME, value: DECIMAL_CONTROL_VALUE, value_type: z.literal('decimal'), unit: CONTROL_TOTAL_UNIT.optional() }).strict(),
]);
const UNIQUE_CONTROL_TOTALS = z.array(CONTROL_TOTAL).refine(
  values => new Set(values.map(value => JSON.stringify(value))).size === values.length,
  'observed_control_totals must be unique',
);
const REJECTION_CODES = z.array(z.string().min(1).max(128).regex(/^[A-Z][A-Z0-9_]*$/)).min(1)
  .refine(values => new Set(values).size === values.length, 'rejection_codes must be unique');
const SHA256 = z.string().regex(/^[A-Fa-f0-9]{64}$/);
const CANONICALIZATION_URI = z.string().url().regex(/^https:\/\//);
const REPORTING_RECEIPT = z.object({
  reporting_receipt_id: RECEIPT_ID, reporting_obligation_id: REFERENCE_ID,
  reporting_revision_id: REFERENCE_ID, reporting_materialization_id: REFERENCE_ID,
  status: z.enum(['accepted', 'rejected']), verification_profile: z.enum(['canonical_digest', 'manifest_checksums', 'native_commit']),
  observed_row_count: z.number().int().min(0), observed_control_totals: UNIQUE_CONTROL_TOTALS, observed_at: z.string().datetime(),
  consumer_commit_ref: z.string().min(1).max(512).optional(), supersedes_reporting_receipt_id: RECEIPT_ID.optional(), rejection_codes: REJECTION_CODES.optional(),
  observed_canonical_content_digest: z.object({ algorithm: z.literal('sha256'), value: SHA256, canonicalization_id: z.string().min(1).max(128), canonicalization_uri: CANONICALIZATION_URI, canonicalization_sha256: SHA256 }).strict().optional(),
  observed_manifest_sha256: SHA256.optional(), observed_native_version_ref: z.string().min(1).max(512).optional(),
}).strict();
const ADJUSTMENT_RECEIPT = z.object({
  reporting_receipt_id: RECEIPT_ID, reporting_adjustment_id: REFERENCE_ID,
  adjusts_reporting_revision_id: REFERENCE_ID, status: z.enum(['accepted', 'rejected']),
  observed_adjustment_sha256: SHA256, observed_at: z.string().datetime(),
  supersedes_reporting_receipt_id: RECEIPT_ID.optional(), rejection_codes: REJECTION_CODES.optional(),
}).strict();
export const SYNC_REPORTING_RECEIPTS_SCHEMA = z.object({
  account: ACCOUNT_REF, idempotency_key: z.string().min(16).max(255), adcp_version: z.string().optional(), adcp_major_version: z.number().int().optional(),
  receipts: z.array(REPORTING_RECEIPT).min(1).max(100).optional(), adjustment_receipts: z.array(ADJUSTMENT_RECEIPT).min(1).max(100).optional(),
  context: z.any().optional(), ext: z.any().optional(),
}).superRefine((value, context) => {
  if ((value.receipts?.length ?? 0) + (value.adjustment_receipts?.length ?? 0) === 0) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'At least one receipt is required.' });
  }
  if ((value.receipts?.length ?? 0) + (value.adjustment_receipts?.length ?? 0) > 100) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'receipts and adjustment_receipts combined may contain at most 100 items.' });
  }
  for (const [index, receipt] of (value.receipts ?? []).entries()) if (receipt.status === 'rejected' && !receipt.rejection_codes?.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['receipts', index, 'rejection_codes'], message: 'rejected receipts require rejection_codes.' });
  }
  for (const [index, receipt] of (value.receipts ?? []).entries()) {
    if (receipt.status !== 'accepted') continue;
    if (receipt.verification_profile === 'canonical_digest' && !receipt.observed_canonical_content_digest) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['receipts', index, 'observed_canonical_content_digest'], message: 'accepted canonical_digest receipts require observed_canonical_content_digest.' });
    }
    if (receipt.verification_profile === 'manifest_checksums' && !receipt.observed_manifest_sha256) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['receipts', index, 'observed_manifest_sha256'], message: 'accepted manifest_checksums receipts require observed_manifest_sha256.' });
    }
    if (receipt.verification_profile === 'native_commit' && !receipt.observed_native_version_ref) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['receipts', index, 'observed_native_version_ref'], message: 'accepted native_commit receipts require observed_native_version_ref.' });
    }
  }
  for (const [index, receipt] of (value.adjustment_receipts ?? []).entries()) if (receipt.status === 'rejected' && !receipt.rejection_codes?.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['adjustment_receipts', index, 'rejection_codes'], message: 'rejected adjustment receipts require rejection_codes.' });
  }
  for (const [index, receipt] of (value.adjustment_receipts ?? []).entries()) if (receipt.status === 'accepted' && receipt.rejection_codes !== undefined) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['adjustment_receipts', index, 'rejection_codes'], message: 'accepted adjustment receipts must not carry rejection_codes.' });
  }
});

// Deliberately structural only. The conditional evidence rules that
// reporting-consumer-status.json expresses (mismatch_code for
// content_mismatch, failure_code for unreadable, the recomputed Core binding
// for received) are enforced inside the ledger so one bad statement returns a
// per-statement `failed` instead of rejecting the caller's whole batch.
const CONSUMER_STATUS_ID = z.string().min(16).max(255).regex(/^[A-Za-z0-9_.:-]{16,255}$/);
const CONSUMER_STATUS = z.object({
  reporting_status_id: CONSUMER_STATUS_ID,
  supersedes_reporting_status_id: CONSUMER_STATUS_ID.optional(),
  delivery_config_id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_.:-]{1,64}$/),
  delivery_config_version: z.number().int().min(1),
  report_definition_id: REFERENCE_ID,
  period: z.object({
    start: z.string().min(1),
    end: z.string().min(1),
    source_timezone: z.string().min(1),
  }).passthrough(),
  reporting_obligation_id: REFERENCE_ID.optional(),
  reporting_revision_id: REFERENCE_ID.optional(),
  observed_revision_content_sha256: SHA256.optional(),
  consumer_status: z.enum(['received', 'obligation_missing', 'revision_missing', 'unreadable', 'content_mismatch']),
  status_as_of: z.string().min(1),
  mismatch_code: z.enum([
    'scope_media_buy_missing',
    'coverage_short',
    'metric_missing',
    'schema_nonconformant',
    'currency_mismatch',
    'period_mismatch',
  ]).optional(),
  failure_code: z.enum([
    'access_denied',
    'resource_not_found',
    'integrity_mismatch',
    'reader_incompatible',
    'transport_failed',
  ]).optional(),
  consumer_commit_ref: z.string().min(1).max(512).optional(),
  seller_ledger_snapshot_id: z.string().min(1).max(255).optional(),
  seller_ledger_as_of: z.string().min(1).optional(),
}).passthrough();
export const SYNC_REPORTING_STATUS_SCHEMA = z.object({
  account: ACCOUNT_REF,
  idempotency_key: z.string().min(16).max(255),
  adcp_version: z.string().optional(),
  adcp_major_version: z.number().int().optional(),
  statuses: z.array(CONSUMER_STATUS).min(1).max(100),
  context: z.any().optional(),
  ext: z.any().optional(),
});

const SYNC_CATALOGS_SCHEMA = {
  idempotency_key: z.string().min(16).max(255),
  account: ACCOUNT_REF,
  catalogs: z.array(z.object({
    catalog_id: z.string(),
    type: z.string().optional(),
    name: z.string().optional(),
    url: z.string().optional(),
    feed_format: z.string().optional(),
    update_frequency: z.string().optional(),
    items: z.array(z.object({}).passthrough()).optional(),
  }).passthrough()).optional(),
  catalog_ids: z.array(z.string()).optional(),
  delete_missing: z.boolean().optional(),
  dry_run: z.boolean().optional(),
  context: z.any().optional(),
  ext: z.any().optional(),
};

// The SDK's sync_principal input shape is the 3.3 one: it requires
// `configuration` and drops undeclared keys, so a 4.0 request's `config` and
// `expected_config_version` would never reach the handler. Accept either
// release's names here; the handler reads them as 4.0 and its source-schema
// check requires the configuration (#8902).
const SDK_SYNC_PRINCIPAL_SHAPE = TOOL_INPUT_SHAPES.sync_principal!;
const SYNC_PRINCIPAL_SCHEMA = {
  ...SDK_SYNC_PRINCIPAL_SHAPE,
  configuration: SDK_SYNC_PRINCIPAL_SHAPE.configuration!.optional(),
  config: SDK_SYNC_PRINCIPAL_SHAPE.configuration!.optional(),
  expected_config_version: SDK_SYNC_PRINCIPAL_SHAPE.expected_configuration_version!,
};

// The SDK's get_principal input shape predates the experimental 3.3
// reporting_subscription_page; MCP input parsing drops undeclared keys.
const GET_PRINCIPAL_SCHEMA = {
  ...TOOL_INPUT_SHAPES.get_principal!,
  reporting_subscription_page: z.object({
    subscription_id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_.:-]{1,64}$/),
    list: z.enum(['accounts_with_exceptions', 'accounts_unauthorized', 'prior_versions']),
    pagination: z.object({
      max_results: z.number().int().min(1).max(100).optional(),
      cursor: z.string().min(1).max(1024).optional(),
    }).optional(),
  }).strict().optional(),
};

export function buildSalesTenantConfig(
  host: string,
  options: {
    storyboardCompat?: TrainingContext['storyboardCompat'];
    proposalNegotiationProfile?: TrainingContext['proposalNegotiationProfile'];
    /** Set on the experimental 3.3 identity route's registry holder. */
    identity33?: unknown;
    /** Set on the hosted 3.3 preview's registry holder. */
    preview?: boolean;
  } = {},
  taskRegistry?: TaskRegistry,
): {
  tenantId: string;
  config: TenantConfig;
} {
  const material = getTenantSigningMaterial(TENANT_ID);
  const platform = new TrainingSalesPlatform(
    options.storyboardCompat,
    options.proposalNegotiationProfile ?? 'ask-only',
    taskRegistry,
    options.preview === true,
  );
  return {
    tenantId: TENANT_ID,
    config: {
      agentUrl: `${host}/${TENANT_ID}`,
      signingKey: material.signingKey,
      label: 'Training agent — sales',
      platform,
      serverOptions: {
        observability: {
          onWebhookEmit(info) {
            // The SDK also fires this hook when delivery throws before its
            // durable checkpoint. Only a confirmed delivery may retire the
            // seller outbox; every failure remains eligible for recovery.
            if (info.tool === 'control_media_buy' && info.success) {
              return platform.acknowledgeSellerManagedWebhook(info.taskId);
            }
          },
        },
        // The public training sandbox intentionally exposes both current
        // compact tools and registered compatibility aliases.
        mcpToolProfile: 'all',
        // These operations intentionally remain the legacy wire facade for
        // AdCP 3.0 callers. Current application paths use canonical format
        // identity; the raw seam preserves exact legacy tuples at the wire and
        // persistence boundary without leaking legacy identity into current paths.
        legacyHandlers: {
          mediaBuy: {
            getProducts: legacyGetProductsHandler(options.storyboardCompat, taskRegistry),
            listCreatives: legacyListCreativesHandler(options.storyboardCompat),
            syncCreatives: legacySyncCreativesHandler(options.storyboardCompat),
          },
        },
        customTools: {
          list_accounts: listAccountsTool(options.storyboardCompat),
          // Experimental 3.3 account requests: registered where the 3.3 wire
          // is served (the identity route, the hosted preview, and storyboard
          // candidate mode).
          ...(options.storyboardCompat?.version !== '3.0'
            && (options.identity33 || options.preview || TRAINING_AGENT_REGISTERS_ACCOUNT_SURFACES_33)
            && { request_account: requestAccountTool() }),
          // Experimental 3.3 collection catalog (media_buy.collection_catalog),
          // registered where the 3.3 wire is served, like request_account.
          ...(options.storyboardCompat?.version !== '3.0'
            && (options.identity33 || options.preview || TRAINING_AGENT_REGISTERS_ACCOUNT_SURFACES_33)
            && { list_collections: listCollectionsTool() }),
          report_usage: reportUsageTool({ creativeBillsThroughAdcp: false }),
          ...(options.storyboardCompat?.version !== '3.0' && {
            get_reporting_status: customToolFor(
              'get_reporting_status',
              'Check reporting health, enumerate expected periods and all retained revisions, or resolve one exact reporting revision.',
              RELIABLE_GET_REPORTING_STATUS_SCHEMA,
              reportingStatusForCustomTool,
              // A reporting lookup can validly return the protocol's
              // `status: "failed"` payload with resource-level errors. Keep
              // that result intact instead of turning it into an MCP error
              // envelope solely because it has an `errors` array.
              {
                annotations: { readOnlyHint: true, idempotentHint: true },
                payloadErrorsAsSuccess: true,
              },
            ),
            sync_reporting_status: customToolFor(
              'sync_reporting_status',
              'Tell the seller whether each expected reporting period was received, omitted, missing, unreadable, or contradictory.',
              SYNC_REPORTING_STATUS_SCHEMA,
              syncReportingStatusForCustomTool,
              {
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
                enforceIdempotency: true,
              },
            ),
            sync_reporting_receipts: customToolFor(
              'sync_reporting_receipts',
              "Record a consumer's independently verified reporting totals and destination evidence in the seller ledger.",
              SYNC_REPORTING_RECEIPTS_SCHEMA,
              syncReportingReceiptsForCustomTool,
              {
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
                enforceIdempotency: true,
              },
            ),
          }),
          sync_catalogs: customToolFor(
            'sync_catalogs',
            'Push product catalogs (feeds, items, inventory) for catalog-driven campaigns. Supports URL feeds for scheduled re-fetch and inline items for small catalogs. Returns per-item approval status. Omit catalogs to discover existing synced catalogs.',
            SYNC_CATALOGS_SCHEMA,
            handleSyncCatalogs,
            { annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }, enforceIdempotency: true },
          ),
          // sync_governance is a 3.1+ account task. The released 3.0.x sales
          // scenarios predate it and gracefully skip the step when the tool is
          // absent; advertising it under 3.0-compat makes those steps execute
          // and fail the older response schema. Gate it off 3.0 like the
          // creative tools below. (/signals keeps it across versions.)
          // Experimental principal layer, keyed to the authenticated caller.
          // Request-level failures ride the response's `kind: failed` arm;
          // only a missing principal surfaces as an AUTH_REQUIRED error. The
          // 3.3 identity route always serves it: open onboarding binds a Web
          // Bot Auth agent through sync_principal, even where production gates
          // the other experimental tools off.
          ...((options.identity33 || supportsAccountChangeFeed(options.storyboardCompat?.version ?? '3.2-beta.5')) ? {
            get_principal: customToolFor(
              'get_principal',
              'Read the authenticated caller\'s seller-resolved identity, standing configuration, version, and destination setup states.',
              GET_PRINCIPAL_SCHEMA,
              getPrincipalLegacy,
              { annotations: { readOnlyHint: true, idempotentHint: true } },
            ),
            sync_principal: customToolFor(
              'sync_principal',
              'Synchronize caller-scoped webhooks, reusable reporting destinations, and declarations with this seller agent.',
              SYNC_PRINCIPAL_SCHEMA,
              syncPrincipalLegacy,
              {
                annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
                enforceIdempotency: true,
              },
            ),
          } : {}),
          ...(supportsAccountChangeFeed(options.storyboardCompat?.version ?? '3.2-beta.5') ? {
            list_account_changes: listAccountChangesTool(options.storyboardCompat),
            sync_agent_notification_configs: customToolFor(
              'sync_agent_notification_configs',
              'Register, replace, pause, or clear caller-scoped agent-level capability-change webhook subscribers.',
              TOOL_INPUT_SHAPES.sync_agent_notification_configs!,
              syncAgentNotificationConfigsLegacy,
              {
                annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
                enforceIdempotency: true,
                payloadErrorsAsSuccess: true,
              },
            ),
            sync_governance: syncGovernanceTool(options.storyboardCompat),
            build_creative: buildCreativeTool({
              tenantId: TENANT_ID,
              creativeBillsThroughAdcp: false,
              ...(options.storyboardCompat && { storyboardCompat: options.storyboardCompat }),
            }),
            preview_creative: previewCreativeTool({
              tenantId: TENANT_ID,
              creativeBillsThroughAdcp: false,
              ...(options.storyboardCompat && { storyboardCompat: options.storyboardCompat }),
            }),
            validate_input: validateInputTool({
              tenantId: TENANT_ID,
              creativeBillsThroughAdcp: false,
              ...(options.storyboardCompat && { storyboardCompat: options.storyboardCompat }),
            }),
          } : {}),
        },
        complyTest: buildSalesComplyConfig(options.storyboardCompat, taskRegistry),
      },
    },
  };
}
