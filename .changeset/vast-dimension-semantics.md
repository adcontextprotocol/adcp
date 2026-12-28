---
"adcontextprotocol": minor
---

Add `dimension_semantics` (`required` | `player_hint`) to `product-format-declaration.json`, so a format option can say whether its stated width/height-shaped fields are a hard creative requirement or a player hint. Defaults to `player_hint` for `video_vast` and `audio_vast` (a VAST/DAAST tag carries no width or height; the player picks a `<MediaFile>` rendition), and `required` everywhere else, unchanged. When `player_hint` applies, receivers MUST NOT reject a creative, MediaFile reference, or `create_media_buy` request solely for differing from or omitting the declared size. Rendition-level size constraints that a seller actually needs belong on `media_file_requirements`. Duration is unaffected — `duration_ms_exact`/`duration_ms_range` already express that distinction and are always enforced. Closes #8583.
