---
"adcontextprotocol": patch
---

Webhook docs (#9302): `async-response-data.json` is a validation union with no discriminator, and picking a branch by structure can pick the wrong task: a generated model that doesn't enforce the `get_products` branch's `if`/`then` rules admits a failed `create_media_buy` result as a `get_products` response. The webhooks page now says receivers MUST select the result schema by the envelope's required `task_type`, resolving terminal results through the manifest's `task_result_resolution` as polling already does, and not by matching against the union. The MCP and A2A guides point to it. This restates the union's existing rule that a terminal result is validated against its task's own schema. Docs only: the union and the envelope are unchanged; a discriminated union is a 4.0 change.
