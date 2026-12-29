#!/usr/bin/env node
/**
 * Tests for the storyboard controller-requires lint.
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const yaml = require('js-yaml');

const { RULE_MESSAGES, lint, lintDoc: lintParsed } = require('../scripts/lint-storyboard-controller-requires.cjs');
const fixtureLint = require('../scripts/lint-storyboard-fixture-resolution.cjs');

test('source tree passes the controller-requires lint', () => {
  const violations = lint();
  assert.deepEqual(
    violations,
    [],
    'storyboards set controller_seeding: true without requires: [controller]:\n' +
      violations.map((v) => `  ${v.file}`).join('\n'),
  );
});

function lintDoc(doc) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-requires-lint-'));
  fs.writeFileSync(path.join(tmp, 'temp.yaml'), doc);
  try {
    return lint(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('controller_seeding without requires — flagged', () => {
  const violations = lintDoc(`
id: temp_storyboard
prerequisites:
  controller_seeding: true
phases: []
`);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].rule, 'controller_seeding_without_requires_controller');
});

test('controller_seeding with requires lacking controller — flagged', () => {
  const violations = lintDoc(`
id: temp_storyboard
requires: [multi_agent]
prerequisites:
  controller_seeding: true
phases: []
`);
  assert.equal(violations.length, 1);
});

test('controller_seeding with requires: [controller] — clean', () => {
  assert.deepEqual(
    lintDoc(`
id: temp_storyboard
requires:
  - multi_agent
  - controller
prerequisites:
  controller_seeding: true
phases: []
`),
    [],
  );
});

test('controller_seeding: false or absent — clean', () => {
  assert.deepEqual(
    lintDoc(`
id: temp_storyboard
prerequisites:
  controller_seeding: false
phases: []
`),
    [],
  );
  assert.deepEqual(lintDoc('id: temp_storyboard\nphases: []\n'), []);
});

test('requires given as a scalar string — flagged (schema requires a list)', () => {
  const violations = lintDoc(`
id: temp_storyboard
requires: controller
prerequisites:
  controller_seeding: true
phases: []
`);
  assert.equal(violations.length, 1);
});

// --- Storyboards that run without a controller ---

const BRAND = { domain: 'acmeoutdoor.example' };
const OPERATOR = 'pinnacle-agency.example';
const ACCOUNT_REF = { brand: BRAND, operator: OPERATOR, sandbox: true };

function ungatedStoryboard() {
  // JSON round trip: every use of a shared constant becomes its own object.
  return JSON.parse(JSON.stringify({
    id: 'temp_storyboard',
    requires: ['fixture_account_resolution_runner'],
    prerequisites: { controller_seeding: true },
    context: { account: ACCOUNT_REF },
    fixtures: {
      accounts: [{
        account_id: 'acct_sandbox',
        fixture: { brand: BRAND, operator: OPERATOR, billing: 'operator', status: 'active', sandbox: true },
      }],
      products: [{ product_id: 'p' }],
      pricing_options: [{ product_id: 'p', pricing_option_id: 'cpm' }],
    },
    account_resolution: [{
      handle: 'acct_sandbox',
      strategies: ['seed', 'discover', 'construct'],
      match: [
        { path: '/sandbox', operator: 'equals', value: true },
        { path: '/brand/domain', operator: 'equals', value: BRAND.domain },
      ],
    }],
    fixture_resolution: {
      products: [{
        handle: 'p',
        strategies: ['seed', 'discover'],
        match: [{ path: '/product_id', operator: 'present' }],
      }],
      pricing_options: [{
        product_handle: 'p',
        handle: 'cpm',
        strategies: ['seed', 'discover'],
        match: [{ path: '/pricing_model', operator: 'equals', value: 'cpm' }],
      }],
    },
    phases: [
      {
        id: 'buy',
        steps: [{
          id: 'create',
          task: 'create_media_buy',
          schema_ref: 'media-buy/create-media-buy-request.json',
          sample_request: { account: ACCOUNT_REF, brand: BRAND, packages: [{ product_id: 'p' }] },
          context_outputs: [{ name: 'media_buy_id', path: 'media_buy_id' }],
        }],
      },
      {
        id: 'purge',
        steps: [
          {
            id: 'force',
            task: 'comply_test_controller',
            requires_tool: 'comply_test_controller',
            sample_request: { scenario: 'force_media_buy_purge', account: { sandbox: true } },
            context_outputs: [{ name: 'purged_at', path: 'purged_at' }],
          },
          {
            id: 'replay',
            task: 'create_media_buy',
            requires_tool: 'comply_test_controller',
            schema_ref: 'media-buy/create-media-buy-request.json',
            sample_request: { account: '$context.account' },
          },
        ],
      },
      {
        id: 'read',
        steps: [{
          id: 'get',
          task: 'get_media_buys',
          schema_ref: 'media-buy/get-media-buys-request.json',
          sample_request: { account: { account_id: 'acct_sandbox' }, media_buy_ids: ['$context.media_buy_id'] },
        }],
      },
    ],
  }));
}

/** Rules reported after `edit` changes a clean storyboard. */
function ungatedRules(edit) {
  const doc = ungatedStoryboard();
  edit(doc);
  return lintParsed(yaml.load(yaml.dump(doc, { noRefs: true })));
}

test('a storyboard whose fixtures all resolve without the controller — clean', () => {
  assert.deepEqual(ungatedRules(() => {}), []);
  assert.deepEqual(fixtureLint.lintDoc(ungatedStoryboard()), []);
});

