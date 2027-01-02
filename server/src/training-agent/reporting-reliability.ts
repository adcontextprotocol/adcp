/**
 * Deterministic Core-tier reporting ledger for the public sales training
 * agent. This deliberately models the durable reporting contract rather
 * than reusing delivery metrics: a configuration creates period obligations;
 * a media-buy acceptance or a materialized report never does.
 *
 * The production SDK owns tool registration and wire validation. This module
 * owns only sandbox fixture state so the same runnable exercise can show the
 * otherwise hard-to-observe "missing first report" boundary immediately.
 */

import { createHash, randomBytes } from 'node:crypto';
import type {
  GetReportingStatusRequest,
  GetReportingStatusResponse,
  ReportingObligation,
  ReportingRevision,
} from '@adcp/sdk';
import { canonicalize } from '@adcp/sdk';
import { getCanonicalToolValidator } from '@adcp/sdk/schemas';
import { getPool, isDatabaseInitialized } from '../db/client.js';
import { accountScopeFromRef } from './account-scope.js';
import { validateSourceSchema } from './source-schema.js';
import type { AccountRef } from './types.js';

// Keep the training aliases explicit at the handler boundary: the runtime
// serves the published RC.1 schema while retaining the frozen RC.0 projection.
export type TrainingGetReportingStatusRequest = GetReportingStatusRequest & {
  changes_after?: string;
};

export type TrainingGetReportingStatusResponse = GetReportingStatusResponse & {
  changes_checkpoint?: string;
  adjustments?: unknown[];
  adjustment_receipts?: unknown[];
  consumer_statuses?: unknown[];
  obligation_counts?: GetReportingStatusResponse['obligation_counts'] & {
    consumer_status_pending?: number;
  };
  next_expected_at?: string;
};

export type ReportingStatusRepresentation = 'source-latest' | 'served-3x';

type SourceCoverageOwner =
  | { kind: 'summary' }
  | { kind: 'obligation'; reporting_obligation_id: string }
  | { kind: 'revision'; reporting_revision_id: string };

interface SourceCoverageBinding {
  selection: Record<string, unknown>;
  resolved_delivery_config_generations: Array<Record<string, unknown>>;
  coverage_owner: SourceCoverageOwner;
  evaluated_at: string;
  coverage: ReportingCoverageFixture;
  walk_expires_at: string;
}

interface IssuedReportingSnapshot {
  id: string;
  as_of: string;
  coverage_bindings?: SourceCoverageBinding[];
}

export interface TrainingReportingAdjustment {
  reporting_adjustment_id: string;
  adjusts_reporting_revision_id: string;
  reason_code: 'invalid_traffic' | 'late_attribution' | 'source_correction' | 'mapping_correction' | 'commercial_adjustment' | 'other';
  reason_detail?: string;
  accounting_period: { start: string; end: string };
  control_total_deltas: Array<{ name: string; value: string; value_type: 'integer' | 'decimal'; unit?: string }>;
  canonical_adjustment_sha256?: string;
  correction_observed_at: string;
  created_at: string;
}

type PendingReportingRevision = Omit<ReportingRevision, 'revision_content_sha256'>;
type ReportingStatusIssue = NonNullable<TrainingGetReportingStatusResponse['issues']>[number];

const REPORTING_STATUS_ISSUE_LIMIT = 100;
const REPORTING_STATUS_ISSUE_SEVERITY_PRIORITY = { action_required: 0, delayed: 1 } as const;

function boundedReportingStatusIssues(issues: ReportingStatusIssue[]): ReportingStatusIssue[] {
  if (issues.length <= REPORTING_STATUS_ISSUE_LIMIT) return issues;
  return [...issues]
    .sort((left, right) => (
      REPORTING_STATUS_ISSUE_SEVERITY_PRIORITY[left.severity]
      - REPORTING_STATUS_ISSUE_SEVERITY_PRIORITY[right.severity]
      || (right.opened_at ?? right.expected_at ?? '').localeCompare(left.opened_at ?? left.expected_at ?? '')
      || left.issue_id.localeCompare(right.issue_id)
    ))
    .slice(0, REPORTING_STATUS_ISSUE_LIMIT);
}

/** Validate the RC.1 Reliable Reporting wire shape at the handler seam. */
export function validateReliableReportingResponse(
  value: unknown,
  servedVersion?: string,
): TrainingGetReportingStatusResponse {
  if (servedVersion) {
    const validator = getCanonicalToolValidator('get_reporting_status', 'sync', { adcpVersion: servedVersion });
    if (!validator) {
      throw new Error(`Reliable Reporting response schema not found for AdCP ${servedVersion}`);
    }
    if (!validator(value)) {
      throw new Error(`Invalid Reliable Reporting response: ${JSON.stringify(validator.errors ?? [])}`);
    }
  } else {
    const validation = validateSourceSchema('media-buy/get-reporting-status-response.json', value);
    if (!validation.valid) {
      throw new Error(`Invalid Reliable Reporting response: ${JSON.stringify(validation.errors)}`);
    }
  }
  return value as TrainingGetReportingStatusResponse;
}

export function syncReliableReportingReceiptsForAccount(
  params: { receipts?: Array<Record<string, unknown>>; adjustment_receipts?: Array<Record<string, unknown>> },
  principal: string | undefined,
  accountId: string,
): Record<string, unknown> {
  const submittedReceipts = [...(params.receipts ?? []), ...(params.adjustment_receipts ?? [])];
  if (submittedReceipts.length > 100) {
    throw new Error('A reporting receipt batch may contain at most 100 total receipts.');
  }
  const submittedIds = submittedReceipts.map(receipt => receipt.reporting_receipt_id);
  if (new Set(submittedIds).size !== submittedIds.length) {
    throw new Error('reporting_receipt_id must be unique across the complete receipt batch.');
  }
  const ledger = ledgerFor(principal, accountId);
  const results: Array<Record<string, unknown>> = [];
  let mutated = false;
  const failed = (submitted: Record<string, unknown>, message: string): Record<string, unknown> => ({
    result: 'failed',
    reporting_receipt_id: submitted.reporting_receipt_id,
    errors: [{ code: 'REPORTING_RECEIPT_INVALID', message, recovery: 'correctable' }],
  });
  const sameSubmission = (existing: Record<string, unknown>, submitted: Record<string, unknown>): boolean => {
    const stored = { ...existing };
    delete stored.received_at;
    return canonicalize(stored) === canonicalize(submitted);
  };
  const currentLeaf = <T extends Record<string, unknown>>(history: T[], matches: (receipt: T) => boolean): T | undefined => {
    const matching = history.filter(matches);
    const superseded = new Set(matching.map(receipt => receipt.supersedes_reporting_receipt_id).filter(
      (id): id is string => typeof id === 'string',
    ));
    return matching.find(receipt => !superseded.has(String(receipt.reporting_receipt_id)));
  };
  for (const submitted of params.receipts ?? []) {
    const id = submitted.reporting_receipt_id;
    const existing = ledger.receipts.find(receipt => receipt.reporting_receipt_id === id);
    const conflictingAdjustmentReceipt = ledger.adjustmentReceipts.find(receipt => receipt.reporting_receipt_id === id);
    if (conflictingAdjustmentReceipt) {
      results.push(failed(submitted, 'The reporting receipt identifier is already bound to different immutable content.'));
      continue;
    }
    if (existing) {
      results.push(sameSubmission(existing, submitted)
        ? { result: 'unchanged', receipt: existing }
        : failed(submitted, 'The reporting receipt identifier is already bound to different immutable content.'));
      continue;
    }
    const record = ledger.integrityRecords?.find(candidate => (
      candidate.obligation.reporting_obligation_id === submitted.reporting_obligation_id
      && candidate.revision?.reporting_revision_id === submitted.reporting_revision_id
    ));
    const materialization = ledger.materializations.find(candidate => (
      candidate.reporting_materialization_id === submitted.reporting_materialization_id
      && candidate.reporting_revision_id === submitted.reporting_revision_id
      && candidate.reporting_obligation_id === submitted.reporting_obligation_id
    ));
    const verification = materialization?.verification as Record<string, unknown> | undefined;
    if (!record || !materialization || record.obligation.reconciliation_mode !== 'consumer_receipt') {
      results.push(failed(submitted, 'The referenced reporting evidence is unavailable for this account and caller.'));
      continue;
    }
    const current = currentLeaf(ledger.receipts, receipt => (
      receipt.reporting_obligation_id === submitted.reporting_obligation_id
      && receipt.reporting_revision_id === submitted.reporting_revision_id
    ));
    const supersedes = submitted.supersedes_reporting_receipt_id;
    if (current?.status === 'accepted') {
      results.push(failed(submitted, 'The current accepted receipt is terminal.'));
      continue;
    }
    if (current && (current.status !== 'rejected' || supersedes !== current.reporting_receipt_id)) {
      results.push(failed(submitted, 'A replacement must name the current rejected receipt.'));
      continue;
    }
    if (!current && supersedes !== undefined) {
      results.push(failed(submitted, 'A replacement may supersede only a current rejected receipt.'));
      continue;
    }
    if (submitted.status === 'accepted') {
      const matches = submitted.verification_profile === verification?.verification_profile
        && submitted.observed_row_count === verification?.row_count
        && canonicalize(submitted.observed_control_totals) === canonicalize(verification?.control_totals)
        && (submitted.verification_profile !== 'canonical_digest'
          || canonicalize(submitted.observed_canonical_content_digest) === canonicalize(verification?.canonical_content_digest))
        && (submitted.verification_profile !== 'manifest_checksums'
          || submitted.observed_manifest_sha256 === verification?.manifest_sha256)
        && (submitted.verification_profile !== 'native_commit'
          || submitted.observed_native_version_ref === (verification?.native_commit_evidence as Record<string, unknown> | undefined)?.native_version_ref);
      if (!matches) {
        results.push(failed(submitted, 'An accepted receipt must exactly match the selected materialization evidence.'));
        continue;
      }
    }
    const receipt = { ...structuredClone(submitted), received_at: '2026-08-27T04:01:01.000Z' };
    ledger.receipts.push(receipt);
    mutated = true;
    results.push({ result: 'recorded', receipt });
  }
  for (const submitted of params.adjustment_receipts ?? []) {
    const id = submitted.reporting_receipt_id;
    const existing = ledger.adjustmentReceipts.find(receipt => receipt.reporting_receipt_id === id);
    const conflictingRevisionReceipt = ledger.receipts.find(receipt => receipt.reporting_receipt_id === id);
    if (conflictingRevisionReceipt) {
      results.push(failed(submitted, 'The reporting receipt identifier is already bound to different immutable content.'));
      continue;
    }
    if (existing) {
      results.push(sameSubmission(existing, submitted)
        ? { result: 'unchanged', adjustment_receipt: existing }
        : failed(submitted, 'The reporting receipt identifier is already bound to different immutable content.'));
      continue;
    }
    const adjustment = ledger.adjustments.get(String(submitted.reporting_adjustment_id));
    const record = ledger.integrityRecords?.find(candidate => (
      candidate.revision?.reporting_revision_id === submitted.adjusts_reporting_revision_id
    ));
    if (!adjustment
      || !record
      || record.obligation.reconciliation_mode !== 'consumer_receipt'
      || adjustment.adjusts_reporting_revision_id !== submitted.adjusts_reporting_revision_id) {
      results.push(failed(submitted, 'The referenced reporting evidence is unavailable for this account and caller.'));
      continue;
    }
    const current = currentLeaf(ledger.adjustmentReceipts, receipt => (
      receipt.reporting_adjustment_id === submitted.reporting_adjustment_id
    ));
    const supersedes = submitted.supersedes_reporting_receipt_id;
    if (current?.status === 'accepted') {
      results.push(failed(submitted, 'The current accepted adjustment receipt is terminal.'));
      continue;
    }
    if (current && (current.status !== 'rejected' || supersedes !== current.reporting_receipt_id)) {
      results.push(failed(submitted, 'A replacement must name the current rejected adjustment receipt.'));
      continue;
    }
    if (!current && supersedes !== undefined) {
      results.push(failed(submitted, 'A replacement may supersede only a current rejected adjustment receipt.'));
      continue;
    }
    if (submitted.status === 'accepted'
      && submitted.observed_adjustment_sha256 !== adjustment.canonical_adjustment_sha256) {
      results.push(failed(submitted, 'An accepted adjustment receipt must match the canonical adjustment digest.'));
      continue;
    }
    const receipt = { ...structuredClone(submitted), received_at: '2026-08-29T10:01:02.000Z' };
    ledger.adjustmentReceipts.push(receipt);
    mutated = true;
    results.push({ result: 'recorded', adjustment_receipt: receipt });
  }
  if (results.length === 0) throw new Error('At least one reporting receipt is required.');
  refreshReconciledIntegrityState(ledger);
  if (mutated) ledger.version += 1;
  const response = { status: 'completed', results };
  const validation = validateSourceSchema('media-buy/sync-reporting-receipts-response.json', response);
  if (!validation.valid) {
    throw new Error(`Invalid Reliable Reporting receipt response: ${JSON.stringify(validation.errors)}`);
  }
  return response;
}

/**
 * Recompute consumer-receipt state per obligation and its current revision.
 * A ledger can contain many obligations; no account-global receipt may make a
 * different obligation complete. Rejected adjustment evidence is terminal in
 * this fixture, so a later receipt cannot silently erase a disputed state.
 */
