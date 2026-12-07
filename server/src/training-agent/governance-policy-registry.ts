/**
 * Resolves `sync_plans` `policy_ids` against the shared policy registry.
 *
 * sync_plans.mdx: a registry policy ID that cannot be resolved in the policy
 * registry is REFERENCE_NOT_FOUND. When a database is configured the hosted
 * registry's `policies` table is authoritative, through `bulkResolve`, the same
 * lookup the registry API serves. Without a database, as in the local
 * storyboard runner, the entries checked in under `static/registry/policies`
 * stand in for it.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDatabaseInitialized } from '../db/client.js';
import { bulkResolve } from '../db/policies-db.js';
import { createLogger } from '../logger.js';

const logger = createLogger('training-agent-policy-registry');

let publishedPolicyIds: ReadonlySet<string> | undefined;

function loadPublishedPolicyIds(): ReadonlySet<string> {
  if (publishedPolicyIds) return publishedPolicyIds;
  const ids = new Set<string>();
  try {
    // A registry file's name is its policy_id (static/registry/README.md).
    for (const file of readdirSync(join(process.cwd(), 'static/registry/policies'))) {
      if (file.endsWith('.json')) ids.add(file.slice(0, -'.json'.length));
    }
  } catch {
    // No checked-in registry in this deployment; nothing is resolvable offline.
  }
  publishedPolicyIds = ids;
  return ids;
}

export type RegistryPolicyResolution =
  | { ok: true; unresolved: string[] }
  | { ok: false };

/**
 * Resolves `policy_ids` against the registry. `unresolved` lists the IDs it
 * cannot resolve, in request order. When the hosted registry lookup fails the
 * result is `{ ok: false }`: the caller refuses the request as retryable
 * rather than accept policy IDs it never resolved. Without a database and
 * without checked-in registry files nothing can be checked, and every ID is
 * treated as resolved.
 */
export async function resolveRegistryPolicyIds(policyIds: readonly string[]): Promise<RegistryPolicyResolution> {
  const candidates = [...new Set(policyIds)];
  if (candidates.length === 0) return { ok: true, unresolved: [] };
  if (isDatabaseInitialized()) {
    try {
      const resolved = await bulkResolve(candidates);
      return { ok: true, unresolved: candidates.filter(id => !resolved[id]) };
    } catch (err) {
      logger.warn(
        { errorType: err instanceof Error ? err.name : typeof err, policyIdCount: candidates.length },
        'Policy registry lookup failed; refusing sync_plans as retryable',
      );
      return { ok: false };
    }
  }
  const published = loadPublishedPolicyIds();
  return { ok: true, unresolved: published.size > 0 ? candidates.filter(id => !published.has(id)) : [] };
}
