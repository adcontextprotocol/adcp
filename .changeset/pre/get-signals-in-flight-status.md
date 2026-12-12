---
"adcontextprotocol": patch
---

`get_signals` response schema no longer refuses in-flight responses (sibling of #9353).

`signals/get-signals-response.json` required `signals` and `cache_scope` for every status except `failed` (and the wholesale `unchanged` arm), including in-flight statuses that have no signal result yet. That "standard response" arm now applies only when `status` is `completed` (or absent). `submitted`, `working`, `input-required`, `auth-required`, `canceled` and `unknown` get no body requirements from this document; their status-specific schemas govern them. `get_signals` defines no `rejected` body, so `rejected` gets none either.

So `{"status": "submitted", "task_id": "..."}` or `{"status": "working", "percentage": 40}` now validates against the response schema `manifest.json` names for `get_signals`, as well as against its per-status envelope.

This change only loosens validation. Nothing that validated before is refused now: a `completed` response still needs `signals` and `cache_scope`, and the `failed` and wholesale `unchanged` arms are unchanged.
