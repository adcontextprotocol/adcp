import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { closeDatabase, initializeDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { ComplianceDatabase, type RecordComplianceRunInput } from '../../src/db/compliance-db.js';
import {
  BADGE_DEGRADED_GRACE_HOURS,
  BADGE_LINE_REGRADE_AFTER_DAYS,
  BADGE_LINE_REGRADE_RETRY_HOURS,
  BADGE_NOT_RENEWED_REASON,
  BADGE_RENEWAL_WINDOW_DAYS,
  runBadgeFanOut,
} from '../../src/services/badge-issuance.js';

const REGRADE = { afterDays: BADGE_LINE_REGRADE_AFTER_DAYS, retryHours: BADGE_LINE_REGRADE_RETRY_HOURS };
const SWEEP = {
  renewalWindowDays: BADGE_RENEWAL_WINDOW_DAYS,
  degradedGraceHours: BADGE_DEGRADED_GRACE_HOURS,
  revocationReason: BADGE_NOT_RENEWED_REASON,
};
const TABLES = [
  'agent_compliance_step_diagnostics', 'agent_storyboard_status', 'agent_verification_badges',
  'agent_compliance_status', 'agent_compliance_runs', 'agent_registry_metadata',
];
const PROFILE = { specialisms: ['sales-broadcast-tv'], adcp_supported_versions: ['3.0', '3.1'] };

/**
 * A heartbeat grades one AdCP line per run, so a badge held on another line
 * is renewed only when the heartbeat re-grades that line. These cover the
 * scheduler's choice of lines and what each re-grade outcome does to the
 * badges, against the real schema.
 */
describe.skipIf(!process.env.DATABASE_URL)('badge line re-grades', () => {
  let pool: Pool;
  const db = new ComplianceDatabase();
  const agentUrls: string[] = [];
  const orgIds: string[] = [];

  beforeAll(async () => {
    pool = initializeDatabase({ connectionString: process.env.DATABASE_URL });
    await runMigrations();
  }, 180_000);

  afterAll(async () => {
    if (agentUrls.length > 0) {
      for (const table of TABLES) {
        // Table names are fixed test constants, never request data.
        await pool.query(`DELETE FROM ${table} WHERE agent_url = ANY($1::text[])`, [agentUrls]);
      }
    }
    if (orgIds.length > 0) {
      await pool.query('DELETE FROM member_profiles WHERE workos_organization_id = ANY($1::text[])', [orgIds]);
      await pool.query('DELETE FROM organizations WHERE workos_organization_id = ANY($1::text[])', [orgIds]);
    }
    await closeDatabase();
  });

  /** A member agent holding a media-buy badge on each line, renewed the given number of days ago. */
  async function agentHolding(renewedDaysAgo: Record<string, number>) {
    const agentUrl = `https://${randomUUID()}.badge-line-regrade.example/mcp`;
    const orgId = `org_badge_line_regrade_${randomUUID()}`;
    agentUrls.push(agentUrl);
    orgIds.push(orgId);
    await pool.query(
      `INSERT INTO organizations (workos_organization_id, name, membership_tier, subscription_status)
       VALUES ($1, 'Badge line re-grade test', 'company_standard', 'active')`,
      [orgId],
    );
    await pool.query(
      `INSERT INTO member_profiles (workos_organization_id, display_name, slug, agents) VALUES ($1, $2, $3, $4::jsonb)`,
      [orgId, 'Badge line re-grade test', `badge-line-regrade-${randomUUID()}`, JSON.stringify([{ url: agentUrl }])],
    );
    await db.upsertRegistryMetadata(agentUrl, { lifecycle_stage: 'production' });
    for (const [line, days] of Object.entries(renewedDaysAgo)) {
      const badge = await db.upsertBadge({
        agent_url: agentUrl, role: 'media-buy', adcp_version: line,
        verified_specialisms: ['sales-broadcast-tv'], membership_org_id: orgId,
      });
      expect(badge?.status).toBe('active');
      await pool.query(
        `UPDATE agent_verification_badges SET renewed_at = NOW() - make_interval(days => $3::int)
         WHERE agent_url = $1 AND adcp_version = $2`,
        [agentUrl, line, days],
      );
    }
    return agentUrl;
  }

  function runOn(agentUrl: string, line: string, overrides: Partial<RecordComplianceRunInput> = {}): RecordComplianceRunInput {
    return {
      agent_url: agentUrl, lifecycle_stage: 'production', overall_status: 'passing',
      requested_compliance_target: line, adcp_version: `${line}.9`,
      tracks_json: [{ track: 'core', status: 'pass', scenario_count: 1, passed_count: 1, duration_ms: 1 }],
      tracks_passed: 1, tracks_failed: 0, tracks_skipped: 0, tracks_partial: 0,
      triggered_by: 'heartbeat', dry_run: false, completeness: 'complete', is_authoritative: true,
      replace_storyboard_statuses: true,
      storyboard_statuses: [{ storyboard_id: 'sales_broadcast_tv', status: 'passing', steps_passed: 3, steps_total: 3 }],
      agent_profile_json: PROFILE, notices_json: [],
      ...overrides,
    };
  }

  /** Record a run on a line, optionally back-dated. */
  async function recordRun(agentUrl: string, line: string, options: {
    daysAgo?: number;
    hoursAgo?: number;
    overrides?: Partial<RecordComplianceRunInput>;
  } = {}) {
    const recorded = await db.recordComplianceRun(runOn(agentUrl, line, options.overrides));
    const hoursAgo = (options.daysAgo ?? 0) * 24 + (options.hoursAgo ?? 0);
    if (hoursAgo > 0) {
      await pool.query(
        `UPDATE agent_compliance_runs SET tested_at = NOW() - make_interval(hours => $2::int) WHERE id = $1`,
        [recorded.run.id, hoursAgo],
      );
    }
    return recorded;
  }

  /** The lines the scheduler would re-grade for this agent on its next heartbeat. */
  async function dueLines(agentUrl: string): Promise<string[] | undefined> {
    // Recording a run advances the cadence; make the agent due again.
    await pool.query(
      `UPDATE agent_registry_metadata SET next_compliance_check_at = NULL, compliance_lock_until = NULL
       WHERE agent_url = $1`,
      [agentUrl],
    );
    const due = await db.getAgentsDueForCheck(100_000, REGRADE);
    return due.find(agent => agent.agent_url === agentUrl)?.badge_regrade_lines;
  }

  async function badges(agentUrl: string) {
    const result = await pool.query(
      `SELECT adcp_version, status, renewed_at FROM agent_verification_badges
       WHERE agent_url = $1 ORDER BY adcp_version`,
      [agentUrl],
    );
    return Object.fromEntries(result.rows.map(row => [row.adcp_version as string, {
      status: row.status as string,
      renewed_at: row.renewed_at as Date,
    }]));
  }

  const ageDays = (at: Date) => (Date.now() - at.getTime()) / 86_400_000;

  function fanOutOn(agentUrl: string, line: string, run: Awaited<ReturnType<ComplianceDatabase['recordComplianceRun']>>['run']) {
    return runBadgeFanOut({
      complianceDb: db, agentUrl, declaredSpecialisms: PROFILE.specialisms, runId: run.id,
      adcpVersions: [line], supportedVersions: PROFILE.adcp_supported_versions, sourceRun: run,
    });
  }

  it('schedules a re-grade of an older held line before its badge reaches 30 days unrenewed', async () => {
    const agentUrl = await agentHolding({ '3.0': 20, '3.1': 1 });
    await recordRun(agentUrl, '3.0', { daysAgo: 20 });
    await recordRun(agentUrl, '3.1', { hoursAgo: 1 });

    // Renewed and graded 20 days ago: not due yet.
    expect(await dueLines(agentUrl)).toEqual([]);

    // Past the re-grade line, nine days before the badge would lapse.
    await pool.query(
      `UPDATE agent_verification_badges SET renewed_at = NOW() - INTERVAL '22 days'
       WHERE agent_url = $1 AND adcp_version = '3.0'`,
      [agentUrl],
    );
    expect(await dueLines(agentUrl)).toEqual(['3.0']);
  });

  it('never schedules a line the agent holds no badge on, or holds only a revoked badge on', async () => {
    const agentUrl = await agentHolding({ '3.1': 25, '3.2': 1 });
    // Old runs on lines with no badge, and nothing recent on them.
    await recordRun(agentUrl, '3.0', { daysAgo: 60 });
    await recordRun(agentUrl, '3.3', { daysAgo: 60 });
    await recordRun(agentUrl, '3.2', { hoursAgo: 1 });
    expect(await dueLines(agentUrl)).toEqual(['3.1']);

    await db.revokeBadge(agentUrl, 'media-buy', '3.1', 'test revocation');
    expect(await dueLines(agentUrl)).toEqual([]);
  });

  it('orders due lines most stale first, and keeps a degraded badge in the schedule', async () => {
    const agentUrl = await agentHolding({ '3.0': 23, '3.1': 26, '3.2': 1 });
    await recordRun(agentUrl, '3.2', { hoursAgo: 1 });
    expect(await db.degradeBadge(agentUrl, 'media-buy', '3.1')).toBe(true);

    expect(await dueLines(agentUrl)).toEqual(['3.1', '3.0']);
  });

  it('picks up a badge in the first-deploy grace well inside its window', async () => {
    // The migration measured this badge's 30 days from the deploy (renewed_at
    // is now), but nothing has graded its line for months.
    const agentUrl = await agentHolding({ '3.0': 0, '3.1': 0 });
    await recordRun(agentUrl, '3.0', { daysAgo: 95 });
    await recordRun(agentUrl, '3.1', { hoursAgo: 1 });

    // Due on the agent's first heartbeat after the deploy, not 21 days later.
    expect(await dueLines(agentUrl)).toEqual(['3.0']);

    // A complete authoritative run on the line, passing or not, takes it out
    // of the schedule until the badge itself nears expiry.
    await recordRun(agentUrl, '3.0', {
      daysAgo: 4,
      overrides: { overall_status: 'failing' },
    });
    expect(await dueLines(agentUrl)).toEqual([]);
  });

  it('spaces attempts on a line that keeps failing to renew, whatever the outcome', async () => {
    const agentUrl = await agentHolding({ '3.0': 24, '3.1': 1 });
    await recordRun(agentUrl, '3.1', { hoursAgo: 1 });
    expect(await dueLines(agentUrl)).toEqual(['3.0']);

    // The re-grade could not finish: audit-only evidence, no verdict.
    await recordRun(agentUrl, '3.0', {
      hoursAgo: 10,
      overrides: { completeness: 'not_completed', is_authoritative: false, overall_status: 'failing', storyboard_statuses: [] },
    });
    expect(await dueLines(agentUrl)).toEqual([]);

    await pool.query(
      `UPDATE agent_compliance_runs SET tested_at = NOW() - make_interval(hours => $2::int)
       WHERE agent_url = $1 AND completeness = 'not_completed'`,
      [agentUrl, BADGE_LINE_REGRADE_RETRY_HOURS + 1],
    );
    expect(await dueLines(agentUrl)).toEqual(['3.0']);
  });

  it('a passing re-grade renews that line only, as of the run', async () => {
    const agentUrl = await agentHolding({ '3.0': 24, '3.1': 2 });
    const before = await badges(agentUrl);

    const regrade = await recordRun(agentUrl, '3.0');
    const result = await fanOutOn(agentUrl, '3.0', regrade.run);

    expect(result.revoked).toEqual([]);
    expect(result.degraded).toEqual([]);
    const after = await badges(agentUrl);
    expect(after['3.0'].status).toBe('active');
    expect(after['3.0'].renewed_at.getTime()).toBe(new Date(regrade.run.tested_at).getTime());
    // The 3.1 badge was not graded and keeps its renewal time.
    expect(after['3.1']).toEqual(before['3.1']);
    expect(await dueLines(agentUrl)).not.toContain('3.0');
  });

  it('a failing re-grade degrades that line only, and does not renew it', async () => {
    const agentUrl = await agentHolding({ '3.0': 24, '3.1': 2 });
    const before = await badges(agentUrl);

    const regrade = await recordRun(agentUrl, '3.0', {
      overrides: {
        overall_status: 'failing',
        storyboard_statuses: [{ storyboard_id: 'sales_broadcast_tv', status: 'failing', steps_passed: 1, steps_total: 3 }],
      },
    });
    const result = await fanOutOn(agentUrl, '3.0', regrade.run);

    expect(result.degraded).toEqual([{ role: 'media-buy', adcp_version: '3.0' }]);
    const after = await badges(agentUrl);
    expect(after['3.0'].status).toBe('degraded');
    expect(after['3.0'].renewed_at).toEqual(before['3.0'].renewed_at);
    expect(after['3.1']).toEqual(before['3.1']);
  });

  it('an unreachable or unsupported line renews nothing, and the sweep expires the badge later', async () => {
    const agentUrl = await agentHolding({ '3.0': 24, '3.1': 2 });
    const before = await badges(agentUrl);

    // What the heartbeat records when a re-grade throws (unreachable, failed
    // version negotiation): audit-only evidence with no badge fan-out.
    await recordRun(agentUrl, '3.0', {
      overrides: {
        completeness: 'not_completed', is_authoritative: false, overall_status: 'failing',
        headline: 'Unreachable: connect ECONNREFUSED', storyboard_statuses: [], tracks_json: [],
      },
    });
    expect((await badges(agentUrl))['3.0']).toEqual(before['3.0']);

    // A line the agent no longer advertises is never re-graded at all. Either
    // way the badge reaches the end of its renewal window unrenewed.
    await pool.query(
      `UPDATE agent_verification_badges SET renewed_at = NOW() - INTERVAL '31 days'
       WHERE agent_url = $1 AND adcp_version = '3.0'`,
      [agentUrl],
    );
    expect(await db.expireStaleBadges(agentUrl, SWEEP)).toEqual({
      degraded: [{ role: 'media-buy', adcp_version: '3.0' }],
      revoked: [],
    });
    expect((await badges(agentUrl))['3.1'].status).toBe('active');
  });

  it('computes no lines for an agent rebuilding its badges after re-enabling monitoring', async () => {
    const agentUrl = await agentHolding({ '3.0': 25 });
    await pool.query(
      `UPDATE agent_registry_metadata SET badge_requalification_required = TRUE WHERE agent_url = $1`,
      [agentUrl],
    );
    expect(await dueLines(agentUrl)).toEqual([]);
  });

  it('computes no lines when the caller does not ask for them', async () => {
    const agentUrl = await agentHolding({ '3.0': 25 });
    await pool.query(
      `UPDATE agent_registry_metadata SET next_compliance_check_at = NULL WHERE agent_url = $1`,
      [agentUrl],
    );
    const due = await db.getAgentsDueForCheck(100_000);
    expect(due.find(agent => agent.agent_url === agentUrl)?.badge_regrade_lines).toEqual([]);
  });

  it('never selects an agent whose suite holds the heartbeat lock, re-grade due or not', async () => {
    const agentUrl = await agentHolding({ '3.0': 25 });
    expect(await dueLines(agentUrl)).toEqual(['3.0']);
    await pool.query(
      `UPDATE agent_registry_metadata SET compliance_lock_until = NOW() + INTERVAL '1 hour' WHERE agent_url = $1`,
      [agentUrl],
    );
    const due = await db.getAgentsDueForCheck(100_000, REGRADE);
    expect(due.some(agent => agent.agent_url === agentUrl)).toBe(false);
  });
});
