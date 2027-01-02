#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');
const http = require('node:http');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');

const {
  parseStoryboard,
  runStoryboard,
  createTestClient,
  applyStoryboardVersionOptions,
  resolveStoryboardsForCapabilities,
  resolveBundleOrStoryboard,
  buildComplianceBundleResults,
} = require('@adcp/sdk/testing');
const { ADCP_VERSION, wireVersion } = require('@adcp/sdk');

const mediaBuyScenariosPath = path.join(
  __dirname,
  '..',
  'static',
  'compliance',
  'source',
  'protocols',
  'media-buy',
  'scenarios'
);
const creativeScenariosPath = path.join(
  __dirname,
  '..',
  'static',
  'compliance',
  'source',
  'protocols',
  'creative',
  'scenarios'
);

const PROVENANCE_AUDIT_SCENARIO = 'query_provenance_audit_observations';
const PROVENANCE_CARVEOUT_CODE = 'OVERSIGHT_DISCLOSURE_CARVEOUT_CLAIMED';
const PROVENANCE_DIRECTED_CREATIVE_ID = 'acme_provenance_audit_directed_001';
const PROVENANCE_REJECTION_CODE = 'PROVENANCE_CLAIM_CONTRADICTED';
const ASYNC_LIFECYCLE_TASK_ID = 'task_async_media_buy_lifecycle_q3';
const FORCE_SUBMITTED_SCENARIO = 'force_create_media_buy_arm';
const FORCE_COMPLETION_SCENARIO = 'force_task_completion';
const GOVERNANCE_BINDING_CAPABILITIES = {
  adcp: {
    governance_enforcement: {
      accepted_governance_agents: {
        any_of: [{ kind: 'agent_url', agent_url: 'https://test-agent.adcontextprotocol.org/' }],
      },
    },
  },
};

function loadMediaBuyStoryboard(name) {
  const candidates = [
    path.join(mediaBuyScenariosPath, `${name}.yaml`),
    path.join(creativeScenariosPath, `${name}.yaml`),
  ];
  const storyboardPath = candidates.find(candidate => fs.existsSync(candidate));
  assert.ok(storyboardPath, `Missing storyboard source for ${name}`);
  return YAML.parse(fs.readFileSync(storyboardPath, 'utf8'));
}

test('evaluator capability contract grades individual experimental feature declarations', async () => {
  const storyboard = loadMediaBuyStoryboard('evaluator_auth');
  const contract = storyboard.phases.find(phase => phase.id === 'evaluator_capability_contract');
  const executable = {
    ...storyboard,
    prerequisites: undefined,
    fixtures: undefined,
    creative_build_probe: undefined,
    phases: [{
      ...contract,
      steps: contract.steps.map(step => ({
        ...step,
        validations: step.validations.filter(validation => validation.check !== 'response_schema'),
      })),
    }],
  };
  const tools = ['get_adcp_capabilities', ...storyboard.required_tools, 'comply_test_controller'];

  for (const features of [[], ['other.feature'], ['creative.evaluator'], ['other.feature', 'creative.evaluator']]) {
    const capabilities = {
      creative: {
        supports_evaluator: true,
        supported_formats: [{ capability_id: 'display-build' }],
      },
      governance: { creative_features: [{ feature_id: 'visual-quality' }] },
      experimental_features: features,
    };
    const requests = [];
    const result = await runStoryboard('https://agent.example/mcp', executable, {
      _profile: { tools, raw_capabilities: capabilities },
      agentTools: tools,
      contracts: ['creative_build_probe_runner'],
      context: { supports_evaluator: true },
      skip_controller_seeding: true,
      _client: {
        resetContext() {},
        async getAdcpCapabilities(request) {
          requests.push(request);
          return { success: true, data: { ...capabilities, context: request.context } };
        },
      },
    });

    assert.equal(requests.length, 1, 'the declared evaluator must execute its capability contract');
    const step = result.phases[0].steps.find(entry => entry.step_id === 'confirm_experimental_feature');
    assert.equal(step.passed, features.includes('creative.evaluator'), JSON.stringify(step));
  }
});

test('phase capability gates do not dispatch dependents with unresolved context', async () => {
  const storyboard = {
    id: 'phase_capability_cascade_regression',
    version: '1.0',
    title: 'Phase capability cascade regression',
    category: 'media_buy',
    summary: 'Regression',
    narrative: 'Regression',
    agent: { interaction_model: 'single_agent', capabilities: [] },
    caller: { role: 'buyer' },
    phases: [
      {
        id: 'setup',
        title: 'Setup',
        requires_capability: {
          path: 'creative.has_creative_library',
          equals: true,
        },
        steps: [
          {
            id: 'create_buy',
            title: 'Create media buy',
            task: 'create_media_buy',
            stateful: true,
            sample_request: { brand_id: 'test' },
            context_outputs: [{ key: 'media_buy_id', path: 'media_buy_id' }],
          },
        ],
      },
      {
        id: 'state_transitions',
        title: 'State transitions',
        steps: [
          {
            id: 'pause_buy',
            title: 'Pause media buy',
            task: 'update_media_buy',
            stateful: true,
            sample_request: {
              media_buy_id: '$context.media_buy_id',
              paused: true,
            },
          },
        ],
      },
    ],
  };
  const dispatchedRequests = [];

  const result = await runStoryboard('https://agent.example/mcp', storyboard, {
    _profile: {
      tools: ['get_adcp_capabilities', 'create_media_buy', 'update_media_buy'],
      raw_capabilities: { creative: { has_creative_library: false } },
    },
    agentTools: ['get_adcp_capabilities', 'create_media_buy', 'update_media_buy'],
    _client: {
      resetContext() {},
      async createMediaBuy(request) {
        dispatchedRequests.push(request);
        throw new Error('capability-gated setup must not execute');
      },
      async updateMediaBuy(request) {
        dispatchedRequests.push(request);
        throw new Error('dependent phase must not execute');
      },
    },
  });

  assert.deepEqual(dispatchedRequests, []);
  assert.equal(result.failed_count, 0);
  assert.equal(result.phases[0].steps[0].skip_reason, 'not_applicable');
  const dependent = result.phases[1].steps[0];
  assert.equal(dependent.skip_reason, 'capability_prerequisite_unavailable');
  assert.equal(dependent.skip.reason, 'not_applicable');
  assert.match(dependent.skip.detail, /create_buy.*not_applicable/);
});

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

test('inventory-list storyboards skip sellers that declare property-list support false', async () => {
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
      path: 'media_buy.execution.targeting.property_list',
      equals: true,
    });

    const tools = ['get_adcp_capabilities', ...storyboard.required_tools, 'comply_test_controller'];
    const result = await runStoryboard('https://agent.example/mcp', storyboard, {
      _profile: {
        tools,
        raw_capabilities: {
          media_buy: { execution: { targeting: { property_list: false } } },
        },
      },
      agentTools: tools,
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 1);
    assert.equal(result.phases[0].phase_id, 'capability_unsupported');
    assert.equal(result.phases[0].steps[0].skip_reason, 'capability_unsupported');
    assert.match(result.phases[0].steps[0].error, /execution\.targeting\.property_list/);
  }
});

test('inventory-list no-match requires canonical rejection and fails accepted buys', async () => {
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
  const keepChecks = new Set(['error_code']);
  const storyboard = {
    ...source,
    prerequisites: undefined,
    phases: source.phases.slice(1).map(phase => ({
      ...phase,
      steps: phase.steps.map(step => ({
        ...step,
        validations: step.validations.filter(validation => keepChecks.has(validation.check)),
      })),
    })),
  };
  const tools = ['get_adcp_capabilities', 'create_media_buy', 'comply_test_controller'];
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
        media_buy: { execution: { targeting: { property_list: true } } },
      },
    },
  };

  const rejection = await runStoryboard('https://agent.example/mcp', storyboard, {
    ...baseOptions,
    _client: {
      resetContext() {},
      async createMediaBuy(request) {
        return {
          success: false,
          data: {
            errors: [{
              code: 'PRODUCT_UNAVAILABLE',
              message: 'The property list matches no inventory',
            }],
            context: request.context,
          },
        };
      },
    },
  });
  assert.equal(rejection.overall_passed, true);
  assert.equal(rejection.passed_count, 1);

  const accepted = await runStoryboard('https://agent.example/mcp', storyboard, {
    ...baseOptions,
    _client: {
      resetContext() {},
      async createMediaBuy(request) {
        return {
          success: true,
          data: {
            media_buy_id: 'silent-buy',
            packages: [{ targeting_overlay: request.packages[0].targeting_overlay }],
            context: request.context,
          },
        };
      },
    },
  });
  assert.equal(accepted.overall_passed, false);
  assert.equal(accepted.failed_count, 1);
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

