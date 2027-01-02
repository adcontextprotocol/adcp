---
"adcontextprotocol": patch
---

Title `media-buy/get-products-request.json#/properties/fields/items` (#9946). The `anyOf` of two closed string enums admits exactly the 53-value union of its branches, but states no `title`, so a code generator names the inline second branch from its bare `type` keyword alone. `title` is an annotation: nothing the document accepts changes. The minimal repair the issue offers; the fuller repair — extracting the 53-value union into its own titled document, as `media-buy/product-fields.json` does for `list_products` — is left open.