function refreshReconciledIntegrityState(ledger: ReportingLedger): void {
  for (const record of ledger.integrityRecords ?? []) {
    const revisionIdValue = record.revision?.reporting_revision_id;
    if (record.obligation.reconciliation_mode !== 'consumer_receipt' || !revisionIdValue) continue;
    const revisionReceipts = ledger.receipts.filter(receipt => (
      receipt.reporting_obligation_id === record.obligation.reporting_obligation_id
      && receipt.reporting_revision_id === revisionIdValue
    ));
    const currentLeaf = (history: Array<Record<string, unknown>>, matches: (receipt: Record<string, unknown>) => boolean) => {
      const candidates = history.filter(matches);
      const superseded = new Set(candidates.map(receipt => receipt.supersedes_reporting_receipt_id)
        .filter((id): id is string => typeof id === 'string'));
      return candidates.find(receipt => !superseded.has(String(receipt.reporting_receipt_id)));
    };
    const currentRevision = currentLeaf(revisionReceipts, () => true);
    const adjustments = [...ledger.adjustments.values()].filter(
      adjustment => adjustment.adjusts_reporting_revision_id === revisionIdValue,
    );
    const adjustmentReceipts = ledger.adjustmentReceipts.filter(receipt => (
      adjustments.some(adjustment => adjustment.reporting_adjustment_id === receipt.reporting_adjustment_id)
      && receipt.adjusts_reporting_revision_id === revisionIdValue
    ));
    const currentAdjustmentReceipts = adjustments.flatMap(adjustment => {
      const current = currentLeaf(adjustmentReceipts, receipt => (
        receipt.reporting_adjustment_id === adjustment.reporting_adjustment_id
      ));
      return current ? [current] : [];
    });
    const acceptedAdjustmentIds = new Set(currentAdjustmentReceipts
      .filter(receipt => receipt.status === 'accepted').map(receipt => receipt.reporting_adjustment_id));
    const rejectedAdjustment = currentAdjustmentReceipts.find(receipt => receipt.status === 'rejected');
    const allApplicableAdjustmentsAccepted = adjustments.every(
      adjustment => acceptedAdjustmentIds.has(adjustment.reporting_adjustment_id),
    );
    const acceptedRevision = currentRevision?.status === 'accepted';
    const rejectedRevision = currentRevision?.status === 'rejected';
    const complete = acceptedRevision && allApplicableAdjustmentsAccepted && !rejectedAdjustment;
    const issue = (code: 'RECEIPT_REQUIRED' | 'RECEIPT_REJECTED' | 'ADJUSTMENT_RECEIPT_REQUIRED' | 'ADJUSTMENT_RECEIPT_REJECTED', responsible_party: 'buyer' | 'seller') => ({
      issue_id: stableId('reporting-issue', [record.obligation.reporting_obligation_id, code]),
      code,
      severity: 'action_required',
      responsible_party,
      recommended_action: responsible_party === 'buyer' ? 'contact_buyer' : 'contact_seller',
      reporting_obligation_id: record.obligation.reporting_obligation_id,
    });
    const issues = rejectedRevision ? [issue('RECEIPT_REJECTED', 'seller')]
      : rejectedAdjustment ? [issue('ADJUSTMENT_RECEIPT_REJECTED', 'seller')]
        : !acceptedRevision ? [issue('RECEIPT_REQUIRED', 'buyer')]
          : !allApplicableAdjustmentsAccepted ? [issue('ADJUSTMENT_RECEIPT_REQUIRED', 'buyer')]
            : [];
    record.obligation = {
      ...record.obligation,
      receipt_count: revisionReceipts.length,
      accepted_receipt_count: revisionReceipts.filter(receipt => receipt.status === 'accepted').length,
      adjustment_count: adjustments.length,
      adjustment_receipt_count: adjustmentReceipts.length,
      accepted_adjustment_receipt_count: acceptedAdjustmentIds.size,
      pending_adjustment_count: adjustments.filter(
        adjustment => !acceptedAdjustmentIds.has(adjustment.reporting_adjustment_id),
      ).length,
      reconciliation_status: (rejectedRevision || rejectedAdjustment) ? 'rejected' : complete ? 'accepted' : 'pending',
      // Once evidence is readable, reconciliation is immediately due: it is
      // never represented as a harmless waiting production obligation.
      health: complete ? 'complete' : 'action_required',
      issues,
    } as unknown as ReportingObligation;
  }
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const RETENTION_DAYS = 31;
const RECOVERY_WINDOW_MS = 2 * HOUR_MS;
const TRAINING_SCHEMA_URI = 'https://test-agent.adcontextprotocol.org/reporting/schemas/delivery-summary-v1.json';
const TRAINING_DEFINITION_URI = 'https://test-agent.adcontextprotocol.org/reporting/definitions/delivery-summary-v1.json';
const TRAINING_SOURCE_CALENDAR_DEFINITION_URI = 'https://test-agent.adcontextprotocol.org/reporting/definitions/source-calendar-billing-v1.json';

// Immutable documents advertised by the Core offering. Keep the exact bytes
// here (rather than a `res.json` object) so their published digest can be
// verified by a consumer without depending on an Express serialization detail.
export const TRAINING_REPORTING_ROW_SCHEMA_BYTES = JSON.stringify({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: TRAINING_SCHEMA_URI,
  type: 'object',
  additionalProperties: false,
  properties: {
    period_start: { type: 'string', format: 'date-time' },
    period_end: { type: 'string', format: 'date-time' },
    impressions: { type: 'integer', minimum: 0 },
  },
  required: ['period_start', 'period_end', 'impressions'],
});
export const TRAINING_REPORTING_CANONICALIZATION_BYTES = `{
  "contract_version": "1.0",
  "media_type": "application/vnd.adcp.reporting-canonicalization+json",
  "algorithm": "adcp_jcs_rows_v1",
  "schema_sha256": "a76b10957579a086c3b8cb800b884a72fcec039b496947982f2f1068c0178103",
  "primary_keys": ["media_buy_id", "date"],
  "golden_vectors": {
    "empty_report": {
      "name": "empty",
      "purpose": "empty_report",
      "input_rows": [],
      "canonical_utf8_base64": "W10=",
      "sha256": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945"
    },
    "ordering_encoding": {
      "name": "ordering",
      "purpose": "ordering_encoding",
      "input_rows": [
        { "media_buy_id": "buy-2", "spend": "4.50", "date": "2026-08-26", "impressions": "3" },
        { "spend": "3.50", "media_buy_id": "buy-1", "impressions": "2", "date": "2026-08-26" }
      ],
      "canonical_utf8_base64": "W3siZGF0ZSI6IjIwMjYtMDgtMjYiLCJpbXByZXNzaW9ucyI6IjIiLCJtZWRpYV9idXlfaWQiOiJidXktMSIsInNwZW5kIjoiMy41MCJ9LHsiZGF0ZSI6IjIwMjYtMDgtMjYiLCJpbXByZXNzaW9ucyI6IjMiLCJtZWRpYV9idXlfaWQiOiJidXktMiIsInNwZW5kIjoiNC41MCJ9XQ==",
      "sha256": "bcd079902f3c8edb4315dbbdaf9b4e37f6fd5af33c80d1fe6ac8c655581342d4"
    }
  }
}
`;
export const TRAINING_REPORTING_DEFINITION_BYTES = JSON.stringify({
  contract_version: '1.1',
  media_type: 'application/vnd.adcp.reporting-definition+json',
  report_definition_id: 'training_delivery_summary_v1',
  reporting_profile: 'training_delivery_summary_v1',
  grain: 'one aggregate delivery summary per reporting period',
  source: {
    provider: { domain: 'test-agent.adcontextprotocol.org' },
    system: 'training-agent-deterministic-ledger',
    api_version: '1.0',
    query_semantics: { metrics: ['impressions'], reporting_timezone: 'UTC' },
  },
  calendar: { timezone_basis: 'utc' },
  metrics: [{ name: 'impressions', source_expression: 'sum(impressions)', aggregation: 'sum', unit: 'impressions' }],
  dimensions: [],
  restatement_policy: { source_requery_duration: 'PT0S', emit_only_on_content_change: true, official_correction_mode: 'adjustments_only' },
  finality_policies: [{ finality_policy_id: 'training_snapshot', basis: 'contractual_cutoff', duration_after_period_end: 'PT0S' }],
});
export const TRAINING_SOURCE_CALENDAR_DEFINITION_BYTES = JSON.stringify({
  contract_version: '1.1',
  media_type: 'application/vnd.adcp.reporting-definition+json',
  report_definition_id: 'training_source_calendar_billing_v1',
  reporting_profile: 'training_delivery_summary_v1',
  grain: 'one aggregate delivery summary per source-calendar reporting period',
  source: {
    provider: { domain: 'test-agent.adcontextprotocol.org' },
    system: 'training-agent-deterministic-ledger',
    api_version: '1.0',
    query_semantics: { metrics: ['impressions'], reporting_timezone: 'schedule_timezone' },
  },
  calendar: { timezone_basis: 'schedule_timezone' },
  metrics: [{ name: 'impressions', source_expression: 'sum(impressions)', aggregation: 'sum', unit: 'impressions' }],
  dimensions: [],
  restatement_policy: { source_requery_duration: 'P31D', emit_only_on_content_change: true, official_correction_mode: 'adjustments_only' },
  finality_policies: [{ finality_policy_id: 'training_source_cutoff', basis: 'contractual_cutoff', duration_after_period_end: 'PT4H' }],
});
const TRAINING_DEFINITION_SHA256 = createHash('sha256').update(TRAINING_REPORTING_DEFINITION_BYTES).digest('hex');
const TRAINING_SOURCE_CALENDAR_DEFINITION_SHA256 = createHash('sha256')
  .update(TRAINING_SOURCE_CALENDAR_DEFINITION_BYTES)
  .digest('hex');
const TRAINING_SCHEMA_SHA256 = createHash('sha256').update(TRAINING_REPORTING_ROW_SCHEMA_BYTES).digest('hex');
const TRAINING_CANONICALIZATION_SHA256 = createHash('sha256')
  .update(TRAINING_REPORTING_CANONICALIZATION_BYTES)
  .digest('hex');

type CoreConfig = {
  delivery_config_id: string;
  delivery_config_version: number;
  offering_id: string;
  active: boolean;
  revocation_effective_at?: string;
  feed_purpose: 'pacing' | 'analytics' | 'billing';
  report_definition_id: string;
  reporting_profile: string;
  scope: { all_media_buys: true } | { media_buy_ids: string[] };
  coverage_requirement: 'full' | 'allow_partial';
  required_finality: 'snapshot' | 'official';
  reconciliation_mode: 'delivery_only' | 'consumer_receipt';
  authoritative_party?: 'seller' | 'consumer';
  method?: Record<string, unknown>;
  schedule: {
    period_duration: 'PT1H' | 'P1D';
    alignment: 'utc' | 'source_timezone';
    period_timezone?: string;
    delivery_sla: 'PT1H' | 'PT4H';
  };
};

interface StoredConfig {
  config: CoreConfig;
  activatedAt: string;
  /** First instant at which this generation may not start another period. */
  deactivatedAt?: string;
  activeWindows: Array<{ start: string; end?: string }>;
}

interface ReportingMediaBuyCandidateState {
  effectiveAt: string;
  start: string;
  end: string;
  knownAt: string;
  packages: ReportingPackageApplicability[];
}

interface ReportingLedger {
  /** Monotonic content version used to make snapshot identity collision-free. */
  version: number;
  /** The account's current resolved configuration state, for settings echoes. */
  configs: Map<string, StoredConfig>;
  /** Retained generations, including deactivated and superseded configurations. */
  history: StoredConfig[];
  virtualNow?: string;
  publishedRevisions: Map<string, ReportingRevision>;
  /** Immutable canonical rows and their revision-bound JCS digest. */
  revisionContents: Map<string, RevisionContent>;
  /** Controller-only records for the daily source-calendar integrity probe. */
  integrityRecords?: LedgerRecord[];
  adjustments: Map<string, TrainingReportingAdjustment>;
  materializations: Array<Record<string, unknown>>;
  receipts: Array<Record<string, unknown>>;
  adjustmentReceipts: Array<Record<string, unknown>>;
  /** Append-only authenticated consumer status history for this caller/account. */
  consumerStatuses: Array<Record<string, unknown>>;
  /** Bounded set of ledger snapshots this caller was actually issued. */
  issuedSnapshots: IssuedReportingSnapshot[];
  managedResourceReadable?: boolean;
  managedAccessRevoked?: boolean;
  /** Sandbox-only negative fixture: expected periods intentionally absent from the ledger. */
  suppressedObligationIds: Set<string>;
  mediaBuyCandidates: Map<string, ReportingMediaBuyCandidateState[]>;
  obligationMediaBuyIds: Map<string, string[]>;
  obligationCoverage: Map<string, ReturnType<typeof emptyCoverage>>;
  /** One durable resource snapshot per pagination walk. */
  pageSnapshots: Map<string, StoredPageSnapshot>;
  /** Lightweight offsets into pageSnapshots. */
  pageCursors: Map<string, StoredPageCursor>;
  /** Natural account references retained with the ledger for cache-loss recovery. */
  accountRefs: AccountRef[];
  /** In-memory equivalent of the separate account_state database column. */
  accountState?: Record<string, unknown>;
}

/** Immutable record committed at revision publication, never recomputed on read. */
interface RevisionContent {
  revision: ReportingRevision;
  rows: Array<Record<string, unknown>>;
  bindingSha256: string;
}

/**
 * Test-only observability for the exact-read durability boundary. It is
 * deliberately opt-in: production never allocates this trace, while unit
 * tests can prove an omitted-account search does not turn every candidate
 * into a write-locked ledger read.
 */
let reportingRevisionReadTraceStorageForTesting: Array<{
  kind: 'existence_probe' | 'persisting_page_read';
  accountId: string;
}> | undefined;

function recordReportingRevisionReadForTesting(
  kind: 'existence_probe' | 'persisting_page_read',
  accountId: string,
): void {
  reportingRevisionReadTraceStorageForTesting?.push({ kind, accountId });
}

const ledgers = new Map<string, ReportingLedger>();
interface ReportingAccountBinding {
  accountId: string;
  account: AccountRef;
  accountState?: Record<string, unknown>;
}

type ReportingAccountState = Record<string, unknown>
  | ((existing: ReportingAccountBinding | undefined) => Record<string, unknown>);

const reportingAccountBindings = new Map<string, ReportingAccountBinding>();

function evictReportingAccounts(principal: string, accountIds: Set<string>): void {
  for (const [key, binding] of reportingAccountBindings) {
    if (key.startsWith(`${principal}\u001f`) && accountIds.has(binding.accountId)) reportingAccountBindings.delete(key);
  }
  for (const id of accountIds) ledgers.delete(callerScope(principal, id));
}

/** Remove only controller-created fixtures owned by this caller and seed session. */
export async function clearSeededReportingAccountsForSessionDurably(
  principal: string | undefined,
  sessionKey: string,
): Promise<string[]> {
  const owner = principal && principal.length > 0 ? principal : 'anonymous';
  if (!isDatabaseInitialized()) {
    const ids = [...ledgers].flatMap(([key, ledger]) => {
      const [storedOwner, id] = key.split('\u001f');
      return storedOwner === owner && ledger.accountState?.seedFixtureSessionKey === sessionKey ? [id] : [];
    });
    evictReportingAccounts(owner, new Set(ids));
    return ids;
  }
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `${owner}\u001fseed-fixtures\u001f${sessionKey}`,
    ]);
    const { rows } = await client.query<{ account_id: string }>(
      `SELECT account_id FROM training_reporting_ledgers
       WHERE principal_scope = $1 AND account_state->>'seedFixtureSessionKey' = $2 ORDER BY account_id`,
      [owner, sessionKey],
    );
    // Normal account writers take the account lock before the row lock too.
    for (const row of rows) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${owner}\u001f${row.account_id}`]);
    }
    const removed = await client.query<{ account_id: string }>(
      `DELETE FROM training_reporting_ledgers
       WHERE principal_scope = $1 AND account_state->>'seedFixtureSessionKey' = $2 RETURNING account_id`,
      [owner, sessionKey],
    );
    await client.query('COMMIT');
    const ids = removed.rows.map(row => row.account_id);
    evictReportingAccounts(owner, new Set(ids));
    return ids;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

function cacheReportingAccountBinding(
  principalScope: string,
  accountId: string,
  account: AccountRef,
  accountState?: Record<string, unknown>,
): void {
  const scopeKey = `${principalScope}\u001f${accountScopeFromRef(account)}`;
  const idKey = `${principalScope}\u001fa:${accountId}`;
  const preservedAccountState = accountState
    ?? reportingAccountBindings.get(scopeKey)?.accountState
    ?? reportingAccountBindings.get(idKey)?.accountState;
  const binding = {
    accountId,
    account: structuredClone(account),
    ...(preservedAccountState && { accountState: structuredClone(preservedAccountState) }),
  };
  reportingAccountBindings.set(scopeKey, binding);
  reportingAccountBindings.set(idKey, binding);
}

interface SerializedReportingLedger {
  version: number;
  current_generation_keys: string[];
  history: StoredConfig[];
  virtual_now?: string;
  published_revisions: Array<[string, ReportingRevision]>;
  revision_contents?: Array<[string, RevisionContent]>;
  integrity_records?: LedgerRecord[];
  adjustments?: Array<[string, TrainingReportingAdjustment]>;
  materializations?: Array<Record<string, unknown>>;
  receipts?: Array<Record<string, unknown>>;
  adjustment_receipts?: Array<Record<string, unknown>>;
  consumer_statuses?: Array<Record<string, unknown>>;
  issued_snapshots?: IssuedReportingSnapshot[];
  managed_resource_readable?: boolean;
  managed_access_revoked?: boolean;
  suppressed_obligation_ids: string[];
  media_buy_candidates: Array<[string, ReportingMediaBuyCandidateState[]]>;
  obligation_media_buy_ids: Array<[string, string[]]>;
  obligation_coverage: Array<[string, ReturnType<typeof emptyCoverage>]>;
  page_snapshots?: Array<[string, StoredPageSnapshot]>;
  page_cursors: Array<[string, StoredPageCursor]>;
  account_refs?: AccountRef[];
}

function emptyLedger(): ReportingLedger {
  return {
    version: 0,
    configs: new Map(),
    history: [],
    publishedRevisions: new Map(),
    revisionContents: new Map(),
    adjustments: new Map(),
    materializations: [],
    receipts: [],
    adjustmentReceipts: [],
    consumerStatuses: [],
    issuedSnapshots: [],
    suppressedObligationIds: new Set(),
    mediaBuyCandidates: new Map(),
    obligationMediaBuyIds: new Map(),
    obligationCoverage: new Map(),
    pageSnapshots: new Map(),
    pageCursors: new Map(),
    accountRefs: [],
  };
}

function serializeLedger(ledger: ReportingLedger): SerializedReportingLedger {
  return {
    version: ledger.version,
    current_generation_keys: [...ledger.configs.keys()],
    history: structuredClone(ledger.history),
    ...(ledger.virtualNow && { virtual_now: ledger.virtualNow }),
    published_revisions: [...ledger.publishedRevisions].map(([id, revision]) => [id, structuredClone(revision)]),
    revision_contents: [...ledger.revisionContents].map(([id, content]) => [id, structuredClone(content)]),
    ...(ledger.integrityRecords && { integrity_records: structuredClone(ledger.integrityRecords) }),
    adjustments: [...ledger.adjustments].map(([id, adjustment]) => [id, structuredClone(adjustment)]),
    materializations: structuredClone(ledger.materializations),
    receipts: structuredClone(ledger.receipts),
    adjustment_receipts: structuredClone(ledger.adjustmentReceipts),
    consumer_statuses: structuredClone(ledger.consumerStatuses),
    issued_snapshots: structuredClone(ledger.issuedSnapshots),
    ...(ledger.managedResourceReadable !== undefined && { managed_resource_readable: ledger.managedResourceReadable }),
    ...(ledger.managedAccessRevoked !== undefined && { managed_access_revoked: ledger.managedAccessRevoked }),
    suppressed_obligation_ids: [...ledger.suppressedObligationIds],
    media_buy_candidates: [...ledger.mediaBuyCandidates].map(([id, candidate]) => [id, structuredClone(candidate)]),
    obligation_media_buy_ids: [...ledger.obligationMediaBuyIds].map(([id, mediaBuyIdsValue]) => [id, [...mediaBuyIdsValue]]),
    obligation_coverage: [...ledger.obligationCoverage].map(([id, coverage]) => [id, structuredClone(coverage)]),
    page_snapshots: [...ledger.pageSnapshots].map(([id, snapshot]) => [id, structuredClone(snapshot)]),
    page_cursors: [...ledger.pageCursors].map(([token, cursor]) => [token, structuredClone(cursor)]),
    account_refs: structuredClone(ledger.accountRefs),
  };
}

function deserializeLedger(value: SerializedReportingLedger): ReportingLedger {
  const history = structuredClone(value.history ?? []);
  const byGeneration = new Map(history.map(entry => [generationKey(entry.config), entry]));
  return {
    version: value.version ?? 0,
    configs: new Map((value.current_generation_keys ?? []).flatMap(key => {
      const entry = byGeneration.get(key);
      return entry ? [[key, entry] as const] : [];
    })),
    history,
    ...(value.virtual_now && { virtualNow: value.virtual_now }),
    publishedRevisions: new Map(value.published_revisions ?? []),
    revisionContents: new Map(value.revision_contents ?? []),
    ...(value.integrity_records && { integrityRecords: structuredClone(value.integrity_records) }),
    adjustments: new Map(value.adjustments ?? []),
    materializations: structuredClone(value.materializations ?? []),
    receipts: structuredClone(value.receipts ?? []),
    adjustmentReceipts: structuredClone(value.adjustment_receipts ?? []),
    consumerStatuses: structuredClone(value.consumer_statuses ?? []),
    issuedSnapshots: structuredClone(value.issued_snapshots ?? []),
    ...(value.managed_resource_readable !== undefined && { managedResourceReadable: value.managed_resource_readable }),
    ...(value.managed_access_revoked !== undefined && { managedAccessRevoked: value.managed_access_revoked }),
    suppressedObligationIds: new Set(value.suppressed_obligation_ids ?? []),
    mediaBuyCandidates: new Map((value.media_buy_candidates ?? []).map(([id, history]) => [
      id,
      Array.isArray(history) ? history : [{
        ...(history as unknown as Omit<ReportingMediaBuyCandidateState, 'effectiveAt'>),
        effectiveAt: (history as unknown as { knownAt: string }).knownAt,
      }],
    ])),
    obligationMediaBuyIds: new Map(value.obligation_media_buy_ids ?? []),
    obligationCoverage: new Map(value.obligation_coverage ?? []),
    pageSnapshots: new Map(value.page_snapshots ?? []),
    pageCursors: new Map((value.page_cursors ?? []).filter((entry): entry is [string, StoredPageCursor] => (
      typeof entry[1]?.snapshotId === 'string'
    ))),
    accountRefs: structuredClone(value.account_refs ?? []),
  };
}

/**
 * Run one caller/account ledger operation under a cross-instance database
 * lock. Tests and local development without a database retain the deterministic
 * in-memory store; deployed training agents persist the exact ledger snapshot.
 */
export async function withDurableReportingLedger<T>(
  principal: string | undefined,
  accountId: string,
  persist: boolean,
  operation: () => T | Promise<T>,
  account?: AccountRef,
  accountState?: ReportingAccountState,
  seedSessionKey?: string,
): Promise<T> {
  const principalScope = principal && principal.length > 0 ? principal : 'anonymous';
  if (!isDatabaseInitialized()) {
    let existing: ReportingAccountBinding | undefined;
    if (typeof accountState === 'function') {
      for (const [key, ledger] of ledgers) {
        const [owner, storedId] = key.split('\u001f');
        if (owner !== principalScope || !storedId) continue;
        const reference = ledger.accountRefs.find(ref => storedId === accountId
          || (account && accountScopeFromRef(ref) === accountScopeFromRef(account)));
        if (reference) {
          existing = { accountId: storedId, account: reference, accountState: ledger.accountState };
          break;
        }
      }
    }
    const nextAccountState = typeof accountState === 'function' ? accountState(existing) : accountState;
    // Synchronous operations (including fixture binding) commit without an
    // intervening yield, so competing in-memory seeds cannot both claim a key.
    const pending = operation();
    const asynchronous = pending !== null && (typeof pending === 'object' || typeof pending === 'function')
      && 'then' in pending && typeof pending.then === 'function';
    const result = asynchronous ? await pending : pending;
    if (account) {
      const ledger = ledgerFor(principal, accountId);
      if (!ledger.accountRefs.some(reference => accountScopeFromRef(reference) === accountScopeFromRef(account))) {
        ledger.accountRefs.push(structuredClone(account));
      }
      if (persist && nextAccountState) ledger.accountState = structuredClone(nextAccountState);
    }
    if (persist && account) cacheReportingAccountBinding(principalScope, accountId, account, nextAccountState);
    return result;
  }
  const cacheKey = callerScope(principal, accountId);
  const priorCache = ledgers.get(cacheKey);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    if (seedSessionKey !== undefined) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `${principalScope}\u001fseed-fixtures\u001f${seedSessionKey}`,
      ]);
    }
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
      [`${principalScope}\u001f${accountId}`],
    );
    const { rows } = await client.query<{
      ledger: SerializedReportingLedger | string;
      account_ref: AccountRef | string | null;
      account_state: Record<string, unknown> | string | null;
    }>(
      `SELECT ledger, account_ref, account_state
         FROM training_reporting_ledgers
        WHERE principal_scope = $1 AND account_id = $2
        FOR UPDATE`,
      [principalScope, accountId],
    );
    const stored = rows[0]?.ledger;
    const storedAccountState = typeof rows[0]?.account_state === 'string'
      ? JSON.parse(rows[0].account_state) as Record<string, unknown>
      : rows[0]?.account_state ?? undefined;
    const storedAccount = typeof rows[0]?.account_ref === 'string'
      ? JSON.parse(rows[0].account_ref) as AccountRef
      : rows[0]?.account_ref ?? undefined;
    // Resolve fixture state from the locked row, never a process cache or a
    // second connection. Throwing here rolls back before any binding is written.
    const nextAccountState = typeof accountState === 'function'
      ? accountState(storedAccount && { accountId, account: storedAccount, accountState: storedAccountState })
      : accountState;
    ledgers.set(cacheKey, stored
      ? deserializeLedger(typeof stored === 'string' ? JSON.parse(stored) as SerializedReportingLedger : stored)
      : emptyLedger());
    const result = await operation();
    if (account) {
      const ledger = ledgerFor(principal, accountId);
      if (!ledger.accountRefs.some(reference => accountScopeFromRef(reference) === accountScopeFromRef(account))) {
        ledger.accountRefs.push(structuredClone(account));
      }
    }
    if (persist) {
      await client.query(
        `INSERT INTO training_reporting_ledgers (
           principal_scope, account_id, ledger, account_scope, account_ref, account_state, updated_at
         ) VALUES ($1, $2, $3::jsonb, $4, $5::jsonb, $6::jsonb, now())
         ON CONFLICT (principal_scope, account_id) DO UPDATE SET
           ledger = EXCLUDED.ledger,
           account_scope = COALESCE(EXCLUDED.account_scope, training_reporting_ledgers.account_scope),
           account_ref = COALESCE(EXCLUDED.account_ref, training_reporting_ledgers.account_ref),
           account_state = COALESCE(EXCLUDED.account_state, training_reporting_ledgers.account_state),
           updated_at = EXCLUDED.updated_at`,
        [
          principalScope,
          accountId,
          JSON.stringify(serializeLedger(ledgerFor(principal, accountId))),
          account ? accountScopeFromRef(account) : null,
          account ? JSON.stringify(account) : null,
          nextAccountState ? JSON.stringify(nextAccountState) : null,
        ],
      );
    }
    await client.query('COMMIT');
    if (persist && account) {
      cacheReportingAccountBinding(principalScope, accountId, account, nextAccountState ?? storedAccountState);
    }
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (priorCache) ledgers.set(cacheKey, priorCache);
    else ledgers.delete(cacheKey);
    throw error;
  } finally {
    client.release();
  }
}

export async function resolveReportingAccountDurably(
  principal: string | undefined,
  account: AccountRef,
  fresh = false,
): Promise<{ accountId: string; account: AccountRef; accountState?: Record<string, unknown> } | undefined> {
  const principalScope = principal && principal.length > 0 ? principal : 'anonymous';
  const scope = accountScopeFromRef(account);
  const cached = reportingAccountBindings.get(`${principalScope}\u001f${scope}`);
  const durable = isDatabaseInitialized();
  if (cached && !fresh && (!durable || !cached.accountState?.seedFixtureSessionKey)) return structuredClone(cached);
  // The ledger serializes natural references with the account state. This
  // in-process scan is also the deterministic cache-loss path used by direct
  // tests; deployed callers take the identical durable DB lookup below.
  for (const [key, ledger] of durable ? [] : ledgers) {
    const [storedPrincipal, accountId] = key.split('\u001f');
    if (storedPrincipal !== principalScope || !accountId) continue;
    // Mirror the DB lookup below: an account_id reference matches by id.
    const storedAccount = account.account_id === undefined
      ? ledger.accountRefs.find(reference => accountScopeFromRef(reference) === scope)
      : account.account_id === accountId
        ? ledger.accountRefs.find(reference => reference.account_id === undefined)
        : undefined;
    if (storedAccount) return {
      accountId,
      account: structuredClone(storedAccount),
      ...(ledger.accountState && { accountState: structuredClone(ledger.accountState) }),
    };
  }
  if (!durable) return undefined;
  const lookupById = account.account_id !== undefined;
  const { rows } = await getPool().query<{
    account_id: string;
    account_ref: AccountRef | string | null;
    account_state: Record<string, unknown> | string | null;
  }>(
    `SELECT account_id, account_ref, account_state
       FROM training_reporting_ledgers
      WHERE principal_scope = $1 AND ${lookupById ? 'account_id' : 'account_scope'} = $2`,
    [principalScope, lookupById ? account.account_id : scope],
  );
  const row = rows[0];
  if (!row?.account_ref) {
    if (cached) evictReportingAccounts(principalScope, new Set([cached.accountId]));
    return undefined;
  }
  const storedAccount = typeof row.account_ref === 'string'
    ? JSON.parse(row.account_ref) as AccountRef
    : row.account_ref;
  const storedAccountState = typeof row.account_state === 'string'
    ? JSON.parse(row.account_state) as Record<string, unknown>
    : row.account_state ?? undefined;
  const binding = {
    accountId: row.account_id,
    account: storedAccount,
    ...(storedAccountState && { accountState: storedAccountState }),
  };
  cacheReportingAccountBinding(principalScope, row.account_id, storedAccount, storedAccountState);
  return structuredClone(binding);
}

export async function listReportingAccountsDurably(
  principal: string | undefined,
): Promise<Array<{ accountId: string; account: AccountRef; accountState?: Record<string, unknown> }>> {
  const principalScope = principal && principal.length > 0 ? principal : 'anonymous';
  if (isDatabaseInitialized()) {
    const { rows } = await getPool().query<{
      account_id: string;
      account_ref: AccountRef | string | null;
      account_state: Record<string, unknown> | string | null;
    }>(
      `SELECT account_id, account_ref, account_state
         FROM training_reporting_ledgers
        WHERE principal_scope = $1 AND account_ref IS NOT NULL`,
      [principalScope],
    );
    const retained = new Set(rows.map(row => row.account_id));
    const stale = new Set([...reportingAccountBindings]
      .filter(([key, binding]) => key.startsWith(`${principalScope}\u001f`)
        && binding.accountState?.seedFixtureSessionKey && !retained.has(binding.accountId))
      .map(([, binding]) => binding.accountId));
    evictReportingAccounts(principalScope, stale);
    return rows.flatMap(row => {
      if (!row.account_ref) return [];
      const account = typeof row.account_ref === 'string'
        ? JSON.parse(row.account_ref) as AccountRef
        : row.account_ref;
      const accountState = typeof row.account_state === 'string'
        ? JSON.parse(row.account_state) as Record<string, unknown>
        : row.account_state ?? undefined;
      cacheReportingAccountBinding(principalScope, row.account_id, account, accountState);
      return [{ accountId: row.account_id, account, ...(accountState && { accountState }) }];
    });
  }
  const unique = new Map<string, { accountId: string; account: AccountRef; accountState?: Record<string, unknown> }>();
  for (const [key, binding] of reportingAccountBindings) {
    if (key.startsWith(`${principalScope}\u001f`)) unique.set(binding.accountId, binding);
  }
  // Cache loss must not turn an omitted-account exact read into a synthetic
  // context lookup. The ledger itself retains every natural account reference.
  for (const [key, ledger] of ledgers) {
    const [storedPrincipal, accountId] = key.split('\u001f');
    if (storedPrincipal !== principalScope || !accountId || unique.has(accountId)) continue;
    const account = ledger.accountRefs[0];
    if (account) unique.set(accountId, {
      accountId, account: structuredClone(account),
      ...(ledger.accountState && { accountState: structuredClone(ledger.accountState) }),
    });
  }
  return structuredClone([...unique.values()]);
}

function callerScope(principal: string | undefined, accountId: string): string {
  return `${principal && principal.length > 0 ? principal : 'anonymous'}\u001f${accountId}`;
}

function ledgerFor(principal: string | undefined, accountId: string): ReportingLedger {
  const key = callerScope(principal, accountId);
  let ledger = ledgers.get(key);
  if (!ledger) {
    ledger = emptyLedger();
    ledgers.set(key, ledger);
  }
  return ledger;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function stableId(kind: string, values: readonly string[]): string {
  const digest = createHash('sha256').update(values.join('\u001f')).digest('hex').slice(0, 24);
  return `${kind}.${digest}`;
}

function compareUnicodeCodePoints(left: string, right: string): number {
  const leftPoints = Array.from(left, value => value.codePointAt(0)!);
  const rightPoints = Array.from(right, value => value.codePointAt(0)!);
  for (let index = 0; index < Math.min(leftPoints.length, rightPoints.length); index += 1) {
    if (leftPoints[index] !== rightPoints[index]) return leftPoints[index]! - rightPoints[index]!;
  }
  return leftPoints.length - rightPoints.length;
}

function parseInstant(value: string): number {
  const result = Date.parse(value);
  if (!Number.isFinite(result)) throw new Error(`Invalid reporting fixture time: ${value}`);
  return result;
}

function floorHour(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

function canonicalCoreConfig(value: unknown): CoreConfig {
  const validation = validateSourceSchema('core/reporting-delivery-config.json', value);
  if (!validation.valid) {
    throw new Error(`Invalid reporting_delivery_configs entry: ${validation.errors[0]?.message ?? 'schema validation failed'}`);
  }
  const config = structuredClone(value) as Record<string, unknown>;
  const schedule = config.schedule as Record<string, unknown> | undefined;
  const offerings = [
    TRAINING_REPORTING_CORE_OFFERING,
    TRAINING_REPORTING_MANAGED_OFFERING,
    TRAINING_REPORTING_SOURCE_CALENDAR_OFFERING,
    TRAINING_REPORTING_RECONCILED_OFFERING,
  ];
  const offering = offerings.find(candidate => candidate.offering_id === config.offering_id);
  const expectedMethod = offering && 'method' in offering ? offering.method : undefined;
  const configuredMethod = config.method as Record<string, unknown> | undefined;
  const configuredDestination = configuredMethod?.destination as Record<string, unknown> | undefined;
  const methodMatches = expectedMethod === undefined
    ? configuredMethod === undefined
    : configuredMethod?.pattern === expectedMethod.pattern
      && configuredMethod.transport === expectedMethod.transport
      && configuredMethod.orchestration === expectedMethod.orchestration
      && typeof configuredDestination?.mode === 'string'
      && expectedMethod.destination_modes.includes(configuredDestination.mode as 'provision')
      && (configuredDestination.mode !== 'provision'
        || ((configuredDestination.provider as Record<string, unknown> | undefined)?.domain === expectedMethod.provider.domain
          && configuredDestination.access_mode === expectedMethod.access_mode));
  if (schedule?.alignment === 'source_timezone' && typeof schedule.period_timezone === 'string') {
    try {
      new Intl.DateTimeFormat('en', { timeZone: schedule.period_timezone });
    } catch {
      throw new Error(`Invalid IANA timezone in schedule.period_timezone: ${schedule.period_timezone}`);
    }
  }
  const offeringTimezone = offering
    ? (offering.schedule as { period_timezone?: string }).period_timezone
    : undefined;
  const supported = offering !== undefined
    && config.feed_purpose === offering.feed_purpose
    && config.report_definition_id === offering.report_definition_id
    && config.reporting_profile === offering.reporting_profile.id
    && config.required_finality === offering.supported_finality[0]
    && config.reconciliation_mode === offering.reconciliation_mode
    && methodMatches
    && schedule?.period_duration === offering.schedule.period_duration
    && schedule?.alignment === offering.schedule.alignment
    && schedule?.delivery_sla === offering.schedule.delivery_sla
    && (offeringTimezone === undefined || schedule?.period_timezone === offeringTimezone);
  if (!supported) {
    throw new Error('The reporting configuration must exactly select one advertised Reliable Reporting offering.');
  }
  return structuredClone(config) as unknown as CoreConfig;
}

function immutableConfig(config: CoreConfig): Omit<CoreConfig, 'active' | 'revocation_effective_at'> {
  const { active: _active, revocation_effective_at: _revocationEffectiveAt, ...immutable } = config;
  return immutable;
}

function canonicalJsonObject(value: unknown): string {
  if (Array.isArray(value)) return '[' + [...value].sort().map(canonicalJsonObject).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value as object).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJsonObject((value as Record<string, unknown>)[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function generationKey(config: Pick<CoreConfig, 'delivery_config_id' | 'delivery_config_version'>): string {
  return `${config.delivery_config_id}\u001f${config.delivery_config_version}`;
}

function activeWindowAt(stored: StoredConfig, evaluatedAtMs: number): { start: string; end?: string } | undefined {
  return stored.activeWindows.find(window => (
    parseInstant(window.start) <= evaluatedAtMs
    && (window.end === undefined || evaluatedAtMs < parseInstant(window.end))
  ));
}

/**
 * Configuration names a reserved capability this seller does not implement.
 * Callers map this to the UNSUPPORTED_FEATURE error code rather than to a
 * generic validation failure, because the buyer's request was well formed.
 */
export class UnsupportedReportingFeatureError extends Error {
  readonly code = 'UNSUPPORTED_FEATURE';

  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedReportingFeatureError';
  }
}

/** Validate an account replacement before mutating either account or ledger state. */
export function validateReportingConfigurations(configurations: unknown[]): void {
  const generations = new Set<string>();
  const activeIds = new Set<string>();
  for (const raw of configurations) {
    const config = canonicalCoreConfig(raw);
    // authoritative_party is reserved, not implemented. The schema keeps
    // `consumer` parseable so a seller can answer UNSUPPORTED_FEATURE instead
    // of a parse error, which means the rejection has to live here: relaxing
    // the billing allOf for that value would otherwise let a buyer-authoritative
    // billing feed through with no receipt and no method. Do not coerce to
    // `seller` — that would silently accept a different contract than asked for.
    if (config.authoritative_party === 'consumer') {
      throw new UnsupportedReportingFeatureError(
        `delivery_config_id "${config.delivery_config_id}" requests authoritative_party "consumer", which no AdCP 3.2 seller implements. See https://github.com/adcontextprotocol/adcp/issues/7440.`,
      );
    }
    const key = generationKey(config);
    if (generations.has(key)) {
      throw new Error(`delivery_config_id "${config.delivery_config_id}" version ${config.delivery_config_version} must be unique within an account.`);
    }
    generations.add(key);
    if (config.active && activeIds.has(config.delivery_config_id)) {
      throw new Error(`delivery_config_id "${config.delivery_config_id}" may have only one active generation.`);
    }
    if (config.active) activeIds.add(config.delivery_config_id);
  }
}

/** Validate replacement semantics before mutating account or ledger state. */
export function validateReportingConfigurationReplacement(
  principal: string | undefined,
  accountId: string,
  configurations: unknown[],
): void {
  validateReportingConfigurations(configurations);
  // Validation also serves dry_run. Do not create an empty caller ledger just
  // to inspect an otherwise absent prior generation.
  const history = ledgers.get(callerScope(principal, accountId))?.history ?? [];
  for (const raw of configurations) {
    const config = canonicalCoreConfig(raw);
    const sameGeneration = history.find(entry => (
      entry.config.delivery_config_id === config.delivery_config_id
      && entry.config.delivery_config_version === config.delivery_config_version
    ));
    if (sameGeneration && canonicalJsonObject(immutableConfig(sameGeneration.config)) !== canonicalJsonObject(immutableConfig(config))) {
      throw new Error(`delivery_config_id "${config.delivery_config_id}" version ${config.delivery_config_version} is immutable.`);
    }
  }
}

/** Persist caller-owned replace semantics after a successful sync_accounts. */
export function replaceReportingConfigurations(
  principal: string | undefined,
  accountId: string,
  configurations: unknown[],
  activatedAt = new Date().toISOString(),
): void {
  const ledger = ledgerFor(principal, accountId);
  const next = new Map<string, StoredConfig>();
  validateReportingConfigurationReplacement(principal, accountId, configurations);
  const incomingGenerations = new Set<string>();
  for (const raw of configurations) {
    const config = canonicalCoreConfig(raw);
    const key = generationKey(config);
    const shouldBeActive = config.active;
    incomingGenerations.add(key);
    const prior = ledger.configs.get(key);
    if (shouldBeActive) {
      for (const [otherKey, other] of ledger.configs) {
        if (otherKey === key || other.config.delivery_config_id !== config.delivery_config_id) continue;
        const otherWindow = other.activeWindows.at(-1);
        if (otherWindow && (!otherWindow.end || parseInstant(otherWindow.end) > parseInstant(activatedAt))) {
          otherWindow.end = activatedAt;
          other.deactivatedAt = activatedAt;
        }
      }
    }
    const existingGeneration = ledger.history.find(entry => (
      entry.config.delivery_config_id === config.delivery_config_id
      && entry.config.delivery_config_version === config.delivery_config_version
    ));
    const entry: StoredConfig = existingGeneration ?? {
      config,
      activatedAt: prior?.activatedAt ?? activatedAt,
      activeWindows: shouldBeActive ? [{ start: activatedAt }] : [],
    };
    if (existingGeneration) {
      const effectiveAt = config.revocation_effective_at ?? activatedAt;
      const openWindow = entry.activeWindows.at(-1);
      if (!shouldBeActive && openWindow && (!openWindow.end || parseInstant(openWindow.end) > parseInstant(effectiveAt))) {
        openWindow.end = effectiveAt;
        entry.deactivatedAt = effectiveAt;
      } else if (shouldBeActive && openWindow?.end && parseInstant(openWindow.end) > parseInstant(activatedAt)) {
        // Reactivation before a scheduled cutoff cancels that cutoff instead
        // of opening an overlapping window for the same generation.
        delete openWindow.end;
        delete entry.deactivatedAt;
      } else if (shouldBeActive && (!openWindow || openWindow.end)) {
        entry.activeWindows.push({ start: activatedAt });
        delete entry.deactivatedAt;
      }
      entry.config = config;
    } else if (!shouldBeActive) {
      entry.deactivatedAt = config.revocation_effective_at ?? activatedAt;
    }
    if (!existingGeneration) ledger.history.push(entry);
    next.set(key, entry);
  }
  for (const [key, prior] of ledger.configs) {
    if (!incomingGenerations.has(key)) {
      const openWindow = prior.activeWindows.at(-1);
      if (openWindow && (!openWindow.end || parseInstant(openWindow.end) > parseInstant(activatedAt))) {
        openWindow.end = activatedAt;
      }
      if (!prior.deactivatedAt || parseInstant(prior.deactivatedAt) > parseInstant(activatedAt)) {
        prior.deactivatedAt = activatedAt;
      }
    }
  }
  ledger.configs = next;
  ledger.version += 1;
}

/** Test/controller-only reset. Kept out of normal buyer inputs. */
export function prepareReportingCoreLifecycleProbe(principal: string | undefined, accountId: string): {
  account_id: string;
  resolved_configuration: CoreConfig;
  delivery_config_id: string;
  delivery_config_version: number;
  reporting_obligation_id: string;
  period: { start: string; end: string };
  expected_at: string;
  recovery_deadline: string;
  simulated_now: string;
} {
  const activatedAt = '2026-08-01T00:00:00.000Z';
  const simulatedNow = '2026-08-01T01:30:00.000Z';
  // `prepare` is a deterministic sandbox reset, not an ordinary account
  // settings retry. Discard any earlier wall-clock configuration for this
  // caller/account so the returned obligation identity and subsequent status
  // read always describe the same fixture generation.
  const nextVersion = (ledgers.get(callerScope(principal, accountId))?.version ?? 0) + 1;
  // One reset seam: every ledger field (including the consumer-status chain and
  // the snapshot identities this caller was issued) is discarded, so a
  // re-prepared fixture cannot inherit a stale buyer statement.
  ledgers.set(callerScope(principal, accountId), { ...emptyLedger(), version: nextVersion });
  replaceReportingConfigurations(principal, accountId, [TRAINING_REPORTING_CORE_CONFIGURATION], activatedAt);
  const ledger = ledgerFor(principal, accountId);
  ledger.virtualNow = simulatedNow;
  ledger.publishedRevisions.clear();
  return {
    account_id: accountId,
    resolved_configuration: structuredClone(TRAINING_REPORTING_CORE_CONFIGURATION),
    delivery_config_id: TRAINING_REPORTING_CORE_CONFIGURATION.delivery_config_id,
    delivery_config_version: TRAINING_REPORTING_CORE_CONFIGURATION.delivery_config_version,
    reporting_obligation_id: obligationId(accountId, TRAINING_REPORTING_CORE_CONFIGURATION, '2026-08-01T01:00:00.000Z'),
    period: { start: '2026-08-01T00:00:00.000Z', end: '2026-08-01T01:00:00.000Z' },
    expected_at: '2026-08-01T02:00:00.000Z',
    recovery_deadline: '2026-08-01T04:00:00.000Z',
    simulated_now: simulatedNow,
  };
}

