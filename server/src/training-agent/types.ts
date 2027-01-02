/**
 * Internal types for the training agent.
 * Schema-level types (Product, Format, etc.) come from @adcp/sdk.
 */
import type { StagedCreativeUpdate } from './live-creative-updates.js';
import type {
  Adcp3FormatIds,
  LegacyProduct,
  Proposal,
  BrandReference,
  LegacyFormatID as FormatID,
  EventType,
  CanonicalProposal,
} from '@adcp/sdk';
import {
  TRAINING_AGENT_CANDIDATE_ADCP_VERSION,
  TRAINING_AGENT_PREVIEW_ADCP_VERSION,
  TRAINING_AGENT_SERVES_HOSTED_PREVIEW,
} from './candidate-version.js';

/**
 * A product as the training agent serves it to AdCP 3.x buyers. The SDK's
 * types follow AdCP 4.0, which removed `format_ids`; every 3.x release has it.
 */
export type Product = LegacyProduct & Adcp3FormatIds;

// SpecialCategory for episodes (e.g., premiere, finale) — not yet in @adcp/sdk types
type SpecialCategory = 'premiere' | 'finale' | 'holiday' | 'awards' | 'reunion' | 'crossover' | 'championship';

/** Matches the talent-role.json enum in static/schemas/source/enums/ */
export const TALENT_ROLES = ['host', 'guest', 'creator', 'cast', 'narrator', 'producer', 'correspondent', 'commentator', 'analyst'] as const;
export type TalentRole = typeof TALENT_ROLES[number];

/** Matches the collection-kind.json enum in static/schemas/source/enums/ */
export const COLLECTION_KINDS = ['series', 'publication', 'event_series', 'rotation', 'channel'] as const;
export type CollectionKind = typeof COLLECTION_KINDS[number];

/** Media-buy lifecycle statuses a buy never leaves. */
export const TERMINAL_MEDIA_BUY_STATUSES: ReadonlySet<string> = new Set(['completed', 'rejected', 'canceled']);

/** First wire release that carries the get_products business-rejection arm. */
export const GET_PRODUCTS_REJECTED_ADCP_VERSION = '3.2-beta.2' as const;

/**
 * First wire checkpoint that may carry the standardized seller-governance
 * discovery fields ratified for the current 3.2 prerelease checkpoint.
 */
export const SELLER_GOVERNANCE_DISCOVERY_ADCP_VERSION = '3.2-beta.6' as const;

/**
 * Newest stable schema bundle the server ships (release-precision wire value).
 * @adcp/sdk 17.0.0 ships the 3.3 GA bundle (3.3.0, wire value `'3.3'`), so
 * the current version is the release line itself; the release-line pin below
 * derives from it.
 */
export const TRAINING_AGENT_CURRENT_ADCP_VERSION = '3.3' as const;

type AdcpReleaseLine<V extends string> = V extends `${infer Major}.${infer Minor}-${string}`
  ? `${Major}.${Minor}`
  : V;

function adcpReleaseLine<V extends string>(version: V): AdcpReleaseLine<V> {
  return version.replace(/-.*$/, '') as AdcpReleaseLine<V>;
}

/**
 * Release-precision line (`MAJOR.MINOR`) of the current bundle. It is
 * advertised in `supported_versions` and served exactly, so a GA `"3.2"` pin
 * is answered from the newest 3.2 bundle. Without it the resolver would
 * downshift `"3.2"` to 3.1, because release pins never downshift onto a
 * prerelease (docs/reference/versioning.mdx).
 */
export const TRAINING_AGENT_CURRENT_ADCP_RELEASE = adcpReleaseLine(TRAINING_AGENT_CURRENT_ADCP_VERSION);
/** First released schema checkpoint containing get_reporting_status. */
export const REPORTING_STATUS_ADCP_VERSION = '3.2-beta.10' as const;
/** First candidate checkpoint containing Reliable Reporting 1.0. */
export const RELIABLE_REPORTING_ADCP_VERSION = '3.2-rc.1' as const;

/**
 * Last 3.2 release candidate. @adcp/sdk 14.0.0 packages only the 3.2 GA
 * schema bundle, so the training agent registers the committed
 * dist/schemas/3.2.0-rc.7 bundle itself (schema-compat.ts) to keep exact
 * `"3.2-rc.7"` pins served on SDK-dispatched tools.
 */
export const TRAINING_AGENT_RETAINED_RC_ADCP_VERSION = '3.2-rc.7' as const;

/**
 * The last hosted preview (candidate-version.ts), the 3.3-rc.3 release
 * candidate. The preview retired at 3.3 GA; this checkpoint stays served to an
 * exact `"3.3-rc.3"` pin, from the committed dist/schemas/3.3.0-rc.3 bundle
 * the training agent registers itself (schema-compat.ts), so pinned docs,
 * snapshots and learner scripts keep resolving after the GA bump. Like
 * 3.2-rc.7, it is negotiated on the v5 route and the sales tenant, whose
 * registries list their releases explicitly; the other tenant registries
 * negotiate only the releases @adcp/sdk bundles and refuse the exact pin.
 */
export const TRAINING_AGENT_RETAINED_PREVIEW_ADCP_VERSION = '3.3-rc.3' as const;

/**
 * Release checkpoints the reference training agent can serve, oldest first.
 * `'3.2-rc.7'` and `'3.3-rc.3'` stay listed as exact prerelease pins after
 * their lines' GA bumps so pinned docs, snapshots and learner scripts keep
 * resolving. Deduplicated so the GA bump (current === release line) leaves a
 * single `'3.3'` entry.
 */
export const TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS: readonly string[] = Object.freeze([...new Set<string>([
  '3.0', '3.1-beta.5', '3.1-beta.7', '3.1-rc.4', '3.1-rc.6',
  '3.1-rc.7', '3.1-rc.8', '3.1-rc.9', '3.1-rc.10', '3.1-rc.14',
  '3.1-rc.15', '3.1', SELLER_GOVERNANCE_DISCOVERY_ADCP_VERSION,
  // Explicit, not redundant: keeps the exact rc.7 pin listed after the GA bump.
  '3.2-rc.0', TRAINING_AGENT_RETAINED_RC_ADCP_VERSION, '3.2',
  TRAINING_AGENT_RETAINED_PREVIEW_ADCP_VERSION,
  TRAINING_AGENT_CURRENT_ADCP_VERSION,
  TRAINING_AGENT_CURRENT_ADCP_RELEASE,
  // The opt-in prerelease preview (candidate-version.ts), served only to an
  // exact pin.
  ...(TRAINING_AGENT_PREVIEW_ADCP_VERSION ? [TRAINING_AGENT_PREVIEW_ADCP_VERSION] : []),
])]);
export const TRAINING_AGENT_DEFAULT_ADCP_VERSION = '3.0' as const;

/**
 * The releases an SDK registry can negotiate below its configured ceiling.
 * The hosted preview is served by its own registry (tenants/registry.ts), so
 * the stable registries keep exactly the releases they negotiated before it
 * existed. In candidate mode the candidate stays in, as one registry serves
 * it. Equal to TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS when the preview is
 * off.
 */
export const TRAINING_AGENT_STABLE_REGISTRY_VERSIONS: readonly string[] = Object.freeze(
  TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS.filter(version => !(
    TRAINING_AGENT_SERVES_HOSTED_PREVIEW && version === TRAINING_AGENT_PREVIEW_ADCP_VERSION
  )),
);

/**
 * SDK-facing `capabilities.supported_versions` for the platforms that do not
 * declare their releases. Those platforms leave @adcp/sdk to derive the
 * negotiable releases from the configured pin's major, which covers every
 * 3.x request while the pin is on 3.x (deployed, or a 3.x storyboard
 * candidate). A candidate on a newer major (`4.0-beta.0`) would advertise
 * only `"4"` there and refuse the stable `3.2` default, so in that case those
 * platforms declare the registry's releases explicitly, as the sales platform
 * always does. Empty otherwise, so deployed and 3.x behaviour is unchanged.
 */
export const TRAINING_AGENT_CROSS_MAJOR_CANDIDATE_CAPABILITIES: Readonly<{ supported_versions?: string[] }> = (() => {
  const candidate = parseAdcpReleaseVersion(TRAINING_AGENT_CANDIDATE_ADCP_VERSION);
  const current = parseAdcpReleaseVersion(TRAINING_AGENT_CURRENT_ADCP_VERSION);
  if (!candidate || !current || candidate.major === current.major) return Object.freeze({});
  return Object.freeze({ supported_versions: [...TRAINING_AGENT_STABLE_REGISTRY_VERSIONS] });
})();

