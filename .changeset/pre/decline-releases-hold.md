---
"adcontextprotocol": major
---

Declining a committed proposal releases its inventory hold (#9412, rule 1). When a seller returns `declined` from `decline_proposals` for a committed proposal, it must release the hold that proposal carries. When the seller returns the result, a ranked hold behind it moves up, as it would on a lapse, and the declined hold stops counting toward any limit on concurrent holds. An ad server that releases reservations asynchronously may free the inventory after the response, but the seller frees it promptly. A committed proposal whose effective policy is terms-only holds no inventory, so declining it only ends its acceptance window.

This is a new seller obligation on a stable task: 3.x said nothing about holds on decline, so a 3.x seller could keep a declined proposal's inventory held until `expires_at`. `refine_proposals` already assumed the release in its hold-ranking and concurrent-hold rules; they now cross-reference it. Recorded under "Changes not checked yet" in the 4.0 compatibility page.
