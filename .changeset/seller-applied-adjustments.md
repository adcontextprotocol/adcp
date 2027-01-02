---
"adcontextprotocol": minor
---

Experimental `media_buy.seller_adjustment_allowances` gains the record of applied seller changes (#8660, DR-0040). `get_media_buys` lists each change the seller applied under a seller-held change term in `applied_adjustments[]` (`core/applied-seller-adjustment.json`), and its history entry and account change record carry the `term_id` and a `reason`, with a `seller_system` or `seller_operator` origin. `list_proposals` lists the accepted successor each application mints with the new `offer_reason` value `term_applied`, which is never an offer.
