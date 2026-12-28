'use strict';

/**
 * Field selection (#9820): replays
 * static/compliance/source/test-vectors/field-selection/vectors.json through
 * its request schema, and checks that every field-selection list is an open
 * list of property names whose description names the schema it selects from.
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

describe('field-selection lists', () => {
  const lists = [
    ['media-buy/product-fields.json', (s) => s],
    ['media-buy/get-products-request.json', (s) => s.properties.fields],
    ['creative/list-creatives-request.json', (s) => s.properties.fields],
    ['signals/get-signals-request.json', (s) => s.properties.fields],
    ['brand/get-brand-identity-request.json', (s) => s.properties.fields],
    ['brand/get-brand-identity-response.json', (s) => s.oneOf[0].properties.available_fields],
  ];
  for (const [file, pick] of lists) {
    it(`${file} names properties of an existing schema`, () => {
      const list = pick(readSchema(file));
      assert.equal(list.items.$ref, '/schemas/core/property-name.json');
      const target = list.description.match(/\/schemas\/[a-z0-9/-]+\.json/);
      assert.ok(target, `${file} names no target schema`);
      assert.ok(fs.existsSync(path.join(SCHEMAS, target[0].replace(/^\/schemas\//, ''))), target[0]);
    });
  }
});
