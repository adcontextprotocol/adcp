/**
 * On-demand refresh of one brand's own brand.json.
 *
 * A brand that publishes `/.well-known/brand.json` (registry `source:
 * brand_json`) is otherwise re-read only by the scheduled crawler, so an edit
 * at the origin (a new logo URL, say) can take a long time to show up in
 * `/api/brands/resolve`. This runs the crawler's own per-domain path,
 * `CrawlerService.scanBrandForDomain`, so validation, persistence and
 * relationship-trust computation are the crawler's code and not a copy, then
 * drops the process's cached verdicts for the domain and reports what changed.
 *
 * It only ever re-reads the origin's own published document, so a caller can
 * make AAO fetch a file the brand already serves but cannot supply data.
 */

import { createHash } from 'node:crypto';
import { BrandManager } from '../brand-manager.js';
import type { CrawlerService } from '../crawler.js';
import type { BrandDatabase } from '../db/brand-db.js';
import { createLogger } from '../logger.js';

const logger = createLogger('brand-refresh');

/** Minimum gap between refreshes of one domain. */
export const BRAND_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;

const MAX_LOGO_URLS = 50;

/** In-memory like the crawl-request limits: per instance, reset on deploy. */
const lastRefreshAt = new Map<string, number>();

/** Test hook. */
export function resetBrandRefreshCooldowns(): void {
  lastRefreshAt.clear();
}

export interface BrandRefreshSnapshot {
  /** sha256 of the stored manifest with keys sorted, or null when none is stored. */
  manifest_hash: string | null;
  brand_name: string | null;
  logo_urls: string[];
  last_validated: string | null;
}

export type BrandRefreshStatus =
  | 'refreshed'
  | 'not_applicable'
  | 'origin_unavailable'
  | 'origin_invalid'
  | 'cooldown';

export type BrandRefreshNotApplicableReason =
  | 'no_registry_row'
  | 'not_public'
  | 'hosted'
  | 'community'
  | 'enriched'
  | 'stub';

export interface BrandRefreshResult {
  domain: string;
  status: BrandRefreshStatus;
  /** True when the stored manifest hash or brand name differs after the refresh. */
  changed: boolean;
  /** Why nothing was refreshed, in words a caller can show. */
  message?: string;
  reason?: BrandRefreshNotApplicableReason;
  retry_after_seconds?: number;
  /** Registry source of the row before the refresh. */
  source: string | null;
  /** Variant of the document the origin served, when it served a valid one. */
  live_variant: string | null;
  before: BrandRefreshSnapshot | null;
  after: BrandRefreshSnapshot | null;
  /** Cached verdict entries dropped across this process's BrandManagers. */
  cache_entries_evicted: number;
  checked_at: string;
}

export interface BrandRefreshDeps {
  crawler: Pick<CrawlerService, 'scanBrandForDomain'>;
  brandDb: Pick<BrandDatabase, 'getDiscoveredBrandByDomain'>;
  /** Defaults to evicting the domain from every BrandManager in the process. */
  evictCaches?: (domain: string) => number;
  now?: () => number;
}

type StoredBrand = NonNullable<Awaited<ReturnType<BrandDatabase['getDiscoveredBrandByDomain']>>>;

/** Same precedence as the resolve route: a verified owner's row is `hosted`. */
function storedSource(brand: StoredBrand): string {
  return brand.workos_organization_id && brand.domain_verified === true
    ? 'hosted'
    : brand.source_type;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Every `logos[].url` anywhere in a manifest, in document order, deduplicated. */
function collectLogoUrls(manifest: unknown): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const walk = (node: unknown): void => {
    if (urls.length >= MAX_LOGO_URLS || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'logos' && Array.isArray(value)) {
        for (const logo of value) {
          const url = (logo as { url?: unknown } | null)?.url;
          if (typeof url === 'string' && !seen.has(url) && urls.length < MAX_LOGO_URLS) {
            seen.add(url);
            urls.push(url);
          }
        }
      }
      walk(value);
    }
  };
  walk(manifest);
  return urls;
}

function snapshot(brand: StoredBrand | null): BrandRefreshSnapshot | null {
  if (!brand) return null;
  const manifest = brand.brand_manifest;
  return {
    manifest_hash: manifest
      ? createHash('sha256').update(stableStringify(manifest)).digest('hex')
      : null,
    brand_name: brand.brand_name ?? null,
    logo_urls: collectLogoUrls(manifest),
    last_validated: brand.last_validated ? new Date(brand.last_validated).toISOString() : null,
  };
}

