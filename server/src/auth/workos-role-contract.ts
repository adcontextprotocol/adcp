/**
 * The role → permission contract the app depends on. Role permissions are
 * WorkOS dashboard configuration, outside this repo, so a missing one is
 * invisible to review and CI (#9226). The `workos-role-contract` job compares
 * the environment with this list at boot and daily.
 *
 * Requesting a new widget scope means adding it here, then granting it to
 * these roles in every WorkOS environment.
 */
export const API_KEYS_MANAGE_SCOPE = 'widgets:api-keys:manage';

export const WIDGET_SCOPES = [
  API_KEYS_MANAGE_SCOPE,
  'widgets:users-table:manage',
  'widgets:sso:manage',
  'widgets:domain-verification:manage',
] as const;

/** Role slugs the app treats as organization admins. */
export const ORG_ADMIN_ROLE_SLUGS = ['owner', 'admin'] as const;

/** Each `role:permission` pair the environment lacks. A missing role lacks every permission. */
export function findRoleContractDrift(
  roles: ReadonlyArray<{ slug: string; permissions: string[] }>,
): string[] {
  return ORG_ADMIN_ROLE_SLUGS.flatMap((slug) => {
    const granted = roles.find((role) => role.slug === slug)?.permissions ?? [];
    return WIDGET_SCOPES.filter((scope) => !granted.includes(scope)).map((scope) => `${slug}:${scope}`);
  });
}
