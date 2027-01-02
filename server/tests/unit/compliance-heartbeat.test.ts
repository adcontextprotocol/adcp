import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LIBRARY_VERSION } from '@adcp/sdk/version';

const mocks = vi.hoisted(() => ({
  getAgentsDueForCheck: vi.fn(),
  getLastKnownSupportedVersions: vi.fn(),
  getLatestComplianceAttempt: vi.fn(),
  getRecentHeartbeatAttempts: vi.fn(),
  countComplianceRuns: vi.fn(),
  deferComplianceCheckAfterInconclusiveTarget: vi.fn(),
  deferComplianceCheckAfterContention: vi.fn(),
  resolveOwnerAuth: vi.fn(),
  recordComplianceRun: vi.fn(),
  getBadgesForAgent: vi.fn(),
  revokeBadge: vi.fn(),
  getRegistryMetadata: vi.fn(),
  query: vi.fn(),
  comply: vi.fn(),
  complianceResultToDbInput: vi.fn(),
  classifyCapabilityResolutionError: vi.fn(),
  presentCapabilityResolutionError: vi.fn(),
  badgeEligibleVersionsForTargetSelection: vi.fn(),
  recordAdcp3_0OnlyGradeProvenance: vi.fn(),
  selectComplianceTargetForAgentSelection: vi.fn(),
  // compliance-heartbeat.ts calls this once at import, from whichever test
  // imports it first, so it needs a value before any beforeEach sets one.
  hostedComplianceTarget: vi.fn(() => ({ requested: '3.1', version: '3.1.0' })),
  badgeEligibleVersionsForHostedComplianceTarget: vi.fn(),
  agentAdvertisesBadgeEligibleHostedComplianceTarget: vi.fn(),
  deriveVerificationStatus: vi.fn(),
  getStoryboardsForVersion: vi.fn(),
  logOutboundRequest: vi.fn(),
  adaptAuthForSdk: vi.fn(),
  revokeUnsupportedPublicBadges: vi.fn(),
  runBadgeFanOut: vi.fn(),
  expireStaleBadges: vi.fn(),
  recordVerificationProfileShadowAssessment: vi.fn(),
  pruneVerificationProfileShadowAssessments: vi.fn(),
  deriveVerificationProfileShadowAssessment: vi.fn(),
  acquireHeartbeatExecutionFence: vi.fn(),
  releaseExecutionFence: vi.fn(),
  loggerDebug: vi.fn(),
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock('../../src/logger.js', () => ({
  logger: {
    child: () => ({
      debug: mocks.loggerDebug,
      info: mocks.loggerInfo,
      warn: mocks.loggerWarn,
      error: mocks.loggerError,
    }),
  },
}));

vi.mock('../../src/db/compliance-db.js', () => ({
  ComplianceDatabase: class {
    getAgentsDueForCheck = mocks.getAgentsDueForCheck;
    getLastKnownSupportedVersions = mocks.getLastKnownSupportedVersions;
    getLatestComplianceAttempt = mocks.getLatestComplianceAttempt;
    getRecentHeartbeatAttempts = mocks.getRecentHeartbeatAttempts;
    countComplianceRuns = mocks.countComplianceRuns;
    deferComplianceCheckAfterInconclusiveTarget = mocks.deferComplianceCheckAfterInconclusiveTarget;
    deferComplianceCheckAfterContention = mocks.deferComplianceCheckAfterContention;
    resolveOwnerAuth = mocks.resolveOwnerAuth;
    recordComplianceRun = mocks.recordComplianceRun;
    getBadgesForAgent = mocks.getBadgesForAgent;
    revokeBadge = mocks.revokeBadge;
    getRegistryMetadata = mocks.getRegistryMetadata;
  },
}));

vi.mock('../../src/db/client.js', () => ({
  query: mocks.query,
}));

vi.mock('../../src/db/compliance-refresh-requests-db.js', () => ({
  COMPLIANCE_HEARTBEAT_GLOBAL_RUNNING_LIMIT: 2,
  ComplianceRefreshRequestsDatabase: class {
    acquireHeartbeatExecutionFence = mocks.acquireHeartbeatExecutionFence;
  },
}));

vi.mock('../../src/addie/services/compliance-testing.js', () => ({
  HOSTED_TARGET_DISCOVERY_TIMEOUT_MS: 30_000,
  comply: mocks.comply,
  complianceResultToDbInput: mocks.complianceResultToDbInput,
  classifyCapabilityResolutionError: mocks.classifyCapabilityResolutionError,
  presentCapabilityResolutionError: mocks.presentCapabilityResolutionError,
  badgeEligibleVersionsForTargetSelection: mocks.badgeEligibleVersionsForTargetSelection,
  deriveVerificationStatus: mocks.deriveVerificationStatus,
  hasTrustworthyComplianceTarget: (selection: { source?: string }) => selection.source !== 'default',
  recordAdcp3_0OnlyGradeProvenance: mocks.recordAdcp3_0OnlyGradeProvenance,
  selectedComplianceTargetMatchesObservedProfile: (
    selection: { source?: string; target?: { requested?: string }; adcp3_0Only?: true },
    profile?: { adcp_supported_versions?: string[]; adcp_major_versions?: number[] },
  ) => !['stored', 'live'].includes(selection.source ?? '')
    || (Boolean(selection.adcp3_0Only)
      && !profile?.adcp_supported_versions?.length
      && Boolean(profile?.adcp_major_versions?.includes(3)))
    || Boolean(profile?.adcp_supported_versions?.includes(selection.target?.requested ?? '')),
  selectComplianceTargetForAgentSelection: mocks.selectComplianceTargetForAgentSelection,
}));

vi.mock('../../src/services/hosted-compliance-version.js', () => ({
  hostedComplianceTarget: mocks.hostedComplianceTarget,
  badgeEligibleVersionsForHostedComplianceTarget: mocks.badgeEligibleVersionsForHostedComplianceTarget,
  agentAdvertisesBadgeEligibleHostedComplianceTarget: mocks.agentAdvertisesBadgeEligibleHostedComplianceTarget,
  // Profile assessment runs for real here; keep its eligibility on the two mocks above.
  badgeEligibleVersionsForGradedTarget: (target: unknown, supportedVersions?: readonly string[]) => {
    const versions = mocks.badgeEligibleVersionsForHostedComplianceTarget(target) as string[];
    return versions.length && mocks.agentAdvertisesBadgeEligibleHostedComplianceTarget(supportedVersions, target)
      ? versions
      : [];
  },
  HOSTED_FULL_COMPLIANCE_TIMEOUT_MS: 600_000,
  HOSTED_EXTENDED_COMPLIANCE_TIMEOUT_MS: 1_800_000,
  HOSTED_COMPLIANCE_OVERRUN_MS: 300_000,
  HOSTED_COMPLIANCE_PREFERRED_LINES: ['3.3', '3.2', '3.1'],
}));

vi.mock('../../src/db/outbound-log-db.js', () => ({
  logOutboundRequest: mocks.logOutboundRequest,
}));

vi.mock('../../src/services/sdk-auth-adapter.js', () => ({
  adaptAuthForSdk: mocks.adaptAuthForSdk,
}));

vi.mock('../../src/services/badge-issuance.js', () => ({
  BADGE_DEGRADED_GRACE_HOURS: 48,
  BADGE_LINE_REGRADE_AFTER_DAYS: 21,
  BADGE_LINE_REGRADE_RETRY_HOURS: 72,
  BADGE_NOT_GRADED_DEGRADED_REASON: 'Not graded: the agent refused calls made without signing in. To keep the badge, '
    + 'save a credential for this agent, or allow anonymous calls on sandbox accounts, so a passing check can restore it',
  BADGE_NOT_RENEWED_REASON: 'Badge not renewed in 30 days: run a check with a saved credential to renew it',
  expireStaleBadges: mocks.expireStaleBadges,
  revokeUnsupportedPublicBadges: mocks.revokeUnsupportedPublicBadges,
  runBadgeFanOut: mocks.runBadgeFanOut,
}));

vi.mock('../../src/db/verification-profile-shadow-db.js', () => ({
  recordVerificationProfileShadowAssessment: mocks.recordVerificationProfileShadowAssessment,
  pruneVerificationProfileShadowAssessments: mocks.pruneVerificationProfileShadowAssessments,
}));

vi.mock('../../src/services/verification-profile-shadow.js', () => ({
  VERIFICATION_PROFILE_SHADOW_POLICY_VERSION: 'verification-profiles-v3',
  deriveVerificationProfileShadowAssessment: mocks.deriveVerificationProfileShadowAssessment,
}));

// The real tool-obligation helper runs; only its release catalog is stubbed,
// because the real catalog resolves bundles through the mocked hosted target.
vi.mock('../../src/services/storyboards.js', () => ({
  getStoryboardsForVersion: mocks.getStoryboardsForVersion,
}));

vi.mock('../../src/notifications/compliance.js', () => ({
  notifyComplianceChange: vi.fn(),
  notifyComplianceTimeout: vi.fn(),
  notifyVerificationChange: vi.fn(),
}));

vi.mock('../../src/addie/error-notifier.js', () => ({
  notifySystemError: vi.fn(),
}));

const sqlCalls = (fragment: string) => mocks.query.mock.calls.filter(([sql]) => String(sql).includes(fragment));
const claimCalls = () => sqlCalls('INSERT INTO agent_registry_metadata');
const reconcileCalls = () => sqlCalls('WITH orphaned');
const startMarkerCalls = () => sqlCalls('SET heartbeat_started_at = NOW()');
const releaseCalls = () => sqlCalls('heartbeat_orphan_streak = CASE WHEN heartbeat_started_at IS NOT NULL THEN 0');
const unstartedReleaseCalls = () => sqlCalls('AND heartbeat_started_at IS NULL');

describe('runComplianceHeartbeatJob', () => {
  const target = { requested: '3.1', version: '3.1.0' };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hostedComplianceTarget.mockReturnValue(target);
    mocks.badgeEligibleVersionsForHostedComplianceTarget.mockReturnValue([]);
    mocks.agentAdvertisesBadgeEligibleHostedComplianceTarget.mockReturnValue(false);
    mocks.deriveVerificationStatus.mockReturnValue({ verified: false, roles: [] });
    mocks.getStoryboardsForVersion.mockReturnValue([]);
    mocks.getAgentsDueForCheck.mockResolvedValue([
      { agent_url: 'https://agent.example.com/mcp', lifecycle_stage: 'testing', last_checked_at: null, heartbeat_orphan_streak: 0 },
    ]);
    mocks.query.mockImplementation(async (sql: string, params?: unknown[]) => ({
      rows: sql.includes('INSERT INTO agent_registry_metadata')
        ? ((params?.[0] as string[]) ?? []).map(agent_url => ({ agent_url })) : [],
      rowCount: 0,
    }));
    mocks.resolveOwnerAuth.mockResolvedValue(undefined);
    mocks.getLastKnownSupportedVersions.mockResolvedValue(['3.1']);
    mocks.getLatestComplianceAttempt.mockResolvedValue(null);
    mocks.getRecentHeartbeatAttempts.mockResolvedValue([]);
    mocks.countComplianceRuns.mockResolvedValue(4);
    mocks.adaptAuthForSdk.mockResolvedValue(undefined);
    mocks.selectComplianceTargetForAgentSelection.mockResolvedValue({ target, confirmed: false, source: 'stored' });
    mocks.classifyCapabilityResolutionError.mockReturnValue(null);
    mocks.badgeEligibleVersionsForTargetSelection.mockReturnValue([]);
    mocks.recordAdcp3_0OnlyGradeProvenance.mockReturnValue(false);
    mocks.complianceResultToDbInput.mockReturnValue({
      agent_url: 'https://agent.example.com/mcp',
      lifecycle_stage: 'testing',
      overall_status: 'passing',
      headline: 'All good',
      tracks_json: [],
      storyboard_statuses: [],
      dry_run: true,
    });
    mocks.recordComplianceRun.mockResolvedValue({});
    mocks.getBadgesForAgent.mockResolvedValue([]);
    mocks.getRegistryMetadata.mockResolvedValue(null);
    mocks.recordVerificationProfileShadowAssessment.mockResolvedValue(true);
    mocks.pruneVerificationProfileShadowAssessments.mockResolvedValue(0);
    mocks.revokeUnsupportedPublicBadges.mockResolvedValue({ issued: [], revoked: [], degraded: [], unchanged: [] });
    mocks.expireStaleBadges.mockResolvedValue({ agents: 0, changes: [], failed: 0 });
    mocks.deriveVerificationProfileShadowAssessment.mockReturnValue({
      policy_version: 'verification-profiles-v1',
      current_public_status: 'passing',
      proposed_spec_status: 'passing',
      proposed_sandbox_status: null,
      controller_gap_phase_count: 0,
    });
    mocks.releaseExecutionFence.mockResolvedValue(undefined);
    mocks.acquireHeartbeatExecutionFence.mockResolvedValue({
      isValid: () => true,
      release: mocks.releaseExecutionFence,
    });
  });

  it('stops before selecting agents when the scheduler has aborted the batch', async () => {
    const controller = new AbortController();
    controller.abort(new Error('heartbeat execution timed out'));

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    await expect(runComplianceHeartbeatJob({ limit: 1 }, controller.signal))
      .rejects.toThrow('heartbeat execution timed out');

    expect(mocks.getAgentsDueForCheck).not.toHaveBeenCalled();
    expect(mocks.acquireHeartbeatExecutionFence).not.toHaveBeenCalled();
    expect(mocks.expireStaleBadges).not.toHaveBeenCalled();
  });

  it('sweeps stale badges each batch and tells owners about degrades and revocations', async () => {
    mocks.getAgentsDueForCheck.mockResolvedValueOnce([]);
    mocks.expireStaleBadges.mockResolvedValueOnce({
      agents: 1,
      failed: 0,
      changes: [{
        agentUrl: 'https://stale.example.com/mcp',
        degraded: [{ role: 'media-buy', adcp_version: '3.0' }],
        revoked: [{
          role: 'creative',
          adcp_version: '3.1',
          reason: 'Badge not renewed in 30 days: run a check with a saved credential to renew it',
        }],
      }],
    });

    // Current state still matches what the sweep did.
    mocks.getBadgesForAgent.mockResolvedValueOnce([
      { role: 'media-buy', adcp_version: '3.0', status: 'degraded' },
    ]);

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const { notifyVerificationChange } = await import('../../src/notifications/compliance.js');
    await runComplianceHeartbeatJob({ limit: 1 });

    expect(mocks.getBadgesForAgent).toHaveBeenCalledWith('https://stale.example.com/mcp');
    expect(notifyVerificationChange).toHaveBeenCalledWith({
      agentUrl: 'https://stale.example.com/mcp',
      issued: [],
      revoked: [{
        role: 'creative',
        adcp_version: '3.1',
        reason: 'Badge not renewed in 30 days: run a check with a saved credential to renew it',
      }],
      degraded: [{
        role: 'media-buy',
        adcp_version: '3.0',
        reason: 'Badge not renewed in 30 days: run a check with a saved credential to renew it',
        graceHours: 48,
      }],
    });
  });

  it('sends no stale notice for a badge a run renewed after the sweep changed it', async () => {
    mocks.getAgentsDueForCheck.mockResolvedValueOnce([]);
    mocks.expireStaleBadges.mockResolvedValueOnce({
      agents: 1,
      failed: 0,
      changes: [{
        agentUrl: 'https://stale.example.com/mcp',
        degraded: [{ role: 'media-buy', adcp_version: '3.0' }],
        revoked: [{ role: 'creative', adcp_version: '3.1', reason: 'Badge not renewed in 30 days: run a check with a saved credential to renew it' }],
      }],
    });
    // Both badges are active again: a passing run renewed them.
    mocks.getBadgesForAgent.mockResolvedValueOnce([
      { role: 'media-buy', adcp_version: '3.0', status: 'active' },
      { role: 'creative', adcp_version: '3.1', status: 'active' },
    ]);

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const { notifyVerificationChange } = await import('../../src/notifications/compliance.js');
    await runComplianceHeartbeatJob({ limit: 1 });

    expect(notifyVerificationChange).not.toHaveBeenCalled();
  });

  it('still sweeps stale badges when the batch fails', async () => {
    mocks.getAgentsDueForCheck.mockRejectedValueOnce(new Error('due-agent query failed'));

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    await expect(runComplianceHeartbeatJob({ limit: 1 })).rejects.toThrow('due-agent query failed');

    expect(mocks.expireStaleBadges).toHaveBeenCalledOnce();
  });

  it('does not fail the batch when the stale badge sweep fails', async () => {
    mocks.getAgentsDueForCheck.mockResolvedValueOnce([]);
    mocks.expireStaleBadges.mockRejectedValueOnce(new Error('database unavailable'));

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    await expect(runComplianceHeartbeatJob({ limit: 1 })).resolves.toMatchObject({ checked: 0 });
    expect(mocks.loggerError).toHaveBeenCalledWith(
      expect.objectContaining({ sweepError: expect.any(Error) }),
      'Stale badge sweep failed without affecting the compliance heartbeat',
    );
  });

  it('runs retention cleanup even when no agents are due', async () => {
    mocks.getAgentsDueForCheck.mockResolvedValueOnce([]);

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    await expect(runComplianceHeartbeatJob({ limit: 1 })).resolves.toEqual({
      checked: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.pruneVerificationProfileShadowAssessments).toHaveBeenCalledOnce();
    expect(mocks.expireStaleBadges).toHaveBeenCalledOnce();
    expect(mocks.comply).not.toHaveBeenCalled();
    expect(mocks.query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO agent_registry_metadata')))
      .toHaveLength(0);
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        queue: { eligibleBacklog: 0, selectedCount: 0, batchLimit: 1 },
        inputs: expect.objectContaining({ policyVersion: 'verification-profiles-v3' }),
        outcomes: { checked: 0, passed: 0, failed: 0, skipped: 0 },
        shadow: expect.objectContaining({ candidates: 0, attempted: 0, errors: 0 }),
      }),
      'Compliance heartbeat shadow flush completed after public processing',
    );
  });

  it('returns bounded operational evidence for the scheduled worker', async () => {
    mocks.getAgentsDueForCheck.mockResolvedValueOnce([{
      agent_url: 'https://agent.example.com/mcp',
      lifecycle_stage: 'testing',
      last_checked_at: null,
      eligible_backlog: 35,
    }]);
    mocks.complianceResultToDbInput.mockReturnValueOnce({
      agent_url: 'https://agent.example.com/mcp',
      lifecycle_stage: 'testing',
      overall_status: 'failing',
      headline: 'Incomplete run',
      tracks_json: [],
      storyboard_statuses: [],
      dry_run: false,
      completeness: 'timed_out',
      is_authoritative: false,
    });
    mocks.comply.mockResolvedValueOnce({
      completeness: 'timed_out',
      agent_profile: { adcp_supported_versions: ['3.1'] },
      summary: { headline: 'Incomplete run' },
    });
    mocks.recordComplianceRun.mockResolvedValueOnce({
      run: { id: 'audit-run' },
      statusTransition: null,
      storyboardStatuses: [],
    });

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const result = await runComplianceHeartbeatJob({ limit: 1, includeOperationalDiagnostics: true });

    expect(result).toMatchObject({
      checked: 0,
      skipped: 1,
      diagnostics: {
        eligibleBacklog: 35,
        selectedAgents: ['https://agent.example.com/mcp'],
        runsRecorded: 1,
        requestedComplianceTarget: '3.1',
        complianceBundleVersion: '3.1.0',
        skipReasons: expect.objectContaining({ audit_only: 1 }),
      },
    });
  });

  it('fills the global suite slots and starts the next agent as soon as one finishes', async () => {
    mocks.getAgentsDueForCheck.mockResolvedValueOnce([
      { agent_url: 'https://one.example/mcp', lifecycle_stage: 'testing', last_checked_at: null },
      { agent_url: 'https://two.example/mcp', lifecycle_stage: 'testing', last_checked_at: null },
      { agent_url: 'https://three.example/mcp', lifecycle_stage: 'testing', last_checked_at: null },
      { agent_url: 'https://four.example/mcp', lifecycle_stage: 'testing', last_checked_at: null },
    ]);
    const started = new Set<string>();
    const releases = new Map<string, () => void>();
    mocks.comply.mockImplementation(async (agentUrl: string) => {
      started.add(agentUrl);
      await new Promise<void>(resolve => { releases.set(agentUrl, resolve); });
      return { completeness: 'timed_out', agent_profile: { adcp_supported_versions: ['3.1'] }, summary: { headline: 'Incomplete run' } };
    });
    mocks.complianceResultToDbInput.mockImplementation((_result, agentUrl: string) => ({
      agent_url: agentUrl, lifecycle_stage: 'testing', overall_status: 'failing', tracks_json: [],
      storyboard_statuses: [], dry_run: false, completeness: 'timed_out', is_authoritative: false,
    }));
    mocks.recordComplianceRun.mockResolvedValue({ run: { id: 'audit-run' }, statusTransition: null, storyboardStatuses: [] });

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const running = runComplianceHeartbeatJob({ limit: 4 });
    try {
      await vi.waitFor(() => expect(started.size).toBe(2));
      expect(started.has('https://three.example/mcp')).toBe(false);
      expect(started.has('https://four.example/mcp')).toBe(false);
      releases.get('https://one.example/mcp')?.();
      await vi.waitFor(() => expect(started.size).toBe(3));
      expect(started.has('https://four.example/mcp')).toBe(false);
      releases.get('https://two.example/mcp')?.();
      await vi.waitFor(() => expect(started.size).toBe(4));
    } finally {
      for (const release of releases.values()) release();
    }
    await expect(running).resolves.toEqual({ checked: 0, passed: 0, failed: 0, skipped: 4 });
    expect(mocks.acquireHeartbeatExecutionFence).toHaveBeenCalledTimes(4);
  });

  it('attributes recorded heartbeat evidence to the saved credential organization', async () => {
    mocks.resolveOwnerAuth.mockImplementationOnce(async (_url, _checkpoint, onResolvedOrg) => {
      onResolvedOrg('org_credential_owner');
      return { type: 'bearer', token: 'fixture-token' };
    });
    mocks.complianceResultToDbInput.mockReturnValueOnce({
      agent_url: 'https://agent.example.com/mcp', lifecycle_stage: 'testing', overall_status: 'failing',
      tracks_json: [], storyboard_statuses: [], dry_run: false, completeness: 'timed_out', is_authoritative: false,
    });
    mocks.comply.mockResolvedValueOnce({
      completeness: 'timed_out', agent_profile: { adcp_supported_versions: ['3.1'] }, summary: { headline: 'Incomplete run' },
    });
    mocks.recordComplianceRun.mockResolvedValueOnce({ run: { id: 'audit-run' }, statusTransition: null, storyboardStatuses: [] });

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    await runComplianceHeartbeatJob({ limit: 1 });

    expect(mocks.recordComplianceRun).toHaveBeenCalledWith(
      expect.objectContaining({ triggered_org_id: 'org_credential_owner' }),
    );
  });

  it.each([true, false])('preserves badges, notifications, and public timestamps for a timed-out run (eligible=%s)', async eligible => {
    const partialInput = {
      agent_url: 'https://agent.example.com/mcp', overall_status: 'failing',
      completeness: 'timed_out', is_authoritative: false,
      tracks_json: [], storyboard_statuses: [], replace_storyboard_statuses: true,
    };
    mocks.complianceResultToDbInput.mockReturnValue(partialInput);
    mocks.comply.mockResolvedValue({
      completeness: 'timed_out', overall_status: 'passing', observations: [],
      agent_profile: { specialisms: eligible ? ['signals-audience-activation'] : [], adcp_supported_versions: ['3.1'] },
      summary: { headline: 'Incomplete run' },
    });
    mocks.recordComplianceRun.mockResolvedValue({ run: { id: 'audit-run' }, statusTransition: null, storyboardStatuses: [] });
    mocks.badgeEligibleVersionsForTargetSelection.mockReturnValue(eligible ? ['3.1'] : []);
    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const { notifyComplianceChange, notifyVerificationChange } = await import('../../src/notifications/compliance.js');
    expect(await runComplianceHeartbeatJob({ limit: 1 })).toEqual({ checked: 0, passed: 0, failed: 0, skipped: 1 });
    const healthCall = mocks.loggerInfo.mock.calls.find(
      ([, message]) => message === 'Compliance heartbeat shadow flush completed after public processing',
    );
    expect(healthCall).toBeDefined();
    const healthFields = healthCall?.[0] as {
      outcomes: { skipped: number };
      skipReasons: Record<string, number>;
    };
    expect(healthFields.skipReasons.audit_only).toBe(1);
    expect(Object.values(healthFields.skipReasons).reduce((total, count) => total + count, 0))
      .toBe(healthFields.outcomes.skipped);
    expect(mocks.recordComplianceRun).toHaveBeenCalledWith(expect.objectContaining({ completeness: 'timed_out', is_authoritative: false, dry_run: false }));
    expect(mocks.runBadgeFanOut).not.toHaveBeenCalled();
    expect(mocks.revokeUnsupportedPublicBadges).not.toHaveBeenCalled();
    expect(notifyComplianceChange).not.toHaveBeenCalled();
    expect(notifyVerificationChange).not.toHaveBeenCalled();
    expect(mocks.deferComplianceCheckAfterInconclusiveTarget)
      .toHaveBeenCalledWith('https://agent.example.com/mcp', 'audit_only', { exponentialBackoff: true });
    expect(mocks.query.mock.calls.every(([sql]) => !String(sql).includes('last_checked_at'))).toBe(true);
    expect(claimCalls()[0][0]).toContain('compliance_lock_until');
  });

  describe('an anonymous run the agent refused', () => {
    const notGradedInput = {
      agent_url: 'https://agent.example.com/mcp', lifecycle_stage: 'testing', overall_status: 'failing',
      headline: 'Not graded: the agent refused calls made without signing in.',
      completeness: 'complete', is_authoritative: false, not_graded_reason: 'needs_credentials',
      tracks_json: [], storyboard_statuses: [], replace_storyboard_statuses: true,
    };

    beforeEach(() => {
      mocks.complianceResultToDbInput.mockReturnValue(notGradedInput);
      mocks.comply.mockResolvedValue({
        completeness: 'complete', overall_status: 'failing', observations: [],
        agent_profile: { specialisms: ['sales-guaranteed'], adcp_supported_versions: ['3.1'] },
        summary: { headline: '2 partial, 3 failing' },
      });
      mocks.badgeEligibleVersionsForTargetSelection.mockReturnValue(['3.1']);
    });

    it('is published as not graded, awards no badge, and backs off like an SDK auth_required run', async () => {
      mocks.recordComplianceRun.mockResolvedValue({
        run: { id: 'not-graded-run' }, statusTransition: null, storyboardStatuses: [],
        degradedBadges: [{ role: 'media-buy', adcp_version: '3.1' }, { role: 'media-buy', adcp_version: '3.0' }],
      });
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      const { notifyComplianceChange, notifyVerificationChange } = await import('../../src/notifications/compliance.js');

      expect(await runComplianceHeartbeatJob({ limit: 1 })).toEqual({ checked: 0, passed: 0, failed: 0, skipped: 1 });

      // No credential was resolved, so the conversion is told the run was anonymous.
      expect(mocks.complianceResultToDbInput).toHaveBeenCalledWith(
        expect.anything(), 'https://agent.example.com/mcp', 'testing', 'heartbeat', undefined, { credentialed: false },
      );
      expect(mocks.recordComplianceRun).toHaveBeenCalledWith(expect.objectContaining({
        not_graded_reason: 'needs_credentials', is_authoritative: false, dry_run: false,
      }));
      expect(mocks.runBadgeFanOut).not.toHaveBeenCalled();
      expect(mocks.revokeUnsupportedPublicBadges).not.toHaveBeenCalled();
      expect(mocks.recordVerificationProfileShadowAssessment).not.toHaveBeenCalled();
      expect(notifyComplianceChange).not.toHaveBeenCalled();
      // adcp#9701 follow-up: a not-graded run gets a failing run's 48-hour
      // grace. Its badges are degraded on every line, not revoked, so the
      // owners hear "will be revoked in 48 hours" with what keeps the badge,
      // and nothing is announced as lost.
      expect(notifyVerificationChange).toHaveBeenCalledTimes(1);
      expect(notifyVerificationChange).toHaveBeenCalledWith({
        agentUrl: 'https://agent.example.com/mcp',
        issued: [],
        revoked: [],
        degraded: [
          { role: 'media-buy', adcp_version: '3.1', reason: expect.stringContaining('save a credential'), graceHours: 48 },
          { role: 'media-buy', adcp_version: '3.0', reason: expect.stringContaining('save a credential'), graceHours: 48 },
        ],
      });
      const notice = vi.mocked(notifyVerificationChange).mock.calls[0][0].degraded?.[0];
      expect(notice?.reason).toMatch(/^Not graded: the agent refused calls made without signing in\./);
      expect(notice?.reason).toContain('allow anonymous calls on sandbox accounts');
      expect(mocks.deferComplianceCheckAfterInconclusiveTarget)
        .toHaveBeenCalledWith('https://agent.example.com/mcp', 'needs_credentials', { exponentialBackoff: true });
      const healthCall = mocks.loggerInfo.mock.calls.find(
        ([, message]) => message === 'Compliance heartbeat shadow flush completed after public processing',
      );
      expect((healthCall?.[0] as { skipReasons: Record<string, number> }).skipReasons)
        .toMatchObject({ needs_credentials: 1, audit_only: 0 });
    });

    it('publishes an SDK auth_required + needs_credentials run as not graded, not as audit evidence', async () => {
      // adcp-client#4067: the SDK marks the run itself. The heartbeat must not
      // short-circuit on auth_required; the conversion decides.
      mocks.comply.mockResolvedValue({
        completeness: 'complete', overall_status: 'auth_required', not_graded_reason: 'needs_credentials',
        notices: [{ severity: 'info', code: 'needs_credentials', message: 'Some calls were not graded.', storyboard_ids: [] }],
        observations: [],
        agent_profile: { specialisms: ['sales-guaranteed'], adcp_supported_versions: ['3.1'] },
        summary: { headline: 'Not graded: the agent refused 3 call(s) made without credentials.' },
      });
      mocks.recordComplianceRun.mockResolvedValue({ run: { id: 'not-graded-run' }, statusTransition: null, storyboardStatuses: [] });
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');

      expect(await runComplianceHeartbeatJob({ limit: 1 })).toEqual({ checked: 0, passed: 0, failed: 0, skipped: 1 });

      expect(mocks.complianceResultToDbInput).toHaveBeenCalledWith(
        expect.objectContaining({ overall_status: 'auth_required', not_graded_reason: 'needs_credentials' }),
        'https://agent.example.com/mcp', 'testing', 'heartbeat', undefined, { credentialed: false },
      );
      expect(mocks.deferComplianceCheckAfterInconclusiveTarget)
        .toHaveBeenCalledWith('https://agent.example.com/mcp', 'needs_credentials', { exponentialBackoff: true });
      expect(mocks.deferComplianceCheckAfterInconclusiveTarget)
        .not.toHaveBeenCalledWith('https://agent.example.com/mcp', 'audit_only', expect.anything());
      expect(mocks.runBadgeFanOut).not.toHaveBeenCalled();
    });

    it('sends no badge notification when there was no badge to revoke', async () => {
      mocks.recordComplianceRun.mockResolvedValue({ run: { id: 'not-graded-run' }, statusTransition: null, storyboardStatuses: [] });
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      const { notifyVerificationChange } = await import('../../src/notifications/compliance.js');
      await runComplianceHeartbeatJob({ limit: 1 });
      expect(notifyVerificationChange).not.toHaveBeenCalled();
    });

    it('tells the conversion the run was credentialed when a saved credential was sent', async () => {
      mocks.resolveOwnerAuth.mockResolvedValueOnce({ type: 'bearer', token: 'fixture-token' });
      mocks.adaptAuthForSdk.mockResolvedValueOnce({ type: 'bearer', token: 'fixture-token' });
      mocks.recordComplianceRun.mockResolvedValue({ run: { id: 'run' }, statusTransition: null, storyboardStatuses: [] });
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      await runComplianceHeartbeatJob({ limit: 1 });
      expect(mocks.complianceResultToDbInput).toHaveBeenCalledWith(
        expect.anything(), 'https://agent.example.com/mcp', 'testing', 'heartbeat', undefined, { credentialed: true },
      );
    });
  });

  // adcp#8268 — a heartbeat that runs out of time is never published, so the
  // owner's only signal is a card that silently stops advancing unless we DM
  // them. Both shapes count: a runner-reported `timed_out`, and a run the hard
  // deadline had to abort (recorded `not_completed` under a timeout headline).
  describe('timed-out heartbeat owner notification', () => {
    const COVERAGE_MESSAGE =
      'Compliance timeout budget of 600000ms was reached. Stopped starting new storyboards after 68/74 selected storyboard(s).';
    const AGENT_URL = 'https://agent.example.com/mcp';

    const heartbeatRow = (overrides: Record<string, unknown> = {}) => ({
      id: 'audit-run',
      tested_at: new Date('2026-10-01T10:07:00Z'),
      completeness: 'timed_out',
      headline: 'Assessment stopped at the time budget',
      total_duration_ms: 654_321,
      provenance_json: { timeout_ms: 600_000 },
      observations_json: [{ category: 'performance', severity: 'warning', message: COVERAGE_MESSAGE }],
      ...overrides,
    });

    const arrangeTimedOutRun = () => {
      mocks.comply.mockResolvedValue({
        completeness: 'timed_out', overall_status: 'passing',
        observations: [{ category: 'performance', severity: 'warning', message: COVERAGE_MESSAGE }],
        agent_profile: { specialisms: [], adcp_supported_versions: ['3.1'] },
        summary: { headline: 'Incomplete run' },
      });
      mocks.complianceResultToDbInput.mockReturnValue({
        agent_url: AGENT_URL, overall_status: 'failing',
        completeness: 'timed_out', is_authoritative: false, total_duration_ms: 654_321,
        tracks_json: [], storyboard_statuses: [], replace_storyboard_statuses: true,
      });
      mocks.recordComplianceRun.mockResolvedValue({
        run: { id: 'audit-run' }, statusTransition: null, storyboardStatuses: [],
      });
      mocks.getRecentHeartbeatAttempts.mockResolvedValue([heartbeatRow()]);
    };

    it('tells the owner what timed out, for how long, and against which budget', async () => {
      arrangeTimedOutRun();
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      const { notifyComplianceTimeout } = await import('../../src/notifications/compliance.js');

      await runComplianceHeartbeatJob({ limit: 1 });

      expect(notifyComplianceTimeout).toHaveBeenCalledWith({
        agentUrl: AGENT_URL,
        summary: 'Last heartbeat timed out at 2026-10-01T10:07:00.000Z after 654s of its 600s budget'
          + ' (68/74 storyboards completed). The published compliance result was not updated.',
      });
    });

    it('also notifies when the hard deadline had to abort a hung runner', async () => {
      mocks.comply.mockRejectedValue(new Error('The operation timed out'));
      mocks.recordComplianceRun.mockResolvedValue({
        run: { id: 'aborted-run' }, statusTransition: null, storyboardStatuses: [],
      });
      mocks.getRecentHeartbeatAttempts.mockResolvedValue([heartbeatRow({
        id: 'aborted-run',
        completeness: 'not_completed',
        headline: 'Timed out: assessment did not complete within 600s',
        total_duration_ms: 912_000,
        observations_json: [],
      })]);
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      const { notifyComplianceTimeout } = await import('../../src/notifications/compliance.js');

      await runComplianceHeartbeatJob({ limit: 1 });

      // The aborted run is recorded with the wall-clock it burned and the
      // budget it was given, so the DM can name both.
      expect(mocks.recordComplianceRun).toHaveBeenCalledWith(expect.objectContaining({
        completeness: 'not_completed',
        headline: 'Timed out: assessment did not complete within 600s',
        total_duration_ms: expect.any(Number),
        provenance_json: expect.objectContaining({ timeout_ms: 600_000 }),
      }));
      expect(notifyComplianceTimeout).toHaveBeenCalledWith(expect.objectContaining({
        summary: expect.stringContaining('after 912s of its 600s budget'),
      }));
    });

    it('reports the escalated budget the run actually received', async () => {
      arrangeTimedOutRun();
      mocks.getLatestComplianceAttempt.mockResolvedValueOnce({
        completeness: 'complete', total_duration_ms: 590_000,
      });
      mocks.getRecentHeartbeatAttempts.mockResolvedValue([
        heartbeatRow({ provenance_json: { timeout_ms: 1_800_000 } }),
      ]);
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      const { notifyComplianceTimeout } = await import('../../src/notifications/compliance.js');

      await runComplianceHeartbeatJob({ limit: 1 });

      expect(mocks.comply).toHaveBeenCalledWith(
        AGENT_URL, expect.objectContaining({ timeout_ms: 1_800_000 }), target,
      );
      expect(notifyComplianceTimeout).toHaveBeenCalledWith(expect.objectContaining({
        summary: expect.stringContaining('after 654s of its 1800s budget'),
      }));
    });

    it('stays quiet while the agent is already in a timed-out streak', async () => {
      arrangeTimedOutRun();
      mocks.getRecentHeartbeatAttempts.mockResolvedValue([heartbeatRow(), heartbeatRow({ id: 'older' })]);
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      const { notifyComplianceTimeout } = await import('../../src/notifications/compliance.js');

      await runComplianceHeartbeatJob({ limit: 1 });

      expect(notifyComplianceTimeout).not.toHaveBeenCalled();
    });

    // A co-claiming organization can run its own owner_test against the same
    // URL at will. Reading the heartbeat stream — not the newest run of any
    // trigger — keeps it from suppressing or duplicating the owner's alert.
    it('ignores non-heartbeat runs when deciding whether the streak is new', async () => {
      arrangeTimedOutRun();
      mocks.getLatestComplianceAttempt.mockResolvedValueOnce({ completeness: 'timed_out' });
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      const { notifyComplianceTimeout } = await import('../../src/notifications/compliance.js');

      await runComplianceHeartbeatJob({ limit: 1 });

      expect(mocks.getRecentHeartbeatAttempts).toHaveBeenCalledWith(AGENT_URL, null, 20);
      expect(notifyComplianceTimeout).toHaveBeenCalledTimes(1);
    });

    it('does not notify for audit-only runs that completed inside the budget', async () => {
      mocks.comply.mockResolvedValue({
        completeness: 'complete', overall_status: 'auth_required', observations: [],
        agent_profile: { specialisms: [], adcp_supported_versions: ['3.1'] },
        summary: { headline: 'Auth required' },
      });
      mocks.complianceResultToDbInput.mockReturnValue({
        agent_url: AGENT_URL, overall_status: 'failing',
        completeness: 'complete', is_authoritative: false,
        tracks_json: [], storyboard_statuses: [], replace_storyboard_statuses: true,
      });
      mocks.recordComplianceRun.mockResolvedValue({
        run: { id: 'audit-run' }, statusTransition: null, storyboardStatuses: [],
      });
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      const { notifyComplianceTimeout } = await import('../../src/notifications/compliance.js');

      await runComplianceHeartbeatJob({ limit: 1 });

      expect(notifyComplianceTimeout).not.toHaveBeenCalled();
      expect(mocks.getRecentHeartbeatAttempts).not.toHaveBeenCalled();
    });

    it('keeps the batch running when the owner notification fails', async () => {
      arrangeTimedOutRun();
      const { notifyComplianceTimeout } = await import('../../src/notifications/compliance.js');
      vi.mocked(notifyComplianceTimeout).mockRejectedValueOnce(new Error('Slack is down'));
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');

      await expect(runComplianceHeartbeatJob({ limit: 1 }))
        .resolves.toEqual({ checked: 0, passed: 0, failed: 0, skipped: 1 });
      expect(mocks.releaseExecutionFence).toHaveBeenCalled();
    });

    it('keeps the batch running when the streak lookup fails', async () => {
      arrangeTimedOutRun();
      mocks.getRecentHeartbeatAttempts.mockRejectedValueOnce(new Error('Transient database failure'));
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      const { notifyComplianceTimeout } = await import('../../src/notifications/compliance.js');

      await expect(runComplianceHeartbeatJob({ limit: 1 }))
        .resolves.toEqual({ checked: 0, passed: 0, failed: 0, skipped: 1 });
      expect(notifyComplianceTimeout).not.toHaveBeenCalled();
    });

    it('stops waiting on a hanging notification instead of holding the suite slot', async () => {
      arrangeTimedOutRun();
      const { notifyComplianceTimeout } = await import('../../src/notifications/compliance.js');
      // Slack has no fetch timeout and sleeps a minute per rate-limited retry.
      // The agent still holds its execution fence here, so the worker must not
      // let that decide how long the slot stays occupied.
      vi.mocked(notifyComplianceTimeout).mockReturnValueOnce(new Promise<void>(() => {}));
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');

      vi.useFakeTimers();
      try {
        const running = runComplianceHeartbeatJob({ limit: 1 });
        await vi.advanceTimersByTimeAsync(20_000);
        await expect(running).resolves.toEqual({ checked: 0, passed: 0, failed: 0, skipped: 1 });
      } finally {
        vi.useRealTimers();
      }
      expect(mocks.releaseExecutionFence).toHaveBeenCalled();
    });
  });

  it.each(['record', 'defer'])('keeps a timed-out run audit-only after a transient %s failure', async failure => {
    mocks.comply.mockResolvedValue({
      completeness: 'timed_out', overall_status: 'passing', observations: [],
      agent_profile: { adcp_supported_versions: ['3.1'] }, summary: { headline: 'Incomplete run' },
    });
    mocks.complianceResultToDbInput.mockReturnValue({
      agent_url: 'https://agent.example.com/mcp', completeness: 'timed_out', is_authoritative: false,
      overall_status: 'passing', tracks_json: [], storyboard_statuses: [],
    });
    mocks.recordComplianceRun.mockResolvedValue({ run: { id: 'audit-run' }, statusTransition: null, storyboardStatuses: [] });
    if (failure === 'record') mocks.recordComplianceRun.mockRejectedValueOnce(new Error('Transient database failure'));
    else mocks.deferComplianceCheckAfterInconclusiveTarget.mockRejectedValueOnce(new Error('Transient scheduling failure'));

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const { notifyComplianceChange, notifyVerificationChange } = await import('../../src/notifications/compliance.js');
    expect(await runComplianceHeartbeatJob({ limit: 1 })).toMatchObject({ checked: 0, skipped: 1 });
    expect(mocks.recordComplianceRun).toHaveBeenCalledTimes(2);
    expect(mocks.recordComplianceRun.mock.calls.every(([input]) => input.is_authoritative === false)).toBe(true);
    expect(mocks.runBadgeFanOut).not.toHaveBeenCalled();
    expect(mocks.revokeUnsupportedPublicBadges).not.toHaveBeenCalled();
    expect(notifyComplianceChange).not.toHaveBeenCalled();
    expect(notifyVerificationChange).not.toHaveBeenCalled();
  });

  it('reports the full due backlog without increasing the selected batch', async () => {
    mocks.getAgentsDueForCheck.mockResolvedValueOnce([
      {
        agent_url: 'https://agent.example.com/mcp',
        lifecycle_stage: 'testing',
        last_checked_at: null,
        eligible_backlog: 37,
      },
    ]);
    mocks.comply.mockResolvedValueOnce({
      overall_status: 'passing',
      summary: { headline: 'All good' },
      agent_profile: { specialisms: [], adcp_supported_versions: ['3.1'] },
    });
    mocks.recordComplianceRun.mockResolvedValueOnce({
      run: { id: 'run-backlog' },
      statusTransition: null,
      storyboardStatuses: [],
    });

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    await runComplianceHeartbeatJob({ limit: 1 });

    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        queue: { eligibleBacklog: 37, selectedCount: 1, batchLimit: 1 },
      }),
      'Compliance heartbeat shadow flush completed after public processing',
    );
  });

  it('runs heartbeat against the selected canonical target and passes supported versions to badge fan-out', async () => {
    const complianceResult = {
      overall_status: 'passing',
      summary: { headline: 'All good' },
      agent_profile: {
        specialisms: ['sales-broadcast-tv'],
        adcp_supported_versions: ['3.0', '3.1'],
      },
    };
    mocks.comply.mockResolvedValueOnce(complianceResult);
    mocks.badgeEligibleVersionsForTargetSelection.mockReturnValue(['3.1']);
    mocks.recordComplianceRun.mockResolvedValueOnce({
      run: { id: 'run-31' },
      statusTransition: null,
      storyboardStatuses: [],
    });
    mocks.runBadgeFanOut.mockResolvedValueOnce({ issued: [], revoked: [], degraded: [], unchanged: [] });

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const result = await runComplianceHeartbeatJob({ limit: 1 });

    expect(result).toEqual({ checked: 1, passed: 1, failed: 0, skipped: 0 });
    expect(mocks.selectComplianceTargetForAgentSelection).toHaveBeenCalledWith(
      'https://agent.example.com/mcp',
      expect.objectContaining({ timeout_ms: 600_000 }),
      target,
      'canonical',
      ['3.1'],
    );
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining('RETURNING agent_url'),
      [['https://agent.example.com/mcp'], expect.any(Date), expect.any(String)],
    );
    expect(mocks.comply).toHaveBeenCalledWith(
      'https://agent.example.com/mcp',
      // storyboard_start_offset = the persisted per-agent run count
      // (adcp#6632 / adcp-client#2639 rotation)
      expect.objectContaining({ timeout_ms: 600_000, storyboard_start_offset: 4 }),
      target,
    );
    expect(mocks.runBadgeFanOut).toHaveBeenCalledWith(expect.objectContaining({
      agentUrl: 'https://agent.example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      runId: 'run-31',
      adcpVersions: ['3.1'],
      supportedVersions: ['3.0', '3.1'],
    }));
    expect(mocks.releaseExecutionFence).toHaveBeenCalledOnce();
  });

  // adcp#9701 badge policy: a mixed anonymous run (some calls served, some
  // refused without a credential) is graded and published as usual, and the
  // badge fan-out gets the stored run so it can withhold issuance and renewal.
  it('publishes a graded mixed anonymous run and hands its stored run to badge fan-out', async () => {
    const badgeWithheldNotice = {
      severity: 'warning', code: 'needs_credentials',
      message: "Badge withheld: some steps couldn't be tested without credentials. Save a credential for this agent to earn a badge.",
    };
    mocks.comply.mockResolvedValueOnce({
      completeness: 'complete', overall_status: 'passing', observations: [],
      summary: { headline: '3 passing; 1 step(s) not graded (needs credentials)' },
      agent_profile: { specialisms: ['sales-broadcast-tv'], adcp_supported_versions: ['3.1'] },
    });
    mocks.complianceResultToDbInput.mockReturnValueOnce({
      agent_url: 'https://agent.example.com/mcp', lifecycle_stage: 'testing', overall_status: 'passing',
      headline: '3 passing; 1 step(s) not graded (needs credentials)', completeness: 'complete', is_authoritative: true,
      tracks_json: [], storyboard_statuses: [], notices_json: [badgeWithheldNotice],
    });
    mocks.badgeEligibleVersionsForTargetSelection.mockReturnValue(['3.1']);
    const storedRun = { id: 'mixed-run', notices_json: [badgeWithheldNotice] };
    mocks.recordComplianceRun.mockResolvedValueOnce({ run: storedRun, statusTransition: null, storyboardStatuses: [] });
    mocks.runBadgeFanOut.mockResolvedValueOnce({
      issued: [], revoked: [], degraded: [], unchanged: [], withheld: [{ role: 'media-buy', adcp_version: '3.1' }],
    });

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const { notifyVerificationChange } = await import('../../src/notifications/compliance.js');

    // Graded and published normally: the owner sees their status.
    expect(await runComplianceHeartbeatJob({ limit: 1 })).toEqual({ checked: 1, passed: 1, failed: 0, skipped: 0 });
    expect(mocks.recordComplianceRun).toHaveBeenCalledWith(expect.objectContaining({ is_authoritative: true, dry_run: false }));
    expect(mocks.runBadgeFanOut).toHaveBeenCalledWith(expect.objectContaining({ runId: 'mixed-run', sourceRun: storedRun }));
    expect(notifyVerificationChange).not.toHaveBeenCalled();
    expect(mocks.deferComplianceCheckAfterInconclusiveTarget).not.toHaveBeenCalled();
  });

  it('records a trusted 3.0-only grade and fans badges out on the 3.0 line alone', async () => {
    const adcp30Target = { requested: '3.0', version: '3.0.28' };
    const selection = { target: adcp30Target, confirmed: true, source: 'live', adcp3_0Only: true };
    const profile = { specialisms: ['sales-broadcast-tv'], adcp_major_versions: [3], adcp_version: 'v3' };
    mocks.getLastKnownSupportedVersions.mockResolvedValueOnce([]);
    mocks.selectComplianceTargetForAgentSelection.mockResolvedValueOnce(selection);
    mocks.comply.mockResolvedValueOnce({
      overall_status: 'passing',
      summary: { headline: 'All good' },
      agent_profile: profile,
    });
    mocks.complianceResultToDbInput.mockReturnValueOnce({
      agent_url: 'https://agent.example.com/mcp',
      lifecycle_stage: 'testing',
      overall_status: 'passing',
      headline: 'All good',
      tracks_json: [],
      storyboard_statuses: [],
      dry_run: true,
      provenance_json: { grading_policy_version: 'hosted-compliance-v1' },
    });
    mocks.recordAdcp3_0OnlyGradeProvenance.mockImplementationOnce(
      (dbInput: { provenance_json?: Record<string, unknown> }) => {
        dbInput.provenance_json = { ...dbInput.provenance_json, adcp3_0_only: true };
        return true;
      },
    );
    mocks.badgeEligibleVersionsForTargetSelection.mockReturnValue(['3.0']);
    mocks.recordComplianceRun.mockResolvedValueOnce({
      run: { id: 'run-30-only' },
      statusTransition: null,
      storyboardStatuses: [],
    });
    mocks.runBadgeFanOut.mockResolvedValueOnce({ issued: [], revoked: [], degraded: [], unchanged: [] });

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const result = await runComplianceHeartbeatJob({ limit: 1 });

    expect(result).toEqual({ checked: 1, passed: 1, failed: 0, skipped: 0 });
    expect(mocks.comply).toHaveBeenCalledWith('https://agent.example.com/mcp', expect.any(Object), adcp30Target);
    // The grade is stamped on the run before it is recorded, so later
    // decisions from the stored run agree with this one.
    expect(mocks.recordAdcp3_0OnlyGradeProvenance).toHaveBeenCalledWith(expect.any(Object), selection, profile);
    expect(mocks.recordComplianceRun).toHaveBeenCalledWith(expect.objectContaining({
      provenance_json: { grading_policy_version: 'hosted-compliance-v1', adcp3_0_only: true },
    }));
    expect(mocks.badgeEligibleVersionsForTargetSelection).toHaveBeenCalledWith(selection, profile);
    expect(mocks.runBadgeFanOut).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run-30-only',
      declaredSpecialisms: ['sales-broadcast-tv'],
      adcpVersions: ['3.0'],
      supportedVersions: undefined,
    }));
    expect(mocks.revokeUnsupportedPublicBadges).not.toHaveBeenCalled();
  });

  // A heartbeat grades one AdCP line per run, so a badge held on another line
  // is renewed only when the heartbeat re-grades that line (adcp#9738).
  describe('badge line re-grades', () => {
    const agentUrl = 'https://agent.example.com/mcp';
    const lineTarget = (line: string) => ({ requested: line, version: `${line}.9` });
    const liveSelection = {
      target: lineTarget('3.1'), confirmed: true, source: 'live', supportedVersions: ['3.0', '3.1'],
    };
    const dueWith = (lines: string[]) => mocks.getAgentsDueForCheck.mockResolvedValueOnce([{
      agent_url: agentUrl, lifecycle_stage: 'production', last_checked_at: null,
      heartbeat_orphan_streak: 0, badge_regrade_lines: lines,
    }]);
    const passingRun = (supportedVersions: string[]) => ({
      overall_status: 'passing',
      summary: { headline: 'All good' },
      agent_profile: { specialisms: ['sales-broadcast-tv'], adcp_supported_versions: supportedVersions },
    });
    const runInput = (overrides: Record<string, unknown> = {}) => ({
      agent_url: agentUrl, lifecycle_stage: 'production', overall_status: 'passing', headline: 'All good',
      tracks_json: [], storyboard_statuses: [], completeness: 'complete', is_authoritative: true,
      ...overrides,
    });

    beforeEach(() => {
      mocks.hostedComplianceTarget.mockImplementation((line?: string) => (line ? lineTarget(line) : target));
      mocks.badgeEligibleVersionsForHostedComplianceTarget.mockImplementation(
        (hosted: { requested: string }) => [hosted.requested],
      );
      mocks.agentAdvertisesBadgeEligibleHostedComplianceTarget.mockImplementation(
        (supported: string[] | undefined, hosted: { requested: string }) => Boolean(supported?.includes(hosted.requested)),
      );
      mocks.badgeEligibleVersionsForTargetSelection.mockImplementation(
        (selection: { target: { requested: string } }) => [selection.target.requested],
      );
      mocks.selectComplianceTargetForAgentSelection.mockResolvedValue(liveSelection);
      mocks.runBadgeFanOut.mockResolvedValue({ issued: [], revoked: [], degraded: [], unchanged: [] });
    });

    it('asks the scheduler for held lines due for a re-grade', async () => {
      mocks.getAgentsDueForCheck.mockResolvedValueOnce([]);
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      await runComplianceHeartbeatJob({ limit: 3 });
      expect(mocks.getAgentsDueForCheck).toHaveBeenCalledWith(3, { afterDays: 21, retryHours: 72 });
    });

    it('grades a held older line on that line, and fans badges out on that line alone', async () => {
      dueWith(['3.0']);
      mocks.comply.mockResolvedValueOnce(passingRun(['3.0', '3.1']));
      mocks.complianceResultToDbInput.mockReturnValueOnce(runInput({ requested_compliance_target: '3.0' }));
      const storedRun = { id: 'regrade-30', tested_at: new Date('2026-12-01T00:00:00Z') };
      mocks.recordComplianceRun.mockResolvedValueOnce({
        run: storedRun,
        // The card last showed the 3.1 grade.
        statusTransition: { previous: 'passing', current: 'failing' },
        storyboardStatuses: [],
      });

      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      const { notifyComplianceChange } = await import('../../src/notifications/compliance.js');
      expect(await runComplianceHeartbeatJob({ limit: 1 })).toEqual({ checked: 1, passed: 1, failed: 0, skipped: 0 });

      // Same claim and fence as any heartbeat.
      expect(mocks.acquireHeartbeatExecutionFence).toHaveBeenCalledWith(agentUrl);
      expect(mocks.comply).toHaveBeenCalledWith(agentUrl, expect.any(Object), lineTarget('3.0'));
      expect(mocks.badgeEligibleVersionsForTargetSelection).toHaveBeenCalledWith(
        { target: lineTarget('3.0'), confirmed: true, source: 'live', supportedVersions: ['3.0', '3.1'] },
        expect.objectContaining({ adcp_supported_versions: ['3.0', '3.1'] }),
      );
      // Renewal or degradation of the 3.0 badges, and nothing else, comes from this run's evidence.
      expect(mocks.runBadgeFanOut).toHaveBeenCalledOnce();
      expect(mocks.runBadgeFanOut).toHaveBeenCalledWith(expect.objectContaining({
        agentUrl, runId: 'regrade-30', adcpVersions: ['3.0'], sourceRun: storedRun,
      }));
      // Compared with a card the 3.1 grade published, the transition says nothing about the agent.
      expect(notifyComplianceChange).not.toHaveBeenCalled();
      expect(mocks.releaseExecutionFence).toHaveBeenCalledOnce();
    });

    it('hands a failing re-grade to the line fan-out, which degrades or revokes through the usual path', async () => {
      dueWith(['3.0']);
      mocks.comply.mockResolvedValueOnce({ ...passingRun(['3.0', '3.1']), overall_status: 'failing' });
      mocks.complianceResultToDbInput.mockReturnValueOnce(runInput({ overall_status: 'failing', requested_compliance_target: '3.0' }));
      mocks.recordComplianceRun.mockResolvedValueOnce({ run: { id: 'failing-30' }, statusTransition: null, storyboardStatuses: [] });
      mocks.runBadgeFanOut.mockResolvedValueOnce({
        issued: [], revoked: [], degraded: [{ role: 'media-buy', adcp_version: '3.0' }], unchanged: [],
      });

      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      expect(await runComplianceHeartbeatJob({ limit: 1 })).toEqual({ checked: 1, passed: 0, failed: 1, skipped: 0 });
      expect(mocks.runBadgeFanOut).toHaveBeenCalledWith(expect.objectContaining({ runId: 'failing-30', adcpVersions: ['3.0'] }));
    });

    it('grades the preferred line when no held line is due', async () => {
      dueWith([]);
      mocks.comply.mockResolvedValueOnce(passingRun(['3.0', '3.1']));
      mocks.complianceResultToDbInput.mockReturnValueOnce(runInput());
      mocks.recordComplianceRun.mockResolvedValueOnce({
        run: { id: 'run-31' }, statusTransition: { previous: 'failing', current: 'passing' }, storyboardStatuses: [],
      });

      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      const { notifyComplianceChange } = await import('../../src/notifications/compliance.js');
      await runComplianceHeartbeatJob({ limit: 1 });

      expect(mocks.comply).toHaveBeenCalledWith(agentUrl, expect.any(Object), lineTarget('3.1'));
      expect(mocks.runBadgeFanOut).toHaveBeenCalledWith(expect.objectContaining({ adcpVersions: ['3.1'] }));
      expect(notifyComplianceChange).toHaveBeenCalledOnce();
    });

    it('does not re-grade a held line the agent no longer advertises', async () => {
      dueWith(['3.0']);
      mocks.selectComplianceTargetForAgentSelection.mockResolvedValueOnce({ ...liveSelection, supportedVersions: ['3.1'] });
      mocks.comply.mockResolvedValueOnce(passingRun(['3.1']));
      mocks.complianceResultToDbInput.mockReturnValueOnce(runInput());
      mocks.recordComplianceRun.mockResolvedValueOnce({ run: { id: 'run-31' }, statusTransition: null, storyboardStatuses: [] });

      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      await runComplianceHeartbeatJob({ limit: 1 });

      // The preferred line runs; nothing renews 3.0, and the fan-out sees the
      // agent's current range (it revokes a line no longer advertised).
      expect(mocks.comply).toHaveBeenCalledWith(agentUrl, expect.any(Object), lineTarget('3.1'));
      expect(mocks.runBadgeFanOut).toHaveBeenCalledWith(expect.objectContaining({
        adcpVersions: ['3.1'], supportedVersions: ['3.1'],
      }));
    });

    it('renews nothing when the re-grade cannot reach the agent', async () => {
      dueWith(['3.0']);
      mocks.comply.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
      mocks.recordComplianceRun.mockResolvedValueOnce({ run: { id: 'unreachable-30' }, statusTransition: null, storyboardStatuses: [] });

      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      expect(await runComplianceHeartbeatJob({ limit: 1 })).toMatchObject({ checked: 0, skipped: 1 });

      // Recorded on the re-graded line as audit-only evidence, so the
      // scheduler spaces the next attempt; no badge is touched.
      expect(mocks.recordComplianceRun).toHaveBeenCalledWith(expect.objectContaining({
        requested_compliance_target: '3.0', adcp_version: '3.0.9', is_authoritative: false, completeness: 'not_completed',
      }));
      expect(mocks.runBadgeFanOut).not.toHaveBeenCalled();
      expect(mocks.revokeUnsupportedPublicBadges).not.toHaveBeenCalled();
      expect(mocks.deferComplianceCheckAfterInconclusiveTarget).toHaveBeenCalledWith(
        agentUrl, 'agent_error', { exponentialBackoff: true },
      );
    });

    it('renews nothing when the re-grade times out', async () => {
      dueWith(['3.0']);
      mocks.comply.mockResolvedValueOnce({ ...passingRun(['3.0', '3.1']), completeness: 'timed_out' });
      mocks.complianceResultToDbInput.mockReturnValueOnce(runInput({
        completeness: 'timed_out', is_authoritative: false, requested_compliance_target: '3.0',
      }));
      mocks.recordComplianceRun.mockResolvedValueOnce({ run: { id: 'timed-out-30' }, statusTransition: null, storyboardStatuses: [] });

      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      expect(await runComplianceHeartbeatJob({ limit: 1 })).toMatchObject({ checked: 0, skipped: 1 });
      expect(mocks.comply).toHaveBeenCalledWith(agentUrl, expect.any(Object), lineTarget('3.0'));
      expect(mocks.runBadgeFanOut).not.toHaveBeenCalled();
    });

    it('does not publish a re-grade the completed run no longer supports', async () => {
      dueWith(['3.0']);
      // Pre-discovery listed 3.0; the run itself no longer does.
      mocks.comply.mockResolvedValueOnce(passingRun(['3.1']));

      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      expect(await runComplianceHeartbeatJob({ limit: 1 })).toMatchObject({ checked: 0, skipped: 1 });
      expect(mocks.recordComplianceRun).not.toHaveBeenCalled();
      expect(mocks.runBadgeFanOut).not.toHaveBeenCalled();
      expect(mocks.deferComplianceCheckAfterInconclusiveTarget).toHaveBeenCalledWith(
        agentUrl, 'target_superseded', { exponentialBackoff: true },
      );
    });

    it('never overlaps a suite already running for the agent', async () => {
      dueWith(['3.0']);
      mocks.acquireHeartbeatExecutionFence.mockResolvedValueOnce(null);

      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      expect(await runComplianceHeartbeatJob({ limit: 1 })).toMatchObject({ checked: 0, skipped: 1 });

      expect(mocks.selectComplianceTargetForAgentSelection).not.toHaveBeenCalled();
      expect(mocks.comply).not.toHaveBeenCalled();
      expect(mocks.deferComplianceCheckAfterContention).toHaveBeenCalledWith(agentUrl, expect.any(Date));
    });
  });

  it('uses the extended budget after a timed-out attempt and retains it for slow complete suites', async () => {
    const runOnce = async () => {
      mocks.comply.mockResolvedValueOnce({
        overall_status: 'passing',
        summary: { headline: 'All good' },
        agent_profile: { specialisms: [], adcp_supported_versions: ['3.1'] },
      });
      mocks.recordComplianceRun.mockResolvedValueOnce({
        run: { id: 'extended-run' }, statusTransition: null, storyboardStatuses: [],
      });
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      await runComplianceHeartbeatJob({ limit: 1 });
      expect(mocks.comply).toHaveBeenCalledWith(
        'https://agent.example.com/mcp',
        expect.objectContaining({ timeout_ms: 1_800_000 }),
        target,
      );
      mocks.comply.mockClear();
    };

    mocks.getLatestComplianceAttempt.mockResolvedValueOnce({ completeness: 'timed_out' });
    await runOnce();
    mocks.getLatestComplianceAttempt.mockResolvedValueOnce({
      completeness: 'complete', total_duration_ms: 1_200_000,
    });
    await runOnce();
  });

  it('retries soon without executing when a suite slot or agent fence is busy', async () => {
    mocks.acquireHeartbeatExecutionFence.mockResolvedValueOnce(null);

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const result = await runComplianceHeartbeatJob({ limit: 1 });

    expect(result).toEqual({ checked: 0, passed: 0, failed: 0, skipped: 1 });
    expect(mocks.deferComplianceCheckAfterContention)
      .toHaveBeenCalledWith('https://agent.example.com/mcp', expect.any(Date));
    expect(mocks.comply).not.toHaveBeenCalled();
  });

  it('does not persist when the shared execution fence is lost during comply', async () => {
    let fenceValid = true;
    mocks.acquireHeartbeatExecutionFence.mockResolvedValueOnce({
      isValid: () => fenceValid,
      release: mocks.releaseExecutionFence,
    });
    mocks.comply.mockImplementationOnce(async () => {
      fenceValid = false;
      return {
        overall_status: 'passing',
        summary: { headline: 'Stale result' },
        agent_profile: { adcp_supported_versions: ['3.1'] },
      };
    });

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const result = await runComplianceHeartbeatJob({ limit: 1 });

    expect(result).toEqual({ checked: 0, passed: 0, failed: 0, skipped: 1 });
    expect(mocks.recordComplianceRun).not.toHaveBeenCalled();
    expect(mocks.runBadgeFanOut).not.toHaveBeenCalled();
    expect(mocks.deferComplianceCheckAfterInconclusiveTarget)
      .toHaveBeenCalledWith('https://agent.example.com/mcp', 'execution_fence_lost');
    expect(mocks.releaseExecutionFence).toHaveBeenCalledOnce();
  });

  it('does not write compliance or badge records when comply() rejects after fence becomes invalid', async () => {
    let fenceValid = true;
    mocks.acquireHeartbeatExecutionFence.mockResolvedValueOnce({
      isValid: () => fenceValid,
      release: mocks.releaseExecutionFence,
    });
    // comply() rejects with a timeout while the fence has been invalidated by a
    // concurrent owner refresh. The stale failure must not be persisted.
    mocks.comply.mockImplementationOnce(async () => {
      fenceValid = false;
      throw new Error('Timed out');
    });
    mocks.badgeEligibleVersionsForTargetSelection.mockReturnValue(['3.1']);

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const result = await runComplianceHeartbeatJob({ limit: 1 });

    expect(result).toEqual({ checked: 0, passed: 0, failed: 0, skipped: 1 });
    expect(mocks.recordComplianceRun).not.toHaveBeenCalled();
    expect(mocks.getBadgesForAgent).not.toHaveBeenCalled();
    expect(mocks.revokeBadge).not.toHaveBeenCalled();
    expect(mocks.revokeUnsupportedPublicBadges).not.toHaveBeenCalled();
    expect(mocks.deferComplianceCheckAfterInconclusiveTarget)
      .toHaveBeenCalledWith('https://agent.example.com/mcp', 'execution_fence_lost');
    expect(mocks.releaseExecutionFence).toHaveBeenCalledOnce();
  });

  it('records comparison evidence from every authoritative heartbeat', async () => {
    const complianceResult = {
      overall_status: 'passing',
      summary: { headline: 'All good' },
      agent_profile: { specialisms: [], adcp_supported_versions: ['3.1'] },
    };
    mocks.comply.mockResolvedValueOnce(complianceResult);
    mocks.recordComplianceRun.mockResolvedValueOnce({
      run: { id: 'run-shadow' },
      statusTransition: null,
      storyboardStatuses: [],
    });

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    await runComplianceHeartbeatJob({ limit: 1 });

    expect(mocks.deriveVerificationProfileShadowAssessment).toHaveBeenCalledWith(
      complianceResult,
      'testing',
      'passing',
    );
    expect(mocks.recordVerificationProfileShadowAssessment).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceRunId: 'run-shadow',
        agentUrl: 'https://agent.example.com/mcp',
        lifecycleStage: 'testing',
      }),
    );
  });

  it('records a passing Strict assessment when universal bundles lack only undeclared-surface tools', async () => {
    // A signals-only agent (#8527): the runner skipped two universal
    // storyboards for missing tools, one owed only by media-buy agents and one
    // only by agents declaring principal support. The helper caches each
    // release's catalog per module, so this case owns a version no other uses.
    const catalogVersion = '3.1.98';
    const complianceResult = {
      adcp_version: catalogVersion,
      completeness: 'complete',
      overall_status: 'passing',
      summary: { headline: 'All good' },
      agent_profile: {
        specialisms: ['signal-owned'],
        adcp_supported_versions: ['3.1'],
        supported_protocols: ['signals'],
        tools: ['get_adcp_capabilities', 'get_signals', 'activate_signal'],
        raw_capabilities: { supported_protocols: ['signals'] },
      },
      storyboards_missing_tools: ['schema_validation', 'principal'],
      bundle_results: [
        { kind: 'universal', id: 'capability-discovery', storyboard_ids: ['capability_discovery'], status: 'passing' },
        { kind: 'universal', id: 'schema-validation', storyboard_ids: ['schema_validation'], status: 'partial' },
        { kind: 'universal', id: 'principal', storyboard_ids: ['principal'], status: 'partial' },
        { kind: 'protocol', id: 'signals', storyboard_ids: ['signals_baseline'], status: 'passing' },
        { kind: 'specialism', id: 'signal-owned', storyboard_ids: ['signal_owned'], status: 'passing' },
      ],
    };
    mocks.comply.mockResolvedValueOnce(complianceResult);
    mocks.complianceResultToDbInput.mockReturnValueOnce({
      agent_url: 'https://agent.example.com/mcp',
      lifecycle_stage: 'testing',
      overall_status: 'passing',
      headline: 'All good',
      tracks_json: [],
      storyboard_statuses: [],
      completeness: 'complete',
      requested_compliance_target: '3.1',
    });
    mocks.badgeEligibleVersionsForHostedComplianceTarget.mockReturnValue(['3.1']);
    mocks.agentAdvertisesBadgeEligibleHostedComplianceTarget.mockReturnValue(true);
    mocks.deriveVerificationStatus.mockReturnValue({
      verified: true,
      roles: [{
        role: 'signals',
        verified: true,
        specialisms: ['signal-owned'],
        passing: ['signal-owned'],
        failing: [],
        untested: [],
      }],
    });
    mocks.getStoryboardsForVersion.mockImplementation((version: string) => version === catalogVersion
      ? [
        { id: 'capability_discovery', required_tools: ['get_adcp_capabilities'] },
        { id: 'schema_validation', required_tools: ['get_products'] },
        { id: 'principal', required_tools: ['sync_principal', 'get_principal'] },
      ]
      : []);
    mocks.recordComplianceRun.mockResolvedValueOnce({
      run: { id: 'run-signals' },
      statusTransition: null,
      storyboardStatuses: [],
    });

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    await runComplianceHeartbeatJob({ limit: 1 });

    expect(mocks.getStoryboardsForVersion).toHaveBeenCalledWith(catalogVersion);
    const [dbInput] = mocks.recordComplianceRun.mock.calls[0];
    const strict = dbInput.grading_profile_assessments
      ?.find((assessment: { grading_profile: string }) => assessment.grading_profile === 'spec');
    expect(strict).toMatchObject({
      role: 'signals',
      adcp_version: '3.1',
      status: 'passing',
      evidence: expect.objectContaining({
        incomplete_bundle_count: 0,
        not_applicable_universal_bundle_ids: ['schema-validation', 'principal'],
      }),
    });
  });

  it('keeps public compliance successful when shadow persistence fails', async () => {
    mocks.comply.mockResolvedValueOnce({
      overall_status: 'passing',
      summary: { headline: 'All good' },
      agent_profile: { specialisms: [], adcp_supported_versions: ['3.1'] },
    });
    mocks.recordComplianceRun.mockResolvedValueOnce({
      run: { id: 'run-shadow-failure' },
      statusTransition: null,
      storyboardStatuses: [],
    });
    mocks.recordVerificationProfileShadowAssessment.mockRejectedValueOnce(new Error('shadow table unavailable'));

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    await expect(runComplianceHeartbeatJob({ limit: 1 })).resolves.toEqual({
      checked: 1,
      passed: 1,
      failed: 0,
      skipped: 0,
    });
  });

  it('flushes every comparison write after public processing', async () => {
    const complianceResult = {
      overall_status: 'passing',
      summary: { headline: 'All good' },
      agent_profile: { specialisms: [], adcp_supported_versions: ['3.1'] },
    };
    mocks.getAgentsDueForCheck.mockResolvedValueOnce([
      { agent_url: 'https://one.example.com/mcp', lifecycle_stage: 'production', last_checked_at: null },
      { agent_url: 'https://two.example.com/mcp', lifecycle_stage: 'production', last_checked_at: null },
    ]);
    mocks.comply.mockResolvedValue(complianceResult);
    mocks.recordComplianceRun
      .mockResolvedValueOnce({ run: { id: 'run-one' }, statusTransition: null, storyboardStatuses: [] })
      .mockResolvedValueOnce({ run: { id: 'run-two' }, statusTransition: null, storyboardStatuses: [] });
    mocks.recordVerificationProfileShadowAssessment.mockImplementationOnce(async () => {
      expect(mocks.recordComplianceRun).toHaveBeenCalledTimes(2);
      return true;
    });

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    await expect(runComplianceHeartbeatJob({ limit: 2 })).resolves.toEqual({
      checked: 2,
      passed: 2,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.recordVerificationProfileShadowAssessment).toHaveBeenCalledTimes(2);
    expect(mocks.recordVerificationProfileShadowAssessment).toHaveBeenCalledWith(
      expect.objectContaining({ sourceRunId: 'run-one' }),
    );
  });

  it('keeps public compliance successful when retention cleanup fails', async () => {
    mocks.comply.mockResolvedValueOnce({
      overall_status: 'passing',
      summary: { headline: 'All good' },
      agent_profile: { specialisms: [], adcp_supported_versions: ['3.1'] },
    });
    mocks.recordComplianceRun.mockResolvedValueOnce({
      run: { id: 'run-prune-failure' },
      statusTransition: null,
      storyboardStatuses: [],
    });
    mocks.pruneVerificationProfileShadowAssessments.mockRejectedValueOnce(new Error('cleanup unavailable'));

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    await expect(runComplianceHeartbeatJob({ limit: 1 })).resolves.toEqual({
      checked: 1,
      passed: 1,
      failed: 0,
      skipped: 0,
    });
  });

  it('records the invoking runner version when comply throws without a result', async () => {
    mocks.comply.mockRejectedValueOnce(new Error('Timed out'));

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const result = await runComplianceHeartbeatJob({ limit: 1 });

    expect(result).toEqual({ checked: 0, passed: 0, failed: 0, skipped: 1 });
    expect(mocks.complianceResultToDbInput).not.toHaveBeenCalled();
    expect(mocks.recordComplianceRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        agent_url: 'https://agent.example.com/mcp',
        adcp_version: target.version,
        runner_capability_version: LIBRARY_VERSION,
        overall_status: 'failing',
        triggered_by: 'heartbeat',
        dry_run: false,
      }),
    );
  });

  it('bounds the agent-controlled error quoted in the Unreachable headline', async () => {
    // The stored headline is republished to the registry card, the change
    // feed, and the owner's notification, so the quoted upstream error is
    // flattened to one line and capped at the source (adcp#8320).
    mocks.comply.mockRejectedValueOnce(new Error(
      `<!channel> connection reset\nStatus: passing ${'A'.repeat(10_000)}`,
    ));

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    await runComplianceHeartbeatJob({ limit: 1 });

    const recorded = mocks.recordComplianceRun.mock.calls.at(-1)![0] as { headline: string };
    expect(recorded.headline.startsWith('Unreachable: <!channel> connection reset Status: passing AAA')).toBe(true);
    expect(recorded.headline).not.toContain('\n');
    expect(recorded.headline.length).toBeLessThanOrEqual('Unreachable: '.length + 301);
  });

  it('records malformed saved Basic auth as audit-only setup evidence', async () => {
    mocks.comply.mockRejectedValueOnce(new Error('step.auth.basic.username must be a non-empty string'));

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const result = await runComplianceHeartbeatJob({ limit: 1 });

    expect(result).toEqual({ checked: 0, passed: 0, failed: 0, skipped: 1 });
    expect(mocks.comply).toHaveBeenCalledWith(
      'https://agent.example.com/mcp',
      expect.objectContaining({
        timeout_ms: 600_000,
      }),
      target,
    );
    expect(mocks.recordComplianceRun).toHaveBeenCalledWith(
      expect.objectContaining({
        agent_url: 'https://agent.example.com/mcp',
        overall_status: 'failing',
        is_authoritative: false,
        completeness: 'not_completed',
        headline: 'Saved Basic auth credentials are malformed',
        observations_json: [{
          category: 'authentication',
          severity: 'warning',
          message: 'The saved Basic auth credentials for this agent must include a non-empty username.',
        }],
      }),
    );
    expect(mocks.deferComplianceCheckAfterInconclusiveTarget)
      .toHaveBeenCalledWith('https://agent.example.com/mcp', 'agent_error', { exponentialBackoff: true });
  });

  it('backs off target selection when no trustworthy target exists', async () => {
    mocks.getAgentsDueForCheck.mockResolvedValueOnce([
      { agent_url: 'https://agent.example.com/mcp', lifecycle_stage: 'testing', last_checked_at: null },
    ]);
    mocks.getLastKnownSupportedVersions.mockResolvedValueOnce([]);
    mocks.selectComplianceTargetForAgentSelection.mockResolvedValueOnce({
      target,
      confirmed: false,
      source: 'default',
    });

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const result = await runComplianceHeartbeatJob({ limit: 1 });

    expect(result).toEqual({ checked: 0, passed: 0, failed: 0, skipped: 1 });
    expect(mocks.deferComplianceCheckAfterInconclusiveTarget)
      .toHaveBeenCalledWith('https://agent.example.com/mcp', 'target_unconfirmed', { exponentialBackoff: true });
    expect(mocks.comply).not.toHaveBeenCalled();
    expect(mocks.recordComplianceRun).not.toHaveBeenCalled();
  });

  it('does not record a fallback failure when an error occurs before target selection', async () => {
    mocks.resolveOwnerAuth.mockRejectedValueOnce(new Error('credential store unavailable'));

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const result = await runComplianceHeartbeatJob({ limit: 1 });

    expect(result).toEqual({ checked: 0, passed: 0, failed: 0, skipped: 1 });
    expect(mocks.deferComplianceCheckAfterInconclusiveTarget)
      .toHaveBeenCalledWith('https://agent.example.com/mcp', 'pre_target_error');
    expect(mocks.comply).not.toHaveBeenCalled();
    expect(mocks.recordComplianceRun).not.toHaveBeenCalled();
  });

  it('does not publish a stored-target result superseded by the live run profile', async () => {
    mocks.comply.mockResolvedValueOnce({
      overall_status: 'failing',
      summary: { headline: 'Version mismatch' },
      agent_profile: { adcp_supported_versions: ['3.0'] },
      observations: [],
    });

    const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    const result = await runComplianceHeartbeatJob({ limit: 1 });

    expect(result).toEqual({ checked: 0, passed: 0, failed: 0, skipped: 1 });
    expect(mocks.deferComplianceCheckAfterInconclusiveTarget)
      .toHaveBeenCalledWith('https://agent.example.com/mcp', 'target_superseded', { exponentialBackoff: true });
    expect(mocks.recordComplianceRun).not.toHaveBeenCalled();
  });

  describe('batch claim ownership', () => {
    const identity = { machineId: 'machine-1', owner: 'machine-1:test-process' };
    const agentUrl = 'https://agent.example.com/mcp';
    const dueAgent = (name: string, heartbeat_orphan_streak = 0) => ({
      agent_url: `https://${name}.example/mcp`,
      lifecycle_stage: 'testing',
      last_checked_at: null,
      heartbeat_orphan_streak,
    });
    const queryOrder = (calls: ReturnType<typeof sqlCalls>) =>
      mocks.query.mock.invocationCallOrder[mocks.query.mock.calls.indexOf(calls[0])];
    const completeRuns = () => {
      mocks.comply.mockResolvedValue({
        overall_status: 'passing',
        summary: { headline: 'All good' },
        agent_profile: { specialisms: [], adcp_supported_versions: ['3.1'] },
      });
      mocks.recordComplianceRun.mockResolvedValue({ run: { id: 'run' }, statusTransition: null, storyboardStatuses: [] });
    };
    const run = async (options: { limit: number }, signal?: AbortSignal) => {
      const { runComplianceHeartbeatJob } = await import('../../src/addie/jobs/compliance-heartbeat.js');
      return runComplianceHeartbeatJob({ ...options, processIdentity: identity }, signal);
    };
    const claimedUrls = () => claimCalls()[0][1][0] as string[];

    it('reconciles orphaned claims for this machine before selecting due agents', async () => {
      completeRuns();
      await run({ limit: 1 });

      expect(reconcileCalls()).toHaveLength(1);
      expect(reconcileCalls()[0][1]).toEqual([identity.owner, 'machine-1:', 'worker_died']);
      expect(queryOrder(reconcileCalls())).toBeLessThan(mocks.getAgentsDueForCheck.mock.invocationCallOrder[0]);
    });

    it('claims selected agents under this process identity', async () => {
      completeRuns();
      await run({ limit: 1 });

      expect(claimCalls()[0][1]).toEqual([[agentUrl], expect.any(Date), identity.owner]);
    });

    it('marks the suite started once the execution fence is held and before the suite runs', async () => {
      completeRuns();
      await run({ limit: 1 });

      expect(startMarkerCalls()).toHaveLength(1);
      expect(startMarkerCalls()[0][1]).toEqual([agentUrl, identity.owner]);
      const markerOrder = queryOrder(startMarkerCalls());
      expect(markerOrder).toBeGreaterThan(mocks.acquireHeartbeatExecutionFence.mock.invocationCallOrder[0]);
      expect(markerOrder).toBeLessThan(mocks.comply.mock.invocationCallOrder[0]);
    });

    it('releases the claim after a normal completion without touching the schedule or the lock', async () => {
      completeRuns();
      await run({ limit: 1 });

      expect(releaseCalls()).toHaveLength(1);
      expect(releaseCalls()[0][1]).toEqual([agentUrl, identity.owner]);
      expect(String(releaseCalls()[0][0])).not.toContain('next_compliance_check_at');
      expect(String(releaseCalls()[0][0])).not.toContain('compliance_lock_until');
      expect(queryOrder(releaseCalls())).toBeGreaterThan(mocks.comply.mock.invocationCallOrder[0]);
    });

    it.each([
      ['the execution fence is busy', () => {
        mocks.acquireHeartbeatExecutionFence.mockResolvedValueOnce(null);
      }],
      ['no trustworthy target can be selected', () => {
        mocks.selectComplianceTargetForAgentSelection.mockResolvedValueOnce({ target, confirmed: false, source: 'default' });
      }],
      ['the suite throws', () => {
        mocks.comply.mockRejectedValueOnce(new Error('connection reset'));
      }],
      ['the execution fence is lost', () => {
        mocks.acquireHeartbeatExecutionFence.mockResolvedValueOnce({ isValid: () => false, release: mocks.releaseExecutionFence });
      }],
    ])('releases the claim when %s', async (_label, arrange) => {
      completeRuns();
      arrange();

      await expect(run({ limit: 1 })).resolves.toMatchObject({ skipped: 1 });

      expect(releaseCalls()).toHaveLength(1);
      expect(releaseCalls()[0][1]).toEqual([agentUrl, identity.owner]);
    });

    it('does not mark the suite started when the execution fence is busy', async () => {
      mocks.acquireHeartbeatExecutionFence.mockResolvedValueOnce(null);
      await run({ limit: 1 });

      expect(startMarkerCalls()).toHaveLength(0);
    });

    it('keeps the job result when releasing a claim fails, and reports it', async () => {
      completeRuns();
      mocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (String(sql).includes('heartbeat_orphan_streak = CASE WHEN heartbeat_started_at IS NOT NULL THEN 0')) {
          throw new Error('database unavailable');
        }
        return {
          rows: String(sql).includes('INSERT INTO agent_registry_metadata')
            ? ((params?.[0] as string[]) ?? []).map(agent_url => ({ agent_url })) : [],
          rowCount: 0,
        };
      });

      await expect(run({ limit: 1 })).resolves.toMatchObject({ checked: 1 });
      expect(mocks.loggerError).toHaveBeenCalledWith(
        expect.objectContaining({ agentUrl }),
        expect.stringContaining('Failed to release compliance heartbeat claim'),
      );
    });

    it('runs a previously fatal agent alone when it is first in the selection', async () => {
      completeRuns();
      mocks.getAgentsDueForCheck.mockResolvedValueOnce([
        { ...dueAgent('suspect', 2), eligible_backlog: 3 },
        dueAgent('b'),
        dueAgent('c'),
      ]);

      await run({ limit: 3 });

      expect(claimedUrls()).toEqual(['https://suspect.example/mcp']);
      expect(mocks.comply.mock.calls.map(([url]) => url)).toEqual(['https://suspect.example/mcp']);
      expect(mocks.loggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({ queue: { eligibleBacklog: 3, selectedCount: 1, batchLimit: 3 } }),
        'Compliance heartbeat shadow flush completed after public processing',
      );
    });

    it('stops the batch before a previously fatal agent later in the selection', async () => {
      completeRuns();
      mocks.getAgentsDueForCheck.mockResolvedValueOnce([
        dueAgent('a'),
        dueAgent('b'),
        dueAgent('suspect', 1),
        dueAgent('d'),
      ]);

      await run({ limit: 4 });

      expect(claimedUrls()).toEqual(['https://a.example/mcp', 'https://b.example/mcp']);
      expect(mocks.comply.mock.calls.map(([url]) => url).sort()).toEqual(['https://a.example/mcp', 'https://b.example/mcp']);
    });

    it('sizes the claim lock for the isolated batch rather than the full selection', async () => {
      completeRuns();
      mocks.getAgentsDueForCheck.mockResolvedValueOnce([
        dueAgent('suspect', 1), dueAgent('b'), dueAgent('c'), dueAgent('d'),
      ]);
      const before = Date.now();

      await run({ limit: 4 });

      // One agent is one wave: budget + every bounded capability discovery
      // (major-only, a pinned re-probe per preferred line, comply's auth
      // pre-discovery) + 5 minute margin.
      const oneWaveMs = 1_800_000 + 300_000 + (5 * 30_000) + 300_000;
      const lockUntil = (claimCalls()[0][1][1] as Date).getTime();
      expect(lockUntil - before).toBeGreaterThanOrEqual(oneWaveMs);
      expect(lockUntil - before).toBeLessThan(oneWaveMs + 10_000);
    });

    it('releases claims that never started when the batch stops on a failure', async () => {
      completeRuns();
      const names = ['one', 'two', 'three', 'four'];
      const urls = names.map(name => `https://${name}.example/mcp`);
      mocks.getAgentsDueForCheck.mockResolvedValueOnce(names.map(name => dueAgent(name)));
      mocks.acquireHeartbeatExecutionFence.mockRejectedValueOnce(new Error('fence store unavailable'));

      await expect(run({ limit: 4 })).rejects.toThrow('fence store unavailable');

      expect(unstartedReleaseCalls()).toHaveLength(1);
      expect(unstartedReleaseCalls()[0][1]).toEqual([urls, identity.owner]);
    });

    it('releases claims that never started when the scheduler aborts the batch', async () => {
      const controller = new AbortController();
      mocks.getAgentsDueForCheck.mockResolvedValueOnce([dueAgent('one'), dueAgent('two'), dueAgent('three')]);
      mocks.comply.mockImplementation(async () => {
        controller.abort(new Error('heartbeat execution timed out'));
        throw new Error('aborted');
      });

      await expect(run({ limit: 3 }, controller.signal)).rejects.toThrow('heartbeat execution timed out');

      expect(unstartedReleaseCalls()).toHaveLength(1);
      expect(unstartedReleaseCalls()[0][1][1]).toBe(identity.owner);
      expect(releaseCalls().map(([, params]) => params[0])).toEqual(
        expect.arrayContaining(['https://one.example/mcp', 'https://two.example/mcp']),
      );
    });
  });
});

