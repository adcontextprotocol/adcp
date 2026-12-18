---
adcontextprotocol: minor

---

Buyers can limit reporting webhooks by delivery configuration ID, feed purpose, or both using `notification_configs[].reporting_filter`. Subscriptions without a filter still cover all feeds. `reporting.ledger_changed` can include `delivery_config_id` and `feed_purpose` so receivers can route the change before reading the ledger.
