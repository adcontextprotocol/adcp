---
"adcontextprotocol": major
---

Rename the media buy's lifecycle state from `status` to `media_buy_status` on every response row that carries it (#4905). This is the same name `create_media_buy` and `update_media_buy` responses already use.

**What breaks.** `media_buy_status` is now the required field, with no alias, on:

- `media_buys[]` in the `get_media_buys` response
- `media_buy_deliveries[]` in the `get_media_buy_delivery` response
- `media_buy_deliveries[]` in the `media_buy_delivery` webhook result
- `core/media-buy.json`

A 4.0 response whose row carries only `status` fails validation.

**Who changes what.** Sellers emit `media_buy_status` on these rows to 4.0 callers and keep sending `status` to 3.x callers. Buyers that read both 3.x and 4.0 sellers read `media_buy_status ?? status`.

Before: `{ "media_buy_id": "mb_1", "status": "active" }`
After: `{ "media_buy_id": "mb_1", "media_buy_status": "active" }`

The values, `status_as_of`, the `status_filter` request field, and the task, creative, account and approval `status` fields do not change.
