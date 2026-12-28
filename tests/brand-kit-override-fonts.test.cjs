const assert = require('node:assert/strict');
const test = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { ensureBuiltSchemas, readBuiltSchema } = require('../scripts/built-schemas.cjs');

ensureBuiltSchemas();

const readSchema = (relativePath) => readBuiltSchema(`/schemas/${relativePath}`);

async function compile() {
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    discriminator: true,
    loadSchema: async (uri) => readSchema(uri.replace('/schemas/', '')),
  });
  addFormats(ajv);
  return ajv.compileAsync(readSchema('core/brand-ref.json'));
}

const withFonts = (fonts) => ({ domain: 'nova-brands.example', brand_kit_override: { fonts } });
const file = (n) => ({ url: `https://cdn.nova-brands.example/brand-sans-${n}.woff2`, weight: 400, style: 'normal' });
const errors = (validate) => JSON.stringify(validate.errors, null, 2);

// brand_kit_override.fonts is deliberately narrower than brand.json's fonts (adcp#9604):
// two roles and at most 8 files per role, so the override stays small across the
// capabilities document.
test('fonts takes the primary and secondary roles, each as a string or a structured font', async () => {
  const validate = await compile();
  assert.equal(validate(withFonts({ primary: 'Montserrat' })), true, errors(validate));
  assert.equal(validate(withFonts({
    primary: { family: 'Brand Sans', files: [file(1)], fallbacks: ['sans-serif'] },
    secondary: 'Georgia, serif',
  })), true, errors(validate));
  assert.equal(validate(withFonts({})), true, 'an empty override inherits every role');
});

test('fonts rejects a role other than primary and secondary', async () => {
  const validate = await compile();
  assert.equal(validate(withFonts({ primary: 'Montserrat', display: 'Playfair Display' })), false);
});

test('a structured role holds at most 8 font files', async () => {
  const validate = await compile();
  const files = (count) => Array.from({ length: count }, (_, i) => file(i));
  assert.equal(validate(withFonts({ primary: { family: 'Brand Sans', files: files(8) } })), true, errors(validate));
  assert.equal(validate(withFonts({ primary: { family: 'Brand Sans', files: files(9) } })), false);
});

test('a structured role needs a family and an https font file url', async () => {
  const validate = await compile();
  assert.equal(validate(withFonts({ primary: { files: [file(1)] } })), false, 'family is required');
  assert.equal(validate(withFonts({ primary: { family: 'Brand Sans', files: [{ url: 'http://cdn.nova-brands.example/a.woff2' }] } })), false);
});
