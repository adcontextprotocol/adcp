---
"adcontextprotocol": minor
---

Add `package_ids` to `get_media_buy_delivery`, scoping the read to a subset of packages within the selected media buy(s). A dated request today has to be rejected with `VALIDATION_ERROR` when its in-scope packages span more than one reporting timezone, and a buyer's only escape was to narrow `media_buy_ids` or drop the date bound entirely — with no way to get a dated read for one timezone's worth of packages inside a single multi-timezone buy. `package_ids` closes that gap: `by_package`, `totals`, and `reporting_period` are all limited to the selected packages, which then only need to share one reporting timezone among themselves. Closes #9417.
