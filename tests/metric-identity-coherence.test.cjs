const fs = require("fs");
const path = require("path");
const Ajv = require("ajv");
const addFormats = require("ajv-formats");
const { describe, it, before } = require("node:test");
const assert = require("node:assert/strict");
const { resolveScalar, resolveSchema } = require('./helpers/named-scalar-schemas.cjs');

const SCHEMA_ROOT = path.join(__dirname, "..", "static", "schemas", "source");

function readSchema(uri) {
  assert.match(uri, /^\/schemas\//);
  return JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, uri.slice("/schemas/".length)), "utf8")
  );
}

async function compile(schema) {
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    loadSchema: async (ref) => readSchema(ref),
  });
  addFormats(ajv);
  return ajv.compileAsync(schema);
}

// Leaf metric identities address one numeric value nested inside an
// object-shaped delivery metric. The nested object stays the canonical
// carrier; the identity exists so commitments, aggregates, and sorts can
// reference the single value.
const LEAF_IDENTITIES = {
  quartile_25: ["quartile_data", "q1_views"],
  quartile_50: ["quartile_data", "q2_views"],
  quartile_75: ["quartile_data", "q3_views"],
  quartile_100: ["quartile_data", "q4_views"],
  viewable_rate: ["viewability", "viewable_rate"],
  viewable_impressions: ["viewability", "viewable_impressions"],
  measurable_impressions: ["viewability", "measurable_impressions"],
  viewed_seconds: ["viewability", "viewed_seconds"],
};

const STRUCTURED_IDENTITIES = {
  viewed_seconds_percentiles: ["viewability", "viewed_seconds_percentiles", "object"],
  viewed_seconds_histogram: ["viewability", "viewed_seconds_histogram", "array"],
};

// available-metric.json states each metric's facts in enumMetadata:
// `scalar: false` for container tokens and structured identities, and
// `grain: "package"` for the survey/model-based lift estimates that are
// reportable and committable but not row-grain sort keys.
const AVAILABLE_METRIC_METADATA = readSchema("/schemas/enums/available-metric.json").enumMetadata;
const metricsWhere = (key, value) =>
  Object.entries(AVAILABLE_METRIC_METADATA)
    .filter(([name, entry]) => !name.startsWith("$") && entry[key] === value)
    .map(([name]) => name);
const NON_SCALAR_AGGREGATE_IDENTITIES = metricsWhere("scalar", false);
const SORT_EXCLUDED_LIFT_METRICS = metricsWhere("grain", "package");

