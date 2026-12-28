---
"adcontextprotocol": minor
---

Add `media_buy.execution.max_packages_per_buy` to `get_adcp_capabilities`: the most packages a seller accepts in one `create_media_buy`. Absent means no limit. A seller that declares it refuses an over-sized request with `UNSUPPORTED_FEATURE` and `field: "packages"`, so a buyer can plan one media buy per product for such a seller instead of discovering the limit from a refusal after choosing products and splitting the budget. Distinct from #6705's per-package targeting `max_packages`, which bounds a targeting dimension, not the buy's package count. Closes #9807.
