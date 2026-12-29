#!/usr/bin/env node
/**
 * Keeps every generated property exclusion equal to its source.
 *
 * Some object schemas reject every property of another schema that they don't
 * declare themselves. A compact view rejects the extra fields of the full
 * object (`core/canonical-product.json` rejects the `core/product.json` fields
 * it leaves out), and each branch of an either/or union rejects the key of the
 * other branch. Written by hand, such a list goes stale when the other schema
 * gains or loses a property.
 *
 * Such an object names the other schema in `x-adcp-excludes-properties-of`, and its
 * `not` is generated from that schema:
 *
 *   {
 *     "properties": { "a": {...} },
 *     "x-adcp-excludes-properties-of": "/schemas/core/full.json",
 *     "not": { "anyOf": [{ "required": ["b"] }, { "required": ["c"] }] }
 *   }
 *
 * The excluded names are the properties the source declares minus the
 * properties the object declares, in code point order. A schema's properties
 * are the keys of its `properties`, followed through `$ref`, `allOf`, `anyOf`,
 * `oneOf`, `then` and `else` (not through `if` or `not`, which are
 * conditions). One name is written as `{ "required": [name] }`; more names as
 * an `anyOf` of those. When the set is empty, the object has no `not`.
 *
 *   node scripts/lint-schema-excluded-properties.cjs [--dir <schemas source dir>] [--write]
 *
 * Exits 0 when every generated `not` equals its source and 1 otherwise. With
 * `--write` it rewrites each stale `not` in place and leaves the rest of the
 * file as it is.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_SCHEMAS_DIR = path.join(__dirname, '..', 'static', 'schemas', 'source');
const KEYWORD = 'x-adcp-excludes-properties-of';
const INSTANCE_KEYS = new Set(['const', 'default', 'enum', 'example', 'examples']);
const PROPERTY_KEYWORDS = ['allOf', 'anyOf', 'oneOf'];
const escapePointer = (segment) => String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
const unescapePointer = (segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~');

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

function createTree(schemasDir) {
  const documents = new Map();
  const load = (relative) => {
    if (!documents.has(relative)) {
      const file = path.join(schemasDir, relative);
      documents.set(relative, fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined);
    }
    return documents.get(relative);
  };

  /** Resolves a `$ref` written in `relative` to `{ relative, node }`, or throws. */
  const resolve = (ref, relative) => {
    const hash = ref.indexOf('#');
    const location = hash === -1 ? ref : ref.slice(0, hash);
    const fragment = hash === -1 ? '' : ref.slice(hash + 1);
    let target = relative;
    if (location.startsWith('/schemas/')) target = location.slice('/schemas/'.length);
    else if (location) target = path.posix.normalize(path.posix.join(path.posix.dirname(relative), location));
    let node = load(target);
    if (node === undefined) throw new Error(`"${ref}" names no schema in the tree`);
    for (const segment of fragment.split('/').filter(Boolean)) {
      node = node?.[unescapePointer(segment)];
      if (node === undefined) throw new Error(`"${ref}" names no node`);
    }
    return { relative: target, node };
  };

  /** The property names a schema declares, through composition. */
  const declared = (node, relative, seen = new Set()) => {
    const names = new Set();
    if (!node || typeof node !== 'object' || Array.isArray(node)) return names;
    if (typeof node.$ref === 'string') {
      const key = `${relative}|${node.$ref}`;
      if (!seen.has(key)) {
        seen.add(key);
        const target = resolve(node.$ref, relative);
        for (const name of declared(target.node, target.relative, seen)) names.add(name);
      }
    }
    if (node.properties && typeof node.properties === 'object') {
      for (const name of Object.keys(node.properties)) names.add(name);
    }
    for (const keyword of PROPERTY_KEYWORDS) {
      for (const branch of Array.isArray(node[keyword]) ? node[keyword] : []) {
        for (const name of declared(branch, relative, seen)) names.add(name);
      }
    }
    for (const keyword of ['then', 'else']) {
      for (const name of declared(node[keyword], relative, seen)) names.add(name);
    }
    return names;
  };

  return { load, resolve, declared };
}

/** The `not` a schema with these excluded names must carry, or undefined for none. */
function expectedNot(names) {
  if (names.length === 0) return undefined;
  if (names.length === 1) return { required: [names[0]] };
  return { anyOf: names.map((name) => ({ required: [name] })) };
}

