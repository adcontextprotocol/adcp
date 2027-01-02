/**
 * display_tag declares asset_source (adcontextprotocol/adcp#9368).
 *
 * The display_html reference projection and
 * static/test-vectors/html-markup-legacy-projection.json map display_html to
 * display_tag with asset_source: "buyer_uploaded", but the canonical
 * display_tag schema defined no such parameter. It now declares an optional
 * asset_source whose only value is buyer_uploaded (the default): a display tag
 * is buyer-supplied markup, so no other production source applies.
 */
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { ensureBuiltSchemas, readBuiltSchema } = require('../scripts/built-schemas.cjs');

ensureBuiltSchemas();

const ROOT = path.join(__dirname, '..');
const SOURCE_SCHEMA_ROOT = path.join(ROOT, 'static', 'schemas', 'source');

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

const DISPLAY_TAG = '/schemas/formats/canonical/display_tag.json';
const DECLARATION = '/schemas/core/product-format-declaration.json';

function describeErrors(validate) {
  return (validate.errors || []).map(e => `${e.instancePath || '/'} ${e.message} (${e.schemaPath})`).join('; ');
}

async function check(params, expected, label) {
  for (const [uri, payload] of [
    [DISPLAY_TAG, params],
    [DECLARATION, { format_kind: 'display_tag', params }],
  ]) {
    const validate = await compile(uri);
    const ok = validate(payload);
    if (expected) assert.ok(ok, `${label} via ${uri}: expected accept, got ${describeErrors(validate)}`);
    else assert.equal(ok, false, `${label} via ${uri}: expected refuse, got accept`);
  }
}

const inlineMarkupOption = {
  width: 300,
  height: 250,
  slots: [{ asset_group_id: 'html_creative', asset_type: 'display_tag', required: true }],
  supported_delivery_types: ['inline_markup'],
};

test('display_tag declares asset_source with buyer_uploaded as its only value and default', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(SOURCE_SCHEMA_ROOT, 'formats', 'canonical', 'display_tag.json'), 'utf8'));
  const prop = schema.properties.asset_source;
  assert.ok(prop, 'display_tag.properties.asset_source is declared');
  assert.deepEqual(prop.enum, ['buyer_uploaded']);
  assert.equal(prop.default, 'buyer_uploaded');
  assert.ok(!(schema.required || []).includes('asset_source'), 'asset_source stays optional');
});

test('a display_tag option without asset_source stays valid', async () => {
  await check(inlineMarkupOption, true, 'inline-markup option, no asset_source');
  await check({}, true, 'bare display_tag params');
});

test('a display_tag option with asset_source buyer_uploaded is valid', async () => {
  await check({ ...inlineMarkupOption, asset_source: 'buyer_uploaded' }, true, 'inline-markup option + buyer_uploaded');
  await check({ asset_source: 'buyer_uploaded' }, true, 'bare params + buyer_uploaded');
});

test('a display_tag option with a seller- or agent-produced asset_source is refused', async () => {
  // Every production source on the shared axis that display_tag does not allow.
  const allowed = loadSchemaUri(DISPLAY_TAG).properties.asset_source.enum;
  const axis = loadSchemaUri('/schemas/core/canonical-projection-ref.json').properties.asset_source.enum;
  const refused = axis.filter((value) => !allowed.includes(value));
  assert.ok(refused.length > 0);
  for (const value of refused) {
    await check({ ...inlineMarkupOption, asset_source: value }, false, `asset_source ${value}`);
  }
});

test('every display_tag projection in html-markup-legacy-projection.json validates against display_tag', async () => {
  const vectors = JSON.parse(fs.readFileSync(path.join(ROOT, 'static', 'test-vectors', 'html-markup-legacy-projection.json'), 'utf8'));
  const projections = vectors.product_projection_vectors.filter(v => v.expected_v2.format_kind === 'display_tag');
  assert.ok(projections.some(v => v.expected_v2.params.asset_source === 'buyer_uploaded'), 'vector set still carries asset_source');
  for (const v of projections) {
    await check(v.expected_v2.params, true, `vector ${v.id}`);
  }
});
