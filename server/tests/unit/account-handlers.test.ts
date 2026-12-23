import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import {
  createTrainingAgentServer,
  invalidateCache,
  clearTaskStore,
} from '../../src/training-agent/task-handlers.js';
import {
  clearSessions,
  getSession,
  runWithSessionContext,
  sessionKeyFromArgs,
} from '../../src/training-agent/state.js';
import {
  clearAccountStore,
  clearProcessLocalAccountStore,
  handleSyncGovernance,
  MAX_ACCOUNT_WEBHOOK_PROOF_CANDIDATES_PER_SYNC,
  resolveGovernanceAgentsForAccount,
  seedAccountFixture,
} from '../../src/training-agent/account-handlers.js';
import {
  InMemoryGovernanceBindingStore,
  setGovernanceBindingStore,
  type GovernanceBindingStore,
} from '../../src/training-agent/governance-binding-store.js';
import { accountScopeFromRef } from '../../src/training-agent/account-scope.js';
import { MUTATING_TOOLS, clearIdempotencyCache } from '../../src/training-agent/idempotency.js';
import type { TrainingContext } from '../../src/training-agent/types.js';

// Runtime validation against the canonical error-details schemas.
// Catches drift between the handler's emitted shape and the spec's
// JSON Schema (additionalProperties: false on
// billing-not-permitted-for-agent.json is the load-bearing clamp;
// shape assertions in tests prove the handler emits the right keys
// today, but a live ajv validation proves they MUST stay consistent
// as the schemas evolve).
const SCHEMA_BASE_DIR = join(process.cwd(), 'static/schemas/source');

async function validateAgainstErrorDetails(
  data: unknown,
  schemaPath: string,
): Promise<{ valid: boolean; errors: string }> {
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    loadSchema: async (uri: string) => {
      if (!uri.startsWith('/schemas/')) throw new Error(`Cannot load: ${uri}`);
      const p = join(SCHEMA_BASE_DIR, uri.replace('/schemas/', ''));
      return JSON.parse(readFileSync(p, 'utf8'));
    },
  });
  addFormats(ajv);
  const schema = JSON.parse(readFileSync(join(SCHEMA_BASE_DIR, schemaPath), 'utf8'));
  const validate = await ajv.compileAsync(schema);
  const ok = validate(data);
  if (ok) return { valid: true, errors: '' };
  const errs = (validate.errors ?? [])
    .map(e => `${e.instancePath || '(root)'}: ${e.message}`)
    .join('; ');
  return { valid: false, errors: errs };
}

const DEFAULT_CTX: TrainingContext = { mode: 'open' };

function withIdempotencyKey(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
  if (!MUTATING_TOOLS.has(toolName)) return args;
  if (args.idempotency_key !== undefined) return args;
  return { ...args, idempotency_key: `test-${randomUUID()}` };
}

/**
 * Simulate CallTool request on an MCP server.
 */
async function simulateCallTool(
  server: ReturnType<typeof createTrainingAgentServer>,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ result: Record<string, unknown>; isError?: boolean }> {
  const requestHandlers = (server as any)._requestHandlers as Map<string, Function>;
  const handler = requestHandlers.get('tools/call');
  if (!handler) {
    throw new Error('CallTool handler not found');
  }
  const response = await handler(
    { method: 'tools/call', params: { name: toolName, arguments: withIdempotencyKey(toolName, args) } },
    {},
  );
  const text = response.content?.[0]?.text;
  const parsed: Record<string, unknown> = response.structuredContent
    ? (response.structuredContent as Record<string, unknown>)
    : (text ? JSON.parse(text) : {});
  const result = (parsed.adcp_error as Record<string, unknown> | undefined) ?? parsed;
  return {
    result,
    isError: response.isError,
  };
}

// ── sync_accounts ──────────────────────────────────────────────────

