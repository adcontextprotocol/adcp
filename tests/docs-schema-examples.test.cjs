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

test('subsets, tables in code fences, release notes and generated pages are not restatements', (t) => {
  const subset = table(null, '| Tone | Meaning |', ['| `one` | a |', '| `two` | b |', '| `three` | c |', '| `four` | d |']);
  const fenced = `\`\`\`markdown\n${table(null, '| Color | Meaning |', COLOR_ROWS)}\`\`\`\n`;
  const dir = tableFixture(t, `${subset}\n${fenced}`);
  const tone = { $id: '/schemas/demo/tone.json', type: 'string', enum: ['one', 'two', 'three', 'four', 'five', 'six'] };
  fs.writeFileSync(path.join(dir, 'schemas', 'demo', 'tone.json'), JSON.stringify(tone, null, 2));
  fs.mkdirSync(path.join(dir, 'docs', 'reference'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'reference', 'whats-new-in-1-0.mdx'), table(null, '| Color | Meaning |', COLOR_ROWS));
  fs.writeFileSync(
    path.join(dir, 'docs', 'generated.mdx'),
    `{/* This file is generated by scripts/make-colors.mjs. */}\n\n${table(null, '| Color | Meaning |', COLOR_ROWS)}`,
  );
  const result = run(dir, '--check');
  assert.equal(result.status, 0, result.output);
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
