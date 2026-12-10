/**
 * #8487: a caller pinned below 3.3 gets the shape of the release the response
 * echoes. versioning.mdx ("Server shapes to the served release"): the
 * response validates against that release's schema and omits what the
 * release does not define.
 *
 * Every route is driven through the same read and lifecycle flow at 3.3, 3.2,
 * 3.1 and 3.0, and at the retained 3.3-rc.3 exact pin where the route serves
 * it (RETAINED_PIN_ROUTES), and every response is held to three checks:
 *
 * - No field the source schemas mark as added after the served release
 *   (`x-added-in`). This catches a 3.3 field under an object 3.2 leaves open,
 *   which the 3.2 schema cannot catch.
 * - The response validates against the served release's own bundle, as
 *   stable SDKs validate it (16.x against 3.2.7). This catches anything new
 *   under an object the release closes, annotated or not, and any field or
 *   enum value an older release requires or lacks.
 * - A tool the served release does not define is refused (VERSION_UNSUPPORTED,
 *   or "Unknown tool" on /mcp) rather than answered with a payload that
 *   release cannot validate.
 *
 * The hosted preview (#8181, candidate-version.ts) retired at 3.3 GA, so 3.3
 * is graded as the stable line. The last preview, 3.3-rc.3, is the retained
 * checkpoint (types.ts): an exact pin is echoed and every response validates
 * against its published bundle. The local candidate wire contract is covered
 * in tests/unit/training-agent-candidate-version.test.ts.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import http from 'node:http';
import { getCanonicalToolValidator } from '@adcp/sdk/schemas';
import { fieldsAddedAfterRelease } from '../served-release-fields.js';
import { clearSessions, stopSessionCleanup } from '../state.js';
import { clearAccountStore } from '../account-handlers.js';
import { TRAINING_AGENT_HOSTED_PREVIEW, TRAINING_AGENT_PREVIEW_ADCP_VERSION } from '../candidate-version.js';
import { TRAINING_AGENT_RETAINED_PREVIEW_ADCP_VERSION } from '../types.js';

process.env.PUBLIC_TEST_AGENT_TOKEN = 'served-release-shape-token';

const TOKEN = 'served-release-shape-token';

/** The last hosted preview, served only to an exact pin. */
const RETAINED_PREVIEW = TRAINING_AGENT_RETAINED_PREVIEW_ADCP_VERSION;

/** Stable releases, then the retained 3.3 preview checkpoint. */
const VERSIONS = ['3.3', '3.2', '3.1', '3.0', RETAINED_PREVIEW] as const;

/** Releases that carry the experimental 3.3 surfaces (holds, collections). */
const SERVES_33_SURFACES: ReadonlySet<string> = new Set(['3.3', RETAINED_PREVIEW]);

/**
 * Routes that serve the retained preview to an exact pin: the v5 route and the
 * sales tenant list their releases explicitly, as they do for the retained
 * 3.2-rc.7 (#7841). The other tenant registries negotiate only the releases
 * @adcp/sdk bundles and refuse an exact prerelease pin with VERSION_UNSUPPORTED.
 * The retired hosted preview registry served 3.3-rc.3 on every tenant route.
 */
const RETAINED_PIN_ROUTES: ReadonlySet<string> = new Set(['', 'sales']);

/** The source response schema each tool is graded against for `x-added-in`. */
const RESPONSE_SCHEMAS: Record<string, string> = {
  get_adcp_capabilities: 'protocol/get-adcp-capabilities-completed.json',
  list_accounts: 'account/list-accounts-completed.json',
  get_products: 'media-buy/get-products-completed.json',
  list_products: 'media-buy/list-products-completed.json',
  request_proposals: 'media-buy/request-proposals-completed.json',
  refine_proposals: 'media-buy/refine-proposals-completed.json',
  create_media_buy: 'media-buy/create-media-buy-completed.json',
  get_media_buys: 'media-buy/get-media-buys-completed.json',
  update_media_buy: 'media-buy/update-media-buy-completed.json',
  get_media_buy_delivery: 'media-buy/get-media-buy-delivery-completed.json',
  list_creative_formats: 'media-buy/list-creative-formats-completed.json',
  sync_creatives: 'creative/sync-creatives-completed.json',
  list_creatives: 'creative/list-creatives-completed.json',
  preview_creative: 'creative/preview-creative-completed.json',
  list_transformers: 'creative/list-transformers-completed.json',
  get_signals: 'signals/get-signals-completed.json',
  list_property_lists: 'property/list-property-lists-completed.json',
  create_property_list: 'property/create-property-list-completed.json',
  get_property_list: 'property/get-property-list-completed.json',
  list_collection_lists: 'collection/list-collection-lists-completed.json',
  list_content_standards: 'content-standards/list-content-standards-completed.json',
  get_creative_features: 'creative/get-creative-features-completed.json',
  get_brand_identity: 'brand/get-brand-identity-completed.json',
  get_rights: 'brand/get-rights-completed.json',
  acquire_rights: 'brand/acquire-rights-completed.json',
  search_brands: 'brand/search-brands-completed.json',
  list_tasks: 'core/tasks-list-response.json',
  sync_audiences: 'media-buy/sync-audiences-completed.json',
  sync_event_sources: 'media-buy/sync-event-sources-completed.json',
};

