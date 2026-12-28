---
"adcontextprotocol": major
---

AdCP 4.0 removes the 3.x compatibility tasks `get_products`, `create_media_buy`, `update_media_buy` and both `list_creative_formats` (media buy and creative), with their request, response and async-response schemas ([#8757](https://github.com/adcontextprotocol/adcp/issues/8757)).

**What to call instead.** `list_products`, `request_proposals`, `refine_proposals` and `decline_proposals` for `get_products`; `buy_products` and `accept_proposal` for `create_media_buy`; `control_media_buy`, or `refine_proposals` with `accept_proposal` for commercial changes, for `update_media_buy`; `sync_creatives` for creatives sent with a buy; product `format_options[]` and `creative.supported_formats[]` for `list_creative_formats`. The full table is in the [4.0 compatibility guide](https://docs.adcontextprotocol.org/docs/reference/migration/v4-compatibility#compatibility-tasks).

**Also removed**, because only those tasks used them: the `core/product-filters`, `core/proposal`, `core/product-allocation`, `core/format`, `core/overlay`, `core/canonical-projection-ref`, `core/canonical-projection-slot-override`, `media-buy/package-request`, `media-buy/package-update`, `enums/format-id-parameter`, `enums/creative-agent-capability` and `enums/wcag-level` schemas, and the removed tasks' values in `enums/task-type`.

**Changed on surviving schemas.** `governance_enforcement` claims and `check_governance.tool` no longer name `create_media_buy` or `update_media_buy`. A `product.execution_requirement.required_for` list names `buy_products` or `accept_proposal` where it named `create_media_buy`. The compact request schemas no longer declare a legacy fallback.

3.x agents and callers are unaffected: every 3.x release keeps the four tasks. An agent that advertises 4.0 neither lists nor serves them on a 4.x request.
