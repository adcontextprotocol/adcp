'use strict';

// Drives scripts/docs-schema-examples.cjs through its CLI against a fixture
// docs tree and schema tree. Each failing vector breaks one rule.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'docs-schema-examples.cjs');
const SCHEMA_URI = 'https://adcontextprotocol.org/schemas/v3/demo/thing.json';
const EXAMPLE = { thing_id: 'thing_1', tags: ['red', 'blue'], size: { width: 300, height: 250 } };
const RENDERED = [
  '{',
  `  "$schema": "${SCHEMA_URI}",`,
  '  "thing_id": "thing_1",',
  '  "tags": ["red", "blue"],',
  '  "size": {',
  '    "width": 300,',
  '    "height": 250',
  '  }',
  '}',
].join('\n');

function fixture(t, page) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-schema-examples-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'schemas', 'demo'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'schemas', 'demo', 'thing.json'),
    JSON.stringify({ $id: '/schemas/demo/thing.json', type: 'object', examples: [EXAMPLE] }, null, 2),
  );
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, 'docs', 'page.mdx'), page);
  return dir;
}

function run(dir, ...flags) {
  const result = spawnSync(
    process.execPath,
    [SCRIPT, ...flags, '--docs-dir', path.join(dir, 'docs'), '--schemas-dir', path.join(dir, 'schemas')],
    { encoding: 'utf8' },
  );
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function page(dir) {
  return fs.readFileSync(path.join(dir, 'docs', 'page.mdx'), 'utf8');
}

const bound = (body, indent = '') =>
  [
    `${indent}{/* schema-example: #/examples/0 */}`,
    `${indent}\`\`\`json Request`,
    ...body.split('\n').map((line) => `${indent}${line}`),
    `${indent}\`\`\``,
    '',
  ].join('\n');

test('a bound block that equals its schema example passes', (t) => {
  const dir = fixture(t, `# Page\n\n${bound(RENDERED)}`);
  const result = run(dir, '--check');
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /OK: 1 docs blocks render from schema examples/);
});

test('a stale bound block fails the check and a rewrite renders the example', (t) => {
  const stale = RENDERED.replace('"thing_1"', '"thing_old"');
  const dir = fixture(t, `# Page\n\n${bound(stale)}`);

  const check = run(dir, '--check');
  assert.equal(check.status, 1);
  assert.match(check.output, /page\.mdx:4: stale; the block differs from #\/examples\/0/);
  assert.equal(page(dir), `# Page\n\n${bound(stale)}`, '--check must not write');

  const write = run(dir);
  assert.equal(write.status, 0, write.output);
  assert.equal(page(dir), `# Page\n\n${bound(RENDERED)}`);
  assert.equal(run(dir, '--check').status, 0);
});

test('a rewrite keeps the fence indentation of a block inside a list', (t) => {
  const stale = RENDERED.replace('300', '320');
  const dir = fixture(t, `1. Send it:\n\n${bound(stale, '   ')}`);
  assert.equal(run(dir).status, 0);
  assert.equal(page(dir), `1. Send it:\n\n${bound(RENDERED, '   ')}`);
});

test('a marker that is not directly above a json fence fails', (t) => {
  const dir = fixture(t, `{/* schema-example: #/examples/0 */}\n\nSome prose.\n\n\`\`\`json\n${RENDERED}\n\`\`\`\n`);
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:1: schema-example marker is not directly above a json fence/);
});

test('a bound block without a $schema that names a schema fails', (t) => {
  const body = RENDERED.replace(SCHEMA_URI, 'https://adcontextprotocol.org/schemas/v3/demo/missing.json');
  const dir = fixture(t, bound(body));
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:2: a schema-example block needs a "\$schema" that names a schema/);
});

test('a pointer that names no example fails', (t) => {
  const dir = fixture(t, bound(RENDERED).replace('#/examples/0', '#/examples/1'));
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:2: #\/examples\/1 is not an example of demo\/thing\.json/);
});

