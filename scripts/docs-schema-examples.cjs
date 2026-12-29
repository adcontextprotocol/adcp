#!/usr/bin/env node
/**
 * Render docs JSON payload blocks and value tables from the schemas, and check
 * them.
 *
 * A docs payload block names its schema with a `$schema` field. The block is
 * one of that schema's root `examples`, chosen by the marker comment directly
 * above the fence:
 *
 *   {/* schema-example: #/examples/2 *\/}
 *   ```json Request
 *   {
 *     "$schema": "https://adcontextprotocol.org/schemas/v3/media-buy/get-products-request.json",
 *     ...
 *   }
 *   ```
 *
 * The marker's pointer is relative to the `$schema` document. The renderer
 * writes the fence body as `$schema` followed by the example, so the example
 * lives in the schema, test:schemas validates it, and the docs cannot drift.
 *
 * A docs table that lists a schema's values renders from that list. The
 * marker directly above the table names the list, relative to the schema
 * tree; the pointer defaults to `#/enum`:
 *
 *   {/* schema-values: enums/media-buy-status.json *\/}
 *   | Status | Meaning | Terminal |
 *   |---|---|---|
 *
 * Column 1 is each value in schema order. In a `schema-values` table, column
 * 2 is the value's description: the `enumDescriptions` entry beside an enum,
 * or the `description` of a `oneOf`/`anyOf` branch. A branch's value is its
 * own `const`, or the `const` of the one property every branch fixes (the
 * `discriminator` names it when they fix several); a branch that is a `$ref`
 * to an enum adds that enum's values. A pointer to an object schema lists
 * its declared property names with their descriptions. A
 * `schema-keys` table has no description column. Further columns say what
 * the page maps each value to, so each row keeps its own cells there, and
 * every value then needs a row. Options after the source add generated
 * columns: `metadata=<key>` lists `enumMetadata[value][key]`, and
 * `fields=<file>#<pointer>` gives each value's object shape ("`a`, `b`;
 * optional `c`") from an `allOf` of `if`/`then` entries or a `oneOf` of
 * object branches.
 *
 * A field table renders from an object schema:
 *
 *   {/* schema-fields: core/account.json# *\/}
 *   | Field | Type | Required | Description |
 *   |---|---|---|---|
 *
 * Column 1 is each declared property (through `$ref` and `allOf`), in
 * declaration order; with the option `scope=own`, only the properties the
 * schema declares itself, without those a `$ref` brings in; with
 * `fields=a,b`, only the named properties, each checked against the object,
 * for a table that documents a deliberate subset. A column headed Type, Required, or Description (also
 * Meaning, Purpose, Notes, Details) is generated from the property schema;
 * any other column is the page's own, kept per row. A Required cell is Yes,
 * No, or, for a field an `allOf` entry requires when one property holds given
 * values, "When `tool` is `a` or `b`", including an `allOf` entry on an
 * enclosing schema that reaches the object through `properties`.
 *
 * Usage:
 *   node scripts/docs-schema-examples.cjs           # rewrite bound blocks and tables
 *   node scripts/docs-schema-examples.cjs --check   # fail on any finding
 *
 * Options:
 *   --docs-dir <dir>     docs tree to scan (default: docs)
 *   --schemas-dir <dir>  source schema tree (default: static/schemas/source)
 *
 * A block that contains "..." is illustrative and is not checked, as in
 * test:json-schema.
 *
 * Findings (each fails --check; only a stale body is fixed by a rewrite):
 *   - a marker that is not directly above a json fence;
 *   - a bound block without a parseable `$schema` that names a schema file;
 *   - a pointer that does not name an example in that schema;
 *   - a bound block whose body differs from the rendered example (stale);
 *   - a block with an AdCP `$schema` and no marker (hand-copied payload);
 *   - an unbound block equal to a root example of some schema (copy of it);
 *   - a table marker that is not directly above a table, or that names no
 *     list or object;
 *   - a bound table whose rows differ from the rendered list (stale), a value
 *     or field without a description where the table shows one, a row for no
 *     value or field, a missing row where the table has page columns, or a
 *     first cell that is not exactly one name;
 *   - an unbound table whose first column restates a schema value list or an
 *     object's properties (a nested-path row such as `a.b` or `a[].b`
 *     counts as property `a`): at least two names, and at least 80% of the
 *     table's names and of the list's are shared; or a table where two or
 *     more row names are properties of one object, a partial copy, which
 *     renders with `fields=` naming the subset. Pages a script generates
 *     and pages that record a past release (reference/whats-new-in-*,
 *     reference/release-notes,
 *     reference/migration/prerelease-upgrades, and the version-to-version
 *     guides reference/migration/<x>-<y>-to-<x>-<y>) are exempt;
 *   - a table marker on a page that records a past release, since its tables
 *     describe the version the page names;
 *   - a `{/* schema-none: <reason> *\/}` marker on a table that matches no
 *     schema list. The marker states why a table whose row names coincide
 *     with schema property names copies no schema list.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);

function readArg(name, fallback) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  if (index + 1 >= args.length) usage(`${name} requires a value`);
  return args[index + 1];
}

function usage(message) {
  console.error(message);
  console.error('Usage: node scripts/docs-schema-examples.cjs [--check] [--docs-dir <dir>] [--schemas-dir <dir>]');
  process.exit(2);
}

for (const arg of args) {
  if (arg.startsWith('--') && !['--check', '--docs-dir', '--schemas-dir'].includes(arg)) usage(`Unknown option: ${arg}`);
}

const CHECK = args.includes('--check');
const DOCS_DIR = path.resolve(readArg('--docs-dir', path.join(ROOT, 'docs')));
const SCHEMAS_DIR = path.resolve(readArg('--schemas-dir', path.join(ROOT, 'static', 'schemas', 'source')));
const DISPLAY_ROOT = DOCS_DIR.startsWith(`${ROOT}${path.sep}`) ? ROOT : path.dirname(DOCS_DIR);

const MARKER = /^([ \t]*)\{\/\*\s*schema-example:\s*(\S+)\s*\*\/\}[ \t]*$/;
const FENCE_OPEN = /^([ \t]*)```(\S*)(.*)$/;
const POINTER = /^#\/examples\/(0|[1-9]\d*)$/;
const ADCP_SCHEMA = /^(?:https?:\/\/[^/]+)?\/schemas\//;
const PLACEHOLDER = /\.\.\./;
const LINE_WIDTH = 100;

function walk(dir, predicate) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full, predicate));
    else if (entry.isFile() && predicate(entry.name)) files.push(full);
  }
  return files.sort();
}

/** Key-order-independent text of a JSON value, for equality. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * JSON with two-space indentation; an array of scalars stays on one line
 * when that line fits, as in the schema sources.
 */
