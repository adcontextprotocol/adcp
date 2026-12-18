---
"adcontextprotocol": minor
---

Experimental `media_buy.seller_adjustment_allowances` gains the account-anchored `media_buy.allowance_applied` notification (#8660, DR-0040). A seller fires it after it applies a change under a seller-held change term; the payload (`core/allowance-applied-webhook.json`) carries identifiers only, `notification_id` equals `adjustment_id`, and the buyer repairs through `get_media_buys` `applied_adjustments[]`.
