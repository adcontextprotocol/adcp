const fs = require("node:fs");
const path = require("node:path");
const { sdkCheckpoints } = require("./helpers/sdk-checkpoint.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const Ajv = require("ajv");
const addFormats = require("ajv-formats");
const YAML = require("yaml");

const SCHEMA_ROOT = path.join(__dirname, "..", "static", "schemas", "source");
const { ensureBuiltSchemas, readBuiltSchema } = require("../scripts/built-schemas.cjs");

ensureBuiltSchemas();

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function currentCheckpoint() {
  const trainingAgentTypes = fs.readFileSync(
    path.join(__dirname, "..", "server", "src", "training-agent", "types.ts"),
    "utf8"
  );
  const wireVersion = trainingAgentTypes.match(
    /TRAINING_AGENT_CURRENT_ADCP_VERSION\s*=\s*'([^']+)'/
  );
  assert.ok(wireVersion, "training-agent current AdCP version must be explicit");
  // Learner instructions name the stable SDK, not a prerelease the repo may run.
  return {
    sdkVersion: sdkCheckpoints().stable,
    wireVersion: wireVersion[1],
  };
}

async function compile(uri) {
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    discriminator: true,
    loadSchema: async (ref) => readBuiltSchema(ref),
  });
  addFormats(ajv);
  return ajv.compileAsync(readBuiltSchema(uri));
}

function errors(validate) {
  return (validate.errors || [])
    .map((error) => `${error.instancePath}: ${error.message}`)
    .join("; ");
}

test("get_products accepts real targeting and future overlay support", async () => {
  const validate = await compile(
    "/schemas/media-buy/get-products-request.json"
  );
  const payload = {
    buying_mode: "brief",
    brief: "Premium national video",
    filters: { channels: ["olv"], pricing_currencies: ["USD"] },
    targeting_overlay: {
      geo_countries: ["US"],
      device_platform_exclude: ["fire_os"],
      placement_selection: {
        mode: "selected",
        placement_refs: [
          { publisher_domain: "pinnacle-media.example", placement_id: "feed" },
        ],
      },
    },
    required_overlay_support: {
      geo_metros: { systems: ["nielsen_dma"] },
      placement_selection: true,
      property_list: true,
      collection_list: true,
      device_platform_exclude: true,
    },
  };
  assert.equal(validate(payload), true, errors(validate));
});

test("frequency cap detail preserves the legacy boolean and separates aggregate support", async () => {
  const [validateSupport, validateRequirements, validateMediaBuySupport,
    validateMediaBuyRequirements, validateCanonicalProduct,
    validateMediaBuyCapability] = await Promise.all([
    compile("/schemas/core/targeting-overlay-support.json"),
    compile("/schemas/core/targeting-overlay-requirements.json"),
    compile("/schemas/core/media-buy-support.json"),
    compile("/schemas/core/media-buy-support-requirements.json"),
    compile("/schemas/core/canonical-product.json"),
    compile("/schemas/core/media-buy-frequency-cap-capability.json"),
  ]);

  const constraints = {
    mutable_fields: ["max_impressions"],
    supported_control_modes: ["max_impressions"],
    supported_per_units: ["individuals"],
    max_impressions_constraints: { minimum: 1, maximum: 10 },
    window_constraints: [
      { unit: "days", allowed_intervals: [1, 7, 30] },
    ],
  };
  assert.equal(
    validateSupport({ frequency_cap: true }),
    true,
    errors(validateSupport)
  );
  assert.equal(
    validateSupport({ frequency_cap: constraints }),
    false,
    "the legacy capability never widens from boolean to object"
  );
  assert.equal(
    validateSupport({ frequency_cap_support: constraints }),
    true,
    "constrained support is independently positive so it does not weaken legacy true"
  );
  assert.equal(
    validateSupport({ frequency_cap_support: { ext: { vendor: true } } }),
    false,
    "extension-only detail does not advertise positive frequency-cap support"
  );
  assert.equal(
    validateSupport({ frequency_cap: true, frequency_cap_support: constraints }),
    false,
    "a product declares one form so structured constraints are always binding"
  );
  assert.equal(
    validateRequirements({ frequency_cap: true, frequency_cap_support: {} }),
    false,
    "a requirement carrying both forms would exclude every constrained product"
  );
  assert.equal(
    validateRequirements({
      frequency_cap_support: {
        mutable_fields: ["max_impressions"],
        supported_per_units: ["individuals"],
      },
    }),
    true,
    errors(validateRequirements)
  );
  assert.equal(
    validateRequirements({ frequency_cap_support: {} }),
    true,
    "an empty structured requirement requests any positive old or new support form"
  );
  assert.equal(
    validateMediaBuySupport({
      frequency_cap: true,
      frequency_cap_constraints: constraints,
    }),
    true,
    errors(validateMediaBuySupport)
  );
  assert.equal(
    validateMediaBuySupport({
      frequency_cap: true,
      frequency_cap_constraints: { supported_control_modes: ["suppress"] },
    }),
    false,
    "aggregate support is max-impressions-only in 3.2"
  );
  assert.equal(
    validateMediaBuySupport({ frequency_cap: true }),
    true,
    "bare participation is a complete aggregate declaration; constraints are optional"
  );
  assert.equal(
    validateMediaBuySupport({ frequency_cap_constraints: constraints }),
    false,
    "constraints cannot appear without positive participation"
  );
  assert.equal(
    validateMediaBuySupport({ ext: { vendor: true } }),
    false,
    "extension-only media-buy support is not a positive capability"
  );
  assert.equal(
    validateMediaBuySupport({ future_shared_control: true }),
    true,
    "unknown future media-buy capabilities remain forward compatible"
  );
  assert.equal(
    validateMediaBuyRequirements({ frequency_cap: true }),
    true,
    errors(validateMediaBuyRequirements)
  );
  assert.equal(
    validateMediaBuyCapability({ supported_per_units: ["individuals"] }),
    false,
    "seller-wide aggregate capability cannot leave its executable domain implicit"
  );
  assert.equal(
    validateMediaBuyCapability({
      supported_control_modes: ["max_impressions"],
      supported_per_units: ["individuals"],
      max_impressions_constraints: { minimum: 1, maximum: 10 },
      window_constraints: [{ unit: "campaign", allowed_intervals: [1] }],
    }),
    true,
    errors(validateMediaBuyCapability)
  );
  assert.equal(
    validateCanonicalProduct({
      product_id: "prod_video",
      name: "Streaming video",
      media_buy_support: { frequency_cap: true },
    }),
    true,
    errors(validateCanonicalProduct)
  );
  assert.equal(
    validateCanonicalProduct({
      product_id: "prod_unaddressable",
      name: "Unaddressable placement",
      identity: { persistent_identifier: false },
      media_buy_support: { frequency_cap: true },
    }),
    false,
    "identity-absence products cannot promise aggregate frequency counting"
  );
  assert.equal(
    validateCanonicalProduct({
      product_id: "prod_create_only_unaddressable",
      name: "Unaddressable placement",
      identity: { persistent_identifier: false },
      overlay_support: { frequency_cap_support: constraints },
    }),
    false,
    "identity-absence products cannot promise constrained package frequency counting"
  );

  const validateConstraints = await compile("/schemas/core/frequency-cap-constraints.json");
  assert.equal(
    validateConstraints({
      mutable_fields: ["max_impressions"],
      max_impressions_constraints: { allowed_values: [1, 3, 5] },
      window_constraints: [
        { unit: "hours", minimum_interval: 1, maximum_interval: 24 },
        { unit: "campaign", allowed_intervals: [1] },
      ],
    }),
    true,
    errors(validateConstraints)
  );
  assert.equal(
    validateConstraints({ mutable_fields: [] }),
    true,
    "an empty mutable_fields list is the create-only declaration"
  );
  assert.equal(
    Object.hasOwn(validateConstraints.schema.properties, "mutable"),
    false,
    "mutability has exactly one representation"
  );
  assert.equal(
    validateConstraints({ window_constraints: [{ unit: "days" }] }),
    false,
    "duration units require exact presets or inclusive bounds"
  );
  assert.equal(
    validateConstraints({
      window_constraints: [
        { unit: "days", allowed_intervals: [1, 7], minimum_interval: 1, maximum_interval: 7 },
      ],
    }),
    false,
    "presets and ranges are mutually exclusive, so no intersection rule is needed"
  );
  assert.equal(
    validateConstraints({
      max_impressions_constraints: { minimum: 1, maximum: 10, step: 2 },
    }),
    // Open by default (DR-0036): `step` is defined nowhere, so it is an unknown key and validates.
    true,
    "count ranges declare no step; it is an ignored unknown key"
  );

  const requirementsSchema = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "core", "frequency-cap-requirements.json"), "utf8")
  );
  assert.equal(
    validateRequirements({
      frequency_cap_support: { supported_window_units: ["days"], mutable_fields: ["max_impressions"] },
    }),
    true,
    errors(validateRequirements)
  );
  assert.match(
    requirementsSchema.description,
    /omits that list.*seller-wide supported_window_units includes it or is omitted/s,
    "unit requirements resolve through seller-wide inheritance rather than a product-only precise-constraint rule"
  );
  assert.match(
    requirementsSchema.properties.mutable_fields.description,
    /mutable_fields: \[\] is create-only and never matches a non-empty list/,
    "create-only products are excluded from mutability requirements"
  );
});

