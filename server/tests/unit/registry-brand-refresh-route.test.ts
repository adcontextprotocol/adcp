import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const validateCrawlDomainMock = vi.fn();

vi.hoisted(() => {
  process.env.WORKOS_API_KEY ||= 'sk_test_registry_brand_refresh';
  process.env.WORKOS_CLIENT_ID ||= 'client_test_registry_brand_refresh';
});

vi.mock('../../src/utils/url-security.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../src/utils/url-security.js');
  return {
    ...actual,
    validateCrawlDomain: (domain: string) => validateCrawlDomainMock(domain),
  };
});
vi.mock('../../src/middleware/rate-limit.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/middleware/rate-limit.js')>()),
  brandRefreshRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import { createRegistryApiRouter, type RegistryApiConfig } from '../../src/routes/registry-api.js';
import { resetBrandRefreshCooldowns } from '../../src/services/brand-refresh.js';

function manifest(logoUrl: string) {
  return { id: 'acme', names: [{ en: 'Acme Studio' }], logos: [{ url: logoUrl }] };
}

function row(logoUrl: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 'brand-1',
    domain: 'acme.example',
    brand_name: 'Acme Studio',
    has_brand_manifest: true,
    brand_manifest: manifest(logoUrl),
    source_type: 'brand_json',
    discovered_at: new Date('2026-08-01T00:00:00.000Z'),
    ...overrides,
  };
}

function buildApp(options: {
  user?: { id: string; email: string };
  scanBrandForDomain: ReturnType<typeof vi.fn>;
  getDiscoveredBrandByDomain: ReturnType<typeof vi.fn>;
}) {
  const app = express();
  app.use(express.json());
  const requireAuth: import('express').RequestHandler = (req, _res, next) => {
    if (options.user) req.user = options.user as typeof req.user;
    next();
  };
  app.use('/api', createRegistryApiRouter({
    brandManager: {} as RegistryApiConfig['brandManager'],
    brandDb: { getDiscoveredBrandByDomain: options.getDiscoveredBrandByDomain } as RegistryApiConfig['brandDb'],
    propertyDb: {} as RegistryApiConfig['propertyDb'],
    adagentsManager: {} as RegistryApiConfig['adagentsManager'],
    healthChecker: {} as RegistryApiConfig['healthChecker'],
    crawler: { scanBrandForDomain: options.scanBrandForDomain } as RegistryApiConfig['crawler'],
    capabilityDiscovery: {} as RegistryApiConfig['capabilityDiscovery'],
    registryRequestsDb: { trackRequest: async () => {}, markResolved: async () => true },
    requireAuth,
    optionalAuth: requireAuth,
  }));
  return app;
}

const member = { id: 'member_user', email: 'member@pinnacle.example' };

