#!/usr/bin/env node
/**
 * Canonical Formats Negative-fixture regression tests
 *
 * Validates that the canonical-formats schemas REJECT specific malformed inputs.
 * Complements tests/canonical-fixture-validation.test.cjs (which validates that
 * valid fixtures pass) with the inverse: that the schema's `allOf` if/then/else,
 * oneOf discriminators, and required/not constraints actually reject the shapes
 * they're meant to reject.
 *
 * Filed against PR #3307 review comment R3 (composability of top-level
 * discriminator + allOf if/then/else + canonical-kind oneOf on
 * product-format-declaration.json). Adopters and SDK authors will rely on
 * the schema's negative-side behavior; without these tests, regressions to
 * silent-pass on malformed declarations would slip through.
 *
 * Run: npm run test:canonical-negative
 */

const Ajv = require('ajv').default;
const addFormats = require('ajv-formats').default;
const fs = require('fs');
const path = require('path');

const SCHEMAS_DIR = path.resolve(__dirname, '../static/schemas/source');
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const RESET = '\x1b[0m';

function loadAllSchemas(ajv) {
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.json')) continue;
      let schema;
      try {
        schema = JSON.parse(fs.readFileSync(full, 'utf8'));
      } catch (e) {
        console.error(`${RED}FAIL${RESET} parse error in ${full}: ${e.message}`);
        process.exit(1);
      }
      if (!schema.$id) continue;
      try {
        ajv.addSchema(schema, schema.$id);
      } catch (e) {
        if (!/already exists/.test(e.message)) throw e;
      }
    }
  }
  walk(SCHEMAS_DIR);
}

const ajv = new Ajv({ allErrors: true, strict: false, discriminator: true });
addFormats(ajv);
ajv.addFormat('uri-template', true);
loadAllSchemas(ajv);

const SHA = 'sha256:0000000000000000000000000000000000000000000000000000000000000000';

function readSourceSchema(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(SCHEMAS_DIR, relativePath), 'utf8'));
}

// The CTV experiences video_vast permits: the vocabulary minus the value its
// ctv_ad_experience conditional excludes.
const VIDEO_VAST_CTV_EXPERIENCES = (() => {
  const vocabulary = readSourceSchema('enums/ctv-ad-experience.json').enum;
  const clause = readSourceSchema('formats/canonical/video_vast.json').allOf
    .find((branch) => branch.if?.properties === undefined && branch.if?.required?.length === 1
      && branch.if.required[0] === 'ctv_ad_experience');
  const excluded = clause.then.properties.ctv_ad_experience.not.const;
  return vocabulary.filter((value) => value !== excluded);
})();

