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

/**
 * Returns the IDs that the registry cannot resolve, in request order.
 * Returns an empty list when the registry cannot be consulted at all, so an
 * infrastructure failure is never reported as a missing policy.
 */
export async function unresolvedRegistryPolicyIds(policyIds: readonly string[]): Promise<string[]> {
  const candidates = [...new Set(policyIds)];
  if (candidates.length === 0) return [];
  if (isDatabaseInitialized()) {
    try {
      const resolved = await bulkResolve(candidates);
      return candidates.filter(id => !resolved[id]);
    } catch {
      return [];
    }
  }
  const published = loadPublishedPolicyIds();
  return published.size > 0 ? candidates.filter(id => !published.has(id)) : [];
}
