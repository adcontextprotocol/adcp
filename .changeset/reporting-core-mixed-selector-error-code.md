---
"adcontextprotocol": patch
---

Let the `reporting_core` storyboard step `exact_nonempty_reject_mixed_selector` accept `INVALID_REQUEST` as well as `VALIDATION_ERROR`. The step sends `get_media_buy_delivery` with `reporting_revision_id` plus a delivery filter, which the request schema rejects, and the `get_media_buy_delivery` error table gives `INVALID_REQUEST` for a request that violates its schema. A seller that validates requests against the schema (the `@adcp/sdk` default outside production) was failing the step for answering the spec code.
