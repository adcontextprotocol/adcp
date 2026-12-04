---
"adcontextprotocol": patch
---

Docs (#9197): `buy_products` now says what its `feed_version` and `pricing_version` check covers. The request names the purchased products but not the `list_products` selection the versions came from, so a seller checks the versions against the purchased offers and rates, never accepting a changed one silently. It may keep the versions it issued, carry what it needs in the opaque token, or scope its versions more widely than a selection, up to the whole catalogue visible under the `cache_scope`, and recompute them at buy time. With a wider scope a buy can be refused after a change to an offer the buyer didn't buy; buyers re-read `list_products` and retry with the new versions. `list_products` says the same about version scope. Clarification only: no field, error code or wire shape changes.
