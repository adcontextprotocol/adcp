import { beforeEach, describe, expect, it, vi } from 'vitest';

// The web listing editor saves through PUT /api/me/member-profile?org=. For an
// individual account this is the same member_profiles row Addie's
// update_company_listing tool writes, so the route must accept the workspace
// owner's text-field edits and refuse anyone without a membership in it.

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  recordProfilePublishedIfNeeded: vi.fn(),
}));

vi.mock('../../src/db/client.js', () => ({
  query: mocks.query,
  getPool: vi.fn(),
}));

vi.mock('../../src/services/profile-publish-event.js', () => ({
  recordProfilePublishedIfNeeded: mocks.recordProfilePublishedIfNeeded,
}));

vi.mock('../../src/middleware/auth.js', () => ({
  requireAuth: (req: any, _res: unknown, next: () => void) => {
    req.user = { id: 'user_pat', email: 'pat@example.test' };
    next();
  },
  requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireGlobalAdmin: [(_req: unknown, _res: unknown, next: () => void) => next()],
  refuseCrossTenantAdminApiKey: () => false,
  isDevModeEnabled: () => false,
  DEV_USERS: {},
}));

vi.mock('../../src/middleware/rate-limit.js', () => ({
  isMemberProfileBootstrapBody: () => false,
  memberProfileBootstrapRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import express from 'express';
import request from 'supertest';
import { createMemberProfileRouter } from '../../src/routes/member-profiles.js';

const PERSONAL_ORG_ID = 'org_personal';
const OTHER_PERSONAL_ORG_ID = 'org_personal_other';

const PERSONAL_LISTING = {
  id: 'profile_personal',
  workos_organization_id: PERSONAL_ORG_ID,
  display_name: 'Pat Lee',
  slug: 'pat-lee',
  tagline: 'Independent agentic media consultant',
  description: 'I help publishers plan their first agent launch.',
  offerings: ['consulting'],
  agents: [],
  publishers: [],
  is_public: true,
};

// The text fields update_company_listing accepts.
const LISTING_EDIT = {
  tagline: 'Agentic media planning for independents',
  description: 'Updated about text.',
  offerings: ['consulting', 'other'],
  contact_email: 'pat@example.test',
  contact_website: 'https://pat.example.test',
  contact_phone: '+1 555 0100',
  linkedin_url: 'https://www.linkedin.com/in/pat-example',
  twitter_url: 'https://x.com/pat_example',
};

function buildApp(memberships: Array<{ organizationId: string; status: string; role: { slug: string } }>) {
  const getProfileByOrgId = vi.fn().mockResolvedValue(PERSONAL_LISTING);
  const updateProfileByOrgId = vi.fn().mockImplementation(async (_orgId: string, updates: Record<string, unknown>) => ({
    ...PERSONAL_LISTING,
    ...updates,
  }));
  const listOrganizationMemberships = vi.fn().mockResolvedValue({ data: memberships });
  const app = express();
  app.use(express.json());
  app.use('/api/me/member-profile', createMemberProfileRouter({
    workos: { userManagement: { listOrganizationMemberships } },
    memberDb: { getProfileByOrgId, updateProfileByOrgId },
    brandDb: {},
    orgDb: { getOrganization: vi.fn().mockResolvedValue({ is_personal: true }) },
    invalidateMemberContextCache: vi.fn(),
  } as any));
  return { app, getProfileByOrgId, updateProfileByOrgId, listOrganizationMemberships };
}

describe('individual account listing edits on PUT /api/me/member-profile', () => {
  beforeEach(() => {
    mocks.query.mockReset().mockResolvedValue({ rows: [{ id: 'org_knowledge_1' }], rowCount: 1 });
    mocks.recordProfilePublishedIfNeeded.mockReset().mockResolvedValue(undefined);
  });

  it('saves the text fields Addie edits for the owner of the individual account', async () => {
    const { app, updateProfileByOrgId, listOrganizationMemberships } = buildApp([
      { organizationId: PERSONAL_ORG_ID, status: 'active', role: { slug: 'owner' } },
    ]);

    const response = await request(app)
      .put(`/api/me/member-profile?org=${PERSONAL_ORG_ID}`)
      .send(LISTING_EDIT);

    expect(response.status).toBe(200);
    expect(listOrganizationMemberships).toHaveBeenCalledWith({ userId: 'user_pat' });
    expect(updateProfileByOrgId).toHaveBeenCalledTimes(1);
    expect(updateProfileByOrgId).toHaveBeenCalledWith(PERSONAL_ORG_ID, expect.objectContaining(LISTING_EDIT));
    expect(response.body.profile).toMatchObject(LISTING_EDIT);
  });

  it("refuses to edit an individual account's listing for someone who is not a member of it", async () => {
    const { app, getProfileByOrgId, updateProfileByOrgId } = buildApp([
      { organizationId: PERSONAL_ORG_ID, status: 'active', role: { slug: 'owner' } },
    ]);

    const response = await request(app)
      .put(`/api/me/member-profile?org=${OTHER_PERSONAL_ORG_ID}`)
      .send(LISTING_EDIT);

    expect(response.status).toBe(403);
    expect(getProfileByOrgId).not.toHaveBeenCalled();
    expect(updateProfileByOrgId).not.toHaveBeenCalled();
  });

  it('refuses a listing edit through an inactive membership', async () => {
    const { app, updateProfileByOrgId } = buildApp([
      { organizationId: PERSONAL_ORG_ID, status: 'inactive', role: { slug: 'owner' } },
    ]);

    const response = await request(app)
      .put(`/api/me/member-profile?org=${PERSONAL_ORG_ID}`)
      .send(LISTING_EDIT);

    expect(response.status).toBe(403);
    expect(updateProfileByOrgId).not.toHaveBeenCalled();
  });

  it('keeps listing visibility changes to the owner or an admin', async () => {
    const { app, updateProfileByOrgId } = buildApp([
      { organizationId: PERSONAL_ORG_ID, status: 'active', role: { slug: 'member' } },
    ]);

    const response = await request(app)
      .put(`/api/me/member-profile?org=${PERSONAL_ORG_ID}`)
      .send({ is_public: false });

    expect(response.status).toBe(403);
    expect(updateProfileByOrgId).not.toHaveBeenCalled();
  });
});
