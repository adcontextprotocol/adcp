import { z } from 'zod';
import { TOOL_INPUT_SHAPES, TOOL_REQUEST_SCHEMAS } from '@adcp/sdk/schemas';
import { customToolFor } from './custom-tool-helper.js';
import { handleListAccountChanges, handleListAccounts, handleSyncGovernance } from '../account-handlers.js';
import {
  accountRequestsForListAccounts,
  handleRequestAccount,
  listAccountsWantsRequests,
} from '../account-requests.js';
import { resolveServedAdcpVersion } from '../task-handlers.js';
import {
  GOVERNANCE_AGENT_ARRAY_REMOVED_MESSAGE,
  SERVES_GOVERNANCE_AGENT_OBJECT,
  servesGovernanceAgentArray,
} from '../served-field-renames.js';
import {
  supportsAccountChangeFeed,
  supportsAccountSurfaces33,
  type TrainingContext,
  type ToolArgs,
} from '../types.js';

/**
 * sync_governance input. The SDK's schema knows only the 3.x
 * `governance_agents` array, and a process that serves no 4.x release uses it
 * as is. One that does also lists the 4.0 `governance_agent` object, which has
 * the same agent schema. Each call is validated on the field of its own release
 * alone; the other is an unknown key and has no effect.
 */
function syncGovernanceSchema() {
  const shape = TOOL_REQUEST_SCHEMAS.sync_governance.shape;
  if (!SERVES_GOVERNANCE_AGENT_OBJECT) return shape;
  const account = shape.accounts.element;
  const agents = account.shape.governance_agents;
  const agentFields = { governance_agents: agents, governance_agent: agents.element };
  // Accepts anything here, so the other release's field cannot fail a call;
  // the metadata keeps the field's schema in the tool listing.
  const listedAs = (schema: z.ZodType) => {
    const { $schema: _dialect, ...json } = z.toJSONSchema(schema, { io: 'input' });
    return z.unknown().meta(json).optional();
  };
  const accounts = z.array(account.extend({
    governance_agents: listedAs(agentFields.governance_agents),
    governance_agent: listedAs(agentFields.governance_agent),
  })).max(100);
  return z.object({ ...shape, accounts }).superRefine((request, context) => {
    const version = resolveServedAdcpVersion(request);
    // An unsupported version is refused by version selection, after parsing.
    if (!version.ok) return;
    const field = servesGovernanceAgentArray(version.servedVersion) ? 'governance_agents' : 'governance_agent';
    request.accounts.forEach((entry, index) => {
      const at = (path: PropertyKey[], message: string) =>
        context.addIssue({ code: 'custom', message, path: ['accounts', index, ...path] });
      const result = agentFields[field].safeParse(entry[field]);
      // zod messages describe the schema, never the value, which holds credentials.
      for (const issue of result.error?.issues ?? []) at([field, ...issue.path], issue.message);
      if (field === 'governance_agent' && entry.governance_agent === undefined && entry.governance_agents !== undefined) {
        at(['governance_agents'], GOVERNANCE_AGENT_ARRAY_REMOVED_MESSAGE);
      }
    });
  });
}

function listAccountsSchema(storyboardCompat?: TrainingContext['storyboardCompat']) {
  const { account, ...baseShape } = TOOL_REQUEST_SCHEMAS.list_accounts.shape;
  return storyboardCompat?.version === '3.0'
    ? baseShape
    : { ...baseShape, account };
}

/** list_accounts, plus the caller's account requests on the 3.3 wire. */
async function listAccountsWithRequests(args: ToolArgs, ctx: TrainingContext): Promise<object> {
  const accounts = await handleListAccounts(args, ctx) as Record<string, unknown>;
  if (!supportsAccountSurfaces33(ctx.servedAdcpVersion) || !listAccountsWantsRequests(args)) return accounts;
  if (Array.isArray(accounts.errors) && !Array.isArray(accounts.accounts)) return accounts;
  return { ...accounts, ...await accountRequestsForListAccounts(args, ctx) };
}

