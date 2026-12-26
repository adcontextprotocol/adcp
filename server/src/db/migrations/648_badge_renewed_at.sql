-- When each AAO Verified badge was last renewed by a passing run that could
-- award it. Badge rows had no time-based expiry: only the signed token lapsed
-- 30 days after its last renewal, so a badge that no run renewed (every later
-- run withheld for missing credentials, timed out, or graded another AdCP
-- line) stayed active indefinitely. The compliance heartbeat now degrades a
-- badge once renewed_at is 30 days old, and revokes it after the existing
-- 48-hour degraded grace.
--
-- Writers: ComplianceDatabase.upsertBadge (issue, renew, restore) and the
-- passing issue/regrade projections of selectGradingProfile. Degrade, revoke
-- and every other write leave it alone.
ALTER TABLE agent_verification_badges
  ADD COLUMN IF NOT EXISTS renewed_at TIMESTAMPTZ;

-- Backfill from updated_at: on an active badge every write before this
-- migration that left it active was a renewal (upsertBadge or a grading
-- projection), so updated_at is the best record of its last renewal.
--
-- One-time grace: an active badge already past the 30-day line is measured
-- from this migration instead, so the first sweep after deploy does not
-- degrade about a third of active badges at once (14 of 42 in production when
-- this shipped). Degraded badges keep their real age: they are already in
-- their grace period, and the existing 48-hour rule applies to them as before.
UPDATE agent_verification_badges
SET renewed_at = CASE
  WHEN status = 'active' AND updated_at < NOW() - INTERVAL '30 days' THEN NOW()
  ELSE updated_at
END
WHERE renewed_at IS NULL;

ALTER TABLE agent_verification_badges
  ALTER COLUMN renewed_at SET DEFAULT NOW(),
  ALTER COLUMN renewed_at SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agent_verification_badges_renewal
  ON agent_verification_badges (renewed_at)
  WHERE status IN ('active', 'degraded');
