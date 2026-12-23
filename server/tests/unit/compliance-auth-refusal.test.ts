import { describe, expect, it } from 'vitest';
import {
  BADGE_WITHHELD_NEEDS_CREDENTIALS_MESSAGE,
  badgeWithheldReasonForRun,
  hasCredentialSkippedStep,
  isAuthenticationRejection,
  isAuthRefusedAnonymousRun,
  isNeedsCredentialsSkip,
  NEEDS_CREDENTIALS_HEADLINE,
  NEEDS_CREDENTIALS_NOTICE_CODE,
  notGradedReasonForRun,
} from '../../src/compliance/auth-refusal.js';
import { complianceResultToDbInput, type ComplianceResult } from '../../src/addie/services/compliance-testing.js';
import { isAuthoritativeComplianceRun } from '../../src/compliance/run-publication.js';
import { classifyComplianceStep } from '../../src/compliance/step-disposition.js';

// The exact step error a seller's sandbox agent returned to the anonymous
// heartbeat for every protected call.
const SIGNED_OUT = 'MCP error -32603: Error: Streamable HTTP error: Error POSTing to endpoint: {"error":"signed_out"}';
const GENERIC_500 = 'MCP error -32603: Error: Streamable HTTP error: Error POSTing to endpoint (HTTP 500): Internal Server Error';

describe('isAuthenticationRejection', () => {
  it.each([
    ['the signed_out transport body', { error: SIGNED_OUT }],
    ['an HTTP 401 in the transport error', { error: 'Streamable HTTP error: Error POSTing to endpoint (HTTP 401): Unauthorized' }],
    ['an HTTP 403 in the transport error', { error: 'Error POSTing to endpoint (HTTP 403): {"detail":"no session"}' }],
    ['a 401 on the response record', { error: 'Request failed', response_record: { transport: 'mcp', payload: null, status: 401 } }],
    ['a 403 recorded on the step', { error: 'Request failed', http_status: 403 }],
    ['an unauthorized body', { error: 'Error POSTing to endpoint: {"error":"Unauthorized"}' }],
    ['an unauthenticated body', { error: 'Error POSTing to endpoint: {"code":"UNAUTHENTICATED"}' }],
    ['authentication required', { error: 'Error POSTing to endpoint: Authentication required' }],
    ['invalid_token', { error: 'Error POSTing to endpoint: {"error":"invalid_token"}' }],
    ['a missing token', { error: 'Error POSTing to endpoint: {"error":"missing bearer token"}' }],
    ['AdCP AUTH_REQUIRED', { error: 'Task failed', adcp_error: { code: 'AUTH_REQUIRED', message: 'Sign in' } }],
    ['AdCP AUTH_MISSING', { adcp_error: { code: 'AUTH_MISSING', message: 'No credentials' } }],
    ['AdCP AUTH_INVALID', { adcp_error: { code: 'AUTH_INVALID', message: 'Rejected' } }],
  ])('treats %s as an authentication rejection', (_label, evidence) => {
    expect(isAuthenticationRejection(evidence)).toBe(true);
  });

  it.each([
    ['a generic 500', { error: GENERIC_500 }],
    ['a 500 whose body mentions unauthorized', { error: 'Error POSTing to endpoint (HTTP 500): {"error":"unauthorized upstream"}' }],
    ['a recorded 502 with an auth-looking body', { error: 'unauthorized', response_record: { status: 502 } }],
    ['a 429', { error: 'Error POSTing to endpoint (HTTP 429): Too Many Requests' }],
    ['a business-rule AdCP error', { error: 'Task failed', adcp_error: { code: 'BUDGET_TOO_LOW', message: 'Budget below minimum' } }],
    ['a business-rule AdCP error whose message says unauthorized', { adcp_error: { code: 'POLICY_VIOLATION', message: 'Unauthorized category' } }],
    ['PERMISSION_DENIED for an authenticated caller', { adcp_error: { code: 'PERMISSION_DENIED', message: 'Not allowed' } }],
    ['a downstream AUTHORIZATION_REQUIRED', { adcp_error: { code: 'AUTHORIZATION_REQUIRED', message: 'Connect the post' } }],
    ['a validation failure', { error: 'Response failed schema validation: products[0].pricing_options is required' }],
    ['a network failure', { error: 'fetch failed' }],
    ['token wording that is not a refusal', { error: 'Context token budget exceeded' }],
    ['no error at all', {}],
  ])('does not treat %s as an authentication rejection', (_label, evidence) => {
    expect(isAuthenticationRejection(evidence)).toBe(false);
  });
});

