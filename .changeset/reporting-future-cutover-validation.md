---
"adcontextprotocol": patch
---

Fix the reporting-subscription reference model so a missing previous account timezone is reported even when the applicable schedule starts beyond the enumeration horizon. A schedule with an explicit period timezone still needs no previous account zone. Three coverage vectors exercise these cases without adding future periods or zones to the result.
