---
"adcontextprotocol": patch
---

Add `title` to both `oneOf` arms of `content-standards/get-content-standards-response.json` (`GetContentStandardsSuccess`, `GetContentStandardsError`), matching the convention every other response document follows. Annotation only: no wire or validation change. A code generator with nothing to name an untitled arm falls back to its position, which is not stable across releases if an arm is ever inserted. Closes #7913.
