-- Scheduled publisher re-validation sweep.
--
-- The hourly crawl only re-checks publisher domains that a crawled agent or
-- a member profile still claims, so an unclaimed publisher's cached
-- adagents.json is never re-validated. The sweep enqueues the stalest
-- publishers into publisher_crawl_requests with source 'revalidation_sweep',
-- so the existing queue worker handles leases, retries and concurrency.
--
-- 1. A 'system' requester type. Sweep rows are not a user or an admin
--    request, and must not count against their admission limits.
-- 2. Per-request reconcile counts, so authorizations the reconcile removes
--    can be attributed to the request (and its source) that removed them.
-- 3. An index for the sweep's hourly budget and backoff look-ups.

ALTER TABLE publisher_crawl_requests
  DROP CONSTRAINT IF EXISTS publisher_crawl_requests_requester_type_check,
  ADD CONSTRAINT publisher_crawl_requests_requester_type_check
    CHECK (requester_type IN ('user', 'static_admin', 'system'));

ALTER TABLE publisher_crawl_requests
  DROP CONSTRAINT IF EXISTS publisher_crawl_requester_identity,
  ADD CONSTRAINT publisher_crawl_requester_identity CHECK (
    (requester_type = 'user' AND requested_by_user_id IS NOT NULL)
    OR (requester_type IN ('static_admin', 'system') AND requested_by_user_id IS NULL)
  );

ALTER TABLE publisher_crawl_requests
  ADD COLUMN IF NOT EXISTS catalog_authorizations_retired INTEGER
    CHECK (catalog_authorizations_retired IS NULL OR catalog_authorizations_retired >= 0),
  ADD COLUMN IF NOT EXISTS legacy_authorizations_removed INTEGER
    CHECK (legacy_authorizations_removed IS NULL OR legacy_authorizations_removed >= 0);

CREATE INDEX IF NOT EXISTS idx_publisher_crawl_requests_source_created
  ON publisher_crawl_requests (source, created_at DESC);

COMMENT ON COLUMN publisher_crawl_requests.catalog_authorizations_retired IS
  'catalog_agent_authorizations rows the successful crawl soft-deleted because the publisher''s manifest no longer lists the agent. NULL when the request did not complete with a cached manifest.';
COMMENT ON COLUMN publisher_crawl_requests.legacy_authorizations_removed IS
  'agent_publisher_authorizations adagents_json rows the successful crawl deleted because the publisher''s manifest no longer lists the agent. NULL when the request did not complete with a cached manifest.';
