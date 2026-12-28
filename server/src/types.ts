import type { BrandJson } from '@adcp/sdk';

export type AgentType = "brand" | "rights" | "measurement" | "governance" | "creative" | "sales" | "buying" | "signals" | "unknown";

/**
 * Valid agent type values for runtime validation.
 * Matches the brand-agent-type.json schema enum (plus "unknown" for unclassified).
 */
export const VALID_AGENT_TYPES: readonly AgentType[] = ["brand", "rights", "measurement", "governance", "creative", "sales", "buying", "signals", "unknown"] as const;

/**
 * Type guard to check if a value is a valid AgentType
 */
export function isValidAgentType(value: unknown): value is AgentType {
  return typeof value === 'string' && VALID_AGENT_TYPES.includes(value as AgentType);
}

export type RelationshipTrust = 'inline' | 'mutual' | 'leaf_only' | 'house_only' | 'standalone' | 'unverifiable';

const VALID_RELATIONSHIP_TRUST: ReadonlyArray<RelationshipTrust> = [
  'inline', 'mutual', 'leaf_only', 'house_only', 'standalone', 'unverifiable',
];

export function isValidRelationshipTrust(value: unknown): value is RelationshipTrust {
  return typeof value === 'string' && VALID_RELATIONSHIP_TRUST.includes(value as RelationshipTrust);
}

export interface FormatInfo {
  name: string;
  dimensions?: string;
  aspect_ratio?: string;
  description?: string;
}

export interface Agent {
  $schema?: string;
  name: string;
  /** Registry identity key — see {@link AgentConfig.url}. */
  url: string;
  /**
   * The URL exactly as registered, when the key folded something away.
   * Authorization matching reads this (via `declaredAgentUrl`), never `url`.
   */
  declared_url?: string;
  type: AgentType;
  protocol?: "mcp" | "a2a";
  description: string;
  mcp_endpoint: string;
  contact: {
    name: string;
    email: string;
    website: string;
  };
  added_date?: string;
  /**
   * Optional liveness URL used as a fallback by the health probe when the
   * MCP/A2A handshake fails. Any 2xx is treated as "online" — type and tools
   * still come from the protocol probe, which means a fallback hit cannot
   * synthesize capabilities. This is a workaround for sellers blocked on
   * other discovery issues; not a documented seller-side contract.
   */
  health_check_url?: string;
}

/**
 * Discriminator on probe failures, set by `classifyMCPError`. The dashboard
 * uses this to render kind-specific affordances (e.g. an "Add auth token"
 * button for `auth_required`); humans get the prose `error` string.
 */
export type ProbeErrorKind =
  | 'auth_required'
  | 'wrong_path'
  | 'unreachable'
  /**
   * The agent was reached but failed with a retryable transport error
   * (connection reset or refused, timeout, HTTP 429/502/503/504) on every
   * attempt. Says nothing about whether the registered URL is right.
   */
  | 'transient'
  | 'unknown';

export interface AgentHealth {
  online: boolean;
  checked_at: string;
  response_time_ms?: number;
  tools_count?: number;
  resources_count?: number;
  error?: string;
  error_kind?: ProbeErrorKind;
  /** Raw underlying error string, kept separate from the actionable hint */
  error_detail?: string;
}

export interface AgentStats {
  property_count?: number;
  publisher_count?: number;
  publishers?: string[];
  creative_formats?: number;
}

export interface AgentCapabilities {
  tools_count: number;
  tools?: Array<{
    name: string;
    description: string;
    input_schema: any;
    verified_at: string;
  }>;
  standard_operations?: {
    can_search_inventory: boolean;
    can_get_availability: boolean;
    can_reserve_inventory: boolean;
    can_get_pricing: boolean;
    can_create_order: boolean;
    can_list_properties: boolean;
  };
  creative_capabilities?: {
    supported_formats: Array<{
      capability_id?: string;
      format: {
        format_kind: string;
        publisher_domain?: string;
        format_option_id?: string;
        params?: Record<string, unknown>;
        [key: string]: unknown;
      };
      operations: Array<'build' | 'validate' | 'preview'>;
      [key: string]: unknown;
    }>;
    can_generate: boolean;
    can_validate: boolean;
    can_preview: boolean;
    [key: string]: unknown;
  };
  signals_capabilities?: {
    audience_types: string[];
    can_match: boolean;
    can_activate: boolean;
    can_get_signals: boolean;
  };
  measurement_capabilities?: {
    metrics: Array<{
      metric_id: string;
      name?: string;
      standard_reference?: string;
      accreditations?: Array<{
        accrediting_body: string;
        certification_id?: string;
        valid_until?: string;
        evidence_url?: string;
        verified_by_aao: false;
      }>;
      unit?: string;
      description?: string;
      methodology_url?: string;
      methodology_version?: string;
    }>;
  };
  discovery_error?: string;
  oauth_required?: boolean;
}

/**
 * Summary of an agent's property inventory (counts, not full list)
 * Full property list available via /api/registry/agents/:id/properties
 */
export interface PropertySummary {
  total_count: number;
  count_by_type: Record<string, number>; // e.g., { "website": 50, "mobile_app": 20 }
  tags: string[]; // All unique tags across properties
  publisher_count: number;
}

export interface AgentWithStats extends Agent {
  /**
   * Every raw `agent_url` spelling the directory has indexed under this
   * agent's identity key, the listed (folded) URL first. The registry keys
   * agents by identity (#7830) but the directory matches spec-exactly
   * (#7829, #8314), so a consumer asking an authorization question must ask
   * once per spelling and merge.
   */
  declared_urls?: string[];
  health?: AgentHealth;
  stats?: AgentStats;
  capabilities?: AgentCapabilities;
  compliance?: AgentCompliance;
  propertiesError?: string;
  publisher_domains?: string[];
  property_summary?: PropertySummary;
}

export interface AgentSigningKey {
  kid: string;
  kty: string;
  alg?: string;
  use?: string;
  crv?: string;
  x?: string;
  y?: string;
  n?: string;
  e?: string;
}

export interface CollectionSelector {
  publisher_domain: string;
  /** Omitted = all collections declared in publisher_domain's adagents.json (bulk grant). */
  collection_ids?: string[];
}

export interface PublisherPropertySelector {
  publisher_domain?: string;
  publisher_domains?: string[];
  selection_type: "all" | "by_id" | "by_tag";
  property_ids?: string[];
  property_tags?: string[];
}

export interface PropertyIdentifier {
  type: string;
  value: string;
}

export interface PropertyDefinition {
  property_id?: string;
  name?: string;
  publisher_domain?: string;
  identifiers?: PropertyIdentifier[];
  tags?: string[];
}

export interface PlacementTagDefinition {
  name: string;
  description: string;
}

export interface PreviewProviderRoute {
  format_option_id: string;
  capability_id: string;
  covers_placement_presentation?: boolean;
}