// list_creatives runs before sync_creatives so it lists the seeded canonical
// (format_kind) library creative a 3.0 caller must see by format_id.
const MEDIA_BUY_FLOW = [
  'list_creative_formats', 'get_products', 'list_products', 'create_media_buy', 'get_media_buys',
  'update_media_buy', 'get_media_buy_delivery', 'list_creatives', 'sync_creatives', 'preview_creative',
] as const;

/** Each route's tools, in call order (later calls read earlier results). */
const ROUTES: Record<string, readonly string[]> = {
  // request_proposals then a finalizing refine_proposals: the experimental
  // 3.3 hold fields reach 3.3 callers and never a 3.2 or older one (#8181).
  sales: [
    'get_adcp_capabilities', 'list_accounts', ...MEDIA_BUY_FLOW, 'request_proposals', 'refine_proposals',
    'list_tasks', 'sync_audiences', 'sync_event_sources',
  ],
  signals: ['get_adcp_capabilities', 'list_accounts', 'get_signals', 'list_tasks'],
  governance: ['get_adcp_capabilities', 'list_accounts', 'list_property_lists', 'create_property_list', 'get_property_list', 'list_collection_lists', 'list_content_standards', 'get_creative_features', 'list_tasks'],
  creative: ['get_adcp_capabilities', 'list_accounts', 'list_creative_formats', 'list_creatives', 'list_transformers', 'list_tasks'],
  'creative-builder': ['get_adcp_capabilities', 'list_accounts', 'list_creative_formats', 'list_transformers', 'list_tasks'],
  brand: ['get_adcp_capabilities', 'list_accounts', 'get_brand_identity', 'get_rights', 'acquire_rights', 'search_brands', 'list_tasks'],
  si: ['get_adcp_capabilities', 'list_accounts', 'list_tasks'],
  // The v5 route the SDK's `test-mcp` alias and the public examples call.
  '': [
    'get_adcp_capabilities', 'list_accounts', ...MEDIA_BUY_FLOW, 'get_signals', 'list_property_lists',
    'create_property_list', 'get_property_list', 'list_collection_lists', 'list_content_standards',
    'get_brand_identity', 'get_rights', 'acquire_rights', 'search_brands', 'sync_audiences', 'sync_event_sources',
  ],
};

/**
 * Root envelope keys a release's closed task root may not list: the
 * `adcp_version` echo every response carries (versioning.mdx; the 3.2
 * list_products root omits it, 3.3 adds it) and the envelope `status` the v5
 * route stamps. SDK clients relax the response root for both.
 */
const ROOT_ENVELOPE_KEYS = new Set(['adcp_version', 'status']);

interface Called {
  structured: Record<string, unknown> | undefined;
  raw: unknown;
}

/** Results earlier calls in one route/version flow hand to later ones. */
interface FlowState {
  products?: Array<Record<string, unknown>>;
  formatId?: Record<string, unknown>;
  mediaBuyId?: string;
  propertyListId?: string;
  rights?: { rightsId: string; pricingOptionId: string };
  draftId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function rpc(url: string, id: number, method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params && { params }) }),
  });
  return response.json() as Promise<Record<string, unknown>>;
}

