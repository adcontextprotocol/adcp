const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const requestSchema = JSON.parse(
  fs.readFileSync(
    path.join(
      __dirname,
      '../static/schemas/source/creative/list-creative-formats-request.json'
    ),
    'utf8'
  )
);

const formatSchema = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, '../static/schemas/source/core/format.json'),
    'utf8'
  )
);

test('4.0 removes the format-level build and pricing surface (#8377)', () => {
  assert.equal(requestSchema.properties.include_pricing, undefined);
  // account stays until #8757 retires list_creative_formats.
  assert.equal(requestSchema.properties.account['x-removed-in'], '4.0.0');
  assert.doesNotMatch(JSON.stringify(requestSchema.allOf), /include_pricing/);
  for (const field of ['input_format_ids', 'output_format_ids', 'pricing_options', 'canonical_parameters']) {
    assert.equal(formatSchema.properties[field], undefined, field);
  }
});
