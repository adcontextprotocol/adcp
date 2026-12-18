/**
 * Hosted grading leaves non-gating optional-phase failures out of the
 * storyboard and track verdicts (adcp#9608).
 *
 * storyboard-schema.yaml: failures inside an `optional: true` phase do not
 * fail the storyboard on their own. The SDK runner marks such a failure
 * `counts_toward_failure: false`, but its track projection drops the marker,
 * so hosted grading recovers it from the pinned storyboard. The runner makes
 * the rest of an optional phase mandatory once a `protected_resource_metadata`
 * probe in it returned 2xx (universal/security.yaml `oauth_discovery`).
 *
 * The pinned storyboards are the real checked-in dist/compliance/3.2.12 cache.
 */
import { describe, expect, it } from 'vitest';
import type { ComplianceResult } from '@adcp/sdk/testing';
import {
  complianceResultToDbInput,
  deriveStoryboardStatuses,
} from '../../src/addie/services/compliance-testing.js';
import {
  classifyComplianceStep,
  isNonGatingOptionalPhaseFailure,
} from '../../src/compliance/step-disposition.js';

const AGENT_URL = 'https://sell.example/mcp';
const INLINE = 'media_buy_seller/inline_creatives_without_sync';
const SECURITY = 'security_baseline';

type Validation = { check: string; passed: boolean };
type Step = {
  step: string;
  step_id: string;
  task: string;
  passed: boolean;
  duration_ms: number;
  validations: Validation[];
  error?: string;
  skipped?: boolean;
  skip_reason?: string;
  observation_data?: Record<string, unknown>;
  counts_toward_failure?: boolean;
};
type Scenario = { scenario: string; overall_passed: boolean; steps: Step[] };

function pass(stepId: string, task: string, checks: string[] = ['response_schema']): Step {
  return {
    step: stepId, step_id: stepId, task, passed: true, duration_ms: 1,
    validations: checks.map(check => ({ check, passed: true })),
  };
}

function fail(stepId: string, task: string, validations: Validation[], error?: string): Step {
  return { step: stepId, step_id: stepId, task, passed: false, duration_ms: 1, validations, ...(error && { error }) };
}

function notApplicable(stepId: string, task: string): Step {
  return {
    step: stepId, step_id: stepId, task, passed: true, skipped: true, skip_reason: 'not_applicable',
    duration_ms: 0, validations: [],
  };
}

/** One phase in projected SDK shape. overall_passed mirrors the SDK's phase.passed. */
function phase(storyboardId: string, phaseId: string, steps: Step[]): Scenario {
  return { scenario: `${storyboardId}/${phaseId}`, overall_passed: steps.every(s => s.passed || s.skipped), steps };
}

function run(track: string, scenarios: Scenario[], adcpVersion: string | null = '3.2.12'): ComplianceResult {
  return {
    agent_url: AGENT_URL,
    ...(adcpVersion && { adcp_version: adcpVersion }),
    completeness: 'complete',
    agent_profile: { tools: ['get_adcp_capabilities', 'get_products', 'create_media_buy', 'update_media_buy', 'get_media_buys'] },
    // The SDK's own aggregate: it already leaves the non-gating red out.
    overall_status: 'passing',
    tracks: [{ track, label: track, status: 'pass', duration_ms: 1, scenarios, skipped_scenarios: [], observations: [] }],
    tested_tracks: [],
    skipped_tracks: [],
    summary: { tracks_passed: 1, tracks_failed: 0, tracks_skipped: 0, tracks_partial: 0, headline: 'Passing' },
    observations: [],
    tested_at: '2026-12-18T00:00:00.000Z',
    total_duration_ms: 1,
  } as unknown as ComplianceResult;
}

/** The probe a canonical-only seller fails: no deprecated format_ids to capture. */
function legacyProbe(): Step {
  return fail('get_products_legacy_format', 'get_products', [
    { check: 'response_schema', passed: true },
    { check: 'field_present', passed: false },
    { check: 'field_present', passed: false },
    { check: 'field_value', passed: true },
  ], 'products[0].format_ids[0].id not found');
}

