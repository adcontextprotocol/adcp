#!/usr/bin/env node

/**
 * Build script for AdCP schema versioning
 *
 * This script has two modes:
 *
 * 1. Development build (default): `npm run build:schemas`
 *    - Rebuilds only dist/schemas/latest/ with current source schemas
 *    - Preserves existing released version directories (e.g., 2.5.0/)
 *    - Updates symlinks to point to appropriate versions
 *
 * 2. Release build: `npm run build:schemas -- --release`
 *    - Creates a new versioned directory (e.g., dist/schemas/2.6.0/)
 *    - Updates major/minor symlinks to point to new release
 *    - Also updates latest/ to match the release
 *
 * Schema paths:
 * - /schemas/latest/     - Current development schemas (rebuilt on every build)
 * - /schemas/{version}/  - Released versions (only created with --release)
 * - /schemas/v{major}/   - Points to latest release of that major version
 * - /schemas/v{major}.{minor}/ - Points to latest release of that minor version
 *
 * Extension handling:
 * - Extensions are auto-discovered from static/schemas/source/extensions/
 * - Each extension has valid_from/valid_until to specify compatible AdCP versions
 * - The build generates extensions/index.json with extensions valid for the target version
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const semver = require('semver');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const {
  MCP_PROTOCOL_VERSION,
  generateMcpSchemaProjection,
} = require('./mcp-schema-projection.cjs');
const {
  taskStatusSchemas,
  taskResponseRel,
  completedBodyRel,
  generatedSchemaDocuments,
  readSourceSchemaDocument,
} = require('./task-responses.cjs');

// The repository tree the build reads and writes. `--root <dir>` points a
// command-line build at another tree with the same layout (tests build a
// small fixture this way); it is honored only when this file is the entry
// point, so modules that require it always see this repository.
const DEFAULT_REPO_ROOT = path.join(__dirname, '..');
function repoRootFromArgs(argv) {
  const index = argv.indexOf('--root');
  if (index === -1) return DEFAULT_REPO_ROOT;
  if (!argv[index + 1]) throw new Error('--root requires a directory argument');
  return path.resolve(argv[index + 1]);
}
const REPO_ROOT = require.main === module ? repoRootFromArgs(process.argv.slice(2)) : DEFAULT_REPO_ROOT;
// scripts/built-schemas.cjs locks and stamps this repository's
// dist/schemas/latest; a build of another tree must not touch either.
const BUILDS_THIS_REPOSITORY = REPO_ROOT === DEFAULT_REPO_ROOT;

const SOURCE_DIR = path.join(REPO_ROOT, 'static/schemas/source');
const DIST_DIR = path.join(REPO_ROOT, 'dist/schemas');
const PACKAGE_JSON = path.join(REPO_ROOT, 'package.json');
const SKILLS_DIR = path.join(REPO_ROOT, 'skills');
const SCHEMA_ORIGIN = 'https://adcontextprotocol.org';

function resolveBuildTimestamp(env = process.env, now = new Date()) {
  if (env.SOURCE_DATE_EPOCH === undefined) return now.toISOString();
  if (!/^\d+$/.test(env.SOURCE_DATE_EPOCH)) {
    throw new Error('SOURCE_DATE_EPOCH must be an integer number of seconds since the Unix epoch');
  }
  const date = new Date(Number(env.SOURCE_DATE_EPOCH) * 1000);
  if (Number.isNaN(date.getTime())) {
    throw new Error('SOURCE_DATE_EPOCH is outside the supported date range');
  }
  return date.toISOString();
}

const BUILD_TIMESTAMP = resolveBuildTimestamp();
const BUILD_DATE = BUILD_TIMESTAMP.slice(0, 10);

// Active MCP role catalogs intentionally use explicit tool sets. Protocol
// tags alone are not sufficient: creative construction is historically tagged
// media-buy, while a seller-hosted media-buy role also needs account, task,
// governance, reporting, and separately-synced creative operations.
const MCP_ROLE_PROFILE_TOOLS = {
  'media-buy': [
    'accept_proposal',
    'buy_products',
    'control_media_buy',
    'decline_proposals',
    'get_account_financials',
    'get_adcp_capabilities',
    'get_media_buy_delivery',
    'get_media_buys',
    'get_principal',
    'get_reporting_status',
    'get_task_status',
    'list_accounts',
    'list_collections',
    'list_creatives',
    'list_products',
    'list_tasks',
    'log_event',
    'provide_performance_feedback',
    'refine_proposals',
    'report_usage',
    'request_proposals',
    'sync_accounts',
    'sync_principal',
    'sync_audiences',
    'sync_catalogs',
    'sync_creatives',
    'sync_event_sources',
    'sync_governance',
    'sync_reporting_status',
    'sync_reporting_receipts',
  ],
  creative: [
    'build_creative',
    'get_account_financials',
    'get_adcp_capabilities',
    'get_creative_delivery',
    'get_creative_features',
    'get_task_status',
    'list_accounts',
    'list_creatives',
    'list_tasks',
    'list_transformers',
    'preview_creative',
    'report_usage',
    'sync_accounts',
    'sync_agent_notification_configs',
    'sync_catalogs',
    'sync_creatives',
    'sync_governance',
    'validate_input',
  ],
};
// Role-profile tools introduced by a later minor. Each joins its role catalog
// once the package enters that line (the build rejects inactive tools), so a
// version bump never needs a hand edit to the base lists above.
const MCP_ROLE_PROFILE_LINE_TOOLS = {
  'media-buy': {
    '3.3.0': ['list_proposals', 'report_media_buy_issue', 'get_media_buy_issue', 'request_account'],
  },
  creative: {
    '3.3.0': ['request_account'],
  },
};

/** The role profile's tools for an active surface version, in catalog order. */
function mcpRoleProfileTools(profileName, surfaceVersion) {
  const lineTools = Object.entries(MCP_ROLE_PROFILE_LINE_TOOLS[profileName] || {})
    .filter(([addedIn]) => semver.lte(addedIn, surfaceVersion))
    .flatMap(([, toolNames]) => toolNames);
  return [...MCP_ROLE_PROFILE_TOOLS[profileName], ...lineTools];
}

/** Compatibility scope label for a role profile, e.g. `active-3.3-only`. */
function mcpRoleProfileCompatibilityScope(surfaceVersion) {
  return `active-${semver.major(surfaceVersion)}.${semver.minor(surfaceVersion)}-only`;
}

const MCP_ROLE_PROFILE_TASK_RESULT_OVERRIDES = {
  'media-buy': ['media_buy_delivery'],
  creative: [],
};

/**
 * Turn a source-form schema URI into its canonical published identity.
 * Source schemas intentionally use `/schemas/...` paths for local authoring;
 * emitted artifacts use exact-version HTTPS URIs so their identity and refs
 * do not depend on whether the retrieval URI was http(s) or file://.
 */
function canonicalPublishedSchemaUri(uri, version) {
  if (typeof uri !== 'string' || !uri.startsWith('/schemas/')) return uri;
  const versionPrefix = `/schemas/${version}/`;
  return uri.startsWith(versionPrefix)
    ? `${SCHEMA_ORIGIN}${uri}`
    : `${SCHEMA_ORIGIN}${versionPrefix}${uri.slice('/schemas/'.length)}`;
}

/** Mutates schema objects, canonicalizing only URI-bearing schema keywords. */
function canonicalizePublishedSchemaUris(node, version) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    for (const item of node) canonicalizePublishedSchemaUris(item, version);
    return node;
  }
  for (const [key, value] of Object.entries(node)) {
    if ((key === '$id' || key === '$ref' || key === '$schema') && typeof value === 'string') {
      node[key] = canonicalPublishedSchemaUri(value, version);
    } else {
      canonicalizePublishedSchemaUris(value, version);
    }
  }
  return node;
}

function transformPublishedSchemaText(content, version) {
  const schema = JSON.parse(content);
  canonicalizePublishedSchemaUris(schema, version);
  return `${JSON.stringify(schema, null, 2)}\n`;
}

// Keep generated file-based discovery aligned with the CDN and server
// middleware (tests/schema-release-status.test.ts enforces this). Exact
// artifacts remain available, but non-selectable releases must never win
// latest/major/minor aliases. 3.2.0 is the permanently withdrawn June 2026
// accidental cut; 3.2 GA ships as 3.2.1 (.changeset/withdrawn-release.json).
// 3.2.0-rc.5 and 3.3.0-rc.1 are committed candidates that were superseded
// without publication (RELEASING.md, "Superseding an unpublishable committed
// prerelease").
const RELEASE_STATUS_OVERRIDES = new Map([
  ['3.1.3', 'withdrawn'],
  ['3.2.0-rc.5', 'unpublished'],
  ['3.2.0', 'unpublished'],
  ['3.3.0-rc.1', 'unpublished'],
]);

function isSelectableRelease(version) {
  return !RELEASE_STATUS_OVERRIDES.has(version);
}

// A prerelease is superseded by the first selectable stable release on its
// minor line that is newer than it. Withdrawn/unpublished stable numbers
// (e.g. 3.2.0) never supersede anything, so 3.2.0-rc.N resolves to 3.2.1.
function supersedingStableVersion(version, knownVersions = []) {
  const parsed = semver.parse(version);
  if (!parsed || parsed.prerelease.length === 0) return undefined;
  return knownVersions
    .filter((candidate) => {
      if (!isSelectableRelease(candidate)) return false;
      const stable = semver.parse(candidate);
      return stable
        && stable.prerelease.length === 0
        && stable.major === parsed.major
        && stable.minor === parsed.minor
        && semver.gt(candidate, version);
    })
    .sort(semver.compare)[0];
}

// Parse command line arguments
const args = process.argv.slice(2);
const isRelease = args.includes('--release');

function getVersion() {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8'));
  return pkg.version;
}

/**
 * Get all released version directories in dist/schemas/
 * Returns array sorted by semver (descending)
 */
function getAllReleasedVersions() {
  if (!fs.existsSync(DIST_DIR)) {
    return [];
  }

  const entries = fs.readdirSync(DIST_DIR, { withFileTypes: true });
  return entries
    .filter(e => e.isDirectory()
      && semver.valid(e.name) !== null
      && semver.prerelease(e.name) === null
      && isSelectableRelease(e.name))
    .map(e => e.name)
    .sort(semver.rcompare);
}

function getAllSchemaVersions() {
  if (!fs.existsSync(DIST_DIR)) {
    return [];
  }

  const entries = fs.readdirSync(DIST_DIR, { withFileTypes: true });
  return entries
    .filter(e => e.isDirectory() && semver.valid(e.name) !== null)
    .map(e => e.name)
    .sort(semver.rcompare);
}

/**
 * Find the latest released version directory in dist/schemas/
 * Returns null if no released versions exist
 */
function findLatestReleasedVersion() {
  const versions = getAllReleasedVersions();
  return versions[0] || null;
}

/**
 * Get the latest patch version for each minor version series
 * e.g., for [2.6.0, 2.5.1, 2.5.0], returns { '2.6': '2.6.0', '2.5': '2.5.1' }
 */
function getLatestPatchPerMinor() {
  const versions = getAllReleasedVersions();
  const latestPerMinor = {};

  for (const version of versions) {
    const minor = getMinorVersion(version);
    // Since versions are sorted descending, first one wins
    if (!latestPerMinor[minor]) {
      latestPerMinor[minor] = version;
    }
  }

  return latestPerMinor;
}

function getMajorVersion(version) {
  return version.split('.')[0];
}

function getMinorVersion(version) {
  const parts = version.split('.');
  if (parts.length < 2) {
    throw new Error(`Invalid semantic version: ${version}. Expected format: major.minor.patch`);
  }
  return `${parts[0]}.${parts[1]}`;
}

function getReleaseMetadata(version, knownVersions = []) {
  if (version === 'latest') {
    return {
      stability: 'development',
      prerelease: false,
      deprecated: false,
    };
  }

  const statusOverride = RELEASE_STATUS_OVERRIDES.get(version);
  if (statusOverride === 'withdrawn') {
    return {
      stability: 'withdrawn',
      prerelease: false,
      deprecated: true,
      withdrawn: true,
    };
  }
  if (statusOverride === 'unpublished') {
    return {
      stability: 'unpublished',
      prerelease: String(version).includes('-'),
      deprecated: false,
      published: false,
    };
  }
  if (String(version).startsWith('2.')) {
    return {
      stability: 'stable',
      prerelease: false,
      deprecated: true,
    };
  }

  const match = String(version).match(/^\d+\.\d+\.\d+(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) {
    throw new Error(`Invalid semantic version: ${version}. Expected format: major.minor.patch[-prerelease]`);
  }

  const prerelease = match[1] || '';
  if (!prerelease) {
    return {
      stability: 'stable',
      prerelease: false,
      deprecated: false,
    };
  }

  const label = prerelease.split('.')[0].toLowerCase();
  const supersededBy = supersedingStableVersion(String(version), knownVersions);
  const metadata = {
    stability: label === 'rc' ? 'rc' : label === 'beta' ? 'beta' : 'prerelease',
    prerelease: true,
    deprecated: Boolean(supersededBy),
  };
  if (supersededBy) {
    metadata.superseded_by = supersededBy;
  }
  return metadata;
}

function buildRootSchemaDiscovery() {
  const stableVersions = getAllReleasedVersions();
  const allVersions = getAllSchemaVersions();
  const latestStable = stableVersions[0] || null;
  const latestByMajor = {};
  const latestByMinor = {};
  const aliases = {};

  for (const version of stableVersions) {
    const major = getMajorVersion(version);
    const minor = getMinorVersion(version);
    if (!latestByMajor[major]) {
      latestByMajor[major] = version;
      aliases[`v${major}`] = version;
    }
    if (!latestByMinor[minor]) {
      latestByMinor[minor] = version;
      aliases[`v${minor}`] = version;
    }
  }

  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: `${SCHEMA_ORIGIN}/schemas/index.json`,
    title: 'AdCP Schema Discovery',
    description: 'Root discovery document for file-based AdCP schema consumers. Use latest_stable or a major/minor alias target instead of choosing by directory listing.',
    latest: latestStable,
    latest_stable: latestStable,
    channel: 'stable',
    aliases,
    latest_by_major: latestByMajor,
    latest_by_minor: latestByMinor,
    versions: allVersions.map((version) => ({
      version,
      ...getReleaseMetadata(version, allVersions),
      path: `/schemas/${version}/`,
      index: `/schemas/${version}/index.json`,
    })),
  };
}

