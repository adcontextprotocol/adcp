/**
 * Database layer for Addie escalations
 * Tracks requests that Addie escalates to human admins
 */

import { query } from './client.js';
import type { PoolClient } from 'pg';
import { createLogger } from '../logger.js';
import { redactSupportSecrets } from '../services/support-redaction.js';

const logger = createLogger('escalation-db');

// ============== Types ==============

export type EscalationCategory =
  | 'capability_gap'
  | 'needs_human_action'
  | 'complex_request'
  | 'sensitive_topic'
  | 'other';

export type EscalationPriority = 'low' | 'normal' | 'high' | 'urgent';

export type EscalationStatus =
  | 'open'
  | 'acknowledged'
  | 'in_progress'
  | 'resolved'
  | 'wont_do'
  | 'expired';

export interface Escalation {
  id: number;
  thread_id: string | null;
  message_id: string | null;
  slack_user_id: string | null;
  workos_user_id: string | null;
  user_display_name: string | null;
  user_email: string | null;
  user_slack_handle: string | null;
  category: EscalationCategory;
  priority: EscalationPriority;
  summary: string;
  original_request: string | null;
  addie_context: string | null;
  notification_channel_id: string | null;
  notification_claimed_at: Date | null;
  notification_sent_at: Date | null;
  notification_message_ts: string | null;
  status: EscalationStatus;
  resolved_by: string | null;
  resolved_at: Date | null;
  resolution_notes: string | null;
  /** Optional: the perspective this escalation is about. Approving the
   *  perspective auto-resolves this escalation. */
  perspective_id: string | null;
  /** Optional: denormalized slug for easy admin display without a join. */
  perspective_slug: string | null;
  /** Set when a triage suggestion filed a GitHub issue for this escalation. */
  github_issue_url: string | null;
  github_issue_number: number | null;
  github_issue_repo: string | null;
  /** Optional collapse key for operational escalations — repeat occurrences
   *  with the same key are folded into the existing open escalation rather
   *  than creating a new one. See `createEscalation` and migration 459. */
  dedup_key: string | null;
  /** Last time the SLA enforcement job re-surfaced this escalation to admins. */
  sla_admin_last_notified_at: Date | null;
  /** Last time the SLA enforcement job wrote a requester-visible follow-up. */
  sla_requester_last_notified_at: Date | null;
  /** Count of SLA follow-up cycles that touched this escalation. */
  sla_follow_up_count: number;
  created_at: Date;
  updated_at: Date;
}

/**
 * Row shape returned by `listEscalationsForSlaEnforcement`: the escalation plus
 * the history the SLA job needs to pace its re-surfaces.
 */
export interface EscalationSlaCandidate extends Escalation {
  /** Latest admin-authored row in addie_escalation_updates, if any. */
  sla_last_admin_update_at: Date | null;
  /** Requester-visible "still open" notes the SLA job has posted so far. */
  sla_requester_note_count: number;
  /** When the most recent of those notes was posted. */
  sla_requester_last_note_at: Date | null;
}

/**
 * Opening sentence of the requester-visible SLA note. The SLA job counts prior
 * notes by this prefix, so it must stay stable across copy edits.
 */
export const ESCALATION_SLA_REQUESTER_NOTE_PREFIX = 'This support request is still open';

export interface EscalationUpdate {
  id: number;
  escalation_id: number;
  author_type: 'requester' | 'admin' | 'system';
  author_user_id: string | null;
  body: string;
  visible_to_requester: boolean;
  created_at: Date;
}

export interface EscalationInput {
  thread_id?: string;
  message_id?: string;
  slack_user_id?: string;
  workos_user_id?: string;
  user_display_name?: string;
  user_email?: string;
  user_slack_handle?: string;
  category: EscalationCategory;
  priority?: EscalationPriority;
  summary: string;
  original_request?: string;
  addie_context?: string;
  perspective_id?: string;
  perspective_slug?: string;
  /** Collapse key for operational escalations. If an open / acknowledged /
   *  in-progress escalation already exists with the same key, the insert
   *  is a no-op and `createEscalation` returns the existing row. */
  dedup_key?: string;
}

