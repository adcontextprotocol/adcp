---
"adcontextprotocol": major
---

4.0 removes the 3.1 compatibility projections for older buyers that 3.x marked `x-removed-in: "4.0.0"` (#8386, #9463):

- `core/media-buy-legacy-terms-ref.json`, the deprecated 3.1 `terms_ref` alias on `available_actions[]` entries (`core/media-buy-available-action.json` and `core/canonical-media-buy-action.json`). Use `change_term_id`, which names the accepted `commercial_terms.change_terms[].term_id`. Product `allowed_actions[].terms_ref` and change-term `terms_ref` are document references, not this alias, and stay.
- `purchase_continuation` on `request_proposals` responses, together with the projection-only `products_available` outcome that required it, the SDK-local coordinator input that redeemed it (`media-buy/legacy-purchase-continuation-input.json`), and the `products-only-brief-compatibility` test vectors. A `request_proposals` response is now `proposed` or `rejected`, or the submitted task arm.

3.x callers of the training agent get the same responses as before.
