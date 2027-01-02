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

const {
  RULE_MESSAGES,
  lint,
  lintDoc: lintParsed,
  requestSchema,
  schemaAccounts,
} = require('../scripts/lint-storyboard-controller-requires.cjs');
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
      match: [{ path: '/sandbox', operator: 'equals', value: true }],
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
            sample_request: { account: '$context.account', brand: BRAND },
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
  // Later phases that name the gated phase as a dependency.
  assert.deepEqual(at((d) => { d.phases[2].depends_on = ['purge']; }), ['phases[2].steps[0]']);
  assert.deepEqual(at((d) => { d.phases[2].depends_on = ['buy']; }), []);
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

/** Rules reported when a storyboard also runs `step`. */
function stepRules(step) {
  return ungatedRules((d) => { d.phases[2].steps.push({ id: 'extra', ...step }); }).map((v) => v.rule);
}

const send = (task, request) => stepRules({ task, sample_request: request });

test('every request must send the account its schema accepts, reads included', () => {
  assert.deepEqual(
    ungatedRules((d) => { delete d.phases[0].steps[0].sample_request.account; }),
    [{ rule: 'account_reference_missing', at: 'phases[0].steps[0]' }],
  );
  assert.deepEqual(send('get_media_buys', { media_buy_ids: ['mb'] }), ['account_reference_missing']);
  assert.deepEqual(send('get_media_buys', { account: null }), ['account_reference_unresolved']);
  assert.deepEqual(send('get_media_buys', { account: 'acct_live' }), ['account_reference_unresolved']);
  assert.deepEqual(send('get_media_buys', { account: '$context.captured' }), []);
  assert.deepEqual(send('get_products', { buying_mode: 'brief', brief: 'x' }), ['account_reference_missing']);
  assert.deepEqual(send('list_creatives', { account: ACCOUNT_REF, filters: { accounts: [{ account_id: 'acct_live' }] } }), [
    'account_reference_unresolved',
  ]);
  // A step without a sample_request still sends one.
  assert.deepEqual(stepRules({ task: 'get_media_buys' }), ['account_reference_missing']);
});

test('catalog reads may omit the account but not name another one', () => {
  for (const [task, request] of [
    ['get_products', { buying_mode: 'wholesale' }],
    ['list_products', {}],
    ['list_collections', {}],
    ['list_creative_formats', {}],
    ['get_signals', { discovery_mode: 'wholesale' }],
  ]) {
    assert.deepEqual(send(task, request), [], task);
    if (task === 'get_products') {
      assert.deepEqual(send(task, { ...request, refine: [{ action: 'finalize' }] }), ['account_reference_missing']);
    }
    assert.deepEqual(send(task, { ...request, account: { account_id: 'acct_live' } }), ['account_reference_unresolved'], task);
  }
});

test('a request that cannot name an account is not allowed, reads included', () => {
  assert.deepEqual(send('get_principal', {}), ['request_without_account']);
  assert.deepEqual(send('check_governance', { plan_id: 'plan_live' }), ['request_without_account']);
  assert.deepEqual(send('request_account', { brand: BRAND }), ['request_without_account']);
  assert.deepEqual(send('log_event', { events: [] }), ['request_without_account']);
  assert.deepEqual(send('sync_plans', { plans: [] }), ['request_without_account']);
  assert.deepEqual(send('not_an_adcp_tool', {}), ['request_without_account']);
  assert.deepEqual(send('not_an_adcp_tool', { account: ACCOUNT_REF }), ['request_without_account']);
  assert.deepEqual(send('get_adcp_capabilities', {}), []);
});

test('a preview may omit the account only when it carries its manifests', () => {
  const inline = { creative_manifest: { format_kind: 'image', assets: {} } };
  assert.deepEqual(send('preview_creative', { request_type: 'single', ...inline }), []);
  assert.deepEqual(send('preview_creative', { request_type: 'batch', requests: [inline] }), []);
  for (const request of [
    { request_type: 'single', creative_id: 'live' },
    { request_type: 'single', ...inline, creative_id: 'live' },
    { request_type: 'variant', variant_id: 'live' },
    { request_type: 'batch', requests: [inline, { creative_id: 'live' }] },
  ]) assert.deepEqual(send('preview_creative', request), ['request_without_account']);
});

