import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerExternalSchemaRoot, unregisterExternalSchemaRoot } from '@adcp/sdk/testing';

// The first 4.0 cut from main: Version Packages produces 4.0.0-beta.0, and
// the storyboard runner derives the wire candidate 4.0-beta.0 from it.
vi.hoisted(() => {
  process.env.ADCP_STORYBOARD_CANDIDATE_VERSION_MODE = '1';
  process.env.ADCP_TRAINING_CANDIDATE_VERSION = '4.0-beta.0';
  process.env.PUBLIC_TEST_AGENT_TOKEN = 'candidate-4x-test-token';
});

import {
  TRAINING_AGENT_CANDIDATE_ADCP_VERSION,
  TRAINING_AGENT_SERVES_HOSTED_PREVIEW,
} from '../../src/training-agent/candidate-version.js';
import { CANDIDATE_SCHEMA_BUNDLE } from '../../src/training-agent/schema-compat.js';
import { createTrainingAgentServer } from '../../src/training-agent/task-handlers.js';
import {
  TRAINING_AGENT_CURRENT_ADCP_VERSION,
  TRAINING_AGENT_DEFAULT_ADCP_VERSION,
  TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS,
} from '../../src/training-agent/types.js';
import { stopSessionCleanup } from '../../src/training-agent/state.js';
import { createRegistryHolder } from '../../src/training-agent/tenants/registry.js';

const CANDIDATE = '4.0-beta.0';
const BUNDLE = '4.0.0-beta.0';
const TOKEN = 'candidate-4x-test-token';
/** Tenants whose SDK servers do not configure proposal negotiation. */
const NON_PROPOSAL_TENANTS = ['signals', 'governance', 'creative', 'creative-builder', 'brand', 'si'];