type Step = Record<string, unknown>;

const agentUrl = 'https://seller.example.test/mcp';

/** A full-suite result shaped like the anonymous heartbeat of a seller's sandbox agent. */
function sandboxRun(protectedSteps: { media: Step[]; seeding?: Step[] }): ComplianceResult {
  const discovery = (storyboard: string): ComplianceResult['tracks'][number]['scenarios'][number] => ({
    scenario: `${storyboard}/discover`,
    overall_passed: true,
    steps: [{ step: 'Discover capabilities', step_id: 'discover', task: 'get_adcp_capabilities', passed: true, duration_ms: 5 }],
  } as never);
  const seeding = protectedSteps.seeding ?? [];
  return {
    agent_url: agentUrl,
    completeness: 'complete',
    adcp_version: '3.1.20',
    overall_status: 'failing',
    agent_profile: { name: 'Sandbox', tools: ['get_adcp_capabilities', 'get_products', 'sync_accounts', 'update_media_buy', 'comply_test_controller'] },
    tracks: [
      {
        track: 'core', status: 'pass', duration_ms: 15,
        scenarios: [discovery('capability_discovery'), discovery('version_negotiation'), discovery('v3_envelope_integrity')],
      },
      {
        track: 'media_buy', status: 'fail', duration_ms: 30,
        scenarios: [
          ...(seeding.length ? [{
            scenario: 'media_buy_seller/__controller_seeding__', overall_passed: false, steps: seeding,
          }] : []),
          { scenario: 'media_buy_seller/buy', overall_passed: false, steps: protectedSteps.media },
          {
            scenario: 'media_buy_seller/cascade', overall_passed: true,
            steps: [{ step: 'Check delivery', step_id: 'delivery', task: 'get_media_buy_delivery', passed: true, skipped: true,
              skip_reason: 'controller_seeding_failed', duration_ms: 0 }],
          },
        ],
      },
    ],
    summary: { headline: '2 partial, 3 failing', tracks_passed: 1, tracks_failed: 1, tracks_partial: 0, tracks_skipped: 0 },
    observations: [],
    total_duration_ms: 45,
  } as unknown as ComplianceResult;
}

const refused = (task: string, step_id: string, error = SIGNED_OUT): Step => ({
  step: task, step_id, task, passed: false, duration_ms: 3, error,
});

function refusedSandboxRun(): ComplianceResult {
  return sandboxRun({
    seeding: [
      refused('comply_test_controller', 'seed_product'),
      refused('comply_test_controller', 'seed_media_buy'),
    ],
    media: [
      refused('get_products', 'get_products'),
      refused('sync_accounts', 'sync_accounts'),
      refused('update_media_buy', 'update_media_buy'),
    ],
  });
}

