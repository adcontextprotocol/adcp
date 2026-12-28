/**
 * Runner-owned gaps do not mark a seller's coverage incomplete (adcp#9357).
 *
 * A hosted run with no webhook receiver skips webhook storyboards with
 * `requirement_unmet: webhook_receiver`, and a runner without
 * `rate_limit_trip_runner` skips the idempotency rate-limit phase with
 * `missing_test_kit_contract`. Neither is something the seller can close.
 * The pinned storyboards are the real checked-in dist/compliance caches.
 */
import { describe, expect, it } from 'vitest';
import type { ComplianceResult } from '@adcp/sdk/testing';
import { complianceResultToDbInput } from '../../src/addie/services/compliance-testing.js';
import { isCoverageIncomplete } from '../../src/compliance/run-publication.js';
import {
  classifyComplianceStep,
  isRunnerOwnedGap,
  runnerCapabilitiesFromProvenance,
  runnerOwnedGapKind,
  type RunnerCapabilities,
} from '../../src/compliance/step-disposition.js';

const AGENT_URL = 'https://sell.example/mcp';
const NO_RECEIVER: RunnerCapabilities = { webhook_receiver: false, contracts: [] };
const WITH_RECEIVER: RunnerCapabilities = { webhook_receiver: true, contracts: [] };

const webhookRequirementUnmet = {
  step: "Storyboard skipped: requires 'webhook_receiver'",
  step_id: 'requirement_unmet:webhook_receiver',
  task: '',
  skipped: true,
  skip_reason: 'requirement_unmet',
  requirement: 'webhook_receiver',
  passed: true,
};

const rateLimitWithoutContract = {
  step: 'Trip the limiter, replay the key after retry_after, assert the cached response is not RATE_LIMITED',
  step_id: 'expect_rate_limit_not_replayed',
  task: 'expect_rate_limit_not_replayed',
  skipped: true,
  skip_reason: 'missing_test_kit_contract',
  skip: { reason: 'unsatisfied_contract', detail: 'Test-kit contract "rate_limit_trip_runner" is not configured on this runner.' },
  passed: true,
};

const missingController = {
  step: 'Force upstream dependency unavailable',
  task: 'comply_test_controller',
  skipped: true,
  skip_reason: 'missing_test_controller',
  passed: false,
};

type Scenario = { scenario: string; overall_passed: boolean; steps: unknown[] };

function passingRun(extraScenarios: Scenario[], runner?: RunnerCapabilities): ComplianceResult {
  return {
    agent_url: AGENT_URL,
    adcp_version: '3.1.34',
    completeness: 'complete',
    agent_profile: { tools: ['create_media_buy', 'get_products'] },
    overall_status: 'passing',
    tracks: [{
      track: 'core',
      label: 'Core',
      status: 'pass',
      duration_ms: 1,
      scenarios: [
        {
          scenario: 'idempotency/replay_same_payload',
          overall_passed: true,
          steps: [{ step: 'Replay with the same key', step_id: 'replay_same_key', task: 'create_media_buy', passed: true }],
        },
        ...extraScenarios,
      ],
    }],
    tested_tracks: [],
    skipped_tracks: [],
    summary: { tracks_passed: 1, tracks_failed: 0, tracks_skipped: 0, tracks_partial: 0, headline: 'Passing' },
    observations: [],
    tested_at: '2026-12-05T00:00:00.000Z',
    total_duration_ms: 1,
    ...(runner && {
      hosted_provenance: {
        grading_policy_version: 'hosted-compliance-v1',
        compliance_bundle_version: '3.1.34',
        runner_capabilities: runner,
      },
    }),
  } as unknown as ComplianceResult;
}

const runnerGapScenarios: Scenario[] = [
  { scenario: 'webhook_emission/requirement_unmet', overall_passed: true, steps: [webhookRequirementUnmet] },
  { scenario: 'idempotency/rate_limit_replay_invariant', overall_passed: true, steps: [rateLimitWithoutContract] },
];

