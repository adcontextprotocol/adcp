/**
 * `target_agent` on an intent check_governance exists only from AdCP 3.2.
 * The 3.0 and 3.1 request schemas do not declare it (3.0 closes the object
 * with additionalProperties: false), so a buyer served either release cannot
 * send it. Its intent check must still get a verdict, with the token audience
 * the 3.0 and 3.1 JWS profile names: the target seller, here this sandbox's
 * sales tenant. From 3.2 the field is required, as the 3.1-to-3.2 migration
 * guide states.
 *
 * Every case goes through the governance tenant's MCP route, pinned with
 * adcp_version the way a buyer pins a release.
 */
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { clearSessions, stopSessionCleanup } from '../../src/training-agent/state.js';
import { clearAccountStore } from '../../src/training-agent/account-handlers.js';
import { getCanonicalBase } from '../../src/training-agent/canonical-base.js';
import { TRAINING_AGENT_CURRENT_ADCP_VERSION } from '../../src/training-agent/types.js';
import { listenOnLoopback } from '../../src/testing/loopback-server.js';
import { createTrainingAgentRouter } from '../../src/training-agent/index.js';

const TOKEN = 'test-token';
// The caller identity the training agent resolves the shared token to.
const CALLER = `https://training-agent.adcontextprotocol.org/authenticated/${createHash('sha256').update(TOKEN).digest('hex').slice(0, 32)}`;
const BRAND = { domain: 'acmeoutdoor.example' };

type Json = Record<string, any>;

let server: http.Server;
let governanceMcp = '';
let rpcId = 0;

beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/training-agent', createTrainingAgentRouter({ disableRateLimit: true }));
  server = http.createServer(app);
  const { origin } = await listenOnLoopback(server);
  governanceMcp = `${origin}/api/training-agent/governance/mcp`;
});

afterAll(async () => {
  stopSessionCleanup();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

afterEach(() => {
  clearSessions();
  clearAccountStore();
});

async function callTool(name: string, args: Json): Promise<{ structured: Json; error?: Json }> {
  const response = await fetch(governanceMcp, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  const json = await response.json() as Json;
  const structured = (json.result?.structuredContent ?? {}) as Json;
  const error = structured.adcp_error ?? (Array.isArray(structured.errors) ? structured.errors[0] : undefined);
  return { structured, ...(error && { error }) };
}

/** Sync a plan, then send an intent check without target_agent at `adcpVersion`. */
async function intentCheckWithoutTargetAgent(adcpVersion: string) {
  const planId = `plan-intent-target-${randomUUID()}`;
  const sync = await callTool('sync_plans', {
    adcp_version: adcpVersion,
    idempotency_key: randomUUID(),
    plans: [{
      plan_id: planId,
      brand: BRAND,
      objectives: 'Intent checks without target_agent',
      budget: { total: 100_000, currency: 'USD', reallocation_threshold: 100_000 },
      flight: { start: '2020-01-01T00:00:00Z', end: '2099-06-30T23:59:59Z' },
      countries: ['US'],
    }],
  });
  expect(sync.error, JSON.stringify(sync.structured)).toBeUndefined();
  return callTool('check_governance', {
    adcp_version: adcpVersion,
    plan_id: planId,
    caller: CALLER,
    tool: 'create_media_buy',
    payload: {
      idempotency_key: randomUUID(),
      account: { brand: BRAND, operator: 'pinnacle-agency.example' },
      brand: BRAND,
      start_time: '2099-01-01T00:00:00Z',
      end_time: '2099-03-31T23:59:59Z',
      total_budget: { amount: 1_000, currency: 'USD' },
      packages: [],
    },
  });
}

function audienceOf(governanceContext: unknown): unknown {
  expect(governanceContext).toEqual(expect.any(String));
  const [, claims] = (governanceContext as string).split('.');
  return (JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')) as Json).aud;
}

describe('intent check_governance without target_agent', () => {
  // 3.0 carries the decision in `status`; 3.1 renamed it `verdict`.
  it.each([
    ['3.0', 'status'],
    ['3.1', 'verdict'],
  ])('approves a %s intent check and binds the sales tenant as the audience', async (version, decisionField) => {
    const result = await intentCheckWithoutTargetAgent(version);

    expect(result.error, JSON.stringify(result.structured)).toBeUndefined();
    expect(result.structured[decisionField]).toBe('approved');
    expect(audienceOf(result.structured.governance_context)).toBe(`${getCanonicalBase()}/sales`);
  });

  it.each(['3.2', TRAINING_AGENT_CURRENT_ADCP_VERSION])('rejects a %s intent check, whose release requires target_agent', async version => {
    const result = await intentCheckWithoutTargetAgent(version);

    expect(result.error, JSON.stringify(result.structured)).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'target_agent is required for intent governance checks.',
    });
  });
});