describe('isAuthRefusedAnonymousRun', () => {
  it('recognises the anonymous refused run', () => {
    expect(isAuthRefusedAnonymousRun(refusedSandboxRun(), { credentialed: false })).toBe(true);
  });

  it('never applies to a run that sent a credential', () => {
    expect(isAuthRefusedAnonymousRun(refusedSandboxRun(), { credentialed: true })).toBe(false);
  });

  it('is gradable once any protected call returns real data, even when others were refused', () => {
    const run = sandboxRun({
      media: [
        { step: 'get_products', task: 'get_products', passed: true, duration_ms: 4 },
        refused('sync_accounts', 'sync_accounts'),
      ],
    });
    expect(isAuthRefusedAnonymousRun(run, { credentialed: false })).toBe(false);
  });

  it('does not count a step that passed by asserting an expected error, or a skipped step', () => {
    const run = sandboxRun({
      media: [
        { step: 'Reject bad input', task: 'get_products', passed: true, duration_ms: 1,
          adcp_error: { code: 'INVALID_REQUEST', message: 'bad' } },
        { step: 'Expected 4xx', task: 'create_media_buy', passed: true, duration_ms: 1,
          response_record: { transport: 'mcp', payload: null, status: 400 } },
        { step: 'Skipped', task: 'sync_creatives', passed: true, skipped: true, skip_reason: 'missing_test_controller', duration_ms: 0 },
        refused('get_products', 'get_products'),
      ],
    });
    expect(isAuthRefusedAnonymousRun(run, { credentialed: false })).toBe(true);
  });

  it('needs at least one refusal: a run with only discovery and generic failures is not it', () => {
    const run = sandboxRun({ media: [refused('get_products', 'get_products', GENERIC_500)] });
    expect(isAuthRefusedAnonymousRun(run, { credentialed: false })).toBe(false);
  });

  it('ignores a refused discovery call', () => {
    const run = sandboxRun({ media: [] });
    run.tracks[0].scenarios[0].steps = [refused('get_adcp_capabilities', 'discover')] as never;
    expect(isAuthRefusedAnonymousRun(run, { credentialed: false })).toBe(false);
  });

  it('leaves timed-out runs and SDK auth_required runs to their existing handling', () => {
    expect(isAuthRefusedAnonymousRun({ ...refusedSandboxRun(), completeness: 'timed_out' }, { credentialed: false })).toBe(false);
    expect(isAuthRefusedAnonymousRun({ ...refusedSandboxRun(), overall_status: 'auth_required' }, { credentialed: false })).toBe(false);
  });
});

describe('complianceResultToDbInput for an anonymous run the agent refused', () => {
  it('records the run as not graded: needs credentials, with its evidence', () => {
    const input = complianceResultToDbInput(refusedSandboxRun(), agentUrl, 'production', 'heartbeat', undefined,
      { credentialed: false });
    expect(input).toMatchObject({
      not_graded_reason: 'needs_credentials',
      headline: NEEDS_CREDENTIALS_HEADLINE,
      completeness: 'complete',
      is_authoritative: false,
    });
    // Not authoritative: it publishes no failing grade, earns or keeps no
    // badge, and the heartbeat backs off instead of grading.
    expect(isAuthoritativeComplianceRun(input)).toBe(false);
    expect(input.notices_json).toContainEqual({
      severity: 'warning', code: NEEDS_CREDENTIALS_NOTICE_CODE, message: NEEDS_CREDENTIALS_HEADLINE,
    });
    // Per-step evidence stays stored for the owner.
    expect(input.step_diagnostics?.map(d => d.task)).toEqual(expect.arrayContaining(['get_products', 'comply_test_controller']));
    expect(input.step_diagnostics?.find(d => d.task === 'get_products')?.error_text).toContain('signed_out');
    expect(input.tracks_json.map(t => t.track)).toEqual(['core', 'media_buy']);
  });

  it('keeps the same run failing when it was made with a credential', () => {
    const input = complianceResultToDbInput(refusedSandboxRun(), agentUrl, 'production', 'heartbeat', undefined,
      { credentialed: true });
    expect(input).toMatchObject({ overall_status: 'failing', headline: '2 partial, 3 failing', is_authoritative: true });
    expect(input.not_graded_reason).toBeUndefined();
    expect(input.notices_json ?? []).not.toContainEqual(expect.objectContaining({ code: NEEDS_CREDENTIALS_NOTICE_CODE }));
  });

  it('keeps grading when the caller does not say how the run authenticated', () => {
    const input = complianceResultToDbInput(refusedSandboxRun(), agentUrl, 'production', 'heartbeat');
    expect(input).toMatchObject({ overall_status: 'failing', is_authoritative: true });
    expect(input.not_graded_reason).toBeUndefined();
  });

  it('keeps an anonymous run failing when protected calls return real data but fail on business logic', () => {
    const run = sandboxRun({
      media: [
        { step: 'get_products', task: 'get_products', passed: true, duration_ms: 4 },
        { step: 'create_media_buy', task: 'create_media_buy', passed: false, duration_ms: 4,
          error: 'Task failed', adcp_error: { code: 'BUDGET_TOO_LOW', message: 'Budget below minimum' } },
        refused('update_media_buy', 'update_media_buy'),
      ],
    });
    const input = complianceResultToDbInput(run, agentUrl, 'production', 'heartbeat', undefined, { credentialed: false });
    const credentialed = complianceResultToDbInput(run, agentUrl, 'production', 'heartbeat', undefined, { credentialed: true });
    // Graded exactly as a credentialed run would be: a non-passing verdict
    // that publishes, not a not-graded card.
    expect(input).toMatchObject({ is_authoritative: true, headline: '2 partial, 3 failing' });
    expect(input.overall_status).not.toBe('passing');
    expect(input.overall_status).toBe(credentialed.overall_status);
    expect(input.not_graded_reason).toBeUndefined();
  });

  it('keeps an anonymous run failing on generic 500s', () => {
    const run = sandboxRun({
      seeding: [refused('comply_test_controller', 'seed_product', GENERIC_500)],
      media: [refused('get_products', 'get_products', GENERIC_500), refused('sync_accounts', 'sync_accounts', GENERIC_500)],
    });
    const input = complianceResultToDbInput(run, agentUrl, 'production', 'heartbeat', undefined, { credentialed: false });
    expect(input).toMatchObject({ overall_status: 'failing', is_authoritative: true });
    expect(input.not_graded_reason).toBeUndefined();
  });

  it('is read back from the recorded run only when the run was not authoritative', () => {
    const input = complianceResultToDbInput(refusedSandboxRun(), agentUrl, 'production', 'heartbeat', undefined,
      { credentialed: false });
    expect(notGradedReasonForRun(input)).toBe('needs_credentials');
    expect(notGradedReasonForRun({ ...input, is_authoritative: true })).toBeUndefined();
    expect(notGradedReasonForRun({ is_authoritative: false, notices_json: [] })).toBeUndefined();
    expect(notGradedReasonForRun({ is_authoritative: false, notices_json: null })).toBeUndefined();
  });

  it('does not reclassify a targeted storyboard rerun', () => {
    const input = complianceResultToDbInput(refusedSandboxRun(), agentUrl, 'production', 'owner_test', ['media_buy_seller'],
      { credentialed: false });
    expect(input.not_graded_reason).toBeUndefined();
    expect(input.headline).toBe('2 partial, 3 failing');
  });
});

