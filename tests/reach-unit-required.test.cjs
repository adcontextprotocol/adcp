const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const SCHEMA_ROOT = path.join(__dirname, '../static/schemas/source');

function readSchema(uri) {
  assert.ok(uri.startsWith('/schemas/'), `Unexpected schema URI: ${uri}`);
  return JSON.parse(fs.readFileSync(path.join(SCHEMA_ROOT, uri.slice('/schemas/'.length)), 'utf8'));
}

async function compile(uri) {
  const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async (ref) => readSchema(ref) });
  addFormats(ajv);
  return ajv.compileAsync(readSchema(uri));
}

const forecast = (pointMetrics, extra = {}) => ({
  points: pointMetrics.map((metrics) => ({ metrics })),
  method: 'modeled',
  currency: 'USD',
  ...extra,
});

const missingUnit = (validate) => validate.errors.some(
  (error) => error.keyword === 'required' && error.params.missingProperty === 'reach_unit',
);

for (const uri of ['/schemas/core/delivery-forecast.json', '/schemas/core/canonical-delivery-forecast.json']) {
  for (const metric of ['reach', 'audience_size', 'frequency']) {
    test(`${uri} requires reach_unit when a point carries ${metric}`, async () => {
      const validate = await compile(uri);
      const metrics = { [metric]: { mid: 3 } };

      assert.equal(validate(forecast([metrics])), false);
      assert.ok(missingUnit(validate), JSON.stringify(validate.errors));
      assert.equal(validate(forecast([metrics], { reach_unit: 'households' })), true, JSON.stringify(validate.errors));
    });
  }

  test(`${uri} checks every point, not only the first`, async () => {
    const validate = await compile(uri);
    assert.equal(validate(forecast([{ impressions: { mid: 1000 } }, { reach: { mid: 400 } }])), false);
    assert.ok(missingUnit(validate), JSON.stringify(validate.errors));
  });

  test(`${uri} leaves reach_unit optional without those metrics`, async () => {
    const validate = await compile(uri);
    assert.equal(validate(forecast([{ impressions: { mid: 1000 } }])), true, JSON.stringify(validate.errors));
  });
}

test('a delivery row requires reach_unit with reach or frequency', async () => {
  const validate = await compile('/schemas/core/delivery-metrics.json');

  for (const row of [{ reach: 4000 }, { frequency: 2.5 }]) {
    assert.equal(validate(row), false, JSON.stringify(row));
    assert.equal(validate({ ...row, reach_unit: 'devices' }), true, JSON.stringify(validate.errors));
  }
  assert.equal(validate({ impressions: 10000 }), true, JSON.stringify(validate.errors));
});
