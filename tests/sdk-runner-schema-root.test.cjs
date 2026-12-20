'use strict';

// The fixture-test SDK shim pins storyboard runs to this release's schemas in
// dist/schemas/<version>. It registers that root once per process instead of
// passing schemaRoot on every run (which re-verified ~760 files per run).
// These checks keep the pin: runs resolve and validate against the release
// root, and a caller-supplied schemaRoot still wins.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const testing = require('@adcp-protocol/fixture-test-sdk/testing');

const version = require('../package.json').version;
const releaseRoot = path.join(__dirname, '..', 'dist', 'schemas', version);
// The shim pins an exact SDK, so reading its loader's resolution directly is
// stable until a deliberate bump, and fails loudly then.
const sdkDir = path.dirname(require.resolve('@adcp/sdk/package.json', { paths: [path.join(__dirname, 'sdk-runner')] }));
const { resolveSchemaRoot } = require(path.join(sdkDir, 'dist', 'lib', 'validation', 'schema-loader.js'));

const tools = ['get_products'];
const storyboard = {
  id: 'shim_schema_root', version: '1.0.0', title: 'Shim schema root', category: 'test', summary: 's', narrative: 'n',
  agent: { interaction_model: '*' }, caller: { role: 'buyer_agent' },
  phases: [{ id: 'discovery', title: 'Discovery', steps: [{
    id: 'get_products', title: 'Get products', task: 'get_products', sample_request: { brief: 'display' },
    validations: [{ check: 'response_schema', description: 'Response matches the release schema' }],
  }] }],
};

async function run(products, options = {}) {
  const roots = [];
  const result = await testing.runStoryboard('https://seller.example/mcp', storyboard, {
    agentTools: tools,
    _profile: { tools, raw_capabilities: {} },
    _client: {
      resetContext() {},
      async getProducts(request) {
        roots.push(resolveSchemaRoot(version));
        return { success: true, data: { products, cache_scope: 'public', context: request.context } };
      },
    },
    ...options,
  });
  const schemaCheck = result.phases[0].steps[0].validations.find(validation => validation.check === 'response_schema');
  return { roots, schemaCheck };
}

test('runs validate responses against this release schema root', async () => {
  const valid = await run([]);
  assert.deepEqual(valid.roots, [releaseRoot]);
  assert.equal(valid.schemaCheck.passed, true);
  const invalid = await run('not-an-array');
  assert.deepEqual(invalid.roots, [releaseRoot]);
  assert.equal(invalid.schemaCheck.passed, false, 'the release schema still rejects a malformed response');
});

test('a caller-supplied schemaRoot takes precedence over the registered release root', async () => {
  const callerRoot = path.join(__dirname, '..', 'dist', 'schemas', '3.1.31');
  const { roots, schemaCheck } = await run([], { schemaRoot: callerRoot });
  assert.deepEqual(roots, [callerRoot]);
  assert.equal(schemaCheck.passed, true);
});
