const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { ensureBuiltSchemas, readBuiltSchema } = require('../scripts/built-schemas.cjs');

ensureBuiltSchemas();

const sourceRoot = path.join(__dirname, '..', 'static', 'schemas', 'source', 'core');
const coverageSource = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'reporting-coverage.json'), 'utf8'));
const obligationSource = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'reporting-obligation.json'), 'utf8'));
const revisionSource = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'reporting-revision.json'), 'utf8'));

async function coverageValidator() {
  const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async ref => readBuiltSchema(ref) });
  addFormats(ajv);
  return ajv.compileAsync(readBuiltSchema('/schemas/core/reporting-coverage.json'));
}

function coverage(overrides = {}) {
  return {
    status: 'full',
    evaluated_at: '2026-12-14T00:00:00Z',
    media_buy_ids: ['mb_ended', 'mb_live'],
    fully_covered_media_buy_ids: ['mb_live'],
    partially_covered_media_buy_ids: [],
    unsupported_media_buy_ids: [],
    unknown_media_buy_ids: [],
    not_owed_media_buy_ids: ['mb_ended'],
    package_ids: ['pkg_ended', 'pkg_live'],
    covered_package_ids: ['pkg_live'],
    unsupported_package_ids: [],
    unknown_package_ids: [],
    not_owed_package_ids: ['pkg_ended'],
    limitations: [],
    ...overrides,
  };
}

function hasExactPartition(value) {
  const buys = [
    value.fully_covered_media_buy_ids,
    value.partially_covered_media_buy_ids,
    value.unsupported_media_buy_ids,
    value.unknown_media_buy_ids,
    value.not_owed_media_buy_ids ?? [],
  ].flat();
  const packages = [
    value.covered_package_ids,
    value.unsupported_package_ids,
    value.unknown_package_ids,
    value.not_owed_package_ids ?? [],
  ].flat();
  return buys.length === value.media_buy_ids.length &&
    new Set(buys).size === buys.length && buys.every(id => value.media_buy_ids.includes(id)) &&
    packages.length === value.package_ids.length &&
    new Set(packages).size === packages.length && packages.every(id => value.package_ids.includes(id));
}

test('classifies a frozen out-of-flight buy and package without calling them measured zero', async () => {
  const validate = await coverageValidator();
  assert.equal(validate(coverage()), true, JSON.stringify(validate.errors));
  assert.ok(coverageSource.properties.not_owed_media_buy_ids);
  assert.ok(coverageSource.properties.not_owed_package_ids);
  assert.match(coverageSource['x-adcp-validation'].partition, /not_owed_media_buy_ids/);
  assert.match(coverageSource['x-adcp-validation'].partition, /not_owed_package_ids/);
  assert.match(coverageSource['x-adcp-validation'].status, /not owed/);
  assert.match(coverageSource['x-adcp-validation'].status, /partial.*not owed item/);
  assert.match(coverageSource['x-adcp-validation'].aggregation, /no row.*measured zero.*control total/i);
});

test('keeps not-owed classifications bounded and distinct from measured coverage', async () => {
  const validate = await coverageValidator();
  assert.equal(hasExactPartition(coverage()), true);
  assert.equal(hasExactPartition(coverage({ not_owed_media_buy_ids: ['mb_elsewhere'] })), false);
  assert.equal(hasExactPartition(coverage({ not_owed_package_ids: ['pkg_elsewhere'] })), false);
  assert.equal(hasExactPartition(coverage({ not_owed_media_buy_ids: ['mb_live'] })), false);
  assert.equal(validate(coverage({ not_owed_media_buy_ids: ['mb_ended', 'mb_ended'] })), false);
  assert.match(coverageSource['x-adcp-validation'].partition, /pairwise disjoint/);
  assert.match(coverageSource['x-adcp-validation'].partition, /union MUST equal/);
});

test('a later snapshot may measure not-owed scope but Official pins its classification', () => {
  assert.match(obligationSource.properties.media_buy_ids.description, /outside.*flight/i);
  assert.match(obligationSource.properties.media_buy_ids.description, /frozen/i);
  assert.match(revisionSource['x-adcp-validation'].coverage, /snapshot.*measured/i);
  assert.match(revisionSource['x-adcp-validation'].coverage, /official.*immutable/i);
});
