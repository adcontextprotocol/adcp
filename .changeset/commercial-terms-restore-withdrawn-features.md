---
"adcontextprotocol": minor
---

4.0 restores the three features withdrawn from 3.3 because `commercial_terms` was closed (#8537), as ordinary optional properties (DR-0040): definition pins (`commercial_terms.definition_pins`, `core/definition-pin.json`, `REFERENCE_DEFINITION_CHANGED`, the `definition_changed` refinement reason with `drifted_pins[]`, and the preimage vectors), purchase rights (`purchases[].rights[]` on `brand/rights-scope.json`, which `rights-terms` composes again, and the `paid_amplification` and `content_reuse` uses), and installment selection (`purchases[].installments`, experimental `media_buy.installment_selection`). `installment_changes` stays the `media_buy.installment_refinement` surface; a seller that declares both may answer it with purchase installments.
