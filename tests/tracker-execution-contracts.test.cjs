const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Ajv = require('ajv').default;
const addFormats = require('ajv-formats').default;

const ROOT = path.resolve(__dirname, '..');
const SCHEMAS = path.join(ROOT, 'static/schemas/source');
const VECTORS = path.join(
  ROOT,
  'static/compliance/source/test-vectors/tracker-execution-contracts.json'
);
const VECTOR_SCHEMA = path.join(
  ROOT,
  'static/compliance/source/test-vectors/tracker-execution-contracts.schema.json'
);

function loadAllSchemas(ajv) {
  function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.json')) {
        const schema = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (schema.$id && !ajv.getSchema(schema.$id)) ajv.addSchema(schema, schema.$id);
      }
    }
  }
  walk(SCHEMAS);
}

function makeAjv() {
  const ajv = new Ajv({ allErrors: true, strict: false, discriminator: true });
  addFormats(ajv);
  ajv.addFormat('uri-template', true);
  loadAllSchemas(ajv);
  return ajv;
}

const ajv = makeAjv();

const pixelSelector = (overrides = {}) => ({
  selector_id: 'pixel-impression',
  asset_type: 'pixel_tracker',
  event: 'impression',
  method: 'img',
  execution_actor: 'seller',
  firing_paths: ['client'],
  ...overrides
});

const vastSelector = (overrides = {}) => ({
  selector_id: 'vast-start',
  asset_type: 'vast_tracker',
  vast_versions: ['4.2'],
  vast_event: 'start',
  target: 'linear',
  execution_actor: 'request_executor',
  firing_paths: ['client'],
  ...overrides
});

const daastSelector = (overrides = {}) => ({
  selector_id: 'daast-start',
  asset_type: 'daast_tracker',
  daast_versions: ['1.1'],
  daast_event: 'start',
  target: 'linear',
  execution_actor: 'request_executor',
  firing_paths: ['client'],
  ...overrides
});

function selectorMatches(selector, tracker, executionVersion) {
  if (selector.asset_type !== tracker.asset_type) return false;
  if (selector.asset_type === 'pixel_tracker') {
    return selector.event === tracker.event &&
      selector.method === (tracker.method ?? 'img') &&
      selector.custom_event_name === tracker.custom_event_name;
  }
  if (selector.asset_type === 'vast_tracker') {
    const trackerOffset = tracker.vast_event === 'progress' ? tracker.offset : undefined;
    return selector.vast_event === tracker.vast_event &&
      selector.target === (tracker.target ?? 'linear') &&
      selector.offset === trackerOffset &&
      selector.vast_versions.includes(executionVersion);
  }
  const trackerOffset = tracker.daast_event === 'progress' ? tracker.offset : undefined;
  return selector.daast_event === tracker.daast_event &&
    selector.target === (tracker.target ?? 'linear') &&
    selector.offset === trackerOffset &&
    selector.daast_versions.includes(executionVersion);
}

function evaluateTracker(contract, tracker, executionVersion, formatSlots) {
  if (Array.isArray(formatSlots) && !formatSlots.some(slot => slot.asset_type === tracker.asset_type)) {
    return { status: 'rejected', rejection_code: 'tracker_contract_mismatch' };
  }
  const selector = contract.honored.find(candidate =>
    selectorMatches(candidate, tracker, executionVersion)
  );
  if (selector) return { status: 'matched', selector_id: selector.selector_id };
  if (contract.complete) {
    return { status: 'rejected', rejection_code: 'tracker_contract_mismatch' };
  }
  return { status: 'undeclared' };
}

function structuralIdentity(selector) {
  const value = structuredClone(selector);
  delete value.selector_id;
  delete value.execution_actor;
  delete value.firing_paths;
  if (value.vast_versions) value.vast_versions.sort();
  if (value.daast_versions) value.daast_versions.sort();
  return JSON.stringify(value, Object.keys(value).sort());
}

function validateOperationalContract(contract) {
  const ids = new Set();
  const identities = new Set();
  for (const selector of contract.honored) {
    if (ids.has(selector.selector_id)) return 'duplicate_selector_id';
    ids.add(selector.selector_id);
    const identity = structuralIdentity(selector);
    if (identities.has(identity)) return 'duplicate_structural_identity';
    identities.add(identity);
  }

  for (let leftIndex = 0; leftIndex < contract.honored.length; leftIndex++) {
    const left = contract.honored[leftIndex];
    const leftVersions = left.vast_versions ?? left.daast_versions;
    if (!leftVersions) continue;
    for (let rightIndex = leftIndex + 1; rightIndex < contract.honored.length; rightIndex++) {
      const right = contract.honored[rightIndex];
      const rightVersions = right.vast_versions ?? right.daast_versions;
      if (!rightVersions) continue;
      const leftWithoutVersions = structuredClone(left);
      const rightWithoutVersions = structuredClone(right);
      for (const value of [leftWithoutVersions, rightWithoutVersions]) {
        delete value.selector_id;
        delete value.execution_actor;
        delete value.firing_paths;
        delete value.vast_versions;
        delete value.daast_versions;
      }
      if (JSON.stringify(leftWithoutVersions) !== JSON.stringify(rightWithoutVersions)) continue;
      const overlap = leftVersions.some(version => rightVersions.includes(version));
      const equal = leftVersions.length === rightVersions.length &&
        leftVersions.every(version => rightVersions.includes(version));
      if (overlap && !equal) return 'overlapping_version_sets';
    }
  }
  return null;
}

