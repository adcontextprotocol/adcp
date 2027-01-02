// First, so that every module and test below sees the fixed clock.
import '../helpers/training-agent-clock.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerExternalSchemaRoot, unregisterExternalSchemaRoot } from '@adcp/sdk/testing';

// #4905: 4.0 names a media buy row's lifecycle state media_buy_status. A 3.x
// caller of the reference agent, or one that names no release, keeps `status`.

vi.hoisted(() => {
  process.env.ADCP_STORYBOARD_CANDIDATE_VERSION_MODE = '1';
  process.env.ADCP_TRAINING_CANDIDATE_VERSION = '4.0-beta.0';
  process.env.PUBLIC_TEST_AGENT_TOKEN = 'media-buy-status-test-token';
});

import { buildCatalog } from '../../src/training-agent/product-factory.js';
import { stopSessionCleanup } from '../../src/training-agent/state.js';

const CANDIDATE = '4.0-beta.0';
const BUNDLE = '4.0.0-beta.0';
const TOKEN = 'media-buy-status-test-token';
const ACCOUNT = { brand: { domain: 'renamed-status.example' }, operator: 'renamed-status.example', sandbox: true };

type Structured = Record<string, any>;

describe('nested media buy status at the served release', () => {
  let schemaRoot: string;
  let server: http.Server;
  let baseUrl: string;
  let rpcId = 0;

  const call = async (tenant: string, name: string, args: Record<string, unknown>): Promise<Structured> => {
    rpcId += 1;
    const response = await fetch(`${baseUrl}/${tenant}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name, arguments: args } }),
    });
    const envelope = await response.json() as Structured;
    const result = envelope.result?.structuredContent;
    expect(result, JSON.stringify(envelope).slice(0, 800)).toBeDefined();
    expect(result.adcp_error, JSON.stringify(result).slice(0, 800)).toBeUndefined();
    return result;
  };

  beforeAll(async () => {
    // A disposable source copy stamped as a 4.0 bundle, so the 4.0 responses
    // are validated against the renamed source schemas.
    schemaRoot = mkdtempSync(path.join(tmpdir(), 'adcp-media-buy-status-'));
    cpSync(path.resolve('static/schemas/source'), schemaRoot, { recursive: true });
    (readdirSync(schemaRoot, { recursive: true }) as string[])
      .filter(file => file.endsWith('.json'))
      .forEach(file => {
        const filename = path.join(schemaRoot, file);
        writeFileSync(filename, readFileSync(filename, 'utf8').replaceAll('"/schemas/', '"/schemas/latest/'));
      });
    const indexPath = path.join(schemaRoot, 'index.json');
    const index = JSON.parse(readFileSync(indexPath, 'utf8'));
    writeFileSync(indexPath, JSON.stringify({ ...index, adcp_version: BUNDLE }));
    registerExternalSchemaRoot(BUNDLE, schemaRoot);
    const { createTrainingAgentRouter } = await import('../../src/training-agent/index.js');
    const app = express();
    app.use(express.json({ limit: '5mb', verify: (req, _res, body) => {
      (req as unknown as { rawBody: string }).rawBody = body.toString('utf8');
    } }));
    app.use('/api/training-agent', createTrainingAgentRouter({ disableRateLimit: true }));
    server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    baseUrl = `http://127.0.0.1:${address.port}/api/training-agent`;
  }, 60_000);

  afterAll(async () => {
    stopSessionCleanup();
    if (server) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    unregisterExternalSchemaRoot(BUNDLE);
    if (schemaRoot) rmSync(schemaRoot, { recursive: true, force: true });
  });

  const sales = buildCatalog()[0].product as Structured;
  const tenants = [
    { tenant: 'sales', product_id: sales.product_id as string, pricing_option_id: sales.pricing_options[0].pricing_option_id as string, impressions: undefined },
    { tenant: 'inventory-adserver', product_id: 'ros_display_guaranteed', pricing_option_id: 'ros_display_guaranteed_cpm', impressions: 50_000 },
  ];

  it.for(tenants)('$tenant spells get_media_buys and get_media_buy_delivery rows per release', async (
    { tenant, product_id, pricing_option_id, impressions },
  ) => {
    await call(tenant, 'sync_accounts', {
      adcp_version: '3.3',
      idempotency_key: `media-buy-status-account-${tenant}`,
      accounts: [{ ...ACCOUNT, billing: 'operator' }],
    });
    const created = await call(tenant, 'create_media_buy', {
      adcp_version: '3.3',
      idempotency_key: `media-buy-status-create-${tenant}`,
      account: ACCOUNT,
      brand: ACCOUNT.brand,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{ product_id, pricing_option_id, budget: 50_000, ...(impressions && { impressions }) }],
    });
    expect(created.media_buy_id, JSON.stringify(created).slice(0, 800)).toBeDefined();

    const read = async (adcp_version: string | undefined) => {
      const args = { ...(adcp_version && { adcp_version }), account: ACCOUNT, media_buy_ids: [created.media_buy_id] };
      return {
        buy: (await call(tenant, 'get_media_buys', args)).media_buys[0] as Structured,
        delivery: (await call(tenant, 'get_media_buy_delivery', args)).media_buy_deliveries[0] as Structured,
      };
    };

    for (const version of ['3.2', '3.3', undefined]) {
      for (const [task, row] of Object.entries(await read(version))) {
        expect(row.status, `${task} at ${version}`).toEqual(expect.any(String));
        expect(row, `${task} at ${version}`).not.toHaveProperty('media_buy_status');
      }
    }
    for (const [task, row] of Object.entries(await read(CANDIDATE))) {
      expect(row.media_buy_status, task).toEqual(expect.any(String));
      expect(row, task).not.toHaveProperty('status');
    }
  }, 60_000);
});
