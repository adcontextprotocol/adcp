import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Which membership fields GET /api/working-groups/:slug (and the public
 * listing) return to whom. Site admins and leaders of the group get full
 * membership rows; everyone else who is signed in gets the member count plus
 * name and organization for members with a public profile; signed-out visitors
 * get the count alone. Leaders come without account identifiers.
 */

const groupIds = {
  chapter: '66666666-6666-4666-8666-666666666666',
  otherGroup: '77777777-7777-4777-8777-777777777777',
  privateGroup: '88888888-8888-4888-8888-888888888888',
};

const leaders = [
  {
    user_id: 'user_leader',
    canonical_user_id: 'user_leader',
    name: 'Lena Leader',
    org_name: 'Leader Co',
    created_at: '2026-01-01T00:00:00.000Z',
  },
  {
    // Slack-only leader whose name lookup fell back to an email address.
    user_id: 'U_SLACK_LEADER',
    canonical_user_id: 'user_slack_leader',
    name: 'slack-leader@fixture.test',
    org_name: null,
    created_at: '2026-01-02T00:00:00.000Z',
  },
];

const publicLeaders = [
  { name: 'Lena Leader', org_name: 'Leader Co', created_at: '2026-01-01T00:00:00.000Z' },
  { name: null, org_name: null, created_at: '2026-01-02T00:00:00.000Z' },
];

const chapter = {
  id: groupIds.chapter,
  slug: 'fixture-chapter',
  name: 'Fixture chapter',
  committee_type: 'chapter',
  is_private: false,
  status: 'active',
  leaders,
};

const privateGroup = {
  ...chapter,
  id: groupIds.privateGroup,
  slug: 'fixture-private',
  name: 'Fixture private group',
  committee_type: 'working_group',
  is_private: true,
};

const fullMemberships = [
  {
    id: 'm1',
    working_group_id: groupIds.chapter,
    workos_user_id: 'user_public_member',
    workos_organization_id: 'org_public_member',
    added_by_user_id: 'user_leader',
    status: 'active',
    interest_level: 'attending',
    interest_source: 'registration',
    user_name: 'Pat Public',
    user_email: 'pat@fixture.test',
    user_org_name: 'Public Org',
    user_slug: 'pat-public',
    joined_at: '2026-02-01T00:00:00.000Z',
    updated_at: '2026-02-01T00:00:00.000Z',
  },
  {
    id: 'm2',
    working_group_id: groupIds.chapter,
    workos_user_id: 'user_private_member',
    workos_organization_id: 'org_private_member',
    added_by_user_id: null,
    status: 'active',
    interest_level: null,
    interest_source: null,
    user_name: 'private-member@fixture.test',
    user_email: 'private-member@fixture.test',
    user_org_name: 'Private Org',
    user_slug: null,
    joined_at: '2026-02-02T00:00:00.000Z',
    updated_at: '2026-02-02T00:00:00.000Z',
  },
];

const publicProfiles = [
  { user_name: 'Pat Public', user_org_name: 'Public Org', user_slug: 'pat-public' },
];

const db = vi.hoisted(() => ({
  getWorkingGroupBySlug: vi.fn(),
  getWorkingGroupById: vi.fn(),
  isMember: vi.fn(),
  isLeader: vi.fn(),
  isFamilyMember: vi.fn(),
  getMembershipsByWorkingGroup: vi.fn(),
  countActiveMembers: vi.fn(),
  getPublicMemberProfilesByWorkingGroup: vi.fn(),
  getWorkingGroupsForOrganization: vi.fn(),
  listSubgroups: vi.fn(),
  countFamilyMembers: vi.fn(),
  listWorkingGroups: vi.fn(),
  listWorkingGroupsForUser: vi.fn(),
}));

vi.mock('../../src/db/working-group-db.js', () => ({
  WorkingGroupDatabase: class {
    constructor() {
      return db;
    }
  },
}));

vi.mock('../../src/middleware/auth.js', () => {
  const optionalAuth = (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    const identity = req.header('x-test-user');
    if (identity) {
      req.user = {
        id: identity,
        email: `${identity}@example.com`,
      } as Express.Request['user'];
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
  isWebUserAAOAdmin: vi.fn(async (userId: string) => userId === 'user_admin'),
}));

vi.mock('../../src/addie/admin-status-lookup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/addie/admin-status-lookup.js')>();
  const isAdminId = (id: string) => id === 'user_admin';
  return {
    ...actual,
    isWebUserAAOAdmin: vi.fn(async (userId: string) => isAdminId(userId)),
    isAuthenticatedUserAAOAdmin: vi.fn(async (principal: { id: string; authWorkosUserId?: string }) =>
      isAdminId(principal.authWorkosUserId ?? principal.id)),
  };
});

vi.mock('../../src/db/events-db.js', () => ({ eventsDb: {} }));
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

import { createCommitteeRouters } from '../../src/routes/committees.js';

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/working-groups', createCommitteeRouters().publicApiRouter);
  return app;
}

async function getGroup(slug: string, userId?: string) {
  const call = request(createApp()).get(`/api/working-groups/${slug}`);
  if (userId) call.set('x-test-user', userId);
  return call.expect(200);
}

/** Every value a restricted caller must never receive. */
const RESTRICTED_VALUES = [
  'pat@fixture.test',
  'private-member@fixture.test',
  'slack-leader@fixture.test',
  'user_public_member',
  'user_private_member',
  'org_public_member',
  'org_private_member',
  'user_leader',
  'U_SLACK_LEADER',
  'user_slack_leader',
  'attending',
  'registration',
];

const RESTRICTED_KEYS = [
  'user_email',
  'workos_user_id',
  'workos_organization_id',
  'added_by_user_id',
  'interest_level',
  'interest_source',
  'user_id',
  'canonical_user_id',
];

