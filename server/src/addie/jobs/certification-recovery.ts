/**
 * Certification recovery job.
 *
 * Repairs the common failure mode where an assessment attempt is already
 * marked passed but the module/credential reconciliation did not finish. If
 * the repair still cannot award the credential, file one deduplicated
 * escalation so admins have a queue item instead of a silent learner block.
 *
 * It then resumes Certifier issuance that stopped part-way for an awarded
 * credential (unsettled draft creation, unissued draft, missing badge image)
 * through the shared issuance service, which holds the per-award advisory
 * lock and settles unknown creations against Certifier before creating again.
 */

import { createLogger } from '../../logger.js';
import * as certDb from '../../db/certification-db.js';
import {
  createEscalation,
  markNotificationSent,
  type Escalation,
} from '../../db/escalation-db.js';
import { getEscalationChannel } from '../../db/system-settings-db.js';
import { sendChannelMessage } from '../../slack/client.js';
import { isCertifierConfigured } from '../../services/certifier-client.js';
import {
  CredentialNameRequiredError,
  CredentialReconciliationAmbiguousError,
  STALE_ISSUANCE_CLAIM_SECONDS,
  ensureCertifierCredential,
} from '../../services/certification-credential-issuance.js';

const logger = createLogger('certification-recovery');

const DEFAULT_ATTEMPT_LIMIT = 25;
const DEFAULT_ISSUANCE_LIMIT = 25;

export interface CertificationRecoveryJobOptions {
  limit?: number;
  issuanceLimit?: number;
}

export interface CertificationRecoveryJobResult {
  scanned: number;
  repaired: number;
  escalated: number;
  notified: number;
  skipped_no_channel: number;
  errors: number;
  issuance_scanned: number;
  issuance_repaired: number;
  issuance_badge_pending: number;
  issuance_skipped: number;
}

function extractNumericScores(scores: Record<string, unknown> | null): Record<string, number> | null {
  if (!scores || Array.isArray(scores) || typeof scores !== 'object') return null;
  const numeric: Record<string, number> = {};
  for (const [key, value] of Object.entries(scores)) {
    if (key.startsWith('_')) continue;
    if (typeof value === 'number' && Number.isFinite(value)) numeric[key] = value;
  }
  return Object.keys(numeric).length > 0 ? numeric : null;
}

function adminLearnerLink(userId: string | null | undefined, moduleId?: string): string {
  const moduleParam = moduleId ? `&module=${encodeURIComponent(moduleId)}` : '';
  return `<https://agenticadvertising.org/admin/certification?user=${encodeURIComponent(userId || '')}${moduleParam}|Open certification admin>`;
}

function certificationEscalationText(escalation: Escalation, attemptId: string, moduleId: string): string {
  return [
    `:warning: *Certification recovery needed: escalation #${escalation.id}*`,
    '',
    `A passed certification attempt could not be reconciled automatically.`,
    `*Attempt:* \`${attemptId}\``,
    `*Module:* \`${moduleId}\``,
    `*Learner:* \`${escalation.workos_user_id || 'unknown'}\``,
    '',
    adminLearnerLink(escalation.workos_user_id, moduleId),
  ].join('\n');
}

function issuanceEscalationText(escalation: Escalation, credentialId: string): string {
  return [
    `:warning: *Certifier reconciliation needed: escalation #${escalation.id}*`,
    '',
    `Several Certifier credentials match one awarded credential, so recovery will not pick one.`,
    `*Credential:* \`${credentialId}\``,
    `*Learner:* \`${escalation.workos_user_id || 'unknown'}\``,
    '',
    adminLearnerLink(escalation.workos_user_id),
  ].join('\n');
}

