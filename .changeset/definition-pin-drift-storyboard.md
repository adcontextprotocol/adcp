---
"adcontextprotocol": minor
---

4.0 restores the `media_buy_seller/definition_pin_drift` storyboard and the `definition_pin_probe` compliance test controller scenario withdrawn with definition pins (#8537). The storyboard is introduced in 4.0 and runs only against a seller that advertises the scenario: a cosmetic change to a pinned definition is not drift, a material change after finalize makes `accept_proposal` return `REFERENCE_DEFINITION_CHANGED`, and a material change before finalize returns `unable` with `definition_changed` and `drifted_pins[]`.
