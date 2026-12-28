---
"adcontextprotocol": minor
---

Add `linkedin_member_id`, `linkedin_member_handle`, `linkedin_organization_id` and `linkedin_organization_handle` to `enums/distribution-identifier-type.json`, following the #8995 pattern: a member profile and a company/showcase page are separate namespaces, each with a stable numeric canonical ID and a vanity-name handle alias that normalizes to `@` plus the lowercased name. Also reword `apple_podcast_id` and `spotify_collection_id` to say the ID covers both audio and video shows, so no one adds a duplicate video-specific type for either platform. Closes #9098.