// Shapes emitted by @adcp/sdk once adcp-client#4067/#4068 land: the runner
// re-grades an anonymous auth refusal as a needs_credentials skip itself.
const SDK_SKIP_DETAIL =
  'Not graded: the agent refused this call because the run carried no credentials ' +
  '(an HTTP 401/403 or an AUTH_REQUIRED, AUTH_MISSING or AUTH_INVALID error). Re-run with credentials ' +
  'for the agent, or allow anonymous calls on sandbox accounts.';
const SDK_NOTICE = {
  severity: 'info',
  code: 'needs_credentials',
  message: 'Some calls were not graded: the agent refused them because the run carried no credentials. ' +
    'Re-run with credentials for the agent, or allow anonymous calls on sandbox accounts.',
  storyboard_ids: ['media_buy_seller'],
};

/** A refused call as the SDK's track projection (TestStepResult) carries it. */
const sdkTrackSkip = (task: string, step_id: string, http_status = 401): Step => ({
  step: task, step_id, task, passed: true, skipped: true, duration_ms: 3,
  error: `Streamable HTTP error: Error POSTing to endpoint (HTTP ${http_status}): Unauthorized`,
  http_status,
  skip_reason: 'needs_credentials',
  requirement: 'credentials',
  validations: [],
  warnings: [SDK_SKIP_DETAIL],
});

/** The same refusal as a storyboard step result (StoryboardStepResult), with the canonical skip object. */
const sdkStoryboardSkip = (task: string, step_id: string): Step => ({
  step: task, step_id, task, passed: true, skipped: true, duration_ms: 3,
  http_status: 403,
  response_record: { transport: 'mcp', payload: null, status: 403, duration_ms: 3 },
  skip_reason: 'needs_credentials',
  skip: { reason: 'requirement_unmet', requirement: 'credentials', detail: SDK_SKIP_DETAIL },
  validations: [],
});

/** A canonical-only skip: requirement_unmet whose requirement is credentials. */
const canonicalCredentialsSkip = (task: string, step_id: string): Step => ({
  step: task, step_id, task, passed: true, skipped: true, duration_ms: 0,
  skip_reason: 'requirement_unmet', requirement: 'credentials', warnings: [SDK_SKIP_DETAIL],
});