export interface PreviewProvider {
  agent_url: string;
  authority: "publisher_designated";
  routes: PreviewProviderRoute[];
}

export interface PlacementDefinition {
  placement_id: string;
  name?: string;
  description?: string;
  publisher_domain?: string;
  tags?: string[];
  property_ids?: string[];
  property_tags?: string[];
  collection_ids?: string[];
  channels?: string[];
  format_options?: Array<Record<string, unknown>>;
  presentation_ref?: {
    uri: string;
    digest: string;
    media_type: "application/vnd.adcp.placement-presentation+json";
    schema_version: "1.0";
  };
  preview_provider?: PreviewProvider;
}

export interface AuthorizedAgentEntry {
  url: string;
  authorized_for?: string;
  authorization_type?: "property_ids" | "property_tags" | "inline_properties" | "publisher_properties" | "signal_ids" | "signal_tags";
  property_ids?: string[];
  property_tags?: string[];
  properties?: PropertyDefinition[];
  publisher_properties?: PublisherPropertySelector[];
  collections?: CollectionSelector[];
  placement_ids?: string[];
  placement_tags?: string[];
  delegation_type?: "direct" | "delegated" | "ad_network";
  exclusive?: boolean;
  countries?: string[];
  effective_from?: string;
  effective_until?: string;
  signal_ids?: string[];
  signal_tags?: string[];
  signing_keys?: AgentSigningKey[];
}

export interface AdAgentsJson {
  $schema?: string;
  authoritative_location?: string;
  authorized_agents?: AuthorizedAgentEntry[];
  properties?: PropertyDefinition[];
  placements?: PlacementDefinition[];
  placement_tags?: Record<string, PlacementTagDefinition>;
  updated_at?: string;
  /** Deprecated in 4.0: use `updated_at`. Read beside it until 5.0. */
  last_updated?: string;
}

export interface AuthorizationScope {
  property_id?: string;
  property_tags?: string[];
  /** Domain-qualified collection selectors. Prefer this over collection_ids. */
  collections?: CollectionSelector[];
  /** Legacy host-publisher collection IDs. */
  collection_ids?: string[];
  placement_ids?: string[];
  placement_tags?: string[];
  country?: string;
  at?: string;
}

export interface AuthorizationResult {
  authorized: boolean;
  domain: string;
  agent_url: string;
  checked_at: string;
  source?: string;
  error?: string;
  matched_authorization?: {
    authorization_type?: string;
    delegation_type?: string;
    exclusive?: boolean;
    countries?: string[];
    collections?: CollectionSelector[];
    collection_ids?: string[];
    placement_ids?: string[];
    placement_tags?: string[];
    effective_from?: string;
    effective_until?: string;
    /**
     * The keys the agent may sign with for this publisher, across EVERY
     * entry that authorizes it for the requested scope (#9016): the union of
     * their pins, or absent when any of them has no `signing_keys`, which
     * means no restriction. The other fields above describe the first such
     * entry in document order.
     */
    signing_keys?: AgentSigningKey[];
  };
}

// Billing & Company Types

export type SubscriptionStatus =
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'trialing'
  | 'incomplete'
  | 'incomplete_expired'
  | 'unpaid';

export type SubscriptionTier = 'basic' | 'professional' | 'enterprise';

export type CompanyUserRole = 'owner' | 'admin' | 'member';

/**
 * Valid organization roles for runtime validation
 */
export const VALID_ORGANIZATION_ROLES: readonly CompanyUserRole[] = ['owner', 'admin', 'member'] as const;

/**
 * Roles that can be assigned to new members (excludes owner)
 */
export const VALID_ASSIGNABLE_ROLES: readonly ('admin' | 'member')[] = ['admin', 'member'] as const;

/**
 * Legal document types
 */
export type LegalDocumentType = 'terms_of_service' | 'privacy_policy' | 'membership' | 'bylaws' | 'ip_policy';

/**
 * Valid legal document types for runtime validation
 */
export const VALID_LEGAL_DOCUMENT_TYPES: readonly LegalDocumentType[] = [
  'terms_of_service',
  'privacy_policy',
  'membership',
  'bylaws',
  'ip_policy',
] as const;

export interface Company {
  id: string;
  slug: string;
  name: string;
  domain?: string;
  stripe_customer_id?: string;
  stripe_subscription_id?: string;
  subscription_status?: SubscriptionStatus;
  subscription_tier?: SubscriptionTier;
  agreement_signed_at?: Date;
  agreement_version?: string;
  created_at: Date;
  updated_at: Date;
}

export interface CompanyUser {
  id: string;
  company_id: string;
  user_id: string;
  email: string;
  role: CompanyUserRole;
  invited_by?: string;
  joined_at: Date;
}

export interface Agreement {
  id: string;
  version: string;
  text: string;
  effective_date: Date;
  created_at: Date;
}

/**
 * Impersonator information when a session is impersonated via WorkOS
 */
export interface Impersonator {
  email: string;
  reason: string | null;
}

export interface WorkOSUser {
  /** Immutable primary-DB snapshot for this request only; never serialize or cache. */
  readonly authorizationSnapshot?: import('./db/user-authorization-snapshot-db.js').AuthorizationSnapshot;
  /**
   * The canonical workos_user_id for app-state queries. For singleton
   * identities this equals the authenticated WorkOS user. For non-primary
   * bindings (someone signed in with a linked email), the auth middleware
   * swaps this to the identity's primary workos_user_id so reads land on
   * the right person. Use {@link authWorkosUserId} when you need the
   * actual authenticated WorkOS user (calling WorkOS APIs, audit logs).
   */
  id: string;
  email: string;
  firstName?: string;
  lastName?: string;
  emailVerified: boolean;
  createdAt: string;
  updatedAt: string;
  /**
   * The person behind this WorkOS user. One identity may back multiple
   * WorkOS users (one per email). Resolved from `identity_workos_users` in
   * the auth middleware. Absent for synthetic users (admin API key, WorkOS
   * API key).
   *
   * Server-side only — do not serialize to clients. Correlating identityId
   * across surfaces would let a client tie multiple emails to one person.
   */
  identityId?: string;
  /**
   * The actual authenticated WorkOS user, before any identity-aware id
   * swap. Set whenever {@link id} differs from the WorkOS-authenticated
   * user (i.e., a non-primary binding signed in). Use this for WorkOS API
   * calls and audit logs that need the credential identity, not the
   * person identity.
   */
  authWorkosUserId?: string;
  /** Present when this session is being impersonated by an admin */
  impersonator?: Impersonator;
}

// Member Profile Types

/**
 * Services a member offers to others (not derivable from their brand.json).
 * Agent-related capabilities (buying, creative, signals, etc.) are derived
 * from the agents array in brand.json — they don't need to be declared here.
 */
