const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { ensureBuiltSchemas, readBuiltSchema } = require('../scripts/built-schemas.cjs');

ensureBuiltSchemas();

const sourceSchema = JSON.parse(fs.readFileSync(
  path.join(__dirname, '../static/schemas/source/core/reporting-adjustment.json'),
  'utf8',
));

const adjustment = {
  reporting_adjustment_id: 'radj_media_buy_001',
  adjusts_reporting_revision_id: 'rrev_official_001',
  reason_code: 'source_correction',
  accounting_period: {
    start: '2026-12-01T00:00:00Z',
    end: '2027-01-01T00:00:00Z',
  },
  control_total_deltas: [
    { name: 'impressions', value: '6', value_type: 'integer', unit: 'impressions' },
    { name: 'spend', value: '3.00', value_type: 'decimal', unit: 'USD' },
  ],
  correction_observed_at: '2026-12-13T10:00:00Z',
  created_at: '2026-12-13T10:00:01Z',
};

const revision = {
  reporting_revision_id: 'rrev_official_001',
  media_buy_ids: ['mb_a', 'mb_b'],
  coverage: { package_ids: ['pkg_a', 'pkg_b'] },
};

const breakdown = [
  {
    media_buy_id: 'mb_a',
    package_id: 'pkg_a',
    control_total_deltas: [
      { name: 'impressions', value: '10', value_type: 'integer', unit: 'impressions' },
      { name: 'spend', value: '4.25', value_type: 'decimal', unit: 'USD' },
    ],
  },
  {
    media_buy_id: 'mb_b',
    package_id: 'pkg_b',
    control_total_deltas: [
      { name: 'impressions', value: '-4', value_type: 'integer', unit: 'impressions' },
      { name: 'spend', value: '-1.25', value_type: 'decimal', unit: 'USD' },
    ],
  },
];