/**
 * Release lines served by the inventory tenant registries. Their capability
 * declarations select the bundled GA lines for major 3, so exact prerelease
 * pins are not mutually supported. The one exception is a storyboard
 * candidate (candidate-version.ts): the inventory registries are pinned to
 * it, so a prerelease candidate such as `4.0-beta.0` stays listed.
 */
export const TRAINING_AGENT_INVENTORY_SUPPORTED_RELEASE_VERSIONS: readonly string[] = Object.freeze(
  TRAINING_AGENT_STABLE_REGISTRY_VERSIONS.filter(version =>
    !version.includes('-') || version === TRAINING_AGENT_CANDIDATE_ADCP_VERSION),
);

export const PROPOSAL_NEGOTIATION_PROFILES = [
  'ask-only',
  'typed-negotiation',
  'constrained-seller',
  'finalization-failure',
] as const;
export type ProposalNegotiationProfile = (typeof PROPOSAL_NEGOTIATION_PROFILES)[number];

export function atLeastAdcpVersion(servedVersion: string | undefined, minimumVersion: string): boolean {
  if (!servedVersion) return false;
  const parse = (value: string) => {
    const match = value.match(/^(\d+)\.(\d+)(?:\.(\d+))?(?:-(beta|rc)(?:\.(\d+))?)?$/);
    if (!match) return undefined;
    return {
      major: Number.parseInt(match[1], 10),
      minor: Number.parseInt(match[2], 10),
      patch: Number.parseInt(match[3] ?? '0', 10),
      qualifier: match[4],
      prerelease: Number.parseInt(match[5] ?? '0', 10),
    };
  };
  const actual = parse(servedVersion);
  const minimum = parse(minimumVersion);
  if (!actual || !minimum) return false;
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (actual[key] !== minimum[key]) return actual[key] > minimum[key];
  }
  if (actual.qualifier !== minimum.qualifier) {
    if (!actual.qualifier) return true;
    if (!minimum.qualifier) return false;
    return actual.qualifier === 'rc' && minimum.qualifier === 'beta';
  }
  return actual.prerelease >= minimum.prerelease;
}

/**
 * Whether a response served at `servedVersion` belongs to a release line
 * older than `major.minor` (prerelease qualifiers ignored: `3.1-rc.4` is on
 * the 3.1 line). In-process callers without a served version speak the
 * current line, so they are never older.
 */
export function servesReleaseBefore(servedVersion: string | undefined, major: number, minor: number): boolean {
  const match = servedVersion?.match(/^(\d+)\.(\d+)/);
  if (!match) return false;
  const servedMajor = Number.parseInt(match[1], 10);
  const servedMinor = Number.parseInt(match[2], 10);
  return servedMajor < major || (servedMajor === major && servedMinor < minor);
}

export function supportsGetProductsRejected(servedVersion: string | undefined): boolean {
  return atLeastAdcpVersion(servedVersion, GET_PRODUCTS_REJECTED_ADCP_VERSION);
}

export function supportsSellerGovernanceDiscovery(servedVersion: string | undefined): boolean {
  return atLeastAdcpVersion(servedVersion, SELLER_GOVERNANCE_DISCOVERY_ADCP_VERSION);
}

/**
 * First wire line (major.minor, prerelease qualifiers ignored) that may carry
 * `sales-fixed-rate` in `specialisms` and `force_media_buy_confirmation` in the
 * controller vocabulary. Bundles for 3.0 and 3.1.x have a closed specialism
 * enum, so a strict consumer pinned to them would reject the new id.
 *
 * This gate now covers only the `force_media_buy_confirmation` hold scenario,
 * which stays exercisable on the 3.2 wire. The `sales-fixed-rate` specialism
 * id itself is a 3.3 enum value; the tenant capability projection lists only
 * the ids the served release's `enums/specialism.json` allows (3.3.0-beta.0
 * release verification validates 3.2 responses against the published 3.2
 * schema).
 */
export const SALES_FIXED_RATE_ADCP_LINE = '3.2' as const;

/** Whether the served wire version may advertise `sales-fixed-rate` and its
 * `force_media_buy_confirmation` controller scenario. The 3.0 storyboard
 * compatibility surface is handled separately by its own `storyboardCompat`
 * checks; this gates explicit and defaulted version pins. */
export function supportsSalesFixedRate(servedVersion: string | undefined): boolean {
  const match = (servedVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION).match(/^(\d+)\.(\d+)/);
  const gate = SALES_FIXED_RATE_ADCP_LINE.match(/^(\d+)\.(\d+)/)!;
  if (!match) return false;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const gateMajor = Number.parseInt(gate[1], 10);
  const gateMinor = Number.parseInt(gate[2], 10);
  return major > gateMajor || (major === gateMajor && minor >= gateMinor);
}

/** First served checkpoint whose media-buy features carry the structured
 * bidding_policy capability object (older bundles only allow booleans). */
export const BIDDING_POLICY_CAPABILITY_ADCP_VERSION = '3.2-beta.6' as const;

export function supportsBiddingPolicyCapability(servedVersion: string | undefined): boolean {
  return atLeastAdcpVersion(servedVersion, BIDDING_POLICY_CAPABILITY_ADCP_VERSION);
}

/** The canonical bidding policies the training agent preserves, advertised as
 * media_buy.features.bidding_policy on 3.2 responses:
 * - media-buy scope, fixed allocation: cost_per (cap, target), the policy the
 *   outcome_target planner answers cost targets with;
 * - package scope, fixed allocation: bid_amount and max_bid, which the agent
 *   has long accepted on buy_products purchases, preserves on readback, and
 *   submits as the package bid on auction-priced options (a max_bid is bid
 *   at its ceiling).
 * create_media_buy and buy_products reject canonical policies outside it. */
export const TRAINING_BIDDING_POLICY_CAPABILITY = {
  media_buy: {
    fixed: {
      modes: ['cost_per'],
      cost_per_strengths: ['cap', 'target'],
    },
  },
  package: {
    fixed: {
      modes: ['bid_amount', 'max_bid'],
    },
  },
} as const;

/** Event-goal target kinds the training agent binds, advertised as
 * media_buy.conversion_tracking.supported_targets on 3.1+ responses. cost_per
 * is the criteria.outcome_target cost target the planner binds to an event
 * source; the planner rejects an event-goal cost target when it is absent. */
export const TRAINING_CONVERSION_TRACKING_SUPPORTED_TARGETS = ['cost_per'] as const;

/** Reliable Reporting 1.0 is available only from its matching RC.1 candidate. */
export function supportsReliableReporting(servedVersion: string | undefined): boolean {
  return atLeastAdcpVersion(servedVersion, RELIABLE_REPORTING_ADCP_VERSION);
}

/** The pre-Reliable-Reporting status read shipped in the RC.0 wire bundle. */
export function supportsReportingStatus(servedVersion: string | undefined): boolean {
  return atLeastAdcpVersion(servedVersion, REPORTING_STATUS_ADCP_VERSION);
}

/** Account change feed is a 3.2+ surface and must not leak into 3.1
 * negotiation. The reference implementation remains process-local until the
 * server SDK durable store lands, so production must not advertise it. Tests
 * and local training runs retain the scenario. */
export function supportsAccountChangeFeed(servedVersion: string | undefined): boolean {
  if (process.env.NODE_ENV === 'production') return false;
  if (!servedVersion) return false;
  const match = servedVersion.match(/^(\d+)\.(\d+)/);
  if (!match) return false;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  return major > 3 || (major === 3 && minor >= 2);
}

/** First wire checkpoint carrying the experimental 3.3 account and reporting
 * surfaces the training agent serves: account requests (`account.requests`),
 * `authorization.authorized_at` / `regranted_at`, and principal-level
 * reporting subscriptions (`media_buy.reporting_subscriptions`). */
export const ACCOUNT_SURFACES_33_ADCP_VERSION = '3.3-beta' as const;

export function supportsAccountSurfaces33(servedVersion: string | undefined): boolean {
  return atLeastAdcpVersion(servedVersion, ACCOUNT_SURFACES_33_ADCP_VERSION);
}

