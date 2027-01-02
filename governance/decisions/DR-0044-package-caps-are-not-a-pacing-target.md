---
id: DR-0044
title: In a seller-optimized buy, a package is never judged against its cap
class: breaking
status: proposed
date: 2027-01-02
supersedes: DR-0029  # in part: what an end state is judged against, for a package in a seller-optimized buy, from 4.0
refs: ["#9247", "PR #9917", "#9603", "DR-0029"]
dissent: "none on #9247 or PR #9917"
---

## Decision

From AdCP 4.0, in a seller-optimized buy, package `budget` and package `daily_budget_cap` are ceilings. A seller MUST NOT judge a package against either one when it reports package `pacing_risk` or a projection's `projected_end_state`.

What the package is judged against follows from how it is configured:

1. **Its own delivery goal**, when it has one. The goal is judged as in a fixed-allocation buy. If a cap stops delivery before the goal is met, the goal is missed.
2. **Its accepted `min_spend_target`**, when it has no goal. Projected to end materially below the target, the package has `pacing_risk`, and the end state is `under_delivery`. Projected to meet or pass it, the end state is `on_pace`. No other end state applies.
3. **Nothing**, when it has neither. There is no judgment to report. The seller sends no `projection` and leaves `pacing_risk` out of the package's `indicator_types_evaluated`, so the state is unknown, not clear.

A goal or target of `0` counts as absent. A cap that limits delivery is reported as `budget_constrained`.

This amends one ruling of DR-0029: that an end state is judged against "whichever of goal or budget it would reach first". That ruling still holds for fixed-allocation buys, and for buyers served a release before 4.0. The rest of DR-0029 stands, including that a projection is advisory and is not a delivery record.

## Rationale

DR-0029 treats a package budget as an amount the package is expected to reach. That is right when the buyer fixes each package's budget. It is wrong when packages share one total and the seller decides where the money goes. There, a package budget is only the most the package may spend, and DR-0029 does not mention that case.

**Judging against a cap flags healthy buys.** Package caps may add up to more than the total, and that headroom is what lets the seller move money. When every package has a cap and the caps exceed the total, at least one package must end below its cap even if the whole total is spent well. DR-0029's rule can call that package `under_delivery`.

**It also lets two conformant sellers disagree.** One applies the rule as written and flags a package on most such buys. Another reads a cap as a ceiling and flags nothing. A buyer can't act on the signal without knowing which reading the seller used.

**The minimum-spend target is the next best measure.** It is the only other amount the buyer asked the seller to aim for on that package. It stays a soft target: reporting a projected miss creates no obligation.

**It needs a major release.** `pacing_risk` is a stable signal, and a seller that judges a package against its cap conforms today. In a 4.x minor this could only be a SHOULD NOT, which would leave both readings conformant.

The cost is that a package with both a goal and a minimum-spend target is judged only against the goal, so a missed minimum on that package is not visible on its own. That keeps one state per package.

## Implications

**This record settles:**

- what package `pacing_risk` and `projected_end_state` are judged against in a seller-optimized buy, from 4.0;
- that a package with no goal and no minimum-spend target has no end state.

**This record does not settle:**

- the seller's thresholds for "materially", or its method. Those stay the seller's own, as in DR-0029;
- `pacing_risk` on the media buy, which PR #9917 adds and defines. It is judged against `total_budget` and contradicts no earlier record;
- a projection on the media buy, or a package projection that carries numbers and no end state. #9603 proposes both for 4.x. Neither would judge a package against its cap, so neither needs to change this record.

PR #9917 carries the specification text, and this record changes no schema. Whether a seller follows the rule can't be seen from its responses, so there is no conformance check for it.
