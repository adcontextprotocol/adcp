---
"adcontextprotocol": minor
---

Compliance storyboards (#9875): an account fixture can now be resolved without `comply_test_controller`. An entry under the new root key `account_resolution` may declare `discover` (`list_accounts`) or `construct` (one `sync_accounts` provisioning entry), and binds only an account the seller reports as `sandbox: true` and `active`. An account with no brand, or shared across brands, qualifies; one dedicated to another brand does not. The runner then sends that account's `account_id` in place of the authored reference. Sellers that implement `seed_account` see no change.

A storyboard whose fixtures can all be discovered or constructed may replace `requires: [controller]` with the new `requires: [fixture_account_resolution_runner]`, marking the steps that need the controller with `requires_tool: comply_test_controller`. A seller without a controller is then graded on the other steps. Older runners load such a storyboard and report `requirement_unmet`.

`runner-output-contract.yaml` adds `sandbox_account_guard`: in these storyboards every request names a confirmed sandbox account, and the runner blocks one that does not. Only capability and catalog reads and inline creative previews may omit it. Buy and proposal requests carry the brand, which the runner sends as written. The fixture-resolution and controller-requires lints enforce the authoring rules. No published storyboard is converted in this change.
