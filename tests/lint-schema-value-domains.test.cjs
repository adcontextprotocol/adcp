#!/usr/bin/env node

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { loadSchemaTree } = require('../scripts/schema-convention-lint.cjs');
const {
  collectSites,
  detectSources,
  fingerprint,
  lintSchemaValueDomains,
  matchesConcept,
} = require('../scripts/lint-schema-value-domains.cjs');

function ref(target) {
  return { $ref: `/schemas/${target}` };
}

const MONEY_INLINE = {
  type: 'object',
  properties: {
    amount: { type: 'number', minimum: 0 },
    currency: { type: 'string', pattern: '^[A-Z]{3}$' },
  },
  required: ['amount', 'currency'],
};

const DATE_RANGE = {
  type: 'object',
  properties: {
    start: { type: 'string', format: 'date' },
    end: { type: 'string', format: 'date' },
  },
  required: ['start', 'end'],
};

const TASK_SUBMITTED = {
  type: 'object',
  properties: {
    status: { type: 'string', const: 'submitted' },
    task_id: { type: 'string', minLength: 1 },
  },
  required: ['status', 'task_id'],
};

/**
 * A tree that passes: one money copy, two IDs, and one timestamp, each listed
 * as a source, and one named task envelope with no inline copies.
 */
function baseFixture() {
  return {
    files: {
      'core/task-submitted.json': TASK_SUBMITTED,
      'core/date-range.json': DATE_RANGE,
      'core/context.json': { type: 'object', additionalProperties: true },
      'core/ext.json': { type: 'object', additionalProperties: true },
      // Named ID schemas: each document root declares its ID, so an inline site
      // with the same entity and structure is a copy of it.
      'core/creative-id.json': { type: 'string', 'x-entity': 'creative' },
      'core/media-buy-id.json': { type: 'string', 'x-entity': 'media_buy' },
      'creative/creative.json': {
        type: 'object',
        properties: { creative_id: { type: 'string', 'x-entity': 'creative' } },
      },
      'media-buy/create.json': {
        type: 'object',
        properties: {
          media_buy_id: { type: 'string', 'x-entity': 'media_buy' },
          budget: MONEY_INLINE,
          created_at: { type: 'string', format: 'date-time' },
          task: ref('core/task-submitted.json'),
        },
      },
    },
    inventory: {
      value_domains: {
        money: 'Money.',
        envelope: 'Envelopes.',
        identity: 'IDs.',
        time: 'Time.',
      },
      concepts: [
        {
          id: 'money',
          value_domain: 'money',
          meaning: 'An amount in one currency.',
          kernel_type: 'to be named',
          match: { properties: ['amount', 'currency'] },
          sources: ['media-buy/create.json#/properties/budget'],
        },
        {
          id: 'task-submitted',
          value_domain: 'envelope',
          meaning: 'A task accepted to run asynchronously.',
          kernel_type: '/schemas/core/task-submitted.json',
          match: { properties: ['status', 'task_id'], const: { status: 'submitted' } },
          sources: [],
        },
        {
          id: 'record-id',
          value_domain: 'identity',
          meaning: 'The ID of a record.',
          kernel_type: 'to be named',
          match: { 'x-entity': '*' },
          sources: [
            'creative/creative.json#/properties/creative_id',
            'media-buy/create.json#/properties/media_buy_id',
          ],
        },
        {
          id: 'timestamp',
          value_domain: 'time',
          meaning: 'An instant.',
          kernel_type: 'to be named',
          match: { format: 'date-time' },
          sources: ['media-buy/create.json#/properties/created_at'],
        },
        {
          id: 'date-range',
          value_domain: 'time',
          meaning: 'A span between two calendar days.',
          kernel_type: '/schemas/core/date-range.json',
        },
        {
          id: 'context',
          value_domain: 'envelope',
          meaning: 'Caller data echoed back.',
          kernel_type: '/schemas/core/context.json',
        },
        {
          id: 'extension',
          value_domain: 'envelope',
          meaning: 'Implementation-specific fields.',
          kernel_type: '/schemas/core/ext.json',
        },
      ],
      homonyms: [],
      distinct_structures: [],
    },
    layers: {
      layers: [
        { name: 'enums', floor: true, paths: ['enums/'] },
        { name: 'core', paths: ['core/'] },
        { name: 'domains', paths: ['media-buy/', 'creative/'] },
      ],
      modules: {
        media_buy: { paths: ['media-buy/'], may_depend_on: [] },
        creative: { paths: ['creative/'], may_depend_on: [] },
      },
    },
    baseline: { entries: [] },
  };
}

