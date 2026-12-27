/**
 * Brand protocol tool definitions and handlers for the training agent.
 *
 * Implements search_brands, get_brand_identity, get_rights, acquire_rights, and
 * update_rights using fictional talent seed data from Loti Entertainment.
 * Responses are deterministic — built from in-memory data, not LLM calls.
 */

import { servesNamesBefore4_0 } from './served-field-renames.js';
import { servesReleaseBefore, TRAINING_AGENT_CURRENT_ADCP_VERSION, type TrainingContext, type ToolArgs } from './types.js';
import { createHash } from 'node:crypto';
import { canonicalize } from '@adcp/sdk/utils';
import { enforceMapCap } from '@adcp/sdk/server';
import { getSandboxBrands } from '@adcp/sdk/testing';
import { getSession, sessionKeyFromArgs } from './state.js';
import { verifyGovernedServiceAuthorization } from './governance-verify.js';
import { resolveGovernanceAgentsForAccount } from './account-handlers.js';
import { getCanonicalBase, getTrainingGovernanceIssuer } from './canonical-base.js';
import { decodeOffsetCursor, encodeOffsetCursor } from './pagination.js';
import { sourceSchemaDocument } from './source-schema.js';
import { creatorBrandEntries, withCollectionLinks } from './collections/brand-links.js';

async function governedCommitmentRejection(
  governanceContext: string,
  authenticatedCaller: string | undefined,
  task: string,
  expectedAudience: string,
  payload: Record<string, unknown>,
  amount: number,
  currency: string,
): Promise<string | undefined> {
  const result = await verifyGovernedServiceAuthorization({
    token: governanceContext,
    expectedIssuer: getTrainingGovernanceIssuer(),
    expectedTask: task,
    expectedAudience,
    payload,
    actualCommitment: { amount, currency },
    authenticatedCaller,
  });
  return result.ok ? undefined : result.message ?? 'The signed governance authorization is invalid.';
}

// ── Types ─────────────────────────────────────────────────────────

interface LocalizedName {
  [lang: string]: string;
}

interface House {
  domain: string;
  name: string;
}

interface Logo {
  url: string;
  variant?: string;
}

interface Tone {
  voice: string;
  attributes: string[];
  dos: string[];
  donts: string[];
}

interface VoiceSynthesisSettings {
  stability?: number;
  language?: string;
}

interface GenerationCredential {
  provider: string;
  rights_key: string;
  uses: string[];
  expires_at: string;
}

interface VoiceSynthesis {
  provider: string;
  voice_id: string;
  settings: VoiceSynthesisSettings;
}

interface PhotographyGuidelines {
  realism: string;
  lighting: string;
  framing: string[];
}

interface VisualGuidelines {
  photography: PhotographyGuidelines;
  restrictions: string[];
}

interface PricingOption {
  pricing_option_id: string;
  model: 'cpm' | 'flat_rate';
  price: number;
  currency: string;
  uses: string[];
  description: string;
  period?: string;
  impression_cap?: number;
  overage_cpm?: number;
}

interface RightsOffering {
  rights_id: string;
  right_type: string;
  available_uses: string[];
  countries: string[];
  exclusivity_status: { available: boolean; existing_exclusives: string[] };
  pricing_options: PricingOption[];
  content_restrictions: string[];
  preview_assets: { url: string; usage: string }[];
}

interface RejectionRule {
  reason: string;
  suggestions?: string[];
}

interface AcquireBehavior {
  auto_approve: string[];
  pending_approval: string[];
  rejected: Record<string, string | RejectionRule>;
}

interface TalentEntry {
  brand_id: string;
  house: House;
  names: LocalizedName[];
  description: string;
  industries: string[];
  keller_type: string;
  tagline: string;
  logos: Logo[];
  colors?: Record<string, string>;
  fonts?: Record<string, string | { family: string; files?: Array<{ url: string; weight?: number; weight_range?: [number, number]; style?: string }>; opentype_features?: string[]; fallbacks?: string[] }>;
  tone: Tone;
  voice_synthesis?: VoiceSynthesis;
  visual_guidelines?: VisualGuidelines;
  rights: {
    available_uses: string[];
    countries: string[];
    exclusivity_model: string;
    content_restrictions: string[];
  };
  rights_offerings: RightsOffering[];
  acquire_behavior: AcquireBehavior;
  exclusion_reasons?: Record<string, string | { reason: string; suggestions?: string[] }>;
}

interface RightsConstraint {
  rights_id: string;
  rights_agent: { url: string; id: string };
  rights_holder: { domain: string; brand_id: string };
  valid_from: string;
  valid_until: string;
  uses: string[];
  countries: string[];
  impression_cap?: number;
  right_type: string;
  approval_status: 'approved';
  grant_status: 'active' | 'paused';
  restrictions: string[];
  disclosure: { required: boolean; text: string };
  creative_approval_required: boolean;
  content_digest: string;
  attestation_refs: Array<{
    issuer: { type: 'brand'; brand: { domain: string; brand_id: string } };
    claim_type: 'https://adcontextprotocol.org/claims/rights/grant';
    subject: {
      type: 'resource';
      resource_type: 'https://adcontextprotocol.org/claims/subjects/rights-grant';
      namespace: string;
      id: string;
      content_digest: string;
    };
    locator: { type: 'issuer_credential_id'; credential_id: string; resolver_id: 'sandbox-primary' };
  }>;
}

function buildRightsConstraint(input: {
  rightsId: string;
  talent: TalentEntry;
  offering: RightsOffering;
  validFrom: string;
  validUntil: string;
  uses: string[];
  countries: string[];
  impressionCap?: number;
  grantStatus?: 'active' | 'paused';
  restrictions: string[];
  disclosure: { required: boolean; text: string };
  creativeApprovalRequired: boolean;
}): RightsConstraint {
  const agentUrl = 'https://rights.lotientertainment.com/mcp';
  const rightsHolder = { domain: input.talent.house.domain, brand_id: input.talent.brand_id };
  const projection = {
    rights_id: input.rightsId,
    rights_agent: { url: agentUrl, id: 'loti_entertainment' },
    rights_holder: rightsHolder,
    valid_from: input.validFrom,
    valid_until: input.validUntil,
    uses: input.uses,
    countries: input.countries,
    ...(input.impressionCap ? { impression_cap: input.impressionCap } : {}),
    right_type: input.offering.right_type,
    approval_status: 'approved' as const,
    grant_status: input.grantStatus ?? 'active',
    restrictions: input.restrictions,
    disclosure: input.disclosure,
    creative_approval_required: input.creativeApprovalRequired,
  };
  const contentDigest = `sha256:${createHash('sha256').update(canonicalize(projection)).digest('hex')}`;

  return {
    ...projection,
    content_digest: contentDigest,
    attestation_refs: [{
      issuer: { type: 'brand', brand: rightsHolder },
      claim_type: 'https://adcontextprotocol.org/claims/rights/grant',
      subject: {
        type: 'resource',
        resource_type: 'https://adcontextprotocol.org/claims/subjects/rights-grant',
        namespace: agentUrl,
        id: input.rightsId,
        content_digest: contentDigest,
      },
      locator: {
        type: 'issuer_credential_id',
        credential_id: `cred_${input.rightsId}_${input.validUntil.slice(0, 10)}`,
        resolver_id: 'sandbox-primary',
      },
    }],
  };
}

/** Advertiser brand — brand identity without talent rights */
interface BrandEntry {
  brand_id: string;
  house: House;
  names: LocalizedName[];
  description: string;
  industries: string[];
  keller_type: string;
  tagline: string;
  logos: Logo[];
  colors?: Record<string, string>;
  fonts?: Record<string, string | { family: string; files?: Array<{ url: string; weight?: number; weight_range?: [number, number]; style?: string }>; opentype_features?: string[]; fallbacks?: string[] }>;
  tone: Tone;
  voice_synthesis?: VoiceSynthesis;
  visual_guidelines?: VisualGuidelines;
}

type AnyBrand = TalentEntry | BrandEntry;

// ── Seed data ─────────────────────────────────────────────────────

const HOUSE: House = {
  domain: 'lotientertainment.com',
  name: 'Loti Entertainment',
};

