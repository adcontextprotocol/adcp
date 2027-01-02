---
"adcontextprotocol": patch
---

Wording only: `name` on a `sync_accounts` result row is the same value as the Account's `name`. A seller that omits it there must still assign one before the account appears anywhere else, and it should be a real label rather than an empty string. No required list, type or length constraint changes. Refs #9649.
