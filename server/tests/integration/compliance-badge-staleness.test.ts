import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { closeDatabase, initializeDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { ComplianceDatabase, type RecordComplianceRunInput } from '../../src/db/compliance-db.js';
import { NEEDS_CREDENTIALS_HEADLINE } from '../../src/compliance/auth-refusal.js';
import {
  BADGE_DEGRADED_GRACE_HOURS,
  BADGE_NOT_GRADED_REVOCATION_REASON,
  BADGE_NOT_RENEWED_REASON,
  BADGE_RENEWAL_WINDOW_DAYS,
  expireStaleBadges,
} from '../../src/services/badge-issuance.js';

const SWEEP = {
  renewalWindowDays: BADGE_RENEWAL_WINDOW_DAYS,
  degradedGraceHours: BADGE_DEGRADED_GRACE_HOURS,
  revocationReason: BADGE_NOT_RENEWED_REASON,
  notGradedRevocationReason: BADGE_NOT_GRADED_REVOCATION_REASON,
};

/** An anonymous run the agent refused, published as not graded. */
function notGradedRun(agentUrl: string): RecordComplianceRunInput {
  return {
    agent_url: agentUrl, lifecycle_stage: 'production', overall_status: 'failing',
    requested_compliance_target: '3.1', adcp_version: '3.1.20', headline: NEEDS_CREDENTIALS_HEADLINE,
    tracks_json: [], tracks_passed: 0, tracks_failed: 0, tracks_skipped: 0, tracks_partial: 0,
    dry_run: false, completeness: 'complete', is_authoritative: false, not_graded_reason: 'needs_credentials',
    notices_json: [{ severity: 'warning', code: 'needs_credentials', message: NEEDS_CREDENTIALS_HEADLINE }],
  };
}

/** A complete, authoritative graded run. */
function gradedRun(agentUrl: string, overall_status: 'passing' | 'failing'): RecordComplianceRunInput {
  return {
    agent_url: agentUrl, lifecycle_stage: 'production', overall_status,
    requested_compliance_target: '3.1', adcp_version: '3.1.20',
    tracks_json: [], tracks_passed: 0, tracks_failed: 0, tracks_skipped: 0, tracks_partial: 0,
    dry_run: false, completeness: 'complete', is_authoritative: true, notices_json: [],
  };
}

describe.skipIf(!process.env.DATABASE_URL)('stale badge expiry', () => {
  let pool: Pool;
  const db = new ComplianceDatabase();
  const agentUrls: string[] = [];

  beforeAll(async () => {
    pool = initializeDatabase({
      connectionString: process.env.DATABASE_URL || 'postgresql://adcp:localdev@localhost:5432/adcp_test',
    });
    await runMigrations();
  });

  afterAll(async () => {
    if (agentUrls.length > 0) {
      for (const table of ['agent_storyboard_status', 'agent_verification_badges', 'agent_compliance_status',
        'agent_compliance_runs', 'agent_registry_metadata']) {
        // Table names are fixed test constants, never request data.
        await pool.query(`DELETE FROM ${table} WHERE agent_url = ANY($1::text[])`, [agentUrls]);
      }
    }
    await closeDatabase();
  });

  async function agentWithBadge(options: { renewedDaysAgo: number; role?: 'media-buy' | 'creative'; optedOut?: boolean }) {
    const agentUrl = `https://${randomUUID()}.badge-staleness.example/mcp`;
    agentUrls.push(agentUrl);
    await pool.query(
      `INSERT INTO agent_registry_metadata (agent_url, compliance_opt_out, badge_requalification_required)
       VALUES ($1, FALSE, FALSE)`,
      [agentUrl],
    );
    const issued = await db.upsertBadge({
      agent_url: agentUrl,
      role: options.role ?? 'media-buy',
      adcp_version: '3.1',
      verified_specialisms: ['sales-broadcast-tv'],
    });
    expect(issued?.status).toBe('active');
    await setRenewedDaysAgo(agentUrl, options.renewedDaysAgo);
    if (options.optedOut) {
      // Bypass setComplianceOptOut, which would revoke the badge itself, to
      // prove the sweep leaves an opted-out agent's rows to that flow.
      await pool.query(
        `UPDATE agent_registry_metadata SET compliance_opt_out = TRUE WHERE agent_url = $1`,
        [agentUrl],
      );
    }
    return agentUrl;
  }

  async function setRenewedDaysAgo(agentUrl: string, days: number) {
    await pool.query(
      `UPDATE agent_verification_badges
       SET renewed_at = NOW() - make_interval(days => $2::int)
       WHERE agent_url = $1`,
      [agentUrl, days],
    );
  }

  async function setDegradedHoursAgo(agentUrl: string, hours: number) {
    await pool.query(
      `UPDATE agent_verification_badges
       SET degraded_at = NOW() - make_interval(hours => $2::int)
       WHERE agent_url = $1`,
      [agentUrl, hours],
    );
  }

  async function badgeRow(agentUrl: string) {
    const result = await pool.query(
      `SELECT status, degraded_at, revoked_at, revocation_reason, renewed_at, verified_at
       FROM agent_verification_badges WHERE agent_url = $1`,
      [agentUrl],
    );
    expect(result.rowCount).toBe(1);
    return result.rows[0] as {
      status: string;
      degraded_at: Date | null;
      revoked_at: Date | null;
      revocation_reason: string | null;
      renewed_at: Date;
      verified_at: Date;
    };
  }

  it('stamps renewed_at on issue and on every renewal', async () => {
    const agentUrl = await agentWithBadge({ renewedDaysAgo: 10 });
    const before = await badgeRow(agentUrl);
    expect(Date.now() - before.renewed_at.getTime()).toBeGreaterThan(9 * 86_400_000);

    await db.upsertBadge({
      agent_url: agentUrl,
      role: 'media-buy',
      adcp_version: '3.1',
      verified_specialisms: ['sales-broadcast-tv'],
    });

    const after = await badgeRow(agentUrl);
    expect(after.status).toBe('active');
    expect(Date.now() - after.renewed_at.getTime()).toBeLessThan(60_000);
  });

  it('degrades an active badge not renewed in over 30 days, and leaves one renewed 29 days ago', async () => {
    const stale = await agentWithBadge({ renewedDaysAgo: 31 });
    const fresh = await agentWithBadge({ renewedDaysAgo: 29 });

    const listed = await db.listAgentsWithStaleBadges({ ...SWEEP, limit: 10_000 });
    expect(listed).toContain(stale);
    expect(listed).not.toContain(fresh);

    expect(await db.expireStaleBadges(stale, SWEEP)).toEqual({
      degraded: [{ role: 'media-buy', adcp_version: '3.1' }],
      revoked: [],
    });
    expect(await db.expireStaleBadges(fresh, SWEEP)).toEqual({ degraded: [], revoked: [] });

    const degraded = await badgeRow(stale);
    expect(degraded.status).toBe('degraded');
    expect(degraded.degraded_at).not.toBeNull();
    expect((await badgeRow(fresh)).status).toBe('active');

    // A degraded badge is still served to buyers during its grace period.
    expect(await db.getActiveBadge(stale, 'media-buy', '3.1')).toMatchObject({ status: 'degraded' });
  });

  it('revokes a stale badge only once it has been degraded for 48 hours, with the not-renewed reason', async () => {
    const agentUrl = await agentWithBadge({ renewedDaysAgo: 40 });
    await db.expireStaleBadges(agentUrl, SWEEP);

    await setDegradedHoursAgo(agentUrl, 47);
    expect(await db.expireStaleBadges(agentUrl, SWEEP)).toEqual({ degraded: [], revoked: [] });
    expect((await badgeRow(agentUrl)).status).toBe('degraded');
    expect(await db.listAgentsWithStaleBadges({ ...SWEEP, limit: 10_000 })).not.toContain(agentUrl);

    await setDegradedHoursAgo(agentUrl, 49);
    expect(await db.listAgentsWithStaleBadges({ ...SWEEP, limit: 10_000 })).toContain(agentUrl);
    expect(await db.expireStaleBadges(agentUrl, SWEEP)).toEqual({
      degraded: [],
      revoked: [{ role: 'media-buy', adcp_version: '3.1', reason: BADGE_NOT_RENEWED_REASON }],
    });

    const revoked = await badgeRow(agentUrl);
    expect(revoked.status).toBe('revoked');
    expect(revoked.revocation_reason).toBe(
      'Badge not renewed in 30 days: run a check with a saved credential to renew it',
    );
    expect(await db.getActiveBadge(agentUrl, 'media-buy', '3.1')).toBeNull();
  });

  it('revokes a badge a failing run degraded long ago once it has also gone 30 days unrenewed', async () => {
    const agentUrl = await agentWithBadge({ renewedDaysAgo: 5 });
    expect(await db.degradeBadge(agentUrl, 'media-buy', '3.1')).toBe(true);
    await setDegradedHoursAgo(agentUrl, 24 * 90);

    // Recently renewed: the run-driven 48-hour rule still owns it.
    expect(await db.expireStaleBadges(agentUrl, SWEEP)).toEqual({ degraded: [], revoked: [] });

    await setRenewedDaysAgo(agentUrl, 95);
    expect((await db.expireStaleBadges(agentUrl, SWEEP)).revoked).toEqual([
      { role: 'media-buy', adcp_version: '3.1', reason: BADGE_NOT_RENEWED_REASON },
    ]);
  });

  // A run published as not graded (the agent refused every call made without
  // signing in) gets the same 48-hour grace as a failing run (follow-up to
  // adcp#9701 and adcp#9738).
  describe('a not-graded run', () => {
    async function badgeRows(agentUrl: string) {
      const result = await pool.query(
        `SELECT adcp_version, status, degraded_at, revoked_at, revocation_reason, verification_token
         FROM agent_verification_badges WHERE agent_url = $1 ORDER BY adcp_version`,
        [agentUrl],
      );
      return result.rows as Array<{
        adcp_version: string;
        status: string;
        degraded_at: Date | null;
        revoked_at: Date | null;
        revocation_reason: string | null;
        verification_token: string | null;
      }>;
    }
    const byLine = (rows: Array<{ adcp_version: string }>) =>
      [...rows].sort((a, b) => a.adcp_version.localeCompare(b.adcp_version));

    it('degrades every active badge on every line instead of revoking it', async () => {
      const agentUrl = await agentWithBadge({ renewedDaysAgo: 1 });
      await db.upsertBadge({
        agent_url: agentUrl, role: 'media-buy', adcp_version: '3.0', verified_specialisms: ['sales-broadcast-tv'],
      });

      const { degradedBadges } = await db.recordComplianceRun(notGradedRun(agentUrl));

      expect(byLine(degradedBadges ?? [])).toEqual([
        { role: 'media-buy', adcp_version: '3.0' },
        { role: 'media-buy', adcp_version: '3.1' },
      ]);
      const rows = await badgeRows(agentUrl);
      expect(rows.map(row => [row.adcp_version, row.status])).toEqual([['3.0', 'degraded'], ['3.1', 'degraded']]);
      for (const row of rows) {
        expect(Date.now() - row.degraded_at!.getTime()).toBeLessThan(60_000);
        expect(row.revoked_at).toBeNull();
        expect(row.revocation_reason).toBeNull();
        expect(row.verification_token).toBeNull();
      }
      // Still shown to buyers during the grace.
      expect(await db.getActiveBadge(agentUrl, 'media-buy', '3.1')).toMatchObject({ status: 'degraded' });
    });

    it('never restarts the clock: a repeat, or a badge a failing run already degraded, keeps degraded_at', async () => {
      const agentUrl = await agentWithBadge({ renewedDaysAgo: 1 });
      await db.recordComplianceRun(notGradedRun(agentUrl));
      await setDegradedHoursAgo(agentUrl, 20);
      const firstDegradedAt = (await badgeRow(agentUrl)).degraded_at;

      const repeat = await db.recordComplianceRun(notGradedRun(agentUrl));
      expect(repeat.degradedBadges).toEqual([]);
      expect((await badgeRow(agentUrl)).degraded_at).toEqual(firstDegradedAt);

      // A badge a failing run degraded keeps that run's clock too.
      const failingFirst = await agentWithBadge({ renewedDaysAgo: 1 });
      expect(await db.degradeBadge(failingFirst, 'media-buy', '3.1')).toBe(true);
      await setDegradedHoursAgo(failingFirst, 40);
      const failingDegradedAt = (await badgeRow(failingFirst)).degraded_at;
      expect((await db.recordComplianceRun(notGradedRun(failingFirst))).degradedBadges).toEqual([]);
      expect((await badgeRow(failingFirst)).degraded_at).toEqual(failingDegradedAt);

      // 9 more hours, not 48, end its grace: the sweep revokes it now.
      await setDegradedHoursAgo(failingFirst, 49);
      expect((await db.expireStaleBadges(failingFirst, SWEEP)).revoked).toEqual([
        { role: 'media-buy', adcp_version: '3.1', reason: BADGE_NOT_GRADED_REVOCATION_REASON },
      ]);
    });

    it('is revoked by the stale badge sweep after 48 hours, however recently it was renewed', async () => {
      const agentUrl = await agentWithBadge({ renewedDaysAgo: 1 });
      await db.recordComplianceRun(notGradedRun(agentUrl));

      await setDegradedHoursAgo(agentUrl, 47);
      expect(await db.listAgentsWithStaleBadges({ ...SWEEP, limit: 10_000 })).not.toContain(agentUrl);
      expect(await db.expireStaleBadges(agentUrl, SWEEP)).toEqual({ degraded: [], revoked: [] });
      expect((await badgeRow(agentUrl)).status).toBe('degraded');

      // A second not-graded run inside the grace changes nothing either.
      await db.recordComplianceRun(notGradedRun(agentUrl));
      expect((await badgeRow(agentUrl)).status).toBe('degraded');

      await setDegradedHoursAgo(agentUrl, 49);
      expect(await db.listAgentsWithStaleBadges({ ...SWEEP, limit: 10_000 })).toContain(agentUrl);
      const sweep = await expireStaleBadges({ complianceDb: db, limit: 10_000 });
      expect(sweep.changes).toContainEqual({
        agentUrl,
        degraded: [],
        revoked: [{ role: 'media-buy', adcp_version: '3.1', reason: BADGE_NOT_GRADED_REVOCATION_REASON }],
      });

      const revoked = await badgeRow(agentUrl);
      expect(revoked.status).toBe('revoked');
      expect(revoked.revocation_reason).toBe(BADGE_NOT_GRADED_REVOCATION_REASON);
      expect(revoked.revocation_reason).toMatch(/^Not graded for 48\+ hours: /);
      expect(await db.getActiveBadge(agentUrl, 'media-buy', '3.1')).toBeNull();
      // Idempotent.
      expect(await db.expireStaleBadges(agentUrl, SWEEP)).toEqual({ degraded: [], revoked: [] });
    });

    it('is restored by a passing credentialed run inside the grace, which ends the not-graded rule', async () => {
      const agentUrl = await agentWithBadge({ renewedDaysAgo: 1 });
      await db.recordComplianceRun(notGradedRun(agentUrl));
      await setDegradedHoursAgo(agentUrl, 30);

      // The passing run publishes its card, and its fan-out renews through
      // upsertBadge, the one restore path.
      await db.recordComplianceRun(gradedRun(agentUrl, 'passing'));
      const restored = await db.upsertBadge({
        agent_url: agentUrl, role: 'media-buy', adcp_version: '3.1', verified_specialisms: ['sales-broadcast-tv'],
      });
      expect(restored?.status).toBe('active');
      expect((await badgeRow(agentUrl)).degraded_at).toBeNull();

      await setDegradedHoursAgo(agentUrl, 49);
      expect(await db.expireStaleBadges(agentUrl, SWEEP)).toEqual({ degraded: [], revoked: [] });
      expect((await badgeRow(agentUrl)).status).toBe('active');
    });

    it('leaves a badge to the run-driven rule once a graded run replaces the card', async () => {
      // A failing graded run after the not-graded one owns the badge again:
      // its own fan-out revokes after the grace, as for any failing run, so
      // the sweep does not apply the not-graded rule to a graded card.
      const agentUrl = await agentWithBadge({ renewedDaysAgo: 1 });
      await db.recordComplianceRun(notGradedRun(agentUrl));
      await db.recordComplianceRun(gradedRun(agentUrl, 'failing'));
      await setDegradedHoursAgo(agentUrl, 49);

      expect(await db.listAgentsWithStaleBadges({ ...SWEEP, limit: 10_000 })).not.toContain(agentUrl);
      expect(await db.expireStaleBadges(agentUrl, SWEEP)).toEqual({ degraded: [], revoked: [] });
      expect((await badgeRow(agentUrl)).status).toBe('degraded');
    });

    it('leaves an opted-out agent to the opt-out flow', async () => {
      const agentUrl = await agentWithBadge({ renewedDaysAgo: 1 });
      await db.recordComplianceRun(notGradedRun(agentUrl));
      await setDegradedHoursAgo(agentUrl, 49);
      await pool.query('UPDATE agent_registry_metadata SET compliance_opt_out = TRUE WHERE agent_url = $1', [agentUrl]);

      expect(await db.listAgentsWithStaleBadges({ ...SWEEP, limit: 10_000 })).not.toContain(agentUrl);
      expect(await db.expireStaleBadges(agentUrl, SWEEP)).toEqual({ degraded: [], revoked: [] });
    });
  });

  it('restores a degraded stale badge through the existing renewal path', async () => {
    const agentUrl = await agentWithBadge({ renewedDaysAgo: 35 });
    await db.expireStaleBadges(agentUrl, SWEEP);
    expect((await badgeRow(agentUrl)).status).toBe('degraded');

    const renewed = await db.upsertBadge({
      agent_url: agentUrl,
      role: 'media-buy',
      adcp_version: '3.1',
      verified_specialisms: ['sales-broadcast-tv'],
    });
    expect(renewed?.status).toBe('active');

    const row = await badgeRow(agentUrl);
    expect(row.degraded_at).toBeNull();
    expect(Date.now() - row.renewed_at.getTime()).toBeLessThan(60_000);
    expect(await db.expireStaleBadges(agentUrl, SWEEP)).toEqual({ degraded: [], revoked: [] });
  });

  it('is idempotent: a second sweep changes nothing and reports nothing', async () => {
    const agentUrl = await agentWithBadge({ renewedDaysAgo: 31 });

    const first = await db.expireStaleBadges(agentUrl, SWEEP);
    const degradedAt = (await badgeRow(agentUrl)).degraded_at;
    const second = await db.expireStaleBadges(agentUrl, SWEEP);

    expect(first.degraded).toHaveLength(1);
    expect(second).toEqual({ degraded: [], revoked: [] });
    expect((await badgeRow(agentUrl)).degraded_at).toEqual(degradedAt);
  });

  it('reports a degrade exactly once when two sweeps race', async () => {
    const agentUrl = await agentWithBadge({ renewedDaysAgo: 31 });

    const results = await Promise.all([
      db.expireStaleBadges(agentUrl, SWEEP),
      db.expireStaleBadges(agentUrl, SWEEP),
    ]);

    expect(results.flatMap(result => result.degraded)).toEqual([{ role: 'media-buy', adcp_version: '3.1' }]);
    expect((await badgeRow(agentUrl)).status).toBe('degraded');
  });

  it('never leaves a badge degraded behind a renewal that races the sweep', async () => {
    const agentUrl = await agentWithBadge({ renewedDaysAgo: 31 });

    // Hold the shared badge lock so both writers are queued behind it before
    // PostgreSQL picks an order.
    const fence = await pool.connect();
    await fence.query('BEGIN');
    await fence.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`verification-badge:${agentUrl}`]);

    const renewal = db.upsertBadge({
      agent_url: agentUrl,
      role: 'media-buy',
      adcp_version: '3.1',
      verified_specialisms: ['sales-broadcast-tv'],
    });
    const sweep = db.expireStaleBadges(agentUrl, SWEEP);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await fence.query('COMMIT');
    fence.release();

    await Promise.all([renewal, sweep]);

    // Whichever ran first, the renewal wins: either the sweep found a fresh
    // badge, or the renewal restored the badge the sweep degraded.
    const row = await badgeRow(agentUrl);
    expect(row.status).toBe('active');
    expect(row.degraded_at).toBeNull();
    expect(Date.now() - row.renewed_at.getTime()).toBeLessThan(60_000);
  });

  it('skips an agent whose full suite is running, so the run cannot silently re-issue a revoked badge', async () => {
    const agentUrl = await agentWithBadge({ renewedDaysAgo: 31 });

    // A heartbeat or owner refresh holds this session lock for its whole suite.
    const suite = await pool.connect();
    try {
      await suite.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`compliance-agent-execution:${agentUrl}`]);
      expect(await db.expireStaleBadges(agentUrl, SWEEP)).toEqual({ degraded: [], revoked: [] });
      expect((await badgeRow(agentUrl)).status).toBe('active');
    } finally {
      await suite.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [`compliance-agent-execution:${agentUrl}`]);
      suite.release();
    }

    expect((await db.expireStaleBadges(agentUrl, SWEEP)).degraded).toEqual([{ role: 'media-buy', adcp_version: '3.1' }]);
  });

  it('stamps renewed_at with the evidence time, never backwards and never past now', async () => {
    const agentUrl = await agentWithBadge({ renewedDaysAgo: 50 });
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
    const renew = (evidenceAt: Date) => db.upsertBadge({
      agent_url: agentUrl,
      role: 'media-buy',
      adcp_version: '3.1',
      verified_specialisms: ['sales-broadcast-tv'],
      evidence_at: evidenceAt,
    });
    const ageDays = async () => (Date.now() - (await badgeRow(agentUrl)).renewed_at.getTime()) / 86_400_000;

    // A projection retried long after its run renews only as of that run.
    await renew(daysAgo(40));
    expect(await ageDays()).toBeCloseTo(40, 1);
    expect((await db.expireStaleBadges(agentUrl, SWEEP)).degraded).toHaveLength(1);

    // Older evidence never moves the clock backwards.
    await renew(daysAgo(10));
    await renew(daysAgo(45));
    expect(await ageDays()).toBeCloseTo(10, 1);

    // A clock-skewed future time is capped at now.
    await renew(new Date(Date.now() + 5 * 86_400_000));
    expect(await ageDays()).toBeGreaterThanOrEqual(0);
    expect(await ageDays()).toBeLessThan(0.01);
  });

  it('reads run notices by run id alone, whatever URL spelling the run was stored under', async () => {
    const agentUrl = await agentWithBadge({ renewedDaysAgo: 1 });
    // The registry key fold rewrites storyboard rows but not runs, so a run can
    // keep the pre-fold spelling of the agent's URL.
    const legacySpelling = agentUrl.replace(/\/mcp$/, '/mcp/');
    const run = await pool.query<{ id: string }>(
      `INSERT INTO agent_compliance_runs (agent_url, lifecycle_stage, overall_status, notices_json)
       VALUES ($1, 'production', 'passing', $2::jsonb) RETURNING id`,
      [legacySpelling, JSON.stringify([{ severity: 'warning', code: 'needs_credentials', message: 'withheld' }])],
    );
    try {
      const notices = await db.getComplianceRunNotices([run.rows[0].id]);
      expect(notices).toEqual([{
        id: run.rows[0].id,
        notices_json: [{ severity: 'warning', code: 'needs_credentials', message: 'withheld' }],
      }]);
    } finally {
      await pool.query('DELETE FROM agent_compliance_runs WHERE id = $1', [run.rows[0].id]);
    }
  });

  it('leaves an opted-out agent to the opt-out flow', async () => {
    const agentUrl = await agentWithBadge({ renewedDaysAgo: 60, optedOut: true });

    expect(await db.listAgentsWithStaleBadges({ ...SWEEP, limit: 10_000 })).not.toContain(agentUrl);
    expect(await db.expireStaleBadges(agentUrl, SWEEP)).toEqual({ degraded: [], revoked: [] });
    expect((await badgeRow(agentUrl)).status).toBe('active');
  });

  it('expireStaleBadges sweeps every stale agent end to end', async () => {
    const stale = await agentWithBadge({ renewedDaysAgo: 45, role: 'creative' });
    const fresh = await agentWithBadge({ renewedDaysAgo: 1 });

    const result = await expireStaleBadges({ complianceDb: db, limit: 10_000 });

    expect(result.changes).toContainEqual({
      agentUrl: stale,
      degraded: [{ role: 'creative', adcp_version: '3.1' }],
      revoked: [],
    });
    expect(result.changes.map(change => change.agentUrl)).not.toContain(fresh);
  });

  it("the migration's one-time grace measures active badges already past the line from the deploy", async () => {
    // Re-run the migration's backfill against rows that predate the column,
    // inside a transaction that is rolled back.
    const migration = readFileSync(
      fileURLToPath(new URL('../../src/db/migrations/648_badge_renewed_at.sql', import.meta.url)),
      'utf8',
    );
    const backfill = migration.match(/UPDATE agent_verification_badges[\s\S]*?WHERE renewed_at IS NULL;/)?.[0];
    expect(backfill).toBeTruthy();

    const active = await agentWithBadge({ renewedDaysAgo: 0 });
    const recent = await agentWithBadge({ renewedDaysAgo: 0 });
    const degraded = await agentWithBadge({ renewedDaysAgo: 0 });
    await db.degradeBadge(degraded, 'media-buy', '3.1');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE agent_verification_badges ALTER COLUMN renewed_at DROP NOT NULL');
      await client.query(
        `UPDATE agent_verification_badges SET renewed_at = NULL,
           updated_at = NOW() - make_interval(days => CASE WHEN agent_url = $2 THEN 3 ELSE 100 END)
         WHERE agent_url = ANY($1::text[])`,
        [[active, recent, degraded], recent],
      );
      await client.query(backfill!);
      const rows = await client.query(
        `SELECT agent_url, EXTRACT(EPOCH FROM NOW() - renewed_at) / 86400 AS age_days
         FROM agent_verification_badges WHERE agent_url = ANY($1::text[])`,
        [[active, recent, degraded]],
      );
      const age = new Map(rows.rows.map(row => [row.agent_url as string, Number(row.age_days)]));
      // Active and past the line: its renewal clock restarts at the migration.
      expect(age.get(active)).toBeLessThan(0.01);
      // Active and within the line: keeps its real age.
      expect(age.get(recent)).toBeCloseTo(3, 1);
      // Already degraded: keeps its real age, so the 48-hour rule applies.
      expect(age.get(degraded)).toBeCloseTo(100, 1);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
