import { findRoleContractDrift } from '../../auth/workos-role-contract.js';
import { getWorkos } from '../../auth/workos-client.js';
import { createLogger } from '../../logger.js';
import { notifySystemError } from '../error-notifier.js';

const logger = createLogger('workos-role-contract');

/** Compare the WorkOS environment's roles with the contract and alert on drift. */
export async function runWorkosRoleContractCheck(): Promise<{ missing: string[] }> {
  const { data } = await getWorkos().authorization.listEnvironmentRoles();
  const missing = findRoleContractDrift(data);
  if (missing.length > 0) {
    logger.error({ missing }, 'WorkOS roles are missing permissions the app depends on');
    notifySystemError({
      source: 'workos-role-contract',
      errorMessage: `WorkOS roles are missing permissions the app depends on: ${missing.join(', ')}`,
    });
  }
  return { missing };
}