/** Create a deliberate seller-ledger omission for the buyer reconciliation lab. */
export function omitReportingCoreObligationProbe(principal: string | undefined, accountId: string): {
  account_id: string;
  resolved_configuration: CoreConfig;
  expected_reporting_obligation_id: string;
  omitted_period: { start: string; end: string };
  expected_at: string;
  simulated_now: string;
} {
  const ledger = ledgerFor(principal, accountId);
  const first = [...ledger.configs.values()][0];
  if (!first) throw new Error('Prepare the reporting_core_lifecycle_probe before omitting an obligation.');
  ledger.virtualNow = '2026-08-01T02:30:00.000Z';
  const periodEnd = '2026-08-01T02:00:00.000Z';
  const expectedId = obligationId(accountId, first.config, periodEnd);
  ledger.suppressedObligationIds.add(expectedId);
  ledger.version += 1;
  return {
    account_id: accountId,
    resolved_configuration: structuredClone(first.config),
    expected_reporting_obligation_id: expectedId,
    omitted_period: { start: '2026-08-01T01:00:00.000Z', end: periodEnd },
    expected_at: '2026-08-01T03:00:00.000Z',
    simulated_now: ledger.virtualNow,
  };
}

export function advanceReportingCoreLifecycleProbe(
  principal: string | undefined,
  accountId: string,
  targetHealth: 'delayed' | 'action_required',
): {
  account_id: string;
  delivery_config_id: string;
  delivery_config_version: number;
  reporting_obligation_id: string;
  expected_at: string;
  recovery_deadline: string;
  simulated_now: string;
  target_health: 'delayed' | 'action_required';
} {
  const ledger = ledgerFor(principal, accountId);
  if (ledger.configs.size === 0) throw new Error('Prepare the reporting_core_lifecycle_probe before advancing time.');
  const nextVirtualNow = targetHealth === 'delayed'
    ? '2026-08-01T02:05:00.000Z'
    : '2026-08-01T04:05:00.000Z';
  if (ledger.virtualNow !== nextVirtualNow) ledger.version += 1;
  ledger.virtualNow = nextVirtualNow;
  const first = ledger.history[0];
  if (!first) throw new Error('Prepare the reporting_core_lifecycle_probe before advancing time.');
  return {
    account_id: accountId,
    delivery_config_id: first.config.delivery_config_id,
    delivery_config_version: first.config.delivery_config_version,
    reporting_obligation_id: obligationId(accountId, first.config, '2026-08-01T01:00:00.000Z'),
    expected_at: '2026-08-01T02:00:00.000Z',
    recovery_deadline: '2026-08-01T04:00:00.000Z',
    simulated_now: ledger.virtualNow,
    target_health: targetHealth,
  };
}

/** Deterministic boundary control for source-schema regression tests. */
export function setReportingCoreLifecycleProbeClock(
  principal: string | undefined,
  accountId: string,
  simulatedNow: string,
): void {
  parseInstant(simulatedNow);
  const ledger = ledgerFor(principal, accountId);
  if (ledger.configs.size === 0) throw new Error('Prepare the reporting_core_lifecycle_probe before setting its clock.');
  if (ledger.virtualNow !== simulatedNow) ledger.version += 1;
  ledger.virtualNow = simulatedNow;
}

export function publishZeroRowReportingCoreLifecycleProbe(
  principal: string | undefined,
  accountId: string,
  deliveryConfigId?: string,
): {
  account_id: string;
  delivery_config_id: string;
  delivery_config_version: number;
  reporting_obligation_id: string;
  reporting_revision_id: string;
  revision_content_sha256: string;
  finality: 'snapshot';
  row_count: 0;
  simulated_now: string;
} {
  const ledger = ledgerFor(principal, accountId);
  const first = deliveryConfigId
    ? [...ledger.configs.values()].find(stored => stored.config.delivery_config_id === deliveryConfigId)
    : [...ledger.configs.values()][0];
  if (!first) throw new Error('Prepare the reporting_core_lifecycle_probe before publishing a revision.');
  const end = '2026-08-01T01:00:00.000Z';
  const obligation = obligationId(accountId, first.config, end);
  const publishedAtMs = ledger.virtualNow ? parseInstant(ledger.virtualNow) : Date.now();
  const record = recordsFor(principal, accountId, [first], publishedAtMs)
    .find(candidate => candidate.obligation.reporting_obligation_id === obligation);
  if (!record) throw new Error('The reporting obligation is not yet available at the current fixture time.');
  const revision = commitRevisionContent(ledger, zeroRowRevision(record.obligation, publishedAtMs), []);
  const priorRevision = ledger.publishedRevisions.get(obligation);
  if (JSON.stringify(priorRevision) !== JSON.stringify(revision)) ledger.version += 1;
  ledger.publishedRevisions.set(obligation, revision);
  return {
    account_id: accountId,
    delivery_config_id: first.config.delivery_config_id,
    delivery_config_version: first.config.delivery_config_version,
    reporting_obligation_id: obligation,
    reporting_revision_id: revision.reporting_revision_id,
    revision_content_sha256: revision.revision_content_sha256,
    finality: 'snapshot',
    row_count: 0,
    simulated_now: ledger.virtualNow ?? iso(Date.now()),
  };
}

/** Restate the current provisional Core revision for changed-after-read tests. */
export function restateReportingCoreLifecycleProbeSnapshot(
  principal: string | undefined,
  accountId: string,
): {
  account_id: string;
  reporting_obligation_id: string;
  reporting_revision_id: string;
  supersedes_reporting_revision_id: string;
  revision_content_sha256: string;
  finality: 'snapshot';
  row_count: number;
  simulated_now: string;
} {
  const ledger = ledgerFor(principal, accountId);
  const first = [...ledger.configs.values()][0];
  if (!first) throw new Error('Prepare the reporting_core_lifecycle_probe before restating a revision.');
  const obligation = obligationId(accountId, first.config, '2026-08-01T01:00:00.000Z');
  const current = ledger.publishedRevisions.get(obligation);
  if (!current) throw new Error('Publish a snapshot revision before restating it.');
  const restatementId = stableId('reporting-revision', [obligation, 'snapshot-v2']);

  // Controller operations are convergent: an exact retry returns the already
  // committed restatement instead of attempting to restate it again.
  if (current.reporting_revision_id === restatementId) {
    if (current.finality !== 'snapshot') throw new Error('The current restatement is not a snapshot revision.');
    if (!current.supersedes_reporting_revision_id) throw new Error('The current restatement has no superseded revision identity.');
    return {
      account_id: accountId,
      reporting_obligation_id: obligation,
      reporting_revision_id: current.reporting_revision_id,
      supersedes_reporting_revision_id: current.supersedes_reporting_revision_id,
      revision_content_sha256: current.revision_content_sha256,
      finality: 'snapshot',
      row_count: current.row_count,
      simulated_now: ledger.virtualNow ?? iso(Date.now()),
    };
  }
  if (current.finality !== 'snapshot') throw new Error('Only a snapshot revision can be restated; official revisions are terminal.');
  const content = ledger.revisionContents.get(current.reporting_revision_id);
  if (!content) throw new Error('The current snapshot has no retained exact content.');
  const restatedAt = iso(Math.max(
    parseInstant(current.created_at) + 1_000,
    ledger.virtualNow ? parseInstant(ledger.virtualNow) + 1_000 : Date.now(),
  ));
  const { revision_content_sha256: _priorDigest, ...currentMetadata } = current;
  const restated = commitRevisionContent(ledger, {
    ...currentMetadata,
    reporting_revision_id: restatementId,
    supersedes_reporting_revision_id: current.reporting_revision_id,
    observed_at: restatedAt,
    created_at: restatedAt,
  }, content.rows);
  ledger.publishedRevisions.set(obligation, restated);
  ledger.virtualNow = restatedAt;
  ledger.version += 1;
  return {
    account_id: accountId,
    reporting_obligation_id: obligation,
    reporting_revision_id: restated.reporting_revision_id,
    supersedes_reporting_revision_id: current.reporting_revision_id,
    revision_content_sha256: restated.revision_content_sha256,
    finality: 'snapshot',
    row_count: restated.row_count,
    simulated_now: ledger.virtualNow ?? iso(Date.now()),
  };
}

/**
 * Restate the current provisional revision the caller already reported as
 * `received`, so the stale-received grace projection is gradable without a
 * wall-clock wait. The fixture binds the restatement to a named prior read and
 * returns the grace boundary derived from the installed schedule's
 * `delivery_sla`; `advanceTo` parks the virtual clock on either side of it.
 */
export function restateAfterReceivedReportingCoreLifecycleProbe(
  principal: string | undefined,
  accountId: string,
  receivedReportingRevisionId: string,
  advanceTo: 'within_grace' | 'past_grace' = 'within_grace',
): {
  account_id: string;
  reporting_obligation_id: string;
  received_reporting_revision_id: string;
  reporting_revision_id: string;
  supersedes_reporting_revision_id: string;
  revision_content_sha256: string;
  finality: 'snapshot';
  row_count: number;
  restated_at: string;
  stale_received_grace_deadline: string;
  expected_mismatch_severity: 'delayed' | 'action_required';
  simulated_now: string;
} {
  const ledger = ledgerFor(principal, accountId);
  const first = [...ledger.configs.values()][0];
  if (!first) throw new Error('Prepare the reporting_core_lifecycle_probe before restating a received revision.');
  const obligation = obligationId(accountId, first.config, '2026-08-01T01:00:00.000Z');
  const current = ledger.publishedRevisions.get(obligation);
  if (!current) throw new Error('Publish a snapshot revision before restating it.');
  // The caller must name the revision it actually read: either the revision
  // still current, or — on a convergent retry — the one this fixture already
  // superseded. Restating into a vacuum would not exercise stale-received.
  const alreadyRestated = current.supersedes_reporting_revision_id === receivedReportingRevisionId;
  if (!alreadyRestated && current.reporting_revision_id !== receivedReportingRevisionId) {
    throw new Error('received_reporting_revision_id must name the revision this caller currently reports as received.');
  }
  // This seller advertises consumer_status_task, so the fixture additionally
  // requires the buyer-attributed read it claims to be overtaking. Without it
  // there is no stale-received projection to grade, only a bare restatement.
  if (!currentReceivedConsumerStatusForRevision(principal, accountId, receivedReportingRevisionId)) {
    throw new Error('received_reporting_revision_id requires a current received consumer status from this caller naming that revision.');
  }
  const restated = restateReportingCoreLifecycleProbeSnapshot(principal, accountId);
  const restatedRevision = ledger.publishedRevisions.get(obligation);
  if (!restatedRevision) throw new Error('The restated snapshot is not readable in the fixture ledger.');
  const restatedAtMs = parseInstant(restatedRevision.created_at);
  const { slaMs } = scheduleTiming(first.config.schedule);
  const graceDeadlineMs = restatedAtMs + (slaMs > 0 ? slaMs : RECOVERY_WINDOW_MS);
  const simulatedNow = advanceTo === 'past_grace' ? iso(graceDeadlineMs + 1_000) : iso(restatedAtMs);
  if (ledger.virtualNow !== simulatedNow) ledger.version += 1;
  ledger.virtualNow = simulatedNow;
  return {
    account_id: accountId,
    reporting_obligation_id: obligation,
    received_reporting_revision_id: receivedReportingRevisionId,
    reporting_revision_id: restated.reporting_revision_id,
    supersedes_reporting_revision_id: restated.supersedes_reporting_revision_id,
    revision_content_sha256: restated.revision_content_sha256,
    finality: 'snapshot',
    row_count: restated.row_count,
    restated_at: iso(restatedAtMs),
    stale_received_grace_deadline: iso(graceDeadlineMs),
    expected_mismatch_severity: advanceTo === 'past_grace' ? 'action_required' : 'delayed',
    simulated_now: simulatedNow,
  };
}

/**
 * Park the virtual clock strictly past the buyer's consumer-status deadline —
 * `expected_at` plus the advertised `automated_recovery_window_seconds` —
 * without recording any statement. It makes the counted-silence projection
 * gradable: `obligation_counts.consumer_status_pending` rises, and nothing
 * else in the response moves.
 */
export function advancePastConsumerStatusDeadlineProbe(
  principal: string | undefined,
  accountId: string,
): {
  account_id: string;
  delivery_config_id: string;
  delivery_config_version: number;
  reporting_obligation_id: string;
  expected_at: string;
  automated_recovery_window_seconds: number;
  consumer_status_deadline: string;
  simulated_now: string;
} {
  const ledger = ledgerFor(principal, accountId);
  const first = [...ledger.configs.values()][0];
  if (!first) throw new Error('Prepare the reporting_core_lifecycle_probe before advancing past the consumer status deadline.');
  const periodEnd = '2026-08-01T01:00:00.000Z';
  const { slaMs } = scheduleTiming(first.config.schedule);
  const expectedAtMs = parseInstant(periodEnd) + slaMs;
  const deadlineMs = expectedAtMs + RECOVERY_WINDOW_MS;
  const simulatedNow = iso(deadlineMs + 1_000);
  if (ledger.virtualNow !== simulatedNow) ledger.version += 1;
  ledger.virtualNow = simulatedNow;
  return {
    account_id: accountId,
    delivery_config_id: first.config.delivery_config_id,
    delivery_config_version: first.config.delivery_config_version,
    reporting_obligation_id: obligationId(accountId, first.config, periodEnd),
    expected_at: iso(expectedAtMs),
    automated_recovery_window_seconds: RECOVERY_WINDOW_MS / 1_000,
    consumer_status_deadline: iso(deadlineMs),
    simulated_now: simulatedNow,
  };
}

/**
 * Park the virtual clock strictly past the open mismatch's escalation boundary
 * — its `opened_at` plus the advertised `consumer_mismatch_escalation_seconds`
 * — and report both boundaries. When the open mismatch is a stale `received`,
 * the returned grace deadline is still in the future, so a storyboard can
 * grade that the escalation boundary *takes precedence over* the grace window
 * rather than merely following it.
 */
export function advancePastConsumerMismatchEscalationProbe(
  principal: string | undefined,
  accountId: string,
): {
  account_id: string;
  issue_id: string;
  issue_opened_at: string;
  consumer_mismatch_escalation_seconds: number;
  consumer_mismatch_escalation_deadline: string;
  expected_recommended_action: 'contact_buyer' | 'contact_seller' | 'contact_provider';
  stale_received_grace_deadline?: string;
  simulated_now: string;
} {
  const ledger = ledgerFor(principal, accountId);
  const first = [...ledger.configs.values()][0];
  if (!first) throw new Error('Prepare the reporting_core_lifecycle_probe before advancing past the escalation window.');
  const nowMs = ledger.virtualNow ? parseInstant(ledger.virtualNow) : Date.now();
  const records = recordsFor(principal, accountId, [first], nowMs);
  const projection = projectConsumerStatus(
    principal, accountId, ledger, [first], records, records, nowMs, undefined, () => true,
  );
  const open = projection.diagnoses[0];
  if (!open) {
    throw new Error('Record a conflicting consumer status before advancing past the escalation window.');
  }
  const openedAtMs = parseInstant(open.openedAt);
  const escalationDeadlineMs = openedAtMs + CONSUMER_MISMATCH_ESCALATION_SECONDS * 1_000;
  const simulatedNow = iso(Math.max(nowMs, escalationDeadlineMs) + 1_000);
  if (ledger.virtualNow !== simulatedNow) ledger.version += 1;
  ledger.virtualNow = simulatedNow;
  return {
    account_id: accountId,
    issue_id: open.issueId,
    // Re-emission never advances opened_at, so the window cannot be reset by
    // polling: the boundary below is a property of the issue, not of the read.
    issue_opened_at: open.openedAt,
    consumer_mismatch_escalation_seconds: CONSUMER_MISMATCH_ESCALATION_SECONDS,
    consumer_mismatch_escalation_deadline: iso(escalationDeadlineMs),
    expected_recommended_action: contactActionFor(open.diagnosis.responsibleParty),
    ...(open.diagnosis.staleReceivedGraceDeadlineMs !== undefined && {
      stale_received_grace_deadline: iso(open.diagnosis.staleReceivedGraceDeadlineMs),
    }),
    simulated_now: simulatedNow,
  };
}

/** Publish deterministic non-empty Core rows for exact-revision conformance. */
export function publishReportingCoreLifecycleProbeRows(
  principal: string | undefined,
  accountId: string,
  rows: Array<{
    period_start: string;
    period_end: string;
    impressions: number;
    dimensions?: Record<string, string | number | boolean | null>;
    metrics?: Record<string, string | number | boolean | null>;
  }>,
  revisionMetadata: Partial<Pick<ReportingRevision, 'reporting_revision_id' | 'created_at' | 'observed_at' | 'control_totals'>> = {},
): { reporting_revision_id: string; row_count: number; revision_content_sha256: string } {
  const ledger = ledgerFor(principal, accountId);
  const first = [...ledger.configs.values()][0];
  if (!first) throw new Error('Prepare the reporting_core_lifecycle_probe before publishing a revision.');
  const obligation = obligationId(accountId, first.config, '2026-08-01T01:00:00.000Z');
  const record = recordsFor(principal, accountId, [first], ledger.virtualNow ? parseInstant(ledger.virtualNow) : Date.now())
    .find(candidate => candidate.obligation.reporting_obligation_id === obligation);
  if (!record) throw new Error('The reporting obligation is not yet available at the current fixture time.');
  const impressions = rows.reduce((total, row) => total + row.impressions, 0);
  const revision = commitRevisionContent(ledger, {
    ...zeroRowRevision(record.obligation, ledger.virtualNow ? parseInstant(ledger.virtualNow) : Date.now()),
    ...revisionMetadata,
    row_count: rows.length,
    control_totals: revisionMetadata.control_totals
      ?? [{ name: 'impressions', value: String(impressions), value_type: 'integer', unit: 'impressions' }],
  }, rows);
  ledger.publishedRevisions.set(obligation, revision);
  ledger.version += 1;
  return { reporting_revision_id: revision.reporting_revision_id, row_count: revision.row_count, revision_content_sha256: revision.revision_content_sha256 };
}

/**
 * The fixed two-row Core vector that `reporting_core_lifecycle_probe`
 * `publish_nonempty` commits. `reporting-core.yaml` pins every byte of it
 * (identity, totals, periods, dimensions, metrics) and the RFC 8785/JCS
 * binding digest literally, and has shipped that vector since 3.2.0-rc.1,
 * because the runner has no check that recomputes a digest from captured
 * values. The revision identity is therefore part of the vector, not derived
 * from the caller's account or obligation.
 */
export const REPORTING_CORE_NONEMPTY_VECTOR = {
  reporting_revision_id: 'reporting-revision.ecc62efa00946aa1e2788ad9',
  rows: [
    {
      period_start: '2026-08-01T00:00:00.000Z', period_end: '2026-08-01T01:00:00.000Z', impressions: 2,
      dimensions: { media_buy_id: 'media-buy-core-001', package_id: 'package-core-001', country: 'US' },
      metrics: { impressions: 2, clicks: 1 },
    },
    {
      period_start: '2026-08-01T00:00:00.000Z', period_end: '2026-08-01T01:00:00.000Z', impressions: 3,
      dimensions: { media_buy_id: 'media-buy-core-002', package_id: 'package-core-002', country: 'CA' },
      metrics: { impressions: 3, clicks: 0 },
    },
  ],
};

/** Commit {@link REPORTING_CORE_NONEMPTY_VECTOR} for the prepared Core obligation. */
export function publishReportingCoreLifecycleProbeVector(
  principal: string | undefined,
  accountId: string,
): { reporting_revision_id: string; row_count: number; revision_content_sha256: string } {
  return publishReportingCoreLifecycleProbeRows(
    principal,
    accountId,
    structuredClone(REPORTING_CORE_NONEMPTY_VECTOR.rows),
    { reporting_revision_id: REPORTING_CORE_NONEMPTY_VECTOR.reporting_revision_id },
  );
}

/**
 * Controller-only Reliable Reporting integrity fixture. The period spans the
 * 2026 New York fall-back boundary, proving a source-calendar day is not a
 * fixed 24-hour UTC bucket.
 */
export function prepareReliableReportingCoreIntegrityProbe(
  principal: string | undefined,
  accountId: string,
): {
  account_id: string;
  reporting_obligation_id: string;
  period_timezone: 'America/New_York';
  period_duration: 'P1D';
} {
  const config: CoreConfig = {
    delivery_config_id: 'reliable-reporting-core-integrity',
    delivery_config_version: 1,
    offering_id: 'reliable-reporting-core-integrity',
    active: true,
    feed_purpose: 'billing',
    report_definition_id: 'training_source_calendar_billing_v1',
    reporting_profile: 'training_delivery_summary_v1',
    scope: { all_media_buys: true },
    coverage_requirement: 'full',
    required_finality: 'official',
    reconciliation_mode: 'delivery_only',
    schedule: {
      period_duration: 'P1D',
      alignment: 'source_timezone',
      period_timezone: 'America/New_York',
      delivery_sla: 'PT4H',
    },
  };
  const period = {
    start: '2026-11-01T04:00:00.000Z',
    end: '2026-11-02T05:00:00.000Z',
    source_timezone: 'America/New_York',
  };
  const obligation = obligationId(accountId, config, period.end);
  const evaluatedAt = '2026-11-02T06:00:00.000Z';
  const coverage = emptyCoverage(period.end, []);
  const record: LedgerRecord = {
    obligation: {
      reporting_obligation_id: obligation,
      delivery_config_id: config.delivery_config_id,
      delivery_config_version: config.delivery_config_version,
      report_definition_id: config.report_definition_id,
      feed_purpose: config.feed_purpose,
      reporting_profile: config.reporting_profile,
      account_id: accountId,
      media_buy_ids: [],
      scope_resolved_at: period.end,
      coverage,
      period,
      expected_at: '2026-11-02T09:00:00.000Z',
      schedule: config.schedule,
      required_finality: 'official',
      reconciliation_mode: 'delivery_only',
      reconciliation_status: 'not_required',
      health: 'waiting',
      production_status: 'pending',
      revision_count: 0,
      adjustment_count: 0,
      issues: [],
    } as ReportingObligation,
  };
  const stored: StoredConfig = {
    config,
    activatedAt: period.start,
    activeWindows: [{ start: period.start }],
  };
  const ledger = emptyLedger();
  ledger.version = (ledgers.get(callerScope(principal, accountId))?.version ?? 0) + 1;
  ledger.configs.set(generationKey(config), stored);
  ledger.history.push(stored);
  ledger.virtualNow = evaluatedAt;
  ledger.integrityRecords = [record];
  ledgers.set(callerScope(principal, accountId), ledger);
  return {
    account_id: accountId,
    reporting_obligation_id: obligation,
    period_timezone: 'America/New_York',
    period_duration: 'P1D',
  };
}

/**
 * Run the real source-timezone scheduler on both 2026 DST transitions. This
 * intentionally does not reuse the hand-authored integrity record below: the
 * returned boundaries come from recordsFor's installed configuration path.
 */
export function probeReportingSourceCalendarDst(
  principal: string | undefined,
  accountId: string,
): {
  fall_back: { start: string; end: string; expected_at: string };
  spring_forward: { start: string; end: string; expected_at: string };
} {
  const configFor = (id: string): CoreConfig => ({
    delivery_config_id: id,
    delivery_config_version: 1,
    offering_id: TRAINING_REPORTING_SOURCE_CALENDAR_OFFERING.offering_id,
    active: true,
    feed_purpose: 'analytics',
    report_definition_id: TRAINING_REPORTING_SOURCE_CALENDAR_OFFERING.report_definition_id,
    reporting_profile: TRAINING_REPORTING_SOURCE_CALENDAR_OFFERING.reporting_profile.id,
    scope: { all_media_buys: true },
    coverage_requirement: 'full',
    required_finality: 'official',
    reconciliation_mode: 'delivery_only',
    schedule: structuredClone(TRAINING_REPORTING_SOURCE_CALENDAR_OFFERING.schedule),
    method: {
      pattern: TRAINING_REPORTING_SOURCE_CALENDAR_OFFERING.method.pattern,
      transport: TRAINING_REPORTING_SOURCE_CALENDAR_OFFERING.method.transport,
      orchestration: TRAINING_REPORTING_SOURCE_CALENDAR_OFFERING.method.orchestration,
      destination: {
        mode: 'provision',
        provider: TRAINING_REPORTING_SOURCE_CALENDAR_OFFERING.method.provider,
        access_mode: TRAINING_REPORTING_SOURCE_CALENDAR_OFFERING.method.access_mode,
        recipient: { identity: 'source-calendar-dst-probe' },
      },
    },
  });
  const read = (probeAccountId: string, config: CoreConfig, activatedAt: string, now: string, start: string) => {
    replaceReportingConfigurations(principal, probeAccountId, [config], activatedAt);
    setReportingCoreLifecycleProbeClock(principal, probeAccountId, now);
    const response = getReportingStatusForAccount({ view: 'periods' } as TrainingGetReportingStatusRequest, principal, probeAccountId);
    const period = response.periods?.find(candidate => candidate.period.start === start);
    if (!period) throw new Error(`Source-calendar scheduler did not generate ${start}.`);
    return { start: period.period.start, end: period.period.end, expected_at: period.expected_at };
  };
  return {
    fall_back: read(`${accountId}:dst-fall`, configFor('dst-fall'), '2026-10-30T04:00:00.000Z', '2026-11-03T12:00:00.000Z', '2026-11-01T04:00:00.000Z'),
    spring_forward: read(`${accountId}:dst-spring`, configFor('dst-spring'), '2026-03-06T05:00:00.000Z', '2026-03-10T12:00:00.000Z', '2026-03-08T05:00:00.000Z'),
  };
}

export function publishReliableReportingCoreIntegrityCorrection(
  principal: string | undefined,
  accountId: string,
): {
  account_id: string;
  reporting_obligation_id: string;
  reporting_revision_id: string;
  reporting_adjustment_id: string;
  notification_order: ['adjustment', 'revision', 'adjustment'];
} {
  const ledger = ledgerFor(principal, accountId);
  const record = ledger.integrityRecords?.[0];
  if (!record) throw new Error('Prepare reliable_reporting_core_integrity_probe before publication.');
  const revisionIdValue = stableId('reporting-revision', [record.obligation.reporting_obligation_id, 'official-v1']);
  const revision: PendingReportingRevision = {
    reporting_revision_id: revisionIdValue,
    report_definition_id: record.obligation.report_definition_id,
    report_definition_uri: TRAINING_SOURCE_CALENDAR_DEFINITION_URI,
    report_definition_sha256: TRAINING_SOURCE_CALENDAR_DEFINITION_SHA256,
    reporting_profile: record.obligation.reporting_profile,
    schema_version: '1.0',
    schema_uri: TRAINING_SCHEMA_URI,
    schema_sha256: TRAINING_SCHEMA_SHA256,
    schema_dialect: 'https://json-schema.org/draft/2020-12/schema',
    schema_ref_policy: 'local_fragment_only',
    account_id: accountId,
    media_buy_ids: [],
    coverage: record.obligation.coverage,
    period: record.obligation.period,
    finality: 'official',
    finality_basis: 'contractual_cutoff',
    finality_policy_id: 'training_source_cutoff',
    finalized_at: '2026-11-02T09:00:00.000Z',
    observed_at: '2026-11-02T09:00:00.000Z',
    data_through: record.obligation.period.end,
    data_through_precision: 'exact',
    row_count: 0,
    control_totals: [],
    created_at: '2026-11-02T09:00:01.000Z',
  };
  const adjustment: TrainingReportingAdjustment = {
    reporting_adjustment_id: stableId('reporting-adjustment', [revisionIdValue, 'source-correction-v1']),
    adjusts_reporting_revision_id: revisionIdValue,
    reason_code: 'source_correction',
    reason_detail: 'Deterministic post-official source correction for checkpoint recovery.',
    accounting_period: {
      start: '2026-11-02T00:00:00.000Z',
      end: '2026-12-01T00:00:00.000Z',
    },
    control_total_deltas: [{ name: 'impressions', value: '-1', value_type: 'integer', unit: 'impressions' }],
    correction_observed_at: '2026-11-02T10:00:00.000Z',
    created_at: '2026-11-02T10:00:01.000Z',
  };
  const committedRevision = commitRevisionContent(ledger, revision, []);
  record.revision = committedRevision;
  record.obligation = {
    ...record.obligation,
    health: 'complete',
    production_status: 'published',
    revision_count: 1,
    adjustment_count: 1,
    issues: [],
  } as ReportingObligation;
  ledger.publishedRevisions.set(record.obligation.reporting_obligation_id, committedRevision);
  ledger.adjustments.set(adjustment.reporting_adjustment_id, adjustment);
  ledger.virtualNow = '2026-11-02T10:01:00.000Z';
  ledger.version += 1;
  return {
    account_id: accountId,
    reporting_obligation_id: record.obligation.reporting_obligation_id,
    reporting_revision_id: revisionIdValue,
    reporting_adjustment_id: adjustment.reporting_adjustment_id,
    notification_order: ['adjustment', 'revision', 'adjustment'],
  };
}

