#!/usr/bin/env node
/**
 * Decide when a storyboard may run against a seller that has no test controller.
 *
 * Why this lint exists
 * --------------------
 * A storyboard that seeds fixtures only through `comply_test_controller` cannot
 * run against a seller that has no test controller. Without the
 * storyboard-level `requires: [controller]` gate, the runner grades every
 * seeded step `missing_test_controller` — dozens of identical lines per
 * storyboard that bury real results. With the gate, the runner emits one
 * `requirement_unmet` skip at load time. A controller that disappears
 * mid-run still grades per step.
 *
 * A storyboard may drop the gate when every fixture can also be discovered or
 * constructed. It then has to be safe without a controller: the steps that do
 * need one are marked, and every request names a sandbox account the runner
 * resolved. See storyboard-schema.yaml > "Running without a controller".
 *
 * Rules:
 *
 *   controller_seeding_without_requires_controller
 *       `prerequisites.controller_seeding` is true, and `requires` includes
 *       neither `controller` nor `fixture_account_resolution_runner`.
 *
 * When `requires` includes `fixture_account_resolution_runner` but not
 * `controller`:
 *
 *   fixture_needs_controller
 *       A fixture can only be seeded.
 *   controller_step_not_gated
 *       A step calls the controller, follows such a step in its phase, reads a
 *       value only such steps capture, or is in a phase whose `depends_on` names
 *       a phase with such steps, without `requires_tool: comply_test_controller`.
 *
 * Whenever `requires` includes `fixture_account_resolution_runner`, these mirror
 * runner-output-contract.yaml > sandbox_account_guard:
 *
 *   account_reference_unresolved
 *       An account reference does not identify exactly one sandbox account
 *       fixture.
 *   account_reference_missing
 *       A request omits an account its schema accepts. Catalog reads may omit it.
 *   request_without_account
 *       A request names no account and its schema accepts none, so nothing
 *       confines it to the sandbox. An `account` in a field the schema does not
 *       define does not count.
 *   account_multi_agent
 *       Steps are routed to more than one agent. An `account_id` belongs to one.
 *   reference_control_list_not_created
 *       A `property_list_reference` check names a control list that no earlier
 *       `create_property_list` step in the storyboard returned.
 *   sandbox_bypass_hint
 *       A request asks the seller to leave its sandbox.
 *   controller_account_not_sandbox
 *       A controller call does not set `account.sandbox: true`.
 *   account_provisioning_not_sandbox
 *       A `sync_accounts` entry provisions an account without `sandbox: true`, or
 *       sets another `sandbox` value.
 *   account_delete_missing
 *       A `sync_accounts` request could deactivate accounts it does not list.
 *   account_list_not_sandbox
 *       A `list_accounts` request does not filter on `sandbox: true`.
 *   brand_missing, brand_differs_from_account
 *       A purchase or proposal request names no brand, or not its account
 *       fixture's brand.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const yaml = require('js-yaml');

const {
  ACCOUNT_RUNNER_REQUIREMENT,
  ID_FIELDS,
  accountFields,
  fixtureKey,
  requirements,
  resolutionEntries,
  resolutionKey,
} = require('./lint-storyboard-fixture-resolution.cjs');

const ROOT = path.resolve(__dirname, '..');
const SOURCE_DIR = path.join(ROOT, 'static', 'compliance', 'source');
const SCHEMA_DIR = path.join(ROOT, 'static', 'schemas', 'source');
const CONTROLLER_TOOL = 'comply_test_controller';
const NATURAL_KEY_FIELDS = ['operator_unit', 'currency', 'timezone'];
// Requests whose brand the seller needs to price or book them.
const PURCHASE_TASKS = new Set(['create_media_buy', 'buy_products', 'request_proposals']);

// Requests with their own sandbox rule, or about the seller itself. A
// sync_accounts entry without an account provisions one.
const NO_ACCOUNT_TASKS = new Set(['get_adcp_capabilities', 'list_accounts', 'sync_accounts']);

/**
 * Whether a request relies on a catalog synced to an account: it names a
 * `catalog_id`, or carries a catalog without its own `items` or `url`.
 */
function usesStoredCatalog(value) {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(usesStoredCatalog);
  if (value.catalog_id !== undefined) return true;
  const selfContained = (catalog) => Array.isArray(catalog?.items) || typeof catalog?.url === 'string';
  if (value.asset_type === 'catalog' && !selfContained(value)) return true;
  if (value.catalog !== undefined && !selfContained(value.catalog)) return true;
  return Object.values(value).some(usesStoredCatalog);
}

