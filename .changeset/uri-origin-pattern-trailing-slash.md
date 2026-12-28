---
"adcontextprotocol": patch
---

Fix the origin-shaped URL pattern (`attestation-capabilities.json`, `attestation-issuer.json`, `product-audience-evidence-requirements.json`, `error-details/governance-agent-not-accepted.json`) to admit a trailing `/`. These fields are declared `format: uri` alongside `pattern: ^https://[^/?#@]+$`, but a URL with an empty path normalizes to one with `/` under WHATWG URL serialization — so any value that round-trips through a conforming URL parser (e.g. `https://issuer.example` → `https://issuer.example/`) was rejected by the pattern that was supposed to admit it. Loosens validation only: every previously-valid value stays valid. Closes #8923.
