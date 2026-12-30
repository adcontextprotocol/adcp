import { complianceRunProvenance, type ComplianceRunProvenance } from '../../compliance/run-provenance.js';
import { createHostedWebhookReceiverLease } from '../../services/hosted-webhook-receiver.js';
/**
 * Compliance testing — thin adapter over @adcp/sdk's compliance module.
 *
 * Re-exports the client's comply(), types, platform profiles, and briefs.
 * Adds complianceResultToDbInput() for recording results in the database.
 */

import {
  SAMPLE_BRIEFS,
  getBriefsByVertical,
  setAgentTesterLogger,
  comply as sdkComply,
  loadComplianceIndex as sdkLoadComplianceIndex,
  resolveStoryboardsForCapabilities,
  testCapabilityDiscovery,
  CapabilityResolutionError,
  type ComplyOptions,
  type ComplianceResult,
  type ComplianceTrack,
  type TrackResult,
  type AdvisoryObservation,
  type SampleBrief,
  type TestOptions,
  type AgentCapabilities,
} from '@adcp/sdk/testing';
import { REQUEST_SIGNING_PROBE_TASK } from '@adcp/sdk/testing/storyboard/request-signing';
import { getCachedComplianceStoryboardById } from '../../compliance/storyboard-cache.js';
import {
  hostedComplianceTarget,
  hostedComplianceOptions,
  hostedComplianceOptionsForRecordedVersion,
  hostedAuthProbeTaskForProfile,
  hostedCapabilityRecoveryTargets,
  hostedComplianceTargetForAdcp3_0OnlyAgent,
  hostedStaticApiKeyForProfile,
  agentAdvertisesHostedComplianceTarget,
  badgeEligibleVersionsForGradedTarget,
  ADCP_3_0_ONLY_COMPLIANCE_LINE,
  selectCanonicalHostedComplianceTargetForProfile,
  selectHostedComplianceTargetForProfile,
  withHostedComplianceRunOptions,
  withHostedTestOptions,
  type HostedComplianceTarget,
} from '../../services/hosted-compliance-version.js';
import {
  complianceDirToleratingForwardIntroducedSpecialisms,
  declaredSpecialismsNotApplicableForTarget,
  isForwardIntroducedSpecialism,
} from '../../compliance/forward-introduced-specialisms.js';
import {
  classifyComplianceStep,
  isCapabilityGatedPhase,
  isNonGatingOptionalPhaseStep,
  isRunnerOwnedGap,
  NOT_APPLICABLE_WITHOUT_CONTRACT,
  runnerCapabilitiesFromProvenance,
  type RunnerCapabilities,
  type StepDisposition,
} from '../../compliance/step-disposition.js';
import {
  complianceDirWith3_0GovernanceScoping,
  HOSTED_3_0_GOVERNANCE_POLICY,
} from '../../compliance/hosted-3-0-governance.js';
import { v4ReadinessReportForComplianceResult } from '../../compliance/v4-readiness.js';
import {
  BADGE_WITHHELD_NEEDS_CREDENTIALS_MESSAGE,
  hasCredentialSkippedStep,
  isAuthRefusedAnonymousRun,
  NEEDS_CREDENTIALS_HEADLINE,
  NEEDS_CREDENTIALS_NOTICE_CODE,
} from '../../compliance/auth-refusal.js';
import { createLogger } from '../../logger.js';
import { withSdkSafeTransport, type SdkTransportOptions } from '../../utils/sdk-safe-fetch.js';
import { createHostedRouteStoryboard } from '../../compliance/hosted-route-storyboard.js';
import {
  HOSTED_RUN_FIXTURE_TEST_KIT_ID,
  withHostedRunFixtureTestKit,
} from '../../compliance/hosted-run-test-kit.js';
import { getTestKit, getTestKitForStoryboard } from '../../services/storyboards.js';
import { redactHostedGovernanceSecrets } from '../../compliance/hosted-multi-agent-routing.js';

import type {
  TrackSummaryEntry,
  OverallRunStatus,
  RecordComplianceRunInput,
  StoryboardStatusEntry,
  StoryboardVerdictContributor,
  StoryboardVerdictExplanation,
  StepDiagnosticEntry,
  LifecycleStage,
  TriggeredBy,
  NoticeEntry,
} from '../../db/compliance-db.js';

const logger = createLogger('addie-compliance-testing');
export const HOSTED_TARGET_DISCOVERY_TIMEOUT_MS = 30_000;

// Hosted compliance calls untrusted agents. The SDK's processing of a
// multi-megabyte reply can need gigabytes of native memory, so one oversized
// response would take down the worker running every agent's heartbeat.
// Bounding each reply turns it into a failed step for that agent instead.
export const HOSTED_COMPLIANCE_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function withHostedComplianceTransport<T extends object>(options: T) {
  const transport = (options as { transport?: SdkTransportOptions }).transport;
  return withSdkSafeTransport({
    ...options,
    transport: {
      ...transport,
      maxResponseBytes: transport?.maxResponseBytes ?? HOSTED_COMPLIANCE_MAX_RESPONSE_BYTES,
    },
  });
}

/** Pin selected targets; bootstrap discovery must not inherit the SDK's version. */
export function hostedCapabilityDiscoveryOptions(
  options: TestOptions,
  target?: HostedComplianceTarget,
): TestOptions {
  return withHostedComplianceTransport(target
    ? withHostedTestOptions({ ...options, versionEnvelope: 'auto' }, target)
    : { ...options, adcpVersion: undefined, versionEnvelope: 'major-only' });
}

export interface ComplianceTargetSelection {
  target: HostedComplianceTarget;
  confirmed: boolean;
  source: 'live' | 'stored' | 'explicit' | 'default';
  supportedVersions?: readonly string[];
  /**
   * Live evidence that the agent serves only AdCP 3.0: it answered capability
   * discovery as an AdCP 3 agent without `adcp.supported_versions`, and the
   * release-precision re-probes for every newer hosted line did not confirm
   * one. The target is the 3.0 line and `supportedVersions` stays unset,
   * because the agent never listed any.
   */
  adcp3_0Only?: true;
}

/** The capability fields target selection reads from a discovery or run profile. */
type ObservedCapabilityProfile = {
  adcp_supported_versions?: readonly string[];
  adcp_major_versions?: readonly number[];
  adcp_version?: string;
  capabilities_probe_error?: string;
};

export const UNRESOLVED_COMPLIANCE_TARGET_MESSAGE =
  'Could not determine a compatible compliance target from live capabilities or compliance history.';

export function hasTrustworthyComplianceTarget(selection: ComplianceTargetSelection): boolean {
  return selection.source !== 'default';
}

/**
 * Pre-discovery or a stored profile may choose a safe target for a diagnostic
 * attempt, but the profile observed by that attempt is newer evidence. Refuse
 * to publish if the agent no longer advertises the automatically selected target.
 */
export function selectedComplianceTargetMatchesObservedProfile(
  selection: ComplianceTargetSelection,
  profile?: ObservedCapabilityProfile,
): boolean {
  // Explicit diagnostics keep their caller-selected target semantics. For
  // automatically selected targets, the completed run is newer evidence than
  // either pre-discovery or history and must still advertise that target.
  if (selection.source !== 'stored' && selection.source !== 'live') return true;
  // A 3.0-only agent never lists supported versions. The run still matches
  // when the agent again answered as AdCP 3 without them; if it now lists a
  // range, that range must include the 3.0 target like any other selection.
  if (selection.adcp3_0Only && answeredAsAdcp3WithoutSupportedVersions(profile)) return true;
  return agentAdvertisesHostedComplianceTarget(
    profile?.adcp_supported_versions,
    selection.target,
  );
}

function abortReason(signal: AbortSignal, fallback: string): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(fallback);
}

function combineAbortSignals(signals: readonly AbortSignal[]): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const handlers = new Map<AbortSignal, () => void>();

  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    const handler = () => controller.abort(signal.reason);
    handlers.set(signal, handler);
    signal.addEventListener('abort', handler, { once: true });
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      for (const [signal, handler] of handlers) {
        signal.removeEventListener('abort', handler);
      }
    },
  };
}

function discoveryOptions(
  options: ComplyOptions,
  deadlineSignal: AbortSignal,
): ComplyOptions {
  const withoutFullRunTimeout = { ...options };
  delete withoutFullRunTimeout.timeout_ms;

  const safeOptions = withHostedComplianceTransport({
    ...withoutFullRunTimeout,
    signal: deadlineSignal,
  });
  const safeFetch = safeOptions.transport.fetchFn;

  return {
    ...safeOptions,
    transport: {
      ...safeOptions.transport,
      // The SDK currently omits TestOptions.signal from its second capability
      // tool call. Compose the deadline at the hosted fetch boundary as well so
      // every discovery request is cancelled when the outer deadline fires.
      fetchFn: async (input, init) => {
        const request = new Request(input, init);
        const combined = combineAbortSignals([request.signal, deadlineSignal]);
        try {
          return await safeFetch(request, { signal: combined.signal });
        } finally {
          combined.cleanup();
        }
      },
    },
  };
}

