import { FederatedIndexDatabase, type AgentPublisherAuthorization, type AgentPublisherDetailRow, type DiscoveredAgent, type DiscoveredProperty, type PropertyIdentifier, type PublisherPropertySelector } from './db/federated-index-db.js';
import { MemberDatabase } from './db/member-db.js';
import { canonicalizeAgentUrl } from './db/publisher-db.js';
import { declaredAgentUrl } from './db/registry-agent-url-key.js';
import type { FederatedAgent, FederatedPublisher, DomainLookupResult, AgentType } from './types.js';
import type { PoolClient } from 'pg';
import { createLogger } from './logger.js';

const log = createLogger('federated-index');

/**
 * Service layer for the federated agent/publisher registry.
 *
 * The registry surface (listAllAgents, listAllPublishers) returns only
 * agents/publishers that AAO members have explicitly enrolled on their
 * member profile. The crawler still populates the `discovered_agents` /
 * `discovered_publishers` tables to support the publisher-authorization
 * graph (lookupDomain, hasValidAdagents) — those tables back internal
 * relationship queries, not the public registry contract.
 */
export class FederatedIndexService {
  private db: FederatedIndexDatabase;
  private memberDb: MemberDatabase;

  constructor() {
    this.db = new FederatedIndexDatabase();
    this.memberDb = new MemberDatabase();
  }

  // ============================================
  // List All (merged view)
  // ============================================

  /**
   * List all agents the crawler should periodically probe.
   *
   * Two sources, deduplicated by canonical URL:
   *  - `listAllAgents()` — agents registered in member profiles (the
   *    configured / seed set)
   *  - `discovered_agents` where `source_type='adagents_json'` — agents
   *    we learned about by parsing some publisher's `adagents.json`,
   *    including manager-file-only agents like `interchange.io` that
   *    are only ever named in cafemedia.com's selector and never appear
   *    in any sales-agent's `list_authorized_properties` (adcp#4849).
   *
   * `source_type='list_authorized_properties'` (agent_claim) is
   * intentionally excluded — those are unverified claims from other
   * agents; probing them creates churn without confirmation.
   */
  async listAllProbeableAgents(): Promise<FederatedAgent[]> {
    const registered = await this.listAllAgents();
    const discovered = await this.db.getAllDiscoveredAgents();

    const byKey = new Map<string, FederatedAgent>();
    for (const agent of registered) {
      const key = canonicalizeAgentUrl(agent.url) ?? agent.url;
      byKey.set(key, agent);
    }
    for (const d of discovered) {
      if (d.source_type !== 'adagents_json') continue;
      const key = canonicalizeAgentUrl(d.agent_url) ?? d.agent_url;
      if (byKey.has(key)) continue; // registered metadata wins
      byKey.set(key, {
        url: key,
        name: d.name || key,
        type: (d.agent_type as FederatedAgent['type']) || 'unknown',
        protocol: (d.protocol as 'mcp' | 'a2a') || 'mcp',
      });
    }
    return Array.from(byKey.values());
  }

