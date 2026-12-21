/**
 * Credential for the declared test kits of a hosted `comply()` run (#8929).
 *
 * The SDK loads a storyboard's declared kit (`prerequisites.test_kit`) only
 * when the run has no `test_kit` of its own. `withHostedAuthTestKit` puts the
 * owner's grading credential and probe task into a run-level kit, so a hosted
 * run used to replace every declared kit with a credential-only one: asset
 * fixtures (#8882), brand, account and live-mode principals (#7772) were lost.
 *
 * `test_kit_auth` (@adcp/sdk 18) keeps each declared kit and replaces only its
 * `auth`. The SDK leaves a kit's own credential alone when the kit is live
 * (`sandbox: false`) or carries a credential without declaring
 * `sandbox: true`, so live-mode probes and runner kits such as
 * `billing-gate-runner.yaml` send the same principal they send in local runs.
 * A storyboard that declares no kit gets `{ auth }`, as before.
 */

import type { TestOptions } from '@adcp/sdk/testing';

type HostedKitOptions = Pick<TestOptions, 'test_kit' | 'test_kit_auth'>;

/**
 * Turn the hosted run-level kit into a `test_kit_auth` overlay.
 *
 * Leaves the options alone when the caller supplied its own kit, which stays
 * authoritative for every storyboard, and when the run kit carries no auth.
 * A caller's own `test_kit_auth` wins over the run kit; the SDK refuses a run
 * that carries both.
 */
export function withHostedTestKitAuth<T extends HostedKitOptions>(
  options: T,
  callerKit: TestOptions['test_kit'],
): T {
  if (callerKit !== undefined) return options;
  const { test_kit: runKit, ...withoutRunKit } = options;
  if (options.test_kit_auth !== undefined) return withoutRunKit as T;
  if (runKit?.auth === undefined) return options;
  return { ...withoutRunKit, test_kit_auth: runKit.auth } as T;
}
