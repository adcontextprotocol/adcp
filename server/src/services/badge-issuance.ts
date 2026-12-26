/**
 * Badge issuance service — called after compliance runs to issue/revoke/degrade
 * AAO Verified badges based on specialism results.
 */

import { ComplianceDatabase, DEFAULT_BADGE_ADCP_VERSION, type BadgeRole, type StoryboardStatus, type StoryboardStatusEntry } from '../db/compliance-db.js';
import { deriveVerificationStatus, storyboardIdForSpecialism } from '../addie/services/compliance-testing.js';
import { signVerificationToken, isTokenSigningEnabled } from './verification-token.js';
import { advertisesStableBadgeLine, isVerificationMode, SUPPORTED_BADGE_VERSIONS, type VerificationMode } from './adcp-taxonomy.js';
import { getStoryboardIdsForVersion } from './storyboards.js';
import { API_ACCESS_TIERS, ACTIVE_SUBSCRIPTION_STATUSES } from './membership-tiers.js';
import { query } from '../db/client.js';
import { agentIdentityContainment } from '../db/agent-identity-match.js';
import { notifySystemError } from '../addie/error-notifier.js';
import { logger as baseLogger } from '../logger.js';
import { getEffectiveGradingDecision } from '../db/verification-profile-db.js';
import { isComplianceRefreshAccessFailure } from './compliance-refresh-authorization.js';
import { badgeWithheldReasonForRun } from '../compliance/auth-refusal.js';

const logger = baseLogger.child({ module: 'badge-issuance' });

export interface BadgeIssuanceResult {
  // Each entry includes adcp_version so the caller can route per-version
  // issuances to the right notification text without re-deriving from
  // surrounding loop state.
  issued: Array<{ role: BadgeRole; specialisms: string[]; adcp_version: string }>;
  revoked: Array<{ role: BadgeRole; reason: string; adcp_version: string }>;
  degraded: Array<{ role: BadgeRole; adcp_version: string }>;
  unchanged: Array<{ role: BadgeRole; adcp_version: string }>;
  /**
   * Roles this run verified but could not award, renew or upgrade because it
   * skipped steps for lack of a credential. An existing badge among them is
   * also reported as unchanged.
   */
  withheld?: Array<{ role: BadgeRole; adcp_version: string }>;
}

/**
 * The stored run a badge fan-out draws its evidence from: its notices decide
 * withholding, and its tested_at is when a renewal's evidence was produced.
 */
export type BadgeSourceRun =
  | (NonNullable<Parameters<typeof badgeWithheldReasonForRun>[0]> & { tested_at?: Date | string | null })
  | null
  | undefined;

/**
 * A badge degrades once it has gone this long without a renewing run: the
 * lifetime of the verification token a renewal signs (verification-token.ts).
 */
export const BADGE_RENEWAL_WINDOW_DAYS = 30;

/** How long a badge stays degraded, still shown, before it is revoked. */
export const BADGE_DEGRADED_GRACE_HOURS = 48;

/**
 * A heartbeat grades one AdCP line per run, so a badge held on another line is
 * re-graded on that line once it has gone this many days without a renewal,
 * or without a complete authoritative run on that line. That leaves nine days
 * before the renewal window closes: at the default 12-hour cadence, room for
 * three attempts BADGE_LINE_REGRADE_RETRY_HOURS apart; even on the slowest
 * cadence an owner can choose (168 hours), at least one.
 */
export const BADGE_LINE_REGRADE_AFTER_DAYS = 21;

/**
 * A line any run tried within this many hours, whatever the outcome, is not
 * re-graded again yet. A line that keeps failing, timing out or withholding is
 * tried a few times before its badge lapses, not on every heartbeat, and the
 * agent's own line keeps most of its runs.
 */
export const BADGE_LINE_REGRADE_RETRY_HOURS = 72;

/** Revocation reason for a badge no run renewed within the renewal window. */
export const BADGE_NOT_RENEWED_REASON =
  `Badge not renewed in ${BADGE_RENEWAL_WINDOW_DAYS} days: run a check with a saved credential to renew it`;

/**
 * Why a run published as not graded (the agent refused every call made
 * without signing in) degraded a badge. Owners hear it with the grace, so it
 * says what keeps the badge.
 */
export const BADGE_NOT_GRADED_DEGRADED_REASON =
  'Not graded: the agent refused calls made without signing in. To keep the badge, save a credential ' +
  'for this agent, or allow anonymous calls on sandbox accounts, so a passing check can restore it';

/**
 * Revocation reason for a badge a not-graded run degraded when no passing
 * credentialed run restored it within the degraded grace.
 */
