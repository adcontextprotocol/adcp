---
"adcontextprotocol": minor
---

Add `creative_policy.accepted_ad_servers`, modeled on the existing `accepted_verifiers` precedent: which third-party ad-serving or tag vendors a product accepts creative tags from, each entry a BrandRef plus required `hosts` (matched exactly, no implied subdomains) and optional `asset_types`. A tag from an unlisted vendor is rejected at `sync_creatives` or assignment with the new `AD_SERVER_NOT_ACCEPTED` error code, mirroring `PROVENANCE_VERIFIER_NOT_ACCEPTED`. Some inventory owners (Apple News, Amazon DSP) already restrict which ad servers they accept tags from; AdCP had no way to say this on a product, so buyers found out only from a rejection after booking. Closes #9795.
