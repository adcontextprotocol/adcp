import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  hasEffectiveMembershipForUser: vi.fn(),
  checkAndAwardCredentials: vi.fn(),
  getCredentials: vi.fn(),
  getUserCredentials: vi.fn(),
  ensureCertifierCredential: vi.fn(),
  attemptStripeReconciliation: vi.fn(),
  notifySpecialistCredential: vi.fn(),
}));

vi.mock('../../src/db/certification-db.js', () => ({
  hasEffectiveMembershipForUser: mocks.hasEffectiveMembershipForUser,
  checkAndAwardCredentials: mocks.checkAndAwardCredentials,
  getCredentials: mocks.getCredentials,
  getUserCredentials: mocks.getUserCredentials,
}));

vi.mock('../../src/addie/mcp/tool-rate-limiter.js', () => ({
  checkToolRateLimit: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock('../../src/billing/stripe-client.js', () => ({ stripe: {} }));

vi.mock('../../src/billing/lazy-reconcile.js', () => ({
  attemptStripeReconciliation: mocks.attemptStripeReconciliation,
}));

vi.mock('../../src/addie/jobs/credential-digest.js', () => ({
  notifySpecialistCredential: mocks.notifySpecialistCredential,
}));

vi.mock('../../src/db/client.js', () => ({
  getPool: vi.fn(() => ({})),
}));

vi.mock('../../src/services/certification-credential-issuance.js', () => ({
  CertifierNotConfiguredError: class extends Error {},
  CredentialNameRequiredError: class extends Error {},
  NAME_REQUIRED_MARKER: 'NAME_REQUIRED',
  ensureCertifierCredential: mocks.ensureCertifierCredential,
}));

import { createCertificationToolHandlers } from '../../src/addie/mcp/certification-tools.js';

// Well past the former 24-hour retry window.
const LONG_AGO_AWARDED_AT = '2026-08-01T00:00:00.000Z';

describe('deferred certification badge membership gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hasEffectiveMembershipForUser.mockResolvedValue(false);
    mocks.checkAndAwardCredentials.mockResolvedValue([]);
    mocks.getCredentials.mockResolvedValue([{
      id: 'practitioner',
      name: 'AdCP Practitioner',
      tier: 2,
      certifier_group_id: 'group_paid',
    }]);
    mocks.getUserCredentials.mockResolvedValue([{
      credential_id: 'practitioner',
      certifier_credential_id: null,
      certifier_issuance_state: 'not_started',
      awarded_at: new Date().toISOString(),
    }]);
    mocks.attemptStripeReconciliation.mockResolvedValue({
      healed: false,
      reason: 'no_stripe_customer',
    });
  });

  it('does not issue a recently deferred paid badge after membership ends', async () => {
    const handlers = createCertificationToolHandlers({
      is_member: true,
      workos_user: {
        workos_user_id: 'user_lapsed',
        email: 'learner@example.test',
      },
    } as any);

    const result = await handlers.get('check_credentials')?.({});

    expect(result).toContain('No new credentials to issue');
    expect(mocks.hasEffectiveMembershipForUser).toHaveBeenCalledWith('user_lapsed');
    expect(mocks.ensureCertifierCredential).not.toHaveBeenCalled();
  });

  it('lazy-heals a Stripe-active member before issuing a deferred paid badge', async () => {
    mocks.hasEffectiveMembershipForUser
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true);
    mocks.attemptStripeReconciliation.mockResolvedValue({
      healed: true,
      reason: 'healed_from_stripe',
      subscriptionStatus: 'active',
    });
    mocks.ensureCertifierCredential.mockResolvedValue({
      credentialId: 'certifier-credential-id',
      publicId: 'certifier-public-id',
      badgeUrl: 'https://badge.example.test/practitioner',
      outcome: 'issued',
    });
    const handlers = createCertificationToolHandlers({
      is_member: false,
      workos_user: {
        workos_user_id: 'user_healed',
        email: 'learner@example.test',
      },
      organization: {
        workos_organization_id: 'org_healed',
        is_personal: false,
      },
    } as any);

    const result = await handlers.get('check_credentials')?.({});

    expect(mocks.attemptStripeReconciliation).toHaveBeenCalledWith(
      'org_healed',
      expect.any(Object),
    );
    expect(mocks.ensureCertifierCredential).toHaveBeenCalledWith({
      userId: 'user_healed',
      credentialId: 'practitioner',
    });
    expect(result).toContain('Credential earned: AdCP Practitioner!');
  });

  it('returns a LinkedIn profile link when an earned credential has no external badge configured', async () => {
    mocks.checkAndAwardCredentials.mockResolvedValue(['decision_makers']);
    mocks.getCredentials.mockResolvedValue([{
      id: 'decision_makers',
      name: 'AdCP for Decision-Makers',
      tier: 1,
      certifier_group_id: null,
    }]);
    mocks.getUserCredentials.mockResolvedValue([]);

    const handlers = createCertificationToolHandlers({
      is_member: false,
      workos_user: {
        workos_user_id: 'user_decision_maker',
        email: 'learner@example.test',
        first_name: 'Test',
        last_name: 'Learner',
      },
    } as any);

    const result = await handlers.get('check_credentials')?.({});

    expect(result).toContain('Credential earned: AdCP for Decision-Makers!');
    expect(result).toContain('[Add to LinkedIn profile](https://www.linkedin.com/profile/add?startTask=CERTIFICATION_NAME');
    expect(result).toContain('&name=AdCP%20for%20Decision-Makers');
    expect(result).not.toContain('&certId=');
    expect(mocks.ensureCertifierCredential).not.toHaveBeenCalled();
  });

  it('renders links for an older credential with no Certifier group', async () => {
    const awardedAt = LONG_AGO_AWARDED_AT;
    mocks.getCredentials.mockResolvedValue([{
      id: 'decision_makers',
      name: 'AdCP for Decision-Makers',
      tier: 1,
      certifier_group_id: null,
    }]);
    mocks.getUserCredentials.mockResolvedValue([{
      credential_id: 'decision_makers',
      certifier_credential_id: null,
      certifier_public_id: null,
      awarded_at: awardedAt,
    }]);

    const handlers = createCertificationToolHandlers({
      is_member: false,
      workos_user: {
        workos_user_id: 'user_decision_maker',
        email: 'learner@example.test',
      },
    } as any);

    const result = await handlers.get('check_credentials')?.({});

    expect(result).toContain('Credential earned: AdCP for Decision-Makers!');
    expect(result).toContain('[Add to LinkedIn profile](https://www.linkedin.com/profile/add?startTask=CERTIFICATION_NAME');
    expect(result).toContain('&issueYear=2026&issueMonth=8');
    expect(mocks.ensureCertifierCredential).not.toHaveBeenCalled();
  });

  it('finishes a name-gated issuance however long after the award the name arrives', async () => {
    mocks.hasEffectiveMembershipForUser.mockResolvedValue(true);
    mocks.getUserCredentials.mockResolvedValue([{
      credential_id: 'practitioner',
      certifier_credential_id: null,
      certifier_public_id: null,
      certifier_issuance_state: 'not_started',
      awarded_at: LONG_AGO_AWARDED_AT,
    }]);
    mocks.ensureCertifierCredential.mockResolvedValue({
      credentialId: 'certifier-credential-id',
      publicId: 'certifier-public-id',
      badgeUrl: 'https://badge.example.test/practitioner',
      outcome: 'issued',
    });

    const handlers = createCertificationToolHandlers({
      is_member: true,
      workos_user: {
        workos_user_id: 'user_named_late',
        email: 'learner@example.test',
      },
    } as any);

    const result = await handlers.get('check_credentials')?.({});

    expect(mocks.ensureCertifierCredential).toHaveBeenCalledWith({
      userId: 'user_named_late',
      credentialId: 'practitioner',
    });
    expect(result).toContain('Credential earned: AdCP Practitioner!');
  });

  it('does not retry an award whose issuance already started while still rendering its links', async () => {
    mocks.hasEffectiveMembershipForUser.mockResolvedValue(true);
    mocks.getUserCredentials.mockResolvedValue([{
      credential_id: 'practitioner',
      certifier_credential_id: null,
      certifier_public_id: null,
      certifier_issuance_state: 'issued',
      awarded_at: new Date().toISOString(),
    }]);

    const handlers = createCertificationToolHandlers({
      is_member: true,
      workos_user: {
        workos_user_id: 'user_corrupt_row',
        email: 'learner@example.test',
      },
    } as any);

    const result = await handlers.get('check_credentials')?.({});

    expect(result).toContain('Credential earned: AdCP Practitioner!');
    expect(result).toContain('[Add to LinkedIn profile]');
    expect(mocks.ensureCertifierCredential).not.toHaveBeenCalled();
  });

  it('does not re-announce an older specialist award that has no Certifier group', async () => {
    mocks.hasEffectiveMembershipForUser.mockResolvedValue(true);
    mocks.notifySpecialistCredential.mockResolvedValue(undefined);
    mocks.getCredentials.mockResolvedValue([{
      id: 'specialist_brand',
      name: 'AdCP Specialist — Brand',
      tier: 3,
      certifier_group_id: null,
    }]);
    mocks.getUserCredentials.mockResolvedValue([{
      credential_id: 'specialist_brand',
      certifier_credential_id: null,
      certifier_public_id: null,
      certifier_issuance_state: 'not_started',
      awarded_at: LONG_AGO_AWARDED_AT,
    }]);

    const handlers = createCertificationToolHandlers({
      is_member: true,
      workos_user: {
        workos_user_id: 'user_specialist',
        email: 'learner@example.test',
        first_name: 'Test',
        last_name: 'Learner',
      },
    } as any);

    const result = await handlers.get('check_credentials')?.({});

    expect(result).toContain('Credential earned: AdCP Specialist — Brand!');
    expect(mocks.notifySpecialistCredential).not.toHaveBeenCalled();
    expect(mocks.ensureCertifierCredential).not.toHaveBeenCalled();
  });
});
