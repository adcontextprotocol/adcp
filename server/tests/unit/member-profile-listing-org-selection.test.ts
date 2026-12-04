import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';

const PAGE_URL = 'https://example.test/member-profile';
const PROFILE_API = '/api/me/member-profile';
const LINKED_DOMAINS_API = '/api/me/organization/domains';
const ACCOUNT_REDIRECT_NOTICE = 'This page is for organization profiles.';
// jsdom cannot observe a cross-document navigation, so the redirect target is
// checked in the page source the redirect timer runs.
const ACCOUNT_REDIRECT_TARGET = "window.location.href = '/account?org=' + encodeURIComponent(currentOrgId);";
const SETTLE_TIMEOUT_MS = 5000;
const SETTLE_POLL_MS = 10;
const PERSONAL_ORG = { id: 'org_personal', name: 'Pat Lee', role: 'owner', status: 'active', is_personal: true };
const SHARED_PERSONAL_ORG = { id: 'org_personal_other', name: 'Sam Rivera', role: 'member', status: 'active', is_personal: true };
const SOLO_COMPANY_ORG = { id: 'org_pinnacle', name: 'Pinnacle Media', role: 'owner', status: 'active', is_personal: false };
const MEMBER_COMPANY_ORG = { id: 'org_nova', name: 'Nova Brands', role: 'member', status: 'active', is_personal: false };

// The member directory listing an individual account owns, with the text
// fields Addie's update_company_listing tool writes.
const PERSONAL_LISTING = {
  id: 'profile_personal',
  workos_organization_id: PERSONAL_ORG.id,
  display_name: 'Pat Lee',
  slug: 'pat-lee',
  tagline: 'Independent agentic media consultant',
  description: 'I help publishers plan their first agent launch.',
  contact_email: 'pat@example.test',
  contact_phone: '',
  contact_website: 'https://pat.example.test',
  linkedin_url: 'https://www.linkedin.com/in/pat-example',
  twitter_url: '',
  offerings: ['consulting'],
  markets: [],
  tags: [],
  agents: [],
  publishers: [],
  is_public: true,
};

const COMPANY_LISTING = {
  ...PERSONAL_LISTING,
  id: 'profile_pinnacle',
  workos_organization_id: SOLO_COMPANY_ORG.id,
  display_name: 'Pinnacle Media',
  slug: 'pinnacle-media',
  tagline: 'Agentic sales for local news',
  offerings: ['agent_development'],
};

type MeOrganization = typeof PERSONAL_ORG;
type PageWindow = JSDOM['window'] & { pickDefaultListingOrgId?: (organizations: unknown) => string | null };
type RecordedRequest = { url: string; method: string; body: Record<string, unknown> | null };

const html = readFileSync(new URL('../../public/member-profile.html', import.meta.url), 'utf8');
const memberCardScript = readFileSync(new URL('../../public/member-card.js', import.meta.url), 'utf8');

let dom: JSDOM | null = null;
afterEach(() => {
  dom?.window.close();
  dom = null;
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

async function waitFor(isSettled: () => boolean): Promise<void> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  while (!isSettled()) {
    if (Date.now() > deadline) throw new Error('member-profile page never settled');
    await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
  }
}

/**
 * Loads the real page with /api/me returning `organizations` and waits until it
 * either shows the listing form or the account-profile redirect notice. The
 * member-profile request names the organization the page chose to open.
 * `listings` maps an organization id to the listing the profile API returns.
 */
async function openMemberProfile(
  organizations: MeOrganization[],
  query = '',
  listings: Record<string, unknown> = {},
) {
  const profileRequests: string[] = [];
  const requests: RecordedRequest[] = [];

  dom = new JSDOM(html, {
    url: `${PAGE_URL}${query}`,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      // jsdom does not fetch <script src>; the editor renders an existing
      // listing with the shared card helpers, so load that script directly.
      window.eval(memberCardScript);
      window.HTMLElement.prototype.scrollIntoView = () => {};
      window.fetch = (async (url: string, init?: RequestInit) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null;
        requests.push({ url, method, body });
        if (url === '/api/me') {
          return json({ user: { id: 'user_pat', isAdmin: false }, organizations });
        }
        if (url.startsWith(PROFILE_API) && !url.startsWith(`${PROFILE_API}/`)) {
          const orgId = new URL(url, PAGE_URL).searchParams.get('org');
          const org = organizations.find((candidate) => candidate.id === orgId);
          if (method === 'GET') {
            profileRequests.push(url);
            return json({
              profile: (orgId && listings[orgId]) ?? null,
              organization_id: orgId,
              organization_name: org?.name ?? null,
              has_api_access: false,
            });
          }
          if (method === 'PUT') {
            return json({ profile: { ...(orgId ? listings[orgId] as object : {}), ...body } });
          }
        }
        if (url.startsWith(LINKED_DOMAINS_API)) {
          return json({ domains: [] });
        }
        return json({}, 404);
      }) as typeof fetch;
    },
  });

  const window = dom.window as PageWindow;
  const errorText = () => window.document.getElementById('error-container')?.textContent ?? '';
  const formVisible = () => window.document.getElementById('profile-form')?.style.display === 'block';
  await waitFor(() => formVisible() || errorText().length > 0);

  return { window, profileRequests, requests, pageUrl: window.location.href, errorText: errorText(), formVisible: formVisible() };
}