describe('runnerOwnedGapKind', () => {
  it('attributes a missing webhook receiver to the runner only when the run had none', () => {
    expect(runnerOwnedGapKind(webhookRequirementUnmet, { runner: NO_RECEIVER })).toBe('webhook_receiver_unavailable');
    expect(runnerOwnedGapKind(webhookRequirementUnmet, { runner: WITH_RECEIVER })).toBeUndefined();
  });

  it('attributes a missing test-kit contract to the runner only when the runner did not configure it', () => {
    expect(runnerOwnedGapKind(rateLimitWithoutContract, { runner: NO_RECEIVER, requiredContract: 'rate_limit_trip_runner' }))
      .toBe('runner_contract_unavailable');
    expect(isRunnerOwnedGap(rateLimitWithoutContract, {
      runner: { webhook_receiver: false, contracts: ['rate_limit_trip_runner'] },
      requiredContract: 'rate_limit_trip_runner',
    })).toBe(false);
    // Without the pinned contract the gap cannot be attributed to the runner.
    expect(isRunnerOwnedGap(rateLimitWithoutContract, { runner: NO_RECEIVER })).toBe(false);
  });

  it('never attributes a gap to an unknown runner or a seller-owned setup gap', () => {
    expect(isRunnerOwnedGap(webhookRequirementUnmet, {})).toBe(false);
    expect(isRunnerOwnedGap(missingController, { runner: NO_RECEIVER })).toBe(false);
    expect(isRunnerOwnedGap({ ...webhookRequirementUnmet, requirement: 'controller' }, { runner: NO_RECEIVER })).toBe(false);
    expect(classifyComplianceStep(missingController)).toBe('setup_gap');
  });

  it('reads runner capabilities from provenance and rejects malformed values', () => {
    expect(runnerCapabilitiesFromProvenance({ runner_capabilities: NO_RECEIVER })).toEqual(NO_RECEIVER);
    expect(runnerCapabilitiesFromProvenance({ runner_capabilities: { webhook_receiver: 'no', contracts: [] } })).toBeUndefined();
    expect(runnerCapabilitiesFromProvenance({ grading_policy_version: 'hosted-compliance-v1' })).toBeUndefined();
    expect(runnerCapabilitiesFromProvenance(null)).toBeUndefined();
  });
});