function formatJson(value, indent = '') {
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    if (value.every((item) => item === null || typeof item !== 'object')) {
      const inline = `[${value.map((item) => JSON.stringify(item)).join(', ')}]`;
      if (indent.length + inline.length <= LINE_WIDTH) return inline;
    }
    const inner = `${indent}  `;
    return `[\n${value.map((item) => `${inner}${formatJson(item, inner)}`).join(',\n')}\n${indent}]`;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 0) return '{}';
    const inner = `${indent}  `;
    return `{\n${keys.map((key) => `${inner}${JSON.stringify(key)}: ${formatJson(value[key], inner)}`).join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(value);
}

/** The source schema file a `$schema` URI names, or null. */
function schemaFile(uri) {
  if (typeof uri !== 'string' || !ADCP_SCHEMA.test(uri)) return null;
  const relative = uri
    .replace(/^https?:\/\/[^/]+/, '')
    .replace(/^\/schemas\/(?:latest|v?\d+(?:\.\d+)*(?:-[^/]+)?)\//, '/schemas/')
    .replace(/^\/schemas\//, '')
    .split('#')[0];
  const file = path.resolve(SCHEMAS_DIR, relative);
  if (!file.startsWith(`${SCHEMAS_DIR}${path.sep}`) || !file.endsWith('.json') || !fs.existsSync(file)) return null;
  return file;
}

const schemaCache = new Map();
function loadSchema(file) {
  if (!schemaCache.has(file)) schemaCache.set(file, JSON.parse(fs.readFileSync(file, 'utf8')));
  return schemaCache.get(file);
}

/** canonical(example) -> "path#/examples/i" for every root example. */
function rootExampleIndex() {
  const index = new Map();
  for (const file of walk(SCHEMAS_DIR, (name) => name.endsWith('.json'))) {
    const schema = loadSchema(file);
    if (!Array.isArray(schema.examples)) continue;
    schema.examples.forEach((example, i) => {
      const key = canonical(example);
      if (!index.has(key)) index.set(key, `${path.relative(SCHEMAS_DIR, file)}#/examples/${i}`);
    });
  }
  return index;
}

/** Every fenced block in a docs file, with the marker above it if any. */
function scanFile(text) {
  const lines = text.split('\n');
  const blocks = [];
  const strayMarkers = [];
  let pendingMarker = null;
  for (let i = 0; i < lines.length; i++) {
    const marker = MARKER.exec(lines[i]);
    if (marker) {
      if (pendingMarker) strayMarkers.push(pendingMarker);
      pendingMarker = { line: i, indent: marker[1], pointer: marker[2] };
      continue;
    }
    const open = FENCE_OPEN.exec(lines[i]);
    if (!open) {
      if (pendingMarker && lines[i].trim() !== '') {
        strayMarkers.push(pendingMarker);
        pendingMarker = null;
      }
      continue;
    }
    const indent = open[1];
    let close = i + 1;
    while (close < lines.length && lines[close] !== `${indent}\`\`\`` && lines[close].trimEnd() !== `${indent}\`\`\``) close++;
    const body = lines.slice(i + 1, close).map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line)).join('\n');
    const block = { open: i, close, indent, lang: open[2], body, marker: null };
    if (pendingMarker) {
      if (/^json[c5]?$/.test(block.lang) && pendingMarker.indent === indent) block.marker = pendingMarker;
      else strayMarkers.push(pendingMarker);
      pendingMarker = null;
    }
    blocks.push(block);
    i = close;
  }
  if (pendingMarker) strayMarkers.push(pendingMarker);
  return { lines, blocks, strayMarkers };
}

