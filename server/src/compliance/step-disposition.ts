/**
 * Hosted grading policy over SDK output; never derive a verdict from diagnostic prose.
 *
 * `non_gating`: the step executed and failed inside an `optional: true` phase,
 * and the runner does not count it toward the storyboard verdict
 * (storyboard-schema.yaml "Optional phase semantics"). It is neither a pass nor
 * a failure: graders leave it out of passed counts, totals and failure checks,
 * while the stored step and phase details keep it red.
 */
export type StepDisposition = 'passed' | 'failed' | 'non_gating' | 'not_applicable' | 'setup_gap' | 'dependency_failed';

type GradedStep = {
  passed?: boolean;
  skipped?: boolean;
  task?: string;
  step_id?: unknown;
  skip_reason?: string;
  requirement?: unknown;
  skip?: { reason?: string; requirement?: unknown };
  /** @adcp/sdk StoryboardStepResult marker; false only on a non-gating optional-phase failure. */
  counts_toward_failure?: boolean;
  validations?: ReadonlyArray<{ check?: unknown; passed?: unknown }>;
  observation_data?: unknown;
  duration_ms?: unknown;
};

// @adcp/sdk 14.0.0-rc.33 projects detailed reasons but omits canonical skip.reason.
// Keep this exact compatibility list aligned with its DETAILED_SKIP_TO_CANONICAL.
const NOT_APPLICABLE = new Set([
  'not_applicable', 'peer_branch_taken', 'peer_substituted',
  'probe_skipped', 'not_in_only_vectors', 'grader_skipped',
  'capability_profile_mismatch', 'transport_ungradable', 'mcp_mode_flattens_url_edges',
  'oauth_not_advertised', 'rate_limit_not_triggered', 'force_scenario_unsupported',
  'fixture_seed_unsupported', 'fixture_unsatisfied', 'capability_unsupported',
  'capability_prerequisite_unavailable', 'session_probe_ungradable',
  // The agent declares account.sandbox: false, so a storyboard that needs a
  // sandbox account is not applicable rather than failing (@adcp/sdk 18.x runner).
  'sandbox_unsupported',
]);
const SETUP_GAPS = new Set([
  'missing_test_controller', 'fixture_unavailable', 'unsatisfied_contract',
  'rate_abuse_opt_out', 'live_side_effect_opt_in_required',
  'operator_skip', 'controller_seeding_failed',
  // The run carried no credential and the agent refused the call (HTTP
  // 401/403 or AUTH_REQUIRED / AUTH_MISSING / AUTH_INVALID; adcp-client#4067).
  // We could not grade it, so it is missing coverage, never an agent failure
  // and never not_applicable. The track projection carries only this detailed
  // reason; the canonical requirement_unmet / credentials skip on storyboard
  // results is already a setup gap below.
  'needs_credentials',
  // Deliberate deviation: the SDK canonicalizes this to not_applicable for a
  // wire-shape reason and weighs it through signingCoverage instead. No vector
  // reached the agent's verifier, so it is missing coverage, never a pass
  // (adcp-client#2954); compliance-testing grades the storyboard accordingly.
  'signing_transport_unavailable',
]);
/** What the agent declared about its own surface on the run; a field that is not an array is unknown. */
export interface DeclaredAgentSurface {
  supported_protocols?: unknown;
  tools?: unknown;
}

/** The parts of a run the seeding-phase classification reads. */
export interface ControllerSeedingRun {
  agent_profile?: DeclaredAgentSurface;
  tracks?: ReadonlyArray<{ scenarios?: ReadonlyArray<{ scenario?: unknown; steps?: readonly unknown[] }> }>;
}

const CONTROLLER_SEEDING_SUFFIX = '/__controller_seeding__';

/**
 * Seed scenarios whose fixture only one protocol's tasks read. An agent that
 * declares the protocol, or advertises any of the tasks, owes the seed. Seeds
 * missing from this table are owed by every agent with a controller.
 */
const PROTOCOL_SCOPED_SEEDS: Readonly<Record<string, { protocol: string; tasks: readonly string[] }>> = {
  seed_product: { protocol: 'media_buy', tasks: ['get_products', 'create_media_buy', 'update_media_buy'] },
  seed_pricing_option: { protocol: 'media_buy', tasks: ['get_products', 'create_media_buy', 'update_media_buy'] },
};

