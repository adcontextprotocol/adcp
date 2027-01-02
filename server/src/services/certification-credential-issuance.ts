import type { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { getDedicatedClient, query } from '../db/client.js';
import { createLogger } from '../logger.js';
import { resolveUserNameWithFallbacks } from '../utils/resolve-user-name.js';
import {
  buildRecipientName,
  createCredentialDraft,
  getCredential,
  getCredentialBadgeUrl,
  isCertifierConfigured,
  isDefinitiveCertifierNonDelivery,
  issueCredentialDraft,
  searchCredentialsByRecipientEmail,
  sendCredential,
  type CertifierCredential,
  type CertifierRecipient,
} from './certifier-client.js';

const logger = createLogger('certification-credential-issuance');

export const NAME_REQUIRED_MARKER = 'NAME_REQUIRED';

/**
 * How old an unsettled draft-creation claim must be before recovery looks the
 * draft up in Certifier. The advisory lock already proves no live process owns
 * the claim; this margin also covers a process whose database session dropped
 * while its Certifier call (bounded at 15 s) was still in flight.
 */
export const STALE_ISSUANCE_CLAIM_SECONDS = 15 * 60;

/** States whose draft-creation call may or may not have reached Certifier. */
const UNSETTLED_CREATION_STATES: ReadonlySet<string> = new Set(['creating', 'reconcile_required']);

/** Certifier statuses a settled creation may adopt; expired credentials are history, not this award. */
const ADOPTABLE_EXTERNAL_STATUSES: ReadonlySet<string> = new Set(['draft', 'issued']);

export class CredentialNotEarnedError extends Error {}
export class CredentialNameRequiredError extends Error {}
export class CertifierNotConfiguredError extends Error {}
export class CredentialRecoveryConflictError extends Error {}
/** Settling found several candidate Certifier credentials; only a human can pick one. */
export class CredentialReconciliationAmbiguousError extends CredentialRecoveryConflictError {}

interface AwardedCredentialRow {
  first_name: string | null;
  last_name: string | null;
  email: string;
  tier: number;
  certifier_group_id: string | null;
  certifier_credential_id: string | null;
  certifier_public_id: string | null;
  certifier_badge_url: string | null;
  certifier_issuance_key: string | null;
  certifier_issuance_state: 'not_started' | 'creating' | 'draft_created' | 'issuing' | 'issued' | 'complete' | 'reconcile_required';
  certifier_delivery_state: 'not_started' | 'sending' | 'sent' | 'unknown';
  issuance_claim_stale: boolean;
}

interface IssuanceTarget {
  userId: string;
  credentialId: string;
  now?: Date;
}

export interface EnsureCertifierCredentialResult {
  outcome: 'issued' | 'metadata_refreshed' | 'badge_refreshed' | 'already_complete' | 'badge_pending';
  credentialId: string;
  publicId: string | null;
  badgeUrl: string | null;
  emailDelivery: 'sent' | 'not_attempted' | 'unknown';
}

export interface RefreshCertifierBadgeResult {
  badgeUrl: string | null;
  refreshed: boolean;
}

export function credentialExpiryDate(tier: number, now: Date = new Date()): string | undefined {
  if (tier === 1) return undefined;
  const expiry = new Date(now);
  expiry.setUTCFullYear(expiry.getUTCFullYear() + 2);
  return expiry.toISOString().slice(0, 10);
}

async function loadAwardedCredential(
  client: Client,
  userId: string,
  credentialId: string,
): Promise<AwardedCredentialRow | null> {
  const result = await client.query<AwardedCredentialRow>(
    `SELECT u.first_name, u.last_name, u.email,
            cc.tier, cc.certifier_group_id,
            uc.certifier_credential_id, uc.certifier_public_id, uc.certifier_badge_url,
            uc.certifier_issuance_key, uc.certifier_issuance_state, uc.certifier_delivery_state,
            (uc.certifier_issuance_claimed_at IS NULL
              OR uc.certifier_issuance_claimed_at < NOW() - make_interval(secs => $3)) AS issuance_claim_stale
       FROM user_credentials uc
       JOIN users u ON u.workos_user_id = uc.workos_user_id
       JOIN certification_credentials cc ON cc.id = uc.credential_id
      WHERE uc.workos_user_id = $1 AND uc.credential_id = $2`,
    [userId, credentialId, STALE_ISSUANCE_CLAIM_SECONDS],
  );
  return result.rows[0] ?? null;
}

async function persistDraftId(
  client: Client,
  userId: string,
  credentialId: string,
  issuanceKey: string,
  credential: CertifierCredential,
): Promise<void> {
  const result = await client.query(
    `UPDATE user_credentials
        SET certifier_credential_id = $3,
            certifier_public_id = COALESCE($4, certifier_public_id),
            certifier_issuance_state = 'draft_created'
      WHERE workos_user_id = $1
        AND credential_id = $2
        AND certifier_credential_id IS NULL
        AND certifier_issuance_key = $5
        AND certifier_issuance_state = 'creating'
      RETURNING id`,
    [userId, credentialId, credential.id, credential.publicId || null, issuanceKey],
  );
  if (result.rowCount !== 1) {
    throw new CredentialRecoveryConflictError(
      'Credential award changed while the external draft was being created; reconcile in Certifier before retrying',
    );
  }
}

async function setIssuanceState(
  client: Client,
  userId: string,
  credentialId: string,
  externalCredentialId: string,
  state: AwardedCredentialRow['certifier_issuance_state'],
): Promise<void> {
  const result = await client.query(
    `UPDATE user_credentials
        SET certifier_issuance_state = $4
      WHERE workos_user_id = $1 AND credential_id = $2 AND certifier_credential_id = $3
      RETURNING id`,
    [userId, credentialId, externalCredentialId, state],
  );
  if (result.rowCount !== 1) {
    throw new CredentialRecoveryConflictError('Credential award changed during issuance');
  }
}

async function setDeliveryState(
  client: Client,
  userId: string,
  credentialId: string,
  externalCredentialId: string,
  state: AwardedCredentialRow['certifier_delivery_state'],
): Promise<void> {
  const result = await client.query(
    `UPDATE user_credentials
        SET certifier_delivery_state = $4
      WHERE workos_user_id = $1 AND credential_id = $2 AND certifier_credential_id = $3
      RETURNING id`,
    [userId, credentialId, externalCredentialId, state],
  );
  if (result.rowCount !== 1) {
    throw new CredentialRecoveryConflictError('Credential award changed during delivery');
  }
}

async function persistProviderState(
  client: Client,
  userId: string,
  credentialId: string,
  externalCredentialId: string,
  publicId: string | null,
  badgeUrl: string | null,
): Promise<void> {
  const result = await client.query(
    `UPDATE user_credentials
        SET certifier_public_id = COALESCE($4, certifier_public_id),
            certifier_badge_url = COALESCE($5, certifier_badge_url),
            certifier_issued_at = CASE
              WHEN $4::text IS NOT NULL THEN COALESCE(certifier_issued_at, NOW())
              ELSE certifier_issued_at
            END
      WHERE workos_user_id = $1
        AND credential_id = $2
        AND certifier_credential_id = $3
      RETURNING id`,
    [userId, credentialId, externalCredentialId, publicId, badgeUrl],
  );
  if (result.rowCount !== 1) {
    throw new CredentialRecoveryConflictError(
      'Credential award changed during external recovery; the local mapping was not overwritten',
    );
  }
}

/**
 * Claim the right to create this award's Certifier draft.
 *
 * A fresh award is claimed directly. An award latched in `creating` (process
 * died mid-call) or `reconcile_required` (the call failed ambiguously) is
 * settled first: Certifier is searched by recipient email, and a single
 * draft or issued credential in this group is adopted instead of creating a
 * second one. Runs under the caller's advisory lock.
 */
async function claimDraftCreation(
  client: Client,
  target: IssuanceTarget,
  awarded: AwardedCredentialRow,
): Promise<{ adopted: CertifierCredential | null; issuanceKey: string }> {
  if (awarded.certifier_issuance_state === 'not_started') {
    const issuanceKey = awarded.certifier_issuance_key || randomUUID();
    await updateCreationClaim(client, target, issuanceKey, ['not_started'], 'Credential issuance was claimed by another recovery');
    return { adopted: null, issuanceKey };
  }
  if (!UNSETTLED_CREATION_STATES.has(awarded.certifier_issuance_state) || !awarded.certifier_issuance_key) {
    throw new CredentialRecoveryConflictError(
      'A prior Certifier creation attempt requires manual reconciliation before retrying',
    );
  }
  if (!awarded.issuance_claim_stale) {
    throw new CredentialRecoveryConflictError(
      'A prior Certifier creation attempt is too recent to settle; retry after the stale window',
    );
  }

  const issuanceKey = awarded.certifier_issuance_key;
  const matches = await findAdoptableCredentials(awarded);
  if (matches.length > 1) {
    throw new CredentialReconciliationAmbiguousError(
      `Found ${matches.length} Certifier credentials for this learner and group; manual reconciliation required`,
    );
  }
  await updateCreationClaim(
    client,
    target,
    issuanceKey,
    [...UNSETTLED_CREATION_STATES],
    'Credential issuance was settled by another recovery',
  );
  const [adopted] = matches;
  if (!adopted) return { adopted: null, issuanceKey };

  await persistDraftId(client, target.userId, target.credentialId, issuanceKey, adopted);
  logger.info(
    { userId: target.userId, credentialId: target.credentialId, externalCredentialId: adopted.id, status: adopted.status },
    'Adopted existing Certifier credential while settling an unknown draft creation',
  );
  return { adopted, issuanceKey };
}

async function findAdoptableCredentials(awarded: AwardedCredentialRow): Promise<CertifierCredential[]> {
  const email = awarded.email.trim().toLowerCase();
  const candidates = await searchCredentialsByRecipientEmail(awarded.email);
  // Without a group on every result, "no match in this group" cannot be told
  // apart from "match hidden by a missing field"; creating again would risk a
  // duplicate, so stay latched.
  if (candidates.some((candidate) => typeof candidate.groupId !== 'string' || !candidate.groupId)) {
    throw new Error('Certifier credential search returned a credential without a group; refusing to settle');
  }
  return candidates.filter((candidate) =>
    candidate.groupId === awarded.certifier_group_id
    && candidate.recipient?.email?.trim().toLowerCase() === email
    && ADOPTABLE_EXTERNAL_STATUSES.has(candidate.status));
}

async function updateCreationClaim(
  client: Client,
  target: IssuanceTarget,
  issuanceKey: string,
  fromStates: string[],
  conflictMessage: string,
): Promise<void> {
  const claim = await client.query(
    `UPDATE user_credentials
        SET certifier_issuance_key = $3,
            certifier_issuance_state = 'creating',
            certifier_issuance_claimed_at = NOW()
      WHERE workos_user_id = $1
        AND credential_id = $2
        AND certifier_credential_id IS NULL
        AND certifier_issuance_state = ANY($4::text[])
        AND (certifier_issuance_key IS NULL OR certifier_issuance_key = $3)
      RETURNING id`,
    [target.userId, target.credentialId, issuanceKey, fromStates],
  );
  if (claim.rowCount !== 1) {
    throw new CredentialRecoveryConflictError(conflictMessage);
  }
}

interface DraftRequest {
  groupId: string;
  tier: number;
  recipient: CertifierRecipient;
}

async function createAndPersistDraft(
  client: Client,
  target: IssuanceTarget,
  request: DraftRequest,
  issuanceKey: string,
): Promise<CertifierCredential> {
  const expiryDate = credentialExpiryDate(request.tier, target.now);
  let draft: CertifierCredential;
  try {
    draft = await createCredentialDraft({
      groupId: request.groupId,
      recipient: request.recipient,
      ...(expiryDate && { expiryDate }),
    });
  } catch (error) {
    await client.query(
      `UPDATE user_credentials
          SET certifier_issuance_state = 'reconcile_required'
        WHERE workos_user_id = $1 AND credential_id = $2
          AND certifier_issuance_key = $3 AND certifier_issuance_state = 'creating'`,
      [target.userId, target.credentialId, issuanceKey],
    );
    throw error;
  }
  await persistDraftId(client, target.userId, target.credentialId, issuanceKey, draft);
  return draft;
}

/**
 * Ensure an earned credential has one issued Certifier credential and a badge.
 *
 * All issuance entry points use this helper. A session-level advisory lock
 * serializes the learner/credential pair across app processes. New credentials
 * are created as drafts and their IDs are conditionally persisted before they
 * are issued or emailed, eliminating the duplicate-active-credential window in
 * the former create/issue/send all-in-one flow.
 */
export async function ensureCertifierCredential(input: IssuanceTarget): Promise<EnsureCertifierCredentialResult> {
  if (!isCertifierConfigured()) {
    throw new CertifierNotConfiguredError('Certifier not configured');
  }

  // A dedicated connection keeps the session-scoped advisory lock from
  // consuming one of the application's pooled request connections while
  // Certifier calls are in flight.
  const client = await getDedicatedClient();
  const lockKey = `certifier:${input.userId}:${input.credentialId}`;
  let lockHeld = false;

  try {
    const lock = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
      [lockKey],
    );
    if (lock.rows[0]?.locked !== true) {
      throw new CredentialRecoveryConflictError('Credential recovery is already in progress');
    }
    lockHeld = true;

    const awarded = await loadAwardedCredential(client, input.userId, input.credentialId);
    if (!awarded) {
      throw new CredentialNotEarnedError('Learner has not earned this credential');
    }
    if (!awarded.certifier_group_id) {
      throw new CredentialRecoveryConflictError('Credential is not configured for Certifier issuance');
    }

    const wasComplete = Boolean(
      awarded.certifier_credential_id && awarded.certifier_public_id && awarded.certifier_badge_url,
    );
    const hadBadge = Boolean(awarded.certifier_badge_url);
    const hadPublicId = Boolean(awarded.certifier_public_id);
    let external: CertifierCredential;
    let issuedInThisCall = false;
    let deliveryState = awarded.certifier_delivery_state;
    let emailDelivery: EnsureCertifierCredentialResult['emailDelivery'] = deliveryState === 'sent'
      ? 'sent'
      : deliveryState === 'unknown' || deliveryState === 'sending'
        ? 'unknown'
        : 'not_attempted';

    if (!awarded.certifier_credential_id) {
      const resolved = await resolveUserNameWithFallbacks(
        client,
        input.userId,
        awarded.first_name,
        awarded.last_name,
      );
      if (!(resolved.firstName ?? '').trim()) {
        throw new CredentialNameRequiredError('Learner name is required before issuance');
      }
      const recipient = {
        name: buildRecipientName({
          first_name: resolved.firstName,
          last_name: resolved.lastName,
          email: awarded.email,
        }),
        email: awarded.email,
      };
      const settled = await claimDraftCreation(client, input, awarded);
      if (settled.adopted) {
        external = settled.adopted;
        if (external.status === 'issued' && deliveryState === 'not_started') {
          // An issued credential this attempt did not issue was emailed by
          // whichever flow issued it, or its delivery is unknowable; either way
          // an automatic send could duplicate the learner's email.
          await setDeliveryState(client, input.userId, input.credentialId, external.id, 'unknown');
          deliveryState = 'unknown';
          emailDelivery = 'unknown';
        }
      } else {
        external = await createAndPersistDraft(
          client,
          input,
          { groupId: awarded.certifier_group_id, tier: awarded.tier, recipient },
          settled.issuanceKey,
        );
      }
    } else {
      external = await getCredential(awarded.certifier_credential_id);
      if (external.groupId !== awarded.certifier_group_id) {
        throw new CredentialRecoveryConflictError(
          'Stored Certifier credential belongs to a different credential group',
        );
      }
      if (external.recipient?.email?.trim().toLowerCase() !== awarded.email.trim().toLowerCase()) {
        throw new CredentialRecoveryConflictError(
          'Stored Certifier credential belongs to a different recipient',
        );
      }
    }

    if (external.status === 'draft') {
      await setIssuanceState(client, input.userId, input.credentialId, external.id, 'issuing');
      external = await issueCredentialDraft(external.id);
      await setIssuanceState(client, input.userId, input.credentialId, external.id, 'issued');
      issuedInThisCall = true;
    } else if (external.status === 'issued') {
      await setIssuanceState(client, input.userId, input.credentialId, external.id, 'issued');
    } else {
      throw new CredentialRecoveryConflictError(
        `Certifier credential has unsupported recovery status: ${external.status}`,
      );
    }

    if (deliveryState === 'not_started') {
      await setDeliveryState(client, input.userId, input.credentialId, external.id, 'sending');
      try {
        external = await sendCredential(external.id);
        await setDeliveryState(client, input.userId, input.credentialId, external.id, 'sent');
        emailDelivery = 'sent';
      } catch (error) {
        const definitiveNonDelivery = isDefinitiveCertifierNonDelivery(error);
        await setDeliveryState(
          client,
          input.userId,
          input.credentialId,
          external.id,
          definitiveNonDelivery ? 'not_started' : 'unknown',
        );
        emailDelivery = definitiveNonDelivery ? 'not_attempted' : 'unknown';
        const context = {
          error,
          userId: input.userId,
          credentialId: input.credentialId,
          externalCredentialId: external.id,
        };
        if (definitiveNonDelivery) {
          logger.warn(context, 'Credential issued but email was not dispatched; retry remains available');
        } else {
          logger.error(context, 'Credential issued but email delivery outcome is unknown; automatic resend suppressed');
        }
      }
    } else if (deliveryState === 'sending') {
      await setDeliveryState(client, input.userId, input.credentialId, external.id, 'unknown');
      emailDelivery = 'unknown';
    }

    let badgeUrl = awarded.certifier_badge_url;
    if (!badgeUrl) {
      try {
        badgeUrl = await getCredentialBadgeUrl(external.id);
      } catch (error) {
        logger.warn(
          { error, userId: input.userId, credentialId: input.credentialId, externalCredentialId: external.id },
          'Credential issued but badge lookup failed',
        );
      }
    }

    const publicId = external.publicId || awarded.certifier_public_id;
    await persistProviderState(
      client,
      input.userId,
      input.credentialId,
      external.id,
      publicId || null,
      badgeUrl || null,
    );
    await setIssuanceState(
      client,
      input.userId,
      input.credentialId,
      external.id,
      badgeUrl ? 'complete' : 'issued',
    );

    const outcome: EnsureCertifierCredentialResult['outcome'] = issuedInThisCall
      ? 'issued'
      : wasComplete
        ? 'already_complete'
        : !hadPublicId && publicId
          ? 'metadata_refreshed'
          : !hadBadge && badgeUrl
            ? 'badge_refreshed'
            : 'badge_pending';

    return {
      outcome,
      credentialId: external.id,
      publicId: publicId || null,
      badgeUrl: badgeUrl || null,
      emailDelivery,
    };
  } finally {
    if (lockHeld) {
      try {
        const unlock = await client.query<{ unlocked: boolean }>(
          'SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked',
          [lockKey],
        );
        if (unlock.rows[0]?.unlocked !== true) {
          logger.error({ lockKey }, 'Credential issuance advisory unlock returned false; closing dedicated client');
        }
      } catch (error) {
        logger.error({ error, lockKey }, 'Failed to release credential issuance advisory lock');
      }
    }
    await client.end().catch((error) => {
      logger.error({ error, lockKey }, 'Failed to close credential issuance database connection');
    });
  }
}