export type MemberService =
  | 'agent_development'
  | 'system_integration'
  | 'consulting'
  | 'data_services'
  | 'publisher_services'
  | 'other';

export const VALID_MEMBER_SERVICES: readonly MemberService[] = [
  'agent_development',
  'system_integration',
  'consulting',
  'data_services',
  'publisher_services',
  'other',
] as const;

export function isValidMemberService(value: string | undefined | null): value is MemberService {
  return typeof value === 'string' && VALID_MEMBER_SERVICES.includes(value as MemberService);
}

/** @deprecated Use MemberService instead */
export type MemberOffering = MemberService | 'buyer_agent' | 'sales_agent' | 'creative_agent' | 'signals_agent' | 'si_agent' | 'governance_agent' | 'publisher' | 'data_provider';
export const VALID_MEMBER_OFFERINGS = [...VALID_MEMBER_SERVICES, 'buyer_agent', 'sales_agent', 'creative_agent', 'signals_agent', 'si_agent', 'governance_agent', 'publisher', 'data_provider'] as const;
export function isValidMemberOffering(value: string | undefined | null): boolean {
  return typeof value === 'string' && (VALID_MEMBER_OFFERINGS as readonly string[]).includes(value);
}

/**
 * Agent visibility tiers.
 *   - private: owner-only, not listed anywhere
 *   - members_only: visible to members with API access (Professional+),
 *     not on the public web
 *   - public: listed in the public directory and reflected in brand.json
 */
export type AgentVisibility = 'private' | 'members_only' | 'public';

export const VALID_AGENT_VISIBILITIES: readonly AgentVisibility[] = [
  'private',
  'members_only',
  'public',
] as const;

export function isValidAgentVisibility(value: unknown): value is AgentVisibility {
  return typeof value === 'string' && (VALID_AGENT_VISIBILITIES as readonly string[]).includes(value);
}

/**
 * Agent configuration stored in member profiles
 * Each agent has a URL and a visibility tier.
 */
export interface AgentConfig {
  /**
   * The registry identity key (`registryAgentUrlKey`). Folds the things two
   * spellings of one endpoint differ by, including a trailing slash, so one
   * agent has one row — see server/src/db/registry-agent-url-key.ts.
   */
  url: string;
  /**
   * The URL exactly as it was registered, present only when the key folded
   * something away. AUTHORIZATION MATCHING USES THIS, never `url`: whether a
   * publisher's adagents.json authorizes this agent is decided by
   * spec-exact comparison where a trailing slash is significant (#7829), and
   * the key cannot answer that question. Read it through
   * `declaredAgentUrl()` so the fallback to `url` is never forgotten.
   */
  declared_url?: string;
  visibility: AgentVisibility;
  // Label set when the agent is registered (not refreshed from discovery).
  // Defaults to the company name; renames cascade into labels that still
  // match the old name (services/identity-rename.ts).
  name?: string;
  type?: AgentType;
  /**
   * Optional fallback liveness URL. See {@link Agent.health_check_url}.
   * The probe tries the protocol handshake first; on failure it GETs this
   * URL and treats any 2xx as "online" without populating type/tools.
   */
  health_check_url?: string;
}

/**
 * Publisher configuration stored in member profiles
 * Each publisher has a domain/URL where adagents.json is hosted
 */
export interface PublisherConfig {
  domain: string;
  is_public: boolean;
  // Cached info from validation (optional, refreshed periodically)
  agent_count?: number;
  last_validated?: string;
}

/**
 * Brand architecture type from Keller's theory
 */
export type KellerType = 'master' | 'sub_brand' | 'endorsed' | 'independent';

/**
 * Brand configuration stored in member profiles
 * Each brand has a canonical domain and visibility settings
 */
export interface BrandConfig {
  canonical_domain: string;
  is_public: boolean;
  // Cached info from validation (optional, refreshed periodically)
  name?: string;
  keller_type?: KellerType;
  house_domain?: string;
  last_validated?: string;
}

/**
 * Localized name entry (language code → name)
 */
export interface LocalizedName {
  [languageCode: string]: string;
}

/**
 * Brand definition within a house portfolio.
 *
 * Derived from the canonical `BrandJson` zod schema in `@adcp/sdk` so flat
 * brand fields (logos, colors, fonts, tone, description, properties, etc.)
 * stay in sync with the brand.json spec. Adding fields to the schema
 * regenerates the SDK type; consumers here pick them up automatically.
 */
type BrandJsonHousePortfolio = Extract<BrandJson, { brands: unknown[] }>;
export type BrandDefinition = BrandJsonHousePortfolio['brands'][number];

/**
 * Brand property (digital touchpoint owned by a brand). Derived from
 * `BrandDefinition` so it tracks the schema.
 */
export type BrandProperty = NonNullable<BrandDefinition['properties']>[number];

/**
 * House definition (corporate entity that owns brands)
 */
export interface HouseDefinition {
  domain: string;
  name: string;
  names?: LocalizedName[];
  architecture?: 'branded_house' | 'house_of_brands' | 'hybrid';
}

/**
 * Brand agent configuration
 */
export interface BrandAgentConfig {
  url: string;
  id: string;
  capabilities?: string[];
}

/**
 * Hosted brand record
 */
/**
 * How an organization's claim to a brand domain was established. `manual` is
 * a WorkOS domain an administrator marked verified with no other evidence; it
 * links the brand to the organization but leaves `domain_verified` false.
 */
export type DomainVerificationMethod = 'dns' | 'brand_json' | 'member_email' | 'manual';

export interface HostedBrand {
  id: string;
  workos_organization_id?: string;
  created_by_user_id?: string;
  created_by_email?: string;
  brand_domain: string;
  brand_json: Record<string, unknown>;
  /** Registry provenance of the underlying brands row; 'brand_json' once the domain points at this hosted document. */
  source_type?: DiscoveredBrand['source_type'];
  domain_verified: boolean;
  /** How the owning organization's claim to the domain was established; null on rows verified before it was recorded. */
  domain_verification_method?: DomainVerificationMethod | null;
  verification_token?: string;
  is_public: boolean;
  /** True when a prior owner relinquished and the manifest is awaiting adoption. */
  manifest_orphaned?: boolean;
  /** WorkOS organization id that previously owned this brand (set when manifest_orphaned). */
  prior_owner_org_id?: string;
  created_at: Date;
  updated_at: Date;
}

/**
 * Discovered brand record
 */
