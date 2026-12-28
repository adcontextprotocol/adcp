/**
 * The discovery documents (`/.well-known/adagents.json`, `/.well-known/brand.json`)
 * may list only agent URLs the training agent actually serves on the host that
 * served the document.
 *
 * Production serves one router at two places (see `server/src/http.ts`):
 * under `/api/training-agent` on every host, and at the root of the training
 * agent hostname. `BASE_URL` is the apex. Building the URLs from `BASE_URL`
 * plus the mount path made the test-agent host advertise
 * `https://agenticadvertising.org/sales/mcp`, which was never served; the
 * registry crawler picked those URLs up from the live file.
 *
 * The app below mirrors that mounting, and every advertised URL is POSTed back
 * to it, unauthenticated, under the same Host: a mounted route answers 401,
 * an unmounted one falls through to Express's 404.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Express, NextFunction, Request, Response } from 'express';
import request from 'supertest';

process.env.PUBLIC_TEST_AGENT_TOKEN = 'discovery-urls-test-public-token';

import { TRAINING_AGENT_HOSTNAME, TRAINING_AGENT_HOSTNAMES } from '../../src/training-agent/config.js';
import { stopSessionCleanup } from '../../src/training-agent/state.js';

const APEX_HOST = 'agenticadvertising.org';
const APEX_BASE_URL = `https://${APEX_HOST}`;
const TRAINING_MOUNT = '/api/training-agent';
const SPOOFED_HOST = 'attacker.example';

let app: Express;

beforeAll(async () => {
  const { createTrainingAgentRouter } = await import('../../src/training-agent/index.js');
  const router = createTrainingAgentRouter({ disableRateLimit: true });
  app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ verify: (req, _res, body) => {
    (req as unknown as { rawBody: string }).rawBody = body.toString('utf8');
  } }));
  app.use(TRAINING_MOUNT, router);
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (TRAINING_AGENT_HOSTNAMES.has(req.hostname)) return router(req, res, next);
    next();
  });
  stopSessionCleanup();
}, 60_000);

afterEach(() => {
  vi.unstubAllEnvs();
});

function adagentsUrls(body: Record<string, any>): string[] {
  return [
    ...(body.authorized_agents as Array<{ url: string }>).map(entry => entry.url),
    ...(body._training_agent_tenants as Array<{ url: string }>).map(entry => entry.url),
  ];
}

function brandUrls(body: Record<string, any>): string[] {
  return [
    ...(body.house.agents as Array<{ url: string }>).map(entry => entry.url),
    ...(body.brands as Array<{ url: string; agents: Array<{ url: string }> }>)
      .flatMap(brand => [...brand.agents.map(entry => entry.url)]),
  ];
}

async function fetchDoc(host: string, path: string, headers: Record<string, string> = {}) {
  const res = await request(app).get(path).set('Host', host).set(headers);
  expect(res.status, `${host}${path}`).toBe(200);
  return res.body as Record<string, any>;
}

/** POST the URL's path back to the app under the URL's own host. */
async function expectServed(url: string): Promise<void> {
  const parsed = new URL(url);
  const res = await request(app)
    .post(parsed.pathname)
    .set('Host', parsed.host)
    .set('Accept', 'application/json, text/event-stream')
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  expect(res.status, `${url} is not served (got ${res.status})`).toBe(401);
}

describe.each([
  { label: 'BASE_URL set to the apex (production)', baseUrl: APEX_BASE_URL },
  { label: 'BASE_URL unset (local dev)', baseUrl: undefined },
])('training agent discovery URLs, $label', ({ baseUrl }) => {
  const stub = () => {
    if (baseUrl) vi.stubEnv('BASE_URL', baseUrl);
    else vi.stubEnv('BASE_URL', '');
  };

  it('adagents.json on the training agent host lists that host\'s root-mounted MCP routes', async () => {
    stub();
    const body = await fetchDoc(TRAINING_AGENT_HOSTNAME, '/.well-known/adagents.json');
    const urls = adagentsUrls(body);
    expect(urls).toContain(`https://${TRAINING_AGENT_HOSTNAME}/sales/mcp`);
    expect(urls).toContain(`https://${TRAINING_AGENT_HOSTNAME}/signals/mcp`);
    for (const url of urls) {
      expect(new URL(url).origin).toBe(`https://${TRAINING_AGENT_HOSTNAME}`);
      await expectServed(url);
    }
  });

  it('adagents.json on the training agent host under /api/training-agent lists that mount', async () => {
    stub();
    const body = await fetchDoc(TRAINING_AGENT_HOSTNAME, `${TRAINING_MOUNT}/.well-known/adagents.json`);
    for (const url of adagentsUrls(body)) {
      expect(url.startsWith(`https://${TRAINING_AGENT_HOSTNAME}${TRAINING_MOUNT}/`), url).toBe(true);
      await expectServed(url);
    }
  });

  it('brand.json on the training agent host lists that host\'s root-mounted MCP routes', async () => {
    stub();
    const body = await fetchDoc(TRAINING_AGENT_HOSTNAME, '/.well-known/brand.json');
    expect(body.brands[0].url).toBe(`https://${TRAINING_AGENT_HOSTNAME}`);
    for (const url of brandUrls(body)) {
      expect(new URL(url).origin).toBe(`https://${TRAINING_AGENT_HOSTNAME}`);
      await expectServed(url);
    }
  });
});

describe('training agent discovery URLs on the apex mount', () => {
  it('adagents.json under /api/training-agent lists the apex mount from BASE_URL', async () => {
    vi.stubEnv('BASE_URL', APEX_BASE_URL);
    const body = await fetchDoc(APEX_HOST, `${TRAINING_MOUNT}/.well-known/adagents.json`);
    const urls = adagentsUrls(body);
    expect(urls).toContain(`${APEX_BASE_URL}${TRAINING_MOUNT}/sales/mcp`);
    expect(urls).toContain(`${APEX_BASE_URL}${TRAINING_MOUNT}/signals/mcp`);
    for (const url of urls) {
      expect(url.startsWith(`${APEX_BASE_URL}${TRAINING_MOUNT}/`), url).toBe(true);
      await expectServed(url);
    }
  });

  it('brand.json under /api/training-agent lists the apex mount from BASE_URL', async () => {
    vi.stubEnv('BASE_URL', APEX_BASE_URL);
    const body = await fetchDoc(APEX_HOST, `${TRAINING_MOUNT}/.well-known/brand.json`);
    for (const url of brandUrls(body)) {
      expect(url.startsWith(`${APEX_BASE_URL}${TRAINING_MOUNT}/`), url).toBe(true);
      await expectServed(url);
    }
  });

  it.each([
    { label: 'Host', headers: {}, host: SPOOFED_HOST },
    { label: 'X-Forwarded-Host', headers: { 'X-Forwarded-Host': SPOOFED_HOST }, host: APEX_HOST },
  ])('a spoofed $label is never echoed into the agent URLs', async ({ headers, host }) => {
    vi.stubEnv('BASE_URL', APEX_BASE_URL);
    for (const doc of ['adagents.json', 'brand.json']) {
      const res = await request(app).get(`${TRAINING_MOUNT}/.well-known/${doc}`).set('Host', host).set(headers);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain(SPOOFED_HOST);
      expect(res.headers.vary).toContain('Host');
    }
  });

  it('the training agent root mount is not reachable on a host outside the allowlist', async () => {
    const res = await request(app).get('/.well-known/adagents.json').set('Host', APEX_HOST);
    expect(res.status).toBe(404);
  });
});
