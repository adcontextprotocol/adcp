---
"adcontextprotocol": patch
---

Clarify how a `v1_format_ref` entry matches its `format_ids` entry (`core/product-format-declaration.json`, `canonical-formats.mdx`): match on every field present on either side, including `width`/`height`/`duration_ms` — per `format-id.json`, adding those fields to an `id` already creates a different, parameterized identity from the bare `id`, so a ref must repeat them rather than rely on the `id` slug alone. An unmatched `format_ids` entry is the existing `FORMAT_DECLARATION_DIVERGENT` condition, whose `divergence_reason` should name the specific field involved (#9432). Clarification only, no schema or wire change.
