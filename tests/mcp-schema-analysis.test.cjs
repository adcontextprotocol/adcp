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
  // Replacing repeated inline object copies with shared core definitions adds
  // 31 definitions the media-buy inputs reach, 27 of them repeated, and 103
  // instances: 1,312, 341 and 235. Giving the money, range, distance, and
  // postal address fields one definition each adds 9 instances and 5 unique
  // definitions, 1 of them repeated: 1,321, 346 and 236.
  // Giving collection and list IDs one definition each adds 7 instances and 3
  // unique definitions, 1 of them repeated (installment IDs already reference
  // core/installment-id.json): 1,328, 349 and 237.
  // Giving account and agent fields one definition each adds 8 instances and 1
  // unique, repeated definition: 1,336, 350 and 238.
  // Giving brand fields one definition each adds 24 instances and 2 unique,
  // repeated definitions: 1,360, 352 and 240.
  // Giving creative fields one definition each adds 4 instances and 1 unique,
  // repeated definition: 1,364, 353 and 241.
  // Giving DOOH, placement, and pixel length fields one definition each adds 7
  // instances and 1 unique, repeated definition: 1,371, 354 and 242.
  // Giving signal and audience fields one definition each adds 14 instances and
  // 3 unique, repeated definitions: 1,385, 357 and 245.
  // Giving each targeting and optimization field one definition adds 56
  // instances and 14 unique, repeated definitions: 1,441, 371 and 259.
  // Giving each delivery and reporting field one definition adds 6 instances
  // and 6 unique definitions, none of them repeated: 1,447, 377 and 259.
  // Giving each media buy field one definition adds 7 instances and 3 unique
  // definitions, none of them repeated: 1,454, 380 and 259.
  // Giving each pricing option field one definition adds 4 instances and 4
  // unique definitions, none of them repeated: 1,458, 384 and 259. Giving the
  // age intent, event goal target, and publisher domains their own documents
  // adds 5 instances and 1 unique, repeated definition: 1,463, 385 and 260.
  // Giving each cross-document reference target its own document, one per
  // field, adds 39 definitions the media-buy inputs reach, 25 of them
  // repeated, and 129 instances: 1,592, 424 and 285.
  // Merged with main 38e4ef3ab3 through #8536: the get_adcp_capabilities
  // protocols filter references enums/supported-protocol.json (+1 instance,
  // +1 unique): 1,593, 425 and 285.
  // Merged with #9220 after main's #9122 and 5f4f195655: core/timestamp.json,
  // core/calendar-date.json and the refine_proposals account add 27
  // instances, 1 unique and 2 repeated definitions. Each targeting
  // include/exclude pair shares one document (12 documents go and
  // core/targeting-audiences.json comes: -55 instances, -11 unique, -11
  // repeated), and the product purchase flight times reference
  // core/timestamp.json (-2, -2): 1,563, 413 and 276.
  // Merged with #9220 after main's 145de80ba4: brand_kit_override.fonts
  // (#9621), its font role, structured font and font files (named documents
  // here) and the named font schemas, and enums/nl-postal-system.json (#9592):
  // +62 instances, +9 unique, +9 repeated: 1,625, 422 and 285.
  // Merged with #9220 after main's 8dbbcecadc: the brand_kit_override color
  // value references core/hex-color-list.json, the array-only list
  // get_brand_identity colors take in 4.0 (+7 instances, +1 unique, +1
  // repeated); main's cancellation policy (#9796) adds no definition here:
  // 1,632, 423 and 286.
  // Merged with #9220 after main's ccaa8aa6ef: 4.0 removes the legacy webhook
  // authentication block (#8662) and with it core/webhook-authentication.json,
  // core/webhook-auth-schemes.json, enums/auth-scheme.json and
  // core/auth-credential.json from every webhook registration (-32 instances,
  // -4 unique, -4 repeated). Giving every value list one source: the reporting
  // webhook frequency references enums/reporting-frequency.json beside its
  // narrowing, which the inputs already reach elsewhere (+3 instances, +1
  // repeated); the protocol filter references enums/adcp-protocol.json instead
  // of supported-protocol (no net change): 1,603, 419 and 283.
  // Merged with #9193 after main's 435e7fb915: 4.0 requires a dotted brand domain
  // (#9909), which core/brand-domain.json states once for brand-ref.json and
  // brand-key.json, so every input that carries a brand reference reaches it
  // (+16 instances, +1 unique, +1 repeated): 1,619, 420 and 284.
  assert.equal(report.definition_instances, 1619);
  assert.equal(report.unique_definitions, 420);
  assert.equal(report.repeated_definitions, 284);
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
  // Ranked by repeated bytes. Targeting's field schemas are documents of their
  // own, so core/targeting.json itself is smaller than core/provenance.json.
  assert.equal(report.definitions[0].name, "external:core/provenance.json");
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

  const purchaseInput = definitions[PRODUCT_PURCHASE_INPUT];
  for (const inherited of [
    "pricing",
    "start_time",
    "end_time",
    "measurement_terms",
    "performance_standards",
  ]) {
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
  assert.equal(Object.keys(view.dictionary.$defs).length, 420);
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
  // actual signal.
  // The shared core definitions that replaced repeated inline objects carry
  // their own titles and descriptions, which moved the standalone context to
  // 409,997 bytes (400.39 KiB); the upper end of the band is 420 KiB. Merged
  // with #9180 after main's #9122 and 5f4f195655, one definition per field
  // measures 434,738 bytes (424.55 KiB); the upper end is 425 KiB. Merged
  // with #9180 after main's 145de80ba4 (brand_kit_override.fonts, #9621; Dutch
  // postal systems, #9592): 446,225 bytes (435.77 KiB); the upper end is 436 KiB.
  // Merged with #9180 after main's 8dbbcecadc (main's additions net of its 4.0
  // removals, #9463, which take main's context from 359,127 to 360,091 bytes,
  // and core/hex-color-list.json): 447,909 bytes (437.41 KiB); the upper end
  // is 438 KiB.
  assert.ok(
    variants.standalone.context_bytes > 200_000 &&
      variants.standalone.context_bytes < 438 * 1024,
    `standalone context outside [200 KiB, 438 KiB]: ${variants.standalone.context_bytes}`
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