async function withDiscoveryDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let removeCallerAbort: (() => void) | undefined;
  let removeDeadlineAbort: (() => void) | undefined;

  try {
    if (callerSignal?.aborted) {
      controller.abort(callerSignal.reason);
    } else if (callerSignal) {
      const onCallerAbort = () => controller.abort(callerSignal.reason);
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      removeCallerAbort = () => callerSignal.removeEventListener('abort', onCallerAbort);
    }

    timeout = setTimeout(() => {
      controller.abort(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const aborted = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) {
        reject(abortReason(controller.signal, `${label} aborted`));
        return;
      }
      const onDeadlineAbort = () => reject(abortReason(controller.signal, `${label} aborted`));
      controller.signal.addEventListener('abort', onDeadlineAbort, { once: true });
      removeDeadlineAbort = () => controller.signal.removeEventListener('abort', onDeadlineAbort);
    });

    return await Promise.race([
      run(controller.signal),
      aborted,
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
    removeCallerAbort?.();
    removeDeadlineAbort?.();
  }
}

function discoverCapabilitiesWithDeadline(agentUrl: string, options: ComplyOptions) {
  return withDiscoveryDeadline(
    signal => testCapabilityDiscovery(agentUrl, discoveryOptions(options, signal)),
    options.signal,
    HOSTED_TARGET_DISCOVERY_TIMEOUT_MS,
    'Hosted capability pre-discovery',
  );
}

// ── Re-exports ────────────────────────────────────────────────────

export { setAgentTesterLogger };
export { SAMPLE_BRIEFS, getBriefsByVertical };
export type {
  ComplyOptions,
  ComplianceResult,
  ComplianceTrack,
  TrackResult,
  AdvisoryObservation,
  SampleBrief,
};

async function hostedAuthDefaultsForRun(
  agentUrl: string,
  options: ComplyOptions,
  target: HostedComplianceTarget,
): Promise<{ probeTask?: string; apiKey?: string }> {
  const hasOperatorTransportAuth = options.auth?.type === 'bearer' || options.auth?.type === 'basic';
  const shouldInferStaticFixture =
    !hasOperatorTransportAuth && !options.test_kit?.auth?.api_key && !options.test_kit?.auth?.basic;
  if (options.test_kit?.auth?.probe_task && !shouldInferStaticFixture) {
    return { probeTask: options.test_kit.auth.probe_task };
  }

  try {
    const discovery = await discoverCapabilitiesWithDeadline(agentUrl, withHostedTestOptions(options, target));
    const apiKey = shouldInferStaticFixture
      ? hostedStaticApiKeyForProfile(discovery.profile)
      : undefined;
    return {
      probeTask: options.test_kit?.auth?.probe_task ?? hostedAuthProbeTaskForProfile(discovery.profile),
      ...(apiKey ? { apiKey } : {}),
    };
  } catch (err) {
    logger.warn({ err, agentUrl }, 'Could not pre-discover hosted auth defaults; using default probe task only');
    return {};
  }
}

export async function comply(
  agentUrl: string,
  options: ComplyOptions,
  target: HostedComplianceTarget,
): Promise<ComplianceResult> {
  const safeOptions = withHostedComplianceTransport(options);
  const authDefaults = await hostedAuthDefaultsForRun(agentUrl, safeOptions, target);
  // Per-storyboard routing (@adcp/sdk ComplyOptions.routeStoryboard): the
  // multi-agent governance storyboards (#7758) and live-mode test-kit
  // storyboards (#7772). A caller-supplied hook wins so tests can inject one.
  // Credentials minted for routed runs are collected and scrubbed from the
  // result before anyone stores, renders, or logs it.
  const mintedSecrets = new Set<string>();
  const routeStoryboard = options.routeStoryboard ?? createHostedRouteStoryboard({
    ...(options.auth && { auth: options.auth }),
    ...(options.protocol && { protocol: options.protocol }),
    resolveTestKit: storyboardId => getTestKitForStoryboard(storyboardId, hostedComplianceOptions(target)),
    secrets: mintedSecrets,
  });
  // Current 3.1 grading treats outbound webhook coverage as conditional. The
  // public receiver is opt-in while the versioned mandatory profile is being
  // prepared; if ingress is unavailable, retain the current grading contract
  // and log the platform gap rather than attributing it to the seller.
  let receiverLease: Awaited<ReturnType<typeof createHostedWebhookReceiverLease>> | undefined;
  if (process.env.HOSTED_COMPLIANCE_WEBHOOK_RECEIVER_ENABLED === 'true' && !safeOptions.webhook_receiver) {
    try {
      receiverLease = await createHostedWebhookReceiverLease();
    } catch (error) {
      logger.warn({ err: error, agentUrl }, 'Hosted webhook receiver unavailable; webhook storyboards may be not applicable');
    }
  }
  let governanceOverlayComplianceDir: string | undefined;
  const runComply = async (complianceDir?: string, timeoutMs?: number) => {
    // Compose with the forward-specialism retry's cache as well, so a retry
    // cannot restore the unclaimed 3.0 governance scenarios (#8363).
    governanceOverlayComplianceDir = await complianceDirWith3_0GovernanceScoping(
      target, complianceDir ?? safeOptions.complianceDir ?? target.complianceDir,
    );
    const effectiveComplianceDir = governanceOverlayComplianceDir ?? complianceDir;
    return sdkComply(
      agentUrl,
      withHostedComplianceTransport(
        // The hosted credential in the run-level kit stops the SDK loading
        // each storyboard's declared kit, so carry the bundle kit's fixtures
        // in it (#8882). A caller-supplied kit stays authoritative.
        withHostedRunFixtureTestKit(
          withHostedComplianceRunOptions({
            ...safeOptions,
            routeStoryboard,
            ...(receiverLease ? { webhook_receiver: receiverLease.options } : {}),
            ...(effectiveComplianceDir ? { complianceDir: effectiveComplianceDir } : {}),
            ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
          }, target, authDefaults.probeTask, authDefaults.apiKey),
          () => (options.test_kit === undefined
            ? getTestKit(HOSTED_RUN_FIXTURE_TEST_KIT_ID, hostedComplianceOptions(target))
            : undefined),
        ),
      ),
    );
  };
  const runStartedAt = Date.now();
  let overlayComplianceDir: string | undefined;
  let rawResult: ComplianceResult;
  try {
    try {
      rawResult = await runComply();
    } catch (error) {
      // Capability resolution fails closed on a declared specialism with no
      // bundle in the target cache, before any storyboard runs. When AdCP only
      // introduced that specialism after the graded release there is nothing
      // to grade and nothing the seller can fix, so re-resolve against an
      // overlay that knows about it and grade the rest of the run (#8269).
      // Any other unknown id, including one a later release removed, keeps the
      // existing fail-closed behaviour: the retry is never attempted, or (for
      // a mixed declaration) throws again on the id that is still unknown.
      overlayComplianceDir = await complianceDirToleratingUnknownSpecialism(error, target);
      if (!overlayComplianceDir) throw error;
      logger.warn(
        { agentUrl, version: target.version, err: error },
        'Grading run against an overlay that treats specialisms introduced after the release as not applicable',
      );
      // The SDK restarts its own budget clock, so hand the retry what is left
      // of the caller's. The first attempt dies at resolution, before any
      // storyboard, so this normally costs one capability probe.
      rawResult = await runComply(
        overlayComplianceDir,
        safeOptions.timeout_ms === undefined
          ? undefined
          : Math.max(1, safeOptions.timeout_ms - (Date.now() - runStartedAt)),
      );
    }
  } finally {
    await receiverLease?.release();
  }
  // An agent that echoes a newer release in the target's major has its
  // capabilities validated against that release by the SDK, using the hosted
  // roots withHostedComplianceOptions supplies (servedReleaseSchemaRoots).
  const result = normalizeStoryboardVerdicts(redactHostedGovernanceSecrets(rawResult, mintedSecrets));
  result.adcp_version ??= target.version;
  const notApplicableSpecialisms = markSpecialismsNotApplicableForTarget(result, target);
  if (overlayComplianceDir) restoreReleasedComplianceDirInFixCommands(result, overlayComplianceDir, target);
  if (governanceOverlayComplianceDir) {
    restoreReleasedComplianceDirInFixCommands(result, governanceOverlayComplianceDir, target);
  }
  const provenance = complianceRunProvenance(result, options, overlayComplianceDir ? notApplicableSpecialisms : undefined);
  if (governanceOverlayComplianceDir) provenance.grading_policy_version = HOSTED_3_0_GOVERNANCE_POLICY;
  // Recorded so grading can tell a gap the runner caused from one the seller
  // can close (adcp#9357).
  provenance.runner_capabilities = {
    webhook_receiver: receiverLease !== undefined || safeOptions.webhook_receiver !== undefined,
    contracts: [...(safeOptions.contracts ?? [])],
  };
  (result as ComplianceResult & { hosted_provenance: ComplianceRunProvenance }).hosted_provenance =
    provenance;
  (result as ComplianceResult & { requested_compliance_target?: string }).requested_compliance_target = target.requested;
  return result;
}

/** Keep hosted pickers and recommendations on the same selection as grading. */
export async function resolveHostedStoryboardsForCapabilities(
  capabilities: AgentCapabilities,
  target: HostedComplianceTarget,
) {
  const options = hostedComplianceOptions(target);
  const resolveAgainst = async (complianceDir = target.complianceDir) => {
    const scopedDir = await complianceDirWith3_0GovernanceScoping(target, complianceDir);
    return resolveStoryboardsForCapabilities(capabilities, {
      ...options,
      complianceDir: scopedDir ?? complianceDir,
    });
  };
  try {
    return await resolveAgainst();
  } catch (error) {
    const overlayDir = await complianceDirToleratingUnknownSpecialism(error, target);
    if (!overlayDir) throw error;
    return resolveAgainst(overlayDir);
  }
}

/** Notice code for a declared specialism the graded release does not define. */
export const SPECIALISM_NOT_IN_RELEASE_NOTICE_CODE = 'specialism_not_in_compliance_release';

/**
 * The overlay cache to re-resolve against when `error` is capability
 * resolution rejecting a specialism AdCP introduced after the graded release.
 * `undefined` for every other fault, which keeps the run failing closed.
 */
export function complianceDirToleratingUnknownSpecialism(
  error: unknown,
  target: HostedComplianceTarget,
): Promise<string | undefined> {
  const info = classifyCapabilityResolutionError(error);
  if (info?.kind !== 'unknown_specialism' || !info.specialism) return Promise.resolve(undefined);
  // The classified id is agent-controlled. It only selects the overlay when it
  // matches a specialism our own compliance catalog says a later release
  // introduced, so an unrecognized or hostile id cannot silence grading.
  if (!isForwardIntroducedSpecialism(target.version, info.specialism)) return Promise.resolve(undefined);
  return complianceDirToleratingForwardIntroducedSpecialisms(target);
}

/**
 * Record declared specialisms the graded release does not define as not
 * applicable for this target, so the run shows a reason instead of a silent
 * gap. Deliberately not a pass: the release has no storyboards for them, so
 * they are dropped from the role rollup rather than credited (see
 * `deriveVerificationStatus`). Returns the ids, for the run's provenance.
 */
function markSpecialismsNotApplicableForTarget(
  result: ComplianceResult,
  target: HostedComplianceTarget,
): string[] {
  const version = result.adcp_version ?? target.version;
  const notApplicable = declaredSpecialismsNotApplicableForTarget(
    version,
    result.agent_profile?.specialisms,
  );
  if (notApplicable.length === 0) return notApplicable;

  for (const bundle of result.bundle_results ?? []) {
    // Only the empty bundle the overlay index produced. A specialism the cache
    // really does grade must keep whatever verdict its storyboards earned.
    if (bundle.kind === 'specialism' && bundle.storyboard_ids.length === 0 && notApplicable.includes(bundle.id)) {
      bundle.status = 'not_applicable';
    }
  }

  // Every id here matched our own compliance catalog, so the message
  // interpolates repo-controlled strings, not raw agent text.
  const message =
    `Declared specialisms not applicable to the AdCP ${version} compliance release: ` +
    `${notApplicable.join(', ')}. AdCP introduced them after this release, so they were not graded. ` +
    `Advertise a release that defines them in adcp.supported_versions to have them tested.`;

  result.observations ??= [];
  result.observations.push({
    category: 'tool_discovery',
    severity: 'info',
    message,
    evidence: { specialisms: notApplicable, compliance_version: version },
    source: { kind: 'profile', code: 'specialism-not-in-compliance-release' },
  });

  result.notices ??= [];
  result.notices.push({
    // Hosted-only notice code. recordComplianceRun stores notice codes
    // verbatim, and the public projection passes unknown codes through.
    severity: 'info',
    code: SPECIALISM_NOT_IN_RELEASE_NOTICE_CODE,
    message,
    storyboard_ids: [],
  } as unknown as ComplianceResult['notices'][number]);

  return notApplicable;
}

/**
 * Point re-run commands at the released bundle rather than the run-scoped
 * overlay. `fix_command` is meant to be copy-pasteable, and the overlay path
 * is a temp directory that will not exist for whoever reads the run.
 */
function restoreReleasedComplianceDirInFixCommands(
  result: ComplianceResult,
  overlayComplianceDir: string,
  target: HostedComplianceTarget,
): void {
  for (const failure of result.failures ?? []) {
    if (typeof failure.fix_command === 'string' && failure.fix_command.includes(overlayComplianceDir)) {
      failure.fix_command = failure.fix_command.split(overlayComplianceDir).join(target.complianceDir);
    }
  }
}

export async function classifyCapabilityResolutionErrorWithDeclaredProtocols(
  error: unknown,
  agentUrl: string,
  auth: ComplyOptions['auth'] | undefined,
  target: HostedComplianceTarget,
): Promise<CapabilityResolutionErrorInfo | undefined> {
  const initial = classifyCapabilityResolutionError(error);
  if (initial?.kind !== 'specialism_parent_protocol_missing') return initial;

  try {
    const caps = await discoverCapabilitiesWithDeadline(
      agentUrl,
      withHostedTestOptions({ ...(auth && { auth }) }, target),
    );
    return classifyCapabilityResolutionError(error, caps.profile?.supported_protocols ?? []) ?? initial;
  } catch (probeError) {
    logger.warn({ probeError, agentUrl }, 'Could not reprobe capabilities after capability-resolution error');
    return initial;
  }
}

export function loadComplianceIndex(target: HostedComplianceTarget, options: ComplyOptions = {}) {
  return sdkLoadComplianceIndex(
    withHostedComplianceTransport(withHostedComplianceRunOptions(options, target)),
  );
}

export function defaultComplianceTarget(): HostedComplianceTarget {
  return hostedComplianceTarget();
}

type CapabilityDiscoveryResult = Awaited<ReturnType<typeof testCapabilityDiscovery>>;

/**
 * The agent answered `get_adcp_capabilities` as an AdCP 3 agent but did not
 * list `adcp.supported_versions`. That is the 3.0 response shape, which a
 * dual 3.0/3.1+ agent legitimately returns for a major-only request.
 */
function answeredWithoutSupportedVersions(profile: ObservedCapabilityProfile | undefined): boolean {
  if (!profile || profile.capabilities_probe_error) return false;
  if (profile.adcp_supported_versions?.length) return false;
  return Boolean(profile.adcp_major_versions?.length || profile.adcp_version);
}

/**
 * As above, and the answer declared AdCP major version 3. The SDK sets
 * `adcp_major_versions` only from a response it recognised as an AdCP 3
 * `get_adcp_capabilities` result, so a dead, erroring or non-AdCP URL never
 * qualifies.
 */
function answeredAsAdcp3WithoutSupportedVersions(profile: ObservedCapabilityProfile | undefined): boolean {
  return answeredWithoutSupportedVersions(profile) && Boolean(profile?.adcp_major_versions?.includes(3));
}

type PinnedRediscovery =
  /** A pinned probe reported supported versions. */
  | { outcome: 'recovered'; discovery: CapabilityDiscoveryResult }
  /** Every pinned probe completed (answered or was rejected), and none reported supported versions. */
  | { outcome: 'not_confirmed' }
  /** A pinned probe threw (deadline or transport fault), so its line is unknown. */
  | { outcome: 'inconclusive' };

/**
 * Re-probe pinned to each hosted line, newest first, and return the first
 * discovery that reports supported versions. A failed or still version-less
 * probe moves on to the next line; caller cancellation is rethrown.
 */
async function rediscoverWithPinnedTargets(
  agentUrl: string,
  options: ComplyOptions,
): Promise<PinnedRediscovery> {
  let inconclusive = false;
  for (const target of hostedCapabilityRecoveryTargets()) {
    try {
      const discovery = await discoverCapabilitiesWithDeadline(
        agentUrl,
        hostedCapabilityDiscoveryOptions(options, target),
      );
      if (discovery.profile?.adcp_supported_versions?.length) {
        logger.info(
          {
            agentUrl,
            pinnedTarget: target.requested,
            supportedVersions: discovery.profile.adcp_supported_versions,
          },
          'Recovered supported versions with a pinned capability probe',
        );
        return { outcome: 'recovered', discovery };
      }
    } catch (err) {
      if (options.signal?.aborted) throw err;
      inconclusive = true;
      logger.warn({ err, agentUrl, pinnedTarget: target.requested }, 'Pinned capability re-probe failed');
    }
  }
  return { outcome: inconclusive ? 'inconclusive' : 'not_confirmed' };
}

export async function selectComplianceTargetForAgentSelection(
  agentUrl: string,
  options: ComplyOptions,
  fallback: HostedComplianceTarget = defaultComplianceTarget(),
  mode: 'preferred' | 'canonical' = 'preferred',
  seededSupportedVersions?: readonly string[],
): Promise<ComplianceTargetSelection> {
  const seededVersions = [...new Set(
    (seededSupportedVersions ?? []).map(version => version.trim()).filter(Boolean),
  )];
  const seededProfile = { adcp_supported_versions: seededVersions };
  const seededTarget = seededVersions.length > 0
    ? (mode === 'canonical'
        ? selectCanonicalHostedComplianceTargetForProfile(seededProfile, fallback)
        : selectHostedComplianceTargetForProfile(seededProfile, fallback))
    : undefined;
  const compatibleSeededTarget = seededTarget
    && agentAdvertisesHostedComplianceTarget(seededVersions, seededTarget)
    ? seededTarget
    : undefined;

  try {
    // The SDK's default pre-discovery target can be newer than the agent's
    // declared range. Pin a last-known compatible target when available so
    // the probe can recover the current profile instead of failing before it
    // gets a chance to report supported_versions.
    let discovery = await discoverCapabilitiesWithDeadline(
      agentUrl,
      hostedCapabilityDiscoveryOptions(options, compatibleSeededTarget),
    );
    if (!compatibleSeededTarget && answeredWithoutSupportedVersions(discovery.profile)) {
      // No history to pin to, and the major-only bootstrap got a 3.0-shaped
      // answer. Ask again at release precision so an agent that also serves
      // 3.1+ reports its range instead of being skipped indefinitely.
      const rediscovery = await rediscoverWithPinnedTargets(agentUrl, options);
      if (rediscovery.outcome === 'recovered') {
        discovery = rediscovery.discovery;
      } else if (
        rediscovery.outcome === 'not_confirmed'
        && seededVersions.length === 0
        && answeredAsAdcp3WithoutSupportedVersions(discovery.profile)
      ) {
        // The agent answered as AdCP 3, and no newer hosted line confirmed a
        // range at release precision: it serves only 3.0. Grade it on 3.0,
        // never on a newer line its answer did not claim. Stored versions
        // the probe could not use are left to the default path below.
        const target = hostedComplianceTargetForAdcp3_0OnlyAgent();
        logger.info(
          { agentUrl, selectedTarget: target.requested, selectedVersion: target.version },
          'Agent answered as AdCP 3 without supported versions at every hosted line; grading on 3.0',
        );
        return { target, confirmed: true, source: 'live', adcp3_0Only: true };
      }
    }
    const target = mode === 'canonical'
      ? selectCanonicalHostedComplianceTargetForProfile(discovery.profile, fallback)
      : selectHostedComplianceTargetForProfile(discovery.profile, fallback);
    const supportedVersions = discovery.profile?.adcp_supported_versions;
    if ((!supportedVersions || supportedVersions.length === 0) && compatibleSeededTarget) {
      logger.warn(
        { agentUrl, seededVersions, selectedTarget: compatibleSeededTarget.requested },
        'Live capability discovery returned no supported versions; using last-known compatible target',
      );
      return { target: compatibleSeededTarget, confirmed: false, source: 'stored' };
    }
    if (!agentAdvertisesHostedComplianceTarget(supportedVersions, target)) {
      logger.warn(
        { agentUrl, supportedVersions },
        'Could not match live profile to a hosted compliance target; using default fallback',
      );
      return { target: fallback, confirmed: false, source: 'default', supportedVersions };
    }
    return { target, confirmed: true, source: 'live', supportedVersions };
  } catch (err) {
    if (options.signal?.aborted) {
      throw abortReason(options.signal, 'Hosted compliance target pre-discovery aborted');
    }

    if (seededVersions.length > 0) {
      if (!compatibleSeededTarget) {
        logger.warn(
          { err, agentUrl, seededVersions },
          'Could not match last-known profile to a hosted compliance target; using default fallback',
        );
        return { target: fallback, confirmed: false, source: 'default' };
      }
      logger.warn(
        { err, agentUrl, seededVersions, selectedTarget: compatibleSeededTarget.requested },
        'Could not pre-discover hosted compliance target; using last-known profile',
      );
      // The stored profile is safe for choosing which grader to attempt, but
      // must not flow into badge eligibility. Only a profile observed during
      // the current run may support issuing or retaining public badges.
      return { target: compatibleSeededTarget, confirmed: false, source: 'stored' };
    }

    logger.warn({ err, agentUrl }, 'Could not pre-discover hosted compliance target; using default fallback');
    return { target: fallback, confirmed: false, source: 'default' };
  }
}

export async function selectComplianceTargetForAgent(
  agentUrl: string,
  options: ComplyOptions,
  fallback: HostedComplianceTarget = defaultComplianceTarget(),
  mode: 'preferred' | 'canonical' = 'preferred',
  seededSupportedVersions?: readonly string[],
): Promise<HostedComplianceTarget> {
  const selection = await selectComplianceTargetForAgentSelection(
    agentUrl,
    options,
    fallback,
    mode,
    seededSupportedVersions,
  );
  return selection.target;
}

/**
 * Whether a completed run is a trusted 3.0-only grade: target selection chose
 * the 3.0 line on live evidence that the agent serves only AdCP 3.0, and the
 * run itself again answered as AdCP 3 without supported versions. A run that
 * now lists versions is not one; its listed range decides instead. Neither a
 * default, stored nor explicit selection ever qualifies.
 */
export function isTrustedAdcp3_0OnlyGrade(
  selection: ComplianceTargetSelection,
  profile: ObservedCapabilityProfile | undefined,
): boolean {
  return selection.adcp3_0Only === true
    && selection.source === 'live'
    && selection.confirmed
    && selection.target.requested === ADCP_3_0_ONLY_COMPLIANCE_LINE
    && answeredAsAdcp3WithoutSupportedVersions(profile);
}

/**
 * Mark a trusted 3.0-only grade on the run's provenance before it is
 * recorded, so badge decisions made later from the stored run (a refresh that
 * resumes from its saved run) match the decision made from the live
 * selection. Returns whether the run is one.
 */
export function recordAdcp3_0OnlyGradeProvenance(
  dbInput: { provenance_json?: ComplianceRunProvenance | null },
  selection: ComplianceTargetSelection,
  profile: ObservedCapabilityProfile | undefined,
): boolean {
  if (!isTrustedAdcp3_0OnlyGrade(selection, profile)) return false;
  if (dbInput.provenance_json) {
    dbInput.provenance_json = { ...dbInput.provenance_json, adcp3_0_only: true };
  }
  return true;
}

export function badgeEligibleVersionsForTargetSelection(
  selection: ComplianceTargetSelection,
  profile?: ObservedCapabilityProfile,
): readonly string[] {
  if (!hasTrustworthyComplianceTarget(selection)) return [];
  return badgeEligibleVersionsForGradedTarget(
    selection.target,
    profile?.adcp_supported_versions ?? selection.supportedVersions,
    { adcp3_0Only: isTrustedAdcp3_0OnlyGrade(selection, profile) },
  );
}

// ── Capability-resolution error classification ───────────────────
//
// `@adcp/sdk`'s `resolveStoryboardsForCapabilities` fails closed with
// agent-config problems:
//   1. Declared specialism whose parent protocol isn't in supported_protocols.
//   2. Declared specialism whose bundle isn't in the local compliance cache.
//   3. Selected compliance cache version isn't in adcp.supported_versions.
// They surface through `comply()` and any caller that invokes the resolver
// directly. They are *agent-config* or target-selection faults (or, for #2, a
// stale local cache), not platform errors — callers should log at warn and
// return actionable coaching, not alarm on them as system failures.
//
// SDK 14 beta.15 exports CapabilityResolutionError (#734), so current errors
// are classified by class + code and use its structured specialism/protocol
// fields. Anchored message patterns remain only as a compatibility fallback
// for serialized/older-SDK errors and for unsupported-version detail, whose
// structured fields are tracked in adcontextprotocol/adcp-client#2754.
//
// Security notes:
//   - The captured groups echo agent-declared content. Regex is anchored at
//     start and the captures forbid newlines, quotes, and parens so a
//     hostile specialism id can't smuggle an injection payload through.
//   - Captures are length-capped at the regex level (further sanitized
//     through `sanitizeClassifiedValue`) so a multi-megabyte specialism
//     id can't balloon logs / DB rows / LLM context.
//   - For `parent_protocol_missing`, we additionally verify the extracted
//     parent against the local compliance index — the resolver only throws
//     this variant when the specialism IS in the index, so a mismatch means
//     the message was synthesised by the attacker. In that case we fall
//     through to `unknown_specialism` rather than trusting the field.

export type CapabilityResolutionErrorKind =
  | 'specialism_parent_protocol_missing'
  | 'unknown_specialism'
  | 'unsupported_adcp_version'
  | 'unrecognized_supported_protocol';

export interface CapabilityResolutionErrorInfo {
  kind: CapabilityResolutionErrorKind;
  specialism?: string;
  parentProtocol?: string;
  declaredProtocol?: string;
  expectedProtocol?: string;
  complianceVersion?: string;
  supportedVersions?: string[];
}

// Anchored at start of message. Specialism capture forbids `"\r\n` (ends the
// quoted token in the upstream string). Parent capture forbids `)\r\n`
// (ends the parenthesised aside). Hard length cap at 256 per capture.
const PARENT_PROTOCOL_MISSING_RE =
  /^Agent declared specialism "([^"\r\n]{1,256})" \(parent protocol: ([^)\r\n]{1,256})\) but did not include/;
