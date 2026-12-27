---
"adcontextprotocol": patch
---

Proposal guidance: sellers SHOULD write every timestamp in `commercial_terms` in UTC with the `Z` designator. `terms_digest` binds the terms as written and AdCP 4.0 accepts only `Z` timestamps, so terms issued now still validate and verify under 4.0. Refs #9122.