test('a payload block with a $schema and no marker fails', (t) => {
  const dir = fixture(t, `\`\`\`json\n${RENDERED.replace('"thing_1"', '"thing_2"')}\n\`\`\`\n`);
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:1: a payload block with a "\$schema" must come from that schema's examples/);
});

test('an unbound block that copies a schema example fails', (t) => {
  const dir = fixture(t, `\`\`\`json\n${JSON.stringify(EXAMPLE, null, 2)}\n\`\`\`\n`);
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:1: the block copies demo\/thing\.json#\/examples\/0/);
});

test('illustrative blocks and blocks without a schema pass', (t) => {
  const illustrative = RENDERED.replace('"thing_1"', '"..."');
  const plain = JSON.stringify({ thing_id: 'thing_9' }, null, 2);
  const dir = fixture(t, `\`\`\`json\n${illustrative}\n\`\`\`\n\n\`\`\`json\n${plain}\n\`\`\`\n`);
  const result = run(dir, '--check');
  assert.equal(result.status, 0, result.output);
});

// Value tables: a marker above a markdown table renders its rows from a
// schema value list. Each failing vector breaks one rule.

const COLOR = {
  $id: '/schemas/demo/color.json',
  type: 'string',
  enum: ['red', 'green', 'blue', 'black'],
  enumDescriptions: {
    red: 'Warm. Stops traffic.',
    green: 'Go.',
    blue: 'Cold | calm, as in `{ "sky": true }` and {braces}.',
    black: 'No light.',
  },
};
const SIZE = {
  $id: '/schemas/demo/size.json',
  oneOf: [
    { const: 'small', description: 'Fits a pocket.' },
    { const: 'medium', description: 'Fits a bag.' },
    { const: 'large', description: 'Fits a car.' },
    { const: 'huge', description: 'Fits nowhere.' },
  ],
};
const COLOR_ROWS = [
  '| `red` | Warm. Stops traffic. |',
  '| `green` | Go. |',
  '| `blue` | Cold \\| calm, as in `{ "sky": true }` and \\{braces\\}. |',
  '| `black` | No light. |',
];

function tableFixture(t, page, file = 'page.mdx') {
  const dir = fixture(t, '# Empty\n');
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'color.json'), JSON.stringify(COLOR, null, 2));
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'size.json'), JSON.stringify(SIZE, null, 2));
  fs.mkdirSync(path.dirname(path.join(dir, 'docs', file)), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', file), page);
  return dir;
}

const table = (marker, header, rows) =>
  [...(marker ? [marker] : []), header, '|---|---|', ...rows, ''].join('\n');

test('a schema-values table renders each value with its schema description', (t) => {
  const stale = table('{/* schema-values: demo/color.json */}', '| Color | Meaning |', ['| `red` | Warm. |']);
  const dir = tableFixture(t, stale);

  const check = run(dir, '--check');
  assert.equal(check.status, 1);
  assert.match(check.output, /page\.mdx:2: stale; the table differs from demo\/color\.json/);
  assert.equal(page(dir), stale, '--check must not write');

  assert.equal(run(dir).status, 0);
  assert.equal(page(dir), table('{/* schema-values: demo/color.json */}', '| Color | Meaning |', COLOR_ROWS));
  const result = run(dir, '--check');
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /and 1 tables from schema value lists/);
});

test('a schema-values table takes const branches and their descriptions', (t) => {
  const dir = tableFixture(t, table('{/* schema-values: demo/size.json#/oneOf */}', '| Size | Meaning |', []));
  assert.equal(run(dir).status, 0);
  assert.match(page(dir), /\| `small` \| Fits a pocket\. \|\n\| `medium` \| Fits a bag\. \|/);
});

test('a value without a schema description fails a schema-values table', (t) => {
  const dir = tableFixture(t, table('{/* schema-values: demo/color.json */}', '| Color | Meaning |', COLOR_ROWS));
  const schema = path.join(dir, 'schemas', 'demo', 'color.json');
  const undescribed = { ...COLOR, enumDescriptions: { ...COLOR.enumDescriptions } };
  delete undescribed.enumDescriptions.green;
  fs.writeFileSync(schema, JSON.stringify(undescribed, null, 2));
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:2: `green` has no description in demo\/color\.json/);
});