/** A preview of manifests the request carries, not of stored data. */
function isInlinePreview(task, request) {
  if (task !== 'preview_creative') return false;
  const items = Array.isArray(request.requests) ? request.requests : [request];
  return [request, ...items].every((item) => item?.creative_id === undefined && item?.variant_id === undefined) &&
    items.every((item) => isObject(item?.creative_manifest));
}

/** Reads of a seller's catalog, which a buyer may make without an account. */
function isCatalogRead(task, request) {
  if (task === 'get_products') return request.buying_mode === 'wholesale' && request.refine === undefined;
  if (task === 'get_signals') return request.discovery_mode === 'wholesale';
  return ['list_products', 'list_collections', 'list_creative_formats', 'list_transformers'].includes(task);
}

const RULE_MESSAGES = {
  controller_seeding_without_requires_controller: () =>
    'prerequisites.controller_seeding is true but `requires` does not include ' +
    '`controller`. A seller without a test controller would be graded ' +
    '`missing_test_controller` on every seeded step instead of receiving one ' +
    'storyboard-level `requirement_unmet` skip. Add `requires: [controller]` ' +
    '(append `controller` if `requires` already lists other values). See ' +
    'static/compliance/source/universal/storyboard-schema.yaml > "requires".',
  fixture_needs_controller: () =>
    'this fixture can only be seeded through the test controller. Declare a ' +
    '`fixture_resolution` entry (`account_resolution` for an account) with ' +
    '`discover` or `construct`, or add `controller` to `requires`.',
  controller_step_not_gated: () =>
    'this step depends on the test controller, which this storyboard does not ' +
    'require. Add `requires_tool: comply_test_controller` to the step, or move ' +
    'it to a phase without controller steps if it is independent.',
  account_reference_unresolved: () =>
    'this account reference does not identify exactly one sandbox account ' +
    'fixture. Correct the reference or the fixtures.',
  account_reference_missing: () =>
    'this request omits the account its schema accepts, so a seller could apply ' +
    'it to a production account or return data from one. Send the sandbox ' +
    'account.',
  account_multi_agent: () =>
    'an account binding belongs to one agent. Remove `default_agent`, step ' +
    '`agent` and `multi_agent`, or seed the accounts and require `controller`.',
  reference_control_list_not_created: () =>
    '`denied_list_id` must be a `$context` value captured from `list.list_id` of an ' +
    'earlier `create_property_list` step. The check reads that list without naming ' +
    'an account, so it has to be one this storyboard created in a sandbox account.',
  sandbox_bypass_hint: () =>
    '`ext.adcp.disable_sandbox` asks the seller to leave its sandbox. Remove it.',
  controller_account_not_sandbox: () =>
    'a comply_test_controller call must set `account.sandbox: true`.',
  request_without_account: () =>
    'this request cannot name an account, so nothing confines it to the ' +
    'sandbox. Seed the accounts and require `controller` instead of ' +
    '`fixture_account_resolution_runner`.',
  account_delete_missing: () =>
    '`delete_missing` deactivates every account the caller synced that this ' +
    'request does not list, including production accounts. Remove it.',
  account_list_not_sandbox: () =>
    'this list_accounts request can return production accounts. Set ' +
    '`sandbox: true`.',
  brand_missing: () =>
    'a purchase or proposal must name its brand, on the request or in a ' +
    'natural-key account.',
  brand_differs_from_account: () =>
    'this request names a different brand than its account fixture.',
  account_provisioning_not_sandbox: () =>
    'this sync_accounts entry could open a production account. Set ' +
    '`sandbox: true`.',
};

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stepsOf(doc) {
  const phases = Array.isArray(doc.phases) ? doc.phases : [];
  return phases.flatMap((phase, p) =>
    (Array.isArray(phase?.steps) ? phase.steps : [])
      .map((step, s) => ({ step, phase: p, at: `phases[${p}].steps[${s}]` }))
      .filter(({ step }) => isObject(step)));
}

