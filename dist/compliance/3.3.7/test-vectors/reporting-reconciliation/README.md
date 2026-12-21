# Reporting reconciliation fixture

This directory is the protocol-owned, portable fixture for managed-reporting
resource inspection, immutable post-official adjustments, and consumer receipts. SDKs consume the same
`scenario-index.json` and exact asset bytes; they do not copy or recreate the
manifests, report objects, canonicalization vectors, or receipt bodies.
The initial manifest, rows, row schema, report definition, and canonicalization
inputs were promoted from the TypeScript SDK revision recorded in the scenario
index; this protocol copy is authoritative for subsequent changes.

## Integration

1. Pin an immutable AdCP compliance version or protocol commit.
2. Validate `scenario-index.json` against `scenario-index.schema.json`.
3. Verify every cataloged asset's byte length, SHA-256, and SHA-512 before
   parsing it.
4. Load the obligation, revision, adjustment, materialization, manifest, report
   definition, row schema, and canonicalization contract named by `base_inputs`.
5. Apply each scenario's parameterized `mutation` operation to a fresh copy of
   those inputs, then reconcile it. `resource_reads` is the exact trace to
   assert, not a script that replaces the mutation recipe.
6. Assert the error classification, read count, outcome, and receipt behavior.
7. Validate receipt requests and acknowledgements with the schemas named in
   `protocol.schema_ids`.
8. Execute `post_official_adjustment`: retain the external billing system's supporting-evidence revision
   and original receipt unchanged, verify the adjustment's JCS digest, and
   record the exact accepted adjustment receipt.
9. Execute every vector in `coverage-aggregation.json` and compare the complete
   `expected_coverage` object. The mixed-support vector classifies its sole media
   buy as partially covered even though it has no package denominator; the
   explicit empty-denominator vector is full.
10. In `revision-coverage.json`, use the frozen ID lists and evaluation time
    from `obligation_coverage` for each independent case. For each
    `status_vectors` entry, populate the classification arrays and limitations
    from `partition` (missing lists are empty). Treat the indicated not-owed
    IDs as proven outside the period. Derive the revision status and compare
    it with `expected_status`. The obligation itself stays unchanged.
11. For each `consumer_vectors` entry, use the revision coverage identified by
    `status_vector`, the given rows and the frozen obligation. Assume the
    binding and other checks pass. Compare the consumer decision and, on
    mismatch, the exact code with `expected`. The empty report is a committed
    revision. In `owed_buy_absent`, the revision still claims coverage of every
    package but has no row for `buy-1`.

`publish_order` is part of the fixture: data objects become visible before the
manifest, and the manifest is the commit point. A missing object after a valid,
complete manifest is therefore a permanent integrity failure. A manifest read
that fails before the commit point is retryable.

The canonicalization ordering vector intentionally supplies rows out of
primary-key order and object keys outside canonical order. `canonicalization.json`
identifies the required empty-report and ordering/encoding vectors by purpose.
Consumers must reproduce every vector before trusting the contract.

The `empty_report` and `ordering_encoding` properties are required named
vectors. The empty case is exactly `[]`. The ordering/encoding case has both
non-canonical row order and non-canonical JSON object member order so a row-sort
plus ordinary serializer cannot pass accidentally.

The accepted receipt retry uses the same receipt ID, idempotency key, and body.
The first committed write returns `recorded`; a retry after an uncertain write
returns the byte-pinned `unchanged` acknowledgement. Rejected receipts carry
stable rejection codes rather than human-message parsing.