test('page columns keep their cells and follow the schema order', (t) => {
  const rows = ['| `blue` | x | sky |', '| `red` | x | fire |', '| `black` | x | night |', '| `green` | x | grass |'];
  const dir = tableFixture(t, table('{/* schema-values: demo/color.json */}', '| Color | Meaning | Seen in |', rows));
  assert.equal(run(dir).status, 0);
  assert.equal(
    page(dir),
    table('{/* schema-values: demo/color.json */}', '| Color | Meaning | Seen in |', [
      '| `red` | Warm. Stops traffic. | fire |',
      '| `green` | Go. | grass |',
      '| `blue` | Cold \\| calm, as in `{ "sky": true }` and \\{braces\\}. | sky |',
      '| `black` | No light. | night |',
    ]),
  );
});

test('a table with page columns fails when a value has no row', (t) => {
  const rows = ['| `red` | fire |', '| `green` | grass |', '| `blue` | sky |'];
  const dir = tableFixture(t, table('{/* schema-keys: demo/color.json */}', '| Color | Seen in |', rows));
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:2: no row for `black` of demo\/color\.json/);
});

test('a row for a value the list lacks fails', (t) => {
  const rows = ['| `red` | fire |', '| `green` | grass |', '| `blue` | sky |', '| `black` | night |', '| `pink` | candy |'];
  const dir = tableFixture(t, table('{/* schema-keys: demo/color.json */}', '| Color | Seen in |', rows));
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:2: `pink` is not a value of demo\/color\.json/);
});

test('a first cell that holds more than one value fails', (t) => {
  const rows = ['| `red` / `green` | warm or go |', '| `blue` | sky |', '| `black` | night |'];
  const dir = tableFixture(t, table('{/* schema-keys: demo/color.json */}', '| Color | Seen in |', rows));
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:2: each row's first cell is one value in backticks; found "`red` \/ `green`"/);
});

test('a table marker that is not directly above a table fails', (t) => {
  const dir = tableFixture(t, `{/* schema-values: demo/color.json */}\n\nSome prose.\n\n${table(null, '| Color | Meaning |', COLOR_ROWS)}`);
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:1: schema-values marker is not directly above a table/);
});

test('a table marker that names no value list fails', (t) => {
  const dir = tableFixture(t, table('{/* schema-values: demo/thing.json#/examples */}', '| Color | Meaning |', COLOR_ROWS));
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:2: demo\/thing\.json#\/examples names neither an enum, a list of const branches, nor an object with properties/);
});

test('an unbound table that restates a schema list fails', (t) => {
  const dir = tableFixture(t, table(null, '| Color | Meaning |', COLOR_ROWS.slice(0, 4)));
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:1: the table restates demo\/color\.json; render it with \{\/\* schema-values: demo\/color\.json \*\/\}/);
});

test('subsets, tables in code fences, past-release pages and generated pages are not restatements', (t) => {
  const subset = table(null, '| Tone | Meaning |', ['| `one` | a |', '| `two` | b |', '| `three` | c |', '| `four` | d |']);
  const fenced = `\`\`\`markdown\n${table(null, '| Color | Meaning |', COLOR_ROWS)}\`\`\`\n`;
  const dir = tableFixture(t, `${subset}\n${fenced}`);
  const tone = { $id: '/schemas/demo/tone.json', type: 'string', enum: ['one', 'two', 'three', 'four', 'five', 'six'] };
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'tone.json'), JSON.stringify(tone, null, 2));
  fs.mkdirSync(path.join(dir, 'docs', 'reference'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs', 'reference', 'migration'), { recursive: true });
  for (const name of ['whats-new-in-1-0.mdx', 'release-notes.mdx', 'migration/prerelease-upgrades.mdx', 'migration/1-0-to-1-1.mdx']) {
    fs.writeFileSync(path.join(dir, 'docs', 'reference', name), table(null, '| Color | Meaning |', COLOR_ROWS));
  }
  fs.writeFileSync(
    path.join(dir, 'docs', 'generated.mdx'),
    `{/* This file is generated by scripts/make-colors.mjs. */}\n\n${table(null, '| Color | Meaning |', COLOR_ROWS)}`,
  );
  const result = run(dir, '--check');
  assert.equal(result.status, 0, result.output);
});

