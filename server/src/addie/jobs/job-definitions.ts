/**
 * Job Definitions
 *
 * Declarative configuration for all scheduled background jobs.
 * Call registerAllJobs() on startup to register them with the scheduler.
 */

import { jobScheduler } from './scheduler.js';
import { runDocumentIndexerJob, generateAssetDescriptions } from './committee-document-indexer.js';
import { runSummaryGeneratorJob } from './committee-summary-generator.js';
import { runRelationshipOrchestratorCycle } from '../services/relationship-orchestrator.js';
import { enrichMissingOrganizations } from '../../services/enrichment.js';
import { researchDomain } from '../../services/brand-enrichment.js';
import { query } from '../../db/client.js';
import { runTaskReminderJob } from './task-reminder.js';
// engagement-scoring job removed — old scoring replaced by person_relationships/person_events
import {
  processPendingResources,
  processRssPerspectives,
  processCommunityArticles,
} from '../services/content-curator.js';
import { sendCommunityReplies } from '../services/community-articles.js';
import { processFeedsToFetch } from '../services/feed-fetcher.js';
import { processAlerts } from '../services/industry-alerts.js';
import { sendChannelMessage, sendDirectMessage } from '../../slack/client.js';
import { SlackDatabase } from '../../db/slack-db.js';
import { runPersonaInferenceJob } from '../services/persona-inference.js';
import { runJourneyComputationJob } from '../services/journey-computation.js';
import { runKnowledgeStalenessJob } from './knowledge-staleness.js';
import { runDocsIndexRefreshJob } from './docs-index-refresh.js';
import { runGeoMonitorJob } from './geo-monitor.js';
import { runGeoSnapshotJob } from './geo-snapshot.js';
import { runGeoContentPlannerJob } from './geo-content-planner.js';
import { processUntriagedDomains, escalateUnclaimedProspects } from '../../services/prospect-triage.js';
import { runWeeklyDigestJob } from './weekly-digest.js';
import { runSocialPostIdeasJob } from './social-post-ideas.js';
import { runConversationInsightsJob } from './conversation-insights.js';
import { autoLinkUnmappedSlackUsers, autoAddVerifiedDomainUsersAsMembers } from '../../slack/sync.js';
import { runCredentialDigestJob } from './credential-digest.js';
import { runCertificationRecoveryJob } from './certification-recovery.js';
import { runBrandLogoDigestJob } from './brand-logo-digest.js';
import { runBrandLogoBackgroundBackfillJob } from './brand-logo-background-backfill.js';
import { runCommunityMirrorDigestJob } from './community-mirror-digest.js';
import { runRegistryReviewDigestJob } from './registry-review-digest.js';
import { runWgDigestJob, runWgDigestPrepJob } from './wg-digest.js';
import { runWgSlackContextJob } from './wg-slack-context.js';
import { runSecretariatExecutorJob } from './secretariat-executor.js';
import { runSecretariatPrShepherdJob } from './secretariat-pr-shepherd.js';
import { assertComplianceHeartbeatOperationalProgress, runComplianceHeartbeatJob } from './compliance-heartbeat.js';
import { runVerificationProfileProjectionJob } from './verification-profile-projection.js';
import { runShadowEvaluatorJob } from './shadow-evaluator.js';
import { runAddieCorrectedCaptureJob } from './shadow-corrected-capture.js';
import { runKnowledgeGapCloserJob } from './knowledge-gap-closer.js';
import { runEscalationTriageJob } from './escalation-triage.js';
import { runEscalationSlaJob } from './escalation-sla.js';
import { runInviteExpirySweep } from './invite-expiry-sweep.js';
import { runIntegrityInvariantsJob } from './integrity-invariants.js';
import { generateNetworkConsistencyReports } from '../../services/network-consistency-reporter.js';
import { eventsDb } from '../../db/events-db.js';
import { runEventRecapNudgeJob } from './event-recap-nudge.js';
import { runMeetingPrepNudgeJob } from './meeting-prep-nudge.js';
import { runProfileCompletionNudgeJob } from './profile-completion-nudge.js';
import {
  runAnnouncementTriggerJob,
  runAnnouncementReminderJob,
} from './announcement-trigger.js';
import { runSpecInsightPostJob } from './spec-insight-post.js';
import { runChannelPrivacyAudit, type ChannelPrivacyAuditResult } from './channel-privacy-audit.js';
import { runOrphanOrgAudit, type OrphanOrgAuditResult } from './orphan-org-audit.js';
import { NotificationDatabase } from '../../db/notification-db.js';
import { notifyUser } from '../../notifications/notification-service.js';
import { createLogger } from '../../logger.js';
import { getAuthorizationEnforcementWorkos } from '../../auth/workos-client.js';
import { runOrganizationOnboardingReconciliationJob } from './organization-onboarding-reconciliation.js';
import { runWorkosRoleContractCheck } from './workos-role-contract.js';

const logger = createLogger('job-definitions');

const jobLogger = logger.child({ module: 'content-curator-job' });

/** Log pool timeouts at warn (transient) instead of error (which triggers Slack). */
function logJobSubtaskError(error: unknown, message: string): void {
  const isPoolTimeout = error instanceof Error && /timeout.*connect|connection.*timeout/i.test(error.message);
  if (isPoolTimeout) {
    jobLogger.warn({ error }, `${message} (DB pool busy — skipping)`);
  } else {
    jobLogger.error({ error }, message);
  }
}

/**
 * Composite runner for content curator that runs multiple sub-tasks sequentially.
 * Processes: pending resources, RSS perspectives, community articles, community replies.
 * Each sub-task is wrapped in try/catch to allow partial success.
 */
