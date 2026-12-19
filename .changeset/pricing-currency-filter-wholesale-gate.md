---
"adcontextprotocol": patch
---

`pricing_currency_filter` (1.0.1): the storyboard requires `media_buy.buying_modes` to contain `wholesale`. Its only product read is a wholesale enumeration, which a brief-only seller may validly reject with `INVALID_REQUEST`, so brief-only sellers are now not applicable instead of failing. Wholesale sellers run the storyboard unchanged. This matches the gate 3.3 already carries.
