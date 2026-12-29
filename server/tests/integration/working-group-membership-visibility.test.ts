import express from 'express';
import request from 'supertest';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/middleware/auth.js', () => {
  const optionalAuth = (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    const identity = req.header('x-test-user');
    if (identity) {
      req.user = { id: identity, email: `${identity}@example.com` } as Express.Request['user'];
    }
    next();
  };
  const passthrough = (_req: express.Request, _res: express.Response, next: express.NextFunction) => next();
  return {
    optionalAuth,
    requireAuth: optionalAuth,
    requireAdmin: passthrough,
    requireGlobalAdmin: [optionalAuth, passthrough, passthrough],
    createRequireWorkingGroupLeader: () => passthrough,
    createRequireWorkingGroupMember: () => passthrough,
  };
});

vi.mock('../../src/addie/mcp/admin-tools.js', () => ({
  invalidateWebAdminStatusCache: vi.fn(),
  isWebUserAAOAdmin: vi.fn(async (userId: string) => userId === 'visibility-admin'),
}));

vi.mock('../../src/addie/admin-status-lookup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/addie/admin-status-lookup.js')>();
  const checkMembership = vi.fn(async (userId: string) => userId === 'visibility-admin');
  const resolve = async (principal: any, email?: string | null) => {
    const id = typeof principal === 'string' ? principal : principal.authWorkosUserId ?? principal.id;
    return actual.decideAAOAdminAccess(await checkMembership(id), typeof principal === 'string' ? email : principal.email);
  };
  return {
    ...actual,
    isWebUserAAOAdmin: checkMembership,
    resolveWebUserAAOAdminAccess: resolve,
    isAuthenticatedUserAAOAdmin: async (principal: any) => (await resolve(principal)).isAdmin,
  };
});
vi.mock('../../src/addie/index.js', () => ({ invalidateMemberContextCache: vi.fn() }));
vi.mock('../../src/addie/jobs/committee-document-indexer.js', () => ({ reindexDocument: vi.fn() }));
vi.mock('../../src/addie/mcp/docs-indexer.js', () => ({ refreshWorkingGroupDocs: vi.fn() }));
vi.mock('../../src/slack/sync.js', () => ({
  syncWorkingGroupMembersFromSlack: vi.fn(),
  syncAllWorkingGroupMembersFromSlack: vi.fn(),
}));
vi.mock('../../src/notifications/slack.js', () => ({ notifyPublishedPost: vi.fn() }));
vi.mock('../../src/notifications/notification-service.js', () => ({ notifyUser: vi.fn() }));
vi.mock('../../src/slack/client.js', () => ({
  createChannel: vi.fn(),
  setChannelPurpose: vi.fn(),
  sendChannelMessage: vi.fn(),
  inviteToChannel: vi.fn(),
  isSlackConfigured: vi.fn(() => false),
}));
vi.mock('../../src/addie/services/wg-welcome.js', () => ({ sendWgWelcomeMessage: vi.fn() }));

import { initializeDatabase, closeDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createCommitteeRouters } from '../../src/routes/committees.js';

const databaseUrl = process.env.DATABASE_URL || 'postgresql://adcp:localdev@localhost:5432/adcp_test';
const suffix = `wgvis-${process.pid}-${Date.now()}`;

const slugs = {
  chapter: `${suffix}-chapter`,
  other: `${suffix}-other`,
};

const orgs = {
  company: `org_${suffix}_company`,
  personal: `org_${suffix}_personal`,
};

const users = {
  publicMember: `user_${suffix}_public`,
  publicPersonalOrg: `user_${suffix}_public_personal`,
  publicNoName: `user_${suffix}_public_noname`,
  privateMember: `user_${suffix}_private`,
  inactivePublic: `user_${suffix}_inactive`,
  leader: `user_${suffix}_leader`,
  otherLeader: `user_${suffix}_other_leader`,
  admin: 'visibility-admin',
};

const emailFor = (userId: string) => `${userId}@fixture.test`;

