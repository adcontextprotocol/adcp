---
title: Storyboard authoring
description: "How to author AdCP compliance storyboards: the canonical account shape, session scoping lint, sync_plans plan-level identity, and cross-tenant probe opt-out."
"og:title": "AdCP — Storyboard authoring"
---

# Storyboard authoring — scoping rules

Compliance storyboards live under `static/compliance/source/`, the canonical authored source for the compliance bundle. Do not add generated cache artifacts such as `domains/` or `index.json` there; `scripts/build-compliance.cjs` creates them in `dist/compliance/latest/` during development and stamps `dist/compliance/{version}/` on release.

Each step that invokes a training-agent task that scopes session state by tenant **must** carry brand or account identity in `sample_request`. Otherwise the call lands in `open:default`, and a follow-up step that *does* carry identity writes to `open:<brand>` — giving you `MEDIA_BUY_NOT_FOUND` against your own just-created media buy.

This rule is enforced at build time by `scripts/lint-storyboard-scoping.cjs`, which runs as part of `npm run build:compliance`.

## Canonical identity shape

Use `account { brand, operator }`. The `AccountRef` schema requires `operator` whenever the natural-key form (`brand`) is used — there is no "just a brand" shape at the spec level.

```yaml
sample_request:
  account:
    brand:
      domain: "acmeoutdoor.example"
    operator: "pinnacle-agency.example"
  # ...
```

Explicit-account form (when the seller issued an `account_id` via `list_accounts`):

```yaml
sample_request:
  account:
    account_id: "acc_acme_001"
  # ...
```

For `sync_plans`, identity lives inside each plan entry. The `sync-plans-request` schema requires `brand` on each plan item and defines no `account` field there — do not use the wrapper form inside `plans[]`:

```yaml
sample_request:
  plans:
    - plan_id: "plan-001"
      brand:
        domain: "acmeoutdoor.example"
      # ...
```

## What about top-level `brand`?

Some AdCP requests (`create_media_buy`, `get_products`, `build_creative`) have a top-level `brand` field. That is **the campaign's brand**, a separate schema field — not an identity shorthand. `create_media_buy` requires both `account` and `brand`; one does not substitute for the other.

The lint still accepts a bare top-level `brand.domain` as a fallback because the training agent's `sessionKeyFromArgs` reads it — but that is a training-agent routing detail, not a spec-canonical shape. New storyboards should use `account { brand, operator }`.

## Which tasks are session-scoped?

The authoritative list lives in `scripts/lint-storyboard-scoping.cjs` as `TENANT_SCOPED_TASKS`. A parity test (`tests/lint-storyboard-scoping.test.cjs`) asserts every task registered in the training agent's `HANDLER_MAP` appears in either `TENANT_SCOPED_TASKS` or `EXEMPT_FROM_LINT`. If you add a new tool to the dispatch table and forget to classify it, the parity test fails — you won't get silent drift.

Rule of thumb: if the task's **request schema has a required globally-unique scope-ID** (`plan_id`, `rights_id`, `standards_id`, `list_id`, `event_source_id`, or proposal IDs inside `refinements`/`declines`), the seller can resolve the tenant from that ID alone — envelope identity is redundant and the lint does not require it (see `EXEMPT_FROM_LINT` bucket (c)).

Everything else falls into `TENANT_SCOPED_TASKS`: create/update mutations without a scope-ID, list/get operations that don't carry a single resource ID, resource-standards calls without `standards_id` in schema, etc. These must carry envelope `account { brand, operator }`.

## Identity fields that flow through `$context`

