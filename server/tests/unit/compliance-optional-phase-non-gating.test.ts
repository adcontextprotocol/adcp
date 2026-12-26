/**
 * Hosted grading leaves non-gating optional-phase failures out of the
 * storyboard and track verdicts (adcp#9608).
 *
 * storyboard-schema.yaml: failures inside an `optional: true` phase do not
 * fail the storyboard on their own. The SDK runner marks such a failure
 * `counts_toward_failure: false` and counts its stateful cascade as skipped,
 * but its track projection drops the marker, so hosted grading recovers it
 * from the pinned storyboard.
 *
 * Fixtures are SDK StoryboardResults run through the installed SDK's own
 * track projection, graded against the real checked-in dist/compliance/3.2.12
 * storyboards.
 */
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { ComplianceResult, TrackResult } from '@adcp/sdk/testing';
import {
  complianceResultToDbInput,
  deriveStoryboardStatuses,
} from '../../src/addie/services/compliance-testing.js';
import {
  classifyComplianceStep,
  isCapabilityGatedPhase,
  isNonGatingOptionalPhaseStep,
} from '../../src/compliance/step-disposition.js';

// The mapper has no public export; resolve its file from the public testing entry.
const require = createRequire(import.meta.url);
const { mapStoryboardResultsToTrackResult } = require(join(
  dirname(require.resolve('@adcp/sdk/testing')), 'compliance/storyboard-tracks.js',
)) as { mapStoryboardResultsToTrackResult: (track: string, results: unknown[], profile?: unknown) => TrackResult };

const AGENT_URL = 'https://sell.example/mcp';
const INLINE = 'media_buy_seller/inline_creatives_without_sync';
const SECURITY = 'security_baseline';
const LIFECYCLE = 'creative/creative_lifecycle_webhooks';
const BILLING = 'billing_gate_dispatch';
const MODE_GATE = 'comply_controller_mode_gate';

type Validation = { check: string; passed: boolean; description: string };
type SdkStep = {
  step_id: string;
  title: string;
  task: string;
  passed: boolean;
  duration_ms: number;
  validations: Validation[];
  response?: Record<string, unknown>;
  error?: string;
  skipped?: boolean;
  skip_reason?: string;
  skip?: { reason: string; detail: string };
  counts_toward_failure?: boolean;
};
/** A phase the runner skipped (skip_if, requires_capability) projects with no steps. */
type SdkPhase = { phase_id: string; steps: SdkStep[] };

const check = (name: string, passed = true): Validation => ({ check: name, passed, description: name });

function pass(stepId: string, task: string, checks: string[] = ['response_schema']): SdkStep {
  return {
    step_id: stepId, title: stepId, task, passed: true, duration_ms: 5,
    validations: checks.map(name => check(name)), response: { status: 'completed' },
  };
}

/** An executed failure, as the runner records it (with a response). */
function fail(stepId: string, task: string, validations: Validation[], opts: { nonGating?: boolean; response?: Record<string, unknown> } = {}): SdkStep {
  return {
    step_id: stepId, title: stepId, task, passed: false, duration_ms: 5, validations,
    response: opts.response ?? { status: 'completed' }, error: `${stepId} failed`,
    // What the SDK runner sets on a non-gating optional-phase failure; the
    // projection drops it.
    ...(opts.nonGating && { counts_toward_failure: false }),
  };
}

/** The runner's stateful cascade after a failed stateful step. */
function cascade(stepId: string, task: string): SdkStep {
  const detail = 'Skipped: prior stateful step failed.';
  return {
    step_id: stepId, title: stepId, task, passed: false, skipped: true, skip_reason: 'prerequisite_failed',
    skip: { reason: 'prerequisite_failed', detail }, duration_ms: 0, validations: [], error: detail,
  };
}

/** A runner-built routing failure: no validations, no response, zero duration. */
function routingFailure(stepId: string, task: string): SdkStep {
  return { step_id: stepId, title: stepId, task, passed: false, duration_ms: 0, validations: [], error: 'No agent routes this step' };
}

function storyboardResult(id: string, phases: SdkPhase[], overallPassed: boolean) {
  const steps = phases.flatMap(phase => phase.steps);
  return {
    storyboard_id: id,
    storyboard_title: id,
    agent_url: AGENT_URL,
    overall_passed: overallPassed,
    phases: phases.map(phase => ({
      phase_id: phase.phase_id,
      phase_title: phase.phase_id,
      passed: phase.steps.every(step => step.passed || (step.skipped && step.skip_reason !== 'prerequisite_failed')),
      duration_ms: 5,
      steps: phase.steps.map(step => ({ ...step, storyboard_id: id, phase_id: phase.phase_id, context: {}, extraction: { path: 'none' } })),
    })),
    context: {},
    total_duration_ms: 5,
    passed_count: steps.filter(step => step.passed && !step.skipped).length,
    failed_count: steps.filter(step => !step.passed && !step.skipped && step.counts_toward_failure !== false).length,
    skipped_count: steps.filter(step => step.skipped).length,
    tested_at: '2026-12-18T00:00:00.000Z',
  };
}