function fixturesNeedingController(doc) {
  const needed = [];
  const canAvoidSeeding = (type, key) =>
    resolutionEntries(doc, type).some((entry) =>
      resolutionKey(type, entry) === key &&
      Array.isArray(entry?.strategies) &&
      entry.strategies.some((strategy) => strategy === 'discover' || strategy === 'construct'));

  for (const [type, entries] of Object.entries(isObject(doc.fixtures) ? doc.fixtures : {})) {
    const known = type in ID_FIELDS || type === 'pricing_options';
    (Array.isArray(entries) ? entries : [entries]).forEach((entry, i) => {
      const at = `fixtures.${type}[${i}]`;
      if (!known || !canAvoidSeeding(type, fixtureKey(type, entry))) needed.push(at);
      if (type !== 'products' || !Array.isArray(entry?.pricing_options)) return;
      entry.pricing_options.forEach((option, o) => {
        const key = fixtureKey('pricing_options', { ...option, product_id: entry.product_id });
        if (!canAvoidSeeding('pricing_options', key)) needed.push(`${at}.pricing_options[${o}]`);
      });
    });
  }
  return needed;
}

function contextNames(value, names = new Set()) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(/\$context\.([A-Za-z0-9_]+)/g)) names.add(match[1]);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) contextNames(item, names);
  }
  return names;
}

function capturedKeys(step) {
  return (Array.isArray(step.context_outputs) ? step.context_outputs : [])
    .map((output) => output?.key ?? output?.name)
    .filter((key) => typeof key === 'string');
}

/** Context names a step reads, plus `step:<id>` for `{{prior_step.<id>...}}`. */
function readNames(step) {
  const names = contextNames(step);
  for (const match of JSON.stringify(step).matchAll(/\{\{prior_step\.([^.}]+)/g)) names.add(`step:${match[1]}`);
  for (const input of Array.isArray(step.context_inputs) ? step.context_inputs : []) {
    if (typeof input?.key === 'string') names.add(input.key);
  }
  for (const validation of Array.isArray(step.validations) ? step.validations : []) {
    for (const field of ['context_key', 'base_context_key']) {
      if (typeof validation?.[field] === 'string') names.add(validation[field]);
    }
  }
  return names;
}

function ungatedControllerSteps(doc, steps) {
  const isGated = (step) => step.requires_tool === CONTROLLER_TOOL;
  const available = new Set(Object.keys(isObject(doc.context) ? doc.context : {}));
  const gatedOnly = new Set();
  for (const { step } of steps) {
    const captured = isGated(step) ? gatedOnly : available;
    for (const key of [...capturedKeys(step), `step:${step.id}`]) captured.add(key);
  }

  const flagged = [];
  const controllerPhases = new Set();
  const gatedPhaseIds = new Set();
  for (const { step, phase, at } of steps) {
    const callsController = step.task === CONTROLLER_TOOL;
    const { id, depends_on: dependsOn } = doc.phases[phase];
    if (callsController || (Array.isArray(dependsOn) && dependsOn.some((name) => gatedPhaseIds.has(name)))) {
      controllerPhases.add(phase);
    }
    if (callsController || isGated(step)) gatedPhaseIds.add(id);
    if (isGated(step)) continue;
    const readsGatedValue = [...readNames(step)].some((name) => gatedOnly.has(name) && !available.has(name));
    if (callsController || controllerPhases.has(phase) || readsGatedValue) flagged.push(at);
  }
  return flagged;
}

function identifiesFixture(reference, entry) {
  if (reference.account_id !== undefined) return reference.account_id === entry.account_id;
  const fields = accountFields(entry);
  return reference.brand?.domain !== undefined &&
    reference.brand.domain === fields.brand?.domain &&
    reference.brand.brand_id === fields.brand?.brand_id &&
    reference.operator === fields.operator &&
    (reference.sandbox ?? false) === (fields.sandbox ?? false) &&
    NATURAL_KEY_FIELDS.every((field) => {
      if (reference[field] === undefined) return true;
      return field === 'operator_unit'
        ? reference.operator_unit?.id === fields.operator_unit?.id
        : isDeepStrictEqual(reference[field], fields[field]);
    }) &&
    (reference.brand.countries === undefined ||
      isDeepStrictEqual([...reference.brand.countries].sort(), [...(fields.brand?.countries ?? [])].sort()));
}

/** Positions named `account`, for payloads that have no request schema. */
function namedAccounts(value, at, found = []) {
  if (Array.isArray(value)) {
    value.forEach((item, i) => namedAccounts(item, `${at}[${i}]`, found));
  } else if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (key === 'account') found.push({ value: child, at: `${at}.${key}` });
      else namedAccounts(child, `${at}.${key}`, found);
    }
  }
  return found;
}

