#!/usr/bin/env node

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MCP_PROTOCOL_VERSION = '2026-07-28';
const JSON_SCHEMA_DRAFT_07 = 'http://json-schema.org/draft-07/schema#';
const JSON_SCHEMA_2020_12 = 'https://json-schema.org/draft/2020-12/schema';
const SCHEMA_ORIGIN = 'https://adcontextprotocol.org';
const MAX_SCHEMA_DEPTH = 64;
const MAX_SCHEMA_OBJECTS = 10_000;
const MAX_SCHEMA_BYTES = 4 * 1024 * 1024;
const PRESENTATION_ANNOTATIONS = new Set([
  '$comment',
  'description',
  'enumDescriptions',
  'examples',
  'title',
  'x-tool-summary',
]);

// Annotations the schema lints read: x-entity (the storyboard context-entity
// lint and the named-schema checks) and x-concept (the same-schema checks).
// They tell neither a model nor a validator anything, so no projection
// carries them.
const LINT_ANNOTATIONS = new Set(['x-concept', 'x-entity']);

// Model prompt views communicate request shape while the parent role profile
// remains the validation authority. Omit low-signal primitive constraints and
// implementation extensions, but preserve properties, required fields,
// discriminators, enums, composition branches, and conditional structure.
const MODEL_CONTEXT_OMISSIONS = new Set([
  'default',
  'deprecated',
  'exclusiveMaximum',
  'exclusiveMinimum',
  'format',
  'maxItems',
  'maxLength',
  'maxProperties',
  'maximum',
  'minItems',
  'minLength',
  'minProperties',
  'minimum',
  'multipleOf',
  'pattern',
  'readOnly',
  'uniqueItems',
  'writeOnly',
]);

const POST_DRAFT_07_KEYWORDS = new Set([
  '$anchor',
  '$dynamicAnchor',
  '$dynamicRef',
  '$recursiveAnchor',
  '$recursiveRef',
  '$vocabulary',
  'contentSchema',
  'dependentRequired',
  'dependentSchemas',
  'maxContains',
  'minContains',
  'prefixItems',
  'unevaluatedItems',
  'unevaluatedProperties',
]);

const SINGLE_SCHEMA_KEYWORDS = new Set([
  'additionalProperties',
  'contains',
  'contentSchema',
  'else',
  'if',
  'not',
  'propertyNames',
  'then',
  'unevaluatedItems',
  'unevaluatedProperties',
]);

const SCHEMA_ARRAY_KEYWORDS = new Set([
  'allOf',
  'anyOf',
  'oneOf',
  'prefixItems',
]);

const SCHEMA_MAP_KEYWORDS = new Set([
  '$defs',
  'definitions',
  'dependentSchemas',
  'patternProperties',
  'properties',
]);

const REF_VALIDATION_SIBLINGS = new Set([
  ...SINGLE_SCHEMA_KEYWORDS,
  ...SCHEMA_ARRAY_KEYWORDS,
  ...SCHEMA_MAP_KEYWORDS,
  'additionalItems',
  'const',
  'dependencies',
  'enum',
  'exclusiveMaximum',
  'exclusiveMinimum',
  'format',
  'items',
  'maxContains',
  'maximum',
  'maxItems',
  'maxLength',
  'maxProperties',
  'minContains',
  'minimum',
  'minItems',
  'minLength',
  'minProperties',
  'multipleOf',
  'pattern',
  'required',
  'type',
  'uniqueItems',
]);

function clone(value) {
  return structuredClone(value);
}

function mergeSchemaMap(target, key, additions) {
  if (Object.keys(additions).length === 0) return;
  const existing = target[key];
  if (existing !== undefined && (typeof existing !== 'object' || existing === null || Array.isArray(existing))) {
    throw new Error(`${key} must be an object`);
  }
  const merged = { ...(existing || {}) };
  for (const [name, schema] of Object.entries(additions)) {
    if (Object.hasOwn(merged, name)) {
      throw new Error(`Cannot project duplicate ${key} entry ${JSON.stringify(name)}`);
    }
    merged[name] = schema;
  }
  target[key] = merged;
}

function forEachChildSchema(node, visit) {
  if (typeof node === 'boolean' || !node || typeof node !== 'object' || Array.isArray(node)) return;

  for (const [key, value] of Object.entries(node)) {
    if (key === 'items') {
      if (Array.isArray(value)) {
        for (const [index, item] of value.entries()) visit(item, ['items', String(index)]);
      } else if (typeof value === 'boolean' || (value && typeof value === 'object')) {
        visit(value, ['items']);
      }
      continue;
    }
    if (key === 'dependencies' && value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [name, dependency] of Object.entries(value)) {
        if (!Array.isArray(dependency)) visit(dependency, ['dependencies', name]);
      }
      continue;
    }
    if (SINGLE_SCHEMA_KEYWORDS.has(key) && (typeof value === 'boolean' || (value && typeof value === 'object'))) {
      visit(value, [key]);
      continue;
    }
    if (SCHEMA_ARRAY_KEYWORDS.has(key) && Array.isArray(value)) {
      for (const [index, schema] of value.entries()) visit(schema, [key, String(index)]);
      continue;
    }
    if (SCHEMA_MAP_KEYWORDS.has(key) && value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [name, schema] of Object.entries(value)) visit(schema, [key, name]);
    }
  }
}

function appendPointer(pointer, segments) {
  return pointer + segments.map(segment => `/${pointerSegment(segment)}`).join('');
}

function walkSchema(root, visit, depth = 1, pointer = '') {
  visit(root, depth, pointer);
  forEachChildSchema(root, (child, segments) => {
    walkSchema(child, visit, depth + 1, appendPointer(pointer, segments));
  });
}

function assertDraft07SourceSchema(schema, label) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error(`${label} must be a draft-07 schema object`);
  }
  if (schema.$schema !== JSON_SCHEMA_DRAFT_07) {
    throw new Error(
      `${label} must declare exact source dialect ${JSON.stringify(JSON_SCHEMA_DRAFT_07)}`
    );
  }

  walkSchema(schema, (node, _depth, pointer) => {
    if (typeof node === 'boolean' || !node || typeof node !== 'object') return;
    if (Object.hasOwn(node, '$schema') && node.$schema !== JSON_SCHEMA_DRAFT_07) {
      throw new Error(
        `${label}${pointer || '#'} changes schema dialect to ${JSON.stringify(node.$schema)}`
      );
    }
    const unsupported = Object.keys(node).find(key => POST_DRAFT_07_KEYWORDS.has(key));
    if (unsupported) {
      throw new Error(
        `${label}${pointer || '#'} uses post-draft-07 keyword ${JSON.stringify(unsupported)}`
      );
    }
  });
}

function collectLegacyDefinitionPointers(schema) {
  const pointers = new Set();
  walkSchema(schema, (node, _depth, pointer) => {
    if (typeof node === 'object' && node !== null && Object.hasOwn(node, 'definitions')) {
      pointers.add(appendPointer(pointer, ['definitions']));
    }
  });
  return pointers;
}

