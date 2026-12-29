import { runStoryboard, type ComplianceResult, type TrackResult } from '@adcp/sdk/testing';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  complianceResultToDbInput,
  deriveStoryboardStatuses,
} from '../../src/addie/services/compliance-testing.js';
import { getCachedComplianceStoryboardById } from '../../src/compliance/storyboard-cache.js';
import { hostedComplianceOptions, hostedComplianceTarget } from '../../src/services/hosted-compliance-version.js';

// The SDK's phase-to-scenario projection has no public export; load its ES
// module file next to the public testing entry, so it shares the SDK build this
// file already imports.
const { mapStoryboardResultsToTrackResult } = (await import(
  new URL('compliance/storyboard-tracks.mjs', import.meta.resolve('@adcp/sdk/testing')).href
)) as { mapStoryboardResultsToTrackResult: (track: string, results: unknown[], profile?: unknown) => TrackResult };

const id = 'media_buy_seller/product_coverage_filters';
const agentUrl = 'https://uncontacted.example/mcp';
// No list_products and no wholesale mode, so neither phase applies.
const profile = {
  name: 'Brief-only seller',
  tools: ['get_adcp_capabilities', 'get_products', 'comply_test_controller'],
  raw_capabilities: { supported_protocols: ['media_buy'], media_buy: { buying_modes: ['brief'] } },
};

describe('a storyboard whose every step is not applicable', () => {
  let result: ComplianceResult;

  beforeAll(async () => {
    const target = hostedComplianceTarget('3.2');
    const options = hostedComplianceOptions(target);
    const storyboard = structuredClone(getCachedComplianceStoryboardById(id, options)!);
    // Fixture seeding needs a live controller and does not affect phase gating.
    storyboard.prerequisites!.controller_seeding = false;
    const run = await runStoryboard(agentUrl, storyboard, {
      ...options,
      _profile: profile,
      agentTools: profile.tools,
      _client: {},
    } as Parameters<typeof runStoryboard>[2]);
    expect(run).toMatchObject({ overall_passed: false, passed_count: 0, failed_count: 0 });
    const track = mapStoryboardResultsToTrackResult('media_buy', [run], profile);
    result = {
      agent_url: agentUrl,
      adcp_version: target.version,
      agent_profile: profile,
      overall_status: 'partial',
      tracks: [track],
      tested_tracks: [],
      skipped_tracks: [],
      summary: { headline: '', tracks_passed: 0, tracks_failed: 0, tracks_partial: 0,
        tracks_skipped: 1, tracks_silent: 0 },
      observations: [],
      tested_at: '2026-12-28T00:00:00Z',
      total_duration_ms: 0,
    } as unknown as ComplianceResult;
  });

  it('is untested, not failing 0/1', () => {
    const expected = [{ storyboard_id: id, status: 'untested', steps_passed: 0, steps_total: 0 }];
    expect(deriveStoryboardStatuses(result)).toEqual(expected);
    expect(complianceResultToDbInput(result, agentUrl, 'production').storyboard_statuses).toEqual(expected);
  });

  it('stays failing when the agent advertises the tool that was skipped', () => {
    const advertised = structuredClone(result);
    advertised.agent_profile.tools.push('list_products');
    expect(deriveStoryboardStatuses(advertised)[0].status).toBe('failing');
  });
});