  /**
   * List all registered agents, optionally filtered by type.
   *
   * `includeMembersOnly` expands the visibility filter to also include
   * `members_only` agents — for authenticated member callers the registry
   * should surface them; for anonymous callers / crawlers it must not.
   */
  async listAllAgents(
    type?: AgentType,
    options: { includeMembersOnly?: boolean } = {},
  ): Promise<FederatedAgent[]> {
    const { includeMembersOnly = false } = options;
    // Walk every member profile. `member_profiles.is_public` is the
    // member-directory gate (per migration 011: "Show in member
    // directory") and predates per-agent `visibility`; gating registry
    // listings on it as well silently hides agents that the owner
    // explicitly marked public. Agent-level `visibility` is the only
    // gate for whether an agent is listed.
    const profiles = await this.memberDb.listProfiles({});
    const registeredAgents = new Map<string, FederatedAgent>();

    for (const profile of profiles) {
      for (const agentConfig of profile.agents || []) {
        const v = agentConfig.visibility;
        const visible = v === 'public' || (includeMembersOnly && v === 'members_only');
        if (!visible) continue;

        const agentType = agentConfig.type || 'unknown';
        if (type && agentType !== type) continue;

        // Key the map so two registrations that differ only in what the
        // registry key folds — scheme and host case, a root trailing slash,
        // a default port — collapse to a single entry (issue #3573). Path
        // case and a non-root trailing slash stay distinct (#7830).
        // Fall back to the raw url if canonicalization rejects (legacy
        // whitespace etc.) so we never silently drop a stored agent.
        const key = canonicalizeAgentUrl(agentConfig.url) ?? agentConfig.url;
        // The registered spelling, when the key folded something away. The
        // directory matches spec-exactly (#7829, #8314), so a caller asking
        // "which publishers authorize this agent" needs this spelling, not
        // just the key.
        const declared = declaredAgentUrl(agentConfig);
        registeredAgents.set(key, {
          url: key,
          ...(declared !== key ? { declared_url: declared } : {}),
          name: agentConfig.name || profile.display_name,
          type: agentType as FederatedAgent['type'],
          protocol: 'mcp',
          ...(agentConfig.health_check_url ? { health_check_url: agentConfig.health_check_url } : {}),
          member: {
            slug: profile.slug,
            display_name: profile.display_name,
          },
        });
      }
    }

    return Array.from(registeredAgents.values());
  }

  /**
   * List all registered publishers.
   */
  async listAllPublishers(): Promise<FederatedPublisher[]> {
    // Walk every member profile — see `listAllAgents` above for why
    // `member_profiles.is_public` is the wrong gate. Each publisher's
    // own `is_public` flag is what decides whether it's listed.
    const profiles = await this.memberDb.listProfiles({});
    const registeredPublishers = new Map<string, FederatedPublisher>();

    for (const profile of profiles) {
      for (const pubConfig of profile.publishers || []) {
        if (!pubConfig.is_public) continue;

        registeredPublishers.set(pubConfig.domain, {
          domain: pubConfig.domain,
          member: {
            slug: profile.slug,
            display_name: profile.display_name,
          },
          agent_count: pubConfig.agent_count,
          last_validated: pubConfig.last_validated,
        });
      }
    }

    return Array.from(registeredPublishers.values());
  }

  /**
   * List agents from the discovered_agents table (populated by the crawler
   * from adagents.json files), optionally filtered by agent type.
   * Distinct from listAllAgents(), which returns only member-profile agents.
   */
  async listDiscoveredAgents(agentType?: string): Promise<DiscoveredAgent[]> {
    return this.db.getAllDiscoveredAgents(agentType);
  }

  // ============================================
  // Reverse Lookups
  // ============================================

  /**
   * Lookup a domain to find all authorized agents and sales agents claiming it.
   */
  async lookupDomain(domain: string): Promise<DomainLookupResult> {
    // Build a map of registered agents for enrichment. Agent-level
    // `visibility = 'public'` is the gate; the parent profile's
    // `is_public` only controls the member directory listing.
    const profiles = await this.memberDb.listProfiles({});
    const registeredAgentUrls = new Map<string, { slug: string; display_name: string }>();

    // Key the enrichment map on canonical form (issue #3573) so a registered
    // `https://Example.com/` matches a discovered `https://example.com`.
    // Fall back to the raw url if canonicalization rejects so legacy
    // non-canonical rows still enrich.
    for (const profile of profiles) {
      for (const agentConfig of profile.agents || []) {
        if (agentConfig.visibility === 'public') {
          const key = canonicalizeAgentUrl(agentConfig.url) ?? agentConfig.url;
          registeredAgentUrls.set(key, {
            slug: profile.slug,
            display_name: profile.display_name,
          });
        }
      }
    }

    // Get agents authorized via adagents.json
    const authorizations = await this.db.getAgentsForDomain(domain);
    const authorizedAgents = authorizations
      .filter(auth => auth.source === 'adagents_json')
      .map(auth => {
        const lookupKey = canonicalizeAgentUrl(auth.agent_url) ?? auth.agent_url;
        const member = registeredAgentUrls.get(lookupKey);
        return {
          url: auth.agent_url,
          authorized_for: auth.authorized_for,
          ...(member ? { member } : {}),
        };
      });

    // Get sales agents claiming this domain
    const claims = await this.db.getSalesAgentsClaimingDomain(domain);
    const salesAgentsClaiming = claims.map(claim => {
      const lookupKey = canonicalizeAgentUrl(claim.discovered_by_agent) ?? claim.discovered_by_agent;
      const member = registeredAgentUrls.get(lookupKey);
      return {
        url: claim.discovered_by_agent,
        ...(member ? { member } : {}),
      };
    });

    return {
      domain,
      authorized_agents: authorizedAgents,
      sales_agents_claiming: salesAgentsClaiming,
    };
  }

