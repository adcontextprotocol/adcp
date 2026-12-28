import { describe, it, expect, vi, beforeEach } from 'vitest';

// query() is used to resolve the membership org; mock it before importing
// the unit under test so the import-time singleton doesn't open a real pool.
vi.mock('../../src/db/client.js', () => ({
  query: vi.fn(),
}));

import { query } from '../../src/db/client.js';
import {
  BADGE_DEGRADED_GRACE_HOURS,
  BADGE_NOT_GRADED_DEGRADED_REASON,
  BADGE_NOT_GRADED_REVOCATION_REASON,
  BADGE_NOT_RENEWED_REASON,
  BADGE_RENEWAL_WINDOW_DAYS,
  expireStaleBadges,
  runBadgeFanOut,
} from '../../src/services/badge-issuance.js';
import { SUPPORTED_BADGE_VERSIONS } from '../../src/services/adcp-taxonomy.js';
import {
  BADGE_WITHHELD_NEEDS_CREDENTIALS_MESSAGE,
  NEEDS_CREDENTIALS_HEADLINE,
} from '../../src/compliance/auth-refusal.js';
import type {
  AgentVerificationBadge,
  BadgeRole,
  ComplianceDatabase,
  StoryboardStatus,
} from '../../src/db/compliance-db.js';

const queryMock = vi.mocked(query);

function badge(role: BadgeRole, status: AgentVerificationBadge['status'] = 'active', adcpVersion = '3.0'): AgentVerificationBadge {
  return {
    agent_url: 'https://example.com/mcp',
    role,
    adcp_version: adcpVersion,
    verified_at: new Date(Date.now() - 86_400_000),
    verified_protocol_version: null,
    verified_specialisms: ['sales-broadcast-tv'],
    verification_modes: ['spec'],
    verification_token: null,
    token_expires_at: null,
    membership_org_id: 'org_test',
    status,
    revoked_at: null,
    revocation_reason: null,
    created_at: new Date(),
    updated_at: new Date(),
    grading_profile: 'legacy',
    grading_policy_version: null,
    grading_source_run_id: null,
    grading_assessment_id: null,
    grading_profile_revision: '0',
    degraded_at: status === 'degraded' ? new Date() : null,
    renewed_at: new Date(),
  };
}

function status(id: string, s: StoryboardStatus, runId?: string) {
  return { storyboard_id: id, status: s, last_tested_at: new Date(), last_passed_at: s === 'passing' ? new Date() : null, last_failed_at: s === 'passing' ? null : new Date(), steps_passed: s === 'passing' ? 5 : 0, steps_total: 5, triggered_by: 'owner_test', ...(runId ? { run_id: runId } : {}) };
}

function makeDb(opts: {
  existingBadges?: AgentVerificationBadge[];
  latestStatuses?: ReturnType<typeof status>[];
  optedOut?: boolean;
  requalificationRequired?: boolean;
  /** Stored runs the fan-out may look up by id, for their notices. */
  runs?: Array<{ id: string; notices_json: unknown[] }>;
}): ComplianceDatabase {
  const upserts: any[] = [];
  const degrades: any[] = [];
  const revokes: any[] = [];
  return {
    getRegistryMetadata: vi.fn().mockResolvedValue(
      opts.optedOut || opts.requalificationRequired
        ? {
            compliance_opt_out: opts.optedOut ?? false,
            badge_requalification_required: opts.requalificationRequired ?? false,
            badge_requalification_generation: '7',
          }
        : null,
    ),
    getBadgesForAgent: vi.fn().mockResolvedValue(opts.existingBadges ?? []),
    getStoryboardStatuses: vi.fn().mockResolvedValue(opts.latestStatuses ?? []),
    getComplianceRunNotices: vi.fn().mockImplementation((ids: readonly string[]) =>
      Promise.resolve((opts.runs ?? []).filter(run => ids.includes(run.id)))),
    upsertBadge: vi.fn().mockImplementation((b: any) => { upserts.push(b); return Promise.resolve({ ...badge(b.role), ...b }); }),
    degradeBadge: vi.fn().mockImplementation((...args: any[]) => { degrades.push(args); return Promise.resolve(true); }),
    revokeBadge: vi.fn().mockImplementation((...args: any[]) => { revokes.push(args); return Promise.resolve(true); }),
    revokeAllBadges: vi.fn().mockResolvedValue(
      (opts.existingBadges ?? []).map(({ role, adcp_version }) => ({ role, adcp_version })),
    ),
    revokeAllBadgesIfOptedOut: vi.fn().mockResolvedValue(
      (opts.existingBadges ?? []).map(({ role, adcp_version }) => ({ role, adcp_version })),
    ),
    prepareBadgeRequalification: vi.fn().mockResolvedValue('8'),
    completeBadgeRequalification: vi.fn().mockResolvedValue(true),
    _upserts: upserts,
    _degrades: degrades,
    _revokes: revokes,
  } as unknown as ComplianceDatabase;
}

