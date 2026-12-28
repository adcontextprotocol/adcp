#!/usr/bin/env node
/**
 * Platform-agnosticism lint
 *
 * Enforces the rule in docs/spec-guidelines.md#platform-agnosticism: normative
 * schema field names and enum/const values MUST NOT represent a specific
 * vendor's version of a general concept. Vendor-specific fields belong under
 * `ext.{vendor}`.
 *
 * Scans `static/schemas/source/` and flags:
 *   - Property names containing known vendor tokens (outside ext.*)
 *   - Enum/const values containing known vendor tokens (outside ext.*)
 *
 * A value in an `if` condition is not a new value when the property it tests
 * is declared by $ref to an enum file (directly or as an anyOf/oneOf branch)
 * that holds the value and is allowlisted for it: the condition only selects
 * among values that file already defines. Such a value needs no entry of its
 * own.
 *
 * Note: title/description text is intentionally excluded. Vendor names in
 * prose descriptions are permitted per spec-guidelines.md — e.g., explaining
 * that a field accepts Google Merchant Center format is legitimate context,
 * not platform lock-in.
 *
 * Exit codes:
 *   0 — no violations
 *   1 — violations found
 */

const fs = require('fs');
const path = require('path');

// --schemas-dir <dir> checks another tree (the CLI tests use fixture trees).
const SCHEMAS_DIR_ARG = process.argv.indexOf('--schemas-dir');
const SCHEMA_BASE_DIR = SCHEMAS_DIR_ARG > 0
  ? path.resolve(process.argv[SCHEMAS_DIR_ARG + 1])
  : path.join(__dirname, '../static/schemas/source');

// Vendor tokens that indicate platform-specific content when used in a property
// name or enum/const value. Matched on whole-token boundaries (_, start, end).
const VENDOR_TOKENS = [
  'gam', 'ttd',
  'google', 'amazon', 'apple', 'microsoft',
  'meta', 'facebook', 'instagram',
  'openai', 'anthropic',
  'nielsen', 'scope3', 'roku',
  'linkedin',
];

// Pre-compiled regexes for each vendor token (avoids recompiling per-value).
const VENDOR_REGEXES = new Map(
  VENDOR_TOKENS.map(t => [t, new RegExp(`(^|_)${t}(_|$)`)])
);

// Property names that contain a vendor token but are explicitly allowed
// because they reference a canonical external identifier space, not a
// vendor-specific version of a general concept.
// Add entries with justification as comments.
const FIELD_ALLOWLIST = new Set([
  'apple_podcast_id', // Apple Podcasts is the canonical podcast platform ID namespace.
  'apple_id',         // Apple App Store ID — the canonical identifier for App Store items.
  'nielsen_dma',      // Nielsen DMA is the industry-standard geographic division, not "Nielsen's version of geography".
]);

