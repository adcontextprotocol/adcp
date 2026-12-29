import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Addie follows the group page's rule: full member details for site admins and
 * leaders of the group, public profiles for everyone else with an account, and
 * no member's email address to another member.
 */

const mocks = vi.hoisted(() => ({
  isAdmin: vi.fn(),
  isLeader: vi.fn(),
  getMembershipsByWorkingGroup: vi.fn(),
  getPublicMemberProfilesByWorkingGroup: vi.fn(),
  searchUsersForLeadership: vi.fn(),
  findByEmail: vi.fn(),
  sendDirectMessage: vi.fn(),
}));

vi.mock('../../../src/db/working-group-db.js', async (importOriginal) => ({
  ...await importOriginal<object>(),
  WorkingGroupDatabase: class {
    isLeader = mocks.isLeader;
    getMembershipsByWorkingGroup = mocks.getMembershipsByWorkingGroup;
    getPublicMemberProfilesByWorkingGroup = mocks.getPublicMemberProfilesByWorkingGroup;
    searchUsersForLeadership = mocks.searchUsersForLeadership;
  },
}));
vi.mock('../../../src/db/slack-db.js', async (importOriginal) => ({
  ...await importOriginal<object>(),
  SlackDatabase: class { findByEmail = mocks.findByEmail; },
}));
vi.mock('../../../src/slack/client.js', async (importOriginal) => ({
  ...await importOriginal<object>(),
  sendDirectMessage: mocks.sendDirectMessage,
}));
vi.mock('../../../src/addie/mcp/admin-tools.js', () => ({
  isSlackUserAAOAdmin: mocks.isAdmin,
  isAuthenticatedUserAAOAdmin: mocks.isAdmin,
}));
vi.mock('../../../src/addie/admin-status-lookup.js', async (importOriginal) => ({
  ...await importOriginal<object>(),
  isAuthenticatedUserAAOAdmin: mocks.isAdmin,
}));

import { createCollaborationToolHandlers } from '../../../src/addie/mcp/collaboration-tools.js';
import { createMemberToolHandlers } from '../../../src/addie/mcp/member-tools.js';

const context = { is_member: true, workos_user: { workos_user_id: 'user_asker', first_name: 'Ash' } } as any;

function mockGroup(overrides: object = {}) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    working_group: { id: 'group_1', name: 'Fixture', slug: 'fixture', description: '', is_private: false, member_count: 3, leaders: [], ...overrides },
    is_member: false,
  }), { status: 200, headers: { 'content-type': 'application/json' } })));
}

async function listMembers(memberContext: any = context) {
  const result = await createMemberToolHandlers(memberContext, 'U0ASKER00').get('get_working_group')!({ slug: 'fixture', include_members: true });
  return String(result);
}