const TALENT: TalentEntry[] = [
  {
    brand_id: 'daan_janssen',
    house: HOUSE,
    names: [{ en: 'Daan Janssen' }],
    description: 'Dutch Olympic speed skater, 2x gold medalist',
    industries: ['sports_fitness'],
    keller_type: 'independent',
    tagline: 'Speed is a choice',
    logos: [
      { url: 'https://cdn.lotientertainment.com/janssen/headshot.jpg', variant: 'primary' },
    ],
    colors: { primary: '#FF6600', secondary: '#1A1A2E', accent: '#FBA007' },
    fonts: { primary: 'Montserrat', secondary: 'Open Sans' },
    tone: {
      voice: 'enthusiastic, warm, competitive',
      attributes: ['athletic', 'Dutch pride', 'approachable'],
      dos: ['Reference athletic achievements', 'Use Dutch cultural touchpoints'],
      donts: ['No injury references', 'No competitor comparisons'],
    },
    voice_synthesis: {
      provider: 'elevenlabs',
      voice_id: 'janssen_v2',
      settings: { stability: 0.7 },
    },
    visual_guidelines: {
      photography: { realism: 'natural', lighting: 'bright, natural', framing: ['medium shot', 'action shot'] },
      restrictions: ['Never place text over the athlete', 'No competitor brand logos in frame'],
    },
    rights: {
      available_uses: ['likeness', 'voice', 'name', 'endorsement', 'commercial', 'ai_generated_image'],
      countries: ['NL', 'BE', 'DE'],
      exclusivity_model: 'category',
      content_restrictions: ['approval_required'],
    },
    rights_offerings: [
      {
        rights_id: 'janssen_likeness_voice',
        right_type: 'talent',
        available_uses: ['likeness', 'voice', 'name', 'endorsement', 'commercial', 'ai_generated_image'],
        countries: ['NL', 'BE', 'DE'],
        exclusivity_status: { available: true, existing_exclusives: ['sportswear (NL) — through 2099-12-31'] },
        pricing_options: [
          {
            pricing_option_id: 'cpm_endorsement',
            model: 'cpm',
            price: 3.50,
            currency: 'EUR',
            uses: ['likeness'],
            description: 'Per-impression royalty for AI-generated creatives using likeness',
          },
          {
            pricing_option_id: 'monthly_exclusive',
            model: 'flat_rate',
            price: 350,
            currency: 'EUR',
            period: 'monthly',
            uses: ['likeness', 'voice'],
            impression_cap: 100000,
            overage_cpm: 4.00,
            description: 'Monthly exclusive license for likeness + voice, up to 100K impressions',
          },
        ],
        content_restrictions: ['approval_required'],
        preview_assets: [
          { url: 'https://cdn.lotientertainment.com/janssen/headshot.jpg', usage: 'preview_only' },
        ],
      },
    ],
    acquire_behavior: {
      auto_approve: ['food', 'restaurant', 'fitness', 'travel'],
      pending_approval: ['alcohol', 'gambling', 'pharmaceutical'],
      rejected: {
        sportswear: {
          reason: 'Active exclusivity with another brand for sportswear in NL through 2099-12-31',
          suggestions: ['Available for sportswear in BE and DE markets', 'Available in NL after 2100-01-01'],
        },
      },
    },
  },
  {
    brand_id: 'sofia_reyes',
    house: HOUSE,
    names: [{ en: 'Sofia Reyes' }, { es: 'Sofia Reyes' }],
    description: 'Mexican freestyle swimmer, Pan American gold medalist',
    industries: ['sports_fitness'],
    keller_type: 'independent',
    tagline: 'Every stroke counts',
    logos: [
      { url: 'https://cdn.lotientertainment.com/reyes/headshot.jpg', variant: 'primary' },
    ],
    tone: {
      voice: 'determined, joyful, bilingual',
      attributes: ['aquatic', 'Latin American pride', 'resilient'],
      dos: ['Reference water/swimming metaphors', 'Bilingual content welcome'],
      donts: ['No weight/body references', 'No rival athlete comparisons'],
    },
    rights: {
      available_uses: ['likeness', 'name', 'endorsement', 'commercial', 'ai_generated_image'],
      countries: ['MX', 'US', 'CO', 'AR'],
      exclusivity_model: 'category',
      content_restrictions: ['approval_required'],
    },
    rights_offerings: [
      {
        rights_id: 'reyes_likeness',
        right_type: 'talent',
        available_uses: ['likeness', 'name', 'endorsement', 'commercial', 'ai_generated_image'],
        countries: ['MX', 'US', 'CO', 'AR'],
        exclusivity_status: { available: true, existing_exclusives: [] },
        pricing_options: [
          {
            pricing_option_id: 'cpm_likeness',
            model: 'cpm',
            price: 2.80,
            currency: 'USD',
            uses: ['likeness'],
            description: 'Per-impression royalty for AI-generated creatives using likeness',
          },
          {
            pricing_option_id: 'quarterly_bundle',
            model: 'flat_rate',
            price: 900,
            currency: 'USD',
            period: 'quarterly',
            uses: ['likeness', 'name', 'endorsement'],
            impression_cap: 250000,
            overage_cpm: 3.50,
            description: 'Quarterly license for likeness + name + endorsement, up to 250K impressions',
          },
        ],
        content_restrictions: ['approval_required'],
        preview_assets: [
          { url: 'https://cdn.lotientertainment.com/reyes/headshot.jpg', usage: 'preview_only' },
        ],
      },
    ],
    acquire_behavior: {
      auto_approve: ['food', 'beverage', 'fitness', 'health'],
      pending_approval: ['alcohol', 'fashion'],
      rejected: {},
    },
  },
  {
    brand_id: 'pieter_van_dijk',
    house: HOUSE,
    names: [{ en: 'Pieter van Dijk' }, { nl: 'Pieter van Dijk' }],
    description: 'Dutch professional cyclist and vegan lifestyle advocate',
    industries: ['sports_fitness'],
    keller_type: 'independent',
    tagline: 'Fueled by plants',
    logos: [
      { url: 'https://cdn.lotientertainment.com/vandijk/headshot.jpg', variant: 'primary' },
    ],
    tone: {
      voice: 'calm, principled, educational',
      attributes: ['endurance', 'sustainability', 'plant-based'],
      dos: ['Reference sustainability and endurance', 'Plant-based nutrition'],
      donts: ['No meat/dairy promotion', 'No fast food'],
    },
    rights: {
      available_uses: ['likeness', 'name', 'endorsement', 'commercial', 'ai_generated_image'],
      countries: ['NL', 'BE', 'DE', 'FR'],
      exclusivity_model: 'category',
      content_restrictions: ['approval_required', 'vegan_lifestyle_compatible_only'],
    },
    rights_offerings: [
      {
        rights_id: 'vandijk_likeness',
        right_type: 'talent',
        available_uses: ['likeness', 'name', 'endorsement', 'commercial', 'ai_generated_image'],
        countries: ['NL', 'BE', 'DE', 'FR'],
        exclusivity_status: { available: true, existing_exclusives: ['cycling equipment (EU) — through 2099-03-31'] },
        pricing_options: [
          {
            pricing_option_id: 'cpm_likeness',
            model: 'cpm',
            price: 2.00,
            currency: 'EUR',
            uses: ['likeness'],
            description: 'Per-impression royalty for AI-generated creatives',
          },
          {
            pricing_option_id: 'monthly_standard',
            model: 'flat_rate',
            price: 275,
            currency: 'EUR',
            period: 'monthly',
            uses: ['likeness', 'name'],
            impression_cap: 75000,
            overage_cpm: 3.00,
            description: 'Monthly license for likeness + name, up to 75K impressions',
          },
        ],
        content_restrictions: ['approval_required', 'vegan_lifestyle_compatible_only'],
        preview_assets: [
          { url: 'https://cdn.lotientertainment.com/vandijk/headshot.jpg', usage: 'preview_only' },
        ],
      },
    ],
    acquire_behavior: {
      auto_approve: ['cycling', 'fitness', 'plant_based_food', 'sustainability'],
      pending_approval: ['fashion', 'technology'],
      rejected: {
        meat: 'This conflicts with our talent lifestyle guidelines',
        dairy: 'This conflicts with our talent lifestyle guidelines',
        fast_food: 'This conflicts with our talent lifestyle guidelines',
        cycling_equipment: {
          reason: 'Active exclusivity with another brand for cycling equipment in EU through 2099-03-31',
          suggestions: ['Available for cycling equipment outside EU', 'Available in EU after 2099-04-01'],
        },
      },
    },
    exclusion_reasons: {
      steakhouse: { reason: 'Dietary lifestyle conflict with steakhouse brand', suggestions: ['Available for plant-based and health food brands'] },
      steak: { reason: 'Dietary lifestyle conflict with steakhouse brand', suggestions: ['Available for plant-based and health food brands'] },
      meat: { reason: 'Dietary lifestyle conflict with meat brand', suggestions: ['Available for plant-based and health food brands'] },
      burger: { reason: 'Dietary lifestyle conflict with meat brand', suggestions: ['Available for plant-based and health food brands'] },
      bbq: { reason: 'Dietary lifestyle conflict with meat brand', suggestions: ['Available for plant-based and health food brands'] },
    },
  },
  {
    brand_id: 'yuki_tanaka',
    house: HOUSE,
    names: [{ en: 'Yuki Tanaka' }, { ja: '田中ゆき' }],
    description: 'Japanese figure skater, World Championship silver medalist',
    industries: ['sports_fitness'],
    keller_type: 'independent',
    tagline: 'Grace under pressure',
    logos: [
      { url: 'https://cdn.lotientertainment.com/tanaka/headshot.jpg', variant: 'primary' },
    ],
    tone: {
      voice: 'graceful, precise, inspiring',
      attributes: ['elegance', 'discipline', 'Japanese aesthetics'],
      dos: ['Reference artistry and discipline', 'Seasonal/nature imagery'],
      donts: ['No aggressive language', 'No direct competitor mentions'],
    },
    voice_synthesis: {
      provider: 'elevenlabs',
      voice_id: 'tanaka_v1',
      settings: { stability: 0.8, language: 'ja' },
    },
    rights: {
      available_uses: ['likeness', 'voice', 'name', 'endorsement', 'commercial', 'ai_generated_image'],
      countries: ['JP', 'KR', 'US'],
      exclusivity_model: 'category',
      content_restrictions: ['approval_required'],
    },
    rights_offerings: [
      {
        rights_id: 'tanaka_likeness_voice',
        right_type: 'talent',
        available_uses: ['likeness', 'voice', 'name', 'endorsement', 'commercial', 'ai_generated_image'],
        countries: ['JP', 'KR', 'US'],
        exclusivity_status: {
          available: false,
          existing_exclusives: ['cosmetics (JP) — through 2099-06-30'],
        },
        pricing_options: [
          {
            pricing_option_id: 'cpm_voice',
            model: 'cpm',
            price: 5.00,
            currency: 'USD',
            uses: ['voice'],
            description: 'Per-impression royalty for AI-generated voice content',
          },
          {
            pricing_option_id: 'monthly_full',
            model: 'flat_rate',
            price: 500,
            currency: 'USD',
            period: 'monthly',
            uses: ['likeness', 'voice', 'name'],
            impression_cap: 80000,
            overage_cpm: 6.00,
            description: 'Monthly license for full likeness + voice + name, up to 80K impressions',
          },
        ],
        content_restrictions: ['approval_required'],
        preview_assets: [
          { url: 'https://cdn.lotientertainment.com/tanaka/headshot.jpg', usage: 'preview_only' },
        ],
      },
    ],
    acquire_behavior: {
      auto_approve: ['food', 'beverage', 'travel', 'luxury'],
      pending_approval: ['fashion', 'technology', 'entertainment'],
      rejected: {
        cosmetics: {
          reason: 'Active exclusivity with another brand for cosmetics in JP through 2099-06-30',
          suggestions: ['Available for cosmetics outside JP', 'Available in JP after 2099-07-01'],
        },
      },
    },
  },
];

