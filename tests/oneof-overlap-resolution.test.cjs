const assert = require('node:assert/strict');
const test = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { ensureBuiltSchemas, readBuiltSchema } = require('../scripts/built-schemas.cjs');

ensureBuiltSchemas();

const read = (name) => readBuiltSchema(`/schemas/${name}`);
const ajv = new Ajv({
  allErrors: true, strict: false,
  loadSchema: async (uri) => {
    assert.ok(uri.startsWith('/schemas/'), `unexpected schema reference: ${uri}`);
    return read(uri.slice('/schemas/'.length));
  },
});
addFormats(ajv);

const compiled = new Map();
const roots = new Map();
// A document, or a sub-schema of one (`ref` is `<file>#/oneOf/1` and the like).
function compile(ref) {
  const [file, pointer] = ref.split('#');
  if (!pointer) {
    if (!roots.has(file)) roots.set(file, ajv.compileAsync(read(file)));
    return roots.get(file);
  }
  if (!compiled.has(ref)) {
    // A document another one references (a task's completed body, say) is
    // already loaded once that one has compiled; compile it only if not.
    compiled.set(ref, (async () => {
      await Promise.all(roots.values());
      if (!ajv.getSchema(`/schemas/${file}`)) {
        if (!roots.has(file)) roots.set(file, ajv.compileAsync(read(file)));
        await roots.get(file);
      }
      return ajv.compileAsync({ $ref: `/schemas/${file}#${pointer}` });
    })());
  }
  return compiled.get(ref);
}
async function check(ref, payload) {
  const validate = await compile(ref);
  return { valid: validate(payload), errors: JSON.stringify(validate.errors, null, 2) };
}
async function assertValid(ref, payload) {
  const { valid, errors } = await check(ref, payload);
  assert.equal(valid, true, errors);
}
async function assertInvalid(ref, payload) {
  const { valid } = await check(ref, payload);
  assert.equal(valid, false);
}

const envelope = { status: 'completed' };
const errors = [{ code: 'INVALID_REQUEST', message: 'The request was rejected' }];
const artifact = { property_rid: 'rid_1', artifact_id: 'article_1', assets: [] };

// Each union: document, the success and error shapes, and the key the success branch is told by.
const RESPONSES = [
  {
    name: 'calibrate_content',
    file: 'content-standards/calibrate-content-response.json',
    success: { verdict: 'passed' },
    badKey: { verdict: 'not-a-verdict' },
  },
  {
    name: 'create_content_standards',
    file: 'content-standards/create-content-standards-response.json',
    success: { standards_id: 'std_1' },
  },
  {
    name: 'get_content_standards',
    file: 'content-standards/get-content-standards-response.json',
    success: { standards_id: 'std_1' },
  },
  {
    name: 'get_media_buy_artifacts',
    file: 'content-standards/get-media-buy-artifacts-response.json',
    success: { media_buy_id: 'mb_1', artifacts: [{ record_id: 'r1', artifact }] },
    // Echoing the media buy ID on an error must not read as a success.
    badKey: { media_buy_id: 'mb_1' },
  },
  {
    name: 'list_content_standards',
    file: 'content-standards/list-content-standards-response.json',
    success: { standards: [{ standards_id: 'std_1' }] },
  },
  {
    name: 'validate_content_delivery',
    file: 'content-standards/validate-content-delivery-response.json',
    success: {
      summary: { total_records: 1, passed_records: 1, failed_records: 0 },
      results: [{ record_id: 'r1', verdict: 'passed' }],
    },
  },
];

for (const { name, file, success, badKey } of RESPONSES) {
  // The task response dispatches on status; the success and error shapes are
  // the two branches of the completed body's union.
  const root = `${file}`;
  const completed = file.replace(/-response\.json$/, '-completed.json');
  const loser = `${completed}#/oneOf/1`;
  const winner = `${completed}#/oneOf/0`;

  test(`${name} response that is both a success and an error is accepted as the success shape`, async () => {
    const body = { ...envelope, ...success, errors };
    await assertValid(root, body);
    await assertValid(winner, body);
    await assertInvalid(loser, body);
  });

  test(`${name} success-only response is still accepted`, async () => {
    await assertValid(root, { ...envelope, ...success });
  });

  test(`${name} error-only response is still accepted`, async () => {
    await assertValid(root, { ...envelope, errors });
  });

  if (badKey) {
    test(`${name} error response carrying a malformed success key is still accepted as the error shape`, async () => {
      const body = { ...envelope, errors, ...badKey };
      await assertValid(root, body);
      await assertInvalid(winner, body);
    });
  }
}

const PROPERTY_FILE = 'property/property-feature-result.json';
const PROPERTY = `${PROPERTY_FILE}#/properties/property`;
const PROPERTY_BRANCHES = `${PROPERTY}/oneOf`;

test('a property ID is accepted as the property ID branch', async () => {
  for (const id of ['homepage', 'cnn_ctv_app']) {
    await assertValid(PROPERTY, id);
    await assertValid(`${PROPERTY_BRANCHES}/1`, id);
    await assertInvalid(`${PROPERTY_BRANCHES}/0`, id);
  }
});

test('a domain string is still accepted as the domain branch', async () => {
  await assertValid(PROPERTY, 'example.com');
  await assertValid(`${PROPERTY_BRANCHES}/0`, 'example.com');
  await assertInvalid(`${PROPERTY_BRANCHES}/1`, 'example.com');
});

