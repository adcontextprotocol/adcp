'use strict';

/**
 * Field selection (#9820): replays
 * static/compliance/source/test-vectors/field-selection/vectors.json through
 * its request schema. tests/lint-property-name-lists.test.cjs checks that
 * every list of property names names the schema it selects from.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it, before } = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const ROOT = path.join(__dirname, '..');
const SCHEMAS = path.join(ROOT, 'static/schemas/source');
const readSchema = (uri) => JSON.parse(fs.readFileSync(path.join(SCHEMAS, uri.replace(/^\/schemas\//, '')), 'utf8'));
const vectors = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'static/compliance/source/test-vectors/field-selection/vectors.json'), 'utf8'),
);

let validate;
before(async () => {
  const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async (uri) => readSchema(uri) });
  addFormats(ajv);
  validate = await ajv.compileAsync({ $ref: vectors.schema });
});

describe('field-selection vectors', () => {
  for (const vector of vectors.vectors) {
    it(vector.id, () => {
      assert.equal(validate(vector.request), vector.valid, JSON.stringify(validate.errors));
    });
  }
});
