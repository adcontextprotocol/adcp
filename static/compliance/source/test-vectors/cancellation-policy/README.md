# Cancellation policy vectors

Reference verdicts for `cancellation_policy` on compact products and in accepted
purchases ([Cancellation terms](/docs/media-buy/product-discovery/proposal-negotiation#cancellation-terms),
added in 4.0).

`vectors.json` contains:

- **`conventions`**: which policy an accepted purchase carries, what a share is a
  share of, how notice is counted, and what each outcome means.
- **`violation_codes`**: every rule a vector can break, with its meaning.
- **`snapshot_vectors`**: a product at acceptance, an optional negotiated policy,
  the product after a later change, and the accepted `commercial_terms` with its
  `terms_digest`. They cover an inherited policy, a product that changes after
  acceptance, and an absent policy.
- **`cancellation_vectors`**: one cancellation of an accepted purchase, with the
  fee owed or the error code.
- **`purchase_vectors`**: purchases that keep or break the rules on dated windows
  that JSON Schema cannot state.

`tests/helpers/cancellation-policy-grader.cjs` is the reference grader, and
`tests/cancellation-policy-vectors.test.cjs` replays every vector through it.