function writeRootSchemaDiscovery() {
  const discovery = buildRootSchemaDiscovery();
  ensureDir(DIST_DIR);

  fs.writeFileSync(
    path.join(DIST_DIR, 'index.json'),
    JSON.stringify(discovery, null, 2) + '\n',
    'utf8'
  );

  fs.writeFileSync(
    path.join(DIST_DIR, 'latest.json'),
    JSON.stringify({
      latest: discovery.latest_stable,
      latest_stable: discovery.latest_stable,
      channel: 'stable',
      path: discovery.latest_stable ? `/schemas/${discovery.latest_stable}/` : null,
      index: discovery.latest_stable ? `/schemas/${discovery.latest_stable}/index.json` : null,
    }, null, 2) + '\n',
    'utf8'
  );
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

// ── Mutating-request idempotency lint ───────────────────────────────
//
// Every mutating AdCP request MUST declare `idempotency_key` in its
// top-level `required` array, per v3-readiness.mdx §"idempotency_key
// required on all mutating requests," release-notes.mdx 3.0 entry, and
// adcontextprotocol/adcp#2315. This is enforced at the storyboard layer
// by scripts/build-compliance.cjs (see #2372). This complementary lint
// enforces it at the *schema* layer — so a new mutating request schema
// can't ship without the required field, which would silently bypass the
// storyboard lint (the storyboard lint only fails when a storyboard
// declares sample_request but omits the key; if the schema never
// required it, the storyboard lint sees the task as non-mutating and
// passes).
//
// A request schema is considered non-mutating if it does not explicitly
// declare `x-mutates-state: true` and:
//   1. Its basename matches a read-only verb pattern
//      (`get-`, `list-`, `check-`, `validate-`, `preview-`, optionally
//      prefixed by a domain like `si-get-*`), OR
//   2. It's one of a short allowlist of core/utility request types that
//      don't represent operations (pagination, package, tasks-*,
//      comply-test-controller, context-match, identity-match), OR
//   3. Its `$comment` or `description` contains the phrase
//      "naturally idempotent" (case-insensitive) — the explicit exemption
//      pattern documented in sponsored-intelligence/si-terminate-session-request.json.
//
// Otherwise the schema's top-level `required` array MUST include
// `idempotency_key`.

// Read-only verb pattern. Anchored to the start so tools like
// `create-collection-list-request.json` aren't mis-classified as read-only
// because they happen to contain `-list-` mid-name. An optional single-word
// domain prefix (e.g., `si-get-`, `tasks-list-`) is allowed; the prefix MUST
// be a single hyphen-free token, ruling out compound names like
// `create-collection-list-`.
const READ_ONLY_VERB_PATTERN = /^(?:[a-z]+-)?(get|list|check|validate|preview|search)-/;
const NON_OPERATION_ALLOWLIST = new Set([
  // Embedded input types / utility request shapes that aren't operations
  // themselves — they're referenced via $ref from operation schemas.
  'pagination-request.json',
  'package-request.json',
  // Webhook payload delivered to approval_webhook, not an agent operation.
  'creative-approval-request.json',
  // Read-only evaluation operations (TMP matching — no state mutation).
  'context-match-request.json',
  'identity-match-request.json',
]);
// Note: tasks-get-request.json and tasks-list-request.json are matched by
// READ_ONLY_VERB_PATTERN via the "-get-" / "-list-" fragments — no
// explicit allowlist entry needed.
//
// Note: comply-test-controller-request.json IS mutating (force_*_status,
// simulate_*) but carries an explicit "naturally idempotent" marker in
// its description — replays converge to the same observable state because
// the target state is part of the payload. It passes the lint via the
// hasNaturallyIdempotentMarker path, not the allowlist.

function isNonMutatingRequestBasename(basename) {
  if (READ_ONLY_VERB_PATTERN.test(basename)) return true;
  if (NON_OPERATION_ALLOWLIST.has(basename)) return true;
  return false;
}

function hasNaturallyIdempotentMarker(schema) {
  const haystack = String(schema.$comment || '') + ' ' + String(schema.description || '');
  return /naturally idempotent/i.test(haystack);
}

function isExplicitKeyOptionalCompatibilityOperation(schema) {
  if (schema['x-idempotency-key-required'] !== false) return false;

  const isDeprecatedGetProductsFacade = (
    schema.$id === '/schemas/media-buy/get-products-request.json'
    && schema['x-operation-family'] === 'get_products'
    && schema['x-deprecated-in'] === '3.2.0'
  );
  const isCreativeFeaturesMigration = (
    schema.$id === '/schemas/creative/get-creative-features-request.json'
    && schema.properties?.idempotency_key
  );

  return isDeprecatedGetProductsFacade || isCreativeFeaturesMigration;
}

// Classify a request schema as mutating or non-mutating using the same rules
// the lint enforces. Returns true if the operation mutates state.
//
// Read-only verb basenames (get-/list-/check-/validate-/preview-) and the
// NON_OPERATION_ALLOWLIST entries are non-mutating utility shapes.
// Anything else is a state-changing operation: it MUST either declare
// idempotency_key in `required`, carry a "naturally idempotent" marker
// (which means it uses a different idempotency key like session_id), or be a
// specifically reviewed stable-3.x compatibility operation staging the
// required-key contract for the next major. All forms remain mutating.
//
// Used by both lintMutatingRequestsRequireIdempotencyKey and the manifest
// generator — single source of truth for "is this a mutating tool?".
function classifyRequestMutating(filePath) {
  const schema = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (schema['x-mutates-state'] === true) return true;
  return !isNonMutatingRequestBasename(path.basename(filePath));
}

function lintMutatingRequestsRequireIdempotencyKey(sourceDir) {
  const violations = [];
  function walk(d) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) {
        // Skip extensions/ and bundled/ — extension schemas manage their
        // own idempotency semantics per the extension registry, and
        // bundled/ is generated output.
        if (entry.name === 'extensions' || entry.name === 'bundled') continue;
        walk(p);
        continue;
      }
      if (!entry.name.endsWith('-request.json')) continue;
      let schema;
      try { schema = JSON.parse(fs.readFileSync(p, 'utf8')); }
      catch { continue; }
      if (schema['x-mutates-state'] !== true && isNonMutatingRequestBasename(entry.name)) continue;
      const required = Array.isArray(schema.required) ? schema.required : [];
      if (required.includes('idempotency_key')) continue;
      if (hasNaturallyIdempotentMarker(schema)) continue;
      // Stable 3.x compatibility operations may stage a required-key contract
      // for the next major. This marker and allowlist are deliberately explicit
      // so a newly added mutator cannot become key-optional by accident.
      if (isExplicitKeyOptionalCompatibilityOperation(schema)) continue;
      violations.push(path.relative(sourceDir, p));
    }
  }
  walk(sourceDir);

  if (violations.length > 0) {
    const lines = violations.map(v =>
      `  ${v}: mutating request schema does not declare idempotency_key in required[], and does not carry a "naturally idempotent" exemption marker.`
    );
    throw new Error(
      `Schema idempotency lint: ${violations.length} request schema(s) appear to represent mutating operations without requiring idempotency_key.\n\n` +
      lines.join('\n') +
      `\n\nFix options:\n` +
      `  A) Add "idempotency_key" to the top-level "required" array (the common case — any create/update/delete/sync/activate/submit operation).\n` +
      `  B) If the operation is genuinely read-only, rename the schema file to start with get-/list-/check-/validate-/preview- (or add it to NON_OPERATION_ALLOWLIST in scripts/build-schemas.cjs if it's a core utility).\n` +
      `  C) If the operation is naturally idempotent by some other key (e.g., session_id), add the phrase "naturally idempotent" to the schema's description or $comment, matching the pattern in sponsored-intelligence/si-terminate-session-request.json.`
    );
  }
}

// ── Error code enumMetadata coverage lint ─────────────────────────────────
//
// Every value in enums/error-code.json `enum` MUST have a structured
// `enumMetadata[code]` entry with `recovery` (one of correctable/transient/
// terminal) and `suggestion` (string remediation hint). This lint stops the
// recovery-classification drift that bit the TS SDK (adcp-client#1135 — 17
// missing codes, 3 wrong recovery values that ran for over a year because
// SDKs were hand-curating from `enumDescriptions` prose).
//
// We also cross-check that the structured `recovery` matches the prose
// `Recovery: X` in `enumDescriptions` — if either side drifts, the build
// fails. SDKs MUST consume `enumMetadata` going forward; `enumDescriptions`
// remains the human-readable narrative.
//
// See adcp#3725 for the full proposal and rationale.

const VALID_RECOVERY_VALUES = new Set(['correctable', 'transient', 'terminal']);
const RECOVERY_PROSE_PATTERN = /Recovery:\s*(correctable|transient|terminal)\b/i;

function lintErrorCodeEnumMetadata(sourceDir) {
  const errorCodePath = path.join(sourceDir, 'enums', 'error-code.json');
  const schema = JSON.parse(fs.readFileSync(errorCodePath, 'utf8'));
  const violations = [];

  if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
    throw new Error(`Schema enumMetadata lint: enums/error-code.json has no \`enum\` array.`);
  }
  if (!schema.enumMetadata || typeof schema.enumMetadata !== 'object') {
    throw new Error(
      `Schema enumMetadata lint: enums/error-code.json is missing the \`enumMetadata\` block.\n` +
      `Add an enumMetadata object with one entry per code: { "<CODE>": { "recovery": "...", "suggestion": "..." } }.`
    );
  }

  const enumCodes = new Set(schema.enum);
  const metaCodes = new Set(
    Object.keys(schema.enumMetadata).filter(k => !k.startsWith('$'))
  );

  for (const code of enumCodes) {
    const meta = schema.enumMetadata[code];
    if (!meta || typeof meta !== 'object') {
      violations.push(`  ${code}: missing enumMetadata entry`);
      continue;
    }
    if (!VALID_RECOVERY_VALUES.has(meta.recovery)) {
      violations.push(`  ${code}: enumMetadata.recovery="${meta.recovery}" — must be correctable | transient | terminal`);
    }
    if (typeof meta.suggestion !== 'string' || meta.suggestion.length === 0) {
      violations.push(`  ${code}: enumMetadata.suggestion missing or empty`);
    }

    // Cross-check structured recovery against the prose in enumDescriptions.
    // If they disagree, one of them is wrong — bail and let the author fix it.
    const prose = schema.enumDescriptions && schema.enumDescriptions[code];
    if (typeof prose === 'string') {
      const m = prose.match(RECOVERY_PROSE_PATTERN);
      if (m && m[1].toLowerCase() !== meta.recovery) {
        violations.push(
          `  ${code}: enumMetadata.recovery="${meta.recovery}" disagrees with prose "Recovery: ${m[1]}" in enumDescriptions`
        );
      }
    }
  }

  for (const code of metaCodes) {
    if (!enumCodes.has(code)) {
      violations.push(`  ${code}: enumMetadata entry has no matching enum value (typo or stale entry?)`);
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `Schema enumMetadata lint: ${violations.length} issue(s) in enums/error-code.json.\n\n` +
      violations.join('\n') +
      `\n\nSee adcp#3725. SDKs depend on enumMetadata to classify error recovery — drift here ships ` +
      `as recovery bugs in every downstream SDK.`
    );
  }
}

// ── Vendor metric semantic uniqueness lint ────────────────────────────────
//
// The reporting-capabilities.json `vendor_metrics` array and the
// delivery-metrics.json `vendor_metric_values` array both carry a semantic
// uniqueness key `(vendor.domain, vendor.brand_id, metric_id)`. JSON Schema
// `uniqueItems` was deliberately omitted because BrandRef carries optional
// fields whose absence/presence defeats deep-equal (e.g., `{domain:"x"}` and
// `{domain:"x",brand_id:"y"}` are structurally different objects even if they
// describe the same brand). This lint enforces the MUST constraint by
// normalizing the semantic tuple and checking for duplicates.
//
// Key normalization: use `|`-delimited string `domain|brand_id|metric_id` for
// `vendor_metrics` declarations, and `domain|brand_id|metric_id|qualifier` for
// `vendor_metric_values` rows — delivery-metrics.json allows the same vendor
// metric on multiple rows when each carries a distinct qualifier (7-day vs
// 30-day attribution windows), so the qualifier is part of the row key (#7234).
// The qualifier component is the key-sorted JSON of the qualifier object (deep
// equality, order-insensitive); unqualified rows keep the historical 3-part key
// (no trailing separator). The qualifier is placed last because serialized JSON
// may legally contain `|` inside string values.
// The `|` separator is safe because domain (`[a-z0-9.-]`), brand_id
// (`[a-z0-9_]`), and metric_id (`[a-z][a-z0-9_]*`) cannot contain `|`. Absent
// brand_id normalizes to "" (empty string) — the empty string is distinct from
// any valid brand_id so `{domain:"x"}` and `{domain:"x",brand_id:""}` cannot
// collide with each other. This normalization is documented so the storyboard
// runner's future `field_unique_by_keys` implementation must match it.
//
// Scan surfaces:
//   1. `examples` arrays inside JSON schema files (at any depth).
//   2. TypeScript training-agent fixtures (`server/src/training-agent/**/*.ts`)
//      are explicitly called out in issue #3502 but currently contain no vendor
//      metric data. TS scanning would require a parser — deferred until a
//      fixture adds vendor metrics, at which point build failures will surface
//      the gap. See #3502 item 1 for the tracking comment.


/**
 * Canonical string for a structured qualifier: keys sorted recursively so
 * `{interval:14,unit:'days'}` and `{unit:'days',interval:14}` produce the same
 * string — the join rule stated on committed-metric.json. Absent/empty
 * qualifier → "" and callers omit the separator, so unqualified rows keep the
 * historical 3-part key.
 */
function canonicalQualifier(q) {
  if (!q || typeof q !== 'object' || Array.isArray(q)) return '';
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      return Object.keys(v).sort().reduce((acc, k) => { acc[k] = sort(v[k]); return acc; }, {});
    }
    return v;
  };
  const keys = Object.keys(q);
  return keys.length ? JSON.stringify(sort(q)) : '';
}

/**
 * Recursively collect all `examples` values that contain vendor metric arrays.
 * Returns an array of { schemaPath, arrayField, tuples[] } objects.
 */
function collectVendorMetricExamples(obj, schemaPath, out = []) {
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj)) {
    for (const item of obj) collectVendorMetricExamples(item, schemaPath, out);
    return out;
  }
  // If this object has vendor_metric_values or vendor_metrics, scan them.
  for (const field of ['vendor_metric_values', 'vendor_metrics']) {
    const arr = obj[field];
    if (!Array.isArray(arr) || arr.length < 2) continue;
    const tuples = [];
    for (const entry of arr) {
      if (!entry || typeof entry !== 'object' || !entry.vendor) continue;
      const domain = typeof entry.vendor.domain === 'string' ? entry.vendor.domain : '';
      const brandId = typeof entry.vendor.brand_id === 'string' ? entry.vendor.brand_id : '';
      const metricId = typeof entry.metric_id === 'string' ? entry.metric_id : '';
      const key = `${domain}|${brandId}|${metricId}`;
      // Rows (vendor_metric_values) partition on qualifier; declarations do not.
      const q = field === 'vendor_metric_values' ? canonicalQualifier(entry.qualifier) : '';
      tuples.push(q ? `${key}|${q}` : key);
    }
    if (tuples.length > 0) out.push({ schemaPath, arrayField: field, tuples });
  }
  // Recurse into all object values (handles nested examples inside `examples` arrays, etc.).
  for (const val of Object.values(obj)) collectVendorMetricExamples(val, schemaPath, out);
  return out;
}

function lintVendorMetricSemanticUniqueness(sourceDir) {
  const violations = [];

  function walk(d) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'extensions' || entry.name === 'bundled') continue;
        walk(p);
        continue;
      }
      if (!entry.name.endsWith('.json')) continue;
      let schema;
      try { schema = JSON.parse(fs.readFileSync(p, 'utf8')); }
      catch { continue; }
      // Collect from top-level `examples` array and from any nested examples.
      const exampleValues = collectVendorMetricExamples(schema, path.relative(sourceDir, p));
      for (const { schemaPath, arrayField, tuples } of exampleValues) {
        const seen = new Set();
        for (const tuple of tuples) {
          if (seen.has(tuple)) {
            violations.push({ schemaPath, arrayField, tuple });
          }
          seen.add(tuple);
        }
      }
    }
  }

  walk(sourceDir);

  if (violations.length > 0) {
    const lines = violations.map(v =>
      `  ${v.schemaPath} — ${v.arrayField}: duplicate tuple "${v.tuple}" (key: domain|brand_id|metric_id)`
    );
    throw new Error(
      `Vendor metric uniqueness lint: ${violations.length} duplicate tuple(s) found in schema examples.\n\n` +
      lines.join('\n') +
      `\n\nFix: each (vendor.domain, vendor.brand_id, metric_id) tuple MUST appear at most once per vendor_metrics array,\n` +
      `and each (vendor.domain, vendor.brand_id, metric_id, qualifier) tuple at most once per vendor_metric_values array.\n` +
      `See static/schemas/source/core/reporting-capabilities.json and delivery-metrics.json for the\n` +
      `normative uniqueness constraint. Issue: adcontextprotocol/adcp#3502.`
    );
  }
}

/**
 * Compare two minor versions (e.g., "2.5" vs "2.6")
 * Returns: negative if a < b, 0 if equal, positive if a > b
 */
function compareMinorVersions(a, b) {
  const [aMajor, aMinor] = a.split('.').map(Number);
  const [bMajor, bMinor] = b.split('.').map(Number);
  if (aMajor !== bMajor) return aMajor - bMajor;
  return aMinor - bMinor;
}

/**
 * Reserved namespaces that cannot be claimed by vendor extensions.
 * The registry's canonical AdCP-owned entry is the only exception.
 */
const RESERVED_NAMESPACES = ['adcp', 'core', 'protocol', 'schema', 'meta', 'ext', 'context'];

/**
 * Validate that an extension namespace is not reserved
 * @param {string} namespace - Extension namespace to validate
 * @throws {Error} If namespace is reserved
 */
function validateExtensionNamespace(namespace, schema) {
  if (namespace === 'adcp' &&
      schema?.$id === '/schemas/extensions/adcp.json' &&
      schema['x-adcp-owned'] === true) {
    return;
  }
  if (RESERVED_NAMESPACES.includes(namespace.toLowerCase())) {
    throw new Error(`Namespace "${namespace}" is reserved and cannot be used for extensions`);
  }
}

/**
 * Discover extension files from the extensions directory
 * Returns array of { namespace, schema, path } objects
 */