const NEGATIVE_CASES = {
  '/schemas/core/product-format-declaration.json': [
    {
      label: 'publisher_domain requires format_option_id',
      expected: false,
      doc: {
        publisher_domain: 'daily-pulse.example',
        format_kind: 'image',
        params: { width: 300, height: 250 },
      },
    },
    {
      label: 'publisher-scoped declaration accepts complete identity pair',
      expected: true,
      doc: {
        publisher_domain: 'daily-pulse.example',
        format_option_id: 'homepage_image',
        format_kind: 'image',
        params: { width: 300, height: 250 },
      },
    },
    {
      label: 'format_kind=image rejects stray format_schema',
      expected: false,
      doc: {
        format_kind: 'image',
        params: { width: 300, height: 250 },
        format_schema: { uri: 'https://x.example/s', digest: SHA },
      },
    },
    {
      label: 'format_kind=image rejects stray format_shape',
      expected: false,
      doc: {
        format_kind: 'image',
        params: { width: 300, height: 250 },
        format_shape: 'multi_placement_takeover',
      },
    },
    {
      label: 'format_kind=custom rejects missing format_shape',
      expected: false,
      doc: {
        format_kind: 'custom',
        params: {},
        format_schema: { uri: 'https://x.example/s', digest: SHA },
      },
    },
    {
      label: 'format_kind=custom rejects missing format_schema',
      expected: false,
      doc: {
        format_kind: 'custom',
        params: {},
        format_shape: 'multi_placement_takeover',
      },
    },
    {
      label: 'bogus format_kind value rejected',
      expected: false,
      doc: { format_kind: 'banana', params: {} },
    },
    {
      label: 'format_kind=custom complete (positive control)',
      expected: true,
      doc: {
        format_kind: 'custom',
        canonical_formats_only: true,
        params: { foo: 'bar' },
        format_shape: 'multi_placement_takeover',
        format_schema: { uri: 'https://x.example/s', digest: SHA },
      },
    },
    {
      label: 'format_kind=custom rejects missing canonical_formats_only',
      expected: false,
      doc: {
        format_kind: 'custom',
        params: { foo: 'bar' },
        format_shape: 'multi_placement_takeover',
        format_schema: { uri: 'https://x.example/s', digest: SHA },
      },
    },
    {
      label: 'format_kind=custom rejects canonical_formats_only=false',
      expected: false,
      doc: {
        format_kind: 'custom',
        canonical_formats_only: false,
        params: { foo: 'bar' },
        format_shape: 'multi_placement_takeover',
        format_schema: { uri: 'https://x.example/s', digest: SHA },
      },
    },
    {
      label: 'format_kind=image clean (positive control)',
      expected: true,
      doc: { format_kind: 'image', params: { width: 300, height: 250 } },
    },
    {
      label: 'format_kind=image with canonical_formats_only=true accepted (Track-B canonical without v1 mapping)',
      expected: true,
      doc: { format_kind: 'image', canonical_formats_only: true, params: { width: 300, height: 250 } },
    },
    {
      label: 'format_kind=image with canonical_formats_only=false accepted',
      expected: true,
      doc: { format_kind: 'image', canonical_formats_only: false, params: { width: 300, height: 250 } },
    },
    {
      label: 'format_kind=image with v1_format_ref accepted (Track-A canonical linking to v1 named format)',
      expected: true,
      doc: {
        format_kind: 'image',
        v1_format_ref: [{ agent_url: 'https://nytimes.example', id: 'mrec_300x250' }],
        params: { width: 300, height: 250 },
      },
    },
    {
      label: 'format_kind=custom with v1_format_ref accepted (custom format linked to a v1 named format)',
      expected: true,
      doc: {
        format_kind: 'custom',
        v1_format_ref: [{ agent_url: 'https://nytimes.example', id: 'homepage_takeover' }],
        format_shape: 'multi_placement_takeover',
        format_schema: { uri: 'https://x.example/s', digest: SHA },
        params: { foo: 'bar' },
      },
    },
    {
      label: 'canonical_formats_only=true AND v1_format_ref rejected (mutually exclusive)',
      expected: false,
      doc: {
        format_kind: 'image',
        canonical_formats_only: true,
        v1_format_ref: [{ agent_url: 'https://nytimes.example', id: 'mrec_300x250' }],
        params: { width: 300, height: 250 },
      },
    },
    {
      label: 'format_kind=custom with neither canonical_formats_only:true nor v1_format_ref rejected',
      expected: false,
      doc: {
        format_kind: 'custom',
        format_shape: 'multi_placement_takeover',
        format_schema: { uri: 'https://x.example/s', digest: SHA },
        params: { foo: 'bar' },
      },
    },
    {
      label: 'v1_format_ref multi-entry array accepted (multi-size fan-out)',
      expected: true,
      doc: {
        format_kind: 'image',
        v1_format_ref: [
          { agent_url: 'https://creative.adcontextprotocol.org/', id: 'display_300x250_image' },
          { agent_url: 'https://creative.adcontextprotocol.org/', id: 'display_728x90_image' },
          { agent_url: 'https://creative.adcontextprotocol.org/', id: 'display_970x250_image' },
        ],
        params: {
          sizes: [
            { width: 300, height: 250 },
            { width: 728, height: 90 },
            { width: 970, height: 250 },
          ],
        },
      },
    },
  ],
  '/schemas/formats/canonical/video_vast.json': [
    {
      label: 'ordinary linear VAST accepts SIMID',
      expected: true,
      doc: { creative_type: 'linear', simid_supported: true },
    },
    ...VIDEO_VAST_CTV_EXPERIENCES.map(ctv_ad_experience => ({
      label: `${ctv_ad_experience} nonlinear CTV profile rejects SIMID`,
      expected: false,
      doc: { ctv_ad_experience, creative_type: 'nonlinear', simid_supported: true },
    })),
    {
      label: 'nonlinear CTV profile accepts explicit SIMID false',
      expected: true,
      doc: { ctv_ad_experience: 'pause', creative_type: 'nonlinear', simid_supported: false },
    },
  ],
  '/schemas/formats/canonical/audio_vast.json': [
    {
      label: 'audio VAST accepts the plural standardized version set',
      expected: true,
      doc: { vast_versions: ['4.1', '4.2', '4.3'] },
    },
    {
      label: 'audio VAST accepts the deprecated singular 4.1 version',
      expected: true,
      doc: { vast_version: '4.1' },
    },
    {
      label: 'audio VAST accepts explicitly advertised legacy VAST 3.0',
      expected: true,
      doc: { vast_versions: ['3.0'] },
    },
    {
      label: 'audio VAST rejects an unknown VAST version',
      expected: false,
      doc: { vast_versions: ['5.0'] },
    },
    {
      label: 'audio VAST rejects empty accepted version sets',
      expected: false,
      doc: { vast_versions: [] },
    },
    {
      label: 'audio VAST rejects duplicate accepted versions',
      expected: false,
      doc: { vast_versions: ['4.1', '4.1'] },
    },
    {
      label: 'audio VAST rejects singular and plural versions together',
      expected: false,
      doc: { vast_version: '4.1', vast_versions: ['4.1'] },
    },
    {
      label: 'audio VAST accepts audio MediaFile MIME constraints',
      expected: true,
      doc: { media_file_requirements: { mime_types: ['audio/mpeg', 'audio/aac'] } },
    },
    {
      label: 'audio VAST rejects video MediaFile MIME constraints',
      expected: false,
      doc: { media_file_requirements: { mime_types: ['video/mp4'] } },
    },
    {
      label: 'audio VAST rejects visual MediaFile dimension constraints',
      expected: false,
      doc: { media_file_requirements: { min_width: 1 } },
    },
  ],
  '/schemas/core/canonical-format-option.json': [
    {
      label: 'compact format option accepts audio_vast',
      expected: true,
      doc: { format_kind: 'audio_vast', params: { vast_versions: ['4.1'] } },
    },
  ],
  '/schemas/core/creative-manifest.json': [
    {
      label: 'audio VAST manifest accepts an exact asset version',
      expected: true,
      doc: {
        format_kind: 'audio_vast',
        assets: {
          vast_tag: [{
            asset_type: 'vast',
            delivery_type: 'url',
            url: 'https://vast.example/audio.xml',
            vast_version: '4.3',
          }],
        },
      },
    },
    {
      label: 'audio VAST manifest rejects a missing exact asset version',
      expected: false,
      doc: {
        format_kind: 'audio_vast',
        assets: {
          vast_tag: [{
            asset_type: 'vast',
            delivery_type: 'url',
            url: 'https://vast.example/audio.xml',
          }],
        },
      },
    },
  ],
  '/schemas/core/creative-representation.json': [
    {
      label: 'audio VAST representation accepts an exact asset version',
      expected: true,
      doc: {
        representation_id: 'audio-vast-43',
        format_kind: 'audio_vast',
        source: { system: 'buyer-library', source_representation: 'VAST 4.3 audio' },
        assets: {
          vast_tag: [{
            asset_type: 'vast',
            delivery_type: 'url',
            url: 'https://vast.example/audio.xml',
            vast_version: '4.3',
          }],
        },
      },
    },
    {
      label: 'audio VAST representation rejects a missing exact asset version',
      expected: false,
      doc: {
        representation_id: 'audio-vast-unversioned',
        format_kind: 'audio_vast',
        source: { system: 'buyer-library', source_representation: 'Unversioned audio' },
        assets: {
          vast_tag: [{
            asset_type: 'vast',
            delivery_type: 'url',
            url: 'https://vast.example/audio.xml',
          }],
        },
      },
    },
  ],
  '/schemas/formats/canonical/image.json': [
    {
      label: 'size-mode mutex: width+height AND sizes[] rejected',
      expected: false,
      doc: { width: 300, height: 250, sizes: [{ width: 728, height: 90 }] },
    },
    {
      label: 'size-mode mutex: width+height AND min_width rejected',
      expected: false,
      doc: { width: 300, height: 250, min_width: 100 },
    },
    {
      label: 'size-mode mutex: sizes[] AND min_height rejected',
      expected: false,
      doc: { sizes: [{ width: 300, height: 250 }], min_height: 200 },
    },
    {
      label: 'fixed mode: width without height rejected',
      expected: false,
      doc: { width: 300 },
    },
    {
      label: 'fixed mode: width+height alone accepted',
      expected: true,
      doc: { width: 300, height: 250 },
    },
    {
      label: 'multi-size mode: sizes[] alone accepted',
      expected: true,
      doc: { sizes: [{ width: 300, height: 250 }, { width: 728, height: 90 }] },
    },
    {
      label: 'responsive mode: min/max range alone accepted',
      expected: true,
      doc: { min_width: 300, max_width: 970, min_height: 50, max_height: 250 },
    },
    {
      label: 'none mode: no size declared accepted (e.g., format-shape carrier)',
      expected: true,
      doc: {},
    },
    {
      label: 'fixed image accepts a non-empty unique pixel-ratio set',
      expected: true,
      doc: { width: 300, height: 250, pixel_ratios: [1, 1.5, 2] },
    },
    {
      label: 'pixel-ratio set rejects zero',
      expected: false,
      doc: { width: 300, height: 250, pixel_ratios: [0] },
    },
    {
      label: 'pixel-ratio set rejects duplicates',
      expected: false,
      doc: { width: 300, height: 250, pixel_ratios: [2, 2] },
    },
    {
      label: 'pixel-ratio set rejects an empty acceptance set',
      expected: false,
      doc: { width: 300, height: 250, pixel_ratios: [] },
    },
  ],
  '/schemas/core/assets/image-asset.json': [
    {
      label: 'image asset accepts positive pixel_ratio metadata',
      expected: true,
      doc: { asset_type: 'image', url: 'https://cdn.example/retina.png', width: 600, height: 500, pixel_ratio: 2 },
    },
    {
      label: 'image asset keeps pixel_ratio optional for inference and backward compatibility',
      expected: true,
      doc: { asset_type: 'image', url: 'https://cdn.example/legacy.png', width: 300, height: 250 },
    },
    {
      label: 'image asset rejects zero pixel_ratio',
      expected: false,
      doc: { asset_type: 'image', url: 'https://cdn.example/bad.png', width: 300, height: 250, pixel_ratio: 0 },
    },
  ],
  '/schemas/core/format-id.json': [
    {
      label: 'legacy parameterized image accepts dimensions plus pixel_ratio',
      expected: true,
      doc: { agent_url: 'https://creative.adcontextprotocol.org', id: 'display_image', width: 300, height: 250, pixel_ratio: 2 },
    },
    {
      label: 'legacy pixel_ratio requires dimensions',
      expected: false,
      doc: { agent_url: 'https://creative.adcontextprotocol.org', id: 'display_image', pixel_ratio: 2 },
    },
    {
      label: 'legacy pixel_ratio rejects zero',
      expected: false,
      doc: { agent_url: 'https://creative.adcontextprotocol.org', id: 'display_image', width: 300, height: 250, pixel_ratio: 0 },
    },
  ],
  '/schemas/formats/canonical/_base.json': [
    {
      label: 'any canonical image slot accepts pixel-ratio constraints',
      expected: true,
      doc: {
        slots: [
          { asset_group_id: 'main_image', asset_type: 'image', required: true, pixel_ratios: [1, 2] },
        ],
      },
    },
    {
      label: 'non-image canonical slots reject pixel-ratio constraints',
      expected: false,
      doc: {
        slots: [
          { asset_group_id: 'headline', asset_type: 'text', required: true, pixel_ratios: [2] },
        ],
      },
    },
    {
      label: 'carousel card slots accept pixel ratios for nested image media',
      expected: true,
      doc: {
        slots: [
          { asset_group_id: 'cards', asset_type: 'card', required: true, min: 2, max: 10, pixel_ratios: [1, 2] },
        ],
      },
    },
    {
      label: 'canonical image slots reject invalid density sets',
      expected: false,
      doc: {
        slots: [
          { asset_group_id: 'main_image', asset_type: 'image', required: true, pixel_ratios: [] },
        ],
      },
    },
    {
      label: 'image slots accept required rendition coverage',
      expected: true,
      doc: {
        slots: [
          {
            asset_group_id: 'main_image',
            asset_type: 'image',
            required: true,
            min: 2,
            max: 3,
            pixel_ratios: [1, 1.5, 2],
            required_pixel_ratios: [1, 2],
          },
        ],
      },
    },
    {
      label: 'required rendition coverage requires an accepted density set',
      expected: false,
      doc: {
        slots: [
          { asset_group_id: 'main_image', asset_type: 'image', required: true, required_pixel_ratios: [1, 2] },
        ],
      },
    },
    {
      label: 'required rendition coverage rejects duplicate densities',
      expected: false,
      doc: {
        slots: [
          {
            asset_group_id: 'main_image',
            asset_type: 'image',
            required: true,
            pixel_ratios: [1, 2],
            required_pixel_ratios: [1, 1],
          },
        ],
      },
    },
    {
      label: 'card slots cannot require a multi-rendition image set',
      expected: false,
      doc: {
        slots: [
          {
            asset_group_id: 'cards',
            asset_type: 'card',
            required: true,
            pixel_ratios: [1, 2],
            required_pixel_ratios: [1, 2],
          },
        ],
      },
    },
  ],
  '/schemas/core/assets/pixel-tracker-asset.json': [
    {
      label: 'minimal valid pixel_tracker (impression / img)',
      expected: true,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'impression',
        method: 'img',
        url: 'https://measurement.example.com/imp?cb={CACHEBUSTER}',
      },
    },
    {
      label: 'valid pixel_tracker with method:js (impression jstracker)',
      expected: true,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'impression',
        method: 'js',
        url: 'https://measurement.example.com/jstracker.js?cid={CREATIVE_ID}',
      },
    },
    {
      label: 'valid pixel_tracker for viewable_mrc_50',
      expected: true,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'viewable_mrc_50',
        method: 'img',
        url: 'https://measurement.example.com/mrc50?cid={CREATIVE_ID}',
      },
    },
    {
      label: 'valid pixel_tracker for click',
      expected: true,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'click',
        method: 'img',
        url: 'https://measurement.example.com/click?cid={CREATIVE_ID}',
      },
    },
    {
      label: 'valid pixel_tracker for AdCP audible_video_complete',
      expected: true,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'audible_video_complete',
        method: 'img',
        url: 'https://measurement.example.com/audible_complete?cid={CREATIVE_ID}',
      },
    },
    {
      label: 'valid pixel_tracker for 3.3 playback event start',
      expected: true,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'start',
        method: 'img',
        url: 'https://measurement.example.com/start?cid={CREATIVE_ID}',
      },
    },
    {
      label: 'valid pixel_tracker for 3.3 playback event first_quartile',
      expected: true,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'first_quartile',
        method: 'img',
        url: 'https://measurement.example.com/first_quartile?cid={CREATIVE_ID}',
      },
    },
    {
      label: 'valid pixel_tracker for 3.3 playback event midpoint',
      expected: true,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'midpoint',
        method: 'img',
        url: 'https://measurement.example.com/midpoint?cid={CREATIVE_ID}',
      },
    },
    {
      label: 'valid pixel_tracker for 3.3 playback event third_quartile',
      expected: true,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'third_quartile',
        method: 'img',
        url: 'https://measurement.example.com/third_quartile?cid={CREATIVE_ID}',
      },
    },
    {
      label: 'valid pixel_tracker for 3.3 playback event complete',
      expected: true,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'complete',
        method: 'img',
        url: 'https://measurement.example.com/complete?cid={CREATIVE_ID}',
      },
    },
    {
      label: 'VAST camelCase firstQuartile rejected (pixel_tracker events are snake_case)',
      expected: false,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'firstQuartile',
        method: 'img',
        url: 'https://measurement.example.com/q1?cid={CREATIVE_ID}',
      },
    },
    {
      label: 'playback event WITH custom_event_name rejected (only valid when event=custom)',
      expected: false,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'midpoint',
        custom_event_name: 'midpoint',
        method: 'img',
        url: 'https://measurement.example.com/mid?cid={CREATIVE_ID}',
      },
    },
    {
      label: 'valid pixel_tracker for 3.2 interim form: event=custom, custom_event_name=first_quartile',
      expected: true,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'custom',
        custom_event_name: 'first_quartile',
        method: 'img',
        url: 'https://measurement.example.com/q1?cid={CREATIVE_ID}',
      },
    },
    {
      label: 'valid pixel_tracker for custom event with custom_event_name',
      expected: true,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'custom',
        custom_event_name: 'engagement_3s',
        method: 'img',
        url: 'https://measurement.example.com/engagement?cid={CREATIVE_ID}',
      },
    },
    {
      label: 'event=custom WITHOUT custom_event_name rejected',
      expected: false,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'custom',
        method: 'img',
        url: 'https://measurement.example.com/custom_no_name',
      },
    },
    {
      label: 'event=impression WITH custom_event_name rejected (only valid when event=custom)',
      expected: false,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'impression',
        custom_event_name: 'should_not_be_here',
        method: 'img',
        url: 'https://measurement.example.com/imp',
      },
    },
    {
      label: 'invalid event enum value rejected',
      expected: false,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'totally_made_up_event',
        method: 'img',
        url: 'https://measurement.example.com/x',
      },
    },
    {
      label: 'invalid method enum value rejected',
      expected: false,
      doc: {
        asset_type: 'pixel_tracker',
        event: 'impression',
        method: 'server',
        url: 'https://measurement.example.com/x',
      },
    },
  ],
  '/schemas/creative/validate-input-result.json': [
    {
      label: 'validated_pass rejects violations',
      expected: false,
      doc: {
        target: { kind: 'canonical', id: 'image' },
        result_kind: 'validated_pass',
        violations: [{ rule: 'x', field: 'y' }],
      },
    },
    {
      label: 'unvalidatable_nondeterministic rejects violations',
      expected: false,
      doc: {
        target: { kind: 'product', id: 'p1' },
        result_kind: 'unvalidatable_nondeterministic',
        violations: [{ rule: 'x', field: 'y' }],
      },
    },
    {
      label: 'old shape with `ok` boolean rejected (no `result_kind`)',
      expected: false,
      doc: { target: { kind: 'canonical', id: 'image' }, ok: true },
    },
    {
      label: 'validated_fail with violations (positive control)',
      expected: true,
      doc: {
        target: { kind: 'product', id: 'p1' },
        result_kind: 'validated_fail',
        violations: [
          { rule: 'duration_ms_range', expected: '3000-90000', predicted: 95000, field: 'assets.video_main.duration_ms' },
        ],
      },
    },
  ],
};

let pass = 0;
let fail = 0;

for (const [schemaId, cases] of Object.entries(NEGATIVE_CASES)) {
  const validate = ajv.getSchema(schemaId);
  if (!validate) {
    console.error(`${RED}FAIL${RESET} schema ${schemaId} not loaded`);
    fail++;
    continue;
  }
  console.log(`\n${schemaId}`);
  for (const c of cases) {
    const got = validate(c.doc);
    if (got === c.expected) {
      console.log(`  ${GREEN}✓${RESET} ${c.label}`);
      pass++;
    } else {
      console.log(`  ${RED}✗${RESET} ${c.label} — got ${got}, want ${c.expected}`);
      if (validate.errors) {
        console.log(`    errors: ${JSON.stringify(validate.errors.slice(0, 2))}`);
      }
      fail++;
    }
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log(`${RED}❌ ${fail} negative-fixture regression(s)${RESET}`);
  process.exit(1);
}
console.log(`${GREEN}✅ All ${pass} negative fixtures behaved as expected.${RESET}`);
