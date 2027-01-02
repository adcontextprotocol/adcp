// First, so that every module and test below sees the fixed clock.
import '../helpers/training-agent-clock.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { z } from 'zod';
import {
  createTrainingAgentServer,
  invalidateCache,
  clearTaskStore,
  narrowDeliveryMetricObject,
} from '../../src/training-agent/task-handlers.js';
import {
  clearSessions,
  getSession,
  sessionKeyFromArgs,
} from '../../src/training-agent/state.js';
import { MUTATING_TOOLS, clearIdempotencyCache } from '../../src/training-agent/idempotency.js';
import type { TrainingContext } from '../../src/training-agent/types.js';
import {
  clearAccountStore,
  clearAccountStoreForSession,
  clearProcessLocalAccountStore,
  callerAccountStates,
  handleSyncAccounts,
  seedAccountFixture,
} from '../../src/training-agent/account-handlers.js';
import {
  buildCreativeComplyConfig,
  buildGovernanceComplyConfig,
  buildSalesComplyConfig,
  CONTROLLER_TASK_SETTLEMENT_TIMEOUT_MS,
} from '../../src/training-agent/tenants/comply.js';
import type { TaskRegistry } from '@adcp/sdk/server';
import {
  clearForcedTaskCompletions,
  waitForForcedTaskCompletion,
} from '../../src/training-agent/comply-test-controller.js';
import { taskRegistryNamespaceForTenant } from '../../src/training-agent/task-registry-scope.js';
import { reportingDayStart } from '../../src/training-agent/reporting-reliability.js';

const DEFAULT_CTX: TrainingContext = { mode: 'open' };
const ACCOUNT = { brand: { domain: 'comply-test.example.com' }, operator: 'comply-tester', sandbox: true };
const OTHER_ACCOUNT = { brand: { domain: 'other-comply-test.example.com' }, operator: 'other-tester', sandbox: true };
const CONTROLLER_ACCOUNT = { ...ACCOUNT, operator: ACCOUNT.brand.domain };
const BRAND = { domain: 'comply-test.example.com', name: 'Comply Test Brand' };
const OTHER_BRAND = { domain: 'other-comply-test.example.com', name: 'Other Comply Test Brand' };
const RELEASED_31_SCHEMA_ROOT = join(process.cwd(), 'dist/schemas/3.1.19');

async function validateReleased31Schema(data: unknown, relativePath: string): Promise<string[]> {
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    loadSchema: async (uri: string) => {
      const prefix = '/schemas/3.1.19/';
      if (!uri.startsWith(prefix)) throw new Error(`Cannot load released 3.1 schema: ${uri}`);
      return JSON.parse(readFileSync(join(RELEASED_31_SCHEMA_ROOT, uri.slice(prefix.length)), 'utf8'));
    },
  });
  addFormats(ajv);
  const schema = JSON.parse(readFileSync(join(RELEASED_31_SCHEMA_ROOT, relativePath), 'utf8'));
  const validate = await ajv.compileAsync(schema);
  if (validate(data)) return [];
  return (validate.errors ?? []).map(error => `${error.instancePath || '(root)'} ${error.message}`);
}

function withIdempotencyKey(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
  if (!MUTATING_TOOLS.has(toolName)) return args;
  if (args.idempotency_key !== undefined) return args;
  return { ...args, idempotency_key: `test-${crypto.randomUUID()}` };
}

async function simulateCallTool(
  server: ReturnType<typeof createTrainingAgentServer>,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ result: Record<string, unknown>; isError?: boolean }> {
  const requestHandlers = (server as any)._requestHandlers as Map<string, Function>;
  const handler = requestHandlers.get('tools/call');
  if (!handler) throw new Error('CallTool handler not found');
  const response = await handler(
    { method: 'tools/call', params: { name: toolName, arguments: withIdempotencyKey(toolName, args) } },
    {},
  );
  const text = response.content?.[0]?.text;
  const parsed: Record<string, unknown> = response.structuredContent
    ? (response.structuredContent as Record<string, unknown>)
    : (text ? JSON.parse(text) : {});
  // Unwrap adcp_error envelope for error responses (L3 compliance format)
  const result = (parsed.adcp_error as Record<string, unknown> | undefined) ?? parsed;
  return { result, isError: response.isError };
}

async function simulateListTools(server: ReturnType<typeof createTrainingAgentServer>) {
  const requestHandlers = (server as any)._requestHandlers as Map<string, Function>;
  const handler = requestHandlers.get('tools/list');
  if (!handler) throw new Error('ListTools handler not found');
  return handler({ method: 'tools/list' }, {});
}

/** Create a media buy and return its ID. */
async function createMediaBuy(
  server: ReturnType<typeof createTrainingAgentServer>,
  packageCount = 1,
): Promise<string> {
  // Get a valid product first
  const { result: products, isError: productsError } = await simulateCallTool(server, 'get_products', {
    buying_mode: 'wholesale',
    account: ACCOUNT,
    brand: BRAND,
  });
  if (productsError || (products as any).errors) {
    throw new Error(`get_products failed: ${JSON.stringify(products)}`);
  }
  const productList = (products as any).products || [];
  const product = productList[0];
  if (!product) throw new Error('No products in catalog');

  const pricingOption = product.pricing_options[0];
  if (!pricingOption) throw new Error(`No pricing options for product ${product.product_id}`);

  const endTime = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

  const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
    idempotency_key: crypto.randomUUID(),
    account: ACCOUNT,
    brand: BRAND,
    start_time: 'asap',
    end_time: endTime.toISOString(),
    packages: Array.from({ length: packageCount }, () => ({
      product_id: product.product_id,
      pricing_option_id: pricingOption.pricing_option_id,
      budget: 10000,
    })),
  });
  if (isError || (result as any).errors) {
    throw new Error(`create_media_buy failed: ${JSON.stringify(result)}`);
  }
  const mediaBuyId = (result as any).media_buy_id;
  if (!mediaBuyId) throw new Error(`No media_buy_id in response: ${JSON.stringify(result)}`);
  return mediaBuyId;
}

/** Sync a creative and return its ID. */
async function syncCreative(server: ReturnType<typeof createTrainingAgentServer>): Promise<string> {
  const creativeId = `cr-test-${Date.now()}`;
  const { result, isError } = await simulateCallTool(server, 'sync_creatives', {
    idempotency_key: crypto.randomUUID(),
    account: ACCOUNT,
    brand: BRAND,
    creatives: [{
      creative_id: creativeId,
      name: 'Test Creative',
      format_kind: 'image',
      assets: {},
    }],
  });
  if (isError || (result as any).errors) {
    throw new Error(`sync_creatives failed: ${JSON.stringify(result)}`);
  }
  return creativeId;
}

/** Create a media buy with creatives assigned so it reaches active/pending_start status. */
async function createMediaBuyWithCreatives(server: ReturnType<typeof createTrainingAgentServer>): Promise<string> {
  const mediaBuyId = await createMediaBuy(server);
  const creativeId = await syncCreative(server);

  // Discover the package ID from the buy
  const { result: buys } = await simulateCallTool(server, 'get_media_buys', {
    account: ACCOUNT,
    brand: BRAND,
    status_filter: ['pending_creatives'],
  });
  const buy = (buys as any).media_buys?.find((b: any) => b.media_buy_id === mediaBuyId);
  const packageId = buy?.packages?.[0]?.package_id;

  // Assign the creative to the buy's package
  await simulateCallTool(server, 'sync_creatives', {
    idempotency_key: crypto.randomUUID(),
    account: ACCOUNT,
    brand: BRAND,
    creatives: [{ creative_id: creativeId, name: 'Test Creative', format_kind: 'image', assets: {} }],
    assignments: [{ creative_id: creativeId, package_id: packageId, media_buy_id: mediaBuyId }],
  });

  return mediaBuyId;
}

