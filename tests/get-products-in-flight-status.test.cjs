/**
 * get_products response: in-flight statuses are not refused by the response
 * document (adcontextprotocol/adcp#9353).
 *
 * media-buy/get-products-response.json used to forbid reason/suggestions for
 * every status except rejected, and required products + cache_scope for every
 * status except unchanged/rejected/failed. Both clauses caught in-flight
 * statuses (input-required, canceled, ...) whose bodies the status-specific
 * schemas define. The fix scopes both clauses to the bodies this document
 * defines. It only loosens: the completed, failed, rejected and unchanged
 * contracts are unchanged, and these vectors pin that.
 */
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { ensureBuiltSchemas, readBuiltSchema } = require('../scripts/built-schemas.cjs');

ensureBuiltSchemas();

const SOURCE_SCHEMA_ROOT = path.join(__dirname, '..', 'static', 'schemas', 'source');

function loadSchemaUri(uri) {
  if (!uri.startsWith('/schemas/')) throw new Error(`Unexpected schema URI: ${uri}`);
  return readBuiltSchema(path.join(SOURCE_SCHEMA_ROOT, uri.slice('/schemas/'.length)));
}

const validators = new Map();
function compile(uri) {
  if (!validators.has(uri)) {
    const ajv = new Ajv({ allErrors: true, strict: false, discriminator: true, loadSchema: loadSchemaUri });
    addFormats(ajv);
    validators.set(uri, ajv.compileAsync(loadSchemaUri(uri)));
  }
  return validators.get(uri);
}

const RESPONSE = '/schemas/media-buy/get-products-response.json';
const INPUT_REQUIRED = '/schemas/media-buy/get-products-async-response-input-required.json';

function describeErrors(validate) {
  return (validate.errors || []).map(e => `${e.instancePath || '/'} ${e.message} (${e.schemaPath})`).join('; ');
}

async function assertAccepts(uri, payload, label) {
  const validate = await compile(uri);
  assert.ok(validate(payload), `${label}: expected accept, got ${describeErrors(validate)}`);
}

async function assertRefuses(uri, payload, label) {
  const validate = await compile(uri);
  assert.equal(validate(payload), false, `${label}: expected refuse, got accept`);
}

const pausedForBudget = {
  adcp_version: '3.2',
  status: 'input-required',
  reason: 'BUDGET_REQUIRED',
  suggestions: ['Raise the budget floor to $20,000', 'Widen the flight to Q2'],
  partial_results: [],
};

test('input-required with reason, suggestions and partial_results validates against both documents', async () => {
  await assertAccepts(INPUT_REQUIRED, pausedForBudget, 'per-status input-required envelope');
  await assertAccepts(RESPONSE, pausedForBudget, 'get_products response document');
});

test('in-flight statuses carry no products/cache_scope requirement from the response document', async () => {
  for (const status of ['submitted', 'working', 'input-required', 'auth-required', 'canceled', 'unknown']) {
    await assertAccepts(RESPONSE, { status }, `bare ${status}`);
  }
});

test('canceled with reason is accepted', async () => {
  await assertAccepts(RESPONSE, { status: 'canceled', reason: 'Buyer aborted the search' }, 'canceled + reason');
});

test('completed responses keep their contract', async () => {
  const completed = { status: 'completed', products: [], cache_scope: 'public' };
  await assertAccepts(RESPONSE, completed, 'completed + products + cache_scope');
  await assertRefuses(RESPONSE, { ...completed, reason: 'We declined' }, 'completed + reason');
  await assertRefuses(RESPONSE, { ...completed, suggestions: ['Raise the budget'] }, 'completed + suggestions');
  await assertRefuses(RESPONSE, { status: 'completed', cache_scope: 'public' }, 'completed without products');
  await assertRefuses(RESPONSE, { status: 'completed', products: [] }, 'completed without cache_scope');
});

test('a response without status is still refused (the envelope requires status)', async () => {
  await assertRefuses(RESPONSE, { products: [], cache_scope: 'public' }, 'no status, standard body');
  await assertRefuses(RESPONSE, { cache_scope: 'public' }, 'no status, no products');
});

test('the failed arm behaves as before', async () => {
  const failed = { status: 'failed', errors: [{ code: 'SERVICE_UNAVAILABLE', message: 'Inventory backend down' }] };
  await assertAccepts(RESPONSE, failed, 'failed + errors');
  await assertRefuses(RESPONSE, { status: 'failed' }, 'failed without errors');
  await assertRefuses(RESPONSE, { ...failed, reason: 'Declined' }, 'failed + reason');
  await assertRefuses(RESPONSE, { ...failed, suggestions: ['Retry later'] }, 'failed + suggestions');
});

test('the rejected arm behaves as before', async () => {
  const rejected = {
    status: 'rejected',
    reason: 'The requested budget is below the minimum for this inventory.',
    suggestions: ['Increase the campaign budget.'],
  };
  await assertAccepts(RESPONSE, rejected, 'canonical rejected arm');
  await assertRefuses(RESPONSE, { status: 'rejected' }, 'rejected without reason');
  await assertRefuses(RESPONSE, { ...rejected, products: [], cache_scope: 'public' }, 'rejected + products');
});

test('the unchanged arm behaves as before', async () => {
  const unchanged = { status: 'completed', unchanged: true, wholesale_feed_version: 'feed_v1', cache_scope: 'public' };
  await assertAccepts(RESPONSE, unchanged, 'unchanged wholesale response');
  await assertRefuses(RESPONSE, { ...unchanged, products: [] }, 'unchanged + products');
  await assertRefuses(RESPONSE, { status: 'completed', unchanged: true, cache_scope: 'public' }, 'unchanged without feed version');
});
