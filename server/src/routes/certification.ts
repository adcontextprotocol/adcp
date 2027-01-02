import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { WorkOS } from '@workos-inc/node';
import { Resend } from 'resend';
import rateLimit from 'express-rate-limit';
import { createLogger } from '../logger.js';
import {
  requireAuth,
  requireGlobalAdmin,
  optionalAuth,
  isDevModeEnabled,
} from '../middleware/auth.js';
import { enrichUserWithMembership } from '../utils/html-config.js';
import * as certDb from '../db/certification-db.js';
import { query } from '../db/client.js';
import { notifyUser } from '../notifications/notification-service.js';
import { isUuid } from '../utils/uuid.js';
import { CachedPostgresStore } from '../middleware/pg-rate-limit-store.js';
import { getAuthorizationEnforcementWorkos } from '../auth/workos-client.js';
import {
  evaluateOrganizationAuthorizationCanary,
  ORGANIZATION_AUTHORIZATION_BOUNDARIES,
  recordOrganizationAuthorizationCanaryDecision,
} from '../middleware/organization-authorization-canary.js';
import {
  CertifierNotConfiguredError,
  CredentialNameRequiredError,
  CredentialNotEarnedError,
  CredentialRecoveryConflictError,
  ensureCertifierCredential,
  refreshCertifierBadgeUrl,
} from '../services/certification-credential-issuance.js';
import {
  confirmCertificationContribution,
  getCertificationContributions,
  getCertificationExperienceMetrics,
  getCertificationModuleExperience,
  recordCertificationExperienceEvent,
} from '../services/certification-experience.js';

const logger = createLogger('certification-routes');

const resend = process.env.RESEND_API_KEY
  ? new Resend(process.env.RESEND_API_KEY)
  : null;

// 3 requests per user per 24 h — prevents inbox flooding via the email relay
const reviewRequestLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('cert-review-req:'),
  keyGenerator: (req) => req.user?.id || req.ip || 'unknown',
  validate: { keyGeneratorIpFallback: false },
});

// Low-volume admin repair endpoint. Key by admin identity rather than learner.
const adminModuleCompletionLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('cert-admin-module-complete:'),
  keyGenerator: (req) => req.user?.id || req.ip || 'unknown',
  validate: { keyGeneratorIpFallback: false },
});

const adminCredentialRecoveryLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('cert-admin-credential-recovery:'),
  keyGenerator: (req) => req.user?.id || req.ip || 'unknown',
  validate: { keyGeneratorIpFallback: false },
});

// A dashboard render retries each broken badge at most once, so a learner
// with every badge broken stays well inside this budget; it only caps abuse
// of the Certifier lookup behind it.
const badgeRefreshLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('cert-badge-refresh:'),
  keyGenerator: (req) => req.user?.id || req.ip || 'unknown',
  validate: { keyGeneratorIpFallback: false },
});

const AUTH_ENABLED = !!(
  process.env.WORKOS_API_KEY &&
  process.env.WORKOS_CLIENT_ID
);
const workos = AUTH_ENABLED
  ? new WorkOS(process.env.WORKOS_API_KEY!, { clientId: process.env.WORKOS_CLIENT_ID! })
  : null;

function extractNumericScores(value: unknown): Record<string, number> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value)
    .filter((entry): entry is [string, number] => {
      const [key, score] = entry;
      return !key.startsWith('_') && typeof score === 'number' && Number.isFinite(score);
    });
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

function parseAdminModuleScores(value: unknown): Record<string, number> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (entries.length === 0) return null;
  if (!entries.every(([, score]) => typeof score === 'number' && Number.isFinite(score))) {
    return null;
  }
  return Object.fromEntries(entries) as Record<string, number>;
}

function validateModuleCompletionScores(
  scores: Record<string, number>,
  ac: certDb.AssessmentCriteria | null | undefined,
): string | { weightedAvg: number } {
  if (!ac?.dimensions?.length) {
    return 'This module has no assessment criteria defined. Cannot validate scores.';
  }

  const scoreValues = Object.values(scores);
  if (scoreValues.length === 0 || !scoreValues.every(v => v >= 0 && v <= 100)) {
    return 'All score values must be numbers between 0 and 100.';
  }

  const definedDims = new Set(ac.dimensions.map(d => d.name));
  const submittedDims = new Set(Object.keys(scores));
  const missing = [...definedDims].filter(d => !submittedDims.has(d));
  if (missing.length > 0) {
    return `Missing required score dimensions: ${missing.join(', ')}. All defined dimensions must be scored.`;
  }
  const extra = [...submittedDims].filter(d => !definedDims.has(d));
  if (extra.length > 0) {
    return `Unknown score dimensions: ${extra.join(', ')}. Use only the defined dimensions: ${[...definedDims].join(', ')}`;
  }

  const belowFloor = Object.entries(scores).filter(([, score]) => score < 50);
  if (belowFloor.length > 0) {
    const dims = belowFloor.map(([dim]) => dim.replace(/_/g, ' ')).join(', ');
    return `The learner has not yet demonstrated mastery in: ${dims}.`;
  }

  const weightMap = new Map(ac.dimensions.map(d => [d.name, d.weight]));
  const weightedAvg = Object.entries(scores).reduce(
    (sum, [dim, score]) => sum + score * ((weightMap.get(dim) ?? 0) / 100),
    0,
  );
  const passingThreshold = ac.passing_threshold || 70;
  if (weightedAvg < passingThreshold) {
    return `Scores do not meet the module mastery threshold of ${passingThreshold}.`;
  }

  return { weightedAvg };
}

function getCriterionIds(mod: certDb.CertificationModule | null): string[] {
  const exerciseDefs = mod?.exercise_definitions as certDb.ExerciseDefinition[] | null;
  return (exerciseDefs ?? []).flatMap(ex =>
    ex.success_criteria.map(sc => typeof sc === 'string' ? sc : sc.id)
  );
}

function checkRequiredDemonstrations(
  mod: certDb.CertificationModule | null,
  checkpoint: certDb.TeachingCheckpoint,
): string | null {
  const requiredIds = getCriterionIds(mod);
  if (requiredIds.length === 0) return null;

  const verified = new Set(checkpoint.demonstrations_verified ?? []);
  const missing = requiredIds.filter(id => !verified.has(id));
  if (missing.length === 0) return null;

  const exerciseDefs = mod?.exercise_definitions as certDb.ExerciseDefinition[] | null;
  const idToText = new Map<string, string>();
  for (const ex of exerciseDefs ?? []) {
    for (const sc of ex.success_criteria) {
      if (typeof sc === 'string') idToText.set(sc, sc);
      else idToText.set(sc.id, sc.text);
    }
  }
  const details = missing.map(id => `${id}: ${idToText.get(id) || id}`);
  return `Required demonstrations not yet verified: ${details.join('; ')}`;
}

function validatePreliminaryScoreConsistency(
  scores: Record<string, number>,
  checkpoint: certDb.TeachingCheckpoint,
): string | null {
  if (!checkpoint.preliminary_scores) {
    return 'The matching teaching checkpoint has no preliminary_scores.';
  }
  const jumps = Object.entries(scores)
    .filter(([dim, score]) => {
      const prelim = checkpoint.preliminary_scores![dim];
      return prelim !== undefined && score - prelim > 20;
    })
    .map(([dim]) => dim.replace(/_/g, ' '));
  if (jumps.length === 0) return null;
  return `Score inconsistency detected in: ${jumps.join(', ')}. These dimensions changed >20 points from the checkpoint.`;
}

async function resolveCapstoneModuleIdForAttempt(
  attempt: certDb.CertificationAttempt,
): Promise<string | null> {
  if (attempt.module_id) return attempt.module_id;
  const modules = await certDb.getModulesForTrack(attempt.track_id);
  return modules.find(m => m.format === 'capstone')?.id || null;
}

/**
 * Check if a user belongs to an organization.
 * In dev mode, checks local DB. In production, calls WorkOS API.
 */
