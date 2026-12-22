-- Record when a Certifier draft creation was last claimed so the recovery
-- job can tell a crashed or timed-out attempt from one still in flight.

ALTER TABLE user_credentials
  ADD COLUMN IF NOT EXISTS certifier_issuance_claimed_at TIMESTAMPTZ;

-- Rows already latched have no claim time. Start their clock at deploy so the
-- recovery job settles them after one stale window instead of never.
UPDATE user_credentials
SET certifier_issuance_claimed_at = NOW()
WHERE certifier_issuance_claimed_at IS NULL
  AND certifier_issuance_state IN ('creating', 'reconcile_required', 'draft_created', 'issuing');

COMMENT ON COLUMN user_credentials.certifier_issuance_claimed_at IS
  'When the current Certifier issuance attempt was claimed; recovery only settles attempts older than its stale window.';
