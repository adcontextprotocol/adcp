---
"adcontextprotocol": patch
---

Register `human_review_downgrade_override_required_in_4_0` in the 4.0 compatibility registry and on the 4.0 compatibility page: a governance agent that accepts a `sync_plans` lowering a stored plan out of human review without a `human_override` is told the 4.0 fix (reject with `VALIDATION_ERROR`, plan unchanged; buyers send `human_override` with `reason` and `approver`). The check is not observable in 3.x — no 3.x storyboard step syncs a regulated plan and then lowers it. The archived #9074 changeset under `.changeset/pre/` no longer says the `human_override` declaration documents existing behaviour: the field is new on the wire, and the rule is wider than the Annex III sentence it replaces. Refs #9579.