// Enum / const values that contain a vendor token but are explicitly allowed.
// Uses path-qualified entries: each entry must match BOTH value and the schema
// file path (path-suffix or exact match). Flat-value allowlisting is
// insufficient because the same token may be legitimate in one enum but a
// violation in another — e.g., "roku" is a valid genre taxonomy identifier in
// genre-taxonomy.json but would be a violation in a targeting-method enum.
//
// pathContains is matched as: relPath === e.pathContains OR
// relPath.endsWith('/' + e.pathContains). This is a path-separator-aware
// suffix check — it matches the exact relative path or a path ending with
// /<pathContains>, preventing substring collisions (e.g., 'subbrand.json'
// would NOT match a pathContains of 'brand.json').
//
// When adding an entry, include:
//   - value:       the exact enum/const string
//   - pathContains: exact relative path or path suffix (e.g., 'enums/identifier-types.json')
//   - comment:     one-line justification (inline below)
const ENUM_VALUE_ALLOWLIST = [
  // brand.json — store property: platform names ARE the canonical app-store
  // identifiers; no platform-neutral alternative name exists.
  { value: 'apple',  pathContains: 'brand.json' },
  { value: 'google', pathContains: 'brand.json' },
  { value: 'amazon', pathContains: 'brand.json' },
  { value: 'roku',   pathContains: 'brand.json' },

  // brand/verify-brand-claim-request.json — store enum mirrors brand.json's
  // properties[].store (when claim_type=property). Factoring into a shared
  // enums/property-store.json is tracked as cleanup; same canonical-identifier
  // justification applies.
  { value: 'apple',  pathContains: 'brand/verify-brand-claim-request.json' },
  { value: 'google', pathContains: 'brand/verify-brand-claim-request.json' },
  { value: 'amazon', pathContains: 'brand/verify-brand-claim-request.json' },
  { value: 'roku',   pathContains: 'brand/verify-brand-claim-request.json' },

  // brand/verify-brand-claims-request.json — bulk variant mirrors the same
  // store enum; same canonical-identifier justification applies.
  { value: 'apple',  pathContains: 'brand/verify-brand-claims-request.json' },
  { value: 'google', pathContains: 'brand/verify-brand-claims-request.json' },
  { value: 'amazon', pathContains: 'brand/verify-brand-claims-request.json' },
  { value: 'roku',   pathContains: 'brand/verify-brand-claims-request.json' },

  // brand.json — feed_format now $refs enums/feed-format.json (no inline enum
  // values), so the canonical feed-format.json entries below cover it.

  // enums/demographic-system.json — Nielsen notation IS the industry-standard
  // demographic audience measurement vocabulary (parallel to Nielsen DMA).
  { value: 'nielsen', pathContains: 'enums/demographic-system.json' },

  // enums/demographic-system.json — Nielsen Audio (ex-Arbitron) is the US
  // radio audience notation, same standing as Nielsen TV notation above
  // (WG-ratified via adcp#6139).
  { value: 'nielsen_audio', pathContains: 'enums/demographic-system.json' },

  // enums/device-platform.json — Roku OS is a distinct CTV operating system
  // name, same as tvos, fire_os, tizen, webos.
  { value: 'roku_os', pathContains: 'enums/device-platform.json' },

  // enums/feed-format.json — widely-adopted open interchange formats.
  { value: 'google_merchant_center', pathContains: 'enums/feed-format.json' },
  { value: 'facebook_catalog',       pathContains: 'enums/feed-format.json' },
  // linkedin_jobs names LinkedIn's job-listing feed format, the canonical format
  // for ATS/job-board integrations — parallel to google_merchant_center for retail.
  { value: 'linkedin_jobs', pathContains: 'enums/feed-format.json' },
  // openai_product_feed — OpenAI Commerce product feed for ChatGPT shopping;
  // approved as a canonical feed format per #3456 (@bokelley). Same open-spec
  // justification as the other named formats. (tiktok_shop / pinterest_catalog
  // need no entry — 'tiktok'/'pinterest' are not vendor tokens.)
  { value: 'openai_product_feed', pathContains: 'enums/feed-format.json' },

  // enums/genre-taxonomy.json — platform taxonomy system identifiers, comparable
  // to gracenote and eidr. Note: bare 'roku' is inconsistent with the {vendor}_genres
  // pattern; rename to 'roku_genres' is a breaking change tracked in #3457.
  { value: 'apple_genres',  pathContains: 'enums/genre-taxonomy.json' },
  { value: 'google_genres', pathContains: 'enums/genre-taxonomy.json' },
  { value: 'amazon_genres', pathContains: 'enums/genre-taxonomy.json' },
  { value: 'roku',          pathContains: 'enums/genre-taxonomy.json' },

  // enums/identifier-types.json — canonical app-store and platform ID namespaces.
  // It holds the 3.x distribution identifier types too, merged in 4.0.
  { value: 'apple_app_store_id', pathContains: 'enums/identifier-types.json' },
  { value: 'google_play_id',     pathContains: 'enums/identifier-types.json' },
  { value: 'roku_store_id',      pathContains: 'enums/identifier-types.json' },
  { value: 'apple_tv_bundle',    pathContains: 'enums/identifier-types.json' },
  { value: 'apple_podcast_id',   pathContains: 'enums/identifier-types.json' },
  { value: 'amazon_music_id',    pathContains: 'enums/identifier-types.json' },
  { value: 'amazon_title_id',    pathContains: 'enums/identifier-types.json' },
  { value: 'roku_channel_id',    pathContains: 'enums/identifier-types.json' },
  // Social platform account and Page identifiers are each platform's own ID
  // namespace for a creator's channel, as roku_channel_id is for Roku (#8992).
  { value: 'instagram_account_id', pathContains: 'enums/identifier-types.json' },
  { value: 'instagram_handle',     pathContains: 'enums/identifier-types.json' },
  { value: 'facebook_page_id',     pathContains: 'enums/identifier-types.json' },
  { value: 'facebook_page_handle', pathContains: 'enums/identifier-types.json' },

  // enums/metro-system.json — Nielsen DMA is the industry-standard geographic
  // division (same justification as FIELD_ALLOWLIST entry).
  { value: 'nielsen_dma', pathContains: 'enums/metro-system.json' },

  // Geographic place schemas — registered external catalog identifier spaces.
  // These values select the namespace in which stable place IDs are interpreted;
  // they do not expose a vendor-specific version of an AdCP resource.
  { value: 'google_ads',    pathContains: 'core/geo-place-system.json' },
  { value: 'microsoft_ads', pathContains: 'core/geo-place-system.json' },
  { value: 'google_ads',    pathContains: 'core/geo-place-area.json' },
  { value: 'microsoft_ads', pathContains: 'core/geo-place-area.json' },
  { value: 'google_ads',    pathContains: 'core/get-geo-place-resolution-response.json' },
  { value: 'microsoft_ads', pathContains: 'core/get-geo-place-resolution-response.json' },
];

function findJSONFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findJSONFiles(full));
    else if (entry.name.endsWith('.json')) out.push(full);
  }
  return out;
}

function containsVendorToken(name) {
  const lower = name.toLowerCase();
  for (const [token, re] of VENDOR_REGEXES) {
    if (re.test(lower)) return token;
  }
  return null;
}

const enumFiles = new Map();
function enumHolds(enumRel, value) {
  if (!enumFiles.has(enumRel)) {
    let values = [];
    try {
      const schema = JSON.parse(fs.readFileSync(path.join(SCHEMA_BASE_DIR, enumRel), 'utf8'));
      if (Array.isArray(schema.enum)) values = schema.enum;
    } catch { /* a missing enum file holds no values */ }
    enumFiles.set(enumRel, new Set(values));
  }
  return enumFiles.get(enumRel).has(value);
}

function isEnumValueAllowed(value, relPath) {
  return ENUM_VALUE_ALLOWLIST.some(
    e => e.value === value &&
      (relPath === e.pathContains || relPath.endsWith('/' + e.pathContains))
  );
}

// Enum files a property declaration names by $ref, directly or as an
// anyOf/oneOf branch, as paths relative to the schema root.
function enumFileRefs(declaration) {
  if (!declaration || typeof declaration !== 'object') return [];
  const refs = [declaration.$ref];
  for (const k of ['anyOf', 'oneOf']) {
    if (Array.isArray(declaration[k])) refs.push(...declaration[k].map(branch => branch && branch.$ref));
  }
  return refs
    .filter(ref => typeof ref === 'string' && /^\/schemas\/enums\/[^#]+\.json$/.test(ref))
    .map(ref => ref.slice('/schemas/'.length));
}

function walkSchema(node, ctx) {
  if (!node || typeof node !== 'object') return;

  if (node.properties && typeof node.properties === 'object') {
    for (const [key, sub] of Object.entries(node.properties)) {
      ctx.onPropertyName(key, ctx.path.concat(key));
      // Do not recurse into ext — the ext namespace is explicitly vendor-scoped.
      if (key === 'ext') continue;
      walkSchema(sub, { ...ctx, path: ctx.path.concat(key) });
    }
  }

  // Enum and const value scanning.
  if (Array.isArray(node.enum)) {
    for (const v of node.enum) {
      if (typeof v === 'string') ctx.onEnumValue(v, ctx.path, ctx.knownIn);
    }
  }
  if (typeof node.const === 'string') {
    ctx.onEnumValue(node.const, ctx.path, ctx.knownIn);
  }

  // Properties declared here or by an enclosing schema, for the `if`
  // conditions of this node and of its combinator branches.
  const declared = { ...ctx.declared, ...(node.properties || {}) };
  const inner = { ...ctx, declared, knownIn: undefined };
  for (const k of ['items', 'additionalProperties', 'then', 'else', 'not']) {
    if (node[k] && typeof node[k] === 'object') walkSchema(node[k], inner);
  }
  if (node.if && typeof node.if === 'object') {
    const { properties: tested, ...rest } = node.if;
    walkSchema(rest, inner);
    if (tested && typeof tested === 'object') {
      for (const [key, sub] of Object.entries(tested)) {
        ctx.onPropertyName(key, ctx.path.concat(key));
        walkSchema(sub, { ...inner, path: ctx.path.concat(key), knownIn: enumFileRefs(declared[key]) });
      }
    }
  }
  for (const k of ['oneOf', 'anyOf', 'allOf']) {
    if (Array.isArray(node[k])) {
      for (const item of node[k]) walkSchema(item, inner);
    }
  }
  if (node.patternProperties && typeof node.patternProperties === 'object') {
    for (const sub of Object.values(node.patternProperties)) walkSchema(sub, ctx);
  }
  for (const defsKey of ['$defs', 'definitions']) {
    if (node[defsKey] && typeof node[defsKey] === 'object') {
      for (const def of Object.values(node[defsKey])) walkSchema(def, ctx);
    }
  }
  // Intentionally skip node.examples and node.default — example payloads and
  // default values are user-data samples, not normative value enumerations.
}

function lint() {
  const files = findJSONFiles(SCHEMA_BASE_DIR);
  const fieldViolations = [];
  const enumViolations = [];
  const seen = new Set();

  for (const file of files) {
    let schema;
    try {
      schema = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      console.error(`Skipping ${path.relative(SCHEMA_BASE_DIR, file)}: ${e.message}`);
      continue;
    }
    const rel = path.relative(SCHEMA_BASE_DIR, file);
    walkSchema(schema, {
      path: [],
      onPropertyName: (name, pathArr) => {
        if (FIELD_ALLOWLIST.has(name)) return;
        const token = containsVendorToken(name);
        if (!token) return;
        const key = `field:${rel}:${pathArr.join('.')}`;
        if (seen.has(key)) return;
        seen.add(key);
        fieldViolations.push({ file: rel, fieldPath: pathArr.join('.'), field: name, token });
      },
      onEnumValue: (value, pathArr, knownIn) => {
        if (isEnumValueAllowed(value, rel)) return;
        if ((knownIn || []).some(enumRel => enumHolds(enumRel, value) && isEnumValueAllowed(value, enumRel))) return;
        const token = containsVendorToken(value);
        if (!token) return;
        const key = `enum:${rel}:${pathArr.join('.')}:${value}`;
        if (seen.has(key)) return;
        seen.add(key);
        enumViolations.push({ file: rel, fieldPath: pathArr.join('.'), value, token });
      },
    });
  }

  const cyan  = s => `\x1b[36m${s}\x1b[0m`;
  const red   = s => `\x1b[31m${s}\x1b[0m`;
  const green = s => `\x1b[32m${s}\x1b[0m`;

  console.log(cyan('🧪 Platform-agnosticism lint'));
  console.log(cyan('=============================='));
  console.log(`Scanned ${files.length} schema files.`);
  console.log(`Checked: property names, enum values, const values (${VENDOR_TOKENS.length} vendor tokens: ${VENDOR_TOKENS.join(', ')}).`);
  console.log(`Note: title/description text intentionally excluded — see docs/spec-guidelines.md.\n`);

  const total = fieldViolations.length + enumViolations.length;

  if (total === 0) {
    console.log(green(`✅ No violations.`));
    process.exit(0);
  }

  console.error(red(`\n❌ ${total} violation(s) found:\n`));
  for (const v of fieldViolations) {
    console.error(`  ${v.file}`);
    console.error(`    Property ${red(v.field)} (token: ${v.token}) at ${v.fieldPath}`);
    console.error(`    Fix: move to ext.${v.token} — see docs/spec-guidelines.md#platform-agnosticism\n`);
  }
  for (const v of enumViolations) {
    console.error(`  ${v.file}`);
    console.error(`    Enum/const value ${red(v.value)} (token: ${v.token}) near ${v.fieldPath || 'root'}`);
    console.error(`    Fix: use a vendor-neutral value or add to ENUM_VALUE_ALLOWLIST with`);
    console.error(`    a path-qualified justification — see docs/spec-guidelines.md#platform-agnosticism\n`);
  }
  process.exit(1);
}

lint();
