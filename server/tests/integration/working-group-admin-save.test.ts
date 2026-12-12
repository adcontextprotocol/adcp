import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDatabase, initializeDatabase, query } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { WorkingGroupDatabase } from '../../src/db/working-group-db.js';

/**
 * adcp#9498: the admin committee modal re-sends the full leader list on every
 * save. A leader row whose credential can no longer receive new authority (an
 * unlinked Slack-only leader, or a deleted account) made every save of that
 * committee fail, even when only the description changed.
 */

const PREFIX = 'user_wg9498_';
const ACTIVE_LEADER = `${PREFIX}active_leader`;
const NEW_LEADER = `${PREFIX}new_leader`;
// A WorkOS account deleted after it was made a leader: its users row and
// identity binding are gone, but the working_group_leaders row remains.
const DELETED_USER = `${PREFIX}deleted_user`;
// Slack-only leader: a Slack user ID with no linked WorkOS account and no
// users row. getLeaders() explicitly supports these legacy rows.
const SLACK_ONLY_LEADER = 'UWG9498SLACKONLY';

const CHAPTER_SLUG = 'wg9498-australia-chapter';
const WORKING_GROUP_SLUG = 'wg9498-protocol-working-group';

const db = new WorkingGroupDatabase();

async function cleanup(): Promise<void> {
  const groups = await query<{ id: string }>(
    'SELECT id FROM working_groups WHERE slug = ANY($1)',
    [[CHAPTER_SLUG, WORKING_GROUP_SLUG]],
  );
  const ids = groups.rows.map((row) => row.id);
  if (ids.length > 0) {
    await query('DELETE FROM working_group_leaders WHERE working_group_id = ANY($1::uuid[])', [ids]);
    await query('DELETE FROM working_group_memberships WHERE working_group_id = ANY($1::uuid[])', [ids]);
    await query('DELETE FROM working_groups WHERE id = ANY($1::uuid[])', [ids]);
  }
  await query('DELETE FROM authorization_epochs WHERE workos_user_id LIKE $1', [`${PREFIX}%`]);
  await query('DELETE FROM users WHERE workos_user_id LIKE $1', [`${PREFIX}%`]);
}

async function seedUser(id: string): Promise<void> {
  await query(
    `INSERT INTO users (
       workos_user_id, email, first_name, last_name, email_verified,
       workos_created_at, workos_updated_at, created_at, updated_at
     ) VALUES ($1, $2, 'Test', 'Leader', TRUE, NOW(), NOW(), NOW(), NOW())`,
    [id, `${id}@wg9498.example`],
  );
}

async function seedGroup(slug: string, committeeType: string, leaderIds: string[]): Promise<string> {
  const result = await query<{ id: string }>(
    `INSERT INTO working_groups (name, slug, description, committee_type, region, status)
     VALUES ($1, $2, 'Original mission statement.', $3, $4, 'active')
     RETURNING id`,
    [
      committeeType === 'chapter' ? 'Australia Chapter' : 'Protocol Working Group',
      slug,
      committeeType,
      committeeType === 'chapter' ? 'APAC' : null,
    ],
  );
  const id = result.rows[0].id;
  for (const leaderId of leaderIds) {
    await query(
      'INSERT INTO working_group_leaders (working_group_id, user_id) VALUES ($1, $2)',
      [id, leaderId],
    );
  }
  return id;
}

/** The body admin-working-groups.html sends from saveGroup(). */
async function adminSavePayload(id: string, description: string) {
  const group = await db.getWorkingGroupById(id);
  if (!group) throw new Error('group missing');
  return {
    name: group.name,
    slug: group.slug,
    description,
    slack_channel_url: group.slack_channel_url || null,
    status: group.status,
    committee_type: group.committee_type,
    region: group.committee_type === 'chapter' ? group.region || null : null,
    parent_id: group.parent_id || null,
    is_private: group.is_private,
    display_order: group.display_order || 0,
    leader_user_ids: (group.leaders ?? []).map((leader) => leader.user_id),
    topics: [],
    event_start_date: null,
    event_end_date: null,
    event_location: null,
    website_url: null,
    logo_url: null,
  };
}

