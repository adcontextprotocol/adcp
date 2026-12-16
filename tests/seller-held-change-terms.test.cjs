/**
 * Seller-held change terms (adcp#8660, DR-0040, experimental
 * media_buy.seller_adjustment_allowances). Each invalid vector is a valid
 * term with one change, and fails for that reason only.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it, before } = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const SCHEMAS = path.join(__dirname, '..', 'static', 'schemas', 'source');
const readSchema = (uri) => JSON.parse(fs.readFileSync(path.join(SCHEMAS, uri.replace(/^\/schemas\//, '')), 'utf8'));

const release = () => ({
  term_id: 'release_budget_1',
  holder: 'seller',
  purchase_index: 0,
  action: 'decrease_budget',
  constraints: { kind: 'budget', min_result_amount: { amount: 4000, currency: 'USD' } },
});
const shift = () => ({
  term_id: 'shift_flight_1',
  holder: 'seller',
  purchase_index: 0,
  action: 'update_flight_dates',
  constraints: { kind: 'flight', latest_result: '2026-12-03T00:00:00Z', minimum_notice: { interval: 24, unit: 'hours' } },
});
const goal = () => ({
  term_id: 'goal_1',
  holder: 'seller',
  purchase_index: 0,
  action: 'update_impression_goal',
  constraints: { kind: 'volume', min_result_impressions: 900000 },
});
const alternates = () => ({
  term_id: 'line_alternates_1',
  holder: 'seller',
  purchase_index: 1,
  action: 'update_targeting',
  constraints: {
    kind: 'alternates',
    alternates: [{
      label: 'Quiz Night',
      targeting_overlay: { collection_selection: { mode: 'selected', collections: [{ publisher_domain: 'network.example', collection_ids: ['quiz_night'] }] } },
    }],
  },
});
const buyerTerm = () => ({ term_id: 'pause_right', action: 'pause', service_mode: 'self_serve' });

let validate;
before(async () => {
  const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async (uri) => readSchema(uri) });
  addFormats(ajv);
  validate = await ajv.compileAsync(readSchema('/schemas/media-buy/change-term.json'));
});

describe('valid terms', () => {
  for (const [name, term] of Object.entries({ release, shift, goal, alternates, buyerTerm })) {
    it(name, () => assert.equal(validate(term()), true, JSON.stringify(validate.errors)));
  }
  it('a buyer-held term may narrow to one purchase', () => {
    assert.equal(validate({ ...buyerTerm(), holder: 'buyer', purchase_index: 2 }), true, JSON.stringify(validate.errors));
  });
});

describe('invalid terms', () => {
  const cases = {
    'a seller-held term without purchase_index': () => { const t = release(); delete t.purchase_index; return t; },
    'a seller-held term without constraints': () => { const t = release(); delete t.constraints; return t; },
    'a seller-held term with service_mode': () => ({ ...release(), service_mode: 'seller_managed' }),
    'a seller-held term with processing_sla': () => ({ ...release(), processing_sla: { completion_max: 'P1D' } }),
    'a seller-held action outside the four': () => ({ ...release(), action: 'increase_budget' }),
    'a budget release with a relative bound': () => ({ ...release(), constraints: { ...release().constraints, max_delta_percent: 20 } }),
    'a flight shift with no absolute bound': () => ({ ...shift(), constraints: { kind: 'flight', minimum_notice: { interval: 24, unit: 'hours' } } }),
    'a flight shift bounded by max_change': () => ({ ...shift(), constraints: { ...shift().constraints, max_change: { interval: 2, unit: 'days' } } }),
    'an impression goal with a ceiling': () => ({ ...goal(), constraints: { ...goal().constraints, max_result_impressions: 1200000 } }),
    'a buyer-held term with alternates': () => ({ ...buyerTerm(), action: 'update_targeting', constraints: alternates().constraints }),
    'a buyer-held term without service_mode': () => { const t = buyerTerm(); delete t.service_mode; return t; },
  };
  for (const [name, build] of Object.entries(cases)) {
    it(`rejects ${name}`, () => assert.equal(validate(build()), false));
  }
});

it('change_terms entries are keyed by holder, purchase_index and action', () => {
  const field = readSchema('/schemas/media-buy/commercial-terms.json').properties.change_terms;
  assert.deepEqual(field['x-adcp-validation'].unique_items, [{ key: ['holder', 'purchase_index', 'action'] }]);
});

describe('a cancellation proposal carries no seller-held terms', () => {
  const { termsDigest } = require('./helpers/terms-digest.cjs');
  const vectors = require('../static/compliance/source/test-vectors/definition-pins/vectors.json');
  let validateProposal;
  before(async () => {
    const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async (uri) => readSchema(uri.split('#')[0]) });
    addFormats(ajv);
    validateProposal = await ajv.compileAsync(readSchema('/schemas/core/canonical-proposal.json'));
  });
  const proposal = (kind, changeTerms) => {
    const { definition_pins: _pins, ...base } = vectors.collection_mutation_vector.commercial_terms;
    const terms = { ...base, change_terms: changeTerms };
    if (kind === 'media_buy_cancellation') terms.cancellation_terms = { effective_at: '2099-02-01T00:00:00Z' };
    return {
      proposal_id: 'prop_amend_1',
      proposal_kind: kind,
      proposal_status: 'draft',
      parent_proposal_id: 'prop_accepted_1',
      media_buy_id: 'mb_1',
      base_media_buy_revision: 1,
      name: 'Amendment',
      commercial_terms: terms,
      terms_digest: termsDigest(terms),
    };
  };
  it('accepts a cancellation with a buyer-held term', () => {
    const p = proposal('media_buy_cancellation', [buyerTerm()]);
    assert.equal(validateProposal(p), true, JSON.stringify(validateProposal.errors));
  });
  it('accepts an update with a seller-held term', () => {
    const p = proposal('media_buy_update', [release()]);
    assert.equal(validateProposal(p), true, JSON.stringify(validateProposal.errors));
  });
  it('rejects a cancellation with a seller-held term', () => {
    assert.equal(validateProposal(proposal('media_buy_cancellation', [release()])), false);
  });
});