function prepareReliableReportingOptionalTierProbe(
  principal: string | undefined,
  accountId: string,
  tier: 'managed' | 'reconciled',
): {
  account_id: string;
  reporting_obligation_id: string;
  reporting_revision_id: string;
  reporting_materialization_id: string;
  destination_ref: string;
  canonical_content_digest?: ReportingRevision['canonical_content_digest'];
} {
  const reconciled = tier === 'reconciled';
  const config: CoreConfig = {
    delivery_config_id: reconciled ? 'rr-reconciled-billing' : 'rr-managed-delivery',
    delivery_config_version: 1,
    offering_id: reconciled
      ? TRAINING_REPORTING_RECONCILED_OFFERING.offering_id
      : TRAINING_REPORTING_MANAGED_OFFERING.offering_id,
    active: true,
    feed_purpose: reconciled ? 'billing' : 'analytics',
    report_definition_id: 'training_delivery_summary_v1',
    reporting_profile: 'training_delivery_summary_v1',
    scope: { all_media_buys: true },
    coverage_requirement: 'full',
    required_finality: 'official',
    reconciliation_mode: reconciled ? 'consumer_receipt' : 'delivery_only',
    schedule: { period_duration: 'P1D', alignment: 'utc', delivery_sla: 'PT4H' },
    method: {
      pattern: TRAINING_REPORTING_MANAGED_OFFERING.method.pattern,
      transport: TRAINING_REPORTING_MANAGED_OFFERING.method.transport,
      orchestration: TRAINING_REPORTING_MANAGED_OFFERING.method.orchestration,
      destination: {
        mode: 'provision',
        provider: TRAINING_REPORTING_MANAGED_OFFERING.method.provider,
        access_mode: TRAINING_REPORTING_MANAGED_OFFERING.method.access_mode,
        recipient: { identity: 'reliable-reporting-training-recipient' },
      },
    },
  };
  const period = { start: '2026-08-26T00:00:00.000Z', end: '2026-08-27T00:00:00.000Z', source_timezone: 'UTC' };
  const obligationIdValue = obligationId(accountId, config, period.end);
  const revisionIdValue = stableId('reporting-revision', [obligationIdValue, 'official-v1']);
  const materializationId = stableId('reporting-materialization', [revisionIdValue, tier]);
  const destinationRef = reconciled ? 'rr-billing-destination' : 'rr-managed-dataset';
  const digest: NonNullable<ReportingRevision['canonical_content_digest']> = {
    algorithm: 'sha256',
    value: 'bcd079902f3c8edb4315dbbdaf9b4e37f6fd5af33c80d1fe6ac8c655581342d4',
    canonicalization_id: 'billing-rows-v1',
    canonicalization_uri: 'https://test-agent.adcontextprotocol.org/reporting/canonicalization/billing-rows-v1.json',
    canonicalization_sha256: TRAINING_CANONICALIZATION_SHA256,
  };
  const coverage = emptyCoverage(period.end, []);
  const revision: PendingReportingRevision = {
    reporting_revision_id: revisionIdValue,
    report_definition_id: config.report_definition_id,
    report_definition_uri: TRAINING_DEFINITION_URI,
    report_definition_sha256: TRAINING_DEFINITION_SHA256,
    reporting_profile: config.reporting_profile,
    schema_version: '1.0',
    schema_uri: TRAINING_SCHEMA_URI,
    schema_sha256: TRAINING_SCHEMA_SHA256,
    schema_dialect: 'https://json-schema.org/draft/2020-12/schema',
    schema_ref_policy: 'local_fragment_only',
    account_id: accountId,
    media_buy_ids: [],
    coverage,
    period,
    finality: 'official',
    finality_basis: 'contractual_cutoff',
    finality_policy_id: 'training_snapshot',
    finalized_at: '2026-08-27T04:00:00.000Z',
    observed_at: '2026-08-27T04:00:00.000Z',
    data_through: period.end,
    data_through_precision: 'exact',
    row_count: reconciled ? 2 : 0,
    control_totals: reconciled ? [
      { name: 'impressions', value: '5', value_type: 'integer', unit: 'impressions' },
      { name: 'spend', value: '8.00', value_type: 'decimal', unit: 'USD' },
    ] : [],
    ...(reconciled && { canonical_content_digest: digest }),
    created_at: '2026-08-27T04:00:01.000Z',
  };
  const materialization: Record<string, unknown> = {
    reporting_materialization_id: materializationId,
    reporting_revision_id: revisionIdValue,
    reporting_obligation_id: obligationIdValue,
    delivery_config_id: config.delivery_config_id,
    delivery_config_version: 1,
    destination_ref: destinationRef,
    feed_purpose: config.feed_purpose,
    method: 'dataset_share',
    transport: 'training_dataset',
    attempt: 1,
    status: 'available',
    ready_at: '2026-08-27T04:00:02.000Z',
    resource: {
      resource_ref: `${materializationId}-resource`,
      kind: 'dataset',
      location: `training/reliable-reporting/${tier}`,
      native_version_ref: `${revisionIdValue}:v1`,
      immutability: 'native_version',
      expires_at: '2026-09-27T04:00:02.000Z',
    },
    verification: reconciled ? {
      verified_at: '2026-08-27T04:00:02.000Z',
      verification_path: 'representative_consumer',
      verification_profile: 'canonical_digest',
      row_count: 2,
      control_totals: revision.control_totals,
      canonical_content_digest: digest,
    } : {
      verified_at: '2026-08-27T04:00:02.000Z',
      verification_path: 'representative_consumer',
      verification_profile: 'native_commit',
      row_count: 0,
      control_totals: [],
      native_commit_evidence: {
        native_version_ref: `${revisionIdValue}:v1`,
        observed_through: 'representative_consumer',
      },
    },
    created_at: '2026-08-27T04:00:00.000Z',
  };
  const stored: StoredConfig = { config, activatedAt: period.start, activeWindows: [{ start: period.start }] };
  const ledger = emptyLedger();
  ledger.version = (ledgers.get(callerScope(principal, accountId))?.version ?? 0) + 1;
  ledger.configs.set(generationKey(config), stored);
  ledger.history.push(stored);
  ledger.virtualNow = '2026-08-27T04:01:00.000Z';
  const committedRevision = commitRevisionContent(ledger, revision, reconciled ? [
    { period_start: period.start, period_end: period.end, impressions: 2 },
    { period_start: period.start, period_end: period.end, impressions: 3 },
  ] : []);
  const record: LedgerRecord = {
    obligation: {
      reporting_obligation_id: obligationIdValue,
      delivery_config_id: config.delivery_config_id,
      delivery_config_version: 1,
      report_definition_id: config.report_definition_id,
      feed_purpose: config.feed_purpose,
      reporting_profile: config.reporting_profile,
      account_id: accountId,
      media_buy_ids: [],
      scope_resolved_at: period.end,
      coverage,
      period,
      expected_at: '2026-08-27T04:00:00.000Z',
      schedule: config.schedule,
      destination_ref: destinationRef,
      required_finality: 'official',
      reconciliation_mode: config.reconciliation_mode,
      reconciliation_status: reconciled ? 'pending' : 'not_required',
      health: reconciled ? 'waiting' : 'complete',
      production_status: 'published',
      revision_count: 1,
      adjustment_count: 0,
      materialization_count: 1,
      successful_materialization_count: 1,
      receipt_count: 0,
      accepted_receipt_count: 0,
      issues: [],
      resource_retained_until: '2026-09-27T04:00:02.000Z',
    } as ReportingObligation,
    revision: committedRevision,
  };
  ledger.integrityRecords = [record];
  ledger.publishedRevisions.set(obligationIdValue, committedRevision);
  ledger.materializations = [materialization];
  ledger.managedResourceReadable = true;
  ledger.managedAccessRevoked = false;
  if (reconciled) refreshReconciledIntegrityState(ledger);
  ledgers.set(callerScope(principal, accountId), ledger);
  return {
    account_id: accountId,
    reporting_obligation_id: obligationIdValue,
    reporting_revision_id: revisionIdValue,
    reporting_materialization_id: materializationId,
    destination_ref: destinationRef,
    ...(reconciled && { canonical_content_digest: digest }),
  };
}

export function prepareReliableReportingManagedDeliveryProbe(principal: string | undefined, accountId: string) {
  return prepareReliableReportingOptionalTierProbe(principal, accountId, 'managed');
}

export function updateReliableReportingManagedDeliveryProbe(
  principal: string | undefined,
  accountId: string,
  operation: 'suppress_readiness' | 'advance_within_retention' | 'revoke_access',
): Record<string, unknown> {
  const ledger = ledgerFor(principal, accountId);
  const materialization = ledger.materializations[0];
  if (!materialization) throw new Error('Prepare reliable_reporting_managed_delivery_probe first.');
  if (operation === 'suppress_readiness') return { readiness_notification_suppressed: true };
  if (operation === 'advance_within_retention') {
    ledger.virtualNow = '2026-09-26T04:00:02.000Z';
    return { resource_readable: ledger.managedResourceReadable === true, reporting_materialization_id: materialization.reporting_materialization_id };
  }
  ledger.managedAccessRevoked = true;
  ledger.managedResourceReadable = false;
  ledger.version += 1;
  return {
    access_revoked: true,
    historical_metadata_retained: ledger.materializations.length === 1,
    revocation_elapsed_seconds: 30,
    reporting_materialization_id: materialization.reporting_materialization_id,
  };
}

export function prepareReliableReportingReconciledBillingProbe(principal: string | undefined, accountId: string) {
  return prepareReliableReportingOptionalTierProbe(principal, accountId, 'reconciled');
}

export function publishReliableReportingReconciledAdjustments(
  principal: string | undefined,
  accountId: string,
): { adjustments: TrainingReportingAdjustment[]; disputed_observed_adjustment_sha256: string } {
  const ledger = ledgerFor(principal, accountId);
  const record = ledger.integrityRecords?.[0];
  const revision = record?.revision;
  if (!record || !revision) throw new Error('Prepare reliable_reporting_reconciled_billing_probe first.');
  const definitions: Array<Omit<TrainingReportingAdjustment, 'canonical_adjustment_sha256'>> = [
    {
      reporting_adjustment_id: stableId('reporting-adjustment', [revision.reporting_revision_id, 'accepted']),
      adjusts_reporting_revision_id: revision.reporting_revision_id,
      reason_code: 'invalid_traffic',
      accounting_period: { start: '2026-08-29T00:00:00.000Z', end: '2026-09-01T00:00:00.000Z' },
      control_total_deltas: [{ name: 'impressions', value: '-1', value_type: 'integer', unit: 'impressions' }],
      correction_observed_at: '2026-08-29T10:00:00.000Z',
      created_at: '2026-08-29T10:00:01.000Z',
    },
    {
      reporting_adjustment_id: stableId('reporting-adjustment', [revision.reporting_revision_id, 'disputed']),
      adjusts_reporting_revision_id: revision.reporting_revision_id,
      reason_code: 'source_correction',
      accounting_period: { start: '2026-08-29T00:00:00.000Z', end: '2026-09-01T00:00:00.000Z' },
      control_total_deltas: [{ name: 'spend', value: '-0.50', value_type: 'decimal', unit: 'USD' }],
      correction_observed_at: '2026-08-29T10:00:00.000Z',
      created_at: '2026-08-29T10:00:02.000Z',
    },
  ];
  const adjustments = definitions.map(definition => ({
    ...definition,
    canonical_adjustment_sha256: createHash('sha256').update(canonicalize(definition)).digest('hex'),
  }));
  for (const adjustment of adjustments) ledger.adjustments.set(adjustment.reporting_adjustment_id, adjustment);
  refreshReconciledIntegrityState(ledger);
  ledger.virtualNow = '2026-08-29T10:00:03.000Z';
  ledger.version += 1;
  return { adjustments, disputed_observed_adjustment_sha256: '0'.repeat(64) };
}

export function obligationId(accountId: string, config: Pick<CoreConfig, 'delivery_config_id' | 'delivery_config_version'>, periodEnd: string): string {
  return stableId('reporting-obligation', [accountId, config.delivery_config_id, String(config.delivery_config_version), periodEnd]);
}

function revisionId(obligationIdValue: string): string {
  return stableId('reporting-revision', [obligationIdValue, 'zero-row-v1']);
}

interface ReportingCoverageFixture {
  status: 'full' | 'partial' | 'none' | 'unknown';
  evaluated_at: string;
  media_buy_ids: string[];
  fully_covered_media_buy_ids: string[];
  partially_covered_media_buy_ids: string[];
  unsupported_media_buy_ids: string[];
  unknown_media_buy_ids: string[];
  package_ids: string[];
  covered_package_ids: string[];
  unsupported_package_ids: string[];
  unknown_package_ids: string[];
  limitations: Array<{ reason: 'offering_unsupported'; media_buy_id: string; package_ids?: [string, ...string[]] }>;
}

function emptyCoverage(evaluatedAt: string, mediaBuyIds: string[]): ReportingCoverageFixture {
  return {
    status: 'full' as const,
    evaluated_at: evaluatedAt,
    media_buy_ids: mediaBuyIds,
    fully_covered_media_buy_ids: mediaBuyIds,
    partially_covered_media_buy_ids: [],
    unsupported_media_buy_ids: [],
    unknown_media_buy_ids: [],
    package_ids: [],
    covered_package_ids: [],
    unsupported_package_ids: [],
    unknown_package_ids: [],
    limitations: [],
  };
}

export interface ReportingMediaBuyCandidate {
  mediaBuyId: string;
  startTime: string;
  endTime: string;
  knownAt: string;
  effectiveAt?: string;
  packages?: ReportingPackageApplicability[];
}

interface ReportingPackageApplicability {
  packageId: string;
  /** Legacy deterministic fixtures may provide the already-resolved answer. */
  supported?: boolean;
  /** Runtime callers preserve the product's atomic offering applicability. */
  offeringIds?: string[];
}

function packageSupportsOffering(pkg: ReportingPackageApplicability, offeringId: string): boolean {
  return pkg.offeringIds ? pkg.offeringIds.includes(offeringId) : pkg.supported === true;
}

function candidateStateMap(candidates: ReportingMediaBuyCandidate[]): ReportingLedger['mediaBuyCandidates'] {
  return new Map(candidates.map(candidate => [candidate.mediaBuyId, [{
    effectiveAt: candidate.effectiveAt ?? candidate.knownAt,
    start: candidate.startTime,
    end: candidate.endTime,
    knownAt: candidate.knownAt,
    packages: structuredClone(candidate.packages ?? []),
  }]]));
}

function candidateAt(
  history: ReportingMediaBuyCandidateState[],
  instantMs: number,
): ReportingMediaBuyCandidateState | undefined {
  return [...history]
    .filter(candidate => parseInstant(candidate.effectiveAt) <= instantMs)
    .sort((left, right) => left.effectiveAt.localeCompare(right.effectiveAt))
    .at(-1);
}

/** Refresh the caller-authorized buy facts used to freeze all_media_buys scopes. */
export function setReportingMediaBuyCandidates(
  principal: string | undefined,
  accountId: string,
  candidates: ReportingMediaBuyCandidate[],
): void {
  const ledger = ledgerFor(principal, accountId);
  const incoming = candidateStateMap(candidates);
  // Accepted-buy identity, lifetime, and package applicability are historical
  // reporting facts. Merge newly observed buys, but never delete or rewrite a
  // previously captured candidate merely because a later live session or
  // product catalog no longer contains it.
  let changed = false;
  for (const [mediaBuyId, snapshots] of incoming) {
    const history = ledger.mediaBuyCandidates.get(mediaBuyId) ?? [];
    for (const snapshot of snapshots) {
      if (!history.some(existing => JSON.stringify(existing) === JSON.stringify(snapshot))) {
        history.push(snapshot);
        changed = true;
      }
    }
    history.sort((left, right) => left.effectiveAt.localeCompare(right.effectiveAt));
    ledger.mediaBuyCandidates.set(mediaBuyId, history);
  }
  if (changed) ledger.version += 1;
}

/**
 * Validate explicit scopes while the caller's authorization context is still
 * available. Unknown buy IDs are intentionally reported as one generic row
 * failure so account sync cannot be used as a cross-account existence oracle.
 */
export function validateReportingConfigurationScopes(
  configurations: unknown[],
  candidates: ReportingMediaBuyCandidate[],
): void {
  const byId = new Map(candidates.map(candidate => [candidate.mediaBuyId, candidate]));
  for (const raw of configurations) {
    const config = canonicalCoreConfig(raw);
    if (!('media_buy_ids' in config.scope)) continue;
    const selected = config.scope.media_buy_ids.map(id => byId.get(id));
    if (selected.some(candidate => candidate === undefined)) {
      throw new Error('One or more reporting scope media buys are unavailable for this account.');
    }
    const support = selected.flatMap(candidate => candidate?.packages ?? [])
      .map(pkg => packageSupportsOffering(pkg, config.offering_id));
    const hasCovered = support.length === 0 || support.some(Boolean);
    const hasUnsupported = support.some(supported => !supported);
    if ((config.coverage_requirement === 'full' && hasUnsupported) || !hasCovered) {
      throw new Error('The selected reporting offering does not satisfy the requested media-buy scope coverage.');
    }
  }
}

function coverageForCandidates(
  config: CoreConfig,
  candidates: ReadonlyArray<readonly [string, ReportingMediaBuyCandidateState]>,
  knownMediaBuyIds: Set<string>,
  evaluatedAtMs: number,
): ReportingCoverageFixture {
  const requestedIds = 'media_buy_ids' in config.scope
    ? [...config.scope.media_buy_ids].sort()
    : undefined;
  const mediaBuyIdsValue = requestedIds ?? candidates.map(([mediaBuyId]) => mediaBuyId);
  const fullyCovered: string[] = [];
  const partiallyCovered: string[] = [];
  const unsupported: string[] = [];
  const packageIds: string[] = [];
  const coveredPackageIds: string[] = [];
  const unsupportedPackageIds: string[] = [];
  const limitations: ReportingCoverageFixture['limitations'] = [];
  for (const [mediaBuyId, candidate] of candidates) {
    const packages = candidate.packages;
    const covered = packages.filter(pkg => packageSupportsOffering(pkg, config.offering_id)).map(pkg => pkg.packageId);
    const rejected = packages.filter(pkg => !packageSupportsOffering(pkg, config.offering_id)).map(pkg => pkg.packageId);
    packageIds.push(...packages.map(pkg => pkg.packageId));
    coveredPackageIds.push(...covered);
    unsupportedPackageIds.push(...rejected);
    if (packages.length === 0 || rejected.length === 0) fullyCovered.push(mediaBuyId);
    else if (covered.length > 0) partiallyCovered.push(mediaBuyId);
    else unsupported.push(mediaBuyId);
    if (rejected.length > 0) limitations.push({
      reason: 'offering_unsupported',
      media_buy_id: mediaBuyId,
      package_ids: rejected as [string, ...string[]],
    });
  }
  const hasCovered = fullyCovered.length > 0 || coveredPackageIds.length > 0;
  const hasExcluded = partiallyCovered.length > 0 || unsupported.length > 0;
  const unknownMediaBuyIds = requestedIds?.filter(id => !knownMediaBuyIds.has(id)) ?? [];
  return {
    status: unknownMediaBuyIds.length > 0
      ? (hasCovered || hasExcluded ? 'partial' : 'unknown')
      : hasExcluded ? (hasCovered ? 'partial' : 'none') : 'full',
    evaluated_at: iso(evaluatedAtMs),
    media_buy_ids: mediaBuyIdsValue,
    fully_covered_media_buy_ids: fullyCovered,
    partially_covered_media_buy_ids: partiallyCovered,
    unsupported_media_buy_ids: unsupported,
    unknown_media_buy_ids: unknownMediaBuyIds,
    package_ids: [...new Set(packageIds)].sort(),
    covered_package_ids: [...new Set(coveredPackageIds)].sort(),
    unsupported_package_ids: [...new Set(unsupportedPackageIds)].sort(),
    unknown_package_ids: [],
    limitations,
  };
}

function frozenCoverage(
  ledger: ReportingLedger,
  config: CoreConfig,
  obligationIdValue: string,
  periodStartMs: number,
  periodEndMs: number,
): ReportingCoverageFixture {
  const existing = ledger.obligationCoverage.get(obligationIdValue);
  if (existing) return structuredClone(existing);
  const requestedIds = 'media_buy_ids' in config.scope
    ? [...config.scope.media_buy_ids].sort()
    : undefined;
  const candidates = (requestedIds
    ? requestedIds.flatMap(mediaBuyId => {
        const history = ledger.mediaBuyCandidates.get(mediaBuyId);
        const candidate = history && candidateAt(history, periodEndMs);
        return candidate ? [[mediaBuyId, candidate] as const] : [];
      })
    : [...ledger.mediaBuyCandidates].flatMap(([mediaBuyId, history]) => {
        const candidate = candidateAt(history, periodEndMs);
        return candidate ? [[mediaBuyId, candidate] as const] : [];
      })
      .filter(([, candidate]) => (
        parseInstant(candidate.knownAt) <= periodEndMs
        && parseInstant(candidate.start) < periodEndMs
        && parseInstant(candidate.end) > periodStartMs
      )))
    .sort(([left], [right]) => left.localeCompare(right));
  const mediaBuyIdsValue = requestedIds ?? candidates.map(([mediaBuyId]) => mediaBuyId);
  const coverage = coverageForCandidates(
    config,
    candidates,
    new Set(ledger.mediaBuyCandidates.keys()),
    periodEndMs,
  );
  ledger.obligationMediaBuyIds.set(obligationIdValue, mediaBuyIdsValue);
  ledger.obligationCoverage.set(obligationIdValue, coverage);
  ledger.version += 1;
  return structuredClone(coverage);
}

function currentCoverage(
  ledger: Pick<ReportingLedger, 'mediaBuyCandidates'>,
  config: CoreConfig,
  evaluatedAt: string,
): ReportingCoverageFixture {
  const evaluatedAtMs = parseInstant(evaluatedAt);
  const requestedIds = 'media_buy_ids' in config.scope
    ? [...config.scope.media_buy_ids].sort()
    : undefined;
  const candidates = (requestedIds
    ? requestedIds.flatMap(mediaBuyId => {
        const history = ledger.mediaBuyCandidates.get(mediaBuyId);
        const candidate = history && candidateAt(history, evaluatedAtMs);
        return candidate ? [[mediaBuyId, candidate] as const] : [];
      })
    : [...ledger.mediaBuyCandidates].flatMap(([mediaBuyId, history]) => {
        const candidate = candidateAt(history, evaluatedAtMs);
        return candidate ? [[mediaBuyId, candidate] as const] : [];
      }).filter(([, candidate]) => (
        parseInstant(candidate.knownAt) <= evaluatedAtMs
        && parseInstant(candidate.start) <= evaluatedAtMs
        && parseInstant(candidate.end) > evaluatedAtMs
      )))
    .sort(([left], [right]) => left.localeCompare(right));
  return coverageForCandidates(
    config,
    candidates,
    new Set(ledger.mediaBuyCandidates.keys()),
    evaluatedAtMs,
  );
}

function aggregateCoverage(records: LedgerRecord[], evaluatedAt: string): ReportingCoverageFixture {
  if (records.length === 0) return emptyCoverage(evaluatedAt, []);
  const values = records.map(record => record.obligation.coverage as ReportingCoverageFixture);
  const unique = (items: string[]): string[] => [...new Set(items)].sort();
  const mediaBuyIdsValue = unique(values.flatMap(value => value.media_buy_ids));
  const unknown = new Set(values.flatMap(value => value.unknown_media_buy_ids));
  const unsupported = new Set(values.flatMap(value => value.unsupported_media_buy_ids).filter(id => !unknown.has(id)));
  const partial = new Set(values.flatMap(value => value.partially_covered_media_buy_ids)
    .filter(id => !unknown.has(id) && !unsupported.has(id)));
  const full = unique(values.flatMap(value => value.fully_covered_media_buy_ids)
    .filter(id => !unknown.has(id) && !unsupported.has(id) && !partial.has(id)));
  const unknownPackages = new Set(values.flatMap(value => value.unknown_package_ids));
  const unsupportedPackages = new Set(values.flatMap(value => value.unsupported_package_ids)
    .filter(id => !unknownPackages.has(id)));
  const coveredPackages = unique(values.flatMap(value => value.covered_package_ids)
    .filter(id => !unknownPackages.has(id) && !unsupportedPackages.has(id)));
  const hasCovered = full.length > 0 || partial.size > 0 || coveredPackages.length > 0;
  const hasExcluded = unsupported.size > 0 || partial.size > 0 || unknown.size > 0;
  return {
    status: !hasExcluded ? 'full' : hasCovered ? 'partial' : unknown.size > 0 ? 'unknown' : 'none',
    evaluated_at: evaluatedAt,
    media_buy_ids: mediaBuyIdsValue,
    fully_covered_media_buy_ids: full,
    partially_covered_media_buy_ids: [...partial].sort(),
    unsupported_media_buy_ids: [...unsupported].sort(),
    unknown_media_buy_ids: [...unknown].sort(),
    package_ids: unique(values.flatMap(value => value.package_ids)),
    covered_package_ids: coveredPackages,
    unsupported_package_ids: [...unsupportedPackages].sort(),
    unknown_package_ids: [...unknownPackages].sort(),
    limitations: values.flatMap(value => value.limitations).filter((limitation, index, all) => (
      all.findIndex(candidate => JSON.stringify(candidate) === JSON.stringify(limitation)) === index
    )),
  };
}

function healthFor(expectedAtMs: number, nowMs: number): 'waiting' | 'delayed' | 'action_required' {
  if (nowMs <= expectedAtMs) return 'waiting';
  return nowMs > expectedAtMs + RECOVERY_WINDOW_MS ? 'action_required' : 'delayed';
}

function scheduleTiming(schedule: CoreConfig['schedule']): { periodMs: number; slaMs: number } {
  return {
    periodMs: schedule.period_duration === 'P1D' ? DAY_MS : HOUR_MS,
    slaMs: schedule.delivery_sla === 'PT4H' ? 4 * HOUR_MS : HOUR_MS,
  };
}

function nextExpectedAt(configs: StoredConfig[], nowMs: number): string | undefined {
  const due = configs.flatMap(config => {
    if (!activeWindowAt(config, nowMs)) return [];
    const { slaMs } = scheduleTiming(config.config.schedule);
    if (config.config.schedule.period_duration === 'PT1H') {
      // The just-closed hourly period is due at this hour boundary + SLA.
      return [Math.floor(nowMs / HOUR_MS) * HOUR_MS + slaMs];
    }
    const zone = config.config.schedule.alignment === 'source_timezone'
      ? config.config.schedule.period_timezone ?? 'UTC'
      : 'UTC';
    const local = zonedParts(nowMs, zone);
    const slaHours = slaMs / HOUR_MS;
    let candidate = zonedToUtc({ ...local, hour: slaHours, minute: 0, second: 0 }, zone);
    if (nowMs > candidate) {
      const tomorrow = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
      candidate = zonedToUtc({
        year: tomorrow.getUTCFullYear(), month: tomorrow.getUTCMonth() + 1,
        day: tomorrow.getUTCDate(), hour: slaHours, minute: 0, second: 0,
      }, zone);
    }
    return [candidate];
  });
  return due.length === 0 ? undefined : iso(Math.min(...due));
}

/** A complete summary projects a schedule boundary without creating a ledger record. */
function nextScheduledPeriodStart(configs: StoredConfig[], nowMs: number): string | undefined {
  const starts = configs.flatMap(config => {
    const activeWindow = activeWindowAt(config, nowMs);
    if (!activeWindow) return [];
    const schedule = config.config.schedule;
    const nextStart = schedule.period_duration === 'PT1H'
      ? floorHour(nowMs) + HOUR_MS
      : nextCivilDayStart(nowMs, schedule.alignment === 'source_timezone'
        ? schedule.period_timezone ?? 'UTC'
        : 'UTC');
    // A committed cutoff at this boundary prevents the next period starting.
    if (activeWindow.end && nextStart >= parseInstant(activeWindow.end)) return [];
    return [nextStart];
  });
  return starts.length === 0 ? undefined : iso(Math.min(...starts));
}

/** Shared schedule calculation used by the deterministic conformance harness. */
export function nextExpectedAtForSchedule(
  schedule: CoreConfig['schedule'],
  now: string,
): string {
  const nowMs = parseInstant(now);
  const result = nextExpectedAt([{
    config: {
      schedule,
      delivery_config_id: 'schedule-probe', delivery_config_version: 1,
      offering_id: 'schedule-probe', active: true, feed_purpose: 'analytics',
      report_definition_id: 'schedule-probe', reporting_profile: 'schedule-probe',
      scope: { all_media_buys: true }, coverage_requirement: 'full',
      required_finality: 'official', reconciliation_mode: 'delivery_only',
    },
    activatedAt: iso(nowMs - DAY_MS), activeWindows: [{ start: iso(nowMs - DAY_MS) }],
  }], nowMs);
  if (!result) throw new Error('Schedule probe must have a next expected time.');
  return result;
}

type ZonedParts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

function zonedParts(ms: number, timeZone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const values = Object.fromEntries(formatter.formatToParts(new Date(ms))
    .filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
  return values as ZonedParts;
}

/** Convert an unambiguous civil reporting deadline into UTC without 24h math. */
function zonedToUtc(target: ZonedParts, timeZone: string): number {
  let candidate = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute, target.second);
  const targetMs = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute, target.second);
  // A due time is one or four hours after midnight, outside the ambiguous
  // fall-back hour. Two iterations handles both DST offset changes.
  for (let index = 0; index < 2; index += 1) {
    const actual = zonedParts(candidate, timeZone);
    candidate += targetMs - Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
  }
  return candidate;
}

/**
 * Instant at which a YYYY-MM-DD calendar date begins in a reporting timezone.
 * get_media_buy_delivery start_date/end_date are calendar dates in the
 * product's reporting_capabilities.timezone, so their reporting_period bounds
 * are the first instant of that local day, not UTC midnight. When local
 * midnight does not exist (a DST gap at 00:00, e.g. America/Santiago on
 * 2026-09-06), the day starts at the transition instant. Returns an invalid
 * Date for a malformed or out-of-range date (e.g. 2026-02-30). The caller
 * must pass a timezone Intl accepts.
 */
export function reportingDayStart(date: string, timeZone: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return new Date(Number.NaN);
  const [year, month, day] = match.slice(1).map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth) return new Date(Number.NaN);
  const target = year * 10_000 + month * 100 + day;
  const localDate = (ms: number) => {
    const parts = zonedParts(ms, timeZone);
    return parts.year * 10_000 + parts.month * 100 + parts.day;
  };
  const candidate = zonedToUtc({ year, month, day, hour: 0, minute: 0, second: 0 }, timeZone);
  const parts = zonedParts(candidate, timeZone);
  if (localDate(candidate) === target && parts.hour === 0 && parts.minute === 0 && parts.second === 0) {
    return new Date(candidate);
  }
  // Local midnight falls in a DST gap: find the first second whose local date
  // is the requested date. Offsets change by at most a few hours, so the
  // previous local day is before lo and the requested day has begun by hi.
  let lo = candidate - 6 * HOUR_MS;
  let hi = candidate + 6 * HOUR_MS;
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (localDate(mid) >= target) hi = mid;
    else lo = mid;
  }
  return new Date(hi);
}

