import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

vi.mock('../../src/utils/url-security.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/url-security.js')>();
  return {
    ...actual,
    safeFetchAxiosLike: vi.fn(),
  };
});

import { BrandManager } from '../../src/brand-manager.js';
import { safeFetchAxiosLike } from '../../src/utils/url-security.js';
import { BRAND_JSON_MAX_RESPONSE_BYTES, BRAND_MANAGER_CACHE_TTL_SECONDS } from '../../src/services/brand-resolution-cache-policy.js';

const mockedSafeFetch = vi.mocked(safeFetchAxiosLike);

describe('BrandManager caching', () => {
  let manager: BrandManager;
  let relationshipDeclarations: Map<string, number>;

  const createManager = () => new BrandManager({
    allowDevelopmentDomains: true,
    observeRelationshipDeclaration: async (declaration) => {
      const key = [
        declaration.houseDomain.toLowerCase(),
        declaration.leafDomain.toLowerCase(),
        declaration.brandId,
      ].join('|');
      if (declaration.effectiveAt) {
        const declaredAt = Date.parse(declaration.effectiveAt);
        relationshipDeclarations.set(key, declaredAt);
        return declaredAt;
      }
      const firstObserved = relationshipDeclarations.get(key);
      if (firstObserved !== undefined) return firstObserved;
      const observedAt = Date.now();
      relationshipDeclarations.set(key, observedAt);
      return observedAt;
    },
  });

  beforeEach(() => {
    relationshipDeclarations = new Map();
    manager = createManager();
    vi.clearAllMocks();
  });

  afterEach(() => {
    manager.clearCache();
    vi.useRealTimers();
  });

  it.each(['house_redirect', 'authoritative_location'] as const)(
    'retains the full terminal entry after a %s document',
    async variant => {
      const entry = {
        id: 'acme', names: [{ en: 'Acme' }],
        properties: [{ type: 'website', identifier: 'acme.example', relationship: 'owned' }],
        tagline: [{ en: 'Made for everyday' }],
        fonts: { primary: { family: 'Example Sans' } },
        tone: { voice: 'Warm and direct' },
      };
      mockedSafeFetch.mockResolvedValueOnce({
        status: 200,
        data: Buffer.from(JSON.stringify(variant === 'house_redirect'
          ? { house: 'nova-brands.example' }
          : { authoritative_location: 'https://assets.example/acme/brand.json' })),
      }).mockResolvedValueOnce({
        status: 200,
        data: Buffer.from(JSON.stringify({
          version: '1.0', house: { domain: variant === 'house_redirect' ? 'nova-brands.example' : 'acme.example', name: 'Nova Brands' },
          brands: [entry],
        })),
      });

      const resolved = await manager.resolveBrand('acme.example');

      expect(resolved?.brand).toEqual(entry);
      expect(resolved?.brand_manifest).toMatchObject({ fonts: entry.fonts, tagline: entry.tagline, tone: entry.tone });
      expect(resolved?.brand_manifest).not.toHaveProperty('id');
    },
  );

  it('retains the full canonical brand document independently of its creative manifest', async () => {
    const document = {
      version: '1.0', id: 'acme', names: [{ en: 'Acme' }],
      tagline: [{ en: 'Made for everyday' }], colors: { primary: '#047857' },
    };
    mockedSafeFetch.mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(document)) });

    const resolved = await manager.resolveBrand('acme.example');
    expect(resolved?.brand).toEqual(document);
    expect(resolved?.brand_manifest).toEqual({ tagline: document.tagline, colors: document.colors });
  });

  it('omits an entry that would contradict the existing live identity selection', async () => {
    mockedSafeFetch.mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify({
      version: '1.0', house: { domain: 'nova-brands.example', name: 'Nova Brands' },
      brands: [
        { id: 'nova', names: [{ en: 'Nova Brands' }], keller_type: 'master' },
        { id: 'spark', names: [{ en: 'Spark' }], url: 'https://nova-brands.example' },
      ],
    })) });

    const resolved = await manager.resolveBrand('nova-brands.example');
    expect(resolved?.canonical_id).toBe('nova');
    expect(resolved?.brand).toBeUndefined();
  });

  describe('validateDomain caching', () => {
    it.each([
      '1.2.3.4',
      'co.uk',
      'brand.unknown',
      'brand.localhost',
      'brand.local',
      'brand.10.in-addr.arpa',
      'acme.example',
      'example.com',
    ])('rejects non-production domain %s before network access', async (domain) => {
      const productionManager = new BrandManager();
      const result = await productionManager.validateDomain(domain);
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toMatchObject({ field: 'domain' });
      expect(await productionManager.resolveBrand(domain)).toBeNull();
      expect(mockedSafeFetch).not.toHaveBeenCalled();
    });

    it.each(['nova-motors.com', 'hosted-grader.adcontextprotocol.org', 'github.io'])(
      'still fetches the origin of %s',
      async (domain) => {
        mockedSafeFetch.mockResolvedValue({ status: 404, data: Buffer.from('') } as never);
        await new BrandManager().validateDomain(domain);
        expect(mockedSafeFetch).toHaveBeenCalledWith(
          `https://${domain}/.well-known/brand.json`,
          expect.anything(),
        );
      },
    );

    it('caches successful validation results', async () => {
      const mockBrandJson = {
        $schema: 'https://adcontextprotocol.org/schemas/latest/brand.json',
        version: '1.0',
        house: {
          domain: 'acme.com',
          name: 'Acme Corp',
        },
        brands: [
          {
            id: 'acme',
            names: [{ en: 'Acme' }],
            keller_type: 'master',
          },
        ],
      };

      mockedSafeFetch.mockResolvedValueOnce({
        status: 200,
        data: Buffer.from(JSON.stringify(mockBrandJson)),
      });

      // First call - should fetch
      const result1 = await manager.validateDomain('acme.com');
      expect(result1.valid).toBe(true);
      expect(mockedSafeFetch).toHaveBeenCalledTimes(1);
      expect(mockedSafeFetch).toHaveBeenCalledWith(
        'https://acme.com/.well-known/brand.json',
        expect.objectContaining({
          maxResponseBytes: BRAND_JSON_MAX_RESPONSE_BYTES,
          maxRedirects: 3,
          redirectHostPolicy: 'original-host-and-www',
        }),
      );

      // Second call - should use cache
      const result2 = await manager.validateDomain('acme.com');
      expect(result2.valid).toBe(true);
      expect(mockedSafeFetch).toHaveBeenCalledTimes(1); // Still 1

      // Results should be identical
      expect(result1.variant).toBe(result2.variant);
    });

    it('caches failed lookups separately', async () => {
      mockedSafeFetch.mockResolvedValueOnce({
        status: 404,
        data: null,
      });

      // First call - should fetch and fail
      const result1 = await manager.validateDomain('missing.com');
      expect(result1.valid).toBe(false);
      expect(result1.raw_data).toBeUndefined();
      expect(mockedSafeFetch).toHaveBeenCalledTimes(1);

      // Second call - should use failed lookup cache
      const result2 = await manager.validateDomain('missing.com');
      expect(result2.valid).toBe(false);
      expect(mockedSafeFetch).toHaveBeenCalledTimes(1); // Still 1
    });

    it('accepts a portfolio attributed to the validated www redirect target', async () => {
      const portfolio = {
        $schema: 'https://adcontextprotocol.org/schemas/latest/brand.json',
        version: '1.0',
        house: {
          domain: 'www.example.com',
          name: 'Example House',
        },
        brands: [{
          id: 'example',
          names: [{ en: 'Example' }],
          keller_type: 'master',
        }],
      };
      mockedSafeFetch.mockResolvedValueOnce({
        status: 200,
        data: Buffer.from(JSON.stringify(portfolio)),
        url: 'https://www.example.com/.well-known/brand.json',
      });

      const result = await manager.resolveBrand('example.com');

      expect(result).toMatchObject({
        canonical_id: 'example',
        house_domain: 'www.example.com',
        relationship_trust: 'inline',
      });
    });

    it('bypasses cache with skipCache option', async () => {
      const mockBrandJson = {
        $schema: 'https://adcontextprotocol.org/schemas/latest/brand.json',
        version: '1.0',
        house: {
          domain: 'fresh.com',
          name: 'Fresh Corp',
        },
        brands: [
          {
            id: 'fresh',
            names: [{ en: 'Fresh' }],
            keller_type: 'master',
          },
        ],
      };

      mockedSafeFetch.mockResolvedValue({
        status: 200,
        data: Buffer.from(JSON.stringify(mockBrandJson)),
      });

      // First call
      await manager.validateDomain('fresh.com');
      expect(mockedSafeFetch).toHaveBeenCalledTimes(1);

      // Second call with skipCache - should fetch again
      await manager.validateDomain('fresh.com', { skipCache: true });
      expect(mockedSafeFetch).toHaveBeenCalledTimes(2);
    });

    it('retains a prior positive cache while exposing the latest fresh failure', async () => {
      const validDocument = {
        id: 'stable',
        names: [{ en: 'Stable' }],
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(validDocument)) })
        .mockResolvedValueOnce({ status: 503, data: Buffer.from('unavailable') });

      expect((await manager.validateDomain('stable.example')).valid).toBe(true);
      expect((await manager.validateDomain('stable.example', { skipCache: true })).valid).toBe(false);
      expect((await manager.validateDomain('stable.example')).valid).toBe(true);
      expect(mockedSafeFetch).toHaveBeenCalledTimes(2);
    });

    it('rejects non-hostname lookup inputs without issuing a request', async () => {
      const result = await manager.validateDomain('public.example:8443/admin?probe=true');

      expect(result.valid).toBe(false);
      expect(result.errors).toEqual(expect.arrayContaining([
        expect.objectContaining({ field: 'domain' }),
      ]));
      expect(mockedSafeFetch).not.toHaveBeenCalled();
    });

    // Agents pass through whatever identifier a human gave them.
    it.each(['https://acme.example', 'https://acme.example/', 'ACME.example'])(
      'accepts %s as the acme.example lookup',
      async (input) => {
        const canonical = { id: 'acme', names: [{ en: 'Acme' }] };
        mockedSafeFetch.mockResolvedValueOnce({
          status: 200,
          data: Buffer.from(JSON.stringify(canonical)),
        });

        expect((await manager.resolveBrand(input))?.canonical_domain).toBe('acme.example');
        expect(mockedSafeFetch).toHaveBeenCalledWith(
          'https://acme.example/.well-known/brand.json',
          expect.anything(),
        );
      },
    );

    it('reports body-free diagnostics scoped to each resolution', async () => {
      const oversized = {
        id: 'oversized',
        names: [{ en: 'Oversized' }],
        description: 'x'.repeat(1024),
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(oversized)) })
        .mockResolvedValueOnce({ status: 503, data: Buffer.from('unavailable') });

      const resolved = await manager.resolveBrandWithDiagnostics('body.example');
      expect(resolved.brand?.canonical_id).toBe('oversized');
      expect(resolved.last_attempt).not.toHaveProperty('raw_data');

      const failed = await manager.resolveBrandWithDiagnostics('other.example');
      expect(failed.brand).toBeNull();
      expect(failed.last_attempt).toMatchObject({
        domain: 'other.example',
        status_code: 503,
      });
    });

    it('promotes the narrow legacy portfolio shape without inventing trust relationships', async () => {
      const legacyBrandJson = {
        $schema: 'https://schemas.adcontextprotocol.org/brand/v1/brand.json',
        name: 'Example House',
        domain: 'example.com',
        legal_operator: {
          name: 'Example LLC',
          domain: 'example.com',
          relationship: 'registered_account_operator',
        },
        brands: [
          {
            id: 'example',
            name: 'Example',
            properties: [
              { type: 'website', identifier: 'example.com', relationship: 'owned' },
              { type: 'website', identifier: 'alias.example' },
              { type: 'website', identifier: 'distribution.example', relationship: 'direct' },
            ],
          },
          {
            id: 'partner',
            name: 'Partner',
            properties: [
              {
                type: 'website',
                identifier: 'partner.com',
                relationship: 'operated_publisher_brand',
              },
            ],
          },
        ],
      };
      mockedSafeFetch.mockResolvedValueOnce({
        status: 200,
        data: Buffer.from(JSON.stringify(legacyBrandJson)),
      });

      const result = await manager.validateDomain('example.com');

      expect(result.valid).toBe(true);
      expect(result.variant).toBe('brand_canonical');
      expect(result.promoted_from_schema).toBe(legacyBrandJson.$schema);
      expect(result.warnings).toEqual(expect.arrayContaining([
        expect.objectContaining({ field: 'brands' }),
        expect.objectContaining({ field: 'legal_operator' }),
      ]));
      const promoted = result.raw_data as Record<string, any>;
      expect(promoted.$schema).toBe('https://adcontextprotocol.org/schemas/v3/brand.json');
      expect(promoted.names).toEqual([{ und: 'Example' }, { und: 'Example House' }]);
      expect(promoted.properties).toEqual([
        { type: 'website', identifier: 'example.com', relationship: 'owned' },
      ]);
      expect(promoted.legacy_properties).toEqual([
        { type: 'website', identifier: 'alias.example' },
        { type: 'website', identifier: 'distribution.example', relationship: 'direct' },
      ]);
      expect(promoted.legacy_metadata.unpromoted_brands[0].id).toBe('partner');
      expect(promoted.legacy_metadata.legal_operator).toEqual(legacyBrandJson.legal_operator);

      const resolved = await manager.resolveBrand('example.com');
      expect(resolved).toMatchObject({
        source: 'brand_json',
        relationship_trust: 'standalone',
        promoted_from_schema: legacyBrandJson.$schema,
      });
      expect(resolved?.migration_warnings?.length).toBeGreaterThan(0);
    });

    it('promotes a leaf-hosted legacy shape to a canonical v3 document', async () => {
      const legacyBrandJson = {
        $schema: 'https://schemas.adcontextprotocol.org/brand/v1/brand.json',
        name: 'Leaf Brand',
        domain: 'leaf.example',
        house: { domain: 'house.example', name: 'Example House' },
        brands: [{
          id: 'leaf',
          name: 'Leaf Brand',
          properties: [
            { type: 'website', identifier: 'leaf.example', relationship: 'owned' },
            {
              type: 'website',
              identifier: 'house.example',
              relationship: 'registered_account_operator',
            },
          ],
        }],
      };
      mockedSafeFetch.mockResolvedValueOnce({
        status: 200,
        data: Buffer.from(JSON.stringify(legacyBrandJson)),
      });

      const result = await manager.validateDomain('leaf.example');

      expect(result.valid).toBe(true);
      expect(result.variant).toBe('brand_canonical');
      expect(result.raw_data).toMatchObject({
        id: 'leaf',
        names: [{ und: 'Leaf Brand' }],
        properties: [{ type: 'website', identifier: 'leaf.example', relationship: 'owned' }],
        legacy_metadata: {
          legacy_house: { domain: 'house.example', name: 'Example House' },
        },
      });
      expect(result.raw_data).not.toHaveProperty('house_domain');
      expect((result.raw_data as Record<string, any>).legacy_properties[0].relationship)
        .toBe('registered_account_operator');
      expect(result.warnings).toContainEqual(expect.objectContaining({
        field: 'house',
        suggestion: expect.stringContaining('brand_refs[]'),
      }));

      const resolved = await manager.resolveBrand('leaf.example');
      expect(resolved?.migration_warnings).toContainEqual(expect.objectContaining({
        field: 'house',
        suggestion: expect.stringContaining('house_domain'),
      }));
    });

    it('rejects ambiguous legacy identity when the origin property is duplicated', async () => {
      const legacyBrandJson = {
        $schema: 'https://schemas.adcontextprotocol.org/brand/v1/brand.json',
        brands: [{
          id: 'ambiguous',
          name: 'Ambiguous',
          properties: [
            { type: 'website', identifier: 'ambiguous.example', relationship: 'owned' },
            { type: 'website', identifier: 'ambiguous.example', relationship: 'owned' },
          ],
        }],
      };
      mockedSafeFetch.mockResolvedValueOnce({
        status: 200,
        data: Buffer.from(JSON.stringify(legacyBrandJson)),
      });

      const result = await manager.validateDomain('ambiguous.example');

      expect(result.valid).toBe(false);
      expect(result.warnings).toEqual(expect.arrayContaining([
        expect.objectContaining({
          field: 'brands',
          message: expect.stringContaining('found 2'),
        }),
      ]));
      // The document was returned untouched, so nothing was promoted.
      expect(result.promoted_from_schema).toBeUndefined();
    });

    // `relationship` defaults to owned in the schema and postdates these
    // documents, so a v1 property that omits it is an ownership claim.
    it('promotes a legacy origin property that omits relationship', async () => {
      const legacyBrandJson = {
        $schema: 'https://schemas.adcontextprotocol.org/brand/v1/brand.json',
        brands: [{
          id: 'implicit',
          name: 'Implicit Owner',
          properties: [{ type: 'website', identifier: 'implicit.example' }],
        }],
      };
      mockedSafeFetch.mockResolvedValueOnce({
        status: 200,
        data: Buffer.from(JSON.stringify(legacyBrandJson)),
      });

      const result = await manager.validateDomain('implicit.example');

      expect(result.valid).toBe(true);
      expect(result.variant).toBe('brand_canonical');
      expect(result.promoted_from_schema).toBe('https://schemas.adcontextprotocol.org/brand/v1/brand.json');
      expect(result.raw_data).toMatchObject({
        id: 'implicit',
        names: [{ und: 'Implicit Owner' }],
      });
    });

    it.each([
      {
        label: 'a forbidden canonical brand_refs field',
        document: {
          id: 'leaf',
          names: [{ en: 'Leaf' }],
          brand_refs: [{ domain: 'child.example', brand_id: 'child' }],
        },
      },
      {
        label: 'an unsupported property relationship',
        document: {
          id: 'leaf',
          names: [{ en: 'Leaf' }],
          properties: [{ type: 'website', identifier: 'leaf.example', relationship: 'bogus' }],
        },
      },
    ])('rejects v3 documents containing $label', async ({ document }) => {
      mockedSafeFetch.mockResolvedValueOnce({
        status: 200,
        data: Buffer.from(JSON.stringify(document)),
      });

      const result = await manager.validateDomain('leaf.example');

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.raw_data).toBeUndefined();
    });

    it('does not retain an invalid parsed document in the failed cache', async () => {
      const invalidDocument = {
        id: 'invalid',
        names: [{ en: 'Invalid' }],
        properties: [{ type: 'website', identifier: 'invalid.example', relationship: 'bogus' }],
        attacker_padding: 'x'.repeat(64 * 1024),
      };
      mockedSafeFetch.mockResolvedValueOnce({
        status: 200,
        data: Buffer.from(JSON.stringify(invalidDocument)),
      });

      const first = await manager.validateDomain('invalid.example');
      const cached = await manager.validateDomain('invalid.example');

      expect(first.valid).toBe(false);
      expect(first.raw_data).toBeUndefined();
      expect(cached.raw_data).toBeUndefined();
      expect(mockedSafeFetch).toHaveBeenCalledTimes(1);
    });

    it('rejects a House Portfolio whose house.domain is not bound to the TLS origin', async () => {
      const forgedPortfolio = {
        house: { domain: 'trusted.example', name: 'Trusted House' },
        brands: [{
          id: 'evil',
          names: [{ en: 'Evil' }],
          properties: [{ type: 'website', identifier: 'evil.example', relationship: 'owned' }],
        }],
      };
      mockedSafeFetch.mockResolvedValueOnce({
        status: 200,
        data: Buffer.from(JSON.stringify(forgedPortfolio)),
      });

      const result = await manager.validateDomain('evil.example');

      expect(result.valid).toBe(false);
      expect(result.errors).toContainEqual(expect.objectContaining({ field: 'house.domain' }));
    });
  });

  describe('UTF-8 encoding', () => {
    it('preserves non-ASCII characters from brand.json', async () => {
      const mockBrandJson = {
        $schema: 'https://adcontextprotocol.org/schemas/latest/brand.json',
        version: '1.0',
        house: {
          domain: 'marabou.se',
          name: 'Marabou',
        },
        brands: [
          {
            id: 'marabou',
            names: [{ sv: 'Marabou' }],
            keller_type: 'master',
            brand_manifest: {
              description: 'Sveriges mest älskade choklad för alla smaker och tillfällen.',
            },
          },
        ],
      };

      mockedSafeFetch.mockResolvedValueOnce({
        status: 200,
        data: Buffer.from(JSON.stringify(mockBrandJson), 'utf-8'),
      });

      const result = await manager.validateDomain('marabou.se');
      expect(result.valid).toBe(true);
      const portfolio = result.raw_data as typeof mockBrandJson;
      expect(portfolio.brands[0].brand_manifest.description).toBe(
        'Sveriges mest älskade choklad för alla smaker och tillfällen.'
      );
    });
  });

  describe('resolveBrand caching', () => {
    it('caches brand resolution results', async () => {
      const mockBrandJson = {
        $schema: 'https://adcontextprotocol.org/schemas/latest/brand.json',
        version: '1.0',
        house: {
          domain: 'example.com',
          name: 'Example Corp',
        },
        brands: [
          {
            id: 'example',
            names: [{ en: 'Example' }],
            keller_type: 'master',
          },
        ],
      };

      mockedSafeFetch.mockResolvedValue({
        status: 200,
        data: Buffer.from(JSON.stringify(mockBrandJson)),
      });

      // First call - should fetch
      const result1 = await manager.resolveBrand('example.com');
      expect(result1).not.toBeNull();
      expect(result1?.brand_name).toBe('Example');

      // Clear call count but not caches
      vi.clearAllMocks();

      // Second call - should use cache
      const result2 = await manager.resolveBrand('example.com');
      expect(result2).not.toBeNull();
      expect(result2?.brand_name).toBe('Example');
      expect(mockedSafeFetch).not.toHaveBeenCalled(); // Should not fetch
    });

    it('caches null results for failed resolutions', async () => {
      mockedSafeFetch.mockResolvedValueOnce({
        status: 404,
        data: null,
      });

      // First call - should fail
      const result1 = await manager.resolveBrand('notfound.com');
      expect(result1).toBeNull();

      vi.clearAllMocks();

      // Second call - should use cache (no fetch)
      const result2 = await manager.resolveBrand('notfound.com');
      expect(result2).toBeNull();
      expect(mockedSafeFetch).not.toHaveBeenCalled();
    });

    it('expires a resolution miss with its failed validation cache', async () => {
      vi.useFakeTimers();
      mockedSafeFetch.mockResolvedValue({ status: 404, data: null });

      expect(await manager.resolveBrand('new-origin.example')).toBeNull();
      expect(await manager.resolveBrand('new-origin.example')).toBeNull();
      expect(mockedSafeFetch).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(BRAND_MANAGER_CACHE_TTL_SECONDS.negative * 1000 + 1);
      expect(await manager.resolveBrand('new-origin.example')).toBeNull();
      expect(mockedSafeFetch).toHaveBeenCalledTimes(2);
    });

    it('bypasses cache with skipCache option', async () => {
      const mockBrandJson = {
        $schema: 'https://adcontextprotocol.org/schemas/latest/brand.json',
        version: '1.0',
        house: {
          domain: 'bypass.com',
          name: 'Bypass Corp',
        },
        brands: [
          {
            id: 'bypass',
            names: [{ en: 'Bypass' }],
            keller_type: 'master',
          },
        ],
      };

      mockedSafeFetch.mockResolvedValue({
        status: 200,
        data: Buffer.from(JSON.stringify(mockBrandJson)),
      });

      // First call
      await manager.resolveBrand('bypass.com');

      vi.clearAllMocks();

      // Second call with skipCache
      await manager.resolveBrand('bypass.com', { skipCache: true });
      expect(mockedSafeFetch).toHaveBeenCalled();
    });

    it('does not replace a positive resolution cache on a transient fresh failure', async () => {
      const canonical = { id: 'stable', names: [{ en: 'Stable' }] };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({ status: 503, data: Buffer.from('unavailable') });

      expect((await manager.resolveBrand('stable.example'))?.brand_name).toBe('Stable');
      expect(await manager.resolveBrand('stable.example', { skipCache: true })).toBeNull();
      expect((await manager.resolveBrand('stable.example'))?.brand_name).toBe('Stable');
      expect(mockedSafeFetch).toHaveBeenCalledTimes(2);
    });

    it('reports the terminal redirect attempt that ended the resolution', async () => {
      const redirect = { house: 'house.example' };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(redirect)) })
        .mockResolvedValueOnce({ status: 503, data: Buffer.from('unavailable') });

      const resolution = await manager.resolveBrandWithDiagnostics('leaf.example', { skipCache: true });

      expect(resolution.brand).toBeNull();
      expect(resolution.last_attempt).toMatchObject({
        valid: false,
        domain: 'house.example',
        status_code: 503,
      });
    });

    it('resolves a v3 Brand Canonical Document', async () => {
      const canonical = {
        $schema: 'https://adcontextprotocol.org/schemas/v3/brand.json',
        id: 'leaf',
        names: [{ en: 'Leaf Brand' }],
        house_domain: 'house.example',
        description: 'Leaf-owned identity',
        properties: [{ type: 'website', identifier: 'leaf.example', relationship: 'owned' }],
      };
      mockedSafeFetch.mockResolvedValueOnce({
        status: 200,
        data: Buffer.from(JSON.stringify(canonical)),
      });

      const result = await manager.resolveBrand('leaf.example');

      expect(result).toMatchObject({
        canonical_id: 'leaf',
        canonical_domain: 'leaf.example',
        brand_name: 'Leaf Brand',
        claimed_house_domain: 'house.example',
        relationship_trust: 'unverifiable',
        source: 'brand_json',
        brand_manifest: { description: 'Leaf-owned identity' },
      });
      expect(result?.house_domain).toBeUndefined();
      expect(result?.brand_manifest).not.toHaveProperty('house_domain');
      expect(result?.brand_manifest).not.toHaveProperty('$schema');
    });

    it('marks a valid house portfolio without reciprocity as leaf_only', async () => {
      const canonical = {
        id: 'leaf',
        names: [{ en: 'Leaf Brand' }],
        house_domain: 'house.example',
      };
      const silentPortfolio = {
        house: { domain: 'house.example', name: 'Example House' },
        brand_refs: [{ domain: 'different.example', brand_id: 'different' }],
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(silentPortfolio)) });

      const result = await manager.resolveBrand('leaf.example');

      expect(result).toMatchObject({
        claimed_house_domain: 'house.example',
        relationship_trust: 'leaf_only',
      });
      expect(result?.house_domain).toBeUndefined();
    });

    it('marks a failed house fetch as unverifiable', async () => {
      const canonical = {
        id: 'leaf',
        names: [{ en: 'Leaf Brand' }],
        house_domain: 'house.example',
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({ status: 503, data: Buffer.from('unavailable') });

      const result = await manager.resolveBrand('leaf.example');

      expect(result).toMatchObject({
        claimed_house_domain: 'house.example',
        relationship_trust: 'unverifiable',
      });
    });

    it('marks a house redirect loop as unverifiable', async () => {
      const canonical = {
        id: 'leaf',
        names: [{ en: 'Leaf Brand' }],
        house_domain: 'house.example',
      };
      const loop = { house: 'house.example' };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(loop)) });

      const result = await manager.resolveBrand('leaf.example');

      expect(result).toMatchObject({
        claimed_house_domain: 'house.example',
        relationship_trust: 'unverifiable',
      });
      expect(mockedSafeFetch).toHaveBeenCalledTimes(2);
    });

    it('follows a house brand_refs pointer only to the matching canonical brand', async () => {
      const portfolio = {
        $schema: 'https://adcontextprotocol.org/schemas/v3/brand.json',
        house: { domain: 'house.example', name: 'Example House' },
        brand_refs: [{ domain: 'leaf.example', brand_id: 'leaf' }],
      };
      const canonical = {
        $schema: 'https://adcontextprotocol.org/schemas/v3/brand.json',
        id: 'leaf',
        names: [{ en: 'Leaf Brand' }],
        house_domain: 'house.example',
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) });

      const result = await manager.resolveBrandRef({
        domain: 'house.example',
        brand_id: 'leaf',
      });

      expect(result).toMatchObject({
        canonical_id: 'leaf',
        canonical_domain: 'leaf.example',
        brand_name: 'Leaf Brand',
        house_domain: 'house.example',
        claimed_house_domain: 'house.example',
        relationship_trust: 'mutual',
        source: 'brand_json',
      });
      expect(mockedSafeFetch).toHaveBeenCalledTimes(2);
    });

    it('marks a one-sided house pointer as house_only without trusting parentage', async () => {
      const portfolio = {
        house: { domain: 'house.example', name: 'Example House' },
        brand_refs: [{ domain: 'leaf.example', brand_id: 'leaf' }],
      };
      const standaloneLeaf = {
        id: 'leaf',
        names: [{ en: 'Leaf Brand' }],
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(standaloneLeaf)) });

      const result = await manager.resolveBrandRef({
        domain: 'house.example',
        brand_id: 'leaf',
      });

      expect(result).toMatchObject({
        relationship_trust: 'house_only',
        canonical_domain: 'leaf.example',
      });
      expect(result?.house_domain).toBeUndefined();
      expect(result?.claimed_house_domain).toBeUndefined();
    });

    it('verifies a direct canonical house claim through reciprocal brand_refs', async () => {
      const canonical = {
        id: 'leaf',
        names: [{ en: 'Leaf Brand' }],
        house_domain: 'house.example',
      };
      const portfolio = {
        house: { domain: 'house.example', name: 'Example House' },
        brand_refs: [{ domain: 'leaf.example', brand_id: 'leaf' }],
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) });

      const result = await manager.resolveBrand('leaf.example');

      expect(result).toMatchObject({
        house_domain: 'house.example',
        claimed_house_domain: 'house.example',
        house_name: 'Example House',
        relationship_trust: 'mutual',
      });
    });

    it('retains cached mutual trust when a fresh reciprocal check is temporarily unavailable', async () => {
      const canonical = {
        id: 'leaf',
        names: [{ en: 'Leaf Brand' }],
        house_domain: 'house.example',
      };
      const portfolio = {
        house: { domain: 'house.example', name: 'Example House' },
        brand_refs: [{ domain: 'leaf.example', brand_id: 'leaf' }],
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({ status: 503, data: Buffer.from('temporarily unavailable') });

      expect(await manager.resolveBrand('leaf.example')).toMatchObject({
        relationship_trust: 'mutual',
        house_domain: 'house.example',
      });
      expect(await manager.resolveBrand('leaf.example', { skipCache: true })).toMatchObject({
        relationship_trust: 'mutual',
        house_domain: 'house.example',
      });

      vi.clearAllMocks();
      expect(await manager.resolveBrand('leaf.example')).toMatchObject({
        relationship_trust: 'mutual',
        house_domain: 'house.example',
      });
      expect(mockedSafeFetch).not.toHaveBeenCalled();
    });

    it('replaces cached mutual trust when the house returns a definitive non-portfolio document', async () => {
      const canonical = {
        id: 'leaf',
        names: [{ en: 'Leaf Brand' }],
        house_domain: 'house.example',
      };
      const portfolio = {
        house: { domain: 'house.example', name: 'Example House' },
        brand_refs: [{ domain: 'leaf.example', brand_id: 'leaf' }],
      };
      const replacement = { id: 'house', names: [{ en: 'House' }] };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(replacement)) });

      expect(await manager.resolveBrand('leaf.example')).toMatchObject({
        relationship_trust: 'mutual',
      });
      expect(await manager.resolveBrand('leaf.example', { skipCache: true })).toMatchObject({
        relationship_trust: 'unverifiable',
      });

      vi.clearAllMocks();
      expect(await manager.resolveBrand('leaf.example')).toMatchObject({
        relationship_trust: 'unverifiable',
      });
      expect(mockedSafeFetch).not.toHaveBeenCalled();
    });

    it('verifies a canonical house claim through an authoritative_location portfolio', async () => {
      const canonical = {
        id: 'leaf',
        names: [{ en: 'Leaf Brand' }],
        house_domain: 'house.example',
      };
      const pointer = {
        authoritative_location: 'https://cdn.house.example/portfolio/brand.json',
      };
      const portfolio = {
        house: { domain: 'house.example', name: 'Example House' },
        brand_refs: [{ domain: 'leaf.example', brand_id: 'leaf' }],
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(pointer)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) });

      const result = await manager.resolveBrand('leaf.example');

      expect(result).toMatchObject({
        house_domain: 'house.example',
        claimed_house_domain: 'house.example',
        house_name: 'Example House',
        relationship_trust: 'mutual',
      });
      expect(mockedSafeFetch).toHaveBeenNthCalledWith(
        3,
        pointer.authoritative_location,
        expect.objectContaining({
          maxResponseBytes: BRAND_JSON_MAX_RESPONSE_BYTES,
          maxRedirects: 0,
        }),
      );
    });

    it('fetches authoritative_location at the exact published URL', async () => {
      const pointer = {
        authoritative_location: 'https://cdn.example/custom/brand.json',
      };
      const canonical = {
        id: 'cdn_brand',
        names: [{ en: 'CDN Brand' }],
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(pointer)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) });

      const result = await manager.resolveBrand('origin.example');

      expect(result).toMatchObject({
        canonical_id: 'cdn_brand',
        canonical_domain: 'origin.example',
        relationship_trust: 'standalone',
      });
      expect(mockedSafeFetch).toHaveBeenNthCalledWith(
        2,
        'https://cdn.example/custom/brand.json',
        expect.objectContaining({
          maxResponseBytes: BRAND_JSON_MAX_RESPONSE_BYTES,
          maxRedirects: 0,
        })
      );
    });

    it('refuses an HTTP redirect from authoritative_location', async () => {
      const pointer = {
        authoritative_location: 'https://cdn.example/custom/brand.json',
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(pointer)) })
        .mockResolvedValueOnce({ status: 302, data: Buffer.alloc(0) });

      expect(await manager.resolveBrand('origin.example')).toBeNull();
      expect(mockedSafeFetch).toHaveBeenNthCalledWith(
        2,
        pointer.authoritative_location,
        expect.objectContaining({ maxRedirects: 0 }),
      );
    });

    // The schema documents central hosting as the use for authoritative_location
    // ("hosted at the brand's own /.well-known/brand.json or via
    // authoritative_location indirection"), so an off-site target resolves —
    // but it has to be consistent with the domain it answers for.
    it('does not adopt an off-site document that names other domains as its own', async () => {
      const pointer = { authoritative_location: 'https://victim.example/.well-known/brand.json' };
      const victimCanonical = {
        id: 'victim',
        names: [{ en: 'Victim Brand' }],
        properties: [{ type: 'website', identifier: 'victim.example', relationship: 'owned' }],
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(pointer)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(victimCanonical)) });

      expect(await manager.resolveBrand('evil.example')).toBeNull();
    });

    it('resolves an off-site document that names the requested domain', async () => {
      const pointer = { authoritative_location: 'https://cdn.provider.example/brands/acme.json' };
      const canonical = {
        id: 'acme',
        names: [{ en: 'Acme' }],
        properties: [
          { type: 'website', identifier: 'acme.example', relationship: 'owned' },
          { type: 'website', identifier: 'acme.co.uk', relationship: 'owned' },
        ],
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(pointer)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) });

      expect(await manager.resolveBrand('acme.example')).toMatchObject({
        canonical_id: 'acme',
        canonical_domain: 'acme.example',
        brand_name: 'Acme',
      });
    });

    it('resolves a centrally hosted document that declares no websites', async () => {
      const pointer = { authoritative_location: 'https://cdn.provider.example/brands/minimal.json' };
      const canonical = { id: 'minimal', names: [{ en: 'Minimal' }] };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(pointer)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) });

      expect(await manager.resolveBrand('minimal.example')).toMatchObject({
        canonical_id: 'minimal',
        canonical_domain: 'minimal.example',
      });
    });

    it('accepts a same-site authoritative_location that names other domains', async () => {
      const pointer = { authoritative_location: 'https://cdn.acme.example/brand.json' };
      const canonical = {
        id: 'acme',
        names: [{ en: 'Acme' }],
        properties: [{ type: 'website', identifier: 'acme-shop.example', relationship: 'owned' }],
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(pointer)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) });

      expect(await manager.resolveBrand('acme.example')).toMatchObject({ canonical_id: 'acme' });
    });

    it('does not follow brand_refs from a portfolio forged for another house origin', async () => {
      const forgedPortfolio = {
        house: { domain: 'trusted.example', name: 'Trusted House' },
        brand_refs: [{ domain: 'leaf.example', brand_id: 'leaf' }],
      };
      mockedSafeFetch.mockResolvedValueOnce({
        status: 200,
        data: Buffer.from(JSON.stringify(forgedPortfolio)),
      });

      const result = await manager.resolveBrandRef({
        domain: 'evil.example',
        brand_id: 'leaf',
      });

      expect(result).toBeNull();
      expect(mockedSafeFetch).toHaveBeenCalledTimes(1);
    });
  });

  // brand.json trust invariant: relationship trust requires reciprocation.
  // A House Redirect is the leaf's one-sided claim, so the named house's
  // document must name the leaf before its identity can answer for the leaf.
  describe('house redirect reciprocation', () => {
    const redirect = { house: 'house.example' };

    it('does not hand a house master brand to a domain the house never names', async () => {
      const portfolio = {
        house: { domain: 'house.example', name: 'Example House' },
        brands: [{
          id: 'house_master',
          names: [{ en: 'Example House' }],
          keller_type: 'master',
          properties: [{ type: 'website', identifier: 'house.example', relationship: 'owned' }],
        }],
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(redirect)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) });

      const result = await manager.resolveBrand('squatter.example');

      expect(result).toMatchObject({
        canonical_id: 'squatter.example',
        canonical_domain: 'squatter.example',
        claimed_house_domain: 'house.example',
        relationship_trust: 'leaf_only',
      });
      expect(result?.house_domain).toBeUndefined();
      expect(result?.names).toBeUndefined();
    });

    it('resolves a redirect the house reciprocates with an owned property', async () => {
      const portfolio = {
        house: { domain: 'house.example', name: 'Example House' },
        brands: [{
          id: 'regional',
          names: [{ en: 'Regional Brand' }],
          properties: [{ type: 'website', identifier: 'regional.example', relationship: 'owned' }],
        }],
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(redirect)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) });

      expect(await manager.resolveBrand('regional.example')).toMatchObject({
        canonical_id: 'regional',
        brand_name: 'Regional Brand',
        house_domain: 'house.example',
        relationship_trust: 'inline',
      });
    });

    it('treats a monetization property as a path to inventory, not an identity', async () => {
      const portfolio = {
        house: { domain: 'house.example', name: 'Example House' },
        brands: [{
          id: 'network',
          names: [{ en: 'Ad Network' }],
          properties: [{ type: 'website', identifier: 'publisher.example', relationship: 'delegated' }],
        }],
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(redirect)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) });

      const result = await manager.resolveBrand('publisher.example');

      expect(result).toMatchObject({
        canonical_id: 'publisher.example',
        relationship_trust: 'leaf_only',
      });
      expect(result?.brand_name).not.toBe('Ad Network');
    });

    it('does not hand a house canonical document to an unnamed domain', async () => {
      const houseCanonical = {
        id: 'house_brand',
        names: [{ en: 'House Brand' }],
        properties: [{ type: 'website', identifier: 'house.example', relationship: 'owned' }],
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(redirect)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(houseCanonical)) });

      const result = await manager.resolveBrand('squatter.example');

      expect(result).toMatchObject({
        canonical_id: 'squatter.example',
        claimed_house_domain: 'house.example',
        relationship_trust: 'leaf_only',
      });
      expect(result?.brand_name).not.toBe('House Brand');
    });

    it('resolves a redirect to a house canonical document that names the leaf', async () => {
      const houseCanonical = {
        id: 'house_brand',
        names: [{ en: 'House Brand' }],
        properties: [
          { type: 'website', identifier: 'house.example', relationship: 'owned' },
          { type: 'website', identifier: 'legacy.example', relationship: 'owned' },
        ],
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(redirect)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(houseCanonical)) });

      expect(await manager.resolveBrand('legacy.example')).toMatchObject({
        canonical_id: 'house_brand',
        brand_name: 'House Brand',
      });
    });

    it('keeps a redirected brand agent pointer without adopting the house identity', async () => {
      const agentDocument = {
        brand_agent: { id: 'house_agent', url: 'https://agent.house.example/mcp' },
      };
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(redirect)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(agentDocument)) });

      expect(await manager.resolveBrand('squatter.example')).toMatchObject({
        canonical_id: 'squatter.example',
        canonical_domain: 'squatter.example',
        brand_agent_url: 'https://agent.house.example/mcp',
        claimed_house_domain: 'house.example',
        relationship_trust: 'leaf_only',
      });
    });
  });

  describe('mutual trust aging', () => {
    const canonical = {
      id: 'leaf',
      names: [{ en: 'Leaf Brand' }],
      house_domain: 'house.example',
    };
    const portfolio = {
      house: { domain: 'house.example', name: 'Example House' },
      brand_refs: [{ domain: 'leaf.example', brand_id: 'leaf' }],
    };

    it('stamps a mutual edge with the time both sides were seen', async () => {
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) });

      const result = await manager.resolveBrand('leaf.example');

      expect(result?.relationship_trust).toBe('mutual');
      expect(Date.parse(result?.relationship_verified_at ?? '')).toBeGreaterThan(0);
      expect(Date.parse(result?.relationship_declared_at ?? '')).toBeGreaterThan(0);
    });

    it('exposes effective_at as the declaration clock', async () => {
      const effectiveAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({
          status: 200,
          data: Buffer.from(JSON.stringify({
            ...portfolio,
            brand_refs: [{ ...portfolio.brand_refs[0], effective_at: effectiveAt }],
          })),
        });

      const result = await manager.resolveBrand('leaf.example');

      expect(result?.relationship_trust).toBe('mutual');
      expect(result?.relationship_declared_at).toBe(effectiveAt);
    });

    it('degrades a reciprocal declaration older than 180 days to leaf_only', async () => {
      const effectiveAt = new Date(Date.now() - 181 * 24 * 60 * 60 * 1000).toISOString();
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({
          status: 200,
          data: Buffer.from(JSON.stringify({
            ...portfolio,
            brand_refs: [{ ...portfolio.brand_refs[0], effective_at: effectiveAt }],
          })),
        });

      const result = await manager.resolveBrand('leaf.example');

      expect(result).toMatchObject({
        relationship_trust: 'leaf_only',
        claimed_house_domain: 'house.example',
        relationship_declared_at: effectiveAt,
      });
      expect(result?.house_domain).toBeUndefined();
      expect(result?.relationship_verified_at).toBeUndefined();
    });

    it('keeps first observation stable across manager instances when effective_at is absent', async () => {
      const hour = 60 * 60 * 1000;
      vi.useFakeTimers();
      try {
        mockedSafeFetch
          .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
          .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) });
        const first = await manager.resolveBrand('leaf.example');

        vi.advanceTimersByTime(30 * 24 * hour);
        manager = createManager();
        mockedSafeFetch
          .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
          .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) });
        const refreshed = await manager.resolveBrand('leaf.example', { skipCache: true });

        expect(refreshed?.relationship_trust).toBe('mutual');
        expect(refreshed?.relationship_declared_at).toBe(first?.relationship_declared_at);
        expect(refreshed?.relationship_verified_at).not.toBe(first?.relationship_verified_at);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not activate a future declaration before its effective time', async () => {
      const effectiveAt = new Date(Date.now() + 4 * 60 * 1000).toISOString();
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({
          status: 200,
          data: Buffer.from(JSON.stringify({
            ...portfolio,
            brand_refs: [{ ...portfolio.brand_refs[0], effective_at: effectiveAt }],
          })),
        });

      const result = await manager.resolveBrand('leaf.example');

      expect(result).toMatchObject({
        relationship_trust: 'leaf_only',
        relationship_declared_at: effectiveAt,
      });
      expect(result?.house_domain).toBeUndefined();
      expect(result?.relationship_verified_at).toBeUndefined();
    });

    it('fails closed when a missing effective_at cannot be durably observed', async () => {
      manager = new BrandManager({
        allowDevelopmentDomains: true,
        observeRelationshipDeclaration: async () => {
          throw new Error('database unavailable');
        },
      });
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) });

      const result = await manager.resolveBrand('leaf.example');

      expect(result?.relationship_trust).toBe('unverifiable');
      expect(result?.house_domain).toBeUndefined();
      expect(result?.relationship_declared_at).toBeUndefined();
    });

    it('can evaluate explicit effective_at while durable storage is unavailable', async () => {
      const effectiveAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      manager = new BrandManager({
        allowDevelopmentDomains: true,
        observeRelationshipDeclaration: async () => {
          throw new Error('database unavailable');
        },
      });
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({
          status: 200,
          data: Buffer.from(JSON.stringify({
            ...portfolio,
            brand_refs: [{ ...portfolio.brand_refs[0], effective_at: effectiveAt }],
          })),
        });

      const result = await manager.resolveBrand('leaf.example');

      expect(result?.relationship_trust).toBe('mutual');
      expect(result?.relationship_declared_at).toBe(effectiveAt);
    });

    it('does not reset the declaration clock when effective_at is later omitted', async () => {
      const hour = 60 * 60 * 1000;
      vi.useFakeTimers();
      try {
        const effectiveAt = new Date(Date.now() - 30 * 24 * hour).toISOString();
        mockedSafeFetch
          .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
          .mockResolvedValueOnce({
            status: 200,
            data: Buffer.from(JSON.stringify({
              ...portfolio,
              brand_refs: [{ ...portfolio.brand_refs[0], effective_at: effectiveAt }],
            })),
          });
        await manager.resolveBrand('leaf.example');

        vi.advanceTimersByTime(30 * 24 * hour);
        manager = createManager();
        mockedSafeFetch
          .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
          .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) });
        const refreshed = await manager.resolveBrand('leaf.example', { skipCache: true });

        expect(refreshed?.relationship_declared_at).toBe(effectiveAt);
      } finally {
        vi.useRealTimers();
      }
    });

    it('applies the declaration ceiling to a cached mutual edge', async () => {
      const hour = 60 * 60 * 1000;
      vi.useFakeTimers();
      try {
        const effectiveAt = new Date(Date.now() - (179 * 24 + 18) * hour).toISOString();
        mockedSafeFetch
          .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
          .mockResolvedValueOnce({
            status: 200,
            data: Buffer.from(JSON.stringify({
              ...portfolio,
              brand_refs: [{ ...portfolio.brand_refs[0], effective_at: effectiveAt }],
            })),
          });
        expect((await manager.resolveBrand('leaf.example'))?.relationship_trust).toBe('mutual');

        vi.advanceTimersByTime(7 * hour);
        const aged = await manager.resolveBrand('leaf.example');

        expect(aged?.relationship_trust).toBe('leaf_only');
        expect(aged?.relationship_declared_at).toBe(effectiveAt);
        expect(aged?.house_domain).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not advance the verification time while reusing a retained edge', async () => {
      mockedSafeFetch
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) })
        .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
        .mockResolvedValueOnce({ status: 503, data: Buffer.from('unavailable') });

      const verified = await manager.resolveBrand('leaf.example');
      const retained = await manager.resolveBrand('leaf.example', { skipCache: true });

      expect(retained?.relationship_trust).toBe('mutual');
      expect(retained?.relationship_verified_at).toBe(verified?.relationship_verified_at);
    });

    it('ages a retained edge out even while refreshes keep the cache entry alive', async () => {
      const hour = 60 * 60 * 1000;
      vi.useFakeTimers();
      try {
        mockedSafeFetch
          .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
          .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(portfolio)) });
        expect((await manager.resolveBrand('leaf.example'))?.relationship_trust).toBe('mutual');

        // A refresh inside the window rewrites the cache entry with a fresh TTL,
        // so the entry outlives the verification it was built from.
        vi.advanceTimersByTime(12 * hour);
        mockedSafeFetch
          .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
          .mockResolvedValueOnce({ status: 503, data: Buffer.from('unavailable') });
        expect(
          (await manager.resolveBrand('leaf.example', { skipCache: true }))?.relationship_trust,
        ).toBe('mutual');

        vi.advanceTimersByTime(13 * hour);
        mockedSafeFetch
          .mockResolvedValueOnce({ status: 200, data: Buffer.from(JSON.stringify(canonical)) })
          .mockResolvedValueOnce({ status: 503, data: Buffer.from('unavailable') });
        const aged = await manager.resolveBrand('leaf.example', { skipCache: true });

        expect(aged).toMatchObject({
          relationship_trust: 'unverifiable',
          claimed_house_domain: 'house.example',
        });
        expect(aged?.house_domain).toBeUndefined();
        expect(aged?.relationship_verified_at).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('House Portfolio canonical_domain (#9034)', () => {
    const portfolioResponse = (portfolio: unknown) => ({
      status: 200,
      data: Buffer.from(JSON.stringify(portfolio)),
    });

    it('uses the requested domain for a brand found by its website, via authoritative_location', async () => {
      mockedSafeFetch
        .mockResolvedValueOnce(portfolioResponse({
          authoritative_location: 'https://assets.example/wonderstruck/brand.json',
        }))
        .mockResolvedValueOnce(portfolioResponse({
          version: '1.0',
          house: { domain: 'wonderstruck.org', name: 'Wonderstruck' },
          brands: [{
            id: 'wonderstruck',
            names: [{ en: 'Wonderstruck' }],
            keller_type: 'master',
            properties: [{ type: 'website', identifier: 'wonderstruck.org', relationship: 'owned' }],
          }],
        }));

      const result = await manager.resolveBrand('wonderstruck.org', { skipCache: true });

      expect(result).toMatchObject({
        canonical_id: 'wonderstruck',
        canonical_domain: 'wonderstruck.org',
        house_domain: 'wonderstruck.org',
        source: 'brand_json',
      });
    });

    it('uses the requested domain for a sub-brand found through a House Redirect', async () => {
      mockedSafeFetch
        .mockResolvedValueOnce(portfolioResponse({ house: 'nova-brands.example' }))
        .mockResolvedValueOnce(portfolioResponse({
          version: '1.0',
          house: { domain: 'nova-brands.example', name: 'Nova Brands' },
          brands: [{
            id: 'spark',
            names: [{ en: 'Spark' }],
            keller_type: 'sub_brand',
            parent_brand: 'nova',
            properties: [{ type: 'website', identifier: 'spark.example' }],
          }],
        }));

      const result = await manager.resolveBrand('Spark.Example');

      expect(result).toMatchObject({
        canonical_id: 'nova#spark',
        canonical_domain: 'spark.example',
        house_domain: 'nova-brands.example',
      });
    });

    it('uses the house domain for the master-brand fallback', async () => {
      mockedSafeFetch.mockResolvedValueOnce(portfolioResponse({
        version: '1.0',
        house: { domain: 'nova-brands.example', name: 'Nova Brands' },
        brands: [{ id: 'nova', names: [{ en: 'Nova Brands' }], keller_type: 'master' }],
      }));

      const result = await manager.resolveBrand('nova-brands.example');

      expect(result).toMatchObject({
        canonical_id: 'nova',
        canonical_domain: 'nova-brands.example',
        house_domain: 'nova-brands.example',
      });
    });

    describe('resolveBrandRef with brand_id', () => {
      const portfolio = {
        version: '1.0',
        house: { domain: 'nova-brands.example', name: 'Nova Brands' },
        brands: [
          { id: 'nova', names: [{ en: 'Nova Brands' }], keller_type: 'master' },
          {
            id: 'spark',
            names: [{ en: 'Spark' }],
            keller_type: 'sub_brand',
            parent_brand: 'nova',
            properties: [
              { type: 'mobile_app', identifier: 'com.spark.app' },
              { type: 'website', identifier: 'sparkstore.example', relationship: 'delegated' },
              { type: 'website', identifier: 'spark-blog.example' },
              { type: 'website', identifier: 'spark.example', primary: true },
            ],
          },
          {
            id: 'ember',
            names: [{ en: 'Ember' }],
            keller_type: 'sub_brand',
            properties: [{ type: 'website', identifier: 'nova-brands.example' }],
          },
          { id: 'glow', names: [{ en: 'Glow' }], keller_type: 'endorsed' },
        ],
      };

      beforeEach(() => {
        mockedSafeFetch.mockResolvedValue(portfolioResponse(portfolio));
      });

      it("uses the brand's primary owned website", async () => {
        const result = await manager.resolveBrandRef({ domain: 'nova-brands.example', brand_id: 'spark' });

        expect(result).toMatchObject({
          canonical_id: 'nova#spark',
          canonical_domain: 'spark.example',
          house_domain: 'nova-brands.example',
        });
      });

      it('uses the requested domain when the brand owns it', async () => {
        const result = await manager.resolveBrandRef({ domain: 'nova-brands.example', brand_id: 'ember' });

        expect(result).toMatchObject({ canonical_id: 'ember', canonical_domain: 'nova-brands.example' });
      });

      it('uses the house domain when the brand names no website', async () => {
        const result = await manager.resolveBrandRef({ domain: 'nova-brands.example', brand_id: 'glow' });

        expect(result).toMatchObject({ canonical_id: 'glow', canonical_domain: 'nova-brands.example' });
      });

      it('agrees with resolving the brand by its own website', async () => {
        const byId = await manager.resolveBrandRef({ domain: 'nova-brands.example', brand_id: 'spark' });
        mockedSafeFetch.mockReset();
        mockedSafeFetch
          .mockResolvedValueOnce(portfolioResponse({ house: 'nova-brands.example' }))
          .mockResolvedValueOnce(portfolioResponse(portfolio));
        const byWebsite = await manager.resolveBrand('spark.example', { skipCache: true });

        expect(byId?.canonical_domain).toBe('spark.example');
        expect(byWebsite?.canonical_domain).toBe(byId?.canonical_domain);
        expect(byWebsite?.canonical_id).toBe(byId?.canonical_id);
      });
    });

    it('returns the resolved sub-brand without a second lookup when brand_id matches canonical_id', async () => {
      mockedSafeFetch
        .mockResolvedValueOnce(portfolioResponse({ house: 'nova-brands.example' }))
        .mockResolvedValueOnce(portfolioResponse({
          version: '1.0',
          house: { domain: 'nova-brands.example', name: 'Nova Brands' },
          brands: [{
            id: 'spark',
            names: [{ en: 'Spark' }],
            parent_brand: 'nova',
            properties: [{ type: 'website', identifier: 'spark.example' }],
          }],
        }));

      const result = await manager.resolveBrandRef({ domain: 'spark.example', brand_id: 'spark' });

      expect(result).toMatchObject({ canonical_id: 'nova#spark', canonical_domain: 'spark.example' });
      expect(mockedSafeFetch).toHaveBeenCalledTimes(2);
    });

    it('does not treat a brand_id as matching canonical_domain', async () => {
      mockedSafeFetch.mockResolvedValue(portfolioResponse({
        version: '1.0',
        id: 'acme',
        names: [{ en: 'Acme' }],
      }));

      expect(await manager.resolveBrandRef({ domain: 'acme.example', brand_id: 'acme.example' })).toBeNull();
      expect(await manager.resolveBrandRef({ domain: 'acme.example', brand_id: 'acme' })).toMatchObject({
        canonical_id: 'acme',
        canonical_domain: 'acme.example',
      });
    });

    it('leaves the Brand Canonical Document path on the requested domain', async () => {
      mockedSafeFetch.mockResolvedValueOnce(portfolioResponse({
        version: '1.0',
        id: 'leaf',
        names: [{ en: 'Leaf Brand' }],
        properties: [{ type: 'website', identifier: 'leaf.example' }],
      }));

      expect(await manager.resolveBrand('leaf.example')).toMatchObject({
        canonical_id: 'leaf',
        canonical_domain: 'leaf.example',
        relationship_trust: 'standalone',
      });
    });
  });

  describe('brand_manifest construction', () => {
    it('populates brand_manifest from flat brand fields (master-brand fallback)', async () => {
      const mockBrandJson = {
        $schema: 'https://adcontextprotocol.org/schemas/latest/brand.json',
        version: '1.0',
        house: {
          domain: 'wonderstruck.org',
          name: 'Wonderstruck',
        },
        brands: [
          {
            id: 'wonderstruck',
            names: [{ en: 'Wonderstruck' }],
            keller_type: 'master',
            description: 'A creative studio',
            target_audience: 'designers',
            tagline: 'Make wonder',
            logos: [{ url: 'https://wonderstruck.org/logo.svg' }],
            colors: { primary: '#ff00ff' },
            fonts: { primary: 'Inter' },
            tone: 'playful',
          },
        ],
      };

      mockedSafeFetch.mockResolvedValue({
        status: 200,
        data: Buffer.from(JSON.stringify(mockBrandJson)),
      });

      const result = await manager.resolveBrand('wonderstruck.org');
      expect(result).not.toBeNull();
      expect(result?.brand_manifest).toBeDefined();
      expect(result?.brand_manifest?.description).toBe('A creative studio');
      expect(result?.brand_manifest?.target_audience).toBe('designers');
      expect(result?.brand_manifest?.tagline).toBe('Make wonder');
      expect(result?.brand_manifest?.logos).toEqual([
        { url: 'https://wonderstruck.org/logo.svg' },
      ]);
      expect(result?.brand_manifest?.colors).toEqual({ primary: '#ff00ff' });
      expect(result?.brand_manifest?.fonts).toEqual({ primary: 'Inter' });
      expect(result?.brand_manifest?.tone).toBe('playful');
    });

    it('strips identity fields from brand_manifest', async () => {
      const mockBrandJson = {
        $schema: 'https://adcontextprotocol.org/schemas/latest/brand.json',
        version: '1.0',
        house: {
          domain: 'acme.com',
          name: 'Acme',
        },
        brands: [
          {
            id: 'acme',
            names: [{ en: 'Acme' }],
            keller_type: 'master',
            parent_brand: 'parent',
            description: 'A brand',
          },
        ],
      };

      mockedSafeFetch.mockResolvedValue({
        status: 200,
        data: Buffer.from(JSON.stringify(mockBrandJson)),
      });

      const result = await manager.resolveBrand('acme.com');
      expect(result?.brand_manifest).toBeDefined();
      expect(result?.brand_manifest).not.toHaveProperty('id');
      expect(result?.brand_manifest).not.toHaveProperty('names');
      expect(result?.brand_manifest).not.toHaveProperty('keller_type');
      expect(result?.brand_manifest).not.toHaveProperty('parent_brand');
      expect(result?.brand_manifest?.description).toBe('A brand');
    });

    it('returns brand_manifest from property-match resolution', async () => {
      const mockBrandJson = {
        $schema: 'https://adcontextprotocol.org/schemas/latest/brand.json',
        version: '1.0',
        house: {
          domain: 'house.com',
          name: 'House',
        },
        brands: [
          {
            id: 'subbrand',
            names: [{ en: 'Sub Brand' }],
            keller_type: 'sub_brand',
            description: 'A sub-brand',
            properties: [{ type: 'website', identifier: 'subbrand.com' }],
          },
        ],
      };

      mockedSafeFetch
        .mockResolvedValueOnce({
          status: 200,
          data: Buffer.from(JSON.stringify({ house: 'house.com' })),
        })
        .mockResolvedValueOnce({
          status: 200,
          data: Buffer.from(JSON.stringify(mockBrandJson)),
        });

      const result = await manager.resolveBrand('subbrand.com');
      expect(result).not.toBeNull();
      expect(result?.brand_manifest).toBeDefined();
      expect(result?.brand_manifest?.description).toBe('A sub-brand');
      // properties is ownership/identity data, not creative payload — must
      // not leak into brand_manifest, which downstream consumers treat as
      // logos/colors/fonts/tone (see services/brand-enrichment.ts).
      expect(result?.brand_manifest).not.toHaveProperty('properties');
    });

    it('merges legacy nested brand_manifest with flat fields', async () => {
      const mockBrandJson = {
        $schema: 'https://adcontextprotocol.org/schemas/latest/brand.json',
        version: '1.0',
        house: {
          domain: 'legacy.com',
          name: 'Legacy',
        },
        brands: [
          {
            id: 'legacy',
            names: [{ en: 'Legacy' }],
            keller_type: 'master',
            description: 'Flat description',
            brand_manifest: {
              legacy_field: 'from-nested',
              description: 'Nested description (should be overridden)',
            },
          },
        ],
      };

      mockedSafeFetch.mockResolvedValue({
        status: 200,
        data: Buffer.from(JSON.stringify(mockBrandJson)),
      });

      const result = await manager.resolveBrand('legacy.com');
      expect(result?.brand_manifest).toBeDefined();
      expect(result?.brand_manifest?.legacy_field).toBe('from-nested');
      // Flat fields take precedence over legacy nested values
      expect(result?.brand_manifest?.description).toBe('Flat description');
    });

    it('omits brand_manifest when no manifest data is present', async () => {
      const mockBrandJson = {
        $schema: 'https://adcontextprotocol.org/schemas/latest/brand.json',
        version: '1.0',
        house: {
          domain: 'minimal.com',
          name: 'Minimal',
        },
        brands: [
          {
            id: 'minimal',
            names: [{ en: 'Minimal' }],
            keller_type: 'master',
          },
        ],
      };

      mockedSafeFetch.mockResolvedValue({
        status: 200,
        data: Buffer.from(JSON.stringify(mockBrandJson)),
      });

      const result = await manager.resolveBrand('minimal.com');
      expect(result).not.toBeNull();
      expect(result?.brand_manifest).toBeUndefined();
    });

    it('populates brand_manifest from resolveBrandRef with brand_id', async () => {
      const mockBrandJson = {
        $schema: 'https://adcontextprotocol.org/schemas/latest/brand.json',
        version: '1.0',
        house: {
          domain: 'multi.com',
          name: 'Multi',
        },
        brands: [
          {
            id: 'brand_a',
            names: [{ en: 'Brand A' }],
            keller_type: 'master',
            description: 'Brand A description',
          },
          {
            id: 'brand_b',
            names: [{ en: 'Brand B' }],
            keller_type: 'sub_brand',
            description: 'Brand B description',
          },
        ],
      };

      mockedSafeFetch.mockResolvedValue({
        status: 200,
        data: Buffer.from(JSON.stringify(mockBrandJson)),
      });

      const result = await manager.resolveBrandRef({
        domain: 'multi.com',
        brand_id: 'brand_b',
      });
      expect(result).not.toBeNull();
      expect(result?.brand_manifest?.description).toBe('Brand B description');
    });
  });

  describe('cache management', () => {
    it('getCacheStats returns correct counts', async () => {
      const mockBrandJson = {
        $schema: 'https://adcontextprotocol.org/schemas/latest/brand.json',
        version: '1.0',
        house: {
          domain: 'stats.com',
          name: 'Stats Corp',
        },
        brands: [
          {
            id: 'stats',
            names: [{ en: 'Stats' }],
            keller_type: 'master',
          },
        ],
      };

      mockedSafeFetch.mockResolvedValue({
        status: 200,
        data: Buffer.from(JSON.stringify(mockBrandJson)),
      });

      // Initial state
      let stats = manager.getCacheStats();
      expect(stats.validation).toBe(0);
      expect(stats.resolution).toBe(0);
      expect(stats.failed).toBe(0);

      // After successful validation
      await manager.validateDomain('stats.com');
      stats = manager.getCacheStats();
      expect(stats.validation).toBe(1);

      // After resolution
      await manager.resolveBrand('stats.com');
      stats = manager.getCacheStats();
      expect(stats.resolution).toBe(1);
    });

    it('clearCache clears all caches', async () => {
      const mockBrandJson = {
        $schema: 'https://adcontextprotocol.org/schemas/latest/brand.json',
        version: '1.0',
        house: {
          domain: 'clear.com',
          name: 'Clear Corp',
        },
        brands: [
          {
            id: 'clear',
            names: [{ en: 'Clear' }],
            keller_type: 'master',
          },
        ],
      };

      mockedSafeFetch.mockResolvedValue({
        status: 200,
        data: Buffer.from(JSON.stringify(mockBrandJson)),
      });

      await manager.validateDomain('clear.com');
      await manager.resolveBrand('clear.com');

      let stats = manager.getCacheStats();
      expect(stats.validation).toBeGreaterThan(0);

      manager.clearCache();

      stats = manager.getCacheStats();
      expect(stats.validation).toBe(0);
      expect(stats.resolution).toBe(0);
      expect(stats.failed).toBe(0);
    });
  });
});