  /**
   * Get all domains an agent is authorized for.
   */
  async getDomainsForAgent(agentUrl: string): Promise<string[]> {
    const authorizations = await this.db.getDomainsForAgent(agentUrl);
    // One publisher can authorize the agent through more than one entry —
    // say its bare origin and its full URL (#8943) — so list each domain once.
    return [...new Set(authorizations.map(auth => auth.publisher_domain))];
  }

  /**
   * Get full authorization records for an agent (publisher domain, source, authorized_for).
   */
  async getAuthorizationsForAgent(agentUrl: string): Promise<AgentPublisherAuthorization[]> {
    // A publisher can authorize the agent through more than one entry — its
    // bare origin and its full URL (#8943) — which the database returns as
    // one row per spelling. List each publisher once. Rows arrive ordered by
    // source then publisher, so the first kept is the strongest evidence
    // ('adagents_json' before 'agent_claim').
    const seen = new Set<string>();
    return (await this.db.getDomainsForAgent(agentUrl)).filter(auth => {
      if (seen.has(auth.publisher_domain)) return false;
      seen.add(auth.publisher_domain);
      return true;
    });
  }

  /**
   * Every raw `agent_url` spelling the directory has indexed under each of
   * `agentUrls`, keyed by identity key. Lets a caller holding only the
   * folded registry URL (#7830) ask the spec-exact directory (#7829,
   * #8314) about each spelling a publisher actually declared.
   */
  async bulkDeclaredAgentUrls(agentUrls: string[]): Promise<Map<string, string[]>> {
    return this.db.bulkDeclaredAgentUrls(agentUrls);
  }

  /**
   * Inverse-lookup detail rows for the AAO directory endpoint (adcp#4823).
   * Returns one row per publisher_domain authorizing the agent, with
   * provenance, per-publisher counts, and lifecycle status. The DB layer
   * does all the JSONB walking; the route handler shapes the response.
   */
  async getPublishersForAgentDetail(
    agentUrl: string,
    opts: { cursor?: string; since?: Date; includeRevoked?: boolean; includePropertyIds?: boolean; limit: number },
  ): Promise<AgentPublisherDetailRow[]> {
    return this.db.getPublishersForAgentDetail(agentUrl, opts);
  }

  /**
   * Get full authorization records for a domain (agent URL, source, authorized_for).
   */
  async getAuthorizationsForDomain(domain: string): Promise<AgentPublisherAuthorization[]> {
    return this.db.getAgentsForDomain(domain);
  }

  /**
   * Check whether a domain has a valid adagents.json (from cached crawl data).
   */
  async hasValidAdagents(domain: string): Promise<boolean | null> {
    return this.db.hasValidAdagents(domain);
  }

  /**
   * Get all agent→domain pairs in a single query (for bulk snapshots).
   */
  async getAllAgentDomainPairs(): Promise<Map<string, Set<string>>> {
    const pairs = await this.db.getAllAgentDomainPairs();
    const result = new Map<string, Set<string>>();
    // Key both arms so legacy raw rows and catalog keys collapse into one
    // entry when a caller looks up by registry key (issue #3573). SQL dedups
    // only what it can compare byte for byte; spec canonicalization is
    // app-only (#7830), so the cross-arm fold happens here.
    for (const { agent_url, publisher_domain } of pairs) {
      const key = canonicalizeAgentUrl(agent_url) ?? agent_url;
      let domains = result.get(key);
      if (!domains) {
        domains = new Set();
        result.set(key, domains);
      }
      domains.add(publisher_domain);
    }
    return result;
  }