/** Arguments for `tool`, or undefined when the flow lacks what it needs. */
function argsFor(tool: string, label: string, version: string, state: FlowState): Record<string, unknown> | undefined {
  const key = (suffix: string) => `served-release-${label}-${version}-${suffix}`;
  const image = { asset_type: 'image', url: 'https://cdn.example.com/served-release.png', width: 300, height: 250 };
  switch (tool) {
    case 'get_products':
      // Every release still sends include_collections: get_products accepts
      // unknown fields and the flag was withdrawn from it (adcp#8501), so no
      // release answers with `collections`; list_products carries them.
      return { buying_mode: 'brief', brief: 'Display and video for sports fans in the US', include_collections: true };
    case 'create_media_buy': {
      const product = state.products?.find(candidate => {
        const option = (candidate.pricing_options as Array<Record<string, unknown>> | undefined)?.[0];
        return typeof option?.fixed_price === 'number' && Number(option.min_spend_per_package ?? 0) <= 10_000;
      });
      const option = (product?.pricing_options as Array<Record<string, unknown>> | undefined)?.[0];
      if (!product || !option) return undefined;
      const day = 24 * 60 * 60 * 1000;
      return {
        brand: { domain: `served-release-${label}.example` },
        start_time: new Date(Date.now() + day).toISOString(),
        end_time: new Date(Date.now() + 30 * day).toISOString(),
        idempotency_key: key('media-buy'),
        packages: [{ product_id: product.product_id, pricing_option_id: option.pricing_option_id, budget: 10_000 }],
      };
    }
    case 'request_proposals':
      // A product without a hold-policy fixture: its holds never contend, so
      // every version's run finalizes.
      return {
        brief: 'Sponsorship for the spring launch',
        criteria: { product_ids: ['pinnacle_news_display_premium'] },
        idempotency_key: key('proposals'),
      };
    case 'refine_proposals':
      return state.draftId
        ? { refinements: [{ proposal_id: state.draftId, action: 'finalize' }], idempotency_key: key('finalize') }
        : undefined;
    case 'get_media_buys':
    case 'get_media_buy_delivery':
      return state.mediaBuyId ? { media_buy_ids: [state.mediaBuyId] } : undefined;
    case 'update_media_buy':
      return state.mediaBuyId
        ? { media_buy_id: state.mediaBuyId, paused: true, idempotency_key: key('update') }
        : undefined;
    case 'sync_creatives':
      return state.formatId
        ? {
          idempotency_key: key('creatives'),
          creatives: [{ creative_id: `served_release_${version.replace('.', '_')}`, name: 'Served release creative', format_id: state.formatId, assets: { image } }],
        }
        : undefined;
    case 'preview_creative':
      return state.formatId
        ? { request_type: 'single', format_id: state.formatId, creative_manifest: { format_id: state.formatId, assets: { image } } }
        : undefined;
    case 'get_signals':
      return {
        signal_spec: 'sports fans',
        deliver_to: { deployments: [{ type: 'platform', platform: 'the-trade-desk' }], countries: ['US'] },
      };
    case 'create_property_list':
      return { name: 'Served release list', idempotency_key: key('property-list') };
    case 'get_property_list':
      return state.propertyListId ? { list_id: state.propertyListId } : undefined;
    case 'get_creative_features':
      return { creative_manifest: { format_id: { agent_url: 'https://creative.example.com', id: 'display_300x250' }, assets: { image } } };
    case 'get_brand_identity':
      return { brand_id: 'daan_janssen' };
    case 'get_rights':
      return { query: 'athlete endorsement', uses: ['likeness'] };
    case 'acquire_rights':
      return state.rights
        ? {
          rights_id: state.rights.rightsId,
          pricing_option_id: state.rights.pricingOptionId,
          buyer: { domain: `served-release-${label}.example` },
          campaign: {
            description: 'Served release rights',
            uses: ['likeness'],
            countries: ['NL'],
            estimated_impressions: 100_000,
            start_date: '2099-04-01',
            end_date: '2099-06-30',
          },
          revocation_webhook: {
            url: `https://served-release-${label}.example/webhooks/revocation`,
            authentication: { schemes: ['Bearer'], credentials: 'revocation-token-xxxxxxxxxxxxxxxx' },
          },
          idempotency_key: key('rights'),
        }
        : undefined;
    case 'search_brands':
      return { query: 'speed skating athletes' };
    case 'sync_audiences':
      return {
        idempotency_key: key('audiences'),
        audiences: [{
          audience_id: 'served_release_loyalty', name: 'Served release loyalty', audience_type: 'crm',
          add: [{ external_id: 'member_1', hashed_email: 'a'.repeat(64) }],
        }],
      };
    case 'sync_event_sources':
      return {
        idempotency_key: key('sources'),
        event_sources: [{ event_source_id: 'served_release_pixel', name: 'Served release pixel', event_types: ['purchase'] }],
      };
    default:
      return {};
  }
}

