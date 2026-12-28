---
"adcontextprotocol": minor
---

Add `severity` (`guideline_severity`: `must` | `should`) to `brand.json`'s `visual_guidelines.logo_placement`, and let each `visual_guidelines.restrictions[]` entry be either a plain string (unchanged) or an object `{text, severity}`. `logo_usage_rules[]`, `color_constraints[]`, and `mark_lockups[]` already carry `severity`; `logo_placement` and `restrictions` were the two guideline kinds a receiver couldn't tell a hard rule from a preference for. Absent severity means `must`, so a receiver without an explicit value still holds the brand's line rather than guessing leniency. Closes #9257.
