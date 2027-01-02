---
"adcontextprotocol": patch
---

Replace `core/audience-evidence.json`'s three `allOf` `if`/`then` conditionals tying `unit` and `value` to `relationship` with a single discriminated `oneOf` on `relationship`. OpenAI's and Anthropic's strict tool-calling modes refuse `if`/`then`/`else`, so a tool accepting audience evidence couldn't be offered in strict mode. Acceptance-preserving: verified equivalent to the original conditionals by direct Ajv fuzzing across every reachable `relationship`/`unit`/`value` combination (112 cases, 0 behavioral differences) — the document on the wire is unchanged, only the schema's form. Closes #8610.
