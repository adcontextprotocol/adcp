import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

// The repository checkout carries every bundle, so stand in for the runtime
// image, which no longer carries the superseded 3.3.0-beta.1 tree.
vi.mock('../../src/services/hosted-compliance-version.js', async (importActual) => {
  const actual = await importActual<typeof import('../../src/services/hosted-compliance-version.js')>();
  return {
    ...actual,
    hostedComplianceTarget: (requested?: string) => {
      if (requested === '3.3.0-beta.1' || requested === '3.3-beta') {
        throw new actual.SupersededComplianceTargetError(requested, '3.3.0-beta.1');
      }
      return actual.hostedComplianceTarget(requested);
    },
  };
});

import { createRegistryApiRouter, type RegistryApiConfig } from '../../src/routes/registry-api.js';

function buildApp(): express.Express {
  const app = express();
  const passAuth: express.RequestHandler = (_req, _res, next) => next();
  const config = {
    brandManager: {} as RegistryApiConfig['brandManager'],
    brandDb: {} as RegistryApiConfig['brandDb'],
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
  };
  app.use('/api', createRegistryApiRouter(config));
  return app;
}

const SUPERSEDED_BODY = {
  error: 'AdCP compliance target "3.3.0-beta.1" is a superseded prerelease: AdCP 3.3.0 has shipped, '
    + 'so 3.3.0-beta.1 is no longer graded on the hosted service. Use the GA line instead '
    + '(compliance_target "3.3"). The 3.3.0-beta.1 bundles are still published at '
    + 'https://adcontextprotocol.org/schemas/3.3.0-beta.1/ and '
    + 'https://adcontextprotocol.org/compliance/3.3.0-beta.1/.',
  error_kind: 'superseded_compliance_target',
  requested_compliance_target: '3.3.0-beta.1',
  adcp_version: '3.3.0-beta.1',
  ga_compliance_target: '3.3',
  schemas_url: 'https://adcontextprotocol.org/schemas/3.3.0-beta.1/',
  compliance_url: 'https://adcontextprotocol.org/compliance/3.3.0-beta.1/',
};

describe('storyboard catalog routes pinned to a superseded prerelease', () => {
  const app = buildApp();

  it.each([
    '/api/storyboards?compliance_target=3.3.0-beta.1',
    '/api/storyboards/media_buy_seller?compliance_target=3.3.0-beta.1',
    '/api/storyboards/media_buy_seller/first-step?compliance_target=3.3.0-beta.1',
  ])('refuses %s by name with the GA line and CDN copy', async (path) => {
    const response = await request(app).get(path);
    expect(response.status).toBe(400);
    expect(response.body).toEqual(SUPERSEDED_BODY);
  });

  it('names the alias the caller sent', async () => {
    const response = await request(app).get('/api/storyboards?compliance_target=3.3-beta');
    expect(response.status).toBe(400);
    expect(response.body.requested_compliance_target).toBe('3.3-beta');
    expect(response.body.error).toContain('"3.3-beta" (3.3.0-beta.1) is a superseded prerelease');
  });

  it('keeps the generic refusal for a target that never existed', async () => {
    const response = await request(app).get('/api/storyboards?compliance_target=3.1-latest');
    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: 'Invalid compliance_target. Use 3.3, 3.2, 3.1, 3.0, 3.3-rc, or an exact bundled version.',
    });
  });
});
