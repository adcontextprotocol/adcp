#!/usr/bin/env node
/** Validate storyboard `fixture_resolution` (DR-0010) and `account_resolution` (DR-0041) declarations. */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const SOURCE_DIR = path.resolve(__dirname, '..', 'static', 'compliance', 'source');
const STRATEGIES = new Set(['seed', 'discover', 'construct']);
const OPERATORS = new Set([
  'equals',
  'present',
  'contains_all',
  'any_match',
  'canonical_format_satisfies',
  'collection_selection_satisfies',
]);
const ID_FIELDS = {
  accounts: 'account_id',
  products: 'product_id',
  creative_formats: 'format_id',
  creatives: 'creative_id',
  plans: 'plan_id',
  media_buys: 'media_buy_id',
};
// Keep this aligned with the entity-specific discovery contract in
// storyboard-schema.yaml. A normal read surface and deterministic tie-break
// are currently defined only for accounts, products and their pricing options.
const DISCOVERABLE = new Set(['accounts', 'products', 'pricing_options']);
// Other types stay reserved until a decision pins each entity's creation
// request, required outputs, and lifecycle transitions. The storyboard contract
// forbids runners from inventing a generic construct path in the meantime.
const CONSTRUCTABLE = new Set(['accounts']);
// Runner support that account discovery and construction depend on. An older
// runner reports requirement_unmet instead of sending an unresolved account.
const ACCOUNT_RUNNER_REQUIREMENT = 'fixture_account_resolution_runner';

function walkYaml(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkYaml(full));
    else if (entry.isFile() && /\.ya?ml$/.test(entry.name)) files.push(full);
  }
  return files;
}

function fixtureKey(type, entry) {
  if (type === 'pricing_options') {
    return `${entry?.product_id ?? ''}\0${entry?.pricing_option_id ?? ''}`;
  }
  const idField = ID_FIELDS[type];
  return idField ? entry?.[idField] : undefined;
}

function resolutionKey(type, entry) {
  if (type === 'pricing_options') {
    return `${entry?.product_handle ?? ''}\0${entry?.handle ?? ''}`;
  }
  return entry?.handle;
}

/** Account fixtures nest their fields under `fixture`; a few declare them flat. */
function accountFields(entry) {
  const nested = entry?.fixture;
  return nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : (entry ?? {});
}

/**
 * Accounts are declared under their own root key: older runners reject a
 * storyboard with an unknown `fixture_resolution` type, but ignore an unknown
 * root key and then report the runner requirement as unmet.
 */
function resolutionEntries(doc, type) {
  const entries = type === 'accounts' ? doc?.account_resolution : doc?.fixture_resolution?.[type];
  return Array.isArray(entries) ? entries : [];
}

function requirements(doc) {
  return Array.isArray(doc?.requires) ? doc.requires : [];
}

// Only an active sandbox account may be discovered or constructed, so a run
// can never bind a production account. See storyboard-schema.yaml > account_resolution.
function lintAccountResolution(doc, entry, fixtureEntry, at, violations) {
  const strategies = Array.isArray(entry.strategies) ? entry.strategies : [];
  if (!strategies.includes('discover') && !strategies.includes('construct')) return;

  const requires = requirements(doc);
  const own = requires.indexOf(ACCOUNT_RUNNER_REQUIREMENT);
  if (own === -1) {
    violations.push({ rule: 'account_runner_requirement', at });
  } else if (requires.includes('controller') && requires.indexOf('controller') < own) {
    violations.push({ rule: 'account_runner_requirement_order', at });
  }
  // An account_id means nothing to another agent.
  const routed = (doc.phases ?? []).some((phase) => (phase?.steps ?? []).some((step) => step?.agent !== undefined));
  if (requires.includes('multi_agent') || doc.default_agent !== undefined || routed) {
    violations.push({ rule: 'account_multi_agent', at });
  }

  if (!fixtureEntry) return; // Already reported as dangling_handle.
  const fields = accountFields(fixtureEntry);
  if (fields.sandbox !== true) violations.push({ rule: 'account_sandbox_only', at });
  if (fields.status !== undefined && fields.status !== 'active') {
    violations.push({ rule: 'account_active_only', at });
  }

  if (strategies.includes('discover') && Array.isArray(entry.match)) {
    if (!entry.match.some((clause) =>
      clause?.path === '/sandbox' && clause.operator === 'equals' && clause.value === true)) {
      violations.push({ rule: 'account_match_sandbox', at });
    }
    // The runner compares brand itself. A clause would also reject accounts
    // that have no brand or are shared across brands.
    if (entry.match.some((clause) => /^\/brand(\/|$)/.test(clause?.path))) {
      violations.push({ rule: 'account_match_brand', at });
    }
  }
  // Constructing first would open an account even when one already exists.
  if (strategies.includes('discover') && strategies.includes('construct') &&
      strategies.indexOf('construct') < strategies.indexOf('discover')) {
    violations.push({ rule: 'account_strategy_order', at });
  }
  if (strategies.includes('construct') &&
      !(fields.brand?.domain && fields.operator && fields.billing)) {
    violations.push({ rule: 'account_construct_inputs', at });
  }
}

