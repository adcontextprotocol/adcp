import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withAdcp3BrandDomain } from './adcp3-brand-domain.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SOURCE_DIR = process.env.NODE_ENV === 'production'
  ? path.join(__dirname, '../../static/schemas/source')
  : path.join(__dirname, '../../../static/schemas/source');
const SOURCE_ROOT = path.resolve(SOURCE_DIR);

const validators = new Map<string, Promise<ValidateFunction>>();

function loadLocalSchema(uri: string): object {
  if (!uri.startsWith('/schemas/')) {
    throw new Error(`Cannot resolve non-local schema reference: ${uri}`);
  }
  const full = path.resolve(SOURCE_ROOT, uri.slice('/schemas/'.length));
  if (full !== SOURCE_ROOT && !full.startsWith(`${SOURCE_ROOT}${path.sep}`)) {
    throw new Error(`Refusing schema reference outside source tree: ${uri}`);
  }
  return JSON.parse(readFileSync(full, 'utf8')) as object;
}

function getValidator(schemaUri: string, adcp3BrandDomain: boolean): Promise<ValidateFunction> {
  const cacheKey = adcp3BrandDomain ? `adcp3:${schemaUri}` : schemaUri;
  const load = (uri: string): object => (
    adcp3BrandDomain ? withAdcp3BrandDomain(loadLocalSchema(uri)) : loadLocalSchema(uri)
  );
  const existing = validators.get(cacheKey);
  if (existing) return existing;
  const compiling = (async () => {
    const ajv = new Ajv({
      strict: false,
      allErrors: true,
      discriminator: true,
      loadSchema: async (uri: string) => load(uri),
    });
    addFormats(ajv);
    return ajv.compileAsync(load(schemaUri));
  })().catch(error => {
    validators.delete(cacheKey);
    throw error;
  });
  validators.set(cacheKey, compiling);
  return compiling;
}

export async function validateProtocolSchema(
  schemaUri: string,
  value: unknown,
  /** `adcp3BrandDomain` accepts the 3.x single-label brand domain. */
  options: { adcp3BrandDomain?: boolean } = {},
): Promise<{ valid: boolean; errors: ErrorObject[] }> {
  const validate = await getValidator(schemaUri, options.adcp3BrandDomain === true);
  const valid = validate(value) as boolean;
  return { valid, errors: valid ? [] : [...(validate.errors ?? [])] };
}
