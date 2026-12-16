---
"adcontextprotocol": patch
---

Registry feed schema (`core/registry-event.json`), nullability and description correction: the `authorization.*` payload's `collections` now accepts `null`, the same way `signing_keys` does. The feed already emits `"collections": null` on base-row authorization events (`authorization.granted`, `.revoked` and `.modified`, and the override events built from those rows) when the adagents.json entry declares no collections. A non-null value still needs at least one selector. The `collections` and `signing_keys` descriptions now say when each is `null` and when it is absent: on the crawler's per-domain `authorization.granted` and `authorization.revoked` events and on events for authorizations added by a registry override. No sender changes what it emits.
