---
"adcontextprotocol": patch
---

Compliance storyboards:

- `media_buy_seller` and `media_buy_seller/delivery_reporting` seed only display products (#9542). The runner seeds every fixture before the first phase, so their video fixtures (`sports_preroll_q2`, `outdoor_video_q2`, and the viewability product that only the capability-gated `viewability_delivery` phase buys) made a display-only seller fail at `__controller_seeding__` before discovery, buying or delivery were graded. They are now `sports_display_q2` (728x90), `outdoor_leaderboard_q2` (728x90) and `display_viewability_q2` (300x600, still advertising `viewed_seconds`). The viewability checks are unchanged; `viewed_seconds` and the MRC standard apply to display. Their discovery briefs now ask for display inventory instead of video, so a display-only seller is not steered to an empty result or `input-required` at `get_products_brief`.
- `media_buy_seller/stable_account_id` provisions its per-run account under its own operator, `pinnacle-stable-account.example`, instead of the shared `pinnacle-agency.example` (#9537). Its sandbox, `operator_unit`-scoped account could otherwise match later storyboards that address `acmeoutdoor.example` + `pinnacle-agency.example` without an `operator_unit` (`total_budget_redistribution`, `unrecognized_terms_rejected`, `governance_multi_agent_rejected`) on sellers whose test credentials resolve to sandbox accounts, and fail them with `ACCOUNT_AMBIGUOUS`.
- `storyboard-schema.yaml` > Branch sets > Runner grading now says that steps a moot branch cascade-skipped with `prerequisite_failed` after a failed stateful step in the same phase also grade `peer_branch_taken`, not as coverage gaps (adcp-client#3942).