describe('hosted coverage with runner-owned gaps (adcp#9357)', () => {
  it('does not mark a passing run coverage-incomplete when its only gaps are the runner\'s', () => {
    const input = complianceResultToDbInput(passingRun(runnerGapScenarios, NO_RECEIVER), AGENT_URL, 'production');

    expect(input.overall_status).toBe('passing');
    expect(input.tracks_json).toEqual([
      expect.objectContaining({
        track: 'core',
        status: 'pass',
        has_coverage_gap_skip: false,
        // Still visible to the owner, as a runner-side gap.
        has_runner_gap_skip: true,
        skipped_by_reason: { requirement_unmet: 1, missing_test_kit_contract: 1 },
      }),
    ]);
    expect(isCoverageIncomplete(input.tracks_json)).toBe(false);
    expect(input.provenance_json?.runner_capabilities).toEqual(NO_RECEIVER);
  });

  it('grades the rate-limit phase not_applicable when the runner lacks rate_limit_trip_runner', () => {
    const input = complianceResultToDbInput(passingRun([runnerGapScenarios[1]], NO_RECEIVER), AGENT_URL, 'production');
    // Only the executed replay step counts; the rate-limit phase is neither a
    // failure nor a gap in the storyboard's denominator.
    expect(input.storyboard_statuses).toEqual([
      expect.objectContaining({ storyboard_id: 'idempotency', status: 'passing', steps_passed: 1, steps_total: 1 }),
    ]);
    expect(input.tracks_json[0]).toMatchObject({ has_coverage_gap_skip: false, has_runner_gap_skip: true });
  });

  it('keeps requirement_unmet a seller gap when the hosted run attached a receiver', () => {
    const input = complianceResultToDbInput(
      passingRun([runnerGapScenarios[0]], WITH_RECEIVER),
      AGENT_URL,
      'production',
    );
    expect(input.tracks_json[0]).toMatchObject({ track: 'core', has_coverage_gap_skip: true });
    expect(input.tracks_json[0]).not.toHaveProperty('has_runner_gap_skip');
    expect(isCoverageIncomplete(input.tracks_json)).toBe(true);
  });

  it('keeps a webhook gap the seller\'s when the run did not record what the runner offered', () => {
    const input = complianceResultToDbInput(passingRun([runnerGapScenarios[0]]), AGENT_URL, 'production');
    expect(isCoverageIncomplete(input.tracks_json)).toBe(true);
    expect(input.tracks_json[0]).not.toHaveProperty('has_runner_gap_skip');
  });

  it('still marks coverage incomplete for a seller-fixable setup gap beside runner gaps', () => {
    const input = complianceResultToDbInput(
      passingRun([
        ...runnerGapScenarios,
        { scenario: 'stale_response_advisory/stale_response_forcing', overall_passed: true, steps: [missingController] },
      ], NO_RECEIVER),
      AGENT_URL,
      'production',
    );
    expect(input.tracks_json[0]).toMatchObject({ has_coverage_gap_skip: true, has_runner_gap_skip: true });
    expect(isCoverageIncomplete(input.tracks_json)).toBe(true);
  });

  it('does not let a track holding only runner gaps block promotion', () => {
    // The SDK reports a run with a skipped track as partial; hosted grading
    // promotes it only when no seller-owned gap explains the skip.
    const run = passingRun([], NO_RECEIVER);
    run.overall_status = 'partial';
    run.tracks.push({
      track: 'webhooks',
      label: 'Webhooks',
      status: 'skip',
      duration_ms: 1,
      scenarios: [runnerGapScenarios[0] as unknown as ComplianceResult['tracks'][number]['scenarios'][number]],
    } as ComplianceResult['tracks'][number]);
    const input = complianceResultToDbInput(run, AGENT_URL, 'production');
    expect(input.overall_status).toBe('passing');
    expect(input.tracks_json[1]).toMatchObject({
      track: 'webhooks', status: 'skip', has_coverage_gap_skip: false, has_runner_gap_skip: true,
    });

    const withReceiver = passingRun([], WITH_RECEIVER);
    withReceiver.overall_status = 'partial';
    withReceiver.tracks.push({ ...run.tracks[1] });
    // With a receiver attached the gap is the seller's, so it blocks promotion.
    expect(complianceResultToDbInput(withReceiver, AGENT_URL, 'production').overall_status).not.toBe('passing');
  });
});

/**
 * A storyboard that seeds products through comply_test_controller cannot run
 * against an agent with no media-buy surface. The runner skips its seeding
 * phase as `fixture_seed_unsupported`; for a signals-only agent that is not
 * missing coverage (adcp#9431). A media-buy seller whose controller lacks
 * `seed_product` still has a gap it can close.
 */
