/**
 * get_signals response: in-flight statuses are not refused by the response
 * document (sibling of adcontextprotocol/adcp#9353).
 *
 * signals/get-signals-response.json required signals + cache_scope for every
 * status except failed (and the wholesale unchanged arm). That caught in-flight
 * statuses (submitted, working, input-required, ...) whose bodies the
 * status-specific schemas define. The fix scopes the standard arm to the
 * completed body this document defines. It only loosens: the completed, failed
 * and unchanged contracts are unchanged, and these vectors pin that.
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

const RESPONSE = '/schemas/signals/get-signals-response.json';
const SUBMITTED = '/schemas/signals/get-signals-async-response-submitted.json';
const WORKING = '/schemas/signals/get-signals-async-response-working.json';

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

test('submitted and working bodies validate against both their envelopes and the response document', async () => {
  const submitted = { status: 'submitted', task_id: 'task_signals_1' };
  await assertAccepts(SUBMITTED, submitted, 'per-status submitted envelope');
  await assertAccepts(RESPONSE, submitted, 'get_signals response document (submitted)');

  const working = { status: 'working', percentage: 40, current_step: 'ranking_signals' };
  await assertAccepts(WORKING, working, 'per-status working envelope');
  await assertAccepts(RESPONSE, working, 'get_signals response document (working)');
});

test('in-flight statuses carry no signals/cache_scope requirement from the response document', async () => {
  for (const status of ['submitted', 'working', 'input-required', 'auth-required', 'canceled', 'unknown']) {
    await assertAccepts(RESPONSE, { status }, `bare ${status}`);
  }
});

test('completed responses keep their contract', async () => {
  await assertAccepts(RESPONSE, { status: 'completed', signals: [], cache_scope: 'public' }, 'completed + signals + cache_scope');
  await assertRefuses(RESPONSE, { status: 'completed', cache_scope: 'public' }, 'completed without signals');
  await assertRefuses(RESPONSE, { status: 'completed', signals: [] }, 'completed without cache_scope');
  await assertRefuses(RESPONSE, { status: 'completed' }, 'bare completed');
});

test('a response without status is still refused (the envelope requires status)', async () => {
  await assertRefuses(RESPONSE, { signals: [], cache_scope: 'public' }, 'no status, standard body');
  await assertRefuses(RESPONSE, { cache_scope: 'public' }, 'no status, no signals');
});

test('the failed arm behaves as before', async () => {
  const failed = { status: 'failed', errors: [{ code: 'SERVICE_UNAVAILABLE', message: 'Signal backend down' }] };
  await assertAccepts(RESPONSE, failed, 'failed + errors');
  await assertRefuses(RESPONSE, { status: 'failed' }, 'failed without errors');
});

test('the unchanged arm behaves as before', async () => {
  const unchanged = { status: 'completed', unchanged: true, wholesale_feed_version: 'feed_v1', cache_scope: 'public' };
  await assertAccepts(RESPONSE, unchanged, 'unchanged wholesale response');
  await assertRefuses(RESPONSE, { ...unchanged, signals: [] }, 'unchanged + signals');
  await assertRefuses(RESPONSE, { status: 'completed', unchanged: true, cache_scope: 'public' }, 'unchanged without feed version');
  // An in-flight status is governed by its own status body, which the
  // unchanged arm of the completed body doesn't reach.
  await assertAccepts(RESPONSE, { status: 'working', unchanged: true, cache_scope: 'public' }, 'in-flight status follows its own body');
});
