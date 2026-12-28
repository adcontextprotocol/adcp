---
"adcontextprotocol": patch
---

Schema corrections from the 4.0 red-team pass that the docs PRs (#9483 to #9489) left out because they live under `static/schemas/source/**`. Each one is a description, example or nullability correction, and none changes what a conformant sender emits.

- `core/registry-event.json` (nullability): `authorization.*` payload `signing_keys` now accepts `null`, which the registry feed already emits on base-row authorization events when the publisher declared no keys, and which `docs/registry/index.mdx` already documents. An empty array is still rejected.
- `core/start-timing.json` (`oneOf` overlap): the date-time branch adds `not: { const: "asap" }`, so `"asap"` matches only its own branch under validators that treat `format` as an annotation (for example Python `jsonschema` by default). Under a format-asserting validator the accepted set is unchanged; `tests/oneof-overlap-resolution.test.cjs` checks both.
- `aao/agent-publishers.json` (description): `agent_url` now describes the echo the directory returns. Path case and a non-root trailing slash are preserved and significant, per `docs/aao/directory-api.mdx`.
- `a2ui/component.json` (description): `parentId` is omitted on the root component, not `null`.
- `creative/list-creatives-request.json` (descriptions): `include_purged` names the response's `purge.kind`, `purge.at` and `purge.reason_code`, and `include_webhook_activity` lists all five event types the response carries.
- `creative/creative-status-changed-webhook.json` (description): `reason_code` points to `docs/creative/specification.mdx#lifecycle-webhooks` instead of a page that does not exist.
- `extensions/index.json` and its generator in `scripts/build-schemas.cjs` (description): extensions are declared in `extensions_supported` on `get_adcp_capabilities`, not in the agent card.
- `core/version-envelope.json` (description): `adcp_major_version` says that a major-only request is served the oldest release in that major (DR-0034), replacing "assumes its highest supported version". The no-version default stays on `adcp_version` ("server default").
- `core/protocol-envelope.json` (examples): the five examples now validate against the task schemas they depict (`list_products`, and the `create_media_buy` submitted, input-required, success and error shapes), using registered error codes and no undefined fields. They are kept minimal because every projected MCP response schema carries them.
