---
"adcontextprotocol": minor
---

Add `estimate_unavailable` (new shared `core/estimate-unavailable.json`) to `core/canonical-proposal.json`: when a seller omits `forecast` or `total_budget_guidance` from an otherwise valid, bookable proposal, this optional object says which field and why (`reason`: `pricing_not_forecastable`, `inventory_unknown`, `currency_mismatch`, `no_availability`, `other`), with an optional `message` and, for `currency_mismatch`, a `pricing_currency` the schema now rejects for any other reason. Before this, a buyer's agent couldn't tell "the seller chose not to estimate" from "the seller couldn't, because of X" and had no way to act on it (ask again in the pricing currency, move the dates, prefer an impression-priced product). Enforced with a cross-field check: a seller MUST NOT name a field that the proposal actually carries. `core/proposal.json` is left alone, since #9825 proposes removing it in 4.0. Closes #9548.
