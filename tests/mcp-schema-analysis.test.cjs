#!/usr/bin/env node

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");
const test = require("node:test");
const Ajv2020 = require("ajv/dist/2020");
const {
  ACCOUNT_REF,
  BRAND_REF,
  PRODUCT_PURCHASE,
  PRODUCT_PURCHASE_INPUT,
  TARGETING,
  TARGETING_INPUT,
  TARGETING_REQUIREMENTS,
  adaptMediaBuyPromptArguments,
  analyzeInputSchemaWeights,
  applyMediaBuyPromptCleanupExperiment,
  buildSharedDefinitionsView,
  compactBytes,
  mergeDefinitions,
  toolsListPayload,
} = require("../scripts/mcp-schema-analysis.cjs");
const {
  DICTIONARY_ID,
  MODEL_CONTEXT_DIR,
  buildExperimentReport,
  loadRepresentativeMediaBuyRuntime,
} = require("../scripts/run-mcp-schema-context-experiment.cjs");

test("input-field weight report attributes the largest transitive schema graphs", () => {
  const { schemas } = loadRepresentativeMediaBuyRuntime();
  const report = analyzeInputSchemaWeights(schemas);

  assert.equal(report.tool_count, 20);
  // Exact Reliable Reporting reads include the shared pagination closure;
  // consumer-status sync adds one compact tool and its status definition;
  // targeting reuses four named codegen-safe item and cross-field schemas.
  // Structured package frequency-cap constraints and requirements add a small
  // shared closure (constraint, interval, and enum schemas). Aggregate
  // MediaBuy frequency capping adds a root value, product support, and
  // requirements closure to the representative media-buy graph. The
  // viewable_rate goal references the shared viewability standard enum.
  // outcome_target.cost_per adds its object and strength enum schemas, each
  // reached from list_products, request_proposals, and refine_proposals.
  // Daypart time granularity adds one shared enum reached through the
  // daypart requirement in the targeting-bearing tools. Experimental
  // list_collections (#8183) adds one tool and the collection selector,
  // collection kind, and genre taxonomy definitions it alone reaches, plus the
  // shared locale tag its languages filter references.
  // Media-buy lineage adds the shared lineage reason enum, reached from
  // create_media_buy and buy_products.
  // opportunity.later_proposals adds a Duration reference to the shared
  // opportunity context reached from the proposal and purchase tools (+2).
  // Core gender adds one shared predicate reached by five inputs.
  // core/task-id.json, the one task_id definition, is reached by one input
  // (+1 instance, +1 unique).
  // Experimental installment refinement (#8967) adds installment-change-set,
  // installment-change and the closed canonical-installment-ref to the
  // refine_proposals input (+3 instances, +3 unique).
  // Naming the currency code, country code, idempotency key, domain name, and
  // HTTPS URL (#8525) turns five inline subschemas into definitions (+78
  // instances, +5 unique). Naming the further repeated scalar concepts adds 209
  // instances and 61 unique definitions; naming repeated enums adds 27 and 8;
  // naming every remaining repeat adds 95 and 27. Pointing every site at one
  // definition adds 57 and 10. With installment refinement on top, whose
  // product_id and action reference core/product-id.json and
  // enums/membership-action.json, the report measures 1,182 instances and 306
  // unique definitions. Naming the legacy webhook authentication object
  // (#8907), reached from push_notification_config and reporting_webhook,
  // adds 8 instances and 1 unique, repeated definition: 1,190, 307 and 206.
  // Naming money (#8471), reached from the media-buy budgets and the
  // governance commitments, adds 3 instances and 1 unique, repeated
  // definition: 1,193, 308 and 207.
  // The account operator's domain references core/registrable-domain.json
  // (#8951), reached by 15 inputs (+15 instances, +1 unique, repeated), and
  // installment_id references core/installment-id.json (+1 instance, +1
  // unique): 1,209, 310 and 208.
  // The get_adcp_capabilities protocols filter references
  // enums/supported-protocol.json (#9551 made it the same seven values as
  // supported_protocols): +1 instance, +1 unique: 1,210, 311 and 208.
  // Merged with main after #9122: core/timestamp.json, the one UTC timestamp
  // definition, replaces inline date-times and is reached by 17 inputs (+17
  // instances, +1 unique, +1 repeated); core/calendar-date.json, which this
  // branch already names, is reached by 6 more inputs and becomes repeated
  // (+6 instances, +1 repeated): 1,233, 312 and 210.
  // refine_proposals account (#9533) reaches the canonical account reference
  // and the brand key it references from one more input (+2 instances). On
  // this branch the canonical account reference also reaches
  // core/account-id.json, core/operator-unit.json and
  // core/registrable-domain.json, so it adds 4 instances: 1,237, 312 and 210.
  // Merged with main at 145de80ba4: brand_kit_override.fonts (#9621) reaches
  // core/brand-font-file.json from every input that carries a brand reference,
  // and on this branch the font file and the override's font role reference
  // the named font schemas (+35 instances, +5 unique, +5 repeated); the Dutch
  // postal systems (#9592) add enums/nl-postal-system.json (+6 instances, +1
  // unique, +1 repeated): 1,278, 318 and 216.
  // Merged with main at 8dbbcecadc: the cancellation policy on compact
  // products and accepted purchases (#9796) gives buy_products a dated
  // window, so core/datetime-range.json, until then reached only from
  // provide_performance_feedback, becomes a shared definition (+2 instances,
  // +1 unique, +1 repeated): 1,280, 319 and 217.
  // Merged with main at ccaa8aa6ef: 4.0 removes the legacy webhook
  // authentication block (#8662). Every webhook registration reached
  // core/webhook-authentication.json and, through it, enums/auth-scheme.json
  // and core/auth-credential.json (-24 instances, -3 unique, -3 repeated):
  // 1,256, 316 and 214.
  // Merged with main at 435e7fb915: 4.0 requires a dotted brand domain
  // (#9909), which core/brand-domain.json states once for brand-ref.json and
  // brand-key.json, so every input that carries a brand reference reaches it
  // (+16 instances, +1 unique, +1 repeated): 1,272, 317 and 215.
  assert.equal(report.definition_instances, 1272);
  assert.equal(report.unique_definitions, 317);
  assert.equal(report.repeated_definitions, 215);
  assert.ok(report.repeated_definition_bytes > 180_000);

  assert.deepEqual(
    report.fields.slice(0, 5).map(({ tool, field }) => [tool, field]),
    [
      ["refine_proposals", "refinements"],
      ["list_products", "criteria"],
      ["request_proposals", "criteria"],
      ["buy_products", "purchases"],
      ["control_media_buy", "packages"],
    ]
  );
  assert.ok(report.fields[0].transitive_definition_count >= 70);
  assert.ok(report.fields[0].transitive_definition_bytes > 40_000);
  assert.equal(report.definitions[0].name, "external:core/targeting.json");
});

