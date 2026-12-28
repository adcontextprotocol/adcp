---
"adcontextprotocol": patch
---

Replace 9 inline restatements of `core/compact-task-submitted.json`'s `{context, errors, ext}` shape with a `$ref` to it, matching the 10 documents that already reference it. Each of the 9 nodes already composed `core/task-submitted.json` and `core/protocol-envelope.json` (directly or via the response root) and declared an identical `errors`/`context`/`ext` shape, so the change accepts and rejects the same payloads — pure consolidation, no wire or validation change. Moved the shared (and identical across all 9 sites) `errors` description onto the canonical definition, and kept two genuinely site-specific description overrides (`sync_audiences`'s `not: {required: ["audiences"]}`, `update_media_buy`'s `context` echo note) as local overrides. Closes #8470.