describe('get_working_group member list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGroup();
    mocks.isAdmin.mockResolvedValue(false);
    mocks.isLeader.mockResolvedValue(false);
    mocks.getMembershipsByWorkingGroup.mockResolvedValue([
      { user_name: 'Pat Public', user_email: 'pat@fixture.test', user_org_name: 'Public Org' },
      { user_name: 'Quinn Quiet', user_email: 'quinn@fixture.test', user_org_name: 'Quiet Org' },
    ]);
    mocks.getPublicMemberProfilesByWorkingGroup.mockResolvedValue([
      { user_name: 'Pat Public', user_org_name: 'Public Org', user_slug: 'pat' },
    ]);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('gives an ordinary member public profiles only, without email', async () => {
    const text = await listMembers();
    expect(text).toContain('Pat Public (Public Org)');
    expect(text).toContain('2 members have no public profile');
    expect(text).not.toContain('Quinn');
    expect(text).not.toContain('@');
    expect(mocks.isLeader).toHaveBeenCalledWith('group_1', 'user_asker');
    expect(mocks.getMembershipsByWorkingGroup).not.toHaveBeenCalled();
  });

  it('names nobody to a person without a linked account', async () => {
    const text = await listMembers({ is_member: false, slack_user: { slack_user_id: 'U0ASKER00' } });
    expect(text).not.toContain('Pat');
    expect(mocks.getPublicMemberProfilesByWorkingGroup).not.toHaveBeenCalled();
  });

  it.each([['a leader of the group', false, true], ['a site admin', true, false]])('gives %s the full list', async (_who, admin, leader) => {
    mocks.isAdmin.mockResolvedValue(admin);
    mocks.isLeader.mockResolvedValue(leader);
    const text = await listMembers();
    expect(text).toContain('Quinn Quiet (Quiet Org) — quinn@fixture.test');
  });

  describe('on the web', () => {
    // The context holds the canonical person; the principal holds the credential that signed in.
    const listOnWeb = async (principal?: any) => String(await createMemberToolHandlers(context, undefined, undefined, undefined, principal)
      .get('get_working_group')!({ slug: 'fixture', include_members: true }));

    beforeEach(() => {
      mocks.isLeader.mockImplementation(async (_group: string, userId: string) => userId === 'user_asker');
    });

    it.each([
      ['a linked credential of a leader', { id: 'user_asker', authWorkosUserId: 'user_linked' }],
      ['a different credential', { id: 'user_other' }],
      ['no credential', undefined],
    ])('does not take leadership from the context for %s', async (_who, principal) => {
      const text = await listOnWeb(principal);
      expect(text).toContain('Pat Public (Public Org)');
      expect(text).not.toContain('Quinn');
      expect(text).not.toContain('@');
      expect(mocks.getMembershipsByWorkingGroup).not.toHaveBeenCalled();
    });

    it('gives a leader signed in with their own credential the full list', async () => {
      expect(await listOnWeb({ id: 'user_asker' })).toContain('Quinn Quiet (Quiet Org) — quinn@fixture.test');
    });
  });

  it('refuses the list of a private group', async () => {
    mockGroup({ is_private: true });
    const text = await listMembers();
    expect(text).toContain('only available to admins and group leaders');
    expect(text).not.toContain('Pat');
  });
});

describe('send_member_dm name search', () => {
  const send = async (input: object) => String(await createCollaborationToolHandlers(context, 'U0ASKER00').get('send_member_dm')!({ message: 'Hello', ...input }));

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sendDirectMessage.mockResolvedValue({ ok: true });
    mocks.findByEmail.mockImplementation(async (email: string) =>
      email === 'sam.one@fixture.test' ? { slack_user_id: 'U0SAMONE1', slack_email: email } : null);
  });

  it('tells matches apart without showing email addresses', async () => {
    mocks.searchUsersForLeadership.mockResolvedValue([
      { user_id: 'u1', name: 'Sam One', email: 'sam.one@fixture.test', org_name: 'Org One' },
      { user_id: 'u2', name: 'sam.two@fixture.test', email: 'sam.two@fixture.test', org_name: 'Org Two' },
    ]);
    const text = await send({ name: 'Sam' });
    expect(text).toContain('**Sam One** - Org One (Slack user ID: U0SAMONE1)');
    expect(text).toContain('**Name not given** - Org Two (no linked Slack account)');
    expect(text).not.toContain('@');
    expect(mocks.sendDirectMessage).not.toHaveBeenCalled();
  });

  it('does not show the address of a single match, sent or not', async () => {
    mocks.searchUsersForLeadership.mockResolvedValue([{ user_id: 'u1', name: 'Sam One', email: 'sam.one@fixture.test', org_name: 'Org One' }]);
    expect(await send({ name: 'Sam One' })).toBe('Message sent to **Sam One**');
    mocks.searchUsersForLeadership.mockResolvedValue([{ user_id: 'u3', name: 'Sam Three', email: 'sam.three@fixture.test', org_name: 'Org Three' }]);
    const text = await send({ name: 'Sam Three' });
    expect(text).toContain("don't have a linked Slack account");
    expect(text).not.toContain('@');
  });
});
