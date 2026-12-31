/**
 * Every server path that accepts a brand.json property type must accept every
 * value of the property-type schema enum. The paths used to keep hard-coded
 * lists that lacked `linear_tv` and `ai_assistant`, so a brand.json the schema
 * accepts failed hosted validation. They now read the enum through
 * services/property-types.ts; these tests read the schema file independently
 * and check each path against it.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  safeFetchAxiosLike: vi.fn(),
  query: vi.fn(),
  resolvePrimaryOrganization: vi.fn(),
  getBrandPrimaryDomain: vi.fn(),
}));

vi.mock('../../src/utils/url-security.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/url-security.js')>();
  return { ...actual, safeFetchAxiosLike: mocks.safeFetchAxiosLike };
});
vi.mock('../../src/db/client.js', () => ({ query: mocks.query }));
vi.mock('../../src/db/users-db.js', () => ({ resolvePrimaryOrganization: mocks.resolvePrimaryOrganization }));
vi.mock('../../src/services/brand-domain-resolver.js', () => ({ getBrandPrimaryDomain: mocks.getBrandPrimaryDomain }));

import { BrandManager } from '../../src/brand-manager.js';
import {
  PROPERTY_TYPES,
  isPropertyType,
  catalogIdentifierTypeForPropertyType,
  CATALOG_IDENTIFIER_TYPE_OVERRIDES,
} from '../../src/services/property-types.js';
import {
  VALID_PROPERTY_TYPES,
  filterPropertyCandidates,
  mergeBrandProperties,
} from '../../src/services/brand-property-parse.js';
import type { BrandDatabase } from '../../src/db/brand-db.js';

const schema = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../../../static/schemas/source/enums/property-type.json', import.meta.url)),
    'utf8',
  ),
) as { enum: string[] };
const SCHEMA_ENUM = schema.enum;

describe('property-type schema enum', () => {
  it('is the single list the server reads', () => {
    expect([...PROPERTY_TYPES]).toEqual(SCHEMA_ENUM);
    expect([...VALID_PROPERTY_TYPES]).toEqual(SCHEMA_ENUM);
  });

  it('includes the types the hard-coded lists were missing', () => {
    expect(SCHEMA_ENUM).toEqual(expect.arrayContaining(['linear_tv', 'ai_assistant']));
  });

  it.each(SCHEMA_ENUM)('isPropertyType accepts %s', (type) => {
    expect(isPropertyType(type)).toBe(true);
  });

  it('isPropertyType rejects values outside the enum', () => {
    for (const value of ['', 'dooh_screen', 'audio_stream', 'Website', 42, null, undefined]) {
      expect(isPropertyType(value)).toBe(false);
    }
  });
});

describe('hosted brand.json validation (BrandManager)', () => {
  let manager: BrandManager;

  beforeEach(() => {
    mocks.safeFetchAxiosLike.mockReset();
    manager = new BrandManager({ allowDevelopmentDomains: true });
  });

  function serveBrandJson(properties: Array<Record<string, unknown>>): void {
    mocks.safeFetchAxiosLike.mockResolvedValue({
      status: 200,
      data: Buffer.from(JSON.stringify({
        version: '1.0',
        house: { domain: 'acme.example', name: 'Acme House' },
        brands: [{ id: 'acme', names: [{ en: 'Acme' }], properties }],
      })),
    });
  }

  it.each(SCHEMA_ENUM)('accepts a brand.json property of type %s', async (type) => {
    serveBrandJson([{ type, identifier: `${type.replace(/_/g, '-')}.acme.example` }]);
    const result = await manager.validateDomain('acme.example', { skipCache: true });
    expect(result.errors.filter(e => e.field.endsWith('.type'))).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('accepts a brand.json carrying linear_tv and ai_assistant properties together', async () => {
    serveBrandJson([
      { type: 'linear_tv', identifier: 'wxyz-tv' },
      { type: 'ai_assistant', identifier: 'assistant.acme.example' },
    ]);
    const result = await manager.validateDomain('acme.example', { skipCache: true });
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('still rejects a property type outside the enum', async () => {
    serveBrandJson([{ type: 'hologram', identifier: 'acme.example' }]);
    const result = await manager.validateDomain('acme.example', { skipCache: true });
    expect(result.valid).toBe(false);
  });
});

describe('brand-property parse/import service', () => {
  it.each(SCHEMA_ENUM)('filterPropertyCandidates keeps a %s candidate', (type) => {
    const out = filterPropertyCandidates([{ identifier: 'ID.Example', type }], 'owned');
    expect(out).toEqual([{ identifier: 'id.example', type, relationship: 'owned' }]);
  });

  it('filterPropertyCandidates still drops types outside the enum', () => {
    expect(filterPropertyCandidates([{ identifier: 'a.example', type: 'hologram' }], 'owned')).toEqual([]);
  });

  it('mergeBrandProperties imports every enum type, including linear_tv and ai_assistant', async () => {
    mocks.query.mockReset();
    mocks.query.mockResolvedValueOnce({ rows: [{ domain: 'acme.example' }] }); // organization_domains
    mocks.query.mockResolvedValueOnce({ rows: [] }); // UPDATE brands
    mocks.resolvePrimaryOrganization.mockResolvedValue('org_1');
    mocks.getBrandPrimaryDomain.mockResolvedValue(null);
    const brandDb = {
      getDiscoveredBrandByDomain: vi.fn().mockResolvedValue({
        domain: 'acme.example',
        source_type: 'community',
        manifest_orphaned: false,
        brand_manifest: {},
      }),
    } as unknown as BrandDatabase;

    const properties = [
      ...SCHEMA_ENUM.map(type => ({ identifier: `${type}.acme.example`, type })),
      { identifier: 'bad.acme.example', type: 'hologram' },
    ];
    const result = await mergeBrandProperties({ brandDb, domain: 'acme.example', userId: 'user_1', properties });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.added).toBe(SCHEMA_ENUM.length);
    expect(result.report.skipped).toBe(1);
    expect(result.report.errors).toEqual([{ row: SCHEMA_ENUM.length, error: 'invalid type: hologram' }]);
    const written = JSON.parse(mocks.query.mock.calls[1][1][0] as string) as { properties: Array<{ type: string }> };
    expect(written.properties.map(p => p.type)).toEqual(SCHEMA_ENUM);
  });
});

describe('crawler catalog ingest (brand.json property type -> catalog identifier type)', () => {
  it.each(SCHEMA_ENUM)('maps %s to a catalog identifier type', (type) => {
    expect(catalogIdentifierTypeForPropertyType(type)).toMatch(/^[a-z_]+$/);
  });

  it('keeps the existing mapping: app types are bundle ids, the rest domains', () => {
    expect(catalogIdentifierTypeForPropertyType('mobile_app')).toBe('bundle_id');
    expect(catalogIdentifierTypeForPropertyType('ctv_app')).toBe('bundle_id');
    expect(catalogIdentifierTypeForPropertyType('desktop_app')).toBe('bundle_id');
    expect(catalogIdentifierTypeForPropertyType('website')).toBe('domain');
    expect(catalogIdentifierTypeForPropertyType('linear_tv')).toBe('domain');
    expect(catalogIdentifierTypeForPropertyType('ai_assistant')).toBe('domain');
  });

  it('only overrides canonical enum values', () => {
    for (const type of CATALOG_IDENTIFIER_TYPE_OVERRIDES) expect(SCHEMA_ENUM).toContain(type);
  });
});
