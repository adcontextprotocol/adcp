/**
 * Recognise a hosted compliance run that could not be graded because the
 * agent refused every protected call made without signing in.
 *
 * The SDK flags a run `auth_required` only when discovery itself is refused.
 * An agent that answers get_adcp_capabilities anonymously but refuses
 * get_products, sync_accounts or comply_test_controller seeding reaches the
 * graded path instead, and every refusal reads as a seller failure. When the
 * run carried no credential, those failures say nothing about the agent's
 * protocol behaviour, so the run is published as not graded instead.
 */

/** Why a run was published without a grade. */
export type NotGradedReason = 'needs_credentials';

export const NEEDS_CREDENTIALS_NOTICE_CODE = 'needs_credentials';

/** Headline and owner notice for a run the agent refused without credentials. */
export const NEEDS_CREDENTIALS_HEADLINE =
  'Not graded: the agent refused calls made without signing in. Register this agent in your member profile ' +
  'and save a credential, or allow anonymous calls on sandbox accounts.';

/**
 * AdCP error codes for caller credentials (static/schemas/source/enums/error-code.json).
 * AUTHORIZATION_REQUIRED (a downstream platform connection) and
 * PERMISSION_DENIED (an authenticated caller the seller's policy denies) are
 * deliberately absent: neither says the run needed a credential.
 */
const AUTH_ERROR_CODES = new Set(['AUTH_REQUIRED', 'AUTH_MISSING', 'AUTH_INVALID']);

const AUTH_HTTP_STATUSES = new Set([401, 403]);

/** An explicit HTTP status quoted in transport error text. */
const HTTP_STATUS_IN_TEXT = [
  // "(HTTP 401)", "HTTP/1.1 403"
  /\bHTTP(?:\/\d(?:\.\d)?)?\s+([1-5]\d\d)\b/i,
  // "status 401", "status code: 500", "\"statusCode\":403"
  /\bstatus[_\s]?(?:code)?"?\s*[:=]?\s*"?([1-5]\d\d)\b/i,
  // "401 Unauthorized", "500 Internal Server Error"
  /\b([1-5]\d\d)\s+(?:unauthorized|forbidden|bad request|not found|internal server error|bad gateway|service unavailable|gateway timeout|too many requests)\b/i,
];

/** Credential-refusal tokens in a transport error body. */
const AUTH_REJECTION_TOKENS = [
  /\bsigned[_\s-]?out\b/i,
  /\bunauthori[sz]ed\b/i,
  /\bunauthenticated\b/i,
  /\bauthentication[_\s-]+required\b/i,
  /\binvalid[_\s-]+token\b/i,
  /\bmissing[_\s-]+(?:(?:bearer|access|auth|authentication)[_\s-]+)?token\b/i,
];

/** The step fields the matcher reads. Everything else on a runner step is ignored. */
export interface AuthRejectionEvidence {
  error?: unknown;
  adcp_error?: unknown;
  response_record?: unknown;
  /** A transport status a runner records directly on the step; read when present. */
  http_status?: unknown;
}

function asHttpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function structuredHttpStatus(evidence: AuthRejectionEvidence): number | undefined {
  const record = evidence.response_record;
  const recordStatus = record && typeof record === 'object'
    ? asHttpStatus((record as { status?: unknown }).status)
    : undefined;
  return asHttpStatus(evidence.http_status) ?? recordStatus;
}

function httpStatusFromText(text: string): number | undefined {
  for (const pattern of HTTP_STATUS_IN_TEXT) {
    const match = pattern.exec(text);
    if (match) return Number(match[1]);
  }
  return undefined;
}

function adcpErrorCode(evidence: AuthRejectionEvidence): string | undefined {
  const error = evidence.adcp_error;
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}

/**
 * True when a step failed because the agent refused the caller's credentials,
 * or their absence. Narrow on purpose:
 *
 * 1. An AdCP error code decides on its own: AUTH_REQUIRED, AUTH_MISSING or
 *    AUTH_INVALID is a rejection; any other code is a protocol or business
 *    answer, whatever its message says.
 * 2. An explicit HTTP error status decides next: 401 or 403 is a rejection;
 *    any other 4xx/5xx (a generic 500, a 429) is not. A 2xx/3xx status does
 *    not decide, because an MCP tool error arrives on a 200.
 * 3. Otherwise the transport error text must carry a credential-refusal token
 *    such as `signed_out`, `unauthorized` or `invalid_token`.
 */
