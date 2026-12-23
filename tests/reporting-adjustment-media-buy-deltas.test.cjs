const crypto = require('node:crypto');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { ensureBuiltSchemas, readBuiltSchema } = require('../scripts/built-schemas.cjs');

ensureBuiltSchemas();

const { adjustment, booking_pairs, coverage, metrics, vectors } =
  require('../static/compliance/source/test-vectors/reporting-adjustment-media-buy-deltas/vectors.json');

function exactValue(value, places) {
  const negative = value.startsWith('-');
  const [integer, fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const scale = 10n ** BigInt(places);
  const amount = BigInt(integer) * scale + BigInt(fraction.padEnd(places, '0') || '0');
  return negative ? -amount : amount;
}

// Reference receiver with independent booking evidence. Only the producer
// can establish completeness when omitted changes would cancel out.
function validatesBreakdown(record, dimensions) {
  if (!record.media_buy_deltas) return true;
  const top = new Map(record.control_total_deltas.map(total => [total.name, total]));
  const packages = dimensions.includes('package_id');
  const seen = new Set();
  const values = new Map();
  for (const entry of record.media_buy_deltas) {
    const { media_buy_id: buy, package_id: pkg } = entry;
    if (!coverage.fully_covered_media_buy_ids.includes(buy) &&
        !coverage.partially_covered_media_buy_ids.includes(buy)) return false;
    if (packages !== (pkg !== undefined)) return false;
    if (packages && (!coverage.covered_package_ids.includes(pkg) ||
        !booking_pairs.some(pair => pair.media_buy_id === buy && pair.package_id === pkg))) return false;
    const key = packages ? pkg : buy;
    if (seen.has(key)) return false;
    seen.add(key);
    const names = new Set();
    for (const delta of entry.control_total_deltas) {
      const aggregate = top.get(delta.name);
      if (!aggregate || names.has(delta.name) || !isAdditive(delta.name)) return false;
      if (aggregate.unit !== delta.unit || aggregate.value_type !== delta.value_type) return false;
      if (exactValue(delta.value, fractionLength(delta.value)) === 0n) return false;
      names.add(delta.name);
      const entries = values.get(delta.name) ?? [];
      entries.push(delta.value);
      values.set(delta.name, entries);
    }
  }
  for (const [name, aggregate] of top) {
    if (!isAdditive(name)) continue;
    const entries = values.get(name) ?? [];
    const places = Math.max(fractionLength(aggregate.value), ...entries.map(fractionLength));
    const sum = entries.reduce((total, value) => total + exactValue(value, places), 0n);
    if (sum !== exactValue(aggregate.value, places)) return false;
  }
  return true;
}

function fractionLength(value) {
  return value.split('.')[1]?.length ?? 0;
}

function isAdditive(name) {
  return metrics.some(metric => metric.name === name && ['sum', 'count'].includes(metric.aggregation));
}

function wireRecord({ control_total_deltas, media_buy_deltas }) {
  const record = { ...adjustment, control_total_deltas };
  if (media_buy_deltas) record.media_buy_deltas = media_buy_deltas;
  return record;
}

describe('reporting adjustment media-buy breakdown', async () => {
  const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async ref => readBuiltSchema(ref) });
  addFormats(ajv);
  const schema = readBuiltSchema('/schemas/core/reporting-adjustment.json');
  const validate = await ajv.compileAsync(schema);
  const scope = readBuiltSchema('/schemas/core/reporting-coverage.json');
  const validateCoverage = ajv.getSchema(scope.$id) ?? await ajv.compileAsync(scope);

  it('fits every covered package or buy within the breakdown limit', () => {
    assert.equal(validateCoverage(coverage), true, JSON.stringify(validateCoverage.errors));
    for (const field of ['covered_package_ids', 'media_buy_ids']) {
      assert.equal(schema.properties.media_buy_deltas.maxItems, scope.properties[field].maxItems);
    }
  });

  // Follow $ref from a site to the ID it declares, so the comparison holds
  // whether an ID is stated inline, as a local definition, or as a named schema
  // (including a document that only composes another with a one-member allOf).
  function resolveId(document, node) {
    const resolved = {};
    for (let current = node, base = document; current; ) {
      for (const key of ['type', 'minLength', 'maxLength', 'x-entity']) {
        if (resolved[key] === undefined && current[key] !== undefined) resolved[key] = current[key];
      }
      const ref = current.$ref ?? (current.allOf?.length === 1 ? current.allOf[0].$ref : undefined);
      if (!ref) break;
      const [file, pointer = ''] = ref.split('#');
      if (file) base = readBuiltSchema(file);
      current = pointer.split('/').filter(Boolean).reduce((value, part) => value[part], base);
    }
    return resolved;
  }

  it('uses the coverage ID bounds and entity types', () => {
    const ids = schema.properties.media_buy_deltas.items.properties;
    for (const [field, coverageField] of [['media_buy_id', 'media_buy_ids'], ['package_id', 'covered_package_ids']]) {
      const id = resolveId(schema, ids[field]);
      const coverageId = resolveId(scope, scope.properties[coverageField].items);
      assert.ok(id['x-entity'], `${field} names its entity`);
      for (const key of ['type', 'minLength', 'maxLength', 'x-entity']) {
        assert.equal(id[key], coverageId[key], `${field} ${key}`);
      }
    }
  });

  for (const vector of vectors) {
    it(vector.id, () => {
      const record = wireRecord(vector);
      const valid = validate(record);
      assert.equal(valid, vector.expected !== 'invalid_schema', JSON.stringify(validate.errors));
      if (valid) assert.equal(validatesBreakdown(record, vector.dimensions), vector.expected === 'valid');
    });
  }

  it('binds the breakdown into the canonical adjustment digest', async () => {
    const canonicalize = (await import('canonicalize')).default;
    const digest = record => crypto.createHash('sha256').update(canonicalize(record)).digest('hex');
    const vector = vectors.find(item => item.id === 'partial_mixed_metrics');
    const published = { ...wireRecord(vector), canonical_adjustment_sha256: vector.expected_canonical_adjustment_sha256 };
    assert.equal(validate(published), true);
    const { canonical_adjustment_sha256, ...unsigned } = published;
    assert.equal(digest(unsigned), canonical_adjustment_sha256);
    delete unsigned.media_buy_deltas;
    assert.equal(validate(unsigned), true);
    assert.notEqual(digest(unsigned), canonical_adjustment_sha256);
  });
});
