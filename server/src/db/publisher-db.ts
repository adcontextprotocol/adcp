import { getClient, query } from './client.js';
import { uuidv7 } from './uuid.js';
import { CollectionCatalogDatabase, loadCarriageHostManifests, type CollectionProjectionEvent } from './collection-catalog-db.js';
import type { CatalogEventsDatabase, WriteEventInput } from './catalog-events-db.js';
import { normalizeIdentifier } from '../services/identifier-normalization.js';
import { canonicalizePublisherDomain } from '../services/publisher-domain.js';
import { createLogger } from '../logger.js';
import type { PoolClient } from 'pg';
import { PostgresStateStore } from '@adcp/sdk/server';
import { supplyPathSnapshotEvidence } from '../services/supply-path-snapshot.js';
import {
  registryAgentUrlKey,
  registryAgentUrlKeySpellings,
  registryAgentUrlLookupKey,
} from './registry-agent-url-key.js';

const log = createLogger('publisher-db');
const ADAGENTS_CACHE_LOCK_TIMEOUT_MS = 5_000;
const ADAGENTS_CACHE_STATEMENT_TIMEOUT_MS = 30_000;

/**
 * Property as it appears inside an adagents.json file. The manifest body is
 * untrusted (publisher-controlled), so callers should pass already-validated
 * data — see AdAgentsManager.validateDomain. Fields here are loose because
 * downstream projection only needs identifiers + property_id.
 */
export interface AdagentsProperty {
  property_id?: string;
  property_type?: string;
  name?: string;
  identifiers?: Array<{ type?: string; value?: string }>;
  tags?: string[];
  publisher_domain?: string;
}

export interface AdagentsCollection {
  collection_id?: string;
  name?: string;
  kind?: string;
  distribution?: Array<{
    publisher_domain?: string;
    identifiers?: Array<{ type?: string; value?: string }>;
  }>;
  [key: string]: unknown;
}

/**
 * An authorized_agents[] entry from a publisher's adagents.json. Six
 * authorization_type variants exist per the spec; v1 of the catalog
 * projection covers the property-side cases (property_ids,
 * inline_properties, lexically-anchored publisher_properties).
 * property_tags / signal_ids / signal_tags are deferred — the legacy
 * agent_publisher_authorizations table continues to serve them via the
 * UNION reader during the dual-read window.
 */
export interface AdagentsAuthorizedAgent {
  url?: string;
  authorized_for?: string;
  authorization_type?:
    | 'property_ids'
    | 'property_tags'
    | 'inline_properties'
    | 'publisher_properties'
    | 'signal_ids'
    | 'signal_tags';
  property_ids?: string[];
  property_tags?: string[];
  properties?: AdagentsProperty[];           // for inline_properties variant
  publisher_properties?: Array<{
    publisher_domain?: string;
    publisher_domains?: string[];
    selection_type?: 'all' | 'by_id' | 'by_tag';
    property_ids?: string[];
    property_tags?: string[];
  }>;
  signing_keys?: Array<Record<string, unknown>>;
  /** Collection constraints; a selector without collection_ids is a bulk grant. */
  collections?: Array<{ publisher_domain?: unknown; collection_ids?: unknown }>;
}

/**
 * The child publisher domains (canonical) that a manager's
 * `publisher_properties` authorization fans out to: the crawler writes a
 * per-child authorization for each so the directory's inverse lookup
 * (adcp#4823) returns one row per represented publisher (adcp#4825). Empty
 * unless the agent's authorization_type is `publisher_properties`.
 *
 * - A selector must carry exactly one of `publisher_domain` /
 *   `publisher_domains[]`; both or neither is malformed and skipped, as the
 *   catalog projection refuses both.
 * - `by_id` with the compact `publisher_domains[]` form is refused: property
 *   IDs are publisher-scoped, so fanning a fixed ID set across N publishers
 *   silently cross-authorizes whichever inventory shares an ID (the schema
 *   rejects the shape; the hand-rolled validator does not yet). The singular
 *   `publisher_domain` form on `by_id` is honored.
 * - The manager's own domain is dropped: listing itself is just declaring
 *   its own inventory, covered by its host-level authorization.
 */
export function publisherPropertiesFanoutChildDomains(
  authorizedAgent: AdagentsAuthorizedAgent,
  managerDomain: string,
): Set<string> {
  const children = new Set<string>();
  if (authorizedAgent.authorization_type !== 'publisher_properties') return children;
  if (!Array.isArray(authorizedAgent.publisher_properties)) return children;
  const raw: string[] = [];
  for (const selector of authorizedAgent.publisher_properties) {
    if (!selector || typeof selector !== 'object') continue;
    const hasSingular = typeof selector.publisher_domain === 'string';
    const hasPlural = Array.isArray(selector.publisher_domains)
      && selector.publisher_domains.length > 0;
    if (hasSingular && hasPlural) continue;
    if (!hasSingular && !hasPlural) continue;
    if (hasSingular) raw.push(selector.publisher_domain as string);
    if (selector.selection_type === 'by_id') continue;
    if (hasPlural) {
      for (const d of selector.publisher_domains as string[]) {
        if (typeof d === 'string') raw.push(d);
      }
    }
  }
  const manager = canonicalizePublisherDomain(managerDomain);
  for (const child of raw) {
    const canonical = canonicalizePublisherDomain(child);
    if (canonical !== manager) children.add(canonical);
  }
  return children;
}

export interface AdagentsManifest {
  authorized_agents?: AdagentsAuthorizedAgent[];
  properties?: AdagentsProperty[];
  collections?: AdagentsCollection[];
  [key: string]: unknown;
}

// updated_at is the 4.0 name of the timestamp; last_updated its deprecated 3.x name (#8902).
const ADAGENTS_METADATA_FIELDS = new Set(['$schema', 'updated_at', 'last_updated']);
const ADAGENTS_ARRAY_FIELDS = new Set([
  'authorized_agents',
  'properties',
  'collections',
  'formats',
  'placements',
  'signals',
]);

function stableManifestString(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(stableManifestString).join(',') + ']';
  const object = value as Record<string, unknown>;
  return '{' + Object.keys(object).sort()
    .map(key => JSON.stringify(key) + ':' + stableManifestString(object[key]))
    .join(',') + '}';
}

/** Semantic top-level fields changed between two normalized manifests. */
export function adagentsChangedFields(
  previous: AdagentsManifest | null,
  next: AdagentsManifest,
): string[] {
  const keys = new Set([...Object.keys(previous ?? {}), ...Object.keys(next)]);
  return [...keys].sort().filter(key => {
    if (ADAGENTS_METADATA_FIELDS.has(key)) return false;
    const normalized = (manifest: AdagentsManifest | null): unknown => {
      const value = manifest?.[key];
      return ADAGENTS_ARRAY_FIELDS.has(key) && !Array.isArray(value) ? [] : value;
    };
    return stableManifestString(normalized(previous)) !== stableManifestString(normalized(next));
  });
}

export interface UpsertAdagentsCacheInput {
  domain: string;
  manifest: AdagentsManifest;
  expiresAt?: Date;
  /**
   * HTTP status code from the fetch that produced this manifest. When
   * supplied, written to publishers.last_http_status. Phase B of the
   * publisher-page redesign — surfaces verifier-grade chrome.
   */
  statusCode?: number;
  /**
   * Response body byte length (post-decompression). When
   * authoritative_location was followed, measures the canonical
   * document body, not the stub.
   */
  responseBytes?: number;
  /**
   * Final URL after following redirects + authoritative_location.
   * Differs from the publisher's expected /.well-known URL when
   * `self_redirected` or `aao_hosted`.
   */
  resolvedUrl?: string;
  /**
   * How the publisher's adagents.json was discovered. Mirrors
   * AdAgentsValidationResult.discovery_method. Written to
   * publishers.discovery_method so the API can surface provenance.
   */
  discoveryMethod?: string;
  /**
   * When discoveryMethod is 'ads_txt_managerdomain', the manager domain
   * whose adagents.json was used. Written to publishers.manager_domain.
   */
  managerDomain?: string;
  eventsDb?: CatalogEventsDatabase;
  collectionEventActor?: string;
  publisherEventActor?: string;
  publisherEventSource?: string;
  crawlRequestId?: string;
  crawlRequestLeaseToken?: string;
}

export class PublisherCrawlLeaseLostError extends Error {
  constructor() {
    super('Publisher crawl request lease is no longer current');
    this.name = 'PublisherCrawlLeaseLostError';
  }
}

export class AdagentsManifestRollbackError extends Error {
  constructor() {
    super('Refreshed adagents.json updated_at is older than the cached manifest');
    this.name = 'AdagentsManifestRollbackError';
  }
}

export class AdagentsManifestProvenanceError extends Error {
  constructor() {
    super('Refreshed adagents.json provenance is incomplete or not authoritative');
    this.name = 'AdagentsManifestProvenanceError';
  }
}

function manifestUpdatedAt(manifest: AdagentsManifest | null): number | null {
  // 4.0 names it updated_at; 3.x documents carry last_updated (#8902).
  const value = manifest?.updated_at ?? manifest?.last_updated;
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export interface RecordAdagentsValidationFailureInput {
  domain: string;
  statusCode?: number;
  responseBytes?: number;
  resolvedUrl?: string;
  error?: string;
  issues?: unknown;
}

/** What the publisher-origin clear removed: the admin revalidate path's clear, shared. */
interface AdagentsCacheClearRemovals {
  catalogAuthorizationsRetired: number;
  /** Distinct agent URLs whose agent_publisher_authorizations adagents_json row was deleted. */
  legacyAgentUrlsRemoved: string[];
}

export interface RecordAdagentsMissingCheckInput extends RecordAdagentsValidationFailureInput {
  /** The revalidation_sweep request whose check found the file missing. */
  crawlRequestId: string;
  crawlRequestLeaseToken: string;
  /**
   * Consecutive missing checks that clear the cache. The check that reaches
   * it clears; earlier ones only count.
   */
  clearThreshold: number;
  /**
   * The check is evidence against a manifest cached through ads.txt
   * MANAGERDOMAIN as well: the publisher's own file answered 410, or its
   * ads.txt was read and no longer names a manager. Without it a delegated
   * cache does not count, because the 404 a delegating publisher's own
   * origin answers is its normal state, and a missing manager file is the
   * manager's, not the publisher's.
   */
  delegationWithdrawn: boolean;
}

export type AdagentsMissingCheckOutcome =
  /** Counted; below the threshold, so the cache stays. */
  | 'counted'
  /** Counted, reached the threshold, and cleared the cache. */
  | 'cleared'
  /** No manifest from the publisher's origin is cached, so there is nothing to count against. */
  | 'no_publisher_origin_cache'
  /** The cache came through ads.txt MANAGERDOMAIN and the check is not evidence against it. */
  | 'delegated'
  /** This request already counted (a retried or reclaimed request); not counted twice. */
  | 'already_counted';

export interface AdagentsMissingCheckResult {
  outcome: AdagentsMissingCheckOutcome;
  /** The publisher's consecutive-missing count after this check (0 once cleared). */
  consecutiveMissing: number;
  /** The count this check reached when it counted, else null. */
  strike: number | null;
  catalogAuthorizationsRetired: number;
  legacyAuthorizationsRemoved: number;
  /** Agent URLs whose legacy authorization the clear deleted, for the orphan prune. */
  legacyAgentUrlsRemoved: string[];
}

/**
 * HTTP statuses from the publisher's own adagents.json fetch that reset the
 * consecutive-missing count on a failed fetch: a definite answer that is not
 * "missing". 200 (an invalid or unparseable file), 404/410 (missing) and
 * 5xx (origin trouble) leave the count alone; so does no status at all
 * (timeout, DNS, connection, TLS).
 */
function failedFetchResetsMissingCount(statusCode: number | null): boolean {
  return statusCode !== null
    && statusCode < 500
    && statusCode !== 200
    && statusCode !== 404
    && statusCode !== 410;
}

/**
 * Fence a write on a durable crawl request's lease. Serializes the token
 * check with claim/reclaim without row-locking the request, so heartbeats
 * can still extend the lease while the caller's transaction commits.
 */
async function assertCrawlRequestLeaseHeld(
  client: PoolClient,
  crawlRequestId: string | undefined,
  crawlRequestLeaseToken: string | undefined,
): Promise<void> {
  if (!crawlRequestId || !crawlRequestLeaseToken) {
    throw new PublisherCrawlLeaseLostError();
  }
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `publisher-crawl-fence:${crawlRequestId}`,
  ]);
  const lease = await client.query(
    `SELECT 1
       FROM publisher_crawl_requests
      WHERE id = $1
        AND status = 'running'
        AND lease_token = $2
        AND lease_expires_at > NOW()
      `,
    [crawlRequestId, crawlRequestLeaseToken],
  );
  if (lease.rowCount !== 1) throw new PublisherCrawlLeaseLostError();
}

