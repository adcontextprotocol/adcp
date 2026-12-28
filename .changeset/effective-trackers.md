---
"adcontextprotocol": minor
---

Add `effective_trackers` to `list_creatives` and `get_media_buys` creative-to-package assignment rows, returned only when the request opts in with the new `include_effective_trackers` field. It carries the complete trafficking-ready tracker set for that assignment — the creative's own trackers plus the assignment's trackers, in firing order, with the sender's own identity macros (`MEDIA_BUY_ID`, `PACKAGE_ID`, `CREATIVE_ID`) filled in — answering "what do I put in the ad server for this placement?" for hand-trafficked placements (direct deals, connected TV, a publisher whose ad server doesn't speak AdCP). New shared `core/effective-trackers.json`. Scoped to trackers a person puts in an ad server by hand; hosted-media playback trackers are a separate follow-up if anyone asks. Closes #8950.
