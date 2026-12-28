---
"adcontextprotocol": minor
---

Add `products_without_hold` to `core/canonical-proposal.json`: when `hold_policy.available` is `false` because at least one allocated product can't be held, this optional array names the `product_id` values (from the proposal's own `commercial_terms.purchases`) that prevent the hold. Before this, a proposal that can't hold said only that nothing will be held, not which product caused it, so a buyer couldn't tell which product to drop to get a hold or ask for a new proposal without it. Informational: it binds nothing and doesn't change how finalize works, and it carries forward unchanged from draft to committed proposal, as `hold_policy` does. Also adds `without` to the property-name lint's `relationTokens` (`scripts/lint-property-names-registry.json`), fixing a false `singular-array` finding on this name: `products` is the plural head before the preposition, `hold` the singular head after it. Closes #9183.
