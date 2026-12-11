---
"adcontextprotocol": minor
---

Seller-held change terms (#8660, DR-0040), experimental `media_buy.seller_adjustment_allowances`. `change_terms[]` entries gain `holder` (`buyer` or `seller`, default `buyer`) and `purchase_index`, and `change-term-constraints.json` gains the `volume` and `alternates` kinds. A seller-held term names one purchase and one of `decrease_budget`, `update_impression_goal`, `update_flight_dates` or `update_targeting`, with at least one absolute bound and no `service_mode` or `processing_sla`. The buyer binds it through `accept_proposal`; each application mints an accepted successor proposal and advances the buy's revision. A `media_buy_cancellation` proposal carries no seller-held term, and a seller that declares the feature also declares `media_buy.seller_offers`.
