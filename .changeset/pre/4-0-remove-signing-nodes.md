---
"adcontextprotocol": major
---

4.0 removes the legacy webhook authentication and signing surface that 3.x deprecated (#9463):

- The `authentication` block (Bearer or HMAC-SHA256) on every webhook registration: `push_notification_config`, `accounts[].notification_configs[]`, agent-level `notification_configs[]`, `reporting_webhook` and `create_media_buy.artifact_webhook`, with its exclusion against `signing_profile` and the request-side rule that required `credentials` with it (#8662). The scheme-only selector on the agent-level read-back (`core/agent-notification-config-state.json`) goes too.
- `enums/auth-scheme.json` (#8662).
- `webhook_signing.legacy_hmac_fallback`, including from the `webhook_signing` fields required when an agent advertises reporting or relationship webhooks (#8662, #4205).
- Condition (b) of `request_signature_required` and request-signing conformance vector `negative/027` with its `profile-3.2` mirror (#8662). 3.x bundles keep the vector.
- The `signed-requests` specialism value (#3078). Advertise `request_signing.supported: true`; the universal `signed_requests` storyboard grades it.

The training agent keeps accepting `authentication` and advertising `legacy_hmac_fallback: true` to 3.x callers, and tells 4.x callers `legacy_hmac_fallback: false`.
