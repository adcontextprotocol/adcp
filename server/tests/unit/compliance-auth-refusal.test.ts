import { describe, expect, it } from 'vitest';
import {
  isAuthenticationRejection,
  isAuthRefusedAnonymousRun,
  NEEDS_CREDENTIALS_HEADLINE,
  NEEDS_CREDENTIALS_NOTICE_CODE,
  notGradedReasonForRun,
} from '../../src/compliance/auth-refusal.js';
import { complianceResultToDbInput, type ComplianceResult } from '../../src/addie/services/compliance-testing.js';
import { isAuthoritativeComplianceRun } from '../../src/compliance/run-publication.js';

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
