#!/usr/bin/env node
/**
 * Code-value lint: every error, reason and outcome code is UPPER_SNAKE_CASE
 * (#8885).
 *
 * A code position is one of:
 *
 *   - a property named `code`, `codes`, `reason`, `reasons` or `error`, or
 *     whose name ends in `_code`, `_codes`, `_reason` or `_reasons`;
 *   - an enum file whose name ends in `-code`, `-codes`, `-reason` or
 *     `-reasons` (`enums/error-code.json`, `enums/offer-reason.json`);
 *   - a schema that a code position references with `$ref`.
 *
 * Its values are the string `enum` and `const` values of the position's
 * schema and of every subschema that still describes the same value: `items`,
 * `allOf`/`anyOf`/`oneOf`, `if`/`then`/`else`, `not` and `contains`, followed
 * through `$ref`. A nested `properties` map starts new positions. Values listed
 * in `x-deprecated-enum-values` and schemas marked `deprecated: true` are
 * skipped: they leave with their deprecation.
 *
 * Rule:
 *
 *   code-casing   a code value doesn't match ^[A-Z][A-Z0-9_]*$.
 *
 * The baseline is empty, so a new code that isn't UPPER_SNAKE_CASE fails.
 */

'use strict';

const path = require('node:path');
const {
  SCHEMA_ARRAY_KEYS,
  isSchema,
  loadSchemaTree,
  resolveRef,
  runCli,
  walkSchema,
  escapePointerToken,
} = require('./schema-convention-lint.cjs');

const DEFAULT_BASELINE_PATH = path.join(__dirname, 'lint-code-values-baseline.json');

const CODE_PROPERTY = /^(code|codes|reason|reasons|error)$|_(code|codes|reason|reasons)$/;
const CODE_ENUM_FILE = /^enums\/[^/]+-(code|codes|reason|reasons)\.json$/;
const UPPER_SNAKE = /^[A-Z][A-Z0-9_]*$/;

// Keywords whose subschemas describe the same value as their parent.
const SAME_VALUE_SINGLE_KEYS = ['items', 'if', 'then', 'else', 'not', 'contains'];

function isCodeProperty(name) {
  return CODE_PROPERTY.test(name);
}

/** Every code position as { document, node, pointer }, each listed once. */
function collectCodePositions(tree) {
  const starts = [];
  for (const document of tree.documents) {
    if (CODE_ENUM_FILE.test(document.relativePath) && isSchema(document.schema)) {
      starts.push({ document, node: document.schema, pointer: '' });
    }
    for (const { node, pointer } of walkSchema(document.schema)) {
      for (const key of ['properties', 'patternProperties']) {
        if (!isSchema(node[key])) continue;
        for (const [name, child] of Object.entries(node[key])) {
          if (isCodeProperty(name) && isSchema(child)) {
            starts.push({ document, node: child, pointer: `${pointer}/${key}/${escapePointerToken(name)}` });
          }
        }
      }
    }
  }
  return starts;
}

/** The value sites a code position reaches, keyed by `<file>#<pointer>`. */
function collectValueSites(tree) {
  const sites = new Map();
  const visit = (document, node, pointer, deprecated) => {
    if (!isSchema(node)) return;
    const key = `${document.relativePath}#${pointer}`;
    if (sites.has(key)) return;
    const isDeprecated = deprecated || node.deprecated === true;
    const skipped = new Set(Array.isArray(node['x-deprecated-enum-values']) ? node['x-deprecated-enum-values'] : []);
    const values = [];
    if (!isDeprecated) {
      if (Array.isArray(node.enum)) {
        for (const value of node.enum) if (typeof value === 'string' && !skipped.has(value)) values.push(['enum', value]);
      }
      if (typeof node.const === 'string' && !skipped.has(node.const)) values.push(['const', node.const]);
    }
    sites.set(key, values);
    if (typeof node.$ref === 'string') {
      const target = resolveRef(node.$ref, document, tree);
      if (target) visit(target.document, target.node, target.fragment.replace(/^#/, ''), isDeprecated);
    }
    for (const child of SAME_VALUE_SINGLE_KEYS) {
      if (isSchema(node[child])) visit(document, node[child], `${pointer}/${child}`, isDeprecated);
    }
    for (const child of [...SCHEMA_ARRAY_KEYS]) {
      if (!Array.isArray(node[child])) continue;
      node[child].forEach((entry, index) => visit(document, entry, `${pointer}/${child}/${index}`, isDeprecated));
    }
  };
  for (const { document, node, pointer } of collectCodePositions(tree)) visit(document, node, pointer, false);
  return sites;
}

function lintCodeValues({ schemasDir } = {}) {
  const tree = loadSchemaTree(schemasDir);
  const errors = tree.parseErrors.map((error) => `schema parse error: ${error}`);
  const sites = collectValueSites(tree);
  const findings = [];
  let valueCount = 0;
  let siteCount = 0;
  for (const [site, values] of sites) {
    if (values.length) siteCount += 1;
    for (const [keyword, value] of values) {
      valueCount += 1;
      if (UPPER_SNAKE.test(value)) continue;
      findings.push({
        rule: 'code-casing',
        site: `${site}/${keyword} (${value})`,
        message: `code \`${value}\` is not UPPER_SNAKE_CASE`,
      });
    }
  }
  return {
    findings: findings.sort((a, b) => a.site.localeCompare(b.site, 'en')),
    errors,
    report: [`${siteCount} code value sites, ${valueCount} live values`],
  };
}

module.exports = { DEFAULT_BASELINE_PATH, collectValueSites, isCodeProperty, lintCodeValues };

if (require.main === module) {
  process.exitCode = runCli({
    name: 'code-value lint',
    defaultBaselinePath: DEFAULT_BASELINE_PATH,
    baselineComment: 'Error, reason and outcome codes that are not UPPER_SNAKE_CASE (scripts/lint-code-values.cjs, #8885). Empty: a new code that is not UPPER_SNAKE_CASE fails.',
    lint: lintCodeValues,
  });
}
