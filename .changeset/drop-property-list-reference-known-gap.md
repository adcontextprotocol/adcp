---
"adcontextprotocol": patch
---

docs: update the "Known gaps at GA" list in the 3.3.0 release notes and release body. The training agent's `property_list_reference_resolution` storyboard step is no longer listed, because #9272 fixed it: the governance tenant now accepts a property list's `auth_token` as the read-only reference credential that "Resolving a property list reference" requires. A new entry records that spend shifts a seller makes inside a `budget_allocation.mode: "seller_optimized"` buy are part of the committed delivery, not governance actions, so a plan's `reallocation_threshold` does not apply to them, even at `0`; plan owners can bound them with package `budget` caps or buy with `mode: "fixed"`, and #9083 tracks what `reallocation_threshold` covers. Documentation only.
