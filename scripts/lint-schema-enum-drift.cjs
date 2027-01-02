#!/usr/bin/env node
/**
 * Detect inline enum definitions in schema files that have drifted from
 * canonical enum files in enums/.
 *
 * Why this lint exists
 * --------------------
 * When a schema defines an inline `"enum": [...]` whose values overlap with a
 * canonical enum file, the inline copy can silently drift as the canonical
 * evolves (values added or removed). The brand.json property-type drift
 * (#6330 / PR #6334) is the motivating example: `linear_tv` and
 * `ai_assistant` were added to `enums/property-type.json` but the inline copy
 * in `brand.json` was missed, causing validation to reject valid documents.
 *
 * Rules
 * -----
 *   subset_drift  — inline values are a strict subset of a canonical enum,
 *                    missing values that were likely added later.
 *                    EXIT CODE 1 — this is a real drift bug.
 *
 * Enums under `if` and `not` are conditions, not declarations: they name the
 * values a branch applies to, so they are narrower on purpose and the lint
 * skips them.
 *
 * Informational (does not fail the lint):
 *   exact_match   — inline values are identical to a canonical enum.
 *                    Printed with --verbose. Candidate for $ref migration.
 *
 * Declared subsets
 * ----------------
 * An inline enum that is narrower on purpose (a state-machine constraint, a
 * conditional restriction) says so in the schema with `x-subset-of`, naming
 * the enum it selects from. The lint skips it, and
 * scripts/lint-schema-vocabularies.cjs checks that its values are values of
 * that enum. There is no allowlist.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SCHEMA_DIR = path.join(ROOT, 'static', 'schemas', 'source');
const ENUM_DIR = path.join(SCHEMA_DIR, 'enums');


function loadCanonicalEnums() {
  const enums = new Map();
  if (!fs.existsSync(ENUM_DIR)) return enums;
  for (const file of fs.readdirSync(ENUM_DIR)) {
    if (!file.endsWith('.json')) continue;
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(ENUM_DIR, file), 'utf8'));
      if (Array.isArray(doc.enum)) {
        enums.set(file, { values: new Set(doc.enum), sorted: [...doc.enum].sort() });
      }
    } catch { /* skip malformed */ }
  }
  return enums;
}

// Keywords whose value maps names to subschemas, so a key inside one is a
// property or definition name, never a keyword such as `if` or `not`.
const SCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', 'definitions', '$defs', 'dependencies', 'dependentSchemas']);
const CONDITION_KEYS = new Set(['if', 'not']);

function walkSchemaEnums(obj, currentPath, results, isSchemaMap = false) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    obj.forEach((item, i) => walkSchemaEnums(item, `${currentPath}/${i}`, results));
    return;
  }
  if (!isSchemaMap && Array.isArray(obj.enum) && obj.enum.length >= 2 && obj.enum.every(v => typeof v === 'string')) {
    results.push({ path: currentPath, values: new Set(obj.enum), sorted: [...obj.enum].sort(), subsetOf: obj['x-subset-of'] });
  }
  for (const [key, val] of Object.entries(obj)) {
    if (key === '$ref') continue;
    if (!isSchemaMap && CONDITION_KEYS.has(key)) continue;
    walkSchemaEnums(val, `${currentPath}/${key}`, results, !isSchemaMap && SCHEMA_MAP_KEYS.has(key));
  }
}

function declaredSubsetOf(inline, enumFile) {
  const spec = inline.subsetOf;
  const id = typeof spec === 'string' ? spec : spec && spec.enum;
  return id === `/schemas/enums/${enumFile}`;
}

function findBestMatch(inline, canonicals) {
  let best = null;
  let bestScore = 0;
  for (const [enumFile, canonical] of canonicals) {
    const overlap = [...inline.values].filter(v => canonical.values.has(v));
    const score = overlap.length / Math.max(inline.values.size, canonical.values.size);
    if (score >= 0.7 && score > bestScore) {
      bestScore = score;
      best = { enumFile, canonical, score };
    }
  }
  return best;
}

function lint(schemaDir = SCHEMA_DIR) {
  const canonicals = loadCanonicalEnums();
  const driftViolations = [];
  const exactMatches = [];

  function processFile(absPath) {
    const relFile = path.relative(schemaDir, absPath);
    if (relFile.startsWith('enums/') || relFile.startsWith('enums\\')) return;

    let doc;
    try { doc = JSON.parse(fs.readFileSync(absPath, 'utf8')); } catch { return; }

    const inlineEnums = [];
    walkSchemaEnums(doc, '', inlineEnums);

    for (const inline of inlineEnums) {
      const match = findBestMatch(inline, canonicals);
      if (!match) continue;
      if (declaredSubsetOf(inline, match.enumFile)) continue;

      const missing = [...match.canonical.values].filter(v => !inline.values.has(v));
      const extra = [...inline.values].filter(v => !match.canonical.values.has(v));

      if (missing.length === 0 && extra.length === 0) {
        exactMatches.push({
          file: relFile,
          path: inline.path,
          canonicalEnum: match.enumFile,
        });
      } else if (extra.length === 0 && missing.length > 0) {
        driftViolations.push({
          file: relFile,
          path: inline.path,
          canonicalEnum: match.enumFile,
          missing: missing.sort(),
        });
      }
    }
  }

  function walkDir(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkDir(full);
      else if (entry.name.endsWith('.json') && entry.name !== 'index.json') processFile(full);
    }
  }

  walkDir(schemaDir);
  return { driftViolations, exactMatches };
}

if (require.main === module) {
  const verbose = process.argv.includes('--verbose');
  const { driftViolations, exactMatches } = lint();

  if (verbose && exactMatches.length > 0) {
    console.log(`ℹ ${exactMatches.length} inline enum(s) are exact matches — candidates for $ref migration:\n`);
    for (const m of exactMatches) {
      console.log(`  ${m.file}${m.path} → enums/${m.canonicalEnum}`);
    }
    console.log();
  }

  if (driftViolations.length === 0) {
    console.log(`✓ schema inline-enum drift lint: no drift violations${exactMatches.length ? ` (${exactMatches.length} exact-match $ref candidates)` : ''}`);
    process.exit(0);
  }

  console.error(`✗ schema inline-enum drift lint: ${driftViolations.length} drift violation(s)\n`);
  for (const v of driftViolations) {
    console.error(`  ${v.file}${v.path}`);
    console.error(`    canonical: enums/${v.canonicalEnum}`);
    console.error(`    missing from inline: ${v.missing.join(', ')}`);
    console.error();
  }
  process.exit(1);
}

module.exports = { lint, loadCanonicalEnums };