test("frequency cap scope is determined by request location", async () => {
  const [validateGetProducts, validateBuy, validateControl, validateUpdate,
    validateMediaBuyCap, validateRefinement, validateAvailableAction] = await Promise.all([
    compile("/schemas/media-buy/get-products-request.json"),
    compile("/schemas/media-buy/buy-products-request.json"),
    compile("/schemas/media-buy/control-media-buy-request.json"),
    compile("/schemas/media-buy/update-media-buy-request.json"),
    compile("/schemas/core/media-buy-frequency-cap.json"),
    compile("/schemas/media-buy/proposal-refinement.json"),
    compile("/schemas/core/media-buy-available-action.json"),
  ]);
  const cap = {
    max_impressions: 3,
    per: "individuals",
    window: { interval: 7, unit: "days" },
  };
  const frequencyCapSchema = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "core", "frequency-cap.json"), "utf8")
  );
  assert.equal(
    Object.hasOwn(frequencyCapSchema.properties, "scope"),
    false,
    "FrequencyCap has no normative scope discriminator; field location defines scope"
  );
  const validateFrequencyCap = await compile("/schemas/core/frequency-cap.json");
  assert.equal(
    validateFrequencyCap({ ...cap, scope: "media_buy" }),
    true,
    "previously accepted extension-shaped fields stay valid but do not define scope"
  );
  assert.equal(validateMediaBuyCap(cap), true, errors(validateMediaBuyCap));
  assert.equal(
    validateMediaBuyCap({ suppress: { interval: 1, unit: "hours" } }),
    false,
    "3.2 aggregate caps require an explicit per unit through max_impressions"
  );

  assert.equal(
    validateGetProducts({
      buying_mode: "wholesale",
      media_buy_frequency_cap: cap,
      required_media_buy_support: { frequency_cap: true },
    }),
    true,
    errors(validateGetProducts)
  );
  assert.equal(
    validateBuy({
      idempotency_key: "550e8400-e29b-41d4-a716-446655441900",
      account: { account_id: "account_123" },
      brand: { domain: "acme.example" },
      feed_version: "feed-1",
      frequency_cap: cap,
      purchases: [{
        product_id: "prod_video",
        pricing_option_id: "cpm_usd",
        targeting_overlay: { frequency_cap: cap },
      }],
      start_time: "asap",
      end_time: "2027-01-01T00:00:00Z",
    }),
    true,
    errors(validateBuy)
  );
  assert.equal(
    validateControl({
      idempotency_key: "550e8400-e29b-41d4-a716-446655441901",
      account: { account_id: "account_123" },
      media_buy_id: "buy_123",
      revision: 2,
      frequency_cap: cap,
    }),
    true,
    errors(validateControl)
  );
  assert.equal(
    validateControl({
      idempotency_key: "550e8400-e29b-41d4-a716-446655441902",
      account: { account_id: "account_123" },
      media_buy_id: "buy_123",
      revision: 3,
      frequency_cap: null,
    }),
    true,
    errors(validateControl)
  );
  assert.equal(
    validateUpdate({
      idempotency_key: "550e8400-e29b-41d4-a716-446655441903",
      account: { account_id: "account_123" },
      media_buy_id: "buy_123",
      frequency_cap: cap,
    }),
    true,
    errors(validateUpdate)
  );
  assert.equal(
    validateRefinement({
      proposal_id: "proposal_123",
      action: "revise",
      remove_media_buy_frequency_cap: true,
    }),
    true,
    errors(validateRefinement)
  );
  assert.equal(
    validateRefinement({
      proposal_id: "proposal_123",
      action: "revise",
      remove_media_buy_frequency_cap: true,
      criteria: { media_buy_frequency_cap: cap },
    }),
    false,
    "a refinement cannot replace and remove the root cap simultaneously"
  );

  const getMediaBuys = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "media-buy", "get-media-buys-response.json"), "utf8")
  );
  assert.equal(
    getMediaBuys.properties.media_buys.items.properties.frequency_cap.$ref,
    "/schemas/core/media-buy-frequency-cap.json",
    "readback exposes the root cap separately from package targeting"
  );

  const capabilities = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "protocol", "get-adcp-capabilities-response.json"), "utf8")
  );
  const mediaBuyCapabilities = capabilities.properties.media_buy.properties;
  assert.equal(
    Object.hasOwn(mediaBuyCapabilities.frequency_capping.properties, "supported_scopes"),
    false,
    "the legacy capability remains package-only"
  );
  assert.equal(
    Object.hasOwn(mediaBuyCapabilities, "aggregate_frequency_capping"),
    true,
    "aggregate infrastructure is independently discoverable"
  );

  const validActions = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "enums", "media-buy-valid-action.json"), "utf8")
  );
  assert.deepEqual(
    validActions.enumMetadata.update_frequency_caps.update_fields,
    ["packages[].targeting_overlay.frequency_cap"]
  );
  assert.equal(
    validActions.enum.includes("update_media_buy_frequency_cap"),
    false,
    "the deprecated flat valid_actions surface remains unchanged"
  );
  const availableActionId = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "core", "media-buy-available-action-id.json"), "utf8")
  );
  assert.deepEqual(
    availableActionId.enumMetadata.update_media_buy_frequency_cap.update_fields,
    ["frequency_cap"]
  );
  assert.equal(
    validateAvailableAction({
      action: "update_frequency_caps",
      mode: "self_serve",
      applicable_package_ids: ["pkg_mutable"],
    }),
    true,
    errors(validateAvailableAction)
  );
  assert.equal(
    validateAvailableAction({
      action: "update_media_buy_frequency_cap",
      mode: "self_serve",
    }),
    true,
    errors(validateAvailableAction)
  );
  const validateAllowedAction = await compile("/schemas/core/product-allowed-action.json");
  assert.equal(
    validateAllowedAction({ action: "update_media_buy_frequency_cap", modes: ["self_serve"] }),
    true,
    errors(validateAllowedAction)
  );
  assert.equal(
    validateAllowedAction({ action: "update_frequency_caps", modes: ["self_serve"] }),
    true,
    "legacy valid_actions values remain accepted in product allowed_actions"
  );
  assert.equal(
    validateAllowedAction({ action: "not_an_action", modes: ["self_serve"] }),
    false,
    "product allowed_actions still reject unknown identifiers"
  );
  const actionNotAllowed = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "error-details", "action-not-allowed.json"), "utf8")
  );
  assert.equal(
    actionNotAllowed.properties.attempted_action.$ref,
    "/schemas/core/media-buy-available-action-id.json",
    "ACTION_NOT_ALLOWED can identify structured-only media-buy actions"
  );

  const proposal = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "core", "proposal.json"), "utf8")
  );
  assert.equal(
    proposal.properties.frequency_cap.$ref,
    "/schemas/core/media-buy-frequency-cap.json",
    "legacy proposals expose the authoritative aggregate cap before execution"
  );
  const updateSchema = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "media-buy", "update-media-buy-request.json"), "utf8")
  );
  assert.match(updateSchema.properties.new_packages.description, /root frequency_cap/);
  assert.match(updateSchema.properties.new_packages.description, /rejects atomically/);
});

test("split discovery tasks carry targeting through shared criteria", async () => {
  const [validateList, validateRequest, validateRefine] = await Promise.all([
    compile("/schemas/media-buy/list-products-request.json"),
    compile("/schemas/media-buy/request-proposals-request.json"),
    compile("/schemas/media-buy/refine-proposals-request.json"),
  ]);
  const criteria = {
    offer_filters: { channels: ["olv"], pricing_currencies: ["USD"] },
    targeting_overlay: { geo_countries: ["US"] },
    required_overlay_support: {
      geo_metros: { systems: ["nielsen_dma"] },
      placement_selection: true,
    },
  };

  assert.equal(
    validateList({ brand: { domain: "acme.example" }, criteria }),
    true,
    errors(validateList)
  );
  assert.equal(
    validateRequest({
      idempotency_key: "550e8400-e29b-41d4-a716-446655441201",
      brand: { domain: "acme.example" },
      brief: "Reach outdoor enthusiasts with premium video.",
      criteria,
    }),
    true,
    errors(validateRequest)
  );
  assert.equal(
    validateRefine({
      idempotency_key: "550e8400-e29b-41d4-a716-446655441202",
      refinements: [
        {
          proposal_id: "proposal_123",
          action: "revise",
          criteria: { targeting_overlay: { geo_countries: ["CA"] } },
        },
      ],
    }),
    true,
    errors(validateRefine)
  );
  assert.equal(
    validateRefine({
      idempotency_key: "550e8400-e29b-41d4-a716-446655441203",
      refinements: [{ proposal_id: "proposal_123", action: "revise" }],
    }),
    false,
    "a refinement still needs structured criteria or a semantic ask"
  );
  assert.equal(
    validateRefine({
      idempotency_key: "550e8400-e29b-41d4-a716-446655441204",
      refinements: [{
        proposal_id: "proposal_123",
        action: "finalize",
        criteria: { targeting_overlay: { geo_countries: ["CA"] } },
      }],
    }),
    false,
    "finalization must not change structured targeting"
  );
});

test("split proposal responses expose brief targeting resolution", async () => {
  const [validateRequestResponse, validateRefineResponse] = await Promise.all([
    compile("/schemas/media-buy/request-proposals-response.json"),
    compile("/schemas/media-buy/refine-proposals-response.json"),
  ]);

  const requestSchema = JSON.parse(
    fs.readFileSync(
      path.join(SCHEMA_ROOT, "media-buy", "request-proposals-response.json"),
      "utf8"
    )
  );
  const refineSchema = JSON.parse(
    fs.readFileSync(
      path.join(SCHEMA_ROOT, "media-buy", "refine-proposals-response.json"),
      "utf8"
    )
  );
  assert.equal(
    requestSchema.properties.targeting_resolution.$ref,
    "/schemas/media-buy/get-products-targeting-resolution.json"
  );
  assert.equal(
    refineSchema.properties.results.items.properties.targeting_resolution.$ref,
    "/schemas/media-buy/get-products-targeting-resolution.json"
  );
  assert.equal(typeof validateRequestResponse, "function");
  assert.equal(typeof validateRefineResponse, "function");
});

test("product responses expose symmetric property and collection list application receipts", async () => {
  const [validateReceipt, validateCanonicalProduct] = await Promise.all([
    compile("/schemas/core/inventory-list-application.json"),
    compile("/schemas/core/canonical-product.json"),
  ]);
  const base = {
    agent_url: "https://governance.pinnacle.example",
    resolved_at: "2026-08-24T09:00:00Z",
    evaluated_at: "2026-08-24T09:00:02Z",
    summary: { matched: 59, unmatched: 141 },
  };
  const propertyReceipt = {
    ...base,
    list_type: "property",
    effect: "include",
    list_id: "pl_premium_inventory",
  };
  const collectionReceipt = {
    ...base,
    list_type: "collection",
    effect: "exclude",
    list_id: "cl_program_exclusions",
  };

  for (const listType of ["property", "collection"]) {
    for (const effect of ["include", "exclude"]) {
      assert.equal(
        validateReceipt({
          ...base,
          list_type: listType,
          effect,
          list_id: `${listType}_${effect}`,
        }),
        true,
        errors(validateReceipt)
      );
    }
  }
  assert.equal(
    validateReceipt({ ...collectionReceipt, auth_token: "must-not-echo" }),
    false,
    "the closed receipt shape rejects an explicit credential member"
  );
  assert.equal(
    validateReceipt({ ...collectionReceipt, mode: "exclude" }),
    // Open by default (DR-0036): `mode` is defined nowhere, so it is an unknown key and validates.
    true,
    "effect is the only declared application discriminator; mode is ignored"
  );
  assert.equal(
    validateReceipt({ ...collectionReceipt, entries_total: 200 }),
    // Open by default (DR-0036): `entries_total` is an unknown key and validates.
    true,
    "counts are declared only by the summary partition; entries_total is ignored"
  );
  assert.equal(
    validateCanonicalProduct({
      product_id: "prod_streaming_video",
      name: "Streaming video",
      list_applications: [propertyReceipt, collectionReceipt],
    }),
    true,
    errors(validateCanonicalProduct)
  );

  const legacyProduct = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "core", "product.json"), "utf8")
  );
  const canonicalProduct = JSON.parse(
    fs.readFileSync(
      path.join(SCHEMA_ROOT, "core", "canonical-product.json"),
      "utf8"
    )
  );
  for (const schema of [legacyProduct, canonicalProduct]) {
    assert.equal(
      schema.properties.list_applications.items.$ref,
      "/schemas/core/inventory-list-application.json"
    );
    assert.match(
      schema.properties.list_applications.description,
      /one receipt per application/i
    );
    assert.match(schema.properties.list_applications.description, /pre-list/i);
    assert.match(
      schema.properties.list_applications.description,
      /zero matches for any inclusion application make the product ineligible/i
    );
  }
  const receiptSchema = JSON.parse(
    fs.readFileSync(
      path.join(SCHEMA_ROOT, "core", "inventory-list-application.json"),
      "utf8"
    )
  );
  assert.equal(
    receiptSchema["x-adcp-validation"].verifier_constraints
      .inclusion_eligibility,
    "a_product_with_zero_matches_for_any_effective_include_application_is_not_returned"
  );
});