const SDK_NOT_GRADED_HEADLINE =
  'Not graded: the agent refused 5 call(s) made without credentials. ' +
  'Re-run with credentials for the agent, or allow anonymous calls on sandbox accounts.';

/** A full anonymous run the SDK itself marked not graded. */
function sdkNotGradedRun(): ComplianceResult {
  const run = sandboxRun({
    seeding: [
      sdkTrackSkip('comply_test_controller', 'seed_product'),
      sdkTrackSkip('comply_test_controller', 'seed_media_buy'),
    ],
    media: [
      sdkTrackSkip('get_products', 'get_products'),
      sdkTrackSkip('sync_accounts', 'sync_accounts', 403),
      sdkTrackSkip('update_media_buy', 'update_media_buy'),
    ],
  });
  return {
    ...run,
    overall_status: 'auth_required',
    not_graded_reason: 'needs_credentials',
    notices: [SDK_NOTICE],
    summary: { ...run.summary, headline: SDK_NOT_GRADED_HEADLINE },
  } as unknown as ComplianceResult;
}

/** An anonymous run where the agent served some protected calls and refused others. */
function sdkMixedRun(): ComplianceResult {
  const run = sandboxRun({
    media: [
      { step: 'get_products', step_id: 'get_products', task: 'get_products', passed: true, duration_ms: 4 },
      sdkTrackSkip('sync_accounts', 'sync_accounts'),
      sdkTrackSkip('update_media_buy', 'update_media_buy', 403),
    ],
  });
  return {
    ...run,
    overall_status: 'partial',
    notices: [SDK_NOTICE],
    summary: { ...run.summary, headline: '1 passing, 1 partial; 2 step(s) not graded (needs credentials)' },
  } as unknown as ComplianceResult;
}

describe('the SDK needs_credentials skip', () => {
  it.each([
    ['the track projection (skip_reason + requirement)', sdkTrackSkip('get_products', 'get_products')],
    ['a storyboard step result (canonical skip object)', sdkStoryboardSkip('get_products', 'get_products')],
    ['a canonical requirement_unmet / credentials skip', canonicalCredentialsSkip('get_products', 'get_products')],
  ])('recognises %s', (_label, step) => {
    expect(isNeedsCredentialsSkip(step)).toBe(true);
  });

  it('does not treat other requirement_unmet skips or executed steps as a credentials skip', () => {
    expect(isNeedsCredentialsSkip({ skipped: true, skip_reason: 'requirement_unmet', requirement: 'controller' })).toBe(false);
    expect(isNeedsCredentialsSkip({ skipped: true, skip: { reason: 'requirement_unmet', requirement: 'webhook_receiver' } })).toBe(false);
    expect(isNeedsCredentialsSkip({ skipped: false, skip_reason: 'needs_credentials' })).toBe(false);
  });

  describe('classifyComplianceStep', () => {
    it.each([
      ['the track projection', sdkTrackSkip('get_products', 'get_products'), 'media_buy_seller/buy'],
      ['a storyboard step result', sdkStoryboardSkip('get_products', 'get_products'), 'media_buy_seller/buy'],
      ['a canonical requirement_unmet / credentials skip', canonicalCredentialsSkip('get_products', 'get_products'), 'media_buy_seller/buy'],
      ['a refused seed call', sdkTrackSkip('comply_test_controller', 'seed_product'), 'media_buy_seller/__controller_seeding__'],
      ['a dependent step the SDK cascaded', {
        step: 'Check delivery', step_id: 'delivery', task: 'get_media_buy_delivery', passed: true, skipped: true,
        duration_ms: 0, skip_reason: 'needs_credentials', requirement: 'credentials',
      }, 'media_buy_seller/cascade'],
    ])('grades %s as a setup gap, never a failure', (_label, step, scenario) => {
      expect(classifyComplianceStep(step as Parameters<typeof classifyComplianceStep>[0], scenario)).toBe('setup_gap');
    });
  });
});

