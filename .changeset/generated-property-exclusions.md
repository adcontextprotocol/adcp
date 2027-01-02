---
"adcontextprotocol": minor
---

Generate the property exclusions of a compact view or union branch from the schema it excludes. `core/canonical-product.json` names `core/product.json` in the new `x-adcp-excludes-properties-of` annotation, and `scripts/lint-schema-excluded-properties.cjs` fails when its `not` differs from the product properties it doesn't declare. The two geo-region selector branches name each other the same way. A canonical product no longer rejects `format_ids`, which 4.0 removed from the product.
