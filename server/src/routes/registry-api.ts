import { PreparedFixturesDeniedError } from '@adcp/sdk/testing';
import { getCachedComplianceStoryboardById } from "../compliance/storyboard-cache.js";
import { withHostedReportingBudget, runCatalogReportingStoryboardStep as runStoryboardStep } from '../compliance/catalog-reporting-runner.js';
import { supplyPathSnapshotEvidence } from '../services/supply-path-snapshot.js';
import { refreshBrandFromOrigin, BRAND_REFRESH_COOLDOWN_MS } from '../services/brand-refresh.js';
import { AgentService } from "../agent-service.js";
import type { SupplyPathInput } from '../services/supply-path-contract.js';
import { domain as supplyPathDomain, agentIdentity as supplyPathAgentIdentity } from '../services/supply-path-input.js';
import { declaredSpecialismsNotApplicableForTarget } from '../compliance/forward-introduced-specialisms.js';
import { isAuthoritativeComplianceRun, isCoverageIncomplete } from '../compliance/run-publication.js';
import {
  isAuthRefusedAnonymousRun,
  NEEDS_CREDENTIALS_HEADLINE,
  notGradedReasonForRun,
  type NotGradedReason,
} from '../compliance/auth-refusal.js';
import { withStoryboardSkipDetails } from '../compliance/storyboard-skip-details.js';
import {
  HEARTBEAT_TIMEOUT_STREAK_WINDOW,
  parseStoryboardCoverage,
  projectHeartbeatTimeout,
  type HeartbeatTimeoutState,
} from '../compliance/heartbeat-timeout.js';
/**
 * Public Registry API routes.
 *
 * Extracted from http.ts. Every route is registered with both Express
 * and the OpenAPI registry so the spec can never drift from the code.
 */

import { Router } from "express";
import { once } from "node:events";
import type { Request, RequestHandler, Response } from "express";
import { z } from "zod";
import escapeHtml from "escape-html";
import {
  findOwnedAgentVisibility,
  findOwnerOrgForUser,
  isOrgOwnerOfAgent,
  canManageAgentForOrg,
  resolveOwnerOrgForUser,
} from "../services/agent-ownership.js";
import {
  AdCPClient,
  SingleAgentClient,
  exchangeClientCredentials,
  ClientCredentialsExchangeError,
  UnsupportedBuyingModeError,
  AccountRequiredError,
} from "@adcp/sdk";
import { getFirstStepPreview, testCapabilityDiscovery, loadComplianceIndex, listAllComplianceStoryboards } from "@adcp/sdk/testing";
import type { AgentType, AgentWithStats } from "../types.js";
import { isValidAgentType } from "../types.js";
import { MemberDatabase } from "../db/member-db.js";
import { query, withDatabaseDeadline } from "../db/client.js";
import { resolvePrimaryOrganization } from "../db/users-db.js";
import * as manifestRefsDb from "../db/manifest-refs-db.js";
import { isUuid } from "../utils/uuid.js";
import { isRegistryDomain } from "../services/registry-domain.js";
import { AsyncSemaphore, SemaphoreOverloadedError } from "../utils/async-semaphore.js";
import { annotateLogoBackgrounds } from "../services/logo-background.js";
import { DEFAULT_LOGO_RENDITION_WIDTH, LOGO_RENDITION_WIDTHS } from "../services/logo-rendition.js";
import { bulkResolveRateLimiter, brandBulkDomainRateLimiter, brandCreationRateLimiter, brandRefreshRateLimiter, capabilityProbeRateLimiter, storyboardEvalRateLimiter, storyboardStepRateLimiter, agentReadRateLimiter, registryPublisherRateLimiter, registryReadRateLimiter } from "../middleware/rate-limit.js";
import { compareAdcpVersions, listStoryboards, getStoryboard, getTestKitForStoryboard } from "../services/storyboards.js";
import {
  hostedComplianceTarget,
  hostedComplianceOptions,
  SupersededComplianceTargetError,
  HOSTED_EXTENDED_COMPLIANCE_TIMEOUT_MS,
  HOSTED_COMPLIANCE_OVERRUN_MS,
  hostedAuthProbeTaskForProfile,
  withHostedStoryboardRunOptions,
  withHostedTestOptions,
  selectCanonicalHostedComplianceTargetForProfile,
  badgeEligibleVersionsForGradedTarget,
} from "../services/hosted-compliance-version.js";
import {
  comply,
  complianceResultToDbInput,
  redactForDiagnostics,
  isNonExecutableCoverageGapScenario,
  classifyCapabilityResolutionError,
  resolveHostedStoryboardsForCapabilities,
  presentCapabilityResolutionError,
  computeSpecialismStatus,
  derivePublicComplianceEligibility,
  ELIGIBILITY_CRITERIA_VERSION,
  badgeEligibleVersionsForTargetSelection,
  hasTrustworthyComplianceTarget,
  recordAdcp3_0OnlyGradeProvenance,
  selectComplianceTargetForAgent,
  selectComplianceTargetForAgentSelection,
  hostedCapabilityDiscoveryOptions,
  selectedComplianceTargetMatchesObservedProfile,
  UNRESOLVED_COMPLIANCE_TARGET_MESSAGE,
} from "../addie/services/compliance-testing.js";
import { getLatestVerificationProfileAssessment } from "../db/verification-profile-shadow-db.js";
import {
  sandboxProfileAssessmentReasons,
  VERIFICATION_PROFILE_SHADOW_POLICY_VERSION,
} from "../services/verification-profile-shadow.js";
import { getPublicJwks } from "../services/verification-token.js";
import { renderBadgeSvg, VALID_BADGE_ROLES } from "../services/badge-svg.js";
import { revokeUnsupportedPublicBadges, runBadgeFanOut } from "../services/badge-issuance.js";
import { deriveVerificationProfileRoleAssessments } from "../services/verification-profile-assessment.js";
import {
  getGradingProfileRollout,
  getEffectiveGradingDecision,
  getPublicSelectedGradingStatuses,
  completeGradingProfileProjectionJob,
  getRoleProfileComparisons,
  planGradingProfilePublicEffect,
  selectGradingProfile,
  GradingProfileConflictError,
} from "../db/verification-profile-db.js";
import { notifyVerificationChange } from "../notifications/compliance.js";
import { resolveOwnerMembership, tierLabel, type OwnerMembership } from "../services/membership-tiers.js";
import { inferDiagnosticAgentType } from "../lib/diagnostic-agent-type-inference.js";
import { hasA2AAgentCard } from "../lib/a2a-agent-card.js";
import { isSupportedBadgeVersion, isValidAdcpVersionShape } from "../services/adcp-taxonomy.js";
import { buildAaoVerificationBlock } from "../services/aao-verification-enrichment.js";
import { PUBLIC_TEST_AGENT } from "../config/test-agent.js";
import * as policiesDb from "../db/policies-db.js";
import { createLogger } from "../logger.js";
import { captureEvent } from "../utils/posthog.js";
import { validateCrawlDomain, validateExternalUrl } from "../utils/url-security.js";
import {
  brandResolveCacheControl,
  type BrandResolutionOutcome,
} from "../services/brand-resolution-cache-policy.js";
import { verifySupplyPath } from "../services/supply-path-verifier.js";

import { fetchHostInventoryPartnerDomains } from '../services/supply-path-evidence.js';

import {
  projectPublicComplianceNotices,
  type PublicComplianceNotice,
} from "./public-compliance-notices.js";
import {
  registry,
  ResolvedBrandSchema,
  ResolvedPropertySchema,
  BrandRegistryItemSchema,
  PropertyRegistryItemSchema,
  FederatedAgentWithDetailsSchema,
  FederatedPublisherSchema,
  DomainLookupResultSchema,
  ValidationResultSchema,
  PublisherPropertySelectorSchema,
  PropertyIdentifierSchema,
  ErrorSchema,
  FindCompanyResultSchema,
  BrandActivitySchema,
  PropertyActivitySchema,
  PolicySchema,
  PolicySummarySchema,
  PolicyHistorySchema,
  OperatorLookupResultSchema,
  PublisherLookupResultSchema,
  AgentComplianceDetailSchema,
  AgentVerificationSchema,
  StoryboardStatusSchema,
  StoryboardSkippedStepSchema,
  StoryboardVerdictExplanationSchema,
  RegistryMetadataSchema,
  MonitoringSettingsSchema,
  ComplianceRunSchema,
  ComplianceRunProvenanceSchema,
  ComplianceStepDiagnosticSchema,
  OutboundRequestSchema,
  AgentAuthStatusSchema,
  CredentialSaveValidationErrorSchema,
  StoryboardSummarySchema,
  StoryboardDetailSchema,
  CreateAdagentsResponseSchema,
  CommunityMirrorPublishRequestSchema,
  CommunityMirrorListResponseSchema,
  CommunityMirrorGetResponseSchema,
  CommunityMirrorPublishResponseSchema,
  CommunityMirrorProposalSubmissionResponseSchema,
  CommunityMirrorProposalListResponseSchema,
  CommunityMirrorProposalGetResponseSchema,
  CommunityMirrorProposalReviewRequestSchema,
  CommunityMirrorProposalRejectRequestSchema,
  CommunityMirrorProposalApprovalResponseSchema,
  CommunityMirrorProposalDecisionResponseSchema,
  CommunityMirrorDeleteResponseSchema,
  CommunityMirrorPublishErrorSchema,
  AdagentsAuthorizedAgentSchema,
  RateLimitErrorSchema,
  BadgeRoleSchema,
} from "../schemas/registry.js";

import type { BrandManager } from "../brand-manager.js";
import { resolveBrandFromJson, type BrandDatabase } from "../db/brand-db.js";
import { selectBrandEntry } from "../services/brand-entry-selection.js";
import { canonicalizeBrandDomain } from "../services/identifier-normalization.js";
import type { PropertyDatabase } from "../db/property-db.js";
import { CatalogDatabase } from "../db/catalog-db.js";
import type { AdAgentsManager } from "../adagents-manager.js";
import type { HealthChecker } from "../health.js";
import type { CrawlerService } from "../crawler.js";
import { isPublisherCrawlQueueEnabled } from "../crawler.js";
import { sanitizeCreativeCapabilities, type CapabilityDiscovery } from "../capabilities.js";
import { aaoHostedBrandJsonUrl, aaoHostedAdagentsJsonUrl, expectedAdagentsJsonUrl } from "../config/aao.js";
import { canonicalTargetUri } from "@adcp/sdk/signing";
import { fetchBrandContext, fetchBrandData, isBrandfetchConfigured, ENRICHMENT_CACHE_MAX_AGE_MS } from "../services/brandfetch.js";
import { extractPublisherPropertiesFromBrandJson } from "../services/brand-json-properties.js";
import { syncHostedPropertyToFederatedIndex } from "../services/hosted-property-sync.js";
import { verifyHostedPropertyOrigin } from "../services/hosted-property-origin-verifier.js";
import { PropertyCheckService } from "../services/property-check.js";
import { PropertyCheckDatabase } from "../db/property-check-db.js";
import { BulkPropertyCheckService } from "../services/bulk-property-check.js";
import {
  ComplianceDatabase,
  type AgentComplianceStatus,
  type ComplianceRun,
  type LifecycleStage,
  type TrackSummaryEntry,
} from "../db/compliance-db.js";
import { VERIFICATION_MODES, isVerificationMode } from "../services/adcp-taxonomy.js";
import { AgentSnapshotDatabase } from "../db/agent-snapshot-db.js";
import { resolveUserAgentAuth } from "./helpers/resolve-user-agent-auth.js";
import {
  adaptAuthForSdk,
  authForSdkDiscoveryProbe,
  type SdkAuth,
} from "../services/sdk-auth-adapter.js";
import { parseOAuthClientCredentialsInput } from "./helpers/oauth-client-credentials-input.js";
import { isOAuthOwnerReauthorizationError, isOAuthRequiredErrorMessage } from "./helpers/oauth-error-detection.js";
import { AgentContextDatabase, validateAuthTokenChars } from "../db/agent-context-db.js";
import { normalizeBasicAuthForStorage } from "../utils/basic-auth-credentials.js";
import { sdkSafeFetch, withSdkSafeTransport } from "../utils/sdk-safe-fetch.js";
import { getRequestLog, getRequestCount, logOutboundRequest } from "../db/outbound-log-db.js";
import { enrichUserWithMembership } from "../utils/html-config.js";
import { classifyProbeError } from "../utils/probe-error.js";
import { isAuthenticatedUserAAOAdmin, type AAOAdminPrincipal } from "../addie/admin-status-lookup.js";
import { respondToAdminAuthorizationError } from "../auth/admin-authorization-response.js";
import { OrganizationDatabase, hasApiAccess, resolveMembershipTier } from "../db/organization-db.js";
import { resolveCallerOrgId, sendCallerOrganizationAuthError } from "./helpers/resolve-caller-org.js";
import { canonicalizeAgentUrl, PublisherDatabase } from "../db/publisher-db.js";
import { agentIdentityContainment } from "../db/agent-identity-match.js";
import { specExactAgentUrl } from "../db/registry-agent-url-key.js";
import { buildCreativeCapabilities } from "../creative-agent/task-handlers.js";
import {
  AuthorizationSnapshotDatabase,
  EvidenceValidationError,
  IncludeValidationError,
  parseEvidenceParam,
  parseIncludeParam,
} from "../db/authorization-snapshot-db.js";
import { createHash, randomUUID } from "crypto";
import { createGzip, constants as zlibConstants } from "zlib";
import {
  CrawlQueueCapacityError,
  CrawlRequestRateLimitError,
} from "../db/publisher-crawl-requests-db.js";
import {
  ComplianceRefreshQueueCapacityError,
  ComplianceRefreshInProgressError,
  ComplianceRefreshRateLimitError,
  type ClaimedComplianceRefreshRequest,
} from "../db/compliance-refresh-requests-db.js";
import { ComplianceRefreshQueue, type ComplianceRefreshExecutionLease } from "../services/compliance-refresh-queue.js";
import {
  captureComplianceRefreshAuthorization,
  createComplianceRefreshAuthorizationGuard,
  isComplianceRefreshAccessFailure,
  ComplianceRefreshAuthorizationError,
  isRefreshAdmin,
  isRefreshOwner,
  resolveRefreshOwnerOrg,
  runWithComplianceRefreshAuthorizationWatchdog,
} from "../services/compliance-refresh-authorization.js";
import {
  refreshAdmissionErrorDetails,
  type RefreshAdmissionStage,
} from "../services/compliance-refresh-diagnostics.js";
import { getSandboxBrand } from "../services/sandbox-brands.js";
import { decideEnrichmentPersistence } from "../services/enrichment-persistence-guard.js";
import { publicEditorName } from "./registry-revision-access.js";

const RegistryAdminAuthorizationUnavailableSchema = z.object({
  error: z.literal('admin_authorization_unavailable'),
  message: z.string(),
});

type PublisherBrandSummary = {
  name?: string;
  description?: string;
  logo_url?: string;
  colors?: string[];
  industries?: string[];
};

const BRAND_LOGO_URL_MAX_LENGTH = 2048;
const BRAND_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

function normalizeBrandLogoUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > BRAND_LOGO_URL_MAX_LENGTH) {
    return null;
  }

  // Reject markup-significant characters instead of relying on URL parsing to
  // percent-encode them. Branding is rendered on multiple public surfaces, so
  // keeping the stored value attribute-safe is useful defense in depth.
  if (["\"", "'", "<", ">", "`", "\\"].some(char => value.includes(char))) {
    return null;
  }

  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function isValidBrandColor(value: unknown): value is string {
  return typeof value === "string" && BRAND_COLOR_PATTERN.test(value);
}

type BrandManifestBrandingError = "invalid_brand_data" | "unsafe_logo" | "unsafe_color";

function validateBrandManifestBranding(
  domain: string,
  brandJson: Record<string, unknown>,
): BrandManifestBrandingError | null {
  try {
    const resolvedBrand = resolveBrandFromJson(domain, brandJson, false);
    if (resolvedBrand.logos?.some(logo => normalizeBrandLogoUrl(logo.url) === null)) {
      return "unsafe_logo";
    }
    if (resolvedBrand.brand_color !== undefined && !isValidBrandColor(resolvedBrand.brand_color)) {
      return "unsafe_color";
    }
    return null;
  } catch {
    return "invalid_brand_data";
  }
}

type PublisherFormatSummary = {
  format_option_id?: string;
  display_name: string;
  format_kind: string;
  sample_render_url?: string;
  params?: Record<string, unknown>;
  applies_to_property_ids?: string[];
  applies_to_property_tags?: string[];
  seller_preference?: string;
  experimental?: boolean;
};

type PublisherPlacementSummary = {
  placement_id: string;
  name: string;
  description?: string;
  property_ids?: string[];
  property_tags?: string[];
  collection_ids?: string[];
  channels?: string[];
  tags?: string[];
  format_options?: Array<{
    format_option_id?: string;
    format_kind: string;
    params?: Record<string, unknown>;
  }>;
  source: 'adagents_json' | 'community';
};

function recordOrNull(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function httpsUrlOrUndefined(value: unknown): string | undefined {
  const raw = stringOrUndefined(value);
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function stringArray(value: unknown, cap = 8): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, cap)
    : [];
}

function collectBrandColors(value: unknown, cap = 6): string[] {
  const colors = recordOrNull(value);
  if (!colors) return [];
  const out: string[] = [];
  for (const raw of Object.values(colors)) {
    const candidates = Array.isArray(raw) ? raw : [raw];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && /^#[0-9A-Fa-f]{6}$/.test(candidate) && !out.includes(candidate)) {
        out.push(candidate);
        if (out.length >= cap) return out;
      }
    }
  }
  return out;
}

function firstLogoUrl(value: unknown): string | undefined {
  const logos = Array.isArray(value) ? value : [];
  for (const logo of logos) {
    const url = stringOrUndefined(recordOrNull(logo)?.url);
    if (url && /^https:\/\//i.test(url)) return url;
  }
  return undefined;
}

function publicBaseUrl(req: Request): string {
  const configured = process.env.PUBLIC_BASE_URL || process.env.BASE_URL;
  if (configured && /^https?:\/\//i.test(configured)) return configured;
  const host = req.get("host");
  if (host) return `${req.protocol || "http"}://${host}`;
  return "https://agenticadvertising.org";
}

function absoluteRegistryUrl(value: string, req: Request): string {
  try {
    return new URL(value, publicBaseUrl(req)).toString();
  } catch {
    return value;
  }
}

function summarizeBrandManifest(
  manifest: Record<string, unknown> | null | undefined,
  fallbackName?: string,
): PublisherBrandSummary | undefined {
  if (!manifest) {
    return fallbackName ? { name: fallbackName } : undefined;
  }

  const house = recordOrNull(manifest.house);
  const company = recordOrNull(manifest.company);
  const firstBrand = Array.isArray(manifest.brands)
    ? recordOrNull(manifest.brands[0])
    : null;

  const name =
    fallbackName
    ?? stringOrUndefined(manifest.name)
    ?? stringOrUndefined(house?.name)
    ?? stringOrUndefined(firstBrand?.name);
  const description =
    stringOrUndefined(manifest.description)
    ?? stringOrUndefined(manifest.summary)
    ?? stringOrUndefined(house?.description)
    ?? stringOrUndefined(firstBrand?.description)
    ?? stringOrUndefined(company?.description);
  const logo_url =
    firstLogoUrl(manifest.logos)
    ?? firstLogoUrl(house?.logos)
    ?? firstLogoUrl(firstBrand?.logos);
  const colors = [
    ...collectBrandColors(manifest.colors),
    ...collectBrandColors(house?.colors),
    ...collectBrandColors(firstBrand?.colors),
  ].filter((color, index, all) => all.indexOf(color) === index).slice(0, 6);
  const industries =
    stringArray(company?.industries)
      .concat(stringArray(firstBrand?.industries))
      .filter((industry, index, all) => all.indexOf(industry) === index)
      .slice(0, 6);

  const summary: PublisherBrandSummary = {};
  if (name) summary.name = name;
  if (description) summary.description = description;
  if (logo_url) summary.logo_url = logo_url;
  if (colors.length) summary.colors = colors;
  if (industries.length) summary.industries = industries;
  return Object.keys(summary).length ? summary : undefined;
}

function humanizeIdentifier(value: string): string {
  return value
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, char => char.toUpperCase());
}

function summarizeFormats(
  manifest: Record<string, unknown> | null | undefined,
  properties: Array<{ id?: string; tags?: string[] }>,
): PublisherFormatSummary[] {
  const rawFormats = Array.isArray(manifest?.formats) ? manifest.formats : [];
  const propertyIds = new Set(properties.map(p => p.id).filter((id): id is string => !!id));
  const propertyTags = new Set(properties.flatMap(p => Array.isArray(p.tags) ? p.tags : []));
  return rawFormats
    .map((raw): PublisherFormatSummary | null => {
      const format = recordOrNull(raw);
      if (!format) return null;
      const formatKind = stringOrUndefined(format.format_kind);
      const params = recordOrNull(format.params);
      if (!formatKind || !params) return null;
      const appliesToPropertyIds = stringArray(format.applies_to_property_ids);
      const appliesToPropertyTags = stringArray(format.applies_to_property_tags);
      const hasPropertyScope = appliesToPropertyIds.length > 0;
      const hasTagScope = appliesToPropertyTags.length > 0;
      const propertyScopeMatches = !hasPropertyScope || appliesToPropertyIds.some(id => propertyIds.has(id));
      const tagScopeMatches = !hasTagScope || appliesToPropertyTags.some(tag => propertyTags.has(tag));
      if (!propertyScopeMatches || !tagScopeMatches) return null;
      const optionId = stringOrUndefined(format.format_option_id);
      const displayName =
        stringOrUndefined(format.display_name)
        ?? (optionId ? humanizeIdentifier(optionId) : humanizeIdentifier(formatKind));
      return {
        format_option_id: optionId,
        display_name: displayName,
        format_kind: formatKind,
        sample_render_url: httpsUrlOrUndefined(format.sample_render_url),
        params,
        applies_to_property_ids: appliesToPropertyIds,
        applies_to_property_tags: appliesToPropertyTags,
        seller_preference: stringOrUndefined(format.seller_preference),
        experimental: typeof format.experimental === "boolean" ? format.experimental : undefined,
      };
    })
    .filter((format): format is PublisherFormatSummary => !!format)
    .slice(0, 100);
}

function summarizePlacements(
  manifest: Record<string, unknown> | null | undefined,
  source: 'adagents_json' | 'community',
): PublisherPlacementSummary[] {
  const rawPlacements = Array.isArray(manifest?.placements) ? manifest.placements : [];
  const rawFormats = Array.isArray(manifest?.formats) ? manifest.formats : [];
  const formatsById = new Map<string, Record<string, unknown>>();
  for (const raw of rawFormats) {
    const format = recordOrNull(raw);
    const id = format && stringOrUndefined(format.format_option_id);
    if (format && id) formatsById.set(id, format);
  }

  return rawPlacements.flatMap(raw => {
    const placement = recordOrNull(raw);
    const placementId = placement && stringOrUndefined(placement.placement_id);
    const name = placement && stringOrUndefined(placement.name);
    if (!placement || !placementId || !name) return [];

    const rawOptions = Array.isArray(placement.format_options) ? placement.format_options : [];
    const formatOptions = rawOptions.flatMap(rawOption => {
      const option = recordOrNull(rawOption);
      if (!option) return [];
      const optionId = stringOrUndefined(option.format_option_id);
      const resolved = optionId && !stringOrUndefined(option.format_kind)
        ? formatsById.get(optionId)
        : option;
      if (!resolved) return [];
      const formatKind = stringOrUndefined(resolved.format_kind);
      const params = recordOrNull(resolved.params);
      if (!formatKind || !params) return [];
      return [{ format_option_id: optionId ?? stringOrUndefined(resolved.format_option_id), format_kind: formatKind, params }];
    });

    return [{
      placement_id: placementId,
      name,
      description: stringOrUndefined(placement.description),
      property_ids: stringArray(placement.property_ids, 500),
      property_tags: stringArray(placement.property_tags, 500),
      collection_ids: stringArray(placement.collection_ids, 500),
      channels: stringArray(placement.channels, 100),
      tags: stringArray(placement.tags, 100),
      format_options: formatOptions.length ? formatOptions : undefined,
      source,
    }];
  }).slice(0, 500);
}
import { AAO_UA_COMPLIANCE } from "../config/user-agents.js";

const logger = createLogger("registry-api");

const COMPLIANCE_CARD_READ_CONCURRENCY = 2;
const COMPLIANCE_CARD_READ_DEADLINE_MS = 8_000;

type SettledTaskResults<
  Tasks extends readonly (() => Promise<unknown>)[],
> = {
  [Index in keyof Tasks]: PromiseSettledResult<
    Awaited<ReturnType<Tasks[Index]>>
  >;
};

async function allSettledWithConcurrency<
  const Tasks extends readonly (() => Promise<unknown>)[],
>(
  tasks: Tasks,
  concurrency: number,
): Promise<SettledTaskResults<Tasks>> {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("Settled task concurrency must be a positive integer");
  }
  const results: PromiseSettledResult<unknown>[] = new Array(tasks.length);
  let nextIndex = 0;
  const worker = async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= tasks.length) return;
      try {
        results[index] = {
          status: "fulfilled",
          value: await tasks[index]!(),
        };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, tasks.length) },
      () => worker(),
    ),
  );
  return results as unknown as SettledTaskResults<Tasks>;
}

const GRADING_PROFILE_CONFLICT_MESSAGES: Record<GradingProfileConflictError['reason'], string> = {
  stale_revision: 'The grading selection changed; refresh before retrying',
  stale_assessment: 'The selected assessment is stale or unavailable',
  selection_disabled: 'Grading profile selection is disabled',
  legacy_selection_expired: 'New Legacy selections are no longer available',
  impact_confirmation_required: 'Confirm the public badge impact before selecting this grading profile',
  authorization_changed: 'Authorization or agent ownership changed; refresh before retrying',
  idempotency_mismatch: 'The idempotency key was already used for a different selection',
  unsupported_version: 'This AdCP version is not enabled for public badge grading',
};
const PUBLISHER_LOOKUP_TIMEOUT_MS = 8_000;
const PUBLISHER_LOOKUP_SLOW_PHASE_MS = 500;

class PublisherLookupTimeoutError extends Error {
  constructor(readonly phase: string) {
    super(`Publisher lookup timed out during ${phase}`);
    this.name = "PublisherLookupTimeoutError";
  }
}

async function publisherLookupPhase<T>(
  work: () => Promise<T>,
  deadlineMs: number,
  domain: string,
  phase: string,
): Promise<T> {
  const startedAt = Date.now();
  const remainingMs = deadlineMs - startedAt;
  if (remainingMs <= 0) throw new PublisherLookupTimeoutError(phase);

  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      withDatabaseDeadline(deadlineMs, work),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new PublisherLookupTimeoutError(phase)),
          remainingMs,
        );
        timeout.unref();
      }),
    ]);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
    const message = error instanceof Error ? error.message : "";
    if (
      code === "57014" // statement_timeout
      || code === "55P03" // lock_timeout
      || message.includes("timeout exceeded when trying to connect")
    ) {
      throw new PublisherLookupTimeoutError(phase);
    }
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
    const durationMs = Date.now() - startedAt;
    if (durationMs >= PUBLISHER_LOOKUP_SLOW_PHASE_MS) {
      logger.warn(
        { domain, phase, duration_ms: durationMs },
        "Slow publisher lookup phase",
      );
    }
  }
}

const complianceTarget = hostedComplianceTarget();
const complianceOptions = hostedComplianceOptions(complianceTarget);
const badgeEligibilityMetadata = (eligibleVersions: readonly string[]) => ({
  badge_eligible: eligibleVersions.length > 0,
  badge_eligible_adcp_versions: [...eligibleVersions],
});
const INVALID_COMPLIANCE_TARGET_MESSAGE =
  "Invalid compliance_target. Use 3.3, 3.2, 3.1, 3.0, 3.3-rc, or an exact bundled version.";

class InvalidComplianceTargetError extends Error {}

function targetFromRequestValue(value: unknown): ReturnType<typeof hostedComplianceTarget> {
  const requested = typeof value === "string" ? value.trim() : "";
  if (!requested) return complianceTarget;
  try {
    return hostedComplianceTarget(requested);
  } catch (error) {
    // A superseded prerelease is a known target the hosted service retired;
    // its refusal names the GA line and the CDN copy, so keep it.
    if (error instanceof SupersededComplianceTargetError) throw error;
    throw new InvalidComplianceTargetError(INVALID_COMPLIANCE_TARGET_MESSAGE);
  }
}

/** Answer a rejected compliance_target with 400; false when `error` is not one. */
function sendComplianceTargetRejection(res: Response, error: unknown): boolean {
  if (error instanceof SupersededComplianceTargetError) {
    res.status(400).json({
      error: error.message,
      error_kind: error.code,
      requested_compliance_target: error.requested,
      adcp_version: error.version,
      ga_compliance_target: error.releaseLine,
      schemas_url: error.schemasUrl,
      compliance_url: error.complianceUrl,
    });
    return true;
  }
  if (error instanceof InvalidComplianceTargetError) {
    res.status(400).json({ error: INVALID_COMPLIANCE_TARGET_MESSAGE });
    return true;
  }
  return false;
}

function summarizeStoryboardsForTarget(
  target: ReturnType<typeof hostedComplianceTarget>,
  category?: string,
) {
  const all = listAllComplianceStoryboards(hostedComplianceOptions(target));
  const filtered = category ? all.filter((sb) => sb.category === category) : all;

  return filtered.map((sb) => ({
    id: sb.id,
    title: sb.title,
    category: sb.category,
    summary: sb.summary,
    interaction_model: sb.agent.interaction_model,
    examples: sb.agent.examples || [],
    phase_count: sb.phases.length,
    step_count: sb.phases.reduce((sum, phase) => sum + phase.steps.length, 0),
  }));
}

const propertyCheckService = new PropertyCheckService();
const propertyCheckDb = new PropertyCheckDatabase();
const bulkCheckService = new BulkPropertyCheckService();
const complianceDb = new ComplianceDatabase();
const agentSnapshotDb = new AgentSnapshotDatabase();
const agentContextDb = new AgentContextDatabase();

const HUMAN_REFRESH_AVAILABILITY = {
  available: true,
};

function isStoryboardStatusSchemaUnavailable(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("code" in err)) return false;
  const code = (err as { code?: unknown }).code;
  return code === "42P01" || code === "42703";
}

type StoryboardStatusLike = {
  storyboard_id: string;
  requested_compliance_target?: string | null;
  adcp_version?: string | null;
  status: "passing" | "failing" | "partial" | "untested" | string;
  steps_passed: number;
  steps_total: number;
  failure_count?: number | null;
  skipped_count?: number | null;
  first_failed_step_id?: string | null;
  first_failed_step_title?: string | null;
  first_failed_step_task?: string | null;
  first_failure_message?: string | null;
  first_failure_validations_jsonb?: unknown;
  skipped_steps?: unknown;
  verdict_explanation?: unknown;
  run_org_id?: string | null;
  last_tested_at?: Date | string | null;
  last_passed_at?: Date | string | null;
};

function serializeDate(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function normalizeValidationList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return value === null || value === undefined ? [] : [value];
}

const SKIPPED_STEP_FIELDS = [
  "step_id", "title", "task", "reason", "detail",
  "blocked_by_step_id", "blocked_by_step_title", "blocked_by_reason",
] as const;

function normalizeSkippedSteps(value: unknown): Array<Record<(typeof SKIPPED_STEP_FIELDS)[number], string | null>> {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item))
    .map((item) => Object.fromEntries(SKIPPED_STEP_FIELDS.map((field) => [
      field,
      typeof item[field] === "string" ? item[field] as string : null,
    ])) as Record<(typeof SKIPPED_STEP_FIELDS)[number], string | null>);
}

const VERDICT_CONTRIBUTOR_STRING_FIELDS = [
  "kind", "id", "reason", "status", "phase_id", "skip_reason", "requirement", "message",
] as const;

type SerializedVerdictContributor =
  Record<(typeof VERDICT_CONTRIBUTOR_STRING_FIELDS)[number], string | null> & { pass_index: number | null };

/**
 * Re-shape the stored storyboard-level verdict explanation (adcp#8576) into
 * the documented response shape, dropping anything unexpected in the JSONB.
 */
function normalizeVerdictExplanation(value: unknown): {
  reason: string;
  detail: string | null;
  contributing: SerializedVerdictContributor[];
} | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.reason !== "string" || record.reason.length === 0) return null;
  const rows = Array.isArray(record.contributing) ? record.contributing : [];
  return {
    reason: record.reason,
    detail: typeof record.detail === "string" ? record.detail : null,
    contributing: rows
      .filter((row): row is Record<string, unknown> => !!row && typeof row === "object" && !Array.isArray(row))
      .map((row) => ({
        ...Object.fromEntries(VERDICT_CONTRIBUTOR_STRING_FIELDS.map((field) => [
          field,
          typeof row[field] === "string" ? row[field] as string : null,
        ])),
        pass_index: typeof row.pass_index === "number" && Number.isInteger(row.pass_index) ? row.pass_index : null,
      }) as SerializedVerdictContributor),
  };
}

function serializeStoryboardRunStatus(
  s: StoryboardStatusLike,
  options: { includeDiagnostics?: boolean } = {},
) {
  const includeDiagnostics = options.includeDiagnostics ?? true;
  return {
    storyboard_id: s.storyboard_id,
    status: s.status,
    steps_passed: s.steps_passed,
    steps_total: s.steps_total,
    failure_count: s.failure_count ?? 0,
    skipped_count: s.skipped_count ?? 0,
    first_failed_step_id: includeDiagnostics ? s.first_failed_step_id ?? null : null,
    first_failed_step_title: includeDiagnostics ? s.first_failed_step_title ?? null : null,
    first_failed_step_task: includeDiagnostics ? s.first_failed_step_task ?? null : null,
    first_failure_message: includeDiagnostics ? s.first_failure_message ?? null : null,
    first_failure_validations: includeDiagnostics
      ? normalizeValidationList(s.first_failure_validations_jsonb)
      : [],
    skipped_steps: includeDiagnostics ? normalizeSkippedSteps(s.skipped_steps) : [],
    // Owner/operator only, like every other diagnostic field: the public
    // compliance surface says details are available to the owner or operator.
    verdict_explanation: includeDiagnostics ? normalizeVerdictExplanation(s.verdict_explanation) : null,
  };
}

function serializeStoryboardStatus(
  s: StoryboardStatusLike,
  options: { includeDiagnostics?: boolean } = {},
) {
  const sb = getStoryboard(s.storyboard_id);
  return {
    ...serializeStoryboardRunStatus(s, options),
    requested_compliance_target: s.requested_compliance_target ?? null,
    adcp_version: s.adcp_version ?? null,
    title: sb?.title || s.storyboard_id,
    category: sb?.category || null,
    track: sb?.track || null,
    last_tested_at: serializeDate(s.last_tested_at),
    last_passed_at: serializeDate(s.last_passed_at),
  };
}

function canReadStoryboardRunDiagnostics(
  status: StoryboardStatusLike,
  orgId: string | null | undefined,
): boolean {
  return orgId === null || (typeof orgId === 'string' && status.run_org_id === orgId);
}

interface PublicComplianceObservation {
  category: string;
  severity: string;
  message: string;
}

function toPublicComplianceObservation(obs: unknown, includeDiagnostics = false): PublicComplianceObservation | null {
  if (!obs || typeof obs !== "object") return null;
  const record = obs as Record<string, unknown>;
  if (
    typeof record.category !== "string" ||
    typeof record.severity !== "string" ||
    typeof record.message !== "string"
  ) {
    return null;
  }
  return {
    category: record.category,
    severity: record.severity,
    message: !includeDiagnostics
      ? 'Compliance observation recorded. Details are available to the owner or operator.'
      : String(redactForDiagnostics(record.message)),
  };
}

function publicComplianceHeadline(status: string, headline: string | null): string | null {
  if (!headline) return null;
  // Platform-authored text with nothing agent-supplied in it: the public sees
  // why the agent is not graded, not just that an assessment was recorded.
  if (status === 'unknown' && headline === NEEDS_CREDENTIALS_HEADLINE) return headline;
  return status === 'passing' ? 'Compliance check passed.'
    : 'Compliance assessment recorded. Details are available to the owner or operator.';
}

/**
 * Track details join the newest authoritative run. A card published as not
 * graded ('unknown') has no graded run behind it, so an older run's tracks
 * would describe a verdict the card no longer shows.
 */
function publishedTrackDetails(status: Pick<AgentComplianceStatus, 'status' | 'track_details_json'>): TrackSummaryEntry[] {
  return status.status === 'unknown' ? [] : status.track_details_json || [];
}

/** A refresh run's verdict; a run published as not graded reports `unknown`, never its stored status. */
function refreshRunVerdict(run: ComplianceRun): { overall_status: string; not_graded_reason?: NotGradedReason } {
  const notGradedReason = notGradedReasonForRun(run);
  return notGradedReason
    ? { overall_status: 'unknown', not_graded_reason: notGradedReason }
    : { overall_status: run.overall_status };
}

/** Owner-only view of the newest attempt; never used to update the public verdict. */
function projectLatestComplianceAttempt(run: ComplianceRun | null) {
  if (!run) return null;
  const coverage = parseStoryboardCoverage(run.observations_json);
  const statuses = Array.isArray(run.storyboard_statuses_json) ? run.storyboard_statuses_json : [];
  const firstFailure = statuses.find(s => typeof s.first_failure_message === 'string' && s.first_failure_message.length > 0);
  const blocker = run.completeness === 'timed_out'
    ? coverage.message ?? run.headline ?? 'The assessment reached its time budget.'
    : firstFailure?.first_failure_message ?? run.headline;
  return {
    id: run.id,
    tested_at: run.tested_at.toISOString(),
    triggered_by: run.triggered_by,
    completeness: run.completeness,
    is_authoritative: run.is_authoritative,
    requested_compliance_target: run.requested_compliance_target,
    storyboards_completed: coverage.completed,
    storyboards_total: coverage.total,
    first_blocker: blocker ? String(redactForDiagnostics(blocker)).slice(0, 240) : null,
  };
}

/**
 * Owner/operator view of a heartbeat that ran out of budget (adcp#8268).
 *
 * `latest_attempt` already shows the newest *attempt*, but only when that run
 * carries the caller's `triggered_org_id` — heartbeats against an agent with
 * no saved credentials have none, so the owner of a consistently slow agent
 * sees nothing at all. This reads the heartbeat stream directly and is gated
 * on agent ownership instead.
 */
async function loadHeartbeatTimeoutState(
  agentUrl: string,
  orgId: string | null | undefined,
  publishedAt: Date | null,
): Promise<HeartbeatTimeoutState | null> {
  if (orgId === undefined) return null;
  try {
    const runs = await complianceDb.getRecentHeartbeatAttempts(
      agentUrl,
      orgId,
      HEARTBEAT_TIMEOUT_STREAK_WINDOW,
    );
    return projectHeartbeatTimeout(runs, {
      publishedAt,
      windowLimit: HEARTBEAT_TIMEOUT_STREAK_WINDOW,
    });
  } catch (error) {
    logger.warn({ err: error, agentUrl }, 'Heartbeat timeout state query failed');
    return null;
  }
}

async function loadOwnerLatestComplianceAttempt(agentUrl: string, orgId: string | null | undefined) {
  if (orgId === undefined) return null;
  try {
    return projectLatestComplianceAttempt(await complianceDb.getLatestComplianceAttempt(agentUrl, orgId));
  } catch (error) {
    logger.warn({ err: error, agentUrl }, 'Latest compliance attempt query failed');
    return null;
  }
}

/** Strip protocol, path, query, and fragment from a URL to extract the domain. */
function extractDomain(raw: string): string {
  let d = raw.replace(/^https?:\/\//, "");
  const pathIdx = d.search(/[/?#]/);
  if (pathIdx !== -1) d = d.substring(0, pathIdx);
  if (d.endsWith("/")) d = d.slice(0, -1);
  return d.toLowerCase();
}

const VALID_DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const BRAND_BULK_RESOLVE_MAX_DOMAINS = 25;
const BRAND_BULK_PROCESS_CONCURRENCY = 10;
// Four full requests may wait behind the in-flight batch. Past that the work
// is queued longer than a caller will wait for it, so shed instead of growing.
const BRAND_BULK_QUEUE_LIMIT = BRAND_BULK_RESOLVE_MAX_DOMAINS * 4;

// Shared by every router instance in this process so simultaneous bulk
// requests cannot multiply their per-request fan-out into unbounded work.
const brandBulkResolveSemaphore = new AsyncSemaphore(
  BRAND_BULK_PROCESS_CONCURRENCY,
  BRAND_BULK_QUEUE_LIMIT,
);

function isValidDomain(domain: string): boolean {
  return domain.length <= 253 && VALID_DOMAIN_RE.test(domain);
}

function getSingleQueryParam(value: unknown, name: string): { value?: string; error?: string } {
  if (value == null) return {};
  if (Array.isArray(value)) {
    return { error: `${name} must be provided only once` };
  }
  if (typeof value !== "string") {
    return { error: `${name} must be a string` };
  }
  return { value };
}

// ── Config ──────────────────────────────────────────────────────

export interface RegistryApiConfig {
  brandManager: BrandManager;
  brandDb: BrandDatabase;
  propertyDb: PropertyDatabase;
  adagentsManager: AdAgentsManager;
  healthChecker: HealthChecker;
  crawler: CrawlerService;
  capabilityDiscovery: CapabilityDiscovery;
  registryRequestsDb: {
    trackRequest(type: string, domain: string): Promise<void>;
    markResolved(type: string, domain: string, resolved: string): Promise<boolean>;
  };
  eventsDb?: {
    queryFeed(cursor: string | null, types: string[] | null, limit?: number): Promise<import('../db/catalog-events-db.js').FeedResult | import('../db/catalog-events-db.js').FeedError>;
  };
  profilesDb?: {
    search(query: import('../db/agent-inventory-profiles-db.js').SearchQuery): Promise<import('../db/agent-inventory-profiles-db.js').SearchResponse>;
  };
  requireAuth?: RequestHandler;
  optionalAuth?: RequestHandler;
  refreshLegacyWaitMs?: number;
  refreshPollIntervalMs?: number;
  refreshQueueIntervalMs?: number;
}

function serializeBrandValidation(
  validation: Awaited<ReturnType<RegistryApiConfig['brandManager']['validateDomain']>>
) {
  const truncate = (value: string) => value.length > 500 ? `${value.slice(0, 497)}...` : value;
  return {
    valid: validation.valid,
    url: validation.url,
    status_code: validation.status_code,
    errors: validation.errors.slice(0, 20).map((issue) => ({
      field: truncate(issue.field),
      message: truncate(issue.message),
      severity: issue.severity,
    })),
    warnings: validation.warnings.slice(0, 20).map((warning) => ({
      field: truncate(warning.field),
      message: truncate(warning.message),
      ...(warning.suggestion ? { suggestion: truncate(warning.suggestion) } : {}),
    })),
  };
}

// ── Helpers ─────────────────────────────────────────────────────

function extractPublisherStats(result: { valid: boolean; raw_data?: any }) {
  let agentCount = 0;
  let propertyCount = 0;
  let tagCount = 0;
  let propertyTypeCounts: Record<string, number> = {};

  if (result.valid && result.raw_data) {
    agentCount = result.raw_data.authorized_agents?.length || 0;
    propertyCount = result.raw_data.properties?.length || 0;
    tagCount = Object.keys(result.raw_data.tags || {}).length;

    const properties = result.raw_data.properties || [];
    for (const prop of properties) {
      const propType = prop.property_type || "unknown";
      propertyTypeCounts[propType] = (propertyTypeCounts[propType] || 0) + 1;
    }
  }

  return { agentCount, propertyCount, tagCount, propertyTypeCounts };
}

// ── OpenAPI path registrations ──────────────────────────────────

registry.registerPath({
  method: "get",
  path: "/api",
  operationId: "apiDiscovery",
  summary: "API discovery",
  description: "Returns links to the main API entry points and documentation.",
  tags: ["Search"],
  responses: {
    200: { description: "API discovery information", content: { "application/json": { schema: z.object({ name: z.string(), version: z.string(), documentation: z.string(), openapi: z.string(), endpoints: z.record(z.string(), z.string()) }) } } },
  },
});

const PublicAgentProxyErrorResponses = {
  400: { description: "Missing agent URL", content: { "application/json": { schema: ErrorSchema } } },
  429: {
    description: "Rate limit exceeded",
    content: {
      "application/json": {
        schema: z.object({
          error: z.string(),
          message: z.string(),
          retryAfter: z.number().int().optional(),
        }),
      },
    },
  },
  502: { description: "Agent discovery failed", content: { "application/json": { schema: ErrorSchema } } },
  504: {
    description: "Connection timeout",
    content: { "application/json": { schema: z.object({ error: z.string(), message: z.string() }) } },
  },
} as const;

registry.registerPath({
  method: "get",
  path: "/api/brands/resolve",
  operationId: "resolveBrand",
  summary: "Resolve brand",
  description: [
    "Resolve a domain to its canonical brand identity. Follows brand.json redirects and returns the resolved brand with its house, architecture type, and optional manifest. The domain must be a bare DNS hostname.",
    "",
    "A domain is authoritative for its own identity, so `source` tells you who published the record and `relationship_trust` tells you whether a brand-to-house relationship was confirmed by both sides. Only `mutual` and `inline` are reciprocated; treat everything else as a claim.",
    "Record selection is deterministic: `hosted` > `brand_json` > `community` > `enriched`. `source` reports provenance only and must not be used as a substitute for `relationship_trust`.",
    "HTTP cache lifetimes are source-aware. `fresh=true` responses are `no-store` so an intermediary cannot satisfy an explicit origin-read request from its cache.",
    "The v3 hierarchy is one level deep. There is no ordered-chain endpoint: third-party verifiers use the reciprocated `house_domain` edge returned here. `claimed_house_domain` is unilateral and never extends trust.",
    "",
    "**Rate limit:** 60 requests per minute per IP address.",
  ].join("\n"),
  tags: ["Brand Resolution"],
  request: {
    query: z.object({
      domain: z.string().openapi({ example: "acmecorp.com" }),
      fresh: z.enum(["true", "false"]).optional().openapi({
        description: "Bypass the resolution cache and refetch from the origin. `fresh=true` responses are `Cache-Control: no-store`. When a fresh fetch fails and a stored record is returned instead, `live_brand_json` carries that fetch's diagnostics.",
      }),
    }),
  },
  responses: {
    200: { description: "Brand resolved successfully", content: { "application/json": { schema: ResolvedBrandSchema } } },
    400: { description: "Invalid or missing domain", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Brand not found", content: { "application/json": { schema: z.object({ error: z.string(), domain: z.string(), file_status: z.number().optional().openapi({ description: "HTTP status code from brand.json fetch (e.g. 404 vs 200 with invalid data)" }) }) } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: ErrorSchema } } },
  },
});

const InvalidBadgeRoleErrorSchema = z.object({
  error: z.string(),
  code: z.literal("invalid_role"),
  message: z.string(),
  valid_roles: z.array(BadgeRoleSchema),
});
const BadgeRequestErrorSchema = z.union([InvalidBadgeRoleErrorSchema, ErrorSchema]);

registry.registerPath({
  method: "post",
  path: "/api/brands/resolve/bulk",
  operationId: "resolveBrandsBulk",
  summary: "Bulk resolve brands",
  description: [
    `Resolve up to ${BRAND_BULK_RESOLVE_MAX_DOMAINS} domains to their canonical brand identities in a single request. Unresolvable domains map to \`null\`.`,
    "",
    "**Rate limits:** 20 requests and 100 unique domain resolutions per minute per IP address. Request bodies are capped at 16 KB.",
  ].join("\n"),
  tags: ["Brand Resolution"],
  request: {
    body: { content: { "application/json": { schema: z.object({ domains: z.array(z.string()).max(BRAND_BULK_RESOLVE_MAX_DOMAINS) }) } } },
  },
  responses: {
    200: { description: "Bulk resolution results", content: { "application/json": { schema: z.object({ results: z.record(z.string(), ResolvedBrandSchema.nullable()) }) } } },
    400: { description: "Invalid domain list", content: { "application/json": { schema: ErrorSchema } } },
    413: { description: "Request body over 16 KB", content: { "application/json": { schema: ErrorSchema } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: ErrorSchema } } },
    503: { description: "Too much resolution work is already queued", content: { "application/json": { schema: ErrorSchema } } },
  },
});

const LogoRenditionQuerySchema = z.object({
  format: z.enum(["png"]).optional().openapi({
    description: "Return a PNG rendition instead of the stored bytes. SVG logos are rasterised at the requested width; raster logos are converted to PNG and never enlarged past their natural width. Omit `format` and `w` for the original bytes.",
  }),
  w: z.enum(LOGO_RENDITION_WIDTHS.map(String) as [string, ...string[]]).optional().openapi({
    description: `Rendition width in pixels; requires \`format=png\`. Defaults to ${DEFAULT_LOGO_RENDITION_WIDTH}. Height follows the logo's aspect ratio, capped at four times the width.`,
    example: "512",
  }),
});

const logoAssetResponses = {
  200: {
    description: "The logo, or its PNG rendition. Served with `Cache-Control: public, max-age=2592000`: a logo id names immutable bytes, so a changed logo gets a new id and URL.",
    content: {
      "image/png": { schema: z.string().openapi({ format: "binary" }) },
      "image/svg+xml": { schema: z.string() },
      "image/jpeg": { schema: z.string().openapi({ format: "binary" }) },
      "image/webp": { schema: z.string().openapi({ format: "binary" }) },
      "image/gif": { schema: z.string().openapi({ format: "binary" }) },
    },
  },
  400: { description: "Invalid domain, logo id, `format` or `w`", content: { "application/json": { schema: ErrorSchema } } },
  404: { description: "No approved logo with this id for this domain", content: { "application/json": { schema: ErrorSchema } } },
  415: { description: "The stored logo type (for example ICO) has no PNG rendition", content: { "application/json": { schema: ErrorSchema } } },
  422: { description: "The stored logo could not be rendered as PNG", content: { "application/json": { schema: ErrorSchema } } },
  503: { description: "Too many renditions are already being rendered; retry after the `Retry-After` interval", content: { "application/json": { schema: ErrorSchema } } },
} as const;

registry.registerPath({
  method: "get",
  path: "/assets/brands/{domain}/{logoId}.{ext}",
  operationId: "getBrandLogoAsset",
  summary: "Get brand logo",
  description: [
    "Download an approved AgenticAdvertising.org-hosted brand logo. This is the URL form that `brand_manifest.logos[].url` uses. When `ext` does not match the stored type, the response is a 301 to the canonical extension, keeping `format` and `w`.",
    "",
    "Add `?format=png&w=<width>` for a PNG rendition, for clients that cannot draw SVG. Renditions are rasterised from the stored, sanitised logo only; the endpoint never fetches a remote URL.",
  ].join("\n"),
  tags: ["Brand Resolution"],
  request: {
    params: z.object({
      domain: z.string().openapi({ example: "acmecorp.com" }),
      logoId: z.string().uuid(),
      ext: z.string().openapi({ example: "svg" }),
    }),
    query: LogoRenditionQuerySchema,
  },
  responses: {
    ...logoAssetResponses,
    301: { description: "Redirect to the URL with the stored type's extension" },
  },
});

registry.registerPath({
  method: "get",
  path: "/logos/brands/{domain}/{logoId}",
  operationId: "getBrandLogoLegacy",
  summary: "Get brand logo (legacy URL)",
  description: "Legacy form of the brand logo URL, without an extension. Accepts the same `format` and `w` rendition parameters as `/assets/brands/{domain}/{logoId}.{ext}`.",
  tags: ["Brand Resolution"],
  request: {
    params: z.object({
      domain: z.string().openapi({ example: "acmecorp.com" }),
      logoId: z.string().uuid(),
    }),
    query: LogoRenditionQuerySchema,
  },
  responses: logoAssetResponses,
});

registry.registerPath({
  method: "get",
  path: "/api/brands/brand-json",
  operationId: "getBrandJson",
  summary: "Get brand.json",
  description: "Fetch the raw brand.json file for a bare DNS hostname.\n\n**Rate limit:** 60 requests per minute per IP address.",
  tags: ["Brand Resolution"],
  request: {
    query: z.object({
      domain: z.string().openapi({ example: "acmecorp.com" }),
      fresh: z.enum(["true", "false"]).optional(),
    }),
  },
  responses: {
    200: {
      description: "Raw brand.json data",
      content: {
        "application/json": {
          schema: z.object({
            domain: z.string(),
            url: z.string(),
            variant: z.string().optional(),
            data: z.record(z.string(), z.unknown()),
            warnings: z.array(z.object({
              field: z.string(),
              message: z.string(),
              suggestion: z.string().optional(),
            })).optional(),
            promoted_from_schema: z.string().optional(),
            live_brand_json: z.object({
              valid: z.boolean(),
              url: z.string(),
              status_code: z.number().int().optional(),
              errors: z.array(z.object({
                field: z.string(),
                message: z.string(),
                severity: z.literal("error"),
              })),
              warnings: z.array(z.object({
                field: z.string(),
                message: z.string(),
                suggestion: z.string().optional(),
              })),
            }).optional(),
          }),
        },
      },
    },
    400: { description: "Invalid or missing domain", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Brand not found", content: { "application/json": { schema: ErrorSchema } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/brands/save",
  operationId: "saveBrand",
  summary: "Save brand",
  description:
    "Save or update a brand in the registry. Requires authentication. For existing brands, creates a revision-tracked edit. For new brands, creates the brand directly. Cannot edit authoritative brands managed via brand.json.",
  tags: ["Brand Resolution"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            domain: z.string().openapi({ example: "acmecorp.com" }),
            brand_name: z.string().openapi({ example: "Acme Corp" }),
            brand_manifest: z.record(z.string(), z.unknown()).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Brand saved or updated",
      content: {
        "application/json": {
          schema: z.object({
            success: z.literal(true),
            message: z.string(),
            domain: z.string(),
            id: z.string(),
            revision_number: z.number().int().optional(),
          }),
        },
      },
    },
    400: { description: "Missing required fields or invalid domain", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    409: { description: "Cannot edit authoritative brand", content: { "application/json": { schema: ErrorSchema } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/brands/registry",
  operationId: "listBrands",
  summary: "List brands",
  description: "List all brands in the registry with optional search, pagination, source and house filters.",
  tags: ["Brand Resolution"],
  request: {
    query: z.object({
      search: z.string().optional(),
      house_domain: z.string().optional().openapi({
        example: 'pg.com',
        description: 'List the brands linked to this house by any evidence, each with a `house_link` saying how the link is known: `confirmed` (both sides, or the brand redirects to the house), `house_declared` (the house lists the brand in its own manifest and has shown it controls its domain), `brand_declared` (the brand names the house in its own brand.json) or `inferred` (an enrichment or community record). Only `confirmed` extends trust. `stats` honours the filter, and the response adds the house\'s own record as `house`.',
      }),
      limit: z.string().optional().openapi({ type: 'integer', example: 100 }),
      offset: z.string().optional().openapi({ type: 'integer', example: 0 }),
      source: z.enum(['hosted', 'brand_json', 'enriched', 'community', 'stub']).optional().openapi({
        description: 'Filter by source. Values match the per-brand source field in the response: hosted = registered by domain owner via /api/brands; brand_json = crawler-discovered with a live /.well-known/brand.json; enriched = Brandfetch-sourced; community = manually contributed; stub = organization-derived placeholder awaiting stronger evidence.',
      }),
    }),
  },
  responses: {
    200: {
      description: "Brand list with stats",
      content: {
        "application/json": {
          schema: z.object({
            brands: z.array(BrandRegistryItemSchema),
            stats: z.object({
              total: z.number().int(),
              hosted: z.number().int(),
              brand_json: z.number().int(),
              community: z.number().int(),
              enriched: z.number().int(),
              stub: z.number().int(),
              houses: z.number().int(),
              sub_brands: z.number().int(),
              with_manifest: z.number().int(),
            }),
            house: z.object({
              domain: z.string().openapi({ example: 'pg.com' }),
              brand_name: z.string().openapi({ example: 'Procter & Gamble' }),
              verified: z.boolean().openapi({
                description: 'The house has shown it controls its domain. Only a verified house\'s manifest produces `house_declared` links.',
              }),
            }).nullable().optional().openapi({
              description: 'Present when `house_domain` is set: the house\'s own registry record, or null when the registry has no public record for it.',
            }),
          }),
        },
      },
    },
    400: {
      description: "Invalid source filter, a house_domain that is not a domain, or a parameter given more than once",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/brands/history",
  operationId: "getBrandHistory",
  summary: "Brand activity history",
  description: "Returns the edit history for a brand in the registry, newest first. Only brands with community or enriched edits have history; brand.json-sourced brands are authoritative and do not generate revisions.",
  tags: ["Brand Resolution"],
  request: {
    query: z.object({
      domain: z.string().openapi({ example: "acmecorp.com" }),
      limit: z.string().optional().openapi({ type: 'integer', example: 20 }),
      offset: z.string().optional().openapi({ type: 'integer', example: 0 }),
    }),
  },
  responses: {
    200: { description: "Brand activity history", content: { "application/json": { schema: BrandActivitySchema } } },
    400: { description: "domain parameter required", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Brand not found", content: { "application/json": { schema: z.object({ error: z.string(), domain: z.string() }) } } },
  },
});

const EnrichBrandManifestSchema = z.object({
  name: z.string(),
  url: z.string(),
  description: z.string().optional(),
  logos: z.array(z.object({
    url: z.string(),
    tags: z.array(z.string()),
  })).optional(),
  colors: z.object({
    primary: z.string().optional(),
    secondary: z.string().optional(),
    accent: z.string().optional(),
  }).passthrough().optional(),
  fonts: z.array(z.object({
    name: z.string(),
    role: z.string(),
  }).passthrough()).optional(),
  company: z.object({
    name: z.string().optional(),
    industry: z.string().optional(),
    industries: z.array(z.string()).optional(),
    employees: z.string().optional(),
    founded: z.number().optional(),
    location: z.string().optional(),
  }).passthrough().optional(),
}).passthrough();

const EnrichBrandResponseSchema = z.object({
  success: z.literal(true),
  domain: z.string(),
  cached: z.boolean(),
  manifest: EnrichBrandManifestSchema.optional(),
  company: EnrichBrandManifestSchema.shape.company.optional(),
  source_type: z.enum(["brand_json", "community", "enriched"]).optional(),
  context: z.object({}).passthrough().optional(),
  context_source: z.literal("brandfetch").optional(),
  context_scope: z.literal("ephemeral").optional(),
  context_error: z.string().optional(),
});

function stripLegacyBrandContext(manifest: unknown): Record<string, unknown> | undefined {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return undefined;
  const { brand_context: _brandContext, ...publicManifest } = manifest as Record<string, unknown>;
  return publicManifest;
}

function storedBrandJsonVariant(
  manifest: Record<string, unknown> | undefined,
): 'house_portfolio' | 'brand_canonical' | undefined {
  if (!manifest) return undefined;
  if (
    manifest.house &&
    typeof manifest.house === 'object' &&
    !Array.isArray(manifest.house) &&
    (Array.isArray(manifest.brands) || Array.isArray(manifest.brand_refs))
  ) {
    return 'house_portfolio';
  }
  if (typeof manifest.id === 'string' && Array.isArray(manifest.names)) {
    return 'brand_canonical';
  }
  return undefined;
}

/**
 * `hosted` means a verified owner registered the row. Same definition as the
 * registry listing's `OWNER_HOSTED_SQL` — keep the two in step.
 */
function resolvedStoredBrandSource(brand: {
  workos_organization_id?: string;
  domain_verified?: boolean;
  source_type: 'brand_json' | 'community' | 'enriched' | 'stub';
}): 'hosted' | 'brand_json' | 'community' | 'enriched' | 'stub' {
  return brand.workos_organization_id && brand.domain_verified === true
    ? 'hosted'
    : brand.source_type;
}

type ResolvedBrandResponse = z.infer<typeof ResolvedBrandSchema>;
type StoredBrandResolutionRecord = NonNullable<
  Awaited<ReturnType<BrandDatabase["getDiscoveredBrandByDomain"]>>
>;

const RESOLVED_BRAND_SOURCE_PRIORITY: Record<ResolvedBrandResponse["source"], number> = {
  hosted: 1,
  brand_json: 2,
  community: 3,
  enriched: 4,
  stub: 5,
};

/**
 * The exact source is response provenance. Provider attribution is intentionally
 * open-ended diagnostic metadata and only applies to enriched responses.
 * `enrichment_provider` is preferred; `provenance_provider` is its temporary
 * deprecated compatibility alias.
 */
function withBrandResolutionProvenance(
  brand: ResolvedBrandResponse,
): ResolvedBrandResponse {
  const response = { ...brand };
  const enrichmentProvider = response.enrichment_provider ?? response.provenance_provider;
  delete response.enrichment_provider;
  delete response.provenance_provider;
  return {
    ...response,
    ...(response.source === "enriched" && enrichmentProvider
      ? {
        enrichment_provider: enrichmentProvider,
        provenance_provider: enrichmentProvider,
      }
      : {}),
  };
}

function recordBrandResolutionOutcome(outcome: BrandResolutionOutcome): void {
  // Deliberately fixed-cardinality: never attach the requested domain or a
  // provider identifier to this aggregate operational event.
  captureEvent("server-metrics", "brand_resolution_outcome", { outcome });
}

function storedBrandResolutionResponse(
  brand: StoredBrandResolutionRecord,
  liveValidation?: ReturnType<typeof serializeBrandValidation>,
): ResolvedBrandResponse {
  return withBrandResolutionProvenance({
    canonical_id: brand.canonical_domain || brand.domain,
    canonical_domain: brand.canonical_domain || brand.domain,
    // A hosted row may carry only a manifest; take its name before the domain.
    brand_name: brand.brand_name
      || (brand.brand_manifest ? resolveBrandFromJson(brand.domain, brand.brand_manifest, false).name : undefined)
      || brand.domain,
    ...(brand.brand_names?.length ? { names: brand.brand_names } : {}),
    ...(brand.keller_type ? { keller_type: brand.keller_type } : {}),
    ...(brand.parent_brand ? { parent_brand: brand.parent_brand } : {}),
    ...(brand.brand_agent_url ? { brand_agent_url: brand.brand_agent_url } : {}),
    source: resolvedStoredBrandSource(brand),
    ...(brand.enrichment_provider
      ? { enrichment_provider: brand.enrichment_provider }
      : {}),
    brand_manifest: stripLegacyBrandContext(brand.brand_manifest),
    // Keep this explicit even when undefined: a stored winner with no entry
    // must clear a lower-provenance live entry when the candidates are merged.
    brand: selectBrandEntry(brand.brand_manifest, { domain: brand.domain, brandId: brand.brand_id }),
    ...(liveValidation ? { live_brand_json: liveValidation } : {}),
  });
}

/**
 * Select the actual response candidate, not just its label. Default reads use
 * the durable stored candidate on a source-priority tie so every pod returns
 * the same document. `fresh=true` lets a successful live read win a tie, while
 * a strictly higher-provenance stored record (for example `hosted`) still wins.
 */
function selectResolvedBrandResponse(
  live: ResolvedBrandResponse,
  stored: StoredBrandResolutionRecord | null,
  fresh: boolean,
): ResolvedBrandResponse {
  // A private or orphaned row is not a public resolution candidate. In
  // particular, it must never replace a valid live-origin response merely
  // because its provenance would otherwise rank higher.
  if (!stored || stored.manifest_orphaned || stored.is_public === false) {
    return withBrandResolutionProvenance(live);
  }
  const storedCandidate = storedBrandResolutionResponse(stored);
  const storedPriority = RESOLVED_BRAND_SOURCE_PRIORITY[storedCandidate.source];
  const livePriority = RESOLVED_BRAND_SOURCE_PRIORITY[live.source];
  if (storedPriority > livePriority || (storedPriority === livePriority && fresh)) {
    return withBrandResolutionProvenance(live);
  }

  // Identity provenance and persisted identity fields come from the selected
  // stored winner. Relationship trust, verification timestamps, and promotion
  // diagnostics are computed by the live resolver for the requested domain;
  // retain them instead of collapsing a verified edge to "unknown" merely
  // because a higher-provenance stored identity exists.
  return withBrandResolutionProvenance({ ...live, ...storedCandidate });
}

registry.registerPath({
  method: "get",
  path: "/api/brands/enrich",
  operationId: "enrichBrand",
  summary: "Enrich brand",
  description: "Enrich brand data using Brandfetch. Returns logo, colors, and company information. Authenticated callers may also receive ephemeral Brand Context API identity/positioning/voice data.",
  tags: ["Brand Resolution"],
  request: { query: z.object({ domain: z.string().openapi({ example: "acmecorp.com" }) }) },
  responses: {
    200: { description: "Enrichment data from Brandfetch", content: { "application/json": { schema: EnrichBrandResponseSchema } } },
    503: { description: "Brandfetch not configured", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/properties/history",
  operationId: "getPropertyHistory",
  summary: "Property activity history",
  description: "Returns the edit history for a property in the registry, newest first.",
  tags: ["Property Resolution"],
  request: {
    query: z.object({
      domain: z.string().openapi({ example: "examplepub.com" }),
      limit: z.string().optional().openapi({ type: 'integer', example: 20 }),
      offset: z.string().optional().openapi({ type: 'integer', example: 0 }),
    }),
  },
  responses: {
    200: { description: "Property activity history", content: { "application/json": { schema: PropertyActivitySchema } } },
    400: { description: "domain parameter required", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Property not found", content: { "application/json": { schema: z.object({ error: z.string(), domain: z.string() }) } } },
  },
});

// Property Resolution
registry.registerPath({
  method: "get",
  path: "/api/properties/resolve",
  operationId: "resolveProperty",
  summary: "Resolve property",
  description:
    "Resolve a publisher domain to its property information. Checks hosted properties, discovered properties, then live adagents.json validation.",
  tags: ["Property Resolution"],
  request: { query: z.object({ domain: z.string().openapi({ example: "examplepub.com" }) }) },
  responses: {
    200: { description: "Property resolved", content: { "application/json": { schema: ResolvedPropertySchema } } },
    404: { description: "Property not found", content: { "application/json": { schema: z.object({ error: z.string(), domain: z.string() }) } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/properties/resolve/bulk",
  operationId: "resolvePropertiesBulk",
  summary: "Bulk resolve properties",
  description:
    "Resolve up to 100 publisher domains at once.\n\n**Rate limit:** 20 requests per minute per IP address.",
  tags: ["Property Resolution"],
  request: {
    body: { content: { "application/json": { schema: z.object({ domains: z.array(z.string()).max(100) }) } } },
  },
  responses: {
    200: { description: "Bulk resolution results", content: { "application/json": { schema: z.object({ results: z.record(z.string(), ResolvedPropertySchema.nullable()) }) } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/properties/registry",
  operationId: "listProperties",
  summary: "List properties",
  description: "List all properties in the registry with optional search, pagination.",
  tags: ["Property Resolution"],
  request: {
    query: z.object({
      search: z.string().optional(),
      limit: z.string().optional().openapi({ type: 'integer', example: 100 }),
      offset: z.string().optional().openapi({ type: 'integer', example: 0 }),
    }),
  },
  responses: {
    200: { description: "Property list with stats", content: { "application/json": { schema: z.object({ properties: z.array(PropertyRegistryItemSchema), stats: z.record(z.string(), z.unknown()) }) } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/properties/validate",
  operationId: "validateProperty",
  summary: "Validate adagents.json",
  description: "Validate a domain's adagents.json file and return the validation result.",
  tags: ["Property Resolution"],
  request: { query: z.object({ domain: z.string().openapi({ example: "examplepub.com" }) }) },
  responses: {
    200: { description: "Validation result", content: { "application/json": { schema: ValidationResultSchema } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/properties/save",
  operationId: "saveProperty",
  summary: "Save property",
  description:
    "Save or update a hosted property in the registry. Requires authentication. For bulk identifier contributions use resolveIdentifiers instead (up to 10,000 identifiers per request). This endpoint is limited to 60 requests/hour per user/IP. publisher_domain must be a lowercase hostname without a URL, port, whitespace, wildcard, or trailing dot. Reserved test domains are rejected unless sandbox is true. With sandbox: true the request is validated and a simulated result is returned without reading or writing a hosted property; the ID is ephemeral. For existing properties, creates a revision-tracked edit. For new properties, creates the property directly. Cannot edit authoritative properties managed via adagents.json.\n\nThis is an identity-only write surface: the stored document always carries `authorized_agents: []`. Sales authorization lives solely in the publisher's own origin `adagents.json`; the community registry cannot mint or carry it. Any `authorized_agents` sent in the request body is ignored.",
  tags: ["Property Resolution"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            publisher_domain: z.string().openapi({ example: "examplepub.com" }),
            sandbox: z.boolean().default(false).openapi({ description: "Validate and simulate a save without persisting it. Allows reserved test hostnames." }),
            authorized_agents: z.array(z.object({ url: z.string(), authorized_for: z.string().optional() })).optional().openapi({
              description:
                "Ignored. Community-registry rows never assert sales authorization — the owner's origin adagents.json is the sole authorization source — so any value here is dropped and the stored document carries authorized_agents:[].",
              example: [],
            }),
            properties: z.array(z.object({ type: z.string(), name: z.string() })).optional().openapi({ example: [{ type: "website", name: "Example Publisher" }] }),
            contact: z.object({ name: z.string().optional(), email: z.string().optional() }).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Property saved or updated",
      content: {
        "application/json": {
          schema: z.object({
            success: z.literal(true),
            message: z.string(),
            id: z.string(),
            sandbox: z.literal(true).optional(),
            revision_number: z.number().int().optional(),
          }),
        },
      },
    },
    400: { description: "Missing required fields or invalid domain", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    409: { description: "Cannot edit authoritative property", content: { "application/json": { schema: ErrorSchema } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/properties/hosted/{domain}/claim",
  operationId: "claimHostedPropertyDomain",
  summary: "Claim a domain for bind-on-verify",
  description:
    "Issue a pending domain claim for the caller's organization and return a claim-specific `authoritative_location` URL (`…/adagents.json?adcp_claim=<token>`). The caller places that single pointer at their own origin `/.well-known/adagents.json`; a subsequent verify-origin reads the token and binds the domain to the caller's org. The token is the per-account artifact that proves WHICH account owns the domain — a plain domain-keyed pointer proves only that the origin endorses AAO hosting, not who the owner is.\n\nThe community write surface stays open; this does not gate writes — it establishes ownership on successful verification. Refused with 409 only when the domain is already verified and locked to a different owner.",
  tags: ["Property Resolution"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      domain: z.string().openapi({ example: "examplepub.com" }),
    }),
  },
  responses: {
    200: {
      description: "Claim issued",
      content: {
        "application/json": {
          schema: z.object({
            success: z.literal(true),
            domain: z.string(),
            authoritative_location: z.string(),
            instructions: z.string(),
          }),
        },
      },
    },
    400: { description: "Invalid domain", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Caller is not a member of any organization", content: { "application/json": { schema: ErrorSchema } } },
    409: { description: "Domain already verified and locked to another owner", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/properties/hosted/{domain}/verify-origin",
  operationId: "verifyHostedPropertyOrigin",
  summary: "Verify AAO-hosted publisher origin",
  description:
    "Trigger origin verification for an AAO-hosted publisher: fetches the publisher's own `/.well-known/adagents.json` and checks for an `authoritative_location` field pointing at the AAO-hosted URL. On success, promotes `agent_publisher_authorizations` rows from `source='aao_hosted'` to `source='adagents_json'` for the manifest's authorized agents — buyers reading the registry then see them as origin-attested.\n\nBind-on-verify: when the pointer carries an `adcp_claim` token (see the claim endpoint), a successful verification binds the domain to that claim's organization and returns `bound_org_id`. Binding is driven by which token the origin pointer carries, never by who triggers verification, so any authenticated caller may trigger it and a squatter cannot bind a domain they don't control. An existing verified owner is never overwritten.\n\nFailure classification:\n- `not_found`: publisher origin returned 404 (permanent — demotes if previously verified).\n- `invalid_json` / `no_authoritative_location` / `authoritative_location_mismatch`: publisher origin returned a parseable response that doesn't satisfy the spec stub pattern (permanent — demotes).\n- `unresolvable`: DNS NXDOMAIN, private IP, or non-http scheme (permanent — demotes).\n- `transient`: 5xx / 429 / 3xx / network timeout (leaves persisted state alone, stamps `origin_last_checked_at`).",
  tags: ["Property Resolution"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      domain: z.string().openapi({ example: "examplepub.com" }),
    }),
  },
  responses: {
    200: {
      description: "Verification outcome",
      content: {
        "application/json": {
          schema: z.object({
            verified: z.boolean(),
            reason: z.enum([
              "authoritative_location_pointer",
              "not_found",
              "invalid_json",
              "no_authoritative_location",
              "authoritative_location_mismatch",
              "unresolvable",
              "transient",
            ]),
            checked_at: z.string(),
            detail: z.string().optional(),
            bound_org_id: z.string().optional(),
          }),
        },
      },
    },
    400: { description: "Invalid domain", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "No hosted property for this domain", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/properties/check",
  operationId: "checkPropertyList",
  summary: "Check property list",
  description:
    "Check a list of publisher domains against the AAO registry. Normalizes domains (strips www/m prefixes), removes duplicates, flags known ad tech infrastructure, and identifies domains not yet in the registry.\n\nReturns four buckets:\n- **remove**: duplicates or known blocked domains (ad servers, CDNs, trackers, intermediaries)\n- **modify**: domains that were normalized (e.g. www.example.com → example.com)\n- **assess**: unknown domains not in registry, not blocked\n- **ok**: domains found in registry with no changes needed\n\nResults are stored for 7 days and retrievable via the `report_id`.",
  tags: ["Property Resolution"],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            domains: z.array(z.string()).max(10000).openapi({ example: ["www.nytimes.com", "googlesyndication.com", "wsj.com"] }),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Property list check results",
      content: {
        "application/json": {
          schema: z.object({
            summary: z.object({ total: z.number().int(), remove: z.number().int(), modify: z.number().int(), assess: z.number().int(), ok: z.number().int() }),
            remove: z.array(z.object({ input: z.string(), canonical: z.string(), reason: z.enum(["duplicate", "blocked"]), domain_type: z.string().optional(), blocked_reason: z.string().optional() })),
            modify: z.array(z.object({ input: z.string(), canonical: z.string(), reason: z.string() })),
            assess: z.array(z.object({ domain: z.string() })),
            ok: z.array(z.object({ domain: z.string(), source: z.string() })),
            report_id: z.string().openapi({ description: "UUID for retrieving this report later" }),
          }),
        },
      },
    },
    400: { description: "Invalid request", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/properties/check/{reportId}",
  operationId: "getPropertyCheckReport",
  summary: "Get property check report",
  description: "Retrieve a previously stored property check report by ID. Reports expire after 7 days.",
  tags: ["Property Resolution"],
  request: { params: z.object({ reportId: z.string() }) },
  responses: {
    200: { description: "Property check report", content: { "application/json": { schema: z.object({ summary: z.object({ total: z.number().int(), remove: z.number().int(), modify: z.number().int(), assess: z.number().int(), ok: z.number().int() }) }) } } },
    404: { description: "Report not found or expired", content: { "application/json": { schema: ErrorSchema } } },
  },
});

// Agent Discovery
registry.registerPath({
  method: "get",
  path: "/api/registry/agents",
  operationId: "listAgents",
  summary: "List agents",
  description:
    "List all agents in the registry. Optionally enrich with health checks, capabilities, and property summaries via query parameters. " +
    "Measurement-vendor filters (`metric_id`, `accreditation`, `q`) imply `type=measurement`. Canonical creative-capability filters (`format_kind`, `publisher_domain`, `format_option_id`, `capability_id`, `creative_operation`) match any endpoint exposing that creative surface, including mixed sales/creative agents; add an explicit `type` only to narrow by primary registry classification.",
  tags: ["Agent Discovery"],
  request: {
    query: z.object({
      type: z.enum(["brand", "rights", "measurement", "governance", "creative", "sales", "buying", "signals", "unknown"]).optional(),
      health: z.enum(["true"]).optional(),
      capabilities: z.enum(["true"]).optional(),
      properties: z.enum(["true"]).optional(),
      compliance: z.enum(["true"]).optional(),
      metric_id: z.union([z.string(), z.array(z.string())]).optional().openapi({
        description: "Measurement-vendor filter: exact match on `measurement.metrics[].metric_id`. Repeatable; multiple values are AND'd (vendor must carry all named metrics). When combined with `accreditation`, a cross-product AND applies — each (metric_id, accreditation) pair must be covered by the same metrics element. Duplicate values are ignored. Maximum 20 unique values; maximum 100 cross-product pairs. Implies `type=measurement`.",
        example: "attention_units",
      }),
      accreditation: z.union([z.string(), z.array(z.string())]).optional().openapi({
        description: "Measurement-vendor filter: exact match on `measurement.metrics[].accreditations[].accrediting_body` (e.g. `MRC`, `JIC`, `ARF`). Repeatable; multiple values are AND'd. When combined with `metric_id`, a cross-product AND applies — see `metric_id` description. Duplicate values are ignored. Maximum 20 unique values; maximum 100 cross-product pairs. Implies `type=measurement`. Accreditation claims are vendor-asserted; AAO does not independently verify (`verified_by_aao` is always `false` in the response).",
        example: "MRC",
      }),
      q: z.string().max(64).optional().openapi({
        description: "Measurement-vendor filter: case-insensitive substring match against `measurement.metrics[].metric_id`. v1 scope: metric_id only (description/standard search is a follow-up). Max 64 chars; SQL wildcard characters are escaped. Implies `type=measurement`.",
        example: "attention",
      }),
      format_kind: z.union([z.string(), z.array(z.string())]).optional().openapi({
        description: "Canonical creative-capability filter: exact match on creative.supported_formats[].format.format_kind. Repeatable with OR semantics. Matches standalone creative agents and mixed-role endpoints.",
        example: "video_hosted",
      }),
      publisher_domain: z.string().optional().openapi({
        description: "Canonical creative-capability filter: exact publisher_domain on the same supported-format entry. Pair with format_option_id to find endpoints claiming an exact publisher format.",
        example: "shorts.streamhaus.example",
      }),
      format_option_id: z.string().optional().openapi({
        description: "Canonical creative-capability filter: exact publisher format_option_id on the same supported-format entry.",
        example: "spotlight_video",
      }),
      capability_id: z.string().optional().openapi({
        description: "Canonical creative-capability filter: exact endpoint-local creative.supported_formats[].capability_id.",
      }),
      creative_operation: z.union([
        z.enum(["build", "validate", "preview"]),
        z.array(z.enum(["build", "validate", "preview"])),
      ]).optional().openapi({
        description: "Canonical creative-capability filter: required supported operation on the same format entry. Repeatable with OR semantics.",
        example: "build",
      }),
      verification_mode: z.array(z.enum(["spec", "live"])).optional().openapi({
        description:
          "Filter to agents whose active badge covers the given verification axis. Repeat the parameter for AND semantics: " +
          "?verification_mode=spec&verification_mode=live returns only agents verified on both axes.",
      }),
      verified: z.enum(["true"]).optional().openapi({
        description: "When true, filter to agents that hold any active verification badge.",
      }),
    }),
  },
  responses: {
    200: {
      description: "Agent list",
      content: {
        "application/json": {
          schema: z.object({
            agents: z.array(FederatedAgentWithDetailsSchema),
            count: z.number().int(),
          }),
        },
      },
    },
    400: {
      description: "Invalid query parameter",
      content: {
        "application/json": {
          schema: z.object({ error: z.string(), valid_values: z.array(z.string()).optional() }),
        },
      },
    },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/publishers",
  operationId: "listPublishers",
  summary: "List publishers",
  description: "List all registered publishers.",
  tags: ["Agent Discovery"],
  responses: {
    200: {
      description: "Publisher list",
      content: {
        "application/json": {
          schema: z.object({
            publishers: z.array(FederatedPublisherSchema),
            count: z.number().int(),
          }),
        },
      },
    },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/stats",
  operationId: "getRegistryStats",
  summary: "Registry statistics",
  description: "Get aggregate statistics about the registry.",
  tags: ["Agent Discovery"],
  responses: {
    200: { description: "Registry statistics", content: { "application/json": { schema: z.object({}).passthrough() } } },
  },
});

// Lookups & Authorization
registry.registerPath({
  method: "get",
  path: "/api/registry/lookup/domain/{domain}",
  operationId: "lookupDomain",
  summary: "Domain lookup (deprecated)",
  description:
    "**Deprecated.** Use `/api/registry/publisher?domain=X` for richer data including hosting state, " +
    "per-agent rollup, and brand.json fallback. This endpoint will be removed in a future release.",
  deprecated: true,
  tags: ["Authorization Lookups"],
  request: { params: z.object({ domain: z.string().openapi({ example: "examplepub.com" }) }) },
  responses: {
    200: { description: "Domain lookup result", content: { "application/json": { schema: DomainLookupResultSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/lookup/property",
  operationId: "lookupProperty",
  summary: "Property identifier lookup",
  description: "Find agents that hold a specific property identifier.",
  tags: ["Authorization Lookups"],
  request: { query: z.object({ type: z.string(), value: z.string() }) },
  responses: {
    200: { description: "Matching agents", content: { "application/json": { schema: z.object({ type: z.string(), value: z.string(), agents: z.array(z.unknown()), count: z.number().int() }) } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/lookup/agent/{agentUrl}/domains",
  operationId: "getAgentDomains",
  summary: "Agent domain lookup",
  description:
    "Get all publisher domains whose adagents.json authorizes an agent. `agentUrl` is matched with the " +
    "[adagents.json agent URL matching](/docs/governance/property/adagents#agent-url-matching) rule: an " +
    "origin-only `authorized_agents[].url` (`https://agent.example.com`) authorizes every agent URL at that " +
    "origin, and an entry with a path matches that canonical URL only, with a non-root trailing slash significant.",
  tags: ["Authorization Lookups"],
  request: { params: z.object({ agentUrl: z.string() }) },
  responses: {
    200: { description: "Domains for the agent", content: { "application/json": { schema: z.object({ agent_url: z.string(), domains: z.array(z.string()), count: z.number().int() }) } } },
  },
});

const AgentPublishersEntrySchema = z.object({
  publisher_domain: z.string(),
  discovery_method: z.enum(["direct", "authoritative_location", "ads_txt_managerdomain", "adagents_authoritative", "community_catalog"]),
  manager_domain: z.string().nullable(),
  properties_authorized: z.number().int().min(0),
  property_count: z.number().int().min(0).openapi({
    description: "Count of all properties under this publisher_domain. Scoped to this publisher only, never network-wide.",
  }),
  properties_total: z.number().int().min(0).openapi({
    deprecated: true,
    description: "Deprecated in 4.0: use `property_count`, which carries the same value. Removed in 5.0.",
  }),
  property_ids: z.array(z.string()).optional().openapi({
    description: "Canonical list of property_id strings the agent is authorized for under this publisher. Present iff the request included `?include=properties`. Same population as `properties_authorized` but surfaced as IDs for set-diff comparison.",
  }),
  signing_keys_pinned: z.boolean().openapi({
    description:
      "Scope-agnostic summary: true only when every in-window authorized_agents entry " +
      "that matches the agent carries signing_keys. Verifiers compute the pin per " +
      "message scope, so a pin can apply where this reads false.",
  }),
  status: z.enum(["authorized", "revoked"]),
  last_verified_at: z.string().datetime(),
});

const AgentPublishersOpenApi = {
  summary: "AAO directory inverse-lookup",
  description:
    "Given a percent-encoded `agent_url`, returns the publishers whose adagents.json authorizes that agent, " +
    "with provenance (`discovery_method`, `manager_domain`), per-publisher property counts " +
    "(`properties_authorized`, `property_count`, scoped to this publisher only — never network-wide; " +
    "`properties_total` repeats `property_count` for 3.x readers until 5.0), " +
    "signing-key pin status, and lifecycle state (`authorized` / `revoked`).\n\n" +
    "Spec: [docs/aao/directory-api.mdx](/docs/aao/directory-api) (adcp#4823). This endpoint is the spec-compliant " +
    "richer-shape replacement for the legacy `/api/registry/lookup/agent/{agentUrl}/domains`, which returns " +
    "domain strings only.\n\n" +
    "`agent_url` is matched with the [adagents.json agent URL matching](/docs/governance/property/adagents#agent-url-matching) " +
    "rule, after [AdCP URL canonicalization](/docs/reference/url-canonicalization) of both sides. A publisher " +
    "whose `authorized_agents[].url` is **origin-only** (`https://a.example` or `https://a.example/`) authorizes " +
    "every agent URL with that canonical origin (same scheme, host and port), so it is returned for " +
    "`https://a.example/mcp` and `https://a.example/a2a` alike (DR-0023, AdCP 3.3). An entry **with a path** " +
    "matches that canonical URL only, and a **non-root trailing slash is significant**: `https://a.example/mcp` " +
    "and `https://a.example/mcp/` are different agents and can return different publisher sets. " +
    "Ask for the spelling the publisher's adagents.json lists. " +
    "(Through 2026-10-18 this endpoint folded the two trailing-slash spellings together and answered both with the " +
    "slashless agent's publishers; that disagreed with the spec and with the validator.) The `agent_url` " +
    "in the response echoes the canonicalized lookup key, slash included.",
  tags: ["Authorization Lookups"],
  request: {
    params: z.object({ encodedUrl: z.string().openapi({ description: "Percent-encoded agent_url" }) }),
    query: z.object({
      since: z.string().datetime().optional().openapi({ description: "ISO 8601 — return only publishers with last_verified_at ≥ since" }),
      cursor: z.string().optional().openapi({ description: "Opaque pagination cursor returned by a prior response" }),
      status: z.array(z.enum(["authorized", "revoked"])).optional().openapi({
        description: "Lifecycle status filter — repeat the key once per value (?status=authorized&status=revoked). Default: authorized. The comma-separated single-value form is rejected with 400.",
      }),
      include: z.array(z.enum(["properties"])).optional().openapi({
        description: "Opt into expanded per-row fields — repeat the key once per value. v1: `properties` adds `property_ids[]` to each PublisherEntry so consumers can run full set-diff against a federated fetch (count-equality is not set-equality). Unknown values return 400. The comma-separated form is rejected with 400.",
      }),
      limit: z.coerce.number().int().min(1).max(1000).optional().openapi({ description: "Page size, default 200, max 1000" }),
    }),
  },
  responses: {
    200: {
      description: "Publishers authorizing the agent",
      content: {
        "application/json": {
          schema: z.object({
            agent_url: z.string(),
            directory_indexed_at: z.string().datetime().nullable().openapi({ description: "Most recent per-publisher refresh in this page. Null on empty pages (no anchor)." }),
            publishers: z.array(AgentPublishersEntrySchema),
            next_cursor: z.string().nullable(),
          }),
        },
      },
    },
    304: { description: "Not modified (If-None-Match matched)" },
    400: { description: "Invalid agent_url, cursor, since, or status", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Directory has never indexed any publisher referencing this agent_url. Distinct from 200 + empty.", content: { "application/json": { schema: ErrorSchema } } },
  },
};

registry.registerPath({
  method: "get",
  path: "/api/v1/agents/{encodedUrl}/publishers",
  operationId: "getPublishersForAgentLegacyApiPrefix",
  ...AgentPublishersOpenApi,
});

registry.registerPath({
  method: "get",
  path: "/v1/agents/{encodedUrl}/publishers",
  operationId: "getPublishersForAgent",
  ...AgentPublishersOpenApi,
});

registry.registerPath({
  method: "get",
  path: "/api/registry/operator",
  operationId: "lookupOperator",
  summary: "Operator lookup",
  description:
    "Given a domain, returns the agents this entity operates and which publishers trust them.\n\n" +
    "**Response shape is auth-aware.** Anonymous callers see only `public` agents. " +
    "Authenticated callers on an AAO membership tier with API access also see `members_only` agents. " +
    "Profile owners (callers whose org owns the queried domain) additionally see `private` agents. " +
    "This is the primary mechanism by which AAO membership unlocks deeper registry visibility. " +
    "`agent_visibility_summary` always reports public and members-only registration counts, independent " +
    "of caller authorization and `scope`, so `agents: []` is not ambiguous with no discoverable registrations. " +
    "Private registrations are excluded so their existence remains visible only to the profile owner.\n\n" +
    "**`scope` bucket filter.** Callers can opt INTO a single visibility bucket (or the full " +
    "union) regardless of what their auth would otherwise unlock — useful for picker UIs that " +
    "want exactly one slice (e.g. anonymous-equivalent, members-only catalog, owner's private " +
    "drafts). `scope` only narrows; it never escalates (e.g. `scope=member` on an explorer or " +
    "anonymous caller silently returns public only).\n\n" +
    "**Member level visibility.** When the profile owner has set their member card to public " +
    "(`is_public=true`), the `member` object additionally carries `is_founding_member` (boolean) " +
    "plus `membership_tier` (raw enum) and `membership_tier_label` (e.g. `Professional`, `Partner`, " +
    "`Leader`) when the org has a resolvable tier. Founding Member is orthogonal to tier — founding " +
    "orgs typically display both. For private profiles these fields are absent.",
  tags: ["Authorization Lookups"],
  request: {
    query: z.object({
      domain: z.string().openapi({ example: "pubmatic.com" }),
      scope: z.enum(["public", "member", "private", "all"]).optional().openapi({
        description:
          "Visibility bucket filter for returned agents. One value per agent-visibility enum " +
          "value plus a catch-all. Each bucket is still gated by auth — `scope` can only narrow, " +
          "never escalate.\n\n" +
          "- `public` → only `visibility=public` agents.\n" +
          "- `member` → public + members_only (members_only is gated on caller's tier; anonymous " +
          "or explorer-tier callers silently fall through to public-only rather than 403).\n" +
          "- `private` → only `visibility=private`. Private agents are visible only to the profile " +
          "owner; non-owners get an empty list.\n" +
          "- Omitted or `all` → tier-aware full unlock: public + members_only for API-tier " +
          "members + private for the profile owner.\n\n" +
          "Unknown values return 400 — a silent coerce to `all` could leak data the caller " +
          "explicitly tried to scope away from.",
        example: "member",
      }),
    }),
  },
  responses: {
    200: { description: "Operator lookup result", content: { "application/json": { schema: OperatorLookupResultSchema } } },
    400: { description: "Missing or invalid domain, or unknown scope value", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/publisher",
  operationId: "lookupPublisher",
  summary: "Publisher lookup",
  description:
    "Given a domain, returns the inventory this entity publishes and which agents it authorizes.\n\n" +
    "**This endpoint is unauthenticated and returns the same response shape for every caller.** " +
    "Compare to `/api/registry/operator`, where AAO membership tier and profile ownership unlock " +
    "additional agent visibility (`members_only`, `private`). AAO membership does not change the " +
    "`/publisher` response today.\n\n" +
    "**Property source precedence:** publisher-attested adagents.json properties win first. When no " +
    "publisher-attested adagents properties exist for the domain, brand.json properties supplement and " +
    "override lower-trust rows, followed by approved community catalogs, then crawler-discovered rows. " +
    "Each property carries a `source` field (`adagents_json` / `brand_json` / `community` / `discovered`).\n\n" +
    "**Per-agent rollup:** each entry in `authorized_agents` may carry `properties_authorized` + " +
    "`properties_total` + `publisher_wide`. The rollup is suppressed (fields absent) when (a) properties " +
    "are entirely brand.json-hydrated — no adagents.json claim has been made — or (b) the publisher has " +
    "more than 50 authorized agents (above-cap entries are returned without rollup; `rollup_truncated` " +
    "is set with `{ cap, total_agents }`). Use `/api/registry/publisher/authorization?domain=X&agent=Y` " +
    "for the per-agent count when the index rollup is absent.",
  tags: ["Authorization Lookups"],
  request: {
    query: z.object({
      domain: z.string().openapi({ example: "voxmedia.com" }),
      include: z.literal("placements").optional().openapi({ description: "Set to placements to include eligibility-oriented placement summaries with resolved canonical format options." }),
    }),
  },
  responses: {
    200: { description: "Publisher lookup result", content: { "application/json": { schema: PublisherLookupResultSchema } } },
    400: { description: "Missing domain", content: { "application/json": { schema: ErrorSchema } } },
    503: {
      description: "Publisher lookup exceeded its bounded read deadline",
      content: { "application/json": { schema: z.object({
        error: z.string(),
        code: z.literal("publisher_lookup_timeout"),
        retry_after: z.number().int(),
      }) } },
    },
  },
});

const PublisherAdagentsRevalidationResultSchema = z.object({
  domain: z.string(),
  adagents_valid: z.boolean(),
  checked_at: z.string().datetime(),
  error: z.string().optional(),
  issues: z.object({
    errors: z.array(z.object({
      field: z.string(),
      message: z.string(),
      severity: z.literal("error"),
    })),
    warnings: z.array(z.object({
      field: z.string(),
      message: z.string(),
      suggestion: z.string().optional(),
    })),
  }).optional(),
  properties_count: z.number().int().nonnegative().optional(),
  authorized_agents_count: z.number().int().nonnegative().optional(),
  status_code: z.number().int().min(100).max(599).optional(),
  response_bytes: z.number().int().nonnegative().optional(),
  resolved_url: z.string().optional(),
  discovery_method: z.enum(["direct", "authoritative_location", "ads_txt_managerdomain", "adagents_authoritative"]).optional(),
  manager_domain: z.string().optional(),
});

const BrandForceCrawlResultSchema = z.object({
  domain: z.string(),
  previous_source: z.enum(["hosted", "brand_json", "community", "enriched", "stub"]).nullable(),
  new_source: z.enum(["hosted", "brand_json", "community", "enriched", "stub"]).nullable(),
  previous_source_type: z.enum(["brand_json", "community", "enriched", "stub"]).nullable(),
  new_source_type: z.enum(["brand_json", "community", "enriched", "stub"]).nullable(),
  promoted: z.boolean().openapi({
    description: "True when the crawl replaced lower-trust stored evidence with live brand.json evidence.",
  }),
  brand_json_found: z.boolean(),
  live_variant: z.enum(["authoritative_location", "house_redirect", "brand_agent", "house_portfolio", "brand_canonical"]).nullable(),
  has_manifest: z.boolean(),
  checked_at: z.string().datetime(),
});

registry.registerPath({
  method: "post",
  path: "/api/registry/publisher/{domain}/adagents/revalidate",
  operationId: "revalidatePublisherAdagents",
  summary: "Revalidate publisher adagents.json",
  description:
    "Admin-only endpoint for support/operator tooling to synchronously fetch a publisher's live `/.well-known/adagents.json`, run the registry validator, persist the refreshed verdict and fetch metadata, and return the validation result. `force=true` is accepted for operator tooling; the current validator always fetches the live origin.\n\n**Rate limits:** 5 minutes per domain, 30 requests per user per hour.",
  tags: ["Authorization Lookups"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      domain: z.string().openapi({ example: "publisher.example" }),
    }),
    query: z.object({
      force: z.enum(["true", "1"]).optional().openapi({ description: "Accepted for tooling compatibility; live origin validation is always performed." }),
    }),
  },
  responses: {
    200: { description: "Revalidation result", content: { "application/json": { schema: PublisherAdagentsRevalidationResultSchema } } },
    400: { description: "Invalid domain format, private IP, or unresolvable domain", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Admin access required", content: { "application/json": { schema: ErrorSchema } } },
    429: {
      description: "Rate limit exceeded",
      headers: z.object({
        "Retry-After": z.string().openapi({ description: "Seconds to wait before retrying" }),
      }),
      content: {
        "application/json": {
          schema: z.object({
            error: z.string(),
            retry_after: z.number().int().openapi({ description: "Seconds to wait before retrying" }),
          }),
        },
      },
    },
    503: {
      description: "Publisher crawl is temporarily busy, or administrator authorization could not be checked",
      headers: z.object({
        "Retry-After": z.string().openapi({ description: "Seconds to wait before retrying" }),
      }),
      content: {
        "application/json": {
          schema: z.union([RegistryAdminAuthorizationUnavailableSchema, z.object({
            error: z.string(),
            code: z.literal("publisher_crawl_busy"),
            retry_after: z.number().int().openapi({ description: "Seconds to wait before retrying" }),
          })]),
        },
      },
    },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/registry/brand/{domain}/force-crawl",
  operationId: "forceBrandCrawl",
  summary: "Force a synchronous brand.json crawl",
  description:
    "Admin-only support endpoint that fetches a domain's live `/.well-known/brand.json`, persists valid origin evidence, and returns the before/after state. A verified owner remains labeled `source: hosted` because that field describes identity provenance; `new_source_type: brand_json` and `promoted: true` confirm that live origin evidence was adopted.\n\n**Rate limits:** 5 minutes per domain, 30 requests per user per hour.",
  tags: ["Brand Discovery"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      domain: z.string().openapi({ example: "brand.example" }),
    }),
  },
  responses: {
    200: { description: "Synchronous crawl result", content: { "application/json": { schema: BrandForceCrawlResultSchema } } },
    400: { description: "Invalid domain format, private IP, or unresolvable domain", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Admin access required", content: { "application/json": { schema: ErrorSchema } } },
    429: {
      description: "Rate limit exceeded",
      content: {
        "application/json": {
          schema: z.object({
            error: z.string(),
            retry_after: z.number().int(),
          }),
        },
      },
    },
    500: { description: "Crawl failed", content: { "application/json": { schema: ErrorSchema } } },
    503: {
      description: "Administrator authorization could not be checked",
      headers: z.object({ "Retry-After": z.string() }),
      content: { "application/json": { schema: RegistryAdminAuthorizationUnavailableSchema } },
    },
  },
});

const BrandRefreshSnapshotSchema = z.object({
  manifest_hash: z.string().nullable().openapi({
    description: "sha256 of the stored manifest with object keys sorted; null when no manifest is stored.",
  }),
  brand_name: z.string().nullable(),
  logo_urls: z.array(z.string()).openapi({
    description: "Every `logos[].url` in the stored manifest, in document order, capped at 50.",
  }),
  last_validated: z.string().datetime().nullable(),
});

const BrandRefreshResultSchema = z.object({
  domain: z.string(),
  status: z.enum(["refreshed", "not_applicable", "origin_unavailable", "origin_invalid"]).openapi({
    description: "`refreshed`: the origin's brand.json was accepted and stored. `origin_unavailable` / `origin_invalid`: the origin served no document or an invalid one, and the stored record was kept. `not_applicable`: the record is not sourced from the brand's own brand.json; see `reason`.",
  }),
  changed: z.boolean().openapi({
    description: "True when the stored manifest hash or brand name differs after the refresh.",
  }),
  reason: z.enum(["no_registry_row", "not_public", "hosted", "community", "enriched", "stub"]).optional(),
  message: z.string().optional(),
  source: z.string().nullable().openapi({ description: "Registry source of the record before the refresh." }),
  live_variant: z.enum(["authoritative_location", "house_redirect", "brand_agent", "house_portfolio", "brand_canonical"]).nullable(),
  before: BrandRefreshSnapshotSchema.nullable(),
  after: BrandRefreshSnapshotSchema.nullable(),
  cache_entries_evicted: z.number().int(),
  checked_at: z.string().datetime(),
});

registry.registerPath({
  method: "post",
  path: "/api/brands/{domain}/refresh",
  operationId: "refreshBrandJson",
  summary: "Re-read a brand's own brand.json now",
  description:
    "Fetches the domain's live `/.well-known/brand.json` through the same validation, persistence and relationship-trust path as the scheduled crawler, stores it when valid, drops the cached verdicts for the domain, and returns the stored record before and after. It only re-reads the document the brand itself publishes, so any authenticated caller may use it. Applies to records with `source: brand_json`; hosted, community, enriched and stub records return `status: not_applicable` with the reason. An unreachable or invalid origin leaves the stored record unchanged.\n\n**Rate limits:** 5 minutes per domain, 30 requests per user per hour.",
  tags: ["Brand Discovery"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      domain: z.string().openapi({ example: "brand.example" }),
    }),
  },
  responses: {
    200: { description: "Refresh outcome", content: { "application/json": { schema: BrandRefreshResultSchema } } },
    400: { description: "Invalid domain format, private IP, or unresolvable domain", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    429: {
      description: "Rate limit exceeded",
      headers: z.object({ "Retry-After": z.string() }),
      content: {
        "application/json": {
          schema: z.object({
            error: z.string(),
            retry_after: z.number().int(),
          }),
        },
      },
    },
    500: { description: "Refresh failed", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/publisher/authorization",
  operationId: "lookupPublisherAgentAuthorization",
  summary: "Per-agent authorization rollup",
  description:
    "Returns whether a given agent is authorized for a publisher domain and how many of the publisher's properties it can sell. When the agent has property-level authorization rows, the count is the intersection with the publisher's property set; when it only has a publisher-wide row, the count equals the total. Returns 404 when the agent has no authorization (publisher-wide or property-level) for the domain.",
  tags: ["Authorization Lookups"],
  request: {
    query: z.object({
      domain: z.string().openapi({ example: "voxmedia.com" }),
      agent: z.string().openapi({ example: "https://sales.pubmatic.com/mcp" }),
    }),
  },
  responses: {
    200: {
      description: "Authorization rollup",
      content: {
        "application/json": {
          schema: z.object({
            publisher_domain: z.string(),
            agent_url: z.string(),
            authorized: z.number().int().nonnegative().openapi({ description: "Count of publisher's properties the agent can sell." }),
            total: z.number().int().nonnegative().openapi({ description: "Total properties the publisher exposes." }),
            publisher_wide: z.boolean().openapi({ description: "True when the agent has only a publisher-wide authorization (no property-level rows). In that case `authorized` equals `total`." }),
            source: z.enum(["adagents_json", "agent_claim"]),
            authorized_for: z.string().optional(),
            unauthorized_properties: z.array(z.object({
              id: z.string().optional(),
              name: z.string().optional(),
              type: z.string().optional(),
            })).openapi({ description: "Properties the agent is NOT authorized for. Empty when publisher_wide is true." }),
          }),
        },
      },
    },
    400: { description: "Missing domain or agent", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "No authorization record for this agent on this publisher", content: { "application/json": { schema: ErrorSchema } } },
    503: {
      description: "Publisher authorization lookup exceeded its bounded read deadline",
      content: { "application/json": { schema: z.object({
        error: z.string(),
        code: z.literal("publisher_lookup_timeout"),
        retry_after: z.number().int(),
      }) } },
    },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/registry/validate/product-authorization",
  operationId: "validateProductAuthorization",
  summary: "Validate product property coverage",
  description:
    "Checks whether an agent covers a product's publisher_properties. This endpoint does not validate collection, placement, country, or time qualifiers and must not be used as full product authorization proof; validate those qualifiers against the publisher's authoritative adagents.json.",
  tags: ["Authorization Lookups"],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            agent_url: z.string(),
            publisher_properties: z.array(PublisherPropertySelectorSchema),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: "Publisher-property coverage result", content: { "application/json": { schema: z.object({ agent_url: z.string(), authorized: z.boolean(), validation_scope: z.literal("publisher_properties_only"), checked_at: z.string() }).passthrough() } } },
  },
});

const SupplyPathLegSchema = z
  .object({
    ok: z.boolean(),
    failure: z.string().optional().openapi({ description: "Machine-readable reason this leg failed. Absent when ok." }),
    detail: z.string().optional().openapi({ description: "Human-readable diagnosis for the failing (or notable) leg." }),
  })
  .passthrough();

const VerifySupplyPathRequestSchema = z.object({
  owner_domain: z.string().min(1).openapi({ description: "Channel owner's publisher domain — where the canonical collection is declared." }),
  host_domain: z.string().min(1).openapi({ description: "Host publisher domain — where the carrying property (e.g. CTV app) is declared." }),
  agent_url: z.string().min(1).openapi({ description: "Sales agent URL the buyer would transact with. Canonicalized server-side." }),
  collection_id: z.string().min(1).max(256).refine(value => value.trim().length > 0).optional().openapi({ description: "Owner-assigned collection ID. Omit to verify the path at domain level (bulk deals)." }),
});

registry.registerPath({
  method: "post",
  path: "/api/registry/verify/supply-path",
  operationId: "verifySupplyPath",
  summary: "Verify an owner-sold supply path",
  description:
    "Joins the owner's and host's cached adagents.json manifests (plus the host's ads.txt/app-ads.txt " +
    "inventorypartnerdomain lines when needed) and returns the verification state of one owner-sold " +
    "carriage path, leg by leg. States follow the documented ladder: verified_owner_sold (host " +
    "adagents.json authorizes the agent for the host property, collection-scoped), host_delegated " +
    "(ads.txt inventorypartnerdomain + owner-side declarations, policy-gated), owner_attested " +
    "(owner distribution claim only — discovery, never authorization), unverified. The response is " +
    "evidence-bearing so callers can reproduce the verdict from the authoritative files; the registry " +
    "cache is a convenience, not the trust root. For a live-fetch check of a file you just changed, " +
    "use POST /api/adagents/validate.",
  tags: ["Authorization Lookups"],
  request: {
    body: { content: { "application/json": { schema: VerifySupplyPathRequestSchema } } },
  },
  responses: {
    200: {
      description: "Supply-path verification verdict with per-leg evidence",
      content: {
        "application/json": {
          schema: z.object({
            semantics_version: z.literal("1").openapi({ description: "Canonical supply-path evaluator semantics; pinned by the shared supply-path golden vectors." }),
            resolved_collection_id: z.string().optional().openapi({ description: "Concrete collection chosen for the complete path, including domain-level inquiries." }),
            state: z.enum(["verified_owner_sold", "host_delegated", "owner_attested", "unverified"]),
            legs: z.object({
              owner_collection_declared: SupplyPathLegSchema,
              owner_distribution_carriage: SupplyPathLegSchema,
              owner_agent_declared: SupplyPathLegSchema,
              host_authorization: SupplyPathLegSchema,
              inventory_partner_domain: SupplyPathLegSchema,
            }),
            owner_domain: z.string(),
            host_domain: z.string(),
            agent_url: z.string(),
            collection_id: z.string().optional(),
            sources: z.object({
              owner_fetched_at: z.string().datetime().nullable(),
              host_fetched_at: z.string().datetime().nullable(),
              owner_resolved_url: z.string().nullable(),
              host_resolved_url: z.string().nullable(),
              owner_adagents_url: z.string(),
              host_adagents_url: z.string(),
              cached: z.boolean().openapi({ description: "true: manifests came from the registry's crawl cache. Re-derive from the URLs above for enforcement." }),
            }),
            checked_at: z.string(),
          }).passthrough(),
        },
      },
    },
    400: { description: "Invalid request body or uncanonicalizable domain" },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/registry/expand/product-identifiers",
  operationId: "expandProductIdentifiers",
  summary: "Expand product identifiers",
  description: "Expand publisher_properties selectors into concrete property identifiers for caching.",
  tags: ["Authorization Lookups"],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            agent_url: z.string(),
            publisher_properties: z.array(PublisherPropertySelectorSchema),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Expanded identifiers",
      content: {
        "application/json": {
          schema: z.object({
            agent_url: z.string(),
            properties: z.array(z.unknown()),
            identifiers: z.array(z.object({ type: z.string(), value: z.string(), property_id: z.string(), publisher_domain: z.string() })),
            property_count: z.number().int(),
            identifier_count: z.number().int(),
            generated_at: z.string(),
          }),
        },
      },
    },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/validate/property-authorization",
  operationId: "validatePropertyAuthorization",
  summary: "Property authorization check",
  description: "Quick check if a property identifier is authorized for an agent. Optimized for real-time ad request validation.",
  tags: ["Authorization Lookups"],
  request: {
    query: z.object({
      agent_url: z.string(),
      identifier_type: z.string(),
      identifier_value: z.string(),
    }),
  },
  responses: {
    200: { description: "Authorization result", content: { "application/json": { schema: z.object({ agent_url: z.string(), identifier_type: z.string(), identifier_value: z.string(), authorized: z.boolean(), checked_at: z.string() }).passthrough() } } },
  },
});

// Validation Tools
registry.registerPath({
  method: "post",
  path: "/api/adagents/validate",
  operationId: "validateAdagents",
  summary: "Validate adagents.json",
  description: "Validate a domain's adagents.json file and optionally validate referenced agent cards.",
  tags: ["Validation Tools"],
  request: { body: { content: { "application/json": { schema: z.object({ domain: z.string() }) } } } },
  responses: {
    200: { description: "Validation result", content: { "application/json": { schema: z.object({ success: z.boolean(), data: z.object({ domain: z.string(), found: z.boolean(), validation: z.unknown(), agent_cards: z.unknown().optional() }), timestamp: z.string() }) } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/adagents/create",
  operationId: "createAdagents",
  summary: "Generate adagents.json",
  description: "Generate a valid adagents.json file from authorized agents and/or catalog content. `authorized_agents` may be empty for a catalog-only community mirror that publishes formats/properties/placements for a platform that has not adopted AdCP.",
  tags: ["Validation Tools"],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            authorized_agents: z.array(AdagentsAuthorizedAgentSchema),
            include_schema: z.boolean().optional(),
            include_timestamp: z.boolean().optional(),
            properties: z.array(z.unknown()).optional(),
            catalog_etag: z.string().optional(),
            formats: z.array(z.unknown()).optional(),
            placements: z.array(z.unknown()).optional(),
            placement_tags: z.record(z.string(), z.unknown()).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: "Generated adagents.json", content: { "application/json": { schema: CreateAdagentsResponseSchema } } },
  },
});

// Community Mirrors
registry.registerPath({
  method: "get",
  path: "/api/registry/mirror-proposals",
  operationId: "listCommunityMirrorProposals",
  summary: "List community mirror proposals",
  description:
    "List the caller's own community-mirror proposals. Registry moderators and AgenticAdvertising.org administrators see the review queue and may filter by status; their default is `pending`.",
  tags: ["Community Mirrors"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    query: z.object({
      status: z.enum(["pending", "approved", "rejected"]).optional(),
      review_queue: z.enum(["true", "false"]).optional().openapi({
        description: "Set to `true` for the cross-organization moderator queue; non-moderators receive 403.",
      }),
      limit: z.number().int().max(50).optional(),
      offset: z.number().int().optional(),
    }),
  },
  responses: {
    200: { description: "Community mirror proposal list", content: { "application/json": { schema: CommunityMirrorProposalListResponseSchema } } },
    400: { description: "Invalid status", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Moderator access required for the review queue", content: { "application/json": { schema: ErrorSchema } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: RateLimitErrorSchema } } },
    500: { description: "Failed to list proposals", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/mirror-proposals/{id}",
  operationId: "getCommunityMirrorProposal",
  summary: "Get community mirror proposal",
  description:
    "Fetch a proposal owned by the caller. Registry moderators and AgenticAdvertising.org administrators may fetch any proposal.",
  tags: ["Community Mirrors"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: { params: z.object({ id: z.string().uuid() }) },
  responses: {
    200: { description: "Community mirror proposal", content: { "application/json": { schema: CommunityMirrorProposalGetResponseSchema } } },
    400: { description: "Invalid proposal identifier", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Proposal not found or not visible to the caller", content: { "application/json": { schema: ErrorSchema } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: RateLimitErrorSchema } } },
    500: { description: "Failed to read proposal", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/registry/mirror-proposals/{id}/approve",
  operationId: "approveCommunityMirrorProposal",
  summary: "Approve community mirror proposal",
  description:
    "Approve and atomically publish a pending proposal. Requires a registry moderator or AgenticAdvertising.org administrator.",
  tags: ["Community Mirrors"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({ id: z.string().uuid() }),
    body: { required: true, content: { "application/json": { schema: CommunityMirrorProposalReviewRequestSchema } } },
  },
  responses: {
    200: { description: "Proposal approved and mirror published", content: { "application/json": { schema: CommunityMirrorProposalApprovalResponseSchema } } },
    400: { description: "Invalid identifier, review body, or stale schema conformance", content: { "application/json": { schema: CommunityMirrorPublishErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Reviewer role required", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Proposal not found", content: { "application/json": { schema: ErrorSchema } } },
    409: { description: "Proposal changed after review, its base mirror is stale, or it was already reviewed", content: { "application/json": { schema: ErrorSchema } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: RateLimitErrorSchema } } },
    500: { description: "Failed to approve proposal", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/registry/mirror-proposals/{id}/reject",
  operationId: "rejectCommunityMirrorProposal",
  summary: "Reject community mirror proposal",
  description:
    "Reject a pending proposal with reviewer notes. Requires a registry moderator or AgenticAdvertising.org administrator.",
  tags: ["Community Mirrors"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({ id: z.string().uuid() }),
    body: { required: true, content: { "application/json": { schema: CommunityMirrorProposalRejectRequestSchema } } },
  },
  responses: {
    200: { description: "Proposal rejected", content: { "application/json": { schema: CommunityMirrorProposalDecisionResponseSchema } } },
    400: { description: "Invalid identifier or review body", content: { "application/json": { schema: CommunityMirrorPublishErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Reviewer role required", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Proposal not found", content: { "application/json": { schema: ErrorSchema } } },
    409: { description: "Proposal changed after review or was already reviewed", content: { "application/json": { schema: ErrorSchema } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: RateLimitErrorSchema } } },
    500: { description: "Failed to reject proposal", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/mirrors",
  operationId: "listCommunityMirrors",
  summary: "List community mirrors",
  description:
    "List persisted catalog-only adagents.json community mirrors. The list projection includes presence and freshness metadata but omits the full `adagents_json` body; fetch a platform-specific mirror for the full document.",
  tags: ["Community Mirrors"],
  request: {
    query: z.object({
      limit: z.number().int().optional().openapi({
        description: "Maximum mirrors to return. The service defaults to 100 and clamps values to the 1-500 range.",
      }),
      offset: z.number().int().optional().openapi({
        description: "Zero-based result offset. Defaults to 0; negative values are clamped to 0.",
      }),
    }),
  },
  responses: {
    200: { description: "Community mirror list", content: { "application/json": { schema: CommunityMirrorListResponseSchema } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: RateLimitErrorSchema } } },
    500: { description: "Failed to list community mirrors", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/mirrors/{platform}",
  operationId: "getCommunityMirror",
  summary: "Get community mirror",
  description:
    "Fetch one persisted community mirror by platform. A present mirror returns the platform metadata plus the stored catalog-only `adagents_json` document; absent mirrors return 404.",
  tags: ["Community Mirrors"],
  request: {
    params: z.object({
      platform: z.string().regex(/^[a-z0-9_-]{1,64}$/).openapi({
        description: "Lowercase platform identifier.",
        example: "example_platform",
      }),
    }),
  },
  responses: {
    200: { description: "Community mirror", content: { "application/json": { schema: CommunityMirrorGetResponseSchema } } },
    400: { description: "Invalid platform identifier", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Community mirror not found", content: { "application/json": { schema: ErrorSchema } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: RateLimitErrorSchema } } },
    500: { description: "Failed to read community mirror", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/registry/mirrors/{platform}",
  operationId: "publishCommunityMirror",
  summary: "Publish or propose community mirror",
  description:
    "Submit a catalog-only adagents.json community mirror. Registry moderators and AgenticAdvertising.org administrators publish immediately; other authenticated organization callers create or refresh a pending proposal and receive HTTP 202. Contributor proposals are limited to 1 MiB and 2,000 catalog items. The service validates the assembled document against adagents.json, forces `authorized_agents: []`, and regenerates `$schema` and `last_updated`.",
  tags: ["Community Mirrors"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      platform: z.string().regex(/^[a-z0-9_-]{1,64}$/).openapi({
        description: "Lowercase platform identifier.",
        example: "example_platform",
      }),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: CommunityMirrorPublishRequestSchema,
        },
      },
    },
  },
  responses: {
    200: { description: "Community mirror published", content: { "application/json": { schema: CommunityMirrorPublishResponseSchema } } },
    202: { description: "Community mirror proposal accepted for review", content: { "application/json": { schema: CommunityMirrorProposalSubmissionResponseSchema } } },
    400: { description: "Invalid platform, request body, or adagents.json conformance failure", content: { "application/json": { schema: CommunityMirrorPublishErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Organization context required for community proposals", content: { "application/json": { schema: ErrorSchema } } },
    413: { description: "Proposal body or catalog item count exceeds the contributor limit", content: { "application/json": { schema: ErrorSchema } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: RateLimitErrorSchema } } },
    500: { description: "Failed to publish community mirror", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/registry/mirrors/{platform}",
  operationId: "deleteCommunityMirror",
  summary: "Delete community mirror",
  description:
    "Delete a persisted community mirror and retire derived publisher-domain catalog rows. Requires a registry moderator or AgenticAdvertising.org admin. Without `force=true`, the service refuses to delete a mirror that has not first published a `superseded_by` migration URL.",
  tags: ["Community Mirrors"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      platform: z.string().regex(/^[a-z0-9_-]{1,64}$/).openapi({
        description: "Lowercase platform identifier.",
        example: "example_platform",
      }),
    }),
    query: z.object({
      force: z.string().optional().openapi({
        description: "Set to `true` to delete a mirror without a `superseded_by` migration URL.",
      }),
    }),
  },
  responses: {
    200: { description: "Community mirror deleted", content: { "application/json": { schema: CommunityMirrorDeleteResponseSchema } } },
    400: { description: "Invalid platform identifier", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Only registry moderators or AgenticAdvertising.org admins can manage community mirrors", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Community mirror not found", content: { "application/json": { schema: ErrorSchema } } },
    409: { description: "Mirror has not been superseded and force was not set", content: { "application/json": { schema: ErrorSchema } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: RateLimitErrorSchema } } },
    500: { description: "Failed to delete community mirror", content: { "application/json": { schema: ErrorSchema } } },
  },
});

// Search
registry.registerPath({
  method: "get",
  path: "/api/search",
  operationId: "search",
  summary: "Search",
  description: "Search across brands, publishers, and properties. Returns up to 5 results per category.",
  tags: ["Search"],
  request: { query: z.object({ q: z.string().min(2) }) },
  responses: {
    200: { description: "Search results", content: { "application/json": { schema: z.object({ brands: z.array(z.unknown()), publishers: z.array(z.unknown()), properties: z.array(z.unknown()) }) } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/manifest-refs/lookup",
  operationId: "lookupManifestRef",
  summary: "Manifest reference lookup",
  description: "Find the best manifest reference (brand.json URL or agent) for a domain.",
  tags: ["Search"],
  request: {
    query: z.object({
      domain: z.string().openapi({ example: "acmecorp.com" }),
      type: z.string().optional().openapi({ example: "brand.json" }),
    }),
  },
  responses: {
    200: {
      description: "Reference lookup result",
      content: {
        "application/json": {
          schema: z.discriminatedUnion("success", [
            z.object({ success: z.literal(true), found: z.literal(true), reference: z.object({ reference_type: z.enum(["url", "agent"]), manifest_url: z.string().nullable(), agent_url: z.string().nullable(), agent_id: z.string().nullable(), verification_status: z.enum(["pending", "valid", "invalid", "unreachable"]) }) }),
            z.object({ success: z.literal(false), found: z.literal(false) }),
          ]),
        },
      },
    },
  },
});

// Agent Probing
registry.registerPath({
  method: "get",
  path: "/api/public/discover-agent",
  operationId: "discoverAgent",
  summary: "Discover agent",
  description: "Probe an agent URL to discover its name, type, supported protocols, and basic statistics.",
  tags: ["Agent Probing"],
  request: { query: z.object({ url: z.string() }) },
  responses: {
    200: { description: "Discovered agent info", content: { "application/json": { schema: z.object({ name: z.string(), description: z.string().optional(), protocols: z.array(z.string()), type: z.string(), tools_count: z.number().int(), tools: z.array(z.object({ name: z.string(), description: z.string().optional() })), stats: z.object({ format_count: z.number().int().optional(), product_count: z.number().int().optional(), publisher_count: z.number().int().optional() }) }) } } },
    504: { description: "Connection timeout", content: { "application/json": { schema: z.object({ error: z.string(), message: z.string() }) } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/public/agent-formats",
  operationId: "getAgentFormats",
  summary: "Get creative-agent format capabilities",
  description: "Fetch get_adcp_capabilities creative.supported_formats[] from a creative agent, falling back to the deprecated list_creative_formats catalog for 3.1-compatible agents.",
  tags: ["Agent Probing"],
  request: { query: z.object({ url: z.string() }) },
  responses: {
    200: { description: "Canonical creative capabilities", content: { "application/json": { schema: z.object({ success: z.boolean(), formats: z.array(z.unknown()) }) } } },
    ...PublicAgentProxyErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/api/public/agent-publishers",
  operationId: "getAgentPublishers",
  summary: "Get agent publisher properties",
  description: "Fetch public list_authorized_properties data from a sales agent.",
  tags: ["Agent Probing"],
  request: { query: z.object({ url: z.string() }) },
  responses: {
    200: { description: "Publisher properties", content: { "application/json": { schema: z.object({ success: z.boolean(), properties: z.array(z.unknown()) }) } } },
    ...PublicAgentProxyErrorResponses,
  },
});

registry.registerPath({
  method: "get",
  path: "/api/public/agent-products",
  operationId: "getAgentProducts",
  summary: "Get agent products",
  description: "Fetch products from a sales agent.",
  tags: ["Agent Probing"],
  request: { query: z.object({ url: z.string() }) },
  responses: {
    200: { description: "Products", content: { "application/json": { schema: z.object({ success: z.boolean(), products: z.array(z.unknown()) }) } } },
    ...PublicAgentProxyErrorResponses,
    422: {
      description: "Agent does not offer public product browsing (no wholesale buying mode, or a buyer account is required)",
      content: { "application/json": { schema: z.object({ error: z.string(), message: z.string() }) } },
    },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/public/validate-publisher",
  operationId: "validatePublisher",
  summary: "Validate publisher",
  description: "Validate a publisher domain's adagents.json and return summary statistics.",
  tags: ["Agent Probing"],
  request: { query: z.object({ domain: z.string().openapi({ example: "examplepub.com" }) }) },
  responses: {
    200: {
      description: "Publisher validation result",
      content: {
        "application/json": {
          schema: z.object({
            valid: z.boolean(),
            domain: z.string(),
            url: z.string().optional(),
            discovery_method: z.enum(["direct", "authoritative_location", "ads_txt_managerdomain"]).openapi({
              description: "How the publisher's adagents.json was discovered. `ads_txt_managerdomain` indicates one-hop delegation via ads.txt MANAGERDOMAIN.",
            }),
            manager_domain: z.string().optional().openapi({
              description: "Manager domain that served the manifest. Present only when discovery_method is ads_txt_managerdomain.",
            }),
            agent_count: z.number().int(),
            property_count: z.number().int(),
            property_type_counts: z.record(z.string(), z.number().int()),
            tag_count: z.number().int(),
            errors: z.array(z.string()).optional(),
            warnings: z.array(z.string()).optional(),
          }),
        },
      },
    },
  },
});

// ── Policy Registry ────────────────────────────────────────────

registry.registerPath({
  method: "get",
  path: "/api/policies/registry",
  operationId: "listPolicies",
  summary: "List policies",
  description:
    "Browse and search the governance policy registry. Returns approved policies with optional filtering by category, enforcement level, jurisdiction, policy category, and governance domain.",
  tags: ["Policy Registry"],
  request: {
    query: z.object({
      search: z.string().optional().openapi({ description: "Full-text search on policy name and description" }),
      category: z.enum(["regulation", "standard"]).optional(),
      enforcement: z.enum(["must", "should", "may"]).optional(),
      jurisdiction: z.string().optional().openapi({ example: "EU", description: "Filter by jurisdiction (includes region alias matching)" }),
      policy_category: z.string().optional().openapi({ example: "age_restricted" }),
      domain: z.string().optional().openapi({ example: "campaign", description: "Filter by governance domain" }),
      limit: z.string().optional().openapi({ type: 'integer', description: "Results per page (default 20, max 1000)" }),
      offset: z.string().optional().openapi({ type: 'integer', description: "Pagination offset (default 0)" }),
    }),
  },
  responses: {
    200: {
      description: "Policy listing with facet stats",
      content: {
        "application/json": {
          schema: z.object({
            policies: z.array(PolicySummarySchema),
            stats: z.object({
              total: z.number().int(),
              regulation: z.number().int(),
              standard: z.number().int(),
            }),
          }),
        },
      },
    },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/policies/resolve",
  operationId: "resolvePolicy",
  summary: "Resolve policy",
  description:
    "Resolve a single policy by ID. Optionally pin to an immutable published version. Registry publications include canonical_content and its RFC 8785 SHA-256 content_digest; a version that was never published returns not found.",
  tags: ["Policy Registry"],
  request: {
    query: z.object({
      policy_id: z.string().openapi({ example: "gdpr_consent" }),
      version: z.string().optional().openapi({ description: "Return null if the current version does not match" }),
    }),
  },
  responses: {
    200: { description: "Policy resolved", content: { "application/json": { schema: PolicySchema } } },
    400: { description: "Missing policy_id", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Policy not found", content: { "application/json": { schema: z.object({ error: z.string(), policy_id: z.string() }) } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/policies/resolve/bulk",
  operationId: "resolvePoliciesBulk",
  summary: "Bulk resolve policies",
  description:
    "Resolve up to 100 policies by ID in a single request. Returns a map of policy_id to Policy (or null if not found).\n\n**Rate limit:** 20 requests per minute per IP address.",
  tags: ["Policy Registry"],
  request: {
    body: { content: { "application/json": { schema: z.object({ policy_ids: z.array(z.string()).min(1).max(100).openapi({ example: ["gdpr_consent", "coppa_children"] }) }) } } },
  },
  responses: {
    200: { description: "Bulk resolution results", content: { "application/json": { schema: z.object({ results: z.record(z.string(), PolicySchema.nullable()) }) } } },
    400: { description: "Invalid request", content: { "application/json": { schema: ErrorSchema } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/policies/history",
  operationId: "getPolicyHistory",
  summary: "Policy revision history",
  description:
    "Retrieve the edit history for a policy. Each revision records who made the change, a summary, and whether it was a rollback.",
  tags: ["Policy Registry"],
  request: {
    query: z.object({
      policy_id: z.string().openapi({ example: "gdpr_consent" }),
      limit: z.string().optional().openapi({ type: 'integer', description: "Results per page (max 100, default 20)" }),
      offset: z.string().optional().openapi({ type: 'integer', description: "Pagination offset (default 0)" }),
    }),
  },
  responses: {
    200: { description: "Revision history", content: { "application/json": { schema: PolicyHistorySchema } } },
    400: { description: "Missing policy_id", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Policy not found", content: { "application/json": { schema: z.object({ error: z.string(), policy_id: z.string() }) } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/policies/save",
  operationId: "savePolicy",
  summary: "Save policy",
  description:
    "Create or update a community-contributed policy. Requires authentication. Registry-sourced and pending-review policies cannot be edited (returns 409). Updates automatically create a revision record.",
  tags: ["Policy Registry"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            policy_id: z.string().openapi({ example: "my_brand_safety", description: "Lowercase alphanumeric with underscores" }),
            version: z.string().openapi({ example: "1.0.0" }),
            name: z.string().openapi({ example: "Acme Corp Brand Safety" }),
            category: z.enum(["regulation", "standard"]),
            enforcement: z.enum(["must", "should", "may"]),
            policy: z.string().openapi({ example: "Ads must not appear adjacent to content depicting violence..." }),
            description: z.string().optional(),
            jurisdictions: z.array(z.string()).optional(),
            region_aliases: z.record(z.string(), z.array(z.string())).optional(),
            policy_categories: z.array(z.string()).optional(),
            channels: z.array(z.string()).optional(),
            effective_date: z.string().optional(),
            sunset_date: z.string().optional(),
            governance_domains: z.array(z.string()).optional(),
            source_url: z.string().optional().openapi({ description: "Must use http:// or https://" }),
            source_name: z.string().optional(),
            guidance: z.string().optional(),
            exemplars: z.object({
              pass: z.array(z.object({ scenario: z.string(), explanation: z.string() })).optional(),
              fail: z.array(z.object({ scenario: z.string(), explanation: z.string() })).optional(),
            }).optional(),
            ext: z.record(z.string(), z.unknown()).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Policy saved",
      content: {
        "application/json": {
          schema: z.object({
            success: z.literal(true),
            message: z.string(),
            policy_id: z.string(),
            revision_number: z.number().int().nullable(),
          }),
        },
      },
    },
    400: { description: "Validation error", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    409: { description: "Cannot edit registry-sourced or pending policy", content: { "application/json": { schema: z.object({ error: z.string(), policy_id: z.string() }) } } },
    429: { description: "Rate limit exceeded", content: { "application/json": { schema: ErrorSchema } } },
  },
});

// Change Feed & Sync
const RegistryFeedFreshnessSchema = z.object({
  generated_at: z.string().datetime().openapi({
    description: "Server timestamp when this feed page was generated.",
  }),
  latest_event_created_at: z.string().datetime().nullable().openapi({
    description: "Newest event creation timestamp currently visible in the feed for the requested type filter. Null when no matching event exists inside retention.",
  }),
  lag_seconds: z.number().int().nonnegative().nullable().openapi({
    description: "Seconds between generated_at and latest_event_created_at. Null when no matching event exists.",
  }),
  retention_days: z.number().int().positive().openapi({
    description: "Number of days the registry retains feed cursors and events.",
  }),
});

// --- Feed event payloads, typed per event family ---------------------------
// The change feed carries one `payload` shape per event family. Typing them
// (rather than an opaque object) lets consumers route on `publisher_domain` /
// `agent_url` without hand-casting. Fields that appear on only some members of
// a family (e.g. `*.merged` carries `alias_rid`/`canonical_rid` in place of
// `identifiers`) are optional on the family schema.

const ComplianceTrackStatusSchema = z.enum(["pass", "fail", "partial", "skip", "silent", "warning", "unknown", "skipped"]);

const ComplianceStoryboardStatusSchema = z
  .object({
    storyboard_id: z.string(),
    status: z.string(),
    steps_passed: z.number().int().nonnegative().optional(),
    step_count: z.number().int().nonnegative().optional(),
    steps_total: z.number().int().nonnegative().optional().openapi({ description: "Deprecated: use step_count, which carries the same value. Removed in 5.0." }),
  })
  .passthrough();

const ChangedFieldsSchema = z.array(z.string()).min(1);

const AgentEventPayloadSchema = z
  .object({
    agent_url: z.string().openapi({ description: "Canonical agent URL; the routing key for agent.* events (agents span many publishers)." }),
    name: z.string().optional(),
    type: z.string().optional(),
    channels: z.array(z.string()).optional(),
    property_types: z.array(z.string()).optional(),
    markets: z.array(z.string()).optional(),
    categories: z.array(z.string()).optional(),
    category_taxonomy: z.string().nullable().optional(),
    tags: z.array(z.string()).optional(),
    delivery_types: z.array(z.string()).optional(),
    format_ids: z.array(z.string()).optional().openapi({ description: "Deprecated 3.x named-format profile projection." }),
    format_kinds: z.array(z.string()).optional(),
    property_count: z.number().int().optional(),
    publisher_count: z.number().int().optional(),
    has_tmp: z.boolean().optional(),
    updated_at: z.string().optional(),
    changed_fields: ChangedFieldsSchema.optional(),
    inventory_profile: z.record(z.string(), z.unknown()).optional().openapi({ description: "On agent.profile_updated: the agent's refreshed inventory profile." }),
    compliance_summary: z.record(z.string(), z.unknown()).optional(),
    previous_status: z.string().optional().openapi({ description: "On agent.compliance_changed: prior compliance/verification status." }),
    current_status: z.string().optional().openapi({ description: "On agent.compliance_changed: new compliance/verification status." }),
    headline: z.string().nullable().optional().openapi({ description: "On agent.compliance_changed: human-readable summary of the compliance transition." }),
    tracks: z.record(z.string(), ComplianceTrackStatusSchema).optional().openapi({ description: "On agent.compliance_changed: map of compliance track id to track status." }),
    storyboards_passing: z.number().int().nonnegative().optional(),
    storyboard_count: z.number().int().nonnegative().optional(),
    storyboards_total: z.number().int().nonnegative().optional().openapi({ description: "Deprecated: use storyboard_count, which carries the same value. Removed in 5.0." }),
    storyboards: z.array(ComplianceStoryboardStatusSchema).optional(),
    role: z.string().optional().openapi({ description: "On agent.verification_earned/lost: verified role affected by the badge transition." }),
    verified_specialisms: z.array(z.string()).optional().openapi({ description: "On agent.verification_earned: specialisms covered by the earned badge." }),
    reason: z.string().optional().openapi({ description: "On agent.verification_lost: reason the badge was revoked." }),
    adcp_version: z.string().optional().openapi({ description: "On agent.verification_earned/lost: AdCP version the badge applies to, when known." }),
  })
  .passthrough()
  .openapi("AgentEventPayload");

const PropertyEventPayloadSchema = z
  .object({
    property_rid: z.string().optional(),
    publisher_domain: z.string().optional().openapi({ description: "Publisher domain that owns the property; the routing key for property.* events." }),
    identifiers: z.array(PropertyIdentifierSchema).optional(),
    classification: z.string().optional(),
    source: z.enum(["authoritative", "enriched", "contributed"]).optional(),
    property: z.record(z.string(), z.unknown()).optional().openapi({ description: "Optional full post-change property object when available." }),
    changed_fields: ChangedFieldsSchema.optional(),
    last_resolved_at: z.string().optional().openapi({ description: "On property.stale: last successful resolution timestamp." }),
    reactivated_at: z.string().optional().openapi({ description: "On property.reactivated: reactivation timestamp when available." }),
    reason: z.string().optional().openapi({ description: "On property.stale: reason the property aged out of active resolution." }),
    alias_rid: z.string().optional().openapi({ description: "On property.merged: the RID merged away." }),
    canonical_rid: z.string().optional().openapi({ description: "On property.merged: the surviving RID." }),
    evidence: z.string().optional(),
  })
  .passthrough()
  .openapi("PropertyEventPayload");

const CollectionEventPayloadSchema = z
  .object({
    collection_rid: z.string().optional(),
    publisher_domain: z.string().optional().openapi({ description: "Publisher domain that owns the collection; the routing key for collection.* events." }),
    collection_id: z.string().nullable().optional(),
    name: z.string().nullable().optional(),
    kind: z.string().nullable().optional(),
    source: z.string().optional(),
    status: z.string().optional(),
    identifiers: z
      .array(z.object({ publisher_domain: z.string(), type: z.string(), value: z.string() }))
      .optional()
      .openapi({ description: "Distribution identifiers; the per-identifier publisher_domain (e.g. youtube.com) is the distribution surface, distinct from the owning publisher_domain above." }),
    collection: z.record(z.string(), z.unknown()).optional().openapi({
      description:
        "Normalized collection body (core/collection.json shape). On authoritative projections, " +
        "third-party distribution[] entries carry a registry-computed `host_confirmed` boolean: " +
        "whether the host's own adagents.json affirmatively names the owning publisher in a " +
        "collections selector reaching the claimed properties. It corroborates the (owner, " +
        "collection, host, properties) path ONLY — it says nothing about the entry's " +
        "identifiers[]. It is derived from the host manifest cached at the owner's last " +
        "projection — never publisher-authored (the origin registry strips publisher-supplied " +
        "values) — so a host that withdraws its grant leaves a stale true until the owner's next " +
        "crawl, and false covers both 'host does not corroborate' and 'host not yet crawled'. " +
        "Absent on community-contributed projections, self-carriage (host == owner) entries, and " +
        "entries past the per-collection annotation cap. Mirrors consuming this feed re-serve " +
        "whatever the feed carried and MUST NOT present the flag as locally verified. Carriage " +
        "remains discovery data; for enforcement use the supply-path verifier or the " +
        "authoritative files.",
    }),
    changed_fields: ChangedFieldsSchema.optional(),
    alias_rid: z.string().optional().openapi({ description: "On collection.merged: the RID merged away." }),
    canonical_rid: z.string().optional().openapi({ description: "On collection.merged: the surviving RID." }),
    evidence: z.string().optional(),
  })
  .passthrough()
  .openapi("CollectionEventPayload");

// JWK shape for publisher-pinned signing keys. Mirrors the canonical
// core schema at static/schemas/source/core/agent-signing-key.json —
// kid + kty required, kty-specific fields (crv/x/y for OKP/EC; n/e for
// RSA) surface for downstream verifiers. `.passthrough()` matches the
// source schema's additionalProperties: true so future JWK params ride
// through without a schema bump.
const SigningKeySchema = z
  .object({
    kid: z.string().openapi({ description: "Key identifier for selecting the correct signing key." }),
    kty: z.string().openapi({ description: "JWK key type, such as 'OKP', 'EC', or 'RSA'." }),
    alg: z.string().optional().openapi({ description: "Expected signing algorithm for this key, such as 'EdDSA' or 'RS256'." }),
    use: z.string().optional().openapi({ description: "Optional JWK use value. Typically 'sig' for signing keys." }),
    crv: z.string().optional().openapi({ description: "Curve name for OKP or EC keys, such as 'Ed25519' or 'P-256'." }),
    x: z.string().optional().openapi({ description: "Base64url-encoded public key x coordinate or public key value for OKP keys." }),
    y: z.string().optional().openapi({ description: "Base64url-encoded public key y coordinate for EC keys." }),
    n: z.string().optional().openapi({ description: "Base64url-encoded RSA modulus." }),
    e: z.string().optional().openapi({ description: "Base64url-encoded RSA public exponent." }),
    revoked_at: z.string().datetime().optional().openapi({
      description:
        "Optional revocation timestamp. When present, verifiers MUST reject any signature produced with this key whose signing epoch is at or after this timestamp. The key may continue to appear in the trust anchor during a grace period so caches that have not yet refreshed still find the key and can evaluate the revocation marker.",
    }),
  })
  .passthrough()
  .openapi("SigningKey");

const AuthorizationEventPayloadSchema = z
  .object({
    id: z.string().uuid().optional().openapi({ description: "Registry authorization row id when the event is backed by a materialized effective authorization row." }),
    agent_url: z.string(),
    agent_url_canonical: z.string().optional().openapi({ description: "Registry-canonicalized form of agent_url for equality checks." }),
    publisher_domain: z.string().openapi({ description: "Publisher domain the authorization applies to; the routing key for authorization.* events." }),
    authorization_type: z.string().optional().openapi({ description: "Present on authorization.granted; authorization.revoked carries only agent_url + publisher_domain." }),
    authorized_for: z.string().nullable().optional(),
    property_ids: z.array(z.string()).optional(),
    property_tags: z.array(z.string()).optional(),
    properties: z.array(z.record(z.string(), z.unknown())).optional(),
    publisher_properties: z.array(z.record(z.string(), z.unknown())).optional(),
    property_rid: z.string().nullable().optional().openapi({ description: "Catalog property_rid for materialized per-property authorization rows. Null for publisher-wide rows." }),
    property_id_slug: z.string().nullable().optional().openapi({ description: "Publisher-local property id for materialized per-property authorization rows." }),
    placement_ids: z.array(z.string()).optional(),
    placement_tags: z.array(z.string()).optional(),
    // Nullable because caa_event_payload emits {"collections": null} on
    // base-row events for unconstrained entries (the common case). A
    // selector without collection_ids is the bulk-grant form.
    collections: z
      .array(z.object({ publisher_domain: z.string(), collection_ids: z.array(z.string()).min(1).optional() }).passthrough())
      .nullable()
      .optional(),
    countries: z.array(z.string()).optional(),
    delegation_type: z.string().optional(),
    exclusive: z.boolean().optional(),
    effective_from: z.string().optional(),
    effective_until: z.string().optional(),
    // Nullable because caa_event_payload emits {"signing_keys": null} on
    // base-row events where the publisher declared no pin (the common case).
    // Absent (undefined) on 'add'-phantom override events which never carry
    // signing_keys. `.nullable().optional()` admits both.
    signing_keys: z.array(SigningKeySchema).nullable().optional(),
    evidence: z.string().optional(),
    disputed: z.boolean().optional(),
    created_by: z.string().nullable().optional(),
    expires_at: z.string().nullable().optional(),
    created_at: z.string().nullable().optional(),
    updated_at: z.string().nullable().optional(),
    override_applied: z.boolean().optional(),
    override_reason: z.string().nullable().optional(),
  })
  .passthrough()
  .openapi("AuthorizationEventPayload");

const PublisherEventPayloadSchema = z
  .object({
    publisher_domain: z.string().optional().openapi({ description: "Publisher domain whose adagents.json was discovered/changed; the routing key for publisher.* events." }),
    domain: z.string().optional().openapi({ description: "Legacy alias for publisher_domain retained for early feed examples." }),
    properties_added: z.number().int().nonnegative().optional(),
    properties_removed: z.number().int().nonnegative().optional(),
    agents_added: z.array(z.string()).optional(),
    agents_removed: z.array(z.string()).optional(),
    agent_count: z.number().int().optional(),
    property_count: z.number().int().optional(),
    collection_count: z.number().int().optional(),
    format_count: z.number().int().nonnegative().optional().openapi({ description: "Number of top-level formats[] declarations after the revision." }),
    placement_count: z.number().int().nonnegative().optional().openapi({ description: "Number of top-level placements[] declarations after the revision." }),
    changed_fields: z.array(z.string()).min(1).optional().openapi({ description: "Semantic top-level adagents.json fields changed by this revision, including formats or placements. Present on newly emitted 3.2 change events." }),
    discovery_method: z.string().optional(),
    manager_domain: z.string().nullable().optional(),
    source: z.string().optional(),
  })
  .passthrough()
  .openapi("PublisherEventPayload");

registry.register(
  "BrandEventPayload",
  z.object({
    domain: z.string().optional().openapi({
      description: "Brand domain; brand.* events are identified by entity_id (the brand) and carry hierarchy context here.",
    }),
    chain: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .openapi({ description: "On brand.resolved/hierarchy_updated: the resolved brand chain (root → leaf)." }),
    ancestor_domains: z.array(z.string()).optional(),
    domains: z.array(z.string()).optional(),
  }),
);

// One arm per event_type, discriminated on `event_type`. Each arm ties the
// literal type to its family payload so consumers narrow `payload` by switching
// on `event_type`.
const feedEventArm = <T extends string>(eventType: T, payload: z.ZodTypeAny) =>
  z.object({
    event_id: z.string().uuid(),
    event_type: z.literal(eventType),
    entity_type: z.string(),
    entity_id: z.string(),
    payload,
    actor: z.string(),
    created_at: z.string().datetime(),
  });

const RegistryFeedEventSchema = z
  .discriminatedUnion("event_type", [
    feedEventArm("agent.discovered", AgentEventPayloadSchema),
    feedEventArm("agent.removed", AgentEventPayloadSchema),
    feedEventArm("agent.profile_updated", AgentEventPayloadSchema),
    feedEventArm("agent.compliance_changed", AgentEventPayloadSchema),
    feedEventArm("agent.verification_earned", AgentEventPayloadSchema),
    feedEventArm("agent.verification_lost", AgentEventPayloadSchema),
    feedEventArm("property.created", PropertyEventPayloadSchema),
    feedEventArm("property.updated", PropertyEventPayloadSchema),
    feedEventArm("property.merged", PropertyEventPayloadSchema),
    feedEventArm("property.stale", PropertyEventPayloadSchema),
    feedEventArm("property.reactivated", PropertyEventPayloadSchema),
    feedEventArm("collection.created", CollectionEventPayloadSchema),
    feedEventArm("collection.updated", CollectionEventPayloadSchema),
    feedEventArm("collection.merged", CollectionEventPayloadSchema),
    feedEventArm("collection.removed", CollectionEventPayloadSchema),
    feedEventArm("authorization.granted", AuthorizationEventPayloadSchema),
    feedEventArm("authorization.revoked", AuthorizationEventPayloadSchema),
    feedEventArm("authorization.modified", AuthorizationEventPayloadSchema),
    feedEventArm("publisher.adagents_changed", PublisherEventPayloadSchema),
    feedEventArm("publisher.adagents_discovered", PublisherEventPayloadSchema),
  ])
  .openapi("RegistryFeedEvent");

const RegistryFeedPageSchema = z.object({
  events: z.array(RegistryFeedEventSchema),
  cursor: z.string().uuid().nullable().openapi({ description: "Pass as cursor in the next request to continue polling" }),
  has_more: z.boolean(),
  freshness: RegistryFeedFreshnessSchema,
});

registry.registerPath({
  method: "get",
  path: "/api/registry/feed",
  operationId: "getRegistryFeed",
  summary: "Registry change feed",
  description:
    "Poll a cursor-based feed of registry changes. Events are ordered by UUID v7 event_id for monotonic cursor progression. The feed retains events for 90 days. The `freshness` object reports when the response was generated, the newest matching event currently visible to the feed, and the resulting feed lag. `publisher.adagents_changed` covers semantic changes in every top-level catalog field, including formats-only and placements-only revisions; new 3.2 events identify them in `payload.changed_fields`.\n\nType filtering supports glob patterns: `property.*` matches `property.created`, `property.updated`, etc.",
  tags: ["Change Feed"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    query: z.object({
      cursor: z.string().uuid().optional().openapi({ description: "Resume after this event ID" }),
      types: z.string().optional().openapi({ description: "Comma-separated event type filters with glob support (e.g. property.*)", example: "property.*,agent.*" }),
      limit: z.coerce.number().int().min(1).max(10000).optional().openapi({ description: "Max events per page (default 100, max 10,000)" }),
    }),
  },
  responses: {
    200: {
      description: "Feed page",
      content: {
        "application/json": {
          schema: RegistryFeedPageSchema,
        },
      },
    },
    400: { description: "Invalid cursor format or type filter", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    410: {
      description: "Cursor expired (older than 90-day retention window)",
      content: {
        "application/json": {
          schema: z.object({
            error: z.literal("cursor_expired"),
            message: z.string(),
          }),
        },
      },
    },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/feed/stream",
  operationId: "streamRegistryFeed",
  summary: "Registry change feed stream",
  description:
    "Subscribe to registry feed pages over Server-Sent Events. This is a push-friendly transport for the same cursor contract as `/api/registry/feed`: clients still persist `cursor`, apply only feed events, and recover from `cursor_expired` by re-bootstrapping. The stream emits `feed` events containing a full feed page, `heartbeat` events while caught up, and `error` before closing when the cursor expires or the server cannot query the feed.",
  tags: ["Change Feed"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    query: z.object({
      cursor: z.string().uuid().optional().openapi({ description: "Resume after this event ID" }),
      types: z.string().optional().openapi({ description: "Comma-separated event type filters with glob support (e.g. property.*)", example: "authorization.*,publisher.adagents_changed" }),
      limit: z.coerce.number().int().min(1).max(10000).optional().openapi({ description: "Max events per SSE feed page (default 100, max 10,000)" }),
      poll_interval_seconds: z.coerce.number().int().min(5).max(60).optional().openapi({ description: "Server-side interval while caught up (default 15 seconds). Backlog pages are sent without waiting." }),
    }),
  },
  responses: {
    200: {
      description: "SSE stream. `event: feed` data validates as a registry feed page.",
      content: {
        "text/event-stream": {
          schema: z.string().openapi({
            description: "Server-Sent Events stream. `feed` events carry JSON matching the RegistryFeedPage schema; `heartbeat` events carry `{ generated_at, cursor }`.",
          }),
        },
      },
    },
    400: { description: "Invalid cursor format, type filter, limit, or poll interval", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    410: { description: "Initial cursor expired", content: { "application/json": { schema: z.object({ error: z.literal("cursor_expired"), message: z.string() }) } } },
  },
});

// ── Authorization sync endpoints (PR 4b-snapshots of #3177) ──────────
// Spec: specs/registry-authorization-model.md:374-401
//
// Two read shapes for verification consumers:
//  1. /api/registry/authorizations — narrow per-agent pull (default for
//     most adopters; one agent's rows fit in a single JSON response).
//  2. /api/registry/authorizations/snapshot — bootstrap for inline
//     verifiers that maintain a local copy. Streams gzipped NDJSON so
//     memory stays bounded as the table grows toward long-run scale
//     (~5M rows, ~150-300 MB on the wire).
//
// X-Sync-Cursor on both responses is the change-feed position consumers
// tail from after applying the response. agent_claim is excluded by
// default (?evidence=adagents_json,agent_claim opt-in) per spec line 391.

const AuthorizationRowSchema = z.object({
  id: z.string().uuid(),
  agent_url: z.string(),
  agent_url_canonical: z.string(),
  property_rid: z.string().uuid().nullable(),
  property_id_slug: z.string().nullable(),
  publisher_domain: z.string().nullable(),
  authorized_for: z.string().nullable(),
  evidence: z.string(),
  disputed: z.boolean(),
  created_by: z.string().nullable(),
  expires_at: z.string().datetime().nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  signing_keys: z.array(SigningKeySchema).nullable().openapi({
    description:
      "Publisher-pinned JWK set (authorized_agents[*].signing_keys) from the source " +
      "adagents.json. Consumers verifying inbound TMP signatures key on kid → JWK. " +
      "Null when the publisher declared no keys; consumers fall back to the " +
      "agent-hosted JWKS per spec R-2 (docs/governance/property/adagents.mdx). " +
      "This is one entry's pin. Rows from the same publisher combine per message " +
      "scope: among the rows that authorize that scope, the publisher pins the agent " +
      "only if every one carries keys, and the pin is the union of their keys " +
      "(docs/governance/property/adagents.mdx#agent-url-matching).",
  }),
  collections: z
    .array(z.object({ publisher_domain: z.string(), collection_ids: z.array(z.string()).min(1).optional() }).passthrough())
    .nullable()
    .openapi({
      description:
        "Collection constraints (authorized_agents[*].collections) from the source " +
        "adagents.json. Null when the entry is unconstrained. When set, the row does " +
        "NOT authorize the property unqualified — consumers MUST scope it to these " +
        "selectors. A selector without collection_ids is a bulk grant for all " +
        "collections declared at that publisher_domain.",
    }),
  override_applied: z.boolean(),
  override_reason: z.string().nullable(),
});

registry.registerPath({
  method: "get",
  path: "/api/registry/authorizations",
  operationId: "getAgentAuthorizations",
  summary: "Per-agent authorization pull",
  description:
    "Default endpoint for verification consumers (DSPs, sales houses, agencies). " +
    "Returns the rows where the requested agent appears as `agent_url` — typically " +
    "≤ a few hundred. Pair with `/api/registry/feed?entity_type=authorization` to " +
    "tail subsequent changes via the `X-Sync-Cursor` header.\n\n" +
    "**evidence** defaults to `adagents_json` only. `agent_claim` is opt-in " +
    "(`?evidence=adagents_json,agent_claim`) to prevent buy-side trust " +
    "misuse — see specs/registry-authorization-model.md.",
  tags: ["Change Feed"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    query: z.object({
      agent_url: z.string().openapi({ description: "Agent URL to look up. Canonicalized server-side per AdCP URL canonicalization: the scheme and host fold, the path does not. Returns the rows whose `agent_url` authorizes it under adagents.json agent URL matching: rows for the same canonical URL, plus rows whose `agent_url` is origin-only (`https://agent.example.com`) for the same canonical origin, which authorize every path at that origin." }),
      include: z.enum(["raw", "effective"]).optional().openapi({ description: "`effective` (default) applies override layer; `raw` reads base table." }),
      evidence: z.string().optional().openapi({ description: "Comma-separated evidence allowlist. Defaults to `adagents_json`.", example: "adagents_json,agent_claim" }),
    }),
  },
  responses: {
    200: {
      description: "Authorization rows for the agent.",
      headers: {
        "X-Sync-Cursor": {
          description: "UUIDv7 cursor for the authorization change feed at snapshot time. Pass to /api/registry/feed?entity_type=authorization&cursor=<value>.",
          schema: { type: "string" },
        },
      },
      content: {
        "application/json": {
          schema: z.object({
            agent_url: z.string(),
            evidence: z.array(z.string()),
            include: z.enum(["raw", "effective"]),
            rows: z.array(AuthorizationRowSchema),
            count: z.number().int(),
          }),
        },
      },
    },
    400: { description: "Validation error (missing/empty agent_url, unknown evidence, unknown include)", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/authorizations/snapshot",
  operationId: "getAgentAuthorizationsSnapshot",
  summary: "Bootstrap snapshot for inline verifiers",
  description:
    "Streams the full effective authorization set as gzipped NDJSON (one JSON " +
    "object per line). Consumers persist `X-Sync-Cursor` and tail " +
    "`/api/registry/feed?entity_type=authorization&cursor=<value>` for deltas.\n\n" +
    "**ETag** is the hash of the X-Sync-Cursor — clients can `If-None-Match` to " +
    "skip a re-pull when nothing has changed. **evidence** defaults to " +
    "`adagents_json` only; long-run wire size ~150 MB gzipped.",
  tags: ["Change Feed"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    query: z.object({
      include: z.enum(["raw", "effective"]).optional().openapi({ description: "`effective` (default) applies override layer; `raw` reads base table." }),
      evidence: z.string().optional().openapi({ description: "Comma-separated evidence allowlist. Defaults to `adagents_json`.", example: "adagents_json,agent_claim" }),
    }),
  },
  responses: {
    200: {
      description: "gzipped NDJSON stream — one authorization row per line.",
      headers: {
        "X-Sync-Cursor": {
          description: "UUIDv7 cursor for the authorization change feed at snapshot time.",
          schema: { type: "string" },
        },
        ETag: {
          description: "Hash of X-Sync-Cursor; clients can If-None-Match.",
          schema: { type: "string" },
        },
        "Content-Encoding": {
          description: "gzip",
          schema: { type: "string" },
        },
      },
      content: {
        "application/x-ndjson": {
          schema: z.string().openapi({ description: "Newline-delimited JSON, gzip-compressed." }),
        },
      },
    },
    304: { description: "Not modified — cursor unchanged from If-None-Match." },
    400: { description: "Validation error (unknown evidence, unknown include)", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/agents/search",
  operationId: "searchAgentProfiles",
  summary: "Search agent inventory profiles",
  description:
    "Search agents by inventory profile — channels, markets, content categories, property types, and more. Filters use AND across dimensions and OR within a dimension. Results are ranked by relevance score.",
  tags: ["Agent Discovery"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    query: z.object({
      channels: z.string().optional().openapi({ description: "Comma-separated channel filter", example: "ctv,olv" }),
      property_types: z.string().optional().openapi({ description: "Comma-separated property type filter", example: "ctv_app,website" }),
      markets: z.string().optional().openapi({ description: "Comma-separated market/country code filter", example: "US,GB" }),
      categories: z.string().optional().openapi({ description: "Comma-separated IAB content category filter", example: "IAB-7,IAB-7-1" }),
      tags: z.string().optional().openapi({ description: "Comma-separated tag filter", example: "premium" }),
      delivery_types: z.string().optional().openapi({ description: "Comma-separated delivery type filter", example: "guaranteed,programmatic" }),
      has_tmp: z.enum(["true", "false"]).optional().openapi({ description: "Require TMP support" }),
      min_properties: z.coerce.number().int().min(0).optional().openapi({ description: "Minimum number of properties in inventory" }),
      cursor: z.string().optional().openapi({ description: "Pagination cursor from a previous response" }),
      limit: z.coerce.number().int().min(1).max(200).optional().openapi({ description: "Max results per page (default 50, max 200)" }),
    }),
  },
  responses: {
    200: {
      description: "Search results ranked by relevance",
      content: {
        "application/json": {
          schema: z.object({
            results: z.array(z.object({
              agent_url: z.string().url(),
              channels: z.array(z.string()),
              property_types: z.array(z.string()),
              markets: z.array(z.string()),
              categories: z.array(z.string()),
              tags: z.array(z.string()),
              delivery_types: z.array(z.string()),
              format_kinds: z.array(z.string()).openapi({ description: "Canonical format kinds present in this agent's indexed inventory profile" }),
              property_count: z.number().int(),
              publisher_count: z.number().int(),
              has_tmp: z.boolean(),
              category_taxonomy: z.string().nullable(),
              relevance_score: z.number(),
              matched_filters: z.array(z.string()),
              updated_at: z.string().datetime(),
            })),
            cursor: z.string().nullable(),
            has_more: z.boolean(),
          }),
        },
      },
    },
    400: { description: "Invalid cursor or parameter", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/registry/crawl-request",
  operationId: "requestCrawl",
  summary: "Request domain re-crawl",
  description:
    "Persist a durable re-crawl request for a publisher domain after updating adagents.json. Returns 202 only after the request is committed to the queue. Use the returned `crawl_request_id` with the status endpoint to observe completion.\n\n**Rate limits:** 5 minutes per domain, 30 requests per user per hour.",
  tags: ["Agent Discovery"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            domain: z.string().openapi({ example: "examplepub.com", description: "Publisher domain to re-crawl" }),
          }),
        },
      },
    },
  },
  responses: {
    202: {
      description: "Crawl request accepted",
      content: {
        "application/json": {
          schema: z.object({
            message: z.literal("Crawl request accepted"),
            domain: z.string(),
            crawl_request_id: z.string().uuid().openapi({
              description: "Durable request ID for lifecycle logs and status lookup; acceptance is not completion.",
            }),
          }),
        },
      },
    },
    400: { description: "Invalid domain format, private IP, or unresolvable domain", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    503: {
      description: "The durable crawl queue is temporarily unavailable; the request was not accepted",
      headers: z.object({
        "Retry-After": z.string().openapi({ description: "Seconds to wait before retrying" }),
      }),
      content: {
        "application/json": {
          schema: z.object({
            error: z.string(),
            code: z.enum(["crawl_queue_unavailable", "crawl_queue_at_capacity"]),
            retry_after: z.number().int(),
          }),
        },
      },
    },
    429: {
      description: "Rate limit exceeded",
      content: {
        "application/json": {
          schema: z.object({
            error: z.string(),
            retry_after: z.number().int().openapi({ description: "Seconds to wait before retrying" }),
          }),
        },
      },
    },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/crawl-request/{crawlRequestId}",
  operationId: "getCrawlRequest",
  summary: "Get publisher crawl request status",
  description: "Return the durable lifecycle for a publisher recrawl. Requesters may read their own requests; registry administrators may read any request.",
  tags: ["Agent Discovery"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      crawlRequestId: z.string().uuid(),
    }),
  },
  responses: {
    200: {
      description: "Durable crawl request lifecycle",
      content: {
        "application/json": {
          schema: z.object({
            crawl_request_id: z.string().uuid(),
            domain: z.string(),
            status: z.enum(["queued", "running", "deferred", "retrying", "completed", "invalid", "failed"]),
            attempts: z.number().int(),
            max_attempts: z.number().int(),
            requested_at: z.string().datetime(),
            started_at: z.string().datetime().nullable(),
            last_attempted_at: z.string().datetime().nullable(),
            completed_at: z.string().datetime().nullable(),
            next_attempt_at: z.string().datetime().nullable(),
            last_error_code: z.string().nullable(),
          }),
        },
      },
    },
    400: { description: "Invalid crawl request ID", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Crawl request not found", content: { "application/json": { schema: ErrorSchema } } },
    503: {
      description: "Crawl status or administrator authorization is temporarily unavailable",
      headers: z.object({
        "Retry-After": z.string().openapi({ description: "Seconds to wait before retrying" }),
      }),
      content: {
        "application/json": {
          schema: z.union([RegistryAdminAuthorizationUnavailableSchema, z.object({
            error: z.string(),
            code: z.literal("crawl_status_unavailable"),
            retry_after: z.number().int(),
          })]),
        },
      },
    },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/registry/manager-revalidation-request",
  operationId: "requestManagerRevalidation",
  summary: "Request manager fan-out re-validation",
  description:
    "Trigger re-validation of every publisher delegating to a manager domain via ads.txt `MANAGERDOMAIN`. Use after rotating the manager's `adagents.json` so the change propagates to delegating publishers without waiting for the next routine crawl cycle. Work is queued and drained at a bounded rate (≈50 publishers per 5-minute tick). Returns 202 immediately with the number of publishers enqueued.\n\n**Rate limits:** 5 minutes per manager domain, 30 requests per user per hour (shared with other crawl-request endpoints).",
  tags: ["Agent Discovery"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            manager_domain: z.string().openapi({
              example: "raptive.com",
              description: "Manager domain whose delegating publishers should be queued for re-validation. Must already be present as `manager_domain` on at least one publisher row.",
            }),
          }),
        },
      },
    },
  },
  responses: {
    202: {
      description: "Re-validation queue request accepted",
      content: {
        "application/json": {
          schema: z.object({
            message: z.literal("Manager re-validation enqueued"),
            manager_domain: z.string(),
            publishers_enqueued: z.number().int().openapi({
              description: "Number of delegating publisher rows added to or refreshed in the manager_revalidation_queue. Zero if no publisher delegates to this manager.",
            }),
          }),
        },
      },
    },
    400: { description: "Invalid domain format, private IP, or unresolvable domain", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    429: {
      description: "Rate limit exceeded",
      content: {
        "application/json": {
          schema: z.object({
            error: z.string(),
            retry_after: z.number().int().openapi({ description: "Seconds to wait before retrying" }),
          }),
        },
      },
    },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/registry/brand-crawl-request",
  operationId: "requestBrandCrawl",
  summary: "Request brand.json re-crawl",
  description:
    "Trigger an immediate re-crawl of a domain's brand.json. The crawl runs asynchronously — returns 202 immediately.\n\n**Rate limits:** 5 minutes per domain, 30 requests per user per hour (shared with adagents.json crawl requests).",
  tags: ["Brand Discovery"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            domain: z.string().openapi({ example: "examplebrand.com", description: "Domain to re-crawl brand.json for" }),
          }),
        },
      },
    },
  },
  responses: {
    202: {
      description: "Brand crawl request accepted",
      content: {
        "application/json": {
          schema: z.object({
            message: z.literal("Brand crawl request accepted"),
            domain: z.string(),
          }),
        },
      },
    },
    400: { description: "Invalid domain format, private IP, or unresolvable domain", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    429: {
      description: "Rate limit exceeded",
      content: {
        "application/json": {
          schema: z.object({
            error: z.string(),
            retry_after: z.number().int().openapi({ description: "Seconds to wait before retrying" }),
          }),
        },
      },
    },
  },
});

// ── Agent Compliance ────────────────────────────────────────────

registry.registerPath({
  method: "get",
  path: "/api/registry/agents/{encodedUrl}/compliance",
  operationId: "getAgentCompliance",
  summary: "Get agent compliance detail",
  description:
    "Returns detailed compliance status for a single agent, including track-level results, storyboard counts, timestamps, and owner-only grading comparisons. Exact badge-scope rows compare Legacy and Strict Spec grading for one role/version; Sandbox remains preview-only. Reading never contacts the agent.\n\nIf the agent has opted out of compliance monitoring, returns a minimal response with `status: opted_out`.",
  tags: ["Agent Compliance"],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL", example: "https%3A%2F%2Fexample.com%2Fmcp" }),
    }),
  },
  responses: {
    200: { description: "Compliance detail", content: { "application/json": { schema: AgentComplianceDetailSchema } } },
    400: { description: "Invalid agent URL", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: 'put',
  path: '/api/registry/agents/{encodedUrl}/grading-profile',
  operationId: 'selectAgentGradingProfile',
  summary: 'Select an exact badge grading profile',
  description: 'Selects Legacy or Strict Spec grading for one exact agent role and AdCP version. Requires a current immutable assessment, organization owner/admin authorization, revision compare-and-swap, and an idempotency key. Sandbox is preview-only. The selection itself does not contact the agent.',
  tags: ['Agent Compliance'],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: 'URL-encoded agent URL' }),
    }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            organization_id: z.string().min(1),
            role: BadgeRoleSchema,
            adcp_version: z.string().regex(/^[1-9][0-9]{0,3}\.[0-9]{1,3}$/),
            selected_profile: z.enum(['legacy', 'spec']),
            assessment_id: z.string().uuid(),
            expected_revision: z.number().int().nonnegative(),
            acknowledge_public_impact: z.boolean().optional(),
            idempotency_key: z.string().uuid(),
            admin_override_reason: z.string().min(1).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Selection committed and audited',
      content: { 'application/json': { schema: z.object({
        selected_profile: z.enum(['legacy', 'spec']),
        revision: z.string(),
        public_effect: z.enum(['unchanged', 'issue', 'restore', 'regrade', 'degrade', 'revoke']),
        replayed: z.boolean(),
        source_run_id: z.string().uuid(),
        token_refresh: z.enum(['completed', 'scheduled']),
      }) } },
    },
    400: { description: 'Invalid request', content: { 'application/json': { schema: ErrorSchema } } },
    401: { description: 'Authentication required', content: { 'application/json': { schema: ErrorSchema } } },
    403: { description: 'Organization owner/admin required', content: { 'application/json': { schema: ErrorSchema } } },
    409: { description: 'Stale assessment/revision, disabled selection, or impact confirmation required', content: { 'application/json': { schema: ErrorSchema } } },
    500: { description: 'Server error', content: { 'application/json': { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/.well-known/jwks.json",
  operationId: "getJwks",
  summary: "AAO public key set",
  description: "Returns the JSON Web Key Set (JWKS) containing AAO's public verification keys. Use these to verify AAO Verified badge tokens without calling AAO's API.",
  tags: ["Agent Compliance"],
  responses: {
    200: {
      description: "JWKS response",
      content: {
        "application/json": {
          schema: z.object({
            keys: z.array(z.record(z.string(), z.any())),
          }),
        },
      },
    },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/agents/{encodedUrl}/verification",
  operationId: "getAgentVerification",
  summary: "Get agent AgenticAdvertising.org Verified status",
  description:
    "Returns AgenticAdvertising.org Verified badge status for a single agent. Registry visibility controls discovery, not verification, so earned badges remain publicly verifiable for private agents. Compliance opt-out immediately suppresses all badges and returns the same unverified shape as an unknown or never-verified agent.",
  tags: ["Agent Compliance"],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL", example: "https%3A%2F%2Fexample.com%2Fmcp" }),
    }),
  },
  responses: {
    200: { description: "Verification status", content: { "application/json": { schema: AgentVerificationSchema } } },
    400: { description: "Invalid agent URL", content: { "application/json": { schema: ErrorSchema } } },
    503: { description: "Verification status temporarily unavailable", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/agents/{encodedUrl}/badge/{role}.svg",
  operationId: "getAgentBadgeSvg",
  summary: "Get agent verification badge SVG",
  description: "Returns an SVG badge image for the specified agent and role. Shows the role-specific AgenticAdvertising.org Verified mark (teal) when verified, or 'Not Verified' (grey) when not. Responses use ETags but must be revalidated before reuse so opt-out revocation is reflected immediately. Registry visibility does not affect verification.",
  tags: ["Agent Compliance"],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
      role: BadgeRoleSchema.openapi({ description: "Canonical badge role" }),
    }),
  },
  responses: {
    200: { description: "SVG badge image", content: { "image/svg+xml": { schema: z.string() } } },
    400: { description: "Invalid agent URL or role", content: { "application/json": { schema: BadgeRequestErrorSchema } } },
    503: { description: "Badge status temporarily unavailable", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/agents/{encodedUrl}/badge/{role}/embed",
  operationId: "getAgentBadgeEmbed",
  summary: "Get embeddable badge code",
  description: "Returns HTML and Markdown embed snippets for displaying an AgenticAdvertising.org Verified badge on websites, social profiles, and documentation. Private registry visibility does not suppress verification. Compliance opt-out returns `verified: false` without revealing why the badge is ineligible.",
  tags: ["Agent Compliance"],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
      role: BadgeRoleSchema.openapi({ description: "Canonical badge role" }),
    }),
  },
  responses: {
    200: {
      description: "Embed code",
      content: {
        "application/json": {
          schema: z.object({
            agent_url: z.string(),
            role: BadgeRoleSchema,
            verified: z.boolean(),
            grading_profile: z.enum(['legacy', 'spec']),
            adcp_version: z.string().optional(),
            badge_svg_url: z.string(),
            registry_url: z.string(),
            html: z.string(),
            markdown: z.string(),
          }),
        },
      },
    },
    400: { description: "Invalid agent URL or role", content: { "application/json": { schema: BadgeRequestErrorSchema } } },
    503: { description: "Badge status temporarily unavailable", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/agents/{encodedUrl}/badge/{role}/{version}.svg",
  operationId: "getAgentBadgeVersionedSvg",
  summary: "Get version-pinned agent verification badge SVG",
  description: "Returns an SVG badge image scoped to a specific AdCP release (MAJOR.MINOR, e.g. '3.0'). Buyers who want to call out 'verified for 3.0' embed this instead of the legacy `/badge/{role}.svg` (which auto-upgrades to the highest active version). Renders 'Not Verified' when the agent never earned a badge at this version or opted out of compliance monitoring. Registry visibility does not affect verification.",
  tags: ["Agent Compliance"],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
      role: BadgeRoleSchema.openapi({ description: "Canonical badge role" }),
      version: z.string().openapi({ description: "AdCP release as MAJOR.MINOR (e.g. '3.2', '3.3')" }),
    }),
  },
  responses: {
    200: { description: "SVG badge image", content: { "image/svg+xml": { schema: z.string() } } },
    400: { description: "Invalid agent URL, role, or version", content: { "application/json": { schema: BadgeRequestErrorSchema } } },
    503: { description: "Badge status temporarily unavailable", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error" },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/agents/{encodedUrl}/badge/{role}/{version}/embed",
  operationId: "getAgentBadgeVersionedEmbed",
  summary: "Get version-pinned embeddable badge code",
  description: "Returns HTML and Markdown embed snippets that point at the version-pinned SVG. Alt text includes the version (e.g. 'AgenticAdvertising.org Verified Media Buy Agent 3.0'). Buyers who want to freeze on a specific AdCP release embed these instead of the legacy `/badge/{role}/embed`. Compliance opt-out returns `verified: false`; registry visibility does not affect verification.",
  tags: ["Agent Compliance"],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
      role: BadgeRoleSchema.openapi({ description: "Canonical badge role" }),
      version: z.string().openapi({ description: "AdCP release as MAJOR.MINOR" }),
    }),
  },
  responses: {
    200: {
      description: "Embed code",
      content: {
        "application/json": {
          schema: z.object({
            agent_url: z.string(),
            role: BadgeRoleSchema,
            verified: z.boolean(),
            grading_profile: z.enum(['legacy', 'spec']),
            adcp_version: z.string(),
            badge_svg_url: z.string(),
            registry_url: z.string(),
            html: z.string(),
            markdown: z.string(),
          }),
        },
      },
    },
    400: { description: "Invalid agent URL, role, or version", content: { "application/json": { schema: BadgeRequestErrorSchema } } },
    503: { description: "Badge status temporarily unavailable", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/agents/{encodedUrl}/storyboard-status",
  operationId: "getAgentStoryboardStatus",
  summary: "Get agent storyboard status",
  description:
    "Returns per-storyboard test results for an agent. Includes title, category, track, pass/fail status, and step counts.\n\n**Members only** — requires authentication and an active membership. Static admin API key callers may read this for support/debugging.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL", example: "https%3A%2F%2Fexample.com%2Fmcp" }),
    }),
  },
  responses: {
    200: {
      description: "Storyboard status for the agent",
      content: {
        "application/json": {
          schema: z.object({
            agent_url: z.string(),
            storyboards: z.array(StoryboardStatusSchema),
            passing_count: z.number().int(),
            total_count: z.number().int(),
          }),
        },
      },
    },
    400: { description: "Invalid agent URL", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Members only", content: { "application/json": { schema: z.object({ error: z.string(), members_only: z.boolean() }) } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/registry/agents/storyboard-status",
  operationId: "bulkAgentStoryboardStatus",
  summary: "Bulk storyboard status",
  description:
    "Returns per-storyboard test results for multiple agents in a single request.\n\n**Members only** — requires authentication and an active membership. Static admin API key callers may read this for support/debugging. Maximum 100 agent URLs per request.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            agent_urls: z.array(z.string()).max(100).openapi({ description: "Agent URLs to fetch storyboard status for" }),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Storyboard status keyed by agent URL",
      content: {
        "application/json": {
          schema: z.object({
            agents: z.record(z.string(), z.union([
              z.array(StoryboardStatusSchema),
              z.object({ status: z.literal("opted_out") }),
            ])),
            invalid_urls: z.number().int().optional().openapi({ description: "Count of invalid URLs that were skipped" }),
          }),
        },
      },
    },
    400: { description: "Invalid request body", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Members only", content: { "application/json": { schema: z.object({ error: z.string(), members_only: z.boolean() }) } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/agents/{encodedUrl}/compliance/history",
  operationId: "getAgentComplianceHistory",
  summary: "Get agent compliance history",
  description:
    "Returns a list of compliance test runs for an agent, ordered most recent first.\n\nIf the agent has opted out, returns an empty list.",
  tags: ["Agent Compliance"],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
    }),
    query: z.object({
      limit: z.string().optional().openapi({ description: "Max results (default 30, max 100)" }),
    }),
  },
  responses: {
    200: {
      description: "Compliance run history",
      content: {
        "application/json": {
          schema: z.object({
            agent_url: z.string(),
            runs: z.array(ComplianceRunSchema),
            count: z.number().int(),
          }),
        },
      },
    },
    400: { description: "Invalid agent URL", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/registry/agents/{encodedUrl}/lifecycle",
  operationId: "updateAgentLifecycle",
  summary: "Update agent lifecycle stage",
  description:
    "Set the lifecycle stage for an agent. Requires authentication and ownership of the agent.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
    }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            lifecycle_stage: z.enum(["development", "testing", "production", "deprecated"]),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: "Updated metadata", content: { "application/json": { schema: RegistryMetadataSchema } } },
    400: { description: "Invalid agent URL or lifecycle stage", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/registry/agents/{encodedUrl}/compliance/opt-out",
  operationId: "updateAgentComplianceOptOut",
  summary: "Update compliance opt-out",
  description:
    "Opt an agent in or out of public compliance reporting. Opting out immediately revokes every active badge version. Re-enabling monitoring keeps badges suppressed until a fresh passing full-suite run earns them again; partial storyboard reruns cannot restore verification first. Requires authentication and ownership of the agent.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
    }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            opt_out: z.boolean(),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: "Updated metadata", content: { "application/json": { schema: RegistryMetadataSchema } } },
    400: { description: "Invalid agent URL or opt_out value", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

// ── Agent Monitoring ────────────────────────────────────────────

registry.registerPath({
  method: "get",
  path: "/api/registry/agents/{encodedUrl}/monitoring/settings",
  operationId: "getAgentMonitoringSettings",
  summary: "Get monitoring settings",
  description:
    "Returns the monitoring configuration for an agent. Requires authentication and ownership.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
    }),
  },
  responses: {
    200: { description: "Monitoring settings", content: { "application/json": { schema: MonitoringSettingsSchema } } },
    400: { description: "Invalid agent URL", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/registry/agents/{encodedUrl}/monitoring/pause",
  operationId: "updateAgentMonitoringPause",
  summary: "Pause or resume monitoring",
  description:
    "Pause or resume automated compliance monitoring for an agent. Requires authentication and ownership.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
    }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            paused: z.boolean(),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: "Updated monitoring settings", content: { "application/json": { schema: MonitoringSettingsSchema } } },
    400: { description: "Invalid agent URL or paused value", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/registry/agents/{encodedUrl}/monitoring/interval",
  operationId: "updateAgentMonitoringInterval",
  summary: "Update monitoring interval",
  description:
    "Set the check interval for automated compliance monitoring (6–168 hours). Requires authentication and ownership.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
    }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            interval_hours: z.number().int().min(6).max(168),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: "Updated monitoring settings", content: { "application/json": { schema: MonitoringSettingsSchema } } },
    400: { description: "Invalid agent URL or interval", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/registry/agents/{encodedUrl}/monitoring/requeue",
  operationId: "requeueAgentForHeartbeat",
  summary: "Requeue agent for compliance heartbeat",
  description:
    "Clears the agent's next scheduled check time so it is picked up on the next heartbeat cycle (within ~1 hour). This is queued-async; it does not run the compliance suite synchronously or change the current verdict until the heartbeat completes. Requires authentication and ownership.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
    }),
  },
  responses: {
    200: { description: "Agent requeued", content: { "application/json": { schema: z.object({ requeued: z.boolean() }) } } },
    400: { description: "Invalid agent URL", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized", content: { "application/json": { schema: ErrorSchema } } },
    429: { description: "Rate limited", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/agents/{encodedUrl}/compliance/diagnostics",
  operationId: "getAgentComplianceStepDiagnostics",
  summary: "Get per-step diagnostics for a compliance run",
  description:
    "Returns the exact request and response payloads the runner captured for failing storyboard steps on a single compliance run.\n\nLets agent owners diff what the runner sent against their own probes without re-running the storyboard. Owner-only, with static admin API key access for support/debugging — payloads echo seller-side account/brand identifiers and may carry sensitive descriptive fields. If `run_id` is omitted, resolves to the latest run for the agent.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
    }),
    query: z.object({
      run_id: z.string().optional().openapi({ description: "Specific compliance run UUID. Defaults to latest." }),
      limit: z.string().optional().openapi({ description: "Max rows (default 500, max 1000)" }),
    }),
  },
  responses: {
    200: {
      description: "Per-step diagnostics for the requested run",
      content: {
        "application/json": {
          schema: z.object({
            agent_url: z.string(),
            run_id: z.string().nullable(),
            completeness: z.enum(['complete', 'timed_out', 'not_completed']).nullable(),
            is_authoritative: z.boolean(),
            provenance: ComplianceRunProvenanceSchema.nullable(),
            storyboard_statuses: z.array(z.any()),
            observations: z.array(z.unknown()),
            diagnostics_visibility: z.literal('owner_or_operator'),
            diagnostics_note: z.string(),
            count: z.number().int(),
            diagnostics: z.array(ComplianceStepDiagnosticSchema),
          }),
        },
      },
    },
    400: { description: "Invalid agent URL", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/agents/{encodedUrl}/monitoring/requests",
  operationId: "getAgentMonitoringRequests",
  summary: "Get outbound request log",
  description:
    "Returns the outbound request log for an agent (compliance checks, health probes, etc.). Requires authentication and ownership, or the static admin API key for support/debugging.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
    }),
    query: z.object({
      limit: z.string().optional().openapi({ description: "Max results (default 50, max 200)" }),
      since: z.string().optional().openapi({ description: "ISO 8601 timestamp to filter from" }),
    }),
  },
  responses: {
    200: {
      description: "Outbound request log",
      content: {
        "application/json": {
          schema: z.object({
            agent_url: z.string(),
            requests: z.array(OutboundRequestSchema),
            count: z.number().int(),
            total: z.number().int(),
          }),
        },
      },
    },
    400: { description: "Invalid agent URL", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/registry/agents/{encodedUrl}/refresh",
  operationId: "refreshAgent",
  summary: "Refresh agent snapshot",
  description:
    "Re-probe the agent and update its registry health (online, tools_count, response_time_ms), capability snapshot (inferred type, discovered tools), and compliance verdict (storyboard pass/fail counts). Use after fixing your agent so the registry shows fresh data without waiting for the periodic heartbeat.\n\n**Compliance re-run:** when the caller owns the agent or is an AgenticAdvertising.org admin and the capability probe succeeds, the full storyboard suite runs with a fresh test session. Owner-triggered runs use `triggered_by: 'owner_test'`; admin-triggered support runs use `triggered_by: 'manual'`. Only a complete authoritative run can update public grades or badges.\n\n**Auth:** an authenticated owner or administrator credential is checked at admission and throughout execution. Static admin API keys cannot queue a refresh.\n\n**Rate limits:** 60 seconds per agent URL, 30 requests per user per hour.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL", example: "https%3A%2F%2Fvastlint.org%2Fmcp" }),
    }),
    headers: z.object({
      Prefer: z.literal("respond-async").optional().openapi({
        description: "Return the durable refresh operation immediately instead of waiting up to 90 seconds for a legacy synchronous result.",
      }),
    }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            organization_id: z.string().optional().openapi({ description: "Selected organization ID. The caller must own the agent in this organization before its credentials are used." }),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Snapshot refreshed inside the bounded 90-second compatibility window",
      content: {
        "application/json": {
          schema: z.object({
            online: z.boolean(),
            tools_count: z.number().int().nullable(),
            response_time_ms: z.number().int().nullable(),
            inferred_type: z.string().openapi({ description: "Type inferred from discovered tools (sales, creative, signals, governance, etc.) or 'unknown'" }),
            type_promoted: z.boolean().openapi({ description: "True when registry type was upgraded from unknown to inferred_type" }),
            oauth_required: z.boolean(),
            checked_at: z.string(),
            error: z.string().optional(),
            refresh_operation_id: z.string().uuid().optional().openapi({ description: "Present when this response recovered a recently completed operation." }),
            test_session_id: z.string().optional().openapi({ description: "Stable test-session identity, present on recovered responses." }),
            status_url: z.string().optional().openapi({ description: "Durable operation URL, present on recovered responses." }),
            coalesced: z.boolean().optional(),
            compliance: z.object({
              ran: z.boolean().openapi({ description: "True if a compliance run was recorded. Check completeness and is_authoritative before treating its results as the public grade." }),
              completeness: z.enum(['complete', 'timed_out', 'not_completed']).optional(),
              is_authoritative: z.boolean().optional().openapi({ description: "Only authoritative runs update the public grade and badge state. Incomplete runs preserve the previous complete assessment." }),
              provenance: ComplianceRunProvenanceSchema.nullable().optional(),
              run_id: z.string().optional().openapi({ description: "Compliance run id written by this refresh. Use with /compliance/diagnostics?run_id=... to inspect failing-step wire evidence." }),
              test_session_id: z.string().optional().openapi({ description: "Fresh test session id used for the compliance run. Useful when matching seller-side logs to the refresh." }),
              requested_compliance_target: z.string().optional().openapi({ description: "Requested compliance target before alias resolution, e.g. 3.3, 3.2, 3.1, 3.0, or 3.3-rc. Present when `ran` is true." }),
              adcp_version: z.string().optional().openapi({ description: "Concrete AdCP compliance bundle version used for the run, e.g. 3.3.0, 3.2.12, or 3.3.0-rc.3. Present when `ran` is true." }),
              badge_eligible: z.boolean().optional().openapi({ description: "True when this run can update public badge state." }),
              badge_eligible_adcp_versions: z.array(z.string()).optional().openapi({ description: "Public badge versions this run can issue, e.g. ['3.3']." }),
              overall_status: z.string().optional().openapi({ description: "Aggregate verdict from the run (passing / failing / partial / unknown). Only present when `ran` is true." }),
              not_graded_reason: z.enum(['needs_credentials']).optional().openapi({ description: "Present when the run could not grade the agent and published it as not graded (overall_status `unknown`). `needs_credentials`: the agent refused calls made without signing in; save a credential for the agent, or allow anonymous calls on sandbox accounts." }),
              storyboards_passing: z.number().int().optional().openapi({ description: "Number of storyboards passing on this run." }),
              storyboards_total: z.number().int().optional().openapi({ description: "Number of storyboards evaluated on this run." }),
              observations_count: z.number().int().optional().openapi({ description: "Number of advisory observations emitted by this run." }),
              notices_count: z.number().int().optional().openapi({ description: "Number of run-summary notices emitted by this run." }),
              auth_available: z.boolean().openapi({ description: "True when the verifier resolved saved credentials for the compliance run." }),
              error: z.string().optional().openapi({ description: "Reason compliance didn't run when `ran` is false." }),
            }).openapi({ description: "Compliance re-run summary. The capability/health portion of the response is independent of this block — a failed compliance run still returns the rest of the snapshot." }),
          }),
        },
      },
    },
    202: {
      description: "Refresh accepted and observable through the durable status resource",
      headers: z.object({
        Location: z.string().openapi({ description: "Relative URL of the durable refresh operation" }),
        "Retry-After": z.string().openapi({ description: "Recommended polling interval in seconds" }),
        "Preference-Applied": z.string().optional().openapi({ description: "Present as respond-async when requested" }),
      }),
      content: {
        "application/json": {
          schema: z.object({
            refresh_operation_id: z.string().uuid(),
            test_session_id: z.string(),
            status: z.enum(["queued", "running"]),
            coalesced: z.boolean().openapi({ description: "True when the same credential context already had an active refresh." }),
            status_url: z.string(),
            requested_at: z.string().datetime(),
          }),
        },
      },
    },
    400: { description: "Invalid agent URL", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized — must be owner or AAO admin", content: { "application/json": { schema: ErrorSchema } } },
    409: { description: "Monitoring paused, or another credential context is already refreshing this agent", content: { "application/json": { schema: ErrorSchema } } },
    429: {
      description: "Rate limit exceeded",
      content: {
        "application/json": {
          schema: z.object({
            error: z.string(),
            retry_after: z.number().int().openapi({ description: "Seconds to wait before retrying" }),
          }),
        },
      },
    },
    500: { description: "Refresh failed after durable execution", content: { "application/json": { schema: ErrorSchema } } },
    502: { description: "Probe failed (timeout, DNS, OAuth wall, etc.)", content: { "application/json": { schema: ErrorSchema } } },
    503: {
      description: "Refresh queue or authorization temporarily unavailable.",
      content: {
        "application/json": {
          schema: ErrorSchema.extend({
            code: z.string().optional(),
            retry_after: z.number().int().optional(),
            diagnostic_id: z.string().uuid().optional().openapi({
              description: "Identifies the server log entry for this failure. Quote it when reporting the problem.",
            }),
          }),
        },
      },
    },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/agents/{encodedUrl}/refreshes/{operationId}",
  operationId: "getAgentRefreshOperation",
  summary: "Get agent refresh status",
  description:
    "Returns the durable lifecycle and, after success, the same snapshot result as the synchronous refresh response. The selected owner organization or a current registry administrator may read the operation. Poll no more frequently than the Retry-After value.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
      operationId: z.string().uuid(),
    }),
  },
  responses: {
    200: {
      description: "Durable refresh lifecycle",
      headers: z.object({
        "Retry-After": z.string().optional().openapi({ description: "Present while queued or running" }),
      }),
      content: {
        "application/json": {
          schema: z.object({
            refresh_operation_id: z.string().uuid(),
            test_session_id: z.string(),
            agent_url: z.string().url(),
            status: z.enum(["queued", "running", "succeeded", "failed"]),
            attempts: z.number().int(),
            requested_at: z.string().datetime(),
            started_at: z.string().datetime().nullable(),
            completed_at: z.string().datetime().nullable(),
            result: z.record(z.string(), z.unknown()).nullable(),
            error: z.object({ code: z.string(), message: z.string() }).nullable(),
          }),
        },
      },
    },
    400: { description: "Invalid agent URL or operation ID", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Operation not found or not authorized", content: { "application/json": { schema: ErrorSchema } } },
    429: {
      description: "Refresh status polling rate limit exceeded",
      headers: z.object({
        "Retry-After": z.string().openapi({ description: "Seconds to wait before retrying" }),
      }),
      content: {
        "application/json": {
          schema: z.object({
            error: z.string(),
            message: z.string().optional(),
            retry_after: z.number().int().optional(),
            retryAfter: z.number().int().optional(),
          }),
        },
      },
    },
    503: { description: "Refresh status or administrator authorization temporarily unavailable", content: { "application/json": { schema: z.union([RegistryAdminAuthorizationUnavailableSchema, ErrorSchema]) } } },
  },
});

// ── Agent Auth & Connect ────────────────────────────────────────

registry.registerPath({
  method: "get",
  path: "/api/registry/agents/{encodedUrl}/auth-status",
  operationId: "getAgentAuthStatus",
  summary: "Get agent auth status",
  description:
    "Returns whether an agent has stored authentication credentials and OAuth token status. Requires authentication.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
    }),
    query: z.object({
      org: z.string().optional().openapi({ description: "Selected organization ID. Required to disambiguate an agent URL registered by multiple organizations." }),
    }),
  },
  responses: {
    200: { description: "Auth status", content: { "application/json": { schema: AgentAuthStatusSchema } } },
    400: { description: "Invalid agent URL", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/registry/agents/{encodedUrl}/connect",
  operationId: "connectAgent",
  summary: "Connect agent credentials",
  description:
    "Store authentication credentials for an agent. Requires authentication and ownership.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
    }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            auth_token: z.string().max(4096).optional().openapi({ description: "Bearer or basic auth token" }),
            auth_type: z.enum(["bearer", "basic"]).optional().openapi({ description: "Auth type (default: bearer)" }),
            organization_id: z.string().optional().openapi({ description: "Selected organization ID. The caller must own the agent in this organization." }),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Connection result",
      content: {
        "application/json": {
          schema: z.object({
            connected: z.literal(true),
            has_auth: z.boolean(),
            agent_context_id: z.string(),
          }),
        },
      },
    },
    400: { description: "Invalid parameters", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "delete",
  path: "/api/registry/agents/{encodedUrl}/connect",
  operationId: "removeAgentAuthToken",
  summary: "Clear saved bearer or basic credentials",
  description: "Clear the selected organization's static credential while retaining OAuth configuration and compliance history. Requires authentication and ownership.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({ encodedUrl: z.string() }),
    query: z.object({ org: z.string().optional() }),
  },
  responses: {
    204: { description: "Static credential cleared" },
    400: { description: "Invalid parameters", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "put",
  path: "/api/registry/agents/{encodedUrl}/oauth-client-credentials",
  operationId: "saveAgentOAuthClientCredentials",
  summary: "Save OAuth 2.0 client-credentials for an agent",
  description:
    "Store a machine-to-machine OAuth 2.0 client-credentials configuration (RFC 6749 §4.4) for this agent. The SDK exchanges at the token endpoint before every call and refreshes on 401. `client_secret` may be a `$ENV:VAR_NAME` reference — the SDK resolves at exchange time, the server stores it as written (encrypted uniformly). Requires authentication and ownership.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
    }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            token_endpoint: z.string().max(2048).openapi({ description: "Token endpoint URL (HTTPS required; localhost allowed in dev)." }),
            client_id: z.string().max(2048).openapi({ description: "OAuth client ID. May be a `$ENV:VAR_NAME` reference." }),
            client_secret: z.string().max(8192).openapi({ description: "OAuth client secret. May be a `$ENV:VAR_NAME` reference. Stored encrypted at rest." }),
            scope: z.string().max(1024).optional().openapi({ description: "Space-separated OAuth scope values." }),
            resource: z.union([z.string().max(2048), z.array(z.string().max(2048)).min(1).max(8)]).optional().openapi({ description: 'RFC 8707 resource indicator. Accepts a single URI string or an array of 1–8 URI strings for multi-resource authorization servers (Keycloak strict, AWS Cognito multi-RS).' }),
            audience: z.string().max(2048).optional().openapi({ description: "Audience parameter for audience-validating authorization servers." }),
            auth_method: z.enum(["basic", "body"]).optional().openapi({ description: "Client-credentials placement: basic (HTTP Basic header, RFC 6749 §2.3.1 preferred) or body (form fields). SDK default is basic." }),
            organization_id: z.string().optional().openapi({ description: "Selected organization ID. The caller must own the agent in this organization." }),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Credentials saved",
      content: {
        "application/json": {
          schema: z.object({
            connected: z.literal(true),
            has_auth: z.literal(true),
            agent_context_id: z.string(),
            auth_type: z.literal("oauth_client_credentials"),
          }),
        },
      },
    },
    400: {
      description: "Invalid parameters — response carries `code` and `field` pointing to the rejection cause.",
      content: { "application/json": { schema: CredentialSaveValidationErrorSchema } },
    },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/registry/agents/{encodedUrl}/oauth-client-credentials/test",
  operationId: "testAgentOAuthClientCredentials",
  summary: "Dry-run the saved OAuth 2.0 client-credentials config",
  description:
    "Exchange the saved client_credentials at the token endpoint and discard the resulting access token. Returns success + latency on a 2xx exchange, or the SDK's `ClientCredentialsExchangeError` kind (`oauth`, `malformed`, `network`) on failure so operators get same-second feedback instead of waiting for the next compliance heartbeat. Requires authentication and ownership. Requires credentials to already be saved via `PUT /oauth-client-credentials`.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
    }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            organization_id: z.string().optional().openapi({ description: "Selected organization ID. The caller must own the agent in this organization." }),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description:
        "Result of the token exchange. `ok: true` on 2xx from the AS; `ok: false` with a typed error otherwise (HTTP response itself is still 200 — the error payload carries the rejection kind so UI can branch on it).",
      content: {
        "application/json": {
          schema: z.union([
            z.object({
              ok: z.literal(true),
              latency_ms: z.number().int(),
            }),
            z.object({
              ok: z.literal(false),
              latency_ms: z.number().int(),
              error: z.object({
                kind: z.enum(["oauth", "malformed", "network"]).openapi({ description: "Category of failure: `oauth` = AS returned a typed error (e.g. invalid_client), `malformed` = AS returned an unexpected 2xx payload, `network` = couldn't reach the AS." }),
                message: z.string(),
                oauth_error: z.string().optional().openapi({ description: "RFC 6749 `error` field when kind=oauth." }),
                oauth_error_description: z.string().optional().openapi({ description: "RFC 6749 `error_description` field when kind=oauth." }),
                http_status: z.number().int().optional().openapi({ description: "Status code when the AS returned a non-2xx." }),
              }),
            }),
          ]),
        },
      },
    },
    400: { description: "Invalid agent URL", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "No saved client-credentials config for this agent", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/registry/agents/{encodedUrl}/applicable-storyboards",
  operationId: "getApplicableStoryboards",
  summary: "Get applicable storyboards for agent",
  description:
    "Probe the agent's get_adcp_capabilities and resolve its declared supported_protocols and specialisms to the compliance bundles that will run. Requires authentication and ownership.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
    }),
    query: z.object({
      org: z.string().optional().openapi({ description: "Selected organization ID. Required to disambiguate an agent URL registered by multiple organizations." }),
    }),
  },
  responses: {
    200: {
      description: "Bundles the agent will be tested against, driven by its declared capabilities",
      content: {
        "application/json": {
          schema: z.object({
            agent_url: z.string(),
            requested_compliance_target: z.string(),
            adcp_version: z.string(),
            agent_name: z.string(),
            supported_protocols: z.array(z.string()),
            specialisms: z.array(z.string()),
            capabilities_probe_error: z.string().optional().openapi({ description: "Agent-reported probe error. Untrusted — sanitized and truncated to 500 chars. Present when get_adcp_capabilities was advertised but failed; empty bundle list usually indicates this, not a v2 agent." }),
            bundles: z.array(z.object({
              kind: z.enum(["universal", "domain", "specialism"]),
              id: z.string(),
              storyboards: z.array(z.object({
                id: z.string(),
                title: z.string(),
                summary: z.string(),
                step_count: z.number().int(),
              })),
            })),
            total_storyboards: z.number().int(),
            specialisms_not_applicable: z.array(z.string()).optional().openapi({ description: "Declared specialisms AdCP introduced after this compliance release. They have no bundle to run here, so they are listed separately instead of failing resolution." }),
          }),
        },
      },
    },
    400: { description: "Invalid agent URL", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized", content: { "application/json": { schema: ErrorSchema } } },
    429: { description: "Capability probe rate limit exceeded", content: { "application/json": { schema: RateLimitErrorSchema } } },
    422: {
      description: "Agent requires authentication, or declared capabilities cannot be resolved for the selected compliance target",
      content: {
        "application/json": {
          schema: z.object({
            error: z.string(),
            error_kind: z.enum(["specialism_parent_protocol_missing", "unknown_specialism", "unsupported_adcp_version"]).optional(),
            needs_auth: z.boolean().optional(),
            unknown_specialism: z.boolean().optional(),
            specialism_parent_protocol_missing: z.boolean().optional(),
            specialism: z.string().optional(),
            parent_protocol: z.string().optional(),
            compliance_version: z.string().optional(),
            supported_versions: z.string().optional(),
            declared_specialisms: z.array(z.string()).optional().openapi({ description: "Specialisms the agent declared, for unknown-specialism errors" }),
            declared_protocols: z.array(z.string()).optional().openapi({ description: "Protocols the agent declared, for capability-resolution errors" }),
            known_specialisms: z.array(z.string()).optional().openapi({ description: "Specialism ids present in this server's local compliance cache" }),
          }),
        },
      },
    },
    500: {
      description: "Server error",
      content: {
        "application/json": {
          schema: z.object({
            error: z.string(),
            reason: z.enum(["network", "tls", "timeout", "protocol", "unknown"]).optional().openapi({ description: "Coarse error classification for UI differentiation" }),
          }),
        },
      },
    },
    504: { description: "Connection timeout", content: { "application/json": { schema: ErrorSchema } } },
  },
});

// ── Storyboard Catalog ──────────────────────────────────────────

const ComplianceTargetRejectionSchema = z.object({
  error: z.string().openapi({ description: "Why the compliance_target was refused. For a superseded prerelease it names the version, the GA line to use and the CDN URLs that still publish its bundles." }),
  error_kind: z.literal("superseded_compliance_target").optional().openapi({ description: "Present when the target is a superseded prerelease: its GA has shipped and the hosted service no longer grades it. Absent for an unknown target." }),
  requested_compliance_target: z.string().optional().openapi({ description: "The compliance_target as sent." }),
  adcp_version: z.string().optional().openapi({ description: "The superseded prerelease it resolves to, e.g. 3.3.0-beta.1." }),
  ga_compliance_target: z.string().optional().openapi({ description: "The GA line to use instead, e.g. 3.3." }),
  schemas_url: z.string().url().optional().openapi({ description: "CDN URL that still publishes the prerelease's schema bundle." }),
  compliance_url: z.string().url().optional().openapi({ description: "CDN URL that still publishes the prerelease's compliance bundle." }),
}).openapi("ComplianceTargetRejection");

const COMPLIANCE_TARGET_REJECTION_RESPONSE = {
  description: "compliance_target is unknown, or is a superseded prerelease the hosted service no longer grades",
  content: { "application/json": { schema: ComplianceTargetRejectionSchema } },
};

registry.registerPath({
  method: "get",
  path: "/api/storyboards",
  operationId: "listStoryboards",
  summary: "List storyboards",
  description:
    "Returns the catalog of compliance storyboards. Optionally filter by category.",
  tags: ["Agent Compliance"],
  request: {
    query: z.object({
      category: z.string().optional().openapi({ description: "Filter by storyboard category" }),
      compliance_target: z.string().optional().openapi({ description: "Compliance target to inspect, e.g. 3.3, 3.2, 3.1, 3.0, or 3.3-rc. A superseded prerelease (one whose GA has shipped) is refused with 400 and error_kind superseded_compliance_target." }),
    }),
  },
  responses: {
    200: {
      description: "Storyboard catalog",
      content: {
        "application/json": {
          schema: z.object({
            adcp_version: z.string(),
            requested_compliance_target: z.string(),
            storyboards: z.array(StoryboardSummarySchema),
            count: z.number().int(),
          }),
        },
      },
    },
    400: COMPLIANCE_TARGET_REJECTION_RESPONSE,
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/storyboards/{id}",
  operationId: "getStoryboard",
  summary: "Get storyboard detail",
  description:
    "Returns a single storyboard with its full phase and step structure, plus its test kit if available.",
  tags: ["Agent Compliance"],
  request: {
    params: z.object({
      id: z.string().openapi({ description: "Storyboard ID" }),
    }),
    query: z.object({
      compliance_target: z.string().optional().openapi({ description: "Compliance target to inspect, e.g. 3.3, 3.2, 3.1, 3.0, or 3.3-rc. A superseded prerelease (one whose GA has shipped) is refused with 400 and error_kind superseded_compliance_target." }),
    }),
  },
  responses: {
    200: {
      description: "Storyboard detail",
      content: {
        "application/json": {
          schema: z.object({
            adcp_version: z.string(),
            requested_compliance_target: z.string(),
            storyboard: StoryboardDetailSchema,
            test_kit: z.any().nullable(),
          }),
        },
      },
    },
    400: COMPLIANCE_TARGET_REJECTION_RESPONSE,
    404: { description: "Storyboard not found", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

// ── Brand Find & Setup ──────────────────────────────────────────

registry.registerPath({
  method: "get",
  path: "/api/brands/find",
  operationId: "findBrand",
  summary: "Find brands by name",
  description:
    "Search for brands by name or domain. Returns matching results with basic identity info.",
  tags: ["Brand Resolution"],
  request: {
    query: z.object({
      q: z.string().min(2).openapi({ description: "Search query (min 2 characters)" }),
      limit: z.string().optional().openapi({ description: "Max results (default 10, max 50)" }),
    }),
  },
  responses: {
    200: {
      description: "Search results",
      content: {
        "application/json": {
          schema: z.object({
            results: z.array(FindCompanyResultSchema),
          }),
        },
      },
    },
    400: { description: "Query too short", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/brands/setup-my-brand",
  operationId: "setupMyBrand",
  summary: "Set up a hosted brand.json",
  description:
    "Create or update a hosted brand.json for a domain owned by the authenticated user's organization. Returns the hosted URL and a pointer snippet for DNS setup.",
  tags: ["Brand Resolution"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            domain: z.string().openapi({ example: "acmecorp.com" }),
            brand_name: z.string(),
            brand_json: z.record(z.string(), z.any()).optional().openapi({
              description: "Optional full brand.json draft to host in the registry. Every recognized logo URL must be an absolute HTTPS URL of at most 2048 characters without userinfo credentials, backslashes, or markup-significant characters. The primary brand color must use #RRGGBB format.",
            }),
            logo_url: z.string()
              .url()
              .max(BRAND_LOGO_URL_MAX_LENGTH)
              .refine(value => normalizeBrandLogoUrl(value) !== null, "Logo URL must be an absolute HTTPS URL without credentials")
              .optional()
              .openapi({
                description: "Absolute HTTPS URL for the brand logo. Userinfo credentials, backslashes, and markup-significant characters are not allowed.",
                example: "https://cdn.example.com/brand/logo.svg",
              }),
            brand_color: z.string()
              .regex(BRAND_COLOR_PATTERN, "Brand color must use #RRGGBB format")
              .optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Brand setup result",
      content: {
        "application/json": {
          schema: z.object({
            domain: z.string(),
            has_brand_json: z.boolean(),
            hosted_brand_json_url: z.string(),
            pointer_snippet: z.string().openapi({ description: "JSON string for brand.json pointer" }),
          }),
        },
      },
    },
    400: { description: "Invalid domain or missing fields", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Domain not owned by user's organization", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

// ── Property Checks ─────────────────────────────────────────────

registry.registerPath({
  method: "post",
  path: "/api/properties/check/bulk",
  operationId: "bulkPropertyCheck",
  summary: "Bulk property identifier check",
  description:
    "Check up to 10,000 property identifiers (domains, app bundle IDs, CTV store URLs) against the registry catalog. Returns a verdict for each identifier and a summary.",
  tags: ["Property Resolution"],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            identifiers: z.array(z.string()).max(10000).openapi({ description: "Property identifiers to check" }),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Check results with report ID",
      content: {
        "application/json": {
          schema: z.object({
            summary: z.object({
              total: z.number().int(),
              ready: z.number().int(),
              known: z.number().int(),
              ad_infra: z.number().int(),
              unknown: z.number().int(),
              skipped: z.number().int(),
            }),
            entries: z.array(z.object({
              input: z.string(),
              identifier: z.object({ type: z.string(), value: z.string() }),
              verdict: z.string(),
              classification: z.string().nullable(),
              source: z.string().nullable(),
              property_rid: z.string().nullable(),
              action: z.string(),
            })),
            report_id: z.string(),
          }),
        },
      },
    },
    400: { description: "Invalid identifiers", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/properties/check/bulk/{reportId}",
  operationId: "getBulkPropertyCheckReport",
  summary: "Get bulk check report",
  description:
    "Retrieve a previously generated bulk property check report by ID.",
  tags: ["Property Resolution"],
  request: {
    params: z.object({
      reportId: z.string().openapi({ description: "Report UUID" }),
    }),
  },
  responses: {
    200: {
      description: "Report data",
      content: {
        "application/json": {
          schema: z.object({
            summary: z.object({
              total: z.number().int(),
              ready: z.number().int(),
              known: z.number().int(),
              ad_infra: z.number().int(),
              unknown: z.number().int(),
              skipped: z.number().int(),
            }),
            entries: z.array(z.object({
              input: z.string(),
              identifier: z.object({ type: z.string(), value: z.string() }),
              verdict: z.string(),
              classification: z.string().nullable(),
              source: z.string().nullable(),
              property_rid: z.string().nullable(),
              action: z.string(),
            })),
          }),
        },
      },
    },
    404: { description: "Report not found or expired", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

// ── Storyboard Execution ────────────────────────────────────────

registry.registerPath({
  method: "post",
  path: "/api/registry/agents/{encodedUrl}/storyboard/{storyboardId}/step/{stepId}",
  operationId: "runStoryboardStep",
  summary: "Run a single storyboard step",
  description:
    "Execute a single storyboard step against an agent. Requires authentication and ownership.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
      storyboardId: z.string(),
      stepId: z.string(),
    }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            context: z.record(z.string(), z.unknown()).optional().openapi({ description: "Optional context object for the step" }),
            dry_run: z.boolean().optional().openapi({ description: "Dry run mode (default: true)" }),
            organization_id: z.string().optional().openapi({ description: "Selected organization ID. The caller must own the agent in this organization." }),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Step execution result",
      content: {
        "application/json": {
          schema: z.object({
            adcp_version: z.string(),
            requested_compliance_target: z.string(),
          }).passthrough(),
        },
      },
    },
    400: { description: "Invalid parameters", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: {
      description: "Not authorized. Prepared fixture denials disclose only machine codes.",
      content: { "application/json": { schema: z.union([
        ErrorSchema,
        z.object({ code: z.literal("PREPARED_FIXTURES_DENIED"), refusal_code: z.string() }),
      ]) } },
    },
    404: { description: "Storyboard not found", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "get",
  path: "/api/storyboards/{storyboardId}/first-step",
  operationId: "getStoryboardFirstStep",
  summary: "Get first step preview",
  description:
    "Returns a preview of the first step of a storyboard. No agent call needed.",
  tags: ["Agent Compliance"],
  request: {
    params: z.object({
      storyboardId: z.string(),
    }),
    query: z.object({
      compliance_target: z.string().optional().openapi({ description: "Compliance target to inspect, e.g. 3.3, 3.2, 3.1, 3.0, or 3.3-rc. A superseded prerelease (one whose GA has shipped) is refused with 400 and error_kind superseded_compliance_target." }),
    }),
  },
  responses: {
    200: {
      description: "First step preview",
      content: {
        "application/json": {
          schema: z.object({
            adcp_version: z.string(),
            requested_compliance_target: z.string(),
            storyboard: z.object({ id: z.string(), title: z.string() }),
            step: z.any(),
          }),
        },
      },
    },
    400: COMPLIANCE_TARGET_REJECTION_RESPONSE,
    404: { description: "Storyboard not found or has no steps", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

const StoryboardRunStatusResponseSchema = z.object({
  storyboard_id: z.string(),
  status: z.enum(["passing", "failing", "partial", "untested"]),
  steps_passed: z.number().int(),
  steps_total: z.number().int(),
  failure_count: z.number().int(),
  skipped_count: z.number().int(),
  first_failed_step_id: z.string().nullable(),
  first_failed_step_title: z.string().nullable(),
  first_failed_step_task: z.string().nullable(),
  first_failure_message: z.string().nullable(),
  first_failure_validations: z.array(z.any()),
  skipped_steps: z.array(StoryboardSkippedStepSchema),
  verdict_explanation: StoryboardVerdictExplanationSchema.nullable(),
});

const StoryboardRunDiagnosticResponseSchema = z.object({
  run_id: z.string(),
  agent_url: z.string(),
  storyboard_id: z.string(),
  phase_id: z.string(),
  step_id: z.string(),
  task: z.string(),
  response_status: z.number().int().nullable().optional(),
  error_text: z.string().nullable().optional(),
  failed_validations_jsonb: z.any().optional(),
  adcp_error_jsonb: z.any().optional(),
});

registry.registerPath({
  method: "post",
  path: "/api/registry/agents/{encodedUrl}/storyboard/{storyboardId}/run",
  operationId: "runStoryboard",
  summary: "Run full storyboard evaluation",
  description:
    "Execute all steps of a storyboard against an agent and record the compliance result. Requires authentication and ownership.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
      storyboardId: z.string(),
    }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            organization_id: z.string().optional().openapi({ description: "Selected organization ID. The caller must own the agent in this organization." }),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Storyboard run result with annotated phases",
      content: {
        "application/json": {
          schema: z.object({
            storyboard: z.object({
              id: z.string(),
              title: z.string(),
              category: z.string(),
              narrative: z.string().optional(),
            }),
            agent: z.object({
              url: z.string(),
              profile: z.any(),
            }),
            adcp_version: z.string(),
            requested_compliance_target: z.string(),
            badge_eligible: z.boolean(),
            badge_eligible_adcp_versions: z.array(z.string()),
            run_id: z.string().openapi({ description: "Compliance run id written by this owner-triggered storyboard run." }),
            completeness: z.enum(['complete', 'timed_out', 'not_completed']),
            is_authoritative: z.boolean(),
            provenance: ComplianceRunProvenanceSchema.nullable(),
            storyboard_status: StoryboardRunStatusResponseSchema.openapi({ description: "Persisted storyboard verdict for this run, using the same executable-step semantics as agent_storyboard_status." }),
            phases: z.any(),
            summary: z.any(),
            diagnostics: z.array(StoryboardRunDiagnosticResponseSchema).openapi({ description: "Owner-scoped failing-step validation summary for this run. Full request/response diagnostics remain available via /compliance/diagnostics?run_id=..." }),
            observations: z.any(),
            total_duration_ms: z.number(),
            test_kit: z.any().nullable(),
          }),
        },
      },
    },
    400: { description: "Invalid agent URL", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Storyboard not found", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

registry.registerPath({
  method: "post",
  path: "/api/registry/agents/{encodedUrl}/storyboard/{storyboardId}/compare",
  operationId: "compareStoryboard",
  summary: "Compare storyboard against reference agent",
  description:
    "Run a storyboard against both the target agent and the public reference agent, returning side-by-side results. Requires authentication and ownership.",
  tags: ["Agent Compliance"],
  security: [{ bearerAuth: [] }, { oauth2: [] }],
  request: {
    params: z.object({
      encodedUrl: z.string().openapi({ description: "URL-encoded agent URL" }),
      storyboardId: z.string(),
    }),
    body: {
      content: {
        "application/json": {
          schema: z.object({
            organization_id: z.string().optional().openapi({ description: "Selected organization ID. The caller must own the agent in this organization." }),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Side-by-side comparison results",
      content: {
        "application/json": {
          schema: z.object({
            storyboard: z.object({ id: z.string(), title: z.string(), category: z.string() }),
            user_agent: z.object({ url: z.string(), profile: z.any(), summary: z.any() }),
            reference_agent: z.object({ url: z.string(), name: z.string(), profile: z.any(), summary: z.any() }),
            adcp_version: z.string(),
            requested_compliance_target: z.string(),
            badge_eligible: z.boolean(),
            badge_eligible_adcp_versions: z.array(z.string()),
            phases: z.any(),
            total_duration_ms: z.number(),
          }),
        },
      },
    },
    400: { description: "Invalid agent URL", content: { "application/json": { schema: ErrorSchema } } },
    401: { description: "Authentication required", content: { "application/json": { schema: ErrorSchema } } },
    403: { description: "Not authorized", content: { "application/json": { schema: ErrorSchema } } },
    404: { description: "Storyboard not found", content: { "application/json": { schema: ErrorSchema } } },
    500: { description: "Server error", content: { "application/json": { schema: ErrorSchema } } },
  },
});

// ── Router factory ──────────────────────────────────────────────

const registryAgentService = new AgentService();

export function createRegistryApiRouter(config: RegistryApiConfig): Router {
  return createRegistryApiRouters(config).router;
}

function parseRequestedOrganizationId(value: unknown):
  | { ok: true; organizationId: string | undefined }
  | { ok: false } {
  if (value === undefined) return { ok: true, organizationId: undefined };
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 255 ||
    value !== value.trim()
  ) {
    return { ok: false };
  }
  return { ok: true, organizationId: value };
}

function parseRequestedOrganizationQuery(query: Record<string, unknown>):
  | { ok: true; organizationId: string | undefined }
  | { ok: false } {
  // Express's simple query parser preserves bracketed keys literally, so
  // `?org[]=...` would otherwise look like an omitted `org`. Reject alternate
  // object/array spellings rather than silently falling back to another org.
  if (Object.keys(query).some(key => key !== "org" && (key.startsWith("org[") || key.startsWith("org.")))) {
    return { ok: false };
  }
  return parseRequestedOrganizationId(query.org);
}

function buildVerifiedRoleVersions(
  badges: ReadonlyArray<{ role: string; adcp_version: string }>,
): Record<string, string[]> {
  const versions: Record<string, string[]> = {};
  for (const badge of badges) {
    const roleVersions = versions[badge.role] ?? [];
    if (!roleVersions.includes(badge.adcp_version)) {
      roleVersions.push(badge.adcp_version);
      versions[badge.role] = roleVersions;
    }
  }
  for (const roleVersions of Object.values(versions)) {
    roleVersions.sort((left, right) => compareAdcpVersions(right, left));
  }
  return versions;
}

function invalidBadgeRoleBody(role: string) {
  const detail = `Invalid role "${role}". Valid roles: ${VALID_BADGE_ROLES.join(', ')}`;
  return {
    error: detail,
    code: "invalid_role" as const,
    message: detail,
    valid_roles: [...VALID_BADGE_ROLES],
  };
}

export function createRegistryApiRouters(config: RegistryApiConfig): {
  router: Router;
  v1AgentsRouter: Router;
  complianceRefreshQueue: ComplianceRefreshQueue;
} {
  const router = Router();
  const {
    brandManager,
    brandDb,
    propertyDb,
    adagentsManager,
    crawler,
    registryRequestsDb,
    requireAuth: authMiddleware,
    optionalAuth: optionalAuthMiddleware,
  } = config;
  const noopMiddleware: RequestHandler = (_req, _res, next) => next();
  const optAuth: RequestHandler = optionalAuthMiddleware ?? noopMiddleware;
  const orgDb = new OrganizationDatabase();
  const publisherDb = new PublisherDatabase();

  const catalogDb = new CatalogDatabase();

  // Source mapping: catalog sources → legacy source labels for API consumers
  const CATALOG_SOURCE_MAP: Record<string, string> = {
    authoritative: 'adagents_json',
    contributed: 'community',
    enriched: 'enriched',
  };

  // ── API Discovery ─────────────────────────────────────────────

  router.get("/", (_req, res) => {
    res.json({
      name: "AgenticAdvertising.org Registry API",
      version: "1.0.0",
      documentation: "https://docs.adcontextprotocol.org/docs/registry/index",
      openapi: "https://agenticadvertising.org/openapi/registry.yaml",
      endpoints: {
        brands: "/api/brands/registry",
        properties: "/api/properties/registry",
        policies: "/api/policies/registry",
        agents: "/api/registry/agents",
        search: "/api/search",
      },
    });
  });

  // ── Brand Resolution ──────────────────────────────────────────

  const BRAND_SOURCE_VALUES = ['hosted', 'brand_json', 'enriched', 'community'] as const;
  type BrandSourceParam = typeof BRAND_SOURCE_VALUES[number];

  router.get("/brands/registry", async (req, res) => {
    try {
      const searchParam = getSingleQueryParam(req.query.search, "search");
      const sourceParam = getSingleQueryParam(req.query.source, "source");
      const houseDomainParam = getSingleQueryParam(req.query.house_domain, "house_domain");
      const paramError = searchParam.error ?? sourceParam.error ?? houseDomainParam.error;
      if (paramError) {
        return res.status(400).json({ error: paramError });
      }

      const search = searchParam.value;
      const limit = req.query.limit ? Math.min(parseInt(req.query.limit as string), 5000) : undefined;
      const offset = parseInt(req.query.offset as string) || 0;

      if (sourceParam.value && !(BRAND_SOURCE_VALUES as readonly string[]).includes(sourceParam.value)) {
        return res.status(400).json({ error: `Invalid source filter. Valid values: ${BRAND_SOURCE_VALUES.join(', ')}` });
      }

      const source = sourceParam.value as BrandSourceParam | undefined;

      const house_domain = houseDomainParam.value !== undefined
        ? canonicalizeBrandDomain(houseDomainParam.value)
        : undefined;
      if (house_domain !== undefined && !isValidDomain(house_domain)) {
        return res.status(400).json({ error: "house_domain must be a bare domain such as pg.com" });
      }

      const house = house_domain !== undefined ? await brandDb.getRegistryHouse(house_domain) : undefined;
      const [brands, stats] = await Promise.all([
        brandDb.getAllBrandsForRegistry({ search, limit, offset, source, house }),
        brandDb.getBrandRegistryStats(search, house),
      ]);

      if (!house) return res.json({ brands, stats });
      return res.json({
        brands,
        stats,
        house: house.record ? { domain: house.domain, ...house.record } : null,
      });
    } catch (error) {
      logger.error({ error }, "Failed to list brands");
      return res.status(500).json({ error: "Failed to list brands" });
    }
  });

  router.get("/brands/history", async (req, res) => {
    try {
      const domain = extractDomain((req.query.domain as string) || "");
      if (!domain) {
        return res.status(400).json({ error: "domain parameter required" });
      }
      const rawLimit = parseInt(req.query.limit as string, 10);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 20;
      const rawOffset = parseInt(req.query.offset as string, 10);
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

      const [revisions, total] = await Promise.all([
        brandDb.getBrandRevisions(domain, { limit, offset }),
        brandDb.getBrandRevisionCount(domain),
      ]);

      if (total === 0) {
        const brand = await brandDb.getDiscoveredBrandByDomain(domain);
        if (!brand) {
          return res.status(404).json({ error: "Brand not found", domain });
        }
      }

      return res.json({
        domain,
        total,
        revisions: revisions.map((r) => ({
          revision_number: r.revision_number,
          editor_name: publicEditorName(r.editor_name) ?? "system",
          edit_summary: r.edit_summary,
          source: (r.snapshot as Record<string, unknown>)?.source_type,
          is_rollback: r.is_rollback,
          rolled_back_to: r.rolled_back_to,
          created_at: r.created_at.toISOString(),
        })),
      });
    } catch (error) {
      logger.error({ error }, "Failed to get brand history");
      return res.status(500).json({ error: "Failed to get brand history" });
    }
  });

  router.get("/brands/find", async (req, res) => {
    try {
      const q = (req.query.q as string | undefined)?.trim();
      if (!q || q.length < 2) {
        return res.status(400).json({ error: "q parameter required (min 2 characters)" });
      }
      const rawLimit = parseInt(req.query.limit as string, 10);
      const limit = Number.isFinite(rawLimit) ? Math.min(rawLimit, 50) : 10;
      const results = await brandDb.findCompany(q, { limit });
      return res.json({ results });
    } catch (error) {
      logger.error({ error }, "Failed to find company");
      return res.status(500).json({ error: "Failed to find company" });
    }
  });

  router.get("/brands/resolve", registryReadRateLimiter, async (req, res) => {
    try {
      const domain = typeof req.query.domain === 'string'
        ? req.query.domain.trim().toLowerCase()
        : '';
      const fresh = req.query.fresh === "true";
      if (!isValidDomain(domain)) {
        res.setHeader("Cache-Control", brandResolveCacheControl("error", fresh));
        return res.status(400).json({ error: "Invalid domain format" });
      }

      const resolution = await brandManager.resolveBrandWithDiagnostics(domain, { skipCache: fresh });
      const resolved = resolution.brand;
      const discovered = await brandDb.getDiscoveredBrandByDomain(domain);
      // Report why this request fell back, from this request's own attempt.
      const liveValidation = fresh && !resolved ? resolution.last_attempt : undefined;
      if (!resolved) {
        // Hide orphaned manifests and explicitly non-public rows. The manifest
        // is preserved server-side for adoption-at-claim-time but must not
        // surface on public read paths until the next claim is applied.
        if (discovered && !discovered.manifest_orphaned && discovered.is_public !== false) {
          registryRequestsDb
            .markResolved("brand", domain, discovered.canonical_domain || discovered.domain)
            .catch((err) => logger.debug({ err }, "Registry request tracking failed"));
          const [selected] = await annotateLogoBackgrounds([storedBrandResolutionResponse(
            discovered,
            liveValidation ? serializeBrandValidation(liveValidation) : undefined,
          )]);
          res.setHeader("Cache-Control", brandResolveCacheControl(selected.source, fresh));
          recordBrandResolutionOutcome(selected.source);
          return res.json(selected);
        }
        registryRequestsDb
          .trackRequest("brand", domain)
          .catch((err) => logger.debug({ err }, "Registry request tracking failed"));

        const validation = liveValidation ?? await brandManager.validateDomain(domain);
        res.setHeader("Cache-Control", brandResolveCacheControl("miss", fresh));
        recordBrandResolutionOutcome("miss");
        return res.status(404).json({
          error: "Brand not found",
          domain,
          file_status: validation.status_code,
        });
      }

      const [selected] = await annotateLogoBackgrounds([
        selectResolvedBrandResponse(resolved, discovered, fresh),
      ]);
      registryRequestsDb
        .markResolved("brand", domain, selected.canonical_domain)
        .catch((err) => logger.debug({ err }, "Registry request tracking failed"));
      res.setHeader("Cache-Control", brandResolveCacheControl(selected.source, fresh));
      recordBrandResolutionOutcome(selected.source);
      return res.json(selected);
    } catch (error) {
      logger.error({ error }, "Failed to resolve brand");
      res.setHeader("Cache-Control", brandResolveCacheControl("error"));
      recordBrandResolutionOutcome("error");
      return res.status(500).json({ error: "Failed to resolve brand" });
    }
  });

  /**
   * Enrich brand.json agent entries with AAO verification status.
   * Scans data for agent URLs and appends an `aao_verification`
   * block where badges exist. The block's shape is the contract
   * documented at {@link buildAaoVerificationBlock} in
   * services/aao-verification-enrichment.ts — the route handler
   * is the I/O layer; the builder is the unit-testable shaping
   * logic.
   */
  async function enrichBrandDataWithVerification(data: unknown): Promise<unknown> {
    if (!data || typeof data !== 'object') return data;

    // Collect all agent URLs from brand.json data
    const agentUrls: string[] = [];
    function collectAgentUrls(obj: unknown) {
      if (!obj || typeof obj !== 'object') return;
      if (Array.isArray(obj)) { obj.forEach(collectAgentUrls); return; }
      const rec = obj as Record<string, unknown>;
      if (typeof rec.url === 'string' && typeof rec.type === 'string') {
        agentUrls.push(rec.url as string);
      }
      // Check house.agents and brands[].agents
      if (rec.agents && Array.isArray(rec.agents)) rec.agents.forEach(collectAgentUrls);
      if (rec.brands && Array.isArray(rec.brands)) rec.brands.forEach(collectAgentUrls);
      if (rec.house && typeof rec.house === 'object') collectAgentUrls(rec.house);
    }
    collectAgentUrls(data);

    if (agentUrls.length === 0) return data;

    let badgeMap: Map<string, Awaited<ReturnType<typeof complianceDb.getBadgesForAgent>>>;
    try {
      badgeMap = await complianceDb.bulkGetActiveBadges(agentUrls);
    } catch {
      return data; // Table may not exist yet
    }

    if (badgeMap.size === 0) return data;

    // Deep clone and enrich agent entries
    const enriched = JSON.parse(JSON.stringify(data));
    function enrichAgentEntries(obj: unknown) {
      if (!obj || typeof obj !== 'object') return;
      if (Array.isArray(obj)) { obj.forEach(enrichAgentEntries); return; }
      const rec = obj as Record<string, unknown>;
      if (typeof rec.url === 'string' && typeof rec.type === 'string') {
        const badges = badgeMap.get(rec.url as string);
        const block = badges ? buildAaoVerificationBlock(badges) : null;
        if (block) {
          rec.aao_verification = block;
        }
      }
      if (rec.agents && Array.isArray(rec.agents)) rec.agents.forEach(enrichAgentEntries);
      if (rec.brands && Array.isArray(rec.brands)) rec.brands.forEach(enrichAgentEntries);
      if (rec.house && typeof rec.house === 'object') enrichAgentEntries(rec.house);
    }
    enrichAgentEntries(enriched);

    return enriched;
  }

  router.get("/brands/brand-json", registryReadRateLimiter, async (req, res) => {
    try {
      // Responses may carry live badge state; never let an enriched manifest
      // retain verified=true after an opt-out transition.
      res.setHeader("Cache-Control", "no-store");
      const domain = ((req.query.domain as string) || "").toLowerCase();
      const fresh = req.query.fresh === "true";
      if (!isValidDomain(domain)) {
        return res.status(400).json({ error: "Invalid domain format" });
      }

      let liveValidation: Awaited<ReturnType<typeof brandManager.validateDomain>> | undefined;

      // If fresh=true, fetch the live document from the domain and return it.
      // This anonymous, read-rate-limited GET deliberately does not write the
      // registry: persistence runs the crawler's validation and trust passes,
      // which an unauthenticated read must not be able to trigger. To store
      // the live document, POST /api/brands/:domain/refresh.
      if (fresh) {
        const result = await brandManager.validateDomain(domain, { skipCache: true });
        liveValidation = result;
        if (result.valid && result.raw_data) {
          const enrichedData = await enrichBrandDataWithVerification(result.raw_data);
          return res.json({
            domain: result.domain,
            url: result.url,
            variant: result.variant,
            data: enrichedData,
            warnings: result.warnings,
            promoted_from_schema: result.promoted_from_schema,
          });
        }
        // Live fetch failed — fall through to DB cache
      }

      // Serve from DB — single brands table
      const brand = await brandDb.getDiscoveredBrandByDomain(domain);
      if (brand && brand.is_public !== false) {
        const manifest = stripLegacyBrandContext(brand.brand_manifest) || {};
        const data = { name: brand.brand_name || domain, ...manifest };
        const enrichedData = await enrichBrandDataWithVerification(data);

        const variant = brand.source_type === "brand_json"
          ? storedBrandJsonVariant(manifest)
          : undefined;
        const url = brand.source_type === "brand_json"
          ? `https://${domain}/.well-known/brand.json`
          : `https://agenticadvertising.org/brands/${domain}/brand.json`;

        return res.json({
          domain,
          url,
          variant,
          data: enrichedData,
          ...(liveValidation ? {
            live_brand_json: serializeBrandValidation(liveValidation),
          } : {}),
        });
      }

      // Nothing in DB — try live fetch as last resort
      const result = await brandManager.validateDomain(domain);
      if (result.valid && result.raw_data) {
        const enrichedData = await enrichBrandDataWithVerification(result.raw_data);
        return res.json({
          domain: result.domain,
          url: result.url,
          variant: result.variant,
          data: enrichedData,
          warnings: result.warnings,
          promoted_from_schema: result.promoted_from_schema,
        });
      }

      return res.status(404).json({
        error: "Brand not found or invalid",
        domain,
        errors: result.errors,
      });
    } catch (error) {
      logger.error({ error }, "Failed to fetch brand.json");
      return res.status(500).json({ error: "Failed to fetch brand data" });
    }
  });

  router.get("/brands/enrich", optAuth, async (req, res) => {
    try {
      const rawDomain = req.query.domain as string;
      if (!rawDomain) {
        return res.status(400).json({ error: "domain parameter required" });
      }

      const domain = extractDomain(rawDomain);
      const includeContext = !!req.user || (req as Request & { isStaticAdminApiKey?: boolean }).isStaticAdminApiKey === true;

      // Return cached enrichment if still fresh (avoids Brandfetch API cost)
      const existing = await brandDb.getDiscoveredBrandByDomain(domain);
      const existingIsCanonical = existing?.source_type === 'brand_json'
        || (existing?.workos_organization_id != null && existing.domain_verified === true);
      if (existing?.has_brand_manifest && existing.brand_manifest
        && (existingIsCanonical || existing.last_validated)) {
        const ageMs = existing.last_validated
          ? Date.now() - new Date(existing.last_validated).getTime()
          : Number.POSITIVE_INFINITY;
        const manifest = stripLegacyBrandContext(existing.brand_manifest) || {};
        const company = (manifest as { company?: unknown }).company;
        if (existingIsCanonical || ageMs < ENRICHMENT_CACHE_MAX_AGE_MS) {
          const contextResult = includeContext && isBrandfetchConfigured()
            ? await fetchBrandContext(domain)
            : undefined;
          const hasContext = contextResult?.success && contextResult.context;
          return res.json({
            success: true,
            domain: existing.domain,
            cached: true,
            manifest,
            ...(company ? { company } : {}),
            source_type: existing.source_type,
            ...(hasContext ? { context: contextResult.context, context_source: 'brandfetch', context_scope: 'ephemeral' } : {}),
            ...(contextResult && !contextResult.success ? { context_error: contextResult.error } : {}),
          });
        }
      }

      if (!isBrandfetchConfigured()) {
        return res.status(503).json({ error: "Brandfetch not configured" });
      }

      const enrichment = await fetchBrandData(domain, { includeContext });

      if (!enrichment.success) {
        return res.status(404).json({ error: enrichment.error, domain });
      }

      const manifest = enrichment.manifest
        ? {
            name: enrichment.manifest.name,
            url: enrichment.manifest.url,
            description: enrichment.manifest.description,
            logos: enrichment.manifest.logos,
            colors: enrichment.manifest.colors,
            fonts: enrichment.manifest.fonts,
            ...(enrichment.company ? { company: enrichment.company } : {}),
          }
        : undefined;
      const sourceType = enrichment.raw ? 'enriched' : undefined;

      // Anyone may look a domain up, but only an identified caller may add
      // the answer to the public registry, and never under a reserved name
      // or a subdomain (#9024). The response is the same either way.
      const persistence = enrichment.raw && enrichment.manifest
        ? decideEnrichmentPersistence({
            requestedDomain: enrichment.domain,
            brandfetchDomain: enrichment.raw.domain,
            authenticated: includeContext,
            existingRecord: existing,
          })
        : null;
      if (persistence && !persistence.persist) {
        logger.info({ domain, reason: persistence.reason }, 'Enrichment result returned without saving it');
      }

      if (enrichment.raw && enrichment.manifest && persistence?.persist) {
        brandDb.upsertDiscoveredBrand({
          domain: enrichment.domain,
          brand_name: enrichment.manifest.name,
          brand_manifest: manifest,
          has_brand_manifest: true,
          source_type: 'enriched',
          enrichment_provider: 'brandfetch',
        }).catch((err) => logger.warn({ err, domain }, 'Failed to save enrichment result'));
      }

      return res.json({
        success: true,
        domain: enrichment.domain,
        cached: false,
        manifest,
        ...(enrichment.company ? { company: enrichment.company } : {}),
        ...(sourceType ? { source_type: sourceType } : {}),
        ...(includeContext && enrichment.context ? { context: enrichment.context, context_source: 'brandfetch', context_scope: 'ephemeral' } : {}),
        ...(includeContext && enrichment.contextError ? { context_error: enrichment.contextError } : {}),
      });
    } catch (error) {
      logger.error({ error }, "Failed to enrich brand");
      return res.status(500).json({ error: "Failed to enrich brand" });
    }
  });

  router.post("/brands/resolve/bulk", (_req, res, next) => {
    // Shared HTTP caches do not safely key public POST responses by request
    // body. Set this before rate limiters so every bulk outcome is no-store.
    res.setHeader("Cache-Control", "no-store");
    next();
  }, bulkResolveRateLimiter, brandBulkDomainRateLimiter, async (req, res) => {
    try {
      const { domains } = req.body;

      if (!Array.isArray(domains) || domains.length === 0) {
        return res.status(400).json({ error: "domains array required" });
      }
      if (domains.length > BRAND_BULK_RESOLVE_MAX_DOMAINS) {
        return res.status(400).json({ error: `Maximum ${BRAND_BULK_RESOLVE_MAX_DOMAINS} domains per request` });
      }
      if (!domains.every((d: unknown) =>
        typeof d === "string" && isValidDomain(d.trim().toLowerCase())
      )) {
        return res.status(400).json({ error: "All domains must be bare multi-label DNS hostnames" });
      }

      const results: Record<string, ResolvedBrandResponse | null> = {};
      const uniqueDomains = [...new Set(domains.map((d: string) => d.trim().toLowerCase()))];

      for (let i = 0; i < uniqueDomains.length; i += BRAND_BULK_PROCESS_CONCURRENCY) {
        const batch = uniqueDomains.slice(i, i + BRAND_BULK_PROCESS_CONCURRENCY);
        const settled = await Promise.allSettled(
          batch.map(async (domain) => {
            const resolved = await brandBulkResolveSemaphore.run(
              () => brandManager.resolveBrand(domain),
            );
            const discovered = await brandDb.getDiscoveredBrandByDomain(domain);
            if (resolved) {
              const selected = selectResolvedBrandResponse(resolved, discovered, false);
              registryRequestsDb.markResolved("brand", domain, selected.canonical_domain).catch((err) => logger.debug({ err }, "Registry request tracking failed"));
              return {
                domain,
                result: selected,
                outcome: selected.source,
              };
            }

            // Hide orphaned manifests and explicitly non-public rows; same
            // rationale as the single-resolve route above.
            if (discovered && !discovered.manifest_orphaned && discovered.is_public !== false) {
              registryRequestsDb.markResolved("brand", domain, discovered.canonical_domain || discovered.domain).catch((err) => logger.debug({ err }, "Registry request tracking failed"));
              return {
                domain,
                result: storedBrandResolutionResponse(discovered),
                outcome: resolvedStoredBrandSource(discovered),
              };
            }

            registryRequestsDb.trackRequest("brand", domain).catch((err) => logger.debug({ err }, "Registry request tracking failed"));
            return { domain, result: null, outcome: "miss" as const };
          })
        );

        for (const outcome of settled) {
          if (outcome.status === "fulfilled") {
            results[outcome.value.domain] = outcome.value.result;
            recordBrandResolutionOutcome(outcome.value.outcome);
          } else if (outcome.reason instanceof SemaphoreOverloadedError) {
            // Shedding one domain means the process is saturated; say so rather
            // than returning a partial map that reads as unresolvable domains.
            throw outcome.reason;
          } else {
            // A partial bulk map would make an internal failure look like an
            // ordinary miss and could be cached as a success. Fail the whole
            // request so its no-store error policy and telemetry are accurate.
            throw outcome.reason;
          }
        }
      }

      const resolvedDomains = Object.keys(results).filter((domain) => results[domain] !== null);
      const annotated = await annotateLogoBackgrounds(
        resolvedDomains.map((domain) => results[domain] as ResolvedBrandResponse),
      );
      resolvedDomains.forEach((domain, i) => {
        results[domain] = annotated[i];
      });

      return res.json({ results });
    } catch (error) {
      if (error instanceof SemaphoreOverloadedError) {
        logger.warn({ ip: req.ip }, "Brand bulk resolve shed load");
        res.setHeader("Retry-After", "5");
        recordBrandResolutionOutcome("error");
        return res.status(503).json({
          error: "Brand resolution is busy",
          message: "Too much resolution work is already queued. Retry shortly.",
        });
      }
      logger.error({ error }, "Failed to bulk resolve brands");
      recordBrandResolutionOutcome("error");
      return res.status(500).json({ error: "Failed to bulk resolve brands" });
    }
  });

  const saveMiddleware = authMiddleware ? [authMiddleware, brandCreationRateLimiter] : [brandCreationRateLimiter];

  router.post("/brands/save", ...saveMiddleware, async (req, res) => {
    try {
      const { brand_name, brand_manifest } = req.body;
      const rawDomain = req.body.domain as string;

      if (!rawDomain || typeof rawDomain !== "string") {
        return res.status(400).json({ error: "domain is required" });
      }
      if (!brand_name || typeof brand_name !== "string") {
        return res.status(400).json({ error: "brand_name is required" });
      }

      const domain = extractDomain(rawDomain);
      const domainPattern = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
      if (!domainPattern.test(domain)) {
        return res.status(400).json({ error: "Invalid domain format" });
      }

      if (getSandboxBrand(domain)) {
        return res.status(409).json({
          error: "This is an AgenticAdvertising.org sandbox test brand from the compliance test kits and cannot be edited",
          domain,
        });
      }

      // Block edits when a verified member org owns this domain
      const hostedBrand = await brandDb.getHostedBrandByDomain(domain);
      if (hostedBrand?.domain_verified) {
        return res.status(409).json({
          error: "This brand is managed by a verified member organization",
          domain,
        });
      }

      const existing = await brandDb.getDiscoveredBrandByDomain(domain);

      if (existing) {
        if (existing.source_type === "brand_json") {
          return res.status(409).json({
            error: "Cannot edit authoritative brand (managed via brand.json)",
            domain,
          });
        }

        if (existing.review_status === "pending") {
          return res.status(409).json({
            error: "Cannot edit brand pending review",
            domain,
          });
        }

        const editInput: Parameters<typeof brandDb.editDiscoveredBrand>[1] = {
          brand_name,
          edit_summary: "API: updated brand data",
          editor_user_id: req.user!.id,
          editor_email: req.user!.email,
          editor_name: `${req.user!.firstName || ""} ${req.user!.lastName || ""}`.trim() || req.user!.email,
        };
        if (brand_manifest !== undefined) {
          editInput.brand_manifest = brand_manifest;
          editInput.has_brand_manifest = !!brand_manifest;
        }

        const { brand, revision_number } = await brandDb.editDiscoveredBrand(domain, editInput);

        return res.json({
          success: true,
          message: `Brand "${brand_name}" updated in registry (revision ${revision_number})`,
          domain: brand.domain,
          id: brand.id,
          revision_number,
        });
      }

      const saved = await brandDb.upsertDiscoveredBrand({
        domain,
        brand_name,
        brand_manifest,
        has_brand_manifest: brand_manifest !== undefined ? !!brand_manifest : undefined,
        source_type: "community",
      });

      return res.json({
        success: true,
        message: `Brand "${brand_name}" saved to registry`,
        domain: saved.domain,
        id: saved.id,
      });
    } catch (error) {
      logger.error({ error }, "Failed to save brand");
      return res.status(500).json({ error: "Failed to save brand" });
    }
  });

  // ── Property Resolution ───────────────────────────────────────

  router.get("/properties/registry", async (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit as string) || 100, 5000);
      const offset = parseInt(req.query.offset as string) || 0;
      const search = req.query.search as string;
      const source = req.query.source as string | undefined;

      // Validate and map legacy source filter to catalog source
      const SOURCE_FILTER_MAP: Record<string, string> = {
        adagents_json: 'authoritative',
        community: 'contributed',
        enriched: 'enriched',
      };
      if (source && !(source in SOURCE_FILTER_MAP)) {
        return res.status(400).json({ error: `Invalid source filter. Valid values: ${Object.keys(SOURCE_FILTER_MAP).join(', ')}` });
      }
      const catalogSource = source ? SOURCE_FILTER_MAP[source] : undefined;

      const [properties, catalogStats] = await Promise.all([
        catalogDb.getPropertiesForRegistry({ search, limit, offset, source: catalogSource }),
        catalogDb.getRegistryStats(search),
      ]);

      // Map catalog stats to legacy labels
      const stats = {
        total: catalogStats.total,
        community: (catalogStats.contributed || 0) + (catalogStats.enriched || 0),
        adagents_json: catalogStats.authoritative || 0,
        hosted: 0,
      };

      return res.json({
        properties: properties.map(p => ({
          ...p,
          source: CATALOG_SOURCE_MAP[p.source] || p.source,
        })),
        stats,
      });
    } catch (error) {
      logger.error({ error }, "Failed to list properties");
      return res.status(500).json({ error: "Failed to list properties" });
    }
  });

  router.get("/properties/history", async (req, res) => {
    try {
      const domain = extractDomain((req.query.domain as string) || "");
      if (!domain) {
        return res.status(400).json({ error: "domain parameter required" });
      }
      const rawLimit = parseInt(req.query.limit as string, 10);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 20;
      const rawOffset = parseInt(req.query.offset as string, 10);
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

      const [revisions, total] = await Promise.all([
        propertyDb.getPropertyRevisions(domain, { limit, offset }),
        propertyDb.getPropertyRevisionCount(domain),
      ]);

      if (total === 0) {
        const hosted = await propertyDb.getHostedPropertyByDomain(domain);
        const discovered = await propertyDb.getDiscoveredPropertiesByDomain(domain);
        if (!hosted && discovered.length === 0) {
          return res.status(404).json({ error: "Property not found", domain });
        }
      }

      return res.json({
        domain,
        total,
        revisions: revisions.map((r) => ({
          revision_number: r.revision_number,
          editor_name: publicEditorName(r.editor_name) ?? "system",
          edit_summary: r.edit_summary,
          source: (r.snapshot as Record<string, unknown>)?.source_type,
          is_rollback: r.is_rollback,
          rolled_back_to: r.rolled_back_to,
          created_at: r.created_at.toISOString(),
        })),
      });
    } catch (error) {
      logger.error({ error }, "Failed to get property history");
      return res.status(500).json({ error: "Failed to get property history" });
    }
  });

  router.get("/properties/resolve", async (req, res) => {
    try {
      const domain = req.query.domain as string;
      if (!domain) {
        return res.status(400).json({ error: "domain parameter required" });
      }

      // Check hosted first
      const hosted = await propertyDb.getHostedPropertyByDomain(domain);
      if (hosted && hosted.is_public) {
        registryRequestsDb.markResolved("property", domain, hosted.publisher_domain).catch((err) => logger.debug({ err }, "Registry request tracking failed"));
        return res.json({
          publisher_domain: hosted.publisher_domain,
          source: "hosted",
          authorized_agents: hosted.adagents_json.authorized_agents,
          properties: hosted.adagents_json.properties,
          contact: hosted.adagents_json.contact,
          verified: hosted.domain_verified,
        });
      }

      // Check discovered
      const discovered = await propertyDb.getDiscoveredPropertiesByDomain(domain);
      if (discovered.length > 0) {
        registryRequestsDb.markResolved("property", domain, domain).catch((err) => logger.debug({ err }, "Registry request tracking failed"));
        const agents = await propertyDb.getAgentAuthorizationsForDomain(domain);
        return res.json({
          publisher_domain: domain,
          source: "adagents_json",
          authorized_agents: [...new Set(agents.map((a) => a.agent_url))].map((url) => ({ url })),
          properties: discovered.map((p) => ({
            id: p.property_id,
            type: p.property_type,
            name: p.name,
            identifiers: p.identifiers,
            tags: p.tags,
          })),
          verified: true,
        });
      }

      // Try live validation
      const validation = await adagentsManager.validateDomain(domain);
      if (validation.valid && validation.raw_data) {
        registryRequestsDb.markResolved("property", domain, domain).catch((err) => logger.debug({ err }, "Registry request tracking failed"));
        return res.json({
          publisher_domain: domain,
          source: "adagents_json",
          authorized_agents: validation.raw_data.authorized_agents,
          properties: validation.raw_data.properties,
          contact: validation.raw_data.contact,
          verified: true,
        });
      }

      registryRequestsDb.trackRequest("property", domain).catch((err) => logger.debug({ err }, "Registry request tracking failed"));
      return res.status(404).json({ error: "Property not found", domain });
    } catch (error) {
      logger.error({ error }, "Failed to resolve property");
      return res.status(500).json({ error: "Failed to resolve property" });
    }
  });

  router.get("/properties/validate", async (req, res) => {
    try {
      const domain = req.query.domain as string;
      if (!domain) {
        return res.status(400).json({ error: "domain parameter required" });
      }

      let normalizedDomain: string;
      try {
        normalizedDomain = await validateCrawlDomain(domain);
      } catch (err) {
        return res.status(400).json({ error: `Invalid domain: ${(err as Error).message}` });
      }

      const validation = await adagentsManager.validateDomain(normalizedDomain);
      return res.json(validation);
    } catch (error) {
      logger.error({ error }, "Failed to validate property");
      return res.status(500).json({ error: "Failed to validate" });
    }
  });

  router.post("/properties/resolve/bulk", bulkResolveRateLimiter, async (req, res) => {
    try {
      const { domains } = req.body;

      if (!Array.isArray(domains) || domains.length === 0) {
        return res.status(400).json({ error: "domains array required" });
      }
      if (domains.length > 100) {
        return res.status(400).json({ error: "Maximum 100 domains per request" });
      }
      if (!domains.every((d: unknown) => typeof d === "string" && d.length > 0)) {
        return res.status(400).json({ error: "All domains must be non-empty strings" });
      }

      const CONCURRENCY = 10;
      const results: Record<string, unknown> = {};
      const uniqueDomains = [...new Set(domains.map((d: string) => d.toLowerCase()))];

      for (let i = 0; i < uniqueDomains.length; i += CONCURRENCY) {
        const batch = uniqueDomains.slice(i, i + CONCURRENCY);
        const settled = await Promise.allSettled(
          batch.map(async (domain) => {
            const hosted = await propertyDb.getHostedPropertyByDomain(domain);
            if (hosted && hosted.is_public) {
              registryRequestsDb.markResolved("property", domain, hosted.publisher_domain).catch((err) => logger.debug({ err }, "Registry request tracking failed"));
              return {
                domain,
                result: {
                  publisher_domain: hosted.publisher_domain,
                  source: "hosted",
                  authorized_agents: hosted.adagents_json.authorized_agents,
                  properties: hosted.adagents_json.properties,
                  verified: hosted.domain_verified,
                },
              };
            }

            const discovered = await propertyDb.getDiscoveredPropertiesByDomain(domain);
            if (discovered.length > 0) {
              registryRequestsDb.markResolved("property", domain, domain).catch((err) => logger.debug({ err }, "Registry request tracking failed"));
              const agents = await propertyDb.getAgentAuthorizationsForDomain(domain);
              return {
                domain,
                result: {
                  publisher_domain: domain,
                  source: "adagents_json",
                  authorized_agents: [...new Set(agents.map((a) => a.agent_url))].map((url) => ({ url })),
                  properties: discovered.map((p) => ({
                    id: p.property_id,
                    type: p.property_type,
                    name: p.name,
                  })),
                  verified: true,
                },
              };
            }

            registryRequestsDb.trackRequest("property", domain).catch((err) => logger.debug({ err }, "Registry request tracking failed"));
            return { domain, result: null };
          })
        );

        for (const outcome of settled) {
          if (outcome.status === "fulfilled") {
            results[outcome.value.domain] = outcome.value.result;
          }
        }
      }

      return res.json({ results });
    } catch (error) {
      logger.error({ error }, "Failed to bulk resolve properties");
      return res.status(500).json({ error: "Failed to bulk resolve properties" });
    }
  });

  router.post("/properties/save", ...saveMiddleware, async (req, res) => {
    try {
      const { properties, contact, publisher_domain, sandbox = false } = req.body ?? {};

      if (typeof sandbox !== "boolean") {
        return res.status(400).json({ error: "sandbox must be a boolean" });
      }

      if (!publisher_domain || typeof publisher_domain !== "string") {
        return res.status(400).json({ error: "publisher_domain is required" });
      }

      if (!isRegistryDomain(publisher_domain, { sandbox })) {
        return res.status(400).json({ error: "Invalid publisher_domain: expected a lowercase hostname; reserved test domains require sandbox: true" });
      }

      if (sandbox) {
        return res.json({
          success: true,
          sandbox: true,
          message: `Sandbox: validated property for ${publisher_domain}; nothing was saved`,
          id: randomUUID(),
        });
      }

      // Identity, not authorization: a community-registry row never asserts
      // sales authorization. The owner's origin adagents.json is the sole
      // authorization source, so caller-supplied authorized_agents is dropped
      // and the stored document always carries authorized_agents:[] — matching
      // the community-mirror write path (community-mirrors.ts) and the
      // adagents.json spec, where an empty array asserts "no sales authorization".
      const adagentsJson: Record<string, unknown> = {
        $schema: "https://adcontextprotocol.org/schemas/latest/adagents.json",
        authorized_agents: [],
        properties: properties || [],
      };
      if (contact) {
        adagentsJson.contact = contact;
      }

      const existing = await propertyDb.getHostedPropertyByDomain(publisher_domain);

      if (existing) {
        const discovered = await propertyDb.getDiscoveredPropertiesByDomain(publisher_domain);
        if (discovered.length > 0) {
          return res.status(409).json({
            error: "Cannot edit authoritative property (managed via adagents.json)",
            domain: publisher_domain,
          });
        }

        if (existing.review_status === "pending") {
          return res.status(409).json({
            error: "Cannot edit property pending review",
            domain: publisher_domain,
          });
        }

        // Owner lock: once a domain is origin-verified and bound to an owner
        // (bind-on-verify), only that owner may edit the record. Unverified
        // community rows remain openly editable (the contribute-back path).
        if (existing.origin_verified_at && existing.workos_organization_id) {
          const callerOrgId = await resolveCallerOrgId(req);
          if (existing.workos_organization_id !== callerOrgId) {
            return res.status(403).json({
              error: "Domain is locked to its verified owner; only the owner can edit this record",
              domain: publisher_domain,
            });
          }
        }

        const { property, revision_number } = await propertyDb.editCommunityProperty(publisher_domain, {
          adagents_json: adagentsJson,
          edit_summary: "API: updated property data",
          editor_user_id: req.user!.id,
          editor_email: req.user!.email,
          editor_name: `${req.user!.firstName || ""} ${req.user!.lastName || ""}`.trim() || req.user!.email,
        });

        // Mirror the updated hosted document into the federated index so
        // /api/registry/publisher reflects the new authorized agents +
        // properties immediately. No-op when the property is not public.
        await syncHostedPropertyToFederatedIndex(property);

        return res.json({
          success: true,
          message: `Property "${publisher_domain}" updated in registry (revision ${revision_number})`,
          id: property.id,
          revision_number,
        });
      }

      const saved = await propertyDb.createHostedProperty({
        publisher_domain,
        adagents_json: adagentsJson,
        source_type: "community",
      });

      // Sync runs on create even though the new row is private by default —
      // when an admin later flips is_public=true via the approval flow, that
      // path also calls sync. Call here too so the function is the one
      // place we wire propagation, regardless of which write path runs first.
      await syncHostedPropertyToFederatedIndex(saved);

      return res.json({
        success: true,
        message: `Hosted property created for ${publisher_domain}`,
        id: saved.id,
      });
    } catch (error) {
      if (sendCallerOrganizationAuthError(error, res)) return;
      logger.error({ error }, "Failed to save property");
      return res.status(500).json({ error: "Failed to save property" });
    }
  });

  // ── Domain claim (bind-on-verify) ──────────────────────────────

  // Issue a pending claim for the caller's org. Returns the claim-specific
  // `authoritative_location` URL the caller pastes at their own origin; a later
  // verify-origin reads the token and binds ownership. The token is the
  // per-account artifact that proves WHICH account owns the domain — a plain
  // domain-keyed pointer proves only that the origin endorses AAO hosting.
  router.post("/properties/hosted/:domain/claim", ...saveMiddleware, async (req, res) => {
    try {
      const domain = (req.params.domain || '').toLowerCase();
      if (!isValidDomain(domain)) {
        return res.status(400).json({ error: 'Invalid domain' });
      }
      const callerOrgId = await resolveCallerOrgId(req);
      if (!callerOrgId) {
        return res.status(403).json({ error: 'Claiming a domain requires membership in an organization' });
      }
      const { token, lockedToOrgId } = await propertyDb.issueDomainClaim(domain, callerOrgId);
      if (!token) {
        return res.status(409).json({
          error: 'Domain is already verified and locked to another owner',
          domain,
          locked_to_org_id: lockedToOrgId,
        });
      }
      const authoritativeLocation = `${aaoHostedAdagentsJsonUrl(domain)}?adcp_claim=${token}`;
      return res.json({
        success: true,
        domain,
        authoritative_location: authoritativeLocation,
        instructions:
          `Place a JSON document at https://${domain}/.well-known/adagents.json with ` +
          `{"authoritative_location": "${authoritativeLocation}"}, then call verify-origin. ` +
          `Origin verification binds this domain to your organization.`,
      });
    } catch (error) {
      if (sendCallerOrganizationAuthError(error, res)) return;
      logger.error({ error }, 'Failed to issue domain claim');
      return res.status(500).json({ error: 'Failed to issue domain claim' });
    }
  });

  // ── Origin verification (AAO-hosted publishers) ────────────────

  router.post("/properties/hosted/:domain/verify-origin", ...saveMiddleware, async (req, res) => {
    try {
      const domain = (req.params.domain || '').toLowerCase();
      if (!isValidDomain(domain)) {
        return res.status(400).json({ error: 'Invalid domain' });
      }
      const hosted = await propertyDb.getHostedPropertyByDomain(domain);
      if (!hosted) {
        return res.status(404).json({ error: 'No hosted property for this domain' });
      }
      // Bind-on-verify: ownership is established by the `adcp_claim` token
      // carried in the publisher's origin pointer, NOT by the caller. Any
      // authenticated caller may trigger verification; the outcome binds the
      // claim's org (or no-ops). A squatter cannot make the real origin point
      // at their token, so they can never bind a domain they don't control.
      const outcome = await verifyHostedPropertyOrigin({ hosted });
      if (outcome.verified && outcome.bound_org_id) {
        // Binding flips the row public (is_public=true, review_status=approved).
        // Re-read and mirror that state change into the federated index so
        // /api/registry/publisher reflects it immediately, rather than waiting
        // for the next save. No-op when the row carries no properties.
        const bound = await propertyDb.getHostedPropertyByDomain(domain);
        if (bound) await syncHostedPropertyToFederatedIndex(bound);
        // Disclose bound_org_id only to the org that bound it. Binding is
        // token-driven, so a third party may trigger verification — but it
        // shouldn't learn which org just bound the domain.
        const callerOrgId = await resolveCallerOrgId(req);
        if (outcome.bound_org_id !== callerOrgId) {
          outcome.bound_org_id = undefined;
        }
      }
      return res.json(outcome);
    } catch (error) {
      if (sendCallerOrganizationAuthError(error, res)) return;
      logger.error({ error }, 'Origin verification failed');
      return res.status(500).json({ error: 'Origin verification failed' });
    }
  });

  // ── Property List Check ────────────────────────────────────────

  router.post("/properties/check", bulkResolveRateLimiter, async (req, res) => {
    try {
      const { domains } = req.body;
      if (!Array.isArray(domains)) {
        return res.status(400).json({ error: "domains array is required" });
      }
      if (domains.length > 10000) {
        return res.status(400).json({ error: "Maximum 10,000 domains per request" });
      }

      const results = await propertyCheckService.check(domains);
      const { id: report_id } = await propertyCheckDb.saveReport(results);

      return res.json({ ...results, report_id });
    } catch (error) {
      logger.error({ error }, "Failed to check property list");
      return res.status(500).json({ error: "Failed to check property list" });
    }
  });

  router.get("/properties/check/:reportId", async (req, res) => {
    try {
      const { reportId } = req.params;
      if (!isUuid(reportId)) {
        return res.status(404).json({ error: "Report not found or expired" });
      }
      const results = await propertyCheckDb.getReport(reportId);
      if (!results) {
        return res.status(404).json({ error: "Report not found or expired" });
      }
      return res.json(results);
    } catch (error) {
      logger.error({ error }, "Failed to retrieve property check report");
      return res.status(500).json({ error: "Failed to retrieve report" });
    }
  });

  // ── Bulk Property Check ─────────────────────────────────────────

  router.post("/properties/check/bulk", bulkResolveRateLimiter, async (req, res) => {
    try {
      const { identifiers } = req.body;
      if (!Array.isArray(identifiers) || !identifiers.every((i: unknown) => typeof i === 'string')) {
        return res.status(400).json({ error: "identifiers must be an array of strings" });
      }
      if (identifiers.length > 10000) {
        return res.status(400).json({ error: "Maximum 10,000 identifiers per request" });
      }

      const results = await bulkCheckService.check(identifiers);
      const reportId = await bulkCheckService.saveReport(results);

      return res.json({ ...results, report_id: reportId });
    } catch (error) {
      logger.error({ error }, "Failed to run bulk property check");
      return res.status(500).json({ error: "Failed to run bulk property check" });
    }
  });

  router.get("/properties/check/bulk/:reportId", async (req, res) => {
    try {
      const { reportId } = req.params;
      if (!isUuid(reportId)) {
        return res.status(404).json({ error: "Report not found or expired" });
      }
      const results = await bulkCheckService.getReport(reportId);
      if (!results) {
        return res.status(404).json({ error: "Report not found or expired" });
      }
      return res.json(results);
    } catch (error) {
      logger.error({ error }, "Failed to retrieve bulk check report");
      return res.status(500).json({ error: "Failed to retrieve report" });
    }
  });

  // ── Validation Tools ──────────────────────────────────────────

  router.post("/adagents/validate", async (req, res) => {
    try {
      const { domain } = req.body;

      if (!domain || domain.trim().length === 0) {
        return res.status(400).json({
          success: false,
          error: "Domain is required",
          timestamp: new Date().toISOString(),
        });
      }

      logger.info({ domain }, "Validating adagents.json for domain");
      const validation = await adagentsManager.validateDomain(domain);

      let agentCards = undefined;
      if (validation.valid && validation.raw_data?.authorized_agents?.length > 0) {
        logger.info({ agentCount: validation.raw_data.authorized_agents.length }, "Validating agent cards");
        agentCards = await adagentsManager.validateAgentCards(validation.raw_data.authorized_agents);
      }

      return res.json({
        success: true,
        data: {
          domain: validation.domain,
          found: validation.status_code === 200,
          validation,
          agent_cards: agentCards,
        },
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to validate domain");
      return res.status(500).json({
        success: false,
        error: "Failed to validate domain",
        timestamp: new Date().toISOString(),
      });
    }
  });

  router.post("/adagents/create", async (req, res) => {
    try {
      const {
        authorized_agents,
        include_schema = true,
        include_timestamp = true,
        properties,
        catalog_etag,
        formats,
        placements,
        placement_tags,
      } = req.body;

      if (!authorized_agents || !Array.isArray(authorized_agents)) {
        return res.status(400).json({
          success: false,
          error: "authorized_agents array is required",
          timestamp: new Date().toISOString(),
        });
      }

      // An empty authorized_agents array is valid for a catalog-only community
      // mirror — a file that publishes catalog content (formats/properties/
      // placements) for a platform that has not adopted AdCP, where there is no
      // sales agent to authorize. Reject only when the file would carry neither
      // sales authorization nor catalog content.
      //
      // Scope: this generator accepts formats/properties/placements as catalog
      // content — the shapes the SDK's buildCommunityMirrorAdagents() emits. The
      // adagents.json schema and the proposed-file validator additionally accept
      // collections/signals as catalog content (e.g. crawled data-provider
      // files), but signals-/collections-only mirrors are out of scope for this
      // endpoint's request body and intentionally not counted here.
      const hasCatalogContent =
        (Array.isArray(properties) && properties.length > 0) ||
        (Array.isArray(formats) && formats.length > 0) ||
        (Array.isArray(placements) && placements.length > 0);
      if (authorized_agents.length === 0 && !hasCatalogContent) {
        return res.status(400).json({
          success: false,
          error:
            "Provide at least one authorized agent, or catalog content (formats, properties, or placements) for a catalog-only community mirror",
          timestamp: new Date().toISOString(),
        });
      }

      logger.info({
        agentCount: authorized_agents.length,
        propertyCount: properties?.length || 0,
        hasCatalogEtag: Boolean(catalog_etag),
        formatCount: formats?.length || 0,
        placementCount: placements?.length || 0,
      }, "Creating adagents.json");

      const validation = adagentsManager.validateProposed({
        agents: authorized_agents,
        properties,
        catalogEtag: catalog_etag,
        formats,
        placements,
        placementTags: placement_tags,
      });
      if (!validation.valid) {
        return res.status(400).json({
          success: false,
          error: `Validation failed: ${validation.errors.map((e: any) => e.message).join(", ")}`,
          timestamp: new Date().toISOString(),
        });
      }

      const adagentsJson = adagentsManager.createAdAgentsJson({
        agents: authorized_agents,
        includeSchema: include_schema,
        includeTimestamp: include_timestamp,
        properties,
        catalogEtag: catalog_etag,
        formats,
        placements,
        placementTags: placement_tags,
      });

      return res.json({
        success: true,
        data: {
          success: true,
          adagents_json: adagentsJson,
          validation,
        },
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to create adagents.json");
      return res.status(500).json({
        success: false,
        error: "Failed to create adagents.json",
        timestamp: new Date().toISOString(),
      });
    }
  });

  // ── Search ────────────────────────────────────────────────────

  router.get("/search", async (req, res) => {
    const q = ((req.query.q as string) || "").trim();
    if (q.length < 2) {
      return res.status(400).json({ error: "Query must be at least 2 characters" });
    }

    try {
      const [brands, properties, members] = await Promise.all([
        brandDb.getAllBrandsForRegistry({ search: q, limit: 5 }),
        catalogDb.getPropertiesForRegistry({ search: q, limit: 5 }),
        new MemberDatabase().getPublicProfiles({}),
      ]);

      const qLower = q.toLowerCase();
      const publishers = members
        .flatMap((m) =>
          (m.publishers || [])
            .filter((p) => p.is_public)
            .map((p) => ({
              domain: p.domain,
              member: { display_name: m.display_name },
            }))
        )
        .filter(
          (p) =>
            p.domain.toLowerCase().includes(qLower) ||
            p.member.display_name?.toLowerCase().includes(qLower)
        )
        .slice(0, 5);

      return res.json({ brands, publishers, properties });
    } catch (error) {
      logger.error({ error }, "Search failed");
      return res.status(500).json({ error: "Search failed" });
    }
  });

  router.get("/manifest-refs/lookup", async (req, res) => {
    try {
      const domain = req.query.domain as string;
      const manifestType = (req.query.type || "brand.json") as manifestRefsDb.ManifestType;

      if (!domain) {
        return res.status(400).json({ error: "domain parameter required" });
      }

      const ref = await manifestRefsDb.getBestReference(domain, manifestType);
      if (!ref) {
        return res.json({ success: false, found: false });
      }

      return res.json({
        success: true,
        found: true,
        reference: {
          reference_type: ref.reference_type,
          manifest_url: ref.manifest_url,
          agent_url: ref.agent_url,
          agent_id: ref.agent_id,
          verification_status: ref.verification_status,
        },
      });
    } catch (error) {
      logger.error({ error }, "Failed to lookup manifest ref");
      return res.status(500).json({ error: "Failed to lookup reference" });
    }
  });

  // ── Agent Discovery (registry) ────────────────────────────────

  router.get("/registry/agents", optAuth, async (req, res) => {
    try {
      const federatedIndex = crawler.getFederatedIndex();
      let type = req.query.type as AgentType | undefined;
      const withHealth = req.query.health === "true";
      const withCapabilities = req.query.capabilities === "true";
      const withProperties = req.query.properties === "true";
      const withCompliance = req.query.compliance === "true";

      // `?source=` is removed (#3772). The registry surface is registered-only;
      // the parameter no longer has a defined behaviour. Reject explicitly so a
      // caller passing `?source=discovered` gets a clear signal instead of a
      // silently-merged response that happens to look right by coincidence.
      if (typeof req.query.source === "string" && req.query.source.length > 0) {
        return res.status(400).json({
          error: "source query parameter is no longer supported (registry surface is registered-only)",
        });
      }

      // Measurement-vendor filters (#3613). Repeatable params arrive as
      // string|string[]; normalize to arrays. `q` is a single substring.
      // Auto-scope: if any measurement filter is present and `type` is
      // unset, force `type=measurement` so an agent-generated query like
      // `?metric_id=attention_units` doesn't need the redundant `type` hint.
      // An explicit `type` other than `measurement` is a conflict — 400.
      const toArray = (v: unknown): string[] => {
        if (v === undefined) return [];
        if (typeof v === "string") return v ? [v] : [];
        if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string" && x.length > 0);
        return [];
      };
      // Deduplicate before limit checks so repeated values don't inflate counts.
      const metricIds = [...new Set(toArray(req.query.metric_id))];
      const accreditations = [...new Set(toArray(req.query.accreditation))];
      const qParam = typeof req.query.q === "string" ? req.query.q : undefined;
      const hasMeasurementFilter = metricIds.length > 0 || accreditations.length > 0 || (qParam !== undefined && qParam.length > 0);
      const formatKinds = toArray(req.query.format_kind);
      const creativeOperations = toArray(req.query.creative_operation);
      const publisherDomain = typeof req.query.publisher_domain === "string" ? req.query.publisher_domain : undefined;
      const formatOptionId = typeof req.query.format_option_id === "string" ? req.query.format_option_id : undefined;
      const capabilityId = typeof req.query.capability_id === "string" ? req.query.capability_id : undefined;
      const hasCreativeFilter = formatKinds.length > 0 || creativeOperations.length > 0 || Boolean(publisherDomain || formatOptionId || capabilityId);

      if (hasMeasurementFilter && hasCreativeFilter) {
        return res.status(400).json({
          error: "measurement and creative capability filters cannot be combined",
        });
      }

      // Per-filter and cross-product limits. No route rate-limiter exists on this
      // endpoint, so we bound the M×N @> predicate count here to prevent
      // inadvertent (or adversarial) query cost spikes and to stay well below
      // PostgreSQL's 65 535 bind-parameter ceiling.
      const METRIC_ID_LIMIT = 20;
      const ACCREDITATION_LIMIT = 20;
      const FILTER_PAIR_LIMIT = 100;
      if (metricIds.length > METRIC_ID_LIMIT) {
        return res.status(400).json({
          error: `metric_id: too many values (${metricIds.length}); maximum is ${METRIC_ID_LIMIT}`,
        });
      }
      if (accreditations.length > ACCREDITATION_LIMIT) {
        return res.status(400).json({
          error: `accreditation: too many values (${accreditations.length}); maximum is ${ACCREDITATION_LIMIT}`,
        });
      }
      if (metricIds.length > 0 && accreditations.length > 0) {
        const pairCount = metricIds.length * accreditations.length;
        if (pairCount > FILTER_PAIR_LIMIT) {
          return res.status(400).json({
            error: `metric_id × accreditation cross-product (${metricIds.length} × ${accreditations.length} = ${pairCount}) exceeds the ${FILTER_PAIR_LIMIT}-pair limit`,
          });
        }
      }

      if (hasMeasurementFilter) {
        if (type && type !== "measurement") {
          return res.status(400).json({
            error: "metric_id, accreditation, and q filters require type=measurement",
          });
        }
        type = "measurement" as AgentType;
      }

      if (hasCreativeFilter) {
        const invalidOperations = creativeOperations.filter((operation) => !["build", "validate", "preview"].includes(operation));
        if (invalidOperations.length > 0) {
          return res.status(400).json({
            error: `Invalid creative_operation value(s): ${invalidOperations.join(", ")}`,
            valid_values: ["build", "validate", "preview"],
          });
        }
      }

      // Length cap on q. Wildcards (% _) get rejected outright rather than
      // escaped-and-passed — q is a substring search, never a pattern.
      let qFilter: string | undefined;
      if (qParam !== undefined) {
        if (qParam.length === 0) {
          // Empty q is a no-op; treat as absent.
        } else if (qParam.length > 64) {
          return res.status(400).json({ error: "q exceeds 64 characters" });
        } else if (/[%_]/.test(qParam)) {
          return res.status(400).json({ error: "q must not contain SQL wildcard characters (% or _)" });
        } else {
          qFilter = qParam;
        }
      }

      // Verification-mode filters (#3505). Repeatable param normalized to
      // string[]; `verified=true` is the any-axis shortcut.
      const rawVerificationMode = req.query.verification_mode;
      const verificationModes: string[] | undefined = rawVerificationMode
        ? (Array.isArray(rawVerificationMode) ? (rawVerificationMode as string[]) : [rawVerificationMode as string])
        : undefined;
      const withVerified = req.query.verified === "true";
      if (withCompliance || withVerified || verificationModes?.length) {
        res.setHeader("Cache-Control", "no-store");
      }

      if (verificationModes?.length) {
        const invalid = verificationModes.filter((m) => !isVerificationMode(m));
        if (invalid.length > 0) {
          return res.status(400).json({
            error: `Invalid verification_mode value(s): ${invalid.join(", ")}`,
            valid_values: [...VERIFICATION_MODES],
          });
        }
      }

      // members_only agents are discoverable to authenticated API-access
      // members (Professional+). Crawlers and anonymous callers only see
      // public agents.
      let includeMembersOnly = false;
      const callerOrgId = await resolveCallerOrgId(req);
      if (callerOrgId) {
        const org = await orgDb.getOrganization(callerOrgId);
        if (org && hasApiAccess(resolveMembershipTier(org))) {
          includeMembersOnly = true;
        }
      }

      let federatedAgents = await federatedIndex.listAllAgents(type, { includeMembersOnly });

      // Apply measurement-vendor filters by intersecting with the snapshot
      // table. The snapshot is the only place metric_id / accreditation /
      // metric_id-substring lookups can be answered without per-agent fan-out.
      if (hasMeasurementFilter) {
        const matchingUrls = await agentSnapshotDb.filterMeasurementAgents({
          metric_ids: metricIds,
          accreditations,
          q: qFilter,
        });
        federatedAgents = federatedAgents.filter((fa) => matchingUrls.has(fa.url));
      }
      if (hasCreativeFilter) {
        const matchingUrls = await agentSnapshotDb.filterCreativeAgents({
          format_kinds: formatKinds,
          publisher_domain: publisherDomain,
          format_option_id: formatOptionId,
          capability_id: capabilityId,
          operations: creativeOperations,
        });
        federatedAgents = federatedAgents.filter((fa) => matchingUrls.has(fa.url));
      }

      const declaredByKey = new Map<string, string>();
      for (const fa of federatedAgents) {
        if (fa.declared_url) declaredByKey.set(fa.url, fa.declared_url);
      }

      let agents = federatedAgents.map((fa) => ({
        name: fa.name || fa.url,
        url: fa.url,
        type: isValidAgentType(fa.type) ? fa.type : ("unknown" as const),
        protocol: fa.protocol || "mcp",
        description: fa.member?.display_name || "",
        mcp_endpoint: fa.url,
        contact: {
          name: fa.member?.display_name || "",
          email: "",
          website: "",
        },
        member: fa.member,
      }));

      // Apply verification filter before enrichment so downstream enrichment
      // only sees the filtered set.
      let prefetchedBadgeMap: Map<string, Awaited<ReturnType<typeof complianceDb.getBadgesForAgent>>> | null = null;
      if (verificationModes?.length || withVerified) {
        let verificationBadgeMap: Map<string, Awaited<ReturnType<typeof complianceDb.getBadgesForAgent>>>;
        try {
          verificationBadgeMap = await complianceDb.bulkGetActiveBadges(agents.map((a) => a.url));
        } catch (err) {
          logger.error({ err }, "Verification mode filter failed");
          return res.status(503).json({ error: "Verification filter temporarily unavailable" });
        }
        agents = agents.filter((a) => {
          const badges = verificationBadgeMap.get(a.url) || [];
          // Both params additive (AND): badge must satisfy mode constraints AND have any mode.
          return badges.some((b) => {
            const modesOk = !verificationModes?.length || verificationModes.every((m) => b.verification_modes.includes(m));
            const verifiedOk = !withVerified || b.verification_modes.length > 0;
            return modesOk && verifiedOk;
          });
        });
        prefetchedBadgeMap = verificationBadgeMap;
      }


      // The registry lists an agent once, under its folded identity key
      // (#7830), but the directory answers authorization questions with the
      // adagents.json rule, where a non-root trailing slash is significant
      // for an entry with a path (#7829, #8314, #8943): a publisher that
      // declared `https://a.example/mcp/` has not authorized
      // `https://a.example/mcp`. (An origin-only entry is found for every
      // spelling at its origin, so it needs no extra spelling here.) A consumer holding only the
      // listed URL therefore cannot ask the directory the right question for
      // such an agent — it would ask about the folded spelling and correctly
      // be told nothing. `declared_urls` is every spelling the directory has
      // indexed under this identity, the listed URL always first, so
      // `GET /v1/agents/{agent_url}/publishers` can be asked once per
      // spelling and the answers merged. One bulk query for the whole page.
      let declaredUrlsByKey = new Map<string, string[]>();
      try {
        declaredUrlsByKey = await federatedIndex.bulkDeclaredAgentUrls(agents.map((a) => a.url));
      } catch (err) {
        // Never fail the listing over this: without it every agent keeps the
        // single-spelling behaviour the page had before.
        logger.warn({ err }, "Declared agent URL lookup failed; listing falls back to the identity URL");
      }
      // Listed URL first, then the owner's registered spelling, then every
      // spelling a publisher declared. Deduplicated, never empty.
      const declaredUrlsFor = (url: string): string[] => [
        ...new Set([
          url,
          ...(declaredByKey.has(url) ? [declaredByKey.get(url)!] : []),
          ...(declaredUrlsByKey.get(url) ?? []),
        ]),
      ];
      agents = agents.map((agent) => ({ ...agent, declared_urls: declaredUrlsFor(agent.url) }));

      if (!withHealth && !withCapabilities && !withProperties && !withCompliance) {
        return res.json({ agents, count: agents.length });
      }

      // Bulk-fetch all enrichment data from DB snapshot tables up front.
      // The crawler materializes health + capabilities into these tables on
      // each cycle, so the registry API never does live MCP/A2A fan-out.
      // Compliance status, metadata, and badges are fetched here too.
      const agentUrls = agents.map(a => a.url);
      const [complianceMap, metadataMap, healthMap, capsMap] = await Promise.all([
        withCompliance ? complianceDb.bulkGetComplianceStatus(agentUrls) : Promise.resolve(null),
        withCompliance ? complianceDb.bulkGetRegistryMetadata(agentUrls) : Promise.resolve(null),
        withHealth ? agentSnapshotDb.bulkGetHealth(agentUrls) : Promise.resolve(null),
        withCapabilities ? agentSnapshotDb.bulkGetCapabilities(agentUrls) : Promise.resolve(null),
      ]);

      let badgeMap: Map<string, Awaited<ReturnType<typeof complianceDb.getBadgesForAgent>>> | null = null;
      if (withCompliance) {
        try {
          // Reuse the badge map already fetched for verification filtering when available,
          // since it covers the same filtered agent set.
          badgeMap = prefetchedBadgeMap ?? await complianceDb.bulkGetActiveBadges(agentUrls);
        } catch (err) {
          logger.warn({ err }, "Badge bulk query failed (table may not exist yet)");
        }
      }

      const enriched = await Promise.all(
        agents.map(async (agent): Promise<AgentWithStats> => {
          const enrichedAgent: AgentWithStats = { ...agent } as AgentWithStats;

          if (capsMap) {
            const cap = capsMap.get(agent.url);
            if (cap) {
              enrichedAgent.capabilities = {
                tools_count: cap.discovered_tools_json?.length || 0,
                tools: cap.discovered_tools_json || [],
                standard_operations: cap.standard_operations_json ?? undefined,
                creative_capabilities: cap.creative_capabilities_json ?? undefined,
                signals_capabilities: cap.signals_capabilities_json ?? undefined,
                measurement_capabilities: cap.measurement_capabilities_json ?? undefined,
                discovery_error: cap.discovery_error ?? undefined,
                oauth_required: cap.oauth_required || undefined,
              };

              if ((!enrichedAgent.type || enrichedAgent.type === "unknown") && cap.inferred_type) {
                if (isValidAgentType(cap.inferred_type)) {
                  enrichedAgent.type = cap.inferred_type;
                }
              }
            }
          }

          if (healthMap) {
            const h = healthMap.get(agent.url);
            if (h) {
              enrichedAgent.health = {
                online: h.online,
                checked_at: h.checked_at instanceof Date ? h.checked_at.toISOString() : String(h.checked_at),
                response_time_ms: h.response_time_ms ?? undefined,
                tools_count: h.tools_count ?? undefined,
                resources_count: h.resources_count ?? undefined,
                error: h.error ?? undefined,
              };
              if (h.stats_json) {
                enrichedAgent.stats = h.stats_json;
              }
            }
          }

          const promises = [];

          if (withProperties && enrichedAgent.type === "sales") {
            // Same spec-exact split as `declared_urls` above: these two
            // reads are authorization reads, so asking with the folded URL
            // alone would show no properties for an agent whose publishers
            // declared it with a trailing slash. Ask per declared spelling
            // and merge. Single-spelling agents — almost all of them — make
            // exactly the same two calls as before.
            const spellings = declaredUrlsFor(agent.url);
            promises.push(
              Promise.all(spellings.map((spelling) => federatedIndex.getPropertiesForAgent(spelling)))
                .then((perSpelling) => {
                  const byPropertyId = new Map<string, any>();
                  for (const property of perSpelling.flat()) {
                    byPropertyId.set(property.property_id ?? JSON.stringify(property), property);
                  }
                  return Array.from(byPropertyId.values());
                }),
              Promise.all(spellings.map((spelling) => federatedIndex.getPublisherDomainsForAgent(spelling)))
                .then((perSpelling) => Array.from(new Set(perSpelling.flat()))),
            );
          }

          const results = await Promise.all(promises);
          let resultIndex = 0;

          if (withProperties && enrichedAgent.type === "sales") {
            const agentProperties = results[resultIndex++] as any[];
            const publisherDomains = results[resultIndex] as string[];

            if (agentProperties && agentProperties.length > 0) {
              enrichedAgent.publisher_domains = publisherDomains;

              const countByType: Record<string, number> = {};
              for (const prop of agentProperties) {
                const t = prop.property_type || "unknown";
                countByType[t] = (countByType[t] || 0) + 1;
              }

              const allTags = new Set<string>();
              for (const prop of agentProperties) {
                for (const tag of prop.tags || []) {
                  allTags.add(tag);
                }
              }

              enrichedAgent.property_summary = {
                total_count: agentProperties.length,
                count_by_type: countByType,
                tags: Array.from(allTags),
                publisher_count: publisherDomains.length,
              };
            }
          }

          if (complianceMap && metadataMap) {
            const cs = complianceMap.get(agent.url);
            const meta = metadataMap.get(agent.url);
            const optedOut = meta?.compliance_opt_out ?? false;
            if (cs && !optedOut) {
              const agentBadges = badgeMap?.get(agent.url) || [];
              // Dedupe by role for the registry summary — once an agent
              // holds parallel-version badges, agentBadges has multiple
              // rows per role and verified_roles would silently grow
              // duplicates. Keep one entry per role (any version is
              // sufficient for the boolean "verified for this role").
              const uniqueRoles = Array.from(new Set(agentBadges.map(b => b.role)));
              enrichedAgent.compliance = {
                status: cs.status,
                requested_compliance_target: cs.requested_compliance_target ?? null,
                adcp_version: cs.adcp_version ?? null,
                lifecycle_stage: cs.lifecycle_stage,
                tracks: cs.tracks_summary_json || {},
                track_details: publishedTrackDetails(cs),
                coverage_incomplete: isCoverageIncomplete(publishedTrackDetails(cs)),
                provenance: cs.provenance_json ?? null,
                streak_days: cs.streak_days,
                last_checked_at: cs.last_checked_at?.toISOString() || null,
                headline: publicComplianceHeadline(cs.status, cs.headline),
                monitoring_paused: meta?.monitoring_paused ?? false,
                check_interval_hours: meta?.check_interval_hours ?? 12,
                verified: agentBadges.length > 0,
                verified_roles: uniqueRoles,
                verified_role_versions: buildVerifiedRoleVersions(agentBadges),
              };
            }
          }

          return enrichedAgent;
        })
      );

      res.json({ agents: enriched, count: enriched.length });
    } catch (error) {
      if (sendCallerOrganizationAuthError(error, res)) return;
      logger.error({ err: error, path: req.path }, "Failed to list agents");
      res.status(500).json({ error: "Failed to list agents" });
    }
  });

  // ── Agent Compliance Endpoints ──────────────────────────────────

  router.get("/registry/agents/:encodedUrl/compliance", agentReadRateLimiter, optAuth, async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      // Identity-keyed route: key the requested URL so either spelling of a folded
      // agent resolves to the same row, and the response echoes the
      // canonical form (#7830). Authorization routes stay spec-exact.
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
      const metadata = await complianceDb.getRegistryMetadata(agentUrl);
      let statusWithCounts: Awaited<ReturnType<typeof complianceDb.getComplianceStatusWithStoryboardCounts>> = null;
      try {
        statusWithCounts = await complianceDb.getComplianceStatusWithStoryboardCounts(agentUrl);
      } catch (err) {
        if (!isStoryboardStatusSchemaUnavailable(err)) throw err;
        logger.warn({ err, agentUrl }, "Storyboard status query skipped because schema is unavailable");
        const fallbackStatus = await complianceDb.getComplianceStatus(agentUrl);
        statusWithCounts = fallbackStatus
          ? { status: fallbackStatus, storyboardCounts: { passing: 0, total: 0 } }
          : null;
      }
      const status = statusWithCounts?.status ?? null;

      // If opted out, return minimal response (no ownership check needed —
      // the opt-out preference is enforced uniformly for public endpoints)
      if (metadata?.compliance_opt_out) {
        return res.json({
          agent_url: agentUrl,
          status: "opted_out",
          lifecycle_stage: metadata.lifecycle_stage || "production",
          compliance_opt_out: true,
          badge_requalification_required: true,
          refresh_availability: HUMAN_REFRESH_AVAILABILITY,
        });
      }

      if (!status) {
        const attemptOrgId = await resolveComplianceReadScope(req, agentUrl);
        const [latestAttempt, heartbeatTimeout] = await Promise.all([
          loadOwnerLatestComplianceAttempt(agentUrl, attemptOrgId),
          loadHeartbeatTimeoutState(agentUrl, attemptOrgId, null),
        ]);
        return res.json({
          agent_url: agentUrl,
          status: "unknown",
          lifecycle_stage: metadata?.lifecycle_stage || "production",
          compliance_opt_out: false,
          badge_requalification_required: metadata?.badge_requalification_required ?? false,
          refresh_availability: HUMAN_REFRESH_AVAILABILITY,
          tracks: {},
          streak_days: 0,
          last_checked_at: null,
          headline: null,
          storyboards_passing: 0,
          storyboards_total: 0,
          latest_attempt: latestAttempt,
          heartbeat_timeout: heartbeatTimeout,
        });
      }

      const sbCounts = statusWithCounts?.storyboardCounts ?? { passing: 0, total: 0 };

      // These reads all project the same already-authoritative run and have no
      // dependency on each other. Keep them concurrent: on agents with large
      // storyboard sets, serial round trips can exceed the dashboard's entire
      // request budget even when every individual query is healthy.
      const userId = req.user?.id;
      const supplementalTasks = [
        () => complianceDb.getBadgesForAgent(agentUrl),
        () => getPublicSelectedGradingStatuses(agentUrl),
        () => complianceDb.getLatestDeclaredSpecialisms(agentUrl),
        () => complianceDb.getLatestNotices(agentUrl, status.last_run_id),
        () => complianceDb.getLatestObservations(agentUrl, status.last_run_id),
        () => complianceDb.getLatestV4Readiness(agentUrl, status.last_run_id),
        () =>
          complianceDb.getStoryboardStatuses(agentUrl, {
            requireRowsForLatestRun: true,
            includeDiagnostics: false,
          }),
        () =>
          resolveOwnerMembership(userId, agentUrl, {
            resolveOwnerOrgId: async () => {
              const scope = await resolveComplianceReadScope(req, agentUrl);
              return typeof scope === 'string' ? scope : null;
            },
            fetchOrgMembership: async (orgId) => {
              const orgRow = await query<{
                membership_tier: string | null;
                subscription_status: string | null;
              }>(
                `SELECT membership_tier, subscription_status
                 FROM organizations
                 WHERE workos_organization_id = $1
                 LIMIT 1`,
                [orgId],
              );
              return orgRow.rows[0] ?? null;
            },
          }),
      ] as const;
      const complianceCardReadDeadline =
        Date.now() + COMPLIANCE_CARD_READ_DEADLINE_MS;
      const supplementalResults = await withDatabaseDeadline(
        complianceCardReadDeadline,
        () => allSettledWithConcurrency(
          supplementalTasks,
          COMPLIANCE_CARD_READ_CONCURRENCY,
        ),
      );

      const [
        badgesResult,
        selectedGradingStatusesResult,
        declaredSpecialismsResult,
        noticesResult,
        observationsResult,
        v4ReadinessResult,
        storyboardStatusesResult,
        ownerMembershipResult,
      ] = supplementalResults;

      // Verification badges and public projections are supplementary. Preserve
      // the existing fail-soft contract for their independently deployed tables.
      const badges = badgesResult.status === 'fulfilled' ? badgesResult.value : [];
      if (badgesResult.status === 'rejected') {
        logger.warn({ err: badgesResult.reason, agentUrl }, "Badge query failed (table may not exist yet)");
      }
      const selectedGradingStatuses = selectedGradingStatusesResult.status === 'fulfilled'
        ? selectedGradingStatusesResult.value
        : [];
      if (selectedGradingStatusesResult.status === 'rejected') {
        logger.warn({ err: selectedGradingStatusesResult.reason, agentUrl }, 'Selected grading status query failed');
      }

      // Declared specialisms from the latest run — surfaces what the agent
      // told us via get_adcp_capabilities so the dashboard can answer
      // "did my agent declare what I think it did?" without re-running
      // compliance.
      const declaredSpecialisms = declaredSpecialismsResult.status === 'fulfilled'
        ? declaredSpecialismsResult.value
        : [];
      if (declaredSpecialismsResult.status === 'rejected') {
        logger.warn({ err: declaredSpecialismsResult.reason, agentUrl }, "Latest declared specialisms query failed");
      }

      // Advisory notices and observations are also fail-soft, but are always
      // taken from one run so fixed findings disappear immediately.
      const notices: PublicComplianceNotice[] = noticesResult.status === 'fulfilled'
        ? projectPublicComplianceNotices(noticesResult.value)
        : [];
      if (noticesResult.status === 'rejected') {
        logger.warn({ err: noticesResult.reason, agentUrl }, "Notices query failed (column may not exist yet)");
      }
      const rawObservations: unknown[] = observationsResult.status === 'fulfilled'
        ? observationsResult.value
        : [];
      if (observationsResult.status === 'rejected') {
        logger.warn({ err: observationsResult.reason, agentUrl }, "Latest observations query failed");
      }
      // Advisory 4.0 readiness from the same run. Null for runs ingested
      // before the report existed; never synthesized here.
      const v4Readiness = v4ReadinessResult.status === 'fulfilled' ? v4ReadinessResult.value : null;
      if (v4ReadinessResult.status === 'rejected') {
        logger.warn({ err: v4ReadinessResult.reason, agentUrl }, "Latest 4.0 readiness query failed (column may not exist yet)");
      }

      // Per-specialism status — the dashboard renders pass/fail/untested
      // dots so the developer can see which declared specialism is the
      // cause of an overall `failing` status without cross-referencing
      // the storyboard track pills. Unlike the supplementary projections,
      // preserve the existing hard failure for unexpected query errors.
      let specialismStatus: Record<string, string> = {};
      let storyboardStatuses: Awaited<ReturnType<typeof complianceDb.getStoryboardStatuses>> = [];
      if (storyboardStatusesResult.status === 'fulfilled') {
        storyboardStatuses = storyboardStatusesResult.value;
      } else if (isStoryboardStatusSchemaUnavailable(storyboardStatusesResult.reason)) {
        logger.warn(
          { err: storyboardStatusesResult.reason, agentUrl },
          "Storyboard status query skipped because schema is unavailable",
        );
      } else {
        throw storyboardStatusesResult.reason;
      }
      if (declaredSpecialisms.length > 0) {
        specialismStatus = computeSpecialismStatus(
          declaredSpecialisms,
          storyboardStatuses.map(s => ({
            storyboard_id: s.storyboard_id,
            adcp_version: s.adcp_version ?? null,
            // Cast is bounded by the `valid_storyboard_status` CHECK
            // constraint in agent_storyboard_status (migration 390).
            status: s.status as 'passing' | 'failing' | 'partial' | 'untested',
            steps_passed: s.steps_passed,
            steps_total: s.steps_total,
          })),
          // Lets a specialism the graded release predates render as
          // "not applicable" rather than as an untested agent defect (#8269).
          status.adcp_version,
        );
      }

      // Owner-only diagnostic: surface the agent owner's membership tier so
      // the dashboard can render "Your tier: X — eligible/not eligible"
      // instead of asking the developer to guess. The four fields are
      // always emitted (with `null`/`false` defaults) so a non-owner can't
      // detect ownership via `Object.keys()` shape comparison.
      let ownerMembership: OwnerMembership;
      if (ownerMembershipResult.status === 'fulfilled') {
        ownerMembership = ownerMembershipResult.value;
      } else {
        logger.error({ err: ownerMembershipResult.reason, agentUrl, userId }, "Owner membership lookup failed");
        ownerMembership = {
          is_owner: false,
          membership_tier: null,
          membership_tier_label: null,
          subscription_status: null,
          is_api_access_tier: false,
        };
      }

      const encodedUrl = encodeURIComponent(agentUrl);
      const attemptOrgId = await resolveComplianceReadScope(req, agentUrl);
      const includeDiagnostics = ownerMembership.is_owner || isStaticAdminRequest(req);
      const includeVerdictDiagnostics = attemptOrgId === null
        || (typeof attemptOrgId === 'string' && status.last_run_org_id === attemptOrgId);
      const includeComparisonDiagnostics = includeDiagnostics && includeVerdictDiagnostics;
      // Both are owner-scoped single-row reads with no dependency on each
      // other. Keep them concurrent — this handler already sits close to the
      // dashboard's request budget on agents with large storyboard sets.
      const [latestAttempt, heartbeatTimeout] = await Promise.all([
        loadOwnerLatestComplianceAttempt(agentUrl, attemptOrgId),
        loadHeartbeatTimeoutState(agentUrl, attemptOrgId, status.last_checked_at ?? null),
      ]);
      const observations = rawObservations.map(obs => toPublicComplianceObservation(obs, includeVerdictDiagnostics))
        .filter((obs): obs is PublicComplianceObservation => obs !== null);
      const serializedStoryboardStatuses = storyboardStatuses.map(s =>
        serializeStoryboardStatus(s, { includeDiagnostics: canReadStoryboardRunDiagnostics(s, attemptOrgId) }),
      );
      const eligibility = derivePublicComplianceEligibility(
        declaredSpecialisms,
        storyboardStatuses,
        status.adcp_version,
      );
      const eligibilityOwner = {
        criteria_version: ELIGIBILITY_CRITERIA_VERSION,
        eligible: ownerMembership.is_owner ? ownerMembership.is_api_access_tier : null,
        blockers: ownerMembership.is_owner && !ownerMembership.is_api_access_tier
          ? [{ code: 'membership_tier_ineligible' as const }]
          : [],
      };

      // Phase 1 of owner-selectable grading profiles is comparison-only.
      // Reuse the same heartbeat evidence and keep Legacy authoritative; no
      // read on this path contacts the agent or changes public trust state.
      let gradingProfileComparisons: Array<Record<string, unknown>> = [];
      if (includeComparisonDiagnostics) {
        try {
          const assessment = await getLatestVerificationProfileAssessment(
            agentUrl,
            VERIFICATION_PROFILE_SHADOW_POLICY_VERSION,
          );
          if (!assessment) {
            gradingProfileComparisons = [{
              scope: 'agent',
              availability: 'pending',
              unavailable_reason: 'No current-policy comparison is available yet. The next completed heartbeat will create one.',
              selected_profile: 'legacy',
              selection_enabled: false,
              compliance_bundle_version: status.adcp_version ?? null,
              profiles: null,
            }];
          } else {
            const ageMs = Date.now() - new Date(assessment.evaluated_at).getTime();
            const staleAfterMs = Math.max(24, (metadata?.check_interval_hours ?? 12) * 2) * 60 * 60 * 1000;
            const assessedAt = new Date(assessment.evaluated_at);
            const sourceTestedAt = new Date(assessment.source_tested_at);
            const sourceIsLatest = status.last_run_id !== null
              && assessment.source_run_id === status.last_run_id;
            const datesInvalid = !Number.isFinite(ageMs)
              || Number.isNaN(assessedAt.getTime())
              || Number.isNaN(sourceTestedAt.getTime());
            const stale = !sourceIsLatest || datesInvalid || ageMs > staleAfterMs;
            const specReasons = [
              assessment.observed_failure_count > 0
                ? `${assessment.observed_failure_count} observed failure${assessment.observed_failure_count === 1 ? '' : 's'}`
                : null,
              assessment.failing_bundle_count > 0
                ? `${assessment.failing_bundle_count} failing evidence bundle${assessment.failing_bundle_count === 1 ? '' : 's'}`
                : null,
              assessment.flat_failure_count > 0
                ? `${assessment.flat_failure_count} run-level failure record${assessment.flat_failure_count === 1 ? '' : 's'}`
                : null,
              assessment.incomplete_bundle_count > 0
                ? `${assessment.incomplete_bundle_count} incomplete evidence bundle${assessment.incomplete_bundle_count === 1 ? '' : 's'}`
                : null,
              assessment.controller_gap_phase_count > 0
                ? `${assessment.controller_gap_phase_count} controller-gap phase${assessment.controller_gap_phase_count === 1 ? '' : 's'}`
                : null,
              assessment.unattributed_failure_count > 0
                ? `${assessment.unattributed_failure_count} unattributed failure${assessment.unattributed_failure_count === 1 ? '' : 's'}`
                : null,
              !assessment.bundle_evidence_present ? 'bundle evidence is missing' : null,
              !assessment.run_complete ? 'the source run is incomplete' : null,
            ].filter((reason): reason is string => reason !== null);
            const sandboxReasons = sandboxProfileAssessmentReasons(assessment);
            const staleExplanation = !sourceIsLatest
              ? 'A newer authoritative compliance run exists without a matching comparison. This older result is historical evidence and cannot count as a pass.'
              : datesInvalid
                ? 'The comparison has invalid freshness timestamps, so its observed result is historical evidence and cannot count as a pass.'
                : 'The latest comparison is stale, so its observed result is shown only as historical evidence and cannot count as a pass.';
            const outcome = (
              observedStatus: string | null,
              eligible: boolean,
              explanation: string,
            ) => ({
              available: eligible && !stale,
              status: eligible && !stale ? observedStatus : null,
              observed_status: observedStatus,
              explanation: !eligible ? explanation : stale ? staleExplanation : explanation,
            });
            gradingProfileComparisons = [{
              scope: 'agent',
              availability: stale ? 'stale' : 'current',
              unavailable_reason: stale ? staleExplanation : null,
              selected_profile: 'legacy',
              selection_enabled: false,
              source_run_id: assessment.source_run_id,
              evaluator_policy_version: assessment.policy_version,
              requested_compliance_target: assessment.requested_compliance_target,
              compliance_bundle_version: assessment.adcp_version,
              assessed_at: Number.isNaN(assessedAt.getTime()) ? null : assessedAt.toISOString(),
              source_tested_at: Number.isNaN(sourceTestedAt.getTime()) ? null : sourceTestedAt.toISOString(),
              stale,
              incomplete: assessment.proposed_spec_status === 'partial'
                || assessment.proposed_sandbox_status === 'partial'
                || (assessment.sandbox_eligible && assessment.proposed_sandbox_status === null),
              public_impact: 'None. Legacy remains authoritative during read-only comparison.',
              profiles: {
                legacy: outcome(
                  assessment.current_public_status,
                  true,
                  'Current production grading and badge behavior.',
                ),
                spec: outcome(
                  assessment.proposed_spec_status,
                  true,
                  assessment.proposed_spec_status === 'passing'
                    ? 'The run is complete and all required evidence passes strict grading.'
                    : `${assessment.proposed_spec_status === 'failing' ? 'Strict grading failed' : 'Strict grading is incomplete'}: ${specReasons.join('; ') || 'required evidence is unresolved'}.`,
                ),
                sandbox: outcome(
                  assessment.proposed_sandbox_status,
                  assessment.sandbox_eligible,
                  !assessment.sandbox_eligible
                    ? 'Sandbox grading is available only for production lifecycle agents.'
                    : assessment.proposed_sandbox_status === 'passing'
                      ? 'Observable production behavior passes; only catalog-proven controller gaps are excluded.'
                      : `Sandbox grading ${assessment.proposed_sandbox_status === 'failing' ? 'failed' : 'is incomplete'}: ${sandboxReasons.join('; ') || 'required evidence is unresolved'}.`,
                ),
              },
              evidence: {
                run_complete: assessment.run_complete,
                bundle_evidence_present: assessment.bundle_evidence_present,
                selected_storyboard_count: assessment.selected_storyboard_count,
                controller_gap_phase_count: assessment.controller_gap_phase_count,
                observed_failure_count: assessment.observed_failure_count,
                flat_failure_count: assessment.flat_failure_count,
                unattributed_failure_count: assessment.unattributed_failure_count,
                sandbox_unresolved_bundle_count: assessment.sandbox_unresolved_bundle_count,
              },
            }];
          }
        } catch (err) {
          logger.warn({ err, agentUrl }, "Verification profile comparison query failed");
          gradingProfileComparisons = [{
            scope: 'agent',
            availability: 'temporarily_unavailable',
            unavailable_reason: 'Comparison evidence is temporarily unavailable. Legacy remains authoritative.',
            selected_profile: 'legacy',
            selection_enabled: false,
            compliance_bundle_version: status.adcp_version ?? null,
            profiles: null,
          }];
        }
      }

      // Phase 2 exact-role comparisons supersede the agent-wide preview when
      // current-policy evidence exists. All three cards come from one source
      // run; Sandbox is deliberately rendered unavailable/non-selectable.
      if (includeComparisonDiagnostics) {
        try {
          const [exactComparisons, gradingRollout] = await Promise.all([
            getRoleProfileComparisons(agentUrl),
            getGradingProfileRollout(),
          ]);
          if (exactComparisons.length > 0) {
            gradingProfileComparisons = exactComparisons.map(comparison => {
              const legacy = comparison.assessments.find(a => a.grading_profile === 'legacy');
              const sameSource = comparison.assessments.filter(a => a.source_run_id === legacy?.source_run_id);
              const byProfile = new Map(sameSource.map(a => [a.grading_profile, a]));
              const sourceTestedAt = legacy ? new Date(legacy.source_tested_at) : null;
              const stale = !sourceTestedAt
                || Number.isNaN(sourceTestedAt.getTime())
                || legacy?.source_is_fresh !== true
                || legacy?.source_is_latest !== true;
              const badge = badges.find(b => (
                b.role === comparison.role && b.adcp_version === comparison.adcp_version
              ));
              const outcome = (profile: 'legacy' | 'spec' | 'sandbox') => {
                const assessment = byProfile.get(profile);
                const sandbox = profile === 'sandbox';
                const legacyDeadline = gradingRollout.legacy_selection_allowed_until
                  ? new Date(gradingRollout.legacy_selection_allowed_until)
                  : null;
                const legacySelectionOpen = profile !== 'legacy'
                  || !legacyDeadline
                  || legacyDeadline.getTime() > Date.now();
                const available = !!assessment && !stale && !sandbox && assessment.status !== null;
                const plan = available && profile !== comparison.selected_profile
                  ? planGradingProfilePublicEffect({
                      selectedProfile: profile as 'legacy' | 'spec',
                      currentProfile: comparison.selected_profile,
                      assessmentStatus: assessment!.status!,
                      badgeStatus: badge?.status ?? null,
                      badgeDegradedAt: badge?.degraded_at ?? null,
                      specFailureSince: comparison.spec_failure_since,
                    })
                  : { publicEffect: 'unchanged' as const, graceDeadline: null };
                return {
                  available,
                  status: available ? assessment!.status : null,
                  observed_status: assessment?.status ?? null,
                  explanation: sandbox
                    ? 'Sandbox grading preview is unavailable until causal bundle data and a public versioned exception catalog ship.'
                    : stale
                      ? 'This comparison is stale. Refresh compliance evidence before selecting it.'
                      : assessment?.status === 'passing'
                        ? `${profile === 'legacy' ? 'Legacy' : 'Strict Spec'} grading passes for this exact role and AdCP version.`
                        : assessment?.status === 'failing'
                          ? `${profile === 'legacy' ? 'Legacy' : 'Strict Spec'} grading fails for this exact role and AdCP version.`
                          : 'Required evidence is incomplete.',
                  assessment_id: assessment?.id,
                  selectable: assessment?.selectable === true
                    && !stale
                    && !sandbox
                    && gradingRollout.selection_enabled
                    && legacySelectionOpen,
                  public_effect: plan.publicEffect,
                  grace_deadline: plan.graceDeadline?.toISOString() ?? null,
                };
              };
              return {
                scope: 'badge',
                role: comparison.role,
                adcp_version: comparison.adcp_version,
                availability: stale ? 'stale' : 'current',
                unavailable_reason: stale ? 'Comparison evidence is stale.' : null,
                selected_profile: comparison.selected_profile,
                selection_enabled: !stale && gradingRollout.selection_enabled,
                legacy_selection_allowed_until: gradingRollout.legacy_selection_allowed_until,
                selection_revision: Number(comparison.revision),
                source_run_id: legacy?.source_run_id,
                evaluator_policy_version: legacy?.policy_version,
                requested_compliance_target: legacy?.requested_compliance_target ?? null,
                compliance_bundle_version: legacy?.compliance_bundle_version ?? null,
                assessed_at: legacy?.assessed_at ? new Date(legacy.assessed_at).toISOString() : null,
                source_tested_at: sourceTestedAt?.toISOString() ?? null,
                stale,
                incomplete: sameSource.some(a => a.status === 'partial' || a.status === null),
                public_impact: 'Selecting a profile updates only this role and AdCP version. Non-passing selection requires explicit confirmation.',
                first_failing_spec_at: comparison.spec_failure_since?.toISOString() ?? null,
                profiles: {
                  legacy: outcome('legacy'),
                  spec: outcome('spec'),
                  sandbox: outcome('sandbox'),
                },
                evidence: legacy?.evidence ?? {},
              };
            });
          }
        } catch (err) {
          logger.warn({ err, agentUrl }, 'Exact grading profile comparison query failed');
        }
      }

      res.json({
        agent_url: agentUrl,
        requested_compliance_target: status.requested_compliance_target ?? null,
        adcp_version: status.adcp_version ?? null,
        status: status.status,
        selected_grading_statuses: selectedGradingStatuses,
        lifecycle_stage: metadata?.lifecycle_stage || "production",
        compliance_opt_out: metadata?.compliance_opt_out ?? false,
        badge_requalification_required: metadata?.badge_requalification_required ?? false,
        refresh_availability: HUMAN_REFRESH_AVAILABILITY,
        tracks: status.tracks_summary_json || {},
        track_details: publishedTrackDetails(status),
        coverage_incomplete: isCoverageIncomplete(publishedTrackDetails(status)),
        provenance: status.provenance_json ?? null,
        streak_days: status.streak_days,
        last_checked_at: status.last_checked_at?.toISOString() || null,
        last_passed_at: status.last_passed_at?.toISOString() || null,
        last_failed_at: status.last_failed_at?.toISOString() || null,
        headline: includeVerdictDiagnostics ? redactForDiagnostics(status.headline) : publicComplianceHeadline(status.status, status.headline),
        status_changed_at: status.status_changed_at?.toISOString() || null,
        storyboards_passing: sbCounts.passing,
        storyboards_total: sbCounts.total,
        latest_attempt: latestAttempt,
        // Owner/operator-scoped staleness signal (adcp#8268). Non-null only
        // while the newest scheduled heartbeat ended at its time budget, so a
        // later complete run clears it. Publication is unchanged: the fields
        // above still describe the last authoritative run.
        heartbeat_timeout: heartbeatTimeout,
        check_interval_hours: metadata?.check_interval_hours ?? 12,
        declared_specialisms: declaredSpecialisms,
        specialism_status: specialismStatus,
        // Public machine-readable badge blockers. Membership eligibility is
        // deliberately excluded and emitted only in eligibility_owner below.
        eligibility,
        // Public per-storyboard verdicts and aggregate step counts explain
        // storyboards_passing/storyboards_total. First-failure details stay
        // owner-scoped; non-owner entries carry null scalar diagnostics and
        // empty validation evidence.
        storyboard_statuses: serializedStoryboardStatuses,
        // Advisory notices from the latest run. Unknown code/severity values
        // remain verbatim, while private and oversized fields are excluded.
        notices,
        observations,
        // Advisory AdCP 4.0 readiness (universal/v4-compatibility.yaml). Does
        // not affect 3.x verification. Null when the latest run predates it.
        v4_readiness: v4Readiness,
        // Owner-scoped: content is null/false for anonymous and cross-org
        // viewers, populated only when the authenticated viewer owns the
        // agent. Keys are always present so non-owners can't detect
        // ownership via response shape. See `resolveOwnerMembership`.
        membership_tier: ownerMembership.membership_tier,
        membership_tier_label: ownerMembership.membership_tier_label,
        subscription_status: ownerMembership.subscription_status,
        is_api_access_tier: ownerMembership.is_api_access_tier,
        // Owner-scoped membership leg of badge eligibility. Non-owners get a
        // null verdict and no blockers, preserving the existing tier boundary.
        eligibility_owner: eligibilityOwner,
        // `verdict_source` is owner-scoped: operators benefit from seeing
        // whether the current verdict came from their own owner_test vs
        // the scheduled heartbeat (UX cue while iterating on a fix). Non-
        // owners see null — heartbeat and owner_test both call comply()
        // against the same registered URL with the same owner-saved
        // credentials, so exposing the source label publicly would
        // create a trust distinction the underlying observation doesn't
        // actually carry. Gated on `is_owner` (any owner, including free
        // tier) — `is_api_access_tier` would be too narrow and would
        // hide the UX cue from Explorer-tier agent owners.
        verdict_source: ownerMembership.is_owner
          ? (status.last_triggered_by ?? null)
          : null,
        verified: badges.length > 0,
        verified_badges: badges.map(b => ({
          role: b.role,
          // adcp_version is the load-bearing badge identity field — pairs
          // with `(agent_url, role, adcp_version)` PK. Clients render
          // version-pinned SVG/embed URLs from this. The legacy
          // `badge_url` below auto-upgrades to the highest version per
          // role (Stage 1 contract); a version-pinned URL can be derived
          // client-side as `/badge/{role}/{adcp_version}.svg`.
          //
          // Defense-in-depth: validate shape at the API serialization
          // boundary even though the DB CHECK already constrains the
          // column. A hand-edited row or a relaxed CHECK can't push
          // a malformed value into clients that trust the field.
          adcp_version: isValidAdcpVersionShape(b.adcp_version) ? b.adcp_version : null,
          verified_at: b.verified_at.toISOString(),
          verified_specialisms: b.verified_specialisms,
          verification_modes: b.verification_modes,
          grading_profile: b.grading_profile ?? 'legacy',
          grading_profile_revision: Number(b.grading_profile_revision ?? 0),
          first_failing_spec_at: b.first_failing_spec_at?.toISOString() ?? null,
          verified_protocol_version: b.verified_protocol_version,
          badge_url: `/api/registry/agents/${encodedUrl}/badge/${b.role}.svg`,
        })),
        // Owner/admin-only comparisons. Anonymous and cross-org callers get
        // the same key with an empty list so ownership cannot be inferred
        // from response shape.
        grading_profile_comparisons: gradingProfileComparisons,
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to get compliance status");
      res.status(500).json({ error: "Failed to get compliance status" });
    }
  });

  router.put(
    "/registry/agents/:encodedUrl/grading-profile",
    ...(authMiddleware ? [authMiddleware] : []),
    async (req, res) => {
      const principal = captureRegistryPrincipal(req);
      try {
        const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
        if (!validateExternalUrl(rawAgentUrl)) {
          return res.status(400).json({ error: 'Invalid agent URL' });
        }
        // Identity-keyed route: key the requested URL so either spelling of a folded
        // agent resolves to the same row, and the response echoes the
        // canonical form (#7830). Authorization routes stay spec-exact.
        const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
        if (!req.user?.id || isStaticAdminRequest(req)) {
          return res.status(401).json({ error: 'An authenticated user is required' });
        }

        const body = req.body ?? {};
        const role = body.role;
        const adcpVersion = body.adcp_version;
        const selectedProfile = body.selected_profile;
        const organizationId = typeof body.organization_id === 'string' ? body.organization_id.trim() : '';
        const adminOverrideReason = typeof body.admin_override_reason === 'string'
          ? body.admin_override_reason.trim()
          : '';
        if (!VALID_BADGE_ROLES.includes(role)) {
          return res.status(400).json(invalidBadgeRoleBody(String(role)));
        }
        if (typeof adcpVersion !== 'string' || !VALID_ADCP_VERSION_RE.test(adcpVersion)) {
          return res.status(400).json({ error: 'adcp_version must be MAJOR.MINOR' });
        }
        if (!isSupportedBadgeVersion(adcpVersion)) {
          return res.status(400).json({ error: 'adcp_version is not enabled for public badge grading' });
        }
        if (selectedProfile !== 'legacy' && selectedProfile !== 'spec') {
          return res.status(400).json({ error: 'selected_profile must be legacy or spec; Sandbox is preview-only' });
        }
        if (!organizationId) {
          return res.status(400).json({ error: 'organization_id is required' });
        }
        if (!isUuid(body.assessment_id) || !isUuid(body.idempotency_key)) {
          return res.status(400).json({ error: 'assessment_id and idempotency_key must be UUIDs' });
        }
        if (!Number.isSafeInteger(body.expected_revision) || body.expected_revision < 0) {
          return res.status(400).json({ error: 'expected_revision must be a non-negative integer' });
        }

        const manager = await canManageAgentForOrg(organizationId, req.user.id, agentUrl);
        const registryAdmin = await isRegistryAdminRequest(principal);
        let actorKind: 'organization' | 'registry_admin' = 'organization';
        if (!manager) {
          if (!registryAdmin || !adminOverrideReason) {
            return res.status(403).json({
              error: 'An owner/admin of the selected organization is required; registry admin overrides require a reason',
            });
          }
          // Same identity fold as the owner path above and as the locked
          // re-check inside `selectGradingProfile` (#8322): a registry-admin
          // override must not be denied for an agent whose owning org holds
          // the other spelling, when that is the very org this check names.
          const overrideAgents = agentIdentityContainment('agents', agentUrl, 2);
          const orgOwnsAgent = await query(
            `SELECT 1 FROM member_profiles
             WHERE workos_organization_id = $1 AND ${overrideAgents.sql} LIMIT 1`,
            [organizationId, ...overrideAgents.params],
          );
          if (orgOwnsAgent.rowCount !== 1) {
            return res.status(403).json({ error: 'The selected organization does not own this agent' });
          }
          actorKind = 'registry_admin';
        }

        if (actorKind === 'registry_admin' && !(await isRegistryAdminRequest(principal))) {
          return res.status(403).json({
            error: 'An owner/admin of the selected organization is required; registry admin overrides require a reason',
          });
        }

        const selection = await selectGradingProfile({
          agentUrl,
          role,
          adcpVersion,
          selectedProfile,
          assessmentId: body.assessment_id,
          expectedRevision: body.expected_revision,
          acknowledgePublicImpact: body.acknowledge_public_impact === true,
          idempotencyKey: body.idempotency_key,
          requestId: String(req.headers['x-request-id'] ?? randomUUID()),
          actorUserId: actorKind === 'registry_admin' ? principal.user!.id : req.user.id,
          actorOrgId: organizationId,
          actorKind,
          adminOverrideReason: actorKind === 'registry_admin' ? adminOverrideReason : null,
        });

        let tokenRefresh: 'completed' | 'scheduled' = 'completed';
        try {
          const source = await complianceDb.getComplianceRun(agentUrl, selection.source_run_id);
          const profile = source?.agent_profile_json ?? {};
          const declaredSpecialisms = Array.isArray(profile.specialisms)
            ? profile.specialisms.filter((value: unknown): value is string => typeof value === 'string')
            : [];
          const supportedVersions = Array.isArray(profile.adcp_supported_versions)
            ? profile.adcp_supported_versions.filter((value: unknown): value is string => typeof value === 'string')
            : [];
          if (declaredSpecialisms.length === 0) throw new Error('Source run has no declared specialisms');
          await runBadgeFanOut({
            complianceDb,
            agentUrl,
            declaredSpecialisms,
            runId: selection.source_run_id,
            adcpVersions: [adcpVersion],
            supportedVersions,
            roles: [role],
            throwOnFailure: true,
            sourceRun: source,
          });
          await completeGradingProfileProjectionJob({
            agentUrl, role, adcpVersion, selectionRevision: selection.revision,
          });
        } catch (error) {
          tokenRefresh = 'scheduled';
          logger.error({ error, agentUrl, role, adcpVersion }, 'Grading selection committed; exact-role token refresh was durably scheduled');
        }

        return res.json({ ...selection, token_refresh: tokenRefresh });
      } catch (error) {
        if (respondToAdminAuthorizationError(error, res)) return;
        if (error instanceof GradingProfileConflictError) {
          logger.warn({ error, path: req.path, reason: error.reason }, 'Grading profile selection conflict');
          return res.status(409).json({
            error: GRADING_PROFILE_CONFLICT_MESSAGES[error.reason],
            reason: error.reason,
          });
        }
        logger.error({ error, path: req.path }, 'Failed to select grading profile');
        return res.status(500).json({ error: 'Failed to select grading profile' });
      }
    },
  );

  router.get("/registry/agents/:encodedUrl/compliance/history", agentReadRateLimiter, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      // Identity-keyed route: key the requested URL so either spelling of a folded
      // agent resolves to the same row, and the response echoes the
      // canonical form (#7830). Authorization routes stay spec-exact.
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
      // If opted out, return empty history (no ownership check needed —
      // the opt-out preference is enforced uniformly for public endpoints)
      const metadata = await complianceDb.getRegistryMetadata(agentUrl);
      if (metadata?.compliance_opt_out) {
        return res.json({ agent_url: agentUrl, runs: [], count: 0 });
      }

      const limit = Math.min(parseInt(req.query.limit as string) || 30, 100);
      const history = await complianceDb.getComplianceHistory(agentUrl, limit, { includeDryRuns: false });

      res.json({
        agent_url: agentUrl,
        runs: history.map(run => ({
          id: run.id,
          completeness: run.completeness,
          is_authoritative: run.is_authoritative,
          provenance: run.provenance_json ?? null,
          requested_compliance_target: run.requested_compliance_target ?? null,
          adcp_version: run.adcp_version ?? null,
          runner_capability_version: run.runner_capability_version ?? null,
          overall_status: run.overall_status,
          headline: publicComplianceHeadline(run.overall_status, run.headline),
          tracks_passed: run.tracks_passed,
          tracks_failed: run.tracks_failed,
          tracks_skipped: run.tracks_skipped,
          tracks_partial: run.tracks_partial,
          tracks_json: run.tracks_json,
          coverage_incomplete: isCoverageIncomplete(run.tracks_json),
          total_duration_ms: run.total_duration_ms,
          triggered_by: run.triggered_by,
          tested_at: run.tested_at,
        })),
        count: history.length,
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to get compliance history");
      res.status(500).json({ error: "Failed to get compliance history" });
    }
  });

  // ── JWKS (public) ────────────────────────────────────────────────

  router.get("/.well-known/jwks.json", (_req, res) => {
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.json(getPublicJwks());
  });

  // ── Agent Verification (public) ──────────────────────────────────

  function badgeStatusUnavailable(
    res: import("express").Response,
    error: unknown,
    context: Record<string, string>,
  ) {
    logger.error({ err: error, ...context }, "Badge status lookup failed");
    res.setHeader("Cache-Control", "no-store");
    return res.status(503).json({ error: "Badge status temporarily unavailable" });
  }

  router.get("/registry/agents/:encodedUrl/verification", bulkResolveRateLimiter, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      // Identity-keyed route: key the requested URL so either spelling of a folded
      // agent resolves to the same row, and the response echoes the
      // canonical form (#7830). Authorization routes stay spec-exact.
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;

      let badges: Awaited<ReturnType<typeof complianceDb.getBadgesForAgent>> = [];
      try {
        badges = await complianceDb.getBadgesForAgent(agentUrl);
      } catch (err) {
        return badgeStatusUnavailable(res, err, { agentUrl });
      }

      const encodedUrl = encodeURIComponent(agentUrl);
      // Display name for public agents only; members_only/private stay unnamed here.
      const publicAgent = await registryAgentService.getAgentByUrl(agentUrl).catch(() => undefined);

      res.setHeader("Cache-Control", "no-store");
      res.json({
        agent_url: agentUrl,
        agent_name: publicAgent?.name ?? null,
        verified: badges.length > 0,
        badges: badges.map(b => ({
          role: b.role,
          adcp_version: isValidAdcpVersionShape(b.adcp_version) ? b.adcp_version : null,
          verified_at: b.verified_at.toISOString(),
          verified_specialisms: b.verified_specialisms,
          verification_modes: b.verification_modes,
          grading_profile: b.grading_profile ?? 'legacy',
          grading_profile_revision: Number(b.grading_profile_revision ?? 0),
          first_failing_spec_at: b.first_failing_spec_at?.toISOString() ?? null,
          verified_protocol_version: b.verified_protocol_version,
          badge_url: `/api/registry/agents/${encodedUrl}/badge/${b.role}.svg`,
        })),
        registry_url: `${process.env.PUBLIC_BASE_URL || 'https://agenticadvertising.org'}/registry/agents/${encodedUrl}`,
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to get verification status");
      res.status(500).json({ error: "Failed to get verification status" });
    }
  });

  // ── Badge SVG (public) ──────────────────────────────────────────

  // Same shape constraint the JWT signer and DB CHECK use. Routes that
  // accept a :version path segment validate before hitting the DB so we
  // don't 404-vs-400 distinguish between "no badge at this version" and
  // "this isn't a version string." Hard cap on length defends against
  // pathological URLs filling logs.
  const VALID_ADCP_VERSION_RE = /^[1-9][0-9]{0,3}\.[0-9]{1,3}$/;

  function setBadgeSvgHeaders(res: import("express").Response, etag: string) {
    res.setHeader("Content-Type", "image/svg+xml");
    res.setHeader("Content-Security-Policy", "script-src 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    // Trust state can be revoked deliberately through compliance opt-out.
    // Allow caches to retain the response body and ETag, but require them to
    // revalidate before every use so a stale teal badge cannot survive the
    // revocation cycle.
    res.setHeader("Cache-Control", "public, max-age=0, s-maxage=0, must-revalidate");
    // ETag covers role, version, and the mode set so a transition (e.g.
    // add 'live', upgrade to 3.1) invalidates caches for the badge URL.
    res.setHeader("ETag", etag);
  }

  router.get("/registry/agents/:encodedUrl/badge/:role.svg", agentReadRateLimiter, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      const role = req.params.role;
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      // Identity-keyed route: key the requested URL so either spelling of a folded
      // agent resolves to the same row, and the response echoes the
      // canonical form (#7830). Authorization routes stay spec-exact.
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
      if (!VALID_BADGE_ROLES.includes(role as any)) {
        return res.status(400).json(invalidBadgeRoleBody(role));
      }

      // Legacy URL: serves the highest-version active+degraded badge.
      // Embedded badges in the wild auto-upgrade to the most recent
      // version the agent has earned without changing the URL. The
      // version-pinned URL `/badge/:role/:version.svg` (below) lets
      // buyers freeze a specific version.
      let modes: string[] = [];
      let adcpVersion: string | undefined;
      let gradingProfile: 'legacy' | 'spec' = 'legacy';
      let gradingRevision = '0';
      try {
        const badge = await complianceDb.getHighestVersionActiveBadge(agentUrl, role as any);
        if (badge) {
          modes = badge.verification_modes;
          adcpVersion = badge.adcp_version;
          gradingProfile = badge.grading_profile ?? 'legacy';
          gradingRevision = badge.grading_profile_revision ?? '0';
        }
      } catch (error) {
        return badgeStatusUnavailable(res, error, { agentUrl, role });
      }

      const svg = renderBadgeSvg(role, modes, { adcpVersion, gradingProfile });
      // ETag-safe version: filter the DB value through the same shape
      // regex renderBadgeSvg uses. A poisoned row with control characters
      // (CR/LF, NUL) would otherwise crash the response with
      // ERR_INVALID_CHAR when Node serializes the header. Falls back to
      // 'nv' (matching the modes-empty sentinel) for missing/malformed.
      const etagVersion = adcpVersion && /^[1-9][0-9]*\.[0-9]+$/.test(adcpVersion) ? adcpVersion : 'nv';
      const etag = `"${role}-${etagVersion}-${modes.slice().sort().join('-') || 'nv'}-${gradingProfile}-${gradingRevision}"`;
      setBadgeSvgHeaders(res, etag);
      res.send(svg);
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to render badge SVG");
      res.status(500).send("Failed to render badge");
    }
  });

  // Version-pinned badge URL — buyers who want to freeze on a specific
  // AdCP release embed this instead of the legacy `/badge/:role.svg`.
  // Returns the (Spec)/(Live) qualifier earned at exactly this version,
  // or "Not Verified" if the agent never earned a badge at this version.
  router.get("/registry/agents/:encodedUrl/badge/:role/:version.svg", agentReadRateLimiter, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      const role = req.params.role;
      const version = req.params.version;
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      // Identity-keyed route: key the requested URL so either spelling of a folded
      // agent resolves to the same row, and the response echoes the
      // canonical form (#7830). Authorization routes stay spec-exact.
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
      if (!VALID_BADGE_ROLES.includes(role as any)) {
        return res.status(400).json(invalidBadgeRoleBody(role));
      }
      if (!VALID_ADCP_VERSION_RE.test(version)) {
        return res.status(400).json({ error: `Invalid version "${version}". Expected MAJOR.MINOR (e.g. "3.0").` });
      }

      let modes: string[] = [];
      let gradingProfile: 'legacy' | 'spec';
      let gradingRevision: string;
      try {
        const badge = await complianceDb.getActiveBadge(agentUrl, role as any, version);
        if (badge) {
          modes = badge.verification_modes;
          gradingProfile = badge.grading_profile ?? 'legacy';
          gradingRevision = badge.grading_profile_revision ?? '0';
        } else {
          const decision = await getEffectiveGradingDecision({
            agentUrl,
            role: role as any,
            adcpVersion: version,
          });
          gradingProfile = decision.profile;
          gradingRevision = decision.revision;
        }
      } catch (error) {
        return badgeStatusUnavailable(res, error, { agentUrl, role, version });
      }

      const svg = renderBadgeSvg(role, modes, { adcpVersion: version, gradingProfile });
      const etag = `"${role}-${version}-${modes.slice().sort().join('-') || 'nv'}-${gradingProfile}-${gradingRevision}"`;
      setBadgeSvgHeaders(res, etag);
      res.send(svg);
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to render version-pinned badge SVG");
      res.status(500).send("Failed to render badge");
    }
  });

  // ── Embeddable Badge (public) ──────────────────────────────────

  // Escape URLs for safe interpolation into markdown (parens/brackets break link syntax)
  const escapeMdUrl = (url: string) => url.replace(/[()[\]]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  // Escape markdown alt text. Today altText is built from kebab-cased
  // role + numeric version so it's safe — but a future caller that
  // incorporates user-controlled text would otherwise be one
  // unescaped `]` away from breaking the link syntax. Forward defense.
  const escapeMdAltText = (text: string) => text.replace(/([\\\[\]])/g, '\\$1');
  // Convert kebab-case role ("media-buy") to Title Case ("Media Buy") for embed alt text.
  const roleLabelForEmbed = (role: string) =>
    role.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

  function buildEmbedResponse(args: {
    agentUrl: string;
    role: string;
    badgeSvgUrl: string;
    altText: string;
    verified: boolean;
    adcpVersion?: string;
    gradingProfile?: 'legacy' | 'spec';
  }) {
    const baseUrl = process.env.PUBLIC_BASE_URL || 'https://agenticadvertising.org';
    const encodedUrl = encodeURIComponent(args.agentUrl);
    const registryUrl = `${baseUrl}/registry/agents/${encodedUrl}`;
    const html = `<a href="${escapeHtml(registryUrl)}" target="_blank" rel="noopener noreferrer"><img src="${escapeHtml(args.badgeSvgUrl)}" alt="${escapeHtml(args.altText)}" loading="lazy" height="20" /></a>`;
    const markdown = `[![${escapeMdAltText(args.altText)}](${escapeMdUrl(args.badgeSvgUrl)})](${escapeMdUrl(registryUrl)})`;
    return {
      agent_url: args.agentUrl,
      role: args.role,
      verified: args.verified,
      ...(args.adcpVersion && { adcp_version: args.adcpVersion }),
      grading_profile: args.gradingProfile ?? 'legacy',
      badge_svg_url: args.badgeSvgUrl,
      registry_url: registryUrl,
      html,
      markdown,
    };
  }

  router.get("/registry/agents/:encodedUrl/badge/:role/embed", agentReadRateLimiter, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      const role = req.params.role;
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      // Identity-keyed route: key the requested URL so either spelling of a folded
      // agent resolves to the same row, and the response echoes the
      // canonical form (#7830). Authorization routes stay spec-exact.
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
      if (!VALID_BADGE_ROLES.includes(role as any)) {
        return res.status(400).json(invalidBadgeRoleBody(role));
      }

      let verified = false;
      let adcpVersion: string | undefined;
      let gradingProfile: 'legacy' | 'spec';
      try {
        const badge = await complianceDb.getHighestVersionActiveBadge(agentUrl, role as any);
        verified = !!badge;
        adcpVersion = badge?.adcp_version;
        gradingProfile = badge?.grading_profile ?? 'legacy';
      } catch (error) {
        return badgeStatusUnavailable(res, error, { agentUrl, role });
      }

      const baseUrl = process.env.PUBLIC_BASE_URL || 'https://agenticadvertising.org';
      const encodedUrl = encodeURIComponent(agentUrl);
      const badgeSvgUrl = `${baseUrl}/api/registry/agents/${encodedUrl}/badge/${role}.svg`;
      // Embed alt text omits the version segment intentionally — the
      // legacy URL auto-upgrades, so a buyer who copies this snippet
      // gets the newest version's image without changing the alt text
      // they pasted into their site.
      const altText = `AgenticAdvertising.org Verified ${roleLabelForEmbed(role)} Agent · ${gradingProfile === 'spec' ? 'Strict Spec grading' : 'Legacy grading'}`;

      res.setHeader("Cache-Control", "no-store");
      res.json(buildEmbedResponse({ agentUrl, role, badgeSvgUrl, altText, verified, adcpVersion, gradingProfile }));
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to generate embed code");
      res.status(500).json({ error: "Failed to generate embed code" });
    }
  });

  // Version-pinned embed — renders snippets that point at the
  // version-specific SVG URL. Buyers who want to call out "verified
  // for AdCP 3.0" specifically (e.g., during a 3.1 transition) embed
  // this instead of the legacy `/badge/:role/embed`.
  router.get("/registry/agents/:encodedUrl/badge/:role/:version/embed", agentReadRateLimiter, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      const role = req.params.role;
      const version = req.params.version;
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      // Identity-keyed route: key the requested URL so either spelling of a folded
      // agent resolves to the same row, and the response echoes the
      // canonical form (#7830). Authorization routes stay spec-exact.
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
      if (!VALID_BADGE_ROLES.includes(role as any)) {
        return res.status(400).json(invalidBadgeRoleBody(role));
      }
      if (!VALID_ADCP_VERSION_RE.test(version)) {
        return res.status(400).json({ error: `Invalid version "${version}". Expected MAJOR.MINOR (e.g. "3.0").` });
      }

      let verified = false;
      let gradingProfile: 'legacy' | 'spec';
      try {
        const badge = await complianceDb.getActiveBadge(agentUrl, role as any, version);
        verified = !!badge;
        if (badge) {
          gradingProfile = badge.grading_profile ?? 'legacy';
        } else {
          gradingProfile = (await getEffectiveGradingDecision({
            agentUrl,
            role: role as any,
            adcpVersion: version,
          })).profile;
        }
      } catch (error) {
        return badgeStatusUnavailable(res, error, { agentUrl, role, version });
      }

      const baseUrl = process.env.PUBLIC_BASE_URL || 'https://agenticadvertising.org';
      const encodedUrl = encodeURIComponent(agentUrl);
      const badgeSvgUrl = `${baseUrl}/api/registry/agents/${encodedUrl}/badge/${role}/${version}.svg`;
      const altText = `AgenticAdvertising.org Verified ${roleLabelForEmbed(role)} Agent ${version} · ${gradingProfile === 'spec' ? 'Strict Spec grading' : 'Legacy grading'}`;

      res.setHeader("Cache-Control", "no-store");
      res.json(buildEmbedResponse({ agentUrl, role, badgeSvgUrl, altText, verified, adcpVersion: version, gradingProfile }));
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to generate version-pinned embed code");
      res.status(500).json({ error: "Failed to generate embed code" });
    }
  });

  // ── Storyboard Status (members-only; static-admin debug read) ────

  const memberReadMiddleware = authMiddleware ? [authMiddleware] : [];

  function isStaticAdminRequest(req: Request): boolean {
    return (req as Request & { isStaticAdminApiKey?: boolean }).isStaticAdminApiKey === true;
  }

  type RegistryPrincipal = Readonly<{
    staticAdmin: boolean;
    user: Readonly<AAOAdminPrincipal> | null;
  }>;

  // Capture authenticated middleware state before the first await. Neither
  // presentation flags nor later mutation of req.user can change authority.
  function captureRegistryPrincipal(req: Request): RegistryPrincipal {
    return Object.freeze({
      staticAdmin: isStaticAdminRequest(req),
      user: req.user ? Object.freeze({
        id: req.user.authWorkosUserId ?? req.user.id,
        email: req.user.email,
      }) : null,
    });
  }

  async function isRegistryAdminRequest(principal: RegistryPrincipal): Promise<boolean> {
    if (principal.staticAdmin) return true;
    return principal.user ? isAuthenticatedUserAAOAdmin(principal.user) : false;
  }

  router.get(
    "/registry/agents/:encodedUrl/storyboard-status",
    ...memberReadMiddleware,
    async (req, res) => {
      try {
        const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
        if (!validateAgentUrlParam(rawAgentUrl)) {
          return res.status(400).json({ error: "Invalid agent URL" });
        }
        // Identity-keyed route: key the requested URL so either spelling of a folded
        // agent resolves to the same row, and the response echoes the
        // canonical form (#7830). Authorization routes stay spec-exact.
        const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;

        if (!req.user) {
          return res.status(401).json({ error: "Authentication required. Storyboard detail is available to members." });
        }

        if (!isStaticAdminRequest(req)) {
          await enrichUserWithMembership(req.user as any);
        }
        if (!isStaticAdminRequest(req) && !(req.user as any).isMember) {
          return res.status(403).json({
            error: "Storyboard compliance detail is available to members only",
            members_only: true,
          });
        }

        const metadata = await complianceDb.getRegistryMetadata(agentUrl);
        if (metadata?.compliance_opt_out) {
          return res.json({ agent_url: agentUrl, status: "opted_out", storyboards: [] });
        }

        const [statusesResult, readScopeResult] = await Promise.allSettled([
          complianceDb.getStoryboardStatuses(agentUrl, { requireRowsForLatestRun: true }),
          resolveComplianceReadScope(req, agentUrl),
        ] as const);
        let statuses: Awaited<ReturnType<typeof complianceDb.getStoryboardStatuses>> = [];
        if (statusesResult.status === 'fulfilled') {
          statuses = statusesResult.value;
        } else if (isStoryboardStatusSchemaUnavailable(statusesResult.reason)) {
          logger.warn(
            { err: statusesResult.reason, agentUrl },
            "Storyboard status query skipped because schema is unavailable",
          );
        } else {
          throw statusesResult.reason;
        }
        if (readScopeResult.status === 'rejected') {
          throw readScopeResult.reason;
        }
        const readScope = readScopeResult.value;
        const enriched = statuses.map(s => serializeStoryboardStatus(s, {
          includeDiagnostics: canReadStoryboardRunDiagnostics(s, readScope),
        }));

        res.json({
          agent_url: agentUrl,
          storyboards: enriched,
          passing_count: enriched.filter(s => s.status === "passing").length,
          total_count: enriched.length,
        });
      } catch (error) {
        logger.error({ err: error, path: req.path }, "Failed to get storyboard status");
        res.status(500).json({ error: "Failed to get storyboard status" });
      }
    },
  );

  router.post(
    "/registry/agents/storyboard-status",
    bulkResolveRateLimiter,
    ...memberReadMiddleware,
    async (req, res) => {
      try {
        if (!req.user) {
          return res.status(401).json({ error: "Authentication required" });
        }

        if (!isStaticAdminRequest(req)) {
          await enrichUserWithMembership(req.user as any);
        }
        if (!isStaticAdminRequest(req) && !(req.user as any).isMember) {
          return res.status(403).json({
            error: "Batch storyboard status is available to members only",
            members_only: true,
          });
        }

        const { agent_urls } = req.body;
        if (!Array.isArray(agent_urls) || agent_urls.length === 0) {
          return res.status(400).json({ error: "agent_urls must be a non-empty array" });
        }
        if (agent_urls.length > 100) {
          return res.status(400).json({ error: "Maximum 100 agent URLs per request" });
        }

        const validUrls = agent_urls.filter((u: unknown) => typeof u === "string" && validateAgentUrlParam(u as string));

        const metadataMap = await complianceDb.bulkGetRegistryMetadata(validUrls);
        const nonOptedOut = validUrls.filter((u: string) => !metadataMap.get(u)?.compliance_opt_out);
        const optedOut = new Set(validUrls.filter((u: string) => metadataMap.get(u)?.compliance_opt_out));

        let statusMap: Awaited<ReturnType<typeof complianceDb.bulkGetStoryboardStatuses>> = new Map();
        try {
          statusMap = await complianceDb.bulkGetStoryboardStatuses(nonOptedOut);
        } catch (err) {
          if (!isStoryboardStatusSchemaUnavailable(err)) throw err;
          logger.warn({ err }, "Bulk storyboard status query skipped because schema is unavailable");
        }

        const results: Record<string, any> = {};
        const readScopeByUrl = new Map<string, string | null | undefined>();
        await Promise.all(nonOptedOut.map(async (url: string) => {
          readScopeByUrl.set(url, await resolveComplianceReadScope(req, url));
        }));
        for (const url of validUrls) {
          if (optedOut.has(url)) {
            results[url] = { status: "opted_out" };
            continue;
          }
          const statuses = statusMap.get(url) || [];
          const readScope = readScopeByUrl.get(url);
          results[url] = statuses.map(s => serializeStoryboardStatus(s, {
            includeDiagnostics: canReadStoryboardRunDiagnostics(s, readScope),
          }));
        }

        const invalidCount = agent_urls.length - validUrls.length;
        res.json({
          agents: results,
          ...(invalidCount > 0 && { invalid_urls: invalidCount }),
        });
      } catch (error) {
        logger.error({ err: error, path: req.path }, "Failed to get batch storyboard status");
        res.status(500).json({ error: "Failed to get batch storyboard status" });
      }
    },
  );

  const complianceWriteMiddleware = authMiddleware ? [authMiddleware] : [];

  // `resolveAgentOwnerOrg` is now a thin alias for the shared helper. The
  // closure-scoped alias is kept so existing call sites inside this factory
  // don't need to thread the import.
  const resolveAgentOwnerOrg = findOwnerOrgForUser;

  // A URL may be registered by several organizations. Owner run evidence must
  // follow the selected dashboard organization; an omitted selection is safe
  // only when this user owns the URL through exactly one organization.
  async function resolveComplianceReadScope(req: Request, agentUrl: string): Promise<string | null | undefined> {
    if (isStaticAdminRequest(req)) return null;
    if (!req.user) return undefined;
    const requestedOrgId = req.query.org === undefined
      ? undefined
      : typeof req.query.org === 'string' ? req.query.org : '';
    return (await resolveOwnerOrgForUser(req.user.id, agentUrl, requestedOrgId)) ?? undefined;
  }

  async function verifyAgentOwnership(userId: string, agentUrl: string): Promise<boolean> {
    return (await resolveAgentOwnerOrg(userId, agentUrl)) !== null;
  }

  async function canViewAgentDebugData(req: Request, agentUrl: string): Promise<boolean> {
    if (isStaticAdminRequest(req)) return true;
    if (!req.user) return false;
    return verifyAgentOwnership(req.user.id, agentUrl);
  }

  // Shared SSRF-resistant URL validator lives in utils/url-security.ts so the
  // Addie tool handler (save_agent) can apply identical rules to OAuth
  // token_endpoint values — any divergence reopens the cloud-metadata
  // / private-IP exfiltration surface we closed here.
  const validateAgentUrlParam = validateExternalUrl;

  /**
   * Ensure an agent_context exists so the UI can hand the user a working
   * `/api/oauth/agent/start?agent_context_id=...` link even if they never
   * opened the connect form. Idempotent.
   */
  async function ensureAgentContextId(orgId: string, agentUrl: string, userId: string): Promise<string | null> {
    try {
      const canonicalUrl = canonicalizeAgentUrl(agentUrl);
      if (!canonicalUrl) return null;
      if (!(await isOrgOwnerOfAgent(orgId, userId, canonicalUrl))) {
        logger.warn({ orgId, agentUrl: canonicalUrl }, "Refusing to create agent context outside owning organization");
        return null;
      }
      let context = await agentContextDb.getByOrgAndUrl(orgId, canonicalUrl);
      if (!context) {
        context = await agentContextDb.create({
          organization_id: orgId,
          agent_url: canonicalUrl,
          created_by: userId,
        });
      }
      return context.id;
    } catch (err) {
      logger.warn({ err, orgId, agentUrl }, "Failed to ensure agent context for OAuth challenge");
      return null;
    }
  }

  /** Keep owner issuer failures visible before SDK endpoint discovery flattens them. */
  async function ownerSdkAuthOrChallenge(
    auth: Parameters<typeof adaptAuthForSdk>[0], orgId: string, agentUrl: string,
    userId: string, res: Response, tokenEndpointLabel: string,
  ): Promise<SdkAuth | undefined | null> {
    try {
      return await adaptAuthForSdk(auth, { tokenEndpointLabel, ownerDiscoveryUrl: agentUrl });
    } catch (error) {
      if (!isOAuthOwnerReauthorizationError(error)) throw error;
      const agentContextId = await ensureAgentContextId(orgId, agentUrl, userId);
      res.status(422).json({
        error: 'Saved OAuth credentials require an explicit owner sign-in. A changed authorization server requires independently trusted client configuration.',
        needs_oauth: true,
        oauth_fresh: true,
        ...(agentContextId && { agent_context_id: agentContextId }),
      });
      return null;
    }
  }

  router.put("/registry/agents/:encodedUrl/lifecycle", ...complianceWriteMiddleware, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      // Identity-keyed route: key the requested URL so either spelling of a folded
      // agent resolves to the same row, and the response echoes the
      // canonical form (#7830). Authorization routes stay spec-exact.
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;

      if (!req.user) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const isOwner = await verifyAgentOwnership(req.user.id, agentUrl);
      if (!isOwner) {
        return res.status(403).json({ error: "You do not have permission to modify this agent" });
      }

      const { lifecycle_stage } = req.body;

      const validStages = ["development", "testing", "production", "deprecated"];
      if (!lifecycle_stage || !validStages.includes(lifecycle_stage)) {
        return res.status(400).json({ error: `lifecycle_stage must be one of: ${validStages.join(", ")}` });
      }

      const metadata = await complianceDb.upsertRegistryMetadata(agentUrl, {
        lifecycle_stage: lifecycle_stage as LifecycleStage,
      });

      res.json(metadata);
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to update lifecycle stage");
      res.status(500).json({ error: "Failed to update lifecycle stage" });
    }
  });

  router.put("/registry/agents/:encodedUrl/compliance/opt-out", ...complianceWriteMiddleware, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl);
      if (!agentUrl) return res.status(400).json({ error: "Invalid agent URL" });

      if (!req.user) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const isOwner = await verifyAgentOwnership(req.user.id, agentUrl);
      if (!isOwner) {
        return res.status(403).json({ error: "You do not have permission to modify this agent" });
      }

      const { opt_out } = req.body;

      if (typeof opt_out !== "boolean") {
        return res.status(400).json({ error: "opt_out must be a boolean" });
      }

      const eventActor = `user:${req.user.id}`;
      const agentVisibility = await findOwnedAgentVisibility(req.user.id, agentUrl);
      if (!agentVisibility) {
        return res.status(403).json({ error: "You do not have permission to modify this agent" });
      }
      const isPublicAgent = agentVisibility === 'public';
      const transition = await complianceDb.setComplianceOptOut(
        agentUrl,
        opt_out,
        eventActor,
        isPublicAgent,
      );
      if (transition.revoked.length > 0) {
        const reason = opt_out
          ? 'Compliance monitoring opted out'
          : 'Compliance monitoring re-enabled; fresh qualifying run required';
        try {
          await notifyVerificationChange({
            agentUrl,
            issued: [],
            revoked: transition.revoked.map((badge) => ({ ...badge, reason })),
            actor: eventActor,
            emitFeedEvents: false,
            ...(!isPublicAgent && { notifyChannel: false }),
          });
        } catch (notificationError) {
          logger.error(
            { err: notificationError, agentUrl },
            'Failed to publish badge revocation notifications after compliance opt-out transition',
          );
        }
      }

      res.json(transition.metadata);
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to update compliance opt-out");
      res.status(500).json({ error: "Failed to update compliance opt-out" });
    }
  });

  // ── Agent Monitoring Controls ──────────────────────────────────

  router.get("/registry/agents/:encodedUrl/monitoring/settings", ...complianceWriteMiddleware, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      // Identity-keyed route: key the requested URL so either spelling of a folded
      // agent resolves to the same row, and the response echoes the
      // canonical form (#7830). Authorization routes stay spec-exact.
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
      if (!req.user) {
        return res.status(401).json({ error: "Authentication required" });
      }
      const isOwner = await verifyAgentOwnership(req.user.id, agentUrl);
      if (!isOwner) {
        return res.status(403).json({ error: "You do not have permission to view this agent" });
      }

      const settings = await complianceDb.getMonitoringSettings(agentUrl);
      res.json(settings);
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to get monitoring settings");
      res.status(500).json({ error: "Failed to get monitoring settings" });
    }
  });

  router.put("/registry/agents/:encodedUrl/monitoring/pause", ...complianceWriteMiddleware, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      // Identity-keyed route: key the requested URL so either spelling of a folded
      // agent resolves to the same row, and the response echoes the
      // canonical form (#7830). Authorization routes stay spec-exact.
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
      if (!req.user) {
        return res.status(401).json({ error: "Authentication required" });
      }
      const isOwner = await verifyAgentOwnership(req.user.id, agentUrl);
      if (!isOwner) {
        return res.status(403).json({ error: "You do not have permission to modify this agent" });
      }

      const { paused } = req.body;
      if (typeof paused !== "boolean") {
        return res.status(400).json({ error: "paused must be a boolean" });
      }

      await complianceDb.updateMonitoringPaused(agentUrl, paused);
      const settings = await complianceDb.getMonitoringSettings(agentUrl);
      res.json(settings);
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to update monitoring pause");
      res.status(500).json({ error: "Failed to update monitoring pause" });
    }
  });

  router.put("/registry/agents/:encodedUrl/monitoring/interval", ...complianceWriteMiddleware, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      // Identity-keyed route: key the requested URL so either spelling of a folded
      // agent resolves to the same row, and the response echoes the
      // canonical form (#7830). Authorization routes stay spec-exact.
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
      if (!req.user) {
        return res.status(401).json({ error: "Authentication required" });
      }
      const isOwner = await verifyAgentOwnership(req.user.id, agentUrl);
      if (!isOwner) {
        return res.status(403).json({ error: "You do not have permission to modify this agent" });
      }

      const { interval_hours } = req.body;
      if (typeof interval_hours !== "number" || !Number.isInteger(interval_hours) || interval_hours < 6 || interval_hours > 168) {
        return res.status(400).json({ error: "interval_hours must be an integer between 6 and 168" });
      }

      await complianceDb.updateCheckInterval(agentUrl, interval_hours);
      const settings = await complianceDb.getMonitoringSettings(agentUrl);
      res.json(settings);
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to update check interval");
      res.status(500).json({ error: "Failed to update check interval" });
    }
  });

  // Requeue rate limit — separate from /refresh so iterating owners aren't
  // counted against the capability-probe quota. 60 s per agent URL is plenty
  // since the heartbeat only ticks hourly; a user hammering the button gains
  // nothing after the first call clears last_checked_at.
  const requeueAgentRateLimits = new Map<string, number>();
  const REQUEUE_AGENT_RATE_LIMIT_MS = 60 * 1000;
  const requeueRateLimitCleanup = setInterval(() => {
    const now = Date.now();
    for (const [url, ts] of requeueAgentRateLimits) {
      if (now - ts > 2 * REQUEUE_AGENT_RATE_LIMIT_MS) requeueAgentRateLimits.delete(url);
    }
  }, REQUEUE_AGENT_RATE_LIMIT_MS);
  requeueRateLimitCleanup.unref();

  router.post("/registry/agents/:encodedUrl/monitoring/requeue", ...complianceWriteMiddleware, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      // Identity-keyed route: key the requested URL so either spelling of a folded
      // agent resolves to the same row, and the response echoes the
      // canonical form (#7830). Authorization routes stay spec-exact.
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
      if (!req.user) {
        return res.status(401).json({ error: "Authentication required" });
      }
      const isOwner = await verifyAgentOwnership(req.user.id, agentUrl);
      if (!isOwner) {
        return res.status(403).json({ error: "You do not have permission to modify this agent" });
      }

      const now = Date.now();
      const lastRequeue = requeueAgentRateLimits.get(agentUrl);
      if (lastRequeue && now - lastRequeue < REQUEUE_AGENT_RATE_LIMIT_MS) {
        const retryAfter = Math.ceil((REQUEUE_AGENT_RATE_LIMIT_MS - (now - lastRequeue)) / 1000);
        return res.status(429).json({ error: "Rate limited", retry_after: retryAfter });
      }
      requeueAgentRateLimits.set(agentUrl, now);

      await complianceDb.requeueForHeartbeat(agentUrl);
      res.json({ requeued: true });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to requeue agent for heartbeat");
      res.status(500).json({ error: "Failed to requeue agent" });
    }
  });

  // Refresh admission and execution are durable because the full compliance
  // suite can outlive both the public edge timeout and a rolling deploy.
  // The queue stores only owner/requester references. Saved credential
  // material is resolved again after a worker claims the operation.
  const REFRESH_AGENT_RATE_LIMIT_MS = 60 * 1000;
  const REFRESH_USER_LIMIT = 30;
  const REFRESH_USER_WINDOW_MS = 60 * 60 * 1000;

  function refreshFailure(code: string, message: string): Error & { code: string } {
    return Object.assign(new Error(message), { code });
  }

  const legacyRefreshWaitMs = config.refreshLegacyWaitMs ?? 90_000;
  const refreshPollIntervalMs = config.refreshPollIntervalMs ?? 2_000;

  function publicRefreshFailure(code: string | null): { code: string; message: string } {
    switch (code) {
      case 'authorization_provenance_missing':
        return { code, message: 'Authenticated credential provenance is missing; submit a new refresh' };
      case 'authorization_unavailable':
        return { code, message: 'Refresh authorization is temporarily unavailable' };
      case 'authorization_revoked':
        return { code: 'authorization_revoked', message: 'Access changed before the refresh started' };
      case 'monitoring_paused':
        return { code: 'monitoring_paused', message: 'Monitoring is paused for this agent' };
      case 'probe_failed':
        return { code: 'probe_failed', message: 'The agent capability probe failed' };
      case 'badge_update_failed':
        return {
          code: 'badge_update_failed',
          message: 'The compliance evidence was saved but badge state could not be updated',
        };
      case 'lease_expired':
      case 'lease_lost':
        return { code: 'worker_interrupted', message: 'The refresh worker was interrupted' };
      default:
        return { code: 'refresh_failed', message: 'The refresh could not be completed' };
    }
  }

  function refreshFailureStatus(code: string): number {
    if (code === 'authorization_revoked' || code === 'authorization_provenance_missing') return 403;
    if (code === 'authorization_unavailable') return 503;
    if (code === 'monitoring_paused') return 409;
    if (code === 'probe_failed') return 502;
    return 500;
  }

  function prefersAsync(req: Request): boolean {
    return (req.get('Prefer') ?? '')
      .split(',')
      .some(preference => preference.trim().toLowerCase() === 'respond-async');
  }

  async function waitForRefreshTerminal(operationId: string, deadline: number) {
    while (Date.now() < deadline) {
      const operation = await complianceRefreshQueue.getById(operationId);
      if (!operation || operation.status === 'succeeded' || operation.status === 'failed') {
        return operation;
      }
      await new Promise(resolve => setTimeout(resolve, refreshPollIntervalMs));
    }
    return complianceRefreshQueue.getById(operationId);
  }

  async function executeComplianceRefresh(
    request: ClaimedComplianceRefreshRequest,
    lease: ComplianceRefreshExecutionLease,
  ): Promise<Record<string, unknown>> {
    const agentUrl = request.agent_url;

    const authorization = createComplianceRefreshAuthorizationGuard(request, lease);
    lease.setCompletionGuard(client => authorization.beforeWrite(client, agentUrl));
    const complianceDb = new ComplianceDatabase(authorization.beforeWrite);
    await authorization.checkpoint();

    // A prior attempt may have persisted the canonical run and then died
    // before completing the queue row. Recover that immutable evidence rather
    // than executing a second expensive suite against potentially changed
    // agent behavior.
    const persistedRefreshRun = await complianceDb.getRunForRefreshOperation(request.id);

    type RefreshProbeResult = Awaited<ReturnType<typeof crawler.refreshSingleAgent>>;
    const safeProbeResult = (result: RefreshProbeResult): RefreshProbeResult => ({
      online: result.online,
      tools_count: result.tools_count,
      response_time_ms: result.response_time_ms,
      inferred_type: result.inferred_type,
      type_promoted: result.type_promoted,
      oauth_required: result.oauth_required,
      checked_at: result.checked_at,
      ...(result.error ? { error: 'Agent health check failed' } : {}),
    });
    const probeCheckpoint = (value: Record<string, unknown> | null): RefreshProbeResult | null => {
      if (
        !value
        || typeof value.online !== 'boolean'
        || !(typeof value.tools_count === 'number' || value.tools_count === null)
        || !(typeof value.response_time_ms === 'number' || value.response_time_ms === null)
        || typeof value.inferred_type !== 'string'
        || typeof value.type_promoted !== 'boolean'
        || typeof value.oauth_required !== 'boolean'
        || typeof value.checked_at !== 'string'
      ) {
        return null;
      }
      return value as unknown as RefreshProbeResult;
    };

    let resolvedAuth: SdkAuth | undefined;
    let complianceAuth: SdkAuth | undefined;
    if (!persistedRefreshRun) {
      if (request.owner_org_id) {
        await authorization.checkpoint();
        const auth = await resolveUserAgentAuth(
          agentContextDb,
          request.owner_org_id,
          agentUrl,
          logger,
          authorization.checkpoint,
        );
        await authorization.checkpoint();
        resolvedAuth = await adaptAuthForSdk(auth, { tokenEndpointLabel: `refresh:${agentUrl}` });
      }
      complianceAuth = resolvedAuth;
      if (!complianceAuth && !request.owner_org_id) {
        await authorization.checkpoint();
        const ownerAuth = await complianceDb.resolveOwnerAuth(agentUrl, authorization.checkpoint);
        if (ownerAuth) {
          await authorization.checkpoint();
          complianceAuth = await adaptAuthForSdk(ownerAuth, {
            tokenEndpointLabel: `admin-refresh:${agentUrl}`,
          });
        }
      }
    }

    let probeResult = probeCheckpoint(request.probe_result_json);
    if (!probeResult && persistedRefreshRun) {
      // Migration-era fallback only: every new refresh saves the probe before
      // compliance. Never make another outbound call after canonical evidence
      // has committed, because a transient probe failure must not hide its run.
      const [healthByUrl, capabilitiesByUrl] = await Promise.all([
        agentSnapshotDb.bulkGetHealth([agentUrl]),
        agentSnapshotDb.bulkGetCapabilities([agentUrl]),
      ]);
      const health = healthByUrl.get(agentUrl);
      const capabilities = capabilitiesByUrl.get(agentUrl);
      probeResult = {
        online: health?.online ?? true,
        tools_count: health?.tools_count ?? capabilities?.discovered_tools_json.length ?? null,
        response_time_ms: health?.response_time_ms ?? null,
        inferred_type: capabilities?.inferred_type ?? 'unknown',
        type_promoted: false,
        oauth_required: capabilities?.oauth_required ?? false,
        checked_at: health?.checked_at.toISOString()
          ?? request.started_at?.toISOString()
          ?? request.created_at.toISOString(),
        ...(health?.error ? { error: 'Agent health check failed' } : {}),
      };
    }
    if (!probeResult) {
      try {
        await authorization.checkpoint();
        probeResult = safeProbeResult(await crawler.refreshSingleAgent(agentUrl, {
          auth: complianceAuth,
          authorization,
          ...(request.owner_org_id ? { ownerOrgId: request.owner_org_id } : {}),
        }));
        await authorization.checkpoint();
        const probeRecorded = await complianceRefreshQueue.recordProbeResult(
          request.id,
          request.lease_token,
          probeResult,
          !!complianceAuth,
        );
        if (!probeRecorded) throw refreshFailure('lease_lost', 'Refresh lease expired');
      } catch (error) {
        if (isComplianceRefreshAccessFailure(error)) {
          throw error;
        }
        const message = error instanceof Error ? error.message : 'Probe failed';
        throw refreshFailure(
          /Monitoring paused/i.test(message) ? 'monitoring_paused' : 'probe_failed',
          message,
        );
      }
    }

    let complianceSummary: {
      ran: boolean;
      requested_compliance_target?: string;
      adcp_version?: string;
      badge_eligible?: boolean;
      badge_eligible_adcp_versions?: string[];
      overall_status?: string;
      not_graded_reason?: NotGradedReason;
      completeness?: string;
      is_authoritative?: boolean;
      provenance?: unknown;
      storyboards_passing?: number;
      storyboards_total?: number;
      run_id?: string;
      test_session_id?: string;
      observations_count?: number;
      notices_count?: number;
      error?: string;
    } = { ran: false, test_session_id: request.test_session_id };

    if (persistedRefreshRun) {
      const { run, storyboardStatuses } = persistedRefreshRun;
      complianceSummary = {
        ran: true,
        run_id: run.id,
        test_session_id: request.test_session_id,
        requested_compliance_target: run.requested_compliance_target ?? undefined,
        adcp_version: run.adcp_version ?? undefined,
        ...refreshRunVerdict(run),
        completeness: run.completeness,
        is_authoritative: isAuthoritativeComplianceRun(run),
        provenance: run.provenance_json ?? null,
        storyboards_passing: storyboardStatuses.filter(status => status.status === 'passing').length,
        storyboards_total: storyboardStatuses.length,
        observations_count: Array.isArray(run.observations_json) ? run.observations_json.length : 0,
        notices_count: Array.isArray(run.notices_json) ? run.notices_json.length : 0,
      };
      const profile = run.agent_profile_json ?? {};
      const supportedVersions = Array.isArray(profile.adcp_supported_versions)
        ? profile.adcp_supported_versions.filter((version: unknown): version is string => typeof version === 'string')
        : [];
      let badgeVersions: readonly string[] = [];
      if (run.requested_compliance_target) {
        try {
          // The saved run is the only evidence here, so a 3.0-only grade is
          // recognised from the provenance the live path recorded with it.
          badgeVersions = badgeEligibleVersionsForGradedTarget(
            hostedComplianceTarget(run.requested_compliance_target),
            supportedVersions,
            { adcp3_0Only: run.provenance_json?.adcp3_0_only === true },
          );
        } catch {
          badgeVersions = [];
        }
      }
      complianceSummary = {
        ...complianceSummary,
        ...badgeEligibilityMetadata(isAuthoritativeComplianceRun(run) ? badgeVersions : []),
      };
      await authorization.checkpoint();
      if (isAuthoritativeComplianceRun(run)) {
        if (
          Array.isArray(profile.specialisms)
          && profile.specialisms.length > 0
          && storyboardStatuses.length > 0
          && badgeVersions.length > 0
        ) {
          await runBadgeFanOut({
            complianceDb,
            agentUrl,
            declaredSpecialisms: profile.specialisms,
            runId: run.id,
            adcpVersions: badgeVersions,
            supportedVersions,
            throwOnFailure: true,
            sourceRun: run,
          });
        } else {
          await revokeUnsupportedPublicBadges({
            complianceDb,
            agentUrl,
            supportedVersions,
            sourceRunId: run.id,
          });
        }
      }
      await authorization.checkpoint();
    } else if (!probeResult.error && !probeResult.oauth_required) {
      const complianceStart = Date.now();
      try {
        const testSessionId = request.test_session_id;
        // Rotate the storyboard starting point so repeated, budget-limited
        // refreshes cover different tracks, matching the heartbeat path.
        const storyboardStartOffset = await complianceDb.countComplianceRuns(agentUrl);
        const seededSupportedVersions = await complianceDb.getLastKnownSupportedVersions(agentUrl);
        await authorization.checkpoint();
        const deadlineSignal = AbortSignal.timeout(
          HOSTED_EXTENDED_COMPLIANCE_TIMEOUT_MS + HOSTED_COMPLIANCE_OVERRUN_MS,
        );
        const { runTargetSelection, complyResult } = await runWithComplianceRefreshAuthorizationWatchdog(
          authorization.checkpoint,
          async signal => {
            const complyOptions = {
              test_session_id: testSessionId,
              timeout_ms: HOSTED_EXTENDED_COMPLIANCE_TIMEOUT_MS,
              signal,
              userAgent: AAO_UA_COMPLIANCE,
              storyboard_start_offset: storyboardStartOffset,
              ...(complianceAuth && { auth: complianceAuth }),
            };
            const runTargetSelection = await selectComplianceTargetForAgentSelection(
              agentUrl,
              complyOptions,
              complianceTarget,
              'canonical',
              seededSupportedVersions,
            );
            if (!hasTrustworthyComplianceTarget(runTargetSelection)) {
              throw new Error(UNRESOLVED_COMPLIANCE_TARGET_MESSAGE);
            }
            await authorization.checkpoint();
            const complyResult = await comply(agentUrl, complyOptions, runTargetSelection.target);
            return { runTargetSelection, complyResult };
          },
          deadlineSignal,
        );
        if (!selectedComplianceTargetMatchesObservedProfile(runTargetSelection, complyResult.agent_profile)) {
          throw new Error(UNRESOLVED_COMPLIANCE_TARGET_MESSAGE);
        }
        const runBadgeEligibleVersions = [
          ...badgeEligibleVersionsForTargetSelection(runTargetSelection, complyResult.agent_profile),
        ];
        logOutboundRequest({
          agent_url: agentUrl,
          request_type: 'compliance',
          user_agent: AAO_UA_COMPLIANCE,
          response_time_ms: Date.now() - complianceStart,
          success: true,
        });
        // A run the SDK marks auth_required because the agent refused every
        // protected call made without a credential (not_graded_reason
        // needs_credentials) still ran: record it and publish it as not
        // graded, like the older-SDK shape. Only a discovery refusal is the
        // "needs OAuth" outcome.
        const sdkNeedsCredentials = complyResult.overall_status === 'auth_required' &&
          isAuthRefusedAnonymousRun(complyResult, { credentialed: complianceAuth !== undefined });
        if ((complyResult.overall_status === 'auth_required' && !sdkNeedsCredentials) ||
          isOAuthOwnerReauthorizationError(complyResult.agent_profile?.capabilities_probe_error)) {
          complianceSummary = {
            ran: false,
            test_session_id: request.test_session_id,
            error: 'Agent requires OAuth authorization',
          };
        } else {
          const metadata = await complianceDb.getRegistryMetadata(agentUrl);
          const dbInput = withStoryboardSkipDetails(complianceResultToDbInput(
            complyResult,
            agentUrl,
            metadata?.lifecycle_stage || 'production',
            request.triggered_by,
            undefined,
            { credentialed: complianceAuth !== undefined },
          ), complyResult);
          dbInput.dry_run = false;
          dbInput.requested_compliance_target = runTargetSelection.target.requested;
          dbInput.adcp_version = complyResult.adcp_version ?? runTargetSelection.target.version;
          dbInput.triggered_org_id = request.owner_org_id;
          dbInput.refresh_operation_id = request.id;
          dbInput.refresh_operation_lease_token = request.lease_token;
          const adcp3_0OnlyGrade = recordAdcp3_0OnlyGradeProvenance(
            dbInput,
            runTargetSelection,
            complyResult.agent_profile,
          );
          if (isAuthoritativeComplianceRun(dbInput)) {
            dbInput.grading_profile_assessments = deriveVerificationProfileRoleAssessments({
              result: complyResult,
              lifecycleStage: metadata?.lifecycle_stage || 'production',
              requestedComplianceTarget: dbInput.requested_compliance_target,
              storyboardStatuses: dbInput.storyboard_statuses ?? [],
              adcp3_0OnlyGrade,
            });
          }
          lease.assertValid();
          await authorization.checkpoint();
          const { run, storyboardStatuses, replayedExisting } = await complianceDb.recordComplianceRun(dbInput);
          const passing = storyboardStatuses.filter(status => status.status === 'passing').length;
          complianceSummary = {
            ran: true,
            run_id: run.id,
            test_session_id: testSessionId,
            requested_compliance_target: run.requested_compliance_target ?? undefined,
            adcp_version: run.adcp_version ?? undefined,
            ...(replayedExisting ? {} : badgeEligibilityMetadata(isAuthoritativeComplianceRun(run) ? runBadgeEligibleVersions : [])),
            ...refreshRunVerdict(run),
            completeness: run.completeness,
            is_authoritative: isAuthoritativeComplianceRun(run),
            provenance: run.provenance_json ?? null,
            storyboards_passing: passing,
            storyboards_total: storyboardStatuses.length,
            observations_count: Array.isArray(run.observations_json) ? run.observations_json.length : 0,
            notices_count: Array.isArray(run.notices_json) ? run.notices_json.length : 0,
          };

          const declaredSpecialisms = run.agent_profile_json?.specialisms ?? [];
          if (!replayedExisting && isAuthoritativeComplianceRun(run)) {
            if (
              declaredSpecialisms.length > 0
              && storyboardStatuses.length > 0
              && runBadgeEligibleVersions.length > 0
            ) {
              try {
                await authorization.checkpoint();
                await runBadgeFanOut({
                  complianceDb,
                  agentUrl,
                  declaredSpecialisms,
                  runId: run.id,
                  adcpVersions: runBadgeEligibleVersions,
                  supportedVersions: complyResult.agent_profile?.adcp_supported_versions
                    ?? runTargetSelection.supportedVersions,
                  throwOnFailure: true,
                  sourceRun: run,
                });
              } catch (error) {
                if (isComplianceRefreshAccessFailure(error)) throw error;
                throw refreshFailure('badge_update_failed', 'Badge state could not be updated');
              }
            } else {
              try {
                await authorization.checkpoint();
                await revokeUnsupportedPublicBadges({
                  complianceDb,
                  agentUrl,
                  supportedVersions: complyResult.agent_profile?.adcp_supported_versions
                    ?? runTargetSelection.supportedVersions,
                  sourceRunId: run.id,
                });
              } catch (error) {
                if (isComplianceRefreshAccessFailure(error)) throw error;
                throw refreshFailure('badge_update_failed', 'Badge state could not be updated');
              }
            }
          }
        }
      } catch (error) {
        if (
          isComplianceRefreshAccessFailure(error)
          || (error && typeof error === 'object' && 'code' in error && error.code === 'badge_update_failed')
        ) {
          throw error;
        }
        const internalMessage = error instanceof Error ? error.message : 'Compliance run failed';
        const publicMessage = internalMessage === UNRESOLVED_COMPLIANCE_TARGET_MESSAGE
          ? UNRESOLVED_COMPLIANCE_TARGET_MESSAGE
          : 'Compliance run could not be completed';
        logOutboundRequest({
          agent_url: agentUrl,
          request_type: 'compliance',
          user_agent: AAO_UA_COMPLIANCE,
          response_time_ms: Date.now() - complianceStart,
          success: false,
          error_message: publicMessage,
        });
        logger.warn({ agentUrl, errorCode: 'compliance_failed' }, 'Compliance re-run failed during owner refresh');
        complianceSummary = {
          ran: false,
          test_session_id: request.test_session_id,
          error: publicMessage,
        };
      }
    }

    await authorization.checkpoint();
    return {
      online: probeResult.online,
      tools_count: probeResult.tools_count,
      response_time_ms: probeResult.response_time_ms,
      inferred_type: probeResult.inferred_type,
      type_promoted: probeResult.type_promoted,
      oauth_required: probeResult.oauth_required,
      checked_at: probeResult.checked_at,
      ...(probeResult.error ? { error: probeResult.error } : {}),
      compliance: {
        ...complianceSummary,
        auth_available: persistedRefreshRun
          ? request.auth_available ?? false
          : !!complianceAuth,
      },
    };
  }

  const complianceRefreshQueue = new ComplianceRefreshQueue(
    executeComplianceRefresh,
    undefined,
    undefined,
    config.refreshQueueIntervalMs,
  );

  router.post("/registry/agents/:encodedUrl/refresh", ...complianceWriteMiddleware, capabilityProbeRateLimiter, async (req, res) => {
    const principal = captureRegistryPrincipal(req);
    const responseDeadline = Date.now() + legacyRefreshWaitMs;
    // Which admission step was running when something threw. Every failure
    // below logs it, so a 503 can be traced to the step that caused it.
    let stage: RefreshAdmissionStage = 'validate';
    let agentUrlForLog: string | undefined;
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
      agentUrlForLog = agentUrl;
      if (!principal.user && !principal.staticAdmin) {
        return res.status(401).json({ error: "Authentication required" });
      }

      if (principal.staticAdmin) {
        return res.status(403).json({
          error: 'Queued refresh requires an authenticated user credential',
          code: 'authorization_provenance_missing',
        });
      }

      const orgSelection = parseRequestedOrganizationId(req.body?.organization_id);
      if (!orgSelection.ok) {
        return res.status(400).json({ error: "organization_id must be a non-empty organization ID" });
      }
      if (!principal.user) {
        return res.status(401).json({ error: "Authentication required" });
      }
      stage = 'resolve_owner';
      const ownerOrgId = await resolveRefreshOwnerOrg(
        principal.user,
        agentUrl,
        orgSelection.organizationId,
      );

      const credentialId = principal.user.id;
      const context = {
        agent_url: agentUrl,
        owner_org_id: ownerOrgId,
        requester_type: 'user' as const,
        requested_by_user_id: credentialId,
        requested_by_auth_workos_user_id: credentialId,
        triggered_by: ownerOrgId ? 'owner_test' as const : 'manual' as const,
      };
      stage = 'capture_authorization';
      const authorizationFingerprint = await captureComplianceRefreshAuthorization(context);
      try {
        const operationId = randomUUID();
        stage = 'enqueue';
        const { request, coalesced } = await complianceRefreshQueue.enqueue({
          id: operationId,
          agentUrl,
          ownerOrgId,
          requesterType: 'user',
          requestedByUserId: credentialId,
          requestedByAuthWorkosUserId: credentialId,
          authorizationFingerprint,
          triggeredBy: ownerOrgId ? 'owner_test' : 'manual',
          agentWindowMs: REFRESH_AGENT_RATE_LIMIT_MS,
          requesterWindowMs: REFRESH_USER_WINDOW_MS,
          requesterLimit: REFRESH_USER_LIMIT,
        });
        stage = 'respond';
        logger.info(
          {
            workos_user_id: credentialId,
            owner_org_id: ownerOrgId,
            agent_url: agentUrl,
            refresh_operation_id: request.id,
            coalesced,
          },
          'Authenticated compliance refresh accepted',
        );
        const statusUrl = `/api/registry/agents/${encodeURIComponent(agentUrl)}/refreshes/${request.id}`;
        res.setHeader('Location', statusUrl);
        res.setHeader('Cache-Control', 'private, no-store');
        if (coalesced && request.status === 'succeeded' && request.result_json) {
          return res.status(200).json({
            ...request.result_json,
            refresh_operation_id: request.id,
            test_session_id: request.test_session_id,
            status_url: statusUrl,
            coalesced: true,
          });
        }
        if (coalesced && request.status === 'failed') {
          const failure = publicRefreshFailure(request.last_error_code);
          const status = refreshFailureStatus(failure.code);
          if (status === 503) res.setHeader('Retry-After', '5');
          return res.status(status).json({
            error: failure.message,
            code: failure.code,
          });
        }
        if (!prefersAsync(req) && !coalesced) {
          let terminal: Awaited<ReturnType<typeof waitForRefreshTerminal>> = null;
          try {
            terminal = await waitForRefreshTerminal(request.id, responseDeadline);
          } catch {
            logger.warn(
              { operationId: request.id },
              'Refresh wait failed after durable admission; returning the polling handle',
            );
          }
          if (terminal?.status === 'succeeded' && terminal.result_json) {
            return res.status(200).json(terminal.result_json);
          }
          if (terminal?.status === 'failed') {
            const failure = publicRefreshFailure(terminal.last_error_code);
            const status = refreshFailureStatus(failure.code);
            if (status === 503) res.setHeader('Retry-After', '5');
            return res.status(status).json({ error: failure.message, code: failure.code });
          }
        } else if (prefersAsync(req)) {
          res.setHeader('Preference-Applied', 'respond-async');
        }
        res.setHeader('Retry-After', '5');
        return res.status(202).json({
          refresh_operation_id: request.id,
          test_session_id: request.test_session_id,
          status: request.status,
          coalesced,
          status_url: statusUrl,
          requested_at: request.created_at.toISOString(),
        });
      } catch (error) {
        if (error instanceof ComplianceRefreshRateLimitError) {
          res.setHeader('Retry-After', String(error.retryAfterSeconds));
          return res.status(429).json({
            error: error.scope === 'agent'
              ? 'Rate limit exceeded for this agent'
              : 'Hourly refresh limit exceeded',
            retry_after: error.retryAfterSeconds,
          });
        }
        if (error instanceof ComplianceRefreshInProgressError) {
          res.setHeader('Retry-After', String(error.retryAfterSeconds));
          return res.status(409).json({
            error: 'A refresh is already in progress for this agent',
            code: 'refresh_in_progress',
            retry_after: error.retryAfterSeconds,
          });
        }
        if (error instanceof ComplianceRefreshQueueCapacityError) {
          res.setHeader('Retry-After', '60');
          return res.status(503).json({
            error: 'Compliance refresh queue is temporarily at capacity',
            code: 'refresh_queue_at_capacity',
            retry_after: 60,
          });
        }
        throw error;
      }
    } catch (error) {
      if (respondToAdminAuthorizationError(error, res)) return;
      // The id ties what the requester sees to this log line, so an
      // escalation quoting it can be matched to the underlying error.
      const diagnosticId = randomUUID();
      const diagnostics = {
        ...refreshAdmissionErrorDetails(error),
        stage,
        diagnostic_id: diagnosticId,
        agent_url: agentUrlForLog,
        workos_user_id: principal.user?.id,
      };
      if (isComplianceRefreshAccessFailure(error) && error.code !== 'lease_lost') {
        const failure = publicRefreshFailure(error.code);
        const status = refreshFailureStatus(error.code);
        logger.warn(diagnostics, 'Agent refresh admission was refused');
        if (status === 503) res.setHeader('Retry-After', '5');
        return res.status(status).json({ error: failure.message, code: failure.code, diagnostic_id: diagnosticId });
      }
      logger.error({ err: error, ...diagnostics }, "Failed to enqueue agent refresh");
      res.setHeader('Retry-After', '5');
      res.status(503).json({
        error: "Compliance refresh queue is temporarily unavailable",
        code: "refresh_queue_unavailable",
        retry_after: 5,
        diagnostic_id: diagnosticId,
      });
    }
  });

  router.get(
    "/registry/agents/:encodedUrl/refreshes/:operationId",
    ...complianceWriteMiddleware,
    agentReadRateLimiter,
    async (req, res) => {
      const principal = captureRegistryPrincipal(req);
      try {
        const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
        if (!validateAgentUrlParam(rawAgentUrl)) {
          return res.status(400).json({ error: "Invalid agent URL" });
        }
        const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
        if (!isUuid(req.params.operationId)) {
          return res.status(400).json({ error: "Invalid refresh operation ID" });
        }
        if (!principal.user && !principal.staticAdmin) {
          return res.status(401).json({ error: "Authentication required" });
        }

        const operation = await complianceRefreshQueue.getById(req.params.operationId);
        if (!operation || operation.agent_url !== agentUrl) {
          return res.status(404).json({ error: "Refresh operation not found" });
        }
        const ownsCredentialContext = !!operation.owner_org_id && !!principal.user
          && await isRefreshOwner(principal.user, operation.owner_org_id, agentUrl);
        const canRead = principal.staticAdmin
          || ownsCredentialContext
          || (!!principal.user && await isRefreshAdmin(principal.user));
        if (!canRead) {
          return res.status(404).json({ error: "Refresh operation not found" });
        }

        res.setHeader('Cache-Control', 'private, no-store');
        if (operation.status === 'queued' || operation.status === 'running') {
          res.setHeader('Retry-After', '5');
        }
        const failure = operation.status === 'failed'
          ? publicRefreshFailure(operation.last_error_code)
          : null;
        return res.json({
          refresh_operation_id: operation.id,
          test_session_id: operation.test_session_id,
          agent_url: operation.agent_url,
          status: operation.status,
          attempts: operation.attempts,
          requested_at: operation.created_at.toISOString(),
          started_at: operation.started_at?.toISOString() ?? null,
          completed_at: operation.completed_at?.toISOString() ?? null,
          result: operation.status === 'succeeded' ? operation.result_json : null,
          error: failure,
        });
      } catch (error) {
        if (respondToAdminAuthorizationError(error, res)) return;
        if (error instanceof ComplianceRefreshAuthorizationError) {
          const failure = publicRefreshFailure(error.code);
          const status = refreshFailureStatus(error.code);
          if (status === 503) res.setHeader('Retry-After', '5');
          return res.status(status).json({ error: failure.message, code: failure.code });
        }
        logger.error({ err: error, path: req.path }, "Failed to read agent refresh operation");
        res.setHeader('Retry-After', '5');
        return res.status(503).json({
          error: "Refresh status is temporarily unavailable",
          code: "refresh_status_unavailable",
          retry_after: 5,
        });
      }
    },
  );

  // ── Per-step compliance diagnostics (owner/static-admin, adcp#4738) ─
  //
  // Returns the exact request/response payloads the runner captured for
  // failing storyboard steps on a single compliance run. Lets owners diff
  // what the runner sent against their own probes without re-running.
  // Owner-only, with static-admin debug read, because payloads echo
  // seller-side account/brand identifiers and may contain sensitive
  // descriptive fields.
  router.get(
    "/registry/agents/:encodedUrl/compliance/diagnostics",
    ...complianceWriteMiddleware,
    async (req, res) => {
      try {
        const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
        if (!validateAgentUrlParam(rawAgentUrl)) {
          return res.status(400).json({ error: "Invalid agent URL" });
        }
        // Identity-keyed route: key the requested URL so either spelling of a folded
        // agent resolves to the same row, and the response echoes the
        // canonical form (#7830). Authorization routes stay spec-exact.
        const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
        if (!req.user) {
          return res.status(401).json({ error: "Authentication required" });
        }
        const ownerOrgId = await resolveComplianceReadScope(req, agentUrl);
        if (ownerOrgId === undefined) {
          return res.status(403).json({ error: "You do not have permission to view this agent" });
        }

        const runIdRaw = typeof req.query.run_id === "string" ? req.query.run_id : undefined;
        if (runIdRaw !== undefined && !isUuid(runIdRaw)) {
          return res.status(400).json({ error: "Invalid run_id (expected UUID)" });
        }

        let limit: number | undefined;
        if (typeof req.query.limit === "string") {
          const parsed = Number(req.query.limit);
          if (!Number.isFinite(parsed) || parsed <= 0) {
            return res.status(400).json({ error: "Invalid limit (expected positive integer)" });
          }
          limit = Math.min(Math.floor(parsed), 1000);
        }

        const run = ownerOrgId === null
          ? await complianceDb.getComplianceRun(agentUrl, runIdRaw)
          : await complianceDb.getComplianceRunForOrg(agentUrl, ownerOrgId, runIdRaw);
        if (runIdRaw && !run) return res.status(404).json({ error: "Compliance run not found" });
        const rows = run ? await complianceDb.getStepDiagnostics(agentUrl, { runId: run.id, limit }) : [];

        res.json({
          agent_url: agentUrl,
          run_id: run?.id ?? null,
          completeness: run?.completeness ?? null,
          is_authoritative: run?.is_authoritative ?? false,
          provenance: run?.provenance_json ?? null,
          storyboard_statuses: run?.storyboard_statuses_json ?? [],
          observations: redactForDiagnostics(run?.observations_json ?? []),
          diagnostics_visibility: 'owner_or_operator',
          diagnostics_note: 'Credentials are redacted. Missing wire fields were not captured by the SDK; an absent agent build version is unknown.',
          count: rows.length,
          diagnostics: rows,
        });
      } catch (error) {
        logger.error({ err: error, path: req.path }, "Failed to get compliance diagnostics");
        res.status(500).json({ error: "Failed to get compliance diagnostics" });
      }
    },
  );

  router.get("/registry/agents/:encodedUrl/monitoring/requests", ...complianceWriteMiddleware, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      // Identity-keyed route: key the requested URL so either spelling of a folded
      // agent resolves to the same row, and the response echoes the
      // canonical form (#7830). Authorization routes stay spec-exact.
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
      if (!req.user) {
        return res.status(401).json({ error: "Authentication required" });
      }
      const canView = await canViewAgentDebugData(req, agentUrl);
      if (!canView) {
        return res.status(403).json({ error: "You do not have permission to view this agent" });
      }

      const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
      const since = typeof req.query.since === "string" ? req.query.since : undefined;

      const [requests, total] = await Promise.all([
        getRequestLog(agentUrl, { limit, since }),
        getRequestCount(agentUrl),
      ]);

      res.json({ agent_url: agentUrl, requests, count: requests.length, total });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to get monitoring requests");
      res.status(500).json({ error: "Failed to get monitoring requests" });
    }
  });

  router.get("/registry/agents/:encodedUrl/auth-status", ...complianceWriteMiddleware, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;

      if (!req.user) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const noAuthResponse = {
        has_auth: false,
        agent_context_id: null,
        auth_type: null,
        has_oauth_token: false,
        has_valid_oauth: false,
        oauth_token_expires_at: null,
        has_oauth_client_credentials: false,
      };

      const orgSelection = parseRequestedOrganizationQuery(req.query);
      if (!orgSelection.ok) {
        return res.status(400).json({ error: "org must be a non-empty organization ID" });
      }
      const requestedOrgId = orgSelection.organizationId;
      const orgId = await resolveOwnerOrgForUser(req.user.id, agentUrl, requestedOrgId);
      if (!orgId) {
        return res.json(noAuthResponse);
      }
      const context = await agentContextDb.getByOrgAndUrl(orgId, agentUrl);

      if (!context) {
        return res.json(noAuthResponse);
      }

      const hasValidOAuth = agentContextDb.hasValidOAuthTokens(context);
      const hasCC = context.has_oauth_client_credentials;

      res.json({
        has_auth: context.has_auth_token || hasValidOAuth || hasCC,
        agent_context_id: context.id,
        auth_type: context.has_auth_token
          ? context.auth_type
          : hasValidOAuth
            ? "oauth"
            : hasCC
              ? "oauth_client_credentials"
              : null,
        has_oauth_token: context.has_oauth_token,
        has_valid_oauth: hasValidOAuth,
        oauth_token_expires_at: context.oauth_token_expires_at?.toISOString() || null,
        has_oauth_client_credentials: hasCC,
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to get agent auth status");
      res.status(500).json({ error: "Failed to get agent auth status" });
    }
  });

  router.put("/registry/agents/:encodedUrl/connect", brandCreationRateLimiter, ...complianceWriteMiddleware, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;

      if (!req.user) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const { auth_token, auth_type } = req.body;

      if (auth_token && typeof auth_token !== "string") {
        return res.status(400).json({ error: "auth_token must be a string" });
      }
      if (auth_token && auth_token.length > 4096) {
        return res.status(400).json({ error: "auth_token exceeds maximum length" });
      }
      if (auth_token) {
        const tokenErr = validateAuthTokenChars(auth_token);
        if (tokenErr) {
          return res.status(400).json({ error: tokenErr });
        }
      }

      const validAuthTypes = ["bearer", "basic"];
      if (auth_token && auth_type && !validAuthTypes.includes(auth_type)) {
        return res.status(400).json({ error: `Invalid auth_type. Valid types: ${validAuthTypes.join(", ")}` });
      }
      const resolvedAuthType = validAuthTypes.includes(auth_type) ? auth_type : "bearer";
      let authTokenToStore = auth_token;
      if (authTokenToStore && resolvedAuthType === "basic") {
        const normalized = normalizeBasicAuthForStorage(authTokenToStore);
        if (!normalized.ok) {
          return res.status(400).json({
            error: 'Basic auth_token must be "username:password" with a non-empty username; the password may be empty. The base64-encoded form is also accepted.',
          });
        }
        authTokenToStore = normalized.stored;
      }

      const orgSelection = parseRequestedOrganizationId(req.body?.organization_id);
      if (!orgSelection.ok) {
        return res.status(400).json({ error: "organization_id must be a non-empty organization ID" });
      }
      const requestedOrgId = orgSelection.organizationId;
      const orgId = await resolveOwnerOrgForUser(req.user.id, agentUrl, requestedOrgId);
      if (!orgId) {
        return res.status(403).json({ error: "You do not have permission to modify this agent" });
      }

      // Get or create agent context
      let context = await agentContextDb.getByOrgAndUrl(orgId, agentUrl);
      if (!context) {
        context = await agentContextDb.create({
          organization_id: orgId,
          agent_url: agentUrl,
          created_by: req.user.id,
        });
      }

      // Save auth token if provided
      if (authTokenToStore) {
        await agentContextDb.saveAuthToken(context.id, authTokenToStore, resolvedAuthType);
      }

      // Re-probe with the freshly-saved credentials so the stored `oauth_required`
      // flag reflects the new auth state immediately. Without this, the warning
      // surfaced from the last (unauthenticated) crawl persists until the next
      // periodic heartbeat — which itself probes unauthenticated and therefore
      // can never clear the flag. Mirrors the auth resolution in /refresh.
      // Refresh failure does NOT fail /connect: the credentials are saved
      // correctly either way, and a follow-up manual refresh can recover.
      let refreshed: Awaited<ReturnType<typeof crawler.refreshSingleAgent>> | null = null;
      if (authTokenToStore) {
        try {
          const auth = await resolveUserAgentAuth(agentContextDb, orgId, agentUrl, logger);
          const resolvedAuth = await adaptAuthForSdk(auth, { tokenEndpointLabel: `connect:${agentUrl}` });
          refreshed = await crawler.refreshSingleAgent(agentUrl, { auth: resolvedAuth, ownerOrgId: orgId });
        } catch (refreshErr) {
          logger.warn(
            { err: refreshErr, agentUrl },
            'Post-connect refresh failed; credentials saved but compliance flag may remain stale until next manual refresh',
          );
        }
      }

      res.json({
        connected: true,
        has_auth: !!authTokenToStore || context.has_auth_token,
        agent_context_id: context.id,
        ...(refreshed ? { refresh: refreshed } : {}),
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to connect agent");
      res.status(500).json({ error: "Failed to connect agent" });
    }
  });

  /**
   * Save OAuth 2.0 client-credentials (RFC 6749 §4.4) for an agent. Parallel
   * to /connect but for the machine-to-machine flow. Stored encrypted at
   * rest; the SDK exchanges at `token_endpoint` before every call and
   * refreshes on 401. `client_secret` may be a `$ENV:VAR_NAME` reference —
   * the SDK resolves at exchange time, the server just stores the value as
   * written (encrypted uniformly either way).
   */
  router.put(
    "/registry/agents/:encodedUrl/oauth-client-credentials",
    brandCreationRateLimiter,
    ...complianceWriteMiddleware,
    async (req, res) => {
      try {
        const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
        if (!validateAgentUrlParam(rawAgentUrl)) {
          return res.status(400).json({ error: "Invalid agent URL" });
        }
        const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
        if (!req.user) {
          return res.status(401).json({ error: "Authentication required" });
        }

        const parsed = parseOAuthClientCredentialsInput(req.body, {
          validateTokenEndpoint: validateExternalUrl,
        });
        if (!parsed.ok) {
          return res.status(400).json({ error: parsed.error, code: parsed.code, field: parsed.field });
        }

        const orgSelection = parseRequestedOrganizationId(req.body?.organization_id);
        if (!orgSelection.ok) {
          return res.status(400).json({ error: "organization_id must be a non-empty organization ID" });
        }
        const requestedOrgId = orgSelection.organizationId;
        const orgId = await resolveOwnerOrgForUser(req.user.id, agentUrl, requestedOrgId);
        if (!orgId) {
          return res.status(403).json({ error: "You do not have permission to modify this agent" });
        }

        let context = await agentContextDb.getByOrgAndUrl(orgId, agentUrl);
        if (!context) {
          context = await agentContextDb.create({
            organization_id: orgId,
            agent_url: agentUrl,
            created_by: req.user.id,
          });
        }

        await agentContextDb.saveOAuthClientCredentials(context.id, parsed.creds);

        // Re-probe with the freshly-saved credentials so the stored
        // `oauth_required` flag reflects the new auth state immediately.
        // Same rationale and best-effort semantics as /connect — see
        // the comment there.
        let refreshed: Awaited<ReturnType<typeof crawler.refreshSingleAgent>> | null = null;
        try {
          const auth = await resolveUserAgentAuth(agentContextDb, orgId, agentUrl, logger);
          const resolvedAuth = await adaptAuthForSdk(auth, { tokenEndpointLabel: `connect-cc:${agentUrl}` });
          refreshed = await crawler.refreshSingleAgent(agentUrl, { auth: resolvedAuth, ownerOrgId: orgId });
        } catch (refreshErr) {
          logger.warn(
            { err: refreshErr, agentUrl },
            'Post-connect-cc refresh failed; credentials saved but compliance flag may remain stale until next manual refresh',
          );
        }

        res.json({
          connected: true,
          has_auth: true,
          agent_context_id: context.id,
          auth_type: "oauth_client_credentials",
          ...(refreshed ? { refresh: refreshed } : {}),
        });
      } catch (error) {
        logger.error({ err: error, path: req.path }, "Failed to save oauth client credentials");
        res.status(500).json({ error: "Failed to save OAuth client credentials" });
      }
    },
  );

  router.delete("/registry/agents/:encodedUrl/connect", ...complianceWriteMiddleware, async (req, res) => {
    try {
      const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      if (!validateAgentUrlParam(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
      if (!req.user) {
        return res.status(401).json({ error: "Authentication required" });
      }
      const orgSelection = parseRequestedOrganizationQuery(req.query);
      if (!orgSelection.ok) {
        return res.status(400).json({ error: "org must be a non-empty organization ID" });
      }
      const orgId = await resolveOwnerOrgForUser(req.user.id, agentUrl, orgSelection.organizationId);
      if (!orgId) {
        return res.status(403).json({ error: "You do not have permission to modify this agent" });
      }
      const context = await agentContextDb.getByOrgAndUrl(orgId, agentUrl);
      if (context) await agentContextDb.removeAuthToken(context.id);
      return res.status(204).end();
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Failed to clear agent auth token");
      return res.status(500).json({ error: "Failed to clear agent auth token" });
    }
  });

  /**
   * Dry-run the saved client-credentials config by exchanging at the token
   * endpoint and discarding the result. Converts the dashboard's "save and
   * pray and wait for the next heartbeat" flow into "save and verify in
   * under 2s" — see #2809. Returns `{ok: true, latency_ms}` on a successful
   * exchange, or `{ok: false, error: {kind, message, ...}}` mapping the
   * SDK's ClientCredentialsExchangeError kinds (oauth / malformed / network).
   */
  router.post(
    "/registry/agents/:encodedUrl/oauth-client-credentials/test",
    brandCreationRateLimiter,
    ...complianceWriteMiddleware,
    async (req, res) => {
      try {
        const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
        if (!validateAgentUrlParam(rawAgentUrl)) {
          return res.status(400).json({ error: "Invalid agent URL" });
        }
        const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;
        if (!req.user) {
          return res.status(401).json({ error: "Authentication required" });
        }

        const orgSelection = parseRequestedOrganizationId(req.body?.organization_id);
        if (!orgSelection.ok) {
          return res.status(400).json({ error: "organization_id must be a non-empty organization ID" });
        }
        const requestedOrgId = orgSelection.organizationId;
        const orgId = await resolveOwnerOrgForUser(req.user.id, agentUrl, requestedOrgId);
        if (!orgId) {
          return res.status(403).json({ error: "You do not have permission to test this agent" });
        }

        const creds = await agentContextDb.getOAuthClientCredentialsByOrgAndUrl(orgId, agentUrl);
        if (!creds) {
          return res.status(404).json({ error: "No client-credentials config saved for this agent. Save credentials first, then test." });
        }

        const start = Date.now();
        try {
          await exchangeClientCredentials(creds, { fetch: sdkSafeFetch });
          return res.json({ ok: true, latency_ms: Date.now() - start });
        } catch (err) {
          if (err instanceof ClientCredentialsExchangeError) {
            const body: Record<string, unknown> = {
              ok: false,
              error: {
                kind: err.kind,
                message: err.message,
              },
              latency_ms: Date.now() - start,
            };
            const errorRec = body.error as Record<string, unknown>;
            if (err.oauthError) errorRec.oauth_error = err.oauthError;
            if (err.oauthErrorDescription) errorRec.oauth_error_description = err.oauthErrorDescription;
            if (err.httpStatus) errorRec.http_status = err.httpStatus;
            return res.json(body);
          }
          throw err;
        }
      } catch (error) {
        logger.error({ err: error, path: req.path }, "Failed to test oauth client credentials");
        res.status(500).json({ error: "Failed to test OAuth client credentials" });
      }
    },
  );

  // ── Storyboards ────────────────────────────────────────────────

  router.get("/storyboards", async (req, res) => {
    try {
      const category = typeof req.query.category === "string" ? req.query.category : undefined;
      const runTarget = targetFromRequestValue(req.query.compliance_target);
      const results = runTarget === complianceTarget
        ? listStoryboards(category)
        : summarizeStoryboardsForTarget(runTarget, category);
      res.json({
        requested_compliance_target: runTarget.requested,
        adcp_version: runTarget.version,
        storyboards: results,
        count: results.length,
      });
    } catch (error) {
      if (sendComplianceTargetRejection(res, error)) return;
      logger.error({ err: error, path: req.path }, "Failed to list storyboards");
      res.status(500).json({ error: "Failed to list storyboards" });
    }
  });

  router.get("/storyboards/:id", async (req, res) => {
    try {
      const runTarget = targetFromRequestValue(req.query.compliance_target);
      const storyboardOptions = runTarget === complianceTarget
        ? complianceOptions
        : hostedComplianceOptions(runTarget);
      const storyboard = runTarget === complianceTarget
        ? getStoryboard(req.params.id)
        : getCachedComplianceStoryboardById(req.params.id, storyboardOptions);
      if (!storyboard) {
        return res.status(404).json({ error: "Storyboard not found" });
      }

      const testKit = getTestKitForStoryboard(req.params.id, storyboardOptions);
      res.json({
        requested_compliance_target: runTarget.requested,
        adcp_version: runTarget.version,
        storyboard,
        test_kit: testKit || null,
      });
    } catch (error) {
      if (sendComplianceTargetRejection(res, error)) return;
      logger.error({ err: error, path: req.path }, "Failed to get storyboard");
      res.status(500).json({ error: "Failed to get storyboard" });
    }
  });

  router.get("/registry/agents/:encodedUrl/applicable-storyboards", ...complianceWriteMiddleware, capabilityProbeRateLimiter, async (req, res) => {
    const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
    if (!validateAgentUrlParam(rawAgentUrl)) {
      return res.status(400).json({ error: "Invalid agent URL" });
    }
    const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;

    if (!req.user) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const orgSelection = parseRequestedOrganizationQuery(req.query);
    if (!orgSelection.ok) {
      return res.status(400).json({ error: "org must be a non-empty organization ID" });
    }
    const requestedOrgId = orgSelection.organizationId;
    const orgId = await resolveOwnerOrgForUser(req.user.id, agentUrl, requestedOrgId);
    if (!orgId) {
      return res.status(403).json({ error: "You do not have permission to test this agent" });
    }

    try {
      const auth = await resolveUserAgentAuth(agentContextDb, orgId, agentUrl, logger);
      const sdkAuth = await ownerSdkAuthOrChallenge(auth, orgId, agentUrl, req.user.id, res, `test-agent:${agentUrl}`);
      if (sdkAuth === null) return;
      const probeAuth = authForSdkDiscoveryProbe(sdkAuth);

      let profile;
      try {
        const caps = await testCapabilityDiscovery(
          agentUrl,
          hostedCapabilityDiscoveryOptions({ ...(probeAuth && { auth: probeAuth }) }),
        );
        profile = caps.profile;

        // The SDK swallows the agent's 401 into steps[0].error; surface it as
        // a structured challenge so the UI can route the user to the OAuth
        // flow instead of rendering a storyboard list they can't run.
        const probeStep = caps.steps?.[0];
        if (probeStep && !probeStep.passed && isOAuthRequiredErrorMessage(probeStep.error)) {
          const agentContextId = await ensureAgentContextId(orgId, agentUrl, req.user.id);
          return res.status(422).json({
            error: "This agent requires OAuth authorization. Connect via OAuth to run storyboards.",
            needs_oauth: true,
            oauth_fresh: isOAuthOwnerReauthorizationError(probeStep.error),
            ...(agentContextId && { agent_context_id: agentContextId }),
          });
        }
      } catch (connectErr) {
        if (!auth) {
          return res.status(422).json({
            error: "Agent requires authentication. Save an auth token first using the connect form.",
            needs_auth: true,
          });
        }
        throw connectErr;
      }

      const supportedProtocols = profile?.supported_protocols ?? [];
      const specialisms = profile?.specialisms ?? [];
      const runTarget = selectCanonicalHostedComplianceTargetForProfile(profile, complianceTarget);
      const runOptions = hostedComplianceOptions(runTarget);

      const caps = {
        supported_protocols: supportedProtocols,
        specialisms,
        major_versions: profile?.adcp_major_versions,
        supported_versions: profile?.adcp_supported_versions,
      };
      const specialismsNotApplicable = declaredSpecialismsNotApplicableForTarget(
        runTarget.version,
        specialisms,
      );
      let resolved: Awaited<ReturnType<typeof resolveHostedStoryboardsForCapabilities>> | undefined;
      let resolveErr: unknown;
      try {
        resolved = await resolveHostedStoryboardsForCapabilities(caps, runTarget);
      } catch (initialErr) {
        resolveErr = initialErr;
      }

      if (!resolved) {
        // Fail-closed: agent capabilities are malformed. Distinguish the two
        // concrete cases the resolver throws for — parent-protocol-missing vs
        // unknown-specialism — via the shared presenter so the response
        // envelope stays consistent. Consumers switch on `error_kind`.
        const capsError = classifyCapabilityResolutionError(resolveErr);
        let knownSpecialisms: string[] = [];
        try {
          knownSpecialisms = loadComplianceIndex(runOptions).specialisms.map(s => s.id).sort();
        } catch (indexErr) {
          logger.warn({ err: indexErr }, "Failed to load compliance index for 422 response");
        }

        if (capsError) {
          const presentation = presentCapabilityResolutionError(capsError);
          logger.warn(
            { agentUrl, ...presentation.logFields, supportedProtocols, specialisms },
            presentation.logMsg,
          );
          const legacyFlag =
            capsError.kind === 'specialism_parent_protocol_missing'
              ? { specialism_parent_protocol_missing: true }
              : capsError.kind === 'unknown_specialism'
                ? { unknown_specialism: true }
                : {};
          return res.status(422).json({
            error: presentation.headline,
            ...presentation.restBody,
            ...legacyFlag,
            declared_specialisms: specialisms,
            declared_protocols: supportedProtocols,
            known_specialisms: knownSpecialisms,
          });
        }

        logger.warn({ err: resolveErr, agentUrl, supportedProtocols, specialisms }, "Capability resolution failed with unclassified error");
        return res.status(422).json({
          error: "Agent capability resolution failed. The cache may be stale, or the agent's response is malformed.",
          declared_specialisms: specialisms,
          declared_protocols: supportedProtocols,
          known_specialisms: knownSpecialisms,
        });
      }

      // Drop empty bundles — upstream catalog occasionally ships stubs.
      const bundles = resolved.bundles
        .filter(b => b.storyboards.length > 0)
        .map(b => ({
          kind: b.ref.kind,
          id: b.ref.id,
          storyboards: b.storyboards.map(sb => ({
            id: sb.id,
            title: sb.title,
            summary: sb.summary,
            step_count: sb.phases.reduce((sum, p) => sum + p.steps.length, 0),
          })),
        }));

      const responseBody: Record<string, unknown> = {
        agent_url: agentUrl,
        agent_name: profile?.name || "Unknown",
        supported_protocols: supportedProtocols,
        specialisms,
        requested_compliance_target: runTarget.requested,
        adcp_version: runTarget.version,
        bundles,
        total_storyboards: bundles.reduce((n, b) => n + b.storyboards.length, 0),
        ...(specialismsNotApplicable.length > 0 && { specialisms_not_applicable: specialismsNotApplicable }),
      };
      if (profile?.capabilities_probe_error) {
        // Cap length + strip control chars. The string is agent-reported and
        // therefore untrusted — consumers should treat it as informational
        // only (documented on the OpenAPI description).
        responseBody.capabilities_probe_error = String(profile.capabilities_probe_error)
          .replace(/[\r\n\u0000-\u001f\u007f]/g, ' ')
          .slice(0, 500);
      }

      res.json(responseBody);
    } catch (error) {
      logger.warn({ err: error, agentUrl }, "Failed to resolve applicable storyboards");

      if (error instanceof Error && error.name === "TimeoutError") {
        return res.status(504).json({ error: "Connection timeout" });
      }

      return res.status(500).json({
        error: "Failed to probe agent capabilities",
        reason: classifyProbeError(error),
      });
    }
  });

  // Step-by-step storyboard execution
  router.post(
    "/registry/agents/:encodedUrl/storyboard/:storyboardId/step/:stepId",
    storyboardStepRateLimiter,
    ...complianceWriteMiddleware,
    async (req, res) => {
      try {
        const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
        if (!validateAgentUrlParam(rawAgentUrl)) {
          return res.status(400).json({ error: "Invalid agent URL" });
        }
        // Identity-keyed route: key the requested URL so either spelling of a folded
        // agent resolves to the same row, and the response echoes the
        // canonical form (#7830). Authorization routes stay spec-exact.
        const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;

        if (!req.user) {
          return res.status(401).json({ error: "Authentication required" });
        }

        const orgSelection = parseRequestedOrganizationId(req.body?.organization_id);
        if (!orgSelection.ok) {
          return res.status(400).json({ error: "organization_id must be a non-empty organization ID" });
        }
        const requestedOrgId = orgSelection.organizationId;
        const orgId = await resolveOwnerOrgForUser(req.user.id, agentUrl, requestedOrgId);
        if (!orgId) {
          return res.status(403).json({ error: "You do not have permission to test this agent" });
        }

        const auth = await resolveUserAgentAuth(agentContextDb, orgId, agentUrl, logger);
        const sdkAuth = await ownerSdkAuthOrChallenge(auth, orgId, agentUrl, req.user.id, res, `run-storyboard-step:${agentUrl}`);
        if (sdkAuth === null) return;
        const runTarget = await selectComplianceTargetForAgent(
          agentUrl,
          {
            timeout_ms: 90_000,
            ...(sdkAuth && { auth: sdkAuth }),
          },
          complianceTarget,
          'canonical',
        );
        const runOptions = hostedComplianceOptions(runTarget);
        const storyboard = getCachedComplianceStoryboardById(req.params.storyboardId, runOptions);
        if (!storyboard) {
          return res.status(404).json({ error: "Storyboard not found" });
        }

        let authProbeTask: string | undefined;
        if (sdkAuth) {
          try {
            const caps = await testCapabilityDiscovery(
              agentUrl,
              withSdkSafeTransport(withHostedTestOptions({ auth: sdkAuth }, runTarget)),
            );
            authProbeTask = hostedAuthProbeTaskForProfile(caps.profile);
          } catch (err) {
            logger.warn({ err, agentUrl }, "Could not infer hosted auth probe task for storyboard step; using default");
          }
        }

        const { context } = req.body;
        if (context && (typeof context !== "object" || Array.isArray(context))) {
          return res.status(400).json({ error: "context must be a JSON object" });
        }
        if (context && JSON.stringify(context).length > 50_000) {
          return res.status(400).json({ error: "context too large" });
        }

        // adcp#6735 — pre-populate the storyboard-declared test kit so
        // `from_test_kit` steps run with the credential the storyboard was
        // authored against; `withHostedAuthTestKit`'s `!nextAuth.api_key`
        // guard then no-ops the run-auth bearer substitution.
        const declaredTestKit = getTestKitForStoryboard(storyboard.id, runOptions);
        const result = await runStoryboardStep(
          agentUrl,
          storyboard,
          req.params.stepId,
          withSdkSafeTransport(withHostedReportingBudget(storyboard, withHostedStoryboardRunOptions({
            signal: AbortSignal.timeout(90_000),
            ...(declaredTestKit && { test_kit: declaredTestKit }),
            ...(sdkAuth && { auth: sdkAuth }),
            ...(context && { context }),
          }, runTarget, authProbeTask))),
        );

        if (!result.passed && isOAuthRequiredErrorMessage(result.error)) {
          const agentContextId = await ensureAgentContextId(orgId, agentUrl, req.user.id);
          return res.json({
            requested_compliance_target: runTarget.requested,
            adcp_version: runTarget.version,
            ...result,
            needs_oauth: true,
            oauth_fresh: isOAuthOwnerReauthorizationError(result.error),
            ...(agentContextId && { agent_context_id: agentContextId }),
          });
        }

        res.json({
          requested_compliance_target: runTarget.requested,
          adcp_version: runTarget.version,
          ...result,
        });
      } catch (error) {
        if (error instanceof PreparedFixturesDeniedError) {
          return res.status(403).json({ code: error.code, refusal_code: error.refusalCode });
        }
        logger.error({ err: error, path: req.path }, "Failed to run storyboard step");
        res.status(500).json({ error: "Failed to run storyboard step" });
      }
    },
  );

  // Get first step preview for a storyboard (no agent call needed)
  router.get(
    "/storyboards/:storyboardId/first-step",
    async (req, res) => {
      try {
        const runTarget = targetFromRequestValue(req.query.compliance_target);
        const storyboard = getCachedComplianceStoryboardById(
          req.params.storyboardId,
          runTarget === complianceTarget ? complianceOptions : hostedComplianceOptions(runTarget),
        );
        if (!storyboard) {
          return res.status(404).json({ error: "Storyboard not found" });
        }

        const preview = getFirstStepPreview(storyboard);
        if (!preview) {
          return res.status(404).json({ error: "Storyboard has no steps" });
        }

        res.json({
          requested_compliance_target: runTarget.requested,
          adcp_version: runTarget.version,
          storyboard: { id: storyboard.id, title: storyboard.title },
          step: preview,
        });
      } catch (error) {
        if (sendComplianceTargetRejection(res, error)) return;
        logger.error({ err: error, path: req.path }, "Failed to get first step preview");
        res.status(500).json({ error: "Failed to get first step preview" });
      }
    },
  );

  router.post(
    "/registry/agents/:encodedUrl/storyboard/:storyboardId/run",
    storyboardEvalRateLimiter,
    ...complianceWriteMiddleware,
    async (req, res) => {
      try {
        const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
        if (!validateAgentUrlParam(rawAgentUrl)) {
          return res.status(400).json({ error: "Invalid agent URL" });
        }
        // Identity-keyed route: key the requested URL so either spelling of a folded
        // agent resolves to the same row, and the response echoes the
        // canonical form (#7830). Authorization routes stay spec-exact.
        const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;

        if (!req.user) {
          return res.status(401).json({ error: "Authentication required" });
        }

        const orgSelection = parseRequestedOrganizationId(req.body?.organization_id);
        if (!orgSelection.ok) {
          return res.status(400).json({ error: "organization_id must be a non-empty organization ID" });
        }
        const requestedOrgId = orgSelection.organizationId;
        const orgId = await resolveOwnerOrgForUser(req.user.id, agentUrl, requestedOrgId);
        if (!orgId) {
          return res.status(403).json({ error: "You do not have permission to test this agent" });
        }

        const auth = await resolveUserAgentAuth(agentContextDb, orgId, agentUrl, logger);
        const sdkAuth = await ownerSdkAuthOrChallenge(auth, orgId, agentUrl, req.user.id, res, `run-storyboard:${agentUrl}`);
        if (sdkAuth === null) return;

        const complyOptions = {
          timeout_ms: 90_000,
          storyboards: [req.params.storyboardId],
          test_session_id: randomUUID(),
          ...(sdkAuth && { auth: sdkAuth }),
        };
        const seededSupportedVersions = await complianceDb.getLastKnownSupportedVersions(agentUrl);
        const runTargetSelection = await selectComplianceTargetForAgentSelection(
          agentUrl,
          complyOptions,
          complianceTarget,
          'canonical',
          seededSupportedVersions,
        );
        if (!hasTrustworthyComplianceTarget(runTargetSelection)) {
          return res.status(422).json({
            error: UNRESOLVED_COMPLIANCE_TARGET_MESSAGE,
            error_kind: 'unresolved_compliance_target',
          });
        }
        const runTarget = runTargetSelection.target;
        const storyboardOptions = hostedComplianceOptions(runTarget);
        const storyboard = getCachedComplianceStoryboardById(req.params.storyboardId, storyboardOptions);
        if (!storyboard) {
          return res.status(404).json({ error: "Storyboard not found" });
        }

        const complyResult = await comply(agentUrl, complyOptions, runTarget);

        if (complyResult.overall_status === 'auth_required' || isOAuthOwnerReauthorizationError(complyResult.agent_profile?.capabilities_probe_error)) {
          const agentContextId = await ensureAgentContextId(orgId, agentUrl, req.user.id);
          return res.status(422).json({
            error: "Agent requires OAuth authorization. Connect via OAuth to run this storyboard.",
            needs_oauth: true,
            oauth_fresh: isOAuthOwnerReauthorizationError(complyResult.agent_profile?.capabilities_probe_error),
            ...(agentContextId && { agent_context_id: agentContextId }),
          });
        }
        if (!selectedComplianceTargetMatchesObservedProfile(runTargetSelection, complyResult.agent_profile)) {
          return res.status(422).json({
            error: UNRESOLVED_COMPLIANCE_TARGET_MESSAGE,
            error_kind: 'unresolved_compliance_target',
          });
        }
        // Record targeted evidence without publishing a partial denominator.
        // Owner-only path (gated above by resolveAgentOwnerOrg), so triggered_by
        // matches evaluate_agent_quality semantics: owner_test, not the legacy
        // 'manual' label.
        const metadata = await complianceDb.getRegistryMetadata(agentUrl);
        const dbInput = withStoryboardSkipDetails(complianceResultToDbInput(
          complyResult,
          agentUrl,
          metadata?.lifecycle_stage || "development",
          "owner_test",
          [req.params.storyboardId],
        ), complyResult);
        const { run } = await complianceDb.recordComplianceRun({
          ...dbInput,
          triggered_org_id: orgId,
        });

        // Targeted retests are audit-only. A complete suite establishes the
        // fixed public denominator and is required before refreshing badges.

        const storyboardStatus = dbInput.storyboard_statuses?.find(s => s.storyboard_id === req.params.storyboardId) ?? {
          storyboard_id: req.params.storyboardId,
          status: 'untested' as const,
          steps_passed: 0,
          steps_total: 0,
        };
        const serializedStoryboardStatus = serializeStoryboardRunStatus(storyboardStatus);
        const uiDiagnostics = (dbInput.step_diagnostics ?? []).map((diagnostic) => ({
          run_id: run.id,
          agent_url: agentUrl,
          storyboard_id: diagnostic.storyboard_id,
          phase_id: diagnostic.phase_id,
          step_id: diagnostic.step_id,
          task: diagnostic.task,
          response_status: diagnostic.response_status ?? null,
          error_text: diagnostic.error_text ?? null,
          failed_validations_jsonb: diagnostic.failed_validations_jsonb,
          adcp_error_jsonb: diagnostic.adcp_error_jsonb,
        }));

        // Annotate storyboard phases with comply results
        const annotatedPhases = storyboard.phases.map((phase) => ({
          ...phase,
          steps: phase.steps.map((step) => {
            // Find matching comply scenario results
            const matchingScenarios = step.comply_scenario
              ? complyResult.tracks.flatMap((t) =>
                  t.scenarios.filter((s) => s.scenario === step.comply_scenario),
                )
              : [];
            const executableScenarios = matchingScenarios.filter(
              (s) => !isNonExecutableCoverageGapScenario(s),
            );

            const passed = executableScenarios.length > 0
              ? executableScenarios.every((s) => s.overall_passed)
              : null;

            return {
              ...step,
              result: {
                passed,
                scenarios: matchingScenarios,
                coverage_gap_skipped: matchingScenarios.length > 0 && executableScenarios.length === 0,
              },
            };
          }),
        }));

        const testKit = getTestKitForStoryboard(req.params.storyboardId, storyboardOptions);

        res.json({
          storyboard: {
            id: storyboard.id,
            title: storyboard.title,
            category: storyboard.category,
            narrative: storyboard.narrative,
          },
          agent: {
            url: agentUrl,
            profile: complyResult.agent_profile,
          },
          requested_compliance_target: runTarget.requested,
          adcp_version: complyResult.adcp_version,
          ...badgeEligibilityMetadata([]),
          run_id: run.id,
          completeness: run.completeness,
          is_authoritative: isAuthoritativeComplianceRun(run),
          provenance: run.provenance_json ?? null,
          storyboard_status: serializedStoryboardStatus,
          phases: annotatedPhases,
          summary: complyResult.summary,
          diagnostics: uiDiagnostics,
          observations: complyResult.observations,
          total_duration_ms: complyResult.total_duration_ms,
          test_kit: testKit || null,
        });
      } catch (error) {
        logger.error({ err: error, path: req.path }, "Failed to run storyboard");
        res.status(500).json({ error: "Failed to run storyboard evaluation" });
      }
    },
  );

  router.post(
    "/registry/agents/:encodedUrl/storyboard/:storyboardId/compare",
    storyboardEvalRateLimiter,
    ...complianceWriteMiddleware,
    async (req, res) => {
      try {
        const rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
        if (!validateAgentUrlParam(rawAgentUrl)) {
          return res.status(400).json({ error: "Invalid agent URL" });
        }
        // Identity-keyed route: key the requested URL so either spelling of a folded
        // agent resolves to the same row, and the response echoes the
        // canonical form (#7830). Authorization routes stay spec-exact.
        const agentUrl = canonicalizeAgentUrl(rawAgentUrl) ?? rawAgentUrl;

        if (!req.user) {
          return res.status(401).json({ error: "Authentication required" });
        }

        const orgSelection = parseRequestedOrganizationId(req.body?.organization_id);
        if (!orgSelection.ok) {
          return res.status(400).json({ error: "organization_id must be a non-empty organization ID" });
        }
        const requestedOrgId = orgSelection.organizationId;
        const orgId = await resolveOwnerOrgForUser(req.user.id, agentUrl, requestedOrgId);
        if (!orgId) {
          return res.status(403).json({ error: "You do not have permission to test this agent" });
        }

        const auth = await resolveUserAgentAuth(agentContextDb, orgId, agentUrl, logger);
        const sdkAuth = await ownerSdkAuthOrChallenge(auth, orgId, agentUrl, req.user.id, res, `run-storyboard-compare:${agentUrl}`);
        if (sdkAuth === null) return;
        const storyboardIds = [req.params.storyboardId];
        const userComplyOptions = {
          timeout_ms: 90_000,
          storyboards: storyboardIds,
          ...(sdkAuth && { auth: sdkAuth }),
        };
        const runTarget = await selectComplianceTargetForAgent(agentUrl, userComplyOptions, complianceTarget, 'canonical');
        const storyboard = getCachedComplianceStoryboardById(req.params.storyboardId, hostedComplianceOptions(runTarget));
        if (!storyboard) {
          return res.status(404).json({ error: "Storyboard not found" });
        }

        const [userResult, referenceResult] = await Promise.all([
          comply(agentUrl, userComplyOptions, runTarget),
          comply(PUBLIC_TEST_AGENT.url, {
            timeout_ms: 90_000,
            storyboards: storyboardIds,
            auth: { type: "bearer", token: PUBLIC_TEST_AGENT.token },
          }, runTarget),
        ]);

        if (userResult.overall_status === 'auth_required' || isOAuthOwnerReauthorizationError(userResult.agent_profile?.capabilities_probe_error)) {
          const agentContextId = await ensureAgentContextId(orgId, agentUrl, req.user.id);
          return res.status(422).json({
            error: "Agent requires OAuth authorization. Connect via OAuth to compare against the reference agent.",
            needs_oauth: true,
            oauth_fresh: isOAuthOwnerReauthorizationError(userResult.agent_profile?.capabilities_probe_error),
            ...(agentContextId && { agent_context_id: agentContextId }),
          });
        }

        // Annotate storyboard steps with both results
        const comparisonPhases = storyboard.phases.map((phase) => ({
          ...phase,
          steps: phase.steps.map((step) => {
            const findScenarios = (result: typeof userResult) =>
              step.comply_scenario
                ? result.tracks.flatMap((t) =>
                    t.scenarios.filter((s) => s.scenario === step.comply_scenario),
                  )
                : [];

            const userScenarios = findScenarios(userResult);
            const refScenarios = findScenarios(referenceResult);

            return {
              ...step,
              user_result: {
                passed: userScenarios.length > 0 ? userScenarios.every((s) => s.overall_passed) : null,
                scenarios: userScenarios,
              },
              reference_result: {
                passed: refScenarios.length > 0 ? refScenarios.every((s) => s.overall_passed) : null,
                scenarios: refScenarios,
              },
            };
          }),
        }));

        res.json({
          storyboard: {
            id: storyboard.id,
            title: storyboard.title,
            category: storyboard.category,
          },
          user_agent: {
            url: agentUrl,
            profile: userResult.agent_profile,
            summary: userResult.summary,
          },
          reference_agent: {
            url: PUBLIC_TEST_AGENT.url,
            name: PUBLIC_TEST_AGENT.name,
            profile: referenceResult.agent_profile,
            summary: referenceResult.summary,
          },
          requested_compliance_target: runTarget.requested,
          adcp_version: userResult.adcp_version,
          ...badgeEligibilityMetadata([]),
          phases: comparisonPhases,
          total_duration_ms: Math.max(userResult.total_duration_ms, referenceResult.total_duration_ms),
        });
      } catch (error) {
        logger.error({ err: error, path: req.path }, "Failed to run storyboard comparison");
        res.status(500).json({ error: "Failed to run storyboard comparison" });
      }
    },
  );

  // ── Publishers ──────────────────────────────────────────────────

  router.get("/registry/publishers", registryReadRateLimiter, async (_req, res) => {
    try {
      const federatedIndex = crawler.getFederatedIndex();
      const publishers = await federatedIndex.listAllPublishers();
      res.json({ publishers, count: publishers.length });
    } catch (error) {
      logger.error({ err: error, path: _req.path }, "Failed to list publishers");
      res.status(500).json({ error: "Failed to list publishers" });
    }
  });

  router.get("/registry/stats", async (_req, res) => {
    try {
      const federatedIndex = crawler.getFederatedIndex();
      const stats = await federatedIndex.getStats();
      res.json(stats);
    } catch (error) {
      logger.error({ err: error, path: _req.path }, "Failed to get registry stats");
      res.status(500).json({ error: "Failed to get registry stats" });
    }
  });

  // ── Lookups & Authorization ───────────────────────────────────

  router.get("/registry/operator", registryReadRateLimiter, optAuth, async (req, res) => {
    const rawDomain = req.query.domain as string;
    if (!rawDomain) {
      return res.status(400).json({ error: "Missing required query param: domain" });
    }

    try {
      const domain = extractDomain(rawDomain);
      if (!isValidDomain(domain)) {
        return res.status(400).json({ error: "Invalid domain" });
      }
      // Validate `scope` before doing any DB work. Unknown values are
      // rejected rather than silently coerced — a typo like `?scope=membr`
      // would otherwise return the full union (the opposite of what the
      // caller asked for) and there's no header to surface the swap.
      const rawScopeQuery = req.query.scope;
      if (rawScopeQuery !== undefined && typeof rawScopeQuery !== 'string') {
        return res.status(400).json({ error: "Invalid scope: must be a string" });
      }
      const rawScopeLower = rawScopeQuery?.toLowerCase();
      if (rawScopeLower !== undefined && !['public', 'member', 'private', 'all'].includes(rawScopeLower)) {
        return res.status(400).json({
          error: "Invalid scope: must be one of public, member, private, all",
        });
      }
      const memberDb = new MemberDatabase();
      const federatedIndex = crawler.getFederatedIndex();

      const profile = await memberDb.getProfileByDomain(domain);

      // Membership tier and Founding Member status are surfaced on the
      // public response only when the profile owner has opted their member
      // card into public visibility (`is_public=true`). Tier reflects billing
      // state, so we don't leak it for private profiles even though
      // slug/display_name are exposed for domain-keyed lookup. Profile owner
      // controls visibility via the member card; we follow it here rather
      // than introducing a second toggle. Founding Member is orthogonal to
      // tier — founding orgs typically display both badges.
      let memberTier: string | null = null;
      if (profile?.is_public && profile.workos_organization_id) {
        const profileOrg = await orgDb.getOrganization(profile.workos_organization_id);
        memberTier = resolveMembershipTier(profileOrg);
      }

      const member = profile
        ? {
            slug: profile.slug,
            display_name: profile.display_name,
            ...(profile.is_public
              ? { is_founding_member: profile.is_founding_member === true }
              : {}),
            ...(memberTier
              ? {
                  membership_tier: memberTier,
                  membership_tier_label: tierLabel(memberTier),
                }
              : {}),
          }
        : null;

      const callerOrgId = await resolveCallerOrgId(req);

      // `scope` is a narrowing filter — it picks WHICH visibility buckets the
      // caller wants, but each bucket is still gated by auth (it can never
      // escalate). Four values, one per agent-visibility enum value plus a
      // catch-all:
      //   - `public`  → only visibility=public
      //   - `member`  → public + members_only (members_only still tier-gated,
      //                 so anonymous/explorer callers silently fall through to
      //                 public only rather than 403'ing)
      //   - `private` → only visibility=private (only the profile owner can
      //                 see private agents; non-owners get an empty list)
      //   - omitted / `all` → tier-aware full unlock (public + members_only
      //                 for API-tier members + private for the profile owner)
      // Unknown values were rejected above; only the four literals (or
      // undefined) reach this point.
      const scope: 'public' | 'member' | 'private' | 'all' =
        (rawScopeLower as 'public' | 'member' | 'private' | 'all' | undefined) ?? 'all';

      // Which buckets the scope param asks for, before auth gating.
      const scopeAllowsPublic = scope === 'public' || scope === 'member' || scope === 'all';
      const scopeAllowsMembersOnly = scope === 'member' || scope === 'all';
      const scopeAllowsPrivate = scope === 'private' || scope === 'all';

      // Tier check is only worth running if the scope could plausibly admit
      // members_only — otherwise the org lookup is wasted work.
      let callerHasApiAccess = false;
      if (scopeAllowsMembersOnly && callerOrgId) {
        const org = await orgDb.getOrganization(callerOrgId);
        if (org && hasApiAccess(resolveMembershipTier(org))) {
          callerHasApiAccess = true;
        }
      }

      const isProfileOwner = !!(
        callerOrgId && profile?.workos_organization_id && profile.workos_organization_id === callerOrgId
      );

      const allowPublic = scopeAllowsPublic;
      const allowMembersOnly = scopeAllowsMembersOnly && callerHasApiAccess;
      const allowPrivate = scopeAllowsPrivate && isProfileOwner;

      const displayName = profile?.display_name || domain;
      const storedAgentConfigs = profile?.agents || [];
      const agentVisibilitySummary = {
        public: storedAgentConfigs.filter(a => a.visibility === 'public').length,
        members_only: storedAgentConfigs.filter(a => a.visibility === 'members_only').length,
      };
      const agentConfigs = storedAgentConfigs.filter(a => {
        if (allowPublic && a.visibility === 'public') return true;
        if (allowMembersOnly && a.visibility === 'members_only') return true;
        if (allowPrivate && a.visibility === 'private') return true;
        return false;
      }).slice(0, 20);

      const agents = await Promise.all(
        agentConfigs.map(async (ac) => {
          const auths = await federatedIndex.getAuthorizationsForAgent(ac.url);
          // `type` is required at every write surface (POST/PATCH
          // /api/me/agents and the `save_agent` MCP tool), so a missing or
          // out-of-enum value here means corrupt data slipped past those
          // gates (direct SQL, pre-validation row, etc.) — log it loud so
          // it's caught instead of silently served as "unknown".
          // `resolveAgentTypes` is the only path that may legitimately stamp
          // `"unknown"` on a write (when smuggle-protection invalidates a
          // declared type without a snapshot to override from); that case
          // passes `isValidAgentType` and serves through cleanly.
          let agentType: AgentType;
          if (isValidAgentType(ac.type)) {
            agentType = ac.type;
          } else {
            logger.warn(
              { domain, url: ac.url, storedType: ac.type, profileSlug: profile?.slug },
              "operator lookup: agent has missing/invalid `type` — owner must re-declare via save_agent or PATCH /api/me/agents"
            );
            agentType = "unknown";
          }
          return {
            url: ac.url,
            name: ac.name || displayName,
            type: agentType,
            authorized_by: auths.map(a => ({
              publisher_domain: a.publisher_domain,
              authorized_for: a.authorized_for,
              source: a.source,
            })),
          };
        })
      );

      res.json({
        domain,
        member,
        agent_visibility_summary: agentVisibilitySummary,
        agents,
      });
    } catch (error) {
      if (sendCallerOrganizationAuthError(error, res)) return;
      logger.error({ err: error, path: req.path }, "Operator lookup failed");
      res.status(500).json({ error: "Operator lookup failed" });
    }
  });

  // 20 req/min/IP — tighter than the generic agentReadRateLimiter (240/min)
  // because each request fans out to up to 50 DB queries (per-agent rollup
  // cap from #4106). Matches bulkResolveRateLimiter's worst-case ceiling.
  router.get("/registry/publisher", registryPublisherRateLimiter, async (req, res) => {
    const rawDomain = req.query.domain as string;
    if (!rawDomain) {
      return res.status(400).json({ error: "Missing required query param: domain" });
    }
    const include = typeof req.query.include === 'string' ? req.query.include : undefined;
    if (include !== undefined && include !== 'placements') {
      return res.status(400).json({ error: "Invalid include value; expected placements" });
    }

    const lookupDeadlineMs = Date.now() + PUBLISHER_LOOKUP_TIMEOUT_MS;
    let publisherLookupDomain = rawDomain;
    try {
      const domain = extractDomain(rawDomain);
      publisherLookupDomain = domain;
      if (!isValidDomain(domain)) {
        return res.status(400).json({ error: "Invalid domain" });
      }
      const memberDb = new MemberDatabase();
      const federatedIndex = crawler.getFederatedIndex();

      const [profile, properties, authorizations, adagentsValid, hostedProperty, brandRow, cachedAdagentsRow] = await publisherLookupPhase(() => Promise.all([
        memberDb.getProfileByDomain(domain),
        federatedIndex.getPropertiesForDomain(domain),
        federatedIndex.getAuthorizationsForDomain(domain),
        federatedIndex.hasValidAdagents(domain),
        propertyDb.getHostedPropertyByDomain(domain),
        brandDb.getDiscoveredBrandByDomain(domain),
        // Read the publisher's own /.well-known response back from the
        // overlay so we can tell a full self-hosted document (no
        // authoritative_location) from a stub that points at AAO. The
        // crawler caches the original response on `publishers.adagents_json`
        // BEFORE following authoritative_location for validation, so this
        // row preserves the stub vs. inline distinction we need.
        // `last_validated` lets us detect cache/index drift: if the
        // cached manifest declares agents that aren't in the federated
        // index AND we haven't re-crawled in over an hour, trigger a
        // re-crawl on visit so an anonymous publisher visit picks up
        // their newly-added agents without needing to sign in.
        query<{
          adagents_json: Record<string, unknown> | null;
          last_validated: Date | null;
          last_http_status: number | null;
          last_response_bytes: number | null;
          resolved_url: string | null;
          discovery_method: string | null;
          manager_domain: string | null;
          source_type: string | null;
        }>(
          // Drop the source_type='adagents_json' filter. Phase B writes
          // failed-fetch metadata onto rows with source_type='community',
          // and we want the verifier UI to surface
          // "Last attempted: <ts> · HTTP <code>" even for never-validated
          // domains. Read whatever row exists; downstream code handles
          // null adagents_json gracefully.
          `SELECT adagents_json, last_validated, last_http_status, last_response_bytes, resolved_url,
                  discovery_method, manager_domain, source_type
             FROM publishers WHERE domain = $1 LIMIT 1`,
          [domain],
        ).then(r => r.rows[0] ?? null),
      ]), lookupDeadlineMs, domain, "initial_record_load");
      const cachedAdagentsManifest = cachedAdagentsRow?.adagents_json ?? null;
      const cachedAdagentsLastValidated = cachedAdagentsRow?.last_validated ?? null;
      const cachedHttpStatus = cachedAdagentsRow?.last_http_status ?? null;
      const cachedResponseBytes = cachedAdagentsRow?.last_response_bytes ?? null;
      const cachedResolvedUrl = cachedAdagentsRow?.resolved_url ?? null;
      const cachedDiscoveryMethod = cachedAdagentsRow?.discovery_method ?? null;
      const cachedManagerDomain = cachedAdagentsRow?.manager_domain ?? null;
      const cachedSourceType = cachedAdagentsRow?.source_type ?? null;

      // Auto-crawl on view: if we've never crawled this domain (adagents
      // never seen, brand never seen), kick off background fetches so a
      // human visiting this page acts as the trigger to populate the
      // record. Debounced per-domain so a tight refresh loop or a
      // popular domain doesn't hammer the crawler. Fire-and-forget; the
      // page polls / refreshes to pick up fresh data.
      //
      // SSRF gate: feed the domain through `validateCrawlDomain` (DNS
      // resolution + private-IP check) before invoking the crawler.
      // Without this gate, `?domain=internal.svc.cluster.local` would
      // turn an unauthenticated GET into an internal-network probe via
      // AAO's egress. The manual crawl-request endpoint already does
      // this; auto-crawl was missing the same gate.
      //
      // `crawlSingleDomain` already invokes `scanBrandForDomain`
      // internally (crawler.ts), so we only call the brand scan
      // standalone when adagents was already crawled but brand wasn't —
      // otherwise we'd double-fetch /.well-known/brand.json.
      //
      // NOTE: the per-domain debouncer is process-local. Behind a load
      // balancer the first request to each instance can fire its own
      // crawl. The IP-keyed `agentReadRateLimiter` mounted above bounds
      // the breadth of distinct-domain enumeration too.
      const adagentsNeverCrawled = adagentsValid === null;
      // "Stub without manifest" counts as never-crawled for re-crawl
      // purposes: a previous crawl may have written a brand row whose
      // brand_name comes from the publisher's domain literal (the
      // discovery path stamps that even when the manifest fetch failed)
      // but never landed a brand_manifest. We were treating those rows
      // as "already crawled" and refusing to retry — leaving publishers
      // who actually serve a brand.json forever marked as missing one.
      const verifiedOwnerNeedsOriginEvidence = Boolean(
        brandRow?.workos_organization_id
        && brandRow.domain_verified === true
        && brandRow.source_type !== 'brand_json'
      );
      const brandNeverCrawled = !brandRow || !brandRow.has_brand_manifest || verifiedOwnerNeedsOriginEvidence;
      // Bypass the per-domain auto-crawl debounce when the brand row is
      // stale-without-manifest for >1h. Without this, a heavily-trafficked
      // publisher whose brand.json went live AFTER our first crawl gets
      // stuck on `unknown` indefinitely — every visit lands inside the
      // 5-minute debounce window started by some prior visitor.
      const STALE_BYPASS_MS = 60 * 60 * 1000;
      const brandRowStale = !!(
        brandRow
        && !brandRow.has_brand_manifest
        && brandRow.last_validated
        && Date.now() - brandRow.last_validated.getTime() > STALE_BYPASS_MS
      );
      // Index-divergence bypass: when the cached origin manifest
      // declares an authorized_agents URL that the federated index
      // doesn't carry, the last crawl either partially failed (the
      // cache write succeeded but a per-agent upsert threw and was
      // swallowed by the per-domain catch in crawler.ts) or the
      // publisher added an agent after we cached the file. Either way,
      // a re-crawl resolves it. Gated on >1h so transient writes don't
      // trip on a crawl in flight.
      const cachedAuthorizedAgents = Array.isArray(
        (cachedAdagentsManifest as { authorized_agents?: unknown[] } | null)?.authorized_agents,
      )
        ? (cachedAdagentsManifest as { authorized_agents: unknown[] }).authorized_agents
        : [];
      // Reuse the writer's canonicalizer (publisher-db.ts:96) instead of
      // a local lambda — it also rejects '*'-embedded URLs and
      // whitespace/control chars that the lambda would have admitted as
      // false-positive divergence signals (the writer drops those rows
      // entirely, so a row whose stored canonical doesn't exist must
      // not appear in the diff).
      const cachedAgentUrls = new Set<string>(
        cachedAuthorizedAgents
          .map(a => (a && typeof (a as { url?: unknown }).url === 'string' ? canonicalizeAgentUrl((a as { url: string }).url) : null))
          .filter((u): u is string => !!u),
      );
      const indexAgentUrls = new Set<string>(
        authorizations
          .map(a => canonicalizeAgentUrl(a.agent_url))
          .filter((u): u is string => !!u),
      );
      const indexMissingAgents = [...cachedAgentUrls].filter(u => !indexAgentUrls.has(u));
      const indexDivergedAndStale = !!(
        adagentsValid === true
        && indexMissingAgents.length > 0
        && cachedAdagentsLastValidated
        && Date.now() - cachedAdagentsLastValidated.getTime() > STALE_BYPASS_MS
        // Even when the divergence + staleness gates clear, refuse to
        // re-fire the crawl more than once per hour per domain. The
        // divergence condition can persist across many requests until the
        // crawl finishes; without this ceiling, an attacker could keep
        // re-triggering crawls against any victim domain in a stuck
        // diverged state. The ceiling stamps on first fire so a single
        // visit per hour suffices to drive recovery.
        && shouldFireDivergenceCrawl(domain)
      );
      let autoCrawlTriggered = false;
      // Capture the debounce result first so the stale-row bypass can
      // share the same fire-stamp — otherwise `||` short-circuits past
      // shouldAutoCrawl's side-effect and the next request would re-fire
      // immediately, pinning a popular publisher's crawl rate to QPS.
      // The fire-stamp is intentionally consumed BEFORE the SSRF gate
      // below: a domain that fails validateCrawlDomain (private IP,
      // unresolvable host) still occupies the debounce slot for ~5min,
      // which is the desired DoS-resistance — an attacker probing
      // hosts cannot bypass the debounce by sending stale-row signals.
      const debouncePassed = shouldAutoCrawl(domain);
      const staleBypass = !debouncePassed && (brandRowStale || indexDivergedAndStale);
      if (staleBypass) markAutoCrawlFired(domain);
      const shouldFireCrawl = adagentsNeverCrawled || brandNeverCrawled || indexDivergedAndStale;
      if (shouldFireCrawl && (debouncePassed || staleBypass)) {
        // Re-validate: returns null on private/loopback/link-local IPs
        // and rejects unresolvable hostnames. We accept the result of
        // validateCrawlDomain only when it returns the same domain we
        // already validated — any rewrite would mean a discrepancy.
        let crawlSafe = false;
        try {
          const validated = await publisherLookupPhase(
            () => validateCrawlDomain(domain),
            lookupDeadlineMs,
            domain,
            "auto_crawl_domain_validation",
          );
          crawlSafe = validated === domain;
        } catch (err) {
          if (err instanceof PublisherLookupTimeoutError) throw err;
          logger.debug({ err, domain }, 'Auto-crawl skipped — validateCrawlDomain rejected');
        }
        if (crawlSafe) {
          autoCrawlTriggered = true;
          if (adagentsNeverCrawled || indexDivergedAndStale) {
            // crawlSingleDomain re-runs the adagents.json fetch and
            // re-projects authorized_agents into the index, recovering
            // any per-agent upsert that silently failed last time.
            // Handles brand internally too.
            if (indexDivergedAndStale) {
              logger.info({
                domain,
                missing_agents: indexMissingAgents.length,
                cached_total: cachedAgentUrls.size,
                index_total: indexAgentUrls.size,
              }, 'Auto-crawl: federated index missing agents declared in cached manifest — re-running');
            }
            crawler.crawlSingleDomain(domain).catch((err: Error) => {
              logger.warn({ err, domain, ip: req.ip }, 'Auto-crawl (adagents) failed');
            });
          } else if (brandNeverCrawled) {
            // adagents already crawled, only the brand is missing.
            crawler.scanBrandForDomain(domain).catch((err: Error) => {
              logger.warn({ err, domain, ip: req.ip }, 'Auto-crawl (brand) failed');
            });
          }
        }
      }

      const member = profile
        ? { slug: profile.slug, display_name: profile.display_name }
        : null;

      // Hosting state. Live origin wins: if the publisher's own
      // /.well-known/adagents.json validates AND its body isn't a stub
      // pointing back at AAO's hosted URL, mode = `self` regardless of
      // whether a hosted_properties opt-in row still exists. Publishers
      // who opt into AAO hosting and later migrate to self-hosting were
      // previously stuck on `aao_hosted` because the hosted-properties
      // row never auto-revokes (#wonderstruck.org).
      //
      // `aao_hosted` requires either (a) the live origin's adagents.json
      // is a stub whose `authoritative_location` canonicalizes to our
      // hosted URL, or (b) the origin file is missing/invalid AND the
      // publisher previously opted into hosting — in which case AAO's
      // hosted document acts as a backup the publisher can choose to
      // surface via DNS/redirect. `self_invalid` keeps the
      // fixable-misconfiguration distinction from absence (`none`).
      const aaoOptedIn = !!(hostedProperty && hostedProperty.is_public);
      const stubAuthLocRaw =
        cachedAdagentsManifest && typeof (cachedAdagentsManifest as Record<string, unknown>).authoritative_location === 'string'
          ? ((cachedAdagentsManifest as Record<string, unknown>).authoritative_location as string)
          : null;
      // Compare the stub's authoritative_location against AAO's hosted
      // URL and the publisher's own expected URL. Three resulting cases:
      //   - points to AAO  → mode = "aao_hosted" (canonical AAO hosting flow)
      //   - points to publisher's own origin → mode = "self" (no-op stub)
      //   - points to a third HTTPS origin (CDN, partner CMS, sibling
      //     host) → mode = "self_redirected" so verifiers can audit the
      //     TLS chain at the resolved origin instead of assuming it
      //     terminates at the publisher's own domain.
      // Resolution source for the canonical adagents.json document.
      // Case A: JSONB `authoritative_location` (publisher's stub
      // explicitly names a target). Case B: HTTP-layer 301/302 redirect
      // captured by the validator (Phase B `resolved_url` column).
      // Both unify under one resolution string — the validator already
      // overwrites the column with `authoritative_location`'s URL when
      // followed, so for a fresh crawl the two should agree.
      // `stubAuthLocRaw` (JSONB) wins for legacy rows where the column
      // is still NULL pending re-crawl.
      const resolutionSource = stubAuthLocRaw ?? cachedResolvedUrl ?? null;
      const stubResolution: "aao" | "self" | "third_party_https" | "third_party_insecure" | "none" = (() => {
        if (!resolutionSource) return "none";
        try {
          const resolvedCanon = canonicalTargetUri(resolutionSource);
          if (resolvedCanon === canonicalTargetUri(aaoHostedAdagentsJsonUrl(domain))) return "aao";
          if (resolvedCanon === canonicalTargetUri(expectedAdagentsJsonUrl(domain))) return "self";
          // Third-party canonical — but the schema description for
          // `self_redirected` promises an HTTPS origin. A publisher
          // pointing at `http://...` is mis-configured (cleartext is
          // not a usable trust anchor for buy-side verifiers); treat
          // that the same as a file that fails validation rather than
          // promote it as a third-party-trusted location.
          if (new URL(resolutionSource).protocol !== 'https:') return "third_party_insecure";
          return "third_party_https";
        } catch {
          return "none";
        }
      })();
      // Stale-cache safety: if the most recent fetch attempt returned
      // 4xx/5xx, the publisher's origin is no longer serving the
      // canonical document. The cached `adagents_json` body and the
      // federated index's `source_type='adagents_json'` may both still
      // exist (recordFailedAdagentsFetch preserves them so prior good
      // data isn't wiped on a single transient error), but the live
      // state is broken — the verifier-facing UI must reflect that.
      // Treat as `self_invalid` so the hero state and the action row
      // surface the recovery path instead of falsely declaring `self`.
      const recentFetchFailed = typeof cachedHttpStatus === 'number' && cachedHttpStatus >= 400;
      const hostingMode: "self" | "self_invalid" | "aao_hosted" | "self_redirected" | "none" = (
        recentFetchFailed && (adagentsValid === true || adagentsValid === false) ? "self_invalid"
        : adagentsValid === true && stubResolution === "aao"                  ? "aao_hosted"
        : adagentsValid === true && stubResolution === "third_party_https"   ? "self_redirected"
        : adagentsValid === true && stubResolution === "third_party_insecure" ? "self_invalid"
        : adagentsValid === true                                              ? "self"
        : aaoOptedIn                                                          ? "aao_hosted"
        : adagentsValid === false                                             ? "self_invalid"
                                                                              : "none"
      );
      const isAaoHosted = hostingMode === "aao_hosted";
      const hosting = {
        mode: hostingMode,
        hosted_url: isAaoHosted ? aaoHostedAdagentsJsonUrl(domain) : undefined,
        expected_url: expectedAdagentsJsonUrl(domain),
        // Resolved URL — where the canonical adagents.json document
        // actually lives after following authoritative_location AND
        // HTTP-layer redirects. For self_redirected this is the
        // third-party HTTPS origin verifiers should audit. For
        // aao_hosted, surface it ONLY when there's actual evidence the
        // publisher set up the redirect (a JSONB authoritative_location
        // field or a column-level resolved_url that lands at AAO) — a
        // stale-only `aaoOptedIn` row without origin evidence has no
        // resolution to report.
        resolved_url:
          hostingMode === "self_redirected"
            ? resolutionSource
            : hostingMode === "aao_hosted" && resolutionSource && stubResolution === "aao"
              ? resolutionSource
              : null,
        // Phase B: HTTP status + byte count from the most recent fetch.
        // Verifier-grade chrome — lets a buy-side scraper sanity-check
        // they're seeing the same response AAO is. NULL until the
        // first crawl completes after Phase B deploys (existing rows
        // backfill via the 60-min crawl cadence).
        last_http_status: cachedHttpStatus,
        last_bytes: cachedResponseBytes,
        // Last successful validation timestamp. Already plumbed
        // internally; surface for verifiers to sanity-check freshness.
        last_validated: cachedAdagentsLastValidated
          ? cachedAdagentsLastValidated.toISOString()
          : null,
        // Only meaningful for AAO-hosted publishers — surface the
        // verifier's last result so callers can tell origin-attested
        // hosting from intent-only hosting.
        origin_verified_at: isAaoHosted && hostedProperty?.origin_verified_at
          ? hostedProperty.origin_verified_at.toISOString()
          : null,
        origin_last_checked_at: isAaoHosted && hostedProperty?.origin_last_checked_at
          ? hostedProperty.origin_last_checked_at.toISOString()
          : null,
      };

      type ProjectedProperty = {
        id?: string;
        type?: string;
        name?: string;
        identifiers?: Array<{ type: string; value: string }>;
        tags?: string[];
        source: "adagents_json" | "community" | "discovered" | "brand_json";
        delegation_type?: "direct" | "delegated" | "ad_network";
      };

      // Provenance: surface the underlying `source_type` per row rather
      // than synthesizing a single label from the publisher's overall
      // adagents-validity. `discovered_properties` is written by two
      // paths today: the crawler tags rows `source_type='adagents_json'`,
      // and `hosted-property-sync` tags AAO-hosted publisher manifests
      // `source_type='aao_hosted'`. Both are publisher-attested and map
      // to the schema's `adagents_json` value (the page reads "from your
      // adagents.json"). Anything without a recognized source_type
      // falls back to `discovered` — crawler-derived data without a
      // first-party provenance claim.
      let projectedProperties: ProjectedProperty[] = properties.map(p => {
        const source: "adagents_json" | "community" | "discovered" =
          p.source_type === "adagents_json" || p.source_type === "aao_hosted"
            ? "adagents_json"
            : p.source_type === "community"
              ? "community"
            : "discovered";
        return {
          id: p.property_id,
          type: p.property_type,
          name: p.name,
          identifiers: p.identifiers,
          tags: p.tags,
          source,
        };
      });

      const hostedBrand = await publisherLookupPhase(
        () => brandDb.getHostedBrandByDomain(domain),
        lookupDeadlineMs,
        domain,
        "hosted_brand_load",
      );
      const brandManifest = hostedBrand?.brand_json
        ?? (brandRow?.brand_manifest as Record<string, unknown> | null | undefined)
        ?? null;

      // Fallback/merge: if there is no publisher-attested adagents row for
      // this domain, hydrate from brand.json too. Brand-attested properties
      // should not be suppressed by lower-trust community/discovered rows,
      // but first-party adagents.json remains the strongest property source.
      if (!projectedProperties.some(p => p.source === "adagents_json")) {
        const brandProperties = extractPublisherPropertiesFromBrandJson(
          brandManifest,
        );
        if (brandProperties.length > 0) {
          const sourceRank = (source: ProjectedProperty["source"]): number => {
            if (source === "adagents_json") return 0;
            if (source === "brand_json") return 1;
            if (source === "community") return 2;
            return 3;
          };
          const propertyKey = (property: ProjectedProperty): string => {
            const identifier = property.identifiers?.[0];
            if (identifier) return `${identifier.type}:${identifier.value.toLowerCase()}`;
            return `${property.type ?? ""}:${(property.name ?? "").toLowerCase()}`;
          };
          const merged = new Map<string, ProjectedProperty>();
          for (const property of [...projectedProperties, ...brandProperties]) {
            const key = propertyKey(property);
            const existing = merged.get(key);
            if (!existing || sourceRank(property.source) < sourceRank(existing.source)) {
              merged.set(key, property);
            }
          }
          projectedProperties = [...merged.values()];
        }
      }

      // Per-agent property authorization rollup. For each authorized agent
      // we expose `properties_authorized` + `properties_total` + a
      // `publisher_wide` flag so a caller can tell whether the count came
      // from real property-level rows (intersection) or was synthesized
      // from a publisher-wide authorization (= total). Without
      // `publisher_wide`, "12 of 12" is ambiguous between "this agent has
      // 12 property rows" and "publisher-wide, count synthesized."
      //
      // Suppress the rollup entirely when all projected properties came
      // from brand.json hydration — those are "we know this publisher
      // owns these properties" facts, not authorization claims. Reporting
      // "publisher-wide → N of N" would over-claim that the agent is
      // authorized for properties no adagents.json has actually scoped to.
      //
      // Cap the fan-out: each agent triggers a non-trivial DB query and
      // the endpoint is unauthenticated. Pathological hosted docs with
      // hundreds of agents would otherwise turn a single anonymous
      // request into hundreds of queries. Above the cap, agents are
      // returned without rollup fields and `rollup_truncated` exposes
      // the cap + total so callers can decide whether to fan out
      // individual calls to /api/registry/publisher/authorization.
      const PER_AGENT_ROLLUP_CAP = 50;
      const propertiesTotal = projectedProperties.length;
      const allBrandJsonHydrated =
        propertiesTotal > 0 && projectedProperties.every(p => p.source === "brand_json");
      const skipRollup = allBrandJsonHydrated;
      const propertyDbIdSet = new Set(
        properties.map(p => p.id).filter((id): id is string => Boolean(id)),
      );
      const rollupTruncatedLen = authorizations.length > PER_AGENT_ROLLUP_CAP;
      const agentsToRollup = skipRollup
        ? []
        : rollupTruncatedLen
          ? authorizations.slice(0, PER_AGENT_ROLLUP_CAP)
          : authorizations;
      const agentPropertyCounts = new Map<string, number>();
      await publisherLookupPhase(async () => {
        const concurrency = 4;
        for (let i = 0; i < agentsToRollup.length; i += concurrency) {
          await Promise.all(agentsToRollup.slice(i, i + concurrency).map(async a => {
            const agentProps = await federatedIndex.getPropertiesForAgentDomain(
              a.agent_url,
              domain,
            );
            const matching = agentProps.filter(
              p => p.publisher_domain === domain && p.id && propertyDbIdSet.has(p.id),
            );
            agentPropertyCounts.set(a.agent_url, matching.length);
          }));
        }
      }, lookupDeadlineMs, domain, "per_agent_property_rollup");

      // What-we-have summary. The page leads with "you have an
      // adagents.json" / "you have a brand.json" — this block exposes
      // that signal so the client doesn't have to derive it from a
      // cocktail of nullable flags.
      const brandOriginCrawlInFlight = autoCrawlTriggered && verifiedOwnerNeedsOriginEvidence;
      const brandFileStatus = brandOriginCrawlInFlight
        ? 'checking'
        : brandRow?.has_brand_manifest
          ? 'present'
          : autoCrawlTriggered
            ? 'checking'
            : 'unknown';
      const files = {
        adagents_json: {
          status: cachedSourceType === 'community' && cachedAdagentsManifest
            ? 'community'
            : adagentsNeverCrawled
            ? (autoCrawlTriggered ? 'checking' : 'unknown')
            : adagentsValid === true
              ? 'valid'
              : adagentsValid === false
                ? 'invalid'
                : 'unknown',
          // url where the publisher's own /.well-known sits
          expected_url: hosting.expected_url,
          registry_url: cachedSourceType === 'community' && cachedResolvedUrl
            ? absoluteRegistryUrl(cachedResolvedUrl, req)
            : undefined,
        } as { status: 'valid' | 'community' | 'invalid' | 'unknown' | 'checking'; expected_url: string; registry_url?: string },
        brand_json: {
          // `present` = a row exists with a manifest. `checking` =
          // we just kicked off a crawl (either no row, or a stub
          // without a manifest from a prior failed crawl). `unknown`
          // = row exists with no manifest and we didn't re-trigger
          // (debounced).
          status: brandFileStatus,
          name: brandFileStatus === 'present' ? brandRow?.brand_name : undefined,
        } as { status: 'present' | 'unknown' | 'checking'; name?: string },
      };

      res.json({
        domain,
        member,
        adagents_valid: adagentsValid,
        discovery_method: cachedDiscoveryMethod ?? undefined,
        manager_domain: cachedManagerDomain ?? undefined,
        hosting,
        files,
        properties: projectedProperties,
        brand: summarizeBrandManifest(brandManifest, files.brand_json.name),
        formats: summarizeFormats(cachedAdagentsManifest, projectedProperties),
        ...(include === 'placements' && cachedAdagentsManifest
          ? { placements: summarizePlacements(cachedAdagentsManifest, cachedSourceType === 'community' ? 'community' : 'adagents_json') }
          : {}),
        authorized_agents: authorizations.map(a => {
          if (skipRollup) {
            return {
              url: a.agent_url,
              authorized_for: a.authorized_for,
              source: a.source,
            };
          }
          const matched = agentPropertyCounts.get(a.agent_url);
          if (matched === undefined) {
            // Truncated: rollup not computed for this agent.
            return {
              url: a.agent_url,
              authorized_for: a.authorized_for,
              source: a.source,
            };
          }
          // No property-level rows → publisher-wide → authorized for all.
          const publisherWide = matched === 0;
          const authorized = publisherWide ? propertiesTotal : matched;
          return {
            url: a.agent_url,
            authorized_for: a.authorized_for,
            source: a.source,
            properties_authorized: authorized,
            properties_total: propertiesTotal,
            publisher_wide: publisherWide,
          };
        }),
        rollup_truncated: rollupTruncatedLen
          ? { cap: PER_AGENT_ROLLUP_CAP, total_agents: authorizations.length }
          : undefined,
        auto_crawl_triggered: autoCrawlTriggered || undefined,
      });
    } catch (error) {
      if (error instanceof PublisherLookupTimeoutError) {
        logger.warn(
          {
            domain: publisherLookupDomain,
            phase: error.phase,
            timeout_ms: PUBLISHER_LOOKUP_TIMEOUT_MS,
          },
          "Publisher lookup deadline exceeded",
        );
        res.setHeader("Retry-After", "5");
        return res.status(503).json({
          error: "Publisher lookup temporarily unavailable",
          code: "publisher_lookup_timeout",
          retry_after: 5,
        });
      }
      logger.error({ err: error, path: req.path }, "Publisher lookup failed");
      res.status(500).json({ error: "Publisher lookup failed" });
    }
  });

  router.get("/registry/publisher/authorization", registryReadRateLimiter, async (req, res) => {
    const rawDomain = req.query.domain as string;
    const rawAgent = req.query.agent as string;
    if (!rawDomain || !rawAgent) {
      return res.status(400).json({ error: "Missing required query params: domain, agent" });
    }
    const lookupDeadlineMs = Date.now() + PUBLISHER_LOOKUP_TIMEOUT_MS;
    let publisherLookupDomain = rawDomain;
    try {
      const domain = extractDomain(rawDomain);
      publisherLookupDomain = domain;
      if (!isValidDomain(domain)) {
        return res.status(400).json({ error: "Invalid domain" });
      }
      // Canonicalize the agent URL the same way the writer does so trailing
      // slashes and case-only variants don't yield false 404s.
      const agentUrl = canonicalizeAgentUrl(rawAgent);
      if (!agentUrl) {
        return res.status(400).json({ error: "Invalid agent URL" });
      }
      const federatedIndex = crawler.getFederatedIndex();

      const [properties, authorizations] = await publisherLookupPhase(() => Promise.all([
        federatedIndex.getPropertiesForDomain(domain),
        federatedIndex.getAuthorizationsForDomain(domain),
      ]), lookupDeadlineMs, domain, "authorization_record_load");

      const auth = authorizations.find(a => canonicalizeAgentUrl(a.agent_url) === agentUrl);
      if (!auth) {
        return res.status(404).json({
          error: "Agent has no authorization for this publisher",
          domain,
          agent_url: agentUrl,
        });
      }

      const total = properties.length;
      const propertyDbIdSet = new Set(
        properties.map(p => p.id).filter((id): id is string => Boolean(id)),
      );
      const agentProps = await publisherLookupPhase(
        () => federatedIndex.getPropertiesForAgentDomain(agentUrl, domain),
        lookupDeadlineMs,
        domain,
        "authorization_property_rollup",
      );
      const matched = agentProps.filter(
        p => p.publisher_domain === domain && p.id && propertyDbIdSet.has(p.id),
      );

      const publisherWide = matched.length === 0;
      const authorized = publisherWide ? total : matched.length;
      const matchedIds = new Set(matched.map(p => p.id));
      const unauthorized = publisherWide
        ? []
        : properties
            .filter(p => !p.id || !matchedIds.has(p.id))
            .map(p => ({ id: p.property_id, name: p.name, type: p.property_type }));

      return res.json({
        publisher_domain: domain,
        agent_url: agentUrl,
        authorized,
        total,
        publisher_wide: publisherWide,
        source: auth.source,
        authorized_for: auth.authorized_for,
        unauthorized_properties: unauthorized,
      });
    } catch (error) {
      if (error instanceof PublisherLookupTimeoutError) {
        logger.warn(
          {
            domain: publisherLookupDomain,
            phase: error.phase,
            timeout_ms: PUBLISHER_LOOKUP_TIMEOUT_MS,
          },
          "Publisher authorization lookup deadline exceeded",
        );
        res.setHeader("Retry-After", "5");
        return res.status(503).json({
          error: "Publisher authorization lookup temporarily unavailable",
          code: "publisher_lookup_timeout",
          retry_after: 5,
        });
      }
      logger.error({ err: error, path: req.path }, "Publisher authorization lookup failed");
      return res.status(500).json({ error: "Publisher authorization lookup failed" });
    }
  });

  router.get("/registry/lookup/domain/:domain", registryReadRateLimiter, async (req, res) => {
    // Deprecation headers (RFC 8594) — this endpoint is superseded by
    // /api/registry/publisher per #4115. Kept here through the rate
    // limit so deprecated callers still get a 429 if they hammer it.
    res.setHeader("Deprecation", "true");
    res.setHeader("Link", `</api/registry/publisher?domain=${encodeURIComponent(req.params.domain)}>; rel="successor-version"`);
    try {
      const federatedIndex = crawler.getFederatedIndex();
      const domain = req.params.domain;
      const result = await federatedIndex.lookupDomain(domain);
      res.json(result);
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Domain lookup failed");
      res.status(500).json({ error: "Domain lookup failed" });
    }
  });

  router.get("/registry/lookup/property", registryReadRateLimiter, async (req, res) => {
    const { type, value } = req.query;

    if (!type || !value) {
      return res.status(400).json({ error: "Missing required query params: type and value" });
    }

    try {
      const federatedIndex = crawler.getFederatedIndex();
      const results = await federatedIndex.findAgentsForPropertyIdentifier(type as string, value as string);
      res.json({ type, value, agents: results, count: results.length });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Property lookup failed");
      res.status(500).json({ error: "Property lookup failed" });
    }
  });

  router.get("/registry/lookup/agent/:agentUrl/domains", registryReadRateLimiter, async (req, res) => {
    try {
      const federatedIndex = crawler.getFederatedIndex();
      // AUTHORIZATION route — deliberately NOT keyed here. "Which publishers
      // authorize this agent" is decided by the adagents.json rule
      // (`agentUrlAuthorizedBy`): an origin-only entry authorizes every path
      // at its origin (#8943), an entry with a path only its canonical URL,
      // trailing slash significant (#7829). getDomainsForAgent keys
      // internally for the index and then filters on the raw agent_url.
      // Keying the parameter here would make /mcp/ inherit /mcp's
      // authorizations.
      const agentUrl = decodeURIComponent(req.params.agentUrl);
      const domains = await federatedIndex.getDomainsForAgent(agentUrl);
      res.json({ agent_url: agentUrl, domains, count: domains.length });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Agent domain lookup failed");
      res.status(500).json({ error: "Agent domain lookup failed" });
    }
  });

  // AAO directory inverse-lookup: returns the publishers whose adagents.json
  // authorizes `{agent_url}`, with provenance, per-publisher property counts,
  // and lifecycle status. Spec: docs/aao/directory-api.mdx (adcp#4823).
  //
  // The bare /registry/lookup/agent/:agentUrl/domains above is kept as a
  // lightweight legacy surface (domain strings only). This endpoint is the
  // spec-compliant richer shape — different path so the contract is explicit.
  //
  // adcp#4924: handler extracted so it can be registered at both the legacy
  // /api/v1/agents/... path (via the /api mount in http.ts) and the
  // spec-conformant /v1/agents/... path (via v1AgentsRouter mounted at /v1).
  const agentPublishersHandler: RequestHandler = async (req, res) => {
    try {
      // decodeURIComponent throws on malformed percent-escapes (`%E0%A4`);
      // surface as 400 rather than letting the outer catch 500.
      let rawAgentUrl: string;
      try {
        rawAgentUrl = decodeURIComponent(req.params.encodedUrl);
      } catch {
        return res.status(400).json({ error: "Malformed agent_url percent-encoding" });
      }
      // AUTHORIZATION route — the parameter is matched with the adagents.json
      // rule (`agentUrlAuthorizedBy`): an origin-only entry authorizes every
      // path at its origin (#8943), and an entry with a path matches only its
      // canonical URL, non-root trailing slash significant (#7829) — exactly
      // as the validator and the sibling
      // /registry/lookup/agent/:agentUrl/domains route match it, and as
      // docs/aao/directory-api.mdx specifies.
      //
      // `canonicalizeAgentUrl` is the registry IDENTITY key, which folds
      // `/mcp/` into `/mcp` (#7830). It is used here ONLY as a validity gate:
      // an input the registry cannot key at all cannot name an indexed agent.
      // It MUST NOT become the lookup value — that made a `/mcp/` request
      // answer with `/mcp`'s publishers, a different authorization question.
      // `getPublishersForAgentDetail` keys internally for the index (the
      // agent's key and its origin's key) and then restricts to the raw
      // `agent_url` spellings whose entry authorizes it, so it takes the URL
      // as the caller wrote it.
      if (!canonicalizeAgentUrl(rawAgentUrl)) {
        return res.status(400).json({ error: "Invalid agent_url after canonicalization" });
      }
      // The echo is the AdCP canonicalization of what was asked for (host
      // lowercased, default port and dot segments resolved) with the trailing
      // slash PRESERVED, so it never reads as a different agent than the one
      // that was matched. `?? rawAgentUrl` cannot normally fire — the gate
      // above already rejected anything unparseable.
      const agentUrl = specExactAgentUrl(rawAgentUrl) ?? rawAgentUrl;

      const sinceParam = typeof req.query.since === 'string' ? req.query.since : null;
      let since: Date | undefined;
      if (sinceParam) {
        const parsed = new Date(sinceParam);
        if (Number.isNaN(parsed.getTime())) {
          return res.status(400).json({ error: "Invalid `since` — expected ISO 8601 timestamp" });
        }
        since = parsed;
      }

      // status filter: repeated-key form per spec
      // (docs/aao/directory-api.mdx — `?status=authorized&status=revoked`).
      // The comma-separated single-value form is explicitly rejected with
      // 400 so callers don't silently get unexpected filter behavior when
      // a future enum value contains a comma. v1 enum: {authorized, revoked}.
      const rawStatus = req.query.status;
      let statusValues: string[];
      if (rawStatus === undefined) {
        statusValues = ['authorized'];
      } else if (Array.isArray(rawStatus)) {
        statusValues = rawStatus.filter((v): v is string => typeof v === 'string');
      } else if (typeof rawStatus === 'string') {
        if (rawStatus.includes(',')) {
          return res.status(400).json({
            error: "Invalid `status` encoding — repeat the key once per value (?status=authorized&status=revoked). The comma-separated form is not accepted.",
          });
        }
        statusValues = [rawStatus];
      } else {
        return res.status(400).json({ error: "Invalid `status` query parameter" });
      }
      const statusSet = new Set(statusValues.map(s => s.trim()).filter(Boolean));
      for (const s of statusSet) {
        if (s !== 'authorized' && s !== 'revoked') {
          return res.status(400).json({ error: `Invalid status value '${s}' — supported: authorized, revoked` });
        }
      }
      const includeRevoked = statusSet.has('revoked');
      const includeAuthorized = statusSet.has('authorized');

      // Cursor is opaque to consumers but encodes the last seen
      // publisher_domain ASC. URL-safe base64 of the domain string keeps
      // the wire shape opaque without needing a state table.
      let cursor = '';
      if (typeof req.query.cursor === 'string' && req.query.cursor.length > 0) {
        try {
          cursor = Buffer.from(req.query.cursor, 'base64url').toString('utf8');
        } catch {
          return res.status(400).json({ error: "Invalid cursor" });
        }
        // Defensive: cursor MUST be a domain-looking string. Reject anything
        // with control chars or whitespace to avoid SQL surprises (the query
        // uses it as a > comparison, but belt-and-braces).
        if (/[\s\x00-\x1f]/.test(cursor)) {
          return res.status(400).json({ error: "Invalid cursor" });
        }
      }

      const limitParam = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : NaN;
      const limit = Number.isFinite(limitParam) && limitParam > 0
        ? Math.min(limitParam, 1000)
        : 200;

      // include: repeated-key form (?include=properties), same encoding rule as status.
      // Comma-separated single-value form is rejected with 400.
      const rawInclude = req.query.include;
      let includePropertyIds = false;
      if (rawInclude !== undefined) {
        let includeValues: string[];
        if (Array.isArray(rawInclude)) {
          includeValues = rawInclude.filter((v): v is string => typeof v === 'string');
        } else if (typeof rawInclude === 'string') {
          if (rawInclude.includes(',')) {
            return res.status(400).json({
              error: "Invalid `include` encoding — repeat the key once per value (?include=properties). The comma-separated form is not accepted.",
            });
          }
          includeValues = [rawInclude];
        } else {
          return res.status(400).json({ error: "Invalid `include` query parameter" });
        }
        for (const v of includeValues) {
          if (v !== 'properties') {
            return res.status(400).json({ error: `Invalid include value '${v}' — supported: properties` });
          }
        }
        includePropertyIds = includeValues.includes('properties');
      }

      const federatedIndex = crawler.getFederatedIndex();

      // Fetch limit+1 so we can detect "more available" without a second query.
      // We also filter status server-side via includeRevoked in the DB call;
      // if the caller requested only `revoked`, drop rows whose status is
      // `authorized` in TS (small set, simpler than another SQL branch).
      const rawRows = await federatedIndex.getPublishersForAgentDetail(rawAgentUrl, {
        cursor,
        since,
        includeRevoked,
        includePropertyIds,
        limit: limit + 1,
      });

      const filtered = rawRows.filter(r => {
        if (r.status === 'authorized') return includeAuthorized;
        if (r.status === 'revoked') return includeRevoked;
        return false;
      });

      const hasMore = filtered.length > limit;
      const pageRows = hasMore ? filtered.slice(0, limit) : filtered;
      const nextCursor = hasMore
        ? Buffer.from(pageRows[pageRows.length - 1]!.publisher_domain, 'utf8').toString('base64url')
        : null;

      // 404 vs 200-empty: 404 means "directory has never indexed any
      // publisher referencing this agent_url at all"; 200+empty means
      // "indexed but no rows match the current filters / cursor page".
      // Only disambiguate when filters are at their defaults and the
      // current page is empty — otherwise an empty page is legitimate
      // and we skip the second probe.
      if (
        pageRows.length === 0
        && !cursor
        && !since
        && includeAuthorized
        && !includeRevoked
      ) {
        const everRows = await federatedIndex.getPublishersForAgentDetail(rawAgentUrl, {
          includeRevoked: true,
          limit: 1,
        });
        if (everRows.length === 0) {
          return res.status(404).json({
            error: "Agent has never been indexed by this directory",
            agent_url: agentUrl,
          });
        }
      }

      // Per-row freshness: prefer the publisher overlay's last_validated, fall
      // back to the authz edge's last_validated. Both NOT NULL in schema, but
      // the LEFT JOIN to publishers can produce NULL on rows where the child
      // hasn't been independently crawled (e.g., managed-network children
      // referenced only from the parent file). When BOTH are null, drop the
      // row from the response rather than invent a freshness value — silently
      // returning `new Date()` would lie to caching clients.
      const shaped: Array<{
        publisher_domain: string;
        discovery_method: 'direct' | 'authoritative_location' | 'ads_txt_managerdomain' | 'adagents_authoritative' | 'community_catalog';
        manager_domain: string | null;
        properties_authorized: number;
        property_count: number;
        properties_total: number;
        property_ids?: string[];
        signing_keys_pinned: boolean;
        status: 'authorized' | 'revoked';
        last_verified_at: string;
      }> = [];
      let newestValidation: Date | null = null;
      for (const r of pageRows) {
        const lastVerified = r.publisher_last_validated ?? r.authz_last_validated;
        if (!lastVerified) {
          // No freshness anchor for this row — skip rather than invent one.
          // Surfaces only when both the publisher overlay and the authz edge
          // are missing a timestamp, which shouldn't happen in steady state.
          logger.warn({ publisher_domain: r.publisher_domain, agent_url: agentUrl }, 'Skipping publisher row with no last_validated timestamp');
          continue;
        }
        if (!newestValidation || lastVerified > newestValidation) {
          newestValidation = lastVerified;
        }
        // discovery_method comes from publishers.discovery_method (migration
        // 470 backfilled 'direct' for legacy rows). NULL here means the
        // publisher overlay has no row — surface 'direct' only when there's
        // no manager_domain (consistent with the backfill semantics);
        // otherwise we'd silently mint direct-discovery provenance for a
        // managed-network row, which is the strongest trust profile. Skip
        // ambiguous rows.
        let discoveryMethod: 'direct' | 'authoritative_location' | 'ads_txt_managerdomain' | 'adagents_authoritative' | 'community_catalog';
        if (r.discovery_method) {
          discoveryMethod = r.discovery_method;
        } else if (!r.manager_domain) {
          discoveryMethod = 'direct';
        } else {
          logger.warn({ publisher_domain: r.publisher_domain, agent_url: agentUrl, manager_domain: r.manager_domain }, 'Skipping publisher row with null discovery_method but non-null manager_domain');
          continue;
        }
        shaped.push({
          publisher_domain: r.publisher_domain,
          discovery_method: discoveryMethod,
          manager_domain: r.manager_domain,
          properties_authorized: r.properties_authorized,
          // The directory is read without version negotiation: 4.0 names the
          // count property_count, and 3.x readers keep properties_total until
          // 5.0 (#8902).
          property_count: r.properties_total,
          properties_total: r.properties_total,
          ...(includePropertyIds ? { property_ids: r.property_ids ?? [] } : {}),
          signing_keys_pinned: r.signing_keys_pinned,
          status: r.status,
          last_verified_at: lastVerified.toISOString(),
        });
      }

      // directory_indexed_at echoes the freshest per-publisher timestamp in
      // the page. On empty pages we have no anchor — omit the field in the
      // body and surface a header instead. (Schema marks it required, but
      // empty results render the strict freshness anchor meaningless;
      // sending `new Date()` would lie. Follow-up: spec amendment to make
      // optional on empty pages.)
      const etagInput = JSON.stringify({
        agent_url: agentUrl,
        cursor,
        since: since?.toISOString() ?? null,
        status: Array.from(statusSet).sort().join(','),
        include: includePropertyIds ? 'properties' : '',
        limit,
        rows: shaped.map(r => `${r.publisher_domain}|${r.status}|${r.last_verified_at}|${r.properties_authorized}|${r.property_count}|${r.signing_keys_pinned}|${(r.property_ids ?? []).join(',')}`),
      });
      const etag = `"${createHash('sha256').update(etagInput).digest('hex').slice(0, 32)}"`;

      // Cache-Control belongs on every response, including 304s — caches
      // need it to refresh their freshness heuristics even when the body
      // is empty.
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'public, max-age=60');

      const ifNoneMatch = req.headers['if-none-match'];
      if (typeof ifNoneMatch === 'string' && ifNoneMatch === etag) {
        return res.status(304).end();
      }

      return res.json({
        agent_url: agentUrl,
        directory_indexed_at: newestValidation ? newestValidation.toISOString() : null,
        publishers: shaped,
        next_cursor: nextCursor,
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Agent → publishers inverse lookup failed");
      return res.status(500).json({ error: "Agent → publishers inverse lookup failed" });
    }
  };

  // Legacy path (router mounted at /api in http.ts → /api/v1/agents/...).
  router.get("/v1/agents/:encodedUrl/publishers", registryReadRateLimiter, agentPublishersHandler);

  // Spec-conformant path: mounted at /v1 in http.ts → /v1/agents/...
  // (adcp#4924). Keeps /api/v1/... working for backward compat.
  const v1AgentsRouter = Router();
  v1AgentsRouter.get("/agents/:encodedUrl/publishers", registryReadRateLimiter, agentPublishersHandler);

  router.post("/registry/validate/product-authorization", async (req, res) => {
    try {
      const federatedIndex = crawler.getFederatedIndex();
      const { agent_url, publisher_properties } = req.body;

      if (!agent_url) {
        return res.status(400).json({ error: "Missing required field: agent_url" });
      }

      if (!publisher_properties || !Array.isArray(publisher_properties)) {
        return res.status(400).json({ error: "Missing required field: publisher_properties (array of selectors)" });
      }

      const result = await federatedIndex.validateAgentForProduct(agent_url, publisher_properties);
      res.json({
        agent_url,
        ...result,
        validation_scope: "publisher_properties_only",
        checked_at: new Date().toISOString(),
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Product authorization validation failed");
      res.status(500).json({ error: "Product authorization validation failed" });
    }
  });

  router.post("/registry/verify/supply-path", registryReadRateLimiter, async (req, res) => {
    try {
      const parsed = VerifySupplyPathRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid request", issues: parsed.error.issues });
      }
      const ownerDomain = supplyPathDomain(parsed.data.owner_domain);
      const hostDomain = supplyPathDomain(parsed.data.host_domain);
      if (!ownerDomain || !hostDomain || !supplyPathAgentIdentity(parsed.data.agent_url)) {
        return res.status(400).json({ error: "owner_domain, host_domain, and agent_url must be valid publisher and HTTPS agent identities" });
      }

      const [ownerSnapshot, hostSnapshot] = await Promise.all([
        publisherDb.getSupplyPathSnapshot(ownerDomain), publisherDb.getSupplyPathSnapshot(hostDomain),
      ]);
      const [owner, host] = await Promise.all([
        supplyPathSnapshotEvidence(ownerDomain, ownerSnapshot),
        supplyPathSnapshotEvidence(hostDomain, hostSnapshot),
      ]);
      const input: SupplyPathInput = {
        ownerDomain, hostDomain, agentUrl: parsed.data.agent_url, collectionId: parsed.data.collection_id,
        ownerManifest: owner.manifest, hostManifest: host.manifest, hostInventoryPartnerDomains: null,
        heldRevocations: { owner: owner.held, host: host.held }, requireExplicitHostPublisherDomain: host.explicitPublisher, requireExplicitOwnerPublisherDomain: owner.explicitPublisher,
      };
      let verdict = verifySupplyPath(input);
      if (verdict.legs.host_authorization.ok) {
        verdict = verifySupplyPath({ ...input, inventoryPartnerDomainEvaluated: false });
      } else if (verdict.legs.host_authorization.failure !== 'evaluation_limit_exceeded') {
        verdict = verifySupplyPath({ ...input, hostInventoryPartnerDomainsByFile: await fetchHostInventoryPartnerDomains(input) });
      }

      res.json({
        ...verdict,
        owner_domain: ownerDomain,
        host_domain: hostDomain,
        agent_url: parsed.data.agent_url,
        ...(parsed.data.collection_id !== undefined ? { collection_id: parsed.data.collection_id } : {}),
        sources: {
          owner_adagents_url: `https://${ownerDomain}/.well-known/adagents.json`,
          host_adagents_url: `https://${hostDomain}/.well-known/adagents.json`,
          cached: true,
          owner_fetched_at: ownerSnapshot.fetchedAt?.toISOString() ?? null,
          host_fetched_at: hostSnapshot.fetchedAt?.toISOString() ?? null,
          owner_resolved_url: ownerSnapshot.resolvedUrl,
          host_resolved_url: hostSnapshot.resolvedUrl,
        },
        checked_at: new Date().toISOString(),
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Supply-path verification failed");
      res.status(500).json({ error: "Supply-path verification failed" });
    }
  });

  router.post("/registry/expand/product-identifiers", async (req, res) => {
    try {
      const federatedIndex = crawler.getFederatedIndex();
      const { agent_url, publisher_properties } = req.body;

      if (!agent_url) {
        return res.status(400).json({ error: "Missing required field: agent_url" });
      }

      if (!publisher_properties || !Array.isArray(publisher_properties)) {
        return res.status(400).json({ error: "Missing required field: publisher_properties (array of selectors)" });
      }

      const expandedProperties = await federatedIndex.expandPublisherPropertiesToIdentifiers(agent_url, publisher_properties);

      const allIdentifiers: Array<{ type: string; value: string; property_id: string; publisher_domain: string }> = [];
      for (const prop of expandedProperties) {
        for (const identifier of prop.identifiers) {
          allIdentifiers.push({
            type: identifier.type,
            value: identifier.value,
            property_id: prop.property_id,
            publisher_domain: prop.publisher_domain,
          });
        }
      }

      res.json({
        agent_url,
        properties: expandedProperties,
        identifiers: allIdentifiers,
        property_count: expandedProperties.length,
        identifier_count: allIdentifiers.length,
        generated_at: new Date().toISOString(),
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Property expansion failed");
      // codeql[js/user-controlled-bypass] - static error message, no user input in response
      res.status(500).json({ error: "Property expansion failed" });
    }
  });

  router.get("/registry/validate/property-authorization", async (req, res) => {
    try {
      const federatedIndex = crawler.getFederatedIndex();
      const { agent_url, identifier_type, identifier_value } = req.query;

      if (!agent_url || !identifier_type || !identifier_value) {
        return res.status(400).json({ error: "Missing required query params: agent_url, identifier_type, identifier_value" });
      }

      const result = await federatedIndex.isPropertyAuthorizedForAgent(
        agent_url as string,
        identifier_type as string,
        identifier_value as string
      );

      res.json({
        agent_url,
        identifier_type,
        identifier_value,
        ...result,
        checked_at: new Date().toISOString(),
      });
    } catch (error) {
      logger.error({ err: error, path: req.path }, "Property authorization check failed");
      res.status(500).json({ error: "Property authorization check failed" });
    }
  });

  // ── Agent Probing ─────────────────────────────────────────────

  router.get("/public/discover-agent", async (req, res) => {
    const { url } = req.query;

    if (!url || typeof url !== "string") {
      return res.status(400).json({ error: "URL is required" });
    }

    try {
      const client = new SingleAgentClient({
        id: "discovery",
        name: "discovery-client",
        agent_uri: url,
        protocol: "mcp",
      }, withSdkSafeTransport({}));

      const agentInfo = await client.getAgentInfo();
      const tools = agentInfo.tools || [];

      // Diagnostic agent-type inference. Shared helper between this
      // endpoint and the equivalent in http.ts so polarity stays in sync
      // across both. Pre-#3540 returned 'buying' for sales-tool exposure;
      // #3774 corrected polarity and consolidated.
      const agentType = inferDiagnosticAgentType(
        tools.map((t: { name: string }) => t.name),
      );

      const hostname = new URL(url).hostname;
      const agentName = agentInfo.name && agentInfo.name !== "discovery-client" ? agentInfo.name : hostname;

      const protocols: string[] = [agentInfo.protocol];
      if (agentInfo.protocol === "mcp" && await hasA2AAgentCard(url)) {
        protocols.push("a2a");
      }

      let stats: { format_count?: number; product_count?: number; publisher_count?: number } = {};

      if (agentType === "creative") {
        try {
          const capabilityClient = new AdCPClient([{
            id: "creative-capability-discovery",
            name: "Creative capability discovery",
            agent_uri: url,
            protocol: "mcp",
          }], withSdkSafeTransport({})).agent("creative-capability-discovery");
          const result = await capabilityClient.getAdcpCapabilities({}, undefined, { timeout: 10_000 });
          const creative = (result.data as Record<string, unknown> | undefined)?.creative as Record<string, unknown> | undefined;
          stats.format_count = Array.isArray(creative?.supported_formats) ? creative.supported_formats.length : 0;
        } catch (statsError) {
          logger.debug({ err: statsError, url }, "Failed to fetch creative formats");
          stats.format_count = 0;
        }
      } else if (agentType === "sales") {
        stats.product_count = 0;
        stats.publisher_count = 0;
        try {
          const result = await client.getProducts({
            idempotency_key: randomUUID(),
            buying_mode: 'wholesale',
          });
          if (result.data?.products) {
            stats.product_count = result.data.products.length;
          }
        } catch (statsError) {
          logger.debug({ err: statsError, url }, "Failed to fetch products");
        }
      }

      const publicTools = tools.map(({ name, description }: { name: string; description?: string }) => ({ name, description }));
      return res.json({ name: agentName, description: agentInfo.description, protocols, type: agentType, tools_count: publicTools.length, tools: publicTools, stats });
    } catch (error) {
      logger.warn({ err: error, url }, "Public agent discovery error");

      if (error instanceof Error && error.name === "TimeoutError") {
        return res.status(504).json({ error: "Connection timeout", message: "Agent did not respond within 10 seconds" });
      }

      return res.status(500).json({ error: "Agent discovery failed" });
    }
  });

  const PUBLIC_AGENT_RESPONSE_BYTES = 1024 * 1024;
  const PUBLIC_AGENT_OUTPUT_BYTES = 512 * 1024;
  const PUBLIC_AGENT_TIMEOUT_MS = 10_000;
  const PUBLIC_AGENT_MAX_ITEMS = 200;

  function publicAgentTransportOptions() {
    return withSdkSafeTransport({
      transport: {
        maxResponseBytes: PUBLIC_AGENT_RESPONSE_BYTES,
        requestTimeoutMs: PUBLIC_AGENT_TIMEOUT_MS,
      },
    });
  }

  function boundedString(value: unknown, maxLength: number): string | undefined {
    return typeof value === "string" && value.length > 0
      ? value.slice(0, maxLength)
      : undefined;
  }

  function assertPublicAgentOutputSize(payload: unknown): void {
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > PUBLIC_AGENT_OUTPUT_BYTES) {
      throw new Error("Public agent discovery payload exceeds output limit");
    }
  }

  function normalizePublicProperties(rawProperties: unknown[]): Array<Record<string, unknown>> {
    return rawProperties.slice(0, PUBLIC_AGENT_MAX_ITEMS).flatMap(value => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return [];
      const property = value as Record<string, unknown>;
      const identifier = boundedString(property.identifier, 512);
      const domain = boundedString(property.domain, 253);
      if (!identifier && !domain) return [];

      const tags = Array.isArray(property.tags)
        ? property.tags
          .slice(0, 20)
          .map(tag => boundedString(tag, 64))
          .filter((tag): tag is string => Boolean(tag))
        : undefined;

      return [{
        ...(identifier && { identifier }),
        ...(domain && { domain }),
        type: boundedString(property.type, 64) ?? "domain",
        ...(boundedString(property.country, 64) && { country: boundedString(property.country, 64) }),
        ...(boundedString(property.description, 2_000) && { description: boundedString(property.description, 2_000) }),
        ...(tags?.length && { tags }),
        // Verification is registry-owned. Never trust peer-supplied verified,
        // verification_url, or verification_error fields on this proxy.
      }];
    });
  }

  function projectLegacyFormatsForPublicDiscovery(legacyFormats: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
    return legacyFormats.slice(0, PUBLIC_AGENT_MAX_ITEMS).flatMap((legacyFormat, index) => {
      const reviewedProjection = buildCreativeCapabilities([legacyFormat]);
      if (reviewedProjection.length > 0) return reviewedProjection;

      const formatId = legacyFormat.format_id && typeof legacyFormat.format_id === "object"
        ? boundedString((legacyFormat.format_id as Record<string, unknown>).id, 256)
        : undefined;
      const rawAssets = Array.isArray(legacyFormat.assets) ? legacyFormat.assets : [];
      const assets = rawAssets.filter((asset): asset is Record<string, unknown> =>
        Boolean(asset && typeof asset === "object" && !Array.isArray(asset))
      );
      const imageAsset = assets.find(asset => asset.asset_type === "image");
      const requirements = imageAsset?.requirements && typeof imageAsset.requirements === "object"
        ? imageAsset.requirements as Record<string, unknown>
        : undefined;
      const minWidth = requirements?.min_width;
      const maxWidth = requirements?.max_width;
      const minHeight = requirements?.min_height;
      const maxHeight = requirements?.max_height;
      const hasFixedImageSize = typeof minWidth === "number"
        && minWidth === maxWidth
        && typeof minHeight === "number"
        && minHeight === maxHeight;

      // The legacy `type: display` catalog shape used by 3.1 sellers does
      // not carry the optional `canonical` annotation. A concrete image
      // asset is enough to project it safely for this read-only UI.
      if (!imageAsset) return [];
      const stableId = (formatId ?? `legacy_${index + 1}`)
        .replace(/[^a-zA-Z0-9_-]/g, "_")
        .slice(0, 256);
      return [{
        capability_id: `preview_${stableId}`,
        operations: ["preview"],
        ...(boundedString(legacyFormat.name, 512) && { description: boundedString(legacyFormat.name, 512) }),
        format: {
          format_kind: "image",
          params: hasFixedImageSize ? { width: minWidth, height: minHeight } : {},
        },
      }];
    });
  }

  router.get("/public/agent-formats", registryReadRateLimiter, async (req, res) => {
    const { url } = req.query;

    if (!url || typeof url !== "string") {
      return res.status(400).json({ error: "URL is required" });
    }

    try {
      const capabilityClient = new AdCPClient([{
        id: "creative-capability-discovery",
        name: "Creative capability discovery",
        agent_uri: url,
        protocol: "mcp",
      }], publicAgentTransportOptions()).agent("creative-capability-discovery");
      let formats: unknown[] = [];
      let capabilityError: unknown;

      try {
        const result = await capabilityClient.getAdcpCapabilities({}, undefined, { timeout: 10_000 });
        const creative = (result.data as Record<string, unknown> | undefined)?.creative;
        formats = creative
          ? (await sanitizeCreativeCapabilities(creative)).supported_formats
          : [];
      } catch (error) {
        capabilityError = error;
        logger.debug({ err: error, url }, "Canonical creative capability discovery failed; trying legacy formats");
      }

      if (formats.length === 0) {
        try {
          const legacyResult = await capabilityClient.listCreativeFormatsLegacy(
            {},
            undefined,
            { timeout: PUBLIC_AGENT_TIMEOUT_MS },
          );
          if (!legacyResult.success) {
            throw new Error(legacyResult.error || "Legacy creative format discovery failed");
          }
          const legacyData = legacyResult.data as unknown;
          const legacyFormats = Array.isArray(legacyData)
            ? legacyData
            : legacyData && typeof legacyData === "object" && Array.isArray((legacyData as Record<string, unknown>).formats)
              ? (legacyData as { formats: unknown[] }).formats
              : [];
          const projectedFormats = projectLegacyFormatsForPublicDiscovery(
            legacyFormats.filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object" && !Array.isArray(entry))),
          );
          const projectedPreviewIds = projectedFormats
            .map(entry => entry.capability_id)
            .filter((id): id is string => typeof id === "string");
          formats = (await sanitizeCreativeCapabilities({
            supported_formats: projectedFormats,
            ...(projectedPreviewIds.length === 0 ? {} : {
              preview: {
                routes: projectedPreviewIds.map(capability_id => ({
                  capability_id,
                  rendering_origin: "agent_approximation",
                })),
              },
            }),
          })).supported_formats;
        } catch (error) {
          if (capabilityError) throw error;
          logger.debug({ err: error, url }, "Legacy creative format discovery failed");
        }
      }

      const payload = {
        success: true,
        formats,
      };
      assertPublicAgentOutputSize(payload);
      return res.json(payload);
    } catch (error) {
      logger.warn({ err: error, url }, "Agent formats fetch failed");

      if (error instanceof Error && error.name === "TimeoutError") {
        return res.status(504).json({ error: "Connection timeout", message: "Agent did not respond within the timeout period" });
      }

      return res.status(502).json({ error: "Failed to fetch formats" });
    }
  });

  router.get("/public/agent-publishers", registryReadRateLimiter, async (req, res) => {
    const { url } = req.query;

    if (!url || typeof url !== "string") {
      return res.status(400).json({ error: "URL is required" });
    }

    try {
      const client = new SingleAgentClient({
        id: "publisher-discovery",
        name: "publisher-discovery-client",
        agent_uri: url,
        protocol: "mcp",
      }, publicAgentTransportOptions());
      const result = await client.executeTaskLegacy(
        "list_authorized_properties",
        {},
        undefined,
        { timeout: PUBLIC_AGENT_TIMEOUT_MS },
      );
      if (!result.success) {
        throw new Error(result.error || "Publisher discovery failed");
      }
      const data = result.data as unknown;
      const rawProperties = Array.isArray(data)
        ? data
        : data && typeof data === "object" && Array.isArray((data as Record<string, unknown>).properties)
          ? (data as { properties: unknown[] }).properties
          : data && typeof data === "object" && Array.isArray((data as Record<string, unknown>).publisher_domains)
            ? (data as { publisher_domains: string[] }).publisher_domains.map(domain => ({
                identifier: domain,
                domain,
                type: "domain",
              }))
            : [];
      const properties = normalizePublicProperties(rawProperties);

      const payload = { success: true, properties };
      assertPublicAgentOutputSize(payload);
      return res.json(payload);
    } catch (error) {
      logger.warn({ err: error, url }, "Agent publishers fetch failed");

      if (error instanceof Error && error.name === "TimeoutError") {
        return res.status(504).json({ error: "Connection timeout", message: "Agent did not respond within the timeout period" });
      }

      return res.status(502).json({ error: "Failed to fetch publishers" });
    }
  });

  router.get("/public/agent-products", registryReadRateLimiter, async (req, res) => {
    const { url } = req.query;

    if (!url || typeof url !== "string") {
      return res.status(400).json({ error: "URL is required" });
    }

    try {
      const client = new SingleAgentClient({
        id: "products-discovery",
        name: "products-discovery-client",
        agent_uri: url,
        protocol: "mcp",
      }, publicAgentTransportOptions());

      const result = await client.getProducts(
        {
          idempotency_key: randomUUID(),
          buying_mode: 'wholesale',
        },
        undefined,
        { timeout: PUBLIC_AGENT_TIMEOUT_MS },
      );
      const products = (result.data?.products || []).slice(0, PUBLIC_AGENT_MAX_ITEMS);

      const payload = {
        success: true,
        products: products.map((p: any) => ({
          product_id: boundedString(p.product_id, 512),
          name: boundedString(p.name, 512),
          description: boundedString(p.description, 2_000),
          property_type: boundedString(p.property_type, 128),
          property_name: boundedString(p.property_name, 512),
          pricing_model: boundedString(p.pricing_model, 128),
          base_rate: p.base_rate,
          currency: boundedString(p.currency, 16),
          format_options: Array.isArray(p.format_options) ? p.format_options.slice(0, 50) : undefined,
          delivery_channels: Array.isArray(p.delivery_channels) ? p.delivery_channels.slice(0, 50) : undefined,
          targeting_capabilities: Array.isArray(p.targeting_capabilities) ? p.targeting_capabilities.slice(0, 100) : undefined,
        })),
      };
      assertPublicAgentOutputSize(payload);
      return res.json(payload);
    } catch (error) {
      logger.warn({ err: error, url }, "Agent products fetch failed");

      if (error instanceof Error && error.name === "TimeoutError") {
        return res.status(504).json({ error: "Connection timeout", message: "Agent did not respond within the timeout period" });
      }

      // The SDK refuses before dispatch when the seller doesn't declare
      // wholesale buying or requires a buyer account for product discovery.
      // That is the seller's declared policy, not an agent failure.
      if (error instanceof UnsupportedBuyingModeError || error instanceof AccountRequiredError) {
        return res.status(422).json({
          error: "Product browsing not supported",
          message: "This agent does not offer public product browsing; it requires a campaign brief or a buyer account.",
        });
      }

      return res.status(502).json({ error: "Failed to fetch products" });
    }
  });

  router.get("/public/validate-publisher", async (req, res) => {
    const { domain } = req.query;

    if (!domain || typeof domain !== "string") {
      return res.status(400).json({ error: "Domain is required" });
    }

    try {
      const result = await adagentsManager.validateDomain(domain);
      const stats = extractPublisherStats(result);

      return res.json({
        valid: result.valid,
        domain: result.domain,
        url: result.url,
        discovery_method: result.discovery_method,
        manager_domain: result.manager_domain ?? undefined,
        agent_count: stats.agentCount,
        property_count: stats.propertyCount,
        property_type_counts: stats.propertyTypeCounts,
        tag_count: stats.tagCount,
        errors: result.errors,
        warnings: result.warnings,
      });
    } catch (error) {
      logger.error({ err: error, domain }, "Public publisher validation error");

      return res.status(500).json({ error: "Publisher validation failed" });
    }
  });

  // ── Brand hosting: serve brand.json for hosted members ─────────
  // Public endpoint — target of authoritative_location pointer files.
  // Members place {"authoritative_location":"<this URL>"} at /.well-known/brand.json.

  // brand.json served at /brands/:domain/brand.json (in http.ts, not here)

  // ── Brand setup: link member to brand registry ───────────────────
  // Creates (or updates) a hosted brand entry and links it to the authenticated member's profile.
  // Returns the pointer snippet for the member to place at /.well-known/brand.json on their domain.

  const setupBrandMiddleware = authMiddleware ? [authMiddleware, brandCreationRateLimiter] : [brandCreationRateLimiter];

  router.post("/brands/setup-my-brand", ...setupBrandMiddleware, async (req, res) => {
    const { brand_name, logo_url, brand_color, brand_json } = req.body;
    const rawDomain = req.body.domain as string;

    if (!rawDomain || typeof rawDomain !== "string") {
      return res.status(400).json({ error: "domain is required" });
    }
    if (!brand_name || typeof brand_name !== "string") {
      return res.status(400).json({ error: "brand_name is required" });
    }
    if (
      brand_json !== undefined
      && (typeof brand_json !== "object" || brand_json === null || Array.isArray(brand_json))
    ) {
      return res.status(400).json({ error: "brand_json must be a JSON object" });
    }
    if (brand_json !== undefined && JSON.stringify(brand_json).length > 100 * 1024) {
      return res.status(400).json({ error: "brand_json exceeds maximum size (100KB)" });
    }

    const normalizedLogoUrl = logo_url === undefined ? undefined : normalizeBrandLogoUrl(logo_url);
    if (logo_url !== undefined && normalizedLogoUrl === null) {
      return res.status(400).json({ error: "logo_url must be an absolute HTTPS URL without credentials" });
    }
    if (brand_color !== undefined && !isValidBrandColor(brand_color)) {
      return res.status(400).json({ error: "brand_color must use #RRGGBB format" });
    }

    const domain = extractDomain(rawDomain).replace(/^www\./, "");

    const domainPattern = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
    if (!domainPattern.test(domain)) {
      return res.status(400).json({ error: "Invalid domain format" });
    }

    if (brand_json !== undefined) {
      const brandingError = validateBrandManifestBranding(domain, brand_json as Record<string, unknown>);
      if (brandingError === "unsafe_logo") {
        return res.status(400).json({ error: "brand_json logo URLs must be absolute HTTPS URLs without credentials" });
      }
      if (brandingError === "unsafe_color") {
        return res.status(400).json({ error: "brand_json primary brand color must use #RRGGBB format" });
      }
      if (brandingError === "invalid_brand_data") {
        return res.status(400).json({ error: "brand_json contains invalid brand data" });
      }
    }

    try {
      // Check whether brand.json is already live on their domain
      let hasBrandJson = false;
      try {
        const validation = await brandManager.validateDomain(domain);
        hasBrandJson = validation.valid;
      } catch {
        // Validation failure is non-fatal — domain just doesn't have brand.json yet
      }

      // Look up the user's primary org once — used for both hosted brand creation and profile linking
      const orgId = await resolvePrimaryOrganization(req.user!.id);

      // Verify the requested domain belongs to this org (matches a WorkOS-verified domain or subdomain).
      // Skipped in dev mode (DEV_USER_EMAIL set) since dev orgs are not in WorkOS.
      const devMode = !!(process.env.DEV_USER_EMAIL && process.env.DEV_USER_ID);
      if (!devMode && !orgId) {
        return res.status(403).json({
          error: 'A verified organization is required to set up a brand',
        });
      }
      if (!devMode) {
        const orgDomainsResult = await query<{ domain: string }>(
          'SELECT domain FROM organization_domains WHERE workos_organization_id = $1 AND verified = true',
          [orgId]
        );
        const orgDomains = orgDomainsResult.rows.map(r => r.domain.toLowerCase());
        const domainBelongsToOrg = orgDomains.some(
          od => domain === od || domain.endsWith(`.${od}`)
        );
        if (!domainBelongsToOrg) {
          return res.status(403).json({
            error: 'This domain is not associated with your organization',
          });
        }
      }

      // Only create a hosted entry if they don't already self-host brand.json
      if (!hasBrandJson) {
        const discovered = await brandDb.getDiscoveredBrandByDomain(domain);

        // If the community has already built out approved brand data, adopt it directly.
        // Otherwise build a minimal entry from the request params.
        let brandJson: Record<string, unknown>;
        const manifest = discovered?.brand_manifest as Record<string, unknown> | undefined;
        const canAdoptDiscoveredManifest = !!(
          manifest
          && discovered!.review_status !== 'pending'
          && typeof manifest.house === 'object'
          && manifest.house !== null
          && validateBrandManifestBranding(domain, manifest) === null
        );
        if (brand_json) {
          brandJson = brand_json as Record<string, unknown>;
        } else if (canAdoptDiscoveredManifest) {
          brandJson = manifest;
        } else {
          const brandId = brand_name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
          const brandEntry: Record<string, unknown> = {
            id: brandId,
            keller_type: 'master',
            names: [{ en: brand_name }],
          };
          if (normalizedLogoUrl) brandEntry.logos = [{ url: normalizedLogoUrl }];
          if (brand_color) brandEntry.colors = { primary: brand_color };
          brandJson = {
            house: { domain, name: brand_name },
            brands: [brandEntry],
          };
        }

        const existing = await brandDb.getHostedBrandByDomain(domain);
        if (existing) {
          // Only lock once domain_verified=true — unverified claims can be overwritten.
          // A verified domain with no org (e.g. crawler-verified before setup) is also locked.
          if (existing.domain_verified && existing.workos_organization_id !== orgId) {
            return res.status(403).json({ error: 'This domain is managed by another organization' });
          }
          // Update org attribution alongside brand data — keeps ownership current when
          // an unverified entry is overwritten. WorkOS organization_domains uniqueness
          // ensures only one org can hold a given domain, so this is safe.
          await brandDb.updateHostedBrand(existing.id, {
            brand_json: brandJson,
            workos_organization_id: orgId || undefined,
          });
        } else {
          await brandDb.createHostedBrand({
            workos_organization_id: orgId || undefined,
            created_by_user_id: req.user!.id,
            created_by_email: req.user!.email,
            brand_domain: domain,
            brand_json: brandJson,
            is_public: true,
          });
        }
      }

      // Brand→org attribution lives on `brands.workos_organization_id`
      // (set above on create/update). Stage 3 of #4159 owns the canonical
      // setPrimaryDomain writer for `organization_domains.is_primary`.

      const hostedBrandJsonUrl = aaoHostedBrandJsonUrl(domain);
      const pointerSnippet = JSON.stringify(
        { authoritative_location: hostedBrandJsonUrl },
        null,
        2
      );

      return res.json({
        domain,
        has_brand_json: hasBrandJson,
        hosted_brand_json_url: hostedBrandJsonUrl,
        pointer_snippet: pointerSnippet,
      });
    } catch (error) {
      logger.error({ err: error, domain }, "Failed to set up brand");
      return res.status(500).json({ error: "Failed to set up brand" });
    }
  });

  // ── Policy Registry ────────────────────────────────────────────

  router.get("/policies/registry", async (req, res) => {
    try {
      const options: policiesDb.ListPoliciesOptions = {
        search: req.query.search as string,
        category: req.query.category as any,
        enforcement: req.query.enforcement as any,
        jurisdiction: req.query.jurisdiction as string,
        policy_category: typeof (req.query.policy_category ?? req.query.vertical) === 'string'
          ? (req.query.policy_category ?? req.query.vertical) as string : undefined,
        domain: req.query.domain as string,
        limit: req.query.limit ? Math.min(parseInt(req.query.limit as string), 1000) : undefined,
        offset: parseInt(req.query.offset as string) || 0,
      };

      const { policies, total, regulation, standard } = await policiesDb.listPolicies(options);

      return res.json({ policies, stats: { total, regulation, standard } });
    } catch (error) {
      logger.error({ error }, "Failed to list policies");
      return res.status(500).json({ error: "Failed to list policies" });
    }
  });

  router.get("/policies/resolve", async (req, res) => {
    try {
      const policyId = req.query.policy_id as string;
      if (!policyId) {
        return res.status(400).json({ error: "policy_id parameter required" });
      }
      const version = req.query.version as string | undefined;
      const policy = await policiesDb.resolvePolicy(policyId, version);
      if (!policy) {
        return res.status(404).json({ error: "Policy not found", policy_id: policyId });
      }
      return res.json(policy);
    } catch (error) {
      logger.error({ error }, "Failed to resolve policy");
      return res.status(500).json({ error: "Failed to resolve policy" });
    }
  });

  router.post("/policies/resolve/bulk", bulkResolveRateLimiter, async (req, res) => {
    try {
      const { policy_ids } = req.body;
      if (!Array.isArray(policy_ids) || policy_ids.length === 0) {
        return res.status(400).json({ error: "policy_ids array required" });
      }
      if (policy_ids.length > 100) {
        return res.status(400).json({ error: "Maximum 100 policy IDs per request" });
      }
      const results = await policiesDb.bulkResolve(policy_ids);
      return res.json({ results });
    } catch (error) {
      logger.error({ error }, "Failed to bulk resolve policies");
      return res.status(500).json({ error: "Failed to bulk resolve policies" });
    }
  });

  router.get("/policies/history", async (req, res) => {
    try {
      const policyId = req.query.policy_id as string;
      if (!policyId) {
        return res.status(400).json({ error: "policy_id parameter required" });
      }
      const rawLimit = parseInt(req.query.limit as string, 10);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 20;
      const rawOffset = parseInt(req.query.offset as string, 10);
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

      const { revisions, total } = await policiesDb.getPolicyHistory(policyId, { limit, offset });

      if (total === 0) {
        const policy = await policiesDb.resolvePolicy(policyId);
        if (!policy) {
          return res.status(404).json({ error: "Policy not found", policy_id: policyId });
        }
      }

      return res.json({
        policy_id: policyId,
        total,
        revisions: revisions.map((r) => ({
          revision_number: r.revision_number,
          editor_name: publicEditorName(r.editor_name) ?? "system",
          edit_summary: r.edit_summary,
          is_rollback: r.is_rollback,
          rolled_back_to: r.rolled_back_to,
          created_at: r.created_at.toISOString(),
        })),
      });
    } catch (error) {
      logger.error({ error }, "Failed to get policy history");
      return res.status(500).json({ error: "Failed to get policy history" });
    }
  });

  const policySaveMiddleware = authMiddleware ? [authMiddleware, brandCreationRateLimiter] : [brandCreationRateLimiter];

  router.post("/policies/save", ...policySaveMiddleware, async (req, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "Authentication required to save policies" });
      }

      const { policy_id, version, name, category, enforcement, policy: policyText } = req.body;

      if (!policy_id || typeof policy_id !== "string") {
        return res.status(400).json({ error: "policy_id is required" });
      }
      if (!version || typeof version !== "string") {
        return res.status(400).json({ error: "version is required" });
      }
      if (!name || typeof name !== "string") {
        return res.status(400).json({ error: "name is required" });
      }
      if (!["regulation", "standard"].includes(category)) {
        return res.status(400).json({ error: "category must be 'regulation' or 'standard'" });
      }
      if (!["must", "should", "may"].includes(enforcement)) {
        return res.status(400).json({ error: "enforcement must be 'must', 'should', or 'may'" });
      }
      if (!policyText || typeof policyText !== "string") {
        return res.status(400).json({ error: "policy text is required" });
      }

      const policyIdPattern = /^[a-z][a-z0-9_]*$/;
      if (!policyIdPattern.test(policy_id)) {
        return res.status(400).json({ error: "policy_id must be lowercase alphanumeric with underscores" });
      }

      // Validate source_url scheme to prevent XSS via javascript: URIs
      if (req.body.source_url && typeof req.body.source_url === "string") {
        if (!/^https?:\/\//i.test(req.body.source_url)) {
          return res.status(400).json({ error: "source_url must use http:// or https:// scheme" });
        }
      }

      // Bridge deprecated field name: verticals → policy_categories
      if (req.body.verticals !== undefined && req.body.policy_categories === undefined) {
        req.body.policy_categories = req.body.verticals;
      }

      // Validate JSONB array fields
      if (req.body.jurisdictions !== undefined && !Array.isArray(req.body.jurisdictions)) {
        return res.status(400).json({ error: "jurisdictions must be an array" });
      }
      if (req.body.policy_categories !== undefined) {
        if (!Array.isArray(req.body.policy_categories)) {
          return res.status(400).json({ error: "policy_categories must be an array" });
        }
        if (!req.body.policy_categories.every((v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 100)) {
          return res.status(400).json({ error: "policy_categories must be an array of non-empty strings" });
        }
      }
      if (req.body.channels !== undefined && req.body.channels !== null && !Array.isArray(req.body.channels)) {
        return res.status(400).json({ error: "channels must be an array" });
      }
      if (req.body.governance_domains !== undefined && !Array.isArray(req.body.governance_domains)) {
        return res.status(400).json({ error: "governance_domains must be an array" });
      }
      if (req.body.region_aliases !== undefined && (typeof req.body.region_aliases !== "object" || Array.isArray(req.body.region_aliases))) {
        return res.status(400).json({ error: "region_aliases must be an object" });
      }
      if (req.body.exemplars !== undefined && (typeof req.body.exemplars !== "object" || Array.isArray(req.body.exemplars))) {
        return res.status(400).json({ error: "exemplars must be an object" });
      }

      const { policy: saved, revision_number } = await policiesDb.savePolicy(
        {
          policy_id,
          version,
          name,
          description: req.body.description,
          category,
          enforcement,
          jurisdictions: req.body.jurisdictions,
          region_aliases: req.body.region_aliases,
          policy_categories: req.body.policy_categories,
          channels: req.body.channels,
          effective_date: req.body.effective_date,
          sunset_date: req.body.sunset_date,
          governance_domains: req.body.governance_domains,
          source_url: req.body.source_url,
          source_name: req.body.source_name,
          policy: policyText,
          guidance: req.body.guidance,
          exemplars: req.body.exemplars,
          ext: req.body.ext,
        },
        {
          user_id: req.user!.id,
          email: req.user!.email,
          name: `${req.user!.firstName || ""} ${req.user!.lastName || ""}`.trim() || req.user!.email,
        }
      );

      return res.json({
        success: true,
        message: revision_number
          ? `Policy "${name}" updated (revision ${revision_number})`
          : `Policy "${name}" created`,
        policy_id: saved.policy_id,
        revision_number,
      });
    } catch (error: any) {
      if (error.message?.includes("Cannot edit authoritative")) {
        logger.error({ err: error, policy_id: req.body.policy_id }, "Policy conflict");
        return res.status(409).json({ error: "Policy conflict", policy_id: req.body.policy_id });
      }
      if (error.message?.includes("pending review")) {
        logger.error({ err: error, policy_id: req.body.policy_id }, "Policy conflict");
        return res.status(409).json({ error: "Policy conflict", policy_id: req.body.policy_id });
      }
      logger.error({ error }, "Failed to save policy");
      return res.status(500).json({ error: "Failed to save policy" });
    }
  });

  // ── Registry Feed ───────────────────────────────────────────────

  if (config.eventsDb) {
    if (!authMiddleware) throw new Error('requireAuth middleware is required when eventsDb is provided');
    const eventsDb = config.eventsDb;
    const VALID_FEED_TYPE = /^[a-z][a-z0-9_.]*(\*)?$/;
    const MAX_ACTIVE_FEED_STREAMS = 100;
    const MAX_BACKLOG_PAGES_PER_TICK = 10;
    const BACKLOG_YIELD_MS = 100;
    let activeFeedStreams = 0;

    function parseIntegerQueryParam(
      value: unknown,
      name: string,
      min: number,
      max: number,
    ): { value?: number; error?: string } {
      const single = getSingleQueryParam(value, name);
      if (single.error) return { error: single.error };
      if (single.value == null || single.value === "") return {};
      if (!/^\d+$/.test(single.value)) {
        return { error: `${name} must be an integer` };
      }
      const parsed = Number(single.value);
      if (!Number.isSafeInteger(parsed)) {
        return { error: `${name} must be a safe integer` };
      }
      if (parsed < min || parsed > max) {
        return { error: `${name} must be between ${min} and ${max}` };
      }
      return { value: parsed };
    }

    function parseRegistryFeedQuery(req: Request, options: { parsePollInterval?: boolean } = {}): {
      cursor: string | null;
      types: string[] | null;
      limit?: number;
      pollIntervalMs: number;
      error?: string;
    } {
      const cursorParam = getSingleQueryParam(req.query.cursor, "cursor");
      if (cursorParam.error) {
        return { cursor: null, types: null, pollIntervalMs: 15_000, error: cursorParam.error };
      }
      const typesParamResult = getSingleQueryParam(req.query.types, "types");
      if (typesParamResult.error) {
        return { cursor: null, types: null, pollIntervalMs: 15_000, error: typesParamResult.error };
      }
      const cursor = cursorParam.value || null;
      const typesParam = typesParamResult.value;
      const types = typesParam ? typesParam.split(',').map(t => t.trim()).filter(Boolean) : null;
      const limit = parseIntegerQueryParam(req.query.limit, "limit", 1, 10_000);
      if (limit.error) {
        return { cursor, types, pollIntervalMs: 15_000, error: limit.error };
      }
      const pollInterval: { value?: number; error?: string } = options.parsePollInterval
        ? parseIntegerQueryParam(req.query.poll_interval_seconds, "poll_interval_seconds", 5, 60)
        : {};
      if (pollInterval.error) {
        return { cursor, types, limit: limit.value, pollIntervalMs: 15_000, error: pollInterval.error };
      }

      if (cursor && !isUuid(cursor)) {
        return { cursor, types, limit: limit.value, pollIntervalMs: 15_000, error: "Invalid cursor format. Must be a UUID." };
      }

      if (types) {
        for (const t of types) {
          if (!VALID_FEED_TYPE.test(t)) {
            return { cursor, types, limit: limit.value, pollIntervalMs: 15_000, error: `Invalid type filter: ${t}` };
          }
        }
      }

      return {
        cursor,
        types,
        limit: limit.value,
        pollIntervalMs: (pollInterval.value ?? 15) * 1000,
      };
    }

    async function writeSse(
      res: import("express").Response,
      event: string,
      data: unknown,
      isClosed: () => boolean,
    ): Promise<void> {
      if (isClosed() || res.writableEnded) return;
      const ok = res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      if (!ok && !isClosed() && !res.writableEnded) {
        await Promise.race([once(res, "drain"), once(res, "close")]);
      }
    }

    function waitForSseInterval(res: import("express").Response, ms: number, isClosed: () => boolean): Promise<void> {
      return new Promise(resolve => {
        if (isClosed()) return resolve();
        const onClose = () => {
          clearTimeout(timeout);
          resolve();
        };
        const timeout = setTimeout(() => {
          res.removeListener("close", onClose);
          resolve();
        }, ms);
        timeout.unref?.();
        res.once("close", onClose);
      });
    }

    router.get("/registry/feed", authMiddleware, registryReadRateLimiter, async (req, res) => {
      try {
        const parsed = parseRegistryFeedQuery(req);
        if (parsed.error) {
          return res.status(400).json({ error: parsed.error });
        }

        const result = await eventsDb.queryFeed(parsed.cursor, parsed.types, parsed.limit);

        if ('error' in result) {
          return res.status(410).json(result);
        }

        return res.json(result);
      } catch (error) {
        logger.error({ error }, "Failed to query registry feed");
        return res.status(500).json({ error: "Failed to query registry feed" });
      }
    });

    router.get("/registry/feed/stream", authMiddleware, registryReadRateLimiter, async (req, res) => {
      const parsed = parseRegistryFeedQuery(req, { parsePollInterval: true });
      if (parsed.error) {
        return res.status(400).json({ error: parsed.error });
      }
      if (activeFeedStreams >= MAX_ACTIVE_FEED_STREAMS) {
        return res.status(429).json({ error: "Too many active registry feed streams" });
      }
      activeFeedStreams++;

      let cursor = parsed.cursor;
      let closed = false;
      let streamStarted = false;
      res.on("close", () => {
        closed = true;
      });

      try {
        const initial = await eventsDb.queryFeed(cursor, parsed.types, parsed.limit);
        if ('error' in initial) {
          return res.status(410).json(initial);
        }
        if (closed) return;

        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders?.();
        streamStarted = true;

        let pending: import('../db/catalog-events-db.js').FeedResult | null = initial;
        let backlogPages = 0;

        while (!closed) {
          const result = pending ?? await eventsDb.queryFeed(cursor, parsed.types, parsed.limit);
          pending = null;

          if ('error' in result) {
            await writeSse(res, "error", result, () => closed);
            break;
          }

          if (result.events.length > 0) {
            await writeSse(res, "feed", result, () => closed);
            cursor = result.cursor;
          } else {
            await writeSse(res, "heartbeat", {
              generated_at: result.freshness.generated_at,
              cursor: result.cursor,
              freshness: result.freshness,
            }, () => closed);
          }

          if (result.has_more) {
            backlogPages++;
            if (backlogPages >= MAX_BACKLOG_PAGES_PER_TICK) {
              backlogPages = 0;
              await waitForSseInterval(res, BACKLOG_YIELD_MS, () => closed);
            }
            continue;
          }
          backlogPages = 0;
          await waitForSseInterval(res, parsed.pollIntervalMs, () => closed);
        }
      } catch (error) {
        logger.error({ error }, "Failed to stream registry feed");
        if (!closed && !res.headersSent) {
          return res.status(500).json({ error: "Failed to query registry feed" });
        }
        if (!closed) {
          await writeSse(res, "error", { error: "feed_stream_error", message: "Failed to query registry feed" }, () => closed);
        }
      } finally {
        activeFeedStreams--;
        if (streamStarted && !closed && !res.writableEnded) res.end();
      }
    });
  }

  // ── Authorization sync endpoints (PR 4b-snapshots of #3177) ──────
  // Spec: specs/registry-authorization-model.md:374-401
  //
  // Auth: gated by the same authMiddleware as /registry/feed — admin
  // API key + member tokens both flow through. No new permissions.
  // Match the /registry/feed pattern (line ~5604) of throwing on missing
  // auth rather than silently skipping route registration; this surfaces
  // misconfiguration at startup instead of at first request.
  if (!authMiddleware) {
    throw new Error('requireAuth middleware is required for /registry/authorizations endpoints');
  }
  {
    const authSnapshotDb = new AuthorizationSnapshotDatabase();

    /**
     * Translate parse errors into a single 400 path. Catches the typed
     * errors from authorization-snapshot-db and returns the same shape
     * for consumers regardless of which param failed validation.
     */
    function handleParseError(err: unknown, res: import("express").Response): boolean {
      if (err instanceof EvidenceValidationError) {
        res.status(400).json({ error: err.message });
        return true;
      }
      if (err instanceof IncludeValidationError) {
        res.status(400).json({ error: err.message });
        return true;
      }
      return false;
    }

    // include=raw bypasses v_effective_agent_authorizations and can surface
    // moderator-suppressed rows (e.g. takedown of a phishing relationship).
    // Per spec line 471 raw mode is an audit path; gate it on admin to
    // prevent any-member exfiltration of moderation state.
    function isAdminRequest(req: import('express').Request): boolean {
      return Boolean((req as unknown as { isStaticAdminApiKey?: boolean }).isStaticAdminApiKey);
    }

    router.get("/registry/authorizations", authMiddleware, async (req, res) => {
      try {
        const rawAgentUrl = req.query.agent_url;
        if (typeof rawAgentUrl !== 'string' || rawAgentUrl.trim() === '') {
          return res.status(400).json({ error: "agent_url query parameter is required" });
        }

        // canonicalizeAgentUrl rejects whitespace, embedded wildcards, and
        // empty-after-trim. Use the same function the writer uses so a
        // narrow lookup matches stored rows even when the caller submits
        // a non-canonical URL.
        const agentUrlCanonical = canonicalizeAgentUrl(rawAgentUrl);
        if (!agentUrlCanonical) {
          return res.status(400).json({ error: "agent_url is not a valid URL after canonicalization" });
        }

        let evidence: ReadonlyArray<string>;
        let include: 'raw' | 'effective';
        try {
          evidence = parseEvidenceParam(req.query.evidence as string | undefined);
          include = parseIncludeParam(req.query.include as string | undefined);
        } catch (err) {
          if (handleParseError(err, res)) return;
          throw err;
        }

        if (include === 'raw' && !isAdminRequest(req)) {
          return res.status(403).json({ error: "include=raw requires admin access" });
        }

        const { rows, cursor } = await authSnapshotDb.getNarrow({
          // The URL asked about decides the authorization answer; the key
          // decides which index is used (#7829 / #7830).
          agentUrl: rawAgentUrl,
          agentUrlCanonical,
          evidence,
          include,
        });

        res.setHeader('X-Sync-Cursor', cursor);
        return res.json({
          agent_url: agentUrlCanonical,
          evidence: [...evidence],
          include,
          rows,
          count: rows.length,
        });
      } catch (error) {
        logger.error({ error }, "Failed to query authorizations");
        return res.status(500).json({ error: "Failed to query authorizations" });
      }
    });

    router.get("/registry/authorizations/snapshot", bulkResolveRateLimiter, authMiddleware, async (req, res) => {
      let evidence: ReadonlyArray<string>;
      let include: 'raw' | 'effective';
      try {
        evidence = parseEvidenceParam(req.query.evidence as string | undefined);
        include = parseIncludeParam(req.query.include as string | undefined);
      } catch (err) {
        if (handleParseError(err, res)) return;
        throw err;
      }

      if (include === 'raw' && !isAdminRequest(req)) {
        return res.status(403).json({ error: "include=raw requires admin access" });
      }

      // Open the snapshot transaction — captures the X-Sync-Cursor
      // value before declaring the data cursor. If the request
      // short-circuits on If-None-Match below, we still need to
      // release the connection via rows.return().
      let snapshot: { cursor: string; rows: AsyncIterableIterator<import("../db/authorization-snapshot-db.js").AuthRow[]> };
      try {
        snapshot = await authSnapshotDb.openSnapshot({ evidence, include });
      } catch (err) {
        logger.error({ err }, "Failed to open authorizations snapshot");
        return res.status(500).json({ error: "Failed to open authorizations snapshot" });
      }

      const { cursor, rows } = snapshot;
      // ETag must change with the response body. Two clients passing
      // different evidence/include filters get different bodies — hash
      // the cursor + filters so If-None-Match doesn't return 304 for a
      // payload the client hasn't actually seen.
      const etagInput = `${cursor}|${[...evidence].sort().join(',')}|${include}`;
      const etag = `"${createHash('sha256').update(etagInput).digest('hex').slice(0, 32)}"`;
      const ifNoneMatch = req.headers['if-none-match'];
      if (typeof ifNoneMatch === 'string' && ifNoneMatch === etag) {
        try { await rows.return?.(undefined as never); } catch { /* ignored */ }
        res.setHeader('ETag', etag);
        res.setHeader('X-Sync-Cursor', cursor);
        return res.status(304).end();
      }

      res.setHeader('Content-Type', 'application/x-ndjson');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('X-Sync-Cursor', cursor);
      res.setHeader('ETag', etag);

      const gzip = createGzip();
      gzip.pipe(res);

      // Release the cursor/transaction the moment the client disconnects.
      // Without this, the gzip pipe only learns of the closed socket on
      // the next write — a holding pattern that pins one pooled DB
      // connection per aborted request and can DoS the pool when many
      // clients abort.
      let aborted = false;
      const onClose = (): void => {
        if (aborted) return;
        aborted = true;
        rows.return?.(undefined as never).catch(() => { /* iterator already closed */ });
      };
      req.on('close', onClose);

      // Z_SYNC_FLUSH after each chunk so the gzip layer emits bytes
      // incrementally — without it, the deflate buffer holds the
      // response server-side until .end() and the consumer can't parse
      // NDJSON line-by-line as advertised.
      const writeRows = (chunk: import("../db/authorization-snapshot-db.js").AuthRow[]): Promise<void> => {
        return new Promise((resolve, reject) => {
          const buf: string[] = [];
          for (const row of chunk) buf.push(JSON.stringify(row) + '\n');
          gzip.write(buf.join(''), (writeErr) => {
            if (writeErr) return reject(writeErr);
            gzip.flush(zlibConstants.Z_SYNC_FLUSH, () => resolve());
          });
        });
      };

      try {
        for await (const chunk of rows) {
          if (aborted) break;
          await writeRows(chunk);
        }
        gzip.end();
      } catch (err) {
        logger.error({ err }, "Snapshot streaming aborted");
        try { await rows.return?.(undefined as never); } catch { /* ignored */ }
        // Headers + Content-Encoding are already set; we can't switch to
        // a JSON 500 response. End the gzip stream so the client at
        // least gets a clean EOF and surfaces a parse error rather than
        // a hang.
        gzip.end();
      } finally {
        req.removeListener('close', onClose);
      }
    });
  }

  // ── Agent Search ──────────────────────────────────────────────

  if (config.profilesDb) {
    const profilesDb = config.profilesDb;

    router.get("/registry/agents/search", authMiddleware, async (req, res) => {
      try {
        const MAX_FILTER_VALUES = 100;
        const parseCSV = (param: string | undefined): string[] | undefined => {
          if (!param) return undefined;
          const values = param.split(',').map(v => v.trim()).filter(Boolean);
          if (values.length === 0) return undefined;
          return values.slice(0, MAX_FILTER_VALUES);
        };

        const rawLimit = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;
        if (rawLimit !== undefined && isNaN(rawLimit)) {
          return res.status(400).json({ error: "limit must be a number" });
        }

        const rawMinProps = req.query.min_properties ? parseInt(req.query.min_properties as string, 10) : undefined;
        if (rawMinProps !== undefined && isNaN(rawMinProps)) {
          return res.status(400).json({ error: "min_properties must be a number" });
        }

        const searchQuery = {
          channels: parseCSV(req.query.channels as string),
          property_types: parseCSV(req.query.property_types as string),
          markets: parseCSV(req.query.markets as string),
          categories: parseCSV(req.query.categories as string),
          tags: parseCSV(req.query.tags as string),
          delivery_types: parseCSV(req.query.delivery_types as string),
          format_kinds: parseCSV(req.query.format_kinds as string),
          has_tmp: req.query.has_tmp !== undefined ? req.query.has_tmp === 'true' : undefined,
          min_properties: rawMinProps,
          cursor: (req.query.cursor as string) || undefined,
          limit: rawLimit,
        };

        const response = await profilesDb.search(searchQuery);
        const results = response.results.map(result => {
          const { format_ids: _deprecatedFormatIds, ...rest } = result;
          return { ...rest, format_kinds: result.format_kinds ?? [] };
        });

        return res.json({ ...response, results });
      } catch (error: any) {
        if (error?.message?.includes('Invalid cursor')) {
          return res.status(400).json({ error: "Invalid cursor format" });
        }
        logger.error({ error }, "Failed to search agent profiles");
        return res.status(500).json({ error: "Failed to search agent profiles" });
      }
    });
  }

  // ── Crawl Request ─────────────────────────────────────────────

  // In-memory rate limits: reset on deploy, not shared across instances.
  // Move to Redis or Postgres before scaling to multiple instances.
  const crawlRequestRateLimits = new Map<string, number>();  // domain -> last request timestamp
  const memberCrawlCounts = new Map<string, { count: number; windowStart: number }>();
  const CRAWL_RATE_LIMIT_MS = 5 * 60 * 1000;  // 5 minutes per domain
  const MEMBER_CRAWL_LIMIT = 30;               // 30 requests per member per hour
  const MEMBER_CRAWL_WINDOW_MS = 60 * 60 * 1000;

  // Auto-crawl-on-view debouncer. Distinct from the manual /crawl-request
  // path so a publisher visiting their own page can re-trigger the crawl
  // a few minutes later without bumping the user-initiated rate limit.
  // Fires anonymously (no member context); per-domain only.
  const autoCrawlLastFired = new Map<string, number>();
  const AUTO_CRAWL_DEBOUNCE_MS = 5 * 60 * 1000;
  function shouldAutoCrawl(domain: string): boolean {
    const last = autoCrawlLastFired.get(domain);
    if (last && Date.now() - last < AUTO_CRAWL_DEBOUNCE_MS) return false;
    autoCrawlLastFired.set(domain, Date.now());
    return true;
  }
  // Stamp the debouncer for a manually-orchestrated bypass (e.g. stale
  // brand row that we want to re-trigger out of band). Lets the caller
  // share the per-domain fire-stamp so they don't flood the crawler on
  // each subsequent request while the bypass condition remains true.
  function markAutoCrawlFired(domain: string): void {
    autoCrawlLastFired.set(domain, Date.now());
  }

  // Divergence-bypass ceiling. The index-divergence trigger persists
  // across requests until the crawl finishes — without a longer-window
  // ceiling, an attacker hitting `/api/registry/publisher?domain=victim`
  // once per 5min could sustain ~12 outbound /.well-known fetches/hour
  // against any victim whose AAO row is in the diverged-and-stale state.
  // The 5-minute auto-crawl debounce blunts but doesn't eliminate this
  // (one request per debounce window is enough to keep firing). Cap the
  // divergence path at one fire/hour/domain so the bypass cannot exceed
  // normal crawl cadence even when the trigger condition is permanent.
  const divergenceLastFired = new Map<string, number>();
  const DIVERGENCE_CEILING_MS = 60 * 60 * 1000;
  function shouldFireDivergenceCrawl(domain: string): boolean {
    const last = divergenceLastFired.get(domain);
    if (last && Date.now() - last < DIVERGENCE_CEILING_MS) return false;
    divergenceLastFired.set(domain, Date.now());
    return true;
  }

  // Periodic cleanup of stale rate limit entries to prevent memory
  // growth. Eviction threshold is INTENTIONALLY larger than the debounce
  // window — if cleanup deleted an entry at exactly `windowMs`, the next
  // request could re-fire immediately, eliminating the debounce. 2× the
  // window keeps real-world callers safely inside the debounce.
  const rateLimitCleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [domain, timestamp] of crawlRequestRateLimits) {
      if (now - timestamp > 2 * CRAWL_RATE_LIMIT_MS) crawlRequestRateLimits.delete(domain);
    }
    for (const [member, state] of memberCrawlCounts) {
      if (now - state.windowStart > MEMBER_CRAWL_WINDOW_MS) memberCrawlCounts.delete(member);
    }
    for (const [domain, timestamp] of autoCrawlLastFired) {
      if (now - timestamp > 2 * AUTO_CRAWL_DEBOUNCE_MS) autoCrawlLastFired.delete(domain);
    }
    for (const [domain, timestamp] of divergenceLastFired) {
      if (now - timestamp > 2 * DIVERGENCE_CEILING_MS) divergenceLastFired.delete(domain);
    }
  }, CRAWL_RATE_LIMIT_MS);
  rateLimitCleanupInterval.unref(); // Don't prevent process exit

  /**
   * Validate domain and apply rate limits for crawl requests.
   * Returns the normalized domain on success, or sends an error response.
   */
  async function validateAndRateLimitCrawl(
    req: import('express').Request,
    res: import('express').Response,
    rateLimitKey: string,
    domainOverride?: string,
    memberIdOverride?: string,
  ): Promise<string | null> {
    const domain = domainOverride ?? req.body?.domain;
    if (!domain || typeof domain !== 'string') {
      res.status(400).json({ error: "domain is required" });
      return null;
    }

    let normalizedDomain: string;
    try {
      normalizedDomain = await validateCrawlDomain(domain);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid domain';
      res.status(400).json({ error: message });
      return null;
    }

    const memberId = memberIdOverride ?? req.user?.id ?? 'anonymous';

    // Per-domain rate limit (shared key space for all crawl types on same domain)
    const lastCrawl = crawlRequestRateLimits.get(rateLimitKey);
    if (lastCrawl && Date.now() - lastCrawl < CRAWL_RATE_LIMIT_MS) {
      const retryAfter = Math.ceil((CRAWL_RATE_LIMIT_MS - (Date.now() - lastCrawl)) / 1000);
      res.status(429).json({ error: "Rate limit exceeded for this domain", retry_after: retryAfter });
      return null;
    }

    // Per-member hourly rate limit
    const memberState = memberCrawlCounts.get(memberId);
    const now = Date.now();
    if (memberState && now - memberState.windowStart < MEMBER_CRAWL_WINDOW_MS) {
      if (memberState.count >= MEMBER_CRAWL_LIMIT) {
        res.status(429).json({
          error: "Hourly crawl request limit exceeded",
          retry_after: Math.ceil((MEMBER_CRAWL_WINDOW_MS - (now - memberState.windowStart)) / 1000),
        });
        return null;
      }
      memberState.count++;
    } else {
      memberCrawlCounts.set(memberId, { count: 1, windowStart: now });
    }

    crawlRequestRateLimits.set(rateLimitKey, now);
    return normalizedDomain;
  }

  /** Release the reservation when synchronous crawler admission rejects. */
  function releaseCrawlRateLimit(req: import('express').Request, rateLimitKey: string, memberIdOverride?: string): void {
    crawlRequestRateLimits.delete(rateLimitKey);
    const memberId = memberIdOverride ?? req.user?.id ?? 'anonymous';
    const memberState = memberCrawlCounts.get(memberId);
    if (!memberState) return;
    if (memberState.count <= 1) {
      memberCrawlCounts.delete(memberId);
    } else {
      memberState.count--;
    }
  }

  router.post("/registry/publisher/:domain/adagents/revalidate", authMiddleware, async (req, res) => {
    const principal = captureRegistryPrincipal(req);
    const rateLimitMemberId = principal.user?.id ?? 'anonymous';
    let reservedRateLimitKey: string | null = null;
    try {
      if (!principal.user && !principal.staticAdmin) {
        return res.status(401).json({ error: "Authentication required" });
      }
      if (!(await isRegistryAdminRequest(principal))) {
        return res.status(403).json({ error: "Admin access required" });
      }

      const rawDomain = typeof req.params.domain === 'string'
        ? extractDomain(req.params.domain)
        : '';
      if (!rawDomain || !isValidDomain(rawDomain)) {
        return res.status(400).json({ error: "Invalid domain" });
      }

      const normalizedDomain = await validateAndRateLimitCrawl(req, res, rawDomain, rawDomain, rateLimitMemberId);
      if (!normalizedDomain) return;
      reservedRateLimitKey = rawDomain;

      // DNS validation can suspend the request. Recheck the same credential
      // immediately before dispatch, including revocation during that wait.
      if (!(await isRegistryAdminRequest(principal))) {
        releaseCrawlRateLimit(req, reservedRateLimitKey, rateLimitMemberId);
        return res.status(403).json({ error: "Admin access required" });
      }
      const force = req.query.force === 'true' || req.query.force === '1';
      const result = await crawler.revalidatePublisherAdagents(normalizedDomain, { force });
      return res.json(result);
    } catch (error) {
      if (respondToAdminAuthorizationError(error, res)) {
        if (reservedRateLimitKey) releaseCrawlRateLimit(req, reservedRateLimitKey, rateLimitMemberId);
        return;
      }
      const errorCode = error instanceof Error
        ? (error as Error & { code?: string }).code
        : undefined;
      if (errorCode === 'crawl_deferred' || errorCode === 'crawl_execution_lock_lost') {
        if (reservedRateLimitKey) releaseCrawlRateLimit(req, reservedRateLimitKey, rateLimitMemberId);
        res.setHeader('Retry-After', '5');
        return res.status(503).json({
          error: "Publisher crawl is temporarily busy",
          code: "publisher_crawl_busy",
          retry_after: 5,
        });
      }
      logger.error({ error, path: req.path }, "Failed to revalidate publisher adagents.json");
      return res.status(500).json({ error: "Failed to revalidate publisher adagents.json" });
    }
  });

  // Any authenticated caller may ask AAO to re-read a brand's own published
  // brand.json: the crawler path only fetches what the origin serves, so the
  // caller supplies no data. The per-domain cooldown lives in the service so
  // the Addie tool shares it.
  router.post("/brands/:domain/refresh", authMiddleware, brandRefreshRateLimiter, async (req, res) => {
    try {
      const principal = captureRegistryPrincipal(req);
      if (!principal.user && !principal.staticAdmin) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const rawDomain = typeof req.params.domain === 'string'
        ? extractDomain(req.params.domain)
        : '';
      if (!rawDomain || !isValidDomain(rawDomain)) {
        return res.status(400).json({ error: "Invalid domain format" });
      }
      let normalizedDomain: string;
      try {
        normalizedDomain = await validateCrawlDomain(rawDomain);
      } catch (err) {
        logger.debug({ err, domain: rawDomain }, "Brand refresh rejected domain");
        return res.status(400).json({ error: "Domain cannot be refreshed: it is not a public, resolvable hostname" });
      }

      const result = await refreshBrandFromOrigin(normalizedDomain, { crawler, brandDb });
      if (result.status === 'cooldown') {
        const retryAfter = result.retry_after_seconds ?? Math.ceil(BRAND_REFRESH_COOLDOWN_MS / 1000);
        res.setHeader('Retry-After', String(retryAfter));
        return res.status(429).json({
          error: "Rate limit exceeded for this domain",
          retry_after: retryAfter,
        });
      }
      res.setHeader('Cache-Control', 'no-store');
      return res.json(result);
    } catch (error) {
      logger.error({ error, path: req.path }, "Failed to refresh brand.json");
      return res.status(500).json({ error: "Failed to refresh brand.json" });
    }
  });

  router.post("/registry/brand/:domain/force-crawl", authMiddleware, async (req, res) => {
    const principal = captureRegistryPrincipal(req);
    const rateLimitMemberId = principal.user?.id ?? 'anonymous';
    let reservedRateLimitKey: string | null = null;
    try {
      if (!principal.user && !principal.staticAdmin) {
        return res.status(401).json({ error: "Authentication required" });
      }
      if (!(await isRegistryAdminRequest(principal))) {
        return res.status(403).json({ error: "Admin access required" });
      }

      const rawDomain = typeof req.params.domain === 'string'
        ? extractDomain(req.params.domain)
        : '';
      if (!rawDomain || !isValidDomain(rawDomain)) {
        return res.status(400).json({ error: "Invalid domain" });
      }

      const normalizedDomain = await validateAndRateLimitCrawl(
        req,
        res,
        rawDomain,
        rawDomain,
        rateLimitMemberId,
      );
      if (!normalizedDomain) return;
      reservedRateLimitKey = rawDomain;

      const previous = await brandDb.getDiscoveredBrandByDomain(normalizedDomain);
      if (!(await isRegistryAdminRequest(principal))) {
        releaseCrawlRateLimit(req, reservedRateLimitKey, rateLimitMemberId);
        return res.status(403).json({ error: "Admin access required" });
      }
      const crawlResult = await crawler.scanBrandForDomain(normalizedDomain);
      const current = await brandDb.getDiscoveredBrandByDomain(normalizedDomain);

      const previousSource = previous ? resolvedStoredBrandSource(previous) : null;
      const newSource = current ? resolvedStoredBrandSource(current) : null;
      const promoted = previous?.source_type !== 'brand_json'
        && current?.source_type === 'brand_json'
        && crawlResult.valid;

      return res.json({
        domain: normalizedDomain,
        previous_source: previousSource,
        new_source: newSource,
        previous_source_type: previous?.source_type ?? null,
        new_source_type: current?.source_type ?? null,
        promoted,
        brand_json_found: crawlResult.valid,
        live_variant: crawlResult.variant,
        has_manifest: current?.has_brand_manifest ?? false,
        checked_at: new Date().toISOString(),
      });
    } catch (error) {
      if (respondToAdminAuthorizationError(error, res)) {
        if (reservedRateLimitKey) releaseCrawlRateLimit(req, reservedRateLimitKey, rateLimitMemberId);
        return;
      }
      logger.error({ error, path: req.path }, "Failed to force brand.json crawl");
      return res.status(500).json({ error: "Failed to force brand.json crawl" });
    }
  });

  router.post("/registry/crawl-request", authMiddleware, async (req, res) => {
    const principal = captureRegistryPrincipal(req);
    // The durable queue counts requested_by_user_id. Keep this route's
    // reservation and release on that same exact credential, including across
    // awaits; other crawl routes retain their existing rate-limit identities.
    const rateLimitMemberId = principal.user?.id ?? 'anonymous';
    if (!principal.user && !principal.staticAdmin) {
      return res.status(401).json({ error: "Authentication required" });
    }
    if (!isPublisherCrawlQueueEnabled()) {
      res.setHeader('Retry-After', '60');
      return res.status(503).json({
        error: 'Crawl queue is temporarily unavailable',
        code: 'crawl_queue_unavailable',
        retry_after: 60,
      });
    }
    const rateLimitKey = req.body?.domain?.toLowerCase?.()?.trim?.() || '';
    try {
      const normalizedDomain = await validateAndRateLimitCrawl(req, res, rateLimitKey, undefined, rateLimitMemberId);
      if (!normalizedDomain) return;

      const crawlRequestId = randomUUID();
      try {
        await crawler.enqueuePublisherCrawlRequest({
          id: crawlRequestId,
          domain: normalizedDomain,
          source: "api:crawl-request",
          requesterType: principal.staticAdmin ? 'static_admin' : 'user',
          requestedByUserId: principal.staticAdmin ? null : principal.user!.id,
          domainWindowMs: CRAWL_RATE_LIMIT_MS,
          requesterWindowMs: MEMBER_CRAWL_WINDOW_MS,
          requesterLimit: MEMBER_CRAWL_LIMIT,
        });
      } catch (error) {
        releaseCrawlRateLimit(req, rateLimitKey, rateLimitMemberId);
        if (error instanceof CrawlRequestRateLimitError) {
          return res.status(429).json({
            error: error.scope === 'domain'
              ? 'Rate limit exceeded for this domain'
              : 'Hourly crawl request limit exceeded',
            retry_after: error.retryAfterSeconds,
          });
        }
        if (error instanceof CrawlQueueCapacityError) {
          res.setHeader('Retry-After', '60');
          return res.status(503).json({
            error: 'Crawl queue is temporarily at capacity',
            code: 'crawl_queue_at_capacity',
            retry_after: 60,
          });
        }
        throw error;
      }

      logger.info(
        {
          ...(principal.staticAdmin ? req.staticAdminAuditDetails : {}),
          domain: normalizedDomain,
          crawl_request_id: crawlRequestId,
          crawl_status: "queued",
          source: "api:crawl-request",
        },
        "Crawl request accepted",
      );

      return res.status(202).json({
        message: "Crawl request accepted",
        domain: normalizedDomain,
        crawl_request_id: crawlRequestId,
      });
    } catch (error) {
      logger.error({ error }, "Failed to process crawl request");
      res.setHeader("Retry-After", "5");
      return res.status(503).json({
        error: "Crawl queue is temporarily unavailable",
        code: "crawl_queue_unavailable",
        retry_after: 5,
      });
    }
  });

  router.get("/registry/crawl-request/:crawlRequestId", authMiddleware, async (req, res) => {
    const principal = captureRegistryPrincipal(req);
    try {
      const crawlRequestId = req.params.crawlRequestId;
      if (!isUuid(crawlRequestId)) {
        return res.status(400).json({ error: "Invalid crawl request ID" });
      }
      const staticAdmin = principal.staticAdmin;
      if (!principal.user && !staticAdmin) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const crawlRequest = await crawler.getPublisherCrawlRequest(crawlRequestId);
      const ownsRequest = !!principal.user
        && crawlRequest?.requester_type === 'user'
        && crawlRequest.requested_by_user_id === principal.user.id;
      if (!crawlRequest) {
        return res.status(404).json({ error: "Crawl request not found" });
      }
      const canReadAnyRequest = staticAdmin
        || (!ownsRequest && await isRegistryAdminRequest(principal));
      if (!ownsRequest && !canReadAnyRequest) {
        return res.status(404).json({ error: "Crawl request not found" });
      }

      res.setHeader('Cache-Control', 'private, no-store');
      return res.json({
        crawl_request_id: crawlRequest.id,
        domain: crawlRequest.publisher_domain,
        status: crawlRequest.status,
        attempts: crawlRequest.attempts,
        max_attempts: crawlRequest.max_attempts,
        requested_at: crawlRequest.created_at.toISOString(),
        started_at: crawlRequest.started_at?.toISOString() ?? null,
        last_attempted_at: crawlRequest.last_attempted_at?.toISOString() ?? null,
        completed_at: crawlRequest.completed_at?.toISOString() ?? null,
        next_attempt_at: crawlRequest.status === 'deferred' || crawlRequest.status === 'retrying'
          ? crawlRequest.available_at.toISOString()
          : null,
        last_error_code: crawlRequest.last_error_code,
      });
    } catch (error) {
      if (respondToAdminAuthorizationError(error, res)) return;
      logger.error({ error, crawl_request_id: req.params.crawlRequestId }, "Failed to read crawl request");
      res.setHeader('Retry-After', '5');
      return res.status(503).json({
        error: "Crawl status is temporarily unavailable",
        code: "crawl_status_unavailable",
        retry_after: 5,
      });
    }
  });

  router.post("/registry/brand-crawl-request", authMiddleware, async (req, res) => {
    try {
      const normalizedDomain = await validateAndRateLimitCrawl(req, res, req.body?.domain?.toLowerCase?.()?.trim?.() || '');
      if (!normalizedDomain) return;

      crawler.scanBrandForDomain(normalizedDomain).catch((err: Error) => {
        logger.error({ err, domain: normalizedDomain }, "Brand crawl request failed");
      });

      return res.status(202).json({ message: "Brand crawl request accepted", domain: normalizedDomain });
    } catch (error) {
      logger.error({ error }, "Failed to process brand crawl request");
      return res.status(500).json({ error: "Failed to process brand crawl request" });
    }
  });

  // Manager fan-out re-validation: when a manager rotates its
  // adagents.json, this endpoint short-circuits the 60-minute organic
  // crawl cycle by enqueueing every delegating publisher directly into
  // manager_revalidation_queue. The crawler worker drains the queue at
  // a bounded rate; each per-publisher validation re-fetches the
  // manager's file via the ads.txt MANAGERDOMAIN fallback, so the
  // publishers see the rotated content without us needing to re-crawl
  // the manager itself first.
  //
  // Rate-limit key is namespaced ("manager:") so a manager-recrawl
  // request doesn't bypass an in-window publisher recrawl on the same
  // domain (or vice-versa). Hourly per-member limit is shared.
  router.post("/registry/manager-revalidation-request", authMiddleware, async (req, res) => {
    try {
      // Translate manager_domain → domain for the shared validator,
      // which reads req.body.domain.
      const managerInput = req.body?.manager_domain?.toLowerCase?.()?.trim?.() || '';
      if (!managerInput || typeof managerInput !== 'string') {
        return res.status(400).json({ error: "manager_domain is required" });
      }
      const reqWithDomain: typeof req = Object.assign({}, req, {
        body: { ...req.body, domain: managerInput },
      });
      const normalizedDomain = await validateAndRateLimitCrawl(
        reqWithDomain,
        res,
        `manager:${managerInput}`,
      );
      if (!normalizedDomain) return;

      const enqueued = await publisherDb.enqueueManagerRevalidation(normalizedDomain);
      return res.status(202).json({
        message: "Manager re-validation enqueued",
        manager_domain: normalizedDomain,
        publishers_enqueued: enqueued,
      });
    } catch (error) {
      logger.error({ error }, "Failed to enqueue manager revalidation");
      return res.status(500).json({ error: "Failed to enqueue manager revalidation" });
    }
  });

  return { router, v1AgentsRouter, complianceRefreshQueue };
}