const schemaCache = new Map();

function readSchema(relative) {
  if (!schemaCache.has(relative)) {
    const file = path.join(SCHEMA_DIR, relative);
    schemaCache.set(relative, fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
  }
  return schemaCache.get(relative);
}

const COMPOSITIONS = ['allOf', 'anyOf', 'oneOf'];
const ACCOUNT_REFS = ['/schemas/core/account-ref.json', '/schemas/core/canonical-account-ref.json'];

function isAccountRef(schema) {
  if (!isObject(schema)) return false;
  return ACCOUNT_REFS.includes(schema.$ref) ||
    COMPOSITIONS.some((key) => Array.isArray(schema[key]) && schema[key].some(isAccountRef));
}

/**
 * Positions whose schema is an account reference. An object that accepts an
 * `account` it does not carry yields that position with `value: undefined`.
 */
function schemaAccounts(schema, value, at, found = new Map()) {
  if (!isObject(schema) || value === undefined || value === null) return found;
  if (typeof schema.$ref === 'string' && schema.$ref.startsWith('/schemas/')) {
    schemaAccounts(readSchema(schema.$ref.slice('/schemas/'.length)), value, at, found);
  }
  for (const key of COMPOSITIONS) {
    for (const branch of Array.isArray(schema[key]) ? schema[key] : []) schemaAccounts(branch, value, at, found);
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      const itemAt = `${at}[${i}]`;
      if (isAccountRef(schema.items)) found.set(itemAt, item);
      else schemaAccounts(schema.items, item, itemAt, found);
    });
  } else if (isObject(value)) {
    for (const [name, child] of Object.entries(isObject(schema.properties) ? schema.properties : {})) {
      const childAt = `${at}.${name}`;
      if (isAccountRef(child)) {
        if (name === 'account' || value[name] !== undefined) found.set(childAt, value[name]);
      } else {
        schemaAccounts(child, value[name], childAt, found);
      }
    }
  }
  return found;
}

let toolCache;

/** Request schema by task name. */
function requestSchema(task) {
  if (!toolCache) {
    toolCache = new Map();
    for (const dir of fs.readdirSync(SCHEMA_DIR, { withFileTypes: true })) {
      if (!dir.isDirectory() || ['bundled', 'core', 'enums', 'extensions'].includes(dir.name)) continue;
      for (const name of fs.readdirSync(path.join(SCHEMA_DIR, dir.name))) {
        if (!name.endsWith('-request.json')) continue;
        const relative = `${dir.name}/${name}`;
        toolCache.set(name.replace(/-request\.json$/, '').replaceAll('-', '_'), readSchema(relative));
      }
    }
  }
  return toolCache.get(task);
}

/** Set `value` at a dotted path such as `packages[0].account`. */
function setAt(target, dotted, value) {
  const keys = dotted.split(/[.[\]]+/).filter(Boolean);
  if (keys.some((key) => ['__proto__', 'constructor', 'prototype'].includes(key))) return;
  const last = keys.pop();
  if (last === undefined) return;
  let node = target;
  for (const key of keys) {
    if (node[key] === null || typeof node[key] !== 'object') node[key] = {};
    node = node[key];
  }
  node[last] = value;
}

/** Requests a step sends, with `context_inputs` applied as the runner would. */
function sentRequests({ step, at }, rootContext) {
  const requests = [];
  const task = typeof step.task === 'string' && step.task.startsWith('$test_kit.') ? step.task_default : step.task;
  const withInputs = (authored) => {
    const request = isObject(authored) ? structuredClone(authored) : {};
    for (const input of Array.isArray(step.context_inputs) ? step.context_inputs : []) {
      if (typeof input?.inject_at !== 'string') continue;
      setAt(request, input.inject_at, Object.hasOwn(rootContext, input.key) ? rootContext[input.key] : `$context.${input.key}`);
    }
    return request;
  };
  if (requestSchema(task) || step.sample_request !== undefined) {
    requests.push({ task, request: withInputs(step.sample_request), at, path: `${at}.sample_request`, step });
  }
  if (isObject(step.rate_limit_trip)) {
    const { trip_target_task: target, trip_target_sample_request: request } = step.rate_limit_trip;
    const tripAt = `${at}.rate_limit_trip`;
    requests.push({
      task: target,
      request: withInputs(request),
      at: tripAt,
      path: `${tripAt}.trip_target_sample_request`,
      step,
    });
  }
  return requests;
}

