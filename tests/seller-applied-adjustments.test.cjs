/**
 * The record of changes a seller applied under seller-held change terms
 * (adcp#8660, DR-0040, experimental media_buy.seller_adjustment_allowances):
 * get_media_buys applied_adjustments[], the history and account change feed
 * term_id and reason, and the term_applied successor on list_proposals.
 * Each invalid vector is a valid one with one change, and fails for that
 * reason only.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it, before } = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const SCHEMAS = path.join(__dirname, '..', 'static', 'schemas', 'source');
const readSchema = (uri) => JSON.parse(fs.readFileSync(path.join(SCHEMAS, uri.replace(/^\/schemas\//, '').split('#')[0]), 'utf8'));

async function compile(uri) {
  const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async (ref) => readSchema(ref) });
  addFormats(ajv);
  return ajv.compileAsync(readSchema(uri));
}

const budget = () => ({
  adjustment_id: 'adj_mb_a_0003',
  term_id: 'release_budget_1',
  revision: 6,
  accepted_proposal_id: 'prop_accepted_mb_a_0006',
  applied_at: '2026-11-12T09:30:00Z',
  reason: 'forecast_shortfall',
  purchase_index: 0,
  action: 'decrease_budget',
  previous_value: 5000,
  value: 4600,
});
const goal = () => ({ ...budget(), term_id: 'goal_1', action: 'update_impression_goal', previous_value: 1000000, value: 900000 });
const flight = () => ({
  ...budget(),
  term_id: 'shift_flight_1',
  action: 'update_flight_dates',
  previous_value: { start_time: '2026-11-01T00:00:00Z', end_time: '2026-11-30T00:00:00Z' },
  value: { start_time: '2026-11-03T00:00:00Z', end_time: '2026-12-02T00:00:00Z' },
});
const overlay = (id) => ({ collection_selection: { mode: 'selected', collections: [{ publisher_domain: 'network.example', collection_ids: [id] }] } });
const alternate = () => ({
  ...budget(),
  term_id: 'line_alternates_1',
  purchase_index: 1,
  action: 'update_targeting',
  previous_value: overlay('quiz_night'),
  value: overlay('evening_news_6p'),
  alternate_index: 1,
  skipped_alternates: [{ alternate_index: 0, reason: 'preempted' }],
});

describe('applied-seller-adjustment.json', () => {
  let validate;
  before(async () => { validate = await compile('/schemas/core/applied-seller-adjustment.json'); });

  for (const [name, build] of Object.entries({ budget, goal, flight, alternate })) {
    it(`accepts a ${name} record`, () => assert.equal(validate(build()), true, JSON.stringify(validate.errors)));
  }
  it('accepts a targeting record with no skipped alternates', () => {
    const record = alternate();
    delete record.skipped_alternates;
    assert.equal(validate(record), true, JSON.stringify(validate.errors));
  });

  const cases = {
    'a record without accepted_proposal_id': () => { const r = budget(); delete r.accepted_proposal_id; return r; },
    'a record without reason': () => { const r = budget(); delete r.reason; return r; },
    'a reason that is not a code': () => ({ ...budget(), reason: 'Forecast shortfall' }),
    'an action a seller-held term does not take': () => ({ ...budget(), action: 'increase_budget' }),
    'a budget record with an object value': () => ({ ...budget(), value: { amount: 4600, currency: 'USD' } }),
    'a flight record without end_time': () => ({ ...flight(), value: { start_time: '2026-11-03T00:00:00Z' } }),
    'a targeting record without alternate_index': () => { const r = alternate(); delete r.alternate_index; delete r.skipped_alternates; return r; },
    'a targeting record with a non-object value': () => ({ ...alternate(), value: 'evening_news_6p' }),
    'a budget record with alternate_index': () => ({ ...budget(), alternate_index: 0 }),
    'a budget record with skipped_alternates': () => ({ ...budget(), skipped_alternates: [{ alternate_index: 0, reason: 'preempted' }] }),
  };
  for (const [name, build] of Object.entries(cases)) {
    it(`rejects ${name}`, () => assert.equal(validate(build()), false));
  }
});

describe('get_media_buys history entries', () => {
  let validate;
  before(async () => {
    const response = readSchema('/schemas/media-buy/get-media-buys-response.json');
    const entry = response.properties.media_buys.items.properties.history.items;
    const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async (ref) => readSchema(ref) });
    addFormats(ajv);
    validate = await ajv.compileAsync({ $id: '/schemas/test/history-entry.json', ...entry });
  });
  const applied = () => ({
    revision: 6,
    timestamp: '2026-11-12T09:30:00Z',
    action: 'updated_budget',
    origin: { kind: 'seller_system' },
    term_id: 'release_budget_1',
    reason: 'forecast_shortfall',
    summary: 'Released 400 USD the seller forecast it could not deliver',
  });

  it('accepts an entry for a change under a seller-held term', () => {
    assert.equal(validate(applied()), true, JSON.stringify(validate.errors));
  });
  it('accepts a seller_operator origin', () => {
    assert.equal(validate({ ...applied(), origin: { kind: 'seller_operator' } }), true, JSON.stringify(validate.errors));
  });
  it('rejects a term_id without reason', () => {
    const entry = applied();
    delete entry.reason;
    assert.equal(validate(entry), false);
  });
  it('rejects a term_id without origin', () => {
    const entry = applied();
    delete entry.origin;
    assert.equal(validate(entry), false);
  });
  it('rejects a term_id with an AdCP origin', () => {
    assert.equal(validate({ ...applied(), origin: { kind: 'adcp' } }), false);
  });
});

describe('get_media_buys applied_adjustments', () => {
  let validate;
  before(async () => { validate = await compile('/schemas/media-buy/get-media-buys-response.json'); });
  const response = (extra) => ({
    adcp_version: '4.0',
    status: 'completed',
    media_buys: [{
      media_buy_id: 'mb_a',
      status: 'active',
      currency: 'USD',
      total_budget: 4600,
      confirmed_at: '2026-10-01T00:00:00Z',
      revision: 6,
      packages: [],
      ...extra,
    }],
  });

  it('accepts a buy with an applied adjustment', () => {
    assert.equal(validate(response({ applied_adjustments: [budget()] })), true, JSON.stringify(validate.errors));
  });
  it('rejects an empty list, which is omitted instead', () => {
    assert.equal(validate(response({ applied_adjustments: [] })), false);
  });
});

describe('account change records', () => {
  let validate;
  before(async () => { validate = await compile('/schemas/core/account-change.json'); });
  const change = () => ({
    change_id: 'chg_01K38G7X8ZGX9T4F1Q5W6Y2M3N',
    recorded_at: '2026-11-12T09:30:01Z',
    resource: { type: 'media_buy', account_id: 'acc_example', resource_id: 'mb_a' },
    action: 'updated',
    origin: { kind: 'seller_system' },
    resource_revision: 6,
    term_id: 'release_budget_1',
    reason: 'forecast_shortfall',
    repair: { task: 'get_media_buys' },
  });

  it('accepts a change applied under a seller-held term', () => {
    assert.equal(validate(change()), true, JSON.stringify(validate.errors));
  });
  it('rejects a term_id without reason', () => {
    const record = change();
    delete record.reason;
    assert.equal(validate(record), false);
  });
  it('rejects a term_id with a connected-platform origin', () => {
    assert.equal(validate({ ...change(), origin: { kind: 'connected_platform' } }), false);
  });
  it('rejects a term_id on a resource other than a media buy', () => {
    assert.equal(validate({ ...change(), resource: { ...change().resource, type: 'package' } }), false);
  });
});

describe('the accepted successor on list_proposals', () => {
  let validateListed;
  let validateWebhook;
  before(async () => {
    [validateListed, validateWebhook] = await Promise.all([
      compile('/schemas/media-buy/list-proposals-response.json'),
      compile('/schemas/core/proposal-offered-webhook.json'),
    ]);
  });
  const successor = (overrides = {}) => ({
    proposal_id: 'prop_accepted_mb_a_0006',
    proposal_kind: 'media_buy_update',
    proposal_initiator: 'seller',
    parent_proposal_id: 'prop_accepted_mb_a_0005',
    media_buy_id: 'mb_a',
    base_media_buy_revision: 5,
    proposal_status: 'accepted',
    accepted_at: '2026-11-12T09:30:00Z',
    expires_at: '2026-11-12T09:30:00Z',
    name: 'Budget release under release_budget_1',
    commercial_terms: {
      brand: { domain: 'acme.example' },
      purchases: [{
        product_id: 'prod_video',
        pricing_option_id: 'po_cpm',
        pricing: { pricing_option_id: 'po_cpm', pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
        budget: 4600,
        start_time: '2026-11-01T00:00:00Z',
        end_time: '2026-11-30T00:00:00Z',
      }],
      start_time: '2026-11-01T00:00:00Z',
      end_time: '2026-11-30T00:00:00Z',
      cancellation_terms: { effective_at: '2026-11-20T00:00:00Z' },
    },
    terms_digest: 'sha256:Fy6Bo7wUa_FmXGJssc37kGyHNjzBiBZLB9rtVNz8I-E',
    ...overrides,
  });
  const row = (extra = {}, proposal = {}) => ({
    proposal: successor(proposal),
    disposition: 'accepted',
    disposition_changed_at: '2026-11-12T09:30:00Z',
    origin: 'seller_offer',
    offer_reason: 'term_applied',
    ...extra,
  });
  const listed = (entry) => ({ status: 'completed', outcome: 'listed', proposals: [entry], opportunities: [] });

  it('lists the successor accepted with offer_reason term_applied', () => {
    assert.equal(validateListed(listed(row())), true, JSON.stringify(validateListed.errors));
  });
  it('rejects a term_applied row listed available', () => {
    assert.equal(validateListed(listed(row({ disposition: 'available' }))), false);
  });
  it('rejects a term_applied cancellation', () => {
    assert.equal(validateListed(listed(row({}, { proposal_kind: 'media_buy_cancellation' }))), false);
  });
  it('rejects a term_applied proposal that is still committed', () => {
    assert.equal(validateListed(listed(row({}, { proposal_status: 'committed' }))), false);
  });
  it('never announces term_applied through proposal.offered', () => {
    const webhook = {
      idempotency_key: 'whk_01K2OFFER4EXAMPLE8Q7M5N3',
      notification_id: 'prop_offer_mb_a_0007',
      notification_type: 'proposal.offered',
      fired_at: '2026-10-20T14:01:00Z',
      subscriber_id: 'buyer-primary',
      account_id: 'acc_example',
      media_buy_id: 'mb_a',
      proposal_id: 'prop_offer_mb_a_0007',
      expires_at: '2026-10-24T17:00:00Z',
      offer_reason: 'under_delivery',
    };
    assert.equal(validateWebhook(webhook), true, JSON.stringify(validateWebhook.errors));
    assert.equal(validateWebhook({ ...webhook, offer_reason: 'term_applied' }), false);
  });
});

it('documents the record in the negotiation guide and get_media_buys', () => {
  const doc = (...parts) => fs.readFileSync(path.join(__dirname, '..', 'docs', ...parts), 'utf8');
  const guide = doc('media-buy', 'product-discovery', 'proposal-negotiation.mdx');
  const section = guide.slice(guide.indexOf('## Seller-held change terms (experimental)'), guide.indexOf('## Seller implementation'));
  for (const marker of ['`offer_reason: "term_applied"`', '**is appended to `applied_adjustments[]`**', '**is recorded on its revision history entry**']) {
    assert.ok(section.includes(marker), marker);
  }
  assert.match(doc('media-buy', 'task-reference', 'get_media_buys.mdx'), /^\| `applied_adjustments` \|/m);
  assert.match(doc('media-buy', 'task-reference', 'get_media_buys.mdx'), /^\| `term_id` \| No \|/m);
});

describe('media_buy.allowance_applied', () => {
  let validate;
  before(async () => { validate = await compile('/schemas/core/allowance-applied-webhook.json'); });
  const fire = () => ({
    idempotency_key: 'whk_01K2ALLOWANCE4EXAMPLE8Q7',
    notification_id: 'adj_mb_a_0003',
    notification_type: 'media_buy.allowance_applied',
    fired_at: '2026-11-12T09:30:00Z',
    subscriber_id: 'buyer-primary',
    account_id: 'acc_example',
    media_buy_id: 'mb_a',
    adjustment_id: 'adj_mb_a_0003',
    term_id: 'release_budget_1',
    revision: 6,
    reason: 'forecast_shortfall',
    action: 'decrease_budget',
  });

  it('accepts an identifiers-only fire', () => {
    assert.equal(validate(fire()), true, JSON.stringify(validate.errors));
  });
  const cases = {
    'a fire without adjustment_id': () => { const f = fire(); delete f.adjustment_id; return f; },
    'a fire without term_id': () => { const f = fire(); delete f.term_id; return f; },
    'another notification type': () => ({ ...fire(), notification_type: 'proposal.offered' }),
    'an action a seller-held term does not take': () => ({ ...fire(), action: 'increase_budget' }),
    'a fire that carries the new value': () => ({ ...fire(), value: 4600 }),
    'a fire that carries the previous value': () => ({ ...fire(), previous_value: 5000 }),
  };
  for (const [name, build] of Object.entries(cases)) {
    it(`rejects ${name}`, () => assert.equal(validate(build()), false));
  }

  it('is an account-anchored type a buyer can subscribe to', () => {
    const type = readSchema('/schemas/enums/notification-type.json');
    assert.ok(type.enum.includes('media_buy.allowance_applied'));
    const description = type.enumDescriptions['media_buy.allowance_applied'];
    for (const marker of ['**anchor**: account', '**notification_id**: `adjustment_id`', '**repair key**: `media_buy_id` via `get_media_buys`', '**classification**: invalidation']) {
      assert.ok(description.includes(marker), marker);
    }
    const config = readSchema('/schemas/core/notification-config.json');
    assert.ok(JSON.stringify(config).includes('"media_buy.allowance_applied"'));
    const agentConfig = readSchema('/schemas/core/agent-notification-config.json');
    assert.ok(JSON.stringify(agentConfig).includes('"media_buy.allowance_applied"'));
  });
});
