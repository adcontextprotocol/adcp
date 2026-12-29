#!/usr/bin/env node
/**
 * scripts/lint-schema-vocabularies.cjs through its CLI, on fixture trees.
 *
 * One valid tree exercises every source and annotation. Each negative case
 * is that tree with exactly one change, and must fail with exactly one
 * finding of the expected rule; repairing the change is the valid tree, so
 * each case fails for one reason only. The last test runs the lint on the
 * source tree.
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const LINT = path.join(ROOT, 'scripts', 'lint-schema-vocabularies.cjs');

const enumFile = (name, body) => ({ $id: `/schemas/enums/${name}.json`, type: 'string', ...body });

function validTree() {
  return {
    'enums/color.json': enumFile('color', {
      enum: ['red', 'green', 'blue'],
      enumMetadata: { red: { warm: true }, green: { warm: false }, blue: { warm: false } },
    }),
    'enums/primary.json': enumFile('primary', { enum: ['red', 'blue', 'yellow'] }),
    'enums/warm-color.json': enumFile('warm-color', {
      'x-derived-from': { enum: '/schemas/enums/color.json', where: { warm: true } },
      enum: ['red'],
    }),
    'enums/cool-color.json': enumFile('cool-color', {
      'x-derived-from': { enum: '/schemas/enums/color.json', exclude: { warm: true } },
      enum: ['green', 'blue'],
    }),
    'enums/primary-color.json': enumFile('primary-color', {
      'x-derived-from': { enum: '/schemas/enums/color.json', intersect: '/schemas/enums/primary.json' },
      enum: ['red', 'blue'],
    }),
    'enums/palette.json': enumFile('palette', {
      anyOf: [{ $ref: '/schemas/enums/primary.json' }, { enum: ['teal'] }],
    }),
    'enums/palette-copy.json': enumFile('palette-copy', {
      'x-derived-from': { enum: '/schemas/enums/palette.json' },
      enum: ['red', 'blue', 'yellow', 'teal'],
    }),
    'core/thing.json': { $id: '/schemas/core/thing.json', type: 'object', properties: { size: {}, weight: {} } },
    'enums/thing-field.json': enumFile('thing-field', {
      'x-derived-from': { properties: '/schemas/core/thing.json' },
      enum: ['size', 'weight'],
    }),
    'core/assets/disk-asset.json': {
      $id: '/schemas/core/assets/disk-asset.json',
      type: 'object',
      properties: { asset_type: { const: 'disk' } },
    },
    'core/assets/tape-asset.json': {
      $id: '/schemas/core/assets/tape-asset.json',
      type: 'object',
      properties: { asset_type: { const: 'tape' } },
    },
    'core/assets/asset-union.json': {
      $id: '/schemas/core/assets/asset-union.json',
      'x-derived-from': { files: 'core/assets/*-asset.json' },
      oneOf: [{ $ref: '/schemas/core/assets/disk-asset.json' }, { $ref: '/schemas/core/assets/tape-asset.json' }],
    },
    'core/moves.json': {
      $id: '/schemas/core/moves.json',
      oneOf: [
        { properties: { kind: { const: 'walk' }, move: { enum: ['step', 'stride'] } } },
        { properties: { kind: { const: 'swim' }, move: { enum: ['stroke', 'step'] } } },
      ],
    },
    'enums/move.json': enumFile('move', {
      'x-derived-from': { consts: '/schemas/core/moves.json', property: 'move' },
      enum: ['step', 'stride', 'stroke'],
    }),
    'enums/walk-move.json': enumFile('walk-move', {
      'x-subset-of': { consts: '/schemas/core/moves.json', property: 'move' },
      enum: ['stride'],
    }),
    'core/media.json': {
      $id: '/schemas/core/media.json',
      oneOf: [{ $ref: '/schemas/core/assets/disk-asset.json' }, { $ref: '/schemas/core/assets/tape-asset.json' }],
    },
    'enums/medium.json': enumFile('medium', {
      'x-derived-from': { consts: '/schemas/core/media.json', property: 'asset_type' },
      enum: ['disk', 'tape'],
    }),
    'core/pick.json': {
      $id: '/schemas/core/pick.json',
      type: 'object',
      properties: {
        one: { type: 'string', enum: ['red'], 'x-subset-of': '/schemas/enums/color.json' },
        two: {
          type: 'string',
          enum: ['red', 'purple'],
          'x-subset-of': { enum: '/schemas/enums/color.json', except: ['purple'] },
        },
      },
    },
    'core/counts.json': {
      $id: '/schemas/core/counts.json',
      type: 'object',
      'x-keys-from': '/schemas/enums/color.json',
      properties: { red: {}, green: {}, blue: {}, total: {} },
    },
    'registries/color-registry.json': {
      $id: '/schemas/registries/color-registry.json',
      'x-keys-from': { enum: '/schemas/enums/color.json', map: 'colors' },
      colors: { red: { hex: '#f00' }, green: { hex: '#0f0' }, blue: { hex: '#00f' } },
    },
    'media-buy/get-widgets-request.json': { $id: '/schemas/media-buy/get-widgets-request.json', type: 'object' },
    'media-buy/get-widgets-response.json': { $id: '/schemas/media-buy/get-widgets-response.json', type: 'object' },
    'enums/task-type.json': enumFile('task-type', { 'x-derived-from': { tools: true }, enum: ['get_widgets'] }),
  };
}

function writeTree(t, tree) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-vocabularies-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, doc] of Object.entries(tree)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), `${JSON.stringify(doc, null, 2)}\n`);
  }
  return dir;
}

function run(dir, ...extra) {
  const result = spawnSync(process.execPath, [LINT, '--schemas-dir', dir, ...extra], { encoding: 'utf8' });
  const findings = [...result.stderr.matchAll(/^ {2}\[([a-z-]+)\] (\S+): /gm)].map((m) => ({ rule: m[1], site: m[2] }));
  return { status: result.status, findings, output: result.stdout + result.stderr };
}

test('the valid tree passes', (t) => {
  const result = run(writeTree(t, validTree()));
  assert.equal(result.status, 0, result.output);
});

const CASES = [
  ['a where list missing a matching value', 'derived-drift', 'enums/warm-color.json#',
    (tr) => { tr['enums/warm-color.json'].enum = []; }],
  ['a where list holding a value the metadata excludes', 'derived-drift', 'enums/warm-color.json#',
    (tr) => { tr['enums/warm-color.json'].enum = ['red', 'green']; }],
  ['an exclude list holding an excluded value', 'derived-drift', 'enums/cool-color.json#',
    (tr) => { tr['enums/cool-color.json'].enum = ['red', 'green', 'blue']; }],
  ['an intersection missing a shared value', 'derived-drift', 'enums/primary-color.json#',
    (tr) => { tr['enums/primary-color.json'].enum = ['red']; }],
  ['a copy of a composed enum missing a branch value', 'derived-drift', 'enums/palette-copy.json#',
    (tr) => { tr['enums/palette-copy.json'].enum = ['red', 'blue', 'yellow']; }],
  ['a derived list out of source order', 'derived-drift', 'enums/primary-color.json#',
    (tr) => { tr['enums/primary-color.json'].enum = ['blue', 'red']; }],
  ['a property-name list missing a property', 'derived-drift', 'enums/thing-field.json#',
    (tr) => { tr['enums/thing-field.json'].enum = ['size']; }],
  ['a union missing a file', 'derived-drift', 'core/assets/asset-union.json#',
    (tr) => { tr['core/assets/asset-union.json'].oneOf.pop(); }],
  ['a const list missing a branch const', 'derived-drift', 'enums/medium.json#',
    (tr) => { tr['enums/medium.json'].enum = ['disk']; }],
  ['a list of branch enum values missing one', 'derived-drift', 'enums/move.json#',
    (tr) => { tr['enums/move.json'].enum = ['step', 'stride']; }],
  ['a tool list missing a tool', 'derived-drift', 'enums/task-type.json#',
    (tr) => { tr['enums/task-type.json'].enum = []; }],
  ['a derivation naming an unknown enum', 'derived-source', 'enums/warm-color.json#',
    (tr) => { tr['enums/warm-color.json']['x-derived-from'].enum = '/schemas/enums/missing.json'; }],
  ['a subset holding a value its enum lacks', 'subset-drift', 'core/pick.json#/properties/one',
    (tr) => { tr['core/pick.json'].properties.one.enum = ['red', 'purple']; }],
  ['an except naming a value the enum holds', 'subset-except', 'core/pick.json#/properties/two',
    (tr) => { tr['core/pick.json'].properties.two['x-subset-of'].except = ['purple', 'red']; }],
  ['a subset of union branch values holding another value', 'subset-drift', 'enums/walk-move.json#',
    (tr) => { tr['enums/walk-move.json'].enum = ['stride', 'run']; }],
  ['a subset naming an unknown enum', 'subset-source', 'core/pick.json#/properties/one',
    (tr) => { tr['core/pick.json'].properties.one['x-subset-of'] = '/schemas/enums/missing.json'; }],
  ['a keyed object missing a key', 'keys-drift', 'core/counts.json#',
    (tr) => { delete tr['core/counts.json'].properties.green; }],
  ['a registry missing a key', 'keys-drift', 'registries/color-registry.json#',
    (tr) => { delete tr['registries/color-registry.json'].colors.blue; }],
  ['a registry with an extra key', 'keys-drift', 'registries/color-registry.json#',
    (tr) => { tr['registries/color-registry.json'].colors.purple = { hex: '#808' }; }],
];

for (const [name, rule, site, mutate] of CASES) {
  test(`fails on ${name}`, (t) => {
    const tree = validTree();
    mutate(tree);
    const result = run(writeTree(t, tree));
    assert.equal(result.status, 1, result.output);
    assert.deepEqual(result.findings, [{ rule, site }], result.output);
  });
}

test('--write regenerates every drifted derived list', (t) => {
  const tree = validTree();
  tree['enums/warm-color.json'].enum = ['green'];
  tree['core/assets/asset-union.json'].oneOf = [];
  tree['enums/task-type.json'].enum = ['old_task'];
  const dir = writeTree(t, tree);
  const result = run(dir, '--write');
  assert.equal(result.status, 0, result.output);
  const read = (rel) => JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8'));
  assert.deepEqual(read('enums/warm-color.json').enum, ['red']);
  assert.deepEqual(read('core/assets/asset-union.json').oneOf.map((b) => b.$ref), [
    '/schemas/core/assets/disk-asset.json',
    '/schemas/core/assets/tape-asset.json',
  ]);
  assert.deepEqual(read('enums/task-type.json').enum, ['get_widgets']);
});

test('the source tree passes', () => {
  const result = spawnSync(process.execPath, [LINT], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
