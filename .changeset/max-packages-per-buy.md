---
"adcontextprotocol": minor
---

Add `media_buy.execution.max_packages_per_buy` to `get_adcp_capabilities`: the most packages a seller accepts bound into one media buy. Absent means no limit. A seller that declares it refuses an over-sized `create_media_buy` or `buy_products` with `UNSUPPORTED_FEATURE` and `field: "packages"` or `"purchases"`; an over-sized `update_media_buy` (`new_packages`) is refused the same way with `field: "new_packages"`. `accept_proposal` carries neither field, only `proposal_id`, so the seller counts the purchases in the accepted proposal's `commercial_terms` and refuses with `field: "proposal_id"`. A buyer can plan one media buy per product for such a seller instead of discovering the limit from a refusal after choosing products and splitting the budget. Distinct from #6705's per-package targeting `max_packages`, which bounds a targeting dimension, not the buy's package count. Closes #9807.
