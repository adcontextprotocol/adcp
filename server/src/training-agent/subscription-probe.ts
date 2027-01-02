/**
 * `reporting_subscription_probe` controller scenario (experimental,
 * `media_buy.reporting_subscriptions`, AdCP 3.3).
 *
 * Drives the inputs reporting-subscription coverage depends on that a buyer
 * cannot change itself: the caller's grant on a sandbox account, the
 * account's timezone, and the caller's sandbox clock. Every operation acts
 * only on the authenticated caller's own sandbox accounts and grants, and is
 * convergent: repeating it at the same `simulated_now` returns the same
 * result.
 */
import {
  callerAccountAttributes,
  findCallerAccount,
  updateCallerAccount,
} from './account-handlers.js';
import {
  grantFor,
  isIanaTimezone,
  loadSandbox,
  recordTimezoneChange,
  reduceGrant,
  regrantGrant,
  resetSandbox,
  revokeGrant,
  sandboxNowIso,
  sandboxNowMs,
  timezoneChangesFor,
  type SandboxDocument,
  type TimezoneChange,
} from './account-sandbox.js';
import { advanceAccountRequestsForCaller } from './account-requests.js';
import { timezoneCutoverInstants } from './reporting-subscriptions.js';
import type { TrainingContext } from './types.js';
import { sourceSchemaConditionals } from './source-schema.js';

type Json = Record<string, unknown>;

export const REPORTING_SUBSCRIPTION_PROBE = 'reporting_subscription_probe';

/** The params.operation enum of this scenario's comply-test-controller
 * conditional. Each operation has a branch below. */
const OPERATIONS: readonly string[] = (() => {
  const conditional = sourceSchemaConditionals('compliance/comply-test-controller-request.json')
    .find(clause => (clause.if as { properties?: { scenario?: { const?: unknown } } }).properties?.scenario?.const
      === REPORTING_SUBSCRIPTION_PROBE);
  const operation = (conditional?.then as { properties?: { params?: { properties?: { operation?: { enum?: unknown } } } } } | undefined)
    ?.properties?.params?.properties?.operation?.enum;
  if (!Array.isArray(operation)) throw new Error(`No ${REPORTING_SUBSCRIPTION_PROBE} operation enum`);
  return Object.freeze(operation.filter((value): value is string => typeof value === 'string'));
})();

/** Hook run after `advance_time` moves the clock, so seller-side work due by
 * the new instant happens then (account request reviews, subscription
 * obligations). */
type AdvanceHook = (ctx: TrainingContext, nowMs: number) => Promise<void>;
const advanceHooks: AdvanceHook[] = [async ctx => advanceAccountRequestsForCaller(ctx)];

export function onSandboxClockAdvanced(hook: AdvanceHook): void {
  advanceHooks.push(hook);
}

/** Run the work due by `nowMs` after any move of the caller's sandbox clock,
 * whichever scenario moved it. */
export async function runSandboxClockAdvanceHooks(ctx: TrainingContext, nowMs: number): Promise<void> {
  for (const hook of advanceHooks) await hook(ctx, nowMs);
}

/**
 * Controller `reset_state` for this probe: put back each account timezone the
 * probe changed, then discard the caller's clock, grants, and timezone history.
 * The clock reads the wall clock again until the next `advance_time`.
 */
export async function resetReportingSubscriptionProbe(ctx: TrainingContext): Promise<void> {
  const { doc } = await loadSandbox(ctx.principal);
  for (const { account_id: accountId, changes } of doc.timezone_changes) {
    const original = changes[0]?.previous_timezone;
    if (!original) continue;
    await updateCallerAccount(ctx, accountId, { timezone: original }, {
      summary: 'Account timezone restored by the sandbox controller reset.',
    });
  }
  await resetSandbox(ctx.principal);
}

function failure(error: string, detail: string): Json {
  return { success: false, error, error_detail: detail };
}

function success(doc: SandboxDocument, simulated: Json, message: string): Json {
  return {
    success: true,
    simulated: { simulated_now: sandboxNowIso(doc), ...simulated },
    message,
  };
}

function isTaskName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_]*$/.test(value) && value.length <= 128;
}