/** Whether this process registers the experimental 3.3 account tools on its
 * ordinary routes and enforces sandbox grants on every account-scoped call:
 * only when one registry serves the 3.3 wire to every caller (from 3.3 GA,
 * every ordinary route; before it, the trusted storyboard candidate mode).
 * A hosted preview's own registry and the 3.3 identity route register them
 * too. The handlers still refuse a request served below 3.3. */
export const TRAINING_AGENT_REGISTERS_ACCOUNT_SURFACES_33 = supportsAccountSurfaces33(
  TRAINING_AGENT_CANDIDATE_ADCP_VERSION ?? TRAINING_AGENT_CURRENT_ADCP_VERSION,
);

/** An AdCP release version (`3.2`, `3.1-rc.4`, `3.0.28`), parsed. */
export interface ParsedAdcpReleaseVersion {
  raw: string;
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
}

/** The one parser for served and requested AdCP release versions. */
export function parseAdcpReleaseVersion(value: unknown): ParsedAdcpReleaseVersion | undefined {
  if (typeof value !== 'string') return undefined;
  const match = value.match(/^(\d+)\.(\d+)(?:\.(\d+))?(?:-([A-Za-z0-9.-]+))?$/);
  if (!match) return undefined;
  return {
    raw: value,
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: match[3] ? Number.parseInt(match[3], 10) : 0,
    ...(match[4] && { prerelease: match[4] }),
  };
}

/**
 * Whether the served release carries a task outcome in the top-level
 * `status` key. AdCP 3.0 did; from 3.1 `status` is the envelope task status
 * (`enums/task-status.json`) and the outcome has its own field (see
 * served-outcome-status.ts). A caller with no served release speaks the
 * current line.
 */
export function servesOutcomeInEnvelopeStatus(servedVersion: string | undefined): boolean {
  const parsed = parseAdcpReleaseVersion(servedVersion);
  return parsed !== undefined && parsed.major === 3 && parsed.minor === 0;
}

export interface TrainingContext {
  mode: 'open' | 'training';
  /** Per-tenant route id for capability projection on /sales, /signals, etc. */
  tenantId?: 'sales' | 'signals' | 'governance' | 'creative' | 'creative-builder' | 'brand' | 'si';
  userId?: string;
  moduleId?: string;
  trackId?: string;
  learnerLevel?: 'basics' | 'practitioner' | 'specialist';
  /** Authenticated principal for idempotency cache scoping.
   *  Derived from the bearer token in the MCP route; defaults to `anonymous`
   *  when no auth is configured (dev / test). */
  principal?: string;
  /**
   * Authenticated agent URL resolved by the server's credential-to-agent
   * mapping. Never populate this from request arguments or principal text.
   */
  authenticatedAgentUrl?: string;
  /**
   * Set when the caller authenticated to the governance tenant with a minted
   * sandbox governance-agent credential (governance-agent-credentials.ts).
   * `agentUrl` equals `authenticatedAgentUrl`; `nonce` scopes the credential
   * to the plans of one hosted run. Server-derived only.
   */
  governanceAgentCredential?: Readonly<{ agentUrl: string; nonce: string }>;
  /**
   * Set when the caller authenticated to the governance tenant with a minted
   * hosted-grader credential (governance-agent-credentials.ts). `agentUrl` is
   * the fixed hosted-grader buyer agent and equals `authenticatedAgentUrl`;
   * `nonce` scopes the credential to the plans of one hosted run.
   * Server-derived only.
   */
  hostedGraderCredential?: Readonly<{ agentUrl: string; nonce: string }>;
  /**
   * Set when the caller authenticated to the governance tenant with a
   * property list's reference credential (property-list-reference-credentials.ts):
   * the session holding the list and the one list it may read. Server-derived only.
   */
  propertyListReference?: Readonly<{ sessionKey: string; listId: string }>;
  /** Exact trusted partition used by the SDK task registry. */
  taskRegistryScope?: Readonly<{ registryNamespace: string; accountId: string; ownerScope: string }>;
  /** Validated wire input before SDK account extraction; used only to verify
   * governance payload bindings against the exact buyer-authorized request. */
  requestInput?: Record<string, unknown>;
  /** Trusted account reference reconstructed from the SDK-resolved platform
   * context. Used to authorize principal-bound sandbox fixture projection
   * after the SDK removes the envelope account from domain-level arguments. */
  resolvedAccount?: AccountRef;
  /** Trusted account identifier produced by the SDK account resolver. */
  resolvedAccountId?: string;
  /** Frozen 3.0 creative-library session scope. Legacy requests historically
   * shared creative state by brand even when the SDK retained a natural
   * account envelope on some creative operations. */
  legacySessionBrandDomain?: string;
  /** Release selected by protocol negotiation for this request. */
  servedAdcpVersion?: string;
  /** Local source-schema preview only. Never set by deployed routes or buyer input. */
  developmentCoreGender?: boolean;
  /** Route is the grader-targeted `/mcp-strict` endpoint. Advertises
   *  `required_for: ['create_media_buy']` in capabilities and enforces
   *  presence-gated signing at the auth layer. Default `/mcp` does not
   *  advertise request signing, so unsigned bearer callers keep working. */
  strict?: boolean;
  /** Deterministic proposal-negotiation policy selected by the trusted route.
   * The public `/sales/mcp` endpoint remains ask-only; beta-gated profile
   * routes set one of the other values without trusting buyer input. */
  proposalNegotiationProfile?: ProposalNegotiationProfile;
  /** Framework-derived mutation namespace; never sourced from buyer input. */
  callerMutationScope?: Readonly<{ tenant_id: string; principal_id: string; account_id?: string }>;
  /** Framework-derived proposal namespace; never sourced from buyer input. */
  proposalRefinementScope?: Readonly<{ tenant_id: string; principal_id: string; account_id?: string }>;
  /** Local storyboard-runner compatibility shims. Never set in deployed routes. */
  storyboardCompat?: { version: '3.0' };
  /** Whether creative usage is billed through AdCP. Defaults to true for legacy/shared routes. */
  creativeBillsThroughAdcp?: boolean;
  /**
   * `covers_content_digest` mode advertised by this route. Only meaningful
   * when `strict` is true. Defaults to `'either'` (the `/mcp-strict` route).
   * `/mcp-strict-required` uses `'required'`; `/mcp-strict-forbidden` uses `'forbidden'`.
   */
  digestMode?: 'either' | 'required' | 'forbidden';
  /**
   * Route verifies under the AdCP 3.0/3.1 legacy request-signing profile even
   * though its digest mode is `'required'` (`/mcp-strict-required-legacy`).
   * Such a route advertises only pre-3.2 releases. Set only by the trusted
   * route, never from request input.
   */
  legacySigningProfile?: boolean;
}

export interface ShowSpecial {
  name: string;
  category?: SpecialCategory;
  starts?: string;
  ends?: string;
}

export interface ShowLimitedSeries {
  totalEpisodes?: number;
  starts?: string;
  ends?: string;
}

/** Material submission stage on an installment (`deadlines.material_deadlines`). */
export interface EpisodeMaterialDeadline {
  stage: string;
  dueAt: string;
  label?: string;
}

/**
 * Where a product's inventory is, served as `ext.training.coverage` and read
 * by the `countries` and `metros` discovery filters. Coverage is not
 * targeting: a product can cover a market without offering geo targeting
 * through `overlay_support`. `metros` is declared only for metro-scoped
 * inventory; a national product lists countries alone and so does not match
 * a metro filter.
 */
export interface InventoryCoverage {
  /** ISO 3166-1 alpha-2 codes. */
  countries: string[];
  metros?: Array<{ system: 'nielsen_dma' | 'uk_itl1' | 'uk_itl2' | 'eurostat_nuts2'; code: string }>;
}

/**
 * Sellable offer a collection carries when the publisher sells it as its own
 * product (one product per collection, e.g. a creator-marketplace channel)
 * rather than bundling it into channel-level products.
 */
export interface ShowOfferDefinition {
  /** Product id suffix; the product id is `${publisher.id}_${productSuffix}`. */
  productSuffix: string;
  name: string;
  description: string;
  /** Flat price for one booked installment. */
  pricing: PricingTemplate;
  /** Publisher property the offer is sold on. */
  propertyId: string;
  heroImageUrl: string;
  /** Video samples surfaced as product-card reference assets. */
  sampleContent: Array<{
    title: string;
    url: string;
    width: number;
    height: number;
    durationMs: number;
  }>;
  /** Complete core/audience-evidence.json objects. */
  audienceEvidence: Array<Record<string, unknown>>;
  /** Expected views per installment (forecast low/mid/high). */
  estimatedViews: { low: number; mid: number; high: number };
  /** Where the creator's audience is; replaces the publisher's coverage. */
  coverage: InventoryCoverage;
}