describe('POST /api/brands/:domain/refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetBrandRefreshCooldowns();
    validateCrawlDomainMock.mockImplementation(async (domain: string) => domain.toLowerCase().trim());
  });

  it('lets a non-admin member refresh a brand_json record and returns the before/after logos', async () => {
    const getDiscoveredBrandByDomain = vi.fn()
      .mockResolvedValueOnce(row('https://acme.example/old.png'))
      .mockResolvedValueOnce(row('https://acme.example/new.png'));
    const scanBrandForDomain = vi.fn().mockResolvedValue({ found: true, valid: true, variant: 'brand_canonical', manifestPersisted: true });

    const response = await request(buildApp({ user: member, scanBrandForDomain, getDiscoveredBrandByDomain }))
      .post('/api/brands/Acme.Example/refresh')
      .send();

    expect(response.status).toBe(200);
    expect(validateCrawlDomainMock).toHaveBeenCalledWith('acme.example');
    expect(scanBrandForDomain).toHaveBeenCalledWith('acme.example');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toMatchObject({
      domain: 'acme.example',
      status: 'refreshed',
      changed: true,
      source: 'brand_json',
      live_variant: 'brand_canonical',
    });
    expect(response.body.before.logo_urls).toEqual(['https://acme.example/old.png']);
    expect(response.body.after.logo_urls).toEqual(['https://acme.example/new.png']);
  });

  it('rejects an unauthenticated call before touching the registry or the origin', async () => {
    const getDiscoveredBrandByDomain = vi.fn();
    const scanBrandForDomain = vi.fn();

    const response = await request(buildApp({ scanBrandForDomain, getDiscoveredBrandByDomain }))
      .post('/api/brands/acme.example/refresh')
      .send();

    expect(response.status).toBe(401);
    expect(getDiscoveredBrandByDomain).not.toHaveBeenCalled();
    expect(scanBrandForDomain).not.toHaveBeenCalled();
  });

  it('answers 429 with Retry-After for a second refresh inside the cooldown, without re-crawling', async () => {
    const getDiscoveredBrandByDomain = vi.fn().mockResolvedValue(row('https://acme.example/old.png'));
    const scanBrandForDomain = vi.fn().mockResolvedValue({ found: true, valid: true, variant: 'brand_canonical', manifestPersisted: true });
    const app = buildApp({ user: member, scanBrandForDomain, getDiscoveredBrandByDomain });

    expect((await request(app).post('/api/brands/acme.example/refresh').send()).status).toBe(200);
    const blocked = await request(app).post('/api/brands/acme.example/refresh').send();

    expect(blocked.status).toBe(429);
    expect(blocked.body.retry_after).toBeGreaterThan(0);
    expect(blocked.headers['retry-after']).toBe(String(blocked.body.retry_after));
    expect(scanBrandForDomain).toHaveBeenCalledTimes(1);
  });

  it.each(['community', 'enriched', 'stub'])('explains that a %s record is not refreshed from an origin', async (sourceType) => {
    const getDiscoveredBrandByDomain = vi.fn().mockResolvedValue(row('https://acme.example/old.png', { source_type: sourceType }));
    const scanBrandForDomain = vi.fn();

    const response = await request(buildApp({ user: member, scanBrandForDomain, getDiscoveredBrandByDomain }))
      .post('/api/brands/acme.example/refresh')
      .send();

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'not_applicable', reason: sourceType, changed: false });
    expect(response.body.message).toEqual(expect.any(String));
    expect(scanBrandForDomain).not.toHaveBeenCalled();
  });

  it('reports an unreachable origin and leaves the stored record in place', async () => {
    const getDiscoveredBrandByDomain = vi.fn().mockResolvedValue(row('https://acme.example/old.png'));
    const scanBrandForDomain = vi.fn().mockResolvedValue({ found: false, valid: false, variant: null, manifestPersisted: false });

    const response = await request(buildApp({ user: member, scanBrandForDomain, getDiscoveredBrandByDomain }))
      .post('/api/brands/acme.example/refresh')
      .send();

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'origin_unavailable', changed: false });
    expect(response.body.after.logo_urls).toEqual(['https://acme.example/old.png']);
  });

  it('returns 400 for a malformed domain and for one the crawl validator rejects', async () => {
    const getDiscoveredBrandByDomain = vi.fn();
    const scanBrandForDomain = vi.fn();
    const app = buildApp({ user: member, scanBrandForDomain, getDiscoveredBrandByDomain });

    expect((await request(app).post('/api/brands/not_a_domain/refresh').send()).status).toBe(400);

    validateCrawlDomainMock.mockRejectedValueOnce(new Error('Domain resolves to a private address'));
    const rejected = await request(app).post('/api/brands/internal.example/refresh').send();
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toMatch(/not a public, resolvable hostname/);
    expect(JSON.stringify(rejected.body)).not.toContain('private address');
    expect(scanBrandForDomain).not.toHaveBeenCalled();
  });

  it('returns 500 when the crawler path throws, and frees the cooldown for a retry', async () => {
    const getDiscoveredBrandByDomain = vi.fn().mockResolvedValue(row('https://acme.example/old.png'));
    const scanBrandForDomain = vi.fn()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce({ found: true, valid: true, variant: 'brand_canonical', manifestPersisted: true });
    const app = buildApp({ user: member, scanBrandForDomain, getDiscoveredBrandByDomain });

    expect((await request(app).post('/api/brands/acme.example/refresh').send()).status).toBe(500);
    expect((await request(app).post('/api/brands/acme.example/refresh').send()).status).toBe(200);
  });
});