/** A canonical-only seller: every executed step passes except the optional legacy probe. */
function canonicalOnlyInline(overrides: { legacy?: Step; productScoped?: Step[] } = {}): Scenario[] {
  return [
    phase(INLINE, 'capability_discovery', [pass('get_capabilities', 'get_adcp_capabilities')]),
    phase(INLINE, 'canonical_format_discovery', [pass('get_products_canonical_format', 'get_products')]),
    phase(INLINE, 'canonical_unnamed_option_inline_path', [
      notApplicable('create_buy_with_unnamed_option_inline_creative', 'create_media_buy'),
    ]),
    phase(INLINE, 'canonical_product_scoped_inline_path', overrides.productScoped ?? [
      pass('create_buy_with_product_scoped_inline_creative', 'create_media_buy'),
      pass('update_buy_with_replacement_product_scoped_inline_creative', 'update_media_buy'),
      pass('get_product_scoped_media_buy_after_inline_replacement', 'get_media_buys'),
    ]),
    phase(INLINE, 'canonical_publisher_scoped_inline_path', [
      notApplicable('create_buy_with_publisher_scoped_inline_creative', 'create_media_buy'),
    ]),
    phase(INLINE, 'legacy_format_discovery', [overrides.legacy ?? legacyProbe()]),
    phase(INLINE, 'legacy_format_inline_path', [
      notApplicable('create_buy_with_legacy_inline_creative', 'create_media_buy'),
    ]),
    phase(INLINE, 'verify_format_coverage', [pass('assert_inline_creative_path', 'assert_contribution', ['any_of'])]),
  ];
}

describe('non-gating optional-phase failures (adcp#9608)', () => {
  it('grades a canonical-only inline_creatives_without_sync run passing and keeps the red probe visible', () => {
    const result = run('media_buy', canonicalOnlyInline());

    expect(deriveStoryboardStatuses(result)).toEqual([{
      storyboard_id: INLINE,
      status: 'passing',
      steps_passed: 6,
      steps_total: 6,
    }]);

    const input = complianceResultToDbInput(result, AGENT_URL, 'production', 'heartbeat');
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
    expect(input.storyboard_statuses).toEqual([expect.objectContaining({ storyboard_id: INLINE, status: 'passing' })]);
    // The failing probe's evidence is still stored for the owner.
    expect(input.step_diagnostics).toEqual([expect.objectContaining({
      storyboard_id: INLINE,
      phase_id: 'legacy_format_discovery',
      step_id: 'get_products_legacy_format',
      step_passed: false,
    })]);
  });

  it('counts a required-phase failure in the same storyboard', () => {
    const result = run('media_buy', canonicalOnlyInline({
      productScoped: [
        fail('create_buy_with_product_scoped_inline_creative', 'create_media_buy',
          [{ check: 'field_present', passed: false }], 'creative_assignments missing'),
        pass('update_buy_with_replacement_product_scoped_inline_creative', 'update_media_buy'),
        pass('get_product_scoped_media_buy_after_inline_replacement', 'get_media_buys'),
      ],
    }));

    expect(deriveStoryboardStatuses(result)).toEqual([expect.objectContaining({
      storyboard_id: INLINE,
      status: 'partial',
      steps_passed: 5,
      steps_total: 6,
      failure_count: 1,
      first_failed_step_id: 'create_buy_with_product_scoped_inline_creative',
    })]);
    const input = complianceResultToDbInput(result, AGENT_URL, 'production', 'heartbeat');
    expect(input.tracks_json[0].status).toBe('partial');
    expect(input.overall_status).toBe('partial');
  });

  it('counts an optional-phase failure that carries a failed assertion', () => {
    const result = run('media_buy', canonicalOnlyInline({
      legacy: fail('get_products_legacy_format', 'get_products', [
        { check: 'response_schema', passed: true },
        { check: 'assertion', passed: false },
      ]),
    }));

    expect(deriveStoryboardStatuses(result)).toEqual([expect.objectContaining({
      storyboard_id: INLINE,
      status: 'partial',
      steps_passed: 6,
      steps_total: 7,
      failure_count: 1,
    })]);
    expect(complianceResultToDbInput(result, AGENT_URL, 'production', 'heartbeat').tracks_json[0].status)
      .toBe('partial');
  });

  it('keeps counting when the pinned storyboard is unknown', () => {
    const result = run('media_buy', canonicalOnlyInline(), null);

    expect(deriveStoryboardStatuses(result)).toEqual([expect.objectContaining({
      storyboard_id: INLINE,
      status: 'partial',
      steps_passed: 6,
      steps_total: 7,
    })]);
  });

  describe('security_baseline oauth_discovery', () => {
    function securityRun(prmStatus: number, prmPassed: boolean): ComplianceResult {
      const prm: Step = {
        ...(prmPassed
          ? pass('probe_protected_resource', 'protected_resource_metadata', ['http_status', 'field_present'])
          : fail('probe_protected_resource', 'protected_resource_metadata', [{ check: 'http_status', passed: false }])),
        observation_data: { status: prmStatus },
      };
      return run('core', [
        phase(SECURITY, 'unauth_rejection', [pass('probe_unauth', 'get_products', ['http_status_in'])]),
        phase(SECURITY, 'api_key_path', [
          pass('probe_api_key', 'get_products', ['field_present']),
          pass('probe_invalid_api_key', 'get_products', ['http_status_in']),
        ]),
        phase(SECURITY, 'oauth_discovery', [
          prm,
          fail('probe_auth_server_metadata', 'oauth_auth_server_metadata',
            [{ check: 'field_present', passed: false }], 'issuer missing'),
        ]),
        phase(SECURITY, 'mechanism_required', [pass('assert_mechanism', 'assert_contribution', ['any_of'])]),
      ]);
    }

    it('counts failures after the protected-resource probe detected OAuth', () => {
      const result = securityRun(200, true);

      expect(deriveStoryboardStatuses(result)).toEqual([expect.objectContaining({
        storyboard_id: SECURITY,
        status: 'partial',
        steps_passed: 5,
        steps_total: 6,
        failure_count: 1,
        first_failed_step_id: 'probe_auth_server_metadata',
      })]);
      const input = complianceResultToDbInput(result, AGENT_URL, 'production', 'heartbeat');
      expect(input.tracks_json[0].status).toBe('partial');
      expect(input.overall_status).toBe('partial');
    });

    it('does not count them when the probe found no OAuth metadata', () => {
      const result = securityRun(404, false);

      expect(deriveStoryboardStatuses(result)).toEqual([{
        storyboard_id: SECURITY,
        status: 'passing',
        steps_passed: 4,
        steps_total: 4,
      }]);
      expect(complianceResultToDbInput(result, AGENT_URL, 'production', 'heartbeat').tracks_json[0])
        .toMatchObject({ status: 'pass', scenario_count: 4, passed_count: 3 });
    });
  });
});

