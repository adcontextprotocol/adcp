const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const Ajv = require("ajv");
const addFormats = require("ajv-formats");
const yaml = require("js-yaml");

const ROOT = path.join(__dirname, "..");
const SCHEMA_ROOT = path.join(ROOT, "static", "schemas", "source");
const STORYBOARD_ROOT = path.join(
  ROOT,
  "static",
  "compliance",
  "source",
  "protocols",
  "media-buy",
  "scenarios"
);

async function loadSchema(uri) {
  if (!uri.startsWith("/schemas/")) throw new Error(`Unexpected schema URI: ${uri}`);
  return JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, uri.slice("/schemas/".length)), "utf8")
  );
}

async function compile(uri) {
  const ajv = new Ajv({ allErrors: true, strict: false, loadSchema });
  addFormats(ajv);
  return ajv.compileAsync(await loadSchema(uri));
}

function readStoryboard(name) {
  return yaml.load(fs.readFileSync(path.join(STORYBOARD_ROOT, `${name}.yaml`), "utf8"));
}

function steps(storyboard) {
  return storyboard.phases.flatMap((phase) => phase.steps);
}

function validation(step, check, path) {
  return (step.validations || []).find(
    (candidate) => candidate.check === check && candidate.path === path
  );
}

test("compact lifecycle controller requests require operation-specific identities", async () => {
  const validate = await compile(
    "/schemas/compliance/comply-test-controller-request.json"
  );
  const base = {
    account: { sandbox: true },
    scenario: "compact_product_lifecycle_probe",
  };

  assert.equal(
    validate({
      ...base,
      params: { operation: "prepare", product_id: "compact_lifecycle_video" },
    }),
    true,
    JSON.stringify(validate.errors)
  );
  assert.equal(validate({ ...base, params: { operation: "prepare" } }), false);
  assert.equal(
    validate({
      ...base,
      params: {
        operation: "prepare",
        product_id: "compact_lifecycle_video",
        proposal_id: "proposal_123",
      },
    }),
    false,
    "prepare accepts only the product identity"
  );
  assert.equal(
    validate({
      ...base,
      params: { operation: "expire_proposal", proposal_id: "proposal_123" },
    }),
    true,
    JSON.stringify(validate.errors)
  );
  assert.equal(
    validate({
      ...base,
      params: {
        operation: "expire_proposal",
        proposal_id: "proposal_123",
        product_id: "compact_lifecycle_video",
      },
    }),
    false,
    "expire_proposal accepts only the proposal identity"
  );
  assert.equal(
    validate({
      ...base,
      params: {
        operation: "expire_proposal",
        proposal_id: "proposal_123",
        expires_at: "2099-03-31T00:00:00Z",
      },
    }),
    false,
    "the controller derives expiry from the stored proposal deadline"
  );
  assert.equal(validate({ ...base, params: { operation: "advance_time" } }), false);
  assert.equal(
    validate({
      ...base,
      scenario: "catalog_item_availability_probe",
      params: {
        operation: "prepare",
        catalog_id: "catalog_123",
        item_id: "item_123",
      },
    }),
    false,
    "compact lifecycle operations cannot leak into the catalog probe"
  );
});

test("all compact lifecycle storyboards are deterministic and capability-gated", () => {
  const products = {
    compact_product_lifecycle: "compact_lifecycle_video",
    declined_proposal_refinement: "decline_refinement_video",
    declined_proposal_execution: "decline_execution_video",
    expired_proposal_execution: "proposal_expiry_video",
  };

  for (const [name, productId] of Object.entries(products)) {
    const storyboard = readStoryboard(name);
    assert.deepEqual(storyboard.requires_capability, {
      path: "compliance_testing.scenarios",
      contains: "compact_product_lifecycle_probe",
    });
    assert.ok(storyboard.required_tools.includes("comply_test_controller"));

    const prepare = steps(storyboard).find(
      (step) =>
        step.task === "comply_test_controller" &&
        step.sample_request?.params?.operation === "prepare"
    );
    assert.ok(prepare, `${name} prepares deterministic lifecycle behavior`);
    assert.equal(prepare.sample_request.scenario, "compact_product_lifecycle_probe");
    assert.equal(prepare.sample_request.params.product_id, productId);
  }
});

