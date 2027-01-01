/**
 * Wire conformance of the hosted reference creative agent
 * (creative.adcontextprotocol.org/mcp) after its move onto @adcp/sdk's
 * createAdcpServer (#9242, #9385).
 *
 * Every tool and branch is validated against the bundled response schemas of
 * both advertised releases, and the release negotiation, version echo,
 * context echo and tool-error shape are pinned per tool.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv, { type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  CREATIVE_AGENT_SUPPORTED_VERSIONS,
  createCreativeAgentServer,
  withPreviewRequestDefaults,
  type CreativeAgentLogTarget,
} from '../../src/creative-agent/server.js';

const AGENT_URL = 'https://creative.adcontextprotocol.org';
const SCHEMA_ROOT = join(import.meta.dirname, '..', '..', '..', 'dist', 'schemas');

/** Bundled schema release used to check each advertised release. */
const RELEASE_BUNDLES = { '3.2': '3.2.12', '3.3': '3.3.3' } as const;
type Release = keyof typeof RELEASE_BUNDLES;
const RELEASES = Object.keys(RELEASE_BUNDLES) as Release[];

const RESPONSE_SCHEMAS: Record<string, string> = {
  get_adcp_capabilities: 'bundled/protocol/get-adcp-capabilities-response.json',
  list_creative_formats: 'bundled/creative/list-creative-formats-response.json',
  preview_creative: 'bundled/creative/preview-creative-response.json',
};

function compile(bundle: string, relativePath: string): ValidateFunction {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv.compile(JSON.parse(readFileSync(join(SCHEMA_ROOT, bundle, relativePath), 'utf8')));
}

const responseValidators = Object.fromEntries(RELEASES.map(release => [
  release,
  Object.fromEntries(Object.entries(RESPONSE_SCHEMAS).map(([tool, path]) =>
    [tool, compile(RELEASE_BUNDLES[release], path)])),
])) as Record<Release, Record<string, ValidateFunction>>;
const errorValidators = Object.fromEntries(RELEASES.map(release =>
  [release, compile(RELEASE_BUNDLES[release], 'core/error.json')])) as Record<Release, ValidateFunction>;

function schemaErrors(validate: ValidateFunction): string[] {
  return (validate.errors ?? []).map(error => `${error.instancePath || '/'} ${error.message}`);
}

const IMAGE_MANIFEST = {
  format_kind: 'image',
  params: { width: 300, height: 250 },
  assets: {
    image_main: {
      asset_type: 'image',
      url: 'https://cdn.example/image.jpg',
      width: 300,
      height: 250,
      file_size_bytes: 100_000,
    },
  },
};

type Args = Record<string, unknown>;
type Structured = Record<string, any>;

interface Case {
  name: string;
  tool: string;
  args: Args;
}

const SUCCESS_CASES: Case[] = [
  { name: 'capabilities', tool: 'get_adcp_capabilities', args: {} },
  { name: 'all legacy formats', tool: 'list_creative_formats', args: {} },
  { name: 'filtered legacy formats', tool: 'list_creative_formats', args: { name_search: 'medium rectangle' } },
  {
    name: 'image preview by capability',
    tool: 'preview_creative',
    args: { request_type: 'single', target_capability_id: 'preview_display_300x250_image', creative_manifest: IMAGE_MANIFEST },
  },
  {
    name: 'image preview as url and html',
    tool: 'preview_creative',
    args: {
      request_type: 'single',
      target_capability_id: 'preview_display_300x250_image',
      output_format: 'both',
      creative_manifest: IMAGE_MANIFEST,
    },
  },
  {
    name: 'inline display_tag preview',
    tool: 'preview_creative',
    args: {
      request_type: 'single',
      target_capability_id: 'preview_display_300x250_html',
      creative_manifest: {
        format_kind: 'display_tag',
        assets: {
          html_creative: {
            asset_type: 'display_tag',
            delivery_type: 'inline_markup',
            markup_type: 'standard',
            markup: '<div>hi</div>',
            width: 300,
            height: 250,
          },
        },
      },
    },
  },
  {
    name: 'hosted video preview',
    tool: 'preview_creative',
    args: {
      request_type: 'single',
      target_capability_id: 'preview_video_standard',
      creative_manifest: {
        format_kind: 'video_hosted',
        assets: {
          video_main: {
            asset_type: 'video',
            url: 'https://cdn.example/v.mp4',
            duration_ms: 15000,
            container_format: 'mp4',
            file_size_bytes: 5_000_000,
          },
        },
      },
    },
  },
  {
    name: 'deprecated format_id preview',
    tool: 'preview_creative',
    args: {
      request_type: 'single',
      format_id: { agent_url: AGENT_URL, id: 'display_300x250_image' },
      creative_manifest: {
        format_id: { agent_url: AGENT_URL, id: 'display_300x250_image' },
        assets: { banner_image: { url: 'https://cdn.example/image.jpg', width: 300, height: 250 } },
      },
    },
  },
  {
    name: 'batch preview with a failing item',
    tool: 'preview_creative',
    args: {
      request_type: 'batch',
      requests: [
        { target_capability_id: 'preview_display_300x250_image', creative_manifest: IMAGE_MANIFEST },
        { target_capability_id: 'preview_not_declared', creative_manifest: IMAGE_MANIFEST },
      ],
    },
  },
];