export const BADGE_NOT_GRADED_REVOCATION_REASON =
  `Not graded for ${BADGE_DEGRADED_GRACE_HOURS}+ hours: the agent refused calls made without signing in. ` +
  'Save a credential for this agent, or allow anonymous calls on sandbox accounts, to earn it again';

function advertisesPublicBadgeVersion(
  supportedVersions: readonly string[] | undefined,
  adcpVersion: string,
): boolean {
  if (!supportedVersions?.length) return false;
  return supportedVersions.some(version => advertisesStableBadgeLine(version, adcpVersion));
}

export async function revokeUnsupportedPublicBadges(params: {
  complianceDb: ComplianceDatabase;
  agentUrl: string;
  supportedVersions: readonly string[] | undefined;
  /** Authoritative capability snapshot whose cleanup must still be the newest agent-wide run. */
  sourceRunId?: string | null;
}): Promise<BadgeIssuanceResult> {
  const { complianceDb, agentUrl, supportedVersions, sourceRunId } = params;
  const result: BadgeIssuanceResult = { issued: [], revoked: [], degraded: [], unchanged: [] };
  if (!supportedVersions?.length) return result;

  const metadata = await complianceDb.getRegistryMetadata(agentUrl);
  const expectedBadgeGeneration = metadata?.badge_requalification_generation ?? '0';
  const publicBadgeVersions = new Set<string>(SUPPORTED_BADGE_VERSIONS);
  const existingBadges = await complianceDb.getBadgesForAgent(agentUrl);

  for (const badge of existingBadges) {
    if (!publicBadgeVersions.has(badge.adcp_version)) continue;
    if (advertisesPublicBadgeVersion(supportedVersions, badge.adcp_version)) continue;

    const reason = `Agent no longer advertises AdCP ${badge.adcp_version} support`;
    const grading = sourceRunId
      ? await getEffectiveGradingDecision({ agentUrl, role: badge.role, adcpVersion: badge.adcp_version })
      : null;
    const revoked = grading
      ? await complianceDb.revokeBadge(
          agentUrl,
          badge.role,
          badge.adcp_version,
          reason,
          expectedBadgeGeneration,
          {
            profile: grading.profile,
            revision: grading.revision,
            sourceRunId,
            sourceRunScope: 'agent',
          },
        )
      : await complianceDb.revokeBadge(
          agentUrl,
          badge.role,
          badge.adcp_version,
          reason,
          expectedBadgeGeneration,
        );
    if (!revoked) continue;
    result.revoked.push({ role: badge.role, reason, adcp_version: badge.adcp_version });
    logger.info(
      { agentUrl, role: badge.role, adcpVersion: badge.adcp_version },
      'Badge revoked — agent no longer advertises public badge version',
    );
  }

  return result;
}

/**
 * Check and update badge status for an agent after a compliance run.
 *
 * Called from the heartbeat job after recordComplianceRun().
 *
 * @param agentUrl - The agent URL
 * @param declaredSpecialisms - Specialism IDs the agent declared in get_adcp_capabilities
 * @param storyboardStatuses - Latest storyboard results from the compliance run
 * @param overallPassing - Whether the overall compliance run was passing
 * @param membershipOrgId - The org that owns the agent (for membership gating)
 * @param withholdIssuance - The run skipped steps for lack of a credential
 *   (badgeWithheldReasonForRun): a role it verifies is neither issued, renewed
 *   (no re-signed token), nor restored from degraded. Degradation and
 *   revocation of roles it does not verify are unaffected.
 * @param withheldStoryboardIds - Storyboards whose latest result came from a
 *   withheld run, when the statuses combine several runs: a role whose
 *   evidence includes any of them is withheld the same way.
 * @param evidenceAt - When the source run was tested; a renewal stamps
 *   renewed_at with it rather than with the write time.
 */