function contractHasSatisfiableSlots(contract, effectiveSlots = []) {
  const slotTypes = new Set(effectiveSlots.map(slot => slot.asset_type));
  return contract.honored.every(selector => slotTypes.has(selector.asset_type));
}

function atomicTuples(contract) {
  const tuples = new Set();
  for (const selector of contract.honored) {
    const identity = structuredClone(selector);
    delete identity.selector_id;
    delete identity.execution_actor;
    delete identity.firing_paths;
    delete identity.vast_versions;
    delete identity.daast_versions;
    const versions = selector.vast_versions ?? selector.daast_versions ?? [null];
    for (const version of versions) {
      for (const path of selector.firing_paths) {
        tuples.add(JSON.stringify([
          identity,
          version,
          selector.execution_actor,
          path
        ]));
      }
    }
  }
  return tuples;
}

function contractNarrowingIsValid(parent, child) {
  if (!parent.complete) return child.complete === false;
  if (!child.complete) return false;
  const parentTuples = atomicTuples(parent);
  return [...atomicTuples(child)].every(tuple => parentTuples.has(tuple));
}

test('tracker execution selector schema accepts only the three first-class 3.2 branches', () => {
  const validate = ajv.getSchema('/schemas/core/tracker-execution-selector.json');
  assert.ok(validate);
  assert.equal(validate(pixelSelector()), true, JSON.stringify(validate.errors));
  assert.equal(validate(vastSelector()), true, JSON.stringify(validate.errors));
  assert.equal(validate(daastSelector()), true, JSON.stringify(validate.errors));
  assert.equal(validate({
    selector_id: 'generic-url',
    asset_type: 'url',
    event: 'impression',
    execution_actor: 'seller',
    firing_paths: ['client']
  }), false, 'URL-slot selectors are deferred from the 3.2 union');
});

test('pixel selector rejects invalid method, custom shape, actor, and path', () => {
  const validate = ajv.getSchema('/schemas/core/tracker-execution-selector.json');
  assert.equal(validate(pixelSelector({ method: 'js' })), false);
  assert.equal(validate(pixelSelector({ event: 'custom' })), false,
    'custom events require a qualified custom name');
  assert.equal(validate(pixelSelector({ custom_event_name: 'unexpected' })), false,
    'non-custom events forbid a custom name');
  assert.equal(validate(pixelSelector({ execution_actor: 'creative_agent' })), false);
  assert.equal(validate(pixelSelector({ firing_paths: [] })), false);
  assert.equal(validate(pixelSelector({ firing_paths: ['mixed'] })), false);

  const pixelAsset = JSON.parse(fs.readFileSync(
    path.join(SCHEMAS, 'core/assets/pixel-tracker-asset.json'),
    'utf8'
  ));
  const customSemantics = pixelAsset.properties.custom_event_name.description;
  assert.match(customSemantics, /complete:true/,
    'complete contracts must override the legacy unknown-custom no-op behavior');
  assert.match(customSemantics, /tracker_contract_mismatch/);
  const eventSemantics = JSON.parse(fs.readFileSync(
    path.join(SCHEMAS, 'enums/pixel-tracking-event.json'),
    'utf8'
  )).enumDescriptions;
  assert.match(eventSemantics.audible_video_complete, /^AdCP-defined:/);
  assert.match(eventSemantics.audible_video_complete, /Native reserves 500\+ for exchange-specific use/);
  assert.match(eventSemantics.viewable_video_50, /audio not required \(IAB Native event type 4\)/);
  assert.doesNotMatch(eventSemantics.audible_video_complete, /IAB (Native event )?type 500/);
});