function lintMatchClause(clause, at, violations) {
  if (!clause || typeof clause !== 'object' || Array.isArray(clause)) {
    violations.push({ rule: 'match_clause_shape', at });
    return;
  }
  if (typeof clause.path !== 'string' || (clause.path !== '' && !clause.path.startsWith('/'))) {
    violations.push({ rule: 'match_path', at });
  }
  if (!OPERATORS.has(clause.operator)) {
    violations.push({ rule: 'match_operator', at, operator: clause.operator });
    return;
  }
  if (clause.operator === 'present') {
    if (Object.hasOwn(clause, 'value') || Object.hasOwn(clause, 'where')) {
      violations.push({ rule: 'present_shape', at });
    }
    return;
  }
  if (clause.operator === 'any_match') {
    if (Object.hasOwn(clause, 'value') || !Array.isArray(clause.where) || clause.where.length === 0) {
      violations.push({ rule: 'any_match_shape', at });
      return;
    }
    clause.where.forEach((nested, i) => lintMatchClause(nested, `${at}.where[${i}]`, violations));
    return;
  }
  if (!Object.hasOwn(clause, 'value') || Object.hasOwn(clause, 'where')) {
    violations.push({ rule: 'match_value_shape', at });
  }
  // Keep the merged #8376 operand closed, including provisional spellings.
  if (clause.operator === 'collection_selection_satisfies') {
    const value = clause.value;
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).some(key => !['collection_targeting', 'minimum_pairs', 'require_cross_publisher_collection'].includes(key)) ||
        !['fixed', 'selectable', 'any'].includes(value.collection_targeting) ||
        (value.minimum_pairs !== undefined && ![1, 2].includes(value.minimum_pairs)) ||
        (value.require_cross_publisher_collection !== undefined && typeof value.require_cross_publisher_collection !== 'boolean')) {
      violations.push({ rule: 'collection_selection_value', at });
    }
  }
  if (clause.operator === 'contains_all' && !Array.isArray(clause.value)) {
    violations.push({ rule: 'contains_all_value', at });
  }
}

function containsString(value, target) {
  if (typeof value === 'string') return value === target;
  if (Array.isArray(value)) return value.some((item) => containsString(item, target));
  if (value && typeof value === 'object') {
    return Object.values(value).some((item) => containsString(item, target));
  }
  return false;
}

// Handle substitution rewrites only request fields whose schema carries
// `x-entity`; a literal in a validation keeps the authored value. Once a
// fixture can be discovered or constructed, a validation that compares a response field with
// its authored handle fails for every seller-issued ID, so the identity check
// must go through context instead (a fixture `context_outputs` capture or an
// earlier step's `context_outputs`, then `field_equals_context`).
function lintLiteralHandleValidations(doc, rebindableHandles, violations) {
  if (rebindableHandles.size === 0 || !Array.isArray(doc?.phases)) return;
  doc.phases.forEach((phase, p) => {
    if (!Array.isArray(phase?.steps)) return;
    phase.steps.forEach((step, s) => {
      if (!Array.isArray(step?.validations)) return;
      step.validations.forEach((validation, v) => {
        if (!validation || typeof validation !== 'object') return;
        for (const handle of rebindableHandles) {
          if (containsString(validation.value, handle) || containsString(validation.allowed_values, handle)) {
            violations.push({
              rule: 'literal_handle_validation',
              at: `phases[${p}].steps[${s}].validations[${v}]`,
              handle,
            });
          }
        }
      });
    });
  });
}

