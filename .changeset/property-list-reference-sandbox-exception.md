---
"adcontextprotocol": minor
---

Compliance storyboards (#9875): a `property_list_reference` check may run in a storyboard that requires `fixture_account_resolution_runner`. It proves that a list resolves for a recipient without an account, so its requests name none. `sandbox_account_guard` now allows them, but only for lists the run created in a confirmed sandbox account, and only in a session that carries nothing but the issued list credential. An issued credential equal to one the runner already holds fails the check and is never sent.