test('pixel tracking event enum carries the 3.3 playback events after audible_video_complete', () => {
  const eventEnum = JSON.parse(fs.readFileSync(
    path.join(SCHEMAS, 'enums/pixel-tracking-event.json'),
    'utf8'
  ));
  const playback = ['start', 'first_quartile', 'midpoint', 'third_quartile', 'complete'];
  assert.deepEqual(eventEnum.enum, [
    'impression', 'viewable_mrc_50', 'viewable_mrc_100', 'viewable_video_50',
    'audible_video_complete', ...playback, 'click', 'custom'
  ]);
  for (const value of eventEnum.enum) {
    assert.ok(eventEnum.enumDescriptions[value], `${value} needs an enumDescriptions entry`);
  }
  for (const value of playback) {
    assert.match(eventEnum.enumDescriptions[value], /Added in 3\.3\.0/, `${value} must note its 3.3.0 addition`);
  }
  assert.match(eventEnum.enumDescriptions.complete, /audible_video_complete/);

  const validate = ajv.getSchema('/schemas/core/tracker-execution-selector.json');
  for (const event of playback) {
    assert.equal(validate(pixelSelector({ event })), true,
      `${event} must be a valid pixel selector event: ${JSON.stringify(validate.errors)}`);
    assert.equal(validate(pixelSelector({ event, custom_event_name: event })), false,
      `${event} must forbid custom_event_name`);
  }
  assert.equal(validate(pixelSelector({ event: 'firstQuartile' })), false,
    'pixel events are snake_case; VAST camelCase belongs to vast_tracker');
});

test('v2 to v1 pixel_tracker downgrade drops playback events and never emits them as impression_tracker', () => {
  const pixelAsset = JSON.parse(fs.readFileSync(
    path.join(SCHEMAS, 'core/assets/pixel-tracker-asset.json'),
    'utf8'
  ));
  const row = pixelAsset.description.split('\n').find(line => line.includes('{event: start / first_quartile'));
  assert.ok(row, 'downgrade table must have a playback event row');
  assert.match(row, /dropped/);
  assert.match(row, /PIXEL_TRACKER_LOSSY_DOWNGRADE/);
  assert.doesNotMatch(row, /asset_id: impression_tracker/,
    'a playback tracker emitted as impression_tracker would fire at impression time');
  for (const value of ['start', 'first_quartile', 'midpoint', 'third_quartile', 'complete']) {
    assert.ok(row.includes(value), `${value} missing from the downgrade row`);
  }

  const errorCodes = JSON.parse(fs.readFileSync(path.join(SCHEMAS, 'enums/error-code.json'), 'utf8'));
  const rules = errorCodes.enumDescriptions.PIXEL_TRACKER_LOSSY_DOWNGRADE;
  assert.match(rules, /`event: start` \/ `first_quartile`[^\n]*\*\*drop\*\*/,
    'error-code downgrade rules must drop playback events');
  const customRow = pixelAsset.description.split('\n').find(line => line.includes('custom_event_name: <start / first_quartile'));
  assert.ok(customRow, 'downgrade table must cover the 3.2 interim custom form of a playback event');
  assert.match(customRow, /dropped/);
  assert.doesNotMatch(customRow, /asset_id: impression_tracker/);
  assert.match(rules, /`event: custom` with `custom_event_name` equal to one of those five names/);
  const firstQuartile = JSON.parse(fs.readFileSync(
    path.join(SCHEMAS, 'enums/pixel-tracking-event.json'),
    'utf8'
  )).enumDescriptions.first_quartile;
  assert.match(firstQuartile, /Added in 3\.3\.0\. An AdCP-defined playback event\./);
  assert.match(firstQuartile, /ignored on formats without one/);
  assert.ok(pixelAsset.examples.some(example => example.event === 'first_quartile'),
    'pixel-tracker-asset needs a quartile example');
});

