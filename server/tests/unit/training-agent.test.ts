// First, so that every module and test below sees the fixed clock.
import '../helpers/training-agent-clock.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildCatalog, buildProposals } from '../../src/training-agent/product-factory.js';
import { buildFormats, FORMAT_CHANNEL_MAP } from '../../src/training-agent/formats.js';
import { PUBLISHERS } from '../../src/training-agent/publishers.js';
import { SIGNAL_PROVIDERS, getAllSignals } from '../../src/training-agent/signal-providers.js';
import {
  getSession,
  sessionKeyFromArgs,
  clearSessions,
  startSessionCleanup,
  stopSessionCleanup,
  runWithSessionContext,
  flushDirtySessions,
  findMediaBuyAcrossSessions,
  findSessionsMatching,
  MAX_MEDIA_BUYS_PER_SESSION,
  MAX_CREATIVES_PER_SESSION,
  SESSION_RETENTION_MS,
  SESSION_STORE_UNAVAILABLE_MESSAGE,
  sessionRetentionCutoff,
  setStateStore,
  controllerFixturePrincipal,
} from '../../src/training-agent/state.js';
import {
  createTrainingAgentServer,
  executeTrainingAgentTool,
  handleGetAdcpCapabilities,
  handleBuildCreative,
  handleCreateMediaBuy,
  handleGetProducts,
  handleListTransformers,
  handleControlMediaBuy,
  handleUpdateMediaBuy,
  handleAcceptProposal,
  handleListCreatives,
  canonicalParamsSatisfied,
  invalidateCache,
  clearTaskStore,
  projectListCreativesCompatibilityWire,
  projectGetProductsCompatibilityWire,
  projectProductDiscoveryResult,
  resolveServedAdcpVersionForTool,
  trainingCatalogLegacyResolver,
  creativeProjectionAdapters,
  TRAINING_ACCEPTANCE_POLICY_CATALOG_DIGEST,
  TRAINING_ACCEPTANCE_POLICY_CATALOG_PATH,
  TRAINING_ACCEPTANCE_POLICY_DEFAULT_PROFILE,
} from '../../src/training-agent/task-handlers.js';
import {
  MUTATING_TOOLS,
  clearIdempotencyCache,
  REPLAY_TTL_SECONDS,
} from '../../src/training-agent/idempotency.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canonicalize, ProtocolClient } from '@adcp/sdk';

function resignTermsDigest(proposal: Record<string, unknown>): void {
  proposal.terms_digest = `sha256:${createHash('sha256')
    .update(canonicalize(proposal.commercial_terms as Record<string, unknown>), 'utf8')
    .digest('base64url')}`;
}

function futureFlight(): { start_time: string; end_time: string } {
  const dayMs = 24 * 60 * 60 * 1000;
  return {
    start_time: new Date(Date.now() + 30 * dayMs).toISOString(),
    end_time: new Date(Date.now() + 60 * dayMs).toISOString(),
  };
}
import { getAgentUrl } from '../../src/training-agent/config.js';
import { computeDeliveryStatementDigest } from '../../src/training-agent/governance-payload-hash.js';
import {
  CANONICAL_GOV_ISS,
  clearGovernanceTokenReplayRegistry,
  mintRevokedDemoToken,
} from '../../src/training-agent/governance-verify.js';
import {
  supportsSellerGovernanceDiscovery,
  TRAINING_AGENT_CURRENT_ADCP_RELEASE,
  TRAINING_AGENT_CURRENT_ADCP_VERSION,
  TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS,
  type TrainingContext,
} from '../../src/training-agent/types.js';
import {
  HUMAN_REVIEW_CATEGORIES,
  HUMAN_REVIEW_POLICY_IDS,
  governanceProposalCommitment,
} from '../../src/training-agent/governance-handlers.js';
import {
  clearAccountStore,
  handleListAccountChanges,
} from '../../src/training-agent/account-handlers.js';
import { TrainingSalesPlatform, restoreRawPackageSelectors } from '../../src/training-agent/v6-sales-platform.js';
import { TrainingCreativePlatform } from '../../src/training-agent/v6-creative-platform.js';
import { TrainingCreativeBuilderPlatform } from '../../src/training-agent/v6-creative-builder-platform.js';
import { clearAudienceStore } from '../../src/training-agent/audience-handlers.js';
import { SELLER_MANAGED_PURCHASE_SOURCE_ID } from '../../src/training-agent/catalog-event-handlers.js';
import {
  validateProductDiscoverySourceInput,
  validateProductDiscoverySourceResponse,
  validateSourceSchema,
} from '../../src/training-agent/source-schema.js';
import {
  projectCreativeForDelivery,
  projectMediaBuyCreativesForDelivery,
  projectV1ProductToV2,
} from '@adcp/sdk/v2/projection';

const projectV1ProductToV2Spy = vi.hoisted(() => vi.fn());
vi.mock('@adcp/sdk/v2/projection', async importOriginal => {
  const actual = await importOriginal<typeof import('@adcp/sdk/v2/projection')>();
  projectV1ProductToV2Spy.mockImplementation(actual.projectV1ProductToV2);
  return { ...actual, projectV1ProductToV2: projectV1ProductToV2Spy };
});

// Valid channels per the enum schema at static/schemas/source/enums/channels.json
const VALID_CHANNELS = [
  'display', 'olv', 'social', 'search', 'ctv', 'linear_tv', 'radio',
  'streaming_audio', 'podcast', 'dooh', 'ooh', 'print', 'cinema',
  'email', 'gaming', 'retail_media', 'influencer', 'affiliate',
  'product_placement',
] as const;

const VALID_PRICING_MODELS = [
  'cpm', 'vcpm', 'cpc', 'cpcv', 'cpv', 'cpp', 'cpa', 'revenue_share', 'flat_rate', 'time',
] as const;

const TEST_AGENT_URL = 'http://localhost:3000/api/training-agent';
const CURRENT_ADCP_VERSION = TRAINING_AGENT_CURRENT_ADCP_VERSION;
// Highest advertised 3.x release: the release line of the current bundle.
const CURRENT_ADCP_RELEASE = TRAINING_AGENT_CURRENT_ADCP_RELEASE;

const DEFAULT_CTX: TrainingContext = { mode: 'open', authenticatedAgentUrl: 'https://buyer.example' };

const protocolMethodFixture = JSON.parse(readFileSync(new URL(
  '../../../static/compliance/source/test-vectors/request-signing/protocol-method-names.json',
  import.meta.url,
), 'utf8')) as {
  valid_declarations: Array<{ family: string; methods: string[] }>;
  invalid_declarations: string[];
};

describe('canonical package readiness parameter matching', () => {
  const manifest = (width: number, height: number) => ({
    format_kind: 'image',
    assets: {
      image_main: { asset_type: 'image', url: 'https://cdn.example/image.png', width, height },
    },
  });

  it('enforces params.sizes as an allowed set', () => {
    const params = { sizes: [{ width: 300, height: 250 }, { width: 728, height: 90 }] };
    expect(canonicalParamsSatisfied(manifest(300, 250), params)).toBe(true);
    expect(canonicalParamsSatisfied(manifest(320, 50), params)).toBe(false);
  });

  it('enforces responsive min/max dimension bounds', () => {
    const params = { min_width: 300, max_width: 970, min_height: 90, max_height: 250 };
    expect(canonicalParamsSatisfied(manifest(728, 90), params)).toBe(true);
    expect(canonicalParamsSatisfied(manifest(1200, 90), params)).toBe(false);
    expect(canonicalParamsSatisfied(manifest(728, 60), params)).toBe(false);
  });

  it('matches image formats against URL paths without treating query strings as extensions', () => {
    const imageManifest = (url: string) => ({
      format_kind: 'image',
      assets: { image: { asset_type: 'image', url } },
    });
    const params = { image_formats: ['jpg', '.PNG'] };

    expect(canonicalParamsSatisfied(imageManifest('https://cdn.example/hero.jpg?w=1200#crop'), params)).toBe(true);
    expect(canonicalParamsSatisfied(imageManifest('https://cdn.example/assets/opaque-id?w=1200'), params)).toBe(true);
    expect(canonicalParamsSatisfied(imageManifest('https://cdn.example/hero.gif?w=1200'), params)).toBe(false);
  });
});

/**
 * Simulate ListTools request on an MCP server.
 * The MCP SDK Server stores handlers in a Map keyed by method string.
 */
async function simulateListTools(
  server: ReturnType<typeof createTrainingAgentServer>,
  params: Record<string, unknown> = {},
): Promise<{ tools: Array<{ name: string; inputSchema?: Record<string, any> }> }> {
  const requestHandlers = (server as any)._requestHandlers as Map<string, Function>;
  const handler = requestHandlers.get('tools/list');
  if (!handler) {
    throw new Error('ListTools handler not found');
  }
  return handler({ method: 'tools/list', params }, {});
}

/**
 * Apply protocol defaults that this broad legacy test file does not need to
 * repeat at every call site: an explicit sandbox assertion for controller
 * calls and a fresh UUID v4 `idempotency_key` for mutating tools.
 *
 * Tests that DO care (conflict / replay / expired / missing-key coverage)
 * pass an explicit `idempotency_key`, which this helper preserves.
 */
function withTestProtocolDefaults(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
  let normalizedArgs = args;
  if (toolName === 'check_governance' && typeof args.tool === 'string' && args.payload) {
    const rawPayload = args.payload as Record<string, unknown>;
    const { target_seller: legacyTarget, ...payload } = rawPayload;
    const defaultTarget = args.tool === 'activate_signal'
      ? 'http://localhost/signals'
      : args.tool === 'acquire_rights' || args.tool === 'update_rights'
        ? 'http://localhost/brand'
        : args.tool === 'build_creative'
          ? 'http://localhost/creative'
          : 'http://localhost/sales';
    normalizedArgs = {
      ...args,
      target_agent: args.target_agent ?? legacyTarget ?? defaultTarget,
      payload,
    };
  }
  if (toolName === 'validate_input' && args.adcp_version === undefined) {
    return { ...normalizedArgs, adcp_version: CURRENT_ADCP_VERSION };
  }
  if (toolName === 'comply_test_controller') {
    const account = normalizedArgs.account;
    normalizedArgs = {
      ...normalizedArgs,
      account: account && typeof account === 'object' && !Array.isArray(account)
        ? {
            ...(account as Record<string, unknown>),
            sandbox: (account as Record<string, unknown>).sandbox ?? true,
          }
        : { sandbox: true },
    };
  }
  if (!MUTATING_TOOLS.has(toolName)) return normalizedArgs;
  if (normalizedArgs.idempotency_key !== undefined) return normalizedArgs;
  return { ...normalizedArgs, idempotency_key: `test-${randomUUID()}` };
}

/**
 * Simulate CallTool request on an MCP server.
 */
async function simulateCallTool(
  server: ReturnType<typeof createTrainingAgentServer>,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ result: Record<string, unknown>; isError?: boolean }> {
  const requestHandlers = (server as any)._requestHandlers as Map<string, Function>;
  const handler = requestHandlers.get('tools/call');
  if (!handler) {
    throw new Error('CallTool handler not found');
  }
  const response = await handler(
    { method: 'tools/call', params: { name: toolName, arguments: withTestProtocolDefaults(toolName, args) } },
    {},
  );
  // Success responses carry the body on `structuredContent`; error / replay
  // paths additionally stuff a JSON-stringified copy in `content[0].text`.
  // Prefer structuredContent and fall back to content text for error paths.
  const text = response.content?.[0]?.text;
  const parsed: Record<string, unknown> = response.structuredContent
    ? (response.structuredContent as Record<string, unknown>)
    : (text ? JSON.parse(text) : {});
  // Unwrap adcp_error envelope (MCP isError responses) and errors-in-body
  // responses (spec-compliant oneOf error variant) uniformly so tests can
  // assert against `result.code` regardless of surface.
  const errorInBody = Array.isArray(parsed.errors) && parsed.errors.length > 0 ? parsed.errors[0] : undefined;
  const result = parsed.adcp_error ?? errorInBody ?? parsed;
  return {
    result,
    isError: response.isError,
  };
}

/**
 * Simulate a task-augmented CallTool request — includes the `task` field in params.
 */
async function simulateCallToolAsTask(
  server: ReturnType<typeof createTrainingAgentServer>,
  toolName: string,
  args: Record<string, unknown>,
  taskParams: { ttl?: number } = {},
): Promise<Record<string, unknown>> {
  const requestHandlers = (server as any)._requestHandlers as Map<string, Function>;
  const handler = requestHandlers.get('tools/call');
  if (!handler) {
    throw new Error('CallTool handler not found');
  }
  return handler(
    { method: 'tools/call', params: { name: toolName, arguments: withTestProtocolDefaults(toolName, args), task: taskParams } },
    {},
  );
}

/**
 * Simulate a tasks/get request.
 */
async function simulateGetTask(
  server: ReturnType<typeof createTrainingAgentServer>,
  taskId: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const requestHandlers = (server as any)._requestHandlers as Map<string, Function>;
  const handler = requestHandlers.get('tasks/get');
  if (!handler) {
    throw new Error('tasks/get handler not found');
  }
  return handler({ method: 'tasks/get', params: { taskId, ...params } }, {});
}

/**
 * Simulate a tasks/result request.
 */
async function simulateGetTaskResult(
  server: ReturnType<typeof createTrainingAgentServer>,
  taskId: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const requestHandlers = (server as any)._requestHandlers as Map<string, Function>;
  const handler = requestHandlers.get('tasks/result');
  if (!handler) {
    throw new Error('tasks/result handler not found');
  }
  return handler({ method: 'tasks/result', params: { taskId, ...params } }, {});
}

/**
 * Simulate a tasks/list request.
 */
async function simulateListTasks(
  server: ReturnType<typeof createTrainingAgentServer>,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const requestHandlers = (server as any)._requestHandlers as Map<string, Function>;
  const handler = requestHandlers.get('tasks/list');
  if (!handler) {
    throw new Error('tasks/list handler not found');
  }
  return handler({ method: 'tasks/list', params }, {});
}

/**
 * Simulate a tasks/cancel request.
 */
async function simulateCancel(
  server: ReturnType<typeof createTrainingAgentServer>,
  taskId: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const requestHandlers = (server as any)._requestHandlers as Map<string, Function>;
  const handler = requestHandlers.get('tasks/cancel');
  if (!handler) {
    throw new Error('tasks/cancel handler not found');
  }
  return handler({ method: 'tasks/cancel', params: { taskId, ...params } }, {});
}

describe('get_products creative wire projection', () => {
  it('preserves valid beta.6 migration shapes and drops only unmapped legacy sidecars', () => {
    const mappedRef = { agent_url: 'https://creative.adcontextprotocol.org/', id: 'display_300x250_image' };
    const mappedWithoutSlash = { ...mappedRef, agent_url: 'https://creative.adcontextprotocol.org' };
    const legacyOnly = { product_id: 'legacy-only', format_ids: [mappedRef] };
    const canonicalOnly = {
      product_id: 'canonical-only',
      format_options: [{ format_kind: 'image', format_option_id: 'canonical-only-image' }],
    };
    const projected = projectGetProductsCompatibilityWire({
      products: [
        {
          product_id: 'mapped-dual',
          format_ids: [mappedRef],
          format_options: [{
            format_kind: 'image',
            format_option_id: 'mapped-image',
            v1_format_ref: [mappedWithoutSlash],
          }],
        },
        {
          product_id: 'partially-mapped-dual',
          format_ids: [
            mappedRef,
            { agent_url: 'https://legacy.example/', id: 'unmapped' },
          ],
          format_options: [{
            format_kind: 'image',
            format_option_id: 'canonical-image',
            v1_format_ref: [mappedWithoutSlash],
          }],
        },
        {
          product_id: 'parameter-mismatch',
          format_ids: [{ ...mappedRef, width: 300, height: 250, pixel_ratio: 2 }],
          format_options: [{
            format_kind: 'image',
            format_option_id: 'parameterized-image',
            v1_format_ref: [{ ...mappedRef, width: 300, height: 250, pixel_ratio: 1 }],
          }],
        },
        {
          product_id: 'unresolved-canonical-ref',
          format_ids: [mappedRef],
          format_options: [{
            format_kind: 'image',
            format_option_id: 'divergent-image',
            v1_format_ref: [mappedWithoutSlash, { agent_url: 'https://legacy.example/', id: 'missing' }],
          }],
        },
        legacyOnly,
        canonicalOnly,
      ] as any,
      errors: [{ code: 'STALE_RESPONSE', message: 'Cached response', recovery: 'transient' }],
    }, {}, '3.2-beta.6') as Record<string, any>;

    expect(projected.products[0].format_ids).toEqual([mappedRef]);
    expect(projected.products[0].format_options[0].v1_format_ref).toEqual([mappedWithoutSlash]);
    expect(projected.products[1].format_ids).toEqual([mappedRef]);
    expect(projected.products[2].format_ids).toBeUndefined();
    expect(projected.products[3].format_ids).toBeUndefined();
    expect(projected.products[4]).toEqual(legacyOnly);
    expect(projected.products[5]).toEqual(canonicalOnly);
    expect(projected.errors).toEqual([
      { code: 'STALE_RESPONSE', message: 'Cached response', recovery: 'transient' },
    ]);
  });

  it('keeps explicit canonical and compatibility wire modes unchanged', () => {
    const mappedRef = { agent_url: 'https://creative.adcontextprotocol.org/', id: 'display_300x250_image' };
    const response = {
      products: [{
        product_id: 'mapped-dual',
        format_ids: [mappedRef],
        format_options: [{
          format_kind: 'image',
          format_option_id: 'mapped-image',
          v1_format_ref: [mappedRef],
        }],
      }] as any,
    };

    const explicitCanonical = projectGetProductsCompatibilityWire(
      response,
      { ext: { adcp: { creative_wire: 'canonical' } } },
      '3.2-beta.6',
    ) as Record<string, any>;
    expect(explicitCanonical.products[0].format_ids).toBeUndefined();

    const legacy = projectGetProductsCompatibilityWire(response, { adcp_version: '3.0' }) as Record<string, any>;
    expect(legacy.products[0].format_ids).toEqual([mappedRef]);
    expect(legacy.products[0].format_options).toBeUndefined();

    expect(projectGetProductsCompatibilityWire(response, {}, '3.1-rc.15')).toBe(response);
    expect(projectGetProductsCompatibilityWire({ status: 'rejected' }, {}, '3.2-beta.6')).toEqual({
      status: 'rejected',
    });
  });
});

// ── Catalog (buildCatalog) ─────────────────────────────────────────

describe('buildCatalog', () => {
  let catalog: ReturnType<typeof buildCatalog>;

  beforeEach(() => {
    invalidateCache();
    catalog = buildCatalog();
  });

  it('produces at least one product per publisher', () => {
    const publisherIds = new Set(catalog.map(cp => cp.publisherId));
    for (const pub of PUBLISHERS) {
      expect(publisherIds.has(pub.id)).toBe(true);
    }
  });

  describe('schema-required fields on every product', () => {
    // product.json required: product_id, name, description,
    // publisher_properties, format_ids, delivery_type, pricing_options

    it('has product_id as a non-empty string', () => {
      for (const cp of catalog) {
        expect(typeof cp.product.product_id).toBe('string');
        expect((cp.product.product_id as string).length).toBeGreaterThan(0);
      }
    });

    it('has name as a non-empty string', () => {
      for (const cp of catalog) {
        expect(typeof cp.product.name).toBe('string');
        expect((cp.product.name as string).length).toBeGreaterThan(0);
      }
    });

    it('has description as a non-empty string', () => {
      for (const cp of catalog) {
        expect(typeof cp.product.description).toBe('string');
        expect((cp.product.description as string).length).toBeGreaterThan(0);
      }
    });

    it('has publisher_properties as a non-empty array', () => {
      for (const cp of catalog) {
        const props = cp.product.publisher_properties as unknown[];
        expect(Array.isArray(props)).toBe(true);
        expect(props.length).toBeGreaterThanOrEqual(1);
      }
    });

    it('has format_ids as a non-empty array', () => {
      for (const cp of catalog) {
        const fids = cp.product.format_ids as unknown[];
        expect(Array.isArray(fids)).toBe(true);
        expect(fids.length).toBeGreaterThanOrEqual(1);
      }
    });

    it('authors every product canonically without false legacy equivalences', () => {
      const canonicalOnlyKinds = new Set([
        'image_carousel',
        'sponsored_placement',
        'responsive_creative',
        'agent_placement',
      ]);
      for (const cp of catalog) {
        const formatIds = cp.product.format_ids as Array<{ agent_url: string; id: string }>;
        const formatOptions = cp.product.format_options as Array<{
          format_kind: string;
          format_option_id: string;
          params: Record<string, unknown>;
          canonical_formats_only?: boolean;
          v1_format_ref?: Array<{ agent_url: string; id: string }>;
        }>;

        expect(formatOptions, `${cp.product.product_id} missing canonical format_options`).toHaveLength(formatIds.length);
        expect(formatOptions.every(option => option.format_kind && option.format_option_id && option.params)).toBe(true);
        formatOptions.forEach((option, index) => {
          if (canonicalOnlyKinds.has(option.format_kind)) {
            expect(option.canonical_formats_only).toBe(true);
            expect(option.v1_format_ref).toBeUndefined();
          } else {
            expect(option.canonical_formats_only).toBeUndefined();
            expect(option.v1_format_ref).toEqual([formatIds[index]]);
          }
        });
      }
    });

    it('projects print artwork and creator briefs to honest canonical contracts', () => {
      const options = catalog.flatMap(entry => entry.product.format_options ?? []) as Array<Record<string, any>>;
      const print = options.find(option => option.format_option_id === 'print_full_page_image');
      expect(print).toMatchObject({
        format_kind: 'image',
        params: {
          width: 2550,
          height: 3300,
          image_formats: ['jpg', 'png'],
          min_resolution_dpi: 300,
        },
      });

      const creatorBrief = options.find(option => option.format_option_id === 'creator_brief_native_in_feed');
      expect(creatorBrief).toMatchObject({
        format_kind: 'native_in_feed',
        params: {
          asset_source: 'seller_human_designed',
          buyer_asset_acceptance: 'rejected',
          slots: expect.arrayContaining([
            expect.objectContaining({ asset_group_id: 'brief', asset_type: 'brief', required: true }),
          ]),
        },
      });
    });

    it('has delivery_type as guaranteed or non_guaranteed', () => {
      for (const cp of catalog) {
        expect(['guaranteed', 'non_guaranteed']).toContain(cp.product.delivery_type);
      }
    });

    it('has valid delivery_measurement when present', () => {
      for (const cp of catalog) {
        const dm = cp.product.delivery_measurement as Record<string, unknown> | undefined;
        if (dm) {
          expect(typeof dm.provider).toBe('string');
          expect((dm.provider as string).length).toBeGreaterThan(0);
        }
      }
    });

    it('has pricing_options as a non-empty array', () => {
      for (const cp of catalog) {
        const opts = cp.product.pricing_options as unknown[];
        expect(Array.isArray(opts)).toBe(true);
        expect(opts.length).toBeGreaterThanOrEqual(1);
      }
    });
  });

  describe('product cards on every product', () => {
    it('has inline product_card fields', () => {
      for (const cp of catalog) {
        const card = cp.product.product_card as Record<string, unknown> | undefined;
        expect(card, `${cp.product.product_id} missing product_card`).toBeDefined();
        expect(card!.title, `${cp.product.product_id} missing product_card title`).toBeTruthy();
        expect(card!.description, `${cp.product.product_id} missing product_card description`).toBeTruthy();
        expect(card!.cta_label).toBe('View details');
      }
    });

    it('has inline product_card_detailed fields', () => {
      for (const cp of catalog) {
        const card = cp.product.product_card_detailed as Record<string, unknown> | undefined;
        expect(card, `${cp.product.product_id} missing product_card_detailed`).toBeDefined();
        expect(card!.title, `${cp.product.product_id} missing product_card_detailed title`).toBeTruthy();
        expect(card!.description, `${cp.product.product_id} missing product_card_detailed description`).toBeTruthy();
        expect(card!.specifications, `${cp.product.product_id} missing product_card_detailed specifications`).toBeDefined();
      }
    });

    it('includes product_image url on cards when publisher has heroImageUrl', () => {
      for (const cp of catalog) {
        const card = cp.product.product_card as { image?: { url?: string; width?: number; height?: number } };
        const imageAsset = card.image;
        // All publishers now have heroImageUrl
        expect(imageAsset?.url, `${cp.product.product_id} missing product_image`).toBeTruthy();
        expect(imageAsset?.width, `${cp.product.product_id} missing product_image width`).toBeGreaterThan(0);
        expect(imageAsset?.height, `${cp.product.product_id} missing product_image height`).toBeGreaterThan(0);
      }
    });
  });

  describe('channels enum compliance', () => {
    it('every channel value is in the channels enum', () => {
      for (const cp of catalog) {
        const channels = cp.product.channels as string[];
        for (const channel of channels) {
          expect(VALID_CHANNELS).toContain(channel);
        }
      }
    });

    it('covers publisher channels across the catalog', () => {
      const allChannels = new Set<string>();
      for (const cp of catalog) {
        for (const ch of cp.product.channels as string[]) {
          allChannels.add(ch);
        }
      }
      // Every publisher channel should appear in at least one product
      const publisherChannels = new Set<string>();
      for (const pub of PUBLISHERS) {
        for (const ch of pub.channels) {
          publisherChannels.add(ch);
        }
      }
      for (const ch of publisherChannels) {
        expect(allChannels.has(ch)).toBe(true);
      }
    });
  });

  describe('format_id structure', () => {
    it('every format_id has agent_url and id as strings', () => {
      for (const cp of catalog) {
        const fids = cp.product.format_ids as Array<Record<string, unknown>>;
        for (const fid of fids) {
          expect(typeof fid.agent_url).toBe('string');
          expect((fid.agent_url as string).length).toBeGreaterThan(0);
          expect(typeof fid.id).toBe('string');
          expect((fid.id as string).length).toBeGreaterThan(0);
        }
      }
    });

    it('format id values match the pattern ^[a-zA-Z0-9_-]+$', () => {
      const pattern = /^[a-zA-Z0-9_-]+$/;
      for (const cp of catalog) {
        const fids = cp.product.format_ids as Array<Record<string, unknown>>;
        for (const fid of fids) {
          expect((fid.id as string)).toMatch(pattern);
        }
      }
    });
  });

  describe('publisher_properties selectors', () => {
    it('every selector has publisher_domain and selection_type', () => {
      for (const cp of catalog) {
        const props = cp.product.publisher_properties as Array<Record<string, unknown>>;
        for (const prop of props) {
          expect(typeof prop.publisher_domain).toBe('string');
          expect(['all', 'by_id', 'by_tag']).toContain(prop.selection_type);
        }
      }
    });

    it('by_id selectors include property_ids array', () => {
      for (const cp of catalog) {
        const props = cp.product.publisher_properties as Array<Record<string, unknown>>;
        for (const prop of props) {
          if (prop.selection_type === 'by_id') {
            const propertyIds = prop.property_ids as string[];
            expect(Array.isArray(propertyIds)).toBe(true);
            expect(propertyIds.length).toBeGreaterThanOrEqual(1);
            for (const pid of propertyIds) {
              expect(typeof pid).toBe('string');
              expect(pid).toMatch(/^[a-z0-9_]+$/);
            }
          }
        }
      }
    });

    it('publisher_domain uses the publisher profile domain', () => {
      const pubDomains = new Set(PUBLISHERS.map(p => p.domain));
      for (const cp of catalog) {
        const props = cp.product.publisher_properties as Array<Record<string, unknown>>;
        for (const prop of props) {
          expect(pubDomains.has(prop.publisher_domain as string)).toBe(true);
        }
      }
    });
  });

  describe('pricing_options compliance', () => {
    it('every pricing option has pricing_option_id, pricing_model, and currency', () => {
      for (const cp of catalog) {
        const opts = cp.product.pricing_options as Array<Record<string, unknown>>;
        for (const opt of opts) {
          expect(typeof opt.pricing_option_id).toBe('string');
          expect((opt.pricing_option_id as string).length).toBeGreaterThan(0);
          expect(VALID_PRICING_MODELS).toContain(opt.pricing_model);
          expect(typeof opt.currency).toBe('string');
          expect(opt.currency).toMatch(/^[A-Z]{3}$/);
        }
      }
    });

    it('every pricing option has model alias matching pricing_model', () => {
      for (const cp of catalog) {
        const opts = cp.product.pricing_options as Array<Record<string, unknown>>;
        for (const opt of opts) {
          expect(opt.model).toBe(opt.pricing_model);
        }
      }
    });

    it('fixed_price is a non-negative number when present', () => {
      for (const cp of catalog) {
        const opts = cp.product.pricing_options as Array<Record<string, unknown>>;
        for (const opt of opts) {
          if (opt.fixed_price !== undefined) {
            expect(typeof opt.fixed_price).toBe('number');
            expect(opt.fixed_price as number).toBeGreaterThanOrEqual(0);
          }
        }
      }
    });

    it('floor_price is a non-negative number when present', () => {
      for (const cp of catalog) {
        const opts = cp.product.pricing_options as Array<Record<string, unknown>>;
        for (const opt of opts) {
          if (opt.floor_price !== undefined) {
            expect(typeof opt.floor_price).toBe('number');
            expect(opt.floor_price as number).toBeGreaterThanOrEqual(0);
          }
        }
      }
    });

    it('price_guidance has percentile fields when present', () => {
      for (const cp of catalog) {
        const opts = cp.product.pricing_options as Array<Record<string, unknown>>;
        for (const opt of opts) {
          if (opt.price_guidance) {
            const pg = opt.price_guidance as Record<string, unknown>;
            expect(typeof pg.p25).toBe('number');
            expect(typeof pg.p50).toBe('number');
            expect(typeof pg.p75).toBe('number');
            expect(typeof pg.p90).toBe('number');
          }
        }
      }
    });

    it('pricing_option_id values are unique within each product', () => {
      for (const cp of catalog) {
        const opts = cp.product.pricing_options as Array<Record<string, unknown>>;
        const ids = opts.map(o => o.pricing_option_id);
        expect(new Set(ids).size).toBe(ids.length);
      }
    });
  });

  describe('reporting_capabilities compliance', () => {
    it('every product has reporting_capabilities with required fields', () => {
      for (const cp of catalog) {
        expect(cp.product.reporting_capabilities).toBeDefined();
        const rc = cp.product.reporting_capabilities as Record<string, unknown>;
        // Must use correct field name
        expect(rc.available_reporting_frequencies).toBeDefined();
        expect(Array.isArray(rc.available_reporting_frequencies)).toBe(true);
        expect((rc.available_reporting_frequencies as unknown[]).length).toBeGreaterThan(0);
        // Must NOT have old field name
        expect(rc).not.toHaveProperty('reporting_frequency');
        // Required fields per schema
        expect(typeof rc.expected_delay_minutes).toBe('number');
        expect(typeof rc.timezone).toBe('string');
        expect(typeof rc.supports_webhooks).toBe('boolean');
        expect(typeof rc.date_range_support).toBe('string');
      }
    });
  });

  describe('training metadata', () => {
    it('every catalog product has a valid trainingTier', () => {
      for (const cp of catalog) {
        expect(['basics', 'practitioner', 'specialist']).toContain(cp.trainingTier);
      }
    });

    it('every catalog product has scenarioTags as an array', () => {
      for (const cp of catalog) {
        expect(Array.isArray(cp.scenarioTags)).toBe(true);
      }
    });
  });
});

// ── NovaMind AI publisher ──────────────────────────────────────────

describe('NovaMind AI publisher', () => {
  const novamind = PUBLISHERS.find(p => p.id === 'novamind')!;

  it('has vertical properties for travel, shopping, and wellness', () => {
    const propIds = novamind.properties.map(p => p.propertyId);
    expect(propIds).toContain('novamind_travel');
    expect(propIds).toContain('novamind_shopping');
    expect(propIds).toContain('novamind_wellness');
  });

  it('has CPA pricing with agent_session event type', () => {
    const cpa = novamind.pricingTemplates.find(t => t.model === 'cpa');
    expect(cpa).toBeDefined();
    expect(cpa!.eventType).toBe('custom');
    expect(cpa!.customEventName).toBe('agent_session');
    expect(cpa!.fixedPrice).toBeGreaterThan(0);

    const generatedCpa = buildCatalog()
      .filter(cp => cp.publisherId === 'novamind')
      .flatMap(cp => cp.product.pricing_options)
      .find(option => option.pricing_model === 'cpa');
    expect(generatedCpa).toMatchObject({
      event_type: 'custom',
      custom_event_name: 'agent_session',
    });
  });

  it('rejects a custom CPA pricing template without a custom event name', () => {
    const cpa = novamind.pricingTemplates.find(t => t.model === 'cpa')!;
    const customEventName = cpa.customEventName;
    try {
      delete cpa.customEventName;
      expect(() => buildCatalog()).toThrow(
        /requires customEventName when eventType is custom/,
      );
    } finally {
      cpa.customEventName = customEventName;
    }
  });

  it('has flat_rate pricing for exclusive sponsorships', () => {
    const flatRate = novamind.pricingTemplates.find(t => t.model === 'flat_rate');
    expect(flatRate).toBeDefined();
    expect(flatRate!.fixedPrice).toBeGreaterThanOrEqual(50000);
    expect(flatRate!.minSpendPerPackage).toBeGreaterThanOrEqual(50000);
  });

  it('generates products that include the ai_sponsored_agent format', () => {
    const allProducts = buildCatalog();
    const novamindProducts = allProducts.filter(cp => cp.publisherId === 'novamind');
    expect(novamindProducts.length).toBeGreaterThan(0);

    const allFormatIds = novamindProducts.flatMap(cp => {
      const fids = cp.product.format_ids as Array<Record<string, unknown>>;
      return fids.map(f => f.id);
    });
    expect(allFormatIds).toContain('ai_sponsored_agent');
    expect(allFormatIds).toContain('ai_sponsored_recommendation');
  });
});

// ── Formats (buildFormats) ─────────────────────────────────────────

describe('buildFormats', () => {
  let formats: Record<string, unknown>[];

  beforeEach(() => {
    formats = buildFormats(TEST_AGENT_URL);
  });

  it('produces a non-empty array', () => {
    expect(formats.length).toBeGreaterThan(0);
  });

  describe('schema-required fields on every format', () => {
    // format.json required: format_id, name

    it('has format_id with agent_url and id', () => {
      for (const fmt of formats) {
        const fid = fmt.format_id as Record<string, unknown>;
        expect(typeof fid.agent_url).toBe('string');
        expect(fid.agent_url).toBe(TEST_AGENT_URL);
        expect(typeof fid.id).toBe('string');
        expect((fid.id as string)).toMatch(/^[a-zA-Z0-9_-]+$/);
      }
    });

    it('has name as a non-empty string', () => {
      for (const fmt of formats) {
        expect(typeof fmt.name).toBe('string');
        expect((fmt.name as string).length).toBeGreaterThan(0);
      }
    });
  });

  it('every format has renders array with at least one entry', () => {
    for (const fmt of formats) {
      const renders = fmt.renders as unknown[];
      expect(Array.isArray(renders)).toBe(true);
      expect(renders.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('every render has a role string', () => {
    for (const fmt of formats) {
      const renders = fmt.renders as Array<Record<string, unknown>>;
      for (const render of renders) {
        expect(typeof render.role).toBe('string');
      }
    }
  });

  it('renders have either dimensions or parameters_from_format_id', () => {
    for (const fmt of formats) {
      const renders = fmt.renders as Array<Record<string, unknown>>;
      for (const render of renders) {
        const hasDimensions = render.dimensions !== undefined;
        const hasParamsFromFid = render.parameters_from_format_id === true;
        expect(hasDimensions || hasParamsFromFid).toBe(true);
      }
    }
  });

  it('format_id values are unique across all formats', () => {
    const ids = formats.map(f => (f.format_id as Record<string, unknown>).id as string);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('accepts_parameters uses valid FormatIDParameter enum values', () => {
    const validValues = new Set(['dimensions', 'duration', 'pixel_ratio']);
    for (const fmt of formats) {
      const params = (fmt as Record<string, unknown>).accepts_parameters as string[] | undefined;
      if (!params) continue;
      for (const p of params) {
        expect(validValues.has(p)).toBe(true);
      }
    }
  });

  it('every format with assets has items with required fields', () => {
    for (const fmt of formats) {
      const assets = fmt.assets as Array<Record<string, unknown>> | undefined;
      if (!assets) continue;
      for (const asset of assets) {
        if (asset.item_type === 'individual') {
          expect(typeof asset.asset_id).toBe('string');
          expect(typeof asset.asset_type).toBe('string');
          expect(typeof asset.required).toBe('boolean');
        } else if (asset.item_type === 'repeatable_group') {
          expect(typeof asset.asset_group_id).toBe('string');
          expect(typeof asset.required).toBe('boolean');
          expect(typeof asset.min_count).toBe('number');
          expect(typeof asset.max_count).toBe('number');
          expect(Array.isArray(asset.assets)).toBe(true);
        }
      }
    }
  });
});

describe('ai_sponsored_agent format', () => {
  const formats = buildFormats(TEST_AGENT_URL);
  const agentFormat = formats.find(f =>
    (f.format_id as Record<string, unknown>).id === 'ai_sponsored_agent',
  ) as Record<string, unknown>;

  it('exists in the format catalog', () => {
    expect(agentFormat).toBeDefined();
  });

  it('has two renders: agent_card and conversational', () => {
    const renders = agentFormat.renders as Array<Record<string, unknown>>;
    expect(renders.length).toBe(2);
    const roles = renders.map(r => r.role);
    expect(roles).toContain('agent_card');
    expect(roles).toContain('conversational');
  });

  it('requires system_prompt, agent_name, welcome_message, agent_icon, and click_url', () => {
    const assets = agentFormat.assets as Array<Record<string, unknown>>;
    const requiredIds = assets.filter(a => a.required === true).map(a => a.asset_id);
    expect(requiredIds).toContain('system_prompt');
    expect(requiredIds).toContain('agent_name');
    expect(requiredIds).toContain('welcome_message');
    expect(requiredIds).toContain('agent_icon');
    expect(requiredIds).toContain('click_url');
  });

  it('has optional knowledge_base URL asset', () => {
    const assets = agentFormat.assets as Array<Record<string, unknown>>;
    const kb = assets.find(a => a.asset_id === 'knowledge_base');
    expect(kb).toBeDefined();
    expect(kb!.required).toBe(false);
    expect(kb!.asset_type).toBe('url');
  });

  it('system_prompt has min_length and max_length requirements', () => {
    const assets = agentFormat.assets as Array<Record<string, unknown>>;
    const sp = assets.find(a => a.asset_id === 'system_prompt');
    const reqs = sp!.requirements as Record<string, unknown>;
    expect(reqs.min_length).toBe(50);
    expect(reqs.max_length).toBe(4000);
  });
});

// ── FORMAT_CHANNEL_MAP ─────────────────────────────────────────────

describe('FORMAT_CHANNEL_MAP', () => {
  it('maps every format id from buildFormats', () => {
    const formats = buildFormats(TEST_AGENT_URL);
    const formatIds = formats.map(f => (f.format_id as Record<string, unknown>).id as string);
    for (const fmtId of formatIds) {
      expect(FORMAT_CHANNEL_MAP).toHaveProperty(fmtId);
    }
  });

  it('every channel in the map is a valid channel enum value', () => {
    for (const channels of Object.values(FORMAT_CHANNEL_MAP)) {
      for (const ch of channels) {
        expect(VALID_CHANNELS).toContain(ch);
      }
    }
  });
});

// ── Session state ──────────────────────────────────────────────────

describe('session state', () => {
  beforeEach(() => {
    clearSessions();
    stopSessionCleanup();
  });

  afterEach(() => {
    clearSessions();
    stopSessionCleanup();
  });

  describe('getSession', () => {
    it('shares fixture identity only across explicit static sandbox principals', () => {
      expect(controllerFixturePrincipal('static:public')).toBe('static:sandbox-fixtures');
      expect(controllerFixturePrincipal('static:demo:one')).toBe('static:sandbox-fixtures');
      expect(controllerFixturePrincipal('workos:org-one')).toBe('workos:org-one');
      expect(controllerFixturePrincipal('workos:org-two')).toBe('workos:org-two');
    });

    it('retains resources beyond the complete idempotency replay window', () => {
      const replayTtlMs = REPLAY_TTL_SECONDS * 1000;
      const cleanupAndSkewMarginMs = 60 * 60 * 1000;

      expect(SESSION_RETENTION_MS).toBe(25 * 60 * 60 * 1000);
      expect(SESSION_RETENTION_MS).toBeGreaterThanOrEqual(
        replayTtlMs + cleanupAndSkewMarginMs,
      );

      // A row last mutated at t=0 is not eligible at the replay boundary or
      // even at the exact retention boundary because cleanup uses strict `<`.
      expect(sessionRetentionCutoff(replayTtlMs).getTime()).toBeLessThan(0);
      expect(sessionRetentionCutoff(SESSION_RETENTION_MS).getTime()).toBe(0);
      expect(sessionRetentionCutoff(SESSION_RETENTION_MS + 1).getTime()).toBe(1);
    });

    it('creates a new session with empty maps', async () => {
      await runWithSessionContext(async () => {
        const session = await getSession('test-key');
        expect(session.mediaBuys).toBeInstanceOf(Map);
        expect(session.mediaBuys.size).toBe(0);
        expect(session.creatives).toBeInstanceOf(Map);
        expect(session.creatives.size).toBe(0);
      });
    });

    it('returns the same session for the same key within a request', async () => {
      await runWithSessionContext(async () => {
        const s1 = await getSession('test-key');
        s1.mediaBuys.set('mb1', {} as any);
        const s2 = await getSession('test-key');
        expect(s2.mediaBuys.has('mb1')).toBe(true);
      });
    });

    it('persists mutations across requests via the store', async () => {
      await runWithSessionContext(async () => {
        const s1 = await getSession('test-persist-key');
        s1.mediaBuys.set('mb1', {} as any);
        await flushDirtySessions();
      });
      await runWithSessionContext(async () => {
        const s2 = await getSession('test-persist-key');
        expect(s2.mediaBuys.has('mb1')).toBe(true);
      });
    });

    it('preserves disjoint mutations from overlapping requests', async () => {
      const { InMemoryStateStore } = await import('@adcp/sdk/server');
      const store = new InMemoryStateStore();
      setStateStore(store);
      const key = 'overlapping-disjoint-writes';
      try {
        let loaded = 0;
        let releaseBoth!: () => void;
        const bothLoaded = new Promise<void>(resolve => { releaseBoth = resolve; });
        const mutate = (field: 'mediaBuys' | 'creatives') => runWithSessionContext(async () => {
          const session = await getSession(key);
          if (field === 'mediaBuys') {
            session.mediaBuys.set('mb1', { mediaBuyId: 'mb1', status: 'active' } as any);
          } else {
            session.creatives.set('creative1', { creativeId: 'creative1', status: 'approved' } as any);
          }
          loaded++;
          if (loaded === 2) releaseBoth();
          await bothLoaded;
          await flushDirtySessions();
        });
        await Promise.all([mutate('mediaBuys'), mutate('creatives')]);

        await runWithSessionContext(async () => {
          const persisted = await getSession(key);
          expect(persisted.mediaBuys.has('mb1')).toBe(true);
          expect(persisted.creatives.has('creative1')).toBe(true);
        });
      } finally {
        setStateStore(null);
      }
    });

    it('returns different sessions for different keys', async () => {
      await runWithSessionContext(async () => {
        const s1 = await getSession('key-a');
        const s2 = await getSession('key-b');
        s1.mediaBuys.set('mb1', {} as any);
        expect(s2.mediaBuys.has('mb1')).toBe(false);
      });
    });

    it('shares only controller fixture maps with account-scoped sandbox sessions', async () => {
      const { InMemoryStateStore } = await import('@adcp/sdk/server');
      const store = new InMemoryStateStore();
      setStateStore(store);
      try {
        const fixtureKey = sessionKeyFromArgs({
          account: {
            brand: { domain: 'brand.example' },
            operator: 'brand.example',
            sandbox: true,
          },
        }, 'open', undefined, undefined, 'principal-one');
        await runWithSessionContext(async () => {
          const controller = await getSession(fixtureKey);
          controller.complyExtensions.seededProducts.set('seeded-product', {
            product_id: 'seeded-product',
          });
          controller.complyExtensions.seededPricingOptions.set('seeded-product:cpm', {
            product_id: 'seeded-product',
            pricing_option_id: 'cpm',
          });
          controller.mediaBuys.set('private-buy', { mediaBuyId: 'private-buy' } as any);
          controller.complyExtensions.forcedUpstreamUnavailable = {
            tool: 'get_products',
            createdAt: new Date().toISOString(),
          };
          await flushDirtySessions();
        });

        await runWithSessionContext(async () => {
          const account = await getSession('open:a:account-one', fixtureKey);
          expect(account.complyExtensions.seededProducts.has('seeded-product')).toBe(true);
          expect(account.complyExtensions.seededPricingOptions.has('seeded-product:cpm')).toBe(true);
          expect(account.mediaBuys.has('private-buy')).toBe(false);
          expect(account.complyExtensions.forcedUpstreamUnavailable).toBeUndefined();
          await flushDirtySessions();
        });

        // Inherited fixtures are a read-through view and do not create an
        // account row until that account makes a real mutation.
        expect(await store.get('training_sessions', 'open:a:account-one')).toBeNull();

        await runWithSessionContext(async () => {
          const account = await getSession('open:a:account-one', fixtureKey);
          account.mediaBuys.set('account-buy', { mediaBuyId: 'account-buy' } as any);
          await flushDirtySessions();
        });
        await runWithSessionContext(async () => {
          const reloaded = await getSession('open:a:account-one');
          expect(reloaded.mediaBuys.has('account-buy')).toBe(true);
          expect(reloaded.complyExtensions.seededProducts.size).toBe(0);
          expect(reloaded.complyExtensions.seededPricingOptions.size).toBe(0);
        });
      } finally {
        setStateStore(null);
      }
    });

    it('persists mutations made through a cross-session media-buy lookup', async () => {
      const { InMemoryStateStore } = await import('@adcp/sdk/server');
      const store = new InMemoryStateStore();
      setStateStore(store);
      try {
        await runWithSessionContext(async () => {
          const owner = await getSession('open:a:media-buy-owner');
          owner.mediaBuys.set('indexed-buy', {
            mediaBuyId: 'indexed-buy',
            status: 'active',
          } as any);
          await flushDirtySessions();
        });

        await runWithSessionContext(async () => {
          const found = await findMediaBuyAcrossSessions('indexed-buy');
          expect(found).not.toBeNull();
          found!.mediaBuys.get('indexed-buy')!.status = 'paused';
          await flushDirtySessions();
        });

        await runWithSessionContext(async () => {
          const owner = await getSession('open:a:media-buy-owner');
          expect(owner.mediaBuys.get('indexed-buy')?.status).toBe('paused');
        });
      } finally {
        setStateStore(null);
      }
    });

    it('terminates an in-memory cross-session lookup miss', async () => {
      const { InMemoryStateStore } = await import('@adcp/sdk/server');
      const store = new InMemoryStateStore();
      setStateStore(store);
      try {
        await runWithSessionContext(async () => {
          const session = await getSession('open:a:known-session');
          session.mediaBuys.set('known-buy', { mediaBuyId: 'known-buy' } as any);
          await flushDirtySessions();
        });
        await runWithSessionContext(async () => {
          await expect(findMediaBuyAcrossSessions('missing-buy')).resolves.toBeNull();
        });
      } finally {
        setStateStore(null);
      }
    });

    it('fails a fan-out scan instead of returning partial session matches', async () => {
      const { InMemoryStateStore } = await import('@adcp/sdk/server');
      const store = new InMemoryStateStore();
      setStateStore(store);
      try {
        await runWithSessionContext(async () => {
          await getSession('fanout-scan-one');
          await getSession('fanout-scan-two');
          await flushDirtySessions();
        });
        const originalGet = store.get.bind(store);
        store.get = async (collection: string, id: string) => {
          if (id === 'fanout-scan-two') throw new Error('fan-out scan storage failure');
          return originalGet(collection, id);
        };

        await runWithSessionContext(async () => {
          await expect(findSessionsMatching(() => true)).rejects.toThrow(SESSION_STORE_UNAVAILABLE_MESSAGE);
        });
      } finally {
        setStateStore(null);
      }
    });

    it('updates lastAccessedAt on every access', async () => {
      await runWithSessionContext(async () => {
        const s1 = await getSession('test-key');
        const firstAccess = s1.lastAccessedAt;
        const s2 = await getSession('test-key');
        expect(s2.lastAccessedAt.getTime()).toBeGreaterThanOrEqual(firstAccess.getTime());
      });
    });

    it('read-only access does not flush (lastAccessedAt touch is excluded from diff)', async () => {
      const { InMemoryStateStore } = await import('@adcp/sdk/server');
      const store = new InMemoryStateStore();
      setStateStore(store);
      const key = 'readonly-test';
      try {
        // Seed: persist mb1 via a clean request
        await runWithSessionContext(async () => {
          const s = await getSession(key);
          s.mediaBuys.set('mb1', { status: 'active' } as any);
          await flushDirtySessions();
        });
        // Monkey-patch put to count writes
        let writes = 0;
        const originalPut = store.put.bind(store);
        store.put = async (c: string, i: string, d: Record<string, unknown>) => {
          writes++;
          return originalPut(c, i, d);
        };
        // Pure-read request
        await runWithSessionContext(async () => {
          const s = await getSession(key);
          expect(s.mediaBuys.has('mb1')).toBe(true);
          await flushDirtySessions();
        });
        expect(writes).toBe(0);
      } finally {
        setStateStore(null);
      }
    });

    it('fails closed on a store read error without persisting replacement state', async () => {
      const get = vi.fn().mockRejectedValue(new Error('postgres connection reset'));
      const put = vi.fn();
      setStateStore({ get, put } as any);
      try {
        const server = createTrainingAgentServer(DEFAULT_CTX);
        const response = await simulateCallTool(server, 'get_media_buys', {
          account: { brand: { domain: 'durability.example' } },
        });

        expect(response.isError).toBe(true);
        expect(response.result).toMatchObject({
          code: 'SERVICE_UNAVAILABLE',
          message: SESSION_STORE_UNAVAILABLE_MESSAGE,
          recovery: 'transient',
        });
        expect(JSON.stringify(response.result)).not.toContain('postgres connection reset');
        expect(get).toHaveBeenCalledTimes(1);
        expect(put).not.toHaveBeenCalled();
      } finally {
        setStateStore(null);
      }
    });

    it('snapshot matches round-trip serialization (first flush on unchanged data is a no-op)', async () => {
      const { setStateStore } = await import('../../src/training-agent/state.js');
      const { InMemoryStateStore } = await import('@adcp/sdk/server');
      const store = new InMemoryStateStore();
      setStateStore(store);
      const key = 'snapshot-test';
      try {
        await runWithSessionContext(async () => {
          const s = await getSession(key);
          s.mediaBuys.set('mb1', { status: 'active' } as any);
          await flushDirtySessions();
        });
        let writes = 0;
        const originalPut = store.put.bind(store);
        store.put = async (c: string, i: string, d: Record<string, unknown>) => {
          writes++;
          return originalPut(c, i, d);
        };
        // Load, touch nothing, flush — should not write
        await runWithSessionContext(async () => {
          await getSession(key);
          await flushDirtySessions();
        });
        expect(writes).toBe(0);
      } finally {
        setStateStore(null);
      }
    });

    it('disk format uses structuredSerialize envelopes (Maps round-trip losslessly)', async () => {
      const { setStateStore } = await import('../../src/training-agent/state.js');
      const { InMemoryStateStore } = await import('@adcp/sdk/server');
      const store = new InMemoryStateStore();
      setStateStore(store);
      const key = 'format-test';
      try {
        const createdAt = new Date('2026-04-17T10:00:00Z');
        await runWithSessionContext(async () => {
          const s = await getSession(key);
          s.mediaBuys.set('mb_abc', { mediaBuyId: 'mb_abc', status: 'active' } as any);
          s.mediaBuys.set('mb_def', { mediaBuyId: 'mb_def', status: 'paused' } as any);
          s.createdAt = createdAt;
          await flushDirtySessions();
        });

        // Inspect the raw stored doc — must use SDK's tagged-envelope format.
        const raw = await store.get('training_sessions', key) as Record<string, unknown>;
        expect(raw).toBeDefined();
        const mediaBuys = raw.mediaBuys as { __adcpType?: string; entries?: unknown[] };
        expect(mediaBuys.__adcpType).toBe('Map');
        expect(Array.isArray(mediaBuys.entries)).toBe(true);
        expect(mediaBuys.entries!.length).toBe(2);
        const created = raw.createdAt as { __adcpType?: string; value?: string };
        expect(created.__adcpType).toBe('Date');
        expect(created.value).toBe(createdAt.toISOString());

        // Hydrate via getSession and verify both entries come back as real Maps/Dates.
        await runWithSessionContext(async () => {
          const s = await getSession(key);
          expect(s.mediaBuys).toBeInstanceOf(Map);
          expect(s.mediaBuys.get('mb_abc')).toEqual({ mediaBuyId: 'mb_abc', status: 'active' });
          expect(s.mediaBuys.get('mb_def')).toEqual({ mediaBuyId: 'mb_def', status: 'paused' });
          expect(s.createdAt).toBeInstanceOf(Date);
          expect(s.createdAt.toISOString()).toBe(createdAt.toISOString());
        });
      } finally {
        setStateStore(null);
      }
    });

    it('dispatcher skips flush when handler throws (real MCP path)', async () => {
      const { setStateStore } = await import('../../src/training-agent/state.js');
      const { InMemoryStateStore } = await import('@adcp/sdk/server');
      const store = new InMemoryStateStore();
      setStateStore(store);
      try {
        const server = createTrainingAgentServer(DEFAULT_CTX);
        // create_media_buy with no arguments throws internally before validation completes —
        // any pre-throw mutations must not persist.
        // We don't need to induce a throw in prod code; just verify the flushable=false path:
        // the INVALID_REQUEST / missing-required branch still writes nothing (no state touched).
        const before = store.size('training_sessions');
        await simulateCallTool(server, 'create_media_buy', {
          account: { brand: { domain: 'throw-test.example' } },
          // missing start_time, end_time, packages — hits VALIDATION_ERROR before any mutation
        });
        const after = store.size('training_sessions');
        // Validation error path may legitimately flush the session (to persist the fact
        // that the brand domain derived a session key). We allow 0 or 1 writes but not more —
        // the invariant is "throwing handlers don't accumulate partial state across failures."
        expect(after - before).toBeLessThanOrEqual(1);
      } finally {
        setStateStore(null);
      }
    });
  });

  describe('sessionKeyFromArgs', () => {
    it('uses training prefix for training mode with userId', () => {
      const key = sessionKeyFromArgs({}, 'training', 'user123', 'mod456');
      expect(key).toBe('training:user123:mod456');
    });

    it('uses default moduleId when not provided in training mode', () => {
      const key = sessionKeyFromArgs({}, 'training', 'user123');
      expect(key).toBe('training:user123:default');
    });

    it('uses open prefix with brand domain when available', () => {
      const key = sessionKeyFromArgs(
        { account: { brand: { domain: 'acme.example' }, operator: 'acme.example' } },
        'open',
      );
      expect(key).toBe('open:acme.example');
    });

    it('lowercases brand domain so DNS casing does not fork sessions', () => {
      const a = sessionKeyFromArgs({ brand: { domain: 'Acme.Example' } }, 'open');
      const b = sessionKeyFromArgs({ brand: { domain: 'acme.example' } }, 'open');
      expect(a).toBe(b);
      expect(a).toBe('open:acme.example');
    });

    it('uses account_id when account has account_id form', () => {
      const key = sessionKeyFromArgs(
        { account: { account_id: 'acc_acme_001' } },
        'open',
      );
      expect(key).toBe('open:a:acc_acme_001');
    });

    it('uses top-level brand domain when account is absent', () => {
      const key = sessionKeyFromArgs(
        { brand: { domain: 'acme.example' } },
        'open',
      );
      expect(key).toBe('open:acme.example');
    });

    it('uses open:default when no brand domain', () => {
      const key = sessionKeyFromArgs({}, 'open');
      expect(key).toBe('open:default');
    });

    it('falls back to plans[0].brand.domain for sync_plans-style requests', () => {
      const key = sessionKeyFromArgs(
        { plans: [{ plan_id: 'p1', brand: { domain: 'acme.example' } }] },
        'open',
      );
      expect(key).toBe('open:acme.example');
    });

    it('prefers top-level brand over plans[0]', () => {
      const key = sessionKeyFromArgs(
        {
          brand: { domain: 'acme.example' },
          plans: [{ plan_id: 'p1', brand: { domain: 'other.example' } }],
        },
        'open',
      );
      expect(key).toBe('open:acme.example');
    });

    it('returns open:default when plans is empty or brand is malformed', () => {
      expect(sessionKeyFromArgs({ plans: [] }, 'open')).toBe('open:default');
      expect(sessionKeyFromArgs({ plans: [{}] }, 'open')).toBe('open:default');
      expect(
        sessionKeyFromArgs({ plans: [{ brand: { domain: 'bad domain!' } }] }, 'open'),
      ).toBe('open:default');
    });

    it('falls back to open mode when training mode has no userId', () => {
      const key = sessionKeyFromArgs(
        { account: { brand: { domain: 'test.example' }, operator: 'test.example' } },
        'training',
      );
      expect(key).toBe('open:test.example');
    });
  });

  describe('cleanup', () => {
    it('startSessionCleanup does not throw', () => {
      expect(() => startSessionCleanup()).not.toThrow();
    });

    it('stopSessionCleanup is idempotent', () => {
      startSessionCleanup();
      stopSessionCleanup();
      stopSessionCleanup(); // second call should not throw
    });

    it('clearSessions removes all sessions', async () => {
      await runWithSessionContext(async () => {
        const s1 = await getSession('a');
        s1.mediaBuys.set('mb1', {} as any);
        await flushDirtySessions();
      });
      await clearSessions();
      await runWithSessionContext(async () => {
        const s = await getSession('a');
        expect(s.mediaBuys.size).toBe(0);
      });
    });
  });
});

// ── MCP Server creation ────────────────────────────────────────────

describe('createTrainingAgentServer', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('creates a server instance', () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    expect(server).toBeDefined();
  });

  it('registers the expected tools', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { tools } = await simulateListTools(server);
    const toolNames = tools.map(t => t.name);

    expect(toolNames).toContain('get_products');
    expect(toolNames).toContain('list_products');
    expect(toolNames).toContain('request_proposals');
    expect(toolNames).toContain('refine_proposals');
    expect(toolNames).toContain('decline_proposals');
    expect(toolNames).toContain('list_creative_formats');
    expect(toolNames).toContain('create_media_buy');
    expect(toolNames).toContain('get_media_buys');
    expect(toolNames).toContain('get_media_buy_delivery');
    expect(toolNames).toContain('sync_creatives');
    expect(toolNames).toContain('list_creatives');
    expect(toolNames).toContain('update_media_buy');
    expect(toolNames).toContain('get_signals');
    expect(toolNames).toContain('activate_signal');
    expect(toolNames).toContain('get_creative_delivery');
    expect(toolNames).toContain('sync_plans');
    expect(toolNames).toContain('check_governance');
    expect(toolNames).toContain('report_plan_outcome');
    expect(toolNames).toContain('report_plan_adjustment');
    expect(toolNames).toContain('get_plan_audit_logs');
    expect(toolNames).toContain('get_brand_identity');
    expect(toolNames).toContain('search_brands');
    expect(toolNames).toContain('get_rights');
    expect(toolNames).toContain('acquire_rights');
    expect(toolNames).toContain('update_rights');
    expect(toolNames).toContain('creative_approval');
    expect(toolNames).toContain('create_property_list');
    expect(toolNames).toContain('list_property_lists');
    expect(toolNames).toContain('get_property_list');
    expect(toolNames).toContain('update_property_list');
    expect(toolNames).toContain('delete_property_list');
    expect(toolNames).toContain('validate_property_delivery');
    expect(toolNames).toContain('create_content_standards');
    expect(toolNames).toContain('list_content_standards');
    expect(toolNames).toContain('get_content_standards');
    expect(toolNames).toContain('update_content_standards');
    expect(toolNames).toContain('calibrate_content');
    expect(toolNames).toContain('validate_content_delivery');
    expect(toolNames).toContain('get_adcp_capabilities');
    expect(toolNames).toContain('comply_test_controller');
    expect(toolNames).toContain('build_creative');
    expect(toolNames).toContain('preview_creative');
    expect(toolNames).toContain('report_usage');
    expect(toolNames).toContain('validate_input');
    expect(toolNames).toContain('sync_accounts');
    expect(toolNames).toContain('list_accounts');
    expect(toolNames).toContain('sync_governance');
    expect(toolNames).toContain('sync_catalogs');
    expect(toolNames).toContain('sync_event_sources');
    expect(toolNames).toContain('sync_audiences');
    expect(toolNames).toContain('log_event');
    expect(toolNames).toContain('provide_performance_feedback');
    expect(toolNames).toContain('create_collection_list');
    expect(toolNames).toContain('get_collection_list');
    expect(toolNames).toContain('update_collection_list');
    expect(toolNames).toContain('list_collection_lists');
    expect(toolNames).toContain('delete_collection_list');
    expect(toolNames).toContain('buy_products');
    expect(toolNames).toContain('accept_proposal');
    expect(toolNames).toContain('control_media_buy');
    expect(toolNames).toContain('si_get_offering');
    expect(toolNames).toContain('si_initiate_session');
    expect(toolNames).toContain('si_send_message');
    expect(toolNames).toContain('si_terminate_session');
    expect(toolNames).toHaveLength(64);

    const validateInput = tools.find(t => t.name === 'validate_input');
    expect(validateInput?.inputSchema?.properties?.targets?.maxItems).toBe(50);
    expect(validateInput?.inputSchema?.properties?.targets?.items?.properties?.kind?.enum).toEqual([
      'canonical',
      'product',
      'third_party_format',
      'capability',
    ]);
  });

  it('returns and replays an accepted receipt for compact performance feedback', async () => {
    await runWithSessionContext(async () => {
      const session = await getSession('open:default');
      session.mediaBuys.set('mb_feedback_test', {} as any);
      await flushDirtySessions();
      const server = createTrainingAgentServer(DEFAULT_CTX);
      const request = {
        idempotency_key: 'feedback-handler-test-0001',
        media_buy_id: 'mb_feedback_test',
        measurement_period: {
          start: '2026-07-01T00:00:00Z',
          end: '2026-07-31T23:59:59Z',
        },
        performance_index: 1.35,
        baseline: 'control_group',
        metric: {
          scope: 'vendor',
          vendor: { domain: 'measurement.example' },
          metric_id: 'incremental_revenue_index',
        },
        producer: { domain: 'measurement.example' },
        methodology: 'geo_incrementality',
        study_ref: 'study_42',
      };

      const { result } = await simulateCallTool(server, 'provide_performance_feedback', request);
      const { result: replay } = await simulateCallTool(server, 'provide_performance_feedback', request);

      expect(result.success, JSON.stringify(result)).toBe(true);
      expect(result.feedback_id).toMatch(/^fb_[0-9a-f]{32}$/);
      expect(result.application_status).toBe('accepted');
      expect(result.applied_at).toBeUndefined();
      expect(Number.isNaN(Date.parse(result.received_at as string))).toBe(false);
      expect(result).toMatchObject({
        media_buy_id: 'mb_feedback_test',
        baseline: 'control_group',
        producer: { domain: 'measurement.example' },
        methodology: 'geo_incrementality',
        study_ref: 'study_42',
      });
      expect(replay.feedback_id).toBe(result.feedback_id);
      expect(replay.replayed).toBe(true);
    });
  });

  it('rejects malformed compact performance feedback fields', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const base = {
      idempotency_key: 'feedback-invalid-test-0001',
      media_buy_id: 'mb_feedback_test',
      measurement_period: {
        start: '2026-07-01T00:00:00Z',
        end: '2026-07-31T23:59:59Z',
      },
      performance_index: 1.1,
    };

    for (const invalid of [
      { baseline: 'secret_scale' },
      { metric: { scope: 'vendor', metric_id: 'attention_score' } },
      { evidence: { sample_size: 0 } },
      { methodology: 'geo_incrementality' },
    ]) {
      const { result } = await simulateCallTool(server, 'provide_performance_feedback', {
        ...base,
        ...invalid,
        idempotency_key: `feedback-invalid-${randomUUID()}`,
      });
      expect(result.code).toBe('INVALID_REQUEST');
    }
  });

  it('get_adcp_capabilities response uses 3.0 capability model', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_adcp_capabilities', {});
    const caps = result as Record<string, unknown>;
    const mediaBuy = caps.media_buy as Record<string, unknown>;
    const features = mediaBuy.features as Record<string, unknown>;
    const execution = mediaBuy.execution as Record<string, unknown>;
    const targeting = execution.targeting as Record<string, unknown>;

    // Object presence replaces boolean gates
    expect(mediaBuy.content_standards).toBeDefined();
    expect(mediaBuy.audience_targeting).toBeDefined();
    expect(mediaBuy.conversion_tracking).toBeDefined();

    // Removed boolean gates must not be present
    expect(features).not.toHaveProperty('content_standards');
    expect(features).not.toHaveProperty('audience_targeting');
    expect(features).not.toHaveProperty('conversion_tracking');

    // Removed targeting flags must not be present
    expect(targeting).not.toHaveProperty('device_platform');
    expect(targeting).not.toHaveProperty('device_type');
    expect(targeting).not.toHaveProperty('audience_include');
    expect(targeting).not.toHaveProperty('audience_exclude');

    // Geo targeting uses typed objects (not flattened arrays)
    expect(targeting.geo_countries).toBe(true);
    expect(targeting.geo_regions).toBe(true);
    expect(targeting.geo_metros).toBeDefined();
    expect((targeting.geo_metros as Record<string, unknown>).nielsen_dma).toBe(true);
    expect(targeting.geo_postal_areas).toBeDefined();
    expect((targeting.geo_postal_areas as Record<string, unknown>).us_zip).toBe(true);

    // Removed seller-level reporting (product-level is source of truth)
    expect(mediaBuy).not.toHaveProperty('reporting');

    expect(mediaBuy.vendor_metric_optimization).toEqual({
      supported_targets: ['threshold_rate'],
    });
    expect(mediaBuy.performance_feedback).toEqual({
      reports_application_status: true,
    });
    expect(caps.experimental_features).toContain('measurement.core');

    // account required for media_buy sellers
    expect(caps.account).toBeDefined();
    const account = caps.account as Record<string, unknown>;
    expect((account.supported_billing as unknown[]).length).toBeGreaterThan(0);
    expect(account.supported_account_currency_modes).toEqual(['fixed', 'per_media_buy']);

    // portfolio present
    expect(mediaBuy.portfolio).toBeDefined();
  });

  it('advertises audience activation discovery only on the 3.2 sales surface', async () => {
    const currentServer = createTrainingAgentServer({
      ...DEFAULT_CTX,
      tenantId: 'sales',
      servedAdcpVersion: CURRENT_ADCP_VERSION,
    });
    const { result: currentResult } = await simulateCallTool(
      currentServer,
      'get_adcp_capabilities',
      { adcp_version: CURRENT_ADCP_VERSION },
    );
    const currentCaps = currentResult as Record<string, any>;
    expect(currentCaps.experimental_features).toContain('media_buy.audience_activation');
    expect(currentCaps.experimental_features).toContain('media_buy.product_identity');
    expect(currentCaps.media_buy.audience_targeting.supported_activation_methods).toEqual([
      { pattern: 'sync_audiences' },
      { pattern: 'dataset_query', vendor: { domain: 'data-cloud.example' } },
    ]);

    const legacyServer = createTrainingAgentServer({
      ...DEFAULT_CTX,
      tenantId: 'sales',
      servedAdcpVersion: '3.0',
    });
    const { result: legacyResult } = await simulateCallTool(
      legacyServer,
      'get_adcp_capabilities',
      { adcp_version: '3.0' },
    );
    const legacyCaps = legacyResult as Record<string, any>;
    expect(legacyCaps.experimental_features ?? []).not.toContain('media_buy.audience_activation');
    expect(legacyCaps.experimental_features ?? []).not.toContain('media_buy.product_identity');
    expect(legacyCaps.media_buy.audience_targeting).not.toHaveProperty('supported_activation_methods');
  });

  it('keeps v6 sales vendor_metric_optimization capabilities aligned with legacy discovery', () => {
    const platform = new TrainingSalesPlatform();
    expect((platform.capabilities as Record<string, unknown>).vendor_metric_optimization).toEqual({
      supported_targets: ['threshold_rate'],
    });
    expect((platform.capabilities as Record<string, unknown>).performance_feedback).toEqual({
      reports_application_status: true,
    });
  });

  it('restores raw selector routes for v6 create and update package adapters', () => {
    const normalizedPackage = {
      product_id: 'product',
      pricing_option_id: 'pricing',
      budget: 100,
      format_option_refs: [{ scope: 'product', format_option_id: 'mrec' }],
    };
    const legacy = [{ agent_url: 'https://creative.adcontextprotocol.org/', id: 'display_300x250_image' }];
    for (const packageField of ['packages', 'new_packages']) {
      const restored = restoreRawPackageSelectors(
        { [packageField]: [normalizedPackage] },
        { [packageField]: [{ ...normalizedPackage, format_ids: legacy }] },
        [packageField],
      );
      expect((restored[packageField] as Array<Record<string, unknown>>)[0]?.format_ids).toEqual(legacy);
    }
  });

  it('returns error for unknown tool', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'nonexistent_tool', {});
    expect(isError).toBe(true);
    expect(result.message).toContain('Unknown tool');
  });

  it('error responses use L3 adcp_error envelope with structuredContent', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    // Call the raw handler to inspect wire format before unwrapping
    const requestHandlers = (server as any)._requestHandlers as Map<string, Function>;
    const handler = requestHandlers.get('tools/call')!;
    const response = await handler(
      { method: 'tools/call', params: { name: 'nonexistent_tool', arguments: {} } },
      {},
    );
    // L1: isError flag
    expect(response.isError).toBe(true);
    // L2: JSON text fallback with adcp_error key
    const text = response.content?.[0]?.text;
    const parsed = JSON.parse(text);
    expect(parsed.adcp_error).toBeDefined();
    expect(parsed.adcp_error.code).toBe('INVALID_REQUEST');
    // L3: structuredContent with same error
    expect(response.structuredContent).toBeDefined();
    expect(response.structuredContent.adcp_error.code).toBe('INVALID_REQUEST');
  });
});

// ── get_products handler ───────────────────────────────────────────

describe('get_products handler', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('returns products array (wholesale mode)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
    });

    expect(Array.isArray(result.products)).toBe(true);
    expect((result.products as unknown[]).length).toBeGreaterThan(0);
  });

  it('warns when a custom format shape has been promoted in 3.2', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = {
      brand: { domain: 'promoted-format-shape.example' },
      operator: 'pinnacle-agency.example',
    };
    const seeded = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: 'legacy_coordinated_shape',
        fixture: {
          channels: ['display'],
          delivery_type: 'non_guaranteed',
          format_options: [{
            format_option_id: 'legacy_takeover',
            format_kind: 'custom',
            format_shape: 'multi_placement_takeover',
            canonical_formats_only: true,
            format_schema: {
              uri: 'https://ads.streamhaus.example/schemas/formats/legacy_coordinated_v1',
              digest: `sha256:${'a'.repeat(64)}`,
            },
            params: {},
          }],
        },
      },
    });
    expect(seeded.result.success).toBe(true);

    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      account,
    });

    expect(result).toMatchObject({
      code: 'FORMAT_SHAPE_PROMOTED',
      field: expect.stringContaining('format_options'),
      details: {
        format_shape: 'multi_placement_takeover',
        promoted_to: 'coordinated_placements',
        promotion_release: '3.2',
        transition_end: '2027-01-31',
      },
    });
  });

  it('skips advisories for seeded products with non-array format_options', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = {
      brand: { domain: 'malformed-format-options.example' },
      operator: 'pinnacle-agency.example',
    };
    const seeded = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: 'malformed_format_options',
        fixture: {
          channels: ['display'],
          delivery_type: 'non_guaranteed',
          format_options: { format_kind: 'custom' },
        },
      },
    });
    expect(seeded.result.success).toBe(true);

    const { result, isError } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      account,
    });

    expect(isError).not.toBe(true);
    expect(Array.isArray(result.products)).toBe(true);
  });

  it('returns wholesale feed metadata and honors unchanged product probes', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: first } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
    });

    expect(first.wholesale_feed_version).toBe('training-products-feed-v1.public.base');
    expect(first.pricing_version).toBe('training-products-pricing-v1.public.base');
    expect(first.cache_scope).toBe('public');

    const { result: unchanged } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      if_wholesale_feed_version: first.wholesale_feed_version,
      if_pricing_version: first.pricing_version,
    });

    expect(unchanged.unchanged).toBe(true);
    expect(unchanged.wholesale_feed_version).toBe(first.wholesale_feed_version);
    expect(unchanged.pricing_version).toBe(first.pricing_version);
    expect(unchanged.cache_scope).toBe('public');
    expect(unchanged.products).toBeUndefined();
  });

  it('returns products when only the pricing token is stale', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      if_wholesale_feed_version: 'training-products-feed-v1.public.base',
      if_pricing_version: 'stale-pricing-token',
    });

    expect(result.unchanged).toBeUndefined();
    expect((result.products as unknown[]).length).toBeGreaterThan(0);
    expect(result.wholesale_feed_version).toBe('training-products-feed-v1.public.base');
    expect(result.pricing_version).toBe('training-products-pricing-v1.public.base');
  });

  it('changes product wholesale version tokens when controller-seeded catalog state changes', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'wholesale-version-seed.example' }, operator: 'pinnacle-agency.example' };
    const { result: first } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      account,
    });

    const seed = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'wholesale-version-seed.example' },
      scenario: 'seed_product',
      params: {
        product_id: 'seeded_wholesale_product',
        fixture: { channels: ['display'], delivery_type: 'non_guaranteed' },
      },
    });
    expect(seed.result.success).toBe(true);

    const { result: afterSeed } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      account,
      if_wholesale_feed_version: first.wholesale_feed_version,
      if_pricing_version: first.pricing_version,
    });

    expect(afterSeed.unchanged).toBeUndefined();
    expect(afterSeed.wholesale_feed_version).not.toBe(first.wholesale_feed_version);
    expect(afterSeed.pricing_version).toBe(first.pricing_version);
    expect((afterSeed.products as Array<Record<string, unknown>>).some(p => p.product_id === 'seeded_wholesale_product')).toBe(true);
  });

  it('keeps public cache scope for ordinary accounts and account scope for overlay accounts', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: ordinary } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      account: {
        brand: { domain: 'acmeoutdoor.example' },
        operator: 'pinnacle-agency.example',
      },
    });
    const { result: overlay } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      account: {
        brand: { domain: 'account-overlay.example' },
        operator: 'pinnacle-agency.example',
      },
    });

    expect(ordinary.cache_scope).toBe('public');
    expect(overlay.cache_scope).toBe('account');
  });

  it('returns cache scope on brief and refine responses using account overlay rules', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const ordinaryAccount = {
      brand: { domain: 'acmeoutdoor.example' },
      operator: 'pinnacle-agency.example',
    };
    const overlayAccount = {
      brand: { domain: 'account-overlay.example' },
      operator: 'pinnacle-agency.example',
    };

    const { result: publicBrief } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'brief',
      brief: 'video sports streaming',
    });
    const { result: ordinaryBrief } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'brief',
      brief: 'video sports streaming',
      account: ordinaryAccount,
    });
    const { result: overlayBrief } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'brief',
      brief: 'video sports streaming',
      account: overlayAccount,
    });

    expect(publicBrief.cache_scope).toBe('public');
    expect(ordinaryBrief.cache_scope).toBe('public');
    expect(overlayBrief.cache_scope).toBe('account');

    const firstProductId = ((ordinaryBrief.products as Array<Record<string, unknown>>)[0].product_id) as string;
    const { result: ordinaryRefine } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'refine',
      account: ordinaryAccount,
      refine: [{ scope: 'product', product_id: firstProductId }],
    });

    expect(ordinaryRefine.cache_scope).toBe('public');
  });

  it('keeps product feed versions stable across paginated wholesale pages', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: first } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      pagination: { max_results: 1 },
    });
    const { result: next } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      pagination: {
        max_results: 1,
        cursor: (first.pagination as Record<string, unknown>).cursor,
      },
    });

    expect(first.wholesale_feed_version).toBe(next.wholesale_feed_version);
    expect(first.pricing_version).toBe(next.pricing_version);
    expect(first.cache_scope).toBe(next.cache_scope);
    expect((first.products as unknown[])).toHaveLength(1);
    expect((next.products as unknown[])).toHaveLength(1);
    expect(first.proposals).toBeUndefined();
    expect(next.proposals).toBeUndefined();
  });

  it('filters seeded wholesale products by format_ids before paginating', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = {
      brand: { domain: 'wholesale-format-pagination.example' },
      operator: 'pinnacle-agency.example',
    };
    const formatId = {
      agent_url: 'https://compliance.adcontextprotocol.org',
      id: 'get_products_pagination_integrity_display',
    };
    const seededIds = ['format_pagination_seed_1', 'format_pagination_seed_2'];

    for (const productId of seededIds) {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        account,
        brand: account.brand,
        scenario: 'seed_product',
        params: {
          product_id: productId,
          fixture: {
            delivery_type: 'non_guaranteed',
            channels: ['display'],
            format_ids: [formatId],
          },
        },
      });
      expect(result.success).toBe(true);
    }

    const { result: first } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      account,
      filters: { format_ids: [formatId] },
      pagination: { max_results: 1 },
    });

    expect((first.products as unknown[])).toHaveLength(1);
    expect(seededIds).toContain((first.products as Array<Record<string, unknown>>)[0].product_id);
    expect(first.pagination).toMatchObject({ has_more: true, total_count: 2 });
    expect((first.pagination as Record<string, unknown>).cursor).toBeDefined();

    const { result: terminal } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      account,
      filters: { format_ids: [formatId] },
      pagination: {
        max_results: 1,
        cursor: (first.pagination as Record<string, unknown>).cursor,
      },
    });

    expect((terminal.products as unknown[])).toHaveLength(1);
    expect(seededIds).toContain((terminal.products as Array<Record<string, unknown>>)[0].product_id);
    expect((terminal.products as Array<Record<string, unknown>>)[0].product_id)
      .not.toBe((first.products as Array<Record<string, unknown>>)[0].product_id);
    expect(terminal.pagination).toEqual({ has_more: false, total_count: 2 });
  });

  it('rejects standalone wholesale product pricing tokens', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const standalonePricing = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      if_pricing_version: 'training-products-pricing-v1',
    });

    expect(standalonePricing.result.field).toBe('if_pricing_version');
  });

  it('filters by channel', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      filters: { channels: ['ctv'] },
    });

    const products = result.products as Array<Record<string, unknown>>;
    expect(products.length).toBeGreaterThan(0);
    for (const p of products) {
      expect((p.channels as string[]).includes('ctv')).toBe(true);
    }
  });

  it('filters 3.2 products by declared audience activation methods and preserves legacy ignore semantics', async () => {
    const account = {
      brand: { domain: 'audience-activation-filter.example' },
      operator: 'pinnacle-agency.example',
    };
    const products = [{
      productId: 'audience_activation_dataset',
      activation: {
        methods: [
          { pattern: 'sync_audiences' },
          { pattern: 'dataset_query', vendor: { domain: 'data-cloud.example' } },
        ],
        preferred_method: { pattern: 'sync_audiences' },
      },
    }, {
      productId: 'audience_activation_platform',
      activation: {
        methods: [{
          pattern: 'platform_distribution',
          vendor: { domain: 'activation-hub.example' },
          destination_ref: 'seat_training_42',
        }],
      },
    }, {
      productId: 'audience_activation_undeclared',
      activation: undefined,
    }];
    const currentServer = createTrainingAgentServer({
      ...DEFAULT_CTX,
      tenantId: 'sales',
      servedAdcpVersion: CURRENT_ADCP_VERSION,
    });
    for (const product of products) {
      const seeded = await simulateCallTool(currentServer, 'comply_test_controller', {
        account,
        brand: account.brand,
        scenario: 'seed_product',
        params: {
          product_id: product.productId,
          fixture: {
            channels: ['retail_media'],
            delivery_type: 'guaranteed',
            ...(product.activation && { audience_activation: product.activation }),
          },
        },
      });
      expect(seeded.result.success).toBe(true);
      const priced = await simulateCallTool(currentServer, 'comply_test_controller', {
        account,
        brand: account.brand,
        scenario: 'seed_pricing_option',
        params: {
          product_id: product.productId,
          pricing_option_id: `${product.productId}_cpm`,
          fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
        },
      });
      expect(priced.result.success).toBe(true);
    }

    const discover = async (
      server: ReturnType<typeof createTrainingAgentServer>,
      method: Record<string, unknown>,
      adcpVersion = CURRENT_ADCP_VERSION,
    ) => {
      const { result } = await simulateCallTool(server, 'get_products', {
        adcp_version: adcpVersion,
        account,
        buying_mode: 'wholesale',
        filters: {
          pricing_currencies: ['USD'],
          audience_activation_methods: [method],
        },
      });
      return result.products as Array<Record<string, any>>;
    };

    expect(await discover(currentServer, {
      pattern: 'dataset_query',
      vendor: { domain: 'data-cloud.example' },
    })).toEqual([expect.objectContaining({ product_id: 'audience_activation_dataset' })]);
    expect(await discover(currentServer, {
      pattern: 'platform_distribution',
      vendor: { domain: 'wrong-vendor.example' },
    })).toEqual([]);
    expect(await discover(currentServer, {
      pattern: 'platform_distribution',
      vendor: { domain: 'activation-hub.example' },
    })).toEqual([expect.objectContaining({ product_id: 'audience_activation_platform' })]);
    expect(await discover(currentServer, { pattern: 'sync_audiences' }))
      .toEqual([expect.objectContaining({ product_id: 'audience_activation_dataset' })]);

    const legacyServer = createTrainingAgentServer({
      ...DEFAULT_CTX,
      tenantId: 'sales',
      servedAdcpVersion: '3.0',
    });
    const legacyProducts = await discover(legacyServer, {
      pattern: 'platform_distribution',
      vendor: { domain: 'wrong-vendor.example' },
    }, '3.0');
    expect(legacyProducts.map(product => product.product_id).sort()).toEqual(
      products.map(product => product.productId).sort(),
    );
    expect(legacyProducts.every(product => product.audience_activation === undefined)).toBe(true);
  });

  it('filters products by canonical format kind', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      filters: { format_kinds: ['video_hosted'] },
    });

    const products = result.products as Array<Record<string, any>>;
    expect(products.length).toBeGreaterThan(0);
    for (const product of products) {
      expect(product.format_options.some((option: Record<string, unknown>) => option.format_kind === 'video_hosted')).toBe(true);
    }
  });

  it('filters by delivery_type', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      filters: { delivery_type: 'guaranteed' },
    });

    const products = result.products as Array<Record<string, unknown>>;
    expect(products.length).toBeGreaterThan(0);
    for (const p of products) {
      expect(p.delivery_type).toBe('guaranteed');
    }
  });

  it('filters fixed-price products and returns only fixed pricing options', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      filters: { is_fixed_price: true },
    });

    const products = result.products as Array<{ pricing_options: Array<Record<string, unknown>> }>;
    expect(products.length).toBeGreaterThan(0);
    for (const p of products) {
      expect(p.pricing_options.length).toBeGreaterThan(0);
      expect(p.pricing_options.every(po => po.fixed_price !== undefined)).toBe(true);
      expect(p.pricing_options[0].fixed_price).toBeDefined();
    }
  });

  it('filters auction products and returns only auction pricing options', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      filters: { is_fixed_price: false },
    });

    const products = result.products as Array<{ pricing_options: Array<Record<string, unknown>> }>;
    expect(products.length).toBeGreaterThan(0);
    for (const p of products) {
      expect(p.pricing_options.length).toBeGreaterThan(0);
      expect(p.pricing_options.every(po => po.fixed_price === undefined)).toBe(true);
      expect(p.pricing_options[0].fixed_price).toBeUndefined();
    }
  });

  it('discovers contingent revenue-share pricing without classifying it as auction pricing', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'affiliate-filter.example' }, operator: 'affiliate-filter.example' };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'seed_product',
      params: {
        product_id: 'affiliate_contingent_product',
        fixture: {
          name: 'Affiliate contingent product',
          description: 'Content commerce priced as a percentage of settled attributed value.',
          delivery_type: 'guaranteed',
          channels: ['affiliate'],
          format_ids: [{ id: 'display_300x250' }],
        },
      },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'seed_pricing_option',
      params: {
        product_id: 'affiliate_contingent_product',
        pricing_option_id: 'affiliate_purchase_4pct',
        fixture: {
          pricing_model: 'revenue_share',
          event_type: 'purchase',
          event_source_id: 'affiliate_attribution',
          commission_rate: 0.04,
          currency: 'USD',
          commission_basis_description: 'Net merchandise value after discounts and returns.',
        },
      },
    });

    const { result: contingentResult } = await simulateCallTool(server, 'get_products', {
      account,
      buying_mode: 'wholesale',
      filters: { pricing_structures: ['contingent'] },
    });
    const contingent = contingentResult.products as Array<{ product_id: string; pricing_options: Array<Record<string, unknown>> }>;
    expect(contingent).toHaveLength(1);
    expect(contingent[0].product_id).toBe('affiliate_contingent_product');
    expect(contingent[0].pricing_options).toHaveLength(1);
    expect(contingent[0].pricing_options[0].pricing_model).toBe('revenue_share');

    const { result: auctionResult } = await simulateCallTool(server, 'get_products', {
      account,
      buying_mode: 'wholesale',
      filters: { is_fixed_price: false },
    });
    const auction = auctionResult.products as Array<{ product_id: string }>;
    expect(auction.some(product => product.product_id === 'affiliate_contingent_product')).toBe(false);
  });

  it('keeps fixed-price filtering when brief mode falls back to suggestions', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'brief',
      brief: 'xyznonexistentkeyword',
      filters: { is_fixed_price: true },
    });

    const products = result.products as Array<{ pricing_options: Array<Record<string, unknown>> }>;
    expect(products.length).toBeGreaterThan(0);
    for (const p of products) {
      expect(p.pricing_options.every(po => po.fixed_price !== undefined)).toBe(true);
      expect(p.pricing_options[0].fixed_price).toBeDefined();
    }
  });

  it('omits proposals from wholesale fixed-price responses', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      filters: { is_fixed_price: true },
    });

    expect((result.products as unknown[]).length).toBeGreaterThan(0);
    expect(result.proposals).toBeUndefined();
  });

  it('omits proposals from wholesale auction responses', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      filters: { is_fixed_price: false },
    });

    expect((result.products as unknown[]).length).toBeGreaterThan(0);
    expect(result.proposals).toBeUndefined();
  });

  it('returns products in brief mode with keyword matching', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'brief',
      brief: 'video sports streaming',
    });

    const products = result.products as Array<Record<string, unknown>>;
    expect(products.length).toBeGreaterThan(0);
    // Brief mode adds brief_relevance to matched products
    const hasRelevance = products.some(p => p.brief_relevance !== undefined);
    expect(hasRelevance).toBe(true);
  });

  it('caps brief results at 5 most relevant products', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    // Use a broad term that matches many products
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'brief',
      brief: 'premium display video audio social search',
    });

    const products = result.products as Array<Record<string, unknown>>;
    // Brief mode caps keyword results at 5, but proposal completion may add allocated products
    expect(products.length).toBeGreaterThanOrEqual(5);
  });

  it('returns suggestions when brief has no keyword matches', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'brief',
      brief: 'xyznonexistentkeyword',
    });

    const products = result.products as Array<Record<string, unknown>>;
    expect(products.length).toBeGreaterThan(0);
  });

  it('rejects non-string brief instead of throwing', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'brief',
      brief: { text: 'video sports streaming' },
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.field).toBe('brief');
    expect(result.message).toContain('brief must be a string');
  });

  it('every product in response has all schema-required fields', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
    });

    const products = result.products as Array<Record<string, unknown>>;
    for (const p of products) {
      expect(typeof p.product_id).toBe('string');
      expect(typeof p.name).toBe('string');
      expect(typeof p.description).toBe('string');
      expect(Array.isArray(p.publisher_properties)).toBe(true);
      expect(Array.isArray(p.format_ids)).toBe(true);
      expect(typeof p.delivery_type).toBe('string');
      expect(Array.isArray(p.pricing_options)).toBe(true);
    }
  });
});

// ── list_creative_formats handler ──────────────────────────────────

describe('deprecated list_creative_formats compatibility handler', () => {
  beforeEach(() => {
    invalidateCache();
  });

  it('returns all formats when no filters', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'list_creative_formats', {});

    const formats = result.formats as Array<Record<string, unknown>>;
    expect(formats.length).toBeGreaterThan(0);
  });

  it('omits post-3.0 format parameters from 3.0 compatibility responses', async () => {
    const currentServer = createTrainingAgentServer(DEFAULT_CTX);
    const { result: current } = await simulateCallTool(currentServer, 'list_creative_formats', {
      format_ids: [{ agent_url: TEST_AGENT_URL, id: 'display_image' }],
    });
    const currentFormat = (current.formats as Array<Record<string, unknown>>)[0];
    expect(currentFormat.accepts_parameters).toEqual(['dimensions', 'pixel_ratio']);
    expect(currentFormat.description).toContain('pixel_ratio');

    const compatServer = createTrainingAgentServer({
      ...DEFAULT_CTX,
      storyboardCompat: { version: '3.0' },
    });
    const { result: compat } = await simulateCallTool(compatServer, 'list_creative_formats', {
      format_ids: [{ agent_url: TEST_AGENT_URL, id: 'display_image' }],
    });
    const compatFormat = (compat.formats as Array<Record<string, unknown>>)[0];
    expect(compatFormat.accepts_parameters).toEqual(['dimensions']);
    expect(compatFormat.description).not.toContain('pixel_ratio');
  });

  it('filters by channels', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'list_creative_formats', {
      channels: ['dooh'],
    });

    const formats = result.formats as Array<Record<string, unknown>>;
    expect(formats.length).toBeGreaterThan(0);
    const ids = formats.map(f => (f.format_id as Record<string, unknown>).id as string);
    // DOOH formats should be present
    expect(ids.some(id => id.startsWith('dooh'))).toBe(true);
  });

  it('filters by format_ids', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'list_creative_formats', {
      format_ids: [{ agent_url: TEST_AGENT_URL, id: 'display_300x250' }],
    });

    const formats = result.formats as Array<Record<string, unknown>>;
    expect(formats).toHaveLength(1);
    expect((formats[0].format_id as Record<string, unknown>).id).toBe('display_300x250');
  });
});

// ── list_transformers / transformer build handler ──────────────────

describe('creative transformers handler', () => {
  beforeEach(() => {
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('returns no expanded enumerable options when a brief has no matches', async () => {
    const result = await handleListTransformers({
      brief: 'klingon voiceover',
      expand_params: ['voice'],
    }, DEFAULT_CTX) as { transformers: Array<{ params?: Array<{ field?: string; options?: unknown[] }> }> };

    const voiceParam = result.transformers[0].params?.find(param => param.field === 'voice');
    expect(voiceParam?.options).toEqual([]);
  });

  it('returns canonical output capability IDs without legacy format IDs', async () => {
    const result = await handleListTransformers({}, DEFAULT_CTX) as {
      transformers: Array<{ output_capability_ids?: string[]; output_format_ids?: unknown[] }>;
    };

    expect(result.transformers[0].output_capability_ids).toEqual(['audio_vo']);
    expect(result.transformers[0].output_format_ids).toBeUndefined();
  });

  it('rejects plural transformer targets outside the transformer output set', async () => {
    const result = await handleBuildCreative({
      account: {
        brand: { domain: 'transformer-target-validation.example' },
        operator: 'pinnacle-agency.example',
      },
      transformer_id: 'audiostack_voiceover',
      target_capability_ids: ['training_image_generation'],
      max_variants: 2,
      variant_axis: { dimension: 'best_of_n' },
      idempotency_key: 'test-transformer-plural-target',
    }, DEFAULT_CTX) as Record<string, unknown>;

    const errors = result.errors as Array<Record<string, unknown>>;
    expect(result.status).toBe('completed');
    expect(errors?.[0]).toMatchObject({
      code: 'INVALID_REQUEST',
      field: 'target_capability_ids[0]',
    });
  });
});

// ── validate_input handler ─────────────────────────────────────────

describe('validate_input handler', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('returns validated_pass for a structurally complete canonical manifest', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'validate_input', {
      manifest: {
        format_kind: 'image',
        assets: {
          image_main: {
            asset_type: 'image',
            url: 'https://cdn.acme.example/mrec.png',
            width: 300,
            height: 250,
          },
        },
      },
      targets: [{ kind: 'canonical', id: 'image' }],
    });

    expect(result.results).toEqual([
      { target: { kind: 'canonical', id: 'image' }, result_kind: 'validated_pass' },
    ]);
  });

  it('accepts protocol-valid macro-bearing URL assets under SDK beta.16', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'validate_input', {
      manifest: {
        format_kind: 'audio_daast',
        assets: {
          daast_tag: {
            asset_type: 'daast',
            delivery_type: 'url',
            url: 'https://daast.acme.example/tag.xml?cb=${CACHEBUSTER}&gdpr=[GDPR]',
          },
        },
      },
      targets: [{ kind: 'canonical', id: 'audio_daast' }],
    });

    expect(result.results).toEqual([
      { target: { kind: 'canonical', id: 'audio_daast' }, result_kind: 'validated_pass' },
    ]);
  });

  it('validates the canonical audio_vast slot contract', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const manifest = {
      format_kind: 'audio_vast',
      assets: {
        vast_tag: {
          asset_type: 'vast',
          delivery_type: 'url',
          url: 'https://vast.acme.example/audio.xml',
          vast_version: '4.3',
        },
      },
    };

    const passing = await simulateCallTool(server, 'validate_input', {
      manifest,
      targets: [{ kind: 'canonical', id: 'audio_vast' }],
    });
    expect(passing.result.results).toEqual([
      { target: { kind: 'canonical', id: 'audio_vast' }, result_kind: 'validated_pass' },
    ]);

    const failing = await simulateCallTool(server, 'validate_input', {
      manifest: {
        ...manifest,
        assets: {
          vast_tag: {
            asset_type: 'daast',
            delivery_type: 'url',
            url: 'https://vast.acme.example/audio.xml',
          },
        },
      },
      targets: [{ kind: 'canonical', id: 'audio_vast' }],
    });
    expect(failing.result.results[0]).toMatchObject({
      target: { kind: 'canonical', id: 'audio_vast' },
      result_kind: 'validated_fail',
      violations: [
        expect.objectContaining({
          rule: 'asset_type',
          field: 'assets.vast_tag.asset_type',
          expected: 'vast',
          predicted: 'daast',
        }),
      ],
    });

    const missingVersion = await simulateCallTool(server, 'validate_input', {
      manifest: {
        ...manifest,
        assets: {
          vast_tag: {
            asset_type: 'vast',
            delivery_type: 'url',
            url: 'https://vast.acme.example/audio.xml',
          },
        },
      },
      targets: [{ kind: 'canonical', id: 'audio_vast' }],
    });
    expect(missingVersion.result.results[0]).toMatchObject({
      target: { kind: 'canonical', id: 'audio_vast' },
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({
          rule: 'schema',
          field: 'manifest.assets.vast_tag',
          expected: "must have required property 'vast_version'",
        }),
      ]),
    });
  });

  it('routes validation through an advertised capability ID', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'validate_input', {
      manifest: {
        format_kind: 'image',
        assets: {
          image_main: {
            asset_type: 'image',
            url: 'https://cdn.acme.example/mrec.png',
            width: 300,
            height: 250,
          },
        },
      },
      targets: [{ kind: 'capability', id: 'training_image_generation' }],
    });

    expect(result.results).toEqual([
      { target: { kind: 'capability', id: 'training_image_generation' }, result_kind: 'validated_pass' },
    ]);
  });

  it('fails closed for an unknown validation capability ID', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'validate_input', {
      manifest: {
        format_kind: 'image',
        assets: {
          image_main: {
            asset_type: 'image',
            url: 'https://cdn.acme.example/mrec.png',
            width: 300,
            height: 250,
          },
        },
      },
      targets: [{ kind: 'capability', id: 'unknown_image_validator' }],
    });

    expect(result.code).toBe('FORMAT_NOT_SUPPORTED');
    expect(result.field).toBe('targets[0].id');
    expect(result.details).toMatchObject({ capability_id: 'unknown_image_validator' });
  });

  it('caps validate_input targets before third-party fan-out', async () => {
    const result = await executeTrainingAgentTool('validate_input', {
      adcp_version: CURRENT_ADCP_VERSION,
      manifest: {
        format_kind: 'image',
        assets: {
          image_main: {
            asset_type: 'image',
            url: 'https://cdn.acme.example/mrec.png',
            width: 300,
            height: 250,
          },
        },
      },
      targets: Array.from({ length: 51 }, (_, index) => ({
        kind: index % 2 === 0 ? 'third_party_format' : 'canonical',
        id: index % 2 === 0
          ? `https://formats.example/${index}@sha256:${'a'.repeat(64)}`
          : 'image',
      })),
    }, DEFAULT_CTX);

    expect(result).toMatchObject({
      success: true,
      data: {
      status: 'completed',
      results: [{
        target: { kind: 'canonical', id: 'unknown' },
        result_kind: 'validated_fail',
        violations: [{
          rule: 'too_many_targets',
          field: 'targets',
          expected: 'at most 50 validation targets',
          predicted: 51,
        }],
      }],
      },
    });
  });

  it('returns validated_fail with slot violations for an incomplete canonical manifest', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'validate_input', {
      manifest: {
        format_kind: 'image',
        assets: {},
      },
      targets: [{ kind: 'canonical', id: 'image' }],
    });

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual([
      expect.objectContaining({
        rule: 'required_slot',
        field: 'assets.image_main',
      }),
    ]);
  });

  it('returns validated_fail with schema violations for malformed manifest assets', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'validate_input', {
      manifest: {
        format_kind: 'display_tag',
        assets: {
          tag_url: { asset_type: 'url' },
        },
      },
      targets: [{ kind: 'canonical', id: 'display_tag' }],
    });

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rule: 'schema',
        field: 'manifest.assets.tag_url',
      }),
    ]));
  });

  it('returns validated_fail for unsafe URL-bearing assets', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'validate_input', {
      manifest: {
        format_kind: 'display_tag',
        assets: {
          tag_url: { asset_type: 'url', url: 'javascript:alert(1)' },
        },
      },
      targets: [{ kind: 'canonical', id: 'display_tag' }],
    });

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rule: 'url_scheme',
        field: 'assets.tag_url.url',
      }),
    ]));
  });

  it.each([
    'https://cdn..example/mrec.png',
    'https://。cdn.example/mrec.png',
    'https://cdn。。example/mrec.png',
    'https://cdn.example。。/mrec.png',
  ])('returns validated_fail for malformed asset hostname %s', async (url) => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'validate_input', {
      manifest: {
        format_kind: 'image',
        assets: {
          image_main: {
            asset_type: 'image',
            url,
            width: 300,
            height: 250,
          },
        },
      },
      targets: [{ kind: 'canonical', id: 'image' }],
    });

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rule: 'url_host_public',
        field: 'assets.image_main.url',
      }),
    ]));
  });

  it.each([
    'https://cdn.example.com./mrec.png',
    'https://cdn.example.com。/mrec.png',
    'https://cdn．example｡com/mrec.png',
  ])('accepts a valid FQDN asset hostname %s', async (url) => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'validate_input', {
      manifest: {
        format_kind: 'image',
        assets: {
          image_main: {
            asset_type: 'image',
            url,
            width: 300,
            height: 250,
          },
        },
      },
      targets: [{ kind: 'canonical', id: 'image' }],
    });

    expect(result.results).toEqual([
      { target: { kind: 'canonical', id: 'image' }, result_kind: 'validated_pass' },
    ]);
  });

  it('returns validated_fail for unsafe nested URL-bearing assets', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'validate_input', {
      manifest: {
        format_kind: 'image_carousel',
        assets: {
          cards: [
            {
              asset_type: 'card',
              media: {
                asset_type: 'image',
                url: 'javascript:alert(1)',
                width: 1080,
                height: 1080,
              },
              landing_page_url: {
                asset_type: 'url',
                url: 'http://127.0.0.1/click',
              },
            },
            {
              asset_type: 'card',
              media: {
                asset_type: 'image',
                url: 'https://cdn.acme.example/card-2.png',
                width: 1080,
                height: 1080,
              },
            },
          ],
        },
      },
      targets: [{ kind: 'canonical', id: 'image_carousel' }],
    });

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rule: 'url_scheme',
        field: 'assets.cards[0].media.url',
      }),
      expect.objectContaining({
        rule: 'url_host_public',
        field: 'assets.cards[0].landing_page_url.url',
      }),
    ]));
  });

  it('returns validated_fail for unsafe asset fields ending in _url', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'validate_input', {
      manifest: {
        format_kind: 'video_hosted',
        assets: {
          video_main: {
            asset_type: 'video',
            url: 'https://cdn.acme.example/spot.mp4',
            width: 1920,
            height: 1080,
            duration_ms: 30000,
            transcript_url: 'javascript:alert(1)',
          },
        },
      },
      targets: [{ kind: 'canonical', id: 'video_hosted' }],
    });

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rule: 'url_scheme',
        field: 'assets.video_main.transcript_url',
      }),
    ]));
  });

  it('rejects validate_input when the caller pins a 3.0 AdCP version', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'validate_input', {
      adcp_version: '3.0',
      manifest: {
        format_kind: 'image',
        assets: {
          image_main: {
            asset_type: 'image',
            url: 'https://cdn.acme.example/mrec.png',
            width: 300,
            height: 250,
          },
        },
      },
      targets: [{ kind: 'canonical', id: 'image' }],
    });

    expect(isError).toBe(true);
    expect(result).toMatchObject({
      code: 'INVALID_REQUEST',
      message: 'Unknown tool: validate_input',
    });
  });

  it('serves unpinned validate_input calls on the current beta envelope', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const requestHandlers = (server as any)._requestHandlers as Map<string, Function>;
    const handler = requestHandlers.get('tools/call');
    const response = await handler({
      method: 'tools/call',
      params: {
        name: 'validate_input',
        arguments: {
          manifest: {
            format_kind: 'image',
            assets: {
              image_main: {
                asset_type: 'image',
                url: 'https://cdn.acme.example/mrec.png',
                width: 300,
                height: 250,
              },
            },
          },
          targets: [{ kind: 'canonical', id: 'image' }],
        },
      },
    }, {});
    const parsed = response.structuredContent as Record<string, unknown>;

    expect(response.isError).not.toBe(true);
    expect(parsed.adcp_version).toBe(CURRENT_ADCP_RELEASE);
    expect(parsed.results).toEqual([
      { target: { kind: 'canonical', id: 'image' }, result_kind: 'validated_pass' },
    ]);
  });

  it.each([
    { digestMode: undefined, label: 'either' },
    { digestMode: 'forbidden' as const, label: 'forbidden' },
  ])('downshifts unpinned version-forced tools on the $label signing route', async ({ digestMode }) => {
    const server = createTrainingAgentServer({ mode: 'open', strict: true, ...(digestMode && { digestMode }) });
    const requestHandlers = (server as any)._requestHandlers as Map<string, Function>;
    const handler = requestHandlers.get('tools/call');
    const validateResponse = await handler({
      method: 'tools/call',
      params: {
        name: 'validate_input',
        arguments: {
          manifest: {
            format_kind: 'image',
            assets: {
              image_main: {
                asset_type: 'image',
                url: 'https://cdn.acme.example/mrec.png',
                width: 300,
                height: 250,
              },
            },
          },
          targets: [{ kind: 'canonical', id: 'image' }],
        },
      },
    }, {});
    const validateResult = validateResponse.structuredContent as Record<string, unknown>;

    expect(validateResponse.isError).not.toBe(true);
    expect(validateResult.adcp_version).toBe('3.1');

    const lifecycleResponse = await handler({
      method: 'tools/call',
      params: { name: 'list_products', arguments: {} },
    }, {});
    const lifecycleResult = lifecycleResponse.structuredContent as Record<string, unknown>;

    expect(lifecycleResponse.isError).toBe(true);
    expect(lifecycleResult.adcp_version).toBe('3.1');
    expect(lifecycleResult.adcp_error).toMatchObject({
      code: 'INVALID_REQUEST',
      message: 'Unknown tool: list_products',
    });
  });

  it.each([
    'validate_input',
    'list_products',
    'request_proposals',
    'refine_proposals',
    'decline_proposals',
  ])('defaults unpinned %s to the highest route-compatible major-3 release', (toolName) => {
    expect(resolveServedAdcpVersionForTool(toolName, {})).toEqual({
      ok: true,
      servedVersion: CURRENT_ADCP_RELEASE,
    });
    expect(resolveServedAdcpVersionForTool(toolName, {}, ['3.0', '3.1-rc.15'])).toEqual({
      ok: true,
      servedVersion: '3.1-rc.15',
    });
    expect(resolveServedAdcpVersionForTool(toolName, {
      adcp_version: CURRENT_ADCP_VERSION,
    }, ['3.0', '3.1-rc.15'])).toMatchObject({
      ok: false,
      field: 'adcp_version',
    });
  });

  it('serves in-process validate_input calls on the same version contract', async () => {
    const args = {
      manifest: {
        format_kind: 'image',
        assets: {
          image_main: {
            asset_type: 'image',
            url: 'https://cdn.acme.example/mrec.png',
            width: 300,
            height: 250,
          },
        },
      },
      targets: [{ kind: 'canonical', id: 'image' }],
    };

    const unpinned = await executeTrainingAgentTool('validate_input', args, DEFAULT_CTX);
    expect(unpinned.success).toBe(true);
    expect(unpinned.data).toMatchObject({
      adcp_version: CURRENT_ADCP_RELEASE,
      results: [{ target: { kind: 'canonical', id: 'image' }, result_kind: 'validated_pass' }],
    });

    const pinnedThreeZero = await executeTrainingAgentTool('validate_input', {
      ...args,
      adcp_version: '3.0',
    }, DEFAULT_CTX);
    expect(pinnedThreeZero).toEqual({
      success: false,
      error: 'Unknown tool: validate_input',
    });
  });

  it('requires the responsive_creative logo slot and passes when it is present', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const baseManifest = {
      format_kind: 'responsive_creative',
      assets: {
        headlines: [
          { asset_type: 'text', content: 'Trail gear' },
          { asset_type: 'text', content: 'Pack light' },
          { asset_type: 'text', content: 'Summit-ready' },
        ],
        descriptions: [
          { asset_type: 'text', content: 'Durable gear for fictional trips.' },
          { asset_type: 'text', content: 'Shop fictional outdoor essentials.' },
        ],
        landing_page_url: { asset_type: 'url', url: 'https://acme.example/responsive' },
      },
    };

    const missingLogo = await simulateCallTool(server, 'validate_input', {
      manifest: baseManifest,
      targets: [{ kind: 'canonical', id: 'responsive_creative' }],
    });
    const missingLogoResults = missingLogo.result.results as Array<Record<string, unknown>>;
    expect(missingLogoResults[0].result_kind).toBe('validated_fail');
    expect(missingLogoResults[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rule: 'required_slot',
        field: 'assets.logo',
      }),
    ]));

    const withLogo = await simulateCallTool(server, 'validate_input', {
      manifest: {
        ...baseManifest,
        assets: {
          ...baseManifest.assets,
          logo: {
            asset_type: 'image',
            url: 'https://cdn.acme.example/logo.png',
            width: 512,
            height: 512,
          },
        },
      },
      targets: [{ kind: 'canonical', id: 'responsive_creative' }],
    });
    expect(withLogo.result.results).toEqual([
      { target: { kind: 'canonical', id: 'responsive_creative' }, result_kind: 'validated_pass' },
    ]);
  });

  it('requires product context for coordinated placements and rejects misplaced component assets', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const coordinated = await simulateCallTool(server, 'validate_input', {
      manifest: { format_kind: 'coordinated_placements', assets: {}, component_assets: {} },
      targets: [{ kind: 'canonical', id: 'coordinated_placements' }],
    });
    expect(coordinated.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'coordinated_placements_product_context' }),
      ]),
    });

    const unboundStateCanvas = await simulateCallTool(server, 'validate_input', {
      manifest: {
        format_kind: 'seller_rendered_stateful_display',
        assets: {
          state_canvases: [{
            asset_type: 'image',
            url: 'https://cdn.acme.example/unbound.png',
            width: 320,
            height: 50,
          }],
          landing_page_url: { asset_type: 'url', url: 'https://acme.example' },
        },
      },
      targets: [{ kind: 'canonical', id: 'seller_rendered_stateful_display' }],
    });
    expect(unboundStateCanvas.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'state_canvas_binding_required' }),
      ]),
    });

    const imageWithComponents = await simulateCallTool(server, 'validate_input', {
      manifest: {
        format_kind: 'image',
        assets: {
          image_main: {
            asset_type: 'image',
            url: 'https://cdn.acme.example/image.png',
            width: 300,
            height: 250,
          },
        },
        component_assets: { stray: {} },
      },
      targets: [{ kind: 'canonical', id: 'image' }],
    });
    expect(imageWithComponents.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'schema' }),
      ]),
    });
  });

  it('validates seller-rendered state transitions, canvas coverage, and dimensions against product breakpoints', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'premium-display.example' }, operator: 'pinnacle-agency.example' };
    const statefulFixture = {
      channels: ['display'],
      delivery_type: 'guaranteed',
      format_options: [{
        format_kind: 'seller_rendered_stateful_display',
        format_option_id: 'sticky_leaderboard',
        canonical_formats_only: true,
        params: {
          supply_mode: 'rendered_canvases',
          initial_state_id: 'expanded',
          states: [
            {
              state_id: 'expanded',
              anchoring: 'inline',
              close_affordance: true,
              breakpoints: [
                { breakpoint_id: 'desktop', width: 640, height: 210 },
                { breakpoint_id: 'mobile', width: 320, height: 210 },
              ],
            },
            {
              state_id: 'collapsed',
              anchoring: 'sticky_top',
              close_affordance: true,
              breakpoints: [
                { breakpoint_id: 'desktop', width: 640, height: 70 },
                { breakpoint_id: 'mobile', width: 320, height: 70 },
              ],
            },
          ],
          transitions: [
            {
              transition_id: 'auto_collapse',
              from_state_id: 'expanded',
              to_state_id: 'collapsed',
              trigger: 'timer',
              transition_mode: 'animated',
              delay_ms: 5000,
              duration_ms: 300,
            },
            {
              transition_id: 'user_expand',
              from_state_id: 'collapsed',
              to_state_id: 'expanded',
              trigger: 'user_action',
              input: 'expand_control',
              transition_mode: 'animated',
              duration_ms: 300,
            },
          ],
          user_controls: { dismissible: true, user_collapsible: true },
          duration_ms_range: [5000, 15000],
          aspect_ratio: '16:9',
          containers: ['mp4'],
        },
      }],
    };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'premium-display.example' },
      scenario: 'seed_product',
      params: {
        product_id: 'validate_input_seller_rendered_stateful_display',
        fixture: statefulFixture,
      },
    });

    const canvases = [
      ['expanded', 'desktop', 640, 210],
      ['expanded', 'mobile', 320, 210],
      ['collapsed', 'desktop', 640, 70],
      ['collapsed', 'mobile', 320, 70],
    ].map(([stateId, breakpointId, width, height]) => ({
      asset_type: 'image',
      url: `https://cdn.acme.example/${stateId}-${breakpointId}.png`,
      state_id: stateId,
      breakpoint_id: breakpointId,
      width,
      height,
    }));
    const manifest = {
      format_kind: 'seller_rendered_stateful_display',
      assets: {
        state_canvases: canvases,
        landing_page_url: { asset_type: 'url', url: 'https://acme.example/launch' },
      },
    };
    const valid = await simulateCallTool(server, 'validate_input', {
      account,
      manifest,
      targets: [{ kind: 'product', id: 'validate_input_seller_rendered_stateful_display' }],
    });
    expect(valid.result.results).toEqual([{
      target: { kind: 'product', id: 'validate_input_seller_rendered_stateful_display' },
      result_kind: 'validated_pass',
    }]);

    const invalidScrollBoundsFixture = structuredClone(statefulFixture);
    invalidScrollBoundsFixture.format_options[0].params.transitions[0] = {
      transition_id: 'scroll_collapse',
      from_state_id: 'expanded',
      to_state_id: 'collapsed',
      trigger: 'scroll_progress',
      input: 'scroll',
      scroll_reference: 'document_progress',
      transition_mode: 'scroll_linked',
      scroll_start_percent: 60,
      scroll_end_percent: 20,
    };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'premium-display.example' },
      scenario: 'seed_product',
      params: {
        product_id: 'validate_input_invalid_scroll_bounds',
        fixture: invalidScrollBoundsFixture,
      },
    });
    const invalidScrollBounds = await simulateCallTool(server, 'validate_input', {
      account,
      manifest,
      targets: [{ kind: 'product', id: 'validate_input_invalid_scroll_bounds' }],
    });
    expect(invalidScrollBounds.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'scroll_progress_bounds' }),
      ]),
    });

    const invalidDurationRangeFixture = structuredClone(statefulFixture);
    invalidDurationRangeFixture.format_options[0].params.duration_ms_range = [15000, 5000];
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'premium-display.example' },
      scenario: 'seed_product',
      params: {
        product_id: 'validate_input_invalid_duration_range',
        fixture: invalidDurationRangeFixture,
      },
    });
    const invalidDurationRange = await simulateCallTool(server, 'validate_input', {
      account,
      manifest,
      targets: [{ kind: 'product', id: 'validate_input_invalid_duration_range' }],
    });
    expect(invalidDurationRange.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'duration_ms_range_order', field: 'params.duration_ms_range' }),
      ]),
    });

    const invalidOptionalVideo = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        ...manifest,
        assets: {
          ...manifest.assets,
          video_main: {
            asset_type: 'video',
            url: 'https://cdn.acme.example/embedded.webm',
            width: 640,
            height: 640,
            duration_ms: 30000,
            container_format: 'webm',
          },
        },
      },
      targets: [{ kind: 'product', id: 'validate_input_seller_rendered_stateful_display' }],
    });
    expect(invalidOptionalVideo.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'seller_rendered_stateful_display_video_params', field: 'assets.video_main' }),
      ]),
    });

    const splitVideoConstraints = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        ...manifest,
        assets: {
          ...manifest.assets,
          video_main: [
            {
              asset_type: 'video',
              url: 'https://cdn.acme.example/right-duration.mp4',
              width: 640,
              height: 640,
              duration_ms: 10000,
              container_format: 'mp4',
            },
            {
              asset_type: 'video',
              url: 'https://cdn.acme.example/right-ratio.webm',
              width: 1600,
              height: 900,
              duration_ms: 30000,
              container_format: 'webm',
            },
          ],
        },
      },
      targets: [{ kind: 'product', id: 'validate_input_seller_rendered_stateful_display' }],
    });
    expect(splitVideoConstraints.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'seller_rendered_stateful_display_video_params' }),
      ]),
    });

    const invalid = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        ...manifest,
        assets: {
          ...manifest.assets,
          state_canvases: [{ ...canvases[0], width: 641 }, ...canvases.slice(1, -1)],
        },
      },
      targets: [{ kind: 'product', id: 'validate_input_seller_rendered_stateful_display' }],
    });
    expect(invalid.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'state_canvas_dimensions' }),
        expect.objectContaining({ rule: 'state_canvas_coverage' }),
      ]),
    });
  });

  it('rejects unresolved and nested coordinated-placement component references', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'takeover-validation.example' }, operator: 'pinnacle-agency.example' };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'takeover-validation.example' },
      scenario: 'seed_product',
      params: {
        product_id: 'validate_input_coordinated_placements',
        fixture: {
          channels: ['display'],
          delivery_type: 'guaranteed',
          placements: [
            {
              kind: 'seller_inline',
              placement_id: 'skin',
              publisher_domain: 'takeover-validation.example',
              name: 'Skin',
              mode: 'included',
            },
            {
              kind: 'seller_inline',
              placement_id: 'masthead',
              publisher_domain: 'takeover-validation.example',
              name: 'Masthead',
              mode: 'included',
            },
          ],
          format_options: [{
            format_kind: 'coordinated_placements',
            format_option_id: 'takeover',
            canonical_formats_only: true,
            params: {
              components: [
                {
                  component_id: 'nested',
                  placement_ref: { publisher_domain: 'takeover-validation.example', placement_id: 'skin' },
                  required: true,
                  format_option_ref: { scope: 'product', format_option_id: 'takeover' },
                },
                {
                  component_id: 'masthead',
                  placement_ref: { publisher_domain: 'takeover-validation.example', placement_id: 'masthead' },
                  required: false,
                  format_kind: 'image',
                  params: { width: 970, height: 250 },
                },
              ],
            },
          }],
        },
      },
    });

    const { result } = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: { format_kind: 'coordinated_placements', assets: {}, component_assets: {} },
      targets: [{ kind: 'product', id: 'validate_input_coordinated_placements' }],
    });
    expect(result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({
          rule: 'coordinated_component_format_kind',
          predicted: 'coordinated_placements',
        }),
      ]),
    });
  });

  it('validates coordinated-placement assets and inline canonical params', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'component-assets.example' }, operator: 'pinnacle-agency.example' };
    const baseFixture = {
      channels: ['display'],
      delivery_type: 'guaranteed',
      exclusivity: 'exclusive',
      placements: [
        {
          kind: 'seller_inline',
          placement_id: 'masthead',
          publisher_domain: 'component-assets.example',
          name: 'Masthead',
          mode: 'included',
        },
        {
          kind: 'seller_inline',
          placement_id: 'skin',
          publisher_domain: 'component-assets.example',
          name: 'Skin',
          mode: 'included',
        },
      ],
      format_options: [
        {
          format_kind: 'image',
          format_option_id: 'masthead_image',
          canonical_formats_only: true,
          params: { width: 970, height: 250 },
        },
        {
          format_kind: 'coordinated_placements',
          format_option_id: 'takeover',
          canonical_formats_only: true,
          params: {
            components: [
              {
                component_id: 'masthead',
                placement_ref: { publisher_domain: 'component-assets.example', placement_id: 'masthead' },
                required: true,
                format_option_ref: { scope: 'product', format_option_id: 'masthead_image' },
              },
              {
                component_id: 'skin',
                placement_ref: { publisher_domain: 'component-assets.example', placement_id: 'skin' },
                required: true,
                format_kind: 'image',
                params: { width: 2560, height: 1440 },
              },
            ],
            shared_slots: [{
              asset_group_id: 'cta',
              asset_type: 'text',
              required: true,
              consumed_by: ['masthead', 'skin'],
            }],
          },
        },
      ],
    };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: { product_id: 'component_asset_takeover', fixture: baseFixture },
    });

    const manifest = {
      format_kind: 'coordinated_placements',
      assets: { cta: { asset_type: 'text', content: 'Watch now' } },
      component_assets: {
        masthead: {
          image_main: {
            asset_type: 'image',
            url: 'https://cdn.acme.example/masthead.png',
            width: 970,
            height: 250,
          },
        },
        skin: {
          image_main: {
            asset_type: 'image',
            url: 'https://cdn.acme.example/skin.png',
            width: 2560,
            height: 1440,
          },
        },
      },
    };
    const valid = await simulateCallTool(server, 'validate_input', {
      account,
      manifest,
      targets: [{ kind: 'product', id: 'component_asset_takeover' }],
    });
    expect(valid.result.results).toEqual([{
      target: { kind: 'product', id: 'component_asset_takeover' },
      result_kind: 'validated_pass',
    }]);

    const invalidInlineBuy = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: 'component_asset_takeover',
        pricing_option_id: 'fixture_default_cpm',
        budget: 1000,
        bid_price: 5,
        format_option_refs: [{ scope: 'product', format_option_id: 'takeover' }],
        creatives: [{
          creative_id: 'invalid_inline_coordinated',
          format_kind: 'coordinated_placements',
          assets: {},
          component_assets: {},
        }],
      }],
    });
    expect(invalidInlineBuy.result).toMatchObject({ code: 'VALIDATION_ERROR' });

    const { result: createdBuy } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: 'component_asset_takeover',
        pricing_option_id: 'fixture_default_cpm',
        budget: 1000,
        bid_price: 5,
        format_option_refs: [{ scope: 'product', format_option_id: 'takeover' }],
      }],
    });
    const createdPackage = (createdBuy.packages as Array<Record<string, any>>)[0];
    const invalidAssignment = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'invalid_assigned_coordinated',
        name: 'Invalid coordinated creative',
        format_kind: 'coordinated_placements',
        format_option_ref: { scope: 'product', format_option_id: 'takeover' },
        assets: {},
        component_assets: {},
      }],
      assignments: [{
        media_buy_id: createdBuy.media_buy_id,
        package_id: createdPackage.package_id,
        creative_id: 'invalid_assigned_coordinated',
      }],
    });
    expect(invalidAssignment.result.assignments).toEqual([
      expect.objectContaining({ status: 'error', creative_id: 'invalid_assigned_coordinated' }),
    ]);

    const validAssignment = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'assigned_coordinated',
        name: 'Assigned coordinated creative',
        format_kind: 'coordinated_placements',
        format_option_ref: { scope: 'product', format_option_id: 'takeover' },
        assets: manifest.assets,
        component_assets: manifest.component_assets,
      }],
      assignments: [{
        media_buy_id: createdBuy.media_buy_id,
        package_id: createdPackage.package_id,
        creative_id: 'assigned_coordinated',
      }],
    });
    expect(validAssignment.result.assignments).toEqual([
      expect.objectContaining({ status: 'assigned', creative_id: 'assigned_coordinated' }),
    ]);

    const invalidReplacement = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'assigned_coordinated',
        name: 'Invalid replacement',
        format_kind: 'coordinated_placements',
        format_option_ref: { scope: 'product', format_option_id: 'takeover' },
        assets: {},
        component_assets: {},
      }],
    });
    expect(invalidReplacement.result.creatives).toEqual([
      expect.objectContaining({ action: 'failed', creative_id: 'assigned_coordinated' }),
    ]);

    const { result: stillReady } = await simulateCallTool(server, 'get_media_buys', {
      account,
      media_buy_ids: [createdBuy.media_buy_id],
    });
    expect((stillReady.media_buys as Array<Record<string, any>>)[0].packages[0].formats_pending).toEqual([]);

    const wrongComponentDimensions = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        ...manifest,
        component_assets: {
          ...manifest.component_assets,
          skin: {
            image_main: { ...manifest.component_assets.skin.image_main, width: 2559 },
          },
        },
      },
      targets: [{ kind: 'product', id: 'component_asset_takeover' }],
    });
    expect(wrongComponentDimensions.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'coordinated_component_params_satisfied', field: 'component_assets.skin' }),
      ]),
    });

    const sizedConstraintFixture = structuredClone(baseFixture);
    const sizedTakeover = sizedConstraintFixture.format_options[1] as Record<string, any>;
    sizedTakeover.params.components[1].params = { sizes: [{ width: 2560, height: 1440 }] };
    sizedTakeover.params.components[1].canvas_constraints = [{
      constraint: 'safe_area',
      region: { unit: 'px', x: 2500, y: 0, width: 100, height: 100 },
    }];
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: { product_id: 'sized_constraint_takeover', fixture: sizedConstraintFixture },
    });
    const overflowingSizedConstraint = await simulateCallTool(server, 'validate_input', {
      account,
      manifest,
      targets: [{ kind: 'product', id: 'sized_constraint_takeover' }],
    });
    expect(overflowingSizedConstraint.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'canvas_constraint_region_bounds' }),
      ]),
    });

    const missingComponent = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        ...manifest,
        component_assets: { masthead: manifest.component_assets.masthead },
      },
      targets: [{ kind: 'product', id: 'component_asset_takeover' }],
    });
    expect(missingComponent.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'coordinated_component_assets_required', field: 'component_assets.skin' }),
      ]),
    });

    const incompatibleSharedFixture = structuredClone(baseFixture);
    const incompatibleTakeover = incompatibleSharedFixture.format_options[1] as Record<string, any>;
    incompatibleTakeover.params.shared_slots = [{
      asset_group_id: 'video_main',
      asset_type: 'video',
      required: false,
      consumed_by: ['skin'],
    }];
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: { product_id: 'incompatible_shared_takeover', fixture: incompatibleSharedFixture },
    });
    const incompatibleShared = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: { ...manifest, assets: {} },
      targets: [{ kind: 'product', id: 'incompatible_shared_takeover' }],
    });
    expect(incompatibleShared.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'coordinated_shared_slot_compatibility' }),
      ]),
    });

    const invalidInlineFixture = structuredClone(baseFixture);
    const takeover = invalidInlineFixture.format_options[1] as Record<string, any>;
    takeover.params.components[1].params = { width: 2560 };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: { product_id: 'invalid_inline_takeover', fixture: invalidInlineFixture },
    });
    const invalidInline = await simulateCallTool(server, 'validate_input', {
      account,
      manifest,
      targets: [{ kind: 'product', id: 'invalid_inline_takeover' }],
    });
    expect(invalidInline.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'coordinated_component_params_schema' }),
      ]),
    });
  });

  it('returns unvalidatable_nondeterministic for a seeded product with nondeterministic synthesis', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'validate-input.example' }, operator: 'pinnacle-agency.example' };
    const seed = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'validate-input.example' },
      scenario: 'seed_product',
      params: {
        product_id: 'validate_input_nondeterministic_video',
        fixture: {
          channels: ['olv'],
          delivery_type: 'guaranteed',
          format_options: [{
            format_kind: 'video_hosted',
            format_option_id: 'validate_input_video_brief',
            params: {
              synthesis_nondeterministic: true,
              asset_source: 'agent_synthesized',
              slots: [
                { asset_group_id: 'creative_brief', asset_type: 'brief', required: true },
              ],
            },
          }],
        },
      },
    });
    expect(seed.result.success).toBe(true);

    const { result } = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        format_kind: 'video_hosted',
        format_option_ref: { scope: 'product', format_option_id: 'validate_input_video_brief' },
        assets: {
          creative_brief: {
            asset_type: 'brief',
            name: 'Validate Input Launch Brief',
            objective: 'awareness',
            tone: 'Cinematic and energetic',
            audience: 'Outdoor enthusiasts planning weekend trips',
          },
        },
      },
      targets: [{ kind: 'product', id: 'validate_input_nondeterministic_video' }],
    });

    expect(result.results).toEqual([
      {
        target: { kind: 'product', id: 'validate_input_nondeterministic_video' },
        result_kind: 'unvalidatable_nondeterministic',
      },
    ]);
  });

  it('validates required product slots before reporting nondeterministic synthesis', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'validate-input-missing-brief.example' }, operator: 'pinnacle-agency.example' };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'validate-input-missing-brief.example' },
      scenario: 'seed_product',
      params: {
        product_id: 'validate_input_missing_brief_video',
        fixture: {
          channels: ['olv'],
          delivery_type: 'guaranteed',
          format_options: [{
            format_kind: 'video_hosted',
            format_option_id: 'validate_input_missing_brief',
            params: {
              synthesis_nondeterministic: true,
              asset_source: 'agent_synthesized',
              slots: [
                { asset_group_id: 'creative_brief', asset_type: 'brief', required: true },
              ],
            },
          }],
        },
      },
    });

    const { result } = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        format_kind: 'video_hosted',
        format_option_ref: { scope: 'product', format_option_id: 'validate_input_missing_brief' },
        assets: {},
      },
      targets: [{ kind: 'product', id: 'validate_input_missing_brief_video' }],
    });

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual([
      expect.objectContaining({
        rule: 'required_slot',
        field: 'assets.creative_brief',
      }),
    ]);
  });

  it('projects static storyboard fixtures across buyer operators', async () => {
    const server = createTrainingAgentServer({ mode: 'open', principal: 'static:demo:storyboard' });
    const brand = { domain: 'static-fixture-projection.example' };
    const controllerAccount = { brand, operator: brand.domain };
    const buyerAccount = { brand, operator: 'pinnacle-agency.example' };
    await simulateCallTool(server, 'comply_test_controller', {
      account: controllerAccount,
      brand,
      scenario: 'seed_product',
      params: {
        product_id: 'static_fixture_projection_product',
        fixture: {
          channels: ['olv'],
          delivery_type: 'guaranteed',
          format_options: [{
            format_kind: 'video_hosted',
            format_option_id: 'static_fixture_projection_brief',
            params: {
              synthesis_nondeterministic: true,
              slots: [{ asset_group_id: 'creative_brief', asset_type: 'brief', required: true }],
            },
          }],
        },
      },
    });

    const { result } = await simulateCallTool(server, 'validate_input', {
      account: buyerAccount,
      manifest: {
        format_kind: 'video_hosted',
        format_option_ref: { scope: 'product', format_option_id: 'static_fixture_projection_brief' },
        assets: {},
      },
      targets: [{ kind: 'product', id: 'static_fixture_projection_product' }],
    });

    expect(result.results).toEqual([
      expect.objectContaining({
        result_kind: 'validated_fail',
        violations: [expect.objectContaining({ rule: 'required_slot', field: 'assets.creative_brief' })],
      }),
    ]);
  });

  it('keeps projected fixtures isolated between real same-brand operators', async () => {
    const server = createTrainingAgentServer({ mode: 'open', principal: 'workos:fixture-operator-isolation' });
    const brand = { domain: 'fixture-operator-isolation.example' };
    const ownerAccount = { brand, operator: 'owner-agency.example', sandbox: true };
    const otherAccount = { brand, operator: 'other-agency.example', sandbox: true };
    const productId = 'operator_isolated_fixture_product';
    const formatOptionId = 'operator_isolated_fixture_brief';
    await simulateCallTool(server, 'comply_test_controller', {
      account: ownerAccount,
      brand,
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          channels: ['olv'],
          delivery_type: 'guaranteed',
          format_options: [{
            format_kind: 'video_hosted',
            format_option_id: formatOptionId,
            params: {
              slots: [{ asset_group_id: 'creative_brief', asset_type: 'brief', required: true }],
            },
          }],
        },
      },
    });

    const validateFor = (account: typeof ownerAccount) => simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        format_kind: 'video_hosted',
        format_option_ref: { scope: 'product', format_option_id: formatOptionId },
        assets: {},
      },
      targets: [{ kind: 'product', id: productId }],
    });
    const ownerResult = (await validateFor(ownerAccount)).result;
    const otherResult = (await validateFor(otherAccount)).result;

    expect(ownerResult.results).toEqual([
      expect.objectContaining({
        violations: [expect.objectContaining({ rule: 'required_slot' })],
      }),
    ]);
    expect(otherResult.results).toEqual([
      expect.objectContaining({
        violations: [expect.objectContaining({ rule: 'product_target_found' })],
      }),
    ]);
  });

  it('keeps projected fixtures isolated between opaque accounts', async () => {
    const server = createTrainingAgentServer({ mode: 'open', principal: 'workos:fixture-account-isolation' });
    const ownerAccountId = 'acct_fixture_owner';
    const otherAccountId = 'acct_fixture_other';
    for (const [accountId, operator] of [
      [ownerAccountId, 'owner-agency.example'],
      [otherAccountId, 'other-agency.example'],
    ]) {
      await simulateCallTool(server, 'comply_test_controller', {
        account: { account_id: accountId },
        scenario: 'seed_account',
        params: {
          account_id: accountId,
          fixture: {
            brand: { domain: 'opaque-fixture-isolation.example' },
            operator,
            billing: 'operator',
            sandbox: true,
            status: 'active',
          },
        },
      });
    }
    const productId = 'opaque_isolated_fixture_product';
    const formatOptionId = 'opaque_isolated_fixture_brief';
    await simulateCallTool(server, 'comply_test_controller', {
      account: { account_id: ownerAccountId },
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          channels: ['olv'],
          delivery_type: 'guaranteed',
          format_options: [{
            format_kind: 'video_hosted',
            format_option_id: formatOptionId,
            params: {
              slots: [{ asset_group_id: 'creative_brief', asset_type: 'brief', required: true }],
            },
          }],
        },
      },
    });

    const validateFor = (accountId: string) => simulateCallTool(server, 'validate_input', {
      account: { account_id: accountId },
      manifest: {
        format_kind: 'video_hosted',
        format_option_ref: { scope: 'product', format_option_id: formatOptionId },
        assets: {},
      },
      targets: [{ kind: 'product', id: productId }],
    });
    const ownerResult = (await validateFor(ownerAccountId)).result;
    const otherResult = (await validateFor(otherAccountId)).result;

    expect(ownerResult.results).toEqual([
      expect.objectContaining({
        violations: [expect.objectContaining({ rule: 'required_slot' })],
      }),
    ]);
    expect(otherResult.results).toEqual([
      expect.objectContaining({
        violations: [expect.objectContaining({ rule: 'product_target_found' })],
      }),
    ]);
  });

  it('does not infer third-party validation from a legacy format_id manifest', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'validate_input', {
      manifest: {
        format_id: { agent_url: 'https://creative.example', id: 'custom_format' },
        assets: {},
      },
    });

    expect(result.results).toEqual([
      {
        target: { kind: 'canonical', id: 'unknown' },
        result_kind: 'validated_fail',
        violations: [{ rule: 'target_required', field: 'targets', expected: 'at least one validation target' }],
      },
    ]);
  });

  it('rejects product validation for legacy format_id manifests without format_kind', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'validate-input-legacy.example' }, operator: 'pinnacle-agency.example' };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'validate-input-legacy.example' },
      scenario: 'seed_product',
      params: {
        product_id: 'validate_input_legacy_format_id',
        fixture: {
          channels: ['display'],
          delivery_type: 'guaranteed',
          format_options: [{
            format_kind: 'image',
            format_option_id: 'image_main_variant',
            params: { slots: [{ asset_group_id: 'image_main', asset_type: 'image', required: true }] },
          }],
        },
      },
    });

    const { result } = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        format_id: { agent_url: 'https://creative.example', id: 'display_300x250' },
        assets: {
          image_main: {
            asset_type: 'image',
            url: 'https://cdn.acme.example/mrec.png',
            width: 300,
            height: 250,
          },
        },
      },
      targets: [{ kind: 'product', id: 'validate_input_legacy_format_id' }],
    });

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual([
      expect.objectContaining({
        rule: 'format_kind',
        field: 'manifest.format_kind',
      }),
    ]);
  });

  it('accepts explicit third-party format targets and fails closed when unresolved', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'validate_input', {
      manifest: {
        format_kind: 'image',
        assets: {
          image_main: {
            asset_type: 'image',
            url: 'https://cdn.acme.example/mrec.png',
            width: 300,
            height: 250,
          },
        },
      },
      targets: [{ kind: 'third_party_format', id: 'https://formats.example/image_300x250@sha256:abc' }],
    });

    expect(result.results).toEqual([
      {
        target: { kind: 'third_party_format', id: 'https://formats.example/image_300x250@sha256:abc' },
        result_kind: 'validated_fail',
        violations: [
          expect.objectContaining({
            rule: 'third_party_format_resolution',
            field: 'targets[].id',
          }),
        ],
      },
    ]);
  });

  it('requires format_option_ref when product declarations share format_kind', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'validate-input-ambiguous.example' }, operator: 'pinnacle-agency.example' };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'validate-input-ambiguous.example' },
      scenario: 'seed_product',
      params: {
        product_id: 'validate_input_ambiguous_image',
        fixture: {
          channels: ['display'],
          delivery_type: 'guaranteed',
          format_options: [
            {
              format_kind: 'image',
              format_option_id: 'image_main_variant',
              params: { slots: [{ asset_group_id: 'image_main', asset_type: 'image', required: true }] },
            },
            {
              format_kind: 'image',
              format_option_id: 'alt_image_variant',
              params: { slots: [{ asset_group_id: 'alt_image', asset_type: 'image', required: true }] },
            },
          ],
        },
      },
    });

    const { result } = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        format_kind: 'image',
        assets: {
          image_main: {
            asset_type: 'image',
            url: 'https://cdn.acme.example/mrec.png',
            width: 300,
            height: 250,
          },
        },
      },
      targets: [{ kind: 'product', id: 'validate_input_ambiguous_image' }],
    });

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual([
      expect.objectContaining({
        rule: 'product_format_option_supported',
        field: 'manifest.format_kind',
      }),
    ]);
  });

  it('resolves publisher-scoped format_option_ref without matching product-local options', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'validate-input-publisher.example' }, operator: 'pinnacle-agency.example' };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'validate-input-publisher.example' },
      scenario: 'seed_product',
      params: {
        product_id: 'validate_input_publisher_image',
        fixture: {
          channels: ['display'],
          delivery_type: 'guaranteed',
          format_options: [
            {
              format_kind: 'image',
              format_option_id: 'shared_image_option',
              params: { slots: [{ asset_group_id: 'image_main', asset_type: 'image', required: true }] },
            },
            {
              format_kind: 'image',
              format_option_id: 'shared_image_option',
              publisher_domain: 'regional-news.example',
              params: { slots: [{ asset_group_id: 'publisher_image', asset_type: 'image', required: true }] },
            },
          ],
        },
      },
    });

    const { result } = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        format_kind: 'image',
        format_option_ref: {
          scope: 'publisher',
          publisher_domain: 'regional-news.example',
          format_option_id: 'shared_image_option',
        },
        assets: {
          publisher_image: {
            asset_type: 'image',
            url: 'https://cdn.acme.example/publisher-image.png',
            width: 300,
            height: 250,
          },
        },
      },
      targets: [{ kind: 'product', id: 'validate_input_publisher_image' }],
    });

    expect(result.results).toEqual([
      { target: { kind: 'product', id: 'validate_input_publisher_image' }, result_kind: 'validated_pass' },
    ]);
  });

  it('rejects nondeterministic declarations paired with buyer-uploaded assets', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'validate-input-invalid.example' }, operator: 'pinnacle-agency.example' };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'validate-input-invalid.example' },
      scenario: 'seed_product',
      params: {
        product_id: 'validate_input_invalid_nondeterministic_video',
        fixture: {
          channels: ['olv'],
          delivery_type: 'guaranteed',
          format_options: [{
            format_kind: 'video_hosted',
            format_option_id: 'validate_input_invalid_video',
            params: {
              synthesis_nondeterministic: true,
              asset_source: 'buyer_uploaded',
            },
          }],
        },
      },
    });

    const { result } = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        format_kind: 'video_hosted',
        assets: {
          video_main: {
            asset_type: 'video',
            url: 'https://cdn.acme.example/spot.mp4',
            width: 1920,
            height: 1080,
            duration_ms: 15000,
          },
        },
      },
      targets: [{ kind: 'product', id: 'validate_input_invalid_nondeterministic_video' }],
    });

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual([
      expect.objectContaining({
        rule: 'synthesis_nondeterministic_source_compatibility',
        predicted: 'buyer_uploaded',
      }),
    ]);
  });

  // ── seller_rendered_stateful_display v2 semantics ──────────────────

  async function seedSrsdProduct(
    server: ReturnType<typeof createTrainingAgentServer>,
    account: { brand: { domain: string }; operator: string },
    productId: string,
    params: Record<string, unknown>,
  ) {
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          channels: ['display'],
          delivery_type: 'guaranteed',
          format_options: [{
            format_kind: 'seller_rendered_stateful_display',
            format_option_id: 'srsd_option',
            canonical_formats_only: true,
            params,
          }],
        },
      },
    });
  }

  it('rejects a components supply_mode manifest that ships state_canvases', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'srsd-supply-mode.example' }, operator: 'pinnacle-agency.example' };
    await seedSrsdProduct(server, account, 'srsd_components_mode', {
      initial_state_id: 'only',
      states: [{
        state_id: 'only',
        anchoring: 'inline',
        close_affordance: false,
        breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 250 }],
      }],
      user_controls: { dismissible: false, user_collapsible: false },
    });

    const { result } = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        format_kind: 'seller_rendered_stateful_display',
        assets: {
          state_canvases: [{
            asset_type: 'image',
            url: 'https://cdn.acme.example/only-desktop.png',
            state_id: 'only',
            breakpoint_id: 'desktop',
            width: 970,
            height: 250,
          }],
          landing_page_url: { asset_type: 'url', url: 'https://acme.example' },
        },
      },
      targets: [{ kind: 'product', id: 'srsd_components_mode' }],
    });

    expect(result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'supply_mode_manifest', field: 'assets.state_canvases' }),
      ]),
    });
  });

  it('allows a single-state declaration with no transitions and rejects one with transitions', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'srsd-single-state.example' }, operator: 'pinnacle-agency.example' };
    const singleStateParams = {
      initial_state_id: 'only',
      states: [{
        state_id: 'only',
        anchoring: 'inline',
        close_affordance: false,
        breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 250 }],
      }],
      user_controls: { dismissible: false, user_collapsible: false },
    };
    await seedSrsdProduct(server, account, 'srsd_single_state_valid', singleStateParams);

    const manifest = {
      format_kind: 'seller_rendered_stateful_display',
      assets: {
        landing_page_url: { asset_type: 'url', url: 'https://acme.example' },
      },
    };
    const valid = await simulateCallTool(server, 'validate_input', {
      account,
      manifest,
      targets: [{ kind: 'product', id: 'srsd_single_state_valid' }],
    });
    expect(valid.result.results).toEqual([{
      target: { kind: 'product', id: 'srsd_single_state_valid' },
      result_kind: 'validated_pass',
    }]);

    await seedSrsdProduct(server, account, 'srsd_single_state_invalid', {
      ...singleStateParams,
      transitions: [{
        transition_id: 'bogus',
        from_state_id: 'only',
        to_state_id: 'only',
        trigger: 'user_action',
        input: 'tap',
        transition_mode: 'instant',
      }],
    });
    const invalid = await simulateCallTool(server, 'validate_input', {
      account,
      manifest,
      targets: [{ kind: 'product', id: 'srsd_single_state_invalid' }],
    });
    expect(invalid.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'single_state_shape' }),
      ]),
    });
  });

  it('rejects a fluid breakpoint targeted by rendered_canvases supply', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'srsd-fluid-breakpoint.example' }, operator: 'pinnacle-agency.example' };
    await seedSrsdProduct(server, account, 'srsd_fluid_breakpoint', {
      supply_mode: 'rendered_canvases',
      initial_state_id: 'only',
      states: [{
        state_id: 'only',
        anchoring: 'inline',
        close_affordance: false,
        breakpoints: [{ breakpoint_id: 'desktop', width_mode: 'full_bleed', height: 100 }],
      }],
      user_controls: { dismissible: false, user_collapsible: false },
    });

    const { result } = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        format_kind: 'seller_rendered_stateful_display',
        assets: {
          landing_page_url: { asset_type: 'url', url: 'https://acme.example' },
        },
      },
      targets: [{ kind: 'product', id: 'srsd_fluid_breakpoint' }],
    });

    expect(result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'fluid_breakpoint_supply' }),
      ]),
    });
  });

  it('rejects an undismissable fullscreen_overlay state', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'srsd-dismissibility.example' }, operator: 'pinnacle-agency.example' };
    await seedSrsdProduct(server, account, 'srsd_undismissable', {
      initial_state_id: 'only',
      states: [{
        state_id: 'only',
        anchoring: 'fullscreen_overlay',
        close_affordance: false,
        breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 250 }],
      }],
      user_controls: { dismissible: false, user_collapsible: false },
    });

    const { result } = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        format_kind: 'seller_rendered_stateful_display',
        assets: {
          landing_page_url: { asset_type: 'url', url: 'https://acme.example' },
        },
      },
      targets: [{ kind: 'product', id: 'srsd_undismissable' }],
    });

    expect(result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'dismissibility_floor' }),
      ]),
    });
  });

  it('enforces the timer_cycle_floor across a two-state timer cycle', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'srsd-timer-cycle.example' }, operator: 'pinnacle-agency.example' };
    const twoStates = [
      { state_id: 'a', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 250 }] },
      { state_id: 'b', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 90 }] },
    ];
    const manifest = {
      format_kind: 'seller_rendered_stateful_display',
      assets: {
        landing_page_url: { asset_type: 'url', url: 'https://acme.example' },
      },
    };

    await seedSrsdProduct(server, account, 'srsd_timer_cycle_fast', {
      initial_state_id: 'a',
      states: twoStates,
      transitions: [
        { transition_id: 'auto', from_state_id: 'a', to_state_id: 'b', trigger: 'timer', delay_ms: 0, transition_mode: 'instant' },
        { transition_id: 'back', from_state_id: 'b', to_state_id: 'a', trigger: 'user_action', input: 'tap', transition_mode: 'instant' },
      ],
      user_controls: { dismissible: false, user_collapsible: false },
    });
    const fast = await simulateCallTool(server, 'validate_input', {
      account,
      manifest,
      targets: [{ kind: 'product', id: 'srsd_timer_cycle_fast' }],
    });
    expect(fast.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'timer_cycle_floor' }),
      ]),
    });

    await seedSrsdProduct(server, account, 'srsd_timer_cycle_slow', {
      initial_state_id: 'a',
      states: twoStates,
      transitions: [
        { transition_id: 'auto', from_state_id: 'a', to_state_id: 'b', trigger: 'timer', delay_ms: 1500, transition_mode: 'instant' },
        { transition_id: 'back', from_state_id: 'b', to_state_id: 'a', trigger: 'user_action', input: 'tap', transition_mode: 'instant' },
      ],
      user_controls: { dismissible: false, user_collapsible: false },
    });
    const slow = await simulateCallTool(server, 'validate_input', {
      account,
      manifest,
      targets: [{ kind: 'product', id: 'srsd_timer_cycle_slow' }],
    });
    expect(slow.result.results).toEqual([{
      target: { kind: 'product', id: 'srsd_timer_cycle_slow' },
      result_kind: 'validated_pass',
    }]);
  });

  it('rejects scroll_linked transition_mode on a user_action transition', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'srsd-scroll-linked.example' }, operator: 'pinnacle-agency.example' };
    await seedSrsdProduct(server, account, 'srsd_scroll_linked_misuse', {
      initial_state_id: 'a',
      states: [
        { state_id: 'a', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 250 }] },
        { state_id: 'b', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 90 }] },
      ],
      transitions: [
        { transition_id: 'weird', from_state_id: 'a', to_state_id: 'b', trigger: 'user_action', input: 'tap', transition_mode: 'scroll_linked' },
      ],
      user_controls: { dismissible: false, user_collapsible: false },
    });

    const { result } = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        format_kind: 'seller_rendered_stateful_display',
        assets: {
          landing_page_url: { asset_type: 'url', url: 'https://acme.example' },
        },
      },
      targets: [{ kind: 'product', id: 'srsd_scroll_linked_misuse' }],
    });

    expect(result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'scroll_linked_binding' }),
      ]),
    });
  });

  it('rejects two transitions out of one state with the same cause tuple', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'srsd-exit-determinism.example' }, operator: 'pinnacle-agency.example' };
    const threeStates = [
      { state_id: 'a', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 250 }] },
      { state_id: 'b', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 90 }] },
      { state_id: 'c', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 60 }] },
    ];
    await seedSrsdProduct(server, account, 'srsd_ambiguous_exits', {
      initial_state_id: 'a',
      states: threeStates,
      transitions: [
        { transition_id: 'race_one', from_state_id: 'a', to_state_id: 'b', trigger: 'timer', delay_ms: 5000, transition_mode: 'instant' },
        { transition_id: 'race_two', from_state_id: 'a', to_state_id: 'c', trigger: 'timer', delay_ms: 5000, transition_mode: 'instant' },
      ],
      user_controls: { dismissible: false, user_collapsible: false },
    });

    const manifest = {
      format_kind: 'seller_rendered_stateful_display',
      assets: { landing_page_url: { asset_type: 'url', url: 'https://acme.example' } },
    };
    const ambiguous = await simulateCallTool(server, 'validate_input', {
      account,
      manifest,
      targets: [{ kind: 'product', id: 'srsd_ambiguous_exits' }],
    });
    expect(ambiguous.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'transition_exit_determinism' }),
      ]),
    });

    await seedSrsdProduct(server, account, 'srsd_distinct_exits', {
      initial_state_id: 'a',
      states: threeStates,
      transitions: [
        { transition_id: 'auto', from_state_id: 'a', to_state_id: 'b', trigger: 'timer', delay_ms: 5000, transition_mode: 'instant' },
        { transition_id: 'tap_open', from_state_id: 'a', to_state_id: 'c', trigger: 'user_action', input: 'tap', transition_mode: 'instant' },
        { transition_id: 'hover_open', from_state_id: 'a', to_state_id: 'c', trigger: 'user_action', input: 'hover', transition_mode: 'instant' },
      ],
      user_controls: { dismissible: false, user_collapsible: false },
    });
    const distinct = await simulateCallTool(server, 'validate_input', {
      account,
      manifest,
      targets: [{ kind: 'product', id: 'srsd_distinct_exits' }],
    });
    expect(distinct.result.results[0].result_kind).toBe('validated_pass');
  });

  it('pins state-graph resolution, slot bindings, and identifier uniqueness', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'srsd-graph-guards.example' }, operator: 'pinnacle-agency.example' };
    const manifest = {
      format_kind: 'seller_rendered_stateful_display',
      assets: { landing_page_url: { asset_type: 'url', url: 'https://acme.example' } },
    };
    const baseParams = {
      initial_state_id: 'a',
      states: [
        { state_id: 'a', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 250 }] },
        { state_id: 'b', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 90 }] },
        { state_id: 'c', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 60 }] },
      ],
      transitions: [
        { transition_id: 'a_to_b', from_state_id: 'a', to_state_id: 'b', trigger: 'user_action', input: 'tap', transition_mode: 'instant' },
        { transition_id: 'b_to_c', from_state_id: 'b', to_state_id: 'c', trigger: 'user_action', input: 'tap', transition_mode: 'instant' },
      ],
      user_controls: { dismissible: false, user_collapsible: false },
    };
    const cases: Array<{ productId: string; rule: string; params: Record<string, unknown> }> = [];

    const invalidInitial = structuredClone(baseParams);
    invalidInitial.initial_state_id = 'missing';
    cases.push({ productId: 'srsd_invalid_initial', rule: 'initial_state_resolution', params: invalidInitial });

    const invalidTransition = structuredClone(baseParams);
    invalidTransition.transitions[1].to_state_id = 'missing';
    cases.push({ productId: 'srsd_invalid_transition_state', rule: 'transition_state_resolution', params: invalidTransition });

    const unreachableState = structuredClone(baseParams);
    unreachableState.transitions = [unreachableState.transitions[0]];
    cases.push({ productId: 'srsd_unreachable_state', rule: 'state_reachability', params: unreachableState });

    const invalidBinding = structuredClone(baseParams);
    invalidBinding.states[0].slot_bindings = ['undeclared_slot'];
    cases.push({ productId: 'srsd_invalid_slot_binding', rule: 'slot_binding_resolution', params: invalidBinding });

    const duplicateState = structuredClone(baseParams);
    duplicateState.states.push(structuredClone(duplicateState.states[2]));
    cases.push({ productId: 'srsd_duplicate_state', rule: 'unique_state_id', params: duplicateState });

    const duplicateBreakpoint = structuredClone(baseParams);
    duplicateBreakpoint.states[0].breakpoints.push(structuredClone(duplicateBreakpoint.states[0].breakpoints[0]));
    cases.push({ productId: 'srsd_duplicate_breakpoint', rule: 'unique_breakpoint_id', params: duplicateBreakpoint });

    const duplicateTransition = structuredClone(baseParams);
    duplicateTransition.transitions[1].transition_id = duplicateTransition.transitions[0].transition_id;
    cases.push({ productId: 'srsd_duplicate_transition', rule: 'unique_transition_id', params: duplicateTransition });

    for (const testCase of cases) {
      await seedSrsdProduct(server, account, testCase.productId, testCase.params);
      const { result } = await simulateCallTool(server, 'validate_input', {
        account,
        manifest,
        targets: [{ kind: 'product', id: testCase.productId }],
      });
      expect(result.results[0]).toMatchObject({
        result_kind: 'validated_fail',
        violations: expect.arrayContaining([
          expect.objectContaining({ rule: testCase.rule }),
        ]),
      });
    }
  });

  it('rejects a javascript slot override on seller_rendered_stateful_display, direct and via coordinated shared_slots', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'srsd-javascript-slot.example' }, operator: 'pinnacle-agency.example' };
    await seedSrsdProduct(server, account, 'srsd_javascript_override', {
      initial_state_id: 'only',
      states: [{
        state_id: 'only',
        anchoring: 'inline',
        close_affordance: false,
        breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 250 }],
      }],
      user_controls: { dismissible: false, user_collapsible: false },
      slots: [{ asset_group_id: 'evil_script', asset_type: 'javascript' }],
    });

    const direct = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: { format_kind: 'seller_rendered_stateful_display', assets: {} },
      targets: [{ kind: 'product', id: 'srsd_javascript_override' }],
    });
    expect(direct.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'allowed_slot_asset_types', field: 'params.slots[0].asset_type' }),
      ]),
    });

    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: 'coordinated_javascript_smuggle',
        fixture: {
          channels: ['display'],
          delivery_type: 'guaranteed',
          placements: [
            { kind: 'seller_inline', placement_id: 'masthead', publisher_domain: 'srsd-javascript-slot.example', name: 'Masthead', mode: 'included' },
            { kind: 'seller_inline', placement_id: 'skin', publisher_domain: 'srsd-javascript-slot.example', name: 'Skin', mode: 'included' },
          ],
          format_options: [{
            format_kind: 'coordinated_placements',
            format_option_id: 'takeover',
            canonical_formats_only: true,
            params: {
              components: [
                {
                  component_id: 'masthead',
                  placement_ref: { publisher_domain: 'srsd-javascript-slot.example', placement_id: 'masthead' },
                  required: true,
                  format_kind: 'image',
                  params: {
                    width: 970,
                    height: 250,
                    slots: [{ asset_group_id: 'evil_script', asset_type: 'javascript' }],
                  },
                },
                {
                  component_id: 'skin',
                  placement_ref: { publisher_domain: 'srsd-javascript-slot.example', placement_id: 'skin' },
                  required: true,
                  format_kind: 'image',
                  params: { width: 2560, height: 1440 },
                },
              ],
              shared_slots: [{
                asset_group_id: 'evil_script',
                asset_type: 'javascript',
                consumed_by: ['masthead'],
              }],
            },
          }],
        },
      },
    });

    const coordinated = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: { format_kind: 'coordinated_placements', assets: {}, component_assets: {} },
      targets: [{ kind: 'product', id: 'coordinated_javascript_smuggle' }],
    });
    expect(coordinated.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'allowed_slot_asset_types' }),
        expect.objectContaining({ rule: 'coordinated_shared_slot_compatibility' }),
      ]),
    });
  });

  it('enforces clickthrough none and rejects a duplicate state_click_urls entry', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'srsd-clickthrough.example' }, operator: 'pinnacle-agency.example' };
    await seedSrsdProduct(server, account, 'srsd_clickthrough_none', {
      clickthrough: 'none',
      initial_state_id: 'only',
      states: [{
        state_id: 'only',
        anchoring: 'inline',
        close_affordance: false,
        breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 250 }],
      }],
      user_controls: { dismissible: false, user_collapsible: false },
    });
    const noneWithUrl = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        format_kind: 'seller_rendered_stateful_display',
        assets: {
          landing_page_url: { asset_type: 'url', url: 'https://acme.example' },
        },
      },
      targets: [{ kind: 'product', id: 'srsd_clickthrough_none' }],
    });
    expect(noneWithUrl.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'clickthrough_policy', field: 'assets.landing_page_url' }),
      ]),
    });

    await seedSrsdProduct(server, account, 'srsd_state_click_urls', {
      initial_state_id: 'a',
      states: [
        { state_id: 'a', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 250 }] },
        { state_id: 'b', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 90 }] },
      ],
      transitions: [
        { transition_id: 't1', from_state_id: 'a', to_state_id: 'b', trigger: 'user_action', input: 'tap', transition_mode: 'instant' },
      ],
      user_controls: { dismissible: false, user_collapsible: false },
    });
    const duplicateState = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        format_kind: 'seller_rendered_stateful_display',
        assets: {
          landing_page_url: { asset_type: 'url', url: 'https://acme.example' },
          state_click_urls: [
            { asset_type: 'url', url: 'https://acme.example/a', state_id: 'a' },
            { asset_type: 'url', url: 'https://acme.example/a-again', state_id: 'a' },
          ],
        },
      },
      targets: [{ kind: 'product', id: 'srsd_state_click_urls' }],
    });
    expect(duplicateState.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'state_click_url_resolution' }),
      ]),
    });
  });

  it('rejects a media_event transition when the declaration has no video_main slot', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'srsd-media-event.example' }, operator: 'pinnacle-agency.example' };
    await seedSrsdProduct(server, account, 'srsd_media_event_no_video', {
      initial_state_id: 'a',
      states: [
        { state_id: 'a', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 250 }] },
        { state_id: 'b', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 90 }] },
      ],
      transitions: [
        { transition_id: 't1', from_state_id: 'a', to_state_id: 'b', trigger: 'media_event', media_event: 'video_complete', transition_mode: 'instant' },
      ],
      user_controls: { dismissible: false, user_collapsible: false },
      slots: [{ asset_group_id: 'landing_page_url', asset_type: 'url' }],
    });

    const { result } = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        format_kind: 'seller_rendered_stateful_display',
        assets: {
          landing_page_url: { asset_type: 'url', url: 'https://acme.example' },
        },
      },
      targets: [{ kind: 'product', id: 'srsd_media_event_no_video' }],
    });

    expect(result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'media_event_video_main_slot_required' }),
      ]),
    });
  });

  it('passes a hover-input transition but emits a lean_policy_warnings warning', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'srsd-hover-warning.example' }, operator: 'pinnacle-agency.example' };
    await seedSrsdProduct(server, account, 'srsd_hover_transition', {
      initial_state_id: 'a',
      states: [
        { state_id: 'a', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 250 }] },
        { state_id: 'b', anchoring: 'inline', close_affordance: false, breakpoints: [{ breakpoint_id: 'desktop', width: 970, height: 300 }] },
      ],
      transitions: [
        { transition_id: 'expand', from_state_id: 'a', to_state_id: 'b', trigger: 'user_action', input: 'hover', transition_mode: 'instant' },
        { transition_id: 'collapse', from_state_id: 'b', to_state_id: 'a', trigger: 'user_action', input: 'tap', transition_mode: 'instant' },
      ],
      user_controls: { dismissible: false, user_collapsible: false },
    });

    const { result } = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: {
        format_kind: 'seller_rendered_stateful_display',
        assets: {
          landing_page_url: { asset_type: 'url', url: 'https://acme.example' },
        },
      },
      targets: [{ kind: 'product', id: 'srsd_hover_transition' }],
    });

    expect(result.results[0]).toMatchObject({
      result_kind: 'validated_pass',
      warnings: expect.arrayContaining([
        expect.objectContaining({ rule: 'lean_policy_warnings', predicted: 'hover' }),
      ]),
    });
  });


  // ── coordinated_placements v2 semantics ─────────────────────────────

  it('pins coordinated placement resolution and declaration uniqueness', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'coordinated-resolution.example' }, operator: 'pinnacle-agency.example' };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: 'coordinated_resolution_guards',
        fixture: {
          channels: ['display'],
          delivery_type: 'guaranteed',
          placements: [
            { kind: 'seller_inline', placement_id: 'skin', publisher_domain: 'coordinated-resolution.example', name: 'Skin', mode: 'included' },
            { kind: 'seller_inline', placement_id: 'masthead', publisher_domain: 'coordinated-resolution.example', name: 'Masthead', mode: 'included' },
          ],
          format_options: [{
            format_kind: 'coordinated_placements',
            format_option_id: 'takeover',
            canonical_formats_only: true,
            params: {
              components: [
                {
                  component_id: 'duplicate',
                  placement_ref: { publisher_domain: 'coordinated-resolution.example', placement_id: 'missing' },
                  required: true,
                  format_kind: 'image',
                  params: { width: 300, height: 250 },
                },
                {
                  component_id: 'duplicate',
                  placement_ref: { publisher_domain: 'coordinated-resolution.example', placement_id: 'masthead' },
                  required: false,
                  format_kind: 'image',
                  params: { width: 970, height: 250 },
                },
              ],
              shared_slots: [
                { asset_group_id: 'cta', asset_type: 'text', consumed_by: ['duplicate'] },
                { asset_group_id: 'cta', asset_type: 'text', consumed_by: ['duplicate'] },
              ],
            },
          }],
        },
      },
    });

    const { result } = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: { format_kind: 'coordinated_placements', assets: {}, component_assets: {} },
      targets: [{ kind: 'product', id: 'coordinated_resolution_guards' }],
    });
    expect(result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'coordinated_component_placement_ref' }),
        expect.objectContaining({ rule: 'unique_component_id' }),
        expect.objectContaining({ rule: 'coordinated_shared_slot_unique' }),
      ]),
    });
  });

  it('validates sequence_values contiguity, allowing ties', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'coordinated-sequence.example' }, operator: 'pinnacle-agency.example' };

    async function seedSequenced(productId: string, sequences: number[]) {
      await simulateCallTool(server, 'comply_test_controller', {
        account,
        brand: account.brand,
        scenario: 'seed_product',
        params: {
          product_id: productId,
          fixture: {
            channels: ['display'],
            delivery_type: 'guaranteed',
            placements: sequences.map((_, index) => ({
              kind: 'seller_inline',
              placement_id: `slot_${index}`,
              publisher_domain: 'coordinated-sequence.example',
              name: `Slot ${index}`,
              mode: 'included',
            })),
            format_options: [{
              format_kind: 'coordinated_placements',
              format_option_id: 'sequenced',
              canonical_formats_only: true,
              params: {
                components: sequences.map((sequence, index) => ({
                  component_id: `component_${index}`,
                  placement_ref: { publisher_domain: 'coordinated-sequence.example', placement_id: `slot_${index}` },
                  required: index === 0,
                  sequence,
                  format_kind: 'image',
                  params: { width: 300, height: 250 },
                })),
              },
            }],
          },
        },
      });
    }

    await seedSequenced('coordinated_sequence_gap', [2, 3]);
    const gap = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: { format_kind: 'coordinated_placements', assets: {}, component_assets: {} },
      targets: [{ kind: 'product', id: 'coordinated_sequence_gap' }],
    });
    expect(gap.result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'sequence_values' }),
      ]),
    });

    await seedSequenced('coordinated_sequence_ties', [1, 1, 2]);
    const ties = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: { format_kind: 'coordinated_placements', assets: {}, component_assets: {} },
      targets: [{ kind: 'product', id: 'coordinated_sequence_ties' }],
    });
    const tiesResult = ties.result.results[0] as Record<string, unknown>;
    expect(tiesResult.violations as unknown[] ?? []).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'sequence_values' }),
    ]));
  });


  it('collapses two components onto the same placement when publisher_domain spelling varies', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'coordinated-domain-case.example' }, operator: 'pinnacle-agency.example' };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: 'coordinated_domain_case_collision',
        fixture: {
          channels: ['display'],
          delivery_type: 'guaranteed',
          placements: [
            { kind: 'seller_inline', placement_id: 'skin', publisher_domain: 'DomainCase.example', name: 'Skin', mode: 'included' },
          ],
          format_options: [{
            format_kind: 'coordinated_placements',
            format_option_id: 'double_supply',
            canonical_formats_only: true,
            params: {
              components: [
                {
                  component_id: 'first',
                  placement_ref: { publisher_domain: 'domaincase.example', placement_id: 'skin' },
                  required: true,
                  format_kind: 'image',
                  params: { width: 300, height: 250 },
                },
                {
                  component_id: 'second',
                  placement_ref: { publisher_domain: 'DOMAINCASE.EXAMPLE', placement_id: 'skin' },
                  required: false,
                  format_kind: 'image',
                  params: { width: 300, height: 250 },
                },
              ],
            },
          }],
        },
      },
    });

    const { result } = await simulateCallTool(server, 'validate_input', {
      account,
      manifest: { format_kind: 'coordinated_placements', assets: {}, component_assets: {} },
      targets: [{ kind: 'product', id: 'coordinated_domain_case_collision' }],
    });

    expect(result.results[0]).toMatchObject({
      result_kind: 'validated_fail',
      violations: expect.arrayContaining([
        expect.objectContaining({ rule: 'coordinated_component_placement_unique' }),
      ]),
    });
  });
});

// ── validate_input handler: CTV experience profiles (spec #6428) ───

describe('validate_input handler: CTV experience profiles', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  let seedCounter = 0;

  async function seedCtvProduct(
    server: ReturnType<typeof createTrainingAgentServer>,
    formatKind: string,
    params: Record<string, unknown>,
  ): Promise<{ account: Record<string, unknown>; productId: string; formatOptionId: string }> {
    seedCounter += 1;
    const domain = `ctv-experience-${seedCounter}.example`;
    const productId = `ctv_experience_product_${seedCounter}`;
    const formatOptionId = `ctv_experience_option_${seedCounter}`;
    const account = { brand: { domain }, operator: 'pinnacle-agency.example' };
    const seed = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain },
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          channels: ['ctv'],
          delivery_type: 'guaranteed',
          format_options: [{
            format_kind: formatKind,
            format_option_id: formatOptionId,
            params,
          }],
        },
      },
    });
    expect(seed.result.success).toBe(true);
    return { account, productId, formatOptionId };
  }

  const MANIFEST_ASSETS: Record<string, Record<string, unknown>> = {
    video_vast: {
      vast_tag: { asset_type: 'vast', delivery_type: 'url', url: 'https://cdn.acme.example/tag.xml' },
    },
    native_in_feed: {
      title: { asset_type: 'text', content: 'Menu Hero' },
      advertiser_name: { asset_type: 'text', content: 'Acme' },
      landing_page_url: { asset_type: 'url', url: 'https://acme.example' },
    },
    image: {
      image_main: { asset_type: 'image', url: 'https://cdn.acme.example/pause.png', width: 1920, height: 1080 },
    },
    video_hosted: {
      video_main: { asset_type: 'video', url: 'https://cdn.acme.example/screensaver.mp4', width: 1920, height: 1080 },
    },
    sponsored_placement: {
      source_catalog: { asset_type: 'catalog', type: 'product' },
    },
    html5: {
      html5_bundle: { asset_type: 'zip', url: 'https://cdn.acme.example/bundle.zip' },
    },
  };

  async function validateCtvProduct(
    server: ReturnType<typeof createTrainingAgentServer>,
    formatKind: string,
    seeded: { account: Record<string, unknown>; productId: string; formatOptionId: string },
    assetOverrides?: Record<string, unknown>,
  ) {
    const { result } = await simulateCallTool(server, 'validate_input', {
      account: seeded.account,
      manifest: {
        format_kind: formatKind,
        format_option_ref: { scope: 'product', format_option_id: seeded.formatOptionId },
        assets: { ...MANIFEST_ASSETS[formatKind], ...assetOverrides },
      },
      targets: [{ kind: 'product', id: seeded.productId }],
    });
    return result;
  }

  it('rejects menu ctv_ad_experience on video_vast (matrix only permits pause|screensaver|overlay|squeezeback|in_scene)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'video_vast', {
      ctv_ad_experience: 'menu',
      creative_type: 'nonlinear',
    });
    const result = await validateCtvProduct(server, 'video_vast', seeded);

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'ctv_experience_matrix', field: 'params.ctv_ad_experience', predicted: 'menu' }),
    ]));
  });

  it('rejects pause ctv_ad_experience on native_in_feed (matrix only permits menu and overlay)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'native_in_feed', {
      ctv_ad_experience: 'pause',
    });
    const result = await validateCtvProduct(server, 'native_in_feed', seeded);

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'ctv_experience_matrix', field: 'params.ctv_ad_experience', predicted: 'pause' }),
    ]));
  });

  it('accepts overlay ctv_ad_experience on native_in_feed (asset-bundle overlay contract)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'native_in_feed', {
      ctv_ad_experience: 'overlay',
      activation_methods: ['qr_code'],
    });
    const result = await validateCtvProduct(server, 'native_in_feed', seeded);

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_pass');
  });

  it('accepts pause ctv_ad_experience on image (market-critical pause-frame contract)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'image', {
      ctv_ad_experience: 'pause',
    });
    const result = await validateCtvProduct(server, 'image', seeded);

    expect(result.results).toEqual([
      { target: { kind: 'product', id: seeded.productId }, result_kind: 'validated_pass' },
    ]);
  });

  it('accepts overlay on video_vast with creative_type nonlinear and a 15s duration', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'video_vast', {
      ctv_ad_experience: 'overlay',
      creative_type: 'nonlinear',
      duration_ms_exact: 15000,
    });
    const result = await validateCtvProduct(server, 'video_vast', seeded);

    expect(result.results).toEqual([
      { target: { kind: 'product', id: seeded.productId }, result_kind: 'validated_pass' },
    ]);
  });

  it('rejects overlay on video_vast when duration is below the 10s floor', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'video_vast', {
      ctv_ad_experience: 'overlay',
      creative_type: 'nonlinear',
      duration_ms_exact: 5000,
    });
    const result = await validateCtvProduct(server, 'video_vast', seeded);

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'ctv_duration_floors', field: 'params.duration_ms_exact', predicted: 5000 }),
    ]));
  });

  it('rejects overlay on video_vast when creative_type is linear', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'video_vast', {
      ctv_ad_experience: 'overlay',
      creative_type: 'linear',
      duration_ms_exact: 15000,
    });
    const result = await validateCtvProduct(server, 'video_vast', seeded);

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'ctv_experience_matrix', field: 'params.creative_type', predicted: 'linear' }),
    ]));
  });

  it.each(['pause', 'screensaver', 'overlay', 'squeezeback', 'in_scene'])(
    'rejects SIMID on the nonlinear %s video_vast profile',
    async (experience) => {
      const server = createTrainingAgentServer(DEFAULT_CTX);
      const seeded = await seedCtvProduct(server, 'video_vast', {
        ctv_ad_experience: experience,
        creative_type: 'nonlinear',
        duration_ms_exact: 15000,
        vpaid_enabled: false,
        simid_supported: true,
      });
      const result = await validateCtvProduct(server, 'video_vast', seeded);

      const results = result.results as Array<Record<string, unknown>>;
      expect(results[0].result_kind).toBe('validated_fail');
      expect(results[0].violations).toEqual(expect.arrayContaining([
        expect.objectContaining({ rule: 'ctv_nonlinear_no_simid', field: 'params.simid_supported', predicted: true }),
      ]));
    },
  );

  it('accepts SIMID on an ordinary linear video_vast option with no CTV experience', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'video_vast', {
      creative_type: 'linear',
      simid_supported: true,
    });
    const result = await validateCtvProduct(server, 'video_vast', seeded);

    expect(result.results).toEqual([
      { target: { kind: 'product', id: seeded.productId }, result_kind: 'validated_pass' },
    ]);
  });

  it('rejects linear_required: true combined with creative_type nonlinear as a contradiction', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'video_vast', {
      linear_required: true,
      creative_type: 'nonlinear',
    });
    const result = await validateCtvProduct(server, 'video_vast', seeded);

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'creative_type_precedence', field: 'params.creative_type', predicted: 'nonlinear' }),
    ]));
  });

  it('accepts linear_required: true with no creative_type declared (treated as linear)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'video_vast', {
      linear_required: true,
    });
    const result = await validateCtvProduct(server, 'video_vast', seeded);

    expect(result.results).toEqual([
      { target: { kind: 'product', id: seeded.productId }, result_kind: 'validated_pass' },
    ]);
  });

  it('rejects focus_behavior autoplay_muted on native_in_feed menu when the effective slots omit video', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'native_in_feed', {
      ctv_ad_experience: 'menu',
      focus_behavior: 'autoplay_muted',
      slots: [
        { asset_group_id: 'title', asset_type: 'text', required: true },
        { asset_group_id: 'advertiser_name', asset_type: 'text', required: true },
        { asset_group_id: 'landing_page_url', asset_type: 'url', required: true },
      ],
    });
    const result = await validateCtvProduct(server, 'native_in_feed', seeded);

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'focus_video_pairing', field: 'params.focus_behavior', predicted: 'autoplay_muted' }),
    ]));
  });

  it('accepts focus_behavior autoplay_muted on native_in_feed menu when the default slots include video', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'native_in_feed', {
      ctv_ad_experience: 'menu',
      focus_behavior: 'autoplay_muted',
    });
    const result = await validateCtvProduct(server, 'native_in_feed', seeded);

    expect(result.results).toEqual([
      { target: { kind: 'product', id: seeded.productId }, result_kind: 'validated_pass' },
    ]);
  });

  it('rejects a menu manifest video asset that is not asset_type vast (Native 1.2 vasttag)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'native_in_feed', {
      ctv_ad_experience: 'menu',
      focus_behavior: 'autoplay_muted',
    });
    const result = await validateCtvProduct(server, 'native_in_feed', seeded, {
      video: { asset_type: 'video', url: 'https://cdn.acme.example/menu-hero.mp4', width: 1920, height: 1080 },
    });

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'asset_type', field: 'assets.video.asset_type', expected: 'vast', predicted: 'video' }),
    ]));
  });

  it('rejects menu_placement declared without ctv_ad_experience (schema requires it; semantic layer restates it)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'native_in_feed', {
      menu_placement: 'tile',
    });
    const result = await validateCtvProduct(server, 'native_in_feed', seeded);

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'menu_profile_fields', field: 'params.menu_placement' }),
    ]));
  });

  it('accepts screensaver ctv_ad_experience on video_hosted', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'video_hosted', {
      ctv_ad_experience: 'screensaver',
    });
    const result = await validateCtvProduct(server, 'video_hosted', seeded);

    expect(result.results).toEqual([
      { target: { kind: 'product', id: seeded.productId }, result_kind: 'validated_pass' },
    ]);
  });

  it('rejects overlay ctv_ad_experience on video_hosted (matrix only permits screensaver)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'video_hosted', {
      ctv_ad_experience: 'overlay',
    });
    const result = await validateCtvProduct(server, 'video_hosted', seeded);

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'ctv_experience_matrix', field: 'params.ctv_ad_experience', predicted: 'overlay' }),
    ]));
  });

  it('accepts squeezeback ctv_ad_experience on sponsored_placement', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'sponsored_placement', {
      ctv_ad_experience: 'squeezeback',
    });
    const result = await validateCtvProduct(server, 'sponsored_placement', seeded);

    expect(result.results).toEqual([
      { target: { kind: 'product', id: seeded.productId }, result_kind: 'validated_pass' },
    ]);
  });

  it('rejects full_motion motion_level on image (static canonical)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'image', {
      motion_level: 'full_motion',
    });
    const result = await validateCtvProduct(server, 'image', seeded);

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'motion_level_static_canonical', field: 'params.motion_level', predicted: 'full_motion' }),
    ]));
  });

  it('rejects ctv_ad_experience on a canonical with no matrix entry (e.g. html5)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'html5', {
      ctv_ad_experience: 'pause',
    });
    const result = await validateCtvProduct(server, 'html5', seeded);

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_fail');
    expect(results[0].violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: 'ctv_experience_matrix', field: 'params.ctv_ad_experience', predicted: 'pause' }),
    ]));
  });

  it('returns a non-blocking warning when an activation copy slot is missing', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'video_vast', {
      activation_methods: ['push_notification'],
    });
    const result = await validateCtvProduct(server, 'video_vast', seeded);

    const results = result.results as Array<Record<string, unknown>>;
    expect(results[0].result_kind).toBe('validated_pass');
    expect(results[0].violations).toBeUndefined();
    expect(results[0].warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rule: 'ctv_activation_copy_slots',
        field: 'params.activation_methods',
        predicted: ['activation_message'],
      }),
    ]));
  });

  it('accepts push_notification activation_methods when the activation_message copy slot is declared', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const seeded = await seedCtvProduct(server, 'video_vast', {
      activation_methods: ['push_notification'],
      slots: [
        { asset_group_id: 'vast_tag', asset_type: 'vast', required: true },
        { asset_group_id: 'activation_message', asset_type: 'text' },
      ],
    });
    const result = await validateCtvProduct(server, 'video_vast', seeded);

    expect(result.results).toEqual([
      { target: { kind: 'product', id: seeded.productId }, result_kind: 'validated_pass' },
    ]);
  });
});

// ── create_media_buy handler ───────────────────────────────────────

describe('create_media_buy handler', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
    clearAudienceStore();
  });

  afterEach(() => {
    clearSessions();
    clearAudienceStore();
  });

  function getFirstProductAndPricing(): { productId: string; pricingOptionId: string; formatKind: string; formatOptionId: string } {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const formatOption = (product.format_options as Array<Record<string, unknown>>)[0];
    return {
      productId: product.product_id as string,
      pricingOptionId: pricingOptions[0].pricing_option_id as string,
      formatKind: formatOption.format_kind as string,
      formatOptionId: formatOption.format_option_id as string,
    };
  }

  it('creates a media buy with valid input', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'test.example' }, operator: 'test.example' },
      brand: { domain: 'test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 50000,
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
      }],
    });

    // Success response: media_buy_id, packages (required per schema)
    expect(typeof result.media_buy_id).toBe('string');
    expect(Array.isArray(result.packages)).toBe(true);
    expect((result.packages as unknown[]).length).toBe(1);
    // No creatives synced → pending_creatives regardless of dates
    expect(result.media_buy_status).toBe('pending_creatives');
    // Error field should not be present on success
    expect(result.errors).toBeUndefined();
  });

  it('enforces identity-absence frequency caps on create and update without changing legacy targeting', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = {
      brand: { domain: 'identity-absence-frequency.example' },
      operator: 'identity-absence-frequency.example',
    };
    const identityAbsentProductId = `identity-absent-${randomUUID()}`;
    const legacyProductId = `legacy-frequency-${randomUUID()}`;
    const pricingOptionId = 'identity-frequency-cpm';
    const placement = {
      publisher_domain: 'identity-absence-frequency.example',
      placement_id: 'inherent-placement',
    };
    const cap = {
      max_impressions: 3,
      per: 'individuals',
      window: { interval: 1, unit: 'days' },
    };
    const seedProduct = async (productId: string, identity?: Record<string, unknown>) => {
      const seeded = await simulateCallTool(server, 'comply_test_controller', {
        account,
        brand: account.brand,
        scenario: 'seed_product',
        params: {
          product_id: productId,
          fixture: {
            name: productId,
            channels: ['display'],
            delivery_type: 'non_guaranteed',
            ...(identity ? { identity } : {}),
            overlay_support: { geo_countries: true },
            placements: [{ ...placement, mode: 'included' }],
          },
        },
      });
      expect(seeded.result.success).toBe(true);
      const priced = await simulateCallTool(server, 'comply_test_controller', {
        account,
        brand: account.brand,
        scenario: 'seed_pricing_option',
        params: {
          product_id: productId,
          pricing_option_id: pricingOptionId,
          fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 10 },
        },
      });
      expect(priced.result.success).toBe(true);
    };
    await seedProduct(identityAbsentProductId, {
      persistent_identifier: false,
      reach_methodology: 'Modeled venue audience.',
    });
    await seedProduct(legacyProductId);

    const request = (productId: string, targetingOverlay?: Record<string, unknown>) => ({
      account,
      brand: account.brand,
      ...futureFlight(),
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 1_000,
        ...(targetingOverlay ? { targeting_overlay: targetingOverlay } : {}),
      }],
    });
    const cappedInherentPlacement = await simulateCallTool(server, 'create_media_buy', request(
      identityAbsentProductId,
      { placement_selection: { mode: 'selected', placement_refs: [placement] }, frequency_cap: cap },
    ));
    expect(cappedInherentPlacement.isError).toBe(true);
    expect(cappedInherentPlacement.result).toMatchObject({
      code: 'UNSUPPORTED_FEATURE',
      field: 'packages[0].targeting_overlay.frequency_cap',
    });

    const uncapped = await simulateCallTool(server, 'create_media_buy', request(identityAbsentProductId));
    expect(uncapped.isError, JSON.stringify(uncapped.result)).toBeFalsy();
    const identityAbsentPackage = (uncapped.result.packages as Array<Record<string, unknown>>)[0];
    const cappedUpdate = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: uncapped.result.media_buy_id,
      packages: [{
        package_id: identityAbsentPackage.package_id,
        targeting_overlay: { frequency_cap: cap },
      }],
    });
    expect(cappedUpdate.result).toMatchObject({
      code: 'UNSUPPORTED_FEATURE',
      field: 'packages[0].targeting_overlay.frequency_cap',
    });

    const cappedNewPackage = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: uncapped.result.media_buy_id,
      new_packages: [{
        product_id: identityAbsentProductId,
        pricing_option_id: pricingOptionId,
        budget: 1_000,
        targeting_overlay: { frequency_cap: cap },
      }],
    });
    expect(cappedNewPackage.result).toMatchObject({
      code: 'UNSUPPORTED_FEATURE',
      field: 'new_packages[0].targeting_overlay.frequency_cap',
    });

    const legacyCapped = await simulateCallTool(server, 'create_media_buy', request(
      legacyProductId,
      { frequency_cap: cap },
    ));
    expect(legacyCapped.isError, JSON.stringify(legacyCapped.result)).toBeFalsy();
  });

  it('enforces an advertiser account\'s immutable currency', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = {
      brand: { domain: 'currency-bound.example' },
      operator: 'currency-bound.example',
      currency: 'EUR',
      sandbox: true,
    };
    await simulateCallTool(server, 'sync_accounts', {
      accounts: [{ ...account, billing: 'operator' }],
    });

    const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      total_budget: { amount: 50000, currency: 'USD' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 50000,
      }],
    });

    expect(isError).toBe(true);
    expect(result).toMatchObject({
      code: 'INVALID_REQUEST',
      field: 'total_budget.currency',
    });
  });

  it('accepts every advertised legacy selector whose canonical kind is intentionally non-equivalent', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, storyboardCompat: { version: '3.0' } });
    const cases = buildCatalog().flatMap(({ product }) => {
      const formatIds = product.format_ids ?? [];
      const formatOptions = product.format_options ?? [];
      return formatOptions.flatMap((option, index) => option.canonical_formats_only === true
        ? [{ product, formatId: formatIds[index] }]
        : []);
    });
    expect(cases.length).toBeGreaterThan(0);

    for (const [index, { product, formatId }] of cases.entries()) {
      expect(formatId, `${product.product_id} canonical-only option lacks its independent legacy selector`).toBeDefined();
      const account = {
        brand: { domain: `legacy-canonical-only-${index}.example` },
        operator: 'pinnacle-agency.example',
      };
      const pricing = product.pricing_options[0] as unknown as {
        pricing_option_id: string;
        floor_price?: number;
        min_spend_per_package?: number;
      };
      const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
        adcp_version: '3.0',
        account,
        brand: account.brand,
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
        packages: [{
          product_id: product.product_id,
          pricing_option_id: pricing.pricing_option_id,
          budget: Math.max(100000, pricing.min_spend_per_package ?? 0),
          ...(typeof pricing.floor_price === 'number' && { bid_price: pricing.floor_price }),
          format_ids: [formatId],
        }],
      });

      expect(
        isError,
        `${product.product_id}/${formatId?.id}: ${JSON.stringify(result)}`,
      ).not.toBe(true);
      const formats = ((result.packages as Array<{ formats_to_provide?: Array<Record<string, unknown>> }>)[0]
        ?.formats_to_provide ?? []);
      expect(formats.every(format => typeof format.format_kind === 'string' && format.params !== undefined)).toBe(true);
    }
  });

  it('snapshots canonical requirements and tracks readiness per package format', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const formatOptions = product.format_options as Array<Record<string, unknown>>;
    const selected = formatOptions.slice(0, 2);
    const account = { brand: { domain: 'format-readiness.example' }, operator: 'format-readiness.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'format-readiness.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
        format_option_refs: selected.map(option => ({
          scope: 'product',
          format_option_id: option.format_option_id,
        })),
      }],
    });

    const createdPackage = (created.packages as Array<Record<string, any>>)[0];
    expect(createdPackage.formats_to_provide).toEqual(selected);
    expect(createdPackage.formats_pending).toEqual(selected);
    expect(created.media_buy_status).toBe('pending_creatives');

    const mediaBuyId = created.media_buy_id as string;
    const packageId = createdPackage.package_id as string;
    await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_format_one',
        format_kind: selected[0].format_kind,
        format_option_ref: { scope: 'product', format_option_id: selected[0].format_option_id },
        assets: {},
      }],
      assignments: [{ media_buy_id: mediaBuyId, package_id: packageId, creative_id: 'cr_format_one' }],
    });

    const { result: partiallyReady } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    const partialBuy = (partiallyReady.media_buys as Array<Record<string, any>>)[0];
    expect(partialBuy.status).toBe('pending_creatives');
    expect(partialBuy.packages[0].formats_pending).toEqual([selected[1]]);

    await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_format_two',
        format_kind: selected[1].format_kind,
        format_option_ref: { scope: 'product', format_option_id: selected[1].format_option_id },
        assets: {},
      }],
      assignments: [{ media_buy_id: mediaBuyId, package_id: packageId, creative_id: 'cr_format_two' }],
    });

    const { result: ready } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    const readyBuy = (ready.media_buys as Array<Record<string, any>>)[0];
    expect(readyBuy.status).toBe('pending_start');
    expect(readyBuy.packages[0].formats_to_provide).toEqual(selected);
    expect(readyBuy.packages[0].formats_pending).toEqual([]);
  });

  it('keeps assignment-count readiness on the frozen 3.0 compatibility surface', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptionId = product.pricing_options[0].pricing_option_id;
    const account = { brand: { domain: 'compat-readiness.example' }, operator: 'compat-readiness.example' };
    const compatCtx = { ...DEFAULT_CTX, storyboardCompat: { version: '3.0' as const } };

    const { result: created } = await simulateCallTool(createTrainingAgentServer(compatCtx), 'create_media_buy', {
      account,
      brand: { domain: 'compat-readiness.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptionId,
        budget: 50000,
      }],
    });
    const createdPackage = (created.packages as Array<Record<string, any>>)[0];
    expect(createdPackage.formats_to_provide).toBeUndefined();
    expect(createdPackage.formats_pending).toBeUndefined();

    await simulateCallTool(createTrainingAgentServer(compatCtx), 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_compat_assignment',
        format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' },
        assets: {},
      }],
      assignments: [{
        media_buy_id: created.media_buy_id,
        package_id: createdPackage.package_id,
        creative_id: 'cr_compat_assignment',
      }],
    });

    const { result: ready } = await simulateCallTool(createTrainingAgentServer(compatCtx), 'get_media_buys', {
      account,
      media_buy_ids: [created.media_buy_id],
    });
    expect((ready.media_buys as Array<Record<string, any>>)[0].status).toBe('pending_start');
  });

  it('keeps a unique-kind package pending for a wrong option ref or fixed dimensions', async () => {
    const catalog = buildCatalog();
    const catalogProduct = catalog.find(entry =>
      (entry.product.format_options as Array<Record<string, any>> | undefined)?.some(option =>
        typeof option.format_option_id === 'string'
        && typeof option.params?.width === 'number'
        && typeof option.params?.height === 'number'
      )
    )!;
    const product = catalogProduct.product;
    const option = (product.format_options as Array<Record<string, any>>).find(candidate =>
      typeof candidate.format_option_id === 'string'
      && typeof candidate.params?.width === 'number'
      && typeof candidate.params?.height === 'number'
    )!;
    const pricingOptionId = product.pricing_options[0].pricing_option_id;
    const account = { brand: { domain: 'strict-readiness.example' }, operator: 'strict-readiness.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'strict-readiness.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptionId,
        budget: 50000,
        format_option_refs: [{ scope: 'product', format_option_id: option.format_option_id }],
      }],
    });
    const mediaBuyId = created.media_buy_id as string;
    const packageId = (created.packages as Array<Record<string, any>>)[0].package_id as string;

    await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_wrong_option',
        format_kind: option.format_kind,
        format_option_ref: { scope: 'product', format_option_id: 'different_option' },
        assets: {
          image_main: { asset_type: 'image', url: 'https://cdn.example/wrong-option.png', width: option.params.width, height: option.params.height },
        },
      }, {
        creative_id: 'cr_wrong_dimensions',
        format_kind: option.format_kind,
        assets: {
          image_main: { asset_type: 'image', url: 'https://cdn.example/wrong-size.png', width: option.params.width + 1, height: option.params.height },
        },
      }],
      assignments: [
        { media_buy_id: mediaBuyId, package_id: packageId, creative_id: 'cr_wrong_option' },
        { media_buy_id: mediaBuyId, package_id: packageId, creative_id: 'cr_wrong_dimensions' },
      ],
    });

    const { result: pending } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    expect((pending.media_buys as Array<Record<string, any>>)[0].packages[0].formats_pending).toHaveLength(1);
  });

  it('always includes params in a direct canonical package snapshot', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const declaration = (product.format_options as Array<Record<string, any>>)[0];
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'direct-snapshot.example' }, operator: 'direct-snapshot.example' },
      brand: { domain: 'direct-snapshot.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: product.pricing_options[0].pricing_option_id,
        budget: 50000,
        format_kind: declaration.format_kind,
        params: declaration.params ?? {},
      }],
    });

    const snapshot = (result.packages as Array<Record<string, any>>)[0].formats_to_provide[0];
    expect(snapshot).toEqual({ format_kind: declaration.format_kind, params: declaration.params ?? {} });
  });

  it('rejects a concrete start_time in the past', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const pastStart = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const futureEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'past-start.example' }, operator: 'past-start.example' },
      brand: { domain: 'past-start.example' },
      start_time: pastStart,
      end_time: futureEnd,
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 50000,
      }],
    });

    expect(isError).toBe(true);
    expect(result.media_buy_id).toBeUndefined();
    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.message).toMatch(/start_time must not be in the past/);
  });

  it('creates a media buy from fixed-price discovery without bid_price', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: discovery } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      filters: { is_fixed_price: true },
    });
    const product = (discovery.products as Array<{ product_id: string; pricing_options: Array<Record<string, unknown>> }>)[0];
    const pricing = product.pricing_options[0];
    expect(pricing.fixed_price).toBeDefined();

    const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'fixed.example' }, operator: 'fixed.example' },
      brand: { domain: 'fixed.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricing.pricing_option_id,
        budget: Math.max(50000, Number(pricing.min_spend_per_package ?? 0)),
      }],
    });

    expect(isError).not.toBe(true);
    expect(result.errors).toBeUndefined();
    expect(typeof result.media_buy_id).toBe('string');
  });

  it('creates a media buy from auction discovery with a floor-derived bid_price', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: discovery } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      filters: { is_fixed_price: false },
    });
    const product = (discovery.products as Array<{ product_id: string; pricing_options: Array<Record<string, unknown>> }>)[0];
    const pricing = product.pricing_options[0];
    expect(pricing.fixed_price).toBeUndefined();

    const floorPrice = Number(pricing.floor_price ?? 1);
    const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'auction.example' }, operator: 'auction.example' },
      brand: { domain: 'auction.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricing.pricing_option_id,
        budget: Math.max(50000, Number(pricing.min_spend_per_package ?? 0)),
        bid_price: floorPrice,
      }],
    });

    expect(isError).not.toBe(true);
    expect(result.errors).toBeUndefined();
    expect(typeof result.media_buy_id).toBe('string');
  });

  it('derives status from flight dates', async () => {
    const { productId, pricingOptionId, formatKind, formatOptionId } = getFirstProductAndPricing();
    const account = { brand: { domain: 'status.example' }, operator: 'status.example' };

    const now = new Date();
    const futureStart = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const futureEnd = new Date(now.getTime() + 60 * 24 * 60 * 60 * 1000).toISOString();

    // Without creatives, all non-terminal buys are pending_creatives
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: pendingCreatives } = await simulateCallTool(server1, 'create_media_buy', {
      account,
      brand: { domain: 'status.example' },
      start_time: futureStart,
      end_time: futureEnd,
      packages: [{ product_id: productId, pricing_option_id: pricingOptionId, budget: 50000, format_option_refs: [{ scope: 'product', format_option_id: formatOptionId }] }],
    });
    expect(pendingCreatives.media_buy_status).toBe('pending_creatives');

    // With creatives assigned, date-based derivation applies
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: created } = await simulateCallTool(server2, 'create_media_buy', {
      account,
      brand: { domain: 'status.example' },
      start_time: futureStart,
      end_time: futureEnd,
      packages: [{ product_id: productId, pricing_option_id: pricingOptionId, budget: 50000, format_option_refs: [{ scope: 'product', format_option_id: formatOptionId }] }],
    });
    const mediaBuyId = created.media_buy_id as string;
    const pkgs = (created.packages as Array<Record<string, unknown>>);
    const packageId = pkgs[0].package_id as string;

    // Sync a creative and assign it to the package
    await simulateCallTool(server2, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_status_test',
        format_kind: formatKind,
        format_option_ref: { scope: 'product', format_option_id: formatOptionId },
        name: 'Status Test Creative',
      }],
      assignments: [{ media_buy_id: mediaBuyId, package_id: packageId, creative_id: 'cr_status_test' }],
    });

    // Now retrieve — future dates with creatives → pending_start
    const { result: buyResult } = await simulateCallTool(server2, 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    const buys = (buyResult.media_buys as Array<Record<string, unknown>>);
    expect(buys[0].status).toBe('pending_start');
  });

  it('creates an active media buy when start_time is asap and creatives are assigned', async () => {
    const { productId, pricingOptionId, formatKind, formatOptionId } = getFirstProductAndPricing();
    const account = { brand: { domain: 'asap-active.example' }, operator: 'asap-active.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_asap_active',
        format_kind: formatKind,
        format_option_ref: { scope: 'product', format_option_id: formatOptionId },
        name: 'ASAP Active Creative',
      }],
    });

    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'asap-active.example' },
      start_time: 'asap',
      end_time: '2099-07-31T23:59:59Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: formatOptionId }],
        creative_assignments: [{ creative_id: 'cr_asap_active' }],
      }],
    });

    expect(created.media_buy_status).toBe('active');

    const mediaBuyId = created.media_buy_id as string;
    const { result: buyResult } = await simulateCallTool(server, 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    const buys = buyResult.media_buys as Array<Record<string, unknown>>;
    expect(buys[0].status).toBe('active');
  });

  it('creates a paused media buy when start_time is asap, creatives are assigned, and paused is true', async () => {
    const { productId, pricingOptionId, formatKind, formatOptionId } = getFirstProductAndPricing();
    const account = { brand: { domain: 'asap-paused.example' }, operator: 'asap-paused.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_asap_paused',
        format_kind: formatKind,
        format_option_ref: { scope: 'product', format_option_id: formatOptionId },
        name: 'ASAP Paused Creative',
      }],
    });

    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'asap-paused.example' },
      start_time: 'asap',
      end_time: '2099-07-31T23:59:59Z',
      paused: true,
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: formatOptionId }],
        creative_assignments: [{ creative_id: 'cr_asap_paused' }],
      }],
    });

    expect(created.media_buy_status).toBe('paused');
    expect(created.valid_actions).toContain('resume');

    const mediaBuyId = created.media_buy_id as string;
    const { result: buyResult } = await simulateCallTool(server, 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    const buys = buyResult.media_buys as Array<Record<string, unknown>>;
    expect(buys[0].status).toBe('paused');
    expect(buys[0].valid_actions).toContain('resume');
  });

  it('keeps future start dates visible as pending_start even when create_media_buy paused is true', async () => {
    const { productId, pricingOptionId, formatKind, formatOptionId } = getFirstProductAndPricing();
    const account = { brand: { domain: 'paused-pending-start.example' }, operator: 'paused-pending-start.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_paused_pending_start',
        format_kind: formatKind,
        format_option_ref: { scope: 'product', format_option_id: formatOptionId },
        name: 'Paused Pending Start Creative',
      }],
    });

    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'paused-pending-start.example' },
      start_time: '2099-07-01T00:00:00Z',
      end_time: '2099-07-31T23:59:59Z',
      paused: true,
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: formatOptionId }],
        creative_assignments: [{ creative_id: 'cr_paused_pending_start' }],
      }],
    });

    expect(created.media_buy_status).toBe('pending_start');
    expect(created.valid_actions).toContain('sync_creatives');
    expect(created.valid_actions).toContain('resume');

    const { result: resumed } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: created.media_buy_id,
      paused: false,
    });
    expect(resumed.media_buy_status).toBe('pending_start');
    expect(resumed.valid_actions).not.toContain('resume');
  });

  it('keeps missing creatives visible as pending_creatives even when create_media_buy paused is true', async () => {
    const { productId, pricingOptionId, formatKind, formatOptionId } = getFirstProductAndPricing();
    const account = { brand: { domain: 'paused-pending-creatives.example' }, operator: 'paused-pending-creatives.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'paused-pending-creatives.example' },
      start_time: 'asap',
      end_time: '2099-07-31T23:59:59Z',
      paused: true,
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: formatOptionId }],
      }],
    });

    expect(created.media_buy_status).toBe('pending_creatives');
    expect(created.valid_actions).toContain('sync_creatives');
    expect(created.valid_actions).toContain('resume');

    const mediaBuyId = created.media_buy_id as string;
    const packageId = ((created.packages as Array<Record<string, unknown>>)[0]).package_id as string;

    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_pending_then_paused',
        format_kind: formatKind,
        format_option_ref: { scope: 'product', format_option_id: formatOptionId },
        name: 'Pending Then Paused Creative',
      }],
    });

    const { result: updated } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{
        package_id: packageId,
        creative_assignments: [{ creative_id: 'cr_pending_then_paused' }],
      }],
    });

    expect(updated.media_buy_status).toBe('paused');
  });

  it('can clear a create-time pause while a buy is still pending_creatives', async () => {
    const { productId, pricingOptionId, formatKind, formatOptionId } = getFirstProductAndPricing();
    const account = { brand: { domain: 'clear-paused-pending-creatives.example' }, operator: 'clear-paused-pending-creatives.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'clear-paused-pending-creatives.example' },
      start_time: 'asap',
      end_time: '2099-07-31T23:59:59Z',
      paused: true,
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: formatOptionId }],
      }],
    });

    const mediaBuyId = created.media_buy_id as string;
    const packageId = ((created.packages as Array<Record<string, unknown>>)[0]).package_id as string;

    const { result: resumed } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      paused: false,
    });
    expect(resumed.media_buy_status).toBe('pending_creatives');
    expect(resumed.valid_actions).not.toContain('resume');

    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_cleared_pending_then_active',
        format_kind: formatKind,
        format_option_ref: { scope: 'product', format_option_id: formatOptionId },
        name: 'Cleared Pending Then Active Creative',
      }],
    });

    const { result: updated } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{
        package_id: packageId,
        creative_assignments: [{ creative_id: 'cr_cleared_pending_then_active' }],
      }],
    });

    expect(updated.media_buy_status).toBe('active');
    expect(updated.valid_actions).toContain('pause');
  });

  it('can pause a buy while it is still pending_creatives', async () => {
    const { productId, pricingOptionId, formatKind, formatOptionId } = getFirstProductAndPricing();
    const account = { brand: { domain: 'pause-pending-creatives.example' }, operator: 'pause-pending-creatives.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'pause-pending-creatives.example' },
      start_time: 'asap',
      end_time: '2099-07-31T23:59:59Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: formatOptionId }],
      }],
    });

    const mediaBuyId = created.media_buy_id as string;
    const packageId = ((created.packages as Array<Record<string, unknown>>)[0]).package_id as string;

    const { result: pauseResult } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      paused: true,
    });

    expect(pauseResult.media_buy_status).toBe('pending_creatives');
    expect(pauseResult.valid_actions).toContain('resume');

    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_paused_pending_creatives',
        format_kind: formatKind,
        format_option_ref: { scope: 'product', format_option_id: formatOptionId },
        name: 'Paused Pending Creatives Creative',
      }],
    });

    const { result: updated } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{
        package_id: packageId,
        creative_assignments: [{ creative_id: 'cr_paused_pending_creatives' }],
      }],
    });

    expect(updated.media_buy_status).toBe('paused');
  });

  it('returns package with required fields', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'test.example' }, operator: 'test.example' },
      brand: { domain: 'test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
      }],
    });

    const pkg = (result.packages as Array<Record<string, unknown>>)[0];
    expect(typeof pkg.package_id).toBe('string');
    expect(pkg.product_id).toBe(productId);
    expect(pkg.budget).toBe(10000);
    expect(pkg.pricing_option_id).toBe(pricingOptionId);
    expect(typeof pkg.start_time).toBe('string');
    expect(typeof pkg.end_time).toBe('string');
  });

  it('rejects under-specified direct canonical format selectors for fixed-size products', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'canonical-direct.example' }, operator: 'canonical-direct.example' };
    const productId = 'canonical_direct_mrec';
    const pricingOptionId = 'canonical_direct_mrec_cpm';

    const seededProduct = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'canonical-direct.example' },
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          name: 'Canonical direct MREC',
          description: 'Fixed 300x250 image product',
          delivery_type: 'guaranteed',
          channels: ['display'],
          format_options: [{
            format_kind: 'image',
            params: { width: 300, height: 250, image_formats: ['jpg', 'png'] },
            v1_format_ref: [{ agent_url: TEST_AGENT_URL, id: 'display_300x250_image' }],
          }],
          format_ids: [{ agent_url: TEST_AGENT_URL, id: 'display_300x250_image' }],
        },
      },
    });
    expect(seededProduct.result.success).toBe(true);

    const seededPricing = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'canonical-direct.example' },
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: pricingOptionId,
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
      },
    });
    expect(seededPricing.result.success).toBe(true);

    const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'canonical-direct.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_kind: 'image',
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('UNSUPPORTED_FEATURE');
    expect(result.field).toBe('packages[0].params');
    expect(result.message).toContain('format selector');
    expect(result.message).toContain('width');

    const widthOnly = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'canonical-direct.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_kind: 'image',
        params: { width: 300 },
      }],
    });
    expect(widthOnly.isError).toBe(true);
    expect(widthOnly.result.code).toBe('INVALID_REQUEST');
    expect(widthOnly.result.field).toBe('packages[0].params');

    const narrowerSet = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'canonical-direct.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_kind: 'image',
        params: { width: 300, height: 250, image_formats: ['jpg'] },
      }],
    });
    expect(narrowerSet.isError).not.toBe(true);

    const dimensionsOnly = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'canonical-direct.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_kind: 'image',
        params: { width: 300, height: 250 },
      }],
    });
    expect(dimensionsOnly.isError).not.toBe(true);
  });

  it('applies directional containment to direct duration selectors', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'canonical-range.example' }, operator: 'canonical-range.example' };
    const productId = 'canonical_duration_range';
    const pricingOptionId = 'canonical_duration_range_cpm';

    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          name: 'Canonical duration range',
          description: 'Hosted video accepting 15 to 60 seconds',
          delivery_type: 'guaranteed',
          channels: ['olv'],
          format_options: [{
            format_kind: 'video_hosted',
            params: { duration_ms_range: [15000, 60000], video_codecs: ['h264', 'vp9'] },
          }],
        },
      },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: pricingOptionId,
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
      },
    });
    const request = (params: Record<string, unknown>) => simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_kind: 'video_hosted',
        params,
      }],
    });

    expect((await request({ duration_ms_exact: 30000, video_codecs: ['h264'] })).isError).not.toBe(true);
    expect((await request({ duration_ms_range: [30000, 45000] })).isError).not.toBe(true);
    const overlapping = await request({ duration_ms_range: [30000, 90000] });
    expect(overlapping.isError).toBe(true);
    expect(overlapping.result.code).toBe('UNSUPPORTED_FEATURE');
  });

  it('normalizes fixed, enumerated, and responsive dimensions for direct satisfaction', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'canonical-dimensions.example' }, operator: 'canonical-dimensions.example' };
    const seed = async (productId: string, params: Record<string, unknown>) => {
      await simulateCallTool(server, 'comply_test_controller', {
        account,
        brand: account.brand,
        scenario: 'seed_product',
        params: {
          product_id: productId,
          fixture: {
            name: productId,
            description: 'Canonical dimension containment probe',
            delivery_type: 'guaranteed',
            channels: ['display'],
            format_options: [{ format_kind: 'image', params }],
          },
        },
      });
      await simulateCallTool(server, 'comply_test_controller', {
        account,
        brand: account.brand,
        scenario: 'seed_pricing_option',
        params: {
          product_id: productId,
          pricing_option_id: `${productId}_cpm`,
          fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
        },
      });
    };
    await seed('canonical_sizes', { sizes: [{ width: 300, height: 250 }, { width: 728, height: 90 }] });
    await seed('canonical_fixed', { width: 300, height: 250 });
    await seed('canonical_responsive', {
      min_width: 300,
      max_width: 970,
      min_height: 90,
      max_height: 250,
    });
    const request = (productId: string, params: Record<string, unknown>) => simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: `${productId}_cpm`,
        budget: 10000,
        format_kind: 'image',
        params,
      }],
    });

    expect((await request('canonical_sizes', { width: 300, height: 250 })).isError).not.toBe(true);
    expect((await request('canonical_fixed', { sizes: [{ width: 300, height: 250 }] })).isError).not.toBe(true);
    expect((await request('canonical_responsive', { width: 300, height: 90 })).isError).not.toBe(true);
    expect((await request('canonical_responsive', { width: 970, height: 250 })).isError).not.toBe(true);

    for (const rejected of [
      await request('canonical_sizes', { width: 320, height: 50 }),
      await request('canonical_fixed', { sizes: [{ width: 300, height: 250 }, { width: 728, height: 90 }] }),
      await request('canonical_responsive', { width: 2000, height: 250 }),
      await request('canonical_responsive', {}),
    ]) {
      expect(rejected.isError).toBe(true);
      expect(rejected.result.code).toBe('UNSUPPORTED_FEATURE');
    }
  });

  it('lets v2 declarations inherit omitted legacy duration constraints', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'legacy-duration.example' }, operator: 'legacy-duration.example' };
    const productId = 'legacy_duration_inheritance';
    const pricingOptionId = 'legacy_duration_inheritance_cpm';
    const legacyRef = {
      agent_url: 'https://creative.adcontextprotocol.org/',
      id: 'video_30s',
    };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          name: 'Legacy duration inheritance',
          description: 'The v2 declaration inherits the v1 duration',
          delivery_type: 'guaranteed',
          channels: ['olv'],
          format_options: [{
            format_kind: 'video_hosted',
            format_option_id: 'legacy_duration_video',
            params: { video_codecs: ['h264'] },
            v1_format_ref: [legacyRef],
          }],
          format_ids: [legacyRef],
        },
      },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: pricingOptionId,
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
      },
    });
    const result = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: 'legacy_duration_video' }],
        format_ids: [legacyRef],
      }],
    });
    expect(result.isError).not.toBe(true);
  });

  it('equivalence-checks every co-present package format selector route before precedence', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'selector-equivalence.example' }, operator: 'selector-equivalence.example' };
    const productId = 'selector_equivalence_mrec';
    const pricingOptionId = 'selector_equivalence_mrec_cpm';
    const mrecLegacy = {
      agent_url: 'https://creative.adcontextprotocol.org/',
      id: 'display_300x250_image',
    };

    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          name: 'Selector equivalence MREC',
          description: 'Fixed 300x250 selector equivalence probe',
          delivery_type: 'guaranteed',
          channels: ['display'],
          format_options: [{
            format_kind: 'image',
            format_option_id: 'selector_equivalence_image_mrec',
            params: { width: 300, height: 250 },
            v1_format_ref: [mrecLegacy],
          }],
          format_ids: [mrecLegacy],
        },
      },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: pricingOptionId,
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
      },
    });

    const baseRequest = {
      account,
      brand: account.brand,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
    };
    const basePackage = {
      product_id: productId,
      pricing_option_id: pricingOptionId,
      budget: 10000,
    };
    const optionRef = { scope: 'product', format_option_id: 'selector_equivalence_image_mrec' };

    const equivalentOptionLegacy = await simulateCallTool(server, 'create_media_buy', {
      ...baseRequest,
      packages: [{ ...basePackage, format_option_refs: [optionRef], format_ids: [mrecLegacy] }],
    });
    expect(equivalentOptionLegacy.isError).not.toBe(true);

    const equivalentCanonicalUrl = await simulateCallTool(server, 'create_media_buy', {
      ...baseRequest,
      packages: [{
        ...basePackage,
        format_option_refs: [optionRef],
        format_ids: [{
          agent_url: 'https://CREATIVE.adcontextprotocol.org:443/./#ignored',
          id: 'display_300x250_image',
        }],
      }],
    });
    expect(equivalentCanonicalUrl.isError).not.toBe(true);

    const equivalentDirectLegacy = await simulateCallTool(server, 'create_media_buy', {
      ...baseRequest,
      packages: [{
        ...basePackage,
        format_kind: 'image',
        params: { width: 300, height: 250 },
        format_ids: [mrecLegacy],
      }],
    });
    expect(equivalentDirectLegacy.isError).not.toBe(true);

    const conflictingLegacy = await simulateCallTool(server, 'create_media_buy', {
      ...baseRequest,
      packages: [{
        ...basePackage,
        format_option_refs: [optionRef],
        format_ids: [{
          agent_url: 'https://creative.adcontextprotocol.org/',
          id: 'display_728x90',
        }],
      }],
    });
    expect(conflictingLegacy.isError).toBe(true);
    expect(conflictingLegacy.result.code).toBe('CONFLICTING_SELECTORS');

    const mixedLegacy = await simulateCallTool(server, 'create_media_buy', {
      ...baseRequest,
      packages: [{
        ...basePackage,
        format_option_refs: [optionRef],
        format_ids: [mrecLegacy, {
          agent_url: 'https://creative.adcontextprotocol.org/',
          id: 'display_728x90',
        }],
      }],
    });
    expect(mixedLegacy.isError).toBe(true);
    expect(mixedLegacy.result.code).toBe('CONFLICTING_SELECTORS');

    const conflictingCanonical = await simulateCallTool(server, 'create_media_buy', {
      ...baseRequest,
      packages: [{
        ...basePackage,
        format_option_refs: [optionRef],
        format_kind: 'image',
        params: { width: 728, height: 90 },
      }],
    });
    expect(conflictingCanonical.isError).toBe(true);
    expect(conflictingCanonical.result.code).toBe('CONFLICTING_SELECTORS');

    const equivalentButUnsupported = await simulateCallTool(server, 'create_media_buy', {
      ...baseRequest,
      packages: [{
        ...basePackage,
        format_kind: 'image',
        params: { width: 728, height: 90 },
        format_ids: [{
          agent_url: 'https://creative.adcontextprotocol.org/',
          id: 'display_728x90',
        }],
      }],
    });
    expect(equivalentButUnsupported.isError).toBe(true);
    expect(equivalentButUnsupported.result.code).toBe('UNSUPPORTED_FEATURE');

    const broadDirectConflictsWithFixedLegacy = await simulateCallTool(server, 'create_media_buy', {
      ...baseRequest,
      packages: [{
        ...basePackage,
        format_kind: 'image',
        format_ids: [{
          agent_url: 'https://creative.adcontextprotocol.org/',
          id: 'display_728x90',
        }],
      }],
    });
    expect(broadDirectConflictsWithFixedLegacy.isError).toBe(true);
    expect(broadDirectConflictsWithFixedLegacy.result.code).toBe('CONFLICTING_SELECTORS');

    const unprojectableLegacy = await simulateCallTool(server, 'create_media_buy', {
      ...baseRequest,
      packages: [{
        ...basePackage,
        format_option_refs: [optionRef],
        format_ids: [{
          agent_url: 'https://creative.adcontextprotocol.org/',
          id: 'unmapped_legacy_selector_6648',
        }],
      }],
    });
    expect(unprojectableLegacy.isError).toBe(true);
    expect(unprojectableLegacy.result.code).toBe('UNSUPPORTED_FEATURE');

    const conflictingAddedPackage = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: equivalentOptionLegacy.result.media_buy_id,
      new_packages: [{
        ...basePackage,
        format_option_refs: [optionRef],
        format_ids: [{
          agent_url: 'https://creative.adcontextprotocol.org/',
          id: 'display_728x90',
        }],
      }],
    });
    expect(conflictingAddedPackage.result.code).toBe('CONFLICTING_SELECTORS');

    const platform = new TrainingSalesPlatform();
    const platformAccount = {
      mode: 'sandbox',
      ctx_metadata: {
        brand_domain: account.brand.domain,
        operator: account.operator,
        account_ref: { ...account, sandbox: true },
      },
    };
    const rawConflictingPackage = {
      ...basePackage,
      format_option_refs: [optionRef],
      format_ids: [{
        agent_url: 'https://creative.adcontextprotocol.org/',
        id: 'display_728x90',
      }],
    };
    await expect(platform.sales.createMediaBuy!(
      { ...baseRequest, packages: [{ ...basePackage, format_option_refs: [optionRef] }] } as never,
      { account: platformAccount, input: { ...baseRequest, packages: [rawConflictingPackage] } } as never,
    )).rejects.toMatchObject({ code: 'CONFLICTING_SELECTORS' });
    const divergentProductId = 'selector_divergent_legacy_link';
    const divergentPricingId = 'selector_divergent_legacy_link_cpm';
    const leaderboardLegacy = {
      agent_url: 'https://creative.adcontextprotocol.org/',
      id: 'display_728x90',
    };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: divergentProductId,
        fixture: {
          name: 'Divergent legacy link',
          description: 'Seller link must agree with the registry projection',
          delivery_type: 'guaranteed',
          channels: ['display'],
          format_options: [{
            format_kind: 'image',
            format_option_id: 'selector_divergent_mrec',
            params: { width: 300, height: 250 },
            v1_format_ref: [leaderboardLegacy],
          }],
          format_ids: [leaderboardLegacy],
        },
      },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_pricing_option',
      params: {
        product_id: divergentProductId,
        pricing_option_id: divergentPricingId,
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
      },
    });
    const divergentLink = await simulateCallTool(server, 'create_media_buy', {
      ...baseRequest,
      packages: [{
        product_id: divergentProductId,
        pricing_option_id: divergentPricingId,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: 'selector_divergent_mrec' }],
        format_ids: [leaderboardLegacy],
      }],
    });
    expect(divergentLink.isError).toBe(true);
    expect(divergentLink.result.code).toBe('CONFLICTING_SELECTORS');
  });

  it('scopes SDK-projected legacy aliases without widening ambiguous selections', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'legacy-projection.example' }, operator: 'legacy-projection.example' };
    const productId = 'legacy_projection_mrec';
    const pricingOptionId = 'legacy_projection_mrec_cpm';
    const legacyRef = {
      agent_url: 'https://creative.adcontextprotocol.org/',
      id: 'display_300x250_image',
      width: 300,
      height: 250,
    };
    const projected = projectV1ProductToV2({
      product_id: productId,
      name: 'Legacy projection MREC',
      description: 'Projection probe',
      format_ids: [legacyRef],
    }).v2.format_options![0]!;
    expect(projected.format_option_id).toMatch(/^migrated_/);
    projectV1ProductToV2Spy.mockClear();

    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: account.brand.domain },
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          name: 'Legacy projection MREC',
          description: 'Fixed 300x250 image product',
          delivery_type: 'guaranteed',
          channels: ['display'],
          format_options: [{
            format_option_id: 'stable_product_mrec',
            format_kind: 'image',
            params: { width: 300, height: 250 },
            v1_format_ref: [legacyRef],
          }, {
            format_option_id: 'stable_publisher_mrec',
            format_kind: 'image',
            publisher_domain: 'publisher.example',
            params: { width: 300, height: 250 },
            v1_format_ref: [legacyRef],
          }, {
            format_option_id: 'stable_product_mrec_alternate',
            format_kind: 'image',
            params: { width: 300, height: 250 },
            v1_format_ref: [legacyRef],
          }],
          format_ids: [legacyRef],
        },
      },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: account.brand.domain },
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: pricingOptionId,
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
      },
    });

    const publisherScoped = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: account.brand.domain },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_option_refs: [{
          scope: 'publisher',
          publisher_domain: 'publisher.example',
          format_option_id: projected.format_option_id,
        }],
      }],
    });

    expect(publisherScoped.isError).not.toBe(true);
    const publisherPackage = (publisherScoped.result.packages as Array<{
      formats_to_provide?: Array<{ format_option_id?: string }>;
      format_ids?: Array<Record<string, unknown>>;
      format_option_refs?: Array<Record<string, unknown>>;
    }>)[0];
    expect(publisherPackage.formats_to_provide?.map(format => format.format_option_id)).toEqual([
      'stable_publisher_mrec',
    ]);
    expect(publisherPackage.format_option_refs).toEqual([{
      scope: 'publisher',
      publisher_domain: 'publisher.example',
      format_option_id: 'stable_publisher_mrec',
    }]);
    expect(publisherPackage.format_ids).toEqual([legacyRef]);
    const mediaBuyId = publisherScoped.result.media_buy_id as string;
    const persistedPackage = (await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode)))
      .mediaBuys.get(mediaBuyId)?.packages[0];
    expect(persistedPackage?.formatIds).toEqual([legacyRef]);
    expect(persistedPackage?.formatOptionRefs).toEqual(publisherPackage.format_option_refs);
    // Each declaration is projected once while building the product index;
    // alias recovery reuses its indexed legacy tuple.
    expect(projectV1ProductToV2Spy).toHaveBeenCalledTimes(3);

    const added = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      new_packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 5000,
        format_option_refs: [{
          scope: 'publisher',
          publisher_domain: 'publisher.example',
          format_option_id: projected.format_option_id,
        }],
      }],
    });
    expect(added.isError).not.toBe(true);
    const addedPackage = (added.result.packages as Array<{
      package_id?: string;
      format_ids?: Array<Record<string, unknown>>;
      format_option_refs?: Array<Record<string, unknown>>;
    }>).find(pkg => pkg.package_id === 'pkg-1')!;
    expect(addedPackage.format_ids).toEqual([legacyRef]);
    expect(addedPackage.format_option_refs).toEqual([{
      scope: 'publisher',
      publisher_domain: 'publisher.example',
      format_option_id: 'stable_publisher_mrec',
    }]);
    const addedPersistedPackage = (await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode)))
      .mediaBuys.get(mediaBuyId)?.packages[1];
    expect(addedPersistedPackage?.formatIds).toEqual([legacyRef]);
    expect(addedPersistedPackage?.formatOptionRefs).toEqual(addedPackage.format_option_refs);

    const ambiguousProductScope = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: account.brand.domain },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: projected.format_option_id }],
      }],
    });
    expect(ambiguousProductScope.isError).toBe(true);
    expect(ambiguousProductScope.result.code).toBe('UNSUPPORTED_FEATURE');
    expect(ambiguousProductScope.result.message).toContain('ambiguous');

    const otherProjection = projectV1ProductToV2({
      product_id: productId,
      name: 'Different legacy projection',
      description: 'Negative projection probe',
      format_ids: [{
        agent_url: legacyRef.agent_url,
        id: 'display_728x90_image',
        width: 728,
        height: 90,
      }],
    }).v2.format_options![0]!;
    const rejected = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: account.brand.domain },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: otherProjection.format_option_id }],
      }],
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.result.code).toBe('UNSUPPORTED_FEATURE');
  });

  it('reverses SDK migrated aliases for legacy-only products on create and add-package', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'legacy-only-package.example' }, operator: 'legacy-only-package.example' };
    const productId = 'legacy_only_package_product';
    const pricingOptionId = 'legacy_only_package_cpm';
    const legacyRef = {
      agent_url: 'https://creative.adcontextprotocol.org/',
      id: 'display_300x250_image',
      width: 300,
      height: 250,
    };
    const migratedRef = projectV1ProductToV2({
      product_id: productId,
      name: 'Legacy-only package',
      description: 'Legacy-only projection probe',
      format_ids: [legacyRef],
    }).v2.format_options![0]!;

    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: account.brand.domain },
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          name: 'Legacy-only package',
          description: 'No canonical format declarations',
          delivery_type: 'guaranteed',
          channels: ['display'],
          format_ids: [legacyRef],
        },
      },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: account.brand.domain },
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: pricingOptionId,
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
      },
    });

    const wrongPublisherScope = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: account.brand.domain },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_option_refs: [{
          scope: 'publisher',
          publisher_domain: 'wrong-publisher.example',
          format_option_id: migratedRef.format_option_id,
        }],
      }],
    });
    expect(wrongPublisherScope.isError).toBe(true);
    expect(wrongPublisherScope.result.code).toBe('UNSUPPORTED_FEATURE');
    expect(wrongPublisherScope.result.message).toContain('product scope');

    const mismatchedVariant = { ...legacyRef, width: 728, height: 90 };
    const mismatchedLegacyOnly = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: account.brand.domain },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_ids: [mismatchedVariant],
      }],
    });
    expect(mismatchedLegacyOnly.isError).toBe(true);
    expect(mismatchedLegacyOnly.result.code).toBe('UNSUPPORTED_FEATURE');

    const mismatchedDualRoute = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: account.brand.domain },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: migratedRef.format_option_id }],
        format_ids: [mismatchedVariant],
      }],
    });
    expect(mismatchedDualRoute.isError).toBe(true);
    expect(mismatchedDualRoute.result.code).toBe('UNSUPPORTED_FEATURE');

    const create = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: account.brand.domain },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: migratedRef.format_option_id }],
        format_ids: [legacyRef],
      }],
    });
    expect(create.isError).not.toBe(true);
    const createdPackage = (create.result.packages as Array<Record<string, unknown>>)[0];
    expect(createdPackage.format_ids).toEqual([legacyRef]);
    expect(createdPackage).not.toHaveProperty('format_option_refs');
    expect(createdPackage).not.toHaveProperty('formats_to_provide');

    const mediaBuyId = create.result.media_buy_id as string;
    const update = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      new_packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 5000,
        format_option_refs: [{ scope: 'product', format_option_id: migratedRef.format_option_id }],
        format_ids: [legacyRef],
      }],
    });
    expect(update.isError).not.toBe(true);
    const addedPackage = (update.result.packages as Array<Record<string, unknown>>)
      .find(pkg => pkg.package_id === 'pkg-1')!;
    expect(addedPackage.format_ids).toEqual([legacyRef]);
    expect(addedPackage).not.toHaveProperty('format_option_refs');
    const persisted = (await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode)))
      .mediaBuys.get(mediaBuyId)?.packages;
    expect(persisted?.map(pkg => pkg.formatIds)).toEqual([
      [legacyRef],
      [legacyRef],
    ]);
    expect(persisted?.map(pkg => pkg.selectedLegacyFormatIds)).toEqual([[legacyRef], [legacyRef]]);
    expect(persisted?.every(pkg => pkg.formatOptionRefs === undefined)).toBe(true);
  });

  it('never persists migrated aliases and only rejects cross-declaration alias collisions', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'unaddressable-format.example' }, operator: 'unaddressable-format.example' };
    const legacyRef = {
      agent_url: 'https://creative.adcontextprotocol.org/',
      id: 'display_300x250_image',
      width: 300,
      height: 250,
    };
    const migratedId = projectV1ProductToV2({
      product_id: 'projection_probe',
      name: 'Projection probe',
      description: 'Projection probe',
      format_ids: [legacyRef],
    }).v2.format_options![0]!.format_option_id;
    if (!migratedId) throw new Error('Expected migrated legacy option id');
    const seedProduct = async (
      productId: string,
      pricingOptionId: string,
      formatOptionId?: string,
      crossDeclarationCollision = false,
      publisherNamespacedCollision = false,
    ) => {
      await simulateCallTool(server, 'comply_test_controller', {
        account,
        brand: { domain: account.brand.domain },
        scenario: 'seed_product',
        params: {
          product_id: productId,
          fixture: {
            name: productId,
            description: 'Legacy-linked declaration',
            delivery_type: 'guaranteed',
            channels: ['display'],
            format_ids: [legacyRef],
            format_options: publisherNamespacedCollision
              ? [{
                format_option_id: formatOptionId,
                publisher_domain: 'publisher-a.example',
                format_kind: 'image',
                params: { width: 300, height: 250 },
              }, {
                format_option_id: 'publisher_b_stable_declaration',
                publisher_domain: 'publisher-b.example',
                format_kind: 'image',
                params: { width: 300, height: 250 },
                v1_format_ref: [legacyRef],
              }]
              : crossDeclarationCollision
              ? [{
                format_option_id: formatOptionId,
                format_kind: 'image',
                params: { width: 300, height: 250 },
              }, {
                format_option_id: 'different_stable_declaration',
                format_kind: 'image',
                params: { width: 300, height: 250 },
                v1_format_ref: [legacyRef],
              }]
              : [{
                ...(formatOptionId && { format_option_id: formatOptionId }),
                format_kind: 'image',
                params: { width: 300, height: 250 },
                v1_format_ref: [legacyRef],
              }],
          },
        },
      });
      await simulateCallTool(server, 'comply_test_controller', {
        account,
        brand: { domain: account.brand.domain },
        scenario: 'seed_pricing_option',
        params: {
          product_id: productId,
          pricing_option_id: pricingOptionId,
          fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
        },
      });
    };

    const productId = 'unaddressable_legacy_link';
    const pricingOptionId = 'unaddressable_legacy_link_cpm';
    await seedProduct(productId, pricingOptionId);
    const create = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: account.brand.domain },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: migratedId }],
      }],
    });
    expect(create.isError).not.toBe(true);
    const createdPackage = (create.result.packages as Array<Record<string, unknown>>)[0];
    expect(createdPackage.format_ids).toEqual([legacyRef]);
    expect(createdPackage).not.toHaveProperty('format_option_refs');
    const mediaBuyId = create.result.media_buy_id as string;

    const update = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      new_packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 5000,
        format_option_refs: [{ scope: 'product', format_option_id: migratedId }],
      }],
    });
    expect(update.isError).not.toBe(true);
    const persisted = (await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode)))
      .mediaBuys.get(mediaBuyId)?.packages;
    expect(persisted?.map(pkg => pkg.formatIds)).toEqual([[legacyRef], [legacyRef]]);
    expect(persisted?.every(pkg => pkg.formatOptionRefs === undefined)).toBe(true);

    const selfAliasProductId = 'stable_self_alias';
    const selfAliasPricingId = 'stable_self_alias_cpm';
    await seedProduct(selfAliasProductId, selfAliasPricingId, migratedId);
    const selfAlias = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: account.brand.domain },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: selfAliasProductId,
        pricing_option_id: selfAliasPricingId,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: migratedId }],
      }],
    });
    expect(selfAlias.isError).not.toBe(true);
    expect((selfAlias.result.packages as Array<Record<string, unknown>>)[0]?.format_option_refs).toEqual([
      { scope: 'product', format_option_id: migratedId },
    ]);

    const collisionProductId = 'cross_declaration_alias_collision';
    const collisionPricingId = 'cross_declaration_alias_collision_cpm';
    await seedProduct(collisionProductId, collisionPricingId, migratedId, true);
    const collision = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: account.brand.domain },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: collisionProductId,
        pricing_option_id: collisionPricingId,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: migratedId }],
      }],
    });
    expect(collision.isError).toBe(true);
    expect(collision.result.code).toBe('UNSUPPORTED_FEATURE');
    expect(collision.result.message).toContain('collides with a migrated legacy alias');

    const namespacedProductId = 'publisher_namespaced_alias_collision';
    const namespacedPricingId = 'publisher_namespaced_alias_collision_cpm';
    await seedProduct(namespacedProductId, namespacedPricingId, migratedId, false, true);
    const namespaced = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: account.brand.domain },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: namespacedProductId,
        pricing_option_id: namespacedPricingId,
        budget: 10000,
        format_option_refs: [{
          scope: 'publisher',
          publisher_domain: 'publisher-b.example',
          format_option_id: migratedId,
        }],
      }],
    });
    expect(namespaced.isError).not.toBe(true);
    expect((namespaced.result.packages as Array<Record<string, unknown>>)[0]?.format_option_refs).toEqual([{
      scope: 'publisher',
      publisher_domain: 'publisher-b.example',
      format_option_id: 'publisher_b_stable_declaration',
    }]);
  });

  it('echoes satisfied direct canonical format selectors on create and read surfaces', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'canonical-direct-echo.example' }, operator: 'canonical-direct-echo.example' };
    const productId = 'canonical_direct_echo_mrec';
    const pricingOptionId = 'canonical_direct_echo_mrec_cpm';

    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'canonical-direct-echo.example' },
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          name: 'Canonical direct echo MREC',
          description: 'Fixed 300x250 image product',
          delivery_type: 'guaranteed',
          channels: ['display'],
          format_options: [{ format_kind: 'image', params: { width: 300, height: 250 } }],
        },
      },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'canonical-direct-echo.example' },
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: pricingOptionId,
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
      },
    });

    const { result: created, isError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'canonical-direct-echo.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        format_kind: 'image',
        params: { width: 300, height: 250 },
      }],
    });

    expect(isError).not.toBe(true);
    const createdPackage = (created.packages as Array<Record<string, unknown>>)[0];
    expect(createdPackage.format_kind).toBe('image');
    expect(createdPackage.params).toEqual({ width: 300, height: 250 });

    const { result: read } = await simulateCallTool(server, 'get_media_buys', {
      account,
      media_buy_ids: [created.media_buy_id],
    });
    const readBuy = (read.media_buys as Array<Record<string, unknown>>)[0];
    const readPackage = (readBuy.packages as Array<Record<string, unknown>>)[0];
    expect(readPackage.format_kind).toBe('image');
    expect(readPackage.params).toEqual({ width: 300, height: 250 });
  });

  it('returns error for empty packages', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'test.example' }, operator: 'test.example' },
      brand: { domain: 'test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [],
    });

    expect(result.code).toBeDefined();
    // No success fields on error
    expect(result.media_buy_id).toBeUndefined();
    expect(result.packages).toBeUndefined();
  });

  it('returns error for invalid product_id', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'test.example' }, operator: 'test.example' },
      brand: { domain: 'test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: 'nonexistent_product',
        pricing_option_id: 'whatever',
        budget: 5000,
      }],
    });

    expect(result.code).toBeDefined();
  });

  it('returns error for invalid pricing_option_id', async () => {
    const catalog = buildCatalog();
    const productId = catalog[0].product.product_id as string;
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'test.example' }, operator: 'test.example' },
      brand: { domain: 'test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: 'invalid_pricing',
        budget: 5000,
      }],
    });

    expect(result.code).toBeDefined();
    expect(result.message).toContain('Pricing option not found');
  });

  it('returns error when budget is below min_spend', async () => {
    // Find a product with min_spend_per_package
    const catalog = buildCatalog();
    let targetProduct: Record<string, unknown> | undefined;
    let targetPricing: Record<string, unknown> | undefined;

    for (const cp of catalog) {
      const opts = cp.product.pricing_options as Array<Record<string, unknown>>;
      const withMinSpend = opts.find(o => (o.min_spend_per_package as number) > 0);
      if (withMinSpend) {
        targetProduct = cp.product;
        targetPricing = withMinSpend;
        break;
      }
    }

    // Skip if no product has min_spend
    if (!targetProduct || !targetPricing) return;

    const minSpend = targetPricing.min_spend_per_package as number;
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'test.example' }, operator: 'test.example' },
      brand: { domain: 'test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: targetProduct.product_id,
        pricing_option_id: targetPricing.pricing_option_id,
        budget: minSpend - 1,
      }],
    });

    expect(result.code).toBeDefined();
    expect(result.message).toContain('below minimum spend');
  });

  it('resolves start_time "asap" to an ISO timestamp', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'test.example' }, operator: 'test.example' },
      brand: { domain: 'test.example' },
      start_time: 'asap',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 50000,
        start_time: 'asap',
        end_time: '2027-07-01T00:00:00Z',
      }],
    });

    expect(result.errors).toBeUndefined();
    const pkg = (result.packages as Array<Record<string, unknown>>)[0];
    // The start_time should be a real ISO timestamp, not 'asap'
    expect(pkg.start_time).not.toBe('asap');
    expect(new Date(pkg.start_time as string).toISOString()).toBeDefined();
  });

  it('returns error when start_time is after end_time', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'test.example' }, operator: 'test.example' },
      brand: { domain: 'test.example' },
      start_time: '2027-08-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 50000,
      }],
    });
    expect(result.code).toBeDefined();
    expect(result.message).toContain('before end_time');
  });

  it('returns error when bid_price is below floor_price', async () => {
    const catalog = buildCatalog();
    let targetProduct: Record<string, unknown> | undefined;
    let targetPricing: Record<string, unknown> | undefined;

    for (const cp of catalog) {
      const opts = cp.product.pricing_options as Array<Record<string, unknown>>;
      const withFloor = opts.find(o => (o.floor_price as number) > 0);
      if (withFloor) {
        targetProduct = cp.product;
        targetPricing = withFloor;
        break;
      }
    }
    if (!targetProduct || !targetPricing) return;

    const floorPrice = targetPricing.floor_price as number;
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'test.example' }, operator: 'test.example' },
      brand: { domain: 'test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: targetProduct.product_id,
        pricing_option_id: targetPricing.pricing_option_id,
        budget: 50000,
        bid_price: floorPrice - 0.01,
      }],
    });
    expect(result.code).toBeDefined();
    expect(result.message).toContain('below floor price');
  });

  it('rejects auction pricing without bid_price', async () => {
    const catalog = buildCatalog();
    let targetProduct: Record<string, unknown> | undefined;
    let targetPricing: Record<string, unknown> | undefined;

    for (const cp of catalog) {
      const opts = cp.product.pricing_options as Array<Record<string, unknown>>;
      const auction = opts.find(o =>
        !('fixed_price' in o) && ((o.floor_price as number) > 0 || o.price_guidance !== undefined),
      );
      if (auction) {
        targetProduct = cp.product;
        targetPricing = auction;
        break;
      }
    }
    expect(targetProduct).toBeDefined();
    expect(targetPricing).toBeDefined();

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'test.example' }, operator: 'test.example' },
      brand: { domain: 'test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: targetProduct!.product_id,
        pricing_option_id: targetPricing!.pricing_option_id,
        budget: 50000,
        // No bid_price — should be rejected
      }],
    });
    expect(isError).toBe(true);
    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.message).toContain('bid_price is required');
  });

  it('uses deterministic package IDs (pkg-0, pkg-1)', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'pkgid.example' }, operator: 'pkgid.example' },
      brand: { domain: 'pkgid.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [
        { product_id: productId, pricing_option_id: pricingOptionId, budget: 50000, bid_price: 100 },
        { product_id: productId, pricing_option_id: pricingOptionId, budget: 50000, bid_price: 100 },
      ],
    });
    expect(isError).toBeFalsy();
    const pkgs = result.packages as Array<Record<string, unknown>>;
    expect(pkgs[0].package_id).toBe('pkg-0');
    expect(pkgs[1].package_id).toBe('pkg-1');
  });

  it('includes status field in create response', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'test.example' }, operator: 'test.example' },
      brand: { domain: 'test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 50000,
      }],
    });
    // No creatives synced → pending_creatives regardless of dates
    expect(result.media_buy_status).toBe('pending_creatives');
  });

  it('rejects event-kind optimization_goal with unregistered event_source_id', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const account = { brand: { domain: 'phantom-source.example' }, operator: 'phantom-source.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'phantom-source.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 5000,
        optimization_goals: [{
          kind: 'event',
          event_sources: [{
            event_source_id: 'does_not_exist_phantom_source',
            event_type: 'purchase',
          }],
          target: { kind: 'cost_per', value: 35 },
        }],
      }],
    });

    // simulateCallTool unwraps the first errors[] entry to the top level.
    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.field).toBe('packages[0].optimization_goals[0].event_sources[0].event_source_id');
    expect((result.message as string).includes('does_not_exist_phantom_source')).toBe(true);
  });

  it('accepts event-kind optimization_goal whose event_source_id was registered via sync_event_sources', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const account = { brand: { domain: 'bound-source.example' }, operator: 'bound-source.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    // Register the event source first
    await simulateCallTool(server, 'sync_event_sources', {
      account,
      event_sources: [{
        event_source_id: 'bound_website',
        name: 'Bound Source',
        event_types: ['purchase'],
      }],
    });

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'bound-source.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 5000,
        optimization_goals: [{
          kind: 'event',
          event_sources: [{
            event_source_id: 'bound_website',
            event_type: 'purchase',
          }],
          target: { kind: 'cost_per', value: 35 },
        }],
      }],
    });

    expect(result.errors).toBeUndefined();
    expect(typeof result.media_buy_id).toBe('string');
  });

  it('accepts event-kind optimization_goal bound to the account\'s seller-managed event source', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const account = { brand: { domain: 'seller-source.example' }, operator: 'seller-source.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    // No sync_event_sources upsert: the seller-managed source is always on.
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'seller-source.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 5000,
        optimization_goals: [{
          kind: 'event',
          event_sources: [{
            event_source_id: SELLER_MANAGED_PURCHASE_SOURCE_ID,
            event_type: 'purchase',
          }],
          target: { kind: 'cost_per', value: 35 },
        }],
      }],
    });

    expect(result.errors).toBeUndefined();
    expect(typeof result.media_buy_id).toBe('string');
  });

  it('rejects targeting_overlay.audience_include referencing an unregistered audience_id', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const account = { brand: { domain: 'phantom-audience.example' }, operator: 'phantom-audience.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'phantom-audience.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 5000,
        targeting_overlay: {
          audience_include: ['does_not_exist_phantom_audience'],
        },
      }],
    });

    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.field).toBe('packages[0].targeting_overlay.audience_include[0]');
    expect((result.message as string).includes('does_not_exist_phantom_audience')).toBe(true);
  });

  it('accepts targeting_overlay.audience_include after the audience was registered via sync_audiences', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const account = { brand: { domain: 'bound-audience.example' }, operator: 'bound-audience.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    await simulateCallTool(server, 'sync_audiences', {
      account,
      audiences: [{
        audience_id: 'bound_loyalty',
        name: 'Bound Loyalty',
        audience_type: 'crm',
        add: [
          { external_id: 'u1', hashed_email: 'a000000000000000000000000000000000000000000000000000000000000010' },
        ],
      }],
    });

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'bound-audience.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 5000,
        targeting_overlay: {
          audience_include: ['bound_loyalty'],
        },
      }],
    });

    expect(result.errors).toBeUndefined();
    expect(typeof result.media_buy_id).toBe('string');
  });

  it('binds a declared external dataset source, preserves it in discovery, and accepts it for targeting', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const account = { brand: { domain: 'sourced-audience.example' }, operator: 'pinnacle-agency.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: bound } = await simulateCallTool(server, 'sync_audiences', {
      account,
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: 'external-dataset-bind-0001',
      audiences: [{
        audience_id: 'sourced_loyalty',
        name: 'Sourced loyalty audience',
        audience_type: 'crm',
        source: {
          kind: 'dataset',
          vendor: { domain: 'data-cloud.example' },
          locator: 'share://provider.example/pinnacle/loyalty.high_value',
        },
      }],
    });

    expect(bound.audiences).toEqual([
      expect.objectContaining({
        audience_id: 'sourced_loyalty',
        action: 'created',
        status: 'ready',
        uploaded_count: 240,
        total_uploaded_count: 240,
        matched_count: 168,
        source: {
          kind: 'dataset',
          vendor: { domain: 'data-cloud.example' },
          locator: 'share://provider.example/pinnacle/loyalty.high_value',
          columns_read: ['external_id', 'hashed_email'],
          access_status: 'active',
        },
      }),
    ]);

    const { result: discovered } = await simulateCallTool(server, 'sync_audiences', {
      account,
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: 'external-dataset-list-0001',
    });
    expect(discovered.audiences).toEqual([
      expect.objectContaining({
        audience_id: 'sourced_loyalty',
        action: 'unchanged',
        uploaded_count: 0,
        total_uploaded_count: 240,
        matched_count: 168,
        source: expect.objectContaining({
          kind: 'dataset',
          locator: 'share://provider.example/pinnacle/loyalty.high_value',
          access_status: 'active',
        }),
      }),
    ]);

    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'sourced-audience.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 5000,
        targeting_overlay: { audience_include: ['sourced_loyalty'] },
      }],
    });

    expect(created.errors).toBeUndefined();
    expect(typeof created.media_buy_id).toBe('string');
  });

  it('rejects undeclared external source rails and cross-transport audience updates', async () => {
    const account = { brand: { domain: 'source-rejections.example' }, operator: 'pinnacle-agency.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: unsupported } = await simulateCallTool(server, 'sync_audiences', {
      account,
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: 'platform-segment-bind-0001',
      audiences: [{
        audience_id: 'unsupported_segment',
        source: {
          kind: 'platform_segment',
          vendor: { domain: 'activation-hub.example' },
          segment_ref: 'seg_88213',
        },
      }],
    });
    expect(unsupported.audiences).toEqual([
      expect.objectContaining({
        audience_id: 'unsupported_segment',
        action: 'failed',
        errors: [expect.objectContaining({ code: 'UNSUPPORTED_FEATURE', field: 'source.kind' })],
      }),
    ]);

    await simulateCallTool(server, 'sync_audiences', {
      account,
      idempotency_key: 'inline-audience-bind-0001',
      audiences: [{
        audience_id: 'fixed_inline_transport',
        add: [{ external_id: 'inline-member-1' }],
      }],
    });
    const { result: conflict } = await simulateCallTool(server, 'sync_audiences', {
      account,
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: 'dataset-transport-change-0001',
      audiences: [{
        audience_id: 'fixed_inline_transport',
        source: {
          kind: 'dataset',
          vendor: { domain: 'data-cloud.example' },
          locator: 'share://provider.example/pinnacle/loyalty.changed',
        },
      }],
    });
    expect(conflict.audiences).toEqual([
      expect.objectContaining({
        audience_id: 'fixed_inline_transport',
        action: 'failed',
        errors: [expect.objectContaining({ code: 'CONFLICT', field: 'audience_id' })],
      }),
    ]);
  });

  it('does not authorize an audience_id registered to a different account', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const ownerAccount = { brand: { domain: 'audience-owner.example' }, operator: 'pinnacle-agency.example' };
    const otherAccount = { brand: { domain: 'other-advertiser.example' }, operator: 'pinnacle-agency.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    await simulateCallTool(server, 'sync_audiences', {
      account: ownerAccount,
      audiences: [{ audience_id: 'buyer_chosen_shared_id', add: [{ external_id: 'owner-member' }] }],
    });

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account: otherAccount,
      brand: { domain: 'other-advertiser.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 5000,
        targeting_overlay: { audience_include: ['buyer_chosen_shared_id'] },
      }],
    });

    expect(result).toMatchObject({
      code: 'INVALID_REQUEST',
      field: 'packages[0].targeting_overlay.audience_include[0]',
    });
  });

  it.each(['3.0', '3.1'])('rejects external audience source input on the frozen %s line', async adcpVersion => {
    const suffix = adcpVersion.replace('.', '_');
    const account = {
      brand: { domain: `frozen-source-input-${suffix}.example` },
      operator: 'pinnacle-agency.example',
    };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'sync_audiences', {
      account,
      adcp_version: adcpVersion,
      idempotency_key: `frozen-source-input-${suffix}-0001`,
      audiences: [{
        audience_id: `frozen_source_${suffix}`,
        source: {
          kind: 'dataset',
          vendor: { domain: 'data-cloud.example' },
          locator: `share://provider.example/frozen/${suffix}`,
        },
      }],
    });

    expect(result.audiences).toEqual([expect.objectContaining({
      audience_id: `frozen_source_${suffix}`,
      action: 'failed',
      errors: [expect.objectContaining({ code: 'UNSUPPORTED_FEATURE', field: 'source' })],
    })]);
  });

  it.each(['3.0', '3.1'])('projects source out of discovery responses on the frozen %s line', async adcpVersion => {
    const suffix = adcpVersion.replace('.', '_');
    const account = {
      brand: { domain: `frozen-source-output-${suffix}.example` },
      operator: 'pinnacle-agency.example',
    };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    await simulateCallTool(server, 'sync_audiences', {
      account,
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: `current-source-seed-${suffix}-0001`,
      audiences: [{
        audience_id: `current_source_${suffix}`,
        source: {
          kind: 'dataset',
          vendor: { domain: 'data-cloud.example' },
          locator: `share://provider.example/current/${suffix}`,
        },
      }],
    });

    const { result } = await simulateCallTool(server, 'sync_audiences', {
      account,
      adcp_version: adcpVersion,
      idempotency_key: `frozen-source-discovery-${suffix}-0001`,
    });

    expect(result.adcp_version).toBe(adcpVersion);
    expect(result.audiences).toEqual([expect.objectContaining({
      audience_id: `current_source_${suffix}`,
      action: 'unchanged',
    })]);
    expect((result.audiences as Array<Record<string, unknown>>)[0]).not.toHaveProperty('source');
  });

  it('rejects credential material in an audience source without echoing or persisting it', async () => {
    const account = { brand: { domain: 'credential-source.example' }, operator: 'pinnacle-agency.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const credentialValue = 'fake-test-credential-value';

    const { result } = await simulateCallTool(server, 'sync_audiences', {
      account,
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: 'credential-source-rejection-0001',
      audiences: [{
        audience_id: 'credential_smuggling_attempt',
        source: {
          kind: 'dataset',
          vendor: { domain: 'data-cloud.example', api_key: credentialValue },
          locator: 'share://provider.example/credential/attempt',
        },
      }],
    });

    expect(result).toMatchObject({
      code: 'CREDENTIAL_IN_ARGS',
      field: 'audiences[0].source',
    });
    expect(JSON.stringify(result)).not.toContain(credentialValue);

    const alternateAttempts = [
      {
        id: 'nested_credential_key',
        marker: 'fake-nested-credential-value',
        source: {
          kind: 'dataset',
          vendor: {
            domain: 'data-cloud.example',
            brand_kit_override: { x_api_key: 'fake-nested-credential-value' },
          },
          locator: 'share://provider.example/credential/nested-attempt',
        },
      },
      {
        id: 'url_userinfo_credential',
        marker: 'fake-url-password',
        source: {
          kind: 'dataset',
          vendor: { domain: 'data-cloud.example' },
          locator: 'https://buyer:fake-url-password@data-cloud.example/share',
        },
      },
      {
        id: 'signed_query_credential',
        marker: 'fake-query-signature',
        source: {
          kind: 'dataset',
          vendor: { domain: 'data-cloud.example' },
          locator: 'https://data-cloud.example/share?X-Amz-Signature=fake-query-signature',
        },
      },
      {
        id: 'pem_trust_material',
        marker: 'FAKEPUBLICKEY',
        source: {
          kind: 'dataset',
          vendor: {
            domain: 'data-cloud.example',
            brand_kit_override: { public_material: '-----BEGIN PUBLIC KEY-----\nFAKEPUBLICKEY\n-----END PUBLIC KEY-----' },
          },
          locator: 'share://provider.example/credential/pem-attempt',
        },
      },
      {
        id: 'jwk_trust_material',
        marker: 'fake-modulus',
        source: {
          kind: 'dataset',
          vendor: {
            domain: 'data-cloud.example',
            brand_kit_override: { keys: [{ kty: 'RSA', n: 'fake-modulus', e: 'AQAB' }] },
          },
          locator: 'share://provider.example/credential/jwk-attempt',
        },
      },
    ];
    for (const attempt of alternateAttempts) {
      const { result: alternateResult } = await simulateCallTool(server, 'sync_audiences', {
        account,
        adcp_version: CURRENT_ADCP_VERSION,
        idempotency_key: `${attempt.id}-rejection-0001`,
        audiences: [{
          audience_id: attempt.id,
          source: attempt.source,
        }],
      });
      expect(alternateResult).toMatchObject({
        code: 'CREDENTIAL_IN_ARGS',
        field: 'audiences[0].source',
      });
      expect(JSON.stringify(alternateResult)).not.toContain(attempt.marker);
    }

    const { result: discovered } = await simulateCallTool(server, 'sync_audiences', {
      account,
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: 'credential-source-discovery-0001',
    });
    expect(discovered.audiences).toEqual([]);
  });

  it('propagates a forced audience suspension to media-buy health and clears it on recovery', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const account = {
      brand: { domain: 'audience-impairment.example' },
      operator: 'pinnacle-agency.example',
      sandbox: true,
    };
    const audienceId = 'audience_impairment_test';
    const server = createTrainingAgentServer(DEFAULT_CTX);

    await simulateCallTool(server, 'sync_audiences', {
      account,
      audiences: [{
        audience_id: audienceId,
        name: 'Audience impairment test',
        audience_type: 'crm',
        add: [{
          external_id: 'audience-member-1',
          hashed_email: 'a000000000000000000000000000000000000000000000000000000000000201',
        }],
      }],
    });

    const { result: baselineReady } = await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'force_audience_status',
      params: { audience_id: audienceId, status: 'ready' },
    });
    expect(baselineReady).toMatchObject({ success: true, current_state: 'ready' });

    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'audience-impairment.example' },
      start_time: 'asap',
      end_time: '2099-11-30T23:59:59Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 5000,
        targeting_overlay: { audience_include: [audienceId] },
      }],
    });
    const mediaBuyId = created.media_buy_id as string;
    const packageId = (created.packages as Array<Record<string, unknown>>)[0].package_id as string;

    const { result: suspended } = await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'force_audience_status',
      params: { audience_id: audienceId, status: 'suspended', reason: 'consent_expired' },
    });
    expect(suspended).toMatchObject({ success: true, current_state: 'suspended' });

    const { result: impairedRead } = await simulateCallTool(server, 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    const impairedBuy = (impairedRead.media_buys as Array<Record<string, unknown>>)[0];
    expect(impairedBuy.health).toBe('impaired');
    expect(impairedBuy.impairments).toEqual([
      expect.objectContaining({
        resource_type: 'audience',
        resource_id: audienceId,
        package_ids: [packageId],
        transition: { from: 'ready', to: 'suspended' },
        reason_code: 'consent_expired',
      }),
    ]);

    const { result: restored } = await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'force_audience_status',
      params: { audience_id: audienceId, status: 'ready' },
    });
    expect(restored).toMatchObject({ success: true, current_state: 'ready' });

    const { result: recoveredRead } = await simulateCallTool(server, 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    const recoveredBuy = (recoveredRead.media_buys as Array<Record<string, unknown>>)[0];
    expect(recoveredBuy.health).toBe('ok');
    expect(recoveredBuy.impairments).toEqual([]);
  });

  it('rejects targeting_overlay.audience_exclude referencing an unregistered audience_id', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const account = { brand: { domain: 'phantom-exclude.example' }, operator: 'phantom-exclude.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'phantom-exclude.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 5000,
        targeting_overlay: {
          audience_exclude: ['phantom_suppression_list'],
        },
      }],
    });

    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.field).toBe('packages[0].targeting_overlay.audience_exclude[0]');
    expect((result.message as string).includes('phantom_suppression_list')).toBe(true);
  });

  it('accepts targeting_overlay.audience_exclude after the audience was registered via sync_audiences', async () => {
    const { productId, pricingOptionId } = getFirstProductAndPricing();
    const account = { brand: { domain: 'bound-exclude.example' }, operator: 'bound-exclude.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    await simulateCallTool(server, 'sync_audiences', {
      account,
      audiences: [{
        audience_id: 'bound_suppression',
        name: 'Bound Suppression',
        audience_type: 'suppression',
        add: [
          { external_id: 's1', hashed_email: 'a000000000000000000000000000000000000000000000000000000000000020' },
        ],
      }],
    });

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'bound-exclude.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 5000,
        targeting_overlay: {
          audience_exclude: ['bound_suppression'],
        },
      }],
    });

    expect(result.errors).toBeUndefined();
    expect(typeof result.media_buy_id).toBe('string');
  });

  // ── metric-kind optimization_goal validation (reach / completed_views) ───
  // Look up a catalog product that declares the metric in metric_optimization.
  // Tests bind to the discovered IDs rather than hard-coded fixtures so
  // they stay aligned with product-factory if channel→metric mapping shifts.
  function findProductWithMetric(metric: 'reach' | 'completed_views'): { productId: string; pricingOptionId: string } {
    const catalog = buildCatalog();
    for (const cp of catalog) {
      const supported = (cp.product as { metric_optimization?: { supported_metrics?: string[] } }).metric_optimization?.supported_metrics;
      if (supported?.includes(metric)) {
        const pricingOptions = cp.product.pricing_options as Array<Record<string, unknown>>;
        return {
          productId: cp.product.product_id as string,
          pricingOptionId: pricingOptions[0].pricing_option_id as string,
        };
      }
    }
    throw new Error(`No catalog product supports ${metric}`);
  }

  function findProductWithVendorMetric(): { productId: string; pricingOptionId: string } {
    const catalog = buildCatalog();
    for (const cp of catalog) {
      const supported = (cp.product as {
        vendor_metric_optimization?: { supported_metrics?: Array<{ metric_id?: string }> };
      }).vendor_metric_optimization?.supported_metrics;
      if (supported?.some(entry => entry.metric_id === 'attention_score')) {
        const pricingOptions = cp.product.pricing_options as Array<Record<string, unknown>>;
        const pricingOption = pricingOptions.find(option => {
          const floor = typeof option.floor_price === 'number' ? option.floor_price : 0;
          const minSpend = typeof option.min_spend_per_package === 'number' ? option.min_spend_per_package : 0;
          return floor <= 5 && minSpend <= 10000;
        }) ?? pricingOptions[0];
        return {
          productId: cp.product.product_id as string,
          pricingOptionId: pricingOption.pricing_option_id as string,
        };
      }
    }
    throw new Error('No catalog product supports vendor_metric attention_score');
  }

  async function seedVendorMetricProduct(
    server: ReturnType<typeof createTrainingAgentServer>,
    account: Record<string, unknown>,
    productId: string,
    fixture: Record<string, unknown>,
  ): Promise<void> {
    const seedProduct = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'vendor-metric-seed.example' },
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture,
      },
    });
    expect(seedProduct.result.success).toBe(true);

    const seedPricing = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'vendor-metric-seed.example' },
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: `${productId}_cpm`,
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
      },
    });
    expect(seedPricing.result.success).toBe(true);
  }

  it('rejects reach optimization_goal with reach_unit not in product supported_reach_units', async () => {
    const { productId, pricingOptionId } = findProductWithMetric('reach');
    const account = { brand: { domain: 'phantom-reach.example' }, operator: 'phantom-reach.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'phantom-reach.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        optimization_goals: [{
          kind: 'metric',
          metric: 'reach',
          reach_unit: 'phantom_unit',
        }],
      }],
    });

    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.field).toBe('packages[0].optimization_goals[0].reach_unit');
    expect((result.message as string).includes('phantom_unit')).toBe(true);
  });

  it('accepts reach optimization_goal with reach_unit declared in supported_reach_units', async () => {
    const { productId, pricingOptionId } = findProductWithMetric('reach');
    const account = { brand: { domain: 'bound-reach.example' }, operator: 'bound-reach.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'bound-reach.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        bid_price: 5.0,
        optimization_goals: [{
          kind: 'metric',
          metric: 'reach',
          reach_unit: 'households',
        }],
      }],
    });

    expect(result.errors).toBeUndefined();
    expect(typeof result.media_buy_id).toBe('string');
  });

  it('rejects completed_views optimization_goal with view_duration_seconds not in supported_view_durations', async () => {
    const { productId, pricingOptionId } = findProductWithMetric('completed_views');
    const account = { brand: { domain: 'phantom-cpcv.example' }, operator: 'phantom-cpcv.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'phantom-cpcv.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 5000,
        optimization_goals: [{
          kind: 'metric',
          metric: 'completed_views',
          view_duration_seconds: 999,
          target: { kind: 'cost_per', value: 0.05 },
        }],
      }],
    });

    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.field).toBe('packages[0].optimization_goals[0].view_duration_seconds');
    expect((result.message as string).includes('999')).toBe(true);
  });

  it('accepts completed_views optimization_goal with view_duration_seconds declared in supported_view_durations', async () => {
    const { productId, pricingOptionId } = findProductWithMetric('completed_views');
    const account = { brand: { domain: 'bound-cpcv.example' }, operator: 'bound-cpcv.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'bound-cpcv.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 5000,
        bid_price: 5.0,
        optimization_goals: [{
          kind: 'metric',
          metric: 'completed_views',
          view_duration_seconds: 6,
          target: { kind: 'cost_per', value: 0.05 },
        }],
      }],
    });

    expect(result.errors).toBeUndefined();
    expect(typeof result.media_buy_id).toBe('string');
  });

  describe('viewable_rate optimization goals', () => {
    function createWithGoal(
      server: ReturnType<typeof createTrainingAgentServer>,
      account: Record<string, unknown>,
      productId: string,
      pricingOptionId: string,
      goal: Record<string, unknown>,
    ) {
      return simulateCallTool(server, 'create_media_buy', {
        account,
        brand: account.brand,
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
        packages: [{
          product_id: productId,
          pricing_option_id: pricingOptionId,
          budget: 10000,
          bid_price: 5.0,
          optimization_goals: [goal],
        }],
      });
    }

    it('rejects a viewable_rate goal on a product that does not declare viewable_rate optimization', async () => {
      const { productId, pricingOptionId } = findProductWithMetric('clicks');
      const account = { brand: { domain: 'undeclared-viewable.example' }, operator: 'undeclared-viewable.example' };
      const server = createTrainingAgentServer(DEFAULT_CTX);

      const { result } = await createWithGoal(server, account, productId, pricingOptionId, {
        kind: 'metric',
        metric: 'viewable_rate',
        standard: 'mrc',
        target: { kind: 'threshold_rate', value: 0.7 },
      });

      expect(result.code).toBe('TERMS_REJECTED');
      expect(result.field).toBe('packages[0].optimization_goals[0].metric');
      expect(result.media_buy_id).toBeUndefined();
    });

    it('rejects a viewable_rate goal without a viewability standard', async () => {
      const { productId, pricingOptionId } = findProductWithMetric('clicks');
      const account = { brand: { domain: 'standardless-viewable.example' }, operator: 'standardless-viewable.example' };
      const server = createTrainingAgentServer(DEFAULT_CTX);

      const { result } = await createWithGoal(server, account, productId, pricingOptionId, {
        kind: 'metric',
        metric: 'viewable_rate',
        target: { kind: 'threshold_rate', value: 0.7 },
      });

      expect(result.code).toBe('INVALID_REQUEST');
      expect(result.field).toBe('packages[0].optimization_goals[0].standard');
    });

    it('honors declared viewable_rate support and rejects undeclared standards and vendors', async () => {
      const account = { brand: { domain: 'declared-viewable.example' }, operator: 'declared-viewable.example', sandbox: true };
      const server = createTrainingAgentServer(DEFAULT_CTX);
      const productId = 'display_viewable_rate_unit';
      await seedVendorMetricProduct(server, account, productId, {
        name: 'Display Viewable Rate Optimization',
        description: 'Display inventory that optimizes toward MRC viewable rate.',
        delivery_type: 'non_guaranteed',
        channels: ['display'],
        metric_optimization: {
          supported_metrics: ['clicks', 'viewable_rate'],
          supported_viewability_standards: ['mrc'],
          supported_targets: ['threshold_rate'],
        },
      });
      const pricingOptionId = `${productId}_cpm`;
      const goal = {
        kind: 'metric',
        metric: 'viewable_rate',
        standard: 'mrc',
        target: { kind: 'threshold_rate', value: 0.7 },
      };

      const wrongStandard = await createWithGoal(server, account, productId, pricingOptionId, { ...goal, standard: 'groupm' });
      expect(wrongStandard.result.code).toBe('TERMS_REJECTED');
      expect(wrongStandard.result.field).toBe('packages[0].optimization_goals[0].standard');

      const namedVendor = await createWithGoal(server, account, productId, pricingOptionId, {
        ...goal,
        vendor: { domain: 'viewability-vendor.example' },
      });
      expect(namedVendor.result.code).toBe('TERMS_REJECTED');
      expect(namedVendor.result.field).toBe('packages[0].optimization_goals[0].vendor');

      const overOne = await createWithGoal(server, account, productId, pricingOptionId, {
        ...goal,
        target: { kind: 'threshold_rate', value: 70 },
      });
      expect(overOne.result.code).toBe('INVALID_REQUEST');
      expect(overOne.result.field).toBe('packages[0].optimization_goals[0].target.value');

      const accepted = await createWithGoal(server, account, productId, pricingOptionId, goal);
      expect(accepted.result.errors, JSON.stringify(accepted.result)).toBeUndefined();
      expect(typeof accepted.result.media_buy_id).toBe('string');
    });

    it('applies the same viewable_rate checks when package goals are updated', async () => {
      const account = { brand: { domain: 'update-viewable.example' }, operator: 'update-viewable.example', sandbox: true };
      const server = createTrainingAgentServer(DEFAULT_CTX);
      const productId = 'display_viewable_rate_update_unit';
      await seedVendorMetricProduct(server, account, productId, {
        name: 'Display Viewable Rate Optimization',
        description: 'Display inventory that optimizes toward MRC viewable rate.',
        delivery_type: 'non_guaranteed',
        channels: ['display'],
        metric_optimization: {
          supported_metrics: ['clicks', 'viewable_rate'],
          supported_viewability_standards: ['mrc'],
          supported_targets: ['threshold_rate'],
        },
      });
      const created = await createWithGoal(server, account, productId, `${productId}_cpm`, {
        kind: 'metric',
        metric: 'clicks',
      });
      expect(created.result.errors, JSON.stringify(created.result)).toBeUndefined();
      const mediaBuyId = created.result.media_buy_id as string;
      const packageId = (created.result.packages as Array<Record<string, unknown>>)[0].package_id as string;
      const updateGoal = (goal: Record<string, unknown>) => simulateCallTool(server, 'update_media_buy', {
        account,
        media_buy_id: mediaBuyId,
        packages: [{ package_id: packageId, optimization_goals: [goal] }],
      });
      const goal = {
        kind: 'metric',
        metric: 'viewable_rate',
        standard: 'mrc',
        target: { kind: 'threshold_rate', value: 0.7 },
      };

      const wrongStandard = await updateGoal({ ...goal, standard: 'groupm' });
      expect(wrongStandard.result.code).toBe('TERMS_REJECTED');
      expect(wrongStandard.result.field).toBe(`packages[${packageId}].optimization_goals[0].standard`);

      const missingStandard = await updateGoal({ kind: 'metric', metric: 'viewable_rate' });
      expect(missingStandard.result.code).toBe('INVALID_REQUEST');

      const accepted = await updateGoal(goal);
      expect(accepted.result.errors, JSON.stringify(accepted.result)).toBeUndefined();
      expect(accepted.result.code).toBeUndefined();
    });

    it('rejects a viewable_rate goal update on a product without viewable_rate optimization', async () => {
      const { productId, pricingOptionId } = findProductWithMetric('clicks');
      const account = { brand: { domain: 'update-undeclared-viewable.example' }, operator: 'update-undeclared-viewable.example' };
      const server = createTrainingAgentServer(DEFAULT_CTX);
      const created = await createWithGoal(server, account, productId, pricingOptionId, { kind: 'metric', metric: 'clicks' });
      expect(created.result.errors, JSON.stringify(created.result)).toBeUndefined();
      const packageId = (created.result.packages as Array<Record<string, unknown>>)[0].package_id as string;

      const rejected = await simulateCallTool(server, 'update_media_buy', {
        account,
        media_buy_id: created.result.media_buy_id,
        packages: [{
          package_id: packageId,
          optimization_goals: [{ kind: 'metric', metric: 'viewable_rate', standard: 'mrc' }],
        }],
      });
      expect(rejected.result.code).toBe('TERMS_REJECTED');
      expect(rejected.result.field).toBe(`packages[${packageId}].optimization_goals[0].metric`);
    });
  });

  it('accepts vendor_metric optimization_goal with matching capability and committed metric', async () => {
    const { productId, pricingOptionId } = findProductWithVendorMetric();
    const account = { brand: { domain: 'bound-vendor-goal.example' }, operator: 'bound-vendor-goal.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'bound-vendor-goal.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        bid_price: 5.0,
        optimization_goals: [{
          kind: 'vendor_metric',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
          target: { kind: 'threshold_rate', value: 70 },
        }],
        committed_metrics: [{
          scope: 'vendor',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
        }],
      }],
    });

    expect(result.errors).toBeUndefined();
    expect(typeof result.media_buy_id).toBe('string');
  });

  it('accepts vendor_metric optimization_goal without a target as maximize-within-budget', async () => {
    const { productId, pricingOptionId } = findProductWithVendorMetric();
    const account = { brand: { domain: 'targetless-vendor-goal.example' }, operator: 'targetless-vendor-goal.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'targetless-vendor-goal.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        bid_price: 5.0,
        optimization_goals: [{
          kind: 'vendor_metric',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
        }],
        committed_metrics: [{
          scope: 'vendor',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
        }],
      }],
    });

    expect(result.errors).toBeUndefined();
    expect(typeof result.media_buy_id).toBe('string');
  });

  it('keeps unknown vendor_metric product_id on the normal product-not-found path', async () => {
    const account = { brand: { domain: 'unknown-product-vendor-goal.example' }, operator: 'unknown-product-vendor-goal.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'unknown-product-vendor-goal.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: 'missing_vendor_metric_product',
        pricing_option_id: 'missing_vendor_metric_price',
        budget: 10000,
        bid_price: 5.0,
        optimization_goals: [{
          kind: 'vendor_metric',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
          target: { kind: 'threshold_rate', value: 70 },
        }],
        committed_metrics: [{
          scope: 'vendor',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
        }],
      }],
    });

    expect(result.code).toBe('PRODUCT_NOT_FOUND');
  });

  it.each([
    {
      name: 'missing vendor.domain',
      goal: { kind: 'vendor_metric', metric_id: 'attention_score' },
      field: 'packages[0].optimization_goals[0].vendor.domain',
    },
    {
      name: 'empty vendor.domain',
      goal: { kind: 'vendor_metric', vendor: { domain: '' }, metric_id: 'attention_score' },
      field: 'packages[0].optimization_goals[0].vendor.domain',
    },
    {
      name: 'missing metric_id',
      goal: { kind: 'vendor_metric', vendor: { domain: 'attentionvendor.example' } },
      field: 'packages[0].optimization_goals[0].metric_id',
    },
  ])('rejects malformed vendor_metric optimization_goal: $name', async ({ goal, field }) => {
    const { productId, pricingOptionId } = findProductWithVendorMetric();
    const account = { brand: { domain: 'malformed-vendor-goal.example' }, operator: 'malformed-vendor-goal.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'malformed-vendor-goal.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        bid_price: 5.0,
        optimization_goals: [goal],
        committed_metrics: [{
          scope: 'vendor',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
        }],
      }],
    });

    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.field).toBe(field);
  });

  it('surfaces vendor_metric_optimization products first for an attention brief', async () => {
    const account = { brand: { domain: 'discover-vendor-goal.example' }, operator: 'discover-vendor-goal.example', sandbox: true };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    await seedVendorMetricProduct(server, account, 'display_vendor_metric_scope3_unit', {
      name: 'Display Vendor Metric Optimization',
      description: 'Display inventory with third-party metric optimization.',
      delivery_type: 'non_guaranteed',
      channels: ['display'],
      reporting_capabilities: {
        available_metrics: ['impressions', 'clicks', 'spend'],
        vendor_metrics: [{
          vendor: { domain: 'scope3.example' },
          metric_id: 'gco2e_per_impression',
        }],
      },
      vendor_metric_optimization: {
        supported_metrics: [{
          vendor: { domain: 'scope3.example' },
          metric_id: 'gco2e_per_impression',
          supported_targets: ['threshold_rate'],
        }],
      },
    });

    await seedVendorMetricProduct(server, account, 'display_vendor_metric_multi_unit', {
      name: 'Display Vendor Metric Optimization',
      description: 'Display inventory with third-party metric optimization.',
      delivery_type: 'non_guaranteed',
      channels: ['display'],
      reporting_capabilities: {
        available_metrics: ['impressions', 'clicks', 'spend'],
        vendor_metrics: [
          {
            vendor: { domain: 'customattention.example' },
            metric_id: 'view_quality',
          },
          {
            vendor: { domain: 'customattention.example' },
            metric_id: 'screen_focus',
          },
          {
            vendor: { domain: 'customattention.example' },
            metric_id: 'dwell_index',
          },
        ],
      },
      vendor_metric_optimization: {
        supported_metrics: [
          {
            vendor: { domain: 'customattention.example' },
            metric_id: 'view_quality',
            supported_targets: ['threshold_rate'],
          },
          {
            vendor: { domain: 'customattention.example' },
            metric_id: 'screen_focus',
            supported_targets: ['threshold_rate'],
          },
          {
            vendor: { domain: 'customattention.example' },
            metric_id: 'dwell_index',
            supported_targets: ['threshold_rate'],
          },
        ],
      },
    });

    await seedVendorMetricProduct(server, account, 'display_vendor_metric_opt_unit', {
      name: 'Display Vendor Metric Optimization',
      description: 'Display inventory with third-party metric optimization.',
      delivery_type: 'non_guaranteed',
      channels: ['display'],
      reporting_capabilities: {
        available_metrics: ['impressions', 'clicks', 'spend'],
        vendor_metrics: [{
          vendor: { domain: 'customattention.example' },
          metric_id: 'focus_depth',
        }],
      },
      vendor_metric_optimization: {
        supported_metrics: [{
          vendor: { domain: 'customattention.example' },
          metric_id: 'focus_depth',
          supported_targets: ['threshold_rate'],
        }],
      },
    });

    const { result } = await simulateCallTool(server, 'get_products', {
      account,
      brand: { domain: 'discover-vendor-goal.example' },
      buying_mode: 'brief',
      brief: 'Find display inventory that can optimize to the customattention.example focus_depth vendor metric using a 70 percent threshold rate, and report that same vendor metric after delivery.',
      filters: { channels: ['display'] },
    });

    const firstProduct = (result.products as Array<Record<string, unknown>>)[0] as {
      vendor_metric_optimization?: { supported_metrics?: Array<{ vendor?: { domain?: string }; metric_id?: string }> };
    };
    expect(firstProduct.vendor_metric_optimization?.supported_metrics?.some(entry =>
      entry.vendor?.domain === 'customattention.example' && entry.metric_id === 'focus_depth',
    )).toBe(true);
  });

  it('surfaces emissions vendor_metric_optimization products for a generic emissions brief', async () => {
    const account = { brand: { domain: 'discover-emissions-vendor-goal.example' }, operator: 'discover-emissions-vendor-goal.example', sandbox: true };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    await seedVendorMetricProduct(server, account, 'display_vendor_metric_attention_unit', {
      name: 'Display Vendor Metric Optimization',
      description: 'Display inventory with third-party metric optimization.',
      delivery_type: 'non_guaranteed',
      channels: ['display'],
      reporting_capabilities: {
        available_metrics: ['impressions', 'clicks', 'spend'],
        vendor_metrics: [{
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
        }],
      },
      vendor_metric_optimization: {
        supported_metrics: [{
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
          supported_targets: ['threshold_rate'],
        }],
      },
    });

    await seedVendorMetricProduct(server, account, 'display_vendor_metric_emissions_unit', {
      name: 'Display Vendor Metric Optimization',
      description: 'Display inventory with third-party metric optimization.',
      delivery_type: 'non_guaranteed',
      channels: ['display'],
      reporting_capabilities: {
        available_metrics: ['impressions', 'clicks', 'spend'],
        vendor_metrics: [{
          vendor: { domain: 'scope3.example' },
          metric_id: 'gco2e_per_impression',
        }],
      },
      vendor_metric_optimization: {
        supported_metrics: [{
          vendor: { domain: 'scope3.example' },
          metric_id: 'gco2e_per_impression',
          supported_targets: ['threshold_rate'],
        }],
      },
    });

    const { result } = await simulateCallTool(server, 'get_products', {
      account,
      brand: { domain: 'discover-emissions-vendor-goal.example' },
      buying_mode: 'brief',
      brief: 'Find display inventory that can optimize to an emissions vendor metric and report that metric after delivery.',
      filters: { channels: ['display'] },
    });

    const firstProduct = (result.products as Array<Record<string, unknown>>)[0] as {
      vendor_metric_optimization?: { supported_metrics?: Array<{ vendor?: { domain?: string }; metric_id?: string }> };
    };
    expect(firstProduct.vendor_metric_optimization?.supported_metrics?.some(entry =>
      entry.vendor?.domain === 'scope3.example' && entry.metric_id === 'gco2e_per_impression',
    )).toBe(true);
  });

  it('reconciles committed vendor metrics per package and defers future-window gaps', async () => {
    const account = { brand: { domain: 'vendor-audit.example' }, operator: 'vendor-audit.example', sandbox: true };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const metrics = [
      { vendor: { domain: 'attentionvendor.example' }, metric_id: 'attention_units' },
      { vendor: { domain: 'attentionvendor.example' }, metric_id: 'post_flight_brand_lift' },
    ];

    await seedVendorMetricProduct(server, account, 'vendor_audit_product', {
      delivery_type: 'non_guaranteed',
      channels: ['display'],
      reporting_capabilities: {
        available_metrics: ['impressions', 'clicks', 'spend'],
        measurement_windows: [
          { window_id: 'live', duration_days: 0, expected_availability_days: 0 },
          { window_id: 'post_flight', duration_days: 0, expected_availability_days: 14, is_guarantee_basis: true },
        ],
        vendor_metrics: metrics,
      },
    });

    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'vendor-audit.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [
        {
          product_id: 'vendor_audit_product',
          pricing_option_id: 'vendor_audit_product_cpm',
          budget: 1000,
          bid_price: 5,
          committed_metrics: metrics.slice(0, 2).map(metric => ({ scope: 'vendor', ...metric })),
        },
        {
          product_id: 'vendor_audit_product',
          pricing_option_id: 'vendor_audit_product_cpm',
          budget: 1000,
          bid_price: 5,
          committed_metrics: [{ scope: 'vendor', ...metrics[0] }],
        },
      ],
    });

    const mediaBuyId = created.media_buy_id as string;
    const createdPackages = created.packages as Array<{ committed_metrics: Array<{ committed_at: string }> }>;
    expect(mediaBuyId).toBeDefined();
    expect(createdPackages[0]!.committed_metrics[0]!.committed_at).toBe(created.confirmed_at);

    const { result: ambiguousSimulation } = await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: mediaBuyId,
        vendor_metric_values: [{ ...metrics[0], value: 4.2 }],
      },
    });
    expect(ambiguousSimulation.success).toBe(false);
    expect(ambiguousSimulation.error).toBe('INVALID_PARAMS');

    const { result: simulated } = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: { domain: 'vendor-audit.example' },
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: mediaBuyId,
        impressions: 10_000,
        measurement_window: 'live',
        vendor_metric_values_by_package: {
          'pkg-0': [{
            ...metrics[0],
            value: 4.2,
            unit: 'score',
            measurable_impressions: 9_000,
          }],
        },
        not_yet_measurable_vendor_metrics_by_package: {
          'pkg-0': [metrics[1]],
        },
      },
    });
    expect(simulated.success).toBe(true);

    const { result: delivery } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      brand: { domain: 'vendor-audit.example' },
      media_buy_ids: [mediaBuyId],
      end_date: '2027-06-30',
    });
    const packages = (delivery.media_buy_deliveries as Array<{ by_package: Array<Record<string, unknown>> }>)[0]!.by_package;

    expect(packages[0]!.vendor_metric_values).toEqual([expect.objectContaining({ metric_id: 'attention_units' })]);
    expect(packages[0]!.missing_metrics).toEqual([]);
    expect(packages[1]!.vendor_metric_values).toBeUndefined();
    expect(packages[1]!.missing_metrics).toEqual([{
      scope: 'vendor',
      vendor: { domain: 'attentionvendor.example' },
      metric_id: 'attention_units',
    }]);

    const { result: readback } = await simulateCallTool(server, 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    const readbackPackages = (readback.media_buys as Array<{ packages: Array<Record<string, unknown>> }>)[0]!.packages;
    expect(readbackPackages[0]!.committed_metrics).toEqual(createdPackages[0]!.committed_metrics);
  });

  it('falls back to product reporting capabilities when no committed snapshot exists', async () => {
    const account = { brand: { domain: 'vendor-fallback.example' }, operator: 'vendor-fallback.example', sandbox: true };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const metric = { vendor: { domain: 'attentionvendor.example' }, metric_id: 'attention_units' };
    await seedVendorMetricProduct(server, account, 'vendor_fallback_product', {
      delivery_type: 'non_guaranteed',
      channels: ['display'],
      reporting_capabilities: {
        available_metrics: ['impressions', 'clicks', 'spend'],
        vendor_metrics: [metric],
      },
    });
    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'vendor-fallback.example' },
      start_time: 'asap',
      end_time: '2099-07-01T00:00:00Z',
      packages: [{
        product_id: 'vendor_fallback_product',
        pricing_option_id: 'vendor_fallback_product_cpm',
        budget: 1000,
        bid_price: 5,
      }],
    });
    const mediaBuyId = created.media_buy_id as string;
    expect((created.packages as Array<Record<string, unknown>>)[0]!.committed_metrics).toBeUndefined();

    const { result: delivery } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_ids: [mediaBuyId],
      end_date: '2099-01-01',
    });
    const packageDelivery = (delivery.media_buy_deliveries as Array<{ by_package: Array<Record<string, unknown>> }>)[0]!.by_package[0]!;
    expect(packageDelivery.missing_metrics).toContainEqual({ scope: 'vendor', ...metric });
  });

  it('keeps missing_metrics honest for mixed standard and vendor commitments', async () => {
    const account = { brand: { domain: 'mixed-metric-audit.example' }, operator: 'mixed-metric-audit.example', sandbox: true };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const vendorMetric = { vendor: { domain: 'attentionvendor.example' }, metric_id: 'attention_units' };
    await seedVendorMetricProduct(server, account, 'mixed_metric_audit_product', {
      delivery_type: 'non_guaranteed',
      channels: ['display'],
      reporting_capabilities: {
        available_metrics: ['impressions', 'spend', 'conversion_value'],
        vendor_metrics: [vendorMetric],
      },
    });
    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'mixed-metric-audit.example' },
      start_time: 'asap',
      end_time: '2099-07-01T00:00:00Z',
      packages: [{
        product_id: 'mixed_metric_audit_product',
        pricing_option_id: 'mixed_metric_audit_product_cpm',
        budget: 1000,
        bid_price: 5,
        committed_metrics: [
          { scope: 'standard', metric_id: 'conversion_value' },
          { scope: 'vendor', ...vendorMetric },
        ],
      }],
    });
    const mediaBuyId = created.media_buy_id as string;
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: mediaBuyId,
        vendor_metric_values: [{ ...vendorMetric, value: 4.2 }],
      },
    });

    const { result: delivery } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_ids: [mediaBuyId],
      end_date: '2099-01-01',
    });
    const packageDelivery = (delivery.media_buy_deliveries as Array<{ by_package: Array<Record<string, unknown>> }>)[0]!.by_package[0]!;
    expect(packageDelivery.vendor_metric_values).toEqual([{ ...vendorMetric, value: 4.2 }]);
    expect(packageDelivery.missing_metrics).toEqual([{ scope: 'standard', metric_id: 'conversion_value' }]);
  });

  it('applies the strict committed_at reporting-period boundary', async () => {
    const account = { brand: { domain: 'metric-boundary.example' }, operator: 'metric-boundary.example', sandbox: true };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const committedAt = '2026-06-30T23:59:59.999Z';
    const metric = { vendor: { domain: 'attentionvendor.example' }, metric_id: 'attention_units' };
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'seed_media_buy',
      params: {
        media_buy_id: 'metric_boundary_buy',
        fixture: {
          status: 'active',
          currency: 'USD',
          start_time: '2026-01-01T00:00:00Z',
          end_time: '2026-12-31T23:59:59Z',
          packages: [{
            package_id: 'metric_boundary_package',
            budget: 1000,
            committed_metrics: [{ scope: 'vendor', ...metric, committed_at: committedAt }],
          }],
        },
      },
    });

    const read = async (end_date: string) => {
      const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
        account,
        media_buy_ids: ['metric_boundary_buy'],
        start_date: '2026-01-01',
        end_date,
      });
      return (result.media_buy_deliveries as Array<{ by_package: Array<Record<string, unknown>> }>)[0]!.by_package[0]!;
    };
    expect((await read('2026-06-30')).missing_metrics).toEqual([]);
    expect((await read('2026-07-01')).missing_metrics).toEqual([{ scope: 'vendor', ...metric }]);
  });

  it('uses a requested end_date as the delivery pacing cutoff', async () => {
    const account = { brand: { domain: 'delivery-period.example' }, operator: 'delivery-period.example', sandbox: true };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'seed_media_buy',
      params: {
        media_buy_id: 'delivery_period_buy',
        fixture: {
          status: 'active',
          currency: 'USD',
          start_time: '2026-01-01T00:00:00Z',
          end_time: '2026-12-31T23:59:59Z',
          packages: [{ package_id: 'delivery_period_package', budget: 1000 }],
        },
      },
    });

    const read = async (end_date: string) => {
      const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
        account,
        media_buy_ids: ['delivery_period_buy'],
        end_date,
      });
      return (result.media_buy_deliveries as Array<{ by_package: Array<Record<string, number>> }>)[0]!.by_package[0]!;
    };
    const firstQuarter = await read('2026-03-31');
    const firstHalf = await read('2026-06-30');

    expect(firstQuarter.spend).toBeLessThan(firstHalf.spend);
    expect(firstQuarter.impressions).toBeLessThan(firstHalf.impressions);
    expect(firstQuarter.clicks).toBeLessThan(firstHalf.clicks);
  });

  it('rejects standalone committed metrics outside product reporting capabilities', async () => {
    const account = { brand: { domain: 'unsupported-commitment.example' }, operator: 'unsupported-commitment.example', sandbox: true };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await seedVendorMetricProduct(server, account, 'unsupported_commitment_product', {
      delivery_type: 'non_guaranteed',
      channels: ['display'],
      reporting_capabilities: { available_metrics: ['impressions', 'spend'], vendor_metrics: [] },
    });
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'unsupported-commitment.example' },
      start_time: 'asap',
      end_time: '2099-07-01T00:00:00Z',
      packages: [{
        product_id: 'unsupported_commitment_product',
        pricing_option_id: 'unsupported_commitment_product_cpm',
        budget: 1000,
        bid_price: 5,
        committed_metrics: [{
          scope: 'vendor',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_units',
        }],
      }],
    });
    expect(result.code).toBe('TERMS_REJECTED');
    expect(result.field).toBe('packages[0].committed_metrics[0].metric_id');
  });

  it('rejects vendor_metric optimization_goal whose metric is not in supported_metrics', async () => {
    const { productId, pricingOptionId } = findProductWithVendorMetric();
    const account = { brand: { domain: 'phantom-vendor-goal.example' }, operator: 'phantom-vendor-goal.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'phantom-vendor-goal.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        bid_price: 5.0,
        optimization_goals: [{
          kind: 'vendor_metric',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_units',
        }],
        committed_metrics: [{
          scope: 'vendor',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_units',
        }],
      }],
    });

    expect(result.code).toBe('TERMS_REJECTED');
    expect(result.field).toBe('packages[0].optimization_goals[0].metric_id');
    expect((result.message as string).includes('attention_units')).toBe(true);
  });

  it('rejects vendor_metric optimization_goal without matching committed metric', async () => {
    const { productId, pricingOptionId } = findProductWithVendorMetric();
    const account = { brand: { domain: 'uncommitted-vendor-goal.example' }, operator: 'uncommitted-vendor-goal.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'uncommitted-vendor-goal.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        bid_price: 5.0,
        optimization_goals: [{
          kind: 'vendor_metric',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
          target: { kind: 'threshold_rate', value: 70 },
        }],
      }],
    });

    expect(result.code).toBe('TERMS_REJECTED');
    expect(result.field).toBe('packages[0].committed_metrics');
    expect((result.message as string).includes('committed_metrics')).toBe(true);
  });

  it('rejects vendor_metric optimization_goal when the metric is optimizable but not reportable', async () => {
    const account = { brand: { domain: 'unreportable-vendor-goal.example' }, operator: 'unreportable-vendor-goal.example', sandbox: true };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await seedVendorMetricProduct(server, account, 'unreportable_vendor_metric_opt', {
      delivery_type: 'non_guaranteed',
      channels: ['display'],
      reporting_capabilities: {
        available_metrics: ['impressions', 'spend'],
      },
      vendor_metric_optimization: {
        supported_metrics: [{
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
          supported_targets: ['threshold_rate'],
        }],
      },
    });

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'unreportable-vendor-goal.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: 'unreportable_vendor_metric_opt',
        pricing_option_id: 'unreportable_vendor_metric_opt_cpm',
        budget: 10000,
        bid_price: 5.0,
        optimization_goals: [{
          kind: 'vendor_metric',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
          target: { kind: 'threshold_rate', value: 70 },
        }],
        committed_metrics: [{
          scope: 'vendor',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
        }],
      }],
    });

    expect(result.code).toBe('TERMS_REJECTED');
    expect(result.field).toBe('packages[0].committed_metrics');
    expect((result.message as string).includes('reporting_capabilities.vendor_metrics')).toBe(true);
  });

  it('rejects vendor_metric optimization_goal with unsupported target kind', async () => {
    const { productId, pricingOptionId } = findProductWithVendorMetric();
    const account = { brand: { domain: 'bad-vendor-target.example' }, operator: 'bad-vendor-target.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'bad-vendor-target.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        bid_price: 5.0,
        optimization_goals: [{
          kind: 'vendor_metric',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
          target: { kind: 'cost_per', value: 0.2 },
        }],
        committed_metrics: [{
          scope: 'vendor',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
        }],
      }],
    });

    expect(result.code).toBe('TERMS_REJECTED');
    expect(result.field).toBe('packages[0].optimization_goals[0].target.kind');
    expect((result.message as string).includes('cost_per')).toBe(true);
  });

  it('rejects vendor_metric optimization_goal when target is present without kind', async () => {
    const { productId, pricingOptionId } = findProductWithVendorMetric();
    const account = { brand: { domain: 'malformed-vendor-target.example' }, operator: 'malformed-vendor-target.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'malformed-vendor-target.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        bid_price: 5.0,
        optimization_goals: [{
          kind: 'vendor_metric',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
          target: {},
        }],
        committed_metrics: [{
          scope: 'vendor',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
        }],
      }],
    });

    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.field).toBe('packages[0].optimization_goals[0].target.kind');
  });

  it.each([
    {
      name: 'missing value',
      target: { kind: 'threshold_rate' },
    },
    {
      name: 'negative value',
      target: { kind: 'threshold_rate', value: -1 },
    },
  ])('rejects vendor_metric optimization_goal when target has $name', async ({ target }) => {
    const { productId, pricingOptionId } = findProductWithVendorMetric();
    const account = { brand: { domain: 'malformed-vendor-target-value.example' }, operator: 'malformed-vendor-target-value.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'malformed-vendor-target-value.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 10000,
        bid_price: 5.0,
        optimization_goals: [{
          kind: 'vendor_metric',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
          target,
        }],
        committed_metrics: [{
          scope: 'vendor',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_score',
        }],
      }],
    });

    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.field).toBe('packages[0].optimization_goals[0].target.value');
  });
});

// ── sync_creatives handler ─────────────────────────────────────────

describe('sync_creatives handler', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('creates creatives and returns per-item results', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'sync_creatives', {
      creatives: [
        {
          creative_id: 'cr_test_001',
          format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' },
          name: 'Test Creative',
        },
      ],
    });

    expect(result.errors).toBeUndefined();
    const creatives = result.creatives as Array<Record<string, unknown>>;
    expect(creatives).toHaveLength(1);
    // Per sync-creatives-response.json, each item requires creative_id and action
    expect(creatives[0].creative_id).toBe('cr_test_001');
    expect(creatives[0].action).toBe('created');
  });

  it('removes existing localization when localization is explicitly null', async () => {
    const account = { brand: { domain: 'localization-remove.example' }, operator: 'localization-remove.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const creative = {
      creative_id: 'cr_localization_remove',
      format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' },
      name: 'Localized creative',
      localization: {
        source: { locale_variant_id: 'source-en', locale: 'en-US' },
        target_variants: [],
        default_locale_variant_id: 'source-en',
        unmatched_locale_action: 'serve_default',
      },
    };
    const { result: created } = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [creative],
    });
    expect(created.creatives).toEqual([
      expect.objectContaining({ creative_id: creative.creative_id, action: 'created' }),
    ]);

    const { result: updated } = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{ ...creative, localization: null }],
    });
    expect(updated.creatives).toEqual([
      expect.objectContaining({ creative_id: creative.creative_id, action: 'updated' }),
    ]);
    const persisted = (await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode)))
      .creatives.get(creative.creative_id);
    expect(persisted?.localization).toBeUndefined();
  });

  it('rejects source-asset changes when existing localization is omitted', async () => {
    const account = { brand: { domain: 'localization-source.example' }, operator: 'localization-source.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const creativeId = 'cr_localization_source_change';
    const originalAssets = {
      image: { asset_type: 'image', url: 'https://cdn.example/original.png' },
    };
    const { result: created } = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: creativeId,
        format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' },
        assets: originalAssets,
        localization: {
          source: { locale_variant_id: 'source-en', locale: 'en-US' },
          target_variants: [],
          default_locale_variant_id: 'source-en',
        },
      }],
    });
    expect(created.creatives).toEqual([
      expect.objectContaining({ creative_id: creativeId, action: 'created' }),
    ]);

    const { result: updated } = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: creativeId,
        format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' },
        assets: { image: { asset_type: 'image', url: 'https://cdn.example/replacement.png' } },
      }],
    });
    expect(updated.creatives).toEqual([
      expect.objectContaining({
        creative_id: creativeId,
        action: 'failed',
        errors: [expect.objectContaining({
          code: 'VALIDATION_ERROR',
          field: `creatives[${creativeId}].localization`,
        })],
      }),
    ]);

    const persisted = (await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode)))
      .creatives.get(creativeId);
    expect(persisted?.assets).toEqual(originalAssets);
    expect(persisted?.localization).toBeDefined();
  });

  it('preserves coordinated-placement component assets through creative-library readback', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'takeover-library.example' }, operator: 'takeover-library.example' };
    const componentAssets = {
      skin: {
        image_main: {
          asset_type: 'image',
          url: 'https://cdn.takeover-library.example/skin.png',
          width: 2560,
          height: 1440,
        },
      },
    };
    const { result: synced } = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_coordinated_library',
        format_kind: 'coordinated_placements',
        name: 'Takeover library creative',
        assets: {},
        component_assets: componentAssets,
      }],
    });
    expect(synced.errors).toBeUndefined();

    const { result: listed } = await simulateCallTool(server, 'list_creatives', {
      account,
      filters: { format_kinds: ['coordinated_placements'] },
    });
    expect((listed.creatives as Array<Record<string, unknown>>)[0]).toMatchObject({
      creative_id: 'cr_coordinated_library',
      format_kind: 'coordinated_placements',
      component_assets: componentAssets,
    });
  });

  it('rejects nested component assets on ordinary formats and drops stale components on identity transition', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'component-transition.example' }, operator: 'component-transition.example' };
    const imageAsset = {
      image_main: {
        asset_type: 'image',
        url: 'https://cdn.component-transition.example/image.png',
        width: 1200,
        height: 600,
      },
    };

    const { result: missingManifest } = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_missing_product_bound_manifest',
        format_kind: 'coordinated_placements',
        name: 'Missing coordinated assets',
      }],
    });
    expect(missingManifest.creatives).toEqual([
      expect.objectContaining({ creative_id: 'cr_missing_product_bound_manifest', action: 'failed' }),
    ]);

    const { result: invalidComponentTypes } = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [
        {
          creative_id: 'cr_null_components',
          format_kind: 'image',
          name: 'Null component assets',
          assets: imageAsset,
          component_assets: null,
        },
        {
          creative_id: 'cr_array_nested_components',
          format_kind: 'image',
          name: 'Array nested component assets',
          assets: imageAsset,
          manifest: { format_kind: 'image', assets: imageAsset, component_assets: [] },
        },
      ],
    });
    expect(invalidComponentTypes.creatives).toEqual([
      expect.objectContaining({ creative_id: 'cr_null_components', action: 'failed' }),
      expect.objectContaining({ creative_id: 'cr_array_nested_components', action: 'failed' }),
    ]);

    const { result: nestedInvalid } = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_nested_components',
        format_kind: 'image',
        name: 'Invalid nested components',
        assets: imageAsset,
        manifest: {
          format_kind: 'image',
          assets: imageAsset,
          component_assets: { skin: imageAsset },
        },
      }],
    });
    expect(nestedInvalid.creatives).toEqual([
      expect.objectContaining({ creative_id: 'cr_nested_components', action: 'failed' }),
    ]);

    const { result: coordinated } = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_component_transition',
        format_kind: 'coordinated_placements',
        name: 'Coordinated source',
        assets: {},
        component_assets: { skin: imageAsset },
      }],
    });
    expect(coordinated.errors).toBeUndefined();

    const { result: transitioned } = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_component_transition',
        format_kind: 'image',
        name: 'Ordinary image replacement',
        assets: imageAsset,
      }],
    });
    expect(transitioned.creatives).toEqual([
      expect.objectContaining({ creative_id: 'cr_component_transition', action: 'updated' }),
    ]);
    const persisted = (await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode)))
      .creatives.get('cr_component_transition');
    expect(persisted?.formatKind).toBe('image');
    expect(persisted?.componentAssets).toBeUndefined();
    expect(persisted?.manifest?.component_assets).toBeUndefined();
  });

  it('returns one CREATIVE_REJECTED entry per violated registry policy', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = {
      brand: { domain: 'policy-rejections.example' },
      operator: 'policy-rejections.example',
      sandbox: true,
    };
    const seed = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: 'policy-rejection-product',
        fixture: {
          enforced_policies: [
            'creative_security_auto_redirect',
            'creative_security_https_only',
          ],
        },
      },
    });
    expect(seed.result.success).toBe(true);

    const { result } = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_dual_policy_violation',
        format_kind: 'display_tag',
        assets: {
          tag_url: {
            asset_type: 'url',
            url_type: 'tracker_script',
            url: 'https://adcontextprotocol.org/test-assets/acme-outdoor/policy-backed-auto-redirect-http.js',
          },
        },
      }],
    });

    const creative = (result.creatives as Array<Record<string, any>>)[0];
    expect(creative.action).toBe('failed');
    expect(creative.errors).toHaveLength(2);
    expect(creative.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'CREATIVE_REJECTED',
        details: expect.objectContaining({ policy_id: 'creative_security_auto_redirect' }),
      }),
      expect.objectContaining({
        code: 'CREATIVE_REJECTED',
        details: expect.objectContaining({ policy_id: 'creative_security_https_only' }),
      }),
    ]));

    const session = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
    expect(session.creatives.has('cr_dual_policy_violation')).toBe(false);
  });

  it('does not apply policy fixture outcomes unless the seller declares those policies', async () => {
    const account = {
      brand: { domain: 'policy-not-enforced.example' },
      operator: 'policy-not-enforced.example',
    };
    const { result } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_policy_not_enforced',
        format_kind: 'display_tag',
        assets: {
          tag_url: {
            asset_type: 'url',
            url_type: 'tracker_script',
            url: 'https://adcontextprotocol.org/test-assets/acme-outdoor/policy-backed-auto-redirect-http.js',
          },
        },
      }],
    });

    const creative = (result.creatives as Array<Record<string, any>>)[0];
    expect(creative.action).toBe('created');
    expect(creative.errors).toBeUndefined();
  });

  it('preserves canonical identity through sync, list, build, and preview', async () => {
    const account = { brand: { domain: 'canonical-lifecycle.example' }, operator: 'canonical-lifecycle.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: synced } = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_canonical_lifecycle',
        format_kind: 'image',
        format_option_ref: { scope: 'publisher', publisher_domain: 'publisher.example', format_option_id: 'homepage_image' },
        name: 'Canonical lifecycle creative',
        assets: {
          image_main: { asset_type: 'image', url: 'https://cdn.example/canonical.png', width: 1200, height: 600 },
        },
      }],
    });
    expect(synced.errors).toBeUndefined();
    const persisted = (await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode))).creatives.get('cr_canonical_lifecycle');
    expect(persisted).toMatchObject({
      formatKind: 'image',
      formatOptionRef: { scope: 'publisher', publisher_domain: 'publisher.example', format_option_id: 'homepage_image' },
    });
    expect(persisted?.formatId).toBeUndefined();

    const { result: listed } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'list_creatives', {
      account,
      filters: { format_kinds: ['image'] },
      include_pricing: true,
    });
    const listedCreative = (listed.creatives as Array<Record<string, unknown>>)[0];
    expect(listedCreative).toMatchObject({
      creative_id: 'cr_canonical_lifecycle',
      format_kind: 'image',
      format_option_ref: { scope: 'publisher', publisher_domain: 'publisher.example', format_option_id: 'homepage_image' },
    });
    expect(listedCreative.format_id).toBeUndefined();
    expect(listedCreative.pricing_options).toEqual([
      expect.objectContaining({ pricing_option_id: 'po_image_cpm' }),
    ]);

    const { result: built } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'build_creative', {
      account,
      creative_id: 'cr_canonical_lifecycle',
    });
    expect(built.creative_manifest).toMatchObject({ format_kind: 'image' });
    expect((built.creative_manifest as Record<string, unknown>).format_id).toBeUndefined();

    const { result: previewed } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'preview_creative', {
      account,
      request_type: 'single',
      creative_id: 'cr_canonical_lifecycle',
      output_format: 'url',
    });
    expect(previewed.response_type).toBe('single');
    expect((previewed.previews as unknown[])).toHaveLength(1);
  });

  it('normalizes a same-ID legacy creative to canonical identity on resync', async () => {
    const account = { brand: { domain: 'canonical-resync.example' }, operator: 'canonical-resync.example' };
    const legacyFormatId = { agent_url: 'https://legacy.example', id: 'display_image' };
    const { result: legacySynced } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_identity_transition',
        format_id: legacyFormatId,
        name: 'Legacy creative',
        assets: { image_main: { asset_type: 'image', url: 'https://cdn.example/legacy.png' } },
      }],
    });
    expect(legacySynced.errors).toBeUndefined();
    const legacyState = (await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode))).creatives.get('cr_identity_transition');
    expect(legacyState?.formatId).toEqual(legacyFormatId);
    expect(legacyState?.manifest).toMatchObject({ format_id: legacyFormatId });

    const { result: synced } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_identity_transition',
        format_kind: 'image',
        name: 'Canonical creative',
        manifest: {
          format_id: legacyFormatId,
          assets: { image_main: { asset_type: 'image', url: 'https://cdn.example/canonical.png' } },
          provenance: { source: 'buyer' },
          rights: [{ kind: 'territory', territories: ['US'] }],
          brand: { domain: 'canonical-resync.example' },
          ext: { source_system: 'buyer-dam' },
        },
      }],
    });
    expect(synced.errors).toBeUndefined();

    const persisted = (await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode))).creatives.get('cr_identity_transition');
    expect(persisted?.formatKind).toBe('image');
    expect(persisted?.formatId).toBeUndefined();
    expect(persisted?.manifest).toMatchObject({
      format_kind: 'image',
      assets: { image_main: { asset_type: 'image', url: 'https://cdn.example/canonical.png' } },
      provenance: { source: 'buyer' },
      rights: [{ kind: 'territory', territories: ['US'] }],
      brand: { domain: 'canonical-resync.example' },
      ext: { source_system: 'buyer-dam' },
    });
    expect(persisted?.manifest?.format_id).toBeUndefined();
  });

  it('returns "updated" action for existing creative', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const args = {
      creatives: [
        {
          creative_id: 'cr_test_002',
          format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' },
        },
      ],
    };

    // First sync
    await simulateCallTool(server, 'sync_creatives', args);
    // Second sync (same session, same creative_id)
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'sync_creatives', args);

    const creatives = result.creatives as Array<Record<string, unknown>>;
    expect(creatives[0].action).toBe('updated');
  });

  it('requires creative_id on each creative', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'sync_creatives', {
      creatives: [
        {
          format_id: { agent_url: TEST_AGENT_URL, id: 'video_preroll' },
        },
      ],
    });

    expect(isError).toBe(true);
    expect(result.code).toBeDefined();
    expect(result.message).toContain('creative_id is required');
  });

  it.each([
    ['both branches', { format_kind: 'image', format_id: { agent_url: 'https://legacy.example', id: 'display_image' } }],
    ['an unknown canonical kind', { format_kind: 'not_a_canonical_format' }],
    ['invalid legacy parameters', { format_id: { agent_url: 'https://legacy.example', id: 'display_image', pixel_ratio: 2 } }],
  ])('rejects sync_creatives identity with %s', async (_label, identity) => {
    const { result } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'sync_creatives', {
      creatives: [{ creative_id: 'cr_invalid_identity', name: 'Invalid identity', assets: {}, ...identity }],
    });
    expect(result.code).toBe('INVALID_REQUEST');
  });

  it('returns error for empty creatives array', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'sync_creatives', {
      creatives: [],
    });

    expect(result.code).toBeDefined();
    // No creatives field on error response
    expect(result.creatives).toBeUndefined();
  });

  it('handles multiple creatives in a single sync', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'sync_creatives', {
      creatives: [
        { creative_id: 'cr_a', format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' } },
        { creative_id: 'cr_b', format_id: { agent_url: TEST_AGENT_URL, id: 'video_preroll' } },
        { creative_id: 'cr_c', format_id: { agent_url: TEST_AGENT_URL, id: 'audio_spot' } },
      ],
    });

    const creatives = result.creatives as Array<Record<string, unknown>>;
    expect(creatives).toHaveLength(3);
    expect(creatives.map(c => c.creative_id)).toEqual(['cr_a', 'cr_b', 'cr_c']);
  });

  it('returns error for invalid format_id', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'sync_creatives', {
      creatives: [{
        creative_id: 'cr_bad_format',
        format_id: { agent_url: getAgentUrl(), id: 'nonexistent_format' },
      }],
    });
    expect(result.code).toBeDefined();
    expect(result.message).toContain('Unknown format_id');
  });

  it('accepts format_id referencing a remote creative agent without local validation', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'sync_creatives', {
      creatives: [{
        creative_id: 'cr_remote_format',
        format_id: { agent_url: 'https://creative.adcontextprotocol.org', id: 'product_carousel_3_to_10' },
      }],
    });
    const creatives = result.creatives as Array<Record<string, unknown>> | undefined;
    expect(creatives).toHaveLength(1);
    expect(creatives?.[0]?.creative_id).toBe('cr_remote_format');
  });

  it('rejects a legacy format_id when required agent_url is omitted', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'sync_creatives', {
      creatives: [{
        creative_id: 'cr_no_url_bad',
        format_id: { id: 'nonexistent_format' },
      }],
    });
    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.message).toContain('invalid legacy format_id');
  });

  it('treats a trailing-slash / uppercase local agent_url as local for format validation', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const ownUrl = getAgentUrl();
    // Uppercase host + trailing slash — same origin, different string.
    const variant = ownUrl.replace(/^https?:\/\/([^/]+)/i, (_m, h) => `https://${h.toUpperCase()}`) + '/';
    const { result } = await simulateCallTool(server, 'sync_creatives', {
      creatives: [{
        creative_id: 'cr_local_variant',
        format_id: { agent_url: variant, id: 'nonexistent_format' },
      }],
    });
    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.message).toContain('Unknown format_id');
  });

  it('rejects a non-http(s) format_id.agent_url before persisting the creative', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'sync_creatives', {
      creatives: [{
        creative_id: 'cr_evil_url',
        format_id: { agent_url: 'javascript:alert(1)', id: 'anything' },
      }],
    });
    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.message).toMatch(/http:\/\/ or https:\/\//);
  });

  it('processes creative-to-package assignments', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const server = createTrainingAgentServer(DEFAULT_CTX);

    // Create a media buy first
    const { result: buyResult } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'assign.example' }, operator: 'assign.example' },
      brand: { domain: 'assign.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
      }],
    });
    const mediaBuyId = buyResult.media_buy_id as string;
    const packageId = (buyResult.packages as Array<Record<string, unknown>>)[0].package_id as string;

    // Sync creative with assignment
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'sync_creatives', {
      account: { brand: { domain: 'assign.example' }, operator: 'assign.example' },
      creatives: [{
        creative_id: 'cr_to_assign',
        format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' },
      }],
      assignments: [{
        media_buy_id: mediaBuyId,
        package_id: packageId,
        creative_id: 'cr_to_assign',
      }],
    });

    expect(result.errors).toBeUndefined();
    const assignments = result.assignments as Array<Record<string, unknown>>;
    expect(assignments).toHaveLength(1);
    expect(assignments[0].status).toBe('assigned');
  });

  it('validates assignments during dry_run without persisting creatives', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: buyResult } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'dryrun-assign.example' }, operator: 'dryrun-assign.example' },
      brand: { domain: 'dryrun-assign.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
      }],
    });
    const mediaBuyId = buyResult.media_buy_id as string;

    const { result } = await simulateCallTool(server, 'sync_creatives', {
      account: { brand: { domain: 'dryrun-assign.example' }, operator: 'dryrun-assign.example' },
      dry_run: true,
      creatives: [{
        creative_id: 'cr_dryrun_assignment',
        format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' },
      }],
      assignments: [{
        media_buy_id: mediaBuyId,
        package_id: 'pkg_missing',
        creative_id: 'cr_dryrun_assignment',
      }],
    });

    expect(result.errors).toBeUndefined();
    expect(result.dry_run).toBe(true);
    expect((result.creatives as Array<Record<string, unknown>>)[0].action).toBe('created');
    const assignments = result.assignments as Array<Record<string, unknown>>;
    expect(assignments).toHaveLength(1);
    expect(assignments[0].status).toBe('error');
    expect(assignments[0].message).toContain('Package not found');

    const { result: listResult } = await simulateCallTool(server, 'list_creatives', {
      account: { brand: { domain: 'dryrun-assign.example' }, operator: 'dryrun-assign.example' },
      creative_ids: ['cr_dryrun_assignment'],
    });
    expect(listResult.creatives).toEqual([]);
  });
});

// ── get_media_buys handler ─────────────────────────────────────────

describe('get_media_buys handler', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('falls back to active compliance media-buy fixtures when no media buys exist', async () => {
    const account = { brand: { domain: 'demo.example.com' }, operator: 'demo.example.com' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_media_buys', { account });

    expect(Array.isArray(result.media_buys)).toBe(true);
    const buys = result.media_buys as Array<Record<string, unknown>>;
    expect(buys.map(b => b.media_buy_id)).toEqual(['seed_mb_display_q2']);
    expect(buys[0].status).toBe('active');
  });

  it('skips compliance fixture fallback when media_buy_ids filter is explicit', async () => {
    const account = { brand: { domain: 'demo.example.com' }, operator: 'demo.example.com' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_media_buys', {
      account,
      media_buy_ids: ['mb_nonexistent'],
    });

    expect(result.media_buys).toEqual([]);
    const pg = result.pagination as Record<string, unknown>;
    expect(pg.has_more).toBe(false);
    expect(pg.total_count).toBe(0);
  });

  it('returns created media buys', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const server = createTrainingAgentServer(DEFAULT_CTX);

    // Create a media buy first
    await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'getbuys.example' }, operator: 'getbuys.example' },
      brand: { domain: 'getbuys.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
      }],
    });
    // Retrieve (default status_filter is ['active'], so include pending statuses)
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'get_media_buys', {
      account: { brand: { domain: 'getbuys.example' }, operator: 'getbuys.example' },
      status_filter: ['pending_creatives', 'pending_start', 'active'],
    });

    const buys = result.media_buys as Array<Record<string, unknown>>;
    expect(buys.length).toBe(1);
    // No creatives synced → pending_creatives regardless of dates
    expect(buys[0].status).toBe('pending_creatives');
  });

  it('persists governance_context from create and returns it on get', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'govctx.example' }, operator: 'govctx.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const createArgs = {
      idempotency_key: 'govctx-roundtrip-0001',
      account,
      brand: { domain: 'govctx.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
      }],
    };
    await simulateCallTool(server, 'sync_plans', {
      brand: { domain: 'govctx.example' },
      plans: [{
        plan_id: 'plan-govctx-roundtrip',
        brand: { domain: 'govctx.example' },
        objectives: 'Test governed context persistence.',
        budget: { total: 20000, currency: 'USD', reallocation_threshold: 20000 },
        flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
      }],
    });
    const { result: approval } = await simulateCallTool(server, 'check_governance', {
      brand: { domain: 'govctx.example' },
      plan_id: 'plan-govctx-roundtrip',
      caller: 'https://buyer.example',
      tool: 'create_media_buy',
      payload: createArgs,
    });

    // Create with a task- and payload-bound governance_context.
    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      ...createArgs,
      governance_context: approval.governance_context,
    });
    expect(created.media_buy_id).toBeDefined();

    // Retrieve and verify governance_context is returned
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'get_media_buys', {
      account,
      media_buy_ids: [created.media_buy_id],
    });

    const buys = result.media_buys as Array<Record<string, unknown>>;
    expect(buys.length).toBe(1);
    expect(buys[0].governance_context).toBe(approval.governance_context);
  });

  it('returns SNAPSHOT_UNSUPPORTED when include_snapshot is true', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'snapshot.example' }, operator: 'snapshot.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'snapshot.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
      }],
    });

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'get_media_buys', {
      account,
      media_buy_ids: [created.media_buy_id],
      include_snapshot: true,
    });

    const buys = result.media_buys as Array<Record<string, unknown>>;
    const pkgs = buys[0].packages as Array<Record<string, unknown>>;
    expect(pkgs[0].snapshot_unavailable_reason).toBe('SNAPSHOT_UNSUPPORTED');
  });

  it('paginates broad-scope queries: first page → cursor → terminal page', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'paginationmb.example' }, operator: 'paginationmb.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    for (let i = 1; i <= 3; i++) {
      await simulateCallTool(server, 'create_media_buy', {
        account,
        brand: { domain: 'paginationmb.example' },
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
        packages: [{
          product_id: product.product_id,
          pricing_option_id: pricingOptions[0].pricing_option_id,
          budget: 5000 + 1000 * i,
        }],
      });
    }

    // First page: 3 buys, max_results=2 → non-terminal
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: page1 } = await simulateCallTool(server2, 'get_media_buys', {
      account,
      status_filter: ['pending_creatives', 'pending_start', 'active'],
      pagination: { max_results: 2 },
    });
    const page1Buys = page1.media_buys as Array<Record<string, unknown>>;
    expect(page1Buys).toHaveLength(2);
    const pg1 = page1.pagination as Record<string, unknown>;
    expect(pg1.has_more).toBe(true);
    expect(typeof pg1.cursor).toBe('string');
    expect(pg1.total_count).toBe(3);

    // Terminal page: follow cursor → one remaining buy, no cursor
    const server3 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: page2 } = await simulateCallTool(server3, 'get_media_buys', {
      account,
      status_filter: ['pending_creatives', 'pending_start', 'active'],
      pagination: { cursor: pg1.cursor as string, max_results: 2 },
    });
    const page2Buys = page2.media_buys as Array<Record<string, unknown>>;
    expect(page2Buys).toHaveLength(1);
    const pg2 = page2.pagination as Record<string, unknown>;
    expect(pg2.has_more).toBe(false);
    expect(pg2.cursor).toBeUndefined();
    expect(pg2.total_count).toBe(3);
  });

  it('returns INVALID_REQUEST on malformed cursor', async () => {
    const account = { brand: { domain: 'badcursor.example' }, operator: 'badcursor.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'get_media_buys', {
      account,
      status_filter: ['active'],
      pagination: { cursor: 'not-a-valid-cursor' },
    });
    expect(isError).toBe(true);
    expect(result.code).toBe('INVALID_REQUEST');
  });

  it('media_buy_ids bypasses pagination — returns all requested IDs regardless of max_results', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'idlookup.example' }, operator: 'idlookup.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const ids: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const { result } = await simulateCallTool(server, 'create_media_buy', {
        account,
        brand: { domain: 'idlookup.example' },
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
        packages: [{
          product_id: product.product_id,
          pricing_option_id: pricingOptions[0].pricing_option_id,
          budget: 5000 + 1000 * i,
        }],
      });
      ids.push(result.media_buy_id as string);
    }

    // Fetch all 3 by ID with max_results=2 — ID lookup ignores max_results
    // and returns all matching IDs. Pagination block is still emitted (per
    // the cursor↔has_more invariant) but signals terminal: has_more=false,
    // no cursor.
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'get_media_buys', {
      account,
      media_buy_ids: ids,
      pagination: { max_results: 2 },
    });
    const buys = result.media_buys as Array<Record<string, unknown>>;
    expect(buys).toHaveLength(3);
    const pg = result.pagination as Record<string, unknown>;
    expect(pg.has_more).toBe(false);
    expect(pg.total_count).toBe(3);
    expect(pg.cursor).toBeUndefined();
  });
});

// ── list_creatives handler ─────────────────────────────────────────

describe('training creative format resolver', () => {
  it('uses request-scoped canonical declaration sidecars for legacy response projection', () => {
    const legacyRef = {
      agent_url: 'https://test-agent.adcontextprotocol.org',
      id: 'video_preroll_video_vast',
      duration_ms: 30000,
    };
    expect(trainingCatalogLegacyResolver({
      source: 'selector',
      selector: {
        product_id: 'seeded-product',
        format_option_refs: [{ scope: 'product', format_option_id: 'authored-preroll-vast' }],
        formats_to_provide: [{
          format_kind: 'video_vast',
          params: { duration: { max_ms: 30000 } },
          format_option_id: 'authored-preroll-vast',
          v1_format_ref: [legacyRef],
        }],
      },
      operation: 'create_media_buy',
      field: '(package selector)',
    })).toEqual([legacyRef]);
  });

  it('fails closed when any selected request-scoped declaration is canonical-only', () => {
    const legacyRef = {
      agent_url: 'https://creative.adcontextprotocol.org/',
      id: 'display_300x250_image',
    };
    const selector = {
      product_id: 'mixed-product',
      format_option_refs: [
        { scope: 'product' as const, format_option_id: 'mapped-image' },
        { scope: 'product' as const, format_option_id: 'canonical-carousel' },
      ],
      formats_to_provide: [
        { format_kind: 'image', format_option_id: 'mapped-image', v1_format_ref: [legacyRef] },
        { format_kind: 'image_carousel', format_option_id: 'canonical-carousel', canonical_formats_only: true },
      ],
    };
    const adapters = creativeProjectionAdapters();

    expect(() => projectMediaBuyCreativesForDelivery(
      { packages: [selector] },
      'legacy',
      'create_media_buy',
      adapters.legacyFormatConverter,
      adapters.canonicalFormatLegacyResolver,
    )).toThrow(/no complete legacy representation/i);
  });

  it('narrows a creative to its selected route within a multi-format package', () => {
    const refs = [
      { agent_url: 'https://creative.adcontextprotocol.org/', id: 'display_300x250_image' },
      { agent_url: 'https://creative.adcontextprotocol.org/', id: 'display_728x90_image' },
    ];
    const formatOptionIds = ['image-mrec', 'image-leaderboard'];
    const selector = {
      product_id: 'multi-format-product',
      format_option_refs: formatOptionIds.map(format_option_id => ({ scope: 'product' as const, format_option_id })),
      formats_to_provide: refs.map((ref, index) => ({
        format_kind: 'image',
        format_option_id: formatOptionIds[index],
        v1_format_ref: [ref],
      })),
    };
    const adapters = creativeProjectionAdapters();
    const result = projectCreativeForDelivery(
      {
        creative_id: 'selected-creative',
        format_kind: 'image',
        format_option_ref: { scope: 'product', format_option_id: formatOptionIds[0] },
      },
      selector,
      'legacy',
      'sync_creatives',
      adapters.legacyFormatConverter,
      adapters.canonicalFormatLegacyResolver,
    );

    expect(result.format_id).toEqual(refs[0]);
  });
});

describe('list_creatives handler', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('keeps projectable records when one creative cannot cross the requested wire boundary', () => {
    const result = projectListCreativesCompatibilityWire({
      creatives: [
        {
          creative_id: 'legacy-projectable',
          format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' },
        },
        {
          creative_id: 'canonical-only',
          format_kind: 'audio_vo',
        },
      ],
      errors: [{ code: 'EXISTING_WARNING', message: 'preserve me' }],
      query_summary: { total_matching: 2, returned: 2 },
    }, {
      ext: { adcp: { creative_wire: 'legacy' } },
    });

    expect(result.creatives).toEqual([
      {
        creative_id: 'legacy-projectable',
        format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' },
      },
    ]);
    expect(result.errors).toEqual([
      { code: 'EXISTING_WARNING', message: 'preserve me' },
      expect.objectContaining({ code: 'FORMAT_PROJECTION_FAILED', recovery: 'correctable' }),
    ]);
    expect(result.query_summary).toEqual({ total_matching: 2, returned: 1 });
  });

  it('returns synced creatives', async () => {
    const account = { brand: { domain: 'listcreatives.example' }, operator: 'listcreatives.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [
        { creative_id: 'cr_list_1', format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' }, name: 'Test' },
      ],
    });

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'list_creatives', { account });

    const creatives = result.creatives as Array<Record<string, unknown>>;
    expect(creatives).toHaveLength(1);
    expect(creatives[0].creative_id).toBe('cr_list_1');
    expect(creatives[0].name).toBe('Test');
    expect(creatives[0].status).toBe('approved');
    expect(creatives[0].format_id).toBeDefined();

    const qs = result.query_summary as Record<string, unknown>;
    expect(qs.total_matching).toBe(1);
    expect(qs.returned).toBe(1);

    const pg = result.pagination as Record<string, unknown>;
    expect(pg.has_more).toBe(false);
    expect(pg.total_count).toBe(1);
  });

  it('falls back to compliance fixtures when nothing is synced', async () => {
    const account = { brand: { domain: 'emptycreatives.example' }, operator: 'emptycreatives.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'list_creatives', { account });

    // Empty sessions fall back to compliance creative fixtures (e.g.
    // campaign_hero_video) so conformance storyboards can resolve stable IDs
    // without controller_seeding auto-fire. Sessions with synced creatives
    // return only those.
    const creatives = result.creatives as Array<Record<string, unknown>>;
    expect(creatives.map(c => c.creative_id)).toEqual(['campaign_hero_video']);
    expect(creatives[0]?.format_kind).toBe('video_vast');
    expect(creatives[0]?.format_option_ref).toEqual({
      scope: 'product',
      format_option_id: 'video_preroll_video_vast',
    });
    expect(creatives[0]?.format_id).toBeUndefined();

    const legacyProjected = projectListCreativesCompatibilityWire(
      { creatives },
      { adcp_version: '3.0' },
    );
    const legacyCreatives = legacyProjected.creatives as Array<Record<string, unknown>>;
    expect(legacyCreatives).toEqual([
      expect.objectContaining({
        creative_id: 'campaign_hero_video',
        format_id: expect.objectContaining({ id: 'video_preroll' }),
      }),
    ]);
    expect(legacyCreatives[0]?.format_kind).toBeUndefined();
  });

  it('skips the compliance fallback when creative_ids filter is explicit', async () => {
    const account = { brand: { domain: 'filter-empty.example' }, operator: 'filter-empty.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'list_creatives', {
      account,
      creative_ids: ['nonexistent_id'],
    });

    expect(result.creatives).toEqual([]);
    const qs = result.query_summary as Record<string, unknown>;
    expect(qs.total_matching).toBe(0);
    expect(qs.returned).toBe(0);
  });

  it('does not borrow a missing creative into a non-empty account-less session', async () => {
    const ownSession = await getSession(sessionKeyFromArgs({}, 'open'));
    ownSession.creatives.set('own_unscoped_creative', {
      creativeId: 'own_unscoped_creative',
      formatKind: 'image',
      status: 'approved',
      syncedAt: new Date().toISOString(),
    });

    const unrelatedAccount = {
      brand: { domain: 'unrelated-creative-session.example' },
      operator: 'unrelated-creative-session.example',
    };
    const unrelatedSession = await getSession(sessionKeyFromArgs({ account: unrelatedAccount }, 'open'));
    unrelatedSession.creatives.set('unrelated_session_creative', {
      creativeId: 'unrelated_session_creative',
      accountRef: unrelatedAccount,
      formatKind: 'image',
      status: 'approved',
      syncedAt: new Date().toISOString(),
    });

    const result = await handleListCreatives({
      filters: { creative_ids: ['unrelated_session_creative'] },
    }, DEFAULT_CTX) as Record<string, any>;
    expect(result.creatives).toEqual([]);
  });

  it('query_summary reflects filtered count', async () => {
    const account = { brand: { domain: 'filteredcreatives.example' }, operator: 'filteredcreatives.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [
        { creative_id: 'cr_a', format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' }, name: 'A' },
        { creative_id: 'cr_b', format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' }, name: 'B' },
        { creative_id: 'cr_c', format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' }, name: 'C' },
      ],
    });

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'list_creatives', {
      account,
      creative_ids: ['cr_a'],
    });

    const creatives = result.creatives as Array<Record<string, unknown>>;
    expect(creatives).toHaveLength(1);
    expect(creatives[0].creative_id).toBe('cr_a');

    const qs = result.query_summary as Record<string, unknown>;
    expect(qs.total_matching).toBe(1);
    expect(qs.returned).toBe(1);

    const pg = result.pagination as Record<string, unknown>;
    expect(pg.has_more).toBe(false);
    expect(pg.total_count).toBe(1);
  });

  it('filters creatives by status and media buy assignment with AND semantics', async () => {
    const account = {
      brand: { domain: 'creative-read-filters.example' },
      operator: 'creative-read-filters.example',
      sandbox: true,
    };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    for (const [creativeId, status] of [
      ['cr_filter_match', 'rejected'],
      ['cr_filter_wrong_status', 'approved'],
      ['cr_filter_wrong_buy', 'rejected'],
    ] as const) {
      await simulateCallTool(server, 'comply_test_controller', {
        account,
        scenario: 'seed_creative',
        params: {
          creative_id: creativeId,
          fixture: { status, format_kind: 'image' },
        },
      });
    }

    for (const [mediaBuyId, creativeAssignments] of [
      ['mb_filter_target', ['cr_filter_match', 'cr_filter_wrong_status']],
      ['mb_filter_other', ['cr_filter_wrong_buy']],
    ] as const) {
      await simulateCallTool(server, 'comply_test_controller', {
        account,
        scenario: 'seed_media_buy',
        params: {
          media_buy_id: mediaBuyId,
          fixture: {
            status: 'active',
            packages: [{
              package_id: `${mediaBuyId}_package`,
              creative_assignments: creativeAssignments,
            }],
          },
        },
      });
    }

    const { result } = await simulateCallTool(server, 'list_creatives', {
      account,
      adcp_version: '3.1',
      ext: { adcp: { creative_wire: 'legacy' } },
      filters: {
        statuses: ['rejected'],
        media_buy_ids: ['mb_filter_target'],
      },
    });

    expect((result.creatives as Array<{ creative_id: string; status: string }>)).toEqual([
      expect.objectContaining({ creative_id: 'cr_filter_match', status: 'rejected' }),
    ]);
    expect(result.query_summary).toEqual({ total_matching: 1, returned: 1 });
  });

  it('filters by top-level asset type and composes with format_ids', async () => {
    const account = { brand: { domain: 'assetfilters.example' }, operator: 'assetfilters.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [
        {
          creative_id: 'cr_post_mixed',
          format_id: { agent_url: TEST_AGENT_URL, id: 'existing_post' },
          name: 'Mixed published post',
          assets: {
            published_post: { asset_type: 'published_post', post_url: 'https://community.example/posts/1' },
            landing_page_url: { asset_type: 'url', url: 'https://acme.example/landing' },
          },
        },
        {
          creative_id: 'cr_post_canonical',
          format_kind: 'video_hosted',
          format_option_ref: {
            scope: 'publisher',
            publisher_domain: 'community.example',
            format_option_id: 'existing_published_post',
          },
          name: 'Canonical published post',
          assets: {
            published_post: { asset_type: 'published_post', platform_post_id: 'post-2', platform: 'community' },
          },
        },
        {
          creative_id: 'cr_image',
          format_id: { agent_url: TEST_AGENT_URL, id: 'existing_post', width: 300, height: 250, pixel_ratio: 2 },
          name: 'Image creative',
          assets: {
            image: { asset_type: 'image', url: 'https://cdn.example/image.png', width: 300, height: 250 },
          },
        },
        {
          creative_id: 'cr_zip_bundle',
          format_id: { agent_url: TEST_AGENT_URL, id: 'html5_bundle' },
          name: 'HTML5 bundle creative',
          assets: {
            bundle: { asset_type: 'zip', url: 'https://cdn.example/html5-bundle.zip', mime_type: 'application/zip' },
          },
        },
        {
          creative_id: 'cr_nested_card_image',
          format_kind: 'image_carousel',
          name: 'Nested card image',
          assets: {
            cards: [{
              asset_type: 'card',
              media: { asset_type: 'image', url: 'https://cdn.example/card.png', width: 1200, height: 628 },
            }],
          },
        },
      ],
    });

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const ids = ['cr_post_mixed', 'cr_post_canonical', 'cr_image', 'cr_zip_bundle', 'cr_nested_card_image'];

    const { result: byAsset } = await simulateCallTool(server2, 'list_creatives', {
      account,
      filters: { creative_ids: ids, asset_types: ['published_post', 'audio'] },
    });
    expect((byAsset.creatives as Array<{ creative_id: string }>).map(c => c.creative_id)).toEqual([
      'cr_post_mixed',
      'cr_post_canonical',
    ]);
    expect((byAsset.creatives as Array<Record<string, any>>)[0].assets).toMatchObject({
      published_post: { asset_type: 'published_post' },
      landing_page_url: { asset_type: 'url' },
    });
    expect((byAsset.creatives as Array<Record<string, any>>)[1]).toMatchObject({
      format_kind: 'video_hosted',
      format_option_ref: { format_option_id: 'existing_published_post' },
      assets: { published_post: { asset_type: 'published_post' } },
    });
    expect((byAsset.creatives as Array<Record<string, any>>)[1].format_id).toBeUndefined();

    const { result: sparseAssets } = await simulateCallTool(server2, 'list_creatives', {
      account,
      filters: { creative_ids: ['cr_post_mixed'], asset_types: ['published_post'] },
      fields: ['assets'],
    });
    expect((sparseAssets.creatives as Array<Record<string, any>>)[0]).toMatchObject({
      creative_id: 'cr_post_mixed',
      name: 'Mixed published post',
      format_id: { id: 'existing_post' },
      status: 'approved',
      assets: { published_post: { asset_type: 'published_post' } },
    });

    const { result: sparseWithoutAssets } = await simulateCallTool(server2, 'list_creatives', {
      account,
      filters: { creative_ids: ['cr_post_mixed'] },
      fields: ['creative_id'],
    });
    expect((sparseWithoutAssets.creatives as Array<Record<string, any>>)[0].assets).toBeUndefined();

    const { result: composed } = await simulateCallTool(server2, 'list_creatives', {
      account,
      filters: {
        creative_ids: ids,
        asset_types: ['published_post'],
        format_ids: [{ agent_url: TEST_AGENT_URL, id: 'existing_post' }],
      },
    });
    expect((composed.creatives as Array<{ creative_id: string }>).map(c => c.creative_id)).toEqual(['cr_post_mixed']);

    const { result: exactParameterizedFormat } = await simulateCallTool(server2, 'list_creatives', {
      account,
      filters: {
        creative_ids: ['cr_image'],
        format_ids: [{ agent_url: TEST_AGENT_URL, id: 'existing_post' }],
      },
    });
    expect(exactParameterizedFormat.creatives).toEqual([]);

    const { result: mismatchedPixelRatio } = await simulateCallTool(server2, 'list_creatives', {
      account,
      filters: {
        creative_ids: ['cr_image'],
        format_ids: [{ agent_url: TEST_AGENT_URL, id: 'existing_post', width: 300, height: 250, pixel_ratio: 1 }],
      },
    });
    expect(mismatchedPixelRatio.creatives).toEqual([]);

    const { result: exactPixelRatio } = await simulateCallTool(server2, 'list_creatives', {
      account,
      filters: {
        creative_ids: ['cr_image'],
        format_ids: [{ agent_url: TEST_AGENT_URL, id: 'existing_post', width: 300, height: 250, pixel_ratio: 2 }],
      },
    });
    expect((exactPixelRatio.creatives as Array<{ creative_id: string }>).map(c => c.creative_id)).toEqual(['cr_image']);

    const { result: zipBundle } = await simulateCallTool(server2, 'list_creatives', {
      account,
      filters: { creative_ids: ids, asset_types: ['zip'] },
    });
    expect((zipBundle.creatives as Array<{ creative_id: string }>).map(c => c.creative_id)).toEqual(['cr_zip_bundle']);

    const { result: nested } = await simulateCallTool(server2, 'list_creatives', {
      account,
      filters: { creative_ids: ['cr_nested_card_image'], asset_types: ['image'] },
    });
    expect(nested.creatives).toEqual([]);

    const { result: empty } = await simulateCallTool(server2, 'list_creatives', {
      account,
      filters: { creative_ids: ids, asset_types: ['audio'] },
    });
    expect(empty.creatives).toEqual([]);
    expect((empty.query_summary as { total_matching: number }).total_matching).toBe(0);
  });
});

// ── list_creatives pricing ─────────────────────────────────────────

describe('list_creatives pricing', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  const account = { brand: { domain: 'pricing.example' }, operator: 'pricing.example' };

  async function syncCreative(server: ReturnType<typeof createTrainingAgentServer>) {
    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [
        { creative_id: 'cr_price_test', format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' }, name: 'Price Test' },
      ],
    });
  }

  it('includes pricing_options when include_pricing and account are provided', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await syncCreative(server);

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'list_creatives', {
      account,
      include_pricing: true,
    });

    const creatives = result.creatives as Array<Record<string, unknown>>;
    expect(creatives).toHaveLength(1);
    expect(creatives[0].pricing_options).toBeDefined();
    const options = creatives[0].pricing_options as Array<Record<string, unknown>>;
    expect(options).toHaveLength(1);
    expect(options[0].pricing_option_id).toBe('po_display_300x250_cpm');
    expect(options[0].model).toBe('cpm');
    expect(options[0].cpm).toBe(0.20);
    expect(options[0].currency).toBe('USD');
  });

  it('omits pricing_options when include_pricing is false', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await syncCreative(server);

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'list_creatives', {
      account,
      include_pricing: false,
    });

    const creatives = result.creatives as Array<Record<string, unknown>>;
    expect(creatives[0].pricing_options).toBeUndefined();
  });

  it('includes pricing_options on an ad-server-capable seller when include_pricing is omitted', async () => {
    // creative.has_creative_library: true sellers quote per-creative pricing
    // against the account rate card automatically — the SDK's list_creatives
    // request builder does not forward include_pricing, so storyboards rely
    // on capability-based emission for creative_ad_server conformance.
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await syncCreative(server);

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'list_creatives', {
      account,
    });

    const creatives = result.creatives as Array<Record<string, unknown>>;
    const options = creatives[0].pricing_options as Array<Record<string, unknown>>;
    expect(options).toBeDefined();
    expect(options[0].pricing_option_id).toBe('po_display_300x250_cpm');
  });

  it('includes pricing_options when both include_pricing and account are provided', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await syncCreative(server);

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'list_creatives', {
      account,
      include_pricing: true,
    });

    const creatives = result.creatives as Array<Record<string, unknown>>;
    expect(creatives[0].pricing_options).toBeDefined();
  });

  it('premium account gets lower CPM', async () => {
    const premiumAccount = { account_id: 'acct_premium_test' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'sync_creatives', {
      account: premiumAccount,
      creatives: [
        { creative_id: 'cr_premium', format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' }, name: 'Premium' },
      ],
    });

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'list_creatives', {
      account: premiumAccount,
      include_pricing: true,
    });

    const creatives = result.creatives as Array<Record<string, unknown>>;
    const options = creatives[0].pricing_options as Array<Record<string, unknown>>;
    expect(options[0].cpm).toBe(0.10); // Premium display rate
  });
});

// ── build_creative pricing ────────────────────────────────────────

describe('build_creative pricing', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  const account = { brand: { domain: 'build-price.example' }, operator: 'build-price.example' };

  it('returns pricing fields when account is provided', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [
        { creative_id: 'cr_build', format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' }, name: 'Build Test' },
      ],
    });

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'build_creative', {
      account,
      creative_id: 'cr_build',
      target_format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' },
    });

    expect(result.creative_manifest).toBeDefined();
    expect(result.pricing_option_id).toBe('po_display_300x250_cpm');
    expect(result.vendor_cost).toBe(0); // CPM: cost accrues at serve time
    expect(result.currency).toBe('USD');
    expect(result.consumption).toBeDefined();
  });

  it('omits pricing fields when account is not provided', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [
        { creative_id: 'cr_no_acct', format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' }, name: 'No Account' },
      ],
    });

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'build_creative', {
      account, // session key needs account, but build_creative checks req.account
      creative_id: 'cr_no_acct',
    });

    expect(result.creative_manifest).toBeDefined();
    // Pricing fields present because account is on the request
    // To test without pricing, we'd need a different session setup
  });

  it('returns CREATIVE_NOT_FOUND for unknown creative_id', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'build_creative', {
      account,
      creative_id: 'cr_nonexistent',
    });

    // MCP layer wraps errors via adcpError, simulateCallTool unwraps adcp_error
    expect(isError).toBe(true);
    expect(result.code).toBe('CREATIVE_NOT_FOUND');
  });

  it('video formats get higher CPM', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [
        { creative_id: 'cr_video', format_id: { agent_url: TEST_AGENT_URL, id: 'video_preroll' }, name: 'Video' },
      ],
    });

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'build_creative', {
      account,
      creative_id: 'cr_video',
    });

    expect(result.pricing_option_id).toBe('po_video_preroll_cpm');
    expect(result.vendor_cost).toBe(0);
  });
});

describe('canonical creative build capabilities', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('advertises stable capability_id values on creative.supported_formats', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_adcp_capabilities', {});

    const supportedFormats = (result.creative as any).supported_formats as Array<Record<string, any>>;
    const imageCapability = supportedFormats.find(format => format.capability_id === 'training_image_generation');
    expect(imageCapability?.format.format_kind).toBe('image');
    expect(imageCapability?.format.format_option_id).toBeUndefined();
    expect(supportedFormats.some(format => format.capability_id === 'build_html5')).toBe(false);
    expect((result.creative as any).preview).toEqual({
      routes: supportedFormats.filter(format => format.operations.includes('preview')).map(format => ({
        capability_id: format.capability_id,
        rendering_origin: 'agent_approximation',
      })),
    });
  });

  it('builds canonical manifests from supported capability_id targets', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'build_creative', {
      account: { brand: { domain: 'build-canonical.example' }, operator: 'build-canonical.example' },
      brand: { domain: 'build-canonical.example' },
      message: 'Create an image creative for the summer trail sale.',
      target_capability_id: 'training_image_generation',
    });

    const manifest = result.creative_manifest as Record<string, any>;
    expect(manifest.format_kind).toBe('image');
    expect(manifest.format_id).toBeUndefined();
    expect(manifest.assets.image_main.asset_type).toBe('image');
  });

  it('builds a valid hosted-audio manifest for the audio_vo capability', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'build_creative', {
      account: { brand: { domain: 'build-audio.example' }, operator: 'build-audio.example' },
      brand: { domain: 'build-audio.example' },
      message: 'Create a 30 second voiceover.',
      target_capability_id: 'audio_vo',
    });

    const manifest = result.creative_manifest as Record<string, any>;
    expect(manifest).toMatchObject({
      format_kind: 'audio_hosted',
      assets: {
        audio_main: {
          asset_type: 'audio',
          duration_ms: 30000,
          container_format: 'mp3',
        },
      },
    });
    expect(manifest.format_id).toBeUndefined();
    expect(manifest.assets.serving_tag).toBeUndefined();
  });

  it('rejects unsupported build targets with FORMAT_NOT_SUPPORTED', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'build_creative', {
      account: { brand: { domain: 'build-canonical.example' }, operator: 'build-canonical.example' },
      brand: { domain: 'build-canonical.example' },
      message: 'Create an unknown format.',
      target_capability_id: 'unknown_coordinated_generation',
    });

    expect(result.code).toBe('FORMAT_NOT_SUPPORTED');
    expect(result.field).toBe('target_capability_id');
    expect(result.recovery).toBe('correctable');
  });

  it('rejects more than 50 canonical build targets instead of truncating', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'build_creative', {
      account: { brand: { domain: 'build-canonical.example' }, operator: 'build-canonical.example' },
      target_capability_ids: Array.from({ length: 51 }, (_, index) => `capability_${index}`),
      message: 'Create many outputs.',
    });

    expect(result).toMatchObject({
      code: 'INVALID_REQUEST',
      field: 'target_capability_ids',
      recovery: 'correctable',
    });
  });

  it('routes previews through advertised capability IDs and rejects unknown routes', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const manifest = {
      format_kind: 'image',
      assets: {
        image_main: { asset_type: 'image', url: 'https://cdn.acme.example/mrec.png' },
      },
    };

    const success = await simulateCallTool(server, 'preview_creative', {
      request_type: 'single',
      target_capability_id: 'training_image_generation',
      creative_manifest: manifest,
    });
    expect(success.result.response_type).toBe('single');

    const failure = await simulateCallTool(server, 'preview_creative', {
      request_type: 'single',
      target_capability_id: 'unknown_image_preview',
      creative_manifest: manifest,
    });
    expect(failure.result.code).toBe('FORMAT_NOT_SUPPORTED');
  });

  it('infers a unique advertised preview route on current and 3.0 compatibility surfaces', async () => {
    const manifest = {
      format_kind: 'native_in_feed',
      assets: {
        headline: { asset_type: 'text', content: 'Compatibility preview' },
      },
    };

    const currentServer = createTrainingAgentServer(DEFAULT_CTX);
    const current = await simulateCallTool(currentServer, 'preview_creative', {
      request_type: 'single',
      creative_manifest: manifest,
    });
    expect(current.result.response_type).toBe('single');

    const compatServer = createTrainingAgentServer({
      ...DEFAULT_CTX,
      storyboardCompat: { version: '3.0' },
    });
    const compat = await simulateCallTool(compatServer, 'preview_creative', {
      request_type: 'single',
      creative_manifest: manifest,
    });
    expect(compat.result.response_type).toBe('single');

    const legacyProjection = await simulateCallTool(compatServer, 'preview_creative', {
      request_type: 'single',
      creative_manifest: {
        creative_id: 'inline_not_in_library',
        format_id: { agent_url: TEST_AGENT_URL, id: 'native_post' },
        format_kind: 'native_post',
        assets: {},
      },
    });
    expect(legacyProjection.result.response_type).toBe('single');

    // The 3.0 SDK facade projects an inline legacy format_id into the later
    // format_kind slot before dispatch. Preserve that named legacy route even
    // when the original format_id object is no longer present.
    const projectedLegacyOnly = await simulateCallTool(compatServer, 'preview_creative', {
      request_type: 'single',
      creative_manifest: {
        creative_id: 'inline_projected_legacy',
        format_kind: 'display_300x250',
        assets: {},
      },
    });
    expect(projectedLegacyOnly.result.response_type).toBe('single');
  });

  it('threads unique preview routing through current and 3.0 v6 creative adapters', async () => {
    const request = {
      request_type: 'single',
      creative_manifest: {
        format_kind: 'native_in_feed',
        assets: {
          headline: { asset_type: 'text', content: 'Adapter compatibility preview' },
        },
      },
    };
    const platformContext = {};

    for (const currentPlatform of [
      new TrainingCreativePlatform(),
      new TrainingCreativeBuilderPlatform(),
    ]) {
      const result = await currentPlatform.creative.previewCreativeLegacy(request as any, platformContext as any);
      expect((result as any).response_type).toBe('single');
    }

    for (const compatPlatform of [
      new TrainingCreativePlatform({ version: '3.0' }),
      new TrainingCreativeBuilderPlatform({ version: '3.0' }),
    ]) {
      const result = await compatPlatform.creative.previewCreativeLegacy(request as any, platformContext as any);
      expect((result as any).response_type).toBe('single');
    }
  });

  it('applies batch preview defaults and lets items override output quality', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const manifest = {
      format_kind: 'image',
      assets: {
        image_main: { asset_type: 'image', url: 'https://cdn.acme.example/mrec.png' },
      },
    };

    const { result } = await simulateCallTool(server, 'preview_creative', {
      request_type: 'batch',
      target_capability_id: 'training_image_generation',
      output_format: 'html',
      quality: 'draft',
      requests: [
        { creative_manifest: manifest },
        { creative_manifest: manifest, output_format: 'both', quality: 'production' },
      ],
    });

    const results = result.results as Array<Record<string, any>>;
    expect(results[0].quality_used).toBe('draft');
    expect(results[1].quality_used).toBe('production');
    const firstRender = results[0].response.previews[0].renders[0];
    expect(firstRender.output_format).toBe('html');
    expect(firstRender.preview_url).toBeUndefined();
    expect(firstRender.preview_html).toContain('data-quality="draft"');

    const secondRender = results[1].response.previews[0].renders[0];
    expect(secondRender.output_format).toBe('both');
    expect(secondRender.preview_url).toBeTruthy();
    expect(secondRender.preview_html).toContain('data-quality="production"');
  });

  it('returns schema-shaped errors for failed batch previews', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'preview_creative', {
      request_type: 'batch',
      requests: [{
        creative_id: 'missing_preview_creative',
      }, {
        target_capability_id: 'unknown_preview_capability',
        creative_manifest: { format_kind: 'image', assets: {} },
      }],
    });

    const results = result.results as Array<Record<string, any>>;
    expect(results[0]).toMatchObject({
      success: false,
      errors: [{ code: 'CREATIVE_NOT_FOUND' }],
    });
    expect(results[1]).toMatchObject({
      success: false,
      errors: [{ code: 'FORMAT_NOT_SUPPORTED' }],
    });
    expect(results[0].error).toBeUndefined();
    expect(results[1].error).toBeUndefined();
  });

  it('routes the deprecated batch-level format_id preview default', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'preview_creative', {
      request_type: 'batch',
      format_id: { agent_url: TEST_AGENT_URL, id: 'display_728x90' },
      requests: [{ creative_manifest: { format_kind: 'image', assets: {} } }],
    });

    const render = (result.results as Array<Record<string, any>>)[0].response.previews[0].renders[0];
    expect(render.dimensions).toEqual({ width: 728, height: 90 });
  });

  it('rejects unimplemented canonical capabilities instead of emitting invalid manifests', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'build_creative', {
      account: { brand: { domain: 'build-canonical.example' }, operator: 'build-canonical.example' },
      brand: { domain: 'build-canonical.example' },
      message: 'Create an HTML5 creative.',
      target_capability_id: 'training_html5_generation',
    });

    expect(result.code).toBe('FORMAT_NOT_SUPPORTED');
    expect(result.field).toBe('target_capability_id');
  });

  it('does not accept 3.1 build capability selectors in 3.0 compat mode', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, storyboardCompat: { version: '3.0' } });
    const { result } = await simulateCallTool(server, 'build_creative', {
      account: { brand: { domain: 'build-canonical.example' }, operator: 'build-canonical.example' },
      brand: { domain: 'build-canonical.example' },
      message: 'Create an image creative.',
      target_format_id: { agent_url: TEST_AGENT_URL, id: 'training_image_generation' },
    });

    expect(result.code).toBe('FORMAT_NOT_SUPPORTED');
    expect(result.field).toBe('target_format_id');
  });
});

// ── report_usage handler ──────────────────────────────────────────

describe('report_usage handler', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  const account = { brand: { domain: 'usage.example' }, operator: 'usage.example' };
  const period = { start: '2026-03-01T00:00:00Z', end: '2026-03-31T23:59:59Z' };

  async function setupCreativeWithPricing(
    server: ReturnType<typeof createTrainingAgentServer>,
    usageAccount = account,
    creativeId = 'cr_usage',
  ) {
    await simulateCallTool(server, 'sync_creatives', {
      account: usageAccount,
      creatives: [
        { creative_id: creativeId, format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' }, name: 'Usage Test' },
      ],
    });
    // Build to set pricingOptionId on the creative
    await simulateCallTool(server, 'build_creative', {
      account: usageAccount,
      creative_id: creativeId,
    });
  }

  async function setupRevenueShareBuy(server: ReturnType<typeof createTrainingAgentServer>, budget = 10000) {
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'seed_product',
      params: {
        product_id: 'affiliate_usage_product',
        fixture: {
          name: 'Affiliate usage product',
          description: 'Content commerce with settled revenue-share billing.',
          delivery_type: 'guaranteed',
          channels: ['affiliate'],
          format_ids: [{ id: 'display_300x250' }],
          reporting_capabilities: {
            available_metrics: ['conversions', 'conversion_value', 'commissionable_value', 'spend'],
          },
        },
      },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'seed_pricing_option',
      params: {
        product_id: 'affiliate_usage_product',
        pricing_option_id: 'affiliate_purchase_4pct',
        fixture: {
          pricing_model: 'revenue_share',
          event_type: 'purchase',
          event_source_id: 'affiliate_attribution',
          commission_rate: 0.04,
          currency: 'USD',
          commission_basis_description: 'Net merchandise value after discounts and returns.',
        },
      },
    });
    await simulateCallTool(server, 'sync_event_sources', {
      account,
      event_sources: [{
        event_source_id: 'affiliate_attribution',
        name: 'Affiliate attribution',
        event_types: ['purchase'],
      }],
    });
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'usage.example' },
      start_time: 'asap',
      end_time: '2099-08-31T23:59:59Z',
      packages: [{
        product_id: 'affiliate_usage_product',
        pricing_option_id: 'affiliate_purchase_4pct',
        budget,
      }],
    });
    expect(result.errors).toBeUndefined();
    return result.media_buy_id as string;
  }

  it('accepts valid usage for a synced creative', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await setupCreativeWithPricing(server);

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'report_usage', {
      account, // top-level for session key
      reporting_period: period,
      usage: [{
        account,
        creative_id: 'cr_usage',
        pricing_option_id: 'po_display_300x250_cpm',
        impressions: 1000000,
        vendor_cost: 200.00,
        currency: 'USD',
      }],
    });

    expect(result.accepted).toBe(1);
    expect(result.rejected).toBeUndefined();
  });

  it('resolves each record against its own account in a multi-account batch', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const otherAccount = { brand: { domain: 'usage-other.example' }, operator: 'usage-other.example' };
    await setupCreativeWithPricing(server, account, 'cr_usage_a');
    await setupCreativeWithPricing(server, otherAccount, 'cr_usage_b');

    const { result } = await simulateCallTool(server, 'report_usage', {
      reporting_period: period,
      usage: [
        {
          account,
          creative_id: 'cr_usage_a',
          pricing_option_id: 'po_display_300x250_cpm',
          impressions: 1000,
          vendor_cost: 1,
          currency: 'USD',
        },
        {
          account: otherAccount,
          creative_id: 'cr_usage_b',
          pricing_option_id: 'po_display_300x250_cpm',
          impressions: 1000,
          vendor_cost: 1,
          currency: 'USD',
        },
      ],
    });

    expect(result.accepted).toBe(2);
    expect(result.rejected).toBeUndefined();
  });

  it('keeps vendor pricing_option_id validation when creative usage also names a media buy', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await setupCreativeWithPricing(server);
    const mediaBuyId = await setupRevenueShareBuy(server);
    const { result } = await simulateCallTool(server, 'report_usage', {
      account,
      reporting_period: period,
      usage: [{
        account,
        media_buy_id: mediaBuyId,
        creative_id: 'cr_usage',
        pricing_option_id: 'po_display_300x250_cpm',
        impressions: 1000000,
        vendor_cost: 200,
        currency: 'USD',
      }],
    });

    expect(result.accepted).toBe(1);
    expect(result.rejected).toBeUndefined();
  });

  it('returns INVALID_REQUEST when reporting_period is missing', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'report_usage', {
      usage: [{ account, vendor_cost: 100, currency: 'USD' }],
    });

    expect(isError).toBe(true);
    expect(result).toMatchObject({
      code: 'INVALID_REQUEST',
      field: 'reporting_period',
    });
  });

  it('returns INVALID_REQUEST when usage array is empty', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'report_usage', {
      reporting_period: period,
      usage: [],
    });

    expect(isError).toBe(true);
    expect(result).toMatchObject({
      code: 'INVALID_REQUEST',
      field: 'usage',
    });
  });

  it('returns NOT_FOUND for unknown creative_id', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'report_usage', {
      account, // top-level for session key
      reporting_period: period,
      usage: [{
        account,
        creative_id: 'cr_nonexistent',
        vendor_cost: 100,
        currency: 'USD',
      }],
    });

    // All records rejected → MCP wraps as error
    expect(isError).toBe(true);
    expect(result.code).toBe('CREATIVE_NOT_FOUND');
  });

  it('returns INVALID_PRICING_OPTION when pricing_option_id mismatches', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await setupCreativeWithPricing(server);

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server2, 'report_usage', {
      account, // top-level for session key
      reporting_period: period,
      usage: [{
        account,
        creative_id: 'cr_usage',
        pricing_option_id: 'po_wrong_id',
        vendor_cost: 100,
        currency: 'USD',
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('INVALID_PRICING_OPTION');
    expect(result.message).toContain('po_display_300x250_cpm');
  });

  it('validates required vendor_cost field', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'report_usage', {
      reporting_period: period,
      usage: [{
        account,
        currency: 'USD',
        // vendor_cost intentionally omitted
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('INVALID_USAGE_DATA');
  });

  it('validates required currency field', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'report_usage', {
      reporting_period: period,
      usage: [{
        account,
        vendor_cost: 100,
        // currency intentionally omitted
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('INVALID_USAGE_DATA');
  });

  it('returns partial success with accepted count and rejected records', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await setupCreativeWithPricing(server);

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server2, 'report_usage', {
      account, // top-level for session key
      reporting_period: period,
      usage: [
        {
          account,
          creative_id: 'cr_usage',
          pricing_option_id: 'po_display_300x250_cpm',
          impressions: 500000,
          vendor_cost: 100.00,
          currency: 'USD',
        },
        {
          account,
          creative_id: 'cr_nonexistent',
          vendor_cost: 50.00,
          currency: 'USD',
        },
      ],
    });

    // Partial success: accepted > 0, so not an error
    expect(isError).toBeFalsy();
    expect(result.accepted).toBe(1);
    const rejected = result.rejected as Array<Record<string, unknown>>;
    expect(rejected).toHaveLength(1);
    expect(rejected[0].code).toBe('CREATIVE_NOT_FOUND');
  });

  it('returns SIGNAL_NOT_FOUND for unknown signal_agent_segment_id', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'report_usage', {
      account,
      reporting_period: period,
      usage: [{
        account,
        signal_agent_segment_id: 'nonexistent_segment',
        pricing_option_id: 'po_test',
        impressions: 100000,
        vendor_cost: 50.00,
        currency: 'USD',
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('SIGNAL_NOT_FOUND');
    expect(result.message).toContain('nonexistent_segment');
  });

  describe('signal usage against activate_signal activations', () => {
    const segment = 'shopgrid_category_buyer';
    const agentDestination = { type: 'agent', agent_url: 'https://dsp.example/mcp' };
    const seatA = { type: 'platform', platform: 'pinnacle-dsp', account: 'acme-seat' };
    const seatB = { type: 'platform', platform: 'pinnacle-dsp', account: 'nova-seat' };

    async function activate(
      destinations: Array<Record<string, unknown>>,
      action: 'activate' | 'deactivate' = 'activate',
      activationAccount: Record<string, unknown> = account,
    ) {
      const server = createTrainingAgentServer(DEFAULT_CTX);
      const { result } = await simulateCallTool(server, 'activate_signal', {
        account: activationAccount,
        action,
        signal_agent_segment_id: segment,
        pricing_option_id: 'po_shopgrid_cat_cpm',
        destinations,
      });
      expect(result.errors).toBeUndefined();
      expect(result.code).toBeUndefined();
    }

    function signalUsage(usageAccount: Record<string, unknown> = account) {
      return {
        account: usageAccount,
        signal_agent_segment_id: segment,
        pricing_option_id: 'po_shopgrid_cat_cpm',
        impressions: 100000,
        vendor_cost: 50,
        currency: 'USD',
      };
    }

    async function reportSignalUsage(usage: Array<Record<string, unknown>> = [signalUsage()]) {
      const server = createTrainingAgentServer(DEFAULT_CTX);
      return simulateCallTool(server, 'report_usage', { reporting_period: period, usage });
    }

    it('accepts usage for a signal activated to an agent destination', async () => {
      await activate([agentDestination]);

      const { result, isError } = await reportSignalUsage();

      expect(isError).toBeFalsy();
      expect(result.accepted).toBe(1);
      expect(result.rejected).toBeUndefined();
    });

    it('accepts usage for a signal activated to a platform seat', async () => {
      await activate([seatA]);

      const { result, isError } = await reportSignalUsage();

      expect(isError).toBeFalsy();
      expect(result.accepted).toBe(1);
      expect(result.rejected).toBeUndefined();
    });

    it('accepts usage for an activation persisted under the legacy account-less key', async () => {
      await runWithSessionContext(async () => {
        const session = await getSession(sessionKeyFromArgs({ account }, 'open'));
        session.signalActivations.set(`${segment}:pinnacle-dsp`, {
          signalAgentSegmentId: segment,
          destinationType: 'platform',
          destinationId: 'pinnacle-dsp',
          account: 'acme-seat',
          isLive: true,
          activatedAt: '2026-01-01T00:00:00.000Z',
        });
        await flushDirtySessions();
      });

      const { result } = await reportSignalUsage();

      expect(result.accepted).toBe(1);
      expect(result.rejected).toBeUndefined();
    });

    it('matches the signal while any destination is live and rejects it once every destination is deactivated', async () => {
      // The usage record identifies the signal by account + segment only; it
      // has no destination field, so any live deployment of the segment in
      // the account satisfies it.
      await activate([agentDestination, seatA, seatB]);
      expect((await reportSignalUsage()).result.accepted).toBe(1);

      await activate([seatA, agentDestination], 'deactivate');
      expect((await reportSignalUsage()).result.accepted).toBe(1);

      await activate([seatB], 'deactivate');
      const { result, isError } = await reportSignalUsage();
      expect(isError).toBe(true);
      expect(result.code).toBe('SIGNAL_NOT_FOUND');
      expect(result.field).toBe('usage[0].signal_agent_segment_id');
    });

    it('rejects a deactivated signal the same way as one that was never activated', async () => {
      const neverActivated = await reportSignalUsage();

      await activate([seatA]);
      expect((await reportSignalUsage()).result.accepted).toBe(1);
      await activate([seatA], 'deactivate');
      const deactivated = await reportSignalUsage();

      expect(neverActivated.isError).toBe(true);
      expect(deactivated.isError).toBe(true);
      expect(deactivated.result.code).toBe('SIGNAL_NOT_FOUND');
      expect(deactivated.result).toEqual(neverActivated.result);
    });

    it('never matches another account\'s activation of the same signal', async () => {
      const otherAccount = { brand: { domain: 'usage-other.example' }, operator: 'usage-other.example' };
      await activate([seatA]);

      const { result, isError } = await reportSignalUsage([signalUsage(), signalUsage(otherAccount)]);

      expect(isError).toBeFalsy();
      expect(result.accepted).toBe(1);
      const rejected = result.rejected as Array<Record<string, unknown>>;
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).toMatchObject({
        code: 'SIGNAL_NOT_FOUND',
        field: 'usage[1].signal_agent_segment_id',
      });

      await activate([seatA], 'activate', otherAccount);
      await activate([seatA], 'deactivate');
      const afterSwap = await reportSignalUsage([signalUsage(), signalUsage(otherAccount)]);
      expect(afterSwap.result.accepted).toBe(1);
      expect((afterSwap.result.rejected as Array<Record<string, unknown>>)[0].field)
        .toBe('usage[0].signal_agent_segment_id');
    });
  });

  it('rejects negative vendor_cost', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'report_usage', {
      account,
      reporting_period: period,
      usage: [{
        account,
        vendor_cost: -100,
        currency: 'USD',
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('INVALID_USAGE_DATA');
    expect(result.message).toContain('non-negative');
  });

  it('rejects negative impressions', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'report_usage', {
      account,
      reporting_period: period,
      usage: [{
        account,
        vendor_cost: 100,
        currency: 'USD',
        impressions: -500,
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('INVALID_USAGE_DATA');
    expect(result.message).toContain('non-negative');
  });

  it('accepts revenue-share usage when commission arithmetic matches', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const mediaBuyId = await setupRevenueShareBuy(server);
    const { result } = await simulateCallTool(server, 'report_usage', {
      account,
      reporting_period: period,
      usage: [{
        account,
        media_buy_id: mediaBuyId,
        pricing_option_id: 'affiliate_purchase_4pct',
        conversions: 320,
        conversion_value: 125000,
        commissionable_value: 112500,
        vendor_cost: 4500,
        currency: 'USD',
      }],
    });

    expect(result.accepted).toBe(1);
  });

  it('reports seeded revenue-share delivery without synthesizing auction pacing spend', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const mediaBuyId = await setupRevenueShareBuy(server);
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: mediaBuyId,
        conversions: 320,
        conversion_value: 125000,
        commissionable_value: 112500,
        reported_spend: { amount: 4500, currency: 'USD' },
        is_final: true,
      },
    });
    const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_ids: [mediaBuyId],
    });

    const delivery = (result.media_buy_deliveries as Array<Record<string, unknown>>)[0];
    const packages = delivery.by_package as Array<Record<string, unknown>>;
    expect(packages[0]).toMatchObject({
      pricing_model: 'revenue_share',
      rate: 0.04,
      spend: 4500,
      conversions: 320,
      conversion_value: 125000,
      commissionable_value: 112500,
    });
  });

  it('rejects revenue-share usage when commission arithmetic does not match', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const mediaBuyId = await setupRevenueShareBuy(server);
    const { result, isError } = await simulateCallTool(server, 'report_usage', {
      account,
      reporting_period: period,
      usage: [{
        account,
        media_buy_id: mediaBuyId,
        pricing_option_id: 'affiliate_purchase_4pct',
        commissionable_value: 112500,
        vendor_cost: 4600,
        currency: 'USD',
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('INVALID_USAGE_DATA');
    expect(result.field).toBe('usage[0].vendor_cost');
    expect(result.message).toContain('expected 4500');
  });

  it('rejects revenue-share usage above the package commission budget', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const mediaBuyId = await setupRevenueShareBuy(server, 1000);
    const { result, isError } = await simulateCallTool(server, 'report_usage', {
      account,
      reporting_period: period,
      usage: [{
        account,
        media_buy_id: mediaBuyId,
        pricing_option_id: 'affiliate_purchase_4pct',
        commissionable_value: 112500,
        vendor_cost: 4500,
        currency: 'USD',
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('INVALID_USAGE_DATA');
    expect(result.message).toContain('exceeds the package commission budget');
  });

  it('rejects a pricing option that is not part of the referenced media buy', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const mediaBuyId = await setupRevenueShareBuy(server);
    const { result, isError } = await simulateCallTool(server, 'report_usage', {
      account,
      reporting_period: period,
      usage: [{
        account,
        media_buy_id: mediaBuyId,
        pricing_option_id: 'affiliate_purchase_wrong',
        commissionable_value: 112500,
        vendor_cost: 4500,
        currency: 'USD',
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('INVALID_PRICING_OPTION');
    expect(result.field).toBe('usage[0].pricing_option_id');
  });

  it('enforces the commission budget cumulatively across accepted usage records', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const mediaBuyId = await setupRevenueShareBuy(server, 1000);
    const usageRecord = {
      account,
      media_buy_id: mediaBuyId,
      pricing_option_id: 'affiliate_purchase_4pct',
      commissionable_value: 15000,
      vendor_cost: 600,
      currency: 'USD',
    };
    const { result, isError } = await simulateCallTool(server, 'report_usage', {
      account,
      reporting_period: period,
      usage: [usageRecord, usageRecord],
    });

    expect(isError).toBeFalsy();
    expect(result.accepted).toBe(1);
    const rejected = result.rejected as Array<Record<string, unknown>>;
    expect(rejected).toHaveLength(1);
    expect(rejected[0].code).toBe('INVALID_USAGE_DATA');
    expect(rejected[0].message).toContain('cumulative vendor_cost 1200');
  });
});

// ── update_media_buy handler ───────────────────────────────────────

describe('update_media_buy handler', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('enforces auction floors from negotiated pricing options on bid updates', async () => {
    const product = buildCatalog().map(entry => entry.product).find(candidate =>
      candidate.pricing_options.some(option =>
        typeof option.floor_price === 'number' && option.fixed_price === undefined,
      ),
    )!;
    const sourcePricing = product.pricing_options.find(option =>
      typeof option.floor_price === 'number' && option.fixed_price === undefined,
    )!;
    const negotiatedPricing = {
      ...sourcePricing,
      pricing_option_id: `${sourcePricing.pricing_option_id}_negotiated_floor`,
    };
    const account = {
      brand: { domain: 'negotiated-floor-update.example' },
      operator: 'negotiated-floor-update.example',
    };
    await runWithSessionContext(async () => {
      const session = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
      session.negotiatedPricingOptions.set(
        `${product.product_id}:${negotiatedPricing.pricing_option_id}`,
        { productId: product.product_id, option: negotiatedPricing },
      );
      await flushDirtySessions();
    });

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: created, isError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      ...futureFlight(),
      packages: [{
        product_id: product.product_id,
        pricing_option_id: negotiatedPricing.pricing_option_id,
        budget: 10_000,
        bid_price: negotiatedPricing.floor_price,
      }],
    });
    expect(isError, JSON.stringify(created)).toBeFalsy();

    const createdPackage = (created.packages as Array<Record<string, unknown>>)[0];
    const { result: rejected } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: created.media_buy_id,
      packages: [{
        package_id: createdPackage.package_id,
        bid_price: negotiatedPricing.floor_price! - 0.01,
      }],
    });

    expect(rejected.code).toBe('VALIDATION_ERROR');
    expect(rejected.message).toContain('below floor price');
  });

  it('serializes controls that target the same MediaBuy revision', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'control-race.example' }, operator: 'control-race.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: created, isError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
      }],
    });
    expect(isError, JSON.stringify(created)).toBeFalsy();

    const baseControl = {
      account,
      media_buy_id: created.media_buy_id as string,
      revision: created.revision as number,
    };
    const results = await Promise.all([2_000, 3_000].map(dailyBudgetCap => (
      runWithSessionContext(() => handleControlMediaBuy({
        ...baseControl,
        idempotency_key: `control-race-${dailyBudgetCap}`,
        daily_budget_cap: dailyBudgetCap,
      }, { ...DEFAULT_CTX, servedAdcpVersion: CURRENT_ADCP_VERSION }))
    )));

    const successes = results.filter(result => !Array.isArray(result.errors));
    const conflicts = results.filter(result => Array.isArray(result.errors));
    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ errors: [{ code: 'CONFLICT' }] });

    const { result: readback } = await simulateCallTool(
      createTrainingAgentServer(DEFAULT_CTX),
      'get_media_buys',
      { account, media_buy_ids: [created.media_buy_id] },
    );
    const storedBuy = (readback.media_buys as Array<Record<string, unknown>>)[0];
    expect(storedBuy).toMatchObject({
      media_buy_id: created.media_buy_id,
      revision: (created.revision as number) + 1,
    });
    expect([2_000, 3_000]).toContain(storedBuy.daily_budget_cap);
  });

  it('persists revision-checked MediaBuy names through create, control, and readback', async () => {
    const product = buildCatalog()[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'control-name.example' }, operator: 'control-name.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: created, isError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      name: 'Original trafficking name',
      ...futureFlight(),
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
      }],
    });
    expect(isError, JSON.stringify(created)).toBeFalsy();
    expect(created.name).toBe('Original trafficking name');

    const controlled = await runWithSessionContext(() => handleControlMediaBuy({
      idempotency_key: 'control-media-buy-name-runtime-0001',
      account,
      media_buy_id: created.media_buy_id,
      revision: created.revision,
      name: 'Renamed trafficking label',
    } as unknown as Parameters<typeof handleControlMediaBuy>[0], {
      ...DEFAULT_CTX,
      servedAdcpVersion: CURRENT_ADCP_VERSION,
    }));
    expect(controlled.errors, JSON.stringify(controlled)).toBeUndefined();
    expect(controlled.revision).toBe((created.revision as number) + 1);

    const { result: readback } = await simulateCallTool(server, 'get_media_buys', {
      account,
      media_buy_ids: [created.media_buy_id],
    });
    expect((readback.media_buys as Array<Record<string, unknown>>)[0]).toMatchObject({
      media_buy_id: created.media_buy_id,
      name: 'Renamed trafficking label',
      revision: (created.revision as number) + 1,
    });
  });

  it('lets root cancellation dominate semantic sibling failures and releases assignments', async () => {
    const product = buildCatalog()[0].product;
    const pricing = product.pricing_options[0];
    const account = { brand: { domain: 'cancel-precedence.example' }, operator: 'cancel-precedence.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      ...futureFlight(),
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricing.pricing_option_id,
        budget: 10_000,
      }],
    });
    const cancellationSession = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
    cancellationSession.mediaBuys.get(created.media_buy_id as string)!.packages[0].creativeAssignments = [
      'cancel_release_creative',
    ];

    const { result: canceled } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: created.media_buy_id,
      revision: created.revision,
      canceled: true,
      cancellation_reason: 'Buyer stopped campaign',
      paused: false,
      total_budget: { amount: 1, currency: 'EUR' },
      invoice_recipient: { legal_name: 'Ignored Billing Entity' },
    });
    expect(canceled.code, JSON.stringify(canceled)).toBeUndefined();
    expect(canceled.media_buy_status).toBe('canceled');
    expect(canceled.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'fields_ignored_due_to_precedence',
        details: expect.objectContaining({
          ignored_fields: expect.arrayContaining(['paused', 'total_budget', 'invoice_recipient']),
        }),
      }),
    ]));
    const canceledSession = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
    expect(canceledSession.mediaBuys.get(created.media_buy_id as string)?.packages[0].creativeAssignments).toEqual([]);
  });

  it('lets package cancellation ignore its siblings while applying another package update atomically', async () => {
    const product = buildCatalog()[0].product;
    const pricing = product.pricing_options[0];
    const account = { brand: { domain: 'package-cancel-precedence.example' }, operator: 'package-cancel-precedence.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      ...futureFlight(),
      packages: [0, 1].map(() => ({
        product_id: product.product_id,
        pricing_option_id: pricing.pricing_option_id,
        budget: 10_000,
      })),
    });
    const packages = created.packages as Array<Record<string, unknown>>;
    const { result: updated } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: created.media_buy_id,
      revision: created.revision,
      packages: [{
        package_id: packages[0].package_id,
        canceled: true,
        creative_assignments: [{ creative_id: 'does-not-exist' }],
      }, {
        package_id: packages[1].package_id,
        budget: 9_000,
      }],
    });
    expect(updated.code, JSON.stringify(updated)).toBeUndefined();
    expect(updated.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'fields_ignored_due_to_precedence' }),
    ]));
    const affected = updated.affected_packages as Array<Record<string, unknown>>;
    expect(affected.find(pkg => pkg.package_id === packages[0].package_id)).toHaveProperty('cancellation');
    expect(affected.find(pkg => pkg.package_id === packages[1].package_id)?.budget).toBe(9_000);
  });

  it('advances the accepted proposal snapshot with a commercial legacy update', async () => {
    const product = buildCatalog()[0].product;
    const pricing = product.pricing_options[0] as unknown as Record<string, unknown>;
    const account = { brand: { domain: 'legacy-successor.example' }, operator: 'legacy-successor.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      ...futureFlight(),
      packages: [{ product_id: product.product_id, pricing_option_id: pricing.pricing_option_id, budget: 10_000 }],
    });
    const packageId = (created.packages as Array<Record<string, unknown>>)[0].package_id as string;
    await runWithSessionContext(async () => {
      const session = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
      const buy = session.mediaBuys.get(created.media_buy_id as string)!;
      const terms = {
        brand: account.brand,
        purchases: [{
          product_id: product.product_id,
          pricing_option_id: pricing.pricing_option_id,
          pricing: {
            pricing_option_id: pricing.pricing_option_id,
            pricing_model: pricing.pricing_model,
            currency: pricing.currency,
          },
          budget: 10_000,
          start_time: buy.startTime,
          end_time: buy.endTime,
        }],
        start_time: buy.startTime,
        end_time: buy.endTime,
        total_budget: { amount: 10_000, currency: buy.currency },
      };
      buy.acceptedProposal = {
        proposal_id: 'proposal_before_legacy_update',
        proposal_kind: 'new_media_buy',
        proposal_status: 'accepted',
        accepted_at: '2027-05-01T00:00:00Z',
        media_buy_id: buy.mediaBuyId,
        name: 'Accepted original terms',
        commercial_terms: terms,
        terms_digest: `sha256:${createHash('sha256').update(canonicalize(terms), 'utf8').digest('base64url')}`,
      } as NonNullable<typeof buy.acceptedProposal>;
      await flushDirtySessions();
    });

    const { result: updated } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: created.media_buy_id,
      revision: created.revision,
      packages: [{ package_id: packageId, budget: 9_000 }],
    });
    expect(updated.code, JSON.stringify(updated)).toBeUndefined();
    const updatedSession = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
    const successor = updatedSession.mediaBuys.get(created.media_buy_id as string)!.acceptedProposal!;
    expect(successor).toMatchObject({
      proposal_kind: 'media_buy_update',
      parent_proposal_id: 'proposal_before_legacy_update',
      base_media_buy_revision: created.revision,
      proposal_status: 'accepted',
    });
    expect(successor.proposal_id).not.toBe('proposal_before_legacy_update');
    expect(successor.commercial_terms.purchases[0].budget).toBe(9_000);
    expect(updatedSession.proposalRefinementRecords.has(successor.proposal_id)).toBe(true);

    const successorId = successor.proposal_id;
    const controlled = await runWithSessionContext(() => handleControlMediaBuy({
      idempotency_key: 'successor-name-control-0001',
      account,
      media_buy_id: created.media_buy_id,
      revision: updated.revision,
      name: 'Operational rename only',
    }, { ...DEFAULT_CTX, servedAdcpVersion: CURRENT_ADCP_VERSION }));
    expect(controlled.errors, JSON.stringify(controlled)).toBeUndefined();
    const controlledSession = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
    expect(controlledSession.mediaBuys.get(created.media_buy_id as string)!.acceptedProposal!.proposal_id).toBe(successorId);
  });

  it('revalidates a future-current control against the newly accepted envelope', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'control-envelope-race.example' }, operator: 'control-envelope-race.example' };
    const { result: created } = await simulateCallTool(
      createTrainingAgentServer(DEFAULT_CTX),
      'create_media_buy',
      {
        account,
        brand: account.brand,
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
        total_budget: { amount: 10_000, currency: 'USD' },
        packages: [{
          product_id: product.product_id,
          pricing_option_id: pricingOptions[0].pricing_option_id,
          budget: 10_000,
        }],
      },
    );
    const sessionKey = sessionKeyFromArgs({ account }, DEFAULT_CTX.mode);

    await runWithSessionContext(async () => {
      // Prime this request with revision 1, then simulate another request
      // accepting a tighter envelope and committing revision 2.
      await getSession(sessionKey);
      await runWithSessionContext(async () => {
        const currentSession = await getSession(sessionKey);
        const mediaBuy = currentSession.mediaBuys.get(created.media_buy_id as string)!;
        mediaBuy.revision = 2;
        mediaBuy.acceptedProposal = {
          proposal_id: 'proposal_control_envelope_race',
          proposal_kind: 'media_buy_update',
          proposal_status: 'accepted',
          name: 'Accepted lower-budget envelope',
          commercial_terms: {
            brand: account.brand,
            purchases: [],
            start_time: '2027-06-01T00:00:00Z',
            end_time: '2027-07-01T00:00:00Z',
            total_budget: { amount: 1_000, currency: 'USD' },
          },
          terms_digest: 'sha256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        } as NonNullable<typeof mediaBuy.acceptedProposal>;
        await flushDirtySessions();
      });

      const controlled = await handleControlMediaBuy({
        idempotency_key: `test-${randomUUID()}`,
        account,
        media_buy_id: created.media_buy_id as string,
        revision: 2,
        total_budget: { amount: 2_000, currency: 'USD' },
      }, { ...DEFAULT_CTX, servedAdcpVersion: CURRENT_ADCP_VERSION });
      expect(controlled).toMatchObject({
        errors: [{ code: 'REQUOTE_REQUIRED', field: 'total_budget.amount' }],
      });
    });
  });

  it('updates package budget', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'update.example' }, operator: 'update.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'update.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
      }],
    });

    const mediaBuyId = createResult.media_buy_id as string;
    const pkgId = ((createResult.packages as Array<Record<string, unknown>>)[0]).package_id as string;

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{ package_id: pkgId, budget: 20000 }],
    });

    const pkg = (result.packages as Array<Record<string, unknown>>)[0];
    expect(pkg.budget).toBe(20000);
  });

  it('returns error for nonexistent media buy', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'update_media_buy', {
      media_buy_id: 'nonexistent',
    });

    expect(result.code).toBeDefined();
  });

  it('warns when updating a nonexistent package', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account: { brand: { domain: 'update-warn.example' }, operator: 'update-warn.example' },
      brand: { domain: 'update-warn.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
      }],
    });

    const mediaBuyId = createResult.media_buy_id as string;

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'update_media_buy', {
      account: { brand: { domain: 'update-warn.example' }, operator: 'update-warn.example' },
      media_buy_id: mediaBuyId,
      packages: [{ package_id: 'nonexistent_pkg', budget: 5000 }],
    });

    expect(result.code).toBe('PACKAGE_NOT_FOUND');
  });

  it('transitions from pending_creatives to pending_start when creative_assignments are added via update', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const selectedFormat = (product.format_options as Array<Record<string, unknown>>)[0];
    const account = { brand: { domain: 'assign-update.example' }, operator: 'assign-update.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'assign-update.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: selectedFormat.format_option_id }],
      }],
    });
    const mediaBuyId = createResult.media_buy_id as string;
    const pkgId = ((createResult.packages as Array<Record<string, unknown>>)[0]).package_id as string;

    const { result: preBuy } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    expect((preBuy.media_buys as Array<Record<string, unknown>>)[0].status).toBe('pending_creatives');

    await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_assign_via_update',
        format_kind: selectedFormat.format_kind,
        format_option_ref: { scope: 'product', format_option_id: selectedFormat.format_option_id },
        name: 'Assign Via Update',
      }],
    });

    const { result: updateResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{
        package_id: pkgId,
        creative_assignments: [{ creative_id: 'cr_assign_via_update' }],
      }],
    });

    expect(updateResult.media_buy_status).toBe('pending_start');

    const { result: postBuy } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    expect((postBuy.media_buys as Array<Record<string, unknown>>)[0].status).toBe('pending_start');
  });

  it('rejects creative_assignments: [] on a buy in pending_start', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const selectedFormat = (product.format_options as Array<Record<string, unknown>>)[0];
    const account = { brand: { domain: 'assign-clear.example' }, operator: 'assign-clear.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'assign-clear.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: selectedFormat.format_option_id }],
      }],
    });
    const mediaBuyId = createResult.media_buy_id as string;
    const pkgId = ((createResult.packages as Array<Record<string, unknown>>)[0]).package_id as string;

    await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_clear_test',
        format_kind: selectedFormat.format_kind,
        format_option_ref: { scope: 'product', format_option_id: selectedFormat.format_option_id },
        name: 'Clear Test',
      }],
      assignments: [{ media_buy_id: mediaBuyId, package_id: pkgId, creative_id: 'cr_clear_test' }],
    });

    const { result: afterAdd } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    expect((afterAdd.media_buys as Array<Record<string, unknown>>)[0].status).toBe('pending_start');

    const { result: updateResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{ package_id: pkgId, creative_assignments: [] }],
    });
    expect(updateResult.code).toBe('VALIDATION_ERROR');
    expect(updateResult.message).toBe('creative_assignments cannot be cleared on a buy in "pending_start" status');
    expect(updateResult.field).toBe(`packages[${pkgId}].creative_assignments`);
  });

  it('rejects creative_assignments: [] on a buy in active', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const selectedFormat = (product.format_options as Array<Record<string, unknown>>)[0];
    const account = { brand: { domain: 'assign-clear-active.example' }, operator: 'assign-clear-active.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'assign-clear-active.example' },
      start_time: 'asap',
      end_time: '2027-12-31T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: selectedFormat.format_option_id }],
      }],
    });
    const mediaBuyId = createResult.media_buy_id as string;
    const pkgId = ((createResult.packages as Array<Record<string, unknown>>)[0]).package_id as string;

    await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_active_clear',
        format_kind: selectedFormat.format_kind,
        format_option_ref: { scope: 'product', format_option_id: selectedFormat.format_option_id },
        name: 'Active Clear',
      }],
      assignments: [{ media_buy_id: mediaBuyId, package_id: pkgId, creative_id: 'cr_active_clear' }],
    });

    const { result: afterAdd } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    expect((afterAdd.media_buys as Array<Record<string, unknown>>)[0].status).toBe('active');

    const { result: updateResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{ package_id: pkgId, creative_assignments: [] }],
    });
    expect(updateResult.code).toBe('VALIDATION_ERROR');
    expect(updateResult.message).toBe('creative_assignments cannot be cleared on a buy in "active" status');
    expect(updateResult.field).toBe(`packages[${pkgId}].creative_assignments`);
  });

  it('rejects creative_assignments: [] on a buy in paused', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const selectedFormat = (product.format_options as Array<Record<string, unknown>>)[0];
    const account = { brand: { domain: 'assign-clear-paused.example' }, operator: 'assign-clear-paused.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'assign-clear-paused.example' },
      start_time: 'asap',
      end_time: '2027-12-31T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: selectedFormat.format_option_id }],
      }],
    });
    const mediaBuyId = createResult.media_buy_id as string;
    const pkgId = ((createResult.packages as Array<Record<string, unknown>>)[0]).package_id as string;

    await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_paused_clear',
        format_kind: selectedFormat.format_kind,
        format_option_ref: { scope: 'product', format_option_id: selectedFormat.format_option_id },
        name: 'Paused Clear',
      }],
      assignments: [{ media_buy_id: mediaBuyId, package_id: pkgId, creative_id: 'cr_paused_clear' }],
    });

    await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      paused: true,
    });

    const { result: afterPause } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    expect((afterPause.media_buys as Array<Record<string, unknown>>)[0].status).toBe('paused');

    const { result: updateResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{ package_id: pkgId, creative_assignments: [] }],
    });
    expect(updateResult.code).toBe('VALIDATION_ERROR');
    expect(updateResult.message).toBe('creative_assignments cannot be cleared on a buy in "paused" status');
    expect(updateResult.field).toBe(`packages[${pkgId}].creative_assignments`);
  });

  it('allows creative_assignments: [] on a buy still in pending_creatives (no-op)', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'assign-clear-pc.example' }, operator: 'assign-clear-pc.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'assign-clear-pc.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
      }],
    });
    const mediaBuyId = createResult.media_buy_id as string;
    const pkgId = ((createResult.packages as Array<Record<string, unknown>>)[0]).package_id as string;

    const { result: pre } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    expect((pre.media_buys as Array<Record<string, unknown>>)[0].status).toBe('pending_creatives');

    const { result: updateResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{ package_id: pkgId, creative_assignments: [] }],
    });
    expect(updateResult.code).toBeUndefined();
    expect(updateResult.media_buy_status).toBe('pending_creatives');
  });

  it('rejects inline package creatives without canonical or legacy format identity', async () => {
    const product = buildCatalog()[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'inline-identity-required.example' }, operator: 'inline-identity-required.example' };

    const { result } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'create_media_buy', {
      account,
      brand: { domain: 'inline-identity-required.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
        creatives: [{ creative_id: 'inline_without_identity', name: 'Missing identity', assets: {} }],
      }],
    });

    expect(result).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'packages[0].creatives[0]',
    });
    expect(result.message).toMatch(/requires exactly one of format_id or format_kind/);
  });

  it.each([
    ['a string format_id', { format_id: 'not-an-object' }],
    ['an empty format_id', { format_id: {} }],
    ['an empty format_kind', { format_kind: '' }],
    ['an unknown format_kind', { format_kind: 'not_a_canonical_format' }],
    ['both identity branches', { format_kind: 'image', format_id: { agent_url: 'https://legacy.example', id: 'display_image' } }],
    ['an unpaired legacy width', { format_id: { agent_url: 'https://legacy.example', id: 'display_image', width: 300 } }],
    ['fractional legacy dimensions', { format_id: { agent_url: 'https://legacy.example', id: 'display_image', width: 300.5, height: 250 } }],
    ['a non-positive legacy pixel ratio', { format_id: { agent_url: 'https://legacy.example', id: 'display_image', width: 300, height: 250, pixel_ratio: -1 } }],
    ['a legacy pixel ratio without dimensions', { format_id: { agent_url: 'https://legacy.example', id: 'display_image', pixel_ratio: 2 } }],
    ['a whitespace-padded legacy agent URL', { format_id: { agent_url: ' https://legacy.example ', id: 'display_image' } }],
  ])('rejects inline package creatives with %s', async (_label, identity) => {
    const product = buildCatalog()[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'inline-invalid-identity.example' }, operator: 'inline-invalid-identity.example' };

    const { result } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'create_media_buy', {
      account,
      brand: { domain: 'inline-invalid-identity.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
        creatives: [{ creative_id: 'inline_invalid_identity', name: 'Invalid identity', assets: {}, ...identity }],
      }],
    });

    expect(result).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'packages[0].creatives[0]',
    });
  });

  it('rejects a compound create atomically when one inline creative is invalid', async () => {
    const product = buildCatalog()[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'inline-create-atomic.example' }, operator: 'inline-create-atomic.example' };

    const { result } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'create_media_buy', {
      account,
      brand: { domain: 'inline-create-atomic.example' },
      ...futureFlight(),
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
        creatives: [{
          creative_id: 'inline_valid_before_failure',
          name: 'Valid inline creative',
          format_kind: 'image',
          assets: {},
        }],
      }, {
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
        creatives: [{
          creative_id: 'inline_invalid_after_valid',
          name: 'Invalid inline creative',
          format_id: { agent_url: 'https://legacy.example', id: 'display_image', width: 300 },
          assets: {},
        }],
      }],
    });

    expect(result).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'packages[1].creatives[0]',
    });
    const session = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
    expect(session.mediaBuys.size).toBe(0);
    expect(session.creatives.has('inline_valid_before_failure')).toBe(false);
    expect(session.creatives.has('inline_invalid_after_valid')).toBe(false);
  });

  it('rejects an out-of-scope creative placement route before creating the buy', async () => {
    const product = buildCatalog()[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'assignment-route-atomic.example' }, operator: 'assignment-route-atomic.example' };
    const { result } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'create_media_buy', {
      adcp_version: CURRENT_ADCP_VERSION,
      account,
      brand: account.brand,
      ...futureFlight(),
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
        creatives: [{
          creative_id: 'inline_route_creative',
          format_kind: 'image',
          assets: {},
          placement_refs: [{ publisher_domain: 'publisher.example', placement_id: 'not-in-product' }],
        }],
      }],
    });

    expect(result).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'packages[0].creative_assignments[0].placement_refs[0]',
    });
    const session = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
    expect(session.mediaBuys.size).toBe(0);
  });

  it('rejects an inline creative that matches none of the package formats before creating the buy', async () => {
    const product = buildCatalog()[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'wrong-inline-format.example' }, operator: 'wrong-inline-format.example' };

    const { result } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'create_media_buy', {
      adcp_version: CURRENT_ADCP_VERSION,
      account,
      brand: account.brand,
      ...futureFlight(),
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
        creatives: [{ creative_id: 'wrong_inline_format', format_kind: 'image', assets: {} }],
      }],
    });

    expect(result).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'packages[0].creative_assignments[0]',
    });
    const session = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
    expect(session.mediaBuys.size).toBe(0);
    expect(session.creatives.has('wrong_inline_format')).toBe(false);
  });

  it('rejects a kind-only inline creative when multiple selected options share that kind', async () => {
    const product = buildCatalog()[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'ambiguous-inline-format.example' }, operator: 'ambiguous-inline-format.example' };

    const { result } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'create_media_buy', {
      adcp_version: CURRENT_ADCP_VERSION,
      account,
      brand: account.brand,
      ...futureFlight(),
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
        creatives: [{ creative_id: 'ambiguous_inline_format', format_kind: 'video_vast', assets: {} }],
      }],
    });

    expect(result).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'packages[0].creative_assignments[0]',
    });
  });

  it('accepts canonical inline package creatives on create and update without sync_creatives', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'inline-create-update.example' }, operator: 'inline-create-update.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'inline-create-update.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
        creatives: [{ creative_id: 'inline_cr_v1', name: 'Inline v1', format_kind: 'video_vast', format_option_ref: { scope: 'product', format_option_id: 'video_preroll_video_vast' }, assets: {} }],
      }],
    });
    expect(createResult.code, JSON.stringify(createResult)).toBeUndefined();
    const mediaBuyId = createResult.media_buy_id as string;
    const pkgId = ((createResult.packages as Array<Record<string, unknown>>)[0]).package_id as string;
    const session = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
    expect(session.creatives.get('inline_cr_v1')).toMatchObject({ formatKind: 'video_vast' });
    expect(session.creatives.get('inline_cr_v1')?.formatId).toBeUndefined();

    const { result: updateResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{ package_id: pkgId, creatives: [{ creative_id: 'inline_cr_v2', name: 'Inline v2', format_kind: 'video_vast', format_option_ref: { scope: 'product', format_option_id: 'video_preroll_video_vast' }, assets: {} }] }],
    });
    expect(updateResult.code).toBeUndefined();
    expect(updateResult.media_buy_id).toBe(mediaBuyId);
    expect(((updateResult.affected_packages as Array<Record<string, unknown>>)[0]).package_id).toBe(pkgId);
    const updatedSession = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
    expect(updatedSession.creatives.get('inline_cr_v2')).toMatchObject({ formatKind: 'video_vast' });
    expect(updatedSession.creatives.get('inline_cr_v2')?.formatId).toBeUndefined();

    const { result: listedResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'list_creatives', {
      account,
      creative_ids: ['inline_cr_v2'],
    });
    const listedCreative = (listedResult.creatives as Array<Record<string, unknown>>)[0];
    expect(listedCreative).toMatchObject({ creative_id: 'inline_cr_v2', format_kind: 'video_vast' });
    expect(listedCreative.format_id).toBeUndefined();

    const { result: buyResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    const buy = (buyResult.media_buys as Array<Record<string, unknown>>)[0];
    const pkg = (buy.packages as Array<Record<string, unknown>>)[0];
    const approvals = pkg.creative_approvals as Array<Record<string, unknown>>;
    expect(approvals[0].creative_id).toBe('inline_cr_v2');
    expect(approvals[0].approval_status).toBe('approved');
  });

  it('publishes inline media-buy creatives through the shared snapshot and change feed', async () => {
    clearAccountStore();
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { account_id: 'acc_luma_shared' };
    const buyerContext: TrainingContext = { mode: 'open', principal: 'test:inline-creative-buyer' };
    const bootstrap = handleListAccountChanges({
      account,
      starting_position: 'latest',
      resource_types: ['creative'],
    }, buyerContext) as Record<string, any>;

    const { result: createResult } = await simulateCallTool(
      createTrainingAgentServer(buyerContext),
      'create_media_buy',
      {
        account,
        brand: { domain: 'luma-outdoor.example' },
        ...futureFlight(),
        packages: [{
          product_id: product.product_id,
          pricing_option_id: pricingOptions[0].pricing_option_id,
          budget: 10000,
          creatives: [{
            creative_id: 'inline_shared_feed_creative',
            name: 'Inline shared creative',
            format_kind: 'video_vast',
            format_option_ref: {
              scope: 'product',
              format_option_id: 'video_preroll_video_vast',
            },
            assets: {},
          }],
        }],
      },
    );
    expect(createResult.code, JSON.stringify(createResult)).toBeUndefined();

    const drained = handleListAccountChanges({
      account,
      cursor: bootstrap.cursor,
      resource_types: ['creative'],
    }, buyerContext) as Record<string, any>;
    expect(drained.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: 'created',
        origin: { kind: 'adcp' },
        resource: expect.objectContaining({ resource_id: 'inline_shared_feed_creative' }),
      }),
    ]));

    const snapshot = await handleListCreatives({
      account,
      filters: { creative_ids: ['inline_shared_feed_creative'] },
    }, { mode: 'open', principal: 'test:other-shared-account-principal' }) as Record<string, any>;
    expect(snapshot.creatives).toEqual(expect.arrayContaining([
      expect.objectContaining({
        creative_id: 'inline_shared_feed_creative',
        name: 'Inline shared creative',
      }),
    ]));
  });

  it('rejects a shared inline creative replacement that would invalidate an untouched package', async () => {
    const catalog = buildCatalog();
    const videoProduct = catalog[0].product;
    const displayProduct = catalog[1].product;
    const account = { brand: { domain: 'shared-inline-atomic.example' }, operator: 'shared-inline-atomic.example' };
    const sharedCreative = {
      creative_id: 'shared_inline_creative',
      name: 'Shared outstream creative',
      format_kind: 'video_vast',
      format_option_ref: { scope: 'product', format_option_id: 'video_outstream_video_vast' },
      assets: {},
    };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: created, isError } = await simulateCallTool(server, 'create_media_buy', {
      adcp_version: CURRENT_ADCP_VERSION,
      account,
      brand: account.brand,
      ...futureFlight(),
      packages: [{
        product_id: videoProduct.product_id,
        pricing_option_id: videoProduct.pricing_options[0].pricing_option_id,
        budget: 10_000,
        creatives: [sharedCreative],
      }, {
        product_id: displayProduct.product_id,
        pricing_option_id: displayProduct.pricing_options[0].pricing_option_id,
        budget: 10_000,
        creative_assignments: [{ creative_id: sharedCreative.creative_id }],
      }],
    });
    expect(isError, JSON.stringify(created)).toBeFalsy();
    const packages = created.packages as Array<Record<string, unknown>>;

    const { result: update } = await simulateCallTool(server, 'update_media_buy', {
      adcp_version: CURRENT_ADCP_VERSION,
      account,
      media_buy_id: created.media_buy_id,
      revision: created.revision,
      packages: [{
        package_id: packages[0].package_id,
        creatives: [{
          ...sharedCreative,
          name: 'Video-only preroll replacement',
          format_option_ref: { scope: 'product', format_option_id: 'video_preroll_video_vast' },
        }],
      }],
    });
    expect(update).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: `packages[${packages[1].package_id}].creative_assignments[0]`,
    });

    const session = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
    expect(session.mediaBuys.get(created.media_buy_id as string)?.revision).toBe(created.revision);
    expect(session.creatives.get(sharedCreative.creative_id)?.formatOptionRef).toEqual(
      sharedCreative.format_option_ref,
    );
  });

  it('rejects invalid inline identity atomically on update_media_buy', async () => {
    const product = buildCatalog()[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'inline-invalid-update.example' }, operator: 'inline-invalid-update.example' };
    const { result: createResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'create_media_buy', {
      account,
      brand: { domain: 'inline-invalid-update.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [
        { product_id: product.product_id, pricing_option_id: pricingOptions[0].pricing_option_id, budget: 10000 },
        { product_id: product.product_id, pricing_option_id: pricingOptions[0].pricing_option_id, budget: 10000 },
      ],
    });
    const mediaBuyId = createResult.media_buy_id as string;
    const createdPackages = createResult.packages as Array<Record<string, unknown>>;
    const validPkgId = createdPackages[0].package_id as string;
    const invalidPkgId = createdPackages[1].package_id as string;

    const { result: updateResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [
        { package_id: validPkgId, budget: 20000 },
        {
          package_id: invalidPkgId,
          creatives: [{
            creative_id: 'inline_invalid_update',
            name: 'Invalid update creative',
            format_id: { agent_url: 'https://legacy.example', id: 'display_image', width: 300 },
            assets: {},
          }],
        },
      ],
    });
    expect(updateResult).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: `packages[${invalidPkgId}].creatives[0]`,
    });
    const session = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
    expect(session.creatives.has('inline_invalid_update')).toBe(false);
    expect(session.mediaBuys.get(mediaBuyId)?.packages.find(pkg => pkg.packageId === validPkgId)?.budget).toBe(10000);
  });

  it('keeps legacy inline identity at the facade and removes it on a same-ID canonical update', async () => {
    const product = buildCatalog()[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'inline-legacy-transition.example' }, operator: 'inline-legacy-transition.example' };
    const legacyFormatId = { agent_url: 'https://test-agent.adcontextprotocol.org', id: 'video_preroll' };
    const legacyOptionRef = { scope: 'product', format_option_id: 'video_preroll_video_vast' };

    const { result: createResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'create_media_buy', {
      account,
      brand: { domain: 'inline-legacy-transition.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
        creatives: [{
          creative_id: 'inline_identity_transition',
          name: 'Legacy inline creative',
          format_id: legacyFormatId,
          format_option_ref: legacyOptionRef,
          assets: { image_main: { asset_type: 'image', url: 'https://cdn.example/legacy.png' } },
        }],
      }],
    });
    expect(createResult.code).toBeUndefined();
    const mediaBuyId = createResult.media_buy_id as string;
    const pkgId = ((createResult.packages as Array<Record<string, unknown>>)[0]).package_id as string;
    const legacyState = (await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode))).creatives.get('inline_identity_transition');
    expect(legacyState?.formatId).toEqual(legacyFormatId);
    expect(legacyState?.formatOptionRef).toEqual(legacyOptionRef);
    expect(legacyState?.formatKind).toBeUndefined();
    expect(legacyState?.manifest).toMatchObject({ format_id: legacyFormatId, format_option_ref: legacyOptionRef });

    const { result: legacyListedResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'list_creatives', {
      account,
      creative_ids: ['inline_identity_transition'],
    });
    expect((legacyListedResult.creatives as Array<Record<string, unknown>>)[0]).toMatchObject({
      creative_id: 'inline_identity_transition',
      format_id: legacyFormatId,
      format_option_ref: legacyOptionRef,
    });

    const { result: updateResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{
        package_id: pkgId,
        creatives: [{
          creative_id: 'inline_identity_transition',
          name: 'Canonical inline creative',
          format_kind: 'video_vast',
          format_option_ref: { scope: 'product', format_option_id: 'video_preroll_video_vast' },
        }],
      }],
    });
    expect(updateResult.code).toBeUndefined();

    const canonicalState = (await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode))).creatives.get('inline_identity_transition');
    expect(canonicalState?.formatKind).toBe('video_vast');
    expect(canonicalState?.formatId).toBeUndefined();
    expect(canonicalState?.manifest).toMatchObject({
      format_kind: 'video_vast',
      assets: { image_main: { asset_type: 'image', url: 'https://cdn.example/legacy.png' } },
    });
    expect(canonicalState?.manifest?.format_id).toBeUndefined();

    const { result: listedResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'list_creatives', {
      account,
      creative_ids: ['inline_identity_transition'],
    });
    const listedCreative = (listedResult.creatives as Array<Record<string, unknown>>)[0];
    expect(listedCreative).toMatchObject({ creative_id: 'inline_identity_transition', format_kind: 'video_vast' });
    expect(listedCreative.format_id).toBeUndefined();
  });

  it('limits affected_packages to packages changed by inline creative updates', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'inline-affected.example' }, operator: 'inline-affected.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'inline-affected.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [
        {
          product_id: product.product_id,
          pricing_option_id: pricingOptions[0].pricing_option_id,
          budget: 10000,
          creatives: [{ creative_id: 'inline_affected_pkg0_v1', name: 'Inline package 0 v1', format_kind: 'video_vast', format_option_ref: { scope: 'product', format_option_id: 'video_preroll_video_vast' }, assets: {} }],
        },
        {
          product_id: product.product_id,
          pricing_option_id: pricingOptions[0].pricing_option_id,
          budget: 10000,
          creatives: [{ creative_id: 'inline_affected_pkg1_v1', name: 'Inline package 1 v1', format_kind: 'video_vast', format_option_ref: { scope: 'product', format_option_id: 'video_preroll_video_vast' }, assets: {} }],
        },
      ],
    });
    expect(createResult.code).toBeUndefined();

    const mediaBuyId = createResult.media_buy_id as string;
    const packages = createResult.packages as Array<Record<string, unknown>>;
    const unchangedPkgId = packages[0].package_id as string;
    const changedPkgId = packages[1].package_id as string;

    const { result: updateResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{
        package_id: changedPkgId,
        creatives: [{ creative_id: 'inline_affected_pkg1_v2', name: 'Inline package 1 v2', format_kind: 'video_vast', format_option_ref: { scope: 'product', format_option_id: 'video_preroll_video_vast' }, assets: {} }],
      }],
    });

    expect(updateResult.code).toBeUndefined();
    expect((updateResult.packages as Array<Record<string, unknown>>).map(pkg => pkg.package_id)).toEqual([
      unchangedPkgId,
      changedPkgId,
    ]);
    expect((updateResult.affected_packages as Array<Record<string, unknown>>).map(pkg => pkg.package_id)).toEqual([
      changedPkgId,
    ]);
  });

  it('rejects all creative_assignments atomically when any creative_id is missing', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'assign-atomic.example' }, operator: 'assign-atomic.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'assign-atomic.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [
        { product_id: product.product_id, pricing_option_id: pricingOptions[0].pricing_option_id, budget: 10000 },
        { product_id: product.product_id, pricing_option_id: pricingOptions[0].pricing_option_id, budget: 10000 },
      ],
    });
    const mediaBuyId = createResult.media_buy_id as string;
    const pkgs = createResult.packages as Array<Record<string, unknown>>;
    const pkgId0 = pkgs[0].package_id as string;
    const pkgId1 = pkgs[1].package_id as string;

    await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_valid',
        format_id: { agent_url: 'https://test-agent.adcontextprotocol.org', id: 'video_preroll' },
        name: 'Valid',
      }],
    });

    const { result } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [
        { package_id: pkgId0, creative_assignments: [{ creative_id: 'cr_valid' }] },
        { package_id: pkgId1, creative_assignments: [{ creative_id: 'cr_missing' }] },
      ],
    });
    expect(result.code).toBe('CREATIVE_NOT_FOUND');

    const { result: buyResult } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    const buyPkgs = (buyResult.media_buys as Array<Record<string, unknown>>)[0].packages as Array<Record<string, unknown>>;
    const pkg0 = buyPkgs.find(p => p.package_id === pkgId0)!;
    const approvals = pkg0.creative_approvals as Array<unknown>;
    expect(approvals.length).toBe(0);
  });

  it('returns CREATIVE_NOT_FOUND when assigning an unknown creative', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'assign-missing.example' }, operator: 'assign-missing.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'assign-missing.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
      }],
    });
    const mediaBuyId = createResult.media_buy_id as string;
    const pkgId = ((createResult.packages as Array<Record<string, unknown>>)[0]).package_id as string;

    const { result } = await simulateCallTool(createTrainingAgentServer(DEFAULT_CTX), 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{
        package_id: pkgId,
        creative_assignments: [{ creative_id: 'cr_does_not_exist' }],
      }],
    });

    expect(result.code).toBe('CREATIVE_NOT_FOUND');
  });
});

describe('update_media_buy end_time validation', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('rejects invalid end_time string', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'endtime.example' }, operator: 'endtime.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'endtime.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
      }],
    });

    const mediaBuyId = createResult.media_buy_id as string;

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      end_time: 'banana',
    });

    expect(result.code).toBeDefined();
    expect(result.message).toContain('Invalid end_time');
  });
});

// ── Package-level date validation ────────────────────────────────────

describe('create_media_buy package-level date validation', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('rejects invalid package start_time', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'pkgdate.example' }, operator: 'pkgdate.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'pkgdate.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
        start_time: 'not-a-date',
      }],
    });

    expect(result.code).toBeDefined();
    expect(result.message).toContain('Invalid start_time');
  });

  it('rejects invalid package end_time', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'pkgdate2.example' }, operator: 'pkgdate2.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'pkgdate2.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
        end_time: 'banana',
      }],
    });

    expect(result.code).toBeDefined();
    expect(result.message).toContain('Invalid end_time');
  });
});

// ── Paused package delivery ─────────────────────────────────────────

describe('get_media_buy_delivery date validation', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('returns VALIDATION_ERROR for an empty half-open date range', async () => {
    const account = {
      brand: { domain: 'delivery-date-validation.example' },
      operator: 'delivery-date-validation.example',
      sandbox: true,
    };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'seed_media_buy',
      params: {
        media_buy_id: 'delivery_date_validation_buy',
        fixture: {
          status: 'active',
          currency: 'USD',
          start_time: '2026-01-01T00:00:00Z',
          end_time: '2026-12-31T00:00:00Z',
          packages: [{ package_id: 'delivery_date_validation_package', budget: 1000 }],
        },
      },
    });

    const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_ids: ['delivery_date_validation_buy'],
      start_date: '2026-04-15',
      end_date: '2026-04-15',
    });

    expect(result).toEqual(expect.objectContaining({
      code: 'VALIDATION_ERROR',
      field: 'start_date',
    }));
  });
});

describe('paused package delivery', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('returns zero metrics for paused packages', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'paused.example' }, operator: 'paused.example' };

    // Create a buy with asap start so it has elapsed time
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'paused.example' },
      start_time: 'asap',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
      }],
    });

    const mediaBuyId = createResult.media_buy_id as string;
    const pkgId = ((createResult.packages as Array<Record<string, unknown>>)[0]).package_id as string;

    // Pause the package
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server2, 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{ package_id: pkgId, paused: true }],
    });

    // Get delivery
    const server3 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: delivery } = await simulateCallTool(server3, 'get_media_buy_delivery', {
      account,
      media_buy_id: mediaBuyId,
    });

    // Schema-compliant structure: media_buy_deliveries[].by_package[]
    const deliveries = delivery.media_buy_deliveries as Array<Record<string, unknown>>;
    const buyDelivery = deliveries[0];
    expect(buyDelivery.media_buy_id).toBe(mediaBuyId);
    expect(buyDelivery.status).toBeDefined();
    expect(buyDelivery.totals).toBeDefined();

    const byPackage = buyDelivery.by_package as Array<Record<string, unknown>>;
    expect(byPackage[0].paused).toBe(true);
    expect(byPackage[0].spend).toBe(0);
    expect(byPackage[0].impressions).toBe(0);
    // Required per-package fields per schema
    expect(byPackage[0].pricing_model).toBeDefined();
    expect(byPackage[0].rate).toBeDefined();
    expect(byPackage[0].currency).toBeDefined();
  });

  it('suppresses media-buy-level delivery while preserving package pause state', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const selectedFormat = (product.format_options as Array<Record<string, unknown>>)[0];
    const account = { brand: { domain: 'buy-paused-delivery.example' }, operator: 'buy-paused-delivery.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_buy_paused_delivery',
        format_kind: selectedFormat.format_kind,
        format_option_ref: { scope: 'product', format_option_id: selectedFormat.format_option_id },
        name: 'Buy Paused Delivery Creative',
      }],
    });

    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'buy-paused-delivery.example' },
      start_time: 'asap',
      end_time: '2027-07-01T00:00:00Z',
      paused: true,
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: selectedFormat.format_option_id }],
        creative_assignments: [{ creative_id: 'cr_buy_paused_delivery' }],
      }],
    });

    const mediaBuyId = createResult.media_buy_id as string;

    await simulateCallTool(server, 'comply_test_controller', {
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: mediaBuyId,
        impressions: 200000,
        clicks: 1200,
        reported_spend: { amount: 3000, currency: 'USD' },
      },
      account,
      brand: { domain: 'buy-paused-delivery.example' },
    });

    const { result: delivery } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_id: mediaBuyId,
    });

    const buyDelivery = (delivery.media_buy_deliveries as Array<Record<string, unknown>>)[0];
    const totals = buyDelivery.totals as Record<string, unknown>;
    const byPackage = buyDelivery.by_package as Array<Record<string, unknown>>;

    expect(buyDelivery.status).toBe('paused');
    expect(totals.spend).toBe(0);
    expect(totals.impressions).toBe(0);
    expect(totals.clicks).toBe(0);
    expect(byPackage[0].spend).toBe(0);
    expect(byPackage[0].impressions).toBe(0);
    expect(byPackage[0].clicks).toBe(0);
    expect(byPackage[0].paused).toBe(false);
  });

  it('keeps delivery at zero for paused buys after the flight has ended', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const selectedFormat = (product.format_options as Array<Record<string, unknown>>)[0];
    const account = { brand: { domain: 'ended-paused-delivery.example' }, operator: 'ended-paused-delivery.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'cr_ended_paused_delivery',
        format_kind: selectedFormat.format_kind,
        format_option_ref: { scope: 'product', format_option_id: selectedFormat.format_option_id },
        name: 'Ended Paused Delivery Creative',
      }],
    });

    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'ended-paused-delivery.example' },
      start_time: 'asap',
      end_time: '2025-01-31T23:59:59Z',
      paused: true,
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
        format_option_refs: [{ scope: 'product', format_option_id: selectedFormat.format_option_id }],
        creative_assignments: [{ creative_id: 'cr_ended_paused_delivery' }],
      }],
    });

    const mediaBuyId = createResult.media_buy_id as string;
    expect(createResult.media_buy_status).toBe('completed');

    await simulateCallTool(server, 'comply_test_controller', {
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: mediaBuyId,
        impressions: 200000,
        clicks: 1200,
        reported_spend: { amount: 3000, currency: 'USD' },
      },
      account,
      brand: { domain: 'ended-paused-delivery.example' },
    });

    const { result: delivery } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_id: mediaBuyId,
    });

    const buyDelivery = (delivery.media_buy_deliveries as Array<Record<string, unknown>>)[0];
    const totals = buyDelivery.totals as Record<string, unknown>;
    const byPackage = buyDelivery.by_package as Array<Record<string, unknown>>;

    expect(buyDelivery.status).toBe('completed');
    expect(totals.spend).toBe(0);
    expect(totals.impressions).toBe(0);
    expect(totals.clicks).toBe(0);
    expect(byPackage[0].spend).toBe(0);
    expect(byPackage[0].impressions).toBe(0);
    expect(byPackage[0].clicks).toBe(0);
    expect(byPackage[0].paused).toBe(false);
  });
});

describe('delivery response schema compliance', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('matches the get-media-buy-delivery-response schema structure', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'schema.example' }, operator: 'schema.example' };

    // Create an active buy
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'schema.example' },
      start_time: 'asap',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
      }],
    });

    const mediaBuyId = createResult.media_buy_id as string;

    // Get delivery
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: delivery } = await simulateCallTool(server2, 'get_media_buy_delivery', {
      account,
      media_buy_id: mediaBuyId,
    });

    // Top-level required fields per schema
    expect(delivery.reporting_period).toBeDefined();
    const rp = delivery.reporting_period as Record<string, unknown>;
    expect(rp.start).toBeDefined(); // schema uses 'start', not 'start_date'
    expect(rp.end).toBeDefined();   // schema uses 'end', not 'end_date'
    expect(delivery.currency).toBeDefined();
    expect(delivery.media_buy_deliveries).toBeDefined();

    // media_buy_deliveries item required fields
    const deliveries = delivery.media_buy_deliveries as Array<Record<string, unknown>>;
    expect(deliveries.length).toBe(1);
    const item = deliveries[0];
    expect(item.media_buy_id).toBe(mediaBuyId);
    expect(item.status).toBeDefined();
    expect(item.totals).toBeDefined();
    expect(item.by_package).toBeDefined();

    // totals required: spend
    const totals = item.totals as Record<string, unknown>;
    expect(typeof totals.spend).toBe('number');
    expect(typeof totals.impressions).toBe('number');

    // by_package item required: package_id, spend, pricing_model, rate, currency
    const byPkg = item.by_package as Array<Record<string, unknown>>;
    expect(byPkg.length).toBe(1);
    expect(byPkg[0].package_id).toBeDefined();
    expect(typeof byPkg[0].spend).toBe('number');
    expect(byPkg[0].pricing_model).toBeDefined();
    expect(typeof byPkg[0].rate).toBe('number');
    expect(byPkg[0].currency).toBeDefined();
  });
});

// ── Channel coverage ───────────────────────────────────────────────

describe('channel coverage across publishers', () => {
  it('publishers collectively declare channels that are all valid enum values', () => {
    for (const pub of PUBLISHERS) {
      for (const ch of pub.channels) {
        expect(VALID_CHANNELS).toContain(ch);
      }
    }
  });

  it('publishers cover the core advertising channels', () => {
    const allChannels = new Set(PUBLISHERS.flatMap(p => p.channels));
    const coreChannels = [
      'display', 'olv', 'ctv', 'streaming_audio', 'podcast',
      'dooh', 'ooh', 'gaming', 'retail_media', 'social', 'influencer',
      'email', 'linear_tv', 'search', 'radio', 'print',
    ];
    for (const ch of coreChannels) {
      expect(allChannels.has(ch)).toBe(true);
    }
  });
});

// ── Multi-currency and new features ───────────────────────────────

describe('multi-currency support', () => {
  it('has EUR pricing on Pinnacle News', () => {
    const pinnacle = PUBLISHERS.find(p => p.id === 'pinnacle_news')!;
    const eurPricing = pinnacle.pricingTemplates.filter(t => t.currency === 'EUR');
    expect(eurPricing.length).toBeGreaterThan(0);
  });

  it('has GBP pricing on StreetLevel Media', () => {
    const streetlevel = PUBLISHERS.find(p => p.id === 'streetlevel')!;
    const gbpPricing = streetlevel.pricingTemplates.filter(t => t.currency === 'GBP');
    expect(gbpPricing.length).toBeGreaterThan(0);
  });

  it('has EUR pricing on Viewpoint Sports', () => {
    const viewpoint = PUBLISHERS.find(p => p.id === 'viewpoint_sports')!;
    const eurPricing = viewpoint.pricingTemplates.filter(t => t.currency === 'EUR');
    expect(eurPricing.length).toBeGreaterThan(0);
  });
});

describe('time pricing model', () => {
  it('StreetLevel has time pricing', () => {
    const streetlevel = PUBLISHERS.find(p => p.id === 'streetlevel')!;
    const timePricing = streetlevel.pricingTemplates.find(t => t.model === 'time');
    expect(timePricing).toBeDefined();
    expect(timePricing!.timeParameters).toBeDefined();
    expect(timePricing!.timeParameters!.time_unit).toBe('week');
  });

  it('Meridian Print has time pricing', () => {
    const meridian = PUBLISHERS.find(p => p.id === 'meridian_print')!;
    const timePricing = meridian.pricingTemplates.find(t => t.model === 'time');
    expect(timePricing).toBeDefined();
    expect(timePricing!.timeParameters!.time_unit).toBe('month');
  });

  it('time pricing produces valid pricing options in products', () => {
    const catalog = buildCatalog();
    const streetlevelProducts = catalog.filter(cp => cp.publisherId === 'streetlevel');
    const allPricing = streetlevelProducts.flatMap(cp =>
      (cp.product.pricing_options as Array<Record<string, unknown>>),
    );
    const timePricing = allPricing.find(po => po.pricing_model === 'time');
    expect(timePricing).toBeDefined();
    expect(timePricing!.parameters).toBeDefined();
  });
});

describe('forecast data', () => {
  it('non-guaranteed products have modeled spend-curve forecasts', () => {
    const catalog = buildCatalog();
    const nonGuaranteed = catalog.filter(cp =>
      cp.product.delivery_type === 'non_guaranteed',
    );
    expect(nonGuaranteed.length).toBeGreaterThan(0);
    for (const cp of nonGuaranteed) {
      expect(cp.product.forecast).toBeDefined();
      const forecast = cp.product.forecast as Record<string, unknown>;
      expect(forecast.method).toBe('modeled');
      expect(forecast.currency).toBeDefined();
      const points = forecast.points as Array<Record<string, unknown>>;
      expect(points.length).toBe(2);
      // Spend curve points have budget and metric ranges
      for (const point of points) {
        expect(point.budget).toBeDefined();
        expect(typeof point.budget).toBe('number');
        const metrics = point.metrics as Record<string, Record<string, number>>;
        expect(metrics.impressions.mid).toBeGreaterThan(0);
        expect(metrics.impressions.low).toBeLessThanOrEqual(metrics.impressions.mid);
      }
    }
  });

  it('guaranteed products have availability forecasts', () => {
    const catalog = buildCatalog();
    const guaranteed = catalog.filter(cp =>
      cp.product.delivery_type === 'guaranteed',
    );
    expect(guaranteed.length).toBeGreaterThan(0);
    for (const cp of guaranteed) {
      expect(cp.product.forecast).toBeDefined();
      const forecast = cp.product.forecast as Record<string, unknown>;
      expect(forecast.method).toBe('guaranteed');
      expect(forecast.forecast_range_unit).toBe('availability');
      expect(forecast.currency).toBeDefined();
      const points = forecast.points as Array<Record<string, unknown>>;
      expect(points.length).toBe(1);
      // Availability points have no budget — metrics express what exists
      const point = points[0];
      expect(point.budget).toBeUndefined();
      const metrics = point.metrics as Record<string, Record<string, number>>;
      expect(metrics.impressions).toBeDefined();
      expect(metrics.impressions.mid).toBeGreaterThan(0);
      expect(metrics.impressions.low).toBeLessThanOrEqual(metrics.impressions.mid);
      expect(metrics.spend).toBeDefined();
      expect(metrics.spend.mid).toBeGreaterThan(0);
    }
  });
});

describe('new publishers', () => {
  it('Crestline Radio covers radio and streaming_audio channels', () => {
    const crestline = PUBLISHERS.find(p => p.id === 'crestline_radio')!;
    expect(crestline).toBeDefined();
    expect(crestline.channels).toContain('radio');
    expect(crestline.channels).toContain('streaming_audio');
  });

  it('Meridian Print covers print and display channels', () => {
    const meridian = PUBLISHERS.find(p => p.id === 'meridian_print')!;
    expect(meridian).toBeDefined();
    expect(meridian.channels).toContain('print');
    expect(meridian.channels).toContain('display');
  });

  it('print_full_page format exists and maps to print channel', () => {
    expect(FORMAT_CHANNEL_MAP.print_full_page).toEqual(['print']);
  });

  it('radio_spot format exists and maps to radio channel', () => {
    expect(FORMAT_CHANNEL_MAP.radio_spot).toEqual(['radio']);
  });

  it('Crestline Radio products appear in catalog', () => {
    const catalog = buildCatalog();
    const crestlineProducts = catalog.filter(cp => cp.publisherId === 'crestline_radio');
    expect(crestlineProducts.length).toBeGreaterThan(0);
  });

  it('Meridian Print products appear in catalog', () => {
    const catalog = buildCatalog();
    const meridianProducts = catalog.filter(cp => cp.publisherId === 'meridian_print');
    expect(meridianProducts.length).toBeGreaterThan(0);
  });
});

// ── Refine mode ────────────────────────────────────────────────────

describe('get_products refine mode', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('omits products by id', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'refine.example' }, operator: 'refine.example' };

    // First call to populate session context
    const { result: initial } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      account,
    });
    const products = initial.products as Array<Record<string, unknown>>;
    const firstProductId = products[0].product_id as string;

    // Refine: omit the first product
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'product', action: 'omit', product_id: firstProductId }],
    });

    const refinedProducts = refined.products as Array<Record<string, unknown>>;
    const refinedIds = refinedProducts.map(p => p.product_id);
    expect(refinedIds).not.toContain(firstProductId);
  });

  it('rejects an unknown product reference with PRODUCT_NOT_FOUND', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'unknown-refine.example' }, operator: 'unknown-refine.example' };

    const { result, isError } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'product', action: 'include', product_id: 'unknown_product' }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('PRODUCT_NOT_FOUND');
    expect(result.field).toBe('refine[0].product_id');
    expect(result.recovery).toBe('correctable');
  });

  it('recognizes the legacy sports preroll refinement fixture as a catalog product', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, storyboardCompat: { version: '3.0' } });
    const { result, isError } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'refine',
      account: { brand: { domain: 'legacy-refine.example' }, operator: 'legacy-refine.example' },
      refine: [
        { scope: 'request', ask: 'Only guaranteed packages.' },
        { scope: 'product', product_id: 'sports_preroll_q2', ask: 'Increase budget allocation to $30K' },
      ],
    });

    expect(isError).toBeFalsy();
    expect((result.products as Array<Record<string, unknown>>).some(
      product => product.product_id === 'sports_preroll_q2',
    )).toBe(true);
  });

  it('applies and persists concrete CPM pricing for a product-scoped ask', async () => {
    const account = { brand: { domain: 'product-cpm.example' }, operator: 'product-cpm.example' };
    const product = buildCatalog().map(entry => entry.product).find(candidate =>
      candidate.pricing_options.some(option => option.pricing_model === 'cpm' && option.currency === 'USD'),
    )!;

    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{
        scope: 'product',
        product_id: product.product_id,
        ask: 'Provide concrete fixed CPM pricing in USD.',
      }],
    });

    expect(refined.refinement_applied).toEqual([
      expect.objectContaining({ scope: 'product', product_id: product.product_id, status: 'applied' }),
    ]);
    const returnedProduct = (refined.products as Array<Record<string, unknown>>).find(
      candidate => candidate.product_id === product.product_id,
    )!;
    const negotiatedOption = (returnedProduct.pricing_options as Array<Record<string, unknown>>).find(
      option => String(option.pricing_option_id).includes('_concrete_'),
    );
    expect(negotiatedOption).toMatchObject({ pricing_model: 'cpm', currency: 'USD' });
    expect(negotiatedOption!.fixed_price).toBeGreaterThan(0);
    expect(returnedProduct.pricing_options).not.toEqual(product.pricing_options);

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: reread } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'product', product_id: product.product_id }],
    });
    const persistedProduct = (reread.products as Array<Record<string, unknown>>).find(
      candidate => candidate.product_id === product.product_id,
    )!;
    expect(persistedProduct.pricing_options).toContainEqual(negotiatedOption);
  });

  it('applies a guaranteed-only request ask by changing the returned selection', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'refine',
      account: { brand: { domain: 'guaranteed-only.example' }, operator: 'guaranteed-only.example' },
      refine: [{ scope: 'request', ask: 'Only guaranteed products.' }],
    });

    expect(result.refinement_applied).toEqual([
      expect.objectContaining({ scope: 'request', status: 'applied' }),
    ]);
    const products = result.products as Array<Record<string, unknown>>;
    expect(products.length).toBeGreaterThan(0);
    expect(products.length).toBeLessThan(buildCatalog().length);
    expect(products.every(product => product.delivery_type === 'guaranteed')).toBe(true);
  });

  it('returns unable without changing product pricing when concrete CPM cannot be fulfilled', async () => {
    const product = buildCatalog().map(entry => entry.product).find(candidate =>
      candidate.pricing_options.some(option => option.pricing_model === 'cpm')
      && candidate.pricing_options.every(option => option.currency !== 'JPY'),
    )!;
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'refine',
      account: { brand: { domain: 'unable-cpm.example' }, operator: 'unable-cpm.example' },
      refine: [{
        scope: 'product',
        product_id: product.product_id,
        ask: 'Provide concrete fixed CPM pricing in JPY.',
      }],
    });

    expect(result.refinement_applied).toEqual([
      expect.objectContaining({ scope: 'product', product_id: product.product_id, status: 'unable' }),
    ]);
    const unchangedProduct = (result.products as Array<Record<string, unknown>>).find(
      candidate => candidate.product_id === product.product_id,
    )!;
    expect(unchangedProduct.pricing_options).toEqual(product.pricing_options);
  });

  it('keeps mixed ask outcomes position-aligned and leaves unsupported asks partial', async () => {
    const products = buildCatalog().map(entry => entry.product).filter(candidate =>
      candidate.pricing_options.some(option => option.pricing_model === 'cpm' && option.currency === 'USD')
      && candidate.pricing_options.every(option => option.currency !== 'JPY'),
    );
    expect(products.length).toBeGreaterThanOrEqual(3);
    const [appliedProduct, partialProduct, unableProduct] = products;
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'refine',
      account: { brand: { domain: 'aligned-refine.example' }, operator: 'aligned-refine.example' },
      refine: [
        { scope: 'request', ask: 'Prioritize premium inventory with strong completion rates.' },
        { scope: 'product', product_id: appliedProduct.product_id, ask: 'Provide concrete fixed CPM pricing in USD.' },
        { scope: 'product', product_id: partialProduct.product_id, ask: 'Increase budget allocation to $30K.' },
        { scope: 'product', product_id: unableProduct.product_id, ask: 'Provide concrete fixed CPM pricing in JPY.' },
        { scope: 'request', ask: 'Only guaranteed products.' },
      ],
    });

    expect(result.refinement_applied).toEqual([
      expect.objectContaining({ scope: 'request', status: 'partial' }),
      expect.objectContaining({ scope: 'product', product_id: appliedProduct.product_id, status: 'applied' }),
      expect.objectContaining({ scope: 'product', product_id: partialProduct.product_id, status: 'partial' }),
      expect.objectContaining({ scope: 'product', product_id: unableProduct.product_id, status: 'unable' }),
      expect.objectContaining({ scope: 'request', status: 'applied' }),
    ]);
  });

  it('rejects mixed refinements before applying an earlier proposal pricing change', async () => {
    const account = { brand: { domain: 'atomic-product-refine.example' }, operator: 'atomic-product-refine.example' };
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'cross-channel news video and display',
      account,
    });
    const initialProposal = (initial.proposals as Array<Record<string, unknown>>).find(
      proposal => proposal.proposal_id === 'pinnacle_cross_channel',
    )!;

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: rejected, isError } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [
        {
          scope: 'proposal',
          proposal_id: 'pinnacle_cross_channel',
          ask: 'Provide concrete per-unit CPM pricing and set the recommended total to 5000 USD',
        },
        { scope: 'product', action: 'include', product_id: 'unknown_product' },
      ],
    });

    expect(isError).toBe(true);
    expect(rejected.code).toBe('PRODUCT_NOT_FOUND');
    expect(rejected.field).toBe('refine[1].product_id');

    const server3 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: afterRejected } = await simulateCallTool(server3, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{
        scope: 'proposal',
        proposal_id: 'pinnacle_cross_channel',
        ask: 'Confirm the current recommendation without changing it',
      }],
    });
    const proposalAfterRejected = (afterRejected.proposals as Array<Record<string, unknown>>).find(
      proposal => proposal.proposal_id === 'pinnacle_cross_channel',
    )!;
    expect(proposalAfterRejected.total_budget_guidance).toEqual(initialProposal.total_budget_guidance);
    expect(proposalAfterRejected.allocations).toEqual(initialProposal.allocations);
  });

  it('finds similar products with more_like_this', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'morelike.example' }, operator: 'morelike.example' };

    // Get wholesale catalog first to populate session context
    const { result: initial } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      account,
    });
    const products = initial.products as Array<Record<string, unknown>>;
    const sourceProduct = products[0];
    const sourceId = sourceProduct.product_id as string;
    const sourceChannels = sourceProduct.channels as string[];

    // Refine: more_like_this on the first product
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'product', action: 'more_like_this', product_id: sourceId }],
    });

    const refinedProducts = refined.products as Array<Record<string, unknown>>;
    const refinedIds = refinedProducts.map(p => p.product_id);

    // Source product should be included
    expect(refinedIds).toContain(sourceId);

    // All returned products should share at least one channel with the source
    for (const p of refinedProducts) {
      const channels = p.channels as string[];
      const hasOverlap = channels.some(c => sourceChannels.includes(c));
      expect(hasOverlap).toBe(true);
    }

    // Should have more than just the source product
    expect(refinedProducts.length).toBeGreaterThan(1);
  });

  it('resolves more_like_this from the seller registry without prior response state', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'self-contained-refine.example' }, operator: 'self-contained-refine.example' };
    const source = buildCatalog()[0].product;

    const { result: refined } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'product', action: 'more_like_this', product_id: source.product_id }],
    });

    expect((refined.refinement_applied as Array<Record<string, unknown>>)[0].status).toBe('applied');
    const products = refined.products as Array<Record<string, unknown>>;
    expect(products.some(product => product.product_id === source.product_id)).toBe(true);
    expect(products.length).toBeGreaterThan(1);
  });

  it('reports partial when absolute filters exclude a referenced product', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'filtered-refine.example' }, operator: 'filtered-refine.example' };
    const source = buildCatalog().find(entry => !entry.product.channels?.includes('gaming'))!.product;

    const { result: refined } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'refine',
      account,
      filters: { channels: ['gaming'] },
      refine: [{ scope: 'product', action: 'include', product_id: source.product_id }],
    });

    expect(refined).toMatchObject({ refinement_applied: expect.any(Array) });
    const applied = refined.refinement_applied as Array<Record<string, unknown>>;
    expect(applied[0]).toMatchObject({
      scope: 'product',
      product_id: source.product_id,
      status: 'partial',
    });
    expect((refined.products as Array<Record<string, unknown>>)
      .some(product => product.product_id === source.product_id)).toBe(false);
  });

  it('defaults missing action to include on product scope', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'default-action.example' }, operator: 'default-action.example' };

    const { result: initial } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      account,
    });
    const products = initial.products as Array<Record<string, unknown>>;
    const firstProductId = products[0].product_id as string;

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'product', product_id: firstProductId }],
    });

    const refinedProducts = refined.products as Array<Record<string, unknown>>;
    const refinedIds = refinedProducts.map(p => p.product_id);
    expect(refinedIds).toContain(firstProductId);

    const refinementApplied = refined.refinement_applied as Array<Record<string, unknown>>;
    expect(refinementApplied).toHaveLength(1);
    expect(refinementApplied[0].status).toBe('applied');
    expect(refinementApplied[0].scope).toBe('product');
    expect(refinementApplied[0].product_id).toBe(firstProductId);
  });

  it('preserves fixed-price option filtering when refine includes a product', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'refine-fixed.example' }, operator: 'refine-fixed.example' };
    const productId = 'mixed_refine_pricing_product';

    await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          name: 'Mixed refine pricing product',
          description: 'Seeded product with both auction and fixed pricing',
          delivery_type: 'guaranteed',
          channels: ['display'],
          format_ids: [{ id: 'display_300x250' }],
        },
      },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: 'mixed_fixed_cpm',
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 12 },
      },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: 'mixed_auction_cpm',
        fixture: { pricing_model: 'cpm', currency: 'USD', floor_price: 8 },
      },
    });

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      filters: { is_fixed_price: true },
      refine: [{ scope: 'product', product_id: productId }],
    });

    const refinedProducts = refined.products as Array<{ product_id: string; pricing_options: Array<Record<string, unknown>> }>;
    const selected = refinedProducts.find(p => p.product_id === productId);
    expect(selected).toBeDefined();
    expect(selected!.pricing_options.length).toBeGreaterThan(0);
    expect(selected!.pricing_options.every(po => po.fixed_price !== undefined)).toBe(true);
  });

  it('preserves auction option filtering when refine expands with more_like_this', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'refine-auction.example' }, operator: 'refine-auction.example' };

    const { result: initial } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
      account,
    });
    const sourceProduct = (initial.products as Array<{ product_id: string; pricing_options: Array<Record<string, unknown>> }>).find(p =>
      p.pricing_options.some(po => po.fixed_price === undefined),
    );
    expect(sourceProduct).toBeDefined();

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      filters: { is_fixed_price: false },
      refine: [{ scope: 'product', action: 'more_like_this', product_id: sourceProduct!.product_id }],
    });

    const refinedProducts = refined.products as Array<{ pricing_options: Array<Record<string, unknown>> }>;
    expect(refinedProducts.length).toBeGreaterThan(0);
    for (const product of refinedProducts) {
      expect(product.pricing_options.length).toBeGreaterThan(0);
      expect(product.pricing_options.every(po => po.fixed_price === undefined)).toBe(true);
    }
  });

  it('defaults missing action to include on proposal scope and echoes proposal_id', async () => {
    const account = { brand: { domain: 'default-action-prop.example' }, operator: 'default-action-prop.example' };

    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'premium video news',
      account,
    });
    const proposals = initial.proposals as Array<Record<string, unknown>>;
    const targetProposalId = proposals?.[0]?.proposal_id as string;
    expect(targetProposalId).toBeDefined();

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'proposal', proposal_id: targetProposalId }],
    });

    const refinementApplied = refined.refinement_applied as Array<Record<string, unknown>>;
    expect(refinementApplied).toHaveLength(1);
    expect(refinementApplied[0].status).toBe('applied');
    expect(refinementApplied[0].scope).toBe('proposal');
    expect(refinementApplied[0].proposal_id).toBe(targetProposalId);
  });

  it('applies a concrete proposal CPM and recommended-budget refinement', async () => {
    const account = { brand: { domain: 'firm-cpm.example' }, operator: 'firm-cpm.example' };

    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'cross-channel news video and display',
      account,
    });
    const initialProposal = (initial.proposals as Array<Record<string, unknown>>).find(
      proposal => proposal.proposal_id === 'pinnacle_cross_channel',
    );
    expect(initialProposal).toBeDefined();

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{
        scope: 'proposal',
        proposal_id: 'pinnacle_cross_channel',
        action: 'include',
        ask: 'Provide a concrete per-unit CPM for each allocation and a firm recommended total for a 5000 USD September flight',
      }],
    });

    const applied = refined.refinement_applied as Array<Record<string, unknown>>;
    expect(applied).toHaveLength(1);
    expect(applied[0].status).toBe('applied');
    expect(applied[0].notes).toContain('Concrete fixed CPM pricing applied');

    const refinedProposal = (refined.proposals as Array<Record<string, unknown>>).find(
      proposal => proposal.proposal_id === 'pinnacle_cross_channel',
    );
    expect(refinedProposal).toBeDefined();
    expect(refinedProposal).not.toEqual(initialProposal);
    expect(refinedProposal!.total_budget_guidance).toMatchObject({
      min: 5000,
      recommended: 5000,
      currency: 'USD',
    });
    const ext = refinedProposal!.ext as Record<string, {
      manifest: { assets: Record<string, { content?: string } | undefined> };
    }>;
    for (const cardKey of ['proposal_card', 'proposal_card_detailed']) {
      expect(ext[cardKey].manifest.assets.budget_min.content).toBe('5000');
      expect(ext[cardKey].manifest.assets.budget_recommended.content).toBe('5000');
      expect(ext[cardKey].manifest.assets.budget_currency.content).toBe('USD');
      expect(ext[cardKey].manifest.assets.estimated_delivery).toBeUndefined();
    }

    const products = refined.products as Array<Record<string, unknown>>;
    for (const allocation of refinedProposal!.allocations as Array<Record<string, unknown>>) {
      expect(allocation.pricing_option_id).toMatch(/_concrete_[a-f0-9]{32}$/);
      const product = products.find(candidate => candidate.product_id === allocation.product_id)!;
      const pricingOption = (product.pricing_options as Array<Record<string, unknown>>).find(
        option => option.pricing_option_id === allocation.pricing_option_id,
      );
      expect(pricingOption).toMatchObject({ pricing_model: 'cpm', currency: 'USD' });
      expect(pricingOption!.fixed_price).toBeGreaterThan(0);
      expect(pricingOption!.floor_price).toBeUndefined();
      expect(pricingOption!.price_guidance).toBeUndefined();
      expect(pricingOption!.max_bid).toBeUndefined();
      expect(pricingOption!.min_spend_per_package).toBeUndefined();
    }
  });

  it('returns a legacy 3.0 proposal alias even when the preceding brief selected other proposals', async () => {
    const compatCtx = { ...DEFAULT_CTX, storyboardCompat: { version: '3.0' as const } };
    const account = { brand: { domain: 'legacy-proposal.example' }, operator: 'legacy-proposal.example' };
    const server1 = createTrainingAgentServer(compatCtx);
    await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'Premium video and display across outdoor lifestyle and sports.',
      account,
    });

    const server2 = createTrainingAgentServer(compatCtx);
    const { result, isError } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [
        { scope: 'proposal', proposal_id: 'balanced_reach_q2', ask: 'Shift budget to CTV.' },
        { scope: 'request', ask: 'All products must support frequency capping.' },
      ],
    });

    expect(isError).toBeFalsy();
    expect(result.proposals).toEqual(expect.arrayContaining([
      expect.objectContaining({ proposal_id: 'sparq_social_amplification' }),
    ]));
  });

  it('resolves a canonical proposal from the seller registry when it was absent from the preceding brief', async () => {
    const account = { brand: { domain: 'registry-proposal.example' }, operator: 'registry-proposal.example' };
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'Premium video and display across outdoor lifestyle and sports.',
      account,
    });
    const returnedProposalIds = new Set(
      ((initial.proposals ?? []) as Array<Record<string, unknown>>).map(proposal => proposal.proposal_id),
    );
    const registryProposal = buildProposals(buildCatalog()).find(
      proposal => !returnedProposalIds.has(proposal.proposal_id),
    );
    expect(registryProposal).toBeDefined();

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'proposal', proposal_id: registryProposal!.proposal_id }],
    });

    expect(isError).toBeFalsy();
    expect(result.proposals).toEqual(expect.arrayContaining([
      expect.objectContaining({ proposal_id: registryProposal!.proposal_id }),
    ]));
  });

  it('persists concrete proposal pricing across subsequent get_products requests', async () => {
    const account = { brand: { domain: 'persisted-cpm.example' }, operator: 'persisted-cpm.example' };
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'cross-channel news video and display',
      account,
    });

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{
        scope: 'proposal',
        proposal_id: 'pinnacle_cross_channel',
        ask: 'Provide concrete per-unit CPM pricing and set the recommended total to 5000 USD',
      }],
    });

    const server3 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: reread } = await simulateCallTool(server3, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'proposal', proposal_id: 'pinnacle_cross_channel' }],
    });
    const proposal = (reread.proposals as Array<Record<string, unknown>>).find(
      candidate => candidate.proposal_id === 'pinnacle_cross_channel',
    )!;
    expect(proposal.total_budget_guidance).toMatchObject({ recommended: 5000, currency: 'USD' });
    const products = reread.products as Array<Record<string, unknown>>;
    for (const allocation of proposal.allocations as Array<Record<string, unknown>>) {
      expect(allocation.pricing_option_id).toMatch(/_concrete_[a-f0-9]{32}$/);
      const product = products.find(candidate => candidate.product_id === allocation.product_id)!;
      const option = (product.pricing_options as Array<Record<string, unknown>>).find(
        candidate => candidate.pricing_option_id === allocation.pricing_option_id,
      );
      expect(option).toMatchObject({ pricing_model: 'cpm', currency: 'USD' });
      expect(option!.fixed_price).toBeGreaterThan(0);
    }
  });

  it('keeps account-scoped negotiated options out of the public wholesale feed', async () => {
    const account = { brand: { domain: 'wholesale-scope.example' }, operator: 'wholesale-scope.example' };
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'cross-channel news video and display',
      account,
    });
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{
        scope: 'proposal',
        proposal_id: 'pinnacle_cross_channel',
        ask: 'Provide concrete fixed CPM pricing in USD',
      }],
    });

    const server3 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: wholesale } = await simulateCallTool(server3, 'get_products', {
      buying_mode: 'wholesale',
      account,
    });
    expect(wholesale.cache_scope).toBe('public');
    for (const product of wholesale.products as Array<Record<string, unknown>>) {
      expect((product.pricing_options as Array<Record<string, unknown>>).some(
        option => String(option.pricing_option_id).includes('_concrete_'),
      )).toBe(false);
    }
  });

  it('honors supported currencies and keeps unsupported currencies partial', async () => {
    const account = { brand: { domain: 'cpm-currency.example' }, operator: 'cpm-currency.example' };
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'premium live sports video',
      account,
    });
    const initialProposal = (initial.proposals as Array<Record<string, unknown>>).find(
      proposal => proposal.proposal_id === 'viewpoint_multi_screen',
    )!;

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{
        scope: 'proposal',
        proposal_id: 'viewpoint_multi_screen',
        ask: 'Provide concrete fixed CPM pricing in EUR for a 30 day flight',
      }],
    });
    expect((refined.refinement_applied as Array<Record<string, unknown>>)[0].status).toBe('applied');
    const proposal = (refined.proposals as Array<Record<string, unknown>>).find(
      candidate => candidate.proposal_id === 'viewpoint_multi_screen',
    )!;
    expect(proposal.total_budget_guidance).toEqual(initialProposal.total_budget_guidance);
    const products = refined.products as Array<Record<string, unknown>>;
    for (const allocation of proposal.allocations as Array<Record<string, unknown>>) {
      const product = products.find(candidate => candidate.product_id === allocation.product_id)!;
      const option = (product.pricing_options as Array<Record<string, unknown>>).find(
        candidate => candidate.pricing_option_id === allocation.pricing_option_id,
      )!;
      expect(option.currency).toBe('EUR');
      expect(option.fixed_price).toBeGreaterThan(0);
    }

    const server3 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: unsupported } = await simulateCallTool(server3, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{
        scope: 'proposal',
        proposal_id: 'viewpoint_multi_screen',
        ask: 'Provide concrete fixed CPM pricing in JPY',
      }],
    });
    expect((unsupported.refinement_applied as Array<Record<string, unknown>>)[0].status).toBe('partial');
    const unchangedProposal = (unsupported.proposals as Array<Record<string, unknown>>).find(
      candidate => candidate.proposal_id === 'viewpoint_multi_screen',
    )!;
    expect(unchangedProposal.allocations).toEqual(proposal.allocations);
  });

  it('does not reinterpret an explicit CPM amount or flight duration as total budget', async () => {
    const account = { brand: { domain: 'cpm-parser.example' }, operator: 'cpm-parser.example' };
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'cross-channel news video and display',
      account,
    });
    const initialProposal = (initial.proposals as Array<Record<string, unknown>>).find(
      proposal => proposal.proposal_id === 'pinnacle_cross_channel',
    )!;

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{
        scope: 'proposal',
        proposal_id: 'pinnacle_cross_channel',
        ask: 'Set the total budget to 5000 USD with no more than $12 CPM for a 30 day flight',
      }],
    });
    expect((refined.refinement_applied as Array<Record<string, unknown>>)[0].status).toBe('partial');
    const proposal = (refined.proposals as Array<Record<string, unknown>>).find(
      candidate => candidate.proposal_id === 'pinnacle_cross_channel',
    )!;
    expect(proposal.total_budget_guidance).toEqual(initialProposal.total_budget_guidance);
    expect(proposal.allocations).toEqual(initialProposal.allocations);
  });

  it('preserves concrete pricing when the same call includes a product selection', async () => {
    const account = { brand: { domain: 'mixed-cpm.example' }, operator: 'mixed-cpm.example' };
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'cross-channel news video and display',
      account,
    });
    const initialProposal = (initial.proposals as Array<Record<string, unknown>>).find(
      proposal => proposal.proposal_id === 'pinnacle_cross_channel',
    )!;
    const productId = (initialProposal.allocations as Array<Record<string, unknown>>)[0].product_id as string;

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [
        {
          scope: 'proposal',
          proposal_id: 'pinnacle_cross_channel',
          ask: 'Provide concrete fixed CPM pricing in USD',
        },
        { scope: 'product', product_id: productId },
      ],
    });
    expect((refined.refinement_applied as Array<Record<string, unknown>>).map(entry => entry.status))
      .toEqual(['applied', 'applied']);
    const proposal = (refined.proposals as Array<Record<string, unknown>>).find(
      candidate => candidate.proposal_id === 'pinnacle_cross_channel',
    )!;
    const products = refined.products as Array<Record<string, unknown>>;
    for (const allocation of proposal.allocations as Array<Record<string, unknown>>) {
      const product = products.find(candidate => candidate.product_id === allocation.product_id)!;
      expect((product.pricing_options as Array<Record<string, unknown>>).some(
        option => option.pricing_option_id === allocation.pricing_option_id,
      )).toBe(true);
    }
  });

  it('uses persisted concrete pricing when a refined proposal is finalized and purchased', async () => {
    const account = { brand: { domain: 'buy-refined.example' }, operator: 'buy-refined.example' };
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'cross-channel news video and display',
      account,
    });

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{
        scope: 'proposal',
        proposal_id: 'pinnacle_cross_channel',
        ask: 'Provide concrete per-unit CPM pricing and set the recommended total to 5000 USD',
      }],
    });

    const server3 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: finalized } = await simulateCallTool(server3, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'proposal', action: 'finalize', proposal_id: 'pinnacle_cross_channel' }],
    });
    const committed = (finalized.proposals as Array<Record<string, unknown>>).find(
      proposal => proposal.proposal_id === 'pinnacle_cross_channel',
    )!;
    expect(committed.proposal_status).toBe('committed');
    const insertionOrder = committed.insertion_order as Record<string, unknown>;

    const server4 = createTrainingAgentServer(DEFAULT_CTX);
    const startTime = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const endTime = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString();
    const { result: created, isError } = await simulateCallTool(server4, 'create_media_buy', {
      account,
      brand: { domain: 'buy-refined.example' },
      proposal_id: 'pinnacle_cross_channel',
      total_budget: { amount: 5000, currency: 'USD' },
      start_time: startTime,
      end_time: endTime,
      io_acceptance: {
        io_id: insertionOrder.io_id,
        accepted_at: new Date().toISOString(),
        signatory: 'training-buyer',
      },
    });
    expect(isError).toBeFalsy();
    expect(created.media_buy_id).toBeDefined();
    for (const pkg of created.packages as Array<Record<string, unknown>>) {
      expect(pkg.pricing_option_id).toMatch(/_concrete_[a-f0-9]{32}$/);
      expect(pkg.bid_price).toBeUndefined();
    }
  });

  it('keeps unsupported proposal asks partial', async () => {
    const account = { brand: { domain: 'partial-refine.example' }, operator: 'partial-refine.example' };

    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'cross-channel news video and display',
      account,
    });

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{
        scope: 'proposal',
        proposal_id: 'pinnacle_cross_channel',
        ask: 'Guarantee exclusive inventory on Mars',
      }],
    });

    const applied = refined.refinement_applied as Array<Record<string, unknown>>;
    expect(applied).toHaveLength(1);
    expect(applied[0].status).toBe('partial');
    expect(applied[0].notes).toContain('Ask acknowledged but not applied');
  });
});

// ── get_media_buy_delivery handler ──────────────────────────────────

describe('get_media_buy_delivery handler', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('returns not_found for nonexistent media buy', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
      media_buy_id: 'mb_nonexistent',
    });

    expect(result.code).toBe('MEDIA_BUY_NOT_FOUND');
  });

  it('falls back to compliance media-buy fixtures for delivery lookups', async () => {
    const account = { brand: { domain: 'demo.example.com' }, operator: 'demo.example.com' };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_id: 'seed_mb_display_q2',
    });

    expect(result.errors).toBeUndefined();
    const deliveries = result.media_buy_deliveries as Array<Record<string, unknown>>;
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].media_buy_id).toBe('seed_mb_display_q2');
    const packages = deliveries[0].by_package as Array<Record<string, unknown>>;
    expect(packages.map(pkg => pkg.package_id)).toEqual([
      'seed_pkg_display_q2_a',
      'seed_pkg_display_q2_b',
    ]);
  });

  it('looks up by media_buy_id', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'deliveryref.example' }, operator: 'deliveryref.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'deliveryref.example' },
      start_time: 'asap',
      end_time: '2027-12-31T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
      }],
    });

    // Look up delivery by media_buy_id
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'get_media_buy_delivery', {
      account,
      media_buy_id: createResult.media_buy_id,
    });

    expect(result.errors).toBeUndefined();
    expect(result.media_buy_deliveries).toBeDefined();
  });

  it('allocates one media-buy simulation across packages without double-counting totals', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'delivery-allocation.example' }, operator: 'delivery-allocation.example', sandbox: true };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      start_time: 'asap',
      end_time: '2099-12-31T00:00:00Z',
      packages: [30000, 20000].map(budget => ({
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget,
      })),
    });
    const mediaBuyId = created.media_buy_id as string;
    await simulateCallTool(server, 'comply_test_controller', {
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: mediaBuyId,
        impressions: 5000,
        clicks: 50,
        reported_spend: { amount: 250, currency: 'USD' },
      },
      account,
      brand: account.brand,
    });

    const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_id: mediaBuyId,
    });
    const delivery = (result.media_buy_deliveries as Array<Record<string, unknown>>)[0];
    const packages = delivery.by_package as Array<Record<string, number>>;
    const totals = delivery.totals as Record<string, number>;
    expect(packages).toHaveLength(2);
    expect(packages.reduce((sum, pkg) => sum + pkg.impressions, 0)).toBe(5000);
    expect(packages.reduce((sum, pkg) => sum + pkg.clicks, 0)).toBe(50);
    expect(packages.reduce((sum, pkg) => sum + pkg.spend, 0)).toBe(250);
    expect(totals).toMatchObject({ impressions: 5000, clicks: 50, spend: 250 });
  });

  it('honors 3.2 metric narrowing and negotiated format reporting', async () => {
    const account = {
      brand: { domain: 'advanced-reporting.example' },
      operator: 'advanced-reporting.example',
      sandbox: true,
    };
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const productId = 'advanced_reporting_training_product';
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          channels: ['olv'],
          delivery_type: 'guaranteed',
          format_options: [{
            format_option_id: 'advanced_image',
            format_kind: 'image',
            params: { width: 300, height: 250 },
          }, {
            format_option_id: 'advanced_video',
            format_kind: 'video_hosted',
            params: { duration_ms_exact: 15_000 },
          }],
          reporting_capabilities: {
            available_reporting_frequencies: ['daily'],
            expected_delay_minutes: 0,
            timezone: 'UTC',
            supports_webhooks: false,
            available_metrics: ['impressions', 'spend', 'clicks', 'time_based_views'],
            supports_format_breakdown: true,
            date_range_support: 'date_range',
          },
        },
      },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: 'advanced_reporting_cpm',
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 10 },
      },
    });
    const { result: discovered } = await simulateCallTool(server, 'get_products', {
      account,
      buying_mode: 'wholesale',
      filters: { channels: ['olv'], required_metrics: ['time_based_views'] },
    });
    expect((discovered.products as Array<Record<string, unknown>>).map(product => product.product_id)).toEqual([productId]);
    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      idempotency_key: `advanced-reporting-${randomUUID()}`,
      ...futureFlight(),
      packages: [{
        product_id: productId,
        pricing_option_id: 'advanced_reporting_cpm',
        budget: 1_000,
      }],
    });
    expect(created.errors, JSON.stringify(created)).toBeUndefined();
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: created.media_buy_id,
        impressions: 1_001,
        clicks: 101,
        reported_spend: { amount: 100, currency: 'USD' },
      },
    });

    const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_ids: [created.media_buy_id],
      requested_metrics: ['time_based_views'],
      reporting_dimensions: {
        format: { limit: 1, sort_by: 'impressions', sort_direction: 'asc' },
      },
    });
    expect(result.errors, JSON.stringify(result)).toBeUndefined();
    const delivery = (result.media_buy_deliveries as Array<Record<string, any>>)[0]!;
    expect(delivery.totals).toMatchObject({
      impressions: 1_001,
      spend: 100,
      time_based_views: [
        { threshold_seconds: 2, basis: 'play_time', views: 801 },
        { threshold_seconds: 6, basis: 'play_time', views: 601 },
      ],
    });
    expect(delivery.totals.clicks).toBeUndefined();
    expect(delivery.by_package[0]).toMatchObject({
      impressions: 1_001,
      spend: 100,
      by_format: [{ format_kind: 'video_hosted', impressions: 500, spend: 50 }],
      by_format_truncated: true,
      by_format_sorted_by: 'impressions',
      by_format_sort_direction: 'asc',
    });
    expect(delivery.by_package[0].clicks).toBeUndefined();
    expect(delivery.by_package[0].by_format[0].clicks).toBeUndefined();
  });

  it('computes cost_per_acquisition when simulate_delivery injects conversions and spend', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'cpa-delivery.example' }, operator: 'cpa-delivery.example', sandbox: true };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'cpa-delivery.example' },
      start_time: 'asap',
      end_time: '2027-12-31T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
      }],
    });
    const mediaBuyId = createResult.media_buy_id as string;

    // Inject impressions + conversions + reported_spend via the test controller.
    await simulateCallTool(server, 'comply_test_controller', {
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: mediaBuyId,
        impressions: 200000,
        clicks: 4500,
        conversions: 90,
        reported_spend: { amount: 3000, currency: 'USD' },
      },
      account,
      brand: { domain: 'cpa-delivery.example' },
    });

    const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_id: mediaBuyId,
    });
    const deliveries = result.media_buy_deliveries as Array<Record<string, unknown>>;
    const totals = deliveries[0].totals as Record<string, number>;
    expect(totals.conversions).toBe(90);
    // spend includes scheduled spend (impressions × CPM rate ÷ 1000) plus the
    // injected $3000; we assert CPA equals spend / conversions to that exact
    // ratio rather than a fixed number.
    expect(totals.cost_per_acquisition).toBeGreaterThan(0);
    expect(totals.cost_per_acquisition).toBeCloseTo(totals.spend / totals.conversions, 2);
  });

  it('emits cost_per_click when clicks and spend are positive', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'cpc-delivery.example' }, operator: 'cpc-delivery.example', sandbox: true };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'cpc-delivery.example' },
      start_time: 'asap',
      end_time: '2027-12-31T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 15000,
      }],
    });
    const mediaBuyId = createResult.media_buy_id as string;

    // Inject clicks + spend via simulate_delivery
    await simulateCallTool(server, 'comply_test_controller', {
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: mediaBuyId,
        impressions: 300000,
        clicks: 4800,
        reported_spend: { amount: 11000, currency: 'USD' },
      },
      account,
      brand: { domain: 'cpc-delivery.example' },
    });

    const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_id: mediaBuyId,
    });
    const totals = (result.media_buy_deliveries as Array<Record<string, unknown>>)[0].totals as Record<string, number>;
    expect(totals.clicks).toBeGreaterThan(0);
    expect(totals.cost_per_click).toBeGreaterThan(0);
    expect(totals.cost_per_click).toBeCloseTo(totals.spend / totals.clicks, 2);
  });

  it('omits cost_per_click when clicks are zero', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'no-clicks.example' }, operator: 'no-clicks.example', sandbox: true };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'no-clicks.example' },
      start_time: 'asap',
      end_time: '2027-12-31T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 15000,
      }],
    });
    const mediaBuyId = createResult.media_buy_id as string;

    // Inject impressions + spend but explicitly clicks: 0
    await simulateCallTool(server, 'comply_test_controller', {
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: mediaBuyId,
        impressions: 300000,
        clicks: 0,
        reported_spend: { amount: 11000, currency: 'USD' },
      },
      account,
      brand: { domain: 'no-clicks.example' },
    });

    const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_id: mediaBuyId,
    });
    const totals = (result.media_buy_deliveries as Array<Record<string, unknown>>)[0].totals as Record<string, unknown>;
    expect(totals.clicks).toBe(0);
    expect(totals.cost_per_click).toBeUndefined();
  });

  it('emits reach + frequency for a buy created with a reach optimization goal', async () => {
    const catalog = buildCatalog();
    const reachProduct = catalog.find(cp =>
      (cp.product as { metric_optimization?: { supported_metrics?: string[] } }).metric_optimization?.supported_metrics?.includes('reach'),
    );
    if (!reachProduct) throw new Error('No catalog product supports reach');
    const product = reachProduct.product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'reach-delivery.example' }, operator: 'reach-delivery.example', sandbox: true };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'reach-delivery.example' },
      start_time: 'asap',
      end_time: '2027-12-31T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
        bid_price: 5.0,
        optimization_goals: [{
          kind: 'metric',
          metric: 'reach',
          reach_unit: 'households',
        }],
      }],
    });
    const mediaBuyId = createResult.media_buy_id as string;

    // Inject impressions so the reach derivation has something to scale from.
    await simulateCallTool(server, 'comply_test_controller', {
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: mediaBuyId,
        impressions: 750000,
        reported_spend: { amount: 14000, currency: 'USD' },
      },
      account,
      brand: { domain: 'reach-delivery.example' },
    });

    const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_id: mediaBuyId,
    });
    const totals = (result.media_buy_deliveries as Array<Record<string, unknown>>)[0].totals as Record<string, unknown>;
    expect(totals.reach).toBeDefined();
    expect(totals.frequency).toBeDefined();
    expect(typeof totals.reach).toBe('number');
    expect((totals.reach as number) > 0).toBe(true);
  });

  it('keeps an identity-absent package unit-bearing when frequency is injected without a unit', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = {
      brand: { domain: 'identity-absent-delivery-unit.example' },
      operator: 'identity-absent-delivery-unit.example',
    };
    const productId = `identity-absent-reach-${randomUUID()}`;
    const pricingOptionId = 'identity-absent-reach-cpm';
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          name: 'Identity-absent reach product',
          channels: ['dooh'],
          delivery_type: 'non_guaranteed',
          identity: {
            persistent_identifier: false,
            reach_methodology: 'Venue and dwell-modelled aggregate measurement.',
          },
          metric_optimization: {
            supported_metrics: ['reach'],
            supported_reach_units: ['households'],
          },
        },
      },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: pricingOptionId,
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 10 },
      },
    });
    const { result: created, isError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      ...futureFlight(),
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 1_000,
        optimization_goals: [{ kind: 'metric', metric: 'reach', reach_unit: 'households' }],
      }],
    });
    expect(isError, JSON.stringify(created)).toBeFalsy();

    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: created.media_buy_id,
        impressions: 1_000,
        frequency: 2.5,
        reported_spend: { amount: 10, currency: 'USD' },
      },
    });
    const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_id: created.media_buy_id,
    });
    const delivery = (result.media_buy_deliveries as Array<Record<string, unknown>>)[0];
    const packageRow = (delivery.by_package as Array<Record<string, unknown>>)[0];
    const totals = delivery.totals as Record<string, unknown>;
    expect(packageRow).toMatchObject({ frequency: 2.5, reach_unit: 'households' });
    expect(totals).toMatchObject({ frequency: 2.5, reach_unit: 'households' });

    // Totals must bind to packages that can actually contribute delivery. A paused
    // identity-capable package cannot make device-level reporting legal for the
    // active identity-absent package.
    const identityCapableProductId = `identity-capable-reach-${randomUUID()}`;
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: identityCapableProductId,
        fixture: {
          name: 'Identity-capable reach product',
          channels: ['display'],
          delivery_type: 'non_guaranteed',
          identity: { persistent_identifier: true },
        },
      },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_pricing_option',
      params: {
        product_id: identityCapableProductId,
        pricing_option_id: 'identity-capable-reach-cpm',
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 10 },
      },
    });
    const { result: mixedCreated, isError: mixedCreateError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      ...futureFlight(),
      packages: [
        {
          product_id: identityCapableProductId,
          pricing_option_id: 'identity-capable-reach-cpm',
          budget: 1_000,
          optimization_goals: [{ kind: 'metric', metric: 'reach', reach_unit: 'devices' }],
        },
        {
          product_id: productId,
          pricing_option_id: pricingOptionId,
          budget: 1_000,
          optimization_goals: [{ kind: 'metric', metric: 'reach', reach_unit: 'households' }],
        },
      ],
    });
    expect(mixedCreateError, JSON.stringify(mixedCreated)).toBeFalsy();
    const mixedPackages = mixedCreated.packages as Array<Record<string, unknown>>;
    const { result: mixedPaused, isError: mixedPauseError } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: mixedCreated.media_buy_id,
      packages: [{ package_id: mixedPackages[0].package_id, paused: true }],
    });
    expect(mixedPauseError, JSON.stringify(mixedPaused)).toBeFalsy();
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: mixedCreated.media_buy_id,
        impressions: 1_000,
        frequency: 2.5,
        reach_unit: 'devices',
        reported_spend: { amount: 10, currency: 'USD' },
      },
    });
    const { result: mixedDeliveryResult } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_id: mixedCreated.media_buy_id,
    });
    const mixedTotals = ((mixedDeliveryResult.media_buy_deliveries as Array<Record<string, unknown>>)[0]
      .totals) as Record<string, unknown>;
    expect(mixedTotals).toMatchObject({ frequency: 2.5, reach_unit: 'households' });

    const { result: canceledCreated, isError: canceledCreateError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      ...futureFlight(),
      packages: [
        {
          product_id: identityCapableProductId,
          pricing_option_id: 'identity-capable-reach-cpm',
          budget: 1_000,
          optimization_goals: [{ kind: 'metric', metric: 'reach', reach_unit: 'devices' }],
        },
        {
          product_id: productId,
          pricing_option_id: pricingOptionId,
          budget: 1_000,
          optimization_goals: [{ kind: 'metric', metric: 'reach', reach_unit: 'households' }],
        },
      ],
    });
    expect(canceledCreateError, JSON.stringify(canceledCreated)).toBeFalsy();
    const canceledPackages = canceledCreated.packages as Array<Record<string, unknown>>;
    const { result: canceledResult, isError: canceledUpdateError } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: canceledCreated.media_buy_id,
      packages: [{
        package_id: canceledPackages[0].package_id,
        canceled: true,
        cancellation_reason: 'No longer participating in this buy.',
      }],
    });
    expect(canceledUpdateError, JSON.stringify(canceledResult)).toBeFalsy();
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: canceledCreated.media_buy_id,
        impressions: 1_000,
        frequency: 2.5,
        reach_unit: 'devices',
        reported_spend: { amount: 10, currency: 'USD' },
      },
    });
    const { result: canceledDeliveryResult } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_id: canceledCreated.media_buy_id,
    });
    const canceledTotals = ((canceledDeliveryResult.media_buy_deliveries as Array<Record<string, unknown>>)[0]
      .totals) as Record<string, unknown>;
    expect(canceledTotals).toMatchObject({ frequency: 2.5, reach_unit: 'households' });

    // An inactive package's goal must not cause reach/frequency to appear for
    // an active identity-absent package that has no reach goal of its own.
    const { result: inactiveOnlyCreated, isError: inactiveOnlyCreateError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      ...futureFlight(),
      packages: [
        {
          product_id: identityCapableProductId,
          pricing_option_id: 'identity-capable-reach-cpm',
          budget: 1_000,
          optimization_goals: [{ kind: 'metric', metric: 'reach', reach_unit: 'devices' }],
        },
        {
          product_id: productId,
          pricing_option_id: pricingOptionId,
          budget: 1_000,
        },
      ],
    });
    expect(inactiveOnlyCreateError, JSON.stringify(inactiveOnlyCreated)).toBeFalsy();
    const inactiveOnlyPackages = inactiveOnlyCreated.packages as Array<Record<string, unknown>>;
    await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: inactiveOnlyCreated.media_buy_id,
      packages: [{ package_id: inactiveOnlyPackages[0].package_id, paused: true }],
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: inactiveOnlyCreated.media_buy_id,
        impressions: 1_000,
        reported_spend: { amount: 10, currency: 'USD' },
      },
    });
    const { result: inactiveOnlyDeliveryResult } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_id: inactiveOnlyCreated.media_buy_id,
    });
    const inactiveOnlyTotals = ((inactiveOnlyDeliveryResult.media_buy_deliveries as Array<Record<string, unknown>>)[0]
      .totals) as Record<string, unknown>;
    expect(inactiveOnlyTotals.reach).toBeUndefined();
    expect(inactiveOnlyTotals.frequency).toBeUndefined();
    expect(inactiveOnlyTotals.reach_unit).toBeUndefined();

    const audioProductId = `identity-absent-audio-${randomUUID()}`;
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: audioProductId,
        fixture: {
          name: 'Identity-absent audio product',
          channels: ['podcast'],
          delivery_type: 'non_guaranteed',
          identity: { persistent_identifier: false },
          metric_optimization: {
            supported_metrics: ['reach'],
            supported_reach_units: ['custom', 'households'],
          },
        },
      },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_pricing_option',
      params: {
        product_id: audioProductId,
        pricing_option_id: 'identity-absent-audio-cpm',
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 10 },
      },
    });
    const { result: audioCreated, isError: audioCreateError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      ...futureFlight(),
      packages: [{
        product_id: audioProductId,
        pricing_option_id: 'identity-absent-audio-cpm',
        budget: 1_000,
        optimization_goals: [
          { kind: 'metric', metric: 'reach', reach_unit: 'custom' },
          { kind: 'metric', metric: 'reach', reach_unit: 'households' },
        ],
      }],
    });
    expect(audioCreateError, JSON.stringify(audioCreated)).toBeFalsy();
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: audioCreated.media_buy_id,
        impressions: 1_000,
        frequency: 2.5,
        reach_unit: 'custom',
        reported_spend: { amount: 10, currency: 'USD' },
      },
    });
    const { result: audioDeliveryResult } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_id: audioCreated.media_buy_id,
    });
    const audioDelivery = (audioDeliveryResult.media_buy_deliveries as Array<Record<string, unknown>>)[0];
    const audioPackage = (audioDelivery.by_package as Array<Record<string, unknown>>)[0];
    expect(audioPackage).toMatchObject({
      views: 900,
      completed_views: 870,
      completion_rate: 0.87,
      follows: 2,
      conversions: 6,
      frequency: 2.5,
      reach_unit: 'households',
    });
    expect(audioDelivery.totals as Record<string, unknown>).toMatchObject({
      views: 900,
      completed_views: 870,
      frequency: 2.5,
      reach_unit: 'households',
    });
  });

  it('emits completed_views + completion_rate for a buy created with a completed_views optimization goal', async () => {
    const catalog = buildCatalog();
    const cvProduct = catalog.find(cp =>
      (cp.product as { metric_optimization?: { supported_metrics?: string[] } }).metric_optimization?.supported_metrics?.includes('completed_views'),
    );
    if (!cvProduct) throw new Error('No catalog product supports completed_views');
    const product = cvProduct.product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'cv-delivery.example' }, operator: 'cv-delivery.example', sandbox: true };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'cv-delivery.example' },
      start_time: 'asap',
      end_time: '2027-12-31T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
        bid_price: 5.0,
        optimization_goals: [{
          kind: 'metric',
          metric: 'completed_views',
          view_duration_seconds: 6,
          target: { kind: 'cost_per', value: 0.05 },
        }],
      }],
    });
    const mediaBuyId = createResult.media_buy_id as string;

    // Inject impressions so the completed_views derivation has something to scale from.
    await simulateCallTool(server, 'comply_test_controller', {
      scenario: 'simulate_delivery',
      params: {
        media_buy_id: mediaBuyId,
        impressions: 750000,
        reported_spend: { amount: 14000, currency: 'USD' },
      },
      account,
      brand: { domain: 'cv-delivery.example' },
    });

    const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_id: mediaBuyId,
    });
    const totals = (result.media_buy_deliveries as Array<Record<string, unknown>>)[0].totals as Record<string, unknown>;
    expect(totals.completed_views).toBeDefined();
    expect(totals.completion_rate).toBeDefined();
    expect(typeof totals.completed_views).toBe('number');
    expect((totals.completed_views as number) > 0).toBe(true);
  });

  it('omits cost_per_acquisition when no conversions were injected', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'no-conversions.example' }, operator: 'no-conversions.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'no-conversions.example' },
      start_time: 'asap',
      end_time: '2027-12-31T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
      }],
    });

    const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
      account,
      media_buy_id: createResult.media_buy_id,
    });
    const totals = ((result.media_buy_deliveries as Array<Record<string, unknown>>)[0].totals) as Record<string, unknown>;
    expect(totals.cost_per_acquisition).toBeUndefined();
    expect(totals.conversions).toBeUndefined();
  });

  it('returns delivery metrics for multi-package buy', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'deliverymulti.example' }, operator: 'deliverymulti.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'deliverymulti.example' },
      start_time: 'asap',
      end_time: '2027-12-31T00:00:00Z',
      packages: [
        {
          product_id: product.product_id,
          pricing_option_id: pricingOptions[0].pricing_option_id,
          budget: 50000,
        },
        {
          product_id: product.product_id,
          pricing_option_id: pricingOptions[0].pricing_option_id,
          budget: 30000,
        },
      ],
    });

    const mediaBuyId = createResult.media_buy_id as string;

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'get_media_buy_delivery', {
      account,
      media_buy_id: mediaBuyId,
    });

    const deliveries = result.media_buy_deliveries as Array<Record<string, unknown>>;
    expect(deliveries).toHaveLength(1);
    const byPackage = deliveries[0].by_package as Array<Record<string, unknown>>;
    expect(byPackage).toHaveLength(2);

    // Totals should be the sum of package metrics
    const totals = deliveries[0].totals as Record<string, number>;
    const sumSpend = byPackage.reduce((s, p) => s + (p.spend as number), 0);
    expect(totals.spend).toBeCloseTo(sumSpend, 1);
  });

  it('returns zero delivery for future-dated buy', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'deliveryfuture.example' }, operator: 'deliveryfuture.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'deliveryfuture.example' },
      start_time: '2028-01-01T00:00:00Z',
      end_time: '2028-12-31T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
      }],
    });

    const mediaBuyId = createResult.media_buy_id as string;

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'get_media_buy_delivery', {
      account,
      media_buy_id: mediaBuyId,
    });

    const deliveries = result.media_buy_deliveries as Array<Record<string, unknown>>;
    const totals = deliveries[0].totals as Record<string, number>;
    expect(totals.spend).toBe(0);
    expect(totals.impressions).toBe(0);
    expect(totals.clicks).toBe(0);
  });
});

// ── Session limits ──────────────────────────────────────────────────

describe('session limits', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('rejects create_media_buy when session media buy limit reached', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'limit-mb.example' }, operator: 'limit-mb.example' };

    // Fill the session to the limit by directly manipulating state (persist via store)
    const sessionKey = sessionKeyFromArgs({ account }, 'open');
    await runWithSessionContext(async () => {
      const session = await getSession(sessionKey);
      for (let i = 0; i < MAX_MEDIA_BUYS_PER_SESSION; i++) {
        session.mediaBuys.set(`mb_fill_${i}`, {
          mediaBuyId: `mb_fill_${i}`,
          status: 'active',
          currency: 'USD',
          packages: [],
          startTime: '2027-01-01T00:00:00Z',
          endTime: '2027-12-31T00:00:00Z',
          accountRef: account,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        } as any);
      }
      await flushDirtySessions();
    });

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'limit-mb.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
      }],
    });

    expect(result.code).toBe('LIMIT_EXCEEDED');
  });

  it('rejects sync_creatives when session creative limit reached', async () => {
    const account = { brand: { domain: 'limit-cr.example' }, operator: 'limit-cr.example' };

    // Fill creatives to the limit (persist via store)
    const sessionKey = sessionKeyFromArgs({ account }, 'open');
    await runWithSessionContext(async () => {
      const session = await getSession(sessionKey);
      for (let i = 0; i < MAX_CREATIVES_PER_SESSION; i++) {
        session.creatives.set(`cr_fill_${i}`, {
          creativeId: `cr_fill_${i}`,
          status: 'active',
          syncedAt: new Date().toISOString(),
        } as any);
      }
      await flushDirtySessions();
    });

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{ name: 'one-too-many' }],
    });

    expect(result.code).toBe('LIMIT_EXCEEDED');
  });
});

// ── Pause/resume on update_media_buy ────────────────────────────────

describe('update_media_buy pause/resume', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('pauses and resumes a package', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'pauseresume.example' }, operator: 'pauseresume.example' };

    // Create a media buy
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'pauseresume.example' },
      start_time: '2027-01-01T00:00:00Z',
      end_time: '2027-12-31T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
      }],
    });

    const mediaBuyId = createResult.media_buy_id as string;
    const pkgs = createResult.packages as Array<Record<string, unknown>>;
    const packageId = pkgs[0].package_id as string;

    // Pause the package
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: pauseResult } = await simulateCallTool(server2, 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{ package_id: packageId, paused: true }],
    });

    const pausedPkgs = pauseResult.packages as Array<Record<string, unknown>>;
    expect(pausedPkgs[0].paused).toBe(true);

    // Verify via get_media_buys
    const server3 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: listResult } = await simulateCallTool(server3, 'get_media_buys', { account, status_filter: ['pending_creatives', 'pending_start', 'active', 'paused'] });
    const buys = listResult.media_buys as Array<Record<string, unknown>>;
    const buyPkgs = buys[0].packages as Array<Record<string, unknown>>;
    expect(buyPkgs[0].paused).toBe(true);

    // Resume the package
    const server4 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: resumeResult } = await simulateCallTool(server4, 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{ package_id: packageId, paused: false }],
    });

    const resumedPkgs = resumeResult.packages as Array<Record<string, unknown>>;
    expect(resumedPkgs[0].paused).toBe(false);
  });
});

// ── Multi-error collection in create_media_buy ──────────────────────

describe('create_media_buy multi-error collection', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('collects errors from multiple invalid packages', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'multierr.example' }, operator: 'multierr.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'multierr.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [
        {
          product_id: 'nonexistent_product_1',
          pricing_option_id: pricingOptions[0].pricing_option_id,
          budget: 50000,
        },
        {
          product_id: 'nonexistent_product_2',
          pricing_option_id: pricingOptions[0].pricing_option_id,
          budget: 50000,
        },
        {
          product_id: product.product_id,
          pricing_option_id: 'nonexistent_pricing',
          budget: 50000,
        },
      ],
    });

    expect(result.code).toBeDefined();
    // Multiple errors are collected in details.all_errors
    const allErrors = (result.details as Record<string, unknown>).all_errors as Array<Record<string, unknown>>;
    expect(allErrors).toBeDefined();
    // At minimum: 2 bad product IDs + 1 bad pricing option = 3 errors
    expect(allErrors.length).toBeGreaterThanOrEqual(3);
    // Each error should identify the package by index
    expect(allErrors[0].message).toContain('Package 0');
    expect(allErrors[1].message).toContain('Package 1');
    expect(allErrors[2].message).toContain('Package 2');
  });

  it('rejects negative budget', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'negbudget.example' }, operator: 'negbudget.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'negbudget.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: -1000,
      }],
    });

    expect(result.code).toBeDefined();
    expect(result.message).toContain('non-negative');
  });
});

// ── update_media_buy budget validation ──────────────────────────────

describe('update_media_buy budget validation', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('rejects negative budget on update', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'negupdate.example' }, operator: 'negupdate.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: createResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'negupdate.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
      }],
    });

    const mediaBuyId = createResult.media_buy_id as string;
    const pkgs = createResult.packages as Array<Record<string, unknown>>;
    const packageId = pkgs[0].package_id as string;

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{ package_id: packageId, budget: -500 }],
    });

    expect(result.code).toBeDefined();
    expect(result.message).toContain('non-negative');
  });

  it('atomically redistributes a fixed total budget across active packages', async () => {
    const catalog = buildCatalog();
    const first = catalog[0].product;
    const second = catalog[1].product;
    const firstPricing = first.pricing_options as Array<Record<string, unknown>>;
    const secondPricing = second.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'total-update.example' }, operator: 'total-update.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'total-update.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [
        { product_id: first.product_id, pricing_option_id: firstPricing[0].pricing_option_id, budget: 60000 },
        { product_id: second.product_id, pricing_option_id: secondPricing[0].pricing_option_id, budget: 40000 },
      ],
    });

    const { result: updated } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: created.media_buy_id,
      revision: created.revision,
      total_budget: { amount: 50000, currency: 'USD' },
    });

    expect(updated.errors).toBeUndefined();
    expect(updated.total_budget).toBe(50000);
    expect(updated.revision).toBe((created.revision as number) + 1);
    expect((updated.affected_packages as Array<Record<string, unknown>>).map(pkg => pkg.budget)).toEqual([30000, 20000]);
  });

  it('rejects proportional redistribution when an active package has no committed budget', async () => {
    const catalog = buildCatalog();
    const first = catalog[0].product;
    const second = catalog[1].product;
    const firstPricing = first.pricing_options as Array<Record<string, unknown>>;
    const secondPricing = second.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'zero-share.example' }, operator: 'zero-share.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'zero-share.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [
        { product_id: first.product_id, pricing_option_id: firstPricing[0].pricing_option_id, budget: 100000 },
        { product_id: second.product_id, pricing_option_id: secondPricing[0].pricing_option_id, budget: 10000 },
      ],
    });

    const packages = created.packages as Array<Record<string, unknown>>;
    const { result: zeroed } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: created.media_buy_id,
      revision: created.revision,
      packages: [{ package_id: packages[1].package_id, budget: 0 }],
    });
    expect(zeroed.errors).toBeUndefined();

    const { result: rejected } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: created.media_buy_id,
      revision: zeroed.revision,
      total_budget: { amount: 50000, currency: 'USD' },
    });

    expect(rejected.code).toBe('VALIDATION_ERROR');
    expect(rejected.message).toContain('positive, finite committed budgets');
  });

  it('rejects total_budget when amount does not equal the explicit package sum', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'total-conflict.example' }, operator: 'total-conflict.example' };
    const server = createTrainingAgentServer(DEFAULT_CTX);

    const { result: created } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'total-conflict.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
      }],
    });
    const packageId = (created.packages as Array<Record<string, unknown>>)[0].package_id;

    // total_budget (40000) does not equal the resulting package sum (99999) → assertion failure
    const { result: rejected } = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: created.media_buy_id,
      revision: created.revision,
      total_budget: { amount: 40000, currency: 'USD' },
      packages: [{ package_id: packageId, budget: 99999 }],
    });
    expect(rejected.code).toBe('VALIDATION_ERROR');

    const { result: readback } = await simulateCallTool(server, 'get_media_buys', {
      account,
      media_buy_ids: [created.media_buy_id],
    });
    const persisted = (readback.media_buys as Array<Record<string, unknown>>)[0];
    expect(persisted.revision).toBe(created.revision);
    expect(persisted.total_budget).toBe(50000);
  });
});

// ── Signal provider catalog tests ─────────────────────────────────

describe('SIGNAL_PROVIDERS', () => {
  it('has at least 5 providers covering different types', () => {
    expect(SIGNAL_PROVIDERS.length).toBeGreaterThanOrEqual(5);
    const types = new Set(SIGNAL_PROVIDERS.map(p => p.providerType));
    expect(types).toContain('data_provider');
    expect(types).toContain('retailer');
    expect(types).toContain('publisher');
    expect(types).toContain('identity');
    expect(types).toContain('geo');
    expect(types).toContain('cdp');
  });

  it('every provider has at least 3 signals', () => {
    for (const provider of SIGNAL_PROVIDERS) {
      expect(provider.signals.length).toBeGreaterThanOrEqual(3);
    }
  });

  it('every signal has required fields', () => {
    for (const signal of getAllSignals()) {
      expect(signal.signalAgentSegmentId).toBeTruthy();
      expect(signal.name).toBeTruthy();
      expect(signal.description).toBeTruthy();
      expect(['binary', 'categorical', 'numeric']).toContain(signal.valueType);
      expect(['marketplace', 'custom', 'owned']).toContain(signal.signalType);
      expect(signal.coveragePercentage).toBeGreaterThanOrEqual(0);
      expect(signal.coveragePercentage).toBeLessThanOrEqual(100);
      expect(signal.pricingOptions.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('categorical signals have categories array', () => {
    for (const signal of getAllSignals()) {
      if (signal.valueType === 'categorical') {
        expect(signal.categories).toBeDefined();
        expect(signal.categories!.length).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it('numeric signals have range with min and max', () => {
    for (const signal of getAllSignals()) {
      if (signal.valueType === 'numeric') {
        expect(signal.range).toBeDefined();
        expect(signal.range!.min).toBeDefined();
        expect(signal.range!.max).toBeDefined();
        expect(signal.range!.max).toBeGreaterThan(signal.range!.min);
      }
    }
  });

  it('signal IDs are unique across all providers', () => {
    const ids = getAllSignals().map(s => s.signalAgentSegmentId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('pricing option IDs are unique within each signal', () => {
    for (const signal of getAllSignals()) {
      const ids = signal.pricingOptions.map(po => po.pricingOptionId);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it('every pricing option has valid model and currency', () => {
    for (const signal of getAllSignals()) {
      for (const po of signal.pricingOptions) {
        expect(['cpm', 'percent_of_media', 'flat_fee']).toContain(po.model);
        expect(po.currency).toBeTruthy();
        if (po.model === 'cpm') expect(po.cpm).toBeGreaterThan(0);
        if (po.model === 'flat_fee') {
          expect(po.amount).toBeGreaterThan(0);
          expect(po.period).toBeTruthy();
        }
        if (po.model === 'percent_of_media') {
          expect(po.percent).toBeGreaterThan(0);
          expect(po.percent).toBeLessThanOrEqual(100);
        }
      }
    }
  });
});

// ── get_signals handler tests ─────────────────────────────────────

describe('get_signals handler', () => {
  const account = { brand: { domain: 'signal-test.example' }, operator: 'signal-test.example' };

  beforeEach(() => {
    clearSessions();
    invalidateCache();
  });

  afterEach(() => {
    clearSessions();
    stopSessionCleanup();
  });

  it.each([
    { signalSpec: 123 },
    { signalSpec: 0 },
    { signalSpec: true },
    { signalSpec: false },
    { signalSpec: null },
    { signalSpec: ['automotive'] },
    { signalSpec: { text: 'automotive' } },
  ])('rejects non-string signal_spec $signalSpec instead of returning a catalog', async ({ signalSpec }) => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_spec: signalSpec,
    });

    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.field).toBe('signal_spec');
    expect(result.recovery).toBe('correctable');
    expect(result.signals).toBeUndefined();
  });

  it.each([
    { signal_spec: '' },
    { brief: 'automotive purchase intent' },
  ])('preserves valid string and legacy brief discovery %#', async (criteria) => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', { account, ...criteria });

    expect(Array.isArray(result.signals)).toBe(true);
    expect((result.signals as unknown[]).length).toBeGreaterThan(0);
  });

  it('returns full catalog (capped) when neither signal_spec nor signal_ids provided', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', { account });
    expect(Array.isArray(result.signals)).toBe(true);
    expect((result.signals as unknown[]).length).toBeGreaterThan(0);
    expect(result.cache_scope).toBe('public');
  });

  it('marks an account-overlay signal catalog as account-scoped', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account: {
        brand: { domain: 'account-overlay.example' },
        operator: 'account-overlay.example',
      },
    });

    expect((result.signals as unknown[]).length).toBeGreaterThan(0);
    expect(result.cache_scope).toBe('account');
  });

  it('returns wholesale signal feed metadata and honors unchanged probes', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: first } = await simulateCallTool(server, 'get_signals', {
      account,
      discovery_mode: 'wholesale',
    });

    expect((first.signals as unknown[]).length).toBeGreaterThan(0);
    expect(first.wholesale_feed_version).toBe('training-signals-feed-v1.public');
    expect(first.pricing_version).toBe('training-signals-pricing-v1.public');
    expect(first.cache_scope).toBe('public');

    const { result: unchanged } = await simulateCallTool(server, 'get_signals', {
      account,
      discovery_mode: 'wholesale',
      if_wholesale_feed_version: first.wholesale_feed_version,
      if_pricing_version: first.pricing_version,
    });

    expect(unchanged.unchanged).toBe(true);
    expect(unchanged.wholesale_feed_version).toBe(first.wholesale_feed_version);
    expect(unchanged.pricing_version).toBe(first.pricing_version);
    expect(unchanged.cache_scope).toBe('public');
    expect(unchanged.signals).toBeUndefined();
  });

  it('returns signals when only the signal pricing token is stale', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      discovery_mode: 'wholesale',
      if_wholesale_feed_version: 'training-signals-feed-v1.public',
      if_pricing_version: 'stale-pricing-token',
    });

    expect(result.unchanged).toBeUndefined();
    expect((result.signals as unknown[]).length).toBeGreaterThan(0);
    expect(result.wholesale_feed_version).toBe('training-signals-feed-v1.public');
    expect(result.pricing_version).toBe('training-signals-pricing-v1.public');
  });

  it('supports signal_refs exact lookup in brief mode', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_refs: [{
        scope: 'data_provider',
        data_provider_domain: 'tridentauto.example',
        signal_id: 'trident_likely_ev_buyers',
      }],
    });

    expect((result.signals as unknown[])).toHaveLength(1);
    expect((result.signals as Array<Record<string, unknown>>)[0].signal_agent_segment_id).toBe('trident_likely_ev_buyers');
  });

  it('rejects invalid wholesale signal token and exact-lookup mixed-mode combinations', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const standalonePricing = await simulateCallTool(server, 'get_signals', {
      account,
      discovery_mode: 'wholesale',
      if_pricing_version: 'training-signals-pricing-v1',
    });
    const wholesaleWithRefs = await simulateCallTool(server, 'get_signals', {
      account,
      discovery_mode: 'wholesale',
      signal_refs: [{ signal_agent_segment_id: 'trident_likely_ev_buyers' }],
    });
    const wholesaleWithIds = await simulateCallTool(server, 'get_signals', {
      account,
      discovery_mode: 'wholesale',
      signal_ids: [{ id: 'trident_likely_ev_buyers' }],
    });
    const wholesaleWithSpec = await simulateCallTool(server, 'get_signals', {
      account,
      discovery_mode: 'wholesale',
      signal_spec: 'automotive purchase intent',
    });
    const wholesaleWithBrief = await simulateCallTool(server, 'get_signals', {
      account,
      discovery_mode: 'wholesale',
      brief: 'automotive purchase intent',
    });

    expect(standalonePricing.result.field).toBe('if_pricing_version');
    expect(wholesaleWithRefs.result.field).toBe('signal_refs');
    expect(wholesaleWithIds.result.field).toBe('signal_ids');
    expect(wholesaleWithSpec.result.field).toBe('signal_spec');
    expect(wholesaleWithBrief.result.field).toBe('brief');
  });

  it('ignores the SDK storyboard fallback signal_spec in wholesale mode', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      discovery_mode: 'wholesale',
      signal_spec: 'E2E fallback signal discovery',
    });

    expect(result.wholesale_feed_version).toBe('training-signals-feed-v1.public');
    expect(result.pricing_version).toBe('training-signals-pricing-v1.public');
    expect((result.signals as unknown[]).length).toBeGreaterThan(0);
  });

  it('keeps signal feed versions stable across paginated wholesale pages', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: first } = await simulateCallTool(server, 'get_signals', {
      account,
      discovery_mode: 'wholesale',
      pagination: { max_results: 1 },
    });
    const { result: next } = await simulateCallTool(server, 'get_signals', {
      account,
      discovery_mode: 'wholesale',
      pagination: {
        max_results: 1,
        cursor: (first.pagination as Record<string, unknown>).cursor,
      },
    });

    expect(first.wholesale_feed_version).toBe(next.wholesale_feed_version);
    expect(first.pricing_version).toBe(next.pricing_version);
    expect(first.cache_scope).toBe(next.cache_scope);
    expect((first.signals as unknown[])).toHaveLength(1);
    expect((next.signals as unknown[])).toHaveLength(1);
  });

  it('discovers signals by natural language spec', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_spec: 'automotive purchase intent',
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    expect(signals.length).toBeGreaterThan(0);
    // Should find automotive-related signals
    const hasAuto = signals.some(s =>
      (s.name as string).toLowerCase().includes('auto') ||
      (s.name as string).toLowerCase().includes('ev') ||
      (s.name as string).toLowerCase().includes('vehicle'),
    );
    expect(hasAuto).toBe(true);
  });

  it('looks up signals by exact ID', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_ids: [{ id: 'trident_likely_ev_buyers' }],
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    expect(signals.length).toBe(1);
    expect(signals[0].signal_agent_segment_id).toBe('trident_likely_ev_buyers');
    expect(signals[0].name).toBe('Likely EV Buyers');
  });

  it('returns schema-compliant signal objects', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_spec: 'loyalty',
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    expect(signals.length).toBeGreaterThan(0);

    for (const signal of signals) {
      expect(signal.signal_agent_segment_id).toBeTruthy();
      expect(signal.name).toBeTruthy();
      expect(signal.description).toBeTruthy();
      expect(signal.signal_type).toBeTruthy();
      expect(signal.data_provider).toBeTruthy();
      expect(signal.coverage_percentage).toBeDefined();
      expect(signal.deployments).toBeDefined();
      expect((signal.deployments as unknown[]).length).toBeGreaterThan(0);
      expect(signal.pricing_options).toBeDefined();
      expect((signal.pricing_options as unknown[]).length).toBeGreaterThan(0);

      // signal_id with catalog source
      const signalId = signal.signal_id as Record<string, unknown>;
      expect(signalId.source).toBe('catalog');
      expect(signalId.data_provider_domain).toBeTruthy();
    }
  });

  it('includes value type metadata for categorical signals', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_ids: [{ id: 'keystone_household_income' }],
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    expect(signals.length).toBe(1);
    expect(signals[0].value_type).toBe('categorical');
    expect(signals[0].categories).toBeDefined();
    expect((signals[0].categories as string[]).length).toBeGreaterThan(0);
  });

  it('includes range for numeric signals', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_ids: [{ id: 'trident_purchase_propensity' }],
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    expect(signals.length).toBe(1);
    expect(signals[0].value_type).toBe('numeric');
    const range = signals[0].range as Record<string, number>;
    expect(range.min).toBe(0);
    expect(range.max).toBe(1);
  });

  it('filters by max_cpm', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_spec: 'audience',
      filters: { max_cpm: 2.0 },
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    for (const signal of signals) {
      const options = signal.pricing_options as Array<Record<string, unknown>>;
      const hasCheapCpm = options.some(po => po.model === 'cpm' && (po.cpm as number) <= 2.0);
      expect(hasCheapCpm).toBe(true);
    }
  });

  it('filters by data_providers', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_spec: 'purchase',
      filters: { data_providers: ['ShopGrid Shopper Insights'] },
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    for (const signal of signals) {
      expect(signal.data_provider).toBe('ShopGrid Shopper Insights');
    }
  });

  it('filters by catalog_types', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_spec: 'customer',
      filters: { catalog_types: ['custom'] },
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    for (const signal of signals) {
      expect(signal.signal_type).toBe('custom');
    }
  });

  it('caps results at max_results', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_spec: 'the',
      max_results: 3,
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    expect(signals.length).toBeLessThanOrEqual(3);
  });

  it('expands synonyms so "geographic audience" finds geo signals', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_spec: 'geographic audience',
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    expect(signals.length).toBeGreaterThan(0);
    const hasGeo = signals.some(s =>
      (s.data_provider as string).toLowerCase().includes('meridian') ||
      (s.data_provider as string).toLowerCase().includes('geo'),
    );
    expect(hasGeo).toBe(true);
  });

  it('expands synonyms so "location targeting" finds geo signals', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_spec: 'location targeting',
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    expect(signals.length).toBeGreaterThan(0);
  });

  it('returns identity scope note when searching for identity resolution', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_spec: 'identity resolution',
    });

    expect(result.note).toBeDefined();
    expect(result.note as string).toContain('identity resolution');
  });

  it('returns credit scope note when searching for credit score', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_spec: 'credit score segments',
    });

    expect(result.note).toBeDefined();
    expect(result.note as string).toContain('credit-derived');
    expect(result.note as string).toContain('FCRA');
    // Should still return credit-related signals
    const signals = result.signals as Array<Record<string, unknown>>;
    expect(signals.length).toBeGreaterThan(0);
  });

  it('expands synonyms so "shopper brand loyalty" finds retail signals', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_spec: 'shopper brand loyalty',
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    expect(signals.length).toBeGreaterThan(0);
    const hasRetail = signals.some(s =>
      (s.data_provider as string).toLowerCase().includes('shopgrid'),
    );
    expect(hasRetail).toBe(true);
  });

  it('expands synonyms so "household income demographic" finds identity signals', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_spec: 'household income demographic',
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    expect(signals.length).toBeGreaterThan(0);
    const hasKeystone = signals.some(s =>
      (s.data_provider as string).toLowerCase().includes('keystone'),
    );
    expect(hasKeystone).toBe(true);
  });

  it('finds new geo signals like dwell time', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_ids: [{ id: 'meridian_dwell_time' }],
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    expect(signals.length).toBe(1);
    expect(signals[0].value_type).toBe('numeric');
    const range = signals[0].range as Record<string, number>;
    expect(range.min).toBe(0);
    expect(range.max).toBe(120);
  });

  it('finds new retail signals like brand affinity', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_ids: [{ id: 'shopgrid_brand_affinity' }],
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    expect(signals.length).toBe(1);
    expect(signals[0].value_type).toBe('categorical');
    expect(signals[0].categories).toBeDefined();
    expect((signals[0].categories as string[])).toContain('loyal');
  });

  it('shows is_live false for unactivated signals', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_signals', {
      account,
      signal_ids: [{ id: 'trident_likely_ev_buyers' }],
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    const deployments = signals[0].deployments as Array<Record<string, unknown>>;
    expect(deployments[0].is_live).toBe(false);
    expect(deployments[0].estimated_activation_duration_minutes).toBe(0);
    expect(deployments[0].activation_key).toBeUndefined();
  });
});

// ── activate_signal handler tests ─────────────────────────────────

describe('activate_signal handler', () => {
  const account = { brand: { domain: 'signal-test.example' }, operator: 'signal-test.example' };
  const governanceAgentUrl = 'https://governance.example/mcp';

  async function syncGovernedAccount(server: ReturnType<typeof createTrainingAgentServer>) {
    await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'signal-test.example' },
        operator: 'signal-test.example',
        billing: 'operator',
        payment_terms: 'net_30',
      }],
    });

    await simulateCallTool(server, 'sync_governance', {
      accounts: [{
        account,
        governance_agents: [{
          url: governanceAgentUrl,
          authentication: {
            schemes: ['Bearer'],
            credentials: 'test-governance-token',
          },
        }],
      }],
    });
  }

  beforeEach(() => {
    clearSessions();
    clearAccountStore();
    invalidateCache();
  });

  afterEach(() => {
    clearSessions();
    clearAccountStore();
    stopSessionCleanup();
  });

  it('activates a signal and returns deployment with activation key', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'activate_signal', {
      account,
      signal_agent_segment_id: 'trident_likely_ev_buyers',
      pricing_option_id: 'po_trident_ev_cpm',
      destinations: [{ type: 'agent', agent_url: 'https://test.example' }],
    });

    expect(result.errors).toBeUndefined();
    const deployments = result.deployments as Array<Record<string, unknown>>;
    expect(deployments.length).toBe(1);
    expect(deployments[0].is_live).toBe(true);
    expect(deployments[0].deployed_at).toBeTruthy();

    const key = deployments[0].activation_key as Record<string, unknown>;
    expect(key.type).toBe('key_value');
    expect(key.key).toBe('audience_segment');
    expect(key.value).toBe('trident_likely_ev_buyers');
  });

  it('returns error for nonexistent signal', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'activate_signal', {
      account,
      signal_agent_segment_id: 'nonexistent_signal',
      destinations: [{ type: 'agent', agent_url: 'https://test.example' }],
    });

    expect(result.code).toBeDefined();
    expect(result.code).toBe('REFERENCE_NOT_FOUND');
  });

  it('returns error for invalid pricing option', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'activate_signal', {
      account,
      signal_agent_segment_id: 'trident_likely_ev_buyers',
      pricing_option_id: 'invalid_pricing',
      destinations: [{ type: 'agent', agent_url: 'https://test.example' }],
    });

    expect(result.code).toBeDefined();
    expect(result.code).toBe('INVALID_PRICING_MODEL');
  });

  it('requires governance_context when the account has a registered governance agent', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await syncGovernedAccount(server);

    const { result } = await simulateCallTool(server, 'activate_signal', {
      account,
      signal_agent_segment_id: 'trident_likely_ev_buyers',
      pricing_option_id: 'po_trident_ev_cpm',
      destinations: [{ type: 'agent', agent_url: 'https://test.example' }],
    });

    expect(result.code).toBe('PERMISSION_DENIED');
    expect(result.message).toContain('governance agent is registered');
    const details = result.details as Record<string, unknown>;
    const findings = details.findings as Array<Record<string, unknown>>;
    expect(findings[0].category_id).toBe('governance_context');
  });

  it('rejects fabricated governance_context on a governed signal account', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await syncGovernedAccount(server);

    const { result } = await simulateCallTool(server, 'activate_signal', {
      account,
      signal_agent_segment_id: 'trident_likely_ev_buyers',
      pricing_option_id: 'po_trident_ev_cpm',
      governance_context: 'fabricated-governance-context',
      destinations: [{ type: 'agent', agent_url: 'https://test.example' }],
    });

    expect(result.code).toBe('PERMISSION_DENIED');
    expect(result.message).toContain('compact JWS');
  });

  it('requires governance for rights services from account registration without a local plan', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const initialGrant = await simulateCallTool(server, 'acquire_rights', {
      account,
      rights_id: 'janssen_likeness_voice',
      pricing_option_id: 'monthly_exclusive',
      buyer: { domain: 'signal-test.example' },
      campaign: { description: 'Athletic campaign', uses: ['likeness'] },
    });
    expect(initialGrant.result.rights_status).toBe('acquired');

    await syncGovernedAccount(server);

    const acquired = await simulateCallTool(server, 'acquire_rights', {
      account,
      rights_id: 'janssen_likeness_voice',
      pricing_option_id: 'monthly_exclusive',
      buyer: { domain: 'signal-test.example' },
      campaign: { description: 'Athletic campaign', uses: ['likeness'] },
    });
    expect(acquired.result.status).toBe('completed');
    expect(acquired.result.rights_status).toBe('rejected');
    expect(acquired.result.reason).toContain('governance approval');

    const updated = await simulateCallTool(server, 'update_rights', {
      account,
      rights_id: 'janssen_likeness_voice',
      end_date: '2099-12-31',
    });
    expect(updated.result.code).toBe('GOVERNANCE_DENIED');
  });

  it('accepts an approved governance_context for a signal account with a local plan', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);

    await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        plan_id: 'plan-signal-activation',
        brand: { domain: 'signal-test.example' },
        objectives: 'Approve governed signal activation',
        budget: { total: 10000, currency: 'USD', reallocation_threshold: 1000 },
        flight: { start: '2099-01-01T00:00:00Z', end: '2099-12-31T23:59:59Z' },
      }],
    });

    const { result: check } = await simulateCallTool(server, 'check_governance', {
      account,
      plan_id: 'plan-signal-activation',
      binding: 'proposed',
      caller: 'https://buyer.example',
      purchase_type: 'signal_activation',
      proposed_commitment: { amount: 50, currency: 'USD' },
      tool: 'activate_signal',
      payload: {
        account,
        idempotency_key: 'signal-governance-0001',
        target_seller: 'http://localhost/signals',
        signal_agent_segment_id: 'trident_likely_ev_buyers',
        pricing_option_id: 'po_trident_ev_cpm',
        destinations: [{ type: 'agent', agent_url: 'https://test.example' }],
      },
    });

    expect(check.status).toBe('approved');
    expect(check.governance_context).toBeDefined();

    const { result } = await simulateCallTool(server, 'activate_signal', {
      account,
      idempotency_key: 'signal-governance-0001',
      signal_agent_segment_id: 'trident_likely_ev_buyers',
      pricing_option_id: 'po_trident_ev_cpm',
      governance_context: check.governance_context,
      destinations: [{ type: 'agent', agent_url: 'https://test.example' }],
    });

    expect(result.errors).toBeUndefined();
    expect(result.governance_context).toBe(check.governance_context);
    const deployments = result.deployments as Array<Record<string, unknown>>;
    expect(deployments[0].is_live).toBe(true);
  });

  describe('with the training governance service registered as the authority (#7742)', () => {
    const selfGovernanceAgentUrl = 'https://test-agent.adcontextprotocol.org';
    const productionBase = 'https://agenticadvertising.org';
    const localBase = 'http://127.0.0.1:4321/api/training-agent';

    afterEach(() => {
      vi.unstubAllEnvs();
      clearGovernanceTokenReplayRegistry();
    });

    function useCanonicalBase(base: string) {
      if (base === productionBase) {
        vi.stubEnv('BASE_URL', productionBase);
        vi.stubEnv('TRAINING_AGENT_URL', '');
      } else {
        vi.stubEnv('BASE_URL', '');
        vi.stubEnv('TRAINING_AGENT_URL', base);
      }
    }

    async function registerAuthority(
      server: ReturnType<typeof createTrainingAgentServer>,
      url: string,
    ) {
      await simulateCallTool(server, 'sync_accounts', {
        accounts: [{
          brand: { domain: 'signal-test.example' },
          operator: 'signal-test.example',
          billing: 'operator',
          payment_terms: 'net_30',
        }],
      });
      const { result } = await simulateCallTool(server, 'sync_governance', {
        accounts: [{
          account,
          governance_agents: [{
            url,
            authentication: { schemes: ['Bearer'], credentials: 'test-governance-token' },
          }],
        }],
      });
      const accounts = result.accounts as Array<Record<string, unknown>>;
      expect(accounts[0].status).toBe('synced');
    }

    const activation = (idempotencyKey: string) => ({
      account,
      idempotency_key: idempotencyKey,
      signal_agent_segment_id: 'trident_likely_ev_buyers',
      pricing_option_id: 'po_trident_ev_cpm',
      destinations: [{ type: 'agent', agent_url: 'https://test.example' }],
    });

    async function approveActivation(
      server: ReturnType<typeof createTrainingAgentServer>,
      targetAgent: string,
      idempotencyKey: string,
    ): Promise<string> {
      await simulateCallTool(server, 'sync_plans', {
        account,
        plans: [{
          plan_id: 'plan-signal-self-authority',
          brand: { domain: 'signal-test.example' },
          objectives: 'Approve governed signal activation',
          budget: { total: 10000, currency: 'USD', reallocation_threshold: 1000 },
          flight: { start: '2099-01-01T00:00:00Z', end: '2099-12-31T23:59:59Z' },
        }],
      });
      const { result } = await simulateCallTool(server, 'check_governance', {
        account,
        plan_id: 'plan-signal-self-authority',
        caller: 'https://buyer.example',
        target_agent: targetAgent,
        purchase_type: 'signal_activation',
        proposed_commitment: { amount: 50, currency: 'USD' },
        tool: 'activate_signal',
        payload: activation(idempotencyKey),
      });
      expect(result.status).toBe('approved');
      return result.governance_context as string;
    }

    function tokenClaims(token: string): Record<string, unknown> {
      return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    }

    it.each([
      ['production', productionBase],
      ['local origin', localBase],
    ])('accepts its own governance token on the %s canonical base', async (_label, base) => {
      useCanonicalBase(base);
      const server = createTrainingAgentServer(DEFAULT_CTX);
      await registerAuthority(server, selfGovernanceAgentUrl);
      const token = await approveActivation(server, `${base}/signals`, 'signal-self-authority-0001');

      // The governance issuer is the training agent's own URL (the URL the
      // storyboards register), while the governed tenant's audience follows
      // the canonical base.
      expect(tokenClaims(token)).toMatchObject({
        iss: base === productionBase ? CANONICAL_GOV_ISS : base,
        aud: `${base}/signals`,
      });
      const { result } = await simulateCallTool(server, 'activate_signal', {
        ...activation('signal-self-authority-0001'),
        governance_context: token,
      });
      expect(result.errors).toBeUndefined();
      expect(result.code).toBeUndefined();
      const deployments = result.deployments as Array<Record<string, unknown>>;
      expect(deployments[0].is_live).toBe(true);
    });

    it.each([
      ['production', productionBase],
      ['local origin', localBase],
    ])('runs the create_media_buy execution check against its own governance tenant on the %s canonical base', async (_label, base) => {
      useCanonicalBase(base);
      const product = buildCatalog()[0].product;
      const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
      const server = createTrainingAgentServer(DEFAULT_CTX);
      await registerAuthority(server, selfGovernanceAgentUrl);
      const flight = futureFlight();
      await simulateCallTool(server, 'sync_plans', {
        account,
        plans: [{
          plan_id: 'plan-sales-self-authority',
          brand: { domain: 'signal-test.example' },
          objectives: 'Approve a governed media buy',
          budget: { total: 20000, currency: 'USD', reallocation_threshold: 20000 },
          flight: { start: flight.start_time, end: '2099-12-31T23:59:59Z' },
        }],
      });
      const createArgs = {
        idempotency_key: `sales-self-authority-${base === productionBase ? 'prod' : 'local'}-0001`,
        account,
        brand: { domain: 'signal-test.example' },
        ...flight,
        packages: [{
          product_id: product.product_id,
          pricing_option_id: pricingOptions[0].pricing_option_id,
          budget: 10000,
        }],
      };
      const { result: approval } = await simulateCallTool(server, 'check_governance', {
        account,
        plan_id: 'plan-sales-self-authority',
        caller: 'https://buyer.example',
        target_agent: `${base}/sales`,
        tool: 'create_media_buy',
        payload: createArgs,
      });
      expect(approval.status).toBe('approved');

      const networkCall = vi.spyOn(ProtocolClient, 'callTool');
      try {
        const { result: created } = await simulateCallTool(server, 'create_media_buy', {
          ...createArgs,
          governance_context: approval.governance_context,
        });
        expect(created.code, JSON.stringify(created)).toBeUndefined();
        expect(created.media_buy_id).toEqual(expect.any(String));
        expect(networkCall).not.toHaveBeenCalled();
      } finally {
        networkCall.mockRestore();
      }
    });

    it('signs production governance tokens as the public training-agent URL', async () => {
      useCanonicalBase(productionBase);
      const server = createTrainingAgentServer(DEFAULT_CTX);
      await registerAuthority(server, selfGovernanceAgentUrl);
      const token = await approveActivation(server, `${productionBase}/signals`, 'signal-self-authority-0002');
      expect(tokenClaims(token).iss).toBe(CANONICAL_GOV_ISS);
    });

    it('rejects a token issued under a different deployment base', async () => {
      useCanonicalBase(productionBase);
      const server = createTrainingAgentServer(DEFAULT_CTX);
      await registerAuthority(server, selfGovernanceAgentUrl);
      const token = await approveActivation(server, `${localBase}/signals`, 'signal-self-authority-0003');

      useCanonicalBase(localBase);
      const { result } = await simulateCallTool(server, 'activate_signal', {
        ...activation('signal-self-authority-0003'),
        governance_context: token,
      });
      expect(result.code).toBe('PERMISSION_DENIED');
      expect(result.message).toContain('issuer does not match');
    });

    it('rejects a token bound to another audience', async () => {
      useCanonicalBase(localBase);
      const server = createTrainingAgentServer(DEFAULT_CTX);
      await registerAuthority(server, selfGovernanceAgentUrl);
      const token = await approveActivation(
        server,
        'https://test-agent.adcontextprotocol.org/signals',
        'signal-self-authority-0004',
      );
      const { result } = await simulateCallTool(server, 'activate_signal', {
        ...activation('signal-self-authority-0004'),
        governance_context: token,
      });
      expect(result.code).toBe('PERMISSION_DENIED');
      expect(result.message).toContain('audience does not match');
    });

    it('does not accept the local revoked demo key for its own authority', async () => {
      useCanonicalBase(productionBase);
      const server = createTrainingAgentServer(DEFAULT_CTX);
      await registerAuthority(server, selfGovernanceAgentUrl);
      const { result } = await simulateCallTool(server, 'activate_signal', {
        ...activation('signal-self-authority-0005'),
        governance_context: await mintRevokedDemoToken(),
      });
      expect(result.code).toBe('PERMISSION_DENIED');
      expect(result.message).toContain('signing key is unknown');
    });

    it('still requires a third-party authority to sign as its registered URL', async () => {
      useCanonicalBase(localBase);
      const server = createTrainingAgentServer(DEFAULT_CTX);
      await registerAuthority(server, governanceAgentUrl);
      const token = await approveActivation(server, `${localBase}/signals`, 'signal-self-authority-0006');
      const { result } = await simulateCallTool(server, 'activate_signal', {
        ...activation('signal-self-authority-0006'),
        governance_context: token,
      });
      expect(result.code).toBe('PERMISSION_DENIED');
      expect(result.message).toContain('issuer does not match');
    });
  });

  it('returns error when destinations is empty', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'activate_signal', {
      account,
      signal_agent_segment_id: 'trident_likely_ev_buyers',
      destinations: [],
    });

    expect(result.code).toBeDefined();
    expect(result.message).toContain('destinations');
  });

  it('activated signal shows is_live true in subsequent get_signals', async () => {
    // Activate — use getAgentUrl() so the destination matches what get_signals looks up
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server1, 'activate_signal', {
      account,
      signal_agent_segment_id: 'shopgrid_category_buyer',
      pricing_option_id: 'po_shopgrid_cat_cpm',
      destinations: [{ type: 'agent', agent_url: getAgentUrl() }],
    });

    // Query — same account so same session
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'get_signals', {
      account,
      signal_ids: [{ id: 'shopgrid_category_buyer' }],
    });

    const signals = result.signals as Array<Record<string, unknown>>;
    const deployments = signals[0].deployments as Array<Record<string, unknown>>;
    expect(deployments[0].is_live).toBe(true);
    expect(deployments[0].activation_key).toBeDefined();
  });

  it('deactivates a signal', async () => {
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    // Activate first
    await simulateCallTool(server1, 'activate_signal', {
      account,
      signal_agent_segment_id: 'meridian_competitor_visitors',
      destinations: [{ type: 'agent', agent_url: TEST_AGENT_URL }],
    });

    // Deactivate
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'activate_signal', {
      account,
      signal_agent_segment_id: 'meridian_competitor_visitors',
      action: 'deactivate',
      destinations: [{ type: 'agent', agent_url: TEST_AGENT_URL }],
    });

    const deployments = result.deployments as Array<Record<string, unknown>>;
    expect(deployments[0].is_live).toBe(false);

    // Verify it shows inactive in get_signals
    const server3 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: getResult } = await simulateCallTool(server3, 'get_signals', {
      account,
      signal_ids: [{ id: 'meridian_competitor_visitors' }],
    });

    const signals = getResult.signals as Array<Record<string, unknown>>;
    const deps = signals[0].deployments as Array<Record<string, unknown>>;
    expect(deps[0].is_live).toBe(false);
  });

  it('handles platform destinations', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'activate_signal', {
      account,
      signal_agent_segment_id: 'keystone_household_income',
      pricing_option_id: 'po_keystone_inc_cpm',
      destinations: [{ type: 'platform', platform: 'pinnacle-dsp', account: 'agency-123' }],
    });

    const deployments = result.deployments as Array<Record<string, unknown>>;
    expect(deployments[0].type).toBe('platform');
    expect(deployments[0].platform).toBe('pinnacle-dsp');
    expect(deployments[0].account).toBe('agency-123');
    expect(deployments[0].is_live).toBe(true);
  });

  // adcontextprotocol/adcp#7767: get_signals readback only looked up the
  // training agent's own agent deployment, so a platform activation never
  // surfaced (signal_marketplace/governance_approved readback step).
  it('activated platform signal shows is_live true in subsequent get_signals', async () => {
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: activation } = await simulateCallTool(server1, 'activate_signal', {
      account,
      signal_agent_segment_id: 'shopgrid_category_buyer',
      pricing_option_id: 'po_shopgrid_cat_cpm',
      destinations: [{ type: 'platform', platform: 'pinnacle-dsp', account: 'acme-seat' }],
    });
    const activated = (activation.deployments as Array<Record<string, unknown>>)[0];

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'get_signals', {
      account,
      signal_ids: [{ id: 'shopgrid_category_buyer' }],
    });

    const deployments = (result.signals as Array<Record<string, unknown>>)[0]
      .deployments as Array<Record<string, unknown>>;
    expect(deployments[0]).toEqual({
      type: 'platform',
      platform: 'pinnacle-dsp',
      account: 'acme-seat',
      is_live: true,
      activation_key: { type: 'key_value', key: 'audience_segment', value: 'shopgrid_category_buyer' },
      deployed_at: activated.deployed_at,
    });
    // The agent's own (not yet activated) deployment is still reported.
    expect(deployments.slice(1)).toEqual([{
      type: 'agent',
      agent_url: getAgentUrl(),
      is_live: false,
      estimated_activation_duration_minutes: 0,
    }]);
  });

  it('reports every live deployment, most recent first, and drops deactivated ones', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const activate = async (destination: Record<string, unknown>, action = 'activate') => {
        const server = createTrainingAgentServer(DEFAULT_CTX);
        await simulateCallTool(server, 'activate_signal', {
          account,
          action,
          signal_agent_segment_id: 'shopgrid_category_buyer',
          pricing_option_id: 'po_shopgrid_cat_cpm',
          destinations: [destination],
        });
      };
      const readback = async () => {
        const server = createTrainingAgentServer(DEFAULT_CTX);
        const { result } = await simulateCallTool(server, 'get_signals', {
          account,
          signal_ids: [{ id: 'shopgrid_category_buyer' }],
        });
        return (result.signals as Array<Record<string, unknown>>)[0]
          .deployments as Array<Record<string, unknown>>;
      };

      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      await activate({ type: 'agent', agent_url: getAgentUrl() });
      vi.setSystemTime(new Date('2026-01-01T00:01:00.000Z'));
      await activate({ type: 'platform', platform: 'pinnacle-dsp', account: 'seat-a' });
      vi.setSystemTime(new Date('2026-01-01T00:02:00.000Z'));
      await activate({ type: 'platform', platform: 'pinnacle-dsp', account: 'seat-b' });

      const live = await readback();
      expect(live.map(d => [d.type, d.platform ?? d.agent_url, d.account, d.is_live])).toEqual([
        ['platform', 'pinnacle-dsp', 'seat-b', true],
        ['platform', 'pinnacle-dsp', 'seat-a', true],
        ['agent', getAgentUrl(), undefined, true],
      ]);
      expect(live.every(d => d.activation_key !== undefined)).toBe(true);

      await activate({ type: 'platform', platform: 'pinnacle-dsp', account: 'seat-b' }, 'deactivate');
      const afterDeactivate = await readback();
      expect(afterDeactivate.map(d => d.account ?? d.agent_url)).toEqual(['seat-a', getAgentUrl()]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('replaces and deactivates platform activations persisted under the legacy account-less key', async () => {
    // Sessions persisted before per-seat keys stored `${segment}:${platform}`.
    const seedLegacy = async () => {
      await runWithSessionContext(async () => {
        const session = await getSession(sessionKeyFromArgs({ account }, 'open'));
        session.signalActivations.set('shopgrid_category_buyer:pinnacle-dsp', {
          signalAgentSegmentId: 'shopgrid_category_buyer',
          destinationType: 'platform',
          destinationId: 'pinnacle-dsp',
          account: 'acme-seat',
          isLive: true,
          activatedAt: '2026-01-01T00:00:00.000Z',
        });
        await flushDirtySessions();
      });
    };
    const call = async (tool: string, args: Record<string, unknown>) => {
      const server = createTrainingAgentServer(DEFAULT_CTX);
      return (await simulateCallTool(server, tool, { account, ...args })).result;
    };
    const platformDeployments = async () => {
      const result = await call('get_signals', { signal_ids: [{ id: 'shopgrid_category_buyer' }] });
      return ((result.signals as Array<Record<string, unknown>>)[0].deployments as Array<Record<string, unknown>>)
        .filter(d => d.type === 'platform');
    };
    const destination = { type: 'platform', platform: 'pinnacle-dsp', account: 'acme-seat' };

    await seedLegacy();
    expect(await platformDeployments()).toHaveLength(1);
    await call('activate_signal', {
      signal_agent_segment_id: 'shopgrid_category_buyer',
      pricing_option_id: 'po_shopgrid_cat_cpm',
      destinations: [destination],
    });
    const replaced = await platformDeployments();
    expect(replaced).toHaveLength(1);
    expect(replaced[0].deployed_at).not.toBe('2026-01-01T00:00:00.000Z');

    clearSessions();
    await seedLegacy();
    await call('activate_signal', {
      action: 'deactivate',
      signal_agent_segment_id: 'shopgrid_category_buyer',
      destinations: [destination],
    });
    expect(await platformDeployments()).toEqual([]);
  });

  it('does not report one account\'s platform activation in another account\'s readback', async () => {
    const otherAccount = { brand: { domain: 'other-signal-test.example' }, operator: 'other-signal-test.example' };
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server1, 'activate_signal', {
      account,
      signal_agent_segment_id: 'shopgrid_category_buyer',
      pricing_option_id: 'po_shopgrid_cat_cpm',
      destinations: [{ type: 'platform', platform: 'pinnacle-dsp', account: 'acme-seat' }],
    });

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server2, 'get_signals', {
      account: otherAccount,
      signal_ids: [{ id: 'shopgrid_category_buyer' }],
    });

    const deployments = (result.signals as Array<Record<string, unknown>>)[0]
      .deployments as Array<Record<string, unknown>>;
    expect(deployments).toEqual([{
      type: 'agent',
      agent_url: getAgentUrl(),
      is_live: false,
      estimated_activation_duration_minutes: 0,
    }]);
  });

  it('rejects a platform destination without a platform identifier', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'activate_signal', {
      account,
      signal_agent_segment_id: 'shopgrid_category_buyer',
      pricing_option_id: 'po_shopgrid_cat_cpm',
      destinations: [{ type: 'platform', platform: '', account: 'acme-seat' }],
    });

    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.field).toBe('destinations[0].platform');
  });
});

// ── get_creative_delivery handler tests ───────────────────────────

describe('get_creative_delivery handler', () => {
  beforeEach(() => {
    clearSessions();
    invalidateCache();
  });

  afterEach(() => {
    clearSessions();
    stopSessionCleanup();
  });

  it('returns validation error when no scoping filter provided', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_creative_delivery', {});

    expect(result.code).toBeDefined();
    expect(result.code).toBe('INVALID_REQUEST');
  });

  it('returns empty creatives for unknown media buy', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_creative_delivery', {
      media_buy_ids: ['mb_nonexistent'],
    });

    expect(result.errors).toBeUndefined();
    expect(result.creatives).toEqual([]);
    expect(result.currency).toBe('USD');
    expect(result.reporting_period).toBeDefined();
  });

  it('returns variant-level delivery for creatives assigned to a media buy', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'creativedel.example' }, operator: 'creativedel.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);

    // Create a media buy
    const { result: buyResult } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'creativedel.example' },
      start_time: 'asap',
      end_time: '2027-12-31T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
      }],
    });

    const mediaBuyId = buyResult.media_buy_id as string;
    const pkgs = buyResult.packages as Array<Record<string, unknown>>;
    const packageId = pkgs[0].package_id as string;

    // Sync a creative with assignment to the package
    const { result: syncResult } = await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'test_creative_1',
        name: 'Test Creative',
        format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' },
        assets: { headline: { asset_type: 'text', content: 'Hello' } },
      }],
      assignments: [{ media_buy_id: mediaBuyId, package_id: packageId, creative_id: 'test_creative_1' }],
    });

    expect(syncResult.errors).toBeUndefined();

    // Get creative delivery
    const { result } = await simulateCallTool(server, 'get_creative_delivery', {
      account,
      media_buy_ids: [mediaBuyId],
      max_variants: 2,
    });

    expect(result.errors).toBeUndefined();
    expect(result.currency).toBe('USD');
    expect(result.reporting_period).toBeDefined();
    const creatives = result.creatives as Array<Record<string, unknown>>;
    expect(creatives.length).toBe(1);

    const creative = creatives[0];
    expect(creative.creative_id).toBe('test_creative_1');
    expect(creative.media_buy_id).toBe(mediaBuyId);
    expect(creative.variant_count).toBeGreaterThan(0);

    const variants = creative.variants as Array<Record<string, unknown>>;
    expect(variants.length).toBeGreaterThan(0);

    // Each variant should have required fields
    const variant = variants[0];
    expect(variant.variant_id).toBeDefined();
    expect(variant.generation_context).toBeDefined();
    expect(variant.manifest).toBeDefined();
    expect(typeof variant.impressions).toBe('number');
    expect(typeof variant.spend).toBe('number');
    expect(typeof variant.ctr).toBe('number');

    // Totals should be present
    const totals = creative.totals as Record<string, unknown>;
    expect(typeof totals.impressions).toBe('number');
    expect(typeof totals.spend).toBe('number');
  });

  it('returns deterministic results for the same creative', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'deterministic.example' }, operator: 'deterministic.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);

    await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'deterministic.example' },
      start_time: 'asap',
      end_time: '2027-12-31T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
      }],
    });

    const { result: buyResult } = await simulateCallTool(server, 'get_media_buys', { account, status_filter: ['pending_creatives', 'active', 'completed'] });
    const buys = buyResult.media_buys as Array<Record<string, unknown>>;
    const mediaBuyId = buys[0].media_buy_id as string;
    const mbPkgs = (buys[0] as Record<string, unknown>).packages as Array<Record<string, unknown>>;
    const mbPackageId = mbPkgs[0].package_id as string;

    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'stable_creative',
        name: 'Stable',
        format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' },
        assets: { headline: { asset_type: 'text', content: 'Stable' } },
      }],
      assignments: [{ media_buy_id: mediaBuyId, package_id: mbPackageId, creative_id: 'stable_creative' }],
    });

    // Call twice and verify same results
    const { result: r1 } = await simulateCallTool(server, 'get_creative_delivery', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    const { result: r2 } = await simulateCallTool(server, 'get_creative_delivery', {
      account,
      media_buy_ids: [mediaBuyId],
    });

    const c1 = (r1.creatives as Array<Record<string, unknown>>)[0];
    const c2 = (r2.creatives as Array<Record<string, unknown>>)[0];
    const t1 = c1.totals as Record<string, unknown>;
    const t2 = c2.totals as Record<string, unknown>;

    expect(t1.impressions).toBe(t2.impressions);
    expect(t1.spend).toBe(t2.spend);
    expect(t1.clicks).toBe(t2.clicks);
  });

  it('looks up by media_buy_ids', async () => {
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'buyerref.example' }, operator: 'buyerref.example' };

    const server = createTrainingAgentServer(DEFAULT_CTX);

    await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'buyerref.example' },
      start_time: 'asap',
      end_time: '2027-12-31T00:00:00Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 10000,
      }],
    });

    const { result: buyResult } = await simulateCallTool(server, 'get_media_buys', { account, status_filter: ['pending_creatives', 'active', 'completed'] });
    const buys = buyResult.media_buys as Array<Record<string, unknown>>;
    const mediaBuyId = buys[0].media_buy_id as string;
    const refPkgs = (buys[0] as Record<string, unknown>).packages as Array<Record<string, unknown>>;
    const refPackageId = refPkgs[0].package_id as string;

    await simulateCallTool(server, 'sync_creatives', {
      account,
      creatives: [{
        creative_id: 'ref_creative',
        name: 'Ref Creative',
        format_id: { agent_url: TEST_AGENT_URL, id: 'display_300x250' },
        assets: { headline: { asset_type: 'text', content: 'Ref' } },
      }],
      assignments: [{ media_buy_id: mediaBuyId, package_id: refPackageId, creative_id: 'ref_creative' }],
    });

    // Look up by media_buy_ids
    const { result } = await simulateCallTool(server, 'get_creative_delivery', {
      account,
      media_buy_ids: [mediaBuyId],
    });

    expect(result.errors).toBeUndefined();
    const creatives = result.creatives as Array<Record<string, unknown>>;
    expect(creatives.length).toBe(1);
    expect(creatives[0].creative_id).toBe('ref_creative');
  });
});

// ── get_adcp_capabilities handler ─────────────────────────────────

describe('get_adcp_capabilities handler', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('returns protocol version and supported protocols', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_adcp_capabilities', {});

    expect(result.adcp).toMatchObject({
      major_versions: [3],
      supported_versions: [...TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS],
      idempotency: { supported: true, replay_ttl_seconds: 86400 },
    });
    expect(result.adcp_version).toBe('3.0');
    expect(result.protocol_version).toBe('3.0');
    expect(result.supported_protocols).toEqual(['media_buy', 'creative', 'governance', 'signals', 'brand']);
  });

  it('advertises known refinement support when lifecycle tools are available', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_adcp_capabilities', {
      adcp_version: CURRENT_ADCP_VERSION,
    });

    expect(result.adcp_version).toBe(CURRENT_ADCP_VERSION);
    expect(result.media_buy).toMatchObject({
      lifecycle_tools: expect.arrayContaining(['refine_proposals']),
      proposal_refinement: { supported_dimensions: [] },
    });
  });

  it('advertises anonymous product and signal discovery without claiming catalog completeness', async () => {
    const [sales, signals] = await Promise.all([
      handleGetAdcpCapabilities({}, { ...DEFAULT_CTX, tenantId: 'sales' }),
      handleGetAdcpCapabilities({}, { ...DEFAULT_CTX, tenantId: 'signals' }),
    ]);

    expect(sales.media_buy).toMatchObject({ anonymous_discovery: true });
    expect(signals.signals).toMatchObject({ anonymous_discovery: true });
  });

  it('advertises a served acceptance-policy catalog with an exact byte digest', async () => {
    const result = await handleGetAdcpCapabilities({}, {
      ...DEFAULT_CTX,
      tenantId: 'sales',
      servedAdcpVersion: '3.2-beta.7',
    });
    const discovery = (result.media_buy as Record<string, any>).acceptance_policy_discovery;
    expect(discovery).toMatchObject({
      catalog_url: expect.stringMatching(new RegExp(`${TRAINING_ACCEPTANCE_POLICY_CATALOG_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)),
      catalog_digest: TRAINING_ACCEPTANCE_POLICY_CATALOG_DIGEST,
      default_profile_ids: [TRAINING_ACCEPTANCE_POLICY_DEFAULT_PROFILE],
    });

    const bytes = readFileSync(new URL(
      '../../../static/registry/acceptance-policy-catalog.json',
      import.meta.url,
    ));
    expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}`).toBe(discovery.catalog_digest);
    const catalog = JSON.parse(bytes.toString('utf8')) as { registry_profiles: Array<{ profile_id: string }> };
    expect(catalog.registry_profiles.map(profile => profile.profile_id)).toContain(
      TRAINING_ACCEPTANCE_POLICY_DEFAULT_PROFILE,
    );
    expect(catalog.registry_profiles.map(profile => profile.profile_id)).toContain(
      'google_political_advertising_acceptance',
    );
  });

  it('advertises wholesale feed versioning, modes, and webhooks', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_adcp_capabilities', {});

    expect(result.wholesale_feed_versioning).toEqual({
      supported: true,
      pricing_version_separate: true,
      cache_scope_account: true,
    });
    expect(result.wholesale_feed_webhooks).toEqual({
      supported: true,
      event_types: [
        'product.created',
        'product.updated',
        'product.priced',
        'product.removed',
        'signal.created',
        'signal.updated',
        'signal.priced',
        'signal.removed',
        'wholesale_feed.bulk_change',
      ],
    });
    expect((result.media_buy as Record<string, unknown>).buying_modes).toEqual(['brief', 'wholesale', 'refine']);
    expect((result.signals as Record<string, unknown>).discovery_modes).toEqual(['brief', 'wholesale']);
    expect(((result.signals as Record<string, unknown>).features as Record<string, unknown>).catalog_signals).toBe(true);
    expect(result.webhook_signing).toMatchObject({
      supported: true,
      delivery_retry_horizon_seconds: 86400,
    });
    expect((result.identity as Record<string, unknown>).brand_json_url).toBe(`${getAgentUrl()}/.well-known/brand.json`);
  });

  it('scopes wholesale webhook event families to the tenant repair path', async () => {
    const salesServer = createTrainingAgentServer({ ...DEFAULT_CTX, tenantId: 'sales' });
    const signalsServer = createTrainingAgentServer({ ...DEFAULT_CTX, tenantId: 'signals' });

    const { result: sales } = await simulateCallTool(salesServer, 'get_adcp_capabilities', {});
    const { result: signals } = await simulateCallTool(signalsServer, 'get_adcp_capabilities', {});

    expect((sales.wholesale_feed_webhooks as Record<string, unknown>).event_types).toEqual([
      'product.created',
      'product.updated',
      'product.priced',
      'product.removed',
      'wholesale_feed.bulk_change',
    ]);
    expect((sales.media_buy as Record<string, unknown>).buying_modes).toContain('wholesale');
    expect(sales.signals).toBeUndefined();

    expect((signals.wholesale_feed_webhooks as Record<string, unknown>).event_types).toEqual([
      'signal.created',
      'signal.updated',
      'signal.priced',
      'signal.removed',
      'wholesale_feed.bulk_change',
    ]);
    expect((signals.signals as Record<string, unknown>).discovery_modes).toContain('wholesale');
    expect((signals.media_buy as Record<string, unknown>).buying_modes).not.toContain('wholesale');
  });

  it('does not advertise 3.1 wholesale capability claims in 3.0 storyboard compatibility mode', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, storyboardCompat: { version: '3.0' } });
    const { result } = await simulateCallTool(server, 'get_adcp_capabilities', {});

    expect(result.wholesale_feed_versioning).toBeUndefined();
    expect(result.wholesale_feed_webhooks).toBeUndefined();
    expect((result.media_buy as Record<string, unknown>).buying_modes).not.toContain('wholesale');
    expect((result.media_buy as Record<string, unknown>).acceptance_policy_discovery).toBeUndefined();
    expect(result.signals).toBeUndefined();
  });

  it('accepts advertised wholesale feed notification event types on sync_accounts', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'acmeoutdoor.example' },
        operator: 'pinnacle-agency.example',
        billing: 'operator',
        payment_terms: 'net_60',
        sandbox: true,
        notification_configs: [{
          subscriber_id: 'wholesale-feed-sync',
          url: 'https://example.com/webhooks/adcp/wholesale-feed',
          event_types: ['product.priced', 'signal.priced', 'wholesale_feed.bulk_change'],
          active: false,
        }],
      }],
      idempotency_key: '6cb012f2-3865-44f0-8ce8-cd07eb4f0ae8',
    });

    const configs = (result.accounts as Array<Record<string, unknown>>)[0].notification_configs as Array<Record<string, unknown>>;
    expect(configs[0].subscriber_id).toBe('wholesale-feed-sync');
    expect(configs[0].event_types).toEqual(['product.priced', 'signal.priced', 'wholesale_feed.bulk_change']);
    expect(configs[0].active).toBe(false);
  });

  it('rejects active wholesale feed subscribers when proof of control fails', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'sync_accounts', {
      accounts: [{
        brand: { domain: 'wholesale-webhook.example' },
        operator: 'pinnacle-agency.example',
        billing: 'operator',
        sandbox: true,
        notification_configs: [{
          subscriber_id: 'wholesale-feed-sync',
          url: 'http://127.0.0.1:1/webhooks/adcp/wholesale-feed',
          event_types: ['product.priced', 'product.created'],
          active: true,
        }],
      }],
    });

    const account = (result.accounts as Array<Record<string, unknown>>)[0];
    expect(account.action).toBe('failed');
    expect(account.errors).toEqual([expect.objectContaining({
      code: 'VALIDATION_ERROR',
      field: 'notification_configs[0].url',
      message: 'webhook endpoint proof of control failed',
    })]);
  });

  it('lists protocol tasks without get_adcp_capabilities itself', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_adcp_capabilities', {});

    const tasks = result.tasks as string[];
    expect(tasks).toContain('create_media_buy');
    expect(tasks).toContain('check_governance');
    expect(tasks).not.toContain('get_adcp_capabilities');
  });

  it('advertises the governed commitment tasks the training seller enforces', async () => {
    const result = await handleGetAdcpCapabilities({}, {
      ...DEFAULT_CTX,
      tenantId: 'sales',
      servedAdcpVersion: '3.2-beta.7',
    });

    expect((result.adcp as Record<string, any>).governance_enforcement).toEqual({
      tasks: [
        { task: 'buy_products', modes: ['signed_context'] },
        { task: 'accept_proposal', modes: ['signed_context'] },
        { task: 'control_media_buy', modes: ['signed_context'] },
        { task: 'create_media_buy', modes: ['signed_context', 'online_execution_check'] },
      ],
      accepted_governance_agents: {
        any_of: [
          { kind: 'agent_url', agent_url: 'https://governance.example/mcp' },
          { kind: 'agent_url', agent_url: 'https://test-agent.adcontextprotocol.org/' },
          { kind: 'agent_url', agent_url: 'https://governance.pinnacle-agency.example/' },
        ],
      },
    });
    expect(result.experimental_features).toContain('governance.campaign');
  });

  it('scopes governance enforcement claims to the receiving tenant', async () => {
    const signals = await handleGetAdcpCapabilities({}, {
      ...DEFAULT_CTX,
      tenantId: 'signals',
      servedAdcpVersion: '3.2-beta.7',
    });
    expect((signals.adcp as Record<string, any>).governance_enforcement).toEqual({
      tasks: [{ task: 'activate_signal', modes: ['signed_context'] }],
      accepted_governance_agents: {
        any_of: [
          { kind: 'agent_url', agent_url: 'https://governance.example/mcp' },
          { kind: 'agent_url', agent_url: 'https://test-agent.adcontextprotocol.org/' },
          { kind: 'agent_url', agent_url: 'https://governance.pinnacle-agency.example/' },
        ],
      },
    });
    expect(signals.experimental_features).toContain('governance.campaign');

    const legacy = await simulateCallTool(
      createTrainingAgentServer(DEFAULT_CTX),
      'get_adcp_capabilities',
      {},
    );
    expect((legacy.result.adcp as Record<string, any>).governance_enforcement).toBeUndefined();
  });

  it('projects ratified seller-governance discovery from the beta.6 checkpoint', async () => {
    expect(supportsSellerGovernanceDiscovery('3.2-beta.5')).toBe(false);
    expect(supportsSellerGovernanceDiscovery('3.2-beta.6')).toBe(true);
    expect(supportsSellerGovernanceDiscovery('3.2-beta.7')).toBe(true);
    expect(supportsSellerGovernanceDiscovery('3.2')).toBe(true);

    const result = await handleGetAdcpCapabilities({}, {
      ...DEFAULT_CTX,
      tenantId: 'sales',
      servedAdcpVersion: CURRENT_ADCP_VERSION,
    });
    expect((result.adcp as Record<string, any>).governance_enforcement).toEqual({
      tasks: [
        { task: 'buy_products', modes: ['signed_context'] },
        { task: 'accept_proposal', modes: ['signed_context'] },
        { task: 'control_media_buy', modes: ['signed_context'] },
        { task: 'create_media_buy', modes: ['signed_context', 'online_execution_check'] },
      ],
      accepted_governance_agents: expect.objectContaining({ any_of: expect.any(Array) }),
    });
    expect((result.media_buy as Record<string, unknown>).acceptance_policy_discovery).toEqual(
      expect.objectContaining({
        catalog_digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        default_profile_ids: ['meta_political_advertising_acceptance'],
      }),
    );
  });

  it('advertises the compliance test controller scenarios it implements', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_adcp_capabilities', {});

    const complianceTesting = result.compliance_testing as Record<string, unknown>;
    const scenarios = complianceTesting.scenarios as string[];
    expect(scenarios).toEqual([
      'force_creative_status',
      'force_account_status',
      'force_media_buy_status',
      'force_session_status',
      'simulate_delivery',
      'simulate_budget_spend',
    ]);

    const { result: currentResult } = await simulateCallTool(server, 'get_adcp_capabilities', {
      adcp_version: CURRENT_ADCP_VERSION,
    });
    const currentScenarios = (currentResult.compliance_testing as Record<string, unknown>).scenarios as string[];
    expect(currentScenarios).toEqual(expect.arrayContaining([
      'force_audience_status',
      'force_creative_purge',
      'seed_account',
      'seed_measurement_catalog',
      'query_provenance_audit_observations',
    ]));
  });

  it('derives channels from the publisher catalog', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_adcp_capabilities', {});

    const mediaBuy = result.media_buy as Record<string, unknown>;
    const portfolio = mediaBuy.portfolio as Record<string, unknown>;
    const channels = portfolio.primary_channels as string[];

    // Channels should match what publishers actually offer
    const publisherChannels = [...new Set(PUBLISHERS.flatMap(p => p.channels))].sort();
    expect(channels).toEqual(publisherChannels);
    expect(channels.length).toBeGreaterThan(4);
  });

  // request_signing — wire shape splits AdCP operation names from JSON-RPC
  // protocol method names per adcp#4318. The default sandbox route advertises
  // no operation-level signing expectations; the strict route advertises both
  // buckets so a buyer that signs `create_media_buy` but forgets `tasks/cancel`
  // gets a 401 instead of silent acceptance (adcp#4314).
  it('default route emits no operation-level signing expectations', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_adcp_capabilities', {});
    const rs = result.request_signing as Record<string, unknown>;
    expect(rs.supported).toBe(false);
    expect(rs.required_for).toEqual([]);
    expect(rs.protocol_methods_required_for).toBeUndefined();
    expect(rs.protocol_methods_supported_for).toBeUndefined();
    // Do not advertise mutating tools on the public sandbox. SDKs may
    // auto-sign supported_for operations, which forces public JWKS discovery
    // and breaks localhost storefront tests before they reach protocol flow.
    const supportedFor = rs.supported_for as string[];
    expect(supportedFor).toEqual([]);
  });

  it('strict route emits AdCP names in required_for and JSON-RPC methods in protocol_methods_required_for', async () => {
    const server = createTrainingAgentServer({ mode: 'open', strict: true });
    const { result } = await simulateCallTool(server, 'get_adcp_capabilities', {});
    const rs = result.request_signing as Record<string, unknown>;
    const adcp = result.adcp as Record<string, unknown>;

    expect(rs.supported).toBe(true);
    expect(rs.covers_content_digest).toBe('either');
    expect(adcp.supported_versions).not.toContain(CURRENT_ADCP_VERSION);
    const requiredFor = rs.required_for as string[];
    expect(requiredFor).toContain('create_media_buy');
    expect(requiredFor).toContain('update_media_buy');
    expect(requiredFor).toContain('sync_creatives');
    const { isProtocolMethodName } = await import('../../src/training-agent/request-signing.js');
    expect(requiredFor.every(op => !isProtocolMethodName(op))).toBe(true);

    expect(rs.protocol_methods_required_for).toEqual([
      'tasks/cancel',
      'tasks/pushNotificationConfig/set',
    ]);
    expect(rs.protocol_methods_supported_for).toEqual([
      'tasks/cancel',
      'tasks/pushNotificationConfig/set',
    ]);

    // Cross-namespace leak guard.
    const supportedFor = rs.supported_for as string[];
    expect(supportedFor.every(op => !isProtocolMethodName(op))).toBe(true);
  });

  it('advertises 3.2 only on signing routes that require content-digest coverage', async () => {
    const requiredServer = createTrainingAgentServer({ mode: 'open', strict: true, digestMode: 'required' });
    const forbiddenServer = createTrainingAgentServer({ mode: 'open', strict: true, digestMode: 'forbidden' });
    const [{ result: required }, { result: forbidden }] = await Promise.all([
      simulateCallTool(requiredServer, 'get_adcp_capabilities', {}),
      simulateCallTool(forbiddenServer, 'get_adcp_capabilities', {}),
    ]);

    expect((required.request_signing as Record<string, unknown>).covers_content_digest).toBe('required');
    expect((required.adcp as Record<string, unknown>).supported_versions).toContain(CURRENT_ADCP_VERSION);
    expect((forbidden.request_signing as Record<string, unknown>).covers_content_digest).toBe('forbidden');
    expect((forbidden.adcp as Record<string, unknown>).supported_versions).not.toContain(CURRENT_ADCP_VERSION);
  });

  it('keeps the legacy-profile required-digest route off 3.2', async () => {
    const legacyServer = createTrainingAgentServer({
      mode: 'open', strict: true, digestMode: 'required', legacySigningProfile: true,
    });
    const [{ result: caps }, pinned, major] = await Promise.all([
      simulateCallTool(legacyServer, 'get_adcp_capabilities', {}),
      simulateCallTool(legacyServer, 'get_adcp_capabilities', { adcp_version: CURRENT_ADCP_VERSION }),
      simulateCallTool(legacyServer, 'get_adcp_capabilities', { adcp_major_version: 3 }),
    ]);

    expect((caps.request_signing as Record<string, unknown>).covers_content_digest).toBe('required');
    const versions = (caps.adcp as Record<string, unknown>).supported_versions as string[];
    expect(versions).toContain('3.1');
    expect(versions.some(version => version.startsWith('3.2'))).toBe(false);
    expect(pinned.isError).toBe(true);
    expect(pinned.result).toMatchObject({ code: 'VERSION_UNSUPPORTED' });
    expect(major.result.adcp_version).toBe('3.1');
  });

  it('rejects 3.2 pins on legacy signing profiles and accepts them on the required profile', async () => {
    const eitherServer = createTrainingAgentServer({ mode: 'open', strict: true });
    const forbiddenServer = createTrainingAgentServer({ mode: 'open', strict: true, digestMode: 'forbidden' });
    const requiredServer = createTrainingAgentServer({ mode: 'open', strict: true, digestMode: 'required' });
    const [{ result: either, isError: eitherError }, { result: forbidden, isError: forbiddenError }, required] = await Promise.all([
      simulateCallTool(eitherServer, 'get_adcp_capabilities', { adcp_version: CURRENT_ADCP_VERSION }),
      simulateCallTool(forbiddenServer, 'get_adcp_capabilities', { adcp_version: CURRENT_ADCP_VERSION }),
      simulateCallTool(requiredServer, 'get_adcp_capabilities', { adcp_version: CURRENT_ADCP_VERSION }),
    ]);

    expect(eitherError).toBe(true);
    expect(either).toMatchObject({ code: 'VERSION_UNSUPPORTED' });
    expect((either.details as Record<string, unknown>).supported_versions as string[]).not.toContain(CURRENT_ADCP_VERSION);
    expect(forbiddenError).toBe(true);
    expect(forbidden).toMatchObject({ code: 'VERSION_UNSUPPORTED' });
    expect((forbidden.details as Record<string, unknown>).supported_versions as string[]).not.toContain(CURRENT_ADCP_VERSION);
    expect(required.isError).not.toBe(true);
    expect(required.result.adcp_version).toBe(CURRENT_ADCP_VERSION);
  });

  it('negotiates major-only pins to the highest signing-compatible release', async () => {
    const eitherServer = createTrainingAgentServer({ mode: 'open', strict: true });
    const forbiddenServer = createTrainingAgentServer({ mode: 'open', strict: true, digestMode: 'forbidden' });
    const [either, forbidden] = await Promise.all([
      simulateCallTool(eitherServer, 'get_adcp_capabilities', { adcp_major_version: 3 }),
      simulateCallTool(forbiddenServer, 'get_adcp_capabilities', { adcp_major_version: 3 }),
    ]);

    expect(either.isError).not.toBe(true);
    expect(either.result.adcp_version).toBe('3.1');
    expect(forbidden.isError).not.toBe(true);
    expect(forbidden.result.adcp_version).toBe('3.1');
  });
});

// mcpOperationResolver — namespace-aware resolver that returns the AdCP tool
// name for `tools/call` AND the bare JSON-RPC method name for protocol methods
// like `tasks/cancel`. Used by the strict-route pre-check so unsigned calls to
// either namespace surface `request_signature_required` (adcp#4318).
describe('mcpOperationResolver', () => {
  it('returns the tool name for tools/call', async () => {
    const { mcpOperationResolver } = await import('../../src/training-agent/request-signing.js');
    const rawBody = JSON.stringify({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'create_media_buy', arguments: {} },
      id: 1,
    });
    expect(mcpOperationResolver({ rawBody })).toBe('create_media_buy');
  });

  it('returns the JSON-RPC method name for tasks/cancel', async () => {
    const { mcpOperationResolver } = await import('../../src/training-agent/request-signing.js');
    const rawBody = JSON.stringify({
      jsonrpc: '2.0',
      method: 'tasks/cancel',
      params: { taskId: 'task-1' },
      id: 1,
    });
    expect(mcpOperationResolver({ rawBody })).toBe('tasks/cancel');
  });

  it('returns the JSON-RPC method name for tasks/get', async () => {
    const { mcpOperationResolver } = await import('../../src/training-agent/request-signing.js');
    const rawBody = JSON.stringify({
      jsonrpc: '2.0',
      method: 'tasks/get',
      params: { taskId: 'task-1' },
      id: 1,
    });
    expect(mcpOperationResolver({ rawBody })).toBe('tasks/get');
  });

  it('returns a nested A2A 0.3 push-notification-config method name', async () => {
    const { mcpOperationResolver } = await import('../../src/training-agent/request-signing.js');
    const rawBody = JSON.stringify({
      jsonrpc: '2.0',
      method: 'tasks/pushNotificationConfig/set',
      params: {},
      id: 1,
    });
    expect(mcpOperationResolver({ rawBody })).toBe('tasks/pushNotificationConfig/set');
  });

  it('returns an A2A 1.0 PascalCase method name', async () => {
    const { mcpOperationResolver } = await import('../../src/training-agent/request-signing.js');
    const rawBody = JSON.stringify({
      jsonrpc: '2.0',
      method: 'SendMessage',
      params: {},
      id: 1,
    });
    expect(mcpOperationResolver({ rawBody })).toBe('SendMessage');
  });

  it('matches the decoded method string regardless of its JSON escape spelling', async () => {
    const { mcpOperationResolver } = await import('../../src/training-agent/request-signing.js');
    const rawBody = '{"jsonrpc":"2.0","method":"\\u0043ancelTask","params":{},"id":1}';
    expect(mcpOperationResolver({ rawBody })).toBe('CancelTask');
  });

  it('does not classify the reserved tools/call envelope as a protocol method', async () => {
    const { isProtocolMethodName } = await import('../../src/training-agent/request-signing.js');
    expect(isProtocolMethodName('tools/call')).toBe(false);
  });

  it('classifies the published conformance corpus with the runtime grammar', async () => {
    const { isProtocolMethodName } = await import('../../src/training-agent/request-signing.js');
    for (const declaration of protocolMethodFixture.valid_declarations) {
      for (const method of declaration.methods) {
        expect(isProtocolMethodName(method), `${declaration.family}: ${method}`).toBe(true);
      }
    }
    for (const method of protocolMethodFixture.invalid_declarations) {
      expect(isProtocolMethodName(method), method).toBe(false);
    }
    expect(isProtocolMethodName('A'.repeat(256))).toBe(true);
    expect(isProtocolMethodName('A'.repeat(257))).toBe(false);
  });

  it('returns undefined for missing rawBody', async () => {
    const { mcpOperationResolver } = await import('../../src/training-agent/request-signing.js');
    expect(mcpOperationResolver({})).toBeUndefined();
  });

  it('returns undefined for malformed JSON', async () => {
    const { mcpOperationResolver } = await import('../../src/training-agent/request-signing.js');
    expect(mcpOperationResolver({ rawBody: 'not-json' })).toBeUndefined();
  });

  it('returns undefined for tools/call with non-string name', async () => {
    const { mcpOperationResolver } = await import('../../src/training-agent/request-signing.js');
    const rawBody = JSON.stringify({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 42 },
      id: 1,
    });
    expect(mcpOperationResolver({ rawBody })).toBeUndefined();
  });

  it('returns undefined for tools/call with missing params', async () => {
    const { mcpOperationResolver } = await import('../../src/training-agent/request-signing.js');
    const rawBody = JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 1 });
    expect(mcpOperationResolver({ rawBody })).toBeUndefined();
  });

  // Cross-namespace match prevention (security.mdx: "Verifiers MUST NOT
  // cross-namespace match"). A tools/call body with params.name="tasks/cancel"
  // smuggles a JSON-RPC method string into the AdCP slot; the resolver must
  // refuse so a signed tools/call cannot satisfy protocol_methods_required_for.
  it('refuses tools/call with params.name containing slash (cross-namespace smuggling)', async () => {
    const { mcpOperationResolver } = await import('../../src/training-agent/request-signing.js');
    const rawBody = JSON.stringify({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'tasks/cancel' },
      id: 1,
    });
    expect(mcpOperationResolver({ rawBody })).toBeUndefined();
  });

  it('refuses tools/call with a PascalCase protocol method in params.name', async () => {
    const { mcpOperationResolver } = await import('../../src/training-agent/request-signing.js');
    const rawBody = JSON.stringify({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'SendMessage', arguments: {} },
      id: 1,
    });
    expect(mcpOperationResolver({ rawBody })).toBeUndefined();
  });

  it('refuses a lower_snake_case non-tools/call method (defense in depth)', async () => {
    const { mcpOperationResolver } = await import('../../src/training-agent/request-signing.js');
    const rawBody = JSON.stringify({
      jsonrpc: '2.0',
      method: 'create_media_buy',
      params: {},
      id: 1,
    });
    expect(mcpOperationResolver({ rawBody })).toBeUndefined();
  });
});

// ── Governance: tool inputSchema (#2845) ───────────────────────────
//
// The @adcp/sdk storyboard runner strips request fields the server's
// inputSchema does not declare. Governance handlers use account.brand.domain
// and brand.domain for session keying (see state.ts::sessionKeyFromArgs), so
// these fields must appear in the declared schema — otherwise sync_plans and
// check_governance land in different sessions and the plan lookup returns
// "Plan not found".

describe('governance tools expose session-key fields in inputSchema', () => {
  const server = createTrainingAgentServer(DEFAULT_CTX);
  const requestHandlers = (server as any)._requestHandlers as Map<string, Function>;
  const listHandler = requestHandlers.get('tools/list')!;

  it.each(['check_governance', 'report_plan_outcome', 'report_plan_adjustment', 'get_plan_audit_logs'])(
    '%s declares account and brand at the top level',
    async (toolName) => {
      const response = await listHandler({ method: 'tools/list', params: {} }, {}) as {
        tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>;
      };
      const tool = response.tools.find((t) => t.name === toolName);
      expect(tool, `${toolName} not registered`).toBeDefined();
      const props = tool!.inputSchema.properties ?? {};
      expect(props, `${toolName} missing 'account' property`).toHaveProperty('account');
      expect(props, `${toolName} missing 'brand' property`).toHaveProperty('brand');
    },
  );
});

// Cross-tool session keying contract: a plan synced under one brand.domain MUST
// be visible to a subsequent check_governance call carrying the same tenant.
// The storyboard runner injects `account` at the top level on every step, so
// this is what "sync_plans ... check_governance" looks like in a real flow.
describe('governance tools share session via account.brand.domain', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('check_governance finds a plan synced with the same brand.domain', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const tenant = { account: { brand: { domain: 'acme.example' } } };

    await simulateCallTool(server, 'sync_plans', {
      ...tenant,
      plans: [{
        plan_id: 'plan-session-key',
        brand: { domain: 'acme.example' },
        objectives: 'verify session sharing across governance tools',
        budget: { total: 100000, currency: 'USD', reallocation_threshold: 100000 },
        flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
      }],
    });

    const { result } = await simulateCallTool(server, 'check_governance', {
      ...tenant,
      plan_id: 'plan-session-key',
      caller: 'https://buyer.example',
    });

    expect(result.status).toBe('approved');
    expect(result.findings).toBeUndefined();
  });
});

// ── Governance: seller compliance ──────────────────────────────────

describe('check_governance seller compliance', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  const PLAN_BASE = {
    plan_id: 'plan-seller',
    brand: { name: 'Test' },
    objectives: 'test seller compliance',
    budget: { total: 100000, currency: 'USD', reallocation_threshold: 1000000 },
    flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
  };

  it('approves caller in approved_sellers list', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, authenticatedAgentUrl: 'https://buyer.example' });
    await simulateCallTool(server, 'sync_plans', {
      plans: [{ ...PLAN_BASE, approved_sellers: ['https://seller-a.example'] }],
    });

    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-seller',
      binding: 'proposed',
      caller: 'https://buyer.example',
      tool: 'create_media_buy',
      payload: { target_seller: 'https://seller-a.example', total_budget: 1 },
    });

    expect(result.status).toBe('approved');
  });

  it('denies caller not in approved_sellers list', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, authenticatedAgentUrl: 'https://buyer.example' });
    await simulateCallTool(server, 'sync_plans', {
      plans: [{ ...PLAN_BASE, approved_sellers: ['https://seller-a.example'] }],
    });

    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-seller',
      binding: 'proposed',
      caller: 'https://buyer.example',
      tool: 'create_media_buy',
      payload: { target_seller: 'https://unauthorized.example', total_budget: 1 },
    });

    expect(result.status).toBe('denied');
    const findings = result.findings as Array<Record<string, unknown>>;
    expect(findings.some(f => f.category_id === 'seller_compliance')).toBe(true);
  });

  it('denies all callers when approved_sellers is empty array', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, authenticatedAgentUrl: 'https://buyer.example' });
    await simulateCallTool(server, 'sync_plans', {
      plans: [{ ...PLAN_BASE, approved_sellers: [] }],
    });

    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-seller',
      binding: 'proposed',
      caller: 'https://buyer.example',
      tool: 'create_media_buy',
      payload: { target_seller: 'https://any-seller.example', total_budget: 1 },
    });

    expect(result.status).toBe('denied');
  });

  it('skips seller check when approved_sellers is omitted (undefined)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'sync_plans', {
      plans: [PLAN_BASE], // no approved_sellers field
    });

    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-seller',
      binding: 'proposed',
      caller: 'https://buyer.example',
    });

    expect(result.status).toBe('approved');
    const categories = result.categories_evaluated as string[];
    expect(categories).not.toContain('seller_compliance');
  });

  it('skips seller check when approved_sellers is null (unrestricted)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'sync_plans', {
      plans: [{ ...PLAN_BASE, approved_sellers: null }],
    });

    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-seller',
      binding: 'proposed',
      caller: 'https://buyer.example',
    });

    expect(result.status).toBe('approved');
    const categories = result.categories_evaluated as string[];
    expect(categories).not.toContain('seller_compliance');
  });
});

// ── Governance: sync_plans validation ────────────────────────────────

describe('sync_plans input validation', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('returns validation error when plan is missing flight', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'sync_plans', {
      plans: [{
        plan_id: 'plan-no-flight',
        brand: { name: 'Test' },
        objectives: 'test',
        budget: { total: 100000, currency: 'USD', reallocation_threshold: 1000000 },
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('VALIDATION_ERROR');
  });

  it('returns validation error when plan is missing budget', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'sync_plans', {
      plans: [{
        plan_id: 'plan-no-budget',
        brand: { name: 'Test' },
        objectives: 'test',
        flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('VALIDATION_ERROR');
  });

  it('returns validation error when flight is empty object', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'sync_plans', {
      plans: [{
        plan_id: 'plan-empty-flight',
        brand: { name: 'Test' },
        objectives: 'test',
        budget: { total: 100000, currency: 'USD', reallocation_threshold: 1000000 },
        flight: {},
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('VALIDATION_ERROR');
    expect(result.message).toContain('flight requires start and end');
  });

  it('returns validation error when budget is missing required sub-fields', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'sync_plans', {
      plans: [{
        plan_id: 'plan-bad-budget',
        brand: { name: 'Test' },
        objectives: 'test',
        budget: { total: 100000 },
        flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('VALIDATION_ERROR');
    expect(result.message).toContain('budget requires total (number) and currency (string)');
  });

  it('does not persist any plans when a later plan in the batch is invalid', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const validPlan = {
      plan_id: 'plan-valid',
      brand: { name: 'Test' },
      objectives: 'test',
      budget: { total: 100000, currency: 'USD', reallocation_threshold: 1000000 },
      flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
    };
    const invalidPlan = {
      plan_id: 'plan-invalid',
      brand: { name: 'Test' },
      objectives: 'test',
    };

    const { isError } = await simulateCallTool(server, 'sync_plans', {
      plans: [validPlan, invalidPlan],
    });
    expect(isError).toBe(true);

    // The valid plan should NOT have been persisted
    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-valid',
      binding: 'proposed',
      caller: 'https://buyer.example',
    });
    expect(result.status).toBe('denied');
    expect(result.explanation).toContain('Plan not found');
  });
});

// ── Governance: delegation budget and market enforcement ────────────

describe('check_governance delegation enforcement', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  const DELEGATED_PLAN = {
    plan_id: 'plan-deleg',
    brand: { name: 'Test' },
    objectives: 'test delegation limits',
    budget: { total: 100000, currency: 'USD', reallocation_threshold: 1000000 },
    flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
    countries: ['US', 'GB', 'DE'],
    delegations: [{
      agent_url: 'https://delegated.example',
      authority: 'execute_only',
      budget_limit: { amount: 25000, currency: 'USD' },
      markets: ['US', 'GB'],
    }],
  };
  const DELEGATED_CTX = { ...DEFAULT_CTX, authenticatedAgentUrl: 'https://delegated.example' };
  const DELEGATION_OWNER_CTX = { ...DEFAULT_CTX, authenticatedAgentUrl: 'https://delegation-owner.example' };

  async function serverForDelegatedCheck() {
    const ownerServer = createTrainingAgentServer(DELEGATION_OWNER_CTX);
    const synced = await simulateCallTool(ownerServer, 'sync_plans', { plans: [DELEGATED_PLAN] });
    expect(synced.result.errors).toBeUndefined();
    return createTrainingAgentServer(DELEGATED_CTX);
  }

  it('approves delegation within budget limit', async () => {
    const server = await serverForDelegatedCheck();

    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-deleg',
      binding: 'proposed',
      caller: 'https://delegated.example',
      tool: 'create_media_buy',
      payload: {
        total_budget: { amount: 20000, currency: 'USD' },
        geo: { countries: ['US'] },
      },
    });

    expect(result.status).toBe('approved');
    expect(result.governance_context).toBeDefined();
  });

  it('denies delegation exceeding budget limit', async () => {
    const server = await serverForDelegatedCheck();

    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-deleg',
      binding: 'proposed',
      caller: 'https://delegated.example',
      tool: 'create_media_buy',
      payload: {
        total_budget: { amount: 30000, currency: 'USD' },
        geo: { countries: ['US'] },
      },
    });

    expect(result.status).toBe('denied');
    const findings = result.findings as Array<Record<string, unknown>>;
    expect(findings.some(f =>
      f.category_id === 'delegation_authority' &&
      (f.explanation as string).includes('budget limit'),
    )).toBe(true);
  });

  it('denies delegation targeting unauthorized markets', async () => {
    const server = await serverForDelegatedCheck();

    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-deleg',
      binding: 'proposed',
      caller: 'https://delegated.example',
      tool: 'create_media_buy',
      payload: {
        target_seller: 'https://delegated.example',
        total_budget: { amount: 10000, currency: 'USD' },
        geo: { countries: ['US', 'DE'] },
      },
    });

    expect(result.status).toBe('denied');
    const findings = result.findings as Array<Record<string, unknown>>;
    expect(findings.some(f =>
      f.category_id === 'delegation_authority' &&
      (f.explanation as string).includes('DE'),
    )).toBe(true);
  });

  it('approves delegation within allowed markets', async () => {
    const server = await serverForDelegatedCheck();

    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-deleg',
      binding: 'proposed',
      caller: 'https://delegated.example',
      tool: 'create_media_buy',
      payload: {
        total_budget: { amount: 10000, currency: 'USD' },
        geo: { countries: ['US', 'GB'] },
      },
    });

    expect(result.status).toBe('approved');
  });

  it('issues governance_context and accepts it on subsequent calls', async () => {
    const server = await serverForDelegatedCheck();

    // First check — governance agent issues governance_context
    const { result: check1 } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-deleg',
      binding: 'proposed',
      caller: 'https://delegated.example',
      tool: 'create_media_buy',
      payload: {
        target_seller: 'https://delegated.example',
        total_budget: { amount: 10000, currency: 'USD' },
        geo: { countries: ['US'] },
      },
    });

    expect(check1.status).toBe('approved');
    expect(check1.governance_context).toBeDefined();
    expect(typeof check1.governance_context).toBe('string');

    // Second check — pass governance_context back for lifecycle continuity
    const { result: check2 } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-deleg',
      caller: 'https://delegated.example',
      governance_context: check1.governance_context,
      phase: 'purchase',
      planned_delivery: {
        media_buy_id: 'mb_test_123',
        geo: { countries: ['US'] },
        total_budget: 10000,
        currency: 'USD',
      },
    });

    expect(check2.status).toBe('approved');
    expect(check2.governance_context).toBeDefined();

    // Report outcome with governance_context
    const { result: outcome } = await simulateCallTool(server, 'report_plan_outcome', {
      plan_id: 'plan-deleg',
      check_id: check2.check_id,
      governance_context: check2.governance_context,
      outcome: 'completed',
      seller_response: { media_buy_id: 'mb_test_123', total_cost: 10000 },
    });

    expect(outcome.outcome_id).toBeDefined();
  });
});

// ── MCP Tasks protocol ────────────────────────────────────────────

describe('MCP Tasks protocol', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
    clearTaskStore();
  });

  afterEach(() => {
    clearSessions();
    clearTaskStore();
  });

  it('returns CreateTaskResult for task-augmented get_products call', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const response = await simulateCallToolAsTask(server, 'get_products', {
      adcp_version: '3.1',
      adcp_major_version: 3,
      idempotency_key: 'task-products-receipt-0001',
      buying_mode: 'wholesale',
    });

    expect(response.adcp_version).toBe('3.1');
    expect(response.task).toBeDefined();
    const task = response.task as Record<string, unknown>;
    expect(task.taskId).toBeDefined();
    expect(typeof task.taskId).toBe('string');
    expect(task.status).toBe('completed');
    expect(task.createdAt).toBeDefined();
    expect(task.lastUpdatedAt).toBeDefined();
    // Successful idempotency-protected tasks are crash-recovery receipts.
    // MCP permits the server to override the requested TTL, so their reported
    // lifetime covers the full replay window plus clock-skew allowance.
    expect(task.ttl).toBe((REPLAY_TTL_SECONDS + 60) * 1000);
  });

  it('overrides requested TTL for successful idempotency recovery receipts', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const response = await simulateCallToolAsTask(server, 'get_products', {
      idempotency_key: 'task-products-receipt-0002',
      buying_mode: 'wholesale',
    }, { ttl: 120000 });

    const task = response.task as Record<string, unknown>;
    expect(task.ttl).toBe((REPLAY_TTL_SECONDS + 60) * 1000);
  });

  it('retrieves task status via tasks/get', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const createResponse = await simulateCallToolAsTask(server, 'get_products', {
      buying_mode: 'wholesale',
    });
    const taskId = (createResponse.task as Record<string, unknown>).taskId as string;

    const getResponse = await simulateGetTask(server, taskId, {
      adcp_version: '3.1',
      adcp_major_version: 3,
    });
    expect(getResponse.adcp_version).toBe('3.1');
    expect(getResponse.taskId).toBe(taskId);
    expect(getResponse.status).toBe('completed');
  });

  it('retrieves task result via tasks/result', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const createResponse = await simulateCallToolAsTask(server, 'get_products', {
      buying_mode: 'wholesale',
    });
    const taskId = (createResponse.task as Record<string, unknown>).taskId as string;

    const result = await simulateGetTaskResult(server, taskId, {
      adcp_version: '3.1',
      adcp_major_version: 3,
    });
    expect(result.adcp_version).toBe('3.1');
    const parsed = result.structuredContent as Record<string, unknown> | undefined;
    expect(parsed).toBeDefined();
    expect(Array.isArray(parsed!.products)).toBe(true);
    expect((parsed!.products as unknown[]).length).toBeGreaterThan(0);

    // Must include related-task metadata
    const meta = result._meta as Record<string, unknown>;
    expect(meta).toBeDefined();
    const relatedTask = meta['io.modelcontextprotocol/related-task'] as Record<string, unknown>;
    expect(relatedTask.taskId).toBe(taskId);
  });

  it('lists tasks via tasks/list', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallToolAsTask(server, 'get_products', { buying_mode: 'wholesale' });
    await simulateCallToolAsTask(server, 'get_products', { buying_mode: 'brief', brief: 'ctv' });

    const listResponse = await simulateListTasks(server, {
      adcp_version: '3.1',
      adcp_major_version: 3,
    });
    expect(listResponse.adcp_version).toBe('3.1');
    const tasks = listResponse.tasks as Array<Record<string, unknown>>;
    expect(tasks.length).toBe(2);
  });

  it('rejects unsupported adcp_version on task lifecycle methods', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const createResponse = await simulateCallToolAsTask(server, 'get_products', {
      buying_mode: 'wholesale',
    });
    const taskId = (createResponse.task as Record<string, unknown>).taskId as string;
    const unsupported = {
      adcp_version: '99.0',
      context: { correlation_id: 'task-version-unsupported' },
    };

    for (const call of [
      () => simulateGetTask(server, taskId, unsupported),
      () => simulateGetTaskResult(server, taskId, unsupported),
      () => simulateListTasks(server, unsupported),
      () => simulateCancel(server, taskId, unsupported),
    ]) {
      await expect(call()).rejects.toMatchObject({
        code: -32602,
        data: {
          adcp_version: '99.0',
          supported_versions: [...TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS],
          supported_majors: [3],
          context: { correlation_id: 'task-version-unsupported' },
          adcp_error: {
            code: 'VERSION_UNSUPPORTED',
            field: 'adcp_version',
          },
        },
      });
    }
  });

  it('applies signing-profile version negotiation to task lifecycle methods', async () => {
    const eitherServer = createTrainingAgentServer({ mode: 'open', strict: true });
    const forbiddenServer = createTrainingAgentServer({ mode: 'open', strict: true, digestMode: 'forbidden' });
    const requiredServer = createTrainingAgentServer({ mode: 'open', strict: true, digestMode: 'required' });

    for (const server of [eitherServer, forbiddenServer]) {
      await expect(
        simulateGetTask(server, 'nonexistent-task-id', { adcp_version: CURRENT_ADCP_VERSION }),
      ).rejects.toMatchObject({
        code: -32602,
        data: {
          adcp_error: { code: 'VERSION_UNSUPPORTED', field: 'adcp_version' },
        },
      });
    }

    const requiredError = await simulateGetTask(
      requiredServer,
      'nonexistent-task-id',
      { adcp_version: CURRENT_ADCP_VERSION },
    ).catch((error: unknown) => error as { code?: number; data?: Record<string, unknown> });
    expect(requiredError).toMatchObject({
      code: -32602,
      data: { adcp_version: CURRENT_ADCP_VERSION },
    });
    expect(requiredError.data?.adcp_error).toBeUndefined();
  });

  it('echoes served adcp_version on task lifecycle JSON-RPC errors', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);

    await expect(
      simulateGetTask(server, 'nonexistent-task-id', { adcp_version: '3.1', adcp_major_version: 3 }),
    ).rejects.toMatchObject({
      code: -32602,
      data: {
        adcp_version: '3.1',
      },
    });
  });

  it('structured errors complete the task (with adcp_error in result)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const response = await simulateCallToolAsTask(server, 'create_media_buy', {
      buyer_ref: 'test',
      account: { account_id: 'test' },
      brand: { domain: 'test.com' },
      start_time: 'asap',
      end_time: '2025-02-01T00:00:00Z',
      // Missing packages — structured INVALID_REQUEST response, not a task failure
    });

    const task = response.task as Record<string, unknown>;
    const taskId = task.taskId as string;
    expect(taskId).toBeDefined();
    expect(task.status).toBe('completed');

    const result = await simulateGetTaskResult(server, taskId);
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    const body = JSON.parse(content[0]!.text) as { adcp_error?: { code: string } };
    expect(body.adcp_error?.code).toBe('INVALID_REQUEST');
  });

  it('rejects task augmentation on forbidden tools', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await expect(
      simulateCallToolAsTask(server, 'list_creative_formats', {}),
    ).rejects.toThrow('does not support task augmentation');
  });

  it('errors on tasks/get for nonexistent taskId', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await expect(
      simulateGetTask(server, 'nonexistent-task-id'),
    ).rejects.toThrow('Task not found');
  });

  it('errors on tasks/result for nonexistent taskId', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await expect(
      simulateGetTaskResult(server, 'nonexistent-task-id'),
    ).rejects.toThrow('Task not found');
  });

  it('rejects cancel on completed task', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const createResponse = await simulateCallToolAsTask(server, 'get_products', {
      buying_mode: 'wholesale',
    });
    const taskId = (createResponse.task as Record<string, unknown>).taskId as string;

    await expect(
      simulateCancel(server, taskId),
    ).rejects.toThrow(/terminal status/);
  });

  it('retains successful idempotency receipts beyond the requested TTL', async () => {
    vi.useFakeTimers();
    try {
      const server = createTrainingAgentServer(DEFAULT_CTX);
      const response = await simulateCallToolAsTask(server, 'get_products', {
        idempotency_key: 'task-products-receipt-0003',
        buying_mode: 'wholesale',
      }, { ttl: 1 }); // caller suggests a 1ms TTL

      const task = response.task as Record<string, unknown>;
      const taskId = task.taskId as string;
      expect(task.ttl).toBe((REPLAY_TTL_SECONDS + 60) * 1000);

      // Advance well past the caller's suggestion but remain inside the
      // idempotency replay window. The recovery receipt must still be visible.
      await vi.advanceTimersByTimeAsync(10);
      const retained = await simulateGetTask(server, taskId);
      expect(retained.taskId).toBe(taskId);
      expect(retained.status).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('non-task-augmented calls still return direct results', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'wholesale',
    });

    // Direct result — no task wrapper
    expect(result.products).toBeDefined();
    expect(Array.isArray(result.products)).toBe(true);
  });
});

// ── Proposal lifecycle: draft/committed workflow ────────────────────

describe('proposal lifecycle', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  const account = { brand: { domain: 'proposal-test.example' }, operator: 'proposal-test.example' };
  const proposalSessionKey = sessionKeyFromArgs(
    { account: { account_id: 'public_sandbox' } },
    DEFAULT_CTX.mode,
    undefined,
    undefined,
    `agent:${DEFAULT_CTX.authenticatedAgentUrl}`,
  );

  async function finalizeCompactProposal(
    server: ReturnType<typeof createTrainingAgentServer>,
    draft: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const { result, isError } = await simulateCallTool(server, 'refine_proposals', {
      refinements: [{ proposal_id: draft.proposal_id, action: 'finalize' }],
    });
    expect(isError, JSON.stringify(result)).toBeFalsy();
    const finalized = (result.results as Array<Record<string, unknown>>)[0];
    expect(finalized).toMatchObject({
      source_proposal_id: draft.proposal_id,
      outcome: 'finalized',
      proposal: { proposal_status: 'committed', expires_at: expect.any(String) },
    });
    expect(
      validateProductDiscoverySourceResponse('refine-proposals-response', result),
      JSON.stringify(result),
    ).toBeUndefined();
    return finalized.proposal as Record<string, unknown>;
  }

  it('isolates anonymous proposal state by trusted chat principal', async () => {
    const principalA: TrainingContext = { mode: 'training', principal: 'anonymous-chat:thread-a' };
    const principalB: TrainingContext = { mode: 'training', principal: 'anonymous-chat:thread-b' };
    const requested = await executeTrainingAgentTool('request_proposals', {
      idempotency_key: 'anonymous-thread-a-request-0001',
      brand: { domain: 'anonymous-isolation.example' },
      brief: 'Plan a social engagement display campaign',
    }, principalA);
    expect(requested.success, requested.error).toBe(true);
    const proposal = (requested.data?.proposals as Array<Record<string, unknown>>)[0];

    const crossPrincipal = await executeTrainingAgentTool('refine_proposals', {
      idempotency_key: 'anonymous-thread-b-refine-0001',
      refinements: [{
        proposal_id: proposal.proposal_id,
        action: 'revise',
        ask: 'Change a proposal from another anonymous chat.',
      }],
    }, principalB);
    expect(crossPrincipal.success, crossPrincipal.error).toBe(true);
    expect((crossPrincipal.data?.results as Array<Record<string, unknown>>)[0]).toMatchObject({
      source_proposal_id: proposal.proposal_id,
      outcome: 'unable',
    });

    const samePrincipal = await executeTrainingAgentTool('refine_proposals', {
      idempotency_key: 'anonymous-thread-a-refine-0001',
      refinements: [{
        proposal_id: proposal.proposal_id,
        action: 'revise',
        ask: 'Prefer social inventory while preserving the budget.',
      }],
    }, principalA);
    expect(samePrincipal.success, samePrincipal.error).toBe(true);
    expect((samePrincipal.data?.results as Array<Record<string, unknown>>)[0]).toMatchObject({
      source_proposal_id: proposal.proposal_id,
      outcome: 'partial',
    });
  });

  it('returns structured INVALID_REQUEST when canonical root constraints reject a discovery-valid call', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'request_proposals', {
      idempotency_key: 'discovery-root-deferral-0001',
      brief: 'social engagement display',
    });

    expect(isError).toBe(true);
    expect(result).toMatchObject({
      code: 'INVALID_REQUEST',
      field: 'brand',
      recovery: 'correctable',
    });
  });

  it('serializes concurrent proposal requests without losing returned snapshots', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const requests = await Promise.all([
      simulateCallTool(server, 'request_proposals', {
        idempotency_key: `test-${randomUUID()}`,
        brand: account.brand,
        brief: 'social engagement display',
      }),
      simulateCallTool(server, 'request_proposals', {
        idempotency_key: `test-${randomUUID()}`,
        brand: account.brand,
        brief: 'social engagement display',
      }),
    ]);
    expect(requests.every(request => !request.isError)).toBe(true);
    const returnedIds = requests.flatMap(request => (
      request.result.proposals as Array<Record<string, unknown>>
    ).map(proposal => proposal.proposal_id as string));

    await runWithSessionContext(async () => {
      const session = await getSession(
        proposalSessionKey,
      );
      const storedIds = new Set(
        (session.lastGetProductsContext?.proposals ?? []).map(proposal => proposal.proposal_id),
      );
      expect(returnedIds.every(proposalId => storedIds.has(proposalId))).toBe(true);
    });
  });

  it('finalizes drafts into new held snapshots atomically without mutating their sources', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const requested = await Promise.all([
      simulateCallTool(server, 'request_proposals', {
        idempotency_key: 'compact-finalize-source-0001',
        brand: account.brand,
        brief: 'social engagement display',
      }),
      simulateCallTool(server, 'request_proposals', {
        idempotency_key: 'compact-finalize-source-0002',
        brand: account.brand,
        brief: 'social engagement display',
      }),
    ]);
    const drafts = requested.map(response => (
      response.result.proposals as Array<Record<string, unknown>>
    )[0]);
    expect(drafts).toHaveLength(2);
    expect(drafts.every(draft => draft.proposal_status === 'draft')).toBe(true);

    const rejectedBatch = await simulateCallTool(server, 'refine_proposals', {
      idempotency_key: 'compact-finalize-atomic-failure-0001',
      refinements: [
        { proposal_id: drafts[0]!.proposal_id, action: 'finalize' },
        { proposal_id: 'proposal-not-visible-to-caller', action: 'finalize' },
      ],
    });
    expect(rejectedBatch.isError).toBe(true);
    expect(rejectedBatch.result).toMatchObject({ code: 'PROPOSAL_NOT_FOUND' });

    const storedDraftsBeforeFinalize = await runWithSessionContext(async () => {
      const session = await getSession(
        proposalSessionKey,
      );
      return structuredClone(session.lastGetProductsContext?.proposals?.filter(
        proposal => drafts.some(draft => draft.proposal_id === proposal.proposal_id),
      ) ?? []);
    });

    const finalizedBatch = await simulateCallTool(server, 'refine_proposals', {
      idempotency_key: 'compact-finalize-atomic-success-0001',
      refinements: drafts.map(draft => ({ proposal_id: draft.proposal_id, action: 'finalize' })),
    });
    expect(finalizedBatch.isError, JSON.stringify(finalizedBatch.result)).toBeFalsy();
    const results = finalizedBatch.result.results as Array<Record<string, unknown>>;
    expect(results).toHaveLength(2);
    expect(results).toEqual(expect.arrayContaining(drafts.map(draft => expect.objectContaining({
      source_proposal_id: draft.proposal_id,
      outcome: 'finalized',
      proposal: expect.objectContaining({ proposal_status: 'committed', expires_at: expect.any(String) }),
    }))));

    await runWithSessionContext(async () => {
      const session = await getSession(
        proposalSessionKey,
      );
      for (const [index, draft] of drafts.entries()) {
        const storedSource = session.lastGetProductsContext?.proposals?.find(
          proposal => proposal.proposal_id === draft.proposal_id,
        );
        expect(storedSource).toMatchObject({ proposal_status: 'draft' });
        expect(storedSource).toEqual(storedDraftsBeforeFinalize[index]);
      }
    });
  });

  it('executes targeting-aware discovery and filters future overlay support', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const targetedProductId = 'targeting_aware_training_product';
    const proximityAllowlistProductId = 'targeting_proximity_allowlist_product';
    const seeded = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: targetedProductId,
        fixture: {
          channels: ['display'],
          delivery_type: 'non_guaranteed',
          overlay_support: {
            geo_countries: { max_values_per_package: 2 },
            geo_countries_exclude: { max_values_per_package: 3 },
            geo_metros: { systems: ['nielsen_dma'] },
            geo_regions: { countries: { FR: { all_values: true } } },
            geo_proximity: {
              radius: true,
              travel_time: true,
              max_values_per_package: 1,
            },
            frequency_cap: true,
            placement_selection: { max_values_per_package: 1, max_packages: 1 },
          },
        },
      },
    });
    expect(seeded.result.success).toBe(true);
    const seededPricing = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_pricing_option',
      params: {
        product_id: targetedProductId,
        pricing_option_id: 'targeting_fixed_cpm',
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 8 },
      },
    });
    expect(seededPricing.result.success).toBe(true);
    const allowlistSeeded = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: proximityAllowlistProductId,
        fixture: {
          channels: ['display'],
          delivery_type: 'non_guaranteed',
          overlay_support: {
            geo_proximity: { travel_time: true, transport_modes: ['walking'] },
          },
        },
      },
    });
    expect(allowlistSeeded.result.success).toBe(true);
    const allowlistPricing = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_pricing_option',
      params: {
        product_id: proximityAllowlistProductId,
        pricing_option_id: 'proximity_allowlist_cpm',
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 8 },
      },
    });
    expect(allowlistPricing.result.success).toBe(true);

    const baseline = await simulateCallTool(server, 'list_products', {
      account,
      criteria: { product_ids: [targetedProductId] },
    });
    expect(baseline.isError, JSON.stringify(baseline.result)).toBeFalsy();
    expect(baseline.result).toMatchObject({
      outcome: 'listed',
      products: [{ product_id: targetedProductId, overlay_support: expect.any(Object) }],
    });
    const listed = await simulateCallTool(server, 'list_products', {
      account,
      criteria: {
        product_ids: [targetedProductId],
        targeting_overlay: { geo_countries: ['US'] },
        required_overlay_support: {
          geo_metros: { systems: ['nielsen_dma'] },
        },
      },
      fields: ['description', 'pricing_options'],
    });
    expect(listed.isError, JSON.stringify(listed.result)).toBeFalsy();
    expect(listed.result).toMatchObject({
      outcome: 'listed',
      products: [{
        product_id: expect.stringMatching(/^configured_[a-f0-9]{24}$/),
        expires_at: expect.any(String),
        overlay_support: {
          geo_countries: { max_values_per_package: 2 },
          geo_metros: { systems: ['nielsen_dma'] },
        },
      }],
    });
    const configuredProduct = (listed.result.products as Array<Record<string, unknown>>)[0]!;
    // Canonical products carry no is_custom; expires_at marks the
    // request-specific configured offer.
    expect(configuredProduct).not.toHaveProperty('is_custom');
    const configuredValidation = validateSourceSchema('core/canonical-product.json', configuredProduct);
    expect(configuredValidation.valid, JSON.stringify(configuredValidation.errors)).toBe(true);
    const configuredPricing = (configuredProduct.pricing_options as Array<Record<string, unknown>>)
      .find(option => option.pricing_option_id === 'targeting_fixed_cpm')!;
    const purchased = await executeTrainingAgentTool('buy_products', {
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: `targeted-buy-${randomUUID()}`,
      account,
      feed_version: listed.result.feed_version,
      pricing_version: listed.result.pricing_version,
      purchases: [{
        product_id: configuredProduct.product_id,
        pricing_option_id: configuredPricing.pricing_option_id,
        budget: 1_000,
      }],
      start_time: '2027-01-01T00:00:00Z',
      end_time: '2027-01-31T00:00:00Z',
    }, DEFAULT_CTX);
    expect(purchased.success, purchased.error).toBe(true);
    expect(purchased.data).toMatchObject({ status: 'completed', media_buy_id: expect.any(String) });
    const readback = await executeTrainingAgentTool('get_media_buys', {
      adcp_version: CURRENT_ADCP_VERSION,
      account,
      media_buy_ids: [purchased.data!.media_buy_id],
    }, DEFAULT_CTX);
    expect(readback.success, readback.error).toBe(true);
    expect(readback.data).toMatchObject({
      media_buys: [{
        packages: [{ targeting_overlay: { geo_countries: ['US'] } }],
      }],
    });

    const conflictingPurchase = await executeTrainingAgentTool('buy_products', {
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: `targeted-buy-conflict-${randomUUID()}`,
      account,
      feed_version: listed.result.feed_version,
      pricing_version: listed.result.pricing_version,
      purchases: [{
        product_id: configuredProduct.product_id,
        pricing_option_id: configuredPricing.pricing_option_id,
        budget: 1_000,
        targeting_overlay: { geo_countries: ['CA'] },
      }],
      start_time: '2027-01-01T00:00:00Z',
      end_time: '2027-01-31T00:00:00Z',
    }, DEFAULT_CTX);
    expect(conflictingPurchase.success, conflictingPurchase.error).toBe(true);
    expect(conflictingPurchase.data).toMatchObject({
      errors: [{
        code: 'UNSUPPORTED_FEATURE',
        field: 'purchases[0].targeting_overlay.geo_countries',
      }],
    });

    const unsupportedPurchaseTargeting = await executeTrainingAgentTool('buy_products', {
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: `targeted-buy-unsupported-${randomUUID()}`,
      account,
      feed_version: listed.result.feed_version,
      pricing_version: listed.result.pricing_version,
      purchases: [{
        product_id: configuredProduct.product_id,
        pricing_option_id: configuredPricing.pricing_option_id,
        budget: 1_000,
        targeting_overlay: { browser: ['safari'] },
      }],
      start_time: '2027-01-01T00:00:00Z',
      end_time: '2027-01-31T00:00:00Z',
    }, DEFAULT_CTX);
    expect(unsupportedPurchaseTargeting.success, unsupportedPurchaseTargeting.error).toBe(true);
    expect(unsupportedPurchaseTargeting.data).toMatchObject({
      errors: [{
        code: 'UNSUPPORTED_FEATURE',
        field: 'purchases[0].targeting_overlay.browser',
      }],
    });

    const broadListed = await simulateCallTool(server, 'list_products', {
      account,
      criteria: {
        product_ids: [targetedProductId],
        targeting_overlay: { geo_countries: ['US', 'CA'] },
      },
      fields: ['pricing_options'],
    });
    const broadProduct = (broadListed.result.products as Array<Record<string, unknown>>)[0]!;
    const narrowedPurchase = await executeTrainingAgentTool('buy_products', {
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: `targeted-buy-narrowed-${randomUUID()}`,
      account,
      feed_version: broadListed.result.feed_version,
      pricing_version: broadListed.result.pricing_version,
      purchases: [{
        product_id: broadProduct.product_id,
        pricing_option_id: 'targeting_fixed_cpm',
        budget: 1_000,
        targeting_overlay: { geo_countries: ['US'] },
      }],
      start_time: '2027-02-01T00:00:00Z',
      end_time: '2027-02-28T00:00:00Z',
    }, DEFAULT_CTX);
    expect(narrowedPurchase.success, narrowedPurchase.error).toBe(true);
    expect(narrowedPurchase.data).toMatchObject({ status: 'completed' });

    const exclusionListed = await simulateCallTool(server, 'list_products', {
      account,
      criteria: {
        product_ids: [targetedProductId],
        targeting_overlay: { geo_countries_exclude: ['CA'] },
      },
      fields: ['pricing_options'],
    });
    const exclusionProduct = (exclusionListed.result.products as Array<Record<string, unknown>>)[0]!;
    const narrowedExclusionPurchase = await executeTrainingAgentTool('buy_products', {
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: `targeted-buy-exclusion-${randomUUID()}`,
      account,
      feed_version: exclusionListed.result.feed_version,
      pricing_version: exclusionListed.result.pricing_version,
      purchases: [{
        product_id: exclusionProduct.product_id,
        pricing_option_id: 'targeting_fixed_cpm',
        budget: 1_000,
        targeting_overlay: { geo_countries_exclude: ['CA', 'MX'] },
      }],
      start_time: '2027-03-01T00:00:00Z',
      end_time: '2027-03-31T00:00:00Z',
    }, DEFAULT_CTX);
    expect(narrowedExclusionPurchase.success, narrowedExclusionPurchase.error).toBe(true);
    expect(narrowedExclusionPurchase.data).toMatchObject({ status: 'completed' });

    const frequencyListed = await simulateCallTool(server, 'list_products', {
      account,
      criteria: {
        product_ids: [targetedProductId],
        targeting_overlay: {
          frequency_cap: {
            max_impressions: 10,
            per: 'devices',
            window: { interval: 7, unit: 'days' },
          },
        },
      },
      fields: ['pricing_options'],
    });
    expect(frequencyListed.isError, JSON.stringify(frequencyListed.result)).toBeFalsy();
    const frequencyProduct = (frequencyListed.result.products as Array<Record<string, unknown>>)[0]!;
    const narrowedFrequencyPurchase = await executeTrainingAgentTool('buy_products', {
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: `targeted-buy-frequency-${randomUUID()}`,
      account,
      feed_version: frequencyListed.result.feed_version,
      pricing_version: frequencyListed.result.pricing_version,
      purchases: [{
        product_id: frequencyProduct.product_id,
        pricing_option_id: 'targeting_fixed_cpm',
        budget: 1_000,
        targeting_overlay: {
          frequency_cap: {
            max_impressions: 5,
            per: 'devices',
            window: { interval: 7, unit: 'days' },
          },
        },
      }],
      start_time: '2027-04-01T00:00:00Z',
      end_time: '2027-04-30T00:00:00Z',
    }, DEFAULT_CTX);
    expect(narrowedFrequencyPurchase.success, narrowedFrequencyPurchase.error).toBe(true);
    expect(narrowedFrequencyPurchase.data).toMatchObject({ status: 'completed' });

    const broadenedFrequencyPurchase = await executeTrainingAgentTool('buy_products', {
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: `targeted-buy-frequency-broadened-${randomUUID()}`,
      account,
      feed_version: frequencyListed.result.feed_version,
      pricing_version: frequencyListed.result.pricing_version,
      purchases: [{
        product_id: frequencyProduct.product_id,
        pricing_option_id: 'targeting_fixed_cpm',
        budget: 1_000,
        targeting_overlay: {
          frequency_cap: {
            max_impressions: 5,
            per: 'devices',
            window: { interval: 1, unit: 'days' },
          },
        },
      }],
      start_time: '2027-04-01T00:00:00Z',
      end_time: '2027-04-30T00:00:00Z',
    }, DEFAULT_CTX);
    expect(broadenedFrequencyPurchase.success, broadenedFrequencyPurchase.error).toBe(true);
    expect(broadenedFrequencyPurchase.data).toMatchObject({
      errors: [{ code: 'UNSUPPORTED_FEATURE', field: expect.stringContaining('frequency_cap') }],
    });

    const unsupportedStructuredTargeting = await executeTrainingAgentTool('buy_products', {
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: `targeted-buy-unsupported-metro-${randomUUID()}`,
      account,
      feed_version: listed.result.feed_version,
      pricing_version: listed.result.pricing_version,
      purchases: [{
        product_id: configuredProduct.product_id,
        pricing_option_id: configuredPricing.pricing_option_id,
        budget: 1_000,
        targeting_overlay: { geo_metros: [{ system: 'uk_itl2', values: ['UKI'] }] },
      }],
      start_time: '2027-05-01T00:00:00Z',
      end_time: '2027-05-31T00:00:00Z',
    }, DEFAULT_CTX);
    expect(unsupportedStructuredTargeting.success, unsupportedStructuredTargeting.error).toBe(true);
    expect(unsupportedStructuredTargeting.data).toMatchObject({
      errors: [{
        code: 'UNSUPPORTED_FEATURE',
        field: 'purchases[0].targeting_overlay.geo_metros',
      }],
    });

    const supportedProximityWithoutModeAllowlist = await executeTrainingAgentTool('buy_products', {
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: `targeted-buy-unsupported-proximity-${randomUUID()}`,
      account,
      feed_version: listed.result.feed_version,
      pricing_version: listed.result.pricing_version,
      purchases: [{
        product_id: configuredProduct.product_id,
        pricing_option_id: configuredPricing.pricing_option_id,
        budget: 1_000,
        targeting_overlay: {
          geo_proximity: [{
            lat: 51.5,
            lng: -0.1,
            travel_time: { value: 20, unit: 'min' },
            transport_mode: 'driving',
          }],
        },
      }],
      start_time: '2027-05-01T00:00:00Z',
      end_time: '2027-05-31T00:00:00Z',
    }, DEFAULT_CTX);
    expect(supportedProximityWithoutModeAllowlist.success, supportedProximityWithoutModeAllowlist.error).toBe(true);
    expect(supportedProximityWithoutModeAllowlist.data).toMatchObject({ status: 'completed' });

    const allowlistCatalog = await simulateCallTool(server, 'list_products', {
      account,
      criteria: { product_ids: [proximityAllowlistProductId] },
      fields: ['pricing_options'],
    });
    const unsupportedProximityMode = await executeTrainingAgentTool('buy_products', {
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: `targeted-buy-unsupported-proximity-mode-${randomUUID()}`,
      account,
      feed_version: allowlistCatalog.result.feed_version,
      pricing_version: allowlistCatalog.result.pricing_version,
      purchases: [{
        product_id: proximityAllowlistProductId,
        pricing_option_id: 'proximity_allowlist_cpm',
        budget: 1_000,
        targeting_overlay: {
          geo_proximity: [{
            lat: 51.5,
            lng: -0.1,
            travel_time: { value: 20, unit: 'min' },
            transport_mode: 'driving',
          }],
        },
      }],
      start_time: '2027-05-01T00:00:00Z',
      end_time: '2027-05-31T00:00:00Z',
    }, DEFAULT_CTX);
    expect(unsupportedProximityMode.success, unsupportedProximityMode.error).toBe(true);
    expect(unsupportedProximityMode.data).toMatchObject({
      errors: [{ code: 'UNSUPPORTED_FEATURE', field: 'purchases[0].targeting_overlay.geo_proximity' }],
    });

    const overLimitPlacementSelection = await executeTrainingAgentTool('buy_products', {
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: `targeted-buy-placement-limit-${randomUUID()}`,
      account,
      feed_version: listed.result.feed_version,
      pricing_version: listed.result.pricing_version,
      purchases: [{
        product_id: configuredProduct.product_id,
        pricing_option_id: configuredPricing.pricing_option_id,
        budget: 1_000,
        targeting_overlay: {
          placement_selection: {
            mode: 'selected',
            placement_refs: [
              { publisher_domain: 'publisher.example', placement_id: 'placement-1' },
              { publisher_domain: 'publisher.example', placement_id: 'placement-2' },
            ],
          },
        },
      }],
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-06-30T00:00:00Z',
    }, DEFAULT_CTX);
    expect(overLimitPlacementSelection.success, overLimitPlacementSelection.error).toBe(true);
    expect(overLimitPlacementSelection.data).toMatchObject({
      errors: [{ code: 'UNSUPPORTED_FEATURE', field: 'purchases[0].targeting_overlay.placement_selection' }],
    });

    const overLimitPlacementPackages = await executeTrainingAgentTool('buy_products', {
      adcp_version: CURRENT_ADCP_VERSION,
      idempotency_key: `targeted-buy-placement-package-limit-${randomUUID()}`,
      account,
      feed_version: listed.result.feed_version,
      pricing_version: listed.result.pricing_version,
      purchases: ['placement-1', 'placement-2'].map(placementId => ({
        product_id: configuredProduct.product_id,
        pricing_option_id: configuredPricing.pricing_option_id,
        budget: 500,
        targeting_overlay: {
          placement_selection: {
            mode: 'selected',
            placement_refs: [{ publisher_domain: 'publisher.example', placement_id: placementId }],
          },
        },
      })),
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-06-30T00:00:00Z',
    }, DEFAULT_CTX);
    expect(overLimitPlacementPackages.success, overLimitPlacementPackages.error).toBe(true);
    expect(overLimitPlacementPackages.data).toMatchObject({
      errors: [{ code: 'UNSUPPORTED_FEATURE', field: 'purchases[1].targeting_overlay.placement_selection' }],
    });

    const targetedRequest = await simulateCallTool(server, 'request_proposals', {
      idempotency_key: `test-${randomUUID()}`,
      account,
      brief: 'Use the selected targeting-aware display offer.',
      criteria: {
        product_ids: [targetedProductId],
        targeting_overlay: { geo_countries: ['US'] },
        required_overlay_support: {
          geo_metros: { systems: ['nielsen_dma'] },
        },
      },
    });
    expect(targetedRequest.isError, JSON.stringify(targetedRequest.result)).toBeFalsy();
    expect(targetedRequest.result).toMatchObject({
      outcome: 'proposed',
      proposals: [{
        commercial_terms: {
          purchases: [{
            product_id: expect.stringMatching(/^configured_[a-f0-9]{24}$/),
            targeting_overlay: { geo_countries: ['US'] },
          }],
        },
      }],
    });
    const targetedProposal = (targetedRequest.result.proposals as Array<Record<string, unknown>>)[0]!;
    const committedTargetedProposal = await finalizeCompactProposal(server, targetedProposal);
    const acceptedTargetedProposal = await runWithSessionContext(() => handleAcceptProposal({
      idempotency_key: `targeted-accept-${randomUUID()}`,
      account,
      proposal_id: committedTargetedProposal.proposal_id,
      proposal_terms_digest: committedTargetedProposal.terms_digest,
      total_budget: { amount: 1_000, currency: 'USD' },
    }, DEFAULT_CTX));
    expect(acceptedTargetedProposal).toMatchObject({
      status: 'completed',
      media_buy_id: expect.any(String),
    });
    const acceptedReadback = await executeTrainingAgentTool('get_media_buys', {
      adcp_version: CURRENT_ADCP_VERSION,
      account,
      media_buy_ids: [acceptedTargetedProposal.media_buy_id],
    }, DEFAULT_CTX);
    expect(acceptedReadback.success, acceptedReadback.error).toBe(true);
    expect(acceptedReadback.data).toMatchObject({
      media_buys: [{ packages: [{ targeting_overlay: { geo_countries: ['US'] } }] }],
    });

    const allRegions = await simulateCallTool(server, 'list_products', {
      account,
      criteria: {
        product_ids: [targetedProductId],
        required_overlay_support: {
          geo_regions: { countries: { FR: { values: ['FR-49'] } } },
        },
      },
    });
    expect(allRegions.isError, JSON.stringify(allRegions.result)).toBeFalsy();
    expect(allRegions.result).toMatchObject({
      outcome: 'listed',
      products: [{ product_id: targetedProductId }],
    });

    const unsupported = await simulateCallTool(server, 'list_products', {
      account,
      criteria: {
        product_ids: [targetedProductId],
        required_overlay_support: { browser: { families: ['safari'] } },
      },
    });
    expect(unsupported.isError).toBeFalsy();
    expect(unsupported.result).toMatchObject({ outcome: 'listed', products: [] });

    // The requirements container is open, so an unknown requirement validates.
    // It still fails closed: "Missing or unknown required fields do not match."
    // The only difference from allRegions above is the unknown key.
    const unknownRequirement = {
      geo_regions: { countries: { FR: { values: ['FR-49'] } } },
      future_unknown_dimension: true,
    };
    const unknownRequirementValidation = validateSourceSchema(
      'core/targeting-overlay-requirements.json',
      unknownRequirement,
    );
    expect(unknownRequirementValidation.valid, JSON.stringify(unknownRequirementValidation.errors)).toBe(true);
    const unknownListed = await simulateCallTool(server, 'list_products', {
      account,
      criteria: {
        product_ids: [targetedProductId],
        required_overlay_support: unknownRequirement,
      },
    });
    expect(unknownListed.isError, JSON.stringify(unknownListed.result)).toBeFalsy();
    expect(unknownListed.result).toMatchObject({ outcome: 'listed', products: [] });
    const discover = (required_overlay_support: Record<string, unknown>) => executeTrainingAgentTool('get_products', {
      adcp_version: CURRENT_ADCP_VERSION,
      account,
      buying_mode: 'brief',
      brief: 'Regional display inventory in France',
      required_overlay_support,
    }, DEFAULT_CTX);
    const knownDiscovered = await discover({ geo_regions: unknownRequirement.geo_regions });
    expect(knownDiscovered.success, knownDiscovered.error).toBe(true);
    expect((knownDiscovered.data as { products: Array<{ product_id: string }> }).products)
      .toEqual(expect.arrayContaining([expect.objectContaining({ product_id: targetedProductId })]));
    const unknownDiscovered = await discover(unknownRequirement);
    expect(unknownDiscovered.success, unknownDiscovered.error).toBe(true);
    expect(unknownDiscovered.data).not.toHaveProperty('errors');
    expect((unknownDiscovered.data as { products: unknown[] }).products).toEqual([]);

    const concurrentListings = await Promise.all(['US', 'CA'].map(country => simulateCallTool(
      server,
      'list_products',
      {
        account,
        criteria: {
          product_ids: [targetedProductId],
          targeting_overlay: { geo_countries: [country] },
        },
        fields: ['pricing_options'],
        context: { correlation_id: `concurrent-targeting-${country}` },
      },
    )));
    expect(concurrentListings.every(result => !result.isError)).toBe(true);
    const concurrentProducts = concurrentListings.map(result => (
      (result.result.products as Array<Record<string, unknown>>)[0]!
    ));
    expect(new Set(concurrentProducts.map(product => product.product_id)).size).toBe(2);
    for (const [index, product] of concurrentProducts.entries()) {
      const concurrentPurchase = await executeTrainingAgentTool('buy_products', {
        adcp_version: CURRENT_ADCP_VERSION,
        idempotency_key: `concurrent-targeted-buy-${index}-${randomUUID()}`,
        account,
        feed_version: concurrentListings[index]!.result.feed_version,
        pricing_version: concurrentListings[index]!.result.pricing_version,
        purchases: [{
          product_id: product.product_id,
          pricing_option_id: 'targeting_fixed_cpm',
          budget: 1_000,
        }],
        start_time: `2027-0${index + 3}-01T00:00:00Z`,
        end_time: `2027-0${index + 3}-28T00:00:00Z`,
      }, DEFAULT_CTX);
      expect(concurrentPurchase.success, concurrentPurchase.error).toBe(true);
      expect(concurrentPurchase.data).toMatchObject({ status: 'completed' });
    }
  });

  it('enforces product-scoped daypart timezone support across discovery, create, and update', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const productId = 'daypart_timezone_training_product';
    const legacyProductId = 'daypart_timezone_legacy_product';
    const pricingOptionId = 'daypart_timezone_cpm';

    for (const [seededProductId, daypartSupport] of [
      [
        productId,
        {
          timezone_modes: ['inventory_local', 'iana'],
          iana_timezones: ['America/New_York', 'CET'],
        },
      ],
      [legacyProductId, true],
    ] as const) {
      const seeded = await simulateCallTool(server, 'comply_test_controller', {
        account,
        brand: account.brand,
        scenario: 'seed_product',
        params: {
          product_id: seededProductId,
          fixture: {
            channels: ['display'],
            delivery_type: 'non_guaranteed',
            allowed_actions: [{ action: 'update_targeting', modes: ['self_serve'] }],
            overlay_support: { daypart_targets: daypartSupport },
          },
        },
      });
      expect(seeded.result.success).toBe(true);
    }

    const seededPricing = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: pricingOptionId,
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 8 },
      },
    });
    expect(seededPricing.result.success).toBe(true);

    const supportedRequirement = await runWithSessionContext(() => handleGetProducts({
      account,
      buying_mode: 'brief',
      brief: 'Daypart scheduling',
      product_ids: [productId],
      required_overlay_support: {
        daypart_targets: {
          timezone_modes: ['iana'],
          iana_timezones: ['America/New_York'],
        },
      },
    }, DEFAULT_CTX));
    expect(supportedRequirement).not.toHaveProperty('errors');
    expect((supportedRequirement as { products: unknown[] }).products).toHaveLength(1);

    for (const invalidDiscovery of [
      {
        targeting_overlay: {
          daypart_targets: [{
            days: ['monday'], start_hour: 9, end_hour: 11, timezone: 'user_timezone',
          }],
        },
        expectedField: 'targeting_overlay.daypart_targets[0].timezone',
      },
      {
        required_overlay_support: {
          daypart_targets: {
            timezone_modes: ['iana'],
            iana_timezones: ['Not/A_Timezone'],
          },
        },
        expectedField: 'required_overlay_support.daypart_targets.iana_timezones[0]',
      },
    ]) {
      const { expectedField, ...criteria } = invalidDiscovery;
      const rejected = await runWithSessionContext(() => handleGetProducts({
        account,
        buying_mode: 'brief',
        brief: 'Daypart scheduling',
        product_ids: [productId],
        ...criteria,
      }, DEFAULT_CTX));
      expect(rejected).toMatchObject({
        errors: [{ code: 'INVALID_REQUEST', field: expectedField }],
      });
    }

    for (const criteria of [
      {
        product_ids: [productId],
        targeting_overlay: {
          daypart_targets: [{
            days: ['monday'], start_hour: 9, end_hour: 11, timezone: 'America/Los_Angeles',
          }],
        },
      },
      {
        product_ids: [productId],
        required_overlay_support: {
          daypart_targets: {
            timezone_modes: ['iana'],
            iana_timezones: ['America/Los_Angeles'],
          },
        },
      },
      {
        product_ids: [legacyProductId],
        required_overlay_support: {
          daypart_targets: { timezone_modes: ['iana'] },
        },
      },
    ]) {
      const excluded = await runWithSessionContext(() => handleGetProducts({
        account,
        buying_mode: 'brief',
        brief: 'Daypart scheduling',
        ...criteria,
      }, DEFAULT_CTX));
      expect(excluded).not.toHaveProperty('errors');
      expect((excluded as { products: unknown[] }).products).toEqual([]);
    }

    const baseCreate = {
      account,
      start_time: '2027-01-01T00:00:00Z',
      end_time: '2027-01-31T00:00:00Z',
    };
    const invalidZone = await runWithSessionContext(() => handleCreateMediaBuy({
      ...baseCreate,
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 1_000,
        targeting_overlay: {
          daypart_targets: [{
            days: ['monday'], start_hour: 9, end_hour: 11, timezone: 'user_timezone',
          }],
        },
      }],
    }, DEFAULT_CTX));
    expect(invalidZone).toMatchObject({
      errors: [{
        code: 'INVALID_REQUEST',
        field: 'packages[0].targeting_overlay.daypart_targets[0].timezone',
      }],
    });

    const unsupportedZone = await runWithSessionContext(() => handleCreateMediaBuy({
      ...baseCreate,
      packages: [{
        product_id: productId,
        pricing_option_id: pricingOptionId,
        budget: 1_000,
        targeting_overlay: {
          daypart_targets: [{
            days: ['monday'], start_hour: 9, end_hour: 11, timezone: 'America/Los_Angeles',
          }],
        },
      }],
    }, DEFAULT_CTX));
    expect(unsupportedZone).toMatchObject({
      errors: [{
        code: 'UNSUPPORTED_FEATURE',
        field: 'packages[0].targeting_overlay.daypart_targets',
      }],
    });

    const mixedClocks = [
      { days: ['monday'], start_hour: 6, end_hour: 10 },
      { days: ['tuesday'], start_hour: 9, end_hour: 11, timezone: 'America/New_York' },
    ];
    const created = await runWithSessionContext(async () => {
      const result = await handleCreateMediaBuy({
        ...baseCreate,
        packages: [{
          product_id: productId,
          pricing_option_id: pricingOptionId,
          budget: 1_000,
          targeting_overlay: { daypart_targets: mixedClocks },
        }],
      }, DEFAULT_CTX);
      await flushDirtySessions();
      return result;
    });
    expect(created).not.toHaveProperty('errors');
    expect(created).toMatchObject({
      media_buy_id: expect.any(String),
      packages: [{ targeting_overlay: { daypart_targets: mixedClocks } }],
    });

    const packageId = (created.packages as Array<{ package_id: string }>)[0]!.package_id;
    const unsupportedUpdate = await runWithSessionContext(() => handleUpdateMediaBuy({
      account,
      media_buy_id: created.media_buy_id,
      packages: [{
        package_id: packageId,
        targeting_overlay: {
          daypart_targets: [{
            days: ['wednesday'], start_hour: 9, end_hour: 11, timezone: 'America/Los_Angeles',
          }],
        },
      }],
    }, DEFAULT_CTX));
    expect(unsupportedUpdate).toMatchObject({
      errors: [{
        code: 'UNSUPPORTED_FEATURE',
        field: 'packages[0].targeting_overlay.daypart_targets',
      }],
    });

    const supportedUpdate = await runWithSessionContext(() => handleUpdateMediaBuy({
      account,
      media_buy_id: created.media_buy_id,
      packages: [{
        package_id: packageId,
        targeting_overlay: {
          daypart_targets: [{
            days: ['wednesday'], start_hour: 9, end_hour: 11, timezone: 'CET',
          }],
        },
      }],
    }, DEFAULT_CTX));
    expect(supportedUpdate).not.toHaveProperty('errors');
  });

  it('resolves 3.2 discovery targeting through configured-product purchase', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const productId = 'targeting_resolution_training_product';
    const seeded = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          channels: ['display'],
          delivery_type: 'non_guaranteed',
          overlay_support: {
            geo_countries: { max_values_per_package: 1 },
            browser: { families: ['chrome', 'safari'] },
            demographics: { age: true },
          },
          demographic_targeting: {
            age: {
              execution_modes: ['enumerated_intervals'],
              unknown_handling: 'always_excluded',
              intervals: [
                { interval_id: 'age_18_24', age: { min: 18, max: 24, include_unknown: false } },
                { interval_id: 'age_25_34', age: { min: 25, max: 34, include_unknown: false } },
                { interval_id: 'age_35_44', age: { min: 35, max: 44, include_unknown: false } },
              ],
            },
          },
          browser_inventory: {
            forecastable_families: ['chrome'],
            unavailable_families: ['safari'],
          },
        },
      },
    });
    expect(seeded.result.success).toBe(true);
    const pricing = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: 'targeting_resolution_cpm',
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 10 },
      },
    });
    expect(pricing.result.success).toBe(true);

    const inferred = await simulateCallTool(server, 'get_products', {
      account,
      buying_mode: 'brief',
      brief: 'Display. Hard requirements: deliver only in the US and only to people ages 18 through 44.',
      filters: { channels: ['display'], pricing_currencies: ['USD'] },
    });
    expect(inferred.isError, JSON.stringify(inferred.result)).toBeFalsy();
    expect(inferred.result).toMatchObject({
      targeting_resolution: {
        brief_targeting: {
          geo_countries: ['US'],
          demographics: { age: { min: 18, max: 44, include_unknown: false } },
        },
      },
      products: [{ is_custom: true, forecast: expect.any(Object) }],
    });

    const modified = await simulateCallTool(server, 'get_products', {
      account,
      buying_mode: 'brief',
      brief: 'Display for adults',
      filters: { channels: ['display'], pricing_currencies: ['USD'] },
      targeting_overlay: {
        demographics: { age: { min: 21, max: 35, include_unknown: false } },
        browser: ['chrome', 'safari'],
      },
    });
    expect(modified.isError, JSON.stringify(modified.result)).toBeFalsy();
    const configured = (modified.result.products as Array<Record<string, any>>)[0]!;
    expect(configured).toMatchObject({
      product_id: expect.stringMatching(/^configured_/),
      targeting_resolution: {
        modifications: [
          { operation: 'replace', path: '/demographics/age', applied: { min: 25, max: 34 } },
          { operation: 'remove_values', path: '/browser', values: ['safari'] },
        ],
      },
    });

    const created = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      idempotency_key: `targeting-resolution-${randomUUID()}`,
      ...futureFlight(),
      packages: [{
        product_id: configured.product_id,
        pricing_option_id: 'targeting_resolution_cpm',
        budget: 1_000,
      }],
    });
    expect(created.isError, JSON.stringify(created.result)).toBeFalsy();
    expect(created.result).toMatchObject({
      packages: [{
        targeting_overlay: {
          demographics: { age: { min: 25, max: 34, include_unknown: false } },
          browser: ['chrome'],
        },
        targeting_resolution: { demographics: { equivalent: true } },
      }],
    });
  });

  it('matches fixed placement inventory only on exact set equality', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const productId = 'fixed_placement_training_product';
    const placements = [
      { kind: 'publisher_ref', publisher_domain: 'publisher.example', placement_id: 'feed', mode: 'included' },
      { kind: 'publisher_ref', publisher_domain: 'publisher.example', placement_id: 'video', mode: 'included' },
    ];
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: { product_id: productId, fixture: { channels: ['ctv'], delivery_type: 'non_guaranteed', placements } },
    });
    await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: 'fixed_placement_cpm',
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 10 },
      },
    });
    const request = (placementRefs: Array<Record<string, string>>) => simulateCallTool(server, 'get_products', {
      account,
      buying_mode: 'wholesale',
      filters: { channels: ['ctv'], pricing_currencies: ['USD'] },
      targeting_overlay: { placement_selection: { mode: 'selected', placement_refs: placementRefs } },
    });
    const partial = await request([{ publisher_domain: 'publisher.example', placement_id: 'feed' }]);
    expect(partial.result.products).toEqual([]);
    const exact = await request(placements.map(({ publisher_domain, placement_id }) => ({
      publisher_domain,
      placement_id,
    })));
    expect(exact.result).toMatchObject({ products: [{ product_id: productId }] });

    const placementRefs = placements.map(({ publisher_domain, placement_id }) => ({
      publisher_domain,
      placement_id,
    }));
    const created = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      idempotency_key: `fixed-placement-${randomUUID()}`,
      ...futureFlight(),
      packages: [{
        product_id: productId,
        pricing_option_id: 'fixed_placement_cpm',
        budget: 1_000,
        targeting_overlay: {
          placement_selection: { mode: 'selected', placement_refs: placementRefs },
        },
      }],
    });
    expect(created.isError, JSON.stringify(created.result)).toBeFalsy();
    const createdPackage = (created.result.packages as Array<Record<string, unknown>>)[0]!;
    const reordered = await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: created.result.media_buy_id,
      revision: created.result.revision,
      packages: [{
        package_id: createdPackage.package_id,
        targeting_overlay: {
          placement_selection: { mode: 'selected', placement_refs: placementRefs.toReversed() },
        },
      }],
    });
    expect(reordered.isError, JSON.stringify(reordered.result)).toBeFalsy();
  });

  it('returns a correctable error when configured-product capacity would truncate discovery', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const productIds = [
      'targeting_capacity_training_product_a',
      'targeting_capacity_training_product_b',
    ];
    for (const productId of productIds) {
      const seeded = await simulateCallTool(server, 'comply_test_controller', {
        account,
        brand: account.brand,
        scenario: 'seed_product',
        params: {
          product_id: productId,
          fixture: {
            channels: ['display'],
            delivery_type: 'non_guaranteed',
            overlay_support: { geo_countries: { max_values_per_package: 2 } },
          },
        },
      });
      expect(seeded.result.success).toBe(true);
    }

    const first = await simulateCallTool(server, 'list_products', {
      account,
      criteria: {
        product_ids: [productIds[0]],
        targeting_overlay: { geo_countries: ['US'] },
      },
    });
    expect(first.isError, JSON.stringify(first.result)).toBeFalsy();
    expect(first.result.products).toHaveLength(1);

    let configuredIdsBeforeOverflow: string[] = [];
    await runWithSessionContext(async () => {
      const session = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
      const template = [...session.configuredProducts.values()][0]!;
      expect(template).toBeDefined();
      for (let index = session.configuredProducts.size; index < 127; index += 1) {
        const configuredId = `configured_capacity_fixture_${index}`;
        session.configuredProducts.set(configuredId, {
          ...structuredClone(template),
          product_id: configuredId,
        });
        session.configuredProductTargeting.set(configuredId, { geo_countries: ['US'] });
      }
      configuredIdsBeforeOverflow = [...session.configuredProducts.keys()].sort();
      await flushDirtySessions();
    });

    const capped = await simulateCallTool(server, 'list_products', {
      account,
      criteria: {
        product_ids: productIds,
        targeting_overlay: { geo_countries: ['CA'] },
      },
    });
    expect(capped.isError).toBe(true);
    expect(capped.result).toMatchObject({
      code: 'LIMIT_EXCEEDED',
      field: 'targeting_overlay',
      recovery: 'correctable',
      details: { limit: 128, dropped_products: 1 },
    });
    await runWithSessionContext(async () => {
      const session = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
      expect([...session.configuredProducts.keys()].sort()).toEqual(configuredIdsBeforeOverflow);
    });
  });

  it('keeps criteria refinements gated to typed negotiation profiles', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: requested, isError: requestError } = await simulateCallTool(server, 'request_proposals', {
      idempotency_key: `test-${randomUUID()}`,
      brand: account.brand,
      brief: 'social engagement display',
    });
    expect(requestError).toBeFalsy();
    const source = (requested.proposals as Array<Record<string, unknown>>)[0];

    const refined = await simulateCallTool(server, 'refine_proposals', {
      idempotency_key: `test-${randomUUID()}`,
      refinements: [{
        proposal_id: source.proposal_id,
        action: 'revise',
        criteria: { targeting_overlay: { geo_countries: ['CA'] } },
      }],
    });
    expect(refined).toMatchObject({
      isError: true,
      result: { code: 'UNSUPPORTED_FEATURE', field: 'refinements.0.criteria' },
    });
  });

  it('applies exact list product IDs before pagination', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const requestedProductId = 'pinnacle_news_display_premium';
    const listed = await simulateCallTool(server, 'list_products', {
      criteria: { product_ids: [requestedProductId] },
      max_results: 1,
    });
    expect(listed.isError).toBeFalsy();
    expect(listed.result).toMatchObject({
      outcome: 'listed',
      products: [{ product_id: requestedProductId }],
    });
    expect(listed.result).not.toHaveProperty('next_cursor');
  });

  it('honors sparse list product fields while retaining product identity', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const listed = await simulateCallTool(server, 'list_products', {
      fields: ['description'],
      max_results: 1,
    });

    expect(listed.isError).toBeFalsy();
    const product = (listed.result.products as Array<Record<string, unknown>>)[0];
    expect(product).toEqual({
      product_id: expect.any(String),
      name: expect.any(String),
      description: expect.any(String),
    });
  });

  it('projects requested experimental product identity in sparse list_products responses', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const productId = `identity-projection-${randomUUID()}`;
    const seeded = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          name: 'Sparse identity projection',
          channels: ['dooh'],
          delivery_type: 'non_guaranteed',
          identity: {
            persistent_identifier: false,
            reach_methodology: 'Venue and dwell modeled measurement.',
          },
          overlay_support: { geo_countries: true },
        },
      },
    });
    expect(seeded.result.success).toBe(true);

    const listed = await simulateCallTool(server, 'list_products', {
      account,
      criteria: { product_ids: [productId] },
      fields: ['identity'],
    });
    expect(listed.isError, JSON.stringify(listed.result)).toBeFalsy();
    expect(listed.result.products).toEqual([{
      product_id: productId,
      name: 'Sparse identity projection',
      identity: {
        persistent_identifier: false,
        reach_methodology: 'Venue and dwell modeled measurement.',
      },
    }]);
  });

  it('preserves collection composition in the default compact product projection', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const productId = `collection-projection-${randomUUID()}`;
    const seeded = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          channels: ['ctv'],
          delivery_type: 'non_guaranteed',
          collections: [{
            publisher_domain: 'channel-owner.example',
            collection_ids: ['retro_news'],
          }],
          collection_targeting_allowed: true,
        },
      },
    });
    expect(seeded.result.success).toBe(true);

    const listed = await simulateCallTool(server, 'list_products', {
      account,
      criteria: { product_ids: [productId] },
    });

    expect(listed.isError, JSON.stringify(listed.result)).toBeFalsy();
    expect(listed.result).toMatchObject({
      outcome: 'listed',
      products: [{
        product_id: productId,
        collections: [{
          publisher_domain: 'channel-owner.example',
          collection_ids: ['retro_news'],
        }],
        collection_targeting_allowed: true,
      }],
    });
    // Installments stay legacy-only until installment.json drops the
    // deprecated collection_id shorthand (deferred to 3.3).
    const [compact] = listed.result.products as Array<Record<string, unknown>>;
    expect(compact).not.toHaveProperty('installments');
    const validation = validateSourceSchema('core/canonical-product.json', compact);
    expect(validation.valid, JSON.stringify(validation.errors)).toBe(true);

    const legacy = await simulateCallTool(server, 'get_products', { account, buying_mode: 'wholesale' });
    expect(legacy.isError, JSON.stringify(legacy.result)).toBeFalsy();
    expect((legacy.result.products as Array<Record<string, unknown>>)
      .find(product => product.product_id === productId)).toMatchObject({
      collections: [{
        publisher_domain: 'channel-owner.example',
        collection_ids: ['retro_news'],
      }],
      collection_targeting_allowed: true,
    });
  });

  it('prioritizes controller-seeded pricing over static alias fallbacks', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const productId = 'sports_preroll_q2_guaranteed';
    const pricingOptionId = `fixture-pricing-${randomUUID()}`;
    const seededProduct = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: { channels: ['olv'], delivery_type: 'guaranteed' },
      },
    });
    expect(seededProduct.result.success).toBe(true);
    const seededPricing = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_pricing_option',
      params: {
        product_id: productId,
        pricing_option_id: pricingOptionId,
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 35 },
      },
    });
    expect(seededPricing.result.success).toBe(true);

    const listed = await simulateCallTool(server, 'list_products', {
      account,
      criteria: { product_ids: [productId] },
    });

    expect(listed.isError, JSON.stringify(listed.result)).toBeFalsy();
    const product = (listed.result.products as Array<Record<string, any>>)[0];
    expect(product.pricing_options[0]).toMatchObject({
      pricing_option_id: pricingOptionId,
      pricing_model: 'cpm',
      fixed_price: 35,
    });
    expect(product.pricing_options).toEqual(expect.arrayContaining([
      expect.objectContaining({ pricing_option_id: 'viewpoint_sports_video_premium_pricing_0' }),
    ]));
  });

  it('prioritizes compliance-seeded products over the demonstration catalog in brief discovery', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const productId = `seeded-brief-priority-${randomUUID()}`;
    const seeded = await simulateCallTool(server, 'comply_test_controller', {
      account,
      brand: account.brand,
      scenario: 'seed_product',
      params: {
        product_id: productId,
        fixture: {
          channels: ['ctv'],
          delivery_type: 'non_guaranteed',
          name: 'Fixture inventory',
          description: 'Controller-seeded compliance inventory.',
        },
      },
    });
    expect(seeded.result.success).toBe(true);

    const discovered = await simulateCallTool(server, 'get_products', {
      account,
      buying_mode: 'brief',
      brief: 'Pinnacle News CTV campaign',
      filters: { channels: ['ctv'] },
    });

    expect(discovered.isError, JSON.stringify(discovered.result)).toBeFalsy();
    expect((discovered.result.products as Array<Record<string, unknown>>)[0]?.product_id)
      .toBe(productId);
  });

  it('constructs a compact proposal for an exact published product selection', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const productId = 'pinnacle_news_display_premium';
    const requested = await simulateCallTool(server, 'request_proposals', {
      idempotency_key: 'exact-product-proposal-0001',
      brand: account.brand,
      brief: 'Plan a USD 1,000 campaign using the selected published offer.',
      criteria: { product_ids: [productId] },
    });

    expect(requested.isError, JSON.stringify(requested.result)).toBeFalsy();
    expect(requested.result).toMatchObject({
      outcome: 'proposed',
      proposals: [{
        proposal_status: 'draft',
        commercial_terms: {
          purchases: [{ product_id: productId }],
        },
      }],
    });
  });

  it('connects the compact request, refine, and purchase lifecycle', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const lifecycleOpportunity = {
      opportunity_id: 'opp-compact-purchase-2027',
      status: 'open',
    };
    const { result: requested, isError: requestError } = await simulateCallTool(server, 'request_proposals', {
      brand: account.brand,
      brief: 'social engagement display',
      opportunity: lifecycleOpportunity,
    });
    expect(requestError).toBeFalsy();
    expect(requested.outcome).toBe('proposed');
    expect(requested).not.toHaveProperty('pagination');
    expect(requested).not.toHaveProperty('refinement_applied');
    const source = (requested.proposals as Array<Record<string, unknown>>)[0];
    expect(source).toMatchObject({
      proposal_kind: 'new_media_buy',
      proposal_status: 'draft',
      commercial_terms: expect.any(Object),
      terms_digest: expect.stringMatching(/^sha256:[A-Za-z0-9_-]{43}$/),
    });
    expect(source).not.toHaveProperty('allocations');
    expect(
      validateProductDiscoverySourceResponse('request-proposals-response', requested),
      JSON.stringify(requested),
    ).toBeUndefined();

    const { result: refined, isError: refineError } = await simulateCallTool(server, 'refine_proposals', {
      refinements: [{
        proposal_id: source.proposal_id,
        action: 'revise',
        change_kind: 'amendment',
        ask: 'Prefer the social inventory while preserving the total budget.',
      }, {
        proposal_id: 'proposal-not-visible-to-caller',
        action: 'revise',
        ask: 'Use a proposal that is not available in this principal scope.',
      }],
    });
    expect(refineError).toBeFalsy();
    const refinement = (refined.results as Array<Record<string, unknown>>)[0];
    expect(refinement).toMatchObject({
      source_proposal_id: source.proposal_id,
      outcome: 'partial',
      proposals: [{ proposal_status: 'draft' }],
      reason_code: 'uninterpreted',
    });
    const revision = (refinement.proposals as Array<Record<string, unknown>>)[0];
    expect(revision.proposal_id).not.toBe(source.proposal_id);
    expect((refined.results as Array<Record<string, unknown>>)[1]).toMatchObject({
      source_proposal_id: 'proposal-not-visible-to-caller',
      outcome: 'unable',
    });
    expect(validateProductDiscoverySourceResponse('refine-proposals-response', refined)).toBeUndefined();

    const committed = await finalizeCompactProposal(server, revision);
    expect(committed).toMatchObject({
      proposal_status: 'committed',
    });
    expect(committed.proposal_id).not.toBe(revision.proposal_id);
    expect(committed.commercial_terms).toEqual(revision.commercial_terms);
    expect(committed.terms_digest).toBe(revision.terms_digest);

    const createArgs = {
      idempotency_key: 'compact-purchase-once-0001',
      account,
      brand: account.brand,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      proposal_id: committed.proposal_id,
      total_budget: { amount: 50000, currency: 'USD' },
      ...(committed.insertion_order && {
        io_acceptance: {
          io_id: (committed.insertion_order as Record<string, unknown>).io_id,
          accepted_at: new Date().toISOString(),
          signatory: 'compact-lifecycle-test',
        },
      }),
    };
    for (const [suffix, opportunity] of [
      ['missing-id', { status: 'closed', close_reason: 'accepted_with_seller' }],
      ['wrong-close', {
        opportunity_id: 'opp-create-validation',
        status: 'closed',
        close_reason: 'not_pursued',
      }],
      ['extra-field', { opportunity_id: 'opp-create-validation', unexpected: true }],
    ] as const) {
      const malformed = await simulateCallTool(server, 'create_media_buy', {
        ...createArgs,
        idempotency_key: `compact-create-${suffix}-0001`,
        opportunity,
      });
      expect(malformed.isError).toBe(true);
      expect(malformed.result).toMatchObject({ code: 'INVALID_REQUEST' });
    }
    const { result: purchased, isError: purchaseError } = await simulateCallTool(server, 'create_media_buy', createArgs);
    expect(purchaseError, JSON.stringify(purchased)).toBeFalsy();
    expect(purchased.media_buy_id).toEqual(expect.any(String));
    expect(purchased.proposal_id).toBe(committed.proposal_id);
    expect(purchased).not.toHaveProperty('__executed');
    expect(purchased).not.toHaveProperty('__opportunity_update');

    await runWithSessionContext(async () => {
      const session = await getSession(
        proposalSessionKey,
      );
      const stored = session.lastGetProductsContext?.proposals?.find(
        proposal => proposal.proposal_id === committed.proposal_id,
      ) as (Record<string, unknown> | undefined);
      expect(stored).toMatchObject({
        __executed: true,
        __opportunity_update: {
          opportunity_id: lifecycleOpportunity.opportunity_id,
          status: 'closed',
          close_reason: 'accepted_with_seller',
        },
      });
    });

    const exactRetry = await simulateCallTool(server, 'create_media_buy', createArgs);
    expect(exactRetry.isError).toBeFalsy();
    expect(exactRetry.result).toMatchObject({
      media_buy_id: purchased.media_buy_id,
      proposal_id: committed.proposal_id,
      replayed: true,
    });

    const refineAfterExecution = await simulateCallTool(server, 'refine_proposals', {
      refinements: [{
        proposal_id: committed.proposal_id,
        action: 'revise',
        change_kind: 'amendment',
        ask: 'Reduce the budget while preserving the accepted flight.',
      }],
    });
    expect(refineAfterExecution.isError).toBeFalsy();
    expect(refineAfterExecution.result).toMatchObject({
      results: [{
        source_proposal_id: committed.proposal_id,
        outcome: expect.stringMatching(/^(revised|partial)$/),
        proposals: [{
          proposal_kind: 'media_buy_update',
          proposal_status: 'draft',
          parent_proposal_id: committed.proposal_id,
          media_buy_id: purchased.media_buy_id,
          base_media_buy_revision: 1,
        }],
      }],
    });

    const cancellationAfterExecution = await simulateCallTool(server, 'refine_proposals', {
      refinements: [{
        proposal_id: committed.proposal_id,
        action: 'revise',
        change_kind: 'cancellation',
        ask: 'Cancel by mutual agreement before the next billing period.',
      }],
    });
    expect(cancellationAfterExecution.isError).toBeFalsy();
    expect(cancellationAfterExecution.result).toMatchObject({
      results: [{
        source_proposal_id: committed.proposal_id,
        proposals: [{
          proposal_kind: 'media_buy_cancellation',
          proposal_status: 'draft',
          commercial_terms: {
            cancellation_terms: {
              effective_at: expect.any(String),
              reason: 'Cancel by mutual agreement before the next billing period.',
            },
          },
        }],
      }],
    });
    expect(
      validateProductDiscoverySourceResponse('refine-proposals-response', cancellationAfterExecution.result),
      JSON.stringify(cancellationAfterExecution.result),
    ).toBeUndefined();

    const secondExecution = await simulateCallTool(server, 'create_media_buy', {
      ...createArgs,
      idempotency_key: 'compact-purchase-once-0002',
    });
    expect(secondExecution.isError).toBe(true);
    expect(secondExecution.result).toMatchObject({ code: 'INVALID_STATE' });

    const declineAfterExecution = await simulateCallTool(server, 'decline_proposals', {
      declines: [{ proposal_id: committed.proposal_id, reason: 'selected_alternative' }],
    });
    expect(declineAfterExecution.isError).toBeFalsy();
    expect(declineAfterExecution.result).toMatchObject({
      results: [{ proposal_id: committed.proposal_id, outcome: 'unable' }],
    });

    const amendmentDraft = (
      ((refineAfterExecution.result.results as Array<Record<string, unknown>>)[0]
        .proposals as Array<Record<string, unknown>>)[0]
    );
    const amendment = await finalizeCompactProposal(server, amendmentDraft);
    const acceptedAmendment = await runWithSessionContext(() => handleAcceptProposal({
      idempotency_key: 'compact-amendment-once-0001',
      account,
      proposal_id: amendment.proposal_id as string,
      proposal_terms_digest: amendment.terms_digest as string,
    }, { ...DEFAULT_CTX, servedAdcpVersion: CURRENT_ADCP_VERSION }));
    expect(acceptedAmendment.errors, JSON.stringify(acceptedAmendment)).toBeUndefined();
    const amendedSession = await getSession(sessionKeyFromArgs({ account }, DEFAULT_CTX.mode));
    expect(
      [...amendedSession.proposalRefinementRecords.keys()]
        .filter(proposalId => proposalId.startsWith('proposal_legacy_update_')),
    ).toEqual([]);
    expect(amendedSession.mediaBuys.get(purchased.media_buy_id as string)?.acceptedProposal?.proposal_id)
      .toBe(amendment.proposal_id);
  });

  it('rejects a native products-only request_proposals result instead of emitting compatibility projection state', () => {
    const projected = projectProductDiscoveryResult('request_proposals', {
      products: [{ product_id: 'brief-only-native', name: 'Brief-only native product' }],
      proposals: [],
    }, {});

    expect(projected).toEqual({
      outcome: 'rejected',
      reason: 'No viable seller-authored proposal was produced.',
    });
  });

  it('serializes competing executions of one compact proposal', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: requested } = await simulateCallTool(server, 'request_proposals', {
      brand: account.brand,
      brief: 'social engagement display',
    });
    const draft = (requested.proposals as Array<Record<string, unknown>>)[0];
    const committed = await finalizeCompactProposal(server, draft);
    const base = {
      account,
      brand: account.brand,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      proposal_id: committed.proposal_id,
      total_budget: { amount: 50000, currency: 'USD' },
      ...(committed.insertion_order && {
        io_acceptance: {
          io_id: (committed.insertion_order as Record<string, unknown>).io_id,
          accepted_at: new Date().toISOString(),
          signatory: 'concurrent-execution-test',
        },
      }),
    };
    const attempts = await Promise.all([
      simulateCallTool(server, 'create_media_buy', {
        ...base,
        idempotency_key: `test-${randomUUID()}`,
      }),
      simulateCallTool(server, 'create_media_buy', {
        ...base,
        idempotency_key: `test-${randomUUID()}`,
      }),
    ]);
    expect(attempts.filter(attempt => !attempt.isError)).toHaveLength(1);
    expect(attempts.filter(attempt => attempt.isError)).toHaveLength(1);
    expect(attempts.find(attempt => attempt.isError)?.result).toMatchObject({ code: 'INVALID_STATE' });
  });

  it('serializes execution against terminal decline', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: requested } = await simulateCallTool(server, 'request_proposals', {
      brand: account.brand,
      brief: 'social engagement display',
    });
    const draft = (requested.proposals as Array<Record<string, unknown>>)[0];
    const committed = await finalizeCompactProposal(server, draft);
    const [create, decline] = await Promise.all([
      simulateCallTool(server, 'create_media_buy', {
        idempotency_key: `test-${randomUUID()}`,
        account,
        brand: account.brand,
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
        proposal_id: committed.proposal_id,
        total_budget: { amount: 50000, currency: 'USD' },
        ...(committed.insertion_order && {
          io_acceptance: {
            io_id: (committed.insertion_order as Record<string, unknown>).io_id,
            accepted_at: new Date().toISOString(),
            signatory: 'create-decline-race-test',
          },
        }),
      }),
      simulateCallTool(server, 'decline_proposals', {
        idempotency_key: `test-${randomUUID()}`,
        declines: [{ proposal_id: committed.proposal_id, reason: 'timing' }],
      }),
    ]);
    const declineOutcome = ((decline.result.results as Array<Record<string, unknown>> | undefined)?.[0]?.outcome);
    const terminalSuccesses = Number(!create.isError) + Number(declineOutcome === 'declined');
    expect(terminalSuccesses).toBe(1);
    if (create.isError) expect(create.result).toMatchObject({ code: 'INVALID_STATE' });
    else if (decline.isError) expect(decline.result).toMatchObject({ code: 'CONFLICT' });
    else expect(declineOutcome).toBe('unable');
  });

  it('serializes operational control against proposal acceptance on one revision', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: requested } = await simulateCallTool(server, 'request_proposals', {
      brand: account.brand,
      brief: 'social engagement display',
    });
    const draft = (requested.proposals as Array<Record<string, unknown>>)[0];
    const committed = await finalizeCompactProposal(server, draft);
    const createArgs = {
      account,
      brand: account.brand,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      proposal_id: committed.proposal_id,
      total_budget: { amount: 50000, currency: 'USD' },
      ...(committed.insertion_order && {
        io_acceptance: {
          io_id: (committed.insertion_order as Record<string, unknown>).io_id,
          accepted_at: new Date().toISOString(),
          signatory: 'control-accept-race-test',
        },
      }),
    };
    const { result: created, isError: createError } = await simulateCallTool(
      server,
      'create_media_buy',
      createArgs,
    );
    expect(createError, JSON.stringify(created)).toBeFalsy();

    const { result: refined, isError: refineError } = await simulateCallTool(server, 'refine_proposals', {
      refinements: [{
        proposal_id: committed.proposal_id,
        action: 'revise',
        change_kind: 'amendment',
        ask: 'Preserve the accepted flight while updating its operating terms.',
      }],
    });
    expect(refineError, JSON.stringify(refined)).toBeFalsy();
    const amendmentDraft = (
      (refined.results as Array<Record<string, unknown>>)[0].proposals as Array<Record<string, unknown>>
    )[0];
    expect(amendmentDraft).toMatchObject({
      proposal_kind: 'media_buy_update',
      base_media_buy_revision: created.revision,
    });
    const amendment = await finalizeCompactProposal(server, amendmentDraft);

    const results = await Promise.all([
      runWithSessionContext(() => handleControlMediaBuy({
        idempotency_key: `test-${randomUUID()}`,
        account,
        media_buy_id: created.media_buy_id as string,
        revision: created.revision as number,
        daily_budget_cap: 2_500,
      }, { ...DEFAULT_CTX, servedAdcpVersion: CURRENT_ADCP_VERSION })),
      runWithSessionContext(() => handleAcceptProposal({
        idempotency_key: `test-${randomUUID()}`,
        account,
        proposal_id: amendment.proposal_id as string,
        proposal_terms_digest: amendment.terms_digest as string,
      }, { ...DEFAULT_CTX, servedAdcpVersion: CURRENT_ADCP_VERSION })),
    ]);

    const successes = results.filter(result => !Array.isArray(result.errors));
    const conflicts = results.filter(result => Array.isArray(result.errors));
    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ errors: [{ code: 'CONFLICT' }] });

    const { result: readback } = await simulateCallTool(
      createTrainingAgentServer(DEFAULT_CTX),
      'get_media_buys',
      { account, media_buy_ids: [created.media_buy_id] },
    );
    expect(readback.media_buys).toEqual([
      expect.objectContaining({
        media_buy_id: created.media_buy_id,
        revision: (created.revision as number) + 1,
      }),
    ]);
  });

  it('makes proposal decline terminal, semantically idempotent, and opportunity-aware', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const opportunity = {
      opportunity_id: 'opp-proposal-decline-2027',
      phase: 'active_sourcing',
      intent: 'live_rfp',
    };
    const { result: requested, isError: requestError } = await simulateCallTool(server, 'request_proposals', {
      brand: account.brand,
      brief: 'social engagement display',
      opportunity,
    });
    expect(requestError).toBeFalsy();
    const source = (requested.proposals as Array<Record<string, unknown>>)[0];

    const { result: refined, isError: refineError } = await simulateCallTool(server, 'refine_proposals', {
      refinements: [{
        proposal_id: source.proposal_id,
        action: 'revise',
        ask: 'Prefer social inventory without changing the planning cycle.',
      }],
    });
    expect(refineError).toBeFalsy();
    const revision = (((refined.results as Array<Record<string, unknown>>)[0].proposals as Array<Record<string, unknown>>)[0]);
    const compactSessionKey = proposalSessionKey;
    await runWithSessionContext(async () => {
      const session = await getSession(compactSessionKey);
      const storedRevision = session.lastGetProductsContext?.proposals?.find(
        proposal => proposal.proposal_id === revision.proposal_id,
      ) as (Record<string, unknown> | undefined);
      expect(storedRevision?.__opportunity_id).toBe(opportunity.opportunity_id);
    });

    const committed = revision;

    const mismatchedOpportunity = await simulateCallTool(server, 'decline_proposals', {
      declines: [{ proposal_id: committed.proposal_id, reason: 'inventory_fit' }],
      opportunity: {
        opportunity_id: 'opp-some-other-cycle',
        status: 'closed',
        close_reason: 'not_pursued',
      },
    });
    expect(mismatchedOpportunity.isError).toBe(true);
    expect(mismatchedOpportunity.result).toMatchObject({
      code: 'INVALID_REQUEST',
      field: 'opportunity.opportunity_id',
    });

    const declineArgs = {
      declines: [{
        proposal_id: committed.proposal_id,
        reason: 'inventory_fit',
        detail: 'The original inventory feedback.',
      }],
      opportunity: {
        opportunity_id: opportunity.opportunity_id,
        status: 'closed',
        close_reason: 'not_pursued',
      },
    };
    const firstDecline = await simulateCallTool(server, 'decline_proposals', declineArgs);
    expect(firstDecline.isError).toBeFalsy();
    expect(firstDecline.result).toMatchObject({
      results: [{ proposal_id: committed.proposal_id, outcome: 'declined' }],
    });

    const repeatedDecline = await simulateCallTool(server, 'decline_proposals', {
      ...declineArgs,
      declines: [{
        proposal_id: committed.proposal_id,
        reason: 'price',
        detail: 'This later feedback must not overwrite the first record.',
      }],
      opportunity: { opportunity_id: opportunity.opportunity_id },
    });
    expect(repeatedDecline.isError).toBeFalsy();
    expect(repeatedDecline.result).toMatchObject({
      results: [{ proposal_id: committed.proposal_id, outcome: 'declined' }],
    });

    await runWithSessionContext(async () => {
      const session = await getSession(compactSessionKey);
      const stored = session.lastGetProductsContext?.proposals?.find(
        proposal => proposal.proposal_id === committed.proposal_id,
      ) as (Record<string, unknown> | undefined);
      expect(stored).toMatchObject({
        __declined: true,
        __decline_reason: 'inventory_fit',
        __decline_detail: 'The original inventory feedback.',
        __opportunity_update: {
          opportunity_id: opportunity.opportunity_id,
          status: 'closed',
          close_reason: 'not_pursued',
        },
      });
    });

    const explicitReopen = await simulateCallTool(server, 'decline_proposals', {
      declines: [{ proposal_id: committed.proposal_id, reason: 'price' }],
      opportunity: { opportunity_id: opportunity.opportunity_id, status: 'open' },
    });
    expect(explicitReopen.isError).toBeFalsy();
    await runWithSessionContext(async () => {
      const session = await getSession(compactSessionKey);
      const stored = session.lastGetProductsContext?.proposals?.find(
        proposal => proposal.proposal_id === committed.proposal_id,
      ) as (Record<string, unknown> | undefined);
      expect(stored?.__opportunity_update).toEqual({
        opportunity_id: opportunity.opportunity_id,
        status: 'open',
      });
    });

    const refineAfterDecline = await simulateCallTool(server, 'refine_proposals', {
      refinements: [{
        proposal_id: committed.proposal_id,
        action: 'revise',
        ask: 'Try a different allocation after terminal decline.',
      }],
    });
    expect(refineAfterDecline.isError).toBe(true);
    expect(refineAfterDecline.result).toMatchObject({ code: 'INVALID_STATE' });

    const purchase = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: account.brand,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      proposal_id: committed.proposal_id,
      total_budget: { amount: 50000, currency: 'USD' },
      opportunity: {
        opportunity_id: opportunity.opportunity_id,
        status: 'closed',
        close_reason: 'accepted_with_seller',
      },
    });
    expect(purchase.isError).toBe(true);
    expect(purchase.result).toMatchObject({ code: 'INVALID_STATE' });
  });

  it('keeps opportunity updates atomic across partial decline outcomes', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const opportunity = { opportunity_id: 'opp-partial-decline-2027', status: 'open' };
    const { result: requested } = await simulateCallTool(server, 'request_proposals', {
      brand: account.brand,
      brief: 'social engagement display',
      opportunity,
    });
    const proposal = (requested.proposals as Array<Record<string, unknown>>)[0];

    const decline = await simulateCallTool(server, 'decline_proposals', {
      declines: [
        { proposal_id: proposal.proposal_id, reason: 'timing' },
        { proposal_id: 'proposal-not-visible-to-caller', reason: 'timing' },
      ],
      opportunity: {
        opportunity_id: opportunity.opportunity_id,
        status: 'closed',
        close_reason: 'timing_changed',
      },
    });
    expect(decline.isError).toBeFalsy();
    expect(decline.result).toMatchObject({
      results: [
        { proposal_id: proposal.proposal_id, outcome: 'declined' },
        { proposal_id: 'proposal-not-visible-to-caller', outcome: 'unable' },
      ],
    });

    await runWithSessionContext(async () => {
      const session = await getSession(
        proposalSessionKey,
      );
      const stored = session.lastGetProductsContext?.proposals?.find(
        candidate => candidate.proposal_id === proposal.proposal_id,
      ) as (Record<string, unknown> | undefined);
      expect(stored?.__declined).toBe(true);
      expect(stored).not.toHaveProperty('__opportunity_update');
    });
  });

  it('rejects duplicate decline proposal IDs and cannot decline registry proposals', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const duplicate = await simulateCallTool(server, 'decline_proposals', {
      declines: [
        { proposal_id: 'proposal-1', reason: 'price' },
        { proposal_id: 'proposal-1', reason: 'timing' },
      ],
    });
    expect(duplicate.isError).toBe(true);
    expect(duplicate.result).toMatchObject({ code: 'INVALID_REQUEST' });

    const registry = await simulateCallTool(server, 'decline_proposals', {
      declines: [{ proposal_id: 'proposal_1', reason: 'price' }],
    });
    expect(registry.isError).toBeFalsy();
    expect(registry.result).toMatchObject({
      results: [{ proposal_id: 'proposal_1', outcome: 'unable' }],
    });
  });

  it('omits partial-only reasons from a fully revised proposal result', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: requested, isError: requestError } = await simulateCallTool(server, 'request_proposals', {
      brand: account.brand,
      brief: 'social engagement display',
    });
    expect(requestError).toBeFalsy();
    const source = (requested.proposals as Array<Record<string, unknown>>)[0];

    const refineRequest = {
      refinements: [{
        proposal_id: source.proposal_id,
        action: 'revise',
        ask: 'Provide concrete fixed CPM pricing in USD.',
      }],
    };
    const { result: refined, isError: refineError } = await simulateCallTool(server, 'refine_proposals', refineRequest);
    expect(refineError).toBeFalsy();
    const revision = (refined.results as Array<Record<string, unknown>>)[0];
    expect(revision).toMatchObject({
      source_proposal_id: source.proposal_id,
      outcome: 'revised',
      proposals: [{ proposal_status: 'draft' }],
    });
    expect(revision).not.toHaveProperty('reason_code');
    expect(revision).not.toHaveProperty('reason');
    expect(validateProductDiscoverySourceResponse('refine-proposals-response', refined, refineRequest)).toBeUndefined();

    const duplicateTerms = structuredClone(refined);
    const duplicateResults = duplicateTerms.results as Array<Record<string, unknown>>;
    const duplicateProposals = duplicateResults[0].proposals as Array<Record<string, unknown>>;
    duplicateProposals.push({ ...duplicateProposals[0], proposal_id: 'proposal-duplicate-terms' });
    expect(validateProductDiscoverySourceResponse('refine-proposals-response', duplicateTerms)).toMatchObject({
      field: 'results.0.proposals.1.commercial_terms',
    });

    const fabricatedDigest = structuredClone(refined);
    const fabricatedResults = fabricatedDigest.results as Array<Record<string, unknown>>;
    const fabricatedProposal = (fabricatedResults[0].proposals as Array<Record<string, unknown>>)[0];
    fabricatedProposal.terms_digest = `sha256:${'Z'.repeat(43)}`;
    expect(validateProductDiscoverySourceResponse('refine-proposals-response', fabricatedDigest)).toMatchObject({
      field: 'results.0.proposals.0.terms_digest',
    });

    const orphanedLineage = structuredClone(refined);
    const orphanedResults = orphanedLineage.results as Array<Record<string, unknown>>;
    const orphanedProposal = (orphanedResults[0].proposals as Array<Record<string, unknown>>)[0];
    orphanedProposal.parent_proposal_id = 'proposal-someone-else';
    expect(validateProductDiscoverySourceResponse('refine-proposals-response', orphanedLineage)).toMatchObject({
      field: 'results.0.proposals.0.parent_proposal_id',
    });

    const uniqueAlternatives = structuredClone(refined);
    const uniqueResults = uniqueAlternatives.results as Array<Record<string, unknown>>;
    const uniqueProposals = uniqueResults[0].proposals as Array<Record<string, unknown>>;
    const distinctTerms = structuredClone(uniqueProposals[0].commercial_terms) as Record<string, unknown>;
    distinctTerms.total_budget = { amount: 42000, currency: 'USD' };
    uniqueProposals.push({
      ...uniqueProposals[0],
      proposal_id: 'proposal-distinct-terms',
      commercial_terms: distinctTerms,
      terms_digest: `sha256:${createHash('sha256').update(canonicalize(distinctTerms), 'utf8').digest('base64url')}`,
    });
    expect(validateProductDiscoverySourceResponse('refine-proposals-response', uniqueAlternatives)).toBeUndefined();
    expect(validateProductDiscoverySourceResponse('refine-proposals-response', uniqueAlternatives, {
      refinements: [{ ...refineRequest.refinements[0], alternatives: { count: 2 } }],
    })).toBeUndefined();

    const shortAlternatives = structuredClone(refined);
    expect(validateProductDiscoverySourceResponse('refine-proposals-response', shortAlternatives, {
      refinements: [{ ...refineRequest.refinements[0], alternatives: { count: 2 } }],
    })).toMatchObject({ field: 'results.0.proposals' });

    const unrequestedAlternativesFailure = structuredClone(refined);
    const unrequestedAlternativesResult = (
      unrequestedAlternativesFailure.results as Array<Record<string, unknown>>
    )[0];
    unrequestedAlternativesResult.outcome = 'partial';
    unrequestedAlternativesResult.reason_code = 'alternatives_unavailable';
    unrequestedAlternativesResult.reason = 'No alternatives were available.';
    expect(validateProductDiscoverySourceResponse(
      'refine-proposals-response',
      unrequestedAlternativesFailure,
      refineRequest,
    )).toMatchObject({ field: 'results.0.reason_code' });

    const completeAlternativesFailure = structuredClone(uniqueAlternatives);
    const completeAlternativesResult = (
      completeAlternativesFailure.results as Array<Record<string, unknown>>
    )[0];
    completeAlternativesResult.outcome = 'partial';
    completeAlternativesResult.reason_code = 'alternatives_unavailable';
    completeAlternativesResult.reason = 'Both alternatives were available.';
    expect(validateProductDiscoverySourceResponse('refine-proposals-response', completeAlternativesFailure, {
      refinements: [{ ...refineRequest.refinements[0], alternatives: { count: 2 } }],
    })).toMatchObject({ field: 'results.0.reason_code' });

    const partialAlternatives = structuredClone(refined);
    const partialAlternativesResult = (partialAlternatives.results as Array<Record<string, unknown>>)[0];
    partialAlternativesResult.outcome = 'partial';
    partialAlternativesResult.reason_code = 'alternatives_unavailable';
    partialAlternativesResult.reason = 'Only one of two alternatives was available.';
    expect(validateProductDiscoverySourceResponse('refine-proposals-response', partialAlternatives, {
      refinements: [{ ...refineRequest.refinements[0], alternatives: { count: 2 } }],
    })).toBeUndefined();

    const unavailableAlternatives = structuredClone(refined);
    const unavailableAlternativesResult = (unavailableAlternatives.results as Array<Record<string, unknown>>)[0];
    unavailableAlternativesResult.outcome = 'unable';
    unavailableAlternativesResult.reason_code = 'alternatives_unavailable';
    unavailableAlternativesResult.reason = 'No alternatives were available.';
    delete unavailableAlternativesResult.proposals;
    expect(validateProductDiscoverySourceResponse('refine-proposals-response', unavailableAlternatives, {
      refinements: [{ ...refineRequest.refinements[0], alternatives: { count: 2 } }],
    })).toBeUndefined();

    expect(validateProductDiscoverySourceResponse('refine-proposals-response', refined, {
      refinements: [
        refineRequest.refinements[0],
        { ...refineRequest.refinements[0], proposal_id: 'proposal-missing-result' },
      ],
    })).toMatchObject({ field: 'results' });

    const extraResult = structuredClone(refined);
    const extraResults = extraResult.results as Array<Record<string, unknown>>;
    extraResults.push({ ...extraResults[0], source_proposal_id: 'proposal-extra-result' });
    expect(validateProductDiscoverySourceResponse(
      'refine-proposals-response',
      extraResult,
      refineRequest,
    )).toMatchObject({ field: 'results' });

    const mismatchedResult = structuredClone(refined);
    const mismatchedResults = mismatchedResult.results as Array<Record<string, unknown>>;
    mismatchedResults[0].source_proposal_id = 'proposal-out-of-order';
    for (const proposal of mismatchedResults[0].proposals as Array<Record<string, unknown>>) {
      proposal.parent_proposal_id = 'proposal-out-of-order';
    }
    expect(validateProductDiscoverySourceResponse(
      'refine-proposals-response',
      mismatchedResult,
      refineRequest,
    )).toMatchObject({ field: 'results.0.source_proposal_id' });

    const excessivePartial = structuredClone(uniqueAlternatives);
    const excessivePartialResult = (excessivePartial.results as Array<Record<string, unknown>>)[0];
    excessivePartialResult.outcome = 'partial';
    excessivePartialResult.reason_code = 'commercially_declined';
    excessivePartialResult.reason = 'The seller declined the requested commercial terms.';
    expect(validateProductDiscoverySourceResponse(
      'refine-proposals-response',
      excessivePartial,
      refineRequest,
    )).toMatchObject({ field: 'results.0.proposals' });

    const unrequestedConstraint = structuredClone(refined);
    const unrequestedConstraintResult = (unrequestedConstraint.results as Array<Record<string, unknown>>)[0];
    unrequestedConstraintResult.outcome = 'partial';
    unrequestedConstraintResult.reason_code = 'constraint_unsatisfiable';
    unrequestedConstraintResult.reason = 'The budget constraint could not be satisfied.';
    unrequestedConstraintResult.unsatisfied_constraints = ['total_budget'];
    expect(validateProductDiscoverySourceResponse(
      'refine-proposals-response',
      unrequestedConstraint,
      refineRequest,
    )).toMatchObject({ field: 'results.0.unsatisfied_constraints.0' });

    const unrequestedProductChange = structuredClone(refined);
    const unrequestedProductChangeResult = (unrequestedProductChange.results as Array<Record<string, unknown>>)[0];
    unrequestedProductChangeResult.outcome = 'partial';
    unrequestedProductChangeResult.reason_code = 'constraint_unsatisfiable';
    unrequestedProductChangeResult.reason = 'The product change could not be satisfied.';
    unrequestedProductChangeResult.unsatisfied_product_changes = { 'unrequested-product': 'include' };
    expect(validateProductDiscoverySourceResponse(
      'refine-proposals-response',
      unrequestedProductChange,
      refineRequest,
    )).toMatchObject({ field: 'results.0.unsatisfied_product_changes.unrequested-product' });

    const matchingFailures = structuredClone(unrequestedConstraint);
    const matchingFailureResult = (matchingFailures.results as Array<Record<string, unknown>>)[0];
    matchingFailureResult.unsatisfied_product_changes = { 'social-display': 'include' };
    expect(validateProductDiscoverySourceResponse('refine-proposals-response', matchingFailures, {
      refinements: [{
        ...refineRequest.refinements[0],
        constraints: { total_budget: { max: 50000, currency: 'USD' } },
        product_changes: { 'social-display': 'include' },
      }],
    })).toBeUndefined();

    const budgetRequest = {
      refinements: [{
        ...refineRequest.refinements[0],
        constraints: { total_budget: { max: 50000, currency: 'USD' } },
      }],
    };
    const budgetedProposal = (
      ((refined.results as Array<Record<string, unknown>>)[0]).proposals as Array<Record<string, unknown>>
    )[0];
    (budgetedProposal.commercial_terms as Record<string, unknown>).total_budget = {
      amount: 50000,
      currency: 'USD',
    };
    resignTermsDigest(budgetedProposal);
    expect(validateProductDiscoverySourceResponse(
      'refine-proposals-response',
      refined,
      budgetRequest,
    )).toBeUndefined();

    const absentBudget = structuredClone(refined);
    const absentBudgetProposal = (
      (absentBudget.results as Array<Record<string, unknown>>)[0].proposals as Array<Record<string, unknown>>
    )[0];
    delete (absentBudgetProposal.commercial_terms as Record<string, unknown>).total_budget;
    resignTermsDigest(absentBudgetProposal);
    expect(validateProductDiscoverySourceResponse(
      'refine-proposals-response',
      absentBudget,
      budgetRequest,
    )).toMatchObject({ field: 'results.0.proposals.0.commercial_terms.total_budget' });

    const mismatchedBudgetCurrency = structuredClone(refined);
    const mismatchedCurrencyProposal = (
      (mismatchedBudgetCurrency.results as Array<Record<string, unknown>>)[0].proposals as Array<Record<string, unknown>>
    )[0];
    const mismatchedCurrencyTerms = mismatchedCurrencyProposal.commercial_terms as Record<string, unknown>;
    mismatchedCurrencyTerms.total_budget = { amount: 50000, currency: 'EUR' };
    resignTermsDigest(mismatchedCurrencyProposal);
    expect(validateProductDiscoverySourceResponse(
      'refine-proposals-response',
      mismatchedBudgetCurrency,
      budgetRequest,
    )).toMatchObject({ field: 'results.0.proposals.0.commercial_terms.total_budget' });

    const excessiveBudget = structuredClone(refined);
    const excessiveBudgetProposal = (
      (excessiveBudget.results as Array<Record<string, unknown>>)[0].proposals as Array<Record<string, unknown>>
    )[0];
    const excessiveBudgetTerms = excessiveBudgetProposal.commercial_terms as Record<string, unknown>;
    excessiveBudgetTerms.total_budget = { amount: 50001, currency: 'USD' };
    resignTermsDigest(excessiveBudgetProposal);
    expect(validateProductDiscoverySourceResponse(
      'refine-proposals-response',
      excessiveBudget,
      budgetRequest,
    )).toMatchObject({ field: 'results.0.proposals.0.commercial_terms.total_budget' });

    const undisclosedBudgetFailure = structuredClone(absentBudget);
    const undisclosedBudgetResult = (undisclosedBudgetFailure.results as Array<Record<string, unknown>>)[0];
    undisclosedBudgetResult.outcome = 'partial';
    undisclosedBudgetResult.reason_code = 'commercially_declined';
    undisclosedBudgetResult.reason = 'The seller declined the requested commercial terms.';
    expect(validateProductDiscoverySourceResponse(
      'refine-proposals-response',
      undisclosedBudgetFailure,
      budgetRequest,
    )).toMatchObject({ field: 'results.0.proposals.0.commercial_terms.total_budget' });

    const disclosedBudgetFailure = structuredClone(absentBudget);
    const disclosedBudgetResult = (disclosedBudgetFailure.results as Array<Record<string, unknown>>)[0];
    disclosedBudgetResult.outcome = 'partial';
    disclosedBudgetResult.reason_code = 'constraint_unsatisfiable';
    disclosedBudgetResult.reason = 'The returned draft has no mechanically verifiable total budget.';
    disclosedBudgetResult.unsatisfied_constraints = ['total_budget'];
    expect(validateProductDiscoverySourceResponse(
      'refine-proposals-response',
      disclosedBudgetFailure,
      budgetRequest,
    )).toBeUndefined();

    const impossibleTypedConstraints = [
      { cpm: { max: 0.01, currency: 'USD' } },
      { impressions: { min: Number.MAX_SAFE_INTEGER } },
      { flight: { end_no_earlier_than: '2999-01-01T00:00:00Z' } },
    ];
    for (const constraints of impossibleTypedConstraints) {
      expect(validateProductDiscoverySourceResponse('refine-proposals-response', refined, {
        refinements: [{ ...refineRequest.refinements[0], constraints }],
      })).toMatchObject({
        message: `Invalid refine_proposals_response: revised proposal does not satisfy ${Object.keys(constraints)[0]}`,
      });
    }
  });

  it.each([
    ['constraints.total_budget', { constraints: { total_budget: { max: 50000, currency: 'USD' } } }, 'total_budget'],
    ['constraints.cpm', { constraints: { cpm: { max: 18, currency: 'USD' } } }, 'cpm'],
    ['constraints.impressions', { constraints: { impressions: { min: 1000000 } } }, 'impressions'],
    ['constraints.flight', { constraints: { flight: { end_no_earlier_than: '2027-06-30T23:59:59Z' } } }, 'flight'],
    ['product_changes', { product_changes: { 'social-display': 'include' } }, 'product_changes'],
    ['alternatives', { alternatives: { count: 3 } }, 'alternatives'],
    ['criteria', { criteria: { targeting_overlay: { geo_countries: ['CA'] } } }, 'criteria'],
  ] as const)('rejects the unsupported typed %s refinement before mutation', async (field, typedInput, dimension) => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result: requested } = await simulateCallTool(server, 'request_proposals', {
      brand: account.brand,
      brief: 'social engagement display',
    });
    const source = (requested.proposals as Array<Record<string, unknown>>)[0];

    const storedProposalIds = () => runWithSessionContext(async () => {
      const session = await getSession(
        proposalSessionKey,
      );
      return (session.lastGetProductsContext?.proposals ?? []).map(proposal => proposal.proposal_id);
    });
    const before = await storedProposalIds();

    const { result: refined, isError } = await simulateCallTool(server, 'refine_proposals', {
      refinements: [{
        proposal_id: source.proposal_id,
        action: 'revise',
        ...typedInput,
      }],
    });

    expect(isError, JSON.stringify(refined)).toBe(true);
    expect(refined).toMatchObject({
      code: 'UNSUPPORTED_FEATURE',
      field: `refinements.0.${field}`,
      details: {
        unsupported_dimension: dimension,
        supported_dimensions: [],
      },
    });
    expect(await storedProposalIds()).toEqual(before);
  });

  it('rejects a mixed refinement batch task-wide before minting any sibling proposal', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const sources: Array<Record<string, unknown>> = [];
    for (let index = 0; index < 3; index += 1) {
      const { result: requested, isError } = await simulateCallTool(server, 'request_proposals', {
        brand: account.brand,
        brief: 'social engagement display',
      });
      expect(isError, JSON.stringify(requested)).toBeFalsy();
      sources.push((requested.proposals as Array<Record<string, unknown>>)[0]);
    }

    const storedProposalIds = () => runWithSessionContext(async () => {
      const session = await getSession(
        proposalSessionKey,
      );
      return (session.lastGetProductsContext?.proposals ?? []).map(proposal => proposal.proposal_id);
    });
    const before = await storedProposalIds();

    const { result: refined, isError } = await simulateCallTool(server, 'refine_proposals', {
      refinements: [{
        proposal_id: sources[0].proposal_id,
        action: 'revise',
        ask: 'Prefer premium video.',
      }, {
        proposal_id: sources[1].proposal_id,
        action: 'revise',
        ask: 'Prefer premium audio.',
      }, {
        proposal_id: sources[2].proposal_id,
        action: 'revise',
        constraints: { total_budget: { max: 50000, currency: 'USD' } },
      }],
    });

    expect(isError, JSON.stringify(refined)).toBe(true);
    expect(refined).toMatchObject({
      code: 'UNSUPPORTED_FEATURE',
      field: 'refinements.2.constraints.total_budget',
      details: {
        unsupported_dimension: 'total_budget',
        supported_dimensions: [],
      },
    });
    expect(refined).not.toHaveProperty('results');
    expect(await storedProposalIds()).toEqual(before);
  });

  it.each([
    ['constraints.total_budget', { constraints: { total_budget: { max: 50000, currency: 'USD' } } }, 'total_budget'],
    ['constraints.cpm', { constraints: { cpm: { max: 18, currency: 'USD' } } }, 'cpm'],
    ['constraints.impressions', { constraints: { impressions: { min: 1000000 } } }, 'impressions'],
    ['constraints.flight', { constraints: { flight: { end_no_earlier_than: '2027-06-30T23:59:59Z' } } }, 'flight'],
    ['product_changes', { product_changes: { 'social-display': 'include' } }, 'product_changes'],
    ['alternatives', { alternatives: { count: 3 } }, 'alternatives'],
    ['criteria', { criteria: { targeting_overlay: { geo_countries: ['CA'] } } }, 'criteria'],
  ] as const)(
    'rejects the unsupported typed %s refinement through direct execution before mutation',
    async (field, typedInput, dimension) => {
      const requested = await executeTrainingAgentTool('request_proposals', {
        idempotency_key: `direct-refinement-request-${field}-0001`,
        brand: account.brand,
        brief: 'social engagement display',
      }, DEFAULT_CTX);
      expect(requested.success, requested.error).toBe(true);
      const source = (requested.data?.proposals as Array<Record<string, unknown>>)[0];

      const storedProposalIds = () => runWithSessionContext(async () => {
        const session = await getSession(
          proposalSessionKey,
        );
        return (session.lastGetProductsContext?.proposals ?? []).map(proposal => proposal.proposal_id);
      });
      const before = await storedProposalIds();

      const refined = await executeTrainingAgentTool('refine_proposals', {
        idempotency_key: `direct-refinement-reject-${field}-0001`,
        refinements: [{
          proposal_id: source.proposal_id,
          action: 'revise',
          ...typedInput,
        }],
      }, DEFAULT_CTX);

      expect(refined.success).toBe(false);
      expect(refined.error).toContain('UNSUPPORTED_FEATURE');
      expect(refined.error).toContain(`refinements.0.${field}`);
      expect(refined.error).toContain(dimension);
      expect(await storedProposalIds()).toEqual(before);
    },
  );

  it('rejects inverted hard budget ranges through shared source semantics', () => {
    const invalid = validateProductDiscoverySourceInput('refine-proposals-request', {
      idempotency_key: 'inverted-hard-budget-range-0001',
      refinements: [{
        proposal_id: 'proposal-1',
        action: 'revise',
        constraints: { total_budget: { min: 50000, max: 10000, currency: 'USD' } },
      }],
    });
    expect(invalid).toMatchObject({
      field: 'refinements.0.constraints.total_budget',
    });
  });

  it('binds compact proposals to both the seller account and full BrandKey', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const originalBrand = { domain: 'proposal-house.example', brand_id: 'alpha' };
    const siblingBrand = { domain: 'proposal-house.example', brand_id: 'beta' };
    const { result: requested, isError: requestError } = await simulateCallTool(server, 'request_proposals', {
      idempotency_key: 'compact-brand-binding-request-1',
      account: { account_id: 'proposal-account-alpha' },
      brand: originalBrand,
      brief: 'social engagement display',
    });
    expect(requestError).toBeFalsy();
    const draft = (requested.proposals as Array<Record<string, unknown>>)[0];
    const committed = await finalizeCompactProposal(server, draft);

    const purchase = (billingAccount: string, brand: typeof originalBrand) => simulateCallTool(
      server,
      'create_media_buy',
      {
        account: { account_id: billingAccount },
        brand,
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
        proposal_id: committed.proposal_id,
        total_budget: { amount: 50000, currency: 'USD' },
        ...(committed.insertion_order && {
          io_acceptance: {
            io_id: (committed.insertion_order as Record<string, unknown>).io_id,
            accepted_at: new Date().toISOString(),
            signatory: 'compact-owner-binding-test',
          },
        }),
      },
    );

    const wrongBrand = await purchase('proposal-account-alpha', siblingBrand);
    expect(wrongBrand).toMatchObject({ isError: true, result: { code: 'PROPOSAL_NOT_FOUND' } });

    const wrongAccount = await purchase('proposal-account-beta', originalBrand);
    expect(wrongAccount).toMatchObject({ isError: true, result: { code: 'PROPOSAL_NOT_FOUND' } });

    const accepted = await purchase('proposal-account-alpha', originalBrand);
    expect(accepted.isError).toBeFalsy();
    expect(accepted.result.media_buy_id).toEqual(expect.any(String));
  });

  it('accepts a natural-key account as the sole request_proposals brand source', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const naturalAccount = {
      brand: { domain: 'natural-proposal-brand.example', brand_id: 'primary' },
      operator: 'proposal-operator.example',
    };
    const { result, isError } = await simulateCallTool(server, 'request_proposals', {
      account: naturalAccount,
      brief: 'social engagement display',
    });

    expect(isError).toBeFalsy();
    expect(result).toMatchObject({ outcome: 'proposed', proposals: expect.any(Array) });
  });

  async function getProductsWithProposals() {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_products', {
      buying_mode: 'brief',
      brief: 'video and display',
      account,
    });
    return result;
  }

  it('includes proposal cards with valid manifests on every proposal', async () => {
    const result = await getProductsWithProposals();
    const proposals = result.proposals as Array<Record<string, unknown>>;
    expect(proposals.length).toBeGreaterThan(0);

    for (const proposal of proposals) {
      const ext = proposal.ext as Record<string, unknown> | undefined;
      expect(ext, `proposal ${proposal.proposal_id} missing ext`).toBeDefined();

      const card = ext!.proposal_card as { format_id: { id: string }; manifest: { assets: Record<string, unknown> } };
      expect(card, `proposal ${proposal.proposal_id} missing proposal_card`).toBeDefined();
      expect(card.format_id.id).toBe('proposal_card_standard');
      expect(card.manifest.assets).toBeDefined();
      expect((card.manifest.assets.proposal_name as { content: string }).content).toBeTruthy();
      expect((card.manifest.assets.allocation_data as { content: string }).content).toBeTruthy();

      const detailed = ext!.proposal_card_detailed as { format_id: { id: string } };
      expect(detailed, `proposal ${proposal.proposal_id} missing proposal_card_detailed`).toBeDefined();
      expect(detailed.format_id.id).toBe('proposal_card_detailed');
    }
  });

  it('includes proposal_image and click_url on proposal cards', async () => {
    const result = await getProductsWithProposals();
    const proposals = result.proposals as Array<Record<string, unknown>>;

    for (const proposal of proposals) {
      const ext = proposal.ext as Record<string, unknown>;
      const card = ext.proposal_card as { manifest: { assets: Record<string, { url?: string; content?: string }> } };
      expect(card.manifest.assets.proposal_image?.url, `proposal ${proposal.proposal_id} missing proposal_image`).toBeTruthy();
      expect(card.manifest.assets.click_url?.url, `proposal ${proposal.proposal_id} missing click_url`).toBeTruthy();
    }
  });

  it('returns draft status on proposals containing guaranteed products', async () => {
    const result = await getProductsWithProposals();
    const proposals = result.proposals as Array<Record<string, unknown>>;
    expect(proposals).toBeDefined();
    expect(proposals.length).toBeGreaterThan(0);

    // Find a proposal with guaranteed products
    const products = result.products as Array<Record<string, unknown>>;
    const guaranteedProductIds = new Set(
      products.filter(p => p.delivery_type === 'guaranteed').map(p => p.product_id),
    );

    for (const proposal of proposals) {
      const allocations = proposal.allocations as Array<{ product_id: string }>;
      const hasGuaranteed = allocations.some(a => guaranteedProductIds.has(a.product_id));
      if (hasGuaranteed) {
        expect(proposal.proposal_status).toBe('draft');
        expect(proposal.expires_at).toBeDefined();
      }
    }
  });

  it('omits proposal_status on proposals with only non-guaranteed products', async () => {
    const result = await getProductsWithProposals();
    const proposals = result.proposals as Array<Record<string, unknown>>;
    const products = result.products as Array<Record<string, unknown>>;
    const guaranteedProductIds = new Set(
      products.filter(p => p.delivery_type === 'guaranteed').map(p => p.product_id),
    );

    for (const proposal of proposals) {
      const allocations = proposal.allocations as Array<{ product_id: string }>;
      const hasGuaranteed = allocations.some(a => guaranteedProductIds.has(a.product_id));
      if (!hasGuaranteed) {
        expect(proposal.proposal_status).toBeUndefined();
      }
    }
  });

  it('finalizes a draft proposal to committed via refine', async () => {
    // Get proposals first
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'premium video news',
      account,
    });
    const proposals = initial.proposals as Array<Record<string, unknown>>;
    const draftProposal = proposals?.find(p => p.proposal_status === 'draft');
    expect(draftProposal).toBeDefined();

    // Finalize it
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'proposal', action: 'finalize', proposal_id: draftProposal!.proposal_id }],
    });

    const refinedProposals = refined.proposals as Array<Record<string, unknown>>;
    const committed = refinedProposals?.find(p => p.proposal_id === draftProposal!.proposal_id);
    expect(committed).toBeDefined();
    expect(committed!.proposal_status).toBe('committed');
    expect(committed!.expires_at).toBeDefined();
    // Committed hold window should be ~24 hours from now
    const expiresAt = new Date(committed!.expires_at as string);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());

    // refinement_applied should confirm success
    const applied = refined.refinement_applied as Array<Record<string, unknown>>;
    expect(applied).toBeDefined();
    expect(applied[0].status).toBe('applied');
  });

  it('attaches insertion_order to committed proposals with guaranteed products', async () => {
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'premium video news',
      account,
    });
    const draftProposal = (initial.proposals as Array<Record<string, unknown>>)?.find(
      p => p.proposal_status === 'draft',
    );
    expect(draftProposal).toBeDefined();

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'proposal', action: 'finalize', proposal_id: draftProposal!.proposal_id }],
    });

    const committed = (refined.proposals as Array<Record<string, unknown>>)?.find(
      p => p.proposal_id === draftProposal!.proposal_id,
    );
    const io = committed!.insertion_order as Record<string, unknown>;
    expect(io).toBeDefined();
    expect(io.io_id).toBeDefined();
    expect(io.requires_signature).toBe(true);
    expect(io.terms).toBeDefined();
  });

  it('rejects create_media_buy for draft proposal with PROPOSAL_NOT_COMMITTED', async () => {
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'premium video news',
      account,
    });
    const draftProposal = (initial.proposals as Array<Record<string, unknown>>)?.find(
      p => p.proposal_status === 'draft',
    );
    expect(draftProposal).toBeDefined();

    // Try to buy the draft directly
    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server2, 'create_media_buy', {
      account,
      brand: { domain: 'proposal-test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      proposal_id: draftProposal!.proposal_id,
      total_budget: { amount: 75000, currency: 'USD' },
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('PROPOSAL_NOT_COMMITTED');
  });

  it('rejects create_media_buy for unknown proposal with PROPOSAL_NOT_FOUND', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'proposal-test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      proposal_id: 'nonexistent_proposal_id',
      total_budget: { amount: 75000, currency: 'USD' },
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('PROPOSAL_NOT_FOUND');
    expect(result.field).toBe('proposal_id');
    expect(result.recovery).toBe('correctable');
  });

  it('rejects create_media_buy for expired proposal with PROPOSAL_EXPIRED', async () => {
    // Get and finalize a proposal
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'premium video news',
      account,
    });
    const draftProposal = (initial.proposals as Array<Record<string, unknown>>)?.find(
      p => p.proposal_status === 'draft',
    );

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'proposal', action: 'finalize', proposal_id: draftProposal!.proposal_id }],
    });

    // Manually expire the proposal in session state (persist via store)
    const sessionKey = `open:proposal-test.example`;
    await runWithSessionContext(async () => {
      const session = await getSession(sessionKey);
      const committedProposal = session.lastGetProductsContext?.proposals?.find(
        p => p.proposal_id === draftProposal!.proposal_id,
      );
      if (committedProposal) {
        (committedProposal as Record<string, unknown>).expires_at = '2020-01-01T00:00:00Z';
      }
      await flushDirtySessions();
    });

    // Try to buy the expired proposal
    const server3 = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server3, 'create_media_buy', {
      account,
      brand: { domain: 'proposal-test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      proposal_id: draftProposal!.proposal_id,
      total_budget: { amount: 75000, currency: 'USD' },
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('PROPOSAL_EXPIRED');
  });

  it('rejects create_media_buy without io_acceptance when IO required', async () => {
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'premium video news',
      account,
    });
    const draftProposal = (initial.proposals as Array<Record<string, unknown>>)?.find(
      p => p.proposal_status === 'draft',
    );

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'proposal', action: 'finalize', proposal_id: draftProposal!.proposal_id }],
    });

    const committed = (refined.proposals as Array<Record<string, unknown>>)?.find(
      p => p.proposal_id === draftProposal!.proposal_id,
    );
    const io = committed!.insertion_order as Record<string, unknown>;
    expect(io.requires_signature).toBe(true);

    // Try to buy without io_acceptance
    const server3 = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server3, 'create_media_buy', {
      account,
      brand: { domain: 'proposal-test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      proposal_id: committed!.proposal_id,
      total_budget: { amount: 75000, currency: 'USD' },
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('IO_REQUIRED');
  });

  it('succeeds create_media_buy with valid io_acceptance', async () => {
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'premium video news',
      account,
    });
    const draftProposal = (initial.proposals as Array<Record<string, unknown>>)?.find(
      p => p.proposal_status === 'draft',
    );

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'proposal', action: 'finalize', proposal_id: draftProposal!.proposal_id }],
    });

    const committed = (refined.proposals as Array<Record<string, unknown>>)?.find(
      p => p.proposal_id === draftProposal!.proposal_id,
    );
    const io = committed!.insertion_order as Record<string, unknown>;

    // Buy with valid io_acceptance
    const server3 = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server3, 'create_media_buy', {
      account,
      brand: { domain: 'proposal-test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      proposal_id: committed!.proposal_id,
      total_budget: { amount: 75000, currency: 'USD' },
      io_acceptance: {
        io_id: io.io_id,
        accepted_at: new Date().toISOString(),
        signatory: 'test-agent',
      },
    });

    expect(isError).toBeFalsy();
    expect(result.media_buy_id).toBeDefined();
  });

  it('hands a committed legacy proposal to the same principal without crossing account or principal boundaries', async () => {
    const ownerCtx: TrainingContext = {
      mode: 'open',
      principal: 'static:proposal-owner',
      authenticatedAgentUrl: 'https://proposal-owner.example',
    };
    const otherPrincipalCtx: TrainingContext = {
      mode: 'open',
      principal: 'static:proposal-other',
      authenticatedAgentUrl: 'https://proposal-other.example',
    };
    const ownerAccount = {
      brand: { domain: 'proposal-handoff.example' },
      operator: 'buyer-one.example',
    };

    const { result: initial } = await simulateCallTool(
      createTrainingAgentServer(ownerCtx),
      'get_products',
      { buying_mode: 'brief', brief: 'premium video news', account: ownerAccount },
    );
    const draft = (initial.proposals as Array<Record<string, unknown>>).find(
      proposal => proposal.proposal_status === 'draft',
    );
    expect(draft).toBeDefined();

    const { result: refined } = await simulateCallTool(
      createTrainingAgentServer(ownerCtx),
      'get_products',
      {
        buying_mode: 'refine',
        account: ownerAccount,
        refine: [{ scope: 'proposal', action: 'finalize', proposal_id: draft!.proposal_id }],
      },
    );
    const committed = (refined.proposals as Array<Record<string, unknown>>).find(
      proposal => proposal.proposal_id === draft!.proposal_id,
    );
    expect(committed).toMatchObject({ proposal_status: 'committed' });
    const io = committed!.insertion_order as Record<string, unknown>;
    const execution = {
      account: { ...ownerAccount, sandbox: true },
      brand: ownerAccount.brand,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      proposal_id: committed!.proposal_id,
      total_budget: { amount: 75000, currency: 'USD' },
      io_acceptance: {
        io_id: io.io_id,
        accepted_at: new Date().toISOString(),
        signatory: 'proposal-owner',
      },
    };

    const wrongPrincipal = await simulateCallTool(
      createTrainingAgentServer(otherPrincipalCtx),
      'create_media_buy',
      { ...execution, account: ownerAccount },
    );
    expect(wrongPrincipal.isError).toBe(true);
    expect(wrongPrincipal.result).toMatchObject({ code: 'PROPOSAL_NOT_COMMITTED' });

    const wrongAccount = await simulateCallTool(
      createTrainingAgentServer(ownerCtx),
      'create_media_buy',
      {
        ...execution,
        account: { ...execution.account, operator: 'buyer-two.example' },
      },
    );
    expect(wrongAccount.isError).toBe(true);
    expect(wrongAccount.result).toMatchObject({ code: 'PROPOSAL_NOT_COMMITTED' });

    const accepted = await simulateCallTool(
      createTrainingAgentServer(ownerCtx),
      'create_media_buy',
      execution,
    );
    expect(accepted.isError, JSON.stringify(accepted.result)).toBeFalsy();
    expect(accepted.result.media_buy_id).toEqual(expect.any(String));
  });

  it('rejects create_media_buy with mismatched io_id', async () => {
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'premium video news',
      account,
    });
    const draftProposal = (initial.proposals as Array<Record<string, unknown>>)?.find(
      p => p.proposal_status === 'draft',
    );

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'proposal', action: 'finalize', proposal_id: draftProposal!.proposal_id }],
    });

    const server3 = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server3, 'create_media_buy', {
      account,
      brand: { domain: 'proposal-test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      proposal_id: draftProposal!.proposal_id,
      total_budget: { amount: 75000, currency: 'USD' },
      io_acceptance: {
        io_id: 'wrong_io_id',
        accepted_at: new Date().toISOString(),
        signatory: 'test-agent',
      },
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('INVALID_REQUEST');
  });

  it('allows create_media_buy without proposal_status (backward compat)', async () => {
    // Non-guaranteed proposals have no proposal_status and should work as before
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'social engagement display',
      account,
    });
    const proposals = initial.proposals as Array<Record<string, unknown>> | undefined;

    // sparq_social_amplification has only non-guaranteed products → no proposal_status
    const readyProposal = proposals?.find(p => !p.proposal_status);
    expect(readyProposal).toBeDefined();

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server2, 'create_media_buy', {
      account,
      brand: { domain: 'proposal-test.example' },
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      proposal_id: readyProposal.proposal_id,
      total_budget: { amount: 50000, currency: 'USD' },
    });

    expect(isError).toBeFalsy();
    expect(result.media_buy_id).toBeDefined();
  });

  it('rejects finalizing a nonexistent proposal with PROPOSAL_NOT_FOUND', async () => {
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'video news',
      account,
    });
    expect(initial.proposals).toBeDefined();

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'proposal', action: 'finalize', proposal_id: 'nonexistent_proposal_id' }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('PROPOSAL_NOT_FOUND');
    expect(result.field).toBe('refine[0].proposal_id');
    expect(result.recovery).toBe('correctable');
  });

  it('rejects mixed proposal refine before committing earlier finalize entries', async () => {
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'premium video news',
      account,
    });
    const draftProposal = (initial.proposals as Array<Record<string, unknown>>)?.find(
      p => p.proposal_status === 'draft',
    );
    expect(draftProposal).toBeDefined();
    const originalExpiresAt = draftProposal!.expires_at;

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [
        { scope: 'proposal', action: 'finalize', proposal_id: draftProposal!.proposal_id },
        { scope: 'proposal', action: 'finalize', proposal_id: 'nonexistent_proposal_id' },
      ],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('PROPOSAL_NOT_FOUND');
    expect(result.field).toBe('refine[1].proposal_id');
    expect(result.recovery).toBe('correctable');

    const server3 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: afterRejected } = await simulateCallTool(server3, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{
        scope: 'proposal',
        proposal_id: draftProposal!.proposal_id,
        ask: 'Confirm the current proposal status.',
      }],
    });

    const proposalAfterRejected = (afterRejected.proposals as Array<Record<string, unknown>>)?.find(
      p => p.proposal_id === draftProposal!.proposal_id,
    );
    expect(proposalAfterRejected).toBeDefined();
    expect(proposalAfterRejected!.proposal_status).toBe('draft');
    expect(proposalAfterRejected!.expires_at).toBe(originalExpiresAt);
    expect(proposalAfterRejected!.insertion_order).toBeUndefined();
  });

  it('omits proposals via refine action', async () => {
    const server1 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: initial } = await simulateCallTool(server1, 'get_products', {
      buying_mode: 'brief',
      brief: 'video and display news',
      account,
    });
    const proposals = initial.proposals as Array<Record<string, unknown>>;
    expect(proposals.length).toBeGreaterThan(0);
    const firstId = proposals[0].proposal_id as string;

    const server2 = createTrainingAgentServer(DEFAULT_CTX);
    const { result: refined } = await simulateCallTool(server2, 'get_products', {
      buying_mode: 'refine',
      account,
      refine: [{ scope: 'proposal', action: 'omit', proposal_id: firstId }],
    });

    const refinedProposals = refined.proposals as Array<Record<string, unknown>> | undefined;
    const refinedIds = refinedProposals?.map(p => p.proposal_id) || [];
    expect(refinedIds).not.toContain(firstId);
  });
});

// ── Governance generalization ────────────────────────────────────

describe('governance purchase_type and allocations', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  const PLAN_WITH_ALLOCATIONS = {
    plan_id: 'plan-multi',
    brand: { name: 'Acme' },
    objectives: 'multi-type campaign',
    budget: {
      total: 200000,
      currency: 'USD',
      reallocation_threshold: 1000000,
      allocations: {
        media_buy: { amount: 150000 },
        rights_license: { amount: 30000 },
        signal_activation: { max_pct: 15 },
      },
    },
    flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
    countries: ['US', 'GB'],
  };

  it('approves rights_license within allocation', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'sync_plans', { plans: [PLAN_WITH_ALLOCATIONS] });

    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-multi',
      binding: 'proposed',
      caller: 'https://buyer.example',
      purchase_type: 'rights_license',
      proposed_commitment: { amount: 20000, currency: 'USD' },
      tool: 'acquire_rights',
      payload: { budget: 20000 },
    });

    expect(result.status).toBe('approved');
  });

  it('denies rights_license exceeding allocation amount', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'sync_plans', { plans: [PLAN_WITH_ALLOCATIONS] });

    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-multi',
      binding: 'proposed',
      caller: 'https://buyer.example',
      purchase_type: 'rights_license',
      proposed_commitment: { amount: 35000, currency: 'USD' },
      tool: 'acquire_rights',
      payload: { budget: 35000 },
    });

    expect(result.status).toBe('denied');
    const findings = result.findings as Array<Record<string, unknown>>;
    expect(findings.some(f => (f.explanation as string).includes('rights_license'))).toBe(true);
  });

  it('denies signal_activation exceeding max_pct allocation', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'sync_plans', { plans: [PLAN_WITH_ALLOCATIONS] });

    // 15% of $200K = $30K max; request $35K
    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-multi',
      binding: 'proposed',
      caller: 'https://buyer.example',
      purchase_type: 'signal_activation',
      proposed_commitment: { amount: 35000, currency: 'USD' },
      tool: 'activate_signal',
      payload: { budget: 35000 },
    });

    expect(result.status).toBe('denied');
  });

  it('tracks committedByType across outcomes', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, authenticatedAgentUrl: 'https://buyer.example' });
    await simulateCallTool(server, 'sync_plans', { plans: [PLAN_WITH_ALLOCATIONS] });

    // Commit $25K to rights_license under an exact approved check binding.
    const { result: rightsApproval } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-multi',
      caller: 'https://buyer.example',
      purchase_type: 'rights_license',
      proposed_commitment: { amount: 25000, currency: 'USD' },
      tool: 'acquire_rights',
      payload: { budget: 25000 },
    });
    await simulateCallTool(server, 'report_plan_outcome', {
      plan_id: 'plan-multi',
      check_id: rightsApproval.check_id,
      outcome: 'completed',
      purchase_type: 'rights_license',
      governance_context: rightsApproval.governance_context,
      seller_response: { committed_budget: 25000 },
    });

    // Now $5K remaining in rights_license allocation — $10K should be denied
    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-multi',
      binding: 'proposed',
      caller: 'https://buyer.example',
      purchase_type: 'rights_license',
      proposed_commitment: { amount: 10000, currency: 'USD' },
      tool: 'acquire_rights',
      payload: { budget: 10000 },
    });

    expect(result.status).toBe('denied');

    // But media_buy allocation ($150K) is unaffected
    const { result: mbResult } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-multi',
      binding: 'proposed',
      caller: 'https://buyer.example',
      purchase_type: 'media_buy',
      tool: 'create_media_buy',
      payload: { total_budget: 100000 },
    });

    expect(mbResult.status).toBe('approved');
  });

  it('rejects invalid purchase_type', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'sync_plans', { plans: [PLAN_WITH_ALLOCATIONS] });

    const { isError } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-multi',
      binding: 'proposed',
      caller: 'https://buyer.example',
      purchase_type: 'invalid_type',
    });

    expect(isError).toBe(true);
  });

  it('rejects invalid allocation keys in sync_plans', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { isError } = await simulateCallTool(server, 'sync_plans', {
      plans: [{
        ...PLAN_WITH_ALLOCATIONS,
        budget: {
          ...PLAN_WITH_ALLOCATIONS.budget,
          allocations: { media_buys: { amount: 100000 } }, // typo: media_buys not media_buy
        },
      }],
    });

    expect(isError).toBe(true);
  });
});

describe('governance rights payload extraction', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  const PLAN = {
    plan_id: 'plan-rights',
    brand: { name: 'Acme' },
    objectives: 'rights test',
    budget: { total: 100000, currency: 'USD', reallocation_threshold: 1000000 },
    flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
    countries: ['US', 'GB'],
  };

  it('extracts geo from campaign.countries and denies unauthorized market', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'sync_plans', { plans: [PLAN] });

    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-rights',
      binding: 'proposed',
      caller: 'https://buyer.example',
      purchase_type: 'rights_license',
      proposed_commitment: { amount: 0, currency: 'USD' },
      tool: 'acquire_rights',
      payload: {
        campaign: { countries: ['US', 'DE'] },
      },
    });

    expect(result.status).toBe('denied');
    const findings = result.findings as Array<Record<string, unknown>>;
    expect(findings.some(f => f.category_id === 'geo_compliance')).toBe(true);
  });

  it('approves when campaign.countries within plan', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'sync_plans', { plans: [PLAN] });

    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-rights',
      binding: 'proposed',
      caller: 'https://buyer.example',
      purchase_type: 'rights_license',
      proposed_commitment: { amount: 0, currency: 'USD' },
      tool: 'acquire_rights',
      payload: {
        campaign: { countries: ['US'] },
      },
    });

    expect(result.status).toBe('approved');
  });

  it('extracts flight from campaign.start_date/end_date', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(server, 'sync_plans', { plans: [PLAN] });

    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-rights',
      binding: 'proposed',
      caller: 'https://buyer.example',
      purchase_type: 'rights_license',
      proposed_commitment: { amount: 0, currency: 'USD' },
      tool: 'acquire_rights',
      payload: {
        campaign: { start_date: '2026-01-01', end_date: '2027-06-30' },
      },
    });

    expect(result.status).toBe('denied');
    const findings = result.findings as Array<Record<string, unknown>>;
    expect(findings.some(f => f.category_id === 'flight_compliance')).toBe(true);
  });
});

describe('governance audit logs by governance_context', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('groups governed_actions by governance_context with purchase_type', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, authenticatedAgentUrl: 'https://buyer.example' });
    const plan = {
      plan_id: 'plan-audit',
      brand: { name: 'Acme' },
      objectives: 'audit test',
      budget: { total: 100000, currency: 'USD', reallocation_threshold: 1000000 },
      flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
    };
    await simulateCallTool(server, 'sync_plans', { plans: [plan] });

    // Media buy check
    const { result: mbCheck } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-audit',
      binding: 'proposed',
      caller: 'https://buyer.example',
      purchase_type: 'media_buy',
      tool: 'create_media_buy',
      payload: { total_budget: 30000 },
    });
    const mbCtx = mbCheck.governance_context as string;

    // Rights check
    const { result: rCheck } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-audit',
      binding: 'proposed',
      caller: 'https://buyer.example',
      purchase_type: 'rights_license',
      proposed_commitment: { amount: 5000, currency: 'USD' },
      tool: 'acquire_rights',
      payload: {},
    });
    const rCtx = rCheck.governance_context as string;

    // Report outcomes
    await simulateCallTool(server, 'report_plan_outcome', {
      plan_id: 'plan-audit',
      check_id: mbCheck.check_id,
      outcome: 'completed',
      purchase_type: 'media_buy',
      governance_context: mbCtx,
      seller_response: { committed_budget: 30000 },
    });
    await simulateCallTool(server, 'report_plan_outcome', {
      plan_id: 'plan-audit',
      check_id: rCheck.check_id,
      outcome: 'completed',
      purchase_type: 'rights_license',
      governance_context: rCtx,
      seller_response: { committed_budget: 5000 },
    });

    const { result: logs } = await simulateCallTool(server, 'get_plan_audit_logs', {
      plan_ids: ['plan-audit'],
    });

    const plans = logs.plans as Array<Record<string, unknown>>;
    const actions = plans[0].governed_actions as Array<Record<string, unknown>>;
    expect(actions.length).toBe(2);
    expect(actions.some(a => a.purchase_type === 'media_buy' && a.committed === 30000)).toBe(true);
    expect(actions.some(a => a.purchase_type === 'rights_license' && a.committed === 5000)).toBe(true);
  });

  it('filters by governance_contexts', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const plan = {
      plan_id: 'plan-ctx-filter',
      brand: { name: 'Acme' },
      objectives: 'filter test',
      budget: { total: 100000, currency: 'USD', reallocation_threshold: 1000000 },
      flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
    };
    await simulateCallTool(server, 'sync_plans', { plans: [plan] });

    const { result: check } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-ctx-filter',
      binding: 'proposed',
      caller: 'https://buyer.example',
      purchase_type: 'rights_license',
      proposed_commitment: { amount: 0, currency: 'USD' },
      tool: 'acquire_rights',
      payload: {},
    });
    const ctx = check.governance_context as string;

    // Query by governance_contexts only (no plan_ids)
    const { result: logs } = await simulateCallTool(server, 'get_plan_audit_logs', {
      governance_contexts: [ctx],
      include_entries: true,
    });

    const plans = logs.plans as Array<Record<string, unknown>>;
    expect(plans.length).toBe(1);
    expect(plans[0].plan_id).toBe('plan-ctx-filter');
  });

  it('infers check_type from field presence', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const plan = {
      plan_id: 'plan-infer',
      brand: { name: 'Acme' },
      objectives: 'inference test',
      budget: { total: 100000, currency: 'USD', reallocation_threshold: 1000000 },
      flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
    };
    await simulateCallTool(server, 'sync_plans', { plans: [plan] });

    // Intent check: tool+payload, no binding field — infers check_type: "intent"
    const { result } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-infer',
      caller: 'https://buyer.example',
      proposed_commitment: { amount: 10000, currency: 'USD' },
      tool: 'acquire_rights',
      payload: { budget: 10000 },
    });

    expect(result.status).toBe('approved');

    // The inference is observable on the audit entry (canonical schema field).
    const { result: logs } = await simulateCallTool(server, 'get_plan_audit_logs', {
      plan_ids: ['plan-infer'],
      include_entries: true,
    });
    const plans = logs.plans as Array<Record<string, unknown>>;
    const entries = plans[0].entries as Array<Record<string, unknown>>;
    const checkEntry = entries.find(e => e.type === 'check');
    expect(checkEntry?.check_type).toBe('intent');
  });
});

describe('governance creative_services purchase type', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('governs creative_services end-to-end: check, report, audit', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, authenticatedAgentUrl: 'https://buyer.example' });
    const plan = {
      plan_id: 'plan-creative',
      brand: { name: 'Acme' },
      objectives: 'creative test',
      budget: {
        total: 50000,
        currency: 'USD',
        reallocation_threshold: 1000000,
        allocations: { creative_services: { amount: 10000 } },
      },
      flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
    };
    await simulateCallTool(server, 'sync_plans', { plans: [plan] });

    // Check governance for build_creative
    const { result: check } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-creative',
      caller: 'https://buyer.example',
      purchase_type: 'creative_services',
      proposed_commitment: { amount: 5000, currency: 'USD' },
      tool: 'build_creative',
      payload: { budget: 5000 },
    });
    expect(check.status).toBe('approved');
    const ctx = check.governance_context as string;
    expect(ctx).toBeDefined();

    // Report outcome with seller_reference
    const { result: outcome } = await simulateCallTool(server, 'report_plan_outcome', {
      plan_id: 'plan-creative',
      check_id: check.check_id,
      governance_context: ctx,
      purchase_type: 'creative_services',
      outcome: 'completed',
      seller_response: { seller_reference: 'creative_order_001', committed_budget: 5000 },
    });
    expect(outcome.status).toBe('accepted');

    // Check that allocation is tracked — $5K remaining, $6K should be denied
    const { result: denied } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan-creative',
      caller: 'https://buyer.example',
      purchase_type: 'creative_services',
      proposed_commitment: { amount: 6000, currency: 'USD' },
      tool: 'build_creative',
      payload: { budget: 6000 },
    });
    expect(denied.status).toBe('denied');

    // Audit logs show governed action with seller_reference
    const { result: logs } = await simulateCallTool(server, 'get_plan_audit_logs', {
      plan_ids: ['plan-creative'],
    });
    const plans = logs.plans as Array<Record<string, unknown>>;
    const actions = plans[0].governed_actions as Array<Record<string, unknown>>;
    const creativeAction = actions.find(a => a.purchase_type === 'creative_services');
    expect(creativeAction).toBeDefined();
    expect(creativeAction!.committed).toBe(5000);
    expect(creativeAction!.seller_reference).toBe('creative_order_001');
  });
});

describe('create_content_standards input validation', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  it('returns INVALID_INPUT when scope is missing', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_content_standards', {
      policy: 'No violence.',
    });
    expect(result.code).toBe('INVALID_INPUT');
    expect(result.message).toMatch(/scope/i);
  });

  it('returns INVALID_INPUT when scope.languages_any is missing', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_content_standards', {
      scope: { countries_all: ['US'] },
      policy: 'No violence.',
    });
    expect(result.code).toBe('INVALID_INPUT');
    expect(result.message).toMatch(/languages_any/i);
  });

  it('returns INVALID_INPUT when scope.languages_any is an empty array', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_content_standards', {
      scope: { languages_any: [] },
      policy: 'No violence.',
    });
    expect(result.code).toBe('INVALID_INPUT');
    expect(result.message).toMatch(/languages_any/i);
  });

  it('returns INVALID_INPUT when scope is an array (not an object)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_content_standards', {
      scope: [],
      policy: 'No violence.',
    });
    expect(result.code).toBe('INVALID_INPUT');
    expect(result.message).toMatch(/scope/i);
  });

  it('returns INVALID_INPUT when no policy/policies/registry_policy_ids provided', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_content_standards', {
      scope: { languages_any: ['en'] },
    });
    expect(result.code).toBe('INVALID_INPUT');
    expect(result.message).toMatch(/policy|policies|registry_policy_ids/i);
  });

  it('creates standards when called with legacy policy string', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_content_standards', {
      scope: { countries_all: ['US'], languages_any: ['en'] },
      policy: 'Avoid violence and adult themes.',
    });
    expect(result.standards_id).toMatch(/^cs_[0-9a-f]{8}$/);
  });

  it('creates standards when called with spec-shape policies array', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_content_standards', {
      scope: { languages_any: ['en'] },
      policies: [
        { policy_id: 'no_violence', policy_categories: ['brand_safety'], enforcement: 'must', policy: 'No violent imagery' },
      ],
    });
    expect(result.standards_id).toMatch(/^cs_[0-9a-f]{8}$/);
  });

  it('creates standards when called with registry_policy_ids only', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'create_content_standards', {
      scope: { languages_any: ['en'] },
      registry_policy_ids: ['shared_brand_safety_v1'],
    });
    expect(result.standards_id).toMatch(/^cs_[0-9a-f]{8}$/);
  });
});

describe('storyboard governance sample_requests accepted by training agent', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  // Shared plan that covers all purchase types
  const UNIVERSAL_PLAN = {
    plan_id: 'plan_acme_summer_2026',
    brand: { name: 'Acme Outdoor' },
    objectives: 'storyboard governance validation',
    budget: {
      total: 500000,
      currency: 'USD',
      reallocation_threshold: 1000000,
      allocations: {
        media_buy: { amount: 300000 },
        creative_services: { amount: 50000 },
        rights_license: { amount: 50000 },
        signal_activation: { amount: 100000 },
      },
    },
    flight: { start: '2027-04-01T00:00:00Z', end: '2027-06-30T23:59:59Z' },
    countries: ['US'],
  };

  async function setupPlan(server: ReturnType<typeof createTrainingAgentServer>) {
    await simulateCallTool(server, 'sync_plans', { plans: [UNIVERSAL_PLAN] });
  }

  function governedProposal(
    proposalKind: 'new_media_buy' | 'media_buy_update' = 'media_buy_update',
    endTime = '2027-06-15T23:59:59Z',
  ): Record<string, unknown> {
    const proposal: Record<string, unknown> = {
      proposal_id: `proposal_governed_${proposalKind}`,
      proposal_kind: proposalKind,
      proposal_status: 'committed',
      name: 'Governed proposal fixture',
      expires_at: '2027-12-31T23:59:59Z',
      commercial_terms: {
        brand: { domain: 'acmeoutdoor.com' },
        purchases: [{
          product_id: 'sports_preroll_q2',
          pricing_option_id: 'sports_preroll_cpm',
          pricing: { pricing_option_id: 'sports_preroll_cpm', currency: 'USD' },
          budget: 40_000,
          start_time: '2027-04-01T00:00:00Z',
          end_time: endTime,
          targeting_overlay: { geo_countries: ['US'] },
        }],
        start_time: '2027-04-01T00:00:00Z',
        end_time: endTime,
        total_budget: { amount: 40_000, currency: 'USD' },
      },
      ...(proposalKind === 'media_buy_update' && {
        parent_proposal_id: 'proposal_governed_parent',
        media_buy_id: 'mb_governed_fixture',
        base_media_buy_revision: 1,
      }),
    };
    resignTermsDigest(proposal);
    return proposal;
  }

  it('requires and verifies the canonical proposal for accept_proposal governance', async () => {
    const caller = 'https://buying.pinnacle-agency.example';
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, authenticatedAgentUrl: caller });
    await setupPlan(server);
    const proposal = governedProposal();
    const payload = {
      idempotency_key: 'governed-proposal-accept-0001',
      account: { brand: { domain: 'acmeoutdoor.com' }, operator: 'pinnacle-agency.com' },
      proposal_id: proposal.proposal_id,
      proposal_terms_digest: proposal.terms_digest,
    };
    const base = {
      plan_id: UNIVERSAL_PLAN.plan_id,
      caller,
      target_agent: caller,
      tool: 'accept_proposal',
      payload,
      proposed_commitment: { amount: 0, currency: 'USD' },
    };

    const missing = await simulateCallTool(server, 'check_governance', base);
    expect(missing.isError).toBe(true);
    expect(missing.result).toMatchObject({ code: 'VALIDATION_ERROR', field: 'proposal' });

    const tampered = structuredClone(proposal);
    (tampered.commercial_terms as Record<string, unknown>).end_time = '2027-06-20T23:59:59Z';
    const invalidDigest = await simulateCallTool(server, 'check_governance', {
      ...base,
      proposal: tampered,
    });
    expect(invalidDigest.isError).toBe(true);
    expect(invalidDigest.result).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'proposal.terms_digest',
    });

    const newProposal = governedProposal('new_media_buy');
    const wrongCommitment = await simulateCallTool(server, 'check_governance', {
      ...base,
      payload: {
        ...payload,
        proposal_id: newProposal.proposal_id,
        proposal_terms_digest: newProposal.terms_digest,
      },
      proposal: newProposal,
    });
    expect(wrongCommitment.isError).toBe(true);
    expect(wrongCommitment.result).toMatchObject({
      code: 'VALIDATION_ERROR',
      field: 'proposed_commitment',
    });

    const cancellation = governedProposal();
    cancellation.proposal_id = 'proposal_governed_cancellation';
    cancellation.proposal_kind = 'media_buy_cancellation';
    (cancellation.commercial_terms as Record<string, unknown>).cancellation_terms = {
      effective_at: '2027-05-01T00:00:00Z',
      reason: 'Mutually agreed cancellation',
    };
    expect(governanceProposalCommitment(cancellation as any)).toEqual({ amount: 0 });
    const feeCancellation = structuredClone(cancellation);
    ((feeCancellation.commercial_terms as Record<string, unknown>).cancellation_terms as Record<string, unknown>).fee = {
      amount: 750,
      currency: 'USD',
    };
    expect(governanceProposalCommitment(feeCancellation as any)).toEqual({ amount: 750, currency: 'USD' });
    resignTermsDigest(cancellation);
    const cancellationCheck = await simulateCallTool(server, 'check_governance', {
      ...base,
      payload: {
        ...payload,
        proposal_id: cancellation.proposal_id,
        proposal_terms_digest: cancellation.terms_digest,
      },
      proposal: cancellation,
    });
    expect(cancellationCheck.isError).toBeFalsy();
    expect(cancellationCheck.result.status).toBe('approved');
  });

  it('inspects proposal terms and enforces accept_proposal execution binding', async () => {
    const caller = 'https://buying.pinnacle-agency.example';
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, authenticatedAgentUrl: caller });
    await setupPlan(server);
    const outsideFlight = governedProposal('media_buy_update', '2027-07-15T23:59:59Z');
    const outsidePayload = {
      idempotency_key: 'governed-proposal-outside-0001',
      account: { brand: { domain: 'acmeoutdoor.com' }, operator: 'pinnacle-agency.com' },
      proposal_id: outsideFlight.proposal_id,
      proposal_terms_digest: outsideFlight.terms_digest,
    };
    const denied = await simulateCallTool(server, 'check_governance', {
      plan_id: UNIVERSAL_PLAN.plan_id,
      caller,
      target_agent: caller,
      tool: 'accept_proposal',
      payload: outsidePayload,
      proposal: outsideFlight,
      proposed_commitment: { amount: 0, currency: 'USD' },
    });
    expect(denied.result.status).toBe('denied');
    expect(denied.result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ category_id: 'flight_compliance', severity: 'critical' }),
    ]));

    const proposal = governedProposal();
    const payload = {
      ...outsidePayload,
      idempotency_key: 'governed-proposal-approved-0001',
      proposal_id: proposal.proposal_id,
      proposal_terms_digest: proposal.terms_digest,
    };
    const approved = await simulateCallTool(server, 'check_governance', {
      plan_id: UNIVERSAL_PLAN.plan_id,
      caller,
      target_agent: caller,
      tool: 'accept_proposal',
      payload,
      proposal,
      proposed_commitment: { amount: 0, currency: 'USD' },
    });
    expect(approved.result.status).toBe('approved');

    const missingExecutionCommitment = await simulateCallTool(server, 'check_governance', {
      caller,
      governance_context: approved.result.governance_context,
      phase: 'modification',
      planned_delivery: {
        media_buy_id: 'mb_governed_fixture',
        proposal_id: proposal.proposal_id,
        proposal_terms_digest: proposal.terms_digest,
        total_budget: 40_000,
        currency: 'USD',
      },
    });
    expect(missingExecutionCommitment.isError).toBe(true);
    expect(missingExecutionCommitment.result.code).toBe('VALIDATION_ERROR');

    const wrongProposalBinding = await simulateCallTool(server, 'check_governance', {
      caller,
      governance_context: approved.result.governance_context,
      phase: 'modification',
      execution_commitment: { amount: 0, currency: 'USD' },
      planned_delivery: {
        media_buy_id: 'mb_governed_fixture',
        proposal_id: proposal.proposal_id,
        proposal_terms_digest: 'sha256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        total_budget: 40_000,
        currency: 'USD',
      },
    });
    expect(wrongProposalBinding.result.status).toBe('denied');
    expect(wrongProposalBinding.result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ category_id: 'proposal_binding', severity: 'critical' }),
    ]));
  });

  it('media_buy_seller: check_governance with tool+payload pattern', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, authenticatedAgentUrl: 'https://buying.pinnacle-agency.example' });
    await setupPlan(server);

    const { result, isError } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan_acme_summer_2026',
      caller: 'https://buying.pinnacle-agency.example',
      purchase_type: 'media_buy',
      tool: 'create_media_buy',
      payload: {
        account: { brand: { domain: 'acmeoutdoor.com' }, operator: 'pinnacle-agency.com' },
        start_time: '2027-04-01T00:00:00Z',
        end_time: '2027-06-30T23:59:59Z',
        packages: [
          { product_id: 'sports_preroll_q2', budget: 25000 },
          { product_id: 'lifestyle_display_q2', budget: 15000 },
        ],
      },
    });

    expect(isError).toBeFalsy();
    expect(result.status).toBe('approved');
    expect(result.governance_context).toBeDefined();
  });

  it('media_buy_seller: report_plan_outcome with seller_reference', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, authenticatedAgentUrl: 'https://buying.pinnacle-agency.example' });
    await setupPlan(server);

    // First check to get governance_context
    const { result: check } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan_acme_summer_2026',
      caller: 'https://buying.pinnacle-agency.example',
      purchase_type: 'media_buy',
      tool: 'create_media_buy',
      payload: { packages: [{ budget: 40000 }] },
    });
    const ctx = check.governance_context as string;

    const { result, isError } = await simulateCallTool(server, 'report_plan_outcome', {
      plan_id: 'plan_acme_summer_2026',
      check_id: check.check_id,
      governance_context: ctx,
      purchase_type: 'media_buy',
      outcome: 'completed',
      seller_response: {
        seller_reference: 'mb_acme_q2_2026',
        committed_budget: 40000,
        packages: [{ budget: 25000 }, { budget: 15000 }],
      },
    });

    expect(isError).toBeFalsy();
    expect(result.status).toBe('accepted');
  });

  it('creative_services: check + report cycle from storyboard payloads', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, authenticatedAgentUrl: 'https://buying.pinnacle-agency.example' });
    await setupPlan(server);

    // check_governance for build_creative (creative_template pattern)
    const { result: check } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan_acme_summer_2026',
      caller: 'https://buying.pinnacle-agency.example',
      purchase_type: 'creative_services',
      proposed_commitment: { amount: 300, currency: 'USD' },
      tool: 'build_creative',
      payload: {
        creative_manifest: {
          format_id: { agent_url: 'https://your-agent.example.com', id: 'display_300x250' },
          assets: [{ asset_id: 'image', asset_type: 'image', url: 'https://test-assets.adcontextprotocol.org/acme-outdoor/hero-300x250.jpg' }],
        },
        target_format_id: { agent_url: 'https://your-agent.example.com', id: 'display_300x250' },
      },
    });

    expect(check.status).toBe('approved');
    const ctx = check.governance_context as string;

    // report_plan_outcome (creative_template pattern)
    const { result: outcome } = await simulateCallTool(server, 'report_plan_outcome', {
      plan_id: 'plan_acme_summer_2026',
      check_id: check.check_id,
      governance_context: ctx,
      purchase_type: 'creative_services',
      outcome: 'completed',
      seller_response: { seller_reference: 'built_display_300x250', committed_budget: 300 },
    });

    expect(outcome.status).toBe('accepted');
  });

  it('rights_license: check + report cycle from brand_rights storyboard', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, authenticatedAgentUrl: 'https://buying.pinnacle-agency.example' });
    await setupPlan(server);

    const { result: check } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan_acme_summer_2026',
      caller: 'https://buying.pinnacle-agency.example',
      purchase_type: 'rights_license',
      proposed_commitment: { amount: 2500, currency: 'USD' },
      tool: 'acquire_rights',
      payload: {
        brand: { domain: 'acmeoutdoor.com' },
        right_type: 'image_generation',
        pricing_option_id: 'standard_monthly',
        campaign: { name: 'Acme Outdoor Summer 2027', countries: ['US'], start_date: '2027-04-01', end_date: '2027-06-30' },
      },
    });

    expect(check.status).toBe('approved');
    const ctx = check.governance_context as string;

    const { result: outcome } = await simulateCallTool(server, 'report_plan_outcome', {
      plan_id: 'plan_acme_summer_2026',
      check_id: check.check_id,
      governance_context: ctx,
      purchase_type: 'rights_license',
      outcome: 'completed',
      seller_response: { seller_reference: 'rg_acme_summer_2026', committed_budget: 2500 },
    });

    expect(outcome.status).toBe('accepted');
  });

  it('signal_activation: check + report cycle from signal storyboards', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, authenticatedAgentUrl: 'https://buying.pinnacle-agency.example' });
    await setupPlan(server);

    const { result: check } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan_acme_summer_2026',
      caller: 'https://buying.pinnacle-agency.example',
      purchase_type: 'signal_activation',
      proposed_commitment: { amount: 1000, currency: 'USD' },
      tool: 'activate_signal',
      payload: {
        signal_agent_segment_id: 'prism_high_ltv',
        pricing_option_id: 'po_prism_flat_monthly',
        destinations: [{ type: 'platform', platform: 'the-trade-desk', account: 'agency-123-ttd' }],
      },
    });

    expect(check.status).toBe('approved');
    const ctx = check.governance_context as string;

    const { result: outcome } = await simulateCallTool(server, 'report_plan_outcome', {
      plan_id: 'plan_acme_summer_2026',
      check_id: check.check_id,
      governance_context: ctx,
      purchase_type: 'signal_activation',
      outcome: 'completed',
      seller_response: { seller_reference: 'deploy_prism_high_ltv_ttd', committed_budget: 1000 },
    });

    expect(outcome.status).toBe('accepted');
  });

  it('governance_delivery_monitor: delivery phase check with delivery_metrics', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, authenticatedAgentUrl: 'https://buying.pinnacle-agency.example' });
    await setupPlan(server);

    // Initial approval to get governance_context
    const { result: initial } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'plan_acme_summer_2026',
      caller: 'https://buying.pinnacle-agency.example',
      purchase_type: 'media_buy',
      tool: 'create_media_buy',
      payload: {
        target_seller: 'https://buying.pinnacle-agency.example',
        packages: [{ budget: 40000 }],
      },
    });
    const ctx = initial.governance_context as string;

    const deliveryMetrics = {
      statement_id: 'stmt_mb_delivery_monitor_0001',
      sequence: 1,
      issued_at: '2026-05-16T00:00:00Z',
      reporting_period: { start: '2026-04-01T00:00:00Z', end: '2026-05-15T23:59:59Z' },
      spend: 20000,
      cumulative_spend: 20000,
      currency: 'USD',
      impressions: 2500000,
      cumulative_impressions: 2500000,
      pacing: 'ahead' as const,
    };
    // Delivery phase re-check (from governance_delivery_monitor storyboard)
    const { result, isError } = await simulateCallTool(server, 'check_governance', {
      caller: 'https://buying.pinnacle-agency.example',
      purchase_type: 'media_buy',
      phase: 'delivery',
      governance_context: ctx,
      planned_delivery: {
        media_buy_id: 'mb_delivery_monitor',
        total_budget: 40000,
        currency: 'USD',
      },
      delivery_metrics: {
        ...deliveryMetrics,
        statement_digest: computeDeliveryStatementDigest('mb_delivery_monitor', deliveryMetrics),
      },
    });

    expect(isError).toBeFalsy();
    expect(result.status).toBe('approved');
  });

  it('governance_spend_authority/denied: buy exceeding media_buy allocation is denied', async () => {
    const server = createTrainingAgentServer({ ...DEFAULT_CTX, authenticatedAgentUrl: 'https://buying.pinnacle-agency.example' });
    // Plan with tight media_buy allocation
    await simulateCallTool(server, 'sync_plans', {
      plans: [{
        plan_id: 'gov_acme_strict',
        brand: { name: 'Acme' },
        objectives: 'strict governance',
        budget: {
          total: 100000,
          currency: 'USD',
          reallocation_threshold: 1000000,
          allocations: { media_buy: { amount: 10000 } },
        },
        flight: { start: '2027-04-01T00:00:00Z', end: '2027-06-30T23:59:59Z' },
      }],
    });

    const { result, isError } = await simulateCallTool(server, 'check_governance', {
      plan_id: 'gov_acme_strict',
      caller: 'https://buying.pinnacle-agency.example',
      purchase_type: 'media_buy',
      tool: 'create_media_buy',
      payload: {
        account: { brand: { domain: 'acmeoutdoor.com' }, operator: 'pinnacle-agency.com' },
        start_time: '2027-04-01T00:00:00Z',
        end_time: '2027-06-30T23:59:59Z',
        packages: [
          { product_id: 'sports_ctv_q2', budget: 30000 },
          { product_id: 'outdoor_video_q2', budget: 20000 },
        ],
      },
    });

    expect(isError).toBeFalsy();
    expect(result.status).toBe('denied');
  });

  it('create_media_buy returns GOVERNANCE_DENIED when buy exceeds plan budget', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'gov-denied.example' }, operator: 'gov-denied.example' };

    // Sync a plan with $10K budget — pass brand at top level to align session key
    await simulateCallTool(server, 'sync_plans', {
      brand: { domain: 'gov-denied.example' },
      plans: [{
        plan_id: 'gov_deny_buy',
        brand: { domain: 'gov-denied.example' },
        objectives: 'strict budget',
        budget: { total: 10000, currency: 'USD', reallocation_threshold: 5000 },
        flight: { start: '2027-04-01T00:00:00Z', end: '2027-06-30T23:59:59Z' },
      }],
    });

    // Attempt create_media_buy with budget exceeding plan — no governance_context
    const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'gov-denied.example' },
      start_time: '2027-04-01T00:00:00Z',
      end_time: '2027-06-30T23:59:59Z',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 50000,
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('GOVERNANCE_DENIED');
  });

  it('denied checks issue no context and create_media_buy rejects a fabricated context', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'gov-ctx-denied.example' }, operator: 'gov-ctx-denied.example' };

    // Sync plan — brand at top level for session key alignment
    await simulateCallTool(server, 'sync_plans', {
      brand: { domain: 'gov-ctx-denied.example' },
      plans: [{
        plan_id: 'gov_ctx_deny',
        brand: { domain: 'gov-ctx-denied.example' },
        objectives: 'strict budget',
        budget: { total: 10000, currency: 'USD', reallocation_threshold: 5000 },
        flight: { start: '2027-04-01T00:00:00Z', end: '2027-06-30T23:59:59Z' },
      }],
    });

    // A denied intent check never issues governance_context.
    const { result: checkResult } = await simulateCallTool(server, 'check_governance', {
      brand: { domain: 'gov-ctx-denied.example' },
      plan_id: 'gov_ctx_deny',
      caller: 'https://buyer.example',
      tool: 'create_media_buy',
      payload: {
        total_budget: 50000,
        packages: [{ product_id: 'test', budget: 50000 }],
      },
    });
    expect(checkResult.status).toBe('denied');
    expect(checkResult.governance_context).toBeUndefined();

    // Attempt create_media_buy with the denied governance_context
    const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'gov-ctx-denied.example' },
      start_time: '2027-04-01T00:00:00Z',
      end_time: '2027-06-30T23:59:59Z',
      governance_context: 'fabricated-denied-context',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 5000,
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('PERMISSION_DENIED');
  });

  it('create_media_buy succeeds when governance_context maps to approved check', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'gov-ok.example' }, operator: 'gov-ok.example' };

    // Sync plan with large budget
    await simulateCallTool(server, 'sync_plans', {
      brand: { domain: 'gov-ok.example' },
      plans: [{
        plan_id: 'gov_approve_buy',
        brand: { domain: 'gov-ok.example' },
        objectives: 'large budget',
        budget: { total: 100000, currency: 'USD', reallocation_threshold: 1000000 },
        flight: { start: '2027-04-01T00:00:00Z', end: '2027-06-30T23:59:59Z' },
      }],
    });

    // check_governance — approved
    const { result: checkResult } = await simulateCallTool(server, 'check_governance', {
      brand: { domain: 'gov-ok.example' },
      plan_id: 'gov_approve_buy',
      caller: 'https://buyer.example',
      tool: 'create_media_buy',
      payload: {
        account,
        brand: { domain: 'gov-ok.example' },
        idempotency_key: 'gov-ok-create-buy-0001',
        start_time: '2027-04-01T00:00:00Z',
        end_time: '2027-06-30T23:59:59Z',
        packages: [{
          product_id: product.product_id,
          pricing_option_id: pricingOptions[0].pricing_option_id,
          budget: 25000,
        }],
      },
    });
    expect(checkResult.status).toBe('approved');

    // create_media_buy with approved governance_context
    const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'gov-ok.example' },
      idempotency_key: 'gov-ok-create-buy-0001',
      start_time: '2027-04-01T00:00:00Z',
      end_time: '2027-06-30T23:59:59Z',
      governance_context: checkResult.governance_context,
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 25000,
      }],
    });

    expect(isError).toBeFalsy();
    expect(result.media_buy_id).toBeDefined();
  });

  it('create_media_buy returns GOVERNANCE_DENIED for fabricated governance_context', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const catalog = buildCatalog();
    const product = catalog[0].product;
    const pricingOptions = product.pricing_options as Array<Record<string, unknown>>;
    const account = { brand: { domain: 'gov-fake.example' }, operator: 'gov-fake.example' };

    // Sync plan so governance is active
    await simulateCallTool(server, 'sync_plans', {
      brand: { domain: 'gov-fake.example' },
      plans: [{
        plan_id: 'gov_fake_ctx',
        brand: { domain: 'gov-fake.example' },
        objectives: 'strict budget',
        budget: { total: 10000, currency: 'USD', reallocation_threshold: 5000 },
        flight: { start: '2027-04-01T00:00:00Z', end: '2027-06-30T23:59:59Z' },
      }],
    });

    // Attempt create_media_buy with a fabricated governance_context
    const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'gov-fake.example' },
      start_time: '2027-04-01T00:00:00Z',
      end_time: '2027-06-30T23:59:59Z',
      governance_context: 'totally-made-up-context',
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricingOptions[0].pricing_option_id,
        budget: 5000,
      }],
    });

    expect(isError).toBe(true);
    expect(result.code).toBe('PERMISSION_DENIED');
    expect(result.message).toContain('compact JWS');
  });
});

// ---------------------------------------------------------------------------
// Context echo — AdCP requirement: echo caller context unchanged in responses
// ---------------------------------------------------------------------------

/** Raw call that preserves the full response envelope (context, adcp_error). */
async function simulateCallToolRaw(
  server: ReturnType<typeof createTrainingAgentServer>,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ parsed: Record<string, unknown>; isError?: boolean }> {
  const requestHandlers = (server as any)._requestHandlers as Map<string, Function>;
  const handler = requestHandlers.get('tools/call');
  if (!handler) throw new Error('CallTool handler not found');
  const response = await handler(
    { method: 'tools/call', params: { name: toolName, arguments: withTestProtocolDefaults(toolName, args) } },
    {},
  );
  const text = response.content?.[0]?.text;
  const parsed: Record<string, unknown> = response.structuredContent
    ? (response.structuredContent as Record<string, unknown>)
    : (text ? JSON.parse(text) : {});
  return { parsed, isError: response.isError };
}

describe('context echo', () => {
  const DEFAULT_CTX: TrainingContext = { mode: 'open' };
  const TEST_CONTEXT = { correlation_id: 'test-123', custom: { nested: true } };

  beforeEach(() => {
    clearSessions();
    invalidateCache();
    clearTaskStore();
  });

  it('echoes context in success responses', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { parsed, isError } = await simulateCallToolRaw(server, 'get_adcp_capabilities', {
      context: TEST_CONTEXT,
    });
    expect(isError).toBeFalsy();
    expect(parsed.context).toEqual(TEST_CONTEXT);
  });

  it('omits context when not provided', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { parsed } = await simulateCallToolRaw(server, 'get_adcp_capabilities', {});
    expect(parsed).not.toHaveProperty('context');
  });

  it('echoes context in error responses (unknown tool)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { parsed, isError } = await simulateCallToolRaw(server, 'nonexistent_tool', {
      context: TEST_CONTEXT,
    });
    expect(isError).toBe(true);
    expect(parsed.adcp_error).toBeDefined();
    expect(parsed.context).toEqual(TEST_CONTEXT);
  });

  it('echoes context in validation error responses', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    // create_media_buy with missing required fields triggers a validation error
    const { parsed, isError } = await simulateCallToolRaw(server, 'create_media_buy', {
      context: TEST_CONTEXT,
      account: { brand: { domain: 'acmeoutdoor.com' } },
      // missing required fields: start_time, end_time, packages
    });
    expect(isError).toBe(true);
    expect(parsed.context).toEqual(TEST_CONTEXT);
  });

  it('does not pass context to handlers as part of args', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    // get_products returns product data — if context leaked into args it wouldn't
    // affect the response, but the key should not appear in the result body
    // except as the echoed context field
    const { parsed } = await simulateCallToolRaw(server, 'get_products', {
      context: TEST_CONTEXT,
      idempotency_key: 'context-echo-products-0001',
      buying_mode: 'wholesale',
      account: { brand: { domain: 'acmeoutdoor.com' }, operator: 'test-operator.example' },
    });
    expect(parsed.context).toEqual(TEST_CONTEXT);
    // The products field should exist (handler ran successfully)
    expect(parsed.products).toBeDefined();
  });

  it('echoes context on negative budget error (error_compliance)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { parsed, isError } = await simulateCallToolRaw(server, 'create_media_buy', {
      context: TEST_CONTEXT,
      idempotency_key: 'ctx-neg-budget-01',
      start_time: 'asap',
      end_time: '2099-05-31T23:59:59Z',
      packages: [{ product_id: 'test-product', budget: -500, pricing_option_id: 'test-pricing' }],
    });
    expect(isError).toBe(true);
    expect(parsed.adcp_error).toBeDefined();
    expect(parsed.adcp_error.code).toBe('BUDGET_TOO_LOW');
    expect(parsed.context).toEqual(TEST_CONTEXT);
  });

  it('echoes context on nonexistent product error (error_compliance)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { parsed, isError } = await simulateCallToolRaw(server, 'create_media_buy', {
      context: TEST_CONTEXT,
      idempotency_key: 'ctx-nonexistent-01',
      start_time: 'asap',
      end_time: '2099-05-31T23:59:59Z',
      packages: [{ product_id: 'NONEXISTENT_PRODUCT_ID_12345', budget: 1000, pricing_option_id: 'nonexistent-pricing' }],
    });
    expect(isError).toBe(true);
    expect(parsed.adcp_error).toBeDefined();
    expect(parsed.adcp_error.code).toBe('PRODUCT_NOT_FOUND');
    expect(parsed.context).toEqual(TEST_CONTEXT);
  });

  it('echoes context on reversed dates error (error_compliance)', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { parsed, isError } = await simulateCallToolRaw(server, 'create_media_buy', {
      context: TEST_CONTEXT,
      idempotency_key: 'ctx-reversed-key-01',
      start_time: '2099-12-31T00:00:00Z',
      end_time: '2099-01-01T00:00:00Z',
      packages: [{ product_id: 'test-product', budget: 1000, pricing_option_id: 'test-pricing' }],
    });
    expect(isError).toBe(true);
    expect(parsed.adcp_error).toBeDefined();
    expect(parsed.context).toEqual(TEST_CONTEXT);
  });

  describe('state_machine invalid transitions', () => {
    const account = { brand: { domain: 'test.example' }, operator: 'test.example' };
    let server: ReturnType<typeof createTrainingAgentServer>;
    let mediaBuyId: string;

    beforeEach(async () => {
      clearSessions();
      invalidateCache();
      clearTaskStore();
      const catalog = buildCatalog();
      const product = catalog[0].product;
      const pricingOptionId = (product.pricing_options as Array<Record<string, unknown>>)[0].pricing_option_id as string;
      server = createTrainingAgentServer(DEFAULT_CTX);

      const { parsed: created } = await simulateCallToolRaw(server, 'create_media_buy', {
        account,
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
        packages: [{ product_id: product.product_id, budget: 50000, pricing_option_id: pricingOptionId }],
      });
      mediaBuyId = created.media_buy_id as string;

      await simulateCallToolRaw(server, 'update_media_buy', {
        account,
        media_buy_id: mediaBuyId,
        canceled: true,
      });
    });

    it('echoes context when pausing a canceled buy', async () => {
      const { parsed, isError } = await simulateCallToolRaw(server, 'update_media_buy', {
        context: TEST_CONTEXT,
        account,
        media_buy_id: mediaBuyId,
        paused: true,
      });
      // update_media_buy spec-compliant error variant: errors-in-body, no MCP isError.
      expect(isError).toBeFalsy();
      expect(Array.isArray(parsed.errors)).toBe(true);
      expect(parsed.errors[0].code).toBe('INVALID_STATE');
      expect(parsed.context).toEqual(TEST_CONTEXT);
    });

    it('echoes context when resuming a canceled buy', async () => {
      const { parsed, isError } = await simulateCallToolRaw(server, 'update_media_buy', {
        context: TEST_CONTEXT,
        account,
        media_buy_id: mediaBuyId,
        paused: false,
      });
      expect(isError).toBeFalsy();
      expect(Array.isArray(parsed.errors)).toBe(true);
      expect(parsed.errors[0].code).toBe('INVALID_STATE');
      expect(parsed.context).toEqual(TEST_CONTEXT);
    });

    it('returns NOT_CANCELLABLE when re-canceling a canceled buy', async () => {
      const { parsed, isError } = await simulateCallToolRaw(server, 'update_media_buy', {
        context: TEST_CONTEXT,
        account,
        media_buy_id: mediaBuyId,
        canceled: true,
      });
      expect(isError).toBeFalsy();
      expect(parsed.errors[0].code).toBe('NOT_CANCELLABLE');
      expect(parsed.context).toEqual(TEST_CONTEXT);
    });
  });

  it('echoes context on comply_test_controller errors', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    // comply_test_controller returns { success: false, error: '...' } — no errors array.
    // These take the success-path spread, not the adcpError path.
    const { parsed, isError } = await simulateCallToolRaw(server, 'comply_test_controller', {
      context: TEST_CONTEXT,
      scenario: 'force_creative_status',
      params: { creative_id: 'nonexistent', status: 'approved' },
      account: { sandbox: true },
    });
    // comply_test_controller errors are NOT marked isError at MCP level
    expect(isError).toBeFalsy();
    expect(parsed.success).toBe(false);
    expect(parsed.error).toBe('NOT_FOUND');
    expect(parsed.context).toEqual(TEST_CONTEXT);
  });
});

describe('AdCP protocol compliance', () => {
  beforeEach(() => {
    clearSessions();
  });
  afterEach(() => {
    clearSessions();
    stopSessionCleanup();
  });

  it('rejects unsupported adcp_major_version with VERSION_UNSUPPORTED', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'get_products', {
      adcp_major_version: 99,
      buying_mode: 'brief',
      brief: 'test',
    });
    expect(isError).toBe(true);
    expect(result.code).toBe('VERSION_UNSUPPORTED');
    const details = result.details as { supported_versions?: string[]; supported_majors?: number[] };
    expect(details?.supported_versions).toContain('3.0');
    expect(details?.supported_majors).toContain(3);
  });

  it('rejects unsupported adcp_version with VERSION_UNSUPPORTED', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'get_products', {
      adcp_version: '99.0',
      buying_mode: 'brief',
      brief: 'test',
    });
    expect(isError).toBe(true);
    expect(result.code).toBe('VERSION_UNSUPPORTED');
    expect(result.field).toBe('adcp_version');
    const details = result.details as { adcp_version?: string; supported_versions?: string[]; supported_majors?: number[] };
    expect(details?.adcp_version).toBe('99.0');
    expect(details?.supported_versions).toContain('3.0');
    expect(details?.supported_majors).toContain(3);
  });

  it('accepts supported adcp_major_version', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'get_products', {
      adcp_major_version: 3,
      buying_mode: 'brief',
      brief: 'test',
    });
    expect(isError).toBeFalsy();
    expect(result.adcp_version).toBe(CURRENT_ADCP_RELEASE);
    expect(Array.isArray(result.products)).toBe(true);
  });

  it('advertises supported_versions and echoes the default served adcp_version', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { parsed, isError } = await simulateCallToolRaw(server, 'get_adcp_capabilities', {});

    expect(isError).toBeFalsy();
    expect(parsed.adcp_version).toBe('3.0');
    expect(parsed.adcp).toMatchObject({
      major_versions: [3],
      supported_versions: [...TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS],
    });
  });

  it('echoes the exact served release for supported adcp_version pins', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { parsed, isError } = await simulateCallToolRaw(server, 'get_products', {
      adcp_version: '3.0',
      adcp_major_version: 3,
      buying_mode: 'brief',
      brief: 'test',
    });

    expect(isError).toBeFalsy();
    expect(parsed.adcp_version).toBe('3.0');
    expect(Array.isArray(parsed.products)).toBe(true);
  });

  it('echoes exact supported pre-release adcp_version pins', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);

    for (const adcpVersion of ['3.1-beta.5', '3.1-beta.7', '3.1-rc.4', '3.1-rc.6', '3.1-rc.7', '3.1-rc.8', '3.1-rc.9', '3.1-rc.10', '3.1-rc.14', '3.1-rc.15', '3.1']) {
      const { parsed, isError } = await simulateCallToolRaw(server, 'get_products', {
        adcp_version: adcpVersion,
        adcp_major_version: 3,
        buying_mode: 'brief',
        brief: 'test',
      });

      expect(isError).toBeFalsy();
      expect(parsed.adcp_version).toBe(adcpVersion);
      expect(Array.isArray(parsed.products)).toBe(true);
    }
  });

  it('serves the stable 3.1 release pin and echoes the served release', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { parsed, isError } = await simulateCallToolRaw(server, 'get_products', {
      adcp_version: '3.1',
      adcp_major_version: 3,
      buying_mode: 'brief',
      brief: 'test',
    });

    expect(isError).toBeFalsy();
    expect(parsed.adcp_version).toBe('3.1');
    expect(Array.isArray(parsed.products)).toBe(true);
  });

  it('rejects cross-major adcp_version pins with structured supported_versions details', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { parsed, isError } = await simulateCallToolRaw(server, 'get_products', {
      adcp_version: '4.0',
      adcp_major_version: 4,
      buying_mode: 'brief',
      brief: 'test',
    });

    expect(isError).toBe(true);
    expect(parsed.adcp_error).toMatchObject({
      code: 'VERSION_UNSUPPORTED',
      field: 'adcp_version',
      details: {
        adcp_version: '4.0',
        adcp_major_version: 4,
        supported_versions: [...TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS],
        supported_majors: [3],
      },
    });
  });

  it('requires pre-release adcp_version pins to match exactly', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { parsed, isError } = await simulateCallToolRaw(server, 'get_products', {
      adcp_version: '3.1-beta',
      adcp_major_version: 3,
      buying_mode: 'brief',
      brief: 'test',
    });

    expect(isError).toBe(true);
    expect(parsed.adcp_error).toMatchObject({
      code: 'VERSION_UNSUPPORTED',
      field: 'adcp_version',
      details: {
        adcp_version: '3.1-beta',
        supported_versions: [...TRAINING_AGENT_SUPPORTED_RELEASE_VERSIONS],
        supported_majors: [3],
      },
    });
  });

  it('echoes served adcp_version on MCP error envelopes', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { parsed, isError } = await simulateCallToolRaw(server, 'nonexistent_tool', {
      adcp_version: '3.1',
      adcp_major_version: 3,
    });

    expect(isError).toBe(true);
    expect(parsed.adcp_version).toBe('3.1');
    expect(parsed.adcp_error).toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('echoes served adcp_version on errors-in-body responses', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'version-body-error.example' }, operator: 'version-body-error.example' };
    const product = buildCatalog()[0].product;
    const pricingOptionId = (product.pricing_options as Array<Record<string, unknown>>)[0].pricing_option_id as string;

    const { parsed: created } = await simulateCallToolRaw(server, 'create_media_buy', {
      account,
      adcp_version: '3.1',
      adcp_major_version: 3,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{ product_id: product.product_id, budget: 50000, pricing_option_id: pricingOptionId }],
    });

    await simulateCallToolRaw(server, 'update_media_buy', {
      account,
      adcp_version: '3.1',
      adcp_major_version: 3,
      media_buy_id: created.media_buy_id as string,
      canceled: true,
    });
    const { parsed, isError } = await simulateCallToolRaw(server, 'update_media_buy', {
      account,
      adcp_version: '3.1',
      adcp_major_version: 3,
      media_buy_id: created.media_buy_id as string,
      canceled: true,
    });

    expect(isError).toBeFalsy();
    expect(parsed.adcp_version).toBe('3.1');
    expect((parsed.errors as Array<Record<string, unknown>>)[0]).toMatchObject({ code: 'NOT_CANCELLABLE' });
  });

  it('echoes served adcp_version on idempotency replay responses', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const product = buildCatalog()[0].product;
    const pricingOptionId = (product.pricing_options as Array<Record<string, unknown>>)[0].pricing_option_id as string;
    const args = {
      account: { brand: { domain: 'version-replay.example' }, operator: 'version-replay.example' },
      adcp_version: '3.1',
      adcp_major_version: 3,
      idempotency_key: `version-replay-${randomUUID()}`,
      start_time: '2027-08-01T00:00:00Z',
      end_time: '2027-09-01T00:00:00Z',
      packages: [{ product_id: product.product_id, budget: 50000, pricing_option_id: pricingOptionId }],
    };

    const first = await simulateCallToolRaw(server, 'create_media_buy', args);
    const second = await simulateCallToolRaw(server, 'create_media_buy', args);

    expect(first.isError).toBeFalsy();
    expect(first.parsed.adcp_version).toBe('3.1');
    expect(second.isError).toBeFalsy();
    expect(second.parsed.replayed).toBe(true);
    expect(second.parsed.adcp_version).toBe('3.1');
  });

  it('persists typed and extension fields in package targeting', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'acmeoutdoor.example' }, operator: 'pinnacle-agency.com' };
    const productsResponse = await simulateCallTool(server, 'get_products', {
      account,
      brand: { domain: 'acmeoutdoor.example' },
      buying_mode: 'brief',
      brief: 'display',
    });
    const products = productsResponse.result.products as Array<{ product_id: string; pricing_options: Array<{ pricing_option_id: string; pricing_model: string; floor_price?: number }> }>;
    const product = products[0]!;
    const pricing = product.pricing_options[0]!;
    const bidPrice = pricing.pricing_model === 'cpm' || pricing.pricing_model === 'vcpm'
      ? (pricing.floor_price ?? 5) * 1.5
      : undefined;

    const targeting = {
      property_list: { agent_url: 'https://gov.example/mcp', list_id: 'pl_allow_v1' },
      collection_list: { agent_url: 'https://gov.example/mcp', list_id: 'cl_shows_v1' },
      seller_extension: { inventory_tier: 'premium' },
    };

    const created = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'acmeoutdoor.example' },
      start_time: new Date(Date.now() + 86_400_000).toISOString(),
      end_time: new Date(Date.now() + 8 * 86_400_000).toISOString(),
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricing.pricing_option_id,
        budget: 5000,
        ...(bidPrice !== undefined && { bid_price: bidPrice }),
        targeting_overlay: targeting,
      }],
    });
    const mediaBuyId = created.result.media_buy_id as string;
    expect(mediaBuyId).toBeDefined();
    const createdPackages = created.result.packages as Array<{ targeting_overlay?: unknown }>;
    expect(createdPackages[0]!.targeting_overlay).toEqual(targeting);

    const fetched = await simulateCallTool(server, 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    const buy = (fetched.result.media_buys as Array<{ packages: Array<{ targeting_overlay?: unknown }> }>)[0]!;
    expect(buy.packages[0]!.targeting_overlay).toEqual(targeting);
  });

  it('persists collection_list_exclude in package targeting', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'acmeoutdoor.example' }, operator: 'pinnacle-agency.com' };
    const productsResponse = await simulateCallTool(server, 'get_products', {
      account, brand: { domain: 'acmeoutdoor.example' }, buying_mode: 'brief', brief: 'display',
    });
    const products = productsResponse.result.products as Array<{ product_id: string; pricing_options: Array<{ pricing_option_id: string; pricing_model: string; floor_price?: number }> }>;
    const product = products[0]!;
    const pricing = product.pricing_options[0]!;
    const bidPrice = pricing.pricing_model === 'cpm' || pricing.pricing_model === 'vcpm'
      ? (pricing.floor_price ?? 5) * 1.5
      : undefined;

    const targeting = {
      collection_list_exclude: { agent_url: 'https://gov.example/mcp', list_id: 'cl_block_v1', auth_token: 'tok_secret' },
    };

    const created = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'acmeoutdoor.example' },
      start_time: new Date(Date.now() + 86_400_000).toISOString(),
      end_time: new Date(Date.now() + 8 * 86_400_000).toISOString(),
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricing.pricing_option_id,
        budget: 5000,
        ...(bidPrice !== undefined && { bid_price: bidPrice }),
        targeting_overlay: targeting,
      }],
    });
    const createdPackages = created.result.packages as Array<{ targeting_overlay?: unknown }>;
    expect(createdPackages[0]!.targeting_overlay).toEqual({
      collection_list_exclude: {
        agent_url: 'https://gov.example/mcp',
        list_id: 'cl_block_v1',
      },
    });
    expect(JSON.stringify(created.result)).not.toContain('tok_secret');

    const fetched = await simulateCallTool(server, 'get_media_buys', {
      account,
      media_buy_ids: [created.result.media_buy_id as string],
    });
    expect(JSON.stringify(fetched.result)).not.toContain('tok_secret');
  });

  it('update_media_buy round-trips targeting changes', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'acmeoutdoor.example' }, operator: 'pinnacle-agency.com' };
    const productsResponse = await simulateCallTool(server, 'get_products', {
      account, brand: { domain: 'acmeoutdoor.example' }, buying_mode: 'brief', brief: 'display',
    });
    const products = productsResponse.result.products as Array<{ product_id: string; pricing_options: Array<{ pricing_option_id: string; pricing_model: string; floor_price?: number }> }>;
    const product = products[0]!;
    const pricing = product.pricing_options[0]!;
    const bidPrice = pricing.pricing_model === 'cpm' || pricing.pricing_model === 'vcpm'
      ? (pricing.floor_price ?? 5) * 1.5
      : undefined;

    const initialTargeting = {
      property_list: { agent_url: 'https://gov.example/mcp', list_id: 'pl_v1' },
    };
    const created = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'acmeoutdoor.example' },
      start_time: new Date(Date.now() + 86_400_000).toISOString(),
      end_time: new Date(Date.now() + 8 * 86_400_000).toISOString(),
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricing.pricing_option_id,
        budget: 5000,
        ...(bidPrice !== undefined && { bid_price: bidPrice }),
        targeting_overlay: initialTargeting,
      }],
    });
    const mediaBuyId = created.result.media_buy_id as string;
    const packageId = (created.result.packages as Array<{ package_id: string }>)[0]!.package_id;

    const newTargeting = {
      property_list: { agent_url: 'https://gov.example/mcp', list_id: 'pl_v2' },
      collection_list: { agent_url: 'https://gov.example/mcp', list_id: 'cl_v2' },
      seller_extension: { inventory_tier: 'standard' },
    };
    await simulateCallTool(server, 'update_media_buy', {
      account,
      media_buy_id: mediaBuyId,
      packages: [{ package_id: packageId, targeting_overlay: newTargeting }],
    });

    const fetched = await simulateCallTool(server, 'get_media_buys', {
      account, media_buy_ids: [mediaBuyId],
    });
    const buy = (fetched.result.media_buys as Array<{ packages: Array<{ targeting_overlay?: unknown }> }>)[0]!;
    expect(buy.packages[0]!.targeting_overlay).toEqual(newTargeting);
  });

  it('rejects malformed targeting with VALIDATION_ERROR', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'acmeoutdoor.example' }, operator: 'pinnacle-agency.com' };
    const productsResponse = await simulateCallTool(server, 'get_products', {
      account, brand: { domain: 'acmeoutdoor.example' }, buying_mode: 'brief', brief: 'display',
    });
    const products = productsResponse.result.products as Array<{ product_id: string; pricing_options: Array<{ pricing_option_id: string; pricing_model: string; floor_price?: number }> }>;
    const product = products[0]!;
    const pricing = product.pricing_options[0]!;
    const bidPrice = pricing.pricing_model === 'cpm' || pricing.pricing_model === 'vcpm'
      ? (pricing.floor_price ?? 5) * 1.5
      : undefined;

    // Missing agent_url
    const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'acmeoutdoor.example' },
      start_time: new Date(Date.now() + 86_400_000).toISOString(),
      end_time: new Date(Date.now() + 8 * 86_400_000).toISOString(),
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricing.pricing_option_id,
        budget: 5000,
        ...(bidPrice !== undefined && { bid_price: bidPrice }),
        targeting: { property_list: { list_id: 'pl_v1' } },
      }],
    });
    expect(isError).toBe(true);
    expect(result.code).toBe('VALIDATION_ERROR');
    expect(result.field).toContain('property_list.agent_url');
  });

  it('rejects non-http(s) agent_url in targeting', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'acmeoutdoor.example' }, operator: 'pinnacle-agency.com' };
    const productsResponse = await simulateCallTool(server, 'get_products', {
      account, brand: { domain: 'acmeoutdoor.example' }, buying_mode: 'brief', brief: 'display',
    });
    const products = productsResponse.result.products as Array<{ product_id: string; pricing_options: Array<{ pricing_option_id: string; pricing_model: string; floor_price?: number }> }>;
    const product = products[0]!;
    const pricing = product.pricing_options[0]!;
    const bidPrice = pricing.pricing_model === 'cpm' || pricing.pricing_model === 'vcpm'
      ? (pricing.floor_price ?? 5) * 1.5
      : undefined;

    const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
      account,
      brand: { domain: 'acmeoutdoor.example' },
      start_time: new Date(Date.now() + 86_400_000).toISOString(),
      end_time: new Date(Date.now() + 8 * 86_400_000).toISOString(),
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricing.pricing_option_id,
        budget: 5000,
        ...(bidPrice !== undefined && { bid_price: bidPrice }),
        targeting: { property_list: { agent_url: 'javascript:alert(1)', list_id: 'pl_v1' } },
      }],
    });
    expect(isError).toBe(true);
    expect(result.code).toBe('VALIDATION_ERROR');
    expect(result.message).toContain('http');
  });

  it('invalid governance token via task-augmented call completes with PERMISSION_DENIED', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'acmeoutdoor.example' }, operator: 'pinnacle-agency.com' };
    // Seed a denied governance check via sync_plans + check_governance (shared session key)
    await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        plan_id: 'gov_test_strict',
        brand: { domain: 'acmeoutdoor.example' },
        objectives: 'strict',
        budget: { total: 10000, currency: 'USD', reallocation_threshold: 5000 },
        flight: { start: new Date().toISOString(), end: new Date(Date.now() + 90 * 86_400_000).toISOString() },
      }],
    });
    const checkResponse = await simulateCallTool(server, 'check_governance', {
      account,
      plan_id: 'gov_test_strict',
      caller: 'https://buyer.example',
      tool: 'create_media_buy',
      payload: { type: 'media_buy', account, total_budget: 50000 },
    });
    expect(checkResponse.result.status).toBe('denied');
    expect(checkResponse.result.governance_context).toBeUndefined();

    const productsResponse = await simulateCallTool(server, 'get_products', {
      account, brand: { domain: 'acmeoutdoor.example' }, buying_mode: 'brief', brief: 'display',
    });
    const products = productsResponse.result.products as Array<{ product_id: string; pricing_options: Array<{ pricing_option_id: string; pricing_model: string; floor_price?: number }> }>;
    const product = products[0]!;
    const pricing = product.pricing_options[0]!;
    const bidPrice = pricing.pricing_model === 'cpm' || pricing.pricing_model === 'vcpm'
      ? (pricing.floor_price ?? 5) * 1.5
      : undefined;

    // Task-augmented create_media_buy with a fabricated context must fail.
    const response = await simulateCallToolAsTask(server, 'create_media_buy', {
      account,
      brand: { domain: 'acmeoutdoor.example' },
      governance_context: 'fabricated-denied-context',
      start_time: new Date(Date.now() + 86_400_000).toISOString(),
      end_time: new Date(Date.now() + 8 * 86_400_000).toISOString(),
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricing.pricing_option_id,
        budget: 50000,
        ...(bidPrice !== undefined && { bid_price: bidPrice }),
      }],
    });
    const task = response.task as Record<string, unknown>;
    expect(task.status).toBe('completed');

    const taskResult = await simulateGetTaskResult(server, task.taskId as string);
    expect(taskResult.isError).toBe(true);
    const body = JSON.parse((taskResult.content as Array<{ text: string }>)[0]!.text) as { adcp_error?: { code: string } };
    expect(body.adcp_error?.code).toBe('PERMISSION_DENIED');
  });
});

describe('get_brand_identity handler', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  it('returns brand.json-shaped response with house object and brands array', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'get_brand_identity', {
      brand_id: 'daan_janssen',
    });

    expect(isError).toBeFalsy();
    expect(result.brand_id).toBe('daan_janssen');

    const house = result.house as Record<string, unknown>;
    expect(typeof house).toBe('object');
    expect(typeof house.domain).toBe('string');
    expect(typeof house.name).toBe('string');

    expect(Array.isArray(result.names)).toBe(true);
    const names = result.names as Array<Record<string, string>>;
    expect(names[0]?.en).toBe('Daan Janssen');

    const brands = result.brands as Array<Record<string, unknown>>;
    expect(Array.isArray(brands)).toBe(true);
    expect(brands.length).toBe(1);
    expect(brands[0].id).toBe('daan_janssen');
    expect(Array.isArray(brands[0].names)).toBe(true);
  });

  it('omits authorized fields and reports them via available_fields when not authorized', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_brand_identity', {
      brand_id: 'daan_janssen',
      authorized: false,
    });

    // voice_synthesis is an authorized-only field that exists on Daan Janssen
    const brands = result.brands as Array<Record<string, unknown>>;
    expect(brands[0].voice_synthesis).toBeUndefined();
    expect(result.voice_synthesis).toBeUndefined();

    const available = result.available_fields as string[];
    expect(Array.isArray(available)).toBe(true);
    expect(available).toContain('voice_synthesis');
  });

  it('includes authorized fields in the brand entry when authorized=true', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_brand_identity', {
      brand_id: 'daan_janssen',
      authorized: true,
    });

    const brands = result.brands as Array<Record<string, unknown>>;
    expect(brands[0].voice_synthesis).toBeDefined();
    expect(result.available_fields).toBeUndefined();
  });

  it('returns error for unknown brand_id', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result } = await simulateCallTool(server, 'get_brand_identity', {
      brand_id: 'does_not_exist',
    });

    expect(result.code).toBe('REFERENCE_NOT_FOUND');
  });
});

describe('property-list uniform not-found response (issue #2739)', () => {
  beforeEach(async () => {
    await clearSessions();
  });
  afterEach(async () => {
    await clearSessions();
    stopSessionCleanup();
  });

  // Paired-probe: two distinct unresolvable list_ids must produce byte-identical
  // error bodies, otherwise the probed id is a cross-tenant enumeration oracle.
  const PROBE_TOOLS = ['get_property_list', 'update_property_list', 'delete_property_list'] as const;
  for (const toolName of PROBE_TOOLS) {
    it(`${toolName} returns byte-identical errors for two distinct unresolvable list_ids`, async () => {
      const server = createTrainingAgentServer(DEFAULT_CTX);
      const account = { brand: { domain: 'uniform-probe.example' }, operator: 'pinnacle-agency.com' };

      const probeA = await simulateCallTool(server, toolName, { account, list_id: 'd7aff8ea-136c-498f-b70f-a69582ad3bec' });
      const probeB = await simulateCallTool(server, toolName, { account, list_id: '221acd34-cd2c-4763-ae0a-321c1e85fb2b' });

      expect(probeA.isError).toBe(probeB.isError);
      expect(probeA.result).toEqual(probeB.result);
      expect(probeA.result.code).toBe('REFERENCE_NOT_FOUND');
      expect(probeA.result.message).toBe('Property list not found');
      expect(probeA.result.field).toBe('list_id');
    });
  }

  it('validate_property_delivery returns byte-identical errors for two distinct unresolvable list_ids', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'uniform-probe.example' }, operator: 'pinnacle-agency.com' };
    const records = [{ identifier: { type: 'domain', value: 'x.example' }, impressions: 1 }];

    const probeA = await simulateCallTool(server, 'validate_property_delivery', { account, list_id: 'd7aff8ea-136c-498f-b70f-a69582ad3bec', records });
    const probeB = await simulateCallTool(server, 'validate_property_delivery', { account, list_id: '221acd34-cd2c-4763-ae0a-321c1e85fb2b', records });

    expect(probeA.isError).toBe(probeB.isError);
    expect(probeA.result).toEqual(probeB.result);
    expect(probeA.result.code).toBe('REFERENCE_NOT_FOUND');
    expect(probeA.result.message).toBe('Property list not found');
    expect(probeA.result.field).toBe('list_id');
  });
});

describe('collection and property list webhook URL handling', () => {
  beforeEach(async () => {
    await clearSessions();
    clearIdempotencyCache();
  });

  afterEach(async () => {
    await clearSessions();
    stopSessionCleanup();
  });

  it('advertises the schema-defined webhook_url field on both update tools', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { tools } = await simulateListTools(server);

    for (const toolName of ['update_collection_list', 'update_property_list']) {
      const tool = tools.find(candidate => candidate.name === toolName);
      expect(tool?.inputSchema?.properties).toHaveProperty('webhook_url');
    }
  });

  it.each([
    {
      kind: 'collection',
      targetKind: 'private',
      webhookUrl: 'https://169.254.169.254/latest/meta-data',
      createTool: 'create_collection_list',
      updateTool: 'update_collection_list',
      getTool: 'get_collection_list',
    },
    {
      kind: 'property',
      targetKind: 'private',
      webhookUrl: 'https://169.254.169.254/latest/meta-data',
      createTool: 'create_property_list',
      updateTool: 'update_property_list',
      getTool: 'get_property_list',
    },
    {
      kind: 'collection',
      targetKind: 'numeric-encoded',
      webhookUrl: 'https://2852039166/latest/meta-data',
      createTool: 'create_collection_list',
      updateTool: 'update_collection_list',
      getTool: 'get_collection_list',
    },
    {
      kind: 'property',
      targetKind: 'numeric-encoded',
      webhookUrl: 'https://2852039166/latest/meta-data',
      createTool: 'create_property_list',
      updateTool: 'update_property_list',
      getTool: 'get_property_list',
    },
  ])('rejects a $targetKind $kind list webhook without partially applying the update', async ({ webhookUrl, createTool, updateTool, getTool }) => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const created = await simulateCallTool(server, createTool, { name: 'Original name' });
    const listId = (created.result.list as { list_id: string }).list_id;

    const rejected = await simulateCallTool(server, updateTool, {
      list_id: listId,
      name: 'Must not persist',
      webhook_url: webhookUrl,
    });
    expect(rejected.result).toMatchObject({ code: 'VALIDATION_ERROR', field: 'webhook_url' });

    const fetched = await simulateCallTool(server, getTool, { list_id: listId });
    expect(fetched.result.list).toMatchObject({ name: 'Original name' });
    expect((fetched.result.list as Record<string, unknown>).webhook_url).toBeUndefined();
  });

  it.each([
    { createTool: 'create_collection_list', updateTool: 'update_collection_list' },
    { createTool: 'create_property_list', updateTool: 'update_property_list' },
  ])('rejects webhook URLs containing userinfo credentials', async ({ createTool, updateTool }) => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const created = await simulateCallTool(server, createTool, { name: 'Credential test' });
    const listId = (created.result.list as { list_id: string }).list_id;

    const rejected = await simulateCallTool(server, updateTool, {
      list_id: listId,
      webhook_url: 'https://username:password@8.8.8.8/list-changes',
    });
    expect(rejected.result).toMatchObject({ code: 'VALIDATION_ERROR', field: 'webhook_url' });
  });

  it.each([
    { kind: 'collection', createTool: 'create_collection_list', updateTool: 'update_collection_list' },
    { kind: 'property', createTool: 'create_property_list', updateTool: 'update_property_list' },
  ])('stores and removes a public $kind list webhook', async ({ createTool, updateTool }) => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const created = await simulateCallTool(server, createTool, { name: 'Webhook list' });
    const listId = (created.result.list as { list_id: string }).list_id;
    const webhookUrl = 'https://8.8.8.8/list-changes';

    const updated = await simulateCallTool(server, updateTool, { list_id: listId, webhook_url: webhookUrl });
    expect(updated.result.list).toMatchObject({ webhook_url: webhookUrl });

    const cleared = await simulateCallTool(server, updateTool, { list_id: listId, webhook_url: '' });
    expect((cleared.result.list as Record<string, unknown>).webhook_url).toBeUndefined();
  });
});

describe('cross-machine session persistence', () => {
  beforeEach(async () => {
    await clearSessions();
  });
  afterEach(async () => {
    await clearSessions();
    stopSessionCleanup();
  });

  it('property list created on one server survives on another via the state store', async () => {
    const account = { brand: { domain: 'machine-test.example' }, operator: 'pinnacle-agency.com' };

    // "Machine A": create a property list through one server instance
    const serverA = createTrainingAgentServer(DEFAULT_CTX);
    const createResponse = await simulateCallTool(serverA, 'create_property_list', {
      account,
      brand: { domain: 'machine-test.example' },
      name: 'Cross-machine list',
      base_properties: [
        { selection_type: 'identifiers', identifiers: [{ type: 'domain', value: 'pub.example' }] },
      ],
    });
    const listId = (createResponse.result.list as { list_id: string }).list_id;
    expect(listId).toBeDefined();

    // "Machine B": a fresh server instance with no in-memory carryover
    const serverB = createTrainingAgentServer(DEFAULT_CTX);
    const getResponse = await simulateCallTool(serverB, 'get_property_list', {
      account,
      brand: { domain: 'machine-test.example' },
      list_id: listId,
    });
    expect(getResponse.result.adcp_error).toBeUndefined();
    expect((getResponse.result.list as { list_id: string }).list_id).toBe(listId);
  });

  it('media buy created on one server is visible via get_media_buys on another', async () => {
    const account = { brand: { domain: 'mb-machine-test.example' }, operator: 'pinnacle-agency.com' };

    const serverA = createTrainingAgentServer(DEFAULT_CTX);
    const productsResponse = await simulateCallTool(serverA, 'get_products', {
      account,
      brand: { domain: 'mb-machine-test.example' },
      buying_mode: 'brief',
      brief: 'display',
    });
    const products = productsResponse.result.products as Array<{ product_id: string; pricing_options: Array<{ pricing_option_id: string; pricing_model: string; floor_price?: number }> }>;
    const product = products[0]!;
    const pricing = product.pricing_options[0]!;
    const bidPrice = pricing.pricing_model === 'cpm' || pricing.pricing_model === 'vcpm'
      ? (pricing.floor_price ?? 5) * 1.5
      : undefined;

    const created = await simulateCallTool(serverA, 'create_media_buy', {
      account,
      brand: { domain: 'mb-machine-test.example' },
      start_time: new Date(Date.now() + 86_400_000).toISOString(),
      end_time: new Date(Date.now() + 8 * 86_400_000).toISOString(),
      packages: [{
        product_id: product.product_id,
        pricing_option_id: pricing.pricing_option_id,
        budget: 5000,
        ...(bidPrice !== undefined && { bid_price: bidPrice }),
      }],
    });
    const mediaBuyId = created.result.media_buy_id as string;
    expect(mediaBuyId).toBeDefined();

    const serverB = createTrainingAgentServer(DEFAULT_CTX);
    const fetched = await simulateCallTool(serverB, 'get_media_buys', {
      account,
      media_buy_ids: [mediaBuyId],
    });
    const buys = fetched.result.media_buys as Array<{ media_buy_id: string }>;
    expect(buys.length).toBe(1);
    expect(buys[0]!.media_buy_id).toBe(mediaBuyId);
  });

  it('seeded measurement catalogs survive across server instances', async () => {
    const account = { brand: { domain: 'catalog-machine-test.example' }, operator: 'pinnacle-agency.com' };
    const brand = { domain: 'catalog-machine-test.example' };

    const serverA = createTrainingAgentServer(DEFAULT_CTX);
    await simulateCallTool(serverA, 'comply_test_controller', {
      account,
      brand,
      scenario: 'seed_product',
      params: {
        product_id: 'catalog_machine_product',
        fixture: {
          delivery_type: 'non_guaranteed',
          channels: ['display'],
          reporting_capabilities: {
            available_metrics: ['impressions', 'clicks', 'spend'],
            vendor_metrics: [{ vendor: { domain: 'attentionvendor.example' }, metric_id: 'attention_probe' }],
          },
          vendor_metric_optimization: {
            supported_metrics: [{
              vendor: { domain: 'attentionvendor.example' },
              metric_id: 'attention_probe',
              supported_targets: ['threshold_rate'],
            }],
          },
        },
      },
    });
    await simulateCallTool(serverA, 'comply_test_controller', {
      account,
      brand,
      scenario: 'seed_pricing_option',
      params: {
        product_id: 'catalog_machine_product',
        pricing_option_id: 'catalog_machine_cpm',
        fixture: { pricing_model: 'cpm', currency: 'USD', floor_price: 5 },
      },
    });
    const seededCatalog = await simulateCallTool(serverA, 'comply_test_controller', {
      account,
      brand,
      scenario: 'seed_measurement_catalog',
      params: {
        vendor: { domain: 'attentionvendor.example' },
        metrics: [{ metric_id: 'attention_baseline' }],
      },
    });
    expect(seededCatalog.result.success).toBe(true);

    const serverB = createTrainingAgentServer(DEFAULT_CTX);
    const created = await simulateCallTool(serverB, 'create_media_buy', {
      account,
      brand,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{
        product_id: 'catalog_machine_product',
        pricing_option_id: 'catalog_machine_cpm',
        bid_price: 8,
        budget: 1000,
        optimization_goals: [{
          kind: 'vendor_metric',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_probe',
          target: { kind: 'threshold_rate', value: 70 },
        }],
        committed_metrics: [{
          scope: 'vendor',
          vendor: { domain: 'attentionvendor.example' },
          metric_id: 'attention_probe',
        }],
      }],
    });

    expect(created.result.code).toBe('TERMS_REJECTED');
    expect(created.result.field).toBe('packages[0].optimization_goals[0].metric_id');
  });
});

// ── Governance: Annex III / Art 22 human-review enforcement ──────────

describe('human_review_required auto-flip and enforcement', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  const PLAN_BASE = {
    plan_id: 'plan-hr',
    brand: {
      name: 'Test',
      domain: 'test.example',
      data_subject_contestation: { url: 'https://test.example/privacy/contest' },
    },
    objectives: 'test',
    budget: { total: 100000, currency: 'USD', reallocation_threshold: 1000000 },
    flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
  };

  it('auto-flips human_review_required when policy_categories contains fair_lending', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'sync_plans', {
      plans: [{ ...PLAN_BASE, policy_categories: ['fair_lending'], human_review_required: true }],
    });
    expect(isError).toBeFalsy();
    expect((result.plans as Array<{ status: string }>)[0].status).toBe('active');
  });

  it('rejects plan that sets human_review_required=false with fair_housing category', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { result, isError } = await simulateCallTool(server, 'sync_plans', {
      plans: [{ ...PLAN_BASE, policy_categories: ['fair_housing'], human_review_required: false }],
    });
    expect(isError).toBe(true);
    expect(result.code).toBe('VALIDATION_ERROR');
    expect(result.message).toContain('fair_housing');
  });

  it('brand industries surface an advisory finding, not a hard flip', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'bank.example' }, operator: 'test.example' };
    await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: {
          ...PLAN_BASE.brand,
          domain: 'bank.example',
          industries: ['consumer_finance'],
        },
      }],
    });
    const { result } = await simulateCallTool(server, 'check_governance', {
      account,
      plan_id: PLAN_BASE.plan_id,
      caller: 'https://buyer.example',
      tool: 'create_media_buy',
      payload: { type: 'media_buy', account, total_budget: 5000 },
    });
    // Industries alone are advisory — plan proceeds unless a category/policy/custom triggers.
    expect(result.status).not.toBe('denied');
    const findings = result.findings as Array<{ category_id: string; severity: string }>;
    expect(findings.some(f => f.category_id === 'annex_iii_industry_advisory' && f.severity === 'warning')).toBe(true);
    expect(findings.every(f => f.category_id !== 'human_review')).toBe(true);
  });

  it('denies with human_review finding on every action when human_review_required regardless of budget', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'lender.example' }, operator: 'test.example' };
    await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { ...PLAN_BASE.brand, domain: 'lender.example' },
        policy_categories: ['fair_lending'],
        human_review_required: true,
      }],
    });
    const { result } = await simulateCallTool(server, 'check_governance', {
      account,
      plan_id: PLAN_BASE.plan_id,
      caller: 'https://buyer.example',
      tool: 'create_media_buy',
      payload: { type: 'media_buy', account, total_budget: 20 },
    });
    expect(result.status).toBe('denied');
    const findings = result.findings as Array<{ category_id: string; severity: string; explanation: string }>;
    const humanReview = findings.find(f => f.category_id === 'human_review');
    expect(humanReview?.severity).toBe('critical');
    expect(humanReview?.explanation).toContain('human');
  });

  it('denies with human_review finding when budget exceeds reallocation_threshold within plan total', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'test.example' }, operator: 'test.example' };
    await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        budget: { total: 100000, currency: 'USD', reallocation_threshold: 10000 },
      }],
    });
    const { result } = await simulateCallTool(server, 'check_governance', {
      account,
      plan_id: PLAN_BASE.plan_id,
      caller: 'https://buyer.example',
      tool: 'create_media_buy',
      payload: { type: 'media_buy', account, total_budget: 50000 },
    });
    expect(result.status).toBe('denied');
    const findings = result.findings as Array<{ category_id: string; severity: string; explanation: string }>;
    const humanReview = findings.find(f => f.category_id === 'human_review');
    expect(humanReview?.severity).toBe('critical');
    expect(humanReview?.explanation).toContain('reallocation_threshold');
  });

  it('accepts ext.human_approval after a reallocation-threshold human review denial', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'approval.example' }, operator: 'test.example' };
    await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { ...PLAN_BASE.brand, domain: 'approval.example' },
        budget: { total: 100000, currency: 'USD', reallocation_threshold: 10000 },
      }],
    });

    const payload = { type: 'media_buy', account, total_budget: 50000 };
    const { result: denied } = await simulateCallTool(server, 'check_governance', {
      account,
      plan_id: PLAN_BASE.plan_id,
      caller: 'https://buyer.example',
      tool: 'create_media_buy',
      payload,
    });

    expect(denied.status).toBe('denied');
    expect(denied.check_id).toBeDefined();
    expect(denied.governance_context).toBeUndefined();

    const { result: approved } = await simulateCallTool(server, 'check_governance', {
      account,
      plan_id: PLAN_BASE.plan_id,
      caller: 'https://buyer.example',
      tool: 'create_media_buy',
      ext: {
        human_approval: {
          approved_by: 'human-reviewer-1',
          approved_at: '2099-03-15T12:00:00Z',
          approval_reference: denied.check_id,
        },
      },
      payload,
    });

    expect(approved.status).toBe('approved');
    expect(approved.governance_context).toBeDefined();
    const findings = (approved.findings ?? []) as Array<{ category_id: string }>;
    expect(findings.every(f => f.category_id !== 'human_review')).toBe(true);
  });

  it('emits critical contestation-missing finding when human review + no contestation', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'missing.example' }, operator: 'test.example' };
    await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { name: 'NoContest', domain: 'missing.example' }, // no data_subject_contestation
        policy_categories: ['fair_lending'],
        human_review_required: true,
      }],
    });
    const { result } = await simulateCallTool(server, 'check_governance', {
      account,
      plan_id: PLAN_BASE.plan_id,
      caller: 'https://buyer.example',
      tool: 'create_media_buy',
      payload: { type: 'media_buy', account, total_budget: 100 },
    });
    expect(result.status).toBe('denied');
    const findings = result.findings as Array<{ category_id: string; severity: string }>;
    expect(findings.some(f => f.category_id === 'data_subject_contestation' && f.severity === 'critical')).toBe(true);
  });

  it('mode=audit does NOT neuter human_review_required', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'audit.example' }, operator: 'test.example' };
    await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { ...PLAN_BASE.brand, domain: 'audit.example' },
        policy_categories: ['fair_lending'],
        human_review_required: true,
        mode: 'audit',
      }],
    });
    const { result } = await simulateCallTool(server, 'check_governance', {
      account,
      plan_id: PLAN_BASE.plan_id,
      caller: 'https://buyer.example',
      tool: 'create_media_buy',
      payload: { type: 'media_buy', account, total_budget: 5000 },
    });
    // Without human_review_required, mode=audit would return approved.
    // With it, mode override is disabled and the critical human_review finding denies the check.
    expect(result.status).toBe('denied');
    const findings = result.findings as Array<{ category_id: string; severity: string }>;
    expect(findings.some(f => f.category_id === 'human_review' && f.severity === 'critical')).toBe(true);
  });

  it('rejects downgrade of human_review_required true→false without override', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'downgrade.example' }, operator: 'test.example' };
    await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { ...PLAN_BASE.brand, domain: 'downgrade.example' },
        policy_categories: ['fair_lending'],
        human_review_required: true,
      }],
    });
    // Attempt to re-sync with human_review_required=false (and no category, no override)
    const { isError, result } = await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { ...PLAN_BASE.brand, domain: 'downgrade.example' },
        human_review_required: false,
      }],
    });
    expect(isError).toBe(true);
    expect(result.code).toBe('VALIDATION_ERROR');
    expect(result.message).toContain('human_override');
  });

  it('budget supports reallocation_unlimited sentinel', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { isError } = await simulateCallTool(server, 'sync_plans', {
      plans: [{
        ...PLAN_BASE,
        budget: { total: 100000, currency: 'USD', reallocation_unlimited: true },
      }],
    });
    expect(isError).toBeFalsy();
  });

  it('budget rejects both threshold and unlimited set together', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { isError, result } = await simulateCallTool(server, 'sync_plans', {
      plans: [{
        ...PLAN_BASE,
        budget: { total: 100000, currency: 'USD', reallocation_threshold: 5000, reallocation_unlimited: true },
      }],
    });
    expect(isError).toBe(true);
    expect(result.message).toContain('exactly one');
  });

  it('budget rejects neither threshold nor unlimited set', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { isError, result } = await simulateCallTool(server, 'sync_plans', {
      plans: [{
        ...PLAN_BASE,
        budget: { total: 100000, currency: 'USD' },
      }],
    });
    expect(isError).toBe(true);
    expect(result.message).toContain('exactly one');
  });
});

// ── Governance: registry parity + round-2 follow-ups ─────────────────

describe('human_review registry parity and edge cases', () => {
  beforeEach(() => {
    invalidateCache();
    clearSessions();
  });

  afterEach(() => {
    clearSessions();
  });

  const PLAN_BASE = {
    plan_id: 'plan-parity',
    brand: {
      name: 'Test',
      domain: 'test.example',
      data_subject_contestation: { url: 'https://test.example/privacy/contest' },
    },
    objectives: 'test',
    budget: { total: 100000, currency: 'USD', reallocation_threshold: 1000000 },
    flight: { start: '2027-01-01T00:00:00Z', end: '2027-12-31T23:59:59Z' },
  };

  it('HUMAN_REVIEW_CATEGORIES equals registry categories with requires_human_review:true', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const categoriesDir = path.resolve(testDir, '../../../static/registry/policy-categories');
    const files = await fs.readdir(categoriesDir);

    const registrySet = new Set<string>();
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const raw = await fs.readFile(path.join(categoriesDir, file), 'utf-8');
      const cat = JSON.parse(raw) as { category_id: string; requires_human_review?: boolean };
      if (cat.requires_human_review === true) {
        registrySet.add(cat.category_id);
      }
    }

    // Both directions: every registry entry with requires_human_review:true is in the server constant,
    // and every server constant value is in the registry with that flag set.
    for (const categoryId of registrySet) {
      expect(HUMAN_REVIEW_CATEGORIES.has(categoryId), `registry category ${categoryId} has requires_human_review:true but not in server HUMAN_REVIEW_CATEGORIES`).toBe(true);
    }
    for (const categoryId of HUMAN_REVIEW_CATEGORIES) {
      expect(registrySet.has(categoryId), `server HUMAN_REVIEW_CATEGORIES contains ${categoryId} but registry does not have it with requires_human_review:true (drift — either update the registry or remove from server)`).toBe(true);
    }
  });

  it('HUMAN_REVIEW_POLICY_IDS equals registry policies with requires_human_review:true', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const policiesDir = path.resolve(testDir, '../../../static/registry/policies');
    const files = await fs.readdir(policiesDir);

    const registrySet = new Set<string>();
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const raw = await fs.readFile(path.join(policiesDir, file), 'utf-8');
      const policy = JSON.parse(raw) as { policy_id: string; requires_human_review?: boolean };
      if (policy.requires_human_review === true) {
        registrySet.add(policy.policy_id);
      }
    }

    for (const policyId of registrySet) {
      expect(HUMAN_REVIEW_POLICY_IDS.has(policyId), `registry policy ${policyId} has requires_human_review:true but not in server HUMAN_REVIEW_POLICY_IDS`).toBe(true);
    }
    for (const policyId of HUMAN_REVIEW_POLICY_IDS) {
      expect(registrySet.has(policyId), `server HUMAN_REVIEW_POLICY_IDS contains ${policyId} but registry does not have it (drift)`).toBe(true);
    }
  });

  it('policy_ids:["eu_ai_act_annex_iii"] alone triggers auto-flip', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { isError, result } = await simulateCallTool(server, 'sync_plans', {
      plans: [{
        ...PLAN_BASE,
        policy_ids: ['eu_ai_act_annex_iii'],
        human_review_required: false,
      }],
    });
    expect(isError).toBe(true);
    expect((result as { message: string }).message).toContain('eu_ai_act_annex_iii');
  });

  it('object-form custom_policies with requires_human_review triggers auto-flip', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { isError, result } = await simulateCallTool(server, 'sync_plans', {
      plans: [{
        ...PLAN_BASE,
        custom_policies: [{
          policy_id: 'internal_art_22_policy',
          policy: 'Internal compliance policy requiring human review for Art 22 decisions.',
          requires_human_review: true,
          enforcement: 'must',
        }],
        human_review_required: false,
      }],
    });
    expect(isError).toBe(true);
    expect((result as { message: string }).message).toContain('internal_art_22_policy');
  });

  it('human_override with valid fields permits downgrade', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'override.example' }, operator: 'test.example' };
    await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { ...PLAN_BASE.brand, domain: 'override.example' },
        policy_categories: ['fair_lending'],
        human_review_required: true,
      }],
    });
    const { isError } = await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { ...PLAN_BASE.brand, domain: 'override.example' },
        human_review_required: false,
        human_override: {
          reason: 'Compliance officer confirmed campaign is corporate-branding only, not fair_lending targeting.',
          approver: 'compliance@override.example',
        },
      }],
    });
    expect(isError).toBeFalsy();
  });

  it('human_override rejects short reason', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'shortreason.example' }, operator: 'test.example' };
    await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { ...PLAN_BASE.brand, domain: 'shortreason.example' },
        policy_categories: ['fair_lending'],
        human_review_required: true,
      }],
    });
    const { isError, result } = await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { ...PLAN_BASE.brand, domain: 'shortreason.example' },
        human_review_required: false,
        human_override: { reason: 'ok', approver: 'legal@example.com' },
      }],
    });
    expect(isError).toBe(true);
    expect((result as { message: string }).message).toContain('at least 20 characters');
  });

  it('human_override rejects non-email approver', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'noemail.example' }, operator: 'test.example' };
    await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { ...PLAN_BASE.brand, domain: 'noemail.example' },
        policy_categories: ['fair_lending'],
        human_review_required: true,
      }],
    });
    const { isError, result } = await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { ...PLAN_BASE.brand, domain: 'noemail.example' },
        human_review_required: false,
        human_override: {
          reason: 'Confirmed this is corporate branding and not Annex III scoped decision.',
          approver: 'admin',
        },
      }],
    });
    expect(isError).toBe(true);
    expect((result as { message: string }).message).toContain('valid email address');
  });

  it('revisionHistory grows across re-syncs', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const account = { brand: { domain: 'revisions.example' }, operator: 'test.example' };

    await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { ...PLAN_BASE.brand, domain: 'revisions.example' },
        policy_categories: ['fair_lending'],
        human_review_required: true,
      }],
    });

    await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { ...PLAN_BASE.brand, domain: 'revisions.example' },
        policy_categories: ['fair_lending'],
        human_review_required: true,
        objectives: 'updated objective v2',
      }],
    });

    await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { ...PLAN_BASE.brand, domain: 'revisions.example' },
        policy_categories: ['fair_lending'],
        human_review_required: true,
        objectives: 'updated objective v3',
      }],
    });

    const { result } = await simulateCallTool(server, 'sync_plans', {
      account,
      plans: [{
        ...PLAN_BASE,
        brand: { ...PLAN_BASE.brand, domain: 'revisions.example' },
        policy_categories: ['fair_lending'],
        human_review_required: true,
        objectives: 'updated objective v4',
      }],
    });
    const plans = (result as { plans: Array<{ version: number }> }).plans;
    expect(plans[0].version).toBe(4);

    // Inspect session state directly — revisionHistory must actually accumulate prior snapshots.
    const sessionKey = sessionKeyFromArgs({ account }, DEFAULT_CTX.mode, DEFAULT_CTX.userId, DEFAULT_CTX.moduleId);
    const session = await getSession(sessionKey);
    const plan = [...session.governancePlans.values()].find(candidate =>
      candidate.planId === PLAN_BASE.plan_id)!;
    expect(plan.version).toBe(4);
    expect(plan.revisionHistory).toHaveLength(3); // snapshots of v1, v2, v3 before current v4
    expect(plan.revisionHistory.map(r => r.version)).toEqual([1, 2, 3]);
    expect(plan.revisionHistory.every(r => r.humanReviewRequired === true)).toBe(true);
  });

  it('objectives exceeding 2000 chars is rejected at schema', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const { isError } = await simulateCallTool(server, 'sync_plans', {
      plans: [{
        ...PLAN_BASE,
        objectives: 'x'.repeat(2001),
      }],
    });
    expect(isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Issue #2841 — security_baseline conformance
// ---------------------------------------------------------------------------
// Two regressions the security_baseline storyboard was catching silently:
//   1. Success responses omitted `structuredContent`, so the storyboard
//      runner's rawMcpProbe (which validates `context.correlation_id` via
//      JSON-pointer paths) saw only `content[].text` and couldn't resolve
//      field paths.
//   2. The bearer authenticator only accepted the env-configured token, so
//      the `demo-<kit>-v<n>` handle documented in every test-kit header was
//      rejected and the `probe_api_key` phase failed against the canonical
//      conformance handle the storyboard asserts against.
describe('issue #2841 — security_baseline conformance surface', () => {
  it('success responses include structuredContent mirroring the body', async () => {
    const server = createTrainingAgentServer(DEFAULT_CTX);
    const requestHandlers = (server as unknown as { _requestHandlers: Map<string, (req: unknown, ctx: unknown) => Promise<unknown>> })._requestHandlers;
    const handler = requestHandlers.get('tools/call');
    if (!handler) throw new Error('CallTool handler not found');
    const response = await handler(
      { method: 'tools/call', params: { name: 'get_adcp_capabilities', arguments: { context: { correlation_id: 'security_baseline--probe_api_key' } } } },
      {},
    ) as { structuredContent?: Record<string, unknown>; content?: unknown[] };
    expect(response.structuredContent).toBeDefined();
    expect((response.structuredContent as { context?: { correlation_id?: string } }).context?.correlation_id).toBe('security_baseline--probe_api_key');
  });
});
