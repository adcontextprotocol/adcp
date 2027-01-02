#!/usr/bin/env node

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { lint, loadCanonicalEnums } = require('../scripts/lint-schema-enum-drift.cjs');

test('source tree has no inline-enum drift violations', () => {
  const { driftViolations } = lint();
  assert.deepEqual(
    driftViolations,
    [],
    'inline enums have drifted from their canonical enum files:\n' +
      driftViolations
        .map(
          (v) =>
            `  ${v.file}${v.path} — missing: ${v.missing.join(', ')} (canonical: enums/${v.canonicalEnum})`,
        )
        .join('\n'),
  );
});

test('canonical enums load from enums/ directory', () => {
  const enums = loadCanonicalEnums();
  assert.ok(enums.size > 0, 'expected at least one canonical enum file');
  assert.ok(enums.has('property-type.json'), 'expected property-type.json in canonical enums');
  assert.ok(enums.has('account-status.json'), 'expected account-status.json in canonical enums');
});

test('lint reports an inline enum that is a strict subset of a canonical enum', (t) => {
  const schemaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-enum-drift-'));
  t.after(() => fs.rmSync(schemaDir, { recursive: true, force: true }));

  fs.writeFileSync(
    path.join(schemaDir, 'drifted.json'),
    JSON.stringify({
      type: 'object',
      properties: {
        surface: {
          type: 'string',
          enum: [
            'website',
            'mobile_app',
            'ctv_app',
            'desktop_app',
            'dooh',
            'podcast',
            'radio',
            'streaming_audio',
            'ai_assistant',
          ],
        },
      },
    }),
  );

  assert.deepEqual(lint(schemaDir).driftViolations, [
    {
      file: 'drifted.json',
      path: '/properties/surface',
      canonicalEnum: 'property-type.json',
      missing: ['linear_tv'],
    },
  ]);
});

// property-type.json without linear_tv: a strict subset, so a declaration of it drifts.
const PROPERTY_TYPES_WITHOUT_LINEAR_TV = [
  'website',
  'mobile_app',
  'ctv_app',
  'desktop_app',
  'dooh',
  'podcast',
  'radio',
  'streaming_audio',
  'ai_assistant',
];

function lintOneSchema(t, schema) {
  const schemaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-enum-drift-'));
  t.after(() => fs.rmSync(schemaDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(schemaDir, 'schema.json'), JSON.stringify(schema));
  return lint(schemaDir).driftViolations;
}

test('lint skips a strict subset that an if condition names', (t) => {
  const violations = lintOneSchema(t, {
    type: 'object',
    properties: { surface: { $ref: '/schemas/enums/property-type.json' } },
    if: { properties: { surface: { enum: PROPERTY_TYPES_WITHOUT_LINEAR_TV } } },
    then: { required: ['surface'] },
  });
  assert.deepEqual(violations, []);
});

test('lint reports a strict subset on a property named not', (t) => {
  const violations = lintOneSchema(t, {
    type: 'object',
    properties: { not: { type: 'string', enum: PROPERTY_TYPES_WITHOUT_LINEAR_TV } },
  });
  assert.deepEqual(violations, [
    {
      file: 'schema.json',
      path: '/properties/not',
      canonicalEnum: 'property-type.json',
      missing: ['linear_tv'],
    },
  ]);
});

test('capabilities trusted_match.surfaces uses $ref to property-type.json', () => {
  const capFile = path.resolve(
    __dirname,
    '..',
    'static',
    'schemas',
    'source',
    'protocol',
    'get-adcp-capabilities-response.json',
  );
  const doc = JSON.parse(fs.readFileSync(capFile, 'utf8'));
  const surfaces =
    doc.properties.media_buy.properties.execution.properties.trusted_match.properties.surfaces
      .items;
  assert.ok(surfaces.$ref, 'trusted_match.surfaces.items should use $ref, not inline enum');
  assert.ok(
    surfaces.$ref.includes('property-type'),
    'trusted_match.surfaces should reference property-type.json',
  );
});

test('registry-event badgeRole uses $ref to verification-badge-role.json', () => {
  const regFile = path.resolve(
    __dirname,
    '..',
    'static',
    'schemas',
    'source',
    'core',
    'registry-event.json',
  );
  const doc = JSON.parse(fs.readFileSync(regFile, 'utf8'));
  const badgeRole = doc.$defs.badgeRole;
  assert.ok(badgeRole.$ref, 'badgeRole should use $ref, not inline enum');
  assert.ok(
    badgeRole.$ref.includes('verification-badge-role'),
    'badgeRole should reference verification-badge-role.json',
  );
});

test('sponsored_placement supported_catalog_types uses $ref to catalog-type.json', () => {
  const spFile = path.resolve(
    __dirname,
    '..',
    'static',
    'schemas',
    'source',
    'formats',
    'canonical',
    'sponsored_placement.json',
  );
  const doc = JSON.parse(fs.readFileSync(spFile, 'utf8'));
  const items = doc.properties.supported_catalog_types.items;
  assert.ok(items.$ref, 'supported_catalog_types.items should use $ref, not inline enum');
  assert.ok(
    items.$ref.includes('catalog-type'),
    'supported_catalog_types should reference catalog-type.json',
  );
});

test('lint skips a strict subset that declares x-subset-of its enum', (t) => {
  const violations = lintOneSchema(t, {
    type: 'object',
    properties: {
      surface: {
        type: 'string',
        enum: PROPERTY_TYPES_WITHOUT_LINEAR_TV,
        'x-subset-of': '/schemas/enums/property-type.json',
      },
    },
  });
  assert.deepEqual(violations, []);
});

test('lint reports a strict subset whose x-subset-of names another enum', (t) => {
  const violations = lintOneSchema(t, {
    type: 'object',
    properties: {
      surface: {
        type: 'string',
        enum: PROPERTY_TYPES_WITHOUT_LINEAR_TV,
        'x-subset-of': '/schemas/enums/channels.json',
      },
    },
  });
  assert.deepEqual(violations, [
    {
      file: 'schema.json',
      path: '/properties/surface',
      canonicalEnum: 'property-type.json',
      missing: ['linear_tv'],
    },
  ]);
});
