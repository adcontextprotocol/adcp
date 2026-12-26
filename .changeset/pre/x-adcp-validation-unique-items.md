---
"adcontextprotocol": patch
---

Give `x-adcp-validation` one spelling for uniqueness by item properties, `unique_items`, and remove the three earlier spellings (`unique_by`, `unique_item_properties`, `unique_across`). Each of the 15 annotations that used them now states the same rule as `unique_items`. The schema extensions reference documents `unique_items`, the `description` sub-key and extension terms `{domain}:{key}`, and `scripts/x-adcp-validation.schema.json` states the vocabulary as a meta-schema. Annotations only: no payload validates differently.
