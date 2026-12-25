---
"adcontextprotocol": minor
---

Add the `aggregator_channel` property type and the `aggregator_channel_id` property identifier type (#9687).

- `aggregator_channel` is a publisher's channel or edition on a third-party content aggregator or syndication platform, such as Apple News, Google News Showcase, MSN Start or SmartNews. Before this, a syndication partner holding only a publisher's aggregator ad rights had no accurate type: `website` and `mobile_app` misstate the surface and point verifiers at `ads.txt` or `app-ads.txt` files that don't cover it.
- `aggregator_channel_id` is namespaced by platform, as `facility_id` is by authority: `<platform>:<channel id>`. Known slugs are `apple_news`, `google_news_showcase`, `msn_start` and `smartnews`; new slugs may be added without a schema change. The channel ID is kept as the platform issues it.
- `publisher_domain` stays the publisher whose content the channel carries, and authorization is checked against that domain's `adagents.json`. The aggregator's domain is never the authorizing domain.
- No `ads.txt` or `app-ads.txt` evidence applies to the type. AgenticAdvertising.org's hosted supply-path verifier now accepts the type and identifier, and doesn't borrow web or app evidence for them.

Additive. Properties listed under the interim guidance as `mobile_app` with a `network_id` of `<platform>:<channel id>` should move to `aggregator_channel` with an `aggregator_channel_id` of the same value; see [aggregator channels](https://adcontextprotocol.org/docs/governance/property/adagents#aggregator-channels).
