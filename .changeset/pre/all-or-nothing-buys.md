---
"adcontextprotocol": major
---

`buy_products` and `accept_proposal` book everything or nothing (#9743). A seller that will not book one entry of a `buy_products` request as requested must not book the others, and a refusal leaves the buyer with no MediaBuy, charge, delivery or other change; a completed response carries the requested purchases in the same order. A refused `accept_proposal` leaves a new buy uncreated, leaves an amended or cancelled buy as it was, and leaves the proposal `committed` with the hold it had, including a ranked hold's position, so the buyer can accept again with a new key or decline. The rule applies until the seller commits the buy (`confirmed_at`). How a seller meets it is guidance, in a new lifecycle section on booking one request in several systems.

Two rules in Request Safety complete the retry after an undo. Rule 9: a booking that the seller has undone, or kept at its own cost, is not a committed mutation once nothing from the request binds the buyer, so the seller may release the key but never sends `not_applied`; Mutation outcome lists the three cases. Rule 10: a same-key resend that runs the request again after an undone downstream call must use a new downstream key or `downstream_request_id` for that call, and another for each undo of it, persisted before the call.

This is a new seller obligation on stable tasks: 3.x describes both tasks as atomic but states no rule, so a 3.x seller may book part of a request. No field, task or error code is added. Recorded under "Changes not checked yet" in the 4.0 compatibility page.