const NOT_APPLICABLE_MESSAGES: Record<BrandRefreshNotApplicableReason, string> = {
  no_registry_row:
    'AAO has no registry row for this domain. Request a crawl to discover its brand.json instead.',
  not_public: 'This brand record is not public, so it cannot be refreshed here.',
  hosted:
    'This brand is hosted by AAO and its owner edits it here. There is no published brand.json to re-read.',
  community:
    'This record was submitted by the community, not read from the brand\'s own brand.json. Request a crawl to check whether the domain now publishes one.',
  enriched:
    'This record came from a third-party enrichment provider, not the brand\'s own brand.json. Request a crawl to check whether the domain now publishes one.',
  stub: 'This record is a placeholder. Request a crawl to check whether the domain now publishes a brand.json.',
};

function notApplicable(
  domain: string,
  reason: BrandRefreshNotApplicableReason,
  source: string | null,
  checkedAt: string,
): BrandRefreshResult {
  return {
    domain,
    status: 'not_applicable',
    changed: false,
    reason,
    message: NOT_APPLICABLE_MESSAGES[reason],
    source,
    live_variant: null,
    before: null,
    after: null,
    cache_entries_evicted: 0,
    checked_at: checkedAt,
  };
}

/**
 * Re-read `domain`'s own brand.json now and store it.
 *
 * `domain` must already be a validated, lower-cased bare hostname (the route
 * runs `validateCrawlDomain` first). A stored row is only replaced when the
 * crawler accepts the live document; an unreachable or invalid origin leaves
 * the row exactly as it was.
 */
export async function refreshBrandFromOrigin(
  domain: string,
  deps: BrandRefreshDeps,
): Promise<BrandRefreshResult> {
  const now = deps.now ?? Date.now;
  const checkedAt = new Date(now()).toISOString();
  const evict = deps.evictCaches ?? ((d: string) => BrandManager.evictDomainEverywhere(d));

  const row = await deps.brandDb.getDiscoveredBrandByDomain(domain);
  if (!row) return notApplicable(domain, 'no_registry_row', null, checkedAt);
  if (row.manifest_orphaned || row.is_public === false) {
    return notApplicable(domain, 'not_public', storedSource(row), checkedAt);
  }
  const source = storedSource(row);
  if (source !== 'brand_json') {
    return notApplicable(domain, source as BrandRefreshNotApplicableReason, source, checkedAt);
  }

  const last = lastRefreshAt.get(domain);
  if (last !== undefined && now() - last < BRAND_REFRESH_COOLDOWN_MS) {
    return {
      domain,
      status: 'cooldown',
      changed: false,
      message: 'This brand was refreshed moments ago. Try again after the cooldown.',
      retry_after_seconds: Math.ceil((BRAND_REFRESH_COOLDOWN_MS - (now() - last)) / 1000),
      source,
      live_variant: null,
      before: null,
      after: null,
      cache_entries_evicted: 0,
      checked_at: checkedAt,
    };
  }
  // Claim the window before awaiting so a concurrent call cannot slip past it.
  lastRefreshAt.set(domain, now());

  const before = snapshot(row);
  let scan: Awaited<ReturnType<BrandRefreshDeps['crawler']['scanBrandForDomain']>>;
  try {
    scan = await deps.crawler.scanBrandForDomain(domain);
  } catch (error) {
    // Nothing was stored; let the caller retry without waiting out the window.
    lastRefreshAt.delete(domain);
    throw error;
  }

  // Dropped whatever the outcome: a cached miss or stale hit must not outlive
  // a deliberate re-read.
  const cacheEntriesEvicted = evict(domain);

  const after = snapshot(await deps.brandDb.getDiscoveredBrandByDomain(domain)) ?? before;
  const base = {
    domain,
    source,
    live_variant: scan.valid ? (scan.variant ?? null) : null,
    before,
    after,
    cache_entries_evicted: cacheEntriesEvicted,
    checked_at: checkedAt,
  };

  if (!scan.valid) {
    const unavailable = !scan.found;
    logger.info({ domain, found: scan.found }, 'Brand refresh left the stored row: origin did not serve a valid brand.json');
    return {
      ...base,
      status: unavailable ? 'origin_unavailable' : 'origin_invalid',
      changed: false,
      message: unavailable
        ? 'The origin did not return a brand.json. The stored record was kept.'
        : 'The origin served a brand.json that failed validation. The stored record was kept.',
    };
  }

  const changed = before?.manifest_hash !== after?.manifest_hash
    || before?.brand_name !== after?.brand_name;
  logger.info({ domain, changed, variant: scan.variant }, 'Brand refreshed from origin');
  return { ...base, status: 'refreshed', changed };
}
