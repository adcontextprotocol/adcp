---
"adcontextprotocol": patch
---

Reporting-subscription test vectors (experimental `media_buy.reporting_subscriptions`): new case `account-timezone-change-on-a-billing-feed-owes-a-stub`. An account timezone change on a billing offering is a cutover, so the stretch from the `timezone_cutovers` entry's `effective_at` to the first new-timezone boundary is owed as one `stub: true` period, as `get_reporting_status` ("Account timezone change"), `reporting-subscription-coverage.json` `timezone_cutovers`, and `reporting-delivery-config.json` `billing_continuity` already say. The repository's reference coverage model (`scripts/reference/reporting-coverage/`) applied the billing stub only on version cutovers and now applies it on account timezone changes too; both SDKs already did. No spec text changes, and an implementation that follows the spec text needs no change.