export function isAuthenticationRejection(evidence: AuthRejectionEvidence): boolean {
  const code = adcpErrorCode(evidence);
  if (code) return AUTH_ERROR_CODES.has(code.toUpperCase());

  const text = typeof evidence.error === 'string' ? evidence.error : '';
  const status = structuredHttpStatus(evidence) ?? httpStatusFromText(text);
  if (status !== undefined && status >= 400) return AUTH_HTTP_STATUSES.has(status);

  return AUTH_REJECTION_TOKENS.some(pattern => pattern.test(text));
}

/**
 * Discovery calls an agent may answer anonymously without that answer making
 * the run gradable: capability discovery (all the capability_discovery,
 * version_negotiation and v3_envelope_integrity storyboards call) and the
 * public creative-format catalog.
 */
const DISCOVERY_TASKS = new Set(['get_adcp_capabilities', 'list_creative_formats']);

interface RunStepLike extends AuthRejectionEvidence {
  task?: string;
  passed?: boolean;
  skipped?: boolean;
  observation_data?: unknown;
}

interface RunLike {
  overall_status?: string;
  completeness?: string;
  tracks?: ReadonlyArray<{ scenarios?: ReadonlyArray<{ steps?: ReadonlyArray<RunStepLike> }> }>;
}

function observedErrorStatus(step: RunStepLike): boolean {
  const observed = step.observation_data && typeof step.observation_data === 'object'
    ? asHttpStatus((step.observation_data as { status?: unknown }).status)
    : undefined;
  const status = structuredHttpStatus(step) ?? observed;
  return status !== undefined && status >= 400;
}

/**
 * A protected call the agent actually served: the step ran, passed, and
 * carried no error. A step that passed by asserting an expected error (an
 * AdCP error, or a 4xx/5xx the storyboard wanted) proves nothing about
 * anonymous access.
 */
function servedProtectedCall(step: RunStepLike): boolean {
  return step.passed === true && step.skipped !== true &&
    !step.error && !step.adcp_error && !observedErrorStatus(step);
}

function refusedProtectedCall(step: RunStepLike): boolean {
  return step.passed === false && step.skipped !== true && isAuthenticationRejection(step);
}

/**
 * True when a complete run used no credential, at least one non-discovery
 * call was refused for authentication, and no non-discovery call was served.
 * Discovery passes never count against it. A run where any protected call
 * returned real data is gradable and keeps its grade, even if other calls
 * failed. Runs the SDK already classified as auth_required or unreachable
 * keep their existing handling.
 */
export function isAuthRefusedAnonymousRun(run: RunLike, context: { credentialed: boolean }): boolean {
  if (context.credentialed) return false;
  if ((run.completeness ?? 'complete') !== 'complete') return false;
  if (run.overall_status === 'auth_required' || run.overall_status === 'unreachable') return false;

  let refused = false;
  for (const track of run.tracks ?? []) {
    for (const scenario of track.scenarios ?? []) {
      for (const step of scenario.steps ?? []) {
        if (typeof step.task !== 'string' || DISCOVERY_TASKS.has(step.task)) continue;
        if (servedProtectedCall(step)) return false;
        if (refusedProtectedCall(step)) refused = true;
      }
    }
  }
  return refused;
}

/**
 * The not-graded reason a recorded run carries, read back from its stored
 * notice (the run row has no column for it). Only a non-authoritative run
 * qualifies, so a runner notice that happened to reuse the code on a graded
 * run is never misread.
 */
export function notGradedReasonForRun(run: {
  is_authoritative?: boolean;
  notices_json?: ReadonlyArray<{ code?: unknown }> | null;
}): NotGradedReason | undefined {
  if (run.is_authoritative !== false || !Array.isArray(run.notices_json)) return undefined;
  return run.notices_json.some(notice => notice?.code === NEEDS_CREDENTIALS_NOTICE_CODE)
    ? 'needs_credentials'
    : undefined;
}
