#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');

const { parseStoryboard, runStoryboard } = require('@adcp/sdk/testing');

const mediaBuyScenarioRoot = path.join(
  __dirname,
  '..',
  'static',
  'compliance',
  'source',
  'protocols',
  'media-buy',
  'scenarios'
);

function loadMediaBuyScenario(name) {
  return YAML.parse(
    fs.readFileSync(path.join(mediaBuyScenarioRoot, `${name}.yaml`), 'utf8')
  );
}

test('runStoryboard skips an equals-gated storyboard when the capability path is absent', async () => {
  const storyboard = {
    id: 'equals_absent_regression',
    version: '1.0',
    title: 'Equals absent regression',
    category: 'media_buy',
    summary: 'Regression',
    narrative: 'Regression',
    requires_capability: {
      path: 'media_buy.creative_approval_mode',
      equals: 'auto_approve',
    },
    agent: { interaction_model: 'single_agent', capabilities: [] },
    caller: { role: 'buyer' },
    phases: [
      {
        id: 'main',
        title: 'Main',
        steps: [
          {
            id: 'noop',
            title: 'Noop',
            task: 'get_products',
            sample_request: { brief: 'test' },
          },
        ],
      },
    ],
  };

  const result = await runStoryboard('https://agent.example/mcp', storyboard, {
    _profile: {
      tools: ['get_adcp_capabilities', 'get_products'],
      raw_capabilities: { media_buy: {} },
    },
    agentTools: ['get_adcp_capabilities', 'get_products'],
  });

  assert.equal(result.overall_passed, true);
  assert.equal(result.skipped_count, 1);
  assert.equal(result.phases[0].phase_id, 'capability_unsupported');
  assert.equal(result.phases[0].steps[0].skip_reason, 'capability_unsupported');
  assert.match(result.phases[0].steps[0].error, /agent did not declare support/);
});