function expectMinimalProjection(body: any) {
  const serialized = JSON.stringify(body);
  for (const value of RESTRICTED_VALUES) {
    expect(serialized).not.toContain(value);
  }
  expect(serialized).not.toContain('@');
  for (const key of RESTRICTED_KEYS) {
    expect(serialized).not.toContain(`"${key}"`);
  }

  const group = body.working_group;
  expect(group.member_count).toBe(2);
  expect(group.memberships).toEqual(publicProfiles);
  expect(group.leaders).toEqual(publicLeaders);
  expect(db.getMembershipsByWorkingGroup).not.toHaveBeenCalled();
}

function expectFullDetail(body: any) {
  const group = body.working_group;
  expect(group.member_count).toBe(2);
  expect(group.memberships).toEqual(fullMemberships);
  expect(group.leaders).toEqual(leaders);
  expect(db.getPublicMemberProfilesByWorkingGroup).not.toHaveBeenCalled();
}

describe('working-group membership field visibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    db.getWorkingGroupBySlug.mockImplementation(async (slug: string) => {
      if (slug === chapter.slug) return { ...chapter };
      if (slug === privateGroup.slug) return { ...privateGroup };
      return null;
    });
    db.getWorkingGroupById.mockResolvedValue(null);
    db.isMember.mockImplementation(async (_groupId: string, userId: string) =>
      ['user_member', 'user_leader'].includes(userId));
    db.isFamilyMember.mockResolvedValue(false);
    db.isLeader.mockImplementation(async (groupId: string, userId: string) =>
      (userId === 'user_leader' && (groupId === groupIds.chapter || groupId === groupIds.privateGroup))
      || (userId === 'user_other_leader' && groupId === groupIds.otherGroup));
    db.getMembershipsByWorkingGroup.mockResolvedValue(fullMemberships);
    db.countActiveMembers.mockResolvedValue(fullMemberships.length);
    db.getPublicMemberProfilesByWorkingGroup.mockResolvedValue(publicProfiles);
    db.listSubgroups.mockResolvedValue([]);
    db.countFamilyMembers.mockResolvedValue(fullMemberships.length);
  });

  it('gives an anonymous visitor the count and leaders, and names no members', async () => {
    const response = await getGroup(chapter.slug);
    const group = response.body.working_group;
    expect(group.member_count).toBe(2);
    expect(group.memberships).toEqual([]);
    expect(group.leaders).toEqual(publicLeaders);
    expect(JSON.stringify(response.body)).not.toContain('Pat Public');
    expect(db.getMembershipsByWorkingGroup).not.toHaveBeenCalled();
    expect(db.getPublicMemberProfilesByWorkingGroup).not.toHaveBeenCalled();
    expect(response.body.is_member).toBe(false);
    expect(response.body.is_leader).toBe(false);
    expect(db.isLeader).not.toHaveBeenCalled();
  });

  it('gives an ordinary member of the group the minimal projection', async () => {
    const response = await getGroup(chapter.slug, 'user_member');
    expectMinimalProjection(response.body);
    expect(response.body.is_member).toBe(true);
    expect(response.body.is_leader).toBe(false);
  });

  it('gives an ordinary member of a private group the minimal projection', async () => {
    const response = await getGroup(privateGroup.slug, 'user_member');
    expectMinimalProjection(response.body);
    expect(response.body.is_member).toBe(true);
  });

  it('gives an authenticated non-member the minimal projection', async () => {
    const response = await getGroup(chapter.slug, 'user_outsider');
    expectMinimalProjection(response.body);
  });

  it('gives a leader of the group full membership detail', async () => {
    const response = await getGroup(chapter.slug, 'user_leader');
    expectFullDetail(response.body);
    expect(response.body.is_leader).toBe(true);
    expect(db.isLeader).toHaveBeenCalledWith(groupIds.chapter, 'user_leader');
  });

  it('gives a leader of a different group the minimal projection', async () => {
    const response = await getGroup(chapter.slug, 'user_other_leader');
    expectMinimalProjection(response.body);
    expect(response.body.is_leader).toBe(false);
    expect(db.isLeader).toHaveBeenCalledWith(groupIds.chapter, 'user_other_leader');
  });

  it('gives a site admin full membership detail', async () => {
    const response = await getGroup(chapter.slug, 'user_admin');
    expectFullDetail(response.body);
    expect(response.body.is_leader).toBe(false);
  });

  it.each([
    ['anonymous', undefined],
    ['member', 'user_member'],
    ['admin', 'user_admin'],
  ])('lists working groups with leaders by name and organization only (%s)', async (_label, userId) => {
    const listed = [{ ...chapter, member_count: 2 }];
    db.listWorkingGroups.mockResolvedValue(listed);
    db.listWorkingGroupsForUser.mockResolvedValue(listed);

    const call = request(createApp()).get('/api/working-groups');
    if (userId) call.set('x-test-user', userId);
    const response = await call.expect(200);

    const serialized = JSON.stringify(response.body);
    for (const value of ['user_leader', 'U_SLACK_LEADER', 'user_slack_leader', 'slack-leader@fixture.test']) {
      expect(serialized).not.toContain(value);
    }
    expect(response.body.working_groups[0].leaders).toEqual(publicLeaders);
    expect(response.body.working_groups[0].member_count).toBe(2);
  });

  it('leaves private groups out of an organization\'s group list', async () => {
    db.getWorkingGroupsForOrganization.mockResolvedValue([{ ...chapter }, { ...privateGroup }]);
    const response = await request(createApp()).get('/api/working-groups/for-organization/org_fixture').expect(200);
    expect(response.body.working_groups.map((g: any) => g.slug)).toEqual([chapter.slug]);
  });
});