interface ErrorCase extends Case {
  error: Record<string, unknown>;
}

const ERROR_CASES: ErrorCase[] = [
  {
    name: 'unknown capability',
    tool: 'preview_creative',
    args: { request_type: 'single', target_capability_id: 'preview_not_declared', creative_manifest: IMAGE_MANIFEST },
    error: { code: 'FORMAT_NOT_SUPPORTED', recovery: 'correctable', field: 'target_capability_id' },
  },
  {
    name: 'incompatible manifest',
    tool: 'preview_creative',
    args: {
      request_type: 'single',
      target_capability_id: 'preview_display_728x90_image',
      creative_manifest: IMAGE_MANIFEST,
    },
    error: { code: 'FORMAT_NOT_SUPPORTED', recovery: 'correctable', field: 'creative_manifest' },
  },
  {
    name: 'variant mode',
    tool: 'preview_creative',
    args: { request_type: 'variant', variant_id: 'v1' },
    error: { code: 'not_supported', recovery: 'correctable', field: 'request_type' },
  },
  {
    name: 'manifest and creative_id together',
    tool: 'preview_creative',
    args: { request_type: 'single', creative_id: 'c1', creative_manifest: IMAGE_MANIFEST },
    error: { code: 'validation_error', recovery: 'correctable', field: 'creative_id' },
  },
  {
    name: 'creative_id only',
    tool: 'preview_creative',
    args: { request_type: 'single', creative_id: 'c1' },
    error: { code: 'CREATIVE_NOT_FOUND', recovery: 'correctable', field: 'creative_id' },
  },
];

let client: Client;
let server: ReturnType<typeof createCreativeAgentServer>;

