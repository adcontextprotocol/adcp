import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  poolQuery: vi.fn(),
  end: vi.fn(),
  search: vi.fn(),
  resolveName: vi.fn(),
  isConfigured: vi.fn(),
  createDraft: vi.fn(),
  getCredential: vi.fn(),
  issueDraft: vi.fn(),
  sendCredential: vi.fn(),
  getBadge: vi.fn(),
  isDefinitiveNonDelivery: vi.fn(),
}));

vi.mock('../../src/db/client.js', () => ({
  getDedicatedClient: vi.fn(async () => ({ query: mocks.query, end: mocks.end })),
  query: mocks.poolQuery,
}));

vi.mock('../../src/utils/resolve-user-name.js', () => ({
  resolveUserNameWithFallbacks: mocks.resolveName,
}));

vi.mock('../../src/services/certifier-client.js', () => ({
  buildRecipientName: (user: { first_name?: string | null; last_name?: string | null; email: string }) =>
    `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() || user.email,
  createCredentialDraft: mocks.createDraft,
  getCredential: mocks.getCredential,
  getCredentialBadgeUrl: mocks.getBadge,
  isCertifierConfigured: mocks.isConfigured,
  isDefinitiveCertifierNonDelivery: mocks.isDefinitiveNonDelivery,
  issueCredentialDraft: mocks.issueDraft,
  searchCredentialsByRecipientEmail: mocks.search,
  sendCredential: mocks.sendCredential,
}));

import {
  CredentialNameRequiredError,
  CredentialReconciliationAmbiguousError,
  CredentialRecoveryConflictError,
  credentialExpiryDate,
  ensureCertifierCredential,
  refreshCertifierBadgeUrl,
} from '../../src/services/certification-credential-issuance.js';

const awardedRow = {
  first_name: 'Test',
  last_name: 'Learner',
  email: 'learner@test.example',
  credential_name: 'AdCP Specialist — Signals',
  tier: 3,
  certifier_group_id: 'group_signals',
  certifier_credential_id: null,
  certifier_public_id: null,
  certifier_badge_url: null,
  certifier_issuance_key: null,
  certifier_issuance_state: 'not_started' as string,
  certifier_delivery_state: 'not_started' as string,
  issuance_claim_stale: false,
};

const LATCHED_ISSUANCE_KEY = '00000000-0000-4000-8000-000000000001';

const recipient = { name: 'Test Learner', email: 'learner@test.example' };

function externalCredential(overrides: Record<string, unknown>) {
  return { publicId: 'public_found', groupId: 'group_signals', recipient, ...overrides };
}

function updatesSetting(fragment: string) {
  return mocks.query.mock.calls.filter(([sql]) =>
    sql.includes('UPDATE user_credentials') && sql.includes(fragment));
}

function setDbRow(row = awardedRow) {
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM user_credentials uc')) return { rows: [row], rowCount: 1 };
    if (sql.includes('UPDATE user_credentials')) return { rows: [{ id: 'award_1' }], rowCount: 1 };
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
    if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
}

describe('certification credential issuance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.end.mockResolvedValue(undefined);
    mocks.isConfigured.mockReturnValue(true);
    mocks.isDefinitiveNonDelivery.mockReturnValue(false);
    mocks.resolveName.mockResolvedValue({ firstName: 'Test', lastName: 'Learner' });
    mocks.createDraft.mockResolvedValue({
      id: 'cert_new', publicId: 'public_new', groupId: 'group_signals', status: 'draft',
      recipient: { name: 'Test Learner', email: 'learner@test.example' },
    });
    mocks.issueDraft.mockResolvedValue({
      id: 'cert_new', publicId: 'public_new', groupId: 'group_signals', status: 'issued',
      recipient: { name: 'Test Learner', email: 'learner@test.example' },
    });
    mocks.sendCredential.mockResolvedValue({
      id: 'cert_new', publicId: 'public_new', groupId: 'group_signals', status: 'issued',
      recipient: { name: 'Test Learner', email: 'learner@test.example' },
    });
    mocks.getBadge.mockResolvedValue('https://cdn.test/badge.png');
    setDbRow();
  });

  it('serializes, persists a draft, then issues and sends with canonical expiry', async () => {
    const result = await ensureCertifierCredential({
      userId: 'user_learner',
      credentialId: 'specialist_signals',
      now: new Date('2026-07-27T12:00:00.000Z'),
    });

    expect(result).toMatchObject({
      outcome: 'issued',
      credentialId: 'cert_new',
      publicId: 'public_new',
      badgeUrl: 'https://cdn.test/badge.png',
      emailDelivery: 'sent',
    });
    expect(mocks.createDraft).toHaveBeenCalledWith(expect.objectContaining({
      groupId: 'group_signals',
      recipient: { name: 'Test Learner', email: 'learner@test.example' },
      expiryDate: '2028-07-27',
    }));
    expect(mocks.issueDraft).toHaveBeenCalledWith('cert_new');
    expect(mocks.sendCredential).toHaveBeenCalledWith('cert_new');
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes('pg_try_advisory_lock'))).toBe(true);
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes('certifier_credential_id IS NULL'))).toBe(true);
    expect(mocks.end).toHaveBeenCalledTimes(1);
  });

  it('gates issuance when no real first name can be resolved', async () => {
    mocks.resolveName.mockResolvedValue({ firstName: null, lastName: null });

    await expect(ensureCertifierCredential({
      userId: 'user_learner',
      credentialId: 'specialist_signals',
    })).rejects.toBeInstanceOf(CredentialNameRequiredError);

    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(mocks.issueDraft).not.toHaveBeenCalled();
  });

  it('does not resend an already-issued credential while repairing its badge', async () => {
    setDbRow({
      ...awardedRow,
      certifier_credential_id: 'cert_existing',
      certifier_public_id: 'public_existing',
      certifier_issuance_state: 'issued',
      certifier_delivery_state: 'unknown',
    });
    mocks.getCredential.mockResolvedValue({
      id: 'cert_existing', publicId: 'public_existing', groupId: 'group_signals', status: 'issued',
      recipient: { name: 'Test Learner', email: 'learner@test.example' },
    });

    const result = await ensureCertifierCredential({
      userId: 'user_learner',
      credentialId: 'specialist_signals',
    });

    expect(result.outcome).toBe('badge_refreshed');
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(mocks.issueDraft).not.toHaveBeenCalled();
    expect(mocks.sendCredential).not.toHaveBeenCalled();
  });

  it('retains the external mapping when badge lookup fails', async () => {
    mocks.getBadge.mockRejectedValue(new Error('badge rendering pending'));

    const result = await ensureCertifierCredential({
      userId: 'user_learner',
      credentialId: 'specialist_signals',
    });

    expect(result).toMatchObject({ outcome: 'issued', credentialId: 'cert_new', badgeUrl: null });
    const providerUpdate = mocks.query.mock.calls.find(([sql]) =>
      sql.includes('certifier_badge_url = COALESCE'));
    expect(providerUpdate?.[1]).toEqual([
      'user_learner', 'specialist_signals', 'cert_new', 'public_new', null,
    ]);
  });

  it('refuses to attach an existing external credential from another group', async () => {
    setDbRow({
      ...awardedRow,
      certifier_credential_id: 'cert_wrong',
      certifier_issuance_state: 'issued',
      certifier_delivery_state: 'unknown',
    });
    mocks.getCredential.mockResolvedValue({
      id: 'cert_wrong', publicId: 'public_wrong', groupId: 'group_other', status: 'issued',
      recipient: { name: 'Test Learner', email: 'learner@test.example' },
    });

    await expect(ensureCertifierCredential({
      userId: 'user_learner',
      credentialId: 'specialist_signals',
    })).rejects.toBeInstanceOf(CredentialRecoveryConflictError);
  });

  it('returns an in-progress conflict instead of waiting for the advisory lock', async () => {
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: false }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    });

    await expect(ensureCertifierCredential({
      userId: 'user_learner',
      credentialId: 'specialist_signals',
    })).rejects.toThrow('already in progress');
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('does not settle or create again while a prior draft creation is still recent', async () => {
    setDbRow({
      ...awardedRow,
      certifier_issuance_key: LATCHED_ISSUANCE_KEY,
      certifier_issuance_state: 'reconcile_required',
    });

    await expect(ensureCertifierCredential({
      userId: 'user_learner',
      credentialId: 'specialist_signals',
    })).rejects.toThrow('too recent');
    expect(mocks.search).not.toHaveBeenCalled();
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('creates one draft for a stale reconcile_required award when Certifier holds none for it', async () => {
    setDbRow({
      ...awardedRow,
      certifier_issuance_key: LATCHED_ISSUANCE_KEY,
      certifier_issuance_state: 'reconcile_required',
      issuance_claim_stale: true,
    });
    mocks.search.mockResolvedValue([
      externalCredential({ id: 'cert_other_group', groupId: 'group_other', status: 'draft' }),
      externalCredential({ id: 'cert_expired', status: 'expired' }),
    ]);

    const result = await ensureCertifierCredential({ userId: 'user_learner', credentialId: 'specialist_signals' });

    expect(result.outcome).toBe('issued');
    expect(mocks.search).toHaveBeenCalledWith('learner@test.example');
    expect(mocks.createDraft).toHaveBeenCalledTimes(1);
    expect(mocks.issueDraft).toHaveBeenCalledWith('cert_new');
    const [reclaim] = updatesSetting('certifier_issuance_claimed_at = NOW()');
    expect(reclaim?.[1]).toEqual([
      'user_learner', 'specialist_signals', LATCHED_ISSUANCE_KEY, ['creating', 'reconcile_required'],
    ]);
  });

  it('adopts the draft a crashed creation left in Certifier instead of creating a second one', async () => {
    setDbRow({
      ...awardedRow,
      certifier_issuance_key: LATCHED_ISSUANCE_KEY,
      certifier_issuance_state: 'creating',
      issuance_claim_stale: true,
    });
    mocks.search.mockResolvedValue([
      externalCredential({ id: 'cert_orphan', recipient: { name: 'Test Learner', email: 'Learner@Test.Example' }, status: 'draft' }),
    ]);
    mocks.issueDraft.mockResolvedValue(externalCredential({ id: 'cert_orphan', status: 'issued' }));
    mocks.sendCredential.mockResolvedValue(externalCredential({ id: 'cert_orphan', status: 'issued' }));

    const result = await ensureCertifierCredential({ userId: 'user_learner', credentialId: 'specialist_signals' });

    expect(result).toMatchObject({ outcome: 'issued', credentialId: 'cert_orphan', emailDelivery: 'sent' });
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(mocks.issueDraft).toHaveBeenCalledWith('cert_orphan');
    expect(mocks.sendCredential).toHaveBeenCalledWith('cert_orphan');
    const [persisted] = updatesSetting("certifier_issuance_state = 'draft_created'");
    expect(persisted?.[1]).toEqual([
      'user_learner', 'specialist_signals', 'cert_orphan', 'public_found', LATCHED_ISSUANCE_KEY,
    ]);
  });

  it('adopts an already-issued match without issuing or emailing it again', async () => {
    setDbRow({
      ...awardedRow,
      certifier_issuance_key: LATCHED_ISSUANCE_KEY,
      certifier_issuance_state: 'reconcile_required',
      issuance_claim_stale: true,
    });
    mocks.search.mockResolvedValue([externalCredential({ id: 'cert_live', status: 'issued' })]);

    const result = await ensureCertifierCredential({ userId: 'user_learner', credentialId: 'specialist_signals' });

    expect(result).toMatchObject({ credentialId: 'cert_live', emailDelivery: 'unknown' });
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(mocks.issueDraft).not.toHaveBeenCalled();
    expect(mocks.sendCredential).not.toHaveBeenCalled();
    expect(mocks.query.mock.calls.some(([sql, params]) =>
      sql.includes('SET certifier_delivery_state') && params?.[3] === 'unknown')).toBe(true);
  });

  it('refuses to pick between several Certifier matches and leaves the award latched', async () => {
    setDbRow({
      ...awardedRow,
      certifier_issuance_key: LATCHED_ISSUANCE_KEY,
      certifier_issuance_state: 'reconcile_required',
      issuance_claim_stale: true,
    });
    mocks.search.mockResolvedValue([
      externalCredential({ id: 'cert_a', status: 'draft' }),
      externalCredential({ id: 'cert_b', status: 'issued' }),
    ]);

    await expect(ensureCertifierCredential({
      userId: 'user_learner',
      credentialId: 'specialist_signals',
    })).rejects.toBeInstanceOf(CredentialReconciliationAmbiguousError);
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(updatesSetting('certifier_issuance_claimed_at = NOW()')).toHaveLength(0);
  });

  it('leaves the award latched when the Certifier lookup itself fails', async () => {
    setDbRow({
      ...awardedRow,
      certifier_issuance_key: LATCHED_ISSUANCE_KEY,
      certifier_issuance_state: 'creating',
      issuance_claim_stale: true,
    });
    mocks.search.mockRejectedValue(new Error('provider timeout'));

    await expect(ensureCertifierCredential({
      userId: 'user_learner',
      credentialId: 'specialist_signals',
    })).rejects.toThrow('provider timeout');
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(updatesSetting('certifier_issuance_claimed_at = NOW()')).toHaveLength(0);
  });

  it('stays latched when a search result does not say which group it belongs to', async () => {
    setDbRow({
      ...awardedRow,
      certifier_issuance_key: LATCHED_ISSUANCE_KEY,
      certifier_issuance_state: 'reconcile_required',
      issuance_claim_stale: true,
    });
    mocks.search.mockResolvedValue([externalCredential({ id: 'cert_unknown_group', groupId: undefined, status: 'draft' })]);

    await expect(ensureCertifierCredential({
      userId: 'user_learner',
      credentialId: 'specialist_signals',
    })).rejects.toThrow('without a group');
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(updatesSetting('certifier_issuance_claimed_at = NOW()')).toHaveLength(0);
  });

  it('still refuses to re-create for an issued award whose external ID went missing', async () => {
    setDbRow({
      ...awardedRow,
      certifier_issuance_key: LATCHED_ISSUANCE_KEY,
      certifier_issuance_state: 'issued',
      issuance_claim_stale: true,
    });

    await expect(ensureCertifierCredential({
      userId: 'user_learner',
      credentialId: 'specialist_signals',
    })).rejects.toThrow('manual reconciliation');
    expect(mocks.search).not.toHaveBeenCalled();
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it('resumes a persisted draft without creating a second credential', async () => {
    setDbRow({
      ...awardedRow,
      certifier_credential_id: 'cert_draft',
      certifier_issuance_key: '00000000-0000-4000-8000-000000000002',
      certifier_issuance_state: 'draft_created',
    });
    mocks.getCredential.mockResolvedValue({
      id: 'cert_draft', publicId: 'public_draft', groupId: 'group_signals', status: 'draft',
      recipient: { name: 'Test Learner', email: 'learner@test.example' },
    });
    mocks.issueDraft.mockResolvedValue({
      id: 'cert_draft', publicId: 'public_draft', groupId: 'group_signals', status: 'issued',
      recipient: { name: 'Test Learner', email: 'learner@test.example' },
    });
    mocks.sendCredential.mockResolvedValue({
      id: 'cert_draft', publicId: 'public_draft', groupId: 'group_signals', status: 'issued',
      recipient: { name: 'Test Learner', email: 'learner@test.example' },
    });

    await ensureCertifierCredential({ userId: 'user_learner', credentialId: 'specialist_signals' });

    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(mocks.issueDraft).toHaveBeenCalledWith('cert_draft');
    expect(mocks.sendCredential).toHaveBeenCalledWith('cert_draft');
  });

  it('marks an ambiguous draft-creation failure for reconciliation before retry', async () => {
    mocks.createDraft.mockRejectedValue(new Error('provider timeout'));

    await expect(ensureCertifierCredential({
      userId: 'user_learner',
      credentialId: 'specialist_signals',
    })).rejects.toThrow('provider timeout');

    expect(mocks.query.mock.calls.some(([sql]) => sql.includes("certifier_issuance_state = 'reconcile_required'"))).toBe(true);
  });

  it('keeps a definitive email non-delivery retryable', async () => {
    const sendError = new Error('connect ECONNREFUSED');
    mocks.sendCredential.mockRejectedValue(sendError);
    mocks.isDefinitiveNonDelivery.mockReturnValue(true);

    const result = await ensureCertifierCredential({
      userId: 'user_learner',
      credentialId: 'specialist_signals',
    });

    expect(mocks.isDefinitiveNonDelivery).toHaveBeenCalledWith(sendError);
    expect(result.emailDelivery).toBe('not_attempted');
    expect(mocks.query.mock.calls.some(([sql, params]) =>
      sql.includes('certifier_delivery_state') && params?.[3] === 'not_started')).toBe(true);
  });

  it('suppresses resend when an email failure is ambiguous', async () => {
    const sendError = new Error('provider timeout');
    mocks.sendCredential.mockRejectedValue(sendError);

    const result = await ensureCertifierCredential({
      userId: 'user_learner',
      credentialId: 'specialist_signals',
    });

    expect(result.emailDelivery).toBe('unknown');
    expect(mocks.query.mock.calls.some(([sql, params]) =>
      sql.includes('certifier_delivery_state') && params?.[3] === 'unknown')).toBe(true);
  });

  it('refuses an existing credential belonging to a different recipient', async () => {
    setDbRow({
      ...awardedRow,
      certifier_credential_id: 'cert_other_recipient',
      certifier_issuance_state: 'issued',
      certifier_delivery_state: 'unknown',
    });
    mocks.getCredential.mockResolvedValue({
      id: 'cert_other_recipient', publicId: 'public_other', groupId: 'group_signals', status: 'issued',
      recipient: { name: 'Other Learner', email: 'other@test.example' },
    });

    await expect(ensureCertifierCredential({
      userId: 'user_learner',
      credentialId: 'specialist_signals',
    })).rejects.toThrow('different recipient');
  });

  it('stamps the claim time when a fresh award is claimed for creation', async () => {
    await ensureCertifierCredential({ userId: 'user_learner', credentialId: 'specialist_signals' });

    const [claim] = updatesSetting('certifier_issuance_claimed_at = NOW()');
    expect(claim?.[1]).toEqual(['user_learner', 'specialist_signals', expect.any(String), ['not_started']]);
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it('omits expiry for tier-one credentials', () => {
    expect(credentialExpiryDate(1, new Date('2026-07-27T12:00:00.000Z'))).toBeUndefined();
  });
});

describe('certification badge image refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isConfigured.mockReturnValue(true);
    mocks.poolQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT certifier_credential_id')) {
        return {
          rows: [{ certifier_credential_id: 'cert_issued', certifier_badge_url: 'https://cdn.test/expired.png' }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    });
  });

  it('stores a new badge URL when the stored one has gone stale', async () => {
    mocks.getBadge.mockResolvedValue('https://cdn.test/fresh.png');

    const result = await refreshCertifierBadgeUrl({ userId: 'user_learner', credentialId: 'specialist_signals' });

    expect(result).toEqual({ badgeUrl: 'https://cdn.test/fresh.png', refreshed: true });
    expect(mocks.getBadge).toHaveBeenCalledWith('cert_issued');
    const update = mocks.poolQuery.mock.calls.find(([sql]) => sql.includes('SET certifier_badge_url'));
    expect(update?.[1]).toEqual([
      'user_learner', 'specialist_signals', 'cert_issued', 'https://cdn.test/fresh.png',
    ]);
  });

  it('reports no refresh when Certifier still returns the same URL', async () => {
    mocks.getBadge.mockResolvedValue('https://cdn.test/expired.png');

    const result = await refreshCertifierBadgeUrl({ userId: 'user_learner', credentialId: 'specialist_signals' });

    expect(result).toEqual({ badgeUrl: 'https://cdn.test/expired.png', refreshed: false });
    expect(mocks.poolQuery.mock.calls.some(([sql]) => sql.includes('SET certifier_badge_url'))).toBe(false);
  });

  it('refuses to look up a badge for a credential not yet issued in Certifier', async () => {
    mocks.poolQuery.mockResolvedValue({
      rows: [{ certifier_credential_id: null, certifier_badge_url: null }],
      rowCount: 1,
    });

    await expect(refreshCertifierBadgeUrl({ userId: 'user_learner', credentialId: 'specialist_signals' }))
      .rejects.toBeInstanceOf(CredentialRecoveryConflictError);
    expect(mocks.getBadge).not.toHaveBeenCalled();
  });
});
