'use strict';

// #8885: every error, reason and outcome code is UPPER_SNAKE_CASE. Each
// fixture case starts from a tree with no findings and adds one lowercase
// code, so each fails for one reason.

const test = require('node:test');
const assert = require('node:assert/strict');
const { findingsOf, runLint, runOnFixture } = require('./helpers/schema-convention-lint-cli.cjs');

const SCRIPT = 'lint-code-values.cjs';

test('the repo schemas have no finding and the baseline is empty', () => {
  const { status, output } = runLint(SCRIPT);
  assert.equal(status, 0, output);
  assert.match(output, /0 findings/);
});

test('uppercase codes have no findings', () => {
  const files = {
    'enums/offer-reason.json': { $id: '/schemas/enums/offer-reason.json', type: 'string', enum: ['PRICE', 'BACK_IN_STOCK'] },
  };
  const { status, output } = runOnFixture(SCRIPT, files);
  assert.equal(status, 0, output);
  assert.deepEqual(findingsOf(output), []);
});

test('a lowercase value in a -reason enum file is a finding', () => {
  const files = {
    'enums/offer-reason.json': { $id: '/schemas/enums/offer-reason.json', type: 'string', enum: ['PRICE', 'back_in_stock'] },
  };
  assert.deepEqual(findingsOf(runOnFixture(SCRIPT, files).output), ['code-casing enums/offer-reason.json#/enum (back_in_stock)']);
});

test('a lowercase value at a property named like a code is a finding', () => {
  for (const name of ['code', 'reason', 'reasons', 'error', 'mismatch_code', 'close_reason', 'failure_codes', 'decline_reasons']) {
    const files = {
      'core/thing.json': {
        $id: '/schemas/core/thing.json',
        type: 'object',
        properties: { [name]: { type: 'string', enum: ['OK', 'not_ok'] } },
      },
    };
    assert.deepEqual(findingsOf(runOnFixture(SCRIPT, files).output), [`code-casing core/thing.json#/properties/${name}/enum (not_ok)`], name);
  }
});

test('a const inside a conditional on a code property is a finding', () => {
  const files = {
    'core/thing.json': {
      $id: '/schemas/core/thing.json',
      type: 'object',
      properties: { reason: { type: 'string', enum: ['OTHER'] } },
      if: { properties: { reason: { const: 'other' } } },
      then: { required: ['reason'] },
    },
  };
  assert.deepEqual(findingsOf(runOnFixture(SCRIPT, files).output), ['code-casing core/thing.json#/if/properties/reason/const (other)']);
});

test('a definition referenced from a code property is a code position', () => {
  const files = {
    'core/thing.json': {
      $id: '/schemas/core/thing.json',
      type: 'object',
      properties: { removal_reason: { $ref: '#/$defs/removal' } },
      $defs: { removal: { type: 'string', enum: ['EXPIRED', 'withdrawn'] } },
    },
  };
  assert.deepEqual(findingsOf(runOnFixture(SCRIPT, files).output), ['code-casing core/thing.json#/$defs/removal/enum (withdrawn)']);
});

test('other properties, deprecated values and deprecated schemas are skipped', () => {
  const files = {
    'core/thing.json': {
      $id: '/schemas/core/thing.json',
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['active'] },
        language_tag: { type: 'string', enum: ['en'] },
        reason: { type: 'string', enum: ['OTHER', 'other'], 'x-deprecated-enum-values': ['other'] },
        old_reason: { type: 'string', deprecated: true, enum: ['legacy'] },
      },
    },
  };
  const { status, output } = runOnFixture(SCRIPT, files);
  assert.equal(status, 0, output);
  assert.deepEqual(findingsOf(output), []);
});
