'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const yaml = require('js-yaml');
const { lint, lintDoc } = require('../scripts/lint-storyboard-fixture-resolution.cjs');

function rules(source) {
  return lintDoc(yaml.load(source)).map((violation) => violation.rule);
}

test('source tree passes fixture-resolution lint', () => {
  assert.deepEqual(lint(), []);
});

test('legacy fixture blocks remain valid without resolution metadata', () => {
  assert.deepEqual(rules(`
fixtures:
  products:
    - product_id: legacy
      delivery_type: non_guaranteed
`), []);
});

test('valid product and product-scoped pricing discovery passes', () => {
  assert.deepEqual(rules(`
fixtures:
  products:
    - product_id: display
      delivery_type: non_guaranteed
  pricing_options:
    - product_id: display
      pricing_option_id: cpm
      pricing_model: cpm
fixture_resolution:
  products:
    - handle: display
      strategies: [seed, discover]
      match:
        - { path: /delivery_type, operator: equals, value: non_guaranteed }
        - path: /channels
          operator: contains_all
          value: [display]
        - path: /format_options
          operator: any_match
          where:
            - { path: /format_kind, operator: equals, value: image }
  pricing_options:
    - product_handle: display
      handle: cpm
      strategies: [seed, discover]
      match:
        - { path: /pricing_model, operator: equals, value: cpm }
        - { path: /floor_price, operator: present }
`), []);
});

test('dangling and duplicate handles are rejected', () => {
  assert.deepEqual(rules(`
fixtures:
  products:
    - { product_id: real }
fixture_resolution:
  products:
    - { handle: missing, strategies: [seed] }
    - { handle: missing, strategies: [seed] }
`), ['dangling_handle', 'dangling_handle', 'duplicate_handle']);
});

test('discover requires valid non-empty match rules', () => {
  assert.deepEqual(rules(`
fixtures:
  products:
    - { product_id: p }
fixture_resolution:
  products:
    - handle: p
      strategies: [discover]
      match:
        - { path: delivery_type, operator: equals, value: non_guaranteed }
        - { path: /channels, operator: contains_all, value: display }
        - { path: /x, operator: unknown, value: x }
`), ['match_path', 'contains_all_value', 'match_operator']);
});

test('malformed strategy shape is reported without throwing', () => {
  assert.deepEqual(rules(`
fixtures:
  products:
    - { product_id: p }
fixture_resolution:
  products:
    - { handle: p, strategies: 42 }
`), ['strategies']);
});

test('strategy eligibility follows the entity lifecycle contract', () => {
  assert.deepEqual(rules(`
fixtures:
  plans:
    - { plan_id: plan }
fixture_resolution:
  plans:
    - handle: plan
      strategies: [discover, construct]
      match:
        - { path: /plan_id, operator: present }
`), ['discover_unsupported_type', 'construct_unsupported_type']);
});

test('creative formats cannot opt into discovery without a deterministic contract', () => {
  assert.deepEqual(rules(`
fixtures:
  creative_formats:
    - { format_id: display }
fixture_resolution:
  creative_formats:
    - handle: display
      strategies: [discover]
      match:
        - { path: /format_id, operator: equals, value: display }
`), ['discover_unsupported_type']);
});

test('pricing handles are scoped by their parent product', () => {
  assert.deepEqual(rules(`
fixtures:
  pricing_options:
    - { product_id: a, pricing_option_id: cpm }
    - { product_id: b, pricing_option_id: cpm }
fixture_resolution:
  pricing_options:
    - product_handle: a
      handle: cpm
      strategies: [seed]
    - product_handle: b
      handle: cpm
      strategies: [seed]
`), []);
});

test('a discoverable handle cannot be asserted as a validation literal', () => {
  const doc = (strategies) => `
fixtures:
  products:
    - { product_id: lifecycle_video }
  pricing_options:
    - { product_id: lifecycle_video, pricing_option_id: video_cpm }
fixture_resolution:
  products:
    - handle: lifecycle_video
      strategies: ${strategies}
      match:
        - { path: /delivery_type, operator: equals, value: non_guaranteed }
  pricing_options:
    - product_handle: lifecycle_video
      handle: video_cpm
      strategies: ${strategies}
      match:
        - { path: /currency, operator: equals, value: USD }
phases:
  - id: discover
    steps:
      - id: list
        sample_request:
          criteria:
            product_ids: [lifecycle_video]
        validations:
          - { check: field_value, path: "products[0].product_id", value: lifecycle_video }
          - check: field_contains
            path: "products[0].pricing_options[*]"
            value: { pricing_option_id: video_cpm }
          - { check: field_value, path: "outcome", allowed_values: [listed, lifecycle_video] }
          - { check: field_equals_context, path: "products[0].product_id", context_key: bound_product_id }
`;
  // Request literals are fine: x-entity substitution rewrites them.
  assert.deepEqual(rules(doc('[seed, discover]')), [
    'literal_handle_validation',
    'literal_handle_validation',
    'literal_handle_validation',
  ]);
  // A seed-only fixture keeps its authored literal, so the check stays valid.
  assert.deepEqual(rules(doc('[seed]').replace(/      match:\n.*\n/g, '')), []);
});

