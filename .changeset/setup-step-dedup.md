---
"adcontextprotocol": patch
---

Define the pending-next-step object once, as `core/setup-step.json`, and reference it from `core/account.json` `setup`, the `sync_accounts` response account rows, and `core/principal-relationship.json` `setup`. The three copies had drifted: only some stated that `url` and `message` are untrusted display data a client never fetches or executes, which is now stated once. `core/reporting-delivery-config-state.json`'s `setup` stays inline — it's closed (`additionalProperties: false`) and stricter, so composing it would mean re-listing every property. Non-breaking: description and `$ref` refactor, validates identically. Closes #8292.
