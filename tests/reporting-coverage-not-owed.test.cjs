const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { ensureBuiltSchemas, readBuiltSchema } = require('../scripts/built-schemas.cjs');
const fixture = require('../static/compliance/source/test-vectors/reporting-reconciliation/revision-coverage.json');

ensureBuiltSchemas();

async function validator(name) {
  const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async ref => readBuiltSchema(ref) });
  addFormats(ajv);
  return ajv.compileAsync(readBuiltSchema(`/schemas/core/reporting-${name}.json`));
}

const frozen = fixture.obligation_coverage;
const vectors = new Map(fixture.status_vectors.map(vector => [vector.id, vector]));

test('portable revision partitions retain the frozen scope and classify only owed IDs for status', async () => {
  const validate = await validator('coverage');
  assert.ok(validate(frozen), JSON.stringify(validate.errors));
  assert.equal(vectors.size, fixture.status_vectors.length);
  assert.deepEqual(new Set(fixture.status_vectors.map(v => v.expected_status)), new Set(readBuiltSchema('/schemas/core/reporting-coverage.json').properties.status.enum), 'the vectors cover every coverage status');
  for (const { id, partition, expected_status } of vectors.values()) {
    const coverage = { ...frozen, fully_covered_media_buy_ids: [], covered_package_ids: [], ...partition, status: expected_status };
    assert.ok(validate(coverage), `${id}: ${JSON.stringify(validate.errors)}`);
    const {
      fully_covered_media_buy_ids: full, partially_covered_media_buy_ids: partial,
      unsupported_media_buy_ids: unsupported, unknown_media_buy_ids: unknown,
      not_owed_media_buy_ids: exemptBuys = [], not_owed_package_ids: exemptPackages = [],
      covered_package_ids: covered, unsupported_package_ids: unsupportedPackages, unknown_package_ids: unknownPackages,
    } = coverage;
    assert.deepEqual([...full, ...partial, ...unsupported, ...unknown, ...exemptBuys].sort(), frozen.media_buy_ids, id);
    assert.deepEqual([...covered, ...unsupportedPackages, ...unknownPackages, ...exemptPackages].sort(), frozen.package_ids, id);
    for (const buy of exemptBuys) {
      assert.ok(fixture.packages_by_buy[buy].every(pkg => exemptPackages.includes(pkg)), id);
    }
    for (const buy of full) {
      assert.ok(fixture.packages_by_buy[buy].every(pkg => covered.includes(pkg) || exemptPackages.includes(pkg)), id);
    }
    const unknownCount = unknown.length + unknownPackages.length;
    const gaps = partial.length + unsupported.length + unsupportedPackages.length + unknownCount;
    const supported = full.length + partial.length + covered.length;
    const status = gaps === 0 ? 'full' : supported > 0 ? 'partial' : unknownCount > 0 ? 'unknown' : 'none';
    assert.equal(status, expected_status, id);
  }
});

test('consumer statements distinguish valid exemptions from an omitted buy or short package coverage', async () => {
  const validate = await validator('consumer-status');
  const canonicalize = (await import('canonicalize')).default;
  const outcomes = new Set();
  for (const { id, status_vector, reporting_rows, expected } of fixture.consumer_vectors) {
    const { partition } = vectors.get(status_vector);
    const represented = new Set(reporting_rows.map(row => row.media_buy_id));
    const missingBuy = frozen.media_buy_ids.some(buy =>
      !represented.has(buy) && !partition.not_owed_media_buy_ids?.includes(buy));
    const short = frozen.covered_package_ids.some(pkg =>
      !partition.covered_package_ids?.includes(pkg) && !partition.not_owed_package_ids?.includes(pkg));
    assert.equal(missingBuy, expected.mismatch_code === 'scope_media_buy_missing', id);
    assert.equal(short, expected.mismatch_code === 'coverage_short', id);
    assert.equal(expected.consumer_status, missingBuy || short ? 'content_mismatch' : 'received', id);
    outcomes.add(expected.mismatch_code ?? expected.consumer_status);

    const binding = { reporting_revision_id: id, reporting_rows, row_count: reporting_rows.length, control_totals: [] };
    const statement = {
      reporting_status_id: `consumer-status-${id}`,
      delivery_config_id: 'daily-package',
      delivery_config_version: 1,
      report_definition_id: 'daily-package-v1',
      period: fixture.period,
      reporting_obligation_id: 'daily-obligation',
      reporting_revision_id: id,
      observed_revision_content_sha256: createHash('sha256').update(canonicalize(binding)).digest('hex'),
      status_as_of: '2026-08-27T04:01:00Z',
      ...expected,
    };
    assert.ok(validate(statement), `${id}: ${JSON.stringify(validate.errors)}`);
    assert.equal(validate({ ...statement, consumer_status: missingBuy || short ? 'received' : 'content_mismatch' }), false, id);
  }
  assert.deepEqual(outcomes, new Set(['received', 'scope_media_buy_missing', 'coverage_short']));
});

test('both exemption lists enforce unique, bounded IDs and may be omitted', async () => {
  const validate = await validator('coverage');
  assert.ok(validate(frozen));
  for (const field of ['not_owed_media_buy_ids', 'not_owed_package_ids']) {
    for (const invalid of [['repeat', 'repeat'], [''], ['a'.repeat(501)], Array.from({ length: 1001 }, (_, i) => String(i))]) {
      assert.equal(validate({ ...frozen, [field]: invalid }), false, field);
    }
  }
});

test('snapshot restatement and the official classification policy remain explicit outside the content digest', () => {
  const revision = require('../static/schemas/source/core/reporting-revision.json');
  const { classification } = revision['x-adcp-validation'].verifier_constraints;
  assert.match(classification, /snapshot.*measured/);
  assert.match(classification, /official.*immutable/);
  assert.match(classification, /Neither revision_content_sha256 nor canonical_content_digest binds coverage/);
});
