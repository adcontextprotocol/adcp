import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import express from 'express';

vi.hoisted(() => {
  vi.stubEnv('WORKOS_API_KEY', process.env.WORKOS_API_KEY ?? 'sk_test');
  vi.stubEnv('WORKOS_CLIENT_ID', process.env.WORKOS_CLIENT_ID ?? 'client_test');
});

vi.mock('../../src/utils/posthog.js', () => ({
  captureEvent: vi.fn(),
}));

import { createRegistryApiRouter, type RegistryApiConfig } from '../../src/routes/registry-api.js';

// A logo that declares nothing but carries a background tag. The annotation
// reads tags before it touches the database, so these tests need no logo rows.
function liveBrand() {
  return {
    canonical_id: 'acme',
    canonical_domain: 'acme.example',
    brand_name: 'Acme',
    source: 'brand_json' as const,
    brand_manifest: {
      logos: [
        { url: 'https://acme.example/logo-dark.svg', tags: ['dark-bg'] },
        { url: 'https://acme.example/logo-declared.svg', background: 'light-bg', tags: ['dark-bg'] },
        { url: 'https://acme.example/logo-plain.svg' },
      ],
    },
  };
}

function buildApp(live: ReturnType<typeof liveBrand>) {
  const app = express();
  app.use(express.json());
  const passAuth: express.RequestHandler = (_req, _res, next) => next();
  app.use('/api', createRegistryApiRouter({
    brandManager: {
      // One object returned on every call, as a resolver cache would.
      resolveBrand: vi.fn().mockResolvedValue(live),
      resolveBrandWithDiagnostics: vi.fn().mockResolvedValue({ brand: live }),
      validateDomain: vi.fn().mockResolvedValue({ valid: true, errors: [] }),
    } as unknown as RegistryApiConfig['brandManager'],
    brandDb: {
      getDiscoveredBrandByDomain: vi.fn().mockResolvedValue(null),
    } as unknown as RegistryApiConfig['brandDb'],
    propertyDb: {} as RegistryApiConfig['propertyDb'],
    adagentsManager: {} as RegistryApiConfig['adagentsManager'],
    healthChecker: {} as RegistryApiConfig['healthChecker'],
    crawler: {} as RegistryApiConfig['crawler'],
    capabilityDiscovery: {} as RegistryApiConfig['capabilityDiscovery'],
    registryRequestsDb: {
      trackRequest: async () => {},
      markResolved: async () => true,
    },
    requireAuth: passAuth,
    optionalAuth: passAuth,
  }));
  return app;
}

function expectAnnotated(logos: Array<Record<string, unknown>>) {
  expect(logos[0].background).toBe('dark-bg');
  // A declared background is never replaced by a tag.
  expect(logos[1].background).toBe('light-bg');
  expect(logos[2].background).toBeUndefined();
}

describe('brand resolve routes annotate logo backgrounds', () => {
  it('GET /api/brands/resolve annotates the response and leaves the resolver result untouched', async () => {
    const live = liveBrand();
    const snapshot = structuredClone(live);
    const app = buildApp(live);

    const res = await request(app).get('/api/brands/resolve?domain=acme.example');
    expect(res.status).toBe(200);
    expectAnnotated(res.body.brand_manifest.logos);
    expect(live).toEqual(snapshot);

    // A second read of the same cached object gives the same answer.
    const again = await request(app).get('/api/brands/resolve?domain=acme.example');
    expectAnnotated(again.body.brand_manifest.logos);
    expect(live).toEqual(snapshot);
  });

  it('POST /api/brands/resolve/bulk annotates every result and leaves the resolver result untouched', async () => {
    const live = liveBrand();
    const snapshot = structuredClone(live);
    const app = buildApp(live);

    const res = await request(app)
      .post('/api/brands/resolve/bulk')
      .send({ domains: ['acme.example'] });
    expect(res.status).toBe(200);
    expectAnnotated(res.body.results['acme.example'].brand_manifest.logos);
    expect(live).toEqual(snapshot);
  });
});
