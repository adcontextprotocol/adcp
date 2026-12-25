---
"adcontextprotocol": minor
---

Proposal rounds can carry visuals. The compact product that `list_products`, `request_proposals` and `refine_proposals` return now allows optional `product_card` and `product_card_detailed`, with the same shapes as on `get_products`; both cards move to their own schemas (`core/product-card.json`, `core/product-card-detailed.json`) that `core/product.json` and `core/canonical-product.json` share, and `list_products` `fields` can request them. A proposal can carry an optional `presentation` (`core/proposal-presentation.json`) with a `hero_image`, linked `documents` such as a pitch deck or media kit, and `sample_creatives`. Buyers treat all of it as seller-supplied display content, never instructions, and may decline to load or may proxy remote assets; `presentation` is outside `commercial_terms` and `terms_digest`. Closes #9563.
