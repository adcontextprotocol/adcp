-- Record when a Certifier draft creation was last claimed so the recovery
-- job can tell a crashed or timed-out attempt from one still in flight.
-- Rows latched before this column existed keep a NULL claim time, which
-- recovery treats as stale; the advisory lock still guards any live attempt.

ALTER TABLE user_credentials
  ADD COLUMN IF NOT EXISTS certifier_issuance_claimed_at TIMESTAMPTZ;

COMMENT ON COLUMN user_credentials.certifier_issuance_claimed_at IS
  'When the current Certifier issuance attempt was claimed; recovery only settles attempts older than its stale window.';
