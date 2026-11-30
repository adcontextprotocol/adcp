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
 *
 * The token is opaque; the tenant finds the list through a SHA-256-keyed
 * index in the session store, and a token resolves only while it equals the
 * token stored on its list.
 */
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import express from 'express';
import { InMemoryStateStore } from '@adcp/sdk/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const PUBLIC_TOKEN = 'test-token-property-list-reference';

vi.hoisted(() => {
  process.env.PUBLIC_TEST_AGENT_TOKEN = 'test-token-property-list-reference';
});

import {
  clearSession,
  clearSessions,
  propertyListReferenceTokenHash,
  putPropertyListReferenceIndex,
  setStateStore,
  stopSessionCleanup,
} from '../../src/training-agent/state.js';
import { clearAccountStore } from '../../src/training-agent/account-handlers.js';

const INDEX_COLLECTION = 'training_property_list_references';
const ACCOUNT = {
  brand: { domain: 'acmeoutdoor.example' },
  operator: 'pinnacle-agency.example',
  sandbox: true,
};
const OTHER_ACCOUNT = {
  brand: { domain: 'novaharbor.example' },
  operator: 'pinnacle-agency.example',
  sandbox: true,
};
const SHARED_IDENTIFIERS = [
  { type: 'domain', value: 'news.publisher.example' },
  { type: 'domain', value: 'sports.publisher.example' },
  { type: 'domain', value: 'video.publisher.example' },
];
const TOKEN_FORMAT = /^pat_sandbox\.v2\.[A-Za-z0-9_-]{43}$/;

const store = new InMemoryStateStore();
let base = '';
let close: () => Promise<void> = async () => {};

beforeAll(async () => {
  setStateStore(store);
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
  setStateStore(null);
  await close();
});