export interface EscalationSlaState {
  age_hours: number;
  hours_since_update: number;
  needs_follow_up: boolean;
  label: string | null;
  threshold_hours: number | null;
}

export interface EscalationFilters {
  status?: EscalationStatus;
  category?: EscalationCategory;
  limit?: number;
  offset?: number;
}

// ============== Escalation Operations ==============

const ACTIVE_ESCALATION_STATUSES = new Set<EscalationStatus>([
  'open',
  'acknowledged',
  'in_progress',
]);

function hoursBetween(start: Date | string | null | undefined, end: Date): number {
  if (!start) return 0;
  const startMs = new Date(start).getTime();
  if (!Number.isFinite(startMs)) return 0;
  return Math.max(0, Math.round(((end.getTime() - startMs) / (60 * 60 * 1000)) * 10) / 10);
}

export function describeEscalationSla(
  escalation: Pick<Escalation, 'status' | 'priority' | 'created_at' | 'updated_at'>,
  now = new Date(),
): EscalationSlaState {
  const ageHours = hoursBetween(escalation.created_at, now);
  const hoursSinceUpdate = hoursBetween(escalation.updated_at, now);

  if (!ACTIVE_ESCALATION_STATUSES.has(escalation.status)) {
    return {
      age_hours: ageHours,
      hours_since_update: hoursSinceUpdate,
      needs_follow_up: false,
      label: null,
      threshold_hours: null,
    };
  }

  if (escalation.status === 'open') {
    const threshold = escalation.priority === 'urgent' ? 4 : 24;
    return {
      age_hours: ageHours,
      hours_since_update: hoursSinceUpdate,
      needs_follow_up: ageHours >= threshold,
      label: ageHours >= threshold ? 'Needs pickup' : null,
      threshold_hours: threshold,
    };
  }

  return {
    age_hours: ageHours,
    hours_since_update: hoursSinceUpdate,
    needs_follow_up: hoursSinceUpdate >= 24,
    label: hoursSinceUpdate >= 24 ? 'Needs update' : null,
    threshold_hours: 24,
  };
}

/**
 * Create a new escalation. If `dedup_key` is set and an open, acknowledged,
 * or in-progress escalation already exists with the same key, returns that
 * existing row instead of creating a new one. Migration 459 backs this with
 * a partial unique index, so concurrent inserts from a race are caught at
 * the DB layer too.
 */
export async function createEscalation(input: EscalationInput): Promise<Escalation> {
  if (input.dedup_key) {
    const existing = await readOpenEscalationByDedupKey(input.dedup_key);
    if (existing) return existing;
  }

  const summary = redactSupportSecrets(input.summary) ?? input.summary;
  const originalRequest = redactSupportSecrets(input.original_request);
  const addieContext = redactSupportSecrets(input.addie_context);

  try {
    const result = await query<Escalation>(
      `INSERT INTO addie_escalations (
        thread_id, message_id, slack_user_id, workos_user_id, user_display_name,
        user_email, user_slack_handle,
        category, priority, summary, original_request, addie_context,
        perspective_id, perspective_slug, dedup_key
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
      RETURNING *`,
      [
        input.thread_id || null,
        input.message_id || null,
        input.slack_user_id || null,
        input.workos_user_id || null,
        input.user_display_name || null,
        input.user_email || null,
        input.user_slack_handle || null,
        input.category,
        input.priority || 'normal',
        summary,
        originalRequest || null,
        addieContext || null,
        input.perspective_id || null,
        input.perspective_slug || null,
        input.dedup_key || null,
      ]
    );
    return result.rows[0];
  } catch (err) {
    // Race: another caller inserted the same dedup_key between our SELECT
    // and INSERT. The partial unique index from migration 459 raised 23505;
    // re-read and return the row that won.
    if (input.dedup_key && (err as { code?: string })?.code === '23505') {
      const existing = await readOpenEscalationByDedupKey(input.dedup_key);
      if (existing) return existing;
    }
    throw err;
  }
}

async function readOpenEscalationByDedupKey(dedupKey: string): Promise<Escalation | null> {
  const result = await query<Escalation>(
    `SELECT * FROM addie_escalations
     WHERE dedup_key = $1
       AND status IN ('open', 'acknowledged', 'in_progress')
     LIMIT 1`,
    [dedupKey],
  );
  return result.rows[0] ?? null;
}

