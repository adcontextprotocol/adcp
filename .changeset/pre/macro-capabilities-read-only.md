---
"adcontextprotocol": minor
---

Mark `macro_resolution_capabilities` on `product-format-declaration` as `readOnly`. The seller's platform derives it when the product is published, so a client never authors it. A read returns it. A write that sends it must send the value the read returns for that `format_option_id`, or omit it, and a different value is rejected with `INVALID_REQUEST` naming the field in `error.field`. The rule applies to `build_creative` `representation_destination.format_option`, which the destination seller already verifies against its current product. Closes #9562.
