#!/usr/bin/env node
/**
 * Layer and module guard for AdCP source schemas (#8898, #8359).
 *
 * scripts/schema-layers.json declares the layers from bottom to top and the
 * modules (the protocol domains, keyed to `supported_protocols`). Every schema
 * has one layer and at most one module. A schema is a file, or a named
 * definition (`path#/$defs/name`) that the layer file lists. A schema's layer
 * and module come from its entry under `schemas`, then from its file's entry,
 * then from the longest matching path prefix. An alias left at a moved file's
 * old path (lint-schema-paths.cjs's alias form) with no entry of its own takes
 * its target's layer and module. An entry changes no published schema.
 *
 * Rules, applied to every `$ref` in a schema position:
 *
 *   up-edge                       the ref points to a higher layer.
 *   skip-layer                    the ref points more than one layer down, to
 *                                 a layer that isn't a floor. A floor layer
 *                                 may be referenced from any layer above it.
 *   undeclared-module-dependency  a schema in module A references module B,
 *                                 and A doesn't list B in `may_depend_on`.
 *   shared-to-module              a schema with no module references a
 *                                 module's schema in the same layer. Shared
 *                                 schemas build on modules only from a higher
 *                                 layer.
 *   directory-cycle               a ref between two top-level directories
 *                                 that reference each other in a cycle. An
 *                                 alias counts as its target's directory.
 *   schema-cycle                  a ref between two schemas that reference
 *                                 each other in a cycle.
 *
 * Each finding is keyed by its rule and its two schemas (for directory-cycle,
 * its two directories), so a ref that moves inside a file keeps its entry and
 * a cycle that loses members loses only their entries.
 *
 * The declared module graph must be acyclic. A `$ref` that points into the
 * AdCP schema tree but resolves to no file is an error, including a
 * version-pinned ref (`/schemas/3.2.1/...`), which resolves against the
 * source tree because a pinned ref is still a dependency. A schema file that
 * no layer covers is an error.
 *
 * The walker visits schema positions only. Values under `examples`,
 * `default`, `const`, `enum` and `x-*` annotations are instance data or
 * metadata and are never read as schemas.
 *
 * Findings that existed when the lint landed are recorded in
 * scripts/lint-schema-layers-baseline.json. The lint fails on a finding that isn't recorded and on a recorded
 * entry that no longer occurs. With --baseline-ref <git ref> (or
 * ADCP_SCHEMA_LAYERS_BASELINE_REF, for the default baseline) it also fails when the baseline holds an
 * entry that the baseline at that ref lacks, so the baseline only shrinks.
 *
 *   --layers <file>     the layer file (default scripts/schema-layers.json)
 *   --suggest           print, for each shared file that exactly one module
 *                       uses, that module; advisory, never fails
 *
 * The other options (--schemas-dir, --baseline, --update-baseline, --all) are
 * schema-convention-lint.cjs's.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  DEFAULT_SCHEMAS_DIR,
  countBy,
  isSchema,
  loadSchemaTree,
  readArg,
  runCli,
  toPosix,
  unescapePointerToken,
  walkSchema,
} = require('./schema-convention-lint.cjs');
const { isAlias } = require('./lint-schema-paths.cjs');

const DEFAULT_LAYERS_PATH = path.join(__dirname, 'schema-layers.json');
const DEFAULT_BASELINE_PATH = path.join(__dirname, 'lint-schema-layers-baseline.json');
const BASELINE_REF_ENV = 'ADCP_SCHEMA_LAYERS_BASELINE_REF';
const BASELINE_COMMENT =
  'Findings recorded by scripts/lint-schema-layers.cjs, keyed by rule and site (the two schemas of a ref; for directory-cycle, the two directories). This list only shrinks: fix a finding, then delete its entry. CI fails a pull request whose baseline holds an entry its target branch\'s baseline lacks.';

const FIX_HINT =
  'A ref may point to its own layer, the layer directly below, or a floor layer, and to another module only' +
  ' when its module lists that module in may_depend_on. Fix a new finding by referencing a schema in a layer' +
  ' both sides may use, or by giving the schema the layer or module it belongs to in scripts/schema-layers.json' +
  ' (an entry changes no published schema). The baseline only shrinks.';

const RULES = [
  'up-edge',
  'skip-layer',
  'undeclared-module-dependency',
  'shared-to-module',
  'directory-cycle',
  'schema-cycle',
];

// A named definition that the layer file may list as its own schema.
const DEFINITION_POINTER = /^\/(?:\$defs|definitions)\/[^/]+$/;

function byString(a, b) {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Refs

const ADCP_HOSTS = new Set(['adcontextprotocol.org', 'www.adcontextprotocol.org']);
const SCHEMA_VERSION_SEGMENT = /^\/schemas\/(?:latest|v?\d+(?:\.\d+)*(?:-[\w.]+)?)\//;

/**
 * Maps a ref base or `$id` to a schema-relative path. Returns null for refs
 * outside the AdCP schema tree (other hosts). Version-pinned and `latest`
 * paths map to the same source file.
 */
