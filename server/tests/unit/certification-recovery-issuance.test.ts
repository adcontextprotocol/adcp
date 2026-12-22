import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  staleSeconds: 900,
  getStuckAttempts: vi.fn(),
  getCertifierIssuanceRecoveryCandidates: vi.fn(),
  hasEffectiveMembershipForUser: vi.fn(),
  createEscalation: vi.fn(),
  getEscalationChannel: vi.fn(),
  isCertifierConfigured: vi.fn(),
  ensureCertifierCredential: vi.fn(),
}));

vi.mock('../../src/db/certification-db.js', () => ({
  getStuckAttempts: mocks.getStuckAttempts,
  getCertifierIssuanceRecoveryCandidates: mocks.getCertifierIssuanceRecoveryCandidates,
  hasEffectiveMembershipForUser: mocks.hasEffectiveMembershipForUser,
}));

vi.mock('../../src/db/escalation-db.js', () => ({
  createEscalation: mocks.createEscalation,
  markNotificationSent: vi.fn(),
}));

vi.mock('../../src/db/system-settings-db.js', () => ({
  getEscalationChannel: mocks.getEscalationChannel,
}));

vi.mock('../../src/slack/client.js', () => ({
  sendChannelMessage: vi.fn(),
}));

vi.mock('../../src/services/certifier-client.js', () => ({
  isCertifierConfigured: mocks.isCertifierConfigured,
}));

vi.mock('../../src/services/certification-credential-issuance.js', () => {
  class CredentialRecoveryConflictError extends Error {}
  return {
    CredentialNameRequiredError: class extends Error {},
    CredentialRecoveryConflictError,
    CredentialReconciliationAmbiguousError: class extends CredentialRecoveryConflictError {},
    STALE_ISSUANCE_CLAIM_SECONDS: mocks.staleSeconds,
    ensureCertifierCredential: mocks.ensureCertifierCredential,
  };
});

import { runCertificationRecoveryJob } from '../../src/addie/jobs/certification-recovery.js';
import {
  CredentialNameRequiredError,
  CredentialReconciliationAmbiguousError,
  STALE_ISSUANCE_CLAIM_SECONDS,
} from '../../src/services/certification-credential-issuance.js';

const ISSUANCE_LIMIT = 10;

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: 'award_1',
    workos_user_id: 'user_learner',
    credential_id: 'practitioner',
    tier: 2,
    name: 'Test Learner',
    email: 'learner@example.test',
    certifier_issuance_state: 'reconcile_required',
    ...overrides,
  };
}

describe('certification recovery: Certifier issuance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getStuckAttempts.mockResolvedValue([]);
    mocks.isCertifierConfigured.mockReturnValue(true);
    mocks.hasEffectiveMembershipForUser.mockResolvedValue(true);
    mocks.getEscalationChannel.mockResolvedValue({ channel_id: null });
    mocks.createEscalation.mockResolvedValue({
      id: 7,
      workos_user_id: 'user_learner',
      notification_message_ts: null,
    });
  });

  it('resumes latched and badgeless awards through the shared issuance path', async () => {
    mocks.getCertifierIssuanceRecoveryCandidates.mockResolvedValue([
      candidate(),
      candidate({ id: 'award_2', credential_id: 'basics', tier: 1, certifier_issuance_state: 'issued' }),
    ]);
    mocks.ensureCertifierCredential
      .mockResolvedValueOnce({ outcome: 'issued', badgeUrl: 'https://cdn.example.test/badge.png' })
      .mockResolvedValueOnce({ outcome: 'badge_pending', badgeUrl: null });

    const result = await runCertificationRecoveryJob({ issuanceLimit: ISSUANCE_LIMIT });

    expect(mocks.getCertifierIssuanceRecoveryCandidates).toHaveBeenCalledWith(STALE_ISSUANCE_CLAIM_SECONDS, ISSUANCE_LIMIT);
    expect(mocks.ensureCertifierCredential).toHaveBeenCalledWith({ userId: 'user_learner', credentialId: 'practitioner' });
    expect(mocks.ensureCertifierCredential).toHaveBeenCalledWith({ userId: 'user_learner', credentialId: 'basics' });
    expect(result).toMatchObject({ issuance_scanned: 2, issuance_repaired: 1, issuance_badge_pending: 1, errors: 0 });
  });

  it('does not issue a paid badge once membership has ended', async () => {
    mocks.getCertifierIssuanceRecoveryCandidates.mockResolvedValue([candidate()]);
    mocks.hasEffectiveMembershipForUser.mockResolvedValue(false);

    const result = await runCertificationRecoveryJob();

    expect(mocks.ensureCertifierCredential).not.toHaveBeenCalled();
    expect(result.issuance_skipped).toBe(1);
  });

  it('escalates once when several Certifier credentials match the award', async () => {
    mocks.getCertifierIssuanceRecoveryCandidates.mockResolvedValue([candidate()]);
    mocks.ensureCertifierCredential.mockRejectedValue(new CredentialReconciliationAmbiguousError('two matches'));

    const result = await runCertificationRecoveryJob();

    expect(mocks.createEscalation).toHaveBeenCalledWith(expect.objectContaining({
      dedup_key: 'certification-issuance-reconcile:award_1',
      category: 'needs_human_action',
    }));
    expect(result).toMatchObject({ escalated: 1, skipped_no_channel: 1, errors: 0 });
  });

  it('skips name-gated awards and counts other failures for the next run', async () => {
    mocks.getCertifierIssuanceRecoveryCandidates.mockResolvedValue([
      candidate(),
      candidate({ id: 'award_2', credential_id: 'basics', tier: 1 }),
    ]);
    mocks.ensureCertifierCredential
      .mockRejectedValueOnce(new CredentialNameRequiredError('name required'))
      .mockRejectedValueOnce(new Error('provider timeout'));

    const result = await runCertificationRecoveryJob();

    expect(result).toMatchObject({ issuance_skipped: 1, errors: 1, escalated: 0 });
    expect(mocks.createEscalation).not.toHaveBeenCalled();
  });

  it('leaves Certifier state alone when Certifier is not configured', async () => {
    mocks.isCertifierConfigured.mockReturnValue(false);

    const result = await runCertificationRecoveryJob();

    expect(mocks.getCertifierIssuanceRecoveryCandidates).not.toHaveBeenCalled();
    expect(result.issuance_scanned).toBe(0);
  });
});
