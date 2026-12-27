---
"adcontextprotocol": minor
---

Packages can report an optional `delivery_type`: the delivery guarantee the seller booked, which can differ from the one the product declares. It reuses `enums/delivery-type.json` and appears on `get_media_buys` packages and on the packages echoed by `create_media_buy` and `update_media_buy`. A seller that does not know what it booked omits it. Closes #9438.