function project(track: string, storyboards: ReturnType<typeof storyboardResult>[], adcpVersion: string | null = '3.2.12'): ComplianceResult {
  const projected = mapStoryboardResultsToTrackResult(track, storyboards);
  return {
    agent_url: AGENT_URL,
    ...(adcpVersion && { adcp_version: adcpVersion }),
    completeness: 'complete',
    agent_profile: { tools: ['get_adcp_capabilities', 'get_products', 'create_media_buy', 'update_media_buy', 'get_media_buys'] },
    overall_status: projected.status === 'fail' ? 'failing' : projected.status === 'pass' ? 'passing' : 'partial',
    tracks: [projected],
    tested_tracks: [],
    skipped_tracks: [],
    summary: { tracks_passed: projected.status === 'pass' ? 1 : 0, tracks_failed: projected.status === 'fail' ? 1 : 0,
      tracks_skipped: 0, tracks_partial: projected.status === 'partial' ? 1 : 0, headline: 'Graded' },
    observations: [],
    tested_at: '2026-12-18T00:00:00.000Z',
    total_duration_ms: 5,
  } as unknown as ComplianceResult;
}

const grade = (result: ComplianceResult) => complianceResultToDbInput(result, AGENT_URL, 'production', 'heartbeat');

/** The probe a canonical-only seller fails: no deprecated format_ids to capture. */
function legacyProbe(): SdkStep {
  return fail('get_products_legacy_format', 'get_products', [
    check('response_schema'), check('field_present', false), check('field_present', false), check('field_value'),
  ], { nonGating: true });
}

/**
 * The run from adcp#9608: a canonical-only seller. The three skip_if paths
 * that need another declaration shape project with no steps.
 */
function canonicalOnlyInline(overrides: { legacy?: SdkStep; productScoped?: SdkStep[] } = {}, overallPassed = true) {
  return storyboardResult(INLINE, [
    { phase_id: 'capability_discovery', steps: [pass('get_capabilities', 'get_adcp_capabilities')] },
    { phase_id: 'canonical_format_discovery', steps: [pass('get_products_canonical_format', 'get_products')] },
    { phase_id: 'canonical_unnamed_option_inline_path', steps: [] },
    { phase_id: 'canonical_product_scoped_inline_path', steps: overrides.productScoped ?? [
      pass('create_buy_with_product_scoped_inline_creative', 'create_media_buy'),
      pass('update_buy_with_replacement_product_scoped_inline_creative', 'update_media_buy'),
      pass('get_product_scoped_media_buy_after_inline_replacement', 'get_media_buys'),
    ] },
    { phase_id: 'canonical_publisher_scoped_inline_path', steps: [] },
    { phase_id: 'legacy_format_discovery', steps: [overrides.legacy ?? legacyProbe()] },
    { phase_id: 'legacy_format_inline_path', steps: [] },
    { phase_id: 'verify_format_coverage', steps: [pass('assert_inline_creative_path', 'assert_contribution', ['any_of'])] },
  ], overallPassed);
}

