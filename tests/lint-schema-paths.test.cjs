'use strict';

// #8903: one rule for a schema's path, name and $id. Each fixture case starts
// from a tree with no findings and makes one change, so each fails for one
// reason.

const test = require('node:test');
const assert = require('node:assert/strict');
const { findingsOf, runLint, runOnFixture } = require('./helpers/schema-convention-lint-cli.cjs');

const SCRIPT = 'lint-schema-paths.cjs';
const CLEAN = {
  'a/new-thing.json': { $id: '/schemas/a/new-thing.json', title: 'New Thing', type: 'object' },
};
const run = (extra = {}) => findingsOf(runOnFixture(SCRIPT, { ...CLEAN, ...extra }).output);

// An alias left at the old path of a file that moved to a/new-thing.json. The
// old name is snake_case, so without the alias form it is a path-not-kebab
// finding.
const ALIAS = {
  $id: '/schemas/a/old_thing.json',
  allOf: [{ $ref: '/schemas/a/new-thing.json' }],
  deprecated: true,
  'x-deprecated-in': '4.1.0',
  'x-removed-in': '5.0.0',
};

test('the repo schemas have no finding outside the baseline and no stale entry', () => {
  const { status, output } = runLint(SCRIPT);
  assert.equal(status, 0, output);
});

test('the clean fixture has no findings', () => {
  const { status, output } = runOnFixture(SCRIPT, CLEAN);
  assert.equal(status, 0, output);
  assert.deepEqual(findingsOf(output), []);
});

test('a root $id that is not /schemas/<path>', () => {
  assert.deepEqual(run({ 'a/other-thing.json': { $id: '/schemas/b/other-thing.json', title: 'Other Thing' } }), [
    'id-not-path a/other-thing.json#/$id',
  ]);
});

test('a title that does not say the file name', () => {
  assert.deepEqual(run({ 'a/other-thing.json': { $id: '/schemas/a/other-thing.json', title: 'Something Else' } }), [
    'title-not-name a/other-thing.json#/title',
  ]);
});

test('a $ref into another file and a definitions block', () => {
  assert.deepEqual(run({
    'a/user.json': {
      $id: '/schemas/a/user.json',
      title: 'User',
      definitions: { part: { type: 'string' } },
      properties: { thing: { $ref: '/schemas/a/new-thing.json#/properties/x' } },
    },
  }), [
    'definitions-keyword a/user.json#/definitions',
    'ref-into-other-file a/user.json#/properties/thing/$ref',
  ]);
});

test("an alias at a moved file's old path passes", () => {
  assert.deepEqual(run({ 'a/old_thing.json': ALIAS }), []);
});

test('the same file without deprecated: true is not an alias and is checked', () => {
  const { deprecated, ...notAlias } = ALIAS;
  assert.equal(deprecated, true);
  assert.deepEqual(run({ 'a/old_thing.json': notAlias }), ['path-not-kebab a/old_thing.json#']);
});

// A task directory spells its protocol in kebab-case; enums/adcp-protocol.json
// holds the snake_case value.
const taskTree = (dir) => ({
  'enums/adcp-protocol.json': { $id: '/schemas/enums/adcp-protocol.json', title: 'AdCP Protocol', type: 'string', enum: ['media_buy'] },
  'index.json': {
    $id: '/schemas/index.json',
    title: 'Index',
    schemas: {
      [dir]: {
        tasks: {
          'do-thing': {
            request: { $ref: `/schemas/${dir}/do-thing-request.json` },
            response: { $ref: `/schemas/${dir}/do-thing-response.json` },
          },
        },
      },
    },
  },
  [`${dir}/do-thing-request.json`]: { $id: `/schemas/${dir}/do-thing-request.json`, title: 'Do Thing Request', type: 'object', required: ['input'] },
  [`${dir}/do-thing-response.json`]: { $id: `/schemas/${dir}/do-thing-response.json`, title: 'Do Thing Response', type: 'object', required: ['output'] },
});

test("a task in its protocol's kebab-case directory passes", () => {
  assert.deepEqual(run(taskTree('media-buy')), []);
});

test('a task in a directory that names no protocol', () => {
  assert.deepEqual(run(taskTree('side-buy')), ['task-directory-not-a-protocol side-buy/do-thing-request.json#']);
});