function civilDayStart(ms: number, timeZone: string): number {
  const local = zonedParts(ms, timeZone);
  return zonedToUtc({ ...local, hour: 0, minute: 0, second: 0 }, timeZone);
}

function nextCivilDayStart(ms: number, timeZone: string): number {
  const local = zonedParts(ms, timeZone);
  const tomorrow = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
  return zonedToUtc({
    year: tomorrow.getUTCFullYear(), month: tomorrow.getUTCMonth() + 1,
    day: tomorrow.getUTCDate(), hour: 0, minute: 0, second: 0,
  }, timeZone);
}

/** First complete IANA civil day beginning at or after an instant. */
function firstCivilDayStartAtOrAfter(ms: number, timeZone: string): number {
  const start = civilDayStart(ms, timeZone);
  return start === ms ? start : nextCivilDayStart(start, timeZone);
}

function dailyDeadline(periodEndMs: number, schedule: CoreConfig['schedule']): number {
  const timeZone = schedule.alignment === 'source_timezone' ? schedule.period_timezone ?? 'UTC' : 'UTC';
  const local = zonedParts(periodEndMs, timeZone);
  const slaHours = schedule.delivery_sla === 'PT4H' ? 4 : 1;
  return zonedToUtc({ ...local, hour: slaHours, minute: 0, second: 0 }, timeZone);
}

interface LedgerRecord {
  obligation: ReportingObligation;
  revision?: ReportingRevision;
}

function retainedRevisionChain(
  ledger: ReportingLedger,
  reportingObligationId: string,
): ReportingRevision[] {
  const newestFirst: ReportingRevision[] = [];
  const visited = new Set<string>();
  let revision = ledger.publishedRevisions.get(reportingObligationId);
  while (revision && !visited.has(revision.reporting_revision_id)) {
    newestFirst.push(revision);
    visited.add(revision.reporting_revision_id);
    revision = revision.supersedes_reporting_revision_id
      ? ledger.revisionContents.get(revision.supersedes_reporting_revision_id)?.revision
      : undefined;
  }
  return newestFirst.reverse();
}

function recordsFor(
  principal: string | undefined,
  accountId: string,
  configs: StoredConfig[],
  nowMs: number,
): LedgerRecord[] {
  const ledger = ledgerFor(principal, accountId);
  if (ledger.integrityRecords) {
    const generations = new Set(configs.map(stored => generationKey(stored.config)));
    return structuredClone(ledger.integrityRecords.filter(record => generations.has(
      `${record.obligation.delivery_config_id}\u001f${record.obligation.delivery_config_version}`,
    )));
  }
  const records: LedgerRecord[] = [];
  const retentionStartMs = floorHour(nowMs) - RETENTION_DAYS * 24 * HOUR_MS;
  for (const stored of configs) {
    for (const window of stored.activeWindows) {
      const activatedMs = parseInstant(window.start);
      const { periodMs, slaMs } = scheduleTiming(stored.config.schedule);
      const daily = stored.config.schedule.period_duration === 'P1D';
      const timeZone = stored.config.schedule.alignment === 'source_timezone'
        ? stored.config.schedule.period_timezone ?? 'UTC'
        : 'UTC';
      const floorPeriod = (ms: number): number => Math.floor(ms / periodMs) * periodMs;
      // floorPeriod aligns the retention boundary to the period grid so that
      // daily configs older than RETENTION_DAYS always start at midnight, not
      // at an arbitrary hour inherited from floorHour(nowMs).
      const firstStart = daily
        ? Math.max(firstCivilDayStartAtOrAfter(activatedMs, timeZone), firstCivilDayStartAtOrAfter(retentionStartMs, timeZone))
        : Math.max(floorPeriod(activatedMs + periodMs - 1), floorPeriod(retentionStartMs));
      const finalEnd = daily
        ? Math.min(civilDayStart(nowMs, timeZone), window.end ? firstCivilDayStartAtOrAfter(parseInstant(window.end), timeZone) : civilDayStart(nowMs, timeZone))
        : Math.min(
          floorPeriod(nowMs),
          window.end ? floorPeriod(parseInstant(window.end) + periodMs - 1) : floorPeriod(nowMs),
        );
      for (let startMs = firstStart; startMs < finalEnd;) {
        const endMs = daily ? nextCivilDayStart(startMs, timeZone) : startMs + periodMs;
        // The obligation is committed only for snapshots strictly after its
        // boundary, never for a snapshot taken at the exact boundary.
        if (endMs >= nowMs) break;
        const periodEnd = iso(endMs);
        const id = obligationId(accountId, stored.config, periodEnd);
        if (ledger.suppressedObligationIds.has(id)) {
          startMs = endMs;
          continue;
        }
        const coverage = frozenCoverage(ledger, stored.config, id, startMs, endMs);
        const ids = coverage.media_buy_ids;
        const revision = ledger.publishedRevisions.get(id);
        const published = revision !== undefined;
        const revisionCount = retainedRevisionChain(ledger, id).length;
        const incompleteFullCoverage = stored.config.coverage_requirement === 'full'
          && coverage.status !== 'full';
        const health = incompleteFullCoverage
        ? 'action_required'
        : published ? 'complete' : healthFor(daily ? dailyDeadline(endMs, stored.config.schedule) : endMs + slaMs, nowMs);
      const issues = incompleteFullCoverage ? [{
        issue_id: stableId('reporting-issue', [id, 'coverage-incomplete']),
        code: 'REPORTING_COVERAGE_INCOMPLETE' as const,
        severity: 'action_required' as const,
        responsible_party: 'seller' as const,
        recommended_action: 'change_reporting_scope' as const,
        reporting_obligation_id: id,
        delivery_config_id: stored.config.delivery_config_id,
        delivery_config_version: stored.config.delivery_config_version,
        feed_purpose: stored.config.feed_purpose,
        ...(ids.length > 0 && { media_buy_ids: ids as [string, ...string[]] }),
        ...(coverage.unsupported_package_ids.length > 0 && {
          package_ids: coverage.unsupported_package_ids as [string, ...string[]],
        }),
        period_start: iso(startMs),
        period_end: periodEnd,
        expected_at: iso(daily ? dailyDeadline(endMs, stored.config.schedule) : endMs + slaMs),
      }] : health === 'waiting' ? [] : published ? [] : [{
        issue_id: stableId('reporting-issue', [id, health]),
        code: 'REPORT_OVERDUE' as const,
        severity: health as 'delayed' | 'action_required',
        responsible_party: 'seller' as const,
        recommended_action: health === 'delayed' ? 'wait_for_retry' as const : 'contact_seller' as const,
        reporting_obligation_id: id,
        delivery_config_id: stored.config.delivery_config_id,
        delivery_config_version: stored.config.delivery_config_version,
        feed_purpose: stored.config.feed_purpose,
        period_start: iso(startMs),
        period_end: periodEnd,
        expected_at: iso(daily ? dailyDeadline(endMs, stored.config.schedule) : endMs + slaMs),
      }];
      const obligation = {
        reporting_obligation_id: id,
        delivery_config_id: stored.config.delivery_config_id,
        delivery_config_version: stored.config.delivery_config_version,
        report_definition_id: stored.config.report_definition_id,
        feed_purpose: stored.config.feed_purpose,
        reporting_profile: stored.config.reporting_profile,
        account_id: accountId,
        media_buy_ids: ids,
        scope_resolved_at: periodEnd,
        coverage,
        period: { start: iso(startMs), end: periodEnd, source_timezone: timeZone },
        expected_at: iso(daily ? dailyDeadline(endMs, stored.config.schedule) : endMs + slaMs),
        schedule: stored.config.schedule,
        required_finality: stored.config.required_finality,
        reconciliation_mode: stored.config.reconciliation_mode,
        reconciliation_status: stored.config.reconciliation_mode === 'consumer_receipt' ? 'pending' : 'not_required',
        health,
        production_status: published ? 'published' : 'pending',
        revision_count: revisionCount,
        adjustment_count: 0,
        issues,
      } as ReportingObligation;
      records.push({ obligation, ...(revision && { revision: structuredClone(revision) }) });
      startMs = endMs;
      }
    }
  }
  return records.sort((a, b) => a.obligation.period.start.localeCompare(b.obligation.period.start));
}

function zeroRowRevision(obligation: ReportingObligation, nowMs: number): PendingReportingRevision {
  return {
    reporting_revision_id: revisionId(obligation.reporting_obligation_id),
    report_definition_id: obligation.report_definition_id,
    report_definition_uri: TRAINING_DEFINITION_URI,
    report_definition_sha256: TRAINING_DEFINITION_SHA256,
    reporting_profile: obligation.reporting_profile,
    schema_version: '1.0',
    schema_uri: TRAINING_SCHEMA_URI,
    schema_sha256: TRAINING_SCHEMA_SHA256,
    schema_dialect: 'https://json-schema.org/draft/2020-12/schema',
    schema_ref_policy: 'local_fragment_only',
    account_id: obligation.account_id,
    media_buy_ids: obligation.media_buy_ids,
    coverage: obligation.coverage,
    period: obligation.period,
    finality: 'snapshot',
    observed_at: iso(nowMs),
    data_through: obligation.period.end,
    data_through_precision: 'exact',
    row_count: 0,
    control_totals: [],
    created_at: iso(nowMs),
  };
}

/** Older daily-source snapshots recorded the official close without its wire
 * evidence. The pinned PT0S cutoff and retained publication time establish it;
 * project those fields consistently without rewriting the committed snapshot. */
function withTrainingFinality<T extends PendingReportingRevision>(revision: T): T {
  const copy = structuredClone(revision);
  if (revision.finality !== 'official'
    || revision.report_definition_uri !== TRAINING_DEFINITION_URI
    || revision.report_definition_sha256 !== TRAINING_DEFINITION_SHA256
    || revision.report_definition_id !== 'training_delivery_summary_v1'
    || revision.finality_basis !== undefined || revision.finality_policy_id !== undefined || revision.finalized_at !== undefined) return copy;
  const definition = JSON.parse(TRAINING_REPORTING_DEFINITION_BYTES) as {
    finality_policies: Array<{ finality_policy_id: string; basis: string; duration_after_period_end?: string }>;
  };
  if (!definition.finality_policies.some(policy => policy.finality_policy_id === 'training_snapshot'
    && policy.basis === 'contractual_cutoff' && policy.duration_after_period_end === 'PT0S')) return copy;
  const start = Date.parse(revision.period.start);
  const end = Date.parse(revision.period.end);
  const published = Date.parse(revision.created_at);
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(published) || start >= end || published < end) return copy;
  return { ...copy, finality_basis: 'contractual_cutoff', finality_policy_id: 'training_snapshot', finalized_at: revision.created_at };
}

function commitRevisionContent(
  ledger: ReportingLedger,
  revision: PendingReportingRevision,
  rows: Array<Record<string, unknown>>,
): ReportingRevision {
  const bindingSha256 = createHash('sha256').update(canonicalize({
    reporting_revision_id: revision.reporting_revision_id,
    row_count: revision.row_count,
    control_totals: revision.control_totals,
    reporting_rows: rows,
  })).digest('hex');
  const existing = ledger.revisionContents.get(revision.reporting_revision_id);
  const committed: ReportingRevision = { ...structuredClone(revision), revision_content_sha256: bindingSha256 };
  if (existing) {
    // Identity binds the complete metadata, authoritative rows, and binding
    // digest. Exact retries return the originally committed revision bytes.
    if (existing.bindingSha256 !== bindingSha256
      || canonicalize(existing.revision) !== canonicalize(committed)
      || canonicalize(existing.rows) !== canonicalize(rows)) {
      throw new Error(`Immutable reporting revision ${revision.reporting_revision_id} already has different committed metadata or content.`);
    }
    return structuredClone(existing.revision);
  }
  ledger.revisionContents.set(committed.reporting_revision_id, {
    revision: structuredClone(committed),
    rows: structuredClone(rows),
    bindingSha256,
  });
  return committed;
}

// ─── Reliable Reporting consumer status ────────────────────────────────────
//
// Buyer-attributed operational status is a separate ledger from the seller's
// obligations and revisions. It never satisfies production health or billing
// reconciliation; it can only degrade the one authenticated caller/account
// view that submitted it.

/**
 * Escalation commitment published alongside `operations_contact`. Fifteen
 * minutes is deliberately shorter than the Core offering's `PT1H`
 * `delivery_sla`, so the fixture can prove the escalation boundary *takes
 * precedence over* the stale-received grace window instead of merely
 * coinciding with it.
 */
const CONSUMER_MISMATCH_ESCALATION_SECONDS = 900;

/**
 * Both advertised windows, exported so the capability block and the projection
 * cannot drift apart. `consumer_status_escalation` and
 * `consumer_status_deadline` both require the projection to use the exact
 * value the seller advertises, and no test can catch a duplicated literal.
 */
export const TRAINING_REPORTING_ADVERTISED_WINDOWS = {
  automated_recovery_window_seconds: RECOVERY_WINDOW_MS / 1_000,
  consumer_mismatch_escalation_seconds: CONSUMER_MISMATCH_ESCALATION_SECONDS,
} as const;

/** ASCII unit separator, the ledger's unambiguous composite-key delimiter. */
const UNIT_SEPARATOR = String.fromCharCode(31);

/**
 * Most recent snapshot identities a caller may cite as evidence context. A
 * polling buyer mints one per read, so this is deliberately generous: evicting
 * a snapshot the caller legitimately received would reject honest evidence.
 */
const RETAINED_ISSUED_SNAPSHOTS = 512;

/**
 * Per-authenticated-caller/account resource limit on retained consumer status
 * history. Append-only history plus caller-chosen IDs is otherwise an unbounded
 * write surface. "Caller" here is the authenticated bearer principal: the public
 * training sandbox deliberately shares one documented bearer, so co-holders of
 * that bearer share a ledger by design and this cap bounds them together.
 */
const MAX_RETAINED_CONSUMER_STATUSES = 1_000;

/**
 * Inert human escalation path. It is display metadata for an operator, never
 * an AdCP endpoint: nothing in this module or the tenant router dereferences
 * it.
 */
export const TRAINING_REPORTING_OPERATIONS_CONTACT = {
  url: 'https://reporting-ops.example.org/reporting-issues',
  email: 'reporting-ops@example.org',
} as const;

/** Documented tolerance for a consumer clock running ahead of the seller's. */
const CONSUMER_STATUS_CLOCK_SKEW_MS = 5 * 60 * 1000;

type ConsumerStatusValue = 'received' | 'obligation_missing' | 'revision_missing' | 'unreadable' | 'content_mismatch';

interface ConsumerStatusRecord {
  reporting_status_id: string;
  supersedes_reporting_status_id?: string;
  delivery_config_id: string;
  delivery_config_version: number;
  report_definition_id: string;
  period: { start: string; end: string; source_timezone: string };
  reporting_obligation_id?: string;
  reporting_revision_id?: string;
  observed_revision_content_sha256?: string;
  consumer_status: ConsumerStatusValue;
  status_as_of: string;
  mismatch_code?: string;
  failure_code?: 'access_denied' | 'resource_not_found' | 'integrity_mismatch' | 'reader_incompatible' | 'transport_failed';
  consumer_commit_ref?: string;
  seller_ledger_snapshot_id?: string;
  seller_ledger_as_of?: string;
  recorded_at: string;
}

type ConsumerChainIdentity = Pick<
  ConsumerStatusRecord,
  'delivery_config_id' | 'delivery_config_version' | 'report_definition_id' | 'period'
>;

/**
 * Logical chain identity: authenticated caller/account (implied by the ledger
 * key), configuration generation, report definition, and exact period. It is
 * deliberately independent of any seller-issued obligation ID so an
 * `obligation_missing` chain survives obligation repair without forking.
 */
function consumerChainKey(status: ConsumerChainIdentity): string {
  return [
    status.delivery_config_id,
    String(status.delivery_config_version),
    status.report_definition_id,
    status.period.start,
    status.period.end,
  ].join(UNIT_SEPARATOR);
}

type ConsumerChainIndex = Map<string, ConsumerStatusRecord[]>;

/**
 * Group the caller's append-only history by logical chain once per operation.
 * Resolving leaves by re-filtering the whole array per chain is quadratic in
 * retained statements, which a caller controls; this is linear.
 */
function consumerChainIndex(ledger: ReportingLedger): ConsumerChainIndex {
  const index: ConsumerChainIndex = new Map();
  for (const status of ledger.consumerStatuses as unknown as ConsumerStatusRecord[]) {
    const key = consumerChainKey(status);
    const chain = index.get(key);
    if (chain) chain.push(status);
    else index.set(key, [status]);
  }
  return index;
}

function currentConsumerLeafOf(chain: ConsumerStatusRecord[] | undefined): ConsumerStatusRecord | undefined {
  if (!chain || chain.length === 0) return undefined;
  const superseded = new Set(chain.flatMap(
    status => (status.supersedes_reporting_status_id ? [status.supersedes_reporting_status_id] : []),
  ));
  return chain.find(status => !superseded.has(status.reporting_status_id));
}

interface EligibleConsumerPeriod {
  startMs: number;
  endMs: number;
  expectedAtMs: number;
  timeZone: string;
}

/**
 * Derive the expected period identity independently of whether the seller ever
 * committed its obligation. This is the rule that makes a missing first report
 * addressable: the buyer names the configuration generation and the period, and
 * the seller validates both from its own immutable accepted generation.
 */
function eligibleConsumerPeriod(
  stored: StoredConfig,
  periodStartMs: number,
  periodEndMs: number,
): EligibleConsumerPeriod | undefined {
  const { periodMs, slaMs } = scheduleTiming(stored.config.schedule);
  const daily = stored.config.schedule.period_duration === 'P1D';
  const timeZone = stored.config.schedule.alignment === 'source_timezone'
    ? stored.config.schedule.period_timezone ?? 'UTC'
    : 'UTC';
  const alignedStart = daily
    ? civilDayStart(periodStartMs, timeZone) === periodStartMs
    : periodStartMs % periodMs === 0;
  const derivedEndMs = daily ? nextCivilDayStart(periodStartMs, timeZone) : periodStartMs + periodMs;
  if (!alignedStart || derivedEndMs !== periodEndMs) return undefined;
  // A generation owes a period it was active for at that period's start; a
  // later deactivation still owes the period that had already begun.
  const covered = stored.activeWindows.some(window => (
    parseInstant(window.start) <= periodStartMs
    && (window.end === undefined || parseInstant(window.end) > periodStartMs)
  ));
  if (!covered) return undefined;
  return {
    startMs: periodStartMs,
    endMs: periodEndMs,
    expectedAtMs: daily ? dailyDeadline(periodEndMs, stored.config.schedule) : periodEndMs + slaMs,
    timeZone,
  };
}

function consumerResponsibleParty(leaf: ConsumerStatusRecord): 'buyer' | 'seller' | 'provider' {
  switch (leaf.consumer_status) {
    case 'unreadable':
      // A typed read failure is diagnosed, not guessed: only an incompatible
      // reader is buyer-side, and only a transport failure is the provider's.
      if (leaf.failure_code === 'reader_incompatible') return 'buyer';
      if (leaf.failure_code === 'transport_failed') return 'provider';
      return 'seller';
    case 'received':
      // The seller restated; the one bounded action left is the buyer's re-read.
      return 'buyer';
    default:
      return 'seller';
  }
}

function contactActionFor(
  party: 'buyer' | 'seller' | 'provider',
): 'contact_buyer' | 'contact_seller' | 'contact_provider' {
  return party === 'buyer' ? 'contact_buyer' : party === 'seller' ? 'contact_seller' : 'contact_provider';
}

const CONSUMER_MISMATCH_MESSAGES: Record<ConsumerStatusValue, string> = {
  obligation_missing: 'The authenticated consumer reports this expected period as absent from the seller ledger.',
  revision_missing: 'The authenticated consumer reports no required revision was available for this obligation.',
  unreadable: 'The authenticated consumer reports the named revision could not be consumed.',
  content_mismatch: 'The authenticated consumer reports the consumed revision contradicts the accepted configuration generation.',
  received: 'A seller restatement superseded the revision this consumer reported as received.',
};

interface ConsumerMismatchDiagnosis {
  openedAtMs: number;
  severity: 'delayed' | 'action_required';
  responsibleParty: 'buyer' | 'seller' | 'provider';
  recommendedAction: 'wait_for_retry' | 'contact_buyer' | 'contact_seller' | 'contact_provider';
  staleReceivedGraceDeadlineMs?: number;
}

/**
 * Compare the caller's current unsuperseded statement with the seller's own
 * current projection. Absence of a statement is never a conflict, and a
 * statement that agrees with the projection retires the issue rather than
 * publishing it in a terminal state.
 */
function diagnoseConsumerMismatch(
  ledger: ReportingLedger,
  stored: StoredConfig,
  leaf: ConsumerStatusRecord,
  record: LedgerRecord | undefined,
  nowMs: number,
): ConsumerMismatchDiagnosis | undefined {
  const current = record
    ? ledger.publishedRevisions.get(record.obligation.reporting_obligation_id)
    : undefined;
  const recordedAtMs = parseInstant(leaf.recorded_at);
  const chain = record ? retainedRevisionChain(ledger, record.obligation.reporting_obligation_id) : [];
  const firstRevisionCreatedAtMs = chain.length > 0 ? parseInstant(chain[0]!.created_at) : undefined;
  const escalate = (diagnosis: ConsumerMismatchDiagnosis): ConsumerMismatchDiagnosis => {
    // An unattended mismatch is an escalation, not a retry. The window is
    // measured from opened_at, so re-emission cannot reset it, and it wins
    // outright when it overlaps the stale-received grace window.
    const escalationDeadlineMs = diagnosis.openedAtMs + CONSUMER_MISMATCH_ESCALATION_SECONDS * 1_000;
    if (nowMs < escalationDeadlineMs) return diagnosis;
    return {
      ...diagnosis,
      severity: 'action_required',
      recommendedAction: contactActionFor(diagnosis.responsibleParty),
    };
  };
  const immediate = (openedAtMs: number): ConsumerMismatchDiagnosis => {
    const responsibleParty = consumerResponsibleParty(leaf);
    return escalate({
      openedAtMs,
      severity: 'action_required',
      responsibleParty,
      recommendedAction: contactActionFor(responsibleParty),
    });
  };
  // The one agreeing leaf: `received` naming the revision the seller still
  // requires. It retires the issue outright rather than publishing it in a
  // terminal state, which is the only retirement this loop permits.
  if (leaf.consumer_status === 'received' && current?.reporting_revision_id === leaf.reporting_revision_id) {
    return undefined;
  }
  if (record === undefined) {
    // No obligation at all for an independently expected period. Only a
    // buyer that says so is disagreeing; any other kind names an obligation
    // this snapshot cannot resolve and is not a projection conflict.
    return leaf.consumer_status === 'obligation_missing' ? immediate(recordedAtMs) : undefined;
  }
  if (current === undefined) {
    // A negative statement against a seller that has published nothing
    // corroborates the seller's own overdue issue. There is no separately
    // attributed disagreement to open, and none to hide: the caller's view is
    // already degraded by the seller's own evidence.
    return undefined;
  }
  if (leaf.consumer_status === 'received') {
    const firstSuperseding = chain.find(
      revision => revision.supersedes_reporting_revision_id === leaf.reporting_revision_id,
    );
    // A positive statement for a revision this seller never retained is not a
    // bounded re-read window; it is an immediate disagreement.
    if (!firstSuperseding) return immediate(recordedAtMs);
    const { slaMs } = scheduleTiming(stored.config.schedule);
    // Anchored to the FIRST supersession and to the issue, so restating on a
    // timer cannot hold a genuinely unresolved mismatch below action_required.
    const anchorMs = parseInstant(firstSuperseding.created_at);
    const graceDeadlineMs = anchorMs + (slaMs > 0 ? slaMs : RECOVERY_WINDOW_MS);
    const responsibleParty = consumerResponsibleParty(leaf);
    return escalate({
      openedAtMs: anchorMs,
      severity: nowMs >= graceDeadlineMs ? 'action_required' : 'delayed',
      responsibleParty,
      recommendedAction: nowMs >= graceDeadlineMs ? contactActionFor(responsibleParty) : 'wait_for_retry',
      staleReceivedGraceDeadlineMs: graceDeadlineMs,
    });
  }
  // Every other kind contradicts a projection the seller is presenting as
  // satisfied, including an obligation_missing claim against an obligation the
  // seller later repaired: repair makes the two disagree, it does not reconcile
  // them. Only the consumer superseding the statement can do that.
  return immediate(Math.max(recordedAtMs, firstRevisionCreatedAtMs ?? recordedAtMs));
}

/**
 * Caller-scoped inert correlation text. It is derived from the authenticated
 * principal and account so one seller-side incident cannot leak its blast
 * radius between distinct principals through a shared ticket reference.
 */
function consumerMismatchExternalRef(
  principal: string | undefined,
  accountId: string,
  issueId: string,
): string {
  return `ops.${createHash('sha256')
    .update([callerScope(principal, accountId), issueId].join(UNIT_SEPARATOR))
    .digest('hex')
    .slice(0, 16)}`;
}

interface ConsumerStatusProjection {
  records: LedgerRecord[];
  standaloneIssues: ReportingStatusIssue[];
  statuses: ConsumerStatusRecord[];
  pending: number;
  /** Open mismatches with their derived boundaries, for controller fixtures. */
  diagnoses: Array<{ issueId: string; openedAt: string; diagnosis: ConsumerMismatchDiagnosis }>;
}

/**
 * Join the caller's consumer-status ledger onto the seller projection for one
 * read. Seller obligation/revision evidence is never rewritten: only this
 * caller's view of health, its `issues[]`, and the visibility counters change.
 *
 * Diagnosis runs against the period-scoped denominator, not the caller's
 * content filters. A `media_buy_ids` / `feed_purposes` / `finality` filter
 * selects what a caller wants to *see*; it must not be able to retire an open
 * mismatch, nor to fabricate one for an obligation it merely hid.
 */
function projectConsumerStatus(
  principal: string | undefined,
  accountId: string,
  ledger: ReportingLedger,
  configs: StoredConfig[],
  periodScopedRecords: LedgerRecord[],
  filteredRecords: LedgerRecord[],
  nowMs: number,
  period: GetReportingStatusRequest['period'],
  chainPassesContentFilters: (stored: StoredConfig) => boolean,
): ConsumerStatusProjection {
  const chainKeyForObligation = (obligation: ReportingObligation): string => consumerChainKey({
    delivery_config_id: obligation.delivery_config_id,
    delivery_config_version: obligation.delivery_config_version,
    report_definition_id: obligation.report_definition_id,
    period: obligation.period,
  });
  const index = consumerChainIndex(ledger);
  const storedByGeneration = new Map(configs.map(stored => [generationKey(stored.config), stored]));
  const diagnosisRecordByChain = new Map(periodScopedRecords.map(
    record => [chainKeyForObligation(record.obligation), record],
  ));
  const emittedChains = new Set(filteredRecords.map(record => chainKeyForObligation(record.obligation)));
  const inRequestedPeriod = (startMs: number, endMs: number): boolean => {
    if (!period) return true;
    const filterStart = parseInstant(period.start);
    const filterEnd = parseInstant(period.end);
    return filterStart < filterEnd && startMs >= filterStart && endMs <= filterEnd;
  };
  const chainKeys = new Map<string, StoredConfig>();
  for (const status of ledger.consumerStatuses as unknown as ConsumerStatusRecord[]) {
    const stored = storedByGeneration.get(generationKey({
      delivery_config_id: status.delivery_config_id,
      delivery_config_version: status.delivery_config_version,
    }));
    if (!stored || status.report_definition_id !== stored.config.report_definition_id) continue;
    if (!inRequestedPeriod(parseInstant(status.period.start), parseInstant(status.period.end))) continue;
    chainKeys.set(consumerChainKey(status), stored);
  }
  // A chain is disclosed when its obligation survived the caller's filters, or
  // when the seller has no obligation for it at all and the generation itself
  // is in scope — the logical-key join is the whole point of that case, so a
  // filter must not make an omitted period invisible.
  const disclosedChain = (chainKey: string, stored: StoredConfig): boolean => (
    emittedChains.has(chainKey)
    || (!diagnosisRecordByChain.has(chainKey) && chainPassesContentFilters(stored))
  );
  const statuses: ConsumerStatusRecord[] = [];
  for (const [chainKey, stored] of chainKeys) {
    if (!disclosedChain(chainKey, stored)) continue;
    statuses.push(...(index.get(chainKey) ?? []));
  }
  const standaloneIssues: ReportingStatusIssue[] = [];
  const issueByChain = new Map<string, ReportingStatusIssue>();
  const severityByChain = new Map<string, 'delayed' | 'action_required'>();
  const diagnoses: ConsumerStatusProjection['diagnoses'] = [];
  for (const [chainKey, stored] of chainKeys) {
    const leaf = currentConsumerLeafOf(index.get(chainKey));
    if (!leaf) continue;
    const record = diagnosisRecordByChain.get(chainKey);
    const diagnosis = diagnoseConsumerMismatch(ledger, stored, leaf, record, nowMs);
    if (!diagnosis) continue;
    const openedAt = iso(diagnosis.openedAtMs);
    const issueId = stableId('reporting-issue', [chainKey, 'CONSUMER_STATUS_MISMATCH', openedAt]);
    // Controller fixtures read the derived boundaries even when the caller's
    // own filters would not disclose this chain's issue.
    diagnoses.push({ issueId, openedAt, diagnosis });
    if (!disclosedChain(chainKey, stored)) continue;
    const eligible = eligibleConsumerPeriod(
      stored,
      parseInstant(leaf.period.start),
      parseInstant(leaf.period.end),
    );
    const issue: ReportingStatusIssue = {
      issue_id: issueId,
      code: 'CONSUMER_STATUS_MISMATCH',
      severity: diagnosis.severity,
      // Fixed at first emission and carried unchanged through the severity
      // change, so a consumer ages one work item instead of two.
      opened_at: openedAt,
      issue_state: 'open',
      external_ref: consumerMismatchExternalRef(principal, accountId, issueId),
      responsible_party: diagnosis.responsibleParty,
      recommended_action: diagnosis.recommendedAction,
      message: CONSUMER_MISMATCH_MESSAGES[leaf.consumer_status],
      reporting_status_id: leaf.reporting_status_id,
      ...(record && { reporting_obligation_id: record.obligation.reporting_obligation_id }),
      delivery_config_id: leaf.delivery_config_id,
      delivery_config_version: leaf.delivery_config_version,
      feed_purpose: stored.config.feed_purpose,
      period_start: leaf.period.start,
      period_end: leaf.period.end,
      ...(eligible && { expected_at: iso(eligible.expectedAtMs) }),
    };
    severityByChain.set(chainKey, diagnosis.severity);
    if (record) issueByChain.set(chainKey, issue);
    else standaloneIssues.push(issue);
  }
  const projected = filteredRecords.map(record => {
    const chainKey = chainKeyForObligation(record.obligation);
    const chain = index.get(chainKey) ?? [];
    const leaf = currentConsumerLeafOf(chain);
    const issue = issueByChain.get(chainKey);
    const health = issue === undefined
      ? record.obligation.health
      : record.obligation.health === 'action_required' || severityByChain.get(chainKey) === 'action_required'
        ? 'action_required'
        : 'delayed';
    return {
      ...record,
      obligation: {
        ...record.obligation,
        consumer_status_count: chain.length,
        ...(leaf && { current_consumer_status_id: leaf.reporting_status_id }),
        health,
        issues: issue ? [...record.obligation.issues, issue] : record.obligation.issues,
      } as unknown as ReportingObligation,
    };
  });
  // Silence is a counted unknown only. It raises no issue, changes no health,
  // and overlaps the health counts rather than partitioning them.
  const pending = filteredRecords.filter(record => {
    const chainKey = chainKeyForObligation(record.obligation);
    if ((index.get(chainKey) ?? []).length > 0) return false;
    return nowMs >= parseInstant(record.obligation.expected_at) + RECOVERY_WINDOW_MS;
  }).length;
  return { records: projected, standaloneIssues, statuses, pending, diagnoses };
}