export async function processAgentBadges(
  complianceDb: ComplianceDatabase,
  agentUrl: string,
  declaredSpecialisms: string[],
  storyboardStatuses: StoryboardStatusEntry[],
  overallPassing: boolean,
  membershipOrgId?: string,
  adcpVersion: string = DEFAULT_BADGE_ADCP_VERSION,
  expectedBadgeGeneration?: string,
  requalificationAttempt = false,
  sourceRunId?: string | null,
  onlyRoles?: ReadonlySet<BadgeRole>,
  withholdIssuance = false,
  withheldStoryboardIds?: ReadonlySet<string>,
  evidenceAt?: Date | null,
): Promise<BadgeIssuanceResult> {
  const result: BadgeIssuanceResult = { issued: [], revoked: [], degraded: [], unchanged: [] };

  if (declaredSpecialisms.length === 0) {
    return result;
  }

  // adcpVersion is the public badge line ('3.0'); deriveVerificationStatus
  // resolves it to that line's bundle so a specialism AdCP introduced after
  // the release neither earns nor blocks this badge (#8269).
  const derivedVerification = deriveVerificationStatus(
    declaredSpecialisms,
    storyboardStatuses,
    adcpVersion,
  );
  const verification = onlyRoles
    ? { ...derivedVerification, roles: derivedVerification.roles.filter(result => onlyRoles.has(result.role)) }
    : derivedVerification;
  const existingAllVersions = await complianceDb.getBadgesForAgent(agentUrl);

  // Membership is an agent-level fact, not a version-level fact. When
  // membership lapses, every badge across every version must revoke
  // immediately — not just the version under test. Otherwise a non-paying
  // agent's other-version badges would keep signaling "AAO Verified" until
  // their own heartbeats land (12-24h later), which is wrong for a public
  // trust mark.
  if (!membershipOrgId) {
    for (const existing of existingAllVersions) {
      if (onlyRoles && (!onlyRoles.has(existing.role) || existing.adcp_version !== adcpVersion)) continue;
      const grading = sourceRunId
        ? await getEffectiveGradingDecision({
            agentUrl,
            role: existing.role,
            adcpVersion: existing.adcp_version,
          })
        : null;
      const revoked = grading
        ? await complianceDb.revokeBadge(
            agentUrl,
            existing.role,
            existing.adcp_version,
            'Membership lapsed',
            expectedBadgeGeneration,
            {
              profile: grading.profile,
              revision: grading.revision,
              sourceRunId,
              sourceRunScope: onlyRoles ? 'release' : 'agent',
            },
          )
        : await complianceDb.revokeBadge(
            agentUrl,
            existing.role,
            existing.adcp_version,
            'Membership lapsed',
            expectedBadgeGeneration,
          );
      if (!revoked) continue;
      result.revoked.push({ role: existing.role, reason: 'Membership lapsed', adcp_version: existing.adcp_version });
      logger.info({ agentUrl, role: existing.role, adcpVersion: existing.adcp_version }, 'Badge revoked — membership lapsed');
    }
    return result;
  }

  // Scope further reads/writes to the AdCP version we're processing —
  // for issuance, degradation, and 48-hour-grace revocation, this run
  // only touches its own version. A 3.1 failing run never affects a 3.0
  // badge and vice-versa.
  const existingBadges = existingAllVersions.filter(b => b.adcp_version === adcpVersion);
  const existingByRole = new Map(existingBadges.map(b => [b.role, b]));

  for (const roleResult of verification.roles) {
    const existing = existingByRole.get(roleResult.role);
    if (!sourceRunId && existing?.grading_profile === 'spec') {
      result.unchanged.push({ role: roleResult.role, adcp_version: adcpVersion });
      continue;
    }
    const grading = sourceRunId
      ? await getEffectiveGradingDecision({
          agentUrl,
          role: roleResult.role,
          adcpVersion,
          sourceRunId,
        })
      : {
          profile: 'legacy' as const,
          revision: '0',
          assessment: null,
          spec_failure_since: null,
        };
    const implicitLegacy = grading.profile === 'legacy' && grading.revision === '0';
    const gradingPasses = implicitLegacy
      ? roleResult.verified
      : roleResult.verified && grading.assessment?.status === 'passing';
    const gradingGuard = {
      profile: grading.profile,
      revision: grading.revision,
      sourceRunId: grading.assessment?.source_run_id ?? sourceRunId ?? null,
      assessmentId: grading.assessment?.id ?? null,
      policyVersion: grading.assessment?.policy_version ?? null,
    };

    const roleWithheld = withholdIssuance || (withheldStoryboardIds !== undefined
      && withheldStoryboardIds.size > 0
      && roleResult.specialisms.some(specialism => {
        const storyboardId = storyboardIdForSpecialism(specialism);
        return storyboardId !== undefined && withheldStoryboardIds.has(storyboardId);
      }));

    if (gradingPasses && roleWithheld) {
      // The run left calls untested because the agent refused them without a
      // credential. It cannot award, renew or upgrade the badge; an existing
      // one keeps its current status, token and evidence.
      (result.withheld ??= []).push({ role: roleResult.role, adcp_version: adcpVersion });
      if (existing) result.unchanged.push({ role: roleResult.role, adcp_version: adcpVersion });
      logger.info(
        { agentUrl, role: roleResult.role, adcpVersion, existingStatus: existing?.status ?? null },
        'Badge withheld: the run skipped steps for lack of a credential',
      );
    } else if (gradingPasses) {
      // Spec-only issuance for now. The 'live' axis lights up later when the
      // canonical-campaign runner ships; an existing 'live' mode on a badge
      // is preserved (we only add 'spec' here, never remove 'live').
      // Filter existing modes through the known set so a corrupted DB row
      // can't pollute a re-asserted badge. 'spec' is unconditionally added
      // because we got here from a passing storyboard heartbeat.
      const existingModes = (existing?.verification_modes ?? []).filter(isVerificationMode);
      const modes: VerificationMode[] = Array.from(new Set<VerificationMode>(['spec', ...existingModes]));

      let token: string | undefined;
      let tokenExpiresAt: Date | undefined;
      if (isTokenSigningEnabled()) {
        const signed = await signVerificationToken({
          agent_url: agentUrl,
          role: roleResult.role,
          verified_specialisms: roleResult.specialisms,
          verification_modes: modes,
          grading_profile: grading.profile,
          first_failing_spec_at: grading.spec_failure_since?.toISOString(),
          adcp_version: adcpVersion,
        });
        if (signed) {
          token = signed.token;
          tokenExpiresAt = signed.expires_at;
        }
      }

      const persistedBadge = await complianceDb.upsertBadge({
        agent_url: agentUrl,
        role: roleResult.role,
        adcp_version: adcpVersion,
        verified_specialisms: roleResult.specialisms,
        verification_modes: modes,
        verification_token: token,
        token_expires_at: tokenExpiresAt,
        membership_org_id: membershipOrgId,
        expected_badge_generation: expectedBadgeGeneration,
        requalification_attempt: requalificationAttempt,
        grading_profile: grading.profile,
        grading_policy_version: grading.assessment?.policy_version ?? null,
        grading_source_run_id: grading.assessment?.source_run_id ?? sourceRunId ?? null,
        grading_assessment_id: grading.assessment?.id ?? null,
        grading_profile_revision: grading.revision,
        evidence_at: evidenceAt ?? null,
      });

      if (!persistedBadge) {
        logger.info(
          { agentUrl, role: roleResult.role, adcpVersion },
          'Badge issuance suppressed because compliance monitoring is opted out',
        );
        continue;
      }

      if (!existing) {
        result.issued.push({ role: roleResult.role, specialisms: roleResult.specialisms, adcp_version: adcpVersion });
        logger.info({ agentUrl, role: roleResult.role, adcpVersion, specialisms: roleResult.specialisms }, 'Badge issued');
      } else {
        result.unchanged.push({ role: roleResult.role, adcp_version: adcpVersion });
      }
    } else if (existing) {
      if (existing.status === 'active') {
        const degraded = sourceRunId
          ? await complianceDb.degradeBadge(
              agentUrl,
              roleResult.role,
              adcpVersion,
              expectedBadgeGeneration,
              gradingGuard,
            )
          : await complianceDb.degradeBadge(
              agentUrl,
              roleResult.role,
              adcpVersion,
              expectedBadgeGeneration,
            );
        if (!degraded) continue;
        result.degraded.push({ role: roleResult.role, adcp_version: adcpVersion });
        logger.info({ agentUrl, role: roleResult.role, adcpVersion, failing: roleResult.failing, untested: roleResult.untested }, 'Badge degraded');
      } else if (existing.status === 'degraded') {
        // The Strict Spec failure clock is retained across rollback so it can
        // resume on reselection, but it must never shorten Legacy's own grace
        // period.
        const degradedAt = grading.profile === 'spec'
          ? grading.spec_failure_since ?? existing.degraded_at ?? existing.updated_at
          : existing.degraded_at ?? existing.updated_at;
        const hoursSinceDegraded = (Date.now() - degradedAt.getTime()) / (1000 * 60 * 60);

        if (hoursSinceDegraded >= BADGE_DEGRADED_GRACE_HOURS) {
          const reason = [
            roleResult.failing.length > 0 ? `Failing specialisms: ${roleResult.failing.join(', ')}` : undefined,
            roleResult.untested.length > 0 ? `Untested specialisms: ${roleResult.untested.join(', ')}` : undefined,
          ].filter(Boolean).join('; ');
          const revoked = sourceRunId
            ? await complianceDb.revokeBadge(
                agentUrl,
                roleResult.role,
                adcpVersion,
                `${reason} for 48+ hours`,
                expectedBadgeGeneration,
                gradingGuard,
              )
            : await complianceDb.revokeBadge(
                agentUrl,
                roleResult.role,
                adcpVersion,
                `${reason} for 48+ hours`,
                expectedBadgeGeneration,
              );
          if (!revoked) continue;
          result.revoked.push({ role: roleResult.role, reason, adcp_version: adcpVersion });
          logger.info({ agentUrl, role: roleResult.role, adcpVersion, failing: roleResult.failing, untested: roleResult.untested }, 'Badge revoked after 48h grace');
        } else {
          result.unchanged.push({ role: roleResult.role, adcp_version: adcpVersion });
        }
      }
    }
  }

  // Revoke badges on roles that are no longer declared
  const activeRoles = new Set(verification.roles.map(r => r.role));
  for (const existing of existingBadges) {
    if (onlyRoles && !onlyRoles.has(existing.role)) continue;
    if (!activeRoles.has(existing.role)) {
      const grading = sourceRunId
        ? await getEffectiveGradingDecision({
            agentUrl,
            role: existing.role,
            adcpVersion,
            sourceRunId,
          })
        : null;
      const revoked = grading
        ? await complianceDb.revokeBadge(
            agentUrl,
            existing.role,
            adcpVersion,
            'Role no longer in declared specialisms',
            expectedBadgeGeneration,
            {
              profile: grading.profile,
              revision: grading.revision,
              sourceRunId,
            },
          )
        : await complianceDb.revokeBadge(
            agentUrl,
            existing.role,
            adcpVersion,
            'Role no longer in declared specialisms',
            expectedBadgeGeneration,
          );
      if (!revoked) continue;
      result.revoked.push({ role: existing.role, reason: 'Role no longer declared', adcp_version: adcpVersion });
    }
  }

  return result;
}