async function notifyEscalation(escalation: Escalation, text: string): Promise<boolean | 'no_channel'> {
  if (escalation.notification_message_ts) return false;

  const channel = await getEscalationChannel();
  if (!channel.channel_id) return 'no_channel';

  const sent = await sendChannelMessage(
    channel.channel_id,
    { text },
    { requirePrivate: true },
  );
  if (sent.ok && sent.ts) {
    await markNotificationSent(escalation.id, channel.channel_id, sent.ts);
    return true;
  }
  logger.warn(
    { escalationId: escalation.id, channelId: channel.channel_id, error: sent.error },
    'Failed to send certification recovery escalation notification',
  );
  return false;
}

function recordNotification(result: CertificationRecoveryJobResult, notified: boolean | 'no_channel'): void {
  if (notified === true) result.notified += 1;
  if (notified === 'no_channel') result.skipped_no_channel += 1;
}

export async function runCertificationRecoveryJob(
  options: CertificationRecoveryJobOptions = {},
): Promise<CertificationRecoveryJobResult> {
  const stuck = await certDb.getStuckAttempts(7);
  const candidates = stuck
    .filter(a => a.status === 'passed' && a.module_id)
    .slice(0, options.limit ?? DEFAULT_ATTEMPT_LIMIT);

  const result: CertificationRecoveryJobResult = {
    scanned: candidates.length,
    repaired: 0,
    escalated: 0,
    notified: 0,
    skipped_no_channel: 0,
    errors: 0,
    issuance_scanned: 0,
    issuance_repaired: 0,
    issuance_badge_pending: 0,
    issuance_skipped: 0,
  };

  for (const candidate of candidates) {
    const moduleId = candidate.module_id;
    if (!moduleId) continue;

    try {
      const attempt = await certDb.getAttempt(candidate.id);
      if (!attempt || attempt.status !== 'passed' || attempt.passing !== true) continue;

      const scores = extractNumericScores(attempt.scores);
      if (!scores) {
        throw new Error('Passed attempt has no numeric scores to reconcile');
      }

      // Recovery is still a paid completion mutation. Do not reconcile a
      // historical passed attempt automatically after entitlement has ended;
      // those cases require the human-reviewed historical audit path.
      const module = await certDb.getModule(moduleId);
      if (!module) {
        throw new Error(`Certification module ${moduleId} was not found`);
      }
      if (!module.is_free && !(await certDb.hasEffectiveMembershipForUser(attempt.workos_user_id))) {
        const escalation = await createEscalation({
          workos_user_id: attempt.workos_user_id,
          user_display_name: candidate.name,
          user_email: candidate.email,
          category: 'needs_human_action',
          priority: 'high',
          summary: `Historical entitlement review required for certification attempt ${candidate.id}`,
          addie_context: [
            `Certification recovery found passed module ${moduleId}, but the learner does not currently have active membership.`,
            `Do not reconcile or revoke automatically; establish entitlement at the attempt timestamp under the certification access-entitlement review policy.`,
          ].join(' '),
          dedup_key: `certification-recovery-entitlement:${candidate.id}`,
        });
        result.escalated += 1;
        recordNotification(result, await notifyEscalation(
          escalation,
          certificationEscalationText(escalation, candidate.id, moduleId),
        ));
        continue;
      }

      await certDb.reconcilePassedAttemptModule(attempt, moduleId, scores);
      const awarded = await certDb.checkAndAwardCredentials(attempt.workos_user_id);
      if (awarded.length > 0) {
        result.repaired += 1;
        continue;
      }

      const stillEligibleButMissing = await certDb.hasEligibleMissingCredentialForModule(
        attempt.workos_user_id,
        moduleId,
      );
      if (!stillEligibleButMissing) continue;

      const escalation = await createEscalation({
        workos_user_id: attempt.workos_user_id,
        user_display_name: candidate.name,
        user_email: candidate.email,
        category: 'needs_human_action',
        priority: 'high',
        summary: `Certification attempt ${candidate.id} passed but no credential was awarded`,
        addie_context: [
          `Certification recovery tried to reconcile module ${moduleId} and re-run credential awarding, but no credential was awarded.`,
          `Use the certification admin repair panel or backfill badges runbook.`,
        ].join(' '),
        dedup_key: `certification-recovery:${candidate.id}`,
      });
      result.escalated += 1;
      recordNotification(result, await notifyEscalation(
        escalation,
        certificationEscalationText(escalation, candidate.id, moduleId),
      ));
    } catch (err) {
      result.errors += 1;
      logger.warn(
        { err, attemptId: candidate.id, moduleId },
        'Certification recovery candidate failed',
      );
    }
  }

  await recoverCertifierIssuance(result, options.issuanceLimit ?? DEFAULT_ISSUANCE_LIMIT);

  if (
    result.repaired > 0 ||
    result.escalated > 0 ||
    result.skipped_no_channel > 0 ||
    result.errors > 0 ||
    result.issuance_repaired > 0 ||
    result.issuance_badge_pending > 0
  ) {
    logger.info(result, 'Certification recovery job completed');
  }

  return result;
}

