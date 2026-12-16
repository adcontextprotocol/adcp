---
"adcontextprotocol": patch
---

`get_signals`: the `incomplete[]` descriptions no longer refer to a caller `time_budget`. The wording was copied from `get_products` when `incomplete[]` was added to `get_signals`, but `get_signals` has no `time_budget` request field. `incomplete[]` now describes the agent's own time or resource limits, and `estimated_wait` tells the caller whether, and when, to repeat the request. Description-only: no field, type or requirement changes.
