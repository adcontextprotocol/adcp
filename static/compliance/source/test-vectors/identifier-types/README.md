# Typed identifier vectors

Reference verdicts for typed identifiers (`core/identifier.json`), the
`{type, value}` pair that names a website, app, show, channel or platform
account wherever one appears ([#6538](https://github.com/adcontextprotocol/adcp/issues/6538)).

`vectors.json` contains:

- **`positions`**: every role an identifier plays, as a schema and an instance
  template whose `"$identifier"` marks where the identifier goes: a property, a
  collection distribution, a collection filter, a downstream connection's
  account, a published post's author and an attestation subject.
- **`vectors`**: valid and invalid identifiers. A vector gets the same verdict
  in every position, except a position that `valid_in` names. Each invalid
  vector differs from its valid `twin` only in the field `fault_at` names, and
  every validation error points at that field, so it fails for exactly one
  reason.

A core type gets a value pattern only where its issuer publishes a format
rule. Each pattern's `$comment` in `core/identifier.json` quotes the rule and
links an archived or commit-pinned copy of the source. Types without a
published rule, such as `tiktok_id`, accept any string.

`tests/identifier-type-vectors.test.cjs` replays every vector in every position
and proves each invalid vector single-fault.
