/**
 * The canonical AdCP property types, read from the schema enum
 * (static/schemas/source/enums/property-type.json).
 *
 * Every server surface that accepts or checks a property type (hosted
 * brand.json validation, the brand-property parse/import service, the
 * supply-path verifier, the crawler's catalog ingest) reads this list instead
 * of keeping its own copy. Hard-coded copies drifted from the schema before:
 * they lacked `linear_tv` and `ai_assistant`, so a brand.json the schema
 * accepts failed hosted validation. A value added to the enum is picked up
 * here without a server change.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Emitted modules live in dist/services; source modules live in server/src/services.
// Either layout can run under any NODE_ENV and from a different working directory.
const isCompiled = path.basename(path.dirname(__dirname)) === 'dist';
export const PROPERTY_TYPE_SCHEMA_PATH = path.resolve(
  __dirname,
  isCompiled ? '../..' : '../../..',
  'static/schemas/source/enums/property-type.json',
);

function loadPropertyTypes(): readonly string[] {
  const schema = JSON.parse(readFileSync(PROPERTY_TYPE_SCHEMA_PATH, 'utf8')) as { enum?: unknown };
  const values = schema.enum;
  if (!Array.isArray(values) || values.length === 0 || !values.every(v => typeof v === 'string' && v.length > 0)) {
    throw new Error(`${PROPERTY_TYPE_SCHEMA_PATH} has no string enum of property types`);
  }
  return Object.freeze([...(values as string[])]);
}

/** Every value of the property-type schema enum, in schema order. */
export const PROPERTY_TYPES: readonly string[] = loadPropertyTypes();

/**
 * A property type value. The values come from the schema at runtime, so the
 * type is a plain string; use {@link isPropertyType} to narrow input.
 */
export type PropertyType = string;

const PROPERTY_TYPE_SET: ReadonlySet<string> = new Set(PROPERTY_TYPES);

/** True when `value` is one of the canonical property-type enum values. */
export function isPropertyType(value: unknown): value is PropertyType {
  return typeof value === 'string' && PROPERTY_TYPE_SET.has(value);
}

/**
 * Catalog identifier types for a brand.json property's single `identifier`
 * string, where it is not the catalog's generic `domain` key. App types carry
 * a bundle id; every other type, including any type the enum gains later, is
 * stored under `domain`. Keys must be canonical enum values; a unit test
 * enforces that.
 */
const CATALOG_IDENTIFIER_TYPE_BY_PROPERTY_TYPE: Readonly<Record<string, string>> = Object.freeze({
  mobile_app: 'bundle_id',
  ctv_app: 'bundle_id',
  desktop_app: 'bundle_id',
});

/** Property types whose catalog identifier type is not `domain`. */
export const CATALOG_IDENTIFIER_TYPE_OVERRIDES: readonly string[] = Object.freeze(
  Object.keys(CATALOG_IDENTIFIER_TYPE_BY_PROPERTY_TYPE),
);

export function catalogIdentifierTypeForPropertyType(type: string): string {
  return Object.hasOwn(CATALOG_IDENTIFIER_TYPE_BY_PROPERTY_TYPE, type)
    ? CATALOG_IDENTIFIER_TYPE_BY_PROPERTY_TYPE[type]
    : 'domain';
}
