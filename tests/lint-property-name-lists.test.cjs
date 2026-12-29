#!/usr/bin/env node
/**
 * Tests scripts/lint-property-name-lists.cjs through its CLI. The base tree
 * passes; each failing tree changes one thing in it and must produce exactly
 * one violation.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'lint-property-name-lists.cjs');

function runCli(args = []) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The base tree: an open list, a sort key with a named value, and a closed error branch. */
function baseTree() {
  return {
    'core/property-name.json': { $id: '/schemas/core/property-name.json', type: 'string', pattern: '^[a-z][a-z0-9_]*$' },
    'core/target.json': {
      $id: '/schemas/core/target.json',
      type: 'object',
      properties: { created_at: { type: 'string' }, name: { type: 'string' } },
    },
    'core/target-list.json': {
      $id: '/schemas/core/target-list.json',
      type: 'array',
      description: 'Each name is a property of /schemas/core/target.json. A receiver ignores a name it does not recognize.',
      items: { $ref: '/schemas/core/property-name.json' },
    },
    'core/target-sort.json': {
      $id: '/schemas/core/target-sort.json',
      type: 'object',
      properties: {
        field: {
          anyOf: [{ $ref: '/schemas/core/property-name.json' }, { const: 'computed_count' }],
          description: 'A property of /schemas/core/target.json, or computed_count.',
        },
      },
    },
    'core/envelope.json': {
      $id: '/schemas/core/envelope.json',
      type: 'object',
      properties: { status: { type: 'string' }, message: { type: 'string' }, replayed: { type: 'boolean' } },
    },
    'media/item-response.json': {
      $id: '/schemas/media/item-response.json',
      type: 'object',
      allOf: [{ $ref: '/schemas/core/envelope.json' }],
      oneOf: [
        {
          properties: { errors: { type: 'array' } },
          allOf: [
            {
              if: { required: ['errors'] },
              then: { propertyNames: { enum: ['status', 'message', 'replayed', 'errors'] } },
            },
          ],
        },
      ],
    },
    'core/keyed-map.json': {
      $id: '/schemas/core/keyed-map.json',
      type: 'object',
      propertyNames: { pattern: '^[a-z]+$' },
      additionalProperties: { type: 'string' },
    },
  };
}

function treeWith(t, change = () => {}) {
  const documents = baseTree();
  change(documents);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'property-name-lists-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [file, schema] of Object.entries(documents)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), JSON.stringify(schema, null, 2));
  }
  return dir;
}

function assertOneViolation(result, pattern) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const lines = result.stderr.split('\n').filter((line) => line.startsWith('  '));
  assert.equal(lines.length, 1, result.stderr);
  assert.match(lines[0], pattern);
}

const closedBranch = (documents) => documents['media/item-response.json'].oneOf[0].allOf[0].then.propertyNames;

test('the source tree passes', () => {
  const result = runCli();
  assert.equal(result.status, 0, result.stderr);
});

test('the base tree passes', (t) => {
  const result = runCli(['--dir', treeWith(t)]);
  assert.equal(result.status, 0, result.stderr);
});

test('a closed branch that names a property nothing declares fails', (t) => {
  const dir = treeWith(t, (documents) => closedBranch(documents).enum.push('platform_id'));
  assertOneViolation(runCli(['--dir', dir]),
    /^ {2}media\/item-response\.json#\/oneOf\/0\/allOf\/0\/then\/propertyNames: "platform_id" is not a property/);
});

test('a closed branch that names a property the envelope dropped fails', (t) => {
  const dir = treeWith(t, (documents) => delete documents['core/envelope.json'].properties.replayed);
  assertOneViolation(runCli(['--dir', dir]), /propertyNames: "replayed" is not a property/);
});

test('a property-name list whose description names no schema fails', (t) => {
  const dir = treeWith(t, (documents) => {
    documents['core/target-list.json'].description = 'Names of target properties.';
  });
  assertOneViolation(runCli(['--dir', dir]), /^ {2}core\/target-list\.json#\/items: a property-name position whose description names no target schema/);
});

test('a property-name list that names a schema that does not exist fails', (t) => {
  const dir = treeWith(t, (documents) => {
    documents['core/target-list.json'].description = 'Each name is a property of /schemas/core/missing.json.';
  });
  assertOneViolation(runCli(['--dir', dir]), /core\/target-list\.json#\/items: names target schema \/schemas\/core\/missing\.json, which does not exist/);
});

test('a sort key whose union names no schema fails', (t) => {
  const dir = treeWith(t, (documents) => {
    documents['core/target-sort.json'].properties.field.description = 'Field to sort by.';
  });
  assertOneViolation(runCli(['--dir', dir]), /^ {2}core\/target-sort\.json#\/properties\/field\/anyOf\/0: a property-name position/);
});