test("prompt cleanup experiment is pure and leaves canonical schemas unchanged", () => {
  const { schemas } = loadRepresentativeMediaBuyRuntime();
  const before = structuredClone(schemas);
  const compact = applyMediaBuyPromptCleanupExperiment(schemas);
  assert.deepEqual(schemas, before);

  const { definitions } = mergeDefinitions(compact);
  assert.ok(!Object.hasOwn(definitions, ACCOUNT_REF));
  assert.ok(!Object.hasOwn(definitions, BRAND_REF));

  const targeting = definitions[TARGETING];
  const targetingInput = definitions[TARGETING_INPUT];
  for (const deprecated of [
    "axe_include_segment",
    "axe_exclude_segment",
    "signal_targeting",
  ]) {
    assert.ok(!Object.hasOwn(targeting.properties, deprecated));
    assert.ok(!Object.hasOwn(targetingInput.properties, deprecated));
  }

  const purchase = definitions[PRODUCT_PURCHASE];
  const purchaseInput = definitions[PRODUCT_PURCHASE_INPUT];
  for (const inherited of [
    "pricing",
    "start_time",
    "end_time",
    "measurement_terms",
    "performance_standards",
  ]) {
    assert.ok(!Object.hasOwn(purchase.properties, inherited));
    assert.ok(!Object.hasOwn(purchaseInput.properties, inherited));
  }

  const requirements = definitions[TARGETING_REQUIREMENTS];
  assert.deepEqual(Object.keys(requirements.properties), [
    "required_dimensions",
    "constraints",
    "ext",
  ]);
  assert.ok(
    requirements.properties.required_dimensions.items.enum.includes("browser")
  );
  assert.ok(requirements.properties.constraints.properties.browser);
});