test('a table marker on a page that records a past release fails', (t) => {
  const bound = table('{/* schema-values: demo/color.json */}', '| Color | Meaning |', COLOR_ROWS);
  const dir = tableFixture(t, bound, 'reference/migration/1-0-to-1-1.mdx');
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /1-0-to-1-1\.mdx:2: the page records a past release; its tables describe that version, so remove the schema-values marker/);
});

test('a schema-values table takes the discriminator of object branches', (t) => {
  const dir = tableFixture(t, table('{/* schema-values: demo/shape.json#/oneOf */}', '| Shape | Meaning |', []));
  const branch = (kind, description) => ({ type: 'object', description, properties: { kind: { const: kind }, label: { type: 'string' } } });
  const shape = { $id: '/schemas/demo/shape.json', oneOf: [branch('circle', 'Round.'), branch('square', 'Four sides.')] };
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'shape.json'), JSON.stringify(shape, null, 2));
  assert.equal(run(dir).status, 0);
  assert.match(page(dir), /\| `circle` \| Round\. \|\n\| `square` \| Four sides\. \|/);
});

test('a schema-values table takes a union of const branches and a referenced enum', (t) => {
  const dir = tableFixture(t, table('{/* schema-values: demo/hue.json#/anyOf */}', '| Hue | Meaning |', []));
  const hue = { $id: '/schemas/demo/hue.json', anyOf: [{ const: 'white', description: 'All light.' }, { $ref: '/schemas/demo/color.json' }] };
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'hue.json'), JSON.stringify(hue, null, 2));
  assert.equal(run(dir).status, 0);
  assert.equal(page(dir), table('{/* schema-values: demo/hue.json#/anyOf */}', '| Hue | Meaning |', ['| `white` | All light. |', ...COLOR_ROWS]));
});

test('the declared discriminator picks the value when branches fix several properties', (t) => {
  const dir = tableFixture(t, table('{/* schema-values: demo/event.json#/oneOf */}', '| Event | Meaning |', []));
  const branch = (type, entity, description) => ({ description, properties: { type: { const: type }, entity: { const: entity } } });
  const event = { $id: '/schemas/demo/event.json', discriminator: { propertyName: 'type' }, oneOf: [branch('made', 'cup', 'A cup was made.'), branch('broke', 'cup', 'A cup broke.')] };
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'event.json'), JSON.stringify(event, null, 2));
  assert.equal(run(dir).status, 0);
  assert.match(page(dir), /\| `made` \| A cup was made\. \|\n\| `broke` \| A cup broke\. \|/);
});

test('a pointer to an object schema lists its declared property names', (t) => {
  const dir = tableFixture(t, table('{/* schema-values: demo/box.json# */}', '| Field | Meaning |', []));
  const box = { $id: '/schemas/demo/box.json', type: 'object', properties: { width: { type: 'integer', description: 'Across.' }, height: { type: 'integer', description: 'Up.' } } };
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'box.json'), JSON.stringify(box, null, 2));
  assert.equal(run(dir).status, 0);
  assert.match(page(dir), /\| `width` \| Across\. \|\n\| `height` \| Up\. \|/);
});

// Field tables: a schema-fields marker renders one row per declared property.
const ACCOUNT = {
  $id: '/schemas/demo/account.json',
  type: 'object',
  required: ['account_id'],
  properties: {
    account_id: { type: 'string', description: 'Seller-assigned id.' },
    tags: { type: 'array', items: { type: 'string' }, description: 'Labels.' },
    color: { $ref: '/schemas/demo/color.json', description: 'Display color.' },
  },
  allOf: [{ properties: { size: { $ref: '/schemas/demo/size.json' } } }],
};
const SIZE_TITLED = { ...SIZE, title: 'Size', description: 'How big it is.' };

