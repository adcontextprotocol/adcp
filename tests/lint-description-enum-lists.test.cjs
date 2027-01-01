'use strict';

// A description must not restate an enum's values. Each fixture case adds one
// description to an empty tree, so each fails for one reason.

const test = require('node:test');
const assert = require('node:assert/strict');
const { findingsOf, runLint, runOnFixture } = require('./helpers/schema-convention-lint-cli.cjs');

const SCRIPT = 'lint-description-enum-lists.cjs';
const STATUS = { $id: '/schemas/enums/order-status.json', type: 'string', enum: ['pending', 'active', 'paused', 'closed'] };

test('the repo schemas have no finding outside the baseline and no stale entry', () => {
  const { status, output } = runLint(SCRIPT);
  assert.equal(status, 0, output);
});

test('a description that names three values of its own enum fails', () => {
  const thing = { $id: '/schemas/core/thing.json', type: 'string', enum: ['pending', 'active', 'paused', 'closed'], description: 'One of pending, active or paused.' };
  const { status, output } = runOnFixture(SCRIPT, { 'core/thing.json': thing });
  assert.equal(status, 1);
  assert.deepEqual(findingsOf(output), ['description-enum-values core/thing.json#']);
});

test('a description that names three values of the enum its $ref points at fails; two values pass', () => {
  const three = { $id: '/schemas/core/thing.json', type: 'object', properties: { status: { $ref: '/schemas/enums/order-status.json', description: 'Moves from `pending` to `active`, then `paused`.' } } };
  assert.deepEqual(findingsOf(runOnFixture(SCRIPT, { 'core/thing.json': three, 'enums/order-status.json': STATUS }).output), ['description-enum-values core/thing.json#/properties/status']);
  const two = { $id: '/schemas/core/thing.json', type: 'object', properties: { status: { $ref: '/schemas/enums/order-status.json', description: 'Starts `pending`; billing begins when `active`.' } } };
  const { status, output } = runOnFixture(SCRIPT, { 'core/thing.json': two, 'enums/order-status.json': STATUS });
  assert.equal(status, 0, output);
});

test('a description that names an enum file and three of its values fails', () => {
  const thing = { $id: '/schemas/core/thing.json', type: 'object', properties: { state: { type: 'string', description: 'Same taxonomy as order-status (pending, active, paused).' } } };
  assert.deepEqual(findingsOf(runOnFixture(SCRIPT, { 'core/thing.json': thing, 'enums/order-status.json': STATUS }).output), ['description-enum-values core/thing.json#/properties/state']);
});

test('values inside longer identifiers or paths are not counted', () => {
  const thing = { $id: '/schemas/core/thing.json', type: 'string', enum: ['pending', 'active', 'paused'], description: 'See pending_review, is_active and /paused/ handling.' };
  const { status, output } = runOnFixture(SCRIPT, { 'core/thing.json': thing });
  assert.equal(status, 0, output);
});