When a step captures a value into `$context` via `context_outputs` and a later step consumes it as `$context.<name>`, the *entity type* at both ends must match. If the value captured from a field annotated `advertiser_brand` is consumed as a field annotated `rights_holder_brand`, the lint will flag it (that's the #2627 bug: same field name, different entity). See `docs/contributing/x-entity-annotation.md` for the list of entity types and how schema authors annotate fields.

Other exempt categories: payload-array-keyed sync tasks (`sync_accounts`, `sync_governance`, `sync_catalogs`, `sync_event_sources`), global discovery (`get_adcp_capabilities`, plus deprecated `list_creative_formats` compatibility tests), global catalog reads (`get_brand_identity`, `get_rights`, `update_rights`), and the `comply_test_controller` sandbox primitive.

### Why ID-scoped tasks are exempt

`check_governance`, `report_plan_outcome`, `acquire_rights`, `log_event`, `calibrate_content`, `validate_content_delivery`, `validate_property_delivery`, `refine_proposals`, and `decline_proposals` all require one or more globally-unique IDs that were previously provisioned with brand context. At the spec level, a real seller resolves each ID → tenant via its own lookup; the envelope doesn't need to repeat the identity.

Most legacy ID-scoped storyboards still carry envelope identity because the training agent's `sessionKeyFromArgs` uses it for sandbox routing. The split proposal-lifecycle schemas deliberately forbid `account` on `refine_proposals` and `decline_proposals`; for those tools, the training agent reverse-resolves the proposal IDs to the originating account scope.

The remaining envelope identity is a sandbox routing convention, not a spec claim. Production sellers resolve tenant from the authenticated principal (bearer/OAuth/HMAC), not from envelope payload — see [Tenant resolution](/docs/building/integration/authentication#tenant-resolution). They don't need envelope identity on ID-scoped tasks and wouldn't rely on it if present.

## Intentionally cross-tenant probes

If your step is *supposed* to probe a session-scoped task without tenant identity — e.g. a negative test that verifies the seller rejects the bare request, or a capability-discovery probe — annotate the step:

```yaml
- id: probe_without_brand
  task: get_media_buys
  scoping: global
  sample_request:
    # ... no brand/account here by design
```

Use sparingly. When in doubt, carry brand identity — nearly all real-world calls do.

## Fixtures and cross-step captures

Storyboards that need prerequisite state (a qualifying product, a creative already in `approved` status, a plan the governance flow can reference) have three ways to obtain it: **declarative `fixtures:` at the storyboard root** for state that exists *before* the test runs, optional **`fixture_resolution:` rules** when a seller-owned entity may satisfy that state, and **step `context_outputs:` captures** for IDs *generated during* the run.

### When to use which

| Fixture origin | Pattern | Authored as |
|---|---|---|
| Exists before the storyboard and must be injected literally | `fixtures:` at storyboard root | Declarative block; seed-only compatibility default |
| Exists in the seller's sandbox catalog | `fixtures:` plus explicit `fixture_resolution:` | Runner seeds or discovers according to the declared strategy order and binds the seller-issued ID |
| Generated by an earlier step in this run | `context_outputs:` on the generating step, `$context.<name>` on later steps | Captured at runtime; stays inside this run |
| Runner-supplied (webhook URLs, etc.) | `{{runner.webhook_url:<step_id>}}` | Substitution variable |

**Never hardcode a literal ID in `sample_request` if you can avoid it.** A literal like `media_buy_id: "mb_acme_q2_2026_auction"` only works if the agent happens to generate (or accept) that exact ID. Spec-compliant agents auto-generate IDs — the literal won't match and your storyboard will fail for an implementer who did nothing wrong.

### Pattern A — prerequisite fixtures via `fixtures:` + `comply_test_controller`

Declare fixtures at the storyboard root. Set `prerequisites.controller_seeding: true` to tell the runner to auto-inject a fixtures phase before the main phases.

```yaml
id: sales_non_guaranteed
requires:
  - controller
prerequisites:
  controller_seeding: true
  description: "Requires a seeded product and approved creative."

fixtures:
  products:
    - product_id: "test-product"
      delivery_type: "non_guaranteed"
      pricing_options:
        - pricing_option_id: "test-pricing"
          pricing_model: "cpm"
          currency: "USD"
  creatives:
    - creative_id: "campaign_hero_video"
      status: "approved"
      format_kind: "video_hosted"

phases:
  - id: place_buy
    steps:
      - id: create_buy
        task: create_media_buy
        sample_request:
          packages:
            - product_id: "test-product"           # ← seeded above
              pricing_option_id: "test-pricing"   # ← seeded above
```

The runner injects a fixtures phase that calls `comply_test_controller` with `scenario: seed_product`, `scenario: seed_pricing_option`, and `scenario: seed_creative` (in foreign-key order) before running `place_buy`. An agent that implements the seed scenarios passes out of the box; an agent that returns `UNKNOWN_SCENARIO` on the seeds causes the storyboard to grade as `not_applicable`, not failed — implementers don't get penalized for missing sandbox-only surface.

**A storyboard with `prerequisites.controller_seeding: true` MUST also declare `requires: [controller]`**, unless every fixture can resolve another way (see [Running without a controller](#running-without-a-controller)). Without it, a seller that has no test controller is graded `missing_test_controller` on every seeded step instead of one storyboard-level `requirement_unmet` skip (capability gates still evaluate first, so a seller that never claimed the capability gets `not_applicable`). `tests/lint-storyboard-controller-requires.test.cjs` enforces this.

When a vendor-metric storyboard needs a deterministic external `measurement.metrics[]` snapshot, add an explicit `comply_test_controller` step with `scenario: seed_measurement_catalog`. Use `measurement_catalogs[]` inside a product fixture only as a compatibility fallback when the same storyboard also needs to carry the seller's product-level capability fields.

See the full list of seed scenarios and their params in [Compliance test controller — Scenarios](/docs/building/implementation/comply-test-controller#scenarios).

### Pattern B — seller-catalog fixtures via `fixture_resolution:`

Keep the seed exemplar in `fixtures:` and add runner-only matching rules in a
separate root block. An older runner continues to seed the literal. A 3.2 runner
tries the declared strategies in order and may bind the handle to a seller ID.

```yaml
fixtures:
  products:
    - product_id: "test-product"
      delivery_type: "non_guaranteed"
      channels: ["display"]

fixture_resolution:
  products:
    - handle: "test-product"
      strategies: [seed, discover]
      match:
        - path: /delivery_type
          operator: equals
          value: non_guaranteed
        - path: /channels
          operator: contains_all
          value: [display]
```

Do not add `discover` by copying every fixture field into equality clauses.
Declare only properties material to the storyboard's assertions. Presentation
copy, sample prices, and other illustrative values should not become accidental
eligibility gates. Conversely, a currency-filter storyboard must keep currency
as a requirement because changing it changes the behavior under test.

Discovery rules are explicit because fixture objects are not generic subset
predicates. The source lint rejects malformed strategies, dangling handles,
unknown operators, and ambiguous product-scoped pricing handles. See the
normative `fixture_resolution` section in `storyboard-schema.yaml` for all
operators and grading behavior.

#### Account fixtures

A sandbox account can be discovered through `list_accounts` or constructed
through `sync_accounts`:

```yaml
requires: [fixture_account_resolution_runner]

account_resolution:
  - handle: "acct_acme_sandbox"
    strategies: [seed, discover, construct]
    match:
      - path: /sandbox
        operator: equals
        value: true
```

Accounts use this root key, not `fixture_resolution.accounts`. Older runners
drop a storyboard with an unknown `fixture_resolution` type. With the root key,
they load it and report `requirement_unmet`.

The runner binds only an account the seller reports as `sandbox: true` and
`active`. Production account fixtures stay seed-only. List `discover` before
`construct`, so that a run reuses an account before it opens one.

Do not match on `/brand`. The runner accepts an account with no brand or one
shared across brands, and rejects one dedicated to another brand. Name the brand
in each step that buys media or requests proposals instead, using the account
fixture's brand. The runner sends it as written.

Write account references as usual. When the account is discovered or
constructed, the runner replaces each whole reference with the seller's
`account_id`. The account may hold state from earlier runs, so do not assert on
an account's total contents.

#### Running without a controller

A storyboard can drop `requires: [controller]`, so that a seller without a test
controller is still graded, when:

1. `requires` lists `fixture_account_resolution_runner`.
2. Every fixture has a `fixture_resolution` entry (`account_resolution` for an
   account) with `discover` or `construct`.
3. Every `comply_test_controller` step declares
   `requires_tool: comply_test_controller`. So does each later step in the same
   phase, each step of a phase whose `depends_on` names that phase, and each step
   that depends on the state or values those steps produce.

The lint checks these rules, except for dependencies on state that no
`$context` value or `{{prior_step...}}` reference shows. For example, it cannot
tell that a step in a later phase expects the account status an earlier `force_*` step set.
Mark those steps yourself.

#### Keeping requests in the sandbox

These rules apply to every storyboard that lists
`fixture_account_resolution_runner`, even if it also lists `controller`. The lint
checks them, and the runner blocks a request that breaks them:

- Every request names an account, in every row if it has rows. Put it where the
  request schema defines it; an `account` under `context` or `ext` does not count.
  Only these may omit it: `get_adcp_capabilities`, catalog reads (wholesale
  `get_products` and `get_signals`, `list_products`, `list_collections`,
  `list_creative_formats`, `list_transformers`), and `preview_creative` with an
  inline manifest. A request that uses a stored catalog cannot omit it: give each
  catalog its own `items` or `url`, and no `catalog_id`.
- A `property_list_reference` check also sends requests without an account. Its
  `denied_list_id` must be a `$context` value captured from `list.list_id` of an
  earlier `create_property_list` step.
- A task that accepts no account, such as `request_account`, `sync_plans`,
  `log_event` or `get_principal`, cannot appear. If you need one, keep
  `requires: [controller]` and seed the accounts.
- Every account reference identifies a sandbox account fixture or uses a captured
  value.
- `sync_accounts` provisioning entries set `sandbox: true`, and `sync_accounts`
  never sets `delete_missing: true`.
- `list_accounts` sets `sandbox: true`, and `comply_test_controller` sets
  `account.sandbox: true`.
- No request sets `ext.adcp.disable_sandbox`.
- No step uses `agent`, and the storyboard has no `default_agent`.

### Pattern C — flow-derived captures via `context_outputs:` + `$context.<name>`

Capture the ID the generating step returned, then reference it by `$context.<name>` on downstream steps.

```yaml
steps:
  - id: create_buy
    task: create_media_buy
    sample_request:
      packages: [...]
    context_outputs:
      - name: media_buy_id
        path: "media_buy_id"        # JSON path against this step's response

  - id: check_buy
    task: get_media_buys
    sample_request:
      media_buy_ids: ["$context.media_buy_id"]   # ← resolved at run time
```

The runner captures `media_buy_id` from `create_buy`'s response (after its validations pass), stores it in the run-scoped context accumulator, then substitutes the literal string `$context.media_buy_id` in `check_buy.sample_request` before sending. Agents see the actual ID — never the literal `$context.foo` token.

Capture failures grade the *generating* step, not the reader: if the response doesn't contain `media_buy_id` at the declared path, `create_buy` fails with `capture_path_not_resolvable`. This is deliberate — the contract the storyboard declared ("this step produces a `media_buy_id`") is what failed, not the step that tried to use it.

### Every `$context.<name>` must have a writer

`injectContext()` substitutes a `$context.<name>` token only when the key is
already in the run context. When it isn't, the token survives into the request
and the runner refuses to send it: the step comes back `skipped` with
`skip_reason: prerequisite_failed` and a failed `unresolved_substitution`
validation. The storyboard can never pass — but it reports as a *skip*, which
is also what legitimate capability gating produces, so nobody notices.

That is how #7797 shipped: the 3.0.x governance scenarios registered the
governance agent with `url: "$context.governance_agent_url"` and never declared
the key, so `sync_governance` could only ever skip. On the 3.0-compat tenants
that step already skips on `missing_tool`, which hid the difference entirely,
and the defect rode every released 3.0 bundle up to 3.0.26 before #7801 added
the default.

So every key a storyboard reads needs a writer that runs first. "Reads" is
wider than `sample_request`: the runner also substitutes `validations[].value`
and `validations[].allowed_values[]`, resolves `validations[].context_key`
from the same snapshot, and substitutes a webhook step's `filter`. Those
assertion surfaces are resolved against the context as it stood *before* the
step, and nothing guards them — an unresolved `value` quietly becomes the
comparand (the check grades the response against the literal string
`"$context.<name>"`), an absent `context_key` makes the check *pass* with a
`context_key_absent` observation, and a token left in a `filter` yields a
selector no delivery can match. A step's own `context_outputs` land after its
validations run, so a step cannot assert against a key it captures itself
(#8328).

The writers:

- **test topology** (an agent URL, a fixed sandbox id) — declare it in the
  storyboard's root `context:` block, which seeds the run context before step
  one. A `--<flag>` override on the runner replaces the default; it does not
  substitute for it;
- **flow-derived values** — capture them with `context_outputs` on an *earlier*
  step. A step cannot read the key its own `context_outputs` writes;
- **convention-extracted values** (for example `media_buy_id` after
  `create_media_buy`) — the runner writes these from the response without any
  YAML declaration. The lint models them per task, so the key only counts as
  written once a step that produces it has run.

`scripts/lint-storyboard-context-resolution.cjs` replays the runner's
substitution over requests (`context_placeholder_unresolved`) and over every
assertion comparand (`context_assertion_unresolved`), and fails on anything
left unresolved. It runs as a hard gate in
`npm run build:compliance` — a bundle must not ship the defect, because
`dist/**` release artifacts are immutable — and
`npm run test:storyboard-context-resolution` re-checks the source tree plus
every bundled release.

Five keys are stricter than "declare it somewhere": `governance_agent_url`,
`seller_agent_url`, `signal_agent_url`, `brand_agent_url` and
`creative_agent_url` are seeded by hosted grading from server config, so they
may only come from the root `context:` block. Capturing one from a response
would let the agent under test choose the governance agent it is told to trust.

This applies to buyer-track storyboards too. Their `sample_request` is
nominally the reference shape the buyer agent's own call is graded against, but
the SDK has no `interaction_model` awareness and will hand them to the ordinary
runner, so a token with no writer is just as broken there.

### Context block and the echo contract

Storyboards that assert on response `context` MUST send a `context:` block on the sample_request:

```yaml
sample_request:
  packages: [...]
  context:
    correlation_id: "sales_non_guaranteed--create_buy"
validations:
  - check: field_value
    path: "context.correlation_id"
    value: "sales_non_guaranteed--create_buy"
    description: "Agent echoes the same context JSON value"
```

The runner does NOT auto-inject `context:` on sample_requests that omit it. Storyboards whose validator expects `context.correlation_id` in the response but whose sample_request lacks `context:` are authoring bugs — the agent is allowed (and required) to omit context when the caller sent none.

See [Context and sessions — Normative echo contract](/docs/building/integration/context-sessions#normative-echo-contract) for the agent-side rules.

## Asserting on errors

AdCP surfaces errors in two layers (see [Error handling — envelope vs. payload](/docs/building/implementation/error-handling#envelope-vs-payload-errors-the-two-layer-model)). Storyboards MUST assert error shape in a way that works regardless of which layer a conformant agent surfaced the error on.

**Use `check: error_code` — not `check: field_present, path: "errors"`.**

```yaml
# ✅ Shape-agnostic — resolves from either adcp_error (envelope) or errors[] (payload)
validations:
  - check: error_code
    value: "BUDGET_TOO_LOW"
    description: "Budget validation rejected with BUDGET_TOO_LOW"

# ✅ Multiple acceptable codes
validations:
  - check: error_code
    allowed_values: ["VALIDATION_ERROR", "INVALID_REQUEST", "BUDGET_TOO_LOW"]

# ❌ Pins to the payload `errors[]` shape — fails against agents that surface
#    errors only via the transport envelope (MCP `adcp_error`, A2A DataPart)
validations:
  - check: field_present
    path: "errors"
```

Every code used in `value:` or `allowed_values:` MUST exist in the canonical error-code enum at `static/schemas/source/enums/error-code.json`. The `lint:error-codes` script (wired into `npm run test`) walks every storyboard and rejects references to codes that aren't in the enum — a build failure before any test runs.

When a rename is required, register the old code in `scripts/error-code-aliases.json`. The file is pure data (it lives next to the lint script that reads it, not in the schema tree) and ships with an empty `aliases` map by default:

```json
{
  "aliases": {
    "OLD_CODE": "NEW_CODE"
  }
}
```

Aliased codes pass the lint as **warnings** during the deprecation window, giving authors time to migrate storyboards. Once the alias is removed from the file, references to the old code become lint errors. This is how renames land without breaking storyboard authorship across versions.

## Asserting on branchable behaviors

Some spec requirements allow multiple conformant agent behaviors — e.g. an operation may return immediate success OR `pending_review` depending on seller policy. A single-assertion validator that asserts only one branch forces a conformant agent that picked the other branch to silently fail.

When the spec allows a branchable outcome, split the storyboard into parallel optional phases and resolve via `assert_contribution`:

```yaml
phases:
  - id: reject_path
    optional: true
    steps:
      - id: probe_reject
        expect_error: true
        contributes_to: behavior_handled
        validations:
          - check: error_code
            value: "INVALID_REQUEST"

  - id: adjust_path
    optional: true
    steps:
      - id: probe_adjust
        contributes_to: behavior_handled
        validations:
          - check: response_schema
          - check: field_present
            path: "media_buy_id"

  - id: enforcement
    steps:
      - id: require_either
        task: assert_contribution
        validations:
          - check: any_of
            allowed_values: ["behavior_handled"]
            description: "Agent must exhibit one of the conformant branches."
```

Failures inside an `optional: true` phase do NOT fail the storyboard — only the synthetic `assert_contribution` in the final phase does, and only when no branch contributed. Conformant agents pass exactly one branch and fail the other by design.

The non-chosen branch's failing steps MUST be reported by the runner with skip reason `peer_branch_taken`, not `failed`. This keeps runner summaries accurate for conformant agents (the other-branch failures were not real failures) and keeps dashboard coverage signals clean (`peer_branch_taken` is runtime routing; `not_applicable` is for protocol coverage gaps). See `universal/storyboard-schema.yaml` § "Per-step grading in any_of branch patterns" and `universal/runner-output-contract.yaml` > `skip_result.reasons.peer_branch_taken` for the normative rule.

Use this shape for any spec `MAY` / `any_of` where observable outcomes differ across branches. Do not use it for `create_media_buy.start_time` in the past; that case is now reject-only with `INVALID_REQUEST`.

Single-code `check: error_code` is still correct when the spec mandates a canonical code for a scenario (e.g. `GOVERNANCE_DENIED` on a governance-denied outcome, `NOT_CANCELLABLE` on re-cancel). The split-phase pattern applies only when the spec itself leaves the outcome branchable.

### When NOT to use this pattern

The parallel-optional-phases + `assert_contribution` shape is only appropriate when the **spec text itself** permits multiple observable outcomes (look for explicit `MAY`/`OR` in the normative prose, or an enum of acceptable statuses). It is **not** a tool for softening a vector because an agent's behavior drifted from the spec. Do not apply this pattern to:

- **Idempotency semantics.** `idempotency_key` must be rejected when missing on mutating tasks; replay must return the cached response; conflict must surface `IDEMPOTENCY_CONFLICT`. The spec mandates single behaviors — any other outcome is non-conformant, not a valid branch.
- **Context echo.** Responses MUST echo the same `context:` JSON value when the caller sent it. There is no conformant branch that omits the echo.
- **Error-code vocabulary.** Canonical codes enumerated in `static/schemas/source/enums/error-code.json` are single-value per scenario. If a storyboard asserts `GOVERNANCE_DENIED` on a governance-denied outcome, that is the code — not one option among several.
- **Webhook signing correctness.** RFC 9421 signing with AdCP's covered-components profile is a single verification shape; there is no alternate branch.

If you find yourself reaching for the split-phase pattern to get past a failing vector, first verify the spec actually permits the branch you want to accept. If it doesn't, the fix is in the agent (or in the spec), not in the vector.

## Adding a catalog-substitution-safety phase to a new specialism

If you are adding a specialism that renders catalog-item macros into URLs
(catalog-driven sales, generative sellers, retail-media, etc.), your storyboard
SHOULD include a substitution-safety phase covering the rule set at
[`docs/creative/universal-macros.mdx#substitution-safety-catalog-item-macros`](../creative/universal-macros.mdx#substitution-safety-catalog-item-macros).

**Start from the template, don't copy-paste from a sibling specialism.** The
canonical three-step phase (`sync_*_probe_catalog` → `build_*_probe_creative`
→ `expect_substitution_safe`) lives as a `phase_template:` comment block in
[`static/compliance/source/test-kits/substitution-observer-runner.yaml`](https://github.com/adcontextprotocol/adcp/blob/main/static/compliance/source/test-kits/substitution-observer-runner.yaml).
The block uses `<<PLACEHOLDER>>` tokens for the specialism-specific bits
(brand domain, catalog_id prefix, idempotency prefix) so you can materialize a
new phase by doing a simple text substitution against those tokens.

Copying a near-clone from `sales-catalog-driven` or `creative-generative`
works in principle, but the DX reviewer on [#2654](https://github.com/adcontextprotocol/adcp/issues/2654)
flagged that three consumers is the inflection point where trivial drift
starts (misspelled `item_id`, missing `require_every_binding_observed: true`).
The template is the drift-avoidance surface; the `lint:substitution-vector-names`
script ([#2655](https://github.com/adcontextprotocol/adcp/issues/2655))
catches typos in the vector_name references.

## Running the lint locally

```bash
npm run build:compliance    # includes the lint
node scripts/lint-storyboard-scoping.cjs    # lint only
npm run test:storyboard-scoping    # parity test
```

Typical failure output:

```
✗ storyboard scoping lint: 1 violation(s)

  protocols/media-buy/scenarios/invalid_transitions.yaml:setup/create_buy (create_media_buy) — sample_request missing brand/account

Fix: add `account { brand, operator }` to sample_request, e.g.
  sample_request:
    account:
      brand:
        domain: "acmeoutdoor.example"
      operator: "pinnacle-agency.example"
```
