import express from 'express';
import http from 'node:http';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { registerExternalSchemaRoot, unregisterExternalSchemaRoot } from '@adcp/sdk/testing';

/**
 * Shared checks for the 4.0 listing rename (#9543): one running training
 * agent, called at one release over its MCP routes.
 */

/**
 * 4.0.0-beta.0 and beta.1 were published with the `wholesale` names. @adcp/sdk
 * 18.0.0-beta.5 speaks the `listed` names to every 4.x peer. 18.0.0-beta.6
 * takes the names from the schemas in use (ADCP_SCHEMA_ROOT), and without a
 * schema root starts the `listed` names at 4.0.0-beta.2. The tests that expect
 * `wholesale` from a 4.x release run from beta.6 on.
 */
export const SDK_VERSION = (createRequire(import.meta.url)('@adcp/sdk/package.json') as { version: string }).version;
export const SDK_NAMES_EVERY_4X_LISTED = SDK_VERSION === '18.0.0-beta.5';
export const NEEDS_SDK_BETA_6 = 'needs @adcp/sdk 18.0.0-beta.6: beta.5 speaks the listed names to every 4.x release';

export interface ListingNames {
  mode: string;
  version: string;
  ifVersion: string;
  versioning: string;
  webhooks: string;
  bulkChange: string;
  /** No key or value of a response may match this: the other release's names. */
  foreign: RegExp;
}

export const WHOLESALE_NAMES: ListingNames = {
  mode: 'wholesale',
  version: 'wholesale_feed_version',
  ifVersion: 'if_wholesale_feed_version',
  versioning: 'wholesale_feed_versioning',
  webhooks: 'wholesale_feed_webhooks',
  bulkChange: 'wholesale_feed.bulk_change',
  foreign: /"(?:listed|listing|(?:if_|previous_)?listing_(?:version|versioning|webhooks)|listing\.bulk_change|listing_resync)"/,
};

export const LISTED_NAMES: ListingNames = {
  mode: 'listed',
  version: 'listing_version',
  ifVersion: 'if_listing_version',
  versioning: 'listing_versioning',
  webhooks: 'listing_webhooks',
  bulkChange: 'listing.bulk_change',
  foreign: /"(?:wholesale|wholesale_feed|(?:if_|previous_)?wholesale_feed_(?:version|versioning|webhooks)|wholesale_feed\.bulk_change|wholesale_resync)"/,
};

type Json = Record<string, any>;

export interface ListingAgent {
  call(route: string, adcpVersion: string | undefined, tool: string, args: Json): Promise<Json>;
  close(): Promise<void>;
}

