#!/usr/bin/env node
/**
 * Vocabulary lint: a value list that restates names defined elsewhere states
 * where they come from, and this lint holds it to that source.
 *
 * Three annotations, on any schema node:
 *
 *   x-derived-from  The node's list is generated from its source. The lint
 *                   computes the list and fails when the node's list differs;
 *                   `--write` rewrites it. Sources:
 *
 *     { "enum": ID }                     every value of the enum ID
 *     { "enum": ID, "where": {k: v} }    values whose enumMetadata entry has
 *                                        every k equal to v
 *     { "enum": ID, "exclude": {k: v} }  values whose enumMetadata entry has
 *                                        none of the k equal to v
 *     { "enum": ID, "intersect": ID2 }   values of ID that ID2 also holds
 *     { "tools": true }                  every task the release manifest
 *                                        lists (build-schemas discoverTools)
 *     { "properties": ID }               the property names ID declares
 *     { "consts": ID, "property": P }    the values (`const` or `enum`) of
 *                                        property P across the oneOf branches
 *                                        of ID, in branch order
 *     { "files": GLOB }                  (on a oneOf) a `$ref` to every schema
 *                                        file GLOB matches, in file order
 *
 *                   The list is the node's `enum`; for `files`, its `oneOf`.
 *
 *   x-subset-of     The node's list is a selection whose membership is
 *                   recorded only here, so it is the single definition of that
 *                   selection. Its values are values of the named enum:
 *                   ID, or { "enum": ID, "except": [values] } where `except`
 *                   lists the node's own values that the enum doesn't hold.
 *                   The superset may also be any x-derived-from source, such as
 *                   { "consts": ID, "property": P }.
 *
 *   x-keys-from     The object declares a property for every value of the
 *                   enum ID. Other properties are allowed (a `total`, say).
 *                   { "enum": ID, "map": KEY } instead checks a data map:
 *                   the keys of the node's KEY member are exactly the
 *                   values of ID (a registry keyed by those values).
 *
 * The values of an enum ID are its `enum`, or the values of its `anyOf` or
 * `oneOf` branches (an `enum`, a `const`, or a `$ref` to another enum), so a
 * list composed from named parts is read as their union. A branch that is not
 * a value list, such as a `pattern`, adds no values.
 *
 * Usage: lint-schema-vocabularies.cjs [--schemas-dir DIR] [--write]
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isSchema, loadSchemaTree, readArg, resolveRef, walkSchema } = require('./schema-convention-lint.cjs');

const ANNOTATIONS = ['x-derived-from', 'x-subset-of', 'x-keys-from'];

function idToPath(id) {
  return typeof id === 'string' && id.startsWith('/schemas/') ? id.slice('/schemas/'.length) : null;
}

function makeContext(tree) {
  const byId = new Map();
  for (const document of tree.documents) {
    if (isSchema(document.schema) && typeof document.schema.$id === 'string') byId.set(document.schema.$id, document);
  }
  return { tree, byId };
}

function documentFor(ctx, id) {
  return ctx.byId.get(id) || ctx.tree.byPath.get(idToPath(id) || '') || null;
}

/** The values a value list holds, following anyOf/oneOf branches and $refs. */
function listValues(ctx, node, document, seen = new Set()) {
  if (!isSchema(node)) return null;
  if (typeof node.$ref === 'string') {
    const target = resolveRef(node.$ref, document, ctx.tree);
    if (!target) return null;
    const key = `${target.document.relativePath}${target.fragment}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return listValues(ctx, target.node, target.document, seen);
  }
  if (Array.isArray(node.enum)) return node.enum.filter((value) => typeof value === 'string');
  if (typeof node.const === 'string') return [node.const];
  for (const key of ['anyOf', 'oneOf']) {
    if (!Array.isArray(node[key])) continue;
    // A branch that is not a value list (a pattern for a parameterized
    // family, say) adds no enumerated values.
    const values = [];
    let lists = 0;
    for (const branch of node[key]) {
      const branchValues = listValues(ctx, branch, document, seen);
      if (branchValues === null) continue;
      lists += 1;
      for (const value of branchValues) if (!values.includes(value)) values.push(value);
    }
    return lists ? values : null;
  }
  return null;
}

function enumValues(ctx, id) {
  const document = documentFor(ctx, id);
  if (!document) return { error: `unknown enum ${id}` };
  const values = listValues(ctx, document.schema, document);
  if (!values) return { error: `${id} is not a value list` };
  return { values, document };
}

function metadataFor(ctx, id) {
  const document = documentFor(ctx, id);
  const metadata = document && isSchema(document.schema.enumMetadata) ? document.schema.enumMetadata : {};
  return (value) => (isSchema(metadata[value]) ? metadata[value] : {});
}

function matchesAll(entry, pairs) {
  return Object.entries(pairs).every(([key, value]) => entry[key] === value);
}

function matchesAny(entry, pairs) {
  return Object.entries(pairs).some(([key, value]) => entry[key] === value);
}

function globToRegExp(glob) {
  const escaped = glob.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
  return new RegExp(`^${escaped}$`);
}

let toolsCache = null;
function toolNames(schemasDir) {
  if (!toolsCache || toolsCache.dir !== schemasDir) {
    const { discoverTools } = require('./build-schemas.cjs');
    const names = [...new Set(discoverTools(schemasDir).map((tool) => tool.name))].sort();
    toolsCache = { dir: schemasDir, names };
  }
  return toolsCache.names;
}

/** The list a derivation produces, or { error }. */
function derive(ctx, spec, schemasDir) {
  if (!isSchema(spec)) return { error: 'x-derived-from must be an object' };
  if (spec.tools === true) return { values: toolNames(schemasDir) };
  if (typeof spec.properties === 'string') {
    const document = documentFor(ctx, spec.properties);
    if (!document || !isSchema(document.schema.properties)) return { error: `${spec.properties} declares no properties` };
    return { values: Object.keys(document.schema.properties) };
  }
  if (typeof spec.consts === 'string') {
    const document = documentFor(ctx, spec.consts);
    if (!document || !Array.isArray(document.schema.oneOf)) return { error: `${spec.consts} has no oneOf` };
    const values = [];
    for (const branch of document.schema.oneOf) {
      const target = isSchema(branch) && typeof branch.$ref === 'string' ? resolveRef(branch.$ref, document, ctx.tree) : { node: branch, document };
      const property = target?.node?.properties?.[spec.property];
      const branchValues = property ? listValues(ctx, property, target.document || document) : null;
      if (!branchValues || branchValues.length === 0) return { error: `${spec.consts} has a branch without ${spec.property} values` };
      for (const value of branchValues) if (!values.includes(value)) values.push(value);
    }
    return { values };
  }
  if (typeof spec.files === 'string') {
    const pattern = globToRegExp(spec.files);
    const refs = ctx.tree.documents
      .filter((document) => pattern.test(document.relativePath))
      .map((document) => document.schema.$id)
      .sort();
    return { refs };
  }
  if (typeof spec.enum === 'string') {
    const source = enumValues(ctx, spec.enum);
    if (source.error) return source;
    let values = source.values;
    const meta = metadataFor(ctx, spec.enum);
    if (spec.where) values = values.filter((value) => matchesAll(meta(value), spec.where));
    if (spec.exclude) values = values.filter((value) => !matchesAny(meta(value), spec.exclude));
    if (typeof spec.intersect === 'string') {
      const other = enumValues(ctx, spec.intersect);
      if (other.error) return other;
      values = values.filter((value) => other.values.includes(value));
    }
    return { values };
  }
  return { error: 'x-derived-from names no source' };
}

function sameList(a, b) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function lint(schemasDir) {
  const tree = loadSchemaTree(schemasDir);
  const ctx = makeContext(tree);
  const findings = [];
  const rewrites = [];
  for (const document of tree.documents) {
    if (!isSchema(document.schema)) continue;
    for (const { node, pointer } of walkSchema(document.schema)) {
      if (!ANNOTATIONS.some((key) => key in node)) continue;
      const site = `${document.relativePath}#${pointer}`;
      const report = (rule, message) => findings.push({ rule, site, message });

      if ('x-derived-from' in node) {
        const result = derive(ctx, node['x-derived-from'], schemasDir);
        if (result.error) report('derived-source', result.error);
        else if (result.refs) {
          const actual = Array.isArray(node.oneOf) ? node.oneOf.map((branch) => branch && branch.$ref) : [];
          if (!sameList(actual, result.refs)) {
            report('derived-drift', `oneOf must reference ${result.refs.join(', ')}`);
            rewrites.push({ document, pointer: `${pointer}/oneOf`, value: result.refs.map((ref) => ({ $ref: ref })) });
          }
        } else {
          const actual = Array.isArray(node.enum) ? node.enum : [];
          if (!sameList(actual, result.values)) {
            const missing = result.values.filter((value) => !actual.includes(value));
            const extra = actual.filter((value) => !result.values.includes(value));
            report('derived-drift', `enum must be the derived list (missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'}; or out of order)`);
            rewrites.push({ document, pointer: `${pointer}/enum`, value: result.values });
          }
        }
      }

      if ('x-subset-of' in node) {
        const spec = typeof node['x-subset-of'] === 'string' ? { enum: node['x-subset-of'] } : node['x-subset-of'];
        const own = Array.isArray(node.enum) ? node.enum : typeof node.const === 'string' ? [node.const] : null;
        // The superset is an enum, or any source x-derived-from reads (the
        // branch values of a union, say).
        const target = !isSchema(spec) ? { error: 'x-subset-of names no enum' }
          : typeof spec.enum === 'string' ? enumValues(ctx, spec.enum)
            : derive(ctx, spec, schemasDir);
        const sourceName = spec.enum || spec.consts || spec.properties || 'its source';
        if (target.error) report('subset-source', target.error);
        else if (!own) report('subset-source', 'x-subset-of sits on a node without an enum or const');
        else {
          const except = Array.isArray(spec.except) ? spec.except : [];
          const outside = own.filter((value) => !target.values.includes(value) && !except.includes(value));
          if (outside.length) report('subset-drift', `values not in ${sourceName}: ${outside.join(', ')}`);
          const stale = except.filter((value) => !own.includes(value) || target.values.includes(value));
          if (stale.length) report('subset-except', `except names values that are not own values outside ${sourceName}: ${stale.join(', ')}`);
        }
      }

      if ('x-keys-from' in node) {
        const spec = typeof node['x-keys-from'] === 'string' ? { enum: node['x-keys-from'] } : node['x-keys-from'];
        const target = isSchema(spec) && typeof spec.enum === 'string' ? enumValues(ctx, spec.enum) : { error: 'x-keys-from names no enum' };
        if (target.error) report('keys-source', target.error);
        else if (typeof spec.map === 'string') {
          const keys = isSchema(node[spec.map]) ? Object.keys(node[spec.map]) : [];
          const missing = target.values.filter((value) => !keys.includes(value));
          const extra = keys.filter((key) => !target.values.includes(key));
          if (missing.length || extra.length) {
            report('keys-drift', `${spec.map} keys must be the ${spec.enum} values (missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'})`);
          }
        } else {
          const declared = isSchema(node.properties) ? Object.keys(node.properties) : [];
          const missing = target.values.filter((value) => !declared.includes(value));
          if (missing.length) report('keys-drift', `no property for ${spec.enum} values: ${missing.join(', ')}`);
        }
      }
    }
  }
  return { findings, rewrites, parseErrors: tree.parseErrors };
}

