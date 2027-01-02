---
"adcontextprotocol": patch
---

Title the `domain` task-classification enum on `core/tasks-list-response.json` and `protocol/list-tasks-response.json` (#9945). Neither node stated a `title`, so a code generator named the type `Domain` from the property key — the same identifier 16 other nodes in the bundle derive for an actual DNS hostname. `title` is an annotation: nothing the document accepts changes. The minimal repair the issue offers; the wider question of whether this axis should instead reference `enums/adcp-protocol.json` is left open.