describe('classifyComplianceStep counts_toward_failure', () => {
  it('honours the runner marker on an executed failure', () => {
    expect(classifyComplianceStep({ passed: false, counts_toward_failure: false })).toBe('non_gating');
    expect(classifyComplianceStep({ passed: false, counts_toward_failure: true })).toBe('failed');
    expect(classifyComplianceStep({ passed: false })).toBe('failed');
    expect(classifyComplianceStep({ passed: true, counts_toward_failure: false })).toBe('passed');
  });

  it('does not let the structural fallback override an explicit marker', () => {
    const marked = { ...legacyProbe(), counts_toward_failure: true };
    const result = run('media_buy', canonicalOnlyInline({ legacy: marked }));
    expect(deriveStoryboardStatuses(result)).toEqual([expect.objectContaining({ status: 'partial', failure_count: 1 })]);
  });
});

describe('isNonGatingOptionalPhaseFailure', () => {
  const failed = { passed: false, task: 'oauth_auth_server_metadata', validations: [{ check: 'field_present', passed: false }] };
  const prm = (status: number) => ({ passed: true, task: 'protected_resource_metadata', observation_data: { status } });

  it('applies only inside an optional phase', () => {
    expect(isNonGatingOptionalPhaseFailure(failed, { phaseOptional: true, phaseSteps: [failed] })).toBe(true);
    expect(isNonGatingOptionalPhaseFailure(failed, { phaseOptional: false, phaseSteps: [failed] })).toBe(false);
  });

  it('turns hard only after a 2xx protected-resource probe earlier in the phase', () => {
    const before = { ...failed };
    const after = { ...failed };
    const phaseSteps = [before, prm(200), after];
    expect(isNonGatingOptionalPhaseFailure(before, { phaseOptional: true, phaseSteps })).toBe(true);
    expect(isNonGatingOptionalPhaseFailure(after, { phaseOptional: true, phaseSteps })).toBe(false);
    const absent = { ...failed };
    expect(isNonGatingOptionalPhaseFailure(absent, { phaseOptional: true, phaseSteps: [prm(404), absent] })).toBe(true);
  });

  it('fails closed when the step is not in the phase', () => {
    expect(isNonGatingOptionalPhaseFailure(failed, { phaseOptional: true, phaseSteps: [] })).toBe(false);
  });
});
