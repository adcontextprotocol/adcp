---
"adcontextprotocol": patch
---

`compact_direct_buy_lifecycle` (1.3.0) grades how a seller answers a retried `control_media_buy`. A retry carries the `revision` its first attempt moved, so a seller that compares `revision` before it looks up `idempotency_key` returns `CONFLICT` for a change it already committed, and a buyer that re-reads and retries with a fresh key can apply that change again. The new phase sends a later control, resends the first one unchanged and requires the stored response, then requires `CONFLICT` for the same stale `revision` under a fresh key. The `control_media_buy` page states the order; the replay and `CONFLICT` rules are unchanged.