export interface ShowDefinition {
  showId: string;
  name: string;
  /** Collection kind; absent means `series`. */
  kind?: CollectionKind;
  /** Primary language (BCP 47). */
  language?: string;
  /** When present, the publisher sells this collection as its own product. */
  offer?: ShowOfferDefinition;
  genre: string[];
  cadence: string;
  status: string;
  contentRatings?: Array<{ system: string; rating: string }>;
  talent?: Array<{ name: string; role: TalentRole }>;
  distribution?: Array<{ publisherDomain: string; identifiers: Array<{ type: string; value: string }> }>;
  description?: string;
  special?: ShowSpecial;
  limitedSeries?: ShowLimitedSeries;
  /** Channels this show's products should appear on */
  channels: string[];
  /** Episode templates to generate for this show */
  episodes?: Array<{
    episodeId: string;
    title: string;
    status: string;
    scheduledAt?: string;
    durationSeconds?: number;
    special?: ShowSpecial;
    /** When a tentative installment's data should be re-queried. */
    validUntil?: string;
    deadlines?: {
      bookingDeadline?: string;
      cancellationDeadline?: string;
      materialDeadlines?: EpisodeMaterialDeadline[];
    };
  }>;
}

export interface PublisherProfile {
  id: string;
  name: string;
  domain: string;
  description: string;
  channels: string[];
  deliveryTypes: ('guaranteed' | 'non_guaranteed')[];
  pricingTemplates: PricingTemplate[];
  measurementProvider: string;
  measurementNotes: string;
  properties: PropertyDefinition[];
  /** Products over this publisher's properties let a buyer select a subset
   * through `targeting_overlay.property_list`. Exclusion is honoured on every
   * product regardless. */
  propertyListTargeting?: boolean;
  /** Optional: catalog types this publisher supports */
  catalogTypes?: string[];
  reportingFrequencies: string[];
  reportingMetrics: string[];
  /** Optional: vendor-defined metrics this publisher reports (Adelaide attention, Scope3 emissions, etc.) */
  vendorMetrics?: Array<{
    vendor: { domain: string; brand_id?: string };
    metric_id: string;
  }>;
  /** Optional: vendor-defined metrics this publisher can optimize against */
  vendorMetricOptimization?: {
    supported_metrics: Array<{
      vendor: { domain: string; brand_id?: string };
      metric_id: string;
      supported_targets?: Array<'cost_per' | 'threshold_rate'>;
    }>;
  };
  /** Optional: shows this publisher carries */
  shows?: ShowDefinition[];
  /** Sell each show that declares an `offer` as its own product instead of
   * generating channel-level products from `channels`/`deliveryTypes`. */
  productPerShow?: boolean;
  /** Hero image URL for product and proposal cards */
  heroImageUrl?: string;
  /** Audience summary for product cards */
  audienceSummary?: string;
  /** Monthly volume estimate for product cards */
  estimatedVolume?: string;
  /** Where this publisher's inventory is. */
  coverage: InventoryCoverage;
}

export interface PropertyDefinition {
  propertyId: string;
  name: string;
  identifierType: string;
  identifierValue: string;
  channels: string[];
  tags: string[];
}

export interface PricingTemplate {
  model: 'cpm' | 'vcpm' | 'cpc' | 'cpcv' | 'cpv' | 'flat_rate' | 'time' | 'cpa' | 'cpp';
  currency: string;
  fixedPrice?: number;
  floorPrice?: number;
  priceGuidance?: { suggested: number; range: { min: number; max: number } };
  minSpendPerPackage?: number;
  /** For DOOH flat_rate with parameters */
  doohParameters?: {
    type: 'dooh';
    sov_percentage?: number;
    loop_duration_seconds?: number;
    min_plays_per_hour?: number;
    venue_package?: string;
    duration_hours?: number;
    daypart?: string;
    estimated_impressions?: number;
  };
  /** For CPA: the event type that triggers billing */
  eventType?: EventType;
  /** For CPA: the event name when eventType is custom */
  customEventName?: string;
  /** For CPP: demographic targeting parameters */
  cppParameters?: { demographic: string };
  /** For CPV: view threshold parameters */
  cpvParameters?: { view_threshold: number | { duration_seconds: number } };
  /** For time: the time unit and duration constraints */
  timeParameters?: { time_unit: 'hour' | 'day' | 'week' | 'month'; min_duration: number; max_duration: number };
}

export interface CatalogProduct {
  product: Product;
  publisherId: string;
  trainingTier: 'basics' | 'practitioner' | 'specialist';
  scenarioTags: string[];
}

/** Show data included in get_products responses (not part of the AdCP schema — supplementary data) */
export interface ShowResponse {
  show_id: string;
  name: string;
  kind?: CollectionKind;
  genre: string[];
  cadence: string;
  status: string;
  description?: string;
  content_rating?: Array<{ system: string; rating: string }>;
  talent?: Array<{ name: string; role: TalentRole }>;
  language?: string;
  distribution?: Array<{
    publisher_domain: string;
    identifiers: Array<{ type: string; value: string }>;
  }>;
}

export interface RightsGrantState {
  grantId: string;
  rightsId: string;
  brandId: string;
  buyerDomain: string;
  status: 'acquired' | 'pending_approval' | 'rejected';
  pricingOptionId: string;
  startDate: string;
  endDate: string;
  impressionCap?: number;
  paused: boolean;
  createdAt: string;
  /** Canonical controller fixture retained so seed retries stay idempotent
   * even after update_rights mutates lifecycle fields. */
  seedFingerprint?: string;
}

export interface ComplyDeliveryAccumulator {
  impressions: number;
  clicks: number;
  /** Raw DOOH/broadcast plays injected by simulate_delivery. */
  plays?: number;
  /** Latest DOOH delivery detail block injected by simulate_delivery. */
  doohMetrics?: Record<string, unknown>;
  /** Property-grain rows injected by simulate_delivery; echoed verbatim as by_property. */
  propertyDelivery?: Array<Record<string, unknown>>;
  /** Installment x property rows injected by simulate_delivery; echoed verbatim as by_installment_property. */
  installmentPropertyDelivery?: Array<Record<string, unknown>>;
  reportedSpend: { amount: number; currency: string };
  conversions: number;
  conversionValue?: number;
  commissionableValue?: number;
  isFinal?: boolean;
  finalizedAt?: string;
  measurementWindow?: string;
  reach?: number;
  frequency?: number;
  /** Unit for simulated reach or frequency reporting. */
  reachUnit?: string;
  reachWindow?: {
    kind: 'cumulative' | 'period' | 'rolling';
    period?: { interval: number; unit: string };
  };
  viewability?: {
    measurable_impressions?: number;
    viewable_impressions?: number;
    viewable_rate?: number;
    viewed_seconds?: number;
    viewed_seconds_percentiles?: {
      p25: number;
      p50: number;
      p75: number;
      p90: number;
      p95: number;
    };
    viewed_seconds_histogram?: Array<{
      lower_bound_seconds: number;
      upper_bound_seconds?: number;
      impressions: number;
    }>;
    standard?: string;
  };
  /** vendor_metric_values injected via comply_test_controller simulate_delivery. */
  vendorMetricValues?: unknown[];
  /** Package-scoped vendor values, keyed by package_id. */
  vendorMetricValuesByPackage?: Record<string, unknown[]>;
  /** Committed vendor metrics whose value is not yet measurable in this window. */
  deferredVendorMetrics?: Array<{
    vendor: { domain: string; brand_id?: string };
    metric_id: string;
    qualifier?: Record<string, unknown>;
  }>;
  /** Package-scoped measurement deferrals, keyed by package_id. */
  deferredVendorMetricsByPackage?: Record<string, Array<{
    vendor: { domain: string; brand_id?: string };
    metric_id: string;
    qualifier?: Record<string, unknown>;
  }>>;
  /** Per-call snapshots with a UTC delivery date for deterministic range tests. */
  datedSimulations?: ComplyDatedDeliverySimulation[];
  /** Set once an undated simulate_delivery call adds to the totals, so the dated batches no longer account for all of them. */
  hasUndatedSimulation?: boolean;
}