  // ============================================
  // Recording discoveries (for crawler)
  // ============================================

  /**
   * Record an agent discovered from an adagents.json file.
   */
  async recordAgentFromAdagentsJson(
    agentUrl: string,
    publisherDomain: string,
    authorizedFor?: string,
    propertyIds?: string[]
  ): Promise<void> {
    // Record the agent
    await this.db.upsertAgent({
      agent_url: agentUrl,
      source_type: 'adagents_json',
      source_domain: publisherDomain,
    });

    // Record the authorization
    await this.db.upsertAuthorization({
      agent_url: agentUrl,
      publisher_domain: publisherDomain,
      authorized_for: authorizedFor,
      property_ids: propertyIds,
      source: 'adagents_json',
    });
  }

  /**
   * Reconcile the adagents_json authorization rows for a publisher
   * after a successful crawl. Hard-deletes legacy rows where
   * source='adagents_json' and the canonical agent_url is no longer in
   * the manifest's authorized_agents list — this is how an agent that
   * the publisher REMOVED from their /.well-known stops appearing in
   * the federated index. agent_claim rows are untouched: a removal
   * from one publisher's adagents.json must not erase the agent's
   * own first-party claims of authorization elsewhere.
   *
   * The crawler must call this once per domain after the per-agent
   * upsert loop. `currentAgentUrls` is the agent URL list from the
   * freshly-crawled manifest, in any form — both sides are reduced to the
   * registry key before comparison. An empty list is valid and will delete
   * every prior adagents_json row for the publisher.
   *
   * An agent this de-authorizes that no publisher authorizes any more is
   * also pruned from `discovered_agents`, so the crawler stops probing it.
   * Registered agents and `list_authorized_properties` rows are kept.
   */
  async reconcileAdagentsAuthorizations(
    publisherDomain: string,
    currentAgentUrls: string[],
  ): Promise<void> {
    const { agentsPruned } = await this.db.reconcileAdagentsAuthorizations(
      publisherDomain,
      currentAgentUrls,
    );
    if (agentsPruned.length > 0) {
      log.info(
        { publisherDomain, agentsPruned },
        'Pruned discovered agents no publisher authorizes any more',
      );
    }
  }

  /**
   * Prune agents a caller de-authorized outside a reconcile (the cache clear
   * after consecutive missing re-validation checks) once no publisher
   * authorizes them any more: the same rule the reconcile applies. Returns
   * the URLs pruned.
   */
  async pruneAgentsAfterAuthorizationRemoval(
    publisherDomain: string,
    removedAgentUrls: string[],
  ): Promise<string[]> {
    const agentsPruned = await this.db.pruneAgentsAfterAuthorizationRemoval(removedAgentUrls);
    if (agentsPruned.length > 0) {
      log.info(
        { publisherDomain, agentsPruned },
        'Pruned discovered agents no publisher authorizes any more',
      );
    }
    return agentsPruned;
  }

  /**
   * Sweep `adagents_json` agents that no publisher authorizes any more and
   * that no reconcile will revisit (for example, ones de-authorized before
   * the reconcile prune existed). Bounded per run and gated by a grace
   * period; see `FederatedIndexDatabase.sweepOrphanedAdagentsAgents`.
   * A no-op when there is nothing to prune.
   */
  async sweepOrphanedAdagentsAgents(
    options: { gracePeriodHours?: number; limit?: number } = {},
  ): Promise<{ examined: number; pruned: number }> {
    const { examined, agentsPruned } = await this.db.sweepOrphanedAdagentsAgents(options);
    if (agentsPruned.length > 0) {
      log.info(
        { examined, pruned: agentsPruned.length, agentsPruned },
        'Orphan sweep pruned discovered agents no publisher authorizes any more',
      );
    } else if (examined > 0) {
      log.debug({ examined }, 'Orphan sweep found nothing to prune');
    }
    return { examined, pruned: agentsPruned.length };
  }

