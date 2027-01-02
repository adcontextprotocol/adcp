/**
 * adcp#9083: two intent checks for one owner, run by two processes that share
 * only PostgreSQL, must not both pass on the same headroom.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, getPool, initializeDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { withAggregationLock } from '../../src/training-agent/governance-aggregation.js';

const testUrl = process.env.DATABASE_URL;
const runId = randomUUID();
const owner = `https://buyer-${runId}.example`;
const planId = `plan-aggregation-lock-${runId}`;
const applicationName = `aggregation-lock-${runId.slice(0, 8)}`;

type Result = Record<string, any>;

// Each client is its own process with its own pool and in-process queue, so the
// database is the only thing that can order the two of them.
function processClient() {
  const program = `
    import { createInterface } from 'node:readline';
    import { initializeDatabase, closeDatabase } from ${JSON.stringify(new URL('../../src/db/client.ts', import.meta.url).href)};
    await import(${JSON.stringify(new URL('../../src/training-agent/index.ts', import.meta.url).href)});
    const { handleSyncPlans, handleCheckGovernance } = await import(${JSON.stringify(new URL('../../src/training-agent/governance-handlers.ts', import.meta.url).href)});
    const { runWithSessionContext, flushDirtySessions } = await import(${JSON.stringify(new URL('../../src/training-agent/state.ts', import.meta.url).href)});
    const ctx = { mode: 'open', authenticatedAgentUrl: process.env.LOCK_TEST_OWNER, servedAdcpVersion: '4.0' };
    initializeDatabase({ connectionString: process.env.DATABASE_URL });
    console.log('LOCK_RESULT=' + JSON.stringify({ ready: true }));
    try {
      for await (const line of createInterface({ input: process.stdin })) {
        const { operation, args } = JSON.parse(line);
        const result = await runWithSessionContext(async () => {
          const handled = await (operation === 'sync' ? handleSyncPlans : handleCheckGovernance)(args, ctx);
          await flushDirtySessions();
          return handled;
        });
        console.log('LOCK_RESULT=' + JSON.stringify(result));
      }
    } finally { await closeDatabase(); }
  `;
  const url = new URL(testUrl!);
  url.searchParams.set('application_name', applicationName);
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', program], {
    env: { ...process.env, DATABASE_URL: url.href, LOCK_TEST_OWNER: owner },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', bytes => { stderr = (stderr + String(bytes)).slice(-16_384); });
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const timeout = setTimeout(() => child.kill(), 150_000);
  const read = async (): Promise<Result> => {
    for (;;) {
      const line = await lines.next();
      if (line.done) throw new Error(`Aggregation lock child exited without a result: ${stderr}`);
      if (line.value.startsWith('LOCK_RESULT=')) return JSON.parse(line.value.slice('LOCK_RESULT='.length));
    }
  };
  return {
    ready: read,
    async call(operation: 'sync' | 'check', args: Record<string, unknown>) {
      child.stdin.write(JSON.stringify({ operation, args }) + '\n');
      return read();
    },
    async close() {
      child.stdin.end();
      try {
        const [code] = await exited;
        expect(code, stderr).toBe(0);
      } finally { clearTimeout(timeout); }
    },
  };
}

const intent = (amount: number, seller: string) => ({
  plan_id: planId,
  caller: owner,
  target_agent: seller,
  tool: 'create_media_buy',
  purchase_type: 'media_buy',
  proposed_commitment: { amount, currency: 'USD' },
  payload: { total_budget: { amount, currency: 'USD' } },
});

describe.skipIf(!testUrl)('aggregated committed spend across real PostgreSQL processes', () => {
  let pool: Pool;
  const clients: Array<ReturnType<typeof processClient>> = [];

  beforeAll(async () => {
    initializeDatabase({ connectionString: testUrl! });
    await runMigrations();
    pool = new Pool({ connectionString: testUrl, max: 3, connectionTimeoutMillis: 5000 });
    clients.push(processClient(), processClient());
    await Promise.all(clients.map(client => client.ready()));
  }, 180_000);

  afterAll(async () => {
    try {
      await Promise.all(clients.map(client => client.close()));
      await pool?.query(
        "DELETE FROM adcp_state WHERE collection = 'training_sessions' AND position($1 in data::text) > 0",
        [planId],
      );
    } finally {
      await pool?.end();
      await closeDatabase();
    }
  });

  it('passes only one of two simultaneous checks that share the headroom', async () => {
    const [first, second] = clients;
    const now = Date.now();
    const synced = await first!.call('sync', {
      plans: [{
        plan_id: planId,
        brand: { domain: `brand-${runId}.example` },
        objectives: 'Two processes share one spend-approval limit.',
        budget: { total: 1_000_000, currency: 'USD', reallocation_threshold: 10_000 },
        flight: {
          start: new Date(now - 86_400_000).toISOString(),
          end: new Date(now + 30 * 86_400_000).toISOString(),
        },
        countries: ['US'],
      }],
    });
    expect(synced.errors, JSON.stringify(synced)).toBeUndefined();

    // Hold the session row, so that neither process can record its hold until
    // both checks are in flight. Reads are not blocked: without a lock shared
    // between the processes, both would see no earlier spend and both pass.
    const barrier = await pool.connect();
    let checks: Promise<Result[]>;
    try {
      await barrier.query('BEGIN');
      const locked = await barrier.query(
        "SELECT id FROM adcp_state WHERE collection = 'training_sessions' AND position($1 in data::text) > 0 FOR UPDATE",
        [planId],
      );
      expect(locked.rowCount).toBe(1);

      checks = Promise.all([
        first!.call('check', intent(6_000, 'https://seller-one.example/mcp')),
        second!.call('check', intent(6_000, 'https://seller-two.example/mcp')),
      ]);
      checks.catch(() => {});

      await expect.poll(async () => (await pool.query<{ waiting: number }>(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND application_name = $1 AND wait_event_type = 'Lock'`,
        [applicationName],
      )).rows[0]!.waiting, { timeout: 30_000, interval: 100 }).toBe(2);
    } finally {
      await barrier.query('COMMIT');
      barrier.release();
    }

    const results = await checks!;
    expect(results.map(result => result.verdict).sort(), JSON.stringify(results))
      .toEqual(['approved', 'denied']);
    const denied = results.find(result => result.verdict === 'denied')!;
    expect(denied.findings.map((finding: Result) => finding.category_id)).toContain('human_review');

    // The one recorded hold is $6,000: $4,000 more still fits the limit.
    const fits = await second!.call('check', intent(4_000, 'https://seller-two.example/mcp'));
    expect(fits.verdict, JSON.stringify(fits)).toBe('approved');
    const over = await first!.call('check', intent(1, 'https://seller-one.example/mcp'));
    expect(over.verdict, JSON.stringify(over)).toBe('denied');
  }, 150_000);

  it('stops waiting when another process keeps the lock, then recovers', async () => {
    const holder = await pool.connect();
    const key = 'hashtextextended(\'training-governance-aggregation\', 0)';
    let evaluated = false;
    try {
      await holder.query(`SELECT pg_advisory_lock(${key})`);
      await expect(withAggregationLock(async () => { evaluated = true; }, 300))
        .rejects.toThrow('Another governance check is still being recorded');
      expect(evaluated).toBe(false);
    } finally {
      await holder.query(`SELECT pg_advisory_unlock(${key})`);
      holder.release();
    }
    await expect(withAggregationLock(async () => 'ran')).resolves.toBe('ran');
    // The lock is free again and the wait limit did not stay on the connection.
    const free = await pool.query<{ acquired: boolean }>(
      `SELECT pg_try_advisory_xact_lock(${key}) AS acquired`,
    );
    expect(free.rows[0]!.acquired).toBe(true);
    const limits = await getPool().query<{ lock_timeout: string }>('SHOW lock_timeout');
    expect(limits.rows[0]!.lock_timeout).toBe('0');
  }, 30_000);
});
