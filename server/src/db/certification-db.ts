import { randomUUID } from 'node:crypto';
import { query, getClient } from './client.js';
import { createLogger } from '../logger.js';
import {
  computeProtocolDeltaStatus,
  S2_CANONICAL_FORMATS_CREDENTIAL_ID,
  S2_CANONICAL_FORMATS_CRITERION_IDS,
  S2_CANONICAL_FORMATS_DELTA_UPDATE_ID,
  S2_CANONICAL_FORMATS_MODULE_ID,
  type ProtocolDeltaStatus,
  type S2CanonicalFormatsDeltaStatus,
} from '../certification/s2-canonical-formats-delta.js';
import { S2_DELTA_DEFINITION, type DeltaDefinition } from '../config/recertification-deltas.js';
import { getDeltaRelease } from './system-settings-db.js';
import { invalidateMembershipCache, resolveEffectiveMembership } from './org-filters.js';

const logger = createLogger('certification-db');

// =====================================================
// TYPES
// =====================================================

export interface CertificationTrack {
  id: string;
  name: string;
  description: string | null;
  badge_type: string | null;
  certifier_group_id: string | null;
  sort_order: number;
}

export interface CertificationModule {
  id: string;
  track_id: string;
  title: string;
  description: string | null;
  format: string;
  duration_minutes: number;
  sort_order: number;
  is_free: boolean;
  prerequisites: string[];
  lesson_plan: LessonPlan | null;
  exercise_definitions: ExerciseDefinition[] | null;
  assessment_criteria: AssessmentCriteria | null;
  /**
   * Ordered list of training-agent tenant ids this module exercises (primary
   * first; later entries are "also in scope"). NULL means no pinning — Sage
   * falls back to PUBLIC_TEST_AGENT.url + the discovery extension. Resolved
   * to URLs via PUBLIC_TEST_AGENT_URLS at the prompt boundary.
   */
  tenant_ids: string[] | null;
}

export interface LessonPlan {
  objectives: string[];
  key_concepts: Array<{ topic: string; explanation?: string; teaching_notes?: string }>;
  discussion_prompts: string[];
  demo_scenarios?: Array<{ description: string; tools: string[]; expected_outcome: string }>;
}

export interface SuccessCriterion {
  id: string;
  text: string;
}

export interface ExerciseDefinition {
  id: string;
  title: string;
  description: string;
  sandbox_actions: Array<{ tool: string; guidance: string }>;
  success_criteria: SuccessCriterion[];
}

export interface AssessmentCriteria {
  dimensions: Array<{
    name: string;
    weight: number;
    description: string;
    scoring_guide: Record<string, string>;
  }>;
  passing_threshold: number;
}

export interface LearnerProgress {
  id: string;
  workos_user_id: string;
  module_id: string;
  status: 'not_started' | 'in_progress' | 'completed' | 'tested_out';
  started_at: string | null;
  completed_at: string | null;
  score: Record<string, number> | null;
  addie_thread_id: string | null;
  attempts: number;
}

export interface AdminModuleCompletion {
  id: string;
  workos_user_id: string;
  module_id: string;
  admin_user_id: string;
  completed_by: 'admin';
  addie_thread_id: string;
  score: Record<string, number>;
  note: string | null;
  teaching_checkpoint_id: string | null;
  learner_progress_id: string | null;
  created_at: string;
}

export interface AdminAttemptResolution {
  id: string;
  attempt_id: string | null;
  workos_user_id: string;
  module_id: string | null;
  admin_user_id: string;
  action: 'complete' | 'cancel';
  status_before: 'in_progress';
  status_after: 'passed' | 'failed';
  score: Record<string, number | boolean | string> | null;
  reason: string;
  teaching_checkpoint_id: string | null;
  created_at: string;
}

export interface CertificationAttempt {
  id: string;
  workos_user_id: string;
  track_id: string;
  module_id: string | null;
  status: 'in_progress' | 'passed' | 'failed';
  started_at: string;
  completed_at: string | null;
  scores: Record<string, number | boolean | string> | null;
  overall_score: number | null;
  passing: boolean | null;
  addie_thread_id: string | null;
  certifier_credential_id: string | null;
  certifier_public_id: string | null;
  created_at: string;
}

export interface CertificationCredential {
  id: string;
  tier: number;
  name: string;
  description: string | null;
  required_modules: string[];
  requires_any_track_complete: boolean;
  requires_credential: string | null;
  certifier_group_id: string | null;
  badge_id: string | null;
  sort_order: number;
}

export interface UserCredential {
  id: string;
  workos_user_id: string;
  credential_id: string;
  awarded_at: string;
  certifier_credential_id: string | null;
  certifier_public_id: string | null;
  certifier_badge_url: string | null;
  certifier_issuance_state: string;
}

export type { S2CanonicalFormatsDeltaStatus };
export {
  S2_CANONICAL_FORMATS_CREDENTIAL_ID,
  S2_CANONICAL_FORMATS_CRITERION_IDS,
  S2_CANONICAL_FORMATS_DELTA_UPDATE_ID,
  S2_CANONICAL_FORMATS_MODULE_ID,
};

// =====================================================
// TRACKS
// =====================================================

export async function getTracks(): Promise<CertificationTrack[]> {
  const result = await query<CertificationTrack>(
    'SELECT * FROM certification_tracks ORDER BY sort_order'
  );
  return result.rows;
}

export async function getTrack(id: string): Promise<CertificationTrack | null> {
  const result = await query<CertificationTrack>(
    'SELECT * FROM certification_tracks WHERE id = $1',
    [id]
  );
  return result.rows[0] || null;
}

// =====================================================
// MODULES
// =====================================================

export async function getModules(): Promise<CertificationModule[]> {
  const result = await query<CertificationModule>(
    'SELECT * FROM certification_modules ORDER BY track_id, sort_order'
  );
  return result.rows;
}

export async function getModulesForTrack(trackId: string): Promise<CertificationModule[]> {
  const result = await query<CertificationModule>(
    'SELECT * FROM certification_modules WHERE track_id = $1 ORDER BY sort_order',
    [trackId]
  );
  return result.rows;
}

export async function getModule(id: string): Promise<CertificationModule | null> {
  const result = await query<CertificationModule>(
    'SELECT * FROM certification_modules WHERE id = $1',
    [id]
  );
  return result.rows[0] || null;
}

// =====================================================
// LEARNER PROGRESS
// =====================================================

export async function getProgress(userId: string): Promise<LearnerProgress[]> {
  const result = await query<LearnerProgress>(
    'SELECT * FROM learner_progress WHERE workos_user_id = $1',
    [userId]
  );
  return result.rows;
}

export async function getAbandonedModule(userId: string): Promise<{ module_id: string; title: string } | null> {
  const result = await query<{ module_id: string; title: string }>(
    `SELECT lp.module_id, m.title
     FROM learner_progress lp
     JOIN certification_modules m ON m.id = lp.module_id
     WHERE lp.workos_user_id = $1
       AND lp.status = 'in_progress'
       AND COALESCE(
         (SELECT MAX(tc.created_at) FROM teaching_checkpoints tc
          WHERE tc.workos_user_id = lp.workos_user_id AND tc.module_id = lp.module_id),
         lp.started_at
       ) < NOW() - INTERVAL '3 days'
     ORDER BY lp.started_at DESC
     LIMIT 1`,
    [userId]
  );
  return result.rows[0] || null;
}

export async function getModuleProgress(userId: string, moduleId: string): Promise<LearnerProgress | null> {
  const result = await query<LearnerProgress>(
    'SELECT * FROM learner_progress WHERE workos_user_id = $1 AND module_id = $2',
    [userId, moduleId]
  );
  return result.rows[0] || null;
}

export async function startModule(
  userId: string,
  moduleId: string,
  addieThreadId?: string
): Promise<LearnerProgress> {
  const result = await query<LearnerProgress>(
    `INSERT INTO learner_progress (workos_user_id, module_id, status, started_at, addie_thread_id)
     VALUES ($1, $2, 'in_progress', NOW(), $3)
     ON CONFLICT (workos_user_id, module_id) DO UPDATE
       SET status = CASE
             WHEN learner_progress.status IN ('completed', 'tested_out')
               THEN learner_progress.status
             ELSE 'in_progress'
           END,
           started_at = COALESCE(learner_progress.started_at, NOW()),
           addie_thread_id = COALESCE($3, learner_progress.addie_thread_id),
           attempts = CASE
             WHEN learner_progress.status IN ('completed', 'tested_out')
               THEN learner_progress.attempts
             ELSE learner_progress.attempts + 1
           END,
           updated_at = NOW()
     RETURNING *`,
    [userId, moduleId, addieThreadId || null]
  );
  return result.rows[0];
}

export async function completeModule(
  userId: string,
  moduleId: string,
  score: Record<string, number>
): Promise<LearnerProgress> {
  const result = await query<LearnerProgress>(
    `INSERT INTO learner_progress (workos_user_id, module_id, status, started_at, completed_at, score)
     VALUES ($1, $2, 'completed', NOW(), NOW(), $3)
     ON CONFLICT (workos_user_id, module_id) DO UPDATE
       SET status = 'completed', completed_at = NOW(), score = $3, updated_at = NOW()
     RETURNING *`,
    [userId, moduleId, JSON.stringify(score)]
  );
  if (!result.rows[0]) {
    throw new Error(`Failed to upsert progress for user ${userId}, module ${moduleId}`);
  }
  // Refresh engagement time view so admin metrics reflect the completion (errors logged internally)
  void refreshEngagementTime();
  return result.rows[0];
}