describe('sync_accounts', () => {
  let server: ReturnType<typeof createTrainingAgentServer>;

  beforeEach(() => {
    clearSessions();
    clearAccountStore();
    clearTaskStore();
    clearIdempotencyCache();
    invalidateCache();
    server = createTrainingAgentServer(DEFAULT_CTX);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('sandbox account is active immediately', async () => {
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com', name: 'Acme' },
        operator: 'agency-one',
        billing: 'operator',
        sandbox: true,
      }],
    });

    expect(result.accounts).toHaveLength(1);
    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.status).toBe('active');
    expect(acct.sandbox).toBe(true);
    expect(acct.account_id).toBeTruthy();
    expect(acct.action).toBe('created');
    expect(acct.rate_card).toBe('sandbox');
    expect(acct.credit_limit).toBeUndefined();
    expect(acct.setup).toBeUndefined();
  });

  it('keeps brand countries, operator units, and fixed currency in the natural key', async () => {
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [
        {
          brand: { domain: 'nova-athletics.example', countries: ['NL'] },
          operator: 'nova-athletics.example',
          operator_unit: { id: '234284238', name: 'Nova EMEA' },
          currency: 'EUR',
          billing: 'operator',
          sandbox: true,
        },
        {
          brand: { domain: 'nova-athletics.example', countries: ['BE'] },
          operator: 'nova-athletics.example',
          operator_unit: { id: '234284238', name: 'Nova EMEA' },
          currency: 'EUR',
          billing: 'operator',
          sandbox: true,
        },
      ],
    });

    const accounts = result.accounts as Record<string, unknown>[];
    expect(accounts).toHaveLength(2);
    expect(new Set(accounts.map(account => account.account_id)).size).toBe(2);
    expect(accounts[0]).toMatchObject({
      brand: { domain: 'nova-athletics.example', countries: ['NL'] },
      operator: 'nova-athletics.example',
      operator_unit: { id: '234284238', name: 'Nova EMEA' },
      currency: 'EUR',
    });

    const { result: listed } = await simulateCallTool(server, 'list_accounts', {});
    expect((listed.accounts as Record<string, unknown>[])).toEqual(expect.arrayContaining([
      expect.objectContaining({
        account_id: accounts[0].account_id,
        brand: { domain: 'nova-athletics.example', countries: ['NL'] },
        operator: 'nova-athletics.example',
        operator_unit: { id: '234284238', name: 'Nova EMEA' },
        currency: 'EUR',
        sandbox: true,
      }),
    ]));
  });

  it('uses only BrandKey fields from a broader 3.x BrandRef for account identity', async () => {
    const base = {
      operator: 'pinnacle-agency.example',
      operator_unit: { id: 'seat_emea_01', name: 'EMEA' },
      currency: 'EUR',
      billing: 'operator',
      sandbox: true,
    };
    const { result: first } = await simulateCallTool(server, 'sync_accounts', {
      adcp_version: '3.1',
      accounts: [{
        ...base,
        brand: {
          domain: 'nova-athletics.example',
          brand_id: 'running',
          countries: ['DE', 'NL'],
          industries: ['sports'],
        },
      }],
    });
    const firstAccount = (first.accounts as Record<string, unknown>[])[0];

    const { result: second } = await simulateCallTool(server, 'sync_accounts', {
      adcp_version: '3.1',
      accounts: [{
        ...base,
        brand: {
          domain: 'nova-athletics.example',
          brand_id: 'running',
          countries: ['DE', 'NL'],
          industries: ['retail'],
          brand_kit_override: { tagline: 'A mutable campaign tagline' },
        },
      }],
    });
    const secondAccount = (second.accounts as Record<string, unknown>[])[0];

    expect(firstAccount.action).toBe('created');
    expect(secondAccount.action).toBe('updated');
    expect(secondAccount.account_id).toBe(firstAccount.account_id);
    expect(secondAccount).toHaveProperty('brand');
    expect(secondAccount).toHaveProperty('operator', 'pinnacle-agency.example');
    expect(secondAccount).not.toHaveProperty('operator_identity');
    expect(secondAccount).not.toHaveProperty('advertiser_identity');
  });

  it('non-sandbox account is pending_approval with setup URL', async () => {
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com', name: 'Acme' },
        operator: 'agency-one',
        billing: 'operator',
      }],
    });

    expect(result.accounts).toHaveLength(1);
    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.status).toBe('pending_approval');
    expect(acct.sandbox).toBeUndefined();
    expect(acct.account_id).toBeTruthy();
    expect(acct.action).toBe('created');
    expect(acct.rate_card).toBe('standard');
    expect(acct.credit_limit).toEqual({ amount: 100000, currency: 'USD' });

    const setup = acct.setup as Record<string, unknown>;
    expect(setup).toBeDefined();
    expect(setup.url).toMatch(/^https:\/\//);
    expect(setup.message).toBeTruthy();
    expect(setup.expires_at).toBeTruthy();
  });

  it('duplicate account sync updates rather than creates', async () => {
    // First sync — creates
    const { result: first } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'operator',
        sandbox: true,
      }],
    });
    const firstAcct = (first.accounts as Record<string, unknown>[])[0];
    expect(firstAcct.action).toBe('created');
    const accountId = firstAcct.account_id;

    // Second sync — updates, same account_id preserved
    const { result: second } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'agent',
        sandbox: true,
      }],
    });
    const secondAcct = (second.accounts as Record<string, unknown>[])[0];
    expect(secondAcct.action).toBe('updated');
    expect(secondAcct.account_id).toBe(accountId);
    expect(secondAcct.billing).toBe('agent');
  });

  it('declines a settings-update attribute change with UNSUPPORTED_FEATURE and rejects an operator', async () => {
    const { result: created } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com', countries: ['US'] },
        operator: 'agency-one',
        billing: 'operator',
        sandbox: true,
      }],
    });
    const accountId = (created.accounts as Record<string, unknown>[])[0].account_id;

    const { result: attribute } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        account: { account_id: accountId },
        brand: { domain: 'acme.com', countries: ['US', 'CA'] },
      }],
    });
    const attributeRow = (attribute.accounts as Record<string, unknown>[])[0];
    expect(attributeRow.action).toBe('failed');
    expect(attributeRow).not.toHaveProperty('status');
    const attributeErrors = attributeRow.errors as Array<{ code: string; field: string }>;
    expect(attributeErrors[0].code).toBe('UNSUPPORTED_FEATURE');
    expect(attributeErrors[0].field).toBe('brand');

    const { result: operator } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        account: { account_id: accountId },
        operator: 'agency-two',
      }],
    });
    const operatorErrors = (operator.accounts as Record<string, unknown>[])[0].errors as Array<{ code: string }>;
    expect(operatorErrors[0].code).toBe('INVALID_REQUEST');
  });

  it('rejects account with missing brand.domain', async () => {
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: {},
        operator: 'agency-one',
        billing: 'operator',
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.action).toBe('failed');
    expect(acct.status).toBe('rejected');
    const errors = acct.errors as Array<{ code: string; message: string }>;
    expect(errors[0].code).toBe('INVALID_REQUEST');
    expect(errors[0].message).toContain('brand.domain');
  });

  it('rejects account with missing operator', async () => {
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: '',
        billing: 'operator',
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.action).toBe('failed');
    expect(acct.status).toBe('rejected');
    const errors = acct.errors as Array<{ code: string; message: string }>;
    expect(errors[0].code).toBe('INVALID_REQUEST');
    expect(errors[0].message).toContain('operator');
  });

  it('rejects unsupported payment_terms', async () => {
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'operator',
        payment_terms: 'net_120',
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.action).toBe('failed');
    expect(acct.status).toBe('rejected');
    const errors = acct.errors as Array<{ code: string; message: string }>;
    expect(errors[0].code).toBe('PAYMENT_TERMS_NOT_SUPPORTED');
  });

  // ── Billing-gate dispatch (BILLING_NOT_SUPPORTED, BILLING_NOT_PERMITTED_FOR_AGENT) ──

  it('rejects billing values not in supported_billing with BILLING_NOT_SUPPORTED', async () => {
    // The legacy /mcp route advertises supported_billing: [agent, operator, advertiser].
    // Anything outside that list (rare — schema enum already gates on the
    // canonical three values) triggers the capability gate. We exercise the
    // gate by submitting an out-of-enum value via raw tool args, bypassing
    // schema validation — the same path a non-conformant SDK might take.
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'unsupported_value',
        sandbox: true,
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.action).toBe('failed');
    expect(acct.status).toBe('rejected');
    const errors = acct.errors as Array<{
      code: string;
      message: string;
      recovery: string;
      details: { scope: string; supported_billing: string[] };
    }>;
    expect(errors[0].code).toBe('BILLING_NOT_SUPPORTED');
    expect(errors[0].recovery).toBe('correctable');
    expect(errors[0].details.scope).toBe('capability');
    expect(errors[0].details.supported_billing).toEqual(['agent', 'operator', 'advertiser']);
  });

  it('per-account gate: operator with no direct billing → BILLING_NOT_SUPPORTED scope: "account"', async () => {
    // The training-agent's account-billing-relationships.ts treats any
    // operator domain ending in `-no-direct-billing.example` as having
    // no direct billing relationship for `billing: operator`. Submits
    // expose the per-account sub-gate without the capability gate
    // firing first (the value IS in supported_billing).
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency.regional-no-direct-billing.example',
        billing: 'operator',
        sandbox: true,
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.action).toBe('failed');
    expect(acct.status).toBe('rejected');
    const errors = acct.errors as Array<{
      code: string;
      recovery: string;
      details: { scope: string; supported_billing: string[] };
    }>;
    expect(errors[0].code).toBe('BILLING_NOT_SUPPORTED');
    expect(errors[0].recovery).toBe('correctable');
    expect(errors[0].details.scope).toBe('account');
    expect(errors[0].details.supported_billing).toEqual(['agent', 'operator', 'advertiser']);
  });

  it('per-account gate: same operator with billing: agent passes (gate is operator-billing-specific)', async () => {
    // The convention only restricts `billing: operator` for no-direct-
    // billing operators; agent and advertiser billing don't depend on
    // per-operator onboarding state. This test pins the scope to the
    // operator-billing combo so a future broadening doesn't silently
    // break unrelated paths.
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency.regional-no-direct-billing.example',
        billing: 'agent',
        sandbox: true,
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.status).toBe('active');
    expect(acct.billing).toBe('agent');
  });

  it('per-account gate: operator without the convention suffix passes', async () => {
    // Pin: only operators ending in -no-direct-billing.example trigger
    // the gate. This test guards against accidental over-broadening
    // (e.g., a future regex tweak that matches "no-direct" anywhere).
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency.no-direct-billing-but-not-suffix.example',
        billing: 'operator',
        sandbox: true,
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.status).toBe('active');
    expect(acct.billing).toBe('operator');
  });

  it('per-account gate composes with per-agent gate: passthrough principal still gets per-agent rejection on agent billing', async () => {
    // Compositional test: a passthrough-only principal submitting
    // billing: agent against a no-direct-billing operator gets the
    // per-agent gate fire (account-scope gate doesn't apply because
    // billing is `agent`, not `operator`). Confirms gate ordering
    // doesn't hide the per-agent rejection.
    const passthroughCtx: TrainingContext = {
      mode: 'open',
      principal: 'static:demo:demo-billing-passthrough-v1',
    };
    const passthroughServer = createTrainingAgentServer(passthroughCtx);

    const { result } = await simulateCallTool(passthroughServer, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency.regional-no-direct-billing.example',
        billing: 'agent',
        sandbox: true,
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.status).toBe('rejected');
    const errors = acct.errors as Array<{ code: string }>;
    expect(errors[0].code).toBe('BILLING_NOT_PERMITTED_FOR_AGENT');
  });

  it('passthrough-only principal: rejects billing: agent with BILLING_NOT_PERMITTED_FOR_AGENT', async () => {
    const passthroughCtx: TrainingContext = {
      mode: 'open',
      principal: 'static:demo:demo-billing-passthrough-v1',
    };
    const passthroughServer = createTrainingAgentServer(passthroughCtx);

    const { result } = await simulateCallTool(passthroughServer, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'agent',
        sandbox: true,
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.action).toBe('failed');
    expect(acct.status).toBe('rejected');
    const errors = acct.errors as Array<{
      code: string;
      message: string;
      recovery: string;
      details: Record<string, unknown>;
    }>;
    expect(errors[0].code).toBe('BILLING_NOT_PERMITTED_FOR_AGENT');
    expect(errors[0].recovery).toBe('correctable');
    // Strict equality on the full details object enforces the
    // additionalProperties: false clamp on
    // error-details/billing-not-permitted-for-agent.json — any new key
    // emitted by the handler (rate_card, credit_limit, etc.) would fail
    // this assertion immediately rather than slipping through five
    // separate toBeUndefined checks.
    expect(errors[0].details).toEqual({
      rejected_billing: 'agent',
      suggested_billing: 'operator',
    });
  });

  it('passthrough-only principal: rejects billing: advertiser with the same shape', async () => {
    const passthroughCtx: TrainingContext = {
      mode: 'open',
      principal: 'static:demo:demo-billing-passthrough-v1',
    };
    const passthroughServer = createTrainingAgentServer(passthroughCtx);

    const { result } = await simulateCallTool(passthroughServer, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'advertiser',
        sandbox: true,
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.status).toBe('rejected');
    const errors = acct.errors as Array<{ code: string; details: Record<string, unknown> }>;
    expect(errors[0].code).toBe('BILLING_NOT_PERMITTED_FOR_AGENT');
    expect(errors[0].details.rejected_billing).toBe('advertiser');
    expect(errors[0].details.suggested_billing).toBe('operator');
  });

  it('passthrough-only principal: billing: operator passes (autonomous recovery)', async () => {
    const passthroughCtx: TrainingContext = {
      mode: 'open',
      principal: 'static:demo:demo-billing-passthrough-v1',
    };
    const passthroughServer = createTrainingAgentServer(passthroughCtx);

    const { result } = await simulateCallTool(passthroughServer, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'operator',
        sandbox: true,
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.action).toBe('created');
    expect(acct.status).toBe('active');
    expect(acct.billing).toBe('operator');
  });

  it('agent-billable principal: any supported billing passes (no per-agent gate)', async () => {
    const billableCtx: TrainingContext = {
      mode: 'open',
      principal: 'static:demo:demo-billing-agent-billable-v1',
    };
    const billableServer = createTrainingAgentServer(billableCtx);

    for (const billing of ['agent', 'operator', 'advertiser'] as const) {
      const { result } = await simulateCallTool(billableServer, 'sync_accounts', {
        accounts: [{
          brand: { domain: `${billing}.example.com` },
          operator: 'agency-one',
          billing,
          sandbox: true,
        }],
      });
      const acct = (result.accounts as Record<string, unknown>[])[0];
      expect(acct.status).toBe('active');
      expect(acct.billing).toBe(billing);
    }
  });

  it('dry_run does not suppress billing-gate rejections', async () => {
    // Per the spec contract, validation errors fire pre-persistence —
    // dry_run is for previewing successful upserts, not for skipping
    // gates. Both gates `continue` before the dry_run branch, so this
    // test locks the ordering in.
    const passthroughCtx: TrainingContext = {
      mode: 'open',
      principal: 'static:demo:demo-billing-passthrough-v1',
    };
    const passthroughServer = createTrainingAgentServer(passthroughCtx);

    const { result } = await simulateCallTool(passthroughServer, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'agent',
        sandbox: true,
      }],
      dry_run: true,
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.status).toBe('rejected');
    const errors = acct.errors as Array<{ code: string }>;
    expect(errors[0].code).toBe('BILLING_NOT_PERMITTED_FOR_AGENT');
  });

  it('multi-account batching: rejected sibling does not poison passing entries', async () => {
    // sync_accounts is a per-account upsert loop with `continue` on
    // rejection. A batch with [passing, rejected, passing] entries MUST
    // produce three results in input order — the rejected middle entry
    // must not abort processing of the third entry, and the result
    // ordering must match the request ordering so callers can correlate
    // by index.
    const passthroughCtx: TrainingContext = {
      mode: 'open',
      principal: 'static:demo:demo-billing-passthrough-v1',
    };
    const passthroughServer = createTrainingAgentServer(passthroughCtx);

    const { result } = await simulateCallTool(passthroughServer, 'sync_accounts', {
      accounts: [
        { brand: { domain: 'first.com' }, operator: 'agency-one', billing: 'operator', sandbox: true },
        { brand: { domain: 'middle.com' }, operator: 'agency-one', billing: 'agent', sandbox: true },
        { brand: { domain: 'last.com' }, operator: 'agency-one', billing: 'operator', sandbox: true },
      ],
    });

    const accts = result.accounts as Record<string, unknown>[];
    expect(accts).toHaveLength(3);

    // First (passing): provisioned
    expect((accts[0].brand as Record<string, unknown>).domain).toBe('first.com');
    expect(accts[0].status).toBe('active');

    // Second (rejected): per-agent gate fired
    expect((accts[1].brand as Record<string, unknown>).domain).toBe('middle.com');
    expect(accts[1].status).toBe('rejected');
    const middleErrors = accts[1].errors as Array<{ code: string }>;
    expect(middleErrors[0].code).toBe('BILLING_NOT_PERMITTED_FOR_AGENT');

    // Third (passing): provisioned, despite the rejected sibling above
    expect((accts[2].brand as Record<string, unknown>).domain).toBe('last.com');
    expect(accts[2].status).toBe('active');
  });

  it('error.details payloads validate against the canonical JSON schemas', async () => {
    // Capability-gate error.details must conform to billing-not-supported.json.
    const { result: capResult } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'unsupported_value',
        sandbox: true,
      }],
    });
    const capAcct = (capResult.accounts as Record<string, unknown>[])[0];
    const capDetails = (capAcct.errors as Array<{ details: unknown }>)[0].details;
    const capCheck = await validateAgainstErrorDetails(
      capDetails,
      'error-details/billing-not-supported.json',
    );
    expect(capCheck.valid, capCheck.errors).toBe(true);

    // Per-agent-gate error.details must conform to
    // billing-not-permitted-for-agent.json. additionalProperties: false
    // on that schema is the load-bearing clamp the runtime validation
    // catches if the handler ever leaks a commercial-state field.
    const passthroughCtx: TrainingContext = {
      mode: 'open',
      principal: 'static:demo:demo-billing-passthrough-v1',
    };
    const passthroughServer = createTrainingAgentServer(passthroughCtx);
    const { result: pgResult } = await simulateCallTool(passthroughServer, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'agent',
        sandbox: true,
      }],
    });
    const pgAcct = (pgResult.accounts as Record<string, unknown>[])[0];
    const pgDetails = (pgAcct.errors as Array<{ details: unknown }>)[0].details;
    const pgCheck = await validateAgainstErrorDetails(
      pgDetails,
      'error-details/billing-not-permitted-for-agent.json',
    );
    expect(pgCheck.valid, pgCheck.errors).toBe(true);
  });

  it('unrecognized principal: no per-agent gate fires (uniform-response rule)', async () => {
    // Principals without a commercial-relationship record fall through
    // to the seller-wide capability gate only. This is the spec's bright
    // line for BILLING_NOT_PERMITTED_FOR_AGENT — emit only when agent
    // identity AND a record both exist; otherwise return
    // BILLING_NOT_SUPPORTED (the broader code) so the per-agent code
    // does not act as an onboarding oracle for unrecognized callers.
    const unknownCtx: TrainingContext = { mode: 'open', principal: 'static:primary' };
    const unknownServer = createTrainingAgentServer(unknownCtx);

    const { result } = await simulateCallTool(unknownServer, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'agent',
        sandbox: true,
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.status).toBe('active');
    expect(acct.billing).toBe('agent');
  });

  it('dry_run previews without persisting', async () => {
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'operator',
        sandbox: true,
      }],
      dry_run: true,
    });

    expect(result.dry_run).toBe(true);
    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.action).toBe('created');
    expect(acct.status).toBe('active');
    // No account_id assigned in dry run
    expect(acct.account_id).toBeUndefined();

    // Verify nothing persisted — second real call should still see 'created'
    const { result: real } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'operator',
        sandbox: true,
      }],
    });
    const realAcct = (real.accounts as Record<string, unknown>[])[0];
    expect(realAcct.action).toBe('created');
  });

  it('echoes billing_entity without bank details', async () => {
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'operator',
        billing_entity: {
          name: 'Acme Inc.',
          address: '123 Main St',
          bank: { routing: '123456', account: '789' },
        },
        sandbox: true,
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    const entity = acct.billing_entity as Record<string, unknown>;
    expect(entity.name).toBe('Acme Inc.');
    expect(entity.address).toBe('123 Main St');
    expect(entity.bank).toBeUndefined();
  });

  it('updates notification configs by explicit account ref', async () => {
    const { result: created } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'operator',
        sandbox: true,
      }],
    });
    const accountId = ((created.accounts as Record<string, unknown>[])[0].account_id) as string;

    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        account: { account_id: accountId },
        notification_configs: [{
          subscriber_id: 'buyer-primary',
          url: 'https://buyer.example.com/webhooks/creative',
          event_types: ['creative.status_changed', 'creative.purged'],
          active: false,
        }],
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.action).toBe('updated');
    expect(acct.account_id).toBe(accountId);
    expect(acct.notification_configs).toEqual([{
      subscriber_id: 'buyer-primary',
      url: 'https://buyer.example.com/webhooks/creative',
      event_types: ['creative.status_changed', 'creative.purged'],
      active: false,
    }]);
  });

  it('filters list_accounts exactly by account_id and natural key', async () => {
    const { result: created } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [
        {
          brand: { domain: 'acme.com', brand_id: 'acme_main' },
          operator: 'agency-one',
          billing: 'operator',
          sandbox: true,
        },
        {
          brand: { domain: 'bravo.com' },
          operator: 'agency-two',
          billing: 'operator',
          sandbox: true,
        },
      ],
    });
    const createdAccounts = created.accounts as Record<string, unknown>[];
    const accountId = createdAccounts[0].account_id as string;

    const { result: byId } = await simulateCallTool(server, 'list_accounts', {
      account: { account_id: accountId },
    });
    expect(byId.accounts).toHaveLength(1);
    expect((byId.accounts as Record<string, unknown>[])[0].account_id).toBe(accountId);

    const { result: byNaturalKey } = await simulateCallTool(server, 'list_accounts', {
      account: {
        brand: { domain: 'acme.com', brand_id: 'acme_main' },
        operator: 'agency-one',
        sandbox: true,
      },
    });
    expect(byNaturalKey.accounts).toHaveLength(1);
    expect((byNaturalKey.accounts as Record<string, unknown>[])[0].account_id).toBe(accountId);
  });

  it('echoes notification auth schemes without write-only credentials', async () => {
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'operator',
        sandbox: true,
        notification_configs: [{
          subscriber_id: 'buyer-primary',
          url: 'https://buyer.example.com/webhooks/creative',
          event_types: ['creative.status_changed'],
          authentication: {
            schemes: ['Bearer'],
            credentials: 'AbCdEf0123456789AbCdEf0123456789',
          },
          active: false,
        }],
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.notification_configs).toEqual([{
      subscriber_id: 'buyer-primary',
      url: 'https://buyer.example.com/webhooks/creative',
      event_types: ['creative.status_changed'],
      authentication: { schemes: ['Bearer'] },
      active: false,
    }]);
  });

  it('updates accounts discovered from list_accounts by account_id', async () => {
    const { result: listed } = await simulateCallTool(server, 'list_accounts', {});
    const accountId = ((listed.accounts as Record<string, unknown>[])[0].account_id) as string;

    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        account: { account_id: accountId },
        notification_configs: [{
          subscriber_id: 'buyer-primary',
          url: 'https://buyer.example.com/webhooks/creative',
          event_types: ['creative.status_changed'],
          active: false,
        }],
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.action).toBe('updated');
    expect(acct.account_id).toBe(accountId);
    expect(acct.notification_configs).toEqual([{
      subscriber_id: 'buyer-primary',
      url: 'https://buyer.example.com/webhooks/creative',
      event_types: ['creative.status_changed'],
      active: false,
    }]);
  });

  it('rejects active notification configs when endpoint proof of control fails', async () => {
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'operator',
        sandbox: true,
        notification_configs: [{
          subscriber_id: 'buyer-primary',
          url: 'http://127.0.0.1:1/webhooks/creative',
          event_types: ['creative.status_changed'],
          active: true,
        }],
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.action).toBe('failed');
    expect(acct.status).toBe('rejected');
    expect(acct.errors).toEqual([expect.objectContaining({
      code: 'VALIDATION_ERROR',
      field: 'notification_configs[0].url',
      message: 'webhook endpoint proof of control failed',
    })]);
  });

  it('rejects an amplified activation batch before sending any challenges', async () => {
    const accounts = Array.from(
      { length: MAX_ACCOUNT_WEBHOOK_PROOF_CANDIDATES_PER_SYNC + 1 },
      (_, index) => ({
        brand: { domain: `proof-budget-${index}.example` },
        operator: 'agency-one.example',
        billing: 'operator',
        sandbox: true,
        notification_configs: [{
          subscriber_id: `subscriber-${index}`,
          url: `https://receiver-${index}.example/webhook`,
          event_types: ['creative.status_changed'],
          active: true,
        }],
      }),
    );

    const { result } = await simulateCallTool(server, 'sync_accounts', { accounts });
    expect(result).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'accounts',
      recovery: 'correctable',
      details: { limit: MAX_ACCOUNT_WEBHOOK_PROOF_CANDIDATES_PER_SYNC },
      message: expect.stringContaining(
        `At most ${MAX_ACCOUNT_WEBHOOK_PROOF_CANDIDATES_PER_SYNC}`,
      ),
    });
  });

  it('rejects loopback notification configs in an unknown runtime', async () => {
    vi.stubEnv('NODE_ENV', 'staging');

    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'operator',
        sandbox: true,
        notification_configs: [{
          subscriber_id: 'buyer-primary',
          url: 'http://127.0.0.1:9999/webhook',
          event_types: ['creative.status_changed'],
          active: false,
        }],
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.action).toBe('failed');
    expect(acct.errors).toEqual([expect.objectContaining({
      code: 'VALIDATION_ERROR',
      field: 'notification_configs[0].url',
      message: 'url must use HTTPS',
    })]);
  });

  it('allows loopback notification configs in explicit development mode', async () => {
    vi.stubEnv('NODE_ENV', 'development');

    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acme.com' },
        operator: 'agency-one',
        billing: 'operator',
        sandbox: true,
        notification_configs: [{
          subscriber_id: 'buyer-primary',
          url: 'http://127.0.0.1:9999/webhook',
          event_types: ['creative.status_changed'],
          active: false,
        }],
      }],
    });

    const acct = (result.accounts as Record<string, unknown>[])[0];
    expect(acct.action).toBe('created');
    expect(acct.notification_configs).toEqual([expect.objectContaining({
      url: 'http://127.0.0.1:9999/webhook',
    })]);
  });
});

