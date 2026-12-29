---
adcontextprotocol: minor

---

Buyers can limit reporting webhooks by delivery configuration ID, feed purpose, period duration, or any combination using `notification_configs[].reporting_filter`. Subscriptions without a filter still cover all feeds. `reporting.ledger_changed` carries revision-native definition, period, and cadence metadata plus optional delivery configuration IDs, while `reporting.status_changed` carries cadence, so receivers can route changes before reading the ledger.
