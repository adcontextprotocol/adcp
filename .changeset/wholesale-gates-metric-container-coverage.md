---
"adcontextprotocol": patch
---

Two storyboards no longer fail brief-only sellers on wholesale product reads they may validly reject with `INVALID_REQUEST`.

- `metric_container_subsumption` (1.0.2): the storyboard requires `media_buy.buying_modes` to contain `wholesale`. Every product read is a wholesale enumeration and the media buy is created from the product it returns, so brief-only sellers are now not applicable instead of failing discovery and every step after it.
- `product_coverage_filters` (1.0.1): the `legacy_coverage` phase, whose `get_products` read is a wholesale enumeration, requires `media_buy.buying_modes` to contain `wholesale`, and the `compact_coverage` phase runs independently of it. Brief-only sellers skip the legacy read as not applicable; their `list_products` coverage is still graded.
