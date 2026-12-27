---
"adcontextprotocol": minor
---

`get_adcp_capabilities` request: the `protocols` filter now accepts `brand` and `measurement`, the two `supported_protocols` values it was missing, so a buyer can ask for just those protocols' capabilities. The reference page already listed `brand`.

`sync_agent_notification_configs` reference: the entry table now documents the schema as it is. `event_types` accepts caller-anchored types and, with `all_authorized_accounts: true`, account-anchored types, not only `capabilities.changed`. The page now covers `all_authorized_accounts`, `include_future_event_types`, `signing_profile` and `ext`, and notes that `authentication` is removed in 4.0.
