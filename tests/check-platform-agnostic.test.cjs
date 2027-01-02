'use strict';

/**
 * The platform-agnosticism lint through its CLI, on fixture schema trees:
 * a value in an `if` condition is not a new value when the property it tests
 * is declared by $ref to an enum file that holds the value and is allowlisted
 * for it.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const CLI = path.join(__dirname, 'check-platform-agnostic.cjs');
// enums/identifier-types.json is allowlisted for facebook_page_id.
const ENUM_FILE = 'enums/identifier-types.json';

function tree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-agnostic-'));
  for (const [rel, schema] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), JSON.stringify(schema));
  }
  return dir;
}

function run(dir) {
  const result = spawnSync(process.execPath, [CLI, '--schemas-dir', dir], { encoding: 'utf8' });
  return { status: result.status, output: result.stdout + result.stderr };
}

const enumFile = (values) => ({ $id: `/schemas/${ENUM_FILE}`, type: 'string', enum: values });

function identifier(typeDeclaration, condition = { const: 'facebook_page_id' }) {
  return {
    $id: '/schemas/core/identifier.json',
    type: 'object',
    properties: { type: typeDeclaration, value: { type: 'string' } },
    allOf: [{
      if: { properties: { type: condition }, required: ['type'] },
      then: { properties: { value: { pattern: '^[0-9]+$' } } },
    }],
  };
}

const viaAnyOf = { anyOf: [{ $ref: `/schemas/${ENUM_FILE}` }, { $ref: '/schemas/core/extension-term.json' }] };

test('a condition value the referenced enum file holds and allowlists passes', () => {
  const dir = tree({ [ENUM_FILE]: enumFile(['facebook_page_id']), 'core/identifier.json': identifier(viaAnyOf) });
  assert.equal(run(dir).status, 0);
});

test('a condition value through a direct $ref passes', () => {
  const dir = tree({ [ENUM_FILE]: enumFile(['facebook_page_id']), 'core/identifier.json': identifier({ $ref: `/schemas/${ENUM_FILE}` }) });
  assert.equal(run(dir).status, 0);
});

test('a condition enum list passes when the enum file holds every value', () => {
  const dir = tree({
    [ENUM_FILE]: enumFile(['facebook_page_id', 'facebook_page_handle']),
    'core/identifier.json': identifier(viaAnyOf, { enum: ['facebook_page_id', 'facebook_page_handle'] }),
  });
  assert.equal(run(dir).status, 0);
});

test('a condition value the enum file does not hold fails', () => {
  const dir = tree({ [ENUM_FILE]: enumFile(['domain']), 'core/identifier.json': identifier(viaAnyOf) });
  const { status, output } = run(dir);
  assert.equal(status, 1);
  assert.match(output, /core\/identifier\.json[\s\S]*facebook_page_id/);
});

test('a condition value whose property is not declared by an enum file fails', () => {
  const dir = tree({ [ENUM_FILE]: enumFile(['facebook_page_id']), 'core/identifier.json': identifier({ type: 'string' }) });
  assert.equal(run(dir).status, 1);
});

test('a condition value the enum file holds but is not allowlisted for fails', () => {
  const other = 'enums/other-types.json';
  const dir = tree({
    [other]: { $id: `/schemas/${other}`, type: 'string', enum: ['facebook_page_id'] },
    'core/identifier.json': identifier({ $ref: `/schemas/${other}` }),
  });
  const { status, output } = run(dir);
  assert.equal(status, 1);
  assert.match(output, /enums\/other-types\.json/);
  assert.match(output, /core\/identifier\.json/);
});

test('a vendor value outside an if condition still needs an entry', () => {
  const dir = tree({
    [ENUM_FILE]: enumFile(['facebook_page_id']),
    'core/identifier.json': { $id: '/schemas/core/identifier.json', type: 'object', properties: { type: { const: 'facebook_page_id' } } },
  });
  assert.equal(run(dir).status, 1);
});

test('the repository schemas pass', () => {
  assert.equal(spawnSync(process.execPath, [CLI], { encoding: 'utf8' }).status, 0);
});