// The SDK's request_account input shape predates allow_separate_account; MCP
// input parsing drops undeclared keys, so declare it here.
const REQUEST_ACCOUNT_SCHEMA = {
  ...TOOL_INPUT_SHAPES.request_account!,
  allow_separate_account: z.boolean().optional(),
};

export function requestAccountTool() {
  return customToolFor(
    'request_account',
    'Open an advertiser account (the seller matches or creates it) or change one by account_id, possibly after human review. Experimental (account.requests).',
    REQUEST_ACCOUNT_SCHEMA,
    handleRequestAccount,
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      enforceIdempotency: true,
      payloadErrorsAsSuccess: true,
      gatesOwnRelease: true,
    },
  );
}

export function listAccountsTool(storyboardCompat?: TrainingContext['storyboardCompat']) {
  return customToolFor(
    'list_accounts',
    'List accounts accessible to the authenticated agent. Supports status and sandbox filtering with cursor-based pagination.',
    listAccountsSchema(storyboardCompat),
    listAccountsWithRequests,
    {
      annotations: { readOnlyHint: true, idempotentHint: true },
      ...(storyboardCompat && { trainingContext: { storyboardCompat } }),
    },
  );
}

export function listAccountChangesTool(storyboardCompat?: TrainingContext['storyboardCompat']) {
  return customToolFor(
    'list_account_changes',
    'List durable ordered changes to authoritative AdCP-visible state for one shared account. Use a latest checkpoint before snapshot bootstrap and drain after notifications.',
    {
      adcp_version: TOOL_REQUEST_SCHEMAS.list_accounts.shape.adcp_version,
      adcp_major_version: TOOL_REQUEST_SCHEMAS.list_accounts.shape.adcp_major_version,
      account: TOOL_REQUEST_SCHEMAS.list_accounts.shape.account.unwrap(),
      cursor: z.string().min(1).max(4096).optional(),
      starting_position: z.enum(['earliest', 'latest']).optional(),
      resource_types: z.array(
        z.string().min(1).max(100).regex(/^[a-z][a-z0-9_.-]{0,99}$/),
      ).min(1).max(50).refine(values => new Set(values).size === values.length, {
        message: 'resource_types must contain unique values',
      }).optional(),
      max_results: z.number().int().min(1).max(100).optional(),
      context: z.unknown().optional(),
      ext: z.unknown().optional(),
    },
    (args: ToolArgs, ctx: TrainingContext) => {
      const version = resolveServedAdcpVersion(args as unknown as Record<string, unknown>);
      if (!version.ok) {
        const error = {
          code: 'VERSION_UNSUPPORTED',
          message: version.message,
          field: version.field,
          details: version.details,
          recovery: 'correctable',
        };
        return {
          status: 'failed',
          adcp_error: error,
          errors: [error],
        };
      }
      if (!supportsAccountChangeFeed(version.servedVersion)) {
        const error = {
          code: 'UNSUPPORTED_FEATURE',
          message: 'list_account_changes requires AdCP 3.2 or later',
          field: 'adcp_version',
          details: { served_adcp_version: version.servedVersion },
          recovery: 'correctable',
        };
        return {
          status: 'failed',
          adcp_version: version.servedVersion,
          adcp_error: error,
          errors: [error],
        };
      }
      return {
        ...handleListAccountChanges(args, { ...ctx, servedAdcpVersion: version.servedVersion }) as Record<string, unknown>,
        adcp_version: version.servedVersion,
      };
    },
    {
      annotations: { readOnlyHint: true, idempotentHint: true },
      payloadErrorsAsSuccess: true,
      // Pre-3.2 callers get UNSUPPORTED_FEATURE from the handler.
      gatesOwnRelease: true,
      ...(storyboardCompat && { trainingContext: { storyboardCompat } }),
    },
  );
}

export function syncGovernanceTool(storyboardCompat?: TrainingContext['storyboardCompat']) {
  return customToolFor(
    'sync_governance',
    'Register one governance agent endpoint on each account. Uses replace semantics and supplies the relationship used to require signed authorization before governed commitments.',
    syncGovernanceSchema(),
    handleSyncGovernance,
    {
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      enforceIdempotency: true,
      ...(storyboardCompat && { trainingContext: { storyboardCompat } }),
    },
  );
}