describe('runBadgeFanOut', () => {
  beforeEach(() => queryMock.mockReset());

  it('no-ops when the agent declared no specialisms', async () => {
    const db = makeDb({});
    const result = await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: [],
    });
    expect(result.issued).toHaveLength(0);
    expect(result.revoked).toHaveLength(0);
    expect(db.getStoryboardStatuses).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('revokes every active badge and blocks issuance while compliance is opted out', async () => {
    const db = makeDb({
      optedOut: true,
      existingBadges: [
        badge('media-buy', 'active', '3.0'),
        badge('creative', 'degraded', '3.1'),
      ],
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });

    const result = await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      adcpVersions: ['3.0', '3.1'],
    });

    expect(db.revokeAllBadgesIfOptedOut).toHaveBeenCalledWith(
      'https://example.com/mcp',
      'Compliance monitoring opted out',
    );
    expect(result.revoked).toEqual([
      { role: 'media-buy', adcp_version: '3.0', reason: 'Compliance monitoring opted out' },
      { role: 'creative', adcp_version: '3.1', reason: 'Compliance monitoring opted out' },
    ]);
    expect(db.upsertBadge).not.toHaveBeenCalled();
    expect(db.getStoryboardStatuses).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('blocks partial storyboard fan-out after re-enable until a full-suite run completes', async () => {
    const db = makeDb({
      requalificationRequired: true,
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });

    const result = await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
    });

    expect(result).toEqual({ issued: [], revoked: [], degraded: [], unchanged: [] });
    expect(db.getStoryboardStatuses).not.toHaveBeenCalled();
    expect(db.upsertBadge).not.toHaveBeenCalled();
    expect(db.completeBadgeRequalification).not.toHaveBeenCalled();
  });

  it('opens the requalification gate only after fresh full-suite badge processing succeeds', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ workos_organization_id: 'org_member' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never);
    const db = makeDb({
      requalificationRequired: true,
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });

    await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      runId: 'fresh-full-suite',
    });

    expect(db.getStoryboardStatuses).toHaveBeenCalledWith(
      'https://example.com/mcp',
      { runId: 'fresh-full-suite' },
    );
    expect(db.upsertBadge).toHaveBeenCalled();
    expect(db.prepareBadgeRequalification).toHaveBeenCalledWith('https://example.com/mcp', '7');
    expect(db.completeBadgeRequalification).toHaveBeenCalledWith('https://example.com/mcp', '8');
  });

  it('keeps the gate closed when a fresh full-suite run earns no badge', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ workos_organization_id: 'org_member' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never);
    const db = makeDb({
      requalificationRequired: true,
      latestStatuses: [status('sales_broadcast_tv', 'failing')],
    });

    await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      runId: 'fresh-failing-full-suite',
    });

    expect(db.upsertBadge).not.toHaveBeenCalled();
    expect(db.completeBadgeRequalification).not.toHaveBeenCalled();
  });

  it('keeps the gate closed when the full-suite run has no eligible membership', async () => {
    queryMock.mockResolvedValueOnce({ rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] } as never);
    const db = makeDb({
      requalificationRequired: true,
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });

    await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      runId: 'fresh-full-suite-without-membership',
    });

    expect(db.completeBadgeRequalification).not.toHaveBeenCalled();
  });

  it('abandons a stale full-suite run when a newer transition supersedes its generation', async () => {
    const db = makeDb({ requalificationRequired: true });
    vi.mocked(db.prepareBadgeRequalification).mockResolvedValue(null);

    await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      runId: 'stale-full-suite',
    });

    expect(db.upsertBadge).not.toHaveBeenCalled();
    expect(db.completeBadgeRequalification).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('no-ops when the selected compliance target has no public badge version', async () => {
    const db = makeDb({});
    const result = await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      adcpVersions: [],
    });
    expect(result.issued).toHaveLength(0);
    expect(result.revoked).toHaveLength(0);
    expect(db.getStoryboardStatuses).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('full-suite runId path still processes badges when the authoritative run wrote zero storyboard rows', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ workos_organization_id: 'org_member' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never);

    const db = makeDb({
      existingBadges: [badge('media-buy')],
      latestStatuses: [],
    });

    const result = await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      runId: 'run-zero-storyboards',
    });

    expect(db.getStoryboardStatuses).toHaveBeenCalledWith('https://example.com/mcp', { runId: 'run-zero-storyboards' });
    expect(result.degraded.map(d => d.role)).toContain('media-buy');
  });

  it('reads ALL latest storyboard statuses from the canonical table — not just what one partial run touched', async () => {
    // Agent declared two specialisms across two roles. The OTHER storyboard
    // is still passing on disk; this run only retested the broadcast-tv
    // storyboard. We must read the full set so we don't degrade the
    // creative-ad-server badge as a side effect.
    queryMock.mockResolvedValueOnce({ rows: [{ workos_organization_id: 'org_member' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never);

    const db = makeDb({
      latestStatuses: [
        status('sales_broadcast_tv', 'passing'),
        status('creative_ad_server', 'passing'),
      ],
    });

    await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv', 'creative-ad-server'],
    });

    expect(db.getStoryboardStatuses).toHaveBeenCalledWith('https://example.com/mcp');
    // Both roles should be issued at the target public badge version — no
    // revoke of the role we didn't retest.
    expect(db.upsertBadge).toHaveBeenCalledTimes(2);
    expect(db.revokeBadge).not.toHaveBeenCalled();
  });

  it('keeps exact-role reconciliation byte-scoped to the selected role', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ workos_organization_id: 'org_member' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never);
    const creativeBadge = badge('creative', 'active', '3.0');
    const db = makeDb({
      existingBadges: [creativeBadge],
      latestStatuses: [
        status('sales_broadcast_tv', 'passing'),
        status('creative_ad_server', 'failing'),
      ],
    });

    await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv', 'creative-ad-server'],
      adcpVersions: ['3.0'],
      roles: ['media-buy'],
    });

    expect(db.upsertBadge).toHaveBeenCalledTimes(1);
    expect(vi.mocked(db.upsertBadge).mock.calls[0][0].role).toBe('media-buy');
    expect(db.degradeBadge).not.toHaveBeenCalled();
    expect(db.revokeBadge).not.toHaveBeenCalled();
  });

  it('keeps exact-role reconciliation scoped to the selected AdCP version', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ workos_organization_id: 'org_member' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never);
    const db = makeDb({
      existingBadges: [
        badge('media-buy', 'active', '3.0'),
        badge('media-buy', 'active', '3.1'),
      ],
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });

    await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      adcpVersions: ['3.1'],
      supportedVersions: ['3.1'],
      roles: ['media-buy'],
    });

    expect(db.revokeBadge).not.toHaveBeenCalled();
  });

  it('scopes storyboard reads to runId when full-suite callers provide one', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ workos_organization_id: 'org_member' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never);

    const db = makeDb({
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });

    await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      runId: 'run-full-suite',
    });

    expect(db.getStoryboardStatuses).toHaveBeenCalledWith('https://example.com/mcp', { runId: 'run-full-suite' });
  });

  it('passes undefined membershipOrgId when the org lookup returns no row, causing all badges to revoke', async () => {
    queryMock.mockResolvedValueOnce({ rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] } as never);

    const db = makeDb({
      existingBadges: [badge('media-buy')],
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });

    const result = await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
    });

    expect(result.revoked).toHaveLength(1);
    expect(result.revoked[0].reason).toBe('Membership lapsed');
  });

  it('keeps no-membership cleanup exact when a role-scoped selection refreshes', async () => {
    queryMock.mockResolvedValueOnce({ rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] } as never);
    const db = makeDb({
      existingBadges: [
        badge('media-buy', 'active', '3.0'),
        badge('creative', 'active', '3.0'),
        badge('media-buy', 'active', '3.1'),
      ],
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });

    const result = await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv', 'creative-ad-server'],
      adcpVersions: ['3.0'],
      roles: ['media-buy'],
    });

    expect(result.revoked).toEqual([{
      role: 'media-buy', reason: 'Membership lapsed', adcp_version: '3.0',
    }]);
    expect(db.revokeBadge).toHaveBeenCalledTimes(1);
  });

  it('revokes previously issued badges for versions no longer publicly badge-eligible', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ workos_organization_id: 'org_member' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never);

    const db = makeDb({
      existingBadges: [badge('media-buy', 'active', '4.0')],
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });

    const result = await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      adcpVersions: ['3.0'],
    });

    expect(result.revoked).toEqual([
      {
        role: 'media-buy',
        reason: 'AdCP 4.0 public badge issuance is not currently enabled',
        adcp_version: '4.0',
      },
    ]);
    expect(db.revokeBadge).toHaveBeenCalledWith(
      'https://example.com/mcp',
      'media-buy',
      '4.0',
      'AdCP 4.0 public badge issuance is not currently enabled',
      '0',
    );
  });

  it('revokes previously issued public badges for versions the agent no longer advertises', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ workos_organization_id: 'org_member' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never);

    const db = makeDb({
      existingBadges: [badge('media-buy', 'active', '3.1')],
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });

    const result = await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      adcpVersions: ['3.0'],
      supportedVersions: ['3.0'],
    });

    expect(result.revoked).toEqual([
      {
        role: 'media-buy',
        reason: 'Agent no longer advertises AdCP 3.1 support',
        adcp_version: '3.1',
      },
    ]);
    expect(db.revokeBadge).toHaveBeenCalledWith(
      'https://example.com/mcp',
      'media-buy',
      '3.1',
      'Agent no longer advertises AdCP 3.1 support',
      '0',
    );
  });

  it('guards capability-wide cleanup with the latest authoritative agent run', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ workos_organization_id: 'org_member' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never)
      .mockResolvedValueOnce({ rows: [{ profile: 'spec', revision: '7', spec_failure_since: null }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never);
    const db = makeDb({
      existingBadges: [badge('media-buy', 'active', '3.1')],
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });

    await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      runId: 'authoritative-run',
      adcpVersions: ['3.0'],
      supportedVersions: ['3.0'],
    });

    expect(db.revokeBadge).toHaveBeenCalledWith(
      'https://example.com/mcp',
      'media-buy',
      '3.1',
      'Agent no longer advertises AdCP 3.1 support',
      '0',
      {
        profile: 'spec',
        revision: '7',
        sourceRunId: 'authoritative-run',
        sourceRunScope: 'agent',
      },
    );
  });

  it('aggregates results across supported AdCP versions', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ workos_organization_id: 'org_member' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never);

    const db = makeDb({
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });

    const result = await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      adcpVersions: SUPPORTED_BADGE_VERSIONS,
    });

    expect(result.issued.map(i => i.adcp_version)).toEqual([...SUPPORTED_BADGE_VERSIONS]);
    expect((db.upsertBadge as ReturnType<typeof vi.fn>).mock.calls.map(call => call[0].adcp_version))
      .toEqual([...SUPPORTED_BADGE_VERSIONS]);
  });

  it('surfaces per-version persistence failures to durable refresh callers', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ workos_organization_id: 'org_member' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never);
    const db = makeDb({
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });
    vi.mocked(db.upsertBadge).mockRejectedValueOnce(new Error('simulated badge persistence failure'));

    await expect(runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      adcpVersions: ['3.0'],
      throwOnFailure: true,
    })).rejects.toMatchObject({
      code: 'badge_update_failed',
      message: 'Badge state could not be updated',
    });
  });

  it.each(['authorization_revoked', 'authorization_unavailable', 'authorization_provenance_missing', 'lease_lost'])(
    'preserves %s and stops badge fan-out immediately', async (code) => {
      queryMock.mockResolvedValueOnce({ rows: [{ workos_organization_id: 'org_member' }], rowCount: 1 } as never);
      const db = makeDb({ latestStatuses: [status('sales_broadcast_tv', 'passing')] });
      const accessFailure = Object.assign(new Error('Refresh access changed'), { code });
      vi.mocked(db.upsertBadge).mockRejectedValueOnce(accessFailure);

      await expect(runBadgeFanOut({
        complianceDb: db,
        agentUrl: 'https://example.com/mcp',
        declaredSpecialisms: ['sales-broadcast-tv'],
        adcpVersions: ['3.0', '3.1'],
        throwOnFailure: true,
      })).rejects.toBe(accessFailure);

      expect(db.upsertBadge).toHaveBeenCalledOnce();
      expect(db.completeBadgeRequalification).not.toHaveBeenCalled();
    },
  );
});