test("device-platform exclusion is typed and independently discoverable", async () => {
  const [validateTargeting, validateRequirements, validateSupport] =
    await Promise.all([
      compile("/schemas/core/targeting.json"),
      compile("/schemas/core/targeting-overlay-requirements.json"),
      compile("/schemas/core/targeting-overlay-support.json"),
    ]);

  assert.equal(
    validateTargeting({
      device_platform: ["android", "fire_os"],
      device_platform_exclude: ["fire_os"],
    }),
    true,
    errors(validateTargeting)
  );
  assert.equal(
    validateTargeting({ device_platform_exclude: ["beos"] }),
    false,
    "platform exclusions use the canonical device-platform enum"
  );
  assert.equal(
    validateRequirements({ device_platform_exclude: true }),
    true,
    errors(validateRequirements)
  );
  assert.equal(
    validateSupport({ device_platform_exclude: true }),
    true,
    errors(validateSupport)
  );

  // device_platform_exclude is a document of its own that carries the field's description.
  // device_platform_exclude references core/targeting-device-platform.json; the property states its role.
  const excludeSchema = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "static", "schemas", "source", "core", "targeting.json"), "utf8")
  ).properties.device_platform_exclude.description;
  assert.match(excludeSchema, /exclusion wins/i);
  assert.match(excludeSchema, /MUST reject/);
});

test("daypart targeting binds delivery clocks and product-scoped timezone modes", async () => {
  const [validateDaypart, validateTargeting, validateRequirements, validateSupport] =
    await Promise.all([
      compile("/schemas/core/daypart-target.json"),
      compile("/schemas/core/targeting.json"),
      compile("/schemas/core/targeting-overlay-requirements.json"),
      compile("/schemas/core/targeting-overlay-support.json"),
    ]);

  const base = {
    days: ["monday", "tuesday"],
    start_hour: 9,
    end_hour: 11,
  };
  for (const timezone of [
    undefined,
    "inventory_local",
    "UTC",
    "CET",
    "EST",
    "GMT",
    "MST",
    "PST8PDT",
    "America/New_York",
    "Etc/GMT+5",
  ]) {
    const daypart = timezone === undefined ? base : { ...base, timezone };
    assert.equal(validateDaypart(daypart), true, errors(validateDaypart));
  }
  for (const timezone of ["", "x".repeat(256)]) {
    assert.equal(
      validateDaypart({ ...base, timezone }),
      false,
      `a timezone of ${timezone.length} characters is outside 1 to 255`
    );
  }

  assert.equal(
    validateTargeting({ daypart_targets: [{ ...base, timezone: "America/New_York" }] }),
    true,
    errors(validateTargeting)
  );
  for (const declaration of [
    { daypart_targets: true },
    { daypart_targets: { timezone_modes: ["inventory_local"] } },
    {
      daypart_targets: {
        timezone_modes: ["inventory_local", "iana"],
        iana_timezones: true,
      },
    },
    {
      daypart_targets: {
        timezone_modes: ["iana"],
        iana_timezones: ["America/New_York", "CET"],
      },
    },
  ]) {
    assert.equal(validateSupport(declaration), true, errors(validateSupport));
  }
  assert.equal(
    validateRequirements({
      daypart_targets: {
        timezone_modes: ["iana"],
        iana_timezones: ["America/New_York"],
      },
    }),
    true,
    errors(validateRequirements)
  );
  for (const declaration of [
    { daypart_targets: {} },
    { daypart_targets: { timezone_modes: [] } },
    { daypart_targets: { timezone_modes: ["viewer_local"] } },
  ]) {
    assert.equal(validateSupport(declaration), false);
    assert.equal(validateRequirements(declaration), false);
  }
  for (const declaration of [
    { daypart_targets: { timezone_modes: ["iana"] } },
    {
      daypart_targets: {
        timezone_modes: ["inventory_local"],
        iana_timezones: ["America/New_York"],
      },
    },
  ]) {
    assert.equal(validateSupport(declaration), false);
  }

  const daypartSchema = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "core", "daypart-target.json"), "utf8")
  );
  const ianaTimezoneSchema = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "core", "iana-timezone.json"), "utf8")
  );
  const requirementSchema = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "core", "targeting-overlay-requirements.json"), "utf8")
  );
  const supportSchema = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "core", "targeting-overlay-support.json"), "utf8")
  );
  assert.equal(daypartSchema.properties.timezone.default, "inventory_local");
  assert.equal(
    daypartSchema.properties.timezone.anyOf[1].$ref,
    "/schemas/core/iana-timezone.json"
  );
  // The timezone mode and identifier lists are named definitions.
  const named = (node) => (node.$ref
    ? JSON.parse(fs.readFileSync(path.join(SCHEMA_ROOT, node.$ref.replace(/^\/schemas\//, "")), "utf8"))
    : node);
  assert.equal(
    named(requirementSchema.definitions.daypartRequirement.anyOf[1].properties.timezone_modes).items.$ref,
    "/schemas/enums/daypart-timezone-mode.json"
  );
  assert.equal(
    named(supportSchema.definitions.daypartSupport.anyOf[1].properties.iana_timezones.anyOf[1]).items.$ref,
    "/schemas/core/iana-timezone.json"
  );
  assert.equal(
    validateDaypart({ ...base, timezone: "user_timezone" }),
    true,
    "schema only constrains IANA identifier shape; runtime verifies TZDB membership"
  );
  assert.match(
    ianaTimezoneSchema["x-adcp-validation"].iana_timezone,
    /IANA_TZDB/
  );
});

test("browser-family inclusion and exclusion are typed and independently discoverable", async () => {
  const [validateTargeting, validateRequirements, validateSupport] =
    await Promise.all([
      compile("/schemas/core/targeting.json"),
      compile("/schemas/core/targeting-overlay-requirements.json"),
      compile("/schemas/core/targeting-overlay-support.json"),
    ]);
  const canonicalFamilies = [
    "chrome",
    "safari",
    "firefox",
    "edge",
    "opera",
    "samsung_internet",
    "android_webview",
    "other",
    "unknown",
  ];

  assert.equal(
    validateTargeting({
      browser: canonicalFamilies,
      browser_exclude: ["safari", "unknown"],
    }),
    true,
    errors(validateTargeting)
  );
  for (const invalid of [
    { browser: [] },
    { browser: ["internet_explorer"] },
    { browser: ["chrome", "chrome"] },
    { browser_exclude: [] },
    { browser_exclude: ["chromium"] },
  ]) {
    assert.equal(
      validateTargeting(invalid),
      false,
      `invalid browser targeting must fail: ${JSON.stringify(invalid)}`
    );
  }
  assert.equal(
    validateRequirements({ browser: true, browser_exclude: true }),
    true,
    errors(validateRequirements)
  );
  assert.equal(
    validateRequirements({
      browser: { families: ["chrome", "firefox"] },
      browser_exclude: { families: ["unknown"] },
    }),
    true,
    errors(validateRequirements)
  );
  assert.equal(
    validateSupport({ browser: true, browser_exclude: true }),
    true,
    errors(validateSupport)
  );
  assert.equal(
    validateSupport({
      browser: { families: ["chrome", "firefox"] },
      browser_exclude: { families: ["unknown"] },
    }),
    true,
    errors(validateSupport)
  );
  for (const invalid of [
    { browser: {} },
    { browser: { families: [] } },
    { browser: { families: ["internet_explorer"] } },
    { browser_exclude: { families: ["unknown", "unknown"] } },
  ]) {
    assert.equal(
      validateRequirements(invalid),
      false,
      `invalid browser requirement must fail: ${JSON.stringify(invalid)}`
    );
    assert.equal(
      validateSupport(invalid),
      false,
      `invalid browser support must fail: ${JSON.stringify(invalid)}`
    );
  }
  assert.equal(
    validateRequirements({ browser: false }),
    false,
    "browser support requirements are positive capabilities"
  );
  assert.equal(
    validateSupport({ browser: true }),
    true,
    errors(validateSupport)
  );
  assert.equal(
    validateSupport({ browser_exclude: true }),
    true,
    errors(validateSupport)
  );

  const browserEnum = JSON.parse(
    fs.readFileSync(
      path.join(SCHEMA_ROOT, "enums", "browser-family.json"),
      "utf8"
    )
  );
  assert.deepEqual(browserEnum.enum, canonicalFamilies);
  assert.match(browserEnum.description, /other means a seller-recognized/i);
  assert.match(browserEnum.description, /unknown means the seller cannot classify/i);
  assert.match(browserEnum.description, /impression delivery and rendering environment/i);
  assert.match(browserEnum.description, /MUST NOT be inferred solely/i);
  assert.match(browserEnum.description, /android_webview means an impression reliably classified/i);

  const targeting = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "core", "targeting.json"), "utf8")
  );
  // browser and browser_exclude are documents of their own that carry the fields' descriptions.
  const fieldSchema = (name) => JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, targeting.properties[name].$ref.replace(/^\/schemas\//, "")), "utf8")
  );
  const browser = fieldSchema("browser");
  assert.match(browser.description, /families not listed are ineligible/i);
  assert.match(browser.description, /exclusion wins/i);
  assert.match(browser.description, /Browser and device constraints intersect/i);
  assert.match(browser.description, /not the post-click landing-page browser/i);
  assert.match(browser.description, /MUST reject/i);
  assert.match(fieldSchema("browser_exclude").description, /exclusion wins/i);
});

