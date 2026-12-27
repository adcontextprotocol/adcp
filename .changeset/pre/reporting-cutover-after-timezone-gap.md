---
"adcontextprotocol": patch
---

Fix the reporting-subscription reference model when a new version takes effect at the first boundary after an account timezone gap. A newly selected offering cannot owe a period that started before the version was accepted. The new `new-version-at-first-boundary-after-timezone-gap` vector covers this handoff. The rule for periods ending exactly at the evaluation time is unchanged.
