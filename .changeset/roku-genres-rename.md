---
"adcontextprotocol": major
---

Rename the `roku` genre-taxonomy identifier to `roku_genres` in `enums/genre-taxonomy.json`, matching the `{vendor}_genres` pattern every other platform in that enum already uses (`apple_genres`, `google_genres`, `amazon_genres`). Breaking: any consumer comparing this enum by string equality must update. Closes #3457.
