#!/usr/bin/env node

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { addNamedScalarSchemas } = require('./helpers/named-scalar-schemas.cjs');

const ROOT = path.resolve(__dirname, '..');
const AUDIO_REQUIREMENTS = path.join(
  ROOT,
  'static/schemas/source/core/requirements/audio-asset-requirements.json'
);
const AUDIO_DOC = path.join(ROOT, 'docs/creative/channels/audio.mdx');
const RADIO_DOC = path.join(ROOT, 'docs/creative/channels/radio.mdx');
const DOOH_DOC = path.join(ROOT, 'docs/creative/channels/dooh.mdx');
const SCHEMA_BASE_DIR = path.join(ROOT, 'static/schemas/source');
const AUDIO_VAST = path.join(
  ROOT,
  'static/schemas/source/formats/canonical/audio_vast.json'
);

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function jsonExamples(file) {
  const content = fs.readFileSync(file, 'utf8');
  return [...content.matchAll(/```json[^\n]*\n([\s\S]*?)```/g)].map(match =>
    JSON.parse(match[1])
  );
}

function schemaPathFromId(schemaId) {
  return path.join(SCHEMA_BASE_DIR, schemaId.replace('/schemas/', ''));
}

async function loadExternalSchema(uri) {
  if (!uri.startsWith('/schemas/')) {
    throw new Error(`Cannot load external schema: ${uri}`);
  }
  return readJson(schemaPathFromId(uri));
}

async function compile(schemaId) {
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    discriminator: true,
    loadSchema: loadExternalSchema
  });
  addFormats(ajv);
  return ajv.compileAsync(readJson(schemaPathFromId(schemaId)));
}

test('audio asset loudness constraints are optional and typed', () => {
  const schema = readJson(AUDIO_REQUIREMENTS);
  const validate = addNamedScalarSchemas(new Ajv({ allErrors: true, strict: false })).compile(schema);

  assert.equal(validate({}), true, 'loudness constraints must remain optional');
  assert.equal(validate({
    loudness_lufs: -16,
    loudness_tolerance_db: 2,
    true_peak_dbfs: -2
  }), true);
  assert.equal(validate({ loudness_tolerance_db: -0.1 }), false);
  assert.equal(validate({ loudness_lufs: '-16' }), false);
  assert.equal(validate({ loudness_tolerance_db: '2' }), false);
  assert.equal(validate({ true_peak_dbfs: '-2' }), false);

  assert.match(schema.properties.loudness_lufs.description, /LKFS/);
  assert.match(schema.properties.loudness_lufs.description, /without conversion/);
});

test('radio guide carries the canonical :15, :30, and :60 profiles', () => {
  const examples = jsonExamples(RADIO_DOC);
  const declarations = examples.filter(example =>
    example.$schema?.endsWith('/core/product-format-declaration.json')
  );

  assert.deepEqual(
    declarations.map(declaration => declaration.params.duration_ms_exact),
    [15000, 30000, 60000]
  );

  for (const declaration of declarations) {
    assert.equal(declaration.format_kind, 'audio_hosted');
    assert.deepEqual(declaration.applies_to_channels, ['radio']);
    assert.deepEqual(declaration.params.audio_codecs, ['mp3', 'aac', 'wav']);
    assert.deepEqual(declaration.params.audio_sample_rates, [48000]);
    assert.deepEqual(declaration.params.audio_channels, ['stereo']);
    assert.equal(declaration.params.min_bitrate_kbps, 192);
    assert.equal(declaration.params.loudness_lufs, -16);
    assert.equal(declaration.params.loudness_tolerance_db, 2);
    assert.equal(declaration.params.true_peak_dbfs, -2);
    assert.equal(declaration.params.buyer_asset_acceptance, 'accepted');
    assert.deepEqual(declaration.params.slots, [
      { asset_group_id: 'audio_main', asset_type: 'audio', required: true }
    ]);
  }
});

test('streaming audio example declares and reports its loudness profile', () => {
  const examples = jsonExamples(AUDIO_DOC);
  const declaration = examples.find(example =>
    example.format_option_id === 'streaming_audio_30s'
  );
  const manifest = examples.find(example =>
    example.$schema?.endsWith('/core/creative-manifest.json')
  );

  assert.equal(declaration.params.loudness_lufs, -16);
  assert.equal(declaration.params.loudness_tolerance_db, 2);
  assert.equal(declaration.params.true_peak_dbfs, -2);
  assert.equal(manifest.assets.audio_main[0].loudness_lufs, -16);
  assert.equal(manifest.assets.audio_main[0].true_peak_dbfs, -2);
});

test('audio VAST recommends 4.1+ while preserving declared legacy compatibility', () => {
  const schema = readJson(AUDIO_VAST);
  const examples = jsonExamples(AUDIO_DOC);
  const declaration = examples.find(example =>
    example.format_option_id === 'streaming_audio_vast_30s'
  );
  const manifest = examples.find(example =>
    example.$schema?.endsWith('/core/creative-manifest.json')
      && example.format_kind === 'audio_vast'
  );

  assert.deepEqual(schema.properties.slots.default, [
    { asset_group_id: 'vast_tag', asset_type: 'vast', required: true },
    { asset_group_id: 'landing_page_url', asset_type: 'url', required: false },
  ]);
  assert.deepEqual(declaration.params.vast_versions, ['4.1', '4.2', '4.3']);
  assert.deepEqual(declaration.params.media_file_requirements.mime_types, [
    'audio/mpeg',
    'audio/aac',
  ]);
  assert.equal(manifest.assets.vast_tag[0].asset_type, 'vast');
  assert.equal(manifest.assets.vast_tag[0].vast_version, '4.3');
  assert.match(schema['x-adcp-validation'].verifier_constraints.audio_profile, /Linear/);
  assert.match(schema['x-adcp-validation'].verifier_constraints.audio_profile, /adType/);
  assert.match(schema.properties.vast_versions.description, /legacy audio interoperability/);
  assert.match(schema.properties.vast_versions.description, /4\.1/);
});

