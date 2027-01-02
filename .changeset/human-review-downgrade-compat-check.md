---
"adcontextprotocol": patch
---

Register `human_review_downgrade_override_required_in_4_0` in the 4.0 compatibility registry and on the 4.0 compatibility page: a governance agent that accepts a `sync_plans` lowering a stored plan out of human review without a `human_override` is told the 4.0 fix (reject with `VALIDATION_ERROR`, plan unchanged; buyers send `human_override` with `reason` and `approver`). The check is not observable in 3.x — no 3.x storyboard step syncs a regulated plan and then lowers it. Refs #9579.
