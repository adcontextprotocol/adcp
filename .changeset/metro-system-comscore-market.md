---
"adcontextprotocol": minor
---

Add `comscore_market` to the metro system enum (`enums/metro-system.json`), for both targeting (`geo_metros`) and delivery-reporting geo breakdowns. Meta stopped returning Nielsen DMA delivery breakdowns on 22 June 2026; its replacement, Comscore market codes, is a different geography that cannot be mapped onto `nielsen_dma` or safely reported under `custom`. `get_adcp_capabilities.media_buy.execution.targeting.geo_metros` gets a matching `comscore_market` boolean. The pinned capabilities worst case moves from 110,973,691 to 110,973,779 bytes. Closes #9511.
