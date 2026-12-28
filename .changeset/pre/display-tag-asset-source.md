---
"adcontextprotocol": patch
---

Canonical `display_tag` declares an optional `asset_source` parameter, matching the `display_html` projection (#9368).

The reference projection of `display_html` (and `static/test-vectors/html-markup-legacy-projection.json`) maps it to `display_tag` with `asset_source: "buyer_uploaded"`, but `formats/canonical/display_tag.json` defined no `asset_source`. A verifier comparing a seller's `display_tag` option with that projection read the missing parameter as a contradiction, even though the seller had no parameter to set.

`display_tag` now declares `asset_source` with `buyer_uploaded` as its only value and its default. A display tag is buyer-supplied markup or a buyer-served ad-request URL, so no seller- or agent-produced source applies. An option that omits `asset_source` stays valid and means `buyer_uploaded`, so it matches the projection.

No new capability. `display_tag` params were already open (`additionalProperties: true`), so the projected value always validated. Declaring the field does refuse an `asset_source` other than `buyer_uploaded` on `display_tag`, a value no schema defined for it and no reference catalog, vector or example in this repository uses.
