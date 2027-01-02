#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveSchema } = require('./helpers/named-scalar-schemas.cjs');

const SOURCE_DIR = path.join(__dirname, '../static/schemas/source');

function findJsonFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return findJsonFiles(fullPath);
    return entry.name.endsWith('.json') ? [fullPath] : [];
  });
}

function walk(value, pointer, visit) {
  if (value === null || typeof value !== 'object') return;
  visit(value, pointer);
  for (const [key, child] of Object.entries(value)) {
    const escaped = key.replaceAll('~', '~0').replaceAll('/', '~1');
    walk(child, `${pointer}/${escaped}`, visit);
  }
}

function explicitlyDeclaresDeprecation(description) {
  return (
    /^(?:\*\*)?deprecated\b/i.test(description) ||
    /^legacy named-format\b/i.test(description) ||
    /^legacy shorthand\b/i.test(description) ||
    /^legacy alias\b/i.test(description) ||
    /^legacy or provider-specific\b/i.test(description) ||
    /^legacy\b[\s\S]*\b(?:is|are|both are) deprecated\b/i.test(description) ||
    /\. Deprecated(?:\s+in|\s*;|\s*—|\s*:)/i.test(description)
  );
}

test('explicitly deprecated schema nodes carry deprecated: true', () => {
  const missing = [];

  for (const file of findJsonFiles(SOURCE_DIR)) {
    const schema = JSON.parse(fs.readFileSync(file, 'utf8'));
    walk(schema, '', (node, pointer) => {
      // Example payloads are instance data, not schema nodes.
      if (pointer.includes('/examples/')) return;
      if (
        typeof node.description === 'string' &&
        explicitlyDeclaresDeprecation(node.description.trim()) &&
        node.deprecated !== true
      ) {
        missing.push(`${path.relative(SOURCE_DIR, file)}#${pointer || '/'}`);
      }
    });
  }

  assert.deepEqual(missing, [], `Missing deprecated: true annotations:\n${missing.join('\n')}`);
});

test('deprecated nodes scheduled for 4.0 removal carry x-removed-in: 4.0.0', () => {
  const missing = [];
  const unscheduled = [];

  for (const file of findJsonFiles(SOURCE_DIR)) {
    if (path.basename(file) === 'index.json') continue;
    const schema = JSON.parse(fs.readFileSync(file, 'utf8'));
    walk(schema, '', (node, pointer) => {
      if (pointer.includes('/examples/')) return;
      const site = `${path.relative(SOURCE_DIR, file).split(path.sep).join('/')}#${pointer}`;
      const description = typeof node.description === 'string' ? node.description : '';
      const saysRemovedIn4 = /\bremoved (?:in|at) (?:AdCP )?4\.0\b/i.test(description);
      if (node.deprecated === true && saysRemovedIn4 && node['x-removed-in'] !== '4.0.0') {
        missing.push(site);
      }
      if (node['x-removed-in'] !== undefined && node.deprecated !== true) unscheduled.push(site);
    });
  }

  assert.deepEqual(
    missing,
    [],
    'Deprecated nodes described as removed in 4.0 must carry "x-removed-in": "4.0.0" ' +
      `and be listed in static/compliance/source/universal/v4-compatibility.yaml:\n${missing.join('\n')}`,
  );
  assert.deepEqual(unscheduled, [], `x-removed-in requires deprecated: true:\n${unscheduled.join('\n')}`);
});

test('codegen-facing schema titles remain stable', () => {
  const expectations = [
    ['core/geo-metro.json', ['title'], 'Geo Metro'],
    ['core/negative-keyword.json', ['title'], 'Negative Keyword'],
    ['core/creative-asset.json', ['oneOf', 0, 'title'], 'v1 creative (named-format reference)'],
    ['core/creative-asset.json', ['oneOf', 1, 'title'], 'v2 creative (canonical format kind)'],
    ['core/creative-manifest.json', ['oneOf', 0, 'title'], 'Named-format manifest'],
    ['core/creative-manifest.json', ['oneOf', 1, 'title'], 'Canonical-format manifest'],
    ['creative/list-creatives-response.json', ['properties', 'creatives', 'items', 'oneOf', 0, 'title'], 'Listed creative (named-format reference)'],
    ['creative/list-creatives-response.json', ['properties', 'creatives', 'items', 'oneOf', 1, 'title'], 'Listed creative (canonical format kind)'],
  ];

  for (const [relativePath, segments, expected] of expectations) {
    let value = JSON.parse(fs.readFileSync(path.join(SOURCE_DIR, relativePath), 'utf8'));
    for (const segment of segments) value = value[segment];
    assert.equal(value, expected, `${relativePath}#/${segments.join('/')}`);
  }

  // 4.0 removes format_ids (#7629), so core/product.json no longer splits into
  // a named-format and a canonical-format branch: format_options is required.
  const product = JSON.parse(fs.readFileSync(path.join(SOURCE_DIR, 'core/product.json'), 'utf8'));
  assert.equal(product.anyOf, undefined, 'core/product.json has no format branches in 4.0');
  assert.ok(product.required.includes('format_options'), 'core/product.json requires format_options');
});

