/**
 * AdCP 4.0 requires a dotted brand domain on brand-ref.json and
 * brand-key.json (#7443). AdCP 3.x accepts a single label, so a server that
 * validates 3.x requests against the source tree (4.0) restores the 3.x rule
 * on those two schemas. Only request validation does this.
 */
const ADCP3_BRAND_DOMAIN_PATTERN = '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$';
const BRAND_IDENTITY_SCHEMA_RE = /\/core\/brand-(ref|key)\.json$/;

export function withAdcp3BrandDomain<T extends object>(schema: T): T {
  const id = (schema as { $id?: unknown }).$id;
  if (typeof id !== 'string' || !BRAND_IDENTITY_SCHEMA_RE.test(id)) return schema;
  const relaxed = structuredClone(schema) as { properties: { domain: Record<string, unknown> } };
  const domain = relaxed.properties.domain;
  // The 4.0 rule is core/brand-domain.json; the 3.x rule replaces that reference.
  delete domain.$ref;
  delete domain.maxLength;
  domain.type = 'string';
  domain.pattern = ADCP3_BRAND_DOMAIN_PATTERN;
  return relaxed as T;
}
