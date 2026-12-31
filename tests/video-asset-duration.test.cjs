// AdCP 4.0: a hosted video asset requires duration_ms (#5668).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const SCHEMA_ROOT = path.join(__dirname, '..', 'static', 'schemas', 'source');

async function loadSchema(uri) {
  return JSON.parse(fs.readFileSync(path.join(SCHEMA_ROOT, uri.slice('/schemas/'.length)), 'utf8'));
}

async function compile(uri) {
  const ajv = new Ajv({ allErrors: true, strict: false, discriminator: true, loadSchema });
  addFormats(ajv);
  return ajv.compileAsync(await loadSchema(uri));
}

const video = { asset_type: 'video', url: 'https://cdn.example.com/spot.mp4', width: 1920, height: 1080, duration_ms: 30000 };
const { duration_ms: _omitted, ...videoWithoutDuration } = video;

// Every schema that embeds the hosted video asset, around one video.
const holders = {
  '/schemas/core/assets/video-asset.json': asset => asset,
  '/schemas/core/assets/asset-union.json': asset => asset,
  '/schemas/core/assets/card-asset.json': asset => ({ asset_type: 'card', media: asset }),
  '/schemas/core/offering-asset-group.json': asset => ({ asset_group_id: 'videos', asset_type: 'video', items: [asset] }),
  '/schemas/core/product-card-reference-asset.json': asset => ({ role: 'sample_render', asset }),
  '/schemas/core/proposal-presentation.json': asset => ({ sample_creatives: [{ asset }] }),
  '/schemas/core/creative-manifest.json': asset => ({ format_kind: 'video_hosted', assets: { video_main: [asset] } }),
};

for (const [uri, wrap] of Object.entries(holders)) {
  test(`${uri} requires duration_ms on a hosted video`, async () => {
    const validate = await compile(uri);
    assert.equal(validate(wrap(video)), true, JSON.stringify(validate.errors));
    assert.equal(validate(wrap(videoWithoutDuration)), false);
    assert.equal(validate(wrap({ ...video, duration_ms: 0 })), false);
  });
}

test('vast and hosted audio keep duration_ms optional', async () => {
  const vast = await compile('/schemas/core/assets/vast-asset.json');
  assert.equal(vast({ asset_type: 'vast', delivery_type: 'url', url: 'https://ad.example.com/vast.xml' }), true, JSON.stringify(vast.errors));
  const audio = await compile('/schemas/core/assets/audio-asset.json');
  assert.equal(audio({ asset_type: 'audio', url: 'https://cdn.example.com/spot.mp3' }), true, JSON.stringify(audio.errors));
});
