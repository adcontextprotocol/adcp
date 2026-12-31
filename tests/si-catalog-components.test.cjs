#!/usr/bin/env node

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const SCHEMA_PATH = path.join(
  __dirname,
  '..',
  'static',
  'schemas',
  'source',
  'a2ui',
  'si-catalog.json',
);

test('si-catalog components enum names exactly the definitions it declares', () => {
  const doc = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  const enumValues = new Set(doc.properties.components.items.enum);
  const definitionKeys = new Set(Object.keys(doc.definitions));

  const missingFromEnum = [...definitionKeys].filter((k) => !enumValues.has(k));
  const missingFromDefinitions = [...enumValues].filter((v) => !definitionKeys.has(v));

  assert.deepEqual(
    missingFromEnum,
    [],
    `definitions with no matching components enum entry: ${missingFromEnum.join(', ')} ` +
      '(the catalog advertises a type it never defines)',
  );
  assert.deepEqual(
    missingFromDefinitions,
    [],
    `components enum entries with no matching definition: ${missingFromDefinitions.join(', ')} ` +
      '(the catalog advertises a type it never defines)',
  );
});
