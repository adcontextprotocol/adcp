---
"adcontextprotocol": minor
---

Make retaining `bank` on a business entity optional for sellers. A seller that does not keep it MUST declare `get_adcp_capabilities.account.retains_bank_details: false`, accepts the field and MUST NOT persist, log or forward it; buyers SHOULD omit it. Absent means the seller retains it, as before. Closes #9369.
