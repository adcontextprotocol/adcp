---
"adcontextprotocol": minor
---

Let `sync_accounts` carry an `all_authorized_accounts`-scoped reporting subscription directly, gated by a new `account.all_accounts_reporting_subscriptions` capability (#9610). Reuses the exact `core/reporting-subscription.json` shape `sync_principal`'s `reporting_subscriptions` already uses, so a seller can offer "all my accounts" reporting without implementing the broader `adcp.principal` (`sync_principal`/`get_principal`) capability. `account_ids`-scoped subscriptions stay on the per-account `accounts[].reporting_delivery_configs`; only `all_authorized_accounts` is accepted through `sync_accounts`. `subscription_id` shares a namespace with the caller's `sync_principal` subscriptions and per-account `delivery_config_id` values.