function run(fixture) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-value-domains-'));
  try {
    for (const [relativePath, body] of Object.entries(fixture.files)) {
      const file = path.join(tmp, relativePath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ $id: `/schemas/${relativePath}`, ...body }));
    }
    return lintSchemaValueDomains({
      schemasDir: tmp,
      inventoryValue: fixture.inventory,
      layersValue: fixture.layers,
      baselineValue: fixture.baseline,
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function concept(fixture, id) {
  return fixture.inventory.concepts.find((entry) => entry.id === id);
}

function withChange(change) {
  const fixture = structuredClone(baseFixture());
  change(fixture);
  return fixture;
}

test('the base fixture passes', () => {
  const result = run(baseFixture());
  assert.equal(result.ok, true, result.errors.join('\n'));
});

test('the repository tree passes against its inventory and baseline', () => {
  const result = lintSchemaValueDomains();
  assert.equal(result.ok, true, result.errors.join('\n'));
  // #9122 replaced the inline timestamps and calendar dates (548 sources)
  // with core/timestamp.json and core/calendar-date.json; 683 remained. #8536
  // points the remaining copies at named schemas, and a named ID schema is the
  // declaration of its ID, so only inline copies of a declared ID or of a
  // concept's match rule remain: 30.
  assert.ok(result.sourceCount > 0, 'expected the lint to see the real inline sources');
});

const TWIN_FILES = {
  'enums/catalog-action.json': { type: 'string', enum: ['created', 'deleted'] },
  'enums/creative-action.json': { type: 'string', enum: ['created', 'deleted'] },
};

const TWIN_TYPES = ['/schemas/enums/catalog-action.json', '/schemas/enums/creative-action.json'];

const INLINE_TASK = {
  type: 'object',
  properties: { status: { type: 'string', const: 'submitted' }, task_id: { type: 'string' } },
};

const INLINE_TASK_SITE = 'creative/creative.json#/properties/task';

// Known-bad fixtures. Each one introduces exactly one fault, and the lint
// must report exactly that fault.
const KNOWN_BAD = [
  {
    name: 'a concept with two kernel types',
    change: (f) => { concept(f, 'money').kernel_type = ['/schemas/core/context.json', 'to be named']; },
    error: /money\): kernel_type must be exactly one schema \$id, or "to be named"/,
  },
  {
    name: 'two concepts that share one kernel type',
    change: (f) => { concept(f, 'extension').kernel_type = '/schemas/core/context.json'; },
    error: /kernel_type \/schemas\/core\/context\.json already represents context/,
  },
  {
    name: 'a kernel type that is no schema file',
    change: (f) => { concept(f, 'context').kernel_type = '/schemas/core/nowhere.json'; },
    error: /kernel_type \/schemas\/core\/nowhere\.json is no schema file/,
  },
  {
    name: 'a value domain the inventory does not define',
    change: (f) => { concept(f, 'timestamp').value_domain = 'calendar'; },
    error: /value_domain calendar is not one of/,
  },
  {
    name: 'a concept with no meaning',
    change: (f) => { concept(f, 'money').meaning = ' '; },
    error: /money\): state its meaning/,
  },
  {
    name: 'a match rule with two kinds',
    change: (f) => { concept(f, 'timestamp').match.property = 'created_at'; },
    error: /timestamp\): match must use exactly one of/,
  },
  {
    name: 'sources without a match rule',
    change: (f) => { concept(f, 'date-range').sources = []; },
    error: /date-range\): sources need a match rule that finds them/,
  },
  {
    name: 'a kernel type that reaches a domain schema through a shared file',
    change: (f) => {
      f.files['core/task-submitted.json'] = {
        ...TASK_SUBMITTED,
        properties: { ...TASK_SUBMITTED.properties, detail: ref('core/detail.json') },
      };
      f.files['core/detail.json'] = { type: 'object', properties: { buy: ref('media-buy/create.json') } };
    },
    error: /kernel type core\/task-submitted\.json \(task-submitted\) references media-buy\/create\.json, a media_buy schema/,
  },
  {
    name: 'a homonym without a reason',
    change: (f) => { f.inventory.homonyms.push({ name: 'creative_id', reason: ' ' }); },
    error: /homonyms\[0\] \(creative_id\): state the reason/,
  },
  {
    name: 'a source whose site was removed',
    change: (f) => { concept(f, 'task-submitted').sources.push(INLINE_TASK_SITE); },
    error: /stale source: creative\/creative\.json#\/properties\/task no longer declares task-submitted inline/,
  },
  {
    name: 'a source whose site now references a schema',
    change: (f) => {
      f.files['creative/creative.json'].properties.task = ref('core/task-submitted.json');
      concept(f, 'task-submitted').sources.push(INLINE_TASK_SITE);
    },
    error: /stale source: creative\/creative\.json#\/properties\/task no longer declares task-submitted inline/,
  },
  {
    name: 'an inline copy of a named kernel type with a weaker constraint',
    change: (f) => { f.files['creative/creative.json'].properties.task = INLINE_TASK; },
    error: /new inline task-submitted: creative\/creative\.json#\/properties\/task declares the concept inline; reference \/schemas\/core\/task-submitted\.json instead/,
  },
  {
    name: 'an inline copy of a named kernel type that adds a field',
    change: (f) => {
      f.files['creative/creative.json'].properties.task = {
        ...INLINE_TASK,
        properties: { ...INLINE_TASK.properties, replayed: { type: 'boolean' } },
      };
    },
    error: /new inline task-submitted: creative\/creative\.json#\/properties\/task declares the concept inline/,
  },
  {
    name: 'an inline copy of a concept whose kernel type is to be named',
    change: (f) => { f.files['creative/creative.json'].properties.updated_at = { type: 'string', format: 'date-time' }; },
    error: /new inline timestamp: creative\/creative\.json#\/properties\/updated_at declares the concept inline/,
  },
  {
    name: 'an inline ID the inventory does not list',
    change: (f) => { f.files['creative/creative.json'].properties.media_buy_id = { type: 'string', 'x-entity': 'media_buy' }; },
    error: /new inline record-id: creative\/creative\.json#\/properties\/media_buy_id declares the concept inline/,
  },
  {
    name: 'an inline structural twin of a kernel type',
    change: (f) => { f.files['creative/creative.json'].properties.flight = { ...DATE_RANGE, description: 'A copy.' }; },
    error: /new kernel-twin: creative\/creative\.json#\/properties\/flight = core\/date-range\.json/,
  },
  {
    name: 'a named structural twin of a kernel type',
    change: (f) => { f.files['core/flight-dates.json'] = { ...DATE_RANGE, title: 'Flight Dates' }; },
    error: /new kernel-twin: core\/flight-dates\.json# = core\/date-range\.json/,
  },
  {
    name: 'two named schemas with one structure',
    change: (f) => {
      f.files['enums/catalog-action.json'] = { type: 'string', enum: ['created', 'deleted'] };
      f.files['enums/creative-action.json'] = { type: 'string', enum: ['deleted', 'created'] };
    },
    error: /new named-twin: enums\/catalog-action\.json = enums\/creative-action\.json/,
  },
  {
    name: 'a distinct declaration without a reason',
    change: (f) => {
      Object.assign(f.files, TWIN_FILES);
      f.inventory.distinct_structures.push({ types: TWIN_TYPES, reason: '' });
    },
    error: /distinct_structures\[0\]: state the reason/,
  },
  {
    name: 'a distinct declaration whose schemas no longer share a structure',
    change: (f) => {
      Object.assign(f.files, TWIN_FILES);
      f.files['enums/creative-action.json'] = { type: 'string', enum: ['created', 'updated'] };
      f.inventory.distinct_structures.push({ types: TWIN_TYPES, reason: 'Applied to different records.' });
    },
    error: /stale distinct structure: enums\/catalog-action\.json, enums\/creative-action\.json no longer share exactly one structure/,
  },
  {
    name: 'a baseline entry listed twice',
    change: (f) => {
      Object.assign(f.files, TWIN_FILES);
      const entry = { check: 'named-twin', types: TWIN_TYPES.map((id) => id.replace('/schemas/', '')), verdict: 'merge', reason: 'One list.' };
      f.baseline.entries.push(entry, { ...entry });
    },
    error: /baseline entries\[1\] duplicates named-twin: enums\/catalog-action\.json = enums\/creative-action\.json/,
  },
  {
    name: 'a baseline entry whose twin no longer occurs',
    change: (f) => {
      f.baseline.entries.push({
        check: 'named-twin',
        types: ['enums/a.json', 'enums/b.json'],
        verdict: 'merge',
        reason: 'Fixed since.',
      });
    },
    error: /stale baseline entry: named-twin: enums\/a\.json = enums\/b\.json no longer occurs/,
  },
];