export interface ComplyDatedDeliverySimulation {
  deliveryDate: string;
  metrics: Omit<ComplyDeliveryAccumulator, 'datedSimulations'>;
  /**
   * The creatives assigned to each package when this batch was delivered, keyed
   * by package_id. Per-creative delivery for a window is read from these, so a
   * later assignment change doesn't rewrite a past window (adcp#8897).
   */
  creativeAssignmentsByPackage?: Record<string, string[]>;
}

export interface ComplyBudgetSimulation {
  spendPercentage: number;
  computedSpend: { amount: number; currency: string };
  budget: { amount: number; currency: string };
}

export interface SeededMeasurementCatalog {
  vendor: { domain: string; brand_id?: string };
  metrics: Array<{ metric_id: string; [key: string]: unknown }>;
}

/** Seller-internal booking calendar seeded via comply_test_controller.seed_product's
 * fixture.availability. Drives windowed forecast partitioning for
 * offer_filters.availability_horizon (get_products/list_products/request_proposals)
 * and buy-time PRODUCT_UNAVAILABLE validation in create_media_buy. Kept out of
 * seededProducts so the calendar never round-trips through the Product response
 * shape — it is not a product field. */
export interface SeededProductAvailability {
  min_bookable_days: number;
  booked_windows: Array<{ start_time: string; end_time: string }>;
}

export interface ComplyExtensions {
  accountStatuses: Map<string, string>;
  siSessions: Map<string, { status: string; terminationReason?: string }>;
  /** Terminal controller states retained only within the owning sandbox
   * session so repeated transition probes cannot cross account boundaries. */
  forcedCreativeTerminalStates: Map<string, string>;
  forcedMediaBuyTerminalStates: Map<string, string>;
  deliverySimulations: Map<string, ComplyDeliveryAccumulator>;
  budgetSimulations: Map<string, ComplyBudgetSimulation>;
  /** Products seeded via comply_test_controller.seed_product. Session-scoped overlay
   * on the static catalog so storyboards can reference fixture IDs without
   * polluting the shared catalog. Merged into get_products output. */
  seededProducts: Map<string, Record<string, unknown>>;
  /** Booking calendars seeded via seed_product's fixture.availability, keyed by product_id.
   * See SeededProductAvailability. */
  seededProductAvailability: Map<string, SeededProductAvailability>;
  /** Pricing options seeded via seed_pricing_option, keyed by `<product_id>:<pricing_option_id>`. */
  seededPricingOptions: Map<string, Record<string, unknown>>;
  /** Creative formats seeded via comply_test_controller.seed_creative_format.
   * Replaces the static format catalog for list_creative_formats when non-empty,
   * giving storyboards a deterministic, size-controlled result set for
   * pagination-integrity assertions. Keyed by the format's id string. */
  seededCreativeFormats: Map<string, Record<string, unknown>>;
  /** Measurement vendor catalogs seeded via comply_test_controller.seed_measurement_catalog.
   * Keyed by `(vendor.domain, vendor.brand_id)` so vendor_metric optimization
   * storyboards can distinguish product/reporting preconditions from the
   * external measurement.metrics[] discovery precondition. */
  seededMeasurementCatalogs: Map<string, SeededMeasurementCatalog>;
  /** Audit observations recorded while processing sandbox creative submissions.
   * Keyed by creative_id so conformance storyboards can assert non-blocking
   * provenance observations without exposing the seller's internal audit log
   * through public sync_creatives responses. */
  provenanceAuditObservations: Map<string, unknown[]>;
  /** Single-shot directive registered via comply_test_controller.force_create_media_buy_arm.
   * Consumed by the next create_media_buy call from this session and cleared. A second
   * force_create_media_buy_arm before consumption overwrites the directive. Buyer-side
   * idempotency_key replay still wins — the seller's request idempotency cache replays
   * the cached response without re-evaluating against an empty directive slot.
   *
   * Only `arm: 'submitted'` is modeled today. `arm: 'input-required'` is reserved in
   * the spec but cannot be expressed on a conformant create-media-buy response — there
   * is no INPUT_REQUIRED value in the canonical error-code enum (it's a task-status)
   * and the response schema has no fourth oneOf branch for an input-required envelope.
   * The controller rejects that arm with INVALID_PARAMS until the spec resolves it. */
  forcedCreateMediaBuyArm?: {
    arm: 'submitted';
    taskId: string;
    message?: string;
  };
  /** Single-shot directive registered via comply_test_controller.force_media_buy_confirmation
   * `hold`. Consumed by the next create_media_buy from this sandbox account that creates a
   * media buy, which then returns synchronous success with `confirmed_at: null` (a
   * provisional buy held for seller review). A second `hold` before consumption is a no-op. */
  forcedMediaBuyHold?: boolean;
  /** Single-shot submitted response for the next brief-mode get_signals call. */
  forcedGetSignalsArm?: {
    arm: 'submitted';
    taskId: string;
    message?: string;
  };
  /** Single-shot submitted response for the next brief-mode get_products call. */
  forcedGetProductsArm?: {
    arm: 'submitted';
    taskId: string;
    message?: string;
  };
  /** Single-shot rejected response for the principal's next brief/refine request. */
  forcedGetProductsRejections: Map<string, {
    reason: string;
    suggestions?: string[];
  }>;
  /** Single-shot stale-cache directive registered by
   * comply_test_controller.force_upstream_unavailable. Consumed by the next
   * matching read tool so follow-up healthy reads do not emit STALE_RESPONSE. */
  forcedUpstreamUnavailable?: {
    tool: string;
    upstreamName?: string;
    cacheAgeSeconds?: number;
    createdAt: string;
  };
}

export interface SessionState {
  /** Caller-scoped agent-level capability-change subscribers. Values retain
   * write-only credentials; read responses redact them. */
  agentNotificationConfigs: Map<string, Record<string, unknown>>;
  /** Caller-scoped principal documents (reporting destinations, declarations)
   * keyed by the stable caller key. See principal.ts. */
  principalConfigurations: Map<string, Record<string, unknown>>;
  mediaBuys: Map<string, MediaBuyState>;
  creatives: Map<string, CreativeState>;
  signalActivations: Map<string, SignalActivationState>;
  governancePlans: Map<string, GovernancePlanState>;
  governanceChecks: Map<string, GovernanceCheckState>;
  governanceOutcomes: Map<string, GovernanceOutcomeState>;
  governanceAdjustments: Map<string, GovernanceAdjustmentState>;
  propertyLists: Map<string, PropertyListState>;
  /** Buyer property lists this seller fetched for targeting, keyed by
   * agent_url, list_id, and a fingerprint of the supplied credential. Entries
   * are reused only until their `cache_valid_until`. */
  propertyListCache: Map<string, PropertyListCacheEntry>;
  collectionLists: Map<string, CollectionListState>;
  contentStandards: Map<string, ContentStandardsState>;
  rightsGrants: Map<string, RightsGrantState>;
  /** Proposal-specific pricing options created by successful refine asks.
   * Keyed by product_id + pricing_option_id and overlaid onto the deterministic
   * catalog on later get_products/create_media_buy requests. */
  negotiatedPricingOptions: Map<string, {
    productId: string;
    option: Product['pricing_options'][number];
  }>;
  /** Request-scoped configured offers minted by targeting-aware discovery.
   * Kept resolvable for their advertised lifetime and for downstream direct
   * purchase, creative validation, and delivery flows in the same account. */
  configuredProducts: Map<string, Product>;
  /** Concrete discovery targeting bound to each configured product ID. */
  configuredProductTargeting: Map<string, Record<string, unknown>>;
  /** Trusted ownership used to recover a configured offer across SDK account
   * projection boundaries without exposing or globally trusting its opaque ID. */
  configuredProductOwners: Map<string, { principal: string; accountScope: string }>;
  /** Durable proposal-successor receipts kept outside immutable proposal
   * snapshots. Finalization uses this to recover an exact idempotent retry
   * after domain state was flushed but before the idempotency receipt was
   * published. */
  proposalLifecycleLinks: Map<string, {
    operation: 'finalize';
    idempotencyKey: string;
    successorProposalId: string;
  }>;
  /** Canonical proposal snapshots consumed by the SDK negotiation engine.
   * Sources are immutable; only the compare-and-swap version and active hold
   * metadata advance when a successor batch commits. */
  proposalRefinementRecords: Map<string, {
    proposal: CanonicalProposal;
    version: number;
    /** Trusted SDK-resolved account that originated this proposal. */
    ownerAccountId?: string;
    activeHold?: { proposal_id: string; expires_at: string };
    declined?: { declined_at: string; reason?: string; detail?: string };
    accepted?: { accepted_at: string; media_buy_id: string; media_buy_revision: number };
  }>;
  usageRecords: UsageRecord[];
  /** Maps build_variant_id → the FormatID target used to produce it.
   * Populated when build_creative returns a build_variant_id so that a
   * subsequent refine_from_build_variant_id request can inherit the parent
   * leaf's format target rather than falling back to the audio_vo default. */
  buildVariantTargets: Map<string, FormatID>;
  /** Billing and governance metadata inherited by refinements. A refinement
   * omits transformer_id by schema, so the parent variant is the only trusted
   * source for deciding whether the next render is a governed paid action. */
  buildVariantGovernance: Map<string, {
    transformerId: string;
    account?: AccountRef;
    unitPrice: number;
    currency: string;
  }>;
  /** Data set by comply_test_controller. Persisted so scenarios survive the
   * serialize/deserialize round trip that every request does, even in the
   * single-request case with the InMemoryStateStore. */
  complyExtensions: ComplyExtensions;
  lastGetProductsContext?: {
    /** Immutable snapshots for products referenced by persisted proposals.
     * Ordinary catalog discovery is re-derived instead of persisted. */
    products?: Product[];
    proposals?: Proposal[];
  };
  createdAt: Date;
  lastAccessedAt: Date;
}

