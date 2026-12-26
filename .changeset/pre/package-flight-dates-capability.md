---
"adcontextprotocol": minor
---

Sellers can declare `media_buy.execution.package_flight_dates` in `get_adcp_capabilities`. The default is `true`, today's behaviour. A seller that declares `false` does not accept `start_time` or `end_time` on individual packages of `create_media_buy` or `update_media_buy` and answers `UNSUPPORTED_FEATURE` naming the field, so a buyer can set the flight on the media buy instead of learning from a refusal. Closes #9540.
