/**
 * Per-storyboard routing for hosted suite runs (`comply()`), through the
 * SDK's `ComplyOptions.routeStoryboard` hook (@adcp/sdk 14.0.0+).
 *
 * `requires: [multi_agent]` governance storyboards (#7758) cannot be graded by
 * one shared run configuration: they route to the agent under test plus the
 * sandbox governance agent; see hosted-multi-agent-routing.ts.
 *
 * Live-mode test-kit storyboards (#7772) no longer need a route: hosted runs
 * send the owner credential as `test_kit_auth`, and the SDK keeps a live kit's
 * own key (hosted-run-test-kit.ts).
 *
 * Everything else returns `undefined`, and `comply()` runs it as before.
 */

import type { ComplyOptions } from '@adcp/sdk/testing';

import {
  hostedGovernanceAgentForRun,
  hostedGovernanceSecrets,
  hostedMultiAgentRoutingForStoryboard,
  type HostedAgentUnderTest,
  type HostedGovernanceAgentOptions,
  type HostedRoutableStoryboard,
} from './hosted-multi-agent-routing.js';

type RouteStoryboard = NonNullable<ComplyOptions['routeStoryboard']>;
type RouteStoryboardArg = Parameters<RouteStoryboard>[0];

export interface HostedRouteStoryboardInput {
  /** Owner credential for the agent under test (the run-level `auth`). */
  auth?: HostedAgentUnderTest['auth'];
  /** Wire protocol for the agent under test, when known. */
  protocol?: HostedAgentUnderTest['protocol'];
  /** Collects every minted credential so the caller can scrub run output. */
  secrets: Set<string>;
  /** Tests and local e2e only. */
  governance?: HostedGovernanceAgentOptions;
}

/** Build the `routeStoryboard` hook for one hosted `comply()` run. */
export function createHostedRouteStoryboard(input: HostedRouteStoryboardInput): RouteStoryboard {
  return (storyboard, context) => {
    const agentUrl = context.agent_url;
    if (!storyboard.requires?.includes('multi_agent')) return undefined;
    const governance = hostedGovernanceAgentForRun(agentUrl, input.governance);
    if (governance.kind === 'unavailable') {
      return { skip: `${storyboard.id} requires multi_agent: ${governance.reason}` };
    }
    for (const secret of hostedGovernanceSecrets(governance.governance)) input.secrets.add(secret);
    const routing = hostedMultiAgentRoutingForStoryboard({
      storyboard: storyboard as unknown as HostedRoutableStoryboard,
      agentUnderTest: {
        url: agentUrl,
        ...(input.auth && { auth: input.auth }),
        ...(input.protocol && { protocol: input.protocol }),
      },
      governance: governance.governance,
    });
    if (routing.kind === 'single_agent') return undefined;
    if (routing.kind === 'unroutable') return { skip: routing.reason };
    return {
      agents: routing.agents,
      default_agent: routing.default_agent,
      context: routing.context,
      storyboard: routing.storyboard as unknown as RouteStoryboardArg,
    };
  };
}