test('the runner requirement alone does not waive the gate for a seed-only fixture', () => {
  const at = (edit) => ungatedRules(edit).filter((v) => v.rule === 'fixture_needs_controller').map((v) => v.at);
  assert.deepEqual(at((d) => { delete d.fixture_resolution.products; }), ['fixtures.products[0]']);
  assert.deepEqual(at((d) => { d.account_resolution[0].strategies = ['seed']; }), ['fixtures.accounts[0]']);
  assert.deepEqual(at((d) => { d.fixtures.creatives = [{ creative_id: 'c' }]; }), ['fixtures.creatives[0]']);
  assert.deepEqual(at((d) => { d.fixtures.unknown_type = [{ id: 'x' }]; }), ['fixtures.unknown_type[0]']);
  assert.deepEqual(
    at((d) => { d.fixtures.products[0].pricing_options = [{ pricing_option_id: 'nested' }]; }),
    ['fixtures.products[0].pricing_options[0]'],
  );
});

test('steps that depend on the controller must say so', () => {
  const at = (edit) => ungatedRules(edit).filter((v) => v.rule === 'controller_step_not_gated').map((v) => v.at);
  // The controller call, and with it the rest of its phase.
  assert.deepEqual(at((d) => { delete d.phases[1].steps[0].requires_tool; }), ['phases[1].steps[0]']);
  assert.deepEqual(at((d) => { delete d.phases[1].steps[1].requires_tool; }), ['phases[1].steps[1]']);
  // Later phases that read what only a gated step captured.
  const read = (step) => at((d) => { Object.assign(d.phases[2].steps[0], step); });
  assert.deepEqual(read({ expected: 'after $context.purged_at' }), ['phases[2].steps[0]']);
  assert.deepEqual(read({ context_inputs: [{ key: 'purged_at', inject_at: 'x' }] }), ['phases[2].steps[0]']);
  assert.deepEqual(
    read({ validations: [{ check: 'field_equals_context', path: 'x', context_key: 'purged_at' }] }),
    ['phases[2].steps[0]'],
  );
  assert.deepEqual(read({ filter: '{{prior_step.force.purged_at}}' }), ['phases[2].steps[0]']);
});

test('every account reference must identify one sandbox fixture', () => {
  const at = (edit) => ungatedRules(edit).filter((v) => v.rule === 'account_reference_unresolved').map((v) => v.at);
  const buy = (account) => at((d) => { d.phases[0].steps[0].sample_request.account = account; });
  const here = ['phases[0].steps[0].sample_request.account'];

  assert.deepEqual(buy({ brand: BRAND, operator: OPERATOR }), here, 'omitted sandbox means production');
  assert.deepEqual(buy({ ...ACCOUNT_REF, sandbox: false }), here);
  assert.deepEqual(buy({ ...ACCOUNT_REF, operator: 'other.example' }), here);
  assert.deepEqual(buy({ ...ACCOUNT_REF, operator_unit: { id: 'other' } }), here);
  assert.deepEqual(buy({ account_id: 'acct_unknown' }), here);
  assert.deepEqual(buy({ account_id: '$context.captured_account_id' }), []);
  assert.deepEqual(
    at((d) => { d.context.other = { ...ACCOUNT_REF, sandbox: false }; d.phases[0].steps[0].sample_request.account = '$context.other'; }),
    here,
  );
  // The root value is also what `$context.account` sends.
  assert.deepEqual(at((d) => { d.context.account.sandbox = false; }), [
    'context.account',
    'phases[1].steps[1].sample_request.account',
  ]);
  assert.deepEqual(at((d) => {
    d.phases[0].steps[0].sample_request.payload = { account: { ...ACCOUNT_REF, sandbox: false } };
  }), ['phases[0].steps[0].sample_request.payload.account']);
});

test('a reference that fits two fixtures is ambiguous', () => {
  const violations = ungatedRules((d) => {
    const [first] = d.fixtures.accounts;
    d.fixtures.accounts = ['a', 'b'].map((id) => ({
      account_id: id,
      fixture: { ...first.fixture, operator_unit: { id } },
    }));
    d.account_resolution = ['a', 'b'].map((handle) => ({ ...d.account_resolution[0], handle }));
    d.phases[0].steps[0].sample_request.account = { ...ACCOUNT_REF, operator_unit: { id: 'a' } };
    d.phases[2].steps[0].sample_request.account = { account_id: 'b' };
  });
  assert.deepEqual(violations.map((v) => v.at), ['context.account', 'phases[1].steps[1].sample_request.account']);
});

test('state-changing requests must send the account; reads may omit it', () => {
  assert.deepEqual(
    ungatedRules((d) => { delete d.phases[0].steps[0].sample_request.account; }),
    [{ rule: 'account_reference_missing', at: 'phases[0].steps[0]' }],
  );
  assert.deepEqual(ungatedRules((d) => { delete d.phases[2].steps[0].sample_request.account; }), []);
});

test('sync_accounts may only provision sandbox accounts', () => {
  const sync = (entry) => ungatedRules((d) => {
    d.phases[2].steps.push({ id: 'sync', task: 'sync_accounts', sample_request: { accounts: [entry] } });
  }).map((v) => v.rule);
  assert.deepEqual(sync({ brand: BRAND, operator: OPERATOR, billing: 'operator' }), ['account_provisioning_not_sandbox']);
  assert.deepEqual(sync({ brand: BRAND, operator: OPERATOR, billing: 'operator', sandbox: true }), []);
  assert.deepEqual(sync({ account: { ...ACCOUNT_REF, sandbox: false } }), ['account_reference_unresolved']);
});

test('requires: [controller] keeps the original contract', () => {
  assert.deepEqual(ungatedRules((d) => {
    d.requires.push('controller');
    delete d.fixture_resolution.products;
    delete d.phases[1].steps[0].requires_tool;
  }), []);
});

test('every rule has a message', () => {
  for (const [rule, message] of Object.entries(RULE_MESSAGES)) {
    assert.ok(message().length > 0, rule);
  }
});