afterEach(async () => {
  await clearSessions();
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

async function createList(
  name: string,
  identifiers: Array<{ type: string; value: string }>,
  account: Record<string, unknown> = ACCOUNT,
) {
  const created = await callTool(PUBLIC_TOKEN, 'create_property_list', {
    account,
    name,
    base_properties: [{ selection_type: 'identifiers', identifiers }],
    idempotency_key: randomUUID(),
  });
  expect(created.error, JSON.stringify(created.json)).toBeUndefined();
  const listId = (created.structured.list as { list_id: string }).list_id;
  const token = created.structured.auth_token as string;
  expect(token).toMatch(TOKEN_FORMAT);
  return { listId, token };
}

async function indexRow(token: string) {
  return store.get<{ session_key: string; list_id: string }>(INDEX_COLLECTION, propertyListReferenceTokenHash(token));
}

async function readPage(token: string, listId: string, cursor?: string) {
  return callTool(token, 'get_property_list', {
    list_id: listId,
    resolve: true,
    pagination: { max_results: 2, ...(cursor && { cursor }) },
  });
}

function freshToken(): string {
  return `pat_sandbox.v2.${randomBytes(32).toString('base64url')}`;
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

  it('issues an opaque token that names no session, account, brand, operator, or list', async () => {
    const accountIdAccount = { account_id: 'acct_reference_token_opacity' };
    for (const account of [ACCOUNT, accountIdAccount]) {
      const { listId, token } = await createList('Opaque token list', SHARED_IDENTIFIERS, account);
      const row = await indexRow(token);
      expect(row?.list_id).toBe(listId);
      const sessionKey = row!.session_key;
      const decoded = Buffer.from(token.slice('pat_sandbox.v2.'.length), 'base64url').toString('latin1');
      for (const identifying of [
        sessionKey,
        listId,
        'acmeoutdoor.example',
        'pinnacle-agency.example',
        'acct_reference_token_opacity',
        PUBLIC_TOKEN,
      ]) {
        expect(token, identifying).not.toContain(identifying);
        expect(decoded, identifying).not.toContain(identifying);
      }
      // The index is keyed by the token's hash and never stores the token.
      expect(await store.get(INDEX_COLLECTION, token)).toBeNull();
      expect(JSON.stringify(row)).not.toContain(token);
    }
  });

  it('cannot read another list, even one in the same account', async () => {
    const other = await createList('Unshared control list', [{ type: 'domain', value: 'control.publisher.example' }]);
    const { token } = await createList('Shared reference list', SHARED_IDENTIFIERS);

    const crossList = await readPage(token, other.listId);
    expect(crossList.error?.code, JSON.stringify(crossList.json)).toBe('REFERENCE_NOT_FOUND');
    expect(JSON.stringify(crossList.json)).not.toContain('control.publisher.example');
  });

  it("cannot reach another session's list, even through a forged index row", async () => {
    const foreign = await createList(
      'Foreign list',
      [{ type: 'domain', value: 'foreign.publisher.example' }],
      OTHER_ACCOUNT,
    );
    const { token } = await createList('Shared reference list', SHARED_IDENTIFIERS);
    expect((await indexRow(foreign.token))?.session_key).not.toBe((await indexRow(token))?.session_key);

    // The token reads only its own list in its own session.
    const crossSession = await readPage(token, foreign.listId);
    expect(crossSession.error?.code, JSON.stringify(crossSession.json)).toBe('REFERENCE_NOT_FOUND');
    expect(JSON.stringify(crossSession.json)).not.toContain('foreign.publisher.example');

    // Re-pointing this token's index row at the foreign list does not help:
    // the token is not the token stored on that list.
    const foreignRow = await indexRow(foreign.token);
    await putPropertyListReferenceIndex(propertyListReferenceTokenHash(token), {
      sessionKey: foreignRow!.session_key,
      listId: foreign.listId,
    });
    expect((await readPage(token, foreign.listId)).status).toBe(401);
    // The foreign list's own token still works.
    expect((await readPage(foreign.token, foreign.listId)).error).toBeUndefined();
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

    // The owner still sees the list unchanged, with no pagination unless asked.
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

  it('rejects tampered, unindexed, and earlier-format tokens', async () => {
    const { listId, token } = await createList('Shared reference list', SHARED_IDENTIFIERS);
    const body = token.slice('pat_sandbox.v2.'.length);

    const tampered = `pat_sandbox.v2.${body.slice(0, -1)}${body.endsWith('A') ? 'B' : 'A'}`;
    expect((await readPage(tampered, listId)).status).toBe(401);
    expect((await readPage(freshToken(), listId)).status).toBe(401);
    expect((await readPage(`${token}A`, listId)).status).toBe(401);
    expect((await readPage(body, listId)).status).toBe(401);

    // The earlier self-locating format (never released) names the real
    // session and list, and still authenticates nothing.
    const row = await indexRow(token);
    const v1Locator = Buffer.from(JSON.stringify({ v: 1, s: row!.session_key, l: listId })).toString('base64url');
    expect((await readPage(`pat_sandbox.v1.${v1Locator}.${body}`, listId)).status).toBe(401);
    expect((await readPage(`pat_sandbox_${listId}_${'0'.repeat(24)}`, listId)).status).toBe(401);
  });

  it('never resolves an orphaned index row', async () => {
    const { listId, token } = await createList('Shared reference list', SHARED_IDENTIFIERS);
    const row = await indexRow(token);

    // A row naming the real list, but for a token the list does not hold.
    const notTheListsToken = freshToken();
    await putPropertyListReferenceIndex(propertyListReferenceTokenHash(notTheListsToken), {
      sessionKey: row!.session_key,
      listId,
    });
    expect((await readPage(notTheListsToken, listId)).status).toBe(401);

    // A row naming a session that does not exist.
    const missingSession = freshToken();
    await putPropertyListReferenceIndex(propertyListReferenceTokenHash(missingSession), {
      sessionKey: 'open:no-such-session.example',
      listId,
    });
    expect((await readPage(missingSession, listId)).status).toBe(401);

    // The real token is unaffected.
    expect((await readPage(token, listId)).error).toBeUndefined();
  });

  it('is revoked when the list is deleted, and its index row removed', async () => {
    const { listId, token } = await createList('Shared reference list', SHARED_IDENTIFIERS);
    const row = await indexRow(token);
    expect(row).not.toBeNull();

    const deleted = await callTool(PUBLIC_TOKEN, 'delete_property_list', {
      account: ACCOUNT,
      list_id: listId,
      idempotency_key: randomUUID(),
    });
    expect(deleted.error, JSON.stringify(deleted.json)).toBeUndefined();
    expect(await indexRow(token)).toBeNull();
    expect((await readPage(token, listId)).status).toBe(401);

    // Even if the row came back (a race with a concurrent create), the list is gone.
    await putPropertyListReferenceIndex(propertyListReferenceTokenHash(token), {
      sessionKey: row!.session_key,
      listId,
    });
    expect((await readPage(token, listId)).status).toBe(401);
  });

  it('is revoked when its session is reset, and its index row removed', async () => {
    const { listId, token } = await createList('Shared reference list', SHARED_IDENTIFIERS);
    const other = await createList('Second list', [{ type: 'domain', value: 'second.publisher.example' }]);
    const foreign = await createList('Foreign list', [{ type: 'domain', value: 'foreign.publisher.example' }], OTHER_ACCOUNT);
    const row = await indexRow(token);

    // clearSession is the reset primitive (comply_test_controller reset_state).
    await clearSession(row!.session_key);
    expect(await indexRow(token)).toBeNull();
    expect(await indexRow(other.token)).toBeNull();
    expect((await readPage(token, listId)).status).toBe(401);
    expect((await readPage(other.token, other.listId)).status).toBe(401);

    // Another session's token survives.
    expect(await indexRow(foreign.token)).not.toBeNull();
    expect((await readPage(foreign.token, foreign.listId)).error).toBeUndefined();
  });

  it('rejects a malformed continuation cursor', async () => {
    const { listId, token } = await createList('Shared reference list', SHARED_IDENTIFIERS);
    const bad = await readPage(token, listId, 'not-a-cursor');
    expect(bad.error?.code, JSON.stringify(bad.json)).toBe('INVALID_REQUEST');
  });
});
