---
"adcontextprotocol": minor
---

Add `sandbox` to `enums/principal-relationship-status.json`: the seller admitted the caller to sandbox access only, under `account.agent_onboarding.sandbox` or an equivalent process, with no commercial relationship. Before this, a caller in that state got `relationship` omitted entirely (the identity-established reading), so it had no way to learn that it's sandbox-only, when access lapses, or what to do next — `pending_approval` would wrongly imply a review is happening, and `active` would claim a standing the seller never granted. `expires_at` and `setup` now also apply while `sandbox`. Additive: `relationship` is experimental in 3.3. Closes #8806.
