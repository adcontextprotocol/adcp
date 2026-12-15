---
"adcontextprotocol": major
---

Creative read-surface fixes from the 4.0 red-team pass (#9471):

- `get_creative_delivery` now pages by cursor end to end. The request already took `pagination.cursor`, but the response returned only `limit`/`offset`, so a buyer could not ask for page 2. The response's `pagination` gains `cursor`, which sellers MUST return whenever `has_more` is true. `limit` and `offset` are no longer required; they are deprecated and marked `x-removed-in: 4.0.0` next to the existing `total` alias, and registered in `v4-compatibility.yaml`.
- `preview_creative` batch results no longer require `creative_id`. A request item that sends only an inline `creative_manifest` has no creative ID, so sellers had to invent one. Buyers correlate results by array position, which the schema already guarantees.
- `enums/asset-content-type.json` adds `display_tag`, `card`, `pixel_tracker`, `vast_tracker` and `daast_tracker`, so it matches the `asset_type` discriminators of `core/assets/asset-union.json`, and filters can select those assets.
- `list_creatives` `fields` can select `revision_id` and `seller_revision`.

The breaking parts are for readers: `pagination.limit`/`offset` and batch `results[].creative_id` may now be absent.