async function leaderIds(groupId: string): Promise<string[]> {
  const result = await query<{ user_id: string }>(
    'SELECT user_id FROM working_group_leaders WHERE working_group_id = $1',
    [groupId],
  );
  return result.rows.map((row) => row.user_id).sort();
}

describe('admin committee save with legacy leaders (adcp#9498)', () => {
  beforeAll(async () => {
    initializeDatabase({
      connectionString:
        process.env.DATABASE_URL || 'postgresql://adcp:localdev@localhost:53198/adcp_test',
    });
    await runMigrations();
  }, 120_000);

  beforeEach(async () => {
    await cleanup();
    await seedUser(ACTIVE_LEADER);
    await seedUser(NEW_LEADER);
  });

  afterAll(async () => {
    await cleanup();
    await closeDatabase();
  });

  it.each([
    ['chapter', CHAPTER_SLUG, 'chapter'],
    ['working group', WORKING_GROUP_SLUG, 'working_group'],
  ])('saves a %s description when an unchanged leader is a Slack-only legacy row', async (_label, slug, type) => {
    const id = await seedGroup(slug, type, [ACTIVE_LEADER, SLACK_ONLY_LEADER]);
    const payload = await adminSavePayload(id, 'Shorter mission statement.');

    const updated = await db.updateWorkingGroup(id, payload);

    expect(updated?.description).toBe('Shorter mission statement.');
    expect(await leaderIds(id)).toEqual([SLACK_ONLY_LEADER, ACTIVE_LEADER].sort());
  });

  it('saves a description when an unchanged leader is a deleted account', async () => {
    const id = await seedGroup(CHAPTER_SLUG, 'chapter', [ACTIVE_LEADER, DELETED_USER]);
    const payload = await adminSavePayload(id, 'Updated chapter mission.');

    const updated = await db.updateWorkingGroup(id, payload);

    expect(updated?.description).toBe('Updated chapter mission.');
    expect(await leaderIds(id)).toEqual([ACTIVE_LEADER, DELETED_USER].sort());
  });

  it('adds an active leader while keeping a legacy leader', async () => {
    const id = await seedGroup(CHAPTER_SLUG, 'chapter', [ACTIVE_LEADER, SLACK_ONLY_LEADER]);
    const payload = await adminSavePayload(id, 'Mission with a new co-lead.');
    payload.leader_user_ids.push(NEW_LEADER);

    await db.updateWorkingGroup(id, payload);

    expect(await leaderIds(id)).toEqual([ACTIVE_LEADER, NEW_LEADER, SLACK_ONLY_LEADER].sort());
    const membership = await query<{ status: string }>(
      `SELECT status FROM working_group_memberships
        WHERE working_group_id = $1 AND workos_user_id = $2`,
      [id, NEW_LEADER],
    );
    expect(membership.rows[0]?.status).toBe('active');
  });

  it('removes a legacy leader without touching the others', async () => {
    const id = await seedGroup(CHAPTER_SLUG, 'chapter', [ACTIVE_LEADER, SLACK_ONLY_LEADER]);
    const payload = await adminSavePayload(id, 'Original mission statement.');
    payload.leader_user_ids = [ACTIVE_LEADER];

    await db.updateWorkingGroup(id, payload);

    expect(await leaderIds(id)).toEqual([ACTIVE_LEADER]);
  });

  it('still refuses to add a leader without an active credential, and writes nothing', async () => {
    const id = await seedGroup(WORKING_GROUP_SLUG, 'working_group', [ACTIVE_LEADER]);
    const payload = await adminSavePayload(id, 'This edit must not persist.');
    payload.leader_user_ids.push(DELETED_USER);

    await expect(db.updateWorkingGroup(id, payload)).rejects.toThrow(
      'Cannot assign leadership to an inactive credential',
    );

    const group = await db.getWorkingGroupById(id);
    expect(group?.description).toBe('Original mission statement.');
    expect(await leaderIds(id)).toEqual([ACTIVE_LEADER]);
  });
});