/**
 * Auto-resolve any open escalations linked to the given perspective.
 *
 * Called after a reviewer approves a perspective — the draft Addie filed
 * about that post is no longer relevant, so the escalation queue cleans
 * itself up. Returns the ids of the escalations that were resolved so
 * the caller can log or notify.
 *
 * Only touches `status = 'open'` escalations; acknowledged / in_progress
 * ones are left alone since a human may be actively working them.
 */
export async function resolveEscalationsForPerspective(
  perspectiveId: string,
  resolvedBy: string,
  notes: string,
  client?: Pick<PoolClient, 'query'>
): Promise<number[]> {
  const sql = `UPDATE addie_escalations
               SET status = 'resolved',
                   resolved_by = $2,
                   resolved_at = NOW(),
                   resolution_notes = $3,
                   updated_at = NOW()
               WHERE perspective_id = $1 AND status = 'open'
               RETURNING id`;
  const params = [perspectiveId, resolvedBy, notes];
  const result = client
    ? await client.query<{ id: number }>(sql, params)
    : await query<{ id: number }>(sql, params);
  return result.rows.map(r => r.id);
}

/**
 * Get a single escalation by ID
 */
export async function getEscalation(id: number): Promise<Escalation | null> {
  const result = await query<Escalation>(
    `SELECT * FROM addie_escalations WHERE id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

/**
 * List escalations with optional filters
 */
export async function listEscalations(filters: EscalationFilters = {}): Promise<Escalation[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  let paramIndex = 1;

  if (filters.status) {
    conditions.push(`status = $${paramIndex++}`);
    params.push(filters.status);
  }

  if (filters.category) {
    conditions.push(`category = $${paramIndex++}`);
    params.push(filters.category);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = filters.limit || 50;
  const offset = filters.offset || 0;

  // Assign parameter indexes explicitly for clarity
  const limitParamIndex = paramIndex++;
  const offsetParamIndex = paramIndex;
  params.push(limit, offset);

  const result = await query<Escalation>(
    `SELECT * FROM addie_escalations
     ${whereClause}
     ORDER BY
       CASE priority
         WHEN 'urgent' THEN 1
         WHEN 'high' THEN 2
         WHEN 'normal' THEN 3
         WHEN 'low' THEN 4
       END,
       created_at DESC, id DESC
     LIMIT $${limitParamIndex} OFFSET $${offsetParamIndex}`,
    params
  );
  return result.rows;
}

/**
 * Count escalations with filters (for pagination)
 */
export async function countEscalations(
  filters: Omit<EscalationFilters, 'limit' | 'offset'> = {}
): Promise<number> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  let paramIndex = 1;

  if (filters.status) {
    conditions.push(`status = $${paramIndex++}`);
    params.push(filters.status);
  }

  if (filters.category) {
    conditions.push(`category = $${paramIndex++}`);
    params.push(filters.category);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const result = await query<{ count: string }>(
    `SELECT COUNT(*) as count FROM addie_escalations ${whereClause}`,
    params
  );
  return parseInt(result.rows[0]?.count || '0', 10);
}

/**
 * Get open escalations count by category
 */
export async function getEscalationStats(): Promise<{
  open: number;
  resolved_today: number;
  needs_follow_up: number;
  by_category: Record<string, number>;
}> {
  const [openCount, resolvedToday, needsFollowUp, byCategory] = await Promise.all([
    query<{ count: string }>(
      `SELECT COUNT(*) as count FROM addie_escalations WHERE status = 'open'`
    ),
    query<{ count: string }>(
      `SELECT COUNT(*) as count FROM addie_escalations
       WHERE status = 'resolved' AND resolved_at > NOW() - INTERVAL '24 hours'`
    ),
    query<{ count: string }>(
      `SELECT COUNT(*) as count FROM addie_escalations
       WHERE status IN ('open', 'acknowledged', 'in_progress')
         AND (
           (status = 'open' AND priority = 'urgent' AND created_at <= NOW() - INTERVAL '4 hours')
           OR (status = 'open' AND priority <> 'urgent' AND created_at <= NOW() - INTERVAL '24 hours')
           OR (status IN ('acknowledged', 'in_progress') AND updated_at <= NOW() - INTERVAL '24 hours')
         )`
    ),
    query<{ category: string; count: string }>(
      `SELECT category, COUNT(*) as count FROM addie_escalations
       WHERE status = 'open'
       GROUP BY category`
    ),
  ]);

  const byCategoryMap: Record<string, number> = {};
  for (const row of byCategory.rows) {
    byCategoryMap[row.category] = parseInt(row.count, 10);
  }

  return {
    open: parseInt(openCount.rows[0]?.count || '0', 10),
    resolved_today: parseInt(resolvedToday.rows[0]?.count || '0', 10),
    needs_follow_up: parseInt(needsFollowUp.rows[0]?.count || '0', 10),
    by_category: byCategoryMap,
  };
}

/**
 * Update escalation status
 */
export async function updateEscalationStatus(
  id: number,
  status: EscalationStatus,
  resolvedBy?: string,
  notes?: string
): Promise<Escalation | null> {
  const isResolved = status === 'resolved' || status === 'wont_do' || status === 'expired';

  const result = await query<Escalation>(
    `UPDATE addie_escalations
     SET status = $2,
         resolved_by = CASE WHEN $3::text IS NOT NULL THEN $3 ELSE resolved_by END,
         resolved_at = CASE WHEN $4 THEN NOW() ELSE resolved_at END,
         resolution_notes = CASE WHEN $5::text IS NOT NULL THEN $5 ELSE resolution_notes END,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [id, status, resolvedBy || null, isResolved, notes || null]
  );
  return result.rows[0] || null;
}

