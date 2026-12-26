---
"adcontextprotocol": minor
---

Let `visual_guidelines.logo_placement` and `visual_guidelines.restrictions[]` in brand.json carry `severity` (`must` or `should`), like the other guideline kinds. A restriction may now be a string or `{ text, severity }`. Closes #9257.
