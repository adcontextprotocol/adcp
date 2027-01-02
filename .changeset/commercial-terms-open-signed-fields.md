---
"adcontextprotocol": minor
---

Commercial terms are open in 4.0 (DR-0040, #8756). The 25 closed locations in `commercial-terms` and the schemas inside it open, so a new term is an ordinary property. `core/canonical-metric-qualifier.json` stays closed as a join key. `core/sla-window.json` still rejects `clock` and `business_calendar_id`, and `change-term.json` still rejects `review_sla`, now as named rejections. New optional `commercial_terms.signed_fields` lists the top-level members `terms_digest` covers, as HTTP Message Signatures list covered components; without it every member is signed, as in 3.3. The #8884 acceptance rule binds every signed member, and a member `signed_fields` doesn't name is not a term. A sender lists every member it carries that its release defines, and a receiver refuses terms whose `signed_fields` leaves one out, names a member the terms don't carry, or isn't sorted. Vectors in `test-vectors/signed-fields/`.