test('runStoryboard skips a not_contains-gated phase when the array contains the excluded value', async () => {
  const storyboard = {
    id: 'phase_not_contains_regression',
    version: '1.0',
    title: 'Phase not-contains regression',
    category: 'error_compliance',
    summary: 'Regression',
    narrative: 'Regression',
    agent: { interaction_model: 'single_agent', capabilities: [] },
    caller: { role: 'buyer' },
    phases: [
      {
        id: 'unsupported_operator_billing',
        title: 'Unsupported operator billing',
        requires_capability: {
          path: 'account.supported_billing',
          not_contains: 'operator',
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
  assert.match(result.phases[0].steps[0].error, /must not contain "operator"/);
});

test('audience_buy_flow runs the member push only for sellers that accept inline pushes', async () => {
  // adcp#8998: from 3.3 a seller can declare audience_targeting without
  // inline member push (adcp#8996). Its push, positive buy and delivery
  // phases grade not_applicable; setup and the unbound-audience rejection
  // still run. Needs any_of and object-subset contains (adcp-client#3711).
  const source = loadMediaBuyStoryboard('audience_buy_flow');
  const storyboard = {
    ...source,
    prerequisites: undefined,
    fixtures: undefined,
    phases: source.phases.map(phase => ({
      ...phase,
      steps: phase.steps.map(step => ({ ...step, validations: [] })),
    })),
  };
  const tools = ['get_adcp_capabilities', 'sync_accounts', ...storyboard.required_tools];
  const gated = ['audience_binding', 'create_buy_with_audience', 'delivery_check'];
  const run = async methods => {
    const calls = [];
    const result = await runStoryboard('https://seller.example/mcp', storyboard, {
      protocol: 'mcp',
      _profile: {
        name: 'Audience seller',
        tools,
        raw_capabilities: {
          media_buy: {
            audience_targeting: {
              supported_identifier_types: ['hashed_email'],
              ...(methods === undefined ? {} : { supported_activation_methods: methods }),
            },
          },
        },
      },
      agentTools: tools,
      _client: {
        async executeTask(name) {
          calls.push(name);
          return {
            success: true,
            data: {
              accounts: [{ account_id: 'acct-1', status: 'active' }],
              products: [],
              audiences: [{ audience_id: 'acmeoutdoor-loyal-customers', action: 'created' }],
              media_buy_id: 'mb-1',
              success: true,
            },
          };
        },
      },
    });
    const skippedPhases = result.phases
      .filter(phase => phase.steps.every(step => step.skipped && step.skip?.reason === 'not_applicable'))
      .map(phase => phase.phase_id);
    return { calls, skippedPhases };
  };

  const noPush = await run([
    { pattern: 'tmp_identity_match', buyer_agent: { agent_url: 'https://buyer.example/a2a' } },
    { pattern: 'dataset_query', vendor: { domain: 'data-cloud.example' } },
  ]);
  assert.deepEqual(noPush.skippedPhases, gated);
  assert.ok(!noPush.calls.includes('sync_audiences'), 'no member push is sent to a no-push seller');
  assert.ok(noPush.calls.includes('create_media_buy'), 'the unbound-audience rejection still runs');

  for (const methods of [undefined, [{ pattern: 'sync_audiences' }, { pattern: 'dataset_query', vendor: { domain: 'd.example' } }]]) {
    const push = await run(methods);
    assert.deepEqual(push.skippedPhases, [], JSON.stringify(methods));
    assert.ok(push.calls.includes('sync_audiences'));
  }
});

test('runStoryboard structurally matches object-valued governance task gates', async () => {
  const storyboardPath = path.join(
    __dirname,
    '..',
    'static',
    'compliance',
    'source',
    'specialisms',
    'signal-marketplace',
    'scenarios',
    'governance_denied.yaml'
  );
  const storyboard = YAML.parse(fs.readFileSync(storyboardPath, 'utf8'));
  const profile = {
    tools: ['get_adcp_capabilities', ...storyboard.required_tools],
    raw_capabilities: {
      adcp: {
        governance_enforcement: {
          tasks: [{ modes: ['signed_context'], task: 'activate_signal' }],
        },
      },
    },
  };

  // Strip executable work to isolate the affirmative gate path without
  // dispatching any storyboard steps over the network.
  const result = await runStoryboard(
    'https://agent.example/mcp',
    { ...storyboard, prerequisites: undefined, phases: [] },
    {
      _profile: profile,
      agentTools: profile.tools,
    }
  );

  assert.equal(result.overall_passed, true);
  assert.equal(result.phases[0].phase_id, 'no_phases');
  assert.equal(result.phases[0].steps[0].skip_reason, 'no_phases');
});

test('online media-buy governance proofs do not apply to signed-context-only sellers', async () => {
  const storyboardPath = path.join(
    __dirname,
    '..',
    'static',
    'compliance',
    'source',
    'protocols',
    'media-buy',
    'scenarios',
    'governance_conditions.yaml'
  );
  const storyboard = YAML.parse(fs.readFileSync(storyboardPath, 'utf8'));
  const baseProfile = {
    tools: ['get_adcp_capabilities', ...storyboard.required_tools],
    raw_capabilities: {
      adcp: {
        governance_enforcement: {
          tasks: [{ task: 'create_media_buy', modes: ['signed_context'] }],
        },
      },
    },
  };
  const nonExecutable = { ...storyboard, prerequisites: undefined, phases: [] };

  const signedOnly = await runStoryboard('https://agent.example/mcp', nonExecutable, {
    _profile: baseProfile,
    agentTools: baseProfile.tools,
  });
  assert.equal(signedOnly.overall_passed, true);
  assert.equal(signedOnly.phases[0].phase_id, 'capability_unsupported');
  assert.equal(signedOnly.phases[0].steps[0].skip_reason, 'capability_unsupported');
});

function loadBillingGateStoryboard() {
  return YAML.parse(fs.readFileSync(path.join(
    __dirname, '..', 'static', 'compliance', 'source', 'universal', 'billing-gate-dispatch.yaml'
  ), 'utf8'));
}

test('billing gate skips phases when account capabilities are absent', async () => {
  const storyboard = loadBillingGateStoryboard();
  const perAgentPhases = storyboard.phases.filter(phase => phase.id.startsWith('per_agent_gate_'));
  const capabilityDiscovery = storyboard.phases.find(phase => phase.id === 'capability_discovery');

  assert.equal(capabilityDiscovery.optional, undefined);
  assert.deepEqual(capabilityDiscovery.requires_capability, { path: 'account', present: true });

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

  const dispatchedTasks = [];
  const tools = ['get_adcp_capabilities', ...storyboard.required_tools, 'comply_test_controller'];
  const result = await runStoryboard('https://agent.example/mcp', storyboard, {
    _profile: {
      tools,
      raw_capabilities: { media_buy: {} },
    },
    agentTools: tools,
    skip_controller_seeding: true,
    _client: {
      resetContext() {},
      async getAdcpCapabilities() {
        dispatchedTasks.push('get_adcp_capabilities');
        throw new Error('account-gated discovery must not execute');
      },
      async syncAccounts() {
        dispatchedTasks.push('sync_accounts');
        throw new Error('dependent billing gates must not execute');
      },
    },
  });

  assert.deepEqual(dispatchedTasks, []);
  assert.equal(result.overall_passed, true);
  assert.equal(result.failed_count, 0);
  const phases = Object.fromEntries(result.phases.map(phase => [phase.phase_id, phase]));
  assert.equal(phases.capability_discovery.steps[0].skip_reason, 'not_applicable');
  for (const phaseId of [
    'capability_gate_operator',
    'capability_gate_agent',
    'capability_gate_advertiser',
  ]) {
    assert.equal(phases[phaseId].steps[0].skip_reason, 'not_applicable');
    assert.equal(phases[phaseId].steps[0].skip.reason, 'not_applicable');
  }
});

for (const { name, supportedBilling, missingDeclaration } of [
  { name: 'operator billing with omitted-value rejection probes', supportedBilling: ['operator'] },
  { name: 'all billing values with no rejection probes', supportedBilling: ['operator', 'agent', 'advertiser'] },
  { name: 'a missing supported_billing declaration', supportedBilling: ['operator'], missingDeclaration: true },
]) {
  test(`billing gate grades ${name}`, async () => {
    const storyboard = loadBillingGateStoryboard();
    // Exercise all source phases and field validations with the real SDK verdict;
    // schema fetching is independent of this required-phase regression.
    const executable = {
      ...storyboard,
      phases: storyboard.phases.map(phase => ({
        ...phase,
        steps: phase.steps.map(step => ({
          ...step,
          validations: step.validations.filter(validation => validation.check !== 'response_schema'),
        })),
      })),
    };
    const account = {
      supported_billing: supportedBilling,
      supported_account_currency_modes: ['fixed'],
    };
    const tools = ['get_adcp_capabilities', ...storyboard.required_tools, 'comply_test_controller'];
    const capabilityRequests = [];
    const rejectedBilling = [];
    const result = await runStoryboard('https://agent.example/mcp', executable, {
      _profile: { tools, raw_capabilities: { account } },
      agentTools: tools,
      test_kit: { commercial_relationship: 'direct' },
      skip_controller_seeding: true,
      _client: {
        resetContext() {},
        async getAdcpCapabilities(request) {
          capabilityRequests.push(request);
          return {
            success: true,
            data: {
              account: missingDeclaration ? { supported_account_currency_modes: ['fixed'] } : account,
              context: request.context,
            },
          };
        },
        async syncAccounts(request) {
          rejectedBilling.push(request.accounts[0].billing);
          return {
            success: true,
            data: {
              accounts: [{
                action: 'failed',
                status: 'rejected',
                errors: [{ code: 'BILLING_NOT_SUPPORTED', recovery: 'correctable', details: { scope: 'capability' } }],
              }],
              context: request.context,
            },
          };
        },
      },
    });

    assert.equal(capabilityRequests.length, 1);
    const discovery = result.phases.find(phase => phase.phase_id === 'capability_discovery');
    assert.equal(discovery.passed, !missingDeclaration);
    assert.equal(discovery.steps.some(step => !step.skipped && step.passed), !missingDeclaration);
    assert.equal(result.overall_passed, !missingDeclaration);
    if (!missingDeclaration) {
      assert.equal(result.failed_count, 0);
      assert.deepEqual(rejectedBilling.sort(), ['operator', 'agent', 'advertiser'].filter(value => !supportedBilling.includes(value)).sort());
      for (const billing of supportedBilling) {
        const gate = result.phases.find(phase => phase.phase_id === `capability_gate_${billing}`);
        assert.ok(gate.steps.every(step => step.skipped && step.skip_reason === 'not_applicable'));
      }
      for (const phaseId of ['per_agent_gate_reject', 'per_agent_gate_recover']) {
        const gate = result.phases.find(phase => phase.phase_id === phaseId);
        assert.ok(gate.steps.every(step => step.skipped), 'direct billing must skip the per-agent passthrough probes');
      }
    }
  });
}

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

test('creative-library storyboards fail closed before tool execution', async () => {
  const cases = [
    {
      name: 'creative_fate_after_cancellation',
      gate: {
        path: 'creative.has_creative_library',
        equals: true,
      },
      capabilities: { creative: { has_creative_library: true } },
    },
    {
      name: 'list_creatives_filter_behavior',
      gate: {
        path: 'creative.has_creative_library',
        equals: true,
      },
      capabilities: { creative: { has_creative_library: true } },
    },
    {
      name: 'available_actions',
      gates: [
        { path: 'media_buy.creative_approval_mode', equals: 'auto_approve' },
        { path: 'creative.has_creative_library', equals: true },
      ],
      capabilities: {
        creative: { has_creative_library: true },
        media_buy: { creative_approval_mode: 'auto_approve' },
      },
      otherGateFailure: {
        creative: { has_creative_library: true },
        media_buy: { creative_approval_mode: 'require_human' },
      },
    },
    {
      name: 'pending_creatives_to_start',
      gates: [
        { path: 'media_buy.creative_approval_mode', equals: 'auto_approve' },
        { path: 'creative.has_creative_library', equals: true },
        { path: 'media_buy.accepts_create_without_creatives', equals: true },
      ],
      capabilities: {
        creative: { has_creative_library: true },
        media_buy: {
          creative_approval_mode: 'auto_approve',
          accepts_create_without_creatives: true,
        },
      },
      otherGateFailure: {
        creative: { has_creative_library: true },
        media_buy: { creative_approval_mode: 'require_human' },
      },
    },
    {
      name: 'dependency_impairment',
      gates: [
        { path: 'media_buy.propagation_surfaces', contains: 'snapshot' },
        { path: 'creative.has_creative_library', equals: true },
      ],
      capabilities: {
        creative: { has_creative_library: true },
        media_buy: { propagation_surfaces: ['snapshot'] },
      },
      otherGateFailure: {
        creative: { has_creative_library: true },
        media_buy: { propagation_surfaces: ['webhook'] },
      },
    },
    {
      name: 'dependency_impairment_cardinality',
      gates: [
        { path: 'media_buy.propagation_surfaces', contains: 'snapshot' },
        { path: 'creative.has_creative_library', equals: true },
      ],
      capabilities: {
        creative: { has_creative_library: true },
        media_buy: { propagation_surfaces: ['snapshot'] },
      },
      otherGateFailure: {
        creative: { has_creative_library: true },
        media_buy: { propagation_surfaces: ['out_of_band'] },
      },
    },
    {
      name: 'per_creative_conversion_attribution',
      gates: [
        {
          path: 'media_buy.conversion_tracking.per_creative_attribution',
          equals: true,
        },
        { path: 'creative.has_creative_library', equals: true },
      ],
      capabilities: {
        creative: { has_creative_library: true },
        media_buy: { conversion_tracking: { per_creative_attribution: true } },
      },
      otherGateFailure: {
        creative: { has_creative_library: true },
        media_buy: { conversion_tracking: { per_creative_attribution: false } },
      },
    },
  ];

  for (const item of cases) {
    const storyboard = loadMediaBuyStoryboard(item.name);
    if (item.gate) {
      assert.deepEqual(storyboard.requires_capability, item.gate);
    } else {
      assert.deepEqual(storyboard.requires_all_capabilities, item.gates);
    }

    const tools = ['get_adcp_capabilities', ...storyboard.required_tools, 'comply_test_controller'];
    const librarylessCapabilities = structuredClone(item.capabilities);
    librarylessCapabilities.creative = { has_creative_library: false };
    const libraryless = await runStoryboard('https://agent.example/mcp', storyboard, {
      _profile: { tools, raw_capabilities: librarylessCapabilities },
      agentTools: tools,
    });

    assert.equal(libraryless.overall_passed, true, item.name);
    assert.equal(libraryless.skipped_count, 1, item.name);
    assert.equal(libraryless.phases[0].phase_id, 'capability_unsupported', item.name);
    assert.equal(
      libraryless.phases[0].steps[0].skip_reason,
      'capability_unsupported',
      item.name
    );
    assert.match(libraryless.phases[0].steps[0].error, /creative\.has_creative_library/);

    const applicable = await runStoryboard(
      'https://agent.example/mcp',
      { ...storyboard, prerequisites: undefined, fixtures: undefined, phases: [] },
      {
        _profile: { tools, raw_capabilities: item.capabilities },
        agentTools: tools,
      }
    );
    assert.equal(applicable.overall_passed, true, item.name);
    assert.equal(applicable.phases[0].phase_id, 'no_phases', item.name);

    if (item.otherGateFailure) {
      const outsideOtherScope = await runStoryboard(
        'https://agent.example/mcp',
        storyboard,
        {
          _profile: { tools, raw_capabilities: item.otherGateFailure },
          agentTools: tools,
        }
      );
      assert.equal(outsideOtherScope.overall_passed, true, item.name);
      assert.equal(outsideOtherScope.phases[0].phase_id, 'capability_unsupported', item.name);
    }
  }
});

test('every required seller scenario using library tools has a library capability gate', () => {
  const index = YAML.parse(
    fs.readFileSync(
      path.join(mediaBuyScenariosPath, '..', 'index.yaml'),
      'utf8'
    )
  );
  const libraryTools = new Set(['sync_creatives', 'list_creatives']);

  for (const id of index.requires_scenarios) {
    const storyboard = loadMediaBuyStoryboard(id.split('/').at(-1));
    if (!(storyboard.required_tools || []).some(tool => libraryTools.has(tool))) continue;

    const gates = [
      ...(storyboard.requires_capability ? [storyboard.requires_capability] : []),
      ...(storyboard.requires_all_capabilities || []),
    ];
    assert.ok(
      gates.some(
        gate => gate.path === 'creative.has_creative_library' && gate.equals === true
      ),
      `${id} uses creative-library tools without a creative.has_creative_library gate`
    );
  }
});

test('direct creative-library phases are gated without blocking later lifecycle phases', () => {
  const sourceRoot = path.join(
    __dirname,
    '..',
    'static',
    'compliance',
    'source'
  );
  const indexPaths = [
    path.join(sourceRoot, 'protocols', 'media-buy', 'index.yaml'),
    ...['sales-guaranteed', 'sales-broadcast-tv', 'sales-proposal-mode'].map(name =>
      path.join(sourceRoot, 'specialisms', name, 'index.yaml')
    ),
  ];
  const libraryTools = new Set(['sync_creatives', 'list_creatives']);

  for (const indexPath of indexPaths) {
    const index = YAML.parse(fs.readFileSync(indexPath, 'utf8'));
    for (const phase of index.phases || []) {
      if (!(phase.steps || []).some(step => libraryTools.has(step.task))) continue;
      assert.deepEqual(
        phase.requires_capability,
        { path: 'creative.has_creative_library', equals: true },
        `${index.id}/${phase.id} uses creative-library tools without a phase gate`
      );
    }
  }

  const expectedDownstreamDependencies = new Map([
    ['sales_guaranteed/delivery_monitoring', ['confirm_approved']],
    ['sales_broadcast_tv/delivery_monitoring', ['create_buy']],
    ['sales_broadcast_tv/reconciliation', ['delivery_monitoring']],
    ['sales_proposal_mode/delivery', ['accept_proposal']],
  ]);
  for (const indexPath of indexPaths.slice(1)) {
    const index = YAML.parse(fs.readFileSync(indexPath, 'utf8'));
    for (const phase of index.phases || []) {
      const key = `${index.id}/${phase.id}`;
      if (!expectedDownstreamDependencies.has(key)) continue;
      assert.deepEqual(phase.depends_on, expectedDownstreamDependencies.get(key), key);
      assert.ok(!phase.depends_on.includes('creative_sync'), key);
    }
  }
});

test('product refinement requires the advertised refine buying mode', async () => {
  const storyboard = loadMediaBuyStoryboard('refine_products');
  assert.deepEqual(storyboard.requires_capability, {
    path: 'media_buy.buying_modes',
    contains: 'refine',
  });

  const tools = ['get_adcp_capabilities', ...storyboard.required_tools, 'comply_test_controller'];
  const unsupported = await runStoryboard('https://agent.example/mcp', storyboard, {
    _profile: {
      tools,
      raw_capabilities: { media_buy: { buying_modes: ['brief'] } },
    },
    agentTools: tools,
  });
  assert.equal(unsupported.overall_passed, true);
  assert.equal(unsupported.phases[0].phase_id, 'capability_unsupported');
  assert.match(unsupported.phases[0].steps[0].error, /media_buy\.buying_modes/);

  const supported = await runStoryboard(
    'https://agent.example/mcp',
    { ...storyboard, prerequisites: undefined, phases: [] },
    {
      _profile: {
        tools,
        raw_capabilities: { media_buy: { buying_modes: ['brief', 'refine'] } },
      },
      agentTools: tools,
    }
  );
  assert.equal(supported.overall_passed, true);
  assert.equal(supported.phases[0].phase_id, 'no_phases');
});

// Exercise the authored phases, gates, context extraction, cascade, and filter
// assertions through the runner. Schema validation is covered separately; this
// client stub returns only the fields needed by the filtering contract.
async function runProductFilterBehavior(buyingModes, brokenMode) {
  const { runCatalogReportingStoryboard: runProductStoryboard } = require('../server/src/compliance/catalog-reporting-runner.ts');
  const storyboard = loadMediaBuyStoryboard('product_filter_behavior');
  const executable = {
    ...storyboard,
    prerequisites: undefined,
    fixtures: undefined,
    phases: storyboard.phases.map(phase => ({
      ...phase,
      steps: phase.steps.map(step => ({
        ...step,
        validations: step.validations.filter(validation => validation.check !== 'response_schema'),
      })),
    })),
  };
  const tools = ['get_adcp_capabilities', ...storyboard.required_tools];
  const requests = [];
  const result = await runProductStoryboard('https://agent.example/mcp', executable, {
    _profile: {
      tools,
      raw_capabilities: {
        media_buy: buyingModes === undefined ? {} : { buying_modes: buyingModes },
      },
    },
    agentTools: tools,
    skip_controller_seeding: true,
    _client: {
      resetContext() {},
      async getProducts(request) {
        requests.push(request);
        if (request.buying_mode !== 'brief' && !buyingModes?.includes(request.buying_mode)) {
          throw new Error(`Unsupported buying mode: ${request.buying_mode}`);
        }
        const matchingProduct = {
          product_id: request.buying_mode === 'wholesale'
            ? 'filter_behavior_matching_olv'
            : 'product-returned-by-brief',
          channels: ['olv'],
          delivery_type: 'non_guaranteed',
        };
        const products = request.buying_mode === 'refine' || request.filters?.delivery_type === 'guaranteed'
          ? [] : [matchingProduct];
        if (request.buying_mode === brokenMode) {
          const leaked = request.buying_mode === 'refine' ? matchingProduct : {
            product_id: 'filter_behavior_negative_channel',
            channels: ['display'],
            delivery_type: 'guaranteed',
          };
          // This test isolates cascade behavior, so fail the first-product
          // predicates even on runners that predate field_excludes.
          products.unshift(leaked);
        }
        return { success: true, data: { products, context: request.context } };
      },
    },
  });
  const steps = Object.fromEntries(result.phases.map(phase => [phase.phase_id, phase.steps[0]]));
  return { result, requests, steps };
}

test('product filters always test brief and independently test each advertised optional mode', async t => {
  for (const buyingModes of [
    undefined,
    ['brief'],
    ['brief', 'wholesale'],
    ['brief', 'refine'],
    ['brief', 'wholesale', 'refine'],
    ['wholesale'],
    ['refine'],
  ]) {
    await t.test(buyingModes?.join(', ') ?? 'buying_modes absent (defaults to brief)', async () => {
      const { result, requests, steps } = await runProductFilterBehavior(buyingModes);
      const expectedModes = ['brief', 'brief',
        ...(buyingModes?.includes('wholesale') ? ['wholesale', 'wholesale'] : []),
        ...(buyingModes?.includes('refine') ? ['refine'] : [])];
      assert.deepEqual(requests.map(request => request.buying_mode), expectedModes);
      assert.equal(result.overall_passed, true);
      assert.equal(result.failed_count, 0);
      assert.equal(result.passed_count, expectedModes.length);
      assert.equal(result.skipped_count, 5 - expectedModes.length);
      assert.equal(steps.brief_filters.passed, true);
      assert.ok(!steps.brief_filters.skipped, 'universal brief coverage must execute');

      for (const mode of ['wholesale', 'refine']) {
        const step = steps[`${mode}_filters`];
        if (buyingModes?.includes(mode)) {
          assert.equal(step.passed, true);
          assert.ok(!step.skipped, `${mode} coverage must execute when advertised`);
        } else {
          assert.equal(step.skip_reason, 'not_applicable');
          assert.equal(step.skip.reason, 'not_applicable');
        }
      }
      const refineRequest = requests.find(request => request.buying_mode === 'refine');
      if (refineRequest) {
        assert.equal(refineRequest.refine[0].product_id, 'product-returned-by-brief');
      }
    });
  }
});

test('advertised refine still fails when the seller ignores replacement filters', async t => {
  for (const buyingModes of [['brief', 'refine'], ['brief', 'wholesale', 'refine']]) {
    await t.test(buyingModes.join(', '), async () => {
      const { result, requests, steps } = await runProductFilterBehavior(buyingModes, 'refine');
      assert.equal(result.overall_passed, false);
      assert.equal(result.failed_count, 1);
      assert.equal(steps.refine_filters.passed, false);
      assert.ok(!steps.refine_filters.skipped);
      assert.ok(steps.refine_filters.validations.some(validation => !validation.passed));
      assert.equal(requests.at(-1).refine[0].product_id, 'product-returned-by-brief');
    });
  }
});

test('a wholesale filter failure does not suppress supported refine coverage', async () => {
  const { result, requests, steps } = await runProductFilterBehavior(['brief', 'wholesale', 'refine'], 'wholesale');
  assert.deepEqual(requests.map(request => request.buying_mode), ['brief', 'brief', 'wholesale', 'refine']);
  assert.equal(result.overall_passed, false);
  assert.equal(result.failed_count, 1);
  assert.equal(steps.wholesale_filters.passed, false);
  assert.equal(steps.refine_filters.passed, true);
  assert.ok(!steps.refine_filters.skipped);
  assert.equal(requests.at(-1).refine[0].product_id, 'product-returned-by-brief');
});

test('a brief filter failure blocks dependent refine but leaves wholesale coverage independent', async t => {
  for (const buyingModes of [undefined, ['brief', 'refine'], ['brief', 'wholesale', 'refine']]) {
    await t.test(buyingModes?.join(', ') ?? 'buying_modes absent', async () => {
      const { result, requests, steps } = await runProductFilterBehavior(buyingModes, 'brief');
      assert.equal(result.overall_passed, false);
      assert.equal(steps.brief_filters.passed, false);
      assert.deepEqual(requests.map(request => request.buying_mode),
        buyingModes?.includes('wholesale') ? ['brief', 'wholesale', 'wholesale'] : ['brief']);
      assert.equal(steps.refine_filters.skip_reason,
        buyingModes?.includes('refine') ? 'prerequisite_failed' : 'not_applicable');
      if (buyingModes?.includes('wholesale')) {
        assert.equal(steps.wholesale_filters.passed, true);
        assert.ok(!steps.wholesale_filters.skipped);
      }
    });
  }
});

test('advanced delivery reporting dispatches wholesale discovery only to opted-in sellers', async () => {
  for (const name of ['advanced_delivery_reporting', 'time_based_delivery_reporting']) {
    const storyboard = loadMediaBuyStoryboard(name);
    const executable = {
      ...storyboard,
      // Isolate the buying-mode gate from unrelated account setup. Retain
      // the actual product/pricing declarations and resolver, whose catalog
      // discovery replaced the old authored discover_product step.
      prerequisites: undefined,
      fixtures: { ...storyboard.fixtures, accounts: undefined },
    };
    const tools = ['get_adcp_capabilities', ...storyboard.required_tools, 'comply_test_controller'];

    for (const buyingModes of [undefined, ['brief'], ['brief', 'wholesale']]) {
      const requests = [];
      const result = await runStoryboard('https://agent.example/mcp', executable, {
        _profile: {
          tools,
          raw_capabilities: {
            media_buy: buyingModes ? { buying_modes: buyingModes } : {},
          },
        },
        _controllerCapabilities: { detected: true, scenarios: [] },
        agentTools: tools,
        _client: {
          resetContext() {},
          async executeTask(task, request) {
            assert.equal(task, 'get_products', name);
            assert.ok(buyingModes?.includes('wholesale'), 'an unadvertised wholesale read must never dispatch');
            requests.push(request);
            return { success: true, status: 'completed', data: {
              products: [], cache_scope: 'account', wholesale_feed_version: 'gate-test',
            } };
          },
        },
      });

      assert.equal(result.overall_passed, true, JSON.stringify(result));
      if (buyingModes?.includes('wholesale')) {
        assert.equal(requests.length, 1, name);
        assert.equal(requests[0].buying_mode, 'wholesale', name);
        assert.equal(result.failed_count, 0, name);
        assert.equal(result.passed_count, 0, 'a valid catalog no-match is not a feature pass');
        assert.equal(result.skipped_count, 1, name);
        assert.ok(result.coverage_gaps?.some(gap => gap.reason === 'fixture_unsatisfied'), name);
        assert.equal(result.fixture_resolutions[0].status, 'unsatisfied', name);
      } else {
        assert.deepEqual(requests, [], name);
        assert.equal(result.phases[0].steps[0].skip_reason, 'capability_unsupported', name);
        assert.equal(result.passed_count, 0, name);
      }
    }
  }
});

test('proposal finalize skips unsupported replay while still executing the committed proposal', async () => {
  const storyboard = loadMediaBuyStoryboard('proposal_finalize');
  const executable = {
    ...storyboard,
    prerequisites: undefined,
    phases: storyboard.phases
      .filter(phase => ['finalize_proposal', 'finalize_replay', 'accept_proposal', 'unknown_proposal_references'].includes(phase.id))
      .map(phase => ({
        ...phase,
        steps: phase.steps.map(step => ({
          ...step,
          validations: step.validations.filter(validation => phase.id === 'unknown_proposal_references'
            ? validation.check === 'error_code'
            : validation.check !== 'response_schema'),
        })),
      })),
  };
  const tools = ['get_adcp_capabilities', ...storyboard.required_tools, 'comply_test_controller'];

  for (const [supported, brokenReplay] of [[false, false], [true, false], [true, true]]) {
    const finalizedRequests = [];
    const acceptedRequests = [];
    const unknownReferenceRequests = [];
    const unknownProposalError = {
      success: false,
      data: { errors: [{ code: 'PROPOSAL_NOT_FOUND', message: 'Unknown proposal' }] },
    };
    const result = await runStoryboard('https://agent.example/mcp', executable, {
      _profile: {
        tools,
        raw_capabilities: {
          media_buy: { supports_proposals: true },
          adcp: { idempotency: { supported } },
        },
      },
      agentTools: tools,
      context: {
        proposal_id: 'proposal-replay-test',
        finalize_idempotency_key: '550e8400-e29b-41d4-a716-446655440000',
      },
      _client: {
        resetContext() {},
        async getProducts(request) {
          if (request.refine[0].proposal_id === 'prop_unknown_proposal_not_found') {
            unknownReferenceRequests.push(request);
            return unknownProposalError;
          }
          finalizedRequests.push(request);
          return {
            success: true,
            data: {
              replayed: supported && !brokenReplay && finalizedRequests.length > 1,
              proposals: [{
                proposal_id: 'proposal-replay-test',
                insertion_order: { io_id: 'io-replay-test' },
                expires_at: '2099-06-30T23:59:59Z',
              }],
            },
          };
        },
        async createMediaBuy(request) {
          if (request.proposal_id === 'prop_unknown_proposal_not_found') {
            unknownReferenceRequests.push(request);
            return unknownProposalError;
          }
          acceptedRequests.push(request);
          return { success: true, data: { media_buy_id: 'accepted-replay-test' } };
        },
      },
    });

    assert.equal(result.overall_passed, !brokenReplay, JSON.stringify(result.phases));
    assert.equal(finalizedRequests.length, supported ? 2 : 1);
    assert.equal(acceptedRequests.length, 1, 'replay opt-out must not skip acceptance');
    assert.equal(unknownReferenceRequests.length, 2, 'replay opt-out must not skip unknown-reference checks');
    assert.equal(acceptedRequests[0].io_acceptance.io_id, 'io-replay-test');
    const replay = result.phases.flatMap(phase => phase.steps)
      .find(step => step.step_id === 'get_products_finalize_replay');
    if (supported) {
      assert.deepEqual(finalizedRequests[1], finalizedRequests[0]);
      assert.equal(replay.passed, !brokenReplay, 'an advertised but broken replay must still fail');
    } else {
      assert.equal(replay.skip_reason, 'not_applicable');
      assert.equal(result.failed_count, 0);
    }
  }
});

test('measurement acceptance is split from the universal rejection scenario', async () => {
  const rejected = loadMediaBuyStoryboard('measurement_terms_rejected');
  const accepted = loadMediaBuyStoryboard('measurement_terms_accepted');
  assert.deepEqual(rejected.phases.map(phase => phase.id), [
    'discover_products',
    'reject_terms',
  ]);
  assert.equal(rejected.requires_capability, undefined);
  assert.deepEqual(accepted.requires_capability, {
    path: 'media_buy.measurement_terms_acceptance',
    equals: true,
  });
  const scenarioIndexes = [
    path.join(mediaBuyScenariosPath, '..', 'index.yaml'),
    ...['sales-guaranteed', 'sales-broadcast-tv', 'sales-proposal-mode'].map(name =>
      path.join(
        __dirname,
        '..',
        'static',
        'compliance',
        'source',
        'specialisms',
        name,
        'index.yaml'
      )
    ),
  ];
  for (const indexPath of scenarioIndexes) {
    const index = YAML.parse(fs.readFileSync(indexPath, 'utf8'));
    assert.ok(index.requires_scenarios.includes('media_buy_seller/measurement_terms_rejected'));
    assert.ok(index.requires_scenarios.includes('media_buy_seller/measurement_terms_accepted'));
  }

  const schema = JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        '..',
        'static',
        'schemas',
        'source',
        'protocol',
        'get-adcp-capabilities-response.json'
      ),
      'utf8'
    )
  );
  const capability = schema.properties.media_buy.properties.measurement_terms_acceptance;
  assert.equal(capability.type, 'boolean');
  assert.equal(capability.default, false);
  assert.equal(capability['x-added-in'], '3.2.0');
  assert.match(capability.description, /TERMS_REJECTED/);

  const tools = ['get_adcp_capabilities', ...accepted.required_tools, 'comply_test_controller'];
  const unsupported = await runStoryboard('https://agent.example/mcp', accepted, {
    _profile: {
      tools,
      raw_capabilities: { media_buy: { measurement_terms_acceptance: false } },
    },
    agentTools: tools,
  });
  assert.equal(unsupported.overall_passed, true);
  assert.equal(unsupported.phases[0].phase_id, 'capability_unsupported');

  const supported = await runStoryboard(
    'https://agent.example/mcp',
    { ...accepted, prerequisites: undefined, phases: [] },
    {
      _profile: {
        tools,
        raw_capabilities: { media_buy: { measurement_terms_acceptance: true } },
      },
      agentTools: tools,
    }
  );
  assert.equal(supported.overall_passed, true);
  assert.equal(supported.phases[0].phase_id, 'no_phases');

  const expectedTerms = {
    billing_measurement: {
      vendor: { domain: 'summit-measurement.example' },
      measurement_window: 'c7',
      max_variance_percent: 10,
    },
    makegood_policy: { available_remedies: ['credit'] },
  };
  let submittedTerms;
  const executable = {
    ...accepted,
    prerequisites: undefined,
    phases: accepted.phases.map(phase => ({
      ...phase,
      steps: phase.steps.map(step => ({ ...step, validations: [] })),
    })),
  };
  const workflow = await runStoryboard('https://agent.example/mcp', executable, {
    _profile: {
      tools,
      raw_capabilities: { media_buy: { measurement_terms_acceptance: true } },
    },
    agentTools: tools,
    _client: {
      resetContext() {},
      async getProducts() {
        return {
          success: true,
          data: {
            products: [{
              product_id: 'measurement-product',
              pricing_options: [{ pricing_option_id: 'measurement-price', fixed_price: 12 }],
              measurement_terms: expectedTerms,
            }],
          },
        };
      },
      async createMediaBuy(request) {
        submittedTerms = request.packages[0].measurement_terms;
        return {
          success: true,
          data: {
            media_buy_id: 'measurement-buy',
            packages: [{
              package_id: 'measurement-package',
              measurement_terms: submittedTerms,
            }],
            context: request.context,
          },
        };
      },
    },
  });
  assert.equal(workflow.overall_passed, true);
  assert.deepEqual(submittedTerms, expectedTerms);
});

test('measurement terms gate skips when the declaration is absent or arrives via a fetched capabilities response', async () => {
  const accepted = loadMediaBuyStoryboard('measurement_terms_accepted');
  const tools = ['get_adcp_capabilities', ...accepted.required_tools, 'comply_test_controller'];

  // Absent key via profile injection: media_buy is declared but
  // measurement_terms_acceptance is not. The coverage above only exercises
  // the explicit `false` case, and an absent key is what a seller that never
  // declares the capability actually sends (#7344).
  const absentKey = await runStoryboard('https://agent.example/mcp', accepted, {
    _profile: {
      tools,
      raw_capabilities: { media_buy: {} },
    },
    agentTools: tools,
  });
  assert.equal(absentKey.overall_passed, true);
  assert.equal(absentKey.phases[0].phase_id, 'capability_unsupported');
  assert.equal(absentKey.phases[0].steps[0].skip_reason, 'capability_unsupported');

  // Fetched-response shape: the production runner resolves the profile it
  // gates on from the agent's own get_adcp_capabilities response. Feed the
  // gate a real response payload (mock _client, wire shape with context
  // echo) instead of a hand-written literal: the response omits
  // measurement_terms_acceptance, so the gate must skip the scenario and no
  // storyboard task may be dispatched (#7344). Note the pinned SDK's
  // runStoryboard gates on the resolved profile only — it does not call
  // _client.getAdcpCapabilities for storyboard-level gates, and omitting
  // the profile leaves the gate unevaluated — so the fetch itself remains
  // the hosted runner / adcp-client half of #7344.
  const dispatchedTasks = [];
  const client = {
    resetContext() {},
    async getAdcpCapabilities(request) {
      dispatchedTasks.push('get_adcp_capabilities');
      return {
        success: true,
        data: { media_buy: {}, context: request.context },
      };
    },
    async getProducts() {
      dispatchedTasks.push('get_products');
      throw new Error('measurement_terms_accepted must not dispatch when the capability is undeclared');
    },
    async createMediaBuy() {
      dispatchedTasks.push('create_media_buy');
      throw new Error('measurement_terms_accepted must not dispatch when the capability is undeclared');
    },
  };
  const capabilitiesResponse = await client.getAdcpCapabilities({ context: {} });
  assert.equal(capabilitiesResponse.success, true);
  const liveFetch = await runStoryboard('https://agent.example/mcp', accepted, {
    _profile: { tools, raw_capabilities: capabilitiesResponse.data },
    agentTools: tools,
    skip_controller_seeding: true,
    _client: client,
  });
  assert.equal(liveFetch.overall_passed, true);
  assert.equal(liveFetch.phases[0].phase_id, 'capability_unsupported');
  assert.equal(liveFetch.phases[0].steps[0].skip_reason, 'capability_unsupported');
  assert.deepEqual(dispatchedTasks, ['get_adcp_capabilities']);
});

test('storyboard capability gates use the schema shape the runner evaluates', () => {
  // requires_capability is a single predicate or an any_of group; compound
  // AND gates belong in requires_all_capabilities. A malformed gate (e.g. `requires_capability:
  // { all: [...] }`) crashes the runner before any step executes.
  const sourceRoot = path.join(__dirname, '..', 'static', 'compliance', 'source');
  const matchers = ['equals', 'contains', 'not_contains', 'present'];
  const problems = [];
  const checkPredicate = (predicate, where) => {
    if (!predicate || typeof predicate !== 'object' || Array.isArray(predicate)) {
      problems.push(`${where}: predicate must be an object`);
      return;
    }
    // OR-composition (adcp-client#3711): an any_of group of two or more
    // predicates, with no sibling keys.
    if ('any_of' in predicate) {
      const siblings = Object.keys(predicate).filter(key => key !== 'any_of');
      if (siblings.length > 0) problems.push(`${where}: any_of cannot be combined with ${siblings.join(', ')}`);
      if (!Array.isArray(predicate.any_of) || predicate.any_of.length < 2) {
        problems.push(`${where}: any_of must list at least two predicates`);
        return;
      }
      predicate.any_of.forEach((entry, index) => checkPredicate(entry, `${where}.any_of[${index}]`));
      return;
    }
    if (typeof predicate.path !== 'string' || predicate.path.length === 0) {
      problems.push(`${where}: predicate is missing a string \`path\``);
    }
    const declared = matchers.filter(key => key in predicate);
    if (declared.length !== 1) {
      problems.push(`${where}: predicate must declare exactly one of ${matchers.join(', ')}`);
    }
  };
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.yaml')) continue;
      const doc = YAML.parse(fs.readFileSync(full, 'utf8'));
      if (!doc || typeof doc !== 'object' || !Array.isArray(doc.phases)) continue;
      const rel = path.relative(sourceRoot, full);
      if (doc.requires_capability !== undefined) {
        checkPredicate(doc.requires_capability, `${rel} requires_capability`);
      }
      if (doc.requires_all_capabilities !== undefined) {
        if (!Array.isArray(doc.requires_all_capabilities) || doc.requires_all_capabilities.length < 2) {
          problems.push(`${rel} requires_all_capabilities: must be an array of at least two predicates`);
        } else {
          doc.requires_all_capabilities.forEach((predicate, index) =>
            checkPredicate(predicate, `${rel} requires_all_capabilities[${index}]`));
        }
      }
      for (const phase of doc.phases) {
        if (phase && phase.requires_capability !== undefined) {
          checkPredicate(phase.requires_capability, `${rel} phase ${phase.id} requires_capability`);
        }
      }
    }
  };
  walk(sourceRoot);
  assert.deepEqual(problems, []);
});