function rewriteLocalDefinitionRef(ref, legacyDefinitionPointers) {
  const hashIndex = ref.indexOf('#/');
  if (hashIndex === -1) return ref;

  const prefix = ref.slice(0, hashIndex);
  const segments = ref.slice(hashIndex + 2).split('/');
  let sourcePointer = '';
  for (let index = 0; index < segments.length; index++) {
    sourcePointer += `/${segments[index]}`;
    if (legacyDefinitionPointers.has(sourcePointer)) segments[index] = '$defs';
  }
  return `${prefix}#/${segments.join('/')}`;
}

/**
 * Convert a draft-07 schema node to its semantics-equivalent 2020-12 shape.
 *
 * This deliberately walks only schema-bearing keywords. Annotation payloads
 * such as examples and default are copied byte-for-byte, even when their data
 * happens to contain keys named `$schema`, `items`, or `dependencies`.
 *
 * The projection does not introduce `unevaluatedProperties` or otherwise
 * tighten the accepted instance set. Contract tightening belongs to the AdCP
 * 4.0 source-dialect migration, not the 3.2 MCP transport projection.
 */
function projectDraft07Node(node, legacyDefinitionPointers = collectLegacyDefinitionPointers(node)) {
  if (typeof node === 'boolean') return node;
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    throw new Error('JSON Schema nodes must be objects or booleans');
  }

  if (typeof node.$ref === 'string') {
    const unsafeSibling = Object.keys(node).find(key => key !== '$ref' && REF_VALIDATION_SIBLINGS.has(key));
    if (unsafeSibling) {
      throw new Error(
        `Cannot preserve draft-07 $ref semantics with validation sibling ${JSON.stringify(unsafeSibling)}`
      );
    }
  }

  const projected = {};
  let legacyDefinitions;
  let legacyDependencies;
  let legacyAdditionalItems;

  for (const [key, value] of Object.entries(node)) {
    if (key === '$schema') {
      projected.$schema = JSON_SCHEMA_2020_12;
      continue;
    }
    if (key === '$ref' && typeof value === 'string') {
      projected.$ref = rewriteLocalDefinitionRef(value, legacyDefinitionPointers);
      continue;
    }
    if (key === 'definitions') {
      legacyDefinitions = value;
      continue;
    }
    if (key === 'dependencies') {
      legacyDependencies = value;
      continue;
    }
    if (key === 'additionalItems') {
      legacyAdditionalItems = value;
      continue;
    }
    if (key === 'items' && Array.isArray(value)) {
      projected.prefixItems = value.map(schema => projectDraft07Node(schema, legacyDefinitionPointers));
      continue;
    }
    if (key === 'items' && (typeof value === 'boolean' || (value && typeof value === 'object'))) {
      projected.items = projectDraft07Node(value, legacyDefinitionPointers);
      continue;
    }
    if (SINGLE_SCHEMA_KEYWORDS.has(key) && (typeof value === 'boolean' || (value && typeof value === 'object'))) {
      projected[key] = projectDraft07Node(value, legacyDefinitionPointers);
      continue;
    }
    if (SCHEMA_ARRAY_KEYWORDS.has(key) && Array.isArray(value)) {
      projected[key] = value.map(schema => projectDraft07Node(schema, legacyDefinitionPointers));
      continue;
    }
    if (SCHEMA_MAP_KEYWORDS.has(key) && value && typeof value === 'object' && !Array.isArray(value)) {
      projected[key] = Object.fromEntries(
        Object.entries(value).map(([name, schema]) => [
          name,
          projectDraft07Node(schema, legacyDefinitionPointers),
        ])
      );
      continue;
    }
    projected[key] = clone(value);
  }

  if (legacyDefinitions !== undefined) {
    if (!legacyDefinitions || typeof legacyDefinitions !== 'object' || Array.isArray(legacyDefinitions)) {
      throw new Error('definitions must be an object');
    }
    mergeSchemaMap(
      projected,
      '$defs',
      Object.fromEntries(
        Object.entries(legacyDefinitions).map(([name, schema]) => [
          name,
          projectDraft07Node(schema, legacyDefinitionPointers),
        ])
      )
    );
  }

  if (legacyDependencies !== undefined) {
    if (!legacyDependencies || typeof legacyDependencies !== 'object' || Array.isArray(legacyDependencies)) {
      throw new Error('dependencies must be an object');
    }
    const dependentRequired = {};
    const dependentSchemas = {};
    for (const [name, dependency] of Object.entries(legacyDependencies)) {
      if (Array.isArray(dependency)) {
        dependentRequired[name] = clone(dependency);
      } else {
        dependentSchemas[name] = projectDraft07Node(dependency, legacyDefinitionPointers);
      }
    }
    mergeSchemaMap(projected, 'dependentRequired', dependentRequired);
    mergeSchemaMap(projected, 'dependentSchemas', dependentSchemas);
  }

  if (legacyAdditionalItems !== undefined && projected.prefixItems !== undefined) {
    projected.items = typeof legacyAdditionalItems === 'boolean'
      ? legacyAdditionalItems
      : projectDraft07Node(legacyAdditionalItems, legacyDefinitionPointers);
  }

  return projected;
}