export async function startListingAgent(token: string): Promise<ListingAgent> {
  const { createTrainingAgentRouter } = await import('../../src/training-agent/index.js');
  const { stopSessionCleanup } = await import('../../src/training-agent/state.js');
  const app = express();
  app.use(express.json({
    verify: (req, _res, body) => { (req as unknown as { rawBody: string }).rawBody = body.toString('utf8'); },
  }));
  app.use('/api/training-agent', createTrainingAgentRouter({ disableRateLimit: true }));
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server address');
  return {
    async call(route, adcpVersion, tool, args) {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/training-agent/${route}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: tool, arguments: { ...(adcpVersion && { adcp_version: adcpVersion }), ...args } },
        }),
      });
      const envelope = await response.json() as Json;
      const result = envelope.result?.structuredContent;
      expect(result, JSON.stringify(envelope).slice(0, 800)).toBeDefined();
      return result;
    },
    async close() {
      stopSessionCleanup();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

/** Register the tree `stampSchemaTree` built, and return how to unregister it. */
export function registerSchemaTree(bundle: string, root: string): () => void {
  registerExternalSchemaRoot(bundle, root);
  return () => unregisterExternalSchemaRoot(bundle);
}

/** Capabilities on every route that declares a listing use only `names`. */
export async function expectCapabilityNames(agent: ListingAgent, release: string, names: ListingNames): Promise<void> {
  const productEvents = ['product.created', 'product.updated', 'product.priced', 'product.removed'];
  const signalEvents = ['signal.created', 'signal.updated', 'signal.priced', 'signal.removed'];
  const cases: Array<[route: string, products: boolean, signals: boolean]> = [
    ['sales/mcp', true, false],
    ['signals/mcp', false, true],
    ['mcp', true, true],
  ];
  for (const [route, products, signals] of cases) {
    const capabilities = await agent.call(route, release, 'get_adcp_capabilities', {});
    expect(capabilities.adcp_version, route).toBe(release);
    expect(JSON.stringify(capabilities), route).not.toMatch(names.foreign);
    if (products) expect(capabilities.media_buy.buying_modes, route).toEqual(['brief', names.mode, 'refine']);
    if (signals) expect(capabilities.signals.discovery_modes, route).toEqual(['brief', names.mode]);
    expect(capabilities[names.versioning], route).toEqual({
      supported: true, pricing_version_separate: true, cache_scope_account: true,
    });
    expect(capabilities[names.webhooks], route).toMatchObject({ supported: true });
    expect(capabilities[names.webhooks].event_types, route).toEqual(expect.arrayContaining([
      ...(products ? productEvents : []), ...(signals ? signalEvents : []), names.bulkChange,
    ]));
  }
}

/** A listing read, its conditional read, and the misuse error, on both tasks. */
export async function expectListingReads(agent: ListingAgent, release: string, names: ListingNames): Promise<void> {
  const reads: Array<[route: string, tool: string, modeField: string, key: Json, brief: Json]> = [
    ['sales/mcp', 'get_products', 'buying_mode', {}, { brief: 'Spring launch' }],
    ['mcp', 'get_products', 'buying_mode', {}, { brief: 'Spring launch' }],
    ['signals/mcp', 'get_signals', 'discovery_mode', {}, { signal_spec: 'Outdoor enthusiasts' }],
    ['mcp', 'get_signals', 'discovery_mode', {}, { signal_spec: 'Outdoor enthusiasts' }],
  ];
  for (const [route, tool, modeField, , brief] of reads) {
    const at = `${release} ${tool} on /${route}`;
    const key = () => (tool === 'get_products' ? { idempotency_key: randomUUID() } : {});
    const first = await agent.call(route, release, tool, { ...key(), [modeField]: names.mode });
    expect(first[names.version], `${at}: ${JSON.stringify(first).slice(0, 400)}`).toEqual(expect.any(String));
    expect(JSON.stringify(first), at).not.toMatch(names.foreign);

    const unchanged = await agent.call(route, release, tool, {
      ...key(), [modeField]: names.mode, [names.ifVersion]: first[names.version],
    });
    expect(unchanged, at).toMatchObject({ unchanged: true, [names.version]: first[names.version] });
    expect(JSON.stringify(unchanged), at).not.toMatch(names.foreign);

    const misuse = await agent.call(route, release, tool, {
      ...key(), [modeField]: 'brief', ...brief, [names.ifVersion]: first[names.version],
    });
    const error = misuse.adcp_error ?? misuse.errors?.[0];
    expect(error, `${at}: ${JSON.stringify(misuse).slice(0, 400)}`).toMatchObject({
      code: 'INVALID_REQUEST',
      field: names.ifVersion,
      message: `${names.ifVersion} is only valid with ${modeField} "${names.mode}".`,
    });
  }
}

/** `sync_accounts` accepts and echoes the bulk-change event under `names`, and `list_accounts` reads it back. */
export async function expectSubscriptionNames(agent: ListingAgent, release: string, names: ListingNames): Promise<void> {
  for (const route of ['sales/mcp', 'mcp']) {
    const at = `${release} on /${route}`;
    const synced = await agent.call(route, release, 'sync_accounts', {
      idempotency_key: randomUUID(),
      accounts: [{
        brand: { domain: `listing-${randomUUID().slice(0, 8)}.example` },
        operator: 'pinnacle-agency.example',
        billing: 'operator',
        payment_terms: 'net_60',
        sandbox: true,
        notification_configs: [{
          subscriber_id: 'listing-sync',
          url: 'https://example.com/webhooks/adcp/listing',
          event_types: ['product.priced', names.bulkChange],
          active: false,
        }],
      }],
    });
    expect(synced.accounts?.[0]?.notification_configs?.[0]?.event_types, `${at}: ${JSON.stringify(synced).slice(0, 600)}`)
      .toEqual(['product.priced', names.bulkChange]);
    const listed = await agent.call(route, release, 'list_accounts', {});
    expect(JSON.stringify(listed), at).toContain(`"${names.bulkChange}"`);
    expect(JSON.stringify(listed), at).not.toMatch(names.foreign);
  }
}