// The source storyboard reads names the installed SDK's bundled schemas predate
// (media_buys[].media_buy_status), so grade it against this repo's schemas. The
// SDK requires published schema IDs, hence the rewritten copy.
let sourceSchemaRoot;
function sourceSchemas() {
  if (sourceSchemaRoot) return sourceSchemaRoot;
  const { canonicalizePublishedSchemaUris } = require('../scripts/build-schemas.cjs');
  const { BUILT_DIR, builtSchemaFiles, ensureBuiltSchemas, readBuiltSchema } = require('../scripts/built-schemas.cjs');
  const { version } = require('../package.json');
  ensureBuiltSchemas();
  sourceSchemaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-schemas-'));
  process.once('exit', () => fs.rmSync(sourceSchemaRoot, { recursive: true, force: true }));
  for (const file of builtSchemaFiles()) {
    const target = path.join(sourceSchemaRoot, path.relative(BUILT_DIR, file));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(canonicalizePublishedSchemaUris(readBuiltSchema(file), version)));
  }
  return sourceSchemaRoot;
}

// Execute the source baseline through the installed runner, including its response
// schemas and upstream checks. Capability differences must not strand the buy ID.
async function runNonGuaranteedLifecycle({ status, hasCreativeLibrary, pacingStatus = status, upstream = true, badContext = false }) {
  const storyboard = parseStoryboard(fs.readFileSync(path.join(
    __dirname, '..', 'static', 'compliance', 'source', 'specialisms', 'sales-non-guaranteed', 'index.yaml'
  ), 'utf8'));
  const phases = storyboard.phases.filter(phase => ['create_buy', 'monitor_pacing', 'adjust_bids'].includes(phase.id));
  const tools = ['get_adcp_capabilities', 'get_products', 'create_media_buy', 'get_media_buys', 'update_media_buy', 'comply_test_controller'];
  const requests = [];
  const packages = [
    { package_id: 'package-first', product_id: 'product-first', pricing_option_id: 'pricing-first', bid_price: 2, budget: 10000 },
    { package_id: 'package-second', product_id: 'product-second', pricing_option_id: 'pricing-second', bid_price: 3, budget: 15000 },
  ];
  const confirmedAt = '2026-01-01T00:00:00Z';
  const result = await runStoryboard('https://seller.example/mcp', {
    ...storyboard, prerequisites: undefined, fixtures: undefined, fixture_resolution: undefined, phases,
  }, {
    _profile: { tools, raw_capabilities: { creative: { has_creative_library: hasCreativeLibrary } } },
    _controllerCapabilities: { detected: true, scenarios: ['query_upstream_traffic'] },
    agentTools: tools,
    context: {
      first_product_id: 'product-first', second_product_id: 'product-second',
      first_pricing_option_id: 'pricing-first', second_pricing_option_id: 'pricing-second',
      first_bid_price: 2, second_bid_price: 3,
      first_updated_bid_price: 4, second_updated_bid_price: 5,
    },
    _serverAdcpVersion: require('../package.json').version, schemaRoot: sourceSchemas(),
    _client: {
      resetContext() {},
      async createMediaBuy(request) {
        requests.push({ task: 'create_media_buy', request });
        return { success: true, data: {
          media_buy_id: 'buy-lifecycle', media_buy_status: status, confirmed_at: confirmedAt,
          revision: 1, packages, context: badContext ? { correlation_id: 'wrong' } : request.context,
        } };
      },
      async getMediaBuys(request) {
        requests.push({ task: 'get_media_buys', request });
        return { success: true, data: {
          media_buys: [{ media_buy_id: 'buy-lifecycle', media_buy_status: pacingStatus, confirmed_at: confirmedAt,
            revision: 1, currency: 'USD', total_budget: 25000, packages }], context: request.context,
        } };
      },
      async updateMediaBuy(request) {
        requests.push({ task: 'update_media_buy', request });
        return { success: true, data: {
          media_buy_id: request.media_buy_id, media_buy_status: status, revision: 2,
          affected_packages: packages.map((pkg, index) => ({ ...pkg, ...request.packages[index] })),
          context: request.context,
        } };
      },
      async executeTask(task, request) {
        assert.equal(task, 'comply_test_controller');
        assert.equal(request.scenario, 'query_upstream_traffic');
        return { success: true, data: { success: true, recorded_calls: upstream ? [{
          timestamp: new Date().toISOString(), endpoint: 'POST https://auction.example/campaigns',
        }] : [] } };
      },
    },
  });
  return { result, requests, steps: result.phases.flatMap(phase => phase.steps) };
}

