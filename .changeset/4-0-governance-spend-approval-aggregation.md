---
"adcontextprotocol": major
---

4.0 changes how campaign governance adds up spend before it asks for human approval (#9083). Splitting spend across sellers, or sending several checks before any of them settles, no longer gets under the limit.

- The trailing-window aggregate is keyed on `owner_principal` across every seller. In 3.x it was keyed on `(owner_principal, seller_agent)`. Per-seller limits such as `budget.per_seller_max_pct` stay per seller.
- `reallocation_threshold` is a spend-approval limit: committed spend above which a spend commit requires human approval, compared with the aggregate including that commit. The name does not change. It does not cover shifts a seller makes inside a `seller_optimized` budget, and there is no tolerance field.
- An approved check counts at its amount until it settles or is released. A `failed` outcome releases it. Token expiry releases it only when the seller advertises `online_execution_check` and made no execution check for it.
- A service that advertises `online_execution_check` for a task must not commit a request of that task that carries an intent token without the execution token, even when no governance agent is registered for the account.

Most plans will reach human approval sooner than under 3.x.

**Who must do what:**

- **Governance agents:** add up committed spend per `owner_principal` over every seller. Count approved checks that have not settled. Make the evaluation atomic per `owner_principal`, so two checks cannot both pass on the same headroom. Compare the total, including the new commit, with `reallocation_threshold`.
- **Sellers that advertise `online_execution_check`:** make the execution check before committing any request that carries an intent token. If you cannot get an execution token, reject the request with `PERMISSION_DENIED`.
- **Buyers:** when you do not use an approval, report `outcome: "failed"` with `report_plan_outcome`. Otherwise it may keep counting for the rest of the window.
- **Plan owners:** check your `reallocation_threshold` values. Set one to the total committed spend you accept without a person, not to the size of a single move.

The wire format does not change. No field is added, removed or renamed.
