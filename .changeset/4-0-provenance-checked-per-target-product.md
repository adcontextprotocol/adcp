---
"adcontextprotocol": major
---

A product's provenance policy now applies when the product is known, not when a creative is uploaded with no target (#9873).

An upload to `sync_creatives` with no assignment is checked only against library-wide rules the seller has set, and the seller keeps the supplied provenance. No field publishes library-wide rules. Before assignment, the seller applies the target product's requirements and `accepted_verifiers`. This covers `sync_creatives` assignments, `assignment_operations`, `create_media_buy` and `update_media_buy`. Each product is judged on its own, and verifier lists are never merged. A seller never contacts a verifier URL the buyer names unless it is on an allowlist that applies.

**Who must do what:**

- Sellers accept an unassigned upload even when one of their products has a stricter policy, keep its provenance, and enforce that policy on every path that assigns the creative to the product.
- Buyers expect `PROVENANCE_*` errors on assignment, `create_media_buy` and `update_media_buy`, not only on upload.

Before (product A needs no provenance, product B requires it):

```
sync_creatives, no assignment           -> could fail: PROVENANCE_REQUIRED, because of product B
```

After:

```
sync_creatives, no assignment           -> accepted
assign to a package for product A       -> accepted
assign to a package for product B       -> refused: PROVENANCE_REQUIRED
sync provenance, then assign to B again -> accepted
```

The reference training agent applies this to 4.0 callers. 3.x callers see no change.
