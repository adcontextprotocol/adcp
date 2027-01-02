/**
 * Fields AdCP 4.0 renames so that a suffix names its type (#9122): `_at`
 * a timestamp, `_date` a calendar date.
 *
 * Handlers read and emit the 4.0 names. A response served at a 3.x release
 * carries that release's names, and a 3.x request's names are read as the
 * 4.0 ones.
 */

import {
  servesReleaseBefore,
  TRAINING_AGENT_CURRENT_ADCP_VERSION,
  TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS,
} from './types.js';

/** list_creatives creative rows: 4.0 name → 3.x name. */
export const CREATIVE_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  created_at: 'created_date',
  updated_at: 'updated_date',
});

/** list_creatives assignments.assigned_packages[] rows: 4.0 name → 3.x name. */
export const ASSIGNMENT_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  assigned_at: 'assigned_date',
});

/** update_rights, update_media_buy and control_media_buy: 4.0 name → 3.x name. */
export const UPDATE_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  effective_at: 'implementation_date',
});

/** Account fields, as request_account `not_carried_over` names them: 4.0 name → 3.x name. */
export const ACCOUNT_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  governance_agent: 'governance_agents',
});

/**
 * An account binds to one governance agent. 4.0 carries it as
 * `governance_agent`, an object; 3.x carries it as `governance_agents`, a
 * one-item array of the same object (#3432). A call with no served release is
 * read and answered as the current stable line, so an in-process caller keeps
 * the shape it has today.
 */
export function servesGovernanceAgentArray(servedVersion: string | undefined): boolean {
  return servesReleaseBefore(servedVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION, 4, 0);
}

/** Whether this process serves any 4.x release. Until it does, its tool
 * listings and input parsing stay on the 3.x shape alone. */
export const SERVES_GOVERNANCE_AGENT_OBJECT = TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS
  .some(version => !servesGovernanceAgentArray(version));

/**
 * An account's governance agent in the served release's shape. Only `url` is
 * copied: credentials are write-only and never enter a response.
 */
export function governanceAgentForServedRelease(
  agent: { url: string } | undefined,
  servedVersion: string | undefined,
): { governance_agent?: { url: string } } | { governance_agents: Array<{ url: string }> } {
  const wire = agent && { url: agent.url };
  if (servesGovernanceAgentArray(servedVersion)) return { governance_agents: wire ? [wire] : [] };
  return wire ? { governance_agent: wire } : {};
}

/** What a 4.0 caller that sends only the 3.x array is told. */
export const GOVERNANCE_AGENT_ARRAY_REMOVED_MESSAGE = 'AdCP 4.0 replaces the governance_agents array with governance_agent, one object. '
  + 'Send governance_agent: { url, authentication } for the account\'s one governance agent.';

export function servesNamesBefore4_0(servedVersion: string | undefined): boolean {
  return servesReleaseBefore(servedVersion, 4, 0);
}

/** `record` with each 4.0 key in `renames` spelled the 3.x way. */
export function renameKeys<T extends Record<string, unknown>>(record: T, renames: Readonly<Record<string, string>>): T {
  if (!Object.keys(renames).some(key => key in record)) return record;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) out[renames[key] ?? key] = value;
  return out as T;
}

/** A 3.x request's field name, read as its 4.0 name. */
export function fieldNameIn4_0(name: string, renames: Readonly<Record<string, string>>): string {
  for (const [current, previous] of Object.entries(renames)) if (previous === name) return current;
  return name;
}
