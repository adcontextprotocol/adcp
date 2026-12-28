/**
 * Contract test for the removal of the 3.x compatibility tasks in 4.0
 * (adcp#8757): get_products, create_media_buy, update_media_buy and both
 * list_creative_formats.
 *
 * The removed task schemas were arms of shared unions (async response data,
 * task status, webhook payload). These tests fail if a removed schema or task
 * name returns, and if a shared schema stops validating a surviving task.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Ajv = require('ajv').default;
const addFormats = require('ajv-formats');

const SCHEMAS = path.join(__dirname, '..', 'static/schemas/source');
const read = (relative) => JSON.parse(fs.readFileSync(path.join(SCHEMAS, relative), 'utf8'));
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (
  entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]
));
const SCHEMA_FILES = walk(SCHEMAS).filter((file) => file.endsWith('.json'));

const ajv = new Ajv({ strict: false, allErrors: true });
addFormats(ajv);
for (const file of SCHEMA_FILES) {
  const schema = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (schema.$id && !ajv.getSchema(schema.$id)) ajv.addSchema(schema);
}
const validator = (ref) => ajv.getSchema(`/schemas/${ref}`);

const REMOVED_TASKS = ['get_products', 'create_media_buy', 'update_media_buy'];
const REMOVED_SCHEMAS = [
  'media-buy/get-products-request.json',
  'media-buy/get-products-response.json',
  'media-buy/get-products-rejected.json',
  'media-buy/create-media-buy-request.json',
  'media-buy/create-media-buy-response.json',
  'media-buy/update-media-buy-request.json',
  'media-buy/update-media-buy-response.json',
  'media-buy/list-creative-formats-request.json',
  'media-buy/list-creative-formats-response.json',
  'creative/list-creative-formats-request.json',
  'creative/list-creative-formats-response.json',
  ...['get-products', 'create-media-buy', 'update-media-buy'].flatMap((task) => (
    ['working', 'input-required', 'submitted'].map((arm) => `media-buy/${task}-async-response-${arm}.json`)
  )),
  'media-buy/package-request.json',
  'media-buy/package-update.json',
  'core/product-filters.json',
  'core/product-allocation.json',
  'core/proposal.json',
  'core/format.json',
  'core/overlay.json',
  'core/canonical-projection-ref.json',
  'core/canonical-projection-slot-override.json',
  'enums/format-id-parameter.json',
  'enums/creative-agent-capability.json',
  'enums/wcag-level.json',
];

test('the compatibility task schemas are gone and nothing references them', () => {
  for (const relative of REMOVED_SCHEMAS) {
    assert.equal(fs.existsSync(path.join(SCHEMAS, relative)), false, `${relative} is removed in 4.0`);
  }
  for (const file of SCHEMA_FILES) {
    const text = fs.readFileSync(file, 'utf8');
    for (const relative of REMOVED_SCHEMAS) {
      assert.ok(!text.includes(`/schemas/${relative}`), `${path.relative(SCHEMAS, file)} still references ${relative}`);
    }
  }
});

test('every $ref still resolves to a source schema', () => {
  for (const file of SCHEMA_FILES) {
    for (const [, ref] of fs.readFileSync(file, 'utf8').matchAll(/"\$ref":\s*"\/schemas\/([^"#]+\.json)/g)) {
      assert.ok(fs.existsSync(path.join(SCHEMAS, ref)), `${path.relative(SCHEMAS, file)} references missing ${ref}`);
    }
  }
});

test('task-type no longer names a removed task', () => {
  const taskType = read('enums/task-type.json');
  for (const task of REMOVED_TASKS) {
    assert.ok(!taskType.enum.includes(task), `${task} is not a 4.0 task type`);
    assert.equal(taskType.enumDescriptions[task], undefined);
  }
});

test('no request schema falls back to a task that does not exist', () => {
  const tasks = new Set(SCHEMA_FILES
    .filter((file) => file.endsWith('-request.json'))
    .map((file) => path.basename(file, '-request.json').replaceAll('-', '_')));
  for (const file of SCHEMA_FILES.filter((candidate) => candidate.endsWith('-request.json'))) {
    const fallback = JSON.parse(fs.readFileSync(file, 'utf8'))['x-legacy-fallback'];
    if (fallback?.tool) assert.ok(tasks.has(fallback.tool), `${path.basename(file)} falls back to ${fallback.tool}`);
  }
});

let delivery = 0;
const webhook = (taskType, status, result) => ({
  idempotency_key: `whk_removal_contract_${String(++delivery).padStart(4, '0')}`,
  operation_id: 'op-1',
  task_id: 'task-1',
  task_type: taskType,
  status,
  timestamp: '2027-06-01T12:00:00Z',
  result,
});

const PROGRESS = {
  submitted: { status: 'submitted', task_id: 'task-1' },
  working: { status: 'working', percentage: 40, current_step: 'review', step_number: 1, total_steps: 3 },
  'input-required': { status: 'input-required', reason: 'APPROVAL_REQUIRED' },
};

test('async arms still validate every surviving task type and progress status', () => {
  const asyncData = validator('core/async-response-data.json');
  const payload = validator('core/mcp-webhook-payload.json');
  for (const taskType of read('enums/task-type.json').enum) {
    for (const [status, result] of Object.entries(PROGRESS)) {
      assert.equal(asyncData(result), true, `${status}: ${ajv.errorsText(asyncData.errors)}`);
      assert.equal(payload(webhook(taskType, status, result)), true, `${taskType} ${status}: ${ajv.errorsText(payload.errors)}`);
    }
  }
});

test('a completed purchase still travels through the webhook payload', () => {
  const [, completed] = read('core/mcp-webhook-payload.json').examples;
  assert.equal(completed.task_type, 'buy_products');
  for (const ref of ['media-buy/buy-products-response.json', 'media-buy/accept-proposal-response.json']) {
    const validate = validator(ref);
    assert.equal(validate(completed.result), true, ajv.errorsText(validate.errors));
  }
  const payload = validator('core/mcp-webhook-payload.json');
  for (const example of read('core/mcp-webhook-payload.json').examples) {
    assert.equal(payload(example), true, ajv.errorsText(payload.errors));
  }
});

test('task status and webhook payloads reject a removed task type', () => {
  const payload = validator('core/mcp-webhook-payload.json');
  for (const task of REMOVED_TASKS) {
    assert.equal(payload(webhook(task, 'working', PROGRESS.working)), false, `${task} is not a 4.0 task type`);
  }
  for (const ref of ['core/tasks-get-response.json', 'protocol/get-task-status-response.json']) {
    const validate = validator(ref);
    const status = {
      status: 'completed',
      task_id: 'task-1',
      task_type: 'buy_products',
      protocol: 'media-buy',
      created_at: '2027-06-01T12:00:00Z',
      updated_at: '2027-06-01T12:05:00Z',
    };
    assert.equal(validate(status), true, `${ref}: ${ajv.errorsText(validate.errors)}`);
    assert.equal(validate({ ...status, task_type: 'create_media_buy' }), false, ref);
  }
});

test('a connection requirement names a 4.0 purchase task', () => {
  const validate = validator('core/product-execution-requirement.json');
  const requirement = (requiredFor) => ({
    kind: 'downstream_connection',
    connection: {
      provider: 'social.example',
      connection_type: 'advertiser_account',
      required_for: requiredFor,
      scope: 'account',
    },
  });
  assert.equal(validate(requirement(['buy_products'])), true, ajv.errorsText(validate.errors));
  assert.equal(validate(requirement(['accept_proposal', 'sync_creatives'])), true, ajv.errorsText(validate.errors));
  assert.equal(validate(requirement(['create_media_buy'])), false);
  assert.equal(validate(requirement(['sync_creatives'])), false);
});

test('governance enforcement cannot be claimed for a removed task', () => {
  const validate = validator('protocol/get-adcp-capabilities-response.json#/properties/adcp/properties/governance_enforcement');
  const claim = (task) => ({ tasks: [{ task, modes: ['signed_context'] }] });
  assert.equal(validate(claim('buy_products')), true, ajv.errorsText(validate.errors));
  assert.equal(validate(claim('create_media_buy')), false);
  assert.equal(validate(claim('update_media_buy')), false);
});
