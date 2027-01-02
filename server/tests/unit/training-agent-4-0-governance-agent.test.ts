import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadStoryboardFile, registerExternalSchemaRoot, runStoryboard, unregisterExternalSchemaRoot } from '@adcp/sdk/testing';

// #3432: 4.0 carries an account's one governance agent as `governance_agent`,
// an object; 3.x carries it as `governance_agents`, a one-item array. The
// training agent stores one agent and answers each caller in its own shape.
vi.hoisted(() => {
  process.env.ADCP_STORYBOARD_CANDIDATE_VERSION_MODE = '1';
  process.env.ADCP_TRAINING_CANDIDATE_VERSION = '4.0-beta.0';
  process.env.PUBLIC_TEST_AGENT_TOKEN = 'governance-agent-test-token';
});

import { handleSyncGovernance } from '../../src/training-agent/account-handlers.js';
import { governanceAgentForServedRelease } from '../../src/training-agent/served-field-renames.js';
import { clearSessions, runWithSessionContext, stopSessionCleanup } from '../../src/training-agent/state.js';
import type { ToolArgs, TrainingContext } from '../../src/training-agent/types.js';

const V4 = '4.0-beta.0';
const BUNDLE = '4.0.0-beta.0';
const TOKEN = 'governance-agent-test-token';
const ACCEPTED = 'https://governance.example/mcp';
const REPLACEMENT = 'https://test-agent.adcontextprotocol.org/';
const UNACCEPTED = 'https://untrusted-governance.example/mcp';
const SECRET = 'gov-token-write-only-0123456789abcdef';

const agent = (url = ACCEPTED) => ({ url, authentication: { schemes: ['Bearer'], credentials: SECRET } });

type Json = Record<string, any>;