function fieldFixture(t, page) {
  const dir = tableFixture(t, page);
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'account.json'), JSON.stringify(ACCOUNT, null, 2));
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'size.json'), JSON.stringify(SIZE_TITLED, null, 2));
  return dir;
}

const fieldTable = (marker, header, separator, rows) => [...(marker ? [marker] : []), header, separator, ...rows, ''].join('\n');

test('a schema-fields table renders name, type, required and description from the object', (t) => {
  const marker = '{/* schema-fields: demo/account.json# */}';
  const dir = fieldFixture(t, fieldTable(marker, '| Field | Type | Required | Description |', '|---|---|---|---|', []));
  assert.equal(run(dir).status, 0);
  assert.equal(
    page(dir),
    fieldTable(marker, '| Field | Type | Required | Description |', '|---|---|---|---|', [
      '| `account_id` | string | Yes | Seller-assigned id. |',
      '| `tags` | string[] | No | Labels. |',
      '| `color` | color | No | Display color. |',
      '| `size` | Size | No | How big it is. |',
    ]),
  );
  assert.equal(run(dir, '--check').status, 0);
});

test('a field table keeps its own columns per row and needs a row for every property', (t) => {
  const marker = '{/* schema-fields: demo/account.json# */}';
  const rows = ['| `account_id` | x | Always echoed |', '| `tags` | x | Free text |', '| `color` | x | UI only |'];
  const dir = fieldFixture(t, fieldTable(marker, '| Field | Description | Used by |', '|---|---|---|', rows));
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:2: no row for `size` of demo\/account\.json#/);
});

test('a field table row for a name the object does not declare fails', (t) => {
  const marker = '{/* schema-fields: demo/account.json# */}';
  const rows = ['| `account_id` | a |', '| `tags` | b |', '| `color` | c |', '| `size` | d |', '| `owner` | e |'];
  const dir = fieldFixture(t, fieldTable(marker, '| Field | Description |', '|---|---|', rows));
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:2: `owner` is not a property of demo\/account\.json#/);
});

test('an unbound table that restates an object\'s properties fails', (t) => {
  const rows = ['| `account_id` | a |', '| `tags` | b |', '| `color` | c |', '| `size` | d |'];
  const dir = fieldFixture(t, fieldTable(null, '| Field | Description |', '|---|---|', rows));
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:1: the table restates the properties of demo\/account\.json#; render it with \{\/\* schema-fields: demo\/account\.json# \*\/\}/);
});

test('nested-path rows count as their parent property in an unbound field table', (t) => {
  const rows = ['| `account_id` | a |', '| `tags` | b |', '| `color` | c |', '| `size.width` | d |', '| `size.height` | e |', '| `tags[].label` | f |'];
  const dir = fieldFixture(t, fieldTable(null, '| Field | Description |', '|---|---|', rows));
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:1: the table restates the properties of demo\/account\.json#/);
});

test('a field an allOf entry requires for given values shows the condition in the Required column', (t) => {
  const marker = '{/* schema-fields: demo/order.json# */}';
  const dir = fieldFixture(t, fieldTable(marker, '| Field | Required |', '|---|---|', []));
  const order = {
    $id: '/schemas/demo/order.json',
    type: 'object',
    required: ['kind'],
    properties: { kind: { type: 'string' }, note: { type: 'string' }, total: { type: 'number' } },
    allOf: [
      { if: { properties: { kind: { enum: ['buy', 'renew'] } }, required: ['kind'] }, then: { required: ['total'] } },
      { if: { properties: { kind: { const: 'refund' } } }, then: { required: ['total'] } },
      { if: { required: ['note'] }, then: { required: ['total'] } },
    ],
  };
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'order.json'), JSON.stringify(order, null, 2));
  assert.equal(run(dir).status, 0);
  assert.match(page(dir), /\| `total` \| When `kind` is `buy`, `renew`, or `refund` \|/);
  assert.match(page(dir), /\| `note` \| No \|/);
  assert.match(page(dir), /\| `kind` \| Yes \|/);
});