export interface UpsertAdagentsCacheResult {
  collectionEvents: CollectionProjectionEvent[];
  changedFields: string[];
  managerRevalidationsEnqueued: number;
  /**
   * Writer-owned catalog_agent_authorizations rows this write soft-deleted:
   * agents the manifest no longer lists, or every row when the manifest
   * revokes its own publisher domain.
   */
  catalogAuthorizationsRetired: number;
}

export interface UpsertCommunityAdagentsCatalogInput {
  platform: string;
  manifest: AdagentsManifest;
  previousManifest?: AdagentsManifest | Record<string, unknown> | null;
  catalogUrl?: string;
  createdByUserId?: string | null;
  createdByEmail?: string | null;
  eventsDb?: CatalogEventsDatabase;
}

const ADAGENTS_CREATED_BY_PREFIX = 'adagents_json:';
const COMMUNITY_CATALOG_CREATED_BY_PREFIX = 'community_adagents:';

interface CommunityCatalogPropertyKey {
  publisherDomain: string;
  propertyId: string | null;
  name: string;
  propertyType: string;
}

function adagentsCreatedBy(publisherDomain: string): string {
  return `${ADAGENTS_CREATED_BY_PREFIX}${publisherDomain}`;
}

function communityCatalogCreatedBy(platform: string): string {
  return `${COMMUNITY_CATALOG_CREATED_BY_PREFIX}${platform}`;
}

/**
 * Whether a domain/subdomain identifier lexically belongs to the publisher.
 *
 * Bundle IDs, RSS URLs, and other non-domain identifier types have no
 * lexical relationship to the publisher's hostname, so they are never
 * anchors. This is what stops a manifest hosted at attacker.example from
 * legitimately claiming `domain:victim.example` — the anchor check rejects
 * the cross-publisher domain claim before it can land in the catalog.
 */
function isPublisherDomainAnchor(publisherDomain: string, type: string, value: string): boolean {
  if (type !== 'domain' && type !== 'subdomain') return false;
  if (value === publisherDomain) return true;
  return value.endsWith(`.${publisherDomain}`);
}

// Phase B fetch-metadata hardening. The HTTP status writer column is a
// SMALLINT (-32768..32767), broader than the RFC 100..599 range. Clamp
// at write time so a malicious origin returning, e.g., status 999 can't
// surface that to verifiers — text-only display is harmless, but the
// schema docstring promises 100..599 and we should match it.
function clampHttpStatus(status: number | undefined): number | null {
  if (typeof status !== 'number' || !Number.isFinite(status)) return null;
  return Math.max(100, Math.min(599, Math.trunc(status)));
}

// Phase B: cap resolved_url length at write. `Response.url` is built
// from chained Location headers — undici defaults bound each hop but
// not the resulting string. A pathological redirect chain could
// otherwise stuff a multi-KB URL into the column. 2048 covers every
// real publisher CDN URL with comfortable headroom.
const RESOLVED_URL_MAX = 2048;
function truncateResolvedUrl(url: string | undefined): string | null {
  if (typeof url !== 'string' || url.length === 0) return null;
  return url.length > RESOLVED_URL_MAX ? url.slice(0, RESOLVED_URL_MAX) : url;
}

// Pattern from the JSON Schema for `publisher_domain`. Used after
// canonicalization to drop entries whose canonical form doesn't look like
// a publishable domain — embedded control chars, scheme remnants, paths,
// etc. would otherwise land in the revocation set with a key that no
// real lookup hits (silently-ignored revocation), which is the wrong
// failure mode for a security control.
const PUBLISHER_DOMAIN_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

function collectionProjectionEventPayload(event: CollectionProjectionEvent): Record<string, unknown> {
  return {
    collection_rid: event.collection_rid,
    publisher_domain: event.publisher_domain,
    collection_id: event.collection_id,
    name: event.name,
    kind: event.kind,
    source: event.source,
    status: event.status,
    identifiers: event.identifiers,
    collection: event.collection,
  };
}

function collectionProjectionWriteEvents(
  events: CollectionProjectionEvent[],
  actor: string,
): WriteEventInput[] {
  return events.map((event) => ({
    event_type: event.event_type,
    entity_type: 'collection',
    entity_id: event.collection_rid,
    payload: collectionProjectionEventPayload(event),
    actor,
  }));
}

// Read `revoked_publisher_domains[]` from a (loose-typed) manifest and return
// the set of canonicalized publisher_domain values. Entries MUST carry both
// a string `publisher_domain` (which canonicalizes to a schema-valid domain)
// and a parseable `revoked_at` per the spec — the writer is a security
// boundary, and silently accepting malformed revocation entries is the
// same shape as the cross-publisher bypass this PR closes. Malformed
// entries are dropped, not honored.
function extractRevokedPublisherDomains(manifest: unknown): Set<string> {
  const out = new Set<string>();
  const m = manifest as { revoked_publisher_domains?: unknown };
  if (!Array.isArray(m?.revoked_publisher_domains)) return out;
  for (const entry of m.revoked_publisher_domains) {
    const pd = (entry as { publisher_domain?: unknown })?.publisher_domain;
    const ra = (entry as { revoked_at?: unknown })?.revoked_at;
    if (typeof pd !== 'string' || pd.length === 0) continue;
    if (typeof ra !== 'string' || ra.length === 0) continue;
    // Require parseable date-time. Date.parse returns NaN on invalid input.
    if (Number.isNaN(Date.parse(ra))) continue;
    const canonical = canonicalizePublisherDomain(pd);
    // Reject canonical forms that wouldn't pass the schema pattern — they
    // can't match any legitimately-stored publisher_domain anyway, and
    // accepting them lets a misbehaving manifest hide revocations as
    // garbage entries.
    if (!PUBLISHER_DOMAIN_PATTERN.test(canonical)) continue;
    out.add(canonical);
  }
  return out;
}

/**
 * The registry key for an agent URL, or null when the value cannot be keyed.
 *
 * Re-exported here because ~75 call sites already import it from this module.
 * The algorithm lives in `registry-agent-url-key.ts` so the migration script,
 * the collision audit, and every reader share exactly one implementation —
 * see that file for the canonicalization rules and the root-slash carve-out.
 *
 * It still rejects embedded wildcards (the CHECK in migration 625 accepts '*'
 * only as an exact-match sentinel) and internal whitespace / control
 * characters (they would land in the stored key and be unmatchable by any
 * lookup caller).
 *
 * Also exported for the agent-side sync endpoints
 * (server/src/db/authorization-snapshot-db.ts), which key the agent_url query
 * parameter through the same function the writer uses for stored rows.
 */
export const canonicalizeAgentUrl = registryAgentUrlKey;

/**
 * Database operations for the publisher overlay (migration 432).
 *
 * Caches the source-of-truth adagents.json file body and projects the parsed
 * manifest into the property catalog (catalog_properties + catalog_identifiers).
 * The cache write and the per-property projections share one transaction;
 * each property is wrapped in a savepoint so a constraint violation on one
 * malformed property does not lose the rest of the manifest.
 */
export class PublisherDatabase {
  private readonly collectionCatalog = new CollectionCatalogDatabase();

  /**
   * Cache an adagents.json manifest and project its properties into the
   * catalog.
   *
   * ON CONFLICT for the publishers row only touches the manifest body and the
   * crawl-tracking columns; org/ownership and review state are preserved so a
   * later org claim isn't wiped by a routine re-crawl.
   */
  /**
   * Record a failed adagents.json fetch attempt. The crawl returned a
   * non-200 response (404, 5xx, etc.) so there is no manifest to cache,
   * but the fetch metadata still belongs on the publishers row so the
   * verifier-facing UI can show "Last attempted: <ts> · HTTP <code>".
   * Does not touch adagents_json (preserves the last successful body
   * if one exists) and does not bump source_type.
   */
  /**
   * Record a child publisher synthesized from a manager file's
   * publisher_properties[].publisher_domains[] fan-out (adcp#4825 inline
   * resolution). The child has not been independently crawled — the
   * manager file IS the authorization. Stamp discovery_method
   * 'adagents_authoritative' and manager_domain on the publishers row
   * without writing adagents_json (we never fetched the child's origin).
   *
   * If a stronger row already exists (the child WAS independently
   * crawled and has adagents_json cached), don't overwrite its
   * provenance — direct crawl wins over manager-file attribution.
   */
  async recordChildPublisherFromManager(input: {
    childDomain: string;
    managerDomain: string;
  }): Promise<void> {
    const childDomain = canonicalizePublisherDomain(input.childDomain);
    const managerDomain = canonicalizePublisherDomain(input.managerDomain);
    if (childDomain === managerDomain) return; // never self-attribute
    const client = await getClient();
    try {
      await client.query(
        `INSERT INTO publishers
           (domain, source_type, discovery_method, manager_domain, last_validated)
         VALUES ($1, 'community', 'adagents_authoritative', $2, NOW())
         ON CONFLICT (domain) DO UPDATE SET
           discovery_method = CASE
             WHEN publishers.adagents_json IS NULL THEN EXCLUDED.discovery_method
             ELSE publishers.discovery_method
           END,
           manager_domain = CASE
             WHEN publishers.adagents_json IS NULL THEN EXCLUDED.manager_domain
             ELSE publishers.manager_domain
           END,
           last_validated = CASE
             WHEN publishers.adagents_json IS NULL THEN NOW()
             ELSE publishers.last_validated
           END,
           updated_at = NOW()`,
        [childDomain, managerDomain],
      );

      // Enqueue the child for delayed periodic re-validation (#4850) so a
      // manager-asserted child eventually gets bilateral confirmation
      // (or a 404 backoff). Initial delay of 24h prevents 6,800 fan-out
      // children from immediately storming the crawler — they spread
      // across the next day's drain ticks. ON CONFLICT DO NOTHING
      // preserves any existing backoff window (avoid resetting if the
      // child already 404'd recently).
      await client.query(
        `INSERT INTO manager_revalidation_queue
           (publisher_domain, manager_domain, enqueued_at, next_attempt_after, attempts, last_attempted_at, last_error)
         VALUES ($1, $2, NOW(), NOW() + INTERVAL '24 hours', 0, NULL, NULL)
         ON CONFLICT (publisher_domain) DO NOTHING`,
        [childDomain, managerDomain],
      );
    } finally {
      client.release();
    }
  }

  /**
   * Project a fan-out authorization edge into the catalog
   * (`catalog_agent_authorizations`) so the partner-sync endpoints
   * (`/registry/authorizations`, `/registry/authorizations/snapshot`)
   * — which read the catalog only — see the same edge the legacy
   * `agent_publisher_authorizations` arm carries. Adcp#4841.
   *
   * The catalog's `cacheAdagentsManifest` projection deliberately
   * refuses cross-publisher claims (publisher-db.ts ~L968: a manager
   * file cannot land authoritative rows for another publisher's
   * properties without out-of-band corroboration). For the fan-out
   * shape — where the manager file names the child publisher in its
   * `publisher_properties[].publisher_domains[]` selector — the
   * out-of-band corroboration is the inline-resolution rule itself
   * (#4825). Evidence value `'adagents_authoritative'` (migration 488)
   * carries the lower trust profile so consumers can filter when
   * bilateral verification matters.
   *
   * Called from the crawler's fan-out helper per (agent, child) pair.
   * The companion `recordChildPublisherFromManager` writes the
   * publishers row (per-child, agent-independent); this writes the
   * catalog row (per agent × child).
   */
  async recordCatalogFanoutAuthorization(input: {
    agentUrl: string;
    childDomain: string;
    authorizedFor?: string;
  }): Promise<void> {
    const childDomain = canonicalizePublisherDomain(input.childDomain);
    const agentCanonical = canonicalizeAgentUrl(input.agentUrl);
    if (!agentCanonical) return; // canonicalizer rejected — invalid URL, skip
    const client = await getClient();
    try {
      await client.query(
        `INSERT INTO catalog_agent_authorizations
           (agent_url, agent_url_canonical, property_rid, property_id_slug,
            publisher_domain, authorized_for, evidence, created_by)
         VALUES ($1, $2, NULL, NULL, $3, $4, 'adagents_authoritative', 'system')
         ON CONFLICT (agent_url_canonical,
                      (COALESCE(property_rid::text, '')),
                      (COALESCE(publisher_domain, '')),
                      evidence)
                WHERE deleted_at IS NULL
         DO UPDATE SET
           authorized_for = EXCLUDED.authorized_for,
           updated_at = NOW()`,
        [input.agentUrl, agentCanonical, childDomain, input.authorizedFor ?? null],
      );
    } finally {
      client.release();
    }
  }

