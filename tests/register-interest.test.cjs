// register_interest (experimental, account.agent_onboarding): request, acknowledgement, and the buyer's declaration.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const SCHEMA_ROOT = path.join(__dirname, '..', 'static/schemas/source');

async function loadSchema(uri) {
  assert.ok(uri.startsWith('/schemas/'), `Unexpected schema URI: ${uri}`);
  return JSON.parse(fs.readFileSync(path.join(SCHEMA_ROOT, uri.slice('/schemas/'.length)), 'utf8'));
}

async function compile(uri) {
  const ajv = new Ajv({ allErrors: true, strict: false, loadSchema });
  addFormats(ajv);
  return ajv.compileAsync(await loadSchema(uri));
}

const REQUEST = '/schemas/protocol/register-interest-request.json';
const RESPONSE = '/schemas/protocol/register-interest-response.json';

const minimal = {
  idempotency_key: '5b7e1c90-3d42-4f0a-8c6b-9e2f4a1d7c35',
  role: 'adcp:sales',
  organization: { name: 'StreamHaus' },
};

test('a call with only the required fields validates, and each required field is required', async () => {
  const validate = await compile(REQUEST);
  assert.equal(validate(minimal), true, JSON.stringify(validate.errors));
  for (const field of Object.keys(minimal)) {
    const { [field]: _omitted, ...rest } = minimal;
    assert.equal(validate(rest), false, `${field} is not required`);
  }
  assert.equal(validate({ ...minimal, organization: { domain: 'streamhaus.example' } }), false);
});

test('the request takes other roles and rejects malformed or oversized values', async () => {
  const validate = await compile(REQUEST);
  assert.equal(validate({ ...minimal, role: 'adcp:signals' }), true, JSON.stringify(validate.errors));
  assert.equal(validate({ ...minimal, message: 'x'.repeat(1000) }), true, JSON.stringify(validate.errors));
  for (const bad of [
    { role: 'sales' },
    { message: 'x'.repeat(1001) },
    { agent_url: 'http://sales.streamhaus.example/mcp' },
    { organization: { name: 'StreamHaus', domain: 'https://streamhaus.example' } },
    { contact: { email: 'not-an-address' } },
  ]) {
    assert.equal(validate({ ...minimal, ...bad }), false, JSON.stringify(bad));
  }
});

test('the response acknowledges with completed only, or fails with both error layers', async () => {
  const validate = await compile(RESPONSE);
  const error = { code: 'PERMISSION_DENIED', message: 'The caller is not authorized.' };
  assert.equal(validate({ status: 'completed' }), true, JSON.stringify(validate.errors));
  assert.equal(validate({ status: 'completed', message: 'We review new sellers weekly.', url: 'https://buyer.example/partners' }), true, JSON.stringify(validate.errors));
  assert.equal(validate({ status: 'failed', adcp_error: error, errors: [error] }), true, JSON.stringify(validate.errors));
  assert.equal(validate({ status: 'failed' }), false);
  for (const status of ['received', 'submitted', 'working']) {
    assert.equal(validate({ status }), false, status);
  }
});

test('a buying agent declares interest in its trust.json posture; a posture without it stays valid', async () => {
  const validate = await compile('/schemas/trust/v1/trust.json');
  const record = (onboarding) => ({
    last_updated: '2026-12-31T00:00:00Z',
    agents: [{ url: 'https://buyer.pinnacle-agency.example/mcp', roles: ['adcp:buying'], profiles: { adcp: { onboarding } } }],
  });
  assert.equal(validate(record({ mode: 'open', interest: { supported: true } })), true, JSON.stringify(validate.errors));
  assert.equal(validate(record({ mode: 'open' })), true, JSON.stringify(validate.errors));
  assert.equal(validate(record({ mode: 'open', interest: {} })), false);
  assert.equal(validate(record({ mode: 'open', interest: { supported: 'yes' } })), false);
});

test('the task is experimental, state-mutating and listed in the schema index', async () => {
  const tasks = (await loadSchema('/schemas/index.json')).schemas.protocol.tasks['register-interest'];
  assert.equal(tasks.request.$ref, REQUEST);
  assert.equal(tasks.response.$ref, RESPONSE);
  const request = await loadSchema(REQUEST);
  assert.equal(request['x-status'], 'experimental');
  assert.equal((await loadSchema(RESPONSE))['x-status'], 'experimental');
  assert.equal(request['x-mutates-state'], true);
});

test('an agent that serves only register_interest has a valid capabilities response with no protocol', async () => {
  const validate = await compile('/schemas/protocol/get-adcp-capabilities-response.json');
  const page = fs.readFileSync(path.join(__dirname, '..', 'docs/protocol/register_interest.mdx'), 'utf8');
  const documented = [...page.matchAll(/```json[^\n]*\n([\s\S]*?)```/g)]
    .map(([, block]) => JSON.parse(block))
    .find((block) => 'supported_protocols' in block);
  assert.ok(documented, 'the task page has no capabilities example');
  assert.deepEqual(documented.supported_protocols, []);
  assert.equal('major_versions' in documented.adcp, false, '4.0 removed adcp.major_versions');
  assert.equal(validate(documented), true, JSON.stringify(validate.errors));
  const { supported_protocols: _omitted, ...rest } = documented;
  assert.equal(validate(rest), false, 'supported_protocols is not required');
  assert.equal(validate({ ...documented, supported_protocols: ['buying'] }), false);
});
