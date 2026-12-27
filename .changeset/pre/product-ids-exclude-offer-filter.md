---
"adcontextprotocol": minor
---

`criteria.offer_filters.product_ids_exclude` lets a buyer name the products a seller must not offer on `list_products` and `request_proposals`. A seller does not return them or allocate to them in any proposal for the request, and an exclusion wins over `criteria.product_ids`. Refs #9518.
