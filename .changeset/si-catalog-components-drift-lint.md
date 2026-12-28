---
"adcontextprotocol": patch
---

`a2ui/si-catalog.json` declared its eleven component types in `definitions` and named them again as a string `enum` on `components`, with nothing joining the two — a generator walking references found no reference to any of the eleven, and an enum value could silently drift from the definition it names. Added `tests/si-catalog-components.test.cjs`, asserting the `components` enum and `definitions` keys are the same set, and clarified in the schema's own description that `components` names definitions it already declares. No wire change: `components` is a manifest of type names, not instances, confirmed by `catalogId` being a fixed `const` (one canonical catalog, not a per-agent declaration). Closes #9870.