/**
 * Let the requester close their own active escalation from the dashboard.
 * Internal/admin-only fields stay hidden; this only changes status.
 */
export async function resolveEscalationForUser(
  id: number,
  workosUserId: string,
  slackUserId: string | null | undefined,
  notes?: string,
): Promise<Escalation | null> {
  const resolutionNotes = notes?.trim()
    ? `Closed by requester: ${notes.trim()}`
    : 'Closed by requester from dashboard.';

  const result = await query<Escalation>(
    `UPDATE addie_escalations
     SET status = 'resolved',
         resolved_by = $2,
         resolved_at = NOW(),
         resolution_notes = $4,
         updated_at = NOW()
     WHERE id = $1
       AND (workos_user_id = $2 OR ($3::text IS NOT NULL AND slack_user_id = $3))
       AND status IN ('open', 'acknowledged', 'in_progress')
     RETURNING *`,
    [id, workosUserId, slackUserId || null, resolutionNotes],
  );
  return result.rows[0] || null;
}

export async function addRequesterEscalationUpdate(
  escalationId: number,
  workosUserId: string,
  slackUserId: string | null | undefined,
  body: string,
): Promise<EscalationUpdate | null> {
  const note = body.trim();
  if (!note) return null;

  const result = await query<EscalationUpdate>(
    `WITH owned AS (
     SELECT id
     FROM addie_escalations
     WHERE id = $1
         AND (workos_user_id = $2 OR ($3::text IS NOT NULL AND slack_user_id = $3))
         AND status IN ('open', 'acknowledged', 'in_progress')
     )
     INSERT INTO addie_escalation_updates
       (escalation_id, author_type, author_user_id, body, visible_to_requester)
     SELECT id, 'requester', $2, $4, TRUE
     FROM owned
     RETURNING *`,
    [escalationId, workosUserId, slackUserId || null, note],
  );

  return result.rows[0] || null;
}

export async function addSystemEscalationUpdate(
  escalationId: number,
  body: string,
  visibleToRequester = false,
): Promise<EscalationUpdate | null> {
  const note = body.trim();
  if (!note) return null;

  const result = await query<EscalationUpdate>(
    `INSERT INTO addie_escalation_updates
       (escalation_id, author_type, author_user_id, body, visible_to_requester)
     SELECT id, 'system', NULL, $2, $3
     FROM addie_escalations
     WHERE id = $1
       AND status IN ('open', 'acknowledged', 'in_progress')
     RETURNING *`,
    [escalationId, note, visibleToRequester],
  );

  return result.rows[0] || null;
}