export interface CollectionListState {
  list_id: string;
  name: string;
  description?: string;
  base_collections?: unknown[];
  filters?: Record<string, unknown>;
  brand?: { domain: string };
  account?: AccountRef;
  /** Stored target only. Delivery must use createTrainingWebhookFetch so the
   * address is revalidated and pinned at connection time. */
  webhook_url?: string;
  collection_count: number;
  created_at: string;
  updated_at: string;
}

export interface SignalActivationState {
  signalAgentSegmentId: string;
  destinationType: 'platform' | 'agent';
  destinationId: string;
  account?: string;
  pricingOptionId?: string;
  governanceContext?: string;
  isLive: boolean;
  activatedAt: string;
}

/** MCP tool args arrive as untyped JSON. Handlers cast to specific request types internally. */
export interface ToolArgs { account?: AccountRef; brand?: BrandRef }

export interface AccountRef {
  account_id?: string;
  brand?: { domain: string; brand_id?: string; countries?: string[] };
  operator?: string;
  operator_unit?: OperatorUnit;
  currency?: string;
  timezone?: string;
  sandbox?: boolean;
}

export interface OperatorUnit {
  id: string;
  name?: string;
}

export interface BrandRef {
  domain: string;
  countries?: string[];
  name?: string;
}

export interface MediaBuyHistoryEntry {
  revision: number;
  timestamp: string;
  actor: string;
  action: string;
  summary: string;
  packageId?: string;
}

export interface MediaBuyAvailableActionState {
  task?: 'control_media_buy' | 'refine_proposals' | 'sync_creatives';
  action: string;
  mode: 'self_serve' | 'conditional_self_serve' | 'seller_managed' | 'requires_approval';
  sla?: {
    response_max?: string;
    completion_max?: string;
  };
  change_term_id?: string;
  terms_ref?: string;
  /** Package-scoped actions list the exact eligible packages; omission means
   * every relevant package. Root actions never carry this field. */
  applicable_package_ids?: string[];
}

export interface MediaBuyProductAllowedActionState {
  action: string;
  modes: MediaBuyAvailableActionState['mode'][];
  allowed_statuses?: string[];
  sla?: {
    response_max?: string;
    completion_max?: string;
  };
  constraints?: Record<string, unknown>;
  terms_ref?: string;
}

export interface MediaBuyState {
  mediaBuyId: string;
  /** Human-readable trafficking label; not identity or commercial terms. */
  name?: string;
  accountRef: AccountRef;
  brandRef?: BrandRef;
  status: string;
  currency: string;
  /** Seller-authoritative hard lifetime cap; falls back to package sum for legacy fixtures. */
  totalBudget?: number;
  /** Immutable compact proposal snapshot currently governing this buy. */
  acceptedProposal?: CanonicalProposal;
  /** Hard aggregate daily spend ceiling shared by all packages. */
  dailyBudgetCap?: number;
  /** Root MediaBuy frequency cap: one max-impression counter shared across
   * every participating package. Package targeting_overlay caps remain
   * independent counters. Never clamped; absent means uncapped. */
  frequencyCap?: Record<string, unknown>;
  /** Buyer-selected IANA timezone for aggregate and package cap days. */
  budgetCapTimezone?: string;
  budgetAllocation?: Record<string, unknown>;
  aggregatePacing?: string;
  aggregateBidding?: Record<string, unknown>;
  invoiceRecipient?: Record<string, unknown>;
  reportingWebhook?: Record<string, unknown>;
  packages: PackageState[];
  /** Offering applicability frozen from the accepted product/package terms. */
  reportingOfferingIdsByPackage?: Record<string, string[]>;
  productAllowedActions?: MediaBuyProductAllowedActionState[];
  availableActions?: MediaBuyAvailableActionState[];
  /** Stable execution identities assigned by purchase position. */
  purchaseBindings?: Array<{
    purchase_index: number;
    product_id: string;
    package_id: string;
  }>;
  startTime: string;
  endTime: string;
  revision: number;
  /** Seller commitment timestamp; `null` while the buy is a provisional buy
   * held for seller review (set once by force_media_buy_confirmation confirm). */
  confirmedAt: string | null;
  canceledAt?: string;
  canceledBy?: string;
  cancellationReason?: string;
  creativeDeadline?: string;
  governanceContext?: string;
  context?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  history: MediaBuyHistoryEntry[];
  /** Durable idempotency receipts for seller-managed task execution. Written
   * in the same session CAS as the media-buy mutation so a worker can recover
   * after mutation but before recording its outbox outcome. */
  sellerManagedControlReceipts?: Array<{
    taskId: string;
    expectedRevision: number;
    actions: string[];
    result: Record<string, unknown>;
  }>;
  /** Set by comply_test_controller after a forced status write so repeated
   * reads preserve the requested harness state even when creative readiness
   * would normally derive pending_creatives. Never set by production paths. */
  complyControllerForced?: boolean;
  /** Open impairments — upstream dependency state changes affecting at least one
   * package on this buy. health derives from impairments.length: empty → 'ok',
   * non-empty → 'impaired'. Sellers add entries when a referenced resource
   * (creative, audience, event_source, …) transitions offline; remove when the
   * resource recovers or stops being a dependency (e.g., assignment swap). */
  impairments?: Impairment[];
}

export interface Impairment {
  impairmentId: string;
  resourceType: 'audience' | 'creative' | 'catalog_item' | 'event_source' | 'property';
  resourceId: string;
  packageIds: string[];
  transition: { from?: string; to: string };
  reasonCode: string;
  reason?: string;
  observedAt: string;
  remediation?: string;
}

