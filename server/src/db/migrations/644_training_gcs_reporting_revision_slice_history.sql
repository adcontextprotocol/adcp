-- reporting-storage 0.4.x (with @adcp/sdk 18.0.0-beta.0) migration delta over
-- the SQL in migrations 620, 621, 624, 630, 637 and 638. reporting-storage 0.4.0
-- skips reporting.ledger_changed for an empty first snapshot revision, and
-- decides "first" from durable logical-slice commit history: commitRevision
-- now reads and writes adcp_reporting_revision_slice_history in the same
-- transaction as the revision, so the GCS reporting runtime needs the table.
-- The backfill seeds each slice's count from the revisions and obligation
-- tombstones already retained, so a slice that published before this
-- migration is not treated as new. The statements are verbatim from
-- REPORTING_REVISION_SLICE_HISTORY_MIGRATION (the same table is also in
-- REPORTING_LEDGER_MIGRATION) and idempotent in the same schema: a replay
-- creates nothing and never lowers a recorded count.
DO $schema_precondition$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'training_reporting_gcs') THEN
    RAISE EXCEPTION 'Provision training_reporting_gcs for the application role before migration 644';
  END IF;
  IF NOT has_schema_privilege(current_user, 'training_reporting_gcs', 'USAGE')
    OR NOT has_schema_privilege(current_user, 'training_reporting_gcs', 'CREATE') THEN
    RAISE EXCEPTION 'Application role requires USAGE and CREATE on training_reporting_gcs';
  END IF;
END;
$schema_precondition$;
SET LOCAL search_path = training_reporting_gcs, pg_catalog;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $table_precondition$
BEGIN
  IF to_regclass('adcp_reporting_revisions') IS NULL
    OR to_regclass('adcp_reporting_obligations') IS NULL
    OR to_regclass('adcp_reporting_configurations') IS NULL THEN
    RAISE EXCEPTION 'Apply training GCS reporting migration 620 before migration 644';
  END IF;
  IF to_regclass('adcp_reporting_obligation_tombstones') IS NULL THEN
    RAISE EXCEPTION 'Apply training GCS reporting migration 621 before migration 644';
  END IF;
END;
$table_precondition$;

CREATE TABLE IF NOT EXISTS adcp_reporting_revision_slice_history (
  slice_key TEXT PRIMARY KEY CHECK (slice_key ~ '^[a-f0-9]{64}$'),
  slice_identity JSONB NOT NULL,
  revision_count BIGINT NOT NULL CHECK (revision_count > 0)
);


WITH slice_commits AS (
  SELECT jsonb_build_object(
           'account_id', obligation.account_id,
           'report_definition_id', obligation.data->>'report_definition_id',
           'reporting_profile', obligation.data#>>'{contract,reportingProfile}',
           'media_buy_ids', to_jsonb(media_buy_ids.value),
           'period', jsonb_build_object(
             'start', to_char(obligation.period_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'end', to_char(obligation.period_end AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'source_timezone', obligation.data#>>'{period,sourceTimezone}'
           )
         ) AS slice_identity,
         count(*)::bigint AS revision_count
    FROM adcp_reporting_revisions revision
    JOIN adcp_reporting_obligations obligation ON obligation.obligation_id = revision.obligation_id
    CROSS JOIN LATERAL (
      SELECT COALESCE(array_agg(member.value ORDER BY member.value COLLATE "C"), ARRAY[]::text[]) AS value
        FROM jsonb_array_elements_text(obligation.data->'mediaBuyIds') member(value)
    ) media_buy_ids
   WHERE obligation.data->>'report_definition_id' IS NOT NULL
     AND obligation.data#>>'{contract,reportingProfile}' IS NOT NULL
     AND obligation.data#>>'{period,sourceTimezone}' IS NOT NULL
   GROUP BY obligation.account_id, obligation.data->>'report_definition_id',
            obligation.data#>>'{contract,reportingProfile}', media_buy_ids.value,
            obligation.period_start, obligation.period_end, obligation.data#>>'{period,sourceTimezone}'
  UNION ALL
  SELECT jsonb_build_object(
           'account_id', tombstone.account_id,
           'report_definition_id', configuration.data->>'report_definition_id',
           'reporting_profile', configuration.data#>>'{contract,reportingProfile}',
           'media_buy_ids', CASE
             WHEN cardinality(media_buy_ids.value) = 0 THEN 'null'::jsonb
             ELSE to_jsonb(media_buy_ids.value)
           END,
           'period', jsonb_build_object(
             'start', to_char(tombstone.period_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'end', to_char(tombstone.period_end AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'source_timezone', configuration.data->>'sourceTimezone'
           )
         ) AS slice_identity,
         tombstone.revision_count::bigint
    FROM adcp_reporting_obligation_tombstones tombstone
    JOIN adcp_reporting_configurations configuration
      ON configuration.configuration_id = tombstone.configuration_id
    CROSS JOIN LATERAL (
      SELECT COALESCE(array_agg(member.value ORDER BY member.value COLLATE "C"), ARRAY[]::text[]) AS value
        FROM jsonb_array_elements_text(configuration.data->'mediaBuyIds') member(value)
    ) media_buy_ids
   WHERE tombstone.revision_count > 0
     AND configuration.data->>'report_definition_id' IS NOT NULL
     AND configuration.data#>>'{contract,reportingProfile}' IS NOT NULL
     AND configuration.data->>'sourceTimezone' IS NOT NULL
), retained_history AS (
  SELECT slice_identity, sum(revision_count)::bigint AS revision_count
    FROM slice_commits
   GROUP BY slice_identity
)
INSERT INTO adcp_reporting_revision_slice_history (slice_key, slice_identity, revision_count)
SELECT md5(slice_identity::text) || md5('adcp.reporting.slice:' || slice_identity::text),
       slice_identity, revision_count
  FROM retained_history
ON CONFLICT (slice_key) DO UPDATE
  SET revision_count = GREATEST(
    adcp_reporting_revision_slice_history.revision_count,
    EXCLUDED.revision_count
  )
WHERE adcp_reporting_revision_slice_history.slice_identity = EXCLUDED.slice_identity;