test("prompt argument adapter expands compact targeting requirements before validation", () => {
  const compactArguments = {
    adcp_version: "3.2",
    criteria: {
      required_overlay_support: {
        required_dimensions: ["geo_countries", "browser"],
        constraints: { browser: { families: ["chrome", "safari"] } },
        ext: { experiment: true },
      },
    },
  };
  const adapted = adaptMediaBuyPromptArguments(
    "list_products",
    compactArguments
  );
  assert.deepEqual(
    compactArguments.criteria.required_overlay_support.required_dimensions,
    ["geo_countries", "browser"]
  );
  assert.deepEqual(adapted.criteria.required_overlay_support, {
    geo_countries: true,
    browser: { families: ["chrome", "safari"] },
    ext: { experiment: true },
  });
  assert.deepEqual(
    adaptMediaBuyPromptArguments("list_products", {
      criteria: { required_overlay_support: { geo_countries: true } },
    }),
    { criteria: { required_overlay_support: { geo_countries: true } } }
  );

  const canonicalSchema = JSON.parse(
    fs.readFileSync(
      path.join(
        MODEL_CONTEXT_DIR,
        "..",
        "media-buy",
        "list-products-request.json"
      ),
      "utf8"
    )
  );
  const validator = new Ajv2020({
    strict: false,
    validateFormats: false,
  }).compile(canonicalSchema);
  // The requirements container is open (a correction under DR-0036), so the
  // compact form also validates, but only as unknown requirements, which
  // match no product. The adapter turns it into the canonical dimensions.
  assert.equal(validator(compactArguments), true, JSON.stringify(validator.errors));
  assert.equal(validator(adapted), true, JSON.stringify(validator.errors));
});

test("shared dictionary resolves every experimental tool schema when explicitly registered", () => {
  const { schemas, tools } = loadRepresentativeMediaBuyRuntime();
  const view = buildSharedDefinitionsView({
    schemas,
    tools,
    dictionaryId: DICTIONARY_ID,
  });

  assert.equal(view.dictionary.$id, DICTIONARY_ID);
  // Must match the intentionally pinned unique-definition inventory above.
  assert.equal(Object.keys(view.dictionary.$defs).length, 317);
  for (const tool of Object.values(view.tools)) {
    assert.equal(tool.inputSchema.$defs, undefined);
    assert.match(
      JSON.stringify(tool.inputSchema),
      /adcp:\/\/schemas\/shared#\/\$defs\//
    );
  }

  const firstSchema = Object.values(view.tools)[0].inputSchema;
  assert.throws(
    () =>
      new Ajv2020({ strict: false, validateFormats: false }).compile(
        firstSchema
      ),
    /can't resolve reference/
  );

  const validator = new Ajv2020({ strict: false, validateFormats: false });
  validator.addSchema(view.dictionary);
  for (const [toolName, tool] of Object.entries(view.tools)) {
    assert.doesNotThrow(() => validator.compile(tool.inputSchema), toolName);
  }
});

