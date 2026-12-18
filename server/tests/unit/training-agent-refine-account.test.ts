/**
 * refine_proposals `account` (#9533) on the training agent's /sales tenant.
 *
 * A source proposal issued for a different account than the one the request
 * names returns `unable` / `source_unavailable`. finalize batches are
 * all-or-none (`batch_aborted` siblings); revise entries are independent.
 * A request without `account` behaves as before.
 */

import http from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearSessions, stopSessionCleanup } from '../../src/training-agent/state.js';
import { clearAccountStore } from '../../src/training-agent/account-handlers.js';
import { TRAINING_AGENT_CURRENT_ADCP_VERSION } from '../../src/training-agent/types.js';

process.env.PUBLIC_TEST_AGENT_TOKEN = 'refine-account-token';
const TOKEN = 'refine-account-token';

type Json = Record<string, any>;

describe('refine_proposals account', () => {
  let server: http.Server;
  let url: string;
  let rpcId = 1;
  let keyCount = 0;

  const key = (label: string) => `refine-account-${label}-${(keyCount += 1).toString().padStart(4, '0')}`;
  const buyer = (name: string) => ({ brand: { domain: `${name}.example` }, operator: `${name}.example`, sandbox: true });
  const BUYER_A = buyer('refine-buyer-a');
  const BUYER_B = buyer('refine-buyer-b');
  let ID_A: Json;
  let ID_B: Json;

  async function call(name: string, args: Json): Promise<Json> {
    rpcId += 1;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: rpcId,
        method: 'tools/call',
        params: { name, arguments: { adcp_version: TRAINING_AGENT_CURRENT_ADCP_VERSION, ...args } },
      }),
    });
    const raw = await response.json() as Json;
    return (raw.result?.structuredContent ?? {}) as Json;
  }

  async function draftFor(account: Json): Promise<string> {
    const structured = await call('request_proposals', {
      account,
      // The account_id form carries no brand, so request_proposals takes it top-level.
      ...(account.account_id && { brand: { domain: account === ID_A ? 'refine-buyer-a.example' : 'refine-buyer-b.example' } }),
      brief: 'Search campaign for the spring launch',
      criteria: { product_ids: ['beacon_search_standard'] },
      idempotency_key: key('draft'),
    });
    expect(structured.outcome, JSON.stringify(structured).slice(0, 400)).toBe('proposed');
    return structured.proposals[0].proposal_id;
  }

  const refine = (refinements: Json[], account?: Json) => call('refine_proposals', {
    idempotency_key: key('refine'),
    ...(account && { account }),
    refinements,
  });
  const outcomes = (structured: Json) => (structured.results ?? [])
    .map((result: Json) => [result.outcome, result.reason_code ?? null]);

  beforeAll(async () => {
    clearSessions();
    clearAccountStore();
    const { createTrainingAgentRouter } = await import('../../src/training-agent/index.js');
    const app = express();
    app.use(express.json({
      limit: '5mb',
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody: string }).rawBody = buf.toString('utf8');
      },
    }));
    app.use('/api/training-agent', createTrainingAgentRouter({ disableRateLimit: true }));
    server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    url = `http://127.0.0.1:${address.port}/api/training-agent/sales/mcp`;
    for (const account of [BUYER_A, BUYER_B]) {
      await call('sync_accounts', {
        accounts: [{ ...account, billing: 'operator', payment_terms: 'net_30' }],
        idempotency_key: key('provision'),
      });
    }
    const accounts = (await call('list_accounts', {})).accounts as Json[];
    const idFor = (domain: string) => ({ account_id: accounts.find(entry => entry.brand?.domain === domain)!.account_id });
    ID_A = idFor('refine-buyer-a.example');
    ID_B = idFor('refine-buyer-b.example');
  }, 60_000);

  afterAll(async () => {
    clearSessions();
    clearAccountStore();
    stopSessionCleanup();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it('finalizes without account, as before', async () => {
    const draft = await draftFor(BUYER_A);
    expect(outcomes(await refine([{ proposal_id: draft, action: 'finalize' }]))).toEqual([['finalized', null]]);
  });

  it('finalizes when the account is the one the proposal was issued for', async () => {
    const byKey = await draftFor(BUYER_A);
    expect(outcomes(await refine([{ proposal_id: byKey, action: 'finalize' }], BUYER_A))).toEqual([['finalized', null]]);
    const byId = await draftFor(ID_A);
    expect(outcomes(await refine([{ proposal_id: byId, action: 'finalize' }], ID_A))).toEqual([['finalized', null]]);
  });

  it('returns source_unavailable for a proposal issued for another account, and holds nothing', async () => {
    const byKey = await draftFor(BUYER_A);
    expect(outcomes(await refine([{ proposal_id: byKey, action: 'finalize' }], BUYER_B)))
      .toEqual([['unable', 'source_unavailable']]);
    const byId = await draftFor(ID_A);
    expect(outcomes(await refine([{ proposal_id: byId, action: 'finalize' }], ID_B)))
      .toEqual([['unable', 'source_unavailable']]);
    // The rejected draft is untouched: its own account can still finalize it.
    expect(outcomes(await refine([{ proposal_id: byId, action: 'finalize' }], ID_A))).toEqual([['finalized', null]]);
  });

  it('aborts the rest of a finalize batch that names a foreign source', async () => {
    const mine = await draftFor(ID_B);
    const theirs = await draftFor(ID_A);
    const structured = await refine([
      { proposal_id: mine, action: 'finalize' },
      { proposal_id: theirs, action: 'finalize' },
    ], ID_B);
    expect(outcomes(structured)).toEqual([['unable', 'batch_aborted'], ['unable', 'source_unavailable']]);
    expect(structured.results.map((result: Json) => result.source_proposal_id)).toEqual([mine, theirs]);
  });

  it('revises the other entries of a revise batch that names a foreign source', async () => {
    const mine = await draftFor(ID_B);
    const theirs = await draftFor(ID_A);
    const structured = await refine([
      { proposal_id: theirs, action: 'revise', ask: 'Shift weight to mobile.' },
      { proposal_id: mine, action: 'revise', ask: 'Shift weight to mobile.' },
    ], ID_B);
    expect(structured.results[0]).toMatchObject({ outcome: 'unable', reason_code: 'source_unavailable', source_proposal_id: theirs });
    expect(structured.results[1].source_proposal_id).toBe(mine);
    expect(structured.results[1].outcome).not.toBe('unable');
  });
});
