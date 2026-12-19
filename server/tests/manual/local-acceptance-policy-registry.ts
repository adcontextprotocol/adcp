/**
 * Hermetic acceptance-policy registry for the storyboard harness.
 *
 * `media_buy_seller/acceptance_policy_discovery` makes the SDK runner resolve
 * every registry profile the training agent's catalog pins. By default the
 * runner resolves them against the production registry
 * (https://agenticadvertising.org/api/policies/resolve) under a fixed 5-second
 * budget, so a slow production response or a stalled CI network fails both
 * graded steps ("Registry profile resolution exceeded the overall deadline")
 * on a change that never touched acceptance policy.
 *
 * The registry publishes these policies from `static/registry/policies/*.json`
 * (migration 562 stores each entry minus `acceptance_profile` as
 * `canonical_content`). This resolver serves the same shape from those files,
 * so the runner still verifies the full pin chain (catalog policy digest ->
 * canonical content -> profile digest) without leaving the process. Set
 * `ADCP_STORYBOARD_LIVE_REGISTRY=1` to grade against the live registry instead.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJsonSha256 } from '@adcp/sdk/utils';
import type { AcceptancePolicyRegistryPolicy, AcceptancePolicyRegistryResolver } from '@adcp/sdk';

const POLICY_ID_PATTERN = /^[a-z0-9][a-z0-9_]{0,127}$/;

export function createLocalAcceptancePolicyRegistry(policiesDir: string): AcceptancePolicyRegistryResolver {
  return {
    async resolvePolicy({ policy_id, version }) {
      if (!POLICY_ID_PATTERN.test(policy_id)) return null;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(readFileSync(join(policiesDir, `${policy_id}.json`), 'utf8'));
      } catch {
        return null;
      }
      if (entry.policy_id !== policy_id) return null;
      if (version !== undefined && entry.version !== version) return null;
      const { acceptance_profile, ...canonicalContent } = entry;
      return {
        policy_id,
        version: entry.version,
        canonical_content: canonicalContent,
        content_digest: `sha256:${canonicalJsonSha256(canonicalContent)}`,
        ...(acceptance_profile !== undefined && { acceptance_profile }),
      } as AcceptancePolicyRegistryPolicy;
    },
  };
}

/** Runner option fragment: local registry unless the live one is requested. */
export function storyboardAcceptancePolicyOptions(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): { acceptancePolicyDiscovery?: { registryResolver: AcceptancePolicyRegistryResolver } } {
  if (env.ADCP_STORYBOARD_LIVE_REGISTRY === '1') return {};
  return {
    acceptancePolicyDiscovery: {
      registryResolver: createLocalAcceptancePolicyRegistry(join(repoRoot, 'static', 'registry', 'policies')),
    },
  };
}
