---
"adcontextprotocol": minor
---

`update_property_list` and `update_collection_list`: `webhook_url` now accepts `null`, and `null` removes the list's webhook. Omitting the field still leaves the webhook unchanged. The old "set to empty string to remove" convention could not work, because the field is `format: uri` and an empty string fails it. The property governance spec also stops saying that a webhook is registered when a list is created: `create_property_list` has no `webhook_url`, so the webhook is set with `update_property_list` after the list exists.