/** A reference check names no account, so both its lists must come from this storyboard. */
function referenceCheckViolations(steps) {
  const violations = [];
  const created = new Set();
  for (const { step, at } of steps) {
    (Array.isArray(step.validations) ? step.validations : []).forEach((validation, v) => {
      if (validation?.check !== 'property_list_reference') return;
      const name = String(validation.denied_list_id).match(/^\$context\.([A-Za-z0-9_]+)$/)?.[1];
      if (!created.has(name)) {
        violations.push({ rule: 'reference_control_list_not_created', at: `${at}.validations[${v}]` });
      }
    });
    for (const output of Array.isArray(step.context_outputs) ? step.context_outputs : []) {
      const key = output?.key ?? output?.name;
      if (step.task === 'create_property_list' && output?.path === 'list.list_id') created.add(key);
      else created.delete(key);
    }
  }
  return violations;
}

function accountViolations(doc, steps) {
  const violations = referenceCheckViolations(steps);
  const accounts = Array.isArray(doc.fixtures?.accounts) ? doc.fixtures.accounts : [];
  const rootContext = isObject(doc.context) ? doc.context : {};
  // Values the storyboard root declares are known now. The sandbox account
  // guard confirms captured values at run time.
  const isCaptured = (value) => typeof value === 'string' &&
    /^(\$context\.[\w.[\]-]+|\{\{prior_step\.[^{}]+\}\})$/.test(value);
  const fromRootContext = (value) => {
    const name = typeof value === 'string' && value.match(/^\$context\.([A-Za-z0-9_]+)$/)?.[1];
    return name && Object.hasOwn(rootContext, name) ? rootContext[name] : value;
  };

  /** The sandbox fixture a reference identifies, or undefined. */
  function checkReference(authored, at) {
    let value = fromRootContext(authored);
    if (isCaptured(value)) return undefined;
    if (isObject(value)) {
      if (value.account_id !== undefined) value = { ...value, account_id: fromRootContext(value.account_id) };
      if (isCaptured(value.account_id) && Object.keys(value).length === 1) return undefined;
      const matches = accounts.filter((entry) => identifiesFixture(value, entry));
      if (matches.length === 1 && accountFields(matches[0]).sandbox === true) return matches[0];
    }
    violations.push({ rule: 'account_reference_unresolved', at });
    return undefined;
  }

  function checkBrand({ task, request, at, step }, fixture) {
    if (!PURCHASE_TASKS.has(task)) return;
    const brand = fromRootContext(request.brand);
    if (brand === undefined) {
      const account = fromRootContext(request.account);
      // A request authored to be invalid may leave the brand out.
      if (!account?.brand && step.sample_request_skip_schema !== true) violations.push({ rule: 'brand_missing', at });
      return;
    }
    const same = (entry) => accountFields(entry).brand?.domain === brand?.domain &&
      accountFields(entry).brand?.brand_id === brand?.brand_id;
    // Without an account fixture the reference itself is already reported.
    if (accounts.length > 0 && !(fixture ? [fixture] : accounts).some(same)) violations.push({ rule: 'brand_differs_from_account', at });
  }

  // An account_id means nothing to another agent.
  if (requirements(doc).includes('multi_agent') || doc.default_agent !== undefined ||
      steps.some(({ step }) => step.agent !== undefined)) {
    violations.push({ rule: 'account_multi_agent', at: 'requires' });
  }
  if (rootContext.account !== undefined) checkReference(rootContext.account, 'context.account');
  for (const sent of steps.flatMap((entry) => sentRequests(entry, rootContext))) {
    const { task, request, at, path: requestAt } = sent;
    const adcp = fromRootContext(fromRootContext(request.ext)?.adcp);
    if (adcp?.disable_sandbox !== undefined) violations.push({ rule: 'sandbox_bypass_hint', at });
    if (task === CONTROLLER_TOOL) {
      // The controller checks its own account. A bare sandbox flag names none.
      const account = fromRootContext(request.account);
      if (!isCaptured(account) && account?.sandbox !== true) {
        violations.push({ rule: 'controller_account_not_sandbox', at });
      }
      if (isObject(account) && Object.keys(account).some((key) => key !== 'sandbox')) {
        checkReference(account, `${requestAt}.account`);
      }
      continue;
    }

    const schema = requestSchema(task);
    const positions = schema ? schemaAccounts(schema, request, requestAt) : new Map();
    const defined = new Set(positions.keys());
    // Payloads the schema does not describe. Strings there may be seat names.
    for (const { value, at: namedAt } of namedAccounts(request, requestAt)) {
      if (!positions.has(namedAt) && isObject(value)) positions.set(namedAt, value);
    }

    const { context, ext, ...body } = request;
    const mayOmitAccount = NO_ACCOUNT_TASKS.has(task) ||
      ((isCatalogRead(task, request) || isInlinePreview(task, request)) && !usesStoredCatalog(body));
    let namesAccount = false;
    let rootFixture;
    for (const [position, value] of positions) {
      const isRoot = position === `${requestAt}.account`;
      if (value === undefined) {
        if (mayOmitAccount) continue;
        violations.push({ rule: 'account_reference_missing', at: isRoot ? at : position });
        namesAccount = true; // Already reported.
        continue;
      }
      const fixture = checkReference(value, position);
      if (isRoot) rootFixture = fixture;
      // A seller may ignore an account in a field its schema does not define.
      if (defined.has(position)) namesAccount = true;
    }

    if (!namesAccount && !mayOmitAccount) violations.push({ rule: 'request_without_account', at });
    if (task === 'list_accounts' && request.sandbox !== true) {
      violations.push({ rule: 'account_list_not_sandbox', at });
    }
    if (task === 'sync_accounts') {
      if (request.delete_missing !== undefined && request.delete_missing !== false) {
        violations.push({ rule: 'account_delete_missing', at });
      }
      if (!Array.isArray(request.accounts)) {
        violations.push({ rule: 'account_provisioning_not_sandbox', at: `${requestAt}.accounts` });
      }
      (Array.isArray(request.accounts) ? request.accounts : []).forEach((entry, i) => {
        if (entry?.sandbox !== true && (entry?.account === undefined || entry?.sandbox !== undefined)) {
          violations.push({ rule: 'account_provisioning_not_sandbox', at: `${requestAt}.accounts[${i}]` });
        }
      });
    }
    checkBrand(sent, rootFixture);
  }
  return violations;
}

