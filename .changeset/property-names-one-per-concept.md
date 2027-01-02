---
"adcontextprotocol": major
---

4.0 renames 153 property declarations, with no 3.x alias, so that one concept has one name and a suffix names its type (#8902). Examples: `last_updated` becomes `updated_at`, `valid_until` becomes `expires_at`, `total_steps` becomes `step_count`, `parameters` becomes `params`, the `get_signals` `fields` value `last_updated` becomes `updated_at`, and the SLA `response_max` becomes `max_response_duration`. A 3.x agent still sends and expects the old names. `brand.json`, `adagents.json`, `trust.json`, the registry change feed, the AAO publisher directory, and the schemas they reach are read without version negotiation. They keep each old name beside the new one, deprecated until 5.0. The v4 compatibility registry lists every rename with a vector, and the migration guide lists them under "Renamed in 4.0". The property-name lint now runs in CI, and its baseline only shrinks.