test("seller targeting rollups are explicit true-valued routing hints", async () => {
  const validate = await compile(
    "/schemas/protocol/get-adcp-capabilities-response.json"
  );
  const targetingRollups = {
    placement_selection: true,
    property_list: true,
    property_list_exclude: true,
    collection_list: true,
    collection_list_exclude: true,
  };
  const payload = {
    adcp_version: "3.2-beta",
    adcp_major_version: 3,
    status: "completed",
    adcp: {
      major_versions: [3],
      supported_versions: ["3.1", "3.2-beta"],
      idempotency: { supported: false },
    },
    supported_protocols: ["media_buy"],
    media_buy: {
      execution: { targeting: targetingRollups },
    },
  };

  assert.equal(validate(payload), true, errors(validate));

  const schema = JSON.parse(
    fs.readFileSync(
      path.join(
        SCHEMA_ROOT,
        "protocol",
        "get-adcp-capabilities-response.json"
      ),
      "utf8"
    )
  );
  const properties =
    schema.properties.media_buy.properties.execution.properties.targeting
      .properties;
  for (const field of Object.keys(targetingRollups)) {
    assert.equal(properties[field].type, "boolean");
    assert.match(properties[field].description, /When true/);
    assert.match(properties[field].description, /Product\.overlay_support/);
  }
});

test("3.2 targeting discovery is release-gated without a redundant feature flag", () => {
  const released31Root = path.join(
    __dirname,
    "..",
    "dist",
    "schemas",
    "3.1.10"
  );
  const releasedRequest = JSON.parse(
    fs.readFileSync(
      path.join(released31Root, "media-buy", "get-products-request.json"),
      "utf8"
    )
  );
  const releasedProduct = JSON.parse(
    fs.readFileSync(path.join(released31Root, "core", "product.json"), "utf8")
  );
  const latestRequest = JSON.parse(
    fs.readFileSync(
      path.join(SCHEMA_ROOT, "media-buy", "get-products-request.json"),
      "utf8"
    )
  );
  const latestProduct = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "core", "product.json"), "utf8")
  );

  for (const field of ["targeting_overlay", "required_overlay_support"]) {
    assert.equal(releasedRequest.properties[field], undefined);
    assert.ok(latestRequest.properties[field]);
  }
  for (const field of ["overlay_support", "targeting_resolution"]) {
    assert.equal(releasedProduct.properties[field], undefined);
    assert.ok(latestProduct.properties[field]);
  }

  const capabilities = JSON.parse(
    fs.readFileSync(
      path.join(
        SCHEMA_ROOT,
        "protocol",
        "get-adcp-capabilities-response.json"
      ),
      "utf8"
    )
  );
  assert.equal(
    capabilities.properties.media_buy.properties.targeting_aware_discovery,
    undefined,
    "release negotiation, not a duplicate coarse flag, gates the 3.2 contract"
  );

  const migration = fs.readFileSync(
    path.join(
      __dirname,
      "..",
      "docs",
      "reference",
      "migration",
      "targeting-aware-discovery.mdx"
    ),
    "utf8"
  );
  assert.match(migration, /There is no separate\s+`targeting_aware_discovery`/);
  assert.match(migration, /legacy implementation may accept and ignore/);
  assert.match(migration, /3\.2 seller receiving a 3\.1 pin/);
});

test("product filters are valid in brief, wholesale, and refine modes", async () => {
  const validate = await compile(
    "/schemas/media-buy/get-products-request.json"
  );
  const filters = { channels: ["olv"], delivery_type: "non_guaranteed" };
  const requests = [
    { buying_mode: "brief", brief: "Premium video", filters },
    { buying_mode: "wholesale", filters },
    {
      buying_mode: "refine",
      refine: [{ scope: "product", product_id: "prod_configured_123" }],
      filters,
    },
  ];

  for (const request of requests) {
    assert.equal(validate(request), true, errors(validate));
  }
});

test("wholesale cache scope includes targeting-aware discovery inputs everywhere", () => {
  const requestSchema = fs.readFileSync(
    path.join(SCHEMA_ROOT, "media-buy", "get-products-request.json"),
    "utf8"
  );
  const responseSchema = fs.readFileSync(
    path.join(SCHEMA_ROOT, "media-buy", "get-products-response.json"),
    "utf8"
  );
  const taskReference = fs.readFileSync(
    path.join(
      __dirname,
      "..",
      "docs",
      "media-buy",
      "task-reference",
      "get_products.mdx"
    ),
    "utf8"
  );

  for (const surface of [requestSchema, responseSchema, taskReference]) {
    assert.match(
      surface,
      /buying_mode, filters, targeting_overlay, media_buy_frequency_cap, required_overlay_support, required_media_buy_support, deprecated property_list, catalog/,
      "wholesale version cache keys must distinguish package and aggregate frequency-cap criteria"
    );
  }
});