function parseJson(body) {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function render(block, findings, at) {
  const parsed = parseJson(block.body);
  const file = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? schemaFile(parsed.$schema) : null;
  if (!file) {
    findings.push(`${at}: a schema-example block needs a "$schema" that names a schema in ${path.relative(ROOT, SCHEMAS_DIR) || SCHEMAS_DIR}`);
    return null;
  }
  const pointer = POINTER.exec(block.marker.pointer);
  const examples = loadSchema(file).examples;
  if (!pointer || !Array.isArray(examples) || Number(pointer[1]) >= examples.length) {
    findings.push(`${at}: ${block.marker.pointer} is not an example of ${path.relative(SCHEMAS_DIR, file)}; use #/examples/<index> of its root "examples"`);
    return null;
  }
  const example = examples[Number(pointer[1])];
  if (!example || typeof example !== 'object' || Array.isArray(example) || '$schema' in example) {
    findings.push(`${at}: ${path.relative(SCHEMAS_DIR, file)}${block.marker.pointer} is not an object instance that a "$schema" field can label`);
    return null;
  }
  return formatJson({ $schema: parsed.$schema, ...example });
}

// ---- value tables -------------------------------------------------------

const TABLE_MARKER = /^([ \t]*)\{\/\*\s*schema-(values|keys|fields):\s*(\S+)((?:\s+[a-z_]+=\S+)*)\s*\*\/\}[ \t]*$/;
// A table whose row names coincide with schema property names but that copies
// no schema list (another protocol's fields, a comparison across objects)
// carries the reason: {/* schema-none: <reason> */}.
const NONE_MARKER = /^([ \t]*)\{\/\*\s*schema-none:\s*(\S.*?)\s*\*\/\}[ \t]*$/;
const TABLE_ROW = /^[ \t]*\|.*\|[ \t]*$/;
const TABLE_SEPARATOR = /^[ \t]*\|(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*$/;
const KEY_CELL = /^`([^`\s|]+)`/;
const GENERATED_PAGE = /This file is generated by scripts\//;
// Pages that record a past release (release notes, prerelease upgrade notes,
// version-to-version migration guides) describe the version they name, not
// the current schema: their tables stay as written.
const PAST_RELEASE = /(^|\/)reference\/(whats-new-in-[^/]+|release-notes|migration\/prerelease-upgrades|migration\/\d+-\d+-to-\d+-\d+)\.mdx?$/;
const MIN_ROWS = 2;
const RESTATES = 0.8;

/** The key=value options after a table marker's source. */
function markerOptions(text) {
  return Object.fromEntries(text.trim().split(/\s+/).filter(Boolean).map((option) => option.split('=')));
}

/** The cells of a table row, split on unescaped pipes. */
function cells(line) {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return inner.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

function rowKey(line) {
  const match = KEY_CELL.exec(cells(line)[0] ?? '');
  return match ? match[1] : null;
}

/** Every markdown table outside fenced code, with the marker above it if any. */
function scanTables(lines) {
  const tables = [];
  const strayMarkers = [];
  let fence = null;
  let pendingMarker = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const open = /^([ \t]*)(```|~~~)/.exec(line);
    if (fence) {
      if (open && open[2] === fence) fence = null;
      continue;
    }
    if (open) {
      fence = open[2];
      continue;
    }
    const none = NONE_MARKER.exec(line);
    if (none) {
      if (pendingMarker) strayMarkers.push(pendingMarker);
      pendingMarker = { line: i, indent: none[1], mode: 'none', source: none[2], options: {} };
      continue;
    }
    const marker = TABLE_MARKER.exec(line);
    if (marker) {
      if (pendingMarker) strayMarkers.push(pendingMarker);
      pendingMarker = { line: i, indent: marker[1], mode: marker[2], source: marker[3], options: markerOptions(marker[4]) };
      continue;
    }
    if (TABLE_ROW.test(line) && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1])) {
      let end = i + 2;
      while (end < lines.length && TABLE_ROW.test(lines[end])) end++;
      const indent = /^[ \t]*/.exec(line)[0];
      tables.push({ header: i, body: i + 2, end, indent, marker: pendingMarker });
      pendingMarker = null;
      i = end - 1;
      continue;
    }
    if (pendingMarker && line.trim() !== '') {
      strayMarkers.push(pendingMarker);
      pendingMarker = null;
    }
  }
  if (pendingMarker) strayMarkers.push(pendingMarker);
  return { tables, strayMarkers };
}

function resolvePointer(document, pointer) {
  if (pointer === '' || pointer === '/') return document;
  let node = document;
  for (const raw of pointer.replace(/^\//, '').split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (node === null || typeof node !== 'object' || !(key in node)) return undefined;
    node = node[key];
  }
  return node;
}

/**
 * The values a marker names, each with its description: `enum` values take
 * the sibling `enumDescriptions`, and `oneOf`/`anyOf` const branches take
 * their own `description`. Returns a string when the marker names no list.
 */
function valueList(source) {
  const [relative, fragment = '/enum'] = source.split('#');
  const file = path.resolve(SCHEMAS_DIR, relative);
  if (!file.startsWith(`${SCHEMAS_DIR}${path.sep}`) || !file.endsWith('.json') || !fs.existsSync(file)) {
    return `${source} does not name a schema file in ${path.relative(ROOT, SCHEMAS_DIR) || SCHEMAS_DIR}`;
  }
  const schema = loadSchema(file);
  const pointer = fragment.startsWith('/') ? fragment : `/${fragment}`;
  const node = resolvePointer(schema, pointer);
  if (Array.isArray(node) && node.length > 0 && node.every((value) => typeof value === 'string')) {
    const parent = resolvePointer(schema, pointer.replace(/\/[^/]*$/, '')) ?? {};
    const descriptions = parent.enumDescriptions ?? {};
    return node.map((value) => ({ value, description: descriptions[value], metadata: parent.enumMetadata?.[value] }));
  }
  const owner = resolvePointer(schema, pointer.replace(/\/[^/]*$/, ''));
  const branches = constBranches(node, owner?.discriminator?.propertyName);
  if (branches) return branches.map((item) => ({ ...item, metadata: item.metadata ?? owner?.enumMetadata?.[item.value] }));
  // An object schema: its declared property names, each with its description.
  if (node && !Array.isArray(node) && typeof node === 'object' && node.properties && typeof node.properties === 'object') {
    const names = Object.keys(node.properties);
    if (names.length > 0) return names.map((value) => ({ value, description: node.properties[value]?.description }));
  }
  return `${source} names neither an enum, a list of const branches, nor an object with properties`;
}

/**
 * The values of a `oneOf`/`anyOf` list and each branch's description: each
 * branch's own `const`, or the `const` of the one property every branch
 * fixes (the discriminator of a list of object branches). Null otherwise.
 */
function constBranches(node, declared) {
  if (!Array.isArray(node) || node.length === 0 || !node.every((branch) => branch && typeof branch === 'object')) return null;
  if (node.every((branch) => typeof branch.const === 'string' || referencedEnum(branch))) {
    return node.flatMap((branch) => referencedEnum(branch) ?? [{ value: branch.const, description: branch.description }]);
  }
  const fixed = (branch) => Object.keys(branch.properties ?? {}).filter((key) => typeof branch.properties[key]?.const === 'string');
  let discriminators = fixed(node[0]).filter((key) => node.every((branch) => fixed(branch).includes(key)));
  // Branches that fix several properties name theirs with `discriminator`.
  if (discriminators.length > 1 && discriminators.includes(declared)) discriminators = [declared];
  if (discriminators.length !== 1) return null;
  const [key] = discriminators;
  return node.map((branch) => ({ value: branch.properties[key].const, description: branch.description }));
}

/** The values and descriptions of the string enum a `{ "$ref" }` branch names, or null. */
function referencedEnum(branch) {
  if (typeof branch.$ref !== 'string' || !branch.$ref.startsWith('/schemas/') || branch.$ref.includes('#')) return null;
  const file = path.join(SCHEMAS_DIR, branch.$ref.slice('/schemas/'.length));
  if (!file.startsWith(`${SCHEMAS_DIR}${path.sep}`) || !fs.existsSync(file)) return null;
  const target = loadSchema(file);
  if (!Array.isArray(target.enum) || !target.enum.every((value) => typeof value === 'string')) return null;
  return target.enum.map((value) => ({ value, description: target.enumDescriptions?.[value], metadata: target.enumMetadata?.[value] }));
}

/** A schema description as one table cell: one line, pipes escaped, MDX-safe outside code spans. */
function cellText(text) {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(`[^`]*`)/)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/[{}$]/g, (character) => `\\${character}`).replace(/</g, '&lt;')))
    .join('')
    .replace(/(?<!\\)\|/g, '\\|');
}

/** Every string enum and const-branch list in the schema tree, for the restatement check. */
function valueSetIndex() {
  const sets = [];
  const visit = (node, pointer, file) => {
    if (Array.isArray(node)) {
      node.forEach((item, i) => visit(item, `${pointer}/${i}`, file));
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'examples' || key === 'enumDescriptions' || key === 'default' || key === 'const') continue;
      const here = `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
      if (key === 'enum' && Array.isArray(value) && value.every((item) => typeof item === 'string')) {
        const described = value.every((item) => typeof node.enumDescriptions?.[item] === 'string');
        sets.push({ source: `${file}#${here}`, values: new Set(value), described });
      } else if (key === 'oneOf' || key === 'anyOf') {
        const branches = constBranches(value, node.discriminator?.propertyName);
        if (branches) {
          const described = branches.every((branch) => typeof branch.description === 'string');
          sets.push({ source: `${file}#${here}`, values: new Set(branches.map((branch) => branch.value)), described });
        }
      }
      visit(value, here, file);
    }
  };
  for (const file of walk(SCHEMAS_DIR, (name) => name.endsWith('.json'))) {
    visit(loadSchema(file), '', path.relative(SCHEMAS_DIR, file).split(path.sep).join('/'));
  }
  return sets.filter((set) => set.values.size >= MIN_ROWS);
}

