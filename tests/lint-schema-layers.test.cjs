'use strict';

// #8898: declared schema layers and modules, checked by lint-schema-layers.
// Every case runs the lint's command line. Each fixture case starts from a
// tree with no findings and makes one change, so each fails for one reason.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findingsOf, runLint } = require('./helpers/schema-convention-lint-cli.cjs');

const SCRIPT = 'lint-schema-layers.cjs';

const LAYERS = {
  layers: [
    { name: 'enums', floor: true, paths: ['enums/'] },
    { name: 'floor', floor: true, paths: [] },
    { name: 'core', paths: ['core/'] },
    { name: 'domains', paths: ['a/', 'b/', 'c/'] },
    { name: 'protocol', paths: ['p/'] },
  ],
  modules: {
    a: { paths: ['a/'], may_depend_on: ['b'] },
    b: { paths: ['b/'], may_depend_on: [] },
    c: { paths: ['c/'], may_depend_on: [] },
  },
  schemas: { 'core/id.json': { layer: 'floor' } },
};

const ref = (target) => ({ $ref: `/schemas/${target}` });
const object = (properties) => ({ type: 'object', properties });

const CLEAN = {
  'enums/kind.json': { type: 'string', enum: ['x'] },
  'core/id.json': { type: 'string' },
  'core/thing.json': object({ id: ref('core/id.json'), kind: ref('enums/kind.json') }),
  'a/a1.json': object({ thing: ref('core/thing.json'), b1: ref('b/b1.json') }),
  'b/b1.json': object({ id: ref('core/id.json') }),
  'c/c1.json': object({ kind: ref('enums/kind.json') }),
  'p/p1.json': object({ a1: ref('a/a1.json'), id: ref('core/id.json'), kind: ref('enums/kind.json') }),
};

const ALIAS = (target) => ({
  allOf: [ref(target)],
  deprecated: true,
  'x-deprecated-in': '4.1.0',
  'x-removed-in': '5.0.0',
});

