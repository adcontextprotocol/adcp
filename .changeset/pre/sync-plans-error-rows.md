---
"adcontextprotocol": minor
---

`sync_plans`: a result row with `status: "error"` now carries `errors[]` saying why the plan's sync failed, and no longer has to carry `version`. Before this change an error row had no way to report the cause, and it still required a `version` that a plan whose first sync failed does not have. `version` stays required on `active` rows. An error row for a plan that already existed may carry its unchanged version.
