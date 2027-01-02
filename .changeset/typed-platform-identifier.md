---
"adcontextprotocol": major
---

One typed identifier for every identified thing, platform accounts included (#6538). `enums/identifier-types.json` absorbs `enums/distribution-identifier-type.json`, which is deleted, and an identifier's `type` takes the open form #9002 proposes: a core value, or an extension term written `{domain}:{KEY}` (new `core/extension-term.json`). Property, placement, collection-source, collection-filter, collection-list and distribution identifiers now `$ref` `core/identifier.json` instead of inline copies, so each value is checked against its type wherever it appears. `platform_channel_id` stays valid only next to a `publisher_domain` (new `core/distribution-identifier.json`), deprecated in 4.0.0 and removed in 5.0.0.

A downstream connection's `resource_ref` names its account as `identity` (`core/identifier.json`) and drops `identity_id`, `handle` and `profile_url`. A published post's `identity_ref` is a typed identifier instead of an object with `handle`, `profile_url` and `platform_identity_id`. `core/attestation-subject.json` gains an `identifier` branch, so a claim about an account names it the same way.

A core type whose issuer publishes a format rule now gets a value pattern in `core/identifier.json`, each citing its source: Apple bundle IDs, Android application IDs, ASINs on Fire TV, Podcasting 2.0 GUIDs, PodcastIndex feed IDs, IMDb title IDs, EIDR content IDs, X user IDs and handles, Facebook Page IDs and handles, and Snapchat profile IDs and handles. Types without a published rule stay plain strings. `static/compliance/source/test-vectors/identifier-types/` holds valid and invalid single-fault vectors, each checked in every position an identifier appears.
