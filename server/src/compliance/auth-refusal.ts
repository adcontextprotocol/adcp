/**
 * Recognise a hosted compliance run that could not be graded because the
 * agent refused every protected call made without signing in.
 *
 * Older SDKs flag a run `auth_required` only when discovery itself is
 * refused. An agent that answers get_adcp_capabilities anonymously but
 * refuses get_products, sync_accounts or comply_test_controller seeding
 * reaches the graded path instead, and every refusal reads as a seller
 * failure. When the run carried no credential, those failures say nothing
 * about the agent's protocol behaviour, so the run is published as not graded
 * instead.
 *
 * Newer SDKs (adcp-client#4067/#4068) classify the same refusals themselves:
 * each refused call is a skipped step with `skip_reason: 'needs_credentials'`
 * (canonical `skip.reason: 'requirement_unmet'`, `requirement: 'credentials'`),
 * the run carries a `needs_credentials` notice, and when the agent served no
 * protected call the run reports `overall_status: 'auth_required'` with
 * `not_graded_reason: 'needs_credentials'`. Both shapes reach the same
 * not-graded publication here.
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
  skip_reason?: string;
  /** Canonical skip on a storyboard step result; the track projection flattens it to skip_reason/requirement. */
  skip?: { reason?: string; requirement?: unknown };
  requirement?: unknown;
  observation_data?: unknown;
}

export interface RunLike {
  overall_status?: string;
  completeness?: string;
  /** Set by newer SDKs on a run they could not grade at all (adcp-client#4067). */
  not_graded_reason?: string;
  notices?: ReadonlyArray<{ code?: unknown } | null | undefined> | null;
  tracks?: ReadonlyArray<{ scenarios?: ReadonlyArray<{ steps?: ReadonlyArray<RunStepLike> }> }>;
}

/** The SDK's skip requirement for a call refused because the run carried no credential. */
const CREDENTIALS_REQUIREMENT = 'credentials';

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

/**
 * A step a newer SDK already skipped because the agent refused it without a
 * credential: the detailed `needs_credentials` reason, or the canonical
 * `requirement_unmet` skip whose requirement is `credentials`.
 */
export function isNeedsCredentialsSkip(step: RunStepLike): boolean {
  if (step.skipped !== true) return false;
  if (step.skip_reason === NEEDS_CREDENTIALS_NOTICE_CODE || step.skip?.reason === NEEDS_CREDENTIALS_NOTICE_CODE) return true;
  const reason = step.skip?.reason ?? step.skip_reason;
  const requirement = step.skip?.requirement ?? step.requirement;
  return reason === 'requirement_unmet' && requirement === CREDENTIALS_REQUIREMENT;
}

function refusedProtectedCall(step: RunStepLike): boolean {
  if (isNeedsCredentialsSkip(step)) return true;
  return step.passed === false && step.skipped !== true && isAuthenticationRejection(step);
}

function hasNeedsCredentialsNotice(run: RunLike): boolean {
  return Array.isArray(run.notices) &&
    run.notices.some(notice => notice?.code === NEEDS_CREDENTIALS_NOTICE_CODE);
}

/**
 * Walk the run's non-discovery steps: whether any was refused for lack of a
 * credential, and whether any was served.
 */
function protectedCallOutcomes(run: RunLike): { refused: boolean; served: boolean } {
  let refused = false;
  for (const track of run.tracks ?? []) {
    for (const scenario of track.scenarios ?? []) {
      for (const step of scenario.steps ?? []) {
        if (typeof step.task !== 'string' || DISCOVERY_TASKS.has(step.task)) continue;
        if (servedProtectedCall(step)) return { refused, served: true };
        if (refusedProtectedCall(step)) refused = true;
      }
    }
  }
  return { refused, served: false };
}

/**
 * True when a complete run used no credential, at least one non-discovery
 * call was refused for authentication, and no non-discovery call was served.
 * Discovery passes never count against it. A run where any protected call
 * returned real data is gradable and keeps its grade, even if other calls
 * failed.
 *
 * Reads both SDK generations:
 * - The SDK's own verdict, `not_graded_reason: 'needs_credentials'` (it comes
 *   with `overall_status: 'auth_required'`), decides on its own: the SDK
 *   reports it only on a complete anonymous run that served no protected
 *   call, and it can tell an agent tool call from a probe, which the
 *   projected steps cannot.
 * - An SDK that skipped calls as `needs_credentials` and still graded the run
 *   (its `needs_credentials` notice without `not_graded_reason`) found a
 *   served protected call: a mixed run, which keeps its grade. The notice is
 *   emitted whenever any step was skipped that way, so it never means "not
 *   graded" on its own.
 * - Otherwise the steps decide (older SDKs): a failed step the
 *   authentication matcher recognises, or a `needs_credentials` /
 *   `requirement_unmet: credentials` skip, is a refusal; any served protected
 *   call keeps the run graded.
 * - An `auth_required` run without the SDK's verdict is a discovery refusal
 *   and keeps its existing handling, as does `unreachable`.
 */