/**
 * Whether a controller-seeding phase the runner skipped as
 * `fixture_seed_unsupported` asks for state the agent has no surface to read
 * (adcp#9431). True when one of its skipped seeds is protocol-scoped, the
 * agent does not declare that protocol in `supported_protocols`, and it
 * advertises none of the tasks that read the fixture: a signals-only agent
 * asked for products and pricing options. The storyboard cannot run against
 * that agent whatever else its controller supports, so the skip is
 * not_applicable rather than a coverage gap.
 *
 * Fails closed: unknown declarations, or a seed step without its `seed_*`
 * step id, keep the skip a setup gap. A media-buy seller whose controller
 * lacks `seed_product` declares the protocol, so its skip stays a gap.
 */
export function seedsUndeclaredSurface(phaseSteps: readonly GradedStep[], agent: DeclaredAgentSurface | undefined): boolean {
  const protocols = agent?.supported_protocols;
  const tools = agent?.tools;
  if (!Array.isArray(protocols) || !Array.isArray(tools)) return false;
  return phaseSteps.some(step => {
    if (!step.skipped || step.skip_reason !== 'fixture_seed_unsupported') return false;
    if (step.task !== 'comply_test_controller' || typeof step.step_id !== 'string') return false;
    const scope = PROTOCOL_SCOPED_SEEDS[step.step_id.split('.')[0]];
    return scope !== undefined && !protocols.includes(scope.protocol) &&
      !scope.tasks.some(task => tools.includes(task));
  });
}

/** Whether the agent's declared tools include comply_test_controller; false when unknown. */
function advertisesController(agent: DeclaredAgentSurface | undefined): boolean {
  return Array.isArray(agent?.tools) && agent.tools.includes('comply_test_controller');
}

/** The runner phase holding `step`, or just `step` when the run does not contain it. */
function phaseStepsOf(run: ControllerSeedingRun, scenario: string, step: GradedStep): readonly GradedStep[] {
  for (const track of run.tracks ?? []) {
    for (const phase of track.scenarios ?? []) {
      if (phase.scenario === scenario && phase.steps?.includes(step)) return phase.steps as readonly GradedStep[];
    }
  }
  return [step];
}

/**
 * `run` supplies the agent's declarations and the step's phase. Without it a
 * skipped seed step is always a setup gap.
 */
export function classifyComplianceStep(step: GradedStep, scenario = '', run?: ControllerSeedingRun): StepDisposition {
  // The synthetic seeding phase evaluates harness setup, not production behavior.
  // Retain its failed wire evidence separately for the owner/operator.
  if (scenario.endsWith(CONTROLLER_SEEDING_SUFFIX) && step.task === 'comply_test_controller') {
    if (step.passed && !step.skipped) return 'not_applicable';
    // The agent declares account.sandbox: false, so this seed was never owed.
    if (step.skipped && (step.skip?.reason ?? step.skip_reason) === 'sandbox_unsupported') return 'not_applicable';
    // A seed the controller does not support, for a protocol the agent does
    // not offer, is not missing coverage. Every other seeding skip or failure
    // (no controller, controller_seeding_failed, a failed seed call) is.
    if (run && step.skipped && step.skip_reason === 'fixture_seed_unsupported' &&
      seedsUndeclaredSurface(phaseStepsOf(run, scenario, step), run.agent_profile)) {
      return 'not_applicable';
    }
    return 'setup_gap';
  }
  if (!step.skipped) {
    if (step.passed) return 'passed';
    // The runner's own verdict that this failure does not count. Its track
    // projection drops the marker today, so isNonGatingOptionalPhaseStep is the
    // structural fallback for results that lack it.
    return step.counts_toward_failure === false ? 'non_gating' : 'failed';
  }
  const reason = step.skip?.reason ?? step.skip_reason;
  if (reason === 'missing_tool') {
    // A controller step skipped because the missing tool is the controller,
    // which production deployments MUST NOT expose (adcp#9499). Without
    // requires_tool the runner reports that as missing_tool, not
    // missing_test_controller. When the agent advertises the controller, the
    // missing tool is another one (a requires_tool such as sync_creatives), so
    // the skip keeps its usual grading.
    if (step.task === 'comply_test_controller' && !advertisesController(run?.agent_profile)) return 'setup_gap';
    // rc.33 omits step_id in the synthetic projection. If a producer supplies
    // an identity, require it to agree with the reserved gate phase.
    const syntheticGate = scenario.endsWith('/missing_tool') &&
      (step.step_id === undefined || step.step_id === 'missing_tool');
    return syntheticGate ? 'not_applicable' : 'failed';
  }
  if (NOT_APPLICABLE.has(reason ?? '')) return 'not_applicable';
  // The detailed seeding reason is more specific than canonical prerequisite_failed.
  if (SETUP_GAPS.has(reason ?? '') || step.skip_reason === 'controller_seeding_failed') return 'setup_gap';
  const requirement = step.skip?.requirement ?? step.requirement;
  if (reason === 'requirement_unmet' && typeof requirement === 'string' && requirement.trim()) {
    return 'setup_gap';
  }
  // rc.33 drops causal IDs from ordinary prerequisite failures. A nearby neutral
  // skip is not proof: a passed producer may still have omitted required state.
  if (reason === 'prerequisite_failed') return 'dependency_failed';
  return 'failed';
}

