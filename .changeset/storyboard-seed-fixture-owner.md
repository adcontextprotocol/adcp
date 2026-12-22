---
"adcontextprotocol": patch
---

Compliance storyboards: `creative_generative/seller`, `media_buy_seller/hold_ranking` and `media_buy_seller/execution_readiness` now name the owner of their seeded products and pricing options in a top-level `context.account` (#9582). Each storyboard addresses more than one account: `creative_generative/seller` sends `sync_creatives_invalid_brand` under a deliberately unknown brand, `hold_ranking` has two buyers, and `execution_readiness` provisions four accounts. Without a run-scoped brand the runner could not infer a single fixture owner, so it refused to seed and skipped every phase with `controller_seeding_failed`. The training-agent run supplies the test-kit brand, which hid the gap. The owners are the accounts the runner already resolved with that brand, so branded runs are unchanged. No step, validation, fixture or schema changes.
