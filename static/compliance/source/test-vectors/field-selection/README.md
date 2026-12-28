# Field-selection vectors

Requests that check the [field selection](/docs/building/concepts/managing-response-size#field-selection)
rule from 4.0: each `fields` item names a property of the schema the task
names, and a receiver ignores a name it doesn't recognize instead of rejecting
the request.

`vectors.json` holds `list_products` requests, each with `valid`, the verdict
of `media-buy/list-products-request.json`:

- **`unknown_name_accepted`**: a well-formed name that no release declares.
  The request is valid, and a seller answers it with the names it knows.
- **`non_string_item_rejected`**: an item that is not a string. The request is
  invalid.

The `media_buy_seller/list_products_unknown_field_ignored` storyboard grades the
first case against a live seller.