/**
 * Badge policy (adcp#9701): a run that skipped any step for lack of a
 * credential is graded and published, but never awards, renews or upgrades a
 * badge. Every badge path hands runBadgeFanOut the stored run it draws on.
 */
describe('runBadgeFanOut for a run that skipped steps for lack of a credential', () => {
  beforeEach(() => queryMock.mockReset());

  const member = () => queryMock.mockResolvedValueOnce(
    { rows: [{ workos_organization_id: 'org_member' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never,
  );
  /** The stored mixed run: graded passing, with the hosted badge-withheld notice. */
  const mixedRun = {
    id: 'mixed-anonymous-run',
    notices_json: [{ severity: 'warning', code: 'needs_credentials', message: BADGE_WITHHELD_NEEDS_CREDENTIALS_MESSAGE }],
  };
  /** The same run as an older row would hold it: only the SDK's own notice. */
  const sdkNoticeRun = {
    id: 'mixed-anonymous-run',
    notices_json: [{ severity: 'info', code: 'needs_credentials', message: 'Some calls were not graded.' }],
  };
  const fanOut = (db: ComplianceDatabase, sourceRun: { id: string; notices_json: unknown[] } | null) => runBadgeFanOut({
    complianceDb: db,
    agentUrl: 'https://example.com/mcp',
    declaredSpecialisms: ['sales-broadcast-tv'],
    runId: sourceRun?.id ?? 'credentialed-run',
    adcpVersions: ['3.0'],
    sourceRun: sourceRun as never,
  });

  it.each([
    ['the hosted badge-withheld notice', mixedRun],
    ["the SDK's needs_credentials notice", sdkNoticeRun],
  ])('awards no badge on a passing mixed run carrying %s', async (_label, run) => {
    member();
    const db = makeDb({ latestStatuses: [status('sales_broadcast_tv', 'passing')] });

    const result = await fanOut(db, run);

    expect(db.upsertBadge).not.toHaveBeenCalled();
    expect(result.issued).toEqual([]);
    expect(result.withheld).toEqual([{ role: 'media-buy', adcp_version: '3.0' }]);
  });

  it('does not renew an existing active badge: no re-signed token, no new evidence, no degrade', async () => {
    member();
    const db = makeDb({
      existingBadges: [badge('media-buy', 'active', '3.0')],
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });

    const result = await fanOut(db, mixedRun);

    expect(db.upsertBadge).not.toHaveBeenCalled();
    expect(db.degradeBadge).not.toHaveBeenCalled();
    expect(db.revokeBadge).not.toHaveBeenCalled();
    expect(result.unchanged).toEqual([{ role: 'media-buy', adcp_version: '3.0' }]);
    expect(result.withheld).toEqual([{ role: 'media-buy', adcp_version: '3.0' }]);
  });

  it('does not restore a degraded badge, and does not revoke it either', async () => {
    member();
    const db = makeDb({
      existingBadges: [badge('media-buy', 'degraded', '3.0')],
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });

    await fanOut(db, mixedRun);

    expect(db.upsertBadge).not.toHaveBeenCalled();
    expect(db.revokeBadge).not.toHaveBeenCalled();
  });

  it('still degrades a badge whose storyboards fail on the same run', async () => {
    member();
    const db = makeDb({
      existingBadges: [badge('media-buy', 'active', '3.0')],
      latestStatuses: [status('sales_broadcast_tv', 'failing')],
    });

    const result = await fanOut(db, mixedRun);

    expect(db.upsertBadge).not.toHaveBeenCalled();
    expect(db.degradeBadge).toHaveBeenCalledOnce();
    expect(result.degraded).toEqual([{ role: 'media-buy', adcp_version: '3.0' }]);
  });

  it('keeps the requalification gate closed', async () => {
    member();
    const db = makeDb({ requalificationRequired: true, latestStatuses: [status('sales_broadcast_tv', 'passing')] });

    await fanOut(db, mixedRun);

    expect(db.upsertBadge).not.toHaveBeenCalled();
    expect(db.completeBadgeRequalification).not.toHaveBeenCalled();
  });

  it('awards the badge on a fully served run: the gate does not over-fire', async () => {
    member();
    const db = makeDb({ latestStatuses: [status('sales_broadcast_tv', 'passing')] });

    const result = await fanOut(db, { id: 'served-anonymous-run', notices_json: [{ severity: 'info', code: 'deprecated_field', message: 'x' }] });

    expect(db.upsertBadge).toHaveBeenCalledOnce();
    expect(result.issued).toEqual([{ role: 'media-buy', specialisms: ['sales-broadcast-tv'], adcp_version: '3.0' }]);
    expect(result.withheld).toBeUndefined();
  });

  it('renews an existing badge on a credentialed run', async () => {
    member();
    const db = makeDb({
      existingBadges: [badge('media-buy', 'active', '3.0')],
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });

    const result = await fanOut(db, { id: 'credentialed-run', notices_json: [] });

    expect(db.upsertBadge).toHaveBeenCalledOnce();
    expect(result.unchanged).toEqual([{ role: 'media-buy', adcp_version: '3.0' }]);
    expect(result.withheld).toBeUndefined();
  });

  it('reads the not-graded headline notice as withheld too (defence in depth; such runs never fan out)', async () => {
    member();
    const db = makeDb({ latestStatuses: [status('sales_broadcast_tv', 'passing')] });

    await fanOut(db, {
      id: 'not-graded-run',
      notices_json: [{ severity: 'warning', code: 'needs_credentials', message: NEEDS_CREDENTIALS_HEADLINE }],
    });

    expect(db.upsertBadge).not.toHaveBeenCalled();
  });
});

describe('runBadgeFanOut over evidence combined from several runs (no run id)', () => {
  beforeEach(() => queryMock.mockReset());

  const member = () => queryMock.mockResolvedValueOnce(
    { rows: [{ workos_organization_id: 'org_member' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never,
  );
  /** An earlier full run that skipped steps for lack of a credential. */
  const withheldRun = {
    id: '00000000-0000-4000-8000-000000000001',
    notices_json: [{ severity: 'warning', code: 'needs_credentials', message: BADGE_WITHHELD_NEEDS_CREDENTIALS_MESSAGE }],
  };
  /** A later clean run filtered to some tracks. */
  const cleanFilteredRun = { id: '00000000-0000-4000-8000-000000000002', notices_json: [] };
  const anotherCleanRun = { id: '00000000-0000-4000-8000-000000000003', notices_json: [] };
  const fanOut = (db: ComplianceDatabase) => runBadgeFanOut({
    complianceDb: db,
    agentUrl: 'https://example.com/mcp',
    declaredSpecialisms: ['sales-broadcast-tv', 'creative-ad-server'],
    runId: null,
    adcpVersions: ['3.0'],
    sourceRun: cleanFilteredRun as never,
  });

  it('does not award a role whose evidence comes from an earlier withheld run, but awards one evidenced only by clean runs', async () => {
    member();
    const db = makeDb({
      latestStatuses: [
        // media-buy's storyboard was last graded by the withheld run.
        status('sales_broadcast_tv', 'passing', withheldRun.id),
        // creative's storyboard was re-graded by the clean filtered run.
        status('creative_ad_server', 'passing', cleanFilteredRun.id),
      ],
      runs: [withheldRun, cleanFilteredRun],
    });

    const result = await fanOut(db);

    // Looked up by run id alone: a run stored under an older spelling of the
    // agent's URL still counts.
    expect(db.getComplianceRunNotices).toHaveBeenCalledWith(
      expect.arrayContaining([withheldRun.id, cleanFilteredRun.id]),
    );
    expect(result.issued).toEqual([
      { role: 'creative', specialisms: ['creative-ad-server'], adcp_version: '3.0' },
    ]);
    expect(result.withheld).toEqual([{ role: 'media-buy', adcp_version: '3.0' }]);
    expect((db as any)._upserts.map((b: any) => b.role)).toEqual(['creative']);
  });

  it('neither renews nor restores an existing badge of a role partly evidenced by a withheld run', async () => {
    member();
    const db = makeDb({
      existingBadges: [badge('media-buy', 'active', '3.0'), badge('creative', 'degraded', '3.0')],
      latestStatuses: [
        status('sales_broadcast_tv', 'passing', cleanFilteredRun.id),
        status('creative_ad_server', 'passing', withheldRun.id),
      ],
      runs: [withheldRun, cleanFilteredRun],
    });

    const result = await fanOut(db);

    expect((db as any)._upserts.map((b: any) => b.role)).toEqual(['media-buy']);
    expect(db.revokeBadge).not.toHaveBeenCalled();
    expect(db.degradeBadge).not.toHaveBeenCalled();
    expect(result.withheld).toEqual([{ role: 'creative', adcp_version: '3.0' }]);
  });

  it('awards every role when all contributing runs are clean', async () => {
    member();
    const db = makeDb({
      latestStatuses: [
        status('sales_broadcast_tv', 'passing', anotherCleanRun.id),
        status('creative_ad_server', 'passing', cleanFilteredRun.id),
      ],
      runs: [anotherCleanRun, cleanFilteredRun],
    });

    const result = await fanOut(db);

    expect(result.issued.map(b => b.role).sort()).toEqual(['creative', 'media-buy']);
    expect(result.withheld).toBeUndefined();
  });

  it('still degrades a failing role whatever run its evidence came from', async () => {
    member();
    const db = makeDb({
      existingBadges: [badge('media-buy', 'active', '3.0')],
      latestStatuses: [status('sales_broadcast_tv', 'failing', withheldRun.id)],
      runs: [withheldRun],
    });

    const result = await fanOut(db);

    expect(db.upsertBadge).not.toHaveBeenCalled();
    expect(result.degraded).toEqual([{ role: 'media-buy', adcp_version: '3.0' }]);
  });

  it('does not look up other runs when a run id scopes the evidence to one run', async () => {
    member();
    const db = makeDb({
      latestStatuses: [status('sales_broadcast_tv', 'passing', cleanFilteredRun.id)],
      runs: [cleanFilteredRun],
    });

    await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      runId: cleanFilteredRun.id,
      adcpVersions: ['3.0'],
      sourceRun: cleanFilteredRun as never,
    });

    expect(db.getComplianceRunNotices).not.toHaveBeenCalled();
    expect(db.upsertBadge).toHaveBeenCalledOnce();
  });
});

describe('runBadgeFanOut renewal time', () => {
  beforeEach(() => queryMock.mockReset());

  it('stamps a renewal with the source run\'s test time, not the write time', async () => {
    queryMock.mockResolvedValueOnce(
      { rows: [{ workos_organization_id: 'org_member' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as never,
    );
    const db = makeDb({
      existingBadges: [badge('media-buy', 'active', '3.0')],
      latestStatuses: [status('sales_broadcast_tv', 'passing')],
    });
    const testedAt = new Date('2026-12-01T00:00:00.000Z');

    await runBadgeFanOut({
      complianceDb: db,
      agentUrl: 'https://example.com/mcp',
      declaredSpecialisms: ['sales-broadcast-tv'],
      runId: 'source-run',
      adcpVersions: ['3.0'],
      sourceRun: { id: 'source-run', notices_json: [], tested_at: testedAt } as never,
    });

    expect((db as any)._upserts).toEqual([expect.objectContaining({ evidence_at: testedAt })]);
  });
});

describe('expireStaleBadges', () => {
  function sweepDb(opts: {
    agents: string[];
    expired?: Record<string, {
      degraded: Array<{ role: BadgeRole; adcp_version: string }>;
      revoked: Array<{ role: BadgeRole; adcp_version: string; reason: string }>;
    } | Error>;
  }) {
    return {
      listAgentsWithStaleBadges: vi.fn().mockResolvedValue(opts.agents),
      expireStaleBadges: vi.fn().mockImplementation((agentUrl: string) => {
        const outcome = opts.expired?.[agentUrl] ?? { degraded: [], revoked: [] };
        return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
      }),
    } as unknown as ComplianceDatabase;
  }

  it('uses the 30-day renewal window and 48-hour degraded grace, and reports only what changed', async () => {
    const db = sweepDb({
      agents: ['https://a.example/mcp', 'https://b.example/mcp'],
      expired: {
        'https://a.example/mcp': {
          degraded: [{ role: 'media-buy', adcp_version: '3.0' }],
          revoked: [{ role: 'creative', adcp_version: '3.1', reason: BADGE_NOT_RENEWED_REASON }],
        },
      },
    });

    const result = await expireStaleBadges({ complianceDb: db });

    expect(db.listAgentsWithStaleBadges).toHaveBeenCalledWith({
      renewalWindowDays: BADGE_RENEWAL_WINDOW_DAYS,
      degradedGraceHours: BADGE_DEGRADED_GRACE_HOURS,
      limit: 200,
    });
    expect(BADGE_RENEWAL_WINDOW_DAYS).toBe(30);
    expect(BADGE_DEGRADED_GRACE_HOURS).toBe(48);
    expect(db.expireStaleBadges).toHaveBeenCalledWith('https://a.example/mcp', {
      renewalWindowDays: 30,
      degradedGraceHours: 48,
      revocationReason: BADGE_NOT_RENEWED_REASON,
      notGradedRevocationReason: BADGE_NOT_GRADED_REVOCATION_REASON,
    });
    expect(result).toEqual({
      agents: 2,
      failed: 0,
      changes: [{
        agentUrl: 'https://a.example/mcp',
        degraded: [{ role: 'media-buy', adcp_version: '3.0' }],
        revoked: [{ role: 'creative', adcp_version: '3.1', reason: BADGE_NOT_RENEWED_REASON }],
      }],
    });
    expect(BADGE_NOT_RENEWED_REASON).toBe(
      'Badge not renewed in 30 days: run a check with a saved credential to renew it',
    );
  });

  it('reports each revocation with the reason the database recorded for it', async () => {
    // A badge a not-graded run degraded is revoked by the same sweep once its
    // 48-hour grace ends, with its own reason, beside one no run renewed.
    const db = sweepDb({
      agents: ['https://a.example/mcp'],
      expired: {
        'https://a.example/mcp': {
          degraded: [],
          revoked: [
            { role: 'media-buy', adcp_version: '3.1', reason: BADGE_NOT_GRADED_REVOCATION_REASON },
            { role: 'creative', adcp_version: '3.0', reason: BADGE_NOT_RENEWED_REASON },
          ],
        },
      },
    });

    const result = await expireStaleBadges({ complianceDb: db });

    expect(result.changes).toEqual([{
      agentUrl: 'https://a.example/mcp',
      degraded: [],
      revoked: [
        { role: 'media-buy', adcp_version: '3.1', reason: BADGE_NOT_GRADED_REVOCATION_REASON },
        { role: 'creative', adcp_version: '3.0', reason: BADGE_NOT_RENEWED_REASON },
      ],
    }]);
  });

  it('words the not-graded grace like a failing run, with the credential guidance', () => {
    expect(BADGE_NOT_GRADED_DEGRADED_REASON).toBe(
      'Not graded: the agent refused calls made without signing in. To keep the badge, save a credential '
        + 'for this agent, or allow anonymous calls on sandbox accounts, so a passing check can restore it',
    );
    expect(BADGE_NOT_GRADED_REVOCATION_REASON).toBe(
      'Not graded for 48+ hours: the agent refused calls made without signing in. Save a credential for '
        + 'this agent, or allow anonymous calls on sandbox accounts, to earn it again',
    );
  });

  it("keeps sweeping after one agent's expiry fails", async () => {
    const db = sweepDb({
      agents: ['https://broken.example/mcp', 'https://ok.example/mcp'],
      expired: {
        'https://broken.example/mcp': new Error('deadlock detected'),
        'https://ok.example/mcp': { degraded: [{ role: 'signals', adcp_version: '3.0' }], revoked: [] },
      },
    });

    const result = await expireStaleBadges({ complianceDb: db });

    expect(result.failed).toBe(1);
    expect(result.changes.map(change => change.agentUrl)).toEqual(['https://ok.example/mcp']);
  });
});
