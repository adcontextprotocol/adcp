---
"adcontextprotocol": minor
---

Add optional `fonts` to `brand_kit_override` on `BrandReference`, so a caller can state brand typography inline when brand.json is missing or stale. The override is deliberately narrower than `fonts` on brand.json: only the `primary` and `secondary` roles, with at most 8 `files[]` per role, because the override sits inside every BrandReference and its size is multiplied across the capabilities document. Each role keeps both forms brand.json allows (a CSS font-family string, or a structured object with `family` and `files[]`). The field merges by role: an override role replaces that role's brand.json entry and the other role is inherited. Consumers should load `files[].url` only from a host they control. The pinned worst-case capabilities document moves from 99,198,613 to 110,973,753 bytes, and open positions from 193 to 195. Closes #9604.
