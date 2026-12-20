/**
 * Scheduled publisher re-validation sweep against a real database: selection
 * order and threshold, the per-run and hourly caps, cross-instance locking,
 * backoff for failing domains, and the reconcile pruning a swept publisher's
 * stale authorizations through the regular queue worker.
 *
 * Selection runs over every publisher in the database, and other suites
 * leave rows behind, so these tests assert on their own fixture domains and
 * on global invariants (NULL before non-NULL), never on exact batch contents.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client, type Pool } from 'pg';
import { closeDatabase, initializeDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  PublisherCrawlRequestsDatabase,
  REVALIDATION_SWEEP_SOURCE,
  type RevalidationSweepEnqueueOptions,
} from '../../src/db/publisher-crawl-requests-db.js';
import { PublisherDatabase } from '../../src/db/publisher-db.js';
import { FederatedIndexService } from '../../src/federated-index.js';
import { CrawlerService } from '../../src/crawler.js';

const DAY_MS = 24 * 60 * 60_000;
const CONNECTION_STRING = process.env.DATABASE_URL || 'postgresql://adcp:localdev@localhost:5432/adcp_test';
const RUN = randomUUID().slice(0, 8);
const KEPT_AGENT = `https://kept-agent.reval-${RUN}.example/mcp`;
const DROPPED_AGENT = `https://dropped-agent.reval-${RUN}.example/mcp`;

function options(overrides: Partial<RevalidationSweepEnqueueOptions> = {}): RevalidationSweepEnqueueOptions {
  return {
    staleAfterMs: 7 * DAY_MS,
    hourlyLimit: 10_000,
    perRunLimit: 10_000,
    spreadMs: 60_000,
    historyWindowMs: 30 * DAY_MS,
    maxAttempts: 2,
    ...overrides,
  };
}

describe('publisher re-validation sweep', () => {
  let pool: Pool;
  let db: PublisherCrawlRequestsDatabase;
  const domains: string[] = [];
  const requestIds: string[] = [];

  function domain(label: string): string {
    const value = `${label}.reval-${RUN}.example`;
    domains.push(value);
    return value;
  }

  async function seedPublisher(
    name: string,
    fields: { lastValidatedDaysAgo: number | null; httpStatus?: number | null; updatedDaysAgo?: number },
  ): Promise<void> {
    await pool.query(
      `INSERT INTO publishers (domain, source_type, last_validated, last_http_status, updated_at)
       VALUES (
         $1,
         'community',
         CASE WHEN $2::double precision IS NULL THEN NULL ELSE NOW() - ($2::double precision * INTERVAL '1 day') END,
         $3,
         NOW() - ($4::double precision * INTERVAL '1 day')
       )`,
      [name, fields.lastValidatedDaysAgo, fields.httpStatus ?? null, fields.updatedDaysAgo ?? 30],
    );
  }

  async function seedHistory(
    name: string,
    status: 'completed' | 'invalid' | 'failed' | 'queued',
    daysAgo: number,
  ): Promise<void> {
    const id = randomUUID();
    requestIds.push(id);
    const terminal = status !== 'queued';
    await pool.query(
      `INSERT INTO publisher_crawl_requests
         (id, publisher_domain, source, requester_type, status, attempts, created_at, completed_at)
       VALUES ($1, $2, 'api:crawl-request', 'static_admin', $3, $4,
               NOW() - ($5::double precision * INTERVAL '1 day'),
               CASE WHEN $6 THEN NOW() - ($5::double precision * INTERVAL '1 day') ELSE NULL END)`,
      [id, name, status, terminal ? 1 : 0, daysAgo, terminal],
    );
  }

  /** Sweep rows for this file's fixture domains, in the order the batch scheduled them. */
  async function sweptFixtureDomains(): Promise<string[]> {
    const result = await pool.query<{ publisher_domain: string }>(
      `SELECT publisher_domain
         FROM publisher_crawl_requests
        WHERE source = $1 AND publisher_domain = ANY($2::text[])
        ORDER BY available_at ASC, publisher_domain ASC`,
      [REVALIDATION_SWEEP_SOURCE, domains],
    );
    return result.rows.map((row) => row.publisher_domain);
  }

  async function clearSweepRows(): Promise<void> {
    await pool.query('DELETE FROM publisher_crawl_requests WHERE source = $1', [REVALIDATION_SWEEP_SOURCE]);
  }

  async function clearFixtures(): Promise<void> {
    await clearSweepRows();
    if (requestIds.length > 0) {
      await pool.query('DELETE FROM publisher_crawl_requests WHERE id = ANY($1::uuid[])', [[...requestIds]]);
      requestIds.length = 0;
    }
    if (domains.length === 0) return;
    await pool.query('DELETE FROM publisher_crawl_requests WHERE publisher_domain = ANY($1::text[])', [domains]);
    await pool.query('DELETE FROM agent_publisher_authorizations WHERE publisher_domain = ANY($1::text[])', [domains]);
    await pool.query('DELETE FROM catalog_agent_authorizations WHERE publisher_domain = ANY($1::text[])', [domains]);
    const createdBy = domains.map((value) => `adagents_json:${value}`);
    await pool.query(
      `DELETE FROM catalog_agent_authorizations
        WHERE property_rid IN (SELECT property_rid FROM catalog_properties WHERE created_by = ANY($1::text[]))`,
      [createdBy],
    );
    await pool.query(
      `DELETE FROM catalog_identifiers
        WHERE property_rid IN (SELECT property_rid FROM catalog_properties WHERE created_by = ANY($1::text[]))`,
      [createdBy],
    );
    await pool.query('DELETE FROM catalog_properties WHERE created_by = ANY($1::text[])', [createdBy]);
    await pool.query('DELETE FROM agent_property_authorizations WHERE agent_url = ANY($1::text[])', [[KEPT_AGENT, DROPPED_AGENT]]);
    await pool.query('DELETE FROM discovered_properties WHERE publisher_domain = ANY($1::text[])', [domains]);
    await pool.query('DELETE FROM discovered_publishers WHERE domain = ANY($1::text[])', [domains]);
    await pool.query('DELETE FROM discovered_agents WHERE agent_url = ANY($1::text[])', [[KEPT_AGENT, DROPPED_AGENT]]);
    await pool.query('DELETE FROM publishers WHERE domain = ANY($1::text[])', [domains]);
    domains.length = 0;
  }

  beforeAll(async () => {
    pool = initializeDatabase({ connectionString: CONNECTION_STRING });
    await runMigrations();
    db = new PublisherCrawlRequestsDatabase();
    await clearSweepRows();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await clearFixtures();
  });

  afterAll(async () => {
    await clearFixtures();
    await closeDatabase();
  });

  it('selects never-validated publishers first, then the oldest, and skips those inside the threshold', async () => {
    const never = domain('never');
    const thirtyDays = domain('thirty-days');
    const tenDays = domain('ten-days');
    const sixDays = domain('six-days');
    const today = domain('today');
    await seedPublisher(never, { lastValidatedDaysAgo: null });
    await seedPublisher(thirtyDays, { lastValidatedDaysAgo: 30 });
    await seedPublisher(tenDays, { lastValidatedDaysAgo: 10 });
    await seedPublisher(sixDays, { lastValidatedDaysAgo: 6 });
    await seedPublisher(today, { lastValidatedDaysAgo: 0 });

    const result = await db.enqueueRevalidationSweep(options());

    expect(result.lockAcquired).toBe(true);
    expect(result.selected).toBeGreaterThanOrEqual(3);
    expect(await sweptFixtureDomains()).toEqual([never, thirtyDays, tenDays]);

    // Globally, every never-validated row is scheduled before every validated one.
    const order = await pool.query<{ never_validated: boolean }>(
      `SELECT p.last_validated IS NULL AS never_validated
         FROM publisher_crawl_requests r
         JOIN publishers p ON p.domain = r.publisher_domain
        WHERE r.source = $1
        ORDER BY r.available_at ASC, r.publisher_domain ASC`,
      [REVALIDATION_SWEEP_SOURCE],
    );
    const flags = order.rows.map((row) => row.never_validated);
    expect(flags.indexOf(false) === -1 || flags.lastIndexOf(true) < flags.indexOf(false)).toBe(true);

    const rows = await pool.query(
      `SELECT requester_type, requested_by_user_id, max_attempts, status
         FROM publisher_crawl_requests WHERE source = $1 AND publisher_domain = $2`,
      [REVALIDATION_SWEEP_SOURCE, never],
    );
    expect(rows.rows).toEqual([{ requester_type: 'system', requested_by_user_id: null, max_attempts: 2, status: 'queued' }]);
  });

  it('spreads one batch over the interval instead of making it due at once', async () => {
    await seedPublisher(domain('spread-a'), { lastValidatedDaysAgo: null });
    await seedPublisher(domain('spread-b'), { lastValidatedDaysAgo: null });

    const result = await db.enqueueRevalidationSweep(options({ perRunLimit: 2, spreadMs: 10 * 60_000 }));
    expect(result.selected).toBe(2);

    const due = await pool.query<{ offset_ms: number }>(
      `SELECT (EXTRACT(EPOCH FROM (available_at - created_at)) * 1000)::float8 AS offset_ms
         FROM publisher_crawl_requests WHERE source = $1 ORDER BY available_at`,
      [REVALIDATION_SWEEP_SOURCE],
    );
    expect(due.rows.map((row) => Math.round(row.offset_ms))).toEqual([0, 5 * 60_000]);
  });

  it('caps each run, counts outstanding sweep rows against the next run, and holds the hourly limit', async () => {
    for (let i = 0; i < 5; i++) await seedPublisher(domain(`cap-${i}`), { lastValidatedDaysAgo: null });

    const first = await db.enqueueRevalidationSweep(options({ perRunLimit: 2, hourlyLimit: 3 }));
    expect(first).toMatchObject({ selected: 2, budget: 2, outstanding: 0, enqueuedLastHour: 0 });

    // The first batch has not drained: nothing more this run.
    const blocked = await db.enqueueRevalidationSweep(options({ perRunLimit: 2, hourlyLimit: 3 }));
    expect(blocked).toMatchObject({ selected: 0, budget: 0, outstanding: 2, enqueuedLastHour: 2 });
    expect(blocked.previousBatch).toMatchObject({ selected: 2, outstanding: 2, completed: 0 });

    await pool.query(
      `UPDATE publisher_crawl_requests SET status = 'completed', completed_at = NOW(),
              catalog_authorizations_retired = 1, legacy_authorizations_removed = 2
        WHERE source = $1`,
      [REVALIDATION_SWEEP_SOURCE],
    );

    // Drained, but only one left in the rolling hour.
    const second = await db.enqueueRevalidationSweep(options({ perRunLimit: 2, hourlyLimit: 3 }));
    expect(second).toMatchObject({ selected: 1, budget: 1, outstanding: 0, enqueuedLastHour: 2 });
    expect(second.previousBatch).toMatchObject({
      selected: 2,
      completed: 2,
      outstanding: 0,
      catalogAuthorizationsRetired: 2,
      legacyAuthorizationsRemoved: 4,
    });

    await pool.query(`UPDATE publisher_crawl_requests SET status = 'completed', completed_at = NOW() WHERE source = $1`, [
      REVALIDATION_SWEEP_SOURCE,
    ]);
    const third = await db.enqueueRevalidationSweep(options({ perRunLimit: 2, hourlyLimit: 3 }));
    expect(third).toMatchObject({ selected: 0, budget: 0, enqueuedLastHour: 3 });
  });

  it('lets only one instance sweep at a time', async () => {
    for (let i = 0; i < 4; i++) await seedPublisher(domain(`lock-${i}`), { lastValidatedDaysAgo: null });

    // Another instance is mid-run: it holds the sweep lock in its transaction.
    const peer = new Client({ connectionString: CONNECTION_STRING });
    await peer.connect();
    try {
      await peer.query('BEGIN');
      await peer.query("SELECT pg_advisory_xact_lock(hashtextextended('publisher-revalidation-sweep', 0))");
      const skipped = await db.enqueueRevalidationSweep(options({ perRunLimit: 2 }));
      expect(skipped).toMatchObject({ lockAcquired: false, selected: 0 });
      const rows = await pool.query('SELECT 1 FROM publisher_crawl_requests WHERE source = $1', [REVALIDATION_SWEEP_SOURCE]);
      expect(rows.rowCount).toBe(0);
      await peer.query('ROLLBACK');
    } finally {
      await peer.end();
    }

    // Two instances ticking together never exceed one run's cap or double-enqueue a publisher.
    const outcomes = await Promise.all([
      db.enqueueRevalidationSweep(options({ perRunLimit: 2 })),
      db.enqueueRevalidationSweep(options({ perRunLimit: 2 })),
    ]);
    expect(outcomes.reduce((sum, outcome) => sum + outcome.selected, 0)).toBe(2);
    const enqueued = await pool.query<{ publisher_domain: string; n: string }>(
      `SELECT publisher_domain, COUNT(*)::text AS n FROM publisher_crawl_requests
        WHERE source = $1 GROUP BY publisher_domain`,
      [REVALIDATION_SWEEP_SOURCE],
    );
    expect(enqueued.rowCount).toBe(2);
    expect(enqueued.rows.every((row) => row.n === '1')).toBe(true);
  });

  it('backs off publishers that are active, recently requested, or recently failing', async () => {
    const recentFailure = domain('failed-2-days-ago');
    const recentMissing = domain('missing-2-days-ago');
    const oldFailure = domain('failed-10-days-ago');
    const oneInvalid = domain('one-invalid-8-days-ago');
    const oneCompleted = domain('one-completed-8-days-ago');
    const twoInvalid = domain('two-invalid-latest-20-days-ago');
    const active = domain('active-request');
    for (const name of [oneInvalid, oneCompleted, twoInvalid, active]) {
      await seedPublisher(name, { lastValidatedDaysAgo: null });
    }
    // last fetch failed (503) and publishers.updated_at says when
    await seedPublisher(recentFailure, { lastValidatedDaysAgo: null, httpStatus: 503, updatedDaysAgo: 2 });
    await seedPublisher(oldFailure, { lastValidatedDaysAgo: null, httpStatus: 503, updatedDaysAgo: 10 });
    // a recent 404 does not hold it back: the sweep is what counts a missing file
    await seedPublisher(recentMissing, { lastValidatedDaysAgo: null, httpStatus: 404, updatedDaysAgo: 2 });
    // queue history of any source: threshold doubles per recent failure, up to 4x
    await seedHistory(oneInvalid, 'invalid', 8); // waits 14 days
    await seedHistory(oneCompleted, 'completed', 8); // waits 7 days
    await seedHistory(twoInvalid, 'invalid', 25);
    await seedHistory(twoInvalid, 'invalid', 20); // waits 28 days
    await seedHistory(active, 'queued', 0);

    await db.enqueueRevalidationSweep(options());

    expect((await sweptFixtureDomains()).sort()).toEqual([oldFailure, oneCompleted, recentMissing].sort());
  });

  it('does not make a person wait on the domain window behind a sweep row', async () => {
    const name = domain('user-after-sweep');
    await seedPublisher(name, { lastValidatedDaysAgo: null });
    await db.enqueueRevalidationSweep(options());
    expect(await sweptFixtureDomains()).toContain(name);

    const id = randomUUID();
    requestIds.push(id);
    await expect(db.create({
      id,
      domain: name,
      source: 'api:crawl-request',
      requesterType: 'user',
      requestedByUserId: 'reval-sweep-user',
    })).resolves.toMatchObject({ id, status: 'queued' });
  });

  describe('through the queue worker', () => {
    async function crawler(validation: Record<string, unknown>): Promise<CrawlerService> {
      const service = new CrawlerService({ crawlWorkerId: `reval-sweep-test-${RUN}` });
      Object.assign(service as unknown as Record<string, unknown>, {
        adAgentsManager: { validateDomain: vi.fn().mockResolvedValue(validation) },
        scanBrandForDomain: vi.fn().mockResolvedValue(undefined),
        buildInventoryProfiles: vi.fn().mockResolvedValue(new Map()),
      });
      return service;
    }

    /** Sweep, then leave only this publisher's row due so the worker claims nothing else. */
    async function sweepOnly(name: string): Promise<string> {
      await db.enqueueRevalidationSweep(options());
      await pool.query(
        'DELETE FROM publisher_crawl_requests WHERE source = $1 AND publisher_domain <> $2',
        [REVALIDATION_SWEEP_SOURCE, name],
      );
      const row = await pool.query<{ id: string }>(
        `UPDATE publisher_crawl_requests SET available_at = NOW() - INTERVAL '1 second'
          WHERE source = $1 AND publisher_domain = $2 RETURNING id`,
        [REVALIDATION_SWEEP_SOURCE, name],
      );
      expect(row.rowCount).toBe(1);
      return row.rows[0].id;
    }

    it('prunes the authorizations a swept publisher no longer lists and records them on the request', async () => {
      const name = domain('swept-publisher');
      const publisherDb = new PublisherDatabase();
      const federatedIndex = new FederatedIndexService();
      const manifest = (agents: string[], lastUpdated: string) => ({
        authorized_agents: agents.map((url) => ({ url, authorized_for: 'Display' })),
        properties: [],
        last_updated: lastUpdated,
      });
      // Months ago the publisher listed two agents; the registry still serves both.
      await publisherDb.upsertAdagentsCache({
        domain: name,
        manifest: manifest([KEPT_AGENT, DROPPED_AGENT], '2026-04-28T00:00:00Z'),
        discoveryMethod: 'ads_txt_managerdomain',
        managerDomain: `manager.reval-${RUN}.example`,
      });
      await federatedIndex.recordAgentFromAdagentsJson(KEPT_AGENT, name, 'Display');
      await federatedIndex.recordAgentFromAdagentsJson(DROPPED_AGENT, name, 'Display');
      await pool.query(`UPDATE publishers SET last_validated = NOW() - INTERVAL '40 days' WHERE domain = $1`, [name]);

      const requestId = await sweepOnly(name);
      const service = await crawler({
        valid: true,
        errors: [],
        warnings: [],
        domain: name,
        url: `https://${name}/.well-known/adagents.json`,
        status_code: 200,
        response_bytes: 512,
        resolved_url: `https://${name}/.well-known/adagents.json`,
        discovery_method: 'ads_txt_managerdomain',
        manager_domain: `manager.reval-${RUN}.example`,
        raw_data: manifest([KEPT_AGENT], '2026-12-01T00:00:00Z'),
      });

      const stats = await service.processPublisherCrawlRequestQueue();
      expect(stats).toMatchObject({ claimed: 1, completed: 1 });

      const request = await pool.query(
        `SELECT status, catalog_authorizations_retired, legacy_authorizations_removed
           FROM publisher_crawl_requests WHERE id = $1`,
        [requestId],
      );
      expect(request.rows[0]).toEqual({
        status: 'completed',
        catalog_authorizations_retired: 1,
        legacy_authorizations_removed: 1,
      });

      const legacy = await pool.query<{ agent_url: string }>(
        `SELECT agent_url FROM agent_publisher_authorizations
          WHERE publisher_domain = $1 AND source = 'adagents_json'`,
        [name],
      );
      expect(legacy.rows.map((row) => row.agent_url)).toEqual([KEPT_AGENT]);
      const catalog = await pool.query<{ agent_url: string; retired: boolean }>(
        `SELECT agent_url, deleted_at IS NOT NULL AS retired
           FROM catalog_agent_authorizations
          WHERE publisher_domain = $1 AND evidence = 'adagents_json'
          ORDER BY agent_url`,
        [name],
      );
      expect(catalog.rows).toEqual([
        { agent_url: DROPPED_AGENT, retired: true },
        { agent_url: KEPT_AGENT, retired: false },
      ]);

      const publisher = await pool.query<{ fresh: boolean }>(
        `SELECT last_validated > NOW() - INTERVAL '1 minute' AS fresh FROM publishers WHERE domain = $1`,
        [name],
      );
      expect(publisher.rows[0].fresh).toBe(true);

      // Re-validated: not swept again until it is stale.
      await clearSweepRows();
      await db.enqueueRevalidationSweep(options());
      expect(await sweptFixtureDomains()).not.toContain(name);
    });

    it('backs a failing domain off instead of re-selecting it every run', async () => {
      const name = domain('gone-origin');
      await seedPublisher(name, { lastValidatedDaysAgo: null, httpStatus: 200, updatedDaysAgo: 30 });
      const requestId = await sweepOnly(name);
      const service = await crawler({
        valid: false,
        errors: [{ field: 'http', message: 'HTTP 404' }],
        warnings: [],
        domain: name,
        url: `https://${name}/.well-known/adagents.json`,
        status_code: 404,
        discovery_method: 'direct',
      });

      const stats = await service.processPublisherCrawlRequestQueue();
      expect(stats).toMatchObject({ claimed: 1, invalid: 1 });
      const request = await pool.query('SELECT status FROM publisher_crawl_requests WHERE id = $1', [requestId]);
      expect(request.rows[0].status).toBe('invalid');
      const publisher = await pool.query(
        'SELECT last_validated, last_http_status FROM publishers WHERE domain = $1',
        [name],
      );
      // last_validated does not move on a failed re-check, so the backoff must hold it back.
      expect(publisher.rows[0]).toEqual({ last_validated: null, last_http_status: 404 });

      await pool.query(
        `UPDATE publisher_crawl_requests SET created_at = NOW() - INTERVAL '2 hours',
                completed_at = NOW() - INTERVAL '2 hours' WHERE id = $1`,
        [requestId],
      );
      const next = await db.enqueueRevalidationSweep(options());
      expect(next.lockAcquired).toBe(true);
      const requeued = await pool.query(
        'SELECT 1 FROM publisher_crawl_requests WHERE source = $1 AND publisher_domain = $2 AND id <> $3',
        [REVALIDATION_SWEEP_SOURCE, name, requestId],
      );
      expect(requeued.rowCount).toBe(0);
    });
  });
});