/** Every object in a schema that carries the keyword, with its JSON Pointer. */
function subjects(schema) {
  const found = [];
  (function walk(node, pointer) {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${pointer}/${index}`));
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (Object.hasOwn(node, KEYWORD)) found.push({ node, pointer });
    for (const [key, value] of Object.entries(node)) {
      if (!INSTANCE_KEYS.has(key)) walk(value, `${pointer}/${escapePointer(key)}`);
    }
  })(schema, '');
  return found;
}

function check(schemasDir = DEFAULT_SCHEMAS_DIR) {
  const tree = createTree(schemasDir);
  const findings = [];
  for (const file of listJsonFiles(schemasDir)) {
    const relative = path.relative(schemasDir, file).split(path.sep).join('/');
    for (const { node, pointer } of subjects(tree.load(relative))) {
      const where = `${relative}#${pointer || '/'}`;
      const source = node[KEYWORD];
      if (typeof source !== 'string' || !source.startsWith('/schemas/') || source.includes('#')) {
        findings.push({ where, message: `${KEYWORD} must be a whole-document "/schemas/..." id` });
        continue;
      }
      let names;
      try {
        const target = tree.resolve(source, relative);
        const own = { ...node };
        delete own.not;
        const mine = tree.declared(own, relative);
        names = [...tree.declared(target.node, target.relative)].filter((name) => !mine.has(name)).sort();
      } catch (error) {
        findings.push({ where, message: `${KEYWORD}: ${error.message}` });
        continue;
      }
      const expected = expectedNot(names);
      const actual = node.not;
      if (JSON.stringify(actual) === JSON.stringify(expected)) continue;
      findings.push({
        where,
        relative,
        pointer,
        expected,
        message: expected === undefined
          ? `has a not, but ${source} declares no property this object lacks; delete the not`
          : `not must be ${JSON.stringify(expected)}, generated from ${source}`,
      });
    }
  }
  return findings;
}

/**
 * The [start, end) offsets of the value of `key` in the object at `pointer`,
 * found by scanning the file's JSON text.
 */
function valueRange(text, pointer, key) {
  const want = [...pointer.split('/').slice(1).map(unescapePointer), key];
  let i = 0;
  const ws = () => { while (/\s/.test(text[i])) i += 1; };
  const string = () => {
    const start = i;
    i += 1;
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i += 1;
    return JSON.parse(text.slice(start, i));
  };
  // Returns the range of the value at want[depth..] inside the value at i.
  const value = (depth) => {
    ws();
    const start = i;
    if (text[i] === '{') {
      i += 1;
      ws();
      while (text[i] !== '}') {
        ws();
        const name = string();
        ws();
        i += 1; // colon
        ws();
        if (depth < want.length && name === want[depth]) {
          if (depth === want.length - 1) {
            const valueStart = i;
            skip();
            return [valueStart, i];
          }
          const found = value(depth + 1);
          if (found) return found;
        } else skip();
        ws();
        if (text[i] === ',') i += 1;
        ws();
      }
      i += 1;
      return depth === want.length ? [start, i] : undefined;
    }
    if (text[i] === '[') {
      i += 1;
      let index = 0;
      ws();
      while (text[i] !== ']') {
        if (depth < want.length && String(index) === want[depth]) {
          const found = value(depth + 1);
          if (found) return found;
        } else skip();
        ws();
        if (text[i] === ',') i += 1;
        ws();
        index += 1;
      }
      i += 1;
      return undefined;
    }
    skip();
    return undefined;
  };
  const skip = () => {
    ws();
    if (text[i] === '"') { string(); return; }
    if (text[i] === '{' || text[i] === '[') {
      const close = text[i] === '{' ? '}' : ']';
      i += 1;
      ws();
      while (text[i] !== close) {
        if (close === '}') { string(); ws(); i += 1; }
        skip();
        ws();
        if (text[i] === ',') i += 1;
        ws();
      }
      i += 1;
      return;
    }
    while (i < text.length && !/[\s,\]}]/.test(text[i])) i += 1;
  };
  return value(0);
}

/** Formats a generated `not` at the indentation of the line it starts on. */
function formatNot(expected, indent) {
  if (expected.required) return `{ "required": [${JSON.stringify(expected.required[0])}] }`;
  const inner = `${indent}    `;
  const items = expected.anyOf.map(({ required }) => `${inner}{ "required": [${JSON.stringify(required[0])}] }`);
  return `{\n${indent}  "anyOf": [\n${items.join(',\n')}\n${indent}  ]\n${indent}}`;
}

function write(schemasDir, findings) {
  const unfixable = [];
  for (const finding of findings) {
    if (!finding.relative || finding.expected === undefined) {
      unfixable.push(finding);
      continue;
    }
    const file = path.join(schemasDir, finding.relative);
    const text = fs.readFileSync(file, 'utf8');
    const range = valueRange(text, finding.pointer, 'not');
    if (!range) {
      unfixable.push(finding);
      continue;
    }
    const lineStart = text.lastIndexOf('\n', range[0]) + 1;
    const indent = text.slice(lineStart).match(/^\s*/)[0];
    fs.writeFileSync(file, text.slice(0, range[0]) + formatNot(finding.expected, indent) + text.slice(range[1]));
  }
  return unfixable;
}

function main(argv) {
  const dirIndex = argv.indexOf('--dir');
  const schemasDir = dirIndex === -1 ? DEFAULT_SCHEMAS_DIR : path.resolve(argv[dirIndex + 1]);
  let findings = check(schemasDir);
  if (argv.includes('--write') && findings.length > 0) {
    write(schemasDir, findings);
    findings = check(schemasDir);
  }
  if (findings.length === 0) {
    console.log('Generated property exclusions match their sources.');
    return 0;
  }
  console.error(`${findings.length} generated property exclusion(s) differ from their source:`);
  for (const { where, message } of findings) console.error(`  ${where}: ${message}`);
  console.error(`Run node scripts/lint-schema-excluded-properties.cjs --write, or edit the not where it can't.`);
  return 1;
}

module.exports = { check, expectedNot };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