describe('local 4.x candidate wire contract', () => {
  let schemaRoot: string;
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    // A disposable source copy stamped as the 4.0.0-beta.0 bundle; no
    // generated development output or immutable release files are changed.
    schemaRoot = mkdtempSync(path.join(tmpdir(), 'adcp-candidate-4x-'));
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
    // @adcp/sdk 17 refused proposal negotiation on any adcpVersion whose
    // major is not 3, so the sales tenant could not register on a 4.x
    // candidate. SDK 18 accepts 4.x pins at that gate; the shared registry
    // (sales included) must now register.
    await createRegistryHolder({ tenantIds: ['sales'] }).get();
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

  const capabilities = async (route: string, adcp_version: string | undefined) => {
    const response = await fetch(`${baseUrl}/${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'get_adcp_capabilities', arguments: { adcp_version } },
      }),
    });
    const envelope = await response.json();
    const result = envelope.result?.structuredContent;
    expect(result, JSON.stringify(envelope).slice(0, 500)).toBeDefined();
    return result;
  };

  it('adopts the 4.x candidate in place of the hosted preview, leaving the stable lines alone', () => {
    expect(TRAINING_AGENT_CANDIDATE_ADCP_VERSION).toBe(CANDIDATE);
    expect(CANDIDATE_SCHEMA_BUNDLE).toBe(BUNDLE);
    expect(TRAINING_AGENT_SERVES_HOSTED_PREVIEW).toBe(false);
    expect(TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS.filter(version => version === CANDIDATE)).toHaveLength(1);
    expect(TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS).toContain('3.2');
    expect(TRAINING_AGENT_CURRENT_ADCP_VERSION).toBe('3.3');
    expect(TRAINING_AGENT_DEFAULT_ADCP_VERSION).toBe('3.0');
  });

  it('registers every tenant without proposal negotiation on the 4.x candidate', async () => {
    // Without explicit supported_versions these platforms would advertise
    // only "4" to the SDK, which then refuses the stable default.
    await expect(createRegistryHolder({ tenantIds: NON_PROPOSAL_TENANTS }).get()).resolves.toBeDefined();
  }, 60_000);

  it.for(['sales', 'brand', 'signals', 'governance', 'creative', 'inventory-adserver', 'inventory-content'])(
    'negotiates the 4.x candidate and explicit stable requests through /%s/mcp',
    { timeout: 60_000 },
    async tenant => {
      const requests: Array<[string | undefined, string]> = [
        [CANDIDATE, CANDIDATE],
        ['3.2', '3.2'],
        ['3.3', '3.3'],
        [undefined, TRAINING_AGENT_CURRENT_ADCP_VERSION],
      ];
      await Promise.all(requests.map(async ([requested, served]) => {
        const result = await capabilities(`${tenant}/mcp`, requested);
        expect(result.adcp_error, JSON.stringify(result).slice(0, 500)).toBeUndefined();
        expect(result.adcp_version).toBe(served);
        expect(result.adcp.supported_versions).toContain('3.2');
        expect(result.adcp.supported_versions.filter((version: string) => version === CANDIDATE)).toHaveLength(1);
      }));
    },
  );

  const REMOVED = ['get_products', 'create_media_buy', 'update_media_buy', 'list_creative_formats'];

  const rpc = async (route: string, method: string, params: Record<string, unknown>) => {
    const response = await fetch(`${baseUrl}/${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return (await response.json()).result;
  };
  const listed = async (route: string, adcp_version: string): Promise<string[]> => {
    const result = await rpc(route, 'tools/list', { _meta: { adcp_version } });
    return result.tools.map((tool: { name: string }) => tool.name);
  };

  // adcp#8757: the compatibility tasks leave at 4.0 and only there.
  it.for([
    ['sales/mcp', ['get_products', 'create_media_buy', 'update_media_buy', 'list_creative_formats']],
    ['creative/mcp', ['list_creative_formats']],
  ] as const)('neither advertises nor serves the removed tasks at 4.0 on /%s', { timeout: 60_000 }, async ([route, served3x]) => {
    const at40 = await listed(route, CANDIDATE);
    expect(at40.filter(name => REMOVED.includes(name))).toEqual([]);
    expect(at40).toContain('get_adcp_capabilities');
    for (const release of ['3.0', '3.3']) {
      expect(await listed(route, release)).toEqual(expect.arrayContaining([...served3x]));
    }
    for (const name of served3x) {
      const refused = await rpc(route, 'tools/call', { name, arguments: { adcp_version: CANDIDATE } });
      expect(refused.structuredContent.adcp_error, name).toMatchObject({
        code: 'INVALID_REQUEST',
        message: `Unknown tool: ${name}`,
      });
      for (const release of ['3.0', '3.3']) {
        const served = await rpc(route, 'tools/call', { name, arguments: { adcp_version: release } });
        expect(JSON.stringify(served), `${name} at ${release}`).not.toContain('Unknown tool');
      }
    }
  });

  it('drops the create_media_buy governance claim at 4.0 and keeps it at 3.3', { timeout: 60_000 }, async () => {
    const tasks = async (adcp_version: string): Promise<string[]> => (await capabilities('sales/mcp', adcp_version))
      .adcp.governance_enforcement.tasks.map((claim: { task: string }) => claim.task);
    expect(await tasks(CANDIDATE)).toEqual(['buy_products', 'accept_proposal', 'control_media_buy']);
    expect(await tasks('3.3')).toContain('create_media_buy');
  });

  it('keeps legacy signing routes from advertising or accepting the 4.x candidate', async () => {
    const legacy = createTrainingAgentServer({ mode: 'open', strict: true, legacySigningProfile: true });
    const handler = (legacy as unknown as { _requestHandlers: Map<string, Function> })._requestHandlers.get('tools/call')!;
    const response = await handler({ method: 'tools/call', params: {
      name: 'get_adcp_capabilities', arguments: { adcp_version: CANDIDATE },
    } }, {});
    expect(response.structuredContent.adcp_error.code).toBe('VERSION_UNSUPPORTED');
    expect(response.structuredContent.adcp_error.details.supported_versions).not.toContain(CANDIDATE);
    await legacy.close();
  });
});
