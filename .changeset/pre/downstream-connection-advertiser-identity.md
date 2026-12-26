---
"adcontextprotocol": major
---

The downstream connection type `publisher_identity` is renamed `advertiser_identity` (`core/downstream-connection-requirement.json` `connection_type`, #7783). The value names the advertiser's identity the ads run as: the creator, page, channel, organization or profile, usually the one that owns the source posts. Everywhere else in AdCP, "publisher" means the seller's media owner, so the old name misled buyer agents. 3.3 shipped without an alias, so 4.0 removes `publisher_identity` with no 3.x deprecation: a 4.0 schema rejects it. A 3.x agent still sends and expects `publisher_identity` with the same meaning. `resource_ref.identity_id` and `published_post.identity_ref` keep their names.
