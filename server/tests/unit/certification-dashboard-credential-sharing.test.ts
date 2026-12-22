import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';

const certificationHtml = readFileSync(
  join(process.cwd(), 'server/public/certification.html'),
  'utf8',
);

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

const STALE_BADGE_URL = 'https://cdn.example.test/expired-badge.png';
const FRESH_BADGE_URL = 'https://cdn.example.test/fresh-badge.png';
const BADGE_REFRESH_PATH = '/api/me/certification/credentials/basics/badge-refresh';
const BADGED_CREDENTIAL = {
  credential_id: 'basics',
  awarded_at: '2026-08-26T00:00:00.000Z',
  certifier_public_id: 'public_basics',
  certifier_badge_url: STALE_BADGE_URL,
};

interface BadgeErrorWindow {
  handleCredentialBadgeError: (img: HTMLImageElement) => Promise<void>;
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Certification dashboard did not finish rendering');
}

function renderDashboard(
  myCredentials: Array<Record<string, unknown>>,
  extraRoutes: Record<string, unknown> = {},
): JSDOM {
  return new JSDOM(certificationHtml, {
    url: 'https://example.test/certification.html',
    runScripts: 'dangerously',
    beforeParse(window) {
      window.fetch = (async (input: RequestInfo | URL) => {
        const path = typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.pathname
            : new URL(input.url).pathname;

        if (path === '/api/config') {
          return jsonResponse({ user: { id: 'user_test', isMember: false } });
        }
        if (path === '/api/certification/tracks') return jsonResponse({ tracks: [] });
        if (path === '/api/certification/credentials') {
          return jsonResponse({
            credentials: [
              {
                id: 'basics',
                tier: 1,
                name: 'AdCP Basics',
                description: 'Foundational credential',
                required_modules: ['A1', 'A2'],
                sort_order: 1,
              },
              {
                id: 'decision_makers',
                tier: 1,
                name: 'AdCP for Decision-Makers',
                description: 'Strategic credential',
                required_modules: ['L1', 'L2', 'L3'],
                sort_order: 8,
              },
            ],
          });
        }
        if (path === '/api/me/certification/progress') {
          return jsonResponse({ progress: [], trackProgress: [], certifications: [] });
        }
        if (path === '/api/me/certification/credentials') {
          return jsonResponse({ credentials: myCredentials });
        }
        if (extraRoutes[path]) return jsonResponse(extraRoutes[path]);
        if (path === '/api/me/certification/contributions') {
          return jsonResponse({ contributions: [] });
        }
        if (path === '/api/me/certification/expectation') return jsonResponse({});
        if (path === '/api/certification/stats') {
          return jsonResponse({ totalCertified: 0, totalOrgs: 0 });
        }
        return jsonResponse({});
      }) as typeof fetch;
    },
  });
}

describe('certification dashboard credential sharing', () => {
  it('shows an earned alternate Level 1 credential and its LinkedIn action', async () => {
    const dom = renderDashboard([{
      credential_id: 'decision_makers',
      awarded_at: '2026-08-26T00:00:00.000Z',
      certifier_public_id: null,
      certifier_badge_url: null,
    }]);

    await waitFor(() => dom.window.document.querySelector('.tier-share-panel') !== null);

    const levelOneCard = dom.window.document.querySelector('[data-tier="1"]');
    expect(levelOneCard?.querySelector('.tier-name')?.textContent).toBe('AdCP for Decision-Makers');
    expect(levelOneCard?.classList.contains('tier-card-earned')).toBe(true);
    expect(levelOneCard?.querySelector('.credential-pending-note')?.textContent).toBe(
      'External verification is not currently available.',
    );

    const linkedInAction = Array.from(levelOneCard?.querySelectorAll('a') ?? [])
      .find(link => link.textContent?.trim() === 'Add to LinkedIn profile');
    expect(linkedInAction?.getAttribute('href')).toContain(
      'https://www.linkedin.com/profile/add?startTask=CERTIFICATION_NAME',
    );
    expect(linkedInAction?.getAttribute('href')).toContain('name=AdCP%20for%20Decision-Makers');

    dom.window.close();
  });

  it('re-fetches a dead badge image once and swaps in the fresh URL', async () => {
    const dom = renderDashboard([BADGED_CREDENTIAL], {
      [BADGE_REFRESH_PATH]: { badge_url: FRESH_BADGE_URL, refreshed: true },
    });
    await waitFor(() => dom.window.document.querySelector('.credential-badge-img') !== null);
    const img = dom.window.document.querySelector<HTMLImageElement>('.credential-badge-img')!;

    await (dom.window as unknown as BadgeErrorWindow).handleCredentialBadgeError(img);

    expect(img.getAttribute('src')).toBe(FRESH_BADGE_URL);
    expect(dom.window.document.querySelector('.credential-badge-fallback')).toBeNull();
    dom.window.close();
  });

  it('shows a visible placeholder when no fresh badge URL is available', async () => {
    const dom = renderDashboard([BADGED_CREDENTIAL], {
      [BADGE_REFRESH_PATH]: { badge_url: STALE_BADGE_URL, refreshed: false },
    });
    await waitFor(() => dom.window.document.querySelector('.credential-badge-img') !== null);
    const img = dom.window.document.querySelector<HTMLImageElement>('.credential-badge-img')!;

    await (dom.window as unknown as BadgeErrorWindow).handleCredentialBadgeError(img);

    expect(dom.window.document.querySelector('.credential-badge-img')).toBeNull();
    expect(dom.window.document.querySelector('.credential-badge-fallback')?.textContent)
      .toBe('Badge image unavailable');
    dom.window.close();
  });
});