test('an account may be omitted only when each catalog carries its own data', () => {
  const requests = (catalog) => [
    ['get_products', { buying_mode: 'wholesale', catalog }],
    ['list_products', { criteria: { catalog } }],
    ['preview_creative', { request_type: 'single', creative_manifest: { assets: { feed: [{ asset_type: 'catalog', ...catalog }] } } }],
  ];
  const rules = { get_products: 'account_reference_missing', list_products: 'account_reference_missing', preview_creative: 'request_without_account' };
  for (const stored of [{ type: 'product' }, { type: 'product', catalog_id: 'live' }, { type: 'product', catalog_id: 'live', items: [] }]) {
    for (const [task, request] of requests(stored)) assert.deepEqual(send(task, request), [rules[task]], task);
  }
  for (const own of [{ type: 'product', items: [{ id: 'sku' }] }, { type: 'product', url: 'https://feeds.example/a.json' }]) {
    for (const [task, request] of requests(own)) assert.deepEqual(send(task, request), [], task);
  }
  // With the account, a stored catalog is fine.
  assert.deepEqual(send('get_products', { buying_mode: 'wholesale', account: ACCOUNT_REF, catalog: { type: 'product', catalog_id: 'c' } }), []);
});

test('an account in a field the schema does not define does not count', () => {
  for (const stray of [{ context: { account: ACCOUNT_REF } }, { ext: { account: ACCOUNT_REF } }, { account: ACCOUNT_REF }]) {
    assert.deepEqual(send('request_account', { account_id: 'acct_live', billing: 'agent', ...stray }), ['request_without_account']);
  }
  assert.deepEqual(send('get_media_buys', { context: { account: ACCOUNT_REF } }), ['account_reference_missing']);
});

test('only a whole token counts as a captured value', () => {
  assert.deepEqual(send('get_media_buys', { account: { account_id: 'acct_live_$context.none' } }), ['account_reference_unresolved']);
  assert.deepEqual(send('get_media_buys', { account: { account_id: '{{prior_step.sync.account_id}}' } }), []);
});

test('no request may ask the seller to leave its sandbox', () => {
  assert.deepEqual(send('get_media_buys', { account: ACCOUNT_REF, ext: { adcp: { disable_sandbox: true } } }), ['sandbox_bypass_hint']);
  assert.deepEqual(ungatedRules((d) => {
    d.context.hint = { adcp: { disable_sandbox: true } };
    d.phases[2].steps[0].sample_request.ext = '$context.hint';
  }).map((v) => v.rule), ['sandbox_bypass_hint']);
});

test('steps stay with one agent', () => {
  const routed = (edit) => ungatedRules(edit).map((v) => v.rule);
  assert.deepEqual(routed((d) => { d.requires.push('multi_agent'); }), ['account_multi_agent']);
  assert.deepEqual(routed((d) => { d.default_agent = 'sales'; }), ['account_multi_agent']);
  assert.deepEqual(routed((d) => { d.phases[2].steps[0].agent = 'sales'; }), ['account_multi_agent']);
});

test('controller calls assert a sandbox account', () => {
  const call = (request) => stepRules({
    task: 'comply_test_controller',
    requires_tool: 'comply_test_controller',
    sample_request: { scenario: 'list_scenarios', ...request },
  });
  assert.deepEqual(call({}), ['controller_account_not_sandbox']);
  assert.deepEqual(call({ account: { sandbox: false } }), ['controller_account_not_sandbox']);
  assert.deepEqual(call({ account: { sandbox: true } }), []);
  assert.deepEqual(call({ account: '$context.account' }), []);
});

test('every row of a bulk request must name its account', () => {
  assert.deepEqual(send('sync_governance', { accounts: [{ account: ACCOUNT_REF }, {}] }), ['account_reference_missing']);
  assert.deepEqual(send('report_usage', { usage: [{ account: ACCOUNT_REF }] }), []);
  assert.deepEqual(send('report_usage', { usage: [] }), ['request_without_account']);
});

