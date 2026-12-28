---
"adcontextprotocol": major
---

Spell every error, reason and outcome code in UPPER_SNAKE_CASE, and check it in the build. Closes #8885.

Breaking: 236 code values that were lowercase are respelled in 4.0, at 65 enum and const sites, including the request-signing codes in `WWW-Authenticate: Signature error="..."`, trusted-match `error.code`, the decline, refinement, offer and lineage reasons, and the creative event, impairment and account-status reason codes. Each new value is the old one in upper case (`back_in_stock` becomes `BACK_IN_STOCK`). Codes that were already UPPER_SNAKE_CASE keep their names. The v4 compatibility registry lists every rename with a 3.3 and a 4.0 test vector.

`brand.json` `redirect_reason` and `adagents.json` revocation `reason` keep the lowercase values as deprecated, because readers fetch those documents without version negotiation. Publishers send the uppercase value.

`scripts/lint-code-values.cjs` fails the build on a code that isn't UPPER_SNAKE_CASE at a code position: a property named `code`, `reason`, `reasons` or `error`, or ending in `_code`, `_codes`, `_reason` or `_reasons`; an enum file ending in `-code` or `-reason`; and any schema those reference.
