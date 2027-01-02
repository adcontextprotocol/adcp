/**
 * Smoke test: tenant routes mount, /signals/mcp dispatches, brand.json
 * exposes the tenant key.
 */

import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { decodeJwt } from 'jose';
import { TRAINING_AGENT_CURRENT_ADCP_VERSION, TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS, type TrainingContext } from '../types.js';
import { fieldsAddedAfterRelease } from '../served-release-fields.js';
import { validateSourceSchema } from '../source-schema.js';
import { clearAccountStore, handleSyncGovernance } from '../account-handlers.js';
import { clearIdempotencyCache } from '../idempotency.js';
import {
  clearSessions,
  flushDirtySessions,
  findSessionsMatching,
  getSession,
  registerSharedPublicBrandPartition,
  runWithSessionContext,
  sessionKeyFromArgs,
  stopSessionCleanup,
} from '../state.js';
import { handleControlMediaBuy, invalidateCache } from '../task-handlers.js';
import { clearSiSessions } from '../si-handlers.js';
import { CATALOG_EVENT_TOOLS } from '../catalog-event-handlers.js';
import { AUDIENCE_TOOLS } from '../audience-handlers.js';
import { clearForcedTaskCompletions } from '../comply-test-controller.js';
import { getAgentUrl } from '../config.js';
import { getCanonicalBase } from '../canonical-base.js';
import { setGovernanceAuthorityTestOverride } from '../task-handlers.js';
import { projectV1ProductToV2 } from '@adcp/sdk/v2/projection';
import { TrainingBrandPlatform } from '../v6-brand-platform.js';
import { TrainingCreativeBuilderPlatform } from '../v6-creative-builder-platform.js';
import { TrainingCreativePlatform } from '../v6-creative-platform.js';
import { accountScopeFromRef } from '../account-scope.js';
import { trainingBuyerAgentRegistry } from '../buyer-agent-registry.js';
import { GovernanceAgentStub } from '@adcp/sdk/testing';
import { getCanonicalToolValidator } from '@adcp/sdk/schemas';
import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  clearReportingAccountBindingCacheForTesting,
  reportingMediaBuyCandidateHistoryForTesting,
  resolveReportingAccountDurably,
} from '../reporting-reliability.js';
import { INVENTORY_TENANT_IDS } from './inventory.js';

process.env.PUBLIC_TEST_AGENT_TOKEN = 'test-token';

// The schema trees the build publishes, and the copies inside them that
// reuse the $ids of the schemas they project.
const PUBLISHED_SCHEMAS_DIR = path.resolve('dist/schemas');
const PUBLISHED_COPY_DIRECTORIES = new Set(['bundled', 'mcp', path.join('core', 'async-response-refs')]);
const publishedValidators = new Map<string, ValidateFunction>();

/** The newest published release of a served line ("3.2" -> "3.2.8"). */
function newestPublishedRelease(line: string): string {
  const pattern = new RegExp(`^${line.replace('.', '\\.')}\\.(\\d+)$`);
  const patches = readdirSync(PUBLISHED_SCHEMAS_DIR)
    .map(name => pattern.exec(name))
    .filter((match): match is RegExpExecArray => match !== null)
    .sort((a, b) => Number(a[1]) - Number(b[1]));
  const newest = patches.at(-1);
  if (!newest) throw new Error(`No published ${line} schema release under ${PUBLISHED_SCHEMAS_DIR}`);
  return newest[0];
}

/** Validates a response against the published schema of the release it was served at. */
function validatePublishedSchema(release: string, relativePath: string, value: unknown): {
  valid: boolean;
  errors: ErrorObject[];
} {
  let validator = publishedValidators.get(`${release}/${relativePath}`);
  if (!validator) {
    const root = path.join(PUBLISHED_SCHEMAS_DIR, release);
    const ajv = new Ajv({ strict: false });
    addFormats(ajv);
    const walk = (relative: string): void => {
      for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
        const child = path.join(relative, entry.name);
        if (entry.isDirectory()) {
          if (!PUBLISHED_COPY_DIRECTORIES.has(child)) walk(child);
        } else if (entry.name.endsWith('.json')) {
          const schema = JSON.parse(readFileSync(path.join(root, child), 'utf8')) as Record<string, unknown>;
          if (typeof schema.$id === 'string') ajv.addSchema(schema, schema.$id);
        }
      }
    };
    walk('');
    validator = ajv.getSchema(`https://adcontextprotocol.org/schemas/${release}/${relativePath}`);
    if (!validator) throw new Error(`Published ${release} schema not found: ${relativePath}`);
    publishedValidators.set(`${release}/${relativePath}`, validator);
  }
  const valid = validator(value) === true;
  return { valid, errors: [...(validator.errors ?? [])] };
}

const SALES_CURRENT_SCENARIOS = [
  'force_creative_status',
  'force_media_buy_status',
  'simulate_delivery',
  'simulate_budget_spend',
  'force_create_media_buy_arm',
  'force_task_completion',
  'force_creative_purge',
  'seed_account',
  'seed_product',
  'seed_pricing_option',
  'seed_creative',
  'seed_media_buy',
  'seed_creative_format',
  'seed_measurement_catalog',
  'compact_product_lifecycle_probe',
  'compact_direct_buy_lifecycle_probe',
  'query_provenance_audit_observations',
];

const SALES_THREE_ZERO_COMPAT_SCENARIOS = [
  'force_creative_status',
  'force_media_buy_status',
  'simulate_delivery',
  'simulate_budget_spend',
];

const SALES_THREE_ZERO_COMPLY_SCENARIOS = [
  ...SALES_THREE_ZERO_COMPAT_SCENARIOS,
  'force_create_media_buy_arm',
  'force_task_completion',
  'seed_product',
  'seed_pricing_option',
  'seed_creative',
  'seed_media_buy',
  'seed_creative_format',
];

