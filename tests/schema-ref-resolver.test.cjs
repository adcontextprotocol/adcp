'use strict';

/**
 * The one ref resolver every schema lint shares (#9843): schema-convention-
 * lint.cjs's parseSchemaRef and resolveRef, which lint-schema-layers.cjs,
 * lint-language-tag-refs.cjs and lint-additive-minor.cjs use. Each row varies
 * one thing from the plain `/schemas/<path>` form, so a failing row names the
 * one ref form that broke.
 */

const assert = require('node:assert/strict');
const test = require('node:test');

const { parseSchemaRef, resolveRef } = require('../scripts/schema-convention-lint.cjs');
const { resolveRefTarget } = require('../scripts/lint-schema-layers.cjs');

const documents = [
  { relativePath: 'core/from.json', schema: { $defs: { local: { title: 'local' } } } },
  { relativePath: 'core/target.json', schema: { title: 'target', $defs: { part: { title: 'part' } } } },
  { relativePath: 'enums/value.json', schema: { title: 'value' } },
];
const tree = { byPath: new Map(documents.map((document) => [document.relativePath, document])) };
const from = tree.byPath.get('core/from.json');

// [name, ref, expected path#fragment or null, expected release]
const ROWS = [
  ['plain /schemas/ path', '/schemas/core/target.json', 'core/target.json', null],
  ['absolute URL', 'https://adcontextprotocol.org/schemas/core/target.json', 'core/target.json', null],
  ['www. host', 'https://www.adcontextprotocol.org/schemas/core/target.json', 'core/target.json', null],
  ['latest segment', '/schemas/latest/core/target.json', 'core/target.json', null],
  ['version-pinned', '/schemas/3.2.1/core/target.json', 'core/target.json', '3.2.1'],
  ['version-pinned absolute URL', 'https://adcontextprotocol.org/schemas/3.2.1/core/target.json', 'core/target.json', '3.2.1'],
  ['dot relative', './target.json', 'core/target.json', null],
  ['parent relative', '../enums/value.json', 'enums/value.json', null],
  ['bare relative', 'target.json', 'core/target.json', null],
  ['fragment', '/schemas/core/target.json#/$defs/part', 'core/target.json#/$defs/part', null],
  ['local fragment', '#/$defs/local', 'core/from.json#/$defs/local', null],
  ['other host', 'https://example.com/schemas/core/target.json', null, null],
  ['other scheme', 'urn:adcp:core/target.json', null, null],
  ['URL with a query', 'https://adcontextprotocol.org/schemas/core/target.json?v=1', null, null],
  ['URL with credentials', 'https://user:pass@adcontextprotocol.org/schemas/core/target.json', null, null],
  ['absolute path outside /schemas/', '/other/core/target.json', null, null],
  ['missing file', '/schemas/core/absent.json', null, null],
  ['missing node', '/schemas/core/target.json#/$defs/absent', null, null],
];

for (const [name, ref, expected, release] of ROWS) {
  test(`resolveRef: ${name}`, () => {
    const resolved = resolveRef(ref, from, tree);
    const got = resolved ? `${resolved.document.relativePath}${resolved.fragment}` : null;
    assert.equal(got, expected);
    if (resolved) assert.equal(resolved.release, release);
  });
}

test('parseSchemaRef maps a $id with no referring document from the tree root', () => {
  assert.deepEqual(parseSchemaRef('/schemas/core/target.json'), { path: 'core/target.json', release: null });
  assert.deepEqual(parseSchemaRef('core/target.json'), { path: 'core/target.json', release: null });
});

test('the layers lint resolves through the same parser, and reports a ref into the tree that names no file', () => {
  assert.deepEqual(resolveRefTarget('target.json', 'core/from.json', tree), { target: 'core/target.json', fragment: '' });
  assert.deepEqual(resolveRefTarget('/schemas/3.2.1/core/target.json#/$defs/part', 'core/from.json', tree), {
    target: 'core/target.json',
    fragment: '/$defs/part',
  });
  assert.deepEqual(resolveRefTarget('https://www.adcontextprotocol.org/schemas/enums/value.json', 'core/from.json', tree), {
    target: 'enums/value.json',
    fragment: '',
  });
  assert.deepEqual(resolveRefTarget('/schemas/core/absent.json', 'core/from.json', tree), { unresolved: true });
  assert.equal(resolveRefTarget('https://example.com/schemas/core/target.json', 'core/from.json', tree), null);
  assert.equal(resolveRefTarget('#/$defs/local', 'core/from.json', tree), null);
});