function collectionDoc(value) {
  return { fixtures: { products: [{ product_id: 'p' }] }, fixture_resolution: {
    products: [{ handle: 'p', strategies: ['discover'], match: [{ path: '', operator: 'collection_selection_satisfies', value }] }],
  } };
}
test('merged collection predicate accepts root pointer and authored optional defaults', () => {
  for (const collection_targeting of ['fixed', 'selectable', 'any']) {
    assert.deepEqual(lintDoc(collectionDoc({ collection_targeting })), []);
    assert.deepEqual(lintDoc(collectionDoc({ collection_targeting, minimum_pairs: 2, require_cross_publisher_collection: true })), []);
  }
});
test('collection operand rejects obsolete aliases and invalid closed values', () => {
  for (const value of [{ mode: 'fixed' }, { collection_targeting: 'fixed', require_external_owner: true },
    { collection_targeting: 'fixed', minimum_pairs: 0 }, { collection_targeting: 'fixed', minimum_pairs: '2' },
    { collection_targeting: 'any', require_cross_publisher_collection: 'true' }, { collection_targeting: 'unknown' }]) {
    assert.ok(lintDoc(collectionDoc(value)).some(v => v.rule === 'collection_selection_value'));
  }
});

function accountStoryboard(edit = () => {}) {
  const doc = {
    requires: ['fixture_account_resolution_runner'],
    fixtures: {
      accounts: [{
        account_id: 'acct_sandbox',
        fixture: {
          brand: { domain: 'acmeoutdoor.example' },
          operator: 'pinnacle-agency.example',
          billing: 'operator',
          status: 'active',
          sandbox: true,
        },
      }],
    },
    account_resolution: [{
      handle: 'acct_sandbox',
      strategies: ['seed', 'discover', 'construct'],
      match: [{ path: '/sandbox', operator: 'equals', value: true }],
    }],
    phases: [{ steps: [{ task: 'create_media_buy', sample_request: { brand: { domain: 'acmeoutdoor.example' } } }] }],
  };
  edit(doc, doc.account_resolution[0], doc.fixtures.accounts[0].fixture);
  return lintDoc(doc).map((violation) => violation.rule);
}

test('a sandbox account may be discovered and constructed', () => {
  assert.deepEqual(accountStoryboard(), []);
});

test('account entries belong under account_resolution', () => {
  // Older runners drop a storyboard with an unknown fixture_resolution type.
  assert.deepEqual(accountStoryboard((doc) => {
    doc.fixture_resolution = { accounts: doc.account_resolution };
    delete doc.account_resolution;
  }), ['accounts_use_account_resolution']);
  assert.deepEqual(accountStoryboard((doc) => { doc.account_resolution = { accounts: [] }; }), ['type_shape']);
  assert.deepEqual(accountStoryboard((doc, entry) => { entry.handle = 'acct_other'; }), ['dangling_handle']);
});

test('account discovery and construction are limited to active sandbox accounts', () => {
  for (const strategies of [['seed', 'discover'], ['seed', 'construct']]) {
    const withStrategies = (edit) => accountStoryboard((doc, entry, fixture) => {
      entry.strategies = strategies;
      if (!strategies.includes('discover')) delete entry.match;
      edit(fixture);
    });
    assert.deepEqual(withStrategies((fixture) => { fixture.sandbox = false; }), ['account_sandbox_only']);
    assert.deepEqual(withStrategies((fixture) => { delete fixture.sandbox; }), ['account_sandbox_only']);
    assert.deepEqual(withStrategies((fixture) => { fixture.status = 'suspended'; }), ['account_active_only']);
    assert.deepEqual(withStrategies((fixture) => { delete fixture.status; }), []);
  }
});

test('a seed-only account keeps the earlier contract', () => {
  assert.deepEqual(accountStoryboard((doc, entry, fixture) => {
    delete doc.requires;
    delete entry.match;
    entry.strategies = ['seed'];
    fixture.sandbox = false;
  }), []);
});

test('account resolution declares runner support before the controller gate', () => {
  assert.deepEqual(accountStoryboard((doc) => { delete doc.requires; }), ['account_runner_requirement']);
  assert.deepEqual(accountStoryboard((doc) => { doc.requires.unshift('controller'); }), ['account_runner_requirement_order']);
  assert.deepEqual(accountStoryboard((doc) => { doc.requires.push('controller'); }), []);
  assert.deepEqual(accountStoryboard((doc) => { doc.requires.push('multi_agent'); }), ['account_multi_agent']);
  assert.deepEqual(accountStoryboard((doc) => { doc.default_agent = 'sales'; }), ['account_multi_agent']);
  assert.deepEqual(accountStoryboard((doc) => { doc.phases[0].steps[0].agent = 'sales'; }), ['account_multi_agent']);
});

test('account match rules pin sandbox and leave brand to the runner', () => {
  assert.deepEqual(accountStoryboard((doc, entry) => {
    entry.match = [{ path: '/account_id', operator: 'present' }];
  }), ['account_match_sandbox']);
  for (const clause of [
    { path: '/brand/domain', operator: 'equals', value: 'acmeoutdoor.example' },
    { path: '/brand', operator: 'present' },
  ]) {
    assert.deepEqual(accountStoryboard((doc, entry) => { entry.match.push(clause); }), ['account_match_brand']);
  }
});

test('discovery comes before construction', () => {
  assert.deepEqual(accountStoryboard((doc, entry) => {
    entry.strategies = ['seed', 'construct', 'discover'];
  }), ['account_strategy_order']);
});

test('account construction needs the provisioning inputs', () => {
  for (const field of ['operator', 'billing']) {
    assert.deepEqual(accountStoryboard((doc, entry, fixture) => { delete fixture[field]; }), ['account_construct_inputs']);
  }
});

test('a constructible handle cannot be asserted as a validation literal', () => {
  assert.deepEqual(accountStoryboard((doc, entry) => {
    entry.strategies = ['seed', 'construct'];
    delete entry.match;
    doc.phases[0].steps[0].validations = [{ check: 'field_value', path: 'account_id', value: 'acct_sandbox' }];
  }), ['literal_handle_validation']);
});