function capture(tool: string, structured: Record<string, unknown>, state: FlowState): void {
  if (tool === 'get_products' && Array.isArray(structured.products)) {
    state.products = structured.products.filter(isRecord);
  }
  if (tool === 'list_creative_formats' && Array.isArray(structured.formats)) {
    const formats = structured.formats.filter(isRecord);
    const display = formats.find(format => isRecord(format.format_id) && String(format.format_id.id).includes('display'));
    if (display && isRecord(display.format_id)) state.formatId = display.format_id;
  }
  if (tool === 'request_proposals' && Array.isArray(structured.proposals) && isRecord(structured.proposals[0])) {
    state.draftId = structured.proposals[0].proposal_id as string;
  }
  if (tool === 'create_media_buy' && typeof structured.media_buy_id === 'string') {
    state.mediaBuyId = structured.media_buy_id;
  }
  if (tool === 'get_rights' && Array.isArray(structured.rights)) {
    const offer = structured.rights.filter(isRecord).find(right => typeof right.rights_id === 'string'
      && Array.isArray(right.pricing_options) && isRecord(right.pricing_options[0]));
    const option = offer && (offer.pricing_options as Array<Record<string, unknown>>)[0];
    if (offer && option && typeof option.pricing_option_id === 'string') {
      state.rights = { rightsId: offer.rights_id as string, pricingOptionId: option.pricing_option_id };
    }
  }
  if (tool === 'create_property_list' && isRecord(structured.list) && typeof structured.list.list_id === 'string') {
    state.propertyListId = structured.list.list_id;
  }
}