test('radio manifest uses industry identifiers without tracker or tag assets', () => {
  const examples = jsonExamples(RADIO_DOC);
  const manifest = examples.find(example =>
    example.$schema?.endsWith('/core/creative-manifest.json')
  );
  const supportedIdentifiers = new Set(
    readJson(path.join(ROOT, 'static/schemas/source/enums/creative-identifier-type.json')).enum
  );

  assert.ok(manifest);
  assert.equal(manifest.format_kind, 'audio_hosted');
  assert.ok(manifest.industry_identifiers.length > 0);
  for (const identifier of manifest.industry_identifiers) {
    assert.equal(supportedIdentifiers.has(identifier.type), true);
  }
  assert.deepEqual(Object.keys(manifest.assets), ['audio_main']);
  assert.equal(manifest.assets.audio_main[0].asset_type, 'audio');
});

test('audio and radio guidance preserves loudness and normalization semantics', () => {
  const audio = fs.readFileSync(AUDIO_DOC, 'utf8');
  const radio = fs.readFileSync(RADIO_DOC, 'utf8');

  assert.match(audio, /AES TD1008/);
  assert.match(audio, /recommends -18 LUFS/);
  assert.match(audio, /LUFS and LKFS are identical units/);
  assert.match(audio, /EBU R128/);
  assert.match(audio, /canonical format parameter governs/);
  assert.match(audio, /FORMAT_DECLARATION_DIVERGENT/);
  assert.match(audio, /Platform normalization happens after source-asset validation/);
  assert.match(radio, /no renderer in which a VAST\/DAAST tag/);
  assert.match(radio, /do not add tracker slots/);
  assert.match(radio, /Standardized audio quartile and completion tag events use `audio_vast`/);
  assert.match(radio, /or `audio_daast` for DAAST delivery/);
});

test('audio-only DOOH example preserves venue context and canonical audio semantics', async () => {
  const examples = jsonExamples(DOOH_DOC);
  const adagents = examples.find(example =>
    example.$schema?.endsWith('/adagents.json')
  );
  const product = examples.find(example =>
    example.product_id === 'harbor_tavern_audio_week'
  );
  const delivery = examples.find(example => example.plays === 672);
  const validateAdagents = await compile('/schemas/adagents.json');
  const validateProduct = await compile('/schemas/core/canonical-product.json');
  const validateAudio = await compile('/schemas/formats/canonical/audio_hosted.json');
  const validateDelivery = await compile('/schemas/core/delivery-metrics.json');

  assert.ok(adagents);
  assert.ok(product);
  assert.ok(delivery);
  assert.equal(validateAdagents(adagents), true, JSON.stringify(validateAdagents.errors, null, 2));
  assert.equal(validateProduct(product), true, JSON.stringify(validateProduct.errors, null, 2));
  assert.equal(
    validateAudio(product.format_options[0].params),
    true,
    JSON.stringify(validateAudio.errors, null, 2)
  );
  assert.equal(
    validateDelivery(delivery),
    true,
    JSON.stringify(validateDelivery.errors, null, 2)
  );

  assert.equal(adagents.properties[0].property_type, 'dooh');
  assert.deepEqual(adagents.properties[0].supported_channels, ['dooh', 'streaming_audio']);
  assert.equal(adagents.placements[0].format_options[0].format_kind, 'audio_hosted');
  assert.equal(adagents.placements[0].dooh_placement_attributes.screen_resolution, undefined);
  assert.equal(adagents.placements[0].dooh_placement_attributes.motion, undefined);
  assert.deepEqual(product.channels, ['dooh']);
  assert.equal(product.format_options[0].format_kind, 'audio_hosted');
  assert.ok(product.reporting_capabilities.available_metrics.includes('plays'));
  assert.ok(product.reporting_capabilities.available_metrics.includes('impressions'));
  assert.equal(delivery.impressions, delivery.plays * 3.5);
  assert.equal(delivery.dooh_metrics.screens_used, undefined);
  assert.equal(delivery.dooh_metrics.screen_time_seconds, undefined);

  const audioDistributionTypes = readJson(
    path.join(SCHEMA_BASE_DIR, 'enums/audio-distribution-type.json')
  );
  assert.equal(audioDistributionTypes.enum.includes('in_venue_stream'), false);
});

test('radio guide is present in every 3.2 documentation navigation', () => {
  // Selectors come from docs.json: 3.2-beta/3.2-rc before GA, 3.2 after the
  // release-docs snapshot retires the preview channels.
  const docsConfig = readJson(path.join(ROOT, 'docs.json'));
  const line32Navigations = docsConfig.navigation.versions.filter(
    version => /^3\.2(?:-|$)/.test(version.version)
  );

  assert.ok(line32Navigations.length > 0, 'docs.json must expose a 3.2 navigation');
  for (const navigation of line32Navigations) {
    assert.match(
      JSON.stringify(navigation),
      /"dist\/docs\/3\.2\.[^/"]+\/creative\/channels\/radio"/,
      `${navigation.version} navigation must include the radio guide`
    );
  }
});