function pointerSegment(value) {
  return value.replace(/~/g, '~0').replace(/\//g, '~1');
}

function definitionKey(sourceDir, filename) {
  const relative = path.relative(sourceDir, filename).split(path.sep).join('/');
  return `external:${relative}`;
}

function parseExternalRef(ref, currentFile, sourceDir) {
  const hashIndex = ref.indexOf('#');
  const resource = hashIndex === -1 ? ref : ref.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? '' : ref.slice(hashIndex + 1);
  let resolved;

  if (resource.startsWith('/schemas/')) {
    resolved = path.resolve(sourceDir, resource.slice('/schemas/'.length));
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(resource)) {
    const url = new URL(resource);
    const marker = '/schemas/';
    const markerIndex = url.pathname.indexOf(marker);
    if (url.protocol !== 'https:' || markerIndex === -1) {
      throw new Error(`Unsupported external schema reference ${JSON.stringify(ref)}`);
    }
    resolved = path.resolve(sourceDir, decodeURIComponent(url.pathname.slice(markerIndex + marker.length)));
  } else {
    resolved = path.resolve(path.dirname(currentFile), resource);
  }

  const relative = path.relative(sourceDir, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Schema reference escapes source root: ${JSON.stringify(ref)}`);
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`Referenced schema does not exist: ${JSON.stringify(ref)} from ${currentFile}`);
  }
  return { resolved, fragment };
}

function compactDraft07Schema(rootSchema, rootFile, sourceDir, { rootId } = {}) {
  assertDraft07SourceSchema(rootSchema, rootFile);
  if (rootId !== undefined && (typeof rootId !== 'string' || rootId.length === 0)) {
    throw new Error('rootId must be a non-empty string');
  }
  const externalDefinitions = {};
  const bundledFiles = new Map();

  function localRef(fragment, currentKey) {
    if (!currentKey) return `#${fragment}`;
    const base = `#/definitions/${pointerSegment(currentKey)}`;
    const rootBase = rootId || '';
    if (!fragment) return `${rootBase}${base}`;
    if (!fragment.startsWith('/')) {
      throw new Error(`Unsupported anchor reference #${fragment} in ${currentKey}`);
    }
    return `${rootBase}${base}${fragment}`;
  }

  function rewriteRef(ref, currentFile, currentKey) {
    if (ref.startsWith('#')) return localRef(ref.slice(1), currentKey);

    const { resolved, fragment } = parseExternalRef(ref, currentFile, sourceDir);
    if (resolved === rootFile) return `${currentKey && rootId ? rootId : ''}#${fragment}`;
    if (resolved === currentFile) return localRef(fragment, currentKey);

    const key = definitionKey(sourceDir, resolved);
    if (!bundledFiles.has(resolved)) {
      bundledFiles.set(resolved, key);
      externalDefinitions[key] = true;
      const referenced = JSON.parse(fs.readFileSync(resolved, 'utf8'));
      assertDraft07SourceSchema(referenced, resolved);
      if (!rootId) delete referenced.$id;
      delete referenced.$schema;
      externalDefinitions[key] = rewriteNode(referenced, resolved, key);
    }
    const base = `#/definitions/${pointerSegment(key)}`;
    const rootBase = currentKey && rootId ? rootId : '';
    return fragment
      ? `${rootBase}${base}${fragment.startsWith('/') ? fragment : `#${fragment}`}`
      : `${rootBase}${base}`;
  }

  function rewriteNode(node, currentFile, currentKey) {
    if (typeof node === 'boolean') return node;
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      throw new Error('JSON Schema nodes must be objects or booleans');
    }

    const rewritten = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string') {
        rewritten.$ref = rewriteRef(value, currentFile, currentKey);
        continue;
      }
      if (key === 'items') {
        rewritten.items = Array.isArray(value)
          ? value.map(schema => rewriteNode(schema, currentFile, currentKey))
          : rewriteNode(value, currentFile, currentKey);
        continue;
      }
      if (key === 'dependencies' && value && typeof value === 'object' && !Array.isArray(value)) {
        rewritten.dependencies = Object.fromEntries(
          Object.entries(value).map(([name, dependency]) => [
            name,
            Array.isArray(dependency) ? clone(dependency) : rewriteNode(dependency, currentFile, currentKey),
          ])
        );
        continue;
      }
      if (SINGLE_SCHEMA_KEYWORDS.has(key) && (typeof value === 'boolean' || (value && typeof value === 'object'))) {
        rewritten[key] = rewriteNode(value, currentFile, currentKey);
        continue;
      }
      if (SCHEMA_ARRAY_KEYWORDS.has(key) && Array.isArray(value)) {
        rewritten[key] = value.map(schema => rewriteNode(schema, currentFile, currentKey));
        continue;
      }
      if (SCHEMA_MAP_KEYWORDS.has(key) && value && typeof value === 'object' && !Array.isArray(value)) {
        rewritten[key] = Object.fromEntries(
          Object.entries(value).map(([name, schema]) => [name, rewriteNode(schema, currentFile, currentKey)])
        );
        continue;
      }
      rewritten[key] = clone(value);
    }
    return rewritten;
  }

  const bundled = rewriteNode(rootSchema, rootFile, undefined);
  if (Object.keys(externalDefinitions).length > 0) {
    if (bundled.definitions && (typeof bundled.definitions !== 'object' || Array.isArray(bundled.definitions))) {
      throw new Error('definitions must be an object');
    }
    bundled.definitions = { ...(bundled.definitions || {}), ...externalDefinitions };
  }
  return bundled;
}

function collectExternalRefs(schema) {
  const documentIds = new Set();
  walkSchema(schema, node => {
    if (typeof node === 'object' && node !== null && typeof node.$id === 'string') {
      documentIds.add(node.$id.split('#', 1)[0]);
    }
  });
  const refs = [];
  walkSchema(schema, node => {
    if (typeof node !== 'object' || node === null) return;
    for (const keyword of ['$ref', '$dynamicRef', '$recursiveRef']) {
      const value = node[keyword];
      if (typeof value !== 'string' || value.startsWith('#')) continue;
      const resource = value.split('#', 1)[0];
      if (!documentIds.has(resource)) refs.push(value);
    }
  });
  return refs;
}

function resolvePointer(document, ref) {
  if (ref === '#') return document;
  if (!ref.startsWith('#/')) return undefined;
  let current = document;
  for (const rawSegment of ref.slice(2).split('/')) {
    const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

const MCP_DISCOVERY_ROOT_CONSTRAINTS = [
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
];

function collectRootConstraintPropertyNames(schema) {
  const propertyNames = new Set();

  function visit(node) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    if (Array.isArray(node.required)) {
      for (const name of node.required) {
        if (typeof name === 'string') propertyNames.add(name);
      }
    }
    if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
      for (const name of Object.keys(node.properties)) propertyNames.add(name);
    }
    for (const keyword of MCP_DISCOVERY_ROOT_CONSTRAINTS) {
      const value = node[keyword];
      if (Array.isArray(value)) value.forEach(visit);
      else visit(value);
    }
  }

  for (const keyword of MCP_DISCOVERY_ROOT_CONSTRAINTS) {
    const value = schema[keyword];
    if (Array.isArray(value)) value.forEach(visit);
    else visit(value);
  }
  return propertyNames;
}

function rootConstraintDescriptions(schema, propertyNames) {
  return new Map([...propertyNames].flatMap(name => {
    const description = schema.properties?.[name]?.description;
    return typeof description === 'string' ? [[name, description]] : [];
  }));
}

function restoreRootConstraintDescriptions(schema, descriptions) {
  for (const [name, description] of descriptions) {
    const property = schema.properties?.[name];
    if (property && typeof property === 'object' && !Array.isArray(property)) {
      property.description = description;
    }
  }
  return schema;
}

