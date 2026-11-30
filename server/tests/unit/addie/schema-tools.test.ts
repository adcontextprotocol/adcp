import fs from 'node:fs';
import { createHash } from 'node:crypto';
import canonicalize from 'canonicalize';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  createSchemaToolHandlers,
  buildPreviewSchemaRouting,
  buildSchemaVersionAliases,
  DEFAULT_SCHEMA_VERSION,
  DOCS_SCHEMA_RELEASES,
  resolveDefaultSchemaSelector,
  extractRegistryPaths,
  findClosestSchema,
  formatSchemaJson,
  SCHEMA_TOOLS,
  SCHEMA_MAX_DISPLAY_CHARS,
  SCHEMA_VERSION_OPTIONS,
  type SchemaRegistry,
} from '../../../src/addie/mcp/schema-tools.js';

const PRERELEASE_SELECTOR = /^\d+\.\d+-[0-9a-z]+$/i;
const LINE_32_CANONICAL = '3.2' in DOCS_SCHEMA_RELEASES
  ? '3.2'
  : Object.keys(DOCS_SCHEMA_RELEASES).find((selector) => selector.startsWith('3.2-'))!;

describe('schema version selection', () => {
  it('promotes the newest prerelease channel while preserving explicit beta routing', () => {
    const routing = buildPreviewSchemaRouting({
      '3.1': '3.1.24',
      '3.2-rc': '3.2.0-rc.0',
      '3.2-beta': '3.2.0-beta.12',
    });

    expect(routing.selectors).toEqual(['3.2-rc', '3.2-beta']);
    expect(routing.aliases).toMatchObject({
      '3.2': '3.2-rc',
      '3.2 rc': '3.2-rc',
      '3.2.0-rc.0': '3.2-rc',
      '3.2 beta': '3.2-beta',
      '3.2.0-beta.12': '3.2-beta',
    });
  });

  it('defaults to the first stable line, which mirrors the docs.json default', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
    const docsConfig = JSON.parse(fs.readFileSync(path.join(repoRoot, 'docs.json'), 'utf8')) as {
      navigation: { versions: Array<{ version: string; default?: boolean }> };
    };
    const labels = docsConfig.navigation.versions.map(
      ({ version }) => version.replace(/\s*\(archived\)\s*$/i, ''),
    );
    const docsDefault = docsConfig.navigation.versions.find((entry) => entry.default);

    expect(Object.keys(DOCS_SCHEMA_RELEASES)).toEqual(labels);
    expect(DEFAULT_SCHEMA_VERSION).toBe(docsDefault?.version);
  });

  describe('after a stable minor GA retires its preview selectors', () => {
    const gaReleases = Object.freeze({
      '3.2': '3.2.1',
      '3.1': '3.1.24',
      '3.0': '3.0.26',
      '2.5': '2.5.3',
    });

    it('loads without any prerelease line and routes every moving alias to the new stable line', () => {
      expect(buildPreviewSchemaRouting(gaReleases)).toEqual({ selectors: [], aliases: {} });
      expect(resolveDefaultSchemaSelector(gaReleases)).toBe('3.2');

      const aliases = buildSchemaVersionAliases(gaReleases);
      expect(aliases).toMatchObject({
        '3.2': '3.2',
        '3.2.1': '3.2',
        stable: '3.2',
        current: '3.2',
        latest: '3.2',
        v3: '3.2',
        '3.1': '3.1',
        '3.1.24': '3.1',
        '3.0': '3.0',
        '2.5 (archived)': '2.5',
        v2: 'v2',
      });
      expect(aliases).not.toHaveProperty('3.2-rc');
      expect(aliases).not.toHaveProperty('3.2 rc');
    });

    it('never lets a lingering preview shadow the stable line', () => {
      const aliases = buildSchemaVersionAliases({
        '3.2': '3.2.1',
        '3.2-rc': '3.2.0-rc.7',
        '3.1': '3.1.24',
      });

      expect(aliases['3.2']).toBe('3.2');
      expect(aliases['3.2 rc']).toBe('3.2-rc');
      expect(aliases['3.2.0-rc.7']).toBe('3.2-rc');
      expect(aliases.stable).toBe('3.2');
    });

    it('rejects a release map without a stable line', () => {
      expect(() => resolveDefaultSchemaSelector({ '3.2-rc': '3.2.0-rc.7' }))
        .toThrow('DOCS_SCHEMA_RELEASES must contain a stable release line');
    });
  });

  it('accepts every public docs release and defaults its guidance to stable', () => {
    // The release set is pinned to docs.json by the test above; here every
    // entry, whatever the current snapshot, must be selectable.
    expect(SCHEMA_VERSION_OPTIONS).toEqual(expect.arrayContaining([
      'stable',
      'current',
      'latest',
      'v3',
      '3.2',
      ...Object.entries(DOCS_SCHEMA_RELEASES).flatMap(([selector, artifact]) => [
        selector,
        artifact,
        ...(PRERELEASE_SELECTOR.test(selector) ? [selector.replace('-', ' ')] : []),
      ]),
      '2.5 (archived)',
      'v2',
      '2.6',
      '2.6.0',
    ]));

    for (const toolName of ['validate_json', 'get_schema', 'list_schemas']) {
      const tool = SCHEMA_TOOLS.find((candidate) => candidate.name === toolName);
      expect(tool?.input_schema.properties.version).not.toHaveProperty('enum');
    }

    const getSchema = SCHEMA_TOOLS.find((tool) => tool.name === 'get_schema');
    // The hand-written default in the tool description must name the docs
    // default that DEFAULT_SCHEMA_VERSION actually resolves to.
    for (const toolName of ['validate_json', 'get_schema', 'list_schemas']) {
      const tool = SCHEMA_TOOLS.find((candidate) => candidate.name === toolName);
      expect(tool?.input_schema.properties.version.description).toContain(`stable ${DEFAULT_SCHEMA_VERSION}`);
    }
  });
});