test('an unbound table that lists part of an object\'s properties fails', (t) => {
  // Two of three names are properties of a four-property object: under 80% both ways.
  const rows = ['| `account_id` | a |', '| `tags` | b |', '| `notes` | c |'];
  const dir = fieldFixture(t, fieldTable(null, '| Field | Description |', '|---|---|', rows));
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:1: `account_id`, `tags` are properties of demo\/account\.json#; render the table with \{\/\* schema-fields: demo\/account\.json# \*\/\}, or fields=account_id,tags for a deliberate subset/);
});

test('a schema-none marker passes a coincident table and fails on a table that matches no schema list', (t) => {
  const rows = ['| `account_id` | a |', '| `tags` | b |', '| `notes` | c |'];
  const coincident = fieldFixture(t, fieldTable('{/* schema-none: fields of another protocol; source: RFC 7517 */}', '| Field | Description |', '|---|---|', rows));
  assert.equal(run(coincident, '--check').status, 0);
  const unrelated = fieldFixture(t, fieldTable('{/* schema-none: fields of another protocol; source: RFC 7517 */}', '| Field | Description |', '|---|---|', ['| `alpha` | a |', '| `beta` | b |']));
  const result = run(unrelated, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:2: schema-none marker on a table that matches no schema list; remove it/);
});

test('a schema-none reason that names no source fails', (t) => {
  const rows = ['| `account_id` | a |', '| `tags` | b |', '| `notes` | c |'];
  const dir = fieldFixture(t, fieldTable('{/* schema-none: shares names */}', '| Field | Description |', '|---|---|', rows));
  const result = run(dir, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:2: a schema-none reason names the table's own source/);
});

test('the Required column reads value conditions an enclosing schema declares for the object', (t) => {
  const marker = '{/* schema-fields: demo/command.json#/properties/params */}';
  const dir = fieldFixture(t, fieldTable(marker, '| Field | Required |', '|---|---|', []));
  const command = {
    $id: '/schemas/demo/command.json',
    type: 'object',
    required: ['scenario'],
    properties: {
      scenario: { type: 'string' },
      params: { type: 'object', properties: { target_id: { type: 'string' }, note: { type: 'string' } } },
    },
    allOf: [
      { if: { properties: { scenario: { const: 'pause' } } }, then: { required: ['params'], properties: { params: { required: ['target_id'] } } } },
      { if: { properties: { scenario: { const: 'resume' } } }, then: { properties: { params: { required: ['target_id'] } } } },
    ],
  };
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'command.json'), JSON.stringify(command, null, 2));
  assert.equal(run(dir).status, 0);
  assert.match(page(dir), /\| `target_id` \| When `scenario` is `pause` or `resume` \|/);
  assert.match(page(dir), /\| `note` \| No \|/);
});

test('fields= renders a deliberate subset in schema order and rejects a name the object lacks', (t) => {
  const subset = fieldTable('{/* schema-fields: demo/account.json# fields=color,account_id */}', '| Field | Description |', '|---|---|', []);
  const dir = fieldFixture(t, subset);
  assert.equal(run(dir).status, 0);
  assert.equal(page(dir), fieldTable('{/* schema-fields: demo/account.json# fields=color,account_id */}', '| Field | Description |', '|---|---|', ['| `account_id` | Seller-assigned id. |', '| `color` | Display color. |']));
  const wrong = fieldFixture(t, fieldTable('{/* schema-fields: demo/account.json# fields=account_id,owner */}', '| Field | Description |', '|---|---|', []));
  const result = run(wrong, '--check');
  assert.equal(result.status, 1);
  assert.match(result.output, /page\.mdx:2: fields= names `owner`, not a property of demo\/account\.json#/);
});

test('a metadata option renders an enumMetadata entry as a column', (t) => {
  const marker = '{/* schema-keys: demo/action.json metadata=fields */}';
  const action = { $id: '/schemas/demo/action.json', type: 'string', enum: ['pause', 'resume'], enumMetadata: { pause: { fields: ['paused'] } } };
  const dir = tableFixture(t, fieldTable(marker, '| Action | Fields | Notes |', '|---|---|---|', ['| `pause` | old | a |', '| `resume` | old | b |']));
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'action.json'), JSON.stringify(action, null, 2));
  assert.equal(run(dir).status, 0);
  assert.equal(page(dir), fieldTable(marker, '| Action | Fields | Notes |', '|---|---|---|', ['| `pause` | `paused` | a |', '| `resume` | — | b |']));
});

