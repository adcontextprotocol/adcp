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

describe('unsupported controller seeds (adcp#9431)', () => {
  function grade(protocols: string[] | undefined, scenario?: string, reason = 'fixture_seed_unsupported', id = 'idempotency') {
    const run = passingRun([{
      scenario: `${id}/__controller_seeding__`,
      overall_passed: true,
      steps: ['seed_account.a', 'seed_product.p'].map(step_id => ({
        step_id, task: 'comply_test_controller', passed: true, skipped: true,
        skip_reason: reason, unsupported_seed_scenario: scenario,
      })),
    }]);
    run.adcp_version = '3.3.4';
    run.agent_profile = {
      ...run.agent_profile,
      tools: ['get_signals', 'comply_test_controller'],
      supported_protocols: protocols,
    } as ComplianceResult['agent_profile'];
    return complianceResultToDbInput(run, AGENT_URL, 'production');
  }

  it.each(['seed_product', 'seed_pricing_option'])('ignores %s outside media buying without crediting a pass', scenario => {
    const input = grade(['signals', 'compliance_testing'], scenario);
    expect(input.overall_status).toBe('passing');
    expect(isCoverageIncomplete(input.tracks_json)).toBe(false);
    expect(input.tracks_json[0]).toMatchObject({
      has_coverage_gap_skip: false,
      skipped_by_reason: { fixture_seed_unsupported: 2 },
    });
    expect(input.storyboard_statuses).toEqual([
      expect.objectContaining({ storyboard_id: 'idempotency', steps_passed: 1, steps_total: 1 }),
    ]);
  });

  it('keeps applicable, unknown and failed setup gaps', () => {
    for (const input of [
      grade(['signals', 'media_buy'], 'seed_product'),
      grade(undefined, 'seed_product'),
      grade([], 'seed_product'),
      grade([''], 'seed_product'),
      grade(['signals'], 'seed_product', 'fixture_seed_unsupported', 'media_buy_seller/governance_approved'),
      grade(['signals']),
      grade(['signals'], 'seed_account'),
      grade(['signals'], 'seed_product', 'fixture_seed_unsupported', 'unknown-storyboard'),
      grade(['signals'], 'seed_product', 'missing_test_controller'),
      grade(['signals'], 'seed_product', 'controller_seeding_failed'),
    ]) {
      expect(input.tracks_json[0].has_coverage_gap_skip).toBe(true);
    }
  });
});