// Minimal index.json fixture mirroring the shape served at
// /schemas/v3/index.json. Covers every ref format we care about.
const indexFixture = {
  schemas: {
    core: {
      schemas: {
        product: { $ref: '/schemas/3.0.0/core/product.json' },
        'media-buy': { $ref: '/schemas/3.0.0/core/media-buy.json' },
        format: { $ref: '/schemas/v3/core/format.json' },
      },
    },
    protocol: {
      tasks: {
        'get-adcp-capabilities': {
          request: { $ref: '/schemas/3.0.0/protocol/get-adcp-capabilities-request.json' },
          response: { $ref: '/schemas/3.0.0/protocol/get-adcp-capabilities-response.json' },
        },
      },
    },
    'media-buy': {
      tasks: {
        'create-media-buy': {
          request: { $ref: '/schemas/3.0.0/media-buy/create-media-buy-request.json' },
          response: { $ref: '/schemas/3.0.0/media-buy/create-media-buy-response.json' },
        },
      },
    },
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('inline JSON source integrity', () => {
  const original = {
    $schema: 'https://adcontextprotocol.org/schemas/3.2.1/adagents.json',
    ext: { reproduction_padding: Array(500).fill('x'.repeat(60)) },
    authoritative_location: 'https://publisher.example.com/adagents.json',
  };
  const sourceHash = createHash('sha256').update(canonicalize(original)!).digest('hex');
  const validator = () => createSchemaToolHandlers().get('validate_json')!;

  it.each([510, 650])('rejects the browser-observed reconstruction of 500 entries as %i before fetching a schema', async (count) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const reconstructed = { ...original, ext: { reproduction_padding: Array(count).fill('x'.repeat(60)) } };
    await expect(validator()({ json: reconstructed, expected_json_sha256: sourceHash }))
      .rejects.toThrow('JSON integrity mismatch');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts original parsed content despite whitespace and object key order changes', async () => {
    const source = '{\n"ext":{"label":"café","b":[3,2,1],"a":1},"authoritative_location":"https://publisher.example.com/adagents.json"\n}';
    const expectedCanonical = '{"authoritative_location":"https://publisher.example.com/adagents.json","ext":{"a":1,"b":[3,2,1],"label":"café"}}';
    const expected = createHash('sha256').update(expectedCanonical, 'utf8').digest('hex');
    const parsed = JSON.parse(source);
    const received = { authoritative_location: parsed.authoritative_location, ext: { a: 1, b: parsed.ext.b, label: parsed.ext.label } };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ type: 'object' }) })));
    const result = await validator()({ json: received, schema_path: 'core/integrity-unchanged.json', expected_json_sha256: expected.toUpperCase() });
    expect(result).toMatch(/^✅ \*\*Valid!\*\* The JSON validates successfully against /);
    expect(result).toContain(`client-provided RFC 8785 SHA-256 (${expected})`);
    expect(result).toContain("not the original file's bytes or provenance");
  });

  it.each(['', 'a'.repeat(63), 'g'.repeat(64), 123, null])('rejects malformed source checksums: %s', async (expected) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(validator()({ json: original, expected_json_sha256: expected }))
      .rejects.toThrow('64-character hexadecimal SHA-256');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects raw-file SHA-256 rather than mistaking it for a parsed JSON checksum', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const rawHash = createHash('sha256').update(JSON.stringify(original, null, 2) + '\n').digest('hex');
    await expect(validator()({ json: original, expected_json_sha256: rawHash }))
      .rejects.toThrow('JSON integrity mismatch');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([{ value: Infinity }, { value: '\ud800' }])('fails closed if guarded JSON cannot be canonicalized: %j', async (json) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(validator()({ json, expected_json_sha256: sourceHash }))
      .rejects.toThrow('No source integrity or schema validation was confirmed');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([{}, { required: ['missing'] }])('preserves checksum-free callers while marking both schema outcomes as source-unverified: %j', async (schema) => {
    const schemaPath = schema.required ? 'core/integrity-legacy-invalid.json' : 'core/integrity-legacy-valid.json';
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ type: 'object', ...schema }) })));
    const result = await validator()({ json: {}, schema_path: schemaPath });
    expect(result).toMatch(schema.required ? /^❌ \*\*Invalid\.\*\*/ : /^✅ \*\*Valid!\*\*/);
    expect(result).toContain('Source integrity: unverified');
    expect(result).toContain('Only the supplied JSON object was validated');
  });
});