export interface DiscoveredBrand {
  id: string;
  domain: string;
  brand_id?: string;
  canonical_domain?: string;
  house_domain?: string;
  brand_name?: string;
  brand_names?: LocalizedName[];
  keller_type?: KellerType;
  parent_brand?: string;
  brand_agent_url?: string;
  brand_agent_capabilities?: string[];
  has_brand_manifest: boolean;
  brand_manifest?: Record<string, unknown>;
  source_type: 'brand_json' | 'community' | 'enriched' | 'stub';
  /** Provider that supplied an enriched record; absent for legacy/unknown provenance. */
  enrichment_provider?: string;
  review_status?: 'pending' | 'approved';
  discovered_at: Date;
  last_validated?: Date;
  expires_at?: Date;
  // Ownership fields (set when an org claims the brand)
  workos_organization_id?: string;
  created_by_user_id?: string;
  created_by_email?: string;
  domain_verified?: boolean;
  verification_token?: string;
  is_public?: boolean;
  /** True when a prior owner relinquished and the manifest is awaiting adoption. */
  manifest_orphaned?: boolean;
  /** WorkOS organization id that previously owned this brand (set when manifest_orphaned). */
  prior_owner_org_id?: string;
  /** Cached trust verdict from the last crawler resolution. NULL means not yet computed, not standalone. */
  relationship_trust?: RelationshipTrust;
  /** When the mutual-assertion edge was last confirmed. Only set when relationship_trust = 'mutual'. */
  relationship_verified_at?: Date;
  /** Unilateral parent claim from the brand's own document. Not trust-extending. */
  claimed_house_domain?: string;
  /** When relationship_trust was last computed by the crawler. */
  relationship_trust_computed_at?: Date;
}

/**
 * Resolved brand identity (result of resolving a domain to a brand)
 */
export interface ResolvedBrand {
  canonical_id: string;  // e.g., "nike.com" or "nike.com#air-jordan"
  canonical_domain: string;
  brand_name: string;
  names?: LocalizedName[];
  keller_type?: KellerType;
  parent_brand?: string;
  house_domain?: string;
  /** Unilateral parent claim from a canonical document; not trust-extending. */
  claimed_house_domain?: string;
  house_name?: string;
  relationship_trust?: 'inline' | 'mutual' | 'leaf_only' | 'house_only' | 'standalone' | 'unverifiable';
  /** When the mutual-assertion edge was last confirmed by both sides. */
  relationship_verified_at?: string;
  /** House declaration time, or this consumer's first observation when omitted. */
  relationship_declared_at?: string;
  promoted_from_schema?: string;
  migration_warnings?: Array<{ field: string; message: string; suggestion?: string }>;
  brand_agent_url?: string;
  brand_manifest?: Record<string, unknown>;
  /** Complete selected brand.json entry; absent when a unique entry is unavailable. */
  brand?: Record<string, unknown>;
  source: 'hosted' | 'brand_json' | 'community' | 'enriched' | 'stub';
  /** Preferred provider attribution; present only when source is enriched and the writer is known. */
  enrichment_provider?: string;
  /** @deprecated Use enrichment_provider. Present only when source is enriched. */
  provenance_provider?: string;
}

/**
 * Hosted property record (synthetic adagents.json we manage)
 */
