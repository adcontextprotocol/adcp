---
"adcontextprotocol": patch
---

Define the signal `range` object once, as `core/signal-range.json`, and reference it from `core/signal-listing.json`, `signals/get-signals-response.json` and `core/wholesale-feed-event.json`, which each defined the same `min`/`max` object inline with only cosmetic description differences. Validates identically. Closes #8893.