test('a fields option renders each value\'s conditional object shape as a column', (t) => {
  const marker = '{/* schema-keys: demo/widget.json#/properties/kind/enum fields=demo/widget.json#/allOf */}';
  const when = (kind, properties, required) => ({ if: { properties: { kind: { const: kind } } }, then: { properties: { data: { type: 'object', properties, required } } } });
  const widget = {
    $id: '/schemas/demo/widget.json',
    type: 'object',
    properties: { kind: { type: 'string', enum: ['text', 'link'] } },
    allOf: [when('text', { message: { type: 'string' } }, ['message']), when('link', { url: { type: 'string' }, label: { type: 'string' }, preview: { type: 'boolean' } }, ['url', 'label'])],
  };
  const dir = tableFixture(t, fieldTable(marker, '| Kind | Fields | Seen in |', '|---|---|---|', ['| `text` | old | chat |', '| `link` | old | cards |']));
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'widget.json'), JSON.stringify(widget, null, 2));
  assert.equal(run(dir).status, 0);
  assert.equal(page(dir), fieldTable(marker, '| Kind | Fields | Seen in |', '|---|---|---|', ['| `text` | `message` | chat |', '| `link` | `url`, `label`; optional `preview` | cards |']));
});

test('a fields option reads each object branch\'s own fields, less the discriminator', (t) => {
  const marker = '{/* schema-values: demo/scope.json#/oneOf fields=demo/scope.json#/oneOf */}';
  const branch = (kind, description, properties, required) => ({ type: 'object', description, properties: { kind: { const: kind }, ...properties }, required: ['kind', ...required] });
  const scope = { $id: '/schemas/demo/scope.json', oneOf: [branch('one', 'Single.', { id: { type: 'string' } }, ['id']), branch('all', 'Every.', { note: { type: 'string' } }, [])] };
  const dir = tableFixture(t, fieldTable(marker, '| Scope | Meaning | Fields |', '|---|---|---|', []));
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'scope.json'), JSON.stringify(scope, null, 2));
  assert.equal(run(dir).status, 0);
  assert.equal(page(dir), fieldTable(marker, '| Scope | Meaning | Fields |', '|---|---|---|', ['| `one` | Single. | `id` |', '| `all` | Every. | optional `note` |']));
});

test('scope=own renders only the properties the schema declares itself', (t) => {
  const marker = '{/* schema-fields: demo/reply.json# scope=own */}';
  const envelope = { $id: '/schemas/demo/envelope.json', type: 'object', properties: { task_id: { type: 'string', description: 'Task.' }, status: { type: 'string', description: 'State.' } } };
  const reply = { $id: '/schemas/demo/reply.json', type: 'object', allOf: [{ $ref: '/schemas/demo/envelope.json' }], properties: { offers: { type: 'array', items: { type: 'string' }, description: 'Offers.' }, total: { type: 'integer', description: 'Count.' } } };
  const dir = tableFixture(t, fieldTable(marker, '| Field | Description |', '|---|---|', []));
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'envelope.json'), JSON.stringify(envelope, null, 2));
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'reply.json'), JSON.stringify(reply, null, 2));
  assert.equal(run(dir).status, 0);
  assert.equal(page(dir), fieldTable(marker, '| Field | Description |', '|---|---|', ['| `offers` | Offers. |', '| `total` | Count. |']));
});