beforeAll(async () => {
  server = createCreativeAgentServer(AGENT_URL);
  client = new Client({ name: 'creative-agent-conformance', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

afterAll(async () => {
  await client.close();
  await server.close();
});

async function call(tool: string, args: Args) {
  const result = await client.callTool({ name: tool, arguments: args });
  return { result, structured: result.structuredContent as Structured | undefined };
}

describe.each(RELEASES)('responses served at AdCP %s', release => {
  it.each(SUCCESS_CASES)('$name validates and echoes the release and context', async ({ tool, args }) => {
    const context = { correlation_id: `ok-${release}-${tool}` };
    const { result, structured } = await call(tool, { ...args, adcp_version: release, context });

    expect(result.isError).toBeFalsy();
    expect(structured).toMatchObject({ status: 'completed', adcp_version: release, context });
    const validate = responseValidators[release][tool];
    expect(validate(structured), schemaErrors(validate).join('\n')).toBe(true);
  });

  it.each(ERROR_CASES)('$name fails as a tool error with a valid adcp_error', async ({ tool, args, error }) => {
    const context = { correlation_id: `err-${release}-${tool}` };
    const { result, structured } = await call(tool, { ...args, adcp_version: release, context });

    expect(result.isError).toBe(true);
    expect(structured).toMatchObject({ status: 'failed', adcp_version: release, context, adcp_error: error });
    const validate = errorValidators[release];
    expect(validate(structured!.adcp_error), schemaErrors(validate).join('\n')).toBe(true);
  });

  it('keeps batch item failures inside results with a recovery hint', async () => {
    const batch = SUCCESS_CASES.find(c => c.name === 'batch preview with a failing item')!;
    const { structured } = await call(batch.tool, { ...batch.args, adcp_version: release });

    expect(structured!.results).toHaveLength(2);
    expect(structured!.results[0]).toMatchObject({ success: true });
    expect(structured!.results[1]).toMatchObject({
      success: false,
      errors: [{ code: 'FORMAT_NOT_SUPPORTED', recovery: 'correctable', field: 'target_capability_id' }],
    });
  });
});

describe('capability discovery', () => {
  it('declares idempotency, so discovery validates (#9385)', async () => {
    const { structured } = await call('get_adcp_capabilities', {});
    expect(structured!.adcp).toEqual({
      major_versions: [3],
      // The SDK lists the 3.3-rc.3 wire alias it accepts for 3.3 (until SDK 18).
      supported_versions: [...CREATIVE_AGENT_SUPPORTED_VERSIONS, '3.3-rc.3'],
      idempotency: { supported: false },
    });
    expect(structured!.supported_protocols).toEqual(['creative']);
    expect(structured!.creative.supported_formats.length).toBeGreaterThan(0);
    expect(structured!.creative.preview.routes).toHaveLength(structured!.creative.supported_formats.length);
  });

  it('lists only the three served tools', async () => {
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(['get_adcp_capabilities', 'list_creative_formats', 'preview_creative']);
  });

  it('advertises no request fields in tools/list, so none it ignores', async () => {
    // The SDK's key hints would list inputs these handlers ignore (for
    // example list_creative_formats pagination and wcag_level).
    const { tools } = await client.listTools();
    for (const tool of tools) {
      expect(tool.inputSchema.properties ?? {}, tool.name).toEqual({});
    }
  });

  it('answers an unknown tool with an error, not a payload', async () => {
    const result = await client.callTool({ name: 'build_creative', arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });
});

describe('list_creative_formats filters over MCP', () => {
  it.each([
    [{ name_search: 'medium rectangle' }, 5],
    [{ format_ids: [{ agent_url: AGENT_URL, id: 'display_300x250_image' }] }, 1],
    [{ asset_types: ['video'] }, 14],
    [{ asset_types: ['audio'] }, 4],
    [{ is_responsive: true }, 48],
    [{}, 76],
  ])('%j returns %i formats', async (filter, count) => {
    const { structured } = await call('list_creative_formats', filter);
    expect(structured!.formats).toHaveLength(count);
  });
});

describe('release negotiation', () => {
  const TOOLS: Case[] = [
    SUCCESS_CASES[0],
    SUCCESS_CASES[2],
    SUCCESS_CASES[3],
  ];
  const SERVED: Array<{ pin: string; claim: Args; served: string }> = [
    { pin: 'unpinned', claim: {}, served: '3.3' },
    { pin: 'adcp_version 3.3', claim: { adcp_version: '3.3' }, served: '3.3' },
    { pin: 'adcp_version 3.2', claim: { adcp_version: '3.2' }, served: '3.2' },
    { pin: 'major-only 3', claim: { adcp_major_version: 3 }, served: '3.2' },
    { pin: 'adcp_version 3.3-rc.3 (wire alias of 3.3)', claim: { adcp_version: '3.3-rc.3' }, served: '3.3-rc.3' },
  ];
  const REFUSED: Array<{ pin: string; claim: Args }> = [
    { pin: 'adcp_version 3.1', claim: { adcp_version: '3.1' } },
    { pin: 'adcp_version 3.0', claim: { adcp_version: '3.0' } },
    { pin: 'adcp_version 4.0', claim: { adcp_version: '4.0' } },
    { pin: 'major-only 4', claim: { adcp_major_version: 4 } },
  ];

  describe.each(TOOLS)('$tool', ({ tool, args }) => {
    it.each(SERVED)('$pin is served at $served', async ({ claim, served }) => {
      const { result, structured } = await call(tool, { ...args, ...claim });
      expect(result.isError).toBeFalsy();
      expect(structured).toMatchObject({ status: 'completed', adcp_version: served });
    });

    it.each(REFUSED)('$pin gets VERSION_UNSUPPORTED with the supported releases', async ({ claim }) => {
      const context = { correlation_id: `refused-${tool}` };
      const { result, structured } = await call(tool, { ...args, ...claim, context });
      expect(result.isError).toBe(true);
      expect(structured!.adcp_error).toMatchObject({ code: 'VERSION_UNSUPPORTED', recovery: 'correctable' });
      expect(structured!.adcp_error.details.supported_versions).toEqual(
        expect.arrayContaining([...CREATIVE_AGENT_SUPPORTED_VERSIONS]),
      );
      expect(structured!.context).toEqual(context);
    });
  });
});

function spyLogTarget() {
  const target = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return target as typeof target & CreativeAgentLogTarget;
}

async function withServer<T>(
  options: Parameters<typeof createCreativeAgentServer>[2],
  run: (mcp: Client) => Promise<T>,
): Promise<T> {
  const ownServer = createCreativeAgentServer(AGENT_URL, 'in-process', options);
  const ownClient = new Client({ name: 'creative-agent-logs', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([ownServer.connect(serverTransport), ownClient.connect(clientTransport)]);
  try {
    return await run(ownClient);
  } finally {
    await ownClient.close();
    await ownServer.close();
  }
}

describe('production construction and logging', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('starts, serves, and logs nothing above debug per request under NODE_ENV=production', async () => {
    // The agent builds a server per request. The SDK refuses some test-only
    // defaults in production (its implicit in-memory state store), and it logs
    // on every construction. Error lines reach PostHog error tracking and info
    // lines add a record per call, so a reworded SDK message must fail here.
    vi.stubEnv('NODE_ENV', 'production');
    const target = spyLogTarget();
    await withServer({ logTarget: target }, async mcp => {
      const caps = await mcp.callTool({ name: 'get_adcp_capabilities', arguments: {} });
      expect(caps.isError).toBeFalsy();
      expect(caps.structuredContent).toMatchObject({ status: 'completed', adcp_version: '3.3' });
      const formats = await mcp.callTool({ name: 'list_creative_formats', arguments: {} });
      expect(formats.isError).toBeFalsy();
      const preview = await mcp.callTool({
        name: 'preview_creative',
        arguments: { request_type: 'single', target_capability_id: 'preview_display_300x250_image', creative_manifest: IMAGE_MANIFEST },
      });
      expect(preview.isError).toBeFalsy();
    });
    expect(target.error).not.toHaveBeenCalled();
    expect(target.warn).not.toHaveBeenCalled();
    expect(target.info).not.toHaveBeenCalled();
    // The per-construction messages still reach debug.
    expect(target.debug).toHaveBeenCalled();
  });
});

describe('preview_creative request_type default', () => {
  it('defaults a missing request_type to single before the SDK sees the request', () => {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'preview_creative', arguments: { creative_id: 'x' } } };
    expect(withPreviewRequestDefaults(body).params.arguments).toEqual({ creative_id: 'x', request_type: 'single' });
  });

  it('keeps a preview without request_type schema-valid, so no request warning is logged', async () => {
    const args = {
      target_capability_id: 'preview_display_300x250_image',
      creative_manifest: IMAGE_MANIFEST,
    };
    const requestWarnings = (target: ReturnType<typeof spyLogTarget>) =>
      target.warn.mock.calls.filter(([, message]) => /request.*schema|schema.*request/i.test(String(message)));

    const without = spyLogTarget();
    await withServer({ logTarget: without }, mcp => mcp.callTool({ name: 'preview_creative', arguments: { ...args } }));
    expect(requestWarnings(without).length).toBeGreaterThan(0);

    const body = withPreviewRequestDefaults({ method: 'tools/call', params: { name: 'preview_creative', arguments: { ...args } } });
    const withDefault = spyLogTarget();
    await withServer({ logTarget: withDefault }, mcp => mcp.callTool({ name: 'preview_creative', arguments: body.params.arguments }));
    expect(requestWarnings(withDefault)).toEqual([]);
  });

  it('leaves explicit request types and other tools alone', () => {
    const batch = { method: 'tools/call', params: { name: 'preview_creative', arguments: { request_type: 'batch' } } };
    expect(withPreviewRequestDefaults(batch).params.arguments).toEqual({ request_type: 'batch' });
    const other = { method: 'tools/call', params: { name: 'list_creative_formats', arguments: {} } };
    expect(withPreviewRequestDefaults(other).params.arguments).toEqual({});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('serves a preview without request_type over HTTP', async () => {
    // Vitest exports Vite's BASE_URL ("/"), which would make preview URLs relative.
    vi.stubEnv('BASE_URL', 'http://localhost:3000');
    const { createCreativeAgentRouter } = await import('../../src/creative-agent/index.js');
    const app = express();
    app.use(express.json());
    app.use('/api/creative-agent', createCreativeAgentRouter());

    const response = await request(app).post('/api/creative-agent/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .send({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'preview_creative',
          arguments: {
            target_capability_id: 'preview_display_300x250_image',
            creative_manifest: IMAGE_MANIFEST,
            context: { correlation_id: 'http-default' },
          },
        },
      });

    expect(response.status).toBe(200);
    const dataLine = response.text.split('\n').find(line => line.startsWith('data: '));
    const message = JSON.parse(dataLine ? dataLine.slice('data: '.length) : response.text);
    expect(message.result.isError, JSON.stringify(message.result.structuredContent?.adcp_error)).toBeFalsy();
    expect(message.result.structuredContent).toMatchObject({
      status: 'completed',
      response_type: 'single',
      adcp_version: '3.3',
      context: { correlation_id: 'http-default' },
    });
  });
});
