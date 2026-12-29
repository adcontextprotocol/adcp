---
"adcontextprotocol": major
---

Give every value list one source (#9820). Lists that restate names defined elsewhere are generated from their source with `x-derived-from` (notification subsets from `enumMetadata` anchors and payloads, `task-type` from the task request schemas, slot asset types from the asset schemas, metric lists from `available-metric` metadata) or reference it; deliberate selections declare `x-subset-of`, and objects keyed by an enum use `propertyNames` or declare `x-keys-from`. `scripts/lint-schema-vocabularies.cjs` checks all three and regenerates derived lists with `--write`; the inline-enum drift lint reads `x-subset-of` and its allowlist is gone. `adcp-protocol` is the one protocol list, in snake_case. Breaking: `media_buy_delivery` leaves `task-type`, `object` leaves the slot asset types, enum-keyed maps reject other keys, and the protocol values `media-buy` and `sponsored-intelligence` become `media_buy` and `sponsored_intelligence`.
