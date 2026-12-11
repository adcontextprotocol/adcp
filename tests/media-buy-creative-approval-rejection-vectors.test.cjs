/**
 * Validates the get_media_buys creative rejection vector in
 * static/test-vectors/media-buy/creative-approval-rejection.json: a
 * completed read in which one creative_approvals[] entry is rejected with a
 * rejection_reason. The generated task response must accept it through its
 * completed branch, and that branch's body must declare the package ID, the
 * creative ID and the seller's reason, so a consumer built from the
 * generated response keeps all three.
 */
const fs = require('node:fs');
const path = require('node:path');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { readSchemaFile } = require('../scripts/task-responses.cjs');

const VECTORS_PATH = path.join(__dirname, '..', 'static', 'test-vectors', 'media-buy', 'creative-approval-rejection.json');
const SCHEMA_BASE_DIR = path.join(__dirname, '..', 'static', 'schemas', 'source');

async function loadExternalSchema(uri) {
  if (!uri.startsWith('/schemas/')) throw new Error(`Cannot load external schema: ${uri}`);
  const schemaPath = path.resolve(SCHEMA_BASE_DIR, uri.replace('/schemas/', ''));
  if (!schemaPath.startsWith(SCHEMA_BASE_DIR + path.sep)) throw new Error(`Schema ref escapes base directory: ${uri}`);
  return readSchemaFile(schemaPath);
}

function resolvePath(obj, dottedPath) {
  const tokens = [];
  const re = /([^.\[\]]+)|\[(\d+)\]/g;
  let match;
  while ((match = re.exec(dottedPath)) !== null) tokens.push(match[1] !== undefined ? match[1] : Number(match[2]));
  return tokens.reduce((acc, tok) => (acc == null ? acc : acc[tok]), obj);
}

const data = JSON.parse(fs.readFileSync(VECTORS_PATH, 'utf8'));

describe('get_media_buys rejected creative approval vector', () => {
  let validate;
  let response;

  before(async () => {
    const ajv = new Ajv({ allErrors: true, strict: false, discriminator: true, loadSchema: loadExternalSchema });
    addFormats(ajv);
    response = await loadExternalSchema(data.schema);
    validate = await ajv.compileAsync(response);
  });

  it('the completed branch of the generated response declares package_id, creative_id and rejection_reason', async () => {
    assert.equal(data.schema, '/schemas/media-buy/get-media-buys-response.json');
    const completed = response.oneOf.find((branch) => branch.properties?.status?.const === 'completed');
    assert.ok(completed, 'the generated response has a completed branch');
    const bodyRef = (completed.allOf || []).map((member) => member.$ref).find(Boolean);
    assert.equal(bodyRef, '/schemas/media-buy/get-media-buys-completed.json');
    const body = await loadExternalSchema(bodyRef);
    const pkg = body.properties.media_buys.items.properties.packages.items;
    const approval = pkg.properties.creative_approvals.items;
    assert.ok(pkg.properties.package_id, 'packages[].package_id is declared');
    assert.ok(approval.properties.creative_id, 'creative_approvals[].creative_id is declared');
    assert.ok(approval.properties.rejection_reason, 'creative_approvals[].rejection_reason is declared');
    assert.ok(approval.required.includes('creative_id'), 'creative_approvals[].creative_id is required');
  });

  for (const vector of data.vectors) {
    describe(`vector: ${vector.id}`, () => {
      it('payload validates against get-media-buys-response.json', () => {
        const ok = validate(vector.payload);
        const errors = (validate.errors || []).map((err) => `${err.instancePath || 'root'}: ${err.message}`).join('; ');
        assert.ok(ok, `Schema validation failed: ${errors}`);
      });

      for (const { path: p, value } of vector.assertions) {
        it(`carries ${p}`, () => {
          assert.deepEqual(resolvePath(vector.payload, p), value);
        });
      }
    });
  }
});