test('the tool, not schema_ref, decides which rules apply', () => {
  assert.deepEqual(stepRules({
    task: 'create_media_buy',
    schema_ref: 'media-buy/get-media-buys-request.json',
    sample_request: { brand: BRAND },
  }), ['account_reference_missing']);
  assert.deepEqual(stepRules({
    task: '$test_kit.auth.probe_task',
    task_default: 'get_media_buys',
    sample_request: {},
  }), ['account_reference_missing']);
});

test('injected values and requests the runner sends itself are checked', () => {
  const inject = (value) => ungatedRules((d) => {
    d.context.live = value;
    d.phases[2].steps[0].context_inputs = [{ key: 'live', inject_at: 'account' }];
  }).map((v) => v.rule);
  assert.deepEqual(inject({ account_id: 'acct_live' }), ['account_reference_unresolved']);
  assert.deepEqual(inject({ account_id: 'acct_sandbox' }), []);

  const trip = (task, request) => stepRules({
    task: 'expect_rate_limit_not_replayed',
    rate_limit_trip: { trip_target_task: task, trip_target_sample_request: request },
  });
  assert.deepEqual(trip('create_media_buy', { brand: BRAND, account: ACCOUNT_REF }), []);
  assert.deepEqual(trip('create_media_buy', { brand: BRAND, account: { account_id: 'acct_live' } }), ['account_reference_unresolved']);
  assert.deepEqual(trip('create_media_buy', { brand: BRAND }), ['account_reference_missing']);
  assert.deepEqual(ungatedRules((d) => {
    d.context.live = { account_id: 'acct_live' };
    d.phases[2].steps.push({
      id: 'burst',
      task: 'expect_rate_limit_not_replayed',
      context_inputs: [{ key: 'live', inject_at: 'account' }],
      rate_limit_trip: { trip_target_task: 'create_media_buy', trip_target_sample_request: { brand: BRAND, account: ACCOUNT_REF } },
    });
  }).map((v) => v.rule), ['account_reference_unresolved']);
});

test('purchases and proposals carry the brand of their account', () => {
  const buy = (edit) => ungatedRules((d) => { edit(d.phases[0].steps[0]); }).map((v) => v.rule);
  assert.deepEqual(buy((s) => {
    s.sample_request.account = { account_id: 'acct_sandbox' };
    delete s.sample_request.brand;
  }), ['brand_missing']);
  assert.deepEqual(buy((s) => {
    s.sample_request.account = { account_id: 'acct_sandbox' };
    delete s.sample_request.brand;
    s.sample_request_skip_schema = true;
  }), []);
  assert.deepEqual(buy((s) => { s.sample_request.brand = { domain: 'other.example' }; }), ['brand_differs_from_account']);
  assert.deepEqual(send('request_proposals', { brief: 'x', account: { account_id: 'acct_sandbox' } }), ['brand_missing']);
  assert.deepEqual(send('request_proposals', { brief: 'x', account: ACCOUNT_REF }), []);
  assert.deepEqual(send('buy_products', { account: { account_id: 'acct_sandbox' }, brand: BRAND }), []);
  // A catalog read needs no brand.
  assert.deepEqual(send('get_products', { buying_mode: 'wholesale', account: { account_id: 'acct_sandbox' } }), []);
});

test('list_accounts must filter on sandbox', () => {
  assert.deepEqual(send('list_accounts', {}), ['account_list_not_sandbox']);
  assert.deepEqual(send('list_accounts', { sandbox: false }), ['account_list_not_sandbox']);
  assert.deepEqual(send('list_accounts', { sandbox: true }), []);
});

test('the lint recognizes the account of every request schema', () => {
  const root = path.join(__dirname, '..', 'static', 'schemas', 'source');
  let checked = 0;
  for (const dir of fs.readdirSync(root)) {
    if (['bundled', 'core', 'enums', 'extensions'].includes(dir) || !fs.statSync(path.join(root, dir)).isDirectory()) continue;
    for (const file of fs.readdirSync(path.join(root, dir))) {
      if (!file.endsWith('-request.json')) continue;
      const { properties } = JSON.parse(fs.readFileSync(path.join(root, dir, file), 'utf8'));
      // request_account proposes an account rather than naming one.
      if (properties?.account === undefined || file === 'request-account-request.json') continue;
      const task = file.replace(/-request\.json$/, '').replaceAll('-', '_');
      // The controller has its own account check.
      if (task === 'comply_test_controller') continue;
      assert.ok(schemaAccounts(requestSchema(task), {}, 'r').has('r.account'), `${dir}/${file}`);
      checked += 1;
    }
  }
  assert.ok(checked > 40, `checked ${checked}`);
});

