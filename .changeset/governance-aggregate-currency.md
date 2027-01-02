---
"adcontextprotocol": major
---

Governance (4.0): each threshold on aggregated committed spend is compared in its own currency (#9083).

- **Currency.** The governance agent computes the aggregate for each threshold in the currency of that threshold. It converts only the commits in another currency, each at the rate in force when it approved the intent of that commit. It records the original amount and currency, and each rate it used, in the audit entry of the check. With no rate for an amount, it treats the threshold as exceeded. Before, nothing said how to sum commits in different currencies.
- **Who declares the window.** Only governance agents declare `governance.aggregation_window_days`. The specification no longer says that sellers declare it.
- **`get_plan_audit_logs`.** The `plan_ids` description no longer says that a plan scopes an account.

No field, type or validation rule changes.

Who must do what: a governance agent that aggregates spend for an owner with plans in more than one currency converts and records as above. When all plans and thresholds use one currency, nothing changes. Buyers and sellers need no change.

Example: a threshold is $10,000. The owner has an approved commit of €5,000 from when €1 was $1.10, and now asks for $5,000 with the same seller. The aggregate is $5,500 + $5,000 = $10,500, so the request goes to human review. A later change in the rate does not change the $5,500.
