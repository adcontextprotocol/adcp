const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const SCHEMA_ROOT = path.join(__dirname, '../static/schemas/source');
const declaration = JSON.parse(
  fs.readFileSync(path.join(SCHEMA_ROOT, 'core/product-format-declaration.json'), 'utf8'),
);

// macro_resolution_capabilities is derived by the seller's platform when the
// product is published (adcp#9562). A client reads it and may only send back
// the value the read returned, or omit it.
test('macro_resolution_capabilities is read-only and states the write rule', () => {
  const field = declaration.properties.macro_resolution_capabilities;
  assert.equal(field.readOnly, true);
  assert.match(field.description, /MUST send the value the read returns/);
  assert.match(field.description, /INVALID_REQUEST/);
  assert.match(field.description, /error\.field/);
});

test('seller-authored fields on the declaration are not marked read-only', () => {
  const marked = Object.entries(declaration.properties)
    .filter(([, schema]) => schema.readOnly === true)
    .map(([name]) => name);
  assert.deepEqual(marked, ['macro_resolution_capabilities']);
});

test('the write rule is documented where a declaration is echoed back', () => {
  const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  assert.match(read('docs/creative/universal-macros.mdx'), /seller-derived and read-only/);
  assert.match(read('docs/creative/task-reference/build_creative.mdx'), /Derived fields on the option/);
});
