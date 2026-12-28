---
"adcontextprotocol": minor
---

Add the missing `minItems: 1` to `errors[]` on 7 failed-response branches that required `errors` but didn't bound it: `content-standards/create-content-standards-response.json`, `calibrate-content-response.json`, `get-content-standards-response.json`, `list-content-standards-response.json`, `get-media-buy-artifacts-response.json`, `validate-content-delivery-response.json`, and `creative/get-creative-features-response.json`. The failed-response envelope (`{context, errors, ext}`, `errors` required) states `minItems: 1` at the large majority of its other sites; these 7 let `{"errors": []}` validate as a failure with no error, where every sibling failed response rejects it. Small real tightening: an empty `errors` array on these 7 specific branches now correctly fails validation, matching the convention everywhere else. Closes #8516.