test('inventory-list storyboards skip sellers that declare legacy property-list support false', async () => {
  const scenariosPath = path.join(
    __dirname,
    '..',
    'static',
    'compliance',
    'source',
    'protocols',
    'media-buy',
    'scenarios'
  );

  for (const name of ['inventory_list_targeting', 'inventory_list_no_match']) {
    const storyboard = YAML.parse(
      fs.readFileSync(path.join(scenariosPath, `${name}.yaml`), 'utf8')
    );
    assert.deepEqual(storyboard.requires_capability, {
      path: 'media_buy.features.property_list_filtering',
      equals: true,
    });

    const tools = ['get_adcp_capabilities', ...storyboard.required_tools];
    const result = await runStoryboard('https://agent.example/mcp', storyboard, {
      _profile: {
        tools,
        raw_capabilities: {
          media_buy: { features: { property_list_filtering: false } },
        },
      },
      agentTools: tools,
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 1);
    assert.equal(result.phases[0].phase_id, 'capability_unsupported');
    assert.equal(result.phases[0].steps[0].skip_reason, 'capability_unsupported');
    assert.match(result.phases[0].steps[0].error, /property_list_filtering/);
  }
});

test('inventory-list no-match preserves both stable-line outcomes', () => {
  const storyboardPath = path.join(
    __dirname,
    '..',
    'static',
    'compliance',
    'source',
    'protocols',
    'media-buy',
    'scenarios',
    'inventory_list_no_match.yaml'
  );
  const storyboard = YAML.parse(fs.readFileSync(storyboardPath, 'utf8'));
  const outcomePhases = storyboard.phases.filter(phase => phase.branch_set?.id === 'property_list_no_match_handled');

  assert.equal(outcomePhases.length, 2);
  assert.ok(outcomePhases.every(phase => phase.optional === true));
  assert.ok(outcomePhases.every(phase => phase.branch_set.semantics === 'any_of'));
  assert.deepEqual(
    outcomePhases.map(phase => phase.steps[0].expect_error === true),
    [false, true]
  );
});

test('inventory-list no-match runner accepts either stable-line outcome', async () => {
  const storyboardPath = path.join(
    __dirname,
    '..',
    'static',
    'compliance',
    'source',
    'protocols',
    'media-buy',
    'scenarios',
    'inventory_list_no_match.yaml'
  );
  const source = YAML.parse(fs.readFileSync(storyboardPath, 'utf8'));
  const storyboard = {
    ...source,
    prerequisites: undefined,
    phases: source.phases.slice(1).map(phase => ({
      ...phase,
      steps: phase.steps.map(step => ({
        ...step,
        validations: step.validations?.filter(validation => validation.check !== 'response_schema'),
      })),
    })),
  };
  const tools = ['get_adcp_capabilities', 'create_media_buy'];
  const baseOptions = {
    agentTools: tools,
    context: {
      product_id: 'property-list-product',
      pricing_option_id: 'fixed-price',
    },
    skip_controller_seeding: true,
    _profile: {
      tools,
      raw_capabilities: {
        media_buy: { features: { property_list_filtering: true } },
      },
    },
  };

  const accepted = await runStoryboard('https://agent.example/mcp', storyboard, {
    ...baseOptions,
    _client: {
      resetContext() {},
      async createMediaBuy(request) {
        return {
          success: true,
          data: {
            media_buy_id: 'zero-delivery-buy',
            packages: [{ targeting_overlay: request.packages[0].targeting_overlay }],
            context: request.context,
          },
        };
      },
    },
  });
  assert.equal(accepted.overall_passed, true);

  const rejected = await runStoryboard('https://agent.example/mcp', storyboard, {
    ...baseOptions,
    _client: {
      resetContext() {},
      async createMediaBuy(request) {
        return {
          success: false,
          data: {
            errors: [{ code: 'PRODUCT_UNAVAILABLE', message: 'No matching inventory' }],
            context: request.context,
          },
        };
      },
    },
  });
  assert.equal(rejected.overall_passed, true);
});

test('runStoryboard skips a contains-gated phase when the array omits the required value', async () => {
  const storyboard = {
    id: 'phase_contains_regression',
    version: '1.0',
    title: 'Phase contains regression',
    category: 'error_compliance',
    summary: 'Regression',
    narrative: 'Regression',
    agent: { interaction_model: 'single_agent', capabilities: [] },
    caller: { role: 'buyer' },
    phases: [
      {
        id: 'agent_billing',
        title: 'Agent billing',
        requires_capability: {
          path: 'account.supported_billing',
          contains: 'agent',
        },
        steps: [
          {
            id: 'noop',
            title: 'Noop',
            task: 'sync_accounts',
            sample_request: { accounts: [] },
          },
        ],
      },
    ],
  };

  const result = await runStoryboard('https://agent.example/mcp', storyboard, {
    _profile: {
      tools: ['get_adcp_capabilities', 'sync_accounts'],
      raw_capabilities: { account: { supported_billing: ['operator'] } },
    },
    agentTools: ['get_adcp_capabilities', 'sync_accounts'],
  });

  assert.equal(result.overall_passed, true);
  assert.equal(result.skipped_count, 1);
  assert.equal(result.phases[0].steps[0].skip_reason, 'not_applicable');
  assert.match(result.phases[0].steps[0].error, /must contain "agent"/);
});

test('billing gate skips per-agent phases when agent billing is not supported', () => {
  const storyboardPath = path.join(
    __dirname,
    '..',
    'static',
    'compliance',
    'source',
    'universal',
    'billing-gate-dispatch.yaml'
  );
  const storyboard = YAML.parse(fs.readFileSync(storyboardPath, 'utf8'));
  const perAgentPhases = storyboard.phases.filter(phase => phase.id.startsWith('per_agent_gate_'));

  assert.deepEqual(
    perAgentPhases.map(phase => [phase.id, phase.requires_capability]),
    [
      [
        'per_agent_gate_reject',
        { path: 'account.supported_billing', contains: 'agent' },
      ],
      [
        'per_agent_gate_recover',
        { path: 'account.supported_billing', contains: 'agent' },
      ],
    ]
  );
});

test('create_media_buy async storyboard requires its advertised controller scenario', async () => {
  const storyboardPath = path.join(
    __dirname,
    '..',
    'static',
    'compliance',
    'source',
    'protocols',
    'media-buy',
    'scenarios',
    'create_media_buy_async.yaml'
  );
  const storyboard = YAML.parse(fs.readFileSync(storyboardPath, 'utf8'));

  assert.deepEqual(storyboard.requires_capability, {
    path: 'compliance_testing.scenarios',
    contains: 'force_create_media_buy_arm',
  });

  const result = await runStoryboard('https://agent.example/mcp', storyboard, {
    _profile: {
      tools: ['get_adcp_capabilities', 'create_media_buy', 'comply_test_controller'],
      raw_capabilities: {
        compliance_testing: {
          scenarios: ['force_account_status'],
        },
      },
    },
    agentTools: ['get_adcp_capabilities', 'create_media_buy', 'comply_test_controller'],
  });

  assert.equal(result.overall_passed, true);
  assert.equal(result.skipped_count, 1);
  assert.equal(result.phases[0].phase_id, 'capability_unsupported');
  assert.equal(result.phases[0].steps[0].skip_reason, 'capability_unsupported');
  assert.match(result.phases[0].steps[0].error, /force_create_media_buy_arm/);

  // Strip executable work to isolate the affirmative gate path without
  // dispatching the compliance controller over the network.
  const advertisedResult = await runStoryboard(
    'https://agent.example/mcp',
    { ...storyboard, prerequisites: undefined, fixtures: undefined, phases: [] },
    {
      _profile: {
        tools: ['get_adcp_capabilities', 'create_media_buy', 'comply_test_controller'],
        raw_capabilities: {
          compliance_testing: {
            scenarios: ['force_create_media_buy_arm'],
          },
        },
      },
      agentTools: ['get_adcp_capabilities', 'create_media_buy', 'comply_test_controller'],
    }
  );

  assert.equal(advertisedResult.overall_passed, true);
  assert.equal(advertisedResult.phases[0].phase_id, 'no_phases');
});

test('creative-dependent seller scenarios fail closed for library-less sellers', async () => {
  for (const name of [
    'pending_creatives_to_start',
    'creative_fate_after_cancellation',
    'dependency_impairment',
    'dependency_impairment_cardinality',
  ]) {
    const storyboard = loadMediaBuyScenario(name);
    assert.deepEqual(storyboard.requires_capability, {
      path: 'creative.has_creative_library',
      equals: true,
    });

    const tools = ['get_adcp_capabilities', ...storyboard.required_tools];
    const result = await runStoryboard('https://agent.example/mcp', storyboard, {
      _profile: {
        tools,
        raw_capabilities: { creative: { has_creative_library: false } },
      },
      agentTools: tools,
    });

    assert.equal(result.overall_passed, true, name);
    assert.equal(result.skipped_count, 1, name);
    assert.equal(result.phases[0].phase_id, 'capability_unsupported', name);
    assert.match(result.phases[0].steps[0].error, /creative\.has_creative_library/, name);
  }
});

test('3.1 compound applicability remains enforced through phase gates', () => {
  const expected = new Map([
    ['pending_creatives_to_start', {
      path: 'media_buy.creative_approval_mode',
      equals: 'auto_approve',
    }],
    ['dependency_impairment', {
      path: 'media_buy.propagation_surfaces',
      contains: 'snapshot',
    }],
    ['dependency_impairment_cardinality', {
      path: 'media_buy.propagation_surfaces',
      contains: 'snapshot',
    }],
  ]);

  for (const [name, gate] of expected) {
    const storyboard = loadMediaBuyScenario(name);
    assert.ok(storyboard.phases.length > 0, name);
    for (const phase of storyboard.phases) {
      assert.deepEqual(phase.requires_capability, gate, `${name}/${phase.id}`);
    }
  }
});

test('3.1 scopes refinement and keeps only universal measurement rejection', async () => {
  const refinement = loadMediaBuyScenario('refine_products');
  assert.deepEqual(refinement.requires_capability, {
    path: 'media_buy.buying_modes',
    contains: 'refine',
  });

  const tools = ['get_adcp_capabilities', ...refinement.required_tools];
  const result = await runStoryboard('https://agent.example/mcp', refinement, {
    _profile: {
      tools,
      raw_capabilities: { media_buy: { buying_modes: ['brief'] } },
    },
    agentTools: tools,
  });
  assert.equal(result.overall_passed, true);
  assert.equal(result.phases[0].phase_id, 'capability_unsupported');

  const measurement = loadMediaBuyScenario('measurement_terms_rejected');
  assert.deepEqual(measurement.phases.map(phase => phase.id), [
    'discover_products',
    'reject_terms',
  ]);
});

test('direct creative-sync phases have authoritative library gates', () => {
  const sourceRoot = path.join(__dirname, '..', 'static', 'compliance', 'source');
  const indexPaths = [
    path.join(sourceRoot, 'protocols', 'media-buy', 'index.yaml'),
    ...['sales-broadcast-tv', 'sales-guaranteed', 'sales-proposal-mode'].map(name =>
      path.join(sourceRoot, 'specialisms', name, 'index.yaml')
    ),
  ];

  for (const indexPath of indexPaths) {
    const index = YAML.parse(fs.readFileSync(indexPath, 'utf8'));
    const phase = index.phases.find(candidate => candidate.id === 'creative_sync');
    assert.deepEqual(phase.requires_capability, {
      path: 'creative.has_creative_library',
      equals: true,
    }, index.id);
  }
});

test('library-less sellers still execute delivery from the create-buy anchor', async () => {
  const indexPath = path.join(
    __dirname,
    '..',
    'static',
    'compliance',
    'source',
    'protocols',
    'media-buy',
    'index.yaml'
  );
  const source = YAML.parse(fs.readFileSync(indexPath, 'utf8'));
  const sourcePhases = new Map(source.phases.map(phase => [phase.id, phase]));
  const creativeSource = sourcePhases.get('creative_sync');
  const deliverySource = sourcePhases.get('delivery_monitoring');

  assert.deepEqual(deliverySource.depends_on, ['create_buy']);

  const storyboard = {
    id: 'libraryless_delivery_anchor_regression',
    version: '1.0.0',
    title: 'Library-less delivery anchor regression',
    category: 'media_buy_seller',
    summary: 'Regression',
    narrative: 'Regression',
    agent: { interaction_model: 'media_buy_seller', capabilities: [] },
    caller: { role: 'buyer_agent' },
    phases: [
      {
        id: 'create_buy',
        title: 'Create buy',
        steps: [{
          id: 'create_state',
          title: 'Create state',
          task: 'get_products',
          stateful: true,
          sample_request: { brief: 'create state' },
        }],
      },
      {
        id: creativeSource.id,
        title: creativeSource.title,
        requires_capability: creativeSource.requires_capability,
        steps: [{
          id: 'creative_state',
          title: 'Creative state',
          task: 'sync_creatives',
          stateful: true,
          sample_request: { creatives: [] },
        }],
      },
      {
        id: deliverySource.id,
        title: deliverySource.title,
        depends_on: deliverySource.depends_on,
        steps: [{
          id: 'delivery_state',
          title: 'Delivery state',
          task: 'get_products',
          stateful: true,
          sample_request: { brief: 'delivery state' },
        }],
      },
    ],
  };

  let getProductsCalls = 0;
  const tools = ['get_adcp_capabilities', 'get_products', 'sync_creatives'];
  const result = await runStoryboard('https://agent.example/mcp', storyboard, {
    _profile: {
      tools,
      raw_capabilities: { creative: { has_creative_library: false } },
    },
    agentTools: tools,
    _client: {
      resetContext() {},
      async getProducts() {
        getProductsCalls++;
        return { success: true, data: { products: [] } };
      },
    },
  });

  assert.equal(result.overall_passed, true);
  assert.equal(getProductsCalls, 2);
  const creativeResult = result.phases.find(phase => phase.phase_id === 'creative_sync');
  const deliveryResult = result.phases.find(phase => phase.phase_id === 'delivery_monitoring');
  assert.equal(creativeResult.steps[0].skip_reason, 'not_applicable');
  assert.notEqual(deliveryResult.steps[0].skipped, true);
  assert.equal(deliveryResult.steps[0].passed, true);
});

// product_signal_targeting reads the wholesale product feed and the wholesale
// signals feed. Every signals agent supports brief discovery, so a brief-only
// declaration must not select it; neither must a declaration that opts into
// only one of the two wholesale feeds. The compound gate needs the modern
// runner, which the 3.1 line exercises through the test-only fixture SDK.
const { runStoryboard: runModernStoryboard } = require('@adcp-protocol/fixture-test-sdk/testing');

const WHOLESALE_SIGNAL_TARGETING_GATES = [
  { path: 'media_buy.buying_modes', contains: 'wholesale' },
  { path: 'signals.discovery_modes', contains: 'wholesale' },
];

test('product signal targeting requires both wholesale feeds', async () => {
  const storyboard = loadMediaBuyScenario('product_signal_targeting');
  assert.equal(storyboard.requires_capability, undefined);
  assert.deepEqual(storyboard.requires_all_capabilities, WHOLESALE_SIGNAL_TARGETING_GATES);

  const tools = ['get_adcp_capabilities', ...storyboard.required_tools];
  const outOfScope = [
    { media_buy: { buying_modes: ['brief'] }, signals: { discovery_modes: ['brief'] } },
    { media_buy: { buying_modes: ['brief', 'wholesale'] }, signals: { discovery_modes: ['brief'] } },
    { media_buy: { buying_modes: ['brief'] }, signals: { discovery_modes: ['brief', 'wholesale'] } },
    { media_buy: {}, signals: {} },
  ];
  for (const capabilities of outOfScope) {
    const dispatched = [];
    const result = await runModernStoryboard('https://agent.example/mcp', storyboard, {
      _profile: { tools, raw_capabilities: capabilities },
      _controllerCapabilities: { detected: true, scenarios: [] },
      agentTools: tools,
      _client: {
        resetContext() {},
        async executeTask(task) {
          dispatched.push(task);
          return { success: false, status: 'failed', error: 'must not dispatch' };
        },
      },
    });
    const label = JSON.stringify(capabilities);
    assert.deepEqual(dispatched, [], label);
    assert.equal(result.overall_passed, true, label);
    assert.equal(result.phases[0].phase_id, 'capability_unsupported', label);
    assert.equal(result.phases[0].steps[0].skip_reason, 'capability_unsupported', label);
  }

  const applicable = await runModernStoryboard(
    'https://agent.example/mcp',
    { ...storyboard, prerequisites: undefined, fixtures: undefined, phases: [] },
    {
      _profile: {
        tools,
        raw_capabilities: {
          media_buy: { buying_modes: ['brief', 'wholesale'] },
          signals: { discovery_modes: ['brief', 'wholesale'] },
        },
      },
      agentTools: tools,
    }
  );
  assert.equal(applicable.overall_passed, true);
  assert.equal(applicable.phases[0].phase_id, 'no_phases');
});

test('product signal targeting never sends an unresolved product_id to its rejection probe', async () => {
  const storyboard = loadMediaBuyScenario('product_signal_targeting');
  const executable = {
    ...storyboard,
    requires: undefined,
    prerequisites: undefined,
    fixtures: undefined,
  };
  const tools = ['get_adcp_capabilities', ...storyboard.required_tools];
  const dispatched = [];
  const result = await runModernStoryboard('https://agent.example/mcp', executable, {
    _profile: {
      tools,
      raw_capabilities: {
        media_buy: { buying_modes: ['brief', 'wholesale'] },
        signals: { discovery_modes: ['brief', 'wholesale'] },
      },
    },
    agentTools: tools,
    _client: {
      resetContext() {},
      async executeTask(task, request) {
        dispatched.push({ task, request });
        if (task === 'get_products') {
          // Discovery yields nothing to capture: product_id never materializes.
          return { success: true, status: 'completed', data: { products: [], context: request.context } };
        }
        if (task === 'get_signals') {
          return { success: true, status: 'completed', data: { signals: [], context: request.context } };
        }
        return { success: false, status: 'failed', error: `unexpected ${task}` };
      },
    },
  });

  assert.equal(result.overall_passed, false);
  assert.deepEqual(
    dispatched.map(call => call.task).filter(task => task === 'create_media_buy' || task === 'get_media_buys'),
    [],
    'no buy may be dispatched once product discovery failed'
  );
  for (const call of dispatched) {
    assert.doesNotMatch(JSON.stringify(call.request), /\$context\./, `${call.task} carried an unresolved token`);
  }
  const probe = result.phases
    .find(phase => phase.phase_id === 'reject_unknown_signal')
    .steps.find(step => step.step_id === 'create_media_buy_with_unknown_signal');
  assert.equal(probe.skipped, true);
  assert.equal(probe.skip_reason, 'prerequisite_failed');
});

function loadParsedMediaBuyStoryboard(name) {
  return parseStoryboard(fs.readFileSync(path.join(mediaBuyScenarioRoot, `${name}.yaml`), 'utf8'));
}

// Response schemas are linted separately. These stubs return only the fields
// the authored checks read, so each run isolates how a missing optional tool
// is graded and what it blocks.
async function runOptionalToolSeller(storyboard, tools, rawCapabilities, respond) {
  const executable = {
    ...storyboard,
    prerequisites: undefined,
    fixtures: undefined,
    phases: storyboard.phases.map(phase => ({
      ...phase,
      steps: phase.steps.map(step => ({
        ...step,
        validations: (step.validations ?? []).filter(validation => validation.check !== 'response_schema'),
      })),
    })),
  };
  const agentTools = ['get_adcp_capabilities', ...tools];
  const dispatched = [];
  const result = await runStoryboard('https://agent.example/mcp', executable, {
    _profile: { tools: agentTools, raw_capabilities: rawCapabilities },
    agentTools,
    _client: {
      resetContext() {},
      async executeTask(task, request) {
        dispatched.push(request.scenario ? `${task}:${request.scenario}` : task);
        const data = { ...respond(task, request), context: request.context };
        return { success: true, status: data.status ?? 'completed', data };
      },
    },
  });
  return { result, dispatched };
}

function phaseSteps(result, phaseId) {
  const phase = result.phases.find(candidate => candidate.phase_id === phaseId);
  assert.ok(phase, `missing phase ${phaseId}`);
  return phase.steps;
}

function assertNoCascadeFailures(result) {
  const cascaded = result.phases.flatMap(phase => phase.steps).filter(step => step.skip_reason === 'prerequisite_failed');
  assert.deepEqual(cascaded.map(step => step.step_id), []);
  assert.equal(result.failed_count, 0, JSON.stringify(result.phases));
  assert.equal(result.overall_passed, true);
}

// report_usage is optional. A missing_tool skip is graded not applicable only
// when the step itself names the tool in requires_tool; the hosted grader reads
// that from the pinned storyboard. Without it the same skip counted as a
// failure and graded the storyboard partial.
function billingFinalitySeller() {
  let simulated;
  return (task, request) => {
    if (task === 'sync_accounts') return { accounts: [{ account_id: 'acct_billing_finality', status: 'active' }] };
    if (task === 'create_media_buy') return { media_buy_id: 'mb_billing_finality', status: 'active' };
    if (task === 'comply_test_controller') {
      simulated = request.params;
      return { success: true };
    }
    if (task === 'get_media_buy_delivery') {
      const row = {
        is_final: simulated.is_final,
        measurement_window: simulated.measurement_window,
        ...(simulated.finalized_at && { finalized_at: simulated.finalized_at }),
      };
      return {
        media_buy_deliveries: [{ media_buy_id: 'mb_billing_finality', ...row, by_package: [{ package_id: 'pkg_billing_finality', ...row }] }],
      };
    }
    if (task === 'report_usage') return { accepted: request.usage.length };
    throw new Error(`unexpected task ${task}`);
  };
}

test('billing finality skips final usage reporting, not fails it, for sellers without report_usage', async () => {
  const storyboard = loadParsedMediaBuyStoryboard('billing_finality_delivery');
  const usageSteps = storyboard.phases.flatMap(phase => phase.steps.filter(step => step.task === 'report_usage'));
  assert.deepEqual(usageSteps.map(step => step.requires_tool), ['report_usage']);
  // Nothing reads state from the usage report, so its skip cannot cascade.
  assert.equal(storyboard.phases.at(-1).id, 'final_usage_reporting');
  assert.deepEqual(storyboard.phases.at(-1).steps.map(step => step.task), ['report_usage']);

  const simulate = 'comply_test_controller:simulate_delivery';
  const delivery = ['sync_accounts', 'create_media_buy', simulate, 'get_media_buy_delivery', simulate, 'get_media_buy_delivery'];
  const sellerTools = ['sync_accounts', 'create_media_buy', 'get_media_buy_delivery', 'comply_test_controller'];

  const withoutUsage = await runOptionalToolSeller(storyboard, sellerTools, {}, billingFinalitySeller());
  assert.deepEqual(withoutUsage.dispatched, delivery);
  assertNoCascadeFailures(withoutUsage.result);
  const [usage] = phaseSteps(withoutUsage.result, 'final_usage_reporting');
  assert.equal(usage.skipped, true);
  assert.equal(usage.skip_reason, 'missing_tool');
  // The declared-gate skip, not the undeclared-task fallback ("Agent did not advertise tool").
  assert.match(usage.skip.detail, /Required tool "report_usage" not advertised/);
  const graded = withoutUsage.result.phases
    .filter(phase => phase.phase_id !== 'final_usage_reporting')
    .flatMap(phase => phase.steps);
  assert.equal(graded.length, 6);
  assert.ok(graded.every(step => step.passed && !step.skipped), JSON.stringify(graded));

  const withUsage = await runOptionalToolSeller(storyboard, [...sellerTools, 'report_usage'], {}, billingFinalitySeller());
  assert.deepEqual(withUsage.dispatched, [...delivery, 'report_usage']);
  assertNoCascadeFailures(withUsage.result);
  assert.equal(withUsage.result.skipped_count, 0);
});

// required_tools is the lenient any-of (storyboard-schema.yaml), so listing
// comply_test_controller there never gated these storyboards: a seller with
// get_products ran them, every controller-dependent step was skipped as
// missing_test_controller, and the storyboard failed. The storyboard-level
// requires: [controller] gate makes the whole storyboard not applicable before
// anything is sent. Backport of #7986 to this line.
const controllerGatedStoryboards = [
  // [scenario, tools a controller-less seller advertises, raw capabilities]
  [
    'delivery_reporting',
    ['sync_accounts', 'get_products', 'create_media_buy', 'get_media_buy_delivery'],
    {},
  ],
  [
    'dependency_impairment',
    ['get_products', 'list_creative_formats', 'create_media_buy', 'get_media_buys', 'sync_creatives', 'list_creatives', 'update_media_buy'],
    { creative: { has_creative_library: true }, media_buy: { propagation_surfaces: ['snapshot'] } },
  ],
  [
    'dependency_impairment_cardinality',
    ['get_products', 'list_creative_formats', 'create_media_buy', 'get_media_buys', 'sync_creatives', 'list_creatives', 'update_media_buy'],
    { creative: { has_creative_library: true }, media_buy: { propagation_surfaces: ['snapshot'] } },
  ],
];

for (const [name, sellerTools, rawCapabilities] of controllerGatedStoryboards) {
  test(`${name} is not applicable to sellers without comply_test_controller`, async () => {
    const storyboard = loadParsedMediaBuyStoryboard(name);
    assert.ok(storyboard.requires.includes('controller'), `${name} must declare requires: [controller]`);
    assert.ok(storyboard.required_tools.includes('comply_test_controller'));

    const agentTools = ['get_adcp_capabilities', ...sellerTools];
    const run = async candidate => {
      const dispatched = [];
      const result = await runStoryboard('https://agent.example/mcp', candidate, {
        _profile: { tools: agentTools, raw_capabilities: rawCapabilities },
        agentTools,
        _client: {
          resetContext() {},
          async executeTask(task, request) {
            dispatched.push(task);
            return { success: true, status: 'completed', data: { context: request.context } };
          },
        },
      });
      return { result, dispatched };
    };

    const gated = await run(storyboard);
    assert.deepEqual(gated.dispatched, [], 'a controller-less seller is sent nothing');
    assert.equal(gated.result.overall_passed, true);
    assert.equal(gated.result.failed_count, 0);
    assert.equal(gated.result.skipped_count, 1);
    const [phase] = gated.result.phases;
    assert.equal(phase.phase_id, 'requirement_unmet');
    assert.equal(phase.steps[0].skip.requirement, 'controller');
    assert.match(phase.steps[0].skip.detail, /comply_test_controller/);

    // Without the gate the same seller runs the storyboard, because the any-of
    // required_tools list does not stop it, and the storyboard fails: the
    // controller-dependent steps are skipped and nothing passes.
    const otherRequires = storyboard.requires.filter(r => r !== 'controller');
    const ungated = await run({ ...storyboard, requires: otherRequires.length ? otherRequires : undefined });
    assert.equal(ungated.result.overall_passed, false, `${name} fails without the gate`);
    assert.notEqual(ungated.result.phases[0].phase_id, 'requirement_unmet');
  });

  test(`${name} still runs for sellers that advertise comply_test_controller`, async () => {
    const storyboard = loadParsedMediaBuyStoryboard(name);
    const agentTools = ['get_adcp_capabilities', ...sellerTools, 'comply_test_controller'];
    // Strip executable work to isolate the gate without dispatching anything.
    const result = await runStoryboard(
      'https://agent.example/mcp',
      { ...storyboard, prerequisites: undefined, fixtures: undefined, phases: [] },
      { _profile: { tools: agentTools, raw_capabilities: rawCapabilities }, agentTools }
    );
    assert.equal(result.overall_passed, true);
    assert.equal(result.phases[0].phase_id, 'no_phases');
  });
}

// These storyboards address a sandbox account, but on this line their requests
// got sandbox: true only from the runner's account routing. A runner that
// grades sandbox-dependent storyboards not applicable for an agent declaring
// account.sandbox: false reads the declaration from the storyboard itself
// (sandbox fixture accounts, sandbox: true in a step request), so it could not
// see them. They now declare the account as 3.2.x does: a fixtures.accounts[]
// entry with sandbox: true, and sandbox: true on every step account. This line
// does not seed fixtures for them (no controller_seeding), so on the pinned SDK
// a sandbox-capable seller runs them as before: same calls, same verdicts, no
// controller traffic, and only the explicit account.sandbox differs on the wire.
const sandboxDeclaringStoryboards = [
  'invalid_transitions',
  'creative_fate_after_cancellation',
  'measurement_terms_rejected',
];

function stepAccounts(storyboard) {
  return storyboard.phases.flatMap(phase =>
    phase.steps.filter(step => step.sample_request?.account).map(step => step.sample_request.account)
  );
}

// The storyboard as this line shipped it before the declaration.
function withoutSandboxDeclaration(storyboard) {
  const copy = structuredClone(storyboard);
  delete copy.fixtures;
  for (const account of stepAccounts(copy)) delete account.sandbox;
  return copy;
}

function sandboxCapableSeller() {
  const buys = new Map();
  const creatives = new Map();
  let sequence = 0;
  const reject = code => ({ error: { errors: [{ code, message: code, recovery: 'correctable' }] } });
  return (task, request) => {
    switch (task) {
      case 'get_products':
        return {
          products: [{
            product_id: 'prod_sandbox',
            format_ids: [{ agent_url: 'https://agent.example/', id: 'display_300x250' }],
            pricing_options: [{ pricing_option_id: 'po_sandbox', pricing_model: 'cpm', fixed_price: 10, currency: 'USD' }],
          }],
        };
      case 'list_creative_formats':
        return {
          formats: (request.format_ids ?? []).map(format_id => ({
            format_id,
            name: 'Display 300x250',
            type: 'display',
            assets: [{ item_type: 'individual', asset_id: 'image', asset_type: 'image', required: true }],
          })),
        };
      case 'create_media_buy': {
        if ((request.packages ?? []).some(pkg => pkg.measurement_terms)) return reject('TERMS_REJECTED');
        const mediaBuyId = `mb_sandbox_${++sequence}`;
        const packages = (request.packages ?? []).map((_, i) => ({ package_id: `${mediaBuyId}_pkg_${i}` }));
        buys.set(mediaBuyId, { status: 'active', packages: new Set(packages.map(pkg => pkg.package_id)) });
        return { media_buy_id: mediaBuyId, status: 'active', packages };
      }
      case 'update_media_buy': {
        const buy = buys.get(request.media_buy_id);
        if (!buy) return reject('MEDIA_BUY_NOT_FOUND');
        if ((request.packages ?? []).some(pkg => !buy.packages.has(pkg.package_id))) return reject('PACKAGE_NOT_FOUND');
        if (request.canceled === true) {
          if (buy.status === 'canceled') return reject('NOT_CANCELLABLE');
          buy.status = 'canceled';
        }
        return { media_buy_id: request.media_buy_id, status: buy.status, affected_packages: [] };
      }
      case 'sync_creatives':
        for (const creative of request.creatives ?? []) creatives.set(creative.creative_id, 'pending_review');
        return {
          creatives: (request.creatives ?? []).map(creative => ({
            creative_id: creative.creative_id,
            action: 'created',
            status: 'pending_review',
          })),
        };
      case 'list_creatives':
        return { creatives: [...creatives].map(([creative_id, status]) => ({ creative_id, status })) };
      default:
        throw new Error(`unexpected task ${task}`);
    }
  };
}

async function runSandboxCapableSeller(storyboard) {
  const executable = {
    ...storyboard,
    phases: storyboard.phases.map(phase => ({
      ...phase,
      steps: phase.steps.map(step => ({
        ...step,
        validations: (step.validations ?? []).filter(validation => validation.check !== 'response_schema'),
      })),
    })),
  };
  const agentTools = ['get_adcp_capabilities', ...storyboard.required_tools];
  const respond = sandboxCapableSeller();
  const calls = [];
  const result = await runStoryboard('https://agent.example/mcp', executable, {
    _profile: {
      tools: agentTools,
      raw_capabilities: { account: { sandbox: true }, creative: { has_creative_library: true } },
    },
    agentTools,
    _client: {
      resetContext() {},
      async executeTask(task, request) {
        calls.push({ task, request: structuredClone(request) });
        const response = respond(task, request);
        if (response.error) {
          const data = { ...response.error, context: request.context };
          return { success: false, status: 'failed', error: data.errors[0].message, data };
        }
        return { success: true, status: 'completed', data: { ...response, context: request.context } };
      },
    },
  });
  return { result, calls };
}

function stepVerdicts(result) {
  return result.phases.flatMap(phase =>
    phase.steps.map(step => `${phase.phase_id}/${step.step_id}:${step.skipped ? `skipped(${step.skip_reason})` : step.passed}`)
  );
}

for (const name of sandboxDeclaringStoryboards) {
  test(`${name} declares the sandbox account its steps address`, () => {
    const storyboard = loadMediaBuyScenario(name);
    assert.equal(storyboard.fixtures.accounts.length, 1);
    const [{ account_id, fixture }] = storyboard.fixtures.accounts;
    assert.match(account_id, /^acct_acmeoutdoor_example_sandbox_/);
    assert.equal(fixture.sandbox, true);

    // A declaration, not seeded state: nothing here reaches the controller,
    // and the storyboard stays open to sellers without one.
    assert.notEqual(storyboard.prerequisites.controller_seeding, true);
    assert.equal(storyboard.requires, undefined);
    assert.ok(!storyboard.required_tools.includes('comply_test_controller'));
    assert.ok(storyboard.phases.every(phase => phase.steps.every(step => step.task !== 'comply_test_controller')));

    const accounts = stepAccounts(storyboard);
    assert.ok(accounts.length > 0);
    for (const account of accounts) {
      assert.deepEqual(account, { brand: fixture.brand, operator: fixture.operator, sandbox: true });
    }
    // The first phase addresses the account, so a per-step sandbox gate also
    // takes the whole storyboard out of scope rather than only a tail of it.
    assert.ok(storyboard.phases[0].steps.some(step => step.sample_request?.account?.sandbox === true));
  });

  test(`${name} runs as before for a sandbox-capable seller on the pinned SDK`, async () => {
    const declared = loadParsedMediaBuyStoryboard(name);
    const before = await runSandboxCapableSeller(withoutSandboxDeclaration(declared));
    const after = await runSandboxCapableSeller(declared);

    for (const { result } of [before, after]) {
      assert.equal(result.overall_passed, true, JSON.stringify(result.phases));
      assert.equal(result.failed_count, 0);
      assert.equal(result.skipped_count, 0);
    }
    assert.deepEqual(stepVerdicts(after.result), stepVerdicts(before.result));

    // The fixture is not seeded: the same tasks run in the same order and
    // nothing is sent to comply_test_controller.
    assert.deepEqual(after.calls.map(call => call.task), before.calls.map(call => call.task));
    assert.ok(after.calls.every(call => call.task !== 'comply_test_controller'));

    // The only wire difference is account.sandbox on the authored account.
    // Accounts the runner routes itself (resolveAccount) are unchanged.
    const authored = stepAccounts(declared)[0];
    const normalize = request => {
      const copy = structuredClone(request);
      delete copy.idempotency_key;
      return copy;
    };
    let authoredCalls = 0;
    after.calls.forEach((call, i) => {
      const expected = normalize(before.calls[i].request);
      if (expected.account?.brand?.domain === authored.brand.domain && expected.account.operator === authored.operator) {
        assert.equal(expected.account.sandbox, undefined);
        expected.account = { ...expected.account, sandbox: true };
        authoredCalls++;
      }
      assert.deepEqual(normalize(call.request), expected, `${call.task} request #${i}`);
    });
    assert.ok(authoredCalls > 0);
  });
}