describe('schema handler version resolution', () => {
  it.each([{ json: [] }, { json: [1] }, { json: 'text' }, { json: 42 }, { json: true }, { json: null }])(
    'rejects top-level arrays and scalar JSON before fetching a schema: $json', async ({ json }) => {
      expect(SCHEMA_TOOLS.find(tool => tool.name === 'validate_json')?.input_schema.properties.json.type).toBe('object');
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      await expect(createSchemaToolHandlers().get('validate_json')!({ json, schema_path: 'core/product.json' }))
        .rejects.toThrow('json must be a non-null object, not an array or primitive value.');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  // Derived from the current docs release set so the matrix survives
  // release-docs snapshots (3.2-beta/3.2-rc retire when 3.2 goes GA).
  const selectorFor = (canonical: string) => ({ canonical, artifact: DOCS_SCHEMA_RELEASES[canonical] });
  const publicSelectors: Array<{
    selector?: string;
    canonical: string;
    artifact: string;
  }> = [
    selectorFor(DEFAULT_SCHEMA_VERSION),
    ...['stable', 'current', 'latest', 'v3'].map((selector) => ({
      selector,
      ...selectorFor(DEFAULT_SCHEMA_VERSION),
    })),
    ...Object.entries(DOCS_SCHEMA_RELEASES).flatMap(([canonical, artifact]) => [
      { selector: canonical, ...selectorFor(canonical) },
      { selector: artifact, ...selectorFor(canonical) },
      ...(PRERELEASE_SELECTOR.test(canonical)
        ? [{ selector: canonical.replace('-', ' '), ...selectorFor(canonical) }]
        : []),
    ]),
    // The bare 3.2 line is the stable 3.2 entry once it exists, otherwise its
    // newest (first-listed) prerelease channel.
    { selector: '3.2', ...selectorFor(LINE_32_CANONICAL) },
    { selector: '2.5 (archived)', ...selectorFor('2.5') },
  ];

  it('fetches the exact frozen snapshot for the default and every public docs selector', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => url.endsWith('/index.json')
          ? indexFixture
          : { title: 'Mock schema', type: 'object', properties: {} },
      } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);

    const getSchema = createSchemaToolHandlers().get('get_schema');
    expect(getSchema).toBeDefined();

    for (const [index, { selector, canonical, artifact }] of publicSelectors.entries()) {
      const schemaPath = `core/version-selector-${index}.json`;
      const result = await getSchema!({ schema_path: schemaPath, version: selector });
      const expectedUrl = `https://adcontextprotocol.org/schemas/${artifact}/${schemaPath}`;

      expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain(expectedUrl);
      expect(result).toContain(`**Schema URL:** ${expectedUrl}`);
      expect(result).toContain(`**Version:** ${canonical}`);
    }
  });

  it('preserves the legacy v2 and 2.6 selectors', async () => {
    const fetchMock = vi.fn(async (input: unknown) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => String(input).endsWith('/index.json')
        ? indexFixture
        : { title: 'Mock schema', type: 'object', properties: {} },
    }) as Response);
    vi.stubGlobal('fetch', fetchMock);

    const getSchema = createSchemaToolHandlers().get('get_schema');
    expect(getSchema).toBeDefined();
    const selectors = [
      ['v2', 'https://adcontextprotocol.org/schemas/v2'],
      ['2.6', 'https://adcontextprotocol.org/schemas/v2.6'],
      ['2.6.0', 'https://adcontextprotocol.org/schemas/2.6.0'],
    ] as const;

    for (const [index, [selector, baseUrl]] of selectors.entries()) {
      const schemaPath = `core/legacy-version-selector-${index}.json`;
      await getSchema!({ schema_path: schemaPath, version: selector });
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain(`${baseUrl}/${schemaPath}`);
    }
  });

  it('canonicalizes a docs alias extracted from a $schema URL', async () => {
    const fetchMock = vi.fn(async (input: unknown) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => String(input).endsWith('/index.json')
        ? indexFixture
        : { type: 'object' },
    }) as Response);
    vi.stubGlobal('fetch', fetchMock);

    const validateJson = createSchemaToolHandlers().get('validate_json');
    const schemaPath = 'core/schema-url-alias.json';
    const result = await validateJson!({
      json: { $schema: `https://adcontextprotocol.org/schemas/latest/${schemaPath}` },
    });
    const expectedUrl = `https://adcontextprotocol.org/schemas/${DOCS_SCHEMA_RELEASES[DEFAULT_SCHEMA_VERSION]}/${schemaPath}`;

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain(expectedUrl);
    expect(result).toContain(`AdCP ${DEFAULT_SCHEMA_VERSION} ${schemaPath} schema`);
  });

  it('maps older pinned $schema snapshots to their frozen release line', async () => {
    const fetchMock = vi.fn(async (input: unknown) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => String(input).endsWith('/index.json')
        ? indexFixture
        : { type: 'object' },
    }) as Response);
    vi.stubGlobal('fetch', fetchMock);

    const validateJson = createSchemaToolHandlers().get('validate_json');
    const cases = [
      ['3.1.4', DOCS_SCHEMA_RELEASES['3.1']],
      ['3.1.0-rc.15', DOCS_SCHEMA_RELEASES['3.1']],
      // While the 3.2 channel selectors are live they own these documents;
      // after GA they fold into the stable 3.2 snapshot.
      ['3.2.0-beta.1', DOCS_SCHEMA_RELEASES['3.2-beta'] ?? DOCS_SCHEMA_RELEASES['3.2']],
      ['3.2.0-rc.7', DOCS_SCHEMA_RELEASES['3.2-rc'] ?? DOCS_SCHEMA_RELEASES['3.2']],
      // Same for 3.3 once the v3.3.0 docs snapshot retires its selectors.
      ['3.3.0-beta.0', DOCS_SCHEMA_RELEASES['3.3-beta'] ?? DOCS_SCHEMA_RELEASES['3.3']],
      ['3.3.0-rc.0', DOCS_SCHEMA_RELEASES['3.3-rc'] ?? DOCS_SCHEMA_RELEASES['3.3']],
      ['3.3.0-rc.3', DOCS_SCHEMA_RELEASES['3.3-rc'] ?? DOCS_SCHEMA_RELEASES['3.3']],
      // The live 3.3-beta selector is frozen at beta.5, so beta.6 resolves
      // only through the historical range after GA.
      ...('3.3' in DOCS_SCHEMA_RELEASES
        ? [['3.3.0-beta.6', DOCS_SCHEMA_RELEASES['3.3']] as const]
        : []),
      ['3.0.18', DOCS_SCHEMA_RELEASES['3.0']],
      ['3.0.0-rc.2', DOCS_SCHEMA_RELEASES['3.0']],
      ['2.5.1', DOCS_SCHEMA_RELEASES['2.5']],
    ] as const;

    for (const [index, [pinnedVersion, frozenVersion]] of cases.entries()) {
      const schemaPath = `core/older-pinned-snapshot-${index}.json`;
      await validateJson!({
        json: {
          $schema: `https://adcontextprotocol.org/schemas/${pinnedVersion}/${schemaPath}`,
        },
      });

      expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain(
        `https://adcontextprotocol.org/schemas/${frozenVersion}/${schemaPath}`,
      );
    }
  });

  it('still rejects unknown and future versions inferred from a $schema URL', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const validateJson = createSchemaToolHandlers().get('validate_json');

    for (const version of [
      '4.0.1',
      '3.1.999',
      '3.2.0-beta.999',
      '3.2.1-beta.1',
      '3.3.0-beta.999',
      '3.3.0-rc.999',
    ]) {
      await expect(validateJson!({
        json: {
          $schema: `https://adcontextprotocol.org/schemas/${version}/core/product.json`,
        },
      })).rejects.toThrow(`Unsupported schema version "${version}"`);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects unknown versions in every handler instead of falling back to stable', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const handlers = createSchemaToolHandlers();
    const calls: Array<[string, Record<string, unknown>]> = [
      ['validate_json', { json: {}, schema_path: 'core/product.json', version: '4.0' }],
      ['get_schema', { schema_path: 'core/product.json', version: '4.0' }],
      ['list_schemas', { version: '4.0' }],
      ['compare_schema_versions', { schema_path: 'core/product.json', from_version: '4.0' }],
      ['compare_schema_versions', { schema_path: 'core/product.json', to_version: '4.0' }],
    ];

    for (const [name, input] of calls) {
      await expect(handlers.get(name)!(input)).rejects.toThrow('Unsupported schema version "4.0"');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

function registryFrom(index: unknown): SchemaRegistry {
  const paths = extractRegistryPaths(index);
  const byCategory = new Map<string, string[]>();
  for (const p of paths) {
    const cat = p.split('/')[0];
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat)!.push(p);
  }
  return { paths, byCategory };
}

describe('extractRegistryPaths', () => {
  it('walks nested $ref structures and normalizes to version-relative paths', () => {
    const paths = extractRegistryPaths(indexFixture);
    expect(paths).toContain('core/product.json');
    expect(paths).toContain('protocol/get-adcp-capabilities-response.json');
    expect(paths).toContain('media-buy/create-media-buy-request.json');
  });

  it('handles both pinned-semver and alias $ref prefixes', () => {
    const paths = extractRegistryPaths(indexFixture);
    // /schemas/3.0.0/core/format.json and /schemas/v3/core/format.json
    // both normalize to "core/format.json" — deduped.
    expect(paths.filter(p => p === 'core/format.json')).toHaveLength(1);
  });

  it('returns empty list for empty or malformed input', () => {
    expect(extractRegistryPaths(null)).toEqual([]);
    expect(extractRegistryPaths({})).toEqual([]);
    expect(extractRegistryPaths({ schemas: { core: {} } })).toEqual([]);
  });

  it('handles cycles without stack overflow', () => {
    type Cyclic = { self?: Cyclic; $ref?: string };
    const cyclic: Cyclic = { $ref: '/schemas/v3/core/product.json' };
    cyclic.self = cyclic;
    expect(extractRegistryPaths(cyclic)).toEqual(['core/product.json']);
  });
});

describe('formatSchemaJson', () => {
  const smallSchema = JSON.stringify({ title: 'Test', properties: { foo: { type: 'string' } } }, null, 2);

  it('returns schema verbatim when under the character limit', () => {
    const { displayJson, truncationNote } = formatSchemaJson(smallSchema, ['foo']);
    expect(displayJson).toBe(smallSchema);
    expect(truncationNote).toBeNull();
  });

  it('truncates schemas that exceed SCHEMA_MAX_DISPLAY_CHARS', () => {
    const largeJson = 'x'.repeat(SCHEMA_MAX_DISPLAY_CHARS + 500);
    const { displayJson, truncationNote } = formatSchemaJson(largeJson, []);
    expect(displayJson).toHaveLength(SCHEMA_MAX_DISPLAY_CHARS);
    expect(truncationNote).not.toBeNull();
  });

  it('truncation note mentions property parameter when propNames are present', () => {
    const largeJson = 'x'.repeat(SCHEMA_MAX_DISPLAY_CHARS + 1);
    const { truncationNote } = formatSchemaJson(largeJson, ['assets', 'renders']);
    expect(truncationNote).toContain('property');
    expect(truncationNote).toContain('assets');
  });

  it('truncation note mentions union types when no propNames are present', () => {
    const largeJson = 'x'.repeat(SCHEMA_MAX_DISPLAY_CHARS + 1);
    const { truncationNote } = formatSchemaJson(largeJson, []);
    expect(truncationNote).toContain('oneOf');
    expect(truncationNote).not.toContain('All properties');
  });

  it('truncation note does not suggest property param for union-only schemas (regression guard for #4397)', () => {
    // Schemas like creative/preview-render.json use oneOf at root with no
    // top-level properties. The old note incorrectly suggested `property`
    // would help; it doesn't for union schemas.
    const largeJson = 'x'.repeat(SCHEMA_MAX_DISPLAY_CHARS + 1);
    const { truncationNote } = formatSchemaJson(largeJson, []);
    // Should NOT tell the agent to drill into schema.properties
    expect(truncationNote).not.toMatch(/Use the `property` parameter with one of the \*\*All properties\*\*/);
  });

  it('SCHEMA_MAX_DISPLAY_CHARS is at least 20_000', () => {
    // Regression guard: the old 6K limit silently hid oneOf branches.
    // creative/preview-creative-response.json is ~11K — must not be truncated.
    // core/format.json (~29K) and core/product.json (~25K) also require ≥25K.
    expect(SCHEMA_MAX_DISPLAY_CHARS).toBeGreaterThanOrEqual(20_000);
  });

  it('truncation note for union schemas does not suggest list_schemas (regression guard for #4397)', () => {
    // Schemas like brand.json use inline oneOf branches — list_schemas only returns
    // registry paths and cannot surface inline branches, so suggesting it is a dead end.
    const largeJson = 'x'.repeat(SCHEMA_MAX_DISPLAY_CHARS + 1);
    const { truncationNote } = formatSchemaJson(largeJson, []);
    expect(truncationNote).not.toContain('list_schemas');
    expect(truncationNote).toContain('validate_json');
  });

  it('truncation note for empty-properties schema (properties: {}) fires union hint', () => {
    // comply-test-controller-response.json has "properties": {} at root.
    // Object.keys({}) === [] so propNames is empty and the union hint fires.
    const largeJson = 'x'.repeat(SCHEMA_MAX_DISPLAY_CHARS + 1);
    const { truncationNote } = formatSchemaJson(largeJson, Object.keys({}));
    expect(truncationNote).toContain('oneOf');
    expect(truncationNote).not.toContain('All properties');
  });
});

describe('findClosestSchema', () => {
  const registry = registryFrom(indexFixture);

  it('returns exact match when path is valid', () => {
    expect(findClosestSchema('core/product.json', registry)).toBe('core/product.json');
  });

  it('corrects the category when filename is unique', () => {
    // User guessed "core/" but capabilities lives in "protocol/"
    expect(
      findClosestSchema('core/get-adcp-capabilities-response.json', registry),
    ).toBe('protocol/get-adcp-capabilities-response.json');
  });

  it('auto-corrects the exact bug from the Addie 404 report', () => {
    // This is the failure mode that triggered the fix: Addie tried
    // "core/get-capabilities-response.json" (wrong category, missing "adcp"
    // in the name). Token overlap should still surface the right schema.
    const resolved = findClosestSchema('core/get-capabilities-response.json', registry);
    expect(resolved).toBe('protocol/get-adcp-capabilities-response.json');
  });

  it('returns null when the query has no meaningful overlap', () => {
    expect(findClosestSchema('completely/unrelated-thing.json', registry)).toBeNull();
  });

  it('returns null when multiple candidates tie too closely', () => {
    // "create-media-buy" is ambiguous between request and response variants.
    // Both score identically, so we should bail rather than silently pick one.
    const resolved = findClosestSchema('media-buy/create-media-buy.json', registry);
    expect(resolved).toBeNull();
  });
});
