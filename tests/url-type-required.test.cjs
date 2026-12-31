const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

// #2986: AdCP 4.0 requires url_type on every URL asset.

const schemaRoot = path.join(__dirname, '..', 'static', 'schemas', 'source');
const readSchema = (schemaId) => JSON.parse(
  fs.readFileSync(path.join(schemaRoot, schemaId.replace('/schemas/', '')), 'utf8')
);
const ajv = new Ajv({ allErrors: true, strict: false, discriminator: true, loadSchema: async (uri) => readSchema(uri) });
addFormats(ajv);
const compile = async (schemaId) => ajv.getSchema(schemaId) ?? ajv.compileAsync(readSchema(schemaId));

const URL_ASSET = '/schemas/core/assets/url-asset.json';
const untyped = { asset_type: 'url', url: 'https://example.com/landing' };
const typed = { ...untyped, url_type: 'clickthrough' };

describe('url_type is required on URL assets', () => {
  it('accepts each of the five mechanisms', async () => {
    const validate = await compile(URL_ASSET);
    for (const url_type of ['clickthrough', 'ad_request', 'tracker_pixel', 'tracker_script', 'file']) {
      assert.equal(validate({ ...untyped, url_type }), true, `${url_type}: ${JSON.stringify(validate.errors)}`);
    }
  });

  it('rejects a URL asset without url_type, or with a value outside the enum', async () => {
    const validate = await compile(URL_ASSET);
    assert.equal(validate(untyped), false);
    assert.ok(validate.errors.some(error => error.params.missingProperty === 'url_type'));
    assert.equal(validate({ ...untyped, url_type: 'data_feed' }), false);
  });

  it('still requires it where the slot already fixes the mechanism', async () => {
    const validate = await compile(URL_ASSET);
    assert.equal(validate({ ...untyped, state_id: 'frame_a' }), false);
    assert.equal(validate({ ...typed, state_id: 'frame_a' }), true, JSON.stringify(validate.errors));
  });

  it('applies to every schema that embeds a URL asset', async () => {
    const card = await compile('/schemas/core/assets/card-asset.json');
    const media = { asset_type: 'image', url: 'https://example.com/card.png', width: 1080, height: 1080 };
    const cardWith = (landing_page_url) => ({ asset_type: 'card', media, landing_page_url });
    assert.equal(card(cardWith(typed)), true, JSON.stringify(card.errors));
    assert.equal(card(cardWith(untyped)), false);

    const reference = await compile('/schemas/core/product-card-reference-asset.json');
    assert.equal(reference({ role: 'media_kit', asset: typed }), true, JSON.stringify(reference.errors));
    assert.equal(reference({ role: 'media_kit', asset: untyped }), false);

    const manifest = await compile('/schemas/core/creative-manifest.json');
    const manifestWith = (asset) => ({ format_kind: 'image', assets: { landing_page_url: [asset] } });
    assert.equal(manifest(manifestWith(typed)), true, JSON.stringify(manifest.errors));
    assert.equal(manifest(manifestWith(untyped)), false);
  });

  it('accepts a captions file typed as file', async () => {
    const manifest = await compile('/schemas/core/creative-manifest.json');
    const captions = { asset_type: 'url', url: 'https://cdn.example.com/spot.en.vtt' };
    const manifestWith = (asset) => ({ format_kind: 'video_hosted', assets: { subtitle_file: [asset] } });
    assert.equal(manifest(manifestWith({ ...captions, url_type: 'file' })), true, JSON.stringify(manifest.errors));
    assert.equal(manifest(manifestWith(captions)), false);
  });

  it('does not reach tracker assets, format slot declarations or role requirements', async () => {
    const pixel = await compile('/schemas/core/assets/pixel-tracker-asset.json');
    assert.equal(pixel({ asset_type: 'pixel_tracker', event: 'impression', url: untyped.url }), true,
      JSON.stringify(pixel.errors));
    const vast = await compile('/schemas/core/assets/vast-tracker-asset.json');
    assert.equal(vast({ asset_type: 'vast_tracker', vast_event: 'start', url: untyped.url }), true,
      JSON.stringify(vast.errors));
    const declaration = await compile('/schemas/core/product-format-declaration.json');
    assert.equal(declaration({
      format_kind: 'image',
      format_option_id: 'image_mrec',
      params: {
        width: 300,
        height: 250,
        slots: [{ asset_group_id: 'landing_page_url', asset_type: 'url', required: true }],
      },
    }), true, JSON.stringify(declaration.errors));
    const requirements = await compile('/schemas/core/requirements/url-asset-requirements.json');
    assert.equal(requirements({ role: 'click_tracker' }), true, JSON.stringify(requirements.errors));
  });
});
