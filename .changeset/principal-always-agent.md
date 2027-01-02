---
"adcontextprotocol": patch
---

Remove the "principal MAY be a delegated human user" language from `sync_principal` (schema and docs), which contradicted 3.3's deprecation of `principal_kind` ("a principal is always the bound buyer agent"). A person acting through an interactive client (Claude, ChatGPT, another MCP host, or a UI) is now described as a stable delegated subject at the authentication layer, not as a separate principal kind (#9611). Clarification only, no schema shape or wire change.
