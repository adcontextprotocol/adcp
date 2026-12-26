---
"adcontextprotocol": major
---

4.0 removes governance, property-list and brand fields that 3.x deprecated (#9463):

- The body-level `signature` marker on property-list change webhooks (`property/property-list-changed-webhook.json`), which 3.x required as the literal `rfc9421` (#8384). Deliveries authenticate through the RFC 9421 headers alone.
- The verdict `pass` in `enums/binary-verdict.json` and in `get_media_buy_artifacts` `local_verdict` (#8791). Use `passed`.
- The single-string form of each `get_brand_identity` `colors` role (#8477). Send a one-item array. `brand.json` keeps the single string until 5.0.
- Inline `service_account.credentials` on secured asset access (`content-standards/artifact.json`, #5699), deprecated in 3.2. The `service_account` method stays open, as DR-0036 requires, so a stray `credentials` is an undeclared property that the conformance runner reports.

The training agent sends `passed` and array colors only to callers on 4.x, and 3.x callers keep getting `pass` and single strings. The registry change feed's compliance-track `pass` (`core/registry-event.json`) is not removed, because AAO serves that feed without version negotiation.
