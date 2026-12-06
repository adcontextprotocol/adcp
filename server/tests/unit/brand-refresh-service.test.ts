import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRAND_REFRESH_COOLDOWN_MS,
  refreshBrandFromOrigin,
  resetBrandRefreshCooldowns,
} from '../../src/services/brand-refresh.js';
import { BrandManager } from '../../src/brand-manager.js';

type Row = Record<string, unknown>;

function manifest(logoUrl: string, name = 'Acme Studio') {
  return {
    $schema: 'https://adcontextprotocol.org/schemas/v3/brand.json',
    id: 'acme',
    names: [{ en: name }],
    logos: [{ url: logoUrl, orientation: 'square' }],
  };
}

function storedRow(overrides: Row = {}): Row {
  return {
    id: 'brand-1',
    domain: 'acme.example',
    brand_name: 'Acme Studio',
    has_brand_manifest: true,
    brand_manifest: manifest('https://acme.example/old-icon.png'),
    source_type: 'brand_json',
    discovered_at: new Date('2026-08-01T00:00:00.000Z'),
    last_validated: new Date('2026-11-01T00:00:00.000Z'),
    ...overrides,
  };
}

/**
 * Wires the crawler's real `scanBrandForDomain` to an in-memory registry so the
 * persist and keep-the-row behavior under test is the crawler's own.
 */
async function harness(initial: Row | null, live: Record<string, unknown>) {
  const { CrawlerService } = await import('../../src/crawler.js');
  const crawler = Object.create((CrawlerService as any).prototype);
  let row = initial;
  const upsertDiscoveredBrand = vi.fn(async (input: Row) => {
    row = {
      ...(row ?? {}),
      domain: input.domain,
      brand_name: input.brand_name,
      brand_manifest: input.brand_manifest,
      has_brand_manifest: input.has_brand_manifest,
      source_type: input.source_type,
      last_validated: new Date('2026-12-01T00:00:00.000Z'),
    };
    return row;
  });
  const brandDb = {
    getDiscoveredBrandByDomain: vi.fn(async () => row),
    getHostedBrandByDomain: vi.fn().mockResolvedValue(null),
    upsertDiscoveredBrand,
  };
  Object.assign(crawler, {
    brandManager: {
      validateDomain: vi.fn().mockResolvedValue(live),
      resolveBrand: vi.fn().mockResolvedValue(null),
    },
    brandDb,
    upsertBrandProperties: vi.fn().mockResolvedValue(undefined),
  });
  return { crawler, brandDb, upsertDiscoveredBrand, getRow: () => row };
}

function liveCanonical(doc: Record<string, unknown>) {
  return {
    valid: true,
    errors: [],
    warnings: [],
    domain: 'acme.example',
    url: 'https://acme.example/.well-known/brand.json',
    variant: 'brand_canonical',
    raw_data: doc,
  };
}