function discoverExtensions(extensionsDir) {
  if (!fs.existsSync(extensionsDir)) {
    return [];
  }

  const extensions = [];
  const files = fs.readdirSync(extensionsDir);

  for (const file of files) {
    // Skip non-JSON files and special files
    if (!file.endsWith('.json')) continue;
    if (file === 'index.json' || file === 'extension-meta.json') continue;

    const filePath = path.join(extensionsDir, file);
    try {
      const content = JSON.parse(fs.readFileSync(filePath, 'utf8'));

      // Extract namespace from $id (e.g., /schemas/extensions/sustainability.json -> sustainability)
      const namespace = file.replace('.json', '');

      // Validate namespace is not reserved
      validateExtensionNamespace(namespace, content);

      extensions.push({
        namespace,
        schema: content,
        path: filePath
      });
    } catch (error) {
      // Dropping the extension would publish a registry without it.
      throw new Error(`Extension ${file}: ${error.message}`);
    }
  }

  return extensions;
}

/**
 * Filter extensions to those valid for a given AdCP version
 * @param {Array} extensions - Array of extension objects from discoverExtensions
 * @param {string} targetVersion - Target AdCP version (e.g., "2.5.0" or "2.5")
 * @returns {Array} Extensions valid for the target version
 */
function filterExtensionsForVersion(extensions, targetVersion) {
  // Normalize to minor version for comparison
  const targetMinor = getMinorVersion(targetVersion);

  return extensions.filter(ext => {
    const { valid_from, valid_until } = ext.schema;

    // Must have valid_from; without it the extension fits no version.
    if (!valid_from) {
      throw new Error(`Extension ${ext.namespace} is missing valid_from`);
    }

    // Check valid_from <= targetVersion
    if (compareMinorVersions(valid_from, targetMinor) > 0) {
      return false; // Extension requires newer version
    }

    // Check valid_until >= targetVersion (if specified)
    if (valid_until && compareMinorVersions(valid_until, targetMinor) < 0) {
      return false; // Extension no longer valid for this version
    }

    return true;
  });
}

/**
 * Generate the extensions/index.json registry for a target version
 * @param {Array} extensions - Array of valid extension objects
 * @param {string} targetVersion - Target version string for $id paths
 * @returns {Object} The generated registry object
 */
function generateExtensionRegistry(extensions, targetVersion) {
  const registry = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: `/schemas/${targetVersion}/extensions/index.json`,
    title: 'AdCP Extension Registry',
    description: 'Auto-generated registry of formal AdCP extensions. Extensions provide typed schemas for vendor-specific or domain-specific data within the ext field. Agents declare which extensions they support in `extensions_supported` on the get_adcp_capabilities response.',
    _generated: true,
    _generatedAt: BUILD_TIMESTAMP,
    extensions: {}
  };

  for (const ext of extensions) {
    registry.extensions[ext.namespace] = {
      $ref: `/schemas/${targetVersion}/extensions/${ext.namespace}.json`,
      title: ext.schema.title,
      description: ext.schema.description,
      valid_from: ext.schema.valid_from
    };

    // Include valid_until if specified
    if (ext.schema.valid_until) {
      registry.extensions[ext.namespace].valid_until = ext.schema.valid_until;
    }

    // Include docs_url if specified
    if (ext.schema.docs_url) {
      registry.extensions[ext.namespace].docs_url = ext.schema.docs_url;
    }
  }

  return canonicalizePublishedSchemaUris(registry, targetVersion);
}

/**
 * Build extensions for a target directory
 * - Discovers all extensions from source
 * - Filters to those valid for target version
 * - Copies valid extension schemas
 * - Generates the index.json registry
 */
function buildExtensions(sourceDir, targetDir, version) {
  const sourceExtensionsDir = path.join(sourceDir, 'extensions');
  const targetExtensionsDir = path.join(targetDir, 'extensions');

  // Always ensure extensions directory exists
  ensureDir(targetExtensionsDir);

  // Discover all extensions
  const allExtensions = discoverExtensions(sourceExtensionsDir);

  if (allExtensions.length === 0) {
    // No extensions yet - just copy the meta schema and generate empty registry
    const metaSchemaPath = path.join(sourceExtensionsDir, 'extension-meta.json');
    if (fs.existsSync(metaSchemaPath)) {
      const content = transformPublishedSchemaText(
        fs.readFileSync(metaSchemaPath, 'utf8'),
        version,
      );
      fs.writeFileSync(path.join(targetExtensionsDir, 'extension-meta.json'), content);
    }

    // Generate empty registry
    const registry = generateExtensionRegistry([], version);
    fs.writeFileSync(
      path.join(targetExtensionsDir, 'index.json'),
      JSON.stringify(registry, null, 2)
    );

    return { total: 0, included: 0 };
  }

  // Filter extensions valid for this version
  const validExtensions = filterExtensionsForVersion(allExtensions, version);

  // Copy extension-meta.json (with version transform)
  const metaSchemaPath = path.join(sourceExtensionsDir, 'extension-meta.json');
  if (fs.existsSync(metaSchemaPath)) {
    const content = transformPublishedSchemaText(
      fs.readFileSync(metaSchemaPath, 'utf8'),
      version,
    );
    fs.writeFileSync(path.join(targetExtensionsDir, 'extension-meta.json'), content);
  }

  // Copy each valid extension schema (with version transform)
  for (const ext of validExtensions) {
    const content = transformPublishedSchemaText(
      JSON.stringify(ext.schema),
      version,
    );
    fs.writeFileSync(
      path.join(targetExtensionsDir, `${ext.namespace}.json`),
      content
    );
  }

  // Generate the registry index
  const registry = generateExtensionRegistry(validExtensions, version);
  fs.writeFileSync(
    path.join(targetExtensionsDir, 'index.json'),
    JSON.stringify(registry, null, 2)
  );

  return {
    total: allExtensions.length,
    included: validExtensions.length,
    extensions: validExtensions.map(e => e.namespace)
  };
}

// ── Manifest generation (adcp#3725) ───────────────────────────────────────
//
// Emit a single manifest.json artifact per version that gives SDKs a
// machine-readable view of every tool, error code, and specialism — the
// metadata each SDK currently hand-rolls and drifts on.
//
// Tool name derivation: the basename `<name>-request.json` → tool name
// `<name>` with hyphens converted to underscores. The matching completed
// body is `<name>-completed.json`, and the build generates the task's
// response, `<name>-response.json`; async variants follow the same prefix.
//
// Protocol derivation: the source directory name. Tools at the source
// root (none today, but reserved) are intentionally excluded — every tool
// must live under a protocol directory.
//
// `mutating`: classifyRequestMutating() — same logic the idempotency-key
// lint enforces, so manifest and lint can never disagree.
//
// `error_codes`: derived from enums/error-code.json's enum + enumMetadata
// + enumDescriptions. The lint above guarantees these are in sync.
//
// `specialisms`: derived from static/compliance/source/specialisms/*/
// index.yaml. Each specialism contributes:
//   - entry_point_tools: the curated `required_tools` from index.yaml — the
//     minimal contract the spec asserts implementers MUST ship.
//   - exercised_tools: the full set of tools called across the specialism's
//     own phases[].steps[].task plus every scenario in requires_scenarios
//     (resolved via scenario.id from the compliance source tree).
// SDKs use entry_point_tools to gate "did I declare the right specialism?"
// and exercised_tools to gate "does my agent answer every call the
// conformance kit will make?". The two sets are usually distinct;
// shipping only entry_point_tools (#3725 review feedback) was misleading.
// Inverse mapping (tool → specialisms[]) is folded back onto each tool
// based on exercised_tools, since that's the surface SDK authors care about.

// Keep this set in sync with the `protocol` enum in
// static/schemas/source/manifest.schema.json. Adding a protocol surface
// requires updating both — the script enum gates which directories are
// scanned for tools; the meta-schema enum gates which protocol values are
// valid in the emitted manifest.
const MANIFEST_PROTOCOLS = new Set([
  'media-buy', 'signals', 'governance', 'account', 'creative',
  'brand', 'content-standards', 'property', 'collection',
  'sponsored-intelligence', 'protocol', 'compliance', 'trusted-match', 'a2ui'
]);

// Strip the `Recovery: <verdict>(...).` sentence from an error-code
// description. The structured `recovery` and `suggestion` fields carry the
// same semantic — emitting the prose verbatim in the manifest would force
// SDKs to choose between two surfaces.
//
// Three patterns occur in the corpus:
//   1) `Recovery: <verdict>.`              — bare verdict + period
//   2) `Recovery: <verdict> (...).`         — parenthetical suggestion + period
//   3) `Recovery: <verdict> <clause>.`      — clause continuation to end of string
//
// (1) and (2) preserve any content after the Recovery sentence (e.g.
// REFERENCE_NOT_FOUND's uniform-response MUST summary that follows
// `Recovery: correctable.`). (3) only ever runs to end of string in the
// corpus; no description has additional sentences after a clause-style
// Recovery continuation.
function stripRecoveryProse(desc) {
  if (typeof desc !== 'string') return desc;
  // Patterns 1+2: verdict optionally followed by a balanced (single-level)
  // parenthetical, then a period. The parenthetical may contain dotted
  // identifiers — match `[^)]*` to consume everything up to the closing
  // paren regardless of internal periods.
  const verdictThenPeriod = /\s*Recovery:\s*(?:correctable|transient|terminal)(?:\s*\([^)]*\))?\.\s*/;
  if (verdictThenPeriod.test(desc)) {
    return desc.replace(verdictThenPeriod, ' ').replace(/\s{2,}/g, ' ').trim();
  }
  // Pattern 3: clause continuation. Strip from `Recovery:` to end of string.
  const clauseToEnd = /\s*Recovery:\s*(?:correctable|transient|terminal)\b[\s\S]+$/;
  return desc.replace(clauseToEnd, '').replace(/\s{2,}/g, ' ').trim();
}

// Build a Map<scenarioId, Set<task>> by walking the entire compliance source
// tree. Mirrors the resolution model used by lint-storyboard-branch-sets.cjs:
// a `requires_scenarios` entry names a scenario's `id` field (e.g.
// `media_buy_seller/refine_products`), and the runner finds the scenario by
// id, not by file path.
function indexScenarioTasks(repoRoot) {
  const yaml = require('js-yaml');
  const sourceRoot = path.join(repoRoot, 'static', 'compliance', 'source');
  const index = new Map();
  if (!fs.existsSync(sourceRoot)) return index;

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(p);
        continue;
      }
      if (!entry.name.endsWith('.yaml')) continue;
      let doc;
      // A storyboard that does not parse would drop its tasks from the
      // manifest's specialisms, so it fails the build.
      try { doc = yaml.load(fs.readFileSync(p, 'utf8')); }
      catch (error) { throw new Error(`Manifest generation: cannot parse ${path.relative(repoRoot, p)}: ${error.message}`); }
      if (!doc || typeof doc !== 'object' || typeof doc.id !== 'string') continue;
      if (!Array.isArray(doc.phases)) continue;
      index.set(doc.id, collectTasksFromPhases(doc.phases));
    }
  }
  walk(sourceRoot);
  return index;
}

// Walk a storyboard's phases and collect the tasks an agent MUST handle to
// pass conformance for that storyboard. Steps with `requires_tool: <X>` are
// conditional — the runner only executes them if the agent claims tool X —
// so they're optional surface and intentionally excluded here. Without that
// filter, optional test-harness tools (e.g. comply_test_controller, gated
// across many storyboards) would propagate to every specialism's
// exercised_tools and overstate the required surface.
function collectTasksFromPhases(phases) {
  const tasks = new Set();
  if (!Array.isArray(phases)) return tasks;
  for (const phase of phases) {
    if (!phase || !Array.isArray(phase.steps)) continue;
    for (const step of phase.steps) {
      if (!step || typeof step.task !== 'string' || step.task.length === 0) continue;
      if (step.requires_tool) continue;
      tasks.add(step.task);
    }
  }
  return tasks;
}

