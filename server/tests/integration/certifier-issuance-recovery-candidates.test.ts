/**
 * The certification-recovery job feeds these rows to the Certifier issuance
 * path every 6 hours, so the selection must include every resumable state
 * and exclude rows the job can only fail on.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, initializeDatabase, query } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { getCertifierIssuanceRecoveryCandidates } from '../../src/db/certification-db.js';

const STALE_SECONDS = 900;
const BATCH_LIMIT = 100;
const USER_PREFIX = 'test-issuance-recovery-';
const GROUPED_CREDENTIAL = 'test_recovery_grouped';
const UNGROUPED_CREDENTIAL = 'test_recovery_ungrouped';

interface AwardFixture {
  user: string;
  credential: string;
  state: string;
  externalId?: string | null;
  badgeUrl?: string | null;
  claimedMinutesAgo?: number | null;
}

const FIXTURES: AwardFixture[] = [
  { user: 'stale-reconcile', credential: GROUPED_CREDENTIAL, state: 'reconcile_required', claimedMinutesAgo: 60 },
  { user: 'stale-creating-legacy', credential: GROUPED_CREDENTIAL, state: 'creating', claimedMinutesAgo: null },
  { user: 'fresh-creating', credential: GROUPED_CREDENTIAL, state: 'creating', claimedMinutesAgo: 1 },
  { user: 'stale-draft', credential: GROUPED_CREDENTIAL, state: 'draft_created', externalId: 'cert_draft', claimedMinutesAgo: 60 },
  { user: 'draft-without-id', credential: GROUPED_CREDENTIAL, state: 'draft_created', claimedMinutesAgo: 60 },
  { user: 'issued-no-badge', credential: GROUPED_CREDENTIAL, state: 'issued', externalId: 'cert_issued' },
  { user: 'issued-without-id', credential: GROUPED_CREDENTIAL, state: 'issued' },
  { user: 'complete', credential: GROUPED_CREDENTIAL, state: 'complete', externalId: 'cert_done', badgeUrl: 'https://cdn.example.test/b.png' },
  { user: 'never-claimed', credential: GROUPED_CREDENTIAL, state: 'not_started' },
  { user: 'ungrouped-reconcile', credential: UNGROUPED_CREDENTIAL, state: 'reconcile_required', claimedMinutesAgo: 60 },
];

async function cleanup(): Promise<void> {
  await query('DELETE FROM user_credentials WHERE workos_user_id LIKE $1', [`${USER_PREFIX}%`]);
  await query('DELETE FROM users WHERE workos_user_id LIKE $1', [`${USER_PREFIX}%`]);
  await query('DELETE FROM certification_credentials WHERE id = ANY($1::text[])', [[GROUPED_CREDENTIAL, UNGROUPED_CREDENTIAL]]);
}

async function insertAward(fixture: AwardFixture): Promise<void> {
  const userId = `${USER_PREFIX}${fixture.user}`;
  await query('INSERT INTO users (workos_user_id, email) VALUES ($1, $2)', [userId, `${fixture.user}@test.example`]);
  await query(
    `INSERT INTO user_credentials (
       workos_user_id, credential_id, certifier_issuance_state, certifier_credential_id,
       certifier_badge_url, certifier_issuance_claimed_at
     ) VALUES ($1, $2, $3, $4, $5,
       CASE WHEN $6::int IS NULL THEN NULL ELSE NOW() - make_interval(mins => $6::int) END)`,
    [
      userId,
      fixture.credential,
      fixture.state,
      fixture.externalId ?? null,
      fixture.badgeUrl ?? null,
      fixture.claimedMinutesAgo ?? null,
    ],
  );
}

describe('getCertifierIssuanceRecoveryCandidates', () => {
  beforeAll(async () => {
    initializeDatabase({
      connectionString: process.env.DATABASE_URL || 'postgresql://adcp:localdev@localhost:51734/adcp_registry',
    });
    await runMigrations();
    await cleanup();
    await query(
      `INSERT INTO certification_credentials (id, tier, name, certifier_group_id)
       VALUES ($1, 1, 'Recovery test grouped', 'group_recovery_test'),
              ($2, 1, 'Recovery test ungrouped', NULL)`,
      [GROUPED_CREDENTIAL, UNGROUPED_CREDENTIAL],
    );
    for (const fixture of FIXTURES) await insertAward(fixture);
  });

  afterAll(async () => {
    await cleanup();
    await closeDatabase();
  });

  it('returns stale unsettled claims and resumable rows, and skips rows the job cannot repair', async () => {
    const candidates = await getCertifierIssuanceRecoveryCandidates(STALE_SECONDS, BATCH_LIMIT);
    const selected = candidates
      .map((candidate) => candidate.workos_user_id)
      .filter((userId) => userId.startsWith(USER_PREFIX))
      .map((userId) => userId.slice(USER_PREFIX.length))
      .sort();

    expect(selected).toEqual([
      'issued-no-badge',
      'stale-creating-legacy',
      'stale-draft',
      'stale-reconcile',
    ]);
  });
});
