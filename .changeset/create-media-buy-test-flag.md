---
"adcontextprotocol": minor
---

Add an optional `test` boolean to `create_media_buy` and `MediaBuy` (#9658). A seller receiving `test: true` MUST NOT bill the buy or count it toward any invoice or spend commitment, MAY deliver it (the point of an end-to-end certification check) and MAY limit that delivery, MAY reject it with `UNSUPPORTED_FEATURE` if it can't take an unbilled order, and SHOULD treat it as a sandbox buy wherever sandbox accounts are supported. Lets a buyer run a real booking end to end against a human-gated seller that offers no sandbox account, without it being billed. Distinct from `opportunity.intent: "test"`, which is about planning seriousness, not billing.