  /**
   * Project an approved community catalog-only adagents.json into the normal
   * publisher registry read model. This is the compatibility bridge that keeps
   * the legacy "community mirror" storage table from becoming a separate public
   * concept: each property.publisher_domain gets its own community-sourced
   * publishers row and property records.
   */
  async upsertCommunityAdagentsCatalog(input: UpsertCommunityAdagentsCatalogInput): Promise<string[]> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const updatedDomains = await this.replaceCommunityAdagentsCatalogWithClient(client, input);
      await client.query('COMMIT');
      return updatedDomains;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async replaceCommunityAdagentsCatalogWithClient(
    client: PoolClient,
    input: UpsertCommunityAdagentsCatalogInput,
  ): Promise<string[]> {
    const platform = input.platform.toLowerCase();
    const properties = Array.isArray(input.manifest.properties) ? input.manifest.properties : [];
    const collections = Array.isArray(input.manifest.collections) ? input.manifest.collections : [];
    const byDomain = new Map<string, AdagentsProperty[]>();
    const collectionsByDomain = new Map<string, AdagentsCollection[]>();

    for (const property of properties) {
      const domain = this.readCommunityCatalogPublisherDomain(property);
      if (!domain) continue;
      const bucket = byDomain.get(domain) ?? [];
      bucket.push(property);
      byDomain.set(domain, bucket);
    }

    for (const collection of collections) {
      const domain = this.readCommunityCatalogCollectionPublisherDomain(collection);
      if (!domain) continue;
      const bucket = collectionsByDomain.get(domain) ?? [];
      bucket.push(collection);
      collectionsByDomain.set(domain, bucket);
    }

    const updatedDomains: string[] = [];
    await this.retireCommunityAdagentsCatalogWithClient(client, platform, input.previousManifest, {
      includeCollections: false,
    });

    const communityCollectionEvents: CollectionProjectionEvent[] = [];
    const previousCollections = Array.isArray(input.previousManifest?.collections)
      ? input.previousManifest.collections as AdagentsCollection[]
      : [];
    const collectionDomains = new Set([...collectionsByDomain.keys()]);
    for (const collection of previousCollections) {
      const domain = this.readCommunityCatalogCollectionPublisherDomain(collection);
      if (domain) collectionDomains.add(domain);
    }
    for (const domain of collectionDomains) {
      const activeCollectionIds = (collectionsByDomain.get(domain) ?? [])
        .map((collection) => collection.collection_id)
        .filter((collectionId): collectionId is string =>
          typeof collectionId === 'string' && collectionId.trim().length > 0
        )
        .map((collectionId) => collectionId.trim());
      communityCollectionEvents.push(
        ...await this.collectionCatalog.retireMissingAdagentsCollections(
          client,
          domain,
          activeCollectionIds,
          communityCatalogCreatedBy(platform),
          'community',
        ),
      );
    }

    const domains = new Set([...byDomain.keys(), ...collectionsByDomain.keys()]);
    for (const domain of domains) {
      const domainProperties = byDomain.get(domain) ?? [];
      const domainCollections = collectionsByDomain.get(domain) ?? [];
      const scopedManifest: AdagentsManifest = {
        ...input.manifest,
        properties: domainProperties,
        collections: domainCollections,
        authorized_agents: Array.isArray(input.manifest.authorized_agents)
          ? input.manifest.authorized_agents
          : [],
      };

      const publisherWrite = await client.query<{ source_type: string }>(
        `INSERT INTO publishers
           (domain, adagents_json, source_type, review_status, is_public,
            last_validated, resolved_url, discovery_method,
            created_by_user_id, created_by_email)
         VALUES ($1, $2::jsonb, 'community', 'approved', TRUE,
                 NULL, $3, 'community_catalog', $4, $5)
           ON CONFLICT (domain) DO UPDATE SET
             adagents_json = CASE
               WHEN publishers.source_type = 'adagents_json' THEN publishers.adagents_json
               ELSE EXCLUDED.adagents_json
             END,
             source_type = CASE
               WHEN publishers.source_type = 'adagents_json' THEN publishers.source_type
               ELSE 'community'
             END,
             review_status = CASE
               WHEN publishers.source_type = 'adagents_json' THEN publishers.review_status
               ELSE 'approved'
             END,
             is_public = TRUE,
             last_validated = CASE
               WHEN publishers.source_type = 'adagents_json' THEN publishers.last_validated
               ELSE NULL
             END,
             resolved_url = CASE
               WHEN publishers.source_type = 'adagents_json' THEN publishers.resolved_url
               ELSE EXCLUDED.resolved_url
             END,
             discovery_method = CASE
               WHEN publishers.source_type = 'adagents_json' THEN publishers.discovery_method
               ELSE 'community_catalog'
             END,
             created_by_user_id = CASE
               WHEN publishers.source_type = 'adagents_json' THEN publishers.created_by_user_id
               ELSE EXCLUDED.created_by_user_id
             END,
             created_by_email = CASE
               WHEN publishers.source_type = 'adagents_json' THEN publishers.created_by_email
               ELSE EXCLUDED.created_by_email
             END,
             updated_at = NOW()
         RETURNING source_type`,
        [
          domain,
          JSON.stringify(scopedManifest),
          input.catalogUrl ?? null,
          communityCatalogCreatedBy(platform),
          input.createdByEmail ?? null,
        ],
      );

      if (publisherWrite.rows[0]?.source_type === 'adagents_json') {
        communityCollectionEvents.push(
          ...await this.collectionCatalog.retireMissingAdagentsCollections(
            client,
            domain,
            [],
            communityCatalogCreatedBy(platform),
            'community',
          ),
        );
        updatedDomains.push(domain);
        continue;
      }

      for (const property of domainProperties) {
        await this.upsertCommunityCatalogProperty(client, platform, domain, property, input.catalogUrl);
      }
      const communityCarriageHostManifests = await loadCarriageHostManifests(client, domainCollections);
      for (const collection of domainCollections) {
        const event = await this.collectionCatalog.projectCollection(client, {
          publisherDomain: domain,
          collection: collection as Record<string, unknown>,
          evidence: 'community',
          confidence: 'strong',
          source: 'contributed',
          adagentsUrl: input.catalogUrl ?? null,
          createdBy: communityCatalogCreatedBy(platform),
          hostManifests: communityCarriageHostManifests,
        });
        if (event) communityCollectionEvents.push(event);
      }
      updatedDomains.push(domain);
    }

    if (input.eventsDb && communityCollectionEvents.length > 0) {
      await input.eventsDb.writeEvents(
        collectionProjectionWriteEvents(communityCollectionEvents, 'registry:community_mirror'),
        client,
      );
    }

    return updatedDomains;
  }