for (const [status, hasCreativeLibrary] of [['active', false], ['pending_creatives', true]]) {
  test(`non-guaranteed ${status} buy reaches pacing and bid updates`, async () => {
    const { result, requests, steps } = await runNonGuaranteedLifecycle({ status, hasCreativeLibrary });
    assert.equal(result.overall_passed, true, JSON.stringify(steps));
    assert.equal(steps.length, 3);
    assert.ok(steps.every(step => step.passed && !step.skipped), JSON.stringify(steps));
    assert.deepEqual(requests.map(entry => entry.task), ['create_media_buy', 'get_media_buys', 'update_media_buy']);
    assert.deepEqual(requests[1].request.media_buy_ids, ['buy-lifecycle']);
    assert.equal(requests[2].request.media_buy_id, 'buy-lifecycle');
    assert.deepEqual(requests[2].request.packages.map(pkg => pkg.package_id), ['package-first', 'package-second']);
    const upstreamChecks = steps.flatMap(step => step.validations).filter(check => check.check === 'upstream_traffic');
    assert.equal(upstreamChecks.length, 2);
    assert.ok(upstreamChecks.every(check => check.passed && !check.not_applicable));
  });
}

test('non-guaranteed lifecycle checks reject other states at creation and pacing', async () => {
  for (const status of ['pending_approval', 'rejected', 'canceled', 'completed']) {
    const created = await runNonGuaranteedLifecycle({ status, hasCreativeLibrary: false });
    assert.equal(created.steps[0].passed, false, status);
    assert.ok(created.steps[0].validations.some(check => check.path === 'media_buy_status' && !check.passed), status);
    const paced = await runNonGuaranteedLifecycle({ status: 'active', pacingStatus: status, hasCreativeLibrary: false });
    const pacing = paced.steps.find(step => step.step_id === 'get_media_buys_pacing');
    assert.equal(pacing.passed, false, status);
    assert.ok(pacing.validations.some(check => check.path === 'media_buys[0].media_buy_status' && !check.passed), status);
  }
});

