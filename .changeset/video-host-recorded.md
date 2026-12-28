---
"adcontextprotocol": minor
---

Give `publisher_host_recorded` the same meaning on `video_hosted` that it has on `audio_hosted`: the publisher's own on-camera talent (host or creator) records the ad read, standalone or built into their own content (a creator "embed"). Before this, the value was declared `audio-specific` with no defined behavior on video, so a seller had no way to declare a product where its own talent films the ad (a video podcast host reading an ad on camera, or a creator filming the brand's script — how creator ad networks sell embeds). Reworded `image.json`'s shared description, `native_in_feed.json` and `sponsored_placement.json`'s "audio-specific" wording to the real reason they omit the value (a talent-recorded read doesn't apply to a still image, a native asset bundle, or a per-item catalog creative). Definition only: no new enum value or field, so nothing that validated before stops validating. Closes #9099.
