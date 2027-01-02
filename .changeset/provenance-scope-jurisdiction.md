---
"adcontextprotocol": minor
---

Let a seller scope provenance requirements below the product level (#9512): a `format_options[]` entry may carry its own `creative_policy` (replacing the product-level policy for that format option, so a seller can require provenance only for third-party tags or HTML5 and not hosted image or video), and `provenance_requirements.disclosure_jurisdictions` lets `require_disclosure_metadata` ask for disclosure only in named jurisdictions instead of one boolean covering every market.