/** The probe whose 2xx response makes later failures in its optional phase count. */
const OAUTH_PRESENCE_PROBE_TASK = 'protected_resource_metadata';

/** The pinned storyboard phase fields that decide whether its failures gate. */
export interface PinnedPhaseGating {
  optional?: boolean;
  requires_capability?: unknown;
  skip_if?: unknown;
}

/**
 * Deliberate deviation from the SDK runner, pending an audit of the
 * storyboards: an optional phase that also declares `requires_capability` or
 * `skip_if` often says MUST once it runs (billing_gate_dispatch's capability
 * and per-agent gates, geo_place_targeting/reject_cross_version_place_overlap),
 * and `optional: true` there only stops its failures counting. Hosted grading
 * keeps counting them, even when the runner marked them non-gating.
 */
export function isCapabilityGatedPhase(phase: PinnedPhaseGating): boolean {
  return (phase.requires_capability !== undefined && phase.requires_capability !== null) ||
    (phase.skip_if !== undefined && phase.skip_if !== null);
}

function hasFailedCheck(step: GradedStep, check: string): boolean {
  return (step.validations ?? []).some(validation => validation.check === check && !validation.passed);
}

/**
 * Failures the runner counts even in an optional phase:
 * - a prepared-fixture refusal, which carries a failed
 *   `prepared_fixtures_authorization` check;
 * - a routing failure, which the runner builds with no validations, no
 *   response and zero duration. The projection keeps no other marker, so any
 *   executed failure of that shape keeps counting.
 */
function isAlwaysCountedFailure(step: GradedStep): boolean {
  if (hasFailedCheck(step, 'prepared_fixtures_authorization')) return true;
  return (step.validations ?? []).length === 0 && step.observation_data === undefined && !step.duration_ms;
}

/** The runner's presence test for the OAuth metadata probe, over the projected response. */
function detectsOAuthPresence(step: GradedStep): boolean {
  if (step.task !== OAUTH_PRESENCE_PROBE_TASK) return false;
  if (step.skipped && step.skip_reason === 'oauth_not_advertised') return false;
  const status = (step.observation_data as { status?: unknown } | null | undefined)?.status;
  return typeof status === 'number' && status >= 200 && status < 300;
}

/**
 * Whether a step in an optional phase does not count toward the storyboard
 * verdict, for results that lack the runner's `counts_toward_failure` marker
 * (the SDK's track projection drops it). Two kinds of step qualify:
 *
 * - an executed failure, which the runner leaves out of failed_count;
 * - a `prerequisite_failed` cascade skip, which the runner counts as skipped,
 *   never as failed.
 *
 * Mirrors @adcp/sdk's runner (18.0.0-beta.0), except where it is stricter:
 * - A required phase always counts, and so does a capability-gated optional
 *   phase (isCapabilityGatedPhase).
 * - Once a `protected_resource_metadata` step earlier in the same phase (or
 *   the step itself) returned 2xx, the rest of the phase counts
 *   (universal/security.yaml `oauth_discovery`). The runner tracks presence
 *   per agent instance; the projection drops the instance, so any instance's
 *   presence counts here.
 * - A failed `assertion` check, a prepared-fixture refusal and a routing
 *   failure always count.
 *
 * `phaseSteps` is the projected phase in runner order and must contain
 * `step`; otherwise the step keeps counting.
 */
