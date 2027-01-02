/**
 * Zod schemas for the public Registry API.
 *
 * These schemas serve two purposes:
 * 1. Runtime validation of request parameters
 * 2. OpenAPI spec generation via @asteasolutions/zod-to-openapi
 */

import { z } from "zod";
import { ADCP_SPECIALISMS, VERIFICATION_MODES } from "../services/adcp-taxonomy.js";
import { VALID_BADGE_ROLES } from "../services/badge-svg.js";
import {
  PUBLIC_COMPLIANCE_NOTICE_LIMITS,
  PublicComplianceNoticeSchema,
} from "./public-compliance-notice.js";
import { AcceptancePolicyProfileSchema } from "../db/policies-db.js";
import {
  extendZodWithOpenApi,
  OpenAPIRegistry,
} from "@asteasolutions/zod-to-openapi";

extendZodWithOpenApi(z);

export const registry = new OpenAPIRegistry();

// ── Reusable component schemas ──────────────────────────────────

export const ErrorSchema = z
  .object({ error: z.string() })
  .openapi("Error");

export const BadgeRoleSchema = z
  .enum(VALID_BADGE_ROLES)
  .openapi("BadgeRole");

export const RateLimitErrorSchema = z
  .object({
    error: z.string(),
    message: z.string().optional(),
    retryAfter: z.number().int().optional().openapi({ description: "Seconds to wait before retrying." }),
  })
  .openapi("RateLimitError");

const AdagentsCatalogItemSchema = z
  .record(z.string(), z.unknown())
  .openapi({ description: "Protocol-defined catalog object. See the adagents.json JSON Schema for the authoritative nested shape." });