test('lifecycle status is metadata, not part of generated type names', () => {
  const offenders = [];

  for (const file of findJsonFiles(SOURCE_DIR)) {
    const schema = JSON.parse(fs.readFileSync(file, 'utf8'));
    walk(schema, '', (node, pointer) => {
      if (typeof node.title === 'string' && /(?:deprecated|legacy)/i.test(node.title)) {
        offenders.push(`${path.relative(SOURCE_DIR, file)}#${pointer || '/'}: ${node.title}`);
      }
    });
  }

  assert.deepEqual(offenders, [], `Lifecycle markers belong in metadata, not titles:\n${offenders.join('\n')}`);
});

// #7629: 4.0 removes the exact plural format_ids. The registry-event agent
// profile keeps it for now: AAO serves that change feed without version
// negotiation (see the v4-compatibility registry).
const FORMAT_IDS_REMOVED_PARENTS = [
  ['brand/acquire-rights-request.json', '/properties/campaign'],
  ['core/creative-filters.json', ''],
  ['core/product-filters.json', ''],
  ['creative/list-creative-formats-request.json', ''],
  ['media-buy/list-creative-formats-request.json', ''],
  ['media-buy/package-request.json', ''],
  ['core/package.json', ''],
  ['core/placement.json', ''],
  ['media-buy/acceptance-policy-requirement.json', '/oneOf/13'],
  ['media-buy/get-media-buys-response.json', '/properties/media_buys/items/properties/packages/items'],
  ['trusted-match/available-package.json', ''],
  ['core/product.json', ''],
];

function readSource(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(SOURCE_DIR, relativePath), 'utf8'));
}

function nodeAt(document, pointer) {
  return pointer
    .split('/')
    .slice(1)
    .map(segment => segment.replaceAll('~1', '/').replaceAll('~0', '~'))
    .reduce((node, segment) => node[segment], document);
}

test('4.0 removes the exact plural format_ids and requires format_options on products (#7629)', async () => {
  for (const [file, pointer] of FORMAT_IDS_REMOVED_PARENTS) {
    const parent = nodeAt(readSource(file), pointer);
    assert.ok(parent.properties, `${file}#${pointer} still declares properties`);
    assert.equal(parent.properties.format_ids, undefined, `${file}#${pointer}/properties/format_ids is removed in 4.0`);
    assert.notEqual(parent.additionalProperties, false, `${file}#${pointer} stays open, so a 3.x peer's format_ids is ignored`);
  }
  const feedProfile = readSource('core/registry-event.json').$defs.agentProfilePayload.properties.format_ids;
  assert.equal(feedProfile['x-removed-in'], '4.0.0', 'the registry change feed keeps its marked agent-profile format_ids');

  const Ajv = require('ajv');
  const addFormats = require('ajv-formats');
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    loadSchema: async uri => readSource(uri.replace(/^\/schemas\//, '')),
  });
  addFormats(ajv);
  const validateProduct = await ajv.compileAsync(readSource('core/product.json'));
  const product = {
    product_id: 'homepage_mrec',
    name: 'Homepage MREC',
    description: 'Medium rectangle on the homepage.',
    publisher_properties: [{ publisher_domain: 'publisher.example', selection_type: 'all' }],
    delivery_type: 'non_guaranteed',
    pricing_options: [{ pricing_option_id: 'cpm', pricing_model: 'cpm', currency: 'USD', floor_price: 2 }],
    reporting_capabilities: {
      available_reporting_frequencies: ['daily'],
      expected_delay_minutes: 60,
      timezone: 'UTC',
      supports_webhooks: false,
      available_metrics: ['impressions'],
      date_range_support: 'date_range',
    },
  };
  const formatOptions = [{ format_kind: 'image', params: { width: 300, height: 250 } }];
  const formatIds = [{ agent_url: 'https://creative.adcontextprotocol.org', id: 'display_300x250_image' }];

  assert.equal(validateProduct({ ...product, format_options: formatOptions }), true, JSON.stringify(validateProduct.errors));
  assert.equal(validateProduct({ ...product, format_ids: formatIds }), false, 'a product with format_ids alone is rejected');
  assert.ok(
    validateProduct.errors.some(error => error.keyword === 'required' && error.params.missingProperty === 'format_options'),
    JSON.stringify(validateProduct.errors),
  );
  assert.equal(
    validateProduct({ ...product, format_options: formatOptions, format_ids: formatIds }),
    true,
    'a 3.x dual-emitting product still validates: the product is open, so 4.0 ignores its format_ids',
  );
});

