#!/usr/bin/env node
/**
 * Tests for the AdCP 4.0 compatibility registry lint.
 *
 *   1. Source-tree guard: the real registry, storyboards, notice codes, and
 *      migration guide agree.
 *   2. Synthetic fixtures: each rule fires on the drift it exists to catch.
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const yaml = require('js-yaml');

const { lint } = require('../scripts/lint-v4-compatibility-registry.cjs');

const GUIDE_REL = 'docs/reference/migration/v4-compatibility.mdx';

test('source tree passes the v4 compatibility registry lint', () => {
  const errors = lint();
  assert.deepEqual(errors, [], 'registry drift:\n  ' + errors.join('\n  '));
});

function validCheck(overrides = {}) {
  return {
    id: 'widget_ids_removed_in_4_0',
    issue: 1,
    change: 'removal',
    applies_to: ['sellers'],
    detection: 'A product declares widget_ids.',
    fix: 'Declare widgets instead.',
    observed_by: { validation: { storyboard: 'demo', steps: ['get_demo'] } },
    ...overrides,
  };
}

function validValidation(overrides = {}) {
  return {
    id: 'widget_ids_removed_in_4_0',
    check: 'all_fields_present',
    path: 'products[*].widgets',
    description: '[4.0 compatibility] Every product declares widgets',
    severity: 'advisory',
    permanent_advisory: { reason: 'AdCP 4.0 compatibility check.' },
    ...overrides,
  };
}

function makeFixture({
  checks = [validCheck()],
  validations = [validValidation()],
  canonicalCodes = {},
  anchors = ['widget_ids_removed_in_4_0'],
  notChecked,
  removalBaseline,
  renames,
  renameBaseline,
  vectors,
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-v4-compat-'));
  const sourceDir = path.join(root, 'source');
  const repoRoot = path.join(root, 'repo');
  fs.mkdirSync(path.join(sourceDir, 'universal'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, path.dirname(GUIDE_REL)), { recursive: true });

  fs.writeFileSync(
    path.join(sourceDir, 'universal/v4-compatibility.yaml'),
    yaml.dump({
      id: 'v4_compatibility',
      migration_guide: GUIDE_REL,
      ...(removalBaseline && { removal_baseline: removalBaseline }),
      checks,
      ...(notChecked && { schema_removals_not_checked: notChecked }),
      ...(renameBaseline && { rename_baseline: renameBaseline }),
      ...(renames && { renames }),
    }),
  );
  for (const [rel, value] of Object.entries(vectors || {})) {
    const file = path.join(sourceDir, 'test-vectors', rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  }
  fs.writeFileSync(
    path.join(sourceDir, 'universal/demo.yaml'),
    yaml.dump({
      id: 'demo',
      phases: [{ id: 'p', steps: [{ id: 'get_demo', task: 'get_products', validations }] }],
    }),
  );
  fs.writeFileSync(
    path.join(sourceDir, 'universal/runner-output-contract.yaml'),
    yaml.dump({ notice: { canonical_codes: canonicalCodes } }),
  );
  fs.writeFileSync(
    path.join(repoRoot, GUIDE_REL),
    anchors.map(a => `<a id="${a}"></a>\n### Heading\n`).join('\n'),
  );
  return { root, sourceDir, repoRoot };
}

function run(options = {}) {
  const fixture = makeFixture(options);
  const schemaDir = path.join(fixture.root, 'schemas');
  const writeSchemas = (dir, schemas) => {
    for (const [rel, doc] of Object.entries(schemas || {})) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), JSON.stringify(doc));
    }
  };
  writeSchemas(schemaDir, options.schemas);
  if (options.removalBaseline) {
    writeSchemas(path.join(fixture.repoRoot, 'dist/schemas', options.removalBaseline), options.baselineSchemas);
  }
  if (options.renameBaseline) {
    writeSchemas(path.join(fixture.repoRoot, 'dist/schemas', options.renameBaseline), options.renameBaselineSchemas);
  }
  try {
    return lint({ sourceDir: fixture.sourceDir, repoRoot: fixture.repoRoot, schemaDir });
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
}

function assertRule(errors, rule) {
  assert.ok(
    errors.some(e => e.startsWith(`${rule}:`)),
    `expected a ${rule} error, got:\n  ${errors.join('\n  ') || '(none)'}`,
  );
}

test('a consistent fixture is clean', () => {
  assert.deepEqual(run(), []);
});

test('registry_shape: missing fix and bad change value', () => {
  assertRule(run({ checks: [validCheck({ fix: '', change: 'rename' })] }), 'registry_shape');
});

test('registry_shape: observed_by must name exactly one observation', () => {
  const checks = [validCheck({ observed_by: { validation: { storyboard: 'demo', steps: ['get_demo'] }, none: { reason: 'x' } } })];
  assertRule(run({ checks }), 'registry_shape');
});

test('duplicate_check_id', () => {
  assertRule(run({ checks: [validCheck(), validCheck()] }), 'duplicate_check_id');
});

test('unknown_storyboard and unknown_step', () => {
  assertRule(run({ checks: [validCheck({ observed_by: { validation: { storyboard: 'nope', steps: ['get_demo'] } } })] }), 'unknown_storyboard');
  assertRule(run({ checks: [validCheck({ observed_by: { validation: { storyboard: 'demo', steps: ['nope'] } } })] }), 'unknown_step');
});

test('validation_missing: the step has no validation with the check id', () => {
  assertRule(run({ validations: [validValidation({ id: 'something_else' })] }), 'validation_missing');
});

test('advisory_not_permanent: expires_after_version would promote on a 3.x run', () => {
  const validations = [validValidation({ permanent_advisory: undefined, expires_after_version: '99.0.0' })];
  assertRule(run({ validations }), 'advisory_not_permanent');
});

test('a required validation may observe a check', () => {
  const validations = [validValidation({ severity: undefined, permanent_advisory: undefined })];
  assert.deepEqual(run({ validations }), []);
});

test('unregistered_validation: a 4.0-shaped validation id outside the registry', () => {
  const validations = [validValidation(), validValidation({ id: 'gadget_required_in_4_0' })];
  assertRule(run({ validations }), 'unregistered_validation');
});

test('unknown_notice and unregistered_notice', () => {
  const noticeCheck = validCheck({
    id: 'thing_removed_in_4_0',
    observed_by: { notice: { storyboards: ['demo'] } },
  });
  assertRule(
    run({ checks: [validCheck(), noticeCheck], anchors: ['widget_ids_removed_in_4_0', 'thing_removed_in_4_0'] }),
    'unknown_notice',
  );
  assertRule(
    run({ canonicalCodes: { other_removed_in_4_0: { severity: 'deprecation', effective_version: '4.0' } } }),
    'unregistered_notice',
  );
});

test('a registered 4.0 notice code is clean', () => {
  const noticeCheck = validCheck({
    id: 'thing_removed_in_4_0',
    observed_by: { notice: { storyboards: ['demo'] } },
  });
  const errors = run({
    checks: [validCheck(), noticeCheck],
    canonicalCodes: { thing_removed_in_4_0: { severity: 'deprecation', effective_version: '4.0' } },
    anchors: ['widget_ids_removed_in_4_0', 'thing_removed_in_4_0'],
  });
  assert.deepEqual(errors, []);
});

test('a 4.0 notice code may be observed through a validation with the same id', () => {
  const errors = run({
    canonicalCodes: { widget_ids_removed_in_4_0: { severity: 'deprecation', effective_version: '4.0' } },
  });
  assert.deepEqual(errors, []);
});

test('validation_id_suffix: validation-observed ids end in _in_4_0', () => {
  const checks = [validCheck({ id: 'widget_ids_deprecated' })];
  const validations = [validValidation({ id: 'widget_ids_deprecated' })];
  assertRule(run({ checks, validations, anchors: ['widget_ids_deprecated'] }), 'validation_id_suffix');
});

test('migration_anchor_missing and stray_migration_anchor', () => {
  assertRule(run({ anchors: [] }), 'migration_anchor_missing');
  assertRule(run({ anchors: ['widget_ids_removed_in_4_0', 'ghost_removed_in_4_0'] }), 'stray_migration_anchor');
});

const WIDGET_SCHEMA = {
  'core/widget.json': {
    properties: {
      widget_ids: { type: 'array', deprecated: true, 'x-removed-in': '4.0.0' },
      gadget: { type: 'string', deprecated: true, 'x-removed-in': '4.0.0' },
    },
  },
};

test('schema sites listed in a check or as not checked are clean', () => {
  const checks = [validCheck({ schema_sites: ['core/widget.json#/properties/widget_ids'] })];
  const notChecked = [{ change: 'Gadget', issue: 2, reason: 'Buyer-sent.', sites: ['core/widget.json#/properties/gadget'] }];
  const errors = run({ checks, schemas: WIDGET_SCHEMA, notChecked });
  assert.deepEqual(errors, []);
});

test('schema_site_unlisted: a node marked for 4.0 removal is not in the registry', () => {
  const checks = [validCheck({ schema_sites: ['core/widget.json#/properties/widget_ids'] })];
  assertRule(run({ checks, schemas: WIDGET_SCHEMA, notChecked: [] }), 'schema_site_unlisted');
});

test('schema_site_invalid and schema_site_duplicate', () => {
  const checks = [validCheck({ schema_sites: ['core/widget.json#/properties/widget_ids', 'core/widget.json#/properties/nope'] })];
  const notChecked = [
    { change: 'Gadget', issue: 2, reason: 'Buyer-sent.', sites: ['core/widget.json#/properties/gadget', 'core/widget.json#/properties/widget_ids'] },
  ];
  const errors = run({ checks, schemas: WIDGET_SCHEMA, notChecked: notChecked });
  assertRule(errors, 'schema_site_invalid');
  assertRule(errors, 'schema_site_duplicate');
});

test('registry_shape: a not-checked group needs a reason and a tracking issue', () => {
  const checks = [validCheck({ schema_sites: ['core/widget.json#/properties/widget_ids'] })];
  const noReason = [{ change: 'Gadget', issue: 2, sites: ['core/widget.json#/properties/gadget'] }];
  assertRule(run({ checks, schemas: WIDGET_SCHEMA, notChecked: noReason }), 'registry_shape');
  const noIssue = [{ change: 'Gadget', reason: 'Buyer-sent.', sites: ['core/widget.json#/properties/gadget'] }];
  assertRule(run({ checks, schemas: WIDGET_SCHEMA, notChecked: noIssue }), 'registry_shape');
});

// After 4.0 drops a node, the source no longer carries it; the released
// removal baseline still does.
const WIDGET_SCHEMA_AFTER_REMOVAL = {
  'core/widget.json': {
    properties: {
      gadget: { type: 'string', deprecated: true, 'x-removed-in': '4.0.0' },
    },
  },
};

test('a removed site resolves in the removal baseline and is clean', () => {
  const checks = [validCheck({ removed_schema_sites: ['core/widget.json#/properties/widget_ids'] })];
  const notChecked = [{ change: 'Gadget', issue: 2, reason: 'Buyer-sent.', sites: ['core/widget.json#/properties/gadget'] }];
  const errors = run({
    checks,
    notChecked,
    schemas: WIDGET_SCHEMA_AFTER_REMOVAL,
    removalBaseline: '9.9.9',
    baselineSchemas: WIDGET_SCHEMA,
  });
  assert.deepEqual(errors, []);
});

test('a not-checked group may hold only removed sites', () => {
  const checks = [validCheck({ schema_sites: ['core/widget.json#/properties/widget_ids'] })];
  const notChecked = [{ change: 'Gadget', issue: 2, reason: 'Buyer-sent.', removed_sites: ['core/widget.json#/properties/gadget'] }];
  const errors = run({
    checks,
    notChecked,
    schemas: { 'core/widget.json': { properties: { widget_ids: WIDGET_SCHEMA['core/widget.json'].properties.widget_ids } } },
    removalBaseline: '9.9.9',
    baselineSchemas: WIDGET_SCHEMA,
  });
  assert.deepEqual(errors, []);
});

test('removed_site_invalid: a removed site the baseline does not mark', () => {
  const checks = [validCheck({ removed_schema_sites: ['core/widget.json#/properties/nope'] })];
  const notChecked = [{ change: 'Gadget', issue: 2, reason: 'Buyer-sent.', sites: ['core/widget.json#/properties/gadget'] }];
  const errors = run({
    checks,
    notChecked,
    schemas: WIDGET_SCHEMA_AFTER_REMOVAL,
    removalBaseline: '9.9.9',
    baselineSchemas: WIDGET_SCHEMA,
  });
  assertRule(errors, 'removed_site_invalid');
});

test('removed_site_present: a site listed as removed is still marked in source', () => {
  const checks = [validCheck({ removed_schema_sites: ['core/widget.json#/properties/widget_ids'] })];
  const notChecked = [{ change: 'Gadget', issue: 2, reason: 'Buyer-sent.', sites: ['core/widget.json#/properties/gadget'] }];
  const errors = run({
    checks,
    notChecked,
    schemas: WIDGET_SCHEMA,
    removalBaseline: '9.9.9',
    baselineSchemas: WIDGET_SCHEMA,
  });
  assertRule(errors, 'removed_site_present');
});

test('registry_shape: removed sites need a removal baseline', () => {
  const checks = [validCheck({ removed_schema_sites: ['core/widget.json#/properties/widget_ids'] })];
  const notChecked = [{ change: 'Gadget', issue: 2, reason: 'Buyer-sent.', sites: ['core/widget.json#/properties/gadget'] }];
  assertRule(run({ checks, notChecked, schemas: WIDGET_SCHEMA_AFTER_REMOVAL }), 'registry_shape');
});

test('registry_shape: a not-checked group needs at least one site', () => {
  const checks = [validCheck({ schema_sites: ['core/widget.json#/properties/widget_ids'] })];
  const empty = [{ change: 'Gadget', issue: 2, reason: 'Buyer-sent.', sites: [], removed_sites: [] }];
  assertRule(run({ checks, schemas: WIDGET_SCHEMA, notChecked: empty }), 'registry_shape');
});

// ---------------------------------------------------------------------------
// Renames
// ---------------------------------------------------------------------------

const GADGET_3_3 = {
  'core/gadget.json': {
    type: 'object',
    properties: { last_updated: { type: 'string' }, total_steps: { type: 'integer' }, part: { $ref: 'part.json' } },
  },
  'core/part.json': { type: 'object', properties: { minimum: { type: 'integer' } } },
  'enums/color.json': { type: 'string', enum: ['dark-red', 'blue'] },
};
const GADGET_4_0 = {
  'core/gadget.json': {
    type: 'object',
    properties: { updated_at: { type: 'string' }, step_count: { type: 'integer' }, part: { $ref: 'part.json' } },
  },
  'core/part.json': { type: 'object', properties: { min: { type: 'integer' } } },
  'enums/color.json': { type: 'string', enum: ['DARK_RED', 'blue'] },
};
const gadgetRename = (overrides = {}) => ({
  issue: 8902,
  change: 'rename',
  site_3_3: 'core/gadget.json#',
  site_4_0: 'core/gadget.json#',
  properties: { last_updated: 'updated_at', total_steps: 'step_count' },
  vector: 'v4-renames/8902/core-gadget',
  ...overrides,
});
const partRename = {
  issue: 8902,
  change: 'rename',
  site_3_3: 'core/part.json#',
  site_4_0: 'core/part.json#',
  properties: { minimum: 'min' },
  vector: 'v4-renames/8902/core-part',
};
const GADGET_VECTORS = {
  'v4-renames/8902/core-gadget.3.3.json': [{ last_updated: '2026-03-01T00:00:00Z', total_steps: 3, part: { minimum: 1 } }],
  'v4-renames/8902/core-gadget.4.0.json': [{ updated_at: '2026-03-01T00:00:00Z', step_count: 3, part: { min: 1 } }],
  'v4-renames/8902/core-part.3.3.json': [{ minimum: 1 }],
  'v4-renames/8902/core-part.4.0.json': [{ min: 1 }],
};

function runRenames({ renames = [gadgetRename(), partRename], schemas = GADGET_4_0, vectors = GADGET_VECTORS, renameBaseline = '3.3.9', baseline = GADGET_3_3 } = {}) {
  return run({ renames, schemas, vectors, renameBaseline, renameBaselineSchemas: baseline });
}

function assertOnly(errors, rule) {
  assert.deepEqual(errors.map(e => e.split(':')[0]), [rule], `expected exactly one ${rule} error, got:\n  ${errors.join('\n  ') || '(none)'}`);
}

test('renames: consistent entries, vectors and nested renames are clean', () => {
  assert.deepEqual(runRenames(), []);
});

test('renames: a value respelling is clean', () => {
  const renames = [{ issue: 8885, change: 'rename', site_3_3: 'enums/color.json#', site_4_0: 'enums/color.json#', values: { 'dark-red': 'DARK_RED' }, vector: 'v4-renames/8885/color' }];
  const vectors = { 'v4-renames/8885/color.3.3.json': ['dark-red'], 'v4-renames/8885/color.4.0.json': ['DARK_RED'] };
  assert.deepEqual(runRenames({ renames, vectors }), []);
});

test('renames: an old name kept deprecated until 5.0.0 is clean', () => {
  const schemas = structuredClone(GADGET_4_0);
  schemas['core/gadget.json'].properties.last_updated = { type: 'string', deprecated: true, 'x-deprecated-in': '4.0.0', 'x-removed-in': '5.0.0' };
  assert.deepEqual(runRenames({ schemas }), []);
});

test('rename_shape: a rename needs a 3.3 bundle', () => {
  assertOnly(runRenames({ renameBaseline: null }), 'rename_shape');
});

test('rename_shape: the vector id names the entry issue', () => {
  const vectors = {
    ...GADGET_VECTORS,
    'v4-renames/1/core-gadget.3.3.json': GADGET_VECTORS['v4-renames/8902/core-gadget.3.3.json'],
    'v4-renames/1/core-gadget.4.0.json': GADGET_VECTORS['v4-renames/8902/core-gadget.4.0.json'],
  };
  assertOnly(runRenames({ renames: [gadgetRename({ vector: 'v4-renames/1/core-gadget' }), partRename], vectors }), 'rename_shape');
});

test('rename_site_3_3_invalid: the 3.3 site does not declare the old name', () => {
  const renames = [gadgetRename({ properties: { last_updated: 'updated_at', total_steps: 'step_count', nope: 'gone' } }), partRename];
  const errors = runRenames({ renames });
  assert.ok(errors.some(e => e.startsWith('rename_site_3_3_invalid:') && e.includes('nope')), errors.join('\n'));
});

test('rename_site_4_0_invalid: the old name is still declared without a 5.0.0 removal', () => {
  const schemas = structuredClone(GADGET_4_0);
  schemas['core/gadget.json'].properties.last_updated = { type: 'string' };
  assertOnly(runRenames({ schemas }), 'rename_site_4_0_invalid');
});

test('rename_site_4_0_invalid: the 4.0 site does not declare the new name', () => {
  const schemas = structuredClone(GADGET_4_0);
  delete schemas['core/part.json'].properties.min;
  assertOnly(runRenames({ schemas }), 'rename_site_4_0_invalid');
});

// Value respellings of the color enum, used by the many-to-one cases.
const colorRename = (overrides = {}) => ({
  issue: 8885,
  change: 'rename',
  site_3_3: 'enums/color.json#',
  site_4_0: 'enums/color.json#',
  values: { 'dark-red': 'DARK_RED' },
  vector: 'v4-renames/8885/color',
  ...overrides,
});
const COLOR_VECTORS = {
  'v4-renames/8885/color.3.3.json': ['dark-red'],
  'v4-renames/8885/color.4.0.json': ['DARK_RED'],
  'v4-renames/8885/swatch.3.3.json': ['dark-red'],
  'v4-renames/8885/swatch.4.0.json': ['DARK_RED'],
};
// A 3.3 bundle whose swatch carries its own copy of the color enum.
const SWATCH_3_3 = {
  ...GADGET_3_3,
  'core/swatch.json': { type: 'object', properties: { color: { type: 'string', enum: ['dark-red', 'blue'] } } },
};
const swatchRename = colorRename({ site_3_3: 'core/swatch.json#/properties/color', vector: 'v4-renames/8885/swatch' });

test('renames: several 3.3 sites may map to one 4.0 site', () => {
  assert.deepEqual(runRenames({ renames: [colorRename(), swatchRename], vectors: COLOR_VECTORS, baseline: SWATCH_3_3 }), []);
});

test('rename_duplicate: one old name at one site in two entries', () => {
  const again = { ...partRename, vector: 'v4-renames/8902/core-part' };
  assertOnly(runRenames({ renames: [gadgetRename(), partRename, again] }), 'rename_duplicate');
});

test('rename_duplicate: two entries give one old name different new names', () => {
  const schemas = { ...GADGET_4_0, 'enums/shade.json': { type: 'string', enum: ['CRIMSON'] } };
  const vectors = { ...COLOR_VECTORS, 'v4-renames/8885/shade.3.3.json': ['dark-red'], 'v4-renames/8885/shade.4.0.json': ['CRIMSON'] };
  const crimson = colorRename({ site_4_0: 'enums/shade.json#', values: { 'dark-red': 'CRIMSON' }, vector: 'v4-renames/8885/shade' });
  assertOnly(runRenames({ renames: [colorRename(), crimson], schemas, vectors }), 'rename_duplicate');
});

test('rename_duplicate: two old names at one 3.3 site get one new name', () => {
  const schemas = { ...GADGET_4_0, 'enums/color.json': { type: 'string', enum: ['DARK_RED'] } };
  const vectors = { ...COLOR_VECTORS, 'v4-renames/8885/blue.3.3.json': ['blue'], 'v4-renames/8885/blue.4.0.json': ['DARK_RED'] };
  const blue = colorRename({ values: { blue: 'DARK_RED' }, vector: 'v4-renames/8885/blue' });
  assertOnly(runRenames({ renames: [colorRename(), blue], schemas, vectors }), 'rename_duplicate');
});

test('rename_vector_missing: the 4.0 vector file is absent', () => {
  const vectors = { ...GADGET_VECTORS };
  delete vectors['v4-renames/8902/core-part.4.0.json'];
  assertOnly(runRenames({ vectors }), 'rename_vector_missing');
});

test('rename_vector_mismatch: the 4.0 vector is not the renamed 3.3 vector', () => {
  const vectors = { ...GADGET_VECTORS, 'v4-renames/8902/core-part.4.0.json': [{ min: 2 }] };
  assertOnly(runRenames({ vectors }), 'rename_vector_mismatch');
});
