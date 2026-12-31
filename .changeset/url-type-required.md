---
"adcontextprotocol": major
---

`url_type` is now required on every URL asset (`core/assets/url-asset.json`, #2986). Anyone who sends a URL asset must add it: buyers, creative agents, and sellers that return URL assets in product cards, proposal documents or sample creatives. Set it from what the receiver does with the URL: `clickthrough`, `ad_request`, `tracker_pixel`, `tracker_script` or `file`. This holds even where the slot already fixes the answer, such as `state_click_urls`. The role-based fallback now applies only to payloads from 3.x senders, and receivers still must not guess.

`file` is a new value for a file the receiver downloads and uses with the creative, such as a WebVTT or SRT captions file (`subtitle_file`). None of the other values fits one. 3.x schemas do not list `file`, so leave `url_type` off a file URL sent to a 3.x peer.

Before:

```json
{ "asset_type": "url", "url": "https://track.example.com/imp" }
```

After:

```json
{ "asset_type": "url", "url_type": "tracker_pixel", "url": "https://track.example.com/imp" }
```

A receiver that serves both lines keeps accepting URL assets without `url_type` from 3.x callers. See `url_type_required_in_4_0` in the 4.0 compatibility guide.