function uniqueSchemas(schemas) {
  const seen = new Set();
  return schemas.filter(schema => {
    const key = JSON.stringify(schema);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function combinePropertySchemas(schemas, keyword) {
  const unique = uniqueSchemas(schemas);
  if (unique.length === 1) return clone(unique[0]);
  return { [keyword]: clone(unique) };
}

function directObjectSurface(schema, root, seenRefs = new Set()) {
  const propertyCandidates = new Map();
  const required = new Set();

  function collect(node, refs) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    if (typeof node.$ref === 'string') {
      if (!refs.has(node.$ref)) {
        const target = resolvePointer(root, node.$ref);
        if (!target || typeof target !== 'object' || Array.isArray(target)) {
          throw new Error(`MCP discovery object branch does not resolve: ${node.$ref}`);
        }
        collect(target, new Set([...refs, node.$ref]));
      }
    }
    if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
      for (const [name, propertySchema] of Object.entries(node.properties)) {
        if (!propertyCandidates.has(name)) propertyCandidates.set(name, []);
        propertyCandidates.get(name).push(propertySchema);
      }
    }
    if (Array.isArray(node.required)) {
      for (const name of node.required) required.add(name);
    }
    if (Array.isArray(node.allOf)) {
      for (const branch of node.allOf) collect(branch, refs);
    }
  }

  collect(schema, seenRefs);
  return {
    properties: Object.fromEntries([...propertyCandidates].map(([name, candidates]) => [
      name,
      combinePropertySchemas(candidates, 'allOf'),
    ])),
    required,
  };
}

function unionObjectSurface(branches, root) {
  const surfaces = branches.map(branch => directObjectSurface(branch, root));
  const propertyNames = new Set();
  for (const surface of surfaces) {
    for (const name of Object.keys(surface.properties)) propertyNames.add(name);
  }
  const required = surfaces.length === 0
    ? new Set()
    : new Set([...surfaces[0].required].filter(name => (
      surfaces.every(surface => surface.required.has(name))
    )));
  return {
    properties: Object.fromEntries([...propertyNames].map(name => [
      name,
      combinePropertySchemas(surfaces.map(surface => (
        Object.hasOwn(surface.properties, name) ? surface.properties[name] : {}
      )), 'anyOf'),
    ])),
    required,
  };
}

function mergeDiscoverySurface(projected, surface, propertyKeyword) {
  projected.properties ||= {};
  for (const [name, propertySchema] of Object.entries(surface.properties)) {
    if (!Object.hasOwn(projected.properties, name)) {
      projected.properties[name] = propertyKeyword
        ? combinePropertySchemas([propertySchema], propertyKeyword)
        : clone(propertySchema);
    }
  }
  const required = new Set(Array.isArray(projected.required) ? projected.required : []);
  for (const name of surface.required) required.add(name);
  if (required.size > 0) projected.required = [...required];
}

/**
 * Project a canonical request schema into an MCP tools/list discovery hint.
 *
 * Anthropic rejects tool input schemas with root allOf/anyOf/oneOf. The wire
 * schema remains authoritative at call time, so this host-facing view:
 *   1. inlines the optional version-envelope properties;
 *   2. drops root conditionals and negations that cannot be expressed safely;
 *   3. leaves every nested combinator intact.
 *
 * Do not use this projection for canonical request validation.
 */
function projectMcpDiscoveryInputSchemaWithGuidance(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || schema.type !== 'object') {
    throw new Error('MCP discovery input schemas must have an object root');
  }

  const projected = clone(schema);
  const rootConstraintProperties = collectRootConstraintPropertyNames(projected);
  const allOfPropertyCandidates = new Map();
  const allOfRequired = new Set();
  for (const branch of projected.allOf || []) {
    if (!branch || typeof branch !== 'object' || Array.isArray(branch)) continue;
    if (typeof branch.$ref === 'string' && branch.$ref.includes('version-envelope.json')) {
      const envelope = resolvePointer(projected, branch.$ref);
      if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
        throw new Error(`MCP discovery version envelope does not resolve: ${branch.$ref}`);
      }
      const envelopeProperties = envelope.properties;
      if (!envelopeProperties || typeof envelopeProperties !== 'object' || Array.isArray(envelopeProperties)) {
        throw new Error(`MCP discovery version envelope has no properties: ${branch.$ref}`);
      }
      for (const name of Object.keys(envelopeProperties)) rootConstraintProperties.add(name);
      projected.properties = {
        ...clone(envelopeProperties),
        ...(projected.properties || {}),
      };
      continue;
    }

    const surface = directObjectSurface(branch, projected);
    for (const [name, propertySchema] of Object.entries(surface.properties)) {
      rootConstraintProperties.add(name);
      if (!allOfPropertyCandidates.has(name)) allOfPropertyCandidates.set(name, []);
      allOfPropertyCandidates.get(name).push(propertySchema);
    }
    for (const name of surface.required) allOfRequired.add(name);
    for (const keyword of ['anyOf', 'oneOf']) {
      if (!Array.isArray(branch[keyword])) continue;
      const unionSurface = unionObjectSurface(branch[keyword], projected);
      for (const [name, propertySchema] of Object.entries(unionSurface.properties)) {
        rootConstraintProperties.add(name);
        if (!allOfPropertyCandidates.has(name)) allOfPropertyCandidates.set(name, []);
        allOfPropertyCandidates.get(name).push(propertySchema);
      }
      for (const name of unionSurface.required) allOfRequired.add(name);
    }
  }

  mergeDiscoverySurface(projected, {
    properties: Object.fromEntries([...allOfPropertyCandidates].map(([name, candidates]) => [
      name,
      combinePropertySchemas(candidates, 'allOf'),
    ])),
    required: allOfRequired,
  });
  for (const keyword of ['anyOf', 'oneOf']) {
    if (Array.isArray(projected[keyword])) {
      mergeDiscoverySurface(projected, unionObjectSurface(projected[keyword], projected));
    }
  }

  for (const keyword of MCP_DISCOVERY_ROOT_CONSTRAINTS) delete projected[keyword];
  // A discriminator is only meaningful alongside its root oneOf. Leaving it
  // behind makes otherwise-permissive validators such as Ajv reject the schema
  // at compile time after the discovery-only oneOf is removed.
  delete projected.discriminator;
  return {
    schema: projected,
    rootConstraintProperties,
  };
}

function projectMcpDiscoveryInputSchema(schema) {
  return projectMcpDiscoveryInputSchemaWithGuidance(schema).schema;
}

function assertLocalRefsResolve(schema) {
  const resources = new Map();
  walkSchema(schema, node => {
    if (typeof node === 'object' && node !== null && typeof node.$id === 'string') {
      resources.set(node.$id.split('#', 1)[0], node);
    }
  });
  let count = 0;
  walkSchema(schema, node => {
    if (typeof node !== 'object' || node === null || typeof node.$ref !== 'string') return;
    const hashIndex = node.$ref.indexOf('#');
    const resourceId = hashIndex === -1 ? node.$ref : node.$ref.slice(0, hashIndex);
    const fragment = hashIndex === -1 ? '#' : node.$ref.slice(hashIndex);
    const resource = resourceId ? resources.get(resourceId) : schema;
    if (!resource) throw new Error(`External $ref remains: ${node.$ref}`);
    if (resolvePointer(resource, fragment) === undefined) {
      throw new Error(`Unresolved local $ref: ${node.$ref}`);
    }
    count++;
  });
  return count;
}

function measureSchema(schema) {
  let objectCount = 0;
  let depth = 0;

  function visit(value, currentDepth) {
    depth = Math.max(depth, currentDepth);
    if (value === null || typeof value !== 'object') return;
    if (!Array.isArray(value)) objectCount++;
    for (const child of Object.values(value)) visit(child, currentDepth + 1);
  }

  visit(schema, 1);
  return {
    bytes: Buffer.byteLength(JSON.stringify(schema)),
    depth,
    objectCount,
  };
}

/**
 * Remove presentation-only annotations without changing validation semantics.
 * Walk only schema-bearing keywords so payloads in const/default/enum values
 * are never rewritten merely because they contain a key named "description".
 */