test("official MCP TypeScript v2 validator accepts a pre-registered local dictionary", () => {
  const adcpSdkRequire = createRequire(require.resolve("@adcp/sdk/package.json"));
  const { AjvJsonSchemaValidator } = adcpSdkRequire(
    "@modelcontextprotocol/client/validators/ajv"
  );
  const { schemas, tools } = loadRepresentativeMediaBuyRuntime();
  const view = buildSharedDefinitionsView({
    schemas,
    tools,
    dictionaryId: DICTIONARY_ID,
  });
  const firstSchema = Object.values(view.tools)[0].inputSchema;

  assert.throws(
    () => new AjvJsonSchemaValidator().getValidator(firstSchema),
    /can't resolve reference/
  );

  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  ajv.addSchema(view.dictionary);
  const provider = new AjvJsonSchemaValidator(ajv);
  for (const [toolName, tool] of Object.entries(view.tools)) {
    assert.doesNotThrow(
      () => provider.getValidator(tool.inputSchema),
      toolName
    );
  }
});

test("experiment report keeps all alternatives smaller than standalone model context", () => {
  const report = buildExperimentReport();
  const variants = report.variants;
  assert.equal(report.status, "non-normative");
  assert.equal(report.prompt_cleanup_adapter.required, true);
  assert.equal(report.selection.tools.length, 20);
  // Tolerance band, not an exact pin: every schema-touching PR shifts this
  // number, and an exact equality forced each one to re-pin the constant —
  // guaranteeing merge conflicts between any two in-flight schema PRs (#6571).
  // The meaningful invariants are that the standalone context stays large
  // enough for the experiment comparisons to matter and below the projection
  // budget; the ratio and payload-consistency assertions below carry the
  // actual signal. Merged with main at 145de80ba4, main's
  // brand_kit_override.fonts (#9621) and Dutch postal systems (#9592) bring
  // this branch's standalone context to 419,542 bytes / 409.71 KiB (410,883
  // without the fonts), so the upper end moves to 410 KiB. Merged with main at
  // 8dbbcecadc, main's additions net of its 4.0 removals (#9463) take main's
  // standalone context from 359,127 to 360,091 bytes and this branch's to
  // 420,596 bytes / 410.74 KiB, so the upper end moves to 411 KiB.
  assert.ok(
    variants.standalone.context_bytes > 200_000 &&
      variants.standalone.context_bytes < 411 * 1024,
    `standalone context outside [200 KiB, 411 KiB]: ${variants.standalone.context_bytes}`
  );
  // Baseline projection improvements also shrink the denominator, so a fixed
  // additional percentage is not stable. Require a material absolute saving:
  // default-boolean compaction leaves 339,678 -> 282,067 bytes (56.3 KiB saved).
  const cleanupSavings = variants.standalone.context_bytes - variants.prompt_cleanup.context_bytes;
  assert.ok(
    cleanupSavings > 50 * 1024,
    `prompt cleanup saves too little: ${cleanupSavings} bytes ` +
      `(${variants.standalone.context_bytes} standalone -> ${variants.prompt_cleanup.context_bytes} cleanup)`
  );
  // Report both operands on failure: this bound drifts into its own limit and
  // is then re-pinned by whichever schema PR trips it first (#6571), and the
  // bare assert.ok gave no way to see how close it was without instrumenting
  // the test. The threshold itself is left where main set it.
  assert.ok(
    variants.shared_dictionary.context_bytes <
      variants.standalone.context_bytes * 0.39,
    `shared dictionary is not materially smaller than standalone: ${variants.shared_dictionary.context_bytes} of ${variants.standalone.context_bytes}`
  );
  assert.ok(
    variants.shared_dictionary_with_prompt_cleanup.context_bytes <
      variants.shared_dictionary.context_bytes
  );
  assert.ok(
    variants.shared_dictionary.dictionary_definitions > 100,
    `shared dictionary unexpectedly small: ${variants.shared_dictionary.dictionary_definitions} definitions`
  );
  assert.ok(
    variants.shared_dictionary_with_prompt_cleanup.dictionary_definitions <
      variants.shared_dictionary.dictionary_definitions,
    "prompt cleanup should strictly reduce dictionary definitions"
  );

  const { tools } = loadRepresentativeMediaBuyRuntime();
  assert.equal(
    compactBytes(toolsListPayload(tools)),
    variants.standalone.context_bytes
  );
});
