/**
 * Contract test for the 3.3-beta fields withdrawn from the deprecated tasks (adcp#8501).
 *
 * 3.3 added nothing to the create_media_buy and update_media_buy compatibility tasks,
 * and 4.0 removes them. Each field below is still absent from the package readback they
 * shared and still lives on the live tasks named beside it.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const yaml = require('js-yaml');

const ROOT = path.join(__dirname, '..');
const SCHEMAS = path.join(ROOT, 'static/schemas/source');
const readSchema = (relative) => JSON.parse(fs.readFileSync(path.join(SCHEMAS, relative), 'utf8'));
const readDoc = (relative) => fs.readFileSync(path.join(ROOT, 'docs', relative), 'utf8');

// True when any `properties` object in the schema declares `name` (prose mentions don't count).
function declares(node, name) {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((child) => declares(child, name));
  if (node.properties && typeof node.properties === 'object' && Object.hasOwn(node.properties, name)) return true;
  return Object.values(node).some((child) => declares(child, name));
}

const absent = (files, field) => {
  for (const file of files) {
    assert.equal(declares(readSchema(file), field), false, `${file} declares ${field}`);
  }
};
const present = (file, pick, field) => {
  assert.ok(pick(readSchema(file)).properties[field], `${file} keeps ${field}`);
};

test('lineage stays on the live tasks and readback', () => {
  for (const file of ['media-buy/buy-products-request.json', 'media-buy/accept-proposal-request.json', 'core/media-buy.json']) {
    for (const field of ['predecessor_media_buy_id', 'lineage_reason']) present(file, (s) => s, field);
  }
  const item = readSchema('media-buy/get-media-buys-response.json').properties.media_buys.items;
  for (const field of ['predecessor_media_buy_id', 'lineage_reason']) assert.ok(item.properties[field], field);
  assert.ok(readSchema('media-buy/get-media-buys-request.json').properties.predecessor_media_buy_id, 'get_media_buys filter');
});

test('signing_profile stays on the live webhook configs', () => {
  // The notification-config copies are a separate #8501 decision, so they are not asserted here.
  for (const file of [
    'core/push-notification-config.json',
    'core/reporting-webhook.json',
  ]) {
    present(file, (s) => s, 'signing_profile');
  }
});

test('start_requires_all_creatives_approved stays off the package readback and on control and readback', () => {
  const field = 'start_requires_all_creatives_approved';
  absent(['core/package.json'], field);
  present('media-buy/package-control.json', (s) => s, field);
  const readback = readSchema('media-buy/get-media-buys-response.json').properties.media_buys.items.properties.packages.items;
  assert.ok(readback.properties[field], 'get_media_buys package readback');
  assert.ok(readSchema('core/media-buy-features.json').properties.creative_start_policy, 'creative_start_policy feature');
  assert.ok(readSchema('core/media-buy-available-action-id.json').enumMetadata.update_creative_start_policy);
});

test('target_audiences is off the package readback', () => {
  absent(['core/package.json'], 'target_audiences');
});

test('audience evidence targets have no 3.3 wire form, and their orphaned schemas are gone', () => {
  for (const file of ['core/audience-evidence-target.json', 'enums/audience-evidence-relationship.json']) {
    assert.equal(fs.existsSync(path.join(SCHEMAS, file)), false, `${file} is withdrawn`);
  }
  const index = fs.readFileSync(path.join(SCHEMAS, 'index.json'), 'utf8');
  assert.equal(index.includes('audience-evidence-target.json'), false);
  assert.equal(index.includes('audience-evidence-relationship.json'), false);
  assert.doesNotMatch(readDoc('reference/experimental-status.mdx'), /^\| `media_buy\.audience_evidence_targets` \|/m);
  // The stable inline relationship enums on audience evidence stay.
  for (const file of ['core/audience-evidence.json', 'core/canonical-audience-evidence.json']) {
    assert.deepEqual(readSchema(file).properties.relationship.enum, ['composition', 'index', 'reach_estimate'], file);
  }
  // The 4.0 check keeps its id but no longer keys off the retired feature id.
  const registry = yaml.load(fs.readFileSync(
    path.join(ROOT, 'static/compliance/source/universal/v4-compatibility.yaml'), 'utf8'));
  const check = registry.checks.find((entry) => entry.id === 'purchase_target_audiences_required_in_4_0');
  assert.ok(check);
  assert.equal(String(check.detection).includes('audience_evidence_targets'), false);
});

test('assignment trackers and landing page are off the package assignment row and stay on sync and readback', () => {
  const row = readSchema('core/creative-assignment.json');
  assert.equal(row.properties.trackers, undefined);
  assert.equal(row.properties.landing_page_url, undefined);
  assert.equal(readSchema('core/package.json').properties.creative_assignments.items.$ref, '/schemas/core/creative-assignment.json');
  const assign = readSchema('creative/sync-creatives-request.json').properties.assignment_operations.items.oneOf
    .find((variant) => variant.properties.operation.const === 'assign');
  assert.ok(assign.properties.trackers && assign.properties.landing_page_url, 'sync_creatives assign operation');
  const listed = readSchema('creative/list-creatives-response.json').properties.creatives.items.properties.assignments.properties.assigned_packages.items;
  const bought = readSchema('media-buy/get-media-buys-response.json').properties.media_buys.items.properties.packages.items.properties.creative_approvals.items;
  for (const [name, readback] of [['list_creatives', listed], ['get_media_buys', bought]]) {
    assert.ok(readback.properties.trackers && readback.properties.landing_page_url, `${name} readback`);
  }
});

test('billing_measurement.counting_mechanisms is gone everywhere, and the enum stays for provenance', () => {
  absent(['core/measurement-terms.json', 'core/product.json', 'core/package.json'], 'counting_mechanisms');
  assert.equal(readSchema('core/measurement-terms.json').properties.billing_measurement.properties.counting_mechanisms, undefined);
  assert.ok(fs.existsSync(path.join(SCHEMAS, 'enums/collection-mechanism.json')));
  assert.equal(
    readSchema('core/vendor-metric-provenance.json').properties.mechanisms.items.$ref,
    '/schemas/enums/collection-mechanism.json',
  );
});

test('the 4.0 registry still carries the withdrawn designs', () => {
  const registry = yaml.load(fs.readFileSync(
    path.join(ROOT, 'static/compliance/source/universal/v4-compatibility.yaml'), 'utf8'));
  for (const id of ['purchase_target_audiences_required_in_4_0', 'canonical_counting_mechanisms_required_in_4_0']) {
    assert.ok(registry.checks.find((entry) => entry.id === id), `${id} is registered`);
  }
});