describe('governance agent shape at the served release', () => {
  let schemaRoot: string;
  let server: http.Server;
  let baseUrl: string;
  let domain: string;
  let count = 0;

  beforeAll(async () => {
    schemaRoot = mkdtempSync(path.join(tmpdir(), 'adcp-governance-agent-4-0-'));
    cpSync(path.resolve('static/schemas/source'), schemaRoot, { recursive: true });
    for (const file of (readdirSync(schemaRoot, { recursive: true }) as string[]).filter(name => name.endsWith('.json'))) {
      const filename = path.join(schemaRoot, file);
      writeFileSync(filename, readFileSync(filename, 'utf8').replaceAll('"/schemas/', '"/schemas/latest/'));
    }
    const indexPath = path.join(schemaRoot, 'index.json');
    writeFileSync(indexPath, JSON.stringify({ ...JSON.parse(readFileSync(indexPath, 'utf8')), adcp_version: BUNDLE }));
    registerExternalSchemaRoot(BUNDLE, schemaRoot);
    const { createTrainingAgentRouter } = await import('../../src/training-agent/index.js');
    const app = express();
    app.use(express.json({ verify: (req, _res, body) => {
      (req as unknown as { rawBody: string }).rawBody = body.toString('utf8');
    } }));
    app.use('/api/training-agent', createTrainingAgentRouter({ disableRateLimit: true }));
    server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    baseUrl = `http://127.0.0.1:${address.port}/api/training-agent`;
  }, 120_000);

  afterAll(async () => {
    stopSessionCleanup();
    if (server) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    unregisterExternalSchemaRoot(BUNDLE);
    if (schemaRoot) rmSync(schemaRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    domain = `governance-shape-${++count}.example`;
  });

  const accountRef = () => ({ brand: { domain }, operator: 'pinnacle-agency.example', sandbox: true });

  async function rpc(route: string, method: string, params: Json): Promise<{ json: Json; text: string }> {
    const response = await fetch(`${baseUrl}/${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const text = await response.text();
    return { json: JSON.parse(text), text };
  }

  /** Every response is checked here, so no test can miss a leaked credential. */
  async function call(route: string, version: string, name: string, args: Json): Promise<Json> {
    const { json, text } = await rpc(route, 'tools/call', { name, arguments: { adcp_version: version, ...args } });
    expect(text).not.toContain(SECRET);
    const result = json.result?.structuredContent;
    expect(result, text.slice(0, 800)).toBeDefined();
    return result;
  }

  async function openAccount(route: string, version: string): Promise<string> {
    const result = await call(route, version, 'sync_accounts', {
      idempotency_key: randomUUID(),
      accounts: [{ brand: { domain }, operator: 'pinnacle-agency.example', billing: 'operator', payment_terms: 'net_30', sandbox: true }],
    });
    expect(result.accounts?.[0]?.account_id, JSON.stringify(result).slice(0, 800)).toBeDefined();
    return result.accounts[0].account_id;
  }

  const sync = (route: string, version: string, entry: Json, key: string = randomUUID()) =>
    call(route, version, 'sync_governance', { idempotency_key: key, accounts: [{ account: accountRef(), ...entry }] });

  const binding = async (route: string, version: string): Promise<Json> => {
    const account = accountRef();
    const result = await call(route, version, 'comply_test_controller', {
      scenario: 'query_account_governance_binding', params: { account }, account,
    });
    expect(result.success, JSON.stringify(result).slice(0, 800)).toBe(true);
    return result.simulated;
  };

  const errorOf = (result: Json): Json => result.adcp_error ?? result.errors?.[0];

  describe.each(['mcp', 'sales/mcp'])('through /%s', route => {
    it('takes and returns the object for a 4.0 caller, and the array for a 3.x caller', { timeout: 60_000 }, async () => {
      await openAccount(route, V4);
      const v4 = await sync(route, V4, { governance_agent: agent() });
      expect(v4.accounts[0]).toMatchObject({ status: 'synced', governance_agent: { url: ACCEPTED } });
      expect(v4.accounts[0].governance_agent).toEqual({ url: ACCEPTED });
      expect(v4.accounts[0]).not.toHaveProperty('governance_agents');

      for (const version of ['3.0', '3.2', '3.3']) {
        const v3 = await sync(route, version, { governance_agents: [agent()] });
        expect(v3.accounts[0].status, JSON.stringify(v3).slice(0, 800)).toBe('synced');
        expect(v3.accounts[0].governance_agents).toEqual([{ url: ACCEPTED }]);
        expect(v3.accounts[0]).not.toHaveProperty('governance_agent');
      }
    });

    it('stores one agent, so either release replaces and reads what the other registered', { timeout: 60_000 }, async () => {
      await openAccount(route, V4);
      await sync(route, V4, { governance_agent: agent() });
      expect((await binding(route, '3.3')).governance_agents).toEqual([{ url: ACCEPTED }]);

      await sync(route, '3.3', { governance_agents: [agent(REPLACEMENT)] });
      const read = await binding(route, V4);
      expect(read.governance_agent).toEqual({ url: REPLACEMENT });
      expect(read).not.toHaveProperty('governance_agents');

      await sync(route, V4, { governance_agent: agent() });
      const back = await binding(route, '3.3');
      expect(back.governance_agents).toEqual([{ url: ACCEPTED }]);
      expect(back).not.toHaveProperty('governance_agent');
    });

    it.each([
      ['one agent', [agent(REPLACEMENT)]],
      ['two agents', [agent(REPLACEMENT), agent()]],
    ])('tells a 4.0 caller that sends only the array (%s) what to send, and keeps the registered agent', { timeout: 60_000 }, async (_label, array) => {
      await openAccount(route, V4);
      await sync(route, V4, { governance_agent: agent() });
      const refused = await sync(route, V4, { governance_agents: array });
      expect(errorOf(refused).code).toBe('INVALID_REQUEST');
      expect(JSON.stringify(errorOf(refused))).toContain('Send governance_agent: { url, authentication }');
      expect(JSON.stringify(refused)).not.toContain(REPLACEMENT);
      expect(refused.accounts).toBeUndefined();
      expect((await binding(route, V4)).governance_agent).toEqual({ url: ACCEPTED });
    });

    it('refuses a malformed object from a 4.0 caller without repeating it', { timeout: 60_000 }, async () => {
      await openAccount(route, V4);
      for (const entry of [
        {},
        { governance_agent: [agent()] },
        { governance_agent: SECRET },
        { governance_agent: { url: ACCEPTED } },
        { governance_agent: { url: ACCEPTED, authentication: { schemes: 'Bearer', credentials: SECRET } } },
        { governance_agent: { authentication: { schemes: ['Bearer'], credentials: SECRET } } },
      ]) {
        const refused = await sync(route, V4, entry);
        expect(errorOf(refused)?.code, JSON.stringify([Object.keys(entry), refused]).slice(0, 800)).toBe('INVALID_REQUEST');
        expect(refused.accounts).toBeUndefined();
      }
      expect(await binding(route, V4)).not.toHaveProperty('governance_agent');
    });

    // The other release's field is an unknown key. It must not pick the agent
    // that authorizes the account's spend, nor fail a call it has no part in.
    it('reads only the field of the caller\'s release when both are sent', { timeout: 60_000 }, async () => {
      await openAccount(route, V4);
      const both = { governance_agent: agent(), governance_agents: [agent(REPLACEMENT)] };
      expect((await sync(route, V4, both)).accounts[0].governance_agent).toEqual({ url: ACCEPTED });
      expect((await sync(route, '3.3', both)).accounts[0].governance_agents).toEqual([{ url: REPLACEMENT }]);
      expect((await sync(route, V4, { governance_agent: agent(), governance_agents: 'ignored' })).accounts[0].status).toBe('synced');
      expect((await sync(route, '3.3', { governance_agents: [agent()], governance_agent: 'ignored' })).accounts[0].status).toBe('synced');
    });

    it('rejects an unaccepted agent without returning it in either shape', { timeout: 60_000 }, async () => {
      await openAccount(route, V4);
      for (const [version, entry] of [
        [V4, { governance_agent: agent(UNACCEPTED) }],
        ['3.3', { governance_agents: [agent(UNACCEPTED)] }],
      ] as const) {
        const result = await sync(route, version, entry);
        expect(result.accounts[0]).toMatchObject({ status: 'failed', errors: [{ code: 'GOVERNANCE_AGENT_NOT_ACCEPTED' }] });
        expect(result.accounts[0]).not.toHaveProperty('governance_agent');
        expect(result.accounts[0]).not.toHaveProperty('governance_agents');
        expect(JSON.stringify(result)).not.toContain('untrusted-governance');
      }
    });

    it('replays a retry in the shape the original caller got', { timeout: 60_000 }, async () => {
      await openAccount(route, V4);
      const v3Key = randomUUID();
      const v4Key = randomUUID();
      const v3 = await sync(route, '3.3', { governance_agents: [agent()] }, v3Key);
      const v4 = await sync(route, V4, { governance_agent: agent(REPLACEMENT) }, v4Key);
      const v3Again = await sync(route, '3.3', { governance_agents: [agent()] }, v3Key);
      const v4Again = await sync(route, V4, { governance_agent: agent(REPLACEMENT) }, v4Key);
      expect(v3Again.replayed).toBe(true);
      expect(v4Again.replayed).toBe(true);
      expect(v3Again.accounts).toEqual(v3.accounts);
      expect(v4Again.accounts).toEqual(v4.accounts);
      // A replay does not run again: the 4.0 registration still stands.
      expect((await binding(route, V4)).governance_agent).toEqual({ url: REPLACEMENT });
    });

    it('never returns governance credentials from list_accounts', { timeout: 60_000 }, async () => {
      const accountId = await openAccount(route, V4);
      await sync(route, V4, { governance_agent: agent() });
      for (const version of [V4, '3.3', '3.2']) {
        const result = await call(route, version, 'list_accounts', {});
        const listed = result.accounts.find((row: Json) => row.account_id === accountId);
        expect(listed, JSON.stringify(result).slice(0, 800)).toBeDefined();
        // The training agent does not report the binding here, in either line.
        expect(listed).not.toHaveProperty('governance_agent');
        expect(listed).not.toHaveProperty('governance_agents');
      }
    });

    it('lists both shapes while it serves both lines', { timeout: 60_000 }, async () => {
      const { json, text } = await rpc(route, 'tools/list', {});
      const tool = json.result?.tools?.find((row: Json) => row.name === 'sync_governance');
      expect(tool, text.slice(0, 400)).toBeDefined();
      const { properties } = tool.inputSchema.properties.accounts.items;
      expect(properties.governance_agents).toMatchObject({ type: 'array', maxItems: 1 });
      expect(properties.governance_agent).toMatchObject({ type: 'object', required: ['url', 'authentication'] });
    });
  });

  // No training-agent tenant declares governance-aware-seller, so the
  // storyboard matrix never runs this scenario. Run it here.
  it.each(['mcp', 'sales/mcp'])('passes the storyboard that refuses the 3.x array through /%s', { timeout: 60_000 }, async route => {
    const storyboard = loadStoryboardFile(path.resolve(
      'static/compliance/source/specialisms/governance-aware-seller/scenarios/governance_multi_agent_rejected.yaml',
    ));
    const result = await runStoryboard(`${baseUrl}/${route}`, storyboard, {
      adcpVersion: BUNDLE,
      wireAdcpVersion: V4,
      schemaRoot,
      auth: { type: 'bearer', token: TOKEN },
      allow_http: true,
    });
    const steps = result.phases.flatMap(phase => phase.steps);
    expect(steps.filter(step => !step.passed || step.skipped), JSON.stringify(result.phases, null, 1).slice(0, 4000)).toEqual([]);
    expect(steps.map(step => step.step_id)).toEqual([
      'sync_accounts', 'sync_governance_one_agent', 'sync_governance_one_agent_array', 'sync_governance_two_agents',
    ]);
  });

  it('names the field of the caller\'s release in a per-account error', async () => {
    clearSessions();
    const message = async (servedAdcpVersion: string | undefined, entry: Json) => {
      const ctx: TrainingContext = { mode: 'open', ...(servedAdcpVersion && { servedAdcpVersion }) };
      return runWithSessionContext(async () => {
        const { handleSyncAccounts } = await import('../../src/training-agent/account-handlers.js');
        await handleSyncAccounts({ accounts: [{ ...accountRef(), billing: 'operator' }] } as unknown as ToolArgs, ctx);
        const result = await handleSyncGovernance({ accounts: [{ account: accountRef(), ...entry }] } as unknown as ToolArgs, ctx) as Json;
        expect(JSON.stringify(result)).not.toContain(SECRET);
        return result.accounts?.[0]?.errors?.[0]?.message as string;
      });
    };
    const userinfo = agent(`https://buyer:${SECRET}@governance.example/mcp`);
    expect(await message('4.0', { governance_agent: userinfo })).toMatch(/^governance_agent\.url must be a public HTTPS endpoint/);
    for (const version of ['3.0', '3.3', undefined]) {
      expect(await message(version, { governance_agents: [userinfo] })).toMatch(/^governance_agents\[\]\.url must be a public HTTPS endpoint/);
    }
  });

  it('copies only the URL into a response', () => {
    expect(governanceAgentForServedRelease(agent(), '4.0')).toEqual({ governance_agent: { url: ACCEPTED } });
    expect(governanceAgentForServedRelease(agent(), '3.3')).toEqual({ governance_agents: [{ url: ACCEPTED }] });
    expect(governanceAgentForServedRelease(undefined, '4.0')).toEqual({});
    expect(governanceAgentForServedRelease(undefined, '3.3')).toEqual({ governance_agents: [] });
  });
});
