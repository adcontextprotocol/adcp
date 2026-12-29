import type { PoolClient } from 'pg';
import type { ComplianceRunProvenance } from '../compliance/run-provenance.js';
import type { NotGradedReason } from '../compliance/auth-refusal.js';
import type { V4ReadinessReport } from '../compliance/v4-readiness.js';
import { isAuthoritativeComplianceRun, type RunCompleteness } from '../compliance/run-publication.js';
import { query, getClient, getClientWithDeadline, withDatabaseDeadline } from './client.js';
import { agentIdentityContainment } from './agent-identity-match.js';
import { registryAgentUrlKeySpellings } from './registry-agent-url-key.js';
import { decrypt as decryptToken } from './encryption.js';
import { logger as baseLogger } from '../logger.js';
import { CatalogEventsDatabase } from './catalog-events-db.js';
import { ComplianceRefreshLeaseLostError } from './compliance-refresh-requests-db.js';
import { AgentQualityEvaluationLeaseLostError } from './agent-quality-evaluation-db.js';
import type { VerificationProfileRoleAssessmentInput } from '../services/verification-profile-assessment.js';
import { isComplianceRefreshAccessFailure, type ComplianceRefreshWriteGuard } from '../services/compliance-refresh-authorization.js';

const logger = baseLogger.child({ module: 'compliance-db' });
const catalogEventsDb = new CatalogEventsDatabase();
const OPERATIONAL_DIAGNOSTIC_DEADLINE_MS = 2_000;
/** How long a heartbeat waits before retrying an agent whose full suite is already running elsewhere. */
const CONTENTION_RETRY_MINUTES = 5;
const CONTENTION_SKIP_REASON: HeartbeatSkipReason = 'execution_fence_busy';
/**
 * True when an owner requeued the agent after the current heartbeat attempt's
 * suite started. That attempt cannot have seen whatever the owner changed.
 */
const REQUEUED_DURING_HEARTBEAT_ATTEMPT_SQL = 'COALESCE(requeued_at > heartbeat_started_at, FALSE)';

// =====================================================
// TYPES
// =====================================================

export type LifecycleStage = 'development' | 'testing' | 'production' | 'deprecated';
export type ComplianceStatus = 'passing' | 'degraded' | 'failing' | 'unknown';
export type OverallRunStatus = 'passing' | 'failing' | 'partial';
export type TriggeredBy = 'heartbeat' | 'manual' | 'webhook' | 'owner_test';
export type TrackStatus = 'pass' | 'fail' | 'partial' | 'skip' | 'silent';
/**
 * Why a heartbeat attempt ended without publishing an authoritative verdict.
 * Stored in agent_registry_metadata.last_heartbeat_skip_reason (unconstrained
 * TEXT, so this union is the only guard on new values).
 */
export type HeartbeatSkipReason =
  | 'execution_fence_busy'
  | 'execution_fence_lost'
  | 'target_unconfirmed'
  | 'target_superseded'
  | 'audit_only'
  | 'needs_credentials'
  | 'pre_target_error'
  | 'agent_error'
  | 'worker_died';

/**
 * Auth shape resolved from an agent_context for outbound compliance/test
 * requests. Matches the SDK's `TestOptions.auth` union in `@adcp/sdk/testing`.
 * Resolvers return `ResolvedOwnerAuth | undefined`; `undefined` is not part
 * of the domain type so post-null-check call sites don't carry the
 * possibility forward.
 */
export type ResolvedOwnerAuth =
  | { type: 'bearer'; token: string }
  | { type: 'basic'; username: string; password: string }
  | {
      type: 'oauth';
      tokens: { access_token: string; refresh_token: string; expires_at?: string; issuer?: string };
      client?: { client_id: string; client_secret?: string; issuer?: string };
    }
  | {
      /**
       * OAuth 2.0 client credentials (RFC 6749 §4.4). The SDK exchanges at
       * `credentials.token_endpoint` before every call and refreshes on 401.
       * `credentials.client_secret` may be a `$ENV:ADCP_OAUTH_<NAME>`
       * reference — the SDK resolves at exchange time.
       */
      type: 'oauth_client_credentials';
      credentials: {
        token_endpoint: string;
        client_id: string;
        client_secret: string;
        scope?: string;
        resource?: string | string[];
        audience?: string;
        auth_method?: 'basic' | 'body';
      };
    };

/**
 * Decode an HTTP Basic Authorization credential (base64(`username:password`))
 * into a typed shape. Returns null when the payload is not valid RFC 7617
 * form: missing the colon separator or carrying an empty user-id. Empty
 * passwords are valid Basic credentials.
 */
export function decodeBasicCredentials(
  token: string,
): { type: 'basic'; username: string; password: string } | null {
  const decoded = Buffer.from(token, 'base64').toString();
  const colonIndex = decoded.indexOf(':');
  if (colonIndex < 0) return null;
  const username = decoded.slice(0, colonIndex);
  const password = decoded.slice(colonIndex + 1);
  if (!username) return null;
  return {
    type: 'basic',
    username,
    password,
  };
}

export interface AgentRegistryMetadata {
  agent_url: string;
  lifecycle_stage: LifecycleStage;
  compliance_opt_out: boolean;
  badge_requalification_required: boolean;
  badge_requalification_generation: string;
  monitoring_paused: boolean;
  check_interval_hours: number;
  compliance_inconclusive_streak: number;
  monitoring_paused_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * A single advisory notice emitted by the compliance runner. Defined in
 * static/compliance/source/universal/runner-output-contract.yaml.
 *
 * Forward-compat: receivers MUST treat unknown `code` and `severity` values as
 * well-formed and surface them verbatim — do not validate or filter these fields.
 */
export interface NoticeEntry {
  [key: string]: unknown;
  severity: string;
  code: string;
  message: string;
  effective_version?: string | null;
  capability_path?: string | null;
  capability_pointer?: string | null;
  docs_url?: string | null;
  storyboard_ids?: string[] | null;
  /** Legacy runner field retained for previously persisted notices. */
  reference_url?: string | null;
}

export interface ComplianceRun {
  id: string;
  agent_url: string;
  requested_compliance_target: string | null;
  adcp_version: string | null;
  runner_capability_version: string | null;
  lifecycle_stage: LifecycleStage;
  overall_status: OverallRunStatus;
  headline: string | null;
  total_duration_ms: number | null;
  tested_at: Date;
  tracks_json: TrackSummaryEntry[];
  tracks_passed: number;
  tracks_failed: number;
  tracks_skipped: number;
  tracks_partial: number;
  agent_profile_json: any;
  observations_json: any;
  triggered_by: TriggeredBy;
  triggered_org_id: string | null;
  dry_run: boolean;
  completeness: RunCompleteness;
  is_authoritative: boolean;
  storyboard_statuses_json: StoryboardStatusEntry[] | null;
  provenance_json: ComplianceRunProvenance | null;
  notices_json: NoticeEntry[] | null;
  /** Advisory AdCP 4.0 readiness report; NULL for runs ingested before adcp#8332. */
  v4_readiness_json: V4ReadinessReport | null;
}

export interface TrackSummaryEntry {
  track: string;
  status: TrackStatus;
  scenario_count: number;
  passed_count: number;
  duration_ms: number;
  /**
   * A step in this track was not exercised for a setup reason (fixture,
   * controller, contract). Runner-owned gaps are excluded; see
   * has_runner_gap_skip.
   */
  has_coverage_gap_skip?: boolean;
  /**
   * A step in this track was not exercised because the hosted runner did not
   * offer what it needs, e.g. a webhook receiver or a test-kit contract
   * (adcp#9357). Not the seller's gap; absent when there is none.
   */
  has_runner_gap_skip?: boolean;
  /** Skipped steps per skip reason; absent when nothing was skipped. */
  skipped_by_reason?: Record<string, number>;
}

export interface AgentComplianceStatus {
  agent_url: string;
  requested_compliance_target: string | null;
  adcp_version: string | null;
  status: ComplianceStatus;
  lifecycle_stage: LifecycleStage;
  last_checked_at: Date | null;
  last_passed_at: Date | null;
  last_failed_at: Date | null;
  streak_days: number;
  streak_started_at: Date | null;
  tracks_summary_json: Record<string, string> | null;
  headline: string | null;
  previous_status: string | null;
  status_changed_at: Date | null;
  updated_at: Date;
  /** id of the most recent non-dry-run row in agent_compliance_runs */
  last_run_id: string | null;
  /** triggered_by of the most recent non-dry-run in agent_compliance_runs */
  last_triggered_by: TriggeredBy | null;
  /** Organization that authorized the run providing the current verdict. */
  last_run_org_id?: string | null;
  /** tracks_json from the most recent non-dry-run, used for current-run UI details */
  track_details_json?: TrackSummaryEntry[] | null;
  provenance_json?: ComplianceRunProvenance | null;
}

export interface ComplianceStatusWithStoryboardCounts {
  status: AgentComplianceStatus;
  storyboardCounts: { passing: number; total: number };
}

export type StoryboardStatus = 'passing' | 'failing' | 'partial' | 'untested';
const VALID_STORYBOARD_STATUSES = new Set<StoryboardStatus>(['passing', 'failing', 'partial', 'untested']);

// Badge roles map to AdCP protocols (enums/adcp-protocol.json via adcp-taxonomy).
// Re-exported here as BadgeRole to avoid circular imports.
export type BadgeRole = 'media-buy' | 'creative' | 'signals' | 'governance' | 'brand' | 'sponsored-intelligence';
export type BadgeStatus = 'active' | 'degraded' | 'revoked';

export interface AgentVerificationBadge {
  agent_url: string;
  role: BadgeRole;
  // AdCP release this badge was earned against (MAJOR.MINOR, e.g. '3.0',
  // '3.1'). Part of the composite PK alongside agent_url and role — an
  // agent can hold parallel badges per release. See migration 457.
  adcp_version: string;
  verified_at: Date;
  // Full semver ('3.0.0') for support/audit. Informational; the load-bearing
  // field for badge identity is adcp_version.
  verified_protocol_version: string | null;
  verified_specialisms: string[];
  // Verification axes earned: ['spec'] (storyboards pass), ['spec', 'live']
  // (also observed via canonical campaigns), etc. See VERIFICATION_MODES in
  // services/badge-svg.ts. Stored as TEXT[] in agent_verification_badges.
  verification_modes: string[];
  verification_token: string | null;
  token_expires_at: Date | null;
  membership_org_id: string | null;
  status: BadgeStatus;
  revoked_at: Date | null;
  revocation_reason: string | null;
  created_at: Date;
  updated_at: Date;
  grading_profile: 'legacy' | 'spec';
  grading_policy_version: string | null;
  grading_source_run_id: string | null;
  grading_assessment_id: string | null;
  grading_profile_revision: string;
  degraded_at: Date | null;
  /**
   * Last renewal by a passing run that could award the badge (issue, renew,
   * restore, or a passing grading projection). The heartbeat's stale-badge
   * sweep degrades a badge 30 days after it. See migration 648.
   */
  renewed_at: Date;
  /** Strict Spec failure episode start; null when no active Spec failure exists. */
  first_failing_spec_at?: Date | null;
}

/**
 * Default AdCP version Stage 1 hardcodes everywhere an adcp_version is
 * needed. Replaced by per-call version targeting in Stage 2 once the
 * heartbeat fans out per supported AdCP release.
 */
export const DEFAULT_BADGE_ADCP_VERSION = '3.0';

export interface StoryboardStatusEntry {
  storyboard_id: string;
  requested_compliance_target?: string | null;
  adcp_version?: string | null;
  status: StoryboardStatus;
  steps_passed: number;
  steps_total: number;
  failure_count?: number;
  skipped_count?: number;
  first_failed_step_id?: string | null;
  first_failed_step_title?: string | null;
  first_failed_step_task?: string | null;
  first_failure_message?: string | null;
  first_failure_validations_jsonb?: unknown;
  /** First few cascaded prerequisite skips with runner reason/detail (adcp#7798). */
  skipped_steps?: StoryboardSkippedStep[] | null;
  /**
   * Why a storyboard failed when no counted step did (adcp#8576). Captured
   * from the runner's synthetic `<storyboard_id>/storyboard` scenario.
   * Owner-scoped in API responses.
   */
  verdict_explanation?: StoryboardVerdictExplanation | null;
}

/**
 * The runner's explanation of a storyboard-level verdict (`@adcp/sdk`
 * `verdict_reason` / `verdict_detail` / `verdict_contributing`). `detail` and
 * contributor `message` are redacted, length-capped runner text that can echo
 * agent-supplied values, so they must be escaped when rendered.
 */
export interface StoryboardVerdictExplanation {
  /** Runner code, e.g. controller_prerequisite_unmet, assertion_failed, runner_error. */
  reason: string;
  detail: string | null;
  contributing: StoryboardVerdictContributor[];
}

export interface StoryboardVerdictContributor {
  kind: string | null;
  id: string | null;
  reason: string | null;
  status: string | null;
  phase_id: string | null;
  pass_index: number | null;
  skip_reason: string | null;
  requirement: string | null;
  message: string | null;
}

/**
 * One cascaded prerequisite skip inside a storyboard. `detail` is redacted,
 * length-capped runner/agent text; `blocked_by_*` names the nearest earlier
 * step in the same storyboard that did not pass (the likely prerequisite).
 */
export interface StoryboardSkippedStep {
  step_id: string | null;
  title: string | null;
  task: string | null;
  reason: string | null;
  detail: string | null;
  blocked_by_step_id: string | null;
  blocked_by_step_title: string | null;
  blocked_by_reason: string | null;
}

/**
 * Per-step wire capture for a failing compliance step. Persisted into
 * `agent_compliance_step_diagnostics` so sellers can diff the runner's
 * actual request/response against their own probe without re-running the
 * storyboard themselves. adcp#4738.
 *
 * All fields except the identifying tuple are optional because the SDK
 * does not guarantee every field on every transport (e.g. stdio MCP omits
 * `request_url`, error-path responses have no body). Persist what's there;
 * leave the rest null.
 */
export interface StepDiagnosticEntry {
  storyboard_id: string;
  phase_id: string;
  step_id: string;
  task: string;
  step_passed: boolean;
  duration_ms?: number;
  request_url?: string;
  request_jsonb?: unknown;
  response_status?: number;
  response_headers_jsonb?: Record<string, string>;
  response_jsonb?: unknown;
  extraction_path?: string;
  extraction_note?: string;
  error_text?: string;
  adcp_error_jsonb?: unknown;
  failed_validations_jsonb?: unknown;
  served_by_agent_url?: string;
}

export interface ComplianceStepDiagnosticRow extends StepDiagnosticEntry {
  id: number;
  run_id: string;
  agent_url: string;
  captured_at: Date;
}

export interface RecordComplianceRunInput {
  agent_url: string;
  requested_compliance_target?: string | null;
  adcp_version?: string | null;
  runner_capability_version?: string | null;
  lifecycle_stage: LifecycleStage;
  overall_status: OverallRunStatus;
  headline?: string;
  total_duration_ms?: number;
  tracks_json: TrackSummaryEntry[];
  tracks_passed: number;
  tracks_failed: number;
  tracks_skipped: number;
  tracks_partial: number;
  agent_profile_json?: any;
  observations_json?: any;
  triggered_by?: TriggeredBy;
  /**
   * WorkOS organization id of the org that triggered the run. Populated only
   * for triggered_by='owner_test'; heartbeat / manual / webhook leave it NULL.
   * Required for the per-org scoping of `agent_context_with_latest_test` so
   * two orgs that own the same agent (e.g. staging vs prod orgs of one
   * publisher) don't conflate their test history. See migration 490.
   */
  triggered_org_id?: string | null;
  dry_run?: boolean;
  completeness?: RunCompleteness;
  is_authoritative?: boolean;
  provenance_json?: ComplianceRunProvenance | null;
  /** Durable refresh operation that produced this run; makes lease recovery idempotent. */
  refresh_operation_id?: string | null;
  /** Lease token paired with refresh_operation_id for fenced persistence. */
  refresh_operation_lease_token?: string | null;
  /** Interactive Addie evaluation that produced this run; makes replay idempotent. */
  agent_quality_evaluation_id?: string | null;
  /** Lease token paired with agent_quality_evaluation_id for fenced persistence. */
  agent_quality_evaluation_lease_token?: string | null;
  storyboard_statuses?: StoryboardStatusEntry[];
  /**
   * When true, this run is authoritative for the agent's full storyboard
   * surface. Existing materialized storyboard verdict rows for the agent are
   * deleted before this run's rows are inserted, so removed/skipped storyboards
   * from older runs cannot keep contributing stale pass/fail state.
   *
   * Leave false for partial owner-triggered storyboard reruns; those
   * intentionally overlay one storyboard without discarding the rest.
   */
  replace_storyboard_statuses?: boolean;
  step_diagnostics?: StepDiagnosticEntry[];
  /**
   * Advisory notices emitted by the runner at run-summary level. Stored as
   * JSONB. Forward-compat: unknown codes/severities are preserved verbatim.
   * See NoticeEntry and runner-output-contract.yaml.
   */
  notices_json?: NoticeEntry[] | null;
  /**
   * Advisory AdCP 4.0 readiness report derived from this run
   * (universal/v4-compatibility.yaml). Never affects 3.x grading.
   */
  v4_readiness_json?: V4ReadinessReport | null;
  /**
   * Set when the run could not be graded at all, e.g. an anonymous run the
   * agent refused (see compliance/auth-refusal.ts). Honoured only on a
   * non-dry-run, non-authoritative run: the run stays audit evidence, and the
   * agent's public card is published as not graded (status 'unknown', the
   * run's headline), its materialized storyboard verdicts are cleared, and
   * its active badges are degraded, on every AdCP line: the same 48-hour
   * grace as a failing run, after which the stale badge sweep revokes them
   * unless a passing credentialed run restores them first. Failure
   * timestamps, streaks, and the heartbeat schedule are left to the caller.
   */
  not_graded_reason?: NotGradedReason | null;
  /**
   * Exact role/version grading evidence precomputed from this same full run.
   * Persisted in the run transaction so a selection can never reference a
   * comparison whose source run did not commit.
   */
  grading_profile_assessments?: VerificationProfileRoleAssessmentInput[];
}

interface BadgeGradingGuard {
  profile: 'legacy' | 'spec';
  revision: string;
  sourceRunId?: string | null;
  /** Capability-wide cleanup compares against the latest run for the agent, not one release line. */
  sourceRunScope?: 'release' | 'agent';
  assessmentId?: string | null;
  policyVersion?: string | null;
}

// =====================================================
// COMPLIANCE DATABASE
// =====================================================

export class ComplianceDatabase {
  constructor(private readonly beforeCanonicalWrite?: ComplianceRefreshWriteGuard) {}

