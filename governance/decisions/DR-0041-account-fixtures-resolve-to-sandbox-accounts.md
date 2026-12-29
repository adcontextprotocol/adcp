---
id: DR-0041
title: Account fixtures may be discovered or constructed, only as active sandbox accounts, and that can replace the controller gate
class: normative
status: ratified
date: 2026-12-29
decided: 2026-12-29
decided_by: maintainer practice
refs: ["#9875", "#7115", "#7858", "DR-0010"]
dissent: none
---

## Decision

An account fixture may opt into two strategies besides `seed`:

- `discover` reads `list_accounts`.
- `construct` sends one `sync_accounts` provisioning entry. This is the first
  construct lifecycle DR-0010 allows for.

They are declared under a new root key, `account_resolution`.

Both bind only an account the seller itself reports as `sandbox: true` and
`active`. A production account fixture stays seed-only, and the runner never
falls back to a production account.

When either strategy resolves the account, the runner replaces each authored
reference to it with `{ account_id }`. When `seed` resolves it, references are
sent as authored.

A storyboard whose fixtures can all resolve without `seed` may drop
`requires: [controller]`. It declares
`requires: [fixture_account_resolution_runner]` instead and marks each step that
depends on the controller with `requires_tool: comply_test_controller`. A seller
without a controller is then graded on the remaining steps.

In a storyboard with that requirement, every request names a confirmed sandbox
account, and the runner blocks one that does not. Only capability and catalog
reads and inline creative previews may omit it. A storyboard that needs a task
which cannot name an account keeps the controller gate.

A media buy and a proposal request name the brand they are for. The account does
not have to: an account with no brand, or one shared across brands, qualifies.
An account dedicated to a different brand does not.

## Rationale

The storyboard gate skips every step for a seller without a test controller,
including steps that use only the ordinary buyer surface. Account fixtures keep
that gate in place even where products and pricing options can already be
discovered under DR-0010.

Buyers already obtain accounts in these two ways: account-id sellers list
pre-existing sandbox accounts, and buyer-declared sellers open one from a
`sync_accounts` entry. Using them tests the real path.

DR-0010 substitutes only fields marked `x-entity`. The natural-key form of an
account reference has no such field and excludes `account_id`, so the whole
reference has to be replaced. Account IDs are also the only form planned to
remain in 4.0.

Account rules are not a `fixture_resolution` type because released runners
reject a storyboard with a type they do not know, and drop it from the run. That
would remove a converted storyboard for every seller with only a console warning.
They ignore an unknown root key, so they load the storyboard and report the
unmet runner requirement.

A run without a controller has no seller-side check that the target is a
sandbox, because that check belongs to `comply_test_controller`. The runner
therefore enforces it. It blocks by default, reads included, rather than listing
dangerous tasks, because a request that names no account can reach a production
one in ways the runner cannot see.

Brand belongs to the purchase, not to the account. Sellers let buyers read
catalogs without a brand, and an account may serve several brands.

## Implications

- Existing storyboards do not change. Each conversion is reviewed separately.
- A released runner reports `requirement_unmet` for a converted storyboard, even
  against a seller that has a controller. Runner support has to ship before a
  storyboard is converted.
- An account-id seller needs one active sandbox account that is not dedicated to
  another brand.
- The runner sends the authored `brand`, not one configured for the run.
- The runner relies on the seller. If a seller marks a production account as a
  sandbox account, or ignores the requested account without saying which one it
  used, the run changes real state. A
  seller could also open a production account in answer to a `construct` request;
  the runner then stops and reports it, but cannot undo it.
- A discovered account can hold state from earlier runs. Storyboards that assert
  on an account's whole contents stay seed-only.
- `force_*` and `simulate_*` coverage is unchanged, and a skipped controller step
  is reported as `missing_test_controller`, not as a pass.
- This does not settle construction for any other entity type, or whether a given
  specialism requires a controller.
