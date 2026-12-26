---
"adcontextprotocol": minor
---

Compact products and accepted purchases can state cancellation terms (#9736). `core/canonical-product.json` and `media-buy/product-purchase.json` gain an optional `cancellation_policy`, and `list_products` `fields` can request it. A direct purchase inherits the product's policy, a proposal can carry a negotiated one, and the accepted snapshot keeps the resolved policy under `terms_digest`. An accepted purchase with no policy means the seller declared no terms, not that cancelling is free.

`core/cancellation-policy.json` gains optional `max_share`, the largest share of the commitment that may be cancelled (`0` is non-cancellable), and `dated_shares[]`, a share of the amount committed to each dated window of an accepted purchase, following OpenProposal 1.0. Both limits hold, and `dated_shares` requires `max_share`. `canceled_amount` records what the buyer has already cancelled, in total and for each window, so new terms after a cancellation still show what is left. A `percent_remaining` rate applies to the undelivered budget being cancelled. `percent_remaining` now has one definition, a percentage of the remaining committed spend; the enum text said "uncommitted".

All of it is omitted for callers below 4.0. A new vector set, `test-vectors/cancellation-policy`, covers inheritance, a product that changes after acceptance, an absent policy, shares and fees.