test('VAST selector enforces event, target, progress, and per-version constraints', () => {
  const validate = ajv.getSchema('/schemas/core/tracker-execution-selector.json');
  assert.equal(validate(vastSelector({ vast_event: 'creativeView' })), true,
    'creativeView is valid for linear VAST execution');
  assert.equal(validate(vastSelector({ vast_event: 'progress', offset: '25%' })), true,
    JSON.stringify(validate.errors));
  assert.equal(validate(vastSelector({ vast_event: 'progress' })), false);
  assert.equal(validate(vastSelector({ offset: '25%' })), false,
    'non-progress selectors forbid offset');
  assert.equal(validate(vastSelector({ vast_event: 'acceptInvitation', target: 'linear' })), false);
  assert.equal(validate(vastSelector({
    vast_event: 'acceptInvitation',
    target: 'companion'
  })), false, 'companion trackers accept only creativeView in the closed matrix');
  assert.equal(validate(vastSelector({
    vast_event: 'acceptInvitation',
    target: 'non_linear',
    vast_versions: ['4.2']
  })), true, JSON.stringify(validate.errors));
  assert.equal(validate(vastSelector({ vast_event: 'loaded', vast_versions: ['4.0'] })), false,
    'loaded is accepted only in its ratified exact versions');
  assert.equal(validate(vastSelector({ vast_event: 'impression' })), false,
    'VAST Impression is not a TrackingEvents selector');

  const vastVersions = ['2.0', '3.0', '4.0', '4.1', '4.2', '4.3'];
  const versionRules = [
    { event: 'skip', allowed: ['3.0', '4.0', '4.1', '4.2', '4.3'] },
    { event: 'progress', allowed: ['3.0', '4.0', '4.1', '4.2', '4.3'], offset: '25%' },
    { event: 'fullscreen', allowed: ['2.0', '3.0'] },
    { event: 'exitFullscreen', allowed: ['3.0'] },
    { event: 'playerExpand', allowed: ['4.0', '4.1', '4.2', '4.3'] },
    { event: 'loaded', allowed: ['4.1', '4.2', '4.3'] },
    { event: 'interactiveStart', allowed: ['4.2', '4.3'] },
    { event: 'closeLinear', allowed: ['3.0', '4.1', '4.2', '4.3'] }
  ];
  for (const rule of versionRules) {
    for (const version of vastVersions) {
      const selector = vastSelector({
        vast_event: rule.event,
        vast_versions: [version],
        ...(rule.offset ? { offset: rule.offset } : {})
      });
      const expected = rule.allowed.includes(version);
      assert.equal(validate(selector), expected,
        `${rule.event} VAST ${version} expected ${expected}: ${JSON.stringify(validate.errors)}`);
    }
  }

  const vastConstraints = JSON.parse(fs.readFileSync(
    path.join(SCHEMAS, 'core/vast-tracker-constraints.json'),
    'utf8'
  ));
  const closeLinearRule = vastConstraints.allOf.find(rule =>
    rule.if?.properties?.vast_event?.const === 'closeLinear'
  );
  assert.match(closeLinearRule.$comment, /4\.0 omitted closeLinear.*4\.1 restored/i);

  const validateAsset = ajv.getSchema('/schemas/core/assets/vast-tracker-asset.json');
  assert.equal(validateAsset({
    asset_type: 'vast_tracker',
    vast_event: 'creativeView',
    url: 'https://measurement.example/tracker'
  }), true, 'default linear VAST assets accept creativeView');
  for (const legacyAsset of [
    { vast_event: 'start', offset: '00:00:05.000' },
    { vast_event: 'close' },
    { vast_event: 'start', target: 'companion' }
  ]) {
    assert.equal(validateAsset({
      asset_type: 'vast_tracker',
      url: 'https://measurement.example/legacy',
      ...legacyAsset
    }), true, `existing 3.x VAST asset became invalid: ${JSON.stringify(legacyAsset)}`);
  }
  assert.deepEqual(evaluateTracker({
    complete: true,
    honored: [vastSelector()]
  }, {
    asset_type: 'vast_tracker',
    vast_event: 'start',
    offset: '00:00:05.000'
  }, '4.2'), {
    status: 'matched',
    selector_id: 'vast-start'
  }, 'ignored non-progress asset offsets are removed before contract matching');
});

test('DAAST selector enforces event, target, progress, and version shape', () => {
  const validate = ajv.getSchema('/schemas/core/tracker-execution-selector.json');
  assert.equal(validate(daastSelector({ daast_event: 'progress', offset: '00:00:05.000' })), true,
    JSON.stringify(validate.errors));
  assert.equal(validate(daastSelector({ daast_event: 'progress' })), false);
  assert.equal(validate(daastSelector({ offset: '10%' })), false);
  assert.equal(validate(daastSelector({ daast_event: 'start', target: 'companion' })), false);
  assert.equal(validate(daastSelector({
    daast_event: 'creativeView',
    target: 'companion'
  })), true, JSON.stringify(validate.errors));
  assert.equal(validate(daastSelector({ daast_versions: [] })), false);
  assert.equal(validate(daastSelector({ daast_versions: ['1.1', '1.1'] })), false);
  assert.equal(validate(daastSelector({ daast_event: 'close' })), false,
    'DAAST close is a legacy AdCP asset extension, not a standards execution selector');

  const validateFormat = ajv.getSchema('/schemas/formats/canonical/audio_daast.json');
  assert.equal(validateFormat({ daast_versions: ['1.0', '1.1'] }), true,
    JSON.stringify(validateFormat.errors));
  assert.equal(validateFormat({ daast_version: '1.1' }), true,
    'the deprecated singular alias remains valid for legacy declarations');
  assert.equal(validateFormat({ daast_versions: ['9.9'] }), false);
  assert.equal(validateFormat({ daast_version: '1.1', daast_versions: ['1.1'] }), false,
    'producers must not send the singular alias and plural acceptance set together');

  const validateAsset = ajv.getSchema('/schemas/core/assets/daast-tracker-asset.json');
  for (const legacyAsset of [
    { daast_event: 'start', offset: '10%' },
    { daast_event: 'start', target: 'companion' },
    { daast_event: 'close' }
  ]) {
    assert.equal(validateAsset({
      asset_type: 'daast_tracker',
      url: 'https://measurement.example/legacy',
      ...legacyAsset
    }), true, `existing 3.x DAAST asset became invalid: ${JSON.stringify(legacyAsset)}`);
  }
});

