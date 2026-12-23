---
"adcontextprotocol": major
---

4.0 removes media-buy fields and forms that 3.x marked `x-removed-in: "4.0.0"` (#9463):

- Flat `valid_actions` on `create_media_buy`, `update_media_buy` and `get_media_buys` responses (#8378). Use `available_actions[]`, whose `action` takes every `valid_actions` value. The media-buy specification and task references now state the status-to-action mapping and the creation-surface rules in terms of `available_actions`.
- The response-wide `currency` and the cross-buy `aggregated_totals` on `get_media_buy_delivery`, and `currency` on the delivery webhook result (#8379), with the rules that tied them together. Use the per-buy row `currency`, or the package `currency`, and aggregate compatible rows on the buyer side.
- `plan_id` on the seller-facing `create_media_buy` request (#8381). Send `governance_context` on the envelope.
- Boolean `demographics` in product overlay support and overlay requirements (#8778). Send the object form.
- The single-status form of `status_filter` on `get_media_buys` and `get_media_buy_delivery`, and the single scalar form of an audience characteristic `value` (#8477). Send a one-item array.

3.x callers of the training agent get the same responses as before.