test("targeting-aware storyboard grades filters and configured targeting end to end", () => {
  const scenario = (filename) =>
    YAML.parse(
      fs.readFileSync(
        path.join(
          __dirname,
          "..",
          "static",
          "compliance",
          "source",
          "protocols",
          "media-buy",
          "scenarios",
          filename
        ),
        "utf8"
      )
    );
  const storyboard = scenario("targeting_aware_discovery.yaml");
  const filterStoryboard = scenario("product_filter_behavior.yaml");
  const steps = storyboard.phases.flatMap((phase) => phase.steps);
  const filterSteps = filterStoryboard.phases.flatMap((phase) => phase.steps);
  const step = (id) => steps.find((candidate) => candidate.id === id);
  const filterStep = (id) =>
    filterSteps.find((candidate) => candidate.id === id);
  const hasCheck = (id, check, path, value) =>
    step(id).validations.some(
      (validation) =>
        validation.check === check &&
        validation.path === path &&
        (value === undefined || validation.value === value)
    );
  const hasFilterCheck = (id, check, path, value) =>
    filterStep(id).validations.some(
      (validation) =>
        validation.check === check &&
        validation.path === path &&
        (value === undefined || validation.value === value)
    );

  assert.equal(storyboard.introduced_in, "3.2");
  assert.deepEqual(
    storyboard.phases.find((phase) => phase.id === "release_downshift")
      .requires_capability,
    { path: "adcp.supported_versions", contains: "3.1" }
  );
  assert.equal(
    hasCheck(
      "get_products_at_3_1",
      "field_absent",
      "products[0].overlay_support"
    ),
    true,
    "a 3.1-pinned response must omit the 3.2 product capability shape"
  );
  assert.equal(
    hasCheck(
      "accept_same_country_coverage_and_targeting",
      "field_present",
      "products[0]"
    ),
    true,
    "coverage and delivery targeting for the same country remain accepted"
  );
  assert.equal(
    hasCheck("accept_distinct_coverage_and_targeting", "field_present", "products[0]"),
    true,
    "Canadian coverage and US delivery are independent predicates"
  );
  assert.equal(step("accept_distinct_coverage_and_targeting").expect_error, undefined);

  assert.equal(filterStoryboard.fixtures.products.length, 2);
  assert.deepEqual(
    filterStoryboard.fixtures.products
      .slice(1)
      .map((product) => product.product_id),
    ["filter_behavior_negative_channel"]
  );
  assert.ok(filterStoryboard.fixtures.products.every(product => product.delivery_type === "non_guaranteed"),
    "delivery filtering must not require a guaranteed fixture on an auction-only seller");
  for (const mode of ["brief", "wholesale"]) {
    const id = `get_filtered_${mode}_guaranteed_products`;
    assert.equal(filterStep(id).sample_request.filters.delivery_type, "guaranteed");
    assert.equal(hasFilterCheck(id, "all_fields_in_context_array", "products[*].delivery_type"), true,
      "the delivery negative probe checks every returned product while allowing valid empty results");
  }

  for (const mode of ["brief", "wholesale"]) {
    const id = `get_filtered_${mode}_products`;
    assert.equal(
      hasFilterCheck(id, "field_excludes", "products[*].product_id", "filter_behavior_negative_channel"),
      true,
      `${mode} mode must grade exclusion of the specific negative-control product`
    );
    assert.equal(
      hasFilterCheck(id, "field_absent", "products[1]"),
      false,
      `${mode} mode must permit additional matching products`
    );
  }
  assert.equal(
    hasFilterCheck("filter_refined_product_out", "field_absent", "products[0]"),
    true,
    "refine mode must grade its replacement filters"
  );

  const phase = (id) =>
    storyboard.phases.find((candidate) => candidate.id === id);
  const phaseOf = (stepId) =>
    storyboard.phases.find((candidate) =>
      candidate.steps.some((entry) => entry.id === stepId)
    );

  // Only country targeting is required of every seller. The core exact
  // discovery request carries nothing else, so an unsupported optional
  // dimension can never empty it and cascade into the lifecycle.
  assert.deepEqual(
    step("get_exact_targeted_product").sample_request.targeting_overlay,
    { geo_countries: ["US"] },
    "core exact discovery must request only country targeting"
  );
  assert.deepEqual(
    step("get_exact_targeted_product").sample_request.required_overlay_support,
    { geo_countries: true },
    "core exact discovery must require only later country control"
  );
  assert.ok(
    step("get_exact_targeted_product").context_outputs.some(
      (output) =>
        output.key === "exact_overlay_support" &&
        output.path === "products[0].overlay_support"
    ),
    "the core product's overlay_support is the catalog evidence for undeclared dimensions"
  );
  assert.deepEqual(phase("exact_targeting_discovery").depends_on, []);
  assert.deepEqual(phase("exact_targeting_lifecycle").depends_on, [
    "exact_targeting_discovery",
  ]);
  for (const id of ["create_exact_package", "update_exact_package", "read_exact_package"]) {
    assert.equal(phaseOf(id).id, "exact_targeting_lifecycle", `${id} is core lifecycle`);
  }

  assert.deepEqual(
    storyboard.requires_capability,
    { path: "media_buy.execution.targeting.geo_countries", equals: true },
    "the storyboard applies to sellers that declare country targeting"
  );
  assert.ok(
    step("get_declared_targeting").context_outputs.some(
      (output) =>
        output.key === "declared_targeting" &&
        output.path === "media_buy.execution.targeting"
    ),
    "declarations are captured so the combined phase can require all of them"
  );

  // Dimensions with a seller-wide declaration run only when it is declared
  // and the core product lists the dimension.
  for (const [phaseId, gate] of [
    ["brief_demographic_confirmation", { path: "media_buy.execution.targeting.demographics.supported", equals: true }],
    ["modified_targeting_discovery", { path: "media_buy.execution.targeting.demographics.supported", equals: true }],
    ["placement_targeting", { path: "media_buy.execution.targeting.placement_selection", equals: true }],
    ["inherent_fixed_placement_lifecycle", { path: "media_buy.execution.targeting.placement_selection", equals: true }],
    ["property_list_targeting", { path: "media_buy.execution.targeting.property_list", equals: true }],
    ["collection_list_targeting", { path: "media_buy.execution.targeting.collection_list", equals: true }],
    ["geo_metro_support", { path: "media_buy.execution.targeting.geo_metros.nielsen_dma", equals: true }],
    ["geo_proximity_targeting", { path: "media_buy.execution.targeting.geo_proximity.radius", equals: true }],
    ["keyword_support", { path: "media_buy.execution.targeting.keyword_targets.supported_match_types", contains: "exact" }],
    ["combined_targeting", { path: "media_buy.execution.targeting.demographics.supported", equals: true }],
  ]) {
    assert.deepEqual(phase(phaseId).requires_capability, gate, `${phaseId} gate`);
  }
  // Every optional phase also needs the core product to list its dimension.
  for (const [phaseId, skipIf] of [
    ["country_cardinality", "!context.exact_overlay_support.geo_countries.max_values_per_package"],
    ["country_exclusion_cardinality", "!context.exact_overlay_support.geo_countries_exclude.max_values_per_package"],
    ["platform_exclusion_targeting", "!context.exact_overlay_support.device_platform_exclude"],
    ["browser_targeting", "!context.exact_overlay_support.browser || context.exact_overlay_support.browser.families.0 != 'chrome'"],
    ["browser_exclusion_targeting", "!context.exact_overlay_support.browser_exclude || context.exact_overlay_support.browser_exclude.families.0 != 'chrome'"],
    ["brief_demographic_confirmation", "!context.exact_overlay_support.demographics"],
    ["modified_targeting_discovery", "!context.exact_overlay_support.demographics"],
    ["placement_targeting", "!context.exact_overlay_support.placement_selection"],
    ["inherent_fixed_placement_lifecycle", "!context.exact_overlay_support.placement_selection"],
    ["property_list_targeting", "!context.exact_overlay_support.property_list"],
    ["collection_list_targeting", "!context.exact_overlay_support.collection_list"],
    ["geo_metro_support", "!context.exact_overlay_support.geo_metros || context.exact_overlay_support.geo_metros.systems.0 != 'nielsen_dma'"],
    ["geo_proximity_targeting", "!context.exact_overlay_support.geo_proximity.radius"],
    ["keyword_support", "context.exact_overlay_support.keyword_targets != true"],
  ]) {
    assert.equal(phase(phaseId).skip_if, skipIf, `${phaseId} catalog qualification`);
  }
  const combinedSkip = phase("combined_targeting").skip_if;
  for (const required of [
    "!context.declared_targeting.placement_selection",
    "!context.declared_targeting.property_list",
    "!context.declared_targeting.collection_list",
    "!context.exact_overlay_support.demographics",
    "!context.exact_overlay_support.device_platform",
    "context.exact_overlay_support.browser.families.1 != 'safari'",
    "context.exact_overlay_support.browser_exclude.families.3 != 'unknown'",
  ]) {
    assert.ok(combinedSkip.includes(required), `combined phase requires ${required}`);
  }
  // A disclosed limit is confirmed to be the seeded one before any overflow.
  for (const [phaseId, checkStep, path] of [
    ["country_cardinality", "get_country_limit", "products[0].overlay_support.geo_countries.max_values_per_package"],
    ["country_exclusion_cardinality", "get_country_exclusion_limit", "products[0].overlay_support.geo_countries_exclude.max_values_per_package"],
    ["geo_proximity_targeting", "get_proximity_supported_product", "products[0].overlay_support.geo_proximity.max_values_per_package"],
  ]) {
    assert.equal(phase(phaseId).steps[0].id, checkStep, `${phaseId} confirms its limit first`);
    assert.equal(step(checkStep).stateful, true, `${checkStep} must stop the overflow when the limit differs`);
    assert.equal(hasCheck(checkStep, "field_value", path, 1), true, `${checkStep} grades the seeded limit`);
  }
  // No optional phase can cascade into another or into the core.
  for (const later of storyboard.phases.slice(
    storyboard.phases.findIndex((candidate) => candidate.id === "exact_targeting_discovery")
  )) {
    assert.ok(Array.isArray(later.depends_on), `${later.id} declares its dependencies`);
    for (const dependency of later.depends_on) {
      assert.ok(
        ["exact_targeting_discovery", "exact_targeting_lifecycle"].includes(dependency),
        `${later.id} may depend only on the core`
      );
    }
  }
  assert.equal(phase("brief_targeting_confirmation").requires_capability, undefined);
  assert.equal(phaseOf("reject_incompatible_browser_platform").id, "combined_targeting");
  assert.equal(phaseOf("update_combined_overlay").id, "combined_targeting");
  for (const [id, path] of [
    ["create_browser_package", "packages[0].targeting_overlay.browser[0]"],
    ["read_browser_package", "media_buys[0].packages[0].targeting_overlay.browser[0]"],
    ["create_browser_excluded_package", "packages[0].targeting_overlay.browser_exclude[0]"],
    ["read_browser_excluded_package", "media_buys[0].packages[0].targeting_overlay.browser_exclude[0]"],
  ]) {
    assert.equal(hasCheck(id, "field_value", path, "chrome"), true, `${id} grades only the requested family`);
  }
  assert.equal(
    hasCheck(
      "get_brief_country_product",
      "field_value",
      "targeting_resolution.brief_targeting.geo_countries[0]",
      "US"
    ),
    true,
    "every seller must confirm a hard country requirement stated in a brief"
  );

  assert.deepEqual(
    step("get_platform_excluded_product").sample_request.targeting_overlay
      .device_platform_exclude,
    ["fire_os"]
  );
  // Browser phases ask only for the family the core product lists first.
  for (const [id, field] of [
    ["get_browser_targeted_product", "browser"],
    ["get_browser_excluded_product", "browser_exclude"],
  ]) {
    assert.deepEqual(step(id).sample_request.targeting_overlay[field], ["chrome"], id);
    assert.deepEqual(
      step(id).sample_request.required_overlay_support,
      { [field]: { families: ["chrome"] } },
      `${id} must require only the requested family`
    );
    assert.ok(
      !step(id).validations.some((validation) =>
        validation.path?.startsWith(`products[0].overlay_support.${field}`) &&
        validation.check === "field_value"
      ),
      `${id} must not grade the seeded family set`
    );
  }
  assert.deepEqual(
    step("get_combined_targeted_product").sample_request.targeting_overlay.browser,
    ["chrome", "safari", "unknown"],
    "combined discovery must exercise named, overlapping, and unclassifiable browser families"
  );
  assert.deepEqual(
    step("get_combined_targeted_product").sample_request.targeting_overlay
      .browser_exclude,
    ["safari"],
    "combined discovery must exercise exclusion-wins semantics"
  );
  assert.deepEqual(
    step("get_combined_targeted_product").sample_request.required_overlay_support
      .browser,
    { families: ["chrome", "firefox"] },
    "combined discovery must require later browser inclusion for the selected families"
  );
  assert.deepEqual(
    step("get_keyword_supported_product").sample_request.required_overlay_support
      .keyword_targets,
    { supported_match_types: ["exact"] },
    "an object requirement must be graded against unrestricted true support"
  );
  assert.equal(
    hasCheck(
      "get_placement_targeted_product",
      "field_value",
      "products[0].overlay_support.placement_selection.max_values_per_package",
      2
    ),
    true,
    "requirement true must match constrained object support without comparing numeric limits"
  );
  assert.deepEqual(
    step("get_proximity_supported_product").sample_request.required_overlay_support
      .geo_proximity,
    { radius: true },
    "discovery must require the proximity method without expressing a seller limit"
  );
  assert.equal(
    hasCheck(
      "get_proximity_supported_product",
      "field_value",
      "products[0].overlay_support.geo_proximity.max_values_per_package",
      1
    ),
    true,
    "proximity support must disclose the seeded per-package limit"
  );
  assert.equal(
    hasCheck(
      "get_keyword_supported_product",
      "field_value",
      "products[0].overlay_support.keyword_targets",
      true
    ),
    true,
    "support true must satisfy an object requirement"
  );
  assert.deepEqual(
    storyboard.fixtures.products[0].browser_inventory,
    {
      forecastable_families: ["chrome", "firefox", "unknown"],
      unavailable_families: ["safari"],
      platform_compatibility: { safari: ["ios", "macos"] },
    },
    "browser discovery outcomes must be grounded in deterministic seeded inventory"
  );

  assert.deepEqual(
    step("get_combined_modified_product").sample_request.targeting_overlay.browser,
    ["chrome", "safari"]
  );
  assert.equal(
    hasCheck(
      "get_combined_modified_product",
      "field_value",
      "products[0].targeting_resolution.modifications[1].operation",
      "remove_values"
    ),
    true,
    "browser alternatives must use sparse set removal"
  );
  assert.equal(
    hasCheck(
      "get_combined_modified_product",
      "field_value",
      "products[0].targeting_resolution.modifications[1].path",
      "/browser"
    ),
    true,
    "the browser modification path must be graded"
  );
  assert.equal(
    hasCheck(
      "create_from_combined_modified_product",
      "field_absent",
      "packages[0].targeting_overlay.browser[1]"
    ),
    true,
    "booked readback must prove the removed browser was not restored"
  );
  assert.equal(
    step("get_modified_age_product").sample_request.targeting_overlay.browser,
    undefined,
    "the demographic alternative must not depend on browser support"
  );
  assert.equal(
    hasCheck(
      "get_combined_modified_product",
      "field_value",
      "products[0].targeting_resolution.modifications[0].path",
      "/demographics/age"
    ),
    true,
    "the combined alternative must grade the modification order"
  );

  const briefConfirmation = step("get_brief_targeted_product").validations.find(
    (validation) =>
      validation.check === "field_present" &&
      validation.path === "targeting_resolution.brief_targeting"
  );
  assert.ok(briefConfirmation);
  assert.equal(briefConfirmation.severity, undefined);
  assert.equal(briefConfirmation.permanent_advisory, undefined);

  assert.equal(
    hasCheck(
      "discover_fixed_placement_set",
      "field_absent",
      "products[0].overlay_support.placement_selection"
    ),
    true,
    "fixed placement equality must not require selectable placement support"
  );
  assert.equal(
    hasCheck(
      "create_fixed_placement_set",
      "field_contains",
      "packages[0].targeting_overlay.placement_selection.placement_refs[*]"
    ),
    true,
    "the fixed placement rule must be graded at create without assuming set order"
  );
  assert.equal(
    step("create_fixed_placement_set").validations.filter(
      (validation) =>
        validation.check === "field_contains" &&
        validation.path ===
          "packages[0].targeting_overlay.placement_selection.placement_refs[*]"
    ).length,
    2,
    "both members of the complete fixed placement set must be graded"
  );
  assert.equal(
    hasCheck(
      "create_fixed_placement_set",
      "field_absent",
      "packages[0].targeting_overlay.placement_selection.placement_refs[2]"
    ),
    true,
    "create must grade the fixed set's cardinality"
  );
  assert.equal(
    hasCheck("exclude_partial_fixed_placement_set", "field_value", "products"),
    true,
    "discovery must exclude a partial fixed placement match"
  );
  for (const id of [
    "reject_partial_fixed_placement_create",
    "reject_partial_fixed_placement_update",
  ]) {
    assert.equal(
      hasCheck(id, "error_code", undefined, "UNSUPPORTED_FEATURE"),
      true,
      `${id} must reject partial selection`
    );
  }
  assert.equal(
    hasCheck(
      "read_fixed_placement_after_rejected_update",
      "field_equals_context",
      "media_buys[0].packages[0].package_id"
    ),
    true,
    "rejected fixed-placement update must be followed by grounded readback"
  );
  assert.equal(
    hasCheck(
      "read_fixed_placement_after_rejected_update",
      "field_absent",
      "media_buys[0].packages[0].targeting_overlay.placement_selection.placement_refs[2]"
    ),
    true,
    "atomicity readback must grade exact fixed-set cardinality"
  );
  assert.equal(
    hasCheck("update_fixed_placement_set", "field_contains", "affected_packages[*]"),
    true,
    "the fixed placement rule must be graded at update"
  );
  assert.equal(
    hasCheck(
      "update_fixed_placement_set",
      "field_absent",
      "affected_packages[0].targeting_overlay.placement_selection.placement_refs[2]"
    ),
    true,
    "update must grade the fixed set's cardinality"
  );
  assert.equal(
    hasCheck("create_expired_configured_product", "error_code", undefined, "PRODUCT_EXPIRED"),
    true,
    "recognized expired configured IDs must be graded as PRODUCT_EXPIRED"
  );
  for (const [id, path] of [
    ["create_platform_excluded_package", "packages[0].targeting_overlay.device_platform_exclude[0]"],
    [
      "read_platform_excluded_package",
      "media_buys[0].packages[0].targeting_overlay.device_platform_exclude[0]",
    ],
  ]) {
    assert.equal(
      hasCheck(id, "field_value", path, "fire_os"),
      true,
      `${id} must grade persistence of the concrete platform exclusion`
    );
  }
  assert.deepEqual(
    step("reject_country_exclusion_cardinality_on_create").sample_request
      .packages[0].targeting_overlay,
    { geo_countries: ["US"], geo_countries_exclude: ["CA", "MX"] },
    "create must exercise the advertised one-value country exclusion limit and nothing else"
  );
  assert.equal(
    hasCheck(
      "reject_country_exclusion_cardinality_on_create",
      "field_value",
      "errors[0].field",
      "packages[0].targeting_overlay.geo_countries_exclude"
    ),
    true,
    "create-time cardinality errors must identify the overflowing exclusion field"
  );
  for (const [id, path, value] of [
    ["create_combined_package", "packages[0].targeting_overlay.browser[*]", "chrome"],
    ["create_combined_package", "packages[0].targeting_overlay.browser[*]", "safari"],
    ["create_combined_package", "packages[0].targeting_overlay.browser[*]", "unknown"],
    ["create_combined_package", "packages[0].targeting_overlay.browser_exclude[*]", "safari"],
    ["read_combined_package", "media_buys[0].packages[0].targeting_overlay.browser[*]", "chrome"],
    ["read_combined_package", "media_buys[0].packages[0].targeting_overlay.browser[*]", "firefox"],
    ["read_combined_package", "media_buys[0].packages[0].targeting_overlay.browser_exclude[*]", "unknown"],
  ]) {
    assert.equal(
      hasCheck(id, "field_contains", path, value),
      true,
      `${id} must grade browser value ${value}`
    );
  }
  for (const [id, path] of [
    ["create_combined_package", "packages[0].targeting_overlay.browser[3]"],
    ["create_combined_package", "packages[0].targeting_overlay.browser_exclude[1]"],
    ["update_combined_overlay", "affected_packages[0].targeting_overlay.browser[2]"],
    ["update_combined_overlay", "affected_packages[0].targeting_overlay.browser_exclude[1]"],
    ["read_combined_package", "media_buys[0].packages[0].targeting_overlay.browser[2]"],
    ["read_combined_package", "media_buys[0].packages[0].targeting_overlay.browser_exclude[1]"],
  ]) {
    assert.equal(
      hasCheck(id, "field_absent", path),
      true,
      `${id} must grade browser set cardinality at ${path}`
    );
  }
  assert.deepEqual(
    step("update_combined_overlay").sample_request.packages[0].targeting_overlay.browser,
    ["chrome", "firefox"],
    "update must exercise later package-level browser selection"
  );
  assert.deepEqual(
    step("update_combined_overlay").sample_request.packages[0].targeting_overlay
      .browser_exclude,
    ["unknown"],
    "update must exercise later package-level browser exclusion"
  );
  assert.deepEqual(
    step("reject_country_cardinality_overflow").sample_request.packages[0]
      .targeting_overlay,
    { geo_countries: ["US", "CA"] },
    "the negative path must exceed the advertised one-country package limit and nothing else"
  );
  assert.equal(
    hasCheck(
      "reject_country_cardinality_overflow",
      "error_code",
      undefined,
      "UNSUPPORTED_FEATURE"
    ),
    true,
    "a package that exceeds a disclosed country limit must be rejected"
  );
  assert.equal(
    hasCheck(
      "reject_country_cardinality_overflow",
      "field_value",
      "errors[0].field",
      "packages[0].targeting_overlay.geo_countries"
    ),
    true,
    "the cardinality error must identify the overflowing targeting field"
  );
  for (const id of ["read_after_rejected_country_overflow", "read_exact_package"]) {
    for (const [check, path, value] of [
      [
        "field_value",
        "media_buys[0].packages[0].targeting_overlay.geo_countries[0]",
        "US",
      ],
      [
        "field_absent",
        "media_buys[0].packages[0].targeting_overlay.geo_countries[1]",
        undefined,
      ],
    ]) {
      assert.equal(
        hasCheck(id, check, path, value),
        true,
        `${id} readback must grade the committed single country at ${path}`
      );
    }
  }
  assert.equal(
    step("update_to_single_proximity").sample_request.packages[0]
      .targeting_overlay.geo_proximity.length,
    1,
    "the positive path must exercise one supported proximity entry"
  );
  assert.equal(
    hasCheck(
      "update_to_single_proximity",
      "field_absent",
      "affected_packages[0].targeting_overlay.geo_proximity[1]"
    ),
    true,
    "the accepted update must grade one-entry proximity cardinality"
  );
  assert.equal(
    step("reject_proximity_cardinality_overflow").sample_request.packages[0]
      .targeting_overlay.geo_proximity.length,
    2,
    "the negative path must exceed the advertised one-entry proximity limit"
  );
  assert.equal(
    hasCheck(
      "reject_proximity_cardinality_overflow",
      "field_value",
      "errors[0].field",
      "packages[0].targeting_overlay.geo_proximity"
    ),
    true,
    "proximity cardinality errors must identify the overflowing field"
  );
  for (const [check, path, value] of [
    [
      "field_value",
      "media_buys[0].packages[0].targeting_overlay.geo_proximity[0].radius.value",
      5,
    ],
    [
      "field_absent",
      "media_buys[0].packages[0].targeting_overlay.geo_proximity[1]",
      undefined,
    ],
  ]) {
    assert.equal(
      hasCheck("read_proximity_package", check, path, value),
      true,
      `readback must prove the rejected proximity update was atomic at ${path}`
    );
  }
  assert.equal(
    hasCheck(
      "reject_incompatible_browser_platform",
      "error_code",
      undefined,
      "UNSUPPORTED_FEATURE"
    ),
    true,
    "an unenforceable browser and device intersection must be rejected"
  );
  assert.deepEqual(
    step("reject_incompatible_browser_platform").sample_request.packages[0]
      .targeting_overlay,
    {
      geo_countries: ["US"],
      device_platform: ["android"],
      device_platform_exclude: ["fire_os"],
      browser: ["safari"],
      browser_exclude: ["unknown"],
      property_list: {
        agent_url: "https://governance.pinnacle-agency.example",
        list_id: "acme_outdoor_allowlist_v1",
      },
      collection_list: {
        agent_url: "https://governance.pinnacle-agency.example",
        list_id: "acme_outdoor_collections_v1",
      },
      placement_selection: {
        mode: "selected",
        placement_refs: [
          {
            publisher_domain: "pinnacle-media.example",
            placement_id: "short_video",
          },
        ],
      },
    },
    "the negative vector must be otherwise-complete replacement targeting"
  );

  for (const [path, contextKey] of [
    ["media_buys[0].media_buy_id", "placement_media_buy_id"],
    ["media_buys[0].packages[0].package_id", "placement_package_id"],
  ]) {
    assert.ok(
      step("read_updated_placement").validations.some(
        (validation) =>
          validation.check === "field_equals_context" &&
          validation.path === path &&
          validation.context_key === contextKey
      ),
      `${path} must be grounded in the identity captured during create`
    );
  }

  for (const [dimension, discovery, readback] of [
    ["property_list", "get_property_list_product", "read_property_list_package"],
    ["collection_list", "get_collection_list_product", "read_collection_list_package"],
  ]) {
    assert.ok(
      step(discovery).sample_request.targeting_overlay[dimension],
      `${dimension} must participate in discovery-time targeting`
    );
    assert.ok(
      step(readback).validations.some((validation) =>
        validation.path?.includes(`targeting_overlay.${dimension}.list_id`)
      ),
      `${dimension} must be graded on persisted readback`
    );
  }
});