/**
 * Retain the snapshot identities this caller was actually issued so a later
 * `sync_reporting_status` citing `seller_ledger_snapshot_id` can be resolved
 * rather than taken on faith. Bounded, and deliberately not a ledger version
 * change: issuing a snapshot commits no immutable record.
 */
function rememberIssuedSnapshotId(ledger: ReportingLedger, snapshotId: string, asOf: string): void {
  const existing = ledger.issuedSnapshots.find(snapshot => snapshot.id === snapshotId && snapshot.as_of === asOf);
  if (!existing) ledger.issuedSnapshots.push({ id: snapshotId, as_of: asOf });
  if (ledger.issuedSnapshots.length > RETAINED_ISSUED_SNAPSHOTS) {
    ledger.issuedSnapshots.splice(0, ledger.issuedSnapshots.length - RETAINED_ISSUED_SNAPSHOTS);
  }
}

function rememberSourceCoverageBinding(
  ledger: ReportingLedger,
  snapshotId: string,
  asOf: string,
  binding: Omit<SourceCoverageBinding, 'walk_expires_at'>,
): void {
  rememberIssuedSnapshotId(ledger, snapshotId, asOf);
  const snapshot = ledger.issuedSnapshots.find(candidate => candidate.id === snapshotId && candidate.as_of === asOf);
  if (!snapshot) return;
  const resolved = {
    ...structuredClone(binding),
    walk_expires_at: iso(parseInstant(asOf) + PAGE_CURSOR_TTL_MS),
  };
  const key = canonicalize({
    selection: resolved.selection,
    resolved_delivery_config_generations: resolved.resolved_delivery_config_generations,
    coverage_owner: resolved.coverage_owner,
    evaluated_at: resolved.evaluated_at,
  });
  snapshot.coverage_bindings ??= [];
  const index = snapshot.coverage_bindings.findIndex(candidate => canonicalize({
    selection: candidate.selection,
    resolved_delivery_config_generations: candidate.resolved_delivery_config_generations,
    coverage_owner: candidate.coverage_owner,
    evaluated_at: candidate.evaluated_at,
  }) === key);
  if (index === -1) snapshot.coverage_bindings.push(resolved);
  else snapshot.coverage_bindings[index] = resolved;
}

/**
 * Every timestamp the ledger does arithmetic on must resolve, and `period` must
 * be an own property that survives structuredClone. JSON Schema `date-time`
 * and the MCP input schema both accept values that fail one of those.
 */
function resolvableConsumerStatusInstants(status: Record<string, unknown>): boolean {
  const resolvable = (value: unknown): boolean => (
    typeof value === 'string' && Number.isFinite(Date.parse(value))
  );
  if (!Object.prototype.hasOwnProperty.call(status, 'period')) return false;
  const period = status.period;
  if (period === null || typeof period !== 'object' || Array.isArray(period)) return false;
  const bounds = period as { start?: unknown; end?: unknown };
  if (!resolvable(bounds.start) || !resolvable(bounds.end)) return false;
  if (!resolvable(status.status_as_of)) return false;
  if (status.seller_ledger_as_of !== undefined && !resolvable(status.seller_ledger_as_of)) return false;
  return true;
}

interface ConsumerStatusFailure {
  code: 'VALIDATION_ERROR' | 'CONFLICT' | 'IDEMPOTENCY_CONFLICT' | 'REFERENCE_NOT_FOUND';
  message: string;
}

/**
 * Registered recovery classification per code. CONFLICT is transient because
 * the caller re-reads its current leaf and retries; the other two are fixable
 * in the request itself. Every unknown, unauthorized, cross-account, and
 * cross-caller identifier resolves to the same indistinguishable result.
 */
const CONSUMER_STATUS_RECOVERY: Record<ConsumerStatusFailure['code'], 'transient' | 'correctable'> = {
  CONFLICT: 'transient',
  IDEMPOTENCY_CONFLICT: 'correctable',
  VALIDATION_ERROR: 'correctable',
  REFERENCE_NOT_FOUND: 'correctable',
};

/**
 * First-class handler body for `sync_reporting_status`.
 *
 * Every identity resolves within the authenticated caller and account; the
 * consumer principal is never read from the payload. Results are per statement
 * so one rejection cannot roll back a sibling that durably recorded.
 */
export function syncReliableReportingStatusesForAccount(
  params: { statuses?: Array<Record<string, unknown>> },
  principal: string | undefined,
  accountId: string,
): Record<string, unknown> {
  const submitted = params.statuses ?? [];
  if (submitted.length === 0) throw new Error('At least one reporting consumer status is required.');
  if (submitted.length > 100) {
    throw new Error('A reporting consumer status batch may contain at most 100 statuses.');
  }
  const submittedIds = submitted.map(status => status.reporting_status_id);
  if (new Set(submittedIds).size !== submittedIds.length) {
    throw new Error('reporting_status_id must be unique across the complete consumer status batch.');
  }
  // A per-statement failure result must echo the submitted reporting_status_id,
  // and the response schema constrains that field. A statement whose immutable
  // identity cannot be echoed therefore has no per-statement result to carry,
  // so it fails the batch with an explicit message rather than an unreadable
  // dump from the response seam.
  if (!submittedIds.every(id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{16,255}$/.test(id))) {
    throw new Error('Every reporting_status_id must be 16-255 characters of [A-Za-z0-9_.:-].');
  }
  const ledger = ledgerFor(principal, accountId);
  const nowMs = ledger.virtualNow ? parseInstant(ledger.virtualNow) : Date.now();
  // A batch carries at most one statement per logical chain. Duplicate-chain
  // entries are rejected without evaluating their supersession order at all,
  // so a caller cannot smuggle an ordering assumption into one batch.
  const chainCounts = new Map<string, number>();
  for (const status of submitted) {
    const identity = status as unknown as ConsumerChainIdentity;
    const key = identity.period !== null && typeof identity.period === 'object'
      ? consumerChainKey(identity)
      : `unparsed:${String(status.reporting_status_id)}`;
    chainCounts.set(key, (chainCounts.get(key) ?? 0) + 1);
  }
  // Grouped once for the whole batch. A batch carries at most one statement per
  // logical chain and every duplicate-chain entry is rejected below, so the
  // grouping cannot go stale mid-batch.
  const chainIndex = consumerChainIndex(ledger);
  const results: Array<Record<string, unknown>> = [];
  let mutated = false;
  const failed = (
    status: Record<string, unknown>,
    failure: ConsumerStatusFailure,
  ): Record<string, unknown> => ({
    result: 'failed',
    reporting_status_id: status.reporting_status_id,
    errors: [{
      code: failure.code,
      message: failure.message,
      recovery: CONSUMER_STATUS_RECOVERY[failure.code],
    }],
  });
  for (const status of submitted) {
    // `date-time` format validation accepts instants Date.parse rejects
    // (leap seconds), and a `period` arriving only through the prototype
    // chain survives both validators but not structuredClone. Reject both as
    // this statement's own failure instead of discarding its siblings.
    if (!resolvableConsumerStatusInstants(status)) {
      results.push(failed(status, {
        code: 'VALIDATION_ERROR',
        message: 'period must be an own property and every timestamp a resolvable RFC 3339 instant.',
      }));
      continue;
    }
    // One statement is independent of its siblings: an unexpected failure
    // while evaluating this one must not roll back a sibling that already
    // recorded durably.
    try {
      const validation = validateSourceSchema('core/reporting-consumer-status.json', status);
      if (!validation.valid || 'recorded_at' in status) {
        results.push(failed(status, {
          code: 'VALIDATION_ERROR',
          message: `The consumer status statement does not satisfy reporting-consumer-status.json: ${validation.errors[0]?.message ?? 'recorded_at is seller-assigned'}.`,
        }));
        continue;
      }
      const candidate = structuredClone(status) as unknown as Omit<ConsumerStatusRecord, 'recorded_at'>;
      const chainKey = consumerChainKey(candidate);
      if ((chainCounts.get(chainKey) ?? 0) > 1) {
        results.push(failed(status, {
          code: 'VALIDATION_ERROR',
          message: 'A batch may contain at most one statement for each logical consumer status chain.',
        }));
        continue;
      }
      const existing = ledger.consumerStatuses.find(
        recorded => recorded.reporting_status_id === candidate.reporting_status_id,
      );
      if (existing) {
        const { recorded_at: _recordedAt, ...storedContent } = existing;
        results.push(canonicalize(storedContent) === canonicalize(status)
          ? { result: 'unchanged', consumer_status: structuredClone(existing) }
          : failed(status, {
            // Reuse of an immutable identity with changed content is an
            // idempotency conflict, not a concurrent-modification race: a
            // bare retry can never succeed, so it is correctable.
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'The reporting_status_id is already bound to different immutable content.',
          }));
        continue;
      }
      const stored = ledger.history.find(entry => (
        entry.config.delivery_config_id === candidate.delivery_config_id
        && entry.config.delivery_config_version === candidate.delivery_config_version
      ));
      if (!stored || stored.config.report_definition_id !== candidate.report_definition_id) {
        results.push(failed(status, {
          code: 'REFERENCE_NOT_FOUND',
          message: 'The referenced reporting configuration generation is unavailable for this account and caller.',
        }));
        continue;
      }
      const eligible = eligibleConsumerPeriod(
        stored,
        parseInstant(candidate.period.start),
        parseInstant(candidate.period.end),
      );
      if (!eligible || candidate.period.source_timezone !== eligible.timeZone) {
        results.push(failed(status, {
          code: 'VALIDATION_ERROR',
          message: 'period must name one exact eligible period derived from the accepted configuration generation.',
        }));
        continue;
      }
      if (candidate.seller_ledger_snapshot_id !== undefined
        && !ledger.issuedSnapshots.some(snapshot => (
          snapshot.id === candidate.seller_ledger_snapshot_id
          && candidate.seller_ledger_as_of !== undefined
          && parseInstant(snapshot.as_of) === parseInstant(candidate.seller_ledger_as_of)
        ))) {
        // Unknown, unauthorized, cross-account, cross-caller, expired, and
        // mismatched snapshot identities are one indistinguishable result.
        results.push(failed(status, {
          code: 'REFERENCE_NOT_FOUND',
          message: 'The cited seller ledger snapshot is unavailable for this account and caller.',
        }));
        continue;
      }
      const statusAsOfMs = parseInstant(candidate.status_as_of);
      if (statusAsOfMs > nowMs + CONSUMER_STATUS_CLOCK_SKEW_MS) {
        results.push(failed(status, {
          code: 'VALIDATION_ERROR',
          message: 'status_as_of must not exceed the seller clock beyond its documented skew tolerance.',
        }));
        continue;
      }
      if ((candidate.consumer_status === 'obligation_missing' || candidate.consumer_status === 'revision_missing')
        && statusAsOfMs < eligible.expectedAtMs) {
        results.push(failed(status, {
          code: 'VALIDATION_ERROR',
          message: 'obligation_missing and revision_missing are valid only at or after the obligation expected_at.',
        }));
        continue;
      }
      const obligationIdValue = obligationId(accountId, stored.config, candidate.period.end);
      const obligationExists = !ledger.suppressedObligationIds.has(obligationIdValue)
        && eligible.endMs < nowMs;
      if (candidate.reporting_obligation_id !== undefined
        && (candidate.reporting_obligation_id !== obligationIdValue || !obligationExists)) {
        results.push(failed(status, {
          code: 'REFERENCE_NOT_FOUND',
          message: 'The referenced reporting obligation is unavailable for this account and caller.',
        }));
        continue;
      }
      const namedRevision = candidate.reporting_revision_id === undefined
        ? undefined
        : ledger.revisionContents.get(candidate.reporting_revision_id)?.revision;
      if (candidate.reporting_revision_id !== undefined
        && (!namedRevision
          || namedRevision.account_id !== accountId
          || namedRevision.report_definition_id !== stored.config.report_definition_id
          || namedRevision.period.start !== candidate.period.start
          || namedRevision.period.end !== candidate.period.end)) {
        results.push(failed(status, {
          code: 'REFERENCE_NOT_FOUND',
          message: 'The referenced reporting revision is unavailable for this account and caller.',
        }));
        continue;
      }
      // received and content_mismatch both name the exact bytes the consumer
      // read, so the seller can prove which content the statement describes.
      if (namedRevision
        && candidate.observed_revision_content_sha256 !== undefined
        && candidate.observed_revision_content_sha256.toLowerCase()
          !== namedRevision.revision_content_sha256.toLowerCase()) {
        results.push(failed(status, {
          code: 'VALIDATION_ERROR',
          message: 'observed_revision_content_sha256 must equal the named revision exact Core revision binding.',
        }));
        continue;
      }
      if (candidate.consumer_status === 'content_mismatch'
        && ledger.publishedRevisions.get(obligationIdValue)?.reporting_revision_id !== candidate.reporting_revision_id) {
        results.push(failed(status, {
          code: 'VALIDATION_ERROR',
          message: 'content_mismatch is valid only against the revision the seller currently requires for this period.',
        }));
        continue;
      }
      // An unresolvable supersession pointer is an identifier failure, and it
      // must be indistinguishable from an unauthorized or cross-caller one.
      // Only a pointer that resolves but is not the leaf is a compare-and-swap
      // conflict the caller fixes by re-reading its own chain.
      if (candidate.supersedes_reporting_status_id !== undefined
        && !(chainIndex.get(chainKey) ?? []).some(
          recorded => recorded.reporting_status_id === candidate.supersedes_reporting_status_id,
        )) {
        results.push(failed(status, {
          code: 'REFERENCE_NOT_FOUND',
          message: 'The superseded reporting consumer status is unavailable for this account and caller.',
        }));
        continue;
      }
      const current = currentConsumerLeafOf(chainIndex.get(chainKey));
      if (current && candidate.supersedes_reporting_status_id !== current.reporting_status_id) {
        results.push(failed(status, {
          code: 'CONFLICT',
          message: 'A replacement statement must name this consumer current status leaf exactly.',
        }));
        continue;
      }
      if (!current && candidate.supersedes_reporting_status_id !== undefined) {
        results.push(failed(status, {
          code: 'CONFLICT',
          message: 'supersedes_reporting_status_id names a status that is not this consumer current leaf.',
        }));
        continue;
      }
      if (current && statusAsOfMs < parseInstant(current.status_as_of)) {
        results.push(failed(status, {
          code: 'VALIDATION_ERROR',
          message: 'status_as_of must not precede the superseded statement status_as_of.',
        }));
        continue;
      }
      if (ledger.consumerStatuses.length >= MAX_RETAINED_CONSUMER_STATUSES) {
        // Rejecting is the contract's answer to pathological churn. Pruning for
        // capacity is not: consumer_status_count must remain the complete
        // associated total in the snapshot, so silently dropping history would
        // under-report it. Retention-boundary pruning is a separate rule.
        results.push(failed(status, {
          code: 'VALIDATION_ERROR',
          message: `This account has reached its retained consumer status limit of ${MAX_RETAINED_CONSUMER_STATUSES} statements.`,
        }));
        continue;
      }
      const recorded = { ...structuredClone(status), recorded_at: iso(nowMs) };
      ledger.consumerStatuses.push(recorded);
      const chain = chainIndex.get(chainKey);
      if (chain) chain.push(recorded as unknown as ConsumerStatusRecord);
      else chainIndex.set(chainKey, [recorded as unknown as ConsumerStatusRecord]);
      mutated = true;
      results.push({ result: 'recorded', consumer_status: structuredClone(recorded) });
    } catch {
      results.push(failed(status, {
        code: 'VALIDATION_ERROR',
        message: 'The consumer status statement could not be evaluated.',
      }));
    }
  }
  if (mutated) ledger.version += 1;
  const response = { status: 'completed', results };
  const validation = validateSourceSchema('media-buy/sync-reporting-status-response.json', response);
  if (!validation.valid) {
    throw new Error(`Invalid Reliable Reporting consumer status response: ${JSON.stringify(validation.errors)}`);
  }
  return response;
}

/**
 * Current `received` leaf naming an exact revision. The `restate_after_received`
 * controller fixture uses it to refuse to restate into a vacuum once this
 * seller advertises `consumer_status_task`.
 */
export function currentReceivedConsumerStatusForRevision(
  principal: string | undefined,
  accountId: string,
  reportingRevisionId: string,
): { reporting_status_id: string } | undefined {
  const ledger = ledgerFor(principal, accountId);
  const index = consumerChainIndex(ledger);
  for (const status of ledger.consumerStatuses as unknown as ConsumerStatusRecord[]) {
    if (status.consumer_status !== 'received' || status.reporting_revision_id !== reportingRevisionId) continue;
    const leaf = currentConsumerLeafOf(index.get(consumerChainKey(status)));
    if (leaf?.reporting_status_id === status.reporting_status_id) return leaf;
  }
  return undefined;
}

function unavailable(view: GetReportingStatusRequest['view']): TrainingGetReportingStatusResponse {
  return {
    status: 'failed',
    view,
    failure_kind: 'lookup_unavailable',
    errors: [{ code: 'NOT_FOUND', message: 'Reporting status resource is unavailable.' }],
  } as TrainingGetReportingStatusResponse;
}

export function reportingStatusUnavailable(
  view: GetReportingStatusRequest['view'],
): GetReportingStatusResponse {
  return unavailable(view);
}

function worstHealth(records: LedgerRecord[]): 'waiting' | 'complete' | 'delayed' | 'action_required' {
  if (records.some(record => record.obligation.health === 'action_required')) return 'action_required';
  if (records.some(record => record.obligation.health === 'delayed')) return 'delayed';
  if (records.length === 0 || records.every(record => record.obligation.health === 'complete')) return 'complete';
  return 'waiting';
}

function withinHalfOpenPeriod(record: LedgerRecord, period: GetReportingStatusRequest['period']): boolean {
  if (!period) return true;
  const start = parseInstant(period.start);
  const end = parseInstant(period.end);
  const recordStart = parseInstant(record.obligation.period.start);
  const recordEnd = parseInstant(record.obligation.period.end);
  return start < end && recordStart >= start && recordEnd <= end;
}

type PageResource =
  | { kind: 'period'; record: LedgerRecord }
  | { kind: 'revision'; record: LedgerRecord }
  | { kind: 'adjustment'; adjustment: TrainingReportingAdjustment }
  | { kind: 'materialization'; materialization: Record<string, unknown> }
  | { kind: 'receipt'; receipt: Record<string, unknown> }
  | { kind: 'adjustment_receipt'; adjustmentReceipt: Record<string, unknown> }
  | { kind: 'consumer_status'; consumerStatus: Record<string, unknown> };
interface StoredPageSnapshot {
  scope: string;
  nowMs: number;
  expiresAtMs: number;
  resources: PageResource[];
  common: Record<string, unknown>;
  /** Exact-read snapshots pin rows as well as metadata across cursor pages. */
  exactRows?: Array<Record<string, unknown>>;
  exactRevisionId?: string;
  exactBindingSha256?: string;
}
interface StoredPageCursor {
  snapshotId: string;
  offset: number;
  expiresAtMs: number;
}
interface ResolvedPageSnapshot extends StoredPageSnapshot {
  snapshotId: string;
  offset: number;
}
const PAGE_CURSOR_TTL_MS = 15 * 60 * 1000;

function sweepPageCursors(ledger: ReportingLedger, nowMs = Date.now()): void {
  for (const [token, cursor] of ledger.pageCursors) {
    if (cursor.expiresAtMs <= nowMs) ledger.pageCursors.delete(token);
  }
  const referenced = new Set([...ledger.pageCursors.values()].map(cursor => cursor.snapshotId));
  for (const [snapshotId, snapshot] of ledger.pageSnapshots) {
    if (snapshot.expiresAtMs <= nowMs || !referenced.has(snapshotId)) {
      ledger.pageSnapshots.delete(snapshotId);
    }
  }
}

function cursorFor(
  ledger: ReportingLedger,
  snapshot: Omit<StoredPageSnapshot, 'expiresAtMs'>,
  offset: number,
  snapshotId?: string,
  cursorToken?: string,
): string {
  sweepPageCursors(ledger);
  const resolvedSnapshotId = snapshotId ?? randomBytes(24).toString('base64url');
  if (snapshotId && cursorToken === undefined) {
    const existing = [...ledger.pageCursors].find(([, cursor]) => (
      cursor.snapshotId === snapshotId && cursor.offset === offset
    ));
    if (existing) return existing[0];
  }
  const token = cursorToken ?? randomBytes(24).toString('base64url');
  const expiresAtMs = Date.now() + PAGE_CURSOR_TTL_MS;
  if (!ledger.pageSnapshots.has(resolvedSnapshotId)) {
    ledger.pageSnapshots.set(resolvedSnapshotId, {
      ...snapshot,
      resources: structuredClone(snapshot.resources),
      common: structuredClone(snapshot.common),
      ...(snapshot.exactRows && { exactRows: structuredClone(snapshot.exactRows) }),
      ...(snapshot.exactRevisionId && { exactRevisionId: snapshot.exactRevisionId }),
      ...(snapshot.exactBindingSha256 && { exactBindingSha256: snapshot.exactBindingSha256 }),
      expiresAtMs,
    });
  } else {
    ledger.pageSnapshots.get(resolvedSnapshotId)!.expiresAtMs = expiresAtMs;
  }
  ledger.pageCursors.set(token, {
    snapshotId: resolvedSnapshotId,
    offset,
    expiresAtMs,
  });
  return token;
}

function snapshotFromCursor(
  ledger: ReportingLedger,
  cursor: string | undefined,
  scope: string | readonly string[],
): ResolvedPageSnapshot | undefined | null {
  sweepPageCursors(ledger);
  if (!cursor) return undefined;
  const pageCursor = ledger.pageCursors.get(cursor);
  const snapshot = pageCursor && ledger.pageSnapshots.get(pageCursor.snapshotId);
  const acceptedScopes = typeof scope === 'string' ? [scope] : scope;
  if (!pageCursor || !snapshot || !acceptedScopes.includes(snapshot.scope)) {
    return null;
  }
  return {
    ...snapshot,
    snapshotId: pageCursor.snapshotId,
    offset: pageCursor.offset,
  };
}

/** First-class SDK handler body for get_reporting_status. */
/** Principal-level reporting subscription obligations and exceptions for one
 * account (subscription-coverage-service.ts), joined onto the account ledger. */
export interface ReportingSubscriptionOverlay {
  nowMs: number;
  records: Array<Record<string, unknown>>;
  coverage: Array<Record<string, unknown>>;
  generations: Array<{ delivery_config_id: string; delivery_config_version: number; feed_purpose: string; offering_id: string }>;
  configIds: string[];
  mediaBuyIds: string[];
  finality: string[];
}

function normalizedSourceSelection(params: TrainingGetReportingStatusRequest): Record<string, unknown> {
  if (params.view === 'revision') {
    return { reporting_revision_id: params.reporting_revision_id };
  }
  return {
    ...(params.media_buy_ids
      ? { media_buy_ids: [...params.media_buy_ids].sort(compareUnicodeCodePoints) }
      : { all_accessible_media_buys: true }),
    ...(params.delivery_config_ids && { delivery_config_ids: [...params.delivery_config_ids].sort(compareUnicodeCodePoints) }),
    ...(params.feed_purposes && { feed_purposes: [...params.feed_purposes].sort(compareUnicodeCodePoints) }),
    ...(params.health && { health: [...params.health].sort(compareUnicodeCodePoints) }),
    ...(params.finality && { finality: [...params.finality].sort(compareUnicodeCodePoints) }),
    ...(params.period && { period: { start: params.period.start, end: params.period.end } }),
  };
}

function normalizedSourceGenerations(
  params: TrainingGetReportingStatusRequest,
  configs: StoredConfig[],
  subscriptions?: ReportingSubscriptionOverlay,
): Array<Record<string, unknown>> {
  const ordinary = configs
    .filter(entry => !params.feed_purposes || params.feed_purposes.includes(entry.config.feed_purpose))
    .filter(entry => !params.finality || params.finality.includes(entry.config.required_finality))
    .map(entry => ({
      delivery_config_id: entry.config.delivery_config_id,
      delivery_config_version: entry.config.delivery_config_version,
      feed_purpose: entry.config.feed_purpose,
      offering_id: entry.config.offering_id,
    }));
  const subscription = (subscriptions?.generations ?? [])
    .filter(generation => !params.feed_purposes || params.feed_purposes.includes(generation.feed_purpose as never))
    .filter(generation => !params.finality || (subscriptions?.records ?? []).some(record => (
      record.delivery_config_id === generation.delivery_config_id
      && record.delivery_config_version === generation.delivery_config_version
      && record.offering_id === generation.offering_id
      && params.finality?.includes(record.required_finality as never)
    )))
    .map(generation => ({ ...generation }));
  const unique = new Map<string, Record<string, unknown>>();
  for (const generation of [...ordinary, ...subscription]) {
    unique.set(canonicalize(generation), generation);
  }
  return [...unique.values()].sort((left, right) => canonicalize(left).localeCompare(canonicalize(right)));
}

function sourceCoverageDescriptor(coverage_owner: SourceCoverageOwner, evaluated_at: string): Record<string, unknown> {
  return { coverage_owner, evaluated_at };
}

function sourceObligationProjection(obligation: ReportingObligation): {
  value: Record<string, unknown>;
  coverage: ReportingCoverageFixture;
  owner: SourceCoverageOwner;
  evaluatedAt: string;
} | undefined {
  const record = obligation as unknown as Record<string, unknown>;
  const coverage = record.coverage as ReportingCoverageFixture | undefined;
  const obligationIdValue = record.reporting_obligation_id;
  const evaluatedAt = record.scope_resolved_at;
  if (!coverage || typeof obligationIdValue !== 'string' || typeof evaluatedAt !== 'string'
    || coverage.evaluated_at !== evaluatedAt) return undefined;
  const { media_buy_ids: _mediaBuyIds, coverage: _coverage, ...value } = record;
  const owner = { kind: 'obligation', reporting_obligation_id: obligationIdValue } as const;
  return {
    value: { ...structuredClone(value), coverage_descriptor: sourceCoverageDescriptor(owner, evaluatedAt) },
    coverage: structuredClone(coverage),
    owner,
    evaluatedAt,
  };
}

function sourceRevisionProjection(revision: ReportingRevision): {
  value: Record<string, unknown>;
  coverage: ReportingCoverageFixture;
  owner: SourceCoverageOwner;
  evaluatedAt: string;
} | undefined {
  const record = revision as unknown as Record<string, unknown>;
  const coverage = record.coverage as ReportingCoverageFixture | undefined;
  const revisionIdValue = record.reporting_revision_id;
  const evaluatedAt = coverage?.evaluated_at;
  if (!coverage || typeof revisionIdValue !== 'string' || typeof evaluatedAt !== 'string') return undefined;
  const { media_buy_ids: _mediaBuyIds, coverage: _coverage, ...value } = record;
  const owner = { kind: 'revision', reporting_revision_id: revisionIdValue } as const;
  return {
    value: { ...structuredClone(value), coverage_descriptor: sourceCoverageDescriptor(owner, evaluatedAt) },
    coverage: structuredClone(coverage),
    owner,
    evaluatedAt,
  };
}