function normalizeSchemaPath(value) {
  let normalized = value;
  if (/^[a-z][a-z0-9+.-]*:/i.test(normalized)) {
    let parsed;
    try {
      parsed = new URL(normalized);
    } catch {
      return null;
    }
    if (!/^https?:$/.test(parsed.protocol) || !ADCP_HOSTS.has(parsed.hostname)) return null;
    normalized = parsed.pathname;
  }
  normalized = normalized.replace(SCHEMA_VERSION_SEGMENT, '/schemas/');
  normalized = normalized.replace(/^\/schemas\//, '');
  return normalized.replace(/^\.\//, '');
}

/**
 * Resolves a ref to a schema file. Returns null for same-document refs and
 * refs outside the AdCP schema tree, `{ target, fragment }` when it resolves,
 * and `{ unresolved: true }` when it points into the tree but no file matches.
 */
function resolveRefTarget(ref, fromPath, tree) {
  const hashIndex = ref.indexOf('#');
  const base = hashIndex === -1 ? ref : ref.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? '' : ref.slice(hashIndex + 1);
  if (!base) return null;
  const key = base.startsWith('.')
    ? toPosix(path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), base)))
    : normalizeSchemaPath(base);
  if (!key) return null;
  const document = tree.byPath.get(key);
  return document ? { target: document.relativePath, fragment } : { unresolved: true };
}

/** The top-level directory of a file, or the file itself at the root. */
function unitOf(relativePath) {
  const slash = relativePath.indexOf('/');
  return slash === -1 ? relativePath : relativePath.slice(0, slash);
}

function fileOf(schemaKey) {
  const hashIndex = schemaKey.indexOf('#');
  return hashIndex === -1 ? schemaKey : schemaKey.slice(0, hashIndex);
}

// ---------------------------------------------------------------------------
// Layer file

