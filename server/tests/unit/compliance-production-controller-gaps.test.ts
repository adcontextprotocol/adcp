import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { runStoryboard, type ComplianceResult } from '@adcp/sdk/testing';
import { getCachedComplianceStoryboardById } from '../../src/compliance/storyboard-cache.js';
import { classifyComplianceStep } from '../../src/compliance/step-disposition.js';
import {
  complianceResultToDbInput,
  deriveStoryboardStatuses,
} from '../../src/addie/services/compliance-testing.js';
import { hostedComplianceOptions, hostedComplianceTarget } from '../../src/services/hosted-compliance-version.js';

// Exercise the installed SDK's projection as well as its public runner. The
// mapper has no public export; resolve its file from the public testing entry.
const require = createRequire(import.meta.url);
const { mapStoryboardResultsToTrackResult } = require(join(
  dirname(require.resolve('@adcp/sdk/testing')), 'compliance/storyboard-tracks.js',
));

const BUNDLE_VERSION = '3.1.34';
const AGENT_URL = 'https://production-seller.example/mcp';
const DELIVERY_REPORTING = 'media_buy_seller/delivery_reporting';
const CREATIVE_RECEPTION = 'media_buy_seller/creative_reception';
const CONTROLLER_PREREQUISITE_UNMET = 'controller_prerequisite_unmet';

// A production seller: every buyer-facing task, never comply_test_controller.
const PRODUCTION_PROFILE = {
  name: 'Production seller without controller',
  tools: [
    'get_adcp_capabilities', 'sync_accounts', 'get_products', 'create_media_buy', 'update_media_buy',
    'get_media_buys', 'get_media_buy_delivery', 'list_creative_formats', 'sync_creatives',
    'list_creatives', 'preview_creative',
  ],
  supported_protocols: ['media_buy'],
  specialisms: ['sales-non-guaranteed'],
  adcp_major_versions: [3],
  adcp_supported_versions: ['3.1'],
  raw_capabilities: { supported_protocols: ['media_buy'] },
};

type Scenario = ComplianceResult['tracks'][number]['scenarios'][number];

async function replay(id: string): Promise<ComplianceResult> {
  const options = hostedComplianceOptions(hostedComplianceTarget(BUNDLE_VERSION));
  const storyboard = getCachedComplianceStoryboardById(id, options)!;
  expect(storyboard.prerequisites?.controller_seeding).toBe(true);
  const calls: string[] = [];
  const client = new Proxy({ resetContext() {} }, {
    get(target, key) {
      if (key === 'resetContext') return target.resetContext;
      return () => {
        calls.push(String(key));
        throw new Error('An unseeded fixture must never be dispatched');
      };
    },
  });
  const run = await runStoryboard(AGENT_URL, storyboard, {
    ...options,
    _profile: PRODUCTION_PROFILE,
    agentTools: PRODUCTION_PROFILE.tools,
    _client: client,
  } as Parameters<typeof runStoryboard>[2]);
  expect(calls).toEqual([]);
  expect(run).toMatchObject({ overall_passed: false, passed_count: 0, failed_count: 0 });
  const track = mapStoryboardResultsToTrackResult('media_buy', [run], PRODUCTION_PROFILE);
  expect(track.scenarios.find((scenario: Scenario) => scenario.scenario === `${id}/storyboard`))
    .toMatchObject({ overall_passed: false, steps: [], verdict_reason: CONTROLLER_PREREQUISITE_UNMET });
  return {
    agent_url: AGENT_URL,
    adcp_version: BUNDLE_VERSION,
    completeness: 'complete',
    agent_profile: PRODUCTION_PROFILE,
    overall_status: 'partial',
    tracks: [track],
    tested_tracks: [],
    skipped_tracks: [],
    summary: { headline: 'No fixture evidence', tracks_passed: 0, tracks_failed: 0,
      tracks_partial: 0, tracks_skipped: 1, tracks_silent: 0 },
    observations: [],
    tested_at: '2026-12-23T00:00:00Z',
    total_duration_ms: 0,
  } as unknown as ComplianceResult;
}

function phase(result: ComplianceResult, scenario: string): Scenario {
  return result.tracks[0].scenarios.find(candidate => candidate.scenario === scenario)!;
}

describe('controller-dependent storyboards on a production endpoint (adcp#9499)', () => {
  it.each([
    // A capability-gated phase the runner graded not_applicable beside the controller cascade.
    [DELIVERY_REPORTING, `${DELIVERY_REPORTING}/viewability_delivery`],
    // A skip_if phase the runner skipped whole, so it passed with no steps.
    [CREATIVE_RECEPTION, `${CREATIVE_RECEPTION}/confirm_no_native_formats`],
  ])('grades %s untested rather than failing', async (id, neutralPhase) => {
    const result = await replay(id);
    const neutral = phase(result, neutralPhase);
    expect(neutral.overall_passed).toBe(true);
    expect(neutral.steps?.every(step => step.skipped && step.skip_reason !== 'missing_test_controller')).toBe(true);

    const expected = [{ storyboard_id: id, status: 'untested', steps_passed: 0, steps_total: 0 }];
    expect(deriveStoryboardStatuses(result)).toEqual(expected);
    const stored = complianceResultToDbInput(result, AGENT_URL, 'production');
    expect(stored.storyboard_statuses).toEqual(expected);
    expect(stored.overall_status).toBe('partial');
    expect(stored.tracks_failed).toBe(0);
    expect(stored.tracks_json).toEqual([expect.objectContaining({ status: 'skip', has_coverage_gap_skip: true })]);
  });

  it('keeps the verdict failing when the endpoint exposes the controller and a seed fails', async () => {
    const result = await replay(DELIVERY_REPORTING);
    const seed = phase(result, `${DELIVERY_REPORTING}/__controller_seeding__`).steps![0];
    seed.skipped = false;
    delete seed.skip_reason;
    seed.passed = false;
    expect(deriveStoryboardStatuses(result)[0]).toMatchObject({
      status: 'failing', verdict_explanation: { reason: CONTROLLER_PREREQUISITE_UNMET },
    });
    expect(complianceResultToDbInput(result, AGENT_URL, 'production').tracks_failed).toBe(1);
  });

  it('keeps the verdict failing when the runner records another reason', async () => {
    const result = await replay(DELIVERY_REPORTING);
    Object.assign(phase(result, `${DELIVERY_REPORTING}/storyboard`), { verdict_reason: 'step_failed' });
    expect(deriveStoryboardStatuses(result)[0].status).toBe('failing');
  });

  it('keeps the verdict failing beside a skip_if phase that did not pass', async () => {
    const result = await replay(CREATIVE_RECEPTION);
    phase(result, `${CREATIVE_RECEPTION}/confirm_no_native_formats`).overall_passed = false;
    expect(['partial', 'failing']).toContain(deriveStoryboardStatuses(result)[0].status);
  });

  it('treats a controller step skipped as missing_tool as a setup gap, not a failure', () => {
    // dependency_impairment (3.1.x) calls the controller without requires_tool,
    // so the runner reports the missing controller as missing_tool.
    const step = { passed: true, skipped: true, skip_reason: 'missing_tool', task: 'comply_test_controller' };
    expect(classifyComplianceStep(step, 'media_buy_seller/dependency_impairment/setup')).toBe('setup_gap');
    expect(classifyComplianceStep({ ...step, task: 'create_media_buy' },
      'media_buy_seller/dependency_impairment/setup')).toBe('failed');
  });
});
