/**
 * Clearing a publisher's cached adagents.json after two consecutive
 * re-validation sweep checks find the file missing (HTTP 404 or 410),
 * against a real database and through the regular queue worker.
 *
 * Each check is one durable crawl request the worker claims and crawls with
 * a mocked origin answer, so the count, the clear, the attribution on the
 * request row and the orphan prune all run through the production path.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { closeDatabase, initializeDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  PublisherCrawlRequestsDatabase,
  REVALIDATION_SWEEP_SOURCE,
} from '../../src/db/publisher-crawl-requests-db.js';
import { PublisherCrawlLeaseLostError, PublisherDatabase } from '../../src/db/publisher-db.js';
import { FederatedIndexService } from '../../src/federated-index.js';
import { CrawlerService } from '../../src/crawler.js';
import type { AdAgentsValidationResult } from '../../src/adagents-manager.js';

const CONNECTION_STRING = process.env.DATABASE_URL || 'postgresql://adcp:localdev@localhost:5432/adcp_test';
const RUN = randomUUID().slice(0, 8);
const KEPT_AGENT = `https://kept-agent.missing-${RUN}.example/mcp`;
const ORPHAN_AGENT = `https://orphan-agent.missing-${RUN}.example/mcp`;
const SHARED_AGENT = `https://shared-agent.missing-${RUN}.example/mcp`;
const FANOUT_AGENT = `https://fanout-agent.missing-${RUN}.example/mcp`;
const STALE_FANOUT_AGENT = `https://stale-fanout-agent.missing-${RUN}.example/mcp`;
const AGENTS = [KEPT_AGENT, ORPHAN_AGENT, SHARED_AGENT, FANOUT_AGENT, STALE_FANOUT_AGENT];
const DAY_MS = 24 * 60 * 60_000;
const MANIFEST_UPDATED = '2026-12-01T00:00:00Z';

type Validation = Partial<AdAgentsValidationResult> & Record<string, unknown>;

function wellKnown(domain: string): string {
  return `https://${domain}/.well-known/adagents.json`;
}

function valid(domain: string, agents: string[]): Validation {
  return {
    valid: true,
    errors: [],
    warnings: [],
    domain,
    url: wellKnown(domain),
    status_code: 200,
    response_bytes: 512,
    resolved_url: wellKnown(domain),
    discovery_method: 'direct',
    raw_data: {
      authorized_agents: agents.map((url) => ({ url, authorized_for: 'Display' })),
      properties: [{
        property_id: 'main-site',
        property_type: 'website',
        name: 'Main site',
        identifiers: [{ type: 'domain', value: domain }],
      }],
      last_updated: MANIFEST_UPDATED,
    },
  };
}

/** What the validator returns when the publisher's own file answers `status` (404/410). */
function missing(domain: string, status: 404 | 410, extra: Validation = {}): Validation {
  return {
    valid: false,
    errors: [{
      field: 'http_status',
      message: status === 404 ? `File not found at ${wellKnown(domain)}` : `HTTP 410 error fetching ${wellKnown(domain)}`,
      severity: 'error',
    }],
    warnings: [],
    domain,
    url: wellKnown(domain),
    status_code: status,
    resolved_url: wellKnown(domain),
    discovery_method: 'direct',
    ...extra,
  };
}

function httpError(domain: string, status: number): Validation {
  return {
    valid: false,
    errors: [{ field: 'http_status', message: `HTTP ${status} error fetching ${wellKnown(domain)}`, severity: 'error' }],
    warnings: [],
    domain,
    url: wellKnown(domain),
    status_code: status,
    discovery_method: 'direct',
  };
}

function timedOut(domain: string): Validation {
  return {
    valid: false,
    errors: [{ field: 'timeout', message: 'Request timed out after 10000ms', severity: 'error' }],
    warnings: [],
    domain,
    url: wellKnown(domain),
    discovery_method: 'direct',
  };
}

