const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const { acceptsDelivery, broadcastChecks } = require('../examples/broadcast-delivery.cjs');
const SCHEMA_DIR = path.join(__dirname, '../static/schemas/source');

function schema(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, relativePath), 'utf8'));
}

async function compile(relativePath) {
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    loadSchema: async uri => schema(uri.replace(/^\/schemas\//, '').split('#', 1)[0])
  });
  addFormats(ajv);
  return ajv.compileAsync(schema(relativePath));
}

const example = require('../examples/broadcast-delivery.json');
const [product] = example.list_products_response.products;
const [platform] = product.accepted_delivery_platforms;
const [spot] = example.sync_creatives_request.creatives;
const direct = {
  creative_id: 'summer',
  name: 'Summer 30s',
  format_kind: 'video_hosted',
  assets: {
    video_main: [{ asset_type: 'video', url: 'https://cdn.example/spot.mxf', width: 1920, height: 1080 }]
  }
};

function sync(creative) {
  return { ...example.sync_creatives_request, creatives: [creative] };
}

function readback(qc, creative = spot, account_id = 'acct_tv') {
  const response = structuredClone(example.list_creatives_response);
  const [row] = response.creatives;
  row.account.account_id = account_id;
  row.creative_id = creative.creative_id;
  row.revision_id = creative.revision_id;
  if (qc) row.delivery_platform_qc = qc;
  else delete row.delivery_platform_qc;
  return response;
}

test('a mandatory platform needs a nonempty list and both fields are selectable', async () => {
  const validate = await compile('core/canonical-product.json');
  assert.ok(validate(product), JSON.stringify(validate.errors));
  for (const accepted_delivery_platforms of [undefined, [], [{}], [platform, platform]]) {
    assert.equal(validate({ ...product, accepted_delivery_platforms }), false);
  }
  assert.ok(validate({ product_id: 'base', name: 'Base' }));
  const request = await compile('media-buy/list-products-request.json');
  const response = await compile('media-buy/list-products-response.json');
  assert.ok(request(example.list_products_request), JSON.stringify(request.errors));
  assert.ok(response(example.list_products_response), JSON.stringify(response.errors));
});

for (const [task, required] of [
  ['package-request', { product_id: product.product_id, pricing_option_id: 'cpm' }],
  ['package-update', { package_id: 'package_tv' }]
]) {
  test(task + ' keeps direct uploads but requires a library sync for platform material', async () => {
    const validate = await compile('media-buy/' + task + '.json');
    assert.ok(validate({ ...required, creatives: [direct] }), JSON.stringify(validate.errors));
    assert.equal(validate({ ...required, creatives: [spot] }), false);
  });
}

test('sync accepts an identified, revisioned spot without a URL and keeps file delivery', async () => {
  const validate = await compile('creative/sync-creatives-request.json');
  assert.ok(validate(sync(direct)), JSON.stringify(validate.errors));
  assert.ok(validate(sync(spot)), JSON.stringify(validate.errors));
  const manifest = await compile('core/creative-manifest.json');
  assert.ok(manifest({ format_kind: direct.format_kind, assets: direct.assets }));
  assert.equal(manifest({ ...direct, industry_identifiers: spot.industry_identifiers }), false);
  for (const override of [
    { revision_id: undefined }, { format_kind: 'image' }, { assets: direct.assets },
    { industry_identifiers: [{ type: 'delivery_platform', value: 'spot-001' }] },
    { industry_identifiers: [{ type: 'delivery_platform', platform_brand: platform, value: '  ' }] },
    { industry_identifiers: [{ type: 'delivery_platform', platform_brand: platform, value: 'x'.repeat(65) }] },
    { delivery_platform_qc: { status: 'qc_passed' } }
  ]) {
    assert.equal(validate(sync({ ...spot, ...override })), false, JSON.stringify(override));
  }
});

const failed = example.list_creatives_response.creatives[0].delivery_platform_qc;

test('readback requires a revision and reserves failure details for failed QC', async () => {
  const request = await compile('creative/list-creatives-request.json');
  assert.ok(request(example.list_creatives_request), JSON.stringify(request.errors));
  const validate = await compile('creative/list-creatives-response.json');
  assert.ok(validate(example.list_creatives_response), JSON.stringify(validate.errors));
  for (const qc of [{ status: 'pending' }, { status: 'qc_passed' }, { status: 'qc_failed', rejection_reason: 'file' }]) {
    assert.ok(validate(readback(qc)), JSON.stringify(validate.errors));
  }
  for (const qc of [
    {}, { status: 'approved' }, { status: 'qc_failed' }, { ...failed, rejection_reason: 'unknown' },
    { ...failed, message: '' }, { ...failed, status: 'qc_passed' }, { status: 'pending', message: 'old result' }
  ]) {
    assert.equal(validate(readback(qc)), false, JSON.stringify(qc));
  }
  for (const field of ['account', 'revision_id']) {
    const missing = readback(failed);
    delete missing.creatives[0][field];
    assert.equal(validate(missing), false, field);
  }
});