describe('isAuthRefusedAnonymousRun with SDK needs_credentials output', () => {
  it('honours the SDK verdict: auth_required with not_graded_reason needs_credentials', () => {
    expect(isAuthRefusedAnonymousRun(sdkNotGradedRun(), { credentialed: false })).toBe(true);
  });

  it('recognises a run whose refusals are needs_credentials skips, without the run-level verdict', () => {
    const run = sandboxRun({
      seeding: [sdkStoryboardSkip('comply_test_controller', 'seed_product')],
      media: [sdkTrackSkip('get_products', 'get_products'), canonicalCredentialsSkip('sync_accounts', 'sync_accounts')],
    });
    expect(isAuthRefusedAnonymousRun(run, { credentialed: false })).toBe(true);
  });

  it('keeps a mixed run gradable: some protected calls were served', () => {
    expect(isAuthRefusedAnonymousRun(sdkMixedRun(), { credentialed: false })).toBe(false);
  });

  it('keeps a run gradable when the SDK noticed refusals but did not mark it not graded', () => {
    // The SDK emits the notice whenever any step was skipped that way and
    // grades the run when it saw a served call, even one the projected steps
    // do not show.
    const run = { ...sandboxRun({ media: [sdkTrackSkip('get_products', 'get_products')] }), notices: [SDK_NOTICE] };
    expect(isAuthRefusedAnonymousRun(run, { credentialed: false })).toBe(false);
  });

  it('leaves an auth_required run without the SDK verdict to the discovery-refusal path', () => {
    const run = { ...sdkNotGradedRun(), not_graded_reason: undefined, notices: [SDK_NOTICE] };
    expect(isAuthRefusedAnonymousRun(run, { credentialed: false })).toBe(false);
  });

  it('never applies to a timed-out run, even with the SDK verdict', () => {
    expect(isAuthRefusedAnonymousRun({ ...sdkNotGradedRun(), completeness: 'timed_out' }, { credentialed: false })).toBe(false);
  });

  it('never applies to an authenticated run, whatever the SDK shapes say', () => {
    expect(isAuthRefusedAnonymousRun(sdkNotGradedRun(), { credentialed: true })).toBe(false);
    expect(isAuthRefusedAnonymousRun(sdkMixedRun(), { credentialed: true })).toBe(false);
    const skipsOnly = sandboxRun({ media: [sdkTrackSkip('get_products', 'get_products'), sdkStoryboardSkip('sync_accounts', 'sync_accounts')] });
    expect(isAuthRefusedAnonymousRun(skipsOnly, { credentialed: true })).toBe(false);
  });
});

describe('complianceResultToDbInput with SDK needs_credentials output', () => {
  it('publishes the SDK auth_required + needs_credentials run on the not-graded path', () => {
    const input = complianceResultToDbInput(sdkNotGradedRun(), agentUrl, 'production', 'heartbeat', undefined,
      { credentialed: false });
    expect(input).toMatchObject({
      not_graded_reason: 'needs_credentials',
      headline: NEEDS_CREDENTIALS_HEADLINE,
      completeness: 'complete',
      is_authoritative: false,
    });
    expect(isAuthoritativeComplianceRun(input)).toBe(false);
    // One needs_credentials notice: the hosted one, keeping the SDK's storyboards.
    const credentialNotices = (input.notices_json ?? []).filter(notice => notice.code === NEEDS_CREDENTIALS_NOTICE_CODE);
    expect(credentialNotices).toEqual([{
      severity: 'warning', code: NEEDS_CREDENTIALS_NOTICE_CODE, message: NEEDS_CREDENTIALS_HEADLINE,
      storyboard_ids: ['media_buy_seller'],
    }]);
    expect(notGradedReasonForRun(input)).toBe('needs_credentials');
    // No storyboard is graded failing on a refusal.
    expect(input.storyboard_statuses?.some(status => status.status === 'failing')).toBe(false);
  });

  it('keeps a mixed run graded and its refusals out of the failures', () => {
    const input = complianceResultToDbInput(sdkMixedRun(), agentUrl, 'production', 'heartbeat', undefined,
      { credentialed: false });
    expect(input.not_graded_reason).toBeUndefined();
    expect(input.is_authoritative).toBe(true);
    expect(input.headline).toBe('1 passing, 1 partial; 2 step(s) not graded (needs credentials)');
    // The SDK's notice gives way to the hosted badge-withheld notice, keeping
    // its storyboards, and is never read back as not graded.
    expect(input.notices_json?.filter(notice => notice.code === NEEDS_CREDENTIALS_NOTICE_CODE)).toEqual([{
      severity: 'warning', code: NEEDS_CREDENTIALS_NOTICE_CODE, message: BADGE_WITHHELD_NEEDS_CREDENTIALS_MESSAGE,
      storyboard_ids: ['media_buy_seller'],
    }]);
    expect(notGradedReasonForRun(input)).toBeUndefined();
    const buy = input.storyboard_statuses?.find(status => status.storyboard_id === 'media_buy_seller');
    expect(buy?.failure_count ?? 0).toBe(0);
    expect(input.tracks_json.find(track => track.track === 'media_buy')?.has_coverage_gap_skip).toBe(true);
  });

  it('never publishes an authenticated run as not graded, whatever the SDK shapes say', () => {
    for (const run of [sdkNotGradedRun(), sdkMixedRun()]) {
      const input = complianceResultToDbInput(run, agentUrl, 'production', 'heartbeat', undefined, { credentialed: true });
      expect(input.not_graded_reason).toBeUndefined();
      expect(input.headline).not.toBe(NEEDS_CREDENTIALS_HEADLINE);
      expect(notGradedReasonForRun(input)).toBeUndefined();
    }
  });

  it('does not read the SDK notice back as not graded on an audit-only run', () => {
    // A timed-out or targeted run is not authoritative and may carry the SDK's notice.
    expect(notGradedReasonForRun({ is_authoritative: false, notices_json: [SDK_NOTICE] })).toBeUndefined();
    const targeted = complianceResultToDbInput(sdkNotGradedRun(), agentUrl, 'production', 'owner_test', ['media_buy_seller'],
      { credentialed: false });
    expect(targeted.not_graded_reason).toBeUndefined();
    expect(notGradedReasonForRun(targeted)).toBeUndefined();
  });
});