export async function listPublicEscalationUpdates(
  escalationIds: number[],
): Promise<Record<number, EscalationUpdate[]>> {
  if (escalationIds.length === 0) return {};

  const result = await query<EscalationUpdate>(
    `SELECT *
     FROM addie_escalation_updates
     WHERE escalation_id = ANY($1::int[])
       AND visible_to_requester = TRUE
     ORDER BY escalation_id ASC, created_at ASC`,
    [escalationIds],
  );

  const byEscalation: Record<number, EscalationUpdate[]> = {};
  for (const update of result.rows) {
    if (!byEscalation[update.escalation_id]) byEscalation[update.escalation_id] = [];
    byEscalation[update.escalation_id].push(update);
  }
  return byEscalation;
}

/**
 * Active escalations past their SLA (same thresholds as
 * `describeEscalationSla`), with the history the SLA job paces on. Cadence
 * decisions — first crossing, weekly repeats, the requester-note cap, admin
 * updates resetting the clock — live in the job, so this returns every
 * overdue row rather than pre-filtering on cooldowns.
 */
export async function listEscalationsForSlaEnforcement(
  limit = 500,
  now: Date = new Date(),
): Promise<EscalationSlaCandidate[]> {
  const result = await query<EscalationSlaCandidate>(
    `SELECT e.*,
            s.admin_last_notified_at AS sla_admin_last_notified_at,
            s.requester_last_notified_at AS sla_requester_last_notified_at,
            COALESCE(s.follow_up_count, 0) AS sla_follow_up_count,
            admin_updates.last_admin_update_at AS sla_last_admin_update_at,
            COALESCE(requester_notes.note_count, 0) AS sla_requester_note_count,
            requester_notes.last_note_at AS sla_requester_last_note_at
     FROM addie_escalations e
     LEFT JOIN addie_escalation_sla_notifications s ON s.escalation_id = e.id
     LEFT JOIN LATERAL (
       SELECT MAX(u.created_at) AS last_admin_update_at
       FROM addie_escalation_updates u
       WHERE u.escalation_id = e.id
         AND u.author_type = 'admin'
     ) admin_updates ON TRUE
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int AS note_count, MAX(u.created_at) AS last_note_at
       FROM addie_escalation_updates u
       WHERE u.escalation_id = e.id
         AND u.author_type = 'system'
         AND u.visible_to_requester = TRUE
         AND left(u.body, length($3)) = $3
     ) requester_notes ON TRUE
     WHERE e.status IN ('open', 'acknowledged', 'in_progress')
       AND (
         (
           e.status = 'open'
           AND (
             (e.priority = 'urgent' AND e.created_at <= $2::timestamptz - INTERVAL '4 hours')
             OR (e.priority <> 'urgent' AND e.created_at <= $2::timestamptz - INTERVAL '24 hours')
           )
         )
         OR (
           e.status IN ('acknowledged', 'in_progress')
           AND e.updated_at <= $2::timestamptz - INTERVAL '24 hours'
         )
       )
     ORDER BY
       CASE e.priority
         WHEN 'urgent' THEN 1
         WHEN 'high' THEN 2
         WHEN 'normal' THEN 3
         WHEN 'low' THEN 4
       END,
       e.created_at ASC
     LIMIT $1`,
    [limit, now.toISOString(), ESCALATION_SLA_REQUESTER_NOTE_PREFIX],
  );
  return result.rows;
}

export async function markEscalationSlaNotified(
  id: number,
  options: { admin?: boolean; requester?: boolean },
): Promise<void> {
  if (!options.admin && !options.requester) return;

  await query(
    `INSERT INTO addie_escalation_sla_notifications (
       escalation_id,
       admin_last_notified_at,
       requester_last_notified_at,
       follow_up_count
     )
     VALUES (
       $1,
       CASE WHEN $2 THEN NOW() ELSE NULL END,
       CASE WHEN $3 THEN NOW() ELSE NULL END,
       1
     )
     ON CONFLICT (escalation_id) DO UPDATE
       SET admin_last_notified_at = CASE
             WHEN $2 THEN NOW()
             ELSE addie_escalation_sla_notifications.admin_last_notified_at
           END,
           requester_last_notified_at = CASE
             WHEN $3 THEN NOW()
             ELSE addie_escalation_sla_notifications.requester_last_notified_at
           END,
           follow_up_count = addie_escalation_sla_notifications.follow_up_count + 1`,
    [id, options.admin === true, options.requester === true],
  );
}