export interface PackageState {
  packageId: string;
  productId: string;
  /** Last concrete allocation used for deterministic delivery simulation. */
  budget: number;
  /** A seller-optimized update removed this package's hard cap while the
   * media-buy total remains the authoritative spend ceiling. */
  budgetCapRemoved?: boolean;
  dailyBudgetCap?: number;
  minSpendTarget?: number;
  pricingOptionId: string;
  bidPrice?: number;
  impressions?: number;
  pacing?: string;
  bidding?: Record<string, unknown>;
  catalogIds?: string[];
  measurementTerms?: Record<string, unknown>;
  performanceStandards?: Array<Record<string, unknown>>;
  audienceEvidenceRequirements?: Record<string, unknown>;
  audienceEvidencePins?: Array<Record<string, unknown>>;
  agencyEstimateNumber?: string;
  ext?: Record<string, unknown>;
  paused: boolean;
  canceled?: boolean;
  canceledAt?: string;
  canceledBy?: string;
  cancellationReason?: string;
  /** When the package was added to an already-confirmed buy (get_media_buys
   * `added_at`, experimental 3.3 reporting subscriptions). Absent for packages
   * that were part of the buy when it was confirmed. */
  addedAt?: string;
  startTime: string;
  endTime: string;
  formatIds?: FormatID[];
  /** Resolved winning legacy selector for legacy-only compatibility records.
   * Kept separate from formatIds, which is the caller's informational echo. */
  selectedLegacyFormatIds?: FormatID[];
  formatOptionRefs?: unknown[];
  formatKind?: string;
  params?: Record<string, unknown>;
  /** Canonical package-time creative requirements captured from the selected
   * product declarations. This remains stable even when the live product
   * catalog changes; formats_pending is derived from it at read time. */
  formatsToProvide?: Array<Record<string, unknown>>;
  creativeAssignments: string[];
  /** Complete legacy trafficking rows retained for lossless create/update
   * readback. Delivery simulation still indexes the creative IDs separately. */
  creativeAssignmentDetails?: Array<Record<string, unknown>>;
  targeting?: PackageTargeting;
  /** Exact execution details for demographic targeting accepted on this
   * package. Kept alongside the effective targeting so create/update/read
   * surfaces cannot drift after a configured product is selected. */
  targetingResolution?: Record<string, unknown>;
  /** Effective inventory after buyer property lists, recomputed whenever
   * the package's targeting is created or replaced. */
  propertyListApplication?: PackagePropertyApplication;
  context?: Record<string, unknown>;
  legacyOmitProductId?: boolean;
  /** Buyer-declared optimization goals carried through from create_media_buy.
   *  Persisted opaquely so delivery handlers can gate metric emission on
   *  what the buyer actually requested (e.g., surface reach + frequency when
   *  a reach goal was requested or a frequency cap is enforced). */
  optimizationGoals?: Array<Record<string, unknown>>;
  /** Frequency-cap eligibility snapshot taken from the selected product when
   * the package was created. Read surfaces derive update_frequency_caps and
   * update_media_buy_frequency_cap availability from it without needing the
   * (possibly fixture-scoped) product catalog. */
  frequencyCapEligibility?: PackageFrequencyCapEligibility;
  /** Seller-stamped reporting contract captured when the package is confirmed. */
  committedMetrics?: Array<{
    scope: 'standard' | 'vendor';
    metric_id: string;
    vendor?: { domain: string; brand_id?: string };
    qualifier?: Record<string, unknown>;
    committed_at: string;
  }>;
}

export interface PackageFrequencyCapEligibility {
  /** The product can change this package's own cap after creation (legacy
   * `frequency_cap: true`, omitted `mutable_fields`, or a non-empty list). */
  packageMutable: boolean;
  /** The product participates in a shared MediaBuy counter. */
  mediaBuyParticipant: boolean;
  /** The product's implementation can change the root cap after creation. */
  mediaBuyMutable: boolean;
}

export interface ListReference {
  agent_url: string;
  list_id: string;
  auth_token?: string;
}

/** A buyer property list as the seller resolved it from the list agent. */
export interface PropertyListCacheEntry {
  identifiers: Array<{ type: string; value: string }>;
  /** When the list agent resolved the snapshot (copied from its response). */
  resolvedAt: string;
  /** Re-fetch at or after this instant. */
  cacheValidUntil: string;
}

/** Seller-computed result of applying buyer property lists to one package. */
export interface PackagePropertyApplication {
  /** Product properties that remain eligible after every list. */
  effectiveProperties: Array<{ publisher_domain: string; property_id: string }>;
  /** One `inventory-list-application` receipt per effective list reference. */
  listApplications: Array<Record<string, unknown>>;
}

export interface PackageTargeting {
  property_list?: ListReference;
  property_list_exclude?: ListReference;
  collection_list?: ListReference;
  collection_list_exclude?: ListReference;
  audience_include?: string[];
  audience_exclude?: string[];
  [key: string]: unknown;
}

/** A single asset slot inside a creative manifest (e.g., headline, hero_image). */
export interface ManifestAsset {
  asset_type: string;
  content?: string;
  url?: string;
  width?: number;
  height?: number;
  [key: string]: unknown;
}

/** Creative manifest with format and named asset slots. */
export interface CreativeManifest {
  /** @deprecated AdCP 3.x compatibility path. */
  format_id?: FormatID;
  format_kind?: string;
  format_option_ref?: Record<string, unknown>;
  assets: Record<string, ManifestAsset | ManifestAsset[]>;
  component_assets?: Record<string, Record<string, ManifestAsset | ManifestAsset[]>>;
}

export interface CreativeState {
  creativeId: string;
  accountId?: string;
  accountRef?: AccountRef;
  /** Internal marker for sandbox fixtures injected by comply_test_controller. */
  controllerSeeded?: boolean;
  /** @deprecated Present only for creatives received through the AdCP 3.x compatibility facade. */
  formatId?: FormatID;
  formatKind?: string;
  formatOptionRef?: Record<string, unknown>;
  assets?: Record<string, ManifestAsset | ManifestAsset[]>;
  componentAssets?: Record<string, Record<string, ManifestAsset | ManifestAsset[]>>;
  localization?: Record<string, unknown>;
  name?: string;
  status: string;
  syncedAt: string;
  manifest?: CreativeManifest;
  pricingOptionId?: string;
  purge?: {
    kind: 'soft';
    at: string;
    reasonCode: string;
  };
  webhookActivity?: CreativeWebhookActivityRecord[];
  /** Live creative update accepted in staged mode and not yet promoted. The
   * fields above describe the version that serves until promotion. */
  stagedUpdate?: StagedCreativeUpdate;
}

export interface CreativeWebhookActivityRecord {
  idempotency_key: string;
  subscriber_id: string;
  fired_at: string;
  completed_at: string;
  notification_type: 'creative.status_changed' | 'creative.purged' | 'creative.staged_update_changed';
  attempt: number;
  status: 'success' | 'failed';
  url: string;
  http_status_code?: number;
  response_time_ms?: number;
  payload_size_bytes?: number;
  error_message?: string | null;
}

export interface UsageRecord {
  account: AccountRef;
  mediaBuyId?: string;
  creativeId?: string;
  signalAgentSegmentId?: string;
  pricingOptionId?: string;
  impressions?: number;
  mediaSpend?: number;
  conversions?: number;
  conversionValue?: number;
  commissionableValue?: number;
  vendorCost: number;
  currency: string;
  final?: boolean;
  finalizedAt?: string;
  measurementWindow?: string;
  reportedAt: string;
}

// ── Governance types ────────────────────────────────────────────

export interface GovernanceDelegation {
  agentUrl: string;
  authority: string;
  budgetLimit?: { amount: number; currency: string };
  markets?: string[];
  expiresAt?: string;
}

/** One `budget.periods[]` entry: a half-open `[start, end)` window with its own amount. */
export interface GovernanceBudgetPeriod {
  budgetPeriodId: string;
  start: string;
  end: string;
  amount: number;
}

/** Resolved flight of a dated governed action, as half-open `[start, end)`. */
export interface GovernanceActionFlight {
  start: string;
  end: string;
}

export interface GovernancePlanState {
  planId: string;
  /** Authenticated buyer agent that synchronized and owns this plan. */
  ownerAgentUrl: string;
  version: number;
  status: 'active' | 'suspended' | 'completed';
  brand: BrandReference;
  objectives: string;
  budget: {
    total: number;
    currency: string;
    reallocationThreshold: number;
    reallocationUnlimited: boolean;
    accountingMode: 'gross_commitment' | 'verified_net_cost';
    perSellerMaxPct?: number;
    allocations?: Record<string, { amount?: number; maxPct?: number }>;
    /** Time partition of the budget, sorted by start. Absent when the plan has no periods. */
    periods?: GovernanceBudgetPeriod[];
  };
  humanReviewRequired: boolean;
  humanReviewAutoFlippedBy: string[];
  humanOverride?: { reason: string; approver: string; approvedAt: string };
  policyCategories?: string[];
  revisionHistory: Array<{
    version: number;
    syncedAt: string;
    humanReviewRequired: boolean;
    humanReviewAutoFlippedBy: string[];
    humanOverride?: { reason: string; approver: string; approvedAt: string };
    mode: GovernancePlanState['mode'];
    reallocationThreshold: number;
    reallocationUnlimited: boolean;
    accountingMode: 'gross_commitment' | 'verified_net_cost';
    policyCategories?: string[];
    policyIds?: string[];
    /**
     * The wire-shaped plan as-supplied at this revision. Retained so a token
     * signed against an earlier `plan_hash` can still be verified by an
     * auditor after a subsequent `sync_plans` mutated state — delivers the
     * "forever binding" property per governance spec §"Governance-agent
     * obligations".
     */
    planAsSupplied: Record<string, unknown>;
  }>;
  channels?: {
    required?: string[];
    allowed?: string[];
    mixTargets?: Record<string, { min_pct?: number; max_pct?: number }>;
  };
  flight: { start: string; end: string };
  countries?: string[];
  regions?: string[];
  delegations?: GovernanceDelegation[];
  approvedSellers?: string[] | null;
  policyIds?: string[];
  customPolicies?: Array<{
    policy_id?: string;
    policy: string;
    description?: string;
    enforcement?: 'must' | 'should' | 'may';
    requires_human_review?: boolean;
  }>;
  mode: 'enforce' | 'advisory' | 'audit';
  committedBudget: number;
  committedByType?: Record<string, number>;
  syncedAt: string;
  /**
   * Verbatim wire-shaped plan as supplied on the most recent `sync_plans`
   * call. The `plan_hash` claim emitted in `governance_context` is computed
   * over this exact value so the hash matches what the buyer can recompute
   * from its own `sync_plans` request. Spec: governance/specification.mdx
   * §"Plan binding and audit".
   */
  planAsSupplied: Record<string, unknown>;
}