for (const { name, change, error } of KNOWN_BAD) {
  test(`fails on ${name}`, () => {
    const result = run(withChange(change));
    assert.equal(result.ok, false, `expected ${name} to fail`);
    assert.equal(result.errors.length, 1, result.errors.join('\n'));
    assert.match(result.errors[0], error);
  });
}

function twinBaselineEntry(overrides = {}) {
  return {
    check: 'named-twin',
    types: ['enums/catalog-action.json', 'enums/creative-action.json'],
    verdict: 'merge',
    reason: 'One list of sync item actions.',
    ...overrides,
  };
}

test('a baseline entry with a verdict and a reason suppresses its twin', () => {
  const result = run(withChange((f) => {
    Object.assign(f.files, TWIN_FILES);
    f.baseline.entries.push(twinBaselineEntry());
  }));
  assert.equal(result.ok, true, result.errors.join('\n'));
});

test('a baseline verdict outside the closed set fails', () => {
  const result = run(withChange((f) => {
    Object.assign(f.files, TWIN_FILES);
    f.baseline.entries.push(twinBaselineEntry({ verdict: 'accepted' }));
  }));
  assert.deepEqual(result.errors, ['baseline entries[0].verdict must be one of: replace, merge, alias']);
});

test('a baseline entry without a reason fails', () => {
  const result = run(withChange((f) => {
    Object.assign(f.files, TWIN_FILES);
    f.baseline.entries.push(twinBaselineEntry({ reason: '' }));
  }));
  assert.deepEqual(result.errors, ['baseline entries[0]: state the reason']);
});

