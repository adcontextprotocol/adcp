#!/usr/bin/env node
/**
 * Reject storyboards that need `comply_test_controller` without declaring
 * `requires: [controller]`.
 *
 * Why this lint exists
 * --------------------
 * A storyboard that seeds fixtures through `comply_test_controller`, or that
 * lists it in `required_tools`, cannot run against a seller that has no test
 * controller. `required_tools` is the lenient any-of applicability list (see
 * storyboard-schema.yaml), so naming `comply_test_controller` there does not
 * gate the storyboard: a seller that advertises any other listed tool still
 * runs it. Without the storyboard-level `requires: [controller]` gate, the
 * runner grades every controller-dependent step `missing_test_controller`
 * and the storyboard fails. With the gate, the runner emits one
 * `requirement_unmet` skip at load time and the storyboard is not
 * applicable. A controller that disappears mid-run still grades per step.
 *
 * Backport of adcontextprotocol/adcp#7986 to the 3.1 line. It also covers
 * storyboards that list `comply_test_controller` in `required_tools`, because
 * 3.1 storyboards were authored against runners that read that list as all-of.
 *
 * Rules:
 *
 *   controller_seeding_without_requires_controller
 *       `prerequisites.controller_seeding` is true but the top-level
 *       `requires` list does not include `controller`.
 *
 *   controller_required_tool_without_requires_controller
 *       `required_tools` lists `comply_test_controller` but the top-level
 *       `requires` list does not include `controller`.
 *
 * Fix either rule by adding `requires: [controller]` (append `controller` if
 * the storyboard already gates on other values, such as `multi_agent`).
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const ROOT = path.resolve(__dirname, '..');
const SOURCE_DIR = path.join(ROOT, 'static', 'compliance', 'source');

const FIX =
  'Add `requires: [controller]` (append `controller` if `requires` already lists other values). See ' +
  'static/compliance/source/universal/storyboard-schema.yaml > "requires".';

const RULE_MESSAGES = {
  controller_seeding_without_requires_controller: () =>
    'prerequisites.controller_seeding is true but `requires` does not include `controller`. A seller ' +
    'without a test controller would be graded `missing_test_controller` on every seeded step instead ' +
    `of receiving one storyboard-level \`requirement_unmet\` skip. ${FIX}`,
  controller_required_tool_without_requires_controller: () =>
    'required_tools lists comply_test_controller but `requires` does not include `controller`. ' +
    'required_tools is an any-of applicability list, so it does not gate on the controller: a seller ' +
    `without one would run the storyboard and fail its controller steps. ${FIX}`,
};

function lint(sourceDir = SOURCE_DIR) {
  const violations = [];

  function lintFile(p) {
    const rel = path.relative(sourceDir, p);
    let doc;
    try {
      doc = yaml.load(fs.readFileSync(p, 'utf8'));
    } catch {
      return;
    }
    if (!doc || typeof doc !== 'object') return;
    if (Array.isArray(doc.requires) && doc.requires.includes('controller')) return;
    let rule;
    if (doc.prerequisites && doc.prerequisites.controller_seeding === true) {
      rule = 'controller_seeding_without_requires_controller';
    } else if (Array.isArray(doc.required_tools) && doc.required_tools.includes('comply_test_controller')) {
      rule = 'controller_required_tool_without_requires_controller';
    } else {
      return;
    }
    violations.push({ file: rel, id: doc.id, rule });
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
    console.log(
      '✓ storyboard controller-requires lint: every storyboard that needs comply_test_controller declares requires: [controller]',
    );
    return;
  }
  console.error(`✗ storyboard controller-requires lint: ${violations.length} violation(s)\n`);
  for (const v of violations) {
    console.error(`  ${v.file} (${v.rule})`);
    console.error(`    ${RULE_MESSAGES[v.rule]()}`);
    console.error('');
  }
  process.exit(1);
}

if (require.main === module) main();

module.exports = { RULE_MESSAGES, lint };
