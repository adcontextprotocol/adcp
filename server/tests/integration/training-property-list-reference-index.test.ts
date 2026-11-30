/**
 * Property list reference tokens are found through an index in the durable
 * session store (state.ts). The expiry sweep drops index rows whose session is
 * gone; rows of live sessions stay. Resolution never trusts a row on its own
 * (see the unit suite), so this only bounds the collection's growth.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { structuredSerialize } from '@adcp/sdk/server';
import { initializeDatabase, closeDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  cleanupExpiredSessions,
  getPropertyListReferenceIndex,
  putPropertyListReferenceIndex,
  setStateStore,
} from '../../src/training-agent/state.js';

const prefix = 'property_list_reference_index_test_';
const INDEX = 'training_property_list_references';
const SESSIONS = 'training_sessions';

describe('property list reference index cleanup', () => {
  let pool: Pool;
  beforeAll(async () => {
    pool = initializeDatabase({
      connectionString: process.env.DATABASE_URL || 'postgresql://adcp:localdev@localhost:5432/adcp_test',
    });
    await runMigrations();
    setStateStore(null);
  }, 120000);

  async function clearFixtures() {
    await pool.query('DELETE FROM adcp_state WHERE collection = $1 AND id LIKE $2', [INDEX, `${prefix}%`]);
    await pool.query('DELETE FROM adcp_state WHERE collection = $1 AND id LIKE $2', [SESSIONS, `${prefix}%`]);
  }
  beforeEach(clearFixtures);
  afterAll(async () => {
    await clearFixtures();
    await closeDatabase();
  });

  it('keeps only rows whose live session still holds their list under the same token hash', async () => {
    // The live session holds pl_live under the live row's hash, and pl_rotated
    // under a different hash. pl_deleted is not held at all.
    const live = structuredSerialize({
      propertyLists: new Map([
        ['pl_live', { listId: 'pl_live', authTokenHash: `${prefix}live_row` }],
        ['pl_rotated', { listId: 'pl_rotated', authTokenHash: `${prefix}current_hash` }],
      ]),
    });
    await pool.query(
      'INSERT INTO adcp_state(collection, id, data, updated_at) VALUES ($1, $2, $3::jsonb, now())',
      [SESSIONS, `${prefix}live`, JSON.stringify(live)],
    );
    await pool.query(
      'INSERT INTO adcp_state(collection, id, data, updated_at) VALUES ($1, $2, $3::jsonb, now() - interval \'72 hours\')',
      [SESSIONS, `${prefix}expired`, JSON.stringify({})],
    );
    await putPropertyListReferenceIndex(`${prefix}live_row`, { sessionKey: `${prefix}live`, listId: 'pl_live' });
    await putPropertyListReferenceIndex(`${prefix}expired_row`, { sessionKey: `${prefix}expired`, listId: 'pl_expired' });
    await putPropertyListReferenceIndex(`${prefix}orphan_row`, { sessionKey: `${prefix}never_existed`, listId: 'pl_orphan' });
    await putPropertyListReferenceIndex(`${prefix}deleted_row`, { sessionKey: `${prefix}live`, listId: 'pl_deleted' });
    await putPropertyListReferenceIndex(`${prefix}rotated_row`, { sessionKey: `${prefix}live`, listId: 'pl_rotated' });

    await cleanupExpiredSessions();

    expect(await getPropertyListReferenceIndex(`${prefix}live_row`)).toEqual({
      sessionKey: `${prefix}live`,
      listId: 'pl_live',
    });
    expect(await getPropertyListReferenceIndex(`${prefix}expired_row`)).toBeNull();
    expect(await getPropertyListReferenceIndex(`${prefix}orphan_row`)).toBeNull();
    expect(await getPropertyListReferenceIndex(`${prefix}deleted_row`)).toBeNull();
    expect(await getPropertyListReferenceIndex(`${prefix}rotated_row`)).toBeNull();
  });
});
