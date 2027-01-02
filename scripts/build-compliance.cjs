#!/usr/bin/env node

/**
 * Build script for AdCP compliance artifacts (specialisms, protocol baselines,
 * universal compliance, test-kits).
 *
 * Mirrors scripts/build-schemas.cjs pattern:
 *
 * 1. Development build (default): `npm run build:compliance`
 *    - Rebuilds only dist/compliance/latest/ with current source YAMLs
 *    - Preserves existing released version directories
 *
 * 2. Release build: `npm run build:compliance -- --release`
 *    - Creates a new versioned directory (e.g., dist/compliance/3.1.0/)
 *    - Also updates latest/ to match the release
 *
 * Source of truth for specialism → protocol mapping is the `protocol:` field in
 * each specialisms/{id}/index.yaml. This build fails loudly if any specialism
 * is missing `protocol:` or if the filesystem layout drifts from
 * static/schemas/source/enums/specialism.json.
 *
 * Published paths:
 * - /compliance/latest/                           - Current development snapshot
 * - /compliance/{version}/                        - Released version (pin for production)
 * - /compliance/{version}/universal/              - Mandatory for every agent
 * - /compliance/{version}/protocols/{protocol}/   - Required to claim protocols
 * - /compliance/{version}/specialisms/{id}/       - Optional specialization claims
 * - /compliance/{version}/test-kits/              - Brand fixtures for runs
 * - /compliance/{version}/index.json              - Enumerates protocols + specialism IDs
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadYamlFile } = require('./compliance-yaml.cjs');
const { execFileSync, execSync, spawn } = require('child_process');

const SOURCE_DIR = path.join(__dirname, '../static/compliance/source');
const DIST_DIR = path.join(__dirname, '../dist/compliance');
const PACKAGE_JSON = path.join(__dirname, '../package.json');
const SPECIALISM_ENUM = path.join(__dirname, '../static/schemas/source/enums/specialism.json');
const PROTOCOL_ENUM = path.join(__dirname, '../static/schemas/source/enums/adcp-protocol.json');
const SCHEMAS_DIR = path.join(__dirname, '../static/schemas/source');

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

const args = process.argv.slice(2);
const isRelease = args.includes('--release');
const isCheck = args.includes('--check');

function getVersion() {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8'));
  return pkg.version;
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function copyTree(srcDir, dstDir) {
  ensureDir(dstDir);
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTree(src, dst);
    } else {
      fs.copyFileSync(src, dst);
    }
  }
}

function readYamlFrontmatter(filePath) {
  const doc = loadYamlFile(filePath);
  if (doc == null || typeof doc !== 'object') return {};
  const out = {};
  for (const key of ['id', 'protocol', 'title', 'role', 'track', 'status']) {
    if (doc[key] != null) out[key] = String(doc[key]).trim();
  }
  if (doc.required_tools != null) {
    if (!Array.isArray(doc.required_tools)) {
      throw new Error(
        `required_tools in ${filePath} must be a YAML list, got ${typeof doc.required_tools}`
      );
    }
    out.required_tools = doc.required_tools.map(t => String(t).trim()).filter(Boolean);
  }
  if (doc.required_any_of_tools != null) {
    if (!Array.isArray(doc.required_any_of_tools) || doc.required_any_of_tools.length === 0) {
      throw new Error(
        `required_any_of_tools in ${filePath} must be a non-empty YAML list of OR-family objects`
      );
    }
    out.required_any_of_tools = doc.required_any_of_tools.map((entry, i) => {
      if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(
          `required_any_of_tools[${i}] in ${filePath} must be an object with a 'tools' list`
        );
      }
      if (!Array.isArray(entry.tools)) {
        throw new Error(
          `required_any_of_tools[${i}].tools in ${filePath} must be a YAML list`
        );
      }
      const tools = entry.tools.map(t => String(t).trim()).filter(Boolean);
      if (tools.length < 2) {
        throw new Error(
          `required_any_of_tools[${i}].tools in ${filePath} must contain at least 2 non-empty tool names ` +
          `after trimming (single-tool families collapse to required_tools)`
        );
      }
      const outEntry = { tools };
      if (entry.rationale != null) {
        if (typeof entry.rationale !== 'string') {
          throw new Error(
            `required_any_of_tools[${i}].rationale in ${filePath} must be a string, ` +
            `got ${typeof entry.rationale}`
          );
        }
        const rationale = entry.rationale.trim();
        if (rationale) outEntry.rationale = rationale;
      }
      return outEntry;
    });
  }
  return out;
}

const VALID_STATUSES = new Set(['stable', 'preview', 'deprecated']);

function discoverSpecialisms(sourceDir) {
  const specialismsDir = path.join(sourceDir, 'specialisms');
  if (!fs.existsSync(specialismsDir)) return [];

  const items = [];
  for (const entry of fs.readdirSync(specialismsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const indexPath = path.join(specialismsDir, entry.name, 'index.yaml');
    if (!fs.existsSync(indexPath)) {
      throw new Error(`Specialism "${entry.name}" is missing index.yaml at ${indexPath}`);
    }
    const fm = readYamlFrontmatter(indexPath);
    if (!fm.protocol) {
      throw new Error(
        `Specialism "${entry.name}" has no 'protocol:' field in index.yaml. ` +
        `Every specialism must declare its parent protocol (media-buy, creative, signals, governance, brand, sponsored-intelligence).`
      );
    }
    const status = fm.status || 'stable';
    if (!VALID_STATUSES.has(status)) {
      throw new Error(
        `Specialism "${entry.name}" has invalid status "${status}". Valid values: ${[...VALID_STATUSES].join(', ')}.`
      );
    }
    const required_tools = fm.required_tools || [];
    if (status === 'stable' && required_tools.length === 0) {
      throw new Error(
        `Specialism "${entry.name}" has status: stable but no required_tools declared. ` +
        `Stable specialisms must list the tool families they exercise so /compliance/{version}/index.json ` +
        `surfaces discoverability. Add a required_tools list to ${indexPath} or mark the specialism as preview.`
      );
    }
    items.push({
      id: entry.name,
      protocol: fm.protocol,
      title: fm.title || null,
      status,
      required_tools,
      ...(fm.required_any_of_tools ? { required_any_of_tools: fm.required_any_of_tools } : {}),
      path: `specialisms/${entry.name}/`
    });
  }
  return items.sort((a, b) => a.id.localeCompare(b.id));
}

function discoverProtocols(sourceDir, specialisms) {
  const protocolsDir = path.join(sourceDir, 'protocols');
  const ids = new Set();

  if (fs.existsSync(protocolsDir)) {
    for (const entry of fs.readdirSync(protocolsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) ids.add(entry.name);
    }
  }
  for (const s of specialisms) {
    if (s.protocol) ids.add(s.protocol);
  }

  const items = [];
  for (const id of ids) {
    const indexPath = path.join(protocolsDir, id, 'index.yaml');
    const fm = fs.existsSync(indexPath) ? readYamlFrontmatter(indexPath) : {};
    items.push({
      id,
      title: fm.title || null,
      has_baseline: fs.existsSync(indexPath),
      path: `protocols/${id}/`
    });
  }
  return items.sort((a, b) => a.id.localeCompare(b.id));
}

// ── Idempotency lint ────────────────────────────────────────────────
//
// Every mutating request in AdCP (any task whose request schema lists
// `idempotency_key` in its top-level `required` array) MUST carry an
// idempotency_key. Normative anchors:
//   - docs/reference/migration/v3-readiness.mdx §"idempotency_key required
//     on all mutating requests"
//   - docs/reference/release-notes.mdx 3.0 entry, idempotency rollout
//   - adcontextprotocol/adcp#2315 (the PR that made it required)
// Storyboard sample_requests are spec artifacts — when they omit it, the
// published example is non-conforming even if the runner auto-injects at
// runtime. This lint reads the request schemas (source of truth) rather
// than hardcoding a task list, so new mutating tasks are covered on
// arrival. The one documented exception (si-terminate-session: naturally
// idempotent by session_id) carries a `$comment` on its request schema
// and is correctly absent from the required-key set.
//
// Divergence with `x-mutates-state`: the contradiction lint's cousin at
// `scripts/lint-storyboard-contradictions.cjs:loadMutatingTasksFromSchemas`
// reads `x-mutates-state: true` instead — that's the mutation-semantics
// declaration ("this task changes observable state"), which is a different
// concern from the idempotency mechanism enforced here. The two sets
// overlap on ~95% of tasks but legitimately diverge on naturally-idempotent
// mutations (comply_test_controller, si_terminate_session). Do not
// unify — they answer different questions.

function loadMutatingSchemaRefs(schemasDir) {
  const refs = new Set();
  const tools = new Set();
  function walk(d) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) { walk(p); continue; }
      if (!entry.name.endsWith('-request.json')) continue;
      let schema;
      try { schema = JSON.parse(fs.readFileSync(p, 'utf8')); }
      catch { continue; }
      const required = Array.isArray(schema.required) ? schema.required : [];
      if (required.includes('idempotency_key')) {
        refs.add(path.relative(schemasDir, p));
        // Task name ↔ filename: "create-media-buy-request.json" → "create_media_buy"
        tools.add(entry.name.replace(/-request\.json$/, '').replace(/-/g, '_'));
      }
    }
  }
  walk(schemasDir);
  return { refs, tools };
}

function lintStoryboardIdempotency(sourceDir, schemasDir) {
  const { refs: mutatingRefs, tools: mutatingTools } = loadMutatingSchemaRefs(schemasDir);
  const violations = [];
  const stableKeyViolations = [];
  const duplicateGeneratedKeyViolations = [];
  const missingSchemaRefs = [];
  const generatedKeyUses = new Map();
  const duplicateGeneratedKeyAllowedFiles = new Set([
    'universal/idempotency.yaml',
    'universal/webhook-emission.yaml',
  ]);
  const duplicateGeneratedKeyAllowedReplayKeys = new Set([
    'universal/principal.yaml:$generate:uuid_v4#principal_apply',
    'protocols/media-buy/scenarios/catalog_item_availability_updates.yaml:$generate:uuid_v4#catalog_item_availability_suppress',
    'protocols/media-buy/scenarios/compact_direct_buy_lifecycle.yaml:$context.first_control_key',
    'protocols/media-buy/scenarios/get_products_async.yaml:$context.submitted_products_idempotency_key',
    'protocols/media-buy/scenarios/proposal_finalize.yaml:$context.finalize_idempotency_key',
    'protocols/media-buy/scenarios/typed_proposal_negotiation.yaml:$context.finalize_idempotency_key',
    // Exact retries of a hold placement (experimental media_buy.hold_policy):
    // the retry must return the original hold_placed_at and expires_at.
    'protocols/media-buy/scenarios/hold_policy_bounds.yaml:$context.window_finalize_key',
    'protocols/media-buy/scenarios/hold_policy_bounds.yaml:$context.fixed_finalize_key',
    'protocols/media-buy/scenarios/hold_unavailable_batch.yaml:$context.batch_finalize_key',
    'protocols/creative/scenarios/creative_features_idempotency.yaml:$context.sync_replay_key',
    'protocols/creative/scenarios/creative_features_idempotency.yaml:$context.async_replay_key',
    'specialisms/buyer-activation/index.yaml:$generate:uuid_v4#buyer_activation_retry_first',
  ]);

  function isGeneratedIdempotencyKey(value, generatedContextNames) {
    if (typeof value !== 'string') return false;
    if (value.startsWith('$generate:uuid_v4')) return true;
    const contextMatch = value.match(/^\$context\.([A-Za-z0-9_]+)$/);
    return Boolean(contextMatch && generatedContextNames.has(contextMatch[1]));
  }

  function rememberGeneratedUuidContextOutputs(step, generatedContextNames) {
    for (const output of step?.context_outputs ?? []) {
      if (output?.generate === 'uuid_v4' && typeof output.name === 'string') {
        generatedContextNames.add(output.name);
      }
    }
  }

  function lintFile(p) {
    const rel = path.relative(sourceDir, p);
    // Not storyboards: test-kit fixtures and the schema doc itself.
    if (rel.startsWith('test-kits/')) return;
    if (rel.endsWith('storyboard-schema.yaml')) return;

    let doc;
    try { doc = loadYamlFile(p); }
    catch { return; }
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.phases)) return;
    const generatedContextNames = new Set();

    for (const phase of doc.phases) {
      if (!phase || !Array.isArray(phase.steps)) continue;
      for (const step of phase.steps) {
        if (!step || typeof step !== 'object' || !step.task) continue;
        // Steps without schema_ref are HTTP probes, controller calls, or
        // synthetic invocations (e.g., comply_test_controller's
        // simulate_budget scenarios, universal/security.yaml's probe steps)
        // that don't send a task request schema. They're out of scope for
        // this lint — UNLESS the task name itself is a known mutating tool,
        // in which case the missing schema_ref is itself a storyboard bug
        // (the step would bypass the idempotency_key lint above). Positive
        // check per red-team I-9 / security.mdx storyboard hygiene.
        if (step.task && mutatingTools.has(step.task) && !step.schema_ref) {
          missingSchemaRefs.push({
            file: rel,
            step: step.id,
            msg: `Step uses mutating tool "${step.task}" but has no schema_ref`,
          });
        }
        const schemaRef = step.schema_ref;
        if (!schemaRef || !mutatingRefs.has(schemaRef)) {
          rememberGeneratedUuidContextOutputs(step, generatedContextNames);
          continue;
        }
        // The missing-key negative vector explicitly suppresses both runner
        // auto-injection and this authored-sample lint.
        if (step.omit_idempotency_key === true) {
          rememberGeneratedUuidContextOutputs(step, generatedContextNames);
          continue;
        }
        const hasKey =
          step.sample_request &&
          typeof step.sample_request === 'object' &&
          step.sample_request.idempotency_key !== undefined;
        if (hasKey) {
          const key = step.sample_request.idempotency_key;
          if (!isGeneratedIdempotencyKey(key, generatedContextNames)) {
            stableKeyViolations.push({
              file: rel,
              phase: phase.id,
              step: step.id,
              task: step.task,
              key,
            });
          } else if (
            !duplicateGeneratedKeyAllowedFiles.has(rel)
            && !duplicateGeneratedKeyAllowedReplayKeys.has(`${rel}:${key}`)
          ) {
            const existing = generatedKeyUses.get(key);
            const current = {
              file: rel,
              phase: phase.id,
              step: step.id,
              task: step.task,
              key,
            };
            if (existing) {
              duplicateGeneratedKeyViolations.push({ first: existing, second: current });
            } else {
              generatedKeyUses.set(key, current);
            }
          }
        } else {
          violations.push({
            file: rel,
            phase: phase.id,
            step: step.id,
            task: step.task,
            schema: schemaRef,
          });
        }
        rememberGeneratedUuidContextOutputs(step, generatedContextNames);
      }
    }
  }

  function walk(d) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) { walk(p); continue; }
      if (entry.name.endsWith('.yaml')) lintFile(p);
    }
  }
  walk(sourceDir);

  if (violations.length > 0) {
    const lines = violations.map(v =>
      `  ${v.file} phase=${v.phase} step=${v.step}: task "${v.task}" is mutating (schema ${v.schema} requires idempotency_key) but sample_request omits it.`
    );
    throw new Error(
      `Storyboard idempotency_key lint: ${violations.length} step(s) invoke a mutating task without declaring idempotency_key in sample_request.\n\n` +
      lines.join('\n') +
      `\n\nAdd \`idempotency_key: "$generate:uuid_v4#<storyboard>_<phase>_<step>"\` ` +
      `to each sample_request (lowercase, hyphens → underscores; the alias is ` +
      `resolved to a stable UUID per run by the storyboard runner). See ` +
      `static/compliance/source/universal/idempotency.yaml for the convention, ` +
      `and note the deliberate alias-reuse pattern there when two steps must ` +
      `share a key (replay tests).`
    );
  }

  if (stableKeyViolations.length > 0) {
    const lines = stableKeyViolations.map(v =>
      `  ${v.file} phase=${v.phase} step=${v.step}: task "${v.task}" uses stable idempotency_key ${JSON.stringify(v.key)}.`
    );
    throw new Error(
      `Storyboard idempotency_key freshness lint: ${stableKeyViolations.length} step(s) use stable authored idempotency_key values.\n\n` +
      lines.join('\n') +
      `\n\nUse \`idempotency_key: "$generate:uuid_v4#<storyboard>_<phase>_<step>"\` ` +
      `so each storyboard run mints fresh keys. Literal keys can replay stale ` +
      `successful responses from a prior run and leak terminal state into later phases.`
    );
  }

  if (duplicateGeneratedKeyViolations.length > 0) {
    const lines = duplicateGeneratedKeyViolations.map(v =>
      `  ${v.second.file} phase=${v.second.phase} step=${v.second.step}: ` +
      `idempotency_key ${JSON.stringify(v.second.key)} was already used by ` +
      `${v.first.file} phase=${v.first.phase} step=${v.first.step}.`
    );
    throw new Error(
      `Storyboard idempotency_key freshness lint: ${duplicateGeneratedKeyViolations.length} duplicate generated alias use(s).\n\n` +
      lines.join('\n') +
      `\n\nUse a unique \`$generate:uuid_v4#...\` alias for each mutating storyboard step. ` +
      `Only explicitly allowlisted replay vectors may intentionally reuse generated keys.`
    );
  }

  if (missingSchemaRefs.length > 0) {
    const lines = missingSchemaRefs.map(v => `  ${v.file} step=${v.step}: ${v.msg}`);
    throw new Error(
      `Storyboard schema_ref lint: ${missingSchemaRefs.length} step(s) call a mutating tool without a schema_ref, which would silently skip the idempotency_key check.\n\n` +
      lines.join('\n') +
      `\n\nAdd the matching \`schema_ref:\` (e.g. "media-buy/create-media-buy-request.json") to each step.`
    );
  }
}

function verifyEnumParity(specialisms, protocols) {
  const fsSpecialisms = new Set(specialisms.map(s => s.id));
  const fsProtocols = new Set(protocols.map(d => d.id));

  const specialismEnum = JSON.parse(fs.readFileSync(SPECIALISM_ENUM, 'utf8'));
  const protocolEnum = JSON.parse(fs.readFileSync(PROTOCOL_ENUM, 'utf8'));

  const enumSpecialisms = new Set(specialismEnum.enum);
  const enumProtocols = new Set(protocolEnum.enum);

  // Enum values listed in `x-deprecated-enum-values` are retained for backward
  // compatibility but their storyboard has been relocated or removed. The
  // filesystem-backing requirement does not apply to them.
  const deprecatedSpecialisms = new Set(specialismEnum['x-deprecated-enum-values'] || []);

  const missingFromEnum = [...fsSpecialisms].filter(x => !enumSpecialisms.has(x));
  const missingFromFs = [...enumSpecialisms]
    .filter(x => !fsSpecialisms.has(x))
    .filter(x => !deprecatedSpecialisms.has(x));
  if (missingFromEnum.length || missingFromFs.length) {
    const msg = [
      `Specialism enum drift between filesystem and specialism.json:`,
      missingFromEnum.length ? `  In filesystem but missing from enum: ${missingFromEnum.join(', ')}` : '',
      missingFromFs.length ? `  In enum but missing from filesystem: ${missingFromFs.join(', ')}` : '',
      missingFromFs.length ? `  (Add to "x-deprecated-enum-values" in specialism.json if intentionally retained for back-compat after storyboard removal.)` : ''
    ].filter(Boolean).join('\n');
    throw new Error(msg);
  }

  const protocolDrift = [...fsProtocols].filter(x => !enumProtocols.has(x));
  if (protocolDrift.length) {
    throw new Error(
      `Protocol drift: compliance filesystem declares protocols not listed in adcp-protocol.json: ${protocolDrift.join(', ')}`
    );
  }

  const unknownProtocolRefs = specialisms
    .filter(s => !enumProtocols.has(s.protocol))
    .map(s => `${s.id} → ${s.protocol}`);
  if (unknownProtocolRefs.length) {
    throw new Error(
      `Specialisms reference protocols not in adcp-protocol.json enum: ${unknownProtocolRefs.join(', ')}`
    );
  }
}

const { lint: lintUniversalDocParity } = require('./lint-universal-storyboard-doc-parity.cjs');
const { lint: lintV4CompatibilityRegistry } = require('./lint-v4-compatibility-registry.cjs');
const {
  formatViolation: formatComplianceSourceAuthorityViolation,
  lintBuiltMirror: lintComplianceBuiltMirror,
  lintSourceAuthority: lintComplianceSourceAuthority,
} = require('./lint-compliance-source-authority.cjs');

function assertComplianceSourceAuthority(sourceDir) {
  const violations = lintComplianceSourceAuthority({ sourceDir });
  if (violations.length === 0) return;
  throw new Error(
    'Compliance source authority drift:\n  - ' +
    violations.map(formatComplianceSourceAuthorityViolation).join('\n  - ')
  );
}

function assertComplianceBuiltMirror(sourceDir, targetDir) {
  const violations = lintComplianceBuiltMirror({ sourceDir, targetDir });
  if (violations.length === 0) return;
  throw new Error(
    `Compliance build mirror drift in ${targetDir}:\n  - ` +
    violations.map(formatComplianceSourceAuthorityViolation).join('\n  - ')
  );
}

// The storyboard lints, in the order the build runs them. Each module's
// main() prints its result and returns its exit code. They run in this
// process, so js-yaml, the SDK and the parsed storyboard sources
// (scripts/compliance-yaml.cjs) load once for all of them. A failing lint
// stops the build before it writes dist/.
const STORYBOARD_LINTS = [
  // Scoping lint: every session-scoped step must carry brand/account identity.
  // Fails fast before we build dist/ so broken storyboards don't ship.
  './lint-storyboard-scoping.cjs',
  // Branch-set lint: explicit `branch_set:` declarations must be well-formed
  // and grade-connected to an assert_contribution step.
  './lint-storyboard-branch-sets.cjs',
  // provides_state_for lint: same-phase substitution declarations on stateful
  // steps must reference real, stateful, same-phase peers and the per-phase
  // peer-graph must be acyclic. See adcontextprotocol/adcp#3734.
  './lint-storyboard-provides-state-for.cjs',
  // Fixture-resolution lint: 3.2 discovery/construct declarations must point
  // at real fixture handles and use only the normative strategy/matcher DSL.
  // Legacy fixture blocks without resolution metadata remain seed-only.
  './lint-storyboard-fixture-resolution.cjs',
  // Contradiction lint: no two storyboards may encode contradictory outcomes
  // for the same (task, request, prior-state, env) — a conformant agent
  // cannot satisfy both.
  './lint-storyboard-contradictions.cjs',
  // Context-entity lint: captured $context values must not flow from a field
  // of one entity type into a consume site of a different entity type
  // (issue #2660, rule 3; canonical case #2627).
  './lint-storyboard-context-entity.cjs',
  // Auth-shape lint: storyboard steps must use principal-handle shapes
  // (from_test_kit, value_strategy, none) rather than literal credentials
  // that bind the storyboard to a specific value and leak identity into
  // source control. #2720.
  './lint-storyboard-auth-shape.cjs',
  // Test-kits lint: every file under test-kits/ must declare either
  // auth.api_key (brand-kit flavor) or applies_to (runner-contract flavor).
  // Enforces the bimodal partition documented in storyboard-schema.yaml
  // under "Test kit flavors". #2721.
  './lint-storyboard-test-kits.cjs',
  // Buyer-fixture lifecycle-tools lint: a buyer storyboard's fixture publisher
  // may only advertise compact lifecycle tools the fixture-publisher contract
  // serves (universal/buyer-fixture-publisher.yaml > authoring_rules).
  // Advertising a tool with no handler sends a correctly-gating buyer to a
  // tool the publisher cannot answer. adcontextprotocol/adcp#7749.
  './lint-storyboard-buyer-fixture-lifecycle-tools.cjs',
  // Packaged-reference lint: authored storyboards may only point at files that
  // ship in the versioned compliance tree. This catches source-tree-only
  // references before they produce protocol tarballs that SDKs cannot load.
  './lint-compliance-packaged-refs.cjs',
  // Pagination invariant: schema examples and storyboard fixtures MUST NOT
  // teach the cursor↔has_more contradiction. has_more=true requires cursor;
  // has_more=false MUST omit cursor. See pagination-response.json.
  './lint-pagination-invariant.cjs',
  // Vendor metric uniqueness lint: storyboard fixture inline payloads MUST NOT
  // contain duplicate (vendor.domain, vendor.brand_id, metric_id) tuples in
  // vendor_metric_values or vendor_metrics arrays. Enforces the MUST constraint
  // documented in reporting-capabilities.json and delivery-metrics.json that
  // JSON Schema uniqueItems cannot enforce (BrandRef optional fields defeat
  // deep-equal). Companion schema-examples lint runs in build-schemas.cjs.
  // adcontextprotocol/adcp#3502.
  './lint-vendor-metric-uniqueness.cjs',
  // Check-enum lint: storyboards may only declare validations[].check values
  // listed in runner-output-contract.yaml's `authored_check_kinds` enum.
  // Synthesized codes (capture_path_not_resolvable, unresolved_substitution)
  // are runner-emitted, not authored. The runtime forward-compat default
  // (unknown kinds → not_applicable) handles cross-version skew; this lint
  // catches typos at publish time. adcontextprotocol/adcp#3830 item 1.
  './lint-storyboard-check-enum.cjs',
  // update_media_buy affected_packages lint: package-mutating update
  // storyboards must assert full affected package state, not just package IDs.
  './lint-update-media-buy-affected-packages.cjs',
  // Raw-mode-required lint: storyboards setting attestation_mode_required:
  // "raw" on an upstream_traffic check MUST declare at least one
  // payload_must_contain clause. Otherwise the raw flag has no operational
  // value and just excludes digest-mode adopters from the conformance
  // signal. adcontextprotocol/adcp#3847 item 2.
  './lint-storyboard-raw-mode-required.cjs',
  // Controller-requires lint: storyboards that seed through
  // comply_test_controller (prerequisites.controller_seeding: true) MUST
  // declare requires: [controller] so a seller without a controller gets one
  // storyboard-level requirement_unmet skip, not per-step
  // missing_test_controller grades. adcontextprotocol/adcp#7858.
  './lint-storyboard-controller-requires.cjs',
  // Upstream-traffic path lint: identifier_paths use a small portable
  // request-payload-relative grammar so runners don't diverge on JSONPath
  // variants, numeric indexes, or explicit roots. adcontextprotocol/adcp#5073.
  './lint-storyboard-upstream-traffic-paths.cjs',
  // $generate phase-scope lint: the runner scopes `$generate:<kind>#<alias>`
  // values to one phase, so an alias reused in a later phase silently mints a
  // different ID. Cross-phase values must travel through context_outputs.
  './lint-storyboard-generate-phase-scope.cjs',
  // $context resolution lint: a `$context.<key>` the storyboard never seeds or
  // captures makes the runner skip the step with `prerequisite_failed`, so the
  // storyboard can never pass — and once a bundle ships, dist/** is immutable
  // and the only remedy is another release (#7797 / #7801 / #8317).
  './lint-storyboard-context-resolution.cjs',
  // Advisory-expiry lint (warnings only): surface storyboards declaring
  // severity: advisory without expires_after_version (or permanent_advisory),
  // so authors can confirm at PR review whether the drift is on purpose.
  // adcontextprotocol/adcp#3847 item 1. The script exits 0 on rule
  // violations (warnings, not errors); a non-zero exit here means the
  // script itself crashed and SHOULD surface — don't silently swallow
  // implementation bugs that mask the lint forever.
  './lint-storyboard-advisory-expiry.cjs',
];

// Warnings only: a nonzero exit or a throw is a crash of the script itself.
const WARNING_ONLY_LINTS = new Set(['./lint-storyboard-advisory-expiry.cjs']);

/** Runs one lint's main() in this process: its exit code, or { error } when it throws. */
function runLint(modulePath) {
  try {
    return require(modulePath).main();
  } catch (err) {
    if (!WARNING_ONLY_LINTS.has(modulePath)) console.error(err);
    return { error: err };
  }
}