export interface GovernanceCheckState {
  checkId: string;
  planId: string;
  /** Authenticated owner component of the canonical (owner, plan_id) identity. */
  planOwnerAgentUrl?: string;
  /** Opaque JWS sub claim; never a plan identifier. */
  governanceBindingId?: string;
  governanceContext?: string;
  consultationContext?: string;
  consultationAttempts?: number;
  /** Authenticated principal that owns a conditions negotiation. */
  consultationPrincipal?: string;
  /** Target service fixed for the lifetime of a conditions negotiation. */
  consultationAudience?: string;
  /** Service audience authorized for this governed action. */
  targetAudience?: string;
  binding: 'proposed' | 'committed';
  status: 'approved' | 'denied' | 'conditions';
  caller: string;
  tool?: string;
  /** JCS/SHA-256 binding of the task payload authorized by the intent. */
  authorizedPayloadHash?: string;
  /** Canonical proposal snapshot inspected for an accept_proposal intent. */
  authorizedProposalId?: string;
  authorizedProposalTermsDigest?: string;
  purchaseType?: string;
  /** Budget approved from the governance agent's own evaluated input. */
  authorizedBudget?: number;
  authorizedCurrency?: string;
  /**
   * Currency the governed action itself stated, when it differs from the plan's.
   * The spend-approval aggregate counts the commit in this currency.
   */
  statedCurrency?: string;
  /** Flight the approved action was evaluated against; recorded on the ledger at settlement. */
  authorizedFlight?: GovernanceActionFlight;
  /** Budget period derived for this check; echoed as `budget_period_id`. */
  budgetPeriodId?: string;
  /** media_buy_id this check was bound to (modification payload or planned_delivery). */
  mediaBuyId?: string;
  phase?: string;
  findings: GovernanceFinding[];
  conditions?: GovernanceCondition[];
  explanation: string;
  mode: string;
  categoriesEvaluated: string[];
  policiesEvaluated: string[];
  timestamp: string;
  expiresAt?: string;
  deliveryStatement?: {
    statementId: string;
    statementDigest: string;
    sequence: number;
    issuedAt: string;
    sellerReference: string;
    cumulativeSpend: number;
    currency: string;
    reportingPeriod: { start: string; end: string };
    canonicalPayload: {
      seller_reference: string;
      delivery_metrics: Record<string, unknown>;
    };
  };
}

export interface GovernanceFinding {
  categoryId: string;
  severity: string;
  explanation: string;
  policyId?: string;
  confidence?: number;
  details?: {
    field?: string;
    expected?: unknown;
    actual?: unknown;
    seller_stated?: unknown;
    buyer_observed?: unknown;
  };
  /**
   * Structured details for the audit entry only. Never sent in a check response:
   * a delegated agent reads that, and these can describe the owner's other plans.
   */
  auditDetails?: Record<string, unknown>;
}

export interface GovernanceCondition {
  field: string;
  requiredValue?: unknown;
  reason: string;
}

export interface GovernanceOutcomeState {
  outcomeId: string;
  planId: string;
  /** Authenticated owner component of the canonical (owner, plan_id) identity. */
  planOwnerAgentUrl?: string;
  checkId?: string;
  /** Stable action identity shared by intent and execution checks. */
  governanceBindingId?: string;
  governanceContext?: string;
  purchaseType?: string;
  sellerReference?: string;
  outcomeType: 'completed' | 'failed' | 'delivery';
  committedBudget: number;
  /** Currency of `committedBudget`, for the spend-approval aggregate. */
  committedCurrency?: string;
  /** Flight of the settled action; places its commitment in a budget period. */
  flight?: GovernanceActionFlight;
  /** media_buy_id the settled action was bound to, when a check carried one. */
  mediaBuyId?: string;
  /** Caller-reported amount retained for reconciliation, never ledger authority. */
  reportedCommittedBudget?: number;
  idempotencyKey?: string;
  /** Authenticated buyer-side caller that owns this report/replay key. */
  reporterCaller?: string;
  requestPayloadHash?: string;
  /** Exact successful response returned for idempotent replay. */
  response?: Record<string, unknown>;
  /** Buyer-attributed delivery observation retained independently of seller evidence. */
  delivery?: Record<string, unknown>;
  /**
   * Bounded, untrusted copy of a failed seller interaction as reported by the
   * buyer. Audit evidence only: never authorization input, seller attestation,
   * or privileged prompt material.
   */
  reportedError?: Record<string, unknown>;
  deliveryReconciliationStatus?: 'consistent' | 'measurement_variance' | 'disputed' | 'unmatched' | 'closed_unresolved';
  /** Operational governance-window state; closure is not a billing settlement. */
  deliveryPeriodState?: 'open' | 'closed';
  findings: GovernanceFinding[];
  timestamp: string;
}

export type GovernanceAdjustmentType = 'decommitment' | 'refund' | 'credit' | 'makegood';

export interface GovernanceAdjustmentState {
  adjustmentId: string;
  planId: string;
  planOwnerAgentUrl: string;
  outcomeId: string;
  governanceBindingId?: string;
  governanceContext?: string;
  purchaseType: string;
  sellerReference: string;
  sellerAdjustmentId: string;
  adjustmentType: GovernanceAdjustmentType;
  amount: number;
  currency: string;
  headroomRestored: number;
  verifiedAmount: number;
  verificationState: 'reported' | 'verified' | 'disputed';
  evidence: {
    evidenceId: string;
    evidenceType: 'decommitment_agreement' | 'refund_settlement' | 'credit_note' | 'makegood_agreement';
    digest: string;
    issuedAt: string;
  };
  reason: string;
  effectiveAt: string;
  idempotencyKey: string;
  reporterSeller: string;
  requestPayloadHash: string;
  response: Record<string, unknown>;
  reviewIdempotencyKey?: string;
  reviewPayloadHash?: string;
  reviewResponse?: Record<string, unknown>;
  reviewerBuyer?: string;
  reviewReason?: string;
  reviewedAt?: string;
  timestamp: string;
}

// ── Property governance types ─────────────────────────────────────

export interface PropertyListState {
  listId: string;
  name: string;
  description?: string;
  listType?: string;
  account?: AccountRef;
  baseProperties: unknown[];
  filters?: unknown;
  brand?: unknown;
  /** Stored target only. Delivery must use createTrainingWebhookFetch so the
   * address is revalidated and pinned at connection time. */
  webhookUrl?: string;
  cacheDurationHours: number;
  propertyCount: number;
  /** SHA-256 hex of the list's reference token
   * (property-list-reference-credentials.ts). create_property_list returns
   * the raw token once; it is never stored. Lists stored before this field
   * carry a raw `authToken` instead, which never authenticated and is ignored. */
  authTokenHash?: string;
  createdAt: string;
  updatedAt: string;
}

// ── Content standards types ───────────────────────────────────────

export interface ContentStandardsState {
  standardsId: string;
  scope: {
    countriesAll?: string[];
    channelsAny?: string[];
    languagesAny?: string[];
    description?: string;
  };
  policy: string;
  calibrationExemplars?: { pass?: unknown[]; fail?: unknown[] };
  createdAt: string;
  updatedAt: string;
}