/** A 200 whose body fails validation: the file is there, just wrong. */
function invalidFile(domain: string): Validation {
  return {
    valid: false,
    errors: [{ field: 'authorized_agents', message: 'authorized_agents must be an array', severity: 'error' }],
    warnings: [],
    domain,
    url: wellKnown(domain),
    status_code: 200,
    response_bytes: 64,
    resolved_url: wellKnown(domain),
    discovery_method: 'direct',
    raw_data: { authorized_agents: 'nope' },
  };
}

/** The publisher's stub answers 200 but its authoritative_location file is missing. */
function brokenPointer(domain: string): Validation {
  return {
    valid: false,
    errors: [{
      field: 'authoritative_location',
      message: `File not found at https://cdn.missing-${RUN}.example/adagents.json`,
      severity: 'error',
    }],
    warnings: [],
    domain,
    url: wellKnown(domain),
    status_code: 200,
    response_bytes: 64,
    resolved_url: `https://cdn.missing-${RUN}.example/adagents.json`,
    discovery_method: 'direct',
  };
}

describe('clearing a publisher cache after consecutive missing re-validation checks', () => {
  let pool: Pool;
  const domains: string[] = [];
  const validateDomain = vi.fn();
  let crawler: CrawlerService;

  function domain(label: string): string {
    const value = `${label}.missing-${RUN}.example`;
    domains.push(value);
    return value;
  }

  interface CheckRow {
    id: string;
    status: string;
    adagents_missing_strike: number | null;
    cache_cleared_missing: boolean;
    cleared_catalog_authorizations_retired: number | null;
    cleared_legacy_authorizations_removed: number | null;
    catalog_authorizations_retired: number | null;
    legacy_authorizations_removed: number | null;
  }

  /**
   * One check: a due crawl request for `name` with `source`, claimed and
   * crawled by the queue worker against `validation`. Single attempt, so a
   * transient origin failure ends the request as `failed` at once.
   */
  async function check(
    name: string,
    validation: Validation,
    source: string = REVALIDATION_SWEEP_SOURCE,
  ): Promise<CheckRow> {
    const id = randomUUID();
    const system = source === REVALIDATION_SWEEP_SOURCE;
    await pool.query(
      `INSERT INTO publisher_crawl_requests
         (id, publisher_domain, source, requester_type, requested_by_user_id, max_attempts, available_at)
       VALUES ($1, $2, $3, $4, NULL, 1, NOW() - INTERVAL '1 second')`,
      [id, name, source, system ? 'system' : 'static_admin'],
    );
    validateDomain.mockReset();
    validateDomain.mockResolvedValue(validation);
    const stats = await crawler.processPublisherCrawlRequestQueue();
    expect(stats.claimed).toBe(1);
    const row = await pool.query<CheckRow>(
      `SELECT id, status, adagents_missing_strike, cache_cleared_missing,
              cleared_catalog_authorizations_retired, cleared_legacy_authorizations_removed,
              catalog_authorizations_retired, legacy_authorizations_removed
         FROM publisher_crawl_requests WHERE id = $1`,
      [id],
    );
    return row.rows[0];
  }

  async function publisher(name: string): Promise<{
    source_type: string;
    has_manifest: boolean;
    discovery_method: string | null;
    adagents_missing_checks: number;
    last_http_status: number | null;
  }> {
    const row = await pool.query(
      `SELECT source_type, adagents_json IS NOT NULL AS has_manifest, discovery_method,
              adagents_missing_checks, last_http_status
         FROM publishers WHERE domain = $1`,
      [name],
    );
    return row.rows[0];
  }

  async function legacyAgents(name: string): Promise<string[]> {
    const rows = await pool.query<{ agent_url: string }>(
      `SELECT agent_url FROM agent_publisher_authorizations
        WHERE publisher_domain = $1 AND source = 'adagents_json' ORDER BY agent_url`,
      [name],
    );
    return rows.rows.map((row) => row.agent_url);
  }

  async function liveCatalogAgents(name: string): Promise<string[]> {
    const rows = await pool.query<{ agent_url: string }>(
      `SELECT agent_url FROM catalog_agent_authorizations
        WHERE publisher_domain = $1 AND evidence = 'adagents_json' AND deleted_at IS NULL
        ORDER BY agent_url`,
      [name],
    );
    return rows.rows.map((row) => row.agent_url);
  }

  async function discoveredAgents(): Promise<string[]> {
    const rows = await pool.query<{ agent_url: string }>(
      'SELECT agent_url FROM discovered_agents WHERE agent_url = ANY($1::text[]) ORDER BY agent_url',
      [AGENTS],
    );
    return rows.rows.map((row) => row.agent_url);
  }

  /** A publisher whose own origin served a valid manifest: the cache the rule protects and clears. */
  async function cachedPublisher(label: string, agents: string[] = [KEPT_AGENT]): Promise<string> {
    const name = domain(label);
    const seeded = await check(name, valid(name, agents));
    expect(seeded.status).toBe('completed');
    expect(await publisher(name)).toMatchObject({ source_type: 'adagents_json', has_manifest: true });
    expect(await legacyAgents(name)).toEqual([...agents].sort());
    return name;
  }

  async function expectCacheKept(name: string, consecutive: number): Promise<void> {
    expect(await publisher(name)).toMatchObject({
      source_type: 'adagents_json',
      has_manifest: true,
      adagents_missing_checks: consecutive,
    });
    expect(await legacyAgents(name)).not.toEqual([]);
    expect(await liveCatalogAgents(name)).not.toEqual([]);
  }

  async function expectCacheCleared(name: string): Promise<void> {
    expect(await publisher(name)).toMatchObject({
      source_type: 'community',
      has_manifest: false,
      discovery_method: null,
      adagents_missing_checks: 0,
    });
    expect(await legacyAgents(name)).toEqual([]);
    expect(await liveCatalogAgents(name)).toEqual([]);
    const properties = await pool.query(
      `SELECT 1 FROM discovered_properties WHERE publisher_domain = $1 AND source_type = 'adagents_json'`,
      [name],
    );
    expect(properties.rowCount).toBe(0);
  }

  async function clearFixtures(): Promise<void> {
    if (domains.length === 0) return;
    await pool.query('DELETE FROM publisher_crawl_requests WHERE publisher_domain = ANY($1::text[])', [domains]);
    await pool.query(
      `DELETE FROM agent_property_authorizations apa
        USING discovered_properties dp
       WHERE apa.property_id = dp.id AND (dp.publisher_domain = ANY($1::text[]) OR apa.agent_url = ANY($2::text[]))`,
      [domains, AGENTS],
    );
    await pool.query('DELETE FROM discovered_properties WHERE publisher_domain = ANY($1::text[])', [domains]);
    await pool.query('DELETE FROM agent_publisher_authorizations WHERE publisher_domain = ANY($1::text[]) OR agent_url = ANY($2::text[])', [domains, AGENTS]);
    const createdBy = domains.map((value) => `adagents_json:${value}`);
    await pool.query(
      `DELETE FROM catalog_agent_authorizations
        WHERE publisher_domain = ANY($1::text[])
           OR agent_url = ANY($3::text[])
           OR property_rid IN (SELECT property_rid FROM catalog_properties WHERE created_by = ANY($2::text[]))`,
      [domains, createdBy, AGENTS],
    );
    await pool.query(
      `DELETE FROM catalog_identifiers
        WHERE property_rid IN (SELECT property_rid FROM catalog_properties WHERE created_by = ANY($1::text[]))`,
      [createdBy],
    );
    await pool.query('DELETE FROM catalog_properties WHERE created_by = ANY($1::text[])', [createdBy]);
    await pool.query('DELETE FROM discovered_publishers WHERE domain = ANY($1::text[])', [domains]);
    await pool.query('DELETE FROM discovered_agents WHERE agent_url = ANY($1::text[])', [AGENTS]);
    await pool.query('DELETE FROM publishers WHERE domain = ANY($1::text[])', [domains]);
    domains.length = 0;
  }

  beforeAll(async () => {
    pool = initializeDatabase({ connectionString: CONNECTION_STRING });
    await runMigrations();
    // Leave nothing else due, so each check's worker run claims only its own request.
    await pool.query(
      `UPDATE publisher_crawl_requests SET available_at = NOW() + INTERVAL '1 day'
        WHERE status IN ('queued', 'retrying', 'deferred')`,
    );
    crawler = new CrawlerService({ crawlWorkerId: `missing-adagents-test-${RUN}` });
    Object.assign(crawler as unknown as Record<string, unknown>, {
      adAgentsManager: { validateDomain },
      scanBrandForDomain: vi.fn().mockResolvedValue(undefined),
      buildInventoryProfiles: vi.fn().mockResolvedValue(new Map()),
      fanOutPublisherPropertiesAuthorizations: vi.fn().mockResolvedValue(undefined),
    });
  });

  afterEach(async () => {
    await clearFixtures();
  });

  afterAll(async () => {
    await clearFixtures();
    await closeDatabase();
  });

  it('keeps the cache after one 404', async () => {
    const name = await cachedPublisher('one-404');
    const first = await check(name, missing(name, 404));
    expect(first).toMatchObject({
      status: 'invalid',
      adagents_missing_strike: 1,
      cache_cleared_missing: false,
      cleared_catalog_authorizations_retired: null,
      cleared_legacy_authorizations_removed: null,
    });
    await expectCacheKept(name, 1);
    expect(await publisher(name)).toMatchObject({ last_http_status: 404 });
  });

  it('clears the cache and its authorizations after two consecutive 404s, then prunes orphaned agents', async () => {
    const name = await cachedPublisher('two-404', [KEPT_AGENT, ORPHAN_AGENT, SHARED_AGENT]);
    // Another publisher still authorizes SHARED_AGENT, so the prune must keep it.
    const other = domain('still-authorizes');
    await new FederatedIndexService().recordAgentFromAdagentsJson(SHARED_AGENT, other, 'Display');
    expect(await discoveredAgents()).toEqual([KEPT_AGENT, ORPHAN_AGENT, SHARED_AGENT].sort());

    await check(name, missing(name, 404));
    const second = await check(name, missing(name, 404));

    expect(second).toMatchObject({
      status: 'invalid',
      adagents_missing_strike: 2,
      cache_cleared_missing: true,
      cleared_catalog_authorizations_retired: 3,
      cleared_legacy_authorizations_removed: 3,
      // Not ordinary reconcile pruning: those columns stay empty on this request.
      catalog_authorizations_retired: null,
      legacy_authorizations_removed: null,
    });
    await expectCacheCleared(name);
    // #9654's prune ran: the agents nobody authorizes any more are no longer
    // discovered (so no longer probed); the one another publisher lists stays.
    expect(await discoveredAgents()).toEqual([SHARED_AGENT]);
    expect(await legacyAgents(other)).toEqual([SHARED_AGENT]);

    // A third missing check finds nothing cached from the publisher's origin
    // and counts nothing.
    const third = await check(name, missing(name, 404));
    expect(third).toMatchObject({ status: 'invalid', adagents_missing_strike: null, cache_cleared_missing: false });
  });

  it('clears after a 404 then a 410', async () => {
    const name = await cachedPublisher('404-410');
    await check(name, missing(name, 404));
    const second = await check(name, missing(name, 410));
    expect(second).toMatchObject({ adagents_missing_strike: 2, cache_cleared_missing: true });
    await expectCacheCleared(name);
  });

  it('does not clear after 404, 200, 404: the valid fetch resets the count', async () => {
    const name = await cachedPublisher('404-200-404');
    await check(name, missing(name, 404));
    await expectCacheKept(name, 1);
    expect((await check(name, valid(name, [KEPT_AGENT]))).status).toBe('completed');
    await expectCacheKept(name, 0);
    const third = await check(name, missing(name, 404));
    expect(third).toMatchObject({ adagents_missing_strike: 1, cache_cleared_missing: false });
    await expectCacheKept(name, 1);
  });

  it('treats a timeout as neutral: 404, timeout, 404 clears', async () => {
    // Fixture names avoid words like "timeout": the transient-failure check
    // also matches them in the 404 message's URL.
    const name = await cachedPublisher('404-slow-404');
    await check(name, missing(name, 404));
    const timeout = await check(name, timedOut(name));
    expect(timeout).toMatchObject({ status: 'failed', adagents_missing_strike: null });
    await expectCacheKept(name, 1);
    const third = await check(name, missing(name, 404));
    expect(third).toMatchObject({ adagents_missing_strike: 2, cache_cleared_missing: true });
    await expectCacheCleared(name);
  });

  it('never counts a 5xx or an invalid file, and they do not reset the count either', async () => {
    const name = await cachedPublisher('5xx-invalid');
    for (const validation of [httpError(name, 503), httpError(name, 500), invalidFile(name), brokenPointer(name)]) {
      const row = await check(name, validation);
      expect(row.adagents_missing_strike).toBeNull();
      expect(row.cache_cleared_missing).toBe(false);
    }
    await expectCacheKept(name, 0);

    await check(name, missing(name, 404));
    for (const validation of [httpError(name, 503), invalidFile(name), brokenPointer(name)]) {
      await check(name, validation);
      await expectCacheKept(name, 1);
    }
  });

  it('resets the count on any other HTTP status: 404, 403, 404 does not clear', async () => {
    const name = await cachedPublisher('404-403-404');
    await check(name, missing(name, 404));
    const forbidden = await check(name, httpError(name, 403));
    expect(forbidden.adagents_missing_strike).toBeNull();
    await expectCacheKept(name, 0);
    await check(name, missing(name, 404));
    await expectCacheKept(name, 1);
  });

  it('only counts sweep checks; a user crawl request never counts, but its valid fetch resets', async () => {
    const name = await cachedPublisher('user-crawl');
    for (let i = 0; i < 2; i++) {
      const row = await check(name, missing(name, 404), 'api:crawl-request');
      expect(row).toMatchObject({ status: 'invalid', adagents_missing_strike: null });
    }
    await expectCacheKept(name, 0);

    await check(name, missing(name, 404));
    await expectCacheKept(name, 1);
    await check(name, valid(name, [KEPT_AGENT]), 'api:crawl-request');
    await expectCacheKept(name, 0);
    await check(name, missing(name, 404));
    await expectCacheKept(name, 1);
  });

  describe('a manifest cached through ads.txt MANAGERDOMAIN', () => {
    async function delegatedPublisher(label: string): Promise<{ name: string; manager: string }> {
      const name = domain(label);
      const manager = `manager.missing-${RUN}.example`;
      const seeded = await check(name, {
        ...valid(name, [KEPT_AGENT]),
        resolved_url: wellKnown(manager),
        discovery_method: 'ads_txt_managerdomain',
        manager_domain: manager,
      });
      expect(seeded.status).toBe('completed');
      expect(await publisher(name)).toMatchObject({ discovery_method: 'ads_txt_managerdomain', has_manifest: true });
      return { name, manager };
    }

    it("does not count the manager's missing file against the delegating publisher", async () => {
      const { name } = await delegatedPublisher('manager-404');
      // The publisher's own origin answers 404 (as a delegating publisher's
      // always does), ads.txt still names the manager, and the manager's
      // file is missing: the validator reports the publisher's own 404.
      for (let i = 0; i < 3; i++) {
        const row = await check(name, missing(name, 404, { managerdomain_lookup: 'declared' }));
        expect(row).toMatchObject({ status: 'invalid', adagents_missing_strike: null, cache_cleared_missing: false });
      }
      await expectCacheKept(name, 0);
    });

    it('does not count when ads.txt could not be read', async () => {
      const { name } = await delegatedPublisher('ads-txt-unavailable');
      for (let i = 0; i < 2; i++) {
        await check(name, missing(name, 404, { managerdomain_lookup: 'unavailable' }));
      }
      await expectCacheKept(name, 0);
    });

    it('clears after two checks where ads.txt no longer names a manager', async () => {
      const { name } = await delegatedPublisher('delegation-withdrawn');
      const first = await check(name, missing(name, 404, { managerdomain_lookup: 'none' }));
      expect(first.adagents_missing_strike).toBe(1);
      await expectCacheKept(name, 1);
      const second = await check(name, missing(name, 404, { managerdomain_lookup: 'none' }));
      expect(second).toMatchObject({ adagents_missing_strike: 2, cache_cleared_missing: true });
      await expectCacheCleared(name);
    });

    it("counts the publisher's own 410, where no manager fallback applies", async () => {
      const { name } = await delegatedPublisher('own-410');
      await check(name, missing(name, 410));
      const second = await check(name, missing(name, 410));
      expect(second).toMatchObject({ cache_cleared_missing: true });
      await expectCacheCleared(name);
    });
  });

  it("keeps a manager's current fan-out to the publisher and removes only what its own cache derived", async () => {
    const child = await cachedPublisher('fanout-child', [KEPT_AGENT]);
    const otherChild = domain('fanout-other-child');
    const manager = domain('fanout-manager');
    // The manager's manifest fans FANOUT_AGENT out to the child; it fans
    // STALE_FANOUT_AGENT out only to another publisher now.
    const managerSeed = await check(manager, {
      ...valid(manager, []),
      raw_data: {
        authorized_agents: [
          {
            url: FANOUT_AGENT,
            authorized_for: 'Managed display',
            authorization_type: 'publisher_properties',
            publisher_properties: [{ publisher_domains: [child, otherChild], selection_type: 'all' }],
          },
          {
            url: STALE_FANOUT_AGENT,
            authorized_for: 'Managed video',
            authorization_type: 'publisher_properties',
            publisher_properties: [{ publisher_domain: otherChild, selection_type: 'all' }],
          },
        ],
        properties: [],
        last_updated: MANIFEST_UPDATED,
      },
    });
    expect(managerSeed.status).toBe('completed');
    expect(await legacyAgents(manager)).toEqual([FANOUT_AGENT, STALE_FANOUT_AGENT].sort());
    // The rows the crawler's fan-out wrote for the child (mocked out above),
    // one of them left over from an earlier version of the manager's file.
    const index = new FederatedIndexService();
    await index.recordAgentFromAdagentsJson(FANOUT_AGENT, child, 'Managed display');
    await index.recordAgentFromAdagentsJson(STALE_FANOUT_AGENT, child, 'Managed video');
    expect(await legacyAgents(child)).toEqual([FANOUT_AGENT, KEPT_AGENT, STALE_FANOUT_AGENT].sort());

    await check(child, missing(child, 404));
    const cleared = await check(child, missing(child, 404));
    expect(cleared).toMatchObject({ cache_cleared_missing: true, cleared_legacy_authorizations_removed: 2 });
    expect(await publisher(child)).toMatchObject({ source_type: 'community', has_manifest: false });
    expect(await legacyAgents(child)).toEqual([FANOUT_AGENT]);
    expect(await legacyAgents(manager)).toEqual([FANOUT_AGENT, STALE_FANOUT_AGENT].sort());
  });

  it("re-checks a member-registered publisher the hourly crawl keeps failing, and clears it after two sweep 404s", async () => {
    const name = await cachedPublisher('member-deleted');
    const publisherDb = new PublisherDatabase();
    const requests = new PublisherCrawlRequestsDatabase();
    /** What the hourly crawl writes for a member publisher whose file answers 404. */
    const hourlyCrawl404 = () => publisherDb.recordFailedAdagentsFetch({ domain: name, statusCode: 404 });
    /** Move this fixture's history back, as if `days` had passed. */
    const age = async (days: number) => {
      await pool.query(
        `UPDATE publisher_crawl_requests
            SET created_at = created_at - ($2::double precision * INTERVAL '1 day'),
                completed_at = completed_at - ($2::double precision * INTERVAL '1 day')
          WHERE publisher_domain = $1`,
        [name, days],
      );
      await pool.query(
        `UPDATE publishers SET last_validated = last_validated - ($2::double precision * INTERVAL '1 day')
          WHERE domain = $1`,
        [name, days],
      );
    };
    /** Run the real sweep selection, then crawl this publisher's sweep row. */
    const sweep = async (validation: Validation): Promise<CheckRow | null> => {
      await requests.enqueueRevalidationSweep({
        staleAfterMs: 7 * DAY_MS,
        hourlyLimit: 100_000,
        perRunLimit: 100_000,
        spreadMs: 0,
        historyWindowMs: 30 * DAY_MS,
        maxAttempts: 1,
      });
      await pool.query(
        `DELETE FROM publisher_crawl_requests
          WHERE source = $1 AND status = 'queued' AND publisher_domain <> $2`,
        [REVALIDATION_SWEEP_SOURCE, name],
      );
      const due = await pool.query<{ id: string }>(
        `UPDATE publisher_crawl_requests SET available_at = NOW() - INTERVAL '1 second'
          WHERE source = $1 AND publisher_domain = $2 AND status = 'queued' RETURNING id`,
        [REVALIDATION_SWEEP_SOURCE, name],
      );
      if (due.rowCount === 0) return null;
      validateDomain.mockReset();
      validateDomain.mockResolvedValue(validation);
      expect((await crawler.processPublisherCrawlRequestQueue()).claimed).toBe(1);
      const row = await pool.query<CheckRow>(
        `SELECT id, status, adagents_missing_strike, cache_cleared_missing,
                cleared_catalog_authorizations_retired, cleared_legacy_authorizations_removed,
                catalog_authorizations_retired, legacy_authorizations_removed
           FROM publisher_crawl_requests WHERE id = $1`,
        [due.rows[0].id],
      );
      return row.rows[0];
    };

    // The member deletes the file. The hourly crawl sees the 404 every hour:
    // it never counts, but it stamps the failure as recent.
    await age(8);
    await hourlyCrawl404();
    await hourlyCrawl404();
    await expectCacheKept(name, 0);

    // The recent 404 does not keep the publisher out of the sweep.
    expect(await sweep(missing(name, 404))).toMatchObject({ adagents_missing_strike: 1, cache_cleared_missing: false });
    await expectCacheKept(name, 1);

    // The hourly crawl keeps failing in between; the sweep waits out its
    // backoff for an invalid check (twice the threshold) before re-checking.
    await hourlyCrawl404();
    await age(8);
    expect(await sweep(missing(name, 404))).toBeNull();
    await hourlyCrawl404();
    await age(7);
    expect(await sweep(missing(name, 404))).toMatchObject({ adagents_missing_strike: 2, cache_cleared_missing: true });
    await expectCacheCleared(name);
  });

  it('leaves a community catalog row alone', async () => {
    const name = domain('community-row');
    await pool.query(
      `INSERT INTO publishers (domain, source_type, adagents_json) VALUES ($1, 'community', '{"authorized_agents":[]}'::jsonb)`,
      [name],
    );
    for (let i = 0; i < 2; i++) {
      expect((await check(name, missing(name, 404))).adagents_missing_strike).toBeNull();
    }
    expect(await publisher(name)).toMatchObject({ source_type: 'community', has_manifest: true, adagents_missing_checks: 0 });
  });

  it('attributes clears apart from ordinary reconcile removals in the sweep report query', async () => {
    const name = await cachedPublisher('attribution', [KEPT_AGENT, ORPHAN_AGENT]);
    // An ordinary reconcile: the manifest drops ORPHAN_AGENT.
    const reconcile = await check(name, valid(name, [KEPT_AGENT]));
    expect(reconcile).toMatchObject({
      status: 'completed',
      catalog_authorizations_retired: 1,
      legacy_authorizations_removed: 1,
      cache_cleared_missing: false,
      cleared_legacy_authorizations_removed: null,
    });
    await check(name, missing(name, 404));
    await check(name, missing(name, 404));

    // The measurement query from the PR description, narrowed to this fixture.
    const report = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE adagents_missing_strike IS NOT NULL)::int AS missing_checks_counted,
              COUNT(*) FILTER (WHERE cache_cleared_missing)::int AS caches_cleared_missing,
              COALESCE(SUM(cleared_catalog_authorizations_retired), 0)::int AS cleared_catalog_authorizations,
              COALESCE(SUM(cleared_legacy_authorizations_removed), 0)::int AS cleared_legacy_authorizations,
              COALESCE(SUM(catalog_authorizations_retired), 0)::int AS reconcile_catalog_authorizations,
              COALESCE(SUM(legacy_authorizations_removed), 0)::int AS reconcile_legacy_authorizations
         FROM publisher_crawl_requests
        WHERE source = $1 AND publisher_domain = $2`,
      [REVALIDATION_SWEEP_SOURCE, name],
    );
    expect(report.rows[0]).toEqual({
      missing_checks_counted: 2,
      caches_cleared_missing: 1,
      cleared_catalog_authorizations: 1,
      cleared_legacy_authorizations: 1,
      reconcile_catalog_authorizations: 1,
      reconcile_legacy_authorizations: 1,
    });
  });

  describe('recordAdagentsMissingCheck', () => {
    it('counts a request once, so a retried or reclaimed request cannot clear on its own', async () => {
      const name = await cachedPublisher('retried-request');
      const id = randomUUID();
      const lease = randomUUID();
      await pool.query(
        `INSERT INTO publisher_crawl_requests
           (id, publisher_domain, source, requester_type, status, attempts, lease_owner, lease_token,
            lease_expires_at, started_at)
         VALUES ($1, $2, $3, 'system', 'running', 1, 'test-worker', $4, NOW() + INTERVAL '1 minute', NOW())`,
        [id, name, REVALIDATION_SWEEP_SOURCE, lease],
      );
      const db = new PublisherDatabase();
      const input = {
        domain: name,
        statusCode: 404,
        crawlRequestId: id,
        crawlRequestLeaseToken: lease,
        clearThreshold: 2,
        delegationWithdrawn: false,
      };
      await expect(db.recordAdagentsMissingCheck(input)).resolves.toMatchObject({ outcome: 'counted', strike: 1 });
      await expect(db.recordAdagentsMissingCheck(input)).resolves.toMatchObject({
        outcome: 'already_counted',
        consecutiveMissing: 1,
      });
      await expectCacheKept(name, 1);
    });

    it('refuses to count for a request whose lease is gone', async () => {
      const name = await cachedPublisher('lost-lease');
      const id = randomUUID();
      await pool.query(
        `INSERT INTO publisher_crawl_requests
           (id, publisher_domain, source, requester_type, status, attempts, lease_owner, lease_token,
            lease_expires_at, started_at)
         VALUES ($1, $2, $3, 'system', 'running', 1, 'test-worker', $4, NOW() - INTERVAL '1 second', NOW())`,
        [id, name, REVALIDATION_SWEEP_SOURCE, randomUUID()],
      );
      await expect(new PublisherDatabase().recordAdagentsMissingCheck({
        domain: name,
        statusCode: 404,
        crawlRequestId: id,
        crawlRequestLeaseToken: randomUUID(),
        clearThreshold: 2,
        delegationWithdrawn: false,
      })).rejects.toBeInstanceOf(PublisherCrawlLeaseLostError);
      await expectCacheKept(name, 0);
    });
  });
});
