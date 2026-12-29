#!/usr/bin/env node
/**
 * Lint: the AdCP 4.0 compatibility registry
 * (static/compliance/source/universal/v4-compatibility.yaml) stays in step
 * with the storyboards and notices that observe each check and with the
 * migration guide that explains each fix.
 *
 * Why
 * ---
 * The registry is how a report turns one compliance run into "passed /
 * failing / not observable" per 4.0 change (#8332). That join only works if
 * every check id resolves to exactly the validation or notice the registry
 * names, and if every 4.0 observation in the suite is in the registry.
 *
 * Rules (each error names its rule):
 *
 *   registry_shape          an entry is missing a field or has a bad value.
 *   duplicate_check_id      two entries share an id.
 *   unknown_storyboard      observed_by.validation names a storyboard id that
 *                           does not exist.
 *   unknown_step            a listed step is not in that storyboard.
 *   validation_missing      a listed step has no validation whose `id` is
 *                           the check id.
 *   advisory_not_permanent  the observing validation is advisory but not
 *                           `permanent_advisory` (expires_after_version would
 *                           promote it on a 3.x run).
 *   unregistered_validation a storyboard validation id ends in `_in_4_0`
 *                           but no registry entry lists that step.
 *   unknown_notice          observed_by.notice names a code that is not a
 *                           canonical notice code with effective_version 4.0.
 *   unregistered_notice     a canonical notice code with effective_version
 *                           4.0 is not a registry id (a registry entry may
 *                           observe it through a validation instead).
 *   validation_id_suffix    a validation-observed id does not end in
 *                           `_in_4_0`, so the reverse-parity scan could not
 *                           catch an unregistered reuse of it.
 *   migration_anchor_missing the migration guide has no anchor for an id.
 *   schema_site_unlisted    a schema node marked `x-removed-in: "4.0.0"` is
 *                           not listed in any check's `schema_sites` or in
 *                           `schema_removals_not_checked`.
 *   schema_site_invalid     a listed site does not resolve to a schema node
 *                           marked `x-removed-in: "4.0.0"`.
 *   schema_site_duplicate   a site is listed more than once.
 *   removed_site_invalid    a site listed as removed does not resolve to a
 *                           node marked `x-removed-in: "4.0.0"` in the
 *                           released removal baseline
 *                           (`dist/schemas/<removal_baseline>/`).
 *   removed_site_present    a site listed as removed is still marked
 *                           `x-removed-in: "4.0.0"` in the source schemas.
 *   stray_migration_anchor  the migration guide has a check-shaped anchor
 *                           (`*_in_4_0`) that is not a registry id.
 *   rename_shape            a `renames` entry is missing a field or has a bad
 *                           value, or `rename_baseline` names no bundle.
 *   rename_site_3_3_invalid site_3_3 does not resolve in the 3.3 bundle
 *                           (`dist/schemas/<rename_baseline>/`), or an old
 *                           name is not declared there.
 *   rename_site_4_0_invalid site_4_0 does not resolve in the source schemas,
 *                           a new name is not declared there, or an old name
 *                           is still declared there without `deprecated`
 *                           and `x-removed-in: "5.0.0"` (kept only in
 *                           documents read without version negotiation).
 *   rename_duplicate        an old name at one 3.3 site appears in more than
 *                           one entry, or two old names at one 3.3 site get
 *                           the same new name at one 4.0 site. Several 3.3
 *                           sites may map to one 4.0 site.
 *   rename_vector_missing   a vector file is missing or is not a non-empty
 *                           JSON array, or no instance in the 3.3 file
 *                           carries an old name.
 *   rename_vector_mismatch  the 4.0 vector is not the 3.3 vector with the
 *                           entry's map applied (below the top level, the
 *                           issue's other unambiguous property renames).
 *
 * Renames
 * -------
 * A `renames` entry records one 4.0 rename group with no 3.x alias:
 * `{ issue, change: rename, site_3_3, site_4_0, properties | values: {old:
 * new}, vector }`. `properties` renames property names declared at the site;
 * `values` respells values of the enum at the site. `vector` is
 * `v4-renames/<issue>/<id>` under test-vectors/, naming `<id>.3.3.json` and
 * `<id>.4.0.json`: each a JSON array of instances of the site's schema in
 * that release. tests/v4-rename-vectors.test.cjs validates each file against
 * its own release.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const REPO_ROOT = path.join(__dirname, '..');
const DEFAULT_SOURCE_DIR = path.join(REPO_ROOT, 'static/compliance/source');
const REGISTRY_REL = 'universal/v4-compatibility.yaml';
const CONTRACT_REL = 'universal/runner-output-contract.yaml';
const STORYBOARD_DIRS = ['universal', 'protocols', 'specialisms'];
const SCHEMA_REL = 'static/schemas/source';
const BASELINE_REL = 'dist/schemas';
const REMOVAL_VERSION = '4.0.0';

const ID_PATTERN = /^[a-z][a-z0-9_]*$/;
const CHECK_SHAPED_ID = /_in_4_0$/;
const CHANGES = new Set(['removal', 'new_requirement']);
const VECTORS_REL = 'test-vectors';
const VECTOR_ID = /^v4-renames\/[0-9]+\/[a-z0-9][a-z0-9-]*$/;
const RENAME_KEEP_UNTIL = '5.0.0';

function walkYaml(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walkYaml(full);
    return entry.name.endsWith('.yaml') ? [full] : [];
  });
}

function loadStoryboards(sourceDir) {
  const byId = new Map();
  for (const sub of STORYBOARD_DIRS) {
    for (const file of walkYaml(path.join(sourceDir, sub))) {
      let doc;
      try {
        doc = yaml.load(fs.readFileSync(file, 'utf8'));
      } catch {
        continue; // malformed YAML is reported by other lints
      }
      if (!doc || typeof doc !== 'object' || typeof doc.id !== 'string' || !Array.isArray(doc.phases)) continue;
      const steps = new Map();
      for (const phase of doc.phases) {
        for (const step of (phase && Array.isArray(phase.steps)) ? phase.steps : []) {
          if (step && typeof step.id === 'string') steps.set(step.id, step);
        }
      }
      byId.set(doc.id, { file: path.relative(sourceDir, file), steps });
    }
  }
  return byId;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function checkShape(entry, index, errors) {
  const where = `checks[${index}]${entry && entry.id ? ` (${entry.id})` : ''}`;
  const fail = msg => errors.push(`registry_shape: ${where}: ${msg}`);
  if (!entry || typeof entry !== 'object') return fail('entry must be a mapping');
  if (!nonEmptyString(entry.id) || !ID_PATTERN.test(entry.id)) fail('id must be snake_case');
  if (!Number.isInteger(entry.issue) || entry.issue <= 0) fail('issue must be a positive issue number');
  if (!CHANGES.has(entry.change)) fail(`change must be one of ${[...CHANGES].join(', ')}`);
  if (!Array.isArray(entry.applies_to) || entry.applies_to.length === 0 || !entry.applies_to.every(nonEmptyString)) {
    fail('applies_to must be a non-empty list of roles');
  }
  if (!nonEmptyString(entry.detection)) fail('detection is required');
  if (!nonEmptyString(entry.fix)) fail('fix is required');
  if (entry.schema_sites !== undefined && (!Array.isArray(entry.schema_sites) || !entry.schema_sites.every(nonEmptyString))) {
    fail('schema_sites must be a list of schema sites');
  }
  if (
    entry.removed_schema_sites !== undefined &&
    (!Array.isArray(entry.removed_schema_sites) || !entry.removed_schema_sites.every(nonEmptyString))
  ) {
    fail('removed_schema_sites must be a list of schema sites');
  }
  const observed = entry.observed_by;
  const kinds = observed && typeof observed === 'object' ? Object.keys(observed) : [];
  if (kinds.length !== 1 || !['validation', 'notice', 'none'].includes(kinds[0])) {
    fail('observed_by must have exactly one of validation, notice, none');
    return;
  }
  if (kinds[0] === 'validation') {
    const v = observed.validation;
    if (!v || !nonEmptyString(v.storyboard)) fail('observed_by.validation.storyboard is required');
    if (!v || !Array.isArray(v.steps) || v.steps.length === 0 || !v.steps.every(nonEmptyString)) {
      fail('observed_by.validation.steps must be a non-empty list of step ids');
    }
    if (nonEmptyString(entry.id) && !CHECK_SHAPED_ID.test(entry.id)) {
      errors.push(`validation_id_suffix: ${entry.id}: a validation-observed check id must end in _in_4_0`);
    }
  } else if (kinds[0] === 'notice') {
    const n = observed.notice;
    if (!n || !Array.isArray(n.storyboards) || n.storyboards.length === 0 || !n.storyboards.every(nonEmptyString)) {
      fail('observed_by.notice.storyboards must be a non-empty list of storyboard ids');
    }
  } else if (!observed.none || !nonEmptyString(observed.none.reason)) {
    fail('observed_by.none.reason is required');
  }
}

function walkJson(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walkJson(full);
    return entry.name.endsWith('.json') ? [full] : [];
  });
}

function escapePointerSegment(segment) {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

function unescapePointerSegment(segment) {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

// The node a `<file>#<JSON Pointer>` site names under `schemaDir`, or undefined.
function resolveSite(schemaDir, site) {
  const hash = site.indexOf('#');
  if (hash <= 0) return undefined;
  const file = path.join(schemaDir, site.slice(0, hash));
  if (!fs.existsSync(file)) return undefined;
  let node;
  try {
    node = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
  const pointer = site.slice(hash + 1);
  if (pointer === '') return node;
  if (!pointer.startsWith('/')) return undefined;
  for (const segment of pointer.slice(1).split('/').map(unescapePointerSegment)) {
    if (!node || typeof node !== 'object' || !Object.prototype.hasOwnProperty.call(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

// Every schema node marked for removal in 4.0, as `<file>#<JSON Pointer>`.
function findRemovalSites(schemaDir) {
  const sites = new Set();
  for (const file of walkJson(schemaDir)) {
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue; // malformed JSON is reported by the schema build
    }
    const rel = path.relative(schemaDir, file).split(path.sep).join('/');
    const visit = (node, pointer) => {
      if (!node || typeof node !== 'object') return;
      if (pointer.includes('/examples/')) return;
      if (node['x-removed-in'] === REMOVAL_VERSION) sites.add(`${rel}#${pointer}`);
      for (const [key, child] of Object.entries(node)) visit(child, `${pointer}/${escapePointerSegment(key)}`);
    };
    visit(doc, '');
  }
  return sites;
}

// A site is pending while its node is still in the source schemas, and
// removed once 4.0 has dropped it. A removed site stays in the registry so a
// report can still tell a 3.x agent what 4.0 removed; it must resolve to a
// marked node in the released removal baseline instead of in source.
function checkSchemaSites(registry, schemaDir, baselineDir, errors) {
  const listed = [];
  const removed = [];
  for (const entry of registry.checks) {
    for (const site of entry.schema_sites || []) listed.push({ site, owner: `check ${entry.id}` });
    for (const site of entry.removed_schema_sites || []) removed.push({ site, owner: `check ${entry.id}` });
  }
  const groups = registry.schema_removals_not_checked || [];
  if (!Array.isArray(groups)) {
    errors.push('registry_shape: schema_removals_not_checked must be a list');
    return;
  }
  groups.forEach((group, i) => {
    const where = `schema_removals_not_checked[${i}]`;
    if (!group || !nonEmptyString(group.change)) errors.push(`registry_shape: ${where}: change is required`);
    if (!group || !nonEmptyString(group.reason)) errors.push(`registry_shape: ${where}: reason is required`);
    if (!group || !Number.isInteger(group.issue) || group.issue <= 0) {
      errors.push(`registry_shape: ${where}: issue must be the removal's 4.0 tracking issue number`);
    }
    const sites = group && group.sites !== undefined ? group.sites : [];
    const removedSites = group && group.removed_sites !== undefined ? group.removed_sites : [];
    if (
      !group ||
      !Array.isArray(sites) ||
      !Array.isArray(removedSites) ||
      sites.length + removedSites.length === 0 ||
      !sites.every(nonEmptyString) ||
      !removedSites.every(nonEmptyString)
    ) {
      errors.push(`registry_shape: ${where}: sites and removed_sites must be lists, and at least one must be non-empty`);
      return;
    }
    for (const site of sites) listed.push({ site, owner: where });
    for (const site of removedSites) removed.push({ site, owner: where });
  });

  const marked = findRemovalSites(schemaDir);
  const seen = new Set();
  for (const { site, owner } of listed) {
    if (seen.has(site)) errors.push(`schema_site_duplicate: ${site} is listed more than once`);
    seen.add(site);
    if (!marked.has(site)) {
      errors.push(`schema_site_invalid: ${owner} lists ${site}, which is not a schema node marked x-removed-in "${REMOVAL_VERSION}"`);
    }
  }
  if (removed.length > 0 && !baselineDir) {
    errors.push('registry_shape: removal_baseline must name a released bundle under dist/schemas/ once any site is removed');
  } else if (removed.length > 0 && !fs.existsSync(baselineDir)) {
    errors.push(`registry_shape: removal_baseline bundle ${baselineDir} does not exist`);
  } else {
    for (const { site, owner } of removed) {
      if (seen.has(site)) errors.push(`schema_site_duplicate: ${site} is listed more than once`);
      seen.add(site);
      const node = resolveSite(baselineDir, site);
      if (!node || typeof node !== 'object' || node['x-removed-in'] !== REMOVAL_VERSION) {
        errors.push(
          `removed_site_invalid: ${owner} lists ${site} as removed, which is not a node marked x-removed-in "${REMOVAL_VERSION}" in the removal baseline`,
        );
      }
      if (marked.has(site)) {
        errors.push(`removed_site_present: ${owner} lists ${site} as removed, but the source schemas still mark it for removal`);
      }
    }
  }
  for (const site of marked) {
    if (!seen.has(site)) {
      errors.push(
        `schema_site_unlisted: ${site} is marked x-removed-in "${REMOVAL_VERSION}" but is not in any check's schema_sites or in schema_removals_not_checked`,
      );
    }
  }
}

// Names a rename map refers to at a site: declared property names, or enum
// values (an enum or a const).
function siteNames(node, kind) {
  if (!node || typeof node !== 'object') return new Set();
  if (kind === 'properties') {
    return new Set(node.properties && typeof node.properties === 'object' ? Object.keys(node.properties) : []);
  }
  const values = Array.isArray(node.enum) ? node.enum : node.const !== undefined ? [node.const] : [];
  return new Set(values.filter(v => typeof v === 'string'));
}

// An old name a 4.0 site still carries is allowed only as a deprecated name
// kept for readers that fetch the document without version negotiation.
function keptForUnnegotiatedReaders(node, kind, name) {
  const marker = kind === 'properties'
    ? node.properties && node.properties[name]
    : node.enumMetadata && node.enumMetadata[name];
  return Boolean(marker && marker.deprecated === true && marker['x-removed-in'] === RENAME_KEEP_UNTIL);
}

// One instance in its 4.0 form: property names renamed on the instance
// object, or a value respelled. `nested` renames property names below the
// top level: the issue's other property renames whose old name has a single
// new name, so a vector can carry an object another entry renames.
function applyRename(instance, kind, map, nested = {}) {
  if (kind === 'values') return typeof instance === 'string' && Object.hasOwn(map, instance) ? map[instance] : instance;
  const deep = value => {
    if (Array.isArray(value)) return value.map(deep);
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const [key, child] of Object.entries(value)) out[Object.hasOwn(nested, key) ? nested[key] : key] = deep(child);
    return out;
  };
  if (!instance || typeof instance !== 'object' || Array.isArray(instance)) return instance;
  const out = {};
  for (const [key, value] of Object.entries(instance)) out[Object.hasOwn(map, key) ? map[key] : key] = deep(value);
  return out;
}

// Per issue, the property renames whose old name maps to one new name.
function nestedRenames(renames) {
  const byIssue = new Map();
  for (const entry of renames) {
    if (!entry || !entry.properties || typeof entry.properties !== 'object') continue;
    if (!byIssue.has(entry.issue)) byIssue.set(entry.issue, new Map());
    const names = byIssue.get(entry.issue);
    for (const [oldName, newName] of Object.entries(entry.properties)) {
      if (!names.has(oldName)) names.set(oldName, new Set());
      names.get(oldName).add(newName);
    }
  }
  const out = new Map();
  for (const [issue, names] of byIssue) {
    out.set(issue, Object.fromEntries([...names].filter(([, news]) => news.size === 1).map(([o, news]) => [o, [...news][0]])));
  }
  return out;
}

function readVector(file) {
  if (!fs.existsSync(file)) return undefined;
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(value) && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function checkRenames(registry, { schemaDir, repoRoot, sourceDir, renameBaselineDir }, errors) {
  const renames = registry.renames;
  if (renames === undefined) return;
  if (!Array.isArray(renames)) {
    errors.push('rename_shape: renames must be a list');
    return;
  }
  const bundle = renameBaselineDir ||
    (nonEmptyString(registry.rename_baseline) ? path.join(repoRoot, BASELINE_REL, registry.rename_baseline) : undefined);
  if (renames.length > 0 && (!bundle || !fs.existsSync(bundle))) {
    errors.push('rename_shape: rename_baseline must name a released 3.3 bundle under dist/schemas/');
    return;
  }
  const seenOld = new Map();
  const seenNew = new Map();
  const nestedByIssue = nestedRenames(renames);
  renames.forEach((entry, i) => {
    const where = `renames[${i}]`;
    const fail = msg => errors.push(`rename_shape: ${where}: ${msg}`);
    if (!entry || typeof entry !== 'object') return fail('entry must be a mapping');
    if (!Number.isInteger(entry.issue) || entry.issue <= 0) fail('issue must be a positive issue number');
    if (entry.change !== 'rename') fail('change must be rename');
    if (!nonEmptyString(entry.site_3_3) || !entry.site_3_3.includes('#')) fail('site_3_3 must be a schema site');
    if (!nonEmptyString(entry.site_4_0) || !entry.site_4_0.includes('#')) fail('site_4_0 must be a schema site');
    const kinds = ['properties', 'values'].filter(k => entry[k] !== undefined);
    if (kinds.length !== 1) return fail('exactly one of properties or values is required');
    const kind = kinds[0];
    const map = entry[kind];
    const pairs = map && typeof map === 'object' && !Array.isArray(map) ? Object.entries(map) : [];
    if (pairs.length === 0 || !pairs.every(([o, n]) => nonEmptyString(o) && nonEmptyString(n) && o !== n)) {
      return fail(`${kind} must map each old name to a different new name`);
    }
    if (new Set(pairs.map(([, n]) => n)).size !== pairs.length) fail(`${kind} maps two old names to one new name`);
    if (!nonEmptyString(entry.vector) || !VECTOR_ID.test(entry.vector)) {
      return fail('vector must be v4-renames/<issue>/<id>');
    }
    if (!entry.vector.startsWith(`v4-renames/${entry.issue}/`)) fail('vector must sit under the entry issue');
    if (!nonEmptyString(entry.site_3_3) || !nonEmptyString(entry.site_4_0)) return;

    // An old name has one new name. Several 3.3 sites may collapse into one
    // 4.0 site, but two old names at one 3.3 site never share a new name.
    for (const [oldName, newName] of pairs) {
      const oldKey = `${entry.site_3_3} ${kind}:${oldName}`;
      const newKey = `${entry.site_3_3} ${entry.site_4_0} ${kind}:${newName}`;
      const prior = seenOld.get(oldKey);
      if (prior && prior.newName === newName && prior.site_4_0 === entry.site_4_0) {
        errors.push(`rename_duplicate: ${where} and ${prior.where} both rename ${oldName} at ${entry.site_3_3}`);
      } else if (prior) {
        errors.push(`rename_duplicate: ${where} and ${prior.where} give ${oldName} at ${entry.site_3_3} different new names`);
      } else if (seenNew.has(newKey)) {
        errors.push(`rename_duplicate: ${where} and ${seenNew.get(newKey)} rename two names at ${entry.site_3_3} to ${newName} at ${entry.site_4_0}`);
      }
      if (!prior) seenOld.set(oldKey, { where, newName, site_4_0: entry.site_4_0 });
      if (!seenNew.has(newKey)) seenNew.set(newKey, where);
    }

    const before = resolveSite(bundle, entry.site_3_3);
    const after = resolveSite(schemaDir, entry.site_4_0);
    if (before === undefined) {
      errors.push(`rename_site_3_3_invalid: ${where}: ${entry.site_3_3} does not resolve in ${path.relative(repoRoot, bundle)}`);
    } else {
      const names = siteNames(before, kind);
      for (const [oldName] of pairs) {
        if (!names.has(oldName)) errors.push(`rename_site_3_3_invalid: ${where}: ${entry.site_3_3} declares no ${oldName}`);
      }
    }
    if (after === undefined) {
      errors.push(`rename_site_4_0_invalid: ${where}: ${entry.site_4_0} does not resolve in the source schemas`);
    } else {
      const names = siteNames(after, kind);
      for (const [oldName, newName] of pairs) {
        if (!names.has(newName)) errors.push(`rename_site_4_0_invalid: ${where}: ${entry.site_4_0} declares no ${newName}`);
        if (names.has(oldName) && !keptForUnnegotiatedReaders(after, kind, oldName)) {
          errors.push(
            `rename_site_4_0_invalid: ${where}: ${entry.site_4_0} still declares ${oldName} without deprecated and x-removed-in "${RENAME_KEEP_UNTIL}"`,
          );
        }
      }
    }

    const base = path.join(sourceDir, VECTORS_REL, entry.vector);
    const v33 = readVector(`${base}.3.3.json`);
    const v40 = readVector(`${base}.4.0.json`);
    if (!v33 || !v40) {
      errors.push(`rename_vector_missing: ${where}: ${entry.vector}.3.3.json and .4.0.json must each be a non-empty JSON array`);
      return;
    }
    const carried = new Set();
    for (const instance of v33) {
      if (kind === 'values' && typeof instance === 'string') carried.add(instance);
      if (kind === 'properties' && instance && typeof instance === 'object') Object.keys(instance).forEach(k => carried.add(k));
    }
    if (!pairs.some(([oldName]) => carried.has(oldName))) {
      errors.push(`rename_vector_missing: ${where}: no instance in ${entry.vector}.3.3.json carries an old name`);
    }
    const nested = kind === 'properties' ? nestedByIssue.get(entry.issue) || {} : {};
    const expected = JSON.stringify(v33.map(instance => applyRename(instance, kind, map, nested)));
    if (expected !== JSON.stringify(v40)) {
      errors.push(`rename_vector_mismatch: ${where}: ${entry.vector}.4.0.json is not ${entry.vector}.3.3.json with the rename applied`);
    }
  });
}

function migrationAnchors(content) {
  const anchors = new Set();
  for (const m of content.matchAll(/<a\s+id="([^"]+)"\s*(?:\/>|><\/a>)/g)) anchors.add(m[1]);
  return anchors;
}

/**
 * Run the lint. Returns an array of error strings (empty = clean).
 * Pass `{ sourceDir, repoRoot }` to override default paths (used by tests).
 */