  /**
   * Record a publisher discovered from a sales agent's list_authorized_properties.
   */
  async recordPublisherFromAgent(
    domain: string,
    salesAgentUrl: string,
    hasValidAdagents?: boolean
  ): Promise<void> {
    await this.db.upsertPublisher({
      domain,
      discovered_by_agent: salesAgentUrl,
      has_valid_adagents: hasValidAdagents,
    });

    // Also record the claim (unverified authorization)
    await this.db.upsertAuthorization({
      agent_url: salesAgentUrl,
      publisher_domain: domain,
      source: 'agent_claim',
    });
  }

  /**
   * Update agent metadata after probing.
   */
  async updateAgentMetadata(
    agentUrl: string,
    metadata: { name?: string; agent_type?: string; protocol?: string },
    client?: PoolClient,
  ): Promise<void> {
    await this.db.updateAgentMetadata(agentUrl, metadata, client);
  }

  /**
   * Mark a publisher domain as having valid adagents.json.
   */
  async markPublisherHasValidAdagents(domain: string): Promise<void> {
    await this.db.markPublisherHasValidAdagents(domain);
  }

  async markPublisherHasInvalidAdagents(domain: string): Promise<void> {
    await this.db.markPublisherHasInvalidAdagents(domain);
  }

  // ============================================
  // Sales-candidate probe lifecycle
  // ============================================

  async upsertSalesCandidate(agentUrl: string, sourceDomain: string): Promise<void> {
    await this.db.upsertSalesCandidate(agentUrl, sourceDomain);
  }

  async getSalesCandidatesForProbe(): Promise<DiscoveredAgent[]> {
    return this.db.getSalesCandidatesForProbe();
  }

  async promoteSalesCandidateToSales(agentUrl: string): Promise<void> {
    await this.db.promoteSalesCandidateToSales(agentUrl);
  }

  async recordSalesCandidateProbeFailure(agentUrl: string): Promise<void> {
    await this.db.recordSalesCandidateProbeFailure(agentUrl);
  }

  // ============================================
  // Property Recording (for crawler)
  // ============================================

  /**
   * Record a property discovered from adagents.json and link it to authorized agents.
   */
  async recordProperty(
    property: {
      property_id?: string;
      publisher_domain: string;
      property_type: string;
      name: string;
      identifiers: PropertyIdentifier[];
      tags?: string[];
    },
    agentUrl: string,
    authorizedFor?: string
  ): Promise<void> {
    // Upsert the property
    const savedProperty = await this.db.upsertProperty({
      property_id: property.property_id,
      publisher_domain: property.publisher_domain,
      property_type: property.property_type,
      name: property.name,
      identifiers: property.identifiers,
      tags: property.tags,
    });

    // Link agent to property
    if (savedProperty.id) {
      await this.db.upsertAgentPropertyAuthorization({
        agent_url: agentUrl,
        property_id: savedProperty.id,
        authorized_for: authorizedFor,
      });
    }
  }

  /**
   * Get all properties an agent can sell (from database).
   */
  async getPropertiesForAgent(agentUrl: string): Promise<DiscoveredProperty[]> {
    return this.db.getPropertiesForAgent(agentUrl);
  }

  /**
   * Get an agent's properties for one publisher without walking the agent's
   * full publisher network.
   */
  async getPropertiesForAgentDomain(
    agentUrl: string,
    publisherDomain: string,
  ): Promise<DiscoveredProperty[]> {
    return this.db.getPropertiesForAgentDomain(agentUrl, publisherDomain);
  }

  /**
   * Get all publisher domains for an agent (from properties).
   */
  async getPublisherDomainsForAgent(agentUrl: string): Promise<string[]> {
    return this.db.getPublisherDomainsForAgent(agentUrl);
  }

  /**
   * Get all properties for a publisher domain.
   */
  async getPropertiesForDomain(domain: string): Promise<DiscoveredProperty[]> {
    return this.db.getPropertiesForDomain(domain);
  }

  /**
   * Find agents that can sell a specific property by identifier.
   */
  async findAgentsForPropertyIdentifier(
    identifierType: string,
    identifierValue: string
  ): Promise<Array<{ agent_url: string; property: DiscoveredProperty; publisher_domain: string }>> {
    return this.db.findAgentsForPropertyIdentifier(identifierType, identifierValue);
  }

  // ============================================
  // Validation (for real-time checks)
  // ============================================