function stripLintAnnotations(schema) {
  walkSchema(schema, node => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    for (const annotation of LINT_ANNOTATIONS) delete node[annotation];
  });
  return schema;
}

function stripPresentationAnnotations(schema) {
  const stripped = clone(schema);
  walkSchema(stripped, node => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    for (const annotation of PRESENTATION_ANNOTATIONS) delete node[annotation];
  });
  return stripped;
}

/** True for `{ required: [...] }` or an `anyOf` of only such clauses. */
function isNamedRejection(not) {
  const requiredOnly = value => value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === 1 && Array.isArray(value.required);
  if (requiredOnly(not)) return true;
  return Boolean(not) && typeof not === 'object' && Object.keys(not).length === 1
    && Array.isArray(not.anyOf) && not.anyOf.length > 0 && not.anyOf.every(requiredOnly);
}

/** True for an `allOf` member that only rejects names: `{ not: <named rejection> }`. */
function isNamedRejectionSchema(schema) {
  return Boolean(schema) && typeof schema === 'object' && !Array.isArray(schema)
    && Object.keys(schema).length === 1 && isNamedRejection(schema.not);
}

function stripModelContextAnnotations(schema) {
  const stripped = stripPresentationAnnotations(schema);
  // A rejection list written once in its own document arrives as a root
  // definition that only rejects names; a reference to it is the same
  // validation as an inline named rejection.
  const rejectionRefs = new Set(Object.entries(stripped.$defs || {})
    .filter(([, definition]) => isNamedRejectionSchema(definition))
    .map(([name]) => `#/$defs/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`));
  const isRejectionMember = member => isNamedRejectionSchema(member)
    || (Boolean(member) && typeof member === 'object' && Object.keys(member).length === 1
      && rejectionRefs.has(member.$ref));
  walkSchema(stripped, node => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    for (const keyword of MODEL_CONTEXT_OMISSIONS) delete node[keyword];
    // Arbitrary implementation extensions are not safe model-authored input.
    // A schema may explicitly opt a negotiated, closed extension surface into
    // model context; canonical validation always retains the source contract.
    if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties) && node.properties.ext) {
      if (node.properties.ext['x-adcp-model-context'] === 'include') {
        node.properties.ext = { type: 'object', additionalProperties: true };
      } else {
        delete node.properties.ext;
        if (Array.isArray(node.required)) {
          node.required = node.required.filter(name => name !== 'ext');
          if (node.required.length === 0) delete node.required;
        }
      }
    }
    // Exact const values and homogeneous enums already communicate their JSON
    // types. Mixed enums retain type because it still narrows the listed values.
    if (Object.hasOwn(node, 'const')) delete node.type;
    // Closed-object enforcement belongs to the validation profile; the
    // declared property list communicates the prompt shape. Boolean true is
    // JSON Schema's default, so omit that redundant spelling as well. Retain
    // schema-valued additionalProperties to describe typed dictionary values.
    if (typeof node.additionalProperties === 'boolean') delete node.additionalProperties;
    // A named rejection (`not` over required names only, beside declared
    // properties) is validation, like the bounds omitted above; the validation
    // profile keeps it. A bare `not` branch of a union is logic and stays.
    if (node.properties && isNamedRejection(node.not)) delete node.not;
    if (node.properties && Array.isArray(node.allOf)) {
      node.allOf = node.allOf.filter(member => !isRejectionMember(member));
      if (node.allOf.length === 0) delete node.allOf;
    }
    for (const keyword of Object.keys(node)) {
      if (keyword.startsWith('x-')) delete node[keyword];
    }
    // A homogeneous enum already communicates both the allowed values and
    // their primitive type. Keep the enum in the prompt view and omit the
    // redundant type keyword; the parent discovery profile remains the
    // validation authority. Mixed enums retain type because it still narrows
    // the otherwise-listed values.
    if (typeof node.type === 'string' && Array.isArray(node.enum) && node.enum.length > 0) {
      const matchesType = node.enum.every(value => {
        if (node.type === 'integer') return Number.isInteger(value);
        if (node.type === 'number') return typeof value === 'number' && Number.isFinite(value);
        if (node.type === 'null') return value === null;
        return typeof value === node.type;
      });
      if (matchesType) delete node.type;
    }
  });
  return stripped;
}

const MODEL_CONTEXT_INLINE_MARKER = 'x-adcp-model-context-inline';

/**
 * Inline root definitions that exist only to give SDK generators a stable
 * type name. The canonical and structural projections retain the named ref;
 * the prompt-only model-context projection does not need that codegen
 * indirection and pays a material size cost when it is repeated per tool.
 *
 * Draft-07 validation siblings on $ref are rejected before this pass, so any
 * siblings here are annotations and can safely override the definition's
 * annotations. Nested definitions are supported because compact bundling
 * places referenced source-schema definitions beneath external dictionary
 * entries such as #/$defs/external:core~1foo.json/$defs/NamedType.
 */
function inlineMarkedModelContextDefinitions(schema) {
  const inlined = clone(schema);
  const marked = new Map();
  const pointerSegment = value => value.replace(/~/g, '~0').replace(/\//g, '~1');

  function collect(node, pointer = '') {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((value, index) => collect(value, `${pointer}/${index}`));
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      const childPointer = `${pointer}/${pointerSegment(key)}`;
      if (key === '$defs' && value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [name, definition] of Object.entries(value)) {
          const definitionPointer = `${childPointer}/${pointerSegment(name)}`;
          if (
            definition
            && typeof definition === 'object'
            && !Array.isArray(definition)
            && definition[MODEL_CONTEXT_INLINE_MARKER] === true
          ) {
            marked.set(`#${definitionPointer}`, definition);
          }
          collect(definition, definitionPointer);
        }
      } else {
        collect(value, childPointer);
      }
    }
  }

  collect(inlined);
  if (marked.size === 0) return inlined;

  function visit(node, resolving = new Set()) {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(value => visit(value, resolving));

    if (typeof node.$ref === 'string' && marked.has(node.$ref)) {
      if (resolving.has(node.$ref)) {
        throw new Error(`Circular ${MODEL_CONTEXT_INLINE_MARKER} reference ${node.$ref}`);
      }
      const definition = marked.get(node.$ref);
      const { [MODEL_CONTEXT_INLINE_MARKER]: _marker, ...shape } = definition;
      const { $ref: _ref, ...annotations } = node;
      const nextResolving = new Set(resolving);
      nextResolving.add(node.$ref);
      return visit({ ...clone(shape), ...clone(annotations) }, nextResolving);
    }

    const result = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === '$defs' && value && typeof value === 'object' && !Array.isArray(value)) {
        const retained = Object.fromEntries(
          Object.entries(value)
            .filter(([, definition]) => !(
              definition
              && typeof definition === 'object'
              && !Array.isArray(definition)
              && definition[MODEL_CONTEXT_INLINE_MARKER] === true
            ))
            .map(([name, definition]) => [name, visit(definition, resolving)])
        );
        if (Object.keys(retained).length > 0) result[key] = retained;
      } else {
        result[key] = visit(value, resolving);
      }
    }
    return result;
  }

  return visit(inlined);
}