  async retireCommunityAdagentsCatalog(
    platform: string,
    manifest?: AdagentsManifest | Record<string, unknown> | null,
  ): Promise<void> {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      await this.retireCommunityAdagentsCatalogWithClient(client, platform, manifest);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async retireCommunityAdagentsCatalogWithClient(
    client: PoolClient,
    platform: string,
    manifest?: AdagentsManifest | Record<string, unknown> | null,
    options: { includeCollections?: boolean } = {},
  ): Promise<void> {
    const createdBy = communityCatalogCreatedBy(platform.toLowerCase());
    const includeCollections = options.includeCollections ?? true;
    await client.query(
      `DELETE FROM catalog_identifiers ci
        WHERE ci.property_rid IN (
          SELECT cp.property_rid
            FROM catalog_properties cp
           WHERE cp.created_by = $1
        )`,
      [createdBy],
    );
    if (includeCollections) {
      await client.query(
        `DELETE FROM catalog_collection_identifiers cci
          WHERE cci.collection_rid IN (
            SELECT cc.collection_rid
              FROM catalog_collections cc
             WHERE cc.created_by = $1
          )`,
        [createdBy],
      );
      await client.query(
        `DELETE FROM catalog_collections
          WHERE created_by = $1`,
        [createdBy],
      );
    }
    await client.query(
      `DELETE FROM catalog_properties
        WHERE created_by = $1`,
      [createdBy],
    );
    const manifestKeys = this.readCommunityCatalogPropertyKeys(manifest);
    if (manifestKeys.length > 0) {
      await this.deleteCommunityDiscoveredPropertiesForKeys(client, manifestKeys);
    } else {
      await client.query(
        `DELETE FROM discovered_properties dp
          WHERE dp.source_type = 'community'
            AND EXISTS (
              SELECT 1
                FROM publishers p
                CROSS JOIN LATERAL jsonb_array_elements(
                  CASE WHEN jsonb_typeof(p.adagents_json->'properties') = 'array'
                       THEN p.adagents_json->'properties'
                       ELSE '[]'::jsonb END
                ) AS prop
               WHERE p.source_type = 'community'
                 AND p.discovery_method = 'community_catalog'
                 AND p.created_by_user_id = $1
                 AND p.domain = dp.publisher_domain
                 AND (
                   (prop->>'property_id' IS NOT NULL AND prop->>'property_id' = dp.property_id)
                   OR (
                     prop->>'property_id' IS NULL
                     AND prop->>'name' = dp.name
                     AND prop->>'property_type' = dp.property_type
                   )
                 )
            )`,
        [createdBy],
      );
    }
    await client.query(
      `DELETE FROM publishers
        WHERE source_type = 'community'
          AND discovery_method = 'community_catalog'
          AND created_by_user_id = $1`,
      [createdBy],
    );
  }

  private readCommunityCatalogPublisherDomain(property: AdagentsProperty): string | null {
    const explicit = (property as AdagentsProperty & { publisher_domain?: unknown }).publisher_domain;
    if (typeof explicit === 'string' && explicit.trim()) {
      return canonicalizePublisherDomain(explicit);
    }

    const identifiers = Array.isArray(property.identifiers) ? property.identifiers : [];
    const domainIdentifier = identifiers.find((i) =>
      (i?.type === 'domain' || i?.type === 'subdomain')
      && typeof i.value === 'string'
      && i.value.trim().length > 0
    );
    return domainIdentifier?.value ? canonicalizePublisherDomain(domainIdentifier.value) : null;
  }

  private readCommunityCatalogCollectionPublisherDomain(collection: AdagentsCollection): string | null {
    const explicit = (collection as AdagentsCollection & { publisher_domain?: unknown }).publisher_domain;
    if (typeof explicit === 'string' && explicit.trim()) {
      return canonicalizePublisherDomain(explicit);
    }

    const distribution = Array.isArray(collection.distribution) ? collection.distribution : [];
    for (const entry of distribution) {
      if (!entry || typeof entry !== 'object') continue;
      const domainIdentifier = entry.identifiers?.find((i) =>
        i?.type === 'domain'
        && typeof i.value === 'string'
        && i.value.trim().length > 0
      );
      if (domainIdentifier?.value) return canonicalizePublisherDomain(domainIdentifier.value);
    }
    return null;
  }

  private readCommunityCatalogPropertyKeys(
    manifest?: AdagentsManifest | Record<string, unknown> | null,
  ): CommunityCatalogPropertyKey[] {
    const properties = Array.isArray(manifest?.properties) ? manifest.properties : [];
    const keys: CommunityCatalogPropertyKey[] = [];
    for (const property of properties as AdagentsProperty[]) {
      const publisherDomain = this.readCommunityCatalogPublisherDomain(property);
      if (!publisherDomain) continue;
      const propertyType = typeof property.property_type === 'string' && property.property_type
        ? property.property_type
        : 'website';
      const name = typeof property.name === 'string' && property.name
        ? property.name
        : property.property_id ?? publisherDomain;
      keys.push({
        publisherDomain,
        propertyId: typeof property.property_id === 'string' && property.property_id ? property.property_id : null,
        name,
        propertyType,
      });
    }
    return keys;
  }

  private async deleteCommunityDiscoveredPropertiesForKeys(
    client: PoolClient,
    keys: CommunityCatalogPropertyKey[],
  ): Promise<void> {
    if (keys.length === 0) return;
    const conditions: string[] = [];
    const params: unknown[] = [];
    for (const key of keys) {
      if (key.propertyId) {
        params.push(key.publisherDomain, key.propertyId);
        conditions.push(`(publisher_domain = $${params.length - 1} AND property_id = $${params.length})`);
      } else {
        params.push(key.publisherDomain, key.name, key.propertyType);
        conditions.push(`(publisher_domain = $${params.length - 2} AND name = $${params.length - 1} AND property_type = $${params.length})`);
      }
    }
    await client.query(
      `DELETE FROM discovered_properties
        WHERE source_type = 'community'
          AND (${conditions.join(' OR ')})`,
      params,
    );
  }

  private async upsertCommunityCatalogProperty(
    client: PoolClient,
    platform: string,
    publisherDomain: string,
    property: AdagentsProperty,
    catalogUrl?: string,
  ): Promise<void> {
    const propertyType = typeof property.property_type === 'string' && property.property_type
      ? property.property_type
      : 'website';
    const name = typeof property.name === 'string' && property.name
      ? property.name
      : property.property_id ?? publisherDomain;
    const identifiers = Array.isArray(property.identifiers) ? property.identifiers : [];
    const tags = Array.isArray(property.tags)
      ? property.tags.filter((tag): tag is string => typeof tag === 'string')
      : [];
    const propertyId = typeof property.property_id === 'string' && property.property_id.length > 0
      ? property.property_id
      : null;
    let updatedByPropertyId = false;

    if (propertyId) {
      const byPropertyId = await client.query(
        `UPDATE discovered_properties
            SET identifiers = CASE
                  WHEN source_type IN ('adagents_json', 'aao_hosted') THEN identifiers
                  ELSE $3::jsonb
                END,
                tags = CASE
                  WHEN source_type IN ('adagents_json', 'aao_hosted') THEN tags
                  ELSE $4
                END,
                source_type = CASE
                  WHEN source_type IN ('adagents_json', 'aao_hosted') THEN source_type
                  ELSE 'community'
                END,
                last_validated = CASE
                  WHEN source_type IN ('adagents_json', 'aao_hosted') THEN last_validated
                  ELSE NOW()
                END
          WHERE publisher_domain = $1
            AND property_id = $2`,
        [
          publisherDomain,
          propertyId,
          JSON.stringify(identifiers),
          tags,
        ],
      );
      updatedByPropertyId = (byPropertyId.rowCount ?? 0) > 0;
    }

    if (!updatedByPropertyId) {
      await client.query(
        `INSERT INTO discovered_properties (
           property_id, publisher_domain, property_type, name,
           identifiers, tags, source_type, last_validated
         ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'community', NOW())
         ON CONFLICT (publisher_domain, name, property_type) DO UPDATE SET
           property_id = CASE
             WHEN discovered_properties.source_type IN ('adagents_json', 'aao_hosted') THEN discovered_properties.property_id
             ELSE COALESCE(EXCLUDED.property_id, discovered_properties.property_id)
           END,
           identifiers = CASE
             WHEN discovered_properties.source_type IN ('adagents_json', 'aao_hosted') THEN discovered_properties.identifiers
             ELSE EXCLUDED.identifiers
           END,
           tags = CASE
             WHEN discovered_properties.source_type IN ('adagents_json', 'aao_hosted') THEN discovered_properties.tags
             ELSE EXCLUDED.tags
           END,
           source_type = CASE
             WHEN discovered_properties.source_type IN ('adagents_json', 'aao_hosted') THEN discovered_properties.source_type
             ELSE 'community'
           END,
           last_validated = CASE
             WHEN discovered_properties.source_type IN ('adagents_json', 'aao_hosted') THEN discovered_properties.last_validated
             ELSE NOW()
           END`,
        [
          propertyId,
          publisherDomain,
          propertyType,
          name,
          JSON.stringify(identifiers),
          tags,
        ],
      );
    }

    const rawIdentifiers = identifiers
      .filter((i): i is { type: string; value: string } =>
        typeof i?.type === 'string' && typeof i?.value === 'string' && i.type.length > 0 && i.value.length > 0
      )
      .map((i) => {
        const norm = normalizeIdentifier(i.type, i.value);
        return { type: norm.type, value: norm.value.toLowerCase() };
      });
    if (rawIdentifiers.length === 0) return;

    const propertyRid = uuidv7();
    await client.query(
      `INSERT INTO catalog_properties
         (property_rid, property_id, classification, source, status, adagents_url, created_by)
       VALUES ($1, $2, 'property', 'contributed', 'active', $3, $4)`,
      [
        propertyRid,
        property.property_id ?? null,
        catalogUrl ?? null,
        communityCatalogCreatedBy(platform),
      ],
    );

    for (const ident of rawIdentifiers) {
      await client.query(
        `INSERT INTO catalog_identifiers
           (id, property_rid, identifier_type, identifier_value, evidence, confidence)
         VALUES ($1, $2, $3, $4, 'community', 'strong')
         ON CONFLICT (identifier_type, identifier_value) DO NOTHING`,
        [uuidv7(), propertyRid, ident.type, ident.value],
      );
    }
  }

  async recordFailedAdagentsFetch(input: {
    domain: string;
    statusCode?: number;
    responseBytes?: number;
    resolvedUrl?: string;
  }): Promise<void> {
    const domain = canonicalizePublisherDomain(input.domain);
    const statusCode = clampHttpStatus(input.statusCode);
    await query(
      `INSERT INTO publishers
           (domain, source_type, last_http_status, last_response_bytes, resolved_url)
         VALUES ($1, 'community', $2, $3, $4)
         ON CONFLICT (domain) DO UPDATE SET
           last_http_status = EXCLUDED.last_http_status,
           last_response_bytes = EXCLUDED.last_response_bytes,
           resolved_url = EXCLUDED.resolved_url,
           adagents_missing_checks = CASE
             WHEN $5 THEN 0
             ELSE publishers.adagents_missing_checks
           END,
           updated_at = NOW()`,
        [
          domain,
          statusCode,
          input.responseBytes ?? null,
          truncateResolvedUrl(input.resolvedUrl),
          failedFetchResetsMissingCount(statusCode),
      ],
    );
  }

  /**
   * Persist an operator-triggered failed validation verdict. Unlike the
   * routine failed-fetch path, this clears a stale publisher-origin cache and
   * retires adagents_json authorizations because a human explicitly asked the
   * registry to re-check the live source of truth now.
   */
  async recordAdagentsValidationFailure(input: RecordAdagentsValidationFailureInput): Promise<void> {
    const domain = canonicalizePublisherDomain(input.domain);
    const client = await getClient();
    try {
      await client.query('BEGIN');
      await this.clearPublisherOriginAdagents(client, domain, input);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Count a revalidation_sweep check that found the publisher's own
   * adagents.json missing (HTTP 404 or 410), and once `clearThreshold`
   * consecutive checks have, clear the cached manifest and the
   * authorizations derived from it exactly as the admin revalidate path
   * does (`recordAdagentsValidationFailure`).
   *
   * Only a manifest cached from the publisher's own origin is counted
   * against (`source_type = 'adagents_json'`); a manifest cached through
   * ads.txt MANAGERDOMAIN only when `delegationWithdrawn`. A community
   * catalog row, or a publisher with nothing cached, is left alone.
   *
   * One transaction, serialized with the cache writer by the same
   * per-publisher advisory lock and fenced on the request's lease. The
   * request row records the count it reached, and for a clear the removals,
   * so a retried or reclaimed request never counts twice and the sweep
   * report can attribute these removals apart from ordinary reconcile
   * pruning. The request row is written last, so its row lock is held only
   * for the commit.
   */
  async recordAdagentsMissingCheck(input: RecordAdagentsMissingCheckInput): Promise<AdagentsMissingCheckResult> {
    const domain = canonicalizePublisherDomain(input.domain);
    const client = await getClient();
    const unchanged = (
      outcome: AdagentsMissingCheckOutcome,
      consecutiveMissing: number,
    ): AdagentsMissingCheckResult => ({
      outcome,
      consecutiveMissing,
      strike: null,
      catalogAuthorizationsRetired: 0,
      legacyAuthorizationsRemoved: 0,
      legacyAgentUrlsRemoved: [],
    });
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('lock_timeout', $1, true)", [
        `${ADAGENTS_CACHE_LOCK_TIMEOUT_MS}ms`,
      ]);
      await client.query("SELECT set_config('statement_timeout', $1, true)", [
        `${ADAGENTS_CACHE_STATEMENT_TIMEOUT_MS}ms`,
      ]);
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [domain]);
      await assertCrawlRequestLeaseHeld(client, input.crawlRequestId, input.crawlRequestLeaseToken);

      const publisher = await client.query<{
        source_type: string;
        has_manifest: boolean;
        discovery_method: string | null;
        adagents_missing_checks: number;
      }>(
        `SELECT source_type, adagents_json IS NOT NULL AS has_manifest, discovery_method,
                adagents_missing_checks
           FROM publishers
          WHERE domain = $1
          FOR UPDATE`,
        [domain],
      );
      const row = publisher.rows[0];
      const current = row?.adagents_missing_checks ?? 0;
      const request = await client.query<{ adagents_missing_strike: number | null }>(
        'SELECT adagents_missing_strike FROM publisher_crawl_requests WHERE id = $1',
        [input.crawlRequestId],
      );
      if (request.rows[0]?.adagents_missing_strike != null) {
        await client.query('COMMIT');
        return unchanged('already_counted', current);
      }
      if (!row || row.source_type !== 'adagents_json' || !row.has_manifest) {
        await client.query('COMMIT');
        return unchanged('no_publisher_origin_cache', current);
      }
      if (row.discovery_method === 'ads_txt_managerdomain' && !input.delegationWithdrawn) {
        await client.query('COMMIT');
        return unchanged('delegated', current);
      }

      const strike = current + 1;
      let removals: AdagentsCacheClearRemovals = { catalogAuthorizationsRetired: 0, legacyAgentUrlsRemoved: [] };
      const clears = strike >= input.clearThreshold;
      if (clears) {
        removals = await this.clearPublisherOriginAdagents(client, domain, input);
      }
      await client.query(
        'UPDATE publishers SET adagents_missing_checks = $2 WHERE domain = $1',
        [domain, clears ? 0 : strike],
      );
      await client.query(
        `UPDATE publisher_crawl_requests
            SET adagents_missing_strike = $2,
                cache_cleared_missing = $3,
                cleared_catalog_authorizations_retired = $4,
                cleared_legacy_authorizations_removed = $5
          WHERE id = $1`,
        [
          input.crawlRequestId,
          Math.min(strike, 32_767),
          clears,
          clears ? removals.catalogAuthorizationsRetired : null,
          clears ? removals.legacyAgentUrlsRemoved.length : null,
        ],
      );
      await client.query('COMMIT');
      return {
        outcome: clears ? 'cleared' : 'counted',
        consecutiveMissing: clears ? 0 : strike,
        strike,
        catalogAuthorizationsRetired: removals.catalogAuthorizationsRetired,
        legacyAuthorizationsRemoved: removals.legacyAgentUrlsRemoved.length,
        legacyAgentUrlsRemoved: removals.legacyAgentUrlsRemoved,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * The destructive half of a failed validation verdict, inside the caller's
   * transaction: record the verdict, drop a manifest cached from the
   * publisher's origin (`source_type = 'adagents_json'`; other source types
   * keep theirs), and remove everything projected from it — writer-owned
   * catalog authorizations, legacy adagents_json authorizations, discovered
   * and catalog properties, and the publisher's adagents collections.
   * Returns what it removed.
   */
  private async clearPublisherOriginAdagents(
    client: PoolClient,
    domain: string,
    input: RecordAdagentsValidationFailureInput,
  ): Promise<AdagentsCacheClearRemovals> {
    await client.query(
      `INSERT INTO publishers
         (domain, source_type, adagents_json, last_http_status, last_response_bytes,
          resolved_url, discovery_method, manager_domain, last_validation_error,
          last_validation_issues)
       VALUES ($1, 'community', NULL, $2, $3, $4, NULL, NULL, $5, $6::jsonb)
       ON CONFLICT (domain) DO UPDATE SET
         adagents_json = CASE
           WHEN publishers.source_type = 'adagents_json' THEN NULL
           ELSE publishers.adagents_json
         END,
         source_type = CASE
           WHEN publishers.source_type = 'adagents_json' THEN 'community'
           ELSE publishers.source_type
         END,
         last_http_status = EXCLUDED.last_http_status,
         last_response_bytes = EXCLUDED.last_response_bytes,
         resolved_url = EXCLUDED.resolved_url,
         discovery_method = CASE
           WHEN publishers.source_type = 'adagents_json' THEN NULL
           ELSE publishers.discovery_method
         END,
         manager_domain = CASE
           WHEN publishers.source_type = 'adagents_json' THEN NULL
           ELSE publishers.manager_domain
         END,
         last_validation_error = EXCLUDED.last_validation_error,
         last_validation_issues = EXCLUDED.last_validation_issues,
         adagents_missing_checks = 0,
         updated_at = NOW()`,
      [
        domain,
        clampHttpStatus(input.statusCode),
        input.responseBytes ?? null,
        truncateResolvedUrl(input.resolvedUrl),
        input.error ?? null,
        input.issues === undefined ? null : JSON.stringify(input.issues),
      ],
    );

    const retired = await client.query(
      `UPDATE catalog_agent_authorizations caa
          SET deleted_at = NOW()
        WHERE caa.evidence = 'adagents_json'
          AND caa.created_by = 'system'
          AND caa.deleted_at IS NULL
          AND (
            caa.publisher_domain = $1
            OR caa.property_rid IN (
              SELECT property_rid FROM catalog_properties
               WHERE created_by = $2
                 AND created_by LIKE 'adagents_json:%'
            )
            OR (caa.property_id_slug IS NOT NULL AND caa.property_rid IN (
              SELECT property_rid FROM catalog_properties
               WHERE created_by = $2
                 AND created_by LIKE 'adagents_json:%'
            ))
          )`,
      [domain, adagentsCreatedBy(domain)],
    );

    await client.query(
      `UPDATE discovered_publishers
          SET has_valid_adagents = FALSE,
              last_validated = NOW()
        WHERE domain = $1`,
      [domain],
    );

    // A manager's fan-out writes this publisher's legacy rows under the same
    // source, so keep the ones a manager's cached manifest still fans out
    // here: only what this publisher's own cache derived goes.
    const fannedOut = await this.agentsStillFannedOutTo(client, domain);
    const legacy = await client.query<{ agent_url: string }>(
      `DELETE FROM agent_publisher_authorizations
        WHERE publisher_domain = $1
          AND source = 'adagents_json'
          AND NOT (agent_url = ANY($2::text[]))
       RETURNING agent_url`,
      [domain, fannedOut],
    );

    await client.query(
      `DELETE FROM agent_property_authorizations apa
        USING discovered_properties dp
       WHERE apa.property_id = dp.id
         AND dp.publisher_domain = $1
         AND dp.source_type = 'adagents_json'`,
      [domain],
    );

    await client.query(
      `DELETE FROM discovered_properties
        WHERE publisher_domain = $1
          AND source_type = 'adagents_json'`,
      [domain],
    );

    await client.query(
      `DELETE FROM catalog_identifiers ci
        USING catalog_properties cp
       WHERE ci.property_rid = cp.property_rid
         AND cp.created_by = $1
         AND cp.created_by LIKE 'adagents_json:%'`,
      [adagentsCreatedBy(domain)],
    );

    await client.query(
      `DELETE FROM catalog_properties
        WHERE created_by = $1
          AND created_by LIKE 'adagents_json:%'`,
      [adagentsCreatedBy(domain)],
    );

    await this.collectionCatalog.retireMissingAdagentsCollections(
      client,
      domain,
      [],
      adagentsCreatedBy(domain),
    );

    return {
      catalogAuthorizationsRetired: retired.rowCount ?? 0,
      legacyAgentUrlsRemoved: [...new Set(legacy.rows.map((row) => row.agent_url))],
    };
  }

  /**
   * The publisher's legacy `adagents_json` agent URLs (as stored) that a
   * manager's fan-out still authorizes for it: some other publisher whose
   * manifest is cached from its own origin (not itself delegated, since a
   * delegating crawl never fans out) lists the agent with a
   * `publisher_properties` selector naming this domain, by the same rule the
   * crawler's fan-out applies (`publisherPropertiesFanoutChildDomains`).
   * Candidate managers are found through the manager's own host-level row
   * for the agent, which its crawl writes alongside the fan-out.
   */
  private async agentsStillFannedOutTo(client: PoolClient, domain: string): Promise<string[]> {
    const own = await client.query<{ agent_url: string }>(
      `SELECT agent_url FROM agent_publisher_authorizations
        WHERE publisher_domain = $1 AND source = 'adagents_json'`,
      [domain],
    );
    if (own.rows.length === 0) return [];
    const storedByKey = new Map<string, string[]>();
    for (const { agent_url: url } of own.rows) {
      const key = registryAgentUrlLookupKey(url);
      storedByKey.set(key, [...(storedByKey.get(key) ?? []), url]);
    }
    const spellings = [...new Set(own.rows.flatMap(({ agent_url: url }) => [
      url,
      ...registryAgentUrlKeySpellings(url),
    ]))];
    const managers = await client.query<{ domain: string }>(
      `SELECT DISTINCT m.domain
         FROM agent_publisher_authorizations a
         JOIN publishers m ON m.domain = a.publisher_domain
        WHERE a.source = 'adagents_json'
          AND a.publisher_domain <> $1
          AND a.agent_url = ANY($2::text[])
          AND m.source_type = 'adagents_json'
          AND m.adagents_json IS NOT NULL
          AND m.discovery_method IS DISTINCT FROM 'ads_txt_managerdomain'`,
      [domain, spellings],
    );
    const keep = new Set<string>();
    for (const { domain: manager } of managers.rows) {
      const manifest = await client.query<{ adagents_json: AdagentsManifest | null }>(
        'SELECT adagents_json FROM publishers WHERE domain = $1',
        [manager],
      );
      const agents = manifest.rows[0]?.adagents_json?.authorized_agents;
      if (!Array.isArray(agents)) continue;
      for (const agent of agents) {
        if (typeof agent?.url !== 'string') continue;
        const stored = storedByKey.get(registryAgentUrlLookupKey(agent.url));
        if (!stored) continue;
        if (!publisherPropertiesFanoutChildDomains(agent, manager).has(domain)) continue;
        for (const url of stored) keep.add(url);
      }
    }
    return [...keep];
  }

  async upsertAdagentsCache(input: UpsertAdagentsCacheInput): Promise<UpsertAdagentsCacheResult> {
    const domain = canonicalizePublisherDomain(input.domain);
    const client = await getClient();
    const collectionEvents: CollectionProjectionEvent[] = [];
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('lock_timeout', $1, true)", [
        `${ADAGENTS_CACHE_LOCK_TIMEOUT_MS}ms`,
      ]);
      await client.query("SELECT set_config('statement_timeout', $1, true)", [
        `${ADAGENTS_CACHE_STATEMENT_TIMEOUT_MS}ms`,
      ]);

