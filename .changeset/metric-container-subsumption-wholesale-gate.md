---
"adcontextprotocol": patch
---

`metric_container_subsumption` (1.0.2): the storyboard requires `media_buy.buying_modes` to contain `wholesale`. Every product read is a wholesale enumeration and the media buy is created from the product it returns, so brief-only sellers, which may reject wholesale calls with `INVALID_REQUEST`, are now not applicable instead of failing discovery and every step after it.
