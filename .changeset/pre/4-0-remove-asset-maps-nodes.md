---
"adcontextprotocol": major
---

Remove the single-object value from creative asset maps (#8477, #9463). Every slot in a creative manifest, a `list_creatives` row, a coordinated `component_assets` entry and a localized variant's assets is now an array of assets, a one-item array for a single-valued slot. The `list_creatives` `asset_types` filter matches the items of each slot array.

The `assets` of a `sync_creatives` creative (`core/creative-asset.json`) keep accepting the single object until the SDK storyboard runner stops building single asset objects.

The training agent accepts both forms from every caller, answers 3.x callers as before, and sends asset maps as arrays to callers served 4.x. The reference creative agent accepts a one-item array for a single-valued slot.
