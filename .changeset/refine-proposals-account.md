---
"adcontextprotocol": minor
---

`refine_proposals` takes an optional `account` (canonical account reference), as `accept_proposal` and `list_proposals` do. With it, a source proposal the seller issued for a different account returns `unable` with `source_unavailable`, and the other entries of a finalize or `extend_hold` batch return `batch_aborted`. A finalize never reserves production inventory for a proposal issued for a sandbox account, or for a request whose `account` is a sandbox account: the seller commits the terms without a production hold or refuses with `hold_unavailable`. The training agent applies the account check. Closes #9533.
