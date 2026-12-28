#!/usr/bin/env node
/**
 * Skill example validation.
 *
 * Agents copy the JSON examples in skills/**\/SKILL.md onto the wire, so each
 * one must be a valid payload for the schema it illustrates. Every ```json
 * block in a skill names that schema in its fence info string, relative to
 * the schema root:
 *
 *   ```json schema=media-buy/create-media-buy-request.json
 *
 * or opts out explicitly with `test=false` (the docs snippet convention) when
 * it is a fragment, pseudo-JSON with comments, or not a protocol payload.
 *
 * An annotated block must pass two checks:
 *   1. JSON Schema validation against the published schema
 *      (dist/schemas/latest), as tests/json-schema-validation.test.cjs does
 *      for docs examples.
 *   2. The unknown-field audit from scripts/docs-json-field-audit.cjs. Most
 *      request schemas are open at the wire level, so a stale field such as
 *      `granularity` validates; a skill example must not teach it.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { ensureBuiltSchemas } = require('../scripts/built-schemas.cjs');
const { createAjvInstance } = require('./json-schema-validation.test.cjs');
const { auditValue, loadSchemas } = require('../scripts/docs-json-field-audit.cjs');
const {
  RELEASED_3X_DIR,
  compileReleasedSchema,
  isRetiredTaskSchema,
  readReleasedSchema,
} = require('./helpers/released-3x-schemas.cjs');

const ROOT = path.resolve(__dirname, '..');
const SKILLS_DIR = path.join(ROOT, 'skills');
const SCHEMAS_DIR = path.join(ROOT, 'static', 'schemas', 'source');

// Examples known not to validate, whose fix needs a maintainer decision rather
// than a mechanical edit. Keyed by skill file, then by annotated schema. Each
// one must still fail: once it validates, the test fails until its entry is
// removed, so this list only shrinks.
const GOVERNANCE_STALE = 'the governance skill predates the current property-list, collection-list, content-standards and campaign-governance request shapes';
const KNOWN_STALE = {
  'skills/adcp-governance/SKILL.md': Object.fromEntries([
    'property/create-property-list-request.json',
    'property/update-property-list-request.json',
    'property/get-property-list-request.json',
    'property/delete-property-list-request.json',
    'collection/create-collection-list-request.json',
    'collection/update-collection-list-request.json',
    'collection/delete-collection-list-request.json',
    'content-standards/create-content-standards-request.json',
    'content-standards/update-content-standards-request.json',
    'content-standards/list-content-standards-request.json',
    'content-standards/calibrate-content-request.json',
    'content-standards/get-media-buy-artifacts-request.json',
    'content-standards/validate-content-delivery-request.json',
    'governance/sync-plans-request.json',
    'governance/check-governance-request.json',
    'governance/report-plan-outcome-request.json',
  ].map((schema) => [schema, GOVERNANCE_STALE])),
  'skills/adcp-brand/SKILL.md': {
    'brand/get-brand-identity-request.json': '`authorized` is a training-agent simulation flag, not a get_brand_identity request field',
  },
};

function knownStaleReason(file, schema) {
  return KNOWN_STALE[file]?.[schema];
}

function skillFiles(dir = SKILLS_DIR) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return skillFiles(full);
    return entry.name.endsWith('.md') ? [full] : [];
  }).sort();
}

/** Every ```json / ```jsonc fenced block, with its fence attributes. */
function extractJsonBlocks(file) {
  const content = fs.readFileSync(file, 'utf8');
  const blocks = [];
  const fence = /^```(json\w*)([^\n]*)\n([\s\S]*?)^```/gm;
  let match;
  while ((match = fence.exec(content)) !== null) {
    const attributes = {};
    for (const token of match[2].trim().split(/\s+/).filter(Boolean)) {
      const [key, value = ''] = token.split('=', 2);
      attributes[key] = value;
    }
    blocks.push({
      file: path.relative(ROOT, file),
      line: content.slice(0, match.index).split('\n').length,
      language: match[1],
      attributes,
      code: match[3],
    });
  }
  return blocks;
}

function schemaFileFor(schema) {
  const file = path.resolve(SCHEMAS_DIR, schema);
  if (!file.startsWith(SCHEMAS_DIR + path.sep) || !file.endsWith('.json') || !fs.existsSync(file)) {
    return null;
  }
  return file;
}

/**
 * The schemas the unknown-field audit reads: the source tree, plus the last
 * 3.x release for what only 3.x has, so examples of the tasks 4.0 removed
 * stay checked.
 */
