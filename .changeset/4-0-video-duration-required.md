---
"adcontextprotocol": major
---

A hosted `video` asset now requires `duration_ms`, as it already requires `width` and `height` (#5668).

The rule applies everywhere the asset appears: creative manifests, `sync_creatives`, `preview_creative`, `build_creative`, carousel card video, product card reference assets, offering asset groups and proposal presentation media. A card or proposal that carries a hosted video needs a duration too. `vast` assets keep `duration_ms` optional. Hosted audio and format or requirement rules do not change.

**Who must do what:** anyone who sends or returns a hosted video asset reads the length from the file and sends it in milliseconds. Do not copy a format's duration limit. 3.x already accepts the field, so it can be sent now. An agent that serves both lines keeps accepting a video without `duration_ms` from 3.x callers.

Before:

```json
{ "asset_type": "video", "url": "https://cdn.example.com/spot.mp4", "width": 1920, "height": 1080 }
```

After:

```json
{ "asset_type": "video", "url": "https://cdn.example.com/spot.mp4", "width": 1920, "height": 1080, "duration_ms": 30000 }
```