describe('working-group membership field visibility with migrated database', () => {
  let pool: Pool;
  let app: express.Express;
  let chapterId: string;
  let otherId: string;

  beforeAll(async () => {
    pool = initializeDatabase({ connectionString: databaseUrl });
    await runMigrations();

    await pool.query(
      `INSERT INTO organizations (workos_organization_id, name, is_personal, created_at, updated_at)
       VALUES ($1, 'Visibility Company', false, NOW(), NOW()),
              ($2, 'Someone Personal Workspace', true, NOW(), NOW())`,
      [orgs.company, orgs.personal],
    );

    // [id, first, last, is_public, slug, primary org]
    const userRows: Array<[string, string | null, string | null, boolean, string | null, string]> = [
      [users.publicMember, 'Pat', 'Public', true, `${suffix}-pat`, orgs.company],
      [users.publicPersonalOrg, 'Sol', 'Solo', true, null, orgs.personal],
      [users.publicNoName, null, null, true, null, orgs.company],
      [users.privateMember, 'Quinn', 'Quiet', false, `${suffix}-quinn`, orgs.company],
      [users.inactivePublic, 'Ina', 'Inactive', true, null, orgs.company],
      [users.leader, 'Lena', 'Leader', false, null, orgs.company],
      [users.otherLeader, 'Otto', 'Other', false, null, orgs.company],
    ];
    for (const [id, first, last, isPublic, slug, org] of userRows) {
      await pool.query(
        `INSERT INTO users (workos_user_id, email, first_name, last_name, is_public, slug, primary_organization_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, emailFor(id), first, last, isPublic, slug, org],
      );
    }

    const groups = await pool.query<{ id: string; slug: string }>(
      `INSERT INTO working_groups (name, slug, committee_type, is_private, status)
       VALUES ('Visibility chapter', $1, 'chapter', false, 'active'),
              ('Visibility other', $2, 'working_group', false, 'active')
       RETURNING id, slug`,
      [slugs.chapter, slugs.other],
    );
    chapterId = groups.rows.find(row => row.slug === slugs.chapter)!.id;
    otherId = groups.rows.find(row => row.slug === slugs.other)!.id;

    const activeMembers = [
      users.publicMember, users.publicPersonalOrg, users.publicNoName,
      users.privateMember, users.leader,
    ];
    for (const userId of activeMembers) {
      await pool.query(
        `INSERT INTO working_group_memberships
           (working_group_id, workos_user_id, workos_organization_id, user_email, added_by_user_id,
            interest_level, status)
         VALUES ($1, $2, $3, $4, $5, 'attending', 'active')`,
        [chapterId, userId, orgs.company, emailFor(userId), users.leader],
      );
    }
    await pool.query(
      `INSERT INTO working_group_memberships (working_group_id, workos_user_id, user_email, status)
       VALUES ($1, $2, $3, 'inactive')`,
      [chapterId, users.inactivePublic, emailFor(users.inactivePublic)],
    );
    await pool.query(
      `INSERT INTO working_group_leaders (working_group_id, user_id) VALUES ($1, $2), ($3, $4)`,
      [chapterId, users.leader, otherId, users.otherLeader],
    );

    app = express();
    app.use('/api/working-groups', createCommitteeRouters().publicApiRouter);
  }, 60_000);

  afterAll(async () => {
    if (pool) {
      await pool.query('DELETE FROM working_groups WHERE slug = ANY($1::text[])', [Object.values(slugs)]);
      await pool.query('DELETE FROM users WHERE workos_user_id = ANY($1::text[])', [Object.values(users)]);
      await pool.query('DELETE FROM organizations WHERE workos_organization_id = ANY($1::text[])', [Object.values(orgs)]);
    }
    await closeDatabase();
  });

  async function getChapter(userId?: string) {
    const call = request(app).get(`/api/working-groups/${slugs.chapter}`);
    if (userId) call.set('x-test-user', userId);
    return (await call.expect(200)).body;
  }

  function expectMinimal(body: any) {
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('@');
    for (const userId of Object.values(users)) {
      expect(serialized).not.toContain(userId);
    }
    for (const orgId of Object.values(orgs)) {
      expect(serialized).not.toContain(orgId);
    }
    for (const key of ['user_email', 'workos_user_id', 'workos_organization_id', 'added_by_user_id',
      'interest_level', 'user_id', 'canonical_user_id']) {
      expect(serialized).not.toContain(`"${key}"`);
    }

    const group = body.working_group;
    expect(group.member_count).toBe(5);
    expect(group.memberships).toEqual([
      { user_name: 'Pat Public', user_org_name: 'Visibility Company', user_slug: `${suffix}-pat` },
      { user_name: 'Sol Solo', user_org_name: null, user_slug: null },
    ]);
    expect(group.leaders).toEqual([
      expect.objectContaining({ name: 'Lena Leader', org_name: 'Visibility Company' }),
    ]);
  }

  function expectFull(body: any) {
    const group = body.working_group;
    expect(group.member_count).toBe(5);
    expect(group.memberships).toHaveLength(5);
    expect(group.memberships.map((m: any) => m.workos_user_id).sort()).toEqual([
      users.publicMember, users.publicPersonalOrg, users.publicNoName, users.privateMember, users.leader,
    ].sort());
    const quiet = group.memberships.find((m: any) => m.workos_user_id === users.privateMember);
    expect(quiet).toMatchObject({
      user_email: emailFor(users.privateMember),
      workos_organization_id: orgs.company,
      added_by_user_id: users.leader,
      interest_level: 'attending',
    });
    expect(group.leaders[0]).toMatchObject({ user_id: users.leader, canonical_user_id: users.leader });
  }

  it('returns the count and names no members to an anonymous visitor', async () => {
    const body = await getChapter();
    expect(body.working_group.member_count).toBe(5);
    expect(body.working_group.memberships).toEqual([]);
    expect(body.is_leader).toBe(false);
  });

  it('returns the minimal projection to an ordinary member', async () => {
    const body = await getChapter(users.privateMember);
    expectMinimal(body);
    expect(body.is_member).toBe(true);
    expect(body.is_leader).toBe(false);
  });

  it('returns the minimal projection to a leader of another group', async () => {
    const body = await getChapter(users.otherLeader);
    expectMinimal(body);
    expect(body.is_leader).toBe(false);
  });

  it('returns full membership detail to a leader of the group', async () => {
    const body = await getChapter(users.leader);
    expectFull(body);
    expect(body.is_leader).toBe(true);
  });

  it('returns full membership detail to a site admin', async () => {
    const body = await getChapter(users.admin);
    expectFull(body);
    expect(body.is_leader).toBe(false);
  });

  it('lists groups with leaders by name and organization only', async () => {
    const response = await request(app).get('/api/working-groups').expect(200);
    const chapter = response.body.working_groups.find((g: any) => g.slug === slugs.chapter);
    expect(chapter.member_count).toBe(5);
    expect(chapter.leaders).toEqual([
      expect.objectContaining({ name: 'Lena Leader', org_name: 'Visibility Company' }),
    ]);
    expect(JSON.stringify(chapter.leaders)).not.toContain(users.leader);
  });
});
