/**
 * The `auth_token` create_property_list issues is a read-only reference
 * credential (docs/governance/property/tasks/property_lists.mdx, "Resolving
 * a property list reference"). The governance tenant must accept it in place
 * of normal authentication, with no `account` argument, for get_property_list
 * on that one list and its continuation pages, and nothing else.
 *
 * The property_list_reference_resolution storyboard grades this over MCP; it
 * failed on every run from @adcp/sdk 16 (#8355) until the tenant accepted the
 * token.
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const PUBLIC_TOKEN = 'test-token-property-list-reference';

vi.hoisted(() => {
  process.env.PUBLIC_TEST_AGENT_TOKEN = 'test-token-property-list-reference';
});

import { clearSessions, stopSessionCleanup } from '../../src/training-agent/state.js';
import { clearAccountStore } from '../../src/training-agent/account-handlers.js';

const ACCOUNT = {
  brand: { domain: 'acmeoutdoor.example' },
  operator: 'pinnacle-agency.example',
  sandbox: true,
};
const SHARED_IDENTIFIERS = [
  { type: 'domain', value: 'news.publisher.example' },
  { type: 'domain', value: 'sports.publisher.example' },
  { type: 'domain', value: 'video.publisher.example' },
];

let base = '';
let close: () => Promise<void> = async () => {};

beforeAll(async () => {
  const { createTrainingAgentRouter } = await import('../../src/training-agent/index.js');
  const app = express();
  app.use(express.json({
    limit: '5mb',
    verify: (req, _res, buf) => {
      (req as unknown as { rawBody: string }).rawBody = buf.toString('utf8');
    },
  }));
  app.use('/api/training-agent', createTrainingAgentRouter({ disableRateLimit: true }));
  const srv = http.createServer(app);
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api/training-agent`;
  close = () => new Promise(resolve => srv.close(() => resolve()));
});

afterAll(async () => {
  stopSessionCleanup();
  await close();
});

afterEach(() => {
  clearSessions();
  clearAccountStore();
});

const governanceMcp = () => `${base}/governance/mcp`;

let rpcId = 0;
async function rpc(url: string, token: string, body: Record<string, unknown>) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, ...body }),
  });
  const text = await response.text();
  let json: Record<string, unknown> | undefined;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = undefined;
  }
  return { status: response.status, json, headers: response.headers };
}

async function callTool(token: string, name: string, args: Record<string, unknown>, url = governanceMcp()) {
  const { status, json, headers } = await rpc(url, token, { method: 'tools/call', params: { name, arguments: args } });
  const result = json?.result as { structuredContent?: Record<string, unknown> } | undefined;
  const structured = result?.structuredContent ?? {};
  const error = (structured.adcp_error ?? (Array.isArray(structured.errors) ? structured.errors[0] : undefined)) as
    | { code?: string }
    | undefined;
  return { status, json, headers, structured, error };
}

async function createList(name: string, identifiers: Array<{ type: string; value: string }>) {
  const created = await callTool(PUBLIC_TOKEN, 'create_property_list', {
    account: ACCOUNT,
    name,
    base_properties: [{ selection_type: 'identifiers', identifiers }],
    idempotency_key: randomUUID(),
  });
  expect(created.error, JSON.stringify(created.json)).toBeUndefined();
  const listId = (created.structured.list as { list_id: string }).list_id;
  const token = created.structured.auth_token as string;
  expect(typeof token).toBe('string');
  return { listId, token };
}

async function readPage(token: string, listId: string, cursor?: string) {
  return callTool(token, 'get_property_list', {
    list_id: listId,
    resolve: true,
    pagination: { max_results: 2, ...(cursor && { cursor }) },
  });
}

describe('property list reference credentials', () => {
  it('resolves its own list over MCP with no account, across continuation pages', async () => {
    const { listId, token } = await createList('Shared reference list', SHARED_IDENTIFIERS);

    const init = await rpc(governanceMcp(), token, {
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'receiver', version: '1.0.0' } },
    });
    expect(init.status, JSON.stringify(init.json)).toBe(200);

    const first = await readPage(token, listId);
    expect(first.error, JSON.stringify(first.json)).toBeUndefined();
    expect((first.structured.list as { list_id: string }).list_id).toBe(listId);
    expect(first.structured.identifiers).toHaveLength(2);
    const firstPagination = first.structured.pagination as { has_more: boolean; cursor?: string; total_count: number };
    expect(firstPagination).toMatchObject({ has_more: true, total_count: 3 });
    expect(typeof firstPagination.cursor).toBe('string');

    const second = await readPage(token, listId, firstPagination.cursor);
    expect(second.error, JSON.stringify(second.json)).toBeUndefined();
    expect(second.structured.identifiers).toHaveLength(1);
    expect(second.structured.pagination).toEqual({ has_more: false, total_count: 3 });

    expect([
      ...(first.structured.identifiers as unknown[]),
      ...(second.structured.identifiers as unknown[]),
    ]).toEqual(SHARED_IDENTIFIERS);
  });

  it('cannot read another list, even one in the same account', async () => {
    const other = await createList('Unshared control list', [{ type: 'domain', value: 'control.publisher.example' }]);
    const { token } = await createList('Shared reference list', SHARED_IDENTIFIERS);

    const crossList = await readPage(token, other.listId);
    expect(crossList.error?.code, JSON.stringify(crossList.json)).toBe('REFERENCE_NOT_FOUND');
    expect(JSON.stringify(crossList.json)).not.toContain('control.publisher.example');
  });

  it('is refused for mutations, enumeration, and every other tool', async () => {
    const { listId, token } = await createList('Shared reference list', SHARED_IDENTIFIERS);

    for (const [name, args] of [
      ['update_property_list', { list_id: listId, name: 'renamed', idempotency_key: randomUUID() }],
      ['delete_property_list', { list_id: listId, idempotency_key: randomUUID() }],
      ['list_property_lists', {}],
      ['create_property_list', { account: ACCOUNT, name: 'x', idempotency_key: randomUUID() }],
      ['get_adcp_capabilities', {}],
    ] as const) {
      const refused = await callTool(token, name, args);
      expect(refused.status, name).toBe(403);
      expect(refused.json, name).toMatchObject({ error: 'insufficient_scope' });
      expect(refused.headers.get('www-authenticate'), name).toContain('insufficient_scope');
    }
    const batch = await fetch(governanceMcp(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_property_list', arguments: { list_id: listId } } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'update_property_list', arguments: { list_id: listId, name: 'x' } } },
      ]),
    });
    expect(batch.status).toBe(403);

    // The owner still sees the list unchanged.
    const owner = await callTool(PUBLIC_TOKEN, 'get_property_list', { account: ACCOUNT, list_id: listId });
    expect((owner.structured.list as { name: string }).name).toBe('Shared reference list');
    expect(owner.structured.identifiers).toEqual(SHARED_IDENTIFIERS);
    expect(owner.structured.pagination).toBeUndefined();
  });

  it('authenticates only on the governance tenant', async () => {
    const { listId, token } = await createList('Shared reference list', SHARED_IDENTIFIERS);
    const elsewhere = await callTool(token, 'get_property_list', { list_id: listId }, `${base}/sales/mcp`);
    expect(elsewhere.status).toBe(401);
  });

  it('rejects tampered, forged, and revoked tokens', async () => {
    const other = await createList('Unshared control list', [{ type: 'domain', value: 'control.publisher.example' }]);
    const { listId, token } = await createList('Shared reference list', SHARED_IDENTIFIERS);
    const [locator, secret] = token.slice('pat_sandbox.v1.'.length).split('.');

    const tampered = `pat_sandbox.v1.${locator}.${secret.slice(0, -2)}${secret.endsWith('AA') ? 'BB' : 'AA'}`;
    expect((await readPage(tampered, listId)).status).toBe(401);

    // A locator rewritten to name another list in the same session does not
    // carry that list's token.
    const claims = JSON.parse(Buffer.from(locator, 'base64url').toString('utf8')) as Record<string, unknown>;
    const forgedLocator = Buffer.from(JSON.stringify({ ...claims, l: other.listId })).toString('base64url');
    expect((await readPage(`pat_sandbox.v1.${forgedLocator}.${secret}`, other.listId)).status).toBe(401);

    expect((await readPage(`pat_sandbox.v1.${locator}`, listId)).status).toBe(401);

    const deleted = await callTool(PUBLIC_TOKEN, 'delete_property_list', {
      account: ACCOUNT,
      list_id: listId,
      idempotency_key: randomUUID(),
    });
    expect(deleted.error, JSON.stringify(deleted.json)).toBeUndefined();
    expect((await readPage(token, listId)).status).toBe(401);
  });

  it('rejects a malformed continuation cursor', async () => {
    const { listId, token } = await createList('Shared reference list', SHARED_IDENTIFIERS);
    const bad = await readPage(token, listId, 'not-a-cursor');
    expect(bad.error?.code, JSON.stringify(bad.json)).toBe('INVALID_REQUEST');
  });
});
