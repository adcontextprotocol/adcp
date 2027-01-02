#!/usr/bin/env node
/**
 * Every 4.0 rename vector validates against its own release: the `.3.3.json`
 * instances against the registry's 3.3 bundle at `site_3_3`, and the
 * `.4.0.json` instances against the source schemas at `site_4_0`.
 * scripts/lint-v4-compatibility-registry.cjs checks that the two files are
 * one payload in two forms; this test checks that each form is valid where it
 * claims to be.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const yaml = require('js-yaml');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const ROOT = path.resolve(__dirname, '..');
const COMPLIANCE = path.join(ROOT, 'static/compliance/source');
const registry = yaml.load(fs.readFileSync(path.join(COMPLIANCE, 'universal/v4-compatibility.yaml'), 'utf8'));
const renames = registry.renames || [];

// Every schema under `dir`, keyed by its path relative to `dir`, compiled
// into one Ajv instance so cross-file references resolve.
function loadRelease(dir) {
  const ajv = new Ajv({ allErrors: true, strict: false, validateSchema: false });
  addFormats(ajv);
  const byRel = new Map();
  const walk = sub => {
    for (const entry of fs.readdirSync(path.join(dir, sub), { withFileTypes: true })) {
      const rel = sub ? `${sub}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!['bundled', 'mcp', 'async-response-refs'].includes(entry.name)) walk(rel);
        continue;
      }
      if (!entry.name.endsWith('.json')) continue;
      const schema = JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8'));
      if (!schema || typeof schema.$id !== 'string' || ajv.getSchema(schema.$id)) continue;
      ajv.addSchema(schema);
      byRel.set(rel, schema.$id);
    }
  };
  walk('');
  return {
    validator(site) {
      const [rel, pointer] = site.split('#');
      assert.ok(byRel.has(rel), `${rel} is not in ${path.relative(ROOT, dir)}`);
      return ajv.compile({ $ref: `${byRel.get(rel)}#${pointer}` });
    },
  };
}

test('the registry lists renames with a 3.3 bundle', () => {
  assert.ok(renames.length > 0);
  assert.ok(fs.existsSync(path.join(ROOT, 'dist/schemas', registry.rename_baseline)));
});

const release33 = renames.length ? loadRelease(path.join(ROOT, 'dist/schemas', registry.rename_baseline)) : null;
const release40 = renames.length ? loadRelease(path.join(ROOT, 'static/schemas/source')) : null;

for (const entry of renames) {
  test(`${entry.vector} validates in 3.3 and 4.0`, () => {
    const base = path.join(COMPLIANCE, 'test-vectors', entry.vector);
    for (const [release, file, site] of [
      [release33, `${base}.3.3.json`, entry.site_3_3],
      [release40, `${base}.4.0.json`, entry.site_4_0],
    ]) {
      const validate = release.validator(site);
      JSON.parse(fs.readFileSync(file, 'utf8')).forEach((instance, i) => {
        assert.ok(validate(instance), `${path.relative(ROOT, file)}[${i}] at ${site}: ${JSON.stringify(validate.errors)}`);
      });
    }
  });
}