describe('served-release response shape below 3.3 (#8487)', () => {
  let server: http.Server;
  let baseUrl: string;
  let rpcId = 1;

  const call = async (url: string, name: string, args: Record<string, unknown>): Promise<Called> => {
    rpcId += 1;
    const raw = await rpc(url, rpcId, 'tools/call', { name, arguments: args });
    const result = raw.result as { structuredContent?: Record<string, unknown> } | undefined;
    return { structured: result?.structuredContent, raw };
  };

  beforeAll(async () => {
    clearSessions();
    clearAccountStore();
    const { createTrainingAgentRouter } = await import('../index.js');
    const app = express();
    app.use(express.json({
      limit: '5mb',
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody: string }).rawBody = buf.toString('utf8');
      },
    }));
    app.use('/api/training-agent', createTrainingAgentRouter({ disableRateLimit: true }));
    server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    baseUrl = `http://127.0.0.1:${address.port}/api/training-agent`;
  }, 60_000);

  afterAll(async () => {
    clearSessions();
    clearAccountStore();
    stopSessionCleanup();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it('serves no hosted preview in this process; 3.3-rc.3 is a retained exact pin', () => {
    expect(TRAINING_AGENT_HOSTED_PREVIEW).toBeUndefined();
    expect(TRAINING_AGENT_PREVIEW_ADCP_VERSION).toBeUndefined();
  });

  for (const [route, tools] of Object.entries(ROUTES)) {
    const label = route ? `/${route}/mcp` : '/mcp';
    const servesRetainedPin = RETAINED_PIN_ROUTES.has(route);
    it(`serves ${label} callers pinned to 3.3, 3.2, 3.1, 3.0${servesRetainedPin ? ' and retained 3.3-rc.3' : ''} their release's shape`, async () => {
      const url = `${baseUrl}${route ? `/${route}` : ''}/mcp`;
      await rpc(url, 1, 'initialize', {
        protocolVersion: '2025-03-26',
        clientInfo: { name: 'served-release-shape', version: '1' },
        capabilities: {},
      });
      const graded: string[] = [];
      const failures: string[] = [];
      if (!servesRetainedPin) {
        const { structured, raw } = await call(url, 'get_adcp_capabilities', { adcp_version: RETAINED_PREVIEW });
        const code = (structured?.adcp_error as { code?: string } | undefined)?.code;
        if (code !== 'VERSION_UNSUPPORTED') {
          failures.push(`${label} get_adcp_capabilities @${RETAINED_PREVIEW}: expected VERSION_UNSUPPORTED ${JSON.stringify(raw).slice(0, 200)}`);
        }
      }
      for (const version of VERSIONS.filter(entry => servesRetainedPin || entry !== RETAINED_PREVIEW)) {
        const account = {
          brand: { domain: `served-release-${route || 'v5'}.example` },
          operator: `served-release-${route || 'v5'}.example`,
          sandbox: true,
        };
        await call(url, 'sync_accounts', {
          adcp_version: version,
          accounts: [{ ...account, billing: 'operator', payment_terms: 'net_30' }],
          idempotency_key: `served-release-${route || 'v5'}-${version}-provision`,
        });
        const state: FlowState = {};
        for (const tool of tools) {
          // Releases without the compact lifecycle have no draft to finalize.
          // (@adcp/sdk still dispatches refine_proposals at those pins.)
          if (tool === 'refine_proposals' && !getCanonicalToolValidator('request_proposals', 'sync', { adcpVersion: version })) {
            continue;
          }
          const toolArgs = argsFor(tool, route || 'v5', version, state);
          if (!toolArgs) {
            failures.push(`${label} ${tool} @${version}: an earlier step left nothing to call it with`);
            continue;
          }
          // refine_proposals is addressed by proposal identity and carries no account.
          const { structured, raw } = await call(url, tool, tool === 'refine_proposals'
            ? { adcp_version: version, ...toolArgs }
            : { adcp_version: version, account, ...toolArgs });
          const adcpError = structured?.adcp_error as { code?: string; message?: string } | undefined;
          const error = adcpError?.code;
          const validate = getCanonicalToolValidator(tool, 'sync', { adcpVersion: version });
          if (!validate) {
            // The served release does not define the tool (list_tasks before
            // 3.1, search_brands and list_transformers before 3.1, the
            // compact lifecycle before 3.2): it must be refused, not served.
            const refused = error === 'VERSION_UNSUPPORTED'
              || (error === 'INVALID_REQUEST' && adcpError?.message === `Unknown tool: ${tool}`);
            if (!refused) {
              failures.push(`${label} ${tool} @${version}: served a tool ${version} does not define ${JSON.stringify(raw).slice(0, 200)}`);
            }
            continue;
          }
          if (!structured || error) {
            failures.push(`${label} ${tool} @${version}: no result ${JSON.stringify(raw).slice(0, 300)}`);
            continue;
          }
          capture(tool, structured, state);
          const served = typeof structured.adcp_version === 'string' ? structured.adcp_version : version;
          expect(served.startsWith(version), `${label} ${tool} echoed ${served} for ${version}`).toBe(true);
          // The retained preview is only ever served to an exact pin, and says so.
          if (version === RETAINED_PREVIEW && structured.adcp_version !== version) {
            failures.push(`${label} ${tool} @${version}: echoed ${String(structured.adcp_version)}`);
          }

          const schemaFile = tool === 'list_creative_formats' && route.startsWith('creative')
            ? 'creative/list-creative-formats-completed.json'
            : RESPONSE_SCHEMAS[tool];
          const newer = fieldsAddedAfterRelease(structured, schemaFile, served)
            .filter(pointer => pointer !== '/adcp_version');
          if (newer.length > 0) failures.push(`${label} ${tool} @${served}: fields added after ${served}: ${newer.join(', ')}`);

          validate(structured);
          const errors = (validate.errors ?? []).filter(entry => !(
            entry.instancePath === ''
            && entry.keyword === 'additionalProperties'
            && ROOT_ENVELOPE_KEYS.has(String((entry.params as { additionalProperty?: unknown }).additionalProperty))
          ));
          if (errors.length > 0) {
            failures.push(`${label} ${tool} @${served}: ${JSON.stringify(errors.slice(0, 5).map(entry => (
              `${entry.instancePath} ${entry.message} ${JSON.stringify(entry.params)}`
            )))}`);
          }
          if (tool === 'get_products') {
            if (structured.collections !== undefined) {
              failures.push(`${label} get_products @${version}: served collection cards (withdrawn from get_products, adcp#8501)`);
            }
          }
          // A 3.0 product card is a format reference plus its manifest; the
          // inline card replaced it in 3.1. Withholding the card would also
          // validate, so require the release's own shape on a carded product.
          if (tool === 'get_products') {
            const cards = (structured.products as Array<Record<string, unknown>>)
              .map(product => product.product_card)
              .filter(isRecord);
            const releaseShaped = version === '3.0'
              ? cards.some(card => isRecord(card.format_id) && card.format_id.id === 'product_card_standard' && isRecord(card.manifest))
              : cards.some(card => typeof card.title === 'string');
            if (!releaseShaped) failures.push(`${label} get_products @${version}: no product carries the ${version} product_card shape`);
          }
          // The experimental 3.3 holds: a draft carries its binding policy and
          // a finalized hold its placement, at 3.3 and the retained rc.3 only.
          if (tool === 'request_proposals' || tool === 'refine_proposals') {
            const proposal = tool === 'request_proposals'
              ? (structured.proposals as Array<Record<string, unknown>> | undefined)?.[0]
              : ((structured.results as Array<Record<string, unknown>> | undefined)?.[0]?.proposal as Record<string, unknown> | undefined);
            const holdFields = ['hold_policy', 'hold_placed_at'].filter(field => proposal && field in proposal);
            const expected = !SERVES_33_SURFACES.has(version)
              ? []
              : tool === 'request_proposals' ? ['hold_policy'] : ['hold_policy', 'hold_placed_at'];
            if (holdFields.join() !== expected.join()) {
              failures.push(`${label} ${tool} @${version}: hold fields ${JSON.stringify(holdFields)}, expected ${JSON.stringify(expected)}`);
            }
          }
          graded.push(`${tool}@${version}`);
        }
      }
      expect(failures).toEqual([]);
      // Every listed tool was graded at 3.3, 3.2 and, where served, the
      // retained preview.
      expect(graded.filter(entry => entry.endsWith('@3.3')).map(entry => entry.split('@')[0])).toEqual([...tools]);
      expect(graded.filter(entry => entry.endsWith('@3.2')).map(entry => entry.split('@')[0])).toEqual([...tools]);
      expect(graded.filter(entry => entry.endsWith(`@${RETAINED_PREVIEW}`)).map(entry => entry.split('@')[0]))
        .toEqual(servesRetainedPin ? [...tools] : []);
    }, 180_000);
  }

  it('shows callers served below 3.3 none of the experimental 3.3 collection surfaces (#8181)', async () => {
    const preview = RETAINED_PREVIEW;
    const sales = `${baseUrl}/sales/mcp`;
    const brand = `${baseUrl}/brand/mcp`;
    const cardFeatures = ['media_buy.collection_cards', 'media_buy.collection_catalog', 'brand.collection_links'];
    const cardEvents = ['collection_card.updated', 'collection_card.removed', 'collection_catalog.bulk_change'];
    const brief = { buying_mode: 'brief', brief: 'Creator sponsored video integrations for a lifestyle audience', include_collections: true };
    const failures: string[] = [];
    // Retained-preview reads first: they must not leave anything behind that
    // a later 3.2-or-older read of the shared catalog could see.
    // get_products no longer returns cards even at 3.3, but keeps the
    // sample_content card projection (adcp#8501).
    const previewProducts = await call(sales, 'get_products', { adcp_version: preview, ...brief });
    expect(previewProducts.structured?.collections, JSON.stringify(previewProducts.raw).slice(0, 300)).toBeUndefined();
    expect(JSON.stringify(previewProducts.structured)).toContain('"sample_content"');
    await call(`${baseUrl}/mcp`, 'get_products', { adcp_version: preview, ...brief });
    // Major-only and unpinned callers are served 3.3 on these routes, so they
    // are covered with the 3.3 callers below.
    for (const pin of [{ adcp_version: '3.2' }, { adcp_version: '3.1' }, { adcp_version: '3.0' }]) {
      const label = JSON.stringify(pin);
      for (const url of [sales, brand]) {
        const { structured } = await call(url, 'get_adcp_capabilities', pin);
        const features = (structured?.experimental_features as string[] | undefined) ?? [];
        const events = ((structured?.wholesale_feed_webhooks as { event_types?: string[] } | undefined)?.event_types) ?? [];
        if (features.some(feature => cardFeatures.includes(feature))) failures.push(`${url} ${label}: declares ${features.join(', ')}`);
        if (events.some(event => cardEvents.includes(event))) failures.push(`${url} ${label}: lists card events`);
      }
      const products = await call(sales, 'get_products', { ...pin, ...brief });
      if (!Array.isArray(products.structured?.products)) failures.push(`get_products ${label}: ${JSON.stringify(products.raw).slice(0, 200)}`);
      if (products.structured?.collections !== undefined) failures.push(`get_products ${label}: served collection cards`);
      if (JSON.stringify(products.structured ?? {}).includes('"sample_content"')) failures.push(`get_products ${label}: served the sample_content role`);
      const legacy = await call(`${baseUrl}/mcp`, 'get_products', { ...pin, ...brief });
      if (legacy.structured?.collections !== undefined) failures.push(`/mcp get_products ${label}: served collection cards`);
      const identity = await call(brand, 'get_brand_identity', { ...pin, brand_id: 'juniper_vale' });
      if (identity.structured?.collections !== undefined) failures.push(`get_brand_identity ${label}: served collection links`);
      const listing = await rpc(sales, rpcId += 1, 'tools/list', pin.adcp_version ? { _meta: { adcp_version: pin.adcp_version } } : {});
      const listed = (listing.result as { tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> } | undefined)?.tools ?? [];
      if (listed.length === 0) failures.push(`tools/list ${label}: ${JSON.stringify(listing).slice(0, 200)}`);
      if (listed.some(tool => tool.name === 'list_collections')) failures.push(`tools/list ${label}: lists list_collections`);
      const flagged = listed.filter(tool => tool.inputSchema?.properties && 'include_collections' in tool.inputSchema.properties);
      if (flagged.length > 0) failures.push(`tools/list ${label}: advertises include_collections on ${flagged.map(tool => tool.name).join(', ')}`);
    }
    expect(failures).toEqual([]);
    // The same calls at the retained preview pin and at 3.3 reach every surface.
    for (const pin of [{ adcp_version: '3.3' }, { adcp_version: preview }, { adcp_major_version: 3 }, {}]) {
      const label = JSON.stringify(pin);
      const { structured } = await call(sales, 'get_adcp_capabilities', pin);
      const features = (structured?.experimental_features as string[] | undefined) ?? [];
      for (const feature of cardFeatures.filter(entry => entry !== 'brand.collection_links')) {
        expect(features, `${label} ${feature}`).toContain(feature);
      }
    }
    const stableIdentity = await call(brand, 'get_brand_identity', { adcp_version: '3.3', brand_id: 'juniper_vale' });
    expect(Array.isArray(stableIdentity.structured?.collections)).toBe(true);
    const stableListing = await rpc(sales, rpcId += 1, 'tools/list', { _meta: { adcp_version: '3.3' } });
    expect((stableListing.result as { tools: Array<{ name: string }> }).tools.map(tool => tool.name)).toContain('list_collections');
    // The /brand registry does not serve the retained pin (RETAINED_PIN_ROUTES).
    const previewIdentity = await call(brand, 'get_brand_identity', { adcp_version: preview, brand_id: 'juniper_vale' });
    expect((previewIdentity.structured?.adcp_error as { code?: string } | undefined)?.code).toBe('VERSION_UNSUPPORTED');
    const previewListing = await rpc(sales, rpcId += 1, 'tools/list', { _meta: { adcp_version: preview } });
    const previewTools = (previewListing.result as { tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> }).tools;
    expect(previewTools.map(tool => tool.name)).toContain('list_collections');
    // include_collections is withdrawn from get_products at every release and stays on list_products.
    expect(previewTools.find(tool => tool.name === 'get_products')?.inputSchema?.properties).not.toHaveProperty('include_collections');
    expect(previewTools.find(tool => tool.name === 'list_products')?.inputSchema?.properties).toHaveProperty('include_collections');
  }, 120_000);

  it('answers /mcp search_brands without a query with the correctable error the request schema requires', async () => {
    const url = `${baseUrl}/mcp`;
    for (const version of ['3.2', '3.1']) {
      const { structured, raw } = await call(url, 'search_brands', { adcp_version: version });
      const adcpError = structured?.adcp_error as { code?: string; field?: string; recovery?: string } | undefined;
      expect(adcpError, JSON.stringify(raw).slice(0, 300)).toMatchObject({
        code: 'INVALID_REQUEST',
        field: 'query',
        recovery: 'correctable',
      });
      // An empty query is a valid request: it matches the whole roster.
      const empty = await call(url, 'search_brands', { adcp_version: version, query: '' });
      expect(Array.isArray(empty.structured?.brands), JSON.stringify(empty.raw).slice(0, 300)).toBe(true);
    }
  }, 30_000);
});