/** The schema list an unbound table restates, or null. */
function restatedList(keys, sets) {
  const rows = new Set(keys);
  if (rows.size < MIN_ROWS) return null;
  let best = null;
  for (const set of sets) {
    let shared = 0;
    for (const key of rows) if (set.values.has(key)) shared++;
    if (shared < MIN_ROWS || shared / rows.size < RESTATES || shared / set.values.size < RESTATES) continue;
    // Among equal matches, suggest the list that describes its values: the
    // definition rather than a copy of it.
    const score = shared / rows.size + shared / set.values.size + (set.described ? 0.001 : 0);
    if (!best || score > best.score) best = { score, source: set.source };
  }
  return best && best.source.replace(/#\/enum$/, '');
}

/**
 * The object two or more of a table's row names are properties of, with the
 * shared names: a partial copy of its property list. Picks the object that
 * shares the most names, then the smallest.
 */
function partialFieldList(keys, sets) {
  const rows = [...new Set(keys)];
  let best = null;
  for (const set of sets) {
    const shared = rows.filter((key) => set.values.has(key));
    if (shared.length < MIN_ROWS) continue;
    const score = shared.length + shared.length / set.values.size;
    if (!best || score > best.score) best = { score, source: set.source, shared };
  }
  return best;
}

/** The schema a `$ref` names, from the file that holds it: `{ schema, file }`, or null. */
function resolveRef(ref, file) {
  const [target, fragment = ''] = ref.split('#');
  let targetFile = file;
  if (target) {
    if (!target.startsWith('/schemas/')) return null;
    targetFile = path.join(SCHEMAS_DIR, target.slice('/schemas/'.length));
    if (!targetFile.startsWith(`${SCHEMAS_DIR}${path.sep}`) || !fs.existsSync(targetFile)) return null;
  }
  const schema = resolvePointer(loadSchema(targetFile), fragment);
  return schema === undefined ? null : { schema, file: targetFile };
}

/**
 * The properties an object schema declares, through `$ref` and `allOf`, in
 * declaration order: name -> { schema, file, required }. With `own`, only
 * the properties the schema itself declares, not those a `$ref` brings in
 * (such as a shared response envelope).
 */
function declaredFields(node, file, fields = new Map(), seen = new Set(), own = false) {
  if (!node || typeof node !== 'object' || Array.isArray(node) || seen.has(node)) return fields;
  seen.add(node);
  if (typeof node.$ref === 'string' && !own) {
    const target = resolveRef(node.$ref, file);
    if (target) declaredFields(target.schema, target.file, fields, seen);
  }
  for (const [name, schema] of Object.entries(node.properties ?? {})) {
    // `false` or `{ not: {} }` forbids the property here: it is not a field of this object.
    if (schema === false || (schema && typeof schema === 'object' && schema.not && Object.keys(schema.not).length === 0)) {
      fields.delete(name);
      continue;
    }
    if (!fields.has(name)) fields.set(name, { schema, file, required: false });
  }
  for (const part of node.allOf ?? []) {
    declaredFields(part, file, fields, seen, own);
    const condition = valueCondition(part);
    if (!condition) continue;
    for (const name of part.then.required) {
      const field = fields.get(name);
      if (field) addCondition(field, condition);
    }
  }
  for (const name of node.required ?? []) if (fields.has(name)) fields.get(name).required = true;
  return fields;
}

/**
 * The condition of an `if`/`then` entry that requires fields when one property
 * holds given string values: `{ name, values }`. Null for any other shape.
 */
function valueCondition(part) {
  if (!part?.if || !Array.isArray(part.then?.required) || Object.keys(part.then).length !== 1) return null;
  return ifCondition(part.if);
}

/** The `{ name, values }` an `if` tests: one property holding given string values. */
function ifCondition(node) {
  if (!node || typeof node !== 'object' || Object.keys(node).some((key) => key !== 'properties' && key !== 'required')) return null;
  const tests = Object.entries(node.properties ?? {});
  if (tests.length !== 1) return null;
  const [name, test] = tests[0];
  const values = test?.const !== undefined ? [test.const] : test?.enum;
  if (!Array.isArray(values) || values.some((value) => typeof value !== 'string') || Object.keys(test).length !== 1) return null;
  return { name, values };
}

function addCondition(field, condition) {
  field.conditions ??= new Map();
  const values = field.conditions.get(condition.name) ?? [];
  field.conditions.set(condition.name, [...values, ...condition.values.filter((value) => !values.includes(value))]);
}

/**
 * Value conditions an ancestor declares for the table's object: an `allOf`
 * entry on an enclosing schema whose `then` reaches this object through
 * `properties` and requires some of its fields, such as a request that
 * requires `params.creative_id` when `scenario` is `force_creative_status`.
 */
function addAncestorConditions(fields, source) {
  const [relative, fragment = ''] = source.split('#');
  const file = path.resolve(SCHEMAS_DIR, relative);
  const segments = fragment.split('/').filter(Boolean).map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
  let node = loadSchema(file);
  for (let i = 0; i < segments.length && node && typeof node === 'object'; i++) {
    const rest = segments.slice(i);
    if (rest.length % 2 === 0 && rest.every((segment, j) => j % 2 === 1 || segment === 'properties')) {
      for (const part of node.allOf ?? []) {
        const condition = part?.if ? ifCondition(part.if) : null;
        if (!condition) continue;
        let target = part.then;
        for (let j = 1; j < rest.length && target; j += 2) target = target.properties?.[rest[j]];
        for (const name of target?.required ?? []) {
          const field = fields.get(name);
          if (field && !field.required) addCondition(field, condition);
        }
      }
    }
    node = node[segments[i]];
  }
}

/** A Required cell: Yes, No, or the value conditions that require the field. */
function requiredCell(field) {
  if (field.required) return 'Yes';
  if (!field.conditions) return 'No';
  const clauses = [...field.conditions].map(([name, values]) => {
    const listed = values.map((value) => `\`${value}\``);
    const last = listed.pop();
    const alternatives = listed.length > 0 ? `${listed.join(', ')}${listed.length > 1 ? ',' : ''} or ${last}` : last;
    return `\`${name}\` is ${alternatives}`;
  });
  return `When ${clauses.join('; or when ')}`;
}

/** A property's own description, or that of the schema it references. */
function fieldDescription(schema, file) {
  if (typeof schema?.description === 'string') return schema.description;
  const ref = schema?.$ref ?? (schema?.allOf?.length === 1 ? schema.allOf[0].$ref : undefined);
  const target = typeof ref === 'string' ? resolveRef(ref, file) : null;
  return target ? fieldDescription(target.schema, target.file) : undefined;
}

/** A field description with the property's lifecycle annotations, unless the text already states them. */
function withStatus(description, schema) {
  const notes = [];
  if (schema?.deprecated === true && !/deprecated/i.test(description)) notes.push('Deprecated.');
  if (schema?.['x-status'] === 'experimental' && !/experimental/i.test(description)) notes.push('Experimental.');
  if (typeof schema?.['x-added-in'] === 'string' && !/added in/i.test(description)) notes.push(`Added in ${schema['x-added-in'].replace(/\.0$/, '')}.`);
  return notes.length > 0 ? `${description} ${notes.join(' ')}` : description;
}

/**
 * A short type for a property: `string`, `integer[]`, a referenced schema's
 * title, a union, or an inline enum's values; then the property's own format,
 * bounds, pattern, and default.
 */
function fieldType(schema, file) {
  const base = baseType(schema, file, 0);
  const notes = constraintNotes(schema);
  return notes.length > 0 ? `${base}; ${notes.join('; ')}` : base;
}

function baseType(schema, file, depth) {
  if (!schema || typeof schema !== 'object' || depth > 4) return 'any';
  if (typeof schema.$ref === 'string') {
    const target = resolveRef(schema.$ref, file);
    if (target?.schema?.title) return target.schema.title;
    if (target && !schema.$ref.includes('#')) return path.basename(target.file, '.json');
    return target ? baseType(target.schema, target.file, depth + 1) : 'any';
  }
  if (schema.const !== undefined) return `\`${JSON.stringify(schema.const)}\``;
  if (Array.isArray(schema.enum)) {
    if (schema.enum.length > 12) return `${typeof schema.enum[0] === 'string' ? 'string' : 'value'}, one of ${schema.enum.length} values in the schema`;
    return schema.enum.map((value) => `\`${typeof value === 'string' ? value : JSON.stringify(value)}\``).join(' | ');
  }
  if (Array.isArray(schema.allOf)) {
    // A constrained reference (`allOf: [{ $ref }, { not: ... }]`) reads as the reference's type.
    const typed = schema.allOf.map((part) => baseType(part, file, depth + 1)).filter((type) => type !== 'any');
    if (typed.length > 0) return typed[0];
  }
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (types.length > 0) {
    return types.map((type) => {
      if (type === 'array') {
        const item = schema.items ? baseType(schema.items, file, depth + 1) : 'any';
        return `${item.includes(' | ') ? `(${item})` : item}[]`;
      }
      return type === 'string' && typeof schema.format === 'string' ? `string (${schema.format})` : type;
    }).join(' | ');
  }
  const branches = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(branches)) return [...new Set(branches.map((branch) => baseType(branch, file, depth + 1)))].join(' | ');
  return 'any';
}

