---
"adcontextprotocol": major
---

Field-selection lists are open lists of property names. Closes #9820.

`fields` on `list_products` (`media-buy/product-fields.json`), `get_products`, `list_creatives`, `get_signals` and `get_brand_identity`, and `available_fields` on the `get_brand_identity` response, are arrays of property names. Each name is a property of the schema the list's description names, and each item is a `core/property-name.json` (`^[a-z][a-z0-9_]*$`). Properties that schema requires are always returned, each task's inclusion rules stay, and a receiver ignores a name it doesn't recognize instead of rejecting the request. `get_signals` keeps its default projection. The rule is stated once, under field selection in Managing response size, and each task page links to it. `media-buy/product-field.json` and `enums/brand-identity-field.json` are removed, and the brand response's `brand_id`, `house` and `names`, already required, replace the request's "always returned" prose.

Breaking: `list_creatives` drops the `concept` alias. Request `concept_id` and `concept_name` by name; a request that names `concept` stays valid but selects nothing.

A new vector set, `test-vectors/field-selection`, and the `media_buy_seller/list_products_unknown_field_ignored` storyboard cover a name no release declares.