  /**
   * Validate agent authorization against a product's publisher_properties.
   * Accepts the same format as Product.publisher_properties from get_products.
   *
   * Use cases:
   * - "Does agent X have rights to sell this product's inventory?"
   * - "What percentage of this product is covered by agent X?"
   *
   * @param agentUrl - The agent URL to validate
   * @param publisherProperties - Array of selectors (same format as Product.publisher_properties)
   */
  async validateAgentForProduct(
    agentUrl: string,
    publisherProperties: PublisherPropertySelector[]
  ): Promise<{
    authorized: boolean;
    coverage_percentage: number;
    total_requested: number;
    total_authorized: number;
    selectors: Array<{
      publisher_domain: string;
      selection_type: 'all' | 'by_id' | 'by_tag';
      requested_count: number;
      authorized_count: number;
      unauthorized_items?: string[];
      source: 'adagents_json' | 'agent_claim' | 'none';
    }>;
  }> {
    return this.db.validateAgentForProduct(agentUrl, publisherProperties);
  }

  /**
   * Expand publisher_properties selectors to all concrete property identifiers.
   * Used by real-time systems to pre-cache all valid identifiers for a product.
   *
   * Use case: Real-time ad server needs to validate incoming requests against
   * a product's authorized inventory. This expands the selectors to a flat list
   * of all identifiers (domains, bundle IDs, etc.) that the system can cache.
   *
   * @param agentUrl - The agent URL
   * @param publisherProperties - Array of selectors to expand
   */
  async expandPublisherPropertiesToIdentifiers(
    agentUrl: string,
    publisherProperties: PublisherPropertySelector[]
  ): Promise<Array<{
    publisher_domain: string;
    property_id: string;
    property_name: string;
    property_type: string;
    identifiers: Array<{ type: string; value: string }>;
    tags: string[];
  }>> {
    return this.db.expandPublisherPropertiesToIdentifiers(agentUrl, publisherProperties);
  }

  /**
   * Quick check if a property identifier is authorized for an agent.
   * Optimized for real-time ad request validation.
   * Use case: "Is this property ID/domain authorized for this agent?"
   *
   * @param agentUrl - The agent URL to check
   * @param identifierType - Type (domain, ios_bundle, android_package, etc.)
   * @param identifierValue - The identifier value
   */
  async isPropertyAuthorizedForAgent(
    agentUrl: string,
    identifierType: string,
    identifierValue: string
  ): Promise<{
    authorized: boolean;
    property_id?: string;
    publisher_domain?: string;
  }> {
    return this.db.isPropertyAuthorizedForAgent(agentUrl, identifierType, identifierValue);
  }

  // ============================================
  // Maintenance
  // ============================================

  /**
   * Clean up expired records.
   */
  async cleanupExpired(): Promise<{ agents: number; publishers: number; authorizations: number }> {
    return this.db.deleteExpired();
  }

  /**
   * Get statistics about the federated index.
   */
  async getStats(): Promise<{
    registered_agents: number;
    registered_publishers: number;
    discovered_agents: number;
    discovered_publishers: number;
    discovered_properties: number;
    authorizations: number;
    authorizations_by_source: { adagents_json: number; agent_claim: number };
    properties_by_type: Record<string, number>;
  }> {
    // Count registered (the public registry surface). Match
    // `listAllAgents` / `listAllPublishers` and let agent-/publisher-
    // level visibility decide what counts.
    const profiles = await this.memberDb.listProfiles({});
    let registeredAgents = 0;
    let registeredPublishers = 0;

    for (const profile of profiles) {
      registeredAgents += (profile.agents || []).filter(a => a.visibility === 'public').length;
      registeredPublishers += (profile.publishers || []).filter(p => p.is_public).length;
    }

    // discovered_* counts back the publisher-authorization graph
    // (lookupDomain, hasValidAdagents) — not the public registry surface.
    // Public registry counts are registered_*.
    const dbStats = await this.db.getStats();

    return {
      registered_agents: registeredAgents,
      registered_publishers: registeredPublishers,
      ...dbStats,
    };
  }

  /**
   * Clear all discovered data (for testing or reset).
   */
  async clearDiscovered(): Promise<void> {
    await this.db.clearAll();
  }
}
