---
"adcontextprotocol": patch
---

Title `protocol/get-adcp-capabilities-response.json#/properties/account` (#9942). The node states no `title`, so a code generator names it `Account` from the property key — the same identifier `core/account.json` already derives from its own stated `title: "Account"`, for a different subject (a billing account record, not a capability declaration). `title` is an annotation: nothing the document accepts changes.