      // Serialize writers for one publisher, including first discovery where
      // no row exists yet. A row lock alone cannot prevent concurrent first
      // crawls from both observing "missing" and emitting duplicate events.
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [domain]);
      if (input.crawlRequestId || input.crawlRequestLeaseToken) {
        // Heartbeats must remain able to extend the lease while a larger
        // mirror transaction is committing, so the fence takes no row lock.
        await assertCrawlRequestLeaseHeld(client, input.crawlRequestId, input.crawlRequestLeaseToken);
      }
      const previousResult = await client.query<{
        adagents_json: AdagentsManifest | null;
        supply_path_provenance: { discovery_method?: string } | null;
      }>(
        `SELECT adagents_json, supply_path_provenance FROM publishers WHERE domain = $1 FOR UPDATE`,
        [domain],
      );
      const previousManifest = previousResult.rows[0]?.adagents_json ?? null;
      const previousDiscoveryMethod = previousResult.rows[0]?.supply_path_provenance?.discovery_method;
      const previousAuthorityAdmitted = previousDiscoveryMethod === 'direct' ||
        previousDiscoveryMethod === 'authoritative_location';

      // Normalize array fields before caching. The validator only enforces
      // `authorized_agents` shape, so a publisher serving a JSON-valid file
      // with `properties: "x"` could otherwise land non-array JSONB that
      // breaks downstream readers (jsonb_array_elements / jsonb_array_length
      // error on non-arrays). Belt-and-suspenders for the SQL-side guards.
      const safeManifest: AdagentsManifest = {
        ...input.manifest,
        properties: Array.isArray(input.manifest.properties) ? input.manifest.properties : [],
        collections: Array.isArray(input.manifest.collections) ? input.manifest.collections : [],
        authorized_agents: Array.isArray(input.manifest.authorized_agents)
          ? input.manifest.authorized_agents
          : [],
      };
      const resolvedUrlForProvenance = typeof input.resolvedUrl === 'string' && input.resolvedUrl.length <= 8192
        ? input.resolvedUrl
        : null;
      const isAuthorityRefresh = input.discoveryMethod === 'direct' || input.discoveryMethod === 'authoritative_location';
      if (isAuthorityRefresh) {
        if (resolvedUrlForProvenance === null) throw new AdagentsManifestProvenanceError();
        // Migration 597 deliberately leaves historical cache rows without
        // provenance. They are not an admitted rollback baseline and must not
        // block their first authority-bound refresh.
        const previousUpdatedAt = previousAuthorityAdmitted ? manifestUpdatedAt(previousManifest) : null;
        const candidateUpdatedAt = manifestUpdatedAt(safeManifest);
        if (previousUpdatedAt !== null && (candidateUpdatedAt === null || candidateUpdatedAt < previousUpdatedAt)) {
          throw new AdagentsManifestRollbackError();
        }
        // Bind pin admission to the same transaction that adopts the manifest
        // and projects its catalog authorizations. A pointer swap throws here,
        // before any cache/catalog mutation; later failures roll the pin back.
        const admitted = await supplyPathSnapshotEvidence(domain, {
          manifest: safeManifest,
          resolvedUrl: resolvedUrlForProvenance,
          discoveryMethod: input.discoveryMethod ?? null,
          fetchedAt: new Date(),
          expiresAt: input.expiresAt ?? null,
        }, new PostgresStateStore(client));
        if (admitted.manifest === null) throw new AdagentsManifestProvenanceError();
      }
      const changedFields = adagentsChangedFields(previousManifest, safeManifest);
      const writePublisherRevisionEvent = async (): Promise<void> => {
        if (!input.eventsDb || changedFields.length === 0) return;
        const count = (field: string): number => {
          const value = safeManifest[field];
          return Array.isArray(value) ? value.length : 0;
        };
        await input.eventsDb.writeEvent({
          event_type: previousManifest ? 'publisher.adagents_changed' : 'publisher.adagents_discovered',
          entity_type: 'publisher',
          entity_id: domain,
          payload: {
            publisher_domain: domain,
            agent_count: count('authorized_agents'),
            property_count: count('properties'),
            collection_count: count('collections'),
            format_count: count('formats'),
            placement_count: count('placements'),
            changed_fields: changedFields,
            source: input.publisherEventSource ?? 'catalog_crawl',
            discovery_method: input.discoveryMethod,
            manager_domain: input.managerDomain,
          },
          actor: input.publisherEventActor ?? (input.discoveryMethod === 'ads_txt_managerdomain'
            ? 'pipeline:manager_revalidation'
            : 'pipeline:catalog_crawl'),
        }, client);
      };
      const enqueueDelegatingPublishers = async (): Promise<number> => {
        if (changedFields.length === 0) return 0;
        const result = await client.query(
          `INSERT INTO manager_revalidation_queue
             (publisher_domain, manager_domain, enqueued_at, next_attempt_after, attempts, last_attempted_at, last_error)
           SELECT domain, $1, NOW(), NOW(), 0, NULL, NULL
             FROM publishers
            WHERE manager_domain = $1
           ON CONFLICT (publisher_domain) DO UPDATE SET
             manager_domain = EXCLUDED.manager_domain,
             enqueued_at = NOW(),
             next_attempt_after = NOW(),
             attempts = 0,
             last_attempted_at = NULL,
             last_error = NULL`,
          [domain],
        );
        return result.rowCount ?? 0;
      };

      await client.query(
        `INSERT INTO publishers
           (domain, adagents_json, source_type, last_validated, expires_at,
            last_http_status, last_response_bytes, resolved_url,
            discovery_method, manager_domain, supply_path_provenance)
         VALUES ($1, $2::jsonb, 'adagents_json', NOW(), $3, $4, $5, $6, $7, $8,
           CASE WHEN $9::text IS NOT NULL THEN jsonb_build_object('resolved_url', $9::text, 'discovery_method', $7::text, 'fetched_at', NOW(), 'expires_at', $3::timestamptz) ELSE NULL END)
         ON CONFLICT (domain) DO UPDATE SET
           adagents_json = EXCLUDED.adagents_json,
           supply_path_provenance = EXCLUDED.supply_path_provenance,
           source_type = 'adagents_json',
           last_validated = NOW(),
           expires_at = EXCLUDED.expires_at,
           last_http_status = EXCLUDED.last_http_status,
           last_response_bytes = EXCLUDED.last_response_bytes,
           resolved_url = EXCLUDED.resolved_url,
           discovery_method = EXCLUDED.discovery_method,
           manager_domain = EXCLUDED.manager_domain,
           last_validation_error = NULL,
           last_validation_issues = NULL,
           adagents_missing_checks = 0,
           updated_at = NOW()`,
        [
          domain,
          JSON.stringify(safeManifest),
          input.expiresAt ?? null,
          clampHttpStatus(input.statusCode),
          input.responseBytes ?? null,
          truncateResolvedUrl(input.resolvedUrl),
          input.discoveryMethod ?? null,
          input.managerDomain ?? null,
          resolvedUrlForProvenance,
        ]
      );

      // `revoked_publisher_domains[]` precedence: if this manifest revokes
      // the source domain, skip property and authorization projection
      // entirely AND retire any catalog rows that a prior projection of
      // this same publisher had landed. The publishers row stays as the
      // verbatim cache of the manifest, but every writer-owned catalog
      // row (`evidence='adagents_json'`, `created_by='system'`) gets
      // soft-deleted so the index stops authorizing the revoked
      // publisher on the next refresh. Without this retirement the
      // revocation is advisory only — stale rows from before the
      // revocation would continue to serve, defeating the security gate
      // the spec promises. See managed-networks.mdx (Publisher
      // revocation) and the reconciliation block below this branch.
      const revokedDomains = extractRevokedPublisherDomains(safeManifest);
      if (revokedDomains.has(domain)) {
        log.info(
          { domain, revokedCount: revokedDomains.size },
          'Revoking projection: source domain appears in revoked_publisher_domains[] — retiring all writer-owned catalog rows for this publisher'
        );
        // Soft-delete every writer-owned CAA row for this publisher.
        // currentCanonical is empty: no authorized_agents[] entries
        // survive revocation. The OR-chain matches all three writer
        // shapes (publisher-wide, property_rid-keyed, slug-keyed).
        const revokedAuthorizations = await client.query(
          `UPDATE catalog_agent_authorizations caa
              SET deleted_at = NOW()
            WHERE caa.evidence = 'adagents_json'
              AND caa.created_by = 'system'
              AND caa.deleted_at IS NULL
              AND (
                caa.publisher_domain = $1
                OR caa.property_rid IN (
                  SELECT property_rid FROM catalog_properties
                   WHERE created_by = $2
                     AND created_by LIKE 'adagents_json:%'
                )
                OR (caa.property_id_slug IS NOT NULL AND caa.property_rid IN (
                  SELECT property_rid FROM catalog_properties
                   WHERE created_by = $2
                     AND created_by LIKE 'adagents_json:%'
                ))
              )`,
          [domain, adagentsCreatedBy(domain)],
        );
        collectionEvents.push(
          ...await this.collectionCatalog.retireMissingAdagentsCollections(
            client,
            domain,
            [],
            adagentsCreatedBy(domain),
          ),
        );
        if (input.eventsDb && collectionEvents.length > 0) {
          await input.eventsDb.writeEvents(
            collectionProjectionWriteEvents(
              collectionEvents,
              input.collectionEventActor ?? 'pipeline:catalog_crawl',
            ),
            client,
          );
        }
        await writePublisherRevisionEvent();
        const managerRevalidationsEnqueued = await enqueueDelegatingPublishers();
        await client.query('COMMIT');
        return {
          collectionEvents,
          changedFields,
          managerRevalidationsEnqueued,
          catalogAuthorizationsRetired: revokedAuthorizations.rowCount ?? 0,
        };
      }

      const properties = Array.isArray(safeManifest.properties) ? safeManifest.properties : [];
      for (let i = 0; i < properties.length; i += 1) {
        const savepoint = `prop_${i}`;
        await client.query(`SAVEPOINT ${savepoint}`);
        try {
          await this.projectPropertyToCatalog(client, domain, properties[i]);
          await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        } catch (err) {
          await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          log.warn(
            {
              domain,
              propertyId: properties[i]?.property_id,
              propertyIndex: i,
              err: err instanceof Error ? err.message : err,
            },
            'Catalog projection failed for property; skipping'
          );
        }
      }

      const collections = Array.isArray(safeManifest.collections) ? safeManifest.collections : [];
      const currentCollectionIds = collections
        .map((collection) => collection?.collection_id)
        .filter((collectionId): collectionId is string =>
          typeof collectionId === 'string' && collectionId.trim().length > 0
        )
        .map((collectionId) => collectionId.trim());
      collectionEvents.push(
        ...await this.collectionCatalog.retireMissingAdagentsCollections(
          client,
          domain,
          currentCollectionIds,
          adagentsCreatedBy(domain),
        ),
      );
      const carriageHostManifests = await loadCarriageHostManifests(client, collections);
      for (let i = 0; i < collections.length; i += 1) {
        const collection = collections[i];
        const savepoint = `collection_${i}`;
        await client.query(`SAVEPOINT ${savepoint}`);
        try {
          const event = await this.collectionCatalog.projectCollection(client, {
            publisherDomain: domain,
            collection: collection as Record<string, unknown>,
            evidence: 'adagents_json',
            confidence: 'authoritative',
            source: 'authoritative',
            adagentsUrl: `https://${domain}/.well-known/adagents.json`,
            createdBy: adagentsCreatedBy(domain),
            hostManifests: carriageHostManifests,
          });
          if (event) collectionEvents.push(event);
          await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        } catch (err) {
          await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          log.warn(
            {
              domain,
              collectionId: collection?.collection_id,
              collectionIndex: i,
              err: err instanceof Error ? err.message : err,
            },
            'Catalog projection failed for collection; skipping'
          );
        }
      }

      // Project authorized_agents → catalog_agent_authorizations. Each
      // entry runs in its own savepoint so a malformed entry doesn't
      // lose the rest of the manifest. Identity-side projection (above)
      // ran first so property_ids slugs can be resolved against
      // catalog_properties rows the writer just created.
      const authEntries = Array.isArray(safeManifest.authorized_agents)
        ? safeManifest.authorized_agents
        : [];
      for (let i = 0; i < authEntries.length; i += 1) {
        const savepoint = `auth_${i}`;
        await client.query(`SAVEPOINT ${savepoint}`);
        try {
          await this.projectAuthorizationToCatalog(client, domain, authEntries[i]);
          await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        } catch (err) {
          await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          log.warn(
            {
              domain,
              agentUrl: authEntries[i]?.url,
              authIndex: i,
              err: err instanceof Error ? err.message : err,
            },
            'Catalog auth projection failed for entry; skipping'
          );
        }
      }

      // Reconcile: soft-delete catalog rows for agents that USED to be
      // authorized by this manifest but no longer appear. Without this
      // the writer is upsert-only and an agent removed from the
      // publisher's adagents.json would linger in the index forever
      // (the original wonderstruck-shaped follow-up bug). Scoped to
      // writer-sourced rows (`evidence='adagents_json'`,
      // `created_by='system'`) so promotions, agent_claim rows, and
      // third-party-attested rows are untouched.
      // An entry that cannot be keyed drops out of the keep-set, so the
      // reconcile below deletes whatever it used to authorize. Say so: the
      // key is stricter than the pre-#7830 one (it rejects anything that is
      // not an absolute http(s) URL, and rejects userinfo), so an entry that
      // keyed fine before can start disappearing silently.
      const currentCanonical: string[] = [];
      for (const entry of authEntries) {
        if (!entry?.url || typeof entry.url !== 'string') continue;
        const key = canonicalizeAgentUrl(entry.url);
        if (key === null) {
          log.warn(
            { publisherDomain: domain, agentUrl: entry.url },
            'Manifest agent_url failed canonicalization: its catalog rows will be retired'
          );
          continue;
        }
        currentCanonical.push(key);
      }
      // Catalog rows for this publisher live under either
      //   publisher_domain = $1   (publisher-wide rows)
      //   property_rid IN (catalog_properties.created_by='adagents_json:$1')
      //   property_id_slug IS NOT NULL with created_by='adagents_json:$1' (slug-keyed)
      // The OR-chain covers all three writer shapes.
      const retiredAuthorizations = await client.query(
        `UPDATE catalog_agent_authorizations caa
            SET deleted_at = NOW()
          WHERE caa.evidence = 'adagents_json'
            AND caa.created_by = 'system'
            AND caa.deleted_at IS NULL
            AND NOT (caa.agent_url_canonical = ANY($2::text[]))
            AND (
              caa.publisher_domain = $1
              OR caa.property_rid IN (
                SELECT property_rid FROM catalog_properties
                 WHERE created_by = $3
                   AND created_by LIKE 'adagents_json:%'
              )
              OR (caa.property_id_slug IS NOT NULL AND caa.property_rid IN (
                SELECT property_rid FROM catalog_properties
                 WHERE created_by = $3
                   AND created_by LIKE 'adagents_json:%'
              ))
            )`,
        [domain, currentCanonical, adagentsCreatedBy(domain)],
      );

      if (input.eventsDb && collectionEvents.length > 0) {
        await input.eventsDb.writeEvents(
          collectionProjectionWriteEvents(
            collectionEvents,
            input.collectionEventActor ?? 'pipeline:catalog_crawl',
          ),
          client,
        );
      }

      await writePublisherRevisionEvent();
      const managerRevalidationsEnqueued = await enqueueDelegatingPublishers();

      await client.query('COMMIT');
      return {
        collectionEvents,
        changedFields,
        managerRevalidationsEnqueued,
        catalogAuthorizationsRetired: retiredAuthorizations.rowCount ?? 0,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Read the cached adagents.json body for a domain. Used by the crawler
   * to decide whether a re-fetch produced an actual content change before
   * fanning out manager re-validation. Returns null when the domain has
   * never been successfully crawled.
   */
  async getCachedAdagentsJson(domain: string): Promise<AdagentsManifest | null> {
    const client = await getClient();
    try {
      const r = await client.query<{ adagents_json: AdagentsManifest | null }>(
        `SELECT adagents_json FROM publishers WHERE domain = $1 LIMIT 1`,
        [canonicalizePublisherDomain(domain)],
      );
      return r.rows[0]?.adagents_json ?? null;
    } finally {
      client.release();
    }
  }

  /** Manifest-bound successful-fetch provenance; last-attempt diagnostics are never authority evidence. */
  async getSupplyPathSnapshot(domain: string): Promise<import('../services/supply-path-snapshot.js').SupplyPathSnapshot> {
    const result = await query<{
      adagents_json: AdagentsManifest | null;
      supply_path_provenance: { resolved_url?: string; discovery_method?: string; fetched_at?: string; expires_at?: string } | null;
    }>(
      "SELECT CASE WHEN source_type = 'adagents_json' THEN adagents_json ELSE NULL END AS adagents_json, supply_path_provenance FROM publishers WHERE domain = $1 LIMIT 1",
      [canonicalizePublisherDomain(domain)],
    );
    const row = result.rows[0];
    const provenance = row?.supply_path_provenance;
    return {
      manifest: provenance ? row?.adagents_json ?? null : null,
      resolvedUrl: provenance?.resolved_url ?? null,
      discoveryMethod: provenance?.discovery_method ?? null,
      fetchedAt: provenance?.fetched_at ? new Date(provenance.fetched_at) : null,
      expiresAt: provenance?.expires_at ? new Date(provenance.expires_at) : null,
    };
  }

  /**
   * Insert one queue row per publisher delegating to this manager via
   * ads.txt MANAGERDOMAIN. Idempotent: if a publisher is already queued
   * (e.g. previous fan-out hasn't drained yet), the row is reset to
   * "due now" with attempts=0 so the upstream manager change supersedes
   * any in-flight backoff. Returns the number of rows touched (inserts
   * + ON CONFLICT updates) — a delegating publisher with a stale row
   * still counts since the supersede is the load-bearing semantic.
   *
   * The SELECT scans the partial index added in migration 470
   * (idx_publishers_manager_domain) so the lookup stays cheap even at
   * managed-network scale.
   */
  async enqueueManagerRevalidation(managerDomain: string): Promise<number> {
    const client = await getClient();
    try {
      const r = await client.query(
        `INSERT INTO manager_revalidation_queue
           (publisher_domain, manager_domain, enqueued_at, next_attempt_after, attempts, last_attempted_at, last_error)
         SELECT domain, $1, NOW(), NOW(), 0, NULL, NULL
           FROM publishers
          WHERE manager_domain = $1
         ON CONFLICT (publisher_domain) DO UPDATE SET
           manager_domain = EXCLUDED.manager_domain,
           enqueued_at = NOW(),
           next_attempt_after = NOW(),
           attempts = 0,
           last_attempted_at = NULL,
           last_error = NULL`,
        [canonicalizePublisherDomain(managerDomain)],
      );
      return r.rowCount ?? 0;
    } finally {
      client.release();
    }
  }

  /**
   * Pull a bounded batch of due rows from the queue. The caller (crawler
   * worker tick) must call markRevalidationSucceeded / Failed for each
   * returned row to advance the queue.
   */
  async dequeueRevalidationBatch(
    limit: number,
  ): Promise<Array<{ publisher_domain: string; manager_domain: string; attempts: number }>> {
    const client = await getClient();
    try {
      const r = await client.query<{
        publisher_domain: string;
        manager_domain: string;
        attempts: number;
      }>(
        `SELECT publisher_domain, manager_domain, attempts
           FROM manager_revalidation_queue
          WHERE next_attempt_after <= NOW()
          ORDER BY enqueued_at ASC
          LIMIT $1`,
        [limit],
      );
      return r.rows;
    } finally {
      client.release();
    }
  }

  async markRevalidationSucceeded(publisherDomain: string): Promise<void> {
    const client = await getClient();
    try {
      await client.query(
        `DELETE FROM manager_revalidation_queue WHERE publisher_domain = $1`,
        [canonicalizePublisherDomain(publisherDomain)],
      );
    } finally {
      client.release();
    }
  }

  /**
   * Advance the queue row with exponential backoff. Schedule mirrors the
   * catalog_crawl_queue cadence (1h / 6h / 24h / 72h) so a manager whose
   * file is briefly unparseable doesn't clog the queue forever.
   */
  async markRevalidationFailed(publisherDomain: string, err: string): Promise<void> {
    const client = await getClient();
    try {
      await client.query(
        `UPDATE manager_revalidation_queue
            SET attempts = attempts + 1,
                last_attempted_at = NOW(),
                last_error = LEFT($2, 500),
                next_attempt_after = NOW() + CASE
                  WHEN attempts < 1 THEN INTERVAL '1 hour'
                  WHEN attempts < 2 THEN INTERVAL '6 hours'
                  WHEN attempts < 3 THEN INTERVAL '1 day'
                  ELSE INTERVAL '3 days'
                END
          WHERE publisher_domain = $1`,
        [canonicalizePublisherDomain(publisherDomain), err],
      );
    } finally {
      client.release();
    }
  }

  /**
   * Project a single adagents.json property into catalog_properties +
   * catalog_identifiers. Catalog rows are tagged
   * evidence='adagents_json' / confidence='authoritative' so a property
   * crawled now is indistinguishable from one seeded by migration 336.
   *
   * Tenant isolation rules — load-bearing for catalog correctness:
   *
   *  1. Cross-publisher domain claims are refused. A `domain` or `subdomain`
   *     identifier in the property must lexically belong to the publisher
   *     (equal to or a subdomain of publisherDomain). Otherwise the entire
   *     property is dropped — a manifest at attacker.example cannot land an
   *     authoritative claim for `domain:victim.example`.
   *
   *  2. Cross-publisher rid reuse is refused. If any matched rid was
   *     authored by another publisher's adagents.json, refuse — even
   *     ON CONFLICT DO NOTHING on the identifier insert wouldn't stop a
   *     reuse-branch UPDATE from rebinding adagents_url.
   *
   *  3. Multi-rid conflation is refused. If the identifier set spans
   *     multiple distinct existing rids, silent merging requires human
   *     review (catalog_disputes).
   *
   *  4. Foreign-rid reuse requires an anchor. If the matched rid was created
   *     by a non-adagents source (system seed, community, brand_json, member
   *     resolve), reuse is only allowed when the property carries at least
   *     one publisher-anchored identifier. Without this, an unanchored
   *     manifest can reach a seed rid via a bundle ID and overwrite its
   *     adagents_url via COALESCE.
   *
   *  5. Otherwise, reuse the single matching own-rid (re-crawl) or mint
   *     a new one. Identifiers go in with ON CONFLICT DO NOTHING so a
   *     non-anchor identifier already claimed by another rid silently
   *     drops rather than rebinding.
   */
  private async projectPropertyToCatalog(
    client: PoolClient,
    publisherDomain: string,
    property: AdagentsProperty,
  ): Promise<void> {
    const explicitPublisher = typeof property.publisher_domain === 'string' && property.publisher_domain.trim().length > 0
      ? canonicalizePublisherDomain(property.publisher_domain)
      : publisherDomain;
    if (explicitPublisher !== publisherDomain) {
      log.warn(
        { publisherDomain, propertyId: property.property_id, explicitPublisher },
        'Catalog projection refused: property.publisher_domain does not match publisher'
      );
      return;
    }

    const rawIdentifiers = Array.isArray(property.identifiers) ? property.identifiers : [];
    const identifiers = rawIdentifiers
      .filter((i): i is { type: string; value: string } =>
        typeof i?.type === 'string' && typeof i?.value === 'string' && i.type.length > 0 && i.value.length > 0
      )
      .map((i) => {
        const norm = normalizeIdentifier(i.type, i.value);
        // catalog_identifiers.chk_identifier_lowercase requires the entire value
        // to be lowercase. normalizeRssUrl preserves URL path case, and any
        // future identifier type may also leak case; lowercase defensively to
        // match the migration 336 seed and avoid silent rollbacks.
        return { type: norm.type, value: norm.value.toLowerCase() };
      });

    if (identifiers.length === 0) return;

    // Rule 1 — refuse cross-publisher domain claims.
    const crossPublisherClaims = identifiers.filter(
      (i) =>
        (i.type === 'domain' || i.type === 'subdomain')
        && !isPublisherDomainAnchor(publisherDomain, i.type, i.value)
    );
    if (crossPublisherClaims.length > 0) {
      log.warn(
        {
          publisherDomain,
          propertyId: property.property_id,
          crossPublisherClaims,
        },
        'Catalog projection refused: property declares domain identifiers outside the publisher\'s domain'
      );
      return;
    }

    const hasAnchor = identifiers.some((i) =>
      isPublisherDomainAnchor(publisherDomain, i.type, i.value)
    );

    const tupleParams: unknown[] = [];
    const tuplePlaceholders = identifiers
      .map((ident, i) => {
        tupleParams.push(ident.type, ident.value);
        return `($${i * 2 + 1}, $${i * 2 + 2})`;
      })
      .join(', ');

    // ORDER BY for determinism: when multiple distinct rids match, the same
    // input always picks the same one (oldest first), so re-runs converge.
    const existing = await client.query<{ property_rid: string; created_by: string | null }>(
      `SELECT DISTINCT cp.property_rid, cp.created_by
         FROM catalog_identifiers ci
         JOIN catalog_properties cp ON cp.property_rid = ci.property_rid
        WHERE (ci.identifier_type, ci.identifier_value) IN (${tuplePlaceholders})
        ORDER BY cp.created_by, cp.property_rid`,
      tupleParams
    );

    const expectedCreatedBy = adagentsCreatedBy(publisherDomain);

    // Rule 2 — refuse cross-publisher rid reuse.
    const conflicting = existing.rows.filter((r) =>
      typeof r.created_by === 'string'
      && r.created_by.startsWith(ADAGENTS_CREATED_BY_PREFIX)
      && r.created_by !== expectedCreatedBy
    );
    if (conflicting.length > 0) {
      log.warn(
        {
          publisherDomain,
          propertyId: property.property_id,
          conflictingCreatedBy: conflicting.map((r) => r.created_by),
          conflictingRids: conflicting.map((r) => r.property_rid),
        },
        'Catalog projection refused: property identifiers are claimed by another publisher manifest'
      );
      return;
    }

    // Rule 3 — refuse multi-rid conflation.
    const ownRids = Array.from(new Set(existing.rows.map((r) => r.property_rid)));
    if (ownRids.length > 1) {
      log.warn(
        { publisherDomain, propertyId: property.property_id, rids: ownRids },
        'Catalog projection refused: identifier set spans multiple existing properties (merge requires moderation)'
      );
      return;
    }

    const adagentsUrl = `https://${publisherDomain}/.well-known/adagents.json`;
    let propertyRid: string;

    if (ownRids.length === 1) {
      const matchedCreatedBy = existing.rows[0].created_by;
      const isOwnRecrawl = matchedCreatedBy === expectedCreatedBy;

      // Rule 4 — foreign rid reuse requires an anchor. The publisher must
      // produce a domain/subdomain identifier under their own domain to take
      // ownership of (or update adagents_url on) a rid created by another
      // source. Without this, a manifest declaring only a bundle ID could
      // reach a seed rid via that bundle ID and rebind adagents_url.
      if (!isOwnRecrawl && !hasAnchor) {
        log.warn(
          {
            publisherDomain,
            propertyId: property.property_id,
            matchedCreatedBy,
            matchedRid: ownRids[0],
          },
          'Catalog projection refused: cannot adopt a non-adagents rid without a publisher-anchored identifier'
        );
        return;
      }

      propertyRid = ownRids[0];
      // Anchor-adopt promotion: when a publisher's adagents.json claims a rid
      // previously created by community/enrichment/contributed flows AND
      // anchors via a domain identifier under their own host, the publisher
      // is now the source-of-truth pipeline for this property. Promote
      // source → 'authoritative' and rebind created_by →
      // 'adagents_json:<publisher>' so downstream queries that filter by
      // created_by (auth projection in projectAuthorizationToCatalog,
      // publisher_domain derivation in v_effective_agent_authorizations)
      // see this row as a publisher-owned authoritative entry. Without
      // this rebind, the auth projection's
      // `WHERE created_by = 'adagents_json:<pub>' AND property_id = ANY(...)`
      // returns 0 rows for properties that were already in the catalog
      // under a different pipeline — silently dropping the manifest's
      // authorized_agents[] entries on the floor.
      //
      // Own re-crawls (matchedCreatedBy === expectedCreatedBy) re-set
      // source_updated_at without changing created_by; the SET below is
      // idempotent for that case.
      await client.query(
        `UPDATE catalog_properties SET
           source_updated_at = NOW(),
           updated_at = NOW(),
           adagents_url = COALESCE(adagents_url, $2),
           property_id = COALESCE(property_id, $3),
           source = 'authoritative',
           created_by = $4
         WHERE property_rid = $1`,
        [propertyRid, adagentsUrl, property.property_id ?? null, expectedCreatedBy]
      );
    } else {
      propertyRid = uuidv7();
      await client.query(
        `INSERT INTO catalog_properties
           (property_rid, property_id, classification, source, status, adagents_url, created_by)
         VALUES ($1, $2, 'property', 'authoritative', 'active', $3, $4)`,
        [propertyRid, property.property_id ?? null, adagentsUrl, expectedCreatedBy]
      );
    }

    for (const ident of identifiers) {
      await client.query(
        `INSERT INTO catalog_identifiers
           (id, property_rid, identifier_type, identifier_value, evidence, confidence)
         VALUES ($1, $2, $3, $4, 'adagents_json', 'authoritative')
         ON CONFLICT (identifier_type, identifier_value) DO NOTHING`,
        [uuidv7(), propertyRid, ident.type, ident.value]
      );
    }
  }

  /**
   * Project a single authorized_agents[] entry into
   * catalog_agent_authorizations.
   *
   * v1 covers three of the six authorization_type variants the spec
   * enumerates:
   *   - property_ids        — one row per resolved property_rid
   *   - inline_properties   — same shape using the entry's inline
   *                           properties[] (the writer projects those
   *                           to catalog first, then references them)
   *   - publisher_properties — only the lexical-anchor case lands
   *                            (entry.publisher_domain == publisherDomain)
   *                            with selection_type='all', 'by_id', or
   *                            'by_tag'. Cross-publisher claims are refused
   *                            per spec.
   *   - no authorization_type (publisher-wide) — one row with
   *                            property_rid IS NULL, publisher_domain set
   *
   * Variants explicitly skipped:
   *   - property_tags, signal_ids, signal_tags — deferred per spec.
   *     The legacy agent_publisher_authorizations table continues to
   *     serve these via the UNION reader during dual-read.
   *
   * Security:
   *   - agent_url canonicalization at the writer matches the schema
   *     CHECK in migration 625 (lowercase scheme and authority, no root
   *     trailing slash, no fragment or userinfo; embedded '*' rejected).
   *   - publisher_properties cross-publisher refusal via the anchor rule.
   *   - property_ids slugs that don't resolve to a catalog_properties
   *     row owned by this publisher are skipped (legacy-only data
   *     served by UNION reader).
   *
   * evidence='adagents_json', created_by='system' for all writer-sourced
   * rows. agent_claim writes flow through a separate path
   * (federated-index recordPublisherFromAgent).
   */
  private async projectAuthorizationToCatalog(
    client: PoolClient,
    publisherDomain: string,
    entry: AdagentsAuthorizedAgent,
  ): Promise<void> {
    if (!entry?.url || typeof entry.url !== 'string') return;
    const agentCanonical = canonicalizeAgentUrl(entry.url);
    if (agentCanonical === null) {
      log.warn(
        { publisherDomain, agentUrl: entry.url },
        'Skipping auth projection: agent_url failed canonicalization'
      );
      return;
    }
    const agentRaw = entry.url.trim();
    const authorizedFor = typeof entry.authorized_for === 'string'
      ? entry.authorized_for.slice(0, 500)
      : null;
    // Publisher-pinned JWK set. Adagents.json schema stores it inline on
    // the authorized_agents entry, so it applies uniformly to every row
    // this entry projects (per-property fan-out shares the same keys).
    // Null when the publisher didn't declare a pin — consumers fall back
    // to the agent-hosted JWKS per spec R-2.
    const signingKeys = Array.isArray(entry.signing_keys) && entry.signing_keys.length > 0
      ? JSON.stringify(entry.signing_keys)
      : null;

    // Collection constraints ride on every row this entry projects, same as
    // signing_keys, so registry consumers see the narrowing instead of an
    // unqualified property grant. Selectors are re-validated at the writer;
    // an entry whose declared constraint yields zero usable selectors is
    // skipped entirely (fail closed) rather than projected as unconstrained.
    let collectionsJson: string | null = null;
    if (entry.collections !== undefined) {
      const selectors = (Array.isArray(entry.collections) ? entry.collections : [])
        .filter((selector): selector is { publisher_domain: string; collection_ids?: string[] } =>
          !!selector && typeof selector === 'object'
          && typeof (selector as { publisher_domain?: unknown }).publisher_domain === 'string'
          && (selector as { publisher_domain: string }).publisher_domain.length > 0
          && ((selector as { collection_ids?: unknown }).collection_ids === undefined
            || (Array.isArray((selector as { collection_ids?: unknown }).collection_ids)
              && ((selector as { collection_ids: unknown[] }).collection_ids).length > 0
              && ((selector as { collection_ids: unknown[] }).collection_ids)
                .every((id) => typeof id === 'string' && id.length > 0))))
        .map((selector) => selector.collection_ids === undefined
          ? { publisher_domain: selector.publisher_domain }
          : { publisher_domain: selector.publisher_domain, collection_ids: [...new Set(selector.collection_ids)] });
      if (selectors.length === 0) {
        log.warn(
          { publisherDomain, agentUrl: agentCanonical },
          'Skipping auth projection: collections constraint present but unparseable (fail closed)'
        );
        return;
      }
      collectionsJson = JSON.stringify(selectors);
    }

    const variant = entry.authorization_type;

    if (variant === 'property_tags' || variant === 'signal_ids' || variant === 'signal_tags') {
      // Deferred per spec. Legacy table serves these.
      log.debug(
        { publisherDomain, agentUrl: agentCanonical, variant },
        'Skipping auth projection: variant not supported in v1'
      );
      return;
    }

    // Resolve the set of (property_rid OR publisher-wide) targets for this entry.
    // Keep the literal LIKE predicate on each catalog query below. Equality to
    // adagentsCreatedBy(...) implies it at runtime, but PostgreSQL needs the
    // partial-index predicate in the SQL to use idx_catalog_properties_adagents_lookup.
    const targets: Array<{ propertyRid: string | null; slug: string | null }> = [];

    if (variant === 'property_ids') {
      const slugs = Array.isArray(entry.property_ids)
        ? entry.property_ids.filter((s): s is string => typeof s === 'string' && s.length > 0)
        : [];
      if (slugs.length === 0) return;
      const rows = await client.query<{ property_rid: string; property_id: string }>(
        `SELECT property_rid, property_id
           FROM catalog_properties
          WHERE created_by = $1
            AND created_by LIKE 'adagents_json:%'
            AND property_id = ANY($2)`,
        [adagentsCreatedBy(publisherDomain), slugs]
      );
      for (const row of rows.rows) {
        targets.push({ propertyRid: row.property_rid, slug: row.property_id });
      }
    } else if (variant === 'inline_properties') {
      // Inline properties were just projected (they ride in entry.properties[]
      // and get the same security guards as top-level properties via the
      // existing project loop). Resolve their rids the same way as
      // property_ids, keyed on the publisher's manifest slug.
      const inline = Array.isArray(entry.properties) ? entry.properties : [];
      // First, project each inline property — the entry's own properties[]
      // wasn't visited by the top-level loop because they live inside this
      // auth entry, not the manifest's top-level properties[]. A failure
      // in any inline projection aborts the postgres transaction; the
      // outer per-entry SAVEPOINT (auth_${i} in upsertAdagentsCache) owns
      // the rollback boundary, so a single bad inline property drops the
      // whole entry — all-or-nothing per entry.
      for (const prop of inline) {
        await this.projectPropertyToCatalog(client, publisherDomain, prop);
      }
      const slugs = inline
        .map((p) => p?.property_id)
        .filter((s): s is string => typeof s === 'string' && s.length > 0);
      if (slugs.length > 0) {
        const rows = await client.query<{ property_rid: string; property_id: string }>(
          `SELECT property_rid, property_id
             FROM catalog_properties
            WHERE created_by = $1
              AND created_by LIKE 'adagents_json:%'
              AND property_id = ANY($2)`,
          [adagentsCreatedBy(publisherDomain), slugs]
        );
        for (const row of rows.rows) {
          targets.push({ propertyRid: row.property_rid, slug: row.property_id });
        }
      }
    } else if (variant === 'publisher_properties') {
      const sels = Array.isArray(entry.publisher_properties) ? entry.publisher_properties : [];
      for (const sel of sels) {
        // The spec requires XOR — exactly one of `publisher_domain` (singular)
        // or `publisher_domains[]` (compact) is present on each selector. A
        // manifest with both populated is malformed and dangerous: a writer
        // that accepts the union turns a singular-points-at-victim + plural-
        // points-at-source shape into an unintended permissive projection.
        // Refuse and log rather than picking a winner.
        const hasSingular = typeof sel?.publisher_domain === 'string' && sel.publisher_domain.length > 0;
        const hasPlural = Array.isArray(sel?.publisher_domains) && sel.publisher_domains.length > 0;
        if (hasSingular && hasPlural) {
          log.warn(
            { publisherDomain, agentUrl: agentCanonical, selPub: sel.publisher_domain, selPubsCount: sel.publisher_domains?.length },
            'Skipping auth projection: publisher_properties entry violates singular/plural XOR (both present)'
          );
          continue;
        }
        // A selector claims the publisher if the source publisherDomain matches
        // either the singular publisher_domain or any entry in the compact
        // publisher_domains[] array. Both forms are equivalent for projection.
        const selPubSingular = hasSingular ? canonicalizePublisherDomain(sel.publisher_domain!) : null;
        const selPubInList = hasPlural
          && sel.publisher_domains!.some((d) => typeof d === 'string' && canonicalizePublisherDomain(d) === publisherDomain);
        if (selPubSingular !== publisherDomain && !selPubInList) {
          // Cross-publisher third-party-sales claim. Refused per spec — the
          // writer cannot land an authoritative row for another publisher's
          // properties without out-of-band corroboration.
          log.warn(
            {
              publisherDomain,
              agentUrl: agentCanonical,
              selPub: selPubSingular,
              selPubsCount: hasPlural ? sel.publisher_domains!.length : 0,
            },
            'Skipping auth projection: publisher_properties claims a different publisher (cross-publisher refused)'
          );
          continue;
        }
        const selectionType = sel?.selection_type;
        if (selectionType === 'all') {
          const rows = await client.query<{ property_rid: string; property_id: string | null }>(
            `SELECT property_rid, property_id
               FROM catalog_properties
              WHERE created_by = $1
                AND created_by LIKE 'adagents_json:%'`,
            [adagentsCreatedBy(publisherDomain)]
          );
          for (const row of rows.rows) {
            targets.push({ propertyRid: row.property_rid, slug: row.property_id });
          }
        } else if (selectionType === 'by_id') {
          const slugs = Array.isArray(sel.property_ids)
            ? sel.property_ids.filter((s): s is string => typeof s === 'string' && s.length > 0)
            : [];
          if (slugs.length === 0) continue;
          const rows = await client.query<{ property_rid: string; property_id: string }>(
            `SELECT property_rid, property_id
               FROM catalog_properties
              WHERE created_by = $1
                AND created_by LIKE 'adagents_json:%'
                AND property_id = ANY($2)`,
            [adagentsCreatedBy(publisherDomain), slugs]
          );
          for (const row of rows.rows) {
            targets.push({ propertyRid: row.property_rid, slug: row.property_id });
          }
        } else if (selectionType === 'by_tag') {
          const tags = Array.isArray(sel.property_tags)
            ? sel.property_tags.filter((s): s is string => typeof s === 'string' && s.length > 0)
            : [];
          if (tags.length === 0) continue;
          const rows = await client.query<{ property_rid: string; property_id: string | null }>(
            `SELECT cp.property_rid, cp.property_id
               FROM catalog_properties cp
               JOIN publishers p ON p.domain = $1
              CROSS JOIN LATERAL jsonb_array_elements(
                CASE WHEN jsonb_typeof(p.adagents_json->'properties') = 'array'
                     THEN p.adagents_json->'properties'
                     ELSE '[]'::jsonb END
              ) AS prop
              WHERE cp.created_by = $2
                AND cp.created_by LIKE 'adagents_json:%'
                AND cp.property_id IS NOT NULL
                AND prop->>'property_id' = cp.property_id
                AND LOWER(REGEXP_REPLACE(
                      REGEXP_REPLACE(
                        BTRIM(COALESCE(NULLIF(prop->>'publisher_domain', ''), p.domain)),
                        '^https?://',
                        '',
                        'i'
                      ),
                      '[./]+$',
                      ''
                    )) = p.domain
                AND EXISTS (
                  SELECT 1
                    FROM jsonb_array_elements_text(
                      CASE WHEN jsonb_typeof(prop->'tags') = 'array'
                           THEN prop->'tags'
                           ELSE '[]'::jsonb END
                    ) AS tag(value)
                   WHERE tag.value = ANY($3::text[])
                )`,
            [publisherDomain, adagentsCreatedBy(publisherDomain), tags]
          );
          for (const row of rows.rows) {
            targets.push({ propertyRid: row.property_rid, slug: row.property_id });
          }
        } else {
          log.debug(
            { publisherDomain, agentUrl: agentCanonical, selectionType },
            'Skipping auth projection: publisher_properties.selection_type is unknown'
          );
        }
      }
    } else {
      // No authorization_type → publisher-wide auth (legacy
      // agent_publisher_authorizations shape). One row with
      // property_rid IS NULL, publisher_domain set.
      targets.push({ propertyRid: null, slug: null });
    }

    if (targets.length === 0) {
      log.debug(
        { publisherDomain, agentUrl: agentCanonical, variant },
        'Auth projection produced no rows (no resolved targets)'
      );
      return;
    }

    // Insert one CAA row per resolved target. Partial unique index
    // (active-set) handles re-crawls — second writer wins on collision.
    for (const target of targets) {
      const isPropertyScope = target.propertyRid !== null;
      await client.query(
        `INSERT INTO catalog_agent_authorizations
           (agent_url, agent_url_canonical, property_rid, property_id_slug,
            publisher_domain, authorized_for, signing_keys, collections, evidence, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, 'adagents_json', 'system')
         ON CONFLICT (agent_url_canonical,
                      (COALESCE(property_rid::text, '')),
                      (COALESCE(publisher_domain, '')),
                      evidence)
                WHERE deleted_at IS NULL
         DO UPDATE SET
           authorized_for = EXCLUDED.authorized_for,
           signing_keys   = EXCLUDED.signing_keys,
           collections    = EXCLUDED.collections,
           updated_at     = NOW()`,
        [
          agentRaw,
          agentCanonical,
          target.propertyRid,
          target.slug,
          isPropertyScope ? null : publisherDomain,
          authorizedFor,
          signingKeys,
          collectionsJson,
        ]
      );
    }
  }
}
