import { describe, expect, it } from 'vitest';
import type { ComplianceResult } from '@adcp/sdk/testing';
import {
  complianceResultToDbInput,
  deriveStoryboardStatuses,
  extractFailingStepDiagnostics,
} from '../../server/src/addie/services/compliance-testing.js';

function baseResult(overrides: Partial<ComplianceResult>): ComplianceResult {
  return {
    agent_url: 'https://agent.example/mcp',
    adcp_version: '3.1.20',
    agent_profile: { tools: [] },
    overall_status: 'partial',
    tracks: [],
    tested_tracks: [],
    skipped_tracks: [],
    summary: {
      tracks_passed: 0,
      tracks_failed: 0,
      tracks_skipped: 0,
      tracks_partial: 1,
      tracks_silent: 0,
      headline: 'Partial',
    },
    observations: [],
    tested_at: '2026-06-10T00:00:00.000Z',
    ...overrides,
  } as ComplianceResult;
}

describe('compliance result adapter', () => {
  it('does not count controller-only not-applicable skips against storyboard pass totals', () => {
    const result = baseResult({
      tracks: [
        {
          track: 'error_handling',
          label: 'Error handling',
          status: 'partial',
          duration_ms: 123,
          scenarios: [
            {
              scenario: 'stale_response_advisory/stale_response_forcing',
              overall_passed: false,
              steps: [
                {
                  step: 'Force upstream dependency unavailable',
                  task: 'comply_test_controller',
                  skipped: true,
                  skip_reason: 'missing_test_controller',
                  passed: false,
                },
                {
                  step: 'STALE_RESPONSE in errors[] on populated success response',
                  task: 'get_products',
                  skipped: true,
                  skip_reason: 'prerequisite_failed',
                  passed: false,
                  error: 'Skipped: prior stateful step "force_upstream_unavailable" skipped (missing_test_controller); state never materialized.',
                },
              ],
            },
            {
              scenario: 'stale_response_advisory/non_emission_guard',
              overall_passed: true,
              steps: [
                {
                  step: 'STALE_RESPONSE absent on healthy upstream response',
                  step_id: 'no_stale_on_healthy_upstream',
                  task: 'get_products',
                  skipped: false,
                  passed: true,
                },
              ],
            },
          ],
        },
      ],
    });

    expect(deriveStoryboardStatuses(result)).toEqual([
      {
        storyboard_id: 'stale_response_advisory',
        status: 'passing',
        steps_passed: 1,
        steps_total: 1,
      },
    ]);

    const dbInput = complianceResultToDbInput(result, 'https://agent.example/mcp', 'production');
    expect(dbInput.tracks_json[0]).toMatchObject({
      track: 'error_handling',
      has_coverage_gap_skip: true,
    });
  });

  it('does not count runner applicability skips against storyboard pass totals', () => {
    const result = baseResult({
      tracks: [
        {
          track: 'core',
          label: 'Core',
          status: 'pass',
          duration_ms: 1,
          scenarios: [
            {
              scenario: 'webhook_emission/requirement_unmet',
              overall_passed: true,
              steps: [
                {
                  step: "Storyboard skipped: requires 'webhook_receiver'",
                  step_id: 'requirement_unmet:webhook_receiver',
                  task: '',
                  skipped: true,
                  skip_reason: 'requirement_unmet',
                  requirement: 'webhook_receiver',
                  passed: true,
                },
              ],
            },
            {
              scenario: 'idempotency/rate_limit_replay_invariant',
              overall_passed: true,
              steps: [
                {
                  step: 'Trip the limiter, replay the key after retry_after, assert the cached response is not RATE_LIMITED',
                  step_id: 'expect_rate_limit_not_replayed',
                  task: 'expect_rate_limit_not_replayed',
                  skipped: true,
                  skip_reason: 'missing_test_kit_contract',
                  passed: true,
                },
              ],
            },
            {
              scenario: 'media_buy_state_machine/capability_unsupported',
              overall_passed: true,
              steps: [
                {
                  step: 'Storyboard skipped: capability not supported by this agent',
                  step_id: 'capability_unsupported',
                  task: '',
                  skipped: true,
                  skip_reason: 'capability_unsupported',
                  passed: true,
                },
              ],
            },
          ],
        },
      ],
    });

    expect(deriveStoryboardStatuses(result)).toEqual([
      {
        storyboard_id: 'webhook_emission',
        status: 'untested',
        steps_passed: 0,
        steps_total: 0,
      },
      {
        storyboard_id: 'idempotency',
        status: 'untested',
        steps_passed: 0,
        steps_total: 0,
      },
      {
        storyboard_id: 'media_buy_state_machine',
        status: 'untested',
        steps_passed: 0,
        steps_total: 0,
      },
    ]);

    const dbInput = complianceResultToDbInput(result, 'https://agent.example/mcp', 'production');
    expect(dbInput.tracks_json[0]).toMatchObject({
      track: 'core',
      // Both are neutral. The pinned rate-limit phase grades not_applicable,
      // as its storyboard says for a runner without rate_limit_trip_runner.
      // This result records no runner capabilities, so the webhook_receiver
      // gap cannot be attributed to the runner and stays a coverage gap
      // (runner-owned attribution: server/tests/unit/compliance-runner-owned-gaps).
      status: 'skip',
      has_coverage_gap_skip: true,
    });
  });

  it('does not degrade capability-gated dependent phases from the SDK runner', () => {
    const result = baseResult({
      tracks: [
        {
          track: 'core',
          label: 'Core',
          status: 'pass',
          duration_ms: 1,
          scenarios: [
            {
              scenario: 'media_buy_state_machine/setup',
              overall_passed: true,
              steps: [
                {
                  step: 'Create media buy',
                  step_id: 'create_buy',
                  task: 'create_media_buy',
                  passed: true,
                  skipped: true,
                  skip_reason: 'not_applicable',
                  skip: {
                    reason: 'not_applicable',
                    detail: 'Capability predicate `creative.has_creative_library === true` not satisfied: agent declared false.',
                  },
                },
              ],
            },
            {
              scenario: 'media_buy_state_machine/state_transitions',
              overall_passed: true,
              steps: [
                {
                  step: 'Pause media buy',
                  step_id: 'pause_buy',
                  task: 'update_media_buy',
                  passed: true,
                  skipped: true,
                  skip_reason: 'capability_prerequisite_unavailable',
                  skip: {
                    reason: 'not_applicable',
                    detail: 'Skipped: prior stateful step "create_buy" skipped (not_applicable); state never materialized.',
                  },
                },
              ],
            },
          ],
        },
      ],
    });

    expect(deriveStoryboardStatuses(result)).toEqual([
      {
        storyboard_id: 'media_buy_state_machine',
        status: 'untested',
        steps_passed: 0,
        steps_total: 0,
      },
    ]);

    const dbInput = complianceResultToDbInput(result, 'https://agent.example/mcp', 'production');
    // Canonical not_applicable remains neutral. With no executed steps, it
    // cannot manufacture a passing grade or increment the passed-track count.
    expect(dbInput.overall_status).toBe('partial');
    expect(dbInput.tracks_passed).toBe(0);
    expect(dbInput.tracks_failed).toBe(0);
    expect(dbInput.tracks_partial).toBe(0);
    expect(dbInput.tracks_json[0]).toMatchObject({
      track: 'core',
      status: 'skip',
      has_coverage_gap_skip: false,
    });
  });

  it('keeps unmatched missing runner contracts actionable without pinned setup metadata', () => {
    const result = baseResult({
      tracks: [
        {
          track: 'core',
          label: 'Core',
          status: 'partial',
          duration_ms: 1,
          scenarios: [
            {
              scenario: 'signed_requests/stateful_nonce_replay',
              overall_passed: true,
              steps: [
                {
                  step: 'Reject replayed nonce',
                  step_id: 'reject_replayed_nonce',
                  task: 'request_signing_probe',
                  skipped: true,
                  skip_reason: 'missing_test_kit_contract',
                  passed: true,
                },
              ],
            },
          ],
        },
      ],
    });

    expect(deriveStoryboardStatuses(result)).toEqual([
      {
        storyboard_id: 'signed_requests',
        status: 'failing',
        steps_passed: 0,
        steps_total: 1,
        failure_count: 1,
        skipped_count: 0,
        first_failed_step_id: 'reject_replayed_nonce',
        first_failed_step_title: 'Reject replayed nonce',
        first_failed_step_task: 'request_signing_probe',
        first_failure_message: 'missing_test_kit_contract',
      },
    ]);

    const dbInput = complianceResultToDbInput(result, 'https://agent.example/mcp', 'production');
    expect(dbInput.tracks_json[0]).toMatchObject({
      track: 'core',
      status: 'fail',
      has_coverage_gap_skip: false,
    });
  });

  it('preserves billing-gate validation path, expected value, and actual value in diagnostics', () => {
    const result = baseResult({
      overall_status: 'failing',
      tracks: [
        {
          track: 'error_handling',
          label: 'Error handling',
          status: 'fail',
          duration_ms: 77,
          scenarios: [
            {
              scenario: 'billing_gate_dispatch/per_agent_gate_reject',
              overall_passed: false,
              steps: [
                {
                  step: 'Passthrough-only buyer agent submits billing: agent',
                  step_id: 'sync_accounts_passthrough_rejects_agent',
                  task: 'sync_accounts',
                  skipped: false,
                  passed: false,
                  error: 'Validation failed with bearer sk_live_abcdefghijklmnop',
                },
              ],
            },
          ],
        },
      ],
      failures: [
        {
          track: 'error_handling',
          storyboard_id: 'billing_gate_dispatch',
          step_id: 'sync_accounts_passthrough_rejects_agent',
          step_title: 'Passthrough-only buyer agent submits billing: agent',
          task: 'sync_accounts',
          error: 'Validation failed',
          expected: 'Reject with BILLING_NOT_PERMITTED_FOR_AGENT',
          fix_command: 'npx adcp storyboard run ...',
          validation: {
            check: 'field_value',
            description: 'Per-account error code is BILLING_NOT_PERMITTED_FOR_AGENT',
            json_pointer: '/accounts/0/errors/0/code',
            expected: 'BILLING_NOT_PERMITTED_FOR_AGENT',
            actual: 'BILLING_NOT_SUPPORTED',
          },
        },
      ],
    });

    const diagnostics = extractFailingStepDiagnostics(result);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      storyboard_id: 'billing_gate_dispatch',
      phase_id: 'per_agent_gate_reject',
      step_id: 'sync_accounts_passthrough_rejects_agent',
      task: 'sync_accounts',
      error_text: '[redacted]',
    });
    expect(diagnostics[0].failed_validations_jsonb).toEqual([
      {
        check: 'field_value',
        description: 'Per-account error code is BILLING_NOT_PERMITTED_FOR_AGENT',
        json_pointer: '/accounts/0/errors/0/code',
        expected: 'BILLING_NOT_PERMITTED_FOR_AGENT',
        actual: 'BILLING_NOT_SUPPORTED',
        passed: false,
      },
    ]);
  });
});
