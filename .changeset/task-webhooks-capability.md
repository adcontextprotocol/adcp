---
"adcontextprotocol": minor
---

Add `media_buy.execution.task_webhooks` to `get_adcp_capabilities`: whether the seller delivers a task-completion webhook when a media-buy task (for example `buy_products`) takes longer than immediate response time. Absent means not stated; only an explicit `false` means the seller doesn't deliver them. Either way, see the server-side tool wrapper conformance rule in `security.mdx` and the buyer-facing polling guidance in `task-lifecycle.mdx` for what that seller still has to do. Found in production: a seller advertising `update_media_buy` with no task webhooks refused every valid update whose buyer SDK attached `push_notification_config`. Closes #8737.
