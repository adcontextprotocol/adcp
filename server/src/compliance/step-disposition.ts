/** Hosted grading policy over SDK output; never derive a verdict from diagnostic prose. */
export type StepDisposition = 'passed' | 'failed' | 'not_applicable' | 'setup_gap' | 'dependency_failed';

type GradedStep = {
  passed?: boolean;
  skipped?: boolean;
  task?: string;
  step_id?: unknown;
  skip_reason?: string;
  requirement?: unknown;
  skip?: { reason?: string; requirement?: unknown };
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
]);
const SETUP_GAPS = new Set([
  'missing_test_controller', 'fixture_unavailable', 'unsatisfied_contract',
  'rate_abuse_opt_out', 'live_side_effect_opt_in_required',
  'operator_skip', 'controller_seeding_failed',
  // Deliberate deviation: the SDK canonicalizes this to not_applicable for a
  // wire-shape reason and weighs it through signingCoverage instead. No vector
  // reached the agent's verifier, so it is missing coverage, never a pass
  // (adcp-client#2954); compliance-testing grades the storyboard accordingly.
  'signing_transport_unavailable',
]);
export function classifyComplianceStep(step: GradedStep, scenario = ''): StepDisposition {
  // The synthetic seeding phase evaluates harness setup, not production behavior.
  // Retain its failed wire evidence separately for the owner/operator.
  if (scenario.endsWith('/__controller_seeding__') && step.task === 'comply_test_controller') {
    return step.passed && !step.skipped ? 'not_applicable' : 'setup_gap';
  }
  if (!step.skipped) return step.passed ? 'passed' : 'failed';
  const reason = step.skip?.reason ?? step.skip_reason;
  if (reason === 'missing_tool') {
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