export async function adminCompleteModule(input: {
  userId: string;
  moduleId: string;
  adminUserId: string;
  addieThreadId: string;
  score: Record<string, number>;
  note?: string | null;
  teachingCheckpointId?: string | null;
}): Promise<{ progress: LearnerProgress; audit: AdminModuleCompletion }> {
  const client = await getClient();
  try {
    await client.query('BEGIN');

    const progressResult = await client.query<LearnerProgress>(
      `INSERT INTO learner_progress
         (workos_user_id, module_id, status, started_at, completed_at, score, addie_thread_id)
       VALUES ($1, $2, 'completed', NOW(), NOW(), $3, $4)
       ON CONFLICT (workos_user_id, module_id) DO UPDATE
         SET status = 'completed',
             started_at = COALESCE(learner_progress.started_at, EXCLUDED.started_at),
             completed_at = NOW(),
             score = EXCLUDED.score,
             addie_thread_id = EXCLUDED.addie_thread_id,
             updated_at = NOW()
       RETURNING *`,
      [input.userId, input.moduleId, JSON.stringify(input.score), input.addieThreadId]
    );
    const progress = progressResult.rows[0];
    if (!progress) {
      throw new Error(`Failed to upsert admin completion for user ${input.userId}, module ${input.moduleId}`);
    }

    const auditResult = await client.query<AdminModuleCompletion>(
      `INSERT INTO admin_module_completions
         (workos_user_id, module_id, admin_user_id, completed_by, addie_thread_id, score, note,
          teaching_checkpoint_id, learner_progress_id)
       VALUES ($1, $2, $3, 'admin', $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        input.userId,
        input.moduleId,
        input.adminUserId,
        input.addieThreadId,
        JSON.stringify(input.score),
        input.note || null,
        input.teachingCheckpointId || null,
        progress.id,
      ]
    );
    const audit = auditResult.rows[0];
    if (!audit) {
      throw new Error(`Failed to audit admin completion for user ${input.userId}, module ${input.moduleId}`);
    }

    await client.query('COMMIT');
    void refreshEngagementTime();
    return { progress, audit };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function reconcilePassedAttemptModule(
  attempt: CertificationAttempt,
  moduleId: string,
  score: Record<string, number>,
): Promise<LearnerProgress> {
  const result = await query<LearnerProgress>(
    `INSERT INTO learner_progress (workos_user_id, module_id, status, started_at, completed_at, score)
     VALUES ($1, $2, 'completed', COALESCE($4, NOW()), COALESCE($5, NOW()), $3)
     ON CONFLICT (workos_user_id, module_id) DO UPDATE
       SET status = 'completed',
           completed_at = COALESCE(learner_progress.completed_at, EXCLUDED.completed_at),
           score = COALESCE(learner_progress.score, EXCLUDED.score),
           updated_at = NOW()
     RETURNING *`,
    [
      attempt.workos_user_id,
      moduleId,
      JSON.stringify(score),
      attempt.started_at || null,
      attempt.completed_at || null,
    ],
  );
  if (!result.rows[0]) {
    throw new Error(`Failed to reconcile progress for attempt ${attempt.id}, module ${moduleId}`);
  }
  void refreshEngagementTime();
  return result.rows[0];
}

/**
 * Mark a module as tested out (user demonstrated knowledge without formal coursework).
 */
export async function testOutModule(
  userId: string,
  moduleId: string,
): Promise<LearnerProgress> {
  const result = await query<LearnerProgress>(
    `INSERT INTO learner_progress (workos_user_id, module_id, status, started_at, completed_at)
     VALUES ($1, $2, 'tested_out', NOW(), NOW())
     ON CONFLICT (workos_user_id, module_id) DO UPDATE
       SET status = CASE
         WHEN learner_progress.status = 'completed' THEN learner_progress.status
         ELSE 'tested_out'
       END,
       completed_at = COALESCE(learner_progress.completed_at, NOW()),
       updated_at = NOW()
     RETURNING *`,
    [userId, moduleId]
  );
  return result.rows[0];
}

/**
 * Status of a missing prerequisite module from the learner's perspective.
 * `not_started` covers both "no learner_progress row" and any non-terminal
 * status the learner could resume from.
 */
export type MissingPrereqStatus = 'not_started' | 'in_progress' | 'failed' | 'expired';

export interface MissingPrereq {
  moduleId: string;
  status: MissingPrereqStatus;
}

/**
 * Check if a user has completed all prerequisites for a module.
 * `missing` entries carry the learner's current status on that prereq so
 * callers can distinguish "never started — offer placement assessment" from
 * "already in progress — finish it first."
 */
export async function checkPrerequisites(userId: string, moduleId: string): Promise<{ met: boolean; missing: MissingPrereq[] }> {
  const mod = await getModule(moduleId);
  if (!mod) throw new Error(`Module ${moduleId} not found`);
  if (!mod.prerequisites || mod.prerequisites.length === 0) return { met: true, missing: [] };

  const result = await query<{ module_id: string; status: string }>(
    `SELECT module_id, status FROM learner_progress
     WHERE workos_user_id = $1 AND module_id = ANY($2)`,
    [userId, mod.prerequisites]
  );
  const statusByModule = new Map(result.rows.map(r => [r.module_id, r.status]));

  const missing: MissingPrereq[] = [];
  for (const prereqId of mod.prerequisites) {
    const status = statusByModule.get(prereqId);
    if (status === 'completed' || status === 'tested_out') continue;
    const normalized: MissingPrereqStatus =
      status === 'in_progress' ? 'in_progress'
      : status === 'failed' ? 'failed'
      : status === 'expired' ? 'expired'
      : 'not_started';
    missing.push({ moduleId: prereqId, status: normalized });
  }
  return { met: missing.length === 0, missing };
}

// =====================================================
// CERTIFICATION ATTEMPTS
// =====================================================

export async function createAttempt(
  userId: string,
  trackId: string,
  addieThreadId: string | undefined,
  moduleId: string
): Promise<CertificationAttempt> {
  const result = await query<CertificationAttempt>(
    `INSERT INTO certification_attempts (workos_user_id, track_id, addie_thread_id, module_id)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [userId, trackId, addieThreadId || null, moduleId]
  );
  return result.rows[0];
}

export async function completeAttempt(
  attemptId: string,
  scores: Record<string, number | boolean>,
  overallScore: number,
  passing: boolean,
  certifierCredentialId?: string,
  certifierPublicId?: string
): Promise<CertificationAttempt> {
  const status = passing ? 'passed' : 'failed';
  const result = await query<CertificationAttempt>(
    `UPDATE certification_attempts
     SET status = $2, completed_at = NOW(), scores = $3, overall_score = $4,
         passing = $5, certifier_credential_id = $6, certifier_public_id = $7
     WHERE id = $1 AND status = 'in_progress'
     RETURNING *`,
    [attemptId, status, JSON.stringify(scores), overallScore, passing,
     certifierCredentialId || null, certifierPublicId || null]
  );
  if (!result.rows[0]) {
    throw new Error(`Certification attempt ${attemptId} not found or not in_progress`);
  }
  return result.rows[0];
}

export async function getAttempt(attemptId: string): Promise<CertificationAttempt | null> {
  const result = await query<CertificationAttempt>(
    'SELECT * FROM certification_attempts WHERE id = $1',
    [attemptId]
  );
  return result.rows[0] || null;
}

export async function getAttemptForUser(
  attemptId: string,
  userId: string,
): Promise<CertificationAttempt | null> {
  const result = await query<CertificationAttempt>(
    'SELECT * FROM certification_attempts WHERE id = $1 AND workos_user_id = $2',
    [attemptId, userId]
  );
  return result.rows[0] || null;
}

export async function getUserAttempts(userId: string): Promise<CertificationAttempt[]> {
  const result = await query<CertificationAttempt>(
    'SELECT * FROM certification_attempts WHERE workos_user_id = $1 ORDER BY created_at DESC',
    [userId]
  );
  return result.rows;
}

/**
 * Latest attempt for a user, preferring in-progress over completed when both
 * exist. Used to power the "Continue certification" suggested-prompt rule —
 * we want the unfinished thing if there is one, else the most recent attempt
 * for context.
 */
export async function getLatestAttempt(userId: string): Promise<CertificationAttempt | null> {
  const result = await query<CertificationAttempt>(
    `SELECT * FROM certification_attempts
     WHERE workos_user_id = $1
     ORDER BY (status = 'in_progress')::int DESC, created_at DESC
     LIMIT 1`,
    [userId]
  );
  return result.rows[0] ?? null;
}

export async function getUserCertifications(userId: string): Promise<CertificationAttempt[]> {
  const result = await query<CertificationAttempt>(
    `SELECT * FROM certification_attempts
     WHERE workos_user_id = $1 AND status = 'passed'
     ORDER BY completed_at DESC`,
    [userId]
  );
  return result.rows;
}

/**
 * Get an active (in_progress) attempt for a user and track.
 */
export async function getActiveAttempt(userId: string, trackId: string): Promise<CertificationAttempt | null> {
  const result = await query<CertificationAttempt>(
    `SELECT * FROM certification_attempts
     WHERE workos_user_id = $1 AND track_id = $2 AND status = 'in_progress'
     ORDER BY created_at DESC LIMIT 1`,
    [userId, trackId]
  );
  return result.rows[0] || null;
}

/**
 * Get an active (in_progress) attempt for a user and specific module.
 * Unlike getActiveAttempt (track-level), this scopes to a single module
 * so that e.g. an S1 attempt does not block starting S4.
 */
export async function getActiveAttemptForModule(userId: string, moduleId: string): Promise<CertificationAttempt | null> {
  // First try exact module_id match
  const exact = await query<CertificationAttempt>(
    `SELECT * FROM certification_attempts
     WHERE workos_user_id = $1 AND module_id = $2 AND status = 'in_progress'
     ORDER BY created_at DESC LIMIT 1`,
    [userId, moduleId]
  );
  if (exact.rows[0]) return exact.rows[0];

  // Fall back to track-level for old attempts with NULL module_id
  const trackId = moduleId.replace(/[0-9]+$/, '').toUpperCase();
  const fallback = await query<CertificationAttempt>(
    `SELECT * FROM certification_attempts
     WHERE workos_user_id = $1 AND track_id = $2 AND module_id IS NULL AND status = 'in_progress'
     ORDER BY created_at DESC LIMIT 1`,
    [userId, trackId]
  );
  return fallback.rows[0] || null;
}

/**
 * Expire stale in_progress attempts (older than staleDays).
 * Called on access from start_certification_exam so no cron is needed.
 */
export async function expireStaleAttempts(userId: string, moduleId: string, staleDays: number = 30): Promise<number> {
  const trackId = moduleId.replace(/[0-9]+$/, '').toUpperCase();
  const result = await query(
    `UPDATE certification_attempts
     SET status = 'failed', completed_at = NOW(),
         scores = '{"_auto_expired": true, "_reason": "Stale attempt expired after inactivity"}'::jsonb
     WHERE workos_user_id = $1
       AND (module_id = $2 OR (module_id IS NULL AND track_id = $3))
       AND status = 'in_progress'
       AND started_at < NOW() - make_interval(days => $4)
     RETURNING id`,
    [userId, moduleId, trackId, staleDays]
  );
  return result.rowCount || 0;
}

/**
 * Get stuck attempts (in_progress for longer than staleDays) across all users.
 * Used by admin dashboard.
 */
export async function getStuckAttempts(staleDays: number = 7): Promise<Array<{
  id: string;
  workos_user_id: string;
  name: string;
  email: string;
  track_id: string;
  module_id: string | null;
  status: 'in_progress' | 'passed' | 'failed';
  credential_name: string | null;
  started_at: string;
  days_stuck: number;
}>> {
  const result = await query<{
    id: string;
    workos_user_id: string;
    name: string;
    email: string;
    track_id: string;
    module_id: string | null;
    status: 'in_progress' | 'passed' | 'failed';
    credential_name: string | null;
    started_at: string;
    days_stuck: number;
  }>(
    `SELECT ca.id, ca.workos_user_id,
            COALESCE(u.first_name || ' ' || u.last_name, u.email) AS name,
            u.email, ca.track_id, COALESCE(ca.module_id, fallback_module.id) AS module_id,
            ca.status, cc.name AS credential_name, ca.started_at,
            EXTRACT(DAY FROM NOW() - ca.started_at)::int AS days_stuck
     FROM certification_attempts ca
     JOIN users u ON u.workos_user_id = ca.workos_user_id
     LEFT JOIN LATERAL (
       SELECT cm.id
       FROM certification_modules cm
       WHERE cm.track_id = ca.track_id AND cm.format = 'capstone'
       ORDER BY cm.sort_order
       LIMIT 1
     ) fallback_module ON ca.module_id IS NULL
     LEFT JOIN certification_credentials cc ON COALESCE(ca.module_id, fallback_module.id) = ANY(cc.required_modules)
     WHERE (
         ca.status = 'in_progress'
         AND ca.started_at < NOW() - make_interval(days => $1)
       )
       OR (
         ca.status = 'passed'
         AND ca.passing = true
         AND COALESCE(ca.module_id, fallback_module.id) IS NOT NULL
         AND cc.id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM user_credentials uc
           WHERE uc.workos_user_id = ca.workos_user_id
             AND uc.credential_id = cc.id
         )
       )
     ORDER BY
       CASE WHEN ca.status = 'passed' THEN 0 ELSE 1 END,
       ca.started_at ASC`,
    [staleDays]
  );
  return result.rows;
}

/**
 * Administratively cancel an in_progress attempt, marking it as failed.
 * Used to unblock learners when an attempt is stuck.
 */
export async function cancelAttempt(
  attemptId: string,
  reason: string
): Promise<CertificationAttempt> {
  const result = await query<CertificationAttempt>(
    `UPDATE certification_attempts
     SET status = 'failed', completed_at = NOW(),
         scores = $2
     WHERE id = $1 AND status = 'in_progress'
     RETURNING *`,
    [attemptId, JSON.stringify({ _admin_cancelled: true, _reason: reason })]
  );
  if (!result.rows[0]) {
    throw new Error(`Attempt ${attemptId} not found or not in_progress`);
  }
  logger.info({ attemptId, reason }, 'Administratively cancelled certification attempt');
  return result.rows[0];
}

/**
 * Administratively complete an in_progress attempt with provided scores.
 * Used when a learner has demonstrated competency but the attempt is stuck.
 */
export async function adminCompleteAttempt(
  attemptId: string,
  scores: Record<string, number>,
  overallScore: number,
  passing: boolean,
  reason: string
): Promise<CertificationAttempt> {
  const scoresWithMeta = { ...scores, _admin_completed: true, _reason: reason };
  const status = passing ? 'passed' : 'failed';
  const result = await query<CertificationAttempt>(
    `UPDATE certification_attempts
     SET status = $2, completed_at = NOW(), scores = $3,
         overall_score = $4, passing = $5
     WHERE id = $1 AND status = 'in_progress'
     RETURNING *`,
    [attemptId, status, JSON.stringify(scoresWithMeta), overallScore, passing]
  );
  if (!result.rows[0]) {
    throw new Error(`Attempt ${attemptId} not found or not in_progress`);
  }
  logger.info({ attemptId, status, overallScore, reason }, 'Administratively completed certification attempt');
  return result.rows[0];
}

/**
 * Exactly-once attempt transition used by the audited admin route. The state
 * change and append-only provenance row commit together under a row lock.
 */
export async function adminResolveAttempt(input: {
  attemptId: string;
  action: 'complete' | 'cancel';
  adminUserId: string;
  reason: string;
  scores?: Record<string, number>;
  overallScore?: number;
  passing?: boolean;
  moduleId?: string;
  teachingCheckpointId?: string | null;
}): Promise<{ attempt: CertificationAttempt; audit: AdminAttemptResolution }> {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const beforeResult = await client.query<CertificationAttempt>(
      `SELECT * FROM certification_attempts WHERE id = $1 FOR UPDATE`,
      [input.attemptId],
    );
    const before = beforeResult.rows[0];
    if (!before || before.status !== 'in_progress') {
      throw new Error(`Attempt ${input.attemptId} not found or not in_progress`);
    }

    const completed = input.action === 'complete';
    if (completed && (!input.scores || input.overallScore === undefined || input.passing === undefined)) {
      throw new Error('Scores, overallScore, and passing are required to complete an attempt');
    }
    const status = completed && input.passing ? 'passed' : 'failed';
    const score = completed
      ? { ...input.scores, _admin_completed: true, _reason: input.reason }
      : { _admin_cancelled: true, _reason: input.reason };
    const updateResult = await client.query<CertificationAttempt>(
      `UPDATE certification_attempts
       SET status = $2,
           completed_at = NOW(),
           scores = $3,
           overall_score = $4,
           passing = $5,
           module_id = COALESCE(module_id, $6)
       WHERE id = $1 AND status = 'in_progress'
       RETURNING *`,
      [
        input.attemptId,
        status,
        JSON.stringify(score),
        completed ? input.overallScore : null,
        completed ? input.passing : false,
        input.moduleId ?? null,
      ],
    );
    const attempt = updateResult.rows[0];
    if (!attempt) {
      throw new Error(`Attempt ${input.attemptId} not found or not in_progress`);
    }

    const auditResult = await client.query<AdminAttemptResolution>(
      `INSERT INTO admin_attempt_resolutions (
         attempt_id, workos_user_id, module_id, admin_user_id, action,
         status_before, status_after, score, reason, teaching_checkpoint_id
       ) VALUES ($1, $2, $3, $4, $5, 'in_progress', $6, $7, $8, $9)
       RETURNING *`,
      [
        attempt.id,
        attempt.workos_user_id,
        attempt.module_id,
        input.adminUserId,
        input.action,
        attempt.status,
        JSON.stringify(score),
        input.reason,
        input.teachingCheckpointId ?? null,
      ],
    );
    const audit = auditResult.rows[0];
    if (!audit) throw new Error(`Failed to audit attempt resolution ${input.attemptId}`);

    await client.query('COMMIT');
    logger.info(
      { attemptId: attempt.id, action: input.action, status, auditId: audit.id },
      'Audited administrative certification attempt resolution',
    );
    return { attempt, audit };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// =====================================================
// CREDENTIALS
// =====================================================

export async function getCredentials(): Promise<CertificationCredential[]> {
  const result = await query<CertificationCredential>(
    'SELECT * FROM certification_credentials ORDER BY sort_order'
  );
  return result.rows;
}

export async function getCredential(id: string): Promise<CertificationCredential | null> {
  const result = await query<CertificationCredential>(
    'SELECT * FROM certification_credentials WHERE id = $1',
    [id]
  );
  return result.rows[0] || null;
}

export async function getUserCredentials(userId: string): Promise<UserCredential[]> {
  const result = await query<UserCredential>(
    'SELECT * FROM user_credentials WHERE workos_user_id = $1 ORDER BY awarded_at DESC',
    [userId]
  );
  return result.rows;
}

export interface ProtocolDeltaEvidence {
  verifiedCriterionIds: string[];
  evidenceByCriterionId: Record<string, string>;
}

export type S2CanonicalFormatsDeltaEvidence = ProtocolDeltaEvidence;

export async function getDeltaEvidence(
  def: DeltaDefinition,
  userId: string,
): Promise<ProtocolDeltaEvidence> {
  const result = await query<{ criterion_id: string; evidence: string | null }>(
    `SELECT v.criterion_id,
            NULLIF(BTRIM(tc.demonstration_evidence ->> v.criterion_id), '') AS evidence
     FROM teaching_checkpoints tc
     CROSS JOIN LATERAL unnest(tc.demonstrations_verified) AS v(criterion_id)
     WHERE tc.workos_user_id = $1
       AND tc.module_id = $2
       AND v.criterion_id = ANY($3::text[])
     ORDER BY tc.created_at DESC`,
    [userId, def.module_id, [...def.criterion_ids]]
  );

  const evidenceByCriterionId: Record<string, string> = {};
  for (const row of result.rows) {
    if (row.evidence && !evidenceByCriterionId[row.criterion_id]) {
      evidenceByCriterionId[row.criterion_id] = row.evidence;
    }
  }

  return {
    verifiedCriterionIds: Object.keys(evidenceByCriterionId),
    evidenceByCriterionId,
  };
}

export async function getDeltaCompletedAt(def: DeltaDefinition, userId: string): Promise<string | null> {
  const result = await query<{ completed_at: string }>(
    `SELECT completed_at
     FROM learner_protocol_updates
     WHERE workos_user_id = $1 AND update_id = $2
     LIMIT 1`,
    [userId, def.update_id]
  );
  return result.rows[0]?.completed_at ?? null;
}

export async function recordDeltaCompletion(
  def: DeltaDefinition,
  userId: string,
  attemptId: string,
  evidenceByCriterionId: Record<string, string>,
): Promise<void> {
  await query(
    `INSERT INTO learner_protocol_updates
       (workos_user_id, update_id, module_id, credential_id, attempt_id, criterion_ids, evidence)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
     ON CONFLICT (workos_user_id, update_id) DO UPDATE
       SET attempt_id = EXCLUDED.attempt_id,
           completed_at = NOW(),
           criterion_ids = EXCLUDED.criterion_ids,
           evidence = EXCLUDED.evidence`,
    [
      userId,
      def.update_id,
      def.module_id,
      def.credential_id,
      attemptId,
      [...def.criterion_ids],
      JSON.stringify(evidenceByCriterionId),
    ]
  );
}

export async function hasCriteriaPresent(def: DeltaDefinition): Promise<boolean> {
  const mod = await getModule(def.module_id);
  const exerciseDefs = mod?.exercise_definitions ?? [];
  const ids = new Set(
    exerciseDefs.flatMap(ex =>
      ex.success_criteria.map(sc => typeof sc === 'string' ? sc : sc.id)
    )
  );
  return def.criterion_ids.every(id => ids.has(id));
}

export async function hasPriorAuditableRecord(
  def: DeltaDefinition,
  userId: string,
  moduleCompletedAt: string | null | undefined,
): Promise<boolean> {
  if (!moduleCompletedAt) return false;

  const mod = await getModule(def.module_id);
  const deltaCriterionIds = new Set<string>(def.criterion_ids);
  const priorCriterionIds = (mod?.exercise_definitions ?? [])
    .flatMap(ex => ex.success_criteria.map(sc => typeof sc === 'string' ? sc : sc.id))
    .filter(id => !deltaCriterionIds.has(id));
  if (priorCriterionIds.length === 0) return false;

  const result = await query<{ criterion_id: string }>(
    `SELECT DISTINCT v.criterion_id
     FROM teaching_checkpoints tc
     CROSS JOIN LATERAL unnest(tc.demonstrations_verified) AS v(criterion_id)
     WHERE tc.workos_user_id = $1
       AND tc.module_id = $2
       AND tc.created_at <= $3::timestamptz + INTERVAL '1 hour'
       AND v.criterion_id = ANY($4::text[])
       AND NULLIF(BTRIM(tc.demonstration_evidence ->> v.criterion_id), '') IS NOT NULL`,
    [userId, def.module_id, moduleCompletedAt, priorCriterionIds]
  );
  const evidenced = new Set(result.rows.map(row => row.criterion_id));
  return priorCriterionIds.every(id => evidenced.has(id));
}

export async function completeDeltaAttempt(
  def: DeltaDefinition,
  attemptId: string,
  userId: string,
  scores: Record<string, number | boolean>,
  overallScore: number,
  evidenceByCriterionId: Record<string, string>,
): Promise<CertificationAttempt> {
  const client = await getClient();
  try {
    await client.query('BEGIN');

    const attemptResult = await client.query<CertificationAttempt>(
      `UPDATE certification_attempts
       SET status = 'passed',
           completed_at = NOW(),
           scores = $2,
           overall_score = $3,
           passing = true
       WHERE id = $1
         AND workos_user_id = $4
         AND module_id = $5
         AND status = 'in_progress'
       RETURNING *`,
      [
        attemptId,
        JSON.stringify(scores),
        overallScore,
        userId,
        def.module_id,
      ]
    );
    const attempt = attemptResult.rows[0];
    if (!attempt) {
      throw new Error(`Active ${def.label} delta attempt ${attemptId} not found`);
    }

    await client.query(
      `INSERT INTO learner_protocol_updates
         (workos_user_id, update_id, module_id, credential_id, attempt_id, criterion_ids, evidence)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       ON CONFLICT (workos_user_id, update_id) DO UPDATE
         SET attempt_id = EXCLUDED.attempt_id,
             completed_at = NOW(),
             criterion_ids = EXCLUDED.criterion_ids,
             evidence = EXCLUDED.evidence`,
      [
        userId,
        def.update_id,
        def.module_id,
        def.credential_id,
        attemptId,
        [...def.criterion_ids],
        JSON.stringify(evidenceByCriterionId),
      ]
    );

    await client.query('COMMIT');
    return attempt;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function getDeltaStatus(
  def: DeltaDefinition,
  userId: string,
  now: Date = new Date(),
): Promise<ProtocolDeltaStatus> {
  const [release, credentials, moduleProgress, evidence, deltaCompletedAt, criteriaPresent] = await Promise.all([
    getDeltaRelease(def.release_setting_key),
    getUserCredentials(userId),
    getModuleProgress(userId, def.module_id),
    getDeltaEvidence(def, userId),
    getDeltaCompletedAt(def, userId),
    hasCriteriaPresent(def),
  ]);

  const credential = credentials.find(c => c.credential_id === def.credential_id);

  return computeProtocolDeltaStatus(def, {
    release,
    hasCredential: !!credential,
    credentialAwardedAt: credential?.awarded_at ?? null,
    moduleCompletedAt: moduleProgress?.completed_at ?? null,
    deltaCompletedAt,
    criteriaPresent,
    hasPriorAuditableRecord: await hasPriorAuditableRecord(def, userId, moduleProgress?.completed_at),
    verifiedCriterionIds: evidence.verifiedCriterionIds,
    now,
  });
}

// ----- S2 canonical-formats delta — back-compat wrappers binding the S2 definition -----

export async function getS2CanonicalFormatsDeltaEvidence(
  userId: string,
): Promise<S2CanonicalFormatsDeltaEvidence> {
  return getDeltaEvidence(S2_DELTA_DEFINITION, userId);
}

export async function getS2CanonicalFormatsDeltaCompletedAt(userId: string): Promise<string | null> {
  return getDeltaCompletedAt(S2_DELTA_DEFINITION, userId);
}

export async function recordS2CanonicalFormatsDeltaCompletion(
  userId: string,
  attemptId: string,
  evidenceByCriterionId: Record<string, string>,
): Promise<void> {
  return recordDeltaCompletion(S2_DELTA_DEFINITION, userId, attemptId, evidenceByCriterionId);
}

export async function completeS2CanonicalFormatsDeltaAttempt(
  attemptId: string,
  userId: string,
  scores: Record<string, number>,
  overallScore: number,
  evidenceByCriterionId: Record<string, string>,
): Promise<CertificationAttempt> {
  return completeDeltaAttempt(S2_DELTA_DEFINITION, attemptId, userId, scores, overallScore, evidenceByCriterionId);
}

export async function getS2CanonicalFormatsDeltaStatus(
  userId: string,
  now: Date = new Date(),
): Promise<S2CanonicalFormatsDeltaStatus> {
  return getDeltaStatus(S2_DELTA_DEFINITION, userId, now) as Promise<S2CanonicalFormatsDeltaStatus>;
}

/**
 * Check if a user is eligible for a credential based on their completed modules.
 * Returns { eligible, missing } where missing describes what's still needed.
 */
export async function checkCredentialEligibility(
  userId: string,
  credentialId: string
): Promise<{ eligible: boolean; missing: string[] }> {
  const credential = await getCredential(credentialId);
  if (!credential) throw new Error(`Credential ${credentialId} not found`);

  const missing: string[] = [];

  // Check prerequisite credential
  if (credential.requires_credential) {
    const held = await query<{ credential_id: string }>(
      `SELECT credential_id FROM user_credentials
       WHERE workos_user_id = $1 AND credential_id = $2`,
      [userId, credential.requires_credential]
    );
    if (held.rows.length === 0) {
      missing.push(`Requires ${credential.requires_credential} credential`);
    }
  }

  // Check required modules
  if (credential.required_modules.length > 0) {
    const completed = await query<{ module_id: string }>(
      `SELECT module_id FROM learner_progress
       WHERE workos_user_id = $1 AND module_id = ANY($2) AND status IN ('completed', 'tested_out')`,
      [userId, credential.required_modules]
    );
    const completedSet = new Set(completed.rows.map(r => r.module_id));
    const missingModules = credential.required_modules.filter(m => !completedSet.has(m));
    if (missingModules.length > 0) {
      missing.push(`Complete modules: ${missingModules.join(', ')}`);
    }
  }

  // Check if any specialization track is fully completed
  if (credential.requires_any_track_complete) {
    const trackCheck = await query<{ track_id: string; total: string; completed: string }>(
      `SELECT m.track_id,
              COUNT(m.id)::text AS total,
              COUNT(CASE WHEN lp.status IN ('completed', 'tested_out') THEN 1 END)::text AS completed
       FROM certification_modules m
       JOIN certification_tracks t ON t.id = m.track_id
       LEFT JOIN learner_progress lp ON lp.module_id = m.id AND lp.workos_user_id = $1
       WHERE t.badge_type IS NOT NULL
       GROUP BY m.track_id`,
      [userId]
    );
    const anyTrackComplete = trackCheck.rows.some(
      r => parseInt(r.total) > 0 && r.completed === r.total
    );
    if (!anyTrackComplete) {
      missing.push('Complete at least one specialization track');
    }
  }

  return { eligible: missing.length === 0, missing };
}

/**
 * Award a credential to a user. Returns the new record, or existing if already awarded.
 */
export async function awardCredential(
  userId: string,
  credentialId: string,
  certifierCredentialId?: string,
  certifierPublicId?: string,
  certifierBadgeUrl?: string,
): Promise<UserCredential> {
  const result = await query<UserCredential>(
    `INSERT INTO user_credentials (workos_user_id, credential_id, certifier_credential_id, certifier_public_id, certifier_badge_url)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (workos_user_id, credential_id) DO UPDATE
       SET certifier_credential_id = COALESCE(EXCLUDED.certifier_credential_id, user_credentials.certifier_credential_id),
           certifier_public_id = COALESCE(EXCLUDED.certifier_public_id, user_credentials.certifier_public_id),
           certifier_badge_url = COALESCE(EXCLUDED.certifier_badge_url, user_credentials.certifier_badge_url)
     RETURNING *`,
    [userId, credentialId, certifierCredentialId || null, certifierPublicId || null, certifierBadgeUrl || null]
  );
  return result.rows[0];
}

/** Append one immutable event to an admin credential-recovery audit trail. */
export async function recordAdminCredentialReissueEvent(input: {
  operationId: string;
  userId: string;
  credentialId: string;
  adminUserId: string;
  reason: string;
  eventType: 'started' | 'succeeded' | 'failed';
  details: Record<string, unknown>;
}): Promise<void> {
  await query(
    `INSERT INTO admin_credential_reissue_events
       (operation_id, workos_user_id, credential_id, admin_user_id, reason, event_type, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      input.operationId,
      input.userId,
      input.credentialId,
      input.adminUserId,
      input.reason,
      input.eventType,
      JSON.stringify(input.details),
    ],
  );
}

/**
 * Check and auto-award any credentials the user has become eligible for.
 * Returns a list of newly awarded credential IDs.
 */
export async function hasEffectiveMembershipForUser(userId: string): Promise<boolean> {
  const orgs = await query<{ workos_organization_id: string }>(
    `SELECT DISTINCT workos_organization_id
     FROM organization_memberships
     WHERE workos_user_id = $1`,
    [userId],
  );
  const memberships = await Promise.all(orgs.rows.map(row => {
    // Credential award/issuance is an authorization boundary. Force a fresh
    // canonical lookup instead of accepting the normal five-minute cache.
    invalidateMembershipCache(row.workos_organization_id);
    return resolveEffectiveMembership(row.workos_organization_id);
  }));
  return memberships.some(membership => membership.is_member);
}

export async function checkAndAwardCredentials(
  userId: string,
  options: { maxTier?: number } = {},
): Promise<string[]> {
  // Callers at an interactive membership boundary can pass an explicit cap
  // after performing Stripe lazy reconciliation. Background and admin callers
  // intentionally fall back to the canonical persisted membership resolver so
  // they cannot bypass the paid-tier gate by calling this low-level function.
  const membershipMaxTier = await hasEffectiveMembershipForUser(userId)
    ? Number.POSITIVE_INFINITY
    : 1;
  // A caller may narrow authorization (for example, free-only issuance), but
  // it may never widen the fresh canonical membership decision.
  const requestedMaxTier = Number.isNaN(options.maxTier)
    ? 1
    : options.maxTier ?? Number.POSITIVE_INFINITY;
  const maxTier = Math.min(requestedMaxTier, membershipMaxTier);

  const [credentials, existing] = await Promise.all([
    getCredentials(),
    getUserCredentials(userId),
  ]);
  const heldSet = new Set(existing.map(c => c.credential_id));
  const awarded: string[] = [];

  // Process in tier order so prerequisites are checked correctly
  for (const credential of credentials) {
    if (maxTier !== undefined && credential.tier > maxTier) continue;
    if (heldSet.has(credential.id)) continue;

    const { eligible } = await checkCredentialEligibility(userId, credential.id);
    if (eligible) {
      await awardCredential(userId, credential.id);
      heldSet.add(credential.id);
      awarded.push(credential.id);
      logger.info({ userId, credentialId: credential.id }, 'Auto-awarded credential');
    }
  }

  return awarded;
}

/**
 * True when a missing credential that requires this module is currently
 * eligible for the user. Used by recovery jobs to distinguish an award
 * failure from a valid "module passed, other requirements still missing"
 * state.
 */
export async function hasEligibleMissingCredentialForModule(
  userId: string,
  moduleId: string,
): Promise<boolean> {
  const result = await query<{ id: string }>(
    `SELECT cc.id
     FROM certification_credentials cc
     WHERE $2 = ANY(cc.required_modules)
       AND NOT EXISTS (
         SELECT 1 FROM user_credentials uc
         WHERE uc.workos_user_id = $1
           AND uc.credential_id = cc.id
       )
     ORDER BY cc.tier, cc.sort_order`,
    [userId, moduleId],
  );

  for (const row of result.rows) {
    const { eligible } = await checkCredentialEligibility(userId, row.id);
    if (eligible) return true;
  }
  return false;
}

export interface CertifierIssuanceRecoveryCandidate {
  id: string;
  workos_user_id: string;
  credential_id: string;
  tier: number;
  name: string;
  email: string;
  certifier_issuance_state: string;
}

/**
 * Awarded credentials whose Certifier issuance stopped part-way: a draft
 * creation that never settled (crash or ambiguous failure), a draft that was
 * never issued, or an issued credential still missing its badge image.
 * Unsettled claims are only returned once older than `staleSeconds`, so a
 * call still in flight is never raced.
 */
export async function getCertifierIssuanceRecoveryCandidates(
  staleSeconds: number,
  limit: number,
): Promise<CertifierIssuanceRecoveryCandidate[]> {
  const result = await query<CertifierIssuanceRecoveryCandidate>(
    `SELECT uc.id, uc.workos_user_id, uc.credential_id, cc.tier, uc.certifier_issuance_state,
            COALESCE(NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), ''), u.email) AS name,
            u.email
       FROM user_credentials uc
       JOIN certification_credentials cc ON cc.id = uc.credential_id
       JOIN users u ON u.workos_user_id = uc.workos_user_id
      WHERE cc.certifier_group_id IS NOT NULL
        AND (
          (uc.certifier_issuance_state IN ('creating', 'reconcile_required')
            AND (uc.certifier_issuance_claimed_at IS NULL
              OR uc.certifier_issuance_claimed_at < NOW() - make_interval(secs => $1)))
          -- Later states need the external ID; a row that lost it is a manual
          -- repair and would only fail (and burn a batch slot) every run.
          OR (uc.certifier_issuance_state IN ('draft_created', 'issuing')
            AND uc.certifier_credential_id IS NOT NULL
            AND (uc.certifier_issuance_claimed_at IS NULL
              OR uc.certifier_issuance_claimed_at < NOW() - make_interval(secs => $1)))
          OR (uc.certifier_issuance_state = 'issued'
            AND uc.certifier_credential_id IS NOT NULL
            AND uc.certifier_badge_url IS NULL)
        )
      -- Random order keeps rows that fail on every run (for example a group
      -- with no badge design) from starving the rest of a bounded batch.
      ORDER BY random()
      LIMIT $2`,
    [staleSeconds, limit],
  );
  return result.rows;
}

// =====================================================
// PROGRESS SUMMARIES
// =====================================================

export interface TrackProgress {
  track_id: string;
  total_modules: number;
  completed_modules: number;
  in_progress_modules: number;
}

export async function getTrackProgress(userId: string): Promise<TrackProgress[]> {
  const result = await query<TrackProgress>(
    `SELECT
       m.track_id,
       COUNT(m.id)::int AS total_modules,
       COUNT(CASE WHEN lp.status IN ('completed', 'tested_out') THEN 1 END)::int AS completed_modules,
       COUNT(CASE WHEN lp.status = 'in_progress' THEN 1 END)::int AS in_progress_modules
     FROM certification_modules m
     LEFT JOIN learner_progress lp ON lp.module_id = m.id AND lp.workos_user_id = $1
     GROUP BY m.track_id
     ORDER BY m.track_id`,
    [userId]
  );
  return result.rows;
}

// =====================================================
// PUBLIC MEMBER CREDENTIALS
// =====================================================

export interface PublicUserCredential {
  credential_id: string;
  credential_name: string;
  tier: number;
  awarded_at: string;
}

/**
 * Get a user's earned credentials for public display (no internal IDs or Certifier details).
 */
export async function getPublicUserCredentials(userId: string): Promise<PublicUserCredential[]> {
  const result = await query<PublicUserCredential>(
    `SELECT uc.credential_id, cc.name AS credential_name, cc.tier, uc.awarded_at
     FROM user_credentials uc
     JOIN certification_credentials cc ON cc.id = uc.credential_id
     WHERE uc.workos_user_id = $1
     ORDER BY cc.tier, cc.sort_order`,
    [userId]
  );
  return result.rows;
}

export interface OwnUserCredential extends PublicUserCredential {
  certifier_public_id: string | null;
  certifier_credential_id: string | null;
  certifier_badge_url: string | null;
}

/**
 * Get a user's own earned credentials including Certifier IDs for sharing.
 */
export async function getOwnUserCredentials(userId: string): Promise<OwnUserCredential[]> {
  const result = await query<OwnUserCredential>(
    `SELECT uc.credential_id, cc.name AS credential_name, cc.tier, uc.awarded_at,
            uc.certifier_public_id, uc.certifier_credential_id, uc.certifier_badge_url
     FROM user_credentials uc
     JOIN certification_credentials cc ON cc.id = uc.credential_id
     WHERE uc.workos_user_id = $1
     ORDER BY cc.tier, cc.sort_order`,
    [userId]
  );
  return result.rows;
}

/**
 * Get earned credentials for all members of an organization.
 * Returns the highest tier credential per org for member card badges.
 */
export async function getOrgMemberCredentials(workosOrgId: string): Promise<PublicUserCredential[]> {
  const result = await query<PublicUserCredential>(
    `SELECT DISTINCT ON (cc.tier) uc.credential_id, cc.name AS credential_name, cc.tier, uc.awarded_at
     FROM user_credentials uc
     JOIN certification_credentials cc ON cc.id = uc.credential_id
     JOIN organization_memberships om ON om.workos_user_id = uc.workos_user_id
     WHERE om.workos_organization_id = $1
     ORDER BY cc.tier DESC, uc.awarded_at DESC`,
    [workosOrgId]
  );
  return result.rows;
}

/**
 * Batch-fetch earned credentials for multiple organizations in a single query.
 * Returns a Map keyed by workos_organization_id.
 */
export async function getOrgMemberCredentialsBatch(orgIds: string[]): Promise<Map<string, PublicUserCredential[]>> {
  const map = new Map<string, PublicUserCredential[]>();
  if (orgIds.length === 0) return map;
  const placeholders = orgIds.map((_, i) => `$${i + 1}`).join(', ');
  const result = await query<PublicUserCredential & { workos_organization_id: string }>(
    `SELECT DISTINCT ON (om.workos_organization_id, cc.tier)
       om.workos_organization_id, uc.credential_id, cc.name AS credential_name, cc.tier, uc.awarded_at
     FROM user_credentials uc
     JOIN certification_credentials cc ON cc.id = uc.credential_id
     JOIN organization_memberships om ON om.workos_user_id = uc.workos_user_id
     WHERE om.workos_organization_id IN (${placeholders})
     ORDER BY om.workos_organization_id, cc.tier DESC, uc.awarded_at DESC`,
    orgIds
  );
  for (const row of result.rows) {
    const existing = map.get(row.workos_organization_id) || [];
    existing.push({ credential_id: row.credential_id, credential_name: row.credential_name, tier: row.tier, awarded_at: row.awarded_at });
    map.set(row.workos_organization_id, existing);
  }
  return map;
}

// =====================================================
// ORGANIZATION CERTIFICATION SUMMARY
// =====================================================

export interface OrgMemberCredential {
  id: string;
  name: string;
  tier: number;
}

export interface OrgMemberCertification {
  user_id: string;
  first_name: string;
  last_name: string;
  credentials: OrgMemberCredential[];
  modules_completed: number;
  modules_in_progress: number;
}

export interface OrgCertificationSummary {
  total_members: number;
  members_with_credentials: number;
  credentials_earned: Array<{ credential: string; tier: number; count: number }>;
  members: OrgMemberCertification[];
}

/**
 * Get certification summary for all members of an organization.
 */
export async function getOrgCertificationSummary(orgId: string): Promise<OrgCertificationSummary> {
  // Get all org members — prefer users.name, fall back to org_membership.name, then email
  const membersResult = await query<{ workos_user_id: string; first_name: string; last_name: string }>(
    `SELECT om.workos_user_id,
       COALESCE(NULLIF(u.first_name, ''), NULLIF(om.first_name, '')) AS first_name,
       COALESCE(NULLIF(u.last_name, ''), NULLIF(om.last_name, ''), u.email) AS last_name
     FROM organization_memberships om
     JOIN users u ON u.workos_user_id = om.workos_user_id
     WHERE om.workos_organization_id = $1`,
    [orgId]
  );

  const memberIds = membersResult.rows.map(m => m.workos_user_id);
  if (memberIds.length === 0) {
    return { total_members: 0, members_with_credentials: 0, credentials_earned: [], members: [] };
  }

  // Get credentials for all org members
  const credsResult = await query<{ workos_user_id: string; credential_id: string; credential_name: string; tier: number }>(
    `SELECT uc.workos_user_id, uc.credential_id, cc.name AS credential_name, cc.tier
     FROM user_credentials uc
     JOIN certification_credentials cc ON cc.id = uc.credential_id
     WHERE uc.workos_user_id = ANY($1)`,
    [memberIds]
  );

  // Get progress for all org members
  const progressResult = await query<{ workos_user_id: string; status: string; count: number }>(
    `SELECT workos_user_id, status, COUNT(*)::int AS count
     FROM learner_progress
     WHERE workos_user_id = ANY($1) AND status IN ('completed', 'tested_out', 'in_progress')
     GROUP BY workos_user_id, status`,
    [memberIds]
  );

  // Build per-member data
  const credsByUser = new Map<string, OrgMemberCredential[]>();
  for (const row of credsResult.rows) {
    const list = credsByUser.get(row.workos_user_id) || [];
    list.push({ id: row.credential_id, name: row.credential_name, tier: row.tier });
    credsByUser.set(row.workos_user_id, list);
  }

  const progressByUser = new Map<string, { completed: number; in_progress: number }>();
  for (const row of progressResult.rows) {
    const entry = progressByUser.get(row.workos_user_id) || { completed: 0, in_progress: 0 };
    if (row.status === 'completed' || row.status === 'tested_out') entry.completed += row.count;
    if (row.status === 'in_progress') entry.in_progress = row.count;
    progressByUser.set(row.workos_user_id, entry);
  }

  const members: OrgMemberCertification[] = membersResult.rows.map(m => ({
    user_id: m.workos_user_id,
    first_name: m.first_name || '',
    last_name: m.last_name || '',
    credentials: credsByUser.get(m.workos_user_id) || [],
    modules_completed: progressByUser.get(m.workos_user_id)?.completed || 0,
    modules_in_progress: progressByUser.get(m.workos_user_id)?.in_progress || 0,
  }));

  // Aggregate credential counts
  const credCounts = new Map<string, { credential: string; tier: number; count: number }>();
  for (const row of credsResult.rows) {
    const existing = credCounts.get(row.credential_id);
    if (existing) {
      existing.count++;
    } else {
      credCounts.set(row.credential_id, { credential: row.credential_name, tier: row.tier, count: 1 });
    }
  }

  return {
    total_members: memberIds.length,
    members_with_credentials: new Set(credsResult.rows.map(r => r.workos_user_id)).size,
    credentials_earned: [...credCounts.values()].sort((a, b) => a.tier - b.tier),
    members,
  };
}

// =====================================================
// CERTIFICATION EXPECTATIONS
// =====================================================

export interface CertExpectation {
  id: string;
  workos_organization_id: string;
  email: string;
  invited_by: string;
  workos_user_id: string | null;
  credential_target: string | null;
  status: 'invited' | 'joined' | 'started' | 'completed' | 'declined';
  invited_at: string;
  joined_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  declined_at: string | null;
  snooze_until: string | null;
  last_resent_at: string | null;
}

/**
 * Create a certification expectation. Returns null if one already exists for this org+email.
 */
export async function createCertExpectation(
  orgId: string,
  email: string,
  invitedBy: string,
  opts?: { credentialTarget?: string; status?: CertExpectation['status']; workosUserId?: string }
): Promise<CertExpectation | null> {
  const result = await query<CertExpectation>(
    `INSERT INTO certification_expectations (workos_organization_id, email, invited_by, credential_target, status, workos_user_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (workos_organization_id, email) DO NOTHING
     RETURNING *`,
    [orgId, email.toLowerCase().trim(), invitedBy, opts?.credentialTarget || null, opts?.status || 'invited', opts?.workosUserId || null]
  );
  return result.rows[0] || null;
}

/**
 * Get all expectations for an org, with inviter name.
 */
export async function getCertExpectations(orgId: string): Promise<Array<CertExpectation & { invited_by_name: string }>> {
  const result = await query<CertExpectation & { invited_by_name: string }>(
    `SELECT ce.*,
            COALESCE(NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''), u.email, 'Unknown') AS invited_by_name
     FROM certification_expectations ce
     LEFT JOIN users u ON u.workos_user_id = ce.invited_by
     WHERE ce.workos_organization_id = $1
     ORDER BY ce.invited_at DESC`,
    [orgId]
  );
  return result.rows;
}

/**
 * Match a newly-joined org member to a pending expectation by email.
 */
export async function matchExpectationToUser(
  orgId: string,
  email: string,
  workosUserId: string
): Promise<CertExpectation | null> {
  const result = await query<CertExpectation>(
    `UPDATE certification_expectations
     SET workos_user_id = $3, status = 'joined', joined_at = NOW()
     WHERE workos_organization_id = $1
       AND LOWER(email) = LOWER($2)
       AND status = 'invited'
     RETURNING *`,
    [orgId, email, workosUserId]
  );
  return result.rows[0] || null;
}

/**
 * Get a user's expectation for an org (by workos_user_id).
 */
export async function getCertExpectationForUser(
  orgId: string,
  workosUserId: string
): Promise<CertExpectation | null> {
  const result = await query<CertExpectation>(
    `SELECT * FROM certification_expectations
     WHERE workos_organization_id = $1 AND workos_user_id = $2
     LIMIT 1`,
    [orgId, workosUserId]
  );
  return result.rows[0] || null;
}

/**
 * Reconcile expectation status based on actual learner progress and credentials.
 * Called lazily when the certification summary is loaded.
 */
export async function reconcileExpectationProgress(workosUserId: string, orgId: string): Promise<void> {
  const expectation = await getCertExpectationForUser(orgId, workosUserId);
  if (!expectation || expectation.status === 'completed' || expectation.status === 'declined') return;

  // Check if they have any credentials
  const creds = await getUserCredentials(workosUserId);
  if (creds.length > 0) {
    await query(
      `UPDATE certification_expectations SET status = 'completed', completed_at = NOW()
       WHERE id = $1 AND status != 'completed'`,
      [expectation.id]
    );
    return;
  }

  // Check if they started any modules
  const progress = await getProgress(workosUserId);
  const hasStarted = progress.some(p => p.status === 'in_progress' || p.status === 'completed' || p.status === 'tested_out');
  if (hasStarted && expectation.status !== 'started') {
    await query(
      `UPDATE certification_expectations SET status = 'started', started_at = COALESCE(started_at, NOW())
       WHERE id = $1 AND status IN ('invited', 'joined')`,
      [expectation.id]
    );
  }
}

/**
 * Get team cert progress counts for an org.
 */
export async function getOrgCertProgress(orgId: string): Promise<{ certified: number; total: number }> {
  const result = await query<{ certified: string; total: string }>(
    `SELECT
       COUNT(DISTINCT CASE WHEN uc.id IS NOT NULL THEN om.workos_user_id END)::text AS certified,
       COUNT(DISTINCT om.workos_user_id)::text AS total
     FROM organization_memberships om
     LEFT JOIN user_credentials uc ON uc.workos_user_id = om.workos_user_id
     WHERE om.workos_organization_id = $1`,
    [orgId]
  );
  const row = result.rows[0];
  return {
    certified: parseInt(row?.certified || '0'),
    total: parseInt(row?.total || '0'),
  };
}

/**
 * Decline a certification expectation (learner opts out).
 */
export async function declineCertExpectation(
  orgId: string,
  workosUserId: string
): Promise<CertExpectation | null> {
  const result = await query<CertExpectation>(
    `UPDATE certification_expectations
     SET status = 'declined', declined_at = NOW(), snooze_until = NULL
     WHERE workos_organization_id = $1 AND workos_user_id = $2
       AND status NOT IN ('completed', 'declined')
     RETURNING *`,
    [orgId, workosUserId]
  );
  return result.rows[0] || null;
}

/**
 * Snooze certification nudges for a period.
 */
export async function snoozeCertExpectation(
  orgId: string,
  workosUserId: string,
  days: number = 7
): Promise<CertExpectation | null> {
  const result = await query<CertExpectation>(
    `UPDATE certification_expectations
     SET snooze_until = NOW() + INTERVAL '1 day' * $3
     WHERE workos_organization_id = $1 AND workos_user_id = $2
       AND status NOT IN ('completed', 'declined')
     RETURNING *`,
    [orgId, workosUserId, days]
  );
  return result.rows[0] || null;
}

/**
 * Mark an invitation as re-sent. Only allowed once (last_resent_at must be null).
 */
export async function resendCertExpectation(
  expectationId: string,
  orgId: string
): Promise<CertExpectation | null> {
  const result = await query<CertExpectation>(
    `UPDATE certification_expectations
     SET last_resent_at = NOW()
     WHERE id = $1 AND workos_organization_id = $2
       AND status = 'invited' AND last_resent_at IS NULL
     RETURNING *`,
    [expectationId, orgId]
  );
  return result.rows[0] || null;
}

/**
 * Get aggregate certification stats (for public social proof).
 */
export async function getCertAggregateStats(): Promise<{ totalCertified: number; totalOrgs: number }> {
  const result = await query<{ certified: string; orgs: string }>(
    `SELECT
       COUNT(DISTINCT uc.workos_user_id)::text AS certified,
       COUNT(DISTINCT om.workos_organization_id)::text AS orgs
     FROM user_credentials uc
     JOIN organization_memberships om ON om.workos_user_id = uc.workos_user_id`
  );
  const row = result.rows[0];
  return {
    totalCertified: parseInt(row?.certified || '0'),
    totalOrgs: parseInt(row?.orgs || '0'),
  };
}

// =====================================================
// TEACHING CHECKPOINTS
// =====================================================

export interface TeachingCheckpoint {
  id: string;
  workos_user_id: string;
  module_id: string;
  thread_id: string | null;
  concepts_covered: string[];
  concepts_remaining: string[];
  learner_strengths: string[];
  learner_gaps: string[];
  current_phase: string;
  preliminary_scores: Record<string, number> | null;
  demonstrations_verified: string[];
  demonstration_evidence: Record<string, string> | null;
  notes: string | null;
  created_at: string;
}

export async function saveTeachingCheckpoint(checkpoint: {
  workos_user_id: string;
  module_id: string;
  thread_id?: string;
  concepts_covered: string[];
  concepts_remaining: string[];
  learner_strengths?: string[];
  learner_gaps?: string[];
  current_phase: string;
  preliminary_scores?: Record<string, number>;
  demonstrations_verified?: string[];
  demonstration_evidence?: Record<string, string>;
  notes?: string;
}): Promise<TeachingCheckpoint> {
  // query() retries transient connection failures. Keep the ID stable for
  // that retry so a successful-but-disconnected INSERT cannot create a second
  // checkpoint, while separate checkpoint calls still create history rows.
  const checkpointId = randomUUID();
  const result = await query<TeachingCheckpoint>(
    `INSERT INTO teaching_checkpoints
       (id, workos_user_id, module_id, thread_id, concepts_covered, concepts_remaining,
        learner_strengths, learner_gaps, current_phase, preliminary_scores,
        demonstrations_verified, demonstration_evidence, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (id) DO UPDATE
       SET id = EXCLUDED.id
     RETURNING *`,
    [
      checkpointId,
      checkpoint.workos_user_id,
      checkpoint.module_id,
      checkpoint.thread_id || null,
      Array.isArray(checkpoint.concepts_covered) ? checkpoint.concepts_covered : [],
      Array.isArray(checkpoint.concepts_remaining) ? checkpoint.concepts_remaining : [],
      Array.isArray(checkpoint.learner_strengths) ? checkpoint.learner_strengths : [],
      Array.isArray(checkpoint.learner_gaps) ? checkpoint.learner_gaps : [],
      checkpoint.current_phase,
      checkpoint.preliminary_scores ? JSON.stringify(checkpoint.preliminary_scores) : null,
      Array.isArray(checkpoint.demonstrations_verified) ? checkpoint.demonstrations_verified : [],
      checkpoint.demonstration_evidence ? JSON.stringify(checkpoint.demonstration_evidence) : null,
      checkpoint.notes || null,
    ]
  );
  return result.rows[0];
}

export async function getLatestCheckpoint(
  userId: string,
  moduleId: string
): Promise<TeachingCheckpoint | null> {
  const result = await query<TeachingCheckpoint>(
    `SELECT * FROM teaching_checkpoints
     WHERE workos_user_id = $1 AND module_id = $2
     ORDER BY created_at DESC LIMIT 1`,
    [userId, moduleId]
  );
  return result.rows[0] || null;
}

export async function getTeachingCheckpointForAttempt(input: {
  checkpointId: string;
  userId: string;
  moduleId: string;
  threadId: string;
}): Promise<TeachingCheckpoint | null> {
  const result = await query<TeachingCheckpoint>(
    `SELECT * FROM teaching_checkpoints
     WHERE id = $1
       AND workos_user_id = $2
       AND module_id = $3
       AND thread_id = $4`,
    [input.checkpointId, input.userId, input.moduleId, input.threadId],
  );
  return result.rows[0] || null;
}

export async function getLatestCheckpointForThread(
  userId: string,
  moduleId: string,
  threadId: string
): Promise<TeachingCheckpoint | null> {
  const result = await query<TeachingCheckpoint>(
    `SELECT * FROM teaching_checkpoints
     WHERE workos_user_id = $1 AND module_id = $2 AND thread_id = $3
     ORDER BY created_at DESC LIMIT 1`,
    [userId, moduleId, threadId]
  );
  return result.rows[0] || null;
}

// =====================================================
// ADMIN ANALYTICS
// =====================================================

export interface AdminOverviewMetrics {
  totals: {
    learners: number;
    credentials_issued: number;
    modules_completed: number;
    modules_started: number;
    abandoned: number;
    total_sessions: number;
    stuck_attempts: number;
  };
  credentials_by_tier: Array<{ tier: number; name: string; count: number; badges_issued: number }>;
  module_completion: Array<{
    module_id: string;
    title: string;
    started: number;
    completed: number;
    rate: number;
    avg_score: number | null;
    avg_duration_minutes: number | null;
    avg_engagement_minutes: number | null;
    avg_session_count: number | null;
    abandoned: number;
    sessions: number;
    dimensions: Array<{ name: string; avg_score: number }>;
  }>;
}

export async function getAdminOverviewMetrics(): Promise<AdminOverviewMetrics> {
  // Totals
  const totalsResult = await query<{
    learners: string; credentials_issued: string;
    modules_completed: string; modules_started: string; abandoned: string;
    total_sessions: string; stuck_attempts: string;
  }>(
    `SELECT
       (SELECT COUNT(DISTINCT workos_user_id) FROM learner_progress)::text AS learners,
       (SELECT COUNT(*) FROM user_credentials)::text AS credentials_issued,
       (SELECT COUNT(*) FROM learner_progress WHERE status IN ('completed', 'tested_out'))::text AS modules_completed,
       (SELECT COUNT(*) FROM learner_progress)::text AS modules_started,
       (SELECT COUNT(*) FROM learner_progress lp WHERE lp.status = 'in_progress'
          AND COALESCE(
            (SELECT MAX(tc.created_at) FROM teaching_checkpoints tc
             WHERE tc.workos_user_id = lp.workos_user_id AND tc.module_id = lp.module_id),
            lp.started_at
          ) < NOW() - INTERVAL '3 days')::text AS abandoned,
       (SELECT COUNT(DISTINCT thread_id) FROM teaching_checkpoints)::text AS total_sessions,
       (SELECT COUNT(*) FROM certification_attempts
        WHERE status = 'in_progress'
          AND started_at < NOW() - INTERVAL '7 days')::text AS stuck_attempts`
  );
  const t = totalsResult.rows[0];

  // Credentials by tier
  const credResult = await query<{ tier: number; name: string; count: string; badges_issued: string }>(
    `SELECT cc.tier, cc.name, COUNT(uc.id)::text AS count,
            CASE WHEN cc.certifier_group_id IS NULL THEN COUNT(uc.id)
                 ELSE COUNT(CASE WHEN uc.certifier_credential_id IS NOT NULL THEN 1 END)
            END::text AS badges_issued
     FROM certification_credentials cc
     LEFT JOIN user_credentials uc ON uc.credential_id = cc.id
     GROUP BY cc.id, cc.tier, cc.name, cc.sort_order, cc.certifier_group_id
     ORDER BY cc.sort_order`
  );

  // Module completion with dimension averages and engagement time
  const moduleResult = await query<{
    module_id: string; title: string; started: string; completed: string;
    avg_score: string | null; avg_duration_minutes: string | null;
    avg_engagement_minutes: string | null; avg_session_count: string | null;
    abandoned: string; sessions: string;
  }>(
    `SELECT
       m.id AS module_id,
       m.title,
       COUNT(lp.id)::text AS started,
       COUNT(CASE WHEN lp.status IN ('completed', 'tested_out') THEN 1 END)::text AS completed,
       ROUND(AVG(CASE WHEN lp.score IS NOT NULL
         THEN (SELECT AVG(v::numeric) FROM jsonb_each_text(lp.score) AS x(k, v))
       END))::text AS avg_score,
       ROUND(AVG(CASE WHEN lp.status IN ('completed', 'tested_out') AND lp.started_at IS NOT NULL
         THEN EXTRACT(EPOCH FROM (
           COALESCE(
             (SELECT MAX(tc.created_at) FROM teaching_checkpoints tc
              WHERE tc.workos_user_id = lp.workos_user_id AND tc.module_id = lp.module_id),
             lp.completed_at
           ) - lp.started_at
         )) / 60
       END))::text AS avg_duration_minutes,
       ROUND(AVG(et.engagement_minutes) FILTER (WHERE lp.status IN ('completed', 'tested_out')), 1)::text AS avg_engagement_minutes,
       ROUND(AVG(et.session_count) FILTER (WHERE lp.status IN ('completed', 'tested_out')), 1)::text AS avg_session_count,
       COUNT(CASE WHEN lp.status = 'in_progress'
         AND COALESCE(
           (SELECT MAX(tc.created_at) FROM teaching_checkpoints tc
            WHERE tc.workos_user_id = lp.workos_user_id AND tc.module_id = lp.module_id),
           lp.started_at
         ) < NOW() - INTERVAL '3 days' THEN 1
       END)::text AS abandoned,
       COALESCE((SELECT COUNT(DISTINCT tc.thread_id) FROM teaching_checkpoints tc WHERE tc.module_id = m.id), 0)::text AS sessions
     FROM certification_modules m
     LEFT JOIN learner_progress lp ON lp.module_id = m.id
     LEFT JOIN learner_engagement_time et ON et.progress_id = lp.id
     GROUP BY m.id, m.title, m.track_id, m.sort_order
     ORDER BY m.track_id, m.sort_order`
  );

  // Dimension-level averages for completed modules
  const dimResult = await query<{ module_id: string; dim_name: string; avg_score: string }>(
    `SELECT lp.module_id, x.key AS dim_name, ROUND(AVG(x.value::numeric))::text AS avg_score
     FROM learner_progress lp, jsonb_each_text(lp.score) AS x(key, value)
     WHERE lp.status IN ('completed', 'tested_out') AND lp.score IS NOT NULL
     GROUP BY lp.module_id, x.key
     ORDER BY lp.module_id, x.key`
  );

  const dimsByModule = new Map<string, Array<{ name: string; avg_score: number }>>();
  for (const row of dimResult.rows) {
    const dims = dimsByModule.get(row.module_id) || [];
    dims.push({ name: row.dim_name, avg_score: parseInt(row.avg_score) });
    dimsByModule.set(row.module_id, dims);
  }

  return {
    totals: {
      learners: parseInt(t.learners),
      credentials_issued: parseInt(t.credentials_issued),
      modules_completed: parseInt(t.modules_completed),
      modules_started: parseInt(t.modules_started),
      abandoned: parseInt(t.abandoned),
      total_sessions: parseInt(t.total_sessions),
      stuck_attempts: parseInt(t.stuck_attempts),
    },
    credentials_by_tier: credResult.rows.map(r => ({
      tier: r.tier, name: r.name, count: parseInt(r.count), badges_issued: parseInt(r.badges_issued),
    })),
    module_completion: moduleResult.rows.map(r => {
      const started = parseInt(r.started);
      const completed = parseInt(r.completed);
      return {
        module_id: r.module_id,
        title: r.title,
        started,
        completed,
        rate: started > 0 ? Math.round((completed / started) * 100) : 0,
        avg_score: r.avg_score ? parseInt(r.avg_score) : null,
        avg_duration_minutes: r.avg_duration_minutes ? parseInt(r.avg_duration_minutes) : null,
        avg_engagement_minutes: r.avg_engagement_minutes ? parseFloat(r.avg_engagement_minutes) : null,
        avg_session_count: r.avg_session_count ? parseFloat(r.avg_session_count) : null,
        abandoned: parseInt(r.abandoned),
        sessions: parseInt(r.sessions),
        dimensions: dimsByModule.get(r.module_id) || [],
      };
    }),
  };
}

export interface AdminLearnerSummary {
  workos_user_id: string;
  name: string;
  email: string;
  modules_completed: number;
  modules_in_progress: number;
  credentials: Array<{ name: string; tier: number }>;
  last_active: string | null;
}

export interface AdminLearnerListResult {
  learners: AdminLearnerSummary[];
  total: number;
  page: number;
  limit: number;
}

export async function getAdminLearnerList(options: {
  search?: string;
  status?: 'all' | 'active' | 'stuck' | 'completed';
  page?: number;
  limit?: number;
} = {}): Promise<AdminLearnerListResult> {
  const page = options.page || 1;
  const limit = Math.min(options.limit || 20, 100);
  const offset = (page - 1) * limit;

  let whereClause = 'WHERE (lp.id IS NOT NULL OR tc.id IS NOT NULL)'; // has progress or teaching evidence
  const params: (string | number)[] = [];
  let paramIdx = 1;

  if (options.search) {
    whereClause += ` AND (u.first_name ILIKE $${paramIdx} OR u.last_name ILIKE $${paramIdx} OR u.email ILIKE $${paramIdx})`;
    params.push(`%${options.search}%`);
    paramIdx++;
  }

  if (options.status === 'active') {
    whereClause += ` AND EXISTS (SELECT 1 FROM learner_progress lp2 WHERE lp2.workos_user_id = u.workos_user_id AND lp2.status = 'in_progress' AND lp2.started_at >= NOW() - INTERVAL '7 days')`;
  } else if (options.status === 'stuck') {
    whereClause += ` AND EXISTS (SELECT 1 FROM learner_progress lp2 WHERE lp2.workos_user_id = u.workos_user_id AND lp2.status = 'in_progress' AND lp2.started_at < NOW() - INTERVAL '7 days')`;
  } else if (options.status === 'completed') {
    whereClause += ` AND EXISTS (SELECT 1 FROM user_credentials uc WHERE uc.workos_user_id = u.workos_user_id)`;
  }

  // Count total matching
  const countResult = await query<{ count: string }>(
    `SELECT COUNT(DISTINCT u.workos_user_id)::text AS count
     FROM users u
     LEFT JOIN learner_progress lp ON lp.workos_user_id = u.workos_user_id
     LEFT JOIN teaching_checkpoints tc ON tc.workos_user_id = u.workos_user_id
     ${whereClause}`,
    params
  );
  const total = parseInt(countResult.rows[0]?.count || '0');

  // Get paginated learners
  const learnersResult = await query<{
    workos_user_id: string; first_name: string | null; last_name: string | null; email: string;
    modules_completed: string; modules_in_progress: string; last_active: string | null;
  }>(
    `SELECT
       u.workos_user_id,
       u.first_name,
       u.last_name,
       u.email,
       COUNT(DISTINCT CASE WHEN lp.status IN ('completed', 'tested_out') THEN lp.id END)::text AS modules_completed,
       COUNT(DISTINCT CASE WHEN lp.status = 'in_progress' THEN lp.id END)::text AS modules_in_progress,
       MAX(GREATEST(
         COALESCE(lp.completed_at, lp.started_at, 'epoch'::timestamptz),
         COALESCE(tc.created_at, 'epoch'::timestamptz)
       ))::text AS last_active
     FROM users u
     LEFT JOIN learner_progress lp ON lp.workos_user_id = u.workos_user_id
     LEFT JOIN teaching_checkpoints tc ON tc.workos_user_id = u.workos_user_id
     ${whereClause}
     GROUP BY u.workos_user_id, u.first_name, u.last_name, u.email
     ORDER BY MAX(GREATEST(
       COALESCE(lp.completed_at, lp.started_at, 'epoch'::timestamptz),
       COALESCE(tc.created_at, 'epoch'::timestamptz)
     )) DESC NULLS LAST
     LIMIT $${paramIdx} OFFSET $${paramIdx + 1}`,
    [...params, limit, offset]
  );

  // Get credentials for these learners
  const learnerIds = learnersResult.rows.map(r => r.workos_user_id);
  let credMap = new Map<string, Array<{ name: string; tier: number }>>();
  if (learnerIds.length > 0) {
    const credsResult = await query<{ workos_user_id: string; name: string; tier: number }>(
      `SELECT uc.workos_user_id, cc.name, cc.tier
       FROM user_credentials uc
       JOIN certification_credentials cc ON cc.id = uc.credential_id
       WHERE uc.workos_user_id = ANY($1)
       ORDER BY cc.tier`,
      [learnerIds]
    );
    for (const row of credsResult.rows) {
      const list = credMap.get(row.workos_user_id) || [];
      list.push({ name: row.name, tier: row.tier });
      credMap.set(row.workos_user_id, list);
    }
  }

  return {
    learners: learnersResult.rows.map(r => ({
      workos_user_id: r.workos_user_id,
      name: [r.first_name, r.last_name].filter(Boolean).join(' ') || 'Unknown',
      email: r.email,
      modules_completed: parseInt(r.modules_completed),
      modules_in_progress: parseInt(r.modules_in_progress),
      credentials: credMap.get(r.workos_user_id) || [],
      last_active: r.last_active,
    })),
    total,
    page,
    limit,
  };
}

export interface AdminLearnerDetail {
  user: { name: string; email: string };
  progress: Array<{
    module_id: string;
    title: string;
    status: string;
    started_at: string | null;
    completed_at: string | null;
    score: Record<string, number> | null;
    attempts: number;
  }>;
  credentials: Array<{
    credential_id: string;
    name: string;
    tier: number;
    awarded_at: string;
    certifier_credential_id: string | null;
    certifier_public_id: string | null;
    certifier_badge_url: string | null;
    certifier_configured: boolean;
    certifier_issuance_state: string;
    certifier_delivery_state: string;
  }>;
  checkpoints: Array<{
    id: string;
    module_id: string;
    thread_id: string | null;
    current_phase: string;
    concepts_covered: string[];
    concepts_remaining: string[];
    preliminary_scores: Record<string, number> | null;
    demonstrations_verified: string[];
    notes: string | null;
    created_at: string;
  }>;
}

export async function getAdminLearnerDetail(userId: string): Promise<AdminLearnerDetail | null> {
  const userResult = await query<{ first_name: string | null; last_name: string | null; email: string }>(
    'SELECT first_name, last_name, email FROM users WHERE workos_user_id = $1',
    [userId]
  );
  if (userResult.rows.length === 0) return null;
  const u = userResult.rows[0];

  const [progressResult, credsResult, checkpointsResult] = await Promise.all([
    query<{
      module_id: string; title: string; status: string;
      started_at: string | null; completed_at: string | null;
      score: Record<string, number> | null; attempts: number;
    }>(
      `SELECT lp.module_id, m.title, lp.status, lp.started_at, lp.completed_at, lp.score, lp.attempts
       FROM learner_progress lp
       JOIN certification_modules m ON m.id = lp.module_id
       WHERE lp.workos_user_id = $1
       ORDER BY m.track_id, m.sort_order`,
      [userId]
    ),
    query<{
      credential_id: string; name: string; tier: number; awarded_at: string;
      certifier_credential_id: string | null; certifier_public_id: string | null;
      certifier_badge_url: string | null; certifier_configured: boolean;
      certifier_issuance_state: string; certifier_delivery_state: string;
    }>(
      `SELECT cc.id AS credential_id, cc.name, cc.tier, uc.awarded_at,
              uc.certifier_credential_id, uc.certifier_public_id, uc.certifier_badge_url,
              uc.certifier_issuance_state, uc.certifier_delivery_state,
              (cc.certifier_group_id IS NOT NULL) AS certifier_configured
       FROM user_credentials uc
       JOIN certification_credentials cc ON cc.id = uc.credential_id
       WHERE uc.workos_user_id = $1
       ORDER BY cc.tier`,
      [userId]
    ),
    query<{
      id: string; module_id: string; thread_id: string | null; current_phase: string;
      concepts_covered: string[]; concepts_remaining: string[];
      preliminary_scores: Record<string, number> | null; demonstrations_verified: string[];
      notes: string | null; created_at: string;
    }>(
      `SELECT DISTINCT ON (module_id)
          id, module_id, thread_id, current_phase, concepts_covered, concepts_remaining,
          preliminary_scores, demonstrations_verified, notes, created_at
       FROM teaching_checkpoints
       WHERE workos_user_id = $1
       ORDER BY module_id, created_at DESC`,
      [userId]
    ),
  ]);

  return {
    user: {
      name: [u.first_name, u.last_name].filter(Boolean).join(' ') || 'Unknown',
      email: u.email,
    },
    progress: progressResult.rows,
    credentials: credsResult.rows,
    checkpoints: checkpointsResult.rows,
  };
}

// =====================================================
// ENGAGEMENT TIME
// =====================================================

/**
 * Refresh the learner_engagement_time materialized view.
 * Called after module completion so admin metrics reflect the latest data.
 * Uses CONCURRENTLY to avoid locking reads during refresh.
 */
export async function refreshEngagementTime(): Promise<void> {
  // REFRESH MATERIALIZED VIEW CONCURRENTLY cannot run inside a transaction.
  // Rely on the role-level statement_timeout (set to 120s via ALTER ROLE for
  // this specific need, or accept the 30s default — the view is non-critical).
  try {
    await query('REFRESH MATERIALIZED VIEW CONCURRENTLY learner_engagement_time');
  } catch (error) {
    // Non-critical — view will be stale until next refresh
    logger.warn({ error }, 'Failed to refresh engagement time view');
  }
}

// =====================================================
// ABANDONMENT ANALYSIS
// =====================================================

export interface AbandonmentSegment {
  module_id: string;
  segment: 'bounced' | 'early_drop' | 'shallow_drop' | 'deep_drop';
  count: number;
  avg_user_messages: number;
}

/**
 * Segment abandoned learners by engagement depth.
 * - bounced: 0-2 messages (barely engaged)
 * - early_drop: 3-5 messages (engaged briefly)
 * - shallow_drop: 6-9 messages (moderate engagement)
 * - deep_drop: 10+ messages (engaged significantly then left)
 */
export async function getAbandonmentSegments(): Promise<AbandonmentSegment[]> {
  const result = await query<{
    module_id: string; segment: string; count: string; avg_user_messages: string;
  }>(
    `WITH abandoned AS (
      SELECT lp.module_id, lp.workos_user_id, lp.addie_thread_id
      FROM learner_progress lp
      WHERE lp.status = 'in_progress'
        AND COALESCE(
          (SELECT MAX(tc.created_at) FROM teaching_checkpoints tc
           WHERE tc.workos_user_id = lp.workos_user_id AND tc.module_id = lp.module_id),
          lp.started_at
        ) < NOW() - INTERVAL '3 days'
    ),
    msg_counts AS (
      SELECT a.module_id, a.workos_user_id,
        COUNT(*) FILTER (WHERE m.role = 'user') AS user_msgs
      FROM abandoned a
      LEFT JOIN addie_threads t ON t.thread_id::text = a.addie_thread_id OR t.external_id = a.addie_thread_id
      LEFT JOIN addie_thread_messages m ON m.thread_id = t.thread_id
      GROUP BY a.module_id, a.workos_user_id
    )
    SELECT
      module_id,
      CASE
        WHEN user_msgs <= 2 THEN 'bounced'
        WHEN user_msgs <= 5 THEN 'early_drop'
        WHEN user_msgs <= 9 THEN 'shallow_drop'
        ELSE 'deep_drop'
      END AS segment,
      COUNT(*)::text AS count,
      ROUND(AVG(user_msgs), 1)::text AS avg_user_messages
    FROM msg_counts
    GROUP BY module_id, segment
    ORDER BY module_id, segment`
  );

  return result.rows.map(r => ({
    module_id: r.module_id,
    segment: r.segment as AbandonmentSegment['segment'],
    count: parseInt(r.count),
    avg_user_messages: parseFloat(r.avg_user_messages),
  }));
}

/**
 * Where in the module do learners abandon? Uses last checkpoint to determine
 * how far they got (phase, concepts covered vs remaining).
 */
export async function getAbandonPoints(): Promise<Array<{
  module_id: string;
  current_phase: string;
  concepts_covered: number;
  concepts_remaining: number;
  count: number;
}>> {
  const result = await query<{
    module_id: string; current_phase: string;
    concepts_covered: string; concepts_remaining: string; count: string;
  }>(
    `SELECT
       tc.module_id,
       tc.current_phase,
       array_length(tc.concepts_covered, 1)::text AS concepts_covered,
       COALESCE(array_length(tc.concepts_remaining, 1), 0)::text AS concepts_remaining,
       COUNT(*)::text AS count
     FROM learner_progress lp
     JOIN LATERAL (
       SELECT * FROM teaching_checkpoints tc2
       WHERE tc2.workos_user_id = lp.workos_user_id AND tc2.module_id = lp.module_id
       ORDER BY tc2.created_at DESC LIMIT 1
     ) tc ON true
     WHERE lp.status = 'in_progress'
       AND COALESCE(tc.created_at, lp.started_at) < NOW() - INTERVAL '3 days'
     GROUP BY tc.module_id, tc.current_phase,
       array_length(tc.concepts_covered, 1), array_length(tc.concepts_remaining, 1)
     ORDER BY COUNT(*) DESC`
  );

  return result.rows.map(r => ({
    module_id: r.module_id,
    current_phase: r.current_phase,
    concepts_covered: parseInt(r.concepts_covered || '0'),
    concepts_remaining: parseInt(r.concepts_remaining || '0'),
    count: parseInt(r.count),
  }));
}

// =====================================================
// COACHING INTENSITY & ANALYTICS
// =====================================================

/**
 * Get coaching intensity per module: how many user messages on average
 * before completion. Higher = more coaching needed.
 */
export async function getCoachingIntensity(): Promise<Array<{
  module_id: string;
  avg_user_messages: number;
  avg_total_messages: number;
  completions: number;
}>> {
  const result = await query<{
    module_id: string; avg_user: string; avg_total: string; completions: string;
  }>(
    `SELECT
       lp.module_id,
       ROUND(AVG(msg.user_count), 1)::text AS avg_user,
       ROUND(AVG(msg.total_count), 1)::text AS avg_total,
       COUNT(*)::text AS completions
     FROM learner_progress lp
     JOIN LATERAL (
       SELECT
         COUNT(*) FILTER (WHERE m.role = 'user') AS user_count,
         COUNT(*) AS total_count
       FROM addie_threads t
       JOIN addie_thread_messages m ON m.thread_id = t.thread_id
       WHERE (t.thread_id::text = lp.addie_thread_id OR t.external_id = lp.addie_thread_id)
         AND m.created_at >= lp.started_at
     ) msg ON true
     WHERE lp.status IN ('completed', 'tested_out')
       AND lp.addie_thread_id IS NOT NULL
     GROUP BY lp.module_id
     ORDER BY lp.module_id`
  );

  return result.rows.map(r => ({
    module_id: r.module_id,
    avg_user_messages: parseFloat(r.avg_user),
    avg_total_messages: parseFloat(r.avg_total),
    completions: parseInt(r.completions),
  }));
}

/**
 * Completion velocity by cohort week. Tracks whether the learning experience
 * is improving over time.
 */
export async function getCohortVelocity(): Promise<Array<{
  cohort_week: string;
  module_id: string;
  started: number;
  completed: number;
  completion_rate: number;
}>> {
  const result = await query<{
    cohort_week: string; module_id: string;
    started: string; completed: string;
  }>(
    `SELECT
       DATE_TRUNC('week', lp.started_at)::date::text AS cohort_week,
       lp.module_id,
       COUNT(*)::text AS started,
       COUNT(*) FILTER (WHERE lp.status IN ('completed', 'tested_out'))::text AS completed
     FROM learner_progress lp
     WHERE lp.started_at IS NOT NULL
     GROUP BY 1, 2
     ORDER BY 1, 2`
  );

  return result.rows.map(r => {
    const started = parseInt(r.started);
    const completed = parseInt(r.completed);
    return {
      cohort_week: r.cohort_week,
      module_id: r.module_id,
      started,
      completed,
      completion_rate: started > 0 ? Math.round((completed / started) * 100) : 0,
    };
  });
}

// =====================================================
// CERTIFICATION GOALS
// =====================================================

export interface CertGoal {
  id: string;
  workos_organization_id: string;
  credential_id: string;
  target_count: number;
  deadline: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  // Joined fields
  credential_name?: string;
  credential_tier?: number;
  current_count?: number;
}

/**
 * Create or update a certification goal for an organization.
 */
export async function createOrUpdateCertGoal(
  orgId: string,
  credentialId: string,
  targetCount: number,
  deadline: string | null,
  createdBy: string,
): Promise<CertGoal> {
  const result = await query<CertGoal>(
    `INSERT INTO certification_goals (workos_organization_id, credential_id, target_count, deadline, created_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (workos_organization_id, credential_id) DO UPDATE
       SET target_count = EXCLUDED.target_count,
           deadline = EXCLUDED.deadline,
           updated_at = NOW()
     RETURNING *`,
    [orgId, credentialId, targetCount, deadline, createdBy]
  );
  return result.rows[0];
}

/**
 * Get all certification goals for an org with current progress.
 */
export async function getCertGoals(orgId: string): Promise<CertGoal[]> {
  const result = await query<CertGoal>(
    `SELECT cg.*, cc.name AS credential_name, cc.tier AS credential_tier,
       (SELECT COUNT(DISTINCT uc.workos_user_id)
        FROM user_credentials uc
        JOIN organization_memberships om ON om.workos_user_id = uc.workos_user_id
        WHERE om.workos_organization_id = cg.workos_organization_id
          AND uc.credential_id = cg.credential_id
       )::int AS current_count
     FROM certification_goals cg
     JOIN certification_credentials cc ON cc.id = cg.credential_id
     WHERE cg.workos_organization_id = $1
     ORDER BY cc.tier, cc.sort_order`,
    [orgId]
  );
  return result.rows;
}

/**
 * Delete a certification goal.
 */
export async function deleteCertGoal(id: string, orgId: string): Promise<boolean> {
  const result = await query(
    `DELETE FROM certification_goals WHERE id = $1 AND workos_organization_id = $2`,
    [id, orgId]
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Get stalled learners for an org: users with expectations (joined/started)
 * who have no module progress update in the last 14 days.
 */
export async function getStalledLearners(orgId: string): Promise<Array<{
  workos_user_id: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  status: string;
  last_activity: string | null;
}>> {
  const result = await query<{
    workos_user_id: string;
    email: string;
    first_name: string | null;
    last_name: string | null;
    status: string;
    last_activity: string | null;
  }>(
    `SELECT ce.workos_user_id, ce.email, u.first_name, u.last_name, ce.status,
       (SELECT MAX(COALESCE(lp.completed_at, lp.started_at))
        FROM learner_progress lp
        WHERE lp.workos_user_id = ce.workos_user_id
       ) AS last_activity
     FROM certification_expectations ce
     LEFT JOIN users u ON u.workos_user_id = ce.workos_user_id
     WHERE ce.workos_organization_id = $1
       AND ce.status IN ('joined', 'started')
       AND ce.workos_user_id IS NOT NULL
       AND (ce.snooze_until IS NULL OR ce.snooze_until < NOW())
       AND NOT EXISTS (
         SELECT 1 FROM learner_progress lp
         WHERE lp.workos_user_id = ce.workos_user_id
           AND (lp.completed_at > NOW() - INTERVAL '14 days'
                OR lp.started_at > NOW() - INTERVAL '14 days')
       )
     ORDER BY ce.status, ce.invited_at`,
    [orgId]
  );
  return result.rows;
}
