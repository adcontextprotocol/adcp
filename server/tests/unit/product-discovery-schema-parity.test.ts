import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { productDiscoveryAliasToolDefinitions } from '../../src/training-agent/task-handlers.js';
import {
  loadProductDiscoveryInputSchema,
  validateProductDiscoverySourceInput,
} from '../../src/training-agent/source-schema.js';

type JsonSchema = Record<string, any>;

function sourceSchema(name: string): JsonSchema {
  return JSON.parse(readFileSync(
    join(process.cwd(), `static/schemas/source/media-buy/${name}.json`),
    'utf8',
  )) as JsonSchema;
}

function resolveLocalRef(root: JsonSchema, value: JsonSchema): JsonSchema {
  const ref = value.$ref as string | undefined;
  if (!ref?.startsWith('#/')) return value;
  return ref.slice(2).split('/').reduce((current: JsonSchema, encoded: string) => (
    current[encoded.replaceAll('~1', '/').replaceAll('~0', '~')] as JsonSchema
  ), root);
}

/** Expand every local `$ref` against its root, so two schemas that differ only
 * in where a definition lives compare equal. A ref already being expanded
 * becomes a cycle marker naming its target. */
function dereference(root: JsonSchema): unknown {
  function walk(node: unknown, stack: string[]): unknown {
    if (Array.isArray(node)) return node.map(entry => walk(entry, stack));
    if (!node || typeof node !== 'object') return node;
    const record = node as JsonSchema;
    if (typeof record.$ref === 'string' && record.$ref.startsWith('#/')) {
      const { $ref, ...siblings } = record;
      const target = stack.includes($ref)
        ? { $cycle: $ref }
        : walk(resolveLocalRef(root, { $ref }), [...stack, $ref]);
      return Object.keys(siblings).length === 0
        ? target
        : { $dereferenced: target, ...(walk(siblings, stack) as JsonSchema) };
    }
    return Object.fromEntries(Object.entries(record)
      .filter(([key]) => !(record === root && key === '$defs'))
      .map(([key, value]) => [key, walk(value, stack)]));
  }
  return walk(root, []);
}

// tools/list omits `additionalProperties: true` inside bundled definitions (it
// is JSON Schema's default), so compare openness rather than the keyword.
function openness(schema: JsonSchema): boolean {
  return schema.additionalProperties !== false;
}

