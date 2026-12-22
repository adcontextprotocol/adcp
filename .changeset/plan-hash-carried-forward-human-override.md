---
"adcontextprotocol": patch
---

Governance: the campaign-governance specification's `plan_hash` canonicalization now states that a `human_override` the governance agent carries forward from an earlier sync is not part of a later re-sync's preimage, matching the lifetime rule and the reference agent. Two new plan-hash test vectors pin the pair: a supplied `human_override` is hashed in, and a carried-forward one left out of the re-sync that omits it.
