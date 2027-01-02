#!/usr/bin/env node
/**
 * Keeps every list of property names tied to the schema that declares the
 * names.
 *
 * Two rules, each over the whole tree, with no list of sites and no allowlist:
 *
 *   - Every position that `$ref`s `core/property-name.json` names its target
 *     schema. The description on that position, or on the array, union or
 *     `allOf` that holds it, names at least one `/schemas/...json` document, and every
 *     document it names exists.
 *   - Every name in a `propertyNames` `enum` (or `const`) is a property that
 *     the object declares: the schema holding `propertyNames`, or a schema
 *     on the path from the document root to it, through `properties`, `$ref`
 *     and `allOf`. Such a list closes an object to a deliberate subset of its
 *     properties, and a name nothing declares is a stale copy.
 *
 * Values under `const`, `default`, `enum`, `example`, and `examples` are
 * instance data, so the walk doesn't read them as schemas. `index.json` is
 * the schema registry: its entries point at documents, so it holds no
 * positions.
 *
 *   node scripts/lint-property-name-lists.cjs [--dir <schemas source dir>]
 *
 * Exits 0 when both rules hold and 1 otherwise.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_SCHEMAS_DIR = path.join(__dirname, '..', 'static', 'schemas', 'source');
const PROPERTY_NAME = '/schemas/core/property-name.json';
const REGISTRY = 'index.json';
const INSTANCE_KEYS = new Set(['const', 'default', 'enum', 'example', 'examples']);
// Keys whose value maps names to schemas; the map itself is not a schema.
const MAP_KEYS = new Set(['properties', 'patternProperties', 'definitions', '$defs', 'dependencies']);
const SCHEMA_URI = /\/schemas\/[A-Za-z0-9_./-]+\.json/g;
const escapePointer = (segment) => String(segment).replace(/~/g, '~0').replace(/\//g, '~1');

function listJsonFiles(dir) {
  const files = [];
  (function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.json')) files.push(full);
    }
  })(dir);
  return files.sort();
}

function loadTree(schemasDir) {
  const docs = new Map();
  for (const file of listJsonFiles(schemasDir)) {
    const relative = path.relative(schemasDir, file).split(path.sep).join('/');
    docs.set(relative, JSON.parse(fs.readFileSync(file, 'utf8')));
  }
  return docs;
}

const fileOf = (uri) => uri.replace(/^\/schemas\//, '').replace(/#.*$/, '');

function resolvePointer(doc, pointer) {
  let node = doc;
  for (const raw of pointer.split('/').slice(1)) {
    const segment = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (node == null) return undefined;
    node = node[segment];
  }
  return node;
}

/** Names a schema declares through `properties`, `$ref` and `allOf`. */
function declaredNames(docs, file, node, seen = new Set()) {
  const names = new Set();
  if (!node || typeof node !== 'object' || Array.isArray(node) || seen.has(node)) return names;
  seen.add(node);
  for (const name of Object.keys(node.properties || {})) names.add(name);
  if (typeof node.$ref === 'string') {
    const [target, fragment = ''] = node.$ref.split('#');
    const targetFile = target ? fileOf(target) : file;
    const doc = docs.get(targetFile);
    if (doc) {
      for (const name of declaredNames(docs, targetFile, fragment ? resolvePointer(doc, fragment) : doc, seen)) names.add(name);
    }
  }
  for (const member of node.allOf || []) {
    for (const name of declaredNames(docs, file, member, seen)) names.add(name);
  }
  return names;
}

/** Calls visit(node, pointer, ancestors) for every schema object in a document. */
function walkSchemas(doc, visit) {
  (function walk(node, pointer, ancestors, isMap) {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${pointer}/${index}`, ancestors, false));
      return;
    }
    if (!node || typeof node !== 'object') return;
    const chain = isMap ? ancestors : [...ancestors, { node, pointer }];
    if (!isMap) visit(node, pointer, ancestors);
    for (const [key, value] of Object.entries(node)) {
      if (!isMap && INSTANCE_KEYS.has(key)) continue;
      walk(value, `${pointer}/${escapePointer(key)}`, chain, !isMap && MAP_KEYS.has(key));
    }
  })(doc, '', [], false);
}

/** The description that states a property-name position's target. */
function describingSchema(node, pointer, ancestors) {
  if (typeof node.description === 'string') return node.description;
  let childPointer = pointer;
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const { node: parent, pointer: parentPointer } = ancestors[i];
    const link = childPointer.slice(parentPointer.length).split('/').filter(Boolean);
    const holds = (link.length === 1 && link[0] === 'items')
      || (link.length === 2 && ['allOf', 'anyOf', 'oneOf'].includes(link[0]));
    if (!holds) return undefined;
    if (typeof parent.description === 'string') return parent.description;
    childPointer = parentPointer;
  }
  return undefined;
}

function lint(schemasDir = DEFAULT_SCHEMAS_DIR) {
  const docs = loadTree(schemasDir);
  const violations = [];
  for (const [file, doc] of docs) {
    if (file === REGISTRY) continue;
    walkSchemas(doc, (node, pointer, ancestors) => {
      const at = `${file}#${pointer || '/'}`;
      if (node.$ref === PROPERTY_NAME && file !== fileOf(PROPERTY_NAME)) {
        const description = describingSchema(node, pointer, ancestors);
        const targets = description ? [...new Set(description.match(SCHEMA_URI) || [])] : [];
        if (targets.length === 0) {
          violations.push(`${at}: a property-name position whose description names no target schema. `
            + 'Name the schema that declares the names, as /schemas/<path>.json.');
        }
        for (const target of targets) {
          if (!docs.has(fileOf(target))) violations.push(`${at}: names target schema ${target}, which does not exist.`);
        }
      }
      const closure = node.propertyNames;
      if (closure && typeof closure === 'object') {
        const listed = Array.isArray(closure.enum) ? closure.enum : 'const' in closure ? [closure.const] : [];
        if (listed.length === 0) return;
        const declared = new Set();
        for (const scope of [...ancestors, { node, pointer }]) {
          for (const name of declaredNames(docs, file, scope.node)) declared.add(name);
        }
        for (const name of listed) {
          if (!declared.has(name)) {
            violations.push(`${at}/propertyNames: "${name}" is not a property this object or its envelope declares.`);
          }
        }
      }
    });
  }
  return violations;
}

function main(argv) {
  const dirIndex = argv.indexOf('--dir');
  const schemasDir = dirIndex === -1 ? DEFAULT_SCHEMAS_DIR : path.resolve(argv[dirIndex + 1]);
  const violations = lint(schemasDir);
  if (violations.length === 0) {
    console.log('Every property-name list names its target schema, and every propertyNames list names declared properties.');
    return 0;
  }
  console.error(`${violations.length} property-name list violation(s):`);
  for (const violation of violations) console.error(`  ${violation}`);
  return 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { lint };