/**
 * Remove root $defs that became unreachable when projection removed fields or
 * root-only validation branches. Canonical schemas retain the complete graph.
 */
function pruneUnusedRootDefinitions(schema) {
  const pruned = clone(schema);
  const definitions = pruned.$defs;
  if (!definitions || typeof definitions !== 'object' || Array.isArray(definitions)) return pruned;

  const reachable = new Set();
  function visit(value, skipRootDefinitions = false) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.$ref === 'string' && value.$ref.startsWith('#/$defs/')) {
      const encodedName = value.$ref.slice('#/$defs/'.length).split('/')[0];
      const name = encodedName.replace(/~1/g, '/').replace(/~0/g, '~');
      if (Object.hasOwn(definitions, name) && !reachable.has(name)) {
        reachable.add(name);
        visit(definitions[name]);
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (!skipRootDefinitions || key !== '$defs') visit(child);
    }
  }

  visit(pruned, true);
  if (reachable.size === 0) delete pruned.$defs;
  else {
    pruned.$defs = Object.fromEntries(
      Object.entries(definitions).filter(([name]) => reachable.has(name))
    );
  }
  return pruned;
}

/**
 * In a projected schema with preserved document identities (rootId set),
 * cross-definition $refs within bundled sub-schemas are emitted as:
 *   rootId#/$defs/external:core~1targeting.json[/subpath]
 * Each embedded resource already carries its own canonical $id, which Ajv
 * and assertLocalRefsResolve/collectExternalRefs handle natively as registered
 * sub-resources. Rewriting these long root-anchored pointers to the embedded
 * resource's own $id URL (plus optional JSON-pointer fragment) saves ~100 bytes
 * per ref with no semantic change — the resolved node is identical.
 *
 * Safety constraints (fail-closed on ambiguity):
 *  - The def's $id must be an absolute https:// URL with no '#' character
 *  - The $id must appear exactly once across the entire projected schema
 *    (no duplicate or nested re-declaration of the same resource URL)
 *  - The $id must not equal rootId (the root schema's own URL)
 *  - The ref must begin with exactly rootId#/$defs/ (cross-def pointer form)
 * Fragment sub-paths (e.g. /oneOf/0) are appended as #/subpath on the target URL.
 */
function rewriteEmbeddedResourceRefs(projected, rootId) {
  const defs = projected.$defs;
  if (!defs || typeof defs !== 'object' || Array.isArray(defs)) return;

  // Count every absolute (fragment-free) $id occurrence in the whole schema
  // to detect duplicates and root collisions.
  const idCount = new Map();
  walkSchema(projected, node => {
    if (typeof node === 'object' && node !== null && typeof node.$id === 'string'
      && !node.$id.includes('#')) {
      const url = node.$id;
      idCount.set(url, (idCount.get(url) || 0) + 1);
    }
  });

  // Map each def name to its $id only when the $id is unambiguously unique.
  const defIdMap = new Map();
  for (const [defName, defSchema] of Object.entries(defs)) {
    if (
      defSchema && typeof defSchema === 'object'
      && typeof defSchema.$id === 'string'
      && defSchema.$id.startsWith('https://')
      && !defSchema.$id.includes('#')
      && defSchema.$id !== rootId
      && idCount.get(defSchema.$id) === 1
    ) {
      defIdMap.set(defName, defSchema.$id);
    }
  }
  if (defIdMap.size === 0) return;

  const refPrefix = `${rootId}#/$defs/`;
  walkSchema(projected, node => {
    if (typeof node !== 'object' || node === null || typeof node.$ref !== 'string') return;
    const ref = node.$ref;
    if (!ref.startsWith(refPrefix)) return;

    const rest = ref.slice(refPrefix.length);
    const slashIdx = rest.indexOf('/');
    const encodedKey = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    const subpath = slashIdx === -1 ? '' : rest.slice(slashIdx);

    const defName = encodedKey.replace(/~1/g, '/').replace(/~0/g, '~');
    const targetId = defIdMap.get(defName);
    if (!targetId) return; // no unique $id — leave this ref unchanged

    node.$ref = subpath ? `${targetId}#${subpath}` : targetId;
  });
}

function enforceSchemaBounds(schema, label) {
  const metrics = measureSchema(schema);
  if (metrics.depth > MAX_SCHEMA_DEPTH) {
    throw new Error(`${label} exceeds AdCP schema depth bound: ${metrics.depth} > ${MAX_SCHEMA_DEPTH}`);
  }
  if (metrics.objectCount > MAX_SCHEMA_OBJECTS) {
    throw new Error(`${label} exceeds AdCP schema object bound: ${metrics.objectCount} > ${MAX_SCHEMA_OBJECTS}`);
  }
  if (metrics.bytes > MAX_SCHEMA_BYTES) {
    throw new Error(`${label} exceeds AdCP schema byte budget: ${metrics.bytes} > ${MAX_SCHEMA_BYTES}`);
  }
  return metrics;
}

const DOCUMENT_ANNOTATION_KEYWORDS = new Set(['$schema', '$id', '$comment', 'title', 'description', 'examples']);

function isDocumentAnnotation(key) {
  return DOCUMENT_ANNOTATION_KEYWORDS.has(key) || key.startsWith('x-');
}

/**
 * The document a root-only composed discovery input stands for.
 *
 * A tool request document can name a task and carry its own annotations while
 * its validation is another document's: its root is a `$ref` to that document,
 * or an `allOf` whose single member is that `$ref`, beside annotations only.
 * Such a root has no `type: object`, which the discovery projection requires.
 * The discovery projection reads it as the composed document with the
 * composing document's annotations: that validates the same payloads and
 * projects to the same schema as a full copy would. Chains are followed; any
 * other root is returned unchanged. Output projections keep the composition,
 * which they already preserve.
 */
function followComposedRoot(schema, rootFile, sourceDir) {
  const seen = new Set([rootFile]);
  let current = { schema, rootFile };
  for (;;) {
    const root = current.schema;
    if (!root || typeof root !== 'object' || Array.isArray(root)) return current;
    const validation = Object.keys(root).filter(key => !isDocumentAnnotation(key));
    let ref;
    if (validation.length === 1 && validation[0] === '$ref') {
      ref = root.$ref;
    } else if (
      validation.length === 1
      && validation[0] === 'allOf'
      && Array.isArray(root.allOf)
      && root.allOf.length === 1
      && root.allOf[0]
      && typeof root.allOf[0] === 'object'
      && !Array.isArray(root.allOf[0])
      && Object.keys(root.allOf[0]).length === 1
    ) {
      ref = root.allOf[0].$ref;
    }
    if (typeof ref !== 'string' || ref.startsWith('#')) return current;
    const { resolved, fragment } = parseExternalRef(ref, current.rootFile, sourceDir);
    if (fragment || seen.has(resolved)) return current;
    seen.add(resolved);
    const target = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    if (!target || typeof target !== 'object' || Array.isArray(target)) return current;
    // The composing document's annotations replace the composed document's;
    // keys keep the order a full copy has, with the identity keys first.
    const merged = {};
    for (const [key, value] of Object.entries(root)) {
      if (key !== 'examples' && isDocumentAnnotation(key)) merged[key] = value;
    }
    for (const [key, value] of Object.entries(target)) {
      if (Object.hasOwn(merged, key)) continue;
      merged[key] = key === 'examples' && Object.hasOwn(root, 'examples') ? root.examples : value;
    }
    if (Object.hasOwn(root, 'examples') && !Object.hasOwn(merged, 'examples')) merged.examples = root.examples;
    current = { schema: merged, rootFile: resolved };
  }
}

