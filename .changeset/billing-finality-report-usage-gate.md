---
"adcontextprotocol": patch
---

`billing_finality_delivery` (1.0.2): the final usage step declares `requires_tool: report_usage`. `report_usage` is optional, so a seller that does not advertise it now has that step graded not applicable instead of failed, and the storyboard is no longer graded partial. Its provisional and final delivery checks are still graded. No later step reads state from the usage report, so the skip cannot cascade.
