-- Clear a publisher's cached adagents.json after two consecutive
-- re-validation sweep checks find the file gone (HTTP 404 or 410).
--
-- 1. publishers.adagents_missing_checks: consecutive sweep checks that found
--    the publisher's own /.well-known/adagents.json missing. A sweep 404/410
--    adds one; caching a valid manifest by any path, or any other HTTP
--    status below 500 from the publisher's origin (other than a 200 that
--    carried an invalid file), resets it to 0. Timeouts, network errors, 5xx
--    and invalid files leave it alone. At 2 the sweep clears the cached
--    manifest and the authorizations derived from it. A manifest cached
--    through ads.txt MANAGERDOMAIN only counts when the publisher's own
--    file answers 410, or its ads.txt was read and no longer names a
--    manager: a 404 on the manager's file is not the publisher's file
--    missing.
-- 2. Per-request attribution, so the removals a missing-file clear makes are
--    counted apart from the ordinary reconcile counts (migration 645).

ALTER TABLE publishers
  ADD COLUMN IF NOT EXISTS adagents_missing_checks INTEGER NOT NULL DEFAULT 0
    CHECK (adagents_missing_checks >= 0);

ALTER TABLE publisher_crawl_requests
  ADD COLUMN IF NOT EXISTS adagents_missing_strike SMALLINT
    CHECK (adagents_missing_strike IS NULL OR adagents_missing_strike >= 1),
  ADD COLUMN IF NOT EXISTS cache_cleared_missing BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS cleared_catalog_authorizations_retired INTEGER
    CHECK (cleared_catalog_authorizations_retired IS NULL OR cleared_catalog_authorizations_retired >= 0),
  ADD COLUMN IF NOT EXISTS cleared_legacy_authorizations_removed INTEGER
    CHECK (cleared_legacy_authorizations_removed IS NULL OR cleared_legacy_authorizations_removed >= 0);

COMMENT ON COLUMN publishers.adagents_missing_checks IS
  'Consecutive revalidation_sweep checks that found the publisher''s own adagents.json missing (HTTP 404/410). Reset to 0 by a valid fetch from any path, or by an origin status below 500 other than 200, 404 and 410; at 2 the sweep clears the cached manifest.';
COMMENT ON COLUMN publisher_crawl_requests.adagents_missing_strike IS
  'The publisher''s consecutive-missing count this sweep check reached. NULL when the check did not count a missing adagents.json.';
COMMENT ON COLUMN publisher_crawl_requests.cache_cleared_missing IS
  'TRUE when this sweep check reached the threshold and cleared the publisher''s cached adagents.json and the authorizations derived from it.';
COMMENT ON COLUMN publisher_crawl_requests.cleared_catalog_authorizations_retired IS
  'catalog_agent_authorizations rows the missing-file clear soft-deleted. NULL unless cache_cleared_missing. Not included in catalog_authorizations_retired.';
COMMENT ON COLUMN publisher_crawl_requests.cleared_legacy_authorizations_removed IS
  'agent_publisher_authorizations adagents_json rows the missing-file clear deleted. NULL unless cache_cleared_missing. Not included in legacy_authorizations_removed.';
