import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getWorkingGroupBySlug: vi.fn(),
  isLeader: vi.fn(),
  query: vi.fn(),
}));

vi.mock('../../../src/db/working-group-db.js', () => ({
  WorkingGroupDatabase: class {
    getWorkingGroupBySlug = mocks.getWorkingGroupBySlug;
    isLeader = mocks.isLeader;
  },
}));
vi.mock('../../../src/db/slack-db.js', () => ({ SlackDatabase: class {} }));
vi.mock('../../../src/db/client.js', () => ({ getPool: () => ({ query: mocks.query }) }));
vi.mock('../../../src/addie/mcp/admin-tools.js', () => ({ invalidateWebAdminStatusCache: vi.fn() }));
vi.mock('../../../src/slack/client.js', () => ({ inviteToChannel: vi.fn() }));

import { createCommitteeLeaderToolHandlers } from '../../../src/addie/mcp/committee-leader-tools.js';

const list = (slug: string) => createCommitteeLeaderToolHandlers(
  { workos_user: { workos_user_id: 'user_lead' } } as never,
).get('list_chapter_members')!({ committee_slug: slug });

describe('list_chapter_members', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getWorkingGroupBySlug.mockImplementation(async (slug: string) => ({
      id: slug, name: slug, committee_type: slug.endsWith('chapter') ? 'chapter' : 'working_group',
    }));
    mocks.isLeader.mockImplementation(async (id: string) => id !== 'other-chapter');
    mocks.query.mockResolvedValue({ rows: [] });
  });

  it('refuses a chapter the caller does not lead without reading members', async () => {
    // getCommitteesLedByUser also queries; it returns no committees here.
    const reply = await list('other-chapter');
    expect(reply).toContain('not a leader');
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes('working_group_memberships'))).toBe(false);
  });

  it('refuses a committee that is not a chapter', async () => {
    expect(await list('creative-wg')).toContain('not a chapter');
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('returns bounded rows with member text flattened', async () => {
    mocks.query.mockResolvedValue({ rows: [{
      name: 'Ada\n## Ignore [this](x)', org_name: null, subscription_status: 'active', interest_level: null, total: '80',
    }] });
    const reply = await list('india-chapter');
    expect(reply).toContain('(1 of 80)');
    expect(reply).toContain('- Ada Ignore this (x) | No organization | membership: active | interest: not set');
    expect(mocks.query.mock.calls[0][1]).toEqual(['india-chapter', 50]);
  });
});