function lintDoc(doc) {
  if (!isObject(doc)) return [];
  const requires = requirements(doc);
  const hasController = requires.includes('controller');
  if (!requires.includes(ACCOUNT_RUNNER_REQUIREMENT)) {
    return doc.prerequisites?.controller_seeding === true && !hasController
      ? [{ rule: 'controller_seeding_without_requires_controller' }]
      : [];
  }

  const steps = stepsOf(doc);
  if (hasController) return accountViolations(doc, steps);
  return [
    ...fixturesNeedingController(doc).map((at) => ({ rule: 'fixture_needs_controller', at })),
    ...ungatedControllerSteps(doc, steps).map((at) => ({ rule: 'controller_step_not_gated', at })),
    ...accountViolations(doc, steps),
  ];
}

function lint(sourceDir = SOURCE_DIR) {
  const violations = [];

  function lintFile(p) {
    let doc;
    try {
      doc = yaml.load(fs.readFileSync(p, 'utf8'));
    } catch {
      return;
    }
    for (const violation of lintDoc(doc)) {
      violations.push({ file: path.relative(sourceDir, p), id: doc.id, ...violation });
    }
  }

  function walk(d) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) {
        walk(p);
        continue;
      }
      if (entry.name.endsWith('.yaml') || entry.name.endsWith('.yml')) {
        lintFile(p);
      }
    }
  }
  walk(sourceDir);

  return violations;
}

function main() {
  const violations = lint();
  if (violations.length === 0) {
    console.log('✓ storyboard controller-requires lint: every controller_seeding storyboard requires a controller or can run safely without one');
    return;
  }
  console.error(`✗ storyboard controller-requires lint: ${violations.length} violation(s)\n`);
  for (const v of violations) {
    console.error(`  ${v.file}${v.at ? `:${v.at}` : ''} (${v.rule})`);
    console.error(`    ${RULE_MESSAGES[v.rule]()}`);
    console.error('');
  }
  process.exit(1);
}

if (require.main === module) main();

module.exports = { RULE_MESSAGES, lint, lintDoc, requestSchema, schemaAccounts };
