---
"adcontextprotocol": patch
---

Say how a `postponed` installment reads when its new date is not known yet: `scheduled_at` is omitted on both `core/installment.json` and the delivery-row echo in `core/installment-delivery-metrics.json`, and on `get_media_buy_delivery`'s docs. Clarification only, no schema change: `scheduled_at` was already optional on both. Closes #9420.