describe('controller seeds outside the agent\'s declared surface (adcp#9431)', () => {
  const SIGNALS_ONLY = {
    supported_protocols: ['signals', 'compliance_testing'],
    tools: ['get_adcp_capabilities', 'get_signals', 'activate_signal', 'comply_test_controller'],
  };
  const MEDIA_BUY_SELLER = {
    supported_protocols: ['media_buy', 'compliance_testing'],
    tools: ['get_adcp_capabilities', 'get_products', 'create_media_buy', 'comply_test_controller'],
  };

  // The SDK's buildUnsupportedSeedResult, as the track projection carries it:
  // every seed call in the phase is skipped, including seeds the controller
  // does support (seed_account here).
  const unsupportedSeed = (stepId: string) => ({
    step: `Seed ${stepId}`,
    step_id: stepId,
    task: 'comply_test_controller',
    passed: true,
    skipped: true,
    skip_reason: 'fixture_seed_unsupported',
    duration_ms: 0,
    validations: [],
  });
  const skippedSteps = (count: number, reason: string, task: string) =>
    Array.from({ length: count }, (_, i) => ({
      step: `Step ${i + 1}`, step_id: `step_${i + 1}`, task, passed: true, skipped: true, skip_reason: reason,
    }));

  const idempotencySeeding = {
    scenario: 'idempotency/__controller_seeding__',
    overall_passed: true,
    steps: [
      unsupportedSeed('seed_account.buyer'),
      unsupportedSeed('seed_product.idempotency_product'),
      unsupportedSeed('seed_pricing_option.idempotency_product.cpm'),
    ],
  };
  const deterministicSeeding = {
    scenario: 'deterministic_testing/__controller_seeding__',
    overall_passed: true,
    steps: [
      unsupportedSeed('seed_account.buyer'),
      unsupportedSeed('seed_account.operator'),
      unsupportedSeed('seed_product.state_machine_product'),
      unsupportedSeed('seed_pricing_option.state_machine_product.cpm'),
    ],
  };

  /**
   * The hosted heartbeat's core track from the issue, anonymised:
   * skipped_by_reason { missing_tool: 4, not_applicable: 40,
   * requirement_unmet: 1, capability_unsupported: 7,
   * fixture_seed_unsupported: 23 }.
   */
  function issueRun(agentProfile: Record<string, unknown>): ComplianceResult {
    const scenarios = [
      {
        scenario: 'signal_marketplace/discovery',
        overall_passed: true,
        steps: [{ step: 'Discover signals', step_id: 'get_signals', task: 'get_signals', passed: true }],
      },
      idempotencySeeding,
      deterministicSeeding,
      {
        scenario: 'idempotency/replay_same_payload',
        overall_passed: true,
        steps: skippedSteps(8, 'fixture_seed_unsupported', 'create_media_buy'),
      },
      {
        scenario: 'deterministic_testing/media_buy_state_machine',
        overall_passed: true,
        steps: skippedSteps(8, 'fixture_seed_unsupported', 'comply_test_controller'),
      },
      ...['sales_catalog', 'creative_lifecycle', 'media_buy_reporting', 'brand_rights'].map(id => ({
        scenario: `${id}/missing_tool`,
        overall_passed: true,
        steps: [{ step: 'Storyboard skipped: missing tool', step_id: 'missing_tool', task: '', passed: true,
          skipped: true, skip_reason: 'missing_tool' }],
      })),
      { scenario: 'property_governance/not_applicable', overall_passed: true, steps: skippedSteps(40, 'not_applicable', '') },
      { scenario: 'webhook_emission/requirement_unmet', overall_passed: true, steps: [webhookRequirementUnmet] },
      {
        scenario: 'signed_requests/capability_discovery',
        overall_passed: true,
        steps: skippedSteps(7, 'capability_unsupported', 'get_adcp_capabilities'),
      },
    ];
    return {
      agent_url: 'https://signals.example/mcp',
      adcp_version: '3.3.4',
      completeness: 'complete',
      agent_profile: agentProfile,
      overall_status: 'passing',
      tracks: [{ track: 'core', label: 'Core', status: 'pass', duration_ms: 1, scenarios }],
      tested_tracks: [],
      skipped_tracks: [],
      summary: { tracks_passed: 1, tracks_failed: 0, tracks_skipped: 0, tracks_partial: 0, headline: 'Passing' },
      observations: [],
      tested_at: '2026-12-08T12:07:19.000Z',
      total_duration_ms: 1,
      hosted_provenance: {
        grading_policy_version: 'hosted-compliance-v1',
        compliance_bundle_version: '3.3.4',
        runner_capabilities: NO_RECEIVER,
      },
    } as unknown as ComplianceResult;
  }

  const ISSUE_SKIPPED_BY_REASON = {
    missing_tool: 4,
    not_applicable: 40,
    requirement_unmet: 1,
    capability_unsupported: 7,
    fixture_seed_unsupported: 23,
  };

  it('does not mark a signals-only agent coverage-incomplete for product seeds it has no surface for', () => {
    const input = complianceResultToDbInput(issueRun(SIGNALS_ONLY), 'https://signals.example/mcp', 'production');
    expect(input.tracks_json[0]).toMatchObject({
      track: 'core',
      has_coverage_gap_skip: false,
      // The webhook receiver is still the runner's gap (adcp#9357).
      has_runner_gap_skip: true,
      skipped_by_reason: ISSUE_SKIPPED_BY_REASON,
    });
    expect(isCoverageIncomplete(input.tracks_json)).toBe(false);
    expect(input.overall_status).toBe('passing');
  });

  it('keeps the same skips a coverage gap for a media-buy seller whose controller lacks seed_product', () => {
    const input = complianceResultToDbInput(issueRun(MEDIA_BUY_SELLER), 'https://sell.example/mcp', 'production');
    expect(input.tracks_json[0]).toMatchObject({
      track: 'core',
      has_coverage_gap_skip: true,
      skipped_by_reason: ISSUE_SKIPPED_BY_REASON,
    });
    expect(isCoverageIncomplete(input.tracks_json)).toBe(true);
  });

  it('grades every unsupported seed in the phase not_applicable, including seeds the controller supports', () => {
    const run = { agent_profile: SIGNALS_ONLY, tracks: [{ scenarios: [deterministicSeeding] }] };
    for (const step of deterministicSeeding.steps) {
      expect(classifyComplianceStep(step, deterministicSeeding.scenario, run)).toBe('not_applicable');
    }
  });

  it('keeps an unsupported seed a setup gap when the agent owes the fixture or its surface is unknown', () => {
    const product = unsupportedSeed('seed_product.p');
    const scenario = 'idempotency/__controller_seeding__';
    const runFor = (agent: Record<string, unknown> | undefined, steps: unknown[] = [product]) =>
      ({ agent_profile: agent, tracks: [{ scenarios: [{ scenario, steps }] }] });

    // No run context: the classifier's previous behaviour.
    expect(classifyComplianceStep(product, scenario)).toBe('setup_gap');
    expect(classifyComplianceStep(product, scenario, runFor(MEDIA_BUY_SELLER))).toBe('setup_gap');
    // Advertising a task that reads products owes the seed without the protocol claim.
    expect(classifyComplianceStep(product, scenario,
      runFor({ supported_protocols: ['signals'], tools: ['get_signals', 'get_products'] }))).toBe('setup_gap');
    // Unknown declarations fail closed.
    expect(classifyComplianceStep(product, scenario, runFor({ tools: ['get_signals'] }))).toBe('setup_gap');
    expect(classifyComplianceStep(product, scenario, runFor(undefined))).toBe('setup_gap');
    // Without the seed_* step id (rc.33 projection) the fixture kind is unknown.
    const untitled = { ...product, step_id: undefined };
    expect(classifyComplianceStep(untitled, scenario, runFor(SIGNALS_ONLY, [untitled]))).toBe('setup_gap');
    // A seed every controller owes (seed_account alone) stays a gap.
    const account = unsupportedSeed('seed_account.buyer');
    expect(classifyComplianceStep(account, scenario, runFor(SIGNALS_ONLY, [account]))).toBe('setup_gap');
  });

  it('keeps genuine seeding failures setup gaps for a signals-only agent', () => {
    const scenario = 'deterministic_testing/__controller_seeding__';
    const missingControllerSeed = {
      ...unsupportedSeed('seed_product.p'), skip_reason: 'missing_test_controller',
    };
    const failedSeedCall = {
      step: 'Seed product p', step_id: 'seed_product.p', task: 'comply_test_controller', passed: false,
      error: 'comply_test_controller seed_product call failed',
    };
    const seedingFailed = { ...unsupportedSeed('seed_product.p'), skip_reason: 'controller_seeding_failed' };
    for (const step of [missingControllerSeed, failedSeedCall, seedingFailed]) {
      const run = { agent_profile: SIGNALS_ONLY, tracks: [{ scenarios: [{ scenario, steps: [step] }] }] };
      expect(classifyComplianceStep(step, scenario, run)).toBe('setup_gap');
    }
  });
});