describe("metric identity coherence", () => {
  let deliveryMetrics;
  let availableMetrics;
  let sortMetrics;

  before(() => {
    deliveryMetrics = readSchema("/schemas/core/delivery-metrics.json");
    availableMetrics = new Set(readSchema("/schemas/enums/available-metric.json").enum);
    sortMetrics = new Set(readSchema("/schemas/enums/sort-metric.json").enum);
  });

  function flatNumericDeliveryMetrics() {
    return Object.entries(deliveryMetrics.properties)
      .filter(([, schema]) => {
        const types = Array.isArray(schema.type) ? schema.type : [schema.type];
        return types.includes("number") || types.includes("integer");
      })
      .map(([name]) => name);
  }

  it("declares every flat numeric delivery metric in available-metric", () => {
    for (const name of flatNumericDeliveryMetrics()) {
      assert.ok(availableMetrics.has(name), `${name} missing from available-metric.json`);
    }
  });

  it("makes every flat numeric delivery metric sortable except lift estimates", () => {
    for (const name of flatNumericDeliveryMetrics()) {
      if (SORT_EXCLUDED_LIFT_METRICS.includes(name)) {
        assert.ok(
          !sortMetrics.has(name),
          `${name} is documented as sort-excluded but present in sort-metric.json`
        );
        continue;
      }
      assert.ok(sortMetrics.has(name), `${name} missing from sort-metric.json`);
    }
  });

  it("marks exactly the non-numeric metrics scalar: false", () => {
    for (const name of availableMetrics) {
      const carrier = deliveryMetrics.properties[name];
      const leaf = Object.hasOwn(LEAF_IDENTITIES, name);
      const structured = Object.hasOwn(STRUCTURED_IDENTITIES, name);
      const scalar = AVAILABLE_METRIC_METADATA[name]?.scalar !== false;
      if (leaf) assert.ok(scalar, `${name} resolves to a nested number, so it is scalar`);
      else if (structured) assert.ok(!scalar, `${name} is a structured identity, so it is not scalar`);
      else if (carrier) {
        const resolved = resolveSchema(carrier);
        const types = Array.isArray(resolved.type) ? resolved.type : [resolved.type];
        const numeric = types.includes("number") || types.includes("integer");
        assert.equal(scalar, numeric, `${name}: scalar must match whether delivery-metrics carries a number`);
      } else {
        assert.ok(!scalar, `${name} has no numeric carrier in delivery-metrics, so it is not scalar`);
      }
    }
  });

  it("keeps sort-metric a subset of available-metric", () => {
    for (const name of sortMetrics) {
      assert.ok(availableMetrics.has(name), `${name} sortable but not declarable`);
    }
  });

  it("resolves every leaf identity to an existing nested numeric value", () => {
    for (const [leaf, [container, field]] of Object.entries(LEAF_IDENTITIES)) {
      assert.ok(availableMetrics.has(leaf), `${leaf} missing from available-metric.json`);
      assert.ok(sortMetrics.has(leaf), `${leaf} missing from sort-metric.json`);
      // The nested container is a document of its own, such as core/viewability-metrics.json.
      const nested = deliveryMetrics.properties[container] && resolveSchema(deliveryMetrics.properties[container]);
      assert.ok(nested, `${container} missing from delivery-metrics.json`);
      const target = resolveScalar(nested.properties[field]);
      assert.ok(target, `${container}.${field} missing from delivery-metrics.json`);
      const types = Array.isArray(target.type) ? target.type : [target.type];
      assert.ok(
        types.includes("number") || types.includes("integer"),
        `${container}.${field} is not numeric`
      );
      // No duplicate flat field: the leaf identity must not also exist as a
      // top-level delivery-metrics property (the nested value is canonical).
      assert.equal(
        deliveryMetrics.properties[leaf],
        undefined,
        `${leaf} must not exist as a flat delivery-metrics field`
      );
    }
  });

  it("resolves structured identities without making them sortable or flat", () => {
    for (const [identity, [container, field, type]] of Object.entries(STRUCTURED_IDENTITIES)) {
      assert.ok(availableMetrics.has(identity), `${identity} missing from available-metric.json`);
      assert.ok(!sortMetrics.has(identity), `${identity} must not be sortable`);
      const container_ = deliveryMetrics.properties[container];
      const target = container_ && resolveSchema(container_).properties?.[field];
      assert.equal(target?.type, type, `${container}.${field} must be a nested ${type}`);
      assert.equal(
        deliveryMetrics.properties[identity],
        undefined,
        `${identity} must not exist as a flat delivery-metrics field`
      );
    }
  });

  it("validates viewed-seconds distributions at the same reporting grain", async () => {
    const validate = await compile(deliveryMetrics);
    const valid = {
      viewability: {
        measurable_impressions: 100,
        viewed_seconds: 4.25,
        viewed_seconds_percentiles: {
          p25: 1,
          p50: 2.5,
          p75: 5,
          p90: 9,
          p95: 12,
        },
        viewed_seconds_histogram: [
          { lower_bound_seconds: 0, upper_bound_seconds: 1, impressions: 20 },
          { lower_bound_seconds: 1, upper_bound_seconds: 5, impressions: 55 },
          { lower_bound_seconds: 5, impressions: 25 },
        ],
        standard: "mrc",
      },
    };
    assert.equal(validate(valid), true, JSON.stringify(validate.errors));

    assert.equal(
      validate({
        viewability: {
          measurable_impressions: 100,
          viewed_seconds_percentiles: valid.viewability.viewed_seconds_percentiles,
        },
      }),
      false,
      "percentiles without viewed_seconds must be rejected"
    );
    assert.equal(
      validate({
        viewability: {
          viewed_seconds: 4.25,
          viewed_seconds_histogram: valid.viewability.viewed_seconds_histogram,
        },
      }),
      false,
      "histogram without measurable_impressions must be rejected"
    );
    assert.equal(
      validate({
        viewability: {
          measurable_impressions: 100,
          viewed_seconds: 4.25,
          viewed_seconds_percentiles: { p25: 1, p50: 2.5, p75: 5, p90: 9 },
        },
      }),
      false,
      "partial percentile summaries must be rejected"
    );
    for (const measurable_impressions of [0, 10.5]) {
      assert.equal(
        validate({
          viewability: {
            measurable_impressions,
            viewed_seconds: 4.25,
            viewed_seconds_percentiles: valid.viewability.viewed_seconds_percentiles,
          },
        }),
        false,
        `distribution denominator ${measurable_impressions} must be rejected`
      );
    }
    assert.equal(
      validate({
        viewability: {
          measurable_impressions: 0,
          viewed_seconds: 0,
          viewed_seconds_histogram: [
            { lower_bound_seconds: 0, impressions: 0 },
          ],
        },
      }),
      true,
      JSON.stringify(validate.errors)
    );
    assert.equal(
      validate({
        viewability: {
          measurable_impressions: 10.5,
          viewed_seconds: 4.25,
          viewed_seconds_histogram: valid.viewability.viewed_seconds_histogram,
        },
      }),
      false,
      "histogram with a fractional denominator must be rejected"
    );

    // viewability is core/viewability-metrics.json, which carries the field's annotations.
    const viewability = resolveSchema(deliveryMetrics.properties.viewability);
    const verifierConstraints = viewability["x-adcp-validation"]?.verifier_constraints;
    assert.deepEqual(verifierConstraints, {
      viewed_seconds_percentile_order: "p25 <= p50 <= p75 <= p90 <= p95",
      viewed_seconds_histogram_bounds:
        "buckets are ordered by lower_bound_seconds; each bounded bucket has upper_bound_seconds > lower_bound_seconds; buckets do not overlap; gaps between buckets are permitted only when zero impressions fall in the gap (enforced by the sum-equals-measurable_impressions rule, not a separate contiguity check); only the final bucket may omit upper_bound_seconds",
      viewed_seconds_histogram_population:
        "sum(bucket.impressions) equals measurable_impressions",
    });
    assert.equal(
      viewability["x-adcp-validation"]?.spec,
      "docs/media-buy/media-buys/optimization-reporting.mdx#available-metrics"
    );
  });

  it("rejects container and structured identities from scalar metric aggregates", async () => {
    const validate = await compile(
      readSchema("/schemas/core/delivery-metric-aggregate.json")
    );
    for (const metric_id of NON_SCALAR_AGGREGATE_IDENTITIES) {
      assert.equal(
        validate({ scope: "standard", metric_id, value: 42 }),
        false,
        `${metric_id} must not validate as a numeric aggregate`
      );
    }
    assert.equal(
      validate({ scope: "standard", metric_id: "viewed_seconds", value: 4.25 }),
      true,
      JSON.stringify(validate.errors)
    );
  });

  it("only conditions delivery-metric-aggregate on representable metric_ids", () => {
    const aggregate = readSchema("/schemas/core/delivery-metric-aggregate.json");
    const standardBranch = aggregate.oneOf.map((branch) => resolveSchema(branch)).find(
      (branch) =>
        branch.properties &&
        branch.properties.scope &&
        branch.properties.scope.const === "standard"
    );
    assert.ok(standardBranch, "no standard-scope branch in delivery-metric-aggregate");
    for (const conditional of standardBranch.allOf) {
      const metricId = conditional.if.properties.metric_id.const;
      assert.ok(
        availableMetrics.has(metricId),
        `delivery-metric-aggregate conditions on unrepresentable metric_id ${metricId}`
      );
    }
  });

  it("validates the shipped committed_metrics example against its own schema", async () => {
    const validate = await compile(readSchema("/schemas/core/committed-metric.json"));
    const pkg = readSchema("/schemas/core/package.json");
    const example = pkg.properties.committed_metrics.examples[0];
    for (const entry of example) {
      assert.equal(
        validate(entry),
        true,
        `${JSON.stringify(entry)} -> ${JSON.stringify(validate.errors)}`
      );
    }
  });

  it("drops the cross-buy metric_aggregates example with aggregated_totals in 4.0 (#8379)", () => {
    const response = readSchema(
      "/schemas/media-buy/get-media-buy-delivery-response.json"
    );
    assert.equal(response.properties.aggregated_totals, undefined);
  });
});