describe('comply_test_controller', () => {
  let server: ReturnType<typeof createTrainingAgentServer>;

  beforeEach(() => {
    clearSessions();
    clearAccountStore();
    invalidateCache();
    clearTaskStore();
    clearIdempotencyCache();
    server = createTrainingAgentServer(DEFAULT_CTX);
  });

  describe('tool registration', () => {
    it('appears in tools/list', async () => {
      const { tools } = await simulateListTools(server);
      const toolNames = tools.map((t: any) => t.name);
      expect(toolNames).toContain('comply_test_controller');
      const controller = tools.find((tool: any) => tool.name === 'comply_test_controller') as any;
      expect(controller.inputSchema.properties.scenario.type).toBe('string');
      expect(controller.inputSchema.properties.scenario).not.toHaveProperty('enum');
      expect(controller.inputSchema.required).toEqual(expect.arrayContaining(['scenario', 'account']));
      expect(controller.inputSchema.properties.account.required).toContain('sandbox');
      expect(controller.inputSchema.properties.account.properties.sandbox).toMatchObject({
        type: 'boolean',
        const: true,
      });
    });
  });

  describe('list_scenarios', () => {
    it('returns all supported scenarios', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'list_scenarios',
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(true);
      const scenarios = result.scenarios as string[];
      // Order-agnostic: the controller does not promise a specific ordering and
      // the SDK is free to reshuffle CONTROLLER_SCENARIOS. Assert membership of
      // every advertised scenario (SDK-native + LOCAL_SCENARIOS appended by the
      // training-agent wrapper) without coupling to enumeration order.
      expect(scenarios).toEqual(expect.arrayContaining([
        'force_creative_status',
        'force_audience_status',
        'force_account_status',
        'force_media_buy_status',
        'force_session_status',
        'simulate_delivery',
        'simulate_budget_spend',
        'seed_product',
        'seed_pricing_option',
        'seed_creative',
        'seed_plan',
        'seed_media_buy',
        // Local scenarios — see LOCAL_SCENARIOS in
        // server/src/training-agent/comply-test-controller.ts.
        'reset_state',
        'force_create_media_buy_arm',
        'force_get_products_arm',
        'force_get_signals_arm',
        'force_task_completion',
        'force_creative_purge',
        'force_wholesale_feed_webhook',
        'seed_account',
        'seed_rights_grant',
        'seed_creative_format',
        'seed_measurement_catalog',
        'compact_product_lifecycle_probe',
        'compact_direct_buy_lifecycle_probe',
        'query_provenance_audit_observations',
        'evaluate_distributed_brand_resolution',
        'verify_governance_token',
        'reporting_subscription_probe',
      ]));
      // Catch silent drift in either direction (entries removed, or new ones
      // not yet documented in this assertion).
      expect(scenarios.length).toBe(30);
      // Dedup invariant — see the list_scenarios response merge in the wrapper.
      expect(new Set(scenarios).size).toBe(scenarios.length);
    });

    it('advertises force_get_products_arm for the 3.2 release candidate', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        adcp_version: '3.2-rc.0',
        adcp_major_version: 3,
        scenario: 'list_scenarios',
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(true);
      expect(result.scenarios).toContain('force_get_products_arm');
      expect(result.scenarios).toContain('expire_account_change_cursor');
    });
  });

  describe('reset_state', () => {
    it('clears only the caller session and its seed fixture cache', async () => {
      const first = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_product',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          product_id: 'reset_state_product',
          fixture: { delivery_type: 'non_guaranteed', channels: ['display'] },
        },
      });
      expect(first.result.success).toBe(true);

      const other = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_product',
        account: OTHER_ACCOUNT,
        brand: OTHER_BRAND,
        params: {
          product_id: 'reset_state_product',
          fixture: { delivery_type: 'guaranteed', channels: ['video'] },
        },
      });
      expect(other.result.success).toBe(true);

      const conflict = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_product',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          product_id: 'reset_state_product',
          fixture: { delivery_type: 'guaranteed', channels: ['video'] },
        },
      });
      expect(conflict.result).toMatchObject({ success: false, error: 'INVALID_PARAMS' });

      const reset = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'reset_state',
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(reset.result).toMatchObject({ success: true });

      const reseeded = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_product',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          product_id: 'reset_state_product',
          fixture: { delivery_type: 'guaranteed', channels: ['video'] },
        },
      });
      expect(reseeded.result.success).toBe(true);

      const otherConflict = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_product',
        account: OTHER_ACCOUNT,
        brand: OTHER_BRAND,
        params: {
          product_id: 'reset_state_product',
          fixture: { delivery_type: 'non_guaranteed', channels: ['display'] },
        },
      });
      expect(otherConflict.result).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
    });

    it('clears account and catalog fixtures under their public-handler keys', async () => {
      server = createTrainingAgentServer({ mode: 'open', principal: 'reset-key-test' });

      const originalAccountFixture = {
        brand: { domain: 'reset-account.example' },
        operator: 'reset-operator.example',
        billing: 'operator',
        sandbox: true,
        status: 'active',
      };
      const seededAccount = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_account',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          account_id: 'reset_account_fixture',
          fixture: originalAccountFixture,
        },
      });
      expect(seededAccount.result.success).toBe(true);

      // A normal update must retain fixture origin even when it rehydrates
      // the account into the brand-owned public-handler partition.
      const updatedAccount = await simulateCallTool(server, 'sync_accounts', {
        accounts: [{
          brand: originalAccountFixture.brand,
          operator: originalAccountFixture.operator,
          billing: originalAccountFixture.billing,
          sandbox: true,
        }],
      });
      expect(updatedAccount.result.accounts).toEqual([
        expect.objectContaining({ account_id: 'reset_account_fixture', action: 'updated' }),
      ]);

      const syncedCatalog = await simulateCallTool(server, 'sync_catalogs', {
        account: ACCOUNT,
        catalogs: [{ catalog_id: 'reset_catalog_fixture', name: 'Before reset', items: [] }],
      });
      expect(syncedCatalog.result.catalogs).toEqual([
        expect.objectContaining({ catalog_id: 'reset_catalog_fixture', action: 'created' }),
      ]);

      const reset = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'reset_state',
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(reset.result).toMatchObject({ success: true });

      const reseededAccount = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_account',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          account_id: 'reset_account_fixture',
          fixture: { ...originalAccountFixture, status: 'paused' },
        },
      });
      expect(reseededAccount.result.success).toBe(true);

      const listed = await simulateCallTool(server, 'list_accounts', { account: { account_id: 'reset_account_fixture' } });
      expect(listed.result.accounts).toEqual([
        expect.objectContaining({ account_id: 'reset_account_fixture', status: 'paused' }),
      ]);

      const catalogsAfterReset = await simulateCallTool(server, 'sync_catalogs', { account: ACCOUNT });
      expect(catalogsAfterReset.result.catalogs).toEqual([]);
    });

    it('preserves ordinary accounts and other callers or seed sessions when resetting fixtures', async () => {
      const owner: TrainingContext = { mode: 'open', principal: 'reset-owner' };
      const other: TrainingContext = { mode: 'open', principal: 'reset-other' };
      const otherSession: TrainingContext = { ...owner, mode: 'training', userId: 'other-user', moduleId: 'other-module' };
      const seed = (ctx: TrainingContext, id: string) => seedAccountFixture({ params: {
        account_id: id,
        fixture: { brand: { domain: `${id}.example` }, operator: 'buyer.example', sandbox: true },
      } }, ctx);
      const ordinary = await handleSyncAccounts({ accounts: [{
        brand: { domain: 'ordinary-reset.example' }, operator: 'buyer.example', billing: 'operator', sandbox: true,
      }] }, owner) as { accounts: Array<{ account_id: string }> };
      const ordinaryId = ordinary.accounts[0].account_id;
      expect(await seed(owner, 'fixture-owner')).toMatchObject({ success: true });
      expect(await seed(other, 'fixture-other')).toMatchObject({ success: true });
      expect(await seed(otherSession, 'fixture-session')).toMatchObject({ success: true });
      await clearAccountStoreForSession(sessionKeyFromArgs({}, owner.mode), owner.principal);
      clearProcessLocalAccountStore();
      const owned = (await callerAccountStates(owner)).map(account => account.accountId);
      expect(owned).toEqual(expect.arrayContaining([ordinaryId, 'fixture-session']));
      expect(owned).not.toContain('fixture-owner');
      expect((await callerAccountStates(other)).map(account => account.accountId)).toEqual(['fixture-other']);
    });
  });

  describe('verify_governance_token', () => {
    async function mintValidToken(): Promise<string> {
      const { getGovernanceSigningKey } = await import('../../src/training-agent/governance-signing.js');
      const { CANONICAL_SELLER_AUD } = await import('../../src/training-agent/governance-verify.js');
      const { getTrainingGovernanceIssuer } = await import('../../src/training-agent/canonical-base.js');
      const { FlattenedSign } = await import('jose');
      const { kid, privateKey } = getGovernanceSigningKey();
      const now = Math.floor(Date.now() / 1000);
      const payload = new TextEncoder().encode(JSON.stringify({
        iss: getTrainingGovernanceIssuer(), sub: 'plan-1',
        aud: CANONICAL_SELLER_AUD, iat: now, exp: now + 900, jti: 'jti-1', phase: 'intent',
      }));
      const jws = await new FlattenedSign(payload).setProtectedHeader({ alg: 'EdDSA', typ: 'adcp-gov+jws', kid }).sign(privateKey);
      return `${jws.protected}.${jws.payload}.${jws.signature}`;
    }

    it('accepts a valid token (all checklist steps pass)', async () => {
      const token = await mintValidToken();
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'verify_governance_token', account: ACCOUNT, params: { token },
      });
      expect(result.success).toBe(true);
      expect(result.verdict).toBe('valid');
      expect(result.error_code).toBeNull();
      expect((result.checklist as Array<{ pass: boolean }>).every(s => s.pass)).toBe(true);
    });

    it('rejects a tampered token at the signature step', async () => {
      const token = await mintValidToken();
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'verify_governance_token', account: ACCOUNT, params: { token, tamper: 'aud' },
      });
      expect(result.verdict).toBe('rejected');
      expect(result.error_code).toBe('governance_token_invalid');
    });

    it('rejects a validly-signed token bound to the wrong seller (confused deputy)', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'verify_governance_token', account: ACCOUNT, params: { mode: 'wrong_aud_demo' },
      });
      expect(result.verdict).toBe('rejected');
      expect(result.error_code).toBe('governance_token_not_applicable');
    });

    it('rejects a token signed under a revoked kid', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'verify_governance_token', account: ACCOUNT, params: { mode: 'revoked_demo' },
      });
      expect(result.verdict).toBe('rejected');
      expect(result.error_code).toBe('governance_token_revoked');
    });

    it('asks for a token when none is supplied', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'verify_governance_token', account: ACCOUNT,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_PARAMS');
    });
  });

  describe('seed_account', () => {
    it('seeds accounts into list_accounts for pagination checks', async () => {
      for (const n of [1, 2, 3]) {
        const fixture = {
          brand: { domain: `seed-account-${n}.example` },
          operator: 'seed-operator.example',
          billing: 'operator',
          sandbox: true,
          status: 'active',
        };
        const { result } = await simulateCallTool(server, 'comply_test_controller', {
          scenario: 'seed_account',
          account: { sandbox: true, account_id: `acct_seed_account_${n}` },
          params: {
            account_id: `acct_seed_account_${n}`,
            fixture,
          },
        });
        expect(result.success).toBe(true);

        const { result: repeatResult } = await simulateCallTool(server, 'comply_test_controller', {
          scenario: 'seed_account',
          account: { sandbox: true, account_id: `acct_seed_account_${n}` },
          params: {
            account_id: `acct_seed_account_${n}`,
            fixture,
          },
        });
        expect(repeatResult.success).toBe(true);
      }

      const { result } = await simulateCallTool(server, 'list_accounts', {
        sandbox: true,
        pagination: { max_results: 2 },
      });

      const accounts = result.accounts as Array<{ account_id: string }>;
      expect(accounts.map(a => a.account_id)).toEqual(expect.arrayContaining([
        'acct_seed_account_1',
        'acct_seed_account_2',
      ]));
      expect(result.pagination).toMatchObject({ has_more: true });
      expect((result.pagination as { cursor?: string }).cursor).toBeTruthy();

      const threeZeroServer = createTrainingAgentServer({ ...DEFAULT_CTX, storyboardCompat: { version: '3.0' } });
      const { result: threeZeroResult } = await simulateCallTool(threeZeroServer, 'list_accounts', {
        sandbox: true,
        pagination: { max_results: 2 },
      });
      const threeZeroAccounts = threeZeroResult.accounts as Array<{ account_id: string }>;
      expect(threeZeroAccounts.map(a => a.account_id)).toEqual(expect.arrayContaining([
        'acct_seed_account_1',
        'acct_seed_account_2',
      ]));
      expect(threeZeroResult.pagination).toMatchObject({ has_more: true });
    });
  });

  describe('seed_rights_grant', () => {
    it('seeds an acquired grant that update_rights can pause', async () => {
      const { result: seeded } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_rights_grant',
        account: CONTROLLER_ACCOUNT,
        params: {
          rights_id: 'janssen_likeness_voice',
          fixture: {
            brand_id: 'daan_janssen',
            buyer_domain: 'comply-tester',
            pricing_option_id: 'monthly_exclusive',
            start_date: '2099-04-01',
            end_date: '2099-06-30',
            impression_cap: 100000,
          },
        },
      });
      expect(seeded.success).toBe(true);

      const { result: updated, isError } = await simulateCallTool(server, 'update_rights', {
        account: ACCOUNT,
        rights_id: 'janssen_likeness_voice',
        paused: true,
      });
      expect(isError).not.toBe(true);
      expect(updated).toMatchObject({ rights_id: 'janssen_likeness_voice', paused: true });
      expect((updated.rights_constraint as { grant_status?: string }).grant_status).toBe('paused');

      const { result: replay } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_rights_grant',
        account: CONTROLLER_ACCOUNT,
        params: {
          rights_id: 'janssen_likeness_voice',
          fixture: {
            brand_id: 'daan_janssen',
            buyer_domain: 'comply-tester',
            pricing_option_id: 'monthly_exclusive',
            start_date: '2099-04-01',
            end_date: '2099-06-30',
            impression_cap: 100000,
          },
        },
      });
      expect(replay.success).toBe(true);

      const { result: conflict } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_rights_grant',
        account: CONTROLLER_ACCOUNT,
        params: {
          rights_id: 'janssen_likeness_voice',
          fixture: {
            brand_id: 'daan_janssen',
            buyer_domain: 'comply-tester',
            pricing_option_id: 'monthly_exclusive',
            start_date: '2099-04-01',
            end_date: '2099-07-31',
            impression_cap: 100000,
          },
        },
      });
      expect(conflict).toMatchObject({ success: false, error: 'INVALID_STATE' });
    });

    it('lets an operator_unit-scoped buyer update a grant the runner seeded without the unit', async () => {
      // The SDK runner builds seed_rights_grant from the test-kit account and
      // drops the authored operator_unit; update_rights then names the full
      // isolated account (brand_rights/update_rights_lifecycle).
      const fixture = {
        brand_id: 'daan_janssen',
        buyer_domain: 'comply-tester',
        pricing_option_id: 'monthly_exclusive',
        start_date: '2099-04-01',
        end_date: '2099-06-30',
        impression_cap: 100000,
      };
      const { result: seeded } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_rights_grant',
        account: CONTROLLER_ACCOUNT,
        params: { rights_id: 'janssen_likeness_voice', fixture },
      });
      expect(seeded.success).toBe(true);

      const unitAccount = { ...ACCOUNT, operator_unit: { id: 'compliance-update-rights-unit' } };
      const { result: updated, isError } = await simulateCallTool(server, 'update_rights', {
        account: unitAccount,
        rights_id: 'janssen_likeness_voice',
        paused: true,
      });
      expect(isError).not.toBe(true);
      expect(updated).toMatchObject({ rights_id: 'janssen_likeness_voice', paused: true });

      // The bridge covers only the dropped operator_unit. Another operator,
      // or a live account, still cannot reach the sandbox fixture.
      for (const account of [
        { ...unitAccount, operator: 'other-tester' },
        { ...unitAccount, sandbox: false },
      ]) {
        const { result, isError: rejected } = await simulateCallTool(server, 'update_rights', {
          account,
          rights_id: 'janssen_likeness_voice',
          paused: true,
        });
        expect(rejected).toBe(true);
        expect(result.code).toBe('REFERENCE_NOT_FOUND');
      }
    });

    it('rejects an unknown grant without mutating seeded state', async () => {
      const { result, isError } = await simulateCallTool(server, 'update_rights', {
        account: ACCOUNT,
        rights_id: 'stale_rights_grant_00000000',
        paused: true,
      });
      expect(isError).toBe(true);
      expect(result.code).toBe('REFERENCE_NOT_FOUND');
    });
  });

  describe('query_provenance_audit_observations', () => {
    it('returns audit observations recorded during accepted provenance sync', async () => {
      const creativeId = 'creative-audit-directed';
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_product',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          product_id: 'product-audit-observation',
          fixture: {
            product_id: 'product-audit-observation',
            name: 'Audit Observation Product',
            delivery_type: 'non_guaranteed',
            channels: ['display'],
            creative_policy: {
              accepted_verifiers: [{
                agent_url: 'https://governance.encypher.seller.example',
                feature_id: 'ai_generated',
              }],
            },
            pricing_options: [{
              pricing_option_id: 'audit-cpm',
              pricing_model: 'cpm',
              rate: 5,
              currency: 'USD',
            }],
          },
        },
      });

      const { result: syncResult, isError: syncIsError } = await simulateCallTool(server, 'sync_creatives', {
        account: ACCOUNT,
        brand: BRAND,
        creatives: [{
          creative_id: creativeId,
          name: 'Audit observation creative',
          format_id: { agent_url: 'https://external-creative.example.com', id: 'display_300x250' },
          assets: {
            image: {
              asset_type: 'image',
              url: 'https://test-assets.adcontextprotocol.org/acme-outdoor/ai-generated-true.jpg',
              width: 300,
              height: 250,
            },
          },
          provenance: {
            digital_source_type: 'composite_with_trained_algorithmic_media',
            human_oversight: 'directed',
            disclosure: { required: false },
            embedded_provenance: [{
              method: 'provenance_markers',
              provider: 'Encypher',
              verify_agent: {
                agent_url: 'https://governance.encypher.seller.example',
                feature_id: 'ai_generated',
              },
            }],
          },
        }],
      });
      expect(syncIsError).toBeFalsy();
      expect((syncResult.creatives as any[])[0].action).toMatch(/created|updated/);

      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'query_provenance_audit_observations',
        account: ACCOUNT,
        brand: BRAND,
        params: { creative_id: creativeId },
      });

      expect(result.success).toBe(true);
      expect(result.creative_id).toBe(creativeId);
      const observations = result.audit_observations as any[];
      expect(observations.length).toBeGreaterThan(0);
      expect(observations[0].code).toBe('OVERSIGHT_DISCLOSURE_CARVEOUT_CLAIMED');
      expect(observations[0].details.claimed_value).toEqual({
        human_oversight: 'directed',
        disclosure_required: false,
      });

      const { result: purgeResult } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_creative_purge',
        account: ACCOUNT,
        brand: BRAND,
        params: { creative_id: creativeId, purge_kind: 'hard' },
      });
      expect(purgeResult.success).toBe(true);

      const sessionKey = sessionKeyFromArgs({ account: ACCOUNT }, DEFAULT_CTX.mode, DEFAULT_CTX.userId, DEFAULT_CTX.moduleId);
      const session = await getSession(sessionKey);
      expect(session.creatives.has(creativeId)).toBe(false);
      expect(session.complyExtensions.provenanceAuditObservations.has(creativeId)).toBe(false);

      const { result: afterPurge } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'query_provenance_audit_observations',
        account: ACCOUNT,
        brand: BRAND,
        params: { creative_id: creativeId },
      });
      expect(afterPurge.success).toBe(false);
      expect(afterPurge.error).toBe('NOT_FOUND');
    });

    it('does not record audit observations when accepted verifier policy sees no provenance', async () => {
      const creativeId = 'creative-audit-no-provenance';
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_product',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          product_id: 'product-audit-no-provenance',
          fixture: {
            product_id: 'product-audit-no-provenance',
            name: 'Audit No Provenance Product',
            delivery_type: 'non_guaranteed',
            channels: ['display'],
            creative_policy: {
              accepted_verifiers: [{
                agent_url: 'https://governance.encypher.seller.example',
                feature_id: 'ai_generated',
              }],
            },
            pricing_options: [{
              pricing_option_id: 'audit-no-provenance-cpm',
              pricing_model: 'cpm',
              rate: 5,
              currency: 'USD',
            }],
          },
        },
      });

      const { result: syncResult, isError: syncIsError } = await simulateCallTool(server, 'sync_creatives', {
        account: ACCOUNT,
        brand: BRAND,
        creatives: [{
          creative_id: creativeId,
          name: 'No provenance creative',
          format_id: { agent_url: 'https://external-creative.example.com', id: 'display_300x250' },
          assets: {
            image: {
              asset_type: 'image',
              url: 'https://test-assets.adcontextprotocol.org/acme-outdoor/ai-generated-true.jpg',
              width: 300,
              height: 250,
            },
          },
        }],
      });
      expect(syncIsError).toBeFalsy();
      expect((syncResult.creatives as any[])[0].action).toMatch(/created|updated/);

      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'query_provenance_audit_observations',
        account: ACCOUNT,
        brand: BRAND,
        params: { creative_id: creativeId },
      });

      expect(result.success).toBe(true);
      expect(result.audit_observations).toEqual([]);
      const sessionKey = sessionKeyFromArgs({ account: ACCOUNT }, DEFAULT_CTX.mode, DEFAULT_CTX.userId, DEFAULT_CTX.moduleId);
      const session = await getSession(sessionKey);
      expect(session.complyExtensions.provenanceAuditObservations.has(creativeId)).toBe(false);
    });

    it('returns INVALID_PARAMS when params are missing', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'query_provenance_audit_observations',
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_PARAMS');
    });

    it('returns INVALID_PARAMS when creative_id is empty', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'query_provenance_audit_observations',
        account: ACCOUNT,
        brand: BRAND,
        params: { creative_id: '' },
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_PARAMS');
    });

    it('returns NOT_FOUND when the creative was never synced', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'query_provenance_audit_observations',
        account: ACCOUNT,
        brand: BRAND,
        params: { creative_id: 'missing-creative' },
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('NOT_FOUND');
    });

    it('returns UNKNOWN_SCENARIO in 3.0 compatibility mode', async () => {
      const threeZeroServer = createTrainingAgentServer({ ...DEFAULT_CTX, storyboardCompat: { version: '3.0' } });
      const { result } = await simulateCallTool(threeZeroServer, 'comply_test_controller', {
        scenario: 'query_provenance_audit_observations',
        account: ACCOUNT,
        brand: BRAND,
        params: { creative_id: 'creative-audit-directed' },
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('UNKNOWN_SCENARIO');
    });
  });

  describe('seed scenarios', () => {
    it('seed_creative pre-populates a creative the rest of the session can reference', async () => {
      const { result, isError } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_creative',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          creative_id: 'seeded_creative_1',
          fixture: { name: 'Seeded Hero Video', status: 'approved', format_id: { id: 'video_30s' } },
        },
      });
      expect(isError).toBeFalsy();
      expect(result.success).toBe(true);

      // Creative should now be visible to list_creatives within the same session.
      const { result: listed } = await simulateCallTool(server, 'list_creatives', {
        account: ACCOUNT,
        brand: BRAND,
      });
      const creatives = (listed as any).creatives as Array<{ creative_id: string }>;
      expect(creatives.some(c => c.creative_id === 'seeded_creative_1')).toBe(true);
    });

    it('seed_plan pre-populates a governance plan', async () => {
      const { result, isError } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_plan',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          plan_id: 'seeded_plan_1',
          fixture: {
            brand: { domain: 'comply-test.example.com' },
            objectives: 'seeded test plan',
            budget: { total: 10000, currency: 'USD' },
          },
        },
      });
      expect(isError).toBeFalsy();
      expect(result.success).toBe(true);
    });

    it('seed_media_buy pre-populates a media buy in active state', async () => {
      const { result, isError } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_media_buy',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          media_buy_id: 'seeded_mb_1',
          fixture: { status: 'active', currency: 'USD' },
        },
      });
      expect(isError).toBeFalsy();
      expect(result.success).toBe(true);

      const { result: buys } = await simulateCallTool(server, 'get_media_buys', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_ids: ['seeded_mb_1'],
      });
      const found = (buys as any).media_buys as Array<{ media_buy_id: string }>;
      expect(found.some(b => b.media_buy_id === 'seeded_mb_1')).toBe(true);
    });

    it('keeps public controller entity seeds visible after the SDK strips sandbox', async () => {
      const publicServer = createTrainingAgentServer({ mode: 'open', principal: 'static:public' });
      const sandboxAccount = {
        brand: { domain: 'public-seed.example' },
        operator: 'public-seed.example',
        sandbox: true,
      };
      const taskAccount = {
        brand: sandboxAccount.brand,
        operator: sandboxAccount.operator,
      };

      await simulateCallTool(publicServer, 'comply_test_controller', {
        scenario: 'seed_creative',
        account: sandboxAccount,
        params: {
          creative_id: 'public_seed_creative',
          fixture: { status: 'approved', format_id: { id: 'display_300x250' } },
        },
      });
      await simulateCallTool(publicServer, 'comply_test_controller', {
        scenario: 'seed_media_buy',
        account: sandboxAccount,
        params: {
          media_buy_id: 'public_seed_buy',
          fixture: {
            status: 'active',
            packages: [{
              package_id: 'public_seed_package',
              creative_assignments: ['public_seed_creative'],
            }],
          },
        },
      });

      const { result: buys } = await simulateCallTool(publicServer, 'get_media_buys', {
        account: taskAccount,
        media_buy_ids: ['public_seed_buy'],
      });
      expect((buys as any).media_buys.map((buy: any) => buy.media_buy_id)).toEqual(['public_seed_buy']);

      const { result: creatives } = await simulateCallTool(publicServer, 'list_creatives', {
        account: taskAccount,
        filters: { media_buy_ids: ['public_seed_buy'] },
      });
      expect((creatives as any).creatives.map((creative: any) => creative.creative_id)).toEqual([
        'public_seed_creative',
      ]);
    });

    it('bridges exact controller fixture IDs across runner-generated accounts without exposing the library', async () => {
      const publicServer = createTrainingAgentServer({ mode: 'open', principal: 'static:public' });
      const fixtureAccount = {
        brand: { domain: 'fixture-seed.example' },
        operator: 'fixture-seed.example',
        sandbox: true,
      };

      await simulateCallTool(publicServer, 'comply_test_controller', {
        scenario: 'seed_creative',
        account: fixtureAccount,
        params: {
          creative_id: 'controller_fixture_exact_id',
          fixture: { status: 'approved', format_kind: 'image' },
        },
      });

      const { result: exactMatch } = await simulateCallTool(publicServer, 'list_creatives', {
        account: { account_id: 'acct_runner_generated' },
        filters: { creative_ids: ['controller_fixture_exact_id'] },
      });
      expect((exactMatch as any).creatives.map((creative: any) => creative.creative_id)).toEqual([
        'controller_fixture_exact_id',
      ]);

      await simulateCallTool(publicServer, 'comply_test_controller', {
        scenario: 'seed_creative',
        account: fixtureAccount,
        params: {
          creative_id: 'pagination_integrity_creative_1',
          fixture: { status: 'approved', format_kind: 'image' },
        },
      });

      const compatServer = createTrainingAgentServer({
        mode: 'open',
        principal: 'static:public',
        storyboardCompat: { version: '3.0' },
      });
      const { result: frozenCompatLibrary } = await simulateCallTool(compatServer, 'list_creatives', {
        account: { account_id: 'acct_pagination_integrity' },
      });
      expect((frozenCompatLibrary as any).creatives.map((creative: any) => creative.creative_id))
        .toContain('pagination_integrity_creative_1');

      const { result: arbitraryOpaqueLibrary } = await simulateCallTool(compatServer, 'list_creatives', {
        account: { account_id: 'acct_runner_generated' },
      });
      expect((arbitraryOpaqueLibrary as any).creatives.map((creative: any) => creative.creative_id))
        .not.toContain('pagination_integrity_creative_1');

      const { result: unrelatedLibrary } = await simulateCallTool(publicServer, 'list_creatives', {
        account: {
          brand: { domain: 'unrelated-library.example' },
          operator: 'unrelated-library.example',
          sandbox: true,
        },
      });
      expect((unrelatedLibrary as any).creatives.map((creative: any) => creative.creative_id))
        .not.toContain('controller_fixture_exact_id');
    });

    it('seed_media_buy preserves available_actions and enforces non-self-serve mode mismatch', async () => {
      const { result, isError } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_media_buy',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          media_buy_id: 'seeded_action_surface_mb',
          fixture: {
            status: 'active',
            currency: 'USD',
            start_time: '2099-05-01T00:00:00Z',
            end_time: '2099-07-31T23:59:59Z',
            available_actions: [{
              action: 'extend_flight',
              mode: 'requires_approval',
              sla: { response_max: 'PT4H', completion_max: 'P2D' },
            }],
            packages: [{
              package_id: 'seeded_action_surface_pkg',
              product_id: 'seeded_product',
              pricing_option_id: 'seeded_pricing',
              budget: 10000,
              creative_assignments: ['seeded_creative_1'],
              start_time: '2099-05-01T00:00:00Z',
              end_time: '2099-07-31T23:59:59Z',
            }],
          },
        },
      });
      expect(isError).toBeFalsy();
      expect(result.success).toBe(true);

      const { result: buys } = await simulateCallTool(server, 'get_media_buys', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_ids: ['seeded_action_surface_mb'],
      });
      const buy = (buys as any).media_buys?.[0];
      expect(buy.available_actions).toEqual([{
        task: 'refine_proposals',
        action: 'extend_flight',
        mode: 'requires_approval',
        sla: { response_max: 'PT4H', completion_max: 'P2D' },
      }]);
      expect(buy.packages[0].package_id).toBe('seeded_action_surface_pkg');

      const { result: rejected } = await simulateCallTool(server, 'update_media_buy', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_id: 'seeded_action_surface_mb',
        end_time: '2099-08-15T23:59:59Z',
      });
      const error = (rejected as any).errors?.[0];
      expect(error?.code).toBe('ACTION_NOT_ALLOWED');
      expect(error?.details).toEqual({
        attempted_action: 'extend_flight',
        reason: 'mode_mismatch',
        currently_available_actions: [{
          task: 'refine_proposals',
          action: 'extend_flight',
          mode: 'requires_approval',
          sla: { response_max: 'PT4H', completion_max: 'P2D' },
        }],
      });
    });

    it('projects accepted change terms by state and adapts their identity across protocol versions', async () => {
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_creative',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          creative_id: 'proposal_bound_creative',
          fixture: { status: 'approved', format_id: { id: 'display_300x250' } },
        },
      });
      const { result: seeded, isError } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_media_buy',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          media_buy_id: 'proposal_bound_change_rights',
          fixture: {
            status: 'active',
            currency: 'USD',
            total_budget: 10000,
            start_time: '2026-01-01T00:00:00Z',
            end_time: '2099-12-31T23:59:59Z',
            packages: [{
              package_id: 'proposal_bound_package',
              product_id: 'proposal_bound_product',
              pricing_option_id: 'proposal_bound_pricing',
              budget: 10000,
              creative_assignments: ['proposal_bound_creative'],
            }],
            product_allowed_actions: [{
              action: 'update_targeting',
              modes: ['self_serve'],
              allowed_statuses: ['active'],
            }],
            available_actions: [{ action: 'update_targeting', mode: 'self_serve' }],
            accepted_proposal: {
              proposal_id: 'accepted_change_rights_proposal',
              proposal_kind: 'new_media_buy',
              proposal_status: 'accepted',
              accepted_at: '2026-01-01T00:00:00Z',
              media_buy_id: 'proposal_bound_change_rights',
              name: 'Proposal-bound change rights',
              commercial_terms: {
                brand: { domain: 'comply-test.example.com' },
                purchases: [],
                start_time: '2026-01-01T00:00:00Z',
                end_time: '2099-12-31T23:59:59Z',
                total_budget: { amount: 10000, currency: 'USD' },
                change_terms: [
                  {
                    term_id: 'pause_active',
                    action: 'pause',
                    service_mode: 'self_serve',
                    allowed_statuses: ['active'],
                  },
                  {
                    term_id: 'resume_paused',
                    action: 'resume',
                    service_mode: 'self_serve',
                    allowed_statuses: ['paused'],
                  },
                  {
                    term_id: 'increase_active',
                    action: 'increase_budget',
                    service_mode: 'seller_managed',
                    allowed_statuses: ['active'],
                    processing_sla: { response_max: 'PT30M', completion_max: 'PT24H' },
                    constraints: { kind: 'budget', max_delta_percent: 20 },
                    terms_ref: 'https://seller.example/terms/budget-increase',
                  },
                  {
                    term_id: 'decrease_paused',
                    action: 'decrease_budget',
                    service_mode: 'self_serve',
                    allowed_statuses: ['paused'],
                  },
                  {
                    term_id: 'extend_active',
                    action: 'extend_flight',
                    service_mode: 'self_serve',
                    allowed_statuses: ['active'],
                  },
                  {
                    term_id: 'rename_when_account_good',
                    action: 'update_name',
                    service_mode: 'self_serve',
                    allowed_statuses: ['active'],
                    conditions: ['account_in_good_standing'],
                  },
                ],
              },
              terms_digest: 'sha256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
            },
          },
        },
      });
      expect(isError).toBeFalsy();
      expect(seeded.success).toBe(true);

      const { result: active32 } = await simulateCallTool(server, 'get_media_buys', {
        adcp_version: '3.2-rc.0',
        account: ACCOUNT,
        brand: BRAND,
        media_buy_ids: ['proposal_bound_change_rights'],
      });
      const activeBuy32 = (active32 as any).media_buys?.[0];
      expect(activeBuy32.available_actions).toEqual([
        { task: 'control_media_buy', action: 'pause', mode: 'self_serve', change_term_id: 'pause_active' },
        {
          task: 'control_media_buy',
          action: 'increase_budget',
          mode: 'seller_managed',
          sla: { response_max: 'PT30M', completion_max: 'PT24H' },
          change_term_id: 'increase_active',
        },
        { task: 'refine_proposals', action: 'extend_flight', mode: 'self_serve', change_term_id: 'extend_active' },
      ]);
      expect(activeBuy32.accepted_proposal.commercial_terms.change_terms).toHaveLength(6);

      const { result: active31 } = await simulateCallTool(server, 'get_media_buys', {
        adcp_version: '3.1',
        account: ACCOUNT,
        brand: BRAND,
        media_buy_ids: ['proposal_bound_change_rights'],
      });
      expect((active31 as any).media_buys?.[0]?.available_actions, JSON.stringify(active31)).toEqual([
        { action: 'pause', mode: 'self_serve', terms_ref: 'pause_active' },
        {
          action: 'increase_budget',
          mode: 'requires_approval',
          sla: { response_max: 'PT30M', completion_max: 'PT24H' },
          terms_ref: 'increase_active',
        },
        { action: 'extend_flight', mode: 'self_serve', terms_ref: 'extend_active' },
      ]);

      const legacyRejection = await simulateCallTool(server, 'update_media_buy', {
        adcp_version: '3.1',
        account: ACCOUNT,
        brand: BRAND,
        media_buy_id: 'proposal_bound_change_rights',
        revision: activeBuy32.revision,
        packages: [{ package_id: 'proposal_bound_package', budget: 11000 }],
      });
      const legacyError = (legacyRejection.result as any).errors?.[0] ?? legacyRejection.result;
      expect(legacyError).toMatchObject({
        code: 'ACTION_NOT_ALLOWED',
        details: {
          attempted_action: 'increase_budget',
          reason: 'mode_mismatch',
          currently_available_actions: [
            { action: 'pause', mode: 'self_serve', terms_ref: 'pause_active' },
            { action: 'increase_budget', mode: 'requires_approval', terms_ref: 'increase_active' },
            { action: 'extend_flight', mode: 'self_serve', terms_ref: 'extend_active' },
          ],
        },
      });
      const released31Errors = await validateReleased31Schema(
        legacyError.details,
        'error-details/action-not-allowed.json',
      );
      expect(released31Errors, released31Errors.join('; ')).toEqual([]);

      const sellerManaged = await simulateCallTool(server, 'control_media_buy', {
        adcp_version: '3.2-rc.0',
        account: ACCOUNT,
        media_buy_id: 'proposal_bound_change_rights',
        revision: activeBuy32.revision,
        total_budget: { amount: 11000, currency: 'USD' },
      });
      expect(sellerManaged.isError).toBe(true);
      expect(sellerManaged.result).toMatchObject({
        code: 'ACTION_NOT_ALLOWED',
        details: {
          attempted_action: 'increase_budget',
          reason: 'mode_mismatch',
        },
      });

      const unevaluatedCondition = await simulateCallTool(server, 'control_media_buy', {
        adcp_version: '3.2-rc.0',
        account: ACCOUNT,
        media_buy_id: 'proposal_bound_change_rights',
        revision: activeBuy32.revision,
        name: 'Must not be applied',
      });
      expect(unevaluatedCondition.isError).toBe(true);
      expect(unevaluatedCondition.result).toMatchObject({
        code: 'ACTION_NOT_ALLOWED',
        details: {
          attempted_action: 'update_name',
          reason: 'condition_unresolved',
        },
      });

      const packageCeiling = await simulateCallTool(server, 'control_media_buy', {
        adcp_version: '3.2-rc.0',
        account: ACCOUNT,
        media_buy_id: 'proposal_bound_change_rights',
        revision: activeBuy32.revision,
        total_budget: { amount: 11000, currency: 'USD' },
        packages: [{
          package_id: 'proposal_bound_package',
          targeting_overlay: { geo_countries: ['US'] },
        }],
      });
      expect(packageCeiling.isError).toBe(true);
      expect(packageCeiling.result).toMatchObject({
        code: 'ACTION_NOT_ALLOWED',
        details: {
          attempted_action: 'update_targeting',
          reason: 'not_supported_on_buy',
        },
      });

      const { result: paused } = await simulateCallTool(server, 'control_media_buy', {
        adcp_version: '3.2-rc.0',
        account: ACCOUNT,
        media_buy_id: 'proposal_bound_change_rights',
        revision: activeBuy32.revision,
        paused: true,
      });
      expect(paused).toMatchObject({
        status: 'completed',
        media_buy_status: 'paused',
        available_actions: [{
          action: 'resume',
          change_term_id: 'resume_paused',
        }, {
          action: 'decrease_budget',
          change_term_id: 'decrease_paused',
        }],
      });

      const { result: pausedRead } = await simulateCallTool(server, 'get_media_buys', {
        adcp_version: '3.2-rc.0',
        account: ACCOUNT,
        media_buy_ids: ['proposal_bound_change_rights'],
      });
      expect((pausedRead as any).media_buys?.[0]?.available_actions).toEqual([
        { task: 'control_media_buy', action: 'resume', mode: 'self_serve', change_term_id: 'resume_paused' },
        { task: 'control_media_buy', action: 'decrease_budget', mode: 'self_serve', change_term_id: 'decrease_paused' },
      ]);
      expect((pausedRead as any).media_buys?.[0]?.accepted_proposal.commercial_terms.change_terms)
        .toEqual(activeBuy32.accepted_proposal.commercial_terms.change_terms);
    });

    it('executes self-serve budget rights inside typed bounds and requotes outside them', async () => {
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_creative',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          creative_id: 'bounded_budget_creative',
          fixture: { status: 'approved', format_id: { id: 'display_300x250' } },
        },
      });
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_media_buy',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          media_buy_id: 'bounded_self_serve_budget',
          fixture: {
            status: 'active',
            currency: 'USD',
            total_budget: 10000,
            start_time: '2026-01-01T00:00:00Z',
            end_time: '2099-12-31T23:59:59Z',
            packages: [{
              package_id: 'bounded_budget_package',
              product_id: 'bounded_budget_product',
              pricing_option_id: 'bounded_budget_pricing',
              budget: 10000,
              creative_assignments: ['bounded_budget_creative'],
            }],
            accepted_proposal: {
              proposal_id: 'bounded_budget_proposal',
              proposal_kind: 'new_media_buy',
              proposal_status: 'accepted',
              accepted_at: '2026-01-01T00:00:00Z',
              media_buy_id: 'bounded_self_serve_budget',
              name: 'Bounded budget right',
              commercial_terms: {
                brand: { domain: 'comply-test.example.com' },
                purchases: [{
                  product_id: 'bounded_budget_product',
                  pricing_option_id: 'bounded_budget_pricing',
                  pricing: {
                    pricing_option_id: 'bounded_budget_pricing',
                    pricing_model: 'cpm',
                    currency: 'USD',
                    fixed_price: 10,
                  },
                  budget: 10000,
                  start_time: '2026-01-01T00:00:00Z',
                  end_time: '2099-12-31T23:59:59Z',
                }],
                start_time: '2026-01-01T00:00:00Z',
                end_time: '2099-12-31T23:59:59Z',
                total_budget: { amount: 10000, currency: 'USD' },
                change_terms: [{
                  term_id: 'increase_up_to_twenty_percent',
                  action: 'increase_budget',
                  service_mode: 'self_serve',
                  allowed_statuses: ['active'],
                  constraints: { kind: 'budget', max_delta_percent: 20 },
                }],
              },
              terms_digest: 'sha256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
            },
          },
        },
      });

      const { result: before } = await simulateCallTool(server, 'get_media_buys', {
        adcp_version: '3.2-rc.0',
        account: ACCOUNT,
        media_buy_ids: ['bounded_self_serve_budget'],
      });
      const buy = (before as any).media_buys[0];
      expect(buy.available_actions).toEqual([{
        task: 'control_media_buy',
        action: 'increase_budget',
        mode: 'self_serve',
        change_term_id: 'increase_up_to_twenty_percent',
      }]);

      const { result: increased, isError: increaseError } = await simulateCallTool(server, 'control_media_buy', {
        adcp_version: '3.2-rc.0',
        account: ACCOUNT,
        media_buy_id: 'bounded_self_serve_budget',
        revision: buy.revision,
        total_budget: { amount: 11500, currency: 'USD' },
      });
      expect(increaseError, JSON.stringify(increased)).toBeFalsy();
      expect(increased).toMatchObject({
        status: 'completed',
        media_buy_id: 'bounded_self_serve_budget',
      });

      const requote = await simulateCallTool(server, 'control_media_buy', {
        adcp_version: '3.2-rc.0',
        account: ACCOUNT,
        media_buy_id: 'bounded_self_serve_budget',
        revision: increased.revision,
        total_budget: { amount: 14000, currency: 'USD' },
      });
      expect(requote.isError).toBe(true);
      expect(requote.result).toMatchObject({
        code: 'REQUOTE_REQUIRED',
        details: {
          envelope_field: 'total_budget.amount',
          change_term_id: 'increase_up_to_twenty_percent',
          constraint: 'max_delta_percent',
        },
      });

      const untypedCommercialUpdates = [
        { field: 'measurement_terms', value: { billing_measurement: { measurement_window: 'post_sivt' } } },
        { field: 'performance_standards', value: [{ metric: 'viewability', threshold: 0.7 }] },
        { field: 'audience_evidence_requirements', value: { minimum_confidence: 0.9 } },
        { field: 'audience_evidence_pins', value: [{ evidence_id: 'evidence_pin_1' }] },
        { field: 'agency_estimate_number', value: 'AE-UNNEGOTIATED-1' },
      ];
      for (const { field, value } of untypedCommercialUpdates) {
        const rejected = await simulateCallTool(server, 'update_media_buy', {
          adcp_version: '3.2-rc.0',
          account: ACCOUNT,
          brand: BRAND,
          media_buy_id: 'bounded_self_serve_budget',
          revision: increased.revision,
          packages: [{ package_id: 'bounded_budget_package', [field]: value }],
        });
        const error = (rejected.result as any).errors?.[0] ?? rejected.result;
        expect(error).toMatchObject({
          code: 'REQUOTE_REQUIRED',
          field: `packages[0].${field}`,
          details: {
            envelope_field: `packages[0].${field}`,
            constraint: 'no_typed_change_action',
          },
        });
      }

      const session = await getSession(sessionKeyFromArgs({ account: ACCOUNT }, 'open'));
      const unchangedBuy = session.mediaBuys.get('bounded_self_serve_budget');
      const unchangedPackage = unchangedBuy?.packages.find(pkg => pkg.packageId === 'bounded_budget_package');
      expect(unchangedBuy?.revision).toBe(increased.revision);
      expect(unchangedPackage).toBeDefined();
      for (const field of [
        'measurementTerms',
        'performanceStandards',
        'audienceEvidenceRequirements',
        'audienceEvidencePins',
        'agencyEstimateNumber',
      ]) {
        expect(Object.hasOwn(unchangedPackage!, field)).toBe(false);
      }
    });

    it('does not synthesize resume beyond accepted change terms', async () => {
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_media_buy',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          media_buy_id: 'paused_without_resume_term',
          fixture: {
            status: 'paused',
            currency: 'USD',
            start_time: '2026-01-01T00:00:00Z',
            end_time: '2099-12-31T23:59:59Z',
            accepted_proposal: {
              proposal_id: 'paused_without_resume_proposal',
              proposal_kind: 'new_media_buy',
              proposal_status: 'accepted',
              accepted_at: '2026-01-01T00:00:00Z',
              media_buy_id: 'paused_without_resume_term',
              name: 'No implicit resume',
              commercial_terms: {
                brand: { domain: 'comply-test.example.com' },
                purchases: [],
                start_time: '2026-01-01T00:00:00Z',
                end_time: '2099-12-31T23:59:59Z',
                total_budget: { amount: 1000, currency: 'USD' },
                change_terms: [{
                  term_id: 'decrease_only',
                  action: 'decrease_budget',
                  service_mode: 'self_serve',
                  allowed_statuses: ['paused'],
                }],
              },
              terms_digest: 'sha256:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
            },
          },
        },
      });

      const { result } = await simulateCallTool(server, 'get_media_buys', {
        adcp_version: '3.2-rc.0',
        account: ACCOUNT,
        media_buy_ids: ['paused_without_resume_term'],
      });
      expect((result as any).media_buys[0].available_actions).toEqual([{
        task: 'control_media_buy',
        action: 'decrease_budget',
        mode: 'self_serve',
        change_term_id: 'decrease_only',
      }]);
    });

    it('fails closed on every non-budget accepted constraint family before mutation', async () => {
      const cases = [
        {
          id: 'bounded_flight_change',
          term: {
            term_id: 'bounded_extension',
            action: 'extend_flight',
            service_mode: 'self_serve',
            allowed_statuses: ['active'],
            constraints: { kind: 'flight', max_change: { interval: 1, unit: 'days' } },
          },
          tool: 'update_media_buy',
          request: { end_time: '2099-12-31T23:59:59Z' },
          constraint: 'max_change',
        },
        {
          id: 'bounded_package_addition',
          term: {
            term_id: 'one_package_max',
            action: 'add_packages',
            service_mode: 'self_serve',
            allowed_statuses: ['active'],
            constraints: { kind: 'package_count', max_additions: 1 },
          },
          tool: 'update_media_buy',
          request: {
            new_packages: [
              { product_id: 'new_product_1', pricing_option_id: 'price_1', budget: 100 },
              { product_id: 'new_product_2', pricing_option_id: 'price_2', budget: 100 },
            ],
          },
          constraint: 'max_additions',
        },
        {
          id: 'pause_requires_notice',
          term: {
            term_id: 'scheduled_pause_only',
            action: 'pause',
            service_mode: 'self_serve',
            allowed_statuses: ['active'],
            constraints: { kind: 'effective_timing', min_notice: { interval: 1, unit: 'hours' } },
          },
          tool: 'control_media_buy',
          request: { paused: true },
          constraint: 'min_notice',
        },
        {
          // A term written for 3.x spells the bound minimum_notice; the
          // rejection names it as the term does.
          id: 'pause_requires_notice_3x_name',
          term: {
            term_id: 'scheduled_pause_only_3x',
            action: 'pause',
            service_mode: 'self_serve',
            allowed_statuses: ['active'],
            constraints: { kind: 'effective_timing', minimum_notice: { interval: 1, unit: 'hours' } },
          },
          tool: 'control_media_buy',
          request: { paused: true },
          constraint: 'minimum_notice',
        },
      ] as const;

      for (const testCase of cases) {
        await simulateCallTool(server, 'comply_test_controller', {
          scenario: 'seed_media_buy',
          account: ACCOUNT,
          brand: BRAND,
          params: {
            media_buy_id: testCase.id,
            fixture: {
              status: 'active',
              currency: 'USD',
              total_budget: 1000,
              start_time: '2026-01-01T00:00:00Z',
              end_time: '2099-01-01T00:00:00Z',
              accepted_proposal: {
                proposal_id: `${testCase.id}_proposal`,
                proposal_kind: 'new_media_buy',
                proposal_status: 'accepted',
                accepted_at: '2026-01-01T00:00:00Z',
                media_buy_id: testCase.id,
                name: testCase.id,
                commercial_terms: {
                  brand: { domain: 'comply-test.example.com' },
                  purchases: [],
                  start_time: '2026-01-01T00:00:00Z',
                  end_time: '2099-01-01T00:00:00Z',
                  total_budget: { amount: 1000, currency: 'USD' },
                  change_terms: [testCase.term],
                },
                terms_digest: 'sha256:DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
              },
            },
          },
        });

        const attempt = await simulateCallTool(server, testCase.tool, {
          adcp_version: testCase.tool === 'control_media_buy' ? '3.2-rc.0' : '3.1',
          account: ACCOUNT,
          media_buy_id: testCase.id,
          revision: 1,
          ...testCase.request,
        });
        const error = (attempt.result as any).errors?.[0] ?? attempt.result;
        expect(error, `${testCase.id}: ${JSON.stringify(attempt.result)}`).toMatchObject({
          code: 'REQUOTE_REQUIRED',
          details: {
            change_term_id: testCase.term.term_id,
            constraint: testCase.constraint,
          },
        });
      }
    });

    it('seed_* requires params (per spec allOf clause)', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_creative',
        account: ACCOUNT,
        brand: BRAND,
      });
      expect((result as any).success).toBe(false);
      expect((result as any).error).toBe('INVALID_PARAMS');
    });

    it('seeded product + pricing option resolves via create_media_buy (overlay consumer side)', async () => {
      // seed_product writes to session.complyExtensions.seededProducts;
      // handleCreateMediaBuy overlays those entries onto its catalog lookup.
      // Without the overlay, create_media_buy returns PRODUCT_NOT_FOUND.
      const seedProd = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_product',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          product_id: 'seeded_auction_product',
          fixture: { delivery_type: 'non_guaranteed', channels: ['display'] },
        },
      });
      expect((seedProd.result as any).success).toBe(true);

      const seedPricing = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_pricing_option',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          product_id: 'seeded_auction_product',
          pricing_option_id: 'seeded_cpm_auction',
          fixture: { pricing_model: 'cpm', currency: 'USD', floor_price: 5.0 },
        },
      });
      expect((seedPricing.result as any).success).toBe(true);

      const { result } = await simulateCallTool(server, 'create_media_buy', {
        account: ACCOUNT,
        brand: BRAND,
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
        packages: [{
          product_id: 'seeded_auction_product',
          pricing_option_id: 'seeded_cpm_auction',
          bid_price: 8.50,
          budget: 10000,
        }],
      });
      expect(result.media_buy_id).toBeDefined();
      const pkgs = result.packages as Array<Record<string, unknown>>;
      expect(pkgs).toHaveLength(1);
      expect(pkgs[0].package_id).toBe('pkg-0');
    });

    it('seed_measurement_catalog lets vendor_metric create reject a catalog miss after product preconditions pass', async () => {
      const seedProd = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_product',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          product_id: 'seeded_vendor_catalog_product',
          fixture: {
            delivery_type: 'non_guaranteed',
            channels: ['display'],
            reporting_capabilities: {
              available_metrics: ['impressions', 'clicks', 'spend'],
              vendor_metrics: [
                {
                  vendor: { domain: 'attentionvendor.example' },
                  metric_id: 'attention_catalog_probe',
                },
              ],
            },
            vendor_metric_optimization: {
              supported_metrics: [
                {
                  vendor: { domain: 'attentionvendor.example' },
                  metric_id: 'attention_catalog_probe',
                  supported_targets: ['threshold_rate'],
                },
              ],
            },
          },
        },
      });
      expect((seedProd.result as any).success).toBe(true);

      const seedPricing = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_pricing_option',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          product_id: 'seeded_vendor_catalog_product',
          pricing_option_id: 'seeded_vendor_catalog_cpm',
          fixture: { pricing_model: 'cpm', currency: 'USD', floor_price: 5.0 },
        },
      });
      expect((seedPricing.result as any).success).toBe(true);

      const seedCatalog = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_measurement_catalog',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          vendor: { domain: 'attentionvendor.example' },
          metrics: [
            { metric_id: 'attention_catalog_baseline', unit: 'score' },
            { metric_id: 'attention_catalog_secondary', unit: 'score' },
          ],
        },
      });
      expect((seedCatalog.result as any).success).toBe(true);

      const replayCatalog = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_measurement_catalog',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          metrics: [
            { unit: 'score', metric_id: 'attention_catalog_secondary' },
            { unit: 'score', metric_id: 'attention_catalog_baseline' },
          ],
          vendor: { domain: 'attentionvendor.example' },
        },
      });
      expect((replayCatalog.result as any).success).toBe(true);
      expect((replayCatalog.result as any).message).toBe('Fixture re-seeded (equivalent)');

      const divergentCatalog = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_measurement_catalog',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          vendor: { domain: 'attentionvendor.example' },
          metrics: [{ metric_id: 'attention_catalog_other', unit: 'score' }],
        },
      });
      expect((divergentCatalog.result as any).success).toBe(false);
      expect((divergentCatalog.result as any).error).toBe('INVALID_PARAMS');

      const { result } = await simulateCallTool(server, 'create_media_buy', {
        account: ACCOUNT,
        brand: BRAND,
        start_time: '2027-06-01T00:00:00Z',
        end_time: '2027-07-01T00:00:00Z',
        packages: [{
          product_id: 'seeded_vendor_catalog_product',
          pricing_option_id: 'seeded_vendor_catalog_cpm',
          bid_price: 8.50,
          budget: 10000,
          optimization_goals: [
            {
              kind: 'vendor_metric',
              vendor: { domain: 'attentionvendor.example' },
              metric_id: 'attention_catalog_probe',
              target: { kind: 'threshold_rate', value: 70 },
            },
          ],
          committed_metrics: [
            {
              scope: 'vendor',
              vendor: { domain: 'attentionvendor.example' },
              metric_id: 'attention_catalog_probe',
            },
          ],
        }],
      });

      expect((result as any).code).toBe('TERMS_REJECTED');
      expect((result as any).field).toBe('packages[0].optimization_goals[0].metric_id');
      expect((result as any).message).toMatch(/measurement\.metrics catalog/);
    });

    it('seed_measurement_catalog rejects an empty metrics catalog', async () => {
      const result = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_measurement_catalog',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          vendor: { domain: 'attentionvendor.example' },
          metrics: [],
        },
      });

      expect((result.result as any).success).toBe(false);
      expect((result.result as any).error).toBe('INVALID_PARAMS');
      expect((result.result as any).error_detail).toMatch(/at least one metric/);
    });

    it('create_media_buy resolves product allowed_actions into buy available_actions and enforcement', async () => {
      const seedProd = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_product',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          product_id: 'seeded_action_product',
          fixture: {
            delivery_type: 'guaranteed',
            channels: ['display'],
            allowed_actions: [
              {
                action: 'increase_budget',
                modes: ['self_serve'],
                sla: { response_max: 'PT5M', completion_max: 'PT1H' },
              },
              {
                action: 'extend_flight',
                modes: ['requires_approval'],
                sla: { response_max: 'PT4H', completion_max: 'P2D' },
              },
              {
                action: 'decrease_budget',
                modes: ['self_serve'],
                allowed_statuses: ['active'],
              },
            ],
          },
        },
      });
      expect((seedProd.result as any).success).toBe(true);

      const seedPricing = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_pricing_option',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          product_id: 'seeded_action_product',
          pricing_option_id: 'seeded_action_cpm',
          fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 8.0 },
        },
      });
      expect((seedPricing.result as any).success).toBe(true);

      const { result: created } = await simulateCallTool(server, 'create_media_buy', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_id: 'created_from_allowed_actions',
        start_time: 'asap',
        end_time: '2099-07-01T00:00:00Z',
        packages: [{
          product_id: 'seeded_action_product',
          pricing_option_id: 'seeded_action_cpm',
          budget: 10000,
        }],
      });
      expect((created as any).errors).toBeUndefined();
      expect(created.available_actions).toEqual([
        {
          task: 'control_media_buy',
          action: 'increase_budget',
          mode: 'self_serve',
          sla: { response_max: 'PT5M', completion_max: 'PT1H' },
        },
        {
          task: 'refine_proposals',
          action: 'extend_flight',
          mode: 'requires_approval',
          sla: { response_max: 'PT4H', completion_max: 'P2D' },
        },
      ]);

      const { result: listed } = await simulateCallTool(server, 'get_media_buys', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_ids: ['created_from_allowed_actions'],
      });
      expect((listed as any).media_buys?.[0]?.available_actions).toEqual(created.available_actions);

      const packageId = ((created as any).packages as Array<{ package_id: string }>)[0].package_id;
      const { result: updated } = await simulateCallTool(server, 'update_media_buy', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_id: 'created_from_allowed_actions',
        packages: [{ package_id: packageId, budget: 12000 }],
      });
      expect((updated as any).errors).toBeUndefined();
      expect(updated.available_actions).toEqual(created.available_actions);

      const { result: rejectedWrongStatus } = await simulateCallTool(server, 'update_media_buy', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_id: 'created_from_allowed_actions',
        packages: [{ package_id: packageId, budget: 11000 }],
      });
      expect((rejectedWrongStatus as any).errors?.[0]?.code).toBe('ACTION_NOT_ALLOWED');
      expect((rejectedWrongStatus as any).errors?.[0]?.recovery).toBe('correctable');
      expect((rejectedWrongStatus as any).errors?.[0]?.details).toMatchObject({
        attempted_action: 'decrease_budget',
        reason: 'wrong_status',
        currently_available_actions: created.available_actions,
      });

      const { result: rejectedPause } = await simulateCallTool(server, 'update_media_buy', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_id: 'created_from_allowed_actions',
        paused: true,
      });
      expect((rejectedPause as any).errors?.[0]?.code).toBe('ACTION_NOT_ALLOWED');
      expect((rejectedPause as any).errors?.[0]?.details).toMatchObject({
        attempted_action: 'pause',
        reason: 'not_supported_on_product',
        currently_available_actions: created.available_actions,
      });

      const rejectedCompactControl = await simulateCallTool(server, 'control_media_buy', {
        adcp_version: '3.2-rc.0',
        account: ACCOUNT,
        media_buy_id: 'created_from_allowed_actions',
        revision: updated.revision,
        reporting_webhook: {
          url: 'https://reports.example/webhooks/adcp',
          authentication: {
            schemes: ['Bearer'],
            credentials: 'a-secure-reporting-token-that-is-long-enough',
          },
          reporting_frequency: 'daily',
        },
      });
      expect(rejectedCompactControl.isError).toBe(true);
      expect(rejectedCompactControl.result).toMatchObject({
        code: 'ACTION_NOT_ALLOWED',
        details: {
          attempted_action: 'update_reporting_webhook',
          reason: 'not_supported_on_product',
        },
      });
    });

    it('removes seller-optimized package caps without erasing the last allocation', async () => {
      const productId = 'seller_optimized_cap_product';
      const pricingOptionId = 'seller_optimized_cap_cpm';
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_product',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          product_id: productId,
          fixture: {
            delivery_type: 'non_guaranteed',
            channels: ['display'],
            allowed_actions: [{ action: 'increase_budget', modes: ['self_serve'] }],
          },
        },
      });
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_pricing_option',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          product_id: productId,
          pricing_option_id: pricingOptionId,
          fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 8 },
        },
      });

      const { result: created } = await simulateCallTool(server, 'create_media_buy', {
        // Seller-optimized budgets are declared on the 3.2 line, not the 3.0 default.
        adcp_version: '3.2',
        account: ACCOUNT,
        brand: BRAND,
        media_buy_id: 'seller_optimized_cap_buy',
        total_budget: { amount: 10_000, currency: 'USD' },
        budget_allocation: {
          mode: 'seller_optimized',
          optimization_goals: [{ kind: 'metric', metric: 'clicks', priority: 1 }],
        },
        start_time: 'asap',
        end_time: '2099-07-01T00:00:00Z',
        packages: [{ product_id: productId, pricing_option_id: pricingOptionId, budget: 10_000 }],
      });
      expect((created as any).errors).toBeUndefined();
      const packageId = ((created as any).packages as Array<{ package_id: string }>)[0].package_id;

      const { result: updated } = await simulateCallTool(server, 'update_media_buy', {
        adcp_version: '3.2',
        account: ACCOUNT,
        brand: BRAND,
        media_buy_id: 'seller_optimized_cap_buy',
        packages: [{ package_id: packageId, budget: null }],
      });
      expect((updated as any).errors).toBeUndefined();
      expect((updated as any).affected_packages[0]).not.toHaveProperty('budget');

      const { result: listed } = await simulateCallTool(server, 'get_media_buys', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_ids: ['seller_optimized_cap_buy'],
      });
      const listedPackage = ((listed as any).media_buys[0].packages as Array<Record<string, unknown>>)[0];
      expect(listedPackage).not.toHaveProperty('budget');

      const session = await getSession(sessionKeyFromArgs(
        { account: ACCOUNT },
        DEFAULT_CTX.mode,
        DEFAULT_CTX.userId,
        DEFAULT_CTX.moduleId,
      ));
      expect(session.mediaBuys.get('seller_optimized_cap_buy')?.packages[0]).toMatchObject({
        budget: 10_000,
        budgetCapRemoved: true,
      });
    });

    it('enforces product allowed_actions against the affected package product', async () => {
      for (const productId of ['mixed_action_product', 'mixed_no_action_product']) {
        const seedProd = await simulateCallTool(server, 'comply_test_controller', {
          scenario: 'seed_product',
          account: ACCOUNT,
          brand: BRAND,
          params: {
            product_id: productId,
            fixture: {
              delivery_type: 'guaranteed',
              channels: ['display'],
              ...(productId === 'mixed_action_product' && {
                allowed_actions: [{ action: 'increase_budget', modes: ['self_serve'] }],
              }),
            },
          },
        });
        expect((seedProd.result as any).success).toBe(true);

        const seedPricing = await simulateCallTool(server, 'comply_test_controller', {
          scenario: 'seed_pricing_option',
          account: ACCOUNT,
          brand: BRAND,
          params: {
            product_id: productId,
            pricing_option_id: `${productId}_cpm`,
            fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 8.0 },
          },
        });
        expect((seedPricing.result as any).success).toBe(true);
      }

      const { result: created } = await simulateCallTool(server, 'create_media_buy', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_id: 'mixed_allowed_actions_buy',
        start_time: 'asap',
        end_time: '2099-07-01T00:00:00Z',
        packages: [
          {
            product_id: 'mixed_action_product',
            pricing_option_id: 'mixed_action_product_cpm',
            budget: 10000,
          },
          {
            product_id: 'mixed_no_action_product',
            pricing_option_id: 'mixed_no_action_product_cpm',
            budget: 10000,
          },
        ],
      });
      expect((created as any).errors).toBeUndefined();
      expect(created.available_actions).toEqual([]);

      const aggregateRejected = await simulateCallTool(server, 'update_media_buy', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_id: 'mixed_allowed_actions_buy',
        total_budget: { amount: 22000, currency: 'USD' },
      });
      expect((aggregateRejected.result as any).errors?.[0]?.code).toBe('ACTION_NOT_ALLOWED');
      expect((aggregateRejected.result as any).errors?.[0]?.details).toMatchObject({
        attempted_action: 'increase_budget',
        reason: 'not_supported_on_product',
      });

      const packages = (created as any).packages as Array<{ package_id: string }>;
      const { result: rejected } = await simulateCallTool(server, 'update_media_buy', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_id: 'mixed_allowed_actions_buy',
        packages: [{ package_id: packages[1].package_id, budget: 12000 }],
      });
      expect((rejected as any).errors?.[0]?.code).toBe('ACTION_NOT_ALLOWED');
      expect((rejected as any).errors?.[0]?.details).toMatchObject({
        attempted_action: 'increase_budget',
        reason: 'not_supported_on_product',
        currently_available_actions: created.available_actions,
      });
    });

    it('re-resolves product-derived available_actions for terminal reads', async () => {
      const seedProd = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_product',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          product_id: 'self_serve_cancel_product',
          fixture: {
            delivery_type: 'guaranteed',
            channels: ['display'],
            allowed_actions: [{ action: 'cancel', modes: ['self_serve'] }],
          },
        },
      });
      expect((seedProd.result as any).success).toBe(true);

      const seedPricing = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_pricing_option',
        account: ACCOUNT,
        brand: BRAND,
        params: {
          product_id: 'self_serve_cancel_product',
          pricing_option_id: 'self_serve_cancel_cpm',
          fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 8.0 },
        },
      });
      expect((seedPricing.result as any).success).toBe(true);

      const { result: created } = await simulateCallTool(server, 'create_media_buy', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_id: 'self_serve_cancel_buy',
        start_time: 'asap',
        end_time: '2099-07-01T00:00:00Z',
        packages: [{
          product_id: 'self_serve_cancel_product',
          pricing_option_id: 'self_serve_cancel_cpm',
          budget: 10000,
        }],
      });
      expect(created.available_actions).toEqual([{
        task: 'control_media_buy',
        action: 'cancel',
        mode: 'self_serve',
      }]);

      const { result: canceled } = await simulateCallTool(server, 'update_media_buy', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_id: 'self_serve_cancel_buy',
        canceled: true,
      });
      expect((canceled as any).errors).toBeUndefined();
      expect(canceled.available_actions).toEqual([]);

      const { result: listed } = await simulateCallTool(server, 'get_media_buys', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_ids: ['self_serve_cancel_buy'],
      });
      expect((listed as any).media_buys?.[0]?.available_actions).toEqual([]);
    });
  });

  describe('sandbox gating', () => {
    it('rejects calls when sandbox is not specified', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'list_scenarios',
        account: { brand: { domain: 'test.example.com' }, operator: 'tester' },
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('FORBIDDEN');
      expect(result.error_detail).toMatch(/^comply_test_controller requires account\.sandbox: true\. /);
      expect(result.error_detail).toContain('{"account_id": "<id>", "sandbox": true}');
    });

    it('rejects calls with sandbox: false', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'list_scenarios',
        account: { brand: { domain: 'test.example.com' }, operator: 'tester', sandbox: false },
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('FORBIDDEN');
    });

    it('rejects calls with no account', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'list_scenarios',
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('FORBIDDEN');
    });

    it('allows calls with sandbox: true', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'list_scenarios',
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(true);
    });

    it('reports live-account denial without contradicting the sandbox assertion', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_creative_status',
        params: { creative_id: 'comply-live-mode-probe-000', status: 'approved' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('FORBIDDEN');
      expect(result.error_detail).toBe('comply_test_controller is unavailable for live accounts');
    });
  });

  describe('v6 tenant sandbox gating', () => {
    it.each([
      ['sales', buildSalesComplyConfig],
      ['creative', buildCreativeComplyConfig],
      ['governance', buildGovernanceComplyConfig],
    ])('requires account.sandbox: true in the %s controller input schema', (_tenant, buildConfig) => {
      const schema = z.object(buildConfig().inputSchema);
      expect(schema.safeParse({ scenario: 'list_scenarios' }).success).toBe(false);
      expect(schema.safeParse({ scenario: 'list_scenarios', account: { sandbox: false } }).success).toBe(false);
      expect(schema.safeParse({ scenario: 'list_scenarios', account: { sandbox: true } }).success).toBe(true);
    });

    it('dispatches a sales controller adapter with an explicit sandbox account', async () => {
      const config = buildSalesComplyConfig();
      await expect((config.seed.account as any)({
        account_id: 'v6_sandbox_gate_account',
        fixture: {
          brand: { domain: 'v6-sandbox-gate.example' },
          operator: 'comply-tester',
          billing: 'operator',
          sandbox: true,
          status: 'active',
        },
      }, {
        input: {
          scenario: 'seed.account',
          account: ACCOUNT,
          brand: BRAND,
        },
      })).resolves.toBeUndefined();
      await expect((config.seed.product as any)({
        product_id: 'v6_sandbox_gate_product',
        fixture: {
          name: 'V6 sandbox gate product',
          description: 'Controller dispatch fixture',
          delivery_type: 'guaranteed',
          channels: ['display'],
          format_ids: [{ id: 'display_300x250' }],
        },
      }, {
        input: {
          scenario: 'seed.product',
          account: ACCOUNT,
          brand: BRAND,
        },
      })).resolves.toBeUndefined();
    });

    it('bounds the framework task-settlement wait after forced completion', async () => {
      vi.useFakeTimers();
      const taskId = 'v6_bounded_task_settlement';
      const accountId = 'v6_bounded_task_settlement_account';
      const ownerScope = 'client:v6-bounded-task-settlement-owner';
      const completionScope = {
        registryNamespace: taskRegistryNamespaceForTenant('sales'),
        accountId,
        ownerScope,
      };
      const forcedCompletion = waitForForcedTaskCompletion(taskId, completionScope);
      const neverSettles = new Promise<void>(() => undefined);
      const taskRegistry = {
        getTask: vi.fn().mockResolvedValue({ task_id: taskId, status: 'submitted' }),
        awaitTask: vi.fn().mockReturnValue(neverSettles),
      } as unknown as TaskRegistry;

      try {
        const config = buildSalesComplyConfig(undefined, taskRegistry);
        const completion = (config.force!.task_completion as any)({
          task_id: taskId,
          result: { media_buy_id: 'mb_v6_bounded_task_settlement' },
        }, {
          input: {
            scenario: 'force_task_completion',
            account: { account_id: accountId, sandbox: true },
            __training_task_owner_scope: ownerScope,
          },
        });
        const boundedRejection = expect(completion).rejects.toThrow(
          `Task ${taskId} did not settle within ${CONTROLLER_TASK_SETTLEMENT_TIMEOUT_MS}ms`,
        );

        await vi.advanceTimersByTimeAsync(CONTROLLER_TASK_SETTLEMENT_TIMEOUT_MS);

        await boundedRejection;
        await expect(forcedCompletion).resolves.toEqual({
          media_buy_id: 'mb_v6_bounded_task_settlement',
        });
        expect(taskRegistry.awaitTask).toHaveBeenCalledWith(taskId, {
          accountId,
          ownerScope,
        });
      } finally {
        clearForcedTaskCompletions();
        vi.useRealTimers();
      }
    });
  });

  describe('unknown scenario', () => {
    it('returns UNKNOWN_SCENARIO error', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'implementation_specific_extension_probe',
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('UNKNOWN_SCENARIO');
    });
  });

  describe('force_creative_status', () => {
    it('transitions creative through valid states', async () => {
      const creativeId = await syncCreative(server);

      // Creative starts as "approved" in training agent
      // Force to archived (approved → archived is valid)
      const { result: r1 } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_creative_status',
        params: { creative_id: creativeId, status: 'archived' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(r1.success).toBe(true);
      expect(r1.previous_state).toBe('approved');
      expect(r1.current_state).toBe('archived');

      // Verify reflected in list_creatives
      const { result: list } = await simulateCallTool(server, 'list_creatives', {
        account: ACCOUNT,
        brand: BRAND,
        creative_ids: [creativeId],
      });
      expect((list as any).creatives[0].status).toBe('archived');
    });

    it('rejects invalid transitions', async () => {
      const creativeId = await syncCreative(server);

      // approved → processing is not valid
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_creative_status',
        params: { creative_id: creativeId, status: 'processing' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_TRANSITION');
      expect(result.current_state).toBe('approved');
    });

    it('is idempotent for same status', async () => {
      const creativeId = await syncCreative(server);
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_creative_status',
        params: { creative_id: creativeId, status: 'approved' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(true);
      expect(result.previous_state).toBe('approved');
      expect(result.current_state).toBe('approved');
    });

    it('returns NOT_FOUND for unknown creative', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_creative_status',
        params: { creative_id: 'cr-nonexistent', status: 'approved' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('NOT_FOUND');
      expect(result.current_state).toBeNull();
    });

    it('rejects transition to rejected from approved without a rejection_reason', async () => {
      // approved → rejected is a valid path (brand-safety flagging an
      // already-approved creative is a real lifecycle edge); but rejecting
      // still requires a reason, so the call must fail with INVALID_PARAMS.
      const creativeId = await syncCreative(server);
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_creative_status',
        params: { creative_id: creativeId, status: 'rejected' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_PARAMS');
      expect(result.error_detail).toContain('rejection_reason');
    });

    it('allows approved -> rejected with a rejection_reason (post-approval brand-safety flag)', async () => {
      const creativeId = await syncCreative(server);
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_creative_status',
        params: {
          creative_id: creativeId,
          status: 'rejected',
          rejection_reason: 'Brand safety policy violation discovered post-approval',
        },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(true);
      expect(result.previous_state).toBe('approved');
      expect(result.current_state).toBe('rejected');
    });

    it('allows approved -> pending_review (seller re-review)', async () => {
      const creativeId = await syncCreative(server);
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_creative_status',
        params: { creative_id: creativeId, status: 'pending_review' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(true);
      expect(result.previous_state).toBe('approved');
      expect(result.current_state).toBe('pending_review');
    });

    it('requires rejection_reason when rejecting from pending_review', async () => {
      const creativeId = await syncCreative(server);
      // approved -> pending_review -> rejected (without reason)
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_creative_status',
        params: { creative_id: creativeId, status: 'pending_review' },
        account: ACCOUNT,
        brand: BRAND,
      });
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_creative_status',
        params: { creative_id: creativeId, status: 'rejected' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_PARAMS');
      expect(result.error_detail).toContain('rejection_reason');
    });
  });

  describe('force_account_status', () => {
    it('transitions account through valid states', async () => {
      const accountId = 'acct-test-1';

      // Default is active → suspend it
      const { result: r1 } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_account_status',
        params: { account_id: accountId, status: 'suspended' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(r1.success).toBe(true);
      expect(r1.previous_state).toBe('active');
      expect(r1.current_state).toBe('suspended');

      // Reactivate: suspended → active
      const { result: r2 } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_account_status',
        params: { account_id: accountId, status: 'active' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(r2.success).toBe(true);
      expect(r2.previous_state).toBe('suspended');
      expect(r2.current_state).toBe('active');
    });

    it('rejects transition from terminal state', async () => {
      const accountId = 'acct-test-2';

      // Close the account (active → closed)
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_account_status',
        params: { account_id: accountId, status: 'closed' },
        account: ACCOUNT,
        brand: BRAND,
      });

      // Try to reactivate (closed is terminal)
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_account_status',
        params: { account_id: accountId, status: 'active' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_TRANSITION');
      expect(result.error_detail).toContain('terminal');
    });

    it('is idempotent for same status', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_account_status',
        params: { account_id: 'acct-test-3', status: 'active' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(true);
      expect(result.previous_state).toBe('active');
      expect(result.current_state).toBe('active');
    });

    it('blocks create_media_buy when account is suspended', async () => {
      const accountId = 'acct-gated';
      const ACCT_WITH_ID = { account_id: accountId };
      const SANDBOX_ACCT_WITH_ID = { ...ACCT_WITH_ID, sandbox: true };

      // Suspend the account
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_account_status',
        params: { account_id: accountId, status: 'suspended' },
        account: SANDBOX_ACCT_WITH_ID,
      });

      // Try to create a media buy — should be blocked
      const { result: products } = await simulateCallTool(server, 'get_products', {
        buying_mode: 'wholesale',
        account: ACCT_WITH_ID,
        brand: BRAND,
      });
      const product = (products as any).products[0];
      const end = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

      const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
        account: ACCT_WITH_ID,
        brand: BRAND,
        start_time: 'asap',
        end_time: end.toISOString(),
        packages: [{
          product_id: product.product_id,
          pricing_option_id: product.pricing_options[0].pricing_option_id,
          budget: 5000,
        }],
      });
      expect(isError).toBe(true);
      expect((result as any).code).toBe('ACCOUNT_STATUS_BLOCKED');
    });
  });

  describe('force_media_buy_status', () => {
    it('transitions media buy through valid states', async () => {
      const mediaBuyId = await createMediaBuyWithCreatives(server);

      // Buy with creatives and current dates starts as 'active'. Pause it.
      const { result: r1 } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_media_buy_status',
        params: { media_buy_id: mediaBuyId, status: 'paused' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(r1.success).toBe(true);
      expect(r1.previous_state).toBe('active');
      expect(r1.current_state).toBe('paused');

      // Resume: paused → active
      const { result: r2 } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_media_buy_status',
        params: { media_buy_id: mediaBuyId, status: 'active' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(r2.success).toBe(true);
      expect(r2.previous_state).toBe('paused');
      expect(r2.current_state).toBe('active');

      // Verify reflected in get_media_buys
      const { result: buys } = await simulateCallTool(server, 'get_media_buys', {
        account: ACCOUNT,
        brand: BRAND,
      });
      const buy = (buys as any).media_buys?.find((b: any) => b.media_buy_id === mediaBuyId);
      expect(buy?.status).toBe('active');
    });

    it('rejects transition from terminal state', async () => {
      const mediaBuyId = await createMediaBuy(server);

      // Complete it (active → completed is valid)
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_media_buy_status',
        params: { media_buy_id: mediaBuyId, status: 'completed' },
        account: ACCOUNT,
        brand: BRAND,
      });

      // Try to activate (completed is terminal)
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_media_buy_status',
        params: { media_buy_id: mediaBuyId, status: 'active' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_TRANSITION');
    });

    it('does not apply a terminal state from another sandbox session with the same entity id', async () => {
      const mediaBuyId = await createMediaBuy(server);
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_media_buy_status',
        params: { media_buy_id: mediaBuyId, status: 'completed' },
        account: ACCOUNT,
        brand: BRAND,
      });

      const otherAccount = {
        brand: { domain: 'comply-other.example.com' },
        operator: 'comply-other',
        sandbox: true,
      };
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_media_buy_status',
        params: { media_buy_id: mediaBuyId, status: 'active' },
        account: otherAccount,
        brand: otherAccount.brand,
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('NOT_FOUND');
    });

    it('rejects rejected from active (only valid from pending_creatives or pending_start)', async () => {
      const mediaBuyId = await createMediaBuyWithCreatives(server);

      // Buy with creatives is active — rejected is not valid from active
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_media_buy_status',
        params: { media_buy_id: mediaBuyId, status: 'rejected', rejection_reason: 'Test' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_TRANSITION');
    });

    it('returns NOT_FOUND for unknown media buy', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_media_buy_status',
        params: { media_buy_id: 'mb-nonexistent', status: 'active' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('NOT_FOUND');
    });

    it('cancels a media buy from active', async () => {
      const mediaBuyId = await createMediaBuyWithCreatives(server);

      // Cancel from active (active → canceled is valid)
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_media_buy_status',
        params: { media_buy_id: mediaBuyId, status: 'canceled' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(true);
      expect(result.previous_state).toBe('active');
      expect(result.current_state).toBe('canceled');
    });
  });

  describe('force_session_status', () => {
    it('terminates an active session', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_session_status',
        params: { session_id: 'sess-1', status: 'terminated', termination_reason: 'session_timeout' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(true);
      expect(result.previous_state).toBe('active');
      expect(result.current_state).toBe('terminated');
    });

    it('completes a session', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_session_status',
        params: { session_id: 'sess-2', status: 'complete' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(true);
      expect(result.current_state).toBe('complete');
    });

    it('rejects transition from terminal state', async () => {
      // Complete a session first
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_session_status',
        params: { session_id: 'sess-3', status: 'complete' },
        account: ACCOUNT,
        brand: BRAND,
      });

      // Try to terminate (complete is terminal)
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_session_status',
        params: { session_id: 'sess-3', status: 'terminated', termination_reason: 'test' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_TRANSITION');
    });

    it('rejects non-terminal target statuses', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_session_status',
        params: { session_id: 'sess-4', status: 'active' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_PARAMS');
    });

    it('requires termination_reason when terminating', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_session_status',
        params: { session_id: 'sess-5', status: 'terminated' },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_PARAMS');
      expect(result.error_detail).toContain('termination_reason');
    });
  });

  describe('simulate_delivery', () => {
    it('injects delivery data and reflects in get_media_buy_delivery', async () => {
      const mediaBuyId = await createMediaBuy(server);

      // Simulate delivery
      const { result: simResult } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: {
          media_buy_id: mediaBuyId,
          impressions: 10000,
          clicks: 150,
          plays: 240,
          dooh_metrics: {
            loop_plays: 240,
            screens_used: 12,
            screen_time_seconds: 1440,
          },
          reported_spend: { amount: 150.00, currency: 'USD' },
        },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(simResult.success).toBe(true);
      expect((simResult as any).simulated.impressions).toBe(10000);
      expect((simResult as any).simulated.plays).toBe(240);
      expect((simResult as any).cumulative.impressions).toBe(10000);
      expect((simResult as any).cumulative.dooh_metrics).toEqual({
        loop_plays: 240,
        screens_used: 12,
        screen_time_seconds: 1440,
      });

      // Verify reflected in delivery
      const { result: delivery } = await simulateCallTool(server, 'get_media_buy_delivery', {
        media_buy_id: mediaBuyId,
        account: ACCOUNT,
        brand: BRAND,
      });
      const totals = (delivery as any).media_buy_deliveries[0].totals;
      expect(totals.impressions).toBeGreaterThanOrEqual(10000);
      expect(totals.clicks).toBeGreaterThanOrEqual(150);
      expect(totals.plays).toBe(240);
      expect(totals.dooh_metrics).toEqual({
        loop_plays: 240,
        screens_used: 12,
        screen_time_seconds: 1440,
      });
      const packageDelivery = (delivery as any).media_buy_deliveries[0].by_package[0];
      expect(packageDelivery.plays).toBe(240);
      expect(packageDelivery.dooh_metrics.screens_used).toBe(12);
    });

    it('is additive across calls', async () => {
      const mediaBuyId = await createMediaBuy(server);

      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: {
          media_buy_id: mediaBuyId,
          impressions: 5000,
          plays: 40,
          dooh_metrics: { loop_plays: 40, screens_used: 8 },
        },
        account: ACCOUNT,
        brand: BRAND,
      });

      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: {
          media_buy_id: mediaBuyId,
          impressions: 3000,
          plays: 35,
          dooh_metrics: { loop_plays: 35, screens_used: 6 },
        },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect((result as any).cumulative.impressions).toBe(8000);
      expect((result as any).cumulative.plays).toBe(75);
      expect((result as any).cumulative.dooh_metrics).toEqual({ loop_plays: 35, screens_used: 6 });
    });

    it('rejects media-buy-scoped DOOH metrics for multi-package buys without mutating delivery state', async () => {
      const mediaBuyId = await createMediaBuy(server, 2);

      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: {
          media_buy_id: mediaBuyId,
          plays: 25,
          dooh_metrics: { loop_plays: 25, screens_used: 4 },
        },
        account: ACCOUNT,
        brand: BRAND,
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_PARAMS');
      const sessionKey = sessionKeyFromArgs({ account: ACCOUNT }, DEFAULT_CTX.mode, DEFAULT_CTX.userId, DEFAULT_CTX.moduleId);
      const session = await getSession(sessionKey);
      expect(session.complyExtensions.deliverySimulations.has(mediaBuyId)).toBe(false);
    });

    describe('property-grain injection', () => {
      const PROPERTY_ROWS = [
        { publisher_domain: 'acme-news.example', identifier: { type: 'domain', value: 'acme-news.example' }, impressions: 5000, spend: 25 },
        { publisher_domain: 'streamhaus.example', identifier: { type: 'android_package', value: 'example.streamhaus.app' }, impressions: 3000, spend: 90 },
        { publisher_domain: 'nova-sports.example', identifier: { type: 'domain', value: 'nova-sports.example' }, impressions: 2000, spend: 10 },
      ];
      const collectionRef = { publisher_domain: 'studio-network.example', collection_id: 'nightly_news' };
      const INSTALLMENT_ROWS = [
        { installment_ref: { collection_ref: collectionRef, installment_id: 'ep_101' }, publisher_domain: 'streamhaus.example', identifier: { type: 'domain', value: 'streamhaus.example' }, impressions: 4000, spend: 40 },
        { installment_ref: { collection_ref: collectionRef, installment_id: 'ep_101' }, publisher_domain: 'othercast.example', identifier: { type: 'domain', value: 'othercast.example' }, impressions: 1500, spend: 60 },
        { installment_ref: { collection_ref: collectionRef, installment_id: 'ep_102' }, publisher_domain: 'streamhaus.example', identifier: { type: 'domain', value: 'streamhaus.example' }, impressions: 800, spend: 8 },
      ];

      async function seedBreakdownBuy(
        reporting: Record<string, unknown>,
        packageCount = 1,
      ): Promise<string> {
        const productId = `property_breakdown_${crypto.randomUUID().slice(0, 8)}`;
        const seeded = await simulateCallTool(server, 'comply_test_controller', {
          scenario: 'seed_product',
          account: ACCOUNT,
          brand: BRAND,
          params: {
            product_id: productId,
            fixture: {
              delivery_type: 'non_guaranteed',
              channels: ['display'],
              reporting_capabilities: {
                available_reporting_frequencies: ['daily'],
                expected_delay_minutes: 0,
                timezone: 'UTC',
                supports_webhooks: false,
                available_metrics: ['impressions', 'spend'],
                date_range_support: 'date_range',
                ...reporting,
              },
              pricing_options: [{ pricing_option_id: 'breakdown_cpm', pricing_model: 'cpm', currency: 'USD', fixed_price: 10 }],
            },
          },
        });
        expect(seeded.result.success).toBe(true);
        const { result, isError } = await simulateCallTool(server, 'create_media_buy', {
          idempotency_key: crypto.randomUUID(),
          account: ACCOUNT,
          brand: BRAND,
          start_time: 'asap',
          end_time: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          packages: Array.from({ length: packageCount }, () => ({
            product_id: productId,
            pricing_option_id: 'breakdown_cpm',
            budget: 1000,
          })),
        });
        if (isError || (result as any).errors) throw new Error(`create_media_buy failed: ${JSON.stringify(result)}`);
        return (result as any).media_buy_id as string;
      }

      async function simulate(mediaBuyId: string, params: Record<string, unknown>) {
        return (await simulateCallTool(server, 'comply_test_controller', {
          scenario: 'simulate_delivery',
          params: { media_buy_id: mediaBuyId, ...params },
          account: ACCOUNT,
          brand: BRAND,
        })).result;
      }

      async function packageDelivery(mediaBuyId: string, reportingDimensions: Record<string, unknown>) {
        const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
          media_buy_ids: [mediaBuyId],
          reporting_dimensions: reportingDimensions,
          account: ACCOUNT,
          brand: BRAND,
        });
        return (result as any).media_buy_deliveries[0].by_package[0];
      }

      it('echoes only injected property rows, applying limit, sort, and truncation', async () => {
        const mediaBuyId = await seedBreakdownBuy({ supports_property_breakdown: true });
        const sim = await simulate(mediaBuyId, { impressions: 10000, property_delivery: PROPERTY_ROWS });
        expect(sim.success).toBe(true);
        expect((sim as any).cumulative.property_delivery).toHaveLength(3);

        const truncated = await packageDelivery(mediaBuyId, {
          property: { limit: 2, sort_by: 'impressions', sort_direction: 'desc' },
        });
        expect(truncated.by_property.map((row: any) => row.identifier.value)).toEqual([
          'acme-news.example',
          'example.streamhaus.app',
        ]);
        expect(truncated.by_property_truncated).toBe(true);
        expect(truncated.by_property_suppressed).toBe(false);
        expect(truncated.by_property_sorted_by).toBe('impressions');
        expect(truncated.by_property_sort_direction).toBe('desc');

        const ascending = await packageDelivery(mediaBuyId, {
          property: { limit: 3, sort_by: 'spend', sort_direction: 'asc' },
        });
        expect(ascending.by_property.map((row: any) => row.spend)).toEqual([10, 25, 90]);
        expect(ascending.by_property_truncated).toBe(false);
        expect(ascending.by_property_sort_direction).toBe('asc');
      });

      it('returns an empty breakdown rather than synthesizing rows when none were injected', async () => {
        const mediaBuyId = await seedBreakdownBuy({ supports_property_breakdown: true });
        await simulate(mediaBuyId, { impressions: 10000 });
        const noRows = await packageDelivery(mediaBuyId, { property: { limit: 5 } });
        expect(noRows.by_property).toEqual([]);
        expect(noRows.by_property_truncated).toBe(false);
        expect(noRows.by_property_suppressed).toBe(false);
        expect(noRows.by_property_sorted_by).toBe('spend');
        expect(noRows.by_property_sort_direction).toBe('desc');

        await simulate(mediaBuyId, { property_delivery: PROPERTY_ROWS });
        const notRequested = await packageDelivery(mediaBuyId, { format: { limit: 1 } });
        expect(notRequested.by_property).toBeUndefined();
      });

      it('falls back to spend when no row carries the requested sort metric and defaults the limit to 25', async () => {
        const mediaBuyId = await seedBreakdownBuy({ supports_property_breakdown: true });
        await simulate(mediaBuyId, { property_delivery: PROPERTY_ROWS });
        const delivery = await packageDelivery(mediaBuyId, {
          property: { sort_by: 'viewable_rate', sort_direction: 'asc' },
        });
        expect(delivery.by_property_sorted_by).toBe('spend');
        expect(delivery.by_property_sort_direction).toBe('desc');
        expect(delivery.by_property.map((row: any) => row.spend)).toEqual([90, 25, 10]);
        expect(delivery.by_property_truncated).toBe(false);
      });

      it('returns injected rows for date-bounded requests and keeps them through requested_metrics narrowing', async () => {
        const mediaBuyId = await seedBreakdownBuy({ supports_property_breakdown: true });
        await simulate(mediaBuyId, { delivery_date: '2026-02-05', impressions: 100, clicks: 5 });
        await simulate(mediaBuyId, { property_delivery: [{ ...PROPERTY_ROWS[0], clicks: 7 }] });
        const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
          media_buy_ids: [mediaBuyId],
          start_date: '2026-02-01',
          end_date: '2026-02-28',
          requested_metrics: ['impressions'],
          reporting_dimensions: { property: { limit: 5 } },
          account: ACCOUNT,
          brand: BRAND,
        });
        const row = (result as any).media_buy_deliveries[0].by_package[0].by_property[0];
        expect(row.identifier.value).toBe('acme-news.example');
        expect(row.publisher_domain).toBe('acme-news.example');
        expect(row.spend).toBe(25);
        expect(row.clicks).toBeUndefined();
      });

      it('returns an empty breakdown for multi-package buys', async () => {
        const mediaBuyId = await seedBreakdownBuy({ supports_property_breakdown: true }, 2);
        const delivery = await packageDelivery(mediaBuyId, { property: { limit: 5 } });
        expect(delivery.by_property).toEqual([]);
        expect(delivery.by_property_truncated).toBe(false);
      });

      it('omits the breakdown when the product does not declare the per-product flag', async () => {
        const mediaBuyId = await seedBreakdownBuy({});
        await simulate(mediaBuyId, { property_delivery: PROPERTY_ROWS });
        const delivery = await packageDelivery(mediaBuyId, { property: { limit: 5 } });
        expect(delivery.by_property).toBeUndefined();
      });

      it('echoes injected installment x property rows with distinct collection-owner and host domains', async () => {
        const mediaBuyId = await seedBreakdownBuy({ supports_installment_property_breakdown: true });
        const sim = await simulate(mediaBuyId, { impressions: 6300, installment_property_delivery: INSTALLMENT_ROWS });
        expect(sim.success).toBe(true);

        const delivery = await packageDelivery(mediaBuyId, {
          installment_property: { limit: 2, sort_by: 'impressions', sort_direction: 'desc' },
        });
        const rows = delivery.by_installment_property;
        expect(rows).toHaveLength(2);
        expect(rows[0].installment_ref.collection_ref.publisher_domain).toBe('studio-network.example');
        expect(rows[0].publisher_domain).toBe('streamhaus.example');
        expect(rows[1].publisher_domain).toBe('othercast.example');
        expect(delivery.by_installment_property_truncated).toBe(true);
        expect(delivery.by_installment_property_suppressed).toBe(false);
        expect(delivery.by_installment_property_sorted_by).toBe('impressions');
        expect(delivery.by_installment_property_sort_direction).toBe('desc');
        expect(delivery.by_property).toBeUndefined();
      });

      it('replaces earlier injected rows instead of accumulating them', async () => {
        const mediaBuyId = await seedBreakdownBuy({ supports_property_breakdown: true });
        await simulate(mediaBuyId, { property_delivery: PROPERTY_ROWS });
        await simulate(mediaBuyId, { property_delivery: [PROPERTY_ROWS[2]] });
        const delivery = await packageDelivery(mediaBuyId, { property: { limit: 5 } });
        expect(delivery.by_property).toHaveLength(1);
      });

      it('rejects malformed rows, delivery_date combinations, and multi-package buys without mutating state', async () => {
        const mediaBuyId = await seedBreakdownBuy({ supports_property_breakdown: true });
        const missingDomain = await simulate(mediaBuyId, {
          property_delivery: [{ identifier: { type: 'domain', value: 'acme-news.example' }, impressions: 1, spend: 1 }],
        });
        expect(missingDomain.success).toBe(false);
        expect(missingDomain.error).toBe('INVALID_PARAMS');

        const missingInstallmentRef = await simulate(mediaBuyId, {
          installment_property_delivery: [PROPERTY_ROWS[0]],
        });
        expect(missingInstallmentRef.success).toBe(false);
        expect(missingInstallmentRef.error).toBe('INVALID_PARAMS');

        const dated = await simulate(mediaBuyId, { delivery_date: '2026-02-05', property_delivery: PROPERTY_ROWS });
        expect(dated.success).toBe(false);
        expect(dated.error).toBe('INVALID_PARAMS');

        const multiMediaBuyId = await seedBreakdownBuy({ supports_property_breakdown: true }, 2);
        const multi = await simulate(multiMediaBuyId, { property_delivery: PROPERTY_ROWS });
        expect(multi.success).toBe(false);
        expect(multi.error).toBe('INVALID_PARAMS');

        const sessionKey = sessionKeyFromArgs({ account: ACCOUNT }, DEFAULT_CTX.mode, DEFAULT_CTX.userId, DEFAULT_CTX.moduleId);
        const session = await getSession(sessionKey);
        expect(session.complyExtensions.deliverySimulations.get(mediaBuyId)?.propertyDelivery).toBeUndefined();
        expect(session.complyExtensions.deliverySimulations.has(multiMediaBuyId)).toBe(false);
      });
    });

    it('filters dated delivery batches with start-inclusive, end-exclusive boundaries', async () => {
      const mediaBuyId = await createMediaBuy(server);
      const utcDate = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
      const excludedBefore = utcDate(4);
      const includedAtStart = utcDate(3);
      const excludedAtEnd = utcDate(2);

      for (const [deliveryDate, impressions] of [
        [excludedBefore, 100],
        [includedAtStart, 200],
        [excludedAtEnd, 400],
      ] as const) {
        const { result } = await simulateCallTool(server, 'comply_test_controller', {
          scenario: 'simulate_delivery',
          params: {
            media_buy_id: mediaBuyId,
            delivery_date: deliveryDate,
            impressions,
            clicks: impressions / 10,
            reported_spend: { amount: impressions / 2, currency: 'USD' },
          },
          account: ACCOUNT,
          brand: BRAND,
        });
        expect(result.success).toBe(true);
        expect((result as any).simulated.delivery_date).toBe(deliveryDate);
      }

      const { result: delivery } = await simulateCallTool(server, 'get_media_buy_delivery', {
        media_buy_id: mediaBuyId,
        start_date: includedAtStart,
        end_date: excludedAtEnd,
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(delivery.reporting_period).toEqual({
        start: `${includedAtStart}T00:00:00.000Z`,
        end: `${excludedAtEnd}T00:00:00.000Z`,
        timezone: 'UTC',
      });
      const totals = (delivery as any).media_buy_deliveries[0].totals;
      expect(totals.impressions).toBe(200);
      expect(totals.clicks).toBe(20);
      expect(totals.spend).toBe(100);

      const sessionKey = sessionKeyFromArgs({ account: ACCOUNT }, DEFAULT_CTX.mode, DEFAULT_CTX.userId, DEFAULT_CTX.moduleId);
      const session = await getSession(sessionKey);
      const cumulative = session.complyExtensions.deliverySimulations.get(mediaBuyId);
      expect(cumulative?.impressions).toBe(700);
      expect(cumulative?.datedSimulations).toHaveLength(3);

      const { result: emptyRange } = await simulateCallTool(server, 'get_media_buy_delivery', {
        media_buy_id: mediaBuyId,
        start_date: includedAtStart,
        end_date: includedAtStart,
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(emptyRange).toEqual(expect.objectContaining({
        code: 'VALIDATION_ERROR',
        field: 'start_date',
      }));
    });

    it('cuts dated delivery on the product reporting timezone and rejects mixed reporting timezones', async () => {
      const seed = async (scenario: string, params: Record<string, unknown>) => {
        const { result } = await simulateCallTool(server, 'comply_test_controller', {
          scenario, params, account: ACCOUNT, brand: BRAND,
        });
        expect(result.success).toBe(true);
      };
      const product = (productId: string, timezone: string) => ({
        product_id: productId,
        fixture: {
          delivery_type: 'non_guaranteed',
          channels: ['display'],
          reporting_capabilities: {
            available_reporting_frequencies: ['daily'],
            expected_delay_minutes: 60,
            timezone,
            supports_webhooks: false,
            available_metrics: ['impressions', 'clicks', 'spend'],
            date_range_support: 'date_range',
          },
        },
      });
      await seed('seed_product', product('tz_new_york_product', 'America/New_York'));
      await seed('seed_product', product('tz_london_product', 'Europe/London'));
      await seed('seed_product', product('tz_utc_alias_product', 'Etc/UTC'));
      await seed('seed_product', product('tz_invalid_product', 'Not/A_Zone'));
      await seed('seed_pricing_option', {
        product_id: 'tz_new_york_product',
        pricing_option_id: 'tz_new_york_cpm',
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 10 },
      });
      await seed('seed_pricing_option', {
        product_id: 'tz_london_product',
        pricing_option_id: 'tz_london_cpm',
        fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 10 },
      });
      for (const productId of ['tz_utc_alias_product', 'tz_invalid_product']) {
        await seed('seed_pricing_option', {
          product_id: productId,
          pricing_option_id: `${productId}_cpm`,
          fixture: { pricing_model: 'cpm', currency: 'USD', fixed_price: 10 },
        });
      }
      const buy = (mediaBuyId: string, packages: Array<[string, string, string]>) => ({
        media_buy_id: mediaBuyId,
        fixture: {
          status: 'active',
          currency: 'USD',
          start_time: '2026-01-01T00:00:00Z',
          end_time: '2099-12-31T00:00:00Z',
          packages: packages.map(([packageId, productId, pricingOptionId]) => ({
            package_id: packageId, product_id: productId, pricing_option_id: pricingOptionId, budget: 1000,
          })),
        },
      });
      await seed('seed_media_buy', buy('tz_new_york_buy', [['tz_ny_pkg', 'tz_new_york_product', 'tz_new_york_cpm']]));
      await seed('seed_media_buy', buy('tz_mixed_buy', [
        ['tz_mixed_ny_pkg', 'tz_new_york_product', 'tz_new_york_cpm'],
        ['tz_mixed_london_pkg', 'tz_london_product', 'tz_london_cpm'],
      ]));
      await seed('seed_media_buy', buy('tz_utc_alias_buy', [['tz_alias_pkg', 'tz_utc_alias_product', 'tz_utc_alias_product_cpm']]));
      await seed('seed_media_buy', buy('tz_invalid_buy', [['tz_invalid_pkg', 'tz_invalid_product', 'tz_invalid_product_cpm']]));

      for (const [deliveryDate, impressions] of [['2026-04-14', 100], ['2026-04-15', 200], ['2026-04-16', 400]] as const) {
        await seed('simulate_delivery', {
          media_buy_id: 'tz_new_york_buy',
          delivery_date: deliveryDate,
          impressions,
          reported_spend: { amount: impressions / 10, currency: 'USD' },
        });
      }

      const { result: delivery } = await simulateCallTool(server, 'get_media_buy_delivery', {
        media_buy_ids: ['tz_new_york_buy'],
        start_date: '2026-04-15',
        end_date: '2026-04-16',
        account: ACCOUNT,
        brand: BRAND,
      });
      // New York is UTC-4 in April: the reporting day starts at 04:00Z.
      expect((delivery as any).reporting_period).toEqual({
        start: '2026-04-15T04:00:00.000Z',
        end: '2026-04-16T04:00:00.000Z',
        timezone: 'America/New_York',
      });
      expect((delivery as any).media_buy_deliveries[0].totals.impressions).toBe(200);

      const { result: mixed } = await simulateCallTool(server, 'get_media_buy_delivery', {
        media_buy_ids: ['tz_mixed_buy'],
        start_date: '2026-04-15',
        end_date: '2026-04-16',
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(mixed).toEqual(expect.objectContaining({ code: 'VALIDATION_ERROR', field: 'start_date' }));

      const { result: lifetime } = await simulateCallTool(server, 'get_media_buy_delivery', {
        media_buy_ids: ['tz_mixed_buy'],
        account: ACCOUNT,
        brand: BRAND,
      });
      expect((lifetime as any).media_buy_deliveries[0].media_buy_id).toBe('tz_mixed_buy');
      expect((lifetime as any).reporting_period.timezone).toBeUndefined();

      // A lifetime read of a mixed-zone buy cannot slice on calendar
      // boundaries: daily/weekly/monthly/quarterly have no single anchor.
      for (const granularity of ['daily', 'weekly', 'monthly', 'quarterly']) {
        const { result: calendarGrain } = await simulateCallTool(server, 'get_media_buy_delivery', {
          media_buy_ids: ['tz_mixed_buy'],
          time_granularity: granularity,
          account: ACCOUNT,
          brand: BRAND,
        });
        expect(calendarGrain, granularity).toEqual(expect.objectContaining({
          code: 'VALIDATION_ERROR',
          field: 'time_granularity',
        }));
      }

      // hourly and post_campaign have no calendar boundaries, so a mixed-zone
      // lifetime read with either still returns delivery.
      for (const granularity of ['hourly', 'post_campaign']) {
        const { result: agnostic } = await simulateCallTool(server, 'get_media_buy_delivery', {
          media_buy_ids: ['tz_mixed_buy'],
          time_granularity: granularity,
          account: ACCOUNT,
          brand: BRAND,
        });
        expect((agnostic as any).code, granularity).toBeUndefined();
        expect((agnostic as any).media_buy_deliveries[0].media_buy_id, granularity).toBe('tz_mixed_buy');
      }

      // A single-zone buy accepts calendar-grain granularity on a lifetime read.
      const { result: singleZoneDaily } = await simulateCallTool(server, 'get_media_buy_delivery', {
        media_buy_ids: ['tz_new_york_buy'],
        time_granularity: 'daily',
        account: ACCOUNT,
        brand: BRAND,
      });
      expect((singleZoneDaily as any).code).toBeUndefined();
      expect((singleZoneDaily as any).media_buy_deliveries[0].media_buy_id).toBe('tz_new_york_buy');
      expect((singleZoneDaily as any).reporting_period.timezone).toBe('America/New_York');

      // Aliases canonicalize: Etc/UTC is reported as UTC.
      const { result: alias } = await simulateCallTool(server, 'get_media_buy_delivery', {
        media_buy_ids: ['tz_utc_alias_buy'],
        start_date: '2026-04-15',
        end_date: '2026-04-16',
        account: ACCOUNT,
        brand: BRAND,
      });
      expect((alias as any).reporting_period).toEqual({
        start: '2026-04-15T00:00:00.000Z',
        end: '2026-04-16T00:00:00.000Z',
        timezone: 'UTC',
      });

      // An unresolvable seeded timezone is a validation error, and the raw
      // fixture value is not echoed.
      const { result: invalid } = await simulateCallTool(server, 'get_media_buy_delivery', {
        media_buy_ids: ['tz_invalid_buy'],
        start_date: '2026-04-15',
        end_date: '2026-04-16',
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(invalid).toEqual(expect.objectContaining({ code: 'VALIDATION_ERROR', field: 'start_date' }));
      expect(JSON.stringify(invalid)).not.toContain('Not/A_Zone');
    });

    it('starts a reporting day at the DST transition when local midnight does not exist', () => {
      expect(reportingDayStart('2026-09-06', 'America/Santiago').toISOString()).toBe('2026-09-06T04:00:00.000Z');
      expect(reportingDayStart('2026-03-08', 'America/Havana').toISOString()).toBe('2026-03-08T05:00:00.000Z');
      expect(reportingDayStart('2026-11-01', 'America/New_York').toISOString()).toBe('2026-11-01T04:00:00.000Z');
      expect(Number.isNaN(reportingDayStart('2026-02-30', 'UTC').getTime())).toBe(true);
    });

    it('rejects an invalid delivery_date without creating delivery state', async () => {
      const mediaBuyId = await createMediaBuy(server);
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: {
          media_buy_id: mediaBuyId,
          delivery_date: '2026-02-30',
          impressions: 100,
        },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_PARAMS');
      expect(result.error_detail).toContain('delivery_date');

      const sessionKey = sessionKeyFromArgs({ account: ACCOUNT }, DEFAULT_CTX.mode, DEFAULT_CTX.userId, DEFAULT_CTX.moduleId);
      const session = await getSession(sessionKey);
      expect(session.complyExtensions.deliverySimulations.has(mediaBuyId)).toBe(false);
    });

    it('keeps legacy undated simulations visible in date-filtered delivery reads', async () => {
      const mediaBuyId = await createMediaBuy(server);
      const startDate = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
      const endDate = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: { media_buy_id: mediaBuyId, impressions: 333, clicks: 33 },
        account: ACCOUNT,
        brand: BRAND,
      });

      const { result: delivery } = await simulateCallTool(server, 'get_media_buy_delivery', {
        media_buy_id: mediaBuyId,
        start_date: startDate,
        end_date: endDate,
        account: ACCOUNT,
        brand: BRAND,
      });
      const totals = (delivery as any).media_buy_deliveries[0].totals;
      expect(totals.impressions).toBe(333);
      expect(totals.clicks).toBe(33);
    });

    it('reconciles vendor metrics by vendor, metric_id, and qualifier', async () => {
      const vendor = { domain: 'attentionvendor.example' };
      const sevenDayQualifier = { attribution_window: { interval: 7, unit: 'days' } };
      const thirtyDayQualifier = { attribution_window: { interval: 30, unit: 'days' } };

      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_product',
        params: {
          product_id: 'qualified-vendor-product',
          fixture: {
            delivery_type: 'non_guaranteed',
            channels: ['display'],
            reporting_capabilities: {
              available_metrics: ['impressions', 'spend'],
              vendor_metrics: [{ vendor, metric_id: 'attributed_attention' }],
            },
          },
        },
        account: ACCOUNT,
        brand: BRAND,
      });
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_pricing_option',
        params: {
          product_id: 'qualified-vendor-product',
          pricing_option_id: 'qualified-vendor-product-cpm',
          fixture: { pricing_model: 'cpm', currency: 'USD', floor_price: 5 },
        },
        account: ACCOUNT,
        brand: BRAND,
      });
      const { result: created } = await simulateCallTool(server, 'create_media_buy', {
        account: ACCOUNT,
        brand: BRAND,
        start_time: 'asap',
        end_time: '2099-07-01T00:00:00Z',
        packages: [{
          product_id: 'qualified-vendor-product',
          pricing_option_id: 'qualified-vendor-product-cpm',
          budget: 1000,
          bid_price: 5,
          committed_metrics: [
            { scope: 'vendor', vendor, metric_id: 'attributed_attention', qualifier: sevenDayQualifier },
            { scope: 'vendor', vendor, metric_id: 'attributed_attention', qualifier: thirtyDayQualifier },
          ],
        }],
      });
      const mediaBuyId = created.media_buy_id as string;
      expect(mediaBuyId).toBeTruthy();

      const thirtyDayDeferral = {
        vendor,
        metric_id: 'attributed_attention',
        qualifier: thirtyDayQualifier,
      };
      const { result: deferred } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: {
          media_buy_id: mediaBuyId,
          not_yet_measurable_vendor_metrics: [thirtyDayDeferral],
        },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(deferred.success).toBe(true);

      const readPackage = async () => {
        const { result } = await simulateCallTool(server, 'get_media_buy_delivery', {
          account: ACCOUNT,
          brand: BRAND,
          media_buy_ids: [mediaBuyId],
          end_date: '2099-01-01',
        });
        return (
          result.media_buy_deliveries as Array<{ by_package: Array<Record<string, unknown>> }>
        )[0]!.by_package[0]!;
      };

      const beforeValue = await readPackage();
      expect(beforeValue.missing_metrics).toEqual([{
        scope: 'vendor',
        vendor,
        metric_id: 'attributed_attention',
        qualifier: sevenDayQualifier,
      }]);

      const sevenDayValue = {
        vendor,
        metric_id: 'attributed_attention',
        qualifier: sevenDayQualifier,
        value: 8.4,
      };
      const { result: measured } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: {
          media_buy_id: mediaBuyId,
          vendor_metric_values: [sevenDayValue],
          not_yet_measurable_vendor_metrics: [thirtyDayDeferral],
        },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(measured.success).toBe(true);

      const afterValue = await readPackage();
      expect(afterValue.vendor_metric_values).toEqual([sevenDayValue]);
      expect(afterValue.missing_metrics).toEqual([]);
    });

    it('rejects malformed package-scoped vendor inputs without creating delivery state', async () => {
      const mediaBuyId = await createMediaBuy(server);
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: {
          media_buy_id: mediaBuyId,
          vendor_metric_values_by_package: {
            unknown_package: [{ vendor: { domain: 'attentionvendor.example' }, metric_id: 'attention_units', value: 4.2 }],
          },
        },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_PARAMS');

      const { result: missingValue } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: {
          media_buy_id: mediaBuyId,
          vendor_metric_values_by_package: {
            'pkg-0': [{ vendor: { domain: 'attentionvendor.example' }, metric_id: 'attention_units' }],
          },
        },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(missingValue.success).toBe(false);
      expect(missingValue.error).toBe('INVALID_PARAMS');

      const sessionKey = sessionKeyFromArgs({ account: ACCOUNT }, DEFAULT_CTX.mode, DEFAULT_CTX.userId, DEFAULT_CTX.moduleId);
      const session = await getSession(sessionKey);
      expect(session.complyExtensions.deliverySimulations.has(mediaBuyId)).toBe(false);
    });

    it('does not persist deferred metrics from a rejected simulation', async () => {
      const mediaBuyId = await createMediaBuyWithCreatives(server);
      const firstMetric = { vendor: { domain: 'attentionvendor.example' }, metric_id: 'attention_units' };
      const rejectedMetric = { vendor: { domain: 'attentionvendor.example' }, metric_id: 'post_flight_brand_lift' };
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: { media_buy_id: mediaBuyId, not_yet_measurable_vendor_metrics: [firstMetric] },
        account: ACCOUNT,
        brand: BRAND,
      });
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_media_buy_status',
        params: { media_buy_id: mediaBuyId, status: 'completed' },
        account: ACCOUNT,
        brand: BRAND,
      });
      const { result: rejected } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: { media_buy_id: mediaBuyId, not_yet_measurable_vendor_metrics: [rejectedMetric] },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(rejected.success).toBe(false);
      expect(rejected.error).toBe('INVALID_STATE');

      const sessionKey = sessionKeyFromArgs({ account: ACCOUNT }, DEFAULT_CTX.mode, DEFAULT_CTX.userId, DEFAULT_CTX.moduleId);
      const session = await getSession(sessionKey);
      expect(session.complyExtensions.deliverySimulations.get(mediaBuyId)?.deferredVendorMetrics).toEqual([firstMetric]);
    });

    it('injects reach_window and viewability metrics into delivery reporting', async () => {
      const mediaBuyId = await createMediaBuy(server);

      const viewability = {
        measurable_impressions: 7400,
        viewable_impressions: 5920,
        viewable_rate: 0.8,
        viewed_seconds: 4.3,
        viewed_seconds_percentiles: {
          p25: 1.2,
          p50: 2.8,
          p75: 5.1,
          p90: 8.4,
          p95: 11.7,
        },
        viewed_seconds_histogram: [
          { lower_bound_seconds: 0, upper_bound_seconds: 1, impressions: 1200 },
          { lower_bound_seconds: 1, upper_bound_seconds: 5, impressions: 4100 },
          { lower_bound_seconds: 5, impressions: 2100 },
        ],
        standard: 'mrc',
      };
      const reachWindow = {
        kind: 'rolling',
        period: { interval: 7, unit: 'days' },
      };

      const { result: simResult } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: {
          media_buy_id: mediaBuyId,
          impressions: 10000,
          reach: 4000,
          frequency: 2.5,
          reach_window: reachWindow,
          viewability,
        },
        account: ACCOUNT,
        brand: BRAND,
      });

      expect(simResult.success).toBe(true);
      expect((simResult as any).simulated.reach).toBe(4000);
      expect((simResult as any).simulated.frequency).toBe(2.5);
      expect((simResult as any).simulated.reach_window).toEqual(reachWindow);
      expect((simResult as any).simulated.viewability).toEqual(viewability);
      expect((simResult as any).cumulative.reach).toBe(4000);
      expect((simResult as any).cumulative.reach_window).toEqual(reachWindow);
      expect((simResult as any).cumulative.viewability).toEqual(viewability);

      const { result: delivery } = await simulateCallTool(server, 'get_media_buy_delivery', {
        media_buy_id: mediaBuyId,
        account: ACCOUNT,
        brand: BRAND,
      });
      const totals = (delivery as any).media_buy_deliveries[0].totals;
      expect(totals.reach).toBe(4000);
      expect(totals.frequency).toBe(2.5);
      expect(totals.reach_window).toEqual(reachWindow);
      expect(totals.viewability).toEqual(viewability);
    });

    it('rejects invalid viewed-seconds distributions before mutating delivery', async () => {
      const mediaBuyId = await createMediaBuy(server);
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: {
          media_buy_id: mediaBuyId,
          impressions: 100,
          viewability: {
            measurable_impressions: 100,
            viewed_seconds: 4.3,
            viewed_seconds_histogram: [
              { lower_bound_seconds: 0, upper_bound_seconds: 5, impressions: 50 },
              { lower_bound_seconds: 4, impressions: 50 },
            ],
          },
        },
        account: ACCOUNT,
        brand: BRAND,
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_PARAMS');
      const sessionKey = sessionKeyFromArgs({ account: ACCOUNT }, DEFAULT_CTX.mode, DEFAULT_CTX.userId, DEFAULT_CTX.moduleId);
      const session = await getSession(sessionKey);
      expect(session.complyExtensions.deliverySimulations.has(mediaBuyId)).toBe(false);
    });

    it.each([
      ['partial percentiles', {
        measurable_impressions: 100,
        viewed_seconds: 4.3,
        viewed_seconds_percentiles: { p25: 1 },
      }],
      ['empty histogram', {
        measurable_impressions: 100,
        viewed_seconds: 4.3,
        viewed_seconds_histogram: [],
      }],
      ['negative histogram count', {
        measurable_impressions: 100,
        viewed_seconds: 4.3,
        viewed_seconds_histogram: [{ lower_bound_seconds: 0, impressions: -1 }],
      }],
      ['fractional histogram count', {
        measurable_impressions: 0.5,
        viewed_seconds: 4.3,
        viewed_seconds_histogram: [{ lower_bound_seconds: 0, impressions: 0.5 }],
      }],
      ['missing viewed_seconds', {
        measurable_impressions: 100,
        viewed_seconds_histogram: [{ lower_bound_seconds: 0, impressions: 100 }],
      }],
    ])('rejects structurally invalid viewability: %s', async (_label, viewability) => {
      const mediaBuyId = await createMediaBuy(server);
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: { media_buy_id: mediaBuyId, viewability },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_PARAMS');
      const sessionKey = sessionKeyFromArgs(
        { account: ACCOUNT },
        DEFAULT_CTX.mode,
        DEFAULT_CTX.userId,
        DEFAULT_CTX.moduleId,
      );
      const session = await getSession(sessionKey);
      expect(session.complyExtensions.deliverySimulations.has(mediaBuyId)).toBe(false);
    });

    it('narrows metrics inside automatically emitted creative breakdowns', async () => {
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_product',
        params: {
          product_id: 'creative-breakdown-product',
          fixture: {
            delivery_type: 'non_guaranteed',
            channels: ['display'],
            reporting_capabilities: {
              available_metrics: ['impressions', 'spend', 'conversions'],
            },
          },
        },
        account: ACCOUNT,
        brand: BRAND,
      });
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_pricing_option',
        params: {
          product_id: 'creative-breakdown-product',
          pricing_option_id: 'creative-breakdown-product-cpm',
          fixture: { pricing_model: 'cpm', currency: 'USD', floor_price: 5 },
        },
        account: ACCOUNT,
        brand: BRAND,
      });
      const { result: created } = await simulateCallTool(server, 'create_media_buy', {
        account: ACCOUNT,
        brand: BRAND,
        start_time: 'asap',
        end_time: '2099-07-01T00:00:00Z',
        packages: [{
          product_id: 'creative-breakdown-product',
          pricing_option_id: 'creative-breakdown-product-cpm',
          budget: 1000,
          bid_price: 5,
        }],
      });
      const mediaBuyId = created.media_buy_id as string;
      const creativeId = await syncCreative(server);
      const { result: buys } = await simulateCallTool(server, 'get_media_buys', {
        account: ACCOUNT,
        brand: BRAND,
        status_filter: ['pending_creatives'],
      });
      const buy = (buys.media_buys as Array<{
        media_buy_id: string;
        packages: Array<{ package_id: string }>;
      }>).find(candidate => candidate.media_buy_id === mediaBuyId);
      const packageId = buy!.packages[0]!.package_id;
      await simulateCallTool(server, 'sync_creatives', {
        account: ACCOUNT,
        brand: BRAND,
        creatives: [{ creative_id: creativeId, name: 'Test Creative', format_kind: 'image', assets: {} }],
        assignments: [{ creative_id: creativeId, package_id: packageId, media_buy_id: mediaBuyId }],
      });

      const { result: simulated } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: { media_buy_id: mediaBuyId, impressions: 100, clicks: 12, conversions: 8 },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(simulated.success).toBe(true);

      const getCreativeRows = (result: Record<string, unknown>) => (
        result.media_buy_deliveries as Array<{
          by_package: Array<{ by_creative: Array<Record<string, unknown>> }>;
        }>
      )[0]!.by_package[0]!.by_creative;

      const { result: impressionsOnly } = await simulateCallTool(server, 'get_media_buy_delivery', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_ids: [mediaBuyId],
        end_date: '2099-01-01',
        requested_metrics: ['impressions'],
      });
      const impressionRows = getCreativeRows(impressionsOnly);
      expect(impressionRows).toHaveLength(1);
      expect(impressionRows[0]).toMatchObject({
        creative_id: expect.any(String),
        creative_name: 'Test Creative',
        impressions: 100,
        spend: 0,
      });
      expect(impressionRows[0]).not.toHaveProperty('conversions');

      const { result: conversionsOnly } = await simulateCallTool(server, 'get_media_buy_delivery', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_ids: [mediaBuyId],
        end_date: '2099-01-01',
        requested_metrics: ['conversions'],
      });
      const conversionRows = getCreativeRows(conversionsOnly);
      expect(conversionRows).toHaveLength(1);
      expect(conversionRows[0]).toMatchObject({
        creative_id: impressionRows[0]!.creative_id,
        impressions: 100,
        spend: 0,
        conversions: 8,
      });
    });

    it('narrows metrics inside nested window totals and package rows', () => {
      const narrowed = narrowDeliveryMetricObject({
        impressions: 100,
        spend: 5,
        clicks: 12,
        windows: [{
          start: '2026-08-01T00:00:00Z',
          end: '2026-08-08T00:00:00Z',
          totals: { impressions: 60, spend: 3, clicks: 7, conversions: 4 },
          by_package: [{ package_id: 'pkg-1', impressions: 60, spend: 3, clicks: 7, conversions: 4 }],
        }],
      }, new Set(['conversions']));

      expect(narrowed).toEqual({
        impressions: 100,
        spend: 5,
        windows: [{
          start: '2026-08-01T00:00:00Z',
          end: '2026-08-08T00:00:00Z',
          totals: { impressions: 60, spend: 3, conversions: 4 },
          by_package: [{ package_id: 'pkg-1', impressions: 60, spend: 3, conversions: 4 }],
        }],
      });
    });

    it('returns the full viewability carrier when a numeric leaf is requested', () => {
      const narrowed = narrowDeliveryMetricObject({
        impressions: 100,
        spend: 5,
        clicks: 12,
        viewability: {
          standard: 'iab',
          measurable_impressions: 90,
          viewable_impressions: 72,
          viewable_rate: 0.8,
          viewed_seconds: 3.5,
          viewed_seconds_percentiles: { p50: 3.2 },
        },
      }, new Set(['viewable_rate']));

      expect(narrowed).toEqual({
        impressions: 100,
        spend: 5,
        viewability: {
          standard: 'iab',
          measurable_impressions: 90,
          viewable_impressions: 72,
          viewable_rate: 0.8,
          viewed_seconds: 3.5,
        },
      });
    });

    it('reconciles committed viewed-seconds distributions at package grain', async () => {
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_product',
        params: {
          product_id: 'distribution-product',
          fixture: {
            delivery_type: 'non_guaranteed',
            channels: ['display'],
            reporting_capabilities: {
              available_metrics: [
                'impressions',
                'viewability',
                'viewed_seconds_percentiles',
                'viewed_seconds_histogram',
              ],
            },
          },
        },
        account: ACCOUNT,
        brand: BRAND,
      });
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'seed_pricing_option',
        params: {
          product_id: 'distribution-product',
          pricing_option_id: 'distribution-product-cpm',
          fixture: { pricing_model: 'cpm', currency: 'USD', floor_price: 5 },
        },
        account: ACCOUNT,
        brand: BRAND,
      });
      const { result: created } = await simulateCallTool(server, 'create_media_buy', {
        account: ACCOUNT,
        brand: BRAND,
        start_time: 'asap',
        end_time: '2099-07-01T00:00:00Z',
        packages: [{
          product_id: 'distribution-product',
          pricing_option_id: 'distribution-product-cpm',
          budget: 1000,
          bid_price: 5,
          committed_metrics: [
            {
              scope: 'standard',
              metric_id: 'viewed_seconds_percentiles',
              qualifier: { viewability_standard: 'mrc' },
            },
            {
              scope: 'standard',
              metric_id: 'viewed_seconds_histogram',
              qualifier: { viewability_standard: 'mrc' },
            },
          ],
        }],
      });
      const mediaBuyId = created.media_buy_id as string;
      expect(mediaBuyId).toBeTruthy();

      const viewability = {
        measurable_impressions: 100,
        viewed_seconds: 4.3,
        viewed_seconds_percentiles: { p25: 1, p50: 2, p75: 5, p90: 9, p95: 12 },
        viewed_seconds_histogram: [
          { lower_bound_seconds: 0, upper_bound_seconds: 1, impressions: 20 },
          { lower_bound_seconds: 1, upper_bound_seconds: 5, impressions: 55 },
          { lower_bound_seconds: 5, impressions: 25 },
        ],
        standard: 'mrc',
      };
      const { result: simulated } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: { media_buy_id: mediaBuyId, impressions: 100, viewability },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(simulated.success).toBe(true);

      const { result: delivery } = await simulateCallTool(server, 'get_media_buy_delivery', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_ids: [mediaBuyId],
        end_date: '2099-01-01',
      });
      const packageDelivery = (
        delivery.media_buy_deliveries as Array<{ by_package: Array<Record<string, unknown>> }>
      )[0]!.by_package[0]!;
      expect(packageDelivery.viewability).toEqual(viewability);
      expect(packageDelivery.missing_metrics).toEqual([]);

      const { result: histogramOnly } = await simulateCallTool(server, 'get_media_buy_delivery', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_ids: [mediaBuyId],
        end_date: '2099-01-01',
        requested_metrics: ['viewed_seconds_histogram'],
      });
      const histogramDelivery = (
        histogramOnly.media_buy_deliveries as Array<{
          totals: Record<string, unknown>;
          by_package: Array<Record<string, unknown>>;
        }>
      )[0]!;
      const expectedHistogramViewability = {
        standard: 'mrc',
        measurable_impressions: 100,
        viewed_seconds: 4.3,
        viewed_seconds_histogram: viewability.viewed_seconds_histogram,
      };
      expect(histogramDelivery.totals.viewability).toEqual(expectedHistogramViewability);
      expect(histogramDelivery.by_package[0]!.viewability).toEqual(expectedHistogramViewability);
      expect(histogramDelivery.totals).not.toHaveProperty('clicks');
      expect(histogramDelivery.by_package[0]).not.toHaveProperty('clicks');
      expect(histogramDelivery.by_package[0]!.missing_metrics).toEqual([]);

      const { result: numericViewabilityOnly } = await simulateCallTool(server, 'get_media_buy_delivery', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_ids: [mediaBuyId],
        end_date: '2099-01-01',
        requested_metrics: ['viewability'],
      });
      const numericViewability = (
        numericViewabilityOnly.media_buy_deliveries as Array<{
          by_package: Array<Record<string, unknown>>;
        }>
      )[0]!.by_package[0]!.viewability as Record<string, unknown>;
      expect(numericViewability).toEqual({
        standard: 'mrc',
        measurable_impressions: 100,
        viewed_seconds: 4.3,
      });
      expect(numericViewability).not.toHaveProperty('viewed_seconds_percentiles');
      expect(numericViewability).not.toHaveProperty('viewed_seconds_histogram');

      const { result: impressionsOnly } = await simulateCallTool(server, 'get_media_buy_delivery', {
        account: ACCOUNT,
        brand: BRAND,
        media_buy_ids: [mediaBuyId],
        end_date: '2099-01-01',
        requested_metrics: ['impressions'],
      });
      const impressionsDelivery = (
        impressionsOnly.media_buy_deliveries as Array<{
          totals: Record<string, unknown>;
          by_package: Array<Record<string, unknown>>;
        }>
      )[0]!;
      expect(impressionsDelivery.totals).toEqual({ impressions: 100, spend: 0 });
      expect(impressionsDelivery.by_package[0]).toMatchObject({
        impressions: 100,
        spend: 0,
        missing_metrics: [],
      });
      expect(impressionsDelivery.by_package[0]).not.toHaveProperty('viewability');
      expect(impressionsDelivery.by_package[0]).not.toHaveProperty('clicks');
    });

    it('returns NOT_FOUND for unknown media buy', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: { media_buy_id: 'mb-ghost', impressions: 100 },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('NOT_FOUND');
    });

    it('does not mutate a media buy through a mismatched sandbox account', async () => {
      const mediaBuyId = await createMediaBuy(server);
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: { media_buy_id: mediaBuyId, impressions: 100 },
        account: {
          brand: { domain: 'other-brand.example' },
          operator: 'other-operator.example',
          sandbox: true,
        },
        brand: { domain: 'other-brand.example' },
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('NOT_FOUND');
      const owner = await getSession(sessionKeyFromArgs({ account: ACCOUNT }, 'open'));
      expect(owner.complyExtensions.deliverySimulations.has(mediaBuyId)).toBe(false);
    });

    it('requires a full account match for non-static principals', async () => {
      const scopedServer = createTrainingAgentServer({ mode: 'open', principal: 'workos:org-one' });
      const mediaBuyId = await createMediaBuy(scopedServer);
      const { result } = await simulateCallTool(scopedServer, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: { media_buy_id: mediaBuyId, impressions: 100 },
        account: {
          brand: { domain: ACCOUNT.brand.domain },
          operator: 'different-operator.example',
          sandbox: true,
        },
        brand: BRAND,
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('NOT_FOUND');
    });

    it('rejects delivery simulation for terminal media buy', async () => {
      const mediaBuyId = await createMediaBuyWithCreatives(server);

      // Complete the media buy (terminal state)
      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_media_buy_status',
        params: { media_buy_id: mediaBuyId, status: 'completed' },
        account: ACCOUNT,
        brand: BRAND,
      });

      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_delivery',
        params: { media_buy_id: mediaBuyId, impressions: 1000 },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_STATE');
    });
  });

  describe('simulate_budget_spend', () => {
    it('simulates budget consumption', async () => {
      const mediaBuyId = await createMediaBuy(server);

      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_budget_spend',
        params: { media_buy_id: mediaBuyId, spend_percentage: 95 },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(true);
      expect((result as any).simulated.spend_percentage).toBe(95);
      expect((result as any).simulated.budget.amount).toBe(10000);
      expect((result as any).simulated.computed_spend.amount).toBe(9500);
    });

    it('replaces spend level (not additive)', async () => {
      const mediaBuyId = await createMediaBuy(server);

      await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_budget_spend',
        params: { media_buy_id: mediaBuyId, spend_percentage: 50 },
        account: ACCOUNT,
        brand: BRAND,
      });

      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_budget_spend',
        params: { media_buy_id: mediaBuyId, spend_percentage: 75 },
        account: ACCOUNT,
        brand: BRAND,
      });
      // Should be 75%, not 125%
      expect((result as any).simulated.spend_percentage).toBe(75);
      expect((result as any).simulated.computed_spend.amount).toBe(7500);
    });

    it('requires at least one of account_id or media_buy_id', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_budget_spend',
        params: { spend_percentage: 50 },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_PARAMS');
    });

    it('rejects spend_percentage outside 0-100', async () => {
      const mediaBuyId = await createMediaBuy(server);
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'simulate_budget_spend',
        params: { media_buy_id: mediaBuyId, spend_percentage: 150 },
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_PARAMS');
    });
  });

  describe('missing params', () => {
    it('returns INVALID_PARAMS when params is omitted for force scenarios', async () => {
      const { result } = await simulateCallTool(server, 'comply_test_controller', {
        scenario: 'force_creative_status',
        account: ACCOUNT,
        brand: BRAND,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('INVALID_PARAMS');
    });
  });
});
