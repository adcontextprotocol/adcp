---
"adcontextprotocol": patch
---

Two storyboards no longer fail sellers for an optional feature they do not offer.

- `billing_finality_delivery` (1.0.2): the final usage step declares `requires_tool: report_usage`. `report_usage` is optional, so a seller that does not advertise it now has that step graded not applicable instead of failed, and the storyboard is no longer graded partial. Its provisional and final delivery checks are still graded. No later step reads state from the usage report, so the skip cannot cascade.
- `metric_container_subsumption` (1.0.2): the storyboard requires `media_buy.buying_modes` to contain `wholesale`. Every product read is a wholesale enumeration and the media buy is created from the product it returns, so brief-only sellers, which may reject wholesale calls, are now not applicable instead of failing discovery and every step after it.