function loadSpecialisms(repoRoot) {
  const yaml = require('js-yaml');
  const specialismsDir = path.join(repoRoot, 'static', 'compliance', 'source', 'specialisms');
  if (!fs.existsSync(specialismsDir)) return [];

  const scenarioIndex = indexScenarioTasks(repoRoot);

  const out = [];
  for (const entry of fs.readdirSync(specialismsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const indexPath = path.join(specialismsDir, entry.name, 'index.yaml');
    if (!fs.existsSync(indexPath)) continue;
    const doc = yaml.load(fs.readFileSync(indexPath, 'utf8'));
    if (!doc || typeof doc !== 'object') continue;

    const entryPointTools = Array.isArray(doc.required_tools) ? doc.required_tools : [];
    const exercised = new Set(entryPointTools);

    // Tools called directly by this specialism's own phases.
    for (const t of collectTasksFromPhases(doc.phases)) exercised.add(t);

    // Tools called by every linked scenario.
    if (Array.isArray(doc.requires_scenarios)) {
      for (const scenarioId of doc.requires_scenarios) {
        if (typeof scenarioId !== 'string') continue;
        const scenarioTasks = scenarioIndex.get(scenarioId);
        if (!scenarioTasks) {
          throw new Error(
            `Manifest generation: specialism "${doc.id || entry.name}" requires_scenarios entry ` +
            `"${scenarioId}" does not match any scenario id in the compliance source tree. ` +
            `Either fix the reference or add the missing scenario file.`
          );
        }
        for (const t of scenarioTasks) exercised.add(t);
      }
    }

    out.push({
      id: doc.id || entry.name,
      protocol: doc.protocol || null,
      title: doc.title || null,
      entry_point_tools: entryPointTools,
      exercised_tools: Array.from(exercised).sort()
    });
  }
  return out;
}

function assertAcyclicToolEdges(tools, edgeFor, label) {
  const visiting = new Set();
  const visited = new Set();
  const visit = name => {
    if (visiting.has(name)) throw new Error(`Manifest generation: ${label} cycle includes ${name}`);
    if (visited.has(name)) return;
    visiting.add(name);
    for (const target of edgeFor(tools.get(name)) || []) visit(target);
    visiting.delete(name);
    visited.add(name);
  };
  for (const name of tools.keys()) visit(name);
}

function validateManifestToolRelationships(toolList) {
  const tools = new Map(toolList.map(tool => [tool.name, tool]));
  for (const tool of toolList) {
    const fallback = tool.legacy_fallback;
    if (fallback?.tool) {
      const target = tools.get(fallback.tool);
      if (!target) throw new Error(`Manifest generation: ${tool.name} falls back to unknown tool ${fallback.tool}`);
      if (fallback.tool === tool.name) throw new Error(`Manifest generation: ${tool.name} cannot fall back to itself`);
      if (!target.deprecated_in) {
        throw new Error(`Manifest generation: ${tool.name} fallback target ${fallback.tool} is not deprecated`);
      }
    }
    for (const replacement of tool.superseded_by || []) {
      const target = tools.get(replacement);
      if (!target) throw new Error(`Manifest generation: ${tool.name} is superseded by unknown tool ${replacement}`);
      if (replacement === tool.name) throw new Error(`Manifest generation: ${tool.name} cannot supersede itself`);
      if (!tool.deprecated_in) {
        throw new Error(`Manifest generation: active tool ${tool.name} cannot declare superseded_by`);
      }
      if (target.deprecated_in) {
        throw new Error(`Manifest generation: ${tool.name} replacement ${replacement} is also deprecated`);
      }
    }
  }
  assertAcyclicToolEdges(tools, tool => tool.legacy_fallback?.tool ? [tool.legacy_fallback.tool] : [], 'legacy fallback');
  assertAcyclicToolEdges(tools, tool => tool.superseded_by || [], 'supersession');
}

function buildTaskResultResolution(sourceDir, toolsObj) {
  const taskTypeSchema = JSON.parse(
    fs.readFileSync(path.join(sourceDir, 'enums', 'task-type.json'), 'utf8')
  );
  const terminalSchemaOverrides = taskTypeSchema['x-task-result-schema-overrides'] || {};
  for (const [taskType, schemaPath] of Object.entries(terminalSchemaOverrides)) {
    if (!taskTypeSchema.enum.includes(taskType)) {
      throw new Error(`Manifest generation: task result override names unknown task_type ${taskType}`);
    }
    if (toolsObj[taskType]) {
      throw new Error(`Manifest generation: task result override ${taskType} also names a manifest tool`);
    }
    if (typeof schemaPath !== 'string' || !/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\.json$/.test(schemaPath)) {
      throw new Error(`Manifest generation: task result override for ${taskType} has invalid schema path`);
    }
    const schemaFile = path.join(sourceDir, ...schemaPath.split('/'));
    let schemaContents;
    try {
      schemaContents = fs.readFileSync(schemaFile, 'utf8');
    } catch (error) {
      throw new Error(`Manifest generation: task result override for ${taskType} cannot be read`, { cause: error });
    }
    const schema = JSON.parse(schemaContents);
    if (schema.$id !== `/schemas/${schemaPath}`) {
      throw new Error(`Manifest generation: task result override for ${taskType} has mismatched schema identity`);
    }
  }
  for (const taskType of taskTypeSchema.enum) {
    if (!toolsObj[taskType] && !terminalSchemaOverrides[taskType]) {
      throw new Error(`Manifest generation: task_type ${taskType} has no tool or terminal schema override`);
    }
  }
  return {
    discriminator_field: 'task_type',
    terminal_schema_pointer_template: '/tools/{task_type}/response_schema',
    terminal_schema_overrides: terminalSchemaOverrides
  };
}

function discoverTools(sourceDir) {
  const tools = [];
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!MANIFEST_PROTOCOLS.has(entry.name)) continue;
    const protocol = entry.name;
    const protoDir = path.join(sourceDir, entry.name);
    const files = fs.readdirSync(protoDir, { withFileTypes: true });
    for (const f of files) {
      if (!f.isFile()) continue;
      if (!f.name.endsWith('-request.json')) continue;
      // Skip embedded utility request shapes — they're not standalone tools.
      // Authors adding a new utility shape under a protocol directory MUST
      // add it to NON_OPERATION_ALLOWLIST or the manifest will emit it as
      // a tool name, which would surface in every SDK's generated client.
      if (NON_OPERATION_ALLOWLIST.has(f.name)) continue;
      const toolBase = f.name.replace(/-request\.json$/, '');
      const toolName = toolBase.replace(/-/g, '_');
      const requestPath = path.join(protoDir, f.name);
      const requestSchema = JSON.parse(fs.readFileSync(requestPath, 'utf8'));
      // The completed body is the file on disk; the build generates the
      // task's response, <task>-response.json, from the status bodies.
      const completedSchema = completedBodyRel(protocol, toolBase);
      const responseName = completedSchema.slice(protocol.length + 1);
      const summary = requestSchema['x-tool-summary'];
      if (summary !== undefined && (
        typeof summary !== 'string'
        || summary.length === 0
        || summary.length > 240
        || summary !== summary.trim()
        || /[\r\n]/.test(summary)
      )) {
        throw new Error(
          `Manifest generation: ${protocol}/${f.name} has invalid x-tool-summary metadata`
        );
      }
      const legacyFallback = requestSchema['x-legacy-fallback'];
      if (legacyFallback !== undefined) {
        const keys = legacyFallback && typeof legacyFallback === 'object' && !Array.isArray(legacyFallback)
          ? Object.keys(legacyFallback).sort()
          : [];
        const mode = legacyFallback?.mode;
        const expectedKeys = mode === 'none' ? 'mode' : 'mode,tool';
        if (
          keys.join(',') !== expectedKeys
          || !['direct', 'orchestrated', 'none'].includes(mode)
          || (mode !== 'none' && !/^[a-z][a-z0-9_]*$/.test(legacyFallback.tool))
        ) {
          throw new Error(`Manifest generation: ${protocol}/${f.name} has invalid x-legacy-fallback metadata`);
        }
      }
      const supersededBy = requestSchema['x-superseded-by'];
      if (supersededBy !== undefined && (
        !Array.isArray(supersededBy)
        || supersededBy.length === 0
        || supersededBy.some(name => typeof name !== 'string' || !/^[a-z][a-z0-9_]*$/.test(name))
        || new Set(supersededBy).size !== supersededBy.length
      )) {
        throw new Error(`Manifest generation: ${protocol}/${f.name} has invalid x-superseded-by metadata`);
      }
      const responsePath = path.join(protoDir, responseName);
      if (!fs.existsSync(responsePath)) {
        // A request with no matching response is a bug, not a tool — surface it.
        throw new Error(
          `Manifest generation: ${protocol}/${f.name} has no matching completed body (${responseName}). ` +
          `Either add the completed body or move the request out of the protocol directory.`
        );
      }
      const mutating = classifyRequestMutating(requestPath);

      const asyncVariants = files
        .filter(g => g.isFile() && g.name.startsWith(`${toolBase}-async-response-`) && g.name.endsWith('.json'))
        .map(g => `${protocol}/${g.name}`)
        .sort();
      // One body per envelope status; the build composes them into the
      // tool's response (scripts/task-responses.cjs), the schema a tool
      // response validates against.
      const statusSchemas = taskStatusSchemas(sourceDir, protocol, toolBase);

      tools.push({
        name: toolName,
        protocol,
        mutating,
        ...(summary ? { summary } : {}),
        operation_family: requestSchema['x-operation-family'] || toolName,
        idempotency_requirement: Array.isArray(requestSchema.required) && requestSchema.required.includes('idempotency_key')
          ? 'required'
          : requestSchema.properties?.idempotency_key
            ? 'optional'
            : 'none',
        ...(requestSchema['x-added-in'] ? { added_in: requestSchema['x-added-in'] } : {}),
        ...(requestSchema['x-deprecated-in'] ? { deprecated_in: requestSchema['x-deprecated-in'] } : {}),
        ...(legacyFallback ? { legacy_fallback: legacyFallback } : {}),
        ...(supersededBy ? { superseded_by: supersededBy } : {}),
        request_schema: `${protocol}/${f.name}`,
        response_schema: taskResponseRel(protocol, toolBase),
        completed_response_schema: completedSchema,
        status_schemas: statusSchemas,
        async_response_schemas: asyncVariants
      });
    }
  }
  // Sort tools alphabetically by name for stable output.
  tools.sort((a, b) => a.name.localeCompare(b.name));
  validateManifestToolRelationships(tools);
  return tools;
}

function buildManifest(sourceDir, urlVersion, semverVersion, repoRoot) {
  // Tools.
  const tools = discoverTools(sourceDir);

  // Specialisms — and the inverse tool→specialisms[] map. The inverse uses
  // `exercised_tools` (the union of own phases + linked scenarios) because
  // that's the surface SDK authors care about: "if I'm implementing
  // sales_guaranteed, every tool the conformance kit will call".
  const specialismsRaw = loadSpecialisms(repoRoot);
  const toolToSpecialisms = new Map();
  for (const sp of specialismsRaw) {
    for (const t of sp.exercised_tools) {
      if (!toolToSpecialisms.has(t)) toolToSpecialisms.set(t, []);
      toolToSpecialisms.get(t).push(sp.id);
    }
  }
  for (const tool of tools) {
    const sp = toolToSpecialisms.get(tool.name);
    if (sp && sp.length > 0) tool.specialisms = sp.slice().sort();
  }

  // Error codes — pull from enums/error-code.json (enum + enumMetadata +
  // enumDescriptions). The lint guarantees these three are in sync; here
  // we just merge them into a per-code object for the manifest.
  //
  // The description is the enumDescriptions string with the trailing
  // `Recovery: X (suggestion)` prose stripped — that semantic now lives
  // structurally in `recovery` and `suggestion`, and we don't want SDK
  // consumers to see it twice.
  const errorCodeSchema = JSON.parse(
    fs.readFileSync(path.join(sourceDir, 'enums', 'error-code.json'), 'utf8')
  );
  const errorCodes = {};
  for (const code of errorCodeSchema.enum) {
    const meta = errorCodeSchema.enumMetadata[code];
    const desc = stripRecoveryProse(errorCodeSchema.enumDescriptions[code]);
    errorCodes[code] = {
      recovery: meta.recovery,
      description: desc,
      suggestion: meta.suggestion
    };
  }

  // Specialism block.
  const specialisms = {};
  for (const sp of specialismsRaw.slice().sort((a, b) => a.id.localeCompare(b.id))) {
    specialisms[sp.id] = {
      protocol: sp.protocol,
      ...(sp.title ? { title: sp.title } : {}),
      entry_point_tools: sp.entry_point_tools.slice().sort(),
      exercised_tools: sp.exercised_tools.slice()
    };
  }

  // Tool block — keyed by tool name.
  const toolsObj = {};
  for (const t of tools) {
    toolsObj[t.name] = {
      protocol: t.protocol,
      mutating: t.mutating,
      ...(t.summary ? { summary: t.summary } : {}),
      operation_family: t.operation_family,
      idempotency_requirement: t.idempotency_requirement,
      request_schema: t.request_schema,
      response_schema: t.response_schema,
      async_response_schemas: t.async_response_schemas,
      ...(t.specialisms ? { specialisms: t.specialisms } : {}),
      ...(t.added_in ? { added_in: t.added_in } : {}),
      ...(t.deprecated_in ? { deprecated_in: t.deprecated_in } : {}),
      ...(t.legacy_fallback ? { legacy_fallback: t.legacy_fallback } : {}),
      ...(t.superseded_by ? { superseded_by: t.superseded_by } : {})
    };
  }

  return {
    $schema: `/schemas/${urlVersion}/manifest.schema.json`,
    adcp_version: semverVersion,
    generated_at: BUILD_TIMESTAMP,
    tools: toolsObj,
    task_result_resolution: buildTaskResultResolution(sourceDir, toolsObj),
    error_code_policy: {
      default_unknown_recovery: 'transient',
      note: "Sellers MAY return platform-specific codes that are not listed in error_codes. Agents MUST classify unknown codes as default_unknown_recovery and SHOULD retry with backoff before surfacing to the operator. Throwing on an unknown code is non-conformant client behavior."
    },
    error_codes: errorCodes,
    specialisms
  };
}

function writeManifest(sourceDir, targetDir, urlVersion, semverVersion, repoRoot) {
  const manifest = buildManifest(sourceDir, urlVersion, semverVersion, repoRoot);
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  // The manifest meta-schema's `generated_at` refs the shared timestamp schema.
  const timestampPath = path.join(sourceDir, 'core', 'timestamp.json');
  if (fs.existsSync(timestampPath)) ajv.addSchema(JSON.parse(fs.readFileSync(timestampPath, 'utf8')));
  const validateManifest = ajv.compile(
    JSON.parse(fs.readFileSync(path.join(sourceDir, 'manifest.schema.json'), 'utf8'))
  );
  if (!validateManifest(manifest)) {
    throw new Error(`Generated manifest is invalid: ${ajv.errorsText(validateManifest.errors)}`);
  }
  fs.writeFileSync(
    path.join(targetDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf8'
  );
  const stats = {
    tools: Object.keys(manifest.tools).length,
    mutating: Object.values(manifest.tools).filter(t => t.mutating).length,
    error_codes: Object.keys(manifest.error_codes).length,
    specialisms: Object.keys(manifest.specialisms).length
  };
  return stats;
}

function copyAndTransformSchemas(sourceDir, targetDir, version, rootDir = sourceDir) {
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true });

  for (const entry of entries) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);

    if (entry.isDirectory()) {
      // Skip extensions directory - handled separately by buildExtensions()
      if (entry.name === 'extensions') {
        continue;
      }
      ensureDir(targetPath);
      copyAndTransformSchemas(sourcePath, targetPath, version, rootDir);
    } else if (entry.name.endsWith('.json')) {
      // A document that composes a status body with an envelope-field rule
      // publishes the rule beside the body (scripts/task-responses.cjs).
      let content = transformPublishedSchemaText(
        JSON.stringify(readSourceSchemaDocument(sourcePath, rootDir)),
        version,
      );

      // Update baseUrl and metadata in registry
      if (entry.name === 'index.json') {
        const schema = JSON.parse(content);
        // published_version: full semver of the bundle at this URL.
        // adcp_version: legacy alias kept through 3.x for @adcp/client compatibility;
        // semantically the same as published_version on this meta-object.
        // DISTINCT from the per-request/response wire `adcp_version` field defined
        // in core/version-envelope.json, which uses release-precision.
        schema.published_version = version;
        schema.adcp_version = version;
        schema.lastUpdated = BUILD_DATE;
        schema.baseUrl = `/schemas/${version}`;
        schema.protocol_layers = [
          {
            id: 'negotiation',
            title: 'Negotiation layer',
            description: 'Planning-time protocols for discovery, buying, creative, signals, accounts, governance, brand identity, and sponsored intelligence.',
            schema_groups: ['media-buy', 'creative', 'signals', 'account', 'governance', 'brand', 'sponsored-intelligence']
          },
          {
            id: 'decisioning-serving',
            title: 'Decisioning and serving layer',
            description: 'Trusted Match Protocol schemas for serve-time Context Match and Identity Match decisions.',
            schema_groups: ['trusted-match']
          }
        ];
        Object.assign(schema, getReleaseMetadata(version, getAllSchemaVersions()));
        if (!schema.versioning) {
          schema.versioning = {};
        }
        schema.versioning.note = `AdCP uses build-time versioning. This directory contains schemas for AdCP ${version}. Full semantic versions are available at /schemas/{version}/ (e.g., /schemas/2.5.0/). Major version aliases point to the latest stable release in that major line; use /schemas/index.json or /schemas/latest.json for the canonical file-based pointer.`;
        content = JSON.stringify(schema, null, 2);
      }

      fs.writeFileSync(targetPath, content);
    }
  }

  // At the tree root, publish the documents the build generates from the
  // source: every task's response (scripts/task-responses.cjs).
  if (fs.existsSync(path.join(sourceDir, 'enums', 'task-status.json'))) {
    for (const [rel, schema] of generatedSchemaDocuments(sourceDir)) {
      const targetPath = path.join(targetDir, ...rel.split('/'));
      ensureDir(path.dirname(targetPath));
      fs.writeFileSync(targetPath, transformPublishedSchemaText(JSON.stringify(schema), version));
    }
  }
}

function copyAsyncResponseRefsToCore(targetDir) {
  const asyncRefDir = path.join(targetDir, 'core', 'async-response-refs');

  if (fs.existsSync(asyncRefDir)) {
    fs.rmSync(asyncRefDir, { recursive: true, force: true });
  }
  ensureDir(asyncRefDir);

  let count = 0;

  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const rel = path.relative(targetDir, fullPath);

      if (entry.isDirectory()) {
        if (rel === 'bundled' || rel.startsWith(`bundled${path.sep}`)) continue;
        if (rel === path.join('core', 'async-response-refs') || rel.startsWith(`${path.join('core', 'async-response-refs')}${path.sep}`)) continue;
        walk(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;
      if (!entry.name.endsWith('.json')) continue;
      if (!/-async-response-(submitted|working|input-required)\.json$/.test(entry.name)) continue;
      if (rel.startsWith(`core${path.sep}`)) continue;

      const targetPath = path.join(asyncRefDir, rel);
      ensureDir(path.dirname(targetPath));
      fs.copyFileSync(fullPath, targetPath);
      count++;
    }
  }

  walk(targetDir);
  return count;
}

function updateSourceRegistry(version) {
  const registryPath = path.join(SOURCE_DIR, 'index.json');
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  registry.published_version = version;
  registry.adcp_version = version; // legacy alias through 3.x; sunset at 4.0
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n', 'utf8');
  console.log(`✏️  Updated source registry: ${registryPath}`);
}

