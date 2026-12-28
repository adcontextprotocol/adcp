---
"adcontextprotocol": minor
---

Add `recommended_chars` to canonical slots (`formats/canonical/_base.json`) and `core/canonical-projection-slot-override.json`: an advisory display length, shorter than `max_chars`. Some platforms accept more copy at the API than they reliably display — the API takes up to `max_chars`, but the platform's own UI warns that copy past `recommended_chars` may be truncated in some placements. A buyer or creative agent had no way to tell these two lengths apart, so it either targeted the hard limit and shipped copy the seller truncates, or targeted the display limit and rejected copy the API actually takes. Gated the same way as `max_chars` (valid only for `text`/`markdown`/`brief` slots). Never a validation failure on its own — a longer value up to `max_chars` is still accepted; SHOULD be at or below `max_chars` when both are set, stated in prose since draft-07 can't express a cross-property bound generically. Closes #8615.