test('accepting active does not bypass context echoes or upstream side effects', async () => {
  for (const override of [{ upstream: false }, { badContext: true }]) {
    const { result, steps } = await runNonGuaranteedLifecycle({ status: 'active', hasCreativeLibrary: false, ...override });
    assert.equal(result.overall_passed, false);
    assert.equal(steps[0].passed, false);
    assert.ok(steps[0].validations.some(check => !check.passed && (
      override.badContext ? check.path === 'context.correlation_id' : check.check === 'upstream_traffic'
    )), JSON.stringify(steps[0].validations));
  }
});

function signalErrorComplianceSelection(t, marketplace) {
  // Copy real authored bundles into a cache matching the installed SDK's schema
  // version. No generated/released cache or installed SDK file is modified.
  const source = path.join(__dirname, '..', 'static/compliance/source');
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'signal-error-compliance-'));
  t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cache, 'universal'), { recursive: true });
  fs.copyFileSync(
    path.join(source, 'universal/error-compliance-signals.yaml'),
    path.join(cache, 'universal/error-compliance-signals.yaml'),
  );
  for (const relative of ['protocols/signals', 'specialisms/signal-owned', 'specialisms/signal-marketplace']) {
    fs.cpSync(path.join(source, relative), path.join(cache, relative), { recursive: true });
  }
  fs.writeFileSync(path.join(cache, 'index.json'), JSON.stringify({
    adcp_version: ADCP_VERSION,
    generated_at: '2026-10-29T00:00:00Z',
    universal: ['error-compliance-signals'],
    protocols: [{ id: 'signals', title: 'Signals', has_baseline: true, path: 'protocols/signals' }],
    specialisms: ['signal-owned', 'signal-marketplace'].map(id => ({
      id, protocol: 'signals', title: id, status: 'stable', path: `specialisms/${id}`,
    })),
  }));
  const capabilities = { supported_protocols: ['signals'], specialisms: [marketplace ? 'signal-marketplace' : 'signal-owned'] };
  const options = { complianceDir: cache };
  const resolved = resolveStoryboardsForCapabilities(capabilities, options);
  return { capabilities, options, resolved };
}

async function runSignalErrorEvidence(storyboard, {
  marketplace = false,
  activation = marketplace,
  controller = true,
  discovery = true,
  fault,
} = {}) {
  const tools = [
    'get_adcp_capabilities',
    ...(discovery ? ['get_signals'] : []),
    ...(activation ? ['activate_signal'] : []),
    ...(controller ? ['comply_test_controller'] : []),
  ];
  const capabilities = {
    status: 'completed',
    adcp: {
      major_versions: [3],
      // The cache is graded at the SDK's ADCP_VERSION. 4.0 requires this list.
      supported_versions: [wireVersion.normalize(ADCP_VERSION)],
      idempotency: { supported: false },
    },
    supported_protocols: ['signals'],
    specialisms: [marketplace ? 'signal-marketplace' : 'signal-owned'],
  };
  const calls = [];
  const rejection = (request, code) => ({
    success: false,
    data: {
      status: 'failed',
      errors: [{ code, message: 'Fixture rejection', recovery: 'correctable' }],
      ...(fault !== 'missing-context' && { context: request.context }),
    },
  });
  const success = request => ({
    success: true,
    data: { status: 'completed', signals: [], cache_scope: 'account', context: request.context },
  });
  const runOptions = applyStoryboardVersionOptions(storyboard, {
    _profile: { tools, raw_capabilities: capabilities },
    agentTools: tools,
    skip_controller_seeding: true,
    test_kit: YAML.parse(fs.readFileSync(path.join(__dirname, '../static/compliance/source/test-kits/nova-motors.yaml'), 'utf8')),
  });
  // Keep the SDK's version metadata on the official client instance so the
  // version-annotated resolver output reuses this isolated test client.
  runOptions._client = Object.assign(createTestClient('https://agent.example/mcp', 'mcp', runOptions), {
      resetContext() {},
      async getAdcpCapabilities(request) {
        calls.push({ task: 'get_adcp_capabilities', request });
        return { success: true, data: { ...capabilities, context: request.context } };
      },
      async getSignals(request, _context, options) {
        calls.push({ task: 'get_signals', request, options });
        if (request.adcp_version === '99.0') return rejection(request, 'VERSION_UNSUPPORTED');
        if (typeof request.signal_spec !== 'string') {
          if (fault === 'accept-invalid-discovery') return success(request);
          return rejection(request, fault === 'wrong-code' ? 'ACCOUNT_SETUP_REQUIRED' : 'INVALID_REQUEST');
        }
        return success(request);
      },
      async activateSignal(request, _context, options) {
        calls.push({ task: 'activate_signal', request, options });
        const missing = request.signal_agent_segment_id === undefined;
        if (fault === (missing ? 'accept-missing-segment' : 'accept-unknown-segment')) return success(request);
        return rejection(request, missing ? 'INVALID_REQUEST' : 'REFERENCE_NOT_FOUND');
      },
  });
  const result = await runStoryboard('https://agent.example/mcp', storyboard, runOptions);
  return { result, calls };
}

test('signals error evidence follows the actual owned/marketplace bundle selection', t => {
  const owned = signalErrorComplianceSelection(t, false);
  assert.ok(owned.resolved.storyboards.some(storyboard => storyboard.id === 'error_compliance_signals'));
  assert.ok(!owned.resolved.storyboards.some(storyboard => storyboard.id === 'signal_marketplace/error_compliance'));

  const marketplace = signalErrorComplianceSelection(t, true);
  assert.ok(marketplace.resolved.storyboards.some(storyboard => storyboard.id === 'signal_marketplace/error_compliance'));
  const index = marketplace.resolved.storyboards.find(storyboard => storyboard.id === 'signal_marketplace');
  assert.ok(index.requires_scenarios.includes('signal_marketplace/error_compliance'));
  assert.deepEqual(
    resolveBundleOrStoryboard('signal_marketplace/error_compliance', marketplace.options).map(storyboard => storyboard.id),
    ['signal_marketplace/error_compliance'],
  );
});

test('signals discovery error bundle passes for both models without requiring activation', async t => {
  for (const [marketplace, activation] of [[false, false], [true, true], [false, true]]) {
    const { resolved } = signalErrorComplianceSelection(t, marketplace);
    const bundle = resolved.bundles.find(entry => entry.ref.id === 'error-compliance-signals');
    const storyboard = bundle.storyboards[0];
    const { result, calls } = await runSignalErrorEvidence(storyboard, { marketplace, activation });
    assert.equal(result.overall_passed, true, JSON.stringify(result));
    assert.equal(result.passed_count, 4);
    assert.equal(result.skipped_count, 0);
    assert.equal(buildComplianceBundleResults([bundle], [result])[0].status, 'passing');
    assert.ok(!calls.some(call => call.task === 'activate_signal'));
    const malformed = calls.filter(call => call.task === 'get_signals' && call.request.signal_spec === 123);
    assert.equal(malformed.length, 2, 'both authored error probes reach discovery with wrong-typed input');
    assert.ok(malformed.every(call => call.options?.skipRequestValidation === true));
    // An owned agent exposing optional activation still claims only owned
    // coverage: selection does not silently imply marketplace conformance.
    if (!marketplace) {
      assert.ok(!resolved.storyboards.some(entry => entry.id === 'signal_marketplace/error_compliance'));
    }
  }
});

test('signals discovery errors preserve failures and missing required evidence', async t => {
  const { resolved } = signalErrorComplianceSelection(t, false);
  const bundle = resolved.bundles.find(entry => entry.ref.id === 'error-compliance-signals');
  for (const fault of ['accept-invalid-discovery', 'wrong-code', 'missing-context']) {
    const { result } = await runSignalErrorEvidence(bundle.storyboards[0], { fault });
    assert.equal(buildComplianceBundleResults([bundle], [result])[0].status, 'failing', fault);
    assert.ok(result.failed_count > 0);
  }
  for (const unavailable of [{ discovery: false }, { controller: false }]) {
    const { result, calls } = await runSignalErrorEvidence(bundle.storyboards[0], unavailable);
    assert.equal(buildComplianceBundleResults([bundle], [result])[0].status, 'partial');
    assert.ok(!calls.some(call => call.task === 'get_signals'));
  }
});

test('marketplace activation errors execute both negatives and cap the real bundle on failure or gaps', async t => {
  const { resolved } = signalErrorComplianceSelection(t, true);
  const bundle = resolved.bundles.find(entry => entry.ref.id === 'signal-marketplace');
  const storyboard = bundle.storyboards.find(entry => entry.id === 'signal_marketplace/error_compliance');
  const { result, calls } = await runSignalErrorEvidence(storyboard, { marketplace: true });
  assert.equal(result.overall_passed, true, JSON.stringify(result));
  assert.equal(result.passed_count, 2);
  assert.equal(result.skipped_count, 0);
  assert.equal(calls.filter(call => call.task === 'activate_signal').length, 2);
  assert.equal(calls.find(call => call.request.signal_agent_segment_id === undefined).options.skipRequestValidation, true);
  assert.notEqual(calls.find(call => call.request.signal_agent_segment_id !== undefined).options?.skipRequestValidation, true);
  // Other marketplace flows have not run in this focused regression. Keep
  // them incomplete rather than fabricating sibling passes to credit a role.
  assert.equal(buildComplianceBundleResults([bundle], [result])[0].status, 'partial');
  for (const fault of ['accept-unknown-segment', 'accept-missing-segment']) {
    const broken = await runSignalErrorEvidence(storyboard, { marketplace: true, fault });
    assert.equal(buildComplianceBundleResults([bundle], [broken.result])[0].status, 'failing', fault);
  }
  for (const unavailable of [{ activation: false }, { controller: false }]) {
    const missing = await runSignalErrorEvidence(storyboard, { marketplace: true, ...unavailable });
    assert.equal(buildComplianceBundleResults([bundle], [missing.result])[0].status, 'partial');
    assert.equal(missing.calls.length, 0);
  }
});

const universalProtocolCases = [
  ['error-compliance', 'media_buy', 'signals'],
  ['schema-validation', 'media_buy', 'signals'],
  ['error-compliance-signals', 'signals', 'media_buy'],
  ['schema-validation-signals', 'signals', 'media_buy'],
];

function loadUniversalProtocolStoryboard(name, root = 'static/compliance/source') {
  return YAML.parse(fs.readFileSync(path.join(__dirname, '..', root, 'universal', `${name}.yaml`), 'utf8'));
}

function universalProtocolOptions(protocols, tools = ['get_adcp_capabilities']) {
  return {
    adcpVersion: '3.2.7',
    agentTools: tools,
    _profile: { tools, raw_capabilities: { supported_protocols: protocols } },
  };
}

