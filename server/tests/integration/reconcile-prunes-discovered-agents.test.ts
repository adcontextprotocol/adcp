/**
 * When a publisher drops an agent from its adagents.json, the reconcile
 * removes that publisher's adagents_json authorization row. It must also
 * remove the agent's discovered_agents row once no publisher authorizes it
 * any more; otherwise listAllProbeableAgents keeps returning it and the
 * crawler probes a dead entry hourly forever (the row has no expires_at,
 * so deleteExpired never reaches it).
 *
 * These pin what the prune may and may not delete: an agent another
 * publisher still lists, a registered agent, and rows from other source
 * types all survive.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { Pool } from 'pg';
import { initializeDatabase, closeDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { FederatedIndexDatabase } from '../../src/db/federated-index-db.js';
import { FederatedIndexService } from '../../src/federated-index.js';

const PUBLISHER = 'pub-a.prune-discovered.example';
const OTHER_PUBLISHER = 'pub-b.prune-discovered.example';
const PUBLISHERS = [PUBLISHER, OTHER_PUBLISHER];
const ORG_ID = 'org_prune_discovered_test';

const DROPPED = 'https://dropped.prune-discovered.example/mcp';
const SHARED = 'https://shared.prune-discovered.example/mcp';
const HOSTED = 'https://hosted.prune-discovered.example/mcp';
const REGISTERED = 'https://registered.prune-discovered.example/mcp';
const CLAIMED = 'https://claimed.prune-discovered.example/mcp';
const SLASHED = 'https://slashed.prune-discovered.example/mcp';
const UNRELATED = 'https://unrelated.prune-discovered.example/mcp';
const KEPT = 'https://kept.prune-discovered.example/mcp';
const STALE = 'https://stale.prune-discovered.example/mcp';
const FRESH = 'https://fresh.prune-discovered.example/mcp';

const ALL_AGENTS = [
  DROPPED, SHARED, HOSTED, REGISTERED, `${REGISTERED}/`, CLAIMED, SLASHED, `${SLASHED}/`,
  UNRELATED, KEPT, STALE, FRESH,
];

describe('reconcileAdagentsAuthorizations prunes orphaned discovered agents', () => {
  let pool: Pool;
  let federatedIndex: FederatedIndexService;
  let db: FederatedIndexDatabase;

  async function clearFixtures(): Promise<void> {
    await pool.query(
      `DELETE FROM agent_publisher_authorizations WHERE publisher_domain = ANY($1::text[])`,
      [PUBLISHERS],
    );
    await pool.query(`DELETE FROM discovered_agents WHERE agent_url = ANY($1::text[])`, [ALL_AGENTS]);
    await pool.query(`DELETE FROM agent_health_snapshot WHERE agent_url = ANY($1::text[])`, [ALL_AGENTS]);
    await pool.query(`DELETE FROM agent_capabilities_snapshot WHERE agent_url = ANY($1::text[])`, [ALL_AGENTS]);
    await pool.query(`DELETE FROM agent_registry_metadata WHERE agent_url = ANY($1::text[])`, [ALL_AGENTS]);
    await pool.query(`DELETE FROM member_profiles WHERE workos_organization_id = $1`, [ORG_ID]);
    await pool.query(`DELETE FROM organizations WHERE workos_organization_id = $1`, [ORG_ID]);
  }

  async function discover(agentUrl: string, sourceType = 'adagents_json'): Promise<void> {
    await pool.query(
      `INSERT INTO discovered_agents (agent_url, source_type, source_domain, agent_type)
       VALUES ($1, $2, $3, 'sales')`,
      [agentUrl, sourceType, PUBLISHER],
    );
  }

  async function authorize(agentUrl: string, publisherDomain: string, source = 'adagents_json'): Promise<void> {
    await pool.query(
      `INSERT INTO agent_publisher_authorizations (agent_url, publisher_domain, source)
       VALUES ($1, $2, $3)`,
      [agentUrl, publisherDomain, source],
    );
  }

  /** Back-date a row past the sweep's grace period. */
  async function age(agentUrl: string, hours = 48): Promise<void> {
    await pool.query(
      `UPDATE discovered_agents
          SET discovered_at = NOW() - make_interval(hours => $2),
              last_validated = NOW() - make_interval(hours => $2)
        WHERE agent_url = $1`,
      [agentUrl, hours],
    );
  }

  async function registerAgent(agentUrl: string): Promise<void> {
    await pool.query(
      `INSERT INTO organizations (workos_organization_id, name, is_personal, created_at, updated_at)
       VALUES ($1, 'Prune Discovered Test Org', true, NOW(), NOW())
       ON CONFLICT (workos_organization_id) DO NOTHING`,
      [ORG_ID],
    );
    await pool.query(
      `INSERT INTO member_profiles (workos_organization_id, display_name, slug, is_public, agents)
       VALUES ($1, 'Prune Discovered Test', 'prune-discovered-test', false, $2::jsonb)`,
      [ORG_ID, JSON.stringify([{ url: agentUrl, visibility: 'private', type: 'sales' }])],
    );
  }

  async function discoveredUrls(): Promise<string[]> {
    const result = await pool.query<{ agent_url: string }>(
      `SELECT agent_url FROM discovered_agents WHERE agent_url = ANY($1::text[]) ORDER BY agent_url`,
      [ALL_AGENTS],
    );
    return result.rows.map(row => row.agent_url);
  }

  async function probeableUrls(): Promise<Set<string>> {
    const agents = await federatedIndex.listAllProbeableAgents();
    return new Set(agents.map(agent => agent.url));
  }

  beforeAll(async () => {
    pool = initializeDatabase({
      connectionString: process.env.DATABASE_URL || 'postgresql://adcp:localdev@localhost:5432/adcp_test',
    });
    await runMigrations();
    federatedIndex = new FederatedIndexService();
    db = new FederatedIndexDatabase();
  });

  beforeEach(async () => {
    await clearFixtures();
    // KEPT stays in PUBLISHER's manifest throughout; every test reconciles
    // to [KEPT], so every other PUBLISHER authorization becomes stale.
    await discover(KEPT);
    await authorize(KEPT, PUBLISHER);
  });

  afterAll(async () => {
    await clearFixtures();
    await closeDatabase();
  });

  it('prunes an agent dropped by its only publisher, with its probe snapshots', async () => {
    await discover(DROPPED);
    await authorize(DROPPED, PUBLISHER);
    await pool.query(
      `INSERT INTO agent_health_snapshot (agent_url, online, checked_at) VALUES ($1, false, NOW())`,
      [DROPPED],
    );
    await pool.query(
      `INSERT INTO agent_capabilities_snapshot (agent_url, protocol, last_discovered) VALUES ($1, 'mcp', NOW())`,
      [DROPPED],
    );
    await pool.query(
      `INSERT INTO agent_registry_metadata (agent_url, monitoring_paused) VALUES ($1, true)`,
      [DROPPED],
    );
    expect((await probeableUrls()).has(DROPPED)).toBe(true);

    const result = await db.reconcileAdagentsAuthorizations(PUBLISHER, [KEPT]);

    expect(result).toEqual({ authorizationsRemoved: 1, agentsPruned: [DROPPED] });
    expect(await discoveredUrls()).toEqual([KEPT]);
    expect((await probeableUrls()).has(DROPPED)).toBe(false);
    const health = await pool.query(`SELECT 1 FROM agent_health_snapshot WHERE agent_url = $1`, [DROPPED]);
    const capabilities = await pool.query(
      `SELECT 1 FROM agent_capabilities_snapshot WHERE agent_url = $1`,
      [DROPPED],
    );
    expect(health.rowCount).toBe(0);
    expect(capabilities.rowCount).toBe(0);
    // Operator settings outlive the agent dropping out of the index.
    const metadata = await pool.query<{ monitoring_paused: boolean }>(
      `SELECT monitoring_paused FROM agent_registry_metadata WHERE agent_url = $1`,
      [DROPPED],
    );
    expect(metadata.rows).toEqual([{ monitoring_paused: true }]);
  });

  it('keeps an agent another publisher still lists', async () => {
    await discover(SHARED);
    await authorize(SHARED, PUBLISHER);
    await authorize(SHARED, OTHER_PUBLISHER);
    await pool.query(
      `INSERT INTO agent_health_snapshot (agent_url, online, checked_at) VALUES ($1, true, NOW())`,
      [SHARED],
    );

    const result = await db.reconcileAdagentsAuthorizations(PUBLISHER, [KEPT]);

    expect(result).toEqual({ authorizationsRemoved: 1, agentsPruned: [] });
    expect(await discoveredUrls()).toEqual([KEPT, SHARED].sort());
    expect((await probeableUrls()).has(SHARED)).toBe(true);
    const health = await pool.query(`SELECT 1 FROM agent_health_snapshot WHERE agent_url = $1`, [SHARED]);
    expect(health.rowCount).toBe(1);
  });

  it('keeps an agent another publisher authorizes through an AAO-hosted manifest', async () => {
    await discover(HOSTED);
    await authorize(HOSTED, PUBLISHER);
    await authorize(HOSTED, OTHER_PUBLISHER, 'aao_hosted');

    const result = await db.reconcileAdagentsAuthorizations(PUBLISHER, [KEPT]);

    expect(result.agentsPruned).toEqual([]);
    expect(await discoveredUrls()).toContain(HOSTED);
  });

  it('prunes an agent whose only remaining authorization is an unverified agent_claim', async () => {
    await discover(CLAIMED);
    await authorize(CLAIMED, PUBLISHER);
    await authorize(CLAIMED, OTHER_PUBLISHER, 'agent_claim');

    const result = await db.reconcileAdagentsAuthorizations(PUBLISHER, [KEPT]);

    expect(result.agentsPruned).toEqual([CLAIMED]);
    expect(await discoveredUrls()).toEqual([KEPT]);
    // The claim itself belongs to another flow and is left alone.
    const claim = await pool.query(
      `SELECT 1 FROM agent_publisher_authorizations WHERE agent_url = $1 AND source = 'agent_claim'`,
      [CLAIMED],
    );
    expect(claim.rowCount).toBe(1);
  });

  it('keeps a registered agent, whatever its visibility', async () => {
    await registerAgent(REGISTERED);
    await discover(REGISTERED);
    await authorize(REGISTERED, PUBLISHER);

    const result = await db.reconcileAdagentsAuthorizations(PUBLISHER, [KEPT]);

    expect(result).toEqual({ authorizationsRemoved: 1, agentsPruned: [] });
    expect(await discoveredUrls()).toContain(REGISTERED);
  });

  it('never deletes a row from another source type', async () => {
    // Learned from a sales agent's list_authorized_properties, but the same
    // agent was also in PUBLISHER's manifest and has just been dropped.
    await discover(CLAIMED, 'list_authorized_properties');
    await authorize(CLAIMED, PUBLISHER);

    const result = await db.reconcileAdagentsAuthorizations(PUBLISHER, [KEPT]);

    expect(result).toEqual({ authorizationsRemoved: 1, agentsPruned: [] });
    const row = await pool.query<{ source_type: string }>(
      `SELECT source_type FROM discovered_agents WHERE agent_url = $1`,
      [CLAIMED],
    );
    expect(row.rows).toEqual([{ source_type: 'list_authorized_properties' }]);
  });

  it('only considers agents this reconcile de-authorized', async () => {
    // An adagents_json row no publisher authorizes, but which this
    // reconcile did not touch (for example a sales candidate). Out of scope.
    await discover(UNRELATED);
    await discover(DROPPED);
    await authorize(DROPPED, PUBLISHER);

    const result = await db.reconcileAdagentsAuthorizations(PUBLISHER, [KEPT]);

    expect(result.agentsPruned).toEqual([DROPPED]);
    expect(await discoveredUrls()).toEqual([KEPT, UNRELATED].sort());
  });

  it('matches the discovered row by registry key, not by exact spelling', async () => {
    // Stored with a trailing slash, authorized without one: one agent.
    await discover(`${SLASHED}/`);
    await authorize(SLASHED, PUBLISHER);

    const result = await db.reconcileAdagentsAuthorizations(PUBLISHER, [KEPT]);

    expect(result.agentsPruned).toEqual([`${SLASHED}/`]);
    expect(await discoveredUrls()).toEqual([KEPT]);
  });

  it('treats another publisher authorizing a different spelling of the key as still listed', async () => {
    await discover(SLASHED);
    await authorize(SLASHED, PUBLISHER);
    await authorize(`${SLASHED}/`, OTHER_PUBLISHER);

    const result = await db.reconcileAdagentsAuthorizations(PUBLISHER, [KEPT]);

    expect(result.agentsPruned).toEqual([]);
    expect(await discoveredUrls()).toContain(SLASHED);
  });

  it('prunes nothing when the manifest still lists every agent', async () => {
    await discover(DROPPED);
    await authorize(DROPPED, PUBLISHER);

    const result = await db.reconcileAdagentsAuthorizations(PUBLISHER, [KEPT, DROPPED]);

    expect(result).toEqual({ authorizationsRemoved: 0, agentsPruned: [] });
    expect(await discoveredUrls()).toEqual([DROPPED, KEPT].sort());
  });

  it('prunes through the service the crawler calls', async () => {
    await discover(DROPPED);
    await authorize(DROPPED, PUBLISHER);

    await federatedIndex.reconcileAdagentsAuthorizations(PUBLISHER, [KEPT]);

    expect(await discoveredUrls()).toEqual([KEPT]);
  });

  describe('periodic sweep', () => {
    async function sweptOurs(options?: { gracePeriodHours?: number; limit?: number }): Promise<string[]> {
      const result = await db.sweepOrphanedAdagentsAgents(options);
      return result.agentsPruned.filter(url => ALL_AGENTS.includes(url)).sort();
    }

    it('prunes a pre-existing orphan no reconcile ever touches', async () => {
      // De-authorized long ago: no authorization row left anywhere, so no
      // reconcile will see it as stale again.
      await discover(STALE);
      await age(STALE);
      await pool.query(
        `INSERT INTO agent_health_snapshot (agent_url, online, checked_at) VALUES ($1, false, NOW())`,
        [STALE],
      );
      await pool.query(
        `INSERT INTO agent_capabilities_snapshot (agent_url, protocol, last_discovered) VALUES ($1, 'mcp', NOW())`,
        [STALE],
      );
      await pool.query(`INSERT INTO agent_registry_metadata (agent_url) VALUES ($1)`, [STALE]);
      expect((await probeableUrls()).has(STALE)).toBe(true);

      expect(await sweptOurs()).toEqual([STALE]);

      expect(await discoveredUrls()).toEqual([KEPT]);
      expect((await probeableUrls()).has(STALE)).toBe(false);
      const health = await pool.query(`SELECT 1 FROM agent_health_snapshot WHERE agent_url = $1`, [STALE]);
      const capabilities = await pool.query(
        `SELECT 1 FROM agent_capabilities_snapshot WHERE agent_url = $1`,
        [STALE],
      );
      const metadata = await pool.query(`SELECT 1 FROM agent_registry_metadata WHERE agent_url = $1`, [STALE]);
      expect(health.rowCount).toBe(0);
      expect(capabilities.rowCount).toBe(0);
      expect(metadata.rowCount).toBe(1);
    });

    it('keeps an orphan inside the grace period', async () => {
      // Just inserted: a crawl may be about to write its authorization.
      await discover(FRESH);
      // Discovered long ago but re-recorded by a crawl an hour ago.
      await discover(STALE);
      await age(STALE);
      await pool.query(
        `UPDATE discovered_agents SET last_validated = NOW() - INTERVAL '1 hour' WHERE agent_url = $1`,
        [STALE],
      );

      expect(await sweptOurs()).toEqual([]);
      expect(await discoveredUrls()).toEqual([FRESH, KEPT, STALE].sort());
    });

    it('keeps still-authorized agents, under any source that counts and any spelling of the key', async () => {
      await discover(SHARED);
      await authorize(SHARED, OTHER_PUBLISHER);
      await discover(HOSTED);
      await authorize(HOSTED, OTHER_PUBLISHER, 'aao_hosted');
      await discover(SLASHED);
      await authorize(`${SLASHED}/`, OTHER_PUBLISHER);
      for (const url of [KEPT, SHARED, HOSTED, SLASHED]) await age(url);

      expect(await sweptOurs()).toEqual([]);
      expect(await discoveredUrls()).toEqual([HOSTED, KEPT, SHARED, SLASHED].sort());
    });

    it('does not count an agent_claim as an authorization', async () => {
      await discover(CLAIMED);
      await authorize(CLAIMED, OTHER_PUBLISHER, 'agent_claim');
      await age(CLAIMED);

      expect(await sweptOurs()).toEqual([CLAIMED]);
    });

    it('keeps registered agents, including under another spelling of the key', async () => {
      await registerAgent(`${REGISTERED}/`);
      await discover(REGISTERED);
      await age(REGISTERED);

      expect(await sweptOurs()).toEqual([]);
      expect(await discoveredUrls()).toContain(REGISTERED);
    });

    it('never deletes a row from another source type', async () => {
      await discover(UNRELATED, 'list_authorized_properties');
      await age(UNRELATED);

      expect(await sweptOurs()).toEqual([]);
      expect(await discoveredUrls()).toContain(UNRELATED);
    });

    it('examines at most `limit` rows per run', async () => {
      await discover(STALE);
      await discover(DROPPED);
      await age(STALE, 72);
      await age(DROPPED, 48);

      const first = await db.sweepOrphanedAdagentsAgents({ limit: 1 });
      // Other suites' rows can share this database, so only the bound is
      // asserted, not which row it was.
      expect(first.examined).toBe(1);
      expect(first.agentsPruned.length).toBeLessThanOrEqual(1);
    });

    it('is a no-op when there is nothing to prune', async () => {
      await age(KEPT);
      expect(await sweptOurs()).toEqual([]);
      expect(await discoveredUrls()).toEqual([KEPT]);
    });

    it('runs through the service the crawler calls', async () => {
      await discover(STALE);
      await age(STALE);

      const result = await federatedIndex.sweepOrphanedAdagentsAgents();

      expect(result.pruned).toBeGreaterThanOrEqual(1);
      expect(await discoveredUrls()).toEqual([KEPT]);
    });
  });
});
