---
"adcontextprotocol": patch
---

Registry feed schema (`core/registry-event.json`): the authorization payload's `evidence` enum now includes `adagents_authoritative`. The registry has recorded this value since migration 488, for authorizations fanned out from a managing entity's adagents.json without the publisher's own confirmation. Feed events for those rows were already sent with it, but failed the schema. The description notes that it is lower trust than `adagents_json`, and that consumers SHOULD filter by evidence when they need bilateral verification.
