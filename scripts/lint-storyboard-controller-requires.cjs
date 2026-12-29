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
 * The remaining rules apply when `requires` includes
 * `fixture_account_resolution_runner` but not `controller`:
 *
 *   fixture_needs_controller
 *       A fixture can only be seeded.
 *   controller_step_not_gated
 *       A step calls the controller, follows such a step in its phase, or reads
 *       a value only such steps capture, without
 *       `requires_tool: comply_test_controller`.
 *   account_reference_unresolved
 *       An account reference does not identify exactly one sandbox account
 *       fixture.
 *   account_reference_missing
 *       A state-changing request omits an account its schema accepts.
 *   account_provisioning_not_sandbox
 *       A `sync_accounts` provisioning entry does not set `sandbox: true`.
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
const { classifyRequestMutating } = require('./build-schemas.cjs');

const ROOT = path.resolve(__dirname, '..');
const SOURCE_DIR = path.join(ROOT, 'static', 'compliance', 'source');
const SCHEMA_DIR = path.join(ROOT, 'static', 'schemas', 'source');
const CONTROLLER_TOOL = 'comply_test_controller';
const NATURAL_KEY_FIELDS = ['operator_unit', 'currency', 'timezone'];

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
    'fixture. Correct the reference or the fixtures, or add `controller` to ' +
    '`requires`.',
  account_reference_missing: () =>
    'this state-changing request omits the account its schema accepts, so a ' +
    'seller could apply it to a production account. Send the sandbox account, ' +
    'or add `controller` to `requires`.',
  account_provisioning_not_sandbox: () =>
    'this sync_accounts entry could open a production account. Set ' +
    '`sandbox: true`, or add `controller` to `requires`.',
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
  for (const { step, phase, at } of steps) {
    const callsController = step.task === CONTROLLER_TOOL;
    if (callsController) controllerPhases.add(phase);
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

/** Request positions that carry an account, at any depth. */
function accountPositions(value, at, found = []) {
  if (Array.isArray(value)) {
    value.forEach((item, i) => accountPositions(item, `${at}[${i}]`, found));
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      const childAt = `${at}.${key}`;
      if (key === 'account') found.push({ value: child, at: childAt });
      else accountPositions(child, childAt, found);
    }
  }
  return found;
}

const schemaCache = new Map();

/** True when the step's request schema changes state and accepts a root account. */
function changesAccountState(step) {
  const ref = step.schema_ref;
  if (typeof ref !== 'string' || !ref.endsWith('-request.json')) return false;
  if (!schemaCache.has(ref)) {
    let result = false;
    const file = path.join(SCHEMA_DIR, ref);
    if (fs.existsSync(file)) {
      const schema = JSON.parse(fs.readFileSync(file, 'utf8'));
      result = schema.properties?.account !== undefined && classifyRequestMutating(file);
    }
    schemaCache.set(ref, result);
  }
  return schemaCache.get(ref);
}

function accountViolations(doc, steps) {
  const violations = [];
  const accounts = Array.isArray(doc.fixtures?.accounts) ? doc.fixtures.accounts : [];
  const rootContext = isObject(doc.context) ? doc.context : {};
  // Values the storyboard root declares are known now. The sandbox account
  // guard confirms captured values at run time.
  const fromRootContext = (value) => {
    const name = typeof value === 'string' && value.match(/^\$context\.([A-Za-z0-9_]+)$/)?.[1];
    return name && Object.hasOwn(rootContext, name) ? rootContext[name] : value;
  };

  function checkReference(authored, at, { controller = false } = {}) {
    let value = fromRootContext(authored);
    // Other strings are captured values or platform seat names.
    if (!isObject(value)) return;
    if (controller && Object.keys(value).every((key) => key === 'sandbox')) return;
    if (value.account_id !== undefined) value = { ...value, account_id: fromRootContext(value.account_id) };
    if (typeof value.account_id === 'string' && value.account_id.startsWith('$context.')) return;
    const matches = accounts.filter((entry) => identifiesFixture(value, entry));
    if (matches.length !== 1 || accountFields(matches[0]).sandbox !== true) {
      violations.push({ rule: 'account_reference_unresolved', at });
    }
  }

  checkReference(rootContext.account, 'context.account');
  for (const { step, at } of steps) {
    const request = step.sample_request;
    const controller = step.task === CONTROLLER_TOOL;
    for (const position of accountPositions(request, `${at}.sample_request`)) {
      checkReference(position.value, position.at, { controller });
    }
    if (!controller && changesAccountState(step) && request?.account === undefined) {
      violations.push({ rule: 'account_reference_missing', at });
    }
    if (step.task === 'sync_accounts' && Array.isArray(request?.accounts)) {
      request.accounts.forEach((entry, i) => {
        if (isObject(entry) && entry.account === undefined && entry.sandbox !== true) {
          violations.push({
            rule: 'account_provisioning_not_sandbox',
            at: `${at}.sample_request.accounts[${i}]`,
          });
        }
      });
    }
  }
  return violations;
}

function lintDoc(doc) {
  if (!isObject(doc)) return [];
  const requires = requirements(doc);
  if (requires.includes('controller')) return [];

  if (!requires.includes(ACCOUNT_RUNNER_REQUIREMENT)) {
    return doc.prerequisites?.controller_seeding === true
      ? [{ rule: 'controller_seeding_without_requires_controller' }]
      : [];
  }

  const steps = stepsOf(doc);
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

module.exports = { RULE_MESSAGES, lint, lintDoc };
