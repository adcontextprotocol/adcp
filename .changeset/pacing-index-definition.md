---
"adcontextprotocol": minor
---

Define what `pacing_index` is measured over: it was ambiguous between the requested reporting period, the flight to date, and the pacing baseline after a mid-flight change, each giving a different value for the same delivery. Clarified at all 5 sites (`get_media_buy_delivery`'s media-buy and package rows, the delivery webhook's matching rows, and the `get_media_buys` snapshot) that `pacing_index` is flight-to-date delivery against the current budget, goal and flight — independent of `reporting_period`, matching the ad-server convention (GAM's delivery indicator, DV360's % flight pacing) of reporting against elapsed flight, not a requested date range. Added `pacing_as_of` (the latest delivery the index was computed from) at the 4 sites that didn't already carry an equivalent timestamp; the `get_media_buys` snapshot already has its own `as_of` and needs no new field. Closes #9297.
