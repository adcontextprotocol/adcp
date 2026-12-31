---
adcontextprotocol: minor

---

Buyers can limit reporting webhooks by caller-owned delivery configuration ID, feed purpose, period duration, or any combination using `notification_configs[].reporting_filter`, with applied filters echoed for confirmation. Subscriptions without an applied filter still cover all feeds. Sellers should include optional revision-native definition, period, and cadence metadata on `reporting.ledger_changed` and optional cadence on `reporting.status_changed`, so receivers can route changes before reading the ledger without invalidating existing webhook payloads.
