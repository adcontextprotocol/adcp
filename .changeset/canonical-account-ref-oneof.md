---
"adcontextprotocol": patch
---

Change `core/canonical-account-ref.json`'s top-level combinator from `anyOf` to `oneOf`, matching `core/account-ref.json`'s identical two branches and both documents' own description text ("The two forms exclude each other"). Currently inert — each branch's closed `not` already makes satisfying both branches unsatisfiable, so no payload changes validity today — but the combinators silently diverge the moment either branch's `additionalProperties` is ever widened. Closes #8906.