test('complete and empty contract semantics validate and operational uniqueness stays closed', () => {
  const validate = ajv.getSchema('/schemas/core/tracker-execution-contract.json');
  assert.equal(validate({ complete: true, honored: [] }), true, JSON.stringify(validate.errors));
  assert.equal(validate({ complete: false, honored: [pixelSelector()] }), true,
    JSON.stringify(validate.errors));
  assert.equal(validate({ honored: [] }), false);
  assert.equal(validate({ complete: true }), false);

  assert.equal(validateOperationalContract({
    complete: true,
    honored: [pixelSelector(), pixelSelector({ event: 'click' })]
  }), 'duplicate_selector_id');
  assert.equal(validateOperationalContract({
    complete: true,
    honored: [pixelSelector(), pixelSelector({ selector_id: 'same-shape' })]
  }), 'duplicate_structural_identity');
  assert.equal(validateOperationalContract({
    complete: true,
    honored: [
      vastSelector({ selector_id: 'v42', vast_versions: ['4.2'] }),
      vastSelector({ selector_id: 'v42-v43', vast_versions: ['4.2', '4.3'] })
    ]
  }), 'overlapping_version_sets');
  assert.match(validate.schema['x-adcp-validation'].asset_normalization,
    /non-progress asset is ignored and removed/);
  assert.match(validate.schema['x-adcp-validation'].format_slot_satisfiability,
    /matching first-class slot/);
  assert.match(validate.schema['x-adcp-validation'].layer_derivation,
    /atomic tuples/);
  assert.match(validate.schema['x-adcp-validation'].layer_derivation,
    /child may add or omit affirmative tuples/);
  assert.doesNotMatch(validate.schema['x-adcp-validation'].layer_derivation,
    /genuinely excludes/);
});

test('contracts require matching first-class slots and narrowing cannot invent version/path tuples', () => {
  const pixelContract = { complete: true, honored: [pixelSelector()] };
  assert.equal(contractHasSatisfiableSlots(pixelContract, [
    { asset_group_id: 'image_main', asset_type: 'image' }
  ]), false, 'an image option cannot promise a pixel without a pixel_tracker slot');
  assert.equal(contractHasSatisfiableSlots(pixelContract, [
    { asset_group_id: 'image_main', asset_type: 'image' },
    { asset_group_id: 'impression_tracker', asset_type: 'pixel_tracker' }
  ]), true);

  const parent = {
    complete: true,
    honored: [
      vastSelector({ selector_id: 'v42-client', vast_versions: ['4.2'], firing_paths: ['client'] }),
      vastSelector({ selector_id: 'v43-server', vast_versions: ['4.3'], firing_paths: ['server'] })
    ]
  };
  assert.equal(contractNarrowingIsValid(parent, {
    complete: true,
    honored: [vastSelector({
      selector_id: 'unsafe-cross-product',
      vast_versions: ['4.2', '4.3'],
      firing_paths: ['client', 'server']
    })]
  }), false, 'compression must not invent 4.2/server or 4.3/client');
  assert.equal(contractNarrowingIsValid(parent, {
    complete: true,
    honored: [vastSelector({
      selector_id: 'safe-subset',
      vast_versions: ['4.2'],
      firing_paths: ['client']
    })]
  }), true);
  assert.equal(contractNarrowingIsValid(parent, { complete: false, honored: [] }), false,
    'a complete parent remains complete after narrowing');
  assert.equal(contractNarrowingIsValid({ complete: false, honored: [] }, {
    complete: false,
    honored: [pixelSelector({ selector_id: 'new-child-knowledge' })]
  }), true, 'an incomplete empty parent is undeclared, not a closed ceiling');
  assert.equal(contractNarrowingIsValid({ complete: false, honored: [] }, {
    complete: true,
    honored: [pixelSelector({ selector_id: 'prematurely-complete' })]
  }), false, 'a child cannot claim completeness while an applicable parent is incomplete');
});