describe('refreshBrandFromOrigin', () => {
  beforeEach(() => {
    resetBrandRefreshCooldowns();
  });

  it('stores the origin\'s new document through the crawler path and reports what changed', async () => {
    const h = await harness(storedRow(), liveCanonical(manifest('https://acme.example/new-icon.png')));
    const evictCaches = vi.fn().mockReturnValue(3);

    const result = await refreshBrandFromOrigin('acme.example', { crawler: h.crawler, brandDb: h.brandDb as never, evictCaches });

    expect(h.upsertDiscoveredBrand).toHaveBeenCalledWith(expect.objectContaining({
      domain: 'acme.example',
      source_type: 'brand_json',
      brand_manifest: expect.objectContaining({ logos: [{ url: 'https://acme.example/new-icon.png', orientation: 'square' }] }),
    }));
    expect(result).toMatchObject({
      domain: 'acme.example',
      status: 'refreshed',
      changed: true,
      source: 'brand_json',
      live_variant: 'brand_canonical',
      cache_entries_evicted: 3,
    });
    expect(result.before?.logo_urls).toEqual(['https://acme.example/old-icon.png']);
    expect(result.after?.logo_urls).toEqual(['https://acme.example/new-icon.png']);
    expect(result.before?.manifest_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.after?.manifest_hash).not.toBe(result.before?.manifest_hash);
    expect(evictCaches).toHaveBeenCalledWith('acme.example');
  });

  it('reports changed: false when the origin still serves the stored document', async () => {
    const h = await harness(storedRow(), liveCanonical(manifest('https://acme.example/old-icon.png')));

    const result = await refreshBrandFromOrigin('acme.example', { crawler: h.crawler, brandDb: h.brandDb as never, evictCaches: () => 0 });

    expect(result.status).toBe('refreshed');
    expect(result.changed).toBe(false);
    expect(result.after?.manifest_hash).toBe(result.before?.manifest_hash);
  });

  it('hashes the manifest independent of key order', async () => {
    const reordered = { logos: [{ orientation: 'square', url: 'https://acme.example/old-icon.png' }], names: [{ en: 'Acme Studio' }], id: 'acme', $schema: manifest('x').$schema };
    const h = await harness(storedRow(), liveCanonical(reordered));

    const result = await refreshBrandFromOrigin('acme.example', { crawler: h.crawler, brandDb: h.brandDb as never, evictCaches: () => 0 });

    expect(result.changed).toBe(false);
  });

  it.each([
    { label: 'unreachable origin', live: { valid: false, errors: [], warnings: [], domain: 'acme.example', url: '', status_code: undefined }, status: 'origin_unavailable' },
    { label: 'origin without a brand.json', live: { valid: false, errors: [], warnings: [], domain: 'acme.example', url: '', status_code: 404 }, status: 'origin_unavailable' },
    { label: 'invalid brand.json', live: { valid: false, errors: [{ field: '$', message: 'bad', severity: 'error' }], warnings: [], domain: 'acme.example', url: '', status_code: 200 }, status: 'origin_invalid' },
  ])('keeps the stored row for an $label', async ({ live, status }) => {
    const before = storedRow();
    const h = await harness(before, live);

    const result = await refreshBrandFromOrigin('acme.example', { crawler: h.crawler, brandDb: h.brandDb as never, evictCaches: () => 0 });

    expect(result.status).toBe(status);
    expect(result.changed).toBe(false);
    expect(h.upsertDiscoveredBrand).not.toHaveBeenCalled();
    expect(h.getRow()).toBe(before);
    expect(result.after).toEqual(result.before);
  });

  it('still evicts cached verdicts when the origin fails, so a stale cached hit cannot outlive the attempt', async () => {
    const h = await harness(storedRow(), { valid: false, errors: [], warnings: [], domain: 'acme.example', url: '', status_code: 503 });
    const evictCaches = vi.fn().mockReturnValue(1);

    await refreshBrandFromOrigin('acme.example', { crawler: h.crawler, brandDb: h.brandDb as never, evictCaches });

    expect(evictCaches).toHaveBeenCalledWith('acme.example');
  });

  it('enforces a per-domain cooldown and reports when to retry', async () => {
    const h = await harness(storedRow(), liveCanonical(manifest('https://acme.example/new-icon.png')));
    let clock = 1_000_000;
    const deps = { crawler: h.crawler, brandDb: h.brandDb as never, evictCaches: () => 0, now: () => clock };

    expect((await refreshBrandFromOrigin('acme.example', deps)).status).toBe('refreshed');
    const scans = h.upsertDiscoveredBrand.mock.calls.length;

    clock += 60_000;
    const blocked = await refreshBrandFromOrigin('acme.example', deps);
    expect(blocked.status).toBe('cooldown');
    expect(blocked.retry_after_seconds).toBe(Math.ceil((BRAND_REFRESH_COOLDOWN_MS - 60_000) / 1000));
    expect(h.upsertDiscoveredBrand.mock.calls.length).toBe(scans);

    clock += BRAND_REFRESH_COOLDOWN_MS;
    expect((await refreshBrandFromOrigin('acme.example', deps)).status).toBe('refreshed');
  });

  it('does not let a concurrent call slip past the cooldown while the first is in flight', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const scanBrandForDomain = vi.fn(async () => {
      await gate;
      return { found: true, valid: true, variant: 'brand_canonical' as const, manifestPersisted: true };
    });
    const brandDb = { getDiscoveredBrandByDomain: vi.fn().mockResolvedValue(storedRow()) };
    const deps = { crawler: { scanBrandForDomain }, brandDb: brandDb as never, evictCaches: () => 0 };

    const first = refreshBrandFromOrigin('acme.example', deps);
    await vi.waitFor(() => expect(scanBrandForDomain).toHaveBeenCalledTimes(1));
    const second = await refreshBrandFromOrigin('acme.example', deps);
    release();
    await first;

    expect(second.status).toBe('cooldown');
    expect(scanBrandForDomain).toHaveBeenCalledTimes(1);
  });

  it('releases the cooldown when the scan throws, so the caller can retry', async () => {
    const scanBrandForDomain = vi.fn().mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce({ found: true, valid: true, variant: 'brand_canonical', manifestPersisted: true });
    const brandDb = { getDiscoveredBrandByDomain: vi.fn().mockResolvedValue(storedRow()) };
    const deps = { crawler: { scanBrandForDomain }, brandDb: brandDb as never, evictCaches: () => 0 };

    await expect(refreshBrandFromOrigin('acme.example', deps)).rejects.toThrow('db down');
    expect((await refreshBrandFromOrigin('acme.example', deps)).status).toBe('refreshed');
  });

  it.each([
    { label: 'community', row: storedRow({ source_type: 'community' }), reason: 'community' },
    { label: 'enriched', row: storedRow({ source_type: 'enriched' }), reason: 'enriched' },
    { label: 'stub', row: storedRow({ source_type: 'stub' }), reason: 'stub' },
    { label: 'verified-owner hosted', row: storedRow({ workos_organization_id: 'org_1', domain_verified: true }), reason: 'hosted' },
    { label: 'non-public', row: storedRow({ is_public: false }), reason: 'not_public' },
    { label: 'orphaned', row: storedRow({ manifest_orphaned: true }), reason: 'not_public' },
    { label: 'missing', row: null, reason: 'no_registry_row' },
  ])('does nothing for a $label record and says why', async ({ row, reason }) => {
    const scanBrandForDomain = vi.fn();
    const evictCaches = vi.fn();
    const brandDb = { getDiscoveredBrandByDomain: vi.fn().mockResolvedValue(row) };

    const result = await refreshBrandFromOrigin('acme.example', {
      crawler: { scanBrandForDomain }, brandDb: brandDb as never, evictCaches,
    });

    expect(result).toMatchObject({ status: 'not_applicable', changed: false, reason });
    expect(result.message).toBeTruthy();
    expect(scanBrandForDomain).not.toHaveBeenCalled();
    expect(evictCaches).not.toHaveBeenCalled();
  });

  it('does not start the cooldown for a record it declined to refresh', async () => {
    const scanBrandForDomain = vi.fn().mockResolvedValue({ found: true, valid: true, variant: 'brand_canonical', manifestPersisted: true });
    const getDiscoveredBrandByDomain = vi.fn()
      .mockResolvedValueOnce(storedRow({ source_type: 'community' }))
      .mockResolvedValue(storedRow());
    const deps = { crawler: { scanBrandForDomain }, brandDb: { getDiscoveredBrandByDomain } as never, evictCaches: () => 0 };

    expect((await refreshBrandFromOrigin('acme.example', deps)).status).toBe('not_applicable');
    expect((await refreshBrandFromOrigin('acme.example', deps)).status).toBe('refreshed');
  });
});

describe('BrandManager.evictDomainEverywhere', () => {
  it('drops a domain\'s cached verdicts from every live manager and leaves other domains alone', async () => {
    const managers = [new BrandManager(), new BrandManager()];
    for (const manager of managers) {
      const internals = manager as unknown as {
        validationCache: { set(k: string, v: unknown): void; get(k: string): unknown };
        resolutionCache: { set(k: string, v: unknown): void; get(k: string): unknown };
      };
      internals.validationCache.set('acme.example', { valid: true });
      internals.resolutionCache.set('resolve:acme.example', { source: 'brand_json' });
      internals.validationCache.set('other.example', { valid: true });
    }

    const evicted = BrandManager.evictDomainEverywhere('Acme.Example');

    expect(evicted).toBeGreaterThanOrEqual(4);
    for (const manager of managers) {
      const internals = manager as unknown as {
        validationCache: { get(k: string): unknown };
        resolutionCache: { get(k: string): unknown };
      };
      expect(internals.validationCache.get('acme.example')).toBeUndefined();
      expect(internals.resolutionCache.get('resolve:acme.example')).toBeUndefined();
      expect(internals.validationCache.get('other.example')).toEqual({ valid: true });
    }
  });
});
