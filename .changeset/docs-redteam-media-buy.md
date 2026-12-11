---
"adcontextprotocol": patch
---

Docs (#9479, #9482): mechanical fixes from the 4.0 red-team pass, mostly in media buy. Response examples carry the required envelope `status`, mutating request examples carry `idempotency_key`, and `get_products` / `get_signals` examples carry `cache_scope` and `buying_mode`. Version strings use release precision, and capability examples declare major version 3 with `supported_versions`. Incidental examples no longer use the deprecated webhook `authentication` block or a top-level `buyer_ref`, and the lifecycle page reads `available_actions` instead of the deprecated `valid_actions`. Broken links and anchors, including two in `versioning.mdx` and `whats-new-in-v3.mdx`, now point at existing pages and headings. Task names that do not exist are corrected, the `create_media_buy` and `update_media_buy` tables mark `idempotency_key` required, and task pages link the `v3` schema alias. Docs only: no schema, wire shape or storyboard changes.