/** Returns the members of a cycle in a name → targets graph, or null. */
function findCycle(graph) {
  const state = new Map();
  const stack = [];
  function visit(name) {
    state.set(name, 'visiting');
    stack.push(name);
    for (const next of graph.get(name) || []) {
      if (!graph.has(next)) continue;
      if (state.get(next) === 'visiting') return [...stack.slice(stack.indexOf(next)), next];
      if (!state.has(next)) {
        const cycle = visit(next);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    state.set(name, 'done');
    return null;
  }
  for (const name of [...graph.keys()].sort(byString)) {
    if (!state.has(name)) {
      const cycle = visit(name);
      if (cycle) return cycle;
    }
  }
  return null;
}

function prefixMatcher(prefixes) {
  const sorted = [...prefixes].sort((a, b) => b.prefix.length - a.prefix.length);
  return (relativePath) => {
    const match = sorted.find(({ prefix }) =>
      prefix.endsWith('/') ? relativePath.startsWith(prefix) : relativePath === prefix);
    return match ? match.value : null;
  };
}

function checkPath(prefix, label, seen, owner, errors) {
  if (typeof prefix !== 'string' || !prefix || prefix.startsWith('/') || prefix.includes('\\')) {
    errors.push(`${label}: ${JSON.stringify(prefix)} must be a schema-relative file or directory prefix`);
    return false;
  }
  if (seen.has(prefix)) {
    errors.push(`${label}: ${prefix} is already in ${seen.get(prefix)}`);
    return false;
  }
  seen.set(prefix, owner);
  return true;
}

/**
 * Builds the layer model from the layer file: the layers bottom to top, the
 * modules with their declared dependencies, and `layerOf` / `moduleOf` for a
 * schema key (a file path, or `path#/$defs/name` when the layer file lists
 * that definition).
 */
function buildLayerModel(config, { aliasTargetOf = () => null } = {}) {
  const errors = [];
  if (!isSchema(config) || !Array.isArray(config.layers) || config.layers.length === 0) {
    return { errors: ['the layer file must have a non-empty layers array'] };
  }

  const layers = [];
  const rankByName = new Map();
  const layerPrefixes = [];
  const seenLayerPaths = new Map();
  config.layers.forEach((layer, rank) => {
    const label = `layers[${rank}]`;
    if (!isSchema(layer) || typeof layer.name !== 'string' || !layer.name) {
      errors.push(`${label}.name must be a non-empty string`);
      return;
    }
    if (rankByName.has(layer.name)) errors.push(`${label}.name duplicates ${layer.name}`);
    rankByName.set(layer.name, rank);
    if (layer.floor !== undefined && typeof layer.floor !== 'boolean') {
      errors.push(`${label}.floor must be a boolean`);
    }
    if (layer.paths !== undefined && !Array.isArray(layer.paths)) {
      errors.push(`${label}.paths must be an array`);
    }
    for (const prefix of Array.isArray(layer.paths) ? layer.paths : []) {
      if (checkPath(prefix, `${label}.paths`, seenLayerPaths, `layer ${layer.name}`, errors)) {
        layerPrefixes.push({ prefix, value: rank });
      }
    }
    layers.push({ name: layer.name, rank, floor: layer.floor === true });
  });

  const modules = new Map();
  const modulePrefixes = [];
  const seenModulePaths = new Map();
  if (config.modules !== undefined && !isSchema(config.modules)) errors.push('modules must be an object');
  for (const [name, module] of Object.entries(isSchema(config.modules) ? config.modules : {})) {
    const label = `modules.${name}`;
    const paths = isSchema(module) && Array.isArray(module.paths) ? module.paths : [];
    const mayDependOn = isSchema(module) && Array.isArray(module.may_depend_on) ? module.may_depend_on : [];
    if (paths.length === 0) errors.push(`${label}.paths must list at least one path`);
    for (const prefix of paths) {
      if (checkPath(prefix, `${label}.paths`, seenModulePaths, `module ${name}`, errors)) {
        modulePrefixes.push({ prefix, value: name });
      }
    }
    modules.set(name, new Set(mayDependOn));
  }
  for (const [name, mayDependOn] of modules) {
    for (const target of mayDependOn) {
      if (target === name) errors.push(`modules.${name}.may_depend_on lists itself`);
      else if (!modules.has(target)) errors.push(`modules.${name}.may_depend_on names unknown module ${target}`);
    }
  }
  const cycle = findCycle(modules);
  if (cycle) errors.push(`declared module dependencies form a cycle: ${cycle.join(' → ')}`);

  const entries = new Map();
  const definitionsByFile = new Map();
  if (config.schemas !== undefined && !isSchema(config.schemas)) errors.push('schemas must be an object');
  for (const [key, entry] of Object.entries(isSchema(config.schemas) ? config.schemas : {})) {
    const label = `schemas.${key}`;
    const file = fileOf(key);
    const pointer = key.slice(file.length + 1);
    if (key.includes('#') && !DEFINITION_POINTER.test(pointer)) {
      errors.push(`${label}: a schema key is a file path or <path>#/$defs/<name>`);
      continue;
    }
    if (!isSchema(entry) || (entry.layer === undefined && entry.module === undefined)) {
      errors.push(`${label} must give a layer, a module, or both`);
      continue;
    }
    if (entry.layer !== undefined && !rankByName.has(entry.layer)) {
      errors.push(`${label}.layer names unknown layer ${entry.layer}`);
    }
    if (entry.module !== undefined && entry.module !== null && !modules.has(entry.module)) {
      errors.push(`${label}.module names unknown module ${entry.module}`);
    }
    entries.set(key, entry);
    if (pointer) {
      if (!definitionsByFile.has(file)) definitionsByFile.set(file, []);
      definitionsByFile.get(file).push(pointer);
    }
  }

  const layerByPrefix = prefixMatcher(layerPrefixes);
  const moduleByPrefix = prefixMatcher(modulePrefixes);
  const own = (key, field) => {
    const entry = entries.get(key);
    return entry && entry[field] !== undefined ? { value: entry[field] } : null;
  };
  // An alias with no entry of its own resolves to its target, through chains of aliases.
  function aliasTarget(key, field) {
    const seen = new Set();
    let current = key;
    while (current === fileOf(current) && !own(current, field) && aliasTargetOf(current) && !seen.has(current)) {
      seen.add(current);
      current = aliasTargetOf(current);
    }
    return current;
  }
  function rankOf(schemaKey) {
    const key = aliasTarget(schemaKey, 'layer');
    const file = fileOf(key);
    const found = own(key, 'layer') || own(file, 'layer');
    return found ? rankByName.get(found.value) : layerByPrefix(file);
  }
  function moduleOf(schemaKey) {
    const key = aliasTarget(schemaKey, 'module');
    const file = fileOf(key);
    const found = own(key, 'module') || own(file, 'module');
    return found ? found.value : moduleByPrefix(file);
  }
  /** The schema a pointer inside `file` belongs to: a listed definition, or the file. */
  function schemaAt(file, pointer) {
    for (const definition of definitionsByFile.get(file) || []) {
      if (pointer === definition || pointer.startsWith(`${definition}/`)) return `${file}#${definition}`;
    }
    return file;
  }

  return { errors, layers, modules, entries, rankOf, moduleOf, schemaAt, aliasTargetOf };
}

function readJson(file, label) {
  if (!fs.existsSync(file)) return { error: `missing ${label}: ${file}` };
  try {
    return { value: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    return { error: `invalid ${label} JSON: ${error.message}` };
  }
}

/** Maps each alias file in the tree to the file it references. */
function aliasTargets(tree) {
  const documents = new Map(tree.documents.map(({ relativePath, schema }) => [relativePath, schema]));
  const targets = new Map();
  for (const [file, schema] of documents) {
    if (isAlias(schema, documents)) targets.set(file, schema.allOf[0].$ref.slice('/schemas/'.length));
  }
  return targets;
}

/**
 * Reads and builds the layer model for a schema tree (loaded with
 * schema-convention-lint.cjs's loadSchemaTree); for other lints that need a
 * schema's layer or module.
 */
function loadLayerModel(tree, layersPath = DEFAULT_LAYERS_PATH, layersValue = undefined) {
  let config = layersValue;
  if (config === undefined) {
    const read = readJson(layersPath, 'layer file');
    if (read.error) return { errors: [read.error] };
    config = read.value;
  }
  const targets = aliasTargets(tree);
  return buildLayerModel(config, { aliasTargetOf: (file) => targets.get(file) || null });
}

// ---------------------------------------------------------------------------
// Graph analysis

/** Tarjan's algorithm, iterative. Returns the components of two or more nodes. */
function stronglyConnected(nodes, adjacency) {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const components = [];
  let counter = 0;
  for (const root of nodes) {
    if (index.has(root)) continue;
    const work = [[root, 0]];
    index.set(root, counter);
    low.set(root, counter);
    counter += 1;
    stack.push(root);
    onStack.add(root);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      const [node] = frame;
      const next = [...(adjacency.get(node) || [])];
      if (frame[1] < next.length) {
        const child = next[frame[1]];
        frame[1] += 1;
        if (!index.has(child)) {
          index.set(child, counter);
          low.set(child, counter);
          counter += 1;
          stack.push(child);
          onStack.add(child);
          work.push([child, 0]);
        } else if (onStack.has(child)) {
          low.set(node, Math.min(low.get(node), index.get(child)));
        }
        continue;
      }
      work.pop();
      if (work.length > 0) {
        const parent = work[work.length - 1][0];
        low.set(parent, Math.min(low.get(parent), low.get(node)));
      }
      if (low.get(node) === index.get(node)) {
        const component = [];
        let member;
        do {
          member = stack.pop();
          onStack.delete(member);
          component.push(member);
        } while (member !== node);
        if (component.length > 1) components.push(component.sort(byString));
      }
    }
  }
  return components.sort((a, b) => byString(a.join(), b.join()));
}

function addEdge(adjacency, from, to) {
  if (!adjacency.has(from)) adjacency.set(from, new Set());
  adjacency.get(from).add(to);
}

function fragmentPointer(fragment) {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
}

/**
 * Builds the schema graph and every finding. Edge findings are deduplicated
 * per rule and schema pair, and keep each referencing site.
 */
function analyze(tree, model) {
  const { layers, rankOf, moduleOf, schemaAt, aliasTargetOf } = model;
  // An alias stands for its target, so it sits in its target's directory.
  const unitOfFile = (file) => {
    const seen = new Set();
    let current = file;
    while (aliasTargetOf(current) && !seen.has(current)) {
      seen.add(current);
      current = aliasTargetOf(current);
    }
    return unitOf(current);
  };
  const errors = [];
  const findings = new Map();
  // Cycles are found on a finer graph: every top-level definition, listed or not, is its own node,
  // so a listed definition that uses an unlisted sibling isn't a cycle through its file.
  const cycleGraph = new Map();
  const definitionAt = (file, pointer) => {
    const match = /^\/(?:\$defs|definitions)\/[^/]+/.exec(pointer);
    return match ? `${file}#${match[0]}` : file;
  };
  const unitGraph = new Map();
  const unitEdgePairs = new Map();
  const consumers = new Map();
  const schemaKeys = new Set();
  let siteCount = 0;
  let crossFileSites = 0;

  function record(rule, site, data, at) {
    const id = `${rule} ${site}`;
    if (!findings.has(id)) findings.set(id, { rule, site, ...data, sites: [] });
    if (at) findings.get(id).sites.push(at);
  }

  for (const { relativePath } of tree.documents) {
    if (rankOf(relativePath) === null) {
      errors.push(`unlayered schema file: ${relativePath} — add its directory to a layer in scripts/schema-layers.json`);
    }
  }
  for (const key of model.entries.keys()) {
    const file = fileOf(key);
    const document = tree.byPath.get(file);
    if (!document) {
      errors.push(`schemas.${key}: no such schema file`);
      continue;
    }
    if (key !== file) {
      const tokens = key.slice(file.length + 2).split('/').map(unescapePointerToken);
      const node = tokens.reduce((value, token) => (isSchema(value) ? value[token] : undefined), document.schema);
      if (!isSchema(node)) errors.push(`schemas.${key}: no such definition`);
    }
  }

  for (const { relativePath: file, schema } of tree.documents) {
    schemaKeys.add(file);
    for (const { node, pointer } of walkSchema(schema)) {
      if (typeof node.$ref !== 'string') continue;
      siteCount += 1;
      const ref = node.$ref;
      const at = `${file}#${pointer}`;
      let target = file;
      let fragment = ref.startsWith('#') ? ref.slice(1) : '';
      if (!ref.startsWith('#')) {
        const resolved = resolveRefTarget(ref, file, tree);
        if (!resolved) continue;
        if (resolved.unresolved) {
          errors.push(`unresolved $ref: ${at} → ${ref} points into the AdCP schema tree but matches no file`);
          continue;
        }
        ({ target, fragment } = resolved);
      }
      const fineFrom = definitionAt(file, pointer);
      const fineTo = definitionAt(target, fragmentPointer(fragment));
      if (fineFrom !== fineTo) {
        addEdge(cycleGraph, fineFrom, fineTo);
        schemaKeys.add(fineFrom);
        schemaKeys.add(fineTo);
      }
      const from = schemaAt(file, pointer);
      const to = schemaAt(target, fragmentPointer(fragment));
      if (from === to) continue;
      if (target !== file) crossFileSites += 1;
      if (!consumers.has(to)) consumers.set(to, new Set());
      consumers.get(to).add(from);

      const fromUnit = unitOfFile(file);
      const toUnit = unitOfFile(target);
      if (fromUnit !== toUnit) {
        addEdge(unitGraph, fromUnit, toUnit);
        const unitKey = `${fromUnit} → ${toUnit}`;
        if (!unitEdgePairs.has(unitKey)) unitEdgePairs.set(unitKey, new Set());
        unitEdgePairs.get(unitKey).add(`${file} → ${target}`);
      }

      const fromRank = rankOf(from);
      const toRank = rankOf(to);
      if (fromRank === null || toRank === null) continue;
      const pair = `${from} → ${to}`;
      const data = { from, to, fromLayer: layers[fromRank].name, toLayer: layers[toRank].name };
      if (toRank > fromRank) {
        record('up-edge', pair, data, at);
      } else if (fromRank - toRank > 1 && !layers[toRank].floor) {
        record('skip-layer', pair, data, at);
      }
      const fromModule = moduleOf(from);
      const toModule = moduleOf(to);
      if (!toModule || fromModule === toModule) continue;
      const moduleData = { ...data, fromModule, toModule };
      if (fromModule && !model.modules.get(fromModule).has(toModule)) {
        record('undeclared-module-dependency', pair, moduleData, at);
      } else if (!fromModule && fromRank === toRank) {
        record('shared-to-module', pair, moduleData, at);
      }
    }
  }

  const units = [...new Set(tree.documents.map(({ relativePath }) => unitOfFile(relativePath)))].sort(byString);
  for (const members of stronglyConnected(units, unitGraph)) {
    const inside = new Set(members);
    for (const [edge, pairs] of unitEdgePairs) {
      if (edge.split(' → ').every((unit) => inside.has(unit))) {
        record('directory-cycle', edge, { members, filePairs: pairs.size });
      }
    }
  }
  const listed = (fine) => schemaAt(fileOf(fine), fine.slice(fileOf(fine).length + 1));
  for (const fineMembers of stronglyConnected([...schemaKeys].sort(byString), cycleGraph)) {
    const inside = new Set(fineMembers);
    const members = [...new Set(fineMembers.map(listed))].sort(byString);
    for (const fineFrom of fineMembers) {
      for (const fineTo of cycleGraph.get(fineFrom) || []) {
        const from = listed(fineFrom);
        const to = listed(fineTo);
        if (inside.has(fineTo) && from !== to) record('schema-cycle', `${from} → ${to}`, { members });
      }
    }
  }

  const list = [...findings.values()]
    .map((finding) => ({ ...finding, message: describe(finding) }))
    .sort((a, b) => RULES.indexOf(a.rule) - RULES.indexOf(b.rule) || byString(a.site, b.site));
  return { errors, findings: list, consumers, siteCount, crossFileSites };
}

function describe(finding) {
  switch (finding.rule) {
    case 'up-edge':
    case 'skip-layer':
      return `${finding.fromLayer} → ${finding.toLayer} at ${pointers(finding)}`;
    case 'undeclared-module-dependency':
    case 'shared-to-module':
      return `${finding.fromModule || 'shared'} → ${finding.toModule} (${finding.fromLayer} → ${finding.toLayer}) at ${pointers(finding)}`;
    case 'directory-cycle':
      return `${finding.filePairs} file pair${finding.filePairs === 1 ? '' : 's'}, in the cycle ${finding.members.join(' + ')}`;
    default:
      return `in the cycle ${finding.members.join(' + ')}`;
  }
}

function pointers(finding) {
  return finding.sites.map((at) => at.slice(at.indexOf('#'))).join(', ');
}

// ---------------------------------------------------------------------------
// Lint

/** The baseline at a git ref of the repository that holds it, or null when the file doesn't exist there. */
function readBaselineAtRef(ref, baselinePath) {
  const cwd = path.dirname(baselinePath);
  const run = (args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const root = run(['rev-parse', '--show-toplevel']).trim();
  const repoPath = toPosix(path.relative(fs.realpathSync(root), fs.realpathSync(baselinePath)));
  const listed = run(['ls-tree', '-z', '--name-only', ref, '--', repoPath]);
  if (!listed.split('\0').includes(repoPath)) return null;
  return JSON.parse(run(['show', `${ref}:${repoPath}`]));
}

/**
 * Entries of the current baseline that the previous one lacks. Both are
 * baseline file values ({ entries: [{ rule, site }] }). `aliasTargetOf` maps
 * an alias file in the current tree to the file it references: a previous
 * entry that names a file since moved counts under the file's new path, so a
 * move that renames an entry doesn't read as growth.
 */
function baselineGrowth(current, previous, aliasTargetOf = () => null) {
  const moved = (schema) => {
    const seen = new Set();
    let file = fileOf(schema);
    const rest = schema.slice(file.length);
    while (aliasTargetOf(file) && !seen.has(file)) {
      seen.add(file);
      file = aliasTargetOf(file);
    }
    return file + rest;
  };
  const key = (entry, map = (schema) => schema) =>
    `${entry.rule} ${String(entry.site).split(' → ').map(map).join(' → ')}`;
  const before = new Set((previous && Array.isArray(previous.entries) ? previous.entries : []).map((entry) => key(entry, moved)));
  return (current && Array.isArray(current.entries) ? current.entries : []).filter((entry) => !before.has(key(entry, moved)));
}

function lintSchemaLayers({ schemasDir = DEFAULT_SCHEMAS_DIR, layersPath = DEFAULT_LAYERS_PATH, layersValue } = {}) {
  const tree = loadSchemaTree(schemasDir);
  const errors = tree.parseErrors.map((error) => `schema parse error: ${error}`);
  if (tree.documents.length === 0) errors.push(`no schema files under ${schemasDir}`);
  const model = loadLayerModel(tree, layersPath, layersValue);
  if (model.errors.length > 0) return { errors: [...errors, ...model.errors], findings: [], model, tree };
  const analysis = analyze(tree, model);
  return { ...analysis, errors: [...errors, ...analysis.errors], model, tree, files: tree.documents.length };
}

/**
 * For each shared file (no module) that exactly one module uses, suggests that
 * module. Advisory input for module entries, never enforced.
 */
function suggestModules(result) {
  const { model, consumers } = result;
  const suggestions = [];
  for (const [schema, users] of consumers) {
    if (model.moduleOf(schema)) continue;
    const modules = new Set([...users].map((user) => model.moduleOf(user)));
    if (modules.size === 1 && !modules.has(null)) suggestions.push({ schema, module: [...modules][0] });
  }
  return suggestions.sort((a, b) => byString(a.module, b.module) || byString(a.schema, b.schema));
}

function main() {
  const args = process.argv.slice(2);
  const layersPath = path.resolve(readArg(args, '--layers', DEFAULT_LAYERS_PATH));

  if (args.includes('--suggest')) {
    const schemasDir = path.resolve(readArg(args, '--schemas-dir', DEFAULT_SCHEMAS_DIR));
    const result = lintSchemaLayers({ schemasDir, layersPath });
    if (!result.consumers) {
      result.errors.forEach((error) => console.error(`  - ${error}`));
      process.exitCode = 1;
      return;
    }
    const suggestions = suggestModules(result);
    console.log(`${suggestions.length} shared schemas have exactly one consuming module:`);
    for (const { schema, module } of suggestions) console.log(`  ${module.padEnd(24)} ${schema}`);
    return;
  }

  process.exitCode = runCli({
    name: 'schema layer lint',
    defaultBaselinePath: DEFAULT_BASELINE_PATH,
    baselineComment: BASELINE_COMMENT,
    fixHint: FIX_HINT,
    argv: args,
    lint: ({ schemasDir, args: argv }) => {
      const result = lintSchemaLayers({ schemasDir, layersPath });
      const errors = [...result.errors];
      const report = [];
      if (result.model.layers) {
        report.push(
          `${result.files} files, ${result.siteCount} $ref sites (${result.crossFileSites} cross-file), ` +
          `layers ${result.model.layers.map(({ name, floor }) => (floor ? `${name} (floor)` : name)).join(' < ')}`,
        );
        report.push(`findings by rule: ${JSON.stringify(countBy(result.findings, 'rule'))}`);
      }
      // The environment variable is for the repo's own baseline, so CI's setting doesn't reach a run
      // that names another baseline file.
      const envRef = argv.includes('--baseline') ? '' : process.env[BASELINE_REF_ENV] || '';
      const baselineRef = readArg(argv, '--baseline-ref', envRef);
      if (baselineRef && !argv.includes('--update-baseline')) {
        const baselinePath = path.resolve(readArg(argv, '--baseline', DEFAULT_BASELINE_PATH));
        try {
          const previous = readBaselineAtRef(baselineRef, baselinePath);
          const current = readJson(baselinePath, 'baseline').value;
          if (previous) {
            for (const entry of baselineGrowth(current, previous, result.model.aliasTargetOf || (() => null))) {
              errors.push(`baseline grew: [${entry.rule}] ${entry.site} is not in the baseline at ${baselineRef}`);
            }
          }
        } catch (error) {
          errors.push(`cannot read the baseline at ${baselineRef}: ${error.message}`);
        }
      }
      return { findings: result.findings, errors, report };
    },
  });
}

module.exports = {
  RULES,
  aliasTargets,
  analyze,
  baselineGrowth,
  buildLayerModel,
  findCycle,
  lintSchemaLayers,
  loadLayerModel,
  resolveRefTarget,
  stronglyConnected,
  suggestModules,
  unitOf,
};

if (require.main === module) main();
