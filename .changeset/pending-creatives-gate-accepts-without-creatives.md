---
"adcontextprotocol": patch
---

Gate the `media_buy_seller/pending_creatives_to_start` storyboard on `media_buy.accepts_create_without_creatives`: only sellers that declare `true` are graded on the create-without-creatives transition, so a seller that declares `false` (or does not declare the flag) grades not_applicable instead of failing a flow it never claimed to support. Refs #9761.
