'use strict';

/**
 * cancellation_policy on compact products and accepted purchases (#9736):
 * replays static/compliance/source/test-vectors/cancellation-policy/vectors.json
 * through the reference grader, and checks where the schemas accept the policy.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it, before } = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { gradeSnapshot, gradeCancellation, gradePurchase } = require('./helpers/cancellation-policy-grader.cjs');

const ROOT = path.join(__dirname, '..');
const SCHEMAS = path.join(ROOT, 'static/schemas/source');
const readSchema = (uri) => JSON.parse(fs.readFileSync(path.join(SCHEMAS, uri.replace(/^\/schemas\//, '')), 'utf8'));
const vectors = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'static/compliance/source/test-vectors/cancellation-policy/vectors.json'), 'utf8'),
);

const validators = {};
function check(uri, value) {
  const valid = validators[uri](value);
  return { valid, errors: JSON.stringify(validators[uri].errors) };
}

before(async () => {
  const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async (uri) => readSchema(uri) });
  addFormats(ajv);
  for (const uri of [
    '/schemas/core/cancellation-policy.json',
    '/schemas/core/canonical-product.json',
    '/schemas/media-buy/commercial-terms.json',
    '/schemas/media-buy/product-fields.json',
  ]) {
    validators[uri] = await ajv.compileAsync({ $ref: uri });
  }
});

describe('snapshot vectors', () => {
  for (const vector of vectors.snapshot_vectors) {
    it(vector.id, () => {
      assert.deepEqual(gradeSnapshot(vector), vector.expected.violations, vector.name);
      for (const product of [vector.product_at_acceptance, vector.product_now].filter(Boolean)) {
        const result = check('/schemas/core/canonical-product.json', product);
        assert.equal(result.valid, true, result.errors);
      }
      const terms = check('/schemas/media-buy/commercial-terms.json', vector.commercial_terms);
      assert.equal(terms.valid, true, terms.errors);
    });
  }
});

describe('cancellation vectors', () => {
  for (const vector of vectors.cancellation_vectors) {
    it(vector.id, () => {
      assert.deepEqual(gradeCancellation(vector), vector.expected, vector.name);
      if (!vector.purchase.cancellation_policy) return;
      const policy = check('/schemas/core/cancellation-policy.json', vector.purchase.cancellation_policy);
      assert.equal(policy.valid, true, policy.errors);
    });
  }
});

describe('purchase vectors', () => {
  for (const vector of vectors.purchase_vectors) {
    it(vector.id, () => assert.deepEqual(gradePurchase(vector.purchase), vector.expected.violations, vector.name));
  }
});

it('every violation code is exercised by a vector', () => {
  const used = [...vectors.snapshot_vectors, ...vectors.purchase_vectors].flatMap((v) => v.expected.violations);
  assert.deepEqual([...new Set(used)].sort(), Object.keys(vectors.violation_codes).sort());
});

describe('schema', () => {
  const policy = vectors.snapshot_vectors[0].commercial_terms.purchases[0].cancellation_policy;
  const valid = (value) => check('/schemas/core/cancellation-policy.json', value).valid;
  const window = { start: '2027-01-01T00:00:00Z', end: '2027-03-31T23:59:59Z' };

  it('bounds max_share to a fraction', () => {
    for (const share of [0, 0.25, 1]) assert.equal(valid({ ...policy, max_share: share }), true);
    for (const share of [-0.1, 1.1, '0.25']) assert.equal(valid({ ...policy, max_share: share }), false);
  });

  it('requires a window, an amount and a share on every dated share', () => {
    const entry = { window, amount: 1000000, max_share: 0.25 };
    const shares = (dated) => valid({ ...policy, max_share: 0.5, dated_shares: dated });
    assert.equal(shares([entry]), true);
    assert.equal(shares([]), false);
    for (const key of Object.keys(entry)) {
      const { [key]: _omitted, ...rest } = entry;
      assert.equal(shares([rest]), false, key);
    }
  });

  it('requires max_share beside dated_shares', () => {
    const dated_shares = [{ window, amount: 1000000, max_share: 0.25 }];
    assert.equal(valid({ ...policy, dated_shares }), false);
  });

  it('keeps dated_shares and canceled_amount off the compact product, whose budget is not known', () => {
    const dated = { ...policy, max_share: 0.5, dated_shares: [{ window, amount: 1000000, max_share: 0.25 }] };
    const product = (cancellation_policy) => check('/schemas/core/canonical-product.json', {
      product_id: 'homepage_takeover', name: 'Homepage takeover', cancellation_policy,
    }).valid;
    assert.equal(product({ ...policy, max_share: 0.5 }), true);
    assert.equal(product(dated), false);
    assert.equal(product({ ...policy, max_share: 0.5, canceled_amount: 0 }), false);
  });

  it('keeps notice_period and cancellation_fee required beside the shares', () => {
    assert.equal(valid({ max_share: 0.25 }), false);
  });

  it('lets list_products request the policy', () => {
    const fields = (value) => check('/schemas/media-buy/product-fields.json', value);
    assert.ok(fields(['cancellation_policy']).valid, fields(['cancellation_policy']).errors);
    assert.ok(!fields(['cancellation_policies']).valid);
  });

  it('gives percent_remaining one definition', () => {
    const { type, rate } = readSchema('/schemas/core/cancellation-policy.json').properties.cancellation_fee.properties;
    assert.match(type.description, /remaining committed spend/);
    assert.match(rate.description, /remaining committed spend/);
    assert.doesNotMatch(JSON.stringify([type, rate]), /uncommitted/);
  });
});