test('golden vectors normalize defaults, bind exact versions, and keep incomplete omissions undeclared', () => {
  const fixture = JSON.parse(fs.readFileSync(VECTORS, 'utf8'));
  const validateFixture = ajv.compile(JSON.parse(fs.readFileSync(VECTOR_SCHEMA, 'utf8')));
  assert.equal(validateFixture(fixture), true, JSON.stringify(validateFixture.errors));

  for (const vector of fixture.vectors) {
    assert.deepEqual(
      evaluateTracker(vector.contract, vector.tracker, vector.execution_version, vector.format_slots),
      vector.expected,
      vector.name
    );
  }
  for (const vector of fixture.derivation_vectors) {
    assert.equal(
      contractNarrowingIsValid(vector.parent, vector.child),
      vector.expected_valid,
      vector.name
    );
  }
});

test('contract-bearing products require stable option identity and authority projections strip contracts', () => {
  const contract = { complete: true, honored: [pixelSelector()] };
  const declaration = {
    format_option_id: 'acme-image',
    format_kind: 'image',
    params: {
      width: 300,
      height: 250,
      slots: [
        { asset_group_id: 'image_main', asset_type: 'image', required: true },
        { asset_group_id: 'impression_tracker', asset_type: 'pixel_tracker', required: false }
      ]
    },
    tracker_execution_contract: contract
  };
  const validateDeclaration = ajv.getSchema('/schemas/core/product-format-declaration.json');
  assert.equal(validateDeclaration(declaration), true, JSON.stringify(validateDeclaration.errors));
  assert.equal(contractHasSatisfiableSlots(contract, declaration.params.slots), true);
  const { format_option_id: ignored, ...idless } = declaration;
  assert.equal(validateDeclaration(idless), false, 'seller execution authority must be addressable');

  const capabilities = ajv.getSchema('/schemas/protocol/get-adcp-capabilities-response.json').schema;
  const supportedFormatSchema = capabilities.properties.creative.properties.supported_formats.items;
  const validateSupportedFormat = ajv.compile(supportedFormatSchema);
  assert.equal(validateSupportedFormat({
    capability_id: 'image-build',
    operations: ['build'],
    format: { format_kind: 'image', params: { width: 300, height: 250 } }
  }), true, JSON.stringify(validateSupportedFormat.errors));
  assert.equal(validateSupportedFormat({
    capability_id: 'image-build',
    operations: ['build'],
    format: declaration
  }), false, 'creative capability self-description cannot acquire seller authority');

  const validateTransformer = ajv.getSchema('/schemas/core/transformer.json');
  const transformer = {
    transformer_id: 'image-transform',
    name: 'Image transform',
    input_formats: [{ format_kind: 'image', params: { width: 300, height: 250 } }],
    output_capability_ids: ['image-build']
  };
  assert.equal(validateTransformer(transformer), true, JSON.stringify(validateTransformer.errors));
  assert.equal(validateTransformer({ ...transformer, input_formats: [declaration] }), false,
    'transformer inputs cannot acquire seller authority');
});

test('package snapshot digests bind the contract, product, format, placement, and exact execution version', async () => {
  const canonicalize = (await import('canonicalize')).default;
  const fixture = JSON.parse(fs.readFileSync(VECTORS, 'utf8'));
  const snapshot = fixture.package_snapshot;
  const sha256 = value => `sha256:${crypto.createHash('sha256').update(canonicalize(value)).digest('hex')}`;
  const packageOnly = new Set([
    'product_id',
    'placement_refs',
    'execution_vast_version',
    'execution_daast_version',
    'tracker_execution_contract_digest',
    'product_snapshot_digest'
  ]);
  const format = Object.fromEntries(
    Object.entries(snapshot).filter(([key]) => !packageOnly.has(key))
  );
  const preimage = {
    product_id: snapshot.product_id,
    format,
    placement_refs: snapshot.placement_refs,
    execution_vast_version: snapshot.execution_vast_version,
    tracker_execution_contract_digest: snapshot.tracker_execution_contract_digest
  };

  assert.equal(sha256(snapshot.tracker_execution_contract), snapshot.tracker_execution_contract_digest);
  assert.equal(sha256(preimage), snapshot.product_snapshot_digest);

  const validateSnapshot = ajv.getSchema('/schemas/core/package-format-snapshot.json');
  assert.equal(validateSnapshot(snapshot), true, JSON.stringify(validateSnapshot.errors));
  assert.equal(validateSnapshot({ ...snapshot, product_id: undefined }), false);
  assert.equal(validateSnapshot({ ...snapshot, format_option_id: undefined }), false);
  assert.equal(validateSnapshot({ ...snapshot, tracker_execution_contract_digest: undefined }), false);
  assert.equal(validateSnapshot({ ...snapshot, product_snapshot_digest: undefined }), false);
  assert.equal(validateSnapshot({
    format_kind: 'image',
    params: { width: 300, height: 250 },
    tracker_execution_contract_digest: snapshot.tracker_execution_contract_digest
  }), false, 'a contract digest cannot appear without its contract');

  const packageSchema = ajv.getSchema('/schemas/core/package.json').schema;
  assert.equal(
    packageSchema.properties.formats_to_provide.items.$ref,
    '/schemas/core/package-format-snapshot.json'
  );
  assert.equal(
    packageSchema.properties.formats_pending.items.$ref,
    '/schemas/core/package-format-snapshot.json'
  );
  assert.match(
    packageSchema.properties.formats_to_provide['x-adcp-validation']
      .verifier_constraints.snapshot_identity,
    /product_snapshot_digest is unique/
  );
});