function display(window: PageWindow, id: string): string | undefined {
  return window.document.getElementById(id)?.style.display;
}

async function submitListing(window: PageWindow, requests: RecordedRequest[]) {
  const form = window.document.getElementById('memberProfileForm') as HTMLFormElement;
  form.dispatchEvent(new window.Event('submit', { cancelable: true, bubbles: true }));
  await waitFor(() => (window.document.getElementById('success-message')?.style.display ?? '') === 'block');
  return requests.filter((request) => request.method !== 'GET' && request.url.startsWith(PROFILE_API));
}

describe('member profile default listing organization (#8926)', () => {
  it('opens the solo owner company listing when the personal workspace is listed first', async () => {
    const page = await openMemberProfile([PERSONAL_ORG, SOLO_COMPANY_ORG]);

    expect(page.profileRequests).toEqual([`${PROFILE_API}?org=${SOLO_COMPANY_ORG.id}`]);
    expect(page.pageUrl).toBe(`${PAGE_URL}?org=${SOLO_COMPANY_ORG.id}`);
    expect(page.errorText).not.toContain(ACCOUNT_REDIRECT_NOTICE);
    expect(page.formVisible).toBe(true);
  });

  it('prefers a company workspace the user can publish and otherwise keeps the first organization', async () => {
    const page = await openMemberProfile([PERSONAL_ORG, MEMBER_COMPANY_ORG, SOLO_COMPANY_ORG]);
    const pickDefaultListingOrgId = page.window.pickDefaultListingOrgId!;

    expect(page.profileRequests).toEqual([`${PROFILE_API}?org=${SOLO_COMPANY_ORG.id}`]);
    expect(pickDefaultListingOrgId([PERSONAL_ORG, MEMBER_COMPANY_ORG, SOLO_COMPANY_ORG])).toBe(SOLO_COMPANY_ORG.id);
    expect(pickDefaultListingOrgId([PERSONAL_ORG, MEMBER_COMPANY_ORG])).toBe(PERSONAL_ORG.id);
    expect(pickDefaultListingOrgId([MEMBER_COMPANY_ORG, PERSONAL_ORG])).toBe(MEMBER_COMPANY_ORG.id);
    expect(pickDefaultListingOrgId([PERSONAL_ORG])).toBe(PERSONAL_ORG.id);
    expect(pickDefaultListingOrgId([])).toBeNull();
  });

  it('opens the listing of a user with only a personal workspace they own', async () => {
    const page = await openMemberProfile([PERSONAL_ORG]);

    expect(page.profileRequests).toEqual([`${PROFILE_API}?org=${PERSONAL_ORG.id}`]);
    expect(page.errorText).not.toContain(ACCOUNT_REDIRECT_NOTICE);
    expect(page.formVisible).toBe(true);
  });

  it('opens an explicitly requested personal workspace the user owns', async () => {
    const page = await openMemberProfile([PERSONAL_ORG, SOLO_COMPANY_ORG], `?org=${PERSONAL_ORG.id}`);

    expect(page.profileRequests).toEqual([`${PROFILE_API}?org=${PERSONAL_ORG.id}`]);
    expect(page.errorText).not.toContain(ACCOUNT_REDIRECT_NOTICE);
    expect(page.formVisible).toBe(true);
  });

  it('keeps the personal workspace selected when redirecting to the account profile', () => {
    expect(html).toContain(ACCOUNT_REDIRECT_TARGET);
    expect(html).not.toContain("window.location.href = '/account';");
  });
});

