---
"adcontextprotocol": minor
---

Add `package_ids` to `get_media_buy_delivery`, scoping the read to a subset of packages within the selected media buy(s). A dated request today has to be rejected with `VALIDATION_ERROR` when its in-scope packages span more than one reporting timezone, and a buyer's only escape was to narrow `media_buy_ids` or drop the date bound entirely — with no way to get a dated read for one timezone's worth of packages inside a single multi-timezone buy. `package_ids` closes that gap: `by_package`, `daily_breakdown`, `windows[]`, and `totals` are all limited to the selected packages, which then only need to share one reporting timezone among themselves; buy-level `daily_breakdown` is likewise judged against just the in-scope packages rather than the whole buy.

Add `media_buy.features.delivery_package_filtering` to `get_adcp_capabilities`, so a buyer knows before relying on `package_ids` whether the seller honors it — a seller that doesn't declare it ignores the filter and returns the whole buy. An unknown or out-of-scope `package_id` is rejected with `PACKAGE_NOT_FOUND`. Closes #9417.