function auditSchemas() {
  const schemas = loadSchemas();
  for (const entry of fs.readdirSync(RELEASED_3X_DIR, { recursive: true })) {
    const relative = String(entry).split(path.sep).join('/');
    const id = `/schemas/${relative}`;
    if (!relative.endsWith('.json') || relative.startsWith('bundled/') || relative.startsWith('mcp/') || schemas.has(id)) continue;
    const text = JSON.stringify(readReleasedSchema(id));
    schemas.set(id, JSON.parse(text.replaceAll('https://adcontextprotocol.org/schemas/3.3.7/', '/schemas/')));
  }
  return schemas;
}

function createChecker() {
  ensureBuiltSchemas();
  const ajv = createAjvInstance();
  const sourceSchemas = auditSchemas();
  const validators = new Map();

  async function validatorFor(schema) {
    if (!validators.has(schema)) {
      validators.set(schema, isRetiredTaskSchema(schema)
        ? compileReleasedSchema(`/schemas/${schema}`)
        : ajv.compileAsync({ $ref: `/schemas/${schema}` }));
    }
    return validators.get(schema);
  }

  /** Problems with `value` as an instance of `schema`; empty when it is valid. */
  return async function check(value, schema) {
    if (!schemaFileFor(schema) && !(isRetiredTaskSchema(schema) && sourceSchemas.has(`/schemas/${schema}`))) return [`schema=${schema} does not name a file under static/schemas/source`];
    const validate = await validatorFor(schema);
    const problems = [];
    if (!validate(value)) {
      for (const error of validate.errors) {
        problems.push(`${error.instancePath || '(root)'} ${error.message} ${JSON.stringify(error.params)}`);
      }
    }
    const findings = [];
    auditValue({ value, schema: sourceSchemas.get(`/schemas/${schema}`), schemas: sourceSchemas, jsonPath: '$', findings });
    for (const finding of findings) problems.push(`${finding.message} (not defined by ${schema})`);
    return problems;
  };
}

describe('skill JSON examples validate against their schemas', () => {
  let check;
  before(() => {
    check = createChecker();
  });

  it('the checker rejects the stale examples reported in #9418', async () => {
    // Shapes the media-buy skill taught before #9418: each validates against
    // its open request schema alone, so the unknown-field audit must catch it.
    assert.deepEqual(await check({
      media_buy_id: 'mb_abc123',
      granularity: 'daily',
      date_range: { start: '2024-01-01', end: '2024-01-31' },
    }, 'media-buy/get-media-buy-delivery-request.json'), [
      'Unknown field $.media_buy_id (not defined by media-buy/get-media-buy-delivery-request.json)',
      'Unknown field $.granularity (not defined by media-buy/get-media-buy-delivery-request.json)',
      'Unknown field $.date_range (not defined by media-buy/get-media-buy-delivery-request.json)',
    ]);

    const update = await check({
      idempotency_key: 'update-mb-abc123-2024-04-pause',
      account: { account_id: 'acct_acme' },
      media_buy_id: 'mb_abc123',
      updates: { budget_change: 5000, status: 'paused' },
    }, 'media-buy/update-media-buy-request.json');
    assert.ok(update.some((problem) => problem.startsWith('Unknown field $.updates')), update.join('\n'));

    const create = await check({
      brand: { domain: 'acme.com' },
      packages: [{ product_id: 'p', pricing_option_id: 'cpm', budget: 10000 }],
      start_time: 'asap',
      end_time: '2024-03-31T23:59:59Z',
    }, 'media-buy/create-media-buy-request.json');
    assert.ok(create.some((problem) => problem.includes('"missingProperty":"account"')), create.join('\n'));
    assert.ok(create.some((problem) => problem.includes('"missingProperty":"idempotency_key"')), create.join('\n'));
  });

  for (const file of skillFiles()) {
    const blocks = extractJsonBlocks(file);
    if (blocks.length === 0) continue;

    describe(path.relative(ROOT, file), () => {
      for (const block of blocks) {
        const where = `${block.file}:${block.line}`;

        if (block.attributes.test === 'false') continue;

        const stale = knownStaleReason(block.file, block.attributes.schema);

        it(`${where} ${block.attributes.schema || '(unannotated)'}${stale ? ' (known stale)' : ''}`, async () => {
          assert.ok(
            block.attributes.schema,
            `${where}: annotate the fence with schema=<path under static/schemas/source> ` +
              '(for example ```json schema=media-buy/get-media-buys-request.json), ' +
              'or mark a fragment or non-payload block test=false'
          );
          let value;
          try {
            value = JSON.parse(block.code);
          } catch (error) {
            assert.fail(`${where}: not valid JSON (${error.message})`);
          }
          const problems = await check(value, block.attributes.schema);
          if (stale) {
            assert.ok(
              problems.length > 0,
              `${where} now validates against ${block.attributes.schema}; remove its KNOWN_STALE entry`
            );
            return;
          }
          if (problems.length > 0) {
            assert.fail(`${where} does not match ${block.attributes.schema}:\n  ${problems.join('\n  ')}`);
          }
        });
      }
    });
  }
});