/**
 * Fan badge issuance out across every supported AdCP version after a
 * compliance run completes.
 *
 * Resolves the membership org, reads the latest per-storyboard statuses
 * from `agent_storyboard_status` (so single-storyboard owner_test runs
 * don't revoke badges for storyboards they didn't touch), and calls
 * `processAgentBadges` per version with that version's storyboard set.
 *
 * Callers (heartbeat, owner_test paths, single-storyboard run) decide
 * separately whether to send a verification-change notification.
 */
export async function runBadgeFanOut(params: {
  complianceDb: ComplianceDatabase;
  agentUrl: string;
  declaredSpecialisms: string[];
  /** Full-suite runs pass their run id so stale prior storyboard rows cannot issue/degrade badges. */
  runId?: string | null;
  /** Public AdCP badge versions this compliance run is authoritative for. */
  adcpVersions?: readonly string[];
  /** Current get_adcp_capabilities.adcp.supported_versions snapshot for revoking unsupported public badges. */
  supportedVersions?: readonly string[];
  /** Durable refresh jobs retry when any version cannot update public trust state. */
  throwOnFailure?: boolean;
  /** Restrict reconciliation to exact roles (used by profile selection). */
  roles?: readonly BadgeRole[];
  /**
   * The stored run this fan-out's evidence comes from. Every caller passes
   * it: a run that skipped any step for lack of a credential
   * (badgeWithheldReasonForRun) may still degrade or revoke badges, but it
   * never awards, renews or upgrades one. Without `runId` the evidence spans
   * earlier runs too, and each of those is checked the same way per role.
   */
  sourceRun?: BadgeSourceRun;
}): Promise<BadgeIssuanceResult> {
  const { complianceDb, agentUrl, declaredSpecialisms, runId, supportedVersions } = params;
  const badgeWithheldReason = badgeWithheldReasonForRun(params.sourceRun);
  const withholdIssuance = badgeWithheldReason !== undefined;
  const sourceTestedAt = params.sourceRun?.tested_at ? new Date(params.sourceRun.tested_at) : null;
  const evidenceAt = sourceTestedAt && !Number.isNaN(sourceTestedAt.getTime()) ? sourceTestedAt : null;
  if (withholdIssuance) {
    logger.info(
      { agentUrl, runId, reason: badgeWithheldReason },
      'Badge issuance withheld for this run: it skipped steps for lack of a credential',
    );
  }
  const adcpVersions = (params.adcpVersions === undefined ? [DEFAULT_BADGE_ADCP_VERSION] : params.adcpVersions)
    .filter((version): version is string => typeof version === 'string' && version.length > 0);
  const aggregate: BadgeIssuanceResult = { issued: [], revoked: [], degraded: [], unchanged: [] };
  const onlyRoles = params.roles ? new Set(params.roles) : undefined;

  const metadata = await complianceDb.getRegistryMetadata(agentUrl);
  if (metadata?.compliance_opt_out) {
    if (onlyRoles) return aggregate;
    const revoked = await complianceDb.revokeAllBadgesIfOptedOut(
      agentUrl,
      'Compliance monitoring opted out',
    );
    aggregate.revoked.push(...revoked.map((badge) => ({
      role: badge.role,
      adcp_version: badge.adcp_version,
      reason: 'Compliance monitoring opted out',
    })));
    logger.info(
      { agentUrl, revoked: revoked.length },
      'Badge fan-out suppressed because compliance monitoring is opted out',
    );
    return aggregate;
  }

  // Re-enabling monitoring never restores old trust state. Partial owner
  // retests continue to be recorded, but only a fresh authoritative full-suite
  // run (identified by runId) may rebuild badges and open the public-read gate.
  if (metadata?.badge_requalification_required && !runId) {
    logger.info(
      { agentUrl },
      'Badge fan-out suppressed until a fresh full-suite compliance run completes',
    );
    return aggregate;
  }

  let expectedBadgeGeneration = metadata?.badge_requalification_generation ?? '0';
  let requalificationGeneration: string | undefined;
  if (metadata?.badge_requalification_required && runId) {
    const attemptGeneration = await complianceDb.prepareBadgeRequalification(
      agentUrl,
      expectedBadgeGeneration,
    );
    // A newer opt-out/re-enable transition superseded this run before badge
    // processing began. Do not let old evidence write into the new epoch.
    if (!attemptGeneration) return aggregate;
    expectedBadgeGeneration = attemptGeneration;
    requalificationGeneration = attemptGeneration;
  }

  if (declaredSpecialisms.length === 0 || adcpVersions.length === 0) {
    return aggregate;
  }

  // Resolve membership org for this agent — only orgs with an active
  // API-access tier qualify for badge issuance. processAgentBadges
  // revokes all badges if this returns undefined.
  // Match the agent by its registry identity, not by one spelling of its URL
  // (#8322): `agentUrl` here is the folded key every per-agent surface uses,
  // while the owner's profile may hold `/mcp/`. An exact match left exactly
  // those owners without badges — `membershipOrgId` undefined makes
  // processAgentBadges revoke everything. Tier and subscription gating are
  // unchanged, and the fold cannot reach a profile for a different agent.
  //
  // This query picks ONE org out of possibly several, and `membership_org_id`
  // is stamped on every badge it issues. Two orgs can co-claim one agent, so
  // the fold must not move that stamp: a profile holding the key itself wins
  // over one reached only through the fold, and `mp.created_at` breaks the
  // tie within each group exactly as before.
  const ownerAgents = agentIdentityContainment('mp.agents', agentUrl, 1);
  const orgResult = await query(
    `SELECT mp.workos_organization_id
     FROM member_profiles mp
     JOIN organizations o ON o.workos_organization_id = mp.workos_organization_id
     WHERE ${ownerAgents.sql}
       AND o.membership_tier = ANY($${ownerAgents.nextPlaceholder}::text[])
       AND o.subscription_status = ANY($${ownerAgents.nextPlaceholder + 1}::text[])
     ORDER BY (mp.agents @> $${ownerAgents.primaryPlaceholder}::jsonb) DESC,
              mp.created_at ASC
     LIMIT 1`,
    [
      ...ownerAgents.params,
      [...API_ACCESS_TIERS],
      [...ACTIVE_SUBSCRIPTION_STATUSES],
    ],
  );
  const membershipOrgId = orgResult.rows[0]?.workos_organization_id as string | undefined;

  // Load the latest per-storyboard state from the canonical table. This
  // captures the row that recordComplianceRun() just upserted plus every
  // earlier storyboard's last result — essential for partial runs
  // (single-storyboard owner_test) so unrelated storyboards' badges
  // aren't degraded just because they weren't touched this run.
  const latestStatuses = runId
    ? await complianceDb.getStoryboardStatuses(agentUrl, { runId })
    : await complianceDb.getStoryboardStatuses(agentUrl);
  // Without a run id the statuses combine every run's latest row per
  // storyboard, so the source run's notices do not cover them all. A role is
  // withheld when any storyboard in its evidence came from a run that skipped
  // steps for lack of a credential. A run since pruned by retention has no
  // notices left to read and withholds nothing.
  let withheldStoryboardIds: Set<string> | undefined;
  if (!runId) {
    const contributingRunIds = [...new Set(
      latestStatuses.map(s => s.run_id).filter((id): id is string => typeof id === 'string' && id.length > 0),
    )];
    if (contributingRunIds.length > 0) {
      const contributingRuns = await complianceDb.getComplianceRunNotices(contributingRunIds);
      const withheldRunIds = new Set(
        contributingRuns.filter(run => badgeWithheldReasonForRun(run) !== undefined).map(run => run.id),
      );
      withheldStoryboardIds = new Set(
        latestStatuses
          .filter(s => typeof s.run_id === 'string' && withheldRunIds.has(s.run_id))
          .map(s => s.storyboard_id),
      );
      if (withheldStoryboardIds.size > 0) {
        logger.info(
          { agentUrl, withheldRunIds: [...withheldRunIds], storyboards: [...withheldStoryboardIds] },
          'Badge issuance withheld for roles whose evidence comes from a run that skipped steps for lack of a credential',
        );
      }
    }
  }

  const storyboardStatuses: StoryboardStatusEntry[] = latestStatuses.map(s => ({
    storyboard_id: s.storyboard_id,
    status: s.status as StoryboardStatus,
    steps_passed: s.steps_passed,
    steps_total: s.steps_total,
  }));

  // overallPassing reflects whether *every* storyboard the agent has
  // ever run is currently passing. processAgentBadges does not branch
  // on this today but accepts it for symmetry; keep it accurate.
  const overallPassing = storyboardStatuses.length > 0 &&
    storyboardStatuses.every(s => s.status === 'passing');

  if (!membershipOrgId) {
    const result = await processAgentBadges(
      complianceDb,
      agentUrl,
      declaredSpecialisms,
      storyboardStatuses,
      overallPassing,
      undefined,
      adcpVersions[0] ?? DEFAULT_BADGE_ADCP_VERSION,
      expectedBadgeGeneration,
      requalificationGeneration !== undefined,
      runId,
      onlyRoles,
      withholdIssuance,
      withheldStoryboardIds,
      evidenceAt,
    );
    return result;
  }

  const supportedBadgeVersions = new Set<string>(SUPPORTED_BADGE_VERSIONS);
  const selectedBadgeVersions = new Set(adcpVersions);
  const existingBadges = await complianceDb.getBadgesForAgent(agentUrl);
  for (const badge of existingBadges) {
    if (onlyRoles && (!onlyRoles.has(badge.role) || !selectedBadgeVersions.has(badge.adcp_version))) continue;
    let reason: string | undefined;
    if (!supportedBadgeVersions.has(badge.adcp_version)) {
      reason = `AdCP ${badge.adcp_version} public badge issuance is not currently enabled`;
    } else if (
      supportedVersions?.length &&
      !advertisesPublicBadgeVersion(supportedVersions, badge.adcp_version)
    ) {
      reason = `Agent no longer advertises AdCP ${badge.adcp_version} support`;
    }
    if (!reason) continue;

    const grading = runId
      ? await getEffectiveGradingDecision({ agentUrl, role: badge.role, adcpVersion: badge.adcp_version })
      : null;
    const revoked = grading
      ? await complianceDb.revokeBadge(
          agentUrl,
          badge.role,
          badge.adcp_version,
          reason,
          expectedBadgeGeneration,
          {
            profile: grading.profile,
            revision: grading.revision,
            sourceRunId: runId,
            sourceRunScope: 'agent',
          },
        )
      : await complianceDb.revokeBadge(
          agentUrl,
          badge.role,
          badge.adcp_version,
          reason,
          expectedBadgeGeneration,
        );
    if (!revoked) continue;
    aggregate.revoked.push({ role: badge.role, reason, adcp_version: badge.adcp_version });
    logger.info(
      { agentUrl, role: badge.role, adcpVersion: badge.adcp_version },
      'Badge revoked — version is no longer supported by the public badge policy or agent capabilities',
    );
  }

  let processingFailed = false;
  for (const adcpVersion of adcpVersions) {
    // Per-version try/catch matches the heartbeat behavior: a failure
    // at one version must not poison another version's issuance, and a
    // persistent failure must surface via the system-error channel
    // instead of disappearing into a non-fatal warn.
    try {
      const versionStoryboardIds = new Set(getStoryboardIdsForVersion(adcpVersion));
      const versionScoped = storyboardStatuses.filter(s => versionStoryboardIds.has(s.storyboard_id));

      const versionResult = await processAgentBadges(
        complianceDb,
        agentUrl,
        declaredSpecialisms,
        versionScoped,
        overallPassing,
        membershipOrgId,
        adcpVersion,
        expectedBadgeGeneration,
        requalificationGeneration !== undefined,
        runId,
        onlyRoles,
        withholdIssuance,
        withheldStoryboardIds,
        evidenceAt,
      );

      for (const issued of versionResult.issued) aggregate.issued.push(issued);
      for (const revoked of versionResult.revoked) aggregate.revoked.push(revoked);
      for (const degraded of versionResult.degraded) aggregate.degraded.push(degraded);
      for (const unchanged of versionResult.unchanged) aggregate.unchanged.push(unchanged);
      if (versionResult.withheld?.length) (aggregate.withheld ??= []).push(...versionResult.withheld);
    } catch (versionError) {
      if (isComplianceRefreshAccessFailure(versionError)) throw versionError;
      processingFailed = true;
      const errorMessage = versionError instanceof Error ? versionError.message : String(versionError);
      logger.error(
        { versionError, agentUrl, adcpVersion },
        'Badge processing failed for one AdCP version — continuing with remaining versions',
      );
      notifySystemError({
        source: 'compliance-badge-issuance',
        errorMessage: `Per-version badge processing failed for ${agentUrl} at AdCP ${adcpVersion}: ${errorMessage}`,
      });
    }
  }

  if (requalificationGeneration && runId && !processingFailed && aggregate.issued.length > 0) {
    await complianceDb.completeBadgeRequalification(agentUrl, requalificationGeneration);
  }

  if (processingFailed && params.throwOnFailure) {
    throw Object.assign(new Error('Badge state could not be updated'), {
      code: 'badge_update_failed',
    });
  }

  return aggregate;
}

