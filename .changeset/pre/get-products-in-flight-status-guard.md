---
"adcontextprotocol": patch
---

`get_products` response schema no longer refuses in-flight responses (#9353).

`media-buy/get-products-response.json` refused two kinds of valid payload:

- It forbade `reason` and `suggestions` on every status except `rejected`. That also caught `input-required`, whose own envelope (`media-buy/get-products-async-response-input-required.json`) declares both fields, and `canceled`, `auth-required`, `unknown` and the other in-flight statuses. The guard now applies only to `completed` and `failed`, the bodies this document defines.
- Its "standard response" arm required `products` and `cache_scope` for every status except `unchanged`, `rejected` and `failed`, including in-flight statuses that have no product result yet. That arm now applies only when `status` is `completed` (or absent). `submitted`, `working`, `input-required`, `auth-required`, `canceled` and `unknown` get no body requirements from this document; their status-specific schemas govern them.

So a paused search such as `{"status": "input-required", "reason": "BUDGET_REQUIRED", "suggestions": [...], "partial_results": []}`, or `{"status": "canceled", "reason": "..."}`, now validates against the response schema `manifest.json` names for `get_products`.

This change only loosens validation. Nothing that validated before is refused now: a `completed` response still needs `products` and `cache_scope` and still may not carry `reason` or `suggestions`, and the `failed`, `rejected` and wholesale `unchanged` arms are unchanged.