test("3.2 compliance requires release-precision negotiation", () => {
  const versionStoryboard = YAML.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        "..",
        "static",
        "compliance",
        "source",
        "universal",
        "version-negotiation.yaml"
      ),
      "utf8"
    )
  );
  const capabilityStep = versionStoryboard.phases[0].steps[0];
  for (const [check, path] of [
    ["field_present", "adcp.supported_versions"],
    ["envelope_field_present", "adcp_version"],
    ["envelope_field_pattern", "adcp_version"],
  ]) {
    const validation = capabilityStep.validations.find(
      (candidate) => candidate.check === check && candidate.path === path
    );
    assert.ok(validation, `${check} ${path} must be graded`);
    assert.equal(validation.severity, undefined);
    assert.equal(validation.permanent_advisory, undefined);
  }

  const errorStoryboard = YAML.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        "..",
        "static",
        "compliance",
        "source",
        "universal",
        "error-compliance.yaml"
      ),
      "utf8"
    )
  );
  const unsupportedRelease = errorStoryboard.phases
    .flatMap((phase) => phase.steps)
    .find((step) => step.id === "unsupported_release_version");
  assert.ok(unsupportedRelease);
  assert.equal(unsupportedRelease.severity, undefined);
  assert.equal(unsupportedRelease.expect_error, true);
});

