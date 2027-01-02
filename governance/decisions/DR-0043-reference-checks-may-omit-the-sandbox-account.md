---
id: DR-0043
title: A property-list reference check may omit the sandbox account, but only for lists the run created
class: normative
status: ratified
date: 2026-12-30
decided: 2027-01-02
decided_by: maintainer practice
refs: ["#9875", "#8282", "DR-0041"]
dissent: none
---

## Decision

DR-0041 stands, with one addition to the requests that may omit an account: those
a `property_list_reference` check sends. The runner may send them only when:

- both lists the check names were created during the run, by requests that named
  a confirmed sandbox account;
- the session carries only the credential the agent issued for the list; and
- the requests are the two the check needs, with no other fields.

The runner never sends an issued credential that equals one it already holds.

## Rationale

A property-list reference has to resolve for a recipient that has no account with
the issuer. A check that names an account would not test that, so the rule in
DR-0041 kept the storyboard behind the controller gate.

DR-0041 requires an account because a request without one can reach a production
account through the caller's own access. These requests do not carry that access.
The issued credential takes the account's place: it covers one list, and that
list is in a sandbox account.

## Implications

- `property_list_reference_resolution` may drop `requires: [controller]`.
- Remaining risk: an agent that ignores the credential, and whose list IDs are
  not unique across accounts, could rename another account's list. It would fail
  the check, but the rename would stand.
- Each run leaves two lists in the sandbox account, as it does today.
- This does not let any other check or task omit the account.
