---
"adcontextprotocol": major
---

4.0 removes `applies_to_output_format_ids` from the vendor pricing option (`core/vendor-pricing-option.json`), with the other exact `format_ids` fields (#7629). It was the named-format pricing scope of a creative transformer, deprecated in 3.2. Scope a pricing option with `applies_to_output_capability_ids`, which names the `capability_id` values in `creative.supported_formats[]`. The creative-transformer migration guide now teaches that field.