test('sync_accounts may only provision sandbox accounts', () => {
  const sync = (entry) => ungatedRules((d) => {
    d.phases[2].steps.push({ id: 'sync', task: 'sync_accounts', sample_request: { accounts: [entry] } });
  }).map((v) => v.rule);
  assert.deepEqual(sync({ brand: BRAND, operator: OPERATOR, billing: 'operator' }), ['account_provisioning_not_sandbox']);
  assert.deepEqual(sync({ brand: BRAND, operator: OPERATOR, billing: 'operator', sandbox: true }), []);
  assert.deepEqual(sync({ account: { ...ACCOUNT_REF, sandbox: false } }), ['account_reference_unresolved']);
  assert.deepEqual(sync({ account: ACCOUNT_REF, payment_terms: 'net_30' }), []);
  assert.deepEqual(sync({ account: ACCOUNT_REF, sandbox: false }), ['account_provisioning_not_sandbox']);

  assert.deepEqual(send('sync_accounts', { accounts: '$context.accounts' }), ['account_provisioning_not_sandbox']);

  // delete_missing reaches accounts the request does not list.
  const entry = { brand: BRAND, operator: OPERATOR, billing: 'operator', sandbox: true };
  assert.deepEqual(send('sync_accounts', { accounts: [entry], delete_missing: true }), ['account_delete_missing']);
  assert.deepEqual(send('sync_accounts', { accounts: [entry], delete_missing: '$context.flag' }), ['account_delete_missing']);
  assert.deepEqual(send('sync_accounts', { accounts: [entry], delete_missing: false }), []);
});

test('a reference check may only use a control list the storyboard created', () => {
  const check = (deniedListId, output = { name: 'other_list_id', path: 'list.list_id' }, task = 'create_property_list') =>
    ungatedRules((d) => {
      const request = { account: ACCOUNT_REF, name: 'List', idempotency_key: '$generate:uuid_v4#list' };
      d.phases[2].steps.push(
        { id: 'other', task, sample_request: request, context_outputs: [output] },
        {
          id: 'shared',
          task: 'create_property_list',
          sample_request: request,
          validations: [{ check: 'property_list_reference', denied_list_id: deniedListId }],
        },
      );
    }).map((v) => v.rule);
  const rule = 'reference_control_list_not_created';
  assert.deepEqual(check('$context.other_list_id'), []);
  assert.deepEqual(check('pl_production'), [rule]);
  assert.deepEqual(check(undefined), [rule]);
  assert.deepEqual(check('$context.undeclared'), [rule]);
  assert.deepEqual(check('$context.other_list_id', { name: 'other_list_id', path: 'list.name' }), [rule]);
  assert.deepEqual(check('$context.other_list_id', undefined, 'update_property_list'), [rule]);
});

test('requiring the controller too waives the gating rules, not the account rules', () => {
  const withController = (edit) => ungatedRules((d) => { d.requires.push('controller'); edit(d); }).map((v) => v.rule);
  assert.deepEqual(withController((d) => {
    delete d.fixture_resolution.products;
    delete d.phases[1].steps[0].requires_tool;
  }), []);
  assert.deepEqual(withController((d) => {
    d.phases[0].steps[0].sample_request.account = { account_id: 'acct_live' };
  }), ['account_reference_unresolved']);
  // Without the runner requirement nothing changes for existing storyboards.
  assert.deepEqual(ungatedRules((d) => {
    d.requires = ['controller'];
    d.phases[0].steps[0].sample_request.account = { account_id: 'acct_live' };
  }), []);
});

test('every rule has a message', () => {
  for (const [rule, message] of Object.entries(RULE_MESSAGES)) {
    assert.ok(message().length > 0, rule);
  }
});