/** Writes a fixture tree, its layer file and its baseline, and runs the lint on them. */
function runCase(files, { layers = LAYERS, entries = [], args = [], setup } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-layers-'));
  try {
    const schemasDir = path.join(dir, 'schemas');
    for (const [file, schema] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(schemasDir, file)), { recursive: true });
      fs.writeFileSync(path.join(schemasDir, file), JSON.stringify({ $id: `/schemas/${file}`, ...schema }));
    }
    const layersPath = path.join(dir, 'layers.json');
    fs.writeFileSync(layersPath, JSON.stringify(layers));
    const baseline = path.join(dir, 'baseline.json');
    fs.writeFileSync(baseline, JSON.stringify({ $comment: 'fixture', entries }));
    if (setup) setup({ dir, baseline });
    return runLint(SCRIPT, [
      '--schemas-dir', schemasDir, '--layers', layersPath, '--baseline', baseline, '--all', ...args,
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const findings = (files, options) => findingsOf(runCase({ ...CLEAN, ...files }, options).output);

test('the repo schemas have no finding outside the baseline and no stale entry', () => {
  const { status, output } = runLint(SCRIPT);
  assert.equal(status, 0, output);
  assert.match(output, /layers enums \(floor\) < shared_floor \(floor\) < core < domains < protocol/);
});

test('the clean fixture has no findings', () => {
  const { status, output } = runCase(CLEAN);
  assert.equal(status, 0, output);
  assert.deepEqual(findingsOf(output), []);
});

test('a ref to a higher layer is an up-edge', () => {
  assert.deepEqual(findings({ 'core/leak.json': object({ c1: ref('c/c1.json') }) }), [
    'up-edge core/leak.json → c/c1.json',
  ]);
});

test('a ref two layers down to a layer that is not a floor is a skip-layer ref', () => {
  assert.deepEqual(findings({ 'p/p2.json': object({ thing: ref('core/thing.json') }) }), [
    'skip-layer p/p2.json → core/thing.json',
  ]);
});

test('a file entry puts a file in a floor layer, which any layer may use', () => {
  assert.deepEqual(findings({ 'p/p2.json': object({ id: ref('core/id.json') }) }), []);
  const layers = { ...LAYERS, schemas: {} };
  assert.deepEqual(findings({}, { layers }), ['skip-layer p/p1.json → core/id.json']);
});

test('a file entry overrides its directory: a core file in the domains layer is no up-edge target', () => {
  const files = { 'core/union.json': { oneOf: [ref('c/c1.json')] } };
  const layers = { ...LAYERS, schemas: { ...LAYERS.schemas, 'core/union.json': { layer: 'domains', module: 'c' } } };
  assert.deepEqual(findings(files, { layers }), []);
  assert.deepEqual(findings({ ...files, 'core/user.json': object({ u: ref('core/union.json') }) }, { layers }), [
    'up-edge core/user.json → core/union.json',
  ]);
});

test('a module may reference another module only when may_depend_on lists it', () => {
  assert.deepEqual(findings({ 'c/c2.json': object({ a1: ref('a/a1.json') }) }), [
    'undeclared-module-dependency c/c2.json → a/a1.json',
  ]);
});

test('a shared schema may reference a module only from a higher layer', () => {
  const layers = { ...LAYERS, layers: LAYERS.layers.map((layer) =>
    (layer.name === 'domains' ? { ...layer, paths: [...layer.paths, 'x/'] } : layer)) };
  assert.deepEqual(findings({ 'x/shared.json': object({ c1: ref('c/c1.json') }) }, { layers }), [
    'shared-to-module x/shared.json → c/c1.json',
  ]);
});

test('directories that reference each other form a directory cycle', () => {
  assert.deepEqual(findings({ 'b/b2.json': object({ c1: ref('c/c1.json') }), 'c/c2.json': object({ b1: ref('b/b1.json') }) }, {
    layers: { ...LAYERS, modules: {} },
  }), ['directory-cycle b → c', 'directory-cycle c → b']);
});

test('schemas that reference each other form a schema cycle', () => {
  assert.deepEqual(findings({
    'c/x.json': object({ y: ref('c/y.json') }),
    'c/y.json': object({ x: ref('c/x.json') }),
  }), ['schema-cycle c/x.json → c/y.json', 'schema-cycle c/y.json → c/x.json']);
});

test('a listed definition is its own schema, for local and cross-file refs', () => {
  const files = {
    'core/mixed.json': { type: 'object', properties: { leaf: { $ref: '#/$defs/leaf' } }, $defs: { leaf: object({ c1: ref('c/c1.json') }) } },
  };
  const layers = { ...LAYERS, schemas: { ...LAYERS.schemas, 'core/mixed.json#/$defs/leaf': { layer: 'domains', module: 'c' } } };
  assert.deepEqual(findings(files, { layers }), ['up-edge core/mixed.json → core/mixed.json#/$defs/leaf']);
  assert.deepEqual(findings({
    'core/mixed.json': { $defs: files['core/mixed.json'].$defs },
    'b/user.json': object({ leaf: { $ref: '/schemas/core/mixed.json#/$defs/leaf' } }),
  }, { layers }), ['undeclared-module-dependency b/user.json → core/mixed.json#/$defs/leaf']);
  // A listed definition that uses an unlisted sibling, used from its file's root, is no cycle.
  const siblings = {
    'core/mixed.json': {
      type: 'object',
      properties: { leaf: { $ref: '#/$defs/leaf' } },
      $defs: { leaf: object({ part: { $ref: '#/$defs/part' } }), part: { type: 'string' } },
    },
  };
  const coreLeaf = { ...LAYERS, schemas: { ...LAYERS.schemas, 'core/mixed.json#/$defs/leaf': { layer: 'core' } } };
  assert.deepEqual(findings(siblings, { layers: coreLeaf }), []);
});

test('an alias at a moved file\'s old path takes its target\'s layer and module, so every verdict stays', () => {
  // core/thing.json moves to c/thing.json and keeps its layer and module through an entry at the new
  // path; the alias left at core/thing.json has no entry, and a/a1.json still references the old path.
  const moved = { ...CLEAN, 'c/thing.json': CLEAN['core/thing.json'], 'core/thing.json': ALIAS('c/thing.json') };
  const kept = { ...LAYERS, schemas: { ...LAYERS.schemas, 'c/thing.json': { layer: 'core', module: null } } };
  assert.deepEqual(findingsOf(runCase(moved, { layers: kept }).output), []);
  // Without the entry, the moved file and its alias are module c's, which module a may not use.
  assert.deepEqual(findingsOf(runCase(moved).output), ['undeclared-module-dependency a/a1.json → core/thing.json']);
});

test('instance data and annotations are never read as schemas, but a property named like them is', () => {
  assert.deepEqual(findings({
    'core/data.json': { type: 'object', examples: [ref('p/p1.json')], default: ref('p/p1.json'), 'x-meta': ref('p/p1.json') },
  }), []);
  assert.deepEqual(findings({ 'core/named.json': object({ examples: ref('c/c1.json') }) }), [
    'up-edge core/named.json → c/c1.json',
  ]);
});

test('a version-pinned ref resolves against the source tree; an unresolved ref and an unlayered file are errors', () => {
  assert.deepEqual(findings({ 'core/pinned.json': object({ c1: { $ref: '/schemas/3.2.1/c/c1.json' } }) }), [
    'up-edge core/pinned.json → c/c1.json',
  ]);
  const unresolved = runCase({ ...CLEAN, 'c/bad.json': object({ x: ref('core/missing.json') }) });
  assert.equal(unresolved.status, 1);
  assert.match(unresolved.output, /unresolved \$ref: c\/bad\.json#\/properties\/x/);
  const unlayered = runCase({ ...CLEAN, 'z/z.json': { type: 'string' } });
  assert.equal(unlayered.status, 1);
  assert.match(unlayered.output, /unlayered schema file: z\/z\.json/);
});

test('a malformed layer file fails', () => {
  const cases = [
    [{ ...LAYERS, modules: { ...LAYERS.modules, b: { paths: ['b/'], may_depend_on: ['a'] } } }, /declared module dependencies form a cycle: a → b → a/],
    [{ ...LAYERS, schemas: { 'core/thing.json': { layer: 'nowhere' } } }, /schemas\.core\/thing\.json\.layer names unknown layer nowhere/],
    [{ ...LAYERS, schemas: { 'core/thing.json#/properties/id': { layer: 'core' } } }, /a schema key is a file path or <path>#\/\$defs\/<name>/],
    [{ ...LAYERS, schemas: { 'core/thing.json#/$defs/none': { layer: 'core' } } }, /schemas\.core\/thing\.json#\/\$defs\/none: no such definition/],
    [{ ...LAYERS, schemas: { 'core/gone.json': { layer: 'core' } } }, /schemas\.core\/gone\.json: no such schema file/],
  ];
  for (const [layers, message] of cases) {
    const { status, output } = runCase(CLEAN, { layers });
    assert.equal(status, 1, output);
    assert.match(output, message);
  }
});

test('the baseline records findings by schema pair, fails on stale entries, and only shrinks', () => {
  const leak = { 'core/leak.json': object({ c1: ref('c/c1.json') }) };
  const entry = { rule: 'up-edge', site: 'core/leak.json → c/c1.json' };
  assert.equal(runCase({ ...CLEAN, ...leak }, { entries: [entry] }).status, 0);
  // The ref moves inside the file: same pair, same entry.
  const movedRef = { 'core/leak.json': { type: 'object', properties: { other: { anyOf: [ref('c/c1.json')] } } } };
  assert.equal(runCase({ ...CLEAN, ...movedRef }, { entries: [entry] }).status, 0);
  const stale = runCase(CLEAN, { entries: [entry] });
  assert.equal(stale.status, 1);
  assert.match(stale.output, /stale baseline entry, remove it: \[up-edge\] core\/leak\.json → c\/c1\.json/);

  // Hooks export GIT_DIR and friends; the fixture repository must not see them.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env });
  const grew = runCase({ ...CLEAN, ...leak }, {
    entries: [entry],
    args: ['--baseline-ref', 'base'],
    setup: ({ dir, baseline }) => {
      const body = fs.readFileSync(baseline, 'utf8');
      fs.writeFileSync(baseline, JSON.stringify({ $comment: 'fixture', entries: [] }));
      git(dir, 'init', '-q');
      git(dir, 'add', 'baseline.json');
      git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--no-gpg-sign', '-m', 'base');
      git(dir, 'tag', 'base');
      fs.writeFileSync(baseline, body);
    },
  });
  assert.equal(grew.status, 1, grew.output);
  assert.match(grew.output, /baseline grew: \[up-edge\] core\/leak\.json → c\/c1\.json is not in the baseline at base/);

  // A move renames an entry: core/leak.json moves to core/leak-moved.json and leaves an alias. The
  // renamed entry replaces the old one, so the baseline didn't grow.
  const movedEntry = { rule: 'up-edge', site: 'core/leak-moved.json → c/c1.json' };
  const renamed = runCase({ ...CLEAN, 'core/leak-moved.json': leak['core/leak.json'], 'core/leak.json': ALIAS('core/leak-moved.json') }, {
    entries: [movedEntry],
    args: ['--baseline-ref', 'base'],
    setup: ({ dir, baseline }) => {
      const body = fs.readFileSync(baseline, 'utf8');
      fs.writeFileSync(baseline, JSON.stringify({ $comment: 'fixture', entries: [entry] }));
      git(dir, 'init', '-q');
      git(dir, 'add', 'baseline.json');
      git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--no-gpg-sign', '-m', 'base');
      git(dir, 'tag', 'base');
      fs.writeFileSync(baseline, body);
    },
  });
  assert.equal(renamed.status, 0, renamed.output);

  // The moved file is a ref's target, and its referrer still names the old path: the unchanged entry
  // isn't growth either.
  const targetEntry = { rule: 'up-edge', site: 'core/leak.json → c/c1.json' };
  const movedTarget = runCase({ ...CLEAN, ...leak, 'c/c1-moved.json': CLEAN['c/c1.json'], 'c/c1.json': ALIAS('c/c1-moved.json') }, {
    entries: [targetEntry],
    args: ['--baseline-ref', 'base'],
    setup: ({ dir }) => {
      git(dir, 'init', '-q');
      git(dir, 'add', 'baseline.json');
      git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--no-gpg-sign', '-m', 'base');
      git(dir, 'tag', 'base');
    },
  });
  assert.equal(movedTarget.status, 0, movedTarget.output);
});