test("compact storyboards resolve product and price handles seed-first, then by discovery", () => {
  const storyboards = {
    compact_product_lifecycle: "__adcp_fixture_compact_lifecycle_product_id",
    compact_direct_buy_lifecycle: "__adcp_fixture_direct_buy_product_id",
    declined_proposal_refinement: "__adcp_fixture_decline_refinement_product_id",
    declined_proposal_execution: "__adcp_fixture_decline_execution_product_id",
    expired_proposal_execution: "__adcp_fixture_proposal_expiry_product_id",
  };

  for (const [name, productCapture] of Object.entries(storyboards)) {
    const storyboard = readStoryboard(name);
    const resolution = storyboard.fixture_resolution;
    assert.ok(resolution, `${name} declares fixture_resolution`);
    // Accounts are not discoverable; the account fixture stays seed-only.
    assert.equal(resolution.accounts, undefined, `${name} keeps the account seed-only`);

    const [product] = storyboard.fixtures.products;
    const [price] = storyboard.fixtures.pricing_options;
    assert.equal(storyboard.fixtures.products.length, 1);
    assert.equal(storyboard.fixtures.pricing_options.length, 1);
    assert.deepEqual(
      resolution.products.map(({ handle, strategies }) => [handle, strategies]),
      [[product.product_id, ["seed", "discover"]]],
      `${name} seeds the product first`
    );
    assert.deepEqual(
      resolution.pricing_options.map(({ product_handle, handle, strategies }) => [
        product_handle,
        handle,
        strategies,
      ]),
      [[price.product_id, price.pricing_option_id, ["seed", "discover"]]],
      `${name} seeds the price first`
    );

    // USD briefs and budgets: a non-USD catalog is a visible fixture_unsatisfied.
    assert.ok(
      resolution.pricing_options[0].match.some(
        (clause) => clause.path === "/currency" && clause.operator === "equals" && clause.value === "USD"
      ),
      `${name} requires a USD price`
    );
    assert.ok(
      resolution.products[0].match.some(
        (clause) =>
          clause.path === "/pricing_options" &&
          clause.where.some((nested) => nested.path === "/currency" && nested.value === "USD")
      ),
      `${name} selects a product that has a USD price`
    );
    assert.deepEqual(resolution.products[0].context_outputs, [
      { key: productCapture, path: "product_id" },
    ]);

    // Validations compare identities with the bound handle, never the literal.
    const prepare = steps(storyboard).find(
      (step) => step.task === "comply_test_controller" && step.sample_request?.params?.operation === "prepare"
    );
    assert.equal(validation(prepare, "field_value", "simulated.product_id"), undefined);
    assert.ok(validation(prepare, "field_present", "simulated.product_id"));
    assert.equal(
      validation(prepare, "field_equals_context", "simulated.product_id")?.context_key,
      productCapture
    );
    const literals = new Set([product.product_id, price.pricing_option_id]);
    for (const step of steps(storyboard)) {
      for (const check of step.validations || []) {
        const compared = JSON.stringify([check.value, check.allowed_values]);
        for (const literal of literals) {
          assert.equal(
            compared.includes(JSON.stringify(literal)),
            false,
            `${name}/${step.id} compares a response with the authored handle ${literal}`
          );
        }
      }
    }
  }
});

