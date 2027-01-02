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

async function exactCoverageValidator() {
  const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async ref => readBuiltSchema(ref) });
  addFormats(ajv);
  return ajv.compileAsync(readBuiltSchema('/schemas/media-buy/get-reporting-status-response.json'));
}

const frozen = fixture.obligation_coverage;
const vectors = new Map(fixture.status_vectors.map(vector => [vector.id, vector]));

test('portable revision partitions retain the frozen scope and classify only owed IDs for status', async () => {
  const validate = await validator('coverage');
  assert.ok(validate(frozen), JSON.stringify(validate.errors));
  assert.equal(vectors.size, fixture.status_vectors.length);
  assert.deepEqual(new Set(fixture.status_vectors.map(v => v.expected_status)), new Set(['full', 'partial', 'none', 'unknown']));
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

test('revision-only not-owed IDs remain in exact page partitions and are excluded from status', async () => {
  const validate = await exactCoverageValidator();
  const base = {
    status: 'completed',
    view: 'coverage',
    account_id: 'acc_not_owed',
    ledger_snapshot_id: 'ledger_not_owed',
    ledger_as_of: '2027-01-01T12:00:00Z',
    selection: { reporting_revision_id: 'rrv_not_owed' },
    resolved_delivery_config_generations: [{
      delivery_config_id: 'daily-package',
      delivery_config_version: 1,
      feed_purpose: 'analytics',
    }],
    coverage_owner: { kind: 'revision', reporting_revision_id: 'rrv_not_owed' },
    evaluated_at: '2027-01-01T00:00:00Z',
    walk_expires_at: '2027-01-01T12:15:00Z',
  };
  const pages = [
    {
      ...base,
      page_index: 0,
      page: {
        media_buy_ids: ['mb_covered'],
        fully_covered_media_buy_ids: ['mb_covered'],
        partially_covered_media_buy_ids: [],
        unsupported_media_buy_ids: [],
        unknown_media_buy_ids: [],
        package_ids: ['pkg_covered'],
        covered_package_ids: ['pkg_covered'],
        unsupported_package_ids: [],
        unknown_package_ids: [],
        limitations: [],
      },
      final: false,
      next_coverage_cursor: 'not-owed-page-1',
    },
    {
      ...base,
      page_index: 1,
      page: {
        media_buy_ids: ['mb_not_owed'],
        fully_covered_media_buy_ids: [],
        partially_covered_media_buy_ids: [],
        unsupported_media_buy_ids: [],
        unknown_media_buy_ids: [],
        not_owed_media_buy_ids: ['mb_not_owed'],
        package_ids: ['pkg_not_owed'],
        covered_package_ids: [],
        unsupported_package_ids: [],
        unknown_package_ids: [],
        not_owed_package_ids: ['pkg_not_owed'],
        limitations: [],
      },
      final: true,
      full_scope: {
        status: 'full',
        media_buy_count: 2,
        package_count: 2,
        limitation_count: 0,
        limitation_fragment_count: 0,
      },
    },
  ];
  for (const page of pages) assert.equal(validate(page), true, JSON.stringify(validate.errors));
  const buyPartition = pages.flatMap(page => [
    ...page.page.fully_covered_media_buy_ids,
    ...page.page.partially_covered_media_buy_ids,
    ...page.page.unsupported_media_buy_ids,
    ...page.page.unknown_media_buy_ids,
    ...(page.page.not_owed_media_buy_ids ?? []),
  ]);
  const packagePartition = pages.flatMap(page => [
    ...page.page.covered_package_ids,
    ...page.page.unsupported_package_ids,
    ...page.page.unknown_package_ids,
    ...(page.page.not_owed_package_ids ?? []),
  ]);
  assert.deepEqual(buyPartition, ['mb_covered', 'mb_not_owed']);
  assert.deepEqual(packagePartition, ['pkg_covered', 'pkg_not_owed']);
  assert.equal(pages.at(-1).full_scope.status, 'full');
});
