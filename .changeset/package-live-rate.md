---
"adcontextprotocol": minor
---

Add optional, read-only `rate` and `signal_and_data_rate` to each package in the `get_media_buys` response: the unit price the seller's system currently applies to the package's delivery, in `media_buy.currency` and per the booked pricing option's unit. A buyer agent that booked a fixed-price package has no way to see the seller change that price in its own ad server afterward — `bid_price` is an auction bid, `pricing_option_id` names the option not its current price, and the delivery report's rate is the booked rate, not the live one. `rate` is the package's own media price only, excluding any signal or data price, so it compares directly against the booked option's own price; `signal_and_data_rate` reports any current signal or data fee total separately, on top of `rate`. Closes #9279.