test('a distinct declaration with a reason suppresses a named twin', () => {
  const result = run(withChange((f) => {
    Object.assign(f.files, TWIN_FILES);
    f.inventory.distinct_structures.push({
      types: TWIN_TYPES,
      reason: 'A receiver applies each to a different record.',
    });
  }));
  assert.equal(result.ok, true, result.errors.join('\n'));
});

test('a listed inline copy of a named kernel type passes', () => {
  const result = run(withChange((f) => {
    f.files['creative/creative.json'].properties.task = INLINE_TASK;
    concept(f, 'task-submitted').sources.push(INLINE_TASK_SITE);
  }));
  assert.equal(result.ok, true, result.errors.join('\n'));
});

test('a kernel type may reference shared schemas', () => {
  const result = run(withChange((f) => {
    f.files['core/task-submitted.json'] = {
      ...TASK_SUBMITTED,
      properties: { ...TASK_SUBMITTED.properties, context: ref('core/context.json') },
    };
  }));
  assert.equal(result.ok, true, result.errors.join('\n'));
});

test('detectSources keeps listed copies, places a new ID by its entity, and reports an unknown entity', () => {
  const fixture = baseFixture();
  fixture.inventory.concepts.push({
    id: 'other-id', value_domain: 'identity', meaning: 'Another ID.', kernel_type: 'to be named',
    match: { 'x-entity': '*' }, sources: [],
  });
  fixture.files['creative/creative.json'].properties.parent_id = { type: 'string', 'x-entity': 'creative' };
  fixture.files['creative/creative.json'].properties.audience_id = { type: 'string', 'x-entity': 'audience' };
  fixture.files['core/audience-id.json'] = { type: 'string', 'x-entity': 'audience' };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-value-domains-detect-'));
  try {
    for (const [relativePath, body] of Object.entries(fixture.files)) {
      const file = path.join(tmp, relativePath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(body));
    }
    const { sources, unplaced } = detectSources(fixture.inventory, loadSchemaTree(tmp));
    assert.deepEqual(sources.get('record-id'), [
      'creative/creative.json#/properties/creative_id',
      'creative/creative.json#/properties/parent_id',
      'media-buy/create.json#/properties/media_buy_id',
    ]);
    assert.deepEqual(sources.get('other-id'), []);
    assert.deepEqual(unplaced, ['creative/creative.json#/properties/audience_id']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a site that lacks one of the listed names is not the concept', () => {
  const result = run(withChange((f) => {
    f.files['creative/creative.json'].properties.task = {
      type: 'object',
      properties: { status: { type: 'string', const: 'submitted' } },
    };
  }));
  assert.equal(result.ok, true, result.errors.join('\n'));
});

test('a site whose const differs from the match rule is not the concept', () => {
  const result = run(withChange((f) => {
    f.files['creative/creative.json'].properties.task = {
      ...INLINE_TASK,
      properties: { ...INLINE_TASK.properties, status: { type: 'string', const: 'working' } },
    };
  }));
  assert.equal(result.ok, true, result.errors.join('\n'));
});

test('an exact rule matches only a copy that declares exactly the listed names', () => {
  const exactRule = (f) => { concept(f, 'task-submitted').match.exact = true; };
  const sameNames = run(withChange((f) => {
    exactRule(f);
    f.files['creative/creative.json'].properties.task = INLINE_TASK;
  }));
  assert.match(sameNames.errors.join('\n'), /new inline task-submitted: creative\/creative\.json#\/properties\/task/);
  const moreNames = run(withChange((f) => {
    exactRule(f);
    f.files['creative/creative.json'].properties.task = {
      ...INLINE_TASK,
      properties: { ...INLINE_TASK.properties, proposals: { type: 'array' } },
    };
  }));
  assert.equal(moreNames.ok, true, moreNames.errors.join('\n'));
});

test('the task-input-required rule does not match the request-proposals response root', () => {
  const inventory = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'schema-value-domains.json'), 'utf8'));
  const { match } = inventory.concepts.find((entry) => entry.id === 'task-input-required');
  const registry = loadSchemaTree(path.join(__dirname, '..', 'static', 'schemas', 'source'));
  const root = collectSites(registry)
    .find((site) => site.root && site.file === 'media-buy/request-proposals-response.json');
  assert.ok(root, 'expected the request-proposals response schema');
  assert.equal(matchesConcept(root, match), false);
  // #8547 moved `message` into core/protocol-envelope.json, so the root no longer
  // declares it. A response root that still declares it holds every name the rule
  // lists plus its own fields: only the exact rule keeps it out.
  const withMessage = { ...root, node: { ...root.node, properties: { ...root.node.properties, message: { type: 'string' } } } };
  assert.equal(matchesConcept(withMessage, match), false);
  assert.equal(matchesConcept(withMessage, { ...match, exact: false }), true, 'a presence rule would match it');
});

