/**
 * Commercial terms are open in 4.0, and signed_fields lists the members
 * terms_digest covers (DR-0040, adcp#8756 kickoff 2026-12-09).
 *
 * Each invalid vector is the baseline plus one change and fails for exactly
 * one reason: the schema or the reference checker in helpers/terms-digest.cjs.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it, before } = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { signedFieldsFaults, termsDigest } = require('./helpers/terms-digest.cjs');

const SCHEMAS = path.join(__dirname, '..', 'static', 'schemas', 'source');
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

const valid = (terms) => validate(terms) && signedFieldsFaults(terms).length === 0;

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

describe('signed_fields vectors', () => {
  it('baseline is valid', () => {
    assert.equal(validate(baseline()), true, JSON.stringify(validate.errors));
    assert.deepEqual(signedFieldsFaults(baseline()), []);
  });

  it('terms without signed_fields are valid, and every member is signed', () => {
    assert.equal(valid(unsigned()), true);
  });

  const invalid = {
    'omits a member the schema requires (purchases)': (t) => { t.signed_fields = ['brand', 'end_time', 'start_time', 'total_budget']; },
    'names itself': (t) => { t.signed_fields = ['brand', 'end_time', 'purchases', 'signed_fields', 'start_time', 'total_budget']; },
    'repeats a name': (t) => { t.signed_fields = ['brand', 'end_time', 'purchases', 'start_time', 'start_time', 'total_budget']; },
    'names a member the terms do not carry': (t) => { t.signed_fields = ['brand', 'end_time', 'pacing', 'purchases', 'start_time', 'total_budget']; },
    'is not sorted': (t) => { t.signed_fields = ['brand', 'purchases', 'end_time', 'start_time', 'total_budget']; },
  };
  for (const [name, mutate] of Object.entries(invalid)) {
    it(`rejects signed_fields that ${name}`, () => {
      const terms = baseline();
      mutate(terms);
      const schemaOk = validate(terms);
      const faults = signedFieldsFaults(terms);
      assert.equal(schemaOk && faults.length === 0, false);
      assert.equal(Number(!schemaOk) + Number(faults.length > 0), 1, 'exactly one layer refuses it');
    });
  }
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