// ── Advertiser brands from @adcp/sdk sandbox entities ────────
// Loaded via getSandboxBrands() — the same API the AAO registry uses.
// New sandbox brands added to the SDK appear here automatically.

/**
 * SDK sandbox brands carry a coarse industry label. search_brands reports
 * industries in the advertiser-industry taxonomy (enums/advertiser-industry.json),
 * so map the labels that taxonomy names differently, and drop a label it does
 * not name (a sandbox brand the SDK adds later) rather than report it.
 */
const SANDBOX_INDUSTRY_TAXONOMY: Readonly<Record<string, string>> = {
  advertising: 'professional_services',
  beauty: 'beauty_cosmetics',
  hospitality: 'travel_hospitality',
};

function sandboxBrandIndustries(label: string | undefined): string[] {
  if (!label) return [];
  const industry = SANDBOX_INDUSTRY_TAXONOMY[label] ?? label;
  const taxonomy = (sourceSchemaDocument('enums/advertiser-industry.json') as { enum?: unknown }).enum;
  return Array.isArray(taxonomy) && taxonomy.includes(industry) ? [industry] : [];
}

function loadAdvertiserBrands(): BrandEntry[] {
  const sandboxBrands = getSandboxBrands();
  const brands: BrandEntry[] = [];

  for (const sb of sandboxBrands) {
    const json = sb.brand_json as { house?: string; brands?: Record<string, unknown>[] };
    const inner = json.brands?.[0] as Record<string, unknown> | undefined;
    if (!inner) continue;

    const voice = inner.voice as Record<string, unknown> | undefined;

    brands.push({
      brand_id: sb.brand_id,
      house: { domain: sb.domain, name: sb.brand_name },
      names: (inner.name as LocalizedName[]) || [{ en: sb.brand_name }],
      description: (inner.description as string) || '',
      industries: sandboxBrandIndustries(sb.industry),
      keller_type: 'master',
      tagline: '',
      logos: (inner.logos as Logo[]) || [],
      colors: inner.colors as Record<string, string> | undefined,
      fonts: inner.fonts as BrandEntry['fonts'],
      tone: voice ? {
        voice: (voice.voice as string) || '',
        attributes: (voice.attributes as string[]) || [],
        dos: (voice.dos as string[]) || [],
        donts: (voice.donts as string[]) || [],
      } : { voice: '', attributes: [], dos: [], donts: [] },
    });
  }

  return brands;
}

interface BrandCatalog {
  brandMap: ReadonlyMap<string, AnyBrand>;
  creatorBrandMap: ReadonlyMap<string, AnyBrand>;
  allBrandIds: string;
}

let brandCatalogMemo: BrandCatalog | undefined;

/**
 * The talent and sandbox advertiser brands, built on first use: the
 * advertiser brands come from the SDK's compliance test kits (YAML), which
 * only brand handlers and the get_brand_identity description read.
 * warmTrainingAgentCatalog() builds it at production boot.
 */
function brandCatalog(): BrandCatalog {
  if (!brandCatalogMemo) {
    const brandMap = new Map<string, AnyBrand>([
      ...TALENT.map(t => [t.brand_id, t] as [string, AnyBrand]),
      ...loadAdvertiserBrands().map(b => [b.brand_id, b] as [string, AnyBrand]),
    ]);
    brandCatalogMemo = {
      brandMap,
      creatorBrandMap: new Map<string, AnyBrand>(
        creatorBrandEntries().map(brand => [brand.brand_id, brand as AnyBrand]),
      ),
      allBrandIds: [...brandMap.keys()].join(', '),
    };
  }
  return brandCatalogMemo;
}

/** Builds the brand catalog now (production boot; tests build it on first use). */
export function warmBrandCatalog(): void {
  brandCatalog();
}

// Fields that are always returned (public, not selectable)
const PUBLIC_FIELDS = ['description', 'industries', 'keller_type', 'logos', 'tagline'] as const;
const AUTHORIZED_FIELDS = ['colors', 'fonts', 'visual_guidelines', 'tone', 'voice_synthesis', 'assets', 'rights', 'prohibited_terms'] as const;
const ALL_FIELDS = [...PUBLIC_FIELDS, ...AUTHORIZED_FIELDS] as const;

// ── Tool definitions ──────────────────────────────────────────────