// ── sync_governance ────────────────────────────────────────────────

describe('sync_governance', () => {
  let server: ReturnType<typeof createTrainingAgentServer>;

  beforeEach(() => {
    clearSessions();
    clearAccountStore();
    clearTaskStore();
    clearIdempotencyCache();
    invalidateCache();
    server = createTrainingAgentServer(DEFAULT_CTX);
  });

  async function createSandboxAccount(domain = 'acme.com', operator = 'agency-one') {
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain },
        operator,
        billing: 'operator',
        sandbox: true,
      }],
    });
    return (result.accounts as Record<string, unknown>[])[0];
  }

  it('registers the governance agent after controller seeding into a different open-mode partition', async () => {
    // seed_account keys off empty args (`open:default`). sync_governance keys
    // off accounts[0].account.brand.domain (`open:<domain>`). Training mode
    // hides the split because both collapse to training:${userId}:${moduleId}.
    const account = {
      brand: { domain: 'acmeoutdoor.example' },
      operator: 'pinnacle-agency.example',
      sandbox: true,
    };
    expect(sessionKeyFromArgs({}, 'open')).toBe('open:default');
    expect(sessionKeyFromArgs({ accounts: [{ account }] }, 'open')).toBe('open:acmeoutdoor.example');

    const seeded = await seedAccountFixture({
      params: {
        account_id: 'acc_sales_dooh_partition',
        fixture: {
          brand: account.brand,
          operator: account.operator,
          billing: 'operator',
          sandbox: true,
          status: 'active',
        },
      },
    }, DEFAULT_CTX);
    expect(seeded.success).toBe(true);

    const { result } = await simulateCallTool(server, 'sync_governance', {
      accounts: [{
        account,
        governance_agents: [{
          url: 'https://test-agent.adcontextprotocol.org',
          authentication: { schemes: ['bearer'], credentials: 'gov-token-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' },
        }],
      }],
    });

    expect(result.accounts).toHaveLength(1);
    const govResult = (result.accounts as Record<string, unknown>[])[0];
    expect(govResult.status).toBe('synced');
  });

  it('registers the governance agent on an existing account', async () => {
    await createSandboxAccount();

    const { result } = await simulateCallTool(server, 'sync_governance', {
      accounts: [{
        account: { brand: { domain: 'acme.com' }, operator: 'agency-one', sandbox: true },
        governance_agents: [{
          url: 'https://governance.example/mcp',
          authentication: { schemes: ['bearer'], credentials: 'tok_123' },
        }],
      }],
    });

    expect(result.accounts).toHaveLength(1);
    const govResult = (result.accounts as Record<string, unknown>[])[0];
    expect(govResult.status).toBe('synced');

    const agents = govResult.governance_agents as Array<{ url: string }>;
    expect(agents).toHaveLength(1);
    expect(agents[0].url).toBe('https://governance.example/mcp');
  });

  it('restores one authoritative governance binding through every account alias after restart', async () => {
    const created = await createSandboxAccount();
    const account = { brand: { domain: 'acme.com' }, operator: 'agency-one', sandbox: true };
    await simulateCallTool(server, 'sync_governance', {
      accounts: [{
        account,
        governance_agents: [{
          url: 'https://governance.example/mcp',
          authentication: { schemes: ['bearer'], credentials: 'tok_restart' },
        }],
      }],
    });

    clearProcessLocalAccountStore();
    server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'query_account_governance_binding',
      params: { account },
    });

    expect((result.simulated as { governance_agents?: unknown }).governance_agents).toEqual([
      { url: 'https://governance.example/mcp' },
    ]);

    const partialRefAgents = await runWithSessionContext(async () => {
      const partialRef = { brand: { domain: 'acme.com' } };
      const key = sessionKeyFromArgs(partialRef, 'open');
      await getSession(key);
      return resolveGovernanceAgentsForAccount(key, undefined, partialRef as never);
    });
    const restoredAgent = {
      url: 'https://governance.example/mcp',
      authentication: { schemes: ['Bearer'], credentials: 'tok_restart' },
    };
    expect(partialRefAgents).toEqual([restoredAgent]);
    await expect(resolveGovernanceAgentsForAccount(
      sessionKeyFromArgs({ account }, 'open'),
      undefined,
      account,
    )).resolves.toEqual([restoredAgent]);
    await expect(resolveGovernanceAgentsForAccount(
      sessionKeyFromArgs({ account: { account_id: String(created.account_id) } }, 'open'),
      undefined,
      { account_id: String(created.account_id) },
    )).resolves.toEqual([restoredAgent]);
  });

  it('replaces the governance agent on second call', async () => {
    await createSandboxAccount();

    const ref = { brand: { domain: 'acme.com' }, operator: 'agency-one', sandbox: true };

    // First sync — one agent
    await simulateCallTool(server, 'sync_governance', {
      accounts: [{
        account: ref,
        governance_agents: [{
          url: 'https://governance.example/mcp',
          authentication: { schemes: ['bearer'], credentials: 'tok_a' },
        }],
      }],
    });

    // Second sync — different agent replaces the first
    const { result } = await simulateCallTool(server, 'sync_governance', {
      accounts: [{
        account: ref,
        governance_agents: [{
          url: 'https://test-agent.adcontextprotocol.org',
          authentication: { schemes: ['bearer'], credentials: 'tok_b' },
        }],
      }],
    });

    const govResult = (result.accounts as Record<string, unknown>[])[0];
    expect(govResult.status).toBe('synced');
    const agents = govResult.governance_agents as Array<{ url: string }>;
    expect(agents).toHaveLength(1);
    expect(agents[0].url).toBe('https://test-agent.adcontextprotocol.org/');
  });

  it('atomically retains the prior binding when a durable replacement fails', async () => {
    const store = new InMemoryGovernanceBindingStore();
    setGovernanceBindingStore(store);
    const created = await createSandboxAccount();
    const account = { brand: { domain: 'acme.com' }, operator: 'agency-one', sandbox: true };
    await handleSyncGovernance({
      accounts: [{
        account,
        governance_agents: [{
          url: 'https://governance.example/mcp',
          authentication: { schemes: ['bearer'], credentials: 'initial-secret' },
        }],
      }],
    }, DEFAULT_CTX);

    const failingStore: GovernanceBindingStore = {
      upsert: async () => { throw new Error('injected durable write failure'); },
      getByAccountId: (...args) => store.getByAccountId(...args),
      getByAccountScope: (...args) => store.getByAccountScope(...args),
      findByBrandDomain: (...args) => store.findByBrandDomain(...args),
    };
    setGovernanceBindingStore(failingStore);
    await expect(handleSyncGovernance({
      accounts: [{
        account,
        governance_agents: [{
          url: 'https://test-agent.adcontextprotocol.org',
          authentication: { schemes: ['bearer'], credentials: 'replacement-secret' },
        }],
      }],
    }, DEFAULT_CTX)).rejects.toThrow('injected durable write failure');

    setGovernanceBindingStore(store);
    await expect(resolveGovernanceAgentsForAccount(
      sessionKeyFromArgs({ account: { account_id: String(created.account_id) } }, 'open'),
      undefined,
      { account_id: String(created.account_id) },
    )).resolves.toEqual([{
      url: 'https://governance.example/mcp',
      authentication: { schemes: ['Bearer'], credentials: 'initial-secret' },
    }]);
  });

  it('does not lose concurrent same-brand bindings and includes timezone in natural identity', async () => {
    const store = new InMemoryGovernanceBindingStore();
    setGovernanceBindingStore(store);
    const accountA = {
      brand: { domain: 'timezone-binding.example' },
      operator: 'agency-one.example',
      timezone: 'Europe/Amsterdam',
      sandbox: true,
    };
    const accountB = { ...accountA, timezone: 'America/New_York' };
    // Seed each account through the same natural-key session partition that
    // sync_governance will subsequently use. The concurrent operation under
    // test is the authoritative binding upsert, not batch-session routing.
    const [{ result: syncedA }, { result: syncedB }] = await Promise.all([
      simulateCallTool(server, 'sync_accounts', {
        accounts: [{ ...accountA, billing: 'operator' }],
      }),
      simulateCallTool(server, 'sync_accounts', {
        accounts: [{ ...accountB, billing: 'operator' }],
      }),
    ]);
    const [createdA] = syncedA.accounts as Array<{ account_id: string }>;
    const [createdB] = syncedB.accounts as Array<{ account_id: string }>;
    expect(createdA.account_id).not.toBe(createdB.account_id);

    const bindingResults = await Promise.all([accountA, accountB].map((account, index) => handleSyncGovernance({
      accounts: [{
        account,
        governance_agents: [{
          url: 'https://governance.example/mcp',
          authentication: { schemes: ['bearer'], credentials: `concurrent-${index}` },
        }],
      }],
    }, DEFAULT_CTX)));
    expect(bindingResults).toEqual([
      { accounts: [expect.objectContaining({ status: 'synced' })] },
      { accounts: [expect.objectContaining({ status: 'synced' })] },
    ]);
    await expect(store.getByAccountScope('anonymous', accountScopeFromRef(accountA)))
      .resolves.toMatchObject({ accountId: createdA.account_id });
    await expect(store.getByAccountScope('anonymous', accountScopeFromRef(accountB)))
      .resolves.toMatchObject({ accountId: createdB.account_id });

    for (const [index, [account, created]] of ([[accountA, createdA], [accountB, createdB]] as const).entries()) {
      const expectedAgent = {
        url: 'https://governance.example/mcp',
        authentication: { schemes: ['Bearer'], credentials: `concurrent-${index}` },
      };
      await expect(resolveGovernanceAgentsForAccount('ignored', undefined, account))
        .resolves.toEqual([expectedAgent]);
      await expect(resolveGovernanceAgentsForAccount(
        'ignored',
        undefined,
        { account_id: created.account_id },
      )).resolves.toEqual([expectedAgent]);
    }
    await expect(resolveGovernanceAgentsForAccount(
      'ignored',
      undefined,
      { brand: { domain: 'timezone-binding.example' } } as never,
    )).rejects.toThrow('Training session state is temporarily unavailable');
  });

  it('enforces governance-agent criteria even when the caller requests an older version', async () => {
    await createSandboxAccount();

    const credential = 'tok_unaccepted_governance_agent';
    const result = await handleSyncGovernance({
      adcp_version: '3.0',
      accounts: [{
        account: { brand: { domain: 'acme.com' }, operator: 'agency-one', sandbox: true },
        governance_agents: [{
          url: 'https://untrusted-governance.example/mcp',
          authentication: { schemes: ['bearer'], credentials: credential },
        }],
      }],
    }, { ...DEFAULT_CTX, servedAdcpVersion: '3.0' });

    const account = (result.accounts as Record<string, unknown>[])[0];
    expect(account).toMatchObject({
      status: 'failed',
      errors: [{
        code: 'GOVERNANCE_AGENT_NOT_ACCEPTED',
        details: { disclosure: 'opaque' },
      }],
    });
    expect(account).not.toHaveProperty('governance_agents');
    expect(JSON.stringify(result)).not.toContain('untrusted-governance');
    expect(JSON.stringify(result)).not.toContain(credential);
  });

  it('rejects payloads carrying more than one governance agent at the request-shape layer (maxItems: 1)', async () => {
    await createSandboxAccount();

    const { result } = await simulateCallTool(server, 'sync_governance', {
      accounts: [{
        account: { brand: { domain: 'acme.com' }, operator: 'agency-one' },
        governance_agents: [
          {
            url: 'https://gov-a.example.com/mcp',
            authentication: { schemes: ['bearer'], credentials: 'tok_a' },
          },
          {
            url: 'https://gov-b.example.com/mcp',
            authentication: { schemes: ['bearer'], credentials: 'tok_b' },
          },
        ],
      }],
    });

    // Schema-shape violation → handler returns top-level errors[] envelope.
    // The framework wraps single-error envelopes as adcp_error{code,message}
    // (sync_governance is not in ERROR_IN_BODY_TOOLS), and simulateCallTool's
    // helper unwraps adcp_error to a flat {code,message} shape on `result`.
    // The MCP isError flag and structuredContent.adcp_error.code are what the
    // storyboard runner actually reads — the per-account success envelope is
    // never produced for this code path.
    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.message as string).toContain('exactly 1 entry');
    expect(result.accounts).toBeUndefined();
  });

  it('returns ACCOUNT_NOT_FOUND when account does not exist', async () => {
    const { result } = await simulateCallTool(server, 'sync_governance', {
      accounts: [{
        account: { brand: { domain: 'nonexistent.com' }, operator: 'nobody' },
        governance_agents: [{
          url: 'https://governance.example/mcp',
          authentication: { schemes: ['bearer'], credentials: 'tok' },
        }],
      }],
    });

    const govResult = (result.accounts as Record<string, unknown>[])[0];
    expect(govResult.status).toBe('failed');
    const errors = govResult.errors as Array<{ code: string; message: string }>;
    expect(errors[0].code).toBe('ACCOUNT_NOT_FOUND');
    expect(errors[0].message).toContain('sync_accounts first');
  });

  it('finds account by account_id', async () => {
    const acct = await createSandboxAccount();
    const accountId = acct.account_id as string;

    const { result } = await simulateCallTool(server, 'sync_governance', {
      accounts: [{
        account: { account_id: accountId },
        governance_agents: [{
          url: 'https://governance.example/mcp',
          authentication: { schemes: ['bearer'], credentials: 'tok' },
        }],
      }],
    });

    const govResult = (result.accounts as Record<string, unknown>[])[0];
    expect(govResult.status).toBe('synced');
    const agents = govResult.governance_agents as Array<{ url: string }>;
    expect(agents).toHaveLength(1);
    expect(agents[0].url).toBe('https://governance.example/mcp');
  });
});