function applyRewrites(rewrites) {
  const { modify, applyEdits } = require('jsonc-parser');
  const byFile = new Map();
  for (const rewrite of rewrites) {
    const file = rewrite.document.absolutePath;
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(rewrite);
  }
  for (const [file, list] of byFile) {
    let text = fs.readFileSync(file, 'utf8');
    for (const rewrite of list) {
      const jsonPath = rewrite.pointer.split('/').slice(1).map((token) => {
        const key = token.replace(/~1/g, '/').replace(/~0/g, '~');
        return /^\d+$/.test(key) ? Number(key) : key;
      });
      text = applyEdits(text, modify(text, jsonPath, rewrite.value, { formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' } }));
    }
    fs.writeFileSync(file, text);
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const schemasDir = path.resolve(readArg(args, '--schemas-dir', path.join(__dirname, '..', 'static', 'schemas', 'source')));
  const result = lint(schemasDir);
  for (const error of result.parseErrors) console.error(`parse error: ${error}`);
  if (args.includes('--write')) {
    // A derived list can be the source of another, so rewrite until nothing changes.
    let current = result;
    let rounds = 0;
    while (current.rewrites.length && rounds < 10) {
      for (const rewrite of current.rewrites) rewrite.document.absolutePath = path.join(schemasDir, rewrite.document.relativePath);
      applyRewrites(current.rewrites);
      console.log(`rewrote ${current.rewrites.length} derived list(s)`);
      current = lint(schemasDir);
      rounds += 1;
    }
    result.findings = current.findings;
  }
  if (result.findings.length === 0 && result.parseErrors.length === 0) {
    console.log('✓ schema vocabulary lint: every derived list, subset and keyed object matches its source');
    process.exit(0);
  }
  console.error(`✗ schema vocabulary lint: ${result.findings.length} finding(s)`);
  for (const finding of result.findings) console.error(`  [${finding.rule}] ${finding.site}: ${finding.message}`);
  process.exit(1);
}

module.exports = { lint, derive, listValues };