export const BRAND_TOOLS = [
  {
    name: 'search_brands',
    description: 'Search the brand agent roster and return lightweight public brand stubs with canonical relationship trust state.',
    annotations: { readOnlyHint: true, idempotentHint: true },
    execution: { taskSupport: 'optional' as const },
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', maxLength: 2000, description: 'Natural-language brand search query' },
        industries: { type: 'array', items: { type: 'string' }, description: 'Optional advertiser-industry filters' },
        countries: { type: 'array', items: { type: 'string', pattern: '^[A-Z]{2}$' }, description: 'Optional rights-availability market filters' },
        buyer_brand: { type: 'object', description: 'Optional buyer brand reference for compatibility filtering' },
        pagination: {
          type: 'object',
          properties: {
            max_results: { type: 'integer', minimum: 1, maximum: 100 },
            cursor: { type: 'string' },
          },
          additionalProperties: false,
        },
        context: { type: 'object' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_brand_identity',
    // A getter, so reading tool names or task support does not build the
    // brand catalog; serializing the definition does.
    get description() {
      return `Get brand identity data. Returns public data by default. Set authorized=true to simulate a linked account and see all fields (colors, fonts, tone, voice synthesis, rights). Available brands: ${brandCatalog().allBrandIds}.`;
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    execution: { taskSupport: 'forbidden' as const },
    inputSchema: {
      type: 'object' as const,
      properties: {
        brand_id: { type: 'string', description: 'Brand identifier (e.g., daan_janssen, sofia_reyes)' },
        fields: { type: 'array', items: { type: 'string' }, description: 'Sections to include: description, industries, keller_type, logos, colors, fonts, visual_guidelines, tone, tagline, voice_synthesis, assets, rights, prohibited_terms. Omit for all.' },
        use_case: { type: 'string', description: 'Intended use case: endorsement, voice_synthesis, likeness, creative_production, media_planning' },
        authorized: { type: 'boolean', description: 'Simulate authorized caller (linked via sync_accounts). Default false.' },
      },
      required: ['brand_id'],
    },
  },
  {
    name: 'get_rights',
    description: 'Search for licensable talent rights. Returns matches with pricing options. Supports natural language queries — interprets intent, budget, and geography. Set include_excluded=true to see filtered-out talent with reasons.',
    annotations: { readOnlyHint: true, idempotentHint: true },
    execution: { taskSupport: 'optional' as const },
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'Natural language description of desired rights' },
        uses: { type: 'array', items: { type: 'string' }, description: 'Rights uses: likeness, voice, name, endorsement' },
        buyer_brand: { type: 'object', description: 'Buyer brand for compatibility filtering' },
        countries: { type: 'array', items: { type: 'string' }, description: 'Countries where rights are needed (ISO 3166-1 alpha-2)' },
        brand_id: { type: 'string', description: 'Search within a specific brand only' },
        include_excluded: { type: 'boolean', description: 'Include filtered-out results with reasons. Default false.' },
      },
      required: ['query', 'uses'],
    },
  },
  {
    name: 'acquire_rights',
    description: 'Acquire rights from the talent roster. Returns acquired (with generation credentials), pending_approval, or rejected based on campaign category and existing contracts.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    execution: { taskSupport: 'optional' as const },
    inputSchema: {
      type: 'object' as const,
      properties: {
        rights_id: { type: 'string', description: 'Rights offering identifier from get_rights' },
        pricing_option_id: { type: 'string', description: 'Selected pricing option' },
        buyer: {
          type: 'object',
          properties: { domain: { type: 'string' }, brand_id: { type: 'string' } },
          required: ['domain'],
          description: 'Buyer brand identity',
        },
        campaign: {
          type: 'object',
          properties: {
            description: { type: 'string' },
            uses: { type: 'array', items: { type: 'string' } },
            countries: { type: 'array', items: { type: 'string' } },
            estimated_impressions: { type: 'integer' },
            start_date: { type: 'string' },
            end_date: { type: 'string' },
          },
          required: ['description', 'uses'],
          description: 'Campaign details for rights clearance',
        },
        account: { type: 'object', description: 'Account reference (seller + operator/brand + sandbox flag)' },
        brand: { type: 'object', description: 'Brand identity the campaign is being produced for — session-keying and governance-plan lookup read this' },
        governance_context: { type: 'string', maxLength: 4096, description: 'Opaque approved intent context for this rights commitment.' },
        revocation_webhook: { type: 'object', description: 'Webhook endpoint the brand agent calls when a previously-granted license is revoked.' },
      },
      required: ['account', 'rights_id', 'pricing_option_id', 'buyer', 'campaign'],
    },
  },
  {
    name: 'update_rights',
    description: 'Update an existing rights grant — extend dates, adjust impression caps, or pause/resume.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    execution: { taskSupport: 'optional' as const },
    inputSchema: {
      type: 'object' as const,
      properties: {
        rights_id: { type: 'string', description: 'Rights grant identifier from acquire_rights' },
        end_date: { type: 'string', description: 'New end date (must be >= current end date)' },
        impression_cap: { type: 'number', description: 'New impression cap (must be >= current)' },
        paused: { type: 'boolean', description: 'Pause or resume the grant' },
        governance_context: { type: 'string', maxLength: 4096, description: 'Opaque approved intent context for a commitment-increasing rights update.' },
        push_notification_config: {
          type: 'object',
          description: 'Webhook for async update notifications if the update requires approval.',
        },
      },
      required: ['account', 'rights_id'],
    },
  },
  {
    name: 'creative_approval',
    description: 'Submit a generated creative for brand approval. The brand agent reviews the creative against identity guidelines and rights grant terms. Returns approved, rejected, or pending_review.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    execution: { taskSupport: 'optional' as const },
    inputSchema: {
      type: 'object' as const,
      properties: {
        rights_id: { type: 'string', description: 'Rights grant this creative was produced under' },
        rights_grant_id: { type: 'string', description: 'Alias for rights_id' },
        creative_url: { type: 'string', description: 'URL where the creative asset can be retrieved for review' },
        creative_id: { type: 'string', description: 'Buyer-assigned creative identifier' },
        creative_format: { type: 'string', description: 'Format of the creative being submitted' },
        creative: {
          type: 'object',
          description: 'Creative object with creative_id, format, and assets',
          properties: {
            creative_id: { type: 'string' },
            format: { type: 'string' },
            assets: { type: 'array' },
          },
        },
        description: { type: 'string', description: 'Description of the creative for reviewer context' },
        metadata: { type: 'object', description: 'Additional creative metadata' },
        idempotency_key: { type: 'string', description: 'Client-generated key for safe retries' },
      },
      required: ['rights_id', 'creative_url'],
    },
  },
];

// ── Handlers ──────────────────────────────────────────────────────

function getTalentName(talent: TalentEntry): string {
  return talent.names[0]?.[Object.keys(talent.names[0])[0]] || talent.brand_id;
}