/** The property's own bounds, pattern, and default, as short notes. */
function constraintNotes(schema) {
  if (!schema || typeof schema !== 'object') return [];
  const range = (min, max, unit) => {
    if (min === undefined && max === undefined) return null;
    const suffix = (count) => (unit ? ` ${count === 1 ? unit.replace(/s$/, '') : unit}` : '');
    if (min !== undefined && max !== undefined) return min === max ? `exactly ${min}${suffix(min)}` : `${min}–${max}${suffix(max)}`;
    return min !== undefined ? `at least ${min}${suffix(min)}` : `at most ${max}${suffix(max)}`;
  };
  const notes = [
    range(schema.minLength, schema.maxLength, 'characters'),
    range(schema.minimum, schema.maximum, ''),
    typeof schema.exclusiveMinimum === 'number' ? `greater than ${schema.exclusiveMinimum}` : null,
    typeof schema.exclusiveMaximum === 'number' ? `less than ${schema.exclusiveMaximum}` : null,
    range(schema.minItems, schema.maxItems, 'items'),
  ].filter(Boolean);
  if (typeof schema.pattern === 'string') notes.push(schema.pattern.length <= 40 ? `pattern \`${schema.pattern}\`` : 'pattern in the schema');
  if (schema.default !== undefined) notes.push(`default \`${JSON.stringify(schema.default)}\``);
  return notes;
}