test('schemas that only reference another schema are aliases, not twins', () => {
  const result = run(withChange((f) => {
    f.files['media-buy/a-submitted.json'] = { allOf: [ref('core/task-submitted.json')] };
    f.files['media-buy/b-submitted.json'] = { allOf: [ref('core/task-submitted.json')] };
  }));
  assert.equal(result.ok, true, result.errors.join('\n'));
});

test('a schema that constrains only its type has no structural twins', () => {
  const result = run(withChange((f) => {
    f.files['creative/creative.json'].properties.notes = { type: 'object' };
    f.files['core/free-form.json'] = { type: 'object', additionalProperties: true };
  }));
  assert.equal(result.ok, true, result.errors.join('\n'));
});

function fingerprintOf(body, other = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-value-domains-fp-'));
  try {
    const files = { 'core/target.json': {}, 'media-buy/site.json': body, ...other };
    for (const [relativePath, schema] of Object.entries(files)) {
      const file = path.join(tmp, relativePath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(schema));
    }
    const registry = loadSchemaTree(tmp);
    return fingerprint(registry.byPath.get('media-buy/site.json').schema, 'media-buy/site.json', registry);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('fingerprints ignore annotations', () => {
  assert.equal(
    fingerprintOf({ type: 'string', title: 'A', description: 'B', examples: ['c'], 'x-entity': 'creative' }),
    fingerprintOf({ type: 'string' }),
  );
});

test('fingerprints ignore the order of set-valued keywords', () => {
  assert.equal(
    fingerprintOf({ type: 'object', required: ['a', 'b'], enum: [1, 2] }),
    fingerprintOf({ type: 'object', required: ['b', 'a'], enum: [2, 1] }),
  );
});

test('fingerprints treat additionalProperties: true as the default', () => {
  assert.equal(
    fingerprintOf({ type: 'object', additionalProperties: true }),
    fingerprintOf({ type: 'object' }),
  );
});

test('fingerprints resolve every spelling of a $ref to its file', () => {
  assert.equal(
    fingerprintOf({ $ref: '../core/target.json' }),
    fingerprintOf({ $ref: '/schemas/3.2.1/core/target.json' }),
  );
});

test('fingerprints keep constraints that differ', () => {
  assert.notEqual(
    fingerprintOf({ type: 'string', minLength: 1 }),
    fingerprintOf({ type: 'string' }),
  );
});

test('collectSites visits subschemas but not instance data', () => {
  const registry = { documents: [{ relativePath: 'core/a.json', schema: {
    properties: { a: { items: { type: 'string' } } },
    examples: [{ properties: { b: {} } }],
    default: { type: 'object' },
  } }] };
  assert.deepEqual(
    collectSites(registry).map((site) => site.pointer),
    ['', '/properties/a', '/properties/a/items'],
  );
});

test('a named ID schema declares its ID; only an inline copy of its structure is a copy', () => {
  // core/creative-id.json carries x-entity at its root: it is the type, not an
  // inline copy, and needs no listing. An inline site with the same entity and
  // the same constraints copies it; one with other constraints does not.
  const fixture = withChange((f) => {
    f.files['core/creative-id.json'] = { type: 'string', 'x-entity': 'creative', minLength: 1, maxLength: 255 };
    f.files['creative/creative.json'].properties.creative_id = { type: 'string', 'x-entity': 'creative', minLength: 1, maxLength: 255 };
    f.files['creative/creative.json'].properties.parent_id = { type: 'string', 'x-entity': 'creative', minLength: 1, maxLength: 255 };
    f.files['creative/creative.json'].properties.legacy_id = { type: 'string', 'x-entity': 'creative' };
  });
  const result = run(fixture);
  assert.deepEqual(result.errors, [
    'new inline record-id: creative/creative.json#/properties/parent_id declares the concept inline; reference an existing schema, or list the copy under the concept\'s sources (--update-sources)',
  ]);
});

test('twin detection keeps x-concept and x-entity: different values are distinct, equal or absent values are twins', () => {
  const pair = (a, b) => withChange((f) => {
    f.files['enums/acceptance-coverage.json'] = { type: 'string', enum: ['partial', 'complete'], ...a };
    f.files['enums/bucket-completeness.json'] = { type: 'string', enum: ['complete', 'partial'], ...b };
  });
  const twin = /new named-twin: enums\/acceptance-coverage\.json = enums\/bucket-completeness\.json/;
  assert.deepEqual(run(pair({ 'x-concept': 'acceptance-coverage' }, { 'x-concept': 'bucket-completeness' })).errors, []);
  assert.deepEqual(run(pair({ 'x-entity': 'creative' }, { 'x-entity': 'media_buy' })).errors, []);
  assert.match(run(pair({ 'x-concept': 'same' }, { 'x-concept': 'same' })).errors.join('\n'), twin);
  assert.match(run(pair({}, {})).errors.join('\n'), twin);
});

test('a reference concept matches its entity exactly: a format-id copy is caught, a local format id is not', () => {
  const fixture = withChange((f) => {
    f.files['core/format-id.json'] = {
      type: 'object',
      'x-entity': 'creative_format',
      properties: { agent_url: { type: 'string', format: 'uri' }, id: { $ref: '/schemas/core/format-local-id.json' } },
      required: ['agent_url', 'id'],
    };
    f.files['core/format-local-id.json'] = { type: 'string', 'x-entity': 'format_local_id', pattern: '^[a-zA-Z0-9_-]+$' };
    f.files['creative/creative.json'].properties.format_id = {
      type: 'object',
      'x-entity': 'creative_format',
      properties: { agent_url: { type: 'string', format: 'uri' }, id: { type: 'string' } },
    };
    f.files['creative/creative.json'].properties.format_ref = { $ref: '/schemas/core/format-local-id.json' };
    f.inventory.value_domains.reference = 'References.';
    f.inventory.concepts.push({
      id: 'format-reference', value_domain: 'reference', meaning: 'A format by agent and id.',
      kernel_type: '/schemas/core/format-id.json', match: { 'x-entity': 'creative_format' }, sources: [],
    });
  });
  const errors = run(fixture).errors;
  assert.deepEqual(errors.filter((e) => e.includes('format_id')), [
    'new inline format-reference: creative/creative.json#/properties/format_id declares the concept inline; reference /schemas/core/format-id.json instead',
  ]);
  assert.deepEqual(errors.filter((e) => e.includes('format-local-id') || e.includes('format_ref')), []);
});

