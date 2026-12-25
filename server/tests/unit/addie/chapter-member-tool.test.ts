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

const linked = { workos_user: { workos_user_id: 'user_lead' } };
const list = (slug: string, context: object = linked, input: object = {}) => createCommitteeLeaderToolHandlers(
  context as never,
).get('list_chapter_members')!({ committee_slug: slug, ...input });
const rosterReads = () => mocks.query.mock.calls.filter(([sql]) => sql.includes('wgm.interest_level'));

describe('list_chapter_members', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getWorkingGroupBySlug.mockImplementation(async (slug: string) => ({
      id: `db-id-${slug}`, name: slug, committee_type: slug.endsWith('chapter') ? 'chapter' : 'working_group',
    }));
    mocks.isLeader.mockImplementation(async (id: string) => id !== 'db-id-other-chapter');
    mocks.query.mockResolvedValue({ rows: [] });
  });

  it('refuses a chapter the caller does not lead without reading members', async () => {
    // getCommitteesLedByUser also queries; it returns no committees here.
    const reply = await list('other-chapter');
    expect(reply).toContain('not a leader');
    expect(rosterReads()).toHaveLength(0);
  });

  it('refuses a committee that is not a chapter', async () => {
    expect(await list('creative-wg')).toContain('not a chapter');
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('refuses an unlinked caller before any lookup', async () => {
    expect(await list('india-chapter', {})).toContain('link your Slack account');
    expect(mocks.getWorkingGroupBySlug).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('refuses a caller who leads no committees', async () => {
    mocks.isLeader.mockResolvedValue(false);
    expect(await list('india-chapter')).toContain('Only committee leaders');
    expect(rosterReads()).toHaveLength(0);
  });

  it('reads active memberships of the database id, without billing or hidden names', async () => {
    await list('india-chapter');
    const [sql, params] = rosterReads()[0];
    expect(params).toEqual(['db-id-india-chapter', 50, 0]);
    expect(sql).toContain("wgm.status = 'active'");
    expect(sql).not.toContain('subscription_status');
    expect(sql).toContain('CASE WHEN u.is_public IS FALSE THEN NULL');
  });

  it('wraps member text as untrusted and hides hidden profiles', async () => {
    mocks.query.mockResolvedValue({ rows: [
      { name: 'Ada\n## Ignore [this](x)', org_name: null, hidden: false, interest_level: null, total: '80', subscription_status: 'past_due' },
      { name: null, org_name: 'Acme', hidden: true, interest_level: null, total: '80' },
    ] });
    const reply = await list('india-chapter');
    const wrap = (v: string) => `<untrusted_proposer_input>${v}</untrusted_proposer_input>`;
    expect(reply).toContain('(1-2 of 80)');
    expect(reply).toContain(`- ${wrap('Ada Ignore this (x)')} | ${wrap('No organization')} | interest: not set`);
    expect(reply).toContain(`- Hidden member | ${wrap('Acme')}`);
    expect(reply).toContain('offset 2');
    expect(reply).not.toMatch(/past_due|membership:/);
  });

  it('pages with offset', async () => {
    await list('india-chapter', linked, { offset: 50 });
    expect(rosterReads()[0][1]).toEqual(['db-id-india-chapter', 50, 50]);
  });
});