function sourceRevisionGenerations(
  ledger: ReportingLedger,
  revision: ReportingRevision,
  subscriptions?: ReportingSubscriptionOverlay,
): Array<Record<string, unknown>> | undefined {
  const obligationIds = [...ledger.publishedRevisions]
    .filter(([obligationIdValue]) => retainedRevisionChain(ledger, obligationIdValue)
      .some(candidate => candidate.reporting_revision_id === revision.reporting_revision_id))
    .map(([obligationIdValue]) => obligationIdValue);
  const ordinary = ledger.history.filter(entry => obligationIds.includes(
    obligationId(revision.account_id, entry.config, revision.period.end),
  ));
  const subscriptionRecords = (subscriptions?.records ?? []).filter(record => (
    obligationIds.includes(String(record.reporting_obligation_id))
    && record.period && (record.period as Record<string, unknown>).end === revision.period.end
  ));
  const subscriptionGenerations = (subscriptions?.generations ?? []).filter(generation => subscriptionRecords.some(record => (
    record.delivery_config_id === generation.delivery_config_id
    && record.delivery_config_version === generation.delivery_config_version
    && record.offering_id === generation.offering_id
  )));
  const generations = normalizedSourceGenerations(
    { view: 'revision', reporting_revision_id: revision.reporting_revision_id } as TrainingGetReportingStatusRequest,
    ordinary,
    subscriptions ? { ...subscriptions, generations: subscriptionGenerations } : undefined,
  );
  return generations.length > 0 ? generations : undefined;
}

function sourceCoverageResponse(
  ledger: ReportingLedger,
  params: TrainingGetReportingStatusRequest,
  accountId: string,
  issuingNowMs?: number,
): TrainingGetReportingStatusResponse {
  const request = params as unknown as Record<string, unknown>;
  const snapshotId = request.ledger_snapshot_id;
  const asOf = request.ledger_as_of;
  const selection = request.selection;
  const generations = request.resolved_delivery_config_generations;
  const owner = request.coverage_owner;
  const evaluatedAt = request.evaluated_at;
  if (typeof snapshotId !== 'string' || typeof asOf !== 'string' || !selection || !Array.isArray(generations)
    || !owner || typeof evaluatedAt !== 'string') return unavailable('coverage' as never);
  const snapshot = ledger.issuedSnapshots.find(candidate => candidate.id === snapshotId && candidate.as_of === asOf);
  const expectedKey = canonicalize({
    selection,
    resolved_delivery_config_generations: generations,
    coverage_owner: owner,
    evaluated_at: evaluatedAt,
  });
  const binding = snapshot?.coverage_bindings?.find(candidate => canonicalize({
    selection: candidate.selection,
    resolved_delivery_config_generations: candidate.resolved_delivery_config_generations,
    coverage_owner: candidate.coverage_owner,
    evaluated_at: candidate.evaluated_at,
  }) === expectedKey);
  const currentTime = ledger.virtualNow ? parseInstant(ledger.virtualNow) : issuingNowMs ?? Date.now();
  if (!binding || currentTime >= parseInstant(binding.walk_expires_at)) return unavailable('coverage' as never);
  const coverageScope = stableId('reporting-coverage', [accountId, String(snapshotId), String(asOf), expectedKey]);
  const coverageSnapshot = snapshotFromCursor(
    ledger,
    typeof request.coverage_cursor === 'string' ? request.coverage_cursor : undefined,
    coverageScope,
  );
  if (coverageSnapshot === null) return unavailable('coverage' as never);
  const mediaBuyIds = [...binding.coverage.media_buy_ids].sort(compareUnicodeCodePoints);
  const packageIds = [...binding.coverage.package_ids].sort(compareUnicodeCodePoints);
  const mediaBuyPages = Array.from({ length: Math.max(1, Math.ceil(mediaBuyIds.length / 1000)) }, (_, index) => (
    mediaBuyIds.slice(index * 1000, (index + 1) * 1000)
  ));
  const packagePages = Array.from({ length: Math.max(1, Math.ceil(packageIds.length / 1000)) }, (_, index) => (
    packageIds.slice(index * 1000, (index + 1) * 1000)
  ));
  const orderedLimitations = [...binding.coverage.limitations].sort((left, right) => {
    if (left.media_buy_id !== right.media_buy_id) return compareUnicodeCodePoints(left.media_buy_id, right.media_buy_id);
    if (left.reason !== right.reason) return compareUnicodeCodePoints(left.reason, right.reason);
    const leftPackages = canonicalize(left.package_ids ?? []);
    const rightPackages = canonicalize(right.package_ids ?? []);
    return leftPackages < rightPackages ? -1 : leftPackages > rightPackages ? 1 : 0;
  });
  const limitationFragments = orderedLimitations.flatMap((limitation, limitation_ordinal) => {
    const packageChunks = limitation.package_ids
      ? Array.from({ length: Math.ceil(limitation.package_ids.length / 1000) }, (_, index) => (
          [...limitation.package_ids!].sort(compareUnicodeCodePoints).slice(index * 1000, (index + 1) * 1000)
        ))
      : [undefined];
    return packageChunks.map((package_ids, fragment_index) => ({
      reason: limitation.reason,
      media_buy_id: limitation.media_buy_id,
      ...(package_ids && { package_ids }),
      limitation_ordinal,
      fragment_index,
      fragment_count: packageChunks.length,
    }));
  });
  const limitationPages = Array.from({ length: Math.max(1, Math.ceil(limitationFragments.length / 100)) }, (_, index) => (
    limitationFragments.slice(index * 100, (index + 1) * 100)
  ));
  const pageCount = Math.max(mediaBuyPages.length, packagePages.length, limitationPages.length);
  const pageIndex = coverageSnapshot?.offset ?? 0;
  if (pageIndex >= pageCount) return unavailable('coverage' as never);
  const pageMediaBuyIds = mediaBuyPages[pageIndex] ?? [];
  const pagePackageIds = packagePages[pageIndex] ?? [];
  const fullyCoveredMediaBuyIds = new Set(binding.coverage.fully_covered_media_buy_ids);
  const partiallyCoveredMediaBuyIds = new Set(binding.coverage.partially_covered_media_buy_ids);
  const unsupportedMediaBuyIds = new Set(binding.coverage.unsupported_media_buy_ids);
  const unknownMediaBuyIds = new Set(binding.coverage.unknown_media_buy_ids);
  const coveredPackageIds = new Set(binding.coverage.covered_package_ids);
  const unsupportedPackageIds = new Set(binding.coverage.unsupported_package_ids);
  const unknownPackageIds = new Set(binding.coverage.unknown_package_ids);
  const page = {
    media_buy_ids: pageMediaBuyIds,
    fully_covered_media_buy_ids: pageMediaBuyIds.filter(id => fullyCoveredMediaBuyIds.has(id)),
    partially_covered_media_buy_ids: pageMediaBuyIds.filter(id => partiallyCoveredMediaBuyIds.has(id)),
    unsupported_media_buy_ids: pageMediaBuyIds.filter(id => unsupportedMediaBuyIds.has(id)),
    unknown_media_buy_ids: pageMediaBuyIds.filter(id => unknownMediaBuyIds.has(id)),
    package_ids: pagePackageIds,
    covered_package_ids: pagePackageIds.filter(id => coveredPackageIds.has(id)),
    unsupported_package_ids: pagePackageIds.filter(id => unsupportedPackageIds.has(id)),
    unknown_package_ids: pagePackageIds.filter(id => unknownPackageIds.has(id)),
    limitations: limitationPages[pageIndex] ?? [],
  };
  const final = pageIndex === pageCount - 1;
  return {
    status: 'completed',
    view: 'coverage',
    ledger_snapshot_id: snapshotId,
    ledger_as_of: asOf,
    account_id: accountId,
    selection: structuredClone(selection),
    resolved_delivery_config_generations: structuredClone(generations),
    coverage_owner: structuredClone(owner),
    evaluated_at: evaluatedAt,
    walk_expires_at: binding.walk_expires_at,
    page_index: pageIndex,
    page,
    final,
    ...(!final && {
      next_coverage_cursor: cursorFor(
        ledger,
        { scope: coverageScope, nowMs: currentTime, resources: [], common: {} },
        pageIndex + 1,
        coverageSnapshot?.snapshotId ?? stableId('reporting-coverage-snapshot', [coverageScope]),
        stableId('reporting-coverage-cursor', [coverageScope, String(pageIndex + 1)]),
      ),
    }),
    ...(final && {
      full_scope: {
        status: binding.coverage.status,
        media_buy_count: binding.coverage.media_buy_ids.length,
        package_count: binding.coverage.package_ids.length,
        limitation_count: binding.coverage.limitations.length,
        limitation_fragment_count: limitationFragments.length,
      },
    }),
  } as unknown as TrainingGetReportingStatusResponse;
}

export function getReportingStatusForAccount(
  params: TrainingGetReportingStatusRequest,
  principal: string | undefined,
  accountId: string,
  subscriptions?: ReportingSubscriptionOverlay,
  representation: ReportingStatusRepresentation = 'source-latest',
): TrainingGetReportingStatusResponse {
  const request = params;
  const ledger = ledgerFor(principal, accountId);
  if ((params.view as string) === 'coverage') {
    return representation === 'source-latest'
      ? sourceCoverageResponse(ledger, params, accountId, subscriptions?.nowMs)
      : unavailable(params.view);
  }
  const checkpointScope = stableId('reporting-change-scope', [
    callerScope(principal, accountId), JSON.stringify({
      delivery_config_ids: params.delivery_config_ids ? [...params.delivery_config_ids].sort() : params.delivery_config_ids,
      media_buy_ids: params.media_buy_ids ? [...params.media_buy_ids].sort() : params.media_buy_ids,
      feed_purposes: params.feed_purposes ? [...params.feed_purposes].sort() : params.feed_purposes,
      period: params.period,
      health: params.health ? [...params.health].sort() : params.health,
      finality: params.finality ? [...params.finality].sort() : params.finality,
    }),
  ]);
  const cursorScope = stableId('reporting-page', [
    checkpointScope,
    params.view,
    representation,
    params.reporting_revision_id ?? '',
    request.changes_after ?? 'full',
  ]);
  const legacyServedCursorScope = stableId('reporting-page', [
    checkpointScope,
    params.view,
    params.reporting_revision_id ?? '',
    request.changes_after ?? 'full',
  ]);
  const snapshot = snapshotFromCursor(
    ledger,
    params.pagination?.cursor,
    representation === 'served-3x' ? [cursorScope, legacyServedCursorScope] : cursorScope,
  );
  if (snapshot === null) return unavailable(params.view);
  // Opaque server-held cursors pin both ledger_as_of and the complete resource
  // set. Callers cannot forge timestamps/offsets or observe concurrent writes
  // halfway through a paginated snapshot.
  const nowMs = snapshot?.nowMs ?? (ledger.virtualNow ? parseInstant(ledger.virtualNow) : subscriptions?.nowMs ?? Date.now());
  if (params.period && !(parseInstant(params.period.start) < parseInstant(params.period.end))) return unavailable(params.view);
  const retainedFromMs = floorHour(nowMs) - RETENTION_DAYS * 24 * HOUR_MS;
  // A fully expired query has no retained ledger material.
  if (params.period && parseInstant(params.period.end) <= retainedFromMs) return unavailable(params.view);
  const horizonStartMs = params.period ? parseInstant(params.period.start) : retainedFromMs;
  const horizonEndMs = params.period ? parseInstant(params.period.end) : nowMs;
  const intersectsHorizon = (entry: StoredConfig) => entry.activeWindows.some(window => (
    parseInstant(window.start) < horizonEndMs
    && (window.end === undefined || parseInstant(window.end) > horizonStartMs)
  ));
  const current = [...ledger.configs.values()];
  const active = current.filter(entry => activeWindowAt(entry, nowMs) !== undefined);
  const requestedConfigIds = params.delivery_config_ids;
  if (requestedConfigIds?.some(id => !ledger.history.some(entry => entry.config.delivery_config_id === id)
    && !subscriptions?.configIds.includes(id))) {
    return unavailable(params.view);
  }
  const configs = requestedConfigIds
    ? ledger.history.filter(entry => requestedConfigIds.includes(entry.config.delivery_config_id) && intersectsHorizon(entry))
    : active;
  // Never return an apparently complete partial period. A daily source-time
  // zone uses its own IANA civil-day boundary (including DST), not 24-hour
  // arithmetic; mixed selected configurations use the most conservative
  // complete boundary.
  const retainedPeriodBoundaryMs = configs.length === 0 ? retainedFromMs : Math.max(...configs.map(config => {
    if (config.config.schedule.period_duration !== 'P1D') return retainedFromMs;
    const zone = config.config.schedule.alignment === 'source_timezone'
      ? config.config.schedule.period_timezone ?? 'UTC'
      : 'UTC';
    return firstCivilDayStartAtOrAfter(retainedFromMs, zone);
  }));
  if (params.period && parseInstant(params.period.start) < retainedPeriodBoundaryMs) return unavailable(params.view);
  const knownMediaBuyIds = new Set([
    ...ledger.mediaBuyCandidates.keys(),
    ...[...ledger.obligationCoverage.values()].flatMap(coverage => coverage.media_buy_ids),
    ...(subscriptions?.mediaBuyIds ?? []),
  ]);
  if (params.media_buy_ids?.some(id => !knownMediaBuyIds.has(id))) return unavailable(params.view);
  // The period-scoped denominator, before the caller's content filters. It is
  // what consumer-status diagnosis compares against, so a filter cannot retire
  // an open mismatch or fabricate one for an obligation it merely hid.
  // Subscription obligations join the ledger's own: the same retention
  // window, period, and delivery_config_ids filters apply.
  const subscriptionRecords: LedgerRecord[] = (subscriptions?.records ?? [])
    .map(obligation => ({ obligation: obligation as unknown as ReportingObligation }))
    .filter(record => parseInstant(record.obligation.period.start) >= retainedFromMs)
    .filter(record => !requestedConfigIds || requestedConfigIds.includes(record.obligation.delivery_config_id));
  const periodScopedRecords = [...recordsFor(principal, accountId, configs, nowMs), ...subscriptionRecords]
    .filter(record => withinHalfOpenPeriod(record, params.period))
    .sort((a, b) => a.obligation.period.start.localeCompare(b.obligation.period.start));
  const subscriptionGenerations = (subscriptions?.generations ?? [])
    .filter(generation => !requestedConfigIds || requestedConfigIds.includes(generation.delivery_config_id));
  const sourceSelection = normalizedSourceSelection(params);
  const sourceGenerations = normalizedSourceGenerations(params, configs, subscriptions
    ? { ...subscriptions, generations: subscriptionGenerations }
    : undefined);
  const records = periodScopedRecords
    .filter(record => !params.media_buy_ids
      || params.media_buy_ids.some(id => record.obligation.media_buy_ids.includes(id)))
    .filter(record => !params.feed_purposes || params.feed_purposes.includes(record.obligation.feed_purpose))
    .filter(record => !params.finality || params.finality.includes(record.obligation.required_finality));
  // Join the authenticated caller's separately attributed consumer status onto
  // the seller projection. It can only degrade this one caller/account view.
  const consumerProjection = projectConsumerStatus(
    principal,
    accountId,
    ledger,
    configs,
    periodScopedRecords,
    records,
    nowMs,
    params.period,
    // A chain with no seller obligation has no denominator to match a
    // media-buy filter against, so an explicit media-buy selection excludes it.
    stored => params.media_buy_ids === undefined
      && (!params.feed_purposes || params.feed_purposes.includes(stored.config.feed_purpose))
      && (!params.finality || params.finality.includes(stored.config.required_finality)),
  );
  const projectedRecords = consumerProjection.records;
  let deltaRecords = projectedRecords;
  // Consumer status is an immutable ledger record kind, so it advances the same
  // checkpoint and disappears from the same current-checkpoint empty delta.
  let deltaStatuses = consumerProjection.statuses;
  if (request.changes_after) {
    const match = /^reporting_change_(\d+)_([a-f0-9]{16})$/.exec(request.changes_after);
    const scopeFingerprint = createHash('sha256').update(checkpointScope).digest('hex').slice(0, 16);
    if (!match || match[2] !== scopeFingerprint || Number(match[1]) > ledger.version) {
      return unavailable(params.view);
    }
    // This training implementation may replay older immutable records, but a
    // current checkpoint always produces an empty delta. Production sellers
    // can retain per-record commit ordinals to avoid the safe replay.
    if (Number(match[1]) === ledger.version) {
      deltaRecords = [];
      deltaStatuses = [];
    }
  }
  if (params.view === 'revision') {
    const revision = params.reporting_revision_id
      ? ledger.revisionContents.get(params.reporting_revision_id)?.revision
      : undefined;
    if (!revision) return unavailable(params.view);
    const revisionResources: PageResource[] = [
      ...[...ledger.adjustments.values()].filter(adjustment => adjustment.adjusts_reporting_revision_id === revision.reporting_revision_id)
        .map(adjustment => ({ kind: 'adjustment' as const, adjustment })),
      // Only this caller's statements, and only those naming the requested
      // revision: no unrelated status may ride along on an exact read.
      ...ledger.consumerStatuses
        .filter(consumerStatus => consumerStatus.reporting_revision_id === revision.reporting_revision_id)
        .map(consumerStatus => ({ kind: 'consumer_status' as const, consumerStatus })),
      ...ledger.adjustmentReceipts.filter(receipt => receipt.adjusts_reporting_revision_id === revision.reporting_revision_id)
        .map(adjustmentReceipt => ({ kind: 'adjustment_receipt' as const, adjustmentReceipt })),
      ...ledger.materializations.filter(materialization => materialization.reporting_revision_id === revision.reporting_revision_id)
        .map(materialization => ({ kind: 'materialization' as const, materialization })),
      ...ledger.receipts.filter(receipt => receipt.reporting_revision_id === revision.reporting_revision_id)
        .map(receipt => ({ kind: 'receipt' as const, receipt })),
    ];
    const projectedRevision = representation === 'source-latest'
      ? sourceRevisionProjection(withTrainingFinality(revision))
      : undefined;
    const revisionGenerations = representation === 'source-latest'
      ? sourceRevisionGenerations(ledger, revision, subscriptions)
      : undefined;
    if (representation === 'source-latest' && (!projectedRevision || !revisionGenerations)) {
      return unavailable(params.view);
    }
    const revisionCommon = snapshot?.common ?? {
      status: 'completed',
      view: 'revision',
      ledger_snapshot_id: stableId('reporting-ledger', [callerScope(principal, accountId), iso(nowMs), String(ledger.version)]),
      ledger_as_of: iso(nowMs),
      account_id: accountId,
      ...(representation === 'source-latest'
        ? {
            selection: sourceSelection,
            resolved_delivery_config_generations: revisionGenerations,
            revision: projectedRevision?.value,
          }
        : { revision }),
    };
    rememberIssuedSnapshotId(
      ledger,
      String(revisionCommon.ledger_snapshot_id),
      String(revisionCommon.ledger_as_of),
    );
    const revisionBindingSelection = revisionCommon.selection as Record<string, unknown> | undefined;
    const revisionBindingGenerations = revisionCommon.resolved_delivery_config_generations as Array<Record<string, unknown>> | undefined;
    if (representation === 'source-latest' && projectedRevision && revisionGenerations) {
      rememberSourceCoverageBinding(
        ledger,
        String(revisionCommon.ledger_snapshot_id),
        String(revisionCommon.ledger_as_of),
        {
          selection: revisionBindingSelection ?? sourceSelection,
          resolved_delivery_config_generations: revisionBindingGenerations ?? revisionGenerations,
          coverage_owner: projectedRevision.owner,
          evaluated_at: projectedRevision.evaluatedAt,
          coverage: projectedRevision.coverage,
        },
      );
    }
    const revisionSnapshot = snapshot?.resources ?? revisionResources;
    const offset = snapshot?.offset ?? 0;
    const page = revisionSnapshot.slice(offset, offset + (params.pagination?.max_results ?? 100));
    const hasMore = offset + page.length < revisionSnapshot.length;
    return {
      ...revisionCommon,
      revision: representation === 'source-latest'
        ? revisionCommon.revision
        : withTrainingFinality(revisionCommon.revision as ReportingRevision),
      adjustments: page.filter((item): item is Extract<PageResource, { kind: 'adjustment' }> => item.kind === 'adjustment').map(item => item.adjustment),
      adjustment_receipts: page.filter((item): item is Extract<PageResource, { kind: 'adjustment_receipt' }> => item.kind === 'adjustment_receipt').map(item => item.adjustmentReceipt),
      consumer_statuses: page.filter((item): item is Extract<PageResource, { kind: 'consumer_status' }> => item.kind === 'consumer_status').map(item => item.consumerStatus),
      materializations: page.filter((item): item is Extract<PageResource, { kind: 'materialization' }> => item.kind === 'materialization').map(item => item.materialization),
      receipts: page.filter((item): item is Extract<PageResource, { kind: 'receipt' }> => item.kind === 'receipt').map(item => item.receipt),
      pagination: {
        has_more: hasMore,
        ...(hasMore && { cursor: cursorFor(ledger, { scope: cursorScope, nowMs, resources: revisionResources, common: revisionCommon }, offset + page.length, snapshot?.snapshotId) }),
        total_count: revisionSnapshot.length,
      },
    } as TrainingGetReportingStatusResponse;
  }
  const issues = boundedReportingStatusIssues([
    ...projectedRecords.flatMap(record => record.obligation.issues),
    // A mismatch the seller has no obligation for still has to be readable:
    // an omitted expected period is exactly what this loop exists to surface.
    ...consumerProjection.standaloneIssues,
  ]);
  const periodEnd = params.period ? parseInstant(params.period.end) : floorHour(nowMs);
  const subscriptionStarts = subscriptionRecords.map(record => parseInstant(record.obligation.period.start));
  const periodStart = params.period
    ? parseInstant(params.period.start)
    : configs.length > 0 || subscriptionStarts.length > 0
      ? Math.max(retainedFromMs, Math.min(
        ...configs.map(config => Math.max(retainedPeriodBoundaryMs, floorHour(parseInstant(config.activatedAt) + HOUR_MS - 1))),
        ...subscriptionStarts,
      ))
      : floorHour(nowMs) - HOUR_MS;
  const scopeClosed = (configs.length === 0 && subscriptionGenerations.length === 0) || periodEnd < nowMs;
  const recordHealth = projectedRecords.length === 0 && !scopeClosed
    ? 'waiting'
    : worstHealth(projectedRecords);
  // An open scope with all current obligations reconciled is healthy, not
  // complete; complete is reserved for a closed scope.
  const projectedHealth = recordHealth === 'complete' && !scopeClosed ? 'healthy' : recordHealth;
  const standaloneSeverity = consumerProjection.standaloneIssues
    .some(issue => issue.severity === 'action_required')
    ? 'action_required' as const
    : consumerProjection.standaloneIssues.length > 0 ? 'delayed' as const : undefined;
  const health = standaloneSeverity === 'action_required' || projectedHealth === 'action_required'
    ? 'action_required'
    : standaloneSeverity === 'delayed' || projectedHealth === 'delayed'
      ? 'delayed'
      : projectedHealth;
  const scope = {
    period_start: iso(periodStart),
    period_end: iso(periodEnd),
    // Closure is the fixed-period denominator, independent of whether a
    // revision has arrived. Missing-first-report must remain observable here.
    scope_closed: scopeClosed,
    ...(params.media_buy_ids && { media_buy_ids: [...params.media_buy_ids].sort() }),
    all_accessible_media_buys: params.media_buy_ids === undefined,
    delivery_config_generations: [
      ...configs.map(entry => ({
        delivery_config_id: entry.config.delivery_config_id,
        delivery_config_version: entry.config.delivery_config_version,
        feed_purpose: entry.config.feed_purpose,
      })),
      ...subscriptionGenerations,
    ],
    feed_purposes: [...new Set([
      ...configs.map(entry => entry.config.feed_purpose),
      ...subscriptionGenerations.map(generation => generation.feed_purpose),
    ])],
    finality: [...new Set([
      ...configs.map(entry => entry.config.required_finality),
      ...(subscriptionGenerations.length > 0 ? subscriptions?.finality ?? [] : []),
    ])],
    ledger_retained_from: iso(retainedFromMs),
    coverage_complete: periodStart >= retainedPeriodBoundaryMs,
  };
  const coverage = aggregateCoverage(projectedRecords, iso(nowMs));
  const counts = {
    total: projectedRecords.length,
    waiting: projectedRecords.filter(record => record.obligation.health === 'waiting').length,
    healthy: 0,
    delayed: projectedRecords.filter(record => record.obligation.health === 'delayed').length,
    action_required: projectedRecords.filter(record => record.obligation.health === 'action_required').length,
    complete: projectedRecords.filter(record => record.obligation.health === 'complete').length,
    // Visibility over this caller's own silence. It overlaps the health counts
    // rather than partitioning them and never changes any of them.
    consumer_status_pending: consumerProjection.pending,
  };
  const common = {
    status: 'completed' as const,
    view: params.view,
    ledger_snapshot_id: stableId('reporting-ledger', [callerScope(principal, accountId), iso(nowMs), String(ledger.version)]),
    ledger_as_of: iso(nowMs),
    account_id: accountId,
    scope,
    health,
    coverage,
    data_through: projectedRecords.filter(record => record.revision).at(-1)?.obligation.period.end ?? null,
    ...(!scopeClosed && nextExpectedAt(configs, nowMs) && { next_expected_at: nextExpectedAt(configs, nowMs) }),
    obligation_counts: counts,
    issues,
    ...(subscriptions && subscriptions.coverage.length > 0 && {
      subscription_coverage: structuredClone(subscriptions.coverage),
    }),
  };
  const sourceScope = {
    period_start: scope.period_start,
    period_end: scope.period_end,
    scope_closed: scope.scope_closed,
    ledger_retained_from: scope.ledger_retained_from,
    coverage_complete: scope.coverage_complete,
  };
  const { coverage: _legacyCoverage, ...commonWithoutCoverage } = common;
  const sourceCommon = {
    ...commonWithoutCoverage,
    selection: sourceSelection,
    resolved_delivery_config_generations: sourceGenerations,
    scope: sourceScope,
  };
  if (params.view === 'summary') {
    const futurePeriodStart = health === 'complete' ? nextScheduledPeriodStart(configs, nowMs) : undefined;
    const summaryCommon = representation === 'source-latest'
      ? {
          ...sourceCommon,
          coverage_descriptor: sourceCoverageDescriptor({ kind: 'summary' }, common.ledger_as_of),
        }
      : common;
    rememberIssuedSnapshotId(ledger, summaryCommon.ledger_snapshot_id, summaryCommon.ledger_as_of);
    if (representation === 'source-latest') {
      rememberSourceCoverageBinding(
        ledger,
        summaryCommon.ledger_snapshot_id,
        summaryCommon.ledger_as_of,
        {
          selection: sourceSelection,
          resolved_delivery_config_generations: sourceGenerations,
          coverage_owner: { kind: 'summary' },
          evaluated_at: summaryCommon.ledger_as_of,
          coverage,
        },
      );
    }
    return {
      ...summaryCommon,
      ...(futurePeriodStart && { next_expected_at: futurePeriodStart }),
    } as unknown as GetReportingStatusResponse;
  }
  const filtered = params.health
    ? deltaRecords.filter(record => params.health?.includes(record.obligation.health))
    : deltaRecords;
  const currentResources: PageResource[] = filtered.flatMap(record => {
    const revisions = retainedRevisionChain(ledger, record.obligation.reporting_obligation_id);
    const revisionIds = new Set(revisions.map(revision => revision.reporting_revision_id));
    return [
      { kind: 'period' as const, record },
      ...revisions.map(revision => ({ kind: 'revision' as const, record: { obligation: record.obligation, revision } })),
      ...[...ledger.adjustments.values()]
        .filter(adjustment => revisionIds.has(adjustment.adjusts_reporting_revision_id))
        .map(adjustment => ({ kind: 'adjustment' as const, adjustment })),
      ...ledger.materializations
        .filter(materialization => revisionIds.has(String(materialization.reporting_revision_id)))
        .map(materialization => ({ kind: 'materialization' as const, materialization })),
      ...ledger.receipts
        .filter(receipt => revisionIds.has(String(receipt.reporting_revision_id)))
        .map(receipt => ({ kind: 'receipt' as const, receipt })),
      ...ledger.adjustmentReceipts
        .filter(receipt => revisionIds.has(String(receipt.adjusts_reporting_revision_id)))
        .map(adjustmentReceipt => ({ kind: 'adjustment_receipt' as const, adjustmentReceipt })),
    ];
  });
  // Consumer status joins the same flat union so it shares one snapshot,
  // cursor, and checkpoint ordering with every other immutable record kind.
  // It attaches by logical period key, not by obligation ID, so an
  // obligation_missing chain stays readable when the seller omitted the period.
  const consumerStatusResources: PageResource[] = deltaStatuses
    .filter(status => !params.health || filtered.some(record => (
      record.obligation.delivery_config_id === status.delivery_config_id
      && record.obligation.delivery_config_version === status.delivery_config_version
      && record.obligation.period.end === status.period.end
    )))
    .map(status => ({ kind: 'consumer_status' as const, consumerStatus: status as unknown as Record<string, unknown> }));
  const resources = snapshot?.resources ?? [...currentResources, ...consumerStatusResources];
  const scopeFingerprint = createHash('sha256').update(checkpointScope).digest('hex').slice(0, 16);
  const currentChangesCheckpoint = `reporting_change_${ledger.version}_${scopeFingerprint}`;
  const responseCommon = snapshot?.common ?? {
    ...(representation === 'source-latest' ? sourceCommon : common),
    changes_checkpoint: currentChangesCheckpoint,
  };
  rememberIssuedSnapshotId(
    ledger,
    String(responseCommon.ledger_snapshot_id),
    String(responseCommon.ledger_as_of),
  );
  const offset = snapshot?.offset ?? 0;
  const page = resources.slice(offset, offset + (params.pagination?.max_results ?? 100));
  const hasMore = offset + page.length < resources.length;
  const sourcePeriods = representation === 'source-latest'
    ? page.filter(item => item.kind === 'period').map(item => sourceObligationProjection(item.record.obligation))
    : [];
  const sourceRevisions = representation === 'source-latest'
    ? page.filter(item => item.kind === 'revision').flatMap(item => item.record.revision
      ? [sourceRevisionProjection(withTrainingFinality(item.record.revision))]
      : [])
    : [];
  if (representation === 'source-latest'
    && (sourcePeriods.some(item => item === undefined) || sourceRevisions.some(item => item === undefined))) {
    return unavailable(params.view);
  }
  if (representation === 'source-latest') {
    const bindingSelection = responseCommon.selection as Record<string, unknown>;
    const bindingGenerations = responseCommon.resolved_delivery_config_generations as Array<Record<string, unknown>>;
    for (const projected of [...sourcePeriods, ...sourceRevisions]) {
      if (!projected) continue;
      rememberSourceCoverageBinding(
        ledger,
        String(responseCommon.ledger_snapshot_id),
        String(responseCommon.ledger_as_of),
        {
          selection: projected.owner.kind === 'obligation'
            ? { reporting_obligation_id: projected.owner.reporting_obligation_id }
            : projected.owner.kind === 'revision'
              ? { reporting_revision_id: projected.owner.reporting_revision_id }
              : bindingSelection,
          resolved_delivery_config_generations: bindingGenerations,
          coverage_owner: projected.owner,
          evaluated_at: projected.evaluatedAt,
          coverage: projected.coverage,
        },
      );
    }
  }
  return {
    ...responseCommon,
    status: 'completed',
    view: 'periods',
    periods: representation === 'source-latest'
      ? sourcePeriods.flatMap(item => item ? [item.value] : [])
      : page.filter(item => item.kind === 'period').map(item => item.record.obligation),
    revisions: representation === 'source-latest'
      ? sourceRevisions.flatMap(item => item ? [item.value] : [])
      : page.filter(item => item.kind === 'revision').flatMap(item => item.record.revision ? [withTrainingFinality(item.record.revision)] : []),
    adjustments: page.filter((item): item is Extract<PageResource, { kind: 'adjustment' }> => item.kind === 'adjustment')
      .map(item => item.adjustment),
    adjustment_receipts: page
      .filter((item): item is Extract<PageResource, { kind: 'adjustment_receipt' }> => item.kind === 'adjustment_receipt')
      .map(item => item.adjustmentReceipt),
    consumer_statuses: page
      .filter((item): item is Extract<PageResource, { kind: 'consumer_status' }> => item.kind === 'consumer_status')
      .map(item => item.consumerStatus),
    materializations: page
      .filter((item): item is Extract<PageResource, { kind: 'materialization' }> => item.kind === 'materialization')
      .map(item => item.materialization),
    receipts: page
      .filter((item): item is Extract<PageResource, { kind: 'receipt' }> => item.kind === 'receipt')
      .map(item => item.receipt),
    pagination: {
      has_more: hasMore,
      ...(hasMore && {
        cursor: cursorFor(
          ledger,
          { scope: cursorScope, nowMs, resources, common: responseCommon },
          offset + page.length,
          snapshot?.snapshotId,
        ),
      }),
      // A page walks one flat union of every retained ledger resource.
      total_count: resources.length,
    },
  } as TrainingGetReportingStatusResponse;
}

