import { describe, expect, it } from 'vitest';
import { runStoryboard, type ComplianceResult, type TrackResult } from '@adcp/sdk/testing';
import { getCachedComplianceStoryboardById } from '../../src/compliance/storyboard-cache.js';
import { classifyComplianceStep } from '../../src/compliance/step-disposition.js';
import {
  complianceResultToDbInput,
  deriveStoryboardStatuses,
} from '../../src/addie/services/compliance-testing.js';
import { hostedComplianceOptions, hostedComplianceTarget } from '../../src/services/hosted-compliance-version.js';

// Exercise the installed SDK's projection as well as its public runner. The
// mapper has no public export; load its ES module file next to the public
// testing entry, so it shares the SDK build this file already imports.
const { mapStoryboardResultsToTrackResult } = (await import(
  new URL('compliance/storyboard-tracks.mjs', import.meta.resolve('@adcp/sdk/testing')).href
)) as { mapStoryboardResultsToTrackResult: (track: string, results: unknown[], profile?: unknown) => TrackResult };

const BUNDLE_VERSION = '3.1.34';
// The latest 3.0 bundle: 3.0-only agents are graded on it and cannot move to 3.1.35+.
const LEGACY_LINE_VERSION = '3.0.28';
const AGENT_URL = 'https://production-seller.example/mcp';
const DELIVERY_REPORTING = 'media_buy_seller/delivery_reporting';
const CREATIVE_RECEPTION = 'media_buy_seller/creative_reception';
const SALES_GUARANTEED = 'sales_guaranteed';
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
  adcp_supported_versions: ['3.0', '3.1'],
  raw_capabilities: { supported_protocols: ['media_buy'] },
};

type Scenario = ComplianceResult['tracks'][number]['scenarios'][number];

async function replay(id: string, version = BUNDLE_VERSION): Promise<ComplianceResult> {
  const options = hostedComplianceOptions(hostedComplianceTarget(version));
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
    adcp_version: version,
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
    [DELIVERY_REPORTING, BUNDLE_VERSION, `${DELIVERY_REPORTING}/viewability_delivery`],
    // A skip_if phase the runner skipped whole, so it passed with no steps.
    [CREATIVE_RECEPTION, BUNDLE_VERSION, `${CREATIVE_RECEPTION}/confirm_no_native_formats`],
    // A specialism storyboard on the 3.0 line, with a capability-gated phase.
    [SALES_GUARANTEED, LEGACY_LINE_VERSION, `${SALES_GUARANTEED}/creative_sync`],
  ])('grades %s (%s) untested rather than failing', async (id, version, neutralPhase) => {
    const result = await replay(id, version);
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
    expect(deriveStoryboardStatuses(result)[0].status).toBe('failing');
  });

  it('treats a controller step skipped as missing_tool as a setup gap, not a failure', () => {
    // dependency_impairment (3.1.x) calls the controller without requires_tool,
    // so the runner reports the missing controller as missing_tool.
    const step = { passed: true, skipped: true, skip_reason: 'missing_tool', task: 'comply_test_controller' };
    expect(classifyComplianceStep(step, 'media_buy_seller/dependency_impairment/setup')).toBe('setup_gap');
    expect(classifyComplianceStep({ ...step, task: 'create_media_buy' },
      'media_buy_seller/dependency_impairment/setup')).toBe('failed');
  });

  it('keeps a controller step skipped as missing_tool failing when the agent advertises the controller', () => {
    // provenance_* steps call the controller with requires_tool: sync_creatives;
    // there the missing tool is sync_creatives, not the controller.
    const step = { passed: true, skipped: true, skip_reason: 'missing_tool', task: 'comply_test_controller' };
    const run = { agent_profile: { supported_protocols: ['media_buy'], tools: ['comply_test_controller'] } };
    expect(classifyComplianceStep(step, 'provenance_enforcement/setup', run)).toBe('failed');
  });
});

type TrackStep = NonNullable<Scenario['steps']>[number];
const TRACK_ID = 'media_buy';
const STEP_LESS_PHASE = 'skipped_branch/confirm_empty';
const EXECUTED_PASS: TrackStep = { step: 'Read products', task: 'get_products', passed: true, duration_ms: 1 };
const EXECUTED_FAILURE: TrackStep = { step: 'Read products', task: 'get_products', passed: false, duration_ms: 1,
  error: 'Expected products array' };
const CONTROLLER_GAP: TrackStep = { step: 'Seed product', task: 'comply_test_controller', passed: true,
  skipped: true, skip_reason: 'missing_test_controller', duration_ms: 0 };
const CASCADE: TrackStep = { step: 'Read the buy', task: 'get_media_buys', passed: false, skipped: true,
  skip_reason: 'prerequisite_failed', duration_ms: 0 };

/** A one-track run (no exact bundle, so no pinned rules) with one step phase and one skipped-whole phase. */
function trackStatusWith(steps: TrackStep[]): string | undefined {
  const scenario = (name: string, phaseSteps: TrackStep[], passed: boolean) => ({
    agent_url: AGENT_URL, scenario: name, overall_passed: passed, steps: phaseSteps,
    summary: 'fixture', total_duration_ms: 0, tested_at: '2026-12-23T00:00:00Z',
  });
  const result = {
    agent_url: AGENT_URL,
    agent_profile: { tools: [] },
    overall_status: 'partial',
    // A status the normalizer must recompute, so the assertion reads its own grading.
    tracks: [{ track: TRACK_ID, label: 'Media Buy', status: 'fail', duration_ms: 0, skipped_scenarios: [],
      observations: [], scenarios: [
        scenario('mixed_storyboard/exercise', steps, steps.every(step => step.passed)),
        scenario(STEP_LESS_PHASE, [], true),
      ] }],
    tested_tracks: [], skipped_tracks: [],
    summary: { headline: 'fixture', tracks_passed: 0, tracks_failed: 0, tracks_partial: 0, tracks_skipped: 0,
      tracks_silent: 0 },
    observations: [],
    tested_at: '2026-12-23T00:00:00Z',
    total_duration_ms: 0,
  } as unknown as ComplianceResult;
  return complianceResultToDbInput(result, AGENT_URL, 'production').tracks_json?.[0]?.status;
}

describe('track status beside a phase the runner skipped whole (adcp#9499)', () => {
  it.each([
    ['an executed pass', 'pass', [EXECUTED_PASS]],
    ['only setup gaps', 'skip', [CONTROLLER_GAP]],
    ['an executed failure', 'partial', [EXECUTED_FAILURE]],
    ['only a prerequisite cascade', 'partial', [CONTROLLER_GAP, CASCADE]],
  ])('grades a track with %s as %s', (_label, expected, steps) => {
    expect(trackStatusWith(steps)).toBe(expected);
  });
});
