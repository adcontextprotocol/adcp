---
"adcontextprotocol": patch
---

Fix `docs/creative/canonical-formats.mdx`'s Meta Reels feature table: a per-card `cta`'s text asset carries its value under `content` (`core/assets/text-asset.json`'s actual member name), not `text`. Docs-only; no schema change. Closes one of #8628's four points (the `assets.cta.text` naming); the other three (which SHOULD/details key, whether the code applies to a per-card `cta`, whether `image_carousel` should declare `cta_values`) are genuine wording-ambiguity questions left for the issue to track.