async function escalateAmbiguousIssuance(
  result: CertificationRecoveryJobResult,
  candidate: certDb.CertifierIssuanceRecoveryCandidate,
): Promise<void> {
  const escalation = await createEscalation({
    workos_user_id: candidate.workos_user_id,
    user_display_name: candidate.name,
    user_email: candidate.email,
    category: 'needs_human_action',
    priority: 'high',
    summary: `Certifier reconciliation required for credential ${candidate.credential_id}`,
    addie_context: [
      `Certification recovery searched Certifier to settle an unknown draft creation for credential ${candidate.credential_id},`,
      `but several draft or issued credentials match this learner and group.`,
      `Pick the Certifier credential to keep.`,
      `There is no admin route to attach an ID: record the kept ID in user_credentials.certifier_credential_id by a manual database edit, then use the admin reissue action.`,
    ].join(' '),
    dedup_key: `certification-issuance-reconcile:${candidate.id}`,
  });
  result.escalated += 1;
  recordNotification(result, await notifyEscalation(
    escalation,
    issuanceEscalationText(escalation, candidate.credential_id),
  ));
}

async function recoverIssuanceCandidate(
  result: CertificationRecoveryJobResult,
  candidate: certDb.CertifierIssuanceRecoveryCandidate,
): Promise<void> {
  // Issuing a paid badge is an entitlement-gated mutation; the badge backfill
  // and Sage retry apply the same rule.
  if (candidate.tier > 1 && !(await certDb.hasEffectiveMembershipForUser(candidate.workos_user_id))) {
    result.issuance_skipped += 1;
    return;
  }
  try {
    const ensured = await ensureCertifierCredential({
      userId: candidate.workos_user_id,
      credentialId: candidate.credential_id,
    });
    if (ensured.badgeUrl) result.issuance_repaired += 1;
    else result.issuance_badge_pending += 1;
  } catch (err) {
    if (err instanceof CredentialNameRequiredError) {
      result.issuance_skipped += 1;
      return;
    }
    if (err instanceof CredentialReconciliationAmbiguousError) {
      await escalateAmbiguousIssuance(result, candidate);
      return;
    }
    throw err;
  }
}

async function recoverCertifierIssuance(
  result: CertificationRecoveryJobResult,
  limit: number,
): Promise<void> {
  if (!isCertifierConfigured()) return;

  let candidates: certDb.CertifierIssuanceRecoveryCandidate[];
  try {
    candidates = await certDb.getCertifierIssuanceRecoveryCandidates(STALE_ISSUANCE_CLAIM_SECONDS, limit);
  } catch (err) {
    result.errors += 1;
    logger.warn({ err }, 'Failed to load Certifier issuance recovery candidates');
    return;
  }
  result.issuance_scanned = candidates.length;

  for (const candidate of candidates) {
    try {
      await recoverIssuanceCandidate(result, candidate);
    } catch (err) {
      result.errors += 1;
      logger.warn(
        {
          err,
          userId: candidate.workos_user_id,
          credentialId: candidate.credential_id,
          issuanceState: candidate.certifier_issuance_state,
        },
        'Certifier issuance recovery candidate failed',
      );
    }
  }
}