test('format_ids is deprecated in 3.2 and removed in 4.0 everywhere', () => {
  const offenders = [];

  for (const file of findJsonFiles(SOURCE_DIR)) {
    const schema = JSON.parse(fs.readFileSync(file, 'utf8'));
    walk(schema, '', (node, pointer) => {
      if (pointer.includes('/examples/')) return;
      const formatIds = node.properties?.format_ids;
      if (formatIds === null || typeof formatIds !== 'object') return;

      const description = formatIds.description || '';
      if (
        formatIds.deprecated !== true ||
        !/deprecated in AdCP 3\.2/i.test(description) ||
        !/removed in AdCP 4\.0/i.test(description)
      ) {
        offenders.push(`${path.relative(SOURCE_DIR, file)}#${pointer || '/'}/properties/format_ids`);
      }
    });
  }

  assert.deepEqual(
    offenders,
    [],
    `Every format_ids field must be deprecated in 3.2 and scheduled for 4.0 removal:\n${offenders.join('\n')}`,
  );
});

test('4.0 removes cross-buy totals and report-wide currency from delivery reporting (#8379)', () => {
  const response = JSON.parse(fs.readFileSync(
    path.join(SOURCE_DIR, 'media-buy/get-media-buy-delivery-response.json'),
    'utf8',
  ));
  const webhook = JSON.parse(fs.readFileSync(
    path.join(SOURCE_DIR, 'media-buy/media-buy-delivery-webhook-result.json'),
    'utf8',
  ));

  assert.equal(response.properties.aggregated_totals, undefined);
  assert.equal(response.properties.currency, undefined);
  assert.equal(webhook.properties.currency, undefined);

  // Both surfaces reference one delivery row definition, so their rows cannot drift.
  assert.equal(response.properties.media_buy_deliveries.items.$ref, '/schemas/core/media-buy-delivery.json');
  assert.equal(webhook.properties.media_buy_deliveries.items.$ref, response.properties.media_buy_deliveries.items.$ref);
  const responseMetricValue = resolveSchema(response.properties.media_buy_deliveries.items)
    .properties.by_package.items.allOf[1].properties.metric_values.items;
  const webhookMetricValue = resolveSchema(webhook.properties.media_buy_deliveries.items)
    .properties.by_package.items.allOf[1].properties.metric_values.items;
  assert.equal(
    responseMetricValue.$ref,
    '/schemas/core/package-delivery-metric-value.json',
  );
  assert.equal(webhookMetricValue.$ref, responseMetricValue.$ref);

  for (const schema of [response, webhook]) {
    assert.equal(schema.required.includes('currency'), false);
    const row = resolveSchema(schema.properties.media_buy_deliveries.items);
    const rowCurrency = row.properties.currency;
    assert.equal(rowCurrency.$ref, '/schemas/core/currency-code.json');
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(__dirname, '../static/schemas/source/core/currency-code.json'), 'utf8')).type,
      'string',
    );
    assert.match(rowCurrency.description, /does not perform currency conversion/i);
    assert.match(rowCurrency.description, /mixed-currency buy/i);

    assert.equal(resolveSchema(row.properties.totals).allOf[1].required?.includes('spend') ?? false, false);
    const packageProperties = row.properties.by_package.items.allOf[1].properties;
    assert.equal(packageProperties.metric_values.items.$ref, responseMetricValue.$ref);
    assert.match(packageProperties.currency.description, /MUST equal it/);
    assert.match(
      schema['x-adcp-validation'].verifier_constraints.row_currency_consistency,
      /MUST equal/,
    );
    assert.match(
      schema['x-adcp-validation'].verifier_constraints.mixed_currency_row,
      /MUST be omitted/,
    );
    assert.equal(schema['x-adcp-validation'].verifier_constraints.legacy_currency_consistency, undefined);
  }
});
