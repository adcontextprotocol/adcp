---
"adcontextprotocol": patch
---

State three schema rules directly and name one choice consistently, with no change to which payloads validate. `core/creative-representation.json` references the creative manifest's shared fields and its canonical-format branch, instead of the whole manifest union minus the named-format branch; the manifest's shared fields move to `core/creative-manifest-base.json`. `core/account-ref.json` states `anyOf` over its two forms, like `core/canonical-account-ref.json`; the forms already exclude each other. The deprecated `list_creative_formats` responses say that a canonical format declaration appears in them only through its `v1_format_ref`. `core/creative-asset.json` titles its two branches by addressing form, "Named-format creative" and "Canonical-format creative", as `core/creative-manifest.json` titles its own, instead of "v1 creative" and "v2 creative".
