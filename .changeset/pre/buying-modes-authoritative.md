---
"adcontextprotocol": major
---

Make a present `media_buy.buying_modes` declaration authoritative, so a seller can say it does not answer briefs. An absent field still means `["brief"]`. Closes #8776.

Breaking: a present `media_buy.buying_modes` that omits `brief` now means briefs are not answered. Earlier releases treated `brief` as implicit. Sellers that answer briefs MUST list `brief`.