test("buyer teaching surfaces explain structured-first targeting", () => {
  const skill = fs.readFileSync(
    path.join(__dirname, "..", "skills", "adcp-media-buy", "SKILL.md"),
    "utf8"
  );
  const addieKnowledge = fs.readFileSync(
    path.join(__dirname, "..", "server", "src", "addie", "rules", "knowledge.md"),
    "utf8"
  );
  const certificationTools = fs.readFileSync(
    path.join(
      __dirname,
      "..",
      "server",
      "src",
      "addie",
      "mcp",
      "certification-tools.ts"
    ),
    "utf8"
  );
  const buyerSupplement = fs.readFileSync(
    path.join(
      __dirname,
      "..",
      "docs",
      "learning",
      "supplements",
      "buyer-briefs-and-get-products.mdx"
    ),
    "utf8"
  );

  for (const teaching of [skill, addieKnowledge, buyerSupplement]) {
    assert.match(teaching, /targeting_overlay/);
    assert.match(teaching, /required_overlay_support/);
    assert.match(teaching, /targeting_resolution\.brief_targeting/);
    assert.match(teaching, /hard[^\n]*brief|hard[^\n]*prose/i);
  }
  for (const teaching of [skill, addieKnowledge, buyerSupplement]) {
    assert.match(
      teaching,
      /brief[^\n]*wholesale[^\n]*refine/,
      "buyer teaching must not imply that filters are wholesale-only"
    );
  }
  assert.match(skill, /fewer tokens/);
  assert.match(addieKnowledge, /No targeting-resolution echo confirms only/);
  const { sdkVersion, wireVersion } = currentCheckpoint();
  assert.match(
    certificationTools,
    new RegExp(
      `current .*${escapeRegExp(wireVersion)}.* wire pin with @adcp/sdk@${escapeRegExp(sdkVersion)}`
    )
  );
  assert.match(certificationTools, /3\.2 targeting-aware objectives live/);
  assert.doesNotMatch(certificationTools, /issues\/6199/);
  assert.match(
    certificationTools,
    /learning\/supplements\/buyer-briefs-and-get-products/
  );
});

test("purchased placement selection requires publisher-scoped non-empty refs", async () => {
  const validate = await compile("/schemas/core/placement-selection.json");

  assert.equal(
    validate({
      mode: "selected",
      placement_refs: [
        {
          publisher_domain: "pinnacle-media.example",
          placement_id: "short_video",
        },
      ],
    }),
    true,
    errors(validate)
  );

  assert.equal(
    validate({
      mode: "selected",
      placement_refs: [{ placement_id: "short_video" }],
    }),
    false
  );

  assert.equal(validate({ mode: "selected", placement_refs: [] }), false);
  assert.equal(validate({ mode: "default" }), true, errors(validate));
  assert.equal(validate({ mode: "default", placement_refs: [] }), false);
});

test("targeting modifications are sparse and use semantic set operations", async () => {
  const validate = await compile("/schemas/core/product-targeting-resolution.json");

  assert.equal(
    validate({
      modifications: [
        {
          operation: "replace",
          path: "/demographics/age",
          applied: { min: 25, max: 34, include_unknown: false },
          reason: "Product executes seller-defined age intervals.",
        },
        {
          operation: "remove_values",
          path: "/geo_postal_areas",
          selector: { country: "US", system: "zip" },
          values: ["10007", "10013"],
          reason: "No forecastable inventory for the requested flight.",
        },
        {
          operation: "remove_values",
          path: "/device_platform_exclude",
          values: ["fire_os"],
          reason: "The configured offer cannot preserve this exclusion.",
        },
        {
          operation: "remove_values",
          path: "/browser",
          values: ["safari"],
          reason: "No forecastable Safari inventory is available for the discovery scope.",
        },
        {
          operation: "remove_values",
          path: "/browser_exclude",
          values: ["unknown"],
          reason: "The configured offer cannot preserve this exclusion.",
        },
      ],
    }),
    true,
    errors(validate)
  );

  assert.equal(
    validate({
      modifications: [
        {
          operation: "replace",
          path: "demographics.age",
          applied: {},
          reason: "Not a JSON pointer.",
        },
      ],
    }),
    false
  );

  assert.equal(
    validate({
      modifications: [
        {
          operation: "add_values",
          path: "/geo_countries",
          values: ["CA"],
          reason: "Broadening must use a complete replace proposal.",
        },
      ],
    }),
    false
  );

  assert.equal(validate({ brief_targeting: { geo_countries: ["US"] } }), false);
  assert.equal(validate({}), false, "an empty targeting resolution must fail");
});

test("brief-derived targeting is confirmed once at response level", async () => {
  const validate = await compile(
    "/schemas/media-buy/get-products-targeting-resolution.json"
  );
  assert.equal(
    validate({
      brief_targeting: {
        geo_countries: ["US"],
        demographics: {
          age: { min: 18, max: 44, include_unknown: false },
        },
      },
    }),
    true,
    errors(validate)
  );
  assert.equal(validate({}), false);
});

test("required overlay requirements exclude seller limit fields", async () => {
  const [validate, validateSupport] = await Promise.all([
    compile("/schemas/core/targeting-overlay-requirements.json"),
    compile("/schemas/core/targeting-overlay-support.json"),
  ]);

  assert.equal(
    validate({ geo_metros: { systems: ["nielsen_dma"] } }),
    true,
    errors(validate)
  );
  assert.equal(
    validate({
      geo_metros: {
        systems: ["nielsen_dma"],
        max_values_per_package: 20,
      },
    }),
    false,
    "seller maxima are response-only"
  );
  // The requirements container is open (a correction under DR-0036). An unknown
  // hard requirement still isn't ignored: matching fails closed on it. The
  // functional case is in server/tests/unit/training-agent.test.ts.
  assert.equal(
    validate({ future_unknown_dimension: true }),
    true,
    errors(validate)
  );
  assert.match(
    JSON.parse(
      fs.readFileSync(path.join(SCHEMA_ROOT, "core", "targeting-overlay-requirements.json"), "utf8")
    ).description,
    /Missing or unknown required fields do not match\./,
    "unknown hard requirements must not be ignored"
  );
  for (const zeroCapability of [
    { geo_postal_areas: {} },
    { geo_postal_areas: { us_zip: false } },
    {
      geo_proximity: {
        radius: false,
        travel_time: false,
        geometry: false,
      },
    },
  ]) {
    assert.equal(
      validate(zeroCapability),
      false,
      `requirements reject zero-capability object ${JSON.stringify(zeroCapability)}`
    );
    assert.equal(
      validateSupport(zeroCapability),
      false,
      `support rejects zero-capability object ${JSON.stringify(zeroCapability)}`
    );
  }
  assert.equal(
    validateSupport({ geo_proximity: { ext: { vendor: "hint" } } }),
    false,
    "extension-only support cannot satisfy a capability requirement"
  );
  assert.equal(
    validateSupport({ geo_proximity: { radius: true } }),
    true,
    errors(validateSupport)
  );

  for (const legacyCountrySupport of [
    { geo_countries: true },
    { geo_countries_exclude: true },
  ]) {
    assert.equal(
      validateSupport(legacyCountrySupport),
      true,
      errors(validateSupport)
    );
  }

  for (const constrainedSupport of [
    { geo_countries: { max_values_per_package: 1 } },
    { geo_countries_exclude: { max_values_per_package: 2 } },
    { geo_proximity: { radius: true, max_values_per_package: 3 } },
  ]) {
    assert.equal(
      validateSupport(constrainedSupport),
      true,
      errors(validateSupport)
    );
    assert.equal(
      validate(constrainedSupport),
      false,
      "seller cardinality limits are response-only"
    );
  }

  for (const invalidConstrainedSupport of [
    { geo_countries: {} },
    { geo_countries: { ext: { vendor: "hint" } } },
    { geo_countries: { max_values_per_package: 0 } },
    { geo_proximity: { radius: true, max_values_per_package: 0 } },
    { geo_proximity: { max_values_per_package: 1 } },
  ]) {
    assert.equal(
      validateSupport(invalidConstrainedSupport),
      false,
      `support rejects invalid cardinality declaration ${JSON.stringify(
        invalidConstrainedSupport
      )}`
    );
  }

  // Open by default (DR-0036): an unknown key beside a valid seller maximum validates.
  assert.equal(
    validateSupport({ geo_countries: { max_values_per_package: 1, unknown: true } }),
    true,
    errors(validateSupport)
  );

  const requirements = JSON.parse(
    fs.readFileSync(
      path.join(SCHEMA_ROOT, "core", "targeting-overlay-requirements.json"),
      "utf8"
    )
  );
  const support = JSON.parse(
    fs.readFileSync(
      path.join(SCHEMA_ROOT, "core", "targeting-overlay-support.json"),
      "utf8"
    )
  );
  for (const description of [requirements.description, support.description]) {
    assert.match(description, /requirement value of true|requirement true/i);
    assert.match(description, /support true|matches true/i);
    assert.match(description, /numeric seller limits|numeric limits/i);
  }
});

test("boolean demographics is the deprecated 3.2 shorthand for { age: true }", async () => {
  for (const name of ["targeting-overlay-support", "targeting-overlay-requirements"]) {
    const uri = `/schemas/core/${name}.json`;
    const validate = await compile(uri);
    for (const demographics of [true, { age: true }, { gender: true }, { age: true, gender: true }]) {
      assert.equal(
        validate({ demographics }),
        true,
        `${name} accepts demographics ${JSON.stringify(demographics)}: ${errors(validate)}`
      );
    }
    assert.equal(validate({ demographics: false }), false, `${name} rejects demographics false`);

    const source = JSON.parse(
      fs.readFileSync(path.join(SCHEMA_ROOT, "core", `${name}.json`), "utf8")
    );
    for (const schema of [source, readBuiltSchema(uri)]) {
      const [booleanBranch, objectBranch] = schema.properties.demographics.anyOf;
      assert.equal(booleanBranch.deprecated, true, `${name} marks the boolean branch deprecated`);
      assert.equal(booleanBranch["x-deprecated-in"], "3.3.0");
      assert.equal(booleanBranch["x-removed-in"], "4.0.0");
      assert.match(booleanBranch.description, /^Deprecated in 3\.3\./);
      assert.match(booleanBranch.description, /The 3\.2 shorthand for \{ age: true \}\./);
      assert.match(booleanBranch.description, /Senders MUST send the object; receivers MUST accept true\./);
      assert.equal(objectBranch.type, "object");
      assert.equal(objectBranch.deprecated, undefined, `${name} keeps the object branch current`);
    }
  }
});