function pinSchemaRootDeclaredVersion(root, version) {
  const registryPath = path.join(root, 'index.json');
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  registry.published_version = version;
  registry.adcp_version = version;
  fs.writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`, 'utf8');
}

/**
 * Find all JSON schema files in a directory (excluding index.json)
 */
function findSchemaFiles(dir, baseDir = dir) {
  const files = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...findSchemaFiles(fullPath, baseDir));
    } else if (entry.name.endsWith('.json') && entry.name !== 'index.json') {
      files.push(fullPath);
    }
  }

  return files;
}

/**
 * Recursively resolve all $ref in a schema object
 * This is a simple implementation that handles our /schemas/ convention.
 *
 * The `ancestorRefs` parameter tracks the current resolution chain to detect
 * true circular references (A → B → A). This is different from multiple
 * references to the same schema from different locations, which should
 * all be resolved.
 *
 * `options.hoistRefs` (a Map of `/schemas/...` ref -> `{ defName, count }`)
 * is set only by `hoistBySourceIdentity`: listed refs are rewritten to
 * `#/$defs/<defName>` instead of inlined, and `count` tallies call-sites.
 * `options.inlineNodes` (a Set of source nodes) names `$ref` nodes that are
 * inlined even when their target is listed.
 */
function resolveRefs(schema, sourceDir, ancestorRefs = new Set(), options = {}) {
  if (!schema || typeof schema !== 'object') {
    return schema;
  }

  if (Array.isArray(schema)) {
    return schema.map(item => resolveRefs(item, sourceDir, ancestorRefs, options));
  }

  const result = {};

  for (const [key, value] of Object.entries(schema)) {
    const hashAt = typeof value === 'string' ? value.indexOf('#') : -1;
    const hoistedDocument = key === '$ref' && hashAt > 0 && options.alwaysHoist && options.alwaysHoist.has(value.slice(0, hashAt))
      ? options.hoistRefs.get(value.slice(0, hashAt))
      : null;
    if (hoistedDocument) {
      // A pointer into a document kept once in root $defs points into that
      // entry instead of copying the node it names.
      result[key] = `#/$defs/${hoistedDocument.defName}${value.slice(hashAt + 1)}`;
    } else if (key === '$ref' && typeof value === 'string' && options.hoistRefs && options.hoistRefs.has(value)
      && !(options.inlineNodes && options.inlineNodes.has(schema))) {
      // Source-identity hoist (see `hoistBySourceIdentity`): point at the
      // root `$defs` entry instead of inlining. Sibling keys (notably the
      // per-call-site `description`) are visited as ordinary keys of this
      // object and survive untouched.
      options.hoistRefs.get(value).count++;
      result[key] = `#/$defs/${options.hoistRefs.get(value).defName}`;
    } else if (key === '$ref' && typeof value === 'string' && value.startsWith('/schemas/')) {
      // Resolve the reference
      const externalRef = value.replace('/schemas/', '');
      const hashIndex = externalRef.indexOf('#');
      const relativePath = hashIndex === -1 ? externalRef : externalRef.slice(0, hashIndex);
      const fragment = hashIndex === -1 ? '' : externalRef.slice(hashIndex + 1);
      const refPath = path.join(sourceDir, relativePath);
      const ancestorKey = `${refPath}${fragment ? `#${fragment}` : ''}`;

      // Prevent infinite recursion for true circular refs (A → B → A)
      // But allow the same schema to be referenced from different locations
      if (ancestorRefs.has(ancestorKey)) {
        result[key] = value;  // Keep as-is for circular refs
        continue;
      }

      // A `$ref` the bundler cannot resolve is a build failure: keeping it
      // would publish a bundle that claims to be self-contained but points
      // at a schema that does not exist.
      let refContent;
      try {
        refContent = readSourceSchemaDocument(refPath, sourceDir);
        if (fragment) {
          if (!fragment.startsWith('/')) throw new Error(`Unsupported schema fragment: ${value}`);
          refContent = fragment
            .slice(1)
            .split('/')
            .map(segment => segment.replace(/~1/g, '/').replace(/~0/g, '~'))
            .reduce((current, segment) => {
              if (!current || typeof current !== 'object' || !(segment in current)) {
                throw new Error(`Schema pointer not found: ${value}`);
              }
              return current[segment];
            }, refContent);
        }
      } catch (error) {
        throw new Error(`Cannot resolve $ref ${value}: ${error.message}`);
      }
      // Create a new set including this ref for the recursive call
      const newAncestors = new Set(ancestorRefs);
      newAncestors.add(ancestorKey);
      // Recursively resolve refs in the referenced schema
      const resolvedRef = resolveRefs(refContent, sourceDir, newAncestors, options);
      // Merge the resolved content. Drop `$schema` (only meaningful at
      // document root). Preserve `$id` on the inlined subtree so SDK
      // error reporting can name the deep sub-schema (#3868) — if the
      // parent already declared its own `$id` (the deprecated-alias
      // pattern: `{ $id: ".../signal-pricing-option.json", $ref: ".../vendor-pricing-option.json" }`),
      // keep the parent's `$id` so the alias's identity wins over the
      // target's.
      const { $schema, $id: refId, ...rest } = resolvedRef;
      if (rest[HOIST_MARKER] === true && Object.keys(schema).some(k => k !== '$ref')) {
        // The target is a canonical named type (`x-adcp-hoist`) and the
        // call-site adds keys beside the `$ref` (e.g. `deprecated` and a
        // `description` on one branch of a union). Merging would produce
        // a second, different copy of the named type, so keep the target
        // body intact for `hoistMarkedSchemas`, which turns this node
        // into `{ $ref: "#/$defs/<Title>", ...call-site keys }`.
        result[HOIST_TARGET_KEY] = refId === undefined ? rest : { ...rest, $id: refId };
        continue;
      }
      Object.assign(result, rest);
      if (refId !== undefined && result.$id === undefined) {
        result.$id = refId;
      }
    } else {
      result[key] = resolveRefs(value, sourceDir, ancestorRefs, options);
    }
  }

  return result;
}

/**
 * Resolve every `$ref` like `resolveRefs`, except that refs to the listed
 * source schemas are NOT inlined. Each one is written once to the root
 * `$defs` (named after the source schema's `title`) and every call-site
 * becomes `{ "$ref": "#/$defs/<Title>", ...siblings }`.
 *
 * Why identity-based and not `x-adcp-hoist`: `hoistMarkedSchemas` matches
 * on inlined content and replaces the whole node, which drops `$ref`
 * siblings. Call-site `description`s (e.g. "overrides manifest-level
 * provenance") are real adopter information, so they must stay next to the
 * `$ref`. Siblings are already merged into the inlined body by the time
 * a post-inline pass runs, so the hoist has to happen while resolving.
 *
 * Wire-neutral: the sibling keys are annotation-only (`description`), and
 * the `$defs` entry is the same body that used to be inlined at each site.
 * Source schemas are untouched.
 *
 * `refPaths` are `/schemas/...` refs without a fragment, e.g.
 * `/schemas/core/provenance.json`. A listed ref is hoisted only when it
 * appears 2+ times in the resolved schema; otherwise it is inlined as
 * before and no `$defs` entry is added. A ref in `alwaysHoist` is hoisted
 * however often it appears, and a ref with a fragment into its document
 * points into the `$defs` entry.
 */
function hoistBySourceIdentity(schema, sourceDir, refPaths, ancestorRefs = new Set(), { alwaysHoist = new Set() } = {}) {
  const hoistRefs = new Map();
  // The documents a root composes in its own `allOf` stay inline, so the
  // bundle root states what it composes (title and all) where a reader looks
  // for it, as before this hoist.
  const inlineNodes = new Set(
    schema && Array.isArray(schema.allOf) ? schema.allOf.filter(m => m && typeof m === 'object' && typeof m.$ref === 'string') : []
  );
  const bodies = new Map();
  for (const refPath of refPaths) {
    if (!refPath.startsWith('/schemas/') || refPath.includes('#')) {
      throw new Error(`hoistBySourceIdentity: expected a /schemas/ ref without a fragment, got '${refPath}'.`);
    }
    // A missing source file just means this tree never references it
    // (synthetic fixtures); a real dangling ref is handled by `resolveRefs`.
    const sourceFile = path.join(sourceDir, refPath.replace('/schemas/', ''));
    if (!fs.existsSync(sourceFile)) continue;
    const source = JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
    const defName = typeof source.title === 'string' ? source.title.replace(/[^A-Za-z0-9_]/g, '') : '';
    if (!defName || ['__proto__', 'constructor', 'prototype'].includes(defName)) {
      throw new Error(`hoistBySourceIdentity: ${refPath} needs a usable \`title\` to name its $defs entry.`);
    }
    hoistRefs.set(refPath, { defName, count: 0 });
    bodies.set(refPath, source);
  }

  let options = { hoistRefs, inlineNodes, alwaysHoist };
  let result = resolveRefs(schema, sourceDir, ancestorRefs, options);
  // A listed ref is written once, so call-sites inside its body count once:
  // resolve the body of every listed ref the bundle reaches, once each, and
  // count the listed refs it holds. An always-hoisted document is reached
  // through its call-site, so its body counts here too.
  const counted = new Set();
  for (let changed = true; changed;) {
    changed = false;
    for (const [refPath, entry] of hoistRefs) {
      if (entry.count === 0 || counted.has(refPath)) continue;
      counted.add(refPath);
      changed = true;
      const refFile = path.join(sourceDir, refPath.replace('/schemas/', ''));
      resolveRefs(bodies.get(refPath), sourceDir, new Set([...ancestorRefs, refFile]), options);
    }
  }

  // Like `hoistDuplicateInlineEnums`, only hoist what repeats. A single
  // call-site gains nothing from a `$defs` indirection, and the local
  // `#/$defs/...` ref would make `stripIdsFromSubtreesWithLocalRefs` drop
  // the `$id` of every enclosing inlined schema. Re-resolve without the
  // singletons so those bundles stay byte-identical to before.
  let hasSingleton = false;
  for (const [refPath, entry] of [...hoistRefs]) {
    if (alwaysHoist.has(refPath)) continue;
    if (entry.count === 1) hasSingleton = true;
    if (entry.count < 2) hoistRefs.delete(refPath);
  }
  if (hasSingleton) {
    for (const refPath of [...bodies.keys()]) if (!hoistRefs.has(refPath)) bodies.delete(refPath);
    for (const entry of hoistRefs.values()) entry.count = 0;
    options = { hoistRefs, inlineNodes, alwaysHoist };
    result = resolveRefs(schema, sourceDir, ancestorRefs, options);
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;

  for (const [refPath, entry] of hoistRefs) {
    // Resolve the body once; its internal refs (enums, ext) inline exactly
    // as they did at every old call-site.
    const refFile = path.join(sourceDir, refPath.replace('/schemas/', ''));
    const { $schema, ...body } = resolveRefs(bodies.get(refPath), sourceDir, new Set([...ancestorRefs, refFile]), options);
    result.$defs = result.$defs || {};
    if (Object.prototype.hasOwnProperty.call(result.$defs, entry.defName)) {
      throw new Error(
        `hoistBySourceIdentity: root $defs already defines '${entry.defName}'; cannot hoist ${refPath} under that name.`
      );
    }
    result.$defs[entry.defName] = body;
  }
  return result;
}

/**
 * Hoist nested `$defs` and `definitions` blocks to the document root.
 *
 * After `resolveRefs` inlines a referenced schema, any local pointers it
 * carried (e.g. `#/$defs/baseIndividualAsset` authored inside `format.json`)
 * land wherever the inlining landed — typically deep inside an array item.
 * The pointer is still `#/$defs/...` but the `$defs` block is no longer at
 * the document root, so draft-07 validators (Ajv) can't resolve it.
 *
 * This function moves every nested `$defs` / `definitions` block up to the
 * root, deleting it from its nested location. Identical entries across
 * copies are deduped; conflicting entries throw.
 *
 * Note: `$defs` is the draft 2019-09+ name and `definitions` is the
 * draft-07 name. Both conventions appear in our source schemas, and a
 * local `#/...` pointer targets whichever spelling the author used, so we
 * hoist each into its own root-level block (rather than merging them).
 */
function hoistNestedDefsToRoot(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return schema;
  }

  const rootDefs = { ...(schema.$defs || {}) };
  const rootDefinitions = { ...(schema.definitions || {}) };

  // Key-order-insensitive deep equality. Used to distinguish "same shape
  // authored twice" (safe to dedupe) from "two different shapes under the
  // same name" (a real conflict). A plain `JSON.stringify` comparison
  // would false-positive on identical objects authored with different
  // key order.
  function canonicalize(value) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(canonicalize);
    return Object.keys(value)
      .sort()
      .reduce((acc, k) => { acc[k] = canonicalize(value[k]); return acc; }, {});
  }
  function sameDef(a, b) {
    return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
  }

  // Reject reserved property names. Source schemas are trusted today, but
  // `JSON.parse` surfaces a literal `"__proto__"` key as an own enumerable
  // property, so a plain `target[key] = value` assignment would mutate the
  // resulting object's prototype. Defensive, not reactive.
  const RESERVED_DEF_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  function mergeInto(target, key, value, originPath, blockName) {
    if (RESERVED_DEF_KEYS.has(key)) {
      throw new Error(
        `Refusing to hoist reserved key \`${blockName}.${key}\` (at ${originPath}). ` +
        `Source schemas may not use "__proto__", "constructor", or "prototype" as \`${blockName}\` entry names.`
      );
    }
    if (Object.prototype.hasOwnProperty.call(target, key) && !sameDef(target[key], value)) {
      throw new Error(
        `Conflicting \`${blockName}.${key}\` definitions encountered while hoisting nested defs (at ${originPath}). ` +
        `Two inlined schemas define different shapes under the same key.`
      );
    }
    target[key] = value;
  }

  // Assumes every `$defs` / `definitions` block encountered during the walk
  // is a JSON Schema keyword, not a property name in some schema-about-
  // schemas. True for every source schema in this repo — AdCP does not
  // author meta-schemas. Revisit if that changes: a correct disambiguation
  // would exempt the immediate child of `properties`, `patternProperties`,
  // and `dependentSchemas` from keyword treatment.
  function walk(node, path) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, `${path}[${i}]`));
      return;
    }

    if (path !== '' && node.$defs && typeof node.$defs === 'object' && !Array.isArray(node.$defs)) {
      for (const [k, v] of Object.entries(node.$defs)) {
        mergeInto(rootDefs, k, v, `${path}.$defs.${k}`, '$defs');
      }
      delete node.$defs;
    }
    if (path !== '' && node.definitions && typeof node.definitions === 'object' && !Array.isArray(node.definitions)) {
      for (const [k, v] of Object.entries(node.definitions)) {
        mergeInto(rootDefinitions, k, v, `${path}.definitions.${k}`, 'definitions');
      }
      delete node.definitions;
    }

    for (const [k, v] of Object.entries(node)) {
      walk(v, `${path}.${k}`);
    }
  }

  walk(schema, '');

  if (Object.keys(rootDefs).length > 0) schema.$defs = rootDefs;
  if (Object.keys(rootDefinitions).length > 0) schema.definitions = rootDefinitions;

  return schema;
}

/**
 * Whether `key` names a definitions block (`$defs` or `definitions`).
 *
 * The content-based hoists below look inside such a block but never count or
 * replace an entry itself: the entry is already a named definition. What an
 * entry contains is ordinary schema, and a large one can be the bulk of a
 * bundle. `hoistNestedDefsToRoot` moves an inlined document's `definitions`
 * to the root (`creative-manifest.json#/definitions/...`, say), so skipping
 * the block would leave its marked schemas and repeated enums inline.
 */
function isDefinitionsKey(key) {
  return key === '$defs' || key === 'definitions';
}

/** Calls `visit` on each entry of a definitions block. */
function forEachDefinition(block, visit) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return;
  for (const entry of Object.values(block)) visit(entry);
}

/**
 * After resolveRefs inlines every $ref, the same pure-enum schema can appear
 * at multiple paths in the bundled output. json-schema-to-typescript sees two
 * structurally identical inline shapes and emits both as Foo and Foo1, making
 * the generated type look like a versioned duplicate that doesn't exist.
 *
 * This function detects pure-enum schemas (type === 'string', has enum,
 * ≤ 4 top-level keys — allows title, description alongside type+enum) that
 * appear at 2+ locations, hoists each into root $defs, and
 * replaces every occurrence with a $ref pointer. Single-occurrence enums are
 * left inline — no change to those bundled schemas. Occurrences that
 * validate alike share one entry even when their annotations differ: an
 * annotation that not every occurrence states alike (`deprecated` on one
 * branch of a union, a field's own `description` or `default`) stays beside
 * that occurrence's $ref, and the $defs body omits it; see
 * `canonicalEnumBody`.
 *
 * Complex object schemas ($defs hoisting for objects) is intentionally out of
 * scope — see issue #3145 for the RFC on opt-in x-hoist markers.
 */
// Keys that describe a schema without constraining what it accepts.
// `resolveRefs` merges keys written beside a `$ref` into the inlined body, so
// `{ "$ref": "enums/x.json", "deprecated": true, "description": "..." }`
// reaches the hoist as an inline enum carrying the call-site's own
// annotations. Such a key is part of the enum's own definition only when
// every occurrence carries it with the same value.
const ANNOTATION_KEYS = new Set([
  'title', 'description', 'default', 'examples', 'deprecated', 'readOnly', 'writeOnly',
  'enumDescriptions', '$comment',
]);
function isAnnotationKey(key) {
  return ANNOTATION_KEYS.has(key) || key.startsWith('x-');
}

/**
 * Pick the `$defs` body for a duplicated enum from its inline occurrences.
 * Returns the body and the annotation keys that belong to call-sites, not to
 * the enum: those some occurrences carry and others lack or carry with
 * another value. The body keeps every other key, which all occurrences
 * share. It is the first occurrence that carries none of the call-site keys,
 * or the first occurrence with them removed. A `description` stays in the
 * body only if every occurrence has one and, when no occurrence is free of
 * call-site keys, all agree; `pointerFor` gives each occurrence whose
 * description differs from the body's its own.
 */
function canonicalEnumBody(occurrences) {
  const has = (o, key) => Object.prototype.hasOwnProperty.call(o, key);
  const annotationKeys = new Set(occurrences.flatMap(o => Object.keys(o))
    .filter(key => key !== 'description' && isAnnotationKey(key)));
  const callSiteKeys = new Set([...annotationKeys].filter(key => {
    const first = JSON.stringify(occurrences[0][key]);
    return occurrences.some(o => !has(o, key) || JSON.stringify(o[key]) !== first);
  }));
  const annotated = o => Object.keys(o).some(key => callSiteKeys.has(key));
  const unannotated = occurrences.find(o => !annotated(o));
  const body = { ...(unannotated || occurrences[0]) };
  for (const key of callSiteKeys) delete body[key];
  if (!unannotated && occurrences.some(o => o.description !== body.description)) delete body.description;
  if (occurrences.some(o => o.description === undefined)) delete body.description;
  return { body, callSiteKeys };
}

