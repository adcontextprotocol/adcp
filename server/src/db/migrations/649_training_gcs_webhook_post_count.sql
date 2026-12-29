-- @adcp/sdk 18.0.0-beta.8 migration delta over the SQL in migration 620. The
-- SDK now counts the POSTs of a durable webhook delivery, to cap its retries,
-- and its startup probe reads the new column: without it the GCS reporting
-- runtime can't initialize and the server exits at boot. The statement is
-- verbatim from getWebhookDeliveryRecoveryMigration(), and idempotent. The
-- constant default doesn't rewrite the table, and an older server ignores the
-- column, so both releases can run during a deployment.
DO $schema_precondition$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'training_reporting_gcs') THEN
    RAISE EXCEPTION 'Provision training_reporting_gcs for the application role before migration 649';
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
  IF to_regclass('adcp_webhook_outbox') IS NULL THEN
    RAISE EXCEPTION 'Apply training GCS reporting migration 620 before migration 649';
  END IF;
END;
$table_precondition$;

ALTER TABLE "adcp_webhook_outbox"
  ADD COLUMN IF NOT EXISTS post_count INTEGER NOT NULL DEFAULT 0;