async function runContentCuratorJob() {
  const results = {
    pendingResources: { processed: 0, succeeded: 0, failed: 0 },
    rssPerspectives: { processed: 0, succeeded: 0, failed: 0 },
    communityArticles: { processed: 0, succeeded: 0, failed: 0 },
    communityReplies: { sent: 0, failed: 0 },
  };

  try {
    results.pendingResources = await processPendingResources({ limit: 5 });
  } catch (error) {
    logJobSubtaskError(error, 'Content curator: pending resources failed');
  }

  try {
    results.rssPerspectives = await processRssPerspectives({ limit: 5 });
  } catch (error) {
    logJobSubtaskError(error, 'Content curator: RSS perspectives failed');
  }

  try {
    results.communityArticles = await processCommunityArticles({ limit: 5 });
  } catch (error) {
    logJobSubtaskError(error, 'Content curator: community articles failed');
  }

  try {
    results.communityReplies = await sendCommunityReplies(async (channelId, threadTs, text) => {
      const result = await sendChannelMessage(channelId, { text, thread_ts: threadTs });
      return result.ok;
    });
  } catch (error) {
    logJobSubtaskError(error, 'Content curator: community replies failed');
  }

  return results;
}

/**
 * Register all job configurations with the scheduler.
 * Call this on startup before starting jobs.
 */