export function isAuthRefusedAnonymousRun(run: RunLike, context: { credentialed: boolean }): boolean {
  if (context.credentialed) return false;
  if ((run.completeness ?? 'complete') !== 'complete') return false;
  if (run.overall_status === 'unreachable') return false;
  if (run.not_graded_reason === NEEDS_CREDENTIALS_NOTICE_CODE) return true;
  if (run.overall_status === 'auth_required') return false;
  if (hasNeedsCredentialsNotice(run)) return false;

  const { refused, served } = protectedCallOutcomes(run);
  return refused && !served;
}

/** Why a graded run could not award, renew or upgrade a badge. */
export type BadgeWithheldReason = 'needs_credentials';

/**
 * Owner notice on a graded run that skipped any step for lack of a credential.
 * Stored with the `needs_credentials` code; the message, not the code, tells
 * it apart from the not-graded headline and from the SDK's own notice.
 */
export const BADGE_WITHHELD_NEEDS_CREDENTIALS_MESSAGE =
  "Badge withheld: some steps couldn't be tested without credentials. Save a credential for this agent to earn a badge.";

/**
 * True when any step of the run, in any track, was skipped because the agent
 * refused it without a credential: a `needs_credentials` skip or a canonical
 * `requirement_unmet` / `credentials` skip, including fixture seeding and the
 * dependent steps the SDK cascades it to. The SDK's run-level
 * `needs_credentials` notice counts too: it is emitted whenever any step was
 * skipped that way. Discovery steps are not exempt here.
 *
 * Setup gaps such as these are left out of the storyboard denominator, so a
 * mixed anonymous run can grade `passing` without ever testing the calls the
 * agent refused. Such a run is graded and published normally, but it never
 * awards, renews or upgrades a badge (see badgeWithheldReasonForRun). The SDK
 * skips steps this way only on a run that carried no credential.
 */
export function hasCredentialSkippedStep(run: RunLike): boolean {
  if (hasNeedsCredentialsNotice(run)) return true;
  for (const track of run.tracks ?? []) {
    for (const scenario of track.scenarios ?? []) {
      for (const step of scenario.steps ?? []) {
        if (isNeedsCredentialsSkip(step)) return true;
      }
    }
  }
  return false;
}

/**
 * Why a recorded run may not award, renew or upgrade a badge, read back from
 * its stored notices. complianceResultToDbInput stores a `needs_credentials`
 * notice on every run hasCredentialSkippedStep matches, and the SDK emits one
 * only when it skipped a step for lack of a credential, so any stored notice
 * with that code withholds the badge. Every badge path calls this on the run
 * its evidence comes from; called without a run, it withholds nothing.
 */
export function badgeWithheldReasonForRun(run: {
  notices_json?: ReadonlyArray<{ code?: unknown } | null> | null;
} | null | undefined): BadgeWithheldReason | undefined {
  if (!run || !Array.isArray(run.notices_json)) return undefined;
  return run.notices_json.some(notice => notice?.code === NEEDS_CREDENTIALS_NOTICE_CODE)
    ? 'needs_credentials'
    : undefined;
}

/**
 * The not-graded reason a recorded run carries, read back from its stored
 * notice (the run row has no column for it). Only the hosted notice counts
 * (code and headline both match), and only on a non-authoritative run: newer
 * SDKs emit their own `needs_credentials` notice, with different text, on any
 * run that skipped a step for lack of credentials, including mixed runs that
 * keep their grade and targeted or timed-out audit runs.
 */
export function notGradedReasonForRun(run: {
  is_authoritative?: boolean;
  notices_json?: ReadonlyArray<{ code?: unknown; message?: unknown } | null> | null;
}): NotGradedReason | undefined {
  if (run.is_authoritative !== false || !Array.isArray(run.notices_json)) return undefined;
  return run.notices_json.some(notice =>
    notice?.code === NEEDS_CREDENTIALS_NOTICE_CODE && notice.message === NEEDS_CREDENTIALS_HEADLINE)
    ? 'needs_credentials'
    : undefined;
}
