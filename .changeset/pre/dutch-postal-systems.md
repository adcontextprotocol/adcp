---
"adcontextprotocol": minor
---

Register Dutch postal systems: `NL` / `pc4` (four-digit postcode area, such as `1012`) and `NL` / `full` (full postcode, such as `1012 AB`). Sellers declare them under `geo_postal_areas.NL`. `NL` / `postal_code` stays valid, means the full postcode, and is deprecated in favour of `full`. Refs #9546.
