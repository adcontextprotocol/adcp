// Creative read-surface schema contracts (#9471): get_creative_delivery pages
// by cursor end to end, batch preview results correlate by position, the
// asset content-type filter can name every asset variant, and list_creatives
// can select revision identity.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const SCHEMA_DIR = path.join(__dirname, '../static/schemas/source');

function readSchema(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, relativePath), 'utf8'));
}

async function compile(schema) {
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    discriminator: true,
    loadSchema: async uri => readSchema(uri.replace('/schemas/', ''))
  });
  addFormats(ajv);
  return ajv.compileAsync(schema);
}

const deliveryBase = {
  status: 'completed',
  reporting_period: { start: '2026-12-01T00:00:00Z', end: '2026-12-07T23:59:59Z' },
  currency: 'USD',
  creatives: []
};

test('get_creative_delivery response pages by cursor', async () => {
  const validate = await compile(readSchema('creative/get-creative-delivery-response.json'));

  assert.equal(
    validate({ ...deliveryBase, pagination: { has_more: true, cursor: 'c2', total_count: 40 } }),
    true,
    JSON.stringify(validate.errors)
  );
  assert.equal(validate({ ...deliveryBase, pagination: { has_more: false, total_count: 40 } }), true,
    'a last page needs no cursor and no page-based echo');
  assert.equal(validate({ ...deliveryBase, pagination: { has_more: true, limit: 20, offset: 0 } }), false,
    'has_more without a cursor leaves the buyer no way to request the next page');
});

test('get_creative_delivery page-based echoes are deprecated for 4.0 removal', () => {
  const props = readSchema('creative/get-creative-delivery-response.json').properties.pagination.properties;
  for (const field of ['limit', 'offset', 'total']) {
    assert.equal(props[field].deprecated, true, `${field} is deprecated`);
    assert.equal(props[field]['x-removed-in'], '4.0.0', `${field} is removed in 4.0`);
  }
});

test('batch preview results do not require creative_id', async () => {
  const validate = await compile(readSchema('creative/preview-creative-response.json'));
  const result = { success: false, errors: [{ code: 'INVALID_REQUEST', message: 'Manifest is missing a required asset.' }] };

  assert.equal(
    validate({ status: 'completed', response_type: 'batch', results: [result] }),
    true,
    JSON.stringify(validate.errors)
  );
  assert.equal(
    validate({ status: 'completed', response_type: 'batch', results: [{ ...result, creative_id: 'cr_1' }] }),
    true,
    JSON.stringify(validate.errors)
  );
});

test('asset-content-type lists every asset variant discriminator', () => {
  const contentTypes = readSchema('enums/asset-content-type.json').enum;
  const discriminators = readSchema('core/assets/asset-union.json').oneOf
    .map(({ $ref }) => readSchema($ref.replace('/schemas/', '')).properties.asset_type.const);

  assert.deepEqual([...contentTypes].sort(), [...discriminators].sort());
});

test('list_creatives can select revision identity', () => {
  const fieldValues = readSchema('creative/list-creatives-request.json').properties.fields.items.enum;
  const creativeProps = readSchema('creative/list-creatives-response.json').properties.creatives.items.properties;

  for (const field of ['revision_id', 'seller_revision']) {
    assert.ok(fieldValues.includes(field), `fields can select ${field}`);
    assert.ok(creativeProps[field], `${field} is a list_creatives response field`);
  }
});
