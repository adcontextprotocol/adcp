import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Agent, AgentHealth } from '../../src/types.js';

// adcp#9583: a correctly registered MCP agent that failed transiently
// (connection reset, timeout, 429/5xx) was reported as "No MCP endpoint at
// this URL" and shown offline until the next crawl. These tests run the real
// @adcp/sdk client and the real SDK safe fetch against a real local MCP
// server. Only the lowest network boundary, url-security's safeFetch, is
// replaced, so a test can inject transport failures and reach loopback.

const { safeFetchCalls, transport, sdkClients } = vi.hoisted(() => ({
  safeFetchCalls: [] as string[],
  // How safeFetch behaves while the probe is on attempt <= failingAttempts.
  transport: {
    failingAttempts: 0,
    failure: 'reset' as 'reset' | 'timeout' | 'refused' | 'policy' | 503 | 429 | 'retry-after-short' | 'retry-after-long',
    // Only requests whose URL matches fail; every request when unset.
    failsUrl: undefined as ((url: string) => boolean) | undefined,
  },
  // One AdCPClient is built per probe attempt.
  sdkClients: { count: 0 },
}));

vi.mock('@adcp/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@adcp/sdk')>();
  class CountingAdCPClient extends actual.AdCPClient {
    constructor(...args: ConstructorParameters<typeof actual.AdCPClient>) {
      super(...args);
      sdkClients.count += 1;
    }
  }
  return { ...actual, AdCPClient: CountingAdCPClient };
});

vi.mock('../../src/db/outbound-log-db.js', () => ({ logOutboundRequest: vi.fn() }));

vi.mock('../../src/utils/url-security.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/utils/url-security.js')>();
  return {
    ...actual,
    safeFetch: vi.fn(async (url: string, init: RequestInit & Record<string, unknown>) => {
      safeFetchCalls.push(url);
      if (sdkClients.count <= transport.failingAttempts && (transport.failsUrl?.(url) ?? true)) {
        switch (transport.failure) {
          case 'reset':
            throw Object.assign(new TypeError('fetch failed'), {
              cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
            });
          case 'refused':
            throw Object.assign(new TypeError('fetch failed'), {
              cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
            });
          case 'timeout':
            throw Object.assign(new TypeError('fetch failed'), {
              cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
            });
          case 'policy':
            throw new actual.NetworkPolicyRefusedError('Connection to private or internal address is blocked');
          case 429:
            return new Response('slow down', { status: 429, headers: { 'retry-after': '0' } });
          case 503:
            return new Response('unavailable', { status: 503 });
          case 'retry-after-short':
            return new Response('unavailable', { status: 503, headers: { 'retry-after': '0.05' } });
          case 'retry-after-long':
            return new Response('unavailable', { status: 503, headers: { 'retry-after': '30' } });
        }
      }
      // Loopback is reachable only because this test replaces safeFetch.
      return fetch(url, {
        method: init.method,
        headers: init.headers,
        body: init.body as BodyInit | undefined,
        signal: init.signal ?? undefined,
        redirect: 'manual',
      });
    }),
  };
});

import { HealthChecker, settleTransientHealth, TRANSIENT_ONLINE_GRACE_MS } from '../../src/health.js';

let mcpServer: Server;
let notMcpServer: Server;
let authServer: Server;
let mcpUrl: string;
let notMcpUrl: string;
let authUrl: string;
const openConnections: McpServer[] = [];

beforeAll(async () => {
  mcpServer = createServer(async (req, res) => {
    const mcp = new McpServer({ name: 'Healthy seller', version: '1.0.0' });
    for (const name of ['get_adcp_capabilities', 'get_products']) {
      mcp.registerTool(name, {}, async () => ({ content: [{ type: 'text' as const, text: '{}' }] }));
    }
    openConnections.push(mcp);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  notMcpServer = createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not here');
  });
  authServer = createServer((_req, res) => {
    res.writeHead(401, { 'www-authenticate': 'Bearer realm="health-test"', 'content-type': 'text/plain' });
    res.end('unauthorized');
  });
  await new Promise<void>(resolve => mcpServer.listen(0, '127.0.0.1', resolve));
  await new Promise<void>(resolve => notMcpServer.listen(0, '127.0.0.1', resolve));
  await new Promise<void>(resolve => authServer.listen(0, '127.0.0.1', resolve));
  mcpUrl = `http://127.0.0.1:${(mcpServer.address() as { port: number }).port}/mcp`;
  notMcpUrl = `http://127.0.0.1:${(notMcpServer.address() as { port: number }).port}/mcp`;
  authUrl = `http://127.0.0.1:${(authServer.address() as { port: number }).port}/mcp`;
});

