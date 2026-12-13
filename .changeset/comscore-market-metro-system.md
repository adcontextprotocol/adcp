---
"adcontextprotocol": patch
---

Add `comscore_market` to the metro system enum (`enums/metro-system.json`), for both targeting and delivery-reporting geo breakdowns.

Meta stopped returning delivery broken down by Nielsen DMA in June 2026; its replacement breakdown reports delivery by Comscore market, a different geography that cannot be mapped onto Nielsen DMAs honestly. Until now a Meta-backed seller could either report no metro breakdown or report Comscore markets under `custom`, where a buyer cannot tell which geography the codes belong to.

`comscore_market` is now a named system wherever the metro system enum is used: `geo-metro` targeting, the reporting dimension systems on offerings and subscription selectors, and the `geo_metros` support declaration in `get_adcp_capabilities` responses (which gains a named `comscore_market` boolean alongside the other named systems). Codes are Comscore's, as published; names appear only as read-side `value_labels`, following the codes-as-identifiers pattern.

Additive only: every value that validated before still validates, and `custom` remains available for systems with no named value.