function projectSourceSchema(
  sourceSchema,
  sourceFile,
  sourceDir,
  urlVersion,
  relativePath,
  annotationMode = 'full',
  schemaUrlPrefix = `${urlVersion}/mcp/${MCP_PROTOCOL_VERSION}`,
  discoveryInput = false,
  rewriteEmbeddedRefs = false,
) {
  const { schema, rootFile } = discoveryInput
    ? followComposedRoot(sourceSchema, sourceFile, sourceDir)
    : { schema: sourceSchema, rootFile: sourceFile };
  const projectionId = `${SCHEMA_ORIGIN}/schemas/${schemaUrlPrefix}/${relativePath}`;
  // Prompt-only model-context views intentionally omit document metadata and
  // are never validation registries. Validation projections and profiles keep
  // the complete compound-resource identity graph.
  const preserveDocumentIdentities = annotationMode !== 'model-context';
  const compact = compactDraft07Schema(
    schema,
    rootFile,
    sourceDir,
    preserveDocumentIdentities ? { rootId: projectionId } : undefined,
  );
  let projected = projectDraft07Node(compact);
  if (preserveDocumentIdentities) projected.$id = projectionId;
  let discoveryDescriptions = new Map();
  let discoveryRootDescription;
  if (discoveryInput) {
    const discovery = projectMcpDiscoveryInputSchemaWithGuidance(projected);
    discoveryRootDescription = discovery.schema.description;
    discoveryDescriptions = rootConstraintDescriptions(
      discovery.schema,
      discovery.rootConstraintProperties,
    );
    projected = discovery.schema;
  }
  if (annotationMode === 'structural') projected = stripPresentationAnnotations(projected);
  else if (annotationMode === 'model-context') {
    projected = inlineMarkedModelContextDefinitions(projected);
    projected = pruneUnusedRootDefinitions(stripModelContextAnnotations(projected));
  }
  else if (annotationMode !== 'full') throw new Error(`Unknown annotation mode ${JSON.stringify(annotationMode)}`);
  projected = stripLintAnnotations(projected);
  if (discoveryInput && annotationMode !== 'model-context') {
    restoreRootConstraintDescriptions(projected, discoveryDescriptions);
    if (typeof discoveryRootDescription === 'string') projected.description = discoveryRootDescription;
  }
  projected.$schema = JSON_SCHEMA_2020_12;
  walkSchema(projected, node => {
    if (
      typeof node === 'object'
      && node !== null
      && typeof node.$id === 'string'
      && node.$id.startsWith('/schemas/')
    ) {
      const versionPrefix = `/schemas/${urlVersion}/`;
      const relativeId = node.$id.startsWith(versionPrefix)
        ? node.$id.slice(versionPrefix.length)
        : node.$id.slice('/schemas/'.length);
      node.$id = `${SCHEMA_ORIGIN}${versionPrefix}${relativeId}`;
    }
  });
  projected.$id = projectionId;
  if (rewriteEmbeddedRefs && preserveDocumentIdentities) rewriteEmbeddedResourceRefs(projected, projectionId);
  if (annotationMode === 'model-context') {
    delete projected.$schema;
    delete projected.$id;
  }
  delete projected._bundled;

  const externalRefs = collectExternalRefs(projected);
  if (externalRefs.length > 0) {
    throw new Error(`MCP projection is not self-contained; external references remain: ${externalRefs.join(', ')}`);
  }
  assertLocalRefsResolve(projected);
  enforceSchemaBounds(projected, relativePath);
  return projected;
}

function writeJson(filename, value) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function uniqueStringSet(values, label, { required = false } = {}) {
  if (values === undefined && !required) return new Set();
  if (!Array.isArray(values) || values.some(value => typeof value !== 'string' || value.length === 0)) {
    throw new Error(`${label} must be an array of non-empty strings`);
  }
  const result = new Set(values);
  if (result.size !== values.length) throw new Error(`${label} must not contain duplicates`);
  return result;
}

/**
 * Select the exact runtime tool surface from a release manifest.
 *
 * implementedTools is the host's dispatch registry and is always the hard
 * upper bound. capabilityProtocols is a coarse protocol-family scope;
 * capabilityTools adds exact cross-protocol tools and per-session exceptions.
 * Protocol classification is ownership metadata, not dependency closure, so
 * this function never adds related tools implicitly.
 */
function selectRuntimeToolNames(manifest, {
  implementedTools,
  capabilityProtocols,
  capabilityTools,
  production = true,
} = {}) {
  if (!manifest || typeof manifest !== 'object' || !manifest.tools || typeof manifest.tools !== 'object') {
    throw new Error('manifest must contain a tools object');
  }

  const implemented = uniqueStringSet(implementedTools, 'implementedTools', { required: true });
  const protocolInputs = uniqueStringSet(capabilityProtocols, 'capabilityProtocols');
  const protocols = new Set([...protocolInputs].map(protocol => protocol.replaceAll('_', '-')));
  if (protocols.size !== protocolInputs.size) {
    throw new Error('capabilityProtocols must not contain equivalent snake_case and kebab-case values');
  }
  const exactTools = uniqueStringSet(capabilityTools, 'capabilityTools');
  const knownTools = new Set(Object.keys(manifest.tools));
  const knownProtocols = new Set(Object.values(manifest.tools).map(tool => tool.protocol));

  for (const toolName of implemented) {
    if (!knownTools.has(toolName)) throw new Error(`implementedTools names unknown tool ${toolName}`);
  }
  for (const protocol of protocols) {
    if (!knownProtocols.has(protocol)) throw new Error(`capabilityProtocols names unknown protocol ${protocol}`);
    if (production && protocol === 'compliance') {
      throw new Error('production runtime projections cannot select the compliance protocol');
    }
  }
  for (const toolName of exactTools) {
    if (!knownTools.has(toolName)) throw new Error(`capabilityTools names unknown tool ${toolName}`);
    if (!implemented.has(toolName)) {
      throw new Error(`capabilityTools advertises unimplemented tool ${toolName}`);
    }
    if (production && manifest.tools[toolName].protocol === 'compliance') {
      throw new Error(`production runtime projections cannot select compliance tool ${toolName}`);
    }
  }

  const hasCapabilityScope = capabilityProtocols !== undefined || capabilityTools !== undefined;
  return [...implemented]
    .filter(toolName => !production || manifest.tools[toolName].protocol !== 'compliance')
    .filter(toolName => (
      !hasCapabilityScope
      || exactTools.has(toolName)
      || protocols.has(manifest.tools[toolName].protocol)
    ))
    .sort();
}