// The guide's "Snapshot digest preimage" section is normative. This test builds the
// preimage from the documented steps and checks it against both the guide's worked
// example and the published vector, so the docs, vector, and schema cannot drift.
// The digest algorithm names its six package-level members explicitly; the test
// below checks that the snapshot schema declares exactly these six itself.
const SNAPSHOT_PACKAGE_LEVEL_MEMBERS = [
  'product_id',
  'placement_refs',
  'execution_vast_version',
  'execution_daast_version',
  'tracker_execution_contract_digest',
  'product_snapshot_digest'
];

function snapshotDigestPreimage(snapshot) {
  const format = {};
  for (const [key, value] of Object.entries(snapshot)) {
    if (!SNAPSHOT_PACKAGE_LEVEL_MEMBERS.includes(key)) format[key] = value;
  }
  const preimage = { product_id: snapshot.product_id, format };
  for (const key of [
    'placement_refs',
    'execution_vast_version',
    'execution_daast_version',
    'tracker_execution_contract_digest'
  ]) {
    if (Object.hasOwn(snapshot, key)) preimage[key] = snapshot[key];
  }
  return preimage;
}

test('guide defines the product_snapshot_digest preimage that reproduces the vector', async () => {
  const canonicalize = (await import('canonicalize')).default;
  const sha256 = text => `sha256:${crypto.createHash('sha256').update(text, 'utf8').digest('hex')}`;
  const snapshot = JSON.parse(fs.readFileSync(VECTORS, 'utf8')).package_snapshot;
  const guide = fs.readFileSync(path.join(ROOT, 'docs/creative/tracker-execution-contracts.mdx'), 'utf8');

  const sectionStart = guide.indexOf('## Immutable package snapshots');
  const sectionEnd = guide.indexOf('\n## ', sectionStart + 1);
  assert.ok(sectionStart >= 0 && sectionEnd > sectionStart, 'guide keeps its package snapshot section');
  const section = guide.slice(sectionStart, sectionEnd);
  const blocks = [...section.matchAll(/```(json|text)\n([\s\S]*?)\n```/g)]
    .map(([, lang, body]) => ({ lang, body }));
  const [snapshotBlock, preimageBlock, canonicalBlock, digestBlock] = blocks;
  assert.deepEqual(blocks.map(block => block.lang), ['json', 'json', 'text', 'text'],
    'snapshot, preimage, canonical JSON, and digest blocks appear in that order');

  const documentedMembers = section
    .match(/The six package-level members are ([^;.]+)[;.]/)[1]
    .match(/`[a-z_]+`/g)
    .map(name => name.slice(1, -1));
  assert.deepEqual(documentedMembers, SNAPSHOT_PACKAGE_LEVEL_MEMBERS);
  const ownMembers = Object.keys(
    JSON.parse(fs.readFileSync(path.join(SCHEMAS, 'core/package-format-snapshot.json'), 'utf8')).properties
  );
  assert.deepEqual([...ownMembers].sort(), [...SNAPSHOT_PACKAGE_LEVEL_MEMBERS].sort(),
    'the snapshot schema declares exactly the six package-level members itself');
  assert.match(section, /\{\/\* schema-fields: core\/package-format-snapshot\.json# scope=own \*\/\}/,
    'the package-level member table renders from the snapshot schema');

  assert.deepEqual(JSON.parse(snapshotBlock.body), snapshot, 'worked example is the vector snapshot');
  const preimage = snapshotDigestPreimage(snapshot);
  assert.deepEqual(JSON.parse(preimageBlock.body), preimage);
  const canonical = canonicalize(preimage);
  assert.equal(canonicalBlock.body, canonical);
  assert.equal(sha256(canonical), snapshot.product_snapshot_digest);
  assert.equal(digestBlock.body, snapshot.product_snapshot_digest);

  const { product_snapshot_digest: _snapshotDigest, ...flat } = snapshot;
  const { tracker_execution_contract_digest: _contractDigest, ...flatWithoutDigests } = flat;
  assert.notEqual(sha256(canonicalize(flat)), snapshot.product_snapshot_digest,
    'the flat snapshot as returned is not the preimage');
  assert.notEqual(sha256(canonicalize(flatWithoutDigests)), snapshot.product_snapshot_digest);

  const minimal = snapshotDigestPreimage({
    product_id: 'prod-acme-display',
    format_kind: 'image',
    params: { width: 300, height: 250 },
    display_name: 'Medium rectangle',
    macro_resolution_capabilities: [{ example: true }],
    product_snapshot_digest: `sha256:${'0'.repeat(64)}`
  });
  assert.deepEqual(Object.keys(minimal), ['product_id', 'format'],
    'absent optional package-level members are omitted, not encoded as null');
  assert.deepEqual(Object.keys(minimal.format),
    ['format_kind', 'params', 'display_name', 'macro_resolution_capabilities'],
    'every non-package-level member is kept in format');

  const constraint = ajv.getSchema('/schemas/core/package-format-snapshot.json')
    .schema['x-adcp-validation'].verifier_constraints.product_snapshot_digest;
  assert.match(constraint,
    /\{product_id, format, placement_refs\?, execution_vast_version\?, execution_daast_version\?, tracker_execution_contract_digest\?\}/);
});

test('representation resolution carries exact tracker execution versions and distinct mismatch reasons', () => {
  const destination = ajv.getSchema('/schemas/core/representation-destination.json');
  const baseDestination = {
    product_id: 'prod-video',
    format_option: {
      format_option_id: 'acme-vast',
      format_kind: 'video_vast',
      params: { vast_versions: ['4.2', '4.3'] },
      tracker_execution_contract: { complete: true, honored: [vastSelector()] }
    },
    execution_vast_version: '4.2'
  };
  assert.equal(destination(baseDestination), true, JSON.stringify(destination.errors));
  assert.equal(destination({ ...baseDestination, execution_vast_version: '4.4' }), false);

  const selection = ajv.getSchema('/schemas/core/representation-selection.json');
  const lineage = {
    creative_id: 'cr-video',
    revision_id: 'rev-1',
    revision_content_digest: `sha256:${'1'.repeat(64)}`,
    selected_representation_id: 'source-vast',
    strategy: 'representation_order',
    selected_output_digest: `sha256:${'2'.repeat(64)}`,
    execution_vast_version: '4.2',
    resolved_by: 'seller'
  };
  assert.equal(selection(lineage), true, JSON.stringify(selection.errors));
  assert.match(
    selection.schema['x-adcp-validation'].verifier_constraints.derived_output.review_identity,
    /execution_vast_version-or-null/
  );
  assert.match(
    selection.schema['x-adcp-validation'].verifier_constraints.derived_output.execution_version,
    /re-resolution and ordinary re-review/
  );

  const rejection = ajv.getSchema('/schemas/core/representation-rejection.json');
  assert.equal(rejection({
    representation_id: 'source-vast',
    code: 'tracker_contract_mismatch',
    message: 'The normalized tracker selector is not honored'
  }), true, JSON.stringify(rejection.errors));
  assert.equal(rejection({
    representation_id: 'source-vast',
    code: 'macro_unsupported',
    message: 'The tracker macro cannot be processed'
  }), true, JSON.stringify(rejection.errors));
});

test('tracker contract and supporting vocabularies are discoverable in the schema registry', () => {
  const registry = JSON.parse(fs.readFileSync(path.join(SCHEMAS, 'index.json'), 'utf8'));
  const refs = [];
  const visit = value => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') {
      if (typeof value.$ref === 'string') refs.push(value.$ref);
      Object.values(value).forEach(visit);
    }
  };
  visit(registry);
  for (const ref of [
    '/schemas/core/tracker-execution-contract.json',
    '/schemas/core/tracker-execution-selector.json',
    '/schemas/core/package-format-snapshot.json',
    '/schemas/enums/pixel-tracking-event.json',
    '/schemas/enums/tracker-execution-actor.json',
    '/schemas/enums/tracker-firing-path.json'
  ]) {
    assert.ok(refs.includes(ref), `${ref} must be discoverable in static/schemas/source/index.json`);
  }
});

test('package task references retain contract snapshots after creative coverage', () => {
  const createDocs = fs.readFileSync(
    path.join(ROOT, 'docs/media-buy/task-reference/create_media_buy.mdx'),
    'utf8'
  );
  const readDocs = fs.readFileSync(
    path.join(ROOT, 'docs/media-buy/task-reference/get_media_buys.mdx'),
    'utf8'
  );
  for (const docs of [createDocs, readDocs]) {
    assert.match(docs, /PackageFormatSnapshot/);
    assert.match(docs, /formats_to_provide/);
    assert.match(docs, /formats_pending/);
  }
  assert.match(createDocs, /remains present after upload or assignment/);
  assert.match(readDocs, /remains? present after creative coverage is complete/);
});
