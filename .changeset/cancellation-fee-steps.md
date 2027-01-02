---
"adcontextprotocol": minor
---

Let `cancellation-policy.json` express stepped cancellation fees, such as 50% at 28+ days' notice, 75% at 14-27 days, 100% under 14 days (#9737): a new `fee_steps[]` (each with `min_notice` and a `cancellation_fee`), `notice_measured_to` (`effective` or `flight_start`, for terms that count notice back from the campaign's start rather than the cancellation's effective date), and a new `percent_commitment` fee type (a share of the full committed budget, unlike `percent_remaining`'s share of what's undelivered). All three are optional and additive; a policy using none of them means exactly what it meant before. `notice_period` is now required only when `fee_steps` is absent, per the issue author's stated 4.0 preference.