afterAll(async () => {
  await Promise.all(openConnections.map(connection => connection.close()));
  await new Promise<void>(resolve => mcpServer.close(() => resolve()));
  await new Promise<void>(resolve => notMcpServer.close(() => resolve()));
  await new Promise<void>(resolve => authServer.close(() => resolve()));
});

beforeEach(() => {
  safeFetchCalls.length = 0;
  sdkClients.count = 0;
  transport.failingAttempts = 0;
  transport.failure = 'reset';
  transport.failsUrl = undefined;
  vi.restoreAllMocks();
});

const agentAt = (url: string): Agent => ({
  name: 'Test',
  url,
  type: 'sales',
  protocol: 'mcp',
  description: '',
  mcp_endpoint: url,
  contact: { name: '', email: '', website: '' },
  added_date: '2026-01-01',
});

// No real backoff in tests; the retry count is what is under test.
const checker = () => new HealthChecker(0, { transientRetryDelaysMs: [0, 0] });

describe('MCP health probe: transient transport failures (adcp#9583)', () => {
  it('probes a healthy agent once', async () => {
    const health = await checker().checkHealth(agentAt(mcpUrl));
    expect(health).toMatchObject({ online: true, tools_count: 2 });
    expect(sdkClients.count).toBe(1);
  });

  it.each(['reset', 'timeout', 'refused', 503, 'retry-after-short'] as const)(
    'retries after a %s on every candidate path and reports the agent online',
    async failure => {
      transport.failure = failure;
      transport.failingAttempts = 1;
      const health = await checker().checkHealth(agentAt(mcpUrl));
      expect(health).toMatchObject({ online: true, tools_count: 2 });
      expect(health.error).toBeUndefined();
      expect(sdkClients.count).toBe(2);
    },
  );

  it.each([
    ['reset', /connection error \(ECONNRESET\)/],
    ['timeout', /timed out \(UND_ERR_CONNECT_TIMEOUT\)/],
    [503, /HTTP 503/],
  ] as const)('reports a persistent %s as transient, not as a missing MCP endpoint', async (failure, detail) => {
    transport.failure = failure;
    transport.failingAttempts = Infinity;
    const health = await checker().checkHealth(agentAt(mcpUrl));
    expect(health.online).toBe(false);
    expect(health.error_kind).toBe('transient');
    expect(health.error).toMatch(detail);
    expect(health.error).toMatch(/on 3 attempts/);
    expect(health.error).not.toMatch(/No MCP endpoint|check the registered URL/i);
    expect(sdkClients.count).toBe(3);
  });

  it('without the classification, the SDK reports the same failure as a missing endpoint', async () => {
    // Pins the root cause: the SDK's endpoint discovery folds a transient
    // transport error into its generic discovery failure.
    transport.failingAttempts = Infinity;
    const { AdCPClient } = await import('@adcp/sdk');
    const { withSdkSafeTransport } = await import('../../src/utils/sdk-safe-fetch.js');
    const client = new AdCPClient(
      [{ id: 'probe', name: 'Probe', agent_uri: mcpUrl, protocol: 'mcp' }],
      withSdkSafeTransport({}),
    ).agent('probe');
    await expect(client.getAgentInfo()).rejects.toThrow(/Failed to discover MCP endpoint/);
  });

  it('still reports a reachable non-MCP URL as wrong_path without retrying', async () => {
    const health = await checker().checkHealth(agentAt(notMcpUrl));
    expect(health.online).toBe(false);
    expect(health.error_kind).toBe('wrong_path');
    expect(health.error).toMatch(/No MCP endpoint at this URL/);
    expect(sdkClients.count).toBe(1);
  });

  it('never retries a network policy refusal and keeps every request on safeFetch', async () => {
    transport.failure = 'policy';
    transport.failingAttempts = Infinity;
    const health = await checker().checkHealth(agentAt(mcpUrl));
    expect(health.online).toBe(false);
    expect(health.error_kind).not.toBe('transient');
    expect(sdkClients.count).toBe(1);
    expect(safeFetchCalls.length).toBeGreaterThan(0);
    expect(safeFetchCalls.every(url => url.startsWith(mcpUrl))).toBe(true);
  });

  it.each([
    [429, /rate limited \(HTTP 429\) on 1 attempt\./],
    ['retry-after-long', /HTTP 503 on 1 attempt\./],
  ] as const)('does not retry an agent that asks us to back off (%s)', async (failure, message) => {
    transport.failure = failure;
    transport.failingAttempts = Infinity;
    const health = await checker().checkHealth(agentAt(mcpUrl));
    expect(health).toMatchObject({ online: false, error_kind: 'transient' });
    expect(health.error).toMatch(message);
    expect(sdkClients.count).toBe(1);
  });

  it('starts no retry once the retry budget is spent', async () => {
    transport.failingAttempts = Infinity;
    const health = await new HealthChecker(0, { transientRetryDelaysMs: [0, 0], transientRetryBudgetMs: 0 })
      .checkHealth(agentAt(mcpUrl));
    expect(health.error_kind).toBe('transient');
    expect(sdkClients.count).toBe(1);
  });

  it('does not retry a credential challenge seen alongside a transient failure', async () => {
    transport.failingAttempts = Infinity;
    transport.failure = 503;
    transport.failsUrl = url => url.endsWith('/mcp/');
    const health = await checker().checkHealth(agentAt(authUrl));
    expect(health).toMatchObject({ online: false, error_kind: 'auth_required' });
    expect(sdkClients.count).toBe(1);
  });

  it('caches a transient failure for a minute only', async () => {
    transport.failingAttempts = Infinity;
    const shared = new HealthChecker(15, { transientRetryDelaysMs: [] });
    expect((await shared.checkHealth(agentAt(mcpUrl))).error_kind).toBe('transient');
    transport.failingAttempts = 0;
    sdkClients.count = 0;
    expect((await shared.checkHealth(agentAt(mcpUrl))).error_kind).toBe('transient');
    expect(sdkClients.count).toBe(0);
    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 61_000);
    expect(await shared.checkHealth(agentAt(mcpUrl))).toMatchObject({ online: true, tools_count: 2 });
    expect(sdkClients.count).toBe(1);
  });
});

