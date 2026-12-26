---
"adcontextprotocol": major
---

Require `reach_unit` wherever a forecast or a delivery row states reach, audience size or frequency (#8756). A `DeliveryForecast` and its canonical form must carry `reach_unit` when any point has a `reach`, `audience_size` or `frequency` metric. A delivery row must carry it when it reports `frequency`, as 3.x already requires when it reports `reach`. Without the unit, a frequency of 3 per household and 3 per device look the same on the wire.

A 3.x seller may omit the unit in these cases, so a receiver that serves both lines treats it as unspecified on a 3.x payload. Forecasts and delivery rows that carry none of these metrics are unchanged. Audience sizes on `sync_audiences` are not covered. Recorded under "Changes not checked yet" in the 4.0 compatibility page.
