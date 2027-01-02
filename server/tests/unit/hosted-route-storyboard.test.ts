/**
 * Hosted `comply()` routing and declared test kits.
 *
 * - #7772 / #8929: a storyboard whose declared test kit is a live-mode
 *   principal (`comply_controller_mode_gate`) must send its `from_test_kit`
 *   steps with that kit's key, not the owner's grading credential. Hosted runs
 *   now send that credential as `test_kit_auth`, which the SDK lays over
 *   sandbox kits only. Proven through the real SDK `comply()` against a
 *   loopback seller that implements the gate.
 * - #7758: `requires: [multi_agent]` storyboards are routed with minted
 *   per-run credentials (collected for redaction), or skipped with a reason.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { comply, loadStoryboardFile } from '@adcp/sdk/testing';

vi.hoisted(() => {
  process.env.TRAINING_GOVERNANCE_CREDENTIAL_SECRET = require('node:crypto').randomBytes(32).toString('hex') as string;
});

import { createHostedRouteStoryboard } from '../../src/compliance/hosted-route-storyboard.js';
import { withHostedTestKitAuth } from '../../src/compliance/hosted-run-test-kit.js';

const REPO = resolve(__dirname, '../../..');
const SOURCE = resolve(REPO, 'static/compliance/source');
// A committed release bundle, so comply() has an index and test kits in CI.
const BUNDLE = resolve(REPO, 'dist/compliance/3.2.0-rc.7');
const BUNDLE_SCHEMAS = resolve(REPO, 'dist/schemas/3.2.0-rc.7');
const SELLER_URL = 'https://seller.route-hook.example/mcp';
const OWNER_TOKEN = 'owner-grading-credential-0123456789';

const LIVE_KIT = YAML.parse(readFileSync(resolve(BUNDLE, 'test-kits/acme-outdoor-live.yaml'), 'utf8')) as {
  sandbox?: boolean;
  auth?: { api_key?: string };
};
const MODE_GATE = loadStoryboardFile(resolve(SOURCE, 'universal/comply-controller-mode-gate.yaml'));
const GOVERNANCE_APPROVED = loadStoryboardFile(resolve(SOURCE, 'protocols/media-buy/scenarios/governance_approved.yaml'));

function hook(secrets = new Set<string>()) {
  return createHostedRouteStoryboard({
    auth: { type: 'bearer', token: OWNER_TOKEN },
    secrets,
  });
}

const context = (agentUrl = SELLER_URL) => ({ agent_url: agentUrl, profile: {} as never });

describe('createHostedRouteStoryboard', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('leaves live-mode kit storyboards and ordinary storyboards to comply()', async () => {
    const route = hook();
    expect(await route(MODE_GATE, context())).toBeUndefined();
    const ordinary = loadStoryboardFile(resolve(SOURCE, 'protocols/media-buy/scenarios/governance_agent_binding_acceptance.yaml'));
    expect(await route(ordinary, context())).toBeUndefined();
  });

  it('routes multi_agent governance storyboards with minted per-run credentials and collects them for redaction', async () => {
    const secrets = new Set<string>();
    const result = await hook(secrets)(GOVERNANCE_APPROVED, context());
    if (!result || !('agents' in result)) throw new Error(`expected a route: ${JSON.stringify(result)}`);
    expect(Object.keys(result.agents).sort()).toEqual(['governance', 'sales']);
    expect(result.agents.sales).toEqual({ url: SELLER_URL, auth: { type: 'bearer', token: OWNER_TOKEN } });
    expect(secrets.size).toBe(2);
    const [grader, seller] = [...secrets];
    expect(result.agents.governance.auth).toEqual({ type: 'bearer', token: grader });
    expect(JSON.stringify(result.storyboard)).toContain(seller);
    expect(JSON.stringify(result.agents.sales)).not.toContain(grader);
  });

  it('skips multi_agent storyboards with a reason when hosted governance is not enabled', async () => {
    vi.stubEnv('TRAINING_GOVERNANCE_CREDENTIAL_SECRET', '');
    const secrets = new Set<string>();
    const result = await hook(secrets)(GOVERNANCE_APPROVED, context());
    expect(result).toEqual({ skip: expect.stringContaining('not enabled') });
    expect(secrets.size).toBe(0);
  });

  it('skips multi_agent storyboards for agents that cannot hold a seller credential', async () => {
    const result = await hook()(GOVERNANCE_APPROVED, context('https://test-agent.adcontextprotocol.org/sales/mcp'));
    expect(result).toEqual({ skip: expect.stringContaining('cannot be registered') });
  });
});

// ── #7772 through the real SDK comply() ────────────────────────────────

interface Seen { authorization: string | undefined; tool?: string; scenario?: string }

const LIVE_KEY = 'demo-acme-outdoor-live-v1';

/** A single-endpoint seller that gates comply_test_controller on account mode. */
async function startGatedSeller(): Promise<{ url: string; seen: Seen[]; server: Server }> {
  const seen: Seen[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      id?: number | string;
      method: string;
      params?: { name?: string; protocolVersion?: string; arguments?: Record<string, unknown> };
    };
    const args = msg.params?.arguments ?? {};
    seen.push({ authorization: req.headers.authorization, tool: msg.params?.name, scenario: args.scenario as string | undefined });
    const bearer = req.headers.authorization?.replace(/^Bearer /, '');
    if (bearer !== OWNER_TOKEN && bearer !== LIVE_KEY) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_token' }));
      return;
    }
    if (msg.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result: unknown;
    if (msg.method === 'initialize') {
      result = { protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'gated-seller', version: '1.0.0' } };
    } else if (msg.method === 'tools/list') {
      result = { tools: ['get_adcp_capabilities', 'comply_test_controller'].map(name => ({ name, inputSchema: { type: 'object', properties: {} } })) };
    } else if (msg.method === 'tools/call') {
      let structured: Record<string, unknown>;
      if (msg.params?.name === 'get_adcp_capabilities') {
        // SDK 17 sends a prerelease-pinned request only to a seller that
        // advertises that exact prerelease, so list the bundle's rc.7 release.
        structured = { adcp: { major_versions: [3], supported_versions: ['3.2-rc.7', '3.2'] }, supported_protocols: ['media_buy'] };
      } else if (args.scenario === 'list_scenarios') {
        structured = { success: true, scenarios: ['force_creative_status'] };
      } else if (bearer === LIVE_KEY) {
        // Live-mode account: refuse before dispatch.
        structured = { success: false, error: 'FORBIDDEN', error_detail: 'comply_test_controller requires a sandbox account.', context: args.context };
      } else {
        structured = { success: false, error: 'NOT_FOUND', error_detail: 'no sandbox creative matches', context: args.context };
      }
      result = { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured, ...(structured.success === false && { isError: true }) };
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
  });
  // SDK schema initialization can block this shared event loop longer than
  // Node's default idle-socket lifetime; retain fixture connections for the
  // entire bounded compliance run instead of racing a pooled-socket reset.
  server.keepAliveTimeout = 90_000;
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/mcp`, seen, server };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise(done => s.close(done))));
});

/** Step totals for the single storyboard the run selected. */
function stepTotals(result: Awaited<ReturnType<typeof comply>>) {
  const summary = result.summary as unknown as { total_steps: number; steps_passed: number; steps_failed: number };
  return { total: summary.total_steps, passed: summary.steps_passed, failed: summary.steps_failed };
}

describe('hosted suite runs grade comply_controller_mode_gate with the live-mode principal (#7772, #8929)', () => {
  // The run-level kit withHostedAuthTestKit builds on every hosted suite run.
  const RUN_KIT = { auth: { api_key: OWNER_TOKEN, probe_task: 'list_creatives' } };

  async function run(asOverlay: boolean) {
    const seller = await startGatedSeller();
    servers.push(seller.server);
    const kitOptions = asOverlay ? withHostedTestKitAuth({ test_kit: RUN_KIT }, undefined) : { test_kit: RUN_KIT };
    const result = await comply(seller.url, {
      storyboards: ['comply_controller_mode_gate'],
      complianceDir: BUNDLE,
      schemaRoot: BUNDLE_SCHEMAS,
      auth: { type: 'bearer', token: OWNER_TOKEN },
      ...kitOptions,
      allow_http: true,
      transport: { allowPrivateIp: true },
      routeStoryboard: createHostedRouteStoryboard({
        auth: { type: 'bearer', token: OWNER_TOKEN },
        secrets: new Set(),
      }),
    } as Parameters<typeof comply>[1]);
    return { result, seller };
  }

  it('declares the live key in a kit that sets sandbox: false', () => {
    expect(LIVE_KIT.sandbox).toBe(false);
    expect(LIVE_KIT.auth?.api_key).toBe(LIVE_KEY);
  });

  it('reproduces the bug with a run-level kit: the gate probe is sent as the owner sandbox principal', async () => {
    const { result, seller } = await run(false);
    const probe = seller.seen.find(s => s.scenario === 'force_creative_status');
    expect(probe?.authorization).toBe(`Bearer ${OWNER_TOKEN}`);
    expect(result.storyboards_executed).toEqual(['comply_controller_mode_gate']);
    // The optional phase fails, so the storyboard shows as untested 0/0.
    expect(stepTotals(result).passed).toBe(0);
  }, 60_000);

  it('sends the gate probe with the live-mode kit key under test_kit_auth and passes against a correct seller', async () => {
    const { result, seller } = await run(true);
    const probes = seller.seen.filter(s => s.scenario === 'force_creative_status');
    expect(probes.length).toBe(1);
    expect(probes[0].authorization).toBe(`Bearer ${LIVE_KEY}`);
    expect(result.storyboards_executed).toEqual(['comply_controller_mode_gate']);
    expect(stepTotals(result)).toEqual({ total: 1, passed: 1, failed: 0 });
    // The owner credential still authenticates discovery and the controller
    // probe; the live key carries only the gate probe (and its MCP handshake).
    const liveCalls = seller.seen.filter(s => s.authorization === `Bearer ${LIVE_KEY}` && s.tool !== undefined);
    expect(liveCalls.map(s => s.scenario)).toEqual(['force_creative_status']);
    expect(seller.seen.some(s => s.scenario === 'list_scenarios' && s.authorization === `Bearer ${OWNER_TOKEN}`)).toBe(true);
  }, 60_000);
});
