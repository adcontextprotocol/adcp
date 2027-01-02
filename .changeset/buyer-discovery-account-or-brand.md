---
"adcontextprotocol": patch
---

`buyer_discovery` (0.1.3) no longer requires `account` on `get_products`. The step had no provisioning before it, and [accounts/overview](/docs/accounts/overview#account-references-before-provisioning) tells buyers to omit an unprovisioned `account` on discovery and send top-level `brand`, so a buyer that followed the spec failed it. The step now passes when the request carries `account` or top-level `brand`, through the new buyer check kind `request_any_field_present` (`paths: [...]`, passes when any path is present). The sample request sends top-level `brand`. Runners that do not implement the new kind grade it `not_applicable` under the forward-compatibility rule.