test("compact lifecycle discovery requires every product-derived change right it asserts", () => {
  const storyboard = readStoryboard("compact_product_lifecycle");
  const [product] = storyboard.fixture_resolution.products;
  const rights = new Map(
    product.match
      .filter((clause) => clause.path === "/allowed_actions")
      .map((clause) => [
        clause.where.find((nested) => nested.path === "/action").value,
        Object.fromEntries(clause.where.map(({ path: p, operator, value }) => [p, [operator, value]])),
      ])
  );

  assert.deepEqual(rights.get("decrease_budget")["/modes"], ["equals", ["self_serve"]]);
  assert.deepEqual(rights.get("decrease_budget")["/constraints/max_delta_percentage"], ["equals", 50]);
  assert.deepEqual(rights.get("increase_budget")["/modes"], ["equals", ["seller_managed"]]);
  assert.deepEqual(rights.get("increase_budget")["/sla/max_response_duration"], ["equals", "PT30M"]);
  assert.deepEqual(rights.get("increase_budget")["/sla/max_completion_duration"], ["equals", "PT24H"]);
  assert.deepEqual(rights.get("increase_budget")["/constraints/max_delta_percentage"], ["equals", 20]);
  // The authored contract URL is a placeholder: discovery requires one, and
  // the change-term check no longer compares the literal.
  assert.deepEqual(rights.get("increase_budget")["/terms_ref"], ["present", undefined]);
  assert.deepEqual(rights.get("extend_flight")["/constraints/max_change"], [
    "equals",
    { interval: 7, unit: "days" },
  ]);
  assert.deepEqual(rights.get("resume")["/allowed_statuses"], ["contains_all", ["paused"]]);

  const request = steps(storyboard).find((step) => step.id === "request_product_proposal");
  const increase = request.validations.find(
    (check) => check.check === "field_contains" && check.value?.action === "increase_budget"
  );
  assert.equal(increase.value.terms_ref, undefined);
  assert.deepEqual(increase.value.processing_sla, { max_response_duration: "PT30M", max_completion_duration: "PT24H" });
});

test("a mismatched terms digest is refused before the real acceptance", () => {
  const storyboard = readStoryboard("compact_product_lifecycle");
  const phaseIds = storyboard.phases.map((phase) => phase.id);
  const phasesById = new Map(storyboard.phases.map((phase) => [phase.id, phase]));
  const phase = phasesById.get("terms_digest_mismatch");

  // The refusal runs after finalize and before the real acceptance, so the
  // acceptance succeeding proves the refusal left the proposal unaccepted.
  assert.ok(phaseIds.indexOf("terms_digest_mismatch") > phaseIds.indexOf("finalize_draft"));
  assert.ok(phaseIds.indexOf("terms_digest_mismatch") < phaseIds.indexOf("accept_commitment"));
  assert.deepEqual(phase.depends_on, ["finalize_draft"]);
  assert.notEqual(phase.optional, true);
  assert.equal(phase.branch_set, undefined);

  const [step] = phase.steps;
  assert.equal(phase.steps.length, 1);
  assert.equal(step.task, "accept_proposal");
  assert.equal(step.expect_error, true);
  assert.equal(step.negative_path, "payload_well_formed");
  assert.equal(step.sample_request.proposal_id, "$context.committed_proposal_id");
  assert.match(step.sample_request.proposal_terms_digest, /^sha256:[A-Za-z0-9_-]{43}$/);

  // No new MUST during the RC: refusal is required (expect_error), and the
  // code, recovery and field are advisory SHOULDs on either error shape.
  for (const validation of step.validations) {
    assert.equal(validation.severity, "advisory", JSON.stringify(validation));
    assert.ok(validation.permanent_advisory?.reason);
  }
  assert.deepEqual(
    step.validations.map(({ check, path: p, value, allowed_values: allowed }) => [check, p, value ?? allowed]),
    [
      ["error_code", undefined, "PROPOSAL_TERMS_CHANGED"],
      ["field_value_or_absent", "adcp_error.recovery", ["correctable"]],
      ["field_value_or_absent", "errors[0].recovery", ["correctable"]],
      ["field_value_or_absent", "adcp_error.field", "proposal_terms_digest"],
      ["field_value_or_absent", "errors[0].field", "proposal_terms_digest"],
    ]
  );
});