/** Build MCP tools/list entries from already-generated per-tool bundles. */
function buildRuntimeToolsList(projectionManifest, selectedToolNames, loadInputSchema) {
  if (
    !projectionManifest
    || typeof projectionManifest !== 'object'
    || !projectionManifest.tools
    || typeof projectionManifest.tools !== 'object'
  ) {
    throw new Error('projectionManifest must contain a tools object');
  }
  const selected = uniqueStringSet(selectedToolNames, 'selectedToolNames', { required: true });
  if (typeof loadInputSchema !== 'function') throw new Error('loadInputSchema must be a function');

  return [...selected].sort().map(name => {
    const tool = projectionManifest.tools[name];
    if (!tool) throw new Error(`selectedToolNames names unknown projected tool ${name}`);
    if (typeof tool.inputSchema !== 'string') {
      throw new Error(`projected tool ${name} does not provide inputSchema`);
    }
    const inputSchema = loadInputSchema(tool.inputSchema, name);
    if (!inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema)) {
      throw new Error(`loadInputSchema returned an invalid schema for ${name}`);
    }
    return {
      name,
      ...(tool.summary ? { description: tool.summary } : {}),
      inputSchema: clone(inputSchema),
    };
  });
}

function generateMcpSchemaProjection({
  sourceDir,
  targetDir,
  manifestPath,
  urlVersion,
  annotationMode = 'full',
  toolFilter = () => true,
  schemaFields = ['inputSchema', 'outputSchema'],
  taskResultOverrideFilter = () => true,
  manifestMetadata = {},
  schemaUrlPrefix = `${urlVersion}/mcp/${MCP_PROTOCOL_VERSION}`,
  schemaRewriteEmbeddedRefs = () => false,
}) {
  const supportedSchemaFields = new Set(['inputSchema', 'outputSchema']);
  if (
    !Array.isArray(schemaFields)
    || schemaFields.length === 0
    || new Set(schemaFields).size !== schemaFields.length
    || schemaFields.some(field => !supportedSchemaFields.has(field))
  ) {
    throw new Error('schemaFields must be a non-empty unique subset of inputSchema and outputSchema');
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const projectedTools = {};
  const generated = new Map();
  let schemaCount = 0;
  let totalBytes = 0;
  let largestSchemaBytes = 0;

  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });

  function projectSchema(relativePath, label = relativePath, discoveryInput = false, rewriteEmbeddedRefs = false) {
    const sourcePath = path.join(sourceDir, relativePath);
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`Missing source schema for ${label}: ${relativePath}`);
    }
    if (generated.has(relativePath)) {
      if (generated.get(relativePath) !== discoveryInput) {
        throw new Error(
          `${relativePath} cannot be both an MCP discovery input and a semantics-preserving output`
        );
      }
      return;
    }

    const sourceSchema = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
    let projectedSchema;
    try {
      projectedSchema = projectSourceSchema(
        sourceSchema,
        sourcePath,
        sourceDir,
        urlVersion,
        relativePath,
        annotationMode,
        schemaUrlPrefix,
        discoveryInput,
        rewriteEmbeddedRefs,
      );
    } catch (error) {
      throw new Error(`${relativePath}: ${error.message}`);
    }
    writeJson(path.join(targetDir, relativePath), projectedSchema);
    const bytes = Buffer.byteLength(JSON.stringify(projectedSchema));
    totalBytes += bytes;
    largestSchemaBytes = Math.max(largestSchemaBytes, bytes);
    schemaCount++;
    generated.set(relativePath, discoveryInput);
  }

  for (const [toolName, tool] of Object.entries(manifest.tools || {})) {
    if (!toolFilter(toolName, tool)) continue;
    const projectedTool = {
      protocol: tool.protocol,
      ...(tool.summary ? { summary: tool.summary } : {}),
    };
    const toolRewriteEmbeddedRefs = schemaRewriteEmbeddedRefs(toolName, tool);
    for (const [field, relativePath] of [
      ['inputSchema', tool.request_schema],
      ['outputSchema', tool.response_schema],
    ].filter(([field]) => schemaFields.includes(field))) {
      projectSchema(relativePath, `${toolName}.${field}`, field === 'inputSchema', toolRewriteEmbeddedRefs);
      projectedTool[field] = relativePath;
    }
    projectedTools[toolName] = projectedTool;
  }

  let taskResultResolution;
  if (schemaFields.includes('outputSchema') && manifest.task_result_resolution) {
    const terminalSchemaOverrides = {};
    for (const [taskType, relativePath] of Object.entries(
      manifest.task_result_resolution.terminal_schema_overrides || {}
    )) {
      if (!taskResultOverrideFilter(taskType, relativePath)) continue;
      projectSchema(relativePath, `task result override ${taskType}`);
      terminalSchemaOverrides[taskType] = relativePath;
    }
    taskResultResolution = {
      discriminator_field: manifest.task_result_resolution.discriminator_field,
      terminal_schema_pointer_template: '/tools/{task_type}/outputSchema',
      terminal_schema_overrides: terminalSchemaOverrides,
    };
  }

  const projectionManifest = {
    mcp_protocol_version: MCP_PROTOCOL_VERSION,
    schema_dialect: JSON_SCHEMA_2020_12,
    source_schema_dialect: JSON_SCHEMA_DRAFT_07,
    compatibility: 'host-compatible discovery inputs with canonical call-time validation; semantics-preserving outputs',
    delivery: 'downloadable schema artifacts; inputSchema is a tools/list hint and canonical wire schemas remain authoritative',
    annotation_mode: annotationMode,
    schema_fields: schemaFields,
    ...(taskResultResolution ? { task_result_resolution: taskResultResolution } : {}),
    ...manifestMetadata,
    tools: projectedTools,
  };
  writeJson(path.join(targetDir, 'manifest.json'), projectionManifest);

  return {
    toolCount: Object.keys(projectedTools).length,
    schemaCount,
    totalBytes,
    largestSchemaBytes,
  };
}

module.exports = {
  JSON_SCHEMA_DRAFT_07,
  JSON_SCHEMA_2020_12,
  MAX_SCHEMA_BYTES,
  MAX_SCHEMA_DEPTH,
  MAX_SCHEMA_OBJECTS,
  MCP_PROTOCOL_VERSION,
  assertDraft07SourceSchema,
  assertLocalRefsResolve,
  buildRuntimeToolsList,
  collectExternalRefs,
  compactDraft07Schema,
  enforceSchemaBounds,
  followComposedRoot,
  generateMcpSchemaProjection,
  inlineMarkedModelContextDefinitions,
  measureSchema,
  projectMcpDiscoveryInputSchema,
  projectDraft07Node,
  projectSourceSchema,
  pruneUnusedRootDefinitions,
  selectRuntimeToolNames,
  stripModelContextAnnotations,
  stripPresentationAnnotations,
};