describe('non-gating optional-phase failures (adcp#9608)', () => {
  it('grades a canonical-only inline_creatives_without_sync run passing and keeps the red probe visible', () => {
    const result = project('media_buy', [canonicalOnlyInline()]);
    // The SDK's own projection already grades the track clean.
    expect(result.tracks[0].status).toBe('pass');

    // Hosted grading previously reported this storyboard partial, 9/10.
    expect(deriveStoryboardStatuses(result)).toEqual([{
      storyboard_id: INLINE,
      status: 'passing',
      steps_passed: 9,
      steps_total: 9,
    }]);

    const input = grade(result);
    expect(input.overall_status).toBe('passing');
    expect(input.tracks_passed).toBe(1);
    expect(input.tracks_partial).toBe(0);
    expect(input.tracks_json).toEqual([expect.objectContaining({
      track: 'media_buy',
      status: 'pass',
      scenario_count: 8,
      // The legacy discovery phase still did not pass.
      passed_count: 7,
    })]);
    // The failing probe's evidence is still stored for the owner.
    expect(input.step_diagnostics).toEqual([expect.objectContaining({
      storyboard_id: INLINE,
      phase_id: 'legacy_format_discovery',
      step_id: 'get_products_legacy_format',
      step_passed: false,
    })]);
  });

  it('counts a required-phase failure in the same storyboard', () => {
    const result = project('media_buy', [canonicalOnlyInline({
      productScoped: [
        fail('create_buy_with_product_scoped_inline_creative', 'create_media_buy', [check('field_present', false)]),
        pass('update_buy_with_replacement_product_scoped_inline_creative', 'update_media_buy'),
        pass('get_product_scoped_media_buy_after_inline_replacement', 'get_media_buys'),
      ],
    }, false)]);

    expect(deriveStoryboardStatuses(result)).toEqual([expect.objectContaining({
      storyboard_id: INLINE,
      status: 'partial',
      steps_passed: 8,
      steps_total: 9,
      failure_count: 1,
      first_failed_step_id: 'create_buy_with_product_scoped_inline_creative',
    })]);
    const input = grade(result);
    expect(input.tracks_json[0].status).toBe('partial');
    expect(input.overall_status).toBe('partial');
  });

  it('counts an optional-phase failure that carries a failed assertion', () => {
    const result = project('media_buy', [canonicalOnlyInline({
      legacy: fail('get_products_legacy_format', 'get_products', [check('response_schema'), check('assertion', false)]),
    })]);

    expect(deriveStoryboardStatuses(result)).toEqual([expect.objectContaining({
      storyboard_id: INLINE, status: 'partial', steps_passed: 9, steps_total: 10, failure_count: 1,
    })]);
    expect(grade(result).tracks_json[0].status).toBe('partial');
  });

  it('counts a routing failure and a prepared-fixture refusal in an optional phase', () => {
    for (const legacy of [
      routingFailure('get_products_legacy_format', 'get_products'),
      fail('get_products_legacy_format', 'get_products', [check('prepared_fixtures_authorization', false)], { response: undefined }),
    ]) {
      const result = project('media_buy', [canonicalOnlyInline({ legacy }, false)]);
      expect(deriveStoryboardStatuses(result)).toEqual([expect.objectContaining({
        storyboard_id: INLINE, status: 'partial', steps_passed: 9, steps_total: 10, failure_count: 1,
      })]);
      expect(grade(result).tracks_json[0].status).toBe('partial');
    }
  });

  it('keeps counting when the pinned storyboard is unknown', () => {
    const result = project('media_buy', [canonicalOnlyInline()], null);

    expect(deriveStoryboardStatuses(result)).toEqual([expect.objectContaining({
      storyboard_id: INLINE, status: 'partial', steps_passed: 9, steps_total: 10,
    })]);
  });

  describe('stateful cascades', () => {
    function lifecycle(purged: SdkPhase['steps'], overallPassed: boolean, statusChanged?: SdkStep[]) {
      return storyboardResult(LIFECYCLE, [
        { phase_id: 'register_account_lifecycle_subscriber', steps: [pass('sync_accounts_with_lifecycle_notifications', 'sync_accounts')] },
        { phase_id: 'seed_creative', steps: [
          pass('sync_creative', 'sync_creatives'), pass('force_creative_approved', 'comply_test_controller'),
        ] },
        { phase_id: 'status_changed_event', steps: statusChanged ?? [
          pass('force_creative_suspended', 'comply_test_controller'),
          pass('expect_suspended_webhook', 'expect_webhook', []),
        ] },
        { phase_id: 'purged_event_optional', steps: purged },
      ], overallPassed);
    }

    it('does not count the cascade after a failed stateful step in an optional phase', () => {
      const result = project('creative', [lifecycle([
        fail('force_creative_purged', 'comply_test_controller', [check('response_schema', false)], { nonGating: true }),
        cascade('expect_purged_webhook', 'expect_webhook'),
        cascade('list_creatives_after_purge', 'list_creatives'),
      ], true)]);

      expect(deriveStoryboardStatuses(result)).toEqual([{
        storyboard_id: LIFECYCLE, status: 'passing', steps_passed: 5, steps_total: 5,
      }]);
      expect(grade(result).tracks_json[0]).toMatchObject({ status: 'pass', scenario_count: 4, passed_count: 3 });
    });

    it('still counts a cascade in a required phase', () => {
      const result = project('creative', [lifecycle([pass('force_creative_purged', 'comply_test_controller')], false, [
        fail('force_creative_suspended', 'comply_test_controller', [check('field_value', false)]),
        cascade('expect_suspended_webhook', 'expect_webhook'),
      ])]);

      expect(deriveStoryboardStatuses(result)).toEqual([expect.objectContaining({
        storyboard_id: LIFECYCLE, status: 'partial', steps_passed: 4, steps_total: 6, failure_count: 1, skipped_count: 1,
      })]);
    });
  });

  describe('capability-gated optional phases', () => {
    function billing(gate: SdkStep) {
      return storyboardResult(BILLING, [
        { phase_id: 'capability_discovery', steps: [pass('get_capabilities', 'get_adcp_capabilities')] },
        { phase_id: 'capability_gate_operator', steps: [gate] },
      ], true);
    }
    const acceptedUnsupportedBilling = () => fail('sync_accounts_unsupported_operator_billing', 'sync_accounts',
      [check('response_schema'), check('field_value', false)], { nonGating: true });

    it('keeps counting a failure in an optional phase that declares requires_capability', () => {
      const result = project('error_handling', [billing(acceptedUnsupportedBilling())]);

      expect(deriveStoryboardStatuses(result)).toEqual([expect.objectContaining({
        storyboard_id: BILLING, status: 'partial', steps_passed: 1, steps_total: 2, failure_count: 1,
      })]);
      expect(grade(result).tracks_json[0].status).toBe('partial');
    });

    it('keeps counting it even when the step carries the runner marker', () => {
      const result = project('error_handling', [billing(acceptedUnsupportedBilling())]);
      // A future projection that carries the marker through.
      (result.tracks[0].scenarios[1].steps![0] as { counts_toward_failure?: boolean }).counts_toward_failure = false;

      expect(deriveStoryboardStatuses(result)).toEqual([expect.objectContaining({
        storyboard_id: BILLING, status: 'partial', failure_count: 1,
      })]);
    });
  });

  describe('security_baseline oauth_discovery', () => {
    function securityRun(prmStatus: number) {
      const detected = prmStatus >= 200 && prmStatus < 300;
      const prm: SdkStep = detected
        ? { ...pass('probe_protected_resource', 'protected_resource_metadata', ['http_status', 'field_present']), response: { status: prmStatus } }
        : fail('probe_protected_resource', 'protected_resource_metadata', [check('http_status', false)],
          { nonGating: true, response: { status: prmStatus } });
      return project('security', [storyboardResult(SECURITY, [
        { phase_id: 'unauth_rejection', steps: [pass('probe_unauth', 'get_products', ['http_status_in'])] },
        { phase_id: 'api_key_path', steps: [
          pass('probe_api_key', 'get_products', ['field_present']),
          pass('probe_invalid_api_key', 'get_products', ['http_status_in']),
        ] },
        { phase_id: 'basic_path', steps: [] },
        { phase_id: 'oauth_discovery', steps: [
          prm,
          // After a 2xx probe the runner counts this; otherwise it marks it non-gating.
          fail('probe_auth_server_metadata', 'oauth_auth_server_metadata', [check('field_present', false)], { nonGating: !detected }),
        ] },
        { phase_id: 'mechanism_required', steps: [pass('assert_mechanism', 'assert_contribution', ['any_of'])] },
      ], !detected)]);
    }

    it('counts failures after the protected-resource probe detected OAuth', () => {
      const result = securityRun(200);

      expect(deriveStoryboardStatuses(result)).toEqual([expect.objectContaining({
        storyboard_id: SECURITY,
        status: 'partial',
        steps_passed: 6,
        steps_total: 7,
        failure_count: 1,
        first_failed_step_id: 'probe_auth_server_metadata',
      })]);
      const input = grade(result);
      expect(input.tracks_json[0].status).toBe('partial');
      expect(input.overall_status).toBe('partial');
    });

    it('does not count them when the probe found no OAuth metadata', () => {
      const result = securityRun(404);

      expect(deriveStoryboardStatuses(result)).toEqual([{
        storyboard_id: SECURITY, status: 'passing', steps_passed: 5, steps_total: 5,
      }]);
      expect(grade(result).tracks_json[0]).toMatchObject({ status: 'pass', scenario_count: 5, passed_count: 4 });
    });
  });

  it('still fails comply_controller_mode_gate through its storyboard verdict', () => {
    // Its only phase is optional, so the runner does not count the step, but
    // with no passing phase the storyboard verdict fails. The (Sandbox) AAO
    // Verified tier depends on this.
    const result = project('security', [storyboardResult(MODE_GATE, [{
      phase_id: 'live_account_denial',
      steps: [fail('deny_live_caller', 'comply_test_controller',
        [check('response_schema'), check('field_value', false), check('field_value', false)], { nonGating: true })],
    }], false)]);
    expect(result.tracks[0].scenarios.map(scenario => scenario.scenario))
      .toEqual([`${MODE_GATE}/live_account_denial`, `${MODE_GATE}/storyboard`]);

    expect(deriveStoryboardStatuses(result)).toEqual([expect.objectContaining({
      storyboard_id: MODE_GATE, status: 'failing', steps_passed: 0, steps_total: 1, failure_count: 1,
    })]);
    const input = grade(result);
    expect(input.tracks_json[0].status).toBe('fail');
    expect(input.overall_status).toBe('failing');
  });
});