export interface StaleBadgeSweepResult {
  agents: number;
  /** Per agent, the badges this sweep degraded and revoked. */
  changes: Array<{
    agentUrl: string;
    degraded: Array<{ role: BadgeRole; adcp_version: string }>;
    revoked: Array<{ role: BadgeRole; adcp_version: string; reason: string }>;
  }>;
  failed: number;
}

/**
 * Degrade every badge that has gone BADGE_RENEWAL_WINDOW_DAYS without a
 * renewing run, and revoke one that has also been degraded for
 * BADGE_DEGRADED_GRACE_HOURS. A run that withholds, times out, is audit-only
 * or grades another AdCP line never renews a badge, so without this a badge
 * could stay active indefinitely while its signed token, which lives just as
 * long, had long expired. A later renewing run restores a degraded badge
 * through upsertBadge, and re-issues a revoked one, as before.
 *
 * The same sweep ends the grace a run published as not graded starts
 * (ComplianceDatabase.publishNotGraded degrades every active badge): a badge
 * degraded for BADGE_DEGRADED_GRACE_HOURS while the card is still not graded
 * is revoked with BADGE_NOT_GRADED_REVOCATION_REASON, however recently it
 * was renewed. No later run would revoke it: a not-graded run never reaches
 * the badge fan-out, and a graded run replaces the card.
 *
 * Idempotent and safe beside concurrent runs: each agent's badges are expired
 * under the shared per-agent badge lock with every predicate re-checked
 * there, and only rows a call actually changed are reported. One agent's
 * failure does not stop the sweep.
 */