/**
 * Re-read the badge image URL for an issued credential after the stored one
 * stopped loading (expired preview link, changed design). Read-only on the
 * Certifier side, so it needs no advisory lock; the conditional update only
 * lands while the award still maps to the same external credential.
 */
export async function refreshCertifierBadgeUrl(target: {
  userId: string;
  credentialId: string;
}): Promise<RefreshCertifierBadgeResult> {
  if (!isCertifierConfigured()) {
    throw new CertifierNotConfiguredError('Certifier not configured');
  }
  const stored = await query<{ certifier_credential_id: string | null; certifier_badge_url: string | null }>(
    `SELECT certifier_credential_id, certifier_badge_url
       FROM user_credentials
      WHERE workos_user_id = $1 AND credential_id = $2`,
    [target.userId, target.credentialId],
  );
  const row = stored.rows[0];
  if (!row) throw new CredentialNotEarnedError('Learner has not earned this credential');
  if (!row.certifier_credential_id) {
    throw new CredentialRecoveryConflictError('Credential has not been issued in Certifier yet');
  }

  const freshUrl = await getCredentialBadgeUrl(row.certifier_credential_id);
  const refreshed = Boolean(freshUrl) && freshUrl !== row.certifier_badge_url;
  logger.warn(
    { userId: target.userId, credentialId: target.credentialId, refreshed, hasBadge: Boolean(freshUrl) },
    'Stored Certifier badge image failed to load on the dashboard',
  );
  if (!refreshed) return { badgeUrl: row.certifier_badge_url, refreshed: false };

  await query(
    `UPDATE user_credentials
        SET certifier_badge_url = $4
      WHERE workos_user_id = $1 AND credential_id = $2 AND certifier_credential_id = $3`,
    [target.userId, target.credentialId, row.certifier_credential_id, freshUrl],
  );
  return { badgeUrl: freshUrl, refreshed: true };
}