describe('classifyComplianceStep counts_toward_failure', () => {
  it('honours the runner marker on an executed failure', () => {
    expect(classifyComplianceStep({ passed: false, counts_toward_failure: false })).toBe('non_gating');
    expect(classifyComplianceStep({ passed: false, counts_toward_failure: true })).toBe('failed');
    expect(classifyComplianceStep({ passed: false })).toBe('failed');
    expect(classifyComplianceStep({ passed: true, counts_toward_failure: false })).toBe('passed');
  });

  it('does not let the structural fallback override an explicit counting marker', () => {
    const result = project('media_buy', [canonicalOnlyInline()]);
    const legacy = result.tracks[0].scenarios.find(scenario => scenario.scenario === `${INLINE}/legacy_format_discovery`)!;
    (legacy.steps![0] as { counts_toward_failure?: boolean }).counts_toward_failure = true;
    expect(deriveStoryboardStatuses(result)).toEqual([expect.objectContaining({ status: 'partial', failure_count: 1 })]);
  });
});

describe('isNonGatingOptionalPhaseStep', () => {
  const optional = { optional: true };
  const failed = {
    passed: false, task: 'oauth_auth_server_metadata', duration_ms: 5,
    validations: [{ check: 'field_present', passed: false }], observation_data: { status: 'completed' },
  };
  const prm = (status: number) => ({ passed: true, task: 'protected_resource_metadata', observation_data: { status } });

  it('applies only inside an optional phase that is not capability-gated', () => {
    expect(isNonGatingOptionalPhaseStep(failed, { phase: optional, phaseSteps: [failed] })).toBe(true);
    expect(isNonGatingOptionalPhaseStep(failed, { phase: { optional: false }, phaseSteps: [failed] })).toBe(false);
    expect(isNonGatingOptionalPhaseStep(failed, { phase: undefined, phaseSteps: [failed] })).toBe(false);
    expect(isNonGatingOptionalPhaseStep(failed, {
      phase: { optional: true, skip_if: '!context.x' }, phaseSteps: [failed],
    })).toBe(false);
    expect(isNonGatingOptionalPhaseStep(failed, {
      phase: { optional: true, requires_capability: { path: 'account', present: true } }, phaseSteps: [failed],
    })).toBe(false);
    expect(isCapabilityGatedPhase({ optional: true })).toBe(false);
  });

  it('covers prerequisite_failed cascades but no other skip', () => {
    const cascaded = { passed: false, skipped: true, skip_reason: 'prerequisite_failed', validations: [] };
    const unsupported = { passed: false, skipped: true, skip_reason: 'some_new_reason', validations: [] };
    expect(isNonGatingOptionalPhaseStep(cascaded, { phase: optional, phaseSteps: [failed, cascaded] })).toBe(true);
    expect(isNonGatingOptionalPhaseStep(unsupported, { phase: optional, phaseSteps: [unsupported] })).toBe(false);
  });

  it('turns hard only after a 2xx protected-resource probe earlier in the phase', () => {
    const before = { ...failed };
    const after = { ...failed };
    const cascaded = { passed: false, skipped: true, skip_reason: 'prerequisite_failed', validations: [] };
    const phaseSteps = [before, prm(200), after, cascaded];
    expect(isNonGatingOptionalPhaseStep(before, { phase: optional, phaseSteps })).toBe(true);
    expect(isNonGatingOptionalPhaseStep(after, { phase: optional, phaseSteps })).toBe(false);
    expect(isNonGatingOptionalPhaseStep(cascaded, { phase: optional, phaseSteps })).toBe(false);
    const absent = { ...failed };
    expect(isNonGatingOptionalPhaseStep(absent, { phase: optional, phaseSteps: [prm(404), absent] })).toBe(true);
  });

  it('fails closed when the step is not in the phase', () => {
    expect(isNonGatingOptionalPhaseStep(failed, { phase: optional, phaseSteps: [] })).toBe(false);
  });
});