const ADAGENTS = 'adagents.json';
const reference = { authoritative_location: 'https://cdn.example.com/adagents.json' };
const inline = {
  authorized_agents: [{
    url: 'https://agent.example.com',
    authorized_for: 'Official sales agent',
    authorization_type: 'property_tags',
    property_tags: ['all'],
  }],
};

test('adagents file with both an authoritative location and inline agents is accepted as the URL reference variant', async () => {
  const body = { ...reference, ...inline };
  await assertValid(ADAGENTS, body);
  await assertValid(`${ADAGENTS}#/oneOf/0`, body);
  await assertInvalid(`${ADAGENTS}#/oneOf/1`, body);
});

test('adagents reference-only file is still accepted', async () => {
  await assertValid(ADAGENTS, reference);
});

test('adagents inline-only file is still accepted', async () => {
  await assertValid(ADAGENTS, inline);
});

test('adagents inline file carrying a non-HTTPS authoritative location is still accepted as the inline variant', async () => {
  const body = { ...inline, authoritative_location: 'http://cdn.example.com/adagents.json' };
  await assertValid(ADAGENTS, body);
  await assertInvalid(`${ADAGENTS}#/oneOf/0`, body);
});

const URL_REFERENCE = { type: 'url', value: 'https://example.com/article' };
const EXEMPLAR_SITES = [
  ['create', 'content-standards/create-content-standards-request.json'],
  ['update', 'content-standards/update-content-standards-request.json'],
].flatMap(([verb, file]) => ['pass', 'fail'].map((side) => ({
  label: `${verb} request ${side} exemplar`,
  branches: `${file}#/properties/calibration_exemplars/properties/${side}/items/oneOf`,
})));

for (const { label, branches } of EXEMPLAR_SITES) {
  test(`${label} that is both a URL reference and an artifact is accepted as the artifact`, async () => {
    const both = { ...artifact, ...URL_REFERENCE };
    await assertValid(branches.replace(/\/oneOf$/, ''), both);
    await assertValid(`${branches}/1`, both);
    await assertInvalid(`${branches}/0`, both);
  });

  test(`${label} that is only a URL reference is still accepted`, async () => {
    await assertValid(branches.replace(/\/oneOf$/, ''), URL_REFERENCE);
  });

  test(`${label} that is only an artifact is still accepted`, async () => {
    await assertValid(branches.replace(/\/oneOf$/, ''), artifact);
  });
}

// core/start-timing.json: `asap` or a timestamp (core/timestamp.json). The
// timestamp's pattern admits only UTC date-times with a `Z`, so `asap` never
// matches the second branch, even under a validator that treats `format` as an
// annotation (draft-07 makes format assertion optional; Python jsonschema and
// many Go validators do not assert it by default). Under a format-asserting
// validator the accepted set is the 3.x set minus numeric offsets, which 4.0
// rejects.
const START_TIMING = 'core/start-timing.json';
const START_TIMING_BEFORE = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  oneOf: [
    { type: 'string', const: 'asap' },
    { type: 'string', format: 'date-time' },
  ],
};
const START_TIMING_CORPUS = [
  'asap', 'ASAP', ' asap', 'asap ', '', 'now', 'tomorrow',
  '2026-01-01T00:00:00Z', '2026-01-01T09:30:00.123+02:00', '2026-01-01T00:00:00',
  '2026-01-01', '2026-13-01T00:00:00Z', '2026-02-30T00:00:00Z',
  null, 0, 1735689600, true, {}, [], ['asap'],
];

test('start timing `asap` matches only the asap branch', async () => {
  await assertValid(START_TIMING, 'asap');
  await assertValid(`${START_TIMING}#/oneOf/0`, 'asap');
  await assertInvalid(`${START_TIMING}#/oneOf/1`, 'asap');
});

// Values the 3.x schema accepted that 4.0 rejects: a numeric offset.
const START_TIMING_OFFSETS = new Set(['2026-01-01T09:30:00.123+02:00']);

test('start timing accepts the values it accepted before, except numeric offsets, under a format-asserting validator', async () => {
  const before = new Ajv({ strict: false });
  addFormats(before);
  const validateBefore = before.compile(START_TIMING_BEFORE);
  for (const value of START_TIMING_CORPUS) {
    const { valid } = await check(START_TIMING, value);
    const expected = validateBefore(value) && !START_TIMING_OFFSETS.has(value);
    assert.equal(valid, expected, `accepted set changed for ${JSON.stringify(value)}`);
  }
});

test('start timing `asap` is accepted by a validator that treats format as an annotation', () => {
  const annotationOnly = new Ajv({ strict: false, validateFormats: false });
  annotationOnly.addSchema(read('core/timestamp.json'));
  const validateBefore = annotationOnly.compile(START_TIMING_BEFORE);
  const validateAfter = annotationOnly.compile(read(START_TIMING));
  const timestamp = new RegExp(read('core/timestamp.json').pattern);
  assert.equal(validateBefore('asap'), false, 'the old schema matched both branches');
  assert.equal(validateAfter('asap'), true, validateAfter.errors && JSON.stringify(validateAfter.errors));
  // Without format assertion the timestamp pattern still decides: only `Z`
  // date-times pass, so free text no longer slips through the second branch.
  for (const value of START_TIMING_CORPUS.filter((v) => v !== 'asap')) {
    const expected = typeof value === 'string' && timestamp.test(value);
    assert.equal(validateAfter(value), expected, `annotation-only result for ${JSON.stringify(value)}`);
  }
});