function hoistDuplicateInlineEnums(schema, scanDefs = []) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return schema;
  }

  function isPureEnum(s) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return false;
    return (
      s.type === 'string' &&
      Array.isArray(s.enum) &&
      !Object.keys(s).some(k => ['properties', 'items', 'oneOf', 'anyOf', 'allOf', 'not', '$ref', 'patternProperties'].includes(k))
    );
  }

  function fingerprint(s) {
    // Preserve enum value order — order-different arrays are distinct schemas.
    // Include title so two enums with same values but different titles are NOT
    // collapsed into one $ref (would silently rename one of them). Include
    // every other key that is not an annotation, so only occurrences that
    // validate alike share an entry.
    const validation = Object.keys(s)
      .filter(key => !isAnnotationKey(key) && key !== '$id' && key !== '$schema')
      .sort()
      .map(key => [key, s[key]]);
    return JSON.stringify({ title: s.title || null, validation });
  }

  // Pass 1: count occurrences of each pure-enum shape. Inside a `$defs` or
  // `definitions` block, only what the entries contain counts; an entry is
  // already a definition. Check array elements directly (symmetry with
  // Pass 2's array branch).
  const seen = new Map(); // fingerprint -> { schema, count }

  function track(s) {
    const fp = fingerprint(s);
    const entry = seen.get(fp);
    if (entry) { entry.count++; entry.occurrences.push(s); } else { seen.set(fp, { schema: s, count: 1, occurrences: [s] }); }
  }

  function collect(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (isPureEnum(item)) track(item);
        collect(item);
      }
      return;
    }
    for (const [key, val] of Object.entries(node)) {
      if (isDefinitionsKey(key)) { forEachDefinition(val, collect); continue; }
      if (isPureEnum(val)) track(val);
      collect(val);
    }
  }

  collect(schema);
  // Root $defs entries named in scanDefs (the status bodies of a task
  // response) are part of the tree, not hoisted definitions.
  for (const name of scanDefs) collect(schema.$defs[name]);

  // Build fingerprint → defName map for titled enums that appear 2+ times.
  // Untitled enums are left inline — we can't derive a meaningful type name
  // for them, and a generic "InlineEnumN" is worse than the status quo.
  const hoistMap = new Map();
  const usedNames = new Set(Object.keys(schema.$defs || {}));

  for (const [fp, { schema: s, count }] of seen) {
    if (count < 2 || !s.title) continue;
    let name = s.title.replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase()).replace(/[^a-zA-Z0-9]/g, '');
    name = name.charAt(0).toUpperCase() + name.slice(1);
    if (!name) continue; // skip titles that sanitize to empty string
    let safeName = name;
    let idx = 2;
    while (usedNames.has(safeName)) { safeName = name + idx++; }
    usedNames.add(safeName);
    hoistMap.set(fp, safeName);
  }

  if (hoistMap.size === 0) return schema;

  const rootDefs = { ...(schema.$defs || {}) };
  // Pre-populate $defs with all hoisted definitions before the replace pass.
  // The body holds only what every occurrence shares, so a `$ref` that marks
  // one use of the enum (the deprecated single-value branch of a
  // scalar-or-list union, a field's own `default`) does not mark the named
  // type.
  const hoisted = new Map(); // fingerprint -> { ref, body, callSiteKeys }
  for (const [fp, defName] of hoistMap) {
    const { body, callSiteKeys } = canonicalEnumBody(seen.get(fp).occurrences);
    rootDefs[defName] = body;
    hoisted.set(fp, { ref: `#/$defs/${defName}`, body, callSiteKeys });
  }

  // An occurrence becomes a `$ref` that keeps its call-site annotations
  // beside it, with its description when that differs from the hoisted one
  // (a field's own description, or the deprecation note): the same form
  // `hoistMarkedSchemas` writes. An occurrence that adds nothing to the
  // hoisted body becomes a bare `$ref`.
  function pointerFor(occurrence, { ref, body, callSiteKeys }) {
    const pointer = { $ref: ref };
    for (const key of Object.keys(occurrence)) {
      if (callSiteKeys.has(key)) pointer[key] = occurrence[key];
    }
    if (occurrence.description !== undefined && occurrence.description !== body.description) {
      pointer.description = occurrence.description;
    }
    return pointer;
  }

  // Pass 2: replace duplicate inline occurrences with $ref pointers, inside
  // definitions entries too, leaving the entries themselves in place.
  function replace(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        if (isPureEnum(node[i])) {
          const fp = fingerprint(node[i]);
          if (hoisted.has(fp)) { node[i] = pointerFor(node[i], hoisted.get(fp)); continue; }
        }
        replace(node[i]);
      }
      return;
    }
    for (const key of Object.keys(node)) {
      const val = node[key];
      if (isDefinitionsKey(key)) { forEachDefinition(val, replace); continue; }
      if (isPureEnum(val)) {
        const fp = fingerprint(val);
        if (hoisted.has(fp)) { node[key] = pointerFor(val, hoisted.get(fp)); continue; }
      }
      replace(val);
    }
  }

  replace(schema);
  for (const name of scanDefs) replace(schema.$defs[name]);
  schema.$defs = rootDefs;
  return schema;
}

/**
 * Hoist complex schemas explicitly marked with `x-adcp-hoist: true` into
 * root `$defs` and replace every inline occurrence with a `$ref` pointer.
 *
 * Companion to `hoistDuplicateInlineEnums`. Pure enums hoist automatically
 * because the merge is semantics-preserving. Complex objects do not:
 * structural identity ≠ semantic identity (e.g. BriefAsset and VASTAsset
 * happen to share fields today but represent different lifecycle concepts).
 * Spec authors opt in per-schema by setting `x-adcp-hoist: true` on the
 * source schema's root. The marker is a build-time directive, not a wire
 * contract — it is stripped from the bundled output (both at canonical
 * `$defs` entries and on a pre-existing `$defs` or `definitions` entry
 * that is not itself hoisted).
 *
 * Name derivation: uses `title`, sanitized to PascalCase, suffixed with an
 * integer ONLY when colliding with a pre-existing `$defs` key. Two marked
 * schemas with the same title but distinct shapes is a hard error — the
 * suffix path would silently rename one of them, defeating the directive's
 * purpose. A schema marked `x-adcp-hoist: true` without a usable `title`
 * is also a hard error — the directive is meant to be deliberate.
 *
 * Hoists at any occurrence count (≥1). The directive declares intent
 * ("this is a canonical named type"); the bundler honors it even when the
 * schema appears only once, so adding a second use later does not change
 * the codegen surface.
 *
 * See issue #4557.
 */
const HOIST_MARKER = 'x-adcp-hoist';
// Build-time key set by `resolveRefs` on a `$ref` call-site whose target is
// marked and which carries sibling keys. Holds the unmerged target body;
// `hoistMarkedSchemas` replaces it with the `$ref` to the hoisted entry.
const HOIST_TARGET_KEY = 'x-adcp-hoist-target';

function hoistMarkedSchemas(schema, scanDefs = []) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return schema;
  }

  function isMarked(s) {
    return s && typeof s === 'object' && !Array.isArray(s) && s[HOIST_MARKER] === true;
  }

  function canonicalize(value) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(canonicalize);
    return Object.keys(value)
      .sort()
      .reduce((acc, k) => { acc[k] = canonicalize(value[k]); return acc; }, {});
  }

  function fingerprint(s) {
    const { [HOIST_MARKER]: _omit, ...rest } = s;
    return JSON.stringify(canonicalize(rest));
  }

  function sanitizeName(title) {
    let name = title.replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase()).replace(/[^a-zA-Z0-9]/g, '');
    return name.charAt(0).toUpperCase() + name.slice(1);
  }

  // Pass 1: collect every marked schema. An entry of a `$defs` or
  // `definitions` block is already canonical and is not collected, but the
  // marked schemas it contains are. Recurse into marked nodes too so nested
  // markers (a marked schema referenced inside another marked schema) are
  // also tracked.
  const seen = new Map(); // fingerprint -> { schema, title }

  function track(s) {
    const fp = fingerprint(s);
    if (!seen.has(fp)) seen.set(fp, { schema: s, title: s.title });
  }

  function collect(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (isMarked(item)) track(item);
        collect(item);
      }
      return;
    }
    for (const [key, val] of Object.entries(node)) {
      if (isDefinitionsKey(key)) { forEachDefinition(val, collect); continue; }
      if (isMarked(val)) track(val);
      collect(val);
    }
  }

  collect(schema);
  // Root $defs entries named in scanDefs (the status bodies of a task
  // response) are part of the tree, not hoisted definitions.
  for (const name of scanDefs) collect(schema.$defs[name]);

  if (seen.size === 0) {
    // No markers found at hoist-eligible sites. Still strip any stray
    // marker on a `$defs` or `definitions` entry itself — the directive
    // must not leak into the bundled output regardless of where it was
    // authored.
    collapseHoistTargets(schema);
    stripStrayMarkers(schema);
    return schema;
  }

  // Map each fingerprint to a $defs name derived from title.
  // Two distinct fingerprints producing the same sanitized base name is
  // a spec-author bug — the directive promises "this title is canonical".
  // Reject loudly rather than silently suffixing one of them.
  const hoistMap = new Map();
  const basenameToFingerprint = new Map();
  const existingDefs = new Set(Object.keys(schema.$defs || {}));
  const usedNames = new Set(existingDefs);

  for (const [fp, { schema: s, title }] of seen) {
    if (!title || typeof title !== 'string') {
      throw new Error(
        `${HOIST_MARKER}: true requires a non-empty \`title\` on the source schema. ` +
        `Got: ${JSON.stringify(s).slice(0, 200)}`
      );
    }
    const base = sanitizeName(title);
    if (!base) {
      throw new Error(`${HOIST_MARKER}: title '${title}' sanitizes to an empty name.`);
    }
    const priorFp = basenameToFingerprint.get(base);
    if (priorFp && priorFp !== fp) {
      throw new Error(
        `${HOIST_MARKER}: two distinct schemas marked with title '${title}' ` +
        `would both derive the $defs name '${base}'. Pick distinct titles — ` +
        `the directive promises a canonical name and silently suffixing one ` +
        `would defeat the purpose.`
      );
    }
    basenameToFingerprint.set(base, fp);
    // Suffix only against pre-existing $defs (legitimate name collision
    // with non-marker definitions). Same-title-across-marked-sites was
    // rejected above.
    let safeName = base;
    let idx = 2;
    while (usedNames.has(safeName)) { safeName = base + idx++; }
    usedNames.add(safeName);
    hoistMap.set(fp, safeName);
  }

  // Build canonical $defs entries with the directive stripped (it is a
  // build-time annotation, not a wire contract).
  const rootDefs = { ...(schema.$defs || {}) };
  for (const [fp, defName] of hoistMap) {
    const { [HOIST_MARKER]: _omit, ...canonical } = seen.get(fp).schema;
    rootDefs[defName] = canonical;
  }
  schema.$defs = rootDefs;

  // Pass 2: replace marked occurrences with $ref. Walks the entire schema
  // (including inside $defs) so nested markers — a marked schema reached
  // through another marked schema — also collapse to $refs. The `isMarked`
  // check guards against re-replacing the canonical entries we just
  // placed in rootDefs (their outer marker is already stripped).
  function replace(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        if (isMarked(node[i])) {
          const fp = fingerprint(node[i]);
          if (hoistMap.has(fp)) { node[i] = { $ref: `#/$defs/${hoistMap.get(fp)}` }; continue; }
        }
        replace(node[i]);
      }
      return;
    }
    for (const key of Object.keys(node)) {
      const val = node[key];
      if (isMarked(val)) {
        const fp = fingerprint(val);
        if (hoistMap.has(fp)) { node[key] = { $ref: `#/$defs/${hoistMap.get(fp)}` }; continue; }
      }
      replace(val);
    }
  }

  replace(schema);
  for (const name of scanDefs) replace(schema.$defs[name]);

  // Call-sites that carried keys beside a `$ref` to a marked schema now hold
  // `{ [HOIST_TARGET_KEY]: { $ref }, ...siblings }`; fold them into
  // `{ $ref, ...siblings }`.
  collapseHoistTargets(schema);

  // Final sweep: delete any stray `x-adcp-hoist` keys that survived (e.g.
  // the marker on a `$defs` or `definitions` entry that Pass 1 does not
  // collect). The directive must never appear in bundled output.
  stripStrayMarkers(schema);

  return schema;
}

/**
 * Fold every `HOIST_TARGET_KEY` left by `resolveRefs` back into its node.
 * A hoisted target (now `{ $ref }`) becomes the node's `$ref`, so the
 * call-site keeps its sibling keys next to the pointer, the same form
 * `hoistBySourceIdentity` writes. A target that was not hoisted is merged
 * as `resolveRefs` would have merged it, with the call-site keys winning.
 */
function collapseHoistTargets(node) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collapseHoistTargets(item);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(node, HOIST_TARGET_KEY)) {
    const target = node[HOIST_TARGET_KEY];
    delete node[HOIST_TARGET_KEY];
    const siblings = { ...node };
    for (const key of Object.keys(node)) delete node[key];
    const hoisted = target && typeof target === 'object' && !Array.isArray(target)
      && Object.keys(target).length === 1 && typeof target.$ref === 'string';
    Object.assign(node, hoisted ? { $ref: target.$ref } : target, siblings);
  }
  for (const val of Object.values(node)) collapseHoistTargets(val);
}

function stripStrayMarkers(node) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) stripStrayMarkers(item);
    return;
  }
  if (HOIST_MARKER in node) delete node[HOIST_MARKER];
  for (const val of Object.values(node)) stripStrayMarkers(val);
}

/**
 * Walk a bundled schema and rewrite every nested `$id` from the
 * source-form (`/schemas/core/foo.json`) to the versioned flat-tree
 * URI (`/schemas/{version}/core/foo.json`). The root `$id` is left
 * unchanged here — it gets the bundled-tree rewrite separately.
 *
 * Why a post-pass: `resolveRefs` reads source files and now preserves
 * inlined `$id`s, but it doesn't carry the version. Stamping versions
 * here keeps `resolveRefs` version-agnostic and matches the flat-tree
 * `$id` rewrite that `applyVersionToSchemas` performs on dist files.
 */
function versionInlineSchemaIds(schema, version) {
  function walk(node, isRoot) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, false);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === '$id' && !isRoot && typeof value === 'string' && value.startsWith('/schemas/') && !value.startsWith(`/schemas/${version}/`)) {
        node[key] = value.replace('/schemas/', `/schemas/${version}/`);
      } else if (value && typeof value === 'object') {
        walk(value, false);
      }
    }
  }
  walk(schema, true);
}

/**
 * Strip `$id` from any inlined subtree whose descendants contain a
 * local `$ref` (i.e. `#/...` rooted at the document).
 *
 * `hoistDuplicateInlineEnums` and `hoistNestedDefsToRoot` move shared
 * definitions to the document's root `$defs` block and rewrite their
 * call-sites to `{$ref: "#/$defs/Foo"}`. JSON Schema resolves those
 * relative fragment refs against the *nearest enclosing `$id`* — so
 * preserving `$id` on an inlined subtree changes the resolution scope,
 * and a hoisted `#/$defs/Foo` inside that subtree no longer reaches
 * the root-level definition. Ajv reports
 * "can't resolve reference #/$defs/Foo from id <inlined-$id>".
 *
 * Strip the conflicting `$id` so the local fragment resolves against
 * the document root again. Subtrees that don't contain hoisted refs
 * keep their `$id` and surface the deep schema identity to SDK error
 * reporting (the value preserved by #3868).
 */
function stripIdsFromSubtreesWithLocalRefs(schema) {
  function hasLocalRef(node) {
    if (!node || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some(hasLocalRef);
    if (typeof node.$ref === 'string' && node.$ref.startsWith('#/')) return true;
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object' && hasLocalRef(value)) return true;
    }
    return false;
  }
  function walk(node, isRoot) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, false);
      return;
    }
    if (!isRoot && typeof node.$id === 'string' && hasLocalRef(node)) {
      delete node.$id;
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') walk(value, false);
    }
  }
  walk(schema, true);
}

