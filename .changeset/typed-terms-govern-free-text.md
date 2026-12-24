---
"adcontextprotocol": major
---

In signed `commercial_terms`, a typed member governs conflicting free text (#9444, rule 1). Where free text in `commercial_terms` conflicts with a typed member of the signed terms, the typed member governs, and free text never grants authority, adds an action, or overrides a typed member. Identifiers and codes are not free text. The rule sits beside the acceptance rule in "Verify terms independently" (proposal negotiation) and extends to every free-text member what AdCP already says for `change_terms[].description` and acceptance-policy rule descriptions.

No payload changes, but the rule settles what conflicting signed terms mean: under 3.x two parties could read the same signed bytes differently and both conform. Recorded under "Changes not checked yet" in the 4.0 compatibility page. The `x-display-only` marker and its lint (rules 2 and 3 of #9444) are left for 4.x.