function exactValue(value, places) {
  const negative = value.startsWith('-');
  const [integer, fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const scale = 10n ** BigInt(places);
  const amount = BigInt(integer) * scale + BigInt(fraction.padEnd(places, '0') || '0');
  return negative ? -amount : amount;
}

function validatesBreakdown(record, target, dimensions) {
  if (record.media_buy_deltas === undefined) return true;
  const top = new Map(record.control_total_deltas.map(total => [total.name, total]));
  const seen = new Set();
  const values = new Map();
  for (const buy of record.media_buy_deltas) {
    if (!target.media_buy_ids.includes(buy.media_buy_id)) return false;
    if (dimensions.includes('package_id') !== (buy.package_id !== undefined)) return false;
    if (buy.package_id !== undefined && !target.coverage.package_ids.includes(buy.package_id)) return false;
    const key = JSON.stringify([buy.media_buy_id, buy.package_id ?? null]);
    if (seen.has(key)) return false;
    seen.add(key);
    const names = new Set();
    for (const delta of buy.control_total_deltas) {
      const aggregate = top.get(delta.name);
      if (!aggregate || names.has(delta.name)) return false;
      if (aggregate.unit !== delta.unit || aggregate.value_type !== delta.value_type) return false;
      names.add(delta.name);
      const entries = values.get(delta.name) ?? [];
      entries.push(delta.value);
      values.set(delta.name, entries);
    }
  }
  for (const [name, aggregate] of top) {
    const entries = values.get(name);
    if (!entries?.length) return false;
    const places = Math.max(
      aggregate.value.split('.')[1]?.length ?? 0,
      ...entries.map(value => value.split('.')[1]?.length ?? 0),
    );
    if (entries.reduce((sum, value) => sum + exactValue(value, places), 0n) !== exactValue(aggregate.value, places)) return false;
  }
  return true;
}

describe('reporting adjustment media-buy breakdown', () => {
  it('defines an optional, bounded per-buy delta with the same control-total shape', () => {
    const property = sourceSchema.properties.media_buy_deltas;
    assert.equal(property.type, 'array');
    assert.equal(property.minItems, 1);
    assert.equal(property.items.properties.media_buy_id.$ref, '/schemas/core/reporting-coverage.json#/definitions/ReportingMediaBuyId');
    assert.equal(property.items.properties.package_id.$ref, '/schemas/core/reporting-coverage.json#/definitions/ReportingPackageId');
    assert.deepEqual(property.items.properties.control_total_deltas.items, { $ref: '/schemas/core/reporting-control-total.json' });
    assert.equal(sourceSchema.required.includes('media_buy_deltas'), false);
    assert.match(sourceSchema['x-adcp-validation'].media_buy_breakdown, /MUST.*media_buy_ids/);
    assert.match(sourceSchema['x-adcp-validation'].media_buy_breakdown, /sum exactly/);
  });

  it('accepts a valid exact sum and preserves an omitted breakdown', async () => {
    const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async ref => readBuiltSchema(ref) });
    addFormats(ajv);
    const validate = await ajv.compileAsync(readBuiltSchema('/schemas/core/reporting-adjustment.json'));
    const withBreakdown = { ...adjustment, media_buy_deltas: breakdown };
    assert.equal(validate(withBreakdown), true, JSON.stringify(validate.errors));
    assert.equal(validatesBreakdown(withBreakdown, revision, ['media_buy_id', 'package_id']), true);
    assert.equal(validate(adjustment), true, JSON.stringify(validate.errors));
    assert.equal(validatesBreakdown(adjustment, revision, ['media_buy_id', 'package_id']), true);
  });

  it('binds the optional breakdown into the canonical adjustment digest', async () => {
    const canonicalize = (await import('canonicalize')).default;
    const digest = record => crypto.createHash('sha256').update(canonicalize(record)).digest('hex');
    const withBreakdown = { ...adjustment, media_buy_deltas: breakdown };
    const withoutBreakdownDigest = digest(adjustment);
    const withBreakdownDigest = digest(withBreakdown);
    assert.notEqual(withBreakdownDigest, withoutBreakdownDigest);
    assert.equal(sourceSchema.properties.canonical_adjustment_sha256.description.includes('including media_buy_deltas when present'), true);
    const published = { ...withBreakdown, canonical_adjustment_sha256: withBreakdownDigest };
    const evidence = structuredClone(published);
    delete evidence.canonical_adjustment_sha256;
    assert.equal(digest(evidence), published.canonical_adjustment_sha256);
  });

  it('rejects a mismatched sum and an unknown buy', () => {
    const badSum = structuredClone({ ...adjustment, media_buy_deltas: breakdown });
    badSum.media_buy_deltas[1].control_total_deltas[1].value = '-1.24';
    assert.equal(validatesBreakdown(badSum, revision, ['media_buy_id', 'package_id']), false);

    const unknownBuy = structuredClone({ ...adjustment, media_buy_deltas: breakdown });
    unknownBuy.media_buy_deltas[1].media_buy_id = 'mb_unknown';
    assert.equal(validatesBreakdown(unknownBuy, revision, ['media_buy_id', 'package_id']), false);
  });

  it('rejects a package dimension absent from the pinned definition', () => {
    assert.equal(validatesBreakdown(
      { ...adjustment, media_buy_deltas: breakdown },
      revision,
      ['media_buy_id'],
    ), false);
  });

  it('rejects an unqualified buy delta when the pinned definition has a package dimension', () => {
    const packageRevision = {
      ...revision,
      media_buy_ids: ['mb_a'],
      coverage: { package_ids: ['pkg_a', 'pkg_b'] },
    };
    const unqualified = {
      ...adjustment,
      media_buy_deltas: [{ media_buy_id: 'mb_a', control_total_deltas: adjustment.control_total_deltas }],
    };
    assert.equal(validatesBreakdown(unqualified, packageRevision, ['media_buy_id', 'package_id']), false);
    const mixed = {
      ...adjustment,
      media_buy_deltas: [
        structuredClone(breakdown[0]),
        { media_buy_id: 'mb_a', control_total_deltas: structuredClone(breakdown[1].control_total_deltas) },
      ],
    };
    assert.equal(validatesBreakdown(mixed, packageRevision, ['media_buy_id', 'package_id']), false);
    assert.match(sourceSchema['x-adcp-validation'].media_buy_breakdown, /MUST carry package_id/);
  });

  it('accepts an exact package breakdown with every changed package listed', async () => {
    const packageRevision = {
      ...revision,
      media_buy_ids: ['mb_a'],
      coverage: { package_ids: ['pkg_a', 'pkg_b'] },
    };
    const complete = {
      ...adjustment,
      media_buy_deltas: [
        structuredClone(breakdown[0]),
        { ...structuredClone(breakdown[1]), media_buy_id: 'mb_a' },
      ],
    };
    const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async ref => readBuiltSchema(ref) });
    addFormats(ajv);
    const validate = await ajv.compileAsync(readBuiltSchema('/schemas/core/reporting-adjustment.json'));
    assert.equal(validate(complete), true, JSON.stringify(validate.errors));
    assert.equal(validatesBreakdown(complete, packageRevision, ['media_buy_id', 'package_id']), true);
  });

  it('accepts an unqualified buy delta when the pinned definition has no package dimension', () => {
    const buyOnly = {
      ...adjustment,
      media_buy_deltas: [{ media_buy_id: 'mb_a', control_total_deltas: adjustment.control_total_deltas }],
    };
    assert.equal(validatesBreakdown(buyOnly, revision, ['media_buy_id']), true);
  });

  it('rejects duplicate entries and units that differ from the aggregate', () => {
    const duplicate = { ...adjustment, media_buy_deltas: [...breakdown, structuredClone(breakdown[0])] };
    assert.equal(validatesBreakdown(duplicate, revision, ['media_buy_id', 'package_id']), false);

    const wrongUnit = structuredClone({ ...adjustment, media_buy_deltas: breakdown });
    wrongUnit.media_buy_deltas[0].control_total_deltas[1].unit = 'EUR';
    assert.equal(validatesBreakdown(wrongUnit, revision, ['media_buy_id', 'package_id']), false);
  });
});
