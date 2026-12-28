// sync_plans result rows (#9472): an `error` row says why through `errors[]`
// and needs no `version`, because a plan whose first sync failed has none.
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
    loadSchema: async uri => readSchema(uri.replace('/schemas/', ''))
  });
  addFormats(ajv);
  return ajv.compileAsync(schema);
}

const failure = { code: 'REFERENCE_NOT_FOUND', message: 'Brand domain could not be resolved.' };

test('sync_plans result rows', async () => {
  const validate = await compile(readSchema('governance/sync-plans-response.json'));
  const check = (row) => validate({ status: 'completed', plans: [row] });

  assert.equal(check({ plan_id: 'plan_1', status: 'active', version: 2 }), true, JSON.stringify(validate.errors));
  assert.equal(check({ plan_id: 'plan_1', status: 'active' }), false, 'an active row carries the new version');

  assert.equal(check({ plan_id: 'plan_new', status: 'error', errors: [failure] }), true, JSON.stringify(validate.errors));
  assert.equal(check({ plan_id: 'plan_1', status: 'error', version: 2, errors: [failure] }), true,
    'an error row for an existing plan may carry its unchanged version');
  assert.equal(check({ plan_id: 'plan_1', status: 'error', version: 2 }), false, 'an error row says why');
});