/**
 * Dedupe `$id` within a bundled schema document.
 *
 * Same source schema referenced from multiple co-locations (e.g.
 * `version-envelope` in an `allOf`, `activation-key` in two `oneOf`
 * branches of a deployment shape) produces multiple inlined subtrees
 * with identical `$id` values. Ajv rejects this with "reference X
 * resolves to more than one schema" — even in `strict: false` mode,
 * because duplicate `$id` registration is a structural error, not a
 * strictness lint.
 *
 * First-wins: keep `$id` on the first occurrence the walker visits,
 * strip it from subsequent occurrences. The first occurrence anchors
 * the schema's identity for SDK error reporting (longest-prefix-match
 * walks up to find the nearest `$id`-bearing ancestor); subsequent
 * occurrences fall back to that nearest ancestor — typically the
 * response root, which is fine because they describe the same shape.
 *
 * The root `$id` is recorded as seen so a nested occurrence with the
 * same value (degenerate but possible) doesn't shadow it.
 */
function dedupBundledSchemaIds(schema) {
  const seen = new Set();
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node.$id === 'string') {
      if (seen.has(node.$id)) {
        delete node.$id;
      } else {
        seen.add(node.$id);
      }
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') walk(value);
    }
  }
  walk(schema);
}

/**
 * Source schemas that are hoisted to root `$defs` by identity rather than
 * inlined at every `$ref` call-site. `core/provenance.json` is referenced
 * from ~25 asset/manifest schemas, so inlining multiplied its ~300-line
 * body 40-80x per bundled response. See #4875.
 */
/**
 * The source documents a bundle states once, under root `$defs`, instead of
 * inlining at every call-site: every whole document the root reaches through
 * `$ref`, except enum documents (`hoistDuplicateInlineEnums` names those),
 * `x-adcp-hoist` documents (`hoistMarkedSchemas` names those), documents
 * with no usable `title`, and documents whose title another reached document
 * shares. `hoistBySourceIdentity` hoists the ones the bundle references
 * twice or more and inlines the rest, so each document's body appears once.
 * Started with `core/provenance.json` (#4875); generalized for #9129.
 */
function sharedDocumentRefs(schema, sourceDir, rootFile) {
  const visited = new Set();
  const byTitle = new Map();
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key !== '$ref' || typeof value !== 'string') {
        visit(value);
        continue;
      }
      if (!value.startsWith('/schemas/') || visited.has(value)) continue;
      visited.add(value);
      const [docRef, fragment = ''] = value.split('#');
      const file = path.join(sourceDir, docRef.replace('/schemas/', ''));
      if (!fs.existsSync(file)) continue; // resolveRefs reports a dangling ref
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (fragment) {
        // A fragment ref inlines that node only; follow what it reaches.
        const target = fragment.slice(1).split('/').reduce(
          (n, seg) => (n && typeof n === 'object' ? n[seg.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined),
          doc
        );
        visit(target);
        continue;
      }
      if (file === rootFile) continue;
      const defName = typeof doc.title === 'string' ? doc.title.replace(/[^A-Za-z0-9_]/g, '') : '';
      const isEnum = Array.isArray(doc.enum);
      if (defName && !isEnum && doc[HOIST_MARKER] !== true && !['__proto__', 'constructor', 'prototype'].includes(defName)) {
        if (!byTitle.has(defName)) byTitle.set(defName, []);
        byTitle.get(defName).push(value);
      }
      visit(doc);
    }
  };
  visit(schema);
  return [...byTitle.values()].filter(refs => refs.length === 1).map(([ref]) => ref);
}

/** The status bodies a generated task response's branches name, once each. */
function statusBodyRefs(schema) {
  if (!schema || !schema['x-generated'] || !Array.isArray(schema.oneOf)) return [];
  const refs = schema.oneOf.flatMap((branch) => [...(branch.allOf || []), ...(branch.anyOf || [])])
    .map((member) => member && member.$ref)
    .filter((ref) => typeof ref === 'string');
  return [...new Set(refs)];
}

/**
 * Generate bundled (dereferenced) schemas
 * These have all $ref resolved inline for tools that can't handle references
 * @returns {{ successCount: number, failures: Array<{ schema: string, message: string }> }}
 */
async function generateBundledSchemas(sourceDir, bundledDir, version) {
  ensureDir(bundledDir);

  // Source documents plus the documents the build generates from them
  // (every task's response).
  const schemaFiles = [
    ...findSchemaFiles(sourceDir),
    ...[...generatedSchemaDocuments(sourceDir).keys()].map(rel => path.join(sourceDir, ...rel.split('/'))),
  ];
  let successCount = 0;
  // Every root that fails to bundle, as { schema, message }. The loop keeps
  // going so one build lists every failure; main() fails the build on any.
  const failures = [];

  // Only bundle request/response schemas - these are the "root" schemas
  // that tools actually validate against. Core objects like product.json
  // are already embedded inside response schemas when bundled.
  const bundlePatterns = [
    /media-buy\/.*-request\.json$/,
    /media-buy\/.*-response\.json$/,
    /signals\/.*-request\.json$/,
    /signals\/.*-response\.json$/,
    /creative\/.*-request\.json$/,
    /creative\/.*-response\.json$/,
    /property\/.*-request\.json$/,
    /property\/.*-response\.json$/,
    /content-standards\/.*-request\.json$/,
    /content-standards\/.*-response\.json$/,
    /sponsored-intelligence\/.*-request\.json$/,
    /sponsored-intelligence\/.*-response\.json$/,
    /protocol\/.*-request\.json$/,
    /protocol\/.*-response\.json$/,
    /core\/tasks-.*-request\.json$/,
    /core\/tasks-.*-response\.json$/,
  ];

  for (const schemaPath of schemaFiles) {
    const relativePath = path.relative(sourceDir, schemaPath);

    // Only bundle schemas matching our patterns
    const shouldBundle = bundlePatterns.some(pattern => pattern.test(relativePath));
    if (!shouldBundle) continue;

    try {
      // Read the schema (a task response is generated, not on disk)
      const schema = readSourceSchemaDocument(schemaPath, sourceDir);

      // Resolve all $refs. A document the bundle references twice or more
      // is written once to root $defs instead of being inlined at every
      // call-site, keeping per-call-site `description` siblings. See #4875
      // and #9129.
      // A task response keeps each status body once in root $defs however
      // often it is referenced: its branches name the bodies by reference, so
      // a validator compiles each body on its own (inlined, the get_products
      // bodies compile into one function whose call stack overflows), and a
      // body's pointers into another body (the failed body's completed
      // fields) point into that entry instead of copying it.
      const statusBodies = statusBodyRefs(schema);
      const dereferenced = hoistBySourceIdentity(
        schema, sourceDir,
        [...new Set([...sharedDocumentRefs(schema, sourceDir, schemaPath), ...statusBodies])],
        new Set([schemaPath]),
        { alwaysHoist: new Set(statusBodies) },
      );

      // After inlining, referenced schemas that carried local `#/$defs/...`
      // pointers leave their `$defs` nested wherever they were inlined —
      // which breaks draft-07 validators that expect root-level `$defs`.
      // Hoist every nested `$defs` / `definitions` block to the root so
      // those pointers resolve. See #2648.
      hoistNestedDefsToRoot(dereferenced);

      // Hoist pure-enum schemas that were inlined 2+ times to $defs and
      // replace duplicates with $ref pointers. Eliminates the Foo / Foo1
      // numbered-suffix codegen artifact. See #3145.
      // The status bodies kept in root $defs are scanned like the rest.
      const statusBodyDefs = Object.keys(dereferenced.$defs || {})
        .filter((name) => statusBodies.includes(dereferenced.$defs[name] && dereferenced.$defs[name].$id));
      hoistDuplicateInlineEnums(dereferenced, statusBodyDefs);

      // Hoist complex schemas explicitly marked with `x-adcp-hoist: true`
      // to $defs and replace inline occurrences with $ref. Opt-in companion
      // to the pure-enum auto-hoist for spec-author-declared canonical
      // shared types. See #4557.
      hoistMarkedSchemas(dereferenced, statusBodyDefs);


      // Stamp inlined sub-schema `$id`s with the version (#3868). Source
      // schemas declare `$id` as `/schemas/core/foo.json` (unversioned);
      // `resolveRefs` now preserves these on inlined subtrees so SDK
      // error reporting can name the deep sub-schema. Rewrite each
      // inner `$id` to the versioned flat-tree URI
      // (`/schemas/{version}/core/foo.json`) — the published identity
      // of the un-bundled sub-schema, which is what consumers want to
      // resolve. The root `$id` is canonicalized separately below.
      versionInlineSchemaIds(dereferenced, version);

      // Strip $id from subtrees whose descendants contain hoisted
      // local refs — preserving $id there would change the resolution
      // scope and break `#/$defs/...` lookups against the document
      // root.
      stripIdsFromSubtreesWithLocalRefs(dereferenced);

      // Dedupe inlined $ids — Ajv (and any draft-07 validator) refuses
      // to compile a schema with duplicate $ids, even in non-strict
      // mode. First-wins keeps the bundle compilable while preserving
      // the deep $id at the first occurrence of each sub-schema.
      dedupBundledSchemaIds(dereferenced);

      // A bundled schema is an alternate representation of the canonical
      // document, not a distinct schema resource. Keep the canonical root
      // identity even though the artifact is retrieved through bundled/.
      canonicalizePublishedSchemaUris(dereferenced, version);

      // Add metadata indicating this is bundled
      dereferenced._bundled = {
        generatedAt: BUILD_TIMESTAMP,
        note: 'This is a bundled schema: every $ref resolves within this document. A schema it uses more than once is stated once under $defs. For the modular version with references, use the parent directory.'
      };

      // Write bundled schema
      const outputPath = path.join(bundledDir, relativePath);
      ensureDir(path.dirname(outputPath));
      fs.writeFileSync(outputPath, JSON.stringify(dereferenced, null, 2));
      successCount++;
    } catch (error) {
      console.error(`   ❌ Failed to bundle ${relativePath}: ${error.message}`);
      failures.push({ schema: relativePath, message: error.message });
    }
  }

  return { successCount, failures };
}

/**
 * Fails the build when any root failed to bundle. main() calls it after it
 * writes every other output, so one run lists every failure.
 * @param {Array<{ bundledDir: string, schema: string, message: string }>} failures
 */
function assertNoBundleFailures(failures) {
  if (failures.length === 0) return;
  const lines = failures.map(({ bundledDir, schema, message }) =>
    `   ${path.relative(REPO_ROOT, path.join(bundledDir, schema))}: ${message}`);
  throw new Error(`${failures.length} bundled schema(s) failed to build:\n${lines.join('\n')}`);
}

function generateMcpProjectionForVersion(versionDir, urlVersion) {
  const targetDir = path.join(versionDir, 'mcp', MCP_PROTOCOL_VERSION);
  const manifestPath = path.join(versionDir, 'manifest.json');
  // The projection and its role profiles project the manifest's tools. A
  // tree with none (a `--root` fixture; this repository's manifest schema
  // requires at least one) has nothing to project.
  if (Object.keys(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).tools || {}).length === 0) {
    console.log(`   ✓ No tools in manifest.json; MCP ${MCP_PROTOCOL_VERSION} projection skipped`);
    return;
  }
  const stats = generateMcpSchemaProjection({
    sourceDir: SOURCE_DIR,
    targetDir,
    manifestPath,
    urlVersion,
    manifestMetadata: {
      canonical_wire_manifest: '../../manifest.json',
    },
    // Compliance and media-buy schemas carry the full product/package graph.
    // Rewrite root-anchored cross-def refs to embedded-resource canonical $id
    // URIs to avoid ~100-byte URL-prefix overhead per cross-def pointer (#8041).
    schemaRewriteEmbeddedRefs: (_toolName, tool) => tool.protocol === 'compliance' || tool.protocol === 'media-buy',
  });
  console.log(
    `   ✓ MCP ${MCP_PROTOCOL_VERSION} projection: ${stats.toolCount} tools, ${stats.schemaCount} schemas, `
      + `${(stats.totalBytes / (1024 * 1024)).toFixed(2)} MiB total, `
      + `${Math.ceil(stats.largestSchemaBytes / 1024)} KiB largest`
  );

  const canonicalManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  // A surface is a release line, never a prerelease checkpoint: an x.y
  // prerelease (the manifest's adcp_version during a beta, such as
  // 4.0.0-beta.0) exposes the x.y.0 surface, as the package cap below does.
  const surfaceOf = version => (semver.prerelease(version)
    ? `${semver.major(version)}.${semver.minor(version)}.0`
    : version);
  const declaredSurfaceVersion = [
    canonicalManifest.adcp_version,
    ...Object.values(canonicalManifest.tools || {}).map(tool => tool.added_in).filter(Boolean),
  ].filter(version => semver.valid(version)).map(surfaceOf).sort(semver.rcompare)[0];
  // A tool added for the next minor (for example added_in 3.3.0 while the
  // package is still 3.2.x) is not part of the active surface until the
  // package enters that line, so cap the surface at the package's active
  // version: x.y.0 for an x.y prerelease, otherwise the released version.
  const packageVersion = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')).version;
  const packageSurfaceVersion = surfaceOf(packageVersion);
  const surfaceVersion = semver.lte(declaredSurfaceVersion, packageSurfaceVersion)
    ? declaredSurfaceVersion
    : packageSurfaceVersion;
  const isActiveProductionTool = tool => (
    tool.protocol !== 'compliance'
    && (!tool.added_in || semver.lte(tool.added_in, surfaceVersion))
    && (!tool.deprecated_in || semver.gt(tool.deprecated_in, surfaceVersion))
  );
  const productionTargetDir = path.join(targetDir, 'profiles', 'production');
  const productionStats = generateMcpSchemaProjection({
    sourceDir: SOURCE_DIR,
    targetDir: productionTargetDir,
    manifestPath,
    urlVersion,
    schemaUrlPrefix: `${urlVersion}/mcp/${MCP_PROTOCOL_VERSION}/profiles/production`,
    annotationMode: 'structural',
    toolFilter: (_toolName, tool) => isActiveProductionTool(tool),
    manifestMetadata: {
      profile: 'production',
      surface_version: surfaceVersion,
      filters: {
        exclude_protocols: ['compliance'],
        exclude_deprecated: true,
      },
      complete_discovery_projection: '../../manifest.json',
      canonical_wire_manifest: '../../../../manifest.json',
    },
  });
  console.log(
    `   ✓ Production ${surfaceVersion} profile: ${productionStats.toolCount} tools, `
      + `${productionStats.schemaCount} schemas, `
      + `${(productionStats.totalBytes / (1024 * 1024)).toFixed(2)} MiB structural projection`
  );

  for (const profileName of Object.keys(MCP_ROLE_PROFILE_TOOLS)) {
    const toolNames = mcpRoleProfileTools(profileName, surfaceVersion);
    const missingTools = toolNames.filter(toolName => !canonicalManifest.tools?.[toolName]);
    if (missingTools.length > 0) {
      throw new Error(`${profileName} MCP profile names unknown tools: ${missingTools.join(', ')}`);
    }
    const inactiveTools = toolNames.filter(toolName => (
      !isActiveProductionTool(canonicalManifest.tools[toolName])
    ));
    if (inactiveTools.length > 0) {
      throw new Error(`${profileName} MCP profile names inactive tools: ${inactiveTools.join(', ')}`);
    }

    const selectedTools = new Set(toolNames);
    const selectedTaskResultOverrides = new Set(
      MCP_ROLE_PROFILE_TASK_RESULT_OVERRIDES[profileName] || []
    );
    const profileTargetDir = path.join(targetDir, 'profiles', profileName);
    const profileStats = generateMcpSchemaProjection({
      sourceDir: SOURCE_DIR,
      targetDir: profileTargetDir,
      manifestPath,
      urlVersion,
      schemaUrlPrefix: `${urlVersion}/mcp/${MCP_PROTOCOL_VERSION}/profiles/${profileName}`,
      annotationMode: 'structural',
      toolFilter: (toolName, tool) => selectedTools.has(toolName) && isActiveProductionTool(tool),
      taskResultOverrideFilter: taskType => selectedTaskResultOverrides.has(taskType),
      manifestMetadata: {
        profile: profileName,
        profile_kind: 'active-role-catalog',
        surface_version: surfaceVersion,
        compatibility_scope: mcpRoleProfileCompatibilityScope(surfaceVersion),
        filters: {
          include_tools: toolNames,
          exclude_deprecated: true,
        },
        delivery: `active ${semver.major(surfaceVersion)}.${semver.minor(surfaceVersion)} role-filtered discovery inputs and response schemas; canonical wire schemas remain the call-validation authority`,
        complete_discovery_projection: '../../manifest.json',
        canonical_wire_manifest: '../../../../manifest.json',
      },
    });
    if (profileStats.toolCount !== toolNames.length) {
      throw new Error(
        `${profileName} MCP profile generated ${profileStats.toolCount} tools; expected ${toolNames.length}`
      );
    }

    const modelContextTargetDir = path.join(profileTargetDir, 'model-context');
    const modelContextStats = generateMcpSchemaProjection({
      sourceDir: SOURCE_DIR,
      targetDir: modelContextTargetDir,
      manifestPath,
      urlVersion,
      schemaUrlPrefix: `${urlVersion}/mcp/${MCP_PROTOCOL_VERSION}/profiles/${profileName}/model-context`,
      annotationMode: 'model-context',
      schemaFields: ['inputSchema'],
      toolFilter: (toolName, tool) => selectedTools.has(toolName) && isActiveProductionTool(tool),
      manifestMetadata: {
        profile: profileName,
        profile_kind: 'active-role-catalog',
        view: 'client-prompt-inputs',
        surface_version: surfaceVersion,
        compatibility_scope: mcpRoleProfileCompatibilityScope(surfaceVersion),
        filters: {
          include_tools: toolNames,
          exclude_deprecated: true,
        },
        delivery: 'client-side prompt input projection; the parent profile supplies tools/list discovery inputs, while canonical wire schemas validate calls',
        discovery_profile: '../manifest.json',
        complete_discovery_projection: '../../../manifest.json',
        canonical_wire_manifest: '../../../../../manifest.json',
      },
    });
    console.log(
      `   ✓ ${profileName} ${surfaceVersion} profile: ${profileStats.toolCount} tools, `
        + `${(profileStats.totalBytes / (1024 * 1024)).toFixed(2)} MiB discovery/response schemas, `
        + `${(modelContextStats.totalBytes / 1024).toFixed(0)} KiB model context`
    );
  }
  return stats;
}

