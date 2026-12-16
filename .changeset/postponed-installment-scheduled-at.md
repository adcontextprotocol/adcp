---
"adcontextprotocol": patch
---

Schema descriptions (#9420): `Installment.scheduled_at` (in `core/installment.json` and its `core/canonical-installment.json` mirror) and the delivery row's `scheduled_at` in `core/installment-delivery-metrics.json` now say that a postponed installment whose new date is not yet known omits `scheduled_at`, so a reader can treat `postponed` with no `scheduled_at` as "new date not yet known" instead of showing the old date as current. Clarification only: no schema keyword, field or wire behavior changes.