describe('settleTransientHealth', () => {
  const now = new Date('2026-12-17T12:00:00Z');
  const transientFailure: AgentHealth = {
    online: false,
    checked_at: now.toISOString(),
    error: 'Agent was temporarily unavailable during the health check: HTTP 503 on 3 attempts.',
    error_kind: 'transient',
    error_detail: 'HTTP 503; Failed to discover MCP endpoint',
  };
  const confirmedAt = new Date(now.getTime() - 6 * 60 * 60 * 1000);
  const previousOnline = {
    online: true,
    checked_at: confirmedAt,
    response_time_ms: 120,
    tools_count: 7,
    resources_count: 0,
  };

  it('keeps a recently confirmed agent online with its last confirmed check', () => {
    expect(settleTransientHealth(transientFailure, previousOnline, now)).toEqual({
      online: true,
      checked_at: confirmedAt.toISOString(),
      response_time_ms: 120,
      tools_count: 7,
      resources_count: 0,
      error: `Last health check failed transiently; showing the last confirmed status. ${transientFailure.error}`,
      error_kind: 'transient',
      error_detail: transientFailure.error_detail,
    });
  });

  it('takes the agent offline once the last confirmation is older than the grace window', () => {
    const stale = { ...previousOnline, checked_at: new Date(now.getTime() - TRANSIENT_ONLINE_GRACE_MS - 1) };
    expect(settleTransientHealth(transientFailure, stale, now)).toBe(transientFailure);
  });

  it('does not invent an online status for an agent that was not online', () => {
    expect(settleTransientHealth(transientFailure, { ...previousOnline, online: false }, now)).toBe(transientFailure);
    expect(settleTransientHealth(transientFailure, undefined, now)).toBe(transientFailure);
  });

  it('passes definitive failures through unchanged', () => {
    const wrongPath: AgentHealth = { ...transientFailure, error_kind: 'wrong_path' };
    expect(settleTransientHealth(wrongPath, previousOnline, now)).toBe(wrongPath);
  });
});
