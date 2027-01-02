'use strict';

/**
 * Typed identifiers (#6538): replays
 * static/compliance/source/test-vectors/identifier-types/vectors.json.
 *
 * Every vector gets the same verdict in every position that carries an
 * identifier (property, distribution, filter, downstream connection,
 * published-post author, attestation subject), so a value is checked against
 * its type whatever role the identified thing plays. Each invalid vector is
 * proved single-fault: it differs from its valid twin only at fault_at, and
 * every error Ajv reports for it points at fault_at.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it, before } = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const ROOT = path.join(__dirname, '..');
const SCHEMAS = path.join(ROOT, 'static/schemas/source');
const readSchema = (uri) => JSON.parse(fs.readFileSync(path.join(SCHEMAS, uri.replace(/^\/schemas\//, '').split('#')[0]), 'utf8'));
const { positions, vectors } = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'static/compliance/source/test-vectors/identifier-types/vectors.json'), 'utf8'),
);
const byId = new Map(vectors.map((vector) => [vector.id, vector]));

const validators = {};
before(async () => {
  const ajv = new Ajv({ allErrors: true, strict: false, discriminator: true, loadSchema: async (uri) => readSchema(uri) });
  addFormats(ajv);
  for (const { schema } of positions) validators[schema] ??= await ajv.compileAsync({ $ref: schema });
});

function place(template, identifier) {
  if (template === '$identifier') return identifier;
  if (Array.isArray(template)) return template.map((item) => place(item, identifier));
  if (template && typeof template === 'object') {
    return Object.fromEntries(Object.entries(template).map(([key, value]) => [key, place(value, identifier)]));
  }
  return template;
}

describe('identifier vectors in every position', () => {
  for (const vector of vectors) {
    for (const position of positions) {
      const expected = vector.valid || (vector.valid_in ?? []).includes(position.id);
      it(`${vector.id} is ${expected ? 'valid' : 'invalid'} as ${position.id}`, () => {
        const validate = validators[position.schema];
        const valid = validate(place(position.instance, vector.identifier));
        assert.equal(valid, expected, JSON.stringify(validate.errors));
      });
    }
  }
});

describe('invalid vectors are single-fault', () => {
  for (const vector of vectors.filter((v) => !v.valid)) {
    it(vector.id, () => {
      const twin = byId.get(vector.twin);
      assert.ok(twin?.valid, `${vector.id}: twin ${vector.twin} is a valid vector`);
      const field = vector.fault_at.slice(1);
      for (const key of new Set([...Object.keys(vector.identifier), ...Object.keys(twin.identifier)])) {
        if (key === field) assert.notEqual(vector.identifier[key], twin.identifier[key], `${vector.id} changes ${field}`);
        else assert.equal(vector.identifier[key], twin.identifier[key], `${vector.id} differs from its twin only at ${vector.fault_at}`);
      }
      const validate = validators['/schemas/core/identifier.json'];
      assert.equal(validate(vector.identifier), false);
      // An if/then failure also reports the `if` keyword at the root; every
      // other error must point at the faulty field.
      const misplaced = validate.errors.filter((e) => e.keyword !== 'if' && e.instancePath !== vector.fault_at);
      assert.deepEqual(misplaced, [], `${vector.id}: every error is at ${vector.fault_at}`);
    });
  }
});

describe('every core type with a pattern has a valid and an invalid vector', () => {
  it('covers each patterned type', () => {
    const identifier = readSchema('/schemas/core/identifier.json');
    const patterned = identifier.allOf.flatMap((branch) => {
      const type = branch.if.properties.type;
      return type.enum ?? [type.const];
    });
    for (const type of patterned) {
      const own = vectors.filter((v) => v.identifier.type === type);
      assert.ok(own.some((v) => v.valid), `${type} has a valid vector`);
      assert.ok(own.some((v) => !v.valid && v.fault_at === '/value'), `${type} has an invalid value vector`);
    }
  });

  it('cites a source for each pattern', () => {
    const identifier = readSchema('/schemas/core/identifier.json');
    for (const branch of identifier.allOf.filter((b) => !['domain', 'subdomain'].includes(b.if.properties.type.const))) {
      const source = (branch.$comment ?? '').split(/\s+/).find((word) => word.startsWith('https://')) ?? '';
      assert.match(source, /^https:\/\/(?:web\.archive\.org\/web\/\d{14}\/|github\.com\/[^/]+\/[^/]+\/blob\/[0-9a-f]{40}\/|www\.rfc-editor\.org\/rfc\/)/,
        `${JSON.stringify(branch.if.properties.type)} cites an archived or pinned source`);
    }
  });
});