function lintDoc(doc) {
  const violations = [];
  const resolution = doc?.fixture_resolution === undefined ? {} : doc.fixture_resolution;
  if (!resolution || typeof resolution !== 'object' || Array.isArray(resolution)) {
    return [{ rule: 'root_shape', at: 'fixture_resolution' }];
  }
  const declarations = Object.entries(resolution)
    .map(([type, entries]) => ({ type, entries, at: `fixture_resolution.${type}` }));
  if (doc?.account_resolution !== undefined) {
    declarations.push({ type: 'accounts', entries: doc.account_resolution, at: 'account_resolution' });
  }

  const fixtures = doc?.fixtures && typeof doc.fixtures === 'object' ? doc.fixtures : {};
  // Handles that may bind a seller-issued ID instead of the authored literal.
  const rebindableHandles = new Set();
  for (const { type, entries, at } of declarations) {
    if (at === 'fixture_resolution.accounts') {
      violations.push({ rule: 'accounts_use_account_resolution', at });
      continue;
    }
    if (!Array.isArray(entries)) {
      violations.push({ rule: 'type_shape', at });
      continue;
    }
    if (!(type in ID_FIELDS) && type !== 'pricing_options') {
      violations.push({ rule: 'unknown_fixture_type', at, type });
      continue;
    }
    const fixtureEntries = Array.isArray(fixtures[type]) ? fixtures[type] : [];
    const fixtureKeys = new Set(fixtureEntries.map((entry) => fixtureKey(type, entry)));
    const seen = new Set();

    entries.forEach((entry, index) => {
      const entryAt = `${at}[${index}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        violations.push({ rule: 'entry_shape', at: entryAt });
        return;
      }
      if (typeof entry.handle !== 'string' || entry.handle.length === 0) {
        violations.push({ rule: 'handle', at: entryAt });
      }
      if (type === 'pricing_options' &&
          (typeof entry.product_handle !== 'string' || entry.product_handle.length === 0)) {
        violations.push({ rule: 'product_handle', at: entryAt });
      }
      const key = resolutionKey(type, entry);
      if (!fixtureKeys.has(key)) violations.push({ rule: 'dangling_handle', at: entryAt });
      if (seen.has(key)) violations.push({ rule: 'duplicate_handle', at: entryAt });
      seen.add(key);

      const strategies = Array.isArray(entry.strategies) ? entry.strategies : [];
      if (strategies.length === 0 ||
          strategies.some((strategy) => !STRATEGIES.has(strategy)) ||
          new Set(strategies).size !== strategies.length) {
        violations.push({ rule: 'strategies', at: entryAt });
      } else {
        if (strategies.includes('discover') && !DISCOVERABLE.has(type)) {
          violations.push({ rule: 'discover_unsupported_type', at: entryAt, type });
        }
        if (strategies.includes('construct') && !CONSTRUCTABLE.has(type)) {
          violations.push({ rule: 'construct_unsupported_type', at: entryAt, type });
        }
      }
      if (entry.allow_reuse !== undefined && typeof entry.allow_reuse !== 'boolean') {
        violations.push({ rule: 'allow_reuse', at: entryAt });
      }
      if (type === 'accounts') {
        const fixtureEntry = fixtureEntries.find((candidate) => fixtureKey(type, candidate) === key);
        lintAccountResolution(doc, entry, fixtureEntry, entryAt, violations);
      }
      if ((strategies.includes('discover') || strategies.includes('construct')) &&
          typeof entry.handle === 'string' && entry.handle.length > 0) {
        rebindableHandles.add(entry.handle);
      }
      if (strategies.includes('discover')) {
        if (!Array.isArray(entry.match) || entry.match.length === 0) {
          violations.push({ rule: 'discover_match_required', at: entryAt });
        } else {
          entry.match.forEach((clause, i) => lintMatchClause(clause, `${entryAt}.match[${i}]`, violations));
        }
      } else if (entry.match !== undefined) {
        violations.push({ rule: 'match_without_discover', at: entryAt });
      }
    });
  }
  lintLiteralHandleValidations(doc, rebindableHandles, violations);
  return violations;
}

function lint(sourceDir = SOURCE_DIR) {
  const violations = [];
  for (const file of walkYaml(sourceDir)) {
    let doc;
    try {
      doc = yaml.load(fs.readFileSync(file, 'utf8'));
    } catch {
      continue; // YAML syntax is owned by the existing source parser.
    }
    for (const violation of lintDoc(doc)) {
      violations.push({ file: path.relative(sourceDir, file), ...violation });
    }
  }
  return violations;
}

if (require.main === module) {
  const violations = lint();
  if (violations.length > 0) {
    console.error('Storyboard fixture-resolution violations:');
    for (const violation of violations) {
      console.error(`  ${violation.file}:${violation.at} — ${violation.rule}`);
    }
    process.exit(1);
  }
  console.log('Storyboard fixture-resolution declarations are valid.');
}

module.exports = {
  ACCOUNT_RUNNER_REQUIREMENT,
  ID_FIELDS,
  accountFields,
  fixtureKey,
  lint,
  lintDoc,
  requirements,
  resolutionEntries,
  resolutionKey,
};