  // ----- Registry Metadata -----

  async upsertRegistryMetadata(
    agentUrl: string,
    updates: { lifecycle_stage?: LifecycleStage },
  ): Promise<AgentRegistryMetadata> {
    const result = await query(
      `INSERT INTO agent_registry_metadata (agent_url, lifecycle_stage)
       VALUES ($1, COALESCE($2, 'production'))
       ON CONFLICT (agent_url) DO UPDATE SET
         lifecycle_stage = COALESCE($2, agent_registry_metadata.lifecycle_stage),
         updated_at = NOW()
       RETURNING *`,
      [
        agentUrl,
        updates.lifecycle_stage ?? null,
      ],
    );
    return result.rows[0];
  }

  async getRegistryMetadata(agentUrl: string): Promise<AgentRegistryMetadata | null> {
    const result = await query(
      `SELECT * FROM agent_registry_metadata WHERE agent_url = $1`,
      [agentUrl],
    );
    return result.rows[0] || null;
  }

  /**
   * Change compliance monitoring state and revoke any public badge state in
   * the same serialized transaction. Re-enabling keeps the requalification
   * gate closed; only a later full-suite badge fan-out may open it.
   */
  async setComplianceOptOut(
    agentUrl: string,
    optOut: boolean,
    actor = 'api:compliance-opt-out',
    emitPublicEvent = false,
  ): Promise<{
    metadata: AgentRegistryMetadata;
    revoked: Array<Pick<AgentVerificationBadge, 'role' | 'adcp_version'>>;
  }> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`verification-badge:${agentUrl}`],
      );

      const existingResult = await client.query(
        `SELECT compliance_opt_out, badge_requalification_required, badge_requalification_generation
         FROM agent_registry_metadata
         WHERE agent_url = $1
         FOR UPDATE`,
        [agentUrl],
      );
      const existing = existingResult.rows[0] as
        | {
            compliance_opt_out: boolean;
            badge_requalification_required: boolean;
            badge_requalification_generation: string;
          }
        | undefined;
      const requiresRequalification = optOut
        || existing?.compliance_opt_out === true
        || existing?.badge_requalification_required === true;

      const metadataResult = await client.query(
        `INSERT INTO agent_registry_metadata (
           agent_url, compliance_opt_out, badge_requalification_required,
           badge_requalification_generation
         ) VALUES ($1, $2, $3, 1)
         ON CONFLICT (agent_url) DO UPDATE SET
           compliance_opt_out = EXCLUDED.compliance_opt_out,
           badge_requalification_required = EXCLUDED.badge_requalification_required,
           badge_requalification_generation = agent_registry_metadata.badge_requalification_generation + 1,
           updated_at = NOW()
         RETURNING *`,
        [agentUrl, optOut, requiresRequalification],
      );

      let revoked: Array<Pick<AgentVerificationBadge, 'role' | 'adcp_version'>> = [];
      const revocationReason = optOut
        ? 'Compliance monitoring opted out'
        : 'Compliance monitoring re-enabled; fresh qualifying run required';
      if (optOut || existing?.compliance_opt_out || existing?.badge_requalification_required) {
        const revokedResult = await client.query(
          `UPDATE agent_verification_badges
           SET status = 'revoked', revoked_at = NOW(), revocation_reason = $2, updated_at = NOW()
           WHERE agent_url = $1 AND status IN ('active', 'degraded')
           RETURNING role, adcp_version`,
          [agentUrl, revocationReason],
        );
        revoked = revokedResult.rows as Array<Pick<AgentVerificationBadge, 'role' | 'adcp_version'>>;
      }

      let isCurrentlyPublic = false;
      if (emitPublicEvent && revoked.length > 0) {
        // Any spelling of this agent's registry identity counts, the same
        // way the notifier's `isAgentPublic` folds (#8321/#8322): the gate
        // asks "did an owner list THIS agent publicly", and an owner who
        // published it as `/mcp/` published the agent the folded key names.
        const visibilityResult = await client.query(
          `SELECT 1 FROM member_profiles mp
           CROSS JOIN LATERAL jsonb_array_elements(mp.agents) agent
           WHERE agent->>'url' = ANY($1::text[]) AND agent->>'visibility' = 'public'
           LIMIT 1`,
          [registryAgentUrlKeySpellings(agentUrl)],
        );
        isCurrentlyPublic = visibilityResult.rowCount === 1;
      }
      if (isCurrentlyPublic) {
        const generation = String(metadataResult.rows[0].badge_requalification_generation);
        await catalogEventsDb.writeEvents(
          revoked.map((badge) => ({
            event_type: 'agent.verification_lost',
            entity_type: 'agent',
            entity_id: agentUrl,
            payload: {
              agent_url: agentUrl,
              role: badge.role,
              adcp_version: badge.adcp_version,
              reason: revocationReason,
              badge_requalification_generation: generation,
            },
            actor,
          })),
          client,
        );
      }

      await client.query('COMMIT');
      return {
        metadata: metadataResult.rows[0] as AgentRegistryMetadata,
        revoked,
      };
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError) => {
        logger.warn({ err: rollbackError, agentUrl }, 'Badge opt-out rollback failed');
      });
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Start an epoch-bound full-suite requalification attempt. Clearing prior
   * provisional writes prevents a failed earlier attempt from leaking when a
   * later attempt opens the gate.
   */
  async prepareBadgeRequalification(agentUrl: string, expectedGeneration: string): Promise<string | null> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      await this.beforeCanonicalWrite?.(client, agentUrl);
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`verification-badge:${agentUrl}`],
      );
      const metadataResult = await client.query(
        `SELECT 1 FROM agent_registry_metadata
         WHERE agent_url = $1
           AND compliance_opt_out = FALSE
           AND badge_requalification_required = TRUE
           AND badge_requalification_generation = $2::bigint`,
        [agentUrl, expectedGeneration],
      );
      if (metadataResult.rowCount !== 1) {
        await client.query('COMMIT');
        return null;
      }
      const attemptResult = await client.query(
        `UPDATE agent_registry_metadata
         SET badge_requalification_generation = badge_requalification_generation + 1,
             updated_at = NOW()
         WHERE agent_url = $1
           AND badge_requalification_generation = $2::bigint
         RETURNING badge_requalification_generation::text AS generation`,
        [agentUrl, expectedGeneration],
      );
      const attemptGeneration = attemptResult.rows[0]?.generation as string | undefined;
      if (!attemptGeneration) {
        await client.query('COMMIT');
        return null;
      }
      await client.query(
        `UPDATE agent_verification_badges
         SET status = 'revoked', revoked_at = NOW(),
             revocation_reason = 'Superseded by fresh full-suite requalification',
             updated_at = NOW()
         WHERE agent_url = $1 AND status IN ('active', 'degraded')`,
        [agentUrl],
      );
      await client.query('COMMIT');
      return attemptGeneration;
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError) => {
        logger.warn({ err: rollbackError, agentUrl }, 'Badge requalification preparation rollback failed');
      });
      throw error;
    } finally {
      client.release();
    }
  }

  /** Open only the exact post-opt-out generation qualified by this run. */
  async completeBadgeRequalification(agentUrl: string, expectedGeneration: string): Promise<boolean> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      await this.beforeCanonicalWrite?.(client, agentUrl);
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`verification-badge:${agentUrl}`],
      );
      const result = await client.query(
        `UPDATE agent_registry_metadata
         SET badge_requalification_required = FALSE, updated_at = NOW()
         WHERE agent_url = $1
           AND compliance_opt_out = FALSE
           AND badge_requalification_required = TRUE
           AND badge_requalification_generation = $2::bigint
         RETURNING agent_url`,
        [agentUrl, expectedGeneration],
      );
      await client.query('COMMIT');
      return result.rowCount === 1;
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError) => {
        logger.warn({ err: rollbackError, agentUrl }, 'Badge requalification rollback failed');
      });
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Check if an agent has auth credentials saved in agent_contexts
   * by the owning organization.
   */
  async hasOwnerAuth(agentUrl: string): Promise<boolean> {
    // Both halves resolve the agent by its registry identity (#8322). The
    // callers are fed agent URLs straight out of `member_profiles.agents`
    // (see `getAgentsDueForCheck`), which may hold either spelling, so
    // binding one spelling to `ac.agent_url` would miss the owner's saved
    // credential for exactly the rows this change exists to reach. Every
    // spelling asked for folds to the same agent, and the join still pins
    // the credential and the profile to one organization.
    const spellings = registryAgentUrlKeySpellings(agentUrl);
    const ownerAgents = agentIdentityContainment('mp.agents', agentUrl, 2);
    const result = await query(
      `SELECT 1 FROM agent_contexts ac
       JOIN member_profiles mp ON mp.workos_organization_id = ac.organization_id
       WHERE ac.agent_url = ANY($1::text[])
         AND ${ownerAgents.sql}
         AND ac.auth_token_encrypted IS NOT NULL
       LIMIT 1`,
      [spellings, ...ownerAgents.params],
    );
    return result.rows.length > 0;
  }

  // ----- Compliance Runs -----

  /**
   * Record a compliance run and atomically update the materialized status.
   * Uses a transaction to ensure run and status are consistent.
   * Returns the status transition (previous -> current) for notification logic.
   */
  async recordComplianceRun(input: RecordComplianceRunInput): Promise<{
    run: ComplianceRun;
    statusTransition: { previous: ComplianceStatus; current: ComplianceStatus } | null;
    storyboardStatuses: StoryboardStatusEntry[];
    replayedExisting: boolean;
    /**
     * Active badges this run degraded because it was published as not
     * graded. A badge that was already degraded keeps its original
     * degraded_at and is not listed.
     */
    degradedBadges?: Array<Pick<AgentVerificationBadge, 'role' | 'adcp_version'>>;
  }> {
    const authoritative = isAuthoritativeComplianceRun(input);
    const publishesNotGraded = !authoritative && input.dry_run === false && Boolean(input.not_graded_reason);
    const fencedEvaluation = Boolean(input.agent_quality_evaluation_id || input.agent_quality_evaluation_lease_token);
    const client = await (fencedEvaluation ? getClientWithDeadline(5_000) : getClient());
    const assertEvaluationLease = async (): Promise<void> => {
      if (!fencedEvaluation) return;
      if (!input.agent_quality_evaluation_id || !input.agent_quality_evaluation_lease_token) {
        throw new AgentQualityEvaluationLeaseLostError();
      }
      // The row lock prevents recovery while this transaction publishes. Use
      // wall-clock time: NOW() predates any advisory/row-lock wait.
      const lease = await client.query(
        `SELECT 1
           FROM addie_agent_quality_evaluations
          WHERE id = $1
            AND status = 'running'
            AND lease_token = $2
            AND lease_expires_at > clock_timestamp()
          FOR UPDATE`,
        [input.agent_quality_evaluation_id, input.agent_quality_evaluation_lease_token],
      );
      if (lease.rowCount !== 1) throw new AgentQualityEvaluationLeaseLostError();
    };
    const commitRun = async (): Promise<void> => {
      // A slow publication must not commit after the lease expired while it
      // held the row lock. Recheck every commit path, including replay/audit.
      await assertEvaluationLease();
      await client.query('COMMIT');
    };

    try {
      await client.query('BEGIN');
      if (fencedEvaluation) {
        await client.query("SELECT set_config('statement_timeout', '5000ms', true)");
        await client.query("SELECT set_config('lock_timeout', '2000ms', true)");
        await client.query("SELECT set_config('idle_in_transaction_session_timeout', '5000ms', true)");
      }
      await this.beforeCanonicalWrite?.(client, input.agent_url);

      // Profile selection and authoritative evidence publication share this
      // lock. A selection can therefore only commit against the latest fully
      // committed run, never race a newer run into place behind its check.
      // A not-graded publication degrades badges, so it takes the lock too.
      if (authoritative || publishesNotGraded) {
        await client.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`verification-badge:${input.agent_url}`],
        );
      }

      if (input.refresh_operation_id || input.refresh_operation_lease_token) {
        if (!input.refresh_operation_id || !input.refresh_operation_lease_token) {
          throw new ComplianceRefreshLeaseLostError();
        }
        const lease = await client.query(
          `SELECT 1
             FROM agent_compliance_refresh_requests
            WHERE id = $1
              AND status = 'running'
              AND lease_token = $2
              AND lease_expires_at > NOW()`,
          [input.refresh_operation_id, input.refresh_operation_lease_token],
        );
        if (lease.rowCount !== 1) throw new ComplianceRefreshLeaseLostError();
      }

      await assertEvaluationLease();

      // 1. Insert the run
      const runResult = await client.query(
        `INSERT INTO agent_compliance_runs (
          agent_url, requested_compliance_target, adcp_version, lifecycle_stage, overall_status, headline,
          total_duration_ms, tracks_json, tracks_passed, tracks_failed,
          tracks_skipped, tracks_partial, agent_profile_json,
          observations_json, triggered_by, triggered_org_id, dry_run,
          notices_json, refresh_operation_id, agent_quality_evaluation_id,
          completeness, is_authoritative, storyboard_statuses_json, provenance_json,
          runner_capability_version, v4_readiness_json
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)
        ON CONFLICT DO NOTHING
        RETURNING *`,
        [
          input.agent_url,
          input.requested_compliance_target ?? null,
          input.adcp_version ?? null,
          input.lifecycle_stage,
          input.overall_status,
          input.headline ?? null,
          input.total_duration_ms ?? null,
          JSON.stringify(input.tracks_json),
          input.tracks_passed,
          input.tracks_failed,
          input.tracks_skipped,
          input.tracks_partial,
          input.agent_profile_json ? JSON.stringify(input.agent_profile_json) : null,
          input.observations_json ? JSON.stringify(input.observations_json) : null,
          input.triggered_by ?? 'heartbeat',
          input.triggered_org_id ?? null,
          input.dry_run ?? true,
          input.notices_json ? JSON.stringify(input.notices_json) : null,
          input.refresh_operation_id ?? null,
          input.agent_quality_evaluation_id ?? null,
          input.completeness ?? 'complete',
          authoritative,
          JSON.stringify(input.storyboard_statuses ?? []),
          input.provenance_json ? JSON.stringify(input.provenance_json) : null,
          input.runner_capability_version ?? null,
          input.v4_readiness_json ? JSON.stringify(input.v4_readiness_json) : null,
        ],
      );
      let run = runResult.rows[0] as ComplianceRun | undefined;
      if (!run && (input.refresh_operation_id || input.agent_quality_evaluation_id)) {
        const existingRun = await client.query<ComplianceRun>(
          `SELECT * FROM agent_compliance_runs
            WHERE ($1::uuid IS NOT NULL AND refresh_operation_id = $1)
               OR ($2::uuid IS NOT NULL AND agent_quality_evaluation_id = $2)`,
          [input.refresh_operation_id ?? null, input.agent_quality_evaluation_id ?? null],
        );
        run = existingRun.rows[0];
        if (!run) {
          throw new Error('Compliance operation conflict did not resolve to an existing compliance run');
        }
        const existingStatuses = await client.query<StoryboardStatusEntry>(
          `SELECT storyboard_id, requested_compliance_target, adcp_version, status,
                  steps_passed, steps_total, failure_count, skipped_count,
                  first_failed_step_id, first_failed_step_title,
                  first_failed_step_task, first_failure_message,
                  skipped_steps_jsonb AS skipped_steps,
                  verdict_explanation_jsonb AS verdict_explanation
             FROM agent_storyboard_status
            WHERE agent_url = $1 AND run_id = $2
            ORDER BY storyboard_id`,
          [input.agent_url, run.id],
        );
        await commitRun();
        return {
          run,
          statusTransition: null,
          storyboardStatuses: run.storyboard_statuses_json ?? existingStatuses.rows,
          replayedExisting: true,
        };
      }
      if (!run) throw new Error('Compliance run insert returned no row');

      // Persist per-step diagnostics (failing steps only).
      // SAVEPOINT-wrapped so a missing table (pre-migration 489) or a
      // payload that fails column-level constraints doesn't roll back the
      // compliance run itself. Diagnostics are an aid, not the verdict.
      if (input.step_diagnostics?.length) {
        await client.query('SAVEPOINT step_diag_insert');
        try {
          const diag = input.step_diagnostics;
          await client.query(
            `INSERT INTO agent_compliance_step_diagnostics (
              run_id, agent_url, storyboard_id, phase_id, step_id, task,
              step_passed, duration_ms,
              request_url, request_jsonb,
              response_status, response_headers_jsonb, response_jsonb,
              extraction_path, extraction_note,
              error_text, adcp_error_jsonb, failed_validations_jsonb,
              served_by_agent_url
            )
            SELECT
              $1, $2, sb_id, ph_id, st_id, tk,
              passed, dur,
              req_url, req_body::jsonb,
              resp_status, resp_headers::jsonb, resp_body::jsonb,
              ext_path, ext_note,
              err_text, adcp_err::jsonb, failed_v::jsonb,
              served_by
            FROM unnest(
              $3::text[], $4::text[], $5::text[], $6::text[],
              $7::bool[], $8::int[],
              $9::text[], $10::text[],
              $11::int[], $12::text[], $13::text[],
              $14::text[], $15::text[],
              $16::text[], $17::text[], $18::text[],
              $19::text[]
            ) AS t(
              sb_id, ph_id, st_id, tk,
              passed, dur,
              req_url, req_body,
              resp_status, resp_headers, resp_body,
              ext_path, ext_note,
              err_text, adcp_err, failed_v,
              served_by
            )`,
            [
              run.id,
              input.agent_url,
              diag.map(d => d.storyboard_id),
              diag.map(d => d.phase_id),
              diag.map(d => d.step_id),
              diag.map(d => d.task),
              diag.map(d => d.step_passed),
              diag.map(d => d.duration_ms ?? null),
              diag.map(d => d.request_url ?? null),
              diag.map(d => d.request_jsonb !== undefined ? JSON.stringify(d.request_jsonb) : null),
              diag.map(d => d.response_status ?? null),
              diag.map(d => d.response_headers_jsonb !== undefined ? JSON.stringify(d.response_headers_jsonb) : null),
              diag.map(d => d.response_jsonb !== undefined ? JSON.stringify(d.response_jsonb) : null),
              diag.map(d => d.extraction_path ?? null),
              diag.map(d => d.extraction_note ?? null),
              diag.map(d => d.error_text ?? null),
              diag.map(d => d.adcp_error_jsonb !== undefined ? JSON.stringify(d.adcp_error_jsonb) : null),
              diag.map(d => d.failed_validations_jsonb !== undefined ? JSON.stringify(d.failed_validations_jsonb) : null),
              diag.map(d => d.served_by_agent_url ?? null),
            ],
          );
          await client.query('RELEASE SAVEPOINT step_diag_insert');
        } catch (diagErr) {
          await client.query('ROLLBACK TO SAVEPOINT step_diag_insert');
          logger.warn(
            { err: diagErr, agentUrl: input.agent_url, count: input.step_diagnostics.length },
            'Step diagnostics insert failed (table may not exist yet)',
          );
        }
      }

      const storyboardStatuses = (input.storyboard_statuses ?? []).map(s => ({
        ...s,
        requested_compliance_target: s.requested_compliance_target ?? input.requested_compliance_target ?? null,
        adcp_version: s.adcp_version ?? input.adcp_version ?? null,
      }));

      // Publication invariant: audit evidence cannot change the public card,
      // storyboard materialization, scheduling, or transition notifications.
      // The one exception is a run that could not be graded at all: it
      // replaces the card with "not graded", so a stale verdict never stands
      // in for a run that could not test the agent.
      if (!authoritative) {
        const degradedBadges = publishesNotGraded
          ? await this.publishNotGraded(client, input)
          : undefined;
        await commitRun();
        return {
          run,
          statusTransition: null,
          storyboardStatuses,
          replayedExisting: false,
          ...(degradedBadges && { degradedBadges }),
        };
      }

      if (input.grading_profile_assessments?.length) {
        const assessments = input.grading_profile_assessments;
        await client.query(
          `INSERT INTO verification_profile_role_assessments (
             source_run_id, agent_url, role, adcp_version, grading_profile,
             status, selectable, policy_version, compliance_bundle_version,
             requested_compliance_target, lifecycle_stage, run_complete,
             evidence, source_tested_at
           )
           SELECT $1, $2, role, badge_version, profile, status, selectable,
                  policy, bundle_version, requested_target, lifecycle, complete,
                  evidence::jsonb, $3
           FROM unnest(
             $4::text[], $5::text[], $6::text[], $7::text[], $8::bool[],
             $9::text[], $10::text[], $11::text[], $12::text[], $13::bool[],
             $14::text[]
           ) AS a(
             role, badge_version, profile, status, selectable, policy,
             bundle_version, requested_target, lifecycle, complete, evidence
           )
           ON CONFLICT (source_run_id, role, adcp_version, grading_profile, policy_version)
           DO NOTHING`,
          [
            run.id,
            input.agent_url,
            run.tested_at,
            assessments.map(a => a.role),
            assessments.map(a => a.adcp_version),
            assessments.map(a => a.grading_profile),
            assessments.map(a => a.status),
            assessments.map(a => a.selectable),
            assessments.map(a => a.policy_version),
            assessments.map(a => a.compliance_bundle_version),
            assessments.map(a => a.requested_compliance_target),
            assessments.map(a => a.lifecycle_stage),
            assessments.map(a => a.run_complete),
            assessments.map(a => JSON.stringify(a.evidence)),
          ],
        );

        await client.query(
          `UPDATE agent_grading_profiles g
           SET spec_failure_since = COALESCE(g.spec_failure_since, NOW())
           FROM verification_profile_role_assessments a
           WHERE a.source_run_id = $1
             AND a.agent_url = g.agent_url
             AND a.role = g.role
             AND a.adcp_version = g.adcp_version
             AND g.selected_profile = 'spec'
             AND a.grading_profile = 'spec'
             AND a.status IN ('partial', 'failing')`,
          [run.id],
        );

        // A passing Strict Spec observation ends the failure episode even if
        // the owner is temporarily using Legacy. This prevents profile
        // toggling from resetting grace while allowing real remediation to.
        await client.query(
          `UPDATE agent_grading_profiles g
           SET spec_failure_since = NULL
           FROM verification_profile_role_assessments a
           WHERE a.source_run_id = $1
             AND a.agent_url = g.agent_url
             AND a.role = g.role
             AND a.adcp_version = g.adcp_version
             AND a.grading_profile = 'spec'
             AND a.status = 'passing'
             AND g.spec_failure_since IS NOT NULL`,
          [run.id],
        );
      }

      // 2. Compute new status
      const newStatus = this.computeStatus(input.overall_status);

      // 3. Build tracks summary map
      const tracksSummary: Record<string, string> = {};
      for (const t of input.tracks_json) {
        tracksSummary[t.track] = t.status;
      }

      // 4. Upsert the materialized status and capture transition.
      // Owner-initiated runs publish the verdict but leave the independent
      // heartbeat schedule and pending requeues untouched (#7680). Only a
      // heartbeat publish counts as a heartbeat success and ends its own
      // in-flight lock (#7693); an admin run between batches leaves both alone.
      const statusResult = await client.query(
        `WITH schedule_next AS (
          INSERT INTO agent_registry_metadata (
            agent_url, next_compliance_check_at,
            last_heartbeat_attempt_at, last_heartbeat_success_at
          )
          VALUES (
            $1, CASE WHEN $7 = 'owner_test' THEN NULL ELSE NOW() + INTERVAL '12 hours' END,
            CASE WHEN $7 = 'heartbeat' THEN NOW() END, CASE WHEN $7 = 'heartbeat' THEN NOW() END
          )
          ON CONFLICT (agent_url) DO UPDATE SET
            next_compliance_check_at = NOW() + make_interval(hours => agent_registry_metadata.check_interval_hours),
            compliance_inconclusive_streak = 0,
            requeued_at = NULL,
            compliance_lock_until = CASE WHEN $7 = 'heartbeat' THEN NULL
              ELSE agent_registry_metadata.compliance_lock_until END,
            last_heartbeat_attempt_at = CASE WHEN $7 = 'heartbeat' THEN NOW()
              ELSE agent_registry_metadata.last_heartbeat_attempt_at END,
            last_heartbeat_skip_reason = CASE WHEN $7 = 'heartbeat' THEN NULL
              ELSE agent_registry_metadata.last_heartbeat_skip_reason END,
            last_heartbeat_success_at = CASE WHEN $7 = 'heartbeat' THEN NOW()
              ELSE agent_registry_metadata.last_heartbeat_success_at END
          -- TriggeredBy constrains $7 at compile time. Adding a trigger opts it
          -- into cadence advancement unless this predicate and the INSERT
          -- CASE above are updated together.
          WHERE $7 != 'owner_test'
        )
        INSERT INTO agent_compliance_status (
          agent_url, status, last_checked_at,
          last_passed_at, last_failed_at,
          tracks_summary_json, headline, requested_compliance_target, adcp_version,
          previous_status, status_changed_at, updated_at
        ) VALUES (
          $1, $2, NOW(),
          CASE WHEN $2 = 'passing' THEN NOW() ELSE NULL END,
          CASE WHEN $2 IN ('failing', 'degraded') THEN NOW() ELSE NULL END,
          $3, $4, $5, $6,
          NULL, NOW(), NOW()
        )
        ON CONFLICT (agent_url) DO UPDATE SET
          previous_status = agent_compliance_status.status,
          status = $2,
          last_checked_at = NOW(),
          last_passed_at = CASE
            WHEN $2 = 'passing' THEN NOW()
            ELSE agent_compliance_status.last_passed_at
          END,
          last_failed_at = CASE
            WHEN $2 IN ('failing', 'degraded') THEN NOW()
            ELSE agent_compliance_status.last_failed_at
          END,
          status_changed_at = CASE
            WHEN agent_compliance_status.status != $2 THEN NOW()
            ELSE agent_compliance_status.status_changed_at
          END,
          streak_days = CASE
            WHEN $2 = 'passing' AND agent_compliance_status.status = 'passing'
              THEN GREATEST(1, FLOOR(EXTRACT(EPOCH FROM NOW() - COALESCE(agent_compliance_status.streak_started_at, NOW())) / 86400)::INTEGER)
            WHEN $2 = 'passing' AND agent_compliance_status.status != 'passing'
              THEN 0
            ELSE 0
          END,
          streak_started_at = CASE
            WHEN $2 = 'passing' AND agent_compliance_status.status = 'passing'
              THEN agent_compliance_status.streak_started_at
            WHEN $2 = 'passing' AND agent_compliance_status.status != 'passing'
              THEN NOW()
            ELSE NULL
          END,
          tracks_summary_json = $3,
          headline = $4,
          requested_compliance_target = $5,
          adcp_version = $6,
          updated_at = NOW()
        RETURNING status, previous_status`,
        [
          input.agent_url,
          newStatus,
          JSON.stringify(tracksSummary),
          input.headline ?? null,
          input.requested_compliance_target ?? null,
          input.adcp_version ?? null,
          input.triggered_by ?? 'heartbeat',
        ],
      );

      // 5. Batch upsert per-storyboard statuses (single query, not N+1).
      // Full-suite runs replace the agent's materialized storyboard rows before
      // inserting fresh results. That invalidates stale verdicts from older
      // compliance targets/cache versions while preserving partial overlay
      // semantics for single-storyboard owner retests.
      // Uses a SAVEPOINT so a missing table (pre-migration) doesn't roll back
      // the entire compliance run — the run and status update still commit.
      if (input.replace_storyboard_statuses || input.storyboard_statuses?.length) {
        // Validate status values before sending to Postgres to surface typos
        // as clear errors instead of cryptic constraint violations inside unnest
        for (const sb of input.storyboard_statuses ?? []) {
          if (!VALID_STORYBOARD_STATUSES.has(sb.status)) {
            throw new Error(`Invalid storyboard status "${sb.status}" for ${sb.storyboard_id}`);
          }
        }

        await client.query('SAVEPOINT storyboard_upsert');
        try {
          if (input.replace_storyboard_statuses) {
            if (input.storyboard_statuses?.length) {
              const freshIds = input.storyboard_statuses.map(s => s.storyboard_id);
              await client.query(
                `DELETE FROM agent_storyboard_status
                 WHERE agent_url = $1
                   AND NOT (storyboard_id = ANY($2::text[]))`,
                [input.agent_url, freshIds],
              );
            } else {
              await client.query(
                `DELETE FROM agent_storyboard_status WHERE agent_url = $1`,
                [input.agent_url],
              );
            }
          }

          if (input.storyboard_statuses?.length) {
            const sbIds = input.storyboard_statuses.map(s => s.storyboard_id);
            const sbStatuses = input.storyboard_statuses.map(s => s.status);
            const sbStepsPassed = input.storyboard_statuses.map(s => s.steps_passed);
            const sbStepsTotal = input.storyboard_statuses.map(s => s.steps_total);
            const sbFailureCounts = input.storyboard_statuses.map(s => s.failure_count ?? 0);
            const sbSkippedCounts = input.storyboard_statuses.map(s => s.skipped_count ?? 0);
            const sbFirstFailedStepIds = input.storyboard_statuses.map(s => s.first_failed_step_id ?? null);
            const sbFirstFailedStepTitles = input.storyboard_statuses.map(s => s.first_failed_step_title ?? null);
            const sbFirstFailedStepTasks = input.storyboard_statuses.map(s => s.first_failed_step_task ?? null);
            const sbFirstFailureMessages = input.storyboard_statuses.map(s => s.first_failure_message ?? null);
            const sbSkippedSteps = input.storyboard_statuses.map(s =>
              s.skipped_steps?.length ? JSON.stringify(s.skipped_steps) : null);
            const sbVerdictExplanations = input.storyboard_statuses.map(s =>
              s.verdict_explanation ? JSON.stringify(s.verdict_explanation) : null);

            await client.query(
              `INSERT INTO agent_storyboard_status (
                agent_url, storyboard_id, status, last_tested_at,
                last_passed_at, last_failed_at, run_id,
                steps_passed, steps_total, failure_count, skipped_count,
                first_failed_step_id, first_failed_step_title, first_failed_step_task, first_failure_message,
                skipped_steps_jsonb, verdict_explanation_jsonb,
                triggered_by, requested_compliance_target, adcp_version, updated_at
              )
              SELECT
                $1, sb_id, sb_status, NOW(),
                CASE WHEN sb_status = 'passing' THEN NOW() ELSE NULL END,
                CASE WHEN sb_status IN ('failing', 'partial') THEN NOW() ELSE NULL END,
                $4, sb_passed, sb_total, sb_failures, sb_skips,
                sb_first_failed_step_id, sb_first_failed_step_title, sb_first_failed_step_task, sb_first_failure_message,
                sb_skipped_steps::jsonb, sb_verdict_explanation::jsonb,
                $13, $14, $15, NOW()
              FROM unnest($2::text[], $3::text[], $5::int[], $6::int[], $7::int[], $8::int[], $9::text[], $10::text[], $11::text[], $12::text[], $16::text[], $17::text[])
                AS t(sb_id, sb_status, sb_passed, sb_total, sb_failures, sb_skips, sb_first_failed_step_id, sb_first_failed_step_title, sb_first_failed_step_task, sb_first_failure_message, sb_skipped_steps, sb_verdict_explanation)
              ON CONFLICT (agent_url, storyboard_id) DO UPDATE SET
                status = EXCLUDED.status,
                last_tested_at = NOW(),
                last_passed_at = CASE
                  WHEN EXCLUDED.status = 'passing' THEN NOW()
                  ELSE agent_storyboard_status.last_passed_at
                END,
                last_failed_at = CASE
                  WHEN EXCLUDED.status IN ('failing', 'partial') THEN NOW()
                  ELSE agent_storyboard_status.last_failed_at
                END,
                run_id = EXCLUDED.run_id,
                steps_passed = EXCLUDED.steps_passed,
                steps_total = EXCLUDED.steps_total,
                failure_count = EXCLUDED.failure_count,
                skipped_count = EXCLUDED.skipped_count,
                first_failed_step_id = EXCLUDED.first_failed_step_id,
                first_failed_step_title = EXCLUDED.first_failed_step_title,
                first_failed_step_task = EXCLUDED.first_failed_step_task,
                first_failure_message = EXCLUDED.first_failure_message,
                skipped_steps_jsonb = EXCLUDED.skipped_steps_jsonb,
                verdict_explanation_jsonb = EXCLUDED.verdict_explanation_jsonb,
                triggered_by = EXCLUDED.triggered_by,
                requested_compliance_target = EXCLUDED.requested_compliance_target,
                adcp_version = EXCLUDED.adcp_version,
                updated_at = NOW()`,
              [
                input.agent_url,
                sbIds,
                sbStatuses,
                run.id,
                sbStepsPassed,
                sbStepsTotal,
                sbFailureCounts,
                sbSkippedCounts,
                sbFirstFailedStepIds,
                sbFirstFailedStepTitles,
                sbFirstFailedStepTasks,
                sbFirstFailureMessages,
                input.triggered_by ?? 'heartbeat',
                input.requested_compliance_target ?? null,
                input.adcp_version ?? null,
                sbSkippedSteps,
                sbVerdictExplanations,
              ],
            );
          }
          await client.query('RELEASE SAVEPOINT storyboard_upsert');
        } catch (sbErr) {
          await client.query('ROLLBACK TO SAVEPOINT storyboard_upsert');
          logger.warn({ err: sbErr, agentUrl: input.agent_url }, 'Storyboard status upsert failed (table may not exist yet)');
        }
      }

      await commitRun();

      const row = statusResult.rows[0];
      const transition = row?.previous_status && row.previous_status !== row.status
        ? { previous: row.previous_status as ComplianceStatus, current: row.status as ComplianceStatus }
        : null;

      return { run, statusTransition: transition, storyboardStatuses, replayedExisting: false };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Publish an agent as not graded inside recordComplianceRun's transaction.
   *
   * The card becomes 'unknown' with the run's headline. last_failed_at and
   * last_passed_at are untouched, so the run starts no failure episode and
   * fires no regression or recovery notification. Materialized storyboard
   * verdicts are cleared, so no older verdict can re-earn a badge.
   *
   * Badges get the same 48-hour grace as after a failing run. Every active
   * badge, on every AdCP line (a credential is agent-wide), is degraded as
   * degradeBadge does it: degraded_at starts now and the signed token is
   * cleared. A badge that is already degraded keeps its original degraded_at,
   * so a repeated not-graded run never restarts the clock. Nothing here
   * renews or restores a badge. A passing credentialed run restores one
   * through upsertBadge; otherwise expireStaleBadges revokes it once it has
   * been degraded for the grace while the card is still not graded.
   */
  private async publishNotGraded(
    client: PoolClient,
    input: RecordComplianceRunInput,
  ): Promise<Array<Pick<AgentVerificationBadge, 'role' | 'adcp_version'>>> {
    await client.query(
      `INSERT INTO agent_compliance_status (
         agent_url, status, last_checked_at, tracks_summary_json, headline,
         requested_compliance_target, adcp_version, previous_status, status_changed_at, updated_at
       ) VALUES ($1, 'unknown', NOW(), '{}'::jsonb, $2, $3, $4, NULL, NOW(), NOW())
       ON CONFLICT (agent_url) DO UPDATE SET
         previous_status = agent_compliance_status.status,
         status = 'unknown',
         last_checked_at = NOW(),
         status_changed_at = CASE
           WHEN agent_compliance_status.status != 'unknown' THEN NOW()
           ELSE agent_compliance_status.status_changed_at
         END,
         streak_days = 0,
         streak_started_at = NULL,
         tracks_summary_json = '{}'::jsonb,
         headline = $2,
         requested_compliance_target = $3,
         adcp_version = $4,
         updated_at = NOW()`,
      [
        input.agent_url,
        input.headline ?? null,
        input.requested_compliance_target ?? null,
        input.adcp_version ?? null,
      ],
    );
    await client.query('SAVEPOINT not_graded_storyboards');
    try {
      await client.query('DELETE FROM agent_storyboard_status WHERE agent_url = $1', [input.agent_url]);
      await client.query('RELEASE SAVEPOINT not_graded_storyboards');
    } catch (sbErr) {
      await client.query('ROLLBACK TO SAVEPOINT not_graded_storyboards');
      logger.warn({ err: sbErr, agentUrl: input.agent_url }, 'Storyboard status clear failed (table may not exist yet)');
    }
    const degraded = await client.query(
      `UPDATE agent_verification_badges
       SET status = 'degraded', degraded_at = COALESCE(degraded_at, NOW()),
           verification_token = NULL, token_expires_at = NULL, updated_at = NOW()
       WHERE agent_url = $1 AND status = 'active'
       RETURNING role, adcp_version`,
      [input.agent_url],
    );
    return degraded.rows as Array<Pick<AgentVerificationBadge, 'role' | 'adcp_version'>>;
  }

  /** Recover immutable evidence after a refresh worker restarts post-persistence. */
  async getRunForRefreshOperation(refreshOperationId: string): Promise<{
    run: ComplianceRun;
    storyboardStatuses: StoryboardStatusEntry[];
  } | null> {
    const runResult = await query<ComplianceRun>(
      'SELECT * FROM agent_compliance_runs WHERE refresh_operation_id = $1',
      [refreshOperationId],
    );
    const run = runResult.rows[0];
    if (!run) return null;
    const statuses = await query<StoryboardStatusEntry>(
      `SELECT storyboard_id, requested_compliance_target, adcp_version, status,
              steps_passed, steps_total, failure_count, skipped_count,
              first_failed_step_id, first_failed_step_title,
              first_failed_step_task, first_failure_message,
              skipped_steps_jsonb AS skipped_steps,
              verdict_explanation_jsonb AS verdict_explanation
         FROM agent_storyboard_status
        WHERE agent_url = $1 AND run_id = $2
        ORDER BY storyboard_id`,
      [run.agent_url, run.id],
    );
    return { run, storyboardStatuses: run.storyboard_statuses_json ?? statuses.rows };
  }

  // ----- Status Queries -----

  async getComplianceStatus(agentUrl: string): Promise<AgentComplianceStatus | null> {
    const result = await query(
      `SELECT s.*, COALESCE(m.lifecycle_stage, 'production') AS lifecycle_stage,
              r.id AS last_run_id,
              r.triggered_by AS last_triggered_by, r.triggered_org_id AS last_run_org_id,
              r.tracks_json AS track_details_json, r.provenance_json
       FROM agent_compliance_status s
       LEFT JOIN agent_registry_metadata m ON m.agent_url = s.agent_url
       LEFT JOIN LATERAL (
         SELECT id, triggered_by, triggered_org_id, tracks_json, provenance_json FROM agent_compliance_runs
         WHERE agent_url = s.agent_url AND dry_run = false AND is_authoritative = true
         ORDER BY tested_at DESC LIMIT 1
       ) r ON true
       WHERE s.agent_url = $1`,
      [agentUrl],
    );
    return result.rows[0] || null;
  }

  async getComplianceStatusWithStoryboardCounts(agentUrl: string): Promise<ComplianceStatusWithStoryboardCounts | null> {
    const result = await query(
      `SELECT s.*, COALESCE(m.lifecycle_stage, 'production') AS lifecycle_stage,
              r.id AS last_run_id,
              r.triggered_by AS last_triggered_by, r.triggered_org_id AS last_run_org_id,
              r.tracks_json AS track_details_json, r.provenance_json,
              COALESCE(sb_counts.passing, 0)::int AS storyboards_passing,
              COALESCE(sb_counts.total, 0)::int AS storyboards_total
       FROM agent_compliance_status s
       LEFT JOIN agent_registry_metadata m ON m.agent_url = s.agent_url
       LEFT JOIN LATERAL (
         SELECT id, triggered_by, triggered_org_id, tracks_json, provenance_json FROM agent_compliance_runs
         WHERE agent_url = s.agent_url AND dry_run = false AND is_authoritative = true
         ORDER BY tested_at DESC LIMIT 1
       ) r ON true
       LEFT JOIN LATERAL (
         SELECT
           COUNT(*) FILTER (WHERE ss.status = 'passing') AS passing,
           COUNT(*) AS total
         FROM agent_storyboard_status ss
         WHERE ss.agent_url = s.agent_url
           AND (
             r.id IS NULL OR EXISTS (
               SELECT 1 FROM agent_storyboard_status latest
               WHERE latest.agent_url = s.agent_url
                 AND latest.run_id = r.id
             )
           )
       ) sb_counts ON true
       WHERE s.agent_url = $1`,
      [agentUrl],
    );
    const row = result.rows[0];
    if (!row) return null;
    const { storyboards_passing, storyboards_total, ...status } = row;
    return {
      status: status as AgentComplianceStatus,
      storyboardCounts: {
        passing: Number(storyboards_passing ?? 0),
        total: Number(storyboards_total ?? 0),
      },
    };
  }

  async bulkGetRegistryMetadata(agentUrls: string[]): Promise<Map<string, AgentRegistryMetadata>> {
    if (agentUrls.length === 0) return new Map();

    const result = await query(
      `SELECT * FROM agent_registry_metadata WHERE agent_url = ANY($1)`,
      [agentUrls],
    );

    const map = new Map<string, AgentRegistryMetadata>();
    for (const row of result.rows) {
      map.set(row.agent_url, row);
    }
    return map;
  }

  async bulkGetComplianceStatus(agentUrls: string[]): Promise<Map<string, AgentComplianceStatus>> {
    if (agentUrls.length === 0) return new Map();

    const result = await query(
      `SELECT s.*, COALESCE(m.lifecycle_stage, 'production') AS lifecycle_stage,
              r.id AS last_run_id,
              r.triggered_by AS last_triggered_by,
              r.tracks_json AS track_details_json, r.provenance_json
       FROM agent_compliance_status s
       LEFT JOIN agent_registry_metadata m ON m.agent_url = s.agent_url
       LEFT JOIN LATERAL (
         SELECT id, triggered_by, tracks_json, provenance_json FROM agent_compliance_runs
         WHERE agent_url = s.agent_url AND dry_run = false AND is_authoritative = true
         ORDER BY tested_at DESC LIMIT 1
       ) r ON true
       WHERE s.agent_url = ANY($1)`,
      [agentUrls],
    );

    const map = new Map<string, AgentComplianceStatus>();
    for (const row of result.rows) {
      map.set(row.agent_url, row);
    }
    return map;
  }

  async getComplianceHistory(
    agentUrl: string,
    limit: number = 30,
    opts: { includeDryRuns?: boolean } = {},
  ): Promise<ComplianceRun[]> {
    const result = await query(
      `SELECT * FROM agent_compliance_runs
       WHERE agent_url = $1
         AND ($3::boolean OR (dry_run = FALSE AND is_authoritative = TRUE))
       ORDER BY tested_at DESC
       LIMIT $2`,
      [agentUrl, limit, opts.includeDryRuns ?? false],
    );
    return result.rows;
  }

  /** Owner/operator audit lookup, including incomplete runs with no failing steps. */
  async getComplianceRun(agentUrl: string, runId?: string): Promise<ComplianceRun | null> {
    const result = await query<ComplianceRun>(
      `SELECT * FROM agent_compliance_runs
       WHERE agent_url = $1 AND ($2::uuid IS NULL OR id = $2::uuid)
       ORDER BY tested_at DESC LIMIT 1`,
      [agentUrl, runId ?? null],
    );
    return result.rows[0] ?? null;
  }

  /**
   * The stored notices of runs, by id, for badge-withholding checks. Run ids
   * are UUIDs, so this deliberately does not filter on agent_url: the registry
   * key fold rewrites agent_storyboard_status but not agent_compliance_runs,
   * so a storyboard row can point at a run stored under an older spelling of
   * the agent's URL, and missing it would withhold nothing.
   */
  async getComplianceRunNotices(
    runIds: readonly string[],
  ): Promise<Array<Pick<ComplianceRun, 'id' | 'notices_json'>>> {
    if (runIds.length === 0) return [];
    const result = await query<Pick<ComplianceRun, 'id' | 'notices_json'>>(
      `SELECT id, notices_json FROM agent_compliance_runs
       WHERE id = ANY($1::uuid[])`,
      [[...runIds]],
    );
    return result.rows;
  }

  /** Owner audit lookup. A URL can belong to several organizations. */
  async getComplianceRunForOrg(agentUrl: string, orgId: string, runId?: string): Promise<ComplianceRun | null> {
    const result = await query<ComplianceRun>(
      `SELECT * FROM agent_compliance_runs
       WHERE agent_url = $1 AND triggered_org_id = $2
         AND ($3::uuid IS NULL OR id = $3::uuid)
       ORDER BY tested_at DESC LIMIT 1`,
      [agentUrl, orgId, runId ?? null],
    );
    return result.rows[0] ?? null;
  }

  /** Latest persisted assessment for an owner organization (null is operator-only). */
  async getLatestComplianceAttempt(agentUrl: string, orgId: string | null): Promise<ComplianceRun | null> {
    const result = await query<ComplianceRun>(
      `SELECT * FROM agent_compliance_runs
       WHERE agent_url = $1 AND ($2::text IS NULL OR triggered_org_id = $2) AND dry_run = FALSE
       ORDER BY tested_at DESC LIMIT 1`,
      [agentUrl, orgId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Newest scheduled heartbeat attempts, newest first (adcp#8268).
   *
   * `orgId` widens rather than narrows compared with `getLatestComplianceAttempt`:
   * a heartbeat is platform-triggered and only carries a `triggered_org_id`
   * when the agent happens to have saved owner credentials, so an equality
   * filter would hide exactly the credential-free agents whose timed-out
   * heartbeats are most invisible. Unattributed runs are therefore visible to
   * any owner of the URL, while a run charged to another organization's saved
   * credentials stays with that organization — its coverage and duration would
   * otherwise tell a co-claiming org that someone else holds working
   * credentials. Pass `null` for operator/worker reads that need the whole
   * stream.
   *
   * `observations_json` comes back only on the newest row. It is the only row
   * whose storyboard coverage is projected, and failure rows store an uncapped
   * agent error message, so fetching the rest would move unbounded text over
   * the wire for nothing.
   */
  async getRecentHeartbeatAttempts(
    agentUrl: string,
    orgId: string | null,
    limit = 10,
  ): Promise<Array<Pick<ComplianceRun,
    'id' | 'tested_at' | 'completeness' | 'headline' | 'total_duration_ms' | 'provenance_json' | 'observations_json'>>> {
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 50)) : 10;
    const result = await query(
      `SELECT id, tested_at, completeness, headline, total_duration_ms, provenance_json,
              CASE WHEN tested_at = MAX(tested_at) OVER () THEN observations_json END AS observations_json
         FROM (
           SELECT id, tested_at, completeness, LEFT(headline, 200) AS headline,
                  total_duration_ms, provenance_json, observations_json
             FROM agent_compliance_runs
            WHERE agent_url = $1 AND triggered_by = 'heartbeat' AND dry_run = FALSE
              AND ($3::text IS NULL OR triggered_org_id IS NULL OR triggered_org_id = $3)
            ORDER BY tested_at DESC
            LIMIT $2
         ) recent
        ORDER BY tested_at DESC`,
      [agentUrl, boundedLimit, orgId],
    );
    return result.rows;
  }

  /** Bounded operator snapshot, including audit-only heartbeat evidence. */
  async getRecentOperationalRuns(limit: number = 25): Promise<Array<{
    id: string;
    agent_url: string;
    tested_at: Date;
    triggered_by: string;
    completeness: string;
    is_authoritative: boolean;
    requested_compliance_target: string | null;
    adcp_version: string | null;
    overall_status: string;
    headline: string | null;
    provenance_json: unknown;
  }>> {
    return withDatabaseDeadline(Date.now() + OPERATIONAL_DIAGNOSTIC_DEADLINE_MS, async () => {
      const result = await query(
        `SELECT id, agent_url, tested_at, triggered_by, completeness,
                is_authoritative, requested_compliance_target, adcp_version,
                overall_status, LEFT(headline, 200) AS headline, provenance_json
           FROM agent_compliance_runs
          WHERE dry_run = FALSE
          ORDER BY tested_at DESC
          LIMIT $1`,
        [Math.max(1, Math.min(limit, 100))],
      );
      return result.rows;
    });
  }

  /**
   * Fetch per-step diagnostics for a single compliance run.
   *
   * If `runId` is omitted, resolves to the latest run for the agent. Returns
   * an empty array when no run exists or no failing steps were captured.
   * Diagnostics are owner-only PII (request bodies can contain seller-side
   * account identifiers, brand domains, etc.) — callers are responsible for
   * gating with the appropriate ownership middleware.
   */
  async getStepDiagnostics(
    agentUrl: string,
    opts: { runId?: string; limit?: number } = {},
  ): Promise<ComplianceStepDiagnosticRow[]> {
    const limit = Math.min(opts.limit ?? 500, 1000);
    if (opts.runId) {
      const result = await query(
        `SELECT id, run_id, agent_url, storyboard_id, phase_id, step_id, task,
                step_passed, duration_ms,
                request_url, request_jsonb,
                response_status, response_headers_jsonb, response_jsonb,
                extraction_path, extraction_note,
                error_text, adcp_error_jsonb, failed_validations_jsonb,
                served_by_agent_url, captured_at
         FROM agent_compliance_step_diagnostics
         WHERE run_id = $1 AND agent_url = $2
         ORDER BY storyboard_id, phase_id, step_id
         LIMIT $3`,
        [opts.runId, agentUrl, limit],
      );
      return result.rows;
    }

    // Latest run by tested_at — diagnostics are joined via run_id.
    const result = await query(
      `WITH latest AS (
         SELECT id FROM agent_compliance_runs
         WHERE agent_url = $1
         ORDER BY tested_at DESC
         LIMIT 1
       )
       SELECT d.id, d.run_id, d.agent_url, d.storyboard_id, d.phase_id, d.step_id, d.task,
              d.step_passed, d.duration_ms,
              d.request_url, d.request_jsonb,
              d.response_status, d.response_headers_jsonb, d.response_jsonb,
              d.extraction_path, d.extraction_note,
              d.error_text, d.adcp_error_jsonb, d.failed_validations_jsonb,
              d.served_by_agent_url, d.captured_at
       FROM agent_compliance_step_diagnostics d
       JOIN latest l ON d.run_id = l.id
       WHERE d.agent_url = $1
       ORDER BY d.storyboard_id, d.phase_id, d.step_id
       LIMIT $2`,
      [agentUrl, limit],
    );
    return result.rows;
  }

  async getLatestDeclaredSpecialisms(agentUrl: string): Promise<string[]> {
    const result = await query(
      `SELECT agent_profile_json
       FROM agent_compliance_runs
       WHERE agent_url = $1 AND dry_run = FALSE AND is_authoritative = TRUE
       ORDER BY tested_at DESC
       LIMIT 1`,
      [agentUrl],
    );
    const profile = result.rows[0]?.agent_profile_json;
    const list = profile?.specialisms;
    if (list != null && !Array.isArray(list)) {
      logger.debug({ agentUrl, specialismsType: typeof list }, 'agent_profile_json.specialisms is not an array');
      return [];
    }
    if (!Array.isArray(list)) return [];
    return list.filter((s: unknown): s is string => typeof s === 'string');
  }

  /**
   * Number of recorded compliance runs for an agent (all-time, including
   * dry runs). Used as the persisted per-agent `storyboard_start_offset`
   * for budget-limited heartbeat assessments (adcp#6632 /
   * adcp-client#2639): the offset is applied modulo the runnable
   * storyboard count, so any monotonically increasing integer distributes
   * coverage across truncated runs — the run counter is exactly that, with
   * no schema change.
   */
  async countComplianceRuns(agentUrl: string): Promise<number> {
    const result = await query(
      `SELECT COUNT(*)::int AS run_count FROM agent_compliance_runs WHERE agent_url = $1`,
      [agentUrl],
    );
    const raw = result.rows[0]?.run_count;
    const n = typeof raw === 'number' ? raw : parseInt(String(raw ?? 0), 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  /**
   * Return the last authoritative public profile’s supported AdCP versions. Historical values are
   * only a target-selection hint: the subsequent live compliance run must
   * advertise the selected target before its result can be published.
   * Keeping the hint beyond seven days lets stalled agents recover instead of
   * permanently losing the only compatible version needed to probe them.
   */
  async getLastKnownSupportedVersions(agentUrl: string): Promise<string[]> {
    const result = await query(
      `SELECT agent_profile_json->'adcp_supported_versions' AS supported_versions
       FROM agent_compliance_runs
       WHERE agent_url = $1 AND dry_run = FALSE AND is_authoritative = TRUE
         AND jsonb_typeof(agent_profile_json->'adcp_supported_versions') = 'array'
       ORDER BY tested_at DESC
       LIMIT 1`,
      [agentUrl],
    );
    const versions = result.rows[0]?.supported_versions;
    if (!Array.isArray(versions)) return [];
    return versions.filter(
      (version: unknown): version is string => typeof version === 'string' && version.trim().length > 0,
    );
  }

  /**
   * End a heartbeat attempt that published no verdict: record why, release the
   * in-flight lock, and schedule the next attempt.
   *
   * The last authoritative timestamp and `last_heartbeat_success_at` are left
   * alone. Repeated inconclusive checks back off from the configured interval
   * to at most 48 hours. A requeue placed after this attempt's suite started
   * was not answered by it, so it wins over the deferral and the agent stays
   * due.
   */
  async deferComplianceCheckAfterInconclusiveTarget(
    agentUrl: string,
    reason: HeartbeatSkipReason,
    options: { exponentialBackoff?: boolean } = {},
  ): Promise<boolean> {
    const result = await query(
      `UPDATE agent_registry_metadata
       SET next_compliance_check_at = CASE WHEN ${REQUEUED_DURING_HEARTBEAT_ATTEMPT_SQL}
             THEN next_compliance_check_at
             ELSE NOW() + make_interval(hours =>
               CASE WHEN $2::boolean THEN
                 GREATEST(check_interval_hours, LEAST(48, check_interval_hours * (1 << LEAST(compliance_inconclusive_streak, 3))))
               ELSE check_interval_hours END)
             END,
           compliance_inconclusive_streak = CASE WHEN $2::boolean AND NOT ${REQUEUED_DURING_HEARTBEAT_ATTEMPT_SQL}
             THEN LEAST(compliance_inconclusive_streak + 1, 4)
             ELSE compliance_inconclusive_streak END,
           compliance_lock_until = NULL,
           last_heartbeat_attempt_at = NOW(),
           last_heartbeat_skip_reason = $3
       WHERE agent_url = $1`,
      [agentUrl, options.exponentialBackoff ?? false, reason],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Retry soon after an execution fence or global suite slot is busy. Another
   * full suite is running on the agent, so this is a short hold on the lock,
   * not a change to its cadence. Applies only while this batch's claim still
   * holds the lock.
   */
  async deferComplianceCheckAfterContention(agentUrl: string, expectedLockUntil: Date): Promise<boolean> {
    const result = await query(
      `UPDATE agent_registry_metadata
       SET compliance_lock_until = NOW() + make_interval(mins => $3),
           last_heartbeat_attempt_at = NOW(),
           last_heartbeat_skip_reason = $4
       WHERE agent_url = $1 AND compliance_lock_until = $2::timestamptz
         AND compliance_lock_until > NOW()`,
      [agentUrl, expectedLockUntil, CONTENTION_RETRY_MINUTES, CONTENTION_SKIP_REASON],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Return the notices_json array from the most recent non-dry-run compliance
   * run for the agent. Returns an empty array when no run exists or when the
   * latest run stored no notices.
   *
   * Forward-compat: unknown codes/severities are preserved verbatim — callers
   * MUST NOT validate or filter notice.code / notice.severity values.
   */
  async getLatestNotices(agentUrl: string, runId?: string | null): Promise<NoticeEntry[]> {
    if (runId === null) return [];
    const result = await query(
      `SELECT notices_json
       FROM agent_compliance_runs
       WHERE agent_url = $1 AND dry_run = FALSE AND is_authoritative = TRUE
         AND ($2::uuid IS NULL OR id = $2::uuid)
       ORDER BY tested_at DESC
       LIMIT 1`,
      [agentUrl, runId ?? null],
    );
    const raw = result.rows[0]?.notices_json;
    if (!Array.isArray(raw)) return [];
    return raw as NoticeEntry[];
  }

  /**
   * Return the advisory AdCP 4.0 readiness report stored on the same run
   * getLatestNotices reads. Null when no run exists or the run predates the
   * report (adcp#8332) — callers must not fabricate one.
   */
  async getLatestV4Readiness(agentUrl: string, runId?: string | null): Promise<V4ReadinessReport | null> {
    if (runId === null) return null;
    const result = await query(
      `SELECT v4_readiness_json
       FROM agent_compliance_runs
       WHERE agent_url = $1 AND dry_run = FALSE AND is_authoritative = TRUE
         AND ($2::uuid IS NULL OR id = $2::uuid)
       ORDER BY tested_at DESC
       LIMIT 1`,
      [agentUrl, runId ?? null],
    );
    const raw = result.rows[0]?.v4_readiness_json;
    if (!raw || typeof raw !== 'object' || !Array.isArray((raw as V4ReadinessReport).checks)) return null;
    return raw as V4ReadinessReport;
  }

  /**
   * Return advisory observations from the most recent non-dry-run compliance
   * run. These are fresh per-run observations from the runner (for example
   * best-practice advisories); consumers must not merge them with older runs.
   */
  async getLatestObservations(agentUrl: string, runId?: string | null): Promise<unknown[]> {
    if (runId === null) return [];
    const result = await query(
      `SELECT observations_json
       FROM agent_compliance_runs
       WHERE agent_url = $1 AND dry_run = FALSE AND is_authoritative = TRUE
         AND ($2::uuid IS NULL OR id = $2::uuid)
       ORDER BY tested_at DESC
       LIMIT 1`,
      [agentUrl, runId ?? null],
    );
    const raw = result.rows[0]?.observations_json;
    if (!Array.isArray(raw)) return [];
    return raw;
  }

  // ----- Due-for-Check Query -----

  /**
   * Find agents that are due for a compliance check based on their lifecycle stage.
   * Joins current discovered and owner-registered agents with metadata and status.
   * Respects owner-configured check_interval_hours and monitoring_paused.
   */
  async getAgentsDueForCheck(limit: number = 10, badgeLineRegrade?: {
    /** A held line is due once its oldest badge is this many days unrenewed, or the line this long ungraded. */
    afterDays: number;
    /** A line any run tried within this many hours is not due yet. */
    retryHours: number;
  }): Promise<Array<{
    agent_url: string;
    lifecycle_stage: LifecycleStage;
    last_checked_at: Date | null;
    /** Times a worker process died while this agent's suite was running; 0 when healthy. */
    heartbeat_orphan_streak: number;
    /** Total due before LIMIT; repeated on each selected row for one-query telemetry. */
    eligible_backlog: number;
    /**
     * AdCP lines this agent holds an active or degraded badge on that are due
     * for a re-grade, most stale first; empty when none is, or when
     * `badgeLineRegrade` was not passed.
     */
    badge_regrade_lines: string[];
  }>> {
    // Metadata is scheduling/configuration state, not proof that an agent is
    // still registered. Backfills and old discovery probes left metadata-only
    // rows behind after owners removed agents or discovery records expired.
    // Keep owner-registered and actively badged agents on their configured
    // cadence, including a badge holder whose registry source disappeared;
    // public badges must not lose their only scheduled reassessment path.
    // Discovery-only agents require a publisher authorization refreshed within
    // 30 days. They get at least 48 hours between completed grades; a requeue
    // bypasses the cadence floor. Inconclusive runs have bounded backoff in
    // deferComplianceCheckAfterInconclusiveTarget().
    //
    // An agent is due only when its cadence has passed and no heartbeat lock
    // holds it. The lock (in-flight claim, crash quarantine, contention hold)
    // lives in its own column, so it never masks or moves the cadence (#7693);
    // a lock left by a dead worker stops excluding the agent once it expires.
    //
    // Explicit owner requeues are served first (oldest requeue wins), then
    // the regular cadence by last independent check. Without that, an agent
    // with a recent `last_checked_at` sorts behind every agent checked
    // earlier and a requeue never moves it forward (#7632).
    // Within a tier the oldest heartbeat success goes first, not the oldest
    // `last_checked_at`: owner tests also set that, so an agent whose owner
    // tests often would keep sorting to the back of its tier and could go
    // without an independent check while due (#7693). Eligibility still
    // requires the cadence and a free lock, so this never overrides backoff.
    // ORDER BY adds `agent_url` as a deterministic tiebreaker so two
    // never-checked agents land in a stable order across heartbeat runs.
    // Badge lines due for a re-grade, computed for the selected agents only,
    // and only for a caller that asks. A run grades one AdCP line and renews
    // only that line's badges, so a badge held on another line needs a run of
    // its own (BADGE_LINE_REGRADE_AFTER_DAYS). A line is due when its oldest
    // badge has gone `afterDays` without renewal, or no complete
    // authoritative run graded the line in `afterDays`, unless any run tried
    // the line in the last `retryHours`. Lines are matched on the stable
    // release a run recorded, as the badge grading guard does; prerelease
    // runs never count.
    const badgeRegradeLinesSql = badgeLineRegrade ? `COALESCE((
          SELECT array_agg(held.adcp_version ORDER BY held.oldest_renewal ASC, held.adcp_version DESC)
          FROM (
            SELECT b.adcp_version, MIN(b.renewed_at) AS oldest_renewal
            FROM agent_verification_badges b
            WHERE b.agent_url = s.agent_url AND b.status IN ('active', 'degraded')
            GROUP BY b.adcp_version
          ) held
          WHERE NOT EXISTS (
              SELECT 1 FROM agent_registry_metadata gate
              WHERE gate.agent_url = s.agent_url AND gate.badge_requalification_required = TRUE
            )
            AND (
              held.oldest_renewal < NOW() - make_interval(days => $2::int)
              OR NOT EXISTS (
                SELECT 1 FROM agent_compliance_runs graded
                WHERE graded.agent_url = s.agent_url AND graded.dry_run = FALSE
                  AND graded.is_authoritative = TRUE AND graded.completeness = 'complete'
                  AND graded.tested_at >= NOW() - make_interval(days => $2::int)
                  AND graded.adcp_version ~ '^[1-9][0-9]*\.[0-9]+(\.[0-9]+)?$'
                  AND split_part(graded.adcp_version, '.', 1) || '.' || split_part(graded.adcp_version, '.', 2)
                    = held.adcp_version
              )
            )
            AND NOT EXISTS (
              SELECT 1 FROM agent_compliance_runs tried
              WHERE tried.agent_url = s.agent_url AND tried.dry_run = FALSE
                AND tried.tested_at >= NOW() - make_interval(hours => $3::int)
                AND tried.adcp_version ~ '^[1-9][0-9]*\.[0-9]+(\.[0-9]+)?$'
                AND split_part(tried.adcp_version, '.', 1) || '.' || split_part(tried.adcp_version, '.', 2)
                  = held.adcp_version
            )
        ), ARRAY[]::text[])` : 'ARRAY[]::text[]';
    const result = await query(
      `WITH known_agents AS (
        SELECT agent_url, BOOL_OR(is_member_registered) AS is_member_registered,
          BOOL_OR(has_active_badge) AS has_active_badge
        FROM (
          SELECT agent_url, FALSE AS is_member_registered, FALSE AS has_active_badge
          FROM discovered_agents d
          WHERE (d.expires_at IS NULL OR d.expires_at > NOW())
            AND EXISTS (
              SELECT 1 FROM agent_publisher_authorizations auth
              WHERE auth.agent_url = d.agent_url
                AND auth.source IN ('adagents_json', 'aao_hosted')
                AND GREATEST(auth.discovered_at, auth.last_validated) >= NOW() - INTERVAL '30 days'
            )
          UNION ALL
          SELECT (a->>'url') AS agent_url, TRUE AS is_member_registered, FALSE AS has_active_badge
          FROM member_profiles, jsonb_array_elements(agents) a
          WHERE a->>'url' IS NOT NULL
          UNION ALL
          SELECT agent_url, FALSE AS is_member_registered, TRUE AS has_active_badge
          FROM agent_verification_badges
          WHERE status IN ('active', 'degraded')
        ) sources
        GROUP BY agent_url
      ),
      due_agents AS (
        SELECT
          ka.agent_url,
          ka.is_member_registered,
          ka.has_active_badge,
          COALESCE(m.lifecycle_stage, 'production') AS lifecycle_stage,
          s.last_checked_at,
          m.last_heartbeat_success_at,
          m.requeued_at,
          COALESCE(m.heartbeat_orphan_streak, 0) AS heartbeat_orphan_streak
        FROM known_agents ka
        LEFT JOIN agent_registry_metadata m ON m.agent_url = ka.agent_url
        LEFT JOIN agent_compliance_status s ON s.agent_url = ka.agent_url
        WHERE
          COALESCE(m.lifecycle_stage, 'production') IN ('production', 'testing')
          AND COALESCE(m.compliance_opt_out, FALSE) = FALSE
          AND COALESCE(m.monitoring_paused, FALSE) = FALSE
          AND (m.next_compliance_check_at IS NULL OR m.next_compliance_check_at < NOW())
          AND (m.compliance_lock_until IS NULL OR m.compliance_lock_until < NOW())
          AND (ka.is_member_registered OR ka.has_active_badge OR m.requeued_at IS NOT NULL
            OR s.last_checked_at IS NULL OR s.last_checked_at < NOW() - INTERVAL '48 hours')
      ),
      selected AS (
        SELECT
          agent_url,
          lifecycle_stage,
          last_checked_at,
          heartbeat_orphan_streak,
          COUNT(*) OVER()::int AS eligible_backlog,
          ROW_NUMBER() OVER (
            ORDER BY requeued_at ASC NULLS LAST, is_member_registered DESC, has_active_badge DESC,
              last_heartbeat_success_at ASC NULLS FIRST, agent_url ASC
          ) AS due_rank
        FROM due_agents
        ORDER BY due_rank
        LIMIT $1
      )
      SELECT
        s.agent_url,
        s.lifecycle_stage,
        s.last_checked_at,
        s.heartbeat_orphan_streak,
        s.eligible_backlog,
        ${badgeRegradeLinesSql} AS badge_regrade_lines
      FROM selected s
      ORDER BY s.due_rank`,
      badgeLineRegrade ? [limit, badgeLineRegrade.afterDays, badgeLineRegrade.retryHours] : [limit],
    );
    return result.rows;
  }

  // ----- Monitoring Settings -----

  async getMonitoringSettings(agentUrl: string): Promise<{
    monitoring_paused: boolean;
    check_interval_hours: number;
    monitoring_paused_at: Date | null;
  }> {
    const result = await query(
      `SELECT monitoring_paused, check_interval_hours, monitoring_paused_at
       FROM agent_registry_metadata WHERE agent_url = $1`,
      [agentUrl],
    );
    if (result.rows.length === 0) {
      return { monitoring_paused: false, check_interval_hours: 12, monitoring_paused_at: null };
    }
    return result.rows[0];
  }

  async updateMonitoringPaused(agentUrl: string, paused: boolean): Promise<void> {
    await query(
      `INSERT INTO agent_registry_metadata (agent_url, monitoring_paused, monitoring_paused_at)
       VALUES ($1, $2, CASE WHEN $2 THEN NOW() ELSE NULL END)
       ON CONFLICT (agent_url) DO UPDATE SET
         monitoring_paused = $2,
         monitoring_paused_at = CASE WHEN $2 THEN NOW() ELSE NULL END,
         updated_at = NOW()`,
      [agentUrl, paused],
    );
  }

  async updateCheckInterval(agentUrl: string, intervalHours: number): Promise<void> {
    await query(
      `INSERT INTO agent_registry_metadata (agent_url, check_interval_hours)
       VALUES ($1, $2)
       ON CONFLICT (agent_url) DO UPDATE SET
          check_interval_hours = $2,
         next_compliance_check_at = CASE
           WHEN agent_registry_metadata.check_interval_hours IS DISTINCT FROM $2 THEN NULL
           ELSE agent_registry_metadata.next_compliance_check_at END,
         compliance_inconclusive_streak = CASE
           WHEN agent_registry_metadata.check_interval_hours IS DISTINCT FROM $2 THEN 0
           ELSE agent_registry_metadata.compliance_inconclusive_streak END,
         updated_at = NOW()`,
      [agentUrl, intervalHours],
    );
  }

  /**
   * Make the agent due and serve it ahead of regular checks. A requeue still
   * lifts a hold no batch owns (crash quarantine, contention hold, a lock left
   * by a failed attempt), as it did when those lived in the cadence column. A
   * live batch claim keeps its lock, so a requeue never runs the agent twice.
   */
  async requeueForHeartbeat(agentUrl: string): Promise<void> {
    await query(
      `INSERT INTO agent_registry_metadata (agent_url, next_compliance_check_at, requeued_at)
       VALUES ($1, NULL, NOW())
       ON CONFLICT (agent_url) DO UPDATE SET next_compliance_check_at = NULL,
         compliance_inconclusive_streak = 0, requeued_at = NOW(),
         compliance_lock_until = CASE WHEN agent_registry_metadata.heartbeat_claim_owner IS NULL THEN NULL
           ELSE agent_registry_metadata.compliance_lock_until END`,
      [agentUrl],
    );
  }

  // ----- Storyboard Status Queries -----

  async getStoryboardStatuses(agentUrl: string, options: {
    runId?: string | null;
    requireRowsForRunId?: string | null;
    requireRowsForLatestRun?: boolean;
    includeDiagnostics?: boolean;
  } = {}): Promise<Array<{
    storyboard_id: string;
    requested_compliance_target: string | null;
    adcp_version: string | null;
    status: string;
    last_tested_at: Date | null;
    last_passed_at: Date | null;
    last_failed_at: Date | null;
    steps_passed: number;
    steps_total: number;
    failure_count: number;
    skipped_count: number;
    first_failed_step_id: string | null;
    first_failed_step_title: string | null;
    first_failed_step_task: string | null;
    first_failure_message: string | null;
    first_failure_validations_jsonb: unknown;
    skipped_steps: StoryboardSkippedStep[] | null;
    verdict_explanation: StoryboardVerdictExplanation | null;
    triggered_by: string | null;
    run_org_id: string | null;
    /** The run that last wrote this storyboard's row; null on rows older than run tracking. */
    run_id: string | null;
  }>> {
    const diagnosticsSelect = options.includeDiagnostics === false
      ? 'NULL::jsonb AS first_failure_validations_jsonb'
      : 'first_failure_diag.failed_validations_jsonb AS first_failure_validations_jsonb';
    const diagnosticsJoin = options.includeDiagnostics === false
      ? ''
      : `LEFT JOIN LATERAL (
         SELECT d.failed_validations_jsonb
         FROM agent_compliance_step_diagnostics d
         WHERE d.agent_url = s.agent_url
           AND d.run_id = s.run_id
           AND d.storyboard_id = s.storyboard_id
           AND d.failed_validations_jsonb IS NOT NULL
           AND (
             s.first_failed_step_id IS NULL
             OR d.step_id = s.first_failed_step_id
           )
         ORDER BY d.captured_at DESC, d.id DESC
         LIMIT 1
       ) first_failure_diag ON true`;
    const result = await query(
      `WITH latest_run AS (
         SELECT id
         FROM agent_compliance_runs
         WHERE agent_url = $1
           AND dry_run = false AND is_authoritative = true
         ORDER BY tested_at DESC
         LIMIT 1
       )
       SELECT s.storyboard_id, s.requested_compliance_target, s.adcp_version, s.status, s.last_tested_at, s.last_passed_at, s.last_failed_at,
              s.steps_passed, s.steps_total, s.failure_count, s.skipped_count,
              s.first_failed_step_id, s.first_failed_step_title, s.first_failed_step_task, s.first_failure_message,
              ${diagnosticsSelect},
              -- Cheap denormalized column; owner gating happens in the serializer.
              s.skipped_steps_jsonb AS skipped_steps,
              s.verdict_explanation_jsonb AS verdict_explanation,
              s.triggered_by, run_owner.triggered_org_id AS run_org_id, s.run_id
       FROM agent_storyboard_status s
       LEFT JOIN agent_compliance_runs run_owner ON run_owner.id = s.run_id
       ${diagnosticsJoin}
       WHERE s.agent_url = $1
         AND ($2::uuid IS NULL OR s.run_id = $2::uuid)
         AND (
           $3::uuid IS NULL OR EXISTS (
             SELECT 1 FROM agent_storyboard_status latest
             WHERE latest.agent_url = $1
               AND latest.run_id = $3::uuid
           )
         )
         AND (
           $4::boolean = false
           OR NOT EXISTS (SELECT 1 FROM latest_run)
           OR EXISTS (
             SELECT 1 FROM agent_storyboard_status latest
             JOIN latest_run lr ON latest.run_id = lr.id
             WHERE latest.agent_url = $1
           )
         )
       ORDER BY storyboard_id`,
      [agentUrl, options.runId ?? null, options.requireRowsForRunId ?? null, options.requireRowsForLatestRun === true],
    );
    return result.rows;
  }

  async getStoryboardStatusCounts(agentUrl: string, options: {
    runId?: string | null;
    requireRowsForRunId?: string | null;
    requireRowsForLatestRun?: boolean;
  } = {}): Promise<{ passing: number; total: number }> {
    const result = await query(
      `WITH latest_run AS (
         SELECT id
         FROM agent_compliance_runs
         WHERE agent_url = $1
           AND dry_run = false AND is_authoritative = true
         ORDER BY tested_at DESC
         LIMIT 1
       )
       SELECT
         COUNT(*) FILTER (WHERE status = 'passing') AS passing,
         COUNT(*) AS total
       FROM agent_storyboard_status s
       WHERE s.agent_url = $1
         AND ($2::uuid IS NULL OR s.run_id = $2::uuid)
         AND (
           $3::uuid IS NULL OR EXISTS (
             SELECT 1 FROM agent_storyboard_status latest
             WHERE latest.agent_url = $1
               AND latest.run_id = $3::uuid
           )
         )
         AND (
           $4::boolean = false
           OR NOT EXISTS (SELECT 1 FROM latest_run)
           OR EXISTS (
             SELECT 1 FROM agent_storyboard_status latest
             JOIN latest_run lr ON latest.run_id = lr.id
             WHERE latest.agent_url = $1
           )
         )`,
      [agentUrl, options.runId ?? null, options.requireRowsForRunId ?? null, options.requireRowsForLatestRun === true],
    );
    const row = result.rows[0];
    return { passing: parseInt(row?.passing ?? '0'), total: parseInt(row?.total ?? '0') };
  }

  async bulkGetStoryboardStatuses(agentUrls: string[]): Promise<Map<string, Array<{
    storyboard_id: string;
    requested_compliance_target: string | null;
    adcp_version: string | null;
    status: string;
    last_tested_at: Date | null;
    last_passed_at: Date | null;
    steps_passed: number;
    steps_total: number;
    failure_count: number;
    skipped_count: number;
    first_failed_step_id: string | null;
    first_failed_step_title: string | null;
    first_failed_step_task: string | null;
    first_failure_message: string | null;
    first_failure_validations_jsonb: unknown;
    skipped_steps: StoryboardSkippedStep[] | null;
    verdict_explanation: StoryboardVerdictExplanation | null;
    run_org_id: string | null;
  }>>> {
    if (agentUrls.length === 0) return new Map();

    const result = await query(
      `WITH latest_runs AS (
         SELECT DISTINCT ON (agent_url) agent_url, id
         FROM agent_compliance_runs
         WHERE agent_url = ANY($1)
           AND dry_run = false AND is_authoritative = true
         ORDER BY agent_url, tested_at DESC
       ),
       latest_run_flags AS (
         SELECT
           lr.agent_url,
           EXISTS (
             SELECT 1 FROM agent_storyboard_status latest
             WHERE latest.agent_url = lr.agent_url
               AND latest.run_id = lr.id
           ) AS has_rows
         FROM latest_runs lr
       )
       SELECT s.agent_url, s.storyboard_id, s.requested_compliance_target, s.adcp_version, s.status, s.last_tested_at, s.last_passed_at,
              s.steps_passed, s.steps_total, s.failure_count, s.skipped_count,
              s.first_failed_step_id, s.first_failed_step_title, s.first_failed_step_task, s.first_failure_message,
              first_failure_diag.failed_validations_jsonb AS first_failure_validations_jsonb,
              s.skipped_steps_jsonb AS skipped_steps,
              s.verdict_explanation_jsonb AS verdict_explanation,
              run_owner.triggered_org_id AS run_org_id
       FROM agent_storyboard_status s
       LEFT JOIN agent_compliance_runs run_owner ON run_owner.id = s.run_id
       LEFT JOIN latest_run_flags lf ON lf.agent_url = s.agent_url
       LEFT JOIN LATERAL (
         SELECT d.failed_validations_jsonb
         FROM agent_compliance_step_diagnostics d
         WHERE d.agent_url = s.agent_url
           AND d.run_id = s.run_id
           AND d.storyboard_id = s.storyboard_id
           AND d.failed_validations_jsonb IS NOT NULL
           AND (
             s.first_failed_step_id IS NULL
             OR d.step_id = s.first_failed_step_id
           )
         ORDER BY d.captured_at DESC, d.id DESC
         LIMIT 1
       ) first_failure_diag ON true
       WHERE s.agent_url = ANY($1)
         AND COALESCE(lf.has_rows, true) = true
       ORDER BY s.agent_url, s.storyboard_id`,
      [agentUrls],
    );

    const map = new Map<string, Array<{
      storyboard_id: string; requested_compliance_target: string | null; adcp_version: string | null; status: string;
      last_tested_at: Date | null; last_passed_at: Date | null;
      steps_passed: number; steps_total: number;
      failure_count: number; skipped_count: number;
      first_failed_step_id: string | null; first_failed_step_title: string | null;
      first_failed_step_task: string | null; first_failure_message: string | null;
      first_failure_validations_jsonb: unknown;
      skipped_steps: StoryboardSkippedStep[] | null;
      verdict_explanation: StoryboardVerdictExplanation | null;
      run_org_id: string | null;
    }>>();
    for (const row of result.rows) {
      if (!map.has(row.agent_url)) map.set(row.agent_url, []);
      map.get(row.agent_url)!.push(row);
    }
    return map;
  }

  // ----- Helpers -----

  /**
   * Resolve auth credentials for an agent from the owning organization's
   * saved tokens in agent_contexts. Only uses credentials from the org
   * that owns the agent (via member_profiles.agents), not arbitrary orgs.
   *
   * Returns the full `oauth` shape when a refresh token is saved so the
   * @adcp/sdk SDK can refresh on 401 instead of failing once the access
   * token drifts near expiry. Without a refresh token, returns the raw
   * access token as a bearer so callers surface a clear 401 from the agent
   * rather than sending no Authorization header at all.
   */
  async resolveOwnerAuth(
    agentUrl: string,
    checkpoint?: () => Promise<void>,
    onResolvedOrg?: (orgId: string) => void,
  ): Promise<ResolvedOwnerAuth | undefined> {
    try {
      await checkpoint?.();
      // Same as `hasOwnerAuth`: both halves resolve the agent by its
      // registry identity (#8322), and the join keeps the credential inside
      // the organization that saved it. `ORDER BY ac.updated_at` below
      // already decided between co-claiming orgs; the fold only enlarges the
      // candidate set to the other spelling of the same agent.
      const spellings = registryAgentUrlKeySpellings(agentUrl);
      const ownerAgents = agentIdentityContainment('mp.agents', agentUrl, 2);
      const result = await query(
        `SELECT ac.organization_id,
                ac.auth_token_encrypted, ac.auth_token_iv, ac.auth_type,
                ac.oauth_access_token_encrypted, ac.oauth_access_token_iv,
                ac.oauth_refresh_token_encrypted, ac.oauth_refresh_token_iv,
                ac.oauth_token_expires_at, ac.oauth_token_issuer,
                ac.oauth_client_id,
                ac.oauth_client_secret_encrypted, ac.oauth_client_secret_iv, ac.oauth_client_issuer,
                ac.oauth_cc_token_endpoint, ac.oauth_cc_client_id,
                ac.oauth_cc_client_secret_encrypted, ac.oauth_cc_client_secret_iv,
                ac.oauth_cc_scope, ac.oauth_cc_resource, ac.oauth_cc_audience, ac.oauth_cc_auth_method
         FROM agent_contexts ac
         JOIN member_profiles mp
           ON mp.workos_organization_id = ac.organization_id
         WHERE ac.agent_url = ANY($1::text[])
           AND ${ownerAgents.sql}
           AND (
             ac.auth_token_encrypted IS NOT NULL
             OR ac.oauth_access_token_encrypted IS NOT NULL
             OR (
               ac.oauth_cc_token_endpoint IS NOT NULL
               AND ac.oauth_cc_client_id IS NOT NULL
               AND ac.oauth_cc_client_secret_encrypted IS NOT NULL
             )
           )
         ORDER BY ac.updated_at DESC NULLS LAST
         LIMIT 1`,
        [spellings, ...ownerAgents.params],
      );

      await checkpoint?.();
      const row = result.rows[0];
      if (!row) return undefined;
      const resolved = <T extends ResolvedOwnerAuth>(auth: T): T => {
        onResolvedOrg?.(row.organization_id);
        return auth;
      };

      // Prefer static token when available
      if (row.auth_token_encrypted) {
        const token = decryptToken(row.auth_token_encrypted, row.auth_token_iv, row.organization_id);

        if (row.auth_type === 'basic') {
          const basic = decodeBasicCredentials(token);
          if (basic) return resolved(basic);
          logger.warn(
            { agentUrl, orgId: row.organization_id },
            'Ignoring malformed saved Basic auth credentials while resolving owner auth',
          );
        } else {
          return resolved({ type: 'bearer', token });
        }
      }

      if (row.oauth_access_token_encrypted && row.oauth_access_token_iv) {
        const accessToken = decryptToken(
          row.oauth_access_token_encrypted,
          row.oauth_access_token_iv,
          row.organization_id,
        );

        const refreshToken = row.oauth_refresh_token_encrypted && row.oauth_refresh_token_iv
          ? decryptToken(row.oauth_refresh_token_encrypted, row.oauth_refresh_token_iv, row.organization_id)
          : undefined;

        if (!refreshToken) {
          return resolved({ type: 'bearer', token: accessToken });
        }

        const tokens: Extract<ResolvedOwnerAuth, { type: 'oauth' }>['tokens'] = {
          access_token: accessToken,
          refresh_token: refreshToken,
          ...(row.oauth_token_issuer != null && { issuer: row.oauth_token_issuer }),
        };
        if (row.oauth_token_expires_at) {
          tokens.expires_at = new Date(row.oauth_token_expires_at).toISOString();
        }

        const oauth: Extract<ResolvedOwnerAuth, { type: 'oauth' }> = { type: 'oauth', tokens };
        if (row.oauth_client_id) {
          const client: NonNullable<Extract<ResolvedOwnerAuth, { type: 'oauth' }>['client']> = {
            client_id: row.oauth_client_id,
            ...(row.oauth_client_issuer != null && { issuer: row.oauth_client_issuer }),
          };
          if (row.oauth_client_secret_encrypted && row.oauth_client_secret_iv) {
            client.client_secret = decryptToken(
              row.oauth_client_secret_encrypted,
              row.oauth_client_secret_iv,
              row.organization_id,
            );
          }
          oauth.client = client;
        }
        return resolved(oauth);
      }

      if (
        row.oauth_cc_token_endpoint &&
        row.oauth_cc_client_id &&
        row.oauth_cc_client_secret_encrypted &&
        row.oauth_cc_client_secret_iv
      ) {
        const clientSecret = decryptToken(
          row.oauth_cc_client_secret_encrypted,
          row.oauth_cc_client_secret_iv,
          row.organization_id,
        );
        const credentials: Extract<ResolvedOwnerAuth, { type: 'oauth_client_credentials' }>['credentials'] = {
          token_endpoint: row.oauth_cc_token_endpoint,
          client_id: row.oauth_cc_client_id,
          client_secret: clientSecret,
        };
        if (row.oauth_cc_scope) credentials.scope = row.oauth_cc_scope;
        if (row.oauth_cc_resource) {
          const raw: string = row.oauth_cc_resource;
          if (raw.startsWith('v1a:')) {
            try {
              const parsed: unknown = JSON.parse(raw.slice(4));
              credentials.resource =
                Array.isArray(parsed) && parsed.every((e): e is string => typeof e === 'string')
                  ? parsed
                  : raw;
            } catch {
              credentials.resource = raw;
            }
          } else if (raw.startsWith('v1s:')) {
            credentials.resource = raw.slice(4);
          } else {
            // Untagged row (no v1a:/v1s: prefix) — treat as a legacy bare scalar.
            // json1: rows from an unreleased draft also fall here; that encoding
            // never reached main so there are no production array rows to preserve.
            credentials.resource = raw;
          }
        }
        if (row.oauth_cc_audience) credentials.audience = row.oauth_cc_audience;
        if (row.oauth_cc_auth_method === 'basic' || row.oauth_cc_auth_method === 'body') {
          credentials.auth_method = row.oauth_cc_auth_method;
        } else if (row.oauth_cc_auth_method !== null && row.oauth_cc_auth_method !== undefined) {
          // Drop values outside the SDK's accepted enum rather than poisoning
          // the return type — but log it. An unexpected value here means a
          // write path bypassed validation, which is a latent bug worth
          // surfacing before it spreads.
          logger.warn(
            { agentUrl, orgId: row.organization_id, value: row.oauth_cc_auth_method },
            'Dropped unrecognized oauth_cc_auth_method from agent_context',
          );
        }
        return resolved({ type: 'oauth_client_credentials', credentials });
      }

      return undefined;
    } catch (error) {
      if (isComplianceRefreshAccessFailure(error)) throw error;
      logger.warn({ err: error, agentUrl }, 'Could not resolve owner auth');
      return undefined;
    }
  }

  // ----- Verification Badges -----

  async upsertBadge(badge: {
    agent_url: string;
    role: BadgeRole;
    adcp_version: string;
    verified_specialisms: string[];
    verification_modes?: string[];
    verified_protocol_version?: string;
    verification_token?: string;
    token_expires_at?: Date;
    membership_org_id?: string;
    /** Badge-policy generation observed when this fan-out began. */
    expected_badge_generation?: string;
    /** True only for a full-suite attempt rebuilding a closed gate. */
    requalification_attempt?: boolean;
    grading_profile?: 'legacy' | 'spec';
    grading_policy_version?: string | null;
    grading_source_run_id?: string | null;
    grading_assessment_id?: string | null;
    grading_profile_revision?: string;
    /**
     * When the evidence behind this renewal was produced (the source run's
     * tested_at). renewed_at never moves backwards and never past now, so a
     * retried projection cannot hand out a fresh renewal window for old
     * evidence. Defaults to now.
     */
    evidence_at?: Date | null;
  }): Promise<AgentVerificationBadge | null> {
    const modes = badge.verification_modes ?? ['spec'];
    const client = await getClient();
    try {
      await client.query('BEGIN');
      await this.beforeCanonicalWrite?.(client, badge.agent_url);
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`verification-badge:${badge.agent_url}`],
      );
      const result = await client.query(
        `INSERT INTO agent_verification_badges (
        agent_url, role, adcp_version, verified_specialisms, verification_modes, verified_protocol_version,
        verification_token, token_expires_at, membership_org_id,
        status, verified_at, updated_at, grading_profile,
        grading_policy_version, grading_source_run_id, grading_assessment_id,
        grading_profile_revision, degraded_at, renewed_at
      )
      SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', NOW(), NOW(),
             $12, $13, $14, $15, $16, NULL, LEAST(COALESCE($17::timestamptz, NOW()), NOW())
      WHERE NOT EXISTS (
        SELECT 1
        FROM agent_registry_metadata
        WHERE agent_url = $1 AND compliance_opt_out = TRUE
      )
        AND (
          $10::bigint IS NULL
          OR (
            COALESCE((
              SELECT badge_requalification_generation
              FROM agent_registry_metadata
              WHERE agent_url = $1
            ), 0) = $10::bigint
            AND (
              $11::boolean = FALSE
              OR EXISTS (
                SELECT 1 FROM agent_registry_metadata
                WHERE agent_url = $1
                  AND compliance_opt_out = FALSE
                  AND badge_requalification_required = TRUE
                  AND badge_requalification_generation = $10::bigint
              )
            )
          )
        )
        AND COALESCE((
          SELECT revision FROM agent_grading_profiles
          WHERE agent_url = $1 AND role = $2 AND adcp_version = $3
        ), 0) = $16::bigint
        AND COALESCE((
          SELECT selected_profile FROM agent_grading_profiles
          WHERE agent_url = $1 AND role = $2 AND adcp_version = $3
        ), 'legacy') = $12
        AND (
          $14::uuid IS NULL
          OR $14::uuid = (
            SELECT latest.id FROM agent_compliance_runs latest
            WHERE latest.agent_url = $1
              AND latest.dry_run = FALSE
              AND latest.is_authoritative = TRUE
              AND latest.completeness = 'complete'
              AND latest.adcp_version ~ '^[1-9][0-9]*\.[0-9]+(\.[0-9]+)?$'
              AND split_part(latest.adcp_version, '.', 1) || '.' || split_part(latest.adcp_version, '.', 2) = $3
            ORDER BY latest.tested_at DESC, latest.id DESC
            LIMIT 1
          )
        )
      ON CONFLICT (agent_url, role, adcp_version) DO UPDATE SET
        verified_specialisms = $4,
        verification_modes = $5,
        verified_protocol_version = COALESCE($6, agent_verification_badges.verified_protocol_version),
        verification_token = $7,
        token_expires_at = $8,
        membership_org_id = COALESCE($9, agent_verification_badges.membership_org_id),
        status = 'active',
        verified_at = CASE WHEN agent_verification_badges.status = 'degraded' THEN NOW() ELSE agent_verification_badges.verified_at END,
        revoked_at = NULL,
        revocation_reason = NULL,
        grading_profile = $12,
        grading_policy_version = $13,
        grading_source_run_id = $14,
        grading_assessment_id = $15,
        grading_profile_revision = $16,
        degraded_at = NULL,
        renewed_at = GREATEST(
          agent_verification_badges.renewed_at,
          LEAST(COALESCE($17::timestamptz, NOW()), NOW())
        ),
        updated_at = NOW()
        RETURNING *`,
        [
          badge.agent_url,
          badge.role,
          badge.adcp_version,
          badge.verified_specialisms,
          modes,
          badge.verified_protocol_version ?? null,
          badge.verification_token ?? null,
          badge.token_expires_at ?? null,
          badge.membership_org_id ?? null,
          badge.expected_badge_generation ?? null,
          badge.requalification_attempt ?? false,
          badge.grading_profile ?? 'legacy',
          badge.grading_policy_version ?? null,
          badge.grading_source_run_id ?? null,
          badge.grading_assessment_id ?? null,
          badge.grading_profile_revision ?? '0',
          badge.evidence_at ?? null,
        ],
      );
      // The per-agent lock is shared with setComplianceOptOut. The metadata
      // predicate therefore observes the latest transition after the lock is
      // acquired and cannot commit a badge behind a concurrent revocation.
      await client.query('COMMIT');
      return (result.rows[0] as AgentVerificationBadge | undefined) ?? null;
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError) => {
        logger.warn({ err: rollbackError, agentUrl: badge.agent_url }, 'Badge upsert rollback failed');
      });
      throw error;
    } finally {
      client.release();
    }
  }

  async getBadgesForAgent(agentUrl: string): Promise<AgentVerificationBadge[]> {
    // Numeric sort on adcp_version: split MAJOR.MINOR and compare each
    // segment as int so '10.0' sorts above '3.0'. Text sort would
    // serve a stale older badge once the spec hits double-digit
    // major or minor numbers. CHECK constraint guarantees both
    // segments are valid integers.
    const result = await query(
      `SELECT b.*, g.spec_failure_since AS first_failing_spec_at
       FROM agent_verification_badges b
       LEFT JOIN agent_registry_metadata m ON m.agent_url = b.agent_url
       LEFT JOIN agent_grading_profiles g
         ON g.agent_url = b.agent_url AND g.role = b.role AND g.adcp_version = b.adcp_version
       WHERE b.agent_url = $1
         AND b.status IN ('active', 'degraded')
         AND COALESCE(m.compliance_opt_out, FALSE) = FALSE
         AND COALESCE(m.badge_requalification_required, FALSE) = FALSE
       ORDER BY split_part(b.adcp_version, '.', 1)::int DESC,
                split_part(b.adcp_version, '.', 2)::int DESC,
                b.role`,
      [agentUrl],
    );
    return result.rows as AgentVerificationBadge[];
  }

  /**
   * Returns the active badge for an agent+role at a specific AdCP version.
   * Stage 2 will use this when the heartbeat fans out per version. Stage 1
   * callers pass DEFAULT_BADGE_ADCP_VERSION.
   */
  async getActiveBadge(
    agentUrl: string,
    role: BadgeRole,
    adcpVersion: string,
  ): Promise<AgentVerificationBadge | null> {
    const result = await query(
      `SELECT b.*, g.spec_failure_since AS first_failing_spec_at
       FROM agent_verification_badges b
       LEFT JOIN agent_registry_metadata m ON m.agent_url = b.agent_url
       LEFT JOIN agent_grading_profiles g
         ON g.agent_url = b.agent_url AND g.role = b.role AND g.adcp_version = b.adcp_version
       WHERE b.agent_url = $1 AND b.role = $2 AND b.adcp_version = $3
         AND b.status IN ('active', 'degraded')
         AND COALESCE(m.compliance_opt_out, FALSE) = FALSE
         AND COALESCE(m.badge_requalification_required, FALSE) = FALSE`,
      [agentUrl, role, adcpVersion],
    );
    return (result.rows[0] as AgentVerificationBadge) ?? null;
  }

  /**
   * Returns the highest-version active badge for an agent+role.
   *
   * Powers the legacy `/badge/{role}.svg` URL — embedded badges in the
   * wild auto-upgrade to the most recent version the agent has earned
   * without changing the URL. The version-specific URL
   * `/badge/{role}/{version}.svg` (Stage 3) lets buyers pin a version.
   */
  async getHighestVersionActiveBadge(
    agentUrl: string,
    role: BadgeRole,
  ): Promise<AgentVerificationBadge | null> {
    // Numeric sort — see getBadgesForAgent comment.
    const result = await query(
      `SELECT b.*, g.spec_failure_since AS first_failing_spec_at
       FROM agent_verification_badges b
       LEFT JOIN agent_registry_metadata m ON m.agent_url = b.agent_url
       LEFT JOIN agent_grading_profiles g
         ON g.agent_url = b.agent_url AND g.role = b.role AND g.adcp_version = b.adcp_version
       WHERE b.agent_url = $1 AND b.role = $2
         AND b.status IN ('active', 'degraded')
         AND COALESCE(m.compliance_opt_out, FALSE) = FALSE
         AND COALESCE(m.badge_requalification_required, FALSE) = FALSE
       ORDER BY split_part(b.adcp_version, '.', 1)::int DESC,
                split_part(b.adcp_version, '.', 2)::int DESC
       LIMIT 1`,
      [agentUrl, role],
    );
    return (result.rows[0] as AgentVerificationBadge) ?? null;
  }

  async revokeBadge(
    agentUrl: string,
    role: BadgeRole,
    adcpVersion: string,
    reason: string,
    expectedGeneration?: string,
    gradingGuard?: BadgeGradingGuard,
  ): Promise<boolean> {
    if (expectedGeneration !== undefined || this.beforeCanonicalWrite) {
      const client = await getClient();
      try {
        await client.query('BEGIN');
        await this.beforeCanonicalWrite?.(client, agentUrl);
        await client.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`verification-badge:${agentUrl}`],
        );
        const result = await client.query(
          `UPDATE agent_verification_badges
           SET status = 'revoked', revoked_at = NOW(), revocation_reason = $4,
               grading_profile = COALESCE($7, grading_profile),
               grading_profile_revision = COALESCE($6::bigint, grading_profile_revision),
               grading_source_run_id = COALESCE($8::uuid, grading_source_run_id),
               grading_assessment_id = COALESCE($9::uuid, grading_assessment_id),
               grading_policy_version = COALESCE($10, grading_policy_version),
               verification_token = NULL, token_expires_at = NULL, updated_at = NOW()
           WHERE agent_url = $1 AND role = $2 AND adcp_version = $3
             AND status IN ('active', 'degraded')
             AND ($5::bigint IS NULL OR COALESCE((
               SELECT badge_requalification_generation
               FROM agent_registry_metadata WHERE agent_url = $1
             ), 0) = $5::bigint)
             AND ($6::bigint IS NULL OR COALESCE((
               SELECT revision FROM agent_grading_profiles
               WHERE agent_url = $1 AND role = $2 AND adcp_version = $3
             ), 0) = $6::bigint)
             AND ($7::text IS NULL OR COALESCE((
               SELECT selected_profile FROM agent_grading_profiles
               WHERE agent_url = $1 AND role = $2 AND adcp_version = $3
             ), 'legacy') = $7)
             AND ($8::uuid IS NULL OR $8::uuid = (
               SELECT latest.id FROM agent_compliance_runs latest
               WHERE latest.agent_url = $1 AND latest.dry_run = FALSE
                 AND latest.is_authoritative = TRUE AND latest.completeness = 'complete'
                 AND ($11::boolean OR (
                   latest.adcp_version ~ '^[1-9][0-9]*\.[0-9]+(\.[0-9]+)?$'
                   AND split_part(latest.adcp_version, '.', 1) || '.' || split_part(latest.adcp_version, '.', 2) = $3
                 ))
               ORDER BY latest.tested_at DESC, latest.id DESC LIMIT 1
             ))`,
          [agentUrl, role, adcpVersion, reason, expectedGeneration, gradingGuard?.revision ?? null, gradingGuard?.profile ?? null,
            gradingGuard?.sourceRunId ?? null, gradingGuard?.assessmentId ?? null, gradingGuard?.policyVersion ?? null,
            gradingGuard?.sourceRunScope === 'agent'],
        );
        await client.query('COMMIT');
        return (result.rowCount ?? 0) > 0;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }
    const result = await query(
      `UPDATE agent_verification_badges
       SET status = 'revoked', revoked_at = NOW(), revocation_reason = $4,
           grading_profile = COALESCE($6, grading_profile),
           grading_profile_revision = COALESCE($5::bigint, grading_profile_revision),
           grading_source_run_id = COALESCE($7::uuid, grading_source_run_id),
           grading_assessment_id = COALESCE($8::uuid, grading_assessment_id),
           grading_policy_version = COALESCE($9, grading_policy_version),
           verification_token = NULL, token_expires_at = NULL, updated_at = NOW()
       WHERE agent_url = $1 AND role = $2 AND adcp_version = $3 AND status IN ('active', 'degraded')
         AND ($5::bigint IS NULL OR COALESCE((
           SELECT revision FROM agent_grading_profiles
           WHERE agent_url = $1 AND role = $2 AND adcp_version = $3
         ), 0) = $5::bigint)
         AND ($6::text IS NULL OR COALESCE((
           SELECT selected_profile FROM agent_grading_profiles
           WHERE agent_url = $1 AND role = $2 AND adcp_version = $3
         ), 'legacy') = $6)
         AND ($7::uuid IS NULL OR $7::uuid = (
           SELECT latest.id FROM agent_compliance_runs latest
           WHERE latest.agent_url = $1 AND latest.dry_run = FALSE
             AND latest.is_authoritative = TRUE AND latest.completeness = 'complete'
             AND ($10::boolean OR (
               latest.adcp_version ~ '^[1-9][0-9]*\.[0-9]+(\.[0-9]+)?$'
               AND split_part(latest.adcp_version, '.', 1) || '.' || split_part(latest.adcp_version, '.', 2) = $3
             ))
           ORDER BY latest.tested_at DESC, latest.id DESC LIMIT 1
         ))`,
      [agentUrl, role, adcpVersion, reason, gradingGuard?.revision ?? null, gradingGuard?.profile ?? null,
        gradingGuard?.sourceRunId ?? null, gradingGuard?.assessmentId ?? null, gradingGuard?.policyVersion ?? null,
        gradingGuard?.sourceRunScope === 'agent'],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async revokeAllBadges(
    agentUrl: string,
    reason: string,
  ): Promise<Array<Pick<AgentVerificationBadge, 'role' | 'adcp_version'>>> {
    const result = await query(
      `UPDATE agent_verification_badges
       SET status = 'revoked', revoked_at = NOW(), revocation_reason = $2, updated_at = NOW()
       WHERE agent_url = $1 AND status IN ('active', 'degraded')
       RETURNING role, adcp_version`,
      [agentUrl, reason],
    );
    return result.rows as Array<Pick<AgentVerificationBadge, 'role' | 'adcp_version'>>;
  }

  /**
   * Best-effort fan-out cleanup that cannot revoke badges after monitoring was
   * re-enabled. The opt-out state is re-read under the shared badge lock.
   */
  async revokeAllBadgesIfOptedOut(
    agentUrl: string,
    reason: string,
  ): Promise<Array<Pick<AgentVerificationBadge, 'role' | 'adcp_version'>>> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      await this.beforeCanonicalWrite?.(client, agentUrl);
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`verification-badge:${agentUrl}`],
      );
      const metadataResult = await client.query(
        `SELECT 1 FROM agent_registry_metadata
         WHERE agent_url = $1 AND compliance_opt_out = TRUE`,
        [agentUrl],
      );
      if (metadataResult.rowCount !== 1) {
        await client.query('COMMIT');
        return [];
      }
      const result = await client.query(
        `UPDATE agent_verification_badges
         SET status = 'revoked', revoked_at = NOW(), revocation_reason = $2, updated_at = NOW()
         WHERE agent_url = $1 AND status IN ('active', 'degraded')
         RETURNING role, adcp_version`,
        [agentUrl, reason],
      );
      await client.query('COMMIT');
      return result.rows as Array<Pick<AgentVerificationBadge, 'role' | 'adcp_version'>>;
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError) => {
        logger.warn({ err: rollbackError, agentUrl }, 'Opted-out badge cleanup rollback failed');
      });
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Publish badge feed events only if each result still matches current badge
   * state. The shared per-agent lock orders these events against opt-out and
   * requalification transitions, preventing delayed notifications from
   * appending stale trust state after a newer transition.
   */
  async publishVerificationChangeEventsIfCurrent(
    agentUrl: string,
    issued: Array<{ role: string; adcp_version?: string }>,
    revoked: Array<{ role: string; reason: string; adcp_version?: string }>,
    actor: string,
  ): Promise<void> {
    if (issued.length === 0 && revoked.length === 0) return;
    const client = await getClient();
    try {
      await client.query('BEGIN');
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`verification-badge:${agentUrl}`],
      );
      // Folds spellings of the agent's registry identity, like the opt-out
      // gate above and the notifier's `isAgentPublic` (#8321/#8322).
      const visibilityResult = await client.query(
        `SELECT 1
         FROM member_profiles mp
         CROSS JOIN LATERAL jsonb_array_elements(mp.agents) agent
         WHERE agent->>'url' = ANY($1::text[]) AND agent->>'visibility' = 'public'
         LIMIT 1`,
        [registryAgentUrlKeySpellings(agentUrl)],
      );
      if (visibilityResult.rowCount !== 1) {
        await client.query('COMMIT');
        return;
      }

      for (const badge of issued) {
        const current = await client.query(
          `SELECT b.role, b.adcp_version, b.verified_specialisms, b.grading_profile,
                  COALESCE(m.badge_requalification_generation, 0)::text AS generation
           FROM agent_verification_badges b
           LEFT JOIN agent_registry_metadata m ON m.agent_url = b.agent_url
           WHERE b.agent_url = $1 AND b.role = $2
             AND ($3::text IS NULL OR b.adcp_version = $3)
             AND b.status IN ('active', 'degraded')
             AND COALESCE(m.compliance_opt_out, FALSE) = FALSE
             AND COALESCE(m.badge_requalification_required, FALSE) = FALSE
           ORDER BY split_part(b.adcp_version, '.', 1)::int DESC,
                    split_part(b.adcp_version, '.', 2)::int DESC
           LIMIT 1`,
          [agentUrl, badge.role, badge.adcp_version ?? null],
        );
        const row = current.rows[0];
        if (!row) continue;
        await catalogEventsDb.writeEvent({
          event_type: 'agent.verification_earned',
          entity_type: 'agent',
          entity_id: agentUrl,
          payload: {
            agent_url: agentUrl,
            role: row.role,
            adcp_version: row.adcp_version,
            verified_specialisms: row.verified_specialisms,
            grading_profile: row.grading_profile,
            badge_requalification_generation: row.generation,
          },
          actor,
        }, client);
      }

      for (const badge of revoked) {
        const current = await client.query(
          `SELECT b.role, b.adcp_version, b.grading_profile,
                  COALESCE(m.badge_requalification_generation, 0)::text AS generation
           FROM agent_verification_badges b
           LEFT JOIN agent_registry_metadata m ON m.agent_url = b.agent_url
           WHERE b.agent_url = $1 AND b.role = $2
             AND ($3::text IS NULL OR b.adcp_version = $3)
             AND b.status = 'revoked'
           ORDER BY split_part(b.adcp_version, '.', 1)::int DESC,
                    split_part(b.adcp_version, '.', 2)::int DESC
           LIMIT 1`,
          [agentUrl, badge.role, badge.adcp_version ?? null],
        );
        const row = current.rows[0];
        if (!row) continue;
        await catalogEventsDb.writeEvent({
          event_type: 'agent.verification_lost',
          entity_type: 'agent',
          entity_id: agentUrl,
          payload: {
            agent_url: agentUrl,
            role: row.role,
            adcp_version: row.adcp_version,
            reason: badge.reason,
            grading_profile: row.grading_profile,
            badge_requalification_generation: row.generation,
          },
          actor,
        }, client);
      }

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError) => {
        logger.warn({ err: rollbackError, agentUrl }, 'Verification event rollback failed');
      });
      throw error;
    } finally {
      client.release();
    }
  }

  async degradeBadge(
    agentUrl: string,
    role: BadgeRole,
    adcpVersion: string,
    expectedGeneration?: string,
    gradingGuard?: BadgeGradingGuard,
  ): Promise<boolean> {
    if (expectedGeneration !== undefined || this.beforeCanonicalWrite) {
      const client = await getClient();
      try {
        await client.query('BEGIN');
        await this.beforeCanonicalWrite?.(client, agentUrl);
        await client.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`verification-badge:${agentUrl}`],
        );
        const result = await client.query(
          `UPDATE agent_verification_badges
           SET status = 'degraded', degraded_at = COALESCE(degraded_at, NOW()),
               grading_profile = COALESCE($6, grading_profile),
               grading_profile_revision = COALESCE($5::bigint, grading_profile_revision),
               grading_source_run_id = COALESCE($7::uuid, grading_source_run_id),
               grading_assessment_id = COALESCE($8::uuid, grading_assessment_id),
               grading_policy_version = COALESCE($9, grading_policy_version),
               verification_token = NULL, token_expires_at = NULL, updated_at = NOW()
           WHERE agent_url = $1 AND role = $2 AND adcp_version = $3
             AND status = 'active'
             AND ($4::bigint IS NULL OR COALESCE((
               SELECT badge_requalification_generation
               FROM agent_registry_metadata WHERE agent_url = $1
             ), 0) = $4::bigint)
             AND ($5::bigint IS NULL OR COALESCE((
               SELECT revision FROM agent_grading_profiles
               WHERE agent_url = $1 AND role = $2 AND adcp_version = $3
             ), 0) = $5::bigint)
             AND ($6::text IS NULL OR COALESCE((
               SELECT selected_profile FROM agent_grading_profiles
               WHERE agent_url = $1 AND role = $2 AND adcp_version = $3
             ), 'legacy') = $6)
             AND ($7::uuid IS NULL OR $7::uuid = (
               SELECT latest.id FROM agent_compliance_runs latest
               WHERE latest.agent_url = $1 AND latest.dry_run = FALSE
                 AND latest.is_authoritative = TRUE AND latest.completeness = 'complete'
                 AND latest.adcp_version ~ '^[1-9][0-9]*\.[0-9]+(\.[0-9]+)?$'
                 AND split_part(latest.adcp_version, '.', 1) || '.' || split_part(latest.adcp_version, '.', 2) = $3
               ORDER BY latest.tested_at DESC, latest.id DESC LIMIT 1
             ))`,
          [agentUrl, role, adcpVersion, expectedGeneration, gradingGuard?.revision ?? null, gradingGuard?.profile ?? null,
            gradingGuard?.sourceRunId ?? null, gradingGuard?.assessmentId ?? null, gradingGuard?.policyVersion ?? null],
        );
        await client.query('COMMIT');
        return (result.rowCount ?? 0) > 0;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }
    const result = await query(
      `UPDATE agent_verification_badges
       SET status = 'degraded', degraded_at = COALESCE(degraded_at, NOW()),
           grading_profile = COALESCE($5, grading_profile),
           grading_profile_revision = COALESCE($4::bigint, grading_profile_revision),
           grading_source_run_id = COALESCE($6::uuid, grading_source_run_id),
           grading_assessment_id = COALESCE($7::uuid, grading_assessment_id),
           grading_policy_version = COALESCE($8, grading_policy_version),
           verification_token = NULL, token_expires_at = NULL, updated_at = NOW()
       WHERE agent_url = $1 AND role = $2 AND adcp_version = $3 AND status = 'active'
         AND ($4::bigint IS NULL OR COALESCE((
           SELECT revision FROM agent_grading_profiles
           WHERE agent_url = $1 AND role = $2 AND adcp_version = $3
         ), 0) = $4::bigint)
         AND ($5::text IS NULL OR COALESCE((
           SELECT selected_profile FROM agent_grading_profiles
           WHERE agent_url = $1 AND role = $2 AND adcp_version = $3
         ), 'legacy') = $5)
         AND ($6::uuid IS NULL OR $6::uuid = (
           SELECT latest.id FROM agent_compliance_runs latest
           WHERE latest.agent_url = $1 AND latest.dry_run = FALSE
             AND latest.is_authoritative = TRUE AND latest.completeness = 'complete'
             AND latest.adcp_version ~ '^[1-9][0-9]*\.[0-9]+(\.[0-9]+)?$'
             AND split_part(latest.adcp_version, '.', 1) || '.' || split_part(latest.adcp_version, '.', 2) = $3
           ORDER BY latest.tested_at DESC, latest.id DESC LIMIT 1
         ))`,
      [agentUrl, role, adcpVersion, gradingGuard?.revision ?? null, gradingGuard?.profile ?? null,
        gradingGuard?.sourceRunId ?? null, gradingGuard?.assessmentId ?? null, gradingGuard?.policyVersion ?? null],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Agents holding a badge the stale-badge sweep would change: an active badge
   * not renewed within `renewalWindowDays`, or such a badge already degraded
   * for at least `degradedGraceHours`, or a badge degraded that long while the
   * agent's card is published as not graded (status 'unknown', which only
   * publishNotGraded writes). Opted-out and requalification-gated agents are
   * left to those flows, which own their badges.
   */
  async listAgentsWithStaleBadges(options: {
    renewalWindowDays: number;
    degradedGraceHours: number;
    limit: number;
  }): Promise<string[]> {
    const result = await query<{ agent_url: string }>(
      `SELECT DISTINCT b.agent_url
       FROM agent_verification_badges b
       LEFT JOIN agent_registry_metadata m ON m.agent_url = b.agent_url
       LEFT JOIN agent_compliance_status s ON s.agent_url = b.agent_url
       WHERE (
           (b.renewed_at < NOW() - make_interval(days => $1::int)
             AND (
               b.status = 'active'
               OR (b.status = 'degraded'
                 AND COALESCE(b.degraded_at, b.updated_at) <= NOW() - make_interval(hours => $2::int))
             ))
           OR (b.status = 'degraded' AND s.status = 'unknown'
             AND COALESCE(b.degraded_at, b.updated_at) <= NOW() - make_interval(hours => $2::int))
         )
         AND COALESCE(m.compliance_opt_out, FALSE) = FALSE
         AND COALESCE(m.badge_requalification_required, FALSE) = FALSE
       ORDER BY b.agent_url
       LIMIT $3`,
      [options.renewalWindowDays, options.degradedGraceHours, options.limit],
    );
    return result.rows.map(row => row.agent_url);
  }

  /**
   * Expire one agent's stale badges: revoke a badge that has gone
   * `renewalWindowDays` without renewal and has been degraded for at least
   * `degradedGraceHours`, then degrade an active badge past the same line.
   *
   * A badge degraded for `degradedGraceHours` is also revoked, however
   * recently it was renewed, while the agent's card is published as not
   * graded: a not-graded run (publishNotGraded) degraded it, or found it
   * degraded, and no run has graded the agent since. That is the failing
   * run's 48-hour grace for a run that cannot grade anything, so no later
   * run would ever revoke it. It takes `notGradedRevocationReason`; a badge
   * past both lines keeps `revocationReason`.
   *
   * Runs under the per-agent badge lock shared with issuance, renewal, opt-out
   * and profile selection, and re-checks every predicate after acquiring it,
   * so a renewal that commits first wins and a second sweep finds nothing to
   * do. Only rows this call changed are returned.
   *
   * An agent whose full suite is running right now (a heartbeat or owner
   * refresh holds its `compliance-agent-execution` session lock) is skipped:
   * that run's badge fan-out read the badges before this sweep could change
   * them, and would silently re-issue a badge the sweep had just revoked. The
   * next sweep after the suite finishes picks the agent up.
   */
  async expireStaleBadges(agentUrl: string, options: {
    renewalWindowDays: number;
    degradedGraceHours: number;
    revocationReason: string;
    notGradedRevocationReason: string;
  }): Promise<{
    degraded: Array<Pick<AgentVerificationBadge, 'role' | 'adcp_version'>>;
    revoked: Array<Pick<AgentVerificationBadge, 'role' | 'adcp_version'> & { reason: string }>;
  }> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      await this.beforeCanonicalWrite?.(client, agentUrl);
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`verification-badge:${agentUrl}`],
      );
      const suiteRunning = await client.query<{ running: boolean }>(
        `SELECT EXISTS (
           SELECT 1
           FROM pg_locks l
           CROSS JOIN (SELECT hashtextextended($1, 0) AS k) h
           WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
             AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
             AND l.classid = ((h.k >> 32) & 4294967295)::oid
             AND l.objid = (h.k & 4294967295)::oid
         ) AS running`,
        [`compliance-agent-execution:${agentUrl}`],
      );
      if (suiteRunning.rows[0]?.running) {
        await client.query('COMMIT');
        return { degraded: [], revoked: [] };
      }
      const monitored = `NOT EXISTS (
        SELECT 1 FROM agent_registry_metadata m
        WHERE m.agent_url = $1
          AND (m.compliance_opt_out = TRUE OR m.badge_requalification_required = TRUE)
      )`;
      // Revoke before degrading so a badge this call degrades is never also
      // revoked by it: its degraded grace starts now.
      const revoked = await client.query<Pick<AgentVerificationBadge, 'role' | 'adcp_version'> & { reason: string }>(
        `UPDATE agent_verification_badges
         SET status = 'revoked', revoked_at = NOW(),
             revocation_reason = CASE WHEN renewed_at < NOW() - make_interval(days => $2::int)
               THEN $4 ELSE $5 END,
             verification_token = NULL, token_expires_at = NULL, updated_at = NOW()
         WHERE agent_url = $1 AND status = 'degraded'
           AND COALESCE(degraded_at, updated_at) <= NOW() - make_interval(hours => $3::int)
           AND (
             renewed_at < NOW() - make_interval(days => $2::int)
             OR EXISTS (
               SELECT 1 FROM agent_compliance_status s
               WHERE s.agent_url = $1 AND s.status = 'unknown'
             )
           )
           AND ${monitored}
         RETURNING role, adcp_version, revocation_reason AS reason`,
        [agentUrl, options.renewalWindowDays, options.degradedGraceHours, options.revocationReason,
          options.notGradedRevocationReason],
      );
      const degraded = await client.query(
        `UPDATE agent_verification_badges
         SET status = 'degraded', degraded_at = COALESCE(degraded_at, NOW()),
             verification_token = NULL, token_expires_at = NULL, updated_at = NOW()
         WHERE agent_url = $1 AND status = 'active'
           AND renewed_at < NOW() - make_interval(days => $2::int)
           AND ${monitored}
         RETURNING role, adcp_version`,
        [agentUrl, options.renewalWindowDays],
      );
      await client.query('COMMIT');
      return {
        degraded: degraded.rows as Array<Pick<AgentVerificationBadge, 'role' | 'adcp_version'>>,
        revoked: revoked.rows,
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async bulkGetActiveBadges(agentUrls: string[]): Promise<Map<string, AgentVerificationBadge[]>> {
    if (agentUrls.length === 0) return new Map();
    // Numeric sort — see getBadgesForAgent comment.
    const result = await query(
      `SELECT b.* FROM agent_verification_badges b
       LEFT JOIN agent_registry_metadata m ON m.agent_url = b.agent_url
       WHERE b.agent_url = ANY($1)
         AND b.status IN ('active', 'degraded')
         AND COALESCE(m.compliance_opt_out, FALSE) = FALSE
         AND COALESCE(m.badge_requalification_required, FALSE) = FALSE
       ORDER BY b.agent_url,
                split_part(adcp_version, '.', 1)::int DESC,
                split_part(adcp_version, '.', 2)::int DESC,
                role`,
      [agentUrls],
    );
    const map = new Map<string, AgentVerificationBadge[]>();
    for (const row of result.rows) {
      const badges = map.get(row.agent_url) || [];
      badges.push(row as AgentVerificationBadge);
      map.set(row.agent_url, badges);
    }
    return map;
  }

  async getVerifiedAgentsByRole(role: BadgeRole): Promise<AgentVerificationBadge[]> {
    // Numeric sort — see getBadgesForAgent comment.
    const result = await query(
      `SELECT b.* FROM agent_verification_badges b
       LEFT JOIN agent_registry_metadata m ON m.agent_url = b.agent_url
       WHERE b.role = $1
         AND b.status IN ('active', 'degraded')
         AND COALESCE(m.compliance_opt_out, FALSE) = FALSE
         AND COALESCE(m.badge_requalification_required, FALSE) = FALSE
       ORDER BY split_part(adcp_version, '.', 1)::int DESC,
                split_part(adcp_version, '.', 2)::int DESC,
                verified_at DESC`,
      [role],
    );
    return result.rows as AgentVerificationBadge[];
  }

  private computeStatus(overallRunStatus: OverallRunStatus): ComplianceStatus {
    switch (overallRunStatus) {
      case 'passing': return 'passing';
      case 'partial': return 'degraded';
      case 'failing': return 'failing';
      default: return 'unknown';
    }
  }
}
