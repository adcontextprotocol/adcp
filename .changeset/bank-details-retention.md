---
"adcontextprotocol": minor
---

Make retaining `billing_entity.bank` optional for sellers. A seller that does not keep it declares `get_adcp_capabilities.account.retains_bank_details: false`, accepts the field and discards it. Absent means the seller retains it, as before. Closes #9369.