async function isOrgMember(userId: string, orgId: string): Promise<boolean> {
  if (isDevModeEnabled()) {
    const result = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM organization_memberships
       WHERE workos_user_id = $1 AND workos_organization_id = $2`,
      [userId, orgId]
    );
    return parseInt(result.rows[0]?.count || '0') > 0;
  }
  if (!workos) return false;
  const memberships = await workos.userManagement.listOrganizationMemberships({ userId, organizationId: orgId });
  return memberships.data.length > 0;
}

/**
 * Create certification routes.
 * Returns publicRouter (mounted at /api/certification), userRouter (mounted at /api/me),
 * and orgRouter (mounted at /api/organizations).
 */
export function createCertificationRouters() {
  const publicRouter = Router();
  const userRouter = Router();
  const orgRouter = Router();

  // =====================================================
  // PUBLIC ROUTES (/api/certification/*)
  // =====================================================

  // GET /api/certification/tracks — list all tracks with module summaries
  publicRouter.get('/tracks', async (_req, res) => {
    try {
      const tracks = await certDb.getTracks();
      const modules = await certDb.getModules();

      const tracksWithModules = tracks.map(track => ({
        ...track,
        modules: modules
          .filter(m => m.track_id === track.id)
          .map(m => ({
            id: m.id,
            title: m.title,
            description: m.description,
            format: m.format,
            duration_minutes: m.duration_minutes,
            is_free: m.is_free,
            prerequisites: m.prerequisites,
            sort_order: m.sort_order,
          })),
      }));

      res.json({ tracks: tracksWithModules });
    } catch (error) {
      logger.error({ error }, 'Failed to get certification tracks');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // GET /api/certification/modules/:id — module detail
  publicRouter.get('/modules/:id', optionalAuth, async (req, res) => {
    try {
      const mod = await certDb.getModule(req.params.id);
      if (!mod) {
        return res.status(404).json({ error: 'Module not found' });
      }

      const isAuthenticated = !!req.user;
      if (isAuthenticated) {
        await enrichUserWithMembership(req.user as any);
      }
      const isMember = isAuthenticated && (req.user as any).isMember;

      // Omit lesson plan and exercise details for gated modules if not a member
      if (!mod.is_free && !isMember) {
        return res.json({
          ...mod,
          lesson_plan: null,
          exercise_definitions: null,
          assessment_criteria: null,
          gated: true,
        });
      }

      res.json({ ...mod, gated: false });
    } catch (error) {
      logger.error({ error, moduleId: req.params.id }, 'Failed to get module');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // GET /api/certification/credentials — public credential tier listing
  publicRouter.get('/credentials', async (_req, res) => {
    try {
      const credentials = await certDb.getCredentials();
      // Strip internal Certifier config from public response
      res.json({
        credentials: credentials.map(c => ({
          id: c.id, tier: c.tier, name: c.name, description: c.description,
          required_modules: c.required_modules, sort_order: c.sort_order,
          requires_any_track_complete: c.requires_any_track_complete,
          requires_credential: c.requires_credential,
        })),
      });
    } catch (error) {
      logger.error({ error }, 'Failed to get credentials');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // GET /api/certification/users/:userId/credentials — public user credentials
  publicRouter.get('/users/:userId/credentials', async (req, res) => {
    try {
      const credentials = await certDb.getPublicUserCredentials(req.params.userId);
      res.json({ credentials });
    } catch (error) {
      logger.error({ error, userId: req.params.userId }, 'Failed to get user credentials');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // GET /api/certification/stats — aggregate cert stats for social proof
  publicRouter.get('/stats', async (_req, res) => {
    try {
      const stats = await certDb.getCertAggregateStats();
      res.set('Cache-Control', 'public, max-age=300');
      res.json(stats);
    } catch (error) {
      logger.error({ error }, 'Failed to get certification stats');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // =====================================================
  // AUTHENTICATED ROUTES (/api/me/certification/*)
  // =====================================================

  userRouter.use('/certification', requireAuth);

  // GET /api/me/certification/progress — learner progress across all modules
  userRouter.get('/certification/progress', async (req, res) => {
    try {
      const userId = req.user!.id;
      const [progress, trackProgress, certifications, credentials] = await Promise.all([
        certDb.getProgress(userId),
        certDb.getTrackProgress(userId),
        certDb.getUserCertifications(userId),
        certDb.getPublicUserCredentials(userId),
      ]);

      const experiences = await Promise.all(
        progress
          .filter(item => item.status === 'in_progress')
          .map(item => getCertificationModuleExperience(userId, item.module_id)),
      );
      const experienceByModule = new Map(
        experiences.filter(Boolean).map(experience => [experience!.module_id, experience]),
      );
      res.json({
        progress: progress.map(item => ({
          ...item,
          experience: experienceByModule.get(item.module_id) ?? null,
        })),
        trackProgress,
        certifications,
        credentials,
      });
    } catch (error) {
      logger.error({ error }, 'Failed to get certification progress');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // GET /api/me/certification/modules/:id/experience — authoritative learner-facing state
  userRouter.get('/certification/modules/:id/experience', async (req, res) => {
    try {
      const experience = await getCertificationModuleExperience(req.user!.id, req.params.id.toUpperCase());
      if (!experience) return res.status(404).json({ error: 'Module not found' });
      res.json(experience);
    } catch (error) {
      logger.error({ error, moduleId: req.params.id }, 'Failed to get module experience');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/me/certification/modules/:id/resume — resolve a true resume target
  userRouter.post('/certification/modules/:id/resume', async (req, res) => {
    try {
      const moduleId = req.params.id.toUpperCase();
      const experience = await getCertificationModuleExperience(req.user!.id, moduleId);
      if (!experience || (experience.status !== 'in_progress' && experience.status !== 'evidence_complete')) {
        return res.status(409).json({ error: 'Module is not in progress' });
      }
      res.json(experience);
    } catch (error) {
      logger.error({ error, moduleId: req.params.id }, 'Failed to resume module');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Count a resume only after the chat UI successfully loaded the stored thread.
  userRouter.post('/certification/modules/:id/resumed', async (req, res) => {
    try {
      const moduleId = req.params.id.toUpperCase();
      const conversationId = typeof req.body?.conversation_id === 'string'
        ? req.body.conversation_id
        : null;
      const experience = await getCertificationModuleExperience(req.user!.id, moduleId);
      if (!conversationId || !experience || experience.resume_conversation_id !== conversationId) {
        return res.status(409).json({ error: 'Resume target does not match current module progress' });
      }
      await recordCertificationExperienceEvent({
        userId: req.user!.id,
        moduleId,
        threadId: conversationId,
        eventType: 'module_resumed',
        metadata: { checkpoint_saved_at: experience.checkpoint?.saved_at ?? null },
      });
      res.json({ success: true });
    } catch (error) {
      logger.error({ error, moduleId: req.params.id }, 'Failed to confirm module resume');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  userRouter.get('/certification/contributions', async (req, res) => {
    try {
      res.json({ contributions: await getCertificationContributions(req.user!.id) });
    } catch (error) {
      logger.error({ error }, 'Failed to get certification contributions');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  userRouter.post('/certification/contributions/:id/confirm', async (req, res) => {
    try {
      const issueUrl = typeof req.body?.issue_url === 'string' ? req.body.issue_url.trim() : '';
      if (!issueUrl) return res.status(400).json({ error: 'GitHub issue URL is required' });
      const contribution = await confirmCertificationContribution(req.user!.id, req.params.id, issueUrl);
      if (!contribution) return res.status(404).json({ error: 'Contribution not found' });
      res.json({ contribution });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to verify contribution';
      logger.warn({ error, contributionId: req.params.id }, 'Failed to confirm certification contribution');
      res.status(422).json({ error: message });
    }
  });

  // POST /api/me/certification/modules/:id/start — begin a module
  userRouter.post('/certification/modules/:id/start', async (req, res) => {
    try {
      const userId = req.user!.id;
      const moduleId = req.params.id;

      const mod = await certDb.getModule(moduleId);
      if (!mod) {
        return res.status(404).json({ error: 'Module not found' });
      }

      // Check membership for gated modules
      await enrichUserWithMembership(req.user as any);
      if (!mod.is_free && !(req.user as any).isMember) {
        return res.status(403).json({
          error: 'Membership required',
          message: 'This module requires an active AgenticAdvertising.org membership.',
        });
      }

      // Check prerequisites
      const prereqs = await certDb.checkPrerequisites(userId, moduleId);
      if (!prereqs.met) {
        return res.status(400).json({
          error: 'Prerequisites not met',
          missing: prereqs.missing,
          message: `Complete these modules first: ${prereqs.missing.map(m => m.moduleId).join(', ')}`,
        });
      }

      // Prevent restarting completed or tested-out modules
      const existing = await certDb.getModuleProgress(userId, moduleId);
      if (existing && (existing.status === 'completed' || existing.status === 'tested_out')) {
        return res.status(409).json({
          error: 'Module already completed',
          message: `Module ${moduleId} is already ${existing.status.replace('_', ' ')}.`,
          status: existing.status,
        });
      }

      const progress = await certDb.startModule(userId, moduleId, req.body?.addie_thread_id);
      res.json(progress);
    } catch (error) {
      logger.error({ error, moduleId: req.params.id }, 'Failed to start module');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Module completion is only available through Addie's tool calls (complete_certification_module).
  // No REST API endpoint — prevents users from self-reporting scores without assessment.

  // GET /api/me/certification/certificates — issued certificates (legacy exam-based)
  userRouter.get('/certification/certificates', async (req, res) => {
    try {
      const certifications = await certDb.getUserCertifications(req.user!.id);
      res.json({ certifications });
    } catch (error) {
      logger.error({ error }, 'Failed to get certificates');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // GET /api/me/certification/credentials — earned credentials
  userRouter.get('/certification/credentials', async (req, res) => {
    try {
      const credentials = await certDb.getOwnUserCredentials(req.user!.id);
      res.json({ credentials });
    } catch (error) {
      logger.error({ error }, 'Failed to get user credentials');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/me/certification/credentials/:credentialId/badge-refresh
  // Called by the dashboard when a stored Certifier badge image fails to
  // load, so an expired preview URL heals instead of silently disappearing.
  userRouter.post('/certification/credentials/:credentialId/badge-refresh', badgeRefreshLimiter, async (req, res) => {
    const { credentialId } = req.params;
    if (!credentialId || credentialId.length > 50) {
      return res.status(400).json({ error: 'Invalid credential identifier' });
    }
    try {
      const result = await refreshCertifierBadgeUrl({ userId: req.user!.id, credentialId });
      res.json({ badge_url: result.badgeUrl, refreshed: result.refreshed });
    } catch (error) {
      if (error instanceof CredentialNotEarnedError) {
        return res.status(404).json({ error: 'Credential not earned' });
      }
      if (error instanceof CredentialRecoveryConflictError) {
        return res.status(409).json({ error: 'Credential has not been issued yet' });
      }
      if (error instanceof CertifierNotConfiguredError) {
        return res.status(503).json({ error: 'Certifier not configured' });
      }
      logger.error({ error, credentialId }, 'Failed to refresh credential badge image');
      res.status(502).json({ error: 'Badge image lookup failed' });
    }
  });

  // POST /api/me/certification/exam/start — begin capstone exam
  userRouter.post('/certification/exam/start', async (req, res) => {
    try {
      const userId = req.user!.id;
      const { track_id, addie_thread_id } = req.body;

      if (!track_id) {
        return res.status(400).json({ error: 'track_id is required' });
      }

      const track = await certDb.getTrack(track_id);
      if (!track) {
        return res.status(404).json({ error: 'Track not found' });
      }

      // Verify all track modules are completed
      const modules = await certDb.getModulesForTrack(track_id);
      const capstoneMod = modules.find(m => m.format === 'capstone' || m.format === 'exam');
      if (!capstoneMod) {
        return res.status(400).json({ error: 'No capstone module found for this track' });
      }

      // Auto-expire stale attempts, then check for existing active attempt
      await certDb.expireStaleAttempts(userId, capstoneMod.id);
      const active = await certDb.getActiveAttemptForModule(userId, capstoneMod.id);
      if (active) {
        return res.json(active);
      }

      const progress = await certDb.getProgress(userId);
      const completedModules = new Set(
        progress.filter(p => p.status === 'completed').map(p => p.module_id)
      );
      const incomplete = modules.filter(m => m.format !== 'exam' && !completedModules.has(m.id));
      if (incomplete.length > 0) {
        return res.status(400).json({
          error: 'Track modules not completed',
          incomplete: incomplete.map(m => m.id),
          message: `Complete these modules first: ${incomplete.map(m => m.id).join(', ')}`,
        });
      }

      const attempt = await certDb.createAttempt(userId, track_id, addie_thread_id, capstoneMod.id);
      res.json(attempt);
    } catch (error) {
      logger.error({ error }, 'Failed to start certification exam');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Exam completion is only available through Addie's tool calls (complete_certification_exam).
  // No REST API endpoint — prevents users from self-reporting exam scores without assessment.
  // Legacy endpoint removed; Certifier badge issuance handled in certification-tools.ts.
  userRouter.post('/certification/exam/:id/complete', (_req, res) => {
    res.status(410).json({ error: 'Exam completion is conducted through Addie. Start a chat and ask to take the capstone.' });
  });

  // GET /api/me/certification/expectation — get current user's cert expectation + org social proof
  userRouter.get('/certification/expectation', async (req, res) => {
    try {
      const userId = req.user!.id;
      const orgResult = await query<{ workos_organization_id: string; name: string }>(
        `SELECT om.workos_organization_id, o.name
         FROM organization_memberships om
         JOIN organizations o ON o.workos_organization_id = om.workos_organization_id
         WHERE om.workos_user_id = $1 AND o.is_personal = false
         LIMIT 1`,
        [userId]
      );
      const orgId = orgResult.rows[0]?.workos_organization_id;
      const orgName = orgResult.rows[0]?.name;
      if (!orgId) return res.json({ expectation: null, org_stats: null });

      const [expectation, orgCertProgress] = await Promise.all([
        certDb.getCertExpectationForUser(orgId, userId),
        certDb.getOrgCertProgress(orgId),
      ]);

      let expectationResponse = null;
      if (expectation && expectation.status !== 'completed' && expectation.status !== 'declined') {
        // Suppress banner while snoozed
        if (!expectation.snooze_until || new Date(expectation.snooze_until) <= new Date()) {
          expectationResponse = { status: expectation.status };
        }
      }

      res.json({
        expectation: expectationResponse,
        org_stats: orgCertProgress.total > 1 ? {
          certified: orgCertProgress.certified,
          total: orgCertProgress.total,
          org_name: orgName,
        } : null,
      });
    } catch (error) {
      logger.error({ error }, 'Failed to get certification expectation');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/me/certification/expectation/decline — opt out of team cert expectation
  userRouter.post('/certification/expectation/decline', async (req, res) => {
    try {
      const userId = req.user!.id;
      const orgResult = await query<{ workos_organization_id: string }>(
        `SELECT workos_organization_id FROM organization_memberships WHERE workos_user_id = $1 LIMIT 1`,
        [userId]
      );
      const orgId = orgResult.rows[0]?.workos_organization_id;
      if (!orgId) return res.status(404).json({ error: 'No organization found' });

      const result = await certDb.declineCertExpectation(orgId, userId);
      if (!result) return res.status(404).json({ error: 'No active expectation found' });

      res.json({ status: 'declined' });
    } catch (error) {
      logger.error({ error }, 'Failed to decline certification expectation');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/me/certification/expectation/snooze — progressive snooze (7d → 30d → auto-decline)
  userRouter.post('/certification/expectation/snooze', async (req, res) => {
    try {
      const userId = req.user!.id;

      const orgResult = await query<{ workos_organization_id: string }>(
        `SELECT workos_organization_id FROM organization_memberships WHERE workos_user_id = $1 LIMIT 1`,
        [userId]
      );
      const orgId = orgResult.rows[0]?.workos_organization_id;
      if (!orgId) return res.status(404).json({ error: 'No organization found' });

      // Check current expectation to determine snooze progression
      const existing = await certDb.getCertExpectationForUser(orgId, userId);
      if (!existing || existing.status === 'completed' || existing.status === 'declined') {
        return res.status(404).json({ error: 'No active expectation found' });
      }

      // Progressive backoff: first snooze = 7 days, second = 30 days, third = auto-decline
      const previouslySnoozed = existing.snooze_until !== null;
      if (previouslySnoozed && existing.snooze_until && new Date(existing.snooze_until) < new Date()) {
        // They've snoozed before and it expired — this is the second+ snooze
        // Auto-decline instead of snoozeing indefinitely
        await certDb.declineCertExpectation(orgId, userId);
        return res.json({ status: 'declined', message: 'No worries — certification is always available if you change your mind.' });
      }

      const days = previouslySnoozed ? 30 : 7;
      const result = await certDb.snoozeCertExpectation(orgId, userId, days);
      if (!result) return res.status(404).json({ error: 'No active expectation found' });

      res.json({ status: 'snoozed', snooze_until: result.snooze_until });
    } catch (error) {
      logger.error({ error }, 'Failed to snooze certification expectation');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/me/certification/review-request — learner requests human review of an assessment
  userRouter.post('/certification/review-request', reviewRequestLimiter, async (req, res) => {
    try {
      const userId = req.user!.id;
      const { module_id } = req.body as { module_id?: unknown };

      if (!module_id || typeof module_id !== 'string' || !/^[A-Z][0-9]{1,2}$/.test(module_id)) {
        return res.status(400).json({ error: 'module_id is required' });
      }

      if (!isUuid(userId)) {
        return res.status(400).json({ error: 'Invalid user identity' });
      }

      const progress = await certDb.getModuleProgress(userId, module_id);
      if (!progress || (progress.status !== 'completed' && progress.status !== 'tested_out')) {
        return res.status(400).json({ error: 'No completed assessment found for this module' });
      }

      const completedAt = progress.completed_at
        ? new Date(progress.completed_at).toUTCString()
        : 'unknown';

      if (resend) {
        await resend.emails.send({
          from: 'AgenticAdvertising.org <hello@updates.agenticadvertising.org>',
          to: 'addie+certification@updates.agenticadvertising.org',
          subject: `Assessment review request — ${module_id}`,
          text: [
            `Learner ID: ${userId}`,
            `Learner Email: ${req.user!.email}`,
            `Module: ${module_id}`,
            `Status: ${progress.status}`,
            `Completed: ${completedAt}`,
            '',
            'Look up this record in the admin portal:',
            `/admin/certification?user=${userId}&module=${module_id}`,
          ].join('\n'),
        });
      } else {
        logger.warn({ userId, module_id }, 'Review request received but RESEND_API_KEY not configured');
      }

      res.json({ ok: true });
    } catch (error) {
      logger.error({ error }, 'Failed to submit review request');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // =====================================================
  // ORG ROUTES (/api/organizations/:orgId/certification-summary)
  // =====================================================

  // GET /api/organizations/:orgId/certification-summary — team credential overview
  orgRouter.get('/:orgId/certification-summary', requireAuth, async (req, res) => {
    try {
      const userId = req.user!.id;
      const { orgId } = req.params;

      // Verify user is a member of this org
      if (!await isOrgMember(userId, orgId)) {
        return res.status(403).json({
          error: 'Access denied',
          message: 'You are not a member of this organization',
        });
      }

      const [summary, expectations] = await Promise.all([
        certDb.getOrgCertificationSummary(orgId),
        certDb.getCertExpectations(orgId),
      ]);

      // Reconcile expectation statuses in background (fire-and-forget).
      // Stale statuses self-correct on next load without blocking this response.
      Promise.all(
        expectations
          .filter(e => e.workos_user_id)
          .map(e => certDb.reconcileExpectationProgress(e.workos_user_id!, orgId))
      ).catch(err => logger.warn({ err }, 'Background cert reconciliation failed'));

      // Strip internal user IDs from client response
      const { members, ...rest } = summary;

      const pendingExpectations = expectations
        .filter(e => e.status !== 'declined') // Respect opt-out privacy
        .filter(e => !e.workos_user_id || !members.some(m => m.user_id === e.workos_user_id))
        .map(e => ({
          id: e.id,
          email: e.email,
          status: e.status,
          credential_target: e.credential_target,
          invited_at: e.invited_at,
          invited_by_name: e.invited_by_name,
          last_resent_at: e.last_resent_at,
        }));

      res.json({
        ...rest,
        members: members.map(({ user_id, ...m }) => m),
        expectations: pendingExpectations,
      });
    } catch (error) {
      logger.error({ error, orgId: req.params.orgId }, 'Failed to get org certification summary');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // =====================================================
  // ORG ROUTES — Certification Invites
  // =====================================================

  // POST /api/organizations/:orgId/certification-invites — invite colleagues to certify
  orgRouter.post('/:orgId/certification-invites', requireAuth, async (req, res) => {
    try {
      const userId = req.user!.id;
      const { orgId } = req.params;
      const { emails, credential_target } = req.body;

      if (!Array.isArray(emails) || emails.length === 0) {
        return res.status(400).json({ error: 'emails array is required' });
      }
      if (emails.length > 50) {
        return res.status(400).json({ error: 'Maximum 50 emails per request' });
      }
      if (credential_target) {
        const cred = await certDb.getCredential(credential_target);
        if (!cred) {
          return res.status(400).json({ error: 'Invalid credential_target' });
        }
      }

      // Verify user is an admin of this org (only admins can send invitations)
      const membershipResult = await query<{ role: string }>(
        `SELECT role FROM organization_memberships WHERE workos_user_id = $1 AND workos_organization_id = $2`,
        [userId, orgId]
      );
      if (!membershipResult.rows[0]) {
        return res.status(403).json({ error: 'You are not a member of this organization' });
      }
      if (membershipResult.rows[0].role !== 'admin') {
        return res.status(403).json({ error: 'Only organization admins can send certification invitations' });
      }

      let invited = 0;
      let alreadyMember = 0;
      let alreadyInvited = 0;
      const errors: string[] = [];

      // Load existing expectations once, not per email
      const existingExpectations = await certDb.getCertExpectations(orgId);
      const existingEmails = new Set(existingExpectations.map(e => e.email.toLowerCase()));

      const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

      for (const rawEmail of emails) {
        const email = String(rawEmail).toLowerCase().trim();
        if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
          errors.push(`Invalid email: ${String(rawEmail).slice(0, 100)}`);
          continue;
        }

        try {
          // Check if expectation already exists
          if (existingEmails.has(email)) {
            alreadyInvited++;
            continue;
          }

          // Check if already an org member
          const memberCheck = await query<{ workos_user_id: string; email: string }>(
            `SELECT om.workos_user_id, u.email
             FROM organization_memberships om
             JOIN users u ON u.workos_user_id = om.workos_user_id
             WHERE om.workos_organization_id = $1 AND LOWER(u.email) = $2`,
            [orgId, email]
          );

          if (memberCheck.rows.length > 0) {
            // Already in org — just create cert expectation with 'joined' status
            await certDb.createCertExpectation(orgId, email, userId, {
              status: 'joined',
              workosUserId: memberCheck.rows[0].workos_user_id,
              credentialTarget: credential_target,
            });
            alreadyMember++;
          } else {
            // Not in org — send WorkOS invitation + create expectation
            try {
              await workos?.userManagement.sendInvitation({
                email,
                organizationId: orgId,
              });
            } catch (inviteErr: any) {
              // Invitation may already exist — that's OK
              if (!inviteErr?.message?.includes('already') && !inviteErr?.code?.includes('already')) {
                throw inviteErr;
              }
            }
            await certDb.createCertExpectation(orgId, email, userId, {
              credentialTarget: credential_target,
            });
            invited++;
          }
          existingEmails.add(email);
        } catch (emailErr) {
          logger.error({ error: emailErr, email, orgId }, 'Failed to process certification invite');
          errors.push(`${email}: invite failed`);
        }
      }

      res.json({ invited, already_member: alreadyMember, already_invited: alreadyInvited, errors: errors.length > 0 ? errors : undefined });
    } catch (error) {
      logger.error({ error, orgId: req.params.orgId }, 'Failed to process certification invites');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/organizations/:orgId/certification-invites/:id/resend — re-send a stale invitation
  orgRouter.post('/:orgId/certification-invites/:id/resend', requireAuth, async (req, res) => {
    try {
      const userId = req.user!.id;
      const { orgId, id } = req.params;

      if (!isUuid(id)) {
        return res.status(400).json({ error: 'Invalid invitation ID' });
      }

      // Verify caller is an admin of this org
      const resendMembership = await query<{ role: string }>(
        `SELECT role FROM organization_memberships WHERE workos_user_id = $1 AND workos_organization_id = $2`,
        [userId, orgId]
      );
      if (!resendMembership.rows[0]) {
        return res.status(403).json({ error: 'You are not a member of this organization' });
      }
      if (resendMembership.rows[0].role !== 'admin') {
        return res.status(403).json({ error: 'Only organization admins can resend certification invitations' });
      }

      const updated = await certDb.resendCertExpectation(id, orgId);
      if (!updated) return res.status(404).json({ error: 'No pending invitation found' });

      // Re-send the WorkOS org invitation
      if (workos) {
        try {
          await workos.userManagement.sendInvitation({
            email: updated.email,
            organizationId: orgId,
          });
        } catch (inviteErr: any) {
          if (!inviteErr?.message?.includes('already') && !inviteErr?.code?.includes('already')) {
            logger.warn({ error: inviteErr, email: updated.email }, 'WorkOS re-invitation failed');
          }
        }
      }

      res.json({ status: 'resent', email: updated.email });
    } catch (error) {
      logger.error({ error, orgId: req.params.orgId, id: req.params.id }, 'Failed to resend certification invite');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // =====================================================
  // ORG ROUTES — Certification Goals
  // =====================================================

  // GET /api/organizations/:orgId/certification-goals — list goals with progress
  orgRouter.get('/:orgId/certification-goals', requireAuth, async (req, res) => {
    try {
      const userId = req.user!.id;
      const { orgId } = req.params;

      if (!await isOrgMember(userId, orgId)) {
        return res.status(403).json({ error: 'You are not a member of this organization' });
      }

      const goals = await certDb.getCertGoals(orgId);
      res.json({ goals });
    } catch (error) {
      logger.error({ error, orgId: req.params.orgId }, 'Failed to get certification goals');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/organizations/:orgId/certification-goals — create/update a goal (admin only)
  orgRouter.post('/:orgId/certification-goals', requireAuth, async (req, res) => {
    try {
      const userId = req.user!.id;
      const { orgId } = req.params;
      const { credential_id, target_count, deadline } = req.body;

      if (!credential_id || typeof credential_id !== 'string' || !Number.isInteger(target_count) || target_count < 1 || target_count > 10000) {
        return res.status(400).json({ error: 'credential_id (string) and target_count (integer 1-10000) are required' });
      }

      // Validate deadline format
      let parsedDeadline: string | null = null;
      if (deadline) {
        const d = new Date(deadline);
        if (isNaN(d.getTime())) return res.status(400).json({ error: 'Invalid deadline date' });
        parsedDeadline = d.toISOString().split('T')[0];
      }

      // Verify credential exists
      const credential = await certDb.getCredential(credential_id);
      if (!credential) {
        return res.status(400).json({ error: 'Invalid credential_id' });
      }

      // Verify admin role
      const membershipResult = await query<{ role: string }>(
        `SELECT role FROM organization_memberships WHERE workos_user_id = $1 AND workos_organization_id = $2`,
        [userId, orgId]
      );
      if (!membershipResult.rows[0] || membershipResult.rows[0].role !== 'admin') {
        return res.status(403).json({ error: 'Only organization admins can set certification goals' });
      }

      const goal = await certDb.createOrUpdateCertGoal(orgId, credential_id, target_count, parsedDeadline, userId);
      res.json({ goal });
    } catch (error) {
      logger.error({ error, orgId: req.params.orgId }, 'Failed to create certification goal');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // DELETE /api/organizations/:orgId/certification-goals/:id — remove a goal (admin only)
  orgRouter.delete('/:orgId/certification-goals/:id', requireAuth, async (req, res) => {
    try {
      const userId = req.user!.id;
      const { orgId, id } = req.params;

      const membershipResult = await query<{ role: string }>(
        `SELECT role FROM organization_memberships WHERE workos_user_id = $1 AND workos_organization_id = $2`,
        [userId, orgId]
      );
      if (!membershipResult.rows[0] || membershipResult.rows[0].role !== 'admin') {
        return res.status(403).json({ error: 'Only organization admins can delete certification goals' });
      }

      const deleted = await certDb.deleteCertGoal(id, orgId);
      if (!deleted) return res.status(404).json({ error: 'Goal not found' });

      res.json({ status: 'deleted' });
    } catch (error) {
      logger.error({ error, orgId: req.params.orgId }, 'Failed to delete certification goal');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // =====================================================
  // ORG ROUTES — Certification Nudge
  // =====================================================

  // GET /api/organizations/:orgId/certification-stalled — count of stalled learners
  orgRouter.get('/:orgId/certification-stalled', requireAuth, async (req, res) => {
    try {
      const { orgId } = req.params;

      const canaryDecision = await evaluateOrganizationAuthorizationCanary({
        boundary:
          ORGANIZATION_AUTHORIZATION_BOUNDARIES.ORGANIZATION_CERTIFICATION_STALLED_COUNT_READ,
        principal: req.user!,
        organizationId: orgId,
        getWorkos: getAuthorizationEnforcementWorkos,
        minimumRole: 'member',
      });

      if (canaryDecision.enforced) {
        recordOrganizationAuthorizationCanaryDecision(
          ORGANIZATION_AUTHORIZATION_BOUNDARIES.ORGANIZATION_CERTIFICATION_STALLED_COUNT_READ,
          canaryDecision,
        );
        if (canaryDecision.status === 'unavailable') {
          return res.status(503).json({
            error: 'Authorization temporarily unavailable',
            message: 'Organization access could not be verified. Please retry.',
          });
        }
        if (canaryDecision.status === 'forbidden') {
          return res.status(403).json({ error: 'You are not a member of this organization' });
        }
      } else if (!await isOrgMember(req.user!.id, orgId)) {
        // Kill-switch/default path: preserve the shipped membership check exactly.
        return res.status(403).json({ error: 'You are not a member of this organization' });
      }

      const stalled = await certDb.getStalledLearners(orgId);
      res.json({ count: stalled.length });
    } catch (error) {
      logger.error({ error, orgId: req.params.orgId }, 'Failed to get stalled learner count');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/organizations/:orgId/certification-nudge — nudge stalled learners
  orgRouter.post('/:orgId/certification-nudge', requireAuth, async (req, res) => {
    try {
      const userId = req.user!.id;
      const { orgId } = req.params;
      const { user_ids } = req.body;

      // Verify admin role
      const membershipResult = await query<{ role: string }>(
        `SELECT role FROM organization_memberships WHERE workos_user_id = $1 AND workos_organization_id = $2`,
        [userId, orgId]
      );
      if (!membershipResult.rows[0] || membershipResult.rows[0].role !== 'admin') {
        return res.status(403).json({ error: 'Only organization admins can send certification nudges' });
      }

      let stalledLearners = await certDb.getStalledLearners(orgId);

      // Filter to specific users if provided
      if (Array.isArray(user_ids) && user_ids.length > 0) {
        if (!user_ids.every(id => typeof id === 'string')) {
          return res.status(400).json({ error: 'user_ids must be an array of strings' });
        }
        const targetSet = new Set(user_ids);
        stalledLearners = stalledLearners.filter(l => targetSet.has(l.workos_user_id));
      }

      let nudged = 0;
      for (const learner of stalledLearners) {
        try {
          await notifyUser({
            recipientUserId: learner.workos_user_id,
            actorUserId: userId,
            type: 'certification_nudge',
            title: 'Your team is working toward certification — pick up where you left off',
            url: '/certification',
          });
          // Snooze for 7 days to prevent re-nudging
          await certDb.snoozeCertExpectation(orgId, learner.workos_user_id, 7);
          nudged++;
        } catch (err) {
          logger.error({ error: err, userId: learner.workos_user_id }, 'Failed to send cert nudge');
        }
      }

      res.json({ nudged, total_stalled: stalledLearners.length });
    } catch (error) {
      logger.error({ error, orgId: req.params.orgId }, 'Failed to send certification nudges');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // =====================================================
  // ADMIN ROUTES
  // =====================================================

  const adminRouter = Router();
  adminRouter.use(...requireGlobalAdmin);

  // POST /api/admin/certification/backfill-badges — retry Certifier for credentials missing data
  let backfillInProgress = false;
  adminRouter.post('/backfill-badges', async (req, res) => {
    if (backfillInProgress) {
      return res.status(409).json({ error: 'Backfill already in progress' });
    }
    backfillInProgress = true;
    try {
      const requestedCursor = req.body?.cursor;
      if (requestedCursor != null && !isUuid(requestedCursor)) {
        return res.status(400).json({ error: 'cursor must be a valid UUID' });
      }

      const { isCertifierConfigured } = await import('../services/certifier-client.js');

      if (!isCertifierConfigured()) {
        return res.status(503).json({ error: 'Certifier not configured' });
      }

      // First: award any missing credentials for eligible learners
      const eligibleUsers = await query<{ workos_user_id: string }>(
        `SELECT DISTINCT workos_user_id FROM learner_progress
         WHERE status IN ('completed', 'tested_out')`
      );
      let credentialsAwarded = 0;
      for (const { workos_user_id } of eligibleUsers.rows) {
        try {
          const awarded = await certDb.checkAndAwardCredentials(workos_user_id);
          credentialsAwarded += awarded.length;
        } catch (err) {
          logger.error({ error: err, workos_user_id }, 'Failed to check/award credentials for user');
        }
      }

      // Then: backfill badges for credentials missing them
      type BadgeBackfillRow = {
        id: string; workos_user_id: string; credential_id: string;
        tier: number;
        certifier_credential_id: string | null; certifier_public_id: string | null;
      };

      let updated = 0;
      let skippedInactive = 0;
      let examined = 0;
      let processed = 0;
      const errors: string[] = [];
      let cursor: string | null = requestedCursor ?? null;
      const MAX_EXAMINED = 500;

      // Keyset pagination prevents inactive paid rows (which intentionally
      // retain a null badge URL) from occupying the same LIMIT 50 forever and
      // starving eligible rows later in the result set.
      while (processed < 50 && examined < MAX_EXAMINED) {
        const page: { rows: BadgeBackfillRow[] } = await query<BadgeBackfillRow>(
          `SELECT uc.id, uc.workos_user_id, uc.credential_id, cc.tier,
                  uc.certifier_credential_id, uc.certifier_public_id
           FROM user_credentials uc
           JOIN certification_credentials cc ON cc.id = uc.credential_id
           WHERE uc.certifier_badge_url IS NULL
             AND cc.certifier_group_id IS NOT NULL
             AND ($1::uuid IS NULL OR uc.id > $1::uuid)
           ORDER BY uc.id
           LIMIT 50`,
          [cursor],
        );
        if (page.rows.length === 0) break;

        for (const row of page.rows as BadgeBackfillRow[]) {
          cursor = row.id;
          examined++;
          let counted = false;
          try {
            if (row.tier > 1) {
              const active = await certDb.hasEffectiveMembershipForUser(row.workos_user_id);
              if (!active) {
                skippedInactive++;
                continue;
              }
            }
            processed++;
            counted = true;
            const result = await ensureCertifierCredential({
              userId: row.workos_user_id,
              credentialId: row.credential_id,
            });
            if (result.badgeUrl) updated++;
          } catch (err) {
            // Membership lookup failures also consume one unit of the bounded
            // batch, while known-inactive rows do not.
            if (!counted) processed++;
            const msg = err instanceof Error ? err.message : String(err);
            errors.push(`${row.credential_id}/${row.workos_user_id}: ${msg}`);
            logger.error({ error: err, row }, 'Backfill failed for credential');
          }
          if (processed >= 50) break;
        }
        if (page.rows.length < 50) break;
      }

      // A cursor lets operators resume after the per-request scan bound. This
      // prevents a large inactive backlog from creating an unbounded admin
      // request while still allowing later eligible rows to be reached.
      const hasMore = processed >= 50 || examined >= MAX_EXAMINED;

      res.json({
        total: examined,
        updated,
        skipped_inactive: skippedInactive,
        errors,
        credentialsAwarded,
        has_more: hasMore,
        next_cursor: hasMore ? cursor : null,
      });
    } catch (error) {
      logger.error({ error }, 'Failed to backfill badges');
      res.status(500).json({ error: 'Internal server error' });
    } finally {
      backfillInProgress = false;
    }
  });

  // GET /api/admin/certification/overview — aggregate metrics
  adminRouter.get('/overview', async (_req, res) => {
    try {
      const [metrics, experience] = await Promise.all([
        certDb.getAdminOverviewMetrics(),
        getCertificationExperienceMetrics(),
      ]);
      res.json({ ...metrics, experience });
    } catch (error) {
      logger.error({ error }, 'Failed to get admin overview metrics');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // GET /api/admin/certification/learners — paginated learner list
  adminRouter.get('/learners', async (req, res) => {
    try {
      const search = req.query.search as string | undefined;
      const status = req.query.status as 'all' | 'active' | 'stuck' | 'completed' | undefined;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const result = await certDb.getAdminLearnerList({ search, status, page, limit });
      res.json(result);
    } catch (error) {
      logger.error({ error }, 'Failed to get admin learner list');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/admin/certification/learners/:userId/credentials/:credentialId/reissue
  // Targeted recovery for an already-awarded local credential whose Certifier
  // issuance or badge lookup failed. The shared issuance service serializes all
  // recovery paths and persists a draft external ID before issue/send.
  adminRouter.post('/learners/:userId/credentials/:credentialId/reissue', adminCredentialRecoveryLimiter, async (req, res) => {
    const { userId, credentialId } = req.params;
    let operationId: string | null = null;
    let auditContext: {
      adminUserId: string;
      reason: string;
      staticAdminDetails: Record<string, string>;
    } | null = null;
    try {
      if (!userId || userId.length > 255 || !credentialId || credentialId.length > 50) {
        return res.status(400).json({ error: 'Invalid learner or credential identifier' });
      }

      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
      if (reason.length < 10 || reason.length > 1000) {
        return res.status(400).json({ error: 'Reason must be between 10 and 1000 characters' });
      }

      const isStaticAdminApiKey = Boolean(
        (req as typeof req & { isStaticAdminApiKey?: boolean }).isStaticAdminApiKey,
      );
      if (!req.user?.id && !isStaticAdminApiKey) {
        return res.status(401).json({ error: 'Global admin identity is required' });
      }
      const adminUserId = req.user?.id || 'static-admin-api-key';
      const staticAdminDetails = { ...req.staticAdminAuditDetails };
      auditContext = { adminUserId, reason, staticAdminDetails };

      const credential = await certDb.getCredential(credentialId);
      if (!credential) {
        return res.status(404).json({ error: 'Credential definition not found' });
      }
      if (!credential.certifier_group_id) {
        return res.status(409).json({ error: 'Credential is not configured for Certifier issuance' });
      }

      const awardedResult = await query<{
        certifier_credential_id: string | null;
        certifier_public_id: string | null;
        certifier_badge_url: string | null;
      }>(
        `SELECT uc.certifier_credential_id, uc.certifier_public_id, uc.certifier_badge_url
         FROM user_credentials uc
         WHERE uc.workos_user_id = $1 AND uc.credential_id = $2`,
        [userId, credentialId],
      );
      const awarded = awardedResult.rows[0];
      if (!awarded) {
        return res.status(404).json({ error: 'Learner has not earned this credential' });
      }

      operationId = randomUUID();
      await certDb.recordAdminCredentialReissueEvent({
        operationId,
        userId,
        credentialId,
        adminUserId,
        reason,
        eventType: 'started',
        details: {
          ...staticAdminDetails,
          before: {
            certifier_credential_id: awarded.certifier_credential_id,
            certifier_public_id: awarded.certifier_public_id,
            badge_available: Boolean(awarded.certifier_badge_url),
          },
        },
      });

      const result = await ensureCertifierCredential({ userId, credentialId });

      let auditWarning = false;
      try {
        await certDb.recordAdminCredentialReissueEvent({
          operationId,
          userId,
          credentialId,
          adminUserId,
          reason,
          eventType: 'succeeded',
          details: {
            ...staticAdminDetails,
            outcome: result.outcome,
            email_delivery: result.emailDelivery,
            after: {
              certifier_credential_id: result.credentialId,
              certifier_public_id: result.publicId,
              badge_available: Boolean(result.badgeUrl),
            },
          },
        });
      } catch (auditError) {
        auditWarning = true;
        logger.error(
          { error: auditError, operationId, userId, credentialId },
          'Credential recovery succeeded but success audit event failed',
        );
      }

      return res.json({
        operation_id: operationId,
        outcome: result.outcome,
        issued: result.outcome === 'issued',
        badge_available: Boolean(result.badgeUrl),
        email_delivery: result.emailDelivery,
        ...(auditWarning && { warnings: ['Credential recovered, but the success audit event could not be recorded'] }),
        credential: {
          credential_id: credentialId,
          name: credential.name,
          certifier_credential_id: result.credentialId,
          certifier_public_id: result.publicId,
          certifier_badge_url: result.badgeUrl,
        },
      });
    } catch (error) {
      if (operationId && auditContext) {
        try {
          await certDb.recordAdminCredentialReissueEvent({
            operationId,
            userId,
            credentialId,
            adminUserId: auditContext.adminUserId,
            reason: auditContext.reason,
            eventType: 'failed',
            details: {
              ...auditContext.staticAdminDetails,
              error_type: error instanceof Error ? error.constructor.name : 'UnknownError',
            },
          });
        } catch (auditError) {
          logger.error({ error: auditError, operationId }, 'Failed to append credential recovery failure audit event');
        }
      }

      if (error instanceof CredentialNotEarnedError) {
        return res.status(404).json({
          error: 'Learner has not earned this credential',
          ...(operationId && { operation_id: operationId }),
        });
      }
      if (error instanceof CredentialNameRequiredError) {
        return res.status(409).json({
          error: 'Learner name is required before issuance',
          ...(operationId && { operation_id: operationId }),
        });
      }
      if (error instanceof CredentialRecoveryConflictError) {
        return res.status(409).json({
          error: 'Credential recovery requires manual reconciliation',
          ...(operationId && { operation_id: operationId }),
        });
      }
      if (error instanceof CertifierNotConfiguredError) {
        return res.status(503).json({
          error: 'Certifier not configured',
          ...(operationId && { operation_id: operationId }),
        });
      }
      logger.error({ error, userId, credentialId }, 'Failed to reissue Certifier credential');
      return res.status(502).json({
        error: 'Certifier credential recovery failed',
        ...(operationId && { operation_id: operationId }),
      });
    }
  });

  // GET /api/admin/certification/stuck-attempts — list stuck attempts
  adminRouter.get('/stuck-attempts', async (req, res) => {
    try {
      const rawDays = parseInt(req.query.days as string);
      const days = Number.isFinite(rawDays) && rawDays >= 1 && rawDays <= 365 ? rawDays : 7;
      const attempts = await certDb.getStuckAttempts(days);
      res.json({ attempts });
    } catch (error) {
      logger.error({ error }, 'Failed to get stuck attempts');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/admin/certification/attempts/:attemptId/resolve — resolve a stuck attempt
  adminRouter.post('/attempts/:attemptId/resolve', async (req, res) => {
    try {
      const { attemptId } = req.params;
      if (!isUuid(attemptId)) {
        return res.status(400).json({ error: 'Invalid attempt ID format' });
      }

      const { action, scores, reason } = req.body as {
        action: 'cancel' | 'complete';
        scores?: Record<string, number>;
        reason: string;
        teaching_checkpoint_id?: string;
      };
      const teachingCheckpointId = typeof req.body?.teaching_checkpoint_id === 'string'
        ? req.body.teaching_checkpoint_id.trim()
        : '';
      const adminUserId = req.user?.id;
      if (!adminUserId) {
        return res.status(401).json({ error: 'Admin user identity is required' });
      }

      if (!reason || typeof reason !== 'string' || reason.trim().length === 0) {
        return res.status(400).json({ error: 'reason is required' });
      }
      if (reason.length > 1000) {
        return res.status(400).json({ error: 'reason must be under 1000 characters' });
      }
      if (action !== 'cancel' && action !== 'complete') {
        return res.status(400).json({ error: 'action must be "cancel" or "complete"' });
      }

      // Verify attempt exists. Admin repair may re-run completion for a
      // previously-passed attempt whose module/credential reconciliation failed.
      const attempt = await certDb.getAttempt(attemptId);
      if (!attempt) {
        return res.status(404).json({ error: 'Attempt not found' });
      }
      const isPassedRepair = action === 'complete' && attempt.status === 'passed' && attempt.passing === true;
      if (attempt.status !== 'in_progress' && !isPassedRepair) {
        return res.status(409).json({ error: `Attempt is already ${attempt.status}` });
      }

      if (action === 'cancel') {
        try {
          const resolved = await certDb.adminResolveAttempt({
            attemptId,
            action: 'cancel',
            adminUserId,
            reason: reason.trim(),
          });
          return res.json(resolved);
        } catch (err) {
          if (err instanceof Error && err.message.includes('not in_progress')) {
            return res.status(409).json({ error: 'Attempt is no longer in_progress' });
          }
          throw err;
        }
      }

      // action === 'complete'
      if (isPassedRepair) {
        if (scores !== undefined) {
          return res.status(400).json({ error: 'scores are not accepted when repairing a passed attempt' });
        }
        const preservedScores = extractNumericScores(attempt.scores);
        if (!preservedScores) {
          return res.status(409).json({ error: 'Attempt is missing recorded scores' });
        }
        const moduleId = await resolveCapstoneModuleIdForAttempt(attempt);
        if (!moduleId) {
          return res.status(409).json({ error: 'Attempt has no capstone module to reconcile' });
        }
        const module = await certDb.getModule(moduleId);
        if (!module) {
          return res.status(409).json({ error: 'Attempt capstone module was not found' });
        }
        if (!module.is_free && !(await certDb.hasEffectiveMembershipForUser(attempt.workos_user_id))) {
          return res.status(409).json({ error: 'Active membership is required to reconcile this paid attempt' });
        }

        const warnings: string[] = [];
        try {
          await certDb.reconcilePassedAttemptModule(attempt, moduleId, preservedScores);
        } catch (modError) {
          warnings.push('Module completion failed — run backfill');
          logger.error({ error: modError, attemptId, moduleId }, 'Failed to reconcile module completion after admin repair');
        }
        try {
          await certDb.checkAndAwardCredentials(attempt.workos_user_id);
        } catch (credError) {
          warnings.push('Credential check failed — run backfill');
          logger.error({ error: credError, attemptId }, 'Failed to check credentials after admin repair');
        }
        return res.json({ attempt, ...(warnings.length > 0 && { warnings }) });
      }

      const effectiveScores = scores;
      if (!effectiveScores || Array.isArray(effectiveScores) || typeof effectiveScores !== 'object' || Object.keys(effectiveScores).length === 0) {
        return res.status(400).json({ error: 'scores must be a non-empty object' });
      }
      const scoreValues = Object.values(effectiveScores);
      if (!scoreValues.every(s => typeof s === 'number' && Number.isFinite(s))) {
        return res.status(400).json({ error: 'All score values must be finite numbers' });
      }
      if (!scoreValues.every(s => s >= 0 && s <= 100)) {
        return res.status(400).json({ error: 'Score values must be between 0 and 100' });
      }

      if (!isUuid(teachingCheckpointId)) {
        return res.status(400).json({ error: 'teaching_checkpoint_id must be a valid UUID' });
      }
      const moduleId = await resolveCapstoneModuleIdForAttempt(attempt);
      if (!moduleId) {
        return res.status(409).json({ error: 'Attempt has no capstone module to reconcile' });
      }
      if (!attempt.addie_thread_id) {
        return res.status(409).json({ error: 'Attempt has no Addie thread to bind evidence' });
      }
      const module = await certDb.getModule(moduleId);
      if (!module) {
        return res.status(409).json({ error: 'Attempt module was not found' });
      }
      if (!module.is_free && !(await certDb.hasEffectiveMembershipForUser(attempt.workos_user_id))) {
        return res.status(409).json({ error: 'Active membership is required to complete this paid attempt' });
      }
      const scoreResult = validateModuleCompletionScores(effectiveScores, module.assessment_criteria);
      if (typeof scoreResult === 'string') {
        return res.status(422).json({ error: scoreResult });
      }
      const checkpoint = await certDb.getTeachingCheckpointForAttempt({
        checkpointId: teachingCheckpointId,
        userId: attempt.workos_user_id,
        moduleId,
        threadId: attempt.addie_thread_id,
      });
      if (!checkpoint) {
        return res.status(409).json({
          error: 'Teaching checkpoint does not match this learner, module, and attempt thread',
        });
      }
      const consistencyError = validatePreliminaryScoreConsistency(effectiveScores, checkpoint);
      if (consistencyError) {
        return res.status(409).json({ error: consistencyError });
      }
      const demoError = checkRequiredDemonstrations(module, checkpoint);
      if (demoError) {
        return res.status(409).json({ error: demoError });
      }

      const overallScore = Math.round(scoreResult.weightedAvg);
      const passing = true;

      let updated;
      try {
        updated = await certDb.adminResolveAttempt({
          attemptId,
          action: 'complete',
          adminUserId,
          reason: reason.trim(),
          scores: effectiveScores,
          overallScore,
          passing,
          moduleId,
          teachingCheckpointId: checkpoint.id,
        });
      } catch (err) {
        if (err instanceof Error && err.message.includes('not in_progress')) {
          return res.status(409).json({ error: 'Attempt can no longer be completed' });
        }
        throw err;
      }

      // If passing, also mark the module as completed and check credentials
      const warnings: string[] = [];
      if (passing && updated.attempt.module_id) {
        try {
          await certDb.completeModule(updated.attempt.workos_user_id, updated.attempt.module_id, effectiveScores);
        } catch (modError) {
          warnings.push('Module completion failed — run backfill');
          logger.error({ error: modError, attemptId, moduleId: updated.attempt.module_id }, 'Failed to mark module complete after admin resolve');
        }
        try {
          await certDb.checkAndAwardCredentials(updated.attempt.workos_user_id);
        } catch (credError) {
          warnings.push('Credential check failed — run backfill');
          logger.error({ error: credError, attemptId }, 'Failed to check credentials after admin resolve');
        }
      }

      return res.json({ ...updated, ...(warnings.length > 0 && { warnings }) });
    } catch (error) {
      logger.error({ error, attemptId: req.params.attemptId }, 'Failed to resolve stuck attempt');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/admin/certification/learners/:userId/modules/:moduleId/complete — admin repair for module completion
  adminRouter.post('/learners/:userId/modules/:moduleId/complete', adminModuleCompletionLimiter, async (req, res) => {
    const userId = req.params.userId;
    const moduleId = req.params.moduleId.toUpperCase();
    try {
      const { scores, addie_thread_id, note } = req.body as {
        scores?: unknown;
        addie_thread_id?: unknown;
        note?: unknown;
      };

      const adminUserId = req.user?.id;
      if (!adminUserId) {
        return res.status(401).json({ error: 'Admin user identity is required' });
      }

      const addieThreadId = typeof addie_thread_id === 'string' ? addie_thread_id.trim() : '';
      if (!addieThreadId) {
        return res.status(400).json({ error: 'addie_thread_id is required' });
      }
      if (addieThreadId.length > 500) {
        return res.status(400).json({ error: 'addie_thread_id must be under 500 characters' });
      }

      let trimmedNote: string | null = null;
      if (note !== undefined && note !== null) {
        if (typeof note !== 'string') {
          return res.status(400).json({ error: 'note must be a string when provided' });
        }
        trimmedNote = note.trim() || null;
        if (trimmedNote && trimmedNote.length > 1000) {
          return res.status(400).json({ error: 'note must be under 1000 characters' });
        }
      }

      const effectiveScores = parseAdminModuleScores(scores);
      if (!effectiveScores) {
        return res.status(400).json({ error: 'scores must be a non-empty object of finite numbers' });
      }

      const mod = await certDb.getModule(moduleId);
      if (!mod) {
        return res.status(404).json({ error: 'Module not found' });
      }
      if (!mod.is_free && !(await certDb.hasEffectiveMembershipForUser(userId))) {
        return res.status(409).json({ error: 'Active membership is required to complete this paid module' });
      }

      const scoreResult = validateModuleCompletionScores(effectiveScores, mod.assessment_criteria);
      if (typeof scoreResult === 'string') {
        return res.status(422).json({ error: scoreResult });
      }

      const checkpoint = await certDb.getLatestCheckpointForThread(userId, moduleId, addieThreadId);
      if (!checkpoint) {
        return res.status(409).json({
          error: 'No teaching checkpoint found for this learner, module, and addie_thread_id',
        });
      }

      const consistencyError = validatePreliminaryScoreConsistency(effectiveScores, checkpoint);
      if (consistencyError) {
        return res.status(409).json({ error: consistencyError });
      }

      const demoError = checkRequiredDemonstrations(mod, checkpoint);
      if (demoError) {
        return res.status(409).json({ error: demoError });
      }

      const { progress, audit } = await certDb.adminCompleteModule({
        userId,
        moduleId,
        adminUserId,
        addieThreadId,
        score: effectiveScores,
        note: trimmedNote,
        teachingCheckpointId: checkpoint.id,
      });

      const warnings: string[] = [];
      let credentialsAwarded: string[] = [];
      try {
        credentialsAwarded = await certDb.checkAndAwardCredentials(userId);
      } catch (credError) {
        warnings.push('Credential check failed — run backfill');
        logger.error({ error: credError, userId, moduleId }, 'Failed to check credentials after admin module completion');
      }

      return res.json({
        progress,
        audit,
        credentials_awarded: credentialsAwarded,
        ...(warnings.length > 0 && { warnings }),
      });
    } catch (error) {
      logger.error({ error, userId, moduleId }, 'Failed to admin-complete certification module');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // GET /api/admin/certification/learners/:userId — individual learner detail
  adminRouter.get('/learners/:userId', async (req, res) => {
    try {
      const detail = await certDb.getAdminLearnerDetail(req.params.userId);
      if (!detail) return res.status(404).json({ error: 'Learner not found' });
      res.json(detail);
    } catch (error) {
      logger.error({ error }, 'Failed to get admin learner detail');
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  return { publicRouter, userRouter, orgRouter, adminRouter };
}
