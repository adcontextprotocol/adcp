# Signed fields vectors

Normative vectors for `commercial_terms.signed_fields`
(`media-buy/commercial-terms.json`,
[guide](/docs/media-buy/product-discovery/proposal-negotiation#3-verify-terms-independently)).
`signed_fields` names the top-level members of the terms that `terms_digest`
covers.

Two rules keep a term from sitting in the terms unsigned:

- A party that sends terms MUST list in `signed_fields` every member they
  carry that its own release of the schema defines.
- A party that receives terms whose `signed_fields` names a member the terms
  don't carry, leaves out a member they carry that the schema defines, or isn't
  sorted, MUST NOT accept them.

So the only members left off are ones the sender's release doesn't define.

`vectors.json` contains:

- **`valid`**: terms a receiver accepts, each with its `terms_digest`. The
  digest is `sha256:` plus the base64url SHA-256 of the RFC 8785 (JCS)
  serialization of the members `signed_fields` names together with
  `signed_fields` itself, or of every member when `signed_fields` is absent.
  An unlisted member that no release defines leaves the digest unchanged.
- **`invalid`**: terms a receiver refuses. Each is the `baseline` vector with
  one change, and breaks exactly one rule, named by `fault`.
- **`faults`**: the rule each fault code names.

`change-terms-unlisted` carries the buyer's right to cancel in `change_terms`
and leaves it off the list. Its digest still verifies, so only the
completeness rule refuses it.
