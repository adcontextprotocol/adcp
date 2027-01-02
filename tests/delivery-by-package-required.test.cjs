// #8973: from 4.0 a delivery row that reports delivery has at least one
// by_package row, on the read and on the webhook result.

const fs = require("fs");
const path = require("path");
const Ajv = require("ajv");
const addFormats = require("ajv-formats");
const { describe, it, before } = require("node:test");
const assert = require("node:assert/strict");

const SCHEMA_ROOT = path.join(__dirname, "..", "static", "schemas", "source");

function readSchema(uri) {
  assert.match(uri, /^\/schemas\//);
  return JSON.parse(
    fs.readFileSync(path.join(SCHEMA_ROOT, uri.slice("/schemas/".length)), "utf8")
  );
}

const UNAVAILABLE = ["reporting_delayed", "failed"];
const REPORTING_PERIOD = { start: "2026-05-25T00:00:00Z", end: "2026-05-26T00:00:00Z" };
const PACKAGE_ROW = {
  package_id: "pkg_1",
  impressions: 1000,
  spend: 10,
  pricing_model: "cpm",
  rate: 10,
  currency: "USD",
};

const row = (overrides) => ({
  media_buy_id: "mb_1",
  status: "active",
  totals: {},
  by_package: [],
  ...overrides,
});

for (const [name, envelope] of [
  ["get-media-buy-delivery-response", { status: "completed" }],
  ["media-buy-delivery-webhook-result", { notification_type: "scheduled" }],
]) {
  describe(`${name}: by_package rows`, () => {
    const schema = readSchema(`/schemas/media-buy/${name}.json`);
    const statuses = schema.properties.media_buy_deliveries.items.properties.status.enum;
    let validate;

    before(async () => {
      const ajv = new Ajv({
        allErrors: true,
        strict: false,
        discriminator: true,
        loadSchema: async (ref) => readSchema(ref),
      });
      addFormats(ajv);
      validate = await ajv.compileAsync(schema);
    });

    const errorsFor = (delivery) => {
      validate({ ...envelope, reporting_period: REPORTING_PERIOD, media_buy_deliveries: [delivery] });
      return validate.errors ?? [];
    };
    const rejectsEmptyArray = (errors) =>
      errors.some(
        (e) => e.keyword === "minItems" && e.instancePath === "/media_buy_deliveries/0/by_package"
      );

    it("rejects an empty by_package on every status that reports delivery", () => {
      const reporting = statuses.filter((s) => !UNAVAILABLE.includes(s));
      assert.ok(reporting.includes("active"));
      for (const status of reporting) {
        assert.ok(rejectsEmptyArray(errorsFor(row({ status }))), status);
      }
    });

    it("accepts an empty by_package only where the data is unavailable", () => {
      for (const status of UNAVAILABLE) {
        assert.ok(statuses.includes(status), status);
        assert.deepEqual(errorsFor(row({ status })), [], status);
      }
    });

    it("still applies when status is missing or unknown", () => {
      const withoutStatus = row({});
      delete withoutStatus.status;
      assert.ok(rejectsEmptyArray(errorsFor(withoutStatus)));
      assert.ok(rejectsEmptyArray(errorsFor(row({ status: "not_a_status" }))));
    });

    it("accepts a package row on a reporting row and on an unavailable row", () => {
      for (const status of ["active", ...UNAVAILABLE]) {
        assert.deepEqual(errorsFor(row({ status, by_package: [PACKAGE_ROW] })), [], status);
      }
    });
  });
}

describe("get-media-buy-delivery-response: windows[].by_package", () => {
  it("is not required", () => {
    const schema = readSchema("/schemas/media-buy/get-media-buy-delivery-response.json");
    const slice = schema.properties.media_buy_deliveries.items.properties.windows.items;
    assert.ok(!slice.required.includes("by_package"));
    assert.equal(slice.properties.by_package.minItems, undefined);
  });
});
