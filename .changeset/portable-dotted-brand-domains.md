---
"adcontextprotocol": major
---

4.0 requires a dotted domain in `BrandRef.domain` and `BrandKey.domain` (#7443). A single label such as `localhost`, `intranet` or `acme` is now schema-invalid. Each label is at most 63 characters and the domain at most 253. Reserved dotted names such as `acme.example` stay valid on the wire. A production resolver accepts only registrable domains and rejects IP literals, special-use names and private network targets.

Who must do what: a caller or agent that sends a single label sends the brand's real domain, or a reserved dotted name for test data.

Before: `{ "brand": { "domain": "acme" } }`

After: `{ "brand": { "domain": "acme.example" } }` in a test, or the brand's own domain such as `acme-corp.com` in production.