/**
 * Badge policy (adcp#9701): a graded run that skipped any step for lack of a
 * credential is published normally but never awards, renews or upgrades a
 * badge. Setup gaps are left out of the storyboard denominator, so without
 * this a mixed anonymous run could grade passing on partial evidence.
 */
describe('a run that skipped any step for lack of a credential', () => {
  /** An anonymous run where the agent served every call: nothing skipped for credentials. */
  function servedAnonymousRun(): ComplianceResult {
    const run = sandboxRun({
      media: [
        { step: 'get_products', step_id: 'get_products', task: 'get_products', passed: true, duration_ms: 4 },
        { step: 'create_media_buy', step_id: 'create_media_buy', task: 'create_media_buy', passed: true, duration_ms: 4 },
      ],
    });
    return { ...run, overall_status: 'passing', notices: [] } as unknown as ComplianceResult;
  }

  /** get_products served anonymously, create_media_buy refused; `skip` builds the refusal's shape. */
  function mixedRun(skip: (task: string, stepId: string) => Step, notices: unknown[] = []): ComplianceResult {
    const run = sandboxRun({
      media: [
        { step: 'get_products', step_id: 'get_products', task: 'get_products', passed: true, duration_ms: 4 },
        skip('create_media_buy', 'create_media_buy'),
      ],
    });
    return { ...run, overall_status: 'passing', notices } as unknown as ComplianceResult;
  }

  describe('hasCredentialSkippedStep', () => {
    it.each([
      ['a needs_credentials skip (track projection)', mixedRun(sdkTrackSkip)],
      ['a canonical requirement_unmet / credentials skip', mixedRun(canonicalCredentialsSkip)],
      ['a canonical skip object on a storyboard step result', mixedRun(sdkStoryboardSkip)],
    ])('matches %s', (_label, run) => {
      expect(hasCredentialSkippedStep(run)).toBe(true);
    });

    it('matches a refused seed call, in any track', () => {
      const run = sandboxRun({
        seeding: [sdkTrackSkip('comply_test_controller', 'seed_product')],
        media: [{ step: 'get_products', step_id: 'get_products', task: 'get_products', passed: true, duration_ms: 4 }],
      });
      expect(hasCredentialSkippedStep(run)).toBe(true);
    });

    it('matches a dependent step the SDK cascaded the skip to', () => {
      const run = servedAnonymousRun();
      run.tracks[1].scenarios.push({
        scenario: 'media_buy_seller/deliver', overall_passed: true,
        steps: [{ step: 'Check delivery', step_id: 'delivery', task: 'get_media_buy_delivery', passed: true, skipped: true,
          duration_ms: 0, skip_reason: 'needs_credentials', requirement: 'credentials' }],
      } as never);
      expect(hasCredentialSkippedStep(run)).toBe(true);
    });

    it("matches the SDK's run-level notice on its own", () => {
      expect(hasCredentialSkippedStep({ ...servedAnonymousRun(), notices: [SDK_NOTICE] })).toBe(true);
    });

    it('does not fire on a fully served anonymous run, or on other setup gaps', () => {
      expect(hasCredentialSkippedStep(servedAnonymousRun())).toBe(false);
      const otherGaps = mixedRun((task, step_id) => ({
        step: task, step_id, task, passed: true, skipped: true, duration_ms: 0,
        skip_reason: 'requirement_unmet', requirement: 'controller',
      }));
      expect(hasCredentialSkippedStep(otherGaps)).toBe(false);
    });
  });

  describe('complianceResultToDbInput', () => {
    it.each([
      ['a needs_credentials skip', mixedRun(sdkTrackSkip, [SDK_NOTICE])],
      ['a canonical requirement_unmet / credentials skip, with no SDK notice', mixedRun(canonicalCredentialsSkip)],
    ])('grades and publishes a mixed anonymous run with %s, and stores the badge-withheld notice', (_label, result) => {
      const input = complianceResultToDbInput(result, agentUrl, 'production', 'heartbeat', undefined, { credentialed: false });
      // Graded and published normally: the owner sees their status.
      expect(input.not_graded_reason).toBeUndefined();
      expect(input.is_authoritative).toBe(true);
      expect(isAuthoritativeComplianceRun(input)).toBe(true);
      expect(input.headline).not.toBe(NEEDS_CREDENTIALS_HEADLINE);
      // One needs_credentials notice, carrying the owner-facing explanation.
      expect(input.notices_json?.filter(notice => notice.code === NEEDS_CREDENTIALS_NOTICE_CODE))
        .toEqual([expect.objectContaining({ severity: 'warning', message: BADGE_WITHHELD_NEEDS_CREDENTIALS_MESSAGE })]);
      // Badge paths read the stored run, and withhold.
      expect(badgeWithheldReasonForRun(input)).toBe('needs_credentials');
      expect(notGradedReasonForRun(input)).toBeUndefined();
    });

    it('lets a fully served anonymous run earn its badge: no notice, nothing withheld', () => {
      const input = complianceResultToDbInput(servedAnonymousRun(), agentUrl, 'production', 'heartbeat', undefined,
        { credentialed: false });
      expect(input.is_authoritative).toBe(true);
      expect(input.notices_json?.some(notice => notice.code === NEEDS_CREDENTIALS_NOTICE_CODE)).toBe(false);
      expect(badgeWithheldReasonForRun(input)).toBeUndefined();
    });

    it('leaves a credentialed run unaffected', () => {
      // The SDK never skips a step for credentials on a run that sent one.
      const input = complianceResultToDbInput(servedAnonymousRun(), agentUrl, 'production', 'heartbeat', undefined,
        { credentialed: true });
      expect(input.is_authoritative).toBe(true);
      expect(badgeWithheldReasonForRun(input)).toBeUndefined();
    });

    it('still publishes a fully refused run as not graded, which also withholds', () => {
      const input = complianceResultToDbInput(sdkNotGradedRun(), agentUrl, 'production', 'heartbeat', undefined,
        { credentialed: false });
      expect(input.not_graded_reason).toBe('needs_credentials');
      expect(input.is_authoritative).toBe(false);
      expect(notGradedReasonForRun(input)).toBe('needs_credentials');
      expect(badgeWithheldReasonForRun(input)).toBe('needs_credentials');
    });
  });

  describe('badgeWithheldReasonForRun', () => {
    it('reads any stored needs_credentials notice, and nothing else', () => {
      expect(badgeWithheldReasonForRun({ notices_json: [SDK_NOTICE] })).toBe('needs_credentials');
      expect(badgeWithheldReasonForRun({ notices_json: [{ code: 'deprecated_field' }, null] })).toBeUndefined();
      expect(badgeWithheldReasonForRun({ notices_json: null })).toBeUndefined();
      expect(badgeWithheldReasonForRun(null)).toBeUndefined();
      expect(badgeWithheldReasonForRun(undefined)).toBeUndefined();
    });
  });
});
