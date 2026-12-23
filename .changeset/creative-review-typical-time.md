---
"adcontextprotocol": major
---

Add a non-binding `typical_duration` duration to `creative-review-sla`, so a seller can state a usual review time without committing to a bound. `completion_max` is no longer required when `typical_duration` is present. Closes #9424.

Breaking: `completion_max` is no longer required on `review_sla`; an object may carry only `typical_duration`. Readers MUST handle a missing `completion_max`.
