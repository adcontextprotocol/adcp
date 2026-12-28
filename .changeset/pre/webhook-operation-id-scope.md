---
"adcontextprotocol": patch
---

Webhook `operation_id` scope: the webhooks guide now says what `push-notification-config.json` already requires. Buyers MUST send `operation_id` in every `push_notification_config`, and sellers MUST reject a task that omits it. The guide had said sellers MAY reject. `acquire_rights` `revocation_webhook` is outside that rule: revocation notifications identify the grant by `rights_id` and carry no `operation_id`. The `revocation_webhook` description in `acquire-rights-request.json` now says so, so a seller reading the schema no longer rejects a valid registration.
