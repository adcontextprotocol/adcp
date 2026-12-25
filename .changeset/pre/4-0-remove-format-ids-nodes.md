---
"adcontextprotocol": major
---

Remove the exact plural `format_ids` fields that 3.x marked for 4.0 removal (#7629, #9463):

- `format_ids` on a product, with the deprecated branch that let a product carry `format_ids` alone. `format_options` is now required on every product.
- `format_ids` on a product placement and on a Trusted Match available package. Use `format_options`.
- `format_ids` on a `create_media_buy` package and its echo on `core/package.json` and `get_media_buys` packages. Use `format_option_refs`, or `format_kind` with `params`.
- The `format_ids` filters on `get_products`, `list_creatives`, both `list_creative_formats` requests and the `acquire_rights` campaign, and `format_ids` on a `format_restriction` acceptance-policy requirement.

Every parent object is open, so a 4.0 receiver ignores `format_ids` from a 3.x peer. The training agent keeps accepting it from every caller and keeps projecting it on its responses. The agent-profile `format_ids` on the registry change feed (`core/registry-event.json`) stays, because that feed is not version-negotiated.
