#!/usr/bin/env node
/**
 * Description enum-list lint: a description does not restate an enum's values.
 *
 * A description that names the values of an enum is a hand copy of that enum:
 * it drifts when a value is added, renamed or removed. The enum is the one
 * list; per-value meaning belongs in its `enumDescriptions` (or `enumMetadata`,
 * or a value schema's description), where every reader of the value finds it.
 *
 * Rule (a new finding fails):
 *
 *   description-enum-values  a `description` names three or more values of an
 *                            enum it is about: the subschema's own `enum`, the
 *                            enum a `$ref` (directly, through a one-member
 *                            `allOf`, or through `items`) points at, or an enum
 *                            file the text names (`enums/<name>.json`,
 *                            `<name>.json`, or a hyphenated `<name>`).
 *
 * A value counts when it appears as a whole token: not inside a longer
 * identifier, path or word. Values shorter than three characters and
 * non-string values are not counted.
 */

'use strict';

const path = require('node:path');
const { isSchema, loadSchemaTree, resolveRef, runCli, walkSchema } = require('./schema-convention-lint.cjs');

const DEFAULT_BASELINE_PATH = path.join(__dirname, 'lint-description-enum-lists-baseline.json');
const MIN_VALUES = 3;

/** The string values of an enum schema, or null. */
function enumValues(node) {
  if (!isSchema(node) || !Array.isArray(node.enum)) return null;
  const values = node.enum.filter((value) => typeof value === 'string');
  return values.length > 0 ? values : null;
}

/** The enums a subschema is about: its own, or the one its reference names. */
function ownEnums(node, document, tree) {
  const found = [];
  const add = (values, source) => values && found.push({ values, source });
  const follow = (schema, from) => {
    if (!isSchema(schema)) return;
    add(enumValues(schema), null);
    const ref = schema.$ref ?? (Array.isArray(schema.allOf) && schema.allOf.length === 1 ? schema.allOf[0]?.$ref : undefined);
    if (typeof ref === 'string') {
      const target = resolveRef(ref, from, tree);
      if (target) add(enumValues(target.node), `${target.document.relativePath}${target.fragment || ''}`);
    }
  };
  follow(node, document);
  if (isSchema(node.items)) follow(node.items, document);
  return found;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Enum files a description names by path or by hyphenated base name. */
function namedEnums(description, enumsByBase) {
  const found = [];
  for (const token of new Set(description.match(/[A-Za-z0-9_-]+/g) ?? [])) {
    const entry = enumsByBase.get(token);
    if (!entry) continue;
    const { relativePath, values, base, byName } = entry;
    if (description.includes(relativePath) || description.includes(`${base}.json`) || (byName && byName.test(description))) {
      found.push({ values, source: relativePath });
    }
  }
  return found;
}

const valuePatterns = new Map();

/** The values a description names as whole tokens; each pattern is compiled once. */
function namedValues(description, values) {
  return values.filter((value) => {
    if (value.length < 3 || !description.includes(value)) return false;
    let pattern = valuePatterns.get(value);
    if (!pattern) {
      pattern = new RegExp(`(?<![A-Za-z0-9_./-])${escapeRegExp(value)}(?![A-Za-z0-9_/-])`);
      valuePatterns.set(value, pattern);
    }
    return pattern.test(description);
  });
}

function lint({ schemasDir }) {
  const tree = loadSchemaTree(schemasDir);
  const enumsByBase = new Map();
  for (const document of tree.documents) {
    const values = enumValues(document.schema);
    if (values && document.relativePath.startsWith('enums/')) {
      const base = path.posix.basename(document.relativePath, '.json');
      const byName = base.includes('-') ? new RegExp(`(?<![A-Za-z0-9_/.-])${escapeRegExp(base)}(?![A-Za-z0-9_-])`) : null;
      enumsByBase.set(base, { relativePath: document.relativePath, values, base, byName });
    }
  }
  const findings = [];
  for (const document of tree.documents) {
    for (const { node, pointer } of walkSchema(document.schema)) {
      if (typeof node.description !== 'string') continue;
      const site = `${document.relativePath}#${pointer}`;
      const seen = new Set();
      for (const { values, source } of [...ownEnums(node, document, tree), ...namedEnums(node.description, enumsByBase)]) {
        const key = `${source ?? 'own'}:${values.join(',')}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const named = namedValues(node.description, values);
        if (named.length < MIN_VALUES) continue;
        findings.push({
          rule: 'description-enum-values',
          site,
          message: `names ${named.length} values of ${source ?? 'its own enum'} (${named.join(', ')}); point at the enum, and keep per-value meaning in its value descriptions`,
        });
        break;
      }
    }
  }
  return { findings, errors: tree.parseErrors };
}

if (require.main === module) {
  process.exitCode = runCli({
    name: 'lint-description-enum-lists',
    defaultBaselinePath: DEFAULT_BASELINE_PATH,
    baselineComment: 'Descriptions that restate an enum\'s values. Shrink-only: fix the description, never add an entry.',
    lint,
  });
}

module.exports = { lint };