const DESCRIPTION_LABELS = new Set(['description', 'meaning', 'purpose', 'notes', 'details']);

/** What a field table's header column holds: name, type, required, description, or page. */
function fieldColumn(label, index) {
  const name = label.replace(/[`*]/g, '').trim().toLowerCase().replace(/\?$/, '');
  if (index === 0) return 'name';
  if (name === 'type') return 'type';
  if (name === 'required') return 'required';
  if (DESCRIPTION_LABELS.has(name)) return 'description';
  return 'page';
}

/**
 * Render one bound table. Column 1 is each value of the schema list, in schema
 * order. A `schema-values` table's column 2 is the value's schema
 * description. Any further column says what the page maps the value to, so
 * each row keeps its own cells there. A value without a row is rendered when
 * the table has no such column, and is a finding otherwise; a row for no
 * value is a finding.
 */
function renderTable(lines, table, findings, at) {
  if (table.marker.mode === 'fields') return renderFields(lines, table, findings, at);
  const list = valueList(table.marker.source);
  if (typeof list === 'string') {
    findings.push(`${at}: ${list}`);
    return null;
  }
  const describe = table.marker.mode === 'values';
  const metadataKey = table.marker.options.metadata;
  const shapes = table.marker.options.fields ? conditionalShapes(table.marker.options.fields) : null;
  if (typeof shapes === 'string') {
    findings.push(`${at}: ${shapes}`);
    return null;
  }
  const generated = (describe ? 2 : 1) + (metadataKey ? 1 : 0) + (shapes ? 1 : 0);
  const width = cells(lines[table.header]).length;
  if (width < generated + (describe || generated > 1 ? 0 : 1)) {
    findings.push(`${at}: a schema-${table.marker.mode} table needs ${describe ? 'a value and a description column' : 'a value column and a column of its own'}`);
    return null;
  }
  if (describe) {
    const undescribed = list.filter((item) => typeof item.description !== 'string' || item.description.trim() === '');
    if (undescribed.length > 0) {
      findings.push(`${at}: ${undescribed.map((item) => `\`${item.value}\``).join(', ')} ha${undescribed.length === 1 ? 's' : 've'} no description in ${table.marker.source}`);
      return null;
    }
  }
  const rows = new Map();
  for (const line of lines.slice(table.body, table.end)) {
    const own = cells(line);
    const key = rowKey(line);
    if (key === null || own[0] !== `\`${key}\`` || rows.has(key)) {
      findings.push(`${at}: each row's first cell is one value in backticks; ${key !== null && rows.has(key) ? `\`${key}\` repeats` : `found "${own[0]}"`}`);
      return null;
    }
    rows.set(key, own);
  }
  const values = new Set(list.map((item) => item.value));
  const extra = [...rows.keys()].filter((key) => !values.has(key)).map((key) => `\`${key}\``);
  const missing = list.filter((item) => !rows.has(item.value)).map((item) => `\`${item.value}\``);
  if (extra.length > 0) findings.push(`${at}: ${extra.join(', ')} ${extra.length === 1 ? 'is not a value' : 'are not values'} of ${table.marker.source}`);
  if (missing.length > 0 && width > generated) findings.push(`${at}: no row for ${missing.join(', ')} of ${table.marker.source}`);
  if (extra.length > 0 || (missing.length > 0 && width > generated)) return null;
  return list.map((item) => {
    const parts = [`\`${item.value}\``];
    if (describe) parts.push(cellText(item.description));
    if (metadataKey) parts.push(metadataCell(item.metadata?.[metadataKey]));
    if (shapes) parts.push(shapes.get(item.value) ?? '—');
    parts.push(...(rows.get(item.value) ?? []).slice(generated, width));
    return `${table.indent}| ${parts.join(' | ')} |`;
  });
}

/** An enumMetadata entry as a cell: a list of names in backticks, or a dash. */
function metadataCell(value) {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return '—';
  return (Array.isArray(value) ? value : [value]).map((item) => `\`${item}\``).join(', ');
}

/**
 * The per-value object shapes in an `allOf` of `if`/`then` entries: for each
 * entry whose `if` fixes one property to a value, the one object property
 * its `then` declares, as "required fields; optional fields". Map value ->
 * cell, or a string finding.
 */
function conditionalShapes(source) {
  const [relative, fragment = ''] = source.split('#');
  const file = path.resolve(SCHEMAS_DIR, relative);
  if (!file.startsWith(`${SCHEMAS_DIR}${path.sep}`) || !fs.existsSync(file)) return `fields=${source} does not name a schema file`;
  const node = resolvePointer(loadSchema(file), fragment);
  if (!Array.isArray(node)) return `fields=${source} names no list of if/then entries or object branches`;
  const shapes = new Map();
  const list = (names) => names.map((name) => `\`${name}\``).join(', ');
  const cell = (shape, skip) => {
    const names = Object.keys(shape.properties ?? {}).filter((name) => name !== skip);
    const required = (shape.required ?? []).filter((name) => names.includes(name));
    const optional = names.filter((name) => !required.includes(name));
    return [list(required), optional.length > 0 ? `optional ${list(optional)}` : ''].filter(Boolean).join('; ') || '—';
  };
  // A oneOf/anyOf of object branches: each branch's own fields, less the discriminator.
  const fixed = (branch) => Object.keys(branch?.properties ?? {}).filter((key) => typeof branch.properties[key]?.const === 'string');
  const discriminators = node.length > 0 && !node.some((entry) => entry?.if)
    ? fixed(node[0]).filter((key) => node.every((branch) => fixed(branch).includes(key)))
    : [];
  if (discriminators.length === 1) {
    const [key] = discriminators;
    for (const branch of node) shapes.set(branch.properties[key].const, cell(branch, key));
    return shapes;
  }
  for (const entry of node) {
    const fixedValues = Object.values(entry?.if?.properties ?? {}).map((condition) => condition?.const).filter((value) => typeof value === 'string');
    const objects = Object.values(entry?.then?.properties ?? {}).filter((schema) => schema?.properties);
    if (fixedValues.length !== 1 || objects.length !== 1) continue;
    shapes.set(fixedValues[0], cell(objects[0]));
  }
  if (shapes.size === 0) return `fields=${source} names no list of if/then entries or object branches`;
  return shapes;
}

/** The object schema a schema-fields marker names, or a string finding. */
function fieldList(source, own) {
  const [relative, fragment = ''] = source.split('#');
  const file = path.resolve(SCHEMAS_DIR, relative);
  if (!file.startsWith(`${SCHEMAS_DIR}${path.sep}`) || !file.endsWith('.json') || !fs.existsSync(file)) {
    return `${source} does not name a schema file in ${path.relative(ROOT, SCHEMAS_DIR) || SCHEMAS_DIR}`;
  }
  const node = resolvePointer(loadSchema(file), fragment);
  const fields = declaredFields(node, file, new Map(), new Set(), own);
  if (fields.size === 0) return `${source} names no object schema with declared properties`;
  return fields;
}

/**
 * Render one bound field table. Column 1 is each declared property, in
 * declaration order. A column headed Type, Required, or Description (also
 * Meaning, Purpose, Notes, Details) is generated from the property schema;
 * any other column is the page's own, kept per row.
 */
function renderFields(lines, table, findings, at) {
  let fields = fieldList(table.marker.source, table.marker.options.scope === 'own');
  if (typeof fields === 'string') {
    findings.push(`${at}: ${fields}`);
    return null;
  }
  addAncestorConditions(fields, table.marker.source);
  if (table.marker.options.fields) {
    // A deliberate subset: the named properties, in schema order, each checked against the object.
    const names = table.marker.options.fields.split(',').filter(Boolean);
    const unknown = names.filter((name) => !fields.has(name)).map((name) => `\`${name}\``);
    if (unknown.length > 0) {
      findings.push(`${at}: fields= names ${unknown.join(', ')}, not ${unknown.length === 1 ? 'a property' : 'properties'} of ${table.marker.source}`);
      return null;
    }
    fields = new Map([...fields].filter(([name]) => names.includes(name)));
  }
  const columns = cells(lines[table.header]).map(fieldColumn);
  const describes = columns.includes('description');
  const pageColumns = columns.some((column) => column === 'page');
  if (describes) {
    const undescribed = [...fields].filter(([, field]) => !fieldDescription(field.schema, field.file)?.trim()).map(([name]) => `\`${name}\``);
    if (undescribed.length > 0) {
      findings.push(`${at}: ${undescribed.join(', ')} ha${undescribed.length === 1 ? 's' : 've'} no description in ${table.marker.source}`);
      return null;
    }
  }
  const rows = new Map();
  for (const line of lines.slice(table.body, table.end)) {
    const own = cells(line);
    const key = rowKey(line);
    if (key === null || own[0] !== `\`${key}\`` || rows.has(key)) {
      findings.push(`${at}: each row's first cell is one field name in backticks; ${key !== null && rows.has(key) ? `\`${key}\` repeats` : `found "${own[0]}"`}`);
      return null;
    }
    rows.set(key, own);
  }
  const extra = [...rows.keys()].filter((key) => !fields.has(key)).map((key) => `\`${key}\``);
  const missing = [...fields.keys()].filter((name) => !rows.has(name)).map((name) => `\`${name}\``);
  if (extra.length > 0) findings.push(`${at}: ${extra.join(', ')} ${extra.length === 1 ? 'is not a property' : 'are not properties'} of ${table.marker.source}`);
  if (missing.length > 0 && pageColumns) findings.push(`${at}: no row for ${missing.join(', ')} of ${table.marker.source}`);
  if (extra.length > 0 || (missing.length > 0 && pageColumns)) return null;
  return [...fields].map(([name, field]) => {
    const own = rows.get(name) ?? [];
    const parts = columns.map((column, i) => {
      if (column === 'name') return `\`${name}\``;
      if (column === 'type') return cellText(fieldType(field.schema, field.file));
      if (column === 'required') return requiredCell(field);
      if (column === 'description') return cellText(withStatus(fieldDescription(field.schema, field.file), field.schema));
      return own[i] ?? '';
    });
    return `${table.indent}| ${parts.join(' | ')} |`;
  });
}

/** Every object schema with at least MIN_ROWS declared properties, for the restatement check. */
function fieldSetIndex() {
  const sets = [];
  const visit = (node, pointer, file, relative) => {
    if (Array.isArray(node)) {
      node.forEach((item, i) => visit(item, `${pointer}/${i}`, file, relative));
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
      const names = [...declaredFields(node, file).keys()];
      if (names.length >= MIN_ROWS) {
        const described = names.every((name) => typeof node.properties[name]?.description === 'string');
        sets.push({ source: `${relative}#${pointer}`, values: new Set(names), described });
      }
      // A table may document only what the schema adds to a shared envelope it references.
      const own = [...declaredFields(node, file, new Map(), new Set(), true).keys()];
      if (own.length >= MIN_ROWS && own.length < names.length) {
        sets.push({ source: `${relative}#${pointer} scope=own`, values: new Set(own), described: false });
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'examples' || key === 'enumDescriptions' || key === 'enumMetadata' || key === 'default' || key === 'const') continue;
      if (key === 'properties' && value && typeof value === 'object') {
        for (const [name, child] of Object.entries(value)) visit(child, `${pointer}/properties/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`, file, relative);
        continue;
      }
      visit(value, `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, file, relative);
    }
  };
  for (const file of walk(SCHEMAS_DIR, (name) => name.endsWith('.json'))) {
    visit(loadSchema(file), '', file, path.relative(SCHEMAS_DIR, file).split(path.sep).join('/'));
  }
  return sets;
}

function main() {
  const examples = rootExampleIndex();
  const valueSets = valueSetIndex();
  const fieldSets = fieldSetIndex();
  const findings = [];
  let bound = 0;
  let tablesBound = 0;
  let rewritten = 0;

  for (const file of walk(DOCS_DIR, (name) => /\.mdx?$/.test(name))) {
    const text = fs.readFileSync(file, 'utf8');
    const relative = path.relative(DISPLAY_ROOT, file);
    const { lines, blocks, strayMarkers } = scanFile(text);
    for (const marker of strayMarkers) {
      findings.push(`${relative}:${marker.line + 1}: schema-example marker is not directly above a json fence at the same indentation`);
    }

    const replacements = [];
    for (const block of blocks) {
      const at = `${relative}:${block.open + 1}`;
      if (block.marker) {
        bound++;
        const rendered = render(block, findings, at);
        if (rendered === null || rendered === block.body) continue;
        if (CHECK) {
          findings.push(`${at}: stale; the block differs from ${block.marker.pointer} of its "$schema". Run npm run build:docs-examples`);
        } else {
          replacements.push({ start: block.open + 1, end: block.close, lines: rendered.split('\n').map((line) => `${block.indent}${line}`) });
        }
        continue;
      }
      // A block with "..." is illustrative, as in test:json-schema.
      if (!/^json[c5]?$/.test(block.lang) || PLACEHOLDER.test(block.body)) continue;
      const parsed = parseJson(block.body);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      if (typeof parsed.$schema === 'string' && ADCP_SCHEMA.test(parsed.$schema)) {
        findings.push(`${at}: a payload block with a "$schema" must come from that schema's examples; add the instance to its "examples" and put {/* schema-example: #/examples/<index> */} above the fence`);
        continue;
      }
      const instance = { ...parsed };
      delete instance.$schema;
      const copy = examples.get(canonical(instance));
      if (copy) {
        findings.push(`${at}: the block copies ${copy}; add its "$schema" and bind it with {/* schema-example: ${copy.slice(copy.indexOf('#'))} */}`);
      }
    }

    const { tables, strayMarkers: strayTableMarkers } = scanTables(lines);
    for (const marker of strayTableMarkers) {
      findings.push(`${relative}:${marker.line + 1}: schema-${marker.mode} marker is not directly above a table`);
    }
    const pastRelease = PAST_RELEASE.test(relative.split(path.sep).join('/'));
    const exempt = GENERATED_PAGE.test(text) || pastRelease;
    for (const table of tables) {
      const at = `${relative}:${table.header + 1}`;
      if (table.marker && pastRelease) {
        findings.push(`${at}: the page records a past release; its tables describe that version, so remove the schema-${table.marker.mode} marker`);
        continue;
      }
      if (table.marker?.mode === 'none') {
        if (!/\bsource\b/.test(table.marker.source)) {
          findings.push(`${at}: a schema-none reason names the table's own source ("source: RFC 7517") or says it has none ("no list source")`);
        }
        const tops = lines.slice(table.body, table.end).map(rowKey).filter((key) => key !== null).map((key) => key.split(/[.[]/)[0]);
        if (!restatedList(tops, valueSets) && !restatedList(tops, fieldSets) && !partialFieldList(tops, fieldSets)) {
          findings.push(`${at}: schema-none marker on a table that matches no schema list; remove it`);
        }
        continue;
      }
      if (table.marker) {
        tablesBound++;
        const rendered = renderTable(lines, table, findings, at);
        if (rendered === null) continue;
        const current = lines.slice(table.body, table.end);
        if (rendered.join('\n') === current.join('\n')) continue;
        if (CHECK) {
          findings.push(`${at}: stale; the table differs from ${table.marker.source}. Run npm run build:docs-examples`);
        } else {
          replacements.push({ start: table.body, end: table.end, lines: rendered });
        }
        continue;
      }
      if (exempt) continue;
      const keys = lines.slice(table.body, table.end).map(rowKey).filter((key) => key !== null);
      const source = restatedList(keys, valueSets);
      if (source) {
        findings.push(`${at}: the table restates ${source}; render it with {/* schema-values: ${source} */} above it, or schema-keys when no column describes the value`);
        continue;
      }
      // A nested-path row (`a.b`, `a[].b`) documents a field of property `a`.
      const tops = keys.map((key) => key.split(/[.[]/)[0]);
      const object = restatedList(tops, fieldSets);
      if (object) {
        findings.push(`${at}: the table restates the properties of ${object}; render it with {/* schema-fields: ${object} */} above it`);
        continue;
      }
      const partial = partialFieldList(tops, fieldSets);
      if (partial) {
        findings.push(`${at}: ${partial.shared.map((name) => `\`${name}\``).join(', ')} ${partial.shared.length === 1 ? 'is a property' : 'are properties'} of ${partial.source}; render the table with {/* schema-fields: ${partial.source} */}, or fields=${partial.shared.join(',')} for a deliberate subset`);
      }
    }

    if (replacements.length > 0) {
      for (const { start, end, lines: body } of replacements.sort((a, b) => b.start - a.start)) {
        lines.splice(start, end - start, ...body);
        rewritten++;
      }
      fs.writeFileSync(file, lines.join('\n'));
    }
  }

  for (const finding of findings) console.error(finding);
  const summary = `${bound} docs blocks render from schema examples and ${tablesBound} tables from schema value lists`;
  if (findings.length > 0) {
    console.error(`\n${findings.length} finding(s); ${summary}.`);
    process.exit(1);
  }
  console.log(CHECK ? `OK: ${summary}.` : `${summary}; rewrote ${rewritten}.`);
}

main();
