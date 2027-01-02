import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockRefreshBadge = vi.hoisted(() => vi.fn());

vi.hoisted(() => {
  process.env.WORKOS_API_KEY ??= 'sk_test_mock_key';
  process.env.WORKOS_CLIENT_ID ??= 'client_mock_id';
  process.env.WORKOS_COOKIE_PASSWORD ??= 'test-cookie-password-at-least-32-chars-long';
});

vi.mock('../../src/middleware/auth.js', async (importOriginal) => {
  const mockedRequireAuth = (req: any, _res: any, next: any) => {
    req.user = { id: 'user_learner', email: 'learner@test.local' };
    next();
  };
  const passThrough = (_req: any, _res: any, next: any) => next();
  return {
    ...(await importOriginal<typeof import('../../src/middleware/auth.js')>()),
    requireAuth: mockedRequireAuth,
    requireAdmin: passThrough,
    requireGlobalAdmin: [mockedRequireAuth, passThrough],
    optionalAuth: passThrough,
  };
});

vi.mock('../../src/db/certification-db.js', () => ({}));
vi.mock('../../src/db/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/db/client.js')>()),
  query: vi.fn(),
}));
vi.mock('../../src/services/certification-credential-issuance.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/certification-credential-issuance.js')>()),
  refreshCertifierBadgeUrl: mockRefreshBadge,
}));

import { createCertificationRouters } from '../../src/routes/certification.js';
import { CredentialRecoveryConflictError } from '../../src/services/certification-credential-issuance.js';

const CREDENTIAL_ID = 'specialist_signals';
const REFRESH_PATH = `/api/me/certification/credentials/${CREDENTIAL_ID}/badge-refresh`;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/me', createCertificationRouters().userRouter);
  return app;
}

describe('learner badge image refresh route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refreshes the signed-in learner\'s own badge URL', async () => {
    mockRefreshBadge.mockResolvedValue({ badgeUrl: 'https://cdn.test/fresh.png', refreshed: true });

    const response = await request(buildApp()).post(REFRESH_PATH);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ badge_url: 'https://cdn.test/fresh.png', refreshed: true });
    expect(mockRefreshBadge).toHaveBeenCalledWith({ userId: 'user_learner', credentialId: CREDENTIAL_ID });
  });

  it('reports a credential that is not issued yet as a conflict', async () => {
    mockRefreshBadge.mockRejectedValue(new CredentialRecoveryConflictError('not issued'));

    const response = await request(buildApp()).post(REFRESH_PATH);

    expect(response.status).toBe(409);
  });

  it('maps a Certifier lookup failure to a gateway error', async () => {
    mockRefreshBadge.mockRejectedValue(new Error('provider timeout'));

    const response = await request(buildApp()).post(REFRESH_PATH);

    expect(response.status).toBe(502);
  });
});