export async function handleReportingSubscriptionProbe(
  params: Json,
  ctx: TrainingContext,
): Promise<Json> {
  const operation = params.operation;
  if (typeof operation !== 'string' || !OPERATIONS.includes(operation)) {
    return failure('INVALID_PARAMS', `operation must be one of ${OPERATIONS.join(', ')}`);
  }
  const sandbox = await loadSandbox(ctx.principal);
  const doc = sandbox.doc;

  if (operation === 'advance_time') {
    const target = typeof params.target_time === 'string' ? Date.parse(params.target_time) : Number.NaN;
    if (!Number.isFinite(target)) return failure('INVALID_PARAMS', 'target_time must be an RFC 3339 date-time');
    const now = sandboxNowMs(doc);
    if (target <= now) {
      return failure('INVALID_PARAMS', `target_time must be after the current simulated_now (${new Date(now).toISOString()})`);
    }
    doc.simulated_now = new Date(target).toISOString();
    sandbox.save();
    await runSandboxClockAdvanceHooks(ctx, target);
    return success(doc, {}, `Sandbox clock advanced to ${doc.simulated_now}`);
  }

  const accountId = params.account_id;
  if (typeof accountId !== 'string' || accountId.length === 0) {
    return failure('INVALID_PARAMS', 'account_id is required');
  }
  // The probe reaches a revoked account too: regrant must be able to restore it.
  const account = await findCallerAccount(ctx, accountId);
  if (!account) return failure('NOT_FOUND', `Account ${accountId} is not one of your accounts`);
  if (account.sandbox !== true) return failure('FORBIDDEN', 'reporting_subscription_probe acts only on sandbox accounts');
  const nowIso = sandboxNowIso(doc);

  if (operation === 'revoke_grant') {
    const grant = revokeGrant(doc, accountId, nowIso);
    sandbox.save();
    return success(doc, { account_id: accountId, unauthorized_at: grant.unauthorized_at }, `Grant on ${accountId} revoked`);
  }

  if (operation === 'regrant') {
    const { grant, chain } = regrantGrant(doc, accountId, nowIso);
    sandbox.save();
    return success(doc, {
      account_id: accountId,
      authorized_at: grant.authorized_at,
      chain,
      ...(chain === 'continued' && grant.regranted_at && { regranted_at: grant.regranted_at }),
    }, `Grant on ${accountId} restored (${chain} chain)`);
  }

  if (operation === 'reduce_grant') {
    const tasks = params.allowed_tasks;
    if (!Array.isArray(tasks) || tasks.length === 0 || !tasks.every(isTaskName)) {
      return failure('INVALID_PARAMS', 'allowed_tasks must be a non-empty array of task names');
    }
    if (grantFor(doc, accountId)?.unauthorized_at) {
      return failure('INVALID_STATE', 'The grant is revoked; regrant before reducing it');
    }
    const grant = reduceGrant(doc, accountId, tasks, nowIso);
    sandbox.save();
    return success(doc, { account_id: accountId, allowed_tasks: grant.allowed_tasks }, `Grant on ${accountId} reduced`);
  }

  if (operation !== 'set_account_timezone') {
    return failure('INVALID_PARAMS', `operation ${operation} is not implemented by this agent`);
  }
  // set_account_timezone: SetAccountTimezoneResult in
  // comply-test-controller-response.json.
  const timezone = params.timezone;
  if (!isIanaTimezone(timezone)) return failure('INVALID_PARAMS', 'timezone must be an IANA timezone name');
  if (grantFor(doc, accountId)?.unauthorized_at) {
    return failure('INVALID_STATE', 'The grant is revoked; regrant before changing the account');
  }
  const previous = callerAccountAttributes(account).timezone ?? 'UTC';
  const changes = timezoneChangesFor(doc, accountId);
  const last = changes[changes.length - 1];
  if (previous === timezone) {
    // Convergent: a repeat at the same instant reports the change it made.
    // Otherwise nothing changed, so there is no changed_at and no cutover.
    const repeated = last && last.timezone === timezone && last.at === nowIso ? last : undefined;
    if (repeated) return success(doc, timezoneChangeResult(accountId, repeated), `Account ${accountId} already uses ${timezone}`);
    return success(doc, {
      account_id: accountId,
      previous_timezone: previous,
      timezone,
      timezone_cutovers: [],
    }, `Account ${accountId} already uses ${timezone}`);
  }
  await updateCallerAccount(ctx, accountId, { timezone }, {
    summary: 'Account timezone changed by the sandbox controller.',
  });
  const change: TimezoneChange = { at: nowIso, previous_timezone: previous, timezone };
  recordTimezoneChange(doc, accountId, change);
  sandbox.save();
  return success(doc, timezoneChangeResult(accountId, change), `Account ${accountId} timezone changed from ${previous} to ${timezone}`);
}

/** The applied change, with each account-timezone offering's cutover shaped as
 * the get_reporting_status subscription_coverage timezone_cutovers entry. */
function timezoneChangeResult(accountId: string, change: TimezoneChange): Json {
  return {
    account_id: accountId,
    previous_timezone: change.previous_timezone,
    timezone: change.timezone,
    changed_at: change.at,
    timezone_cutovers: timezoneCutoverInstants(change.previous_timezone, change.timezone, Date.parse(change.at))
      .map(cutover => ({
        offering_id: cutover.offering_id,
        previous_timezone: change.previous_timezone,
        timezone: change.timezone,
        effective_at: cutover.effective_at,
      })),
  };
}
