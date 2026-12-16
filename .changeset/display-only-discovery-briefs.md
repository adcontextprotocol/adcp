---
"adcontextprotocol": patch
---

Compliance storyboards: the `media_buy_seller` and `media_buy_seller/delivery_reporting` discovery briefs ask for display inventory instead of video, matching their display-only fixtures (#9542). A strict display-only seller could otherwise answer the video brief with `input-required` or an empty product set and fail `get_products_brief`. The `product_discovery` narrative follows; the rest of each brief is unchanged.