function lint({
  sourceDir = DEFAULT_SOURCE_DIR,
  repoRoot = REPO_ROOT,
  schemaDir = path.join(repoRoot, SCHEMA_REL),
  baselineDir,
  renameBaselineDir,
} = {}) {
  const errors = [];
  const registryPath = path.join(sourceDir, REGISTRY_REL);
  if (!fs.existsSync(registryPath)) return [`registry_shape: ${REGISTRY_REL} is missing`];
  const registry = yaml.load(fs.readFileSync(registryPath, 'utf8'));
  if (!registry || !Array.isArray(registry.checks)) return [`registry_shape: ${REGISTRY_REL} must declare checks[]`];

  registry.checks.forEach((entry, i) => checkShape(entry, i, errors));
  if (errors.length) return errors;

  const ids = new Set();
  for (const entry of registry.checks) {
    if (ids.has(entry.id)) errors.push(`duplicate_check_id: ${entry.id}`);
    ids.add(entry.id);
  }

  const storyboards = loadStoryboards(sourceDir);
  const registeredSteps = new Set();

  for (const entry of registry.checks) {
    const { validation, notice } = entry.observed_by;
    if (validation) {
      const sb = storyboards.get(validation.storyboard);
      if (!sb) {
        errors.push(`unknown_storyboard: ${entry.id}: storyboard ${validation.storyboard} does not exist`);
        continue;
      }
      for (const stepId of validation.steps) {
        registeredSteps.add(`${validation.storyboard}/${stepId}/${entry.id}`);
        const step = sb.steps.get(stepId);
        if (!step) {
          errors.push(`unknown_step: ${entry.id}: ${sb.file} has no step ${stepId}`);
          continue;
        }
        const match = (step.validations || []).find(v => v && v.id === entry.id);
        if (!match) {
          errors.push(`validation_missing: ${entry.id}: ${sb.file} step ${stepId} has no validation with id ${entry.id}`);
          continue;
        }
        if (match.severity === 'advisory' && (!match.permanent_advisory || match.expires_after_version !== undefined)) {
          errors.push(
            `advisory_not_permanent: ${entry.id}: ${sb.file} step ${stepId} must use permanent_advisory, not expires_after_version`,
          );
        }
      }
    }
    if (notice) {
      for (const sbId of notice.storyboards) {
        if (!storyboards.has(sbId)) errors.push(`unknown_storyboard: ${entry.id}: storyboard ${sbId} does not exist`);
      }
    }
  }

  // Reverse parity: every check-shaped validation id in the suite is registered.
  for (const [sbId, sb] of storyboards) {
    for (const [stepId, step] of sb.steps) {
      for (const v of step.validations || []) {
        if (!v || typeof v.id !== 'string' || !CHECK_SHAPED_ID.test(v.id)) continue;
        if (!registeredSteps.has(`${sbId}/${stepId}/${v.id}`)) {
          errors.push(
            `unregistered_validation: ${sb.file} step ${stepId} validation ${v.id} is not listed in ${REGISTRY_REL}`,
          );
        }
      }
    }
  }

  // Notice parity against the runner-output contract's canonical codes.
  const contract = yaml.load(fs.readFileSync(path.join(sourceDir, CONTRACT_REL), 'utf8'));
  const codes = (contract && contract.notice && contract.notice.canonical_codes) || {};
  const v4Codes = new Set(
    Object.entries(codes)
      .filter(([, def]) => def && typeof def === 'object' && String(def.effective_version) === '4.0')
      .map(([code]) => code),
  );
  const noticeIds = new Set(registry.checks.filter(e => e.observed_by.notice).map(e => e.id));
  for (const id of noticeIds) {
    if (!v4Codes.has(id)) {
      errors.push(`unknown_notice: ${id} is not a canonical notice code with effective_version "4.0" in ${CONTRACT_REL}`);
    }
  }
  for (const code of v4Codes) {
    if (!ids.has(code)) {
      errors.push(`unregistered_notice: canonical notice code ${code} (effective_version "4.0") is not in ${REGISTRY_REL}`);
    }
  }

  if (registry.removal_baseline !== undefined && !nonEmptyString(registry.removal_baseline)) {
    errors.push('registry_shape: removal_baseline must be a released version string');
  }
  const baseline =
    baselineDir ||
    (nonEmptyString(registry.removal_baseline) ? path.join(repoRoot, BASELINE_REL, registry.removal_baseline) : undefined);
  checkSchemaSites(registry, schemaDir, baseline, errors);
  checkRenames(registry, { schemaDir, repoRoot, sourceDir, renameBaselineDir }, errors);

  // Migration guide anchors.
  const guideRel = registry.migration_guide;
  const guidePath = nonEmptyString(guideRel) ? path.join(repoRoot, guideRel) : null;
  if (!guidePath || !fs.existsSync(guidePath)) {
    errors.push(`migration_anchor_missing: migration_guide ${guideRel} does not exist`);
  } else {
    const anchors = migrationAnchors(fs.readFileSync(guidePath, 'utf8'));
    for (const id of ids) {
      if (!anchors.has(id)) errors.push(`migration_anchor_missing: ${guideRel} has no <a id="${id}"></a>`);
    }
    for (const anchor of anchors) {
      if (CHECK_SHAPED_ID.test(anchor) && !ids.has(anchor)) {
        errors.push(`stray_migration_anchor: ${guideRel} anchor ${anchor} is not a registry check id`);
      }
    }
  }

  return errors;
}

if (require.main === module) {
  const errors = lint();
  if (errors.length) {
    console.error(`✗ v4 compatibility registry lint:\n  - ${errors.join('\n  - ')}`);
    process.exit(1);
  }
  console.log('✓ v4 compatibility registry lint: registry, storyboards, notices, and migration guide agree');
}

module.exports = { lint, loadStoryboards, migrationAnchors, findRemovalSites, resolveSite, applyRename, nestedRenames };