test("product identity and forecast semantics distinguish wholesale from custom offers", () => {
  const product = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "core", "product.json"), "utf8")
  );
  assert.match(product.properties.product_id.description, /non-custom wholesale/i);
  assert.match(product.properties.product_id.description, /cache_scope/);
  assert.match(product.properties.product_id.description, /is_custom: true/);
  assert.match(product.properties.forecast.description, /discovery\/default scope/);
  assert.match(product.properties.forecast.description, /concrete targeting_overlay/);
  assert.match(product.properties.pricing_options.description, /Fixed prices/);
  assert.match(product.properties.pricing_options.description, /price_guidance/);
  assert.match(product.properties.pricing_options.description, /uniform-price promise/);
  assert.match(product.properties.product_id.description, /new pricing_option_id/);
  assert.match(product.properties.expires_at.description, /PRODUCT_NOT_FOUND/);
});

test("canonical products carry targeting resolution and reporting offerings without is_custom", async () => {
  const [validateCanonical, validateReporting] = await Promise.all([
    compile("/schemas/core/canonical-product.json"),
    compile("/schemas/core/canonical-reporting-capabilities.json"),
  ]);
  const configured = {
    product_id: "prod_configured_age_456",
    name: "Configured video",
    expires_at: "2026-08-05T12:00:00Z",
    targeting_resolution: {
      modifications: [
        {
          operation: "replace",
          path: "/demographics/age",
          applied: { min: 25, max: 34, include_unknown: false },
          reason: "Product executes seller-defined age intervals.",
        },
      ],
    },
  };
  assert.equal(validateCanonical(configured), true, errors(validateCanonical));
  const withoutExpiry = { ...configured };
  delete withoutExpiry.expires_at;
  assert.equal(
    validateCanonical(withoutExpiry),
    false,
    "canonical targeting_resolution requires expires_at"
  );
  assert.equal(
    validateCanonical({ ...configured, is_custom: true }),
    false,
    "canonical products carry no is_custom; expires_at marks request-specific offers"
  );
  assert.equal(
    validateCanonical({
      product_id: "prod_exact_configured",
      name: "Exact configured",
      expires_at: "2026-08-05T12:00:00Z",
    }),
    true,
    errors(validateCanonical)
  );

  const canonical = JSON.parse(
    fs.readFileSync(
      path.join(SCHEMA_ROOT, "core", "canonical-product.json"),
      "utf8"
    )
  );
  const legacy = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "core", "product.json"), "utf8")
  );
  assert.equal(
    canonical.properties.targeting_resolution.$ref,
    legacy.properties.targeting_resolution.$ref
  );
  assert.equal(canonical.properties.is_custom, undefined);

  const reporting = {
    available_reporting_frequencies: ["daily"],
    expected_delay_minutes: 60,
    timezone: "UTC",
    supports_webhooks: false,
    available_metrics: ["impressions"],
    date_range_support: "date_range",
  };
  for (const offeringIds of [[], ["managed_bucket_daily"]]) {
    assert.equal(
      validateReporting({ ...reporting, reporting_delivery_offering_ids: offeringIds }),
      true,
      errors(validateReporting)
    );
  }
  assert.equal(
    validateReporting({ ...reporting, reporting_delivery_offering_ids: ["a", "a"] }),
    false
  );
  const legacyReporting = JSON.parse(
    fs.readFileSync(
      path.join(SCHEMA_ROOT, "core", "reporting-capabilities.json"),
      "utf8"
    )
  );
  const canonicalReporting = JSON.parse(
    fs.readFileSync(
      path.join(SCHEMA_ROOT, "core", "canonical-reporting-capabilities.json"),
      "utf8"
    )
  );
  assert.deepEqual(
    canonicalReporting.properties.reporting_delivery_offering_ids,
    legacyReporting.properties.reporting_delivery_offering_ids
  );

  const fields = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "media-buy", "product-fields.json"), "utf8")
  );
  assert.equal(fields.items.$ref, "/schemas/media-buy/product-field.json");
  const field = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, "media-buy", "product-field.json"), "utf8")
  );
  assert.ok(field.enum.includes("targeting_resolution"));
  assert.ok(!field.enum.includes("is_custom"));
});

test("named-place targeting supports known-now and declared-later discovery", async () => {
  const [validateRequest, validateRequirements, validateSupport] =
    await Promise.all([
      compile("/schemas/media-buy/get-products-request.json"),
      compile("/schemas/core/targeting-overlay-requirements.json"),
      compile("/schemas/core/targeting-overlay-support.json"),
    ]);

  const placeRequirement = {
    systems: {
      geonames: {
        countries: { NL: ["city", "municipality"] },
        system_versions: ["2026-05"],
      },
      "https://places.meridiangeo.example/catalog": {
        countries: { GB: ["city_region"] },
      },
    },
  };

  assert.equal(
    validateRequest({
      buying_mode: "brief",
      brief: "Local municipal campaign",
      targeting_overlay: {
        geo_places: [
          {
            country: "NL",
            system: "geonames",
            system_version: "2026-05",
            place_type: "city",
            values: ["2759794"],
          },
        ],
      },
      required_overlay_support: {
        geo_places_exclude: placeRequirement,
      },
    }),
    true,
    errors(validateRequest)
  );

  assert.equal(
    validateRequirements({ geo_places: placeRequirement }),
    true,
    errors(validateRequirements)
  );
  assert.equal(
    validateRequirements({ geo_places: true }),
    false,
    "future named-place support must bind an identifier system and country/type pairs"
  );
  assert.equal(
    validateRequirements({
      geo_places: {
        systems: { geonames: { countries: { Netherlands: ["city"] } } },
      },
    }),
    false,
    "country keys use collision-safe ISO alpha-2 identifiers"
  );

  const placeSupport = {
    systems: {
      geonames: {
        countries: { NL: ["city", "municipality"] },
        current_version: "2026-05",
        system_versions: ["2026-05", "2025-11"],
      },
      "https://places.meridiangeo.example/catalog": {
        countries: { GB: ["city_region"] },
        current_version: "2026-Q2",
        system_versions: ["2026-Q2"],
      },
    },
    max_values_per_package: 50,
    max_packages: 20,
  };
  assert.equal(
    validateSupport({
      geo_places: placeSupport,
      geo_places_exclude: placeSupport,
    }),
    true,
    errors(validateSupport)
  );
  assert.equal(
    validateSupport({
      geo_places: {
        systems: {
          geonames: {
            countries: { NL: ["city"] },
            system_versions: ["2026-05"],
          },
        },
      },
    }),
    false,
    "product support discloses the current catalog version used for omitted package versions"
  );
});

test("product and package targeting resolutions reject cross-lifecycle fields", async () => {
  const validateProduct = await compile(
    "/schemas/core/product-targeting-resolution.json"
  );
  const validatePackage = await compile(
    "/schemas/core/package-targeting-resolution.json"
  );
  const demographics = {
    requested: {
      age: { min: 18, max: 44, include_unknown: false },
    },
    applied: {
      age: { min: 18, max: 44, include_unknown: false },
    },
    equivalent: true,
    execution: { type: "continuous_bounds" },
  };

  assert.equal(validateProduct({ demographics }), false);
  assert.equal(validateProduct({ brief_targeting: { geo_countries: ["US"] } }), false);
  assert.equal(validatePackage({ brief_targeting: { geo_countries: ["US"] } }), false);
  assert.equal(validatePackage({ demographics }), true, errors(validatePackage));
});

test("targeting resolution requires expiration without tightening legacy custom products", async () => {
  const validate = await compile("/schemas/core/product.json");
  const base = {
    product_id: "prod_configured_age_456",
    name: "Configured video",
    description: "Configured video inventory",
    publisher_properties: [
      {
        publisher_domain: "pinnacle-media.example",
        selection_type: "by_id",
        property_ids: ["video_network"],
      },
    ],
    channels: ["olv"],
    format_ids: [{ agent_url: "https://creative.example", id: "video_30s" }],
    placements: [
      {
        kind: "publisher_ref",
        publisher_domain: "pinnacle-media.example",
        placement_id: "feed",
        mode: "targetable",
      },
    ],
    property_targeting_allowed: true,
    collection_targeting_allowed: true,
    overlay_support: {
      placement_selection: true,
      property_list: true,
      collection_list: true,
    },
    delivery_type: "non_guaranteed",
    pricing_options: [
      {
        pricing_option_id: "video_cpm",
        pricing_model: "cpm",
        currency: "USD",
        floor_price: 12,
      },
    ],
    reporting_capabilities: {
      available_reporting_frequencies: ["daily"],
      expected_delay_minutes: 60,
      timezone: "UTC",
      supports_webhooks: false,
      available_metrics: ["impressions", "spend"],
      date_range_support: "date_range",
    },
    targeting_resolution: {
      modifications: [
        {
          operation: "replace",
          path: "/demographics/age",
          applied: { min: 25, max: 34, include_unknown: false },
          reason: "Product executes seller-defined age intervals.",
        },
      ],
    },
    is_custom: true,
  };

  assert.equal(
    validate(base),
    false,
    "targeting_resolution without expires_at must fail"
  );
  const valid = { ...base, expires_at: "2026-08-05T12:00:00Z" };
  assert.equal(validate(valid), true, errors(validate));

  const missingCustomMarker = { ...valid };
  delete missingCustomMarker.is_custom;
  assert.equal(
    validate(missingCustomMarker),
    false,
    "targeting_resolution requires the request-specific custom marker"
  );

  const exactConfigured = {
    ...base,
  };
  delete exactConfigured.targeting_resolution;
  assert.equal(
    validate(exactConfigured),
    true,
    "a legacy is_custom product without targeting_resolution remains schema-valid"
  );

  const missingPropertyCapability = { ...valid };
  delete missingPropertyCapability.property_targeting_allowed;
  assert.equal(
    validate(missingPropertyCapability),
    false,
    "declared property-list support requires property_targeting_allowed"
  );

  const mixedFixedAndSelectable = structuredClone(valid);
  mixedFixedAndSelectable.placements.push({
    kind: "publisher_ref",
    publisher_domain: "pinnacle-media.example",
    placement_id: "stories",
    mode: "included",
  });
  assert.equal(
    validate(mixedFixedAndSelectable),
    false,
    "a complete selectable placement set cannot hide an included placement"
  );
  delete mixedFixedAndSelectable.overlay_support.placement_selection;
  assert.equal(
    validate(mixedFixedAndSelectable),
    true,
    errors(validate)
  );
});