test("accepted compact proposal is controlled and read back without legacy mutation tools", () => {
  const storyboard = readStoryboard("compact_product_lifecycle");
  const allSteps = steps(storyboard);
  const byTask = (task) => allSteps.find((step) => step.task === task);
  const accept = allSteps.find((step) => step.id === "accept_product_proposal");
  const control = byTask("control_media_buy");
  const readback = byTask("get_media_buys");
  const phasesById = new Map(storyboard.phases.map((phase) => [phase.id, phase]));

  assert.deepEqual(new Set(storyboard.required_tools), new Set([
    "list_products",
    "request_proposals",
    "refine_proposals",
    "accept_proposal",
    "control_media_buy",
    "get_media_buys",
    "comply_test_controller",
  ]));
  for (const legacy of ["create_media_buy", "update_media_buy"]) {
    assert.equal(storyboard.required_tools.includes(legacy), false);
    assert.equal(allSteps.some((step) => step.task === legacy), false);
  }

  assert.ok(accept && control && readback);
  assert.deepEqual(phasesById.get("accept_commitment").depends_on, ["finalize_draft"]);
  assert.deepEqual(phasesById.get("control_accepted_buy").depends_on, [
    "accept_commitment",
  ]);
  assert.deepEqual(phasesById.get("read_accepted_buy").depends_on, [
    "control_accepted_buy",
  ]);
  assert.deepEqual(
    new Map(accept.context_outputs.map(({ name, path: outputPath }) => [name, outputPath])),
    new Map([
      ["accepted_media_buy_id", "media_buy_id"],
      ["accepted_media_buy_revision", "revision"],
      ["accepted_media_buy_status", "media_buy_status"],
    ])
  );
  assert.equal(
    validation(accept, "field_equals_context", "accepted_proposal.proposal_id")
      ?.context_key,
    "committed_proposal_id"
  );
  assert.equal(
    validation(accept, "field_equals_context", "accepted_proposal.terms_digest")
      ?.context_key,
    "committed_terms_digest"
  );
  assert.deepEqual(
    validation(accept, "field_contains", "available_actions[*]")?.value,
    {
      task: "control_media_buy",
      action: "decrease_budget",
      mode: "self_serve",
      change_term_id: "change_decrease_budget",
    }
  );

  assert.equal(control.sample_request.media_buy_id, "$context.accepted_media_buy_id");
  assert.equal(control.sample_request.revision, "$context.accepted_media_buy_revision");
  assert.deepEqual(control.sample_request.total_budget, {
    amount: 750,
    currency: "USD",
  });
  assert.match(control.sample_request.idempotency_key, /^\$generate:uuid_v4#/);
  assert.equal(
    validation(control, "field_equals_context", "media_buy_status")?.context_key,
    "accepted_media_buy_status"
  );

  assert.equal(
    readback.sample_request.media_buy_ids[0],
    "$context.proposal_controlled_media_buy_id"
  );
  assert.equal(readback.sample_request.include_history, 2);
  assert.equal(
    validation(readback, "field_equals_context", "media_buys[0].revision")
      ?.context_key,
    "proposal_controlled_revision"
  );
  assert.equal(
    validation(readback, "field_equals_context", "media_buys[0].status")
      ?.context_key,
    "proposal_controlled_status"
  );
  assert.equal(
    validation(readback, "field_equals_context", "media_buys[0].history[0].revision")
      ?.context_key,
    "proposal_controlled_revision"
  );
  assert.equal(
    validation(readback, "field_equals_context", "media_buys[0].history[1].revision")
      ?.context_key,
    "accepted_media_buy_revision"
  );
  assert.equal(
    validation(readback, "field_less_than", "media_buys[0].history[1].revision")
      ?.context_key,
    "proposal_controlled_revision"
  );
  assert.equal(
    validation(readback, "field_value", "media_buys[0].total_budget")?.value,
    750
  );
  assert.equal(
    validation(readback, "field_equals_context", "media_buys[0].accepted_proposal_id")
      ?.context_key,
    "committed_proposal_id"
  );
  assert.equal(
    validation(
      readback,
      "field_equals_context",
      "media_buys[0].accepted_proposal_terms_digest"
    )?.context_key,
    "committed_terms_digest"
  );
  assert.equal(
    validation(
      readback,
      "field_equals_context",
      "media_buys[0].accepted_proposal.proposal_id"
    )?.context_key,
    "committed_proposal_id"
  );
  assert.equal(
    validation(
      readback,
      "field_equals_context",
      "media_buys[0].accepted_proposal.terms_digest"
    )?.context_key,
    "committed_terms_digest"
  );
});

test("direct-buy controller preparation is product-scoped", async () => {
  const validate = await compile(
    "/schemas/compliance/comply-test-controller-request.json"
  );
  const base = {
    account: { sandbox: true },
    scenario: "compact_direct_buy_lifecycle_probe",
  };

  assert.equal(
    validate({
      ...base,
      params: { operation: "prepare", product_id: "compact_direct_buy_video" },
    }),
    true,
    JSON.stringify(validate.errors)
  );
  assert.equal(
    validate({ ...base, params: { operation: "prepare" } }),
    false,
    "direct-buy preparation requires the product identity"
  );
  assert.equal(
    validate({
      ...base,
      params: {
        operation: "prepare",
        product_id: "compact_direct_buy_video",
        proposal_id: "proposal_123",
      },
    }),
    false,
    "direct-buy preparation rejects proposal-lifecycle identity"
  );
});

test("compact direct-buy lifecycle threads versioned offers through control readback", () => {
  const storyboard = readStoryboard("compact_direct_buy_lifecycle");
  const allSteps = steps(storyboard);
  const byTask = (task) => allSteps.find((step) => step.task === task);
  const list = byTask("list_products");
  const buy = byTask("buy_products");
  const control = byTask("control_media_buy");
  const readback = byTask("get_media_buys");
  const phasesById = new Map(storyboard.phases.map((phase) => [phase.id, phase]));

  assert.equal(storyboard.version, "1.3.0");
  // 3.3 (adcp#8933): a compact seller with a creative library lists assign.
  const declared = phasesById.get("assignment_operations_declared");
  assert.deepEqual(declared.depends_on, []);
  assert.deepEqual(declared.requires_capability, { path: "creative.has_creative_library", equals: true });
  assert.equal(
    validation(declared.steps[0], "field_contains", "creative.assignment_operations[*]")?.value,
    "assign"
  );
  assert.deepEqual(storyboard.requires_capability, {
    path: "compliance_testing.scenarios",
    contains: "compact_direct_buy_lifecycle_probe",
  });
  assert.deepEqual(new Set(storyboard.required_tools), new Set([
    "list_products",
    "buy_products",
    "control_media_buy",
    "get_media_buys",
    "comply_test_controller",
  ]));
  for (const deprecated of ["get_products", "create_media_buy", "update_media_buy"]) {
    assert.equal(storyboard.required_tools.includes(deprecated), false);
    assert.equal(allSteps.some((step) => step.task === deprecated), false);
  }

  assert.ok(list && buy && control && readback);
  assert.deepEqual(phasesById.get("purchase_direct_offer").depends_on, [
    "discover_direct_offer",
  ]);
  assert.deepEqual(phasesById.get("control_direct_buy").depends_on, [
    "purchase_direct_offer",
  ]);
  assert.deepEqual(phasesById.get("read_controlled_buy").depends_on, [
    "control_direct_buy",
  ]);
  assert.deepEqual(
    new Map(list.context_outputs.map(({ name, path: outputPath }) => [name, outputPath])),
    new Map([
      ["direct_product_id", "products[0].product_id"],
      ["direct_pricing_option_id", "products[0].pricing_options[0].pricing_option_id"],
      ["direct_feed_version", "feed_version"],
      ["direct_pricing_version", "pricing_version"],
    ])
  );
  assert.equal(buy.sample_request.feed_version, "$context.direct_feed_version");
  assert.equal(buy.sample_request.pricing_version, "$context.direct_pricing_version");
  assert.ok(validation(list, "field_present", "pricing_version"));
  assert.equal(
    buy.sample_request.purchases[0].product_id,
    "$context.direct_product_id"
  );
  assert.equal(
    buy.sample_request.purchases[0].pricing_option_id,
    "$context.direct_pricing_option_id"
  );
  assert.match(buy.sample_request.idempotency_key, /^\$generate:uuid_v4#/);
  assert.equal(
    validation(
      buy,
      "field_equals_context",
      "accepted_proposal.commercial_terms.source_feed_version"
    )?.context_key,
    "direct_feed_version"
  );
  assert.equal(
    validation(
      buy,
      "field_equals_context",
      "accepted_proposal.commercial_terms.source_pricing_version"
    )?.context_key,
    "direct_pricing_version"
  );
  assert.equal(
    validation(
      buy,
      "field_equals_context",
      "accepted_proposal.commercial_terms.purchases[0].product_id"
    )?.context_key,
    "direct_product_id"
  );
  assert.equal(
    validation(
      buy,
      "field_equals_context",
      "accepted_proposal.commercial_terms.purchases[0].pricing_option_id"
    )?.context_key,
    "direct_pricing_option_id"
  );
  assert.equal(
    new Map(buy.context_outputs.map(({ name, path: outputPath }) => [name, outputPath]))
      .get("direct_accepted_proposal_id"),
    "accepted_proposal.proposal_id"
  );
  assert.equal(
    new Map(buy.context_outputs.map(({ name, path: outputPath }) => [name, outputPath]))
      .get("direct_accepted_terms_digest"),
    "accepted_proposal.terms_digest"
  );

  assert.equal(control.sample_request.media_buy_id, "$context.direct_media_buy_id");
  assert.equal(control.sample_request.revision, "$context.direct_buy_revision");
  assert.equal(control.sample_request.daily_budget_cap, 100);
  assert.equal(control.sample_request.idempotency_key, "$context.first_control_key");
  assert.equal(
    validation(control, "field_equals_context", "media_buy_status")?.context_key,
    "direct_buy_status"
  );

  assert.equal(
    readback.sample_request.media_buy_ids[0],
    "$context.controlled_media_buy_id"
  );
  assert.equal(readback.sample_request.include_history, 2);
  assert.equal(
    validation(readback, "field_equals_context", "media_buys[0].revision")
      ?.context_key,
    "controlled_revision"
  );
  assert.equal(
    validation(readback, "field_equals_context", "media_buys[0].status")
      ?.context_key,
    "controlled_media_buy_status"
  );
  assert.equal(
    validation(readback, "field_equals_context", "media_buys[0].history[0].revision")
      ?.context_key,
    "controlled_revision"
  );
  assert.equal(
    validation(readback, "field_equals_context", "media_buys[0].history[1].revision")
      ?.context_key,
    "direct_buy_revision"
  );
  assert.equal(
    validation(readback, "field_less_than", "media_buys[0].history[1].revision")
      ?.context_key,
    "controlled_revision"
  );
  assert.equal(
    validation(readback, "field_value", "media_buys[0].daily_budget_cap")?.value,
    100
  );
  assert.equal(
    validation(readback, "field_equals_context", "media_buys[0].accepted_proposal_id")
      ?.context_key,
    "direct_accepted_proposal_id"
  );
  assert.equal(
    validation(
      readback,
      "field_equals_context",
      "media_buys[0].accepted_proposal_terms_digest"
    )?.context_key,
    "direct_accepted_terms_digest"
  );
  assert.equal(
    validation(
      readback,
      "field_equals_context",
      "media_buys[0].accepted_proposal.proposal_id"
    )?.context_key,
    "direct_accepted_proposal_id"
  );
  assert.equal(
    validation(
      readback,
      "field_equals_context",
      "media_buys[0].accepted_proposal.terms_digest"
    )?.context_key,
    "direct_accepted_terms_digest"
  );
});

test("compact direct-buy lifecycle retries the first control after a later one", () => {
  const byId = new Map(steps(readStoryboard("compact_direct_buy_lifecycle")).map((step) => [step.id, step]));
  const first = byId.get("cap_compact_direct_buy_daily_budget");
  const later = byId.get("lower_cap_again");
  const retry = byId.get("retry_first_control");
  const stale = byId.get("reject_stale_revision");

  assert.equal(later.sample_request.revision, "$context.controlled_revision");
  assert.deepEqual(retry.sample_request, first.sample_request);
  assert.equal(validation(retry, "field_value", "replayed")?.value, true);
  assert.equal(validation(retry, "field_equals_context", "revision")?.context_key, "controlled_revision");
  assert.equal(stale.sample_request.revision, first.sample_request.revision);
  assert.notEqual(stale.sample_request.idempotency_key, first.sample_request.idempotency_key);
  assert.equal(stale.validations.find((check) => check.check === "error_code")?.value, "CONFLICT");
});

test("compact direct-buy controller docs publish the pricing and snapshot contract", () => {
  const source = fs.readFileSync(
    path.join(ROOT, "docs", "building", "by-layer", "L3", "comply-test-controller.mdx"),
    "utf8"
  );
  const sectionStart = source.indexOf("### `compact_direct_buy_lifecycle_probe`");
  const sectionEnd = source.indexOf("**Params:**", sectionStart);
  assert.ok(sectionStart >= 0 && sectionEnd > sectionStart);
  const contract = source.slice(sectionStart, sectionEnd);

  for (const field of [
    "pricing_version",
    "source_pricing_version",
    "accepted_proposal_id",
    "accepted_proposal_terms_digest",
  ]) {
    assert.match(contract, new RegExp(`\\b${field}\\b`));
  }
});

test("compact direct-buy task pages remain testable", () => {
  for (const page of ["list_products", "buy_products", "control_media_buy"]) {
    const source = fs.readFileSync(
      path.join(ROOT, "docs", "media-buy", "task-reference", `${page}.mdx`),
      "utf8"
    );
    assert.match(source, /^---[\s\S]*?^testable: true$/m, `${page} is testable`);
  }
});

test("expiry and compatibility probes preserve the intended error precedence", () => {
  const expiry = readStoryboard("expired_proposal_execution");
  const expireStep = steps(expiry).find(
    (step) => step.sample_request?.params?.operation === "expire_proposal"
  );
  assert.ok(expireStep);
  assert.equal(expireStep.sample_request.scenario, "compact_product_lifecycle_probe");
  assert.equal(expireStep.sample_request.params.expires_at, undefined);
  assert.equal(expireStep.sample_request.params.target_time, undefined);

  for (const name of ["declined_proposal_execution", "expired_proposal_execution"]) {
    const createStep = steps(readStoryboard(name)).find(
      (step) => step.task === "create_media_buy"
    );
    assert.ok(createStep);
    assert.equal(createStep.requires_tool, "create_media_buy");
    assert.match(String(createStep.sample_request.total_budget.amount), /^\$context\./);
    assert.match(String(createStep.sample_request.total_budget.currency), /^\$context\./);
    assert.match(String(createStep.sample_request.start_time), /^\$context\./);
    assert.match(String(createStep.sample_request.end_time), /^\$context\./);
  }
});
