-- Migration 599 first shipped expecting authorization fingerprints of the form
-- "credential:number". It was applied, its file was removed, and it later
-- returned expecting "credential:epoch:number". The migrator records versions,
-- so a database that applied the first form keeps its constraint and rejects
-- every refresh request from a credential that has an authorization epoch.
-- Databases that applied the second form end up with the same constraint.

LOCK TABLE agent_compliance_refresh_requests IN ACCESS EXCLUSIVE MODE;

-- An active request with the old form can never be authorized. Close it while
-- the old constraint still accepts the updated row.
UPDATE agent_compliance_refresh_requests
   SET status = 'failed', completed_at = NOW(), updated_at = NOW(),
       lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
       last_error_code = 'authorization_revoked',
       last_error = 'Authorization changed before the refresh started'
 WHERE status IN ('queued', 'running')
   AND authorization_fingerprint NOT IN ('', '__unproven__')
   AND authorization_fingerprint NOT LIKE '%:epoch:%';

ALTER TABLE agent_compliance_refresh_requests
  DROP CONSTRAINT IF EXISTS agent_compliance_refresh_authenticated_credential;

-- NOT VALID: finished requests in the old form remain until retention removes
-- them. New and updated rows are checked.
ALTER TABLE agent_compliance_refresh_requests
  ADD CONSTRAINT agent_compliance_refresh_authenticated_credential CHECK (
    (
      requested_by_auth_workos_user_id = '__unproven__'
      AND authorization_fingerprint = '__unproven__'
      AND status IN ('succeeded', 'failed')
    ) OR (
      requester_type = 'user'
      AND requested_by_auth_workos_user_id <> '__unproven__'
      AND requested_by_auth_workos_user_id = requested_by_user_id
      AND char_length(requested_by_auth_workos_user_id) > 0
      AND requested_by_auth_workos_user_id = btrim(requested_by_auth_workos_user_id)
      AND (
        authorization_fingerprint = ''
        OR (
          left(authorization_fingerprint, char_length(requested_by_auth_workos_user_id) + 7)
            = requested_by_auth_workos_user_id || ':epoch:'
          AND substring(authorization_fingerprint FROM char_length(requested_by_auth_workos_user_id) + 8)
            ~ '^[1-9][0-9]{0,18}$'
          AND (
            char_length(substring(authorization_fingerprint FROM char_length(requested_by_auth_workos_user_id) + 8)) < 19
            OR substring(authorization_fingerprint FROM char_length(requested_by_auth_workos_user_id) + 8) COLLATE "C"
              <= '9223372036854775807' COLLATE "C"
          )
        )
      )
    )
  ) NOT VALID;