export function registerAllJobs(): void {
  jobScheduler.register({
    name: 'organization-onboarding-reconciliation',
    description: 'Resume fenced exact-credential organization onboarding operations',
    interval: { value: 1, unit: 'minutes' },
    initialDelay: { value: 30, unit: 'seconds' },
    executionTimeoutMs: 3 * 60 * 1000,
    runner: () => runOrganizationOnboardingReconciliationJob(
      getAuthorizationEnforcementWorkos(),
      2,
      10,
    ),
    shouldLogResult: (result) => result.attempted > 0 || result.manualQueued > 0,
  });

  // Document indexer - indexes Google Docs tracked by committees
  jobScheduler.register({
    name: 'document-indexer',
    description: 'Document indexer',
    interval: { value: 60, unit: 'minutes' },
    initialDelay: { value: 1, unit: 'minutes' },
    runner: runDocumentIndexerJob,
    options: { batchSize: 20 },
    shouldLogResult: (r) => r.documentsChecked > 0,
  });

  // Asset description generator - uses Claude vision to describe extracted images
  jobScheduler.register({
    name: 'asset-description-generator',
    description: 'Asset description generator',
    interval: { value: 30, unit: 'minutes' },
    initialDelay: { value: 3, unit: 'minutes' },
    runner: async () => {
      const described = await generateAssetDescriptions(5);
      return { assetsDescribed: described };
    },
    shouldLogResult: (r: { assetsDescribed: number }) => r.assetsDescribed > 0,
  });

  // Summary generator - generates AI summaries for committees
  jobScheduler.register({
    name: 'summary-generator',
    description: 'Summary generator',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 5, unit: 'minutes' },
    runner: runSummaryGeneratorJob,
    options: { batchSize: 10 },
    shouldLogResult: (r) => r.summariesGenerated > 0,
  });

  // Invite expiry sweep (#3588) — emits invite_expired person_events for
  // membership invites whose expires_at has passed without accept/revoke.
  // Runs hourly; idempotent via partial unique index on person_events.
  jobScheduler.register({
    name: 'invite-expiry-sweep',
    description: 'Invite expiry sweep',
    interval: { value: 60, unit: 'minutes' },
    initialDelay: { value: 5, unit: 'minutes' },
    runner: runInviteExpirySweep,
    shouldLogResult: (r) =>
      r.emitted > 0 || r.resolveFailures > 0 || r.recordFailures > 0,
  });

  // WorkOS role → permission contract (#9384). First run shortly after boot,
  // then daily, so a later dashboard edit is caught too.
  jobScheduler.register({
    name: 'workos-role-contract',
    description: 'WorkOS role permission check',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 1, unit: 'minutes' },
    executionTimeoutMs: 60_000,
    runner: runWorkosRoleContractCheck,
    shouldLogResult: (r: { missing: string[] }) => r.missing.length > 0,
  });

  // Channel privacy audit (#2849) — daily backstop for the send-time
  // recheck in #2735. Catches drift on admin-settings channels that
  // sit idle between writes so the drift doesn't linger until
  // someone tries to post.
  jobScheduler.register({
    name: 'channel-privacy-audit',
    description: 'Channel privacy audit',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 10, unit: 'minutes' },
    runner: runChannelPrivacyAudit,
    shouldLogResult: (r: ChannelPrivacyAuditResult) =>
      r.drifted.length > 0 || r.unknown.length > 0,
  });

  // Orphan org audit — daily backstop for the at-INSERT hardening
  // (admin/domains.ts + createOrganization). Surfaces non-personal orgs
  // missing email_domain so a future regression in those write paths is
  // caught in a day instead of months.
  jobScheduler.register({
    name: 'orphan-org-audit',
    description: 'Orphan org audit',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 15, unit: 'minutes' },
    runner: runOrphanOrgAudit,
    shouldLogResult: (r: OrphanOrgAuditResult) => r.total > 0,
  });

  // Relationship orchestrator - continues member relationships across channels
  jobScheduler.register({
    name: 'relationship-orchestrator',
    description: 'Relationship orchestrator',
    interval: { value: 20, unit: 'minutes' },
    initialDelay: { value: 2, unit: 'minutes' },
    runner: runRelationshipOrchestratorCycle,
    options: { limit: 25 },
  });

  // Account enrichment - enriches accounts via Lusha API
  jobScheduler.register({
    name: 'account-enrichment',
    description: 'Account enrichment',
    interval: { value: 6, unit: 'hours' },
    initialDelay: { value: 3, unit: 'minutes' },
    runner: enrichMissingOrganizations,
    options: { limit: 50, includeEmptyProspects: true },
    shouldLogResult: (r) => r.enriched > 0 || r.failed > 0,
  });


  // Content curator - processes external content for knowledge base
  jobScheduler.register({
    name: 'content-curator',
    description: 'Content curator',
    interval: { value: 5, unit: 'minutes' },
    initialDelay: { value: 30, unit: 'seconds' },
    runner: runContentCuratorJob,
    shouldLogResult: (r) =>
      r.pendingResources.processed > 0 ||
      r.rssPerspectives.processed > 0 ||
      r.communityArticles.processed > 0 ||
      r.communityReplies.sent > 0,
  });

  // Feed fetcher - fetches RSS feeds
  jobScheduler.register({
    name: 'feed-fetcher',
    description: 'Feed fetcher',
    interval: { value: 30, unit: 'minutes' },
    initialDelay: { value: 1, unit: 'minutes' },
    runner: processFeedsToFetch,
    shouldLogResult: (r) => r.feedsProcessed > 0,
  });

  // Collection feed sync - syncs RSS/YouTube/Spotify feeds into brand collections
  jobScheduler.register({
    name: 'collection-feed-sync',
    description: 'Collection feed sync',
    interval: { value: 6, unit: 'hours' },
    initialDelay: { value: 5, unit: 'minutes' },
    runner: async () => {
      const { syncAllFeeds } = await import('../../services/collection-feed-sync.js');
      const { BrandDatabase } = await import('../../db/brand-db.js');
      return syncAllFeeds(new BrandDatabase());
    },
    shouldLogResult: (r: { synced: number }) => r.synced > 0,
  });

  // Alert processor - sends industry alerts
  jobScheduler.register({
    name: 'alert-processor',
    description: 'Alert processor',
    interval: { value: 5, unit: 'minutes' },
    initialDelay: { value: 2, unit: 'minutes' },
    runner: processAlerts,
    shouldLogResult: (r) => r.alerted > 0,
  });

  // Task reminder - sends task reminders during morning hours
  jobScheduler.register({
    name: 'task-reminder',
    description: 'Task reminder',
    interval: { value: 1, unit: 'hours' },
    runner: runTaskReminderJob,
    businessHours: { startHour: 8, endHour: 11, skipWeekends: true },
    shouldLogResult: (r) => r.remindersSent > 0,
  });

  // Engagement scoring job removed — old scoring replaced by person_relationships/person_events

  // Persona inference - infers personas from signals for unclassified orgs
  jobScheduler.register({
    name: 'persona-inference',
    description: 'Persona inference',
    interval: { value: 6, unit: 'hours' },
    initialDelay: { value: 5, unit: 'minutes' },
    runner: runPersonaInferenceJob,
    options: { limit: 50 },
    shouldLogResult: (r) => r.inferred > 0,
  });

  // Journey stage computation - recomputes journey stages
  jobScheduler.register({
    name: 'journey-computation',
    description: 'Journey stage computation',
    interval: { value: 2, unit: 'hours' },
    initialDelay: { value: 4, unit: 'minutes' },
    runner: runJourneyComputationJob,
    options: { limit: 100 },
    shouldLogResult: (r) => r.transitions > 0,
  });

  // Knowledge staleness - detects stale org knowledge
  jobScheduler.register({
    name: 'knowledge-staleness',
    description: 'Knowledge staleness check',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 10, unit: 'minutes' },
    runner: runKnowledgeStalenessJob,
    options: { limit: 200 },
    shouldLogResult: (r) => r.staleEntries > 0,
  });

  // Addie docs index refresh - re-walks protocol docs, website pages, and DB-backed content
  jobScheduler.register({
    name: 'addie-docs-index-refresh',
    description: 'Addie docs index refresh',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 12, unit: 'minutes' },
    runner: runDocsIndexRefreshJob,
    shouldLogResult: (r) => r.docsIndexed === 0,
  });

  // Prospect triage - assesses unmapped Slack domains and creates prospects
  jobScheduler.register({
    name: 'prospect-triage',
    description: 'Prospect triage for unmapped domains',
    interval: { value: 4, unit: 'hours' },
    initialDelay: { value: 15, unit: 'minutes' },
    runner: processUntriagedDomains,
    options: { limit: 20 },
    businessHours: { startHour: 9, endHour: 18, skipWeekends: true },
    shouldLogResult: (r) => r.created > 0,
  });

  // Prospect escalation - auto-assigns unclaimed prospects to Addie after 48h
  jobScheduler.register({
    name: 'prospect-escalation',
    description: 'Escalate unclaimed prospects to Addie',
    interval: { value: 6, unit: 'hours' },
    initialDelay: { value: 20, unit: 'minutes' },
    runner: escalateUnclaimedProspects,
    businessHours: { startHour: 9, endHour: 18, skipWeekends: true },
    shouldLogResult: (r) => r.escalated > 0,
  });

  // Weekly digest - generates and sends Tuesday digest after Editorial approval
  jobScheduler.register({
    name: 'weekly-digest',
    description: 'Weekly digest',
    interval: { value: 1, unit: 'hours' },
    initialDelay: { value: 6, unit: 'minutes' },
    runner: runWeeklyDigestJob,
    failureThreshold: 1,
    shouldLogResult: (r) => r.generated || r.sent > 0,
  });

  // WG digest - biweekly per-group email to working group members
  jobScheduler.register({
    name: 'wg-digest',
    description: 'Biweekly working group digest emails',
    interval: { value: 1, unit: 'hours' },
    initialDelay: { value: 9, unit: 'minutes' },
    runner: runWgDigestJob,
    failureThreshold: 1,
    shouldLogResult: (r) => r.groupsChecked > 0,
  });

  // WG digest prep - Monday nudge to leaders about content gaps before Wednesday digest
  jobScheduler.register({
    name: 'wg-digest-prep',
    description: 'Prep emails to WG leaders before biweekly digest',
    interval: { value: 1, unit: 'hours' },
    initialDelay: { value: 10, unit: 'minutes' },
    runner: runWgDigestPrepJob,
    failureThreshold: 1,
    shouldLogResult: (r) => r.emailsSent > 0,
  });

  // WG slack-context - distill public WG channel discussion into
  // .agents/wg/slack-context.md via PR (the Secretariat's Slack input).
  // No business-hours gate: the community is global and the output is a
  // PR that waits for review, not a human notification. Hourly interval,
  // not 24h, because setInterval anchors tick time to boot time; the job
  // dedups itself to one refresh per UTC day via the Generated date in
  // the file, so the daily digest lands on the first tick after 00:00
  // UTC.
  jobScheduler.register({
    name: 'wg-slack-context',
    description: 'Distill WG Slack discussion into .agents/wg/slack-context.md via PR',
    interval: { value: 1, unit: 'hours' },
    initialDelay: { value: 14, unit: 'minutes' },
    runner: runWgSlackContextJob,
    failureThreshold: 1,
    shouldLogResult: (r) => !!r.prUrl || r.skipped === 'pr-failed',
  });

  // Secretariat executor - carries out human-approved actions from the
  // Secretariat console. No businessHours gate: approvals should execute
  // promptly regardless of when the admin clicked Approve. Never approves
  // or auto-generates actions itself — see secretariat-executor.ts's hard
  // safety rules.
  jobScheduler.register({
    name: 'secretariat-executor',
    description: 'Execute human-approved Secretariat actions',
    interval: { value: 2, unit: 'minutes' },
    initialDelay: { value: 1, unit: 'minutes' },
    runner: runSecretariatExecutorJob,
    options: { limit: 10 },
    shouldLogResult: (r) => r.executed > 0 || r.failed > 0,
  });

  // Secretariat PR shepherd - proposes IPR-signature nudges for stale
  // open PRs. Only proposes; a human approves in the Secretariat console
  // before anything posts.
  jobScheduler.register({
    name: 'secretariat-pr-shepherd',
    description: 'Propose IPR-signature nudges for stale open PRs',
    interval: { value: 1, unit: 'hours' },
    initialDelay: { value: 16, unit: 'minutes' },
    runner: runSecretariatPrShepherdJob,
    shouldLogResult: (r) => r.proposed > 0,
  });

  // Credential digest - weekly summary of certification awards to Slack
  jobScheduler.register({
    name: 'credential-digest',
    description: 'Weekly credential award digest',
    interval: { value: 168, unit: 'hours' },
    initialDelay: { value: 8, unit: 'minutes' },
    runner: runCredentialDigestJob,
    failureThreshold: 1,
    businessHours: { startHour: 9, endHour: 11, skipWeekends: true },
    shouldLogResult: (r) => r.posted || r.awardsFound > 0,
  });

  // Certification recovery - repairs passed attempts that missed module or
  // credential reconciliation, resumes Certifier issuance that stopped
  // part-way (unsettled drafts, missing badges), and escalates only when
  // automatic repair fails.
  jobScheduler.register({
    name: 'certification-recovery',
    description: 'Certification completion and badge issuance recovery',
    interval: { value: 6, unit: 'hours' },
    initialDelay: { value: 18, unit: 'minutes' },
    runner: runCertificationRecoveryJob,
    options: { limit: 25, issuanceLimit: 25 },
    shouldLogResult: (r) =>
      r.repaired > 0 ||
      r.escalated > 0 ||
      r.skipped_no_channel > 0 ||
      r.errors > 0 ||
      r.issuance_repaired > 0 ||
      r.issuance_badge_pending > 0,
  });

  // Brand logo pending-review digest - daily reminder when items are stuck
  // in moderation. The pending queue is otherwise invisible (admins won't
  // poll list_pending_brand_logos), and members hit dead-letter UX while
  // their logo waits.
  jobScheduler.register({
    name: 'brand-logo-digest',
    description: 'Daily digest of brand logos pending review',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 25, unit: 'minutes' },
    runner: runBrandLogoDigestJob,
    businessHours: { startHour: 9, endHour: 10 },
    shouldLogResult: (r) => r.posted || r.staleCount > 0,
  });

  // Classify which background each stored logo is drawn for (light-bg /
  // dark-bg). The only classifier: uploads insert unclassified rows and this
  // picks them up within a minute. Registry reads expose it on
  // brand_manifest.logos[].background.
  jobScheduler.register({
    name: 'brand-logo-background-backfill',
    description: 'Classify stored brand logos as light-bg or dark-bg',
    interval: { value: 1, unit: 'minutes' },
    initialDelay: { value: 3, unit: 'minutes' },
    executionTimeoutMs: 50_000,
    passExecutionContext: true,
    runner: (options: { limit?: number }, context) =>
      runBrandLogoBackgroundBackfillJob(options, context.signal),
    options: { limit: 250 },
    shouldLogResult: (r) => r.scanned > 0 || r.released > 0,
    statusResult: (r) => r,
  });

  // Registry submissions the automated review left for a human. Since
  // #8337 an outage leaves records pending rather than publishing them,
  // so the backlog needs a signal of its own (adcp#8338).
  jobScheduler.register({
    name: 'registry-review-digest',
    description: 'Daily backlog signal for registry submissions pending moderator review',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 29, unit: 'minutes' },
    runner: runRegistryReviewDigestJob,
    businessHours: { startHour: 9, endHour: 10 },
    shouldLogResult: (r) => r.posted || r.total > 0,
  });

  jobScheduler.register({
    name: 'community-mirror-digest',
    description: 'Daily digest of community mirror proposals pending review',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 27, unit: 'minutes' },
    runner: runCommunityMirrorDigestJob,
    businessHours: { startHour: 9, endHour: 10 },
    shouldLogResult: (r) => r.posted || r.staleCount > 0,
  });

  // Social post ideas - generates social copy for members to share
  jobScheduler.register({
    name: 'social-post-ideas',
    description: 'Social post ideas for member amplification',
    interval: { value: 1, unit: 'hours' },
    initialDelay: { value: 7, unit: 'minutes' },
    runner: runSocialPostIdeasJob,
    shouldLogResult: (r) => r.posted || r.skipped,
  });

  // Conversation insights - weekly analysis of Addie conversations
  jobScheduler.register({
    name: 'conversation-insights',
    description: 'Weekly conversation insights analysis',
    interval: { value: 1, unit: 'hours' },
    initialDelay: { value: 8, unit: 'minutes' },
    runner: runConversationInsightsJob,
    shouldLogResult: (r) => r.generated || r.posted,
  });

  jobScheduler.register({
    name: 'slack-auto-link',
    description: 'Reconcile unmapped Slack users to website accounts by email',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 2, unit: 'minutes' },
    runner: autoLinkUnmappedSlackUsers,
    shouldLogResult: (r) => r.linked > 0 || r.pending_org_prospects_set > 0 || r.errors > 0,
  });

  jobScheduler.register({
    name: 'domain-member-backfill',
    description: 'Add verified-domain Slack users as org members if not already added',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 5, unit: 'minutes' },
    runner: autoAddVerifiedDomainUsersAsMembers,
    shouldLogResult: (r) => r.added > 0 || r.errors > 0,
  });

  // GEO prompt monitor - checks LLM visibility for AdCP mentions
  jobScheduler.register({
    name: 'geo-monitor',
    description: 'GEO prompt monitor',
    interval: { value: 168, unit: 'hours' },
    initialDelay: { value: 15, unit: 'minutes' },
    runner: runGeoMonitorJob,
    shouldLogResult: (r) => r.promptsChecked > 0,
  });

  // GEO visibility snapshot - saves daily per-model metrics from LLM Pulse
  jobScheduler.register({
    name: 'geo-snapshot',
    description: 'GEO visibility daily snapshot',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 10, unit: 'minutes' },
    runner: runGeoSnapshotJob,
    shouldLogResult: (r) => r.modelsSnapped > 0,
  });

  // GEO content planner - generates content briefs from monitoring gaps
  jobScheduler.register({
    name: 'geo-content-planner',
    description: 'GEO content planner',
    interval: { value: 168, unit: 'hours' },
    initialDelay: { value: 30, unit: 'minutes' },
    runner: runGeoContentPlannerJob,
    options: { limit: 10 },
    shouldLogResult: (r) => r.briefsCreated > 0,
  });

  // Compliance heartbeat - runs comply() against registered agents
  jobScheduler.register({
    name: 'compliance-heartbeat',
    description: 'Agent compliance heartbeat',
    interval: { value: 5, unit: 'minutes' },
    initialDelay: { value: 10, unit: 'minutes' },
    // Six agents run in at most three two-agent waves. Each wave may consume
    // a 30-minute extended budget, five-minute overrun, and discovery time.
    executionTimeoutMs: 2 * 60 * 60 * 1000,
    passExecutionContext: true,
    runner: (options, context) => runComplianceHeartbeatJob(options, context.signal),
    options: { limit: 6, includeOperationalDiagnostics: true },
    shouldLogResult: (r) => r.checked > 0,
    statusResult: (r) => ({
      checked: r.checked,
      passed: r.passed,
      failed: r.failed,
      skipped: r.skipped,
      ...r.diagnostics,
    }),
    validateResult: assertComplianceHeartbeatOperationalProgress,
  });

  jobScheduler.register({
    name: 'verification-profile-projection',
    description: 'Exact grading badge and token projection retry',
    interval: { value: 1, unit: 'minutes' },
    initialDelay: { value: 10, unit: 'seconds' },
    runner: runVerificationProfileProjectionJob,
    options: { limit: 20 },
    shouldLogResult: (r) => r.claimed > 0,
  });

  // Outbound request log cleanup - retain 30 days
  jobScheduler.register({
    name: 'outbound-log-cleanup',
    description: 'Clean up old outbound request logs',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 60, unit: 'minutes' },
    runner: async () => {
      const { cleanupOldRequests } = await import('../../db/outbound-log-db.js');
      const deleted = await cleanupOldRequests(30);
      return { deleted };
    },
    shouldLogResult: (r: { deleted: number }) => r.deleted > 0,
  });

  jobScheduler.register({
    name: 'account-link-correlation-cleanup',
    description: 'Clean up expired account-link origin correlations',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 65, unit: 'minutes' },
    runner: async () => {
      const { cleanupAccountLinkCorrelations } = await import('../../db/addie-account-link-correlation-db.js');
      const deleted = await cleanupAccountLinkCorrelations(24);
      return { deleted };
    },
    shouldLogResult: (r: { deleted: number }) => r.deleted > 0,
  });

  // Shadow evaluator - generates what Addie would have said and compares with human answers
  jobScheduler.register({
    name: 'shadow-evaluator',
    description: 'Shadow response evaluation for suppressed high-confidence threads',
    interval: { value: 10, unit: 'minutes' },
    initialDelay: { value: 12, unit: 'minutes' },
    runner: runShadowEvaluatorJob,
    options: { limit: 5 },
    shouldLogResult: (r) => r.evaluated > 0 || r.knowledge_gaps > 0 || r.shape_regressions > 0,
  });

  // Corrected capture - captures threads where Addie posted and a human
  // posted a substantive correction afterward. Distinct from shadow-evaluator
  // (which only fires on suppression). Catches the "essay shape, human TLDR"
  // pattern that the suppression flow can't see.
  jobScheduler.register({
    name: 'shadow-corrected-capture',
    description: 'Capture threads where Addie posted and a human corrected afterward',
    interval: { value: 30, unit: 'minutes' },
    initialDelay: { value: 18, unit: 'minutes' },
    runner: runAddieCorrectedCaptureJob,
    options: { limit: 20 },
    shouldLogResult: (r) =>
      r.evaluated > 0 || r.knowledge_gaps > 0 || r.shape_regressions > 0,
  });

  // Knowledge gap closer - creates GitHub issues for doc updates from shadow eval gaps
  jobScheduler.register({
    name: 'knowledge-gap-closer',
    description: 'Create doc update issues from knowledge gaps',
    interval: { value: 1, unit: 'hours' },
    initialDelay: { value: 20, unit: 'minutes' },
    runner: runKnowledgeGapCloserJob,
    options: { limit: 3 },
    businessHours: { startHour: 9, endHour: 18 },
    shouldLogResult: (r) => r.issues_created > 0 || r.gaps_reviewed > 0,
  });

  // Event reminder - sends notifications ~24h before events start
  // For users with accounts: in-app notification + Slack DM
  // For email-only registrations (e.g. Luma sync): Slack DM if we can match the email
  jobScheduler.register({
    name: 'event-reminder',
    description: 'Send reminder notifications for upcoming events',
    interval: { value: 60, unit: 'minutes' },
    initialDelay: { value: 3, unit: 'minutes' },
    failureThreshold: 1,
    runner: async () => {
      const from = new Date(Date.now() + 23 * 60 * 60 * 1000);
      const to = new Date(Date.now() + 25 * 60 * 60 * 1000);
      const events = await eventsDb.getEventsStartingBetween(from, to);
      let remindersSent = 0;

      const notificationDb = new NotificationDatabase();
      const slackDb = new SlackDatabase();
      const baseUrl = process.env.BASE_URL || 'https://agenticadvertising.org';

      for (const event of events) {
        const registrations = await eventsDb.getEventRegistrations(event.id);
        for (const reg of registrations) {
          if (reg.registration_status !== 'registered') continue;

          try {
            if (reg.workos_user_id) {
              // Account user: in-app + Slack DM via notifyUser
              const alreadySent = await notificationDb.exists(reg.workos_user_id, 'event_reminder', event.id);
              if (alreadySent) continue;

              await notifyUser({
                recipientUserId: reg.workos_user_id,
                type: 'event_reminder',
                referenceId: event.id,
                referenceType: 'event',
                title: `Reminder: ${event.title} is tomorrow`,
                url: `/events/${event.slug}`,
              });
              remindersSent++;
            } else if (reg.email) {
              // Email-only registration (Luma sync): try Slack DM by email
              const slackUser = await slackDb.findByEmail(reg.email);
              if (!slackUser?.slack_user_id) continue;

              // Dedup using the slack user's workos_user_id if linked
              const dedupUserId = slackUser.workos_user_id || `slack:${slackUser.slack_user_id}`;
              const alreadySent = await notificationDb.exists(dedupUserId, 'event_reminder', event.id);
              if (alreadySent) continue;

              const eventUrl = `${baseUrl}/events/${event.slug}`;
              await sendDirectMessage(slackUser.slack_user_id, {
                text: `Reminder: ${event.title} is tomorrow\n<${eventUrl}|View event>`,
              });

              // Record notification for dedup on subsequent runs
              await notificationDb.createNotification({
                recipientUserId: dedupUserId,
                type: 'event_reminder',
                referenceId: event.id,
                referenceType: 'event',
                title: `Reminder: ${event.title} is tomorrow`,
                url: `/events/${event.slug}`,
              });
              remindersSent++;
            }
          } catch (err) {
            logger.error({ err }, 'Failed to send event reminder');
          }
        }
      }
      return { eventsChecked: events.length, remindersSent };
    },
    shouldLogResult: (r) => r.remindersSent > 0,
  });

  // Event recap nudge - reminds admins to add recaps and attendee lists after events
  jobScheduler.register({
    name: 'event-recap-nudge',
    description: 'Remind admins to add recaps for completed events',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 15, unit: 'minutes' },
    runner: runEventRecapNudgeJob,
    businessHours: { startHour: 9, endHour: 10 },
    shouldLogResult: (r) => r.nudgesSent > 0,
  });

  // Meeting prep nudge - DMs WG chairs before meetings to explore spec questions from the agenda
  jobScheduler.register({
    name: 'meeting-prep-nudge',
    description: 'Pre-meeting spec exploration nudge to WG chairs',
    interval: { value: 4, unit: 'hours' },
    initialDelay: { value: 12, unit: 'minutes' },
    runner: runMeetingPrepNudgeJob,
    businessHours: { startHour: 9, endHour: 17, skipWeekends: true },
    shouldLogResult: (r) => r.nudgesSent > 0,
  });

  // Profile completion nudge - DMs new paying members on days 3/7/14/30 until their
  // profile and brand.json are ready for a public announcement.
  jobScheduler.register({
    name: 'profile-completion-nudge',
    description: 'Nudge new paying members to publish their profile and brand.json',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 18, unit: 'minutes' },
    runner: runProfileCompletionNudgeJob,
    businessHours: { startHour: 10, endHour: 11, skipWeekends: true },
    shouldLogResult: (r) => r.nudgesSent > 0,
  });

  // Announcement trigger - drafts welcome posts for newly announce-ready members
  // and posts them to the editorial review channel for HITL approval.
  jobScheduler.register({
    name: 'announcement-trigger',
    description: 'Draft new-member announcements for editorial review',
    interval: { value: 1, unit: 'hours' },
    initialDelay: { value: 4, unit: 'minutes' },
    runner: runAnnouncementTriggerJob,
    businessHours: { startHour: 9, endHour: 17, skipWeekends: true },
    shouldLogResult: (r) => r.drafted > 0 || r.failed > 0,
  });

  // Announcement LI reminder - threaded nudge on the original review
  // card when Slack is posted but LinkedIn is still pending >7 days
  // later. Rate-limited: at most one reminder per org per week, max
  // three over the draft's lifetime.
  jobScheduler.register({
    name: 'announcement-li-reminder',
    description: 'Nudge editorial on LinkedIn posts that are stuck >7 days',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 22, unit: 'minutes' },
    runner: runAnnouncementReminderJob,
    businessHours: { startHour: 10, endHour: 11, skipWeekends: true },
    shouldLogResult: (r) => r.reminded > 0 || r.failed > 0,
  });

  // Weekly spec insight post - Addie posts a thought-provoking spec question to Slack
  jobScheduler.register({
    name: 'spec-insight-post',
    description: 'Weekly spec insight discussion post',
    interval: { value: 1, unit: 'hours' },
    initialDelay: { value: 14, unit: 'minutes' },
    runner: runSpecInsightPostJob,
    businessHours: { startHour: 9, endHour: 12, skipWeekends: true },
    shouldLogResult: (r) => r.posted,
  });

  // Auto-complete events that have ended
  jobScheduler.register({
    name: 'event-auto-complete',
    description: 'Move published events to completed after they end',
    interval: { value: 60, unit: 'minutes' },
    initialDelay: { value: 5, unit: 'minutes' },
    failureThreshold: 1,
    runner: async () => {
      const completedEvents = await eventsDb.autoCompleteExpiredEvents();
      if (completedEvents.length > 0) {
        logger.info({ completed: completedEvents.length, events: completedEvents.map(e => e.title) }, 'Auto-completed past events');
      }
      return { completed: completedEvents.length };
    },
    shouldLogResult: (r) => r.completed > 0,
  });

  // Post-event follow-up — thank attendees and notify when recap is available
  jobScheduler.register({
    name: 'event-follow-up',
    description: 'Send post-event thank-you to attendees 24h after event ends',
    interval: { value: 60, unit: 'minutes' },
    initialDelay: { value: 10, unit: 'minutes' },
    failureThreshold: 1,
    runner: async () => {
      // Find events that ended 23-25h ago (same window pattern as reminder)
      const from = new Date(Date.now() - 25 * 60 * 60 * 1000);
      const to = new Date(Date.now() - 23 * 60 * 60 * 1000);
      const result = await query<{ id: string; title: string; slug: string; end_time: string; recap_html: string | null }>(
        `SELECT id, title, slug, end_time, recap_html FROM events
         WHERE status IN ('published', 'completed')
           AND end_time >= $1 AND end_time <= $2`,
        [from.toISOString(), to.toISOString()]
      );

      let followUpsSent = 0;
      const notificationDb = new NotificationDatabase();
      const slackDb = new SlackDatabase();
      const baseUrl = process.env.BASE_URL || 'https://agenticadvertising.org';

      for (const event of result.rows) {
        const message = event.recap_html
          ? `The recap for ${event.title} is live!`
          : `${event.title} has wrapped up — a recap will be posted soon.`;
        const registrations = await eventsDb.getEventRegistrations(event.id);
        for (const reg of registrations) {
          if (reg.registration_status !== 'registered') continue;
          try {
            if (reg.workos_user_id) {
              const alreadySent = await notificationDb.exists(reg.workos_user_id, 'event_follow_up', event.id);
              if (alreadySent) continue;
              await notifyUser({
                recipientUserId: reg.workos_user_id,
                type: 'event_follow_up',
                referenceId: event.id,
                referenceType: 'event',
                title: message,
                url: `/events/${event.slug}`,
              });
              followUpsSent++;
            } else if (reg.email) {
              const slackUser = await slackDb.findByEmail(reg.email);
              if (!slackUser?.slack_user_id) continue;
              const dedupUserId = slackUser.workos_user_id || `slack:${slackUser.slack_user_id}`;
              const alreadySent = await notificationDb.exists(dedupUserId, 'event_follow_up', event.id);
              if (alreadySent) continue;
              await sendDirectMessage(slackUser.slack_user_id, {
                text: `${message}\n<${baseUrl}/events/${event.slug}|View event>`,
              });
              await notificationDb.createNotification({
                recipientUserId: dedupUserId,
                type: 'event_follow_up',
                referenceId: event.id,
                referenceType: 'event',
                title: message,
                url: `/events/${event.slug}`,
              });
              followUpsSent++;
            }
          } catch (err) {
            logger.error({ err }, 'Failed to send event follow-up');
          }
        }
      }
      return { eventsChecked: result.rows.length, followUpsSent };
    },
    shouldLogResult: (r) => r.followUpsSent > 0,
  });

  // Brand registry sweep - researches unmapped org domains to maintain 100% coverage
  jobScheduler.register({
    name: 'brand-registry-sweep',
    description: 'Brand registry sweep for unmapped accounts',
    interval: { value: 12, unit: 'hours' },
    initialDelay: { value: 20, unit: 'minutes' },
    runner: async (options: { limit?: number }) => {
      const limit = options?.limit || 15;
      const unmapped = await query<{
        workos_organization_id: string;
        name: string;
        email_domain: string;
      }>(
        `SELECT o.workos_organization_id, o.name, o.email_domain
         FROM organizations o
         WHERE o.is_personal = false
           AND o.email_domain IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM brands db
             WHERE db.domain = o.email_domain
           )
           AND NOT EXISTS (
             SELECT 1 FROM brand_domain_aliases bda
             WHERE bda.alias_domain = o.email_domain
           )
         ORDER BY o.subscription_status = 'active' DESC,
                  o.last_activity_at DESC NULLS LAST
         LIMIT $1`,
        [limit]
      );

      let researched = 0;
      let stubbed = 0;
      let failed = 0;

      for (const org of unmapped.rows) {
        try {
          const result = await researchDomain(org.email_domain, {
            org_id: org.workos_organization_id,
          });
          const wasStubbed = result.actions.some(a => a.source === 'stub');
          const wasFetched = result.actions.some(a => a.action === 'fetched');
          if (wasFetched) researched++;
          else if (wasStubbed) stubbed++;
        } catch (err) {
          logger.warn({ err, domain: org.email_domain }, 'Brand registry sweep: research failed');
          failed++;
        }
        // Rate limit between calls
        await new Promise(resolve => setTimeout(resolve, 2000));
      }

      return { total: unmapped.rows.length, researched, stubbed, failed };
    },
    options: { limit: 15 },
    shouldLogResult: (r) => r.total > 0,
  });

  // Network consistency reporter - compares brand.json declarations against crawl results
  jobScheduler.register({
    name: 'network-consistency-reporter',
    description: 'Network consistency reporter',
    interval: { value: 6, unit: 'hours' },
    initialDelay: { value: 15, unit: 'minutes' },
    runner: async (options: { limit?: number }) => generateNetworkConsistencyReports(options),
    options: { limit: 50 },
    shouldLogResult: (r) => r.generated > 0 || r.alerts_fired > 0,
  });

  // Escalation triage - scans open escalations and writes suggested resolutions
  // for admin review. Never resolves directly; an admin accept/reject is required.
  jobScheduler.register({
    name: 'escalation-triage',
    description: 'Escalation triage suggestions',
    interval: { value: 24, unit: 'hours' },
    initialDelay: { value: 25, unit: 'minutes' },
    runner: runEscalationTriageJob,
    options: { minAgeDays: 7, limit: 25, staleOpsDays: 21 },
    shouldLogResult: (r) => r.suggested > 0 || r.errors > 0,
  });

  // Escalation SLA enforcement - re-surfaces overdue active support requests
  // to staff (on first SLA breach, then weekly; daily for unacknowledged
  // urgent/high) and posts at most four paced "still open" notes to the
  // requester. The hourly tick only checks; the cadence lives in the job.
  jobScheduler.register({
    name: 'escalation-sla',
    description: 'Escalation SLA enforcement',
    interval: { value: 60, unit: 'minutes' },
    initialDelay: { value: 20, unit: 'minutes' },
    runner: runEscalationSlaJob,
    options: { limit: 500 },
    shouldLogResult: (r) =>
      r.admin_alerted > 0 ||
      r.requester_updated > 0 ||
      r.skipped_no_channel > 0 ||
      r.errors > 0,
  });

  // Integrity invariants - scheduled run of the framework that previously
  // only existed at GET /api/admin/integrity/check. Without this, classes
  // of drift like "org references a non-existent Stripe customer" only
  // surface when a user happens to load the affected page. The job posts
  // one Slack alert per run when critical violations are found; the
  // error-notifier's 5-minute per-source throttle prevents spam.
  jobScheduler.register({
    name: 'integrity-invariants',
    description: 'Integrity invariants framework run',
    interval: { value: 6, unit: 'hours' },
    initialDelay: { value: 30, unit: 'minutes' },
    runner: runIntegrityInvariantsJob,
    shouldLogResult: (r) => r.totalViolations > 0 || !r.ran,
  });
}

