---
"adcontextprotocol": minor
---

`scripts/lint-schema-paths.cjs` now blocks in CI (`npm run test:schema-paths`), and its baseline only shrinks: a pull request fails on a new finding, on a stale entry, and on an entry the target branch's baseline lacks. No payload's validity changes.

- **One local `$ref` form.** Local definitions live under `$defs`, and every local `$ref` is `#/$defs/<name>`. The 40 documents that used `definitions` use `$defs`, so a pointer such as `brand.json#/definitions/identity_relying_party` is now `brand.json#/$defs/identity_relying_party`. The success branch of `adagents.json` and of six content-standards responses moved into `$defs`, so their error branch's `not` names it there instead of `#/oneOf/0`.
- **One published path per schema.** The build no longer copies the async response schemas to `core/async-response-refs/`. Each is published only at its own path. Releases before 4.0 keep their copies.
- **One schema per meaning.** `core/missing-metric.json` and `core/performance-feedback-metric.json` were `core/metric-identity.json` under other titles. They're deleted, and their two users reference `core/metric-identity.json`. Schemas with the same structure but a different meaning say so with `x-concept`: `core/context.json`, `core/ext.json`, `core/reporting-file-object-ref.json` and `core/reporting-native-version-ref.json`.