describe('individual account directory listing editor', () => {
  it('lets the owner of an individual account open and save their listing', async () => {
    const page = await openMemberProfile([PERSONAL_ORG], '', { [PERSONAL_ORG.id]: PERSONAL_LISTING });
    const { document } = page.window;

    expect(page.formVisible).toBe(true);
    expect(page.errorText).not.toContain(ACCOUNT_REDIRECT_NOTICE);
    expect((document.getElementById('tagline') as HTMLInputElement).value).toBe(PERSONAL_LISTING.tagline);
    expect((document.getElementById('description') as HTMLTextAreaElement).value).toBe(PERSONAL_LISTING.description);
    expect((document.getElementById('linkedin_url') as HTMLInputElement).value).toBe(PERSONAL_LISTING.linkedin_url);
    // Individual layout: photo instead of company branding, agents and domains.
    expect(display(page.window, 'photo-section')).toBe('block');
    expect(display(page.window, 'logos-section')).toBe('none');
    expect(display(page.window, 'agents-section')).toBe('none');
    expect(display(page.window, 'linked-domains-section')).toBe('none');
    expect(page.requests.some((request) => request.url.startsWith(LINKED_DOMAINS_API))).toBe(false);

    (document.getElementById('tagline') as HTMLInputElement).value = 'Agentic media planning for independents';
    (document.getElementById('description') as HTMLTextAreaElement).value = 'Updated about text.';
    (document.getElementById('contact_website') as HTMLInputElement).value = 'https://pat-new.example.test';
    const writes = await submitListing(page.window, page.requests);

    expect(writes).toHaveLength(1);
    expect(writes[0].method).toBe('PUT');
    expect(writes[0].url).toBe(`${PROFILE_API}?org=${PERSONAL_ORG.id}`);
    expect(writes[0].body).toMatchObject({
      tagline: 'Agentic media planning for independents',
      description: 'Updated about text.',
      contact_email: PERSONAL_LISTING.contact_email,
      contact_website: 'https://pat-new.example.test',
      linkedin_url: PERSONAL_LISTING.linkedin_url,
      offerings: ['consulting'],
    });
    expect(writes[0].body).not.toHaveProperty('slug');
    expect(writes[0].body).not.toHaveProperty('is_public');
  });

  it('sends someone who does not own the personal workspace to the account profile', async () => {
    const page = await openMemberProfile([SHARED_PERSONAL_ORG], '', { [SHARED_PERSONAL_ORG.id]: PERSONAL_LISTING });

    expect(page.profileRequests).toEqual([`${PROFILE_API}?org=${SHARED_PERSONAL_ORG.id}`]);
    expect(page.errorText).toContain(ACCOUNT_REDIRECT_NOTICE);
    expect(page.formVisible).toBe(false);
    expect(page.requests.some((request) => request.method !== 'GET')).toBe(false);
  });

  it('leaves the company listing editor unchanged', async () => {
    const page = await openMemberProfile([SOLO_COMPANY_ORG], '', { [SOLO_COMPANY_ORG.id]: COMPANY_LISTING });
    const { document } = page.window;

    expect(page.formVisible).toBe(true);
    expect((document.getElementById('tagline') as HTMLInputElement).value).toBe(COMPANY_LISTING.tagline);
    expect(display(page.window, 'photo-section')).toBe('none');
    expect(display(page.window, 'logos-section')).toBe('block');
    expect(display(page.window, 'agents-section')).toBe('block');
    expect(display(page.window, 'publishers-section')).toBe('block');
    expect(display(page.window, 'markets-section')).toBe('block');
    // Owners of a company workspace still manage its linked domains here.
    await waitFor(() => display(page.window, 'linked-domains-section') === 'block');
    expect(page.requests.some((request) => request.url.startsWith(LINKED_DOMAINS_API))).toBe(true);

    const writes = await submitListing(page.window, page.requests);

    expect(writes).toHaveLength(1);
    expect(writes[0].method).toBe('PUT');
    expect(writes[0].url).toBe(`${PROFILE_API}?org=${SOLO_COMPANY_ORG.id}`);
    expect(writes[0].body).toMatchObject({ tagline: COMPANY_LISTING.tagline, offerings: ['agent_development'] });
  });
});
