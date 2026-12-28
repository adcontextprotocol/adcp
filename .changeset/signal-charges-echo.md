---
"adcontextprotocol": minor
---

Add `signal_charges[]` to package state (`core/package.json`, and `get_media_buys`' package object), echoing the billing outcome of `signal_pricing_group_rules` (experimental `signals.pricing_groups`, #8058) per selected signal: its `pricing_group`, the `pricing_combination` rule applied, and whether it was actually `charged`. #8058 shipped the pricing-group rule without this echo, so the group fee outcome wasn't auditable on the wire — buyers had to recompute it from the published rules. New shared `core/signal-charge.json`. Closes #8657.