function generateIndex(version, sourceDir) {
  const specialisms = discoverSpecialisms(sourceDir);
  const protocols = discoverProtocols(sourceDir, specialisms);
  verifyEnumParity(specialisms, protocols);
  lintStoryboardIdempotency(sourceDir, SCHEMAS_DIR);
  const universalDir = path.join(sourceDir, 'universal');
  const universal = fs.existsSync(universalDir)
    ? fs.readdirSync(universalDir)
        .filter(f => f.endsWith('.yaml'))
        .map(f => f.replace(/\.yaml$/, ''))
        .sort()
    : [];

  const protocolEntries = protocols.map(d => ({
    id: d.id,
    title: d.title,
    has_baseline: d.has_baseline,
    path: d.path,
  }));
  // Transitional alias for @adcp/sdk@5.x consumers that read `domains` and expect
  // `domains/{id}/` on-disk paths. Drop after v6 ships and all consumers upgrade.
  const domainAliasEntries = protocols.map(d => ({
    id: d.id,
    title: d.title,
    has_baseline: d.has_baseline,
    path: d.path.replace(/^protocols\//, 'domains/'),
  }));

  // published_version: full semver of this compliance bundle.
  // adcp_version: legacy alias kept through 3.x for @adcp/client compatibility
  // (ComplianceIndex.adcp_version). Both carry full semver; distinct from the
  // wire field in core/version-envelope.json (release-precision).
  return {
    published_version: version,
    adcp_version: version,
    generated_at: BUILD_TIMESTAMP,
    universal,
    protocols: protocolEntries,
    domains: domainAliasEntries,
    specialisms: specialisms.map(s => ({
      id: s.id,
      protocol: s.protocol,
      domain: s.protocol,
      title: s.title,
      status: s.status,
      required_tools: s.required_tools,
      ...(s.required_any_of_tools ? { required_any_of_tools: s.required_any_of_tools } : {}),
      path: s.path
    }))
  };
}

function mirrorProtocolsToDomains(targetDir) {
  const protocolsDir = path.join(targetDir, 'protocols');
  const domainsDir = path.join(targetDir, 'domains');
  if (!fs.existsSync(protocolsDir)) return;
  copyTree(protocolsDir, domainsDir);
}

function buildTo(targetDir, version, sourceDir) {
  if (fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
  ensureDir(targetDir);
  copyTree(sourceDir, targetDir);
  mirrorProtocolsToDomains(targetDir);
  const index = generateIndex(version, sourceDir);
  fs.writeFileSync(
    path.join(targetDir, 'index.json'),
    JSON.stringify(index, null, 2) + '\n'
  );
  assertComplianceBuiltMirror(sourceDir, targetDir);
  return index;
}

/**
 * Starts `node scripts/link-compliance-symbols.mjs --check` in the background
 * and returns a promise of { code, stdout, stderr }. The symbol linker reads only the
 * schema and compliance sources, the docs and the release listing. The lints,
 * the dist build and the snippets change none of these, so the check runs
 * beside them. Its output goes to a temporary file, not a pipe, so it never
 * waits on a full pipe while this process is busy; the caller prints it. A
 * build that exits first stops the check.
 */
function startSymbolLinkCheck() {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adcp-symbol-links-'));
  const streams = { stdout: path.join(outputDir, 'stdout.log'), stderr: path.join(outputDir, 'stderr.log') };
  const stdout = fs.openSync(streams.stdout, 'w');
  const stderr = fs.openSync(streams.stderr, 'w');
  const child = spawn(process.execPath, ['scripts/link-compliance-symbols.mjs', '--check'], {
    cwd: path.join(__dirname, '..'),
    stdio: ['ignore', stdout, stderr],
  });
  fs.closeSync(stdout);
  fs.closeSync(stderr);
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    fs.rmSync(outputDir, { recursive: true, force: true });
  };
  process.on('exit', stop);
  return new Promise((resolve) => {
    child.on('error', () => resolve(1));
    child.on('exit', (code) => resolve(code ?? 1));
  }).then((code) => {
    process.off('exit', stop);
    const result = {
      code,
      stdout: fs.readFileSync(streams.stdout, 'utf8'),
      stderr: fs.readFileSync(streams.stderr, 'utf8'),
    };
    fs.rmSync(outputDir, { recursive: true, force: true });
    return result;
  });
}

async function main() {
  const version = getVersion();
  const unknownArgs = args.filter(arg => arg !== '--release' && arg !== '--check');
  if (unknownArgs.length) {
    console.error(`Unknown argument(s): ${unknownArgs.join(', ')}`);
    process.exit(1);
  }
  if (isRelease && isCheck) {
    console.error('--release and --check cannot be used together');
    process.exit(1);
  }

  if (!fs.existsSync(SOURCE_DIR)) {
    console.error(`❌ Source directory not found: ${SOURCE_DIR}`);
    process.exit(1);
  }

  const symbolLinkCheck = startSymbolLinkCheck();

  try {
    assertComplianceSourceAuthority(SOURCE_DIR);
  } catch (err) {
    console.error(err.message || err);
    process.exit(1);
  }

  for (const lint of STORYBOARD_LINTS) {
    const result = runLint(lint);
    if (result === 0) continue;
    if (WARNING_ONLY_LINTS.has(lint)) {
      const err = result.error ?? new Error(`${lint} exited ${result}`);
      console.error(`⚠ advisory-expiry lint crashed (not a rule violation — script bug):`);
      console.error(`  ${err.message || err}`);
      console.error(`  Continuing build, but the lint will be silent until this is fixed.`);
      continue;
    }
    process.exit(1);
  }

  console.log(isRelease
    ? `🚀 RELEASE BUILD: Creating compliance artifacts for AdCP v${version}`
    : `📦 Development build: Updating latest/ compliance`);
  console.log(`   Source: ${SOURCE_DIR}`);
  console.log(`   Target: ${DIST_DIR}`);
  console.log('');

  ensureDir(DIST_DIR);

  if (isRelease) {
    const versionDir = path.join(DIST_DIR, version);
    console.log(`📋 Creating release: dist/compliance/${version}/`);
    const index = buildTo(versionDir, version, SOURCE_DIR);
    console.log(`   ✓ ${index.universal.length} universal, ${index.protocols.length} protocols, ${index.specialisms.length} specialisms`);

    console.log(`📋 Updating latest/ to match release`);
    buildTo(path.join(DIST_DIR, 'latest'), version, SOURCE_DIR);

    console.log(`📝 Staging dist/compliance/${version}/ for git commit`);
    try {
      execSync(`git add dist/compliance/${version}/`, {
        cwd: path.join(__dirname, '..'),
        stdio: 'inherit'
      });
    } catch {
      console.log(`   (git add skipped — not in git context)`);
    }

    console.log('');
    console.log('✅ Release build complete!');
  } else {
    const latestDir = path.join(DIST_DIR, 'latest');
    console.log(`📋 Building compliance to dist/compliance/latest/`);
    const index = buildTo(latestDir, version, SOURCE_DIR);
    console.log(`   ✓ ${index.universal.length} universal, ${index.protocols.length} protocols, ${index.specialisms.length} specialisms`);

    console.log('');
    console.log('✅ Development build complete!');
  }

  // --check deliberately rebuilds ignored dist/compliance/latest first so the
  // comparison is against current source rather than a stale local inventory.
  const snippetArgs = ['scripts/generate-compliance-snippets.mjs'];
  if (isCheck) snippetArgs.push('--check');
  try {
    execFileSync(process.execPath, snippetArgs, {
      cwd: path.join(__dirname, '..'),
      stdio: 'inherit',
    });
  } catch {
    process.exit(1);
  }

  // The check started with the build. When it passes, the links are current
  // and --fix would change nothing. Otherwise --fix runs here, as before: it
  // rewrites stale links, or fails with the same errors.
  const symbolCheck = await symbolLinkCheck;
  if (symbolCheck.code === 0 || isCheck) {
    process.stdout.write(symbolCheck.stdout);
    process.stderr.write(symbolCheck.stderr);
    if (symbolCheck.code !== 0) process.exit(1);
  } else {
    try {
      execFileSync(process.execPath, ['scripts/link-compliance-symbols.mjs', '--fix'], {
        cwd: path.join(__dirname, '..'),
        stdio: 'inherit',
      });
    } catch {
      process.exit(1);
    }
  }

  const docParityErrors = lintUniversalDocParity({ sourceDir: SOURCE_DIR });
  if (docParityErrors.length) {
    console.error('Universal-storyboard doc parity drift:\n  - ' + docParityErrors.join('\n  - '));
    process.exit(1);
  }

  const v4CompatibilityErrors = lintV4CompatibilityRegistry({ sourceDir: SOURCE_DIR });
  if (v4CompatibilityErrors.length) {
    console.error('AdCP 4.0 compatibility registry drift:\n  - ' + v4CompatibilityErrors.join('\n  - '));
    process.exit(1);
  }
}

if (require.main === module) {
  // The lock keeps concurrent builds of dist/compliance/latest apart; the
  // stamp lets scripts/built-schemas.cjs skip the next build while the inputs
  // stay the same. A failed build exits inside main() and writes no stamp.
  const { withBuildLock, writeBuildStamp } = require('./built-schemas.cjs');
  withBuildLock(async () => {
    await main();
    writeBuildStamp('compliance');
  }, 'compliance').catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  buildTo,
  generateIndex,
  lintStoryboardIdempotency,
};