export interface HostedProperty {
  id: string;
  workos_organization_id?: string;
  created_by_user_id?: string;
  created_by_email?: string;
  publisher_domain: string;
  adagents_json: Record<string, unknown>;
  domain_verified: boolean;
  verification_token?: string;
  is_public: boolean;
  source_type: 'community' | 'enriched';
  review_status?: 'pending' | 'approved';
  /**
   * Last successful origin verification — the publisher's own
   * /.well-known/adagents.json pointed at AAO via the spec's
   * `authoritative_location` field. NULL when never verified or last
   * attempt failed. When set, the corresponding
   * agent_publisher_authorizations rows are promoted to
   * source='adagents_json' (origin-attested) by the verifier.
   */
  origin_verified_at?: Date | null;
  /**
   * Last verification attempt timestamp regardless of result. Lets the
   * UI render "checked recently, not yet verified" vs "never checked."
   */
  origin_last_checked_at?: Date | null;
  /**
   * Pending domain-claim token. An account claims the domain and pastes a
   * pointer carrying this token at their origin; verify-origin matches it to
   * bind the owner. NULL when there is no pending claim.
   */
  claim_token?: string | null;
  /**
   * Org that requested the pending claim. Becomes `workos_organization_id` on
   * successful origin verification. NULL when there is no pending claim.
   */
  claimant_org_id?: string | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * Resolved property (result of resolving a domain to property info)
 */
export interface ResolvedProperty {
  publisher_domain: string;
  source: 'adagents_json' | 'hosted' | 'discovered';
  authorized_agents?: Array<{
    url: string;
    authorized_for?: string;
  }>;
  properties?: Array<{
    id?: string;
    type: string;
    name: string;
    identifiers?: Array<{ type: string; value: string }>;
    tags?: string[];
  }>;
  contact?: {
    name: string;
    email?: string;
  };
  verified: boolean;
}

/**
 * Registry revision record (snapshot of a brand or property at a point in time)
 */
export interface RegistryRevision {
  id: string;
  domain: string;
  revision_number: number;
  snapshot: Record<string, unknown>;
  editor_user_id: string;
  editor_email?: string;
  editor_name?: string;
  edit_summary: string;
  is_rollback: boolean;
  rolled_back_to?: number;
  created_at: Date;
}

/**
 * Ban record (platform-wide or registry-scoped)
 */
export interface Ban {
  id: string;
  ban_type: 'user' | 'organization' | 'api_key';
  entity_id: string;
  scope: 'platform' | 'registry_brand' | 'registry_property';
  scope_target?: string;
  banned_by_user_id: string;
  banned_by_email?: string;
  banned_email?: string;
  reason: string;
  expires_at?: Date;
  created_at: Date;
}

/**
 * Data provider configuration stored in member profiles
 * Each data provider has a domain where their signal catalog is hosted via adagents.json
 */
export interface DataProviderConfig {
  domain: string;
  is_public: boolean;
  // Cached info from validation (optional, refreshed periodically)
  signal_count?: number;
  categories?: string[];  // e.g., ["automotive", "demographics", "purchase_intent"]
  last_validated?: string;
}

export interface BrandLogo {
  url: string;
  orientation?: 'square' | 'horizontal' | 'vertical' | 'stacked';
  background?: 'dark-bg' | 'light-bg' | 'transparent-bg';
  variant?: 'primary' | 'secondary' | 'icon' | 'wordmark' | 'full-lockup' | 'symbol';
  usage?: string;
}

export interface MemberBrandInfo {
  domain: string;
  logo_url?: string;
  logo_url_dark?: string;
  logos?: BrandLogo[];
  brand_color?: string;
  verified: boolean;
  // Extended fields resolved from brand.json
  name?: string;
  tagline?: string;
  description?: string;
  contact?: { name?: string; email?: string; domain?: string };
  agent_types?: string[];
  property_count?: number;
}

export interface MemberProfile {
  id: string;
  workos_organization_id: string;
  display_name: string;
  slug: string;
  tagline?: string;
  description?: string;
  resolved_brand?: MemberBrandInfo;
  contact_email?: string;
  contact_website?: string;
  contact_phone?: string;
  linkedin_url?: string;
  twitter_url?: string;
  offerings: MemberOffering[];
  agents: AgentConfig[];
  publishers: PublisherConfig[]; // Publishers with adagents.json
  brands: BrandConfig[]; // Brands managed by this member
  data_providers: DataProviderConfig[]; // Data providers with signal catalogs
  headquarters?: string; // City, Country (e.g., "Singapore", "New York, USA")
  markets: string[]; // Regions/markets served (e.g., ["APAC", "North America"])
  metadata: Record<string, unknown>;
  tags: string[];
  is_public: boolean;
  show_in_carousel: boolean;
  featured: boolean;
  is_founding_member: boolean;
  founding_member_source: 'auto_pre_cutoff' | 'manual_grandfather' | null;
  founding_member_granted_at: Date | null;
  founding_member_granted_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CreateMemberProfileInput {
  workos_organization_id: string;
  display_name: string;
  slug: string;
  tagline?: string;
  description?: string;
  contact_email?: string;
  contact_website?: string;
  contact_phone?: string;
  linkedin_url?: string;
  twitter_url?: string;
  offerings?: MemberOffering[];
  agents?: AgentConfig[];
  publishers?: PublisherConfig[];
  brands?: BrandConfig[];
  data_providers?: DataProviderConfig[];
  headquarters?: string;
  markets?: string[];
  metadata?: Record<string, unknown>;
  tags?: string[];
  is_public?: boolean;
  show_in_carousel?: boolean;
}

export interface UpdateMemberProfileInput {
  display_name?: string;
  tagline?: string;
  description?: string;
  contact_email?: string;
  contact_website?: string;
  contact_phone?: string;
  linkedin_url?: string;
  twitter_url?: string;
  offerings?: MemberOffering[];
  agents?: AgentConfig[];
  publishers?: PublisherConfig[];
  brands?: BrandConfig[];
  data_providers?: DataProviderConfig[];
  headquarters?: string;
  markets?: string[];
  metadata?: Record<string, unknown>;
  tags?: string[];
  is_public?: boolean;
  show_in_carousel?: boolean;
  is_founding_member?: boolean;
  founding_member_source?: 'auto_pre_cutoff' | 'manual_grandfather' | null;
  founding_member_granted_reason?: string | null;
  /**
   * Server-set on grant; not accepted from API callers (would let an admin
   * backdate provenance). The helper writes NOW() on grant and NULL on revoke.
   * Migrations bypass this by writing the column directly.
   */
  founding_member_granted_at?: Date | null;
}

export interface ListMemberProfilesOptions {
  is_public?: boolean;
  show_in_carousel?: boolean;
  offerings?: MemberOffering[];
  markets?: string[];
  featured?: boolean;
  search?: string;
  limit?: number;
  offset?: number;
}

// User Location Types

export type LocationSource = 'manual' | 'outreach' | 'inferred';

export interface UserLocation {
  city?: string;
  country?: string;
  timezone?: string;
  location_source?: LocationSource;
  location_updated_at?: Date;
}

export interface UpdateUserLocationInput {
  workos_user_id: string;
  city?: string;
  country?: string;
  location_source: LocationSource;
}

// Working Group Types

export type WorkingGroupStatus = 'active' | 'inactive' | 'archived';
export type WorkingGroupMembershipStatus = 'active' | 'inactive';
export type CommitteeType = 'working_group' | 'council' | 'chapter' | 'governance' | 'industry_gathering';

export const VALID_COMMITTEE_TYPES: readonly CommitteeType[] = [
  'working_group',
  'council',
  'chapter',
  'governance',
  'industry_gathering',
] as const;

export const COMMITTEE_TYPE_LABELS: Record<CommitteeType, string> = {
  working_group: 'Working Group',
  council: 'Industry Council',
  chapter: 'Regional Chapter',
  governance: 'Governance',
  industry_gathering: 'Industry Gathering',
};

export interface WorkingGroupLeader {
  user_id: string;
  canonical_user_id: string; // WorkOS user ID if Slack user is mapped, else user_id
  name?: string;
  org_name?: string;
  created_at: Date;
}

/**
 * Topic within a working group for filtering meetings/docs
 */
export interface WorkingGroupTopic {
  slug: string;
  name: string;
  description?: string;
  slack_channel_id?: string;
}

export interface WorkingGroup {
  id: string;
  name: string;
  slug: string;
  description?: string;
  slack_channel_url?: string;
  slack_channel_id?: string;
  is_private: boolean;
  status: WorkingGroupStatus;
  display_order: number;
  committee_type: CommitteeType;
  region?: string;
  parent_id?: string;
  // Topics for filtering meetings/docs
  topics?: WorkingGroupTopic[];
  // Industry gathering fields
  linked_event_id?: string;
  event_start_date?: Date;
  event_end_date?: Date;
  event_location?: string;
  auto_archive_after_event?: boolean;
  logo_url?: string;
  website_url?: string;
  created_at: Date;
  updated_at: Date;
  leaders?: WorkingGroupLeader[];
}

export type EventInterestLevel = 'maybe' | 'interested' | 'attending' | 'attended' | 'not_attending';
export type EventInterestSource = 'outreach' | 'registration' | 'manual' | 'slack_join';

export interface WorkingGroupMembership {
  id: string;
  working_group_id: string;
  workos_user_id: string;
  user_email?: string;
  user_name?: string;
  user_org_name?: string;
  user_slug?: string | null;
  workos_organization_id?: string;
  status: WorkingGroupMembershipStatus;
  added_by_user_id?: string;
  // Event interest tracking
  interest_level?: EventInterestLevel;
  interest_source?: EventInterestSource;
  joined_at: Date;
  updated_at: Date;
}

/**
 * Membership entry shown to callers who are neither a site admin nor a leader
 * of the group. Only members with a public community profile (users.is_public)
 * appear, with the same name and organization the public people directory
 * shows for them.
 */
export interface PublicWorkingGroupMember {
  user_name: string;
  user_org_name: string | null;
  user_slug: string | null;
}

/**
 * Leader entry shown to callers who are neither a site admin nor a leader of
 * the group: display name and organization, without account identifiers.
 */
export interface PublicWorkingGroupLeader {
  name: string | null;
  org_name: string | null;
  created_at: Date;
}

export interface CreateWorkingGroupInput {
  name: string;
  slug: string;
  description?: string;
  slack_channel_url?: string;
  slack_channel_id?: string;
  leader_user_ids?: string[];
  is_private?: boolean;
  status?: WorkingGroupStatus;
  display_order?: number;
  committee_type?: CommitteeType;
  region?: string;
  parent_id?: string | null;
  topics?: WorkingGroupTopic[];
  // Industry gathering fields
  linked_event_id?: string;
  event_start_date?: Date;
  event_end_date?: Date;
  event_location?: string;
  auto_archive_after_event?: boolean;
  logo_url?: string;
  website_url?: string;
}

export interface UpdateWorkingGroupInput {
  name?: string;
  slug?: string;
  description?: string;
  slack_channel_url?: string;
  slack_channel_id?: string;
  leader_user_ids?: string[];
  is_private?: boolean;
  status?: WorkingGroupStatus;
  display_order?: number;
  committee_type?: CommitteeType;
  region?: string;
  parent_id?: string | null;
  topics?: WorkingGroupTopic[];
  // Industry gathering fields
  linked_event_id?: string;
  event_start_date?: Date;
  event_end_date?: Date;
  event_location?: string;
  auto_archive_after_event?: boolean;
  logo_url?: string;
  website_url?: string;
}

export interface WorkingGroupWithMemberCount extends WorkingGroup {
  member_count: number;
}

export interface WorkingGroupWithDetails extends WorkingGroup {
  member_count: number;
  memberships?: WorkingGroupMembership[];
}

export interface AddWorkingGroupMemberInput {
  working_group_id: string;
  workos_user_id: string;
  user_email?: string;
  user_name?: string;
  user_org_name?: string;
  workos_organization_id?: string;
  added_by_user_id?: string;
}

// Committee Documents Types

export type CommitteeDocumentType = 'google_doc' | 'google_sheet' | 'external_link' | 'pdf' | 'pptx' | 'xlsx' | 'docx' | 'other';
export type DocumentIndexStatus = 'pending' | 'success' | 'access_denied' | 'error' | 'disabled';

export interface CommitteeDocument {
  id: string;
  working_group_id: string;
  title: string;
  description?: string;
  document_url?: string;
  document_type: CommitteeDocumentType;
  display_order: number;
  is_featured: boolean;
  content_hash?: string;
  last_content?: string;
  last_indexed_at?: Date;
  last_modified_at?: Date;
  document_summary?: string;
  summary_generated_at?: Date;
  index_status: DocumentIndexStatus;
  index_error?: string;
  added_by_user_id?: string;
  file_data?: Buffer;
  file_name?: string;
  file_mime_type?: string;
  created_at: Date;
  updated_at: Date;
}

export interface CreateCommitteeDocumentInput {
  working_group_id: string;
  title: string;
  description?: string;
  document_url?: string;
  document_type?: CommitteeDocumentType;
  display_order?: number;
  is_featured?: boolean;
  added_by_user_id?: string;
  file_data?: Buffer;
  file_name?: string;
  file_mime_type?: string;
}

export interface UpdateCommitteeDocumentInput {
  title?: string;
  description?: string;
  document_url?: string;
  document_type?: CommitteeDocumentType;
  display_order?: number;
  is_featured?: boolean;
}

export type CommitteeSummaryType = 'activity' | 'overview' | 'changes';

export interface CommitteeSummary {
  id: string;
  working_group_id: string;
  summary_type: CommitteeSummaryType;
  summary_text: string;
  time_period_start?: Date;
  time_period_end?: Date;
  input_sources: Array<{ type: string; id: string; title: string }>;
  generated_at: Date;
  generated_by: string;
  is_current: boolean;
  superseded_by?: string;
  superseded_at?: Date;
}

export type DocumentActivityType = 'indexed' | 'content_changed' | 'access_lost' | 'access_restored' | 'error';

export interface CommitteeDocumentActivity {
  id: string;
  document_id: string;
  working_group_id: string;
  activity_type: DocumentActivityType;
  content_hash_before?: string;
  content_hash_after?: string;
  change_summary?: string;
  detected_at: Date;
}

// Agent Compliance Types

export interface AgentCompliance {
  provenance?: import('./compliance/run-provenance.js').ComplianceRunProvenance | null;
  status: 'passing' | 'degraded' | 'failing' | 'unknown';
  requested_compliance_target?: string | null;
  adcp_version?: string | null;
  lifecycle_stage: 'development' | 'testing' | 'production' | 'deprecated';
  tracks: Record<string, string>;
  track_details?: Array<{
    track: string;
    status: string;
    scenario_count: number;
    passed_count: number;
    duration_ms: number;
    has_coverage_gap_skip?: boolean;
    has_runner_gap_skip?: boolean;
    skipped_by_reason?: Record<string, number>;
  }>;
  coverage_incomplete?: boolean;
  streak_days: number;
  last_checked_at: string | null;
  headline: string | null;
  monitoring_paused: boolean;
  check_interval_hours: number;
  storyboards_passing?: number;
  storyboards_total?: number;
  storyboard_statuses?: Array<{
    storyboard_id: string;
    requested_compliance_target?: string | null;
    adcp_version?: string | null;
    title: string;
    category: string | null;
    track: string | null;
    status: 'passing' | 'failing' | 'partial' | 'untested';
    steps_passed: number;
    steps_total: number;
    last_tested_at: string | null;
    last_passed_at: string | null;
  }>;
  verified?: boolean;
  verified_roles?: string[];
  /** Active AgenticAdvertising.org Verified AdCP versions for each role, newest first. */
  verified_role_versions?: Record<string, string[]>;
}

// Federated Discovery Types

/**
 * An agent in the federated registry view.
 *
 * The registry contains only agents that members have explicitly enrolled
 * on their member profile. Agents found by the crawler in adagents.json
 * but not enrolled by their owner are not surfaced here.
 */
export interface FederatedAgent {
  url: string;
  /**
   * The spelling the owner registered, when the identity key folded
   * something away (`AgentConfig.declared_url`). Authorization questions are
   * answered spec-exactly (#7829), so this is the spelling a publisher's
   * adagents.json would have to list.
   */
  declared_url?: string;
  name?: string;
  type?: AgentType;
  protocol?: 'mcp' | 'a2a';
  health_check_url?: string;
  member?: {
    slug: string;
    display_name: string;
  };
}

/**
 * A publisher in the federated view.
 */
export interface FederatedPublisher {
  domain: string;
  member?: {
    slug: string;
    display_name: string;
  };
  agent_count?: number;
  last_validated?: string;
  has_valid_adagents?: boolean;
}

/**
 * Result of a domain lookup showing all agents authorized for that domain.
 *
 * `member` is populated when the agent_url corresponds to an AAO member's
 * registered agent. It is left unset when the agent_url is referenced
 * by adagents.json but not enrolled with AAO.
 */
export interface DomainLookupResult {
  domain: string;
  authorized_agents: Array<{
    url: string;
    authorized_for?: string;
    member?: { slug: string; display_name: string };
  }>;
  sales_agents_claiming: Array<{
    url: string;
    member?: { slug: string; display_name: string };
  }>;
}

// =====================================================
// Events Types
// =====================================================

export type EventType = 'summit' | 'meetup' | 'webinar' | 'workshop' | 'conference' | 'other';
export type EventFormat = 'in_person' | 'virtual' | 'hybrid';
export type EventStatus = 'draft' | 'published' | 'cancelled' | 'completed';
export type EventVisibility = 'public' | 'invite_listed' | 'invite_unlisted';
export type RegistrationStatus = 'registered' | 'waitlisted' | 'interested' | 'cancelled' | 'no_show';
export type RegistrationSource = 'direct' | 'luma' | 'import' | 'admin' | 'interest';

export interface EventAccessRules {
  membership_required?: boolean;
  organizations?: string[];
}

export interface EventInvite {
  id: string;
  event_id: string;
  email: string;
  invited_by_user_id?: string;
  created_at: Date;
}
export type SponsorshipPaymentStatus = 'pending' | 'paid' | 'refunded' | 'cancelled';

export interface SponsorshipTier {
  tier_id: string;
  name: string;
  price_cents: number;
  currency?: string;
  benefits: string[];
  max_sponsors?: number;
}

export interface EventSpeaker {
  id: string;
  event_id: string;
  name: string;
  title?: string;
  company?: string;
  bio?: string;
  headshot_url?: string;
  link_url?: string;
  display_order: number;
  created_at: Date;
  updated_at: Date;
}

export interface EventSpeakerInput {
  name: string;
  title?: string;
  company?: string;
  bio?: string;
  headshot_url?: string;
  link_url?: string;
  // display_order is derived from array position on write; not accepted as input.
}

export interface Event {
  id: string;
  slug: string;
  title: string;
  description?: string;
  short_description?: string;
  event_type: EventType;
  event_format: EventFormat;
  start_time: Date;
  end_time?: Date;
  timezone?: string;
  venue_name?: string;
  venue_address?: string;
  venue_city?: string;
  venue_state?: string;
  venue_country?: string;
  venue_lat?: number;
  venue_lng?: number;
  virtual_url?: string;
  virtual_platform?: string;
  luma_event_id?: string;
  luma_url?: string;
  external_registration_url?: string;
  is_external_event?: boolean;
  featured_image_url?: string;
  sponsorship_enabled: boolean;
  sponsorship_tiers: SponsorshipTier[];
  stripe_product_id?: string;
  status: EventStatus;
  published_at?: Date;
  max_attendees?: number;
  require_rsvp_approval: boolean;
  visibility: EventVisibility;
  access_rules: EventAccessRules;
  created_by_user_id?: string;
  organization_id?: string;
  recap_html?: string;
  recap_video_url?: string;
  metadata: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

export interface CreateEventInput {
  slug: string;
  title: string;
  description?: string;
  short_description?: string;
  event_type?: EventType;
  event_format?: EventFormat;
  start_time: Date;
  end_time?: Date;
  timezone?: string;
  venue_name?: string;
  venue_address?: string;
  venue_city?: string;
  venue_state?: string;
  venue_country?: string;
  venue_lat?: number;
  venue_lng?: number;
  virtual_url?: string;
  virtual_platform?: string;
  luma_event_id?: string;
  luma_url?: string;
  external_registration_url?: string;
  is_external_event?: boolean;
  featured_image_url?: string;
  sponsorship_enabled?: boolean;
  sponsorship_tiers?: SponsorshipTier[];
  stripe_product_id?: string;
  status?: EventStatus;
  max_attendees?: number;
  require_rsvp_approval?: boolean;
  visibility?: EventVisibility;
  access_rules?: EventAccessRules;
  created_by_user_id?: string;
  organization_id?: string;
  metadata?: Record<string, unknown>;
}

export interface UpdateEventInput {
  slug?: string;
  title?: string;
  description?: string;
  short_description?: string;
  event_type?: EventType;
  event_format?: EventFormat;
  start_time?: Date;
  end_time?: Date;
  timezone?: string;
  venue_name?: string;
  venue_address?: string;
  venue_city?: string;
  venue_state?: string;
  venue_country?: string;
  venue_lat?: number;
  venue_lng?: number;
  virtual_url?: string;
  virtual_platform?: string;
  luma_event_id?: string;
  luma_url?: string;
  external_registration_url?: string;
  is_external_event?: boolean;
  featured_image_url?: string;
  sponsorship_enabled?: boolean;
  sponsorship_tiers?: SponsorshipTier[];
  stripe_product_id?: string;
  status?: EventStatus;
  published_at?: Date;
  max_attendees?: number;
  require_rsvp_approval?: boolean;
  visibility?: EventVisibility;
  access_rules?: EventAccessRules;
  recap_html?: string;
  recap_video_url?: string;
  metadata?: Record<string, unknown>;
}

export interface ListEventsOptions {
  status?: EventStatus;
  statuses?: EventStatus[];  // Query multiple statuses at once
  event_type?: EventType;
  event_format?: EventFormat;
  upcoming_only?: boolean;
  past_only?: boolean;
  search?: string;
  limit?: number;
  offset?: number;
  include_invite_unlisted?: boolean;  // Admin-only: include invite_unlisted events in results
}

export interface EventRegistration {
  id: string;
  event_id: string;
  workos_user_id?: string;
  email_contact_id?: string;
  email?: string;
  name?: string;
  registration_status: RegistrationStatus;
  attended: boolean;
  checked_in_at?: Date;
  luma_guest_id?: string;
  registration_source: RegistrationSource;
  organization_id?: string;
  ticket_type?: string;
  ticket_code?: string;
  registration_data: Record<string, unknown>;
  registered_at: Date;
  created_at: Date;
  updated_at: Date;
}

export interface CreateEventRegistrationInput {
  event_id: string;
  workos_user_id?: string;
  email_contact_id?: string;
  email?: string;
  name?: string;
  registration_status?: RegistrationStatus;
  registration_source?: RegistrationSource;
  organization_id?: string;
  ticket_type?: string;
  registration_data?: Record<string, unknown>;
  luma_guest_id?: string;  // Luma guest ID if synced from Luma
}

export interface EventSponsorship {
  id: string;
  event_id: string;
  organization_id: string;
  purchased_by_user_id?: string;
  tier_id: string;
  tier_name?: string;
  amount_cents: number;
  currency: string;
  payment_status: SponsorshipPaymentStatus;
  stripe_checkout_session_id?: string;
  stripe_payment_intent_id?: string;
  stripe_invoice_id?: string;
  benefits_delivered: Record<string, unknown>;
  display_order: number;
  show_logo: boolean;
  logo_url?: string;
  notes?: string;
  paid_at?: Date;
  created_at: Date;
  updated_at: Date;
}

export interface CreateEventSponsorshipInput {
  event_id: string;
  organization_id: string;
  purchased_by_user_id?: string;
  tier_id: string;
  tier_name?: string;
  amount_cents: number;
  currency?: string;
  stripe_checkout_session_id?: string;
  logo_url?: string;
  notes?: string;
}

export interface EventWithCounts extends Event {
  registration_count?: number;
  attendance_count?: number;
  sponsor_count?: number;
  sponsorship_revenue_cents?: number;
}

export interface EventSponsorDisplay {
  event_id: string;
  tier_id: string;
  tier_name?: string;
  display_order: number;
  logo_url?: string;
  organization_id: string;
  organization_name: string;
  display_logo_url?: string;
  organization_website?: string;
}

// =====================================================
// Meeting Types
// =====================================================

export type MeetingStatus = 'draft' | 'scheduled' | 'in_progress' | 'completed' | 'cancelled';
export type MeetingSeriesStatus = 'active' | 'paused' | 'archived';
export type MeetingInviteMode = 'all_members' | 'topic_subscribers' | 'slack_channel' | 'manual';
export type RsvpStatus = 'pending' | 'accepted' | 'declined' | 'tentative';
export type MeetingInviteSource = 'auto' | 'manual' | 'request';

/**
 * Recurrence rule for meeting series (iCal RRULE-style)
 */
export interface RecurrenceRule {
  freq: 'daily' | 'weekly' | 'monthly';
  interval?: number;  // every N freq (default 1)
  byDay?: string[];   // ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']
  count?: number;     // stop after N occurrences
  until?: string;     // stop after this date (ISO string)
}

/**
 * Meeting series - recurring meeting template
 */
export interface MeetingSeries {
  id: string;
  working_group_id: string;
  title: string;
  description?: string;
  topic_slugs: string[];
  recurrence_rule?: RecurrenceRule;
  default_start_time?: string;  // TIME as string "14:00:00"
  duration_minutes: number;
  timezone: string;
  zoom_meeting_id?: string;
  zoom_join_url?: string;
  zoom_passcode?: string;
  google_calendar_id?: string;
  google_event_series_id?: string;
  invite_mode: MeetingInviteMode;
  invite_slack_channel_id?: string;
  status: MeetingSeriesStatus;
  created_by_user_id?: string;
  created_at: Date;
  updated_at: Date;
}

export interface CreateMeetingSeriesInput {
  working_group_id: string;
  title: string;
  description?: string;
  topic_slugs?: string[];
  recurrence_rule?: RecurrenceRule;
  default_start_time?: string;
  duration_minutes?: number;
  timezone?: string;
  invite_mode?: MeetingInviteMode;
  invite_slack_channel_id?: string;
  created_by_user_id?: string;
}

export interface UpdateMeetingSeriesInput {
  title?: string;
  description?: string;
  topic_slugs?: string[];
  recurrence_rule?: RecurrenceRule;
  default_start_time?: string;
  duration_minutes?: number;
  timezone?: string;
  zoom_meeting_id?: string;
  zoom_join_url?: string;
  zoom_passcode?: string;
  google_calendar_id?: string;
  google_event_series_id?: string;
  invite_mode?: MeetingInviteMode;
  invite_slack_channel_id?: string;
  status?: MeetingSeriesStatus;
}

/**
 * Individual meeting occurrence
 */
export interface Meeting {
  id: string;
  series_id?: string;
  working_group_id: string;
  title: string;
  description?: string;
  agenda?: string;
  topic_slugs: string[];
  start_time: Date;
  end_time?: Date;
  timezone: string;
  zoom_meeting_id?: string;
  zoom_join_url?: string;
  zoom_passcode?: string;
  google_calendar_event_id?: string;
  recording_url?: string;
  transcript_url?: string;
  transcript_text?: string;
  summary?: string;
  status: MeetingStatus;
  slack_channel_id?: string;
  slack_thread_ts?: string;
  slack_announcement_ts?: string;
  created_by_user_id?: string;
  metadata?: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

export interface CreateMeetingInput {
  series_id?: string;
  working_group_id: string;
  title: string;
  description?: string;
  agenda?: string;
  topic_slugs?: string[];
  start_time: Date;
  end_time?: Date;
  timezone?: string;
  status?: MeetingStatus;
  created_by_user_id?: string;
}

export interface UpdateMeetingInput {
  title?: string;
  description?: string;
  agenda?: string;
  topic_slugs?: string[];
  start_time?: Date;
  end_time?: Date;
  timezone?: string;
  zoom_meeting_id?: string;
  zoom_join_url?: string;
  zoom_passcode?: string;
  google_calendar_event_id?: string;
  recording_url?: string;
  transcript_url?: string;
  transcript_text?: string;
  summary?: string;
  status?: MeetingStatus;
  slack_channel_id?: string;
  slack_thread_ts?: string;
  slack_announcement_ts?: string;
}

export interface ListMeetingsOptions {
  working_group_id?: string;
  working_group_ids?: string[]; // Filter by multiple working groups
  series_id?: string;
  status?: MeetingStatus;
  topic_slugs?: string[];
  upcoming_only?: boolean;
  past_only?: boolean;
  limit?: number;
  offset?: number;
}

/**
 * Meeting attendee with RSVP and attendance info
 */
export interface MeetingAttendee {
  id: string;
  meeting_id: string;
  workos_user_id?: string;
  email?: string;
  name?: string;
  rsvp_status: RsvpStatus;
  rsvp_at?: Date;
  rsvp_note?: string;
  attended?: boolean;
  joined_at?: Date;
  left_at?: Date;
  invite_source: MeetingInviteSource;
  created_at: Date;
  updated_at: Date;
}

export interface CreateMeetingAttendeeInput {
  meeting_id: string;
  workos_user_id?: string;
  email?: string;
  name?: string;
  rsvp_status?: RsvpStatus;
  invite_source?: MeetingInviteSource;
}

export interface UpdateMeetingAttendeeInput {
  rsvp_status?: RsvpStatus;
  rsvp_note?: string;
  attended?: boolean;
  joined_at?: Date;
  left_at?: Date;
}

/**
 * Topic subscription for a member within a working group
 */
export interface WorkingGroupTopicSubscription {
  id: string;
  working_group_id: string;
  workos_user_id: string;
  topic_slugs: string[];
  created_at: Date;
  updated_at: Date;
}

export interface UpdateTopicSubscriptionInput {
  working_group_id: string;
  workos_user_id: string;
  topic_slugs: string[];
}

/**
 * Meeting with working group info (for list views)
 */
export interface MeetingWithGroup extends Meeting {
  working_group_name: string;
  working_group_slug: string;
  committee_type: CommitteeType;
  series_title?: string;
  accepted_count?: number;
  invited_count?: number;
}

/**
 * Member's view of upcoming meetings
 */
export interface MemberMeeting {
  workos_user_id: string;
  rsvp_status: RsvpStatus;
  meeting_id: string;
  title: string;
  start_time: Date;
  end_time?: Date;
  timezone: string;
  zoom_join_url?: string;
  working_group_id: string;
  working_group_name: string;
  working_group_slug: string;
}
