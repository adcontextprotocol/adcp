import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerExternalSchemaRoot, unregisterExternalSchemaRoot } from '@adcp/sdk/testing';

// The first 4.0 cut from main: Version Packages produces 4.0.0-beta.0, and
// the storyboard runner derives the wire candidate 4.0-beta.0 from it.
// candidate-version.ts reads both at import; unstubEnvs
// (server/vitest.projects.ts) restores them before the first test.
vi.hoisted(() => {
  vi.stubEnv('ADCP_STORYBOARD_CANDIDATE_VERSION_MODE', '1');
  vi.stubEnv('ADCP_TRAINING_CANDIDATE_VERSION', '4.0-beta.0');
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
import { listenOnLoopback } from '../../src/testing/loopback-server.js';
import { createRegistryHolder } from '../../src/training-agent/tenants/registry.js';

const CANDIDATE = '4.0-beta.0';
const BUNDLE = '4.0.0-beta.0';
/** PUBLIC_TEST_AGENT_TOKEN, set for every file in tests/setup/revenue-tracking-env.ts. */
const TOKEN = 'test-token';
/** Tenants whose SDK servers do not configure proposal negotiation. */
const NON_PROPOSAL_TENANTS = ['signals', 'governance', 'creative', 'creative-builder', 'brand', 'si'];
const SDK_PROPOSAL_MAJOR_GATE = /proposalNegotiation requires adcpVersion 3\.2 or newer/;

describe('local 4.x candidate wire contract', () => {
  let sdkRefusesSalesOn4x = false;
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
    // @adcp/sdk 17.0.0 refuses proposal negotiation on any adcpVersion whose
    // major is not 3, so the sales tenant cannot register on a 4.x candidate
    // until the SDK relaxes that gate. Detect it rather than pin the SDK.
    try {
      await createRegistryHolder({ tenantIds: ['sales'] }).get();
    } catch (err) {
      if (!SDK_PROPOSAL_MAJOR_GATE.test(err instanceof Error ? err.message : String(err))) throw err;
      sdkRefusesSalesOn4x = true;
    }
    const { createTrainingAgentRouter } = await import('../../src/training-agent/index.js');
    const app = express();
    app.use(express.json({ verify: (req, _res, body) => {
      (req as unknown as { rawBody: string }).rawBody = body.toString('utf8');
    } }));
    app.use('/api/training-agent', createTrainingAgentRouter({ disableRateLimit: true }));
    server = http.createServer(app);
    const { origin } = await listenOnLoopback(server);
    baseUrl = `${origin}/api/training-agent`;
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

  it.for(['sales', 'brand', 'signals', 'governance', 'creative'])(
    'negotiates the 4.x candidate and explicit stable requests through /%s/mcp',
    { timeout: 60_000 },
    async (tenant, { skip }) => {
      // Every route shares one registry, which needs the sales tenant.
      skip(sdkRefusesSalesOn4x, '@adcp/sdk refuses proposal negotiation on a 4.x adcpVersion');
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