const UNKNOWN_SPECIALISM_RE =
  /^Agent declared specialism "([^"\r\n]{1,256})" but no bundle exists/;
const UNSUPPORTED_ADCP_VERSION_RE =
  /^Compliance cache version ([^\s\r\n]{1,80}) is not supported by this seller\. Seller advertises adcp\.supported_versions \[([^\]\r\n]{0,512})\]\./;
const SAFE_VERSION_TOKEN_RE = /^[0-9A-Za-z.+_-]{1,40}$/;

// Strip control chars, backticks, and collapse whitespace on extracted
// values. Backticks would break markdown fences in Addie-facing output;
// control chars would break Slack notification rendering (via the DB
// `headline` → Slack DM title path in notifications/compliance.ts).
function sanitizeClassifiedValue(value: string, maxLen = 120): string {
  return value
    .replace(/[\r\n`\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function parseSupportedVersionList(value: string): string[] {
  return value
    .split(',')
    .map(part => {
      const cleaned = sanitizeClassifiedValue(part, 40);
      return SAFE_VERSION_TOKEN_RE.test(cleaned) ? cleaned : '';
    })
    .filter(Boolean);
}

function knownProtocolsFromIndex(): Set<string> {
  try {
    const index = loadComplianceIndex(defaultComplianceTarget());
    const protocols = new Set<string>();
    for (const protocol of index.specialisms.map(s => s.protocol).filter(Boolean)) {
      protocols.add(protocol);
      protocols.add(protocol.replace(/-/g, '_'));
    }
    for (const protocol of index.protocols?.map(p => p.id).filter(Boolean) ?? []) {
      protocols.add(protocol);
      protocols.add(protocol.replace(/-/g, '_'));
    }
    return protocols;
  } catch {
    // Cache unavailable — accept the extracted value without cross-check.
    // The anchored regex + sanitizer still bound what can reach downstream.
    return new Set();
  }
}

function nearMissProtocolDeclaration(
  parentProtocol: string,
  declaredProtocols: readonly unknown[] | undefined,
): { declaredProtocol: string; expectedProtocol: string } | undefined {
  if (!declaredProtocols?.length) return undefined;

  for (const raw of declaredProtocols) {
    if (typeof raw !== 'string') continue;
    const declaredProtocol = sanitizeClassifiedValue(raw, 80);
    if (!declaredProtocol || declaredProtocol === parentProtocol) continue;
    if (declaredProtocol.replace(/-/g, '_') === parentProtocol) {
      return { declaredProtocol, expectedProtocol: parentProtocol };
    }
  }

  return undefined;
}

export function classifyCapabilityResolutionError(
  err: unknown,
  declaredProtocols?: readonly unknown[],
): CapabilityResolutionErrorInfo | undefined {
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (!msg) return undefined;

  if (err instanceof CapabilityResolutionError) {
    if (err.code === 'unsupported_adcp_version') {
      const match = msg.match(UNSUPPORTED_ADCP_VERSION_RE);
      return {
        kind: 'unsupported_adcp_version',
        complianceVersion: match ? sanitizeClassifiedValue(match[1], 80) : undefined,
        supportedVersions: match ? parseSupportedVersionList(match[2]) : [],
      };
    }

    if (err.code === 'unknown_specialism') {
      return {
        kind: 'unknown_specialism',
        specialism: err.specialism ? sanitizeClassifiedValue(err.specialism) : undefined,
      };
    }

    if (err.code === 'specialism_parent_protocol_missing') {
      const specialism = err.specialism ? sanitizeClassifiedValue(err.specialism) : undefined;
      const parentProtocol = err.parentProtocol ? sanitizeClassifiedValue(err.parentProtocol) : undefined;
      if (!parentProtocol) return { kind: 'unknown_specialism', specialism };
      const nearMiss = nearMissProtocolDeclaration(parentProtocol, declaredProtocols);
      if (nearMiss) {
        return {
          kind: 'unrecognized_supported_protocol',
          specialism,
          parentProtocol,
          declaredProtocol: nearMiss.declaredProtocol,
          expectedProtocol: nearMiss.expectedProtocol,
        };
      }
      return {
        kind: 'specialism_parent_protocol_missing',
        specialism,
        parentProtocol,
      };
    }
  }

  const unsupportedVersionMatch = msg.match(UNSUPPORTED_ADCP_VERSION_RE);
  if (unsupportedVersionMatch) {
    return {
      kind: 'unsupported_adcp_version',
      complianceVersion: sanitizeClassifiedValue(unsupportedVersionMatch[1], 80),
      supportedVersions: parseSupportedVersionList(unsupportedVersionMatch[2]),
    };
  }

  const parentMatch = msg.match(PARENT_PROTOCOL_MISSING_RE);
  if (parentMatch) {
    const specialism = sanitizeClassifiedValue(parentMatch[1]);
    const parentProtocol = sanitizeClassifiedValue(parentMatch[2]);
    const nearMiss = nearMissProtocolDeclaration(parentProtocol, declaredProtocols);
    if (nearMiss) {
      return {
        kind: 'unrecognized_supported_protocol',
        specialism,
        parentProtocol,
        declaredProtocol: nearMiss.declaredProtocol,
        expectedProtocol: nearMiss.expectedProtocol,
      };
    }

    // Defense in depth: the upstream resolver only throws this variant when
    // the specialism exists in the local index, so its parent is a known
    // protocol. If the extracted parent isn't known, the attacker smuggled
    // the structure — fall through to `unknown_specialism`.
    const known = knownProtocolsFromIndex();
    if (known.size === 0 || known.has(parentProtocol)) {
      return {
        kind: 'specialism_parent_protocol_missing',
        specialism,
        parentProtocol,
      };
    }
    return { kind: 'unknown_specialism', specialism };
  }

  const unknownMatch = msg.match(UNKNOWN_SPECIALISM_RE);
  if (unknownMatch) {
    return {
      kind: 'unknown_specialism',
      specialism: sanitizeClassifiedValue(unknownMatch[1]),
    };
  }

  return undefined;
}

// ── Capability-resolution error presentation ────────────────────
//
// Central formatter so every caller (heartbeat, MCP tools, REST route) emits
// consistent prose and the three sinks (DB headline, LLM markdown, JSON
// response) get correctly-sanitized or correctly-fenced strings. Returning
// structured shapes rather than naked strings keeps the callers honest about
// which surface they're writing to.

export interface CapabilityResolutionErrorPresentation {
  /** Plain-text single-line headline. Safe for DB columns and Slack DM titles. */
  headline: string;
  /** Structured log fields for `logger.warn({...}, msg)`. */
  logMsg: string;
  logFields: Record<string, string>;
  /** Structured fields for REST JSON response bodies. */
  restBody: Record<string, string>;
}

export function presentCapabilityResolutionError(
  info: CapabilityResolutionErrorInfo,
): CapabilityResolutionErrorPresentation {
  const specialism = info.specialism ?? '';
  const parentProtocol = info.parentProtocol ?? '';
  const declaredProtocol = info.declaredProtocol ?? '';
  const expectedProtocol = info.expectedProtocol ?? '';
  const complianceVersion = info.complianceVersion ?? '';
  const supportedVersions = info.supportedVersions ?? [];
  const supportedVersionsText = supportedVersions.length > 0 ? supportedVersions.join(', ') : '(none advertised)';

  if (info.kind === 'specialism_parent_protocol_missing') {
    return {
      headline:
        `Agent capabilities misconfigured: specialism "${specialism}" requires ` +
        `"${parentProtocol}" in supported_protocols.`,
      logMsg: 'Agent declared specialism without its parent protocol',
      logFields: { specialism, parentProtocol },
      restBody: {
        error_kind: 'specialism_parent_protocol_missing',
        specialism,
        parent_protocol: parentProtocol,
      },
    };
  }

  if (info.kind === 'unsupported_adcp_version') {
    return {
      headline:
        `Agent does not support selected compliance cache "${complianceVersion}". ` +
        `Seller advertises adcp.supported_versions [${supportedVersionsText}].`,
      logMsg: 'Agent does not support selected compliance cache version',
      logFields: { complianceVersion, supportedVersions: supportedVersionsText },
      restBody: {
        error_kind: 'unsupported_adcp_version',
        compliance_version: complianceVersion,
        supported_versions: supportedVersionsText,
      },
    };
  }

  if (info.kind === 'unrecognized_supported_protocol') {
    return {
      headline:
        `Agent capabilities misconfigured: supported_protocols contains unrecognized ` +
        `"${declaredProtocol}"; use "${expectedProtocol}" for specialism "${specialism}".`,
      logMsg: 'Agent declared unrecognized supported_protocols value',
      logFields: { specialism, parentProtocol, declaredProtocol, expectedProtocol },
      restBody: {
        error_kind: 'unrecognized_supported_protocol',
        specialism,
        parent_protocol: parentProtocol,
        declared_protocol: declaredProtocol,
        expected_protocol: expectedProtocol,
      },
    };
  }

  // unknown_specialism
  return {
    headline:
      `Agent declared specialism "${specialism}" that isn't in the local compliance ` +
      `cache (cache may be stale or the id is unrecognized).`,
    logMsg: 'Agent declared unknown specialism',
    logFields: { specialism },
    restBody: {
      error_kind: 'unknown_specialism',
      specialism,
    },
  };
}

// ── DB Adapter ────────────────────────────────────────────────────

/**
 * Map the client's OverallStatus to the DB's OverallRunStatus.
 * The client has 'auth_required' and 'unreachable' which we map to 'failing'.
 */
function mapOverallStatus(status: string): OverallRunStatus {
  switch (status) {
    case 'passing': return 'passing';
    case 'partial': return 'partial';
    case 'failing':
    case 'auth_required':
    case 'unreachable':
    default:
      return 'failing';
  }
}

const pinnedStoryboardContexts = new WeakMap<ComplianceResult, Map<string, ReturnType<typeof getCachedComplianceStoryboardById>>>();

function pinnedStoryboard(result: ComplianceResult, storyboardId: string) {
  if (!result.adcp_version) return undefined;
  let context = pinnedStoryboardContexts.get(result);
  if (!context) {
    context = new Map();
    pinnedStoryboardContexts.set(result, context);
  }
  const key = `${result.adcp_version}:${storyboardId}`;
  if (!context.has(key)) {
    try {
      context.set(key, getCachedComplianceStoryboardById(storyboardId,
        hostedComplianceOptionsForRecordedVersion(result.adcp_version)));
    } catch {
      context.set(key, undefined);
    }
  }
  return context.get(key);
}

type RunStep = Parameters<typeof classifyComplianceStep>[0] & { step?: string };

/**
 * The pinned storyboard step a runner step came from, in the exact
 * version/phase. rc.33 drops step IDs, so permit only an unambiguous
 * title+task match. Never infer metadata from warning strings.
 */
function pinnedRunStep(result: ComplianceResult, scenario: string, step: RunStep) {
  if (!result.adcp_version) return undefined;
  const storyboardId = scenarioStoryboardIdForFallback(scenario);
  if (!storyboardId) return undefined;
  const phaseId = phaseIdFromScenario(scenario, storyboardId);
  const phase = pinnedStoryboard(result, storyboardId)?.phases.find(candidate => candidate.id === phaseId);
  const matches = phase?.steps.filter(candidate => step.step_id
    ? candidate.id === step.step_id
    : candidate.title === step.step && candidate.task === step.task) ?? [];
  return matches.length === 1 ? matches[0] : undefined;
}

/** The runner capabilities the hosted run recorded; undefined for results that predate them. */
function runCapabilities(result: ComplianceResult): RunnerCapabilities | undefined {
  return runnerCapabilitiesFromProvenance(
    (result as ComplianceResult & { hosted_provenance?: ComplianceRunProvenance }).hosted_provenance,
  );
}

function classifyRunStep(result: ComplianceResult, scenario: string, step: RunStep) {
  let optionalToolUnavailable = false;
  if (step.skipped && ['missing_tool', 'prerequisite_failed', 'missing_test_kit_contract'].includes(step.skip_reason ?? '') && result.adcp_version) {
    try {
      if (!scenarioStoryboardIdForFallback(scenario)) return classifyComplianceStep(step, scenario);
      const pinned = pinnedRunStep(result, scenario, step);
      if (step.skip_reason === 'missing_test_kit_contract' && pinned?.requires_contract) {
        // The storyboard's own disposition for a runner without the contract
        // (adcp#9357). A run that recorded the contract as configured is not
        // explained by its absence, so it stays a setup gap.
        if (NOT_APPLICABLE_WITHOUT_CONTRACT.has(pinned.requires_contract) &&
          !runCapabilities(result)?.contracts.includes(pinned.requires_contract)) {
          return 'not_applicable';
        }
        return 'setup_gap';
      }
      const requiredTool = pinned?.requires_tool;
      optionalToolUnavailable = typeof requiredTool === 'string' && Array.isArray(result.agent_profile?.tools) &&
        !result.agent_profile.tools.includes(requiredTool);
    } catch {
      // Missing pinned metadata cannot turn a production tool failure into N/A.
    }
  }
  if (optionalToolUnavailable) return 'not_applicable';
  if (step.skipped && step.skip_reason === 'prerequisite_failed' && followsFixtureAbort(result, scenario, step)) {
    return 'setup_gap';
  }
  return gradeOptionalPhaseStep(result, scenario, step, classifyComplianceStep(step, scenario, result));
}

/** The exact pinned storyboard phase a runner phase came from, if loadable. */
function pinnedRunPhase(result: ComplianceResult, scenario: string) {
  const storyboardId = scenarioStoryboardIdForFallback(scenario);
  const phaseId = phaseIdFromScenario(scenario, storyboardId);
  if (!storyboardId || !phaseId) return undefined;
  try {
    return pinnedStoryboard(result, storyboardId)?.phases.find(candidate => candidate.id === phaseId);
  } catch {
    return undefined;
  }
}

/**
 * Apply optional-phase semantics to a step's disposition. The runner's
 * `counts_toward_failure: false` marker is honoured unless the pinned phase is
 * capability-gated. Without the marker (the SDK's track projection drops it),
 * a failure or cascade skip is recovered as non_gating from the pinned
 * storyboard (isNonGatingOptionalPhaseStep). Without the exact pinned phase it
 * keeps counting.
 */
function gradeOptionalPhaseStep(
  result: ComplianceResult,
  scenario: string,
  step: RunStep,
  disposition: StepDisposition,
): StepDisposition {
  if (disposition === 'non_gating') {
    const phase = pinnedRunPhase(result, scenario);
    return phase && isCapabilityGatedPhase(phase) ? 'failed' : 'non_gating';
  }
  if (disposition !== 'failed' && disposition !== 'dependency_failed') return disposition;
  if (step.counts_toward_failure !== undefined) return disposition;
  const phase = pinnedRunPhase(result, scenario);
  if (!phase?.optional) return disposition;
  const phaseSteps = result.tracks.flatMap(track => track.scenarios)
    .find(candidate => candidate.scenario === scenario &&
      (candidate.steps as readonly unknown[] | undefined)?.includes(step))?.steps ?? [];
  return isNonGatingOptionalPhaseStep(step, { phase, phaseSteps }) ? 'non_gating' : disposition;
}

/**
 * fixture_unavailable is the SDK's whole-storyboard preflight abort. Once
 * emitted, subsequent legacy prerequisite_failed cascades in the same
 * storyboard did not exercise seller behavior.
 */
function followsFixtureAbort(result: ComplianceResult, scenario: string, step: object): boolean {
  const storyboardId = scenarioStoryboardIdForFallback(scenario);
  let fixtureAborted = false;
  for (const track of result.tracks) {
    for (const phase of track.scenarios) {
      if (scenarioStoryboardIdForFallback(phase.scenario) !== storyboardId) continue;
      for (const prior of phase.steps ?? []) {
        if (prior === step) return fixtureAborted;
        if (prior.skipped && prior.skip_reason === 'fixture_unavailable') fixtureAborted = true;
      }
    }
  }
  return false;
}

/**
 * A runner-owned fixture gap: the test kit could not build an input the
 * seller's contract requires, or a step cascaded from that abort.
 * runner-output-contract.yaml grades it not_applicable and calls it
 * runner-owned, so it is missing coverage, never a signal about the agent.
 */
function isRunnerFixtureGap(result: ComplianceResult, scenario: string, step: TrackStep): boolean {
  if (!step.skipped) return false;
  if (step.skip_reason === 'fixture_unavailable') return true;
  return step.skip_reason === 'prerequisite_failed' && followsFixtureAbort(result, scenario, step);
}

/**
 * A skip the hosted runner caused by not offering something on this run (see
 * isRunnerOwnedGap): no webhook receiver, or an unconfigured test-kit
 * contract. As a setup gap it never marks the seller's coverage incomplete and
 * never blocks promotion. A phase whose storyboard grades it not_applicable
 * without the contract (rate_limit_trip_runner) is still the runner's skip.
 * tracks_json reports either as has_runner_gap_skip (adcp#9357).
 */
function isRunnerOwnedRunGap(result: ComplianceResult, scenario: string, step: TrackStep): boolean {
  if (!step.skipped) return false;
  const disposition = classifyRunStep(result, scenario, step);
  if (disposition !== 'setup_gap' && disposition !== 'not_applicable') return false;
  let requiredContract: string | undefined;
  if (step.skip_reason === 'missing_test_kit_contract') {
    try {
      requiredContract = pinnedRunStep(result, scenario, step)?.requires_contract;
    } catch {
      // Without pinned metadata the contract is unknown, so the gap stays the seller's.
    }
  }
  return isRunnerOwnedGap(step, { runner: runCapabilities(result), requiredContract });
}

export function isNonExecutableCoverageGapScenario(scenario: {
  scenario?: unknown;
  steps?: Array<Parameters<typeof classifyComplianceStep>[0]>;
}): boolean {
  const steps = scenario.steps ?? [];
  const dispositions = steps.map(step => classifyComplianceStep(step, String(scenario.scenario ?? '')));
  if (steps.some(step => step.skipped && step.skip_reason === 'fixture_unavailable') &&
    !dispositions.some(d => d === 'failed' || d === 'dependency_failed')) return true;
  return steps.length > 0 && steps.every(step => {
    const disposition = classifyComplianceStep(step, String(scenario.scenario ?? ''));
    return disposition === 'not_applicable' || disposition === 'setup_gap';
  });
}

type TrackStep = NonNullable<TrackResult['scenarios'][number]['steps']>[number];

/**
 * Setup gaps that mark the seller's coverage incomplete. A runner-owned gap
 * (no receiver, unconfigured contract) is excluded: the seller cannot close it.
 */
function trackHasCoverageGapSkip(result: ComplianceResult, track: TrackResult): boolean {
  return track.scenarios.some(scenario => scenario.steps?.some(step =>
    classifyRunStep(result, String(scenario.scenario), step) === 'setup_gap' &&
    !isRunnerOwnedRunGap(result, String(scenario.scenario), step)));
}

/** Skips the hosted runner caused, reported to the owner as runner-side. */
function trackHasRunnerGapSkip(result: ComplianceResult, track: TrackResult): boolean {
  return track.scenarios.some(scenario => scenario.steps?.some(step =>
    isRunnerOwnedRunGap(result, String(scenario.scenario), step)));
}

/** Coverage gaps the runner did not cause, e.g. a missing comply_test_controller. */
function trackHasSellerCoverageGapSkip(result: ComplianceResult, track: TrackResult): boolean {
  return track.scenarios.some(scenario => scenario.steps?.some(step =>
    classifyRunStep(result, String(scenario.scenario), step) === 'setup_gap' &&
    !isRunnerFixtureGap(result, String(scenario.scenario), step) &&
    !isRunnerOwnedRunGap(result, String(scenario.scenario), step)));
}

/**
 * Mirrors the SDK's signingCoverage "graded" test over the projected probe
 * response (observation_data). An in-library self-check passes with status 0,
 * so a non-skipped probe alone is no proof the agent's verifier was reached.
 */
function probeReachedVerifier(step: TrackStep): boolean {
  const response = step.observation_data;
  return step.skipped !== true && typeof response?.status === 'number' && response.status > 0 &&
    response.probe_error !== true;
}

/**
 * The SDK's signingCoverageUnverified, narrowed to the transport gap: probes ran,
 * none reached the agent's verifier, and the run's transport could not carry
 * them. Nothing was graded, so the storyboard neither passes nor fails.
 */
function signingCoverageUnverified(steps: readonly TrackStep[]): boolean {
  const probes = steps.filter(step => step.task === REQUEST_SIGNING_PROBE_TASK);
  return probes.some(step => step.skipped && step.skip_reason === 'signing_transport_unavailable') &&
    !probes.some(probeReachedVerifier);
}

function trackHasUnverifiedSigningCoverage(track: TrackResult): boolean {
  const stepsByStoryboard = new Map<string, TrackStep[]>();
  for (const scenario of track.scenarios) {
    const id = scenarioStoryboardIdForFallback(scenario.scenario) ?? String(scenario.scenario);
    stepsByStoryboard.set(id, [...(stepsByStoryboard.get(id) ?? []), ...(scenario.steps ?? [])]);
  }
  return [...stepsByStoryboard.values()].some(signingCoverageUnverified);
}

function trackHasFixtureUnavailableSkip(track: TrackResult): boolean {
  return track.scenarios.some(scenario => scenario.steps?.some(step =>
    step.skipped && step.skip_reason === 'fixture_unavailable'));
}

const SKIP_REASON_KEY = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Count a track's skipped steps by reason, as the runner contract's
 * skipped_by_reason does for a run. The detailed SDK reason is kept because it
 * separates fixture_unavailable from capability_unsupported, which the
 * canonical not_applicable would merge. Only enum-shaped keys are stored.
 */
function trackSkippedByReason(track: TrackResult): Record<string, number> | undefined {
  const counts: Record<string, number> = {};
  for (const scenario of track.scenarios) {
    for (const step of scenario.steps ?? []) {
      if (step.skipped !== true) continue;
      const raw = step.skip_reason ?? (step as { skip?: { reason?: string } }).skip?.reason;
      const reason = typeof raw === 'string' && SKIP_REASON_KEY.test(raw) ? raw : 'other';
      counts[reason] = (counts[reason] ?? 0) + 1;
    }
  }
  return Object.keys(counts).length > 0 ? counts : undefined;
}

/** The runner's verdict_reason for a storyboard whose required steps need comply_test_controller. */
const CONTROLLER_PREREQUISITE_UNMET = 'controller_prerequisite_unmet';

/**
 * A step that ran nothing because the storyboard's controller preflight could
 * not seed it, or that the storyboard itself does not apply to this agent
 * (a capability-gated phase beside the controller cascade, adcp#9499).
 */
function isUngradedControllerPreflightStep(scenario: string, step: TrackStep): boolean {
  if (step.skipped !== true || step.passed !== true ||
    step.validations?.some(validation => validation.passed === false)) return false;
  return step.skip_reason === 'missing_test_controller' ||
    classifyComplianceStep(step, scenario) === 'not_applicable';
}

/**
 * The runner adds an empty failed /storyboard row when controller preflight
 * skipped the entire storyboard. That row describes missing coverage, not an
 * additional seller assertion: production endpoints MUST NOT expose
 * comply_test_controller. Recover only this structurally proven case: every
 * seed step skipped for the missing controller, and every other phase either
 * cascaded from it, was not applicable, or was skipped whole (a passed phase
 * with no steps). Other verdict reasons, executed checks and assertion
 * failures stay intact.
 */
function normalizeControllerPreflightGapVerdicts(result: ComplianceResult): ComplianceResult {
  // Never substitute a line alias or latest catalog for an exact run bundle.
  if (typeof result.adcp_version !== 'string' ||
    !/^[1-9][0-9]*\.[0-9]+\.[0-9]+(?:-(?:beta|rc)\.[0-9]+)?$/.test(result.adcp_version)) return result;
  type Scenario = TrackResult['scenarios'][number];
  const byStoryboard = new Map<string, Scenario[]>();
  for (const track of result.tracks) {
    for (const scenario of track.scenarios) {
      const id = scenarioStoryboardIdForFallback(scenario.scenario);
      if (!id) continue;
      const siblings = byStoryboard.get(id) ?? [];
      siblings.push(scenario);
      byStoryboard.set(id, siblings);
    }
  }
  const replacements = new Map<Scenario, Scenario>();
  for (const [id, scenarios] of byStoryboard) {
    const verdicts = scenarios.filter(scenario => scenario.scenario === `${id}/storyboard`);
    if (verdicts.length !== 1) continue;
    const verdict = verdicts[0];
    if (verdict.overall_passed !== false || !Array.isArray(verdict.steps) || verdict.steps.length !== 0) continue;
    // Older runners record no reason; any other recorded reason is not this gap.
    const verdictReason = (verdict as { verdict_reason?: unknown }).verdict_reason;
    if (verdictReason !== undefined && verdictReason !== CONTROLLER_PREREQUISITE_UNMET) continue;
    const storyboard = pinnedStoryboard(result, id);
    if (storyboard?.prerequisites?.controller_seeding !== true ||
      storyboard.phases.some(phase => phase.id === 'storyboard')) continue;
    const phases = scenarios.filter(scenario => scenario !== verdict);
    if (phases.length === 0 || phases.some(phase => phase.overall_passed !== true ||
      (phase.steps ?? []).some(step => !isUngradedControllerPreflightStep(String(phase.scenario), step)))) continue;
    const preflight = phases.find(phase => phase.scenario === `${id}/__controller_seeding__`);
    if (!preflight?.steps?.length || preflight.steps.some(step => step.task !== 'comply_test_controller' ||
      step.skip_reason !== 'missing_test_controller')) continue;
    if ((result.failures ?? []).some(failure => !failure.storyboard_id || failure.storyboard_id === id)) continue;
    const observations = [...(result.observations ?? []), ...result.tracks.flatMap(track => track.observations ?? [])];
    if (observations.some(observation => observation.source?.code === 'storyboard-assertion-failed' &&
      (!('storyboard_id' in observation.source) || !observation.source.storyboard_id ||
        observation.source.storyboard_id === id))) continue;
    const detail = 'Not tested: comply_test_controller is unavailable; required fixture state was not established.';
    // The replacement is a pass, so the runner's failing-verdict explanation
    // no longer describes it.
    const {
      verdict_reason: _verdictReason,
      verdict_detail: _verdictDetail,
      verdict_contributing: _verdictContributing,
      ...verdictRest
    } = verdict as Scenario & Record<'verdict_reason' | 'verdict_detail' | 'verdict_contributing', unknown>;
    replacements.set(verdict, {
      ...verdictRest,
      overall_passed: true,
      summary: detail,
      steps: [{
        step: 'Controller fixture setup unavailable',
        step_id: 'requirement_unmet:controller',
        task: 'comply_test_controller',
        passed: true,
        skipped: true,
        skip_reason: 'requirement_unmet',
        requirement: 'controller',
        duration_ms: 0,
        warnings: [detail],
      }],
    });
  }
  if (replacements.size === 0) return result;
  const normalized = {
    ...result,
    tracks: result.tracks.map(track => ({
      ...track,
      scenarios: track.scenarios.map(scenario => replacements.get(scenario) ?? scenario),
    })),
  };
  const context = pinnedStoryboardContexts.get(result);
  if (context) pinnedStoryboardContexts.set(normalized, context);
  return normalized;
}

/** Runner verdict reasons that mean only "nothing required ran". */
const NOTHING_EXECUTED = new Set(['no_executed_steps', 'required_phase_not_executed']);

/**
 * The runner fails a storyboard when no required step ran, even when every
 * step was skipped because it does not apply: a capability-gated phase beside a
 * step whose `requires_tool` the agent does not advertise. It reports that as an
 * empty failed /storyboard row, which would read as a 0/1 failure. Drop the row
 * only when every step is not_applicable and nothing else failed, so the
 * storyboard grades untested.
 */
function dropNotApplicableStoryboardVerdicts(result: ComplianceResult): ComplianceResult {
  const dropped = new Set<TrackResult['scenarios'][number]>();
  const scenarios = (result.tracks ?? []).flatMap(track => track.scenarios);
  for (const verdict of scenarios) {
    const id = scenarioStoryboardIdForFallback(verdict.scenario);
    if (!id || verdict.scenario !== `${id}/storyboard` || verdict.overall_passed !== false ||
      !Array.isArray(verdict.steps) || verdict.steps.length !== 0) continue;
    const reason = (verdict as { verdict_reason?: unknown }).verdict_reason;
    if (typeof reason !== 'string' || !NOTHING_EXECUTED.has(reason)) continue;
    const phases = scenarios.filter(scenario =>
      scenario !== verdict && scenarioStoryboardIdForFallback(scenario.scenario) === id);
    if (phases.length === 0 || phases.some(phase => phase.overall_passed !== true || !phase.steps?.length ||
      phase.steps.some(step => classifyRunStep(result, String(phase.scenario), step) !== 'not_applicable'))) continue;
    if ((result.failures ?? []).some(failure => !failure.storyboard_id || failure.storyboard_id === id)) continue;
    const observations = [...(result.observations ?? []), ...result.tracks.flatMap(track => track.observations ?? [])];
    if (observations.some(observation => observation.source?.code === 'storyboard-assertion-failed' &&
      (!('storyboard_id' in observation.source) || !observation.source.storyboard_id ||
        observation.source.storyboard_id === id))) continue;
    dropped.add(verdict);
  }
  if (dropped.size === 0) return result;
  const normalized = {
    ...result,
    tracks: result.tracks.map(track => ({
      ...track,
      scenarios: track.scenarios.filter(scenario => !dropped.has(scenario)),
    })),
  };
  const context = pinnedStoryboardContexts.get(result);
  if (context) pinnedStoryboardContexts.set(normalized, context);
  return normalized;
}

function normalizeStoryboardVerdicts(result: ComplianceResult): ComplianceResult {
  return dropNotApplicableStoryboardVerdicts(normalizeControllerPreflightGapVerdicts(result));
}

/** Reconcile SDK aggregates with the same structural policy as storyboard rows. */
function normalizeGradedTracks(result: ComplianceResult): ComplianceResult {
  result = normalizeStoryboardVerdicts(result);
  const tracks = result.tracks.map(track => {
    // Preserve legacy phase-only results, including their failure verdicts.
    if (!track.scenarios.some(scenario => scenario.steps?.length)) return track;
    const phases = track.scenarios.map(scenario => {
      // Beside step results, a passed phase without steps is one the runner
      // skipped whole (skip_if, an unsatisfied fixture). Nothing ran, so on
      // its own it does not make the track pass (adcp#9499). Beside a failure
      // it still keeps the track partial, as before.
      if (!scenario.steps?.length) return {
        scenario,
        dispositions: scenario.overall_passed ? [] : ['failed'],
        isStepLessPass: scenario.overall_passed === true,
      };
      const dispositions = scenario.steps.map(step => classifyRunStep(result, String(scenario.scenario), step));
      const hasFailure = dispositions.some(d => d === 'failed' || d === 'dependency_failed');
      const fixtureAborted = scenario.steps.some(step => step.skipped && step.skip_reason === 'fixture_unavailable');
      // A non_gating step is neither a pass nor a failure for the track status
      // below, but its phase still did not pass: tracks_json passed_count keeps
      // it visible.
      const hasNonGatingFailure = dispositions.includes('non_gating');
      return {
        scenario: { ...scenario, overall_passed: !hasFailure && !hasNonGatingFailure },
        dispositions: fixtureAborted && !hasFailure ? [] : dispositions,
        isStepLessPass: false,
      };
    });
    const scenarios = phases.map(phase => phase.scenario);
    const gradedSteps = phases.flatMap(phase => phase.dispositions);
    const hasPassed = gradedSteps.includes('passed');
    const hasStepLessPass = phases.some(phase => phase.isStepLessPass);
    const hasFailed = gradedSteps.some(d => d === 'failed' || d === 'dependency_failed') ||
      [...(track.observations ?? []), ...(result.observations ?? []).filter(observation => observation.track === track.track)]
        .some(observation => observation.source?.code === 'storyboard-assertion-failed');
    // Unverified signing ranks below failures and above everything else, as in
    // the SDK's computeTrackStatus: it is neither a pass nor a skip.
    const status: TrackResult['status'] = hasFailed ? hasPassed || hasStepLessPass ? 'partial' : 'fail'
      : trackHasUnverifiedSigningCoverage(track) ? 'partial'
      : !hasPassed ? 'skip' : track.status === 'silent' ? 'silent' : 'pass';
    if (status === track.status && scenarios.every((scenario, index) =>
      scenario.overall_passed === track.scenarios[index].overall_passed)) return track;
    return { ...track, scenarios, status };
  });
  if (tracks.every((track, index) => track === result.tracks[index])) return result;
  const tracksPassed = tracks.filter(t => t.status === 'pass' || t.status === 'silent').length;
  const tracksFailed = tracks.filter(t => t.status === 'fail').length;
  const tracksPartial = tracks.filter(t => t.status === 'partial').length;
  const terminalFailure = result.overall_status === 'auth_required' || result.overall_status === 'unreachable';
  const normalized = {
    ...result, tracks,
    overall_status: terminalFailure ? result.overall_status
      : tracksFailed > 0 ? 'failing' : tracksPartial > 0 || tracksPassed === 0 ? 'partial' : 'passing',
    summary: { ...result.summary, tracks_passed: tracksPassed, tracks_failed: tracksFailed,
      tracks_partial: tracksPartial, tracks_skipped: tracks.filter(t => t.status === 'skip').length },
  } satisfies ComplianceResult;
  const context = pinnedStoryboardContexts.get(result);
  if (context) pinnedStoryboardContexts.set(normalized, context);
  return normalized;
}

/**
 * Derive the effective overall status and track counters from a ComplianceResult.
 *
 * The SDK reports overall_status='partial' when every track returns 'silent' (all
 * scenarios passed with no advisory observations — the best possible outcome).
 * 'partial' maps to ComplianceStatus='degraded', which is wrong for a fully-clean
 * run. When all active (non-skip) tracks are 'pass' or 'silent', override to
 * 'passing' and recompute track counters so DB records stay consistent.
 */
function effectiveRunStatus(result: ComplianceResult): {
  overall_status: OverallRunStatus;
  tracks_passed: number;
  tracks_failed: number;
  tracks_partial: number;
} {
  const activeTracks = result.tracks.filter((t: TrackResult) => t.status !== 'skip');
  // Only a *track-level* skip (status === 'skip') counts as a coverage gap that
  // blocks promotion. Step-level skips inside an active (pass/silent) track —
  // e.g. a signals-only agent skipping controller-gated media-buy pagination
  // storyboards with `missing_test_controller` — are expected and must not
  // degrade an otherwise all-pass run (#5429, regression of #5328).
  //
  // A runner fixture gap (fixture_unavailable and its cascade) never blocks
  // promotion: it is the test kit's missing coverage, not the agent's
  // (adcp-client#3596). tracks_json keeps it visible through
  // has_coverage_gap_skip and skipped_by_reason. Neither does a runner-owned
  // gap such as a missing webhook receiver (adcp#9357), which tracks_json
  // reports as has_runner_gap_skip.
  const hasFixtureUnavailable = result.tracks.some(trackHasFixtureUnavailableSkip);
  const hasCoverageGapSkip = result.tracks
    .filter((track: TrackResult) => track.status === 'skip')
    .some(track => trackHasSellerCoverageGapSkip(result, track));
  const hasGenuineFailure = activeTracks.some((track: TrackResult) => track.status === 'fail') ||
    result.overall_status === 'failing' ||
    result.overall_status === 'auth_required' ||
    result.overall_status === 'unreachable';
  if (hasGenuineFailure) {
    return {
      overall_status: mapOverallStatus(result.overall_status),
      tracks_passed: result.summary.tracks_passed,
      tracks_failed: result.summary.tracks_failed,
      tracks_partial: result.summary.tracks_partial,
    };
  }
  if (
    !hasCoverageGapSkip &&
    activeTracks.length > 0 &&
    activeTracks.every((t: TrackResult) => t.status === 'pass' || t.status === 'silent')
  ) {
    return {
      overall_status: 'passing',
      tracks_passed: activeTracks.length,
      tracks_failed: 0,
      tracks_partial: 0,
    };
  }
  // Without passing behavior to stand on, a fixture gap is still not a pass:
  // nothing it skipped was verified.
  if (hasFixtureUnavailable) {
    return {
      overall_status: 'partial',
      tracks_passed: result.summary.tracks_passed,
      tracks_failed: result.summary.tracks_failed,
      tracks_partial: result.summary.tracks_partial,
    };
  }
  return {
    overall_status: mapOverallStatus(result.overall_status),
    tracks_passed: result.summary.tracks_passed,
    tracks_failed: result.summary.tracks_failed,
    tracks_partial: result.summary.tracks_partial,
  };
}

// ── Storyboard Status Derivation ─────────────────────────────────

/**
 * Derive per-storyboard pass/fail from a compliance result.
 *
 * `comply()` emits one `TestResult` per *phase* of each storyboard it ran,
 * keyed `<storyboard_id>/<phase_id>` in `result.tracks[].scenarios[].scenario`
 * (see `@adcp/sdk` `compliance/storyboard-tracks.ts`). We group those by
 * storyboard id and roll step-level pass counts up from each phase's
 * `steps` array — which is what `agent_storyboard_status.steps_passed/total`
 * record.
 *
 * Modes:
 *   - heartbeat path (no `storyboardIds`): emit an entry for every storyboard
 *     the SDK actually produced data for.
 *   - explicit-IDs path (`storyboardIds` non-empty): emit one entry per id,
 *     with `status='untested'` for any id the SDK didn't run.
 *
 * `steps_passed` / `steps_total` reflect what the SDK reported for that
 * storyboard in this run. Two storyboards (or the same storyboard across
 * different runs) may count steps differently: most rows are real step
 * counts; rows where the SDK emitted phases without per-step data fall back
 * to phase-level counts. The values are meaningful within a single row
 * (passed/total ratio, status derivation) but should not be compared across
 * rows without checking which mode produced them.
 */
export function deriveStoryboardStatuses(
  result: ComplianceResult,
  storyboardIds?: string[],
): StoryboardStatusEntry[] {
  result = normalizeStoryboardVerdicts(result);
  interface FirstFailure {
    stepId: string | null;
    title: string | null;
    task: string | null;
    message: string | null;
  }
  interface Aggregate {
    stepsPassed: number;
    stepsTotal: number;
    stepLessPhasesPassed: number;
    stepLessPhasesTotal: number;
    controllerSkipped: number;
    fixtureUnavailable: boolean;
    steps: TrackStep[];
    failureCount: number;
    skippedCount: number;
    firstFailure: FirstFailure | null;
    verdictExplanation: StoryboardVerdictExplanation | null;
  }
  const perStoryboard = new Map<string, Aggregate>();
  // Storyboard IDs can contain slashes (e.g. media_buy_seller/available_actions).
  // The last component is the phase ID, matching the SDK projection.
  const tracks = result.tracks ?? [];

  for (const track of tracks) {
    for (const s of track.scenarios) {
      const sepIdx = typeof s.scenario === 'string' ? s.scenario.lastIndexOf('/') : -1;
      if (sepIdx <= 0) continue; // skip legacy bare-name scenarios (no longer emitted by storyboard-driven comply())
      const sbId = s.scenario.slice(0, sepIdx);
      let agg = perStoryboard.get(sbId);
      if (!agg) {
        agg = {
          stepsPassed: 0,
          stepsTotal: 0,
          stepLessPhasesPassed: 0,
          stepLessPhasesTotal: 0,
          controllerSkipped: 0,
          fixtureUnavailable: false,
          steps: [],
          failureCount: 0,
          skippedCount: 0,
          firstFailure: null,
          verdictExplanation: null,
        };
        perStoryboard.set(sbId, agg);
      }

      // Roll per-step results up from the phase. Some SDK paths emit a phase
      // without a `steps` array (e.g. resource-resolution failures); we then
      // fall back to phase-level counts for that phase so mixed runs do not
      // discard resource-resolution failures when other phases have steps.
      if (!Array.isArray(s.steps) || s.steps.length === 0) {
        agg.stepLessPhasesTotal++;
        if (s.overall_passed) {
          agg.stepLessPhasesPassed++;
        } else {
          agg.failureCount++;
          if (!agg.firstFailure) agg.firstFailure = summarizeStoryboardPhaseFailure(s, sbId);
          // The synthetic `<id>/storyboard` scenario carries the runner's
          // reason for a storyboard-level verdict (adcp#8576).
          agg.verdictExplanation ??= extractStoryboardVerdictExplanation(s);
        }
        continue;
      }
      agg.steps.push(...s.steps);
      for (const step of s.steps) {
        const disposition = classifyRunStep(result, String(s.scenario), step);
        // A failure or cascade skip the runner does not count (optional
        // phase) is neither passed nor in the total; step_diagnostics still
        // store the failure.
        if (disposition === 'not_applicable' || disposition === 'non_gating') continue;
        if (disposition === 'setup_gap') {
          agg.controllerSkipped++;
          if (step.skip_reason === 'fixture_unavailable') agg.fixtureUnavailable = true;
          continue;
        }
        agg.stepsTotal++;
        if (disposition === 'passed') {
          agg.stepsPassed++;
        } else if (disposition === 'dependency_failed') {
          agg.skippedCount++;
        } else {
          agg.failureCount++;
          if (!agg.firstFailure) agg.firstFailure = summarizeStoryboardStepFailure(step);
        }
      }
    }
  }

  for (const observation of result.observations ?? []) {
    if (observation.source?.code !== 'storyboard-assertion-failed') continue;
    const id = 'storyboard_id' in observation.source ? observation.source.storyboard_id : undefined;
    if (!id || tracks.some(track => track.scenarios.some(scenario => scenario.scenario === `${id}/storyboard`))) continue;
    const agg = perStoryboard.get(id);
    if (agg) {
      agg.failureCount++;
      agg.stepsTotal++;
    }
  }

  // Decide which storyboard ids to emit entries for.
  const hasExplicitIds = !!storyboardIds && storyboardIds.length > 0;
  const toEmit = hasExplicitIds ? storyboardIds! : Array.from(perStoryboard.keys());

  const entries: StoryboardStatusEntry[] = [];
  for (const sbId of toEmit) {
    const agg = perStoryboard.get(sbId);
    if (!agg) {
      // Explicit id requested but the runner didn't produce data for it.
      if (hasExplicitIds) {
        entries.push({ storyboard_id: sbId, status: 'untested', steps_passed: 0, steps_total: 0 });
      }
      continue;
    }

    // Fixture availability is a whole-storyboard preflight disposition. The
    // producer step that captured the format may already have passed, but that
    // partial execution is not evidence that the seller behavior was tested.
    // Likewise a passed capability probe in front of request-signing vectors
    // that never reached the agent's verifier. Setup gaps with no graded step
    // are untested too, even beside a phase the runner skipped whole: that
    // phase passes with no steps, so it is no evidence (adcp#9499).
    const onlySetupGaps = agg.controllerSkipped > 0 && agg.stepsTotal === 0;
    const untestedSubject = agg.fixtureUnavailable || signingCoverageUnverified(agg.steps) || onlySetupGaps;
    if (untestedSubject && agg.failureCount === 0 && agg.skippedCount === 0) {
      entries.push({
        storyboard_id: sbId,
        status: 'untested',
        steps_passed: 0,
        steps_total: 0,
      });
      continue;
    }

    const passed = agg.stepsPassed + agg.stepLessPhasesPassed;
    const executableTotal = agg.stepsTotal + agg.stepLessPhasesTotal;
    // Controller-only gaps are selected coverage gaps, not failed seller
    // assertions. Keep them visible via tracks_json.has_coverage_gap_skip,
    // but do not put them in the storyboard pass denominator. Otherwise a
    // storyboard like stale_response_advisory becomes partial even though its
    // only executable non-controller phase passed.
    const total = executableTotal;

    let status: StoryboardStatusEntry['status'];
    if (total === 0) {
      status = 'untested';
    } else if (passed === total) {
      status = 'passing';
    } else if (passed === 0) {
      status = 'failing';
    } else {
      status = 'partial';
    }

    const entry: StoryboardStatusEntry = {
      storyboard_id: sbId,
      status,
      steps_passed: passed,
      steps_total: total,
    };
    if (agg.failureCount > 0 || agg.skippedCount > 0) {
      entry.failure_count = agg.failureCount;
      entry.skipped_count = agg.skippedCount;
    }
    if (agg.firstFailure) {
      entry.first_failed_step_id = agg.firstFailure.stepId;
      entry.first_failed_step_title = agg.firstFailure.title;
      entry.first_failed_step_task = agg.firstFailure.task;
      entry.first_failure_message = agg.firstFailure.message;
    }
    if (agg.verdictExplanation) entry.verdict_explanation = agg.verdictExplanation;
    entries.push(entry);
  }

  return entries;
}

function summarizeStoryboardStepFailure(step: {
  step?: unknown;
  step_id?: unknown;
  task?: unknown;
  error?: unknown;
  details?: unknown;
  warnings?: unknown;
  skip_reason?: unknown;
}): {
  stepId: string | null;
  title: string | null;
  task: string | null;
  message: string | null;
} {
  const title = firstString(step.step) ?? null;
  const stepId = firstString(step.step_id, title ? slugifyStepId(title) : undefined) ?? null;
  const task = firstString(step.task) ?? null;
  const warnings = Array.isArray(step.warnings)
    ? step.warnings.find((w): w is string => typeof w === 'string' && w.trim().length > 0)
    : undefined;
  const rawMessage = firstString(step.error, step.details, warnings, step.skip_reason);
  const message = redactDiagnosticText(rawMessage) ?? null;
  return { stepId, title, task, message };
}

const VERDICT_CONTRIBUTOR_LIMIT = 10;
const VERDICT_TEXT_LIMIT = 600;

function verdictText(value: unknown, limit: number): string | null {
  const redacted = redactDiagnosticText(value);
  if (redacted === undefined) return null;
  const trimmed = redacted.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}...` : trimmed;
}

function verdictCode(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z][a-z0-9_:.-]{0,79}$/i.test(value) ? value : null;
}

/**
 * Read the runner's storyboard-level verdict explanation from a synthetic
 * `<storyboard_id>/storyboard` scenario (`@adcp/sdk` `verdict_reason`,
 * `verdict_detail`, `verdict_contributing`; adcp#8576). Older runners emit
 * none, so every field is read defensively. Free text is redacted and capped;
 * identifiers and codes keep a strict shape.
 */
export function extractStoryboardVerdictExplanation(scenario: unknown): StoryboardVerdictExplanation | null {
  if (!scenario || typeof scenario !== 'object') return null;
  const record = scenario as Record<string, unknown>;
  const reason = verdictCode(record.verdict_reason);
  if (!reason) return null;
  const rows = Array.isArray(record.verdict_contributing) ? record.verdict_contributing : [];
  const contributing: StoryboardVerdictContributor[] = rows
    .filter((row): row is Record<string, unknown> => !!row && typeof row === 'object' && !Array.isArray(row))
    .slice(0, VERDICT_CONTRIBUTOR_LIMIT)
    .map(row => ({
      kind: verdictCode(row.kind),
      id: verdictText(row.id, 200),
      reason: verdictCode(row.reason),
      status: verdictCode(row.status),
      phase_id: verdictText(row.phase_id, 200),
      pass_index: typeof row.pass_index === 'number' && Number.isInteger(row.pass_index) ? row.pass_index : null,
      skip_reason: verdictCode(row.skip_reason),
      requirement: verdictCode(row.requirement),
      message: verdictText(row.message, VERDICT_TEXT_LIMIT),
    }));
  return {
    reason,
    detail: verdictText(record.verdict_detail, VERDICT_TEXT_LIMIT),
    contributing,
  };
}

function summarizeStoryboardPhaseFailure(
  phase: {
    scenario?: unknown;
    summary?: unknown;
    error?: unknown;
    details?: unknown;
  },
  storyboardId?: string,
): {
  stepId: string | null;
  title: string | null;
  task: string | null;
  message: string | null;
} {
  const phaseId = firstString(phaseIdFromScenario(phase.scenario, storyboardId), storyboardId, phase.scenario, 'phase') ?? 'phase';
  const rawMessage = firstString(
    phase.error,
    phase.details,
    phase.summary,
    'Phase failed before step results were captured',
  );
  return {
    stepId: phaseId,
    title: phaseId,
    task: null,
    message: redactDiagnosticText(rawMessage) ?? null,
  };
}

// ── Verification Status Derivation ───────────────────────────────

import { isStableSpecialism } from '../../services/adcp-taxonomy.js';
import type { BadgeRole } from '../../db/compliance-db.js';

/**
 * AAO Verified badge roles map to AdCP protocols that have shipped
 * specialism storyboards and a corresponding DB CHECK constraint
 * (see migration 453_agent_verification_badges.sql). Newer protocols
 * like `measurement` will be added once their storyboards ship.
 */
export type { BadgeRole };

/**
 * Specialism metadata: parent protocol + root storyboard ID
 * (the `id:` field in static/compliance/source/specialisms/{specialism}/index.yaml).
 *
 * The agent declares specialisms in get_adcp_capabilities; the compliance runner
 * reports pass/fail keyed by storyboard_id. This table connects the two.
 *
 * TODO(adcp-client#553): once @adcp/client exposes specialism results directly,
 * drop the storyboard_id lookup and trust the runner output.
 */
interface SpecialismInfo {
  protocol: BadgeRole;
  storyboard_id: string;
}

const SPECIALISM_CATALOG: Record<string, SpecialismInfo> = {
  // media-buy
  'audience-sync': { protocol: 'media-buy', storyboard_id: 'audience_sync' },
  'sales-broadcast-tv': { protocol: 'media-buy', storyboard_id: 'sales_broadcast_tv' },
  'sales-catalog-driven': { protocol: 'media-buy', storyboard_id: 'sales_catalog_driven' },
  'sales-dooh': { protocol: 'media-buy', storyboard_id: 'sales_dooh' },
  'sales-fixed-rate': { protocol: 'media-buy', storyboard_id: 'sales_fixed_rate' },
  'sales-guaranteed': { protocol: 'media-buy', storyboard_id: 'sales_guaranteed' },
  'sales-non-guaranteed': { protocol: 'media-buy', storyboard_id: 'sales_non_guaranteed' },
  'sales-proposal-mode': { protocol: 'media-buy', storyboard_id: 'sales_proposal_mode' },
  'sales-social': { protocol: 'media-buy', storyboard_id: 'sales_social' },
  'signed-requests': { protocol: 'media-buy', storyboard_id: 'signed_requests' },
  'governance-aware-seller': { protocol: 'media-buy', storyboard_id: 'governance_aware_seller' },
  // creative
  'creative-ad-server': { protocol: 'creative', storyboard_id: 'creative_ad_server' },
  'creative-generative': { protocol: 'creative', storyboard_id: 'creative_generative' },
  'creative-template': { protocol: 'creative', storyboard_id: 'creative_template' },
  // signals
  'signal-marketplace': { protocol: 'signals', storyboard_id: 'signal_marketplace' },
  'signal-owned': { protocol: 'signals', storyboard_id: 'signal_owned' },
  // governance
  'collection-lists': { protocol: 'governance', storyboard_id: 'collection_lists' },
  'content-standards': { protocol: 'governance', storyboard_id: 'content_standards' },
  'governance-delivery-monitor': { protocol: 'governance', storyboard_id: 'governance_delivery_monitor' },
  'governance-spend-authority': { protocol: 'governance', storyboard_id: 'governance_spend_authority' },
  'property-lists': { protocol: 'governance', storyboard_id: 'property_lists' },
  // brand
  'brand-rights': { protocol: 'brand', storyboard_id: 'brand_rights' },
};

/**
 * Version of the machine-readable badge eligibility criteria exposed by the
 * registry compliance endpoint. Bump whenever blocker vocabulary or
 * evaluation semantics change.
 */
export const ELIGIBILITY_CRITERIA_VERSION = '2026-08' as const;

export type PublicEligibilityBlockerCode =
  | 'no_declared_specialisms'
  | 'storyboards_failing'
  | 'storyboards_partial'
  | 'storyboards_untested';

export interface PublicComplianceEligibility {
  criteria_version: typeof ELIGIBILITY_CRITERIA_VERSION;
  blockers: Array<{ code: 'no_declared_specialisms' }>;
  roles: Partial<Record<BadgeRole, {
    eligible: boolean;
    blockers: Array<{ code: Exclude<PublicEligibilityBlockerCode, 'no_declared_specialisms'> }>;
  }>>;
}

interface EligibilityStoryboardStatusEntry {
  storyboard_id: string;
  status: string;
  steps_total: number;
}

/**
 * Declared specialisms the release behind `gradedComplianceVersion` can
 * actually grade. Specialisms AdCP introduced later have no bundle in that
 * release, so a badge derived from it must neither credit nor blame them
 * (#8269). With no version the full declared list is returned, preserving the
 * historical behaviour for callers that cannot name the graded release.
 */
function specialismsGradableAtRelease(
  declaredSpecialisms: string[],
  gradedComplianceVersion?: string | null,
): string[] {
  if (!gradedComplianceVersion) return declaredSpecialisms;
  const notApplicable = new Set(
    declaredSpecialismsNotApplicableForTarget(gradedComplianceVersion, declaredSpecialisms),
  );
  return notApplicable.size === 0
    ? declaredSpecialisms
    : declaredSpecialisms.filter(specialism => !notApplicable.has(specialism));
}

/** The storyboard whose result is a specialism's badge evidence, if the catalog knows it. */
export function storyboardIdForSpecialism(specialism: string): string | undefined {
  return SPECIALISM_CATALOG[specialism]?.storyboard_id;
}

/**
 * Project public, remediation-oriented badge blockers from the raw latest-run
 * storyboard rows. This is intentionally independent from
 * deriveVerificationStatus: badge issuance keeps its existing partial/failing
 * collapse, while this projection preserves each public blocker bucket.
 */
export function derivePublicComplianceEligibility(
  declaredSpecialisms: string[],
  storyboardStatuses: EligibilityStoryboardStatusEntry[],
  gradedComplianceVersion?: string | null,
): PublicComplianceEligibility {
  const statusMap = new Map(storyboardStatuses.map(status => [status.storyboard_id, status]));
  const specialismsByRole = new Map<BadgeRole, string[]>();
  const gradableSpecialisms = specialismsGradableAtRelease(declaredSpecialisms, gradedComplianceVersion);

  for (const specialism of gradableSpecialisms.filter(isStableSpecialism)) {
    const info = SPECIALISM_CATALOG[specialism];
    if (!info) continue;
    const roleSpecialisms = specialismsByRole.get(info.protocol) ?? [];
    roleSpecialisms.push(specialism);
    specialismsByRole.set(info.protocol, roleSpecialisms);
  }
  const blockers: PublicComplianceEligibility['blockers'] = specialismsByRole.size === 0
    ? [{ code: 'no_declared_specialisms' }]
    : [];

  const roles: PublicComplianceEligibility['roles'] = {};
  for (const [role, specialisms] of specialismsByRole) {
    const roleBlockers = new Set<Exclude<PublicEligibilityBlockerCode, 'no_declared_specialisms'>>();
    for (const specialism of specialisms) {
      const storyboardId = SPECIALISM_CATALOG[specialism]?.storyboard_id;
      const status = storyboardId ? statusMap.get(storyboardId) : undefined;
      if (!status || status.steps_total === 0 || status.status === 'untested') {
        roleBlockers.add('storyboards_untested');
      } else if (status.status === 'partial') {
        roleBlockers.add('storyboards_partial');
      } else if (status.status === 'failing') {
        roleBlockers.add('storyboards_failing');
      } else if (status.status !== 'passing') {
        // Fail closed if a future or malformed status reaches this projection.
        roleBlockers.add('storyboards_untested');
      }
    }
    roles[role] = {
      eligible: roleBlockers.size === 0,
      blockers: (['storyboards_failing', 'storyboards_partial', 'storyboards_untested'] as const)
        .filter(code => roleBlockers.has(code))
        .map(code => ({ code })),
    };
  }

  return {
    criteria_version: ELIGIBILITY_CRITERIA_VERSION,
    blockers,
    roles,
  };
}

export interface VerificationResult {
  verified: boolean;
  roles: Array<{
    role: BadgeRole;
    verified: boolean;
    specialisms: string[];
    passing: string[];
    failing: string[];
    untested: string[];
  }>;
}

export type SpecialismStatus = 'passing' | 'failing' | 'untested' | 'unknown' | 'not_applicable';

/**
 * Map declared specialisms to per-specialism pass/fail/untested status by
 * looking up each specialism's storyboard in the latest run's storyboard
 * statuses. Used by the dashboard to mark which declared specialisms are
 * the cause of a `failing` overall status without forcing the user to
 * cross-reference the storyboard track pills.
 *
 * `unknown` is returned for specialisms not in `SPECIALISM_CATALOG` (e.g.
 * preview-status specialisms that the agent declared but the catalog
 * doesn't recognize as stable).
 *
 * `not_applicable` is returned when `gradedComplianceVersion` is supplied and
 * AdCP introduced the specialism after that release: the run could not grade
 * it, and saying "untested" or "unknown" would read as the agent's fault.
 */
export function computeSpecialismStatus(
  declaredSpecialisms: string[],
  storyboardStatuses: StoryboardStatusEntry[],
  gradedComplianceVersion?: string | null,
): Record<string, SpecialismStatus> {
  const statusMap = new Map<string, StoryboardStatusEntry>();
  for (const entry of storyboardStatuses) {
    statusMap.set(entry.storyboard_id, entry);
  }
  const notApplicable = new Set(
    gradedComplianceVersion
      ? declaredSpecialismsNotApplicableForTarget(gradedComplianceVersion, declaredSpecialisms)
      : [],
  );

  const result: Record<string, SpecialismStatus> = {};
  for (const specialism of declaredSpecialisms) {
    const info = SPECIALISM_CATALOG[specialism];
    const sbStatus = info ? statusMap.get(info.storyboard_id) : undefined;
    // Only when this release produced no evidence. A storyboard row from an
    // earlier run on a release that does define the specialism is real
    // evidence and keeps its own verdict.
    if (notApplicable.has(specialism) && (!sbStatus || sbStatus.steps_total === 0)) {
      result[specialism] = 'not_applicable';
      continue;
    }
    if (!info) {
      result[specialism] = 'unknown';
      continue;
    }
    if (!sbStatus) {
      result[specialism] = 'untested';
      continue;
    }
    if (sbStatus.steps_total === 0) {
      result[specialism] = 'untested';
    } else if (sbStatus.status === 'passing') {
      result[specialism] = 'passing';
    } else if (sbStatus.status === 'failing' || sbStatus.status === 'partial') {
      result[specialism] = 'failing';
    } else {
      result[specialism] = 'untested';
    }
  }
  return result;
}

/**
 * Determine which badge roles an agent qualifies for based on its
 * declared specialisms and their pass/fail status.
 *
 * An agent earns a role badge when ALL declared specialisms that
 * roll up to that domain are passing. Specialisms come from the
 * agent's get_adcp_capabilities response (specialisms field).
 *
 * `gradedComplianceVersion` (an exact bundle version or a badge line alias)
 * drops specialisms AdCP introduced after that release from the rollup. A
 * release that does not define a specialism can neither pass nor fail it, and
 * the resulting badge lists only the specialisms it actually graded.
 */
export function deriveVerificationStatus(
  declaredSpecialisms: string[],
  storyboardStatuses: StoryboardStatusEntry[],
  gradedComplianceVersion?: string | null,
): VerificationResult {
  if (declaredSpecialisms.length === 0) {
    return { verified: false, roles: [] };
  }

  const statusMap = new Map<string, StoryboardStatusEntry>();
  for (const entry of storyboardStatuses) {
    statusMap.set(entry.storyboard_id, entry);
  }

  // Preview specialisms are tested but don't count toward stable badge issuance.
  // They'll be reported separately once the compliance runner emits preview results.
  const stableSpecialisms = specialismsGradableAtRelease(declaredSpecialisms, gradedComplianceVersion)
    .filter(isStableSpecialism);

  // Group declared specialisms by the protocol they roll up to
  const protocolSpecialisms = new Map<BadgeRole, string[]>();
  for (const specialism of stableSpecialisms) {
    const info = SPECIALISM_CATALOG[specialism];
    if (!info) continue;
    const existing = protocolSpecialisms.get(info.protocol) || [];
    existing.push(specialism);
    protocolSpecialisms.set(info.protocol, existing);
  }

  const roles: VerificationResult['roles'] = [];
  for (const [role, specialisms] of protocolSpecialisms) {
    const passing: string[] = [];
    const failing: string[] = [];
    const untested: string[] = [];
    for (const specialism of specialisms) {
      const info = SPECIALISM_CATALOG[specialism];
      const status = info ? statusMap.get(info.storyboard_id) : undefined;
      if (status?.steps_total === 0) {
        untested.push(specialism);
      } else if (status?.status === 'passing') {
        passing.push(specialism);
      } else {
        failing.push(specialism);
      }
    }
    roles.push({
      role,
      verified: failing.length === 0 && untested.length === 0 && passing.length > 0,
      specialisms,
      passing,
      failing,
      untested,
    });
  }

  const verified = roles.some(r => r.verified);
  return { verified, roles };
}

// ── DB Adapter ────────────────────────────────────────────────────

/**
 * How the hosted runner authenticated a run. `credentialed` is true when it
 * sent any credential: owner auth resolved from a member profile or agent
 * context, or auth supplied with the request. Callers that cannot say leave
 * it out, and the run is graded as before.
 */
export interface ComplianceRunAuthContext {
  credentialed: boolean;
}

/**
 * Convert a ComplianceResult from @adcp/sdk into the shape expected
 * by ComplianceDatabase.recordComplianceRun().
 *
 * An anonymous run the agent refused (compliance/auth-refusal.ts) is recorded
 * as not graded: audit evidence with the per-step diagnostics kept, a
 * needs-credentials headline and notice, and `not_graded_reason` so
 * recordComplianceRun publishes the card as not graded instead of failing.
 *
 * A graded run that skipped any step for lack of a credential is recorded
 * with a badge-withheld `needs_credentials` notice instead: it publishes its
 * grade as usual, but no badge path awards, renews or upgrades a badge from
 * it (badgeWithheldReasonForRun).
 */
export function complianceResultToDbInput(
  result: ComplianceResult,
  agentUrl: string,
  lifecycleStage: LifecycleStage,
  triggeredBy: TriggeredBy = 'manual',
  storyboardIds?: string[],
  runAuth?: ComplianceRunAuthContext,
): RecordComplianceRunInput {
  const gradedResult = normalizeGradedTracks(result);
  const selectedStoryboardIds = storyboardIds?.length ? storyboardIds
    : result.bundle_results?.length
      ? [...new Set(result.bundle_results.flatMap(bundle => bundle.storyboard_ids))].sort()
      : undefined;
  const tracksJson: TrackSummaryEntry[] = gradedResult.tracks.map((t: TrackResult) => {
    const skippedByReason = trackSkippedByReason(t);
    return {
      track: t.track,
      status: t.status,
      scenario_count: t.scenarios.length,
      passed_count: t.scenarios.filter((s: { overall_passed: boolean }) => s.overall_passed).length,
      duration_ms: t.duration_ms,
      has_coverage_gap_skip: trackHasCoverageGapSkip(gradedResult, t),
      ...(trackHasRunnerGapSkip(gradedResult, t) && { has_runner_gap_skip: true }),
      ...(skippedByReason && { skipped_by_reason: skippedByReason }),
    };
  });

  const { overall_status, tracks_passed, tracks_failed, tracks_partial } = effectiveRunStatus(gradedResult);
  const resultWithCompatibleNotices = result as unknown as {
    notices?: NoticeEntry[] | null;
    summary?: { notices?: NoticeEntry[] | null };
  };
  // Current SDK results expose notices at the top level. Preserve an explicit
  // empty top-level array so a clean run clears any older advisory state; only
  // payloads that omit the field entirely fall back to the legacy summary
  // location.
  const runnerNotices = resultWithCompatibleNotices.notices !== undefined
    ? resultWithCompatibleNotices.notices
    : resultWithCompatibleNotices.summary?.notices ?? null;
  // Full-suite runs only: a targeted rerun is already audit-only and never
  // publishes the card.
  const needsCredentials = runAuth !== undefined && !storyboardIds?.length &&
    isAuthRefusedAnonymousRun(result, runAuth);
  // Newer SDKs emit their own needs_credentials notice (adcp-client#4067). On
  // a run published as not graded, the hosted notice replaces it with the
  // not-graded headline; on a graded run that skipped any step for lack of a
  // credential, with the badge-withheld message. Either keeps the storyboards
  // the SDK named, so the stored run carries one notice per code.
  const hostedNeedsCredentialsMessage = needsCredentials
    ? NEEDS_CREDENTIALS_HEADLINE
    : hasCredentialSkippedStep(result) ? BADGE_WITHHELD_NEEDS_CREDENTIALS_MESSAGE : undefined;
  const sdkNeedsCredentialsNotice = runnerNotices?.find(notice => notice.code === NEEDS_CREDENTIALS_NOTICE_CODE);
  const sdkStoryboardIds = sdkNeedsCredentialsNotice?.storyboard_ids;
  const notices = hostedNeedsCredentialsMessage
    ? [...(runnerNotices ?? []).filter(notice => notice !== sdkNeedsCredentialsNotice), {
        severity: 'warning',
        code: NEEDS_CREDENTIALS_NOTICE_CODE,
        message: hostedNeedsCredentialsMessage,
        ...(Array.isArray(sdkStoryboardIds) && sdkStoryboardIds.length > 0 && { storyboard_ids: sdkStoryboardIds }),
      }]
    : runnerNotices;

  return {
    agent_url: agentUrl,
    requested_compliance_target: (result as ComplianceResult & { requested_compliance_target?: string })
      .requested_compliance_target ?? null,
    adcp_version: result.adcp_version ?? null,
    runner_capability_version: result.summary.runner_capability_version ?? null,
    lifecycle_stage: lifecycleStage,
    overall_status,
    headline: needsCredentials ? NEEDS_CREDENTIALS_HEADLINE : result.summary.headline,
    total_duration_ms: result.total_duration_ms,
    tracks_json: tracksJson,
    tracks_passed,
    tracks_failed,
    tracks_skipped: gradedResult.summary.tracks_skipped,
    tracks_partial,
    agent_profile_json: result.agent_profile,
    observations_json: result.observations,
    triggered_by: triggeredBy,
    provenance_json: redactForDiagnostics(
      (result as ComplianceResult & { hosted_provenance?: ComplianceRunProvenance }).hosted_provenance ?? complianceRunProvenance(result),
    ) as ComplianceRunProvenance,
    completeness: result.completeness ?? 'complete',
    // An anonymous run the agent refused is not authoritative, like the SDK's
    // run-level auth_required: it sets no failure timestamp, earns no badge,
    // and the heartbeat backs off instead of advancing its cadence.
    is_authoritative: result.completeness !== 'timed_out' && result.overall_status !== 'auth_required' &&
      !storyboardIds?.length && !needsCredentials,
    ...(needsCredentials && { not_graded_reason: 'needs_credentials' as const }),
    storyboard_statuses: deriveStoryboardStatuses(result, selectedStoryboardIds),
    replace_storyboard_statuses: !storyboardIds?.length,
    step_diagnostics: extractFailingStepDiagnostics(result),
    // Unknown fields, codes, and severities are stored verbatim for forward
    // compatibility with newer runner contracts.
    notices_json: notices,
    // Advisory AdCP 4.0 readiness (adcp#8332). Derived here because passed
    // validations are not persisted anywhere else.
    v4_readiness_json: v4ReadinessReportForComplianceResult(result),
  };
}

// ── Step diagnostics extraction (adcp#4738) ─────────────────────────

/**
 * Per-step JSON payload cap. AdCP wire requests/responses are typically a
 * few KB; the cap exists to bound the long tail (paginated lists with
 * hundreds of entries, embedded base64 assets in error echos). 64KB lets a
 * realistic page-of-160-creatives response through while preventing a
 * pathological body from bloating the run insert. Truncated payloads are
 * replaced with a marker object so downstream JSONB readers don't choke.
 */
const STEP_DIAGNOSTIC_PAYLOAD_BYTE_CAP = 64 * 1024;

/**
 * Headers we keep on response captures. AdCP MCP responses don't normally
 * carry `Set-Cookie` or `Authorization` echoes, but defense-in-depth — the
 * runner doesn't promise it'll never populate them, and once a JSONB blob
 * lands in the DB we lose the ability to retroactively redact it.
 */
const ALLOWED_RESPONSE_HEADERS = new Set([
  'content-type',
  'content-length',
  'cache-control',
  'date',
  'server',
  'x-request-id',
  'x-trace-id',
]);

function sanitizeHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (ALLOWED_RESPONSE_HEADERS.has(lower)) out[lower] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const SENSITIVE_DIAGNOSTIC_KEY_PATTERN = /(authorization|token|secret|password|cookie|credential|api[_-]?key|access[_-]?key|refresh[_-]?token)/i;
const SENSITIVE_DIAGNOSTIC_VALUE_PATTERN = /\b(?:sk_(?:live|test)_[A-Za-z0-9_]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/;
const SENSITIVE_DIAGNOSTIC_TEXT_PATTERN = /(?:\bbearer\s+\S+|\b(?:authorization|cookie|set-cookie|session|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret|password|credential)\b\s*[:=]\s*\S+)/i;

export function redactForDiagnostics(value: unknown, depth = 0): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === 'string') {
    return SENSITIVE_DIAGNOSTIC_VALUE_PATTERN.test(value) || SENSITIVE_DIAGNOSTIC_TEXT_PATTERN.test(value)
      ? '[redacted]'
      : value;
  }
  if (typeof value !== 'object') return value;
  if (depth > 12) return '[redacted]';
  if (Array.isArray(value)) return value.map(item => redactForDiagnostics(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_DIAGNOSTIC_KEY_PATTERN.test(key)
      ? '[redacted]'
      : redactForDiagnostics(child, depth + 1);
  }
  return out;
}

function capPayload(value: unknown): unknown {
  if (value === undefined || value === null) return value;
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return { __truncated: true, reason: 'serialize_failed' };
  }
  if (serialized.length <= STEP_DIAGNOSTIC_PAYLOAD_BYTE_CAP) return value;
  return {
    __truncated: true,
    reason: 'size_cap',
    original_bytes: serialized.length,
    cap_bytes: STEP_DIAGNOSTIC_PAYLOAD_BYTE_CAP,
  };
}

function capDiagnosticPayload(value: unknown): unknown {
  return capPayload(redactForDiagnostics(value));
}

function redactDiagnosticText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const redacted = redactForDiagnostics(value);
  const text = typeof redacted === 'string' ? redacted : '[redacted]';
  return text.length > 1000 ? `${text.slice(0, 1000)}...` : text;
}

function stripValidationRequestResponse(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { request: _request, response: _response, ...rest } = value as Record<string, unknown>;
  return rest;
}

/**
 * Walk a ComplianceResult and return StepDiagnosticEntry rows for failing
 * (non-skipped) steps and for runner failure summaries that no visible failed
 * step consumed. Raw storyboard results populate `request` and
 * `response_record` on every step where the call reached the wire. Full
 * compliance results may be flattened by the SDK into TestStepResult shape;
 * in that case we merge in `ComplianceResult.failures[]` attribution and
 * persist the response preview/first failed validation summary that survived
 * flattening instead of dropping the row.
 *
 * `failed_validations_jsonb` only includes validations the runner marked
 * not-passed, or the SDK's first failed-validation summary when the raw
 * validations array is no longer present.
 */
export function extractFailingStepDiagnostics(result: ComplianceResult): StepDiagnosticEntry[] {
  const out: StepDiagnosticEntry[] = [];
  const tracks = result.tracks ?? [];
  const failureLookup = buildFailureLookup(result);
  for (const track of tracks) {
    for (const phase of track.scenarios) {
      const steps = (phase as { steps?: any[] }).steps ?? [];
      for (const step of steps) {
        if (step.passed) continue;
        if (step.skipped === true) continue;

        const matchedFailure = takeMatchingFailure(failureLookup, track.track, phase.scenario, step);
        const storyboardId = firstString(
          step.storyboard_id,
          matchedFailure?.storyboard_id,
          scenarioStoryboardIdForFallback(phase.scenario),
        );
        const phaseId = firstString(
          step.phase_id,
          phaseIdFromScenario(phase.scenario, storyboardId),
          'unknown',
        );
        const stepId = firstString(step.step_id, matchedFailure?.step_id, slugifyStepId(step.step));
        const task = firstString(step.task, matchedFailure?.task, 'unknown');
        if (!storyboardId || !phaseId || !stepId || !task) continue;

        const req = step.request as { url?: string; payload?: unknown } | undefined;
        const resp = step.response_record as
          | { status?: number; headers?: Record<string, string>; payload?: unknown }
          | undefined;
        const responsePayload = resp && Object.prototype.hasOwnProperty.call(resp, 'payload')
          ? resp.payload
          : step.observation_data;
        const extraction = step.extraction as { path?: string; note?: string } | undefined;
        const failedValidations = failedValidationsForStep(step, matchedFailure);

        out.push({
          storyboard_id: storyboardId,
          phase_id: phaseId,
          step_id: stepId,
          task,
          step_passed: false,
          duration_ms: typeof step.duration_ms === 'number' ? step.duration_ms : undefined,
          request_url: req?.url,
          request_jsonb: capDiagnosticPayload(req?.payload),
          response_status: typeof resp?.status === 'number' ? resp.status : undefined,
          response_headers_jsonb: sanitizeHeaders(resp?.headers),
          response_jsonb: capDiagnosticPayload(responsePayload),
          extraction_path: extraction?.path,
          extraction_note: extraction?.note,
          error_text: redactDiagnosticText(step.error ?? matchedFailure?.error),
          adcp_error_jsonb: capDiagnosticPayload(step.adcp_error ?? matchedFailure?.adcp_error),
          failed_validations_jsonb: failedValidations && failedValidations.length > 0
            ? capDiagnosticPayload(failedValidations.map(stripValidationRequestResponse))
            : undefined,
          served_by_agent_url: typeof step.agent_url === 'string' ? step.agent_url : undefined,
        });
      }
    }
  }
  for (const failure of remainingFailures(failureLookup)) {
    const storyboardId = firstString(failure.storyboard_id);
    const phaseId = firstString(phaseIdForFailure(result, failure), 'unknown');
    const stepId = firstString(failure.step_id, slugifyStepId(failure.step_title));
    const task = firstString(failure.task, 'unknown');
    if (!storyboardId || !phaseId || !stepId || !task) continue;

    const failedValidations = failedValidationsForStep({ validations: undefined }, failure);
    out.push({
      storyboard_id: storyboardId,
      phase_id: phaseId,
      step_id: stepId,
      task,
      step_passed: false,
      error_text: redactDiagnosticText(failure.error),
      adcp_error_jsonb: capDiagnosticPayload(failure.adcp_error),
      failed_validations_jsonb: failedValidations && failedValidations.length > 0
        ? capDiagnosticPayload(failedValidations.map(stripValidationRequestResponse))
        : undefined,
    });
  }
  return out;
}

type ComplianceFailureSummary = NonNullable<ComplianceResult['failures']>[number];
interface FailureLookups {
  byStepId: Map<string, ComplianceFailureSummary[]>;
  byTitle: Map<string, ComplianceFailureSummary[]>;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function slugifyStepId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return slug || undefined;
}

function phaseIdFromScenario(scenario: unknown, storyboardId: string | undefined): string | undefined {
  if (typeof scenario !== 'string' || !storyboardId) return undefined;
  const prefix = `${storyboardId}/`;
  if (!scenario.startsWith(prefix)) return undefined;
  const phaseId = scenario.slice(prefix.length);
  return phaseId || undefined;
}

function scenarioStoryboardIdForFallback(scenario: unknown): string | undefined {
  if (typeof scenario !== 'string' || scenario.length === 0) return undefined;
  const sepIdx = scenario.lastIndexOf('/');
  if (sepIdx < 0) return undefined;
  return scenario.slice(0, sepIdx) || undefined;
}

function failureMatchesScenario(failure: ComplianceFailureSummary, scenario: unknown): boolean {
  if (typeof scenario !== 'string' || scenario.length === 0) return true;
  return scenario === failure.storyboard_id || scenario.startsWith(`${failure.storyboard_id}/`);
}

function failureKey(track: unknown, stepTitle: unknown, task: unknown, error: unknown): string {
  return [
    typeof track === 'string' ? track : '',
    typeof stepTitle === 'string' ? stepTitle : '',
    typeof task === 'string' ? task : '',
    typeof error === 'string' ? error : '',
  ].join('\u001f');
}

function failureStepIdKey(track: unknown, stepId: unknown, task: unknown): string {
  return [
    typeof track === 'string' ? track : '',
    typeof stepId === 'string' ? stepId : '',
    typeof task === 'string' ? task : '',
  ].join('\u001f');
}

function buildFailureLookup(result: ComplianceResult): FailureLookups {
  const lookup: FailureLookups = {
    byStepId: new Map<string, ComplianceFailureSummary[]>(),
    byTitle: new Map<string, ComplianceFailureSummary[]>(),
  };
  for (const failure of result.failures ?? []) {
    addFailureLookupEntry(lookup.byStepId, failureStepIdKey(failure.track, failure.step_id, failure.task), failure);
    addFailureLookupEntry(lookup.byStepId, failureStepIdKey(failure.track, failure.step_id, undefined), failure);
    addFailureLookupEntry(lookup.byTitle, failureKey(failure.track, failure.step_title, failure.task, failure.error), failure);
    addFailureLookupEntry(lookup.byTitle, failureKey(failure.track, failure.step_title, failure.task, undefined), failure);
    addFailureLookupEntry(lookup.byTitle, failureKey(failure.track, failure.step_title, undefined, failure.error), failure);
  }
  return lookup;
}

function addFailureLookupEntry(
  lookup: Map<string, ComplianceFailureSummary[]>,
  key: string,
  failure: ComplianceFailureSummary,
): void {
  const bucket = lookup.get(key) ?? [];
  bucket.push(failure);
  lookup.set(key, bucket);
}

function takeMatchingFailure(
  lookup: FailureLookups,
  track: unknown,
  scenario: unknown,
  step: { step?: unknown; title?: unknown; task?: unknown; error?: unknown },
): ComplianceFailureSummary | undefined {
  const stepId = firstString((step as { step_id?: unknown }).step_id);
  if (stepId) {
    const byStepId = lookup.byStepId.get(failureStepIdKey(track, stepId, step.task));
    const stepIdMatch = takeScenarioCompatibleFailure(byStepId, scenario);
    if (stepIdMatch) return consumeFailure(lookup, stepIdMatch);

    const byStepIdWithoutTask = lookup.byStepId.get(failureStepIdKey(track, stepId, undefined));
    const stepIdWithoutTaskMatch = takeScenarioCompatibleFailure(byStepIdWithoutTask, scenario);
    if (stepIdWithoutTaskMatch) return consumeFailure(lookup, stepIdWithoutTaskMatch);

    return undefined;
  }

  const title = firstString(step.step, step.title);
  const exact = lookup.byTitle.get(failureKey(track, title, step.task, step.error));
  const exactMatch = takeScenarioCompatibleFailure(exact, scenario);
  if (exactMatch) return consumeFailure(lookup, exactMatch);

  const withoutError = lookup.byTitle.get(failureKey(track, title, step.task, undefined));
  const withoutErrorMatch = takeScenarioCompatibleFailure(withoutError, scenario);
  if (withoutErrorMatch) return consumeFailure(lookup, withoutErrorMatch);

  const withoutTask = lookup.byTitle.get(failureKey(track, title, undefined, step.error));
  const withoutTaskMatch = takeScenarioCompatibleFailure(withoutTask, scenario);
  if (withoutTaskMatch) return consumeFailure(lookup, withoutTaskMatch);

  return undefined;
}

function takeScenarioCompatibleFailure(
  failures: ComplianceFailureSummary[] | undefined,
  scenario: unknown,
): ComplianceFailureSummary | undefined {
  if (!failures?.length) return undefined;
  return failures.find(failure => failureMatchesScenario(failure, scenario));
}

function consumeFailure(
  lookup: FailureLookups,
  failure: ComplianceFailureSummary | undefined,
): ComplianceFailureSummary | undefined {
  if (!failure) return undefined;
  for (const map of [lookup.byStepId, lookup.byTitle]) {
    for (const [key, bucket] of map) {
      const filtered = bucket.filter(candidate => candidate !== failure);
      if (filtered.length === 0) {
        map.delete(key);
      } else if (filtered.length !== bucket.length) {
        map.set(key, filtered);
      }
    }
  }
  return failure;
}

function remainingFailures(lookup: FailureLookups): ComplianceFailureSummary[] {
  const seen = new Set<ComplianceFailureSummary>();
  const out: ComplianceFailureSummary[] = [];
  for (const map of [lookup.byStepId, lookup.byTitle]) {
    for (const bucket of map.values()) {
      for (const failure of bucket) {
        if (seen.has(failure)) continue;
        seen.add(failure);
        out.push(failure);
      }
    }
  }
  return out;
}

function phaseIdForFailure(result: ComplianceResult, failure: ComplianceFailureSummary): string | undefined {
  if (!result.adcp_version) return undefined;
  try {
    const storyboard = pinnedStoryboard(result, failure.storyboard_id);
    const byId = storyboard?.phases.find(phase =>
      phase.steps.some(step => step.id === failure.step_id),
    )?.id;
    if (byId) return byId;
    return storyboard?.phases.find(phase =>
      phase.steps.some(step => step.title === failure.step_title && step.task === failure.task),
    )?.id;
  } catch {
    return undefined;
  }
}

function failedValidationsForStep(
  step: { validations?: unknown },
  matchedFailure?: ComplianceFailureSummary,
): unknown[] | undefined {
  if (Array.isArray(step.validations)) {
    return step.validations.filter((v: { passed?: boolean }) => v?.passed === false);
  }
  if (!matchedFailure?.validation) return undefined;
  return [{
    ...matchedFailure.validation,
    passed: false,
  }];
}