describe('product discovery MCP schema parity', () => {
  it('keeps runtime discovery constraints aligned with source schemas', () => {
    const tools = new Map(productDiscoveryAliasToolDefinitions().map(tool => [tool.name, tool.inputSchema as JsonSchema]));
    const idempotencyKey = JSON.parse(readFileSync(
      join(process.cwd(), 'static/schemas/source/core/idempotency-key.json'),
      'utf8',
    )) as JsonSchema;
    for (const [toolName, fileName] of [
      ['list_products', 'list-products-request'],
      ['request_proposals', 'request-proposals-request'],
      ['refine_proposals', 'refine-proposals-request'],
      ['decline_proposals', 'decline-proposals-request'],
    ] as const) {
      const runtime = tools.get(toolName)!;
      const source = sourceSchema(fileName);
      expect(runtime.required ?? []).toEqual(source.required ?? []);
      expect(runtime.dependencies ?? {}).toEqual(source.dependencies ?? {});
      expect(runtime.additionalProperties).toBe(source.additionalProperties);
      expect(Object.keys(runtime.properties).sort()).toEqual(Object.keys(source.properties).sort());
      if (source.properties.idempotency_key) {
        expect(source.properties.idempotency_key.$ref).toBe('/schemas/core/idempotency-key.json');
        const key = runtime.properties.idempotency_key as JsonSchema;
        expect(resolveLocalRef(runtime, key.allOf?.[0] ?? key)).toMatchObject({
          minLength: idempotencyKey.minLength,
          maxLength: idempotencyKey.maxLength,
          pattern: idempotencyKey.pattern,
        });
      }
    }

    const recommend = tools.get('request_proposals')!;
    expect(recommend.properties.brief.minLength)
      .toBe(sourceSchema('request-proposals-request').properties.brief.minLength);

    const list = tools.get('list_products')!;
    expect(list.dependencies).toEqual({ if_pricing_version: ['if_feed_version'] });
    const criteria = resolveLocalRef(list, list.properties.criteria);
    const offerFilters = resolveLocalRef(list, criteria.properties.offer_filters);
    expect(offerFilters.properties.pricing_structures).toBeDefined();
    expect(offerFilters.properties.required_performance_standards.type).toBe('array');
    expect(offerFilters.properties.required_vendor_metrics.type).toBe('array');

    const refineTool = tools.get('refine_proposals')!;
    const runtimeRefinement = resolveLocalRef(refineTool, refineTool.properties.refinements.items);
    const sourceRefinement = sourceSchema('proposal-refinement');
    expect(runtimeRefinement).toMatchObject({
      type: sourceRefinement.type,
      required: sourceRefinement.required,
    });
    expect(openness(runtimeRefinement)).toBe(openness(sourceRefinement));

    // Repository-local refs must be bundled because MCP consumers do not have
    // an AdCP schema registry attached to tools/list.
    for (const runtime of tools.values()) {
      expect(JSON.stringify(runtime)).not.toContain('"$ref":"/schemas/');
    }
    const brand = resolveLocalRef(list, list.properties.brand);
    expect(brand).toMatchObject({ required: ['domain'] });
    expect(openness(brand)).toBe(true);
    const fields = resolveLocalRef(list, list.properties.fields);
    expect(fields).toMatchObject({ minItems: 1, uniqueItems: true });
    // The field names are media-buy/product-field.json, bundled as its own definition.
    expect(resolveLocalRef(list, fields.items)).toMatchObject({
      enum: expect.arrayContaining(['product_id', 'format_options', 'pricing_options']),
    });
    expect(openness(resolveLocalRef(list, list.properties.criteria)))
      .toBe(openness(sourceSchema('product-discovery-criteria')));
    expect(resolveLocalRef(refineTool, refineTool.properties.refinements.items))
      .toMatchObject({
        required: ['proposal_id'],
        // Definition annotations are intentionally stripped from tools/list;
        // dispatch still applies the source-schema default semantics.
        properties: { action: { enum: ['revise', 'finalize', 'extend_hold'] } },
        oneOf: expect.any(Array),
      });
    const declineTool = tools.get('decline_proposals')!;
    const decline = resolveLocalRef(declineTool, declineTool.properties.declines.items);
    expect(decline).toMatchObject({ required: ['proposal_id', 'reason'] });
    expect(openness(decline)).toBe(openness(sourceSchema('decline-proposals-request').properties.declines.items));
  });

  it('bundles each tools/list input schema as a valid standalone document', () => {
    const ajv = new Ajv({ strict: false, validateFormats: false });
    for (const tool of productDiscoveryAliasToolDefinitions()) {
      expect(() => ajv.compile(tool.inputSchema), tool.name).not.toThrow();
    }
  });

  it('inlines single-use definitions without changing any dereferenced tools/list schema', () => {
    for (const fileName of [
      'list-products-request',
      'request-proposals-request',
      'refine-proposals-request',
      'decline-proposals-request',
      'buy-products-request',
      'accept-proposal-request',
      'control-media-buy-request',
    ]) {
      const inlined = loadProductDiscoveryInputSchema(fileName);
      const shared = loadProductDiscoveryInputSchema(fileName, { inlineSingleUse: false });
      expect(JSON.stringify(inlined).length, fileName).toBeLessThan(JSON.stringify(shared).length);
      expect(dereference(inlined), fileName).toEqual(dereference(shared));
    }
  });

  it('keeps compact discovery within its tools/list context budget', () => {
    const tools = productDiscoveryAliasToolDefinitions().filter(tool => (
      ['list_products', 'request_proposals', 'refine_proposals', 'decline_proposals'].includes(tool.name)
    ));
    for (const tool of tools) {
      expect(tool.inputSchema).not.toHaveProperty('$id');
      expect(tool.inputSchema).not.toHaveProperty('title');
      expect(tool.inputSchema).not.toHaveProperty('description');
    }
    const totalBytes = tools.reduce(
      (sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool.inputSchema)),
      0,
    );
    // Structured targeting and acceptance preflight are intentionally present
    // on listing, proposal, and revision requests. Standalone MCP schemas must
    // bundle those refs, so retain strict validation while keeping the
    // four-tool surface bounded. targeting_overlay.collection_selection (the
    // committed collection-selection echo contract) bundles ~0.4 KiB into
    // each of the four tools; 133 → 135 KiB carries collection selection and
    // 135 → 138 KiB carries product-scoped daypart timezone modes and exact
    // IANA subsets through shared, SDK-safe schemas. These are measured,
    // deliberate increases, not headroom for incidental growth. Geographic
    // coverage offer filters share the proximity value shape, request-only
    // targeting adds nullable command wrappers, and structured package
    // frequency-cap requirements add their shared SDK-safe enum definitions,
    // and aggregate MediaBuy cap discovery adds its root value and support
    // closure; the measured four-tool surface was 151.06 KiB, bounded at
    // 152 KiB. Experimental minute-resolution dayparts add the clock-time
    // pair, its exclusion, and the time_granularity requirement to the shared
    // daypart graph (~0.45 KiB per tool; 152.93 KiB measured), bounded at
    // 154 KiB. Experimental response collections (#8137) add the
    // include_collections flag and the response-level collections array with
    // its ResponseCollection item to the four tools (+2,802 bytes; 155.67 KiB
    // measured), bounded at 156 KiB. The experimental extend_hold refinement
    // action adds one enum value and one revise-field-forbidding arm to
    // refine_proposals (+836 bytes; 156.78 KiB measured). Experimental
    // opportunity.later_proposals consent on the shared opportunity context
    // reaches request_proposals and decline_proposals, and decline_proposals
    // gains the empty-declines-with-opportunity rule (+1,302 bytes on the
    // pre-merge budget; 161,843 bytes / 158.05 KiB measured), bounded at 159 KiB.
    // Experimental collection_lists / collection_lists_exclude add two short
    // array properties and their requirement keys to the shared targeting
    // graph; with open opportunities on main, 163,607 bytes / 159.77 KiB
    // measured, bounded at 160 KiB.
    // Core gender adds its shared predicate and overlay support; merged
    // discovery measures 165,140 bytes / 161.27 KiB, bounded at the next KiB
    // without relaxing standalone-schema parity. Naming repeated scalar
    // constraints (#8525) makes them shared definitions in the bundled tools;
    // 169,806 bytes / 165.83 KiB measured. Naming every remaining repeat
    // brings it to 172,361 bytes / 168.32 KiB, and pointing every site at one
    // definition to 173,355 bytes / 169.29 KiB. Inlining each definition
    // that only one site references removes its $defs key and its pointer;
    // shared definitions stay in $defs, and the dereferenced schemas are
    // unchanged: 146,682 bytes / 143.24 KiB measured, bounded at 144 KiB.
    // Giving each cross-document reference target a document of its own
    // adds those documents as definitions, with the same content once refs
    // are expanded: 143,454 bytes / 140.09 KiB measured. Merged with the 4.0
    // line (main's #8512 size caps), 143,754 bytes / 140.38 KiB measured.
    // Merged with #9220 after main's 145de80ba4 (Dutch postal systems, #9592),
    // 148,017 bytes / 144.55 KiB measured, bounded at 145 KiB.
    expect(totalBytes).toBeLessThanOrEqual(145 * 1024);

    const list = tools.find(tool => tool.name === 'list_products')!.inputSchema as JsonSchema;
    const criteria = resolveLocalRef(list, list.properties.criteria);
    expect(criteria.properties.offer_filters).toBeDefined();
    expect(criteria.properties.targeting_overlay).toBeDefined();
    expect(criteria.properties.required_overlay_support).toBeDefined();
    const targeting = resolveLocalRef(list, criteria.properties.targeting_overlay);
    // geo_places is core/targeting-geo-places.json, bundled as its own definition.
    expect(resolveLocalRef(list, targeting.properties.geo_places).items).toMatchObject({
      type: 'object',
      'x-adcp-schema-uri': '/schemas/core/geo-place-area.json',
      additionalProperties: true,
    });
    const overlayRequirements = resolveLocalRef(list, criteria.properties.required_overlay_support);
    expect(overlayRequirements.properties.geo_places).toMatchObject({
      type: 'object',
      'x-adcp-schema-uri': '/schemas/core/geo-place-requirement.json',
      additionalProperties: true,
    });
    expect(overlayRequirements.properties.geo_regions.anyOf[1]).toMatchObject({
      type: 'object',
      'x-adcp-schema-uri': '/schemas/core/geo-region-requirement.json',
      additionalProperties: true,
    });

    const request = tools.find(tool => tool.name === 'request_proposals')!.inputSchema as JsonSchema;
    const requestCriteria = resolveLocalRef(request, request.properties.criteria);
    expect(requestCriteria.properties.targeting_overlay).toBeDefined();
    expect(requestCriteria.properties.required_overlay_support).toBeDefined();

    const refineTool = tools.find(tool => tool.name === 'refine_proposals')!.inputSchema as JsonSchema;
    const refinement = resolveLocalRef(refineTool, refineTool.properties.refinements.items);
    expect(refinement.properties.criteria).toBeDefined();
    expect(refinement.oneOf).toEqual(expect.arrayContaining([
      expect.objectContaining({
        properties: { action: expect.objectContaining({ const: 'revise' }) },
        anyOf: expect.arrayContaining([
          { required: ['ask'] },
          { required: ['criteria'] },
        ]),
      }),
    ]));
  });

  it('enforces URI formats from the normative source schema at dispatch', () => {
    expect(validateProductDiscoverySourceInput('request-proposals-request', {
      idempotency_key: 'format-check-key-1234',
      brand: { domain: 'format-check.example' },
      brief: 'Reach relevant buyers',
      push_notification_config: { url: 'not a uri' },
    })).toMatchObject({ field: 'push_notification_config.url' });
  });
});