/**
 * Copy schemas from a source directory to a skill schemas directory
 * Returns the count of files copied
 */
function copySchemaDir(sourceDir, targetDir) {
  if (!fs.existsSync(sourceDir)) {
    return 0;
  }

  ensureDir(targetDir);
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  let count = 0;

  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.json')) {
      const sourcePath = path.join(sourceDir, entry.name);
      const targetPath = path.join(targetDir, entry.name);
      fs.copyFileSync(sourcePath, targetPath);
      count++;
    }
  }

  return count;
}

/**
 * Generate schemas for a single skill
 * Returns the count of files copied, or 0 if source doesn't exist
 */
function generateSkillSchema(versionDir, version, protocol, skillName) {
  const sourceDir = path.join(versionDir, protocol);
  const skillDir = path.join(SKILLS_DIR, skillName, 'schemas');

  if (!fs.existsSync(sourceDir)) {
    return 0;
  }

  if (fs.existsSync(skillDir)) {
    fs.rmSync(skillDir, { recursive: true, force: true });
  }
  ensureDir(skillDir);

  let count = copySchemaDir(sourceDir, skillDir);
  count += copySchemaDir(path.join(versionDir, 'core'), path.join(skillDir, 'core'));
  count += copySchemaDir(path.join(versionDir, 'enums'), path.join(skillDir, 'enums'));

  console.log(`📚 Generated skill schemas: skills/${skillName}/schemas/ (${count} files from ${version})`);
  return count;
}

/**
 * Generate skill schemas from versioned dist schemas
 * Copies protocol schemas to skills/{protocol}/schemas/
 */
function generateSkillSchemas(versionDir, version) {
  const skills = [
    { protocol: 'media-buy', skillName: 'adcp-media-buy' },
    { protocol: 'creative', skillName: 'adcp-creative' },
    { protocol: 'signals', skillName: 'adcp-signals' },
  ];

  let totalCount = 0;
  for (const { protocol, skillName } of skills) {
    const count = generateSkillSchema(versionDir, version, protocol, skillName);
    if (count === 0 && protocol === 'media-buy') {
      console.log(`   ⚠️  No media-buy schemas found in ${versionDir}`);
    }
    totalCount += count;
  }

  return totalCount;
}

async function main() {
  const version = getVersion();
  const majorVersion = getMajorVersion(version);
  const latestReleasedVersion = findLatestReleasedVersion();

  if (isRelease) {
    console.log(`🚀 RELEASE BUILD: Creating schemas for AdCP v${version}`);
  } else {
    console.log(`📦 Development build: Updating latest/ schemas`);
  }
  console.log(`   Source: ${SOURCE_DIR}`);
  console.log(`   Target: ${DIST_DIR}`);
  if (latestReleasedVersion) {
    console.log(`   Latest released version: ${latestReleasedVersion}`);
  }
  console.log('');

  // Lint mutating request schemas before we build anything — a schema
  // that's supposed to be mutating but forgets idempotency_key is a
  // latent spec bug that silently bypasses the storyboard-level lint.
  lintMutatingRequestsRequireIdempotencyKey(SOURCE_DIR);

  // Lint vendor metric uniqueness: enforce the semantic uniqueness key
  // (vendor.domain, vendor.brand_id, metric_id) documented in
  // reporting-capabilities.json and delivery-metrics.json. JSON Schema
  // uniqueItems was deliberately omitted because BrandRef's optional
  // fields defeat deep-equal; this build-time check enforces the MUST
  // constraint on example payloads embedded in schema files. Issue #3502.
  lintVendorMetricSemanticUniqueness(SOURCE_DIR);

  // Lint error-code enumMetadata coverage: every enum value MUST have a
  // structured recovery classification, and that classification MUST agree
  // with the "Recovery: X" prose in enumDescriptions. Stops the
  // hand-transcribed-recovery drift bug (adcp#3725).
  lintErrorCodeEnumMetadata(SOURCE_DIR);

  // Update source registry version
  updateSourceRegistry(version);

  // Ensure dist directory exists
  ensureDir(DIST_DIR);

  // Roots that failed to bundle, across every tree this run builds.
  const bundleFailures = [];

  if (isRelease) {
    // RELEASE MODE: Create a new versioned directory
    const versionDir = path.join(DIST_DIR, version);

    if (fs.existsSync(versionDir)) {
      console.log(`⚠️  Version ${version} already exists. Overwriting...`);
      fs.rmSync(versionDir, { recursive: true, force: true });
    }

    console.log(`📋 Creating release: dist/schemas/${version}/`);
    ensureDir(versionDir);
    copyAndTransformSchemas(SOURCE_DIR, versionDir, version);
    const asyncRefCount = copyAsyncResponseRefsToCore(versionDir);
    console.log(`   ✓ Copied ${asyncRefCount} async response schemas to core/async-response-refs/`);

    // Build extensions (auto-discovered, filtered by version)
    console.log(`🔌 Building extensions for ${version}`);
    const extResult = buildExtensions(SOURCE_DIR, versionDir, version);
    if (extResult.total === 0) {
      console.log(`   ✓ No extensions defined yet (empty registry created)`);
    } else {
      console.log(`   ✓ Included ${extResult.included}/${extResult.total} extensions: ${extResult.extensions.join(', ') || 'none'}`);
    }

    // Generate the canonical tool/error/specialism manifest (adcp#3725).
    const manifestStats = writeManifest(SOURCE_DIR, versionDir, version, version, REPO_ROOT);
    console.log(`📑 Generated manifest.json (${manifestStats.tools} tools, ${manifestStats.mutating} mutating, ${manifestStats.error_codes} error codes, ${manifestStats.specialisms} specialisms)`);

    // Generate bundled schemas for release
    const bundledDir = path.join(versionDir, 'bundled');
    console.log(`📦 Generating bundled schemas to dist/schemas/${version}/bundled/`);
    const { successCount, failures } = await generateBundledSchemas(SOURCE_DIR, bundledDir, version);
    bundleFailures.push(...failures.map(failure => ({ bundledDir, ...failure })));
    console.log(`   ✓ Bundled ${successCount} schemas${failures.length > 0 ? ` (${failures.length} failed)` : ''}`);
    console.log(`🔀 Generating MCP ${MCP_PROTOCOL_VERSION} JSON Schema projection`);
    generateMcpProjectionForVersion(versionDir, version);

    // Note: Version aliases (v2, v2.5, v1, latest) are handled by HTTP middleware
    // No symlinks needed - the server rewrites /schemas/v2.5/* to /schemas/2.5.1/*

    // Also update latest/ to match the release
    const latestDir = path.join(DIST_DIR, 'latest');
    if (fs.existsSync(latestDir)) {
      fs.rmSync(latestDir, { recursive: true, force: true });
    }
    console.log(`📋 Updating latest/ to match release`);
    ensureDir(latestDir);
    copyAndTransformSchemas(SOURCE_DIR, latestDir, 'latest');
    pinSchemaRootDeclaredVersion(latestDir, version);
    copyAsyncResponseRefsToCore(latestDir);

    // Build extensions for latest (using full version for filtering)
    buildExtensions(SOURCE_DIR, latestDir, version);

    // Manifest for latest/.
    writeManifest(SOURCE_DIR, latestDir, 'latest', version, REPO_ROOT);

    // Generate bundled schemas for latest
    const latestBundledDir = path.join(latestDir, 'bundled');
    const latestBundled = await generateBundledSchemas(SOURCE_DIR, latestBundledDir, 'latest');
    bundleFailures.push(...latestBundled.failures.map(failure => ({ bundledDir: latestBundledDir, ...failure })));
    generateMcpProjectionForVersion(latestDir, 'latest');

    // Generate skill schemas from the release version
    generateSkillSchemas(versionDir, version);

    // Stage the new versioned directory for git commit
    // This is needed for the changesets workflow to include it in the version commit
    writeRootSchemaDiscovery();
    assertNoBundleFailures(bundleFailures);
    console.log(`📝 Staging dist/schemas/${version}/ for git commit`);
    try {
      execSync(`git add dist/schemas/${version}/ dist/schemas/index.json dist/schemas/latest.json`, { cwd: REPO_ROOT, stdio: 'inherit' });
    } catch (error) {
      // Not in a git repo or git add failed - that's okay for non-CI builds
      console.log(`   (git add skipped - not in git context or git not available)`);
    }

    // Show available paths (aliases are handled by HTTP middleware)
    const latestPerMinor = getLatestPatchPerMinor();
    console.log('');
    console.log('✅ Release build complete!');
    console.log('');
    console.log('Released paths:');
    console.log(`   /schemas/${version}/          - Exact version (pin for production)`);
    console.log(`   /schemas/${version}/bundled/  - Bundled schemas (no $ref)`);
    console.log(`   /schemas/${version}/mcp/${MCP_PROTOCOL_VERSION}/ - MCP 2020-12 tool schemas`);
    console.log(`   /schemas/latest/           - Development (matches release)`);
    console.log('');
    console.log('Version aliases (handled by HTTP middleware):');
    console.log(`   /schemas/v${majorVersion}/              - Major alias → latest ${majorVersion}.x.x`);
    for (const [minor, patchVersion] of Object.entries(latestPerMinor)) {
      console.log(`   /schemas/v${minor}/            - Minor alias → ${patchVersion}`);
    }

  } else {
    // DEVELOPMENT MODE: Only rebuild latest/
    const latestDir = path.join(DIST_DIR, 'latest');

    // Clean and rebuild latest/ only
    if (fs.existsSync(latestDir)) {
      console.log('🧹 Cleaning existing latest/ directory...');
      fs.rmSync(latestDir, { recursive: true, force: true });
    }

    console.log(`📋 Building schemas to dist/schemas/latest/`);
    ensureDir(latestDir);
    copyAndTransformSchemas(SOURCE_DIR, latestDir, 'latest');
    // Public SDK schemaRoot consumers bind a root to an exact protocol
    // release. Keep latest/ URLs for development while declaring which
    // package/schema release those aliases represent.
    pinSchemaRootDeclaredVersion(latestDir, version);
    const asyncRefCount = copyAsyncResponseRefsToCore(latestDir);
    console.log(`   ✓ Copied ${asyncRefCount} async response schemas to core/async-response-refs/`);

    // Build extensions (auto-discovered, filtered by current version)
    console.log(`🔌 Building extensions for ${version}`);
    const extResult = buildExtensions(SOURCE_DIR, latestDir, version);
    if (extResult.total === 0) {
      console.log(`   ✓ No extensions defined yet (empty registry created)`);
    } else {
      console.log(`   ✓ Included ${extResult.included}/${extResult.total} extensions: ${extResult.extensions.join(', ') || 'none'}`);
    }

    // Generate the canonical tool/error/specialism manifest (adcp#3725).
    const manifestStats = writeManifest(SOURCE_DIR, latestDir, 'latest', version, REPO_ROOT);
    console.log(`📑 Generated manifest.json (${manifestStats.tools} tools, ${manifestStats.mutating} mutating, ${manifestStats.error_codes} error codes, ${manifestStats.specialisms} specialisms)`);

    // Generate bundled schemas for latest
    const bundledDir = path.join(latestDir, 'bundled');
    console.log(`📦 Generating bundled schemas to dist/schemas/latest/bundled/`);
    const { successCount, failures } = await generateBundledSchemas(SOURCE_DIR, bundledDir, 'latest');
    bundleFailures.push(...failures.map(failure => ({ bundledDir, ...failure })));
    console.log(`   ✓ Bundled ${successCount} schemas${failures.length > 0 ? ` (${failures.length} failed)` : ''}`);
    console.log(`🔀 Generating MCP ${MCP_PROTOCOL_VERSION} JSON Schema projection`);
    generateMcpProjectionForVersion(latestDir, 'latest');

    // Generate skill schemas from latest
    generateSkillSchemas(latestDir, 'latest');

    // Note: Version aliases (v2, v2.5, v1) are handled by HTTP middleware
    // No symlinks needed - the server rewrites URLs dynamically
    writeRootSchemaDiscovery();
    assertNoBundleFailures(bundleFailures);

    // Show available paths
    const latestPerMinor = getLatestPatchPerMinor();
    console.log('');
    console.log('✅ Development build complete!');
    console.log('');
    console.log('Available paths:');
    console.log(`   /schemas/latest/           - Development schemas (just rebuilt)`);
    console.log(`   /schemas/latest/mcp/${MCP_PROTOCOL_VERSION}/ - MCP 2020-12 tool schemas`);
    if (latestReleasedVersion) {
      const releasedMajor = getMajorVersion(latestReleasedVersion);
      console.log(`   /schemas/${latestReleasedVersion}/          - Latest release (unchanged)`);
      console.log('');
      console.log('Version aliases (handled by HTTP middleware):');
      console.log(`   /schemas/v${releasedMajor}/              - Major alias → latest ${releasedMajor}.x.x`);
      for (const [minor, patchVersion] of Object.entries(latestPerMinor)) {
        console.log(`   /schemas/v${minor}/            - Minor alias → ${patchVersion}`);
      }
    } else {
      console.log('');
      console.log('⚠️  No released versions found. Run with --release to create one:');
      console.log('   npm run build:schemas -- --release');
    }
  }

  // Record the inputs latest/ was built from, so tests and tooling that read
  // the built tree (scripts/built-schemas.cjs) rebuild only when they change.
  if (BUILDS_THIS_REPOSITORY) require('./built-schemas.cjs').writeBuildStamp();

  console.log('');
  console.log('📖 See docs/reference/versioning.mdx for guidance on which to use.');
}

module.exports = {
  MCP_ROLE_PROFILE_TOOLS,
  mcpRoleProfileTools,
  mcpRoleProfileCompatibilityScope,
  MCP_ROLE_PROFILE_TASK_RESULT_OVERRIDES,
  canonicalPublishedSchemaUri,
  canonicalizePublishedSchemaUris,
  generateExtensionRegistry,
  validateExtensionNamespace,
  discoverExtensions,
  filterExtensionsForVersion,
  buildExtensions,
  hoistDuplicateInlineEnums,
  hoistMarkedSchemas,
  hoistBySourceIdentity,
  sharedDocumentRefs,
  resolveRefs,
  versionInlineSchemaIds,
  dedupBundledSchemaIds,
  stripIdsFromSubtreesWithLocalRefs,
  copyAsyncResponseRefsToCore,
  getReleaseMetadata,
  buildRootSchemaDiscovery,
  writeRootSchemaDiscovery,
  isSelectableRelease,
  RELEASE_STATUS_OVERRIDES,
  supersedingStableVersion,
  discoverTools,
  buildTaskResultResolution,
  validateManifestToolRelationships,
  collectVendorMetricExamples,
  canonicalQualifier,
  lintVendorMetricSemanticUniqueness,
  generateBundledSchemas,
};

if (require.main === module) {
  // One build of dist/schemas/latest at a time (scripts/built-schemas.cjs).
  const build = BUILDS_THIS_REPOSITORY ? require('./built-schemas.cjs').withBuildLock(main) : main();
  build.catch(err => {
    console.error('❌ Build failed:', err.message);
    process.exit(1);
  });
}