test('assignment matches the exact platform identity and enforces required delivery', () => {
  const optional = { ...product, delivery_platform_required: false };
  assert.ok(acceptsDelivery(product, spot));
  assert.ok(acceptsDelivery(optional, direct));
  assert.ok(acceptsDelivery({}, direct));
  assert.equal(acceptsDelivery(product, direct), false);
  assert.equal(acceptsDelivery({}, spot), false);
  for (const other of [{ domain: 'other.example' }, { ...platform, brand_id: 'local' }]) {
    assert.equal(acceptsDelivery({ ...optional, accepted_delivery_platforms: [other] }, spot), false);
  }
  const duplicate = { type: 'delivery_platform', platform_brand: platform, value: 'spot-002' };
  const ambiguous = { ...spot, industry_identifiers: [...spot.industry_identifiers, duplicate] };
  assert.equal(acceptsDelivery(product, ambiguous), false);
  const seller = broadcastChecks(() => assert.fail('ambiguous submission reached the platform'));
  assert.throws(() => seller.activate('acct_tv', ambiguous), /Ambiguous/);
});

test('a retry preserves failure and a late pass cannot clear a replacement or another account', async () => {
  const validateSync = await compile('creative/sync-creatives-request.json');
  const validateResult = await compile('creative/sync-creatives-response.json');
  const validateList = await compile('creative/list-creatives-response.json');
  const calls = [];
  const seller = broadcastChecks((account, ref, reply) => calls.push({ account, ref, reply }));

  function submit(request, action) {
    assert.ok(validateSync(request), JSON.stringify(validateSync.errors));
    const [creative] = request.creatives;
    const { creative_id, revision_id } = creative;
    const result = {
      adcp_version: request.adcp_version, status: 'completed',
      creatives: [{ creative_id, revision_id, action }]
    };
    if (request === example.sync_creatives_request) assert.deepEqual(result, example.sync_creatives_response);
    assert.ok(validateResult(result), JSON.stringify(validateResult.errors));
    seller.activate(request.account.account_id, creative);
  }

  function list(request) {
    const response = readback(undefined, request.creatives[0], request.account.account_id);
    response.creatives = response.creatives.map(seller.read);
    assert.ok(validateList(response), JSON.stringify(validateList.errors));
    return response.creatives[0];
  }

  const first = example.sync_creatives_request;
  submit(first, 'created');
  assert.equal(calls[0].ref.value, 'spot-001');
  calls[0].reply(failed);
  submit(first, 'created');
  assert.equal(calls.length, 1);
  assert.deepEqual(list(first), example.list_creatives_response.creatives[0]);

  const replacement = structuredClone(first);
  replacement.idempotency_key = '550e8400-e29b-41d4-a716-446655440001';
  replacement.creatives[0].revision_id = 'r2';
  replacement.creatives[0].industry_identifiers[1].value = 'spot-002';
  submit(replacement, 'updated');
  assert.equal(calls[1].ref.value, 'spot-002');
  assert.deepEqual(list(replacement).delivery_platform_qc, { status: 'pending' });

  const other = structuredClone(replacement);
  other.account.account_id = 'acct_other';
  other.idempotency_key = '550e8400-e29b-41d4-a716-446655440002';
  submit(other, 'created');
  calls[0].reply({ status: 'qc_passed' });
  assert.deepEqual(list(replacement).delivery_platform_qc, { status: 'pending' });
  calls[1].reply({ status: 'qc_passed' });
  assert.equal(list(replacement).delivery_platform_qc.status, 'qc_passed');
  assert.equal(list(replacement).status, 'pending_review');
  assert.equal(list(other).delivery_platform_qc.status, 'pending');
});

test('reusing a platform ID starts a new check and a return to direct upload clears it', () => {
  const replies = [];
  const seller = broadcastChecks((account, ref, reply) => replies.push(reply));
  const row = readback(undefined).creatives[0];
  seller.activate('acct_tv', spot);
  seller.activate('acct_tv', { ...spot, revision_id: 'r2' });
  replies[0]({ status: 'qc_passed' });
  const replacement = { ...row, revision_id: 'r2' };
  assert.deepEqual(seller.read(replacement).delivery_platform_qc, { status: 'pending' });
  seller.activate('acct_tv', direct);
  replies[1](failed);
  assert.equal(seller.read(replacement).delivery_platform_qc, undefined);
});