/**
 * Record a filed GitHub issue on an escalation. Called from the
 * accept-as-file-issue flow in addie-admin so admins see the link
 * on the escalations dashboard and later triage runs know to skip.
 */
export async function setEscalationGithubIssue(
  id: number,
  url: string,
  number: number,
  repo: string,
): Promise<Escalation | null> {
  const result = await query<Escalation>(
    `UPDATE addie_escalations
     SET github_issue_url = $2,
         github_issue_number = $3,
         github_issue_repo = $4,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [id, url, number, repo],
  );
  return result.rows[0] ?? null;
}

/**
 * Atomically claim the right to send an escalation's initial notification.
 * Claims expire so a worker crash before Slack delivery does not suppress
 * notifications forever. `notification_sent_at` remains reserved for
 * confirmed delivery because it drives the admin UI's "Team notified" state.
 */
export async function claimEscalationNotification(id: number): Promise<boolean> {
  const result = await query<{ id: number }>(
    `UPDATE addie_escalations
     SET notification_claimed_at = NOW(),
         updated_at = NOW()
     WHERE id = $1
       AND notification_sent_at IS NULL
       AND (
         notification_claimed_at IS NULL
         OR notification_claimed_at < NOW() - INTERVAL '15 minutes'
       )
     RETURNING id`,
    [id],
  );
  return result.rows.length === 1;
}

/**
 * Release a notification claim when delivery definitely did not happen so a
 * later invariant run can retry. Once a Slack message timestamp exists, the
 * claim is never cleared.
 */
export async function releaseEscalationNotificationClaim(id: number): Promise<void> {
  await query(
    `UPDATE addie_escalations
     SET notification_claimed_at = NULL,
         updated_at = NOW()
     WHERE id = $1
       AND notification_sent_at IS NULL
       AND notification_message_ts IS NULL`,
    [id],
  );
}

/**
 * Mark notification as sent
 */
export async function markNotificationSent(
  id: number,
  channelId: string,
  messageTs: string
): Promise<void> {
  await query(
    `UPDATE addie_escalations
     SET notification_channel_id = $2,
         notification_claimed_at = NULL,
         notification_sent_at = NOW(),
         notification_message_ts = $3,
         updated_at = NOW()
     WHERE id = $1`,
    [id, channelId, messageTs]
  );
}

/**
 * Get escalations for a specific user (member-facing).
 * Matches on workos_user_id or slack_user_id — whichever is provided.
 */
export async function listEscalationsForUser(
  workosUserId?: string,
  slackUserId?: string
): Promise<Escalation[]> {
  if (!workosUserId && !slackUserId) return [];

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (workosUserId) {
    params.push(workosUserId);
    conditions.push(`workos_user_id = $${params.length}`);
  }
  if (slackUserId) {
    params.push(slackUserId);
    conditions.push(`slack_user_id = $${params.length}`);
  }

  const result = await query<Escalation>(
    `SELECT * FROM addie_escalations
     WHERE ${conditions.join(' OR ')}
     ORDER BY created_at DESC
     LIMIT 50`,
    params
  );
  return result.rows;
}

/**
 * Get escalations for a specific thread
 */
export async function getEscalationsForThread(threadId: string): Promise<Escalation[]> {
  const result = await query<Escalation>(
    `SELECT * FROM addie_escalations WHERE thread_id = $1 ORDER BY created_at DESC`,
    [threadId]
  );
  return result.rows;
}

/**
 * Build the notification message for escalation resolution
 * Shared between API endpoint and Addie tool to ensure consistency
 */
export function buildResolutionNotificationMessage(
  escalation: Escalation,
  status: 'resolved' | 'wont_do',
  customMessage?: string
): string {
  const statusLabel = status === 'resolved' ? 'resolved' : 'reviewed and closed';
  const defaultMessage = `Your request has been ${statusLabel}: "${escalation.summary}"`;

  return customMessage
    ? `${defaultMessage}\n\n${customMessage}`
    : defaultMessage;
}