describe('assertComplianceHeartbeatOperationalProgress', () => {
  const diagnostics = {
    eligibleBacklog: 56,
    selectedAgents: Array.from({ length: 10 }, (_, index) => `https://agent-${index}.example/mcp`),
    runsRecorded: 0,
    requestedComplianceTarget: '3.0',
    complianceBundleVersion: '3.0.18',
    sdkVersion: LIBRARY_VERSION,
    skipReasons: {
      execution_fence_busy: 0,
      execution_fence_lost: 0,
      target_unconfirmed: 9,
      target_superseded: 1,
      audit_only: 0,
      needs_credentials: 0,
      pre_target_error: 0,
      agent_error: 0,
    },
  };

  it.each([
    ['mixed target skips', { target_unconfirmed: 9, target_superseded: 1 }, 0],
    ['all unconfirmed targets', { target_unconfirmed: 10, target_superseded: 0 }, 0],
    ['one setup error among agent target skips', { target_unconfirmed: 9, target_superseded: 0, pre_target_error: 1 }, 0],
    ['audit-only runs', { target_unconfirmed: 0, target_superseded: 0, audit_only: 10 }, 10],
  ])('treats %s as completed batch work', async (_label, reasons, runsRecorded) => {
    const { assertComplianceHeartbeatOperationalProgress } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    expect(() => assertComplianceHeartbeatOperationalProgress({
      checked: 0, passed: 0, failed: 0, skipped: 10,
      diagnostics: {
        ...diagnostics,
        runsRecorded,
        skipReasons: { ...diagnostics.skipReasons, ...reasons },
      },
    })).not.toThrow();
  });

  it.each([
    ['setup failures', { pre_target_error: 10, agent_error: 0 }],
    ['failed audit persistence', { pre_target_error: 0, agent_error: 10 }],
  ])('reports a batch blocked entirely by %s', async (_label, workerReasons) => {
    const { assertComplianceHeartbeatOperationalProgress } = await import('../../src/addie/jobs/compliance-heartbeat.js');
    expect(() => assertComplianceHeartbeatOperationalProgress({
      checked: 0, passed: 0, failed: 0, skipped: 10,
      diagnostics: {
        ...diagnostics,
        skipReasons: { ...diagnostics.skipReasons, target_unconfirmed: 0, target_superseded: 0, ...workerReasons },
      },
    })).toThrow('Compliance heartbeat could not process any of 10 selected agents');
  });
});
