const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const schemaRoot = path.join(__dirname, '..', 'static', 'schemas', 'source');
const readSchema = (relativePath) => JSON.parse(
  fs.readFileSync(path.join(schemaRoot, relativePath), 'utf8')
);
const request = readSchema('creative/get-creative-features-request.json');
const response = readSchema('creative/get-creative-features-response.json');

const ajv = new Ajv({
  allErrors: true,
  strict: false,
  loadSchema: async (uri) => {
    if (!uri.startsWith('/schemas/')) throw new Error(`Cannot load external schema: ${uri}`);
    return readSchema(uri.replace('/schemas/', ''));
  }
});
addFormats(ajv);

async function compile(schemaId) {
  const existing = ajv.getSchema(schemaId);
  if (existing) return existing;
  return ajv.compileAsync(readSchema(schemaId.replace('/schemas/', '')));
}

const creativeManifest = {
  format_kind: 'display_tag',
  assets: {
    tag_url: [{
      asset_type: 'url',
      url_type: 'ad_request',
      url: 'https://creative.example.test/evaluations/creative-7604.html'
    }]
  }
};

describe('get_creative_features retry and reconciliation contract', () => {
  it('classifies provider evaluation as replay-protected consequential work', () => {
    assert.equal(request['x-mutates-state'], true);
    assert.equal(request['x-idempotency-key-required'], false);
    assert.equal(request.required.includes('idempotency_key'), false);
    assert.equal(request.properties.idempotency_key.$ref, '/schemas/core/idempotency-key.json');
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(__dirname, '../static/schemas/source/core/idempotency-key.json'), 'utf8')).minLength,
      16,
    );
    assert.match(request.properties.idempotency_key.description, /at least 24 hours/);
    assert.match(request.properties.idempotency_key.description, /required in AdCP 4\.0/);
    assert.equal(
      request.properties.push_notification_config.$ref,
      '/schemas/core/push-notification-config.json'
    );
  });

  it('accepts unkeyed 3.x requests while validating supplied keys', async () => {
    const validate = await compile('/schemas/creative/get-creative-features-request.json');
    const validRequest = {
      idempotency_key: '550e8400-e29b-41d4-a716-446655440760',
      creative_manifest: creativeManifest,
      feature_ids: ['auto_redirect', 'credential_harvest']
    };

    assert.equal(validate(validRequest), true, JSON.stringify(validate.errors));
    assert.equal(
      validate({ creative_manifest: creativeManifest }),
      true,
      JSON.stringify(validate.errors)
    );
    assert.equal(validate({ ...validRequest, idempotency_key: 'too-short' }), false);
  });

  it('accepts terminal success without the optional 3.x evaluation_id', async () => {
    const validate = await compile('/schemas/creative/get-creative-features-response.json');
    const success = {
      status: 'completed',
      evaluation_id: 'eval_sync_7604',
      results: [{ feature_id: 'auto_redirect', value: false }],
      pricing_option_id: 'standard_scan',
      vendor_cost: 0.025,
      currency: 'USD'
    };

    assert.equal(validate(success), true, JSON.stringify(validate.errors));
    const { evaluation_id, ...missingIdentity } = success;
    assert.equal(validate(missingIdentity), true, JSON.stringify(validate.errors));
    const terminal = readSchema('creative/get-creative-features-terminal-success.json');
    assert.deepEqual(terminal.required, ['results']);
  });

  it('requires task identity but accepts submitted acknowledgement without 3.x evaluation_id', async () => {
    const validate = await compile('/schemas/creative/get-creative-features-response.json');
    const submitted = {
      status: 'submitted',
      task_id: 'task_eval_7604',
      evaluation_id: 'eval_async_7604'
    };

    assert.equal(validate(submitted), true, JSON.stringify(validate.errors));
    const { evaluation_id, ...withoutEvaluationId } = submitted;
    const { task_id, ...withoutTaskId } = submitted;
    assert.equal(validate(withoutEvaluationId), true, JSON.stringify(validate.errors));
    assert.equal(validate(withoutTaskId), false);
    assert.equal(validate({ ...submitted, results: [] }), false);
    assert.equal(validate({ ...submitted, vendor_cost: 0.025 }), false);

    // core/task-submitted.json carries status: submitted and the required
    // task_id; the variant composes it, through the shared submitted envelope
    // (core/compact-task-submitted.json, the protocol envelope around
    // core/task-submitted-body.json), instead of restating it.
    const submittedVariant = readSchema('creative/get-creative-features-async-response-submitted.json');
    assert.equal(submittedVariant.required, undefined);
    assert.ok(submittedVariant.allOf.some((member) => member.$ref === '/schemas/core/compact-task-submitted.json'));
    const envelope = readSchema('core/compact-task-submitted.json');
    assert.ok(envelope.allOf.some((member) => member.$ref === '/schemas/core/task-submitted-body.json'));
    assert.ok(readSchema('core/task-submitted-body.json').allOf
      .some((member) => member.$ref === '/schemas/core/task-submitted.json'));
  });

  it('keeps success, error, and submitted arms mutually exclusive', () => {
    const terminalSuccess = readSchema('creative/get-creative-features-terminal-success.json');
    assert.equal(
      response.oneOf[0].$ref,
      '/schemas/creative/get-creative-features-terminal-success.json'
    );
    assert.deepEqual(
      response.oneOf.slice(1).map((arm) => arm.title),
      ['GetCreativeFeaturesError', 'GetCreativeFeaturesSubmitted']
    );
    assert.ok(terminalSuccess.not);
    assert.ok(response.oneOf.slice(1).every((arm) => arm.not));
  });

  it('allows deterministic synchronous and asynchronous creative-feature results', () => {
    const completion = readSchema('compliance/task-completion-data.json');
    assert.ok(completion.anyOf.some((arm) => (
      arm.title === 'GetCreativeFeaturesCompletion'
      && arm.$ref === '/schemas/compliance/get-creative-features-completion.json'
    )));

    const controller = readSchema('compliance/comply-test-controller-request.json');
    const forcedArm = controller.allOf.find((branch) => (
      branch.if?.properties?.scenario?.const === 'force_get_creative_features_arm'
    ));
    assert.equal(forcedArm.then.properties.params.oneOf.length, 2);
    assert.deepEqual(forcedArm.then.properties.params.oneOf[0].required, [
      'arm',
      'task_id',
      'evaluation_id'
    ]);
    assert.deepEqual(forcedArm.then.properties.params.oneOf[1].required, [
      'arm',
      'result'
    ]);
    assert.deepEqual(
      forcedArm.then.properties.params.oneOf[1].properties.result.required,
      ['evaluation_id', 'results']
    );

    const asyncData = readSchema('core/async-response-data.json');
    assert.ok(asyncData.anyOf.some((arm) => (
      arm.$ref === '/schemas/creative/get-creative-features-async-response-submitted.json'
    )));
  });
});