const HttpsUrlSchema = z
  .string()
  .url()
  .regex(/^https:\/\//)
  .openapi({
    description: "HTTPS URL.",
  });

export const AdagentsAuthorizedAgentSchema = z
  .object({
    url: z.string().url().openapi({ description: "Agent endpoint URL." }),
    authorized_for: z.string().optional(),
    authorization_type: z.enum([
      "property_ids",
      "property_tags",
      "inline_properties",
      "publisher_properties",
      "signal_ids",
      "signal_tags",
    ]).optional(),
    property_ids: z.array(z.string()).optional(),
    property_tags: z.array(z.string()).optional(),
    properties: z.array(AdagentsCatalogItemSchema).optional(),
    publisher_properties: z.array(z.object({
      publisher_domain: z.string().optional(),
      publisher_domains: z.array(z.string()).optional(),
      selection_type: z.enum(["all", "by_id", "by_tag"]),
      property_ids: z.array(z.string()).optional(),
      property_tags: z.array(z.string()).optional(),
    })).optional(),
    collections: z.array(z.object({
      publisher_domain: z.string(),
      // Omitted = bulk grant for all collections declared at publisher_domain.
      collection_ids: z.array(z.string()).min(1).optional(),
    })).optional(),
    placement_ids: z.array(z.string()).optional(),
    placement_tags: z.array(z.string()).optional(),
    delegation_type: z.enum(["direct", "delegated", "ad_network"]).optional(),
    exclusive: z.boolean().optional(),
    countries: z.array(z.string()).optional(),
    effective_from: z.string().optional(),
    effective_until: z.string().optional(),
    signal_ids: z.array(z.string()).optional(),
    signal_tags: z.array(z.string()).optional(),
    signing_keys: z.array(z.record(z.string(), z.unknown())).optional(),
  })
  .passthrough()
  .openapi("AdagentsAuthorizedAgent");

export const AdagentsJsonSchema = z
  .object({
    $schema: z.string().url().optional(),
    authorized_agents: z.array(AdagentsAuthorizedAgentSchema),
    properties: z.array(AdagentsCatalogItemSchema).optional(),
    catalog_etag: z.string().optional(),
    formats: z.array(AdagentsCatalogItemSchema).optional(),
    placements: z.array(AdagentsCatalogItemSchema).optional(),
    placement_tags: z.record(z.string(), z.unknown()).optional(),
    collections: z.array(AdagentsCatalogItemSchema).optional(),
    signals: z.array(AdagentsCatalogItemSchema).optional(),
    signal_tags: z.record(z.string(), z.unknown()).optional(),
    contact: z.unknown().optional(),
    superseded_by: HttpsUrlSchema.optional().openapi({
      description:
        "HTTPS URL for the canonical successor adagents.json document. Clients should re-fetch the successor and update cached mirror references before retiring use of this mirror.",
    }),
    last_updated: z.string().datetime().optional(),
  })
  .passthrough()
  .openapi("AdagentsJson");

export const CommunityMirrorAdagentsJsonSchema = z
  .object({
    $schema: z.string().url().optional(),
    authorized_agents: z.array(AdagentsAuthorizedAgentSchema).max(0).openapi({
      description: "Always empty for community mirrors; these catalogs never assert sales authorization.",
    }),
    properties: z.array(AdagentsCatalogItemSchema).optional(),
    catalog_etag: z.string().optional(),
    formats: z.array(AdagentsCatalogItemSchema).optional(),
    placements: z.array(AdagentsCatalogItemSchema).optional(),
    placement_tags: z.record(z.string(), z.unknown()).optional(),
    collections: z.array(AdagentsCatalogItemSchema).optional(),
    signals: z.array(AdagentsCatalogItemSchema).optional(),
    signal_tags: z.record(z.string(), z.unknown()).optional(),
    contact: z.unknown().optional(),
    superseded_by: HttpsUrlSchema.optional().openapi({
      description:
        "HTTPS URL for the canonical successor adagents.json document. Clients should re-fetch the successor and update cached mirror references before retiring use of this mirror.",
    }),
    last_updated: z.string().datetime().optional(),
  })
  .passthrough()
  .openapi("CommunityMirrorAdagentsJson");

const AdagentsValidationIssueSchema = z
  .object({
    field: z.string(),
    message: z.string(),
    severity: z.literal("error"),
  })
  .openapi("AdagentsValidationIssue");

const AdagentsValidationWarningSchema = z
  .object({
    field: z.string(),
    message: z.string(),
    suggestion: z.string().optional(),
  })
  .openapi("AdagentsValidationWarning");

export const AdagentsValidationResultSchema = z
  .object({
    valid: z.boolean(),
    errors: z.array(AdagentsValidationIssueSchema),
    warnings: z.array(AdagentsValidationWarningSchema),
    domain: z.string(),
    url: z.string(),
    status_code: z.number().int().optional(),
    response_bytes: z.number().int().nonnegative().optional(),
    resolved_url: z.string().optional(),
    raw_data: z.unknown().optional(),
    discovery_method: z.enum(["direct", "authoritative_location", "ads_txt_managerdomain", "adagents_authoritative"]),
    manager_domain: z.string().optional(),
  })
  .openapi("AdagentsValidationResult");

export const CreateAdagentsResponseSchema = z
  .object({
    success: z.literal(true),
    data: z.object({
      success: z.literal(true),
      adagents_json: z.string().openapi({
        description: "Pretty-printed adagents.json document generated by the service.",
      }),
      validation: AdagentsValidationResultSchema,
    }),
    timestamp: z.string().datetime(),
  })
  .openapi("CreateAdagentsResponse");

const CommunityMirrorPlatformSchema = z
  .string()
  .regex(/^[a-z0-9_-]{1,64}$/)
  .openapi({
    description: "Lowercase platform identifier, normalized by the service.",
    example: "example_platform",
  });

const CommunityMirrorPublishBaseShape = {
  catalog_etag: z.string().min(1).max(255).optional(),
  formats: z.array(AdagentsCatalogItemSchema).optional(),
  properties: z.array(AdagentsCatalogItemSchema).optional(),
  placements: z.array(AdagentsCatalogItemSchema).optional(),
  placement_tags: z.record(z.string(), z.unknown()).optional(),
  collections: z.array(AdagentsCatalogItemSchema).optional(),
  signals: z.array(AdagentsCatalogItemSchema).optional(),
  signal_tags: z.record(z.string(), z.unknown()).optional(),
  contact: z.unknown().optional(),
  superseded_by: HttpsUrlSchema.optional().openapi({
    description:
      "HTTPS URL for the canonical successor adagents.json document. Set this before deleting a mirror so buyers can migrate cached references.",
  }),
};

const CommunityMirrorCatalogContentSchema = z.array(AdagentsCatalogItemSchema).min(1);

export const CommunityMirrorPublishRequestSchema = z
  .union([
    z.object({ ...CommunityMirrorPublishBaseShape, formats: CommunityMirrorCatalogContentSchema }).passthrough(),
    z.object({ ...CommunityMirrorPublishBaseShape, properties: CommunityMirrorCatalogContentSchema }).passthrough(),
    z.object({ ...CommunityMirrorPublishBaseShape, placements: CommunityMirrorCatalogContentSchema }).passthrough(),
    z.object({ ...CommunityMirrorPublishBaseShape, collections: CommunityMirrorCatalogContentSchema }).passthrough(),
    z.object({ ...CommunityMirrorPublishBaseShape, signals: CommunityMirrorCatalogContentSchema }).passthrough(),
  ])
  .openapi("CommunityMirrorPublishRequest", {
    description:
      "Catalog-only adagents.json body for a community mirror. At least one of `formats`, `properties`, `placements`, `collections`, or `signals` must be present and non-empty. The service regenerates `$schema` and `last_updated` before persisting.",
  });

export const CommunityMirrorSummarySchema = z
  .object({
    platform: CommunityMirrorPlatformSchema,
    catalog_etag: z.string().nullable(),
    superseded_by: HttpsUrlSchema.nullable().openapi({
      description: "HTTPS successor document URL, when this mirror has been superseded.",
    }),
    updated_at: z.string().datetime(),
  })
  .openapi("CommunityMirrorSummary");

export const CommunityMirrorListResponseSchema = z
  .object({
    mirrors: z.array(CommunityMirrorSummarySchema),
    total: z.number().int().nonnegative(),
  })
  .openapi("CommunityMirrorListResponse");

export const CommunityMirrorGetResponseSchema = z
  .object({
    platform: CommunityMirrorPlatformSchema,
    catalog_etag: z.string().nullable(),
    superseded_by: HttpsUrlSchema.nullable().openapi({
      description: "HTTPS successor document URL, when this mirror has been superseded.",
    }),
    adagents_json: CommunityMirrorAdagentsJsonSchema,
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  })
  .openapi("CommunityMirrorGetResponse");

export const CommunityMirrorPublishResponseSchema = z
  .object({
    success: z.literal(true),
    platform: CommunityMirrorPlatformSchema,
    catalog_etag: z.string().nullable(),
    superseded_by: HttpsUrlSchema.nullable().openapi({
      description: "HTTPS successor document URL, when this mirror has been superseded.",
    }),
    publisher_domains: z.array(z.string()).openapi({
      description: "Publisher domains updated from this community mirror catalog.",
    }),
    updated_at: z.string().datetime(),
  })
  .openapi("CommunityMirrorPublishResponse");

const CommunityMirrorProposalIdSchema = z.string().uuid().openapi({
  description: "Opaque identifier for the proposal.",
  example: "4ec8bc86-6180-4d0e-aa72-9cbf402d3638",
});

const CommunityMirrorProposalDigestSchema = z.string().regex(/^[a-f0-9]{64}$/).openapi({
  description: "SHA-256 digest that reviewers must echo when approving or rejecting this exact revision.",
});

export const CommunityMirrorProposalSchema = z
  .object({
    id: CommunityMirrorProposalIdSchema,
    platform: CommunityMirrorPlatformSchema,
    adagents_json: CommunityMirrorAdagentsJsonSchema,
    catalog_etag: z.string().nullable(),
    superseded_by: HttpsUrlSchema.nullable(),
    proposal_digest: CommunityMirrorProposalDigestSchema,
    base_mirror_digest: CommunityMirrorProposalDigestSchema.nullable().openapi({
      description: "Digest of the public mirror state this proposal was reviewed against, or null when none existed.",
    }),
    status: z.enum(["pending", "approved", "rejected"]),
    proposed_by_organization_id: z.string().nullable(),
    proposed_by_email: z.string().email().nullable().optional().openapi({
      description: "Contributor email, returned only to registry moderators and AgenticAdvertising.org administrators.",
    }),
    proposed_at: z.string().datetime(),
    reviewed_at: z.string().datetime().nullable(),
    review_notes: z.string().nullable(),
    published_at: z.string().datetime().nullable(),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  })
  .openapi("CommunityMirrorProposal");

export const CommunityMirrorProposalSummarySchema = CommunityMirrorProposalSchema.omit({
  adagents_json: true,
  proposed_by_organization_id: true,
  proposed_by_email: true,
  review_notes: true,
  created_at: true,
}).openapi("CommunityMirrorProposalSummary");

export const CommunityMirrorProposalSubmissionResponseSchema = z
  .object({
    success: z.literal(true),
    status: z.literal("pending"),
    proposal_id: CommunityMirrorProposalIdSchema,
    proposal_digest: CommunityMirrorProposalDigestSchema,
    platform: CommunityMirrorPlatformSchema,
    status_url: z.string().openapi({ description: "Authenticated API path for fetching proposal status and content." }),
    submitted_at: z.string().datetime(),
  })
  .openapi("CommunityMirrorProposalSubmissionResponse");

export const CommunityMirrorProposalListResponseSchema = z
  .object({
    proposals: z.array(CommunityMirrorProposalSummarySchema),
    total: z.number().int().nonnegative(),
  })
  .openapi("CommunityMirrorProposalListResponse");

export const CommunityMirrorProposalGetResponseSchema = z
  .object({ proposal: CommunityMirrorProposalSchema })
  .openapi("CommunityMirrorProposalGetResponse");

export const CommunityMirrorProposalReviewRequestSchema = z
  .object({
    proposal_digest: CommunityMirrorProposalDigestSchema,
    review_notes: z.string().max(2000).optional(),
  })
  .openapi("CommunityMirrorProposalReviewRequest");

export const CommunityMirrorProposalRejectRequestSchema = z
  .object({
    proposal_digest: CommunityMirrorProposalDigestSchema,
    review_notes: z.string().min(1).max(2000),
  })
  .openapi("CommunityMirrorProposalRejectRequest");

export const CommunityMirrorProposalApprovalResponseSchema = CommunityMirrorPublishResponseSchema.extend({
  proposal_id: CommunityMirrorProposalIdSchema,
}).openapi("CommunityMirrorProposalApprovalResponse");

export const CommunityMirrorProposalDecisionResponseSchema = z
  .object({ success: z.literal(true), proposal: CommunityMirrorProposalSchema })
  .openapi("CommunityMirrorProposalDecisionResponse");

export const CommunityMirrorPublishErrorSchema = z
  .object({
    error: z.string(),
    details: z.array(z.unknown()).optional().openapi({
      description: "Validation details for request-body parse failures or adagents.json conformance errors.",
    }),
  })
  .openapi("CommunityMirrorPublishError");

export const CommunityMirrorDeleteResponseSchema = z
  .object({
    success: z.literal(true),
    platform: CommunityMirrorPlatformSchema,
  })
  .openapi("CommunityMirrorDeleteResponse");

/**
 * Extended error shape for endpoints whose parser can tag rejections with
 * a stable `code` + `field` pointer (see `parseOAuthClientCredentialsInput`).
 * Consumers map codes to localized prose and highlight the offending field.
 * Generic 500s / non-parser 400s still use `ErrorSchema`.
 */
export const CredentialSaveValidationErrorSchema = z
  .object({
    error: z.string(),
    code: z
      .enum([
        "invalid_blob_shape",
        "missing_field",
        "invalid_field_type",
        "field_too_long",
        "invalid_url",
        "invalid_env_reference",
        "invalid_auth_method_value",
        "array_too_many",
        "array_too_few",
        "aggregate_too_long",
      ])
      .openapi({ description: "Stable rejection tag. UI maps this to operator-friendly prose." }),
    field: z
      .enum([
        "oauth_client_credentials",
        "token_endpoint",
        "client_id",
        "client_secret",
        "scope",
        "resource",
        "audience",
        "auth_method",
      ])
      .openapi({ description: "Field the UI should scroll to + highlight." }),
  })
  .openapi("CredentialSaveValidationError");

export const LocalizedNameSchema = z
  .record(z.string(), z.string())
  .openapi("LocalizedName");

export const PropertyIdentifierSchema = z
  .object({
    type: z.string().openapi({ example: "domain" }),
    value: z.string().openapi({ example: "examplepub.com" }),
  })
  .openapi("PropertyIdentifier");

export const PublisherPropertySelectorSchema = z
  .object({
    publisher_domain: z.string().optional().openapi({ example: "examplepub.com" }),
    property_types: z.array(z.string()).optional(),
    property_ids: z.array(z.string()).optional(),
    tags: z.array(z.string()).optional(),
  })
  .openapi("PublisherPropertySelector");

export const AgentHealthSchema = z
  .object({
    online: z.boolean(),
    checked_at: z.string(),
    response_time_ms: z.number().optional(),
    tools_count: z.number().int().optional(),
    resources_count: z.number().int().optional(),
    error: z.string().optional(),
  })
  .openapi("AgentHealth");

export const AgentStatsSchema = z
  .object({
    property_count: z.number().int().optional(),
    publisher_count: z.number().int().optional(),
    publishers: z.array(z.string()).optional(),
    creative_formats: z.number().int().optional(),
  })
  .openapi("AgentStats");

export const AgentCapabilitiesSchema = z
  .object({
    tools_count: z.number().int(),
    tools: z
      .array(
        z.object({
          name: z.string(),
          description: z.string(),
        })
      )
      .optional(),
    standard_operations: z
      .object({
        can_search_inventory: z.boolean(),
        can_get_availability: z.boolean(),
        can_reserve_inventory: z.boolean(),
        can_get_pricing: z.boolean(),
        can_create_order: z.boolean(),
        can_list_properties: z.boolean(),
      })
      .optional(),
    creative_capabilities: z
      .object({
        supported_formats: z.array(z.object({
          capability_id: z.string().optional(),
          format: z.object({
            format_kind: z.string(),
            publisher_domain: z.string().optional(),
            format_option_id: z.string().optional(),
            params: z.record(z.string(), z.unknown()).optional(),
          }).passthrough(),
          operations: z.array(z.enum(["build", "validate", "preview"])).min(1),
        }).passthrough()),
        can_generate: z.boolean(),
        can_validate: z.boolean(),
        can_preview: z.boolean(),
      }).passthrough()
      .optional(),
    signals_capabilities: z
      .object({
        audience_types: z.array(z.string()),
        can_match: z.boolean(),
        can_activate: z.boolean(),
        can_get_signals: z.boolean(),
      })
      .optional(),
    measurement_capabilities: z
      .object({
        metrics: z.array(
          z.object({
            metric_id: z.string(),
            name: z.string().optional().openapi({
              description:
                "Vendor-authored display name of the metric. Show it in place of `metric_id` when present; never join, key, or deduplicate on it — `metric_id` is the identifier.",
            }),
            standard_reference: z.string().optional(),
            accreditations: z
              .array(
                z.object({
                  accrediting_body: z.string(),
                  certification_id: z.string().optional(),
                  valid_until: z.string().optional(),
                  evidence_url: z.string().optional(),
                  verified_by_aao: z.literal(false).openapi({
                    description:
                      "Always `false` — accreditation claims are vendor-asserted. AAO does not independently verify; renderers should mark these as vendor claims.",
                  }),
                })
              )
              .optional(),
            unit: z.string().optional(),
            description: z.string().optional(),
            methodology_url: z.string().optional(),
            methodology_version: z.string().optional(),
          })
        ),
      })
      .optional()
      .openapi({
        description:
          "Vendor-published per-metric catalog for measurement agents. Populated when the crawler successfully fetched and validated `get_adcp_capabilities.measurement` (AdCP 3.x). Mirrors the protocol shape — see the AdCP `get_adcp_capabilities` reference for field semantics.",
      }),
  })
  .openapi("AgentCapabilities");

export const PropertySummarySchema = z
  .object({
    total_count: z.number().int(),
    count_by_type: z.record(z.string(), z.number().int()),
    tags: z.array(z.string()),
    publisher_count: z.number().int(),
  })
  .openapi("PropertySummary");

const MemberRefSchema = z.object({
  slug: z.string().optional(),
  display_name: z.string().optional(),
  membership_tier: z.string().optional().openapi({
    description:
      "Raw AAO membership tier enum (e.g. `individual_professional`, `company_leader`). Present only when the profile owner has set their member card to public (`is_public=true`) AND the org has a resolvable tier. Absent for private profiles and for orgs without an active tier-bearing subscription.",
  }),
  membership_tier_label: z.string().optional().openapi({
    description:
      "Human-readable label for `membership_tier` (e.g. `Professional`, `Partner`, `Leader`). Matches the AAO pricing page. Use this for UI display; the raw enum is for programmatic gating. Presence rules match `membership_tier`.",
  }),
  is_founding_member: z.boolean().optional().openapi({
    description:
      "True when the profile owner carries the Founding Member badge (joined before the founding-cohort cutoff). Surfaced when the profile owner has set their member card to public (`is_public=true`). Absent for private profiles. Founding Member is orthogonal to tier — founding orgs typically display both (e.g. Scope3 shows `Partner` + `Founding Member`).",
  }),
});

const BrandValidationIssueSchema = z.object({
  field: z.string(),
  message: z.string(),
  severity: z.literal("error"),
});

const BrandValidationWarningSchema = z.object({
  field: z.string(),
  message: z.string(),
  suggestion: z.string().optional(),
});

const LiveBrandJsonValidationSchema = z.object({
  valid: z.boolean(),
  url: z.string(),
  status_code: z.number().int().optional(),
  errors: z.array(BrandValidationIssueSchema),
  warnings: z.array(BrandValidationWarningSchema),
});

export const ResolvedBrandSchema = z
  .object({
    canonical_id: z.string().openapi({ example: "acmecorp.com" }),
    canonical_domain: z.string().openapi({ example: "acmecorp.com" }),
    brand_name: z.string().openapi({ example: "Acme Corp" }),
    names: z.array(LocalizedNameSchema).optional(),
    keller_type: z
      .enum(["master", "sub_brand", "endorsed", "independent"])
      .optional(),
    parent_brand: z.string().optional(),
    house_domain: z.string().optional(),
    claimed_house_domain: z.string().optional().openapi({
      description: "House the requested domain claims. This field never extends trust on its own; `relationship_trust` reports whether the reciprocal declaration is current enough to do so.",
    }),
    house_name: z.string().optional(),
    relationship_trust: z.enum([
      "inline",
      "mutual",
      "leaf_only",
      "house_only",
      "standalone",
      "unverifiable",
    ]).optional().openapi({
      description: [
        "How the brand-to-house relationship was established.",
        "`inline`: the house's own document defines the brand.",
        "`mutual`: both sides publish the relationship — the trust-extending edge.",
        "`leaf_only`: the brand claims a house whose reciprocal declaration is missing, not yet active, or too old to extend trust.",
        "`house_only`: a house claims the brand, which has not reciprocated.",
        "`standalone`: the brand claims no house.",
        "`unverifiable`: a claimed house could not be checked.",
      ].join(" "),
    }),
    relationship_verified_at: z.string().datetime().optional().openapi({
      description: "When both sides of a mutual relationship were last seen agreeing. Present only for `mutual`, and it does not advance while the house side is unreachable, so callers can apply their own edge-aging policy.",
      example: "2026-07-28T12:00:00Z",
    }),
    relationship_declared_at: z.string().datetime().optional().openapi({
      description: "When the house declared the relationship in `brand_refs[].effective_at`, or the resolver's durable first observation if the publisher omitted that field. Callers can apply a declaration-age ceiling independently of `relationship_verified_at`.",
      example: "2026-01-29T12:00:00Z",
    }),
    promoted_from_schema: z.string().optional().openapi({
      description: "Set when a pre-v3 document was promoted to a canonical v3 document for this response. Identity only — legacy relationship data is preserved opaquely, never promoted to a trust claim.",
    }),
    migration_warnings: z.array(BrandValidationWarningSchema).optional().openapi({
      description: "Loss or ambiguity encountered while promoting a pre-v3 document. A `house` warning means the legacy house object was preserved only as opaque metadata and did not establish a trusted relationship.",
    }),
    brand_agent_url: z.string().optional(),
    brand_manifest: z.record(z.string(), z.unknown()).optional().openapi({
      description: "Stored or origin brand manifest. Each logo object in `logos[]` (and in `brands[].logos[]`) carries `background`, the brand.json field naming the background the logo is drawn for: `light-bg` (dark ink), `dark-bg` (light ink) or `transparent-bg`. A declared `background` in that enum is returned as published; any other declared value is treated as undeclared and is never returned. Otherwise it comes from a `light-bg` or `dark-bg` tag, then a `transparent-bg` tag, and for AgenticAdvertising.org-hosted logos from the luminance of the rendered logo (`light-bg` or `dark-bg`). It is absent when none of these is known.",
    }),
    brand: z.record(z.string(), z.unknown()).optional().openapi({
      description: "Complete brand entry selected from the same source as this response, retaining brand.json field shapes including localized names, tagline, fonts, colors, and tone. A portfolio contributes only the uniquely selected inline entry; a canonical document contributes the brand document itself. Absent for unresolved/ambiguous entries and agent-only or unexpanded pointer documents. Existing brand_manifest semantics are unchanged; brand is identity data, not additional relationship authorization. Logos in `brand.logos[]` carry `background` on the same rules as `brand_manifest.logos[]`.",
    }),
    source: z.enum(["hosted", "brand_json", "community", "enriched", "stub"]).openapi({
      description: "Provenance of the selected record, not relationship authorization. Deterministic precedence is `hosted` > `brand_json` > `community` > `enriched` > `stub`; normal reads prefer the durable stored winner on a source tie, while `fresh=true` lets a successful live origin read win a tie. `brand_json`: the domain's own /.well-known/brand.json. `hosted`: registered by an owner whose control of the domain was verified. `community`: contributed by a member. `enriched`: third-party enrichment. `stub`: a minimal organization-derived placeholder awaiting stronger evidence.",
    }),
    enrichment_provider: z.string().optional().openapi({
      description: "Preferred open-ended attribution/diagnostic identifier for the enrichment writer. Present only when `source` is `enriched`; it is not a trust tier or behavioral switch.",
    }),
    provenance_provider: z.string().optional().openapi({
      description: "Deprecated compatibility alias for `enrichment_provider`. Present only when `source` is `enriched`; it is not a trust tier or behavioral switch.",
      deprecated: true,
    }),
    live_brand_json: LiveBrandJsonValidationSchema.optional().openapi({
      description: "This request's origin-validation diagnostics when `fresh=true` falls back to a stored registry record. Presence means the response is stored evidence, not a successful live-origin read.",
    }),
  })
  .openapi("ResolvedBrand");

export const CompanySearchResultSchema = z
  .object({
    domain: z.string().openapi({ example: "coca-cola.com" }),
    canonical_domain: z.string().openapi({ example: "coca-cola.com" }),
    brand_name: z.string().openapi({ example: "The Coca-Cola Company" }),
    house_domain: z.string().optional().openapi({ example: "coca-cola.com" }),
    keller_type: z
      .enum(["master", "sub_brand", "endorsed", "independent"])
      .optional(),
    parent_brand: z.string().optional(),
    brand_agent_url: z.string().optional(),
    source: z.string().openapi({ example: "community" }),
    relationship_trust: z
      .enum(["inline", "mutual", "leaf_only", "house_only", "standalone", "unverifiable"])
      .optional()
      .openapi({
        description:
          "Trust verdict for the brand-to-house relationship. Absent means not yet computed — absent MUST NOT be interpreted as `standalone`.",
      }),
    relationship_verified_at: z
      .string()
      .datetime()
      .optional()
      .openapi({
        description: "When the mutual-assertion edge was last confirmed by both sides. Present only when relationship_trust is `mutual`.",
      }),
    claimed_house_domain: z
      .string()
      .optional()
      .openapi({
        description:
          "Unilateral parent claim from the brand's own document. Not trust-extending. Present for `leaf_only` and `unverifiable`.",
      }),
  })
  .openapi("CompanySearchResult");

export const FindCompanyResultSchema = z
  .object({
    results: z.array(CompanySearchResultSchema),
  })
  .openapi("FindCompanyResult");

export const ResolvedPropertySchema = z
  .object({
    publisher_domain: z.string().openapi({ example: "examplepub.com" }),
    source: z.enum(["adagents_json", "hosted", "discovered"]),
    authorized_agents: z
      .array(
        z.object({
          url: z.string(),
          authorized_for: z.string().optional(),
        })
      )
      .optional(),
    properties: z
      .array(
        z.object({
          id: z.string().optional(),
          type: z.string().optional(),
          name: z.string().optional(),
          identifiers: z.array(PropertyIdentifierSchema).optional(),
          tags: z.array(z.string()).optional(),
        })
      )
      .optional(),
    contact: z
      .object({
        name: z.string().optional(),
        email: z.string().optional(),
      })
      .optional(),
    verified: z.boolean(),
  })
  .openapi("ResolvedProperty");

export const BrandRegistryItemSchema = z
  .object({
    domain: z.string().openapi({ example: "acmecorp.com" }),
    brand_name: z.string().optional().openapi({ example: "Acme Corp" }),
    source: z.enum(["hosted", "brand_json", "community", "enriched", "stub"]),
    has_manifest: z.boolean(),
    verified: z.boolean(),
    house_domain: z.string().optional(),
    keller_type: z
      .enum(["master", "sub_brand", "endorsed", "independent"])
      .optional(),
    relationship_trust: z
      .enum(["inline", "mutual", "leaf_only", "house_only", "standalone", "unverifiable"])
      .optional()
      .openapi({
        description:
          "Trust verdict for the brand-to-house relationship, cached from the last crawler resolution. Absent means not yet computed — absent MUST NOT be interpreted as `standalone`.",
      }),
    relationship_verified_at: z
      .string()
      .datetime()
      .optional()
      .openapi({
        description: "When the mutual-assertion edge was last confirmed by both sides. Present only when relationship_trust is `mutual`.",
      }),
    claimed_house_domain: z
      .string()
      .optional()
      .openapi({
        description:
          "Unilateral parent claim from the brand's own document. Not trust-extending. Present for `leaf_only` and `unverifiable`.",
      }),
    house_link: z
      .enum(["confirmed", "house_declared", "brand_declared", "inferred"])
      .optional()
      .openapi({
        description:
          "Present when the list is filtered by `house_domain`: how this brand is known to belong to that house. `confirmed` means both sides publish the link or the brand redirects to the house, and is the only value that extends trust. `house_declared` means the house's own manifest lists the brand and the house has shown it controls its domain. `brand_declared` means the brand's own brand.json names the house. `inferred` means an enrichment or community record links them.",
      }),
  })
  .openapi("BrandRegistryItem");

export const PropertyRegistryItemSchema = z
  .object({
    domain: z.string().openapi({ example: "examplepub.com" }),
    source: z.enum([
      "adagents_json",
      "hosted",
      "community",
      "discovered",
      "enriched",
    ]),
    property_count: z.number().int(),
    agent_count: z.number().int(),
    verified: z.boolean(),
  })
  .openapi("PropertyRegistryItem");

export const ComplianceRunProvenanceSchema = z.object({
  grading_policy_version: z.string(),
  compliance_bundle_version: z.string().nullable(),
  sdk_version: z.string(),
  agent_build_version: z.string().nullable().openapi({ description: 'Agent-reported adcp.build_version; null when not supplied. Never inferred from the endpoint.' }),
  agent_library_version: z.string().nullable(),
  test_session_id: z.string().nullable(),
  timeout_ms: z.number().nullable(),
  storyboard_start_offset: z.number().nullable(),
  auth_type: z.string().nullable(),
  tolerated_undefined_specialisms: z.array(z.string()).optional().openapi({ description: "Declared specialisms the graded compliance release does not define. Capability resolution skipped them instead of voiding the run; they were not graded. Absent on ordinary runs." }),
  runner_capabilities: z.object({
    webhook_receiver: z.boolean(),
    contracts: z.array(z.string()),
  }).optional().openapi({ description: "What the hosted runner offered the agent on this run: whether a webhook receiver was attached and which test-kit contracts were configured. A step skipped for lack of one of these is a runner gap, not the agent's. Absent on runs recorded before it was captured." }),
  adcp3_0_only: z.literal(true).optional().openapi({ description: "The agent was graded on AdCP 3.0 because it answered get_adcp_capabilities as an AdCP 3 agent without adcp.supported_versions, both at every hosted line and on this run. Such a run can update the agent's 3.0 badge only. Absent on every other run." }),
}).openapi('ComplianceRunProvenance');

export const AgentComplianceSchema = z
  .object({
    provenance: ComplianceRunProvenanceSchema.nullable().optional(),
    status: z.enum(["passing", "degraded", "failing", "unknown"]),
    requested_compliance_target: z.string().nullable().optional().openapi({ description: "Requested compliance target before alias resolution, e.g. 3.0 or 3.1-beta." }),
    adcp_version: z.string().nullable().optional().openapi({ description: "Concrete AdCP compliance bundle version used for the latest run, e.g. 3.0.12." }),
    lifecycle_stage: z.enum(["development", "testing", "production", "deprecated"]),
    tracks: z.record(z.string(), z.string()).openapi({ example: { core: "pass", products: "fail" } }),
    track_details: z.array(z.object({
      track: z.string(),
      status: z.string(),
      scenario_count: z.number().int(),
      passed_count: z.number().int(),
      duration_ms: z.number(),
      has_coverage_gap_skip: z.boolean().optional(),
      has_runner_gap_skip: z.boolean().optional().openapi({ description: "Some steps in this track were not exercised because the hosted runner did not offer what they need, such as a webhook receiver or a test-kit contract. A runner-side gap, not the agent's: it does not set has_coverage_gap_skip or coverage_incomplete. Absent when there is none." }),
      skipped_by_reason: z.record(z.string(), z.number().int()).optional().openapi({ description: "Skipped steps in this track, counted by skip reason (e.g. fixture_unavailable, missing_test_controller, capability_unsupported). Absent when nothing was skipped." }),
    })).optional().openapi({ description: "Latest-run per-track summary. A track with has_coverage_gap_skip=true has steps that were not exercised for a setup reason, such as a runner fixture gap (fixture_unavailable) or a missing comply_test_controller. The track may still pass. Steps the hosted runner could not exercise because it did not offer what they need are reported as has_runner_gap_skip, not as coverage gaps." }),
    coverage_incomplete: z.boolean().optional().openapi({ description: "True when any track in the latest run has a coverage-gap skip. Reported beside status, not folded into it: a passing run can have incomplete coverage, and storyboards that were not exercised do not count toward verification badges. Gaps the hosted runner owns, such as no webhook receiver or an unconfigured test-kit contract, do not set it." }),
    streak_days: z.number().int(),
    last_checked_at: z.string().nullable(),
    headline: z.string().nullable(),
    monitoring_paused: z.boolean().optional(),
    check_interval_hours: z.number().int().optional(),
    verified: z.boolean().optional(),
    verified_roles: z.array(BadgeRoleSchema).optional()
      .openapi({ description: "Canonical badge roles the agent is AgenticAdvertising.org Verified for (e.g. media-buy, creative)." }),
    verified_role_versions: z.record(z.string(), z.array(z.string())).optional()
      .openapi({ description: "Active AgenticAdvertising.org Verified AdCP releases for each verified role, keyed by canonical badge role and sorted newest-first (e.g. { media-buy: ['3.3', '3.2'] }). Use this when choosing a version-pinned badge URL." }),
  })
  .openapi("AgentCompliance");

export const VerificationBadgeSchema = z
  .object({
    role: BadgeRoleSchema
      .openapi({ description: "Canonical role this verification badge covers." }),
    adcp_version: z.string()
      .openapi({ description: "AdCP release this badge was issued against, MAJOR.MINOR (e.g. '3.2', '3.3'). Load-bearing for badge identity — pairs with the (agent_url, role, adcp_version) PK." }),
    verified_at: z.string(),
    verified_specialisms: z.array(z.enum(ADCP_SPECIALISMS as [string, ...string[]]))
      .openapi({ description: "Specialisms demonstrably passed (enums/specialism.json). Preview specialisms are excluded from stable badges." }),
    verification_modes: z.array(z.enum(VERIFICATION_MODES as readonly [string, ...string[]])).min(1)
      .openapi({ description: "Evidence modes earned. 'spec' = AdCP storyboards were exercised; 'live' = production traffic was observed. Independent of grading_profile and always non-empty when a badge is present." }),
    grading_profile: z.enum(['legacy', 'spec']).openapi({
      description: "Grading profile that produced the public badge. 'spec' means Strict Spec grading; this is independent of the 'spec' evidence mode.",
    }),
    grading_profile_revision: z.number().int().nonnegative().optional(),
    first_failing_spec_at: z.string().datetime().nullable().optional().openapi({
      description: 'Start of the current Strict Spec failure episode. Null when no Strict Spec failure clock is active.',
    }),
    verified_protocol_version: z.string().nullable(),
    badge_url: z.string().optional()
      .openapi({ description: "Legacy URL — auto-upgrades to the highest active version. For version-pinned embedding, derive `/api/registry/agents/{encoded_url}/badge/{role}/{adcp_version}.svg` where `{encoded_url}` is `encodeURIComponent(agent_url)`." }),
  })
  .openapi("VerificationBadge");

const GradingProfileOutcomeSchema = z.object({
  available: z.boolean(),
  status: z.enum(['passing', 'partial', 'failing']).nullable(),
  observed_status: z.enum(['passing', 'partial', 'failing']).nullable(),
  explanation: z.string(),
  assessment_id: z.string().uuid().optional(),
  selectable: z.boolean().optional(),
  public_effect: z.enum(['unchanged', 'issue', 'restore', 'regrade', 'degrade', 'revoke']).optional(),
  grace_deadline: z.string().datetime().nullable().optional(),
});

const GradingProfileComparisonBaseSchema = z.object({
  role: BadgeRoleSchema.optional(),
  adcp_version: z.string().optional(),
  availability: z.enum(['current', 'stale', 'pending', 'temporarily_unavailable']),
  unavailable_reason: z.string().nullable(),
  selected_profile: z.enum(['legacy', 'spec']),
  selection_enabled: z.boolean(),
  selection_revision: z.number().int().nonnegative().optional(),
  first_failing_spec_at: z.string().datetime().nullable().optional(),
  legacy_selection_allowed_until: z.string().datetime().nullable().optional(),
  source_run_id: z.string().uuid().optional(),
  evaluator_policy_version: z.string().optional(),
  requested_compliance_target: z.string().nullable().optional(),
  compliance_bundle_version: z.string().nullable(),
  assessed_at: z.string().datetime().nullable().optional(),
  source_tested_at: z.string().datetime().nullable().optional(),
  stale: z.boolean().optional(),
  incomplete: z.boolean().optional(),
  public_impact: z.string().optional(),
  profiles: z.object({
    legacy: GradingProfileOutcomeSchema,
    spec: GradingProfileOutcomeSchema,
    sandbox: GradingProfileOutcomeSchema,
  }).nullable(),
});

const AgentGradingEvidenceSchema = z.object({
    run_complete: z.boolean(),
    bundle_evidence_present: z.boolean(),
    selected_storyboard_count: z.number().int().nonnegative(),
    controller_gap_phase_count: z.number().int().nonnegative(),
    observed_failure_count: z.number().int().nonnegative(),
    flat_failure_count: z.number().int().nonnegative(),
    unattributed_failure_count: z.number().int().nonnegative(),
    sandbox_unresolved_bundle_count: z.number().int().nonnegative(),
});

const BadgeGradingEvidenceSchema = z.object({
  specialisms: z.array(z.string()),
  relevant_bundle_count: z.number().int().nonnegative(),
  relevant_bundle_ids: z.array(z.string()),
  failing_bundle_count: z.number().int().nonnegative(),
  incomplete_bundle_count: z.number().int().nonnegative(),
  incomplete_bundle_ids: z.array(z.string()).optional().openapi({
    description: "Relevant bundles, as kind:id, that keep Strict Spec partial because their evidence is incomplete: an untested or partially covered storyboard, including runner and test-kit gaps.",
  }),
  not_applicable_universal_bundle_ids: z.array(z.string()).optional().openapi({
    description: "Universal bundles left partial only because the agent does not offer the surface: it advertises none of the tools for a surface it does not declare, or it does not advertise request signing for signed_requests. They do not count as incomplete.",
  }),
  relevant_failure_count: z.number().int().nonnegative(),
  missing_universal_bundle: z.boolean(),
  missing_protocol_bundle: z.boolean(),
  missing_specialism_bundles: z.array(z.string()),
  evaluator: z.string(),
});

export const GradingProfileComparisonSchema = z.discriminatedUnion('scope', [
  GradingProfileComparisonBaseSchema.extend({
    scope: z.literal('agent'),
    evidence: AgentGradingEvidenceSchema.optional(),
  }),
  GradingProfileComparisonBaseSchema.extend({
    scope: z.literal('badge'),
    role: BadgeRoleSchema,
    adcp_version: z.string(),
    source_run_id: z.string().uuid(),
    evaluator_policy_version: z.string(),
    compliance_bundle_version: z.string(),
    evidence: BadgeGradingEvidenceSchema,
  }),
]).openapi('GradingProfileComparison');

const RoleEligibilityBlockerSchema = z.object({
  code: z.enum([
    'storyboards_failing',
    'storyboards_partial',
    'storyboards_untested',
  ]),
}).openapi('RoleEligibilityBlocker');

const RoleEligibilitySchema = z.object({
  eligible: z.boolean(),
  blockers: z.array(RoleEligibilityBlockerSchema),
}).openapi('RoleEligibility');

const ComplianceEligibilitySchema = z.object({
  criteria_version: z.string().openapi({
    description: 'Version of the badge eligibility criteria and blocker vocabulary.',
    example: '2026-08',
  }),
  blockers: z.array(z.object({ code: z.literal('no_declared_specialisms') })).openapi({
    description: 'Agent-level blockers. no_declared_specialisms appears when no supported, stable badge role can be derived from the declaration.',
  }),
  roles: z.partialRecord(BadgeRoleSchema, RoleEligibilitySchema),
}).openapi('ComplianceEligibility');

const OwnerComplianceEligibilitySchema = z.object({
  criteria_version: z.string(),
  eligible: z.boolean().nullable().openapi({
    description: 'Whether the owner membership tier grants badge eligibility. Null for non-owners.',
  }),
  blockers: z.array(z.object({
    code: z.literal('membership_tier_ineligible'),
  })).openapi({
    description: 'Owner-only membership blockers. Empty for non-owners.',
  }),
}).openapi('OwnerComplianceEligibility');

export const StoryboardSkippedStepSchema = z
  .object({
    step_id: z.string().nullable().openapi({ description: "Skipped step id (derived from the title when the runner omits it)." }),
    title: z.string().nullable(),
    task: z.string().nullable(),
    reason: z.string().nullable().openapi({ description: "Runner skip reason, e.g. prerequisite_failed or controller_seeding_failed." }),
    detail: z.string().nullable().openapi({ description: "Redacted runner skip detail. May echo agent-supplied text." }),
    blocked_by_step_id: z.string().nullable().openapi({ description: "Nearest earlier step in the same storyboard that did not pass, when one exists." }),
    blocked_by_step_title: z.string().nullable(),
    blocked_by_reason: z.string().nullable().openapi({ description: "'failed', or the skip reason of the earlier step." }),
  })
  .openapi("StoryboardSkippedStep");

export const StoryboardVerdictContributorSchema = z
  .object({
    kind: z.string().nullable().openapi({ description: "step, assertion, phase or requirement." }),
    id: z.string().nullable().openapi({ description: "Step id, assertion id, phase id, or requirement name." }),
    reason: z.string().nullable().openapi({ description: "The verdict reason this row supports." }),
    status: z.string().nullable().openapi({ description: "failed, skipped, or not_passed." }),
    phase_id: z.string().nullable(),
    pass_index: z.number().int().nullable().openapi({ description: "1-based pass index in multi-pass runs." }),
    skip_reason: z.string().nullable().openapi({ description: "Runner skip reason, when the step was skipped." }),
    requirement: z.string().nullable().openapi({ description: "Unmet requirement named by the skip, e.g. controller." }),
    message: z.string().nullable().openapi({ description: "Redacted runner text. May echo agent-supplied values." }),
  })
  .openapi("StoryboardVerdictContributor");

export const StoryboardVerdictExplanationSchema = z
  .object({
    reason: z.string().openapi({
      description: "Runner verdict_reason: step_failed, assertion_failed, controller_prerequisite_unmet, required_phase_not_executed, no_executed_steps, fixture_error, coverage_unverified, runner_error, or unexplained. runner_error is not an agent failure.",
    }),
    detail: z.string().nullable().openapi({ description: "One-line redacted runner explanation. May echo agent-supplied values." }),
    contributing: z.array(StoryboardVerdictContributorSchema).openapi({ description: "Up to 10 steps, assertions, phases or requirements behind the verdict." }),
  })
  .openapi("StoryboardVerdictExplanation");

export const AgentComplianceDetailSchema = z
  .object({
    provenance: ComplianceRunProvenanceSchema.nullable().optional(),
    agent_url: z.string(),
    requested_compliance_target: z.string().nullable().optional().openapi({ description: "Requested compliance target before alias resolution, e.g. 3.0 or 3.1-beta. Null for legacy rows before target recording." }),
    adcp_version: z.string().nullable().optional().openapi({ description: "Concrete AdCP compliance bundle version used for the latest run, e.g. 3.0.12. Null for legacy rows before version recording." }),
    status: z.enum(["passing", "degraded", "failing", "unknown", "opted_out"]),
    selected_grading_statuses: z.array(z.object({
      role: BadgeRoleSchema,
      adcp_version: z.string(),
      grading_profile: z.enum(['legacy', 'spec']),
      grading_status: z.enum(['passing', 'partial', 'failing']).nullable(),
      availability: z.enum(['current', 'unavailable']),
      badge_status: z.enum(['active', 'degraded', 'revoked']).nullable(),
      revision: z.string(),
    })).optional().openapi({
      description: 'Public exact role/version status for every explicit grading selection. This is authoritative for the selected badge identity; the top-level status remains the agent-wide compliance summary.',
    }),
    lifecycle_stage: z.enum(["development", "testing", "production", "deprecated"]),
    compliance_opt_out: z.boolean().optional(),
    badge_requalification_required: z.boolean().optional().openapi({
      description: "True when monitoring is enabled but badges remain suppressed until a fresh passing full-suite run completes.",
    }),
    refresh_availability: z.object({
      available: z.boolean(),
    }).optional().openapi({
      description: "Whether authenticated owners and administrators can queue an agent refresh.",
    }),
    tracks: z.record(z.string(), z.string()).optional(),
    track_details: z.array(z.object({
      track: z.string(),
      status: z.string(),
      scenario_count: z.number().int(),
      passed_count: z.number().int(),
      duration_ms: z.number(),
      has_coverage_gap_skip: z.boolean().optional(),
      has_runner_gap_skip: z.boolean().optional().openapi({ description: "Some steps in this track were not exercised because the hosted runner did not offer what they need, such as a webhook receiver or a test-kit contract. A runner-side gap, not the agent's: it does not set has_coverage_gap_skip or coverage_incomplete. Absent when there is none." }),
      skipped_by_reason: z.record(z.string(), z.number().int()).optional().openapi({ description: "Skipped steps in this track, counted by skip reason (e.g. fixture_unavailable, missing_test_controller, capability_unsupported). Absent when nothing was skipped." }),
    })).optional().openapi({ description: "Latest-run per-track summary. A track with has_coverage_gap_skip=true has steps that were not exercised for a setup reason, such as a runner fixture gap (fixture_unavailable) or a missing comply_test_controller. The track may still pass. Steps the hosted runner could not exercise because it did not offer what they need are reported as has_runner_gap_skip, not as coverage gaps." }),
    coverage_incomplete: z.boolean().optional().openapi({ description: "True when any track in the latest run has a coverage-gap skip. Reported beside status, not folded into it: a passing run can have incomplete coverage, and storyboards that were not exercised do not count toward verification badges. Gaps the hosted runner owns, such as no webhook receiver or an unconfigured test-kit contract, do not set it." }),
    streak_days: z.number().int().optional(),
    last_checked_at: z.string().nullable().optional(),
    last_passed_at: z.string().nullable().optional(),
    last_failed_at: z.string().nullable().optional(),
    headline: z.string().nullable().optional(),
    status_changed_at: z.string().nullable().optional(),
    storyboards_passing: z.number().int().optional(),
    storyboards_total: z.number().int().optional(),
    latest_attempt: z.object({
      id: z.string().uuid(),
      tested_at: z.string(),
      triggered_by: z.enum(['heartbeat', 'owner_test', 'manual', 'webhook']),
      completeness: z.enum(['complete', 'timed_out', 'not_completed']),
      is_authoritative: z.boolean(),
      requested_compliance_target: z.string().nullable(),
      storyboards_completed: z.number().int().nullable(),
      storyboards_total: z.number().int().nullable(),
      first_blocker: z.string().nullable(),
    }).nullable().optional().openapi({
      description: 'Owner/operator-only newest persisted full assessment, including audit-only timeouts. Null for other viewers. This does not change the public verdict.',
    }),
    heartbeat_timeout: z.object({
      run_id: z.string().uuid(),
      timed_out_at: z.string().datetime(),
      duration_ms: z.number().int().nullable(),
      timeout_ms: z.number().int().nullable(),
      storyboards_completed: z.number().int().nullable(),
      storyboards_total: z.number().int().nullable(),
      consecutive: z.number().int(),
      consecutive_capped: z.boolean().openapi({
        description: 'True when the streak filled the lookback window, so the real run of timeouts may be longer than `consecutive`.',
      }),
      published_at: z.string().datetime().nullable(),
      summary: z.string().openapi({
        description: 'Ready-to-render owner-facing sentence. Built only from platform- and runner-generated values; no agent response text.',
      }),
    }).nullable().optional().openapi({
      description: 'Owner/operator-only. Present while the newest scheduled heartbeat ran out of time, so the owner can see that the published result is not being refreshed. Null for other viewers and once a later heartbeat completes. This does not change the public verdict.',
    }),
    check_interval_hours: z.number().int().optional().openapi({ description: "How often the heartbeat re-tests this agent, in hours" }),
    declared_specialisms: z.array(z.string()).optional().openapi({ description: "Specialisms the agent declared in get_adcp_capabilities, from the latest run" }),
    specialism_status: z.record(z.string(), z.enum(['passing', 'failing', 'untested', 'unknown', 'not_applicable'])).optional().openapi({ description: "Per-specialism pass/fail/untested status — keyed on declared specialism, derived from the matching storyboard's status. `not_applicable` means AdCP introduced the specialism after the compliance release this run graded, so it could not be tested." }),
    eligibility: ComplianceEligibilitySchema.optional().openapi({
      description: 'Public machine-readable badge eligibility by role. Contains only declared-specialism and storyboard blockers; membership tier is owner-scoped separately.',
    }),
    storyboard_statuses: z.array(z.object({
      storyboard_id: z.string(),
      requested_compliance_target: z.string().nullable().optional(),
      adcp_version: z.string().nullable().optional(),
      title: z.string(),
      category: z.string().nullable(),
      track: z.string().nullable(),
      status: z.enum(["passing", "failing", "partial", "untested"]),
      steps_passed: z.number().int(),
      steps_total: z.number().int(),
      failure_count: z.number().int(),
      skipped_count: z.number().int(),
      first_failed_step_id: z.string().nullable().openapi({ description: "First failed step id. Populated only for members of the organization that owns the agent and AAO operators; null for other callers." }),
      first_failed_step_title: z.string().nullable().openapi({ description: "First failed step title. Populated only for members of the organization that owns the agent and AAO operators; null for other callers." }),
      first_failed_step_task: z.string().nullable().openapi({ description: "Task/tool name for the first failed step. Populated only for members of the organization that owns the agent and AAO operators; null for other callers." }),
      first_failure_message: z.string().nullable().openapi({ description: "Runner error/detail text for the first failed step. Populated only for members of the organization that owns the agent and AAO operators; null for other callers." }),
      first_failure_validations: z.array(z.any()).openapi({ description: "Validation evidence for the first failure. Populated only for owners and empty for other callers." }),
      skipped_steps: z.array(StoryboardSkippedStepSchema).openapi({ description: "Up to 5 cascaded prerequisite skips with runner reason/detail and the nearest earlier non-passing step. Populated only for owners and empty for other callers." }),
      verdict_explanation: StoryboardVerdictExplanationSchema.nullable().openapi({ description: "Why the storyboard failed when no counted step did (adcp#8576). Populated only for owners and operators; null for other callers and for passing or step-level verdicts." }),
      last_tested_at: z.string().nullable(),
      last_passed_at: z.string().nullable(),
    })).optional().openapi({ description: "Public per-storyboard verdicts and aggregate step counts. First-failure diagnostic fields are populated only for owners; scalar diagnostics are null and validation evidence is empty for other callers." }),
    notices: z.array(PublicComplianceNoticeSchema.openapi("PublicComplianceNotice")).max(PUBLIC_COMPLIANCE_NOTICE_LIMITS.maxNotices).optional().openapi({ description: "Public-safe run-summary notices from the latest non-dry-run compliance run. Unknown code/severity values are preserved verbatim; private fields are omitted." }),
    observations: z.array(z.object({
      category: z.string(),
      severity: z.string(),
      message: z.string(),
    })).optional().openapi({ description: "Public-safe advisory observations from the latest non-dry-run compliance run. Raw evidence is intentionally omitted; this array is not merged across runs, so cleared advisories disappear on the next fresh run." }),
    v4_readiness: z.object({
      registry_version: z.string(),
      target_version: z.string(),
      checks: z.array(z.object({
        id: z.string().openapi({ description: "Stable check id from universal/v4-compatibility.yaml." }),
        status: z.enum(["passed", "failing", "not_observable"]),
        reason: z.enum([
          "storyboard_not_run",
          "step_not_run",
          "step_skipped",
          "not_graded",
          "notice_absent",
          "not_observed_by_suite",
        ]).nullable().openapi({ description: "Why a not_observable check could not be graded. Null for passed and failing." }),
        issue: z.number().int().nullable(),
        change: z.string().nullable(),
        detection: z.string(),
        fix: z.string(),
        guide_url: z.string().nullable().openapi({ description: "Migration guide anchor for the check." }),
      }).openapi("V4ReadinessCheck")),
    }).nullable().optional().openapi({
      description: "Advisory AdCP 4.0 readiness from the latest non-dry-run compliance run, graded against universal/v4-compatibility.yaml. Does not affect 3.x verification or conformance. Null when the latest run predates the report.",
    }),
    membership_tier: z.string().nullable().optional().openapi({ description: "Owner-scoped: the agent owner's membership tier. Populated only when the authenticated viewer owns the agent; null otherwise. Field is always present so response shape doesn't reveal ownership." }),
    membership_tier_label: z.string().nullable().optional().openapi({ description: "Owner-scoped: human-readable label for membership_tier (e.g. 'Builder'). Null for non-owners." }),
    subscription_status: z.string().nullable().optional().openapi({ description: "Owner-scoped: the agent owner's subscription status (active, past_due, trialing, etc.). Null for non-owners." }),
    is_api_access_tier: z.boolean().optional().openapi({ description: "Owner-scoped: true when the owner's tier and subscription status grant badge eligibility. False for non-owners. Single source of truth — UI should not re-derive." }),
    eligibility_owner: OwnerComplianceEligibilitySchema.optional().openapi({
      description: 'Owner-scoped membership leg of badge eligibility. Non-owners receive eligible: null and an empty blocker list.',
    }),
    verdict_source: z.enum(["heartbeat", "owner_test", "manual", "webhook"]).nullable().optional()
      .openapi({ description: "Owner-scoped: triggered_by value of the most recent non-dry-run compliance check. Null for non-owners and when no run has been recorded. Operators use this as a UX cue ('did this verdict come from my recent test or the system heartbeat?')." }),
    verified: z.boolean().optional(),
    verified_badges: z.array(VerificationBadgeSchema).optional(),
    grading_profile_comparisons: z.array(GradingProfileComparisonSchema).optional().openapi({
      description: "Owner/admin-only comparisons from one source run. Exact badge-scope rows allow Legacy or Strict Spec selection; Sandbox remains preview-only. Empty for other viewers. Reading never contacts the agent.",
    }),
  })
  .openapi("AgentComplianceDetail");

export const AgentVerificationSchema = z
  .object({
    agent_url: z.string(),
    verified: z.boolean(),
    badges: z.array(VerificationBadgeSchema),
    registry_url: z.string().optional(),
  })
  .openapi("AgentVerification");

export const StoryboardStatusSchema = z
  .object({
    storyboard_id: z.string(),
    requested_compliance_target: z.string().nullable().optional().openapi({ description: "Requested compliance target from the run that produced this storyboard verdict, e.g. 3.0 or 3.1-beta." }),
    adcp_version: z.string().nullable().optional().openapi({ description: "Concrete AdCP compliance bundle version from the run that produced this storyboard verdict." }),
    title: z.string(),
    category: z.string().nullable(),
    track: z.string().nullable(),
    status: z.enum(["passing", "failing", "partial", "untested"]),
    steps_passed: z.number().int(),
    steps_total: z.number().int(),
    failure_count: z.number().int().openapi({ description: "Root failing or actionable skipped step count. Cascaded prerequisite skips are excluded." }),
    skipped_count: z.number().int().openapi({ description: "Cascaded prerequisite skip count for this storyboard verdict." }),
    first_failed_step_id: z.string().nullable().openapi({ description: "First root failing or actionable skipped step id, when captured. Populated only for members of the organization that owns the agent and AAO operators; null for other callers." }),
    first_failed_step_title: z.string().nullable().openapi({ description: "First root failing or actionable skipped step title, when captured. Populated only for members of the organization that owns the agent and AAO operators; null for other callers." }),
    first_failed_step_task: z.string().nullable().openapi({ description: "Task/tool name for the first root failing or actionable skipped step, when captured. Populated only for members of the organization that owns the agent and AAO operators; null for other callers." }),
    first_failure_message: z.string().nullable().openapi({ description: "Runner error/detail text for the first root failing or actionable skipped step, when captured. Populated only for members of the organization that owns the agent and AAO operators; null for other callers." }),
    skipped_steps: z.array(StoryboardSkippedStepSchema).openapi({ description: "Up to 5 cascaded prerequisite skips with runner reason/detail and the nearest earlier non-passing step, when captured. Owner-scoped; empty for other callers." }),
    verdict_explanation: StoryboardVerdictExplanationSchema.nullable().openapi({ description: "Why the storyboard failed when no counted step did (adcp#8576). Populated only for owners and operators; null for other callers and for passing or step-level verdicts." }),
    last_tested_at: z.string().nullable(),
    last_passed_at: z.string().nullable(),
  })
  .openapi("StoryboardStatus");

export const FederatedAgentWithDetailsSchema = z
  .object({
    url: z.string(),
    name: z.string(),
    type: z.enum([
      "brand",
      "rights",
      "measurement",
      "governance",
      "creative",
      "sales",
      "buying",
      "signals",
      "unknown",
    ]),
    protocol: z.enum(["mcp", "a2a"]).optional(),
    description: z.string().optional(),
    mcp_endpoint: z.string().optional(),
    contact: z
      .object({
        name: z.string(),
        email: z.string(),
        website: z.string(),
      })
      .optional(),
    added_date: z.string().optional(),
    member: MemberRefSchema.optional().openapi({
      description:
        "AAO member that owns this agent record. The registry contains only agents that members have explicitly enrolled on their member profile.",
    }),
    health: AgentHealthSchema.optional(),
    stats: AgentStatsSchema.optional(),
    capabilities: AgentCapabilitiesSchema.optional(),
    compliance: AgentComplianceSchema.optional(),
    declared_urls: z.array(z.string()).optional().openapi({
      description:
        "Every raw agent_url spelling the directory has indexed under this agent's identity, with the listed (canonical) url first. The registry keys an agent by identity, folding a non-root trailing slash, but GET /v1/agents/{agent_url}/publishers matches with adagents.json agent URL matching, where the slash is significant for an entry with a path — so a client answering \"which publishers authorize this agent\" must query once per spelling here and merge the results. Publishers that authorize the agent's bare origin are returned for every spelling.",
    }),
    publisher_domains: z.array(z.string()).optional(),
    property_summary: PropertySummarySchema.optional(),
  })
  .openapi("FederatedAgentWithDetails");

export const FederatedPublisherSchema = z
  .object({
    domain: z.string(),
    member: MemberRefSchema.optional(),
    agent_count: z.number().int().optional(),
    last_validated: z.string().optional(),
    has_valid_adagents: z.boolean().optional(),
  })
  .openapi("FederatedPublisher");

const DomainAgentRefSchema = z.object({
  url: z.string(),
  authorized_for: z.string().optional(),
  member: MemberRefSchema.optional(),
});

export const DomainLookupResultSchema = z
  .object({
    domain: z.string().openapi({ example: "examplepub.com" }),
    authorized_agents: z.array(DomainAgentRefSchema),
    sales_agents_claiming: z.array(
      z.object({
        url: z.string(),
        member: MemberRefSchema.optional(),
      })
    ),
  })
  .openapi("DomainLookupResult");

export const ValidationResultSchema = z
  .object({
    valid: z.boolean(),
    domain: z.string().optional(),
    url: z.string().optional(),
    errors: z.array(z.string()).optional(),
    warnings: z.array(z.string()).optional(),
    status_code: z.number().int().optional(),
    raw_data: z.record(z.string(), z.unknown()).optional(),
  })
  .openapi("ValidationResult");

const ActivityEntrySchema = z.object({
  revision_number: z.number().int().openapi({ example: 3 }),
  editor_name: z.string().openapi({ example: "Pinnacle Media" }),
  edit_summary: z.string().openapi({ example: "Updated logo and brand colors" }),
  source: z.string().optional().openapi({ description: "Source type of the record at the time of this revision (brand_json, enriched, community)" }),
  is_rollback: z.boolean(),
  rolled_back_to: z.number().int().optional().openapi({ description: "Revision number that was restored; only present when is_rollback is true" }),
  created_at: z.string().openapi({ example: "2026-03-01T12:34:56Z" }),
});

export const BrandActivitySchema = z
  .object({
    domain: z.string().openapi({ example: "acmecorp.com" }),
    total: z.number().int().openapi({ example: 3 }),
    revisions: z.array(ActivityEntrySchema),
  })
  .openapi("BrandActivity");

export const PropertyActivitySchema = z
  .object({
    domain: z.string().openapi({ example: "examplepub.com" }),
    total: z.number().int().openapi({ example: 3 }),
    revisions: z.array(ActivityEntrySchema),
  })
  .openapi("PropertyActivity");

// ── Policy Registry ────────────────────────────────────────────

const PolicyExemplarSchema = z.object({
  scenario: z.string().openapi({ example: "Ad for alcohol shown during children's programming" }),
  explanation: z.string().openapi({ example: "Violates watershed timing rules for alcohol advertising" }),
});

export const PolicySchema = z
  .object({
    policy_id: z.string().openapi({ example: "gdpr_consent" }),
    version: z.string().openapi({ example: "1.0.0" }),
    name: z.string().openapi({ example: "GDPR Consent Requirements" }),
    description: z.string().nullable().openapi({ example: "Requirements for valid consent under GDPR" }),
    category: z.enum(["regulation", "standard"]),
    enforcement: z.enum(["must", "should", "may"]),
    jurisdictions: z.array(z.string()).openapi({ example: ["EU", "EEA"] }),
    region_aliases: z.record(z.string(), z.array(z.string())).openapi({ example: { EU: ["DE", "FR", "IT"] } }),
    policy_categories: z.array(z.string()).openapi({ example: ["age_restricted", "pharmaceutical_advertising"] }),
    channels: z.array(z.string()).nullable().openapi({ example: ["display", "video"] }),
    governance_domains: z.array(z.string()).openapi({ example: ["campaign", "creative"] }),
    effective_date: z.string().nullable().openapi({ example: "2025-05-25" }),
    sunset_date: z.string().nullable(),
    source_url: z.string().nullable().openapi({ example: "https://eur-lex.europa.eu/eli/reg/2016/679/oj" }),
    source_name: z.string().nullable().openapi({ example: "EUR-Lex" }),
    issuer: z.object({ domain: z.string(), name: z.string().optional() }).nullable().openapi({ description: "Machine-readable identity of the authoritative policy issuer" }),
    acceptance_profile: AcceptancePolicyProfileSchema.nullable().openapi({ description: "Version-pinned structured acceptance profile published with an authoritative registry policy" }),
    content_digest: z.string().regex(/^sha256:[a-f0-9]{64}$/).nullable().openapi({ description: "SHA-256 of the RFC 8785 (JCS) serialization of canonical_content. Present for immutable registry publications; null for legacy or community policies." }),
    canonical_content: z.record(z.string(), z.unknown()).nullable().openapi({ description: "Exact immutable registry policy document covered by content_digest. This excludes acceptance_profile, which has its own digest. Consumers MUST canonicalize this object with RFC 8785 before verifying content_digest." }),
    policy: z.string().openapi({ example: "Data subjects must provide freely given, specific, informed and unambiguous consent..." }),
    guidance: z.string().nullable(),
    exemplars: z
      .object({
        pass: z.array(PolicyExemplarSchema).optional(),
        fail: z.array(PolicyExemplarSchema).optional(),
      })
      .nullable(),
    ext: z.record(z.string(), z.unknown()).nullable(),
    source_type: z.enum(["registry", "community"]),
    review_status: z.enum(["pending", "approved"]),
    created_at: z.string().openapi({ example: "2026-03-01T12:00:00.000Z" }),
    updated_at: z.string().openapi({ example: "2026-03-01T12:00:00.000Z" }),
  })
  .openapi("Policy");

export const PolicySummarySchema = PolicySchema
  .omit({ policy: true, guidance: true, exemplars: true, acceptance_profile: true, content_digest: true, canonical_content: true, ext: true })
  .openapi("PolicySummary");

const PolicyRevisionEntrySchema = z.object({
  revision_number: z.number().int().openapi({ example: 2 }),
  editor_name: z.string().openapi({ example: "Pinnacle Media" }),
  edit_summary: z.string().openapi({ example: "Clarified consent requirements for minors" }),
  is_rollback: z.boolean(),
  rolled_back_to: z.number().int().optional().openapi({ description: "Revision number that was restored; only present when is_rollback is true" }),
  created_at: z.string().openapi({ example: "2026-03-01T12:34:56Z" }),
});

export const PolicyHistorySchema = z
  .object({
    policy_id: z.string().openapi({ example: "gdpr_consent" }),
    total: z.number().int().openapi({ example: 3 }),
    revisions: z.array(PolicyRevisionEntrySchema),
  })
  .openapi("PolicyHistory");

// ── Operator & Publisher Lookup ────────────────────────────────

const AgentAuthorizationSummarySchema = z.object({
  publisher_domain: z.string(),
  authorized_for: z.string().optional(),
  source: z.enum(["adagents_json", "agent_claim"]),
});

const OperatorAgentSchema = z.object({
  url: z.string(),
  name: z.string(),
  type: z.enum(["brand", "rights", "measurement", "governance", "creative", "sales", "buying", "signals", "unknown"]),
  authorized_by: z.array(AgentAuthorizationSummarySchema),
});

const AgentVisibilitySummarySchema = z.object({
  public: z.number().int().nonnegative().openapi({
    description: "Number of registered public agents, regardless of the caller's scope filter.",
  }),
  members_only: z.number().int().nonnegative().openapi({
    description:
      "Number of registered members-only agents, regardless of caller authorization or scope. Private registrations are excluded so their existence remains visible only to the profile owner.",
  }),
});

export const OperatorLookupResultSchema = z
  .object({
    domain: z.string().openapi({ example: "pubmatic.com" }),
    member: MemberRefSchema.nullable(),
    agent_visibility_summary: AgentVisibilitySummarySchema,
    agents: z.array(OperatorAgentSchema),
  })
  .openapi("OperatorLookupResult");

const PublisherPropertySchema = z.object({
  id: z.string().optional(),
  type: z.string().optional(),
  name: z.string().optional(),
  identifiers: z.array(PropertyIdentifierSchema).optional(),
  tags: z.array(z.string()).optional().openapi({
    description:
      "Arbitrary string tags on this property. The `relationship:` prefix tag (e.g. `relationship:owned`) is deprecated in favour of the `delegation_type` field and will be removed in a future release.",
  }),
  source: z.enum(["adagents_json", "community", "discovered", "brand_json"]).optional().openapi({
    description:
      "Where this property came from. `adagents_json` comes from the publisher's own adagents.json, `community` from an approved community adagents.json catalog, `discovered` from crawler or third-party signals, and `brand_json` from the publisher's brand.json when no federated-index data exists yet.",
  }),
  delegation_type: z.enum(["direct", "delegated", "ad_network"]).optional().openapi({
    description:
      "Delegation relationship declared in brand.json. Populated only when `source` is `brand_json` — for `adagents_json` and `discovered` sources the authoritative value is on the matching `authorized_agents` entry. Mirrors adagents.json `delegation_type` for bilateral verification: `direct` = the owner makes the sales decisions, even if another company runs the software or the endpoint; `delegated` = another company makes them for the owner, and sells the inventory as the owner's (operator-declared, unilateral until corroborated by the publisher's adagents.json); `ad_network` = another company makes them, and sells the inventory inside its own offer, together with inventory from other owners. `owned` properties have no `delegation_type` — ownership is implicit and has no adagents.json counterpart.",
  }),
});

const PublisherBrandSummarySchema = z.object({
  name: z.string().optional().openapi({ description: "Display name from brand.json or the registered brand row." }),
  description: z.string().optional().openapi({ description: "Short brand or house description when present in brand.json." }),
  logo_url: z.string().optional().openapi({ description: "First usable logo URL from brand.json." }),
  colors: z.array(z.string()).optional().openapi({ description: "Representative hex colors from brand.json, capped for display." }),
  industries: z.array(z.string()).optional().openapi({ description: "Industry labels from brand.json when present." }),
});

const PublisherFormatSummarySchema = z.object({
  format_option_id: z.string().optional().openapi({ description: "Stable format option identifier from adagents.json `formats[]`." }),
  display_name: z.string().openapi({ description: "Human-readable format label for catalog and publisher UI display." }),
  format_kind: z.string().openapi({ description: "Canonical format discriminator, such as `image`, `video_hosted`, `native_in_feed`, or `custom`." }),
  sample_render_url: HttpsUrlSchema.optional().openapi({
    description:
      "Optional public HTTPS page where a human can inspect a sample render of this catalog format using publisher- or community-mirror-provided example assets. Informational only; this is not a renderer endpoint, buyer-asset preview, validation result, creative approval, proof of publisher acceptance, or live delivery guarantee.",
  }),
  params: z.record(z.string(), z.unknown()).optional().openapi({ description: "Canonical format params from the publisher's adagents.json declaration." }),
  applies_to_property_ids: z.array(z.string()).optional().openapi({ description: "Property IDs this format applies to; absent means all properties." }),
  applies_to_property_tags: z.array(z.string()).optional().openapi({ description: "Property tags this format applies to; absent means all properties." }),
  seller_preference: z.string().optional().openapi({ description: "Seller preference hint from the format declaration, when present." }),
  experimental: z.boolean().optional().openapi({ description: "Whether this seller's format declaration is marked experimental." }),
});

const PublisherPlacementFormatSummarySchema = z.object({
  format_option_id: z.string().optional(),
  format_kind: z.string().openapi({ description: "Resolved canonical format kind accepted by this placement." }),
  params: z.record(z.string(), z.unknown()).optional().openapi({ description: "Resolved canonical narrowing for this placement format." }),
});

const PublisherPlacementSummarySchema = z.object({
  placement_id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  property_ids: z.array(z.string()).optional(),
  property_tags: z.array(z.string()).optional(),
  collection_ids: z.array(z.string()).optional(),
  channels: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  format_options: z.array(PublisherPlacementFormatSummarySchema).optional().openapi({
    description: "Placement format references resolved against the same response's top-level formats plus any inline canonical declarations.",
  }),
  source: z.enum(["adagents_json", "community"]).openapi({
    description: "Publisher-origin placements are adagents_json; moderator-maintained catalog placements are community.",
  }),
});

const PublisherAuthorizedAgentSchema = z.object({
  url: z.string(),
  authorized_for: z.string().optional(),
  source: z.enum(["adagents_json", "aao_hosted", "agent_claim"]).openapi({
    description:
      "How strongly this authorization is attested. `adagents_json`: the publisher's origin actually serves a valid adagents.json (origin-verified). `aao_hosted`: AAO is hosting the canonical document on the publisher's behalf — represents publisher intent but origin has NOT been verified to redirect to AAO. `agent_claim`: the agent claimed it; publisher has not confirmed.",
  }),
  properties_authorized: z.number().int().nonnegative().optional().openapi({
    description:
      "Count of this publisher's properties the agent is authorized to sell. Absent when `rollup_truncated` is set (call `/api/registry/publisher/authorization` for the per-agent count) or when properties are entirely brand.json-hydrated (no adagents.json claim has actually been made about them).",
  }),
  properties_total: z.number().int().nonnegative().optional().openapi({
    description: "Total number of properties this publisher exposes through the registry. Same value across all agents in the response. Absent when `properties_authorized` is absent.",
  }),
  publisher_wide: z.boolean().optional().openapi({
    description:
      "True when the agent has only a publisher-wide authorization row and `properties_authorized` was synthesized as `properties_total`. False when the agent has property-level authorization rows. Absent when the rollup is absent.",
  }),
});

const PublisherHostingSchema = z.object({
  mode: z.enum(["self", "self_invalid", "aao_hosted", "self_redirected", "none"]).openapi({
    description:
      "Where this publisher's adagents.json lives. `self` = publisher hosts a valid file at their own /.well-known. `self_invalid` = publisher's /.well-known returns a file that fails validation (fixable misconfiguration, not absence). `aao_hosted` = the publisher hosts a stub at their own /.well-known whose `authoritative_location` points at AAO's canonical document. `self_redirected` = the publisher's stub `authoritative_location` resolves to a third-party HTTPS origin (a CDN, partner CMS, or sibling host) — verifiers should audit the TLS chain at `resolved_url`, not at the publisher's own origin. `none` = no adagents.json configured yet.",
  }),
  hosted_url: z.string().optional().openapi({
    description: "Canonical AAO-hosted adagents.json URL. Present iff `mode === 'aao_hosted'`. Publishers reference this URL from their own /.well-known stub via the `authoritative_location` field (see https://docs.adcontextprotocol.org/docs/governance/property/adagents).",
  }),
  expected_url: z.string().openapi({
    description: "Where adagents.json *should* live for this domain — the publisher's own /.well-known path. Always populated, regardless of `mode`.",
  }),
  resolved_url: z.string().nullable().optional().openapi({
    description: "Where the canonical adagents.json document actually lives after following the publisher's `authoritative_location` stub or any HTTP-layer redirects. Populated when `mode === 'self_redirected'` (the third-party HTTPS origin verifiers should audit) and when `mode === 'aao_hosted'` AND the publisher has actively set up the redirect (`authoritative_location` in the manifest body or a network-layer redirect to AAO's hosted URL). NULL when there's no resolved-URL evidence to report.",
  }),
  last_validated: z.string().nullable().optional().openapi({
    description: "ISO timestamp of the last successful validation crawl. Lets verifiers sanity-check freshness. NULL when never crawled.",
  }),
  last_http_status: z.number().int().min(100).max(599).nullable().optional().openapi({
    description: "HTTP status code returned by AAO's most recent fetch attempt of the publisher's `/.well-known/adagents.json`. Verifier-grade chrome — lets a buy-side scraper confirm they see the same response AAO does. NULL until the first crawl records or for transient errors that never produced an HTTP response.",
  }),
  last_bytes: z.number().int().nonnegative().nullable().optional().openapi({
    description: "Response body byte length from the most recent fetch (post-decompression). When `authoritative_location` was followed, measures the canonical document body, not the stub. NULL until the first crawl records.",
  }),
  origin_verified_at: z.string().nullable().optional().openapi({
    description: "ISO timestamp of the last successful origin verification — AAO fetched the publisher's own /.well-known/adagents.json and confirmed `authoritative_location` points at our hosted URL. When set, the publisher's authorization rows have been promoted to `source='adagents_json'` (origin-attested). NULL when never verified or last attempt failed. Only populated when `mode === 'aao_hosted'`.",
  }),
  origin_last_checked_at: z.string().nullable().optional().openapi({
    description: "ISO timestamp of the last verification attempt regardless of result. Lets a caller render \"checked X minutes ago, not yet verified\" vs \"never checked.\" Only populated when `mode === 'aao_hosted'`.",
  }),
});

const PublisherFilesSchema = z.object({
  adagents_json: z.object({
    status: z.enum(["valid", "community", "invalid", "unknown", "checking"]).openapi({
      description:
        "What we know about the publisher's adagents.json right now. `valid` = crawler fetched a parsing-and-shape-valid file from the publisher origin. `community` = moderators approved a community adagents.json catalog for this domain. `invalid` = crawler fetched a file that failed validation. `unknown` = never crawled or last result is stale. `checking` = an auto-crawl was kicked off by this request; the page should poll for fresh data shortly.",
    }),
    expected_url: z.string().openapi({ description: "Where adagents.json should live on the publisher's own origin." }),
    registry_url: z.string().optional().openapi({ description: "Registry-served adagents.json URL when the document is community or AgenticAdvertising.org hosted rather than served by the publisher origin." }),
  }),
  brand_json: z.object({
    status: z.enum(["present", "unknown", "checking"]).openapi({
      description:
        "What we know about the publisher's brand.json. `present` = a brand record with manifest data exists. `unknown` = no record yet. `checking` = an auto-crawl was kicked off.",
    }),
    name: z.string().optional(),
  }),
});

export const PublisherLookupResultSchema = z
  .object({
    domain: z.string().openapi({ example: "voxmedia.com" }),
    member: MemberRefSchema.nullable(),
    adagents_valid: z.boolean().nullable(),
    discovery_method: z.enum(["direct", "authoritative_location", "ads_txt_managerdomain", "adagents_authoritative", "community_catalog"]).nullable().optional().openapi({
      description:
        "How the publisher's adagents.json was discovered on the most recent successful crawl or registry write. `direct`: publisher's own /.well-known/ served the document. `authoritative_location`: publisher's stub redirected to a canonical URL. `ads_txt_managerdomain`: manifest was discovered via ads.txt MANAGERDOMAIN delegation. `adagents_authoritative`: manager file named this publisher through publisher_properties fan-out. `community_catalog`: moderator-approved community catalog. Null until first crawl after migration 470.",
    }),
    manager_domain: z.string().nullable().optional().openapi({
      description:
        "The manager domain whose adagents.json was used to authorize this publisher's agents. Non-null only when `discovery_method` is `ads_txt_managerdomain`. Matches the MANAGERDOMAIN value from the publisher's ads.txt.",
    }),
    hosting: PublisherHostingSchema,
    files: PublisherFilesSchema.optional().openapi({
      description:
        "Plain-English summary of what AAO has found at the publisher's origin. The publisher page leads with this — `you have a valid adagents.json` is the primary signal, not `mode === self`. Optional in the schema for backwards compatibility; the handler always populates it.",
    }),
    properties: z.array(PublisherPropertySchema),
    brand: PublisherBrandSummarySchema.optional().openapi({
      description:
        "Display-oriented brand identity summary from brand.json. The full raw document remains available from the publisher's /.well-known/brand.json or hosted registry URL.",
    }),
    formats: z.array(PublisherFormatSummarySchema).optional().openapi({
      description:
        "Lossy display-oriented summary of top-level adagents.json `formats[]`, normalized for publisher pages and eligibility discovery. It preserves `format_kind`, `format_option_id`, params, property scope, preference, and experimental status, but omits `reference_renderer`, `v1_format_ref`, `canonical_formats_only`, `applies_to_channels`, `publisher_domain`, and custom `format_shape`/`format_schema`. Fetch the canonical document at hosting.resolved_url (or hosting.expected_url when self-hosted) for creative validation or reference-renderer discovery.",
    }),
    placements: z.array(PublisherPlacementSummarySchema).optional().openapi({
      description:
      "Eligibility-oriented publisher placement summaries. Present only when the request includes `include=placements`; format references are resolved to canonical kind/params so callers can join property → placement → format without a second origin fetch. The lossy summary omits placement `presentation_ref` and `preview_provider`; fetch the resolved raw adagents.json for publisher presentation metadata and preview delegation.",
    }),
    authorized_agents: z.array(PublisherAuthorizedAgentSchema),
    rollup_truncated: z.object({
      cap: z.number().int().positive().openapi({ description: "Maximum number of agents for which the rollup is computed in a single response." }),
      total_agents: z.number().int().nonnegative().openapi({ description: "Total authorized-agent count for this publisher (the full population the cap was applied to)." }),
    }).optional().openapi({
      description:
        "Set when the publisher has more authorized agents than the per-agent rollup cap. Above the cap, agents beyond `cap` are returned without `properties_authorized` / `properties_total` / `publisher_wide`; call `/api/registry/publisher/authorization?domain=X&agent=Y` for the per-agent count. Lets a caller decide whether to fan out individual calls or stop reading.",
    }),
    auto_crawl_triggered: z.boolean().optional().openapi({
      description:
        "Set to `true` when this request triggered a background crawl of the publisher's origin (we hadn't crawled before). The client should refetch in ~3-5s to pick up fresh data. Debounced per-domain so a tight refresh loop won't keep firing crawls.",
    }),
  })
  .openapi("PublisherLookupResult");

export const RegistryMetadataSchema = z
  .object({
    agent_url: z.string(),
    lifecycle_stage: z.enum(["development", "testing", "production", "deprecated"]),
    compliance_opt_out: z.boolean(),
    badge_requalification_required: z.boolean().openapi({
      description: "True after opt-out until a fresh full-suite compliance run completes badge requalification.",
    }),
    monitoring_paused: z.boolean(),
    check_interval_hours: z.number().int(),
    monitoring_paused_at: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .openapi("RegistryMetadata");

export const MonitoringSettingsSchema = z
  .object({
    monitoring_paused: z.boolean(),
    check_interval_hours: z.number().int(),
    monitoring_paused_at: z.string().nullable(),
  })
  .openapi("MonitoringSettings");

export const ComplianceRunSchema = z
  .object({
    provenance: ComplianceRunProvenanceSchema.nullable().optional(),
    id: z.string(),
    completeness: z.enum(['complete', 'timed_out', 'not_completed']).optional(),
    is_authoritative: z.boolean().optional(),
    requested_compliance_target: z.string().nullable().optional(),
    adcp_version: z.string().nullable().optional(),
    runner_capability_version: z.string().nullable().optional().openapi({
      description: "Runner capability version recorded at execution time, separate from the AdCP version under test. Null when not recorded, including historical runs.",
    }),
    overall_status: z.string(),
    headline: z.string().nullable(),
    tracks_passed: z.number().int(),
    tracks_failed: z.number().int(),
    tracks_skipped: z.number().int(),
    tracks_partial: z.number().int(),
    tracks_json: z.any(),
    coverage_incomplete: z.boolean().optional().openapi({ description: "True when any track in this run has a coverage-gap skip (tracks_json[].has_coverage_gap_skip). Runner-owned gaps (tracks_json[].has_runner_gap_skip) do not set it." }),
    total_duration_ms: z.number().nullable(),
    triggered_by: z.string(),
    tested_at: z.string(),
  })
  .openapi("ComplianceRun");

export const ComplianceStepDiagnosticSchema = z
  .object({
    id: z.union([z.number(), z.string()]),
    run_id: z.string(),
    agent_url: z.string(),
    storyboard_id: z.string(),
    phase_id: z.string(),
    step_id: z.string(),
    task: z.string(),
    step_passed: z.boolean(),
    duration_ms: z.number().nullable().optional(),
    request_url: z.string().nullable().optional(),
    request_jsonb: z.any().optional(),
    response_status: z.number().nullable().optional(),
    response_headers_jsonb: z.record(z.string(), z.string()).nullable().optional(),
    response_jsonb: z.any().optional(),
    extraction_path: z.string().nullable().optional(),
    extraction_note: z.string().nullable().optional(),
    error_text: z.string().nullable().optional(),
    adcp_error_jsonb: z.any().optional(),
    failed_validations_jsonb: z.any().optional(),
    served_by_agent_url: z.string().nullable().optional(),
    captured_at: z.string(),
  })
  .openapi("ComplianceStepDiagnostic");

export const OutboundRequestSchema = z
  .object({
    id: z.string(),
    agent_url: z.string(),
    request_type: z.string(),
    user_agent: z.string(),
    response_time_ms: z.number().nullable(),
    success: z.boolean(),
    error_message: z.string().nullable(),
    created_at: z.string(),
  })
  .openapi("OutboundRequest");

export const AgentAuthStatusSchema = z
  .object({
    has_auth: z.boolean(),
    agent_context_id: z.string().nullable(),
    auth_type: z.enum(["bearer", "basic", "oauth", "oauth_client_credentials"]).nullable(),
    has_oauth_token: z.boolean(),
    has_valid_oauth: z.boolean(),
    oauth_token_expires_at: z.string().nullable(),
    has_oauth_client_credentials: z.boolean(),
  })
  .openapi("AgentAuthStatus");

export const StoryboardSummarySchema = z
  .object({
    id: z.string(),
    title: z.string(),
    category: z.string(),
    summary: z.string(),
    interaction_model: z.string(),
    examples: z.array(z.string()),
    phase_count: z.number().int(),
    step_count: z.number().int(),
  })
  .openapi("StoryboardSummary");

export const StoryboardDetailSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    category: z.string(),
    summary: z.string(),
    agent: z.object({
      interaction_model: z.string(),
      examples: z.array(z.string()).optional(),
    }),
    phases: z.array(
      z.object({
        title: z.string(),
        steps: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            description: z.string(),
            expected_output: z.string(),
          }),
        ),
      }),
    ),
    prerequisites: z.any().optional(),
    required_tools: z.array(z.string()).optional(),
    track: z.string().optional(),
  })
  .openapi("StoryboardDetail");
