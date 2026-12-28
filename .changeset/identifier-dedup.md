---
"adcontextprotocol": minor
---

Replace four inline copies of the `{type, value}` identifier shape — `core/property.json`, `core/placement.json`, `core/placement-definition.json`, and `core/canonical-placement.json`'s `identifiers[]` items — with a reference to `core/identifier.json`. The copies restated the same two required properties and the same enum but, unlike the canonical definition, carried no domain/subdomain lowercase-hostname pattern validation, so an identifier typed `domain` with a mixed-case or otherwise malformed value validated at these four sites and would have been rejected everywhere else `identifier.json` is used. `core/collection-distribution.json`'s identifiers (a different enum, closed object) are a distinct concept and stay separate. Closes #8301.