async function withInvalidCapabilityResponse(callback) {
  const connections = [];
  const server = http.createServer(async (req, res) => {
    const mcp = new McpServer({ name: 'Invalid capability fixture', version: '1.0.0' });
    mcp.registerTool('get_adcp_capabilities', { inputSchema: z.object({}).passthrough() }, async params => {
      const data = { status: 'completed', context: params.context };
      return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
    });
    connections.push(mcp);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    return await callback(`http://127.0.0.1:${server.address().port}/mcp`);
  } finally {
    await Promise.all(connections.map(connection => connection.close()));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

for (const [name, claimed, unrelated] of universalProtocolCases) {
  test(`${name}: unrelated protocol reaches applicability before controller or tool requirements`, async () => {
    const board = loadUniversalProtocolStoryboard(name);
    const result = await runStoryboard('https://agent.example/mcp', board, universalProtocolOptions([unrelated]));
    assert.equal(result.passed_count, 0);
    assert.equal(result.failed_count, 0);
    assert.equal(result.skipped_count, 1);
    assert.equal(result.phases[0].phase_id, 'capability_unsupported');
    assert.equal(result.phases[0].steps[0].skip_reason, 'capability_unsupported');
    assert.match(result.phases[0].steps[0].skip.detail, /supported_protocols/);
  });

  test(`${name}: protocol claim keeps missing controller evidence incomplete`, async () => {
    const board = loadUniversalProtocolStoryboard(name);
    for (const protocols of [[claimed], [claimed, unrelated]]) {
      const result = await runStoryboard('https://agent.example/mcp', board, universalProtocolOptions(protocols));
      const steps = result.phases.flatMap(phase => phase.steps);
      assert.equal(result.passed_count, 0);
      assert.ok(steps.length > 0);
      assert.equal(result.phases[0].phase_id, 'requirement_unmet');
      assert.ok(steps.some(step => step.skip?.requirement === 'controller'));
      assert.ok(steps.every(step => step.skip_reason !== 'capability_unsupported'));
    }
  });

  test(`${name}: a real capability assertion failure remains blocking`, async () => {
    const board = loadUniversalProtocolStoryboard(name);
    // Exercise the source's actual discovery assertions independently of
    // fixture/runtime setup. A dual-protocol claim must not neutralize either
    // family's checks; the returned response omits required capability data.
    const discoveryOnly = {
      ...board,
      requires: undefined,
      prerequisites: undefined,
      fixtures: undefined,
      phases: [board.phases[0]],
    };
    const result = await withInvalidCapabilityResponse(url => runStoryboard(url, discoveryOnly, {
      ...universalProtocolOptions([claimed, unrelated], ['get_adcp_capabilities', ...board.required_tools]),
      protocol: 'mcp',
      allow_http: true,
      transport: { allowPrivateIp: true },
    }));
    assert.equal(result.overall_passed, false);
    assert.ok(result.failed_count > 0);
    assert.ok(result.phases.flatMap(phase => phase.steps).some(step => step.validations.some(check => !check.passed)));
  });

  test(`${name}: published 3.2.7 remains unchanged and carries no inferred protocol gate`, () => {
    const released = loadUniversalProtocolStoryboard(name, 'dist/compliance/3.2.7');
    assert.equal(released.requires_capability, undefined);
    assert.equal(released.requires_all_capabilities, undefined);
  });
}

// Both storyboards read the wholesale product feed and the wholesale signals
// feed. Every signals agent supports brief discovery, so a brief-only
// declaration must not select them; neither must a declaration that opts into
// only one of the two wholesale feeds.
const WHOLESALE_SIGNAL_TARGETING_GATES = [
  { path: 'media_buy.buying_modes', contains: 'wholesale' },
  { path: 'signals.discovery_modes', contains: 'wholesale' },
];

test('wholesale signal-targeting storyboards require both wholesale feeds', async () => {
  for (const name of ['product_signal_targeting', 'cross_path_targeting_provenance']) {
    const storyboard = loadMediaBuyStoryboard(name);
    assert.equal(storyboard.requires_capability, undefined, name);
    assert.deepEqual(storyboard.requires_all_capabilities, WHOLESALE_SIGNAL_TARGETING_GATES, name);

    const tools = ['get_adcp_capabilities', ...storyboard.required_tools, 'comply_test_controller'];
    const outOfScope = [
      { media_buy: { buying_modes: ['brief'] }, signals: { discovery_modes: ['brief'] } },
      { media_buy: { buying_modes: ['brief', 'wholesale'] }, signals: { discovery_modes: ['brief'] } },
      { media_buy: { buying_modes: ['brief'] }, signals: { discovery_modes: ['brief', 'wholesale'] } },
      { media_buy: {}, signals: {} },
    ];
    for (const capabilities of outOfScope) {
      const dispatched = [];
      const result = await runStoryboard('https://agent.example/mcp', storyboard, {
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
      const label = `${name} ${JSON.stringify(capabilities)}`;
      assert.deepEqual(dispatched, [], label);
      assert.equal(result.overall_passed, true, label);
      assert.equal(result.phases[0].phase_id, 'capability_unsupported', label);
      assert.equal(result.phases[0].steps[0].skip_reason, 'capability_unsupported', label);
    }

    const applicable = await runStoryboard(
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
    assert.equal(applicable.overall_passed, true, name);
    assert.equal(applicable.phases[0].phase_id, 'no_phases', name);
  }
});

test('product signal targeting never sends an unresolved product_id to its rejection probe', async () => {
  const storyboard = loadMediaBuyStoryboard('product_signal_targeting');
  const executable = {
    ...storyboard,
    requires: undefined,
    prerequisites: undefined,
    fixtures: undefined,
  };
  const tools = ['get_adcp_capabilities', ...storyboard.required_tools];
  const dispatched = [];
  const result = await runStoryboard('https://agent.example/mcp', executable, {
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

async function runWithStubbedSeller(storyboard, rawCapabilities, respond) {
  const executable = { ...storyboard, requires: undefined, prerequisites: undefined, fixtures: undefined };
  const tools = ['get_adcp_capabilities', ...(storyboard.required_tools ?? [])];
  const dispatched = [];
  const result = await runStoryboard('https://agent.example/mcp', executable, {
    _profile: { tools, raw_capabilities: rawCapabilities },
    agentTools: tools,
    _client: {
      resetContext() {},
      async executeTask(task, request) {
        dispatched.push({ task, request });
        return respond(task, request);
      },
    },
  });
  return { result, dispatched };
}

test('product_coverage_filters skips its wholesale get_products phase for brief-only sellers', async () => {
  const storyboard = loadMediaBuyStoryboard('product_coverage_filters');
  const legacy = storyboard.phases.find(phase => phase.id === 'legacy_coverage');
  const compact = storyboard.phases.find(phase => phase.id === 'compact_coverage');
  assert.deepEqual(legacy.requires_capability, { path: 'media_buy.buying_modes', contains: 'wholesale' });
  assert.deepEqual(compact.depends_on, []);

  const { result, dispatched } = await runWithStubbedSeller(
    storyboard,
    { media_buy: { buying_modes: ['brief', 'refine'] } },
    () => ({ success: false, status: 'failed', error: 'stub' })
  );

  assert.equal(dispatched.some(call => call.task === 'get_products'), false);
  const legacyResult = result.phases.find(phase => phase.phase_id === 'legacy_coverage');
  assert.equal(legacyResult.steps[0].skipped, true);
  assert.equal(legacyResult.steps[0].skip_reason, 'not_applicable');
  const compactResult = result.phases.find(phase => phase.phase_id === 'compact_coverage');
  assert.notEqual(compactResult.steps[0].skip_reason, 'prerequisite_failed');
});

test('metric_container_subsumption is not applicable to brief-only sellers', async () => {
  const storyboard = loadMediaBuyStoryboard('metric_container_subsumption');
  assert.deepEqual(storyboard.requires_capability, { path: 'media_buy.buying_modes', contains: 'wholesale' });
  // Every product read is a wholesale enumeration, and the buy is made from
  // the product it returns, so no phase can run without wholesale.
  const productReads = storyboard.phases.flatMap(phase => phase.steps).filter(step => step.task === 'get_products');
  assert.equal(productReads.length, 2);
  for (const step of productReads) assert.equal(step.sample_request.buying_mode, 'wholesale', step.id);

  const fail = () => ({ success: false, status: 'failed', error: 'stub' });
  // buying_modes defaults to ["brief"] when undeclared.
  for (const capabilities of [{ media_buy: { buying_modes: ['brief', 'refine'] } }, { media_buy: {} }]) {
    const { result, dispatched } = await runWithStubbedSeller(storyboard, capabilities, fail);
    assert.deepEqual(dispatched, []);
    assert.equal(result.overall_passed, true);
    assert.equal(result.failed_count, 0);
    assert.equal(result.phases[0].steps[0].skip_reason, 'capability_unsupported');
  }

  const wholesale = await runWithStubbedSeller(storyboard, { media_buy: { buying_modes: ['brief', 'wholesale'] } }, fail);
  assert.ok(wholesale.dispatched.some(call => call.task === 'get_products' && call.request.buying_mode === 'wholesale'));
});

function portfolioCapabilities(buyingModes) {
  return {
    adcp: { major_versions: [3], idempotency: { supported: false } },
    supported_protocols: ['media_buy'],
    media_buy: {
      buying_modes: buyingModes,
      portfolio: { publisher_domains: ['acmeoutdoor.example'], primary_countries: ['US'], primary_channels: ['display'] },
    },
  };
}

async function runPortfolioRoutingScope(capabilities) {
  // parseStoryboard maps context_outputs `name` to the context key that skip_if reads.
  const source = path.join(mediaBuyScenariosPath, 'portfolio_routing_scope.yaml');
  const storyboard = parseStoryboard(fs.readFileSync(source, 'utf8'));
  return runWithStubbedSeller(storyboard, capabilities, (task, request) => {
    if (task === 'get_adcp_capabilities') {
      return { success: true, status: 'completed', data: { ...capabilities, context: request.context } };
    }
    return { success: true, status: 'completed', data: { products: [], context: request.context } };
  });
}

test('portfolio_routing_scope reads declared channels in wholesale mode for wholesale sellers', async () => {
  const { dispatched } = await runPortfolioRoutingScope(portfolioCapabilities(['brief', 'wholesale']));
  const reads = dispatched.filter(call => call.task === 'get_products');
  assert.equal(reads.length, 1);
  assert.equal(reads[0].request.buying_mode, 'wholesale');
});

test('portfolio_routing_scope skips the product read when no channel scope is declared', async () => {
  const capabilities = portfolioCapabilities(['brief', 'wholesale']);
  delete capabilities.media_buy.portfolio.primary_channels;
  const { dispatched, result } = await runPortfolioRoutingScope(capabilities);
  assert.deepEqual(dispatched.filter(call => call.task === 'get_products'), []);
  assert.equal(result.failed_count, 0);
});

test('portfolio_routing_scope skips the product read for brief-only sellers', async () => {
  const { dispatched, result } = await runPortfolioRoutingScope(portfolioCapabilities(['brief', 'refine']));
  assert.deepEqual(dispatched.filter(call => call.task === 'get_products'), []);
  assert.equal(result.failed_count, 0);
});

function loadParsedMediaBuyStoryboard(name) {
  return parseStoryboard(fs.readFileSync(path.join(mediaBuyScenariosPath, `${name}.yaml`), 'utf8'));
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

test('provenance audit reads skip with a missing sync_creatives instead of failing', async () => {
  const storyboard = loadParsedMediaBuyStoryboard('provenance_audit_observation');
  const [product] = storyboard.fixtures.products;
  const respond = (task, request) => {
    if (task === 'get_products') return { products: [product] };
    if (task === 'sync_creatives') {
      return { creatives: request.creatives.map(creative => ({ creative_id: creative.creative_id, action: 'created' })) };
    }
    const humanOversight = request.params.creative_id === PROVENANCE_DIRECTED_CREATIVE_ID ? 'directed' : 'edited';
    return {
      success: true,
      audit_observations: [{
        code: PROVENANCE_CARVEOUT_CODE,
        details: { claimed_value: { human_oversight: humanOversight, disclosure_required: false } },
      }],
    };
  };
  const optedIn = { creative: { supports_provenance: true }, compliance_testing: { scenarios: [PROVENANCE_AUDIT_SCENARIO] } };

  const withoutSync = await runOptionalToolSeller(storyboard, ['get_products', 'comply_test_controller'], optedIn, respond);
  assert.deepEqual(withoutSync.dispatched, ['get_products']);
  assertNoCascadeFailures(withoutSync.result);
  const skipped = ['accept_carveout_claim', 'observe_directed_audit', 'observe_edited_audit']
    .flatMap(phaseId => phaseSteps(withoutSync.result, phaseId));
  assert.equal(skipped.length, 3);
  for (const step of skipped) {
    assert.equal(step.skip_reason, 'missing_tool', step.step_id);
    assert.match(step.skip.detail, /sync_creatives/, step.step_id);
  }

  // Coverage follows the advertised tool, not a creative-library declaration.
  const withSync = await runOptionalToolSeller(
    storyboard,
    ['get_products', 'sync_creatives', 'comply_test_controller'],
    optedIn,
    respond
  );
  const auditQuery = `comply_test_controller:${PROVENANCE_AUDIT_SCENARIO}`;
  assert.deepEqual(withSync.dispatched, ['get_products', 'sync_creatives', auditQuery, auditQuery]);
  assertNoCascadeFailures(withSync.result);

  // The reads still depend on the sync: a rejected sync must block both.
  const rejectSync = (task, request) => (task === 'sync_creatives'
    ? { creatives: request.creatives.map(creative => ({
      creative_id: creative.creative_id,
      action: 'failed',
      errors: [{ code: PROVENANCE_REJECTION_CODE }],
    })) }
    : respond(task, request));
  const rejected = await runOptionalToolSeller(
    storyboard,
    ['get_products', 'sync_creatives', 'comply_test_controller'],
    optedIn,
    rejectSync
  );
  assert.deepEqual(rejected.dispatched, ['get_products', 'sync_creatives']);
  assert.equal(rejected.result.overall_passed, false);
  for (const phaseId of ['observe_directed_audit', 'observe_edited_audit']) {
    const [read] = phaseSteps(rejected.result, phaseId);
    assert.equal(read.skip_reason, 'prerequisite_failed', read.step_id);
    assert.equal(read.passed, false, read.step_id);
  }
});

test('optional task reconciliation reads never block each other or the controller completion', async () => {
  const storyboard = loadParsedMediaBuyStoryboard('create_media_buy_async_lifecycle');
  const respondWithLifecycle = () => {
    let terminalResult;
    return (task, request) => {
      if (request.scenario === FORCE_SUBMITTED_SCENARIO) {
        return { success: true, forced: { arm: 'submitted', task_id: ASYNC_LIFECYCLE_TASK_ID } };
      }
      if (request.scenario === FORCE_COMPLETION_SCENARIO) {
        terminalResult = request.params.result;
        return { success: true, current_state: 'completed' };
      }
      if (task === 'create_media_buy') return { status: 'submitted', task_id: ASYNC_LIFECYCLE_TASK_ID };
      const status = terminalResult ? 'completed' : 'submitted';
      const identity = { task_id: ASYNC_LIFECYCLE_TASK_ID, task_type: 'create_media_buy', status };
      if (task === 'get_task_status') return { ...identity, protocol: 'media-buy', ...(terminalResult && { result: terminalResult }) };
      return { query_summary: { total_matching: 1 }, tasks: [{ ...identity, domain: 'media-buy' }] };
    };
  };
  const bothScenarios = { compliance_testing: { scenarios: [FORCE_SUBMITTED_SCENARIO, FORCE_COMPLETION_SCENARIO] } };
  const forceSubmitted = `comply_test_controller:${FORCE_SUBMITTED_SCENARIO}`;
  const forceCompletion = `comply_test_controller:${FORCE_COMPLETION_SCENARIO}`;
  const runSeller = (tools, capabilities = bothScenarios) =>
    runOptionalToolSeller(storyboard, ['create_media_buy', ...tools, 'comply_test_controller'], capabilities, respondWithLifecycle());

  const baseline = await runSeller([]);
  assert.deepEqual(baseline.dispatched, [forceSubmitted, 'create_media_buy', forceCompletion]);
  assertNoCascadeFailures(baseline.result);

  const listOnly = await runSeller(['list_tasks']);
  assert.deepEqual(listOnly.dispatched, [forceSubmitted, 'create_media_buy', 'list_tasks', forceCompletion, 'list_tasks']);
  assertNoCascadeFailures(listOnly.result);
  assert.equal(phaseSteps(listOnly.result, 'poll_submitted_task')[0].skip_reason, 'missing_tool');

  const bothReads = await runSeller(['get_task_status', 'list_tasks']);
  assert.deepEqual(bothReads.dispatched, [
    forceSubmitted, 'create_media_buy', 'get_task_status', 'list_tasks',
    forceCompletion, 'get_task_status', 'list_tasks',
  ]);
  assertNoCascadeFailures(bothReads.result);
  assert.equal(bothReads.result.skipped_count, 0);

  // Without the completion hook, the completed-task reads have nothing to
  // observe. They must carry the completion gate themselves rather than rely
  // on a runner forwarding the skipped completion phase through depends_on.
  const noCompletionHook = await runSeller(
    ['get_task_status', 'list_tasks'],
    { compliance_testing: { scenarios: [FORCE_SUBMITTED_SCENARIO] } }
  );
  assert.deepEqual(noCompletionHook.dispatched, [forceSubmitted, 'create_media_buy', 'get_task_status', 'list_tasks']);
  assertNoCascadeFailures(noCompletionHook.result);
  for (const phaseId of ['complete_task', 'poll_completed_task', 'list_completed_task']) {
    for (const step of phaseSteps(noCompletionHook.result, phaseId)) {
      assert.equal(step.skip_reason, 'not_applicable', step.step_id);
      assert.match(step.skip.detail, /force_task_completion/, step.step_id);
    }
  }
});

test('governance binding recovery is graded without the optional controller read', async () => {
  const storyboard = loadParsedMediaBuyStoryboard('governance_agent_binding_acceptance');
  const acceptedUrl = storyboard.context.governance_agent_url;
  const respond = (task, request) => {
    if (task === 'sync_accounts') return { accounts: [{ account_id: 'acct_governance_binding' }] };
    if (task === 'comply_test_controller') return { success: true, simulated: { governance_agents: [{ url: acceptedUrl }] } };
    const url = request.accounts[0].governance_agents[0].url;
    if (url !== acceptedUrl) return { accounts: [{ status: 'failed', errors: [{ code: 'GOVERNANCE_AGENT_NOT_ACCEPTED' }] }] };
    return { accounts: [{ status: 'synced', governance_agents: [{ url }] }] };
  };
  const setup = ['sync_accounts', 'sync_governance', 'sync_governance'];

  const withoutController = await runOptionalToolSeller(
    storyboard,
    ['sync_accounts', 'sync_governance'],
    GOVERNANCE_BINDING_CAPABILITIES,
    respond
  );
  assert.deepEqual(withoutController.dispatched, [...setup, 'sync_governance']);
  assertNoCascadeFailures(withoutController.result);
  assert.equal(phaseSteps(withoutController.result, 'verify_retained_binding')[0].skip_reason, 'missing_test_controller');

  const withController = await runOptionalToolSeller(
    storyboard,
    ['sync_accounts', 'sync_governance', 'comply_test_controller'],
    GOVERNANCE_BINDING_CAPABILITIES,
    respond
  );
  assert.deepEqual(withController.dispatched, [
    ...setup,
    'comply_test_controller:query_account_governance_binding',
    'sync_governance',
  ]);
  assertNoCascadeFailures(withController.result);
});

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

// adcp#9609: targeting_aware_discovery grades only the targeting a seller
// declares (media_buy.execution.targeting) and exhibits (the core product's
// overlay_support). This simulated seller honors exactly the dimensions,
// families, and systems it is configured with and returns `products: []` for
// anything else, which is a valid answer under the spec.
const TARGETING_AWARE_FULL_SUPPORT = {
  geo_countries: { max_values_per_package: 1 },
  geo_countries_exclude: { max_values_per_package: 1 },
  geo_proximity: { radius: true, max_values_per_package: 1 },
  geo_metros: { systems: ['nielsen_dma'] },
  placement_selection: { max_values_per_package: 2 },
  property_list: true,
  collection_list: true,
  device_platform: true,
  device_platform_exclude: true,
  browser: { families: ['chrome', 'safari', 'firefox', 'unknown'] },
  browser_exclude: { families: ['chrome', 'safari', 'firefox', 'unknown'] },
  keyword_targets: true,
  demographics: { age: true },
};
const TARGETING_AWARE_FULL_CAPABILITIES = {
  geo_countries: true,
  placement_selection: true,
  property_list: true,
  collection_list: true,
  geo_metros: { nielsen_dma: true },
  geo_proximity: { radius: true },
  keyword_targets: { supported_match_types: ['exact'] },
  demographics: { supported: true },
};
const FIXED_PLACEMENT_PRODUCT_ID = 'targeting_aware_fixed_placement';
const FULL_PLACEMENT_SET = ['feed', 'short_video'];
const UNIVERSAL_PROBE = 'targeting_aware_discovery--unsupported_support';

// The values a support declaration admits, or undefined when unrestricted.
function admittedValues(support, key) {
  const declared = support[key];
  if (declared === undefined || declared === true) return undefined;
  if (key === 'browser' || key === 'browser_exclude') return declared.families;
  if (key === 'geo_metros') return declared.systems;
  if (key === 'keyword_targets') return declared.supported_match_types;
  return undefined;
}

// Dimensions and values a request asks a seller to execute.
function askedTargeting(request) {
  const asked = [];
  const add = (overlay, isRequirement) => {
    for (const [key, value] of Object.entries(overlay ?? {})) {
      let values;
      if (isRequirement) {
        values = value?.families ?? value?.systems ?? value?.supported_match_types;
      } else if ((key === 'browser' || key === 'browser_exclude') && Array.isArray(value)) {
        values = value;
      }
      asked.push({ key, values });
    }
  };
  add(request.targeting_overlay, false);
  add(request.required_overlay_support, true);
  for (const pkg of request.packages ?? []) add(pkg.targeting_overlay, false);
  return asked;
}

function supportsAsk(support, { key, values }) {
  if (!(key in support)) return false;
  const admitted = admittedValues(support, key);
  return !values || !admitted || values.every(value => admitted.includes(value));
}

function createTargetingAwareSeller({ support, capabilities, brokenDimension }) {
  const requests = [];
  const products = new Map();
  const buys = new Map();
  let sequence = 0;
  const error = (code, field, context) => ({
    success: false,
    data: { errors: [{ code, message: code, ...(field && { field }) }], context },
  });
  const ok = (data, context) => ({ success: true, status: 'completed', data: { ...data, context } });
  const placementIds = overlay =>
    (overlay?.placement_selection?.placement_refs ?? []).map(ref => ref.placement_id);

  // Returns an error tuple for an overlay the product cannot execute.
  const rejectionFor = (overlay, product) => {
    const field = key => `packages[0].targeting_overlay.${key}`;
    const refs = overlay.placement_selection?.placement_refs ?? [];
    const ids = refs.map(ref => `${ref.publisher_domain}/${ref.placement_id}`);
    if (new Set(ids).size !== ids.length) return ['INVALID_REQUEST', field('placement_selection.placement_refs')];
    const foreign = refs.findIndex(ref => ref.publisher_domain !== 'pinnacle-media.example');
    if (foreign >= 0) return ['INVALID_REQUEST', field(`placement_selection.placement_refs[${foreign}]`)];
    if (product.fixed) {
      const selected = placementIds(overlay).sort().join(',');
      return selected === FULL_PLACEMENT_SET.join(',') ? null : ['UNSUPPORTED_FEATURE', field('placement_selection')];
    }
    for (const ask of askedTargeting({ targeting_overlay: overlay })) {
      if (!supportsAsk(product.overlay_support, ask)) return ['UNSUPPORTED_FEATURE', field(ask.key)];
    }
    for (const key of ['geo_countries', 'geo_countries_exclude', 'geo_proximity']) {
      const limit = product.overlay_support[key]?.max_values_per_package;
      if (limit !== undefined && (overlay[key]?.length ?? 0) > limit) return ['UNSUPPORTED_FEATURE', field(key)];
    }
    if (overlay.browser?.includes('safari') && overlay.device_platform?.includes('android')) {
      return ['UNSUPPORTED_FEATURE', field('browser')];
    }
    return null;
  };

  const getProducts = request => {
    const overlay = { ...(request.targeting_overlay ?? {}) };
    const required = request.required_overlay_support ?? {};
    if (request.filters?.channels?.includes('ctv')) {
      const matches = 'placement_selection' in support
        && placementIds(overlay).sort().join(',') === FULL_PLACEMENT_SET.join(',');
      return { products: matches ? [{
        product_id: FIXED_PLACEMENT_PRODUCT_ID,
        pricing_options: [{ pricing_option_id: 'fixed_cpm', pricing_model: 'cpm', currency: 'USD' }],
      }] : [] };
    }
    const asked = askedTargeting(request);
    if (asked.some(ask => !supportsAsk(support, ask)) || required.geo_proximity?.travel_time) return { products: [] };
    if (brokenDimension && asked.some(ask => ask.key === brokenDimension)) return { products: [] };

    const modifications = [];
    if (overlay.demographics?.age?.min === 21) {
      const applied = { min: 25, max: 34, include_unknown: false };
      modifications.push({ operation: 'replace', path: '/demographics/age', applied });
      overlay.demographics = { age: applied };
    }
    if (overlay.browser?.includes('safari') && !overlay.browser_exclude) {
      modifications.push({ operation: 'remove_values', path: '/browser', values: ['safari'] });
      overlay.browser = overlay.browser.filter(family => family !== 'safari');
    }
    const response = {};
    if (/Hard requirements?: deliver only in the US/.test(request.brief ?? '')) {
      response.targeting_resolution = { brief_targeting: { geo_countries: ['US'] } };
      overlay.geo_countries = ['US'];
      if (/ages 18 through 44/.test(request.brief)) {
        if (!('demographics' in support)) return { products: [] };
        response.targeting_resolution.brief_targeting.demographics = {
          age: { min: 18, max: 44, include_unknown: false },
        };
      }
    }
    const productId = `configured_${++sequence}`;
    const product = {
      product_id: productId,
      is_custom: true,
      expires_at: '2099-01-01T00:00:00Z',
      forecast: { points: [] },
      pricing_options: [{ pricing_option_id: `${productId}_cpm`, pricing_model: 'cpm', currency: 'USD' }],
      overlay_support: structuredClone(support),
      ...(modifications.length && { targeting_resolution: { modifications } }),
    };
    products.set(productId, { overlay, overlay_support: product.overlay_support });
    return { ...response, products: [product] };
  };

  const createMediaBuy = request => {
    const pkg = request.packages[0];
    if (pkg.product_id === 'targeting_aware_expired_configured') return ['PRODUCT_EXPIRED'];
    const product = pkg.product_id === FIXED_PLACEMENT_PRODUCT_ID
      ? { fixed: true, overlay: {} }
      : products.get(pkg.product_id);
    if (!product) return ['PRODUCT_NOT_FOUND'];
    const overlay = pkg.targeting_overlay ?? product.overlay;
    const rejection = rejectionFor(overlay, product);
    if (rejection) return rejection;
    const mediaBuyId = `mb_${++sequence}`;
    const packageId = `pkg_${sequence}`;
    buys.set(mediaBuyId, { product, packageId, overlay });
    return {
      media_buy_id: mediaBuyId,
      packages: [{
        package_id: packageId,
        product_id: pkg.product_id,
        targeting_overlay: overlay,
        ...(overlay.demographics && { targeting_resolution: { demographics: { equivalent: true } } }),
      }],
      available_actions: [{ action: 'update_targeting', mode: 'self_serve' }],
    };
  };

  const updateMediaBuy = request => {
    const buy = buys.get(request.media_buy_id);
    if (!buy) return ['MEDIA_BUY_NOT_FOUND'];
    const overlay = request.packages[0].targeting_overlay;
    const rejection = rejectionFor(overlay, buy.product);
    if (rejection) return rejection;
    buy.overlay = overlay;
    return {
      media_buy_id: request.media_buy_id,
      affected_packages: [{ package_id: buy.packageId, targeting_overlay: overlay }],
    };
  };

  const client = {
    resetContext() {},
    async executeTask(task, request) {
      requests.push({ task, request });
      if (task === 'get_adcp_capabilities') {
        return ok({ media_buy: { execution: { targeting: capabilities } } }, request.context);
      }
      if (task === 'get_products') return ok(getProducts(request), request.context);
      if (task === 'get_media_buys') {
        return ok({
          media_buys: request.media_buy_ids.filter(id => buys.has(id)).map(id => ({
            media_buy_id: id,
            packages: [{ package_id: buys.get(id).packageId, targeting_overlay: buys.get(id).overlay }],
          })),
        }, request.context);
      }
      const handler = { create_media_buy: createMediaBuy, update_media_buy: updateMediaBuy }[task];
      assert.ok(handler, `unexpected task ${task}`);
      const outcome = handler(request);
      return Array.isArray(outcome) ? error(outcome[0], outcome[1], request.context) : ok(outcome, request.context);
    },
  };
  return { client, requests };
}

async function runTargetingAwareDiscovery({ support, capabilities, brokenDimension }) {
  const storyboard = loadMediaBuyStoryboard('targeting_aware_discovery');
  const executable = {
    ...storyboard,
    prerequisites: undefined,
    fixtures: undefined,
    phases: storyboard.phases.map(phase => ({
      ...phase,
      steps: phase.steps.map(step => ({
        ...step,
        validations: step.validations.filter(validation => validation.check !== 'response_schema'),
      })),
    })),
  };
  const tools = ['get_adcp_capabilities', ...storyboard.required_tools];
  const seller = createTargetingAwareSeller({ support, capabilities, brokenDimension });
  const result = await runStoryboard('https://agent.example/mcp', executable, {
    _profile: { tools, raw_capabilities: { media_buy: { execution: { targeting: capabilities } } } },
    _controllerCapabilities: { detected: true, scenarios: [] },
    agentTools: tools,
    skip_controller_seeding: true,
    _client: seller.client,
  });
  const phases = Object.fromEntries(result.phases.map(phase => [phase.phase_id, phase]));
  return { storyboard, result, phases, requests: seller.requests };
}

const TARGETING_AWARE_CORE_PHASES = [
  'compatibility_window',
  'brief_targeting_confirmation',
  'declared_targeting',
  'exact_targeting_discovery',
  'exact_targeting_lifecycle',
  'expired_configured_product',
];
const TARGETING_AWARE_DECLARED_PHASES = {
  brief_demographic_confirmation: 'demographics',
  modified_targeting_discovery: 'demographics',
  placement_targeting: 'placement_selection',
  inherent_fixed_placement_lifecycle: 'placement_selection',
  property_list_targeting: 'property_list',
  collection_list_targeting: 'collection_list',
  geo_metro_support: 'geo_metros',
  geo_proximity_targeting: 'geo_proximity',
  keyword_support: 'keyword_targets',
  combined_targeting: 'demographics',
};
const TARGETING_AWARE_QUALIFIED_PHASES = {
  country_cardinality: 'geo_countries',
  country_exclusion_cardinality: 'geo_countries_exclude',
  platform_exclusion_targeting: 'device_platform_exclude',
  browser_targeting: 'browser',
  browser_exclusion_targeting: 'browser_exclude',
};
const TARGETING_AWARE_ALL_OPTIONAL_PHASES = [
  ...Object.keys(TARGETING_AWARE_DECLARED_PHASES),
  ...Object.keys(TARGETING_AWARE_QUALIFIED_PHASES),
];

function assertPhaseExecutedAndPassed(phase, id) {
  assert.ok(phase, `${id} must be reported`);
  assert.ok(phase.steps.length > 0, `${id} must execute`);
  for (const step of phase.steps) {
    assert.equal(step.skipped, undefined, `${id}/${step.step_id} must not skip: ${JSON.stringify(step.skip ?? step.error)}`);
    assert.equal(step.passed, true, `${id}/${step.step_id}: ${JSON.stringify(step.validations.filter(v => !v.passed))}`);
  }
}

function assertPhaseNotApplicable(phase, id) {
  assert.ok(phase, `${id} must be reported`);
  assert.equal(phase.passed, true, id);
  for (const step of phase.steps) {
    assert.equal(step.skipped, true, `${id}/${step.step_id} must not execute`);
    assert.equal(step.skip_reason, 'not_applicable', `${id}/${step.step_id}`);
  }
}

function assertPhaseNotExercised(phase, id) {
  assert.ok(phase, `${id} must be reported`);
  assert.equal(phase.passed, true, id);
  assert.ok(phase.steps.every(step => step.skipped), `${id} must not execute`);
}

// No dispatched request asked the seller for a dimension, browser family, or
// metro system its product does not list, except the universal probe every
// seller must answer with no products.
function assertAskedOnlyForSupportedTargeting(requests, support) {
  for (const { task, request } of requests) {
    if (request.context?.correlation_id === UNIVERSAL_PROBE) continue;
    for (const ask of askedTargeting(request)) {
      assert.ok(supportsAsk(support, ask), `${task} must not ask for ${ask.key} ${JSON.stringify(ask.values ?? '')}`);
    }
  }
}

test('targeting-aware discovery grades a country-and-placement seller only on what it declares', async () => {
  const support = {
    geo_countries: TARGETING_AWARE_FULL_SUPPORT.geo_countries,
    placement_selection: TARGETING_AWARE_FULL_SUPPORT.placement_selection,
  };
  const { result, phases, requests } = await runTargetingAwareDiscovery({
    support,
    capabilities: { geo_countries: true, placement_selection: true },
  });

  assert.equal(result.overall_passed, true, JSON.stringify(result.phases.filter(phase => !phase.passed)));
  assert.equal(result.failed_count, 0);
  for (const id of [...TARGETING_AWARE_CORE_PHASES, 'placement_targeting', 'inherent_fixed_placement_lifecycle', 'country_cardinality']) {
    assertPhaseExecutedAndPassed(phases[id], id);
  }
  for (const [id, dimension] of Object.entries(TARGETING_AWARE_DECLARED_PHASES)) {
    if (dimension !== 'placement_selection') assertPhaseNotApplicable(phases[id], id);
  }
  for (const id of Object.keys(TARGETING_AWARE_QUALIFIED_PHASES)) {
    if (id !== 'country_cardinality') assertPhaseNotExercised(phases[id], id);
  }
  assertAskedOnlyForSupportedTargeting(requests, support);
});

test('targeting-aware discovery grades a country-only seller on the core and lifecycle', async () => {
  const support = { geo_countries: true };
  const { result, phases, requests } = await runTargetingAwareDiscovery({
    support,
    capabilities: { geo_countries: true },
  });

  assert.equal(result.overall_passed, true, JSON.stringify(result.phases.filter(phase => !phase.passed)));
  assert.equal(result.failed_count, 0);
  for (const id of TARGETING_AWARE_CORE_PHASES) assertPhaseExecutedAndPassed(phases[id], id);
  for (const id of Object.keys(TARGETING_AWARE_DECLARED_PHASES)) assertPhaseNotApplicable(phases[id], id);
  // Legacy true country support discloses no limit, so no limit is graded.
  for (const id of Object.keys(TARGETING_AWARE_QUALIFIED_PHASES)) assertPhaseNotExercised(phases[id], id);
  assertAskedOnlyForSupportedTargeting(requests, support);
});

test('targeting-aware discovery does not apply to a seller without country targeting', async () => {
  const { result, requests } = await runTargetingAwareDiscovery({
    support: {},
    capabilities: {},
  });

  assert.equal(result.overall_passed, true);
  assert.equal(result.phases[0].phase_id, 'capability_unsupported');
  assert.deepEqual(requests, []);
});

test('targeting-aware discovery still runs every probe for a seller that declares everything', async () => {
  const { storyboard, result, phases, requests } = await runTargetingAwareDiscovery({
    support: TARGETING_AWARE_FULL_SUPPORT,
    capabilities: TARGETING_AWARE_FULL_CAPABILITIES,
  });

  assert.equal(result.overall_passed, true, JSON.stringify(result.phases.filter(phase => !phase.passed)));
  assert.equal(result.failed_count, 0);
  for (const id of [...TARGETING_AWARE_CORE_PHASES, ...TARGETING_AWARE_ALL_OPTIONAL_PHASES]) {
    assertPhaseExecutedAndPassed(phases[id], id);
  }
  // Everything except the 3.1 downshift (not advertised here) executes.
  const executable = storyboard.phases
    .filter(phase => phase.id !== 'release_downshift')
    .reduce((count, phase) => count + phase.steps.length, 0);
  assert.equal(result.passed_count, executable);
  assertAskedOnlyForSupportedTargeting(requests, TARGETING_AWARE_FULL_SUPPORT);
});

test('browser phases ask only for families the core product lists', async () => {
  const support = {
    ...TARGETING_AWARE_FULL_SUPPORT,
    browser: { families: ['chrome', 'firefox'] },
    browser_exclude: { families: ['chrome', 'firefox'] },
  };
  const { result, phases, requests } = await runTargetingAwareDiscovery({
    support,
    capabilities: TARGETING_AWARE_FULL_CAPABILITIES,
  });

  assert.equal(result.overall_passed, true, JSON.stringify(result.phases.filter(phase => !phase.passed)));
  assert.equal(result.failed_count, 0);
  for (const id of ['browser_targeting', 'browser_exclusion_targeting']) assertPhaseExecutedAndPassed(phases[id], id);
  // The seeded Safari and unknown-browser behavior needs the seeded families.
  assertPhaseNotExercised(phases.combined_targeting, 'combined_targeting');
  assertAskedOnlyForSupportedTargeting(requests, support);
});

test('a declared dimension the core product does not list is not graded', async () => {
  const { placement_selection: _unlisted, ...support } = TARGETING_AWARE_FULL_SUPPORT;
  const { result, phases, requests } = await runTargetingAwareDiscovery({
    support,
    capabilities: TARGETING_AWARE_FULL_CAPABILITIES,
  });

  assert.equal(result.overall_passed, true, JSON.stringify(result.phases.filter(phase => !phase.passed)));
  assert.equal(result.failed_count, 0);
  for (const id of ['placement_targeting', 'inherent_fixed_placement_lifecycle', 'combined_targeting']) {
    assertPhaseNotExercised(phases[id], id);
  }
  for (const id of ['property_list_targeting', 'browser_targeting', 'geo_proximity_targeting']) {
    assertPhaseExecutedAndPassed(phases[id], id);
  }
  assertAskedOnlyForSupportedTargeting(requests, support);
});

test('a country limit other than the seeded one stops before the overflow probe', async () => {
  const support = { geo_countries: { max_values_per_package: 2 } };
  const { result, phases, requests } = await runTargetingAwareDiscovery({
    support,
    capabilities: { geo_countries: true },
  });

  const [limit, overflow, readback] = phases.country_cardinality.steps;
  assert.equal(limit.step_id, 'get_country_limit');
  assert.equal(limit.passed, false);
  assert.equal(overflow.skip_reason, 'prerequisite_failed');
  assert.equal(readback.skip_reason, 'prerequisite_failed');
  assert.ok(!requests.some(({ request }) => request.packages?.[0]?.targeting_overlay?.geo_countries?.length > 1),
    'the two-country overflow must not be sent');
  assertPhaseExecutedAndPassed(phases.exact_targeting_lifecycle, 'exact_targeting_lifecycle');
  assert.equal(result.failed_count, 1);
});

test('a failing optional targeting probe does not cascade into the core lifecycle', async () => {
  const { result, phases } = await runTargetingAwareDiscovery({
    support: TARGETING_AWARE_FULL_SUPPORT,
    capabilities: TARGETING_AWARE_FULL_CAPABILITIES,
    brokenDimension: 'property_list',
  });

  assert.equal(result.overall_passed, false);
  const [discovery, ...dependents] = phases.property_list_targeting.steps;
  assert.equal(discovery.passed, false);
  for (const step of dependents) assert.equal(step.skip_reason, 'prerequisite_failed', step.step_id);
  for (const id of [
    ...TARGETING_AWARE_CORE_PHASES,
    ...TARGETING_AWARE_ALL_OPTIONAL_PHASES.filter(id => !['property_list_targeting', 'combined_targeting'].includes(id)),
  ]) {
    assertPhaseExecutedAndPassed(phases[id], id);
  }
});
