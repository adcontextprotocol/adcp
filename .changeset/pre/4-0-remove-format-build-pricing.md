---
"adcontextprotocol": major
---

4.0 removes the format-level build and pricing surface and the `get_creative_delivery` pagination alias, which 3.x marked `x-removed-in: "4.0.0"` (#9463):

- `input_format_ids`, `output_format_ids`, `pricing_options` and `canonical_parameters` on `core/format.json`, with the rule that required `canonical` beside `canonical_parameters` (#8377). Use `list_transformers` for build capability and pricing, and `v1_format_ref` on the v2 `ProductFormatDeclaration`.
- `include_pricing` on the creative-agent `list_creative_formats` request, with the rule that required `account` beside it (#8377). `account` on both `list_creative_formats` requests stays until #8757 retires the task.
- `pagination.total` on `get_creative_delivery` (#8383). Use `pagination.total_count`.
