#!/usr/bin/env node
/**
 * Tests scripts/lint-schema-excluded-properties.cjs through its CLI. Each
 * failing tree differs from a passing tree in exactly one place and must
 * produce exactly one finding.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'lint-schema-excluded-properties.cjs');

function runCli(args = []) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function treeWith(t, documents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'excluded-properties-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [file, schema] of Object.entries(documents)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), typeof schema === 'string' ? schema : JSON.stringify(schema, null, 2));
  }
  return dir;
}

// The full object declares a, b, c (c through a referenced document); the
// compact view declares a and rejects b and c.
const shared = { $id: '/schemas/core/shared.json', type: 'object', properties: { c: { type: 'string' } } };
const full = {
  $id: '/schemas/core/full.json',
  type: 'object',
  properties: { a: { type: 'string' }, b: { type: 'string' } },
  allOf: [{ $ref: '/schemas/core/shared.json' }],
};
const compact = (overrides = {}) => ({
  $id: '/schemas/core/compact.json',
  type: 'object',
  properties: { a: { type: 'string' } },
  'x-adcp-excludes-properties-of': '/schemas/core/full.json',
  not: { anyOf: [{ required: ['b'] }, { required: ['c'] }] },
  ...overrides,
});
const passing = (compactSchema) => ({
  'core/shared.json': shared,
  'core/full.json': full,
  'core/compact.json': compactSchema,
});

function assertOneFinding(result, pattern) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const lines = result.stderr.split('\n').filter((line) => line.startsWith('  '));
  assert.equal(lines.length, 1, result.stderr);
  assert.match(lines[0], pattern);
}

test('the source tree passes', () => {
  const result = runCli();
  assert.equal(result.status, 0, result.stderr);
});

test('a not equal to the source minus the object passes', (t) => {
  const result = runCli(['--dir', treeWith(t, passing(compact()))]);
  assert.equal(result.status, 0, result.stderr);
});

test('one excluded name is written as a single required', (t) => {
  const schema = compact({ properties: { a: { type: 'string' }, c: { type: 'string' } }, not: { required: ['b'] } });
  const result = runCli(['--dir', treeWith(t, passing(schema))]);
  assert.equal(result.status, 0, result.stderr);
});

test('a property the object declares through allOf is not excluded', (t) => {
  const schema = compact({ allOf: [{ $ref: '/schemas/core/shared.json' }], not: { required: ['b'] } });
  const result = runCli(['--dir', treeWith(t, passing(schema))]);
  assert.equal(result.status, 0, result.stderr);
});

test('an object that lacks no source property has no not', (t) => {
  const schema = compact({ properties: { a: {}, b: {}, c: {} } });
  delete schema.not;
  const result = runCli(['--dir', treeWith(t, passing(schema))]);
  assert.equal(result.status, 0, result.stderr);
});

test('a name the source no longer declares fails', (t) => {
  const schema = compact({ not: { anyOf: [{ required: ['b'] }, { required: ['c'] }, { required: ['gone'] }] } });
  assertOneFinding(runCli(['--dir', treeWith(t, passing(schema))]), /core\/compact\.json#\/: not must be .*"b".*"c"/);
});

test('a source property missing from the not fails', (t) => {
  const schema = compact({ not: { required: ['b'] } });
  assertOneFinding(runCli(['--dir', treeWith(t, passing(schema))]), /core\/compact\.json#\/: not must be/);
});

test('a missing not fails', (t) => {
  const schema = compact();
  delete schema.not;
  assertOneFinding(runCli(['--dir', treeWith(t, passing(schema))]), /core\/compact\.json#\/: not must be/);
});

test('a not on an object that lacks no source property fails', (t) => {
  const schema = compact({ properties: { a: {}, b: {}, c: {} } });
  assertOneFinding(runCli(['--dir', treeWith(t, passing(schema))]), /delete the not/);
});

test('a source that names no schema fails', (t) => {
  const schema = compact({ 'x-adcp-excludes-properties-of': '/schemas/core/missing.json' });
  assertOneFinding(runCli(['--dir', treeWith(t, passing(schema))]), /names no schema/);
});

test('a source with a fragment fails', (t) => {
  const schema = compact({ 'x-adcp-excludes-properties-of': '/schemas/core/full.json#/properties' });
  assertOneFinding(runCli(['--dir', treeWith(t, passing(schema))]), /whole-document/);
});

test('a nested object is checked at its own pointer', (t) => {
  const outer = {
    $id: '/schemas/core/outer.json',
    type: 'object',
    properties: { view: compact({ $id: undefined, not: { required: ['b'] } }) },
  };
  delete outer.properties.view.$id;
  const tree = { 'core/shared.json': shared, 'core/full.json': full, 'core/outer.json': outer };
  assertOneFinding(runCli(['--dir', treeWith(t, tree)]), /core\/outer\.json#\/properties\/view: not must be/);
});

test('--write rewrites only the stale not and then passes', (t) => {
  const stale = [
    '{',
    '  "$id": "/schemas/core/compact.json",',
    '  "type": "object",',
    '  "properties": { "a": { "type": "string" } },',
    '  "x-adcp-excludes-properties-of": "/schemas/core/full.json",',
    '  "not": { "anyOf": [{ "required": ["b"] }, { "required": ["gone"] }] },',
    '  "additionalProperties": true',
    '}',
    '',
  ].join('\n');
  const dir = treeWith(t, { 'core/shared.json': shared, 'core/full.json': full, 'core/compact.json': stale });
  const result = runCli(['--dir', dir, '--write']);
  assert.equal(result.status, 0, result.stderr);
  const written = fs.readFileSync(path.join(dir, 'core/compact.json'), 'utf8');
  const expected = stale.replace(
    '"not": { "anyOf": [{ "required": ["b"] }, { "required": ["gone"] }] }',
    '"not": {\n    "anyOf": [\n      { "required": ["b"] },\n      { "required": ["c"] }\n    ]\n  }',
  );
  assert.equal(written, expected);
  assert.equal(runCli(['--dir', dir]).status, 0);
});