export async function expireStaleBadges(params: {
  complianceDb: ComplianceDatabase;
  limit?: number;
}): Promise<StaleBadgeSweepResult> {
  const { complianceDb } = params;
  const window = {
    renewalWindowDays: BADGE_RENEWAL_WINDOW_DAYS,
    degradedGraceHours: BADGE_DEGRADED_GRACE_HOURS,
  };
  const agentUrls = await complianceDb.listAgentsWithStaleBadges({ ...window, limit: params.limit ?? 200 });
  const result: StaleBadgeSweepResult = { agents: agentUrls.length, changes: [], failed: 0 };
  for (const agentUrl of agentUrls) {
    try {
      const expired = await complianceDb.expireStaleBadges(agentUrl, {
        ...window,
        revocationReason: BADGE_NOT_RENEWED_REASON,
        notGradedRevocationReason: BADGE_NOT_GRADED_REVOCATION_REASON,
      });
      if (expired.degraded.length === 0 && expired.revoked.length === 0) continue;
      result.changes.push({
        agentUrl,
        degraded: expired.degraded.map(({ role, adcp_version }) => ({ role, adcp_version })),
        revoked: expired.revoked.map(({ role, adcp_version, reason }) => ({ role, adcp_version, reason })),
      });
      logger.info(
        { agentUrl, degraded: expired.degraded, revoked: expired.revoked },
        'Expired badges no run renewed or graded within the grace',
      );
    } catch (error) {
      result.failed += 1;
      logger.error({ error, agentUrl }, 'Stale badge expiry failed for one agent; continuing');
    }
  }
  return result;
}