export function isNonGatingOptionalPhaseStep(
  step: GradedStep,
  context: { phase: PinnedPhaseGating | undefined; phaseSteps: readonly GradedStep[] },
): boolean {
  const { phase, phaseSteps } = context;
  if (!phase?.optional || isCapabilityGatedPhase(phase) || step.passed) return false;
  if (step.skipped) {
    if ((step.skip?.reason ?? step.skip_reason) !== 'prerequisite_failed') return false;
  } else if (hasFailedCheck(step, 'assertion') || isAlwaysCountedFailure(step)) {
    return false;
  }
  const index = phaseSteps.indexOf(step);
  if (index < 0) return false;
  return !phaseSteps.slice(0, index + 1).some(detectsOAuthPresence);
}

/**
 * What the hosted runner offered the agent on one run, recorded in the run's
 * provenance. Absent means unknown, and an unknown runner explains nothing.
 */
export interface RunnerCapabilities {
  /** A webhook receiver was attached to the run (ComplyOptions.webhook_receiver). */
  webhook_receiver: boolean;
  /** Test-kit contracts configured on the runner (ComplyOptions.contracts). */
  contracts: string[];
}

/**
 * Contracts whose storyboards declare that a runner without them grades the
 * phase `not_applicable`. idempotency.yaml (3.1.31+): "Runners without
 * `rate_limit_trip_runner` skip this phase with a stable `not_applicable`
 * marker."
 */
export const NOT_APPLICABLE_WITHOUT_CONTRACT: ReadonlySet<string> = new Set(['rate_limit_trip_runner']);

export type RunnerOwnedGapKind = 'webhook_receiver_unavailable' | 'runner_contract_unavailable';

/**
 * A skip the hosted runner owns: the step needed something the runner did
 * not offer on this run, so the seller cannot close it (adcp#9357). Such a
 * gap is missing coverage on the runner's side. It does not mark the seller's
 * coverage incomplete and does not block promotion, but stays visible to the
 * owner as a runner gap.
 *
 * - `requirement_unmet: webhook_receiver` when the run had no receiver. With
 *   a receiver attached, the runner is not the explanation, so it stays a
 *   seller gap.
 * - `missing_test_kit_contract` for the pinned step's `requires_contract`
 *   when the runner did not configure that contract.
 *
 * `requiredContract` is the pinned storyboard step's `requires_contract`; the
 * runner output does not carry it.
 */
export function runnerOwnedGapKind(
  step: GradedStep,
  context: { runner?: RunnerCapabilities; requiredContract?: string },
): RunnerOwnedGapKind | undefined {
  const { runner, requiredContract } = context;
  if (!runner || !step.skipped) return undefined;
  const reason = step.skip?.reason ?? step.skip_reason;
  const requirement = step.skip?.requirement ?? step.requirement;
  if (reason === 'requirement_unmet' && requirement === 'webhook_receiver' && !runner.webhook_receiver) {
    return 'webhook_receiver_unavailable';
  }
  if (step.skip_reason === 'missing_test_kit_contract' && typeof requiredContract === 'string' &&
    requiredContract.length > 0 && !runner.contracts.includes(requiredContract)) {
    return 'runner_contract_unavailable';
  }
  return undefined;
}

export function isRunnerOwnedGap(
  step: GradedStep,
  context: { runner?: RunnerCapabilities; requiredContract?: string },
): boolean {
  return runnerOwnedGapKind(step, context) !== undefined;
}

/** Read the runner capabilities a hosted run recorded; undefined when absent or malformed. */
export function runnerCapabilitiesFromProvenance(provenance: unknown): RunnerCapabilities | undefined {
  const value = (provenance as { runner_capabilities?: unknown } | null | undefined)?.runner_capabilities as
    { webhook_receiver?: unknown; contracts?: unknown } | undefined;
  if (!value || typeof value.webhook_receiver !== 'boolean' || !Array.isArray(value.contracts)) return undefined;
  return {
    webhook_receiver: value.webhook_receiver,
    contracts: value.contracts.filter((contract): contract is string => typeof contract === 'string'),
  };
}
