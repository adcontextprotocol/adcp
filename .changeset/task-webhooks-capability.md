---
"adcontextprotocol": minor
---

Add `media_buy.execution.task_webhooks` to `get_adcp_capabilities`: whether the seller delivers a task-completion webhook when a media-buy task (for example `update_media_buy`) takes longer than immediate response time. Default false. State the rule in `task-lifecycle.mdx` and `update_media_buy.mdx`: a seller that doesn't deliver task-completion webhooks MUST still accept `push_notification_config`, complete or accept the task normally, and let the buyer poll with `tasks/get` — it MUST NOT refuse the operation with `UNSUPPORTED_FEATURE` because the request carries the field. The same applies to the envelope fields `adcp_version` / `adcp_major_version`, which are never updates. Found in production: a seller advertising `update_media_buy` with no task webhooks refused every valid update whose buyer SDK attached `push_notification_config`. Closes #8737.
