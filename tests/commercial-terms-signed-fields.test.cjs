/**
 * Commercial terms are open in 4.0, and signed_fields lists the members
 * terms_digest covers (DR-0040, adcp#8756 kickoff 2026-12-09).
 *
 * The vectors live in static/compliance/source/test-vectors/signed-fields/.
 * Each invalid vector is the baseline plus one change and fails for exactly
 * one reason. The reasons come from the schema's errors and from the
 * reference checker in helpers/terms-digest.cjs; together they must name
 * exactly the vector's fault.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it, before } = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { definedMembers, signedFieldsFaults, termsDigest } = require('./helpers/terms-digest.cjs');

const SCHEMAS = path.join(__dirname, '..', 'static', 'schemas', 'source');
const VECTORS = JSON.parse(fs.readFileSync(
  path.join(__dirname, '..', 'static', 'compliance', 'source', 'test-vectors', 'signed-fields', 'vectors.json'),
  'utf8',
));
const readSchema = (uri) => JSON.parse(fs.readFileSync(path.join(SCHEMAS, uri.replace(/^\/schemas\//, '')), 'utf8'));

const unsigned = () => ({
  brand: { domain: 'buyer.example' },
  purchases: [{
    product_id: 'display-standard',
    pricing_option_id: 'fixed-cpm',
    pricing: { pricing_option_id: 'fixed-cpm', pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
    budget: 50000,
    start_time: '2026-11-01T00:00:00Z',
    end_time: '2026-11-08T00:00:00Z',
  }],
  start_time: '2026-11-01T00:00:00Z',
  end_time: '2026-11-08T00:00:00Z',
  total_budget: { amount: 50000, currency: 'USD' },
});

const baseline = () => ({
  ...unsigned(),
  signed_fields: ['brand', 'end_time', 'purchases', 'start_time', 'total_budget'],
});

let validate;
before(async () => {
  const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async (uri) => readSchema(uri) });
  addFormats(ajv);
  validate = await ajv.compileAsync(readSchema('/schemas/media-buy/commercial-terms.json'));
});


describe('the terms are open', () => {
  it('accepts a member no release defines, at the top level and inside a purchase', () => {
    const terms = baseline();
    terms.adcp_compliance_undefined_member = true;
    terms.purchases[0].adcp_compliance_undefined_member = true;
    assert.equal(validate(terms), true, JSON.stringify(validate.errors));
  });

  it('keeps the metric qualifier closed, because it is a join key', () => {
    assert.equal(readSchema('/schemas/core/canonical-metric-qualifier.json').additionalProperties, false);
  });
});

// A schema error on signed_fields, mapped by its schema path to the rule it
// enforces: a failed `contains` (and the per-item misses Ajv reports under it)
// is a required member left off, `items/not` is the list naming itself.
// Any other error becomes its own reason, so it breaks the single-fault check.
function schemaFault(error) {
  if (!error.schemaPath.startsWith('#/properties/signed_fields/')) return undefined;
  if (error.schemaPath.includes('/contains')) return 'omits_carried_defined_member';
  if (error.schemaPath.includes('/items/not')) return 'names_itself';
  if (error.keyword === 'uniqueItems') return 'repeats_name';
  return undefined;
}

function reasons(terms) {
  const found = new Set();
  if (!validate(terms)) {
    for (const error of validate.errors) {
      found.add(schemaFault(error) || `schema ${error.keyword} at ${error.instancePath || '/'}`);
    }
  }
  for (const fault of signedFieldsFaults(terms)) found.add(fault.code);
  return [...found];
}

function changedMembers(terms, base) {
  const names = new Set([...Object.keys(terms), ...Object.keys(base)]);
  return [...names].filter((name) => JSON.stringify(terms[name]) !== JSON.stringify(base[name]));
}

describe('signed_fields vectors', () => {
  const baseline = VECTORS.valid.find((vector) => vector.id === 'baseline').terms;

  for (const vector of VECTORS.valid) {
    it(`accepts ${vector.id} and reproduces its digest`, () => {
      assert.deepEqual(reasons(vector.terms), []);
      assert.equal(termsDigest(vector.terms), vector.terms_digest);
    });
  }

  it('the defined-member check reads the schema, so change_terms is a member this release defines', () => {
    assert.ok(definedMembers().includes('change_terms'));
    assert.ok(!definedMembers().includes('signed_fields'));
  });

  for (const vector of VECTORS.invalid) {
    it(`refuses ${vector.id} for exactly one reason: ${vector.fault}`, () => {
      assert.ok(vector.fault in VECTORS.faults, `${vector.fault} is a documented fault`);
      assert.equal(changedMembers(vector.terms, baseline).length, 1, 'one change from the baseline');
      assert.deepEqual(reasons(vector.terms), [vector.fault]);
    });
  }

  it('listing the carried member repairs change-terms-unlisted', () => {
    const terms = structuredClone(VECTORS.invalid.find((vector) => vector.id === 'change-terms-unlisted').terms);
    terms.signed_fields = [...terms.signed_fields, 'change_terms'].sort();
    assert.deepEqual(reasons(terms), []);
  });
});

describe('terms_digest over the signed members', () => {
  it('an unsigned member does not change the digest', () => {
    const terms = baseline();
    const digest = termsDigest(terms);
    terms.adcp_compliance_unsigned_member = { note: 'not a term' };
    assert.equal(termsDigest(terms), digest);
  });

  it('a member nested in a signed member changes the digest', () => {
    const terms = baseline();
    const digest = termsDigest(terms);
    terms.purchases[0].adcp_compliance_undefined_member = true;
    assert.notEqual(termsDigest(terms), digest);
  });

  it('dropping a name from signed_fields changes the digest', () => {
    const terms = baseline();
    const digest = termsDigest(terms);
    terms.signed_fields = terms.signed_fields.filter((name) => name !== 'total_budget');
    assert.notEqual(termsDigest(terms), digest);
  });

  it('without signed_fields the digest covers the whole value, as in 3.3', () => {
    const terms = unsigned();
    const before3 = termsDigest(terms);
    terms.pacing = 'even';
    assert.notEqual(termsDigest(terms), before3);
  });
});