export function handleSearchBrands(args: ToolArgs, ctx: TrainingContext) {
  const req = args as {
    query?: unknown;
    industries?: string[];
    countries?: string[];
    pagination?: { max_results?: number; cursor?: string };
    context?: Record<string, unknown>;
  };
  // `query` is required (brand/search-brands-request.json). An empty string is
  // a valid query that matches the whole roster; an absent one is a request
  // the buyer must correct.
  if (typeof req.query !== 'string') {
    return {
      status: 'completed',
      errors: [{
        code: 'INVALID_REQUEST',
        message: 'query is required: a natural-language description of the brands to find.',
        field: 'query',
        recovery: 'correctable',
      }],
      ...(req.context && { context: req.context }),
    };
  }
  const query = req.query;
  // 3.1 requires `house` on every result; 3.2 makes it conditional on a
  // recorded house affiliation and adds `relationship_trust`.
  const houseRequired = servesReleaseBefore(ctx.servedAdcpVersion, 3, 2);
  const offset = decodeOffsetCursor('search_brands', req.pagination?.cursor);
  if (offset === null) {
    return {
      status: 'completed',
      errors: [{
        code: 'INVALID_REQUEST',
        message: 'pagination.cursor is invalid for search_brands',
        field: 'pagination.cursor',
      }],
      ...(req.context && { context: req.context }),
    };
  }

  const queryTerms = (query.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter(term => term.length > 2 && !['and', 'the', 'with', 'brand', 'brands'].includes(term));
  const requestedIndustries = new Set((req.industries ?? []).map(value => value.toLowerCase()));

  const matches = [...brandCatalog().brandMap.values()]
    .map((brand, rosterIndex) => {
      const searchable = [
        brand.brand_id,
        brand.description,
        ...brand.industries,
        ...brand.names.flatMap(name => Object.values(name)),
      ].join(' ').toLowerCase();
      const score = queryTerms.reduce((total, term) => total + (searchable.includes(term) ? 1 : 0), 0);
      return { brand, rosterIndex, score };
    })
    .filter(({ brand, score }) => {
      if (queryTerms.length > 0 && score === 0) return false;
      if (requestedIndustries.size > 0 && !brand.industries.some(value => requestedIndustries.has(value.toLowerCase()))) {
        return false;
      }
      if (req.countries?.length) {
        if (!('rights' in brand)) return false;
        if (!req.countries.some(country => brand.rights.countries.includes(country))) return false;
      }
      return true;
    })
    .sort((a, b) => b.score - a.score || a.rosterIndex - b.rosterIndex);

  const maxResults = Math.min(Math.max(req.pagination?.max_results ?? 50, 1), 100);
  const page = matches.slice(offset, offset + maxResults);
  const nextOffset = offset + page.length;
  const hasMore = nextOffset < matches.length;
  const brands = page.map(({ brand }) => {
    const managedInline = 'rights' in brand;
    return {
      brand_id: brand.brand_id,
      ...((managedInline || houseRequired) && { house: brand.house }),
      relationship_trust: managedInline ? 'inline' as const : 'standalone' as const,
      names: brand.names,
      description: brand.description,
      ...(brand.industries.length > 0 && { industries: brand.industries }),
      keller_type: brand.keller_type,
      logos: brand.logos,
      ...('rights' in brand && {
        rights: {
          available_uses: brand.rights.available_uses,
          countries: brand.rights.countries,
        },
      }),
    };
  });

  return {
    status: 'completed',
    brands,
    pagination: {
      has_more: hasMore,
      ...(hasMore && { cursor: encodeOffsetCursor('search_brands', nextOffset) }),
      total_count: matches.length,
    },
    ...(req.context && { context: req.context }),
  };
}

// Shape a brand record into the brand.json "brand" definition. Fields not
// applicable to the caller's authorization level are omitted from the inner
// brand and surfaced via available_fields on the outer response.
function buildBrandJsonEntry(
  brand: AnyBrand,
  opts: { authorized: boolean; requested: string[]; withheld: string[] },
): Record<string, unknown> {
  const record = brand as unknown as { [key: string]: unknown };
  const entry: Record<string, unknown> = {
    id: brand.brand_id,
    names: brand.names,
  };

  const includeIfPresent = (key: string) => {
    const value = record[key];
    if (value !== undefined) entry[key] = value;
  };

  for (const field of opts.requested) {
    if ((PUBLIC_FIELDS as readonly string[]).includes(field)) {
      includeIfPresent(field);
    } else if ((AUTHORIZED_FIELDS as readonly string[]).includes(field)) {
      if (opts.authorized) {
        includeIfPresent(field);
      } else if (record[field] !== undefined) {
        opts.withheld.push(field);
      }
    }
  }

  return entry;
}

export function handleGetBrandIdentity(
  args: ToolArgs,
  ctx: TrainingContext,
) {
  const req = args as { brand_id: string; fields?: string[]; authorized?: boolean };
  const brandId = req.brand_id;
  const fields = req.fields;
  const authorized = req.authorized ?? false;

  // Creator identities behind CreatorLoop collections resolve by id only;
  // search_brands keeps its roster.
  const { brandMap, creatorBrandMap } = brandCatalog();
  const talent = brandMap.get(brandId) ?? creatorBrandMap.get(brandId);
  if (!talent) {
    return { errors: [{ code: 'REFERENCE_NOT_FOUND', message: `No brand with id '${brandId}'`, field: 'brand_id' }] };
  }

  const requested = fields ?? [...ALL_FIELDS];
  const withheld: string[] = [];
  const brandEntry = buildBrandJsonEntry(talent, { authorized, requested, withheld });

  // brand.json-shaped response: house (object), brands[] with inner brand entry,
  // plus brand_id and identity fields echoed at top level so the response also
  // satisfies get-brand-identity-response.json's required top-level fields.
  const response: Record<string, unknown> = {
    brand_id: talent.brand_id,
    house: talent.house,
    names: talent.names,
    brands: [brandEntry],
    sandbox: true,
  };

  // Echo the per-brand identity fields at the top level as well — the
  // get-brand-identity-response.json schema places description, logos,
  // colors, etc. at the top level (not nested under brands[]).
  for (const [key, value] of Object.entries(brandEntry)) {
    if (key === 'id' || key === 'names') continue;
    response[key] = value;
  }
  if (response.colors !== undefined) response.colors = colorsForServedRelease(response.colors, ctx.servedAdcpVersion);

  if (withheld.length > 0) {
    response.available_fields = withheld;
  }

  // Experimental 3.3 brand.collection_links: the creator's channels. Only
  // the /brand tenant declares the feature.
  return ctx.tenantId === 'brand'
    ? withCollectionLinks(response, brandId, fields, ctx.servedAdcpVersion)
    : response;
}

/**
 * get_brand_identity `colors` at the served release. 4.0 removes the
 * single-string form of each role (#8477), so a 4.x caller gets one-item
 * arrays; a 3.x caller keeps the strings it always got. `brands[]` keeps the
 * brand.json shape, which accepts the single string until 5.0.
 */
export function colorsForServedRelease(colors: unknown, servedAdcpVersion: string | undefined): unknown {
  if (!colors || typeof colors !== 'object' || Array.isArray(colors)) return colors;
  if (servesReleaseBefore(servedAdcpVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION, 4, 0)) return colors;
  return Object.fromEntries(
    Object.entries(colors as Record<string, unknown>).map(([role, value]) => [role, typeof value === 'string' ? [value] : value]),
  );
}

function computeMatchScore(
  talent: TalentEntry,
  queryLower: string,
  requestedUses: string[],
  requestedCountries?: string[],
): number {
  let score = 0.2;

  if (requestedCountries && requestedCountries.length > 0) {
    const overlap = requestedCountries.filter(c => talent.rights.countries.includes(c));
    if (overlap.length > 0) score += 0.3;
  } else {
    const countryHints: Record<string, string[]> = {
      NL: ['dutch', 'netherlands', 'amsterdam', 'rotterdam', 'nl'],
      MX: ['mexican', 'mexico', 'mx'],
      JP: ['japanese', 'japan', 'tokyo', 'jp'],
      US: ['american', 'usa', 'us', 'united states'],
    };
    for (const [code, hints] of Object.entries(countryHints)) {
      if (hints.some(h => queryLower.includes(h)) && talent.rights.countries.includes(code)) {
        score += 0.3;
        break;
      }
    }
  }

  const availableUses = talent.rights.available_uses;
  const useOverlap = requestedUses.filter(u => availableUses.includes(u));
  if (requestedUses.length > 0) {
    score += 0.3 * (useOverlap.length / requestedUses.length);
  }

  const budgetMatch = queryLower.match(/(\d+)\s*(eur|usd|€|\$)/);
  if (budgetMatch) {
    const budget = parseInt(budgetMatch[1], 10);
    const flatRate = talent.rights_offerings[0]?.pricing_options.find(p => p.model === 'flat_rate');
    if (flatRate && flatRate.price <= budget) {
      score += 0.2;
    }
  }

  return Math.min(score, 1.0);
}

function buildMatchReasons(
  talent: TalentEntry,
  queryLower: string,
  requestedUses: string[],
): string[] {
  const reasons: string[] = [];

  const countries = talent.rights.countries.join(', ');
  if (queryLower.includes('dutch') || queryLower.includes('netherlands') || queryLower.includes('amsterdam')) {
    if (talent.rights.countries.includes('NL')) {
      reasons.push(`Available in the Netherlands (${countries})`);
    }
  } else if (queryLower.includes('japan') || queryLower.includes('japanese')) {
    if (talent.rights.countries.includes('JP')) {
      reasons.push(`Available in Japan (${countries})`);
    }
  } else {
    reasons.push(`Available in ${countries}`);
  }

  const availableUses = talent.rights.available_uses;
  const matched = requestedUses.filter(u => availableUses.includes(u));
  if (matched.length > 0) {
    reasons.push(`Supports requested uses: ${matched.join(', ')}`);
  }

  const budgetMatch = queryLower.match(/(\d+)\s*(eur|usd|€|\$)/);
  if (budgetMatch) {
    const budget = parseInt(budgetMatch[1], 10);
    const flatRate = talent.rights_offerings[0]?.pricing_options.find(p => p.model === 'flat_rate');
    if (flatRate && flatRate.price <= budget) {
      reasons.push(`Within budget at ${flatRate.price} ${flatRate.currency}/${flatRate.period}`);
    }
  }

  if (queryLower.includes('restaurant') || queryLower.includes('food') || queryLower.includes('steakhouse')) {
    reasons.push('Available for food/restaurant brands');
  }
  if (queryLower.includes('athlete') || queryLower.includes('sport')) {
    reasons.push(`${talent.industries.join('/')} talent`);
  }

  return reasons;
}

export function handleGetRights(
  args: ToolArgs,
  _ctx: TrainingContext,
) {
  const req = args as { query?: string; uses?: string[]; countries?: string[]; brand_id?: string; include_excluded?: boolean };
  const query = req.query || '';
  const uses = req.uses || [];
  const countries = req.countries;
  const brandId = req.brand_id;
  const includeExcluded = req.include_excluded ?? false;

  const queryLower = query.toLowerCase();

  // brand_id in get_rights semantically means "talent brand identifier" (e.g. "yuki_tanaka"),
  // but compliance runners and generic callers often inject the caller's account domain
  // here instead. Treat a brand_id that matches no talent as "no filter" rather than
  // returning an empty catalog — otherwise downstream `$context.rights_id` extraction
  // yields undefined and the governance/acquire storyboards can't reach their assertions.
  const brandMatches = brandId ? TALENT.filter(t => t.brand_id === brandId) : null;
  let candidates = brandMatches && brandMatches.length > 0 ? brandMatches : [...TALENT];

  if (countries && countries.length > 0) {
    candidates = candidates.filter(t =>
      countries.some(c => t.rights.countries.includes(c))
    );
  }

  if (uses.length > 0) {
    candidates = candidates.filter(t =>
      uses.some(u => t.rights.available_uses.includes(u))
    );
  }

  const rights: Array<RightsOffering & { brand_id: string; name: string; description: string; match_score: number; match_reasons: string[] }> = [];
  const excluded: Array<{ brand_id: string; name: string; reason: string; suggestions?: string[] }> = [];

  for (const talent of candidates) {
    let excludeRule: { reason: string; suggestions?: string[] } | null = null;
    if (talent.exclusion_reasons) {
      for (const [keyword, rule] of Object.entries(talent.exclusion_reasons)) {
        if (queryLower.includes(keyword)) {
          excludeRule = typeof rule === 'object' ? rule : { reason: rule };
          break;
        }
      }
    }

    if (excludeRule) {
      if (includeExcluded) {
        excluded.push({
          brand_id: talent.brand_id,
          name: getTalentName(talent),
          reason: excludeRule.reason,
          ...(excludeRule.suggestions ? { suggestions: excludeRule.suggestions } : {}),
        });
      }
      continue;
    }

    const matchScore = computeMatchScore(talent, queryLower, uses, countries);
    const matchReasons = buildMatchReasons(talent, queryLower, uses);

    for (const offering of talent.rights_offerings) {
      rights.push({
        rights_id: offering.rights_id,
        brand_id: talent.brand_id,
        name: getTalentName(talent),
        description: talent.description,
        right_type: offering.right_type,
        match_score: Math.round(matchScore * 100) / 100,
        match_reasons: matchReasons,
        available_uses: offering.available_uses,
        countries: offering.countries,
        exclusivity_status: offering.exclusivity_status,
        pricing_options: offering.pricing_options,
        content_restrictions: offering.content_restrictions,
        preview_assets: offering.preview_assets,
      });
    }
  }

  rights.sort((a, b) => b.match_score - a.match_score);

  return {
    rights,
    sandbox: true,
    ...(includeExcluded && excluded.length > 0 && { excluded }),
  };
}

interface AcquireRightsArgs {
  account?: import('./types.js').AccountRef;
  brand?: import('./types.js').BrandRef;
  governance_context?: string;
  rights_id: string;
  pricing_option_id: string;
  buyer?: { domain: string; brand_id?: string };
  campaign: {
    description: string;
    uses: string[];
    countries?: string[];
    estimated_impressions?: number;
    start_date?: string;
    end_date?: string;
  };
}

function defaultRightsWindow() {
  const year = new Date(Date.now()).getUTCFullYear() + 1;
  return {
    startDate: `${year}-04-01`,
    endDate: `${year}-06-30`,
  };
}

/**
 * 3.0 reports the grant outcome in `status` (`acquired`, `pending_approval`,
 * `rejected`); 3.1 moved it to `rights_status` and left `status` to the task
 * envelope. The handler emits the 3.1 shape; served-outcome-status.ts
 * projects it onto a served 3.0, with the other renamed outcomes.
 */
export async function handleAcquireRights(args: ToolArgs, ctx: TrainingContext) {
  return acquireRights(args, ctx);
}

async function acquireRights(
  args: ToolArgs,
  ctx: TrainingContext,
) {
  const req = args as AcquireRightsArgs;
  const rightsId = req.rights_id;
  const pricingOptionId = req.pricing_option_id;
  const buyer = req.buyer;
  const campaign = req.campaign;

  if (!buyer) {
    return { errors: [{ code: 'INVALID_REQUEST', message: 'buyer is required' }] };
  }
  if (ctx.tenantId === 'brand' && !req.account) {
    return { errors: [{ code: 'ACCOUNT_REQUIRED', message: 'account is required to determine whether governance applies.' }] };
  }

  let talent: TalentEntry | undefined;
  let offering: RightsOffering | undefined;
  for (const t of TALENT) {
    const o = t.rights_offerings.find(r => r.rights_id === rightsId);
    if (o) {
      talent = t;
      offering = o;
      break;
    }
  }

  if (!talent || !offering) {
    return { errors: [{ code: 'REFERENCE_NOT_FOUND', message: `No rights offering with id '${rightsId}'` }] };
  }

  const pricingOption = offering.pricing_options.find(p => p.pricing_option_id === pricingOptionId);
  if (!pricingOption) {
    return { errors: [{ code: 'INVALID_REQUEST', message: `No pricing option '${pricingOptionId}' in offering '${rightsId}'` }] };
  }

  if (!campaign?.description) {
    return { errors: [{ code: 'INVALID_REQUEST', message: 'campaign.description is required' }] };
  }

  if (campaign.end_date) {
    // end_date is inclusive through the end of that UTC day — the success path
    // sets valid_until to 23:59:59Z. Reject only once that whole day is past, so
    // a campaign ending today (new Date('YYYY-MM-DD') parses to 00:00:00Z) stays
    // licensable rather than going spuriously "expired" the instant midnight UTC
    // ticks over.
    const endMs = new Date(campaign.end_date).getTime();
    const now = new Date(Date.now());
    const startOfTodayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    if (!Number.isNaN(endMs) && endMs < startOfTodayMs) {
      return {
        errors: [{
          code: 'INVALID_REQUEST',
          message: `Campaign end_date ${campaign.end_date} is in the past; cannot license rights for an expired period.`,
          field: 'campaign.end_date',
          recovery: 'correctable',
        }],
      };
    }
  }

  // Governance enforcement: if plans are active in this session, the rights
  // price must fit within remaining authorised budget. Rights acquisitions
  // are spending events and MUST be governed under the same plan as media
  // buys. Without this check, the brand_rights/governance_denied storyboard
  // gets a success response instead of GOVERNANCE_DENIED.
  const priceModel = pricingOption.model;
  const basePrice = pricingOption.price;
  const estimatedImpressions = campaign.estimated_impressions ?? 1_000_000;
  const estimatedCommitment = priceModel === 'cpm'
    ? (basePrice / 1000) * estimatedImpressions
    : basePrice;
  const accountSessionKey = sessionKeyFromArgs(req, ctx.mode, ctx.userId, ctx.moduleId);
  const session = await getSession(accountSessionKey);
  const registeredGovernanceAgents = await resolveGovernanceAgentsForAccount(
    accountSessionKey,
    ctx.principal,
    req.account,
  );
  const governanceContext = req.governance_context;
  if (governanceContext) {
    const rejection = await governedCommitmentRejection(
      governanceContext,
      ctx.authenticatedAgentUrl,
      'acquire_rights',
      `${getCanonicalBase()}/brand`,
      req as unknown as Record<string, unknown>,
      estimatedCommitment,
      pricingOption.currency,
    );
    if (rejection) {
      return {
        rights_id: rightsId,
        status: 'completed',
        rights_status: 'rejected',
        brand_id: talent.brand_id,
        reason: rejection,
      };
    }
  } else if (session.governancePlans.size > 0 || registeredGovernanceAgents.length > 0) {
    return {
      rights_id: rightsId,
      status: 'completed',
      rights_status: 'rejected',
      brand_id: talent.brand_id,
      reason: 'Rights acquisition requires governance approval. Call check_governance first.',
    };
  }
  if (session.governancePlans.size > 0) {
    // Estimate total commitment: flat-rate pricing uses `price` as the fixed
    // total; CPM-priced rights project to estimated_impressions (or a
    // conservative 1M-impression floor when the buyer didn't specify
    // campaign volume). The governance check compares this projection to
    // the plan's remaining authorised spend. A buyer whose plan has $50
    // remaining can't license a $3.50-CPM rights grant unless the campaign
    // is explicitly tiny; the default projection says $3500 > $50 and the
    // plan denies.
    for (const plan of session.governancePlans.values()) {
      const remaining = plan.budget.total - plan.committedBudget;
      const typeAlloc = plan.budget.allocations?.rights_license;
      const typeRemaining = typeAlloc?.amount !== undefined
        ? typeAlloc.amount - (plan.committedByType?.rights_license ?? 0)
        : undefined;
      if (estimatedCommitment > remaining || (typeRemaining !== undefined && estimatedCommitment > typeRemaining)) {
        const msg = typeRemaining !== undefined && estimatedCommitment > typeRemaining
          ? `Estimated rights commitment $${estimatedCommitment.toFixed(0)} (${priceModel} @ ${basePrice} × ${estimatedImpressions.toLocaleString()} impressions) exceeds remaining rights_license allocation $${typeRemaining} on plan "${plan.planId}".`
          : `Estimated rights commitment $${estimatedCommitment.toFixed(0)} (${priceModel} @ ${basePrice} × ${estimatedImpressions.toLocaleString()} impressions) exceeds remaining budget $${remaining} on plan "${plan.planId}".`;
        // acquire_rights governance denial is an application-level rejection,
        // not a protocol error. The schema defines AcquireRightsRejected as the
        // discriminated-union arm for this case (status: rejected + reason).
        return {
          rights_id: rightsId,
          status: 'completed',
          rights_status: 'rejected',
          brand_id: talent.brand_id,
          reason: msg,
        };
      }
    }
  }

  const descLower = campaign.description.toLowerCase();
  const behavior = talent.acquire_behavior;

  for (const [keyword, rule] of Object.entries(behavior.rejected)) {
    if (descLower.includes(keyword)) {
      const isStructured = typeof rule === 'object';
      return {
        rights_id: rightsId,
        status: 'completed',
        rights_status: 'rejected',
        brand_id: talent.brand_id,
        reason: isStructured ? rule.reason : rule,
        ...(isStructured && rule.suggestions ? { suggestions: rule.suggestions } : {}),
        sandbox: true,
      };
    }
  }

  for (const keyword of behavior.pending_approval) {
    if (descLower.includes(keyword)) {
      const talentName = getTalentName(talent);
      return {
        rights_id: rightsId,
        status: 'completed',
        rights_status: 'pending_approval',
        brand_id: talent.brand_id,
        detail: `${talentName}'s management requires review for ${keyword} category campaigns. Request submitted for talent approval.`,
        estimated_response_time: '48h',
        sandbox: true,
      };
    }
  }

  const talentName = getTalentName(talent);
  const defaultWindow = defaultRightsWindow();
  const startDate = campaign.start_date || defaultWindow.startDate;
  const endDate = campaign.end_date || defaultWindow.endDate;

  const generationCredentials: GenerationCredential[] = [];
  const campaignUses = campaign.uses || pricingOption.uses;
  const restrictions = [
    'All generated creatives must be submitted for approval before distribution',
    'No modification of talent likeness beyond approved AI generation parameters',
  ];
  const disclosure = {
    required: true,
    text: `Features AI-generated likeness of ${talentName}, used under license from Loti Entertainment`,
  };

  if (campaignUses.includes('likeness')) {
    generationCredentials.push({
      provider: 'midjourney',
      rights_key: `rk_mj_sandbox_${talent.brand_id}_${Date.now().toString(36)}`,
      uses: ['likeness'],
      expires_at: `${endDate}T23:59:59Z`,
    });
  }

  if (campaignUses.includes('voice') && talent.voice_synthesis) {
    generationCredentials.push({
      provider: 'elevenlabs',
      rights_key: `rk_el_sandbox_${talent.brand_id}_${Date.now().toString(36)}`,
      uses: ['voice'],
      expires_at: `${endDate}T23:59:59Z`,
    });
  }

  enforceMapCap(session.rightsGrants, rightsId, 'rights grants');
  session.rightsGrants.set(rightsId, {
    grantId: rightsId,
    rightsId,
    brandId: talent.brand_id,
    buyerDomain: buyer.domain,
    status: 'acquired',
    pricingOptionId,
    startDate,
    endDate,
    ...(pricingOption.impression_cap !== undefined && { impressionCap: pricingOption.impression_cap }),
    paused: false,
    createdAt: new Date().toISOString(),
  });

  return {
    rights_id: rightsId,
    status: 'completed',
    rights_status: 'acquired',
    brand_id: talent.brand_id,
    terms: {
      pricing_option_id: pricingOptionId,
      amount: pricingOption.price,
      currency: pricingOption.currency,
      ...(pricingOption.period ? { period: pricingOption.period } : {}),
      uses: pricingOption.uses,
      ...(pricingOption.impression_cap ? { impression_cap: pricingOption.impression_cap } : {}),
      ...(pricingOption.overage_cpm ? { overage_cpm: pricingOption.overage_cpm } : {}),
      start_date: startDate,
      end_date: endDate,
      exclusivity: {
        scope: `Exclusive licensee for ${talentName} in ${(campaign.countries || offering.countries).join(', ')} for requested campaign category`,
        countries: campaign.countries || offering.countries,
      },
    },
    generation_credentials: generationCredentials,
    restrictions,
    disclosure,
    rights_constraint: buildRightsConstraint({
      rightsId,
      talent,
      offering,
      validFrom: `${startDate}T00:00:00Z`,
      validUntil: `${endDate}T23:59:59Z`,
      uses: campaignUses,
      countries: campaign.countries || offering.countries,
      impressionCap: pricingOption.impression_cap,
      restrictions,
      disclosure,
      creativeApprovalRequired: true,
    }),
    approval_webhook: {
      url: `https://sandbox.lotientertainment.com/rights/${rightsId}/approve`,
      authentication: {
        schemes: ['Bearer'],
        credentials: `rk_approve_sandbox_${rightsId}_token_min_32_chars`,
      },
    },
    usage_reporting_url: `https://sandbox.lotientertainment.com/rights/${rightsId}/usage`,
    sandbox: true,
  };
}

/**
 * Resolve a controller-seeded grant that the storyboard runner could not
 * seed into the caller's exact account.
 *
 * `@adcp/sdk`'s runner builds `seed_rights_grant` controller calls from the
 * test-kit account, which drops the authored `operator_unit`. The seed then
 * lands in the `{ brand, operator: buyer_domain, sandbox }` partition, while
 * the buyer's `update_rights` call names the full sandbox account including
 * its `operator_unit`. Only that dropped field is bridged here: the fallback
 * reads the same natural key without `operator_unit`, and accepts only a
 * sandbox, controller-seeded grant whose buyer is the request operator.
 * Organically acquired grants (no seedFingerprint), live accounts, and any
 * other key difference still miss and return REFERENCE_NOT_FOUND. The
 * buyerDomain comparison is defense in depth: the seed already keyed the
 * partition by that operator. Governance for the update still evaluates the
 * caller's own operator_unit account, not the seed partition.
 */
async function findControllerSeededGrant(
  req: { account?: import('./types.js').AccountRef },
  rightsId: string,
  ctx: TrainingContext,
): Promise<import('./types.js').RightsGrantState | undefined> {
  const account = req.account;
  if (
    !account
    || account.sandbox !== true
    || typeof account.account_id === 'string'
    || !account.operator_unit
    || typeof account.operator !== 'string'
  ) {
    return undefined;
  }
  const { operator_unit: _operatorUnit, ...withoutOperatorUnit } = account;
  const seedSessionKey = sessionKeyFromArgs(
    { ...req, account: withoutOperatorUnit },
    ctx.mode,
    ctx.userId,
    ctx.moduleId,
  );
  const grant = (await getSession(seedSessionKey)).rightsGrants.get(rightsId);
  if (!grant?.seedFingerprint || grant.buyerDomain !== account.operator) return undefined;
  return grant;
}

export async function handleUpdateRights(
  args: ToolArgs,
  ctx: TrainingContext,
) {
  const req = args as {
    account?: import('./types.js').AccountRef;
    brand?: import('./types.js').BrandRef;
    rights_id: string;
    end_date?: string;
    impression_cap?: number;
    paused?: boolean;
    governance_context?: string;
    push_notification_config?: unknown;
  };
  if (ctx.tenantId === 'brand' && !req.account) {
    return { errors: [{ code: 'ACCOUNT_REQUIRED', message: 'account is required to determine whether governance applies.' }] };
  }
  const rightsId = req.rights_id;
  const endDate = req.end_date;
  const impressionCap = req.impression_cap;
  const paused = req.paused;

  const accountSessionKey = sessionKeyFromArgs(req, ctx.mode, ctx.userId, ctx.moduleId);
  const session = await getSession(accountSessionKey);
  const grant = session.rightsGrants.get(rightsId)
    ?? await findControllerSeededGrant(req, rightsId, ctx);
  if (!grant || grant.status !== 'acquired') {
    return { errors: [{ code: 'REFERENCE_NOT_FOUND', message: `No active grant with id '${rightsId}'` }] };
  }

  let talent: TalentEntry | undefined;
  let offering: RightsOffering | undefined;
  for (const t of TALENT) {
    const o = t.rights_offerings.find(r => r.rights_id === grant.rightsId);
    if (o && t.brand_id === grant.brandId) {
      talent = t;
      offering = o;
      break;
    }
  }

  if (!talent || !offering) {
    return { errors: [{ code: 'REFERENCE_NOT_FOUND', message: `No active grant with id '${rightsId}'` }] };
  }

  const currentEndDate = grant.endDate;
  const currentStartDate = grant.startDate;
  if (endDate && endDate < currentEndDate) {
    return { errors: [{ code: 'INVALID_REQUEST', message: 'New end_date must be >= current end_date' }] };
  }

  const deliveredImpressions = 50000;
  if (impressionCap !== undefined && impressionCap < deliveredImpressions) {
    return { errors: [{ code: 'INVALID_REQUEST', message: `New impression_cap (${impressionCap}) must be >= impressions already delivered (${deliveredImpressions})` }] };
  }

  const pricingOption = offering.pricing_options.find(option => option.pricing_option_id === grant.pricingOptionId);
  if (!pricingOption) {
    return { errors: [{ code: 'REFERENCE_NOT_FOUND', message: `Pricing option for grant '${rightsId}' is no longer available` }] };
  }
  const effectiveEndDate = endDate || currentEndDate;
  const effectiveImpressionCap = impressionCap ?? grant.impressionCap;
  const effectivePaused = paused ?? grant.paused;
  const increasesObligation = paused === false && grant.paused
    || Boolean(endDate && endDate > currentEndDate)
    || Boolean(impressionCap !== undefined && impressionCap > (grant.impressionCap ?? 0));
  const registeredGovernanceAgents = await resolveGovernanceAgentsForAccount(
    accountSessionKey,
    ctx.principal,
    req.account,
  );
  if (req.governance_context) {
    const rejection = await governedCommitmentRejection(
      req.governance_context,
      ctx.authenticatedAgentUrl,
      'update_rights',
      `${getCanonicalBase()}/brand`,
      req as unknown as Record<string, unknown>,
      increasesObligation ? pricingOption.price : 0,
      pricingOption.currency,
    );
    if (rejection) return { errors: [{ code: 'GOVERNANCE_DENIED', message: rejection }] };
  } else if (
    increasesObligation
    && (session.governancePlans.size > 0 || registeredGovernanceAgents.length > 0)
  ) {
    return {
      errors: [{
        code: 'GOVERNANCE_DENIED',
        message: 'This rights update increases or resumes the obligation. Call check_governance first.',
      }],
    };
  }

  const talentName = getTalentName(talent);
  const campaignUses = pricingOption.uses;
  const restrictions = [
    'All generated creatives must be submitted for approval before distribution',
    'No modification of talent likeness beyond approved AI generation parameters',
  ];
  const disclosure = {
    required: true,
    text: `Features AI-generated likeness of ${talentName}, used under license from Loti Entertainment`,
  };

  const generationCredentials: GenerationCredential[] = [];

  if (!effectivePaused && campaignUses.includes('likeness')) {
    generationCredentials.push({
      provider: 'midjourney',
      rights_key: `rk_mj_sandbox_${talent.brand_id}_${Date.now().toString(36)}`,
      uses: ['likeness'],
      expires_at: `${effectiveEndDate}T23:59:59Z`,
    });
  }

  if (!effectivePaused && campaignUses.includes('voice') && talent.voice_synthesis) {
    generationCredentials.push({
      provider: 'elevenlabs',
      rights_key: `rk_el_sandbox_${talent.brand_id}_${Date.now().toString(36)}`,
      uses: ['voice'],
      expires_at: `${effectiveEndDate}T23:59:59Z`,
    });
  }

  // Commit only after every validation and governance check succeeds. Invalid
  // updates leave the persisted grant unchanged.
  grant.endDate = effectiveEndDate;
  grant.impressionCap = effectiveImpressionCap;
  grant.paused = effectivePaused;

  return {
    rights_id: rightsId,
    terms: {
      pricing_option_id: pricingOption.pricing_option_id,
      amount: pricingOption.price,
      currency: pricingOption.currency,
      ...(pricingOption.period ? { period: pricingOption.period } : {}),
      uses: pricingOption.uses,
      ...(effectiveImpressionCap ? { impression_cap: effectiveImpressionCap } : {}),
      ...(pricingOption.overage_cpm ? { overage_cpm: pricingOption.overage_cpm } : {}),
      start_date: currentStartDate,
      end_date: effectiveEndDate,
      exclusivity: {
        scope: `Exclusive licensee for ${talentName} in ${offering.countries.join(', ')} for requested campaign category`,
        countries: offering.countries,
      },
    },
    generation_credentials: generationCredentials,
    rights_constraint: buildRightsConstraint({
      rightsId,
      talent,
      offering,
      validFrom: `${currentStartDate}T00:00:00Z`,
      validUntil: `${effectiveEndDate}T23:59:59Z`,
      uses: campaignUses,
      countries: offering.countries,
      impressionCap: effectiveImpressionCap,
      grantStatus: effectivePaused ? 'paused' : 'active',
      restrictions,
      disclosure,
      creativeApprovalRequired: true,
    }),
    // 3.x names it implementation_date (#9122).
    [servesNamesBefore4_0(ctx.servedAdcpVersion) ? 'implementation_date' : 'effective_at']: new Date().toISOString(),
    ...(paused !== undefined && { paused }),
    sandbox: true,
  };
}

export function handleCreativeApproval(
  args: ToolArgs,
  _ctx: TrainingContext,
) {
  const req = args as {
    rights_id?: string;
    rights_grant_id?: string;
    creative_url?: string;
    creative_id?: string;
    creative_format?: string;
    creative?: { creative_id?: string; format?: string; assets?: Array<{ asset_type?: string; url?: string }> };
    description?: string;
  };

  const rightsId = req.rights_id || req.rights_grant_id;
  if (!rightsId) {
    return { errors: [{ code: 'INVALID_REQUEST', message: 'rights_id or rights_grant_id is required' }] };
  }

  const isKnownOffering = TALENT.some(t =>
    t.rights_offerings.some(r => r.rights_id === rightsId)
  );
  if (!isKnownOffering) {
    return { errors: [{ code: 'REFERENCE_NOT_FOUND', message: `No rights offering with id '${rightsId}'. Acquire rights first using acquire_rights.` }] };
  }

  const creativeUrl = req.creative_url || req.creative?.assets?.[0]?.url;
  if (!creativeUrl) {
    return { errors: [{ code: 'INVALID_REQUEST', message: 'creative_url or creative.assets[].url is required' }] };
  }

  const creativeId = req.creative_id || req.creative?.creative_id || 'sandbox_creative';
  const creativeFormat = req.creative_format || req.creative?.format;

  return {
    // The task status; the decision is `approval_status`
    // (served-outcome-status.ts projects it onto a served 3.0).
    status: 'completed',
    approval_status: 'approved',
    rights_id: rightsId,
    creative_id: creativeId,
    creative_url: creativeUrl,
    ...(creativeFormat ? { creative_format: creativeFormat } : {}),
    approved_at: new Date().toISOString(),
    conditions: ['Sandbox approval — not valid for production distribution'],
    sandbox: true,
  };
}
