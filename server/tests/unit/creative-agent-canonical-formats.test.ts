import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  canonicalDefaultSlots,
  loadCanonicalDefaultSlots,
  referencedCanonicalKinds,
  resolveCanonicalFormatDir,
} from '../../src/creative-agent/canonical-formats.js';
import {
  buildCreativeCapabilities,
  buildReferenceFormats,
} from '../../src/creative-agent/task-handlers.js';
import { createCreativeAgentServer } from '../../src/creative-agent/server.js';

const TEST_AGENT_URL = 'http://localhost:3000/api/creative-agent';
const MEDIA_ASSET_TYPES = new Set(['image', 'video', 'audio']);
// Read straight from the repository so these expectations do not depend on the
// resolver under test.
const REPO_CANONICAL_DIR = fileURLToPath(
  new URL('../../../static/schemas/source/formats/canonical/', import.meta.url),
);

type Slot = { asset_group_id?: string; asset_type?: string; required?: boolean };
type Canonical = { kind?: string; slots_override?: Slot[] };

function repoDefaultSlots(kind: string): Slot[] {
  const schema = JSON.parse(readFileSync(path.join(REPO_CANONICAL_DIR, `${kind}.json`), 'utf8'));
  return schema.properties?.slots?.default ?? [];
}

describe('creative agent canonical format directory (#9242)', () => {
  it('resolves to an existing directory holding every kind the reference catalog uses', () => {
    const dir = resolveCanonicalFormatDir();
    expect(path.resolve(dir)).toBe(path.resolve(REPO_CANONICAL_DIR));
    expect(existsSync(dir)).toBe(true);
    const kinds = referencedCanonicalKinds();
    expect(kinds).toContain('video_hosted');
    for (const kind of kinds) {
      expect(existsSync(path.join(dir, `${kind}.json`)), kind).toBe(true);
    }
    expect([...loadCanonicalDefaultSlots().keys()]).toEqual(expect.arrayContaining(kinds));
  });

  it('resolves the production image layout (/app/dist/creative-agent -> /app/static)', () => {
    const present = '/app/static/schemas/source/formats/canonical/_base.json';
    const dir = resolveCanonicalFormatDir(
      'file:///app/dist/creative-agent/canonical-formats.js',
      candidate => candidate === present,
    );
    expect(dir).toBe('/app/static/schemas/source/formats/canonical/');
  });

  it('resolves the source layout (server/src/creative-agent -> repo static)', () => {
    const present = '/repo/static/schemas/source/formats/canonical/_base.json';
    const dir = resolveCanonicalFormatDir(
      'file:///repo/server/src/creative-agent/canonical-formats.ts',
      candidate => candidate === present,
    );
    expect(dir).toBe('/repo/static/schemas/source/formats/canonical/');
  });

  it('throws, naming every candidate, when the directory is missing', () => {
    expect(() => resolveCanonicalFormatDir(
      'file:///app/dist/creative-agent/canonical-formats.js',
      () => false,
    )).toThrow(/canonical format definitions are missing; checked \/app\/static\/.*, \/static\//);
  });

  it('returns the canonical default slots and no slots for an unknown kind', () => {
    expect(canonicalDefaultSlots('video_hosted')).toEqual(repoDefaultSlots('video_hosted'));
    expect(canonicalDefaultSlots('video_hosted').length).toBeGreaterThan(0);
    expect(canonicalDefaultSlots('../../package')).toEqual([]);
    expect(canonicalDefaultSlots('not_a_kind')).toEqual([]);
  });
});

describe('creative agent capability file-size limits (#9242)', () => {
  it('advertises a file-size limit on every capability whose canonical slots carry media', () => {
    const formats = buildReferenceFormats(TEST_AGENT_URL);
    const capabilities = buildCreativeCapabilities(formats);
    const capabilityById = new Map(capabilities.map(capability => [capability.capability_id, capability]));

    const expectedLimited = formats.flatMap(format => {
      const canonical = format.canonical as Canonical | undefined;
      const kind = canonical?.kind;
      if (kind !== 'image' && kind !== 'video_hosted' && kind !== 'audio_hosted') return [];
      const slots = canonical?.slots_override ?? repoDefaultSlots(kind);
      if (!slots.some(slot => MEDIA_ASSET_TYPES.has(slot.asset_type ?? ''))) return [];
      return [{ id: `preview_${(format.format_id as { id: string }).id}`, kind }];
    });
    expect(expectedLimited.length).toBeGreaterThan(0);

    for (const { id, kind } of expectedLimited) {
      const params = (capabilityById.get(id)?.format as { params?: Record<string, unknown> } | undefined)?.params;
      const limitKey = kind === 'image' ? 'max_file_size_kb' : 'max_file_size_mb';
      expect(params?.[limitKey], `${id} ${limitKey}`).toEqual(expect.any(Number));
    }
  });
});

describe('creative agent video_hosted preview over MCP (#9242)', () => {
  let client: Client;
  let server: ReturnType<typeof createCreativeAgentServer>;

  beforeEach(async () => {
    server = createCreativeAgentServer(TEST_AGENT_URL);
    client = new Client({ name: 'canonical-format-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  it('accepts a valid video_hosted manifest', async () => {
    const result = await client.callTool({
      name: 'preview_creative',
      arguments: {
        request_type: 'single',
        target_capability_id: 'preview_video_standard',
        output_format: 'html',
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
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, any>;
    expect(structured.errors).toBeUndefined();
    expect(structured.previews).toHaveLength(1);
    expect(structured.previews[0].renders[0].preview_html).toContain('<video');
  });
});