/**
 * Job names for conditional startup (e.g., Moltbook jobs only if API key is set)
 */
export const JOB_NAMES = {
  ORGANIZATION_ONBOARDING_RECONCILIATION: 'organization-onboarding-reconciliation',
  DOCUMENT_INDEXER: 'document-indexer',
  SUMMARY_GENERATOR: 'summary-generator',
  RELATIONSHIP_ORCHESTRATOR: 'relationship-orchestrator',
  ACCOUNT_ENRICHMENT: 'account-enrichment',
  CONTENT_CURATOR: 'content-curator',
  FEED_FETCHER: 'feed-fetcher',
  ALERT_PROCESSOR: 'alert-processor',
  TASK_REMINDER: 'task-reminder',
  PERSONA_INFERENCE: 'persona-inference',
  JOURNEY_COMPUTATION: 'journey-computation',
  KNOWLEDGE_STALENESS: 'knowledge-staleness',
  ADDIE_DOCS_INDEX_REFRESH: 'addie-docs-index-refresh',
  PROSPECT_TRIAGE: 'prospect-triage',
  PROSPECT_ESCALATION: 'prospect-escalation',
  WEEKLY_DIGEST: 'weekly-digest',
  WG_DIGEST: 'wg-digest',
  WG_DIGEST_PREP: 'wg-digest-prep',
  WG_SLACK_CONTEXT: 'wg-slack-context',
  CREDENTIAL_DIGEST: 'credential-digest',
  CERTIFICATION_RECOVERY: 'certification-recovery',
  BRAND_LOGO_DIGEST: 'brand-logo-digest',
  BRAND_LOGO_BACKGROUND_BACKFILL: 'brand-logo-background-backfill',
  COMMUNITY_MIRROR_DIGEST: 'community-mirror-digest',
  SOCIAL_POST_IDEAS: 'social-post-ideas',
  CONVERSATION_INSIGHTS: 'conversation-insights',
  SLACK_AUTO_LINK: 'slack-auto-link',
  DOMAIN_MEMBER_BACKFILL: 'domain-member-backfill',
  COMPLIANCE_HEARTBEAT: 'compliance-heartbeat',
  VERIFICATION_PROFILE_PROJECTION: 'verification-profile-projection',
  EVENT_REMINDER: 'event-reminder',
  EVENT_RECAP_NUDGE: 'event-recap-nudge',
  MEETING_PREP_NUDGE: 'meeting-prep-nudge',
  SPEC_INSIGHT_POST: 'spec-insight-post',
  GEO_MONITOR: 'geo-monitor',
  GEO_SNAPSHOT: 'geo-snapshot',
  GEO_CONTENT_PLANNER: 'geo-content-planner',
  SHADOW_EVALUATOR: 'shadow-evaluator',
  SHADOW_CORRECTED_CAPTURE: 'shadow-corrected-capture',
  KNOWLEDGE_GAP_CLOSER: 'knowledge-gap-closer',
  BRAND_REGISTRY_SWEEP: 'brand-registry-sweep',
  OUTBOUND_LOG_CLEANUP: 'outbound-log-cleanup',
  ACCOUNT_LINK_CORRELATION_CLEANUP: 'account-link-correlation-cleanup',
  NETWORK_CONSISTENCY_REPORTER: 'network-consistency-reporter',
  ESCALATION_TRIAGE: 'escalation-triage',
  ESCALATION_SLA: 'escalation-sla',
  SECRETARIAT_EXECUTOR: 'secretariat-executor',
  SECRETARIAT_PR_SHEPHERD: 'secretariat-pr-shepherd',
} as const;
