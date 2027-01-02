---
"adcontextprotocol": minor
---

Let `get_media_buy_delivery` break a package down by search term — the words a person actually typed, as distinct from `by_keyword`'s targeted-keyword grain (#9883). Adds a `search_term` key to `reporting_dimensions`, a `by_search_term` array (with truncated/suppressed/sort echoes), and a `supports_search_term_breakdown` capability. Returned only on request, unlike `by_keyword`.