/** Every delivery_config_id the caller uses on any account (in-process ledgers). */
export function deliveryConfigIdsForPrincipal(principal: string | undefined): Set<string> {
  const scope = principal && principal.length > 0 ? principal : 'anonymous';
  const ids = new Set<string>();
  for (const [key, ledger] of ledgers) {
    if (key.split('\u001f')[0] !== scope) continue;
    for (const stored of ledger.history) ids.add(stored.config.delivery_config_id);
  }
  return ids;
}

/** The caller's active account-level configurations on one account, for subscription precedence. */
export function activeAccountReportingConfigs(
  principal: string | undefined,
  accountId: string,
  atMs: number,
): Array<{ delivery_config_id: string; feed_purpose: string; activated_at: string }> {
  const ledger = ledgers.get(callerScope(principal, accountId));
  if (!ledger) return [];
  return [...ledger.configs.values()]
    .filter(stored => activeWindowAt(stored, atMs) !== undefined)
    .map(stored => ({
      delivery_config_id: stored.config.delivery_config_id,
      feed_purpose: stored.config.feed_purpose,
      activated_at: activeWindowAt(stored, atMs)!.start,
    }));
}

export function clearReportingReliabilityStore(): void {
  ledgers.clear();
  reportingAccountBindings.clear();
}

/** Test-only process-cache loss without discarding the in-memory ledger. */
export function clearReportingAccountBindingCacheForTesting(): void {
  reportingAccountBindings.clear();
}

/**
 * Deterministically exercise the same JSON serialization boundary used by the
 * durable ledger store. This is intentionally test-only: production reloads
 * through `withDurableReportingLedger`, which deserializes this exact shape
 * after taking the account transaction lock.
 */
export function rehydrateReportingLedgerForTesting(
  principal: string | undefined,
  accountId: string,
): void {
  const key = callerScope(principal, accountId);
  const ledger = ledgers.get(key);
  if (!ledger) throw new Error('Cannot rehydrate an absent reporting ledger.');
  ledgers.set(key, deserializeLedger(serializeLedger(ledger)));
}

/** Test-only visibility into the accepted-buy history behind frozen coverage. */
export function reportingMediaBuyCandidateHistoryForTesting(
  principal: string | undefined,
  accountId: string,
  mediaBuyId: string,
): ReportingMediaBuyCandidateState[] {
  return structuredClone(ledgerFor(principal, accountId).mediaBuyCandidates.get(mediaBuyId) ?? []);
}

export async function replaceReportingConfigurationsDurably(
  principal: string | undefined,
  accountId: string,
  configurations: unknown[],
  activatedAt = new Date().toISOString(),
  account?: AccountRef,
  mediaBuyCandidates?: ReportingMediaBuyCandidate[],
  accountState?: Record<string, unknown>,
): Promise<void> {
  await withDurableReportingLedger(principal, accountId, true, () => {
    if (mediaBuyCandidates) {
      validateReportingConfigurationScopes(configurations, mediaBuyCandidates);
      setReportingMediaBuyCandidates(principal, accountId, mediaBuyCandidates);
    }
    replaceReportingConfigurations(principal, accountId, configurations, activatedAt);
  }, account, accountState);
}

/**
 * Persist authoritative account ownership even when reporting is unconfigured.
 * A state resolver validates immutable fixtures against the locked binding and
 * can retain its full state; throwing refuses the write before acknowledgement.
 */
export async function bindReportingAccountDurably(
  principal: string | undefined,
  accountId: string,
  account: AccountRef,
  accountState?: ReportingAccountState,
  seedSessionKey?: string,
): Promise<void> {
  await withDurableReportingLedger(principal, accountId, true, () => undefined, account, accountState, seedSessionKey);
}

/** Capture accepted-buy applicability before live catalog/session state can change. */
export async function captureReportingMediaBuyCandidateDurably(
  principal: string | undefined,
  accountId: string,
  account: AccountRef,
  candidate: ReportingMediaBuyCandidate,
): Promise<void> {
  const existingBinding = account.account_id
    ? await resolveReportingAccountDurably(principal, { account_id: accountId })
    : undefined;
  await withDurableReportingLedger(principal, accountId, true, () => {
    setReportingMediaBuyCandidates(principal, accountId, [candidate]);
  }, existingBinding?.account ?? account);
}

/** Read accepted-buy facts in the exact caller/account scope without a task-session dependency. */
export async function reportingMediaBuyCandidatesForAccountDurably(
  principal: string | undefined,
  accountId: string,
): Promise<ReportingMediaBuyCandidate[]> {
  let ledger = ledgers.get(callerScope(principal, accountId));
  if (isDatabaseInitialized()) {
    const { rows } = await getPool().query<{ ledger: SerializedReportingLedger | string }>(
      `SELECT ledger FROM training_reporting_ledgers WHERE principal_scope = $1 AND account_id = $2`,
      [principal && principal.length > 0 ? principal : 'anonymous', accountId],
    );
    const stored = rows[0]?.ledger;
    ledger = stored === undefined ? undefined : deserializeLedger(
      typeof stored === 'string' ? JSON.parse(stored) as SerializedReportingLedger : stored,
    );
  }
  const nowMs = Date.now();
  return [...(ledger?.mediaBuyCandidates ?? [])].flatMap(([mediaBuyId, history]) => {
    const accepted = candidateAt(history, nowMs);
    return accepted ? [{
      mediaBuyId,
      startTime: accepted.start,
      endTime: accepted.end,
      knownAt: accepted.knownAt,
      effectiveAt: accepted.effectiveAt,
      packages: structuredClone(accepted.packages),
    }] : [];
  });
}

export async function validateReportingConfigurationReplacementDurably(
  principal: string | undefined,
  accountId: string,
  configurations: unknown[],
): Promise<void> {
  await withDurableReportingLedger(principal, accountId, false, () => {
    validateReportingConfigurationReplacement(principal, accountId, configurations);
  });
}

export async function reportingConfigurationStatesForAccountDurably(
  principal: string | undefined,
  accountId: string,
): Promise<Array<Record<string, unknown>>> {
  return await withDurableReportingLedger(principal, accountId, false, () => (
    reportingConfigurationStatesForAccount(principal, accountId)
  ));
}

export async function getReportingStatusForAccountDurably(
  params: TrainingGetReportingStatusRequest,
  principal: string | undefined,
  accountId: string,
  mediaBuyCandidates: Array<{
    mediaBuyId: string;
    startTime: string;
    endTime: string;
    knownAt: string;
    packages?: ReportingPackageApplicability[];
  }>,
  subscriptions?: ReportingSubscriptionOverlay,
  representation: ReportingStatusRepresentation = 'source-latest',
): Promise<TrainingGetReportingStatusResponse> {
  // A status read may commit the first frozen all_media_buys denominator for
  // an elapsed period, so it is a durable ledger mutation even though the
  // protocol task itself is read-only.
  return await withDurableReportingLedger(principal, accountId, true, () => {
    setReportingMediaBuyCandidates(principal, accountId, mediaBuyCandidates);
    return getReportingStatusForAccount(params, principal, accountId, subscriptions, representation);
  });
}

/** Freeze an ordinary delivery read as the private canary's daily source snapshot. */
export async function commitTrainingDailySourcePeriod(input: {
  principal: string;
  accountId: string;
  sourceConfigId: string;
  sourceConfigVersion: number;
  mediaBuyIds: string[];
  period: { start: string; end: string };
  impressions: number;
}): Promise<boolean> {
  if (!isDatabaseInitialized()) throw new Error('Daily source publication requires the primary ledger.');
  const start = Date.parse(input.period.start);
  const end = Date.parse(input.period.end);
  const now = Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || start % DAY_MS !== 0
    || end - start !== DAY_MS || end >= now || !Number.isSafeInteger(input.impressions)
    || input.impressions < 0 || input.mediaBuyIds.length < 1 || input.mediaBuyIds.length > 10
    || new Set(input.mediaBuyIds).size !== input.mediaBuyIds.length) return false;
  return await withDurableReportingLedger(input.principal, input.accountId, true, () => {
    const ledger = ledgerFor(input.principal, input.accountId);
    // Conformance fixtures deliberately use virtual clocks and injected rows.
    // They cannot supply the live private canary's source evidence.
    if (ledger.virtualNow || ledger.integrityRecords) return false;
    const stored = ledger.configs.get(generationKey({ delivery_config_id: input.sourceConfigId, delivery_config_version: input.sourceConfigVersion }));
    if (!stored || !stored.config.active || stored.config.delivery_config_version !== input.sourceConfigVersion
      || stored.config.offering_id !== 'analytics-daily-managed'
      || stored.config.schedule.period_duration !== 'P1D' || stored.config.schedule.alignment !== 'utc'
      || stored.config.required_finality !== 'official' || !('media_buy_ids' in stored.config.scope)
      || canonicalize([...stored.config.scope.media_buy_ids].sort()) !== canonicalize([...input.mediaBuyIds].sort())) return false;
    const record = recordsFor(input.principal, input.accountId, [stored], now).find(item => (
      item.obligation.period.start === input.period.start && item.obligation.period.end === input.period.end
    ));
    if (!record || record.obligation.coverage?.status !== 'full'
      || canonicalize([...record.obligation.media_buy_ids].sort()) !== canonicalize([...input.mediaBuyIds].sort())) return false;
    // This offering publishes one snapshot; preserve its first committed bytes
    // on another read or a process restart instead of rebinding its revision ID.
    if (ledger.publishedRevisions.has(record.obligation.reporting_obligation_id)) return true;
    const rows = [{ period_start: input.period.start, period_end: input.period.end, impressions: input.impressions }];
    const revision = commitRevisionContent(ledger, withTrainingFinality({
      ...zeroRowRevision(record.obligation, now),
      finality: stored.config.required_finality,
      row_count: rows.length,
      control_totals: [{ name: 'impressions', value: String(input.impressions), value_type: 'integer', unit: 'impressions' }],
    }), rows);
    ledger.publishedRevisions.set(record.obligation.reporting_obligation_id, revision);
    ledger.version += 1;
    return true;
  });
}

/**
 * Resolve immutable Core content by revision identity. Every retained Core
 * revision has committed authoritative rows, including explicit zero-row
 * revisions; Managed Delivery materialization is neither required nor used.
 */
export function getCoreRevisionContentForAccount(
  principal: string | undefined,
  accountId: string,
  reportingRevisionId: string,
): { revision: ReportingRevision; rows: Array<Record<string, unknown>>; bindingSha256: string } | undefined {
  const ledger = ledgers.get(callerScope(principal, accountId));
  const content = ledger?.revisionContents.get(reportingRevisionId);
  if (!content) return undefined;
  return {
    revision: withTrainingFinality(content.revision),
    rows: structuredClone(content.rows),
    bindingSha256: content.bindingSha256,
  };
}

/**
 * Read-only ownership probe for an omitted-account exact revision request.
 *
 * This must stay separate from `withDurableReportingLedger`: that helper is
 * intentionally transactional and locks a ledger so it can persist a cursor
 * snapshot. Searching every accessible account through it would lock and
 * rewrite unrelated ledgers. The probe performs one ordinary SELECT (or one
 * in-memory map read), deserializes only the queried ledger, and never writes
 * a cache, ledger, account binding, or database row.
 */
export async function hasCoreRevisionContentForAccountDurably(
  principal: string | undefined,
  accountId: string,
  reportingRevisionId: string,
): Promise<boolean> {
  recordReportingRevisionReadForTesting('existence_probe', accountId);
  if (!isDatabaseInitialized()) {
    return getCoreRevisionContentForAccount(principal, accountId, reportingRevisionId) !== undefined;
  }
  const principalScope = principal && principal.length > 0 ? principal : 'anonymous';
  const { rows } = await getPool().query<{ ledger: SerializedReportingLedger | string }>(
    `SELECT ledger
       FROM training_reporting_ledgers
      WHERE principal_scope = $1 AND account_id = $2`,
    [principalScope, accountId],
  );
  const stored = rows[0]?.ledger;
  if (!stored) return false;
  const ledger = deserializeLedger(
    typeof stored === 'string' ? JSON.parse(stored) as SerializedReportingLedger : stored,
  );
  return ledger.revisionContents.has(reportingRevisionId);
}

/** Hydrate the durable ledger before resolving an exact revision read. */
export async function getCoreRevisionContentForAccountDurably(
  principal: string | undefined,
  accountId: string,
  reportingRevisionId: string,
  account?: AccountRef,
  accountState?: Record<string, unknown>,
): Promise<{ revision: ReportingRevision; rows: Array<Record<string, unknown>>; bindingSha256: string } | undefined> {
  return await withDurableReportingLedger(
    principal,
    accountId,
    false,
    () => getCoreRevisionContentForAccount(principal, accountId, reportingRevisionId),
    account,
    accountState,
  );
}

/**
 * Return a frozen, cursor-walkable page of an exact Core revision. Cursors
 * are transactionally persisted with the ledger and bound to caller/account,
 * revision ID, committed digest, and next row ordinal, so cache loss or
 * concurrent mutations cannot change metadata or row order during a walk.
 */
export async function getCoreRevisionContentPageForAccountDurably(
  principal: string | undefined,
  accountId: string,
  reportingRevisionId: string,
  pagination: { max_results?: number; cursor?: string } | undefined,
  account?: AccountRef,
  accountState?: Record<string, unknown>,
  representation: ReportingStatusRepresentation = 'source-latest',
): Promise<{
  revision: ReportingRevision;
  rows: Array<Record<string, unknown>>;
  bindingSha256: string;
  accountId: string;
  ledgerSnapshotId: string;
  ledgerAsOf: string;
  selection?: Record<string, unknown>;
  resolvedDeliveryConfigGenerations?: Array<Record<string, unknown>>;
  coverageWalkExpiresAt?: string;
  pagination: { has_more: boolean; cursor?: string; total_count: number };
} | undefined> {
  recordReportingRevisionReadForTesting('persisting_page_read', accountId);
  return await withDurableReportingLedger(principal, accountId, true, () => {
    const ledger = ledgerFor(principal, accountId);
    const initial = getCoreRevisionContentForAccount(principal, accountId, reportingRevisionId);
    const initialScope = initial && stableId('reporting-exact-read', [
      callerScope(principal, accountId), reportingRevisionId, initial.bindingSha256,
      ...(representation === 'source-latest' ? ['source-latest'] : []),
    ]);
    const snapshot = snapshotFromCursor(ledger, pagination?.cursor, initialScope ?? 'unavailable');
    if (snapshot === null) return undefined;
    const initialRevision = initial && withTrainingFinality(initial.revision);
    const initialProjection = representation === 'source-latest' && initialRevision
      ? sourceRevisionProjection(initialRevision)
      : undefined;
    const initialGenerations = representation === 'source-latest' && initial
      ? sourceRevisionGenerations(ledger, initial.revision)
      : undefined;
    const nowMs = snapshot?.nowMs ?? (ledger.virtualNow ? parseInstant(ledger.virtualNow) : Date.now());
    const ledgerAsOf = snapshot?.common.ledger_as_of as string | undefined ?? iso(nowMs);
    const ledgerSnapshotId = snapshot?.common.ledger_snapshot_id as string | undefined
      ?? stableId('reporting-ledger', [callerScope(principal, accountId), ledgerAsOf, String(ledger.version)]);
    const selection = snapshot?.common.selection as Record<string, unknown> | undefined
      ?? { reporting_revision_id: reportingRevisionId };
    const resolvedDeliveryConfigGenerations = snapshot?.common.resolved_delivery_config_generations as Array<Record<string, unknown>> | undefined
      ?? initialGenerations;
    const coverageWalkExpiresAt = snapshot?.common.coverage_walk_expires_at as string | undefined
      ?? iso(nowMs + PAGE_CURSOR_TTL_MS);
    const revision = snapshot
      ? snapshot.common.reporting_revision as ReportingRevision
      : representation === 'source-latest'
        ? initialProjection?.value as unknown as ReportingRevision | undefined
        : initialRevision;
    const bindingSha256 = snapshot?.exactBindingSha256 ?? initial?.bindingSha256;
    const allRows = snapshot?.exactRows ?? initial?.rows;
    if (!revision || !bindingSha256 || !allRows) return undefined;
    if (representation === 'source-latest') {
      if (!resolvedDeliveryConfigGenerations || !initialProjection) return undefined;
      rememberSourceCoverageBinding(ledger, ledgerSnapshotId, ledgerAsOf, {
        selection,
        resolved_delivery_config_generations: resolvedDeliveryConfigGenerations,
        coverage_owner: initialProjection.owner,
        evaluated_at: initialProjection.evaluatedAt,
        coverage: initialProjection.coverage,
      });
    }
    const scope = stableId('reporting-exact-read', [
      callerScope(principal, accountId), reportingRevisionId, bindingSha256,
      ...(representation === 'source-latest' ? ['source-latest'] : []),
    ]);
    if (snapshot && (snapshot.scope !== scope || snapshot.exactRevisionId !== reportingRevisionId)) return undefined;
    const offset = snapshot?.offset ?? 0;
    const totalCount = allRows.length;
    const limit = Math.max(1, Math.min(100, pagination?.max_results ?? 100));
    const rows = allRows.slice(offset, offset + limit);
    const hasMore = offset + rows.length < totalCount;
    const common = {
      reporting_revision: structuredClone(revision),
      ...(representation === 'source-latest' && {
        ledger_snapshot_id: ledgerSnapshotId,
        ledger_as_of: ledgerAsOf,
        selection: structuredClone(selection),
        resolved_delivery_config_generations: structuredClone(resolvedDeliveryConfigGenerations),
        coverage_walk_expires_at: coverageWalkExpiresAt,
      }),
    };
    return {
      revision: structuredClone(revision),
      rows: structuredClone(rows),
      bindingSha256,
      accountId,
      ledgerSnapshotId,
      ledgerAsOf,
      ...(representation === 'source-latest' && {
        selection: structuredClone(selection),
        resolvedDeliveryConfigGenerations: structuredClone(resolvedDeliveryConfigGenerations),
        coverageWalkExpiresAt,
      }),
      pagination: {
        has_more: hasMore,
        ...(hasMore && { cursor: cursorFor(ledger, {
          scope,
          nowMs,
          resources: [],
          common,
          exactRows: allRows,
          exactRevisionId: reportingRevisionId,
          exactBindingSha256: bindingSha256,
        }, offset + rows.length, snapshot?.snapshotId) }),
        total_count: totalCount,
      },
    };
  }, account, accountState);
}

/** Enable deterministic assertions about exact-read probe/write boundaries. */
export function beginReportingRevisionReadTraceForTesting(): void {
  reportingRevisionReadTraceStorageForTesting = [];
}

/** Return the trace without disabling it, so page-two assertions can append. */
export function reportingRevisionReadTraceForTesting(): Array<{
  kind: 'existence_probe' | 'persisting_page_read';
  accountId: string;
}> {
  return structuredClone(reportingRevisionReadTraceStorageForTesting ?? []);
}

/** Seed a deliberately corrupt duplicate only for nondisclosure regression tests. */
export function duplicateCoreRevisionContentForTesting(
  principal: string | undefined,
  sourceAccountId: string,
  targetAccountId: string,
  reportingRevisionId: string,
): void {
  const source = getCoreRevisionContentForAccount(principal, sourceAccountId, reportingRevisionId);
  if (!source) throw new Error('Cannot duplicate an absent reporting revision.');
  const target = ledgerFor(principal, targetAccountId);
  target.revisionContents.set(reportingRevisionId, {
    revision: structuredClone(source.revision),
    rows: structuredClone(source.rows),
    bindingSha256: source.bindingSha256,
  });
}

/** Secret-free account projection for sync_accounts and list_accounts. */
export function reportingConfigurationStatesForAccount(
  principal: string | undefined,
  accountId: string,
): Array<Record<string, unknown>> {
  const ledger = ledgers.get(callerScope(principal, accountId));
  if (!ledger) return [];
  const evaluatedAt = new Date().toISOString();
  return [...ledger.configs.values()].map(stored => configurationState(stored, evaluatedAt, ledger));
}

/** Resolve a dry-run echo without creating a ledger or materializing obligations. */
export function projectedReportingConfigurationStates(
  configurations: unknown[],
  evaluatedAt: string,
  candidates: ReportingMediaBuyCandidate[] = [],
): Array<Record<string, unknown>> {
  validateReportingConfigurations(configurations);
  const coverageLedger = { mediaBuyCandidates: candidateStateMap(candidates) };
  return configurations.map(raw => {
    const config = canonicalCoreConfig(raw);
    return configurationState({
      config,
      activatedAt: evaluatedAt,
      activeWindows: config.active ? [{ start: evaluatedAt }] : [],
    }, evaluatedAt, coverageLedger);
  });
}

function configurationState(
  stored: StoredConfig,
  evaluatedAt: string,
  ledger: Pick<ReportingLedger, 'mediaBuyCandidates'>,
): Record<string, unknown> {
  const { config, activatedAt, deactivatedAt } = stored;
  const evaluatedAtMs = parseInstant(evaluatedAt);
  const activeWindow = activeWindowAt(stored, evaluatedAtMs);
  if (activeWindow) {
    const coverage = currentCoverage(ledger, config, evaluatedAt);
    if (config.coverage_requirement === 'full' && coverage.status !== 'full') {
      return {
        configuration: structuredClone(config),
        state: 'action_required',
        validated_at: evaluatedAt,
        activated_at: activeWindow.start,
        current_coverage: coverage,
        issues: [{
          issue_id: stableId('reporting-config-issue', [config.delivery_config_id, String(config.delivery_config_version), 'coverage-incomplete']),
          code: 'REPORTING_COVERAGE_INCOMPLETE',
          severity: 'action_required',
          responsible_party: 'seller',
          recommended_action: 'change_reporting_scope',
          delivery_config_id: config.delivery_config_id,
          delivery_config_version: config.delivery_config_version,
          feed_purpose: config.feed_purpose,
          ...(coverage.media_buy_ids.length > 0 && { media_buy_ids: coverage.media_buy_ids }),
          ...(coverage.unsupported_package_ids.length > 0 && { package_ids: coverage.unsupported_package_ids }),
        }],
      };
    }
    return {
      configuration: structuredClone(config),
      state: 'ready',
      validated_at: evaluatedAt,
      activated_at: activeWindow.start,
      current_coverage: coverage,
    };
  }
  const stoppedAt = [...stored.activeWindows]
    .reverse()
    .find(window => window.end !== undefined && parseInstant(window.end) <= evaluatedAtMs)?.end
    ?? deactivatedAt
    ?? activatedAt;
  return {
    configuration: structuredClone(config),
    state: 'inactive',
    deactivated_at: stoppedAt,
    publication_stopped_at: iso(floorHour(parseInstant(stoppedAt) + HOUR_MS - 1)),
  };
}

export const TRAINING_REPORTING_CORE_OFFERING = {
  offering_id: 'pacing-hourly-core',
  feed_purpose: 'pacing' as const,
  report_definition_id: 'training_delivery_summary_v1',
  report_definition_uri: TRAINING_DEFINITION_URI,
  report_definition_sha256: TRAINING_DEFINITION_SHA256,
  reporting_profile: {
    id: 'training_delivery_summary_v1',
    version: '1.0',
    schema_uri: TRAINING_SCHEMA_URI,
    schema_sha256: TRAINING_SCHEMA_SHA256,
    schema_dialect: 'https://json-schema.org/draft/2020-12/schema' as const,
    schema_ref_policy: 'local_fragment_only' as const,
    grain: 'one aggregate delivery summary per reporting period',
    primary_keys: ['period_start'] as [string],
  },
  schedule: { period_duration: 'PT1H', alignment: 'utc' as const, delivery_sla: 'PT1H' },
  supported_finality: ['snapshot'] as ['snapshot'],
  reconciliation_mode: 'delivery_only' as const,
};

export const TRAINING_REPORTING_MANAGED_OFFERING = {
  ...TRAINING_REPORTING_CORE_OFFERING,
  offering_id: 'analytics-daily-managed',
  feed_purpose: 'analytics' as const,
  schedule: { period_duration: 'P1D', alignment: 'utc' as const, delivery_sla: 'PT4H' },
  supported_finality: ['official'] as ['official'],
  method: {
    pattern: 'dataset_share' as const,
    transport: 'training_dataset',
    orchestration: 'producer_managed' as const,
    destination_modes: ['provision'] as ['provision'],
    provider: { domain: 'test-agent.adcontextprotocol.org' },
    access_mode: 'read_only',
  },
};

/** A real source-calendar offering used to exercise IANA civil-day generation. */
export const TRAINING_REPORTING_SOURCE_CALENDAR_OFFERING = {
  ...TRAINING_REPORTING_MANAGED_OFFERING,
  offering_id: 'analytics-daily-source-calendar-managed',
  schedule: {
    period_duration: 'P1D' as const,
    alignment: 'source_timezone' as const,
    period_timezone: 'America/New_York',
    delivery_sla: 'PT4H' as const,
  },
};

/**
 * API-delivered (Core) daily analytics on the account's own calendar day.
 * Advertised on the 3.3 wire for principal-level reporting subscriptions,
 * whose coverage follows account timezone changes; account-level
 * reporting_delivery_configs do not select it.
 */
export const TRAINING_REPORTING_ACCOUNT_TIMEZONE_OFFERING = {
  ...TRAINING_REPORTING_CORE_OFFERING,
  offering_id: 'analytics-daily-account-tz',
  feed_purpose: 'analytics' as const,
  schedule: { period_duration: 'P1D', alignment: 'account_timezone' as const, delivery_sla: 'PT4H' },
  supported_finality: ['official'] as ['official'],
};

export const TRAINING_REPORTING_RECONCILED_OFFERING = {
  ...TRAINING_REPORTING_MANAGED_OFFERING,
  offering_id: 'billing-daily-reconciled',
  feed_purpose: 'billing' as const,
  reconciliation_mode: 'consumer_receipt' as const,
  reporting_profile: {
    ...TRAINING_REPORTING_CORE_OFFERING.reporting_profile,
    canonicalization_id: 'billing-rows-v1',
    canonicalization_contract_version: '1.0' as const,
    canonicalization_media_type: 'application/vnd.adcp.reporting-canonicalization+json' as const,
    canonicalization_uri: 'https://test-agent.adcontextprotocol.org/reporting/canonicalization/billing-rows-v1.json',
    canonicalization_sha256: TRAINING_CANONICALIZATION_SHA256,
  },
};

export const TRAINING_REPORTING_CORE_CONFIGURATION: CoreConfig = {
  delivery_config_id: 'training-pacing-core',
  delivery_config_version: 1,
  offering_id: TRAINING_REPORTING_CORE_OFFERING.offering_id,
  active: true,
  feed_purpose: 'pacing',
  report_definition_id: TRAINING_REPORTING_CORE_OFFERING.report_definition_id,
  reporting_profile: TRAINING_REPORTING_CORE_OFFERING.reporting_profile.id,
  scope: { all_media_buys: true },
  coverage_requirement: 'full',
  required_finality: 'snapshot',
  reconciliation_mode: 'delivery_only',
  schedule: { period_duration: 'PT1H', alignment: 'utc', delivery_sla: 'PT1H' },
};