async function bootServer(options: { storyboardCompat?: TrainingContext['storyboardCompat'] } = {}): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const { createTrainingAgentRouter } = await import('../index.js');
  const app = express();
  app.use(express.json({
    limit: '5mb',
    verify: (req, _res, buf) => {
      (req as unknown as { rawBody: string }).rawBody = buf.toString('utf8');
    },
  }));
  app.use('/api/training-agent', createTrainingAgentRouter(options));
  const srv = http.createServer(app);
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/api/training-agent`,
    close: () => new Promise(r => srv.close(() => r())),
  };
}

async function initializeTenant(url: string, token = 'test-token'): Promise<void> {
  await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'x', version: '1' }, capabilities: {} },
    }),
  });
}

async function callTenantTool(
  url: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
  token = 'test-token',
): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  return response.json() as Promise<Record<string, unknown>>;
}

let provisionRpcId = 9_000;

/**
 * Provision a natural-key account for the calling principal the way a
 * conformant buyer would: sync_accounts before discovery. Discovery and
 * negotiation tasks reject unprovisioned natural keys with ACCOUNT_NOT_FOUND,
 * and matching is exact on the full key (including sandbox), so callers must
 * pass the identical ref they later send to discovery.
 */
async function provisionAccount(
  url: string,
  account: Record<string, unknown>,
  token = 'test-token',
): Promise<void> {
  provisionRpcId += 1;
  const response = await callTenantTool(url, provisionRpcId, 'sync_accounts', {
    accounts: [{ ...account, billing: 'operator', payment_terms: 'net_30' }],
    idempotency_key: `tenant-smoke-provision-${provisionRpcId}`,
  }, token) as {
    result?: { structuredContent?: { accounts?: Array<{ action?: string; account_id?: string }> } };
  };
  const row = response.result?.structuredContent?.accounts?.[0];
  expect(row?.account_id, JSON.stringify(response)).toBeDefined();
  expect(row?.action, JSON.stringify(response)).not.toBe('failed');
}

async function listTenantTools(url: string, id: number): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: 'Bearer test-token',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list' }),
  });
  return response.json() as Promise<Record<string, unknown>>;
}

describe('tenant routing smoke', () => {
  beforeEach(() => {
    clearSessions();
    clearAccountStore();
    clearSiSessions();
    clearForcedTaskCompletions();
  });

  afterEach(() => {
    clearSessions();
    clearAccountStore();
    clearSiSessions();
    clearForcedTaskCompletions();
    stopSessionCleanup();
  });

  it('keeps authenticated no-account sandbox resolution public while retaining principal identity', async () => {
    const principal = 'authenticated-no-account-caller';
    const platforms = [
      new TrainingBrandPlatform(),
      new TrainingCreativePlatform(),
      new TrainingCreativeBuilderPlatform(),
    ];

    for (const platform of platforms) {
      const account = await platform.accounts.resolve(undefined, {
        authInfo: { clientId: principal },
      });
      expect(account?.authInfo).toEqual({ kind: 'public', principal });
    }
  });

  it('reads controller-seeded media buys when the current runner retains sandbox on task calls', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'controller-seeded-current-runner.example' },
        operator: 'controller-seeded-current-runner.example',
        sandbox: true,
      };

      const seeded = await callTenantTool(url, 2, 'comply_test_controller', {
        account,
        scenario: 'seed_media_buy',
        params: {
          media_buy_id: 'controller_seeded_current_runner_buy',
          fixture: { status: 'active', currency: 'USD' },
        },
      }) as { result?: { structuredContent?: { success?: boolean; adcp_error?: unknown } } };
      expect(seeded.result?.structuredContent?.adcp_error, JSON.stringify(seeded)).toBeUndefined();
      expect(seeded.result?.structuredContent?.success).toBe(true);

      const read = await callTenantTool(url, 3, 'get_media_buys', {
        account,
        media_buy_ids: ['controller_seeded_current_runner_buy'],
      }) as { result?: { structuredContent?: { media_buys?: Array<{
        media_buy_id?: string;
        status?: string;
      }> } } };
      expect(read.result?.structuredContent?.media_buys).toEqual([
        expect.objectContaining({
          media_buy_id: 'controller_seeded_current_runner_buy',
          status: 'active',
        }),
      ]);
    } finally {
      await close();
    }
  }, 15000);

  it('serves brand.json with tenant public keys', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      // Trigger registry init by hitting MCP first (lazy build).
      const initR = await fetch(`${baseUrl}/signals/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer test-token',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            clientInfo: { name: 'x', version: '1' },
            capabilities: {},
          },
        }),
      });
      // Body content irrelevant — we just need the init handshake to settle
      // before discovery so the JWKS is populated.
      await initR.text();
      // brand.json is the brand-protocol portfolio document. Each tenant has
      // an `agents[]` entry under house.agents with type, id, url, jwks_uri.
      // The signals tenant must appear by id.
      const r = await fetch(`${baseUrl}/.well-known/brand.json`);
      expect(r.status).toBe(200);
      const body = await r.json() as { house: { agents: Array<{ id: string; type: string; url: string; jwks_uri: string }> } };
      expect(Array.isArray(body.house?.agents)).toBe(true);
      expect(body.house.agents.length).toBeGreaterThan(0);
      const signalsAgent = body.house.agents.find(a => a.id === 'aao_training_agent_signals');
      expect(signalsAgent).toBeDefined();
      expect(signalsAgent?.type).toBe('signals');
      expect(signalsAgent?.url).toMatch(/\/signals\/mcp$/);
      expect(signalsAgent?.jwks_uri).toMatch(/\/\.well-known\/jwks\.json$/);

    } finally {
      await close();
    }
  }, 15000);

  it('dispatches /signals/mcp tools/list and returns only signals-tenant tools', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/signals/mcp`;
      await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer test-token',
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2025-03-26', clientInfo: { name: 'x', version: '1' }, capabilities: {} },
        }),
      });
      const list = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer test-token',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      const body = await list.json() as { result?: { tools?: Array<{ name: string }> } };
      const toolNames = (body.result?.tools ?? []).map(t => t.name).sort();
      expect(toolNames).toContain('get_signals');
      expect(toolNames).toContain('activate_signal');
      // Tenant should NOT expose mediaBuy / governance tools
      expect(toolNames).not.toContain('create_media_buy');
      expect(toolNames).not.toContain('sync_plans');
    } finally {
      await close();
    }
  }, 15000);

  it('marks tools that can replace or remove existing state as destructive', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const listed = await listTenantTools(url, 2) as {
        result?: { tools?: Array<{ name: string; annotations?: Record<string, unknown> }> };
      };
      for (const name of ['sync_catalogs', 'request_account']) {
        const tool = listed.result?.tools?.find(t => t.name === name);
        expect(tool?.annotations, name).toMatchObject({ destructiveHint: true });
      }
      // Framework-registered on the tenant: an unset destructiveHint means true in MCP.
      for (const name of ['sync_audiences', 'sync_event_sources']) {
        const tool = listed.result?.tools?.find(t => t.name === name);
        expect(tool, name).toBeDefined();
        expect(tool?.annotations?.destructiveHint, name).not.toBe(false);
      }
      for (const [definitions, name] of [
        [CATALOG_EVENT_TOOLS, 'sync_catalogs'],
        [CATALOG_EVENT_TOOLS, 'sync_event_sources'],
        [AUDIENCE_TOOLS, 'sync_audiences'],
      ] as const) {
        expect(definitions.find(t => t.name === name)?.annotations.destructiveHint, name).toBe(true);
      }
    } finally {
      await close();
    }
  }, 15000);

  it('enforces sync_governance on /signals activations after framework sync_accounts', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/signals/mcp`;
      await initializeTenant(url);

      const syncAccounts = await callTenantTool(url, 2, 'sync_accounts', {
        accounts: [{
          brand: { domain: 'tenant-signal-gov.example' },
          operator: 'pinnacle-agency.example',
          billing: 'operator',
          payment_terms: 'net_30',
        }],
        idempotency_key: 'tenant-signal-gov-sync-accounts',
      }) as {
        result?: { structuredContent?: { accounts?: Array<{ account_id?: string }> } };
      };
      expect(syncAccounts.result?.structuredContent?.accounts?.[0]?.account_id).toBeDefined();

      const syncGovernance = await callTenantTool(url, 3, 'sync_governance', {
        accounts: [{
          account: {
            brand: { domain: 'tenant-signal-gov.example' },
            operator: 'pinnacle-agency.example',
          },
          governance_agents: [{
            url: 'https://governance.example/mcp',
            authentication: {
              schemes: ['Bearer'],
              credentials: 'gov-token-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
            },
          }],
        }],
        idempotency_key: 'tenant-signal-gov-sync-governance',
      }) as {
        result?: { structuredContent?: { accounts?: Array<{ status?: string }> } };
      };
      expect(syncGovernance.result?.structuredContent?.accounts?.[0]?.status).toBe('synced');

      const activation = await callTenantTool(url, 4, 'activate_signal', {
        account: {
          brand: { domain: 'tenant-signal-gov.example' },
          operator: 'pinnacle-agency.example',
        },
        signal_agent_segment_id: 'trident_likely_ev_buyers',
        pricing_option_id: 'po_trident_ev_cpm',
        destinations: [{ type: 'agent', agent_url: 'https://seller.example/mcp' }],
        idempotency_key: 'tenant-signal-gov-activate',
      }) as {
        result?: { structuredContent?: { errors?: Array<{ code?: string; details?: { findings?: Array<{ category_id?: string }> } }> } };
      };
      const error = activation.result?.structuredContent?.errors?.[0];
      expect(error?.code).toBe('PERMISSION_DENIED');
      expect(error?.details?.findings?.[0]?.category_id).toBe('governance_context');
    } finally {
      await close();
    }
  }, 15000);

  it('validates and idempotently applies the sync_governance write boundary', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const account = {
        brand: {
          domain: 'tenant-sync-governance.example',
          industries: ['outdoor-recreation'],
          data_subject_contestation: {
            url: 'https://tenant-sync-governance.example/privacy/contest',
            email: 'privacy@tenant-sync-governance.example',
            languages: ['en'],
          },
        },
        operator: 'pinnacle-agency.example',
        sandbox: true,
      };
      await callTenantTool(url, 2, 'sync_accounts', {
        accounts: [{ ...account, billing: 'operator', payment_terms: 'net_30' }],
        idempotency_key: 'tenant-sync-governance-accounts',
      });
      const payload = {
        accounts: [{
          account,
          governance_agents: [{
            url: 'https://governance.example/mcp',
            authentication: {
              schemes: ['Bearer'],
              credentials: 'gov-token-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
            },
          }],
        }],
        idempotency_key: 'tenant-sync-governance-idempotency',
      };

      const missingKey = await callTenantTool(url, 3, 'sync_governance', {
        accounts: payload.accounts,
      }) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
      expect(missingKey.result?.isError).toBe(true);
      expect(missingKey.result?.content?.[0]?.text).toContain('idempotency_key');

      for (const [id, governanceAgent, schemaRejected] of [
        [4, { url: 'http://governance.example/mcp', authentication: payload.accounts[0].governance_agents[0].authentication }, true],
        [5, { url: 'https://governance.example/mcp', authentication: { schemes: ['Basic'], credentials: 'short' } }, true],
        [6, { url: 'https://127.0.0.1/mcp', authentication: payload.accounts[0].governance_agents[0].authentication }, false],
        [11, { url: 'https://localhost/mcp', authentication: payload.accounts[0].governance_agents[0].authentication }, false],
      ] as const) {
        const invalid = await callTenantTool(url, id, 'sync_governance', {
          ...payload,
          idempotency_key: `${payload.idempotency_key}-${id}`,
          accounts: [{ account, governance_agents: [governanceAgent] }],
        }) as { result?: {
          isError?: boolean;
          structuredContent?: { accounts?: Array<{ status?: string; errors?: Array<{ code?: string }> }> };
        } };
        if (schemaRejected) {
          expect(invalid.result?.isError).toBe(true);
        } else {
          expect(invalid.result?.structuredContent?.accounts?.[0]).toMatchObject({
            status: 'failed',
            errors: [{ code: 'INVALID_REQUEST' }],
          });
        }
      }

      const invalidAccount = await callTenantTool(url, 10, 'list_accounts', {
        account: {
          brand: { domain: 'Not A Canonical Domain' },
          operator: 'pinnacle-agency.example',
        },
      }) as { result?: { isError?: boolean } };
      expect(invalidAccount.result?.isError).toBe(true);

      const first = await callTenantTool(url, 7, 'sync_governance', payload) as {
        result?: { structuredContent?: { accounts?: Array<{ status?: string }>; replayed?: boolean } };
      };
      const replay = await callTenantTool(url, 8, 'sync_governance', payload) as {
        result?: { structuredContent?: { accounts?: Array<{ status?: string }>; replayed?: boolean } };
      };
      expect(first.result?.structuredContent?.accounts?.[0]?.status).toBe('synced');
      expect(first.result?.structuredContent?.replayed).toBeUndefined();
      expect(replay.result?.structuredContent?.replayed).toBe(true);

      const rejectedCredential = 'gov-token-rejected-xxxxxxxxxxxxxxxxxxxxxxxx';
      const rejected = await callTenantTool(url, 11, 'sync_governance', {
        accounts: [{
          account,
          governance_agents: [{
            url: 'https://user:secret@untrusted-governance.example/private?token=query-secret',
            authentication: {
              schemes: ['Bearer'],
              credentials: rejectedCredential,
            },
          }],
        }],
        idempotency_key: 'tenant-sync-governance-rejected-userinfo',
      }) as { result?: { structuredContent?: { accounts?: Array<Record<string, unknown>> } } };
      const rejectedJson = JSON.stringify(rejected.result?.structuredContent);
      expect(rejectedJson).toContain('INVALID_REQUEST');
      expect(rejectedJson).not.toContain('query-secret');
      expect(rejectedJson).not.toContain(rejectedCredential);
      expect(rejected.result?.structuredContent?.accounts?.[0]).not.toHaveProperty('governance_agents');

      const legacyBinding = await callTenantTool(url, 12, 'sync_governance', {
        adcp_version: '3.1',
        accounts: [{
          account,
          governance_agents: [{
            url: 'https://untrusted-governance.example/mcp',
            authentication: {
              schemes: ['Bearer'],
              credentials: rejectedCredential,
            },
          }],
        }],
        idempotency_key: 'tenant-sync-governance-not-accepted',
      }) as { result?: { structuredContent?: { accounts?: Array<Record<string, unknown>> } } };
      const legacyBindingJson = JSON.stringify(legacyBinding.result?.structuredContent);
      expect(legacyBinding.result?.structuredContent?.accounts?.[0]).toMatchObject({
        status: 'failed',
        errors: [{ code: 'GOVERNANCE_AGENT_NOT_ACCEPTED' }],
      });
      expect(legacyBinding.result?.structuredContent?.accounts?.[0]).not.toHaveProperty('governance_agents');
      expect(legacyBindingJson).not.toContain(rejectedCredential);

      const retainedBinding = await callTenantTool(url, 14, 'comply_test_controller', {
        account,
        scenario: 'query_account_governance_binding',
        params: { account },
      }) as { result?: { structuredContent?: { simulated?: { governance_agents?: Array<{ url?: string }> } } } };
      expect(retainedBinding.result?.structuredContent?.simulated?.governance_agents).toEqual([
        { url: 'https://governance.example/mcp' },
      ]);

      const rebound = await callTenantTool(url, 13, 'sync_governance', {
        ...payload,
        idempotency_key: 'tenant-sync-governance-rebound',
      }) as { result?: { structuredContent?: { accounts?: Array<{ status?: string }> } } };
      expect(rebound.result?.structuredContent?.accounts?.[0]?.status).toBe('synced');

      const conflict = await callTenantTool(url, 9, 'sync_governance', {
        ...payload,
        accounts: [{
          account,
          governance_agents: [{
            ...payload.accounts[0].governance_agents[0],
            url: 'https://different-governance.example/mcp',
          }],
        }],
      }) as { result?: { structuredContent?: { adcp_error?: { code?: string } } } };
      expect(conflict.result?.structuredContent?.adcp_error?.code).toBe('IDEMPOTENCY_CONFLICT');
    } finally {
      await close();
    }
  }, 30000);

  it('delegates a governed media-buy commitment to the registered governance agent', async () => {
    // This books a June 2027 flight, which the agent refuses once that month starts.
    vi.useFakeTimers({ now: new Date('2026-12-14T12:00:00.000Z'), toFake: ['Date'] });
    // The cached catalog proposals carry an expiry from the clock that built them.
    onTestFinished(() => { vi.useRealTimers(); invalidateCache(); });
    const { baseUrl, close } = await bootServer();
    const stub = new GovernanceAgentStub();
    try {
      const { url: stubUrl } = await stub.start();
      const authorityUrl = 'https://governance.example/mcp';
      (stub as unknown as { issuer: string }).issuer = authorityUrl;
      const salesUrl = `${baseUrl}/sales/mcp`;
      await initializeTenant(salesUrl);
      const generateContext = stub.generateContext.bind(stub);
      stub.generateContext = input => generateContext({
        ...input,
        phase: input.phase === 'execution' ? 'purchase' : input.phase,
      });
      setGovernanceAuthorityTestOverride(authorityUrl, {
        jwk: stub.publicJwk,
        fetch: (_input, init) => fetch(stubUrl, init),
      });

      const brand = { domain: 'tenant-seller-delegation.example' };
      const account = { brand, operator: 'pinnacle-agency.example' };
      const structured = (response: Record<string, unknown>) => (
        response as { result?: { structuredContent?: Record<string, unknown> } }
      ).result?.structuredContent;

      await callTenantTool(salesUrl, 200, 'sync_accounts', {
        accounts: [{ ...account, billing: 'operator', payment_terms: 'net_30' }],
        idempotency_key: 'tenant-seller-delegation-account',
      });
      // The public request schema correctly requires HTTPS. Exercise the handler
      // seam directly so the local HTTP stub can observe the outbound call.
      const registration = await handleSyncGovernance({
        accounts: [{
          account,
          governance_agents: [{
            url: authorityUrl,
            authentication: { schemes: ['Bearer'], credentials: stub.authToken },
          }],
        }],
        idempotency_key: 'tenant-seller-delegation-registration',
      } as unknown as Parameters<typeof handleSyncGovernance>[0], { mode: 'open', principal: 'static:public' });
      expect(registration).toMatchObject({ accounts: [{ status: 'synced' }] });

      const productResponse = structured(await callTenantTool(salesUrl, 202, 'get_products', {
        buying_mode: 'brief',
        brief: 'Display inventory for a governed reference buy',
        brand,
        account,
      })) as {
        products?: Array<{
          product_id?: string;
          pricing_options?: Array<{ pricing_option_id?: string; floor_price?: number; fixed_price?: number }>;
        }>;
      };
      const product = productResponse.products?.find(candidate => candidate.pricing_options?.[0]?.pricing_option_id);
      expect(product?.product_id).toEqual(expect.any(String));
      const pricing = product!.pricing_options![0]!;
      const createPayload = {
        account,
        brand,
        total_budget: { amount: 500, currency: 'USD' },
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-06-30T23:59:59Z',
        packages: [{
          product_id: product!.product_id,
          pricing_option_id: pricing.pricing_option_id,
          budget: 500,
          bid_price: Math.max(pricing.floor_price ?? pricing.fixed_price ?? 1, 1),
        }],
        idempotency_key: 'tenant-seller-delegation-create',
      };

      const caller = `https://training-agent.adcontextprotocol.org/authenticated/${createHash('sha256')
        .update('test-token')
        .digest('hex')
        .slice(0, 32)}`;
      const governanceContext = await stub.generateContext({
        planId: 'opaque-plan-binding',
        checkId: 'chk_stub_intent',
        audience: `${getCanonicalBase()}/sales`,
        caller,
        task: 'create_media_buy',
        payload: createPayload,
        commitment: { amount: 500, currency: 'USD' },
        phase: 'intent',
      });

      const created = structured(await callTenantTool(salesUrl, 205, 'create_media_buy', {
        ...createPayload,
        governance_context: governanceContext,
      }));
      expect(created?.adcp_error, JSON.stringify(created)).toBeUndefined();
      const delegated = stub.getCallsForTool('check_governance');
      expect(delegated).toHaveLength(1);
      expect(delegated[0]?.params).toMatchObject({
        caller: `${getCanonicalBase()}/sales`,
        governance_context: governanceContext,
        phase: 'purchase',
        planned_delivery: expect.objectContaining({
          media_buy_id: expect.any(String),
          total_budget: 500,
          currency: 'USD',
          channels: expect.any(Array),
        }),
      });
    } finally {
      setGovernanceAuthorityTestOverride('https://governance.example/mcp', undefined);
      await stub.stop();
      await close();
    }
  }, 30000);

  it('advertises exact governance-enforcement task claims on each enforcing tenant', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const expected: Record<string, string[]> = {
        sales: ['buy_products', 'accept_proposal', 'control_media_buy', 'create_media_buy'],
        signals: ['activate_signal'],
        brand: ['acquire_rights'],
        creative: ['build_creative'],
        'creative-builder': ['build_creative'],
      };
      for (const [index, [tenant, tasks]] of Object.entries(expected).entries()) {
        const url = `${baseUrl}/${tenant}/mcp`;
        await initializeTenant(url);
        const response = await callTenantTool(url, 20 + index, 'get_adcp_capabilities', {}) as {
          result?: { structuredContent?: {
            adcp?: { governance_enforcement?: {
              tasks?: Array<{ task?: string; modes?: string[] }>;
              accepted_governance_agents?: { any_of?: Array<{ kind?: string; agent_url?: string }> };
            } };
            experimental_features?: string[];
            specialisms?: string[];
            media_buy?: {
              audience_targeting?: { supported_activation_methods?: Array<Record<string, unknown>> };
            };
          } };
        };
        const capabilities = response.result?.structuredContent;
        expect(capabilities?.adcp?.governance_enforcement?.tasks).toEqual(
          tasks.map(task => ({
            task,
            modes: task === 'create_media_buy'
              ? ['signed_context', 'online_execution_check']
              : ['signed_context'],
          })),
        );
        expect(capabilities?.adcp?.governance_enforcement?.accepted_governance_agents?.any_of)
          .toContainEqual({ kind: 'agent_url', agent_url: 'https://governance.example/mcp' });
        expect(capabilities?.experimental_features).toContain('governance.campaign');
        if (tenant === 'sales') {
          expect(capabilities?.experimental_features).toContain('media_buy.audience_activation');
          expect(capabilities?.experimental_features).toContain('media_buy.product_identity');
          expect(capabilities?.media_buy?.audience_targeting?.supported_activation_methods).toEqual([
            { pattern: 'sync_audiences' },
            { pattern: 'dataset_query', vendor: { domain: 'data-cloud.example' } },
          ]);
        }
        if (tenant === 'creative-builder') {
          expect(capabilities?.specialisms).toContain('creative-transformers');
        }
      }
    } finally {
      await close();
    }
  }, 30000);

  it('advertises only the protocols implemented by each tenant route', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const expected: Record<string, string[]> = {
        sales: ['media_buy', 'creative'],
        signals: ['signals'],
        governance: ['governance'],
        creative: ['creative'],
        'creative-builder': ['creative'],
        brand: ['brand'],
        si: ['sponsored_intelligence'],
      };
      for (const [index, [tenant, protocols]] of Object.entries(expected).entries()) {
        const url = `${baseUrl}/${tenant}/mcp`;
        await initializeTenant(url);
        const response = await callTenantTool(url, 40 + index, 'get_adcp_capabilities', {}) as {
          result?: { structuredContent?: {
            supported_protocols?: string[];
            account?: { sandbox?: boolean };
            media_buy?: unknown;
            creative?: {
              supported_formats?: Array<{ capability_id?: string; operations?: string[] }>;
              preview?: { routes?: Array<{ capability_id?: string }> };
            };
          } };
        };
        const capabilities = response.result?.structuredContent;
        expect(capabilities?.supported_protocols).toEqual(protocols);
        // Every tenant resolves sandbox accounts, so each declares them.
        expect(capabilities?.account?.sandbox, `${tenant} account.sandbox`).toBe(true);
        if (!protocols.includes('media_buy')) {
          expect(capabilities?.media_buy).toBeUndefined();
        }
        if (protocols.includes('creative')) {
          const previewCapabilityIds = capabilities?.creative?.supported_formats
            ?.filter(format => format.operations?.includes('preview'))
            .map(format => format.capability_id) ?? [];
          expect(previewCapabilityIds.length).toBeGreaterThan(0);
          expect(capabilities?.creative?.preview?.routes?.map(route => route.capability_id)).toEqual(
            previewCapabilityIds,
          );
        }
      }
    } finally {
      await close();
    }
  }, 30000);

  it.each(INVENTORY_TENANT_IDS)('%s accepts every AdCP release it advertises', async tenant => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/${tenant}/mcp`;
      await initializeTenant(url);
      const capabilityResponse = await callTenantTool(url, 50, 'get_adcp_capabilities', {}) as {
        result?: { structuredContent?: {
          adcp?: { supported_versions?: string[] };
        } };
      };
      const advertisedVersions = capabilityResponse.result?.structuredContent?.adcp?.supported_versions ?? [];
      expect(advertisedVersions.length).toBeGreaterThan(0);

      for (const [index, adcpVersion] of advertisedVersions.entries()) {
        const pinnedResponse = await callTenantTool(url, 51 + index, 'get_adcp_capabilities', {
          adcp_version: adcpVersion,
        }) as {
          result?: { structuredContent?: {
            adcp_version?: string;
            adcp_error?: { code?: string };
          } };
        };
        const structured = pinnedResponse.result?.structuredContent;
        expect(structured?.adcp_error, `${tenant} advertises ${adcpVersion}`).toBeUndefined();
        expect(structured?.adcp_version, `${tenant} serves ${adcpVersion}`).toBe(adcpVersion);
      }
    } finally {
      await close();
    }
  }, 30000);

  it('serves proposal-profile capabilities and SDK-shaped 3.2 refinement over HTTP', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/profiles/constrained-seller/mcp`;
      await initializeTenant(url);

      const toolsResponse = await listTenantTools(url, 2) as {
        result?: { tools?: Array<{ name?: string }> };
      };
      expect(toolsResponse.result?.tools?.map(tool => tool.name)).toEqual(
        expect.arrayContaining(['request_proposals', 'refine_proposals', 'decline_proposals']),
      );

      const capabilitiesResponse = await callTenantTool(url, 3, 'get_adcp_capabilities', {
        adcp_version: '3.2-rc.7',
        adcp_major_version: 3,
      }) as {
        result?: { structuredContent?: {
          adcp_version?: string;
          adcp?: { supported_versions?: string[] };
          media_buy?: {
            supports_proposals?: boolean;
            lifecycle_tools?: string[];
            proposal_refinement?: { supported_dimensions?: string[]; max_alternatives?: number };
            acceptance_policy_discovery?: {
              catalog_url?: string;
              catalog_digest?: string;
              default_profile_ids?: string[];
            };
          };
        } };
      };
      expect(capabilitiesResponse.result?.structuredContent?.adcp_version).toBe('3.2-rc.7');
      expect(capabilitiesResponse.result?.structuredContent?.adcp?.supported_versions).toContain('3.2-beta.6');
      const mediaBuy = capabilitiesResponse.result?.structuredContent?.media_buy;
      expect(mediaBuy?.supports_proposals).toBe(true);
      expect(mediaBuy?.lifecycle_tools).toEqual([
        'list_products',
        'request_proposals',
        'refine_proposals',
        'decline_proposals',
        'buy_products',
        'accept_proposal',
        'control_media_buy',
      ]);
      expect(mediaBuy?.proposal_refinement).toEqual({
        supported_dimensions: [
          'total_budget',
          'cpm',
          'impressions',
          'flight',
          'product_changes',
          'criteria',
          'alternatives',
        ],
        max_alternatives: 3,
      });
      expect(mediaBuy?.acceptance_policy_discovery).toEqual({
        catalog_url: 'https://test-agent.adcontextprotocol.org/registry/acceptance-policy-catalog.json',
        catalog_digest: 'sha256:3afb3865dbd69025b4f925c5c018c7659fa0a744efcb0b12b87e1b3a119b3d2a',
        default_profile_ids: ['meta_political_advertising_acceptance'],
      });

      // The GA release pin `"3.2"` is served exactly from the newest 3.2
      // bundle, so the profile route keeps its proposal surface.
      const releasePinned = await callTenantTool(url, 31, 'get_adcp_capabilities', {
        adcp_version: '3.2',
        adcp_major_version: 3,
      }) as typeof capabilitiesResponse;
      expect(releasePinned.result?.structuredContent?.adcp_version).toBe('3.2');
      expect(releasePinned.result?.structuredContent?.adcp?.supported_versions).toContain('3.2');
      expect(releasePinned.result?.structuredContent?.media_buy?.lifecycle_tools)
        .toEqual(mediaBuy?.lifecycle_tools);
      expect(releasePinned.result?.structuredContent?.media_buy?.proposal_refinement)
        .toEqual(mediaBuy?.proposal_refinement);
      expect(releasePinned.result?.structuredContent?.media_buy?.acceptance_policy_discovery)
        .toEqual(mediaBuy?.acceptance_policy_discovery);

      const threeZeroCapabilities = await callTenantTool(url, 32, 'get_adcp_capabilities', {
        adcp_version: '3.0',
        adcp_major_version: 3,
      }) as {
        result?: { structuredContent?: {
          adcp_version?: string;
          adcp?: { governance_enforcement?: { tasks?: Array<{ task?: string; modes?: string[] }> } };
          media_buy?: {
            lifecycle_tools?: string[];
            proposal_refinement?: unknown;
            acceptance_policy_discovery?: unknown;
          };
        } };
      };
      expect(threeZeroCapabilities.result?.structuredContent?.adcp_version).toBe('3.0');
      expect(threeZeroCapabilities.result?.structuredContent?.adcp?.governance_enforcement?.tasks).toEqual([
        { task: 'create_media_buy', modes: ['signed_context', 'online_execution_check'] },
      ]);
      expect(threeZeroCapabilities.result?.structuredContent?.media_buy?.lifecycle_tools).toBeUndefined();
      expect(threeZeroCapabilities.result?.structuredContent?.media_buy?.proposal_refinement).toBeUndefined();
      expect(threeZeroCapabilities.result?.structuredContent?.media_buy?.acceptance_policy_discovery).toBeUndefined();

      await provisionAccount(url, { brand: { domain: 'buyer.example' }, operator: 'buyer.example' });
      const requested = await callTenantTool(url, 4, 'request_proposals', {
        adcp_version: '3.2-rc.7',
        adcp_major_version: 3,
        idempotency_key: 'tenant-profile-request-0001',
        account: {
          brand: { domain: 'buyer.example' },
          operator: 'buyer.example',
        },
        brief: 'social engagement display',
      }) as {
        result?: { structuredContent?: {
          adcp_version?: string;
          proposals?: Array<{ proposal_id?: string }>;
        } };
      };
      expect(requested.result?.structuredContent?.adcp_version).toBe('3.2-rc.7');
      const sourceProposalId = requested.result?.structuredContent?.proposals?.[0]?.proposal_id;
      expect(sourceProposalId, JSON.stringify(requested)).toBeTruthy();

      const partial = await callTenantTool(url, 5, 'refine_proposals', {
        adcp_version: '3.2-rc.7',
        adcp_major_version: 3,
        idempotency_key: 'tenant-profile-refine-three-0001',
        account: {
          brand: { domain: 'buyer.example' },
          operator: 'buyer.example',
        },
        refinements: [{
          proposal_id: sourceProposalId,
          action: 'revise',
          constraints: { total_budget: { currency: 'USD', max: 50_000 } },
          alternatives: { count: 3 },
        }],
      }) as {
        result?: { structuredContent?: {
          adcp_version?: string;
          adcp_error?: { message?: string };
          results?: Array<{ outcome?: string; reason_code?: string; proposals?: unknown[] }>;
        } };
      };
      const counteroffer = partial.result?.structuredContent;
      expect(counteroffer?.adcp_version).toBe('3.2-rc.7');
      expect(counteroffer?.adcp_error).toBeUndefined();
      expect(counteroffer?.results?.[0]?.outcome, JSON.stringify(counteroffer)).toBe('partial');
      expect(counteroffer?.results?.[0]?.reason_code).toBe('alternatives_unavailable');
      expect(counteroffer?.results?.[0]?.proposals).toHaveLength(2);

      const refined = await callTenantTool(url, 6, 'refine_proposals', {
        adcp_version: '3.2-rc.7',
        adcp_major_version: 3,
        idempotency_key: 'tenant-profile-refine-two-0001',
        account: {
          brand: { domain: 'buyer.example' },
          operator: 'buyer.example',
        },
        refinements: [{
          proposal_id: sourceProposalId,
          action: 'revise',
          constraints: { total_budget: { currency: 'USD', max: 50_000 } },
          alternatives: { count: 2 },
        }],
      }) as {
        result?: { structuredContent?: {
          adcp_version?: string;
          adcp_error?: { message?: string };
          results?: Array<{ outcome?: string; proposals?: Array<{ proposal_id?: string }> }>;
        } };
      };
      const refinement = refined.result?.structuredContent;
      expect(refinement?.adcp_version).toBe('3.2-rc.7');
      expect(refinement?.adcp_error).toBeUndefined();
      expect(refinement?.results?.[0]?.outcome).toBe('revised');
      expect(refinement?.results?.[0]?.proposals).toHaveLength(2);

      const revisedProposalId = refinement?.results?.[0]?.proposals?.[0]?.proposal_id;
      expect(revisedProposalId).toEqual(expect.any(String));
      const finalized = await callTenantTool(url, 7, 'refine_proposals', {
        adcp_version: '3.2-rc.7',
        adcp_major_version: 3,
        idempotency_key: 'tenant-profile-finalize-0001',
        refinements: [{ proposal_id: revisedProposalId, action: 'finalize' }],
      }) as {
        result?: { structuredContent?: {
          adcp_error?: { code?: string };
          results?: Array<{
            outcome?: string;
            proposal?: {
              proposal_id?: string;
              proposal_status?: string;
              terms_digest?: string;
              commercial_terms?: {
                purchases?: Array<{ product_id?: string; pricing_option_id?: string }>;
              };
            };
          }>;
        } };
      };
      const committed = finalized.result?.structuredContent?.results?.[0]?.proposal;
      expect(finalized.result?.structuredContent?.adcp_error, JSON.stringify(finalized)).toBeUndefined();
      expect(finalized.result?.structuredContent?.results?.[0]?.outcome).toBe('finalized');
      expect(committed).toMatchObject({
        proposal_id: expect.any(String),
        proposal_status: 'committed',
        terms_digest: expect.stringMatching(/^sha256:/),
      });

      const crossAccountAccept = await callTenantTool(url, 8, 'accept_proposal', {
        idempotency_key: 'tenant-profile-cross-account-0001',
        account: {
          brand: { domain: 'buyer.example' },
          operator: 'alternate-operator.example',
        },
        proposal_id: committed!.proposal_id,
        proposal_terms_digest: committed!.terms_digest,
      }) as { result?: { structuredContent?: { adcp_error?: { code?: string } } } };
      expect(crossAccountAccept.result?.structuredContent?.adcp_error?.code).toBe('PROPOSAL_NOT_FOUND');

      // A digest that does not match the committed terms is refused with
      // nothing booked; the accept below then succeeds with the real digest.
      const staleDigest = 'sha256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
      expect(committed!.terms_digest).not.toBe(staleDigest);
      const staleDigestAccept = await callTenantTool(url, 81, 'accept_proposal', {
        idempotency_key: 'tenant-profile-stale-digest-0001',
        account: {
          brand: { domain: 'buyer.example' },
          operator: 'buyer.example',
        },
        proposal_id: committed!.proposal_id,
        proposal_terms_digest: staleDigest,
      }) as { result?: { structuredContent?: { adcp_error?: { code?: string; field?: string; recovery?: string } } } };
      expect(staleDigestAccept.result?.structuredContent?.adcp_error).toMatchObject({
        code: 'PROPOSAL_TERMS_CHANGED',
        field: 'proposal_terms_digest',
        recovery: 'correctable',
      });

      const accepted = await callTenantTool(url, 9, 'accept_proposal', {
        idempotency_key: 'tenant-profile-accept-0000001',
        account: {
          brand: { domain: 'buyer.example' },
          operator: 'buyer.example',
        },
        proposal_id: committed!.proposal_id,
        proposal_terms_digest: committed!.terms_digest,
      }) as {
        result?: { structuredContent?: {
          adcp_error?: { code?: string; message?: string };
          status?: string;
          media_buy_id?: string;
          revision?: number;
          accepted_proposal?: { proposal_id?: string; proposal_status?: string; terms_digest?: string };
          purchase_bindings?: Array<{ product_id?: string; package_id?: string }>;
        } };
      };
      expect(accepted.result?.structuredContent?.adcp_error, JSON.stringify(accepted)).toBeUndefined();
      expect(accepted.result?.structuredContent).toMatchObject({
        status: 'completed',
        media_buy_id: expect.any(String),
        revision: 1,
        accepted_proposal: {
          proposal_id: committed!.proposal_id,
          proposal_status: 'accepted',
        },
      });

      // Already accepted under a different digest is the same refusal.
      const acceptedStaleDigest = await callTenantTool(url, 82, 'accept_proposal', {
        idempotency_key: 'tenant-profile-stale-digest-0002',
        account: {
          brand: { domain: 'buyer.example' },
          operator: 'buyer.example',
        },
        proposal_id: committed!.proposal_id,
        proposal_terms_digest: staleDigest,
      }) as { result?: { structuredContent?: { adcp_error?: { code?: string; field?: string } } } };
      expect(acceptedStaleDigest.result?.structuredContent?.adcp_error).toMatchObject({
        code: 'PROPOSAL_TERMS_CHANGED',
        field: 'proposal_terms_digest',
      });

      const account = {
        brand: { domain: 'buyer.example' },
        operator: 'buyer.example',
      };
      const mediaBuyId = accepted.result!.structuredContent!.media_buy_id!;
      const acceptedRead = await callTenantTool(url, 91, 'get_media_buys', {
        account,
        media_buy_ids: [mediaBuyId],
      }) as { result?: { structuredContent?: { media_buys?: Array<{
        accepted_proposal_id?: string;
        accepted_proposal_terms_digest?: string;
        accepted_proposal?: { proposal_id?: string; terms_digest?: string };
      }> } } };
      expect(acceptedRead.result?.structuredContent?.media_buys?.[0]).toMatchObject({
        accepted_proposal_id: committed!.proposal_id,
        accepted_proposal_terms_digest: committed!.terms_digest,
        accepted_proposal: {
          proposal_id: committed!.proposal_id,
          terms_digest: committed!.terms_digest,
        },
      });
      const originalBindings = accepted.result!.structuredContent!.purchase_bindings ?? [];
      const originalProductIds = committed!.commercial_terms!.purchases!.map(purchase => purchase.product_id!);
      expect(originalProductIds.length).toBeGreaterThanOrEqual(2);
      const omittedProductId = originalProductIds[0]!;
      const retainedProductId = originalProductIds[1]!;
      const retainedPackageId = originalBindings.find(binding => binding.product_id === retainedProductId)!.package_id!;

      const listed = await callTenantTool(url, 10, 'list_products', {
        account,
        fields: ['pricing_options'],
      }) as { result?: { structuredContent?: { products?: Array<{
        product_id?: string;
        pricing_options?: Array<{ pricing_option_id?: string }>;
      }> } } };
      const addedProduct = listed.result?.structuredContent?.products?.find(product => (
        product.product_id
        && !originalProductIds.includes(product.product_id)
        && !product.product_id.toLowerCase().includes('premium')
        && product.pricing_options?.[0]?.pricing_option_id
      ));
      expect(addedProduct?.product_id).toEqual(expect.any(String));
      const amendedStart = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const amendedEnd = '2030-03-01T00:00:00.000Z';
      const amendmentDraftResponse = await callTenantTool(url, 11, 'refine_proposals', {
        idempotency_key: 'tenant-profile-amendment-draft-01',
        account,
        refinements: [{
          proposal_id: committed!.proposal_id,
          action: 'revise',
          change_kind: 'amendment',
          constraints: {
            flight: {
              start_no_later_than: amendedStart,
              end_no_earlier_than: amendedEnd,
            },
          },
          product_changes: {
            [omittedProductId]: 'omit',
            [addedProduct!.product_id!]: 'include',
          },
        }],
      }) as { result?: { structuredContent?: {
        adcp_error?: { code?: string };
        results?: Array<{ outcome?: string; proposals?: Array<{
          proposal_id?: string;
          proposal_kind?: string;
          base_media_buy_revision?: number;
          commercial_terms?: { start_time?: string; end_time?: string; purchases?: Array<{ product_id?: string }> };
        }> }>;
      } } };
      const amendmentDraft = amendmentDraftResponse.result?.structuredContent?.results?.[0]?.proposals?.[0];
      expect(amendmentDraftResponse.result?.structuredContent?.adcp_error, JSON.stringify(amendmentDraftResponse)).toBeUndefined();
      expect(amendmentDraft).toMatchObject({
        proposal_kind: 'media_buy_update',
        base_media_buy_revision: 1,
        commercial_terms: { start_time: amendedStart, end_time: amendedEnd },
      });
      expect(amendmentDraft!.commercial_terms!.purchases!.map(purchase => purchase.product_id))
        .toEqual(expect.arrayContaining([retainedProductId, addedProduct!.product_id]));
      expect(amendmentDraft!.commercial_terms!.purchases!.map(purchase => purchase.product_id))
        .not.toContain(omittedProductId);

      const finalizedAmendment = await callTenantTool(url, 12, 'refine_proposals', {
        idempotency_key: 'tenant-profile-amendment-final-01',
        refinements: [{ proposal_id: amendmentDraft!.proposal_id, action: 'finalize' }],
      }) as { result?: { structuredContent?: { results?: Array<{ proposal?: {
        proposal_id?: string;
        terms_digest?: string;
        base_media_buy_revision?: number;
      } }> } } };
      const amendment = finalizedAmendment.result?.structuredContent?.results?.[0]?.proposal;
      expect(amendment).toMatchObject({
        proposal_id: expect.any(String),
        terms_digest: expect.stringMatching(/^sha256:/),
        base_media_buy_revision: 1,
      });

      const amendmentAttempts = await Promise.all([
        callTenantTool(url, 13, 'accept_proposal', {
          idempotency_key: 'tenant-profile-amendment-accept-01',
          account,
          proposal_id: amendment!.proposal_id,
          proposal_terms_digest: amendment!.terms_digest,
        }),
        callTenantTool(url, 14, 'accept_proposal', {
          idempotency_key: 'tenant-profile-amendment-accept-02',
          account,
          proposal_id: amendment!.proposal_id,
          proposal_terms_digest: amendment!.terms_digest,
        }),
      ]) as Array<{ result?: { structuredContent?: {
        adcp_error?: { code?: string };
        revision?: number;
        accepted_proposal?: { base_media_buy_revision?: number; terms_digest?: string };
        purchase_bindings?: Array<{ product_id?: string; package_id?: string }>;
      } } }>;
      const amendmentSuccesses = amendmentAttempts.filter(attempt => !attempt.result?.structuredContent?.adcp_error);
      expect(amendmentSuccesses).toHaveLength(1);
      expect(amendmentAttempts.filter(attempt => attempt.result?.structuredContent?.adcp_error)).toHaveLength(1);
      expect(amendmentSuccesses[0]!.result?.structuredContent).toMatchObject({
        revision: 2,
        accepted_proposal: { base_media_buy_revision: 1, terms_digest: amendment!.terms_digest },
      });
      expect(amendmentSuccesses[0]!.result?.structuredContent?.purchase_bindings)
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ product_id: retainedProductId, package_id: retainedPackageId }),
          expect.objectContaining({ product_id: addedProduct!.product_id, package_id: expect.any(String) }),
        ]));

      const amendedRead = await callTenantTool(url, 15, 'get_media_buys', {
        account,
        media_buy_ids: [mediaBuyId],
      }) as { result?: { structuredContent?: { media_buys?: Array<{
        revision?: number;
        start_time?: string;
        end_time?: string;
        accepted_proposal_terms_digest?: string;
        packages?: Array<{ package_id?: string; product_id?: string; cancellation?: unknown; start_time?: string; end_time?: string }>;
      }> } } };
      const amendedBuy = amendedRead.result?.structuredContent?.media_buys?.[0];
      expect(amendedBuy).toMatchObject({
        revision: 2,
        start_time: amendedStart,
        end_time: amendedEnd,
        accepted_proposal_terms_digest: amendment!.terms_digest,
      });
      expect(amendedBuy!.packages).toEqual(expect.arrayContaining([
        expect.objectContaining({ package_id: retainedPackageId, product_id: retainedProductId, start_time: amendedStart, end_time: amendedEnd }),
        expect.objectContaining({ product_id: addedProduct!.product_id, start_time: amendedStart, end_time: amendedEnd }),
        expect.objectContaining({ product_id: omittedProductId, cancellation: expect.any(Object) }),
      ]));

      const cancellationDraftResponse = await callTenantTool(url, 16, 'refine_proposals', {
        idempotency_key: 'tenant-profile-cancel-draft-0001',
        account,
        refinements: [{
          proposal_id: amendment!.proposal_id,
          action: 'revise',
          change_kind: 'cancellation',
          ask: 'Cancel by mutual agreement.',
        }],
      }) as { result?: { structuredContent?: { results?: Array<{ proposals?: Array<{
        proposal_id?: string;
        commercial_terms?: { cancellation_terms?: { effective_at?: string } };
      }> }> } } };
      const cancellationDraft = cancellationDraftResponse.result?.structuredContent?.results?.[0]?.proposals?.[0];
      expect(Date.parse(cancellationDraft!.commercial_terms!.cancellation_terms!.effective_at!)).toBeLessThanOrEqual(Date.now());
      const finalizedCancellation = await callTenantTool(url, 17, 'refine_proposals', {
        idempotency_key: 'tenant-profile-cancel-final-0001',
        refinements: [{ proposal_id: cancellationDraft!.proposal_id, action: 'finalize' }],
      }) as { result?: { structuredContent?: { results?: Array<{ proposal?: {
        proposal_id?: string;
        terms_digest?: string;
        base_media_buy_revision?: number;
      } }> } } };
      const cancellation = finalizedCancellation.result?.structuredContent?.results?.[0]?.proposal;
      expect(cancellation?.base_media_buy_revision).toBe(2);
      const cancellationAccept = await callTenantTool(url, 18, 'accept_proposal', {
        idempotency_key: 'tenant-profile-cancel-accept-001',
        account,
        proposal_id: cancellation!.proposal_id,
        proposal_terms_digest: cancellation!.terms_digest,
      }) as { result?: { structuredContent?: {
        adcp_error?: { code?: string };
        revision?: number;
        media_buy_status?: string;
        purchase_bindings?: Array<{ package_id?: string }>;
        accepted_proposal?: { base_media_buy_revision?: number; terms_digest?: string };
      } } };
      expect(cancellationAccept.result?.structuredContent?.adcp_error, JSON.stringify(cancellationAccept)).toBeUndefined();
      expect(cancellationAccept.result?.structuredContent).toMatchObject({
        revision: 3,
        media_buy_status: 'canceled',
        accepted_proposal: { base_media_buy_revision: 2, terms_digest: cancellation!.terms_digest },
      });
      expect(cancellationAccept.result?.structuredContent?.purchase_bindings?.every(binding => binding.package_id)).toBe(true);
    } finally {
      await close();
    }
  }, 30000);

  it('executes the native 3.2 direct-buy lifecycle with atomic controls and accepted-snapshot readback', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'tenant-native-buy.example' },
        operator: 'tenant-native-buy.example',
      };
      await provisionAccount(url, account);
      const listed = await callTenantTool(url, 2, 'list_products', {
        account,
        criteria: { targeting_overlay: { geo_countries: ['US'] } },
        fields: ['pricing_options', 'format_options', 'measurement_terms', 'performance_standards'],
      }) as {
        result?: { structuredContent?: {
          outcome?: string;
          feed_version?: string;
          pricing_version?: string;
          products?: Array<{
            product_id?: string;
            pricing_options?: Array<{ pricing_option_id?: string }>;
          }>;
        } };
      };
      const catalog = listed.result?.structuredContent;
      const product = catalog?.products?.find(candidate => candidate.pricing_options?.[0]?.pricing_option_id);
      expect(catalog?.outcome).toBe('listed');
      expect(catalog?.feed_version).toEqual(expect.any(String));
      expect(catalog?.pricing_version).toEqual(expect.any(String));
      expect(product?.product_id).toEqual(expect.any(String));
      expect(product?.pricing_options?.[0]?.pricing_option_id).toEqual(expect.any(String));

      const startTime = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const endTime = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000).toISOString();
      const bought = await callTenantTool(url, 3, 'buy_products', {
        idempotency_key: 'tenant-native-buy-products-0001',
        account,
        feed_version: catalog!.feed_version,
        pricing_version: catalog!.pricing_version,
        purchases: [{
          product_id: product!.product_id,
          pricing_option_id: product!.pricing_options![0]!.pricing_option_id,
          budget: 50_000,
          targeting_overlay: { geo_countries: ['US'] },
          context: { correlation_id: 'native-purchase-0' },
        }],
        total_budget: { amount: 50_000, currency: 'USD' },
        start_time: startTime,
        end_time: endTime,
      }) as {
        result?: { structuredContent?: {
          adcp_error?: { code?: string; message?: string };
          status?: string;
          media_buy_id?: string;
          revision?: number;
          accepted_proposal?: {
            proposal_id?: string;
            proposal_status?: string;
            terms_digest?: string;
            commercial_terms?: { purchases?: Array<{ context?: unknown }> };
          };
          purchase_bindings?: Array<{ package_id?: string }>;
        } };
      };
      const commitment = bought.result?.structuredContent;
      expect(commitment?.adcp_error, JSON.stringify(commitment)).toBeUndefined();
      expect(commitment, JSON.stringify(commitment)).toMatchObject({
        status: 'completed',
        media_buy_id: expect.any(String),
        revision: 1,
        accepted_proposal: {
          proposal_status: 'accepted',
          terms_digest: expect.stringMatching(/^sha256:/),
        },
        purchase_bindings: [{ package_id: expect.any(String) }],
      });
      expect(commitment?.accepted_proposal?.commercial_terms?.purchases?.[0]?.context)
        .toEqual({ correlation_id: 'native-purchase-0' });

      const read = await callTenantTool(url, 4, 'get_media_buys', {
        account,
        media_buy_ids: [commitment!.media_buy_id],
      }) as {
        result?: { structuredContent?: { media_buys?: Array<{
          media_buy_id?: string;
          revision?: number;
          accepted_proposal_id?: string;
          accepted_proposal_terms_digest?: string;
          accepted_proposal?: { proposal_id?: string };
          packages?: Array<{ targeting_overlay?: unknown; context?: unknown }>;
        }> } };
      };
      expect(read.result?.structuredContent?.media_buys?.[0]).toMatchObject({
        media_buy_id: commitment!.media_buy_id,
        revision: 1,
        accepted_proposal_id: commitment!.accepted_proposal!.proposal_id,
        accepted_proposal_terms_digest: commitment!.accepted_proposal!.terms_digest,
        accepted_proposal: { proposal_id: commitment!.accepted_proposal!.proposal_id },
      });
      expect(read.result?.structuredContent?.media_buys?.[0]?.packages?.[0]).toMatchObject({
        targeting_overlay: { geo_countries: ['US'] },
        context: { correlation_id: 'native-purchase-0' },
      });

      const requote = await callTenantTool(url, 41, 'control_media_buy', {
        idempotency_key: 'tenant-native-control-requote-0001',
        account,
        media_buy_id: commitment!.media_buy_id,
        revision: 1,
        total_budget: { amount: 60_000, currency: 'USD' },
      }) as {
        result?: { structuredContent?: {
          adcp_error?: { code?: string; details?: { envelope_field?: string } };
        } };
      };
      expect(requote.result?.structuredContent?.adcp_error).toMatchObject({
        code: 'REQUOTE_REQUIRED',
        details: { envelope_field: 'total_budget.amount' },
      });

      const staleRequote = await callTenantTool(url, 411, 'control_media_buy', {
        idempotency_key: 'tenant-native-control-stale-requote-01',
        account,
        media_buy_id: commitment!.media_buy_id,
        revision: 0,
        total_budget: { amount: 60_000, currency: 'USD' },
      }) as { result?: { structuredContent?: { adcp_error?: { code?: string } } } };
      expect(staleRequote.result?.structuredContent?.adcp_error?.code).toBe('CONFLICT');

      const unchanged = await callTenantTool(url, 42, 'get_media_buys', {
        account,
        media_buy_ids: [commitment!.media_buy_id],
      }) as {
        result?: { structuredContent?: { media_buys?: Array<{
          revision?: number;
          total_budget?: number;
          accepted_proposal_terms_digest?: string;
        }> } };
      };
      expect(unchanged.result?.structuredContent?.media_buys?.[0]).toMatchObject({
        revision: 1,
        total_budget: 50_000,
        accepted_proposal_terms_digest: commitment!.accepted_proposal!.terms_digest,
      });

      const invalidControl = await callTenantTool(url, 5, 'control_media_buy', {
        idempotency_key: 'tenant-native-control-invalid-0001',
        account,
        media_buy_id: commitment!.media_buy_id,
        revision: 1,
        packages: [{ package_id: 'pkg-does-not-exist', paused: true }],
      }) as { result?: { structuredContent?: { adcp_error?: { code?: string } } } };
      expect(invalidControl.result?.structuredContent?.adcp_error?.code).toBe('PACKAGE_NOT_FOUND');

      const targetingRequote = await callTenantTool(url, 51, 'control_media_buy', {
        idempotency_key: 'tenant-native-targeting-requote-01',
        account,
        media_buy_id: commitment!.media_buy_id,
        revision: 1,
        packages: [{
          package_id: commitment!.purchase_bindings![0]!.package_id,
          targeting_overlay: { geo_countries: ['CA'] },
        }],
      }) as { result?: { structuredContent?: { adcp_error?: {
        code?: string;
        details?: { envelope_field?: string };
      } } } };
      expect(targetingRequote.result?.structuredContent?.adcp_error).toMatchObject({
        code: 'REQUOTE_REQUIRED',
        details: { envelope_field: 'packages[0].targeting_overlay' },
      });

      const controlled = await callTenantTool(url, 6, 'control_media_buy', {
        idempotency_key: 'tenant-native-control-valid-00001',
        account,
        media_buy_id: commitment!.media_buy_id,
        revision: 1,
        daily_budget_cap: 2_500,
      }) as {
        result?: { structuredContent?: {
          adcp_error?: { code?: string };
          status?: string;
          media_buy_id?: string;
          revision?: number;
        } };
      };
      expect(controlled.result?.structuredContent).toMatchObject({
        status: 'completed',
        media_buy_id: commitment!.media_buy_id,
        revision: 2,
      });
      expect(controlled.result?.structuredContent?.adcp_error).toBeUndefined();
    } finally {
      await close();
    }
  }, 30000);

  it('serves the GA "3.2" release pin from the newest 3.2 bundle on /sales', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      type Capabilities = { result?: { structuredContent?: Record<string, unknown> & {
        adcp_version?: string;
        adcp?: { supported_versions?: string[] };
      } } };
      const exact = await callTenantTool(url, 2, 'get_adcp_capabilities', {
        adcp_version: '3.2-rc.7',
      }) as Capabilities;
      const release = await callTenantTool(url, 3, 'get_adcp_capabilities', {
        adcp_version: '3.2',
        adcp_major_version: 3,
      }) as Capabilities;
      expect(release.result?.structuredContent?.adcp_version).toBe('3.2');
      expect(release.result?.structuredContent?.adcp?.supported_versions).toEqual(
        expect.arrayContaining(['3.2-rc.7', '3.2']),
      );
      // Same capability surface as the exact bundle pin: compact lifecycle,
      // Reliable Reporting, frequency caps and the rest of the 3.2 projection.
      const { adcp_version: _exactVersion, ...exactSurface } = exact.result!.structuredContent!;
      const { adcp_version: _releaseVersion, ...releaseSurface } = release.result!.structuredContent!;
      expect(releaseSurface).toEqual(exactSurface);
      expect((releaseSurface.media_buy as { lifecycle_tools?: string[] }).lifecycle_tools)
        .toEqual(expect.arrayContaining(['list_products', 'buy_products', 'control_media_buy']));

      const account = {
        brand: { domain: 'tenant-release-pin.example' },
        operator: 'tenant-release-pin.example',
      };
      await provisionAccount(url, account);
      const listed = await callTenantTool(url, 4, 'list_products', {
        adcp_version: '3.2',
        account,
        fields: ['pricing_options'],
      }) as {
        result?: { content?: Array<{ type?: string; text?: string }>; structuredContent?: {
          adcp_version?: string;
          outcome?: string;
          feed_version?: string;
          pricing_version?: string;
          products?: Array<{ product_id?: string; pricing_options?: Array<{ pricing_option_id?: string }> }>;
        } };
      };
      const catalog = listed.result?.structuredContent;
      expect(catalog?.adcp_version).toBe('3.2');
      expect(catalog?.outcome).toBe('listed');
      // Text mirrors of the structured result carry the same echo.
      for (const block of listed.result?.content ?? []) {
        if (block.type === 'text' && block.text?.includes('adcp_version')) {
          expect(block.text).not.toContain('3.2-rc.7');
        }
      }
      const product = catalog?.products?.find(candidate => candidate.pricing_options?.[0]?.pricing_option_id);
      expect(product?.product_id).toEqual(expect.any(String));

      const bought = await callTenantTool(url, 5, 'buy_products', {
        adcp_version: '3.2',
        idempotency_key: 'tenant-release-pin-buy-products-0001',
        account,
        feed_version: catalog!.feed_version,
        pricing_version: catalog!.pricing_version,
        purchases: [{
          product_id: product!.product_id,
          pricing_option_id: product!.pricing_options![0]!.pricing_option_id,
          budget: 10_000,
        }],
        total_budget: { amount: 10_000, currency: 'USD' },
        start_time: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        end_time: new Date(Date.now() + 31 * 24 * 60 * 60 * 1000).toISOString(),
      }) as {
        result?: { structuredContent?: {
          adcp_version?: string;
          adcp_error?: unknown;
          status?: string;
          media_buy_id?: string;
          revision?: number;
        } };
      };
      const commitment = bought.result?.structuredContent;
      expect(commitment?.adcp_error, JSON.stringify(commitment)).toBeUndefined();
      expect(commitment).toMatchObject({
        adcp_version: '3.2',
        status: 'completed',
        media_buy_id: expect.any(String),
        revision: 1,
      });
    } finally {
      await close();
    }
  }, 30000);

  it('binds governed native 3.2 purchases, proposal acceptance, and positive controls to their advertised tasks', async () => {
    // This books a June 2027 flight, which the agent refuses once that month starts.
    vi.useFakeTimers({ now: new Date('2026-12-14T12:00:00.000Z'), toFake: ['Date'] });
    // The cached catalog proposals carry an expiry from the clock that built them.
    onTestFinished(() => { vi.useRealTimers(); invalidateCache(); });
    const { baseUrl, close } = await bootServer();
    try {
      const salesUrl = `${baseUrl}/sales/profiles/constrained-seller/mcp`;
      const governanceUrl = `${baseUrl}/governance/mcp`;
      await initializeTenant(salesUrl);
      await initializeTenant(governanceUrl);
      const brand = { domain: 'tenant-governed-native.example' };
      const account = { brand, operator: brand.domain };
      const planId = 'plan-tenant-governed-native';
      const caller = `https://training-agent.adcontextprotocol.org/authenticated/${createHash('sha256')
        .update('test-token')
        .digest('hex')
        .slice(0, 32)}`;
      const targetAgent = `${getCanonicalBase()}/sales`;
      const structured = (response: Record<string, unknown>) => (
        response as { result?: { structuredContent?: Record<string, unknown> } }
      ).result?.structuredContent;

      const synced = structured(await callTenantTool(governanceUrl, 100, 'sync_plans', {
        idempotency_key: 'tenant-governed-native-plan-sync',
        brand,
        plans: [{
          plan_id: planId,
          brand,
          objectives: 'Exercise every governed native media-buy mutation.',
          budget: { total: 500_000, currency: 'USD', reallocation_threshold: 500_000 },
          flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
        }],
      }));
      expect(synced?.adcp_error, JSON.stringify(synced)).toBeUndefined();

      const authorize = async (
        id: number,
        tool: 'buy_products' | 'accept_proposal' | 'control_media_buy',
        payload: Record<string, unknown>,
        amount: number,
        proposal?: Record<string, unknown>,
      ): Promise<string> => {
        const approved = structured(await callTenantTool(governanceUrl, id, 'check_governance', {
          idempotency_key: `tenant-governed-native-check-${id}`,
          brand,
          plan_id: planId,
          caller,
          target_agent: targetAgent,
          tool,
          payload,
          proposed_commitment: { amount, currency: 'USD' },
          ...(proposal && { proposal }),
        }));
        expect(approved?.adcp_error, JSON.stringify(approved)).toBeUndefined();
        expect(approved?.governance_context).toEqual(expect.any(String));
        return approved!.governance_context as string;
      };

      await provisionAccount(salesUrl, account);
      const listed = structured(await callTenantTool(salesUrl, 101, 'list_products', {
        account,
        fields: ['pricing_options'],
      })) as {
        feed_version?: string;
        pricing_version?: string;
        products?: Array<{ product_id?: string; pricing_options?: Array<{ pricing_option_id?: string }> }>;
      };
      const product = listed.products?.find(candidate => candidate.pricing_options?.[0]?.pricing_option_id);
      expect(product?.product_id).toEqual(expect.any(String));

      const buyPayload = {
        idempotency_key: 'tenant-governed-native-buy-0001',
        account,
        feed_version: listed.feed_version,
        pricing_version: listed.pricing_version,
        purchases: [{
          product_id: product!.product_id,
          pricing_option_id: product!.pricing_options![0]!.pricing_option_id,
          budget: 50_000,
        }],
        total_budget: { amount: 50_000, currency: 'USD' },
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-06-30T23:59:59Z',
      };
      const buyContext = await authorize(102, 'buy_products', buyPayload, 50_000);
      const bought = structured(await callTenantTool(salesUrl, 103, 'buy_products', {
        ...buyPayload,
        governance_context: buyContext,
      })) as {
        adcp_error?: { code?: string };
        media_buy_id?: string;
        revision?: number;
        accepted_proposal?: { proposal_id?: string };
      };
      expect(bought?.adcp_error, JSON.stringify(bought)).toBeUndefined();
      expect(bought).toMatchObject({ media_buy_id: expect.any(String), revision: 1 });

      const amendmentDraft = structured(await callTenantTool(salesUrl, 104, 'refine_proposals', {
        idempotency_key: 'tenant-governed-native-amend-draft',
        account,
        refinements: [{
          proposal_id: bought.accepted_proposal!.proposal_id,
          action: 'revise',
          change_kind: 'amendment',
          constraints: { flight: { end_no_earlier_than: '2027-07-15T23:59:59Z' } },
        }],
      })) as { results?: Array<{ proposals?: Array<{ proposal_id?: string }> }> };
      const draftProposalId = amendmentDraft.results?.[0]?.proposals?.[0]?.proposal_id;
      expect(draftProposalId).toEqual(expect.any(String));
      const finalized = structured(await callTenantTool(salesUrl, 105, 'refine_proposals', {
        idempotency_key: 'tenant-governed-native-amend-final',
        account,
        refinements: [{ proposal_id: draftProposalId, action: 'finalize' }],
      })) as { results?: Array<{ proposal?: Record<string, unknown> & {
        proposal_id?: string;
        terms_digest?: string;
      } }> };
      const amendment = finalized.results?.[0]?.proposal;
      expect(amendment).toMatchObject({
        proposal_id: expect.any(String),
        terms_digest: expect.stringMatching(/^sha256:/),
      });

      const acceptPayload = {
        idempotency_key: 'tenant-governed-native-accept-01',
        account,
        proposal_id: amendment!.proposal_id,
        proposal_terms_digest: amendment!.terms_digest,
      };
      const acceptContext = await authorize(106, 'accept_proposal', acceptPayload, 0, amendment);
      const accepted = structured(await callTenantTool(salesUrl, 107, 'accept_proposal', {
        ...acceptPayload,
        governance_context: acceptContext,
      })) as { adcp_error?: { code?: string }; media_buy_id?: string; revision?: number };
      expect(accepted?.adcp_error, JSON.stringify(accepted)).toBeUndefined();
      expect(accepted).toMatchObject({ media_buy_id: bought.media_buy_id, revision: 2 });

      const decreased = structured(await callTenantTool(salesUrl, 108, 'control_media_buy', {
        idempotency_key: 'tenant-governed-native-decrease-01',
        account,
        media_buy_id: bought.media_buy_id,
        revision: 2,
        total_budget: { amount: 40_000, currency: 'USD' },
      })) as { adcp_error?: { code?: string }; revision?: number };
      expect(decreased?.adcp_error, JSON.stringify(decreased)).toBeUndefined();
      expect(decreased?.revision).toBe(3);

      const controlPayload = {
        idempotency_key: 'tenant-governed-native-increase-01',
        account,
        media_buy_id: bought.media_buy_id,
        revision: 3,
        total_budget: { amount: 45_000, currency: 'USD' },
      };
      const controlContext = await authorize(109, 'control_media_buy', controlPayload, 5_000);
      const controlled = structured(await callTenantTool(salesUrl, 110, 'control_media_buy', {
        ...controlPayload,
        governance_context: controlContext,
      })) as { adcp_error?: { code?: string }; media_buy_id?: string; revision?: number };
      expect(controlled?.adcp_error, JSON.stringify(controlled)).toBeUndefined();
      expect(controlled).toMatchObject({ media_buy_id: bought.media_buy_id, revision: 4 });

      const controlledBuy = structured(await callTenantTool(salesUrl, 1101, 'get_media_buys', {
        account,
        media_buy_ids: [bought.media_buy_id],
      })) as { media_buys?: Array<{ accepted_proposal_id?: string }> };
      expect(controlledBuy.media_buys?.[0]?.accepted_proposal_id).toBe(amendment!.proposal_id);

      const postControlDraft = structured(await callTenantTool(salesUrl, 111, 'refine_proposals', {
        idempotency_key: 'tenant-governed-native-post-control-draft',
        account,
        refinements: [{
          proposal_id: amendment!.proposal_id,
          action: 'revise',
          change_kind: 'amendment',
          constraints: { flight: { end_no_earlier_than: '2027-07-31T23:59:59Z' } },
        }],
      })) as { results?: Array<{ proposals?: Array<{ proposal_id?: string }> }> };
      const postControlDraftId = postControlDraft.results?.[0]?.proposals?.[0]?.proposal_id;
      expect(postControlDraftId).toEqual(expect.any(String));
      const postControlFinalized = structured(await callTenantTool(salesUrl, 112, 'refine_proposals', {
        idempotency_key: 'tenant-governed-native-post-control-final',
        account,
        refinements: [{ proposal_id: postControlDraftId, action: 'finalize' }],
      })) as { results?: Array<{ proposal?: Record<string, unknown> & {
        proposal_id?: string;
        terms_digest?: string;
        commercial_terms?: { total_budget?: { amount?: number; currency?: string } };
      } }> };
      const postControlAmendment = postControlFinalized.results?.[0]?.proposal;
      expect(postControlAmendment?.commercial_terms?.total_budget).toEqual({ amount: 45_000, currency: 'USD' });
      const postControlPayload = {
        idempotency_key: 'tenant-governed-native-post-control-accept',
        account,
        proposal_id: postControlAmendment!.proposal_id,
        proposal_terms_digest: postControlAmendment!.terms_digest,
      };
      const postControlContext = await authorize(
        113,
        'accept_proposal',
        postControlPayload,
        0,
        postControlAmendment,
      );
      const postControlAccepted = structured(await callTenantTool(salesUrl, 114, 'accept_proposal', {
        ...postControlPayload,
        governance_context: postControlContext,
      })) as { adcp_error?: { code?: string }; media_buy_id?: string; revision?: number };
      expect(postControlAccepted?.adcp_error, JSON.stringify(postControlAccepted)).toBeUndefined();
      expect(postControlAccepted).toMatchObject({ media_buy_id: bought.media_buy_id, revision: 5 });

      const cancellationDraft = structured(await callTenantTool(salesUrl, 115, 'refine_proposals', {
        idempotency_key: 'tenant-governed-native-cancel-draft',
        account,
        refinements: [{
          proposal_id: postControlAmendment!.proposal_id,
          action: 'revise',
          change_kind: 'cancellation',
          ask: 'Cancel without a fee by mutual agreement.',
        }],
      })) as { results?: Array<{ proposals?: Array<{ proposal_id?: string }> }> };
      const cancellationDraftId = cancellationDraft.results?.[0]?.proposals?.[0]?.proposal_id;
      expect(cancellationDraftId).toEqual(expect.any(String));
      const cancellationFinalized = structured(await callTenantTool(salesUrl, 116, 'refine_proposals', {
        idempotency_key: 'tenant-governed-native-cancel-final',
        account,
        refinements: [{ proposal_id: cancellationDraftId, action: 'finalize' }],
      })) as { results?: Array<{ proposal?: Record<string, unknown> & {
        proposal_id?: string;
        terms_digest?: string;
      } }> };
      const cancellation = cancellationFinalized.results?.[0]?.proposal;
      const cancelPayload = {
        idempotency_key: 'tenant-governed-native-cancel-accept',
        account,
        proposal_id: cancellation!.proposal_id,
        proposal_terms_digest: cancellation!.terms_digest,
      };
      const cancelContext = await authorize(117, 'accept_proposal', cancelPayload, 0, cancellation);
      const canceled = structured(await callTenantTool(salesUrl, 118, 'accept_proposal', {
        ...cancelPayload,
        governance_context: cancelContext,
      })) as { adcp_error?: { code?: string }; media_buy_status?: string; revision?: number };
      expect(canceled?.adcp_error, JSON.stringify(canceled)).toBeUndefined();
      expect(canceled).toMatchObject({ media_buy_status: 'canceled', revision: 6 });
    } finally {
      await close();
    }
  }, 30000);

  it('buys seeded offers and accepts repeated approval-required amendments', async () => {
    // This books a June 2027 flight, which the agent refuses once that month starts.
    vi.useFakeTimers({ now: new Date('2026-12-14T12:00:00.000Z'), toFake: ['Date'] });
    // The cached catalog proposals carry an expiry from the clock that built them.
    onTestFinished(() => { vi.useRealTimers(); invalidateCache(); });
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/profiles/constrained-seller/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'tenant-seeded-native-buy.example' },
        operator: 'tenant-seeded-native-buy.example',
        sandbox: true,
      };
      const productId = 'seeded_native_buy_product';
      const pricingOptionId = 'seeded_native_buy_cpm';
      await callTenantTool(url, 70, 'comply_test_controller', {
        account,
        scenario: 'seed_product',
        params: {
          product_id: productId,
          fixture: {
            name: 'Seeded native buy product',
            description: 'A deterministic seeded offer',
            delivery_type: 'guaranteed',
            channels: ['display'],
            format_ids: [{
              agent_url: 'https://creative.adcontextprotocol.org/',
              id: 'display_300x250_image',
              width: 300,
              height: 250,
            }],
          },
        },
      });
      await callTenantTool(url, 71, 'comply_test_controller', {
        account,
        scenario: 'seed_pricing_option',
        params: {
          product_id: productId,
          pricing_option_id: pricingOptionId,
          fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
        },
      });

      await provisionAccount(url, account);
      const listed = await callTenantTool(url, 72, 'list_products', {
        account,
        criteria: { product_ids: [productId] },
        fields: ['pricing_options', 'format_options'],
      }) as { result?: { structuredContent?: {
        feed_version?: string;
        pricing_version?: string;
        products?: Array<{
          product_id?: string;
          pricing_options?: Array<{ pricing_option_id?: string; fixed_price?: number }>;
        }>;
      } } };
      const offer = listed.result?.structuredContent;
      expect(offer?.products?.[0]).toMatchObject({
        product_id: productId,
        pricing_options: [{ pricing_option_id: pricingOptionId, fixed_price: 12 }],
      });

      const initialRead = await callTenantTool(url, 721, 'get_media_buys', { account }) as {
        result?: { structuredContent?: { media_buys?: unknown[] } };
      };
      const initialBuyCount = initialRead.result?.structuredContent?.media_buys?.length;

      const invalidPricing = await callTenantTool(url, 73, 'buy_products', {
        idempotency_key: 'tenant-seeded-invalid-price-0001',
        account,
        feed_version: offer!.feed_version,
        pricing_version: offer!.pricing_version,
        purchases: [{ product_id: productId, pricing_option_id: 'not-advertised', budget: 1_000 }],
        total_budget: { amount: 1_000, currency: 'USD' },
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
      }) as { result?: { structuredContent?: { status?: string; errors?: Array<{
        code?: string;
        field?: string;
        details?: { rejected_value?: string; accepted_values?: string[] };
      }> } } };
      // buy_products rejections surface as the media-buy-commitment-response
      // "Commitment Error" arm: status "failed" plus a preserved errors[] array.
      expect(invalidPricing.result?.structuredContent?.status).toBe('failed');
      expect(invalidPricing.result?.structuredContent?.errors?.[0]).toMatchObject({
        code: 'INVALID_PRICING_OPTION',
        field: 'purchases[0].pricing_option_id',
        details: { rejected_value: 'not-advertised', accepted_values: [pricingOptionId] },
      });

      const stalePricing = await callTenantTool(url, 74, 'buy_products', {
        idempotency_key: 'tenant-seeded-stale-price-00001',
        account,
        feed_version: offer!.feed_version,
        pricing_version: `${offer!.pricing_version}-stale`,
        purchases: [{ product_id: productId, pricing_option_id: pricingOptionId, budget: 1_000 }],
        total_budget: { amount: 1_000, currency: 'USD' },
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
      }) as { result?: { structuredContent?: { status?: string; errors?: Array<{ code?: string; field?: string }> } } };
      expect(stalePricing.result?.structuredContent?.status).toBe('failed');
      expect(stalePricing.result?.structuredContent?.errors?.[0]).toMatchObject({
        code: 'INVALID_REQUEST',
        field: 'pricing_version',
      });

      const unchangedRead = await callTenantTool(url, 741, 'get_media_buys', { account }) as {
        result?: { structuredContent?: { media_buys?: unknown[] } };
      };
      expect(unchangedRead.result?.structuredContent?.media_buys).toHaveLength(initialBuyCount ?? 0);

      const bought = await callTenantTool(url, 75, 'buy_products', {
        idempotency_key: 'tenant-seeded-native-buy-00001',
        account,
        feed_version: offer!.feed_version,
        pricing_version: offer!.pricing_version,
        purchases: [{ product_id: productId, pricing_option_id: pricingOptionId, budget: 1_000 }],
        total_budget: { amount: 1_000, currency: 'USD' },
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
      }) as { result?: { structuredContent?: {
        adcp_error?: unknown;
        media_buy_id?: string;
        revision?: number;
        accepted_proposal?: {
          proposal_id?: string;
          commercial_terms?: { purchases?: Array<{
            product_id?: string;
            pricing_option_id?: string;
            pricing?: { fixed_price?: number };
          }> };
        };
      } } };
      expect(bought.result?.structuredContent?.adcp_error, JSON.stringify(bought)).toBeUndefined();
      expect(bought.result?.structuredContent).toMatchObject({
        media_buy_id: expect.any(String),
        revision: 1,
        accepted_proposal: { commercial_terms: { purchases: [{
          product_id: productId,
          pricing_option_id: pricingOptionId,
          pricing: { fixed_price: 12 },
        }] } },
      });

      let sourceProposalId = bought.result!.structuredContent!.accepted_proposal!.proposal_id!;
      for (let iteration = 0; iteration < 4; iteration += 1) {
        const endTime = new Date(Date.UTC(2027, 6, 2 + iteration)).toISOString();
        const draftResponse = await callTenantTool(url, 760 + iteration * 3, 'refine_proposals', {
          idempotency_key: `tenant-seeded-amend-draft-000${iteration}`,
          account,
          refinements: [{
            proposal_id: sourceProposalId,
            action: 'revise',
            change_kind: 'amendment',
            constraints: { flight: { end_no_earlier_than: endTime } },
          }],
        }) as { result?: { structuredContent?: { results?: Array<{ proposals?: Array<{ proposal_id?: string }> }> } } };
        const draftId = draftResponse.result?.structuredContent?.results?.[0]?.proposals?.[0]?.proposal_id;
        expect(draftId, JSON.stringify(draftResponse)).toEqual(expect.any(String));

        const finalizedResponse = await callTenantTool(url, 761 + iteration * 3, 'refine_proposals', {
          idempotency_key: `tenant-seeded-amend-final-000${iteration}`,
          refinements: [{ proposal_id: draftId, action: 'finalize' }],
        }) as { result?: { structuredContent?: { results?: Array<{ proposal?: {
          proposal_id?: string;
          terms_digest?: string;
        } }> } } };
        const committedAmendment = finalizedResponse.result?.structuredContent?.results?.[0]?.proposal;
        expect(committedAmendment?.terms_digest, JSON.stringify(finalizedResponse)).toMatch(/^sha256:/);

        const acceptedAmendment = await callTenantTool(url, 762 + iteration * 3, 'accept_proposal', {
          idempotency_key: `tenant-seeded-amend-accept-00${iteration}`,
          account,
          proposal_id: committedAmendment!.proposal_id,
          proposal_terms_digest: committedAmendment!.terms_digest,
        }) as { result?: { structuredContent?: {
          adcp_error?: { code?: string };
          revision?: number;
          accepted_proposal?: { proposal_id?: string };
        } } };
        expect(acceptedAmendment.result?.structuredContent?.adcp_error, JSON.stringify(acceptedAmendment)).toBeUndefined();
        expect(acceptedAmendment.result?.structuredContent?.revision).toBe(iteration + 2);
        sourceProposalId = acceptedAmendment.result!.structuredContent!.accepted_proposal!.proposal_id!;
      }
    } finally {
      await close();
    }
  }, 30000);

  it('advertises the executable DOOH sales profile and channel', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const response = await callTenantTool(url, 31, 'get_adcp_capabilities', {}) as {
        result?: { structuredContent?: {
          specialisms?: string[];
          media_buy?: { portfolio?: { primary_channels?: string[] } };
        } };
      };
      const capabilities = response.result?.structuredContent;
      expect(capabilities?.specialisms).toContain('sales-dooh');
      expect(capabilities?.specialisms).toContain('sales-broadcast-tv');
      expect(capabilities?.media_buy?.portfolio?.primary_channels).toContain('dooh');
      expect(capabilities?.media_buy?.portfolio?.primary_channels).toContain('linear_tv');
    } finally {
      await close();
    }
  }, 30000);

  it('keeps the hold scenario on 3.2, withholds the 3.3 sales-fixed-rate id below 3.3, and withdraws both from 3.1 and 3.0 pins', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      type Capabilities = { result?: { structuredContent?: {
        specialisms?: string[];
        compliance_testing?: { scenarios?: string[] };
      } } };
      const capabilitiesAt = async (id: number, args: Record<string, unknown>) => {
        const response = await callTenantTool(url, id, 'get_adcp_capabilities', args) as Capabilities;
        return response.result?.structuredContent;
      };

      const current = await capabilitiesAt(41, { adcp_version: '3.2' });
      // `sales-fixed-rate` is a 3.3 enum value; a 3.2 response must not list it.
      expect(current?.specialisms).not.toContain('sales-fixed-rate');
      expect(current?.specialisms).toContain('sales-guaranteed');
      expect(current?.compliance_testing?.scenarios).toContain('force_media_buy_confirmation');

      for (const [id, args] of [
        [42, { adcp_version: '3.1' }],
        [43, { adcp_version: '3.0' }],
      ] as const) {
        const older = await capabilitiesAt(id, { ...args });
        expect(older?.specialisms, JSON.stringify(args)).not.toContain('sales-fixed-rate');
        expect(older?.specialisms, JSON.stringify(args)).toContain('sales-guaranteed');
        expect(older?.compliance_testing?.scenarios, JSON.stringify(args)).not.toContain('force_media_buy_confirmation');
      }
    } finally {
      await close();
    }
  }, 30000);

  it('rejects a governed rights acquisition without persisting a grant', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/brand/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'tenant-rights-gov.example' },
        operator: 'pinnacle-agency.example',
      };
      await callTenantTool(url, 2, 'sync_accounts', {
        accounts: [{ ...account, billing: 'operator', payment_terms: 'net_30' }],
        idempotency_key: 'tenant-rights-gov-sync-accounts',
      });
      await callTenantTool(url, 3, 'sync_governance', {
        accounts: [{
          account,
          governance_agents: [{
            url: 'https://governance.example/mcp',
            authentication: {
              schemes: ['Bearer'],
              credentials: 'gov-token-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
            },
          }],
        }],
        idempotency_key: 'tenant-rights-gov-sync-governance',
      });
      const catalog = await callTenantTool(url, 4, 'get_rights', {
        buyer: { domain: 'pinnacle-agency.example' },
        query: 'commercial rights',
        uses: ['commercial'],
      }) as { result?: { structuredContent?: { rights?: Array<{
        rights_id?: string;
        pricing_options?: Array<{ pricing_option_id?: string }>;
      }> } } };
      const rightsId = catalog.result?.structuredContent?.rights?.[0]?.rights_id;
      const pricingOptionId = catalog.result?.structuredContent?.rights?.[0]?.pricing_options?.[0]?.pricing_option_id;
      expect(rightsId).toBeDefined();
      expect(pricingOptionId).toBeDefined();

      const denied = await callTenantTool(url, 5, 'acquire_rights', {
        account,
        rights_id: rightsId,
        pricing_option_id: pricingOptionId,
        buyer: { domain: 'pinnacle-agency.example' },
        campaign: {
          description: 'Governance denial smoke test',
          uses: ['commercial'],
          countries: ['US'],
          estimated_impressions: 1_000_000,
          start_date: '2099-04-01',
          end_date: '2099-06-30',
        },
        revocation_webhook: {
          url: 'https://pinnacle-agency.example/webhooks/revocation',
          authentication: { schemes: ['Bearer'], credentials: 'revocation-token-xxxxxxxxxxxxxxxx' },
        },
        idempotency_key: 'tenant-rights-gov-acquire-denied',
      }) as { result?: { structuredContent?: { rights_status?: string; reason?: string } } };
      expect(denied.result?.structuredContent?.rights_status).toBe('rejected');
      expect(denied.result?.structuredContent?.reason).toMatch(/governance approval/i);

      const update = await callTenantTool(url, 6, 'update_rights', {
        account,
        rights_id: rightsId,
        paused: true,
        idempotency_key: 'tenant-rights-gov-no-grant-update',
      }) as { result?: { structuredContent?: {
        errors?: Array<{ code?: string }>;
        adcp_error?: { code?: string };
      } } };
      const updateError = update.result?.structuredContent?.adcp_error?.code
        ?? update.result?.structuredContent?.errors?.[0]?.code;
      expect(updateError).toBe('REFERENCE_NOT_FOUND');
    } finally {
      await close();
    }
  }, 30000);

  it('rejects paid creative execution without governance authorization', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/creative-builder/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'tenant-creative-gov.example' },
        operator: 'pinnacle-agency.example',
      };
      await callTenantTool(url, 2, 'sync_accounts', {
        accounts: [{ ...account, billing: 'operator', payment_terms: 'net_30' }],
        idempotency_key: 'tenant-creative-gov-sync-accounts',
      });
      await callTenantTool(url, 3, 'sync_governance', {
        accounts: [{
          account,
          governance_agents: [{
            url: 'https://governance.example/mcp',
            authentication: {
              schemes: ['Bearer'],
              credentials: 'gov-token-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
            },
          }],
        }],
        idempotency_key: 'tenant-creative-gov-sync-governance',
      });
      const transformers = await callTenantTool(url, 4, 'list_transformers', {
        account,
        include_pricing: true,
      }) as { result?: { structuredContent?: { transformers?: Array<{
        transformer_id?: string;
        output_capability_ids?: string[];
      }> } } };
      const transformer = transformers.result?.structuredContent?.transformers?.[0];
      expect(transformer?.transformer_id).toBeDefined();
      expect(transformer?.output_capability_ids?.[0]).toBeDefined();

      const denied = await callTenantTool(url, 5, 'build_creative', {
        account,
        mode: 'execute',
        transformer_id: transformer?.transformer_id,
        target_capability_id: transformer?.output_capability_ids?.[0],
        message: 'Produce a 30-second voiceover.',
        idempotency_key: 'tenant-creative-gov-build-denied',
      }) as { result?: { structuredContent?: { errors?: Array<{
        code?: string;
        details?: { findings?: Array<{ category_id?: string }> };
      }> } } };
      const error = denied.result?.structuredContent?.errors?.[0];
      expect(error?.code).toBe('PERMISSION_DENIED');
      expect(error?.details?.findings?.[0]?.category_id).toBe('governance_context');
    } finally {
      await close();
    }
  }, 30000);

  it('inherits paid transformer governance when refining a retained build variant', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/creative-builder/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'tenant-creative-refine-gov.example' },
        operator: 'pinnacle-agency.example',
      };
      await callTenantTool(url, 2, 'sync_accounts', {
        accounts: [{ ...account, billing: 'operator', payment_terms: 'net_30' }],
        idempotency_key: 'tenant-creative-refine-sync-accounts',
      });
      const transformers = await callTenantTool(url, 3, 'list_transformers', {
        account,
        include_pricing: true,
      }) as { result?: { structuredContent?: { transformers?: Array<{
        transformer_id?: string;
        output_capability_ids?: string[];
      }> } } };
      const transformer = transformers.result?.structuredContent?.transformers?.[0];
      const parent = await callTenantTool(url, 4, 'build_creative', {
        account,
        mode: 'execute',
        transformer_id: transformer?.transformer_id,
        target_capability_id: transformer?.output_capability_ids?.[0],
        message: 'Produce the original 30-second voiceover.',
        idempotency_key: 'tenant-creative-refine-parent-build',
      }) as { result?: { structuredContent?: { build_variant_id?: string } } };
      const buildVariantId = parent.result?.structuredContent?.build_variant_id;
      expect(buildVariantId).toBeDefined();

      await callTenantTool(url, 5, 'sync_governance', {
        accounts: [{
          account,
          governance_agents: [{
            url: 'https://governance.example/mcp',
            authentication: {
              schemes: ['Bearer'],
              credentials: 'gov-token-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
            },
          }],
        }],
        idempotency_key: 'tenant-creative-refine-sync-governance',
      });

      const denied = await callTenantTool(url, 6, 'build_creative', {
        account,
        mode: 'execute',
        refine_from_build_variant_id: buildVariantId,
        message: 'Make the delivery warmer.',
        idempotency_key: 'tenant-creative-refine-denied',
      }) as { result?: { structuredContent?: { errors?: Array<{ code?: string }> } } };
      expect(denied.result?.structuredContent?.errors?.[0]?.code).toBe('PERMISSION_DENIED');
    } finally {
      await close();
    }
  }, 30000);

  it('advertises sales vendor-metric optimization capabilities', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: 'Bearer test-token',
      };
      await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2025-03-26', clientInfo: { name: 'x', version: '1' }, capabilities: {} },
        }),
      });
      const r = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'get_adcp_capabilities', arguments: { adcp_version: '3.2' } },
        }),
      });
      const body = await r.json() as {
        result?: {
          content?: Array<{ type?: string; text?: string }>;
          structuredContent?: {
            adcp_version?: string;
            adcp?: { major_versions?: number[]; supported_versions?: string[] };
            media_buy?: {
              features?: { inline_creative_management?: boolean };
              supported_optimization_metrics?: string[];
              vendor_metric_optimization?: { supported_targets?: string[]; supported_metrics?: Array<{ vendor: { domain: string }; metric_id: string }> };
              conversion_tracking?: { supported_targets?: string[] };
            };
            creative?: {
              supported_formats?: Array<{ capability_id?: string; operations?: string[] }>;
              preview?: { routes?: Array<{ capability_id?: string; rendering_origin?: string }> };
            };
            compliance_testing?: { scenarios?: string[] };
          };
        };
      };
      const mediaBuy = body.result?.structuredContent?.media_buy;
      const creative = body.result?.structuredContent?.creative;
      const previewCapabilityIds = creative?.supported_formats
        ?.filter(format => format.operations?.includes('preview'))
        .map(format => format.capability_id) ?? [];
      const previewRouteIds = creative?.preview?.routes?.map(route => route.capability_id) ?? [];
      expect(body.result?.structuredContent?.adcp_version).toBe('3.2');
      expect(body.result?.structuredContent?.adcp?.major_versions).toContain(3);
      // 3.3 GA is advertised last; 3.3-rc.3, the retired preview, stays listed as
      // an exact pin before it.
      expect(body.result?.structuredContent?.adcp?.supported_versions).toEqual(['3.0', '3.1-beta.5', '3.1-beta.7', '3.1-rc.4', '3.1-rc.6', '3.1-rc.7', '3.1-rc.8', '3.1-rc.9', '3.1-rc.10', '3.1-rc.14', '3.1-rc.15', '3.1', '3.2-beta.6', '3.2-rc.0', '3.2-rc.7', '3.2', '3.3-rc.3', '3.3']);
      expect(mediaBuy?.features?.inline_creative_management).toBe(true);
      expect(mediaBuy?.supported_optimization_metrics).toContain('clicks');
      expect(mediaBuy?.vendor_metric_optimization?.supported_targets).toContain('threshold_rate');
      // The supported_metrics rollup is a 3.3 field (#8070), withheld from
      // this 3.2 response (#8487) and served at 3.3 (checked below).
      expect(mediaBuy?.vendor_metric_optimization).not.toHaveProperty('supported_metrics');
      expect(mediaBuy?.conversion_tracking?.supported_targets).toEqual(['cost_per']);
      expect(previewCapabilityIds.length).toBeGreaterThan(0);
      expect(previewRouteIds).toEqual(previewCapabilityIds);
      expect(creative?.preview?.routes?.every(route => (
        route.rendering_origin === 'agent_approximation'
      ))).toBe(true);
      expect(body.result?.structuredContent?.compliance_testing?.scenarios).toEqual(
        expect.arrayContaining(SALES_CURRENT_SCENARIOS),
      );
      expect(body.result?.structuredContent?.compliance_testing?.scenarios)
        .toContain('reporting_core_lifecycle_probe');
      // An unpinned caller on a tenant route is served the current 3.3 line,
      // which adds the supported_metrics rollup the 3.2 response withholds.
      const unpinnedResponse = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'get_adcp_capabilities', arguments: {} },
        }),
      });
      const unpinned = await unpinnedResponse.json() as {
        result?: { structuredContent?: {
          adcp_version?: string;
          adcp?: { supported_versions?: string[] };
          media_buy?: { vendor_metric_optimization?: Record<string, unknown> };
        } };
      };
      expect(unpinned.result?.structuredContent?.adcp_version).toBe('3.3');
      expect(unpinned.result?.structuredContent?.adcp?.supported_versions)
        .toEqual(body.result?.structuredContent?.adcp?.supported_versions);
      expect(unpinned.result?.structuredContent?.media_buy?.vendor_metric_optimization)
        .toHaveProperty('supported_metrics');
      const validation = validateSourceSchema(
        'protocol/get-adcp-capabilities-response.json',
        body.result?.structuredContent,
      );
      expect(validation.valid, JSON.stringify(validation.errors)).toBe(true);
      expect(body.result?.content?.[0]?.text).toBe('Capabilities retrieved successfully.');
      expect(body.result?.content?.[0]?.text)
        .not.toBe(JSON.stringify(body.result?.structuredContent));
    } finally {
      await close();
    }
  }, 15000);

  it('reconciles a forced create_media_buy task through submitted and completed states', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'async-lifecycle.example' },
        operator: 'pinnacle-agency.example',
        sandbox: true,
      };
      const taskId = 'task_training_async_lifecycle';
      const completion = {
        media_buy_id: 'mb_training_async_lifecycle',
        media_buy_status: 'pending_creatives',
        confirmed_at: '2026-08-15T12:00:00Z',
        revision: 1,
        currency: 'USD',
        packages: [{
          package_id: 'pkg_training_async_lifecycle',
          product_id: 'async_lifecycle_video_q3',
          pricing_option_id: 'async_lifecycle_cpm',
          budget: 30_000,
          paused: false,
        }],
      };
      const payload = (response: Record<string, unknown>) => (
        response as { result?: { structuredContent?: Record<string, unknown> } }
      ).result?.structuredContent;

      const forced = payload(await callTenantTool(url, 2, 'comply_test_controller', {
        account,
        scenario: 'force_create_media_buy_arm',
        params: { arm: 'submitted', task_id: taskId },
      }));
      expect(forced?.success).toBe(true);

      const submitted = payload(await callTenantTool(url, 3, 'create_media_buy', {
        account,
        brand: account.brand,
        start_time: 'asap',
        end_time: '2099-09-30T23:59:59Z',
        packages: [{
          product_id: 'async_lifecycle_video_q3',
          pricing_option_id: 'async_lifecycle_cpm',
          budget: 30_000,
        }],
        idempotency_key: 'training-async-lifecycle-create-0001',
      }));
      expect(submitted).toMatchObject({ status: 'submitted', task_id: taskId });

      const pendingRead = payload(await callTenantTool(url, 4, 'get_task_status', {
        account,
        task_id: taskId,
      }));
      expect(pendingRead).toMatchObject({
        task_id: taskId,
        task_type: 'create_media_buy',
        protocol: 'media-buy',
        status: 'submitted',
      });

      const pendingList = payload(await callTenantTool(url, 5, 'list_tasks', {
        account,
        filters: { task_ids: [taskId], task_type: 'create_media_buy' },
        pagination: { max_results: 1 },
      }));
      expect(pendingList?.tasks).toEqual([
        expect.objectContaining({ task_id: taskId, task_type: 'create_media_buy', status: 'submitted' }),
      ]);

      const beforeApproval = payload(await callTenantTool(url, 51, 'get_media_buys', {
        account,
        media_buy_ids: [completion.media_buy_id],
      }));
      expect(beforeApproval?.media_buys).toEqual([]);

      const signalsUrl = `${baseUrl}/signals/mcp`;
      await initializeTenant(signalsUrl);
      const salesAccountId = `synthetic_${createHash('sha256')
        .update(accountScopeFromRef(account))
        .digest('hex')
        .slice(0, 32)}`;
      const crossTenantRead = payload(await callTenantTool(signalsUrl, 6, 'list_tasks', {
        account: { account_id: salesAccountId },
        filters: { task_ids: [taskId] },
        pagination: { max_results: 1 },
      }));
      expect(crossTenantRead).toMatchObject({ tasks: [] });

      const rivalCompletion = { ...completion, media_buy_id: 'mb_training_async_lifecycle_rival' };
      const completionAttempts = await Promise.all([completion, rivalCompletion].map((result, index) =>
        callTenantTool(url, 7 + index, 'comply_test_controller', {
          account,
          scenario: 'force_task_completion',
          params: { task_id: taskId, result },
        }).then(payload)));
      expect(completionAttempts.filter(attempt => attempt?.success)).toHaveLength(1);
      const actualCompletion = completionAttempts[0]?.success ? completion : rivalCompletion;
      const rejectedCompletion = completionAttempts[0]?.success ? rivalCompletion : completion;
      expect(completionAttempts.find(attempt => attempt?.success)).toMatchObject({ current_state: 'completed' });

      const terminalRead = payload(await callTenantTool(url, 8, 'get_task_status', {
        account,
        task_id: taskId,
        include_result: true,
      }));
      expect(terminalRead).toMatchObject({
        task_id: taskId,
        task_type: 'create_media_buy',
        status: 'completed',
        result: actualCompletion,
      });

      const approvedBuy = payload(await callTenantTool(url, 52, 'get_media_buys', {
        account,
        media_buy_ids: [actualCompletion.media_buy_id, rejectedCompletion.media_buy_id],
      }));
      expect(approvedBuy?.media_buys).toEqual([
        expect.objectContaining({
          media_buy_id: actualCompletion.media_buy_id,
          status: actualCompletion.media_buy_status,
          packages: expect.arrayContaining([
            expect.objectContaining({ package_id: actualCompletion.packages[0].package_id }),
          ]),
        }),
      ]);

      const terminalList = payload(await callTenantTool(url, 9, 'list_tasks', {
        account,
        filters: { task_ids: [taskId], task_type: 'create_media_buy', status: 'completed' },
        pagination: { max_results: 1 },
      }));
      expect(terminalList?.tasks).toEqual([
        expect.objectContaining({ task_id: taskId, task_type: 'create_media_buy', status: 'completed' }),
      ]);
    } finally {
      await close();
    }
  }, 60000);

  it('isolates forced get_signals tasks across natural account operators', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/signals/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'signals-task-scope.example' },
        operator: 'signals-task-scope.example',
        sandbox: true,
      };
      const otherAccount = {
        ...account,
        operator: 'operator-b.example',
      };
      const taskId = 'task_training_signals_account_scope';
      const payload = (response: Record<string, unknown>) => (
        response as { result?: { structuredContent?: Record<string, unknown> } }
      ).result?.structuredContent;

      expect(payload(await callTenantTool(url, 10, 'comply_test_controller', {
        account,
        scenario: 'force_get_signals_arm',
        params: { arm: 'submitted', task_id: taskId },
      }))).toMatchObject({ success: true });

      await provisionAccount(url, account);
      expect(payload(await callTenantTool(url, 11, 'get_signals', {
        account,
        discovery_mode: 'brief',
        signal_spec: 'People researching electric vehicles',
        pagination: { max_results: 5 },
      }))).toMatchObject({ status: 'submitted', task_id: taskId });

      expect(payload(await callTenantTool(url, 12, 'list_tasks', {
        account,
        filters: { task_ids: [taskId], task_type: 'get_signals' },
        pagination: { max_results: 1 },
      }))).toMatchObject({
        query_summary: { total_matching: 1, returned: 1 },
        tasks: [expect.objectContaining({ task_id: taskId })],
      });

      expect(payload(await callTenantTool(url, 13, 'list_tasks', {
        account: otherAccount,
        filters: { task_ids: [taskId], task_type: 'get_signals' },
        pagination: { max_results: 1 },
      }))).toMatchObject({
        query_summary: { total_matching: 0, returned: 0 },
        tasks: [],
      });

      expect(payload(await callTenantTool(url, 14, 'comply_test_controller', {
        account: otherAccount,
        scenario: 'force_get_signals_arm',
        params: { arm: 'submitted', task_id: taskId },
      }))).toMatchObject({ success: true });

      await provisionAccount(url, otherAccount);
      expect(payload(await callTenantTool(url, 15, 'get_signals', {
        account: otherAccount,
        discovery_mode: 'brief',
        signal_spec: 'People researching electric vehicles',
        pagination: { max_results: 5 },
      }))).toMatchObject({ status: 'submitted', task_id: taskId });

      expect(payload(await callTenantTool(url, 16, 'list_tasks', {
        account: otherAccount,
        filters: { task_ids: [taskId], task_type: 'get_signals' },
        pagination: { max_results: 1 },
      }))).toMatchObject({
        query_summary: { total_matching: 1, returned: 1 },
        tasks: [expect.objectContaining({ task_id: taskId })],
      });

      expect(payload(await callTenantTool(url, 17, 'comply_test_controller', {
        account,
        scenario: 'force_task_completion',
        params: {
          task_id: taskId,
          result: { signals: [], cache_scope: 'public' },
        },
      }))).toMatchObject({ success: true, current_state: 'completed' });

      expect(payload(await callTenantTool(url, 18, 'comply_test_controller', {
        account: otherAccount,
        scenario: 'force_task_completion',
        params: {
          task_id: taskId,
          result: { signals: [], cache_scope: 'public' },
        },
      }))).toMatchObject({ success: true, current_state: 'completed' });
    } finally {
      await close();
    }
  }, 30000);

  it('isolates controller-forced get_signals tasks across opaque sandbox accounts', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/signals/mcp`;
      await initializeTenant(url);
      // comply_test_controller carries account_id plus the required sandbox
      // assertion. The training agent treats every account as a sandbox
      // account, so the controller admits opaque account_ids; isolation comes
      // from per-account state, not from refusing the call.
      const account = { account_id: 'signals_opaque_task_account' };
      const otherAccount = { account_id: 'signals_opaque_task_account_b' };
      const taskId = 'task_training_signals_opaque_scope';
      const payload = (response: Record<string, unknown>) => (
        response as { result?: { structuredContent?: Record<string, unknown> } }
      ).result?.structuredContent;
      const brief = {
        discovery_mode: 'brief',
        signal_spec: 'People researching electric vehicles',
        pagination: { max_results: 5 },
      };

      expect(payload(await callTenantTool(url, 20, 'comply_test_controller', {
        account: { ...account, sandbox: true },
        scenario: 'force_get_signals_arm',
        params: { arm: 'submitted', task_id: taskId },
      }))).toMatchObject({ success: true });

      const other = payload(await callTenantTool(url, 21, 'get_signals', { account: otherAccount, ...brief }));
      expect(other?.status).not.toBe('submitted');
      expect(other?.task_id).toBeUndefined();

      expect(payload(await callTenantTool(url, 22, 'list_tasks', {
        account: otherAccount,
        filters: { task_ids: [taskId], task_type: 'get_signals' },
        pagination: { max_results: 1 },
      }))).toMatchObject({ query_summary: { total_matching: 0, returned: 0 }, tasks: [] });

      expect(payload(await callTenantTool(url, 23, 'get_signals', { account, ...brief })))
        .toMatchObject({ status: 'submitted', task_id: taskId });
    } finally {
      await close();
    }
  }, 30000);

  it('isolates forced task completion by authenticated owner and account', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      const ownerA = 'demo-task-owner-a-v1';
      const ownerB = 'demo-task-owner-b-v1';
      await initializeTenant(url, ownerA);
      await initializeTenant(url, ownerB);

      const accountA = {
        brand: { domain: 'task-owner-a.example' },
        operator: 'pinnacle-agency.example',
        operator_unit: { id: 'unit-a' },
        sandbox: true,
      };
      const accountAOtherUnit = {
        ...accountA,
        operator_unit: { id: 'unit-b' },
      };
      const accountB = {
        brand: { domain: 'task-owner-b.example' },
        operator: 'pinnacle-agency.example',
        sandbox: true,
      };
      const taskId = 'task_shared_across_scopes';
      const payload = (response: Record<string, unknown>) => (
        response as { result?: { structuredContent?: Record<string, unknown> } }
      ).result?.structuredContent;
      const armAndCreate = async (
        token: string,
        account: Record<string, unknown>,
        suffix: string,
      ) => {
        const armed = payload(await callTenantTool(url, 20, 'comply_test_controller', {
          account,
          scenario: 'force_create_media_buy_arm',
          params: { arm: 'submitted', task_id: taskId },
        }, token));
        expect(armed?.success).toBe(true);
        const submitted = payload(await callTenantTool(url, 21, 'create_media_buy', {
          account,
          brand: (account as { brand: unknown }).brand,
          start_time: 'asap',
          end_time: '2099-09-30T23:59:59Z',
          packages: [{
            product_id: 'async_lifecycle_video_q3',
            pricing_option_id: 'async_lifecycle_cpm',
            budget: 30_000,
          }],
          idempotency_key: `training-task-scope-${suffix}-0001`,
        }, token));
        expect(submitted).toMatchObject({ status: 'submitted', task_id: taskId });
      };
      const read = async (token: string, account: Record<string, unknown>) => payload(
        await callTenantTool(url, 22, 'get_task_status', { account, task_id: taskId, include_result: true }, token),
      );
      const complete = async (
        token: string,
        account: Record<string, unknown>,
        mediaBuyId: string,
      ) => payload(await callTenantTool(url, 23, 'comply_test_controller', {
        account,
        scenario: 'force_task_completion',
        params: {
          task_id: taskId,
          result: {
            media_buy_id: mediaBuyId,
            media_buy_status: 'pending_creatives',
            confirmed_at: '2026-08-15T12:00:00Z',
            revision: 1,
            currency: 'USD',
            packages: [{
              package_id: `pkg_${mediaBuyId}`,
              product_id: 'async_lifecycle_video_q3',
              pricing_option_id: 'async_lifecycle_cpm',
              budget: 30_000,
              paused: false,
            }],
          },
        },
      }, token));

      await armAndCreate(ownerA, accountA, 'owner-a-account-a');

      expect(await complete(ownerB, accountA, 'mb_cross_owner_attack')).toMatchObject({
        status: 'failed',
        success: false,
        error: 'NOT_FOUND',
      });
      expect(await complete(ownerA, accountB, 'mb_cross_account_attack')).toMatchObject({
        status: 'failed',
        success: false,
        error: 'NOT_FOUND',
      });
      expect(await complete(ownerA, accountAOtherUnit, 'mb_cross_unit_attack')).toMatchObject({
        status: 'failed',
        success: false,
        error: 'NOT_FOUND',
      });
      expect(await read(ownerA, accountA)).toMatchObject({ status: 'submitted' });

      const ownerACompletion = await complete(ownerA, accountA, 'mb_owner_a_account_a');
      expect(ownerACompletion, JSON.stringify(ownerACompletion)).toMatchObject({
        success: true,
        current_state: 'completed',
      });
      expect(await read(ownerA, accountA)).toMatchObject({
        status: 'completed',
        result: { media_buy_id: 'mb_owner_a_account_a' },
      });
    } finally {
      await close();
    }
  }, 20000);

  it('does not trust a caller-supplied task owner scope when buyer-agent resolution fails', async () => {
    const { baseUrl, close } = await bootServer();
    const token = 'test-token';
    const resolveSpy = vi.spyOn(trainingBuyerAgentRegistry, 'resolve');
    try {
      const url = `${baseUrl}/signals/mcp`;
      await initializeTenant(url, token);
      const account = {
        brand: { domain: 'task-owner-forgery.example' },
        operator: 'pinnacle-agency.example',
        sandbox: true,
      };
      const taskId = 'task_owner_scope_forgery';
      const payload = (response: Record<string, unknown>) => (
        response as { result?: { structuredContent?: Record<string, unknown> } }
      ).result?.structuredContent;

      expect(payload(await callTenantTool(url, 30, 'comply_test_controller', {
        account,
        scenario: 'force_get_signals_arm',
        params: { arm: 'submitted', task_id: taskId },
      }, token))).toMatchObject({ success: true });
      await provisionAccount(url, account, token);
      expect(payload(await callTenantTool(url, 31, 'get_signals', {
        account,
        discovery_mode: 'brief',
        signal_spec: 'People researching electric vehicles',
        pagination: { max_results: 5 },
      }, token))).toMatchObject({ status: 'submitted', task_id: taskId });

      // Simulate a credential that authenticates but has no registered buyer
      // agent. The router must remove the forged internal owner before the
      // comply adapter sees the request.
      // Both the router and the SDK may resolve this credential during one
      // request. Keep every lookup unresolved for the forged request.
      resolveSpy.mockResolvedValue(null);
      const keyId = createHash('sha256').update(token).digest('hex').slice(0, 32);
      const attack = payload(await callTenantTool(url, 32, 'comply_test_controller', {
        account,
        scenario: 'force_task_completion',
        params: {
          task_id: taskId,
          result: { signals: [], cache_scope: 'public' },
        },
        __training_task_owner_scope:
          `agent:https://training-agent.adcontextprotocol.org/authenticated/${keyId}`,
      }, token));

      expect(attack).toMatchObject({ success: false, error: 'NOT_FOUND' });
      resolveSpy.mockRestore();
      expect(payload(await callTenantTool(url, 33, 'get_task_status', {
        account,
        task_id: taskId,
      }, token))).toMatchObject({ status: 'submitted' });
    } finally {
      resolveSpy.mockRestore();
      await close();
    }
  }, 30000);

  it('executes seller-managed controls through a durable revision-bound task', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'seller-managed-control.example' },
        operator: 'seller-managed-control.example',
        sandbox: true,
      };
      const payload = (response: Record<string, unknown>) => (
        response as { result?: { structuredContent?: Record<string, unknown> } }
      ).result?.structuredContent;

      const seeded = payload(await callTenantTool(url, 20, 'comply_test_controller', {
        account,
        scenario: 'seed_media_buy',
        params: {
          media_buy_id: 'seller_managed_control_buy',
          fixture: {
            status: 'active',
            currency: 'USD',
            total_budget: 10_000,
            start_time: '2026-01-01T00:00:00Z',
            end_time: '2099-12-31T23:59:59Z',
            packages: [{
              package_id: 'seller_managed_control_package',
              product_id: 'seller_managed_control_product',
              pricing_option_id: 'seller_managed_control_pricing',
              budget: 10_000,
            }],
            accepted_proposal: {
              proposal_id: 'seller_managed_control_proposal',
              proposal_kind: 'new_media_buy',
              proposal_status: 'accepted',
              accepted_at: '2026-01-01T00:00:00Z',
              media_buy_id: 'seller_managed_control_buy',
              name: 'Seller-managed control task',
              commercial_terms: {
                brand: account.brand,
                purchases: [],
                start_time: '2026-01-01T00:00:00Z',
                end_time: '2099-12-31T23:59:59Z',
                total_budget: { amount: 10_000, currency: 'USD' },
                change_terms: [{
                  term_id: 'seller_managed_budget_increase',
                  action: 'increase_budget',
                  service_mode: 'seller_managed',
                  allowed_statuses: ['active', 'pending_creatives'],
                  constraints: { kind: 'budget', max_delta_percent: 20 },
                }],
              },
              terms_digest: 'sha256:DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
            },
          },
        },
      }));
      expect(seeded?.success).toBe(true);

      const before = payload(await callTenantTool(url, 19, 'get_media_buys', {
        account,
        media_buy_ids: ['seller_managed_control_buy'],
      }));
      expect(
        (before?.media_buys as Array<Record<string, unknown>> | undefined)?.[0]?.available_actions,
        JSON.stringify(before),
      ).toEqual([{
        task: 'control_media_buy',
        action: 'increase_budget',
        mode: 'seller_managed',
        change_term_id: 'seller_managed_budget_increase',
      }]);

      const request = {
        idempotency_key: 'seller-managed-control-task-0001',
        account,
        media_buy_id: 'seller_managed_control_buy',
        revision: 1,
        total_budget: { amount: 11_000, currency: 'USD' },
      };
      const submitted = payload(await callTenantTool(url, 21, 'control_media_buy', request));
      expect(submitted, JSON.stringify(submitted)).toMatchObject({ status: 'submitted' });
      expect(typeof submitted?.task_id).toBe('string');
      const taskId = String(submitted?.task_id);

      const replay = payload(await callTenantTool(url, 22, 'control_media_buy', request));
      expect(replay).toMatchObject({ task_id: taskId });

      let terminal: Record<string, unknown> | undefined;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        terminal = payload(await callTenantTool(url, 23 + attempt, 'get_task_status', {
          account,
          task_id: taskId,
          include_result: true,
        }));
        if (terminal?.status === 'completed' || terminal?.status === 'failed') break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(terminal).toMatchObject({
        task_id: taskId,
        task_type: 'control_media_buy',
        status: 'completed',
        result: {
          status: 'completed',
          media_buy_id: 'seller_managed_control_buy',
          revision: 2,
        },
      });

      // Drop the SDK replay cache after the durable task has advanced the
      // media-buy revision. The platform must recover the original task from
      // its stable principal/account/idempotency row before stale-revision
      // preflight, and the registry must accept the exact task replay.
      await clearIdempotencyCache();
      const postCompletionReplay = payload(await callTenantTool(url, 79, 'control_media_buy', request));
      expect(postCompletionReplay).toMatchObject({ status: 'submitted', task_id: taskId });

      const read = payload(await callTenantTool(url, 80, 'get_media_buys', {
        account,
        media_buy_ids: ['seller_managed_control_buy'],
      }));
      expect((read?.media_buys as Array<Record<string, unknown>> | undefined)?.[0]).toMatchObject({
        media_buy_id: 'seller_managed_control_buy',
        revision: 2,
        total_budget: 11_000,
      });

      // Model a replacement worker after the media-buy CAS committed but
      // before the outbox/task terminal write. The task-bound receipt must
      // return the original artifact without applying the increase twice or
      // rejecting the original revision as stale.
      const replayArgs = registerSharedPublicBrandPartition(
        structuredClone(request),
        account.brand.domain,
      );
      const recovered = await runWithSessionContext(async () => await handleControlMediaBuy(
        replayArgs,
        { mode: 'open' },
        {
          sellerManagedExecution: {
            kind: 'execute',
            taskId,
            mediaBuyId: 'seller_managed_control_buy',
            expectedRevision: 1,
            actions: ['increase_budget'],
          },
        },
      ));
      expect(recovered).toMatchObject({
        status: 'completed',
        media_buy_id: 'seller_managed_control_buy',
        revision: 2,
      });

      const stale = payload(await callTenantTool(url, 81, 'control_media_buy', {
        ...request,
        idempotency_key: 'seller-managed-control-task-stale-0002',
      }));
      expect(stale?.adcp_error).toMatchObject({ code: 'CONFLICT' });
      const readAfterStale = payload(await callTenantTool(url, 82, 'get_media_buys', {
        account,
        media_buy_ids: ['seller_managed_control_buy'],
      }));
      expect((readAfterStale?.media_buys as Array<Record<string, unknown>> | undefined)?.[0]).toMatchObject({
        revision: 2,
        total_budget: 11_000,
      });
    } finally {
      await close();
    }
  }, 15000);

  it('preserves binding creative format metadata through list_products', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'compact-creative-metadata.example' },
        operator: 'compact-creative-metadata.example',
        sandbox: true,
      };
      const productId = 'compact_creative_metadata_product';
      const format = {
        format_option_id: 'homepage_image', format_kind: 'image',
        params: { width: 300, height: 250 },
        technical_requirements_complete: true,
        tracker_execution_contract: { complete: true, honored: [] },
        macro_resolution_capabilities: [{
          dialect: 'adcp', dialect_semantic: 'AD_WIDTH',
          mapping_status: 'verified_universal', universal_semantic: 'AD_WIDTH',
          operation: 'resolve_value', performed_by: 'seller',
          supported_contexts: ['url_query_value'],
          supported_encodings: [{ kind: 'none', depth: 0 }],
        }],
      };
      const seeded = await callTenantTool(url, 70, 'comply_test_controller', {
        account, scenario: 'seed_product',
        params: {
          product_id: productId,
          fixture: {
            name: 'Compact creative metadata product', channels: ['display'],
            delivery_type: 'guaranteed',
            format_options: [{
              ...format,
              v1_format_ref: [{
                agent_url: 'https://creative.adcontextprotocol.org/', id: 'display_300x250_image',
              }],
              seller_internal_note: 'Never returned on the compact wire.',
            }],
          },
        },
      }) as { result?: { structuredContent?: { success?: boolean } } };
      expect(seeded.result?.structuredContent?.success, JSON.stringify(seeded)).toBe(true);
      await provisionAccount(url, account);

      for (const [index, fields] of [undefined, ['format_options']].entries()) {
        const listed = await callTenantTool(url, 72 + index, 'list_products', {
          adcp_version: '3.2', account, criteria: { product_ids: [productId] }, ...(fields && { fields }),
        }) as { result?: { structuredContent?: {
          products?: Array<{ product_id?: string; format_options?: Array<Record<string, unknown>> }>;
        } } };
        const result = listed.result?.structuredContent;
        expect(result?.products, JSON.stringify(listed)).toHaveLength(1);
        expect(result?.products?.[0].product_id).toBe(productId);
        expect(result?.products?.[0].format_options).toEqual([format]);
        // The call pins 3.2, where the compact lifecycle first shipped, so the
        // response is graded against that line's newest published schema, not
        // the 3.3 source: 3.2's list_products does not compose the protocol
        // envelope and rejects the `status` the 3.3 source requires, and the
        // SDK omits `status` for a served 3.2 (adcp-client#3493).
        const served = (result as { adcp_version?: unknown } | undefined)?.adcp_version;
        expect(served).toBe('3.2');
        const validation = validatePublishedSchema(
          newestPublishedRelease('3.2'),
          'media-buy/list-products-response.json',
          result,
        );
        expect(validation.valid, JSON.stringify(validation.errors)).toBe(true);
      }
    } finally {
      await close();
    }
  }, 30000);

  it('serves the AdCP 3.1 dual product shape through the explicit legacy facade', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      for (const domain of [
        'legacy-product-facade.example',
        'legacy-product-wire.example',
        'canonical-product-wire.example',
      ]) {
        await provisionAccount(url, { brand: { domain }, operator: 'pinnacle-agency.example' });
      }
      const body = await callTenantTool(url, 2, 'get_products', {
        adcp_version: '3.1',
        idempotency_key: 'dual-product-shape-default-0001',
        buying_mode: 'wholesale',
        account: {
          brand: { domain: 'legacy-product-facade.example' },
          operator: 'pinnacle-agency.example',
        },
      }) as {
        result?: {
          structuredContent?: {
            errors?: Array<{ code?: string }>;
            products?: Array<{
              format_ids?: unknown[];
              format_options?: Array<{
                format_kind?: string;
                canonical_formats_only?: boolean;
                v1_format_ref?: unknown;
              }>;
            }>;
          };
        };
      };
      const payload = body.result?.structuredContent;
      expect(payload?.errors).toBeUndefined();
      expect(payload?.products?.length).toBeGreaterThan(0);
      expect(payload?.products?.every(product =>
        Array.isArray(product.format_ids)
        && Array.isArray(product.format_options) && product.format_options.length > 0
      )).toBe(true);
      // The dual shape carries the same formats twice: format_ids is exactly the
      // options' v1_format_ref set, empty when every option is canonical-only (#8802).
      const formatKey = (ref: unknown) => JSON.stringify([(ref as { agent_url?: unknown }).agent_url, (ref as { id?: unknown }).id]);
      for (const product of payload?.products ?? []) {
        const refs = (product.format_options ?? []).flatMap(option =>
          Array.isArray(option.v1_format_ref) ? option.v1_format_ref : []);
        expect((product.format_ids ?? []).map(formatKey).sort()).toEqual(refs.map(formatKey).sort());
      }
      const carousel = payload?.products
        ?.flatMap(product => product.format_options ?? [])
        .find(option => option.format_kind === 'image_carousel');
      expect(carousel).toEqual(expect.objectContaining({ canonical_formats_only: true }));
      expect(carousel).not.toHaveProperty('v1_format_ref');

      const legacy = await callTenantTool(url, 3, 'get_products', {
        adcp_version: '3.1',
        idempotency_key: 'dual-product-shape-legacy-0001',
        buying_mode: 'wholesale',
        account: {
          brand: { domain: 'legacy-product-wire.example' },
          operator: 'pinnacle-agency.example',
        },
        ext: { adcp: { creative_wire: 'legacy' } },
      }) as {
        result?: { structuredContent?: { products?: Array<Record<string, unknown>> } };
      };
      if (!legacy.result?.structuredContent?.products) throw new Error(JSON.stringify(legacy));
      expect(legacy.result.structuredContent.products.length).toBeGreaterThan(0);
      expect(legacy.result?.structuredContent?.products?.every(product =>
        Array.isArray(product.format_ids) && !Object.hasOwn(product, 'format_options')
      )).toBe(true);

      const canonical = await callTenantTool(url, 4, 'get_products', {
        adcp_version: '3.1',
        idempotency_key: 'dual-product-shape-canonical-0001',
        buying_mode: 'wholesale',
        account: {
          brand: { domain: 'canonical-product-wire.example' },
          operator: 'pinnacle-agency.example',
        },
        ext: { adcp: { creative_wire: 'canonical' } },
      }) as {
        result?: { structuredContent?: { products?: Array<Record<string, unknown>> } };
      };
      expect(canonical.result?.structuredContent?.products?.length).toBeGreaterThan(0);
      expect(canonical.result?.structuredContent?.products?.every(product =>
        Array.isArray(product.format_options) && !Object.hasOwn(product, 'format_ids')
      )).toBe(true);
    } finally {
      await close();
    }
  }, 30000);

  it('preserves canonical creative identity on every creative-capable tenant route', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      for (const [index, tenant] of ['sales', 'creative'].entries()) {
        const url = `${baseUrl}/${tenant}/mcp`;
        await initializeTenant(url);
        const account = {
          brand: { domain: `canonical-${tenant}.example` },
          operator: 'pinnacle-agency.example',
        };
        const creativeId = `cr_canonical_${tenant}`;
        const formatOptionRef = {
          scope: 'publisher',
          publisher_domain: 'publisher.example',
          format_option_id: 'homepage_image',
        };
        const sync = await callTenantTool(url, 10 + index * 2, 'sync_creatives', {
          adcp_version: '3.1',
          idempotency_key: `canonical-${tenant}-sync-0001`,
          account,
          creatives: [{
            creative_id: creativeId,
            format_kind: 'image',
            format_option_ref: formatOptionRef,
            name: `Canonical ${tenant} creative`,
          }],
        }) as {
          result?: {
            structuredContent?: {
              errors?: Array<{ code?: string }>;
              creatives?: Array<{ creative_id?: string; action?: string }>;
            };
          };
        };
        expect(sync.result?.structuredContent?.errors).toBeUndefined();
        expect(sync.result?.structuredContent?.creatives).toEqual([
          expect.objectContaining({ creative_id: creativeId, action: 'created' }),
        ]);

        const listed = await callTenantTool(url, 11 + index * 2, 'list_creatives', {
          adcp_version: '3.1',
          account,
          creative_ids: [creativeId],
        }) as {
          result?: {
            structuredContent?: {
              errors?: Array<{ code?: string }>;
              creatives?: Array<Record<string, unknown>>;
            };
          };
        };
        const creative = listed.result?.structuredContent?.creatives?.[0];
        expect(listed.result?.structuredContent?.errors).toBeUndefined();
        expect(creative).toEqual(expect.objectContaining({
          creative_id: creativeId,
          format_kind: 'image',
          format_option_ref: formatOptionRef,
        }));
        expect(creative).not.toHaveProperty('format_id');
      }

      const crossDialectUrl = `${baseUrl}/sales/mcp`;
      const crossDialectAccount = {
        brand: { domain: 'cross-dialect-creative.example' },
        operator: 'pinnacle-agency.example',
      };
      const legacyRef = { agent_url: getAgentUrl(), id: 'display_300x250' };
      await callTenantTool(crossDialectUrl, 18, 'sync_creatives', {
        adcp_version: '3.1',
        idempotency_key: 'cross-dialect-legacy-sync-0001',
        account: crossDialectAccount,
        creatives: [{ creative_id: 'cr_legacy_to_canonical', format_id: legacyRef }],
        ext: { adcp: { creative_wire: 'legacy' } },
      });
      const canonicalRead = await callTenantTool(crossDialectUrl, 19, 'list_creatives', {
        adcp_version: '3.1',
        account: crossDialectAccount,
        filters: {
          creative_ids: ['cr_legacy_to_canonical'],
          format_kinds: ['image'],
        },
        ext: { adcp: { creative_wire: 'canonical' } },
      }) as {
        result?: {
          structuredContent?: {
            errors?: Array<{ code?: string }>;
            creatives?: Array<Record<string, unknown>>;
          };
        };
      };
      expect(canonicalRead.result?.structuredContent?.errors).toBeUndefined();
      expect(canonicalRead.result?.structuredContent?.creatives?.[0]).toEqual(
        expect.objectContaining({ creative_id: 'cr_legacy_to_canonical', format_kind: 'image' }),
      );
      expect(canonicalRead.result?.structuredContent?.creatives?.[0]).not.toHaveProperty('format_id');

      await callTenantTool(crossDialectUrl, 20, 'sync_creatives', {
        adcp_version: '3.1',
        idempotency_key: 'cross-dialect-canonical-sync-0001',
        account: crossDialectAccount,
        creatives: [{
          creative_id: 'cr_canonical_to_legacy',
          format_kind: 'image',
          format_option_ref: { scope: 'product', format_option_id: 'display_300x250_image' },
        }],
      });
      const legacyRead = await callTenantTool(crossDialectUrl, 21, 'list_creatives', {
        adcp_version: '3.1',
        account: crossDialectAccount,
        filters: {
          creative_ids: ['cr_canonical_to_legacy'],
          format_ids: [legacyRef],
        },
        ext: { adcp: { creative_wire: 'legacy' } },
      }) as {
        result?: {
          structuredContent?: {
            errors?: Array<{ code?: string }>;
            creatives?: Array<Record<string, unknown>>;
          };
        };
      };
      expect(legacyRead.result?.structuredContent?.errors).toBeUndefined();
      expect(legacyRead.result?.structuredContent?.creatives?.[0]).toEqual(
        expect.objectContaining({
          creative_id: 'cr_canonical_to_legacy',
          format_id: expect.objectContaining({ id: 'display_300x250' }),
        }),
      );
      expect(legacyRead.result?.structuredContent?.creatives?.[0]).not.toHaveProperty('format_kind');

      const builderUrl = `${baseUrl}/creative-builder/mcp`;
      await initializeTenant(builderUrl);
      const builderSync = await callTenantTool(builderUrl, 20, 'sync_creatives', {
        adcp_version: '3.1',
        idempotency_key: 'canonical-creative-builder-sync-0001',
        account: {
          brand: { domain: 'canonical-creative-builder.example' },
          operator: 'pinnacle-agency.example',
        },
        creatives: [{
          creative_id: 'cr_canonical_creative_builder',
          format_kind: 'image',
          format_option_ref: {
            scope: 'publisher',
            publisher_domain: 'publisher.example',
            format_option_id: 'homepage_image',
          },
          name: 'Canonical creative-builder creative',
        }],
      }) as {
        result?: {
          structuredContent?: {
            errors?: Array<{ code?: string }>;
            creatives?: Array<{ creative_id?: string; action?: string }>;
          };
        };
      };
      expect(builderSync.result?.structuredContent?.errors).toBeUndefined();
      expect(builderSync.result?.structuredContent?.creatives).toEqual([
        expect.objectContaining({ creative_id: 'cr_canonical_creative_builder', action: 'created' }),
      ]);
      const builderRead = await callTenantTool(builderUrl, 22, 'build_creative', {
        adcp_version: '3.1',
        idempotency_key: 'canonical-creative-builder-read-0001',
        account: {
          brand: { domain: 'canonical-creative-builder.example' },
          operator: 'pinnacle-agency.example',
        },
        creative_id: 'cr_canonical_creative_builder',
      }) as {
        result?: { structuredContent?: { creative_manifest?: Record<string, unknown> } };
      };
      expect(builderRead.result?.structuredContent?.creative_manifest).toEqual(
        expect.objectContaining({
          format_kind: 'image',
          format_option_ref: {
            scope: 'publisher',
            publisher_domain: 'publisher.example',
            format_option_id: 'homepage_image',
          },
        }),
      );
      expect(builderRead.result?.structuredContent?.creative_manifest).not.toHaveProperty('format_id');

      const builderTransform = await callTenantTool(builderUrl, 23, 'build_creative', {
        adcp_version: '3.1',
        idempotency_key: 'canonical-creative-builder-transform-0001',
        account: {
          brand: { domain: 'canonical-creative-builder.example' },
          operator: 'pinnacle-agency.example',
        },
        creative_id: 'cr_canonical_creative_builder',
        target_capability_id: 'audio_vo',
      }) as {
        result?: { structuredContent?: { creative_manifest?: Record<string, unknown> } };
      };
      expect(builderTransform.result?.structuredContent?.creative_manifest).toEqual(
        expect.objectContaining({ format_kind: 'audio_hosted' }),
      );
      expect(builderTransform.result?.structuredContent?.creative_manifest).not.toHaveProperty('format_option_ref');
      expect(builderTransform.result?.structuredContent?.creative_manifest).not.toHaveProperty('format_id');
    } finally {
      await close();
    }
  }, 30000);

  it('preserves 3.0 creative identity through explicit legacy handler seams', async () => {
    const { baseUrl, close } = await bootServer({ storyboardCompat: { version: '3.0' } });
    try {
      const legacySalesUrl = `${baseUrl}/sales/mcp`;
      await initializeTenant(legacySalesUrl);
      const legacyProducts = await callTenantTool(legacySalesUrl, 25, 'get_products', {
        adcp_version: '3.0',
        buying_mode: 'wholesale',
        account: {
          brand: { domain: 'three-zero-product-wire.example' },
          operator: 'pinnacle-agency.example',
        },
        ext: { adcp: { creative_wire: 'legacy' } },
      }) as {
        result?: { structuredContent?: { products?: Array<Record<string, unknown>> } };
      };
      expect(legacyProducts.result?.structuredContent?.products?.length).toBeGreaterThan(0);
      expect(legacyProducts.result?.structuredContent?.products?.every(product =>
        Array.isArray(product.format_ids) && !Object.hasOwn(product, 'format_options')
      )).toBe(true);

      const localFormat = {
        agent_url: getAgentUrl(),
        id: 'display_image',
        width: 300,
        height: 250,
      };
      const externalFormat = {
        agent_url: 'https://creative.partner.example',
        id: 'video_30s',
        duration_ms: 30_000,
      };
      for (const [index, tenant] of ['sales', 'creative'].entries()) {
        const url = `${baseUrl}/${tenant}/mcp`;
        await initializeTenant(url);
        const account = {
          brand: { domain: `legacy-creative-${tenant}.example` },
          operator: 'pinnacle-agency.example',
        };
        const localCreativeId = `cr_legacy_${tenant}`;
        const externalCreativeId = `cr_external_legacy_${tenant}`;
        const sync = await callTenantTool(url, 30 + index * 3, 'sync_creatives', {
          adcp_version: '3.0',
          idempotency_key: `legacy-creative-${tenant}-sync-0001`,
          account,
          creatives: [
            {
              creative_id: localCreativeId,
              format_id: localFormat,
              name: `Legacy ${tenant} creative`,
            },
            {
              creative_id: externalCreativeId,
              format_id: externalFormat,
              name: `External legacy ${tenant} creative`,
            },
          ],
          ext: { adcp: { creative_wire: 'legacy' } },
        }) as {
          result?: {
            structuredContent?: {
              errors?: Array<{ code?: string }>;
              creatives?: Array<{ creative_id?: string; action?: string }>;
            };
          };
        };
        expect(sync.result?.structuredContent?.errors).toBeUndefined();
        expect(sync.result?.structuredContent?.creatives).toEqual([
          expect.objectContaining({ creative_id: localCreativeId, action: 'created' }),
          expect.objectContaining({ creative_id: externalCreativeId, action: 'created' }),
        ]);

        const listed = await callTenantTool(url, 31 + index * 3, 'list_creatives', {
          adcp_version: '3.0',
          account,
          filters: { format_ids: [localFormat] },
          ext: { adcp: { creative_wire: 'legacy' } },
        }) as {
          result?: {
            structuredContent?: {
              errors?: Array<{ code?: string }>;
              creatives?: Array<{
                creative_id?: string;
                format_id?: {
                  agent_url?: string;
                  id?: string;
                  width?: number;
                  height?: number;
                  duration_ms?: number;
                };
                format_kind?: string;
              }>;
            };
          };
        };
        const payload = listed.result?.structuredContent;
        expect(payload).toEqual(expect.objectContaining({
          creatives: [
            expect.objectContaining({
              creative_id: localCreativeId,
              format_id: localFormat,
            }),
          ],
        }));
        expect(payload?.creatives?.[0]?.format_kind).toBeUndefined();

        const external = await callTenantTool(url, 32 + index * 3, 'list_creatives', {
          adcp_version: '3.0',
          account,
          creative_ids: [externalCreativeId],
          ext: { adcp: { creative_wire: 'legacy' } },
        }) as {
          result?: { structuredContent?: { creatives?: Array<{ format_id?: unknown }> } };
        };
        expect(external.result?.structuredContent?.creatives?.[0]?.format_id).toEqual(externalFormat);
      }

      const builderUrl = `${baseUrl}/creative-builder/mcp`;
      await initializeTenant(builderUrl);
      const builderSync = await callTenantTool(builderUrl, 40, 'sync_creatives', {
        adcp_version: '3.0',
        idempotency_key: 'legacy-creative-builder-sync-0001',
        account: {
          brand: { domain: 'legacy-creative-builder.example' },
          operator: 'pinnacle-agency.example',
        },
        creatives: [{
          creative_id: 'cr_legacy_creative_builder',
          format_id: localFormat,
          name: 'Legacy creative-builder creative',
        }],
        ext: { adcp: { creative_wire: 'legacy' } },
      }) as {
        result?: {
          structuredContent?: {
            errors?: Array<{ code?: string }>;
            creatives?: Array<{ creative_id?: string; action?: string }>;
          };
        };
      };
      expect(builderSync.result?.structuredContent?.errors).toBeUndefined();
      expect(builderSync.result?.structuredContent?.creatives).toEqual([
        expect.objectContaining({ creative_id: 'cr_legacy_creative_builder', action: 'created' }),
      ]);
      const builderRead = await callTenantTool(builderUrl, 41, 'build_creative', {
        adcp_version: '3.0',
        idempotency_key: 'legacy-creative-builder-read-0001',
        account: {
          brand: { domain: 'legacy-creative-builder.example' },
          operator: 'pinnacle-agency.example',
        },
        creative_id: 'cr_legacy_creative_builder',
        ext: { adcp: { creative_wire: 'legacy' } },
      }) as {
        result?: { structuredContent?: { creative_manifest?: Record<string, unknown> } };
      };
      expect(
        builderRead.result?.structuredContent?.creative_manifest,
        JSON.stringify(builderRead),
      ).toEqual(
        expect.objectContaining({ format_id: localFormat }),
      );
      expect(builderRead.result?.structuredContent?.creative_manifest).not.toHaveProperty('format_kind');
    } finally {
      await close();
    }
  }, 30000);

  it('round-trips legacy-only package selectors through the native sales facade', async () => {
    // This books a June 2027 flight, which the agent refuses once that month starts.
    vi.useFakeTimers({ now: new Date('2026-12-14T12:00:00.000Z'), toFake: ['Date'] });
    // The cached catalog proposals carry an expiry from the clock that built them.
    onTestFinished(() => { vi.useRealTimers(); invalidateCache(); });
    const { baseUrl, close } = await bootServer({ storyboardCompat: { version: '3.0' } });
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'legacy-only-native-package.example' },
        operator: 'pinnacle-agency.example',
        sandbox: true,
      };
      const productId = 'legacy_only_native_package';
      const pricingOptionId = 'legacy_only_native_package_cpm';
      const legacyFormat = {
        agent_url: 'https://creative.adcontextprotocol.org/',
        id: 'display_300x250_image',
        width: 300,
        height: 250,
      };

      await callTenantTool(url, 70, 'comply_test_controller', {
        adcp_version: '3.0',
        account,
        brand: account.brand,
        scenario: 'seed_product',
        params: {
          product_id: productId,
          fixture: {
            name: 'Legacy-only native package',
            description: 'No canonical declarations',
            delivery_type: 'guaranteed',
            channels: ['display'],
            format_ids: [legacyFormat],
          },
        },
      });
      await callTenantTool(url, 71, 'comply_test_controller', {
        adcp_version: '3.0',
        account,
        brand: account.brand,
        scenario: 'seed_pricing_option',
        params: {
          product_id: productId,
          pricing_option_id: pricingOptionId,
          fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
        },
      });

      const created = await callTenantTool(url, 72, 'create_media_buy', {
        adcp_version: '3.0',
        idempotency_key: 'legacy-only-native-create-0001',
        account,
        brand: account.brand,
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
        packages: [{
          product_id: productId,
          pricing_option_id: pricingOptionId,
          budget: 10_000,
          format_ids: [legacyFormat],
        }],
      }) as {
        result?: { structuredContent?: { media_buy_id?: string; packages?: Array<Record<string, unknown>>; adcp_error?: unknown } };
      };
      expect(created.result?.structuredContent?.adcp_error, JSON.stringify(created)).toBeUndefined();
      expect(created.result?.structuredContent?.packages?.[0]?.format_ids).toEqual([legacyFormat]);
      expect(created.result?.structuredContent?.packages?.[0]).not.toHaveProperty('format_option_refs');
      const mediaBuyId = created.result?.structuredContent?.media_buy_id;
      expect(mediaBuyId).toBeTruthy();
      const createdBinding = await resolveReportingAccountDurably('static:public', account);
      expect(createdBinding?.accountId).toBeTruthy();
      expect(reportingMediaBuyCandidateHistoryForTesting(
        'static:public',
        createdBinding!.accountId,
        mediaBuyId!,
      )).toHaveLength(1);

      clearReportingAccountBindingCacheForTesting();
      const updated = await callTenantTool(url, 73, 'update_media_buy', {
        adcp_version: '3.0',
        idempotency_key: 'legacy-only-native-update-0001',
        account,
        media_buy_id: mediaBuyId,
        new_packages: [{
          product_id: productId,
          pricing_option_id: pricingOptionId,
          budget: 5_000,
          format_ids: [legacyFormat],
        }],
      }) as {
        result?: {
          structuredContent?: {
            packages?: Array<Record<string, unknown>>;
            affected_packages?: Array<Record<string, unknown>>;
            adcp_error?: unknown;
          };
        };
      };
      expect(updated.result?.structuredContent?.adcp_error, JSON.stringify(updated)).toBeUndefined();
      const added = updated.result?.structuredContent?.packages?.find(pkg => pkg.package_id === 'pkg-1');
      expect(added?.format_ids).toEqual([legacyFormat]);
      expect(added).not.toHaveProperty('format_option_refs');
      const affected = updated.result?.structuredContent?.affected_packages
        ?.find(pkg => pkg.package_id === 'pkg-1');
      expect(affected?.format_ids).toEqual([legacyFormat]);
      expect(affected).not.toHaveProperty('format_option_refs');
      expect(JSON.stringify(updated.result?.structuredContent)).not.toContain('__selected_legacy_format_ids');
      await expect(resolveReportingAccountDurably('static:public', account)).resolves.toMatchObject({
        accountId: createdBinding!.accountId,
        account,
      });
      const updatedHistory = reportingMediaBuyCandidateHistoryForTesting(
        'static:public',
        createdBinding!.accountId,
        mediaBuyId!,
      );
      expect(updatedHistory).toHaveLength(2);
      expect(updatedHistory.at(-1)?.packages).toHaveLength(2);

      const read = await callTenantTool(url, 74, 'get_media_buys', {
        adcp_version: '3.0',
        account,
        media_buy_ids: [mediaBuyId],
      }) as {
        result?: { structuredContent?: { media_buys?: Array<{ packages?: Array<Record<string, unknown>> }> } };
      };
      const packages = read.result?.structuredContent?.media_buys?.[0]?.packages;
      expect(packages).toHaveLength(2);
      expect(packages?.every(pkg => JSON.stringify(pkg.format_ids) === JSON.stringify([legacyFormat]))).toBe(true);
      expect(packages?.every(pkg => !Object.hasOwn(pkg, 'format_option_refs'))).toBe(true);
      expect(JSON.stringify(read.result?.structuredContent)).not.toContain('__selected_legacy_format_ids');

      clearReportingAccountBindingCacheForTesting();
      const canceled = await callTenantTool(url, 75, 'update_media_buy', {
        adcp_version: '3.0',
        idempotency_key: 'legacy-only-native-cancel-0001',
        account,
        media_buy_id: mediaBuyId,
        canceled: true,
        cancellation_reason: 'Legacy reporting capture regression',
      }) as {
        result?: { structuredContent?: { status?: string; media_buy_status?: string; adcp_error?: unknown } };
      };
      expect(canceled.result?.structuredContent?.adcp_error, JSON.stringify(canceled)).toBeUndefined();
      // Pinned to 3.0, whose update_media_buy response carries the media buy
      // status as `status`; `media_buy_status` arrived in 3.1. @adcp/sdk
      // 17.0.0-beta.2 translates to the pinned release.
      expect(canceled.result?.structuredContent?.status).toBe('canceled');
      expect(canceled.result?.structuredContent).not.toHaveProperty('media_buy_status');
      await expect(resolveReportingAccountDurably('static:public', account)).resolves.toMatchObject({
        accountId: createdBinding!.accountId,
        account,
      });
      const canceledHistory = reportingMediaBuyCandidateHistoryForTesting(
        'static:public',
        createdBinding!.accountId,
        mediaBuyId!,
      );
      expect(canceledHistory).toHaveLength(3);
      expect(canceledHistory.at(-1)?.end).not.toBe('2027-07-01T00:00:00Z');
    } finally {
      await close();
    }
  }, 30000);

  it('rejects selected collection selectors without collection_ids before creating a media buy', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'invalid-collection-selector.example' },
        operator: 'pinnacle-agency.example',
        sandbox: true,
      };
      const response = await callTenantTool(url, 75, 'create_media_buy', {
        adcp_version: '3.2-rc.7',
        idempotency_key: 'invalid-collection-selector-create-0001',
        account,
        brand: account.brand,
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
        packages: [{
          product_id: 'retro_news_owner_sold',
          pricing_option_id: 'retro_news_cpm',
          budget: 5_000,
          bid_price: 20,
          targeting_overlay: {
            collection_selection: {
              mode: 'selected',
              collections: [{ publisher_domain: 'channel-owner.example' }],
            },
          },
        }],
      }) as {
        result?: {
          structuredContent?: {
            adcp_error?: { code?: string; field?: string };
            media_buy_id?: string;
          };
        };
      };

      expect(response.result?.structuredContent).toMatchObject({
        adcp_error: {
          code: 'INVALID_REQUEST',
          field: 'packages[0].targeting_overlay.collection_selection.collections[0].collection_ids',
        },
      });
      expect(response.result?.structuredContent?.media_buy_id).toBeUndefined();
      expect(await findSessionsMatching(session => session.mediaBuys.size > 0)).toEqual([]);
    } finally {
      await close();
    }
  }, 30000);

  it('projects the selected legacy tuple rather than its informational echo at the native sales boundary', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'selected-legacy-native-package.example' },
        operator: 'pinnacle-agency.example',
      };
      const productId = 'selected_legacy_native_package';
      const pricingOptionId = 'selected_legacy_native_package_cpm';
      const mediaBuyId = 'mb_selected_legacy_native_package';
      const selectedLegacyFormat = {
        agent_url: 'https://creative.adcontextprotocol.org/',
        id: 'display_300x250_image',
        width: 300,
        height: 250,
      };
      const informationalLegacyFormat = {
        agent_url: 'https://creative.adcontextprotocol.org/',
        id: 'display_728x90_image',
        width: 728,
        height: 90,
      };
      const selectedOptionId = projectV1ProductToV2({
        product_id: productId,
        name: productId,
        description: productId,
        format_ids: [selectedLegacyFormat],
      }).v2.format_options?.[0]?.format_option_id;
      expect(selectedOptionId).toBeTypeOf('string');

      // Persist the compatibility handler's intentionally divergent state
      // directly. The native request projector correctly drops informational
      // format_ids when option refs are also present, so a routed create cannot
      // manufacture this legacy record for the read-boundary regression.
      await runWithSessionContext(async () => {
        const session = await getSession(sessionKeyFromArgs({ account }, 'open'));
        session.mediaBuys.set(mediaBuyId, {
          mediaBuyId,
          accountRef: account,
          brandRef: account.brand,
          status: 'active',
          currency: 'USD',
          packages: [{
            packageId: 'pkg-divergent-legacy-selector',
            productId,
            pricingOptionId,
            budget: 10_000,
            paused: false,
            startTime: '2027-06-01T00:00:00Z',
            endTime: '2027-07-01T00:00:00Z',
            formatIds: [informationalLegacyFormat],
            selectedLegacyFormatIds: [selectedLegacyFormat],
            creativeAssignments: [],
          }],
          startTime: '2027-06-01T00:00:00Z',
          endTime: '2027-07-01T00:00:00Z',
          revision: 1,
          confirmedAt: '2027-05-01T00:00:00Z',
          createdAt: '2027-05-01T00:00:00Z',
          updatedAt: '2027-05-01T00:00:00Z',
          history: [],
        });
        await flushDirtySessions();
      });

      const read = await callTenantTool(url, 77, 'get_media_buys', {
        account,
        media_buy_ids: [mediaBuyId],
      }) as {
        result?: {
          structuredContent?: {
            media_buys?: Array<{ packages?: Array<Record<string, unknown>> }>;
            adcp_error?: unknown;
          };
        };
      };
      expect(read.result?.structuredContent?.adcp_error, JSON.stringify(read)).toBeUndefined();
      const readPackage = read.result?.structuredContent?.media_buys?.[0]?.packages?.[0];
      expect(readPackage?.format_option_refs).toEqual([
        { scope: 'product', format_option_id: selectedOptionId },
      ]);
      expect(readPackage).not.toHaveProperty('format_ids');
      expect(JSON.stringify(read.result?.structuredContent)).not.toContain('__selected_legacy_format_ids');
      expect(JSON.stringify(read.result?.structuredContent)).not.toContain(informationalLegacyFormat.id);
    } finally {
      await close();
    }
  }, 30000);

  it('discovers and dispatches seed_measurement_catalog on /sales/mcp', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: 'Bearer test-token',
      };
      await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2025-03-26', clientInfo: { name: 'x', version: '1' }, capabilities: {} },
        }),
      });
      const list = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'comply_test_controller',
            arguments: {
              account: {
                brand: { domain: 'tenant-seed.example' },
                operator: 'pinnacle-agency.example',
                sandbox: true,
              },
              adcp_version: '3.1',
              adcp_major_version: 3,
              scenario: 'list_scenarios',
            },
          },
        }),
      });
      const listed = await list.json() as {
        result?: {
          structuredContent?: { status?: string; adcp_version?: string; scenarios?: string[] };
        };
      };
      expect(listed.result?.structuredContent?.status).toBe('completed');
      expect(listed.result?.structuredContent?.adcp_version).toBe('3.1');
      expect(listed.result?.structuredContent?.scenarios).toEqual(expect.arrayContaining(SALES_CURRENT_SCENARIOS));

      const r = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'comply_test_controller',
            arguments: {
              account: {
                brand: { domain: 'tenant-seed.example' },
                operator: 'pinnacle-agency.example',
                sandbox: true,
              },
              adcp_version: '3.1',
              adcp_major_version: 3,
              brand: { domain: 'tenant-seed.example' },
              scenario: 'seed_measurement_catalog',
              params: {
                vendor: { domain: 'attentionvendor.example' },
                metrics: [{ metric_id: 'attention_baseline' }],
              },
              context: { correlation_id: 'tenant-seed-measurement-catalog' },
            },
          },
        }),
      });
      const body = await r.json() as {
        result?: {
          structuredContent?: { status?: string; adcp_version?: string; success?: boolean; context?: { correlation_id?: string } };
        };
      };
      expect(body.result?.structuredContent?.status).toBe('completed');
      expect(body.result?.structuredContent?.adcp_version).toBe('3.1');
      expect(body.result?.structuredContent?.success).toBe(true);
      expect(body.result?.structuredContent?.context?.correlation_id).toBe('tenant-seed-measurement-catalog');

      const unsupported = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'comply_test_controller',
            arguments: {
              account: {
                brand: { domain: 'tenant-seed.example' },
                operator: 'pinnacle-agency.example',
                sandbox: true,
              },
              adcp_version: '4.0',
              scenario: 'list_scenarios',
              context: { correlation_id: 'tenant-local-version-unsupported' },
            },
          },
        }),
      });
      const unsupportedBody = await unsupported.json() as {
        result?: {
          isError?: boolean;
          structuredContent?: {
            adcp_error?: {
              code?: string;
              field?: string;
              details?: { adcp_version?: string; supported_versions?: string[] };
            };
            context?: { correlation_id?: string };
          };
        };
      };
      expect(unsupportedBody.result?.isError).toBe(true);
      expect(unsupportedBody.result?.structuredContent?.adcp_error).toMatchObject({
        code: 'VERSION_UNSUPPORTED',
        field: 'adcp_version',
        details: {
          adcp_version: '4.0',
          supported_versions: ['3.0', '3.1-beta.5', '3.1-beta.7', '3.1-rc.4', '3.1-rc.6', '3.1-rc.7', '3.1-rc.8', '3.1-rc.9', '3.1-rc.10', '3.1-rc.14', '3.1-rc.15', '3.1', '3.2-beta.6', '3.2-rc.0', '3.2-rc.7', '3.2', '3.3-rc.3', '3.3'],
        },
      });
      expect(unsupportedBody.result?.structuredContent?.context?.correlation_id).toBe('tenant-local-version-unsupported');
    } finally {
      await close();
    }
  }, 15000);

  it('advertises features.bidding_policy only on current 3.2 tenant capabilities', async () => {
    type CapabilitiesResponse = {
      result?: { structuredContent?: { media_buy?: { features?: Record<string, unknown> } } };
    };
    const featuresOf = (response: Record<string, unknown>) => (
      (response as CapabilitiesResponse).result?.structuredContent?.media_buy?.features
    );
    const expected = {
      media_buy: { fixed: { modes: ['cost_per'], cost_per_strengths: ['cap', 'target'] } },
      package: { fixed: { modes: ['bid_amount', 'max_bid'] } },
    };
    const current = await bootServer();
    try {
      const url = `${current.baseUrl}/sales/mcp`;
      await initializeTenant(url);
      expect(featuresOf(await callTenantTool(url, 2, 'get_adcp_capabilities', {
        adcp_version: '3.2-rc.7',
        adcp_major_version: 3,
      }))?.bidding_policy).toEqual(expected);
      // 3.1 and 3.0 media-buy features only allow booleans.
      expect(featuresOf(await callTenantTool(url, 3, 'get_adcp_capabilities', {
        adcp_version: '3.1',
        adcp_major_version: 3,
      }))?.bidding_policy).toBeUndefined();
      expect(featuresOf(await callTenantTool(url, 4, 'get_adcp_capabilities', {
        adcp_version: '3.0',
        adcp_major_version: 3,
      }))?.bidding_policy).toBeUndefined();
    } finally {
      await current.close();
    }
    // Frozen 3.0 storyboard compat may resolve a newer served version on some
    // routes; no tenant may leak the object-valued feature into it.
    const compat = await bootServer({ storyboardCompat: { version: '3.0' } });
    try {
      for (const [index, tenant] of ['sales', 'si', 'creative-builder', 'signals', 'governance', 'creative', 'brand'].entries()) {
        const url = `${compat.baseUrl}/${tenant}/mcp`;
        await initializeTenant(url);
        for (const [offset, args] of [{}, { adcp_version: '3.2-rc.7', adcp_major_version: 3 }].entries()) {
          const features = featuresOf(await callTenantTool(url, 10 + index * 2 + offset, 'get_adcp_capabilities', args));
          expect(features?.bidding_policy, `${tenant} ${JSON.stringify(args)}`).toBeUndefined();
        }
      }
    } finally {
      await compat.close();
    }
  }, 30000);

  it('does not advertise 3.1 measurement-catalog seeding in 3.0 storyboard compat mode', async () => {
    const { baseUrl, close } = await bootServer({ storyboardCompat: { version: '3.0' } });
    try {
      const url = `${baseUrl}/sales/mcp`;
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: 'Bearer test-token',
      };
      await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2025-03-26', clientInfo: { name: 'x', version: '1' }, capabilities: {} },
        }),
      });
      const capabilities = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'get_adcp_capabilities', arguments: {} },
        }),
      });
      const capabilitiesBody = await capabilities.json() as {
        result?: { structuredContent?: {
          compliance_testing?: { scenarios?: string[] };
          specialisms?: string[];
        } };
      };
      const scenarios = capabilitiesBody.result?.structuredContent?.compliance_testing?.scenarios ?? [];
      expect(scenarios).toEqual(expect.arrayContaining(SALES_THREE_ZERO_COMPAT_SCENARIOS));
      expect(scenarios).not.toContain('seed_product');
      expect(scenarios).not.toContain('seed_measurement_catalog');
      expect(capabilitiesBody.result?.structuredContent?.specialisms).not.toContain('sales-dooh');
      expect(capabilitiesBody.result?.structuredContent?.specialisms).not.toContain('sales-fixed-rate');
      expect(scenarios).not.toContain('force_media_buy_confirmation');
      expect(capabilitiesBody.result?.structuredContent?.specialisms).not.toContain('sales-broadcast-tv');
      expect(scenarios).not.toContain('query_provenance_audit_observations');

      const list = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'comply_test_controller',
            arguments: { account: { sandbox: true }, scenario: 'list_scenarios' },
          },
        }),
      });
      const listed = await list.json() as {
        result?: { structuredContent?: { scenarios?: string[] } };
      };
      expect(listed.result?.structuredContent?.scenarios).toEqual(SALES_THREE_ZERO_COMPLY_SCENARIOS);
      expect(listed.result?.structuredContent?.scenarios).not.toContain('seed_measurement_catalog');

      const directSeed = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'comply_test_controller',
            arguments: {
              account: { sandbox: true, brand: { domain: 'tenant-seed.example' } },
              brand: { domain: 'tenant-seed.example' },
              scenario: 'seed_measurement_catalog',
              params: {
                vendor: { domain: 'attentionvendor.example' },
                metrics: [{ metric_id: 'attention_baseline' }],
              },
            },
          },
        }),
      });
      const directSeedBody = await directSeed.json() as {
        result?: { structuredContent?: { success?: boolean } };
        error?: unknown;
      };
      expect(directSeedBody.result?.structuredContent?.success).not.toBe(true);
    } finally {
      await close();
    }
  }, 15000);

  // The 3.0 capabilities schema closes compliance_testing.scenarios to six
  // values. An explicit 3.0 caller on a normal route (not the frozen 3.0
  // storyboard facade) must not see scenarios added in later releases.
  it('lists only 3.0 compliance scenarios to explicit 3.0 callers on every tenant route', async () => {
    const { baseUrl, close } = await bootServer();
    const validateThreeZero = getCanonicalToolValidator('get_adcp_capabilities', 'sync', { adcpVersion: '3.0' });
    expect(validateThreeZero).toBeDefined();
    try {
      for (const tenant of ['sales', 'signals', 'governance', 'creative', 'creative-builder', 'brand', 'si']) {
        const url = `${baseUrl}/${tenant}/mcp`;
        await initializeTenant(url);
        const body = await callTenantTool(url, 2, 'get_adcp_capabilities', { adcp_version: '3.0' }) as {
          result?: { structuredContent?: { adcp_version?: string; compliance_testing?: unknown } };
        };
        const structured = body.result?.structuredContent;
        expect(structured?.adcp_version, tenant).toBe('3.0');
        const valid = validateThreeZero!(structured);
        expect(valid, `${tenant}: ${JSON.stringify(validateThreeZero!.errors)}`).toBe(true);
      }

      const salesUrl = `${baseUrl}/sales/mcp`;
      const threeZero = await callTenantTool(salesUrl, 3, 'get_adcp_capabilities', { adcp_version: '3.0' }) as {
        result?: { structuredContent?: { compliance_testing?: { scenarios?: string[] } } };
      };
      expect(threeZero.result?.structuredContent?.compliance_testing?.scenarios)
        .toEqual(SALES_THREE_ZERO_COMPAT_SCENARIOS);

      // 3.2 accepts any scenario name, so it keeps every scenario the
      // seller implements.
      const current = await callTenantTool(salesUrl, 4, 'get_adcp_capabilities', { adcp_version: '3.2' }) as {
        result?: { structuredContent?: { compliance_testing?: { scenarios?: string[] } } };
      };
      expect(current.result?.structuredContent?.compliance_testing?.scenarios).toEqual(expect.arrayContaining([
        ...SALES_CURRENT_SCENARIOS,
        'force_get_products_arm',
        'force_upstream_unavailable',
        'evaluate_distributed_brand_resolution',
        'reporting_core_lifecycle_probe',
        'expire_account_change_cursor',
      ]));
    } finally {
      await close();
    }
  }, 30000);

  // #9307: /sales hosts a creative library — it exposes sync_creatives and
  // list_creatives and retains creatives by creative_id — so it must declare
  // creative.has_creative_library on every served release whose capabilities
  // schema carries the field. The flag used to ride on the account change
  // feed gate, which is off below 3.2 and in production, so buyers pinned to
  // 3.0 or 3.1 read the schema default (false) and had to treat the seller as
  // library-less.
  it('declares creative.has_creative_library on /sales for every served release that defines it', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      let id = 500;
      for (const adcpVersion of TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS) {
        const body = await callTenantTool(url, id++, 'get_adcp_capabilities', {
          adcp_version: adcpVersion,
        }) as {
          result?: {
            structuredContent?: {
              adcp_version?: string;
              creative?: Record<string, unknown>;
              account?: { change_feed?: unknown };
            };
          };
        };
        const structured = body.result?.structuredContent;
        expect(structured?.adcp_version, adcpVersion).toBe(adcpVersion);

        // Same source of truth the response filter uses: a release whose
        // capabilities schema marks the field as added later must not carry
        // it, whatever the tenant projection declared.
        const schemaLacksField = fieldsAddedAfterRelease(
          { creative: { has_creative_library: true } },
          'protocol/get-adcp-capabilities-response.json',
          adcpVersion,
        ).length > 0;
        if (schemaLacksField) {
          expect(structured?.creative, adcpVersion).not.toHaveProperty('has_creative_library');
        } else {
          expect(structured?.creative?.has_creative_library, adcpVersion).toBe(true);
        }

      }

      // Declaring the field keeps the response valid against the releases the
      // SDK bundles exactly. Prerelease pins are left to
      // served-release-shape.test.ts, which holds each one to its own bundle;
      // the SDK resolves a pin like 3.2-beta.6 to the coarser 3.2 bundle.
      for (const adcpVersion of ['3.0', '3.1', TRAINING_AGENT_CURRENT_ADCP_VERSION]) {
        const validate = getCanonicalToolValidator('get_adcp_capabilities', 'sync', { adcpVersion });
        expect(validate, adcpVersion).toBeDefined();
        const body = await callTenantTool(url, id++, 'get_adcp_capabilities', {
          adcp_version: adcpVersion,
        }) as { result?: { structuredContent?: { creative?: Record<string, unknown> } } };
        const structured = body.result?.structuredContent;
        expect(structured?.creative?.has_creative_library, adcpVersion).toBe(true);
        expect(validate!(structured), `${adcpVersion}: ${JSON.stringify(validate!.errors)}`).toBe(true);
      }

      // The declaration no longer rides on the account change feed: below 3.2
      // the feed is withheld and the library is still declared. supports_provenance
      // is a 3.3 field on the same creative block, so its absence here shows the
      // block does go through the release-shape filter that would withhold
      // has_creative_library from a release whose schema lacked it.
      for (const adcpVersion of ['3.0', '3.1', '3.1-rc.15']) {
        const body = await callTenantTool(url, id++, 'get_adcp_capabilities', {
          adcp_version: adcpVersion,
        }) as {
          result?: {
            structuredContent?: {
              creative?: Record<string, unknown>;
              account?: { change_feed?: unknown };
              experimental_features?: string[];
            };
          };
        };
        const structured = body.result?.structuredContent;
        expect(structured?.creative?.has_creative_library, adcpVersion).toBe(true);
        expect(structured?.account?.change_feed, adcpVersion).toBeUndefined();
        expect(structured?.experimental_features ?? [], adcpVersion).not.toContain('account.change_feed');
        expect(structured?.creative, adcpVersion).not.toHaveProperty('supports_provenance');
      }

      // Where the feed is advertised, both still hold.
      const withFeed = await callTenantTool(url, id++, 'get_adcp_capabilities', {
        adcp_version: TRAINING_AGENT_CURRENT_ADCP_VERSION,
      }) as {
        result?: {
          structuredContent?: {
            creative?: Record<string, unknown>;
            account?: { change_feed?: { supported?: boolean } };
          };
        };
      };
      expect(withFeed.result?.structuredContent?.creative?.has_creative_library).toBe(true);
      expect(withFeed.result?.structuredContent?.account?.change_feed?.supported).toBe(true);
    } finally {
      await close();
    }
  }, 60000);

  it('advertises a schema-valid legacy compliance scenario on the 3.0 signals tenant', async () => {
    const { baseUrl, close } = await bootServer({ storyboardCompat: { version: '3.0' } });
    try {
      const url = `${baseUrl}/signals/mcp`;
      await initializeTenant(url);
      const capabilitiesBody = await callTenantTool(url, 2, 'get_adcp_capabilities', {}) as {
        result?: { structuredContent?: { compliance_testing?: { scenarios?: string[] } } };
      };
      expect(capabilitiesBody.result?.structuredContent?.compliance_testing?.scenarios).toEqual([
        'force_session_status',
      ]);

      const listedBody = await callTenantTool(url, 3, 'comply_test_controller', {
        account: { sandbox: true },
        scenario: 'list_scenarios',
      }) as { result?: { structuredContent?: { scenarios?: string[] } } };
      expect(listedBody.result?.structuredContent?.scenarios).toEqual(['force_session_status']);
    } finally {
      await close();
    }
  }, 15000);

  it('does not expose account fixture seeding on 3.0 tenant surfaces', async () => {
    const { baseUrl, close } = await bootServer({ storyboardCompat: { version: '3.0' } });
    try {
      for (const tenant of ['signals', 'governance', 'creative', 'creative-builder']) {
        const url = `${baseUrl}/${tenant}/mcp`;
        await initializeTenant(url);
        const listedBody = await callTenantTool(url, 2, 'comply_test_controller', {
          account: { sandbox: true },
          scenario: 'list_scenarios',
        }) as { result?: { structuredContent?: { scenarios?: string[] } } };
        expect(listedBody.result?.structuredContent?.scenarios, tenant).not.toContain('seed_account');
      }
    } finally {
      await close();
    }
  }, 30000);

  it('advertises and dispatches account fixture seeding on every current tenant that runs account-scoped storyboards', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const tenants = ['signals', 'governance', 'creative', 'creative-builder'] as const;
      let requestId = 1;
      for (const tenant of tenants) {
        const url = `${baseUrl}/${tenant}/mcp`;
        await initializeTenant(url);
        const account = {
          brand: { domain: `${tenant}.fixture.example` },
          operator: 'pinnacle-agency.example',
          operator_unit: { id: `fixture-${tenant}` },
          sandbox: true,
        };
        const listed = await callTenantTool(url, requestId++, 'comply_test_controller', {
          account,
          scenario: 'list_scenarios',
        }) as { result?: { structuredContent?: { scenarios?: string[] } } };
        expect(listed.result?.structuredContent?.scenarios, tenant).toContain('seed_account');

        const seeded = await callTenantTool(url, requestId++, 'comply_test_controller', {
          account,
          scenario: 'seed_account',
          params: {
            account_id: `acct_${tenant.replace('-', '_')}_fixture`,
            fixture: account,
          },
        }) as { result?: { structuredContent?: { success?: boolean } } };
        expect(seeded.result?.structuredContent?.success, tenant).toBe(true);
      }
    } finally {
      await close();
    }
  }, 30000);

  it('does not tunnel invalid or pre-3.2 operator units through the controller compatibility bridge', async () => {
    for (const storyboardCompat of [undefined, { version: '3.0' as const }]) {
      const { baseUrl, close } = await bootServer({ storyboardCompat });
      try {
        const url = `${baseUrl}/signals/mcp`;
        await initializeTenant(url);
        const invalidUnit = await callTenantTool(url, 2, 'comply_test_controller', {
          account: {
            brand: { domain: 'invalid-unit.example' },
            operator: 'pinnacle-agency.example',
            operator_unit: { id: 'invalid unit' },
            sandbox: true,
          },
          scenario: 'list_scenarios',
        }) as { result?: { structuredContent?: { scenarios?: string[] } } };
        expect(invalidUnit.result?.structuredContent?.scenarios).toBeUndefined();

        for (const adcpVersion of ['3.0', '3.1', '3.1-rc.15']) {
          const legacyVersion = await callTenantTool(url, 3, 'comply_test_controller', {
            adcp_version: adcpVersion,
            account: {
              brand: { domain: 'legacy-unit.example' },
              operator: 'pinnacle-agency.example',
              operator_unit: { id: 'not-in-3-1' },
              sandbox: true,
            },
            scenario: 'list_scenarios',
          }) as { result?: { structuredContent?: { scenarios?: string[] } } };
          expect(legacyVersion.result?.structuredContent?.scenarios, adcpVersion).toBeUndefined();
        }
      } finally {
        await close();
      }
    }
  }, 30000);

  it('preserves brand operator-unit scope from rights-grant seeding through update_rights', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/brand/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'brand-rights-unit.example' },
        operator: 'pinnacle-agency.example',
        operator_unit: { id: 'brand-rights-seat' },
        sandbox: true,
      };
      const seeded = await callTenantTool(url, 2, 'comply_test_controller', {
        account,
        scenario: 'seed_rights_grant',
        params: {
          rights_id: 'janssen_likeness_voice',
          fixture: {
            brand_id: 'daan_janssen',
            buyer_domain: 'pinnacle-agency.example',
            pricing_option_id: 'monthly_exclusive',
            start_date: '2099-04-01',
            end_date: '2099-06-30',
          },
        },
      }) as { result?: { structuredContent?: { success?: boolean } } };
      expect(seeded.result?.structuredContent?.success).toBe(true);
      const unitSession = await getSession(sessionKeyFromArgs({ account }, 'open'));
      expect(unitSession.rightsGrants.has('janssen_likeness_voice')).toBe(true);

      const updated = await callTenantTool(url, 3, 'update_rights', {
        account,
        rights_id: 'janssen_likeness_voice',
        paused: true,
        idempotency_key: 'brand-rights-unit-update',
      }) as { result?: { structuredContent?: {
        paused?: boolean;
        errors?: Array<{ code?: string }>;
        adcp_error?: { code?: string };
      } } };
      expect(updated.result?.structuredContent?.adcp_error).toBeUndefined();
      expect(updated.result?.structuredContent?.errors).toBeUndefined();
      expect(updated.result?.structuredContent?.paused).toBe(true);
    } finally {
      await close();
    }
  }, 30000);

  it('carries task outcomes outside the envelope status from 3.1 and in it at 3.0', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      vi.stubEnv('BASE_URL', 'https://site.example');
      vi.stubEnv('TRAINING_AGENT_URL', 'https://sandbox.example/agents/');
      const discovery = await fetch(`${baseUrl}/.well-known/adagents.json`, {
        headers: { 'x-forwarded-host': 'untrusted.example' },
      });
      const { authorized_agents } = await discovery.json() as { authorized_agents: Array<{ url: string }> };
      const sellers = new Set(authorized_agents.map(agent => agent.url));
      expect(sellers).toEqual(new Set(['https://sandbox.example/agents/sales/mcp', 'https://sandbox.example/agents/signals/mcp']));
      const governanceUrl = `${baseUrl}/governance/mcp`;
      const brandUrl = `${baseUrl}/brand/mcp`;
      await initializeTenant(governanceUrl);
      await initializeTenant(brandUrl);
      const structured = (response: Record<string, unknown>) => (
        response as { result?: { structuredContent?: Record<string, unknown> } }
      ).result?.structuredContent;
      const brand = { domain: 'tenant-envelope-status.example' };
      const planId = 'plan-tenant-envelope-status';
      const caller = `https://training-agent.adcontextprotocol.org/authenticated/${createHash('sha256')
        .update('test-token')
        .digest('hex')
        .slice(0, 32)}`;
      const synced = structured(await callTenantTool(governanceUrl, 2, 'sync_plans', {
        idempotency_key: 'tenant-envelope-status-plan-sync',
        brand,
        plans: [{
          plan_id: planId,
          brand,
          objectives: 'Grade the envelope status of governance responses.',
          budget: { total: 100_000, currency: 'USD', reallocation_threshold: 100_000 },
          flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
        }],
      }));
      expect(synced?.adcp_error, JSON.stringify(synced)).toBeUndefined();

      const check = async (id: number, version?: string) => structured(await callTenantTool(governanceUrl, id, 'check_governance', {
        idempotency_key: `tenant-envelope-status-check-${id}`,
        ...(version && { adcp_version: version }),
        brand,
        plan_id: planId,
        caller,
        ...(!version && { target_agent: `${getCanonicalBase()}/sales` }),
        tool: 'create_media_buy',
        payload: { total_budget: { amount: 1_000, currency: 'USD' } },
        proposed_commitment: { amount: 1_000, currency: 'USD' },
      }));

      const current = await check(3);
      expect(current, JSON.stringify(current)).toMatchObject({ status: 'completed', verdict: 'approved' });
      const currentValidation = validateSourceSchema('governance/check-governance-response.json', current);
      expect(currentValidation.valid, JSON.stringify(currentValidation.errors)).toBe(true);

      const reported = structured(await callTenantTool(governanceUrl, 4, 'report_plan_outcome', {
        idempotency_key: 'tenant-envelope-status-outcome',
        brand,
        plan_id: planId,
        check_id: current!.check_id,
        governance_context: current!.governance_context,
        outcome: 'completed',
        seller_response: { seller_reference: 'mb_envelope_status', committed_budget: 1_000 },
      }));
      expect(reported, JSON.stringify(reported)).toMatchObject({ status: 'completed', outcome_state: 'accepted' });
      const reportedValidation = validateSourceSchema('governance/report-plan-outcome-response.json', reported);
      expect(reportedValidation.valid, JSON.stringify(reportedValidation.errors)).toBe(true);

      const threeZero = await check(5, '3.0');
      expect(threeZero, JSON.stringify(threeZero)).toMatchObject({ status: 'approved' });
      const threeOne = await check(10, '3.1');
      expect(threeOne).toMatchObject({ verdict: 'approved', governance_context: expect.any(String) });
      for (const approval of [threeZero, threeOne]) {
        const { aud } = decodeJwt(approval!.governance_context as string);
        expect(aud).toBe('https://sandbox.example/agents/sales/mcp');
        expect(sellers.has(aud as string)).toBe(true);
      }

      // report_plan_outcome at a 3.0 pin carries the outcome state in status,
      // on the first call and on its idempotent replay.
      const reportThreeZero = async (id: number) => structured(await callTenantTool(governanceUrl, id, 'report_plan_outcome', {
        idempotency_key: 'tenant-envelope-status-outcome-3-0',
        adcp_version: '3.0',
        brand,
        plan_id: planId,
        check_id: threeZero!.check_id,
        governance_context: threeZero!.governance_context,
        outcome: 'completed',
        seller_response: { seller_reference: 'mb_envelope_status_3_0', committed_budget: 1_000 },
      }));
      const reportedThreeZero = await reportThreeZero(8);
      expect(reportedThreeZero, JSON.stringify(reportedThreeZero)).toMatchObject({ status: 'accepted' });
      const replayedThreeZero = await reportThreeZero(9);
      expect(replayedThreeZero, JSON.stringify(replayedThreeZero)).toMatchObject({
        status: 'accepted',
        outcome_id: reportedThreeZero!.outcome_id,
        replayed: true,
      });

      const approval = async (id: number, version?: string) => structured(await callTenantTool(brandUrl, id, 'creative_approval', {
        ...(version && { adcp_version: version }),
        rights_id: 'janssen_likeness_voice',
        creative_id: 'cr_envelope_status',
        creative_url: 'https://cdn.tenant-envelope-status.example/creative.png',
      }));
      const approved = await approval(6);
      expect(approved, JSON.stringify(approved)).toMatchObject({ status: 'completed', approval_status: 'approved' });
      const approvedValidation = validateSourceSchema('brand/creative-approval-response.json', approved);
      expect(approvedValidation.valid, JSON.stringify(approvedValidation.errors)).toBe(true);
      const threeZeroApproval = await approval(7, '3.0');
      expect(threeZeroApproval, JSON.stringify(threeZeroApproval)).toMatchObject({ status: 'approved' });

      const acquire = async (id: number, version?: string) => structured(await callTenantTool(brandUrl, id, 'acquire_rights', {
        idempotency_key: `tenant-envelope-status-rights-${id}`,
        ...(version && { adcp_version: version }),
        account: { brand: { domain: 'tenant-envelope-rights.example' }, operator: 'tenant-envelope-rights.example' },
        rights_id: 'janssen_likeness_voice',
        pricing_option_id: 'monthly_exclusive',
        buyer: { domain: 'tenant-envelope-rights.example' },
        campaign: { description: 'Envelope status campaign', uses: ['likeness'] },
      }));
      const acquired = await acquire(10);
      expect(acquired, JSON.stringify(acquired)).toMatchObject({ status: 'completed', rights_status: 'acquired' });
      const acquiredThreeZero = await acquire(11, '3.0');
      expect(acquiredThreeZero, JSON.stringify(acquiredThreeZero)).toMatchObject({ status: 'acquired' });
    } finally {
      vi.unstubAllEnvs();
      await close();
    }
  }, 30000);

  it('projects post-3.0 creative format parameters out of 3.0 tenant responses', async () => {
    const { baseUrl, close } = await bootServer({ storyboardCompat: { version: '3.0' } });
    try {
      const url = `${baseUrl}/creative/mcp`;
      await initializeTenant(url);
      const body = await callTenantTool(url, 2, 'list_creative_formats', {
        format_ids: [{ agent_url: baseUrl, id: 'display_image' }],
      }) as {
        result?: { structuredContent?: { formats?: Array<{ accepts_parameters?: string[] }> } };
      };
      expect(body.result?.structuredContent?.formats?.[0]?.accepts_parameters).toEqual(['dimensions']);
    } finally {
      await close();
    }
  }, 15000);

  it('hides the exact list_accounts account filter from 3.0 storyboard compat tool schemas', async () => {
    const { baseUrl, close } = await bootServer({ storyboardCompat: { version: '3.0' } });
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const toolsBody = await callTenantTool(url, 2, 'list_accounts', {}) as {
        result?: { structuredContent?: { accounts?: unknown[] } };
      };
      expect(toolsBody.result?.structuredContent?.accounts).toHaveLength(3);

      const list = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: 'Bearer test-token',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
      });
      const body = await list.json() as {
        result?: {
          tools?: Array<{
            name: string;
            inputSchema?: { properties?: Record<string, unknown> };
          }>;
        };
      };
      const listAccounts = body.result?.tools?.find(tool => tool.name === 'list_accounts');
      expect(listAccounts?.inputSchema?.properties ?? {}).not.toHaveProperty('account');
    } finally {
      await close();
    }
  }, 15000);

  it('does not advertise validate_input in 3.0 storyboard compat mode', async () => {
    const { baseUrl, close } = await bootServer({ storyboardCompat: { version: '3.0' } });
    try {
      for (const tenant of ['sales', 'creative', 'creative-builder']) {
        const url = `${baseUrl}/${tenant}/mcp`;
        await initializeTenant(url);
        const list = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            authorization: 'Bearer test-token',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        });
        const body = await list.json() as {
          result?: { tools?: Array<{ name: string }> };
        };
        const toolNames = (body.result?.tools ?? []).map(tool => tool.name);
        expect(toolNames).not.toContain('validate_input');
      }
    } finally {
      await close();
    }
  }, 15000);

  it('does not expose the post-3.0 brand compliance controller in 3.0 storyboard compat mode', async () => {
    const { baseUrl, close } = await bootServer({ storyboardCompat: { version: '3.0' } });
    try {
      const url = `${baseUrl}/brand/mcp`;
      await initializeTenant(url);
      const list = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: 'Bearer test-token',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      const body = await list.json() as {
        result?: { tools?: Array<{ name: string }> };
      };
      const toolNames = (body.result?.tools ?? []).map(tool => tool.name);
      expect(toolNames).not.toContain('comply_test_controller');
    } finally {
      await close();
    }
  }, 15000);

  it('does not advertise creative billing discriminator in 3.0 storyboard compat mode', async () => {
    const { baseUrl, close } = await bootServer({ storyboardCompat: { version: '3.0' } });
    try {
      const url = `${baseUrl}/creative/mcp`;
      await initializeTenant(url);
      const capabilitiesBody = await callTenantTool(url, 2, 'get_adcp_capabilities', {}) as {
        result?: { structuredContent?: { creative?: Record<string, unknown> } };
      };
      const creative = capabilitiesBody.result?.structuredContent?.creative ?? {};
      expect(creative).not.toHaveProperty('bills_through_adcp');
      // The transformer capability flags ride the same 3.0 gate and must also be absent.
      expect(creative).not.toHaveProperty('supports_transformers');
      expect(creative).not.toHaveProperty('supports_refinement');
      expect(creative).not.toHaveProperty('refinable_retention_seconds');
      expect(creative).not.toHaveProperty('multiplicity');

      const builderUrl = `${baseUrl}/creative-builder/mcp`;
      await initializeTenant(builderUrl);
      const builderCapabilities = await callTenantTool(builderUrl, 3, 'get_adcp_capabilities', {}) as {
        result?: { structuredContent?: { specialisms?: string[] } };
      };
      expect(builderCapabilities.result?.structuredContent?.specialisms).not.toContain('creative-transformers');
    } finally {
      await close();
    }
  }, 30000);

  it('advertises creative billing + transformer discriminators on the current creative tenant', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/creative/mcp`;
      await initializeTenant(url);
      const capabilitiesBody = await callTenantTool(url, 2, 'get_adcp_capabilities', {}) as {
        result?: { structuredContent?: { creative?: Record<string, unknown> } };
      };
      const creative = capabilitiesBody.result?.structuredContent?.creative ?? {};
      expect(creative.bills_through_adcp).toBe(false);
      expect(creative.supports_transformers).toBe(true);
      expect(creative.supports_refinement).toBe(true);
      expect((creative.multiplicity as { supports_variants?: boolean } | undefined)?.supports_variants).toBe(true);
    } finally {
      await close();
    }
  }, 15000);

  it('enforces idempotency on tenant report_usage custom tools', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const payload = {
        account: { brand: { domain: 'tenant-usage.example' }, operator: 'tenant-usage.example' },
        idempotency_key: 'tenant-report-usage-0001',
        reporting_period: { start: '2026-03-01T00:00:00Z', end: '2026-03-31T23:59:59Z' },
        usage: [{
          account: { brand: { domain: 'tenant-usage.example' }, operator: 'tenant-usage.example' },
          vendor_cost: 25,
          currency: 'USD',
        }],
      };

      const first = await callTenantTool(url, 2, 'report_usage', payload) as {
        result?: { structuredContent?: { accepted?: number; replayed?: boolean } };
      };
      const second = await callTenantTool(url, 3, 'report_usage', payload) as {
        result?: { structuredContent?: { accepted?: number; replayed?: boolean } };
      };

      expect(first.result?.structuredContent?.accepted).toBe(1);
      expect(first.result?.structuredContent?.replayed).toBeUndefined();
      expect(second.result?.structuredContent?.accepted).toBe(1);
      expect(second.result?.structuredContent?.replayed).toBe(true);
    } finally {
      await close();
    }
  }, 15000);

  it('SI Chat Protocol: full lifecycle — get-offering → initiate (token) → send → terminate (idempotent)', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/si/mcp`;
      await initializeTenant(url);

      // Step 1: get offering and capture the offering_token
      const getOfferingResp = await callTenantTool(url, 2, 'si_get_offering', {
        offering_id: 'offer_sandbox_001',
      }) as {
        result?: {
          structuredContent?: {
            available?: boolean;
            offering_token?: string;
            offering?: { offering_id?: string; brand?: { name?: string } };
          };
        };
      };
      const offeringToken = getOfferingResp.result?.structuredContent?.offering_token;
      expect(getOfferingResp.result?.structuredContent?.available).toBe(true);
      expect(offeringToken).toBe('tok_offer_sandbox_001_sandbox');
      expect(getOfferingResp.result?.structuredContent?.offering?.brand?.name).toBe('BrandCo');

      // Step 2: initiate session using offering_token — token must be authoritative
      const initiateResp = await callTenantTool(url, 3, 'si_initiate_session', {
        idempotency_key: 'tenant-si-initiate-0001',
        offering_token: offeringToken,
        intent: 'Browse products and learn about the catalog.',
        identity: { consent_granted: true },
      }) as {
        result?: {
          structuredContent?: {
            session_id?: string;
            session_status?: string;
            response?: { message?: string; ui_elements?: unknown[] };
            negotiated_capabilities?: { rich_cards?: boolean };
          };
        };
      };
      const sessionId = initiateResp.result?.structuredContent?.session_id;
      expect(sessionId).toBeDefined();
      expect(initiateResp.result?.structuredContent?.session_status).toBe('active');
      expect(typeof initiateResp.result?.structuredContent?.response?.message).toBe('string');
      expect(initiateResp.result?.structuredContent?.negotiated_capabilities?.rich_cards).toBe(true);

      // Step 3: send a message and verify canonical shape (session_id + session_status required)
      const sendResp = await callTenantTool(url, 4, 'si_send_message', {
        idempotency_key: 'tenant-si-send-0000001',
        session_id: sessionId,
        message: 'Show me your most popular products.',
      }) as {
        result?: {
          structuredContent?: {
            session_id?: string;
            session_status?: string;
            response?: { message?: string; ui_elements?: unknown[] };
          };
        };
      };
      expect(sendResp.result?.structuredContent?.session_id).toBe(sessionId);
      expect(sendResp.result?.structuredContent?.session_status).toBe('active');
      expect(Array.isArray(sendResp.result?.structuredContent?.response?.ui_elements)).toBe(true);

      // Step 4: terminate the session
      const terminateResp1 = await callTenantTool(url, 5, 'si_terminate_session', {
        session_id: sessionId,
        reason: 'user_exit',
      }) as {
        result?: {
          structuredContent?: {
            session_id?: string;
            terminated?: boolean;
            session_status?: string;
            reason?: string;
          };
        };
      };
      expect(terminateResp1.result?.structuredContent?.session_id).toBe(sessionId);
      expect(terminateResp1.result?.structuredContent?.terminated).toBe(true);
      expect(terminateResp1.result?.structuredContent?.session_status).toBe('terminated');
      expect(terminateResp1.result?.structuredContent?.reason).toBe('user_exit');

      // Step 5: idempotency — second terminate must return identical result (no new checkout token)
      const terminateResp2 = await callTenantTool(url, 6, 'si_terminate_session', {
        session_id: sessionId,
        reason: 'user_exit',
      }) as {
        result?: {
          structuredContent?: {
            session_id?: string;
            terminated?: boolean;
            session_status?: string;
            reason?: string;
          };
        };
      };
      expect(terminateResp2.result?.structuredContent).toEqual(terminateResp1.result?.structuredContent);

      // Step 6: send after termination must return SESSION_TERMINATED with session_id + session_status
      const sendAfterTerminate = await callTenantTool(url, 7, 'si_send_message', {
        idempotency_key: 'tenant-si-send-0000002',
        session_id: sessionId,
        message: 'Still there?',
      }) as {
        result?: {
          structuredContent?: { adcp_error?: { code?: string } };
        };
      };
      expect(sendAfterTerminate.result?.structuredContent?.adcp_error?.code).toBe('SESSION_TERMINATED');
    } finally {
      await close();
    }
  }, 20000);
  it('keeps get_products callable while discovering the native AdCP 3.2 lifecycle', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'tenant-products-idempotency.example' },
        operator: 'tenant-products-idempotency.example',
      };
      await provisionAccount(url, account);
      const payload = {
        idempotency_key: 'tenant-products-idempotency-0001',
        adcp_version: '3.2-rc.7',
        buying_mode: 'wholesale',
        account,
      };

      const listResponse = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: 'Bearer test-token',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      const listBody = await listResponse.json() as {
        result?: {
          tools?: Array<{
            name?: string;
            inputSchema?: {
              properties?: Record<string, Record<string, unknown>>;
              required?: string[];
              $defs?: Record<string, Record<string, unknown>>;
            };
            annotations?: Record<string, unknown>;
            execution?: { taskSupport?: string };
          }>;
        };
      };
      const discoveredNames = listBody.result?.tools?.map(tool => tool.name) ?? [];
      expect(discoveredNames).toEqual(expect.arrayContaining([
        'comply_test_controller',
        'get_products',
        'create_media_buy',
        'update_media_buy',
        'get_media_buys',
        'list_products',
        'request_proposals',
        'refine_proposals',
        'decline_proposals',
        'buy_products',
        'accept_proposal',
        'control_media_buy',
      ]));
      const listAlias = listBody.result?.tools?.find(tool => tool.name === 'list_products');
      const recommendAlias = listBody.result?.tools?.find(tool => tool.name === 'request_proposals');
      expect(listAlias?.execution).toEqual({ taskSupport: 'forbidden' });
      expect(listAlias?.inputSchema?.properties).toMatchObject({
        if_feed_version: expect.any(Object),
        if_pricing_version: expect.any(Object),
      });
      expect(recommendAlias?.execution).toEqual({ taskSupport: 'forbidden' });
      expect(recommendAlias?.inputSchema?.properties).toHaveProperty('brief');
      const refineAlias = listBody.result?.tools?.find(tool => tool.name === 'refine_proposals');
      expect(refineAlias?.inputSchema?.properties).toHaveProperty('refinements');

      const keylessLegacy = await callTenantTool(url, 3, 'get_products', {
        buying_mode: 'wholesale',
        account,
      }) as { result?: { structuredContent?: { products?: unknown[] } } };
      expect(keylessLegacy.result?.structuredContent?.products?.length).toBeGreaterThan(0);

      const invalidKeylessLegacy = await callTenantTool(url, 31, 'get_products', {
        buying_mode: 'not-a-mode',
        account,
      }) as { result?: { structuredContent?: { adcp_error?: { code?: string; field?: string } } } };
      expect(invalidKeylessLegacy.result?.structuredContent?.adcp_error).toMatchObject({
        code: 'INVALID_REQUEST',
        field: 'buying_mode',
      });

      const invalidKeylessList = await callTenantTool(url, 32, 'list_products', {
        brand: account.brand,
        max_results: 0,
      }) as { result?: { structuredContent?: { adcp_error?: { code?: string; field?: string } } } };
      expect(invalidKeylessList.result?.structuredContent?.adcp_error).toMatchObject({
        code: 'INVALID_REQUEST',
        field: 'max_results',
      });

      const malformedAccount = await callTenantTool(url, 33, 'list_products', {
        account: 'not-an-account',
      }) as { result?: { structuredContent?: { adcp_error?: { code?: string; field?: string } } } };
      expect(malformedAccount.result?.structuredContent?.adcp_error).toMatchObject({
        code: 'INVALID_REQUEST',
        field: 'account',
      });

      const unsupportedAliasVersion = await callTenantTool(url, 34, 'list_products', {
        brand: account.brand,
        adcp_version: '99.0',
      }) as {
        result?: {
          structuredContent?: {
            adcp_error?: { code?: string; details?: { supported_versions?: string[] } };
          };
        };
      };
      expect(unsupportedAliasVersion.result?.structuredContent?.adcp_error).toMatchObject({
        code: 'VERSION_UNSUPPORTED',
        details: { supported_versions: expect.any(Array) },
      });

      const first = await callTenantTool(url, 4, 'get_products', payload) as {
        result?: { structuredContent?: { products?: Array<{ product_id?: string }>; replayed?: boolean } };
      };
      const replay = await callTenantTool(url, 5, 'get_products', payload) as {
        result?: { structuredContent?: { products?: Array<{ product_id?: string }>; replayed?: boolean } };
      };
      expect(first.result?.structuredContent?.products?.length).toBeGreaterThan(0);
      expect(first.result?.structuredContent?.replayed).toBeUndefined();
      expect(replay.result?.structuredContent?.products).toEqual(first.result?.structuredContent?.products);
      expect(replay.result?.structuredContent?.replayed).toBe(true);

      const aliasReplay = await callTenantTool(url, 6, 'list_products', {
        adcp_version: payload.adcp_version,
        brand: account.brand,
      }) as { result?: { structuredContent?: { adcp_version?: string; products?: Array<{ product_id?: string }>; replayed?: boolean } } };
      expect(aliasReplay.result?.structuredContent).not.toHaveProperty('adcp_error');
      expect(aliasReplay.result?.structuredContent?.adcp_version).toBe('3.2-rc.7');
      expect(aliasReplay.result?.structuredContent?.products?.map(product => product.product_id))
        .toEqual(first.result?.structuredContent?.products?.map(product => product.product_id));
      expect(aliasReplay.result?.structuredContent?.replayed).toBeUndefined();

      const missingAliasKey = await callTenantTool(url, 61, 'request_proposals', {
        brand: account.brand,
        brief: 'Reach sports fans',
      }) as { result?: { structuredContent?: { adcp_error?: { code?: string } } } };
      expect(['INVALID_REQUEST', 'VALIDATION_ERROR']).toContain(
        missingAliasKey.result?.structuredContent?.adcp_error?.code,
      );

      const invalid = await callTenantTool(url, 7, 'get_products', {
        ...payload,
        idempotency_key: 'tenant-products-idempotency-invalid-0001',
        buying_mode: 'not-a-mode',
      }) as { result?: { structuredContent?: { adcp_error?: { code?: string; field?: string } } } };
      expect(invalid.result?.structuredContent?.adcp_error).toMatchObject({
        code: 'INVALID_REQUEST',
        field: 'buying_mode',
      });

      const mixedFinalize = await callTenantTool(url, 8, 'get_products', {
        ...payload,
        idempotency_key: 'tenant-products-idempotency-finalize-0001',
        buying_mode: 'refine',
        refine: [
          { scope: 'proposal', action: 'finalize', proposal_id: 'pinnacle_cross_channel' },
          { scope: 'proposal', action: 'include', proposal_id: 'pinnacle_cross_channel' },
        ],
      }) as { result?: { structuredContent?: { adcp_error?: { code?: string; field?: string } } } };
      expect(mixedFinalize.result?.structuredContent?.adcp_error).toMatchObject({
        code: 'INVALID_REQUEST',
        field: 'refine',
      });

      const conflict = await callTenantTool(url, 9, 'get_products', {
        ...payload,
        buying_mode: 'brief',
        brief: 'different logical request',
      }) as { result?: { structuredContent?: { adcp_error?: Record<string, unknown> } } };
      const conflictEnvelope = conflict.result?.structuredContent?.adcp_error;
      expect(conflictEnvelope?.code).toBe('IDEMPOTENCY_CONFLICT');
      expect(conflictEnvelope).not.toHaveProperty('recovery');
      expect(Object.keys(conflictEnvelope ?? {}).every(key => [
        'code', 'message', 'status', 'retry_after', 'correlation_id', 'request_id', 'operation_id',
      ].includes(key))).toBe(true);
    } finally {
      await close();
    }
  }, 30000);

  it('adapts omitted get_products keys only on the frozen 3.0 compatibility route', async () => {
    const { baseUrl, close } = await bootServer({ storyboardCompat: { version: '3.0' } });
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const listResponse = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: 'Bearer test-token',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      const listBody = await listResponse.json() as {
        result?: {
          tools?: Array<{
            name?: string;
            inputSchema?: {
              properties?: Record<string, unknown>;
              required?: string[];
            };
            annotations?: Record<string, unknown>;
          }>;
        };
      };
      const discovered = listBody.result?.tools?.find(tool => tool.name === 'get_products');
      expect(discovered?.inputSchema?.properties).not.toHaveProperty('idempotency_key');
      expect(discovered?.inputSchema?.required).not.toContain('idempotency_key');
      expect(discovered?.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });

      const account = {
        brand: { domain: 'tenant-products-legacy.example' },
        operator: 'tenant-products-legacy.example',
      };
      const payload = { buying_mode: 'wholesale', account };
      const first = await callTenantTool(url, 3, 'get_products', payload) as {
        result?: { structuredContent?: { products?: unknown[]; replayed?: boolean } };
      };
      const replay = await callTenantTool(url, 4, 'get_products', payload) as {
        result?: {
          content?: Array<{ type?: string; text?: string }>;
          structuredContent?: { products?: unknown[]; replayed?: boolean };
        };
      };
      expect(first.result?.structuredContent?.products?.length).toBeGreaterThan(0);
      expect(first.result?.structuredContent?.replayed).toBeUndefined();
      expect(replay.result?.structuredContent?.products).toEqual(first.result?.structuredContent?.products);
      expect(replay.result?.structuredContent?.replayed).toBe(true);
      expect(replay.result?.content?.[0]?.text).toMatch(/products|completed/i);
      expect(replay.result?.content?.[0]?.text)
        .not.toBe(JSON.stringify(replay.result?.structuredContent));

      const changed = await callTenantTool(url, 5, 'get_products', {
        buying_mode: 'brief',
        brief: 'A different frozen 3.0 request',
        account,
      }) as { result?: { structuredContent?: { products?: unknown[]; replayed?: boolean } } };
      expect(changed.result?.structuredContent?.products).toBeDefined();
      expect(changed.result?.structuredContent?.replayed).toBeUndefined();
    } finally {
      await close();
    }
  }, 15000);

  it('replays v6 get_products advisory-success responses', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const controllerAccount = {
        brand: { domain: 'acmeoutdoor.example' },
        operator: 'acmeoutdoor.example',
        sandbox: true,
      };
      const account = {
        ...controllerAccount,
        operator: 'pinnacle-agency.example',
      };
      const scenarioList = await callTenantTool(url, 2, 'comply_test_controller', {
        scenario: 'list_scenarios',
      }) as {
        result?: {
          content?: Array<{ type?: string; text?: string }>;
          structuredContent?: { success?: boolean; scenarios?: unknown[] };
        };
      };
      expect(scenarioList.result?.structuredContent?.success).toBe(true);
      expect(scenarioList.result?.structuredContent?.scenarios?.length).toBeGreaterThan(0);
      expect(scenarioList.result?.content?.[0]?.text)
        .toBe('Compliance scenario list_scenarios completed.');
      expect(scenarioList.result?.content?.[0]?.text)
        .not.toBe(JSON.stringify(scenarioList.result?.structuredContent));

      const directive = await callTenantTool(url, 3, 'comply_test_controller', {
        account: controllerAccount,
        scenario: 'force_upstream_unavailable',
        params: { tool: 'get_products', upstream_name: 'catalog-test', cache_age_seconds: 73 },
      }) as {
        result?: {
          content?: Array<{ type?: string; text?: string }>;
          structuredContent?: { success?: boolean };
        };
      };
      expect(directive.result?.structuredContent?.success).toBe(true);
      expect(directive.result?.content?.[0]?.text).toMatch(/scenario|completed/i);
      expect(directive.result?.content?.[0]?.text)
        .not.toBe(JSON.stringify(directive.result?.structuredContent));

      await provisionAccount(url, account);
      const key = 'tenant-products-advisory-replay-0001';
      const first = await callTenantTool(url, 4, 'get_products', {
        idempotency_key: key,
        buying_mode: 'brief',
        brief: 'Display advertising',
        account,
        context: { correlation_id: 'tenant-advisory-first' },
      }) as {
        result?: { structuredContent?: { products?: Array<Record<string, unknown>>; errors?: Array<{ code?: string; details?: { served_from_cache?: boolean; cache_age_seconds?: number } }>; context?: { correlation_id?: string } } };
      };
      const replay = await callTenantTool(url, 5, 'get_products', {
        idempotency_key: key,
        buying_mode: 'brief',
        brief: 'Display advertising',
        account,
        context: { correlation_id: 'tenant-advisory-retry' },
      }) as {
        result?: { structuredContent?: { products?: unknown[]; errors?: Array<{ code?: string }>; replayed?: boolean; context?: { correlation_id?: string } } };
      };
      const fresh = await callTenantTool(url, 6, 'get_products', {
        idempotency_key: 'tenant-products-advisory-fresh-0001',
        buying_mode: 'brief',
        brief: 'Display advertising',
        account,
      }) as {
        result?: { structuredContent?: { products?: unknown[]; errors?: Array<{ code?: string }> } };
      };
      expect(first.result?.structuredContent?.products?.length).toBeGreaterThan(0);
      expect(first.result?.structuredContent?.products?.every(product => (
        Array.isArray(product.format_options) && (
          !Object.hasOwn(product, 'format_ids')
          || (() => {
            const legacy = new Set((product.format_ids as Array<{ agent_url?: string; id?: string }>).map(
              ref => `${ref.agent_url}#${ref.id}`,
            ));
            const mapped = new Set((product.format_options as Array<{ v1_format_ref?: Array<{ agent_url?: string; id?: string }> }>)
              .flatMap(option => option.v1_format_ref ?? [])
              .map(ref => `${ref.agent_url}#${ref.id}`));
            return legacy.size === mapped.size && [...legacy].every(id => mapped.has(id));
          })()
        )
      ))).toBe(true);
      expect(first.result?.structuredContent?.errors?.map(error => error.code)).toEqual(['STALE_RESPONSE']);
      expect(first.result?.structuredContent?.errors?.[0]?.details).toMatchObject({
        served_from_cache: true,
        cache_age_seconds: 73,
      });
      expect(first.result?.structuredContent?.context?.correlation_id).toBe('tenant-advisory-first');
      expect(replay.result?.structuredContent?.replayed).toBe(true);
      expect(replay.result?.structuredContent?.products).toEqual(first.result?.structuredContent?.products);
      expect(replay.result?.structuredContent?.errors).toEqual(first.result?.structuredContent?.errors);
      expect(replay.result?.structuredContent?.context?.correlation_id).toBe('tenant-advisory-retry');
      expect(fresh.result?.structuredContent?.products?.length).toBeGreaterThan(0);
      expect(fresh.result?.structuredContent?.errors?.map(error => error.code) ?? []).not.toContain('STALE_RESPONSE');
    } finally {
      await close();
    }
  }, 15000);

  it('returns the forced 3.2 get_products rejection as transport success', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'tenant-products-rejected.example' },
        operator: 'pinnacle-agency.example',
        sandbox: true,
      };
      const directive = await callTenantTool(url, 91, 'comply_test_controller', {
        adcp_version: '3.2-rc.7',
        account,
        scenario: 'force_get_products_arm',
        params: {
          arm: 'rejected',
          reason: 'The requested budget is below the minimum for this inventory.',
          suggestions: ['Increase the campaign budget.'],
        },
      }) as { result?: { structuredContent?: { success?: boolean } } };
      expect(directive.result?.structuredContent?.success).toBe(true);

      await provisionAccount(url, account);
      const rejected = await callTenantTool(url, 92, 'get_products', {
        adcp_version: '3.2-rc.7',
        adcp_major_version: 3,
        idempotency_key: 'tenant-products-rejected-0001',
        buying_mode: 'brief',
        brief: 'A deliberately underfunded campaign.',
        account,
      }) as {
        result?: {
          isError?: boolean;
          structuredContent?: {
            status?: string;
            reason?: string;
            suggestions?: string[];
            products?: unknown[];
          };
        };
      };
      expect(rejected.result?.isError).toBeUndefined();
      expect(rejected.result?.structuredContent).toMatchObject({
        status: 'rejected',
        reason: 'The requested budget is below the minimum for this inventory.',
        suggestions: ['Increase the campaign budget.'],
      });
      expect(rejected.result?.structuredContent?.products).toBeUndefined();
    } finally {
      await close();
    }
  }, 15000);

  it('persists v6 proposal finalization before publishing its replay', async () => {
    const { baseUrl, close } = await bootServer();
    try {
      const url = `${baseUrl}/sales/mcp`;
      await initializeTenant(url);
      const account = {
        brand: { domain: 'tenant-products-finalize.example' },
        operator: 'tenant-products-finalize.example',
      };
      await provisionAccount(url, account);
      const brief = await callTenantTool(url, 2, 'get_products', {
        idempotency_key: 'tenant-products-brief-finalize-0001',
        buying_mode: 'brief',
        brief: 'cross-channel news video and display',
        account,
      }) as {
        result?: { structuredContent?: { proposals?: Array<Record<string, unknown>> } };
      };
      const draft = brief.result?.structuredContent?.proposals
        ?.find(proposal => proposal.proposal_status === 'draft');
      expect(draft?.proposal_id).toBeTruthy();

      const finalizePayload = {
        idempotency_key: 'tenant-products-finalize-replay-0001',
        buying_mode: 'refine',
        account,
        refine: [{ scope: 'proposal', action: 'finalize', proposal_id: draft!.proposal_id }],
      };
      const finalized = await callTenantTool(url, 3, 'get_products', finalizePayload) as {
        result?: { structuredContent?: { proposals?: Array<Record<string, unknown>>; replayed?: boolean } };
      };
      const committed = finalized.result?.structuredContent?.proposals
        ?.find(proposal => proposal.proposal_id === draft!.proposal_id);
      expect(committed).toMatchObject({ proposal_status: 'committed' });
      expect(committed?.expires_at).toBeTruthy();
      expect((committed?.insertion_order as Record<string, unknown> | undefined)?.io_id).toBeTruthy();

      // A fresh logical request must reload the committed proposal from the
      // durable session rather than allocating a new hold/insertion order.
      const reloaded = await callTenantTool(url, 4, 'get_products', {
        ...finalizePayload,
        idempotency_key: 'tenant-products-finalize-reload-0001',
      }) as {
        result?: { structuredContent?: { proposals?: Array<Record<string, unknown>> } };
      };
      const reloadedProposal = reloaded.result?.structuredContent?.proposals
        ?.find(proposal => proposal.proposal_id === draft!.proposal_id);
      expect(reloadedProposal).toEqual(committed);

      const replay = await callTenantTool(url, 5, 'get_products', finalizePayload) as {
        result?: { structuredContent?: { proposals?: Array<Record<string, unknown>>; replayed?: boolean } };
      };
      const replayedProposal = replay.result?.structuredContent?.proposals
        ?.find(proposal => proposal.proposal_id === draft!.proposal_id);
      expect(replay.result?.structuredContent?.replayed).toBe(true);
      expect(replayedProposal).toEqual(committed);
    } finally {
      await close();
    }
  }, 15000);
});
