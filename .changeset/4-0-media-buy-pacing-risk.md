---
"adcontextprotocol": major
---

`pacing_risk` can now be reported on the media buy, and a package cap is no longer what a package is judged against in a seller-optimized buy (#9247).

**On the media buy.** `pacing_risk` on `get_media_buys` means the seller projects that the buy will exhaust `total_budget` materially early, or end materially below it. It is valid in either allocation mode. Only two outcomes are excluded: an early finish when the buy's `pacing` is `asap`, and an end below `total_budget` when every package has a delivery goal and every goal is projected to be met. A cap, bid or cost control that holds spend back is not excluded. `flight_change_creates_pacing_risk` may now name the media buy as its `affected_resource`. No new capability or webhook. Sellers are not required to emit it.

**Breaking, seller-optimized buys only.** A seller MUST NOT report package `pacing_risk`, or a projection end state, measured against a package `budget` or `daily_budget_cap`. It measures against the package's delivery goal, or failing that its `min_spend_target`. A goal or target of 0 counts as absent. A package with neither gets no `projection`. A cap that limits delivery is still `budget_constrained`. No schema can check this, so no payload becomes invalid.

**Nothing to measure against.** For a media buy whose `total_budget` is 0, or a seller-optimized package with neither a goal nor a minimum, the seller MUST leave `pacing_risk` out of `indicator_types_evaluated` at that level. The state is unknown, not clear.

**Departure from DR-0029.** That record judges a projection end state against "whichever of goal or budget it would reach first". This no longer holds for a package in a seller-optimized buy. Package caps are ceilings there, not amounts the package is expected to reach, so reaching or missing one says nothing about whether it is on pace.

**Who must do what:** a seller that emits package `pacing_risk` or `projection` in seller-optimized buys changes what it measures against. A buyer can now tell which applies from the package it configured. When what a buy or package is measured against changes or is removed, the buyer retires its stored `pacing_risk` for it; the state is unknown until a later snapshot covers it. To a buyer on an earlier release, a seller leaves the media-buy indicator out and keeps its earlier package behavior.

**Experimental notice (January 2027):** this changes what the experimental `media_buy.delivery_projection` surface may assert. It takes effect with 4.0, no earlier than six weeks after this notice is published.

Before, for a package with a $70,000 cap and a $20,000 `min_spend_target` projected to end at $40,000:

```json
{ "projected_spend": 40000, "projected_end_state": "under_delivery", "basis": "platform_model", "as_of": "2099-08-21T00:00:00Z" }
```

After:

```json
{ "projected_spend": 40000, "projected_end_state": "on_pace", "basis": "platform_model", "as_of": "2099-08-21T00:00:00Z" }
```
