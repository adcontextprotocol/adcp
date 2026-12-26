import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

// #9543: the `wholesale` mode and its feed fields are `listed`/`listing_*`
// from 4.0.0-beta.2. Handlers speak the 3.x names; every adapter spells them
// for the caller's release, and a webhook uses the names of the release that
// served its registration.

const wire = vi.hoisted(() => ({
  challenges: [] as string[][],
  webhooks: [] as Array<Record<string, any>>,
}));
vi.mock('../../src/training-agent/webhook-challenge.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/training-agent/webhook-challenge.js')>(),
  proveAccountWebhookControl: async (config: { url: string; eventTypes: string[] }) => {
    wire.challenges.push(config.eventTypes);
    return { ok: true, normalizedUrl: config.url };
  },
}));
vi.mock('../../src/training-agent/webhooks.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/training-agent/webhooks.js')>(),
  emitAccountNotificationWebhook: async (opts: { payload: Record<string, any> }) => {
    wire.webhooks.push(opts.payload);
    return { delivered: true, errors: [] };
  },
}));

import { handleSyncAccounts } from '../../src/training-agent/account-handlers.js';
import { deliverCardEvents } from '../../src/training-agent/collections/card-webhooks.js';
import { handleComplyTestController } from '../../src/training-agent/comply-test-controller.js';
import {
  handlerListingNames,
  listingName,
  listingNamesForRelease,
} from '../../src/training-agent/served-listing-names.js';
import { validateProductDiscoverySourceInput } from '../../src/training-agent/source-schema.js';
import { clearSessions, runWithSessionContext } from '../../src/training-agent/state.js';
import type { ToolArgs, TrainingContext } from '../../src/training-agent/types.js';
import {
  LISTED_NAMES,
  NEEDS_SDK_BETA_6,
  SDK_NAMES_EVERY_4X_LISTED,
  WHOLESALE_NAMES,
  type ListingNames,
} from '../helpers/listing-names-agent.js';

const THREE_X = [undefined, '3.0', '3.1', '3.2', '3.3', '3.3-rc.3'];
const LISTED = ['4.0-beta.2', '4.0-beta.3', '4.0-rc.0', '4.0', '4.1'];
/** Published with the old names. */
const WHOLESALE_4X = ['4.0-beta.0', '4.0-beta.1'];

const response = (names: ListingNames) => ({
  [names.version]: 'feed-1',
  incomplete: [{ scope: names.mode === 'listed' ? 'listing' : 'wholesale_feed' }],
  media_buy: { buying_modes: ['brief', names.mode, 'refine'] },
  signals: { discovery_modes: ['brief', names.mode] },
  [names.webhooks]: { event_types: ['product.created', names.bulkChange] },
  // The pricing sense and opaque caller data are never renamed.
  products: [{ description: 'wholesale', ext: { buying_mode: 'wholesale' } }],
  context: { buying_mode: 'wholesale', listing_version: 'mine' },
});

describe('names per release', () => {
  it('leaves a 3.x or unversioned payload as the handler wrote it', () => {
    for (const release of THREE_X) {
      const payload = response(WHOLESALE_NAMES);
      expect(listingNamesForRelease(payload, release), String(release)).toBe(payload);
      expect(listingName('wholesale', release)).toBe('wholesale');
      expect(listingName('if_wholesale_feed_version', release)).toBe('if_wholesale_feed_version');
    }
  });

  it('spells every listing name the 4.0 way from 4.0.0-beta.2', () => {
    for (const release of LISTED) {
      expect(listingNamesForRelease(response(WHOLESALE_NAMES), release), release).toEqual(response(LISTED_NAMES));
      expect(listingName('wholesale', release)).toBe('listed');
      expect(listingName('if_wholesale_feed_version', release)).toBe('if_listing_version');
    }
  });

  it.skipIf(SDK_NAMES_EVERY_4X_LISTED)(`keeps the 3.x names for 4.0.0-beta.0 and beta.1 (${NEEDS_SDK_BETA_6})`, () => {
    for (const release of WHOLESALE_4X) {
      const payload = response(WHOLESALE_NAMES);
      expect(listingNamesForRelease(payload, release), release).toBe(payload);
      expect(listingName('wholesale', release)).toBe('wholesale');
    }
  });

  it('gives handlers one vocabulary for a request in either', () => {
    const request = (names: ListingNames) => ({ buying_mode: names.mode, [names.ifVersion]: 'feed-1', context: { buying_mode: 'listed' } });
    expect(handlerListingNames(request(LISTED_NAMES))).toEqual(request(WHOLESALE_NAMES));
    const legacy = request(WHOLESALE_NAMES);
    expect(handlerListingNames(legacy)).toBe(legacy);
  });

  it('validates either vocabulary against the 4.0 source schema', () => {
    for (const buying_mode of ['wholesale', 'listed']) {
      expect(validateProductDiscoverySourceInput('get-products-request', { adcp_version: '3.3', buying_mode })).toBeUndefined();
    }
    expect(validateProductDiscoverySourceInput('get-products-request', { adcp_version: '3.3', buying_mode: 'bulk' })?.field).toBe('buying_mode');
  });
});

describe('listing webhooks', () => {
  beforeEach(() => {
    wire.challenges.length = 0;
    wire.webhooks.length = 0;
    clearSessions();
  });

  /** Subscribe at `release`, then have the seller emit a bulk change and a card event. */
  async function deliver(release: string) {
    const ctx: TrainingContext = { mode: 'open', principal: `listing-${randomUUID()}`, servedAdcpVersion: release };
    const account = { brand: { domain: 'acmeoutdoor.example' }, operator: 'pinnacle-agency.example', sandbox: true };
    return runWithSessionContext(async () => {
      const synced = await handleSyncAccounts(handlerListingNames({
        accounts: [{
          ...account,
          billing: 'operator',
          notification_configs: [{
            subscriber_id: 'listing-sync',
            url: 'https://example.com/webhooks/listing',
            event_types: [listingName('wholesale', release) === 'listed' ? 'listing.bulk_change' : 'wholesale_feed.bulk_change', 'collection_catalog.bulk_change'],
          }],
        }],
      }) as unknown as ToolArgs, ctx);
      expect(JSON.stringify(synced)).toContain('"active":true');
      const forced = await handleComplyTestController({
        account,
        scenario: 'force_wholesale_feed_webhook',
        params: { event_type: 'wholesale_feed.bulk_change' },
      } as unknown as ToolArgs, ctx);
      expect(forced, JSON.stringify(forced)).toMatchObject({ success: true, delivered: 1 });
      const cards = await deliverCardEvents(ctx.principal, [{
        type: 'collection_catalog.bulk_change', summary: 'Season refresh', affectedCount: 3, previousVersion: 'cc-1', version: 'cc-2',
      }]);
      expect(cards).toMatchObject({ delivered: 1, failures: [] });
      return { challenge: wire.challenges[0], bulk: wire.webhooks[0], card: wire.webhooks[1] };
    });
  }

  it('uses the 3.x names for a subscriber registered at 3.3', async () => {
    const { challenge, bulk, card } = await deliver('3.3');
    expect(challenge).toContain('wholesale_feed.bulk_change');
    expect(bulk).toMatchObject({
      notification_type: 'wholesale_feed.bulk_change',
      wholesale_feed_version: expect.any(String),
      event: { event_type: 'wholesale_feed.bulk_change', payload: { recommendation: 'wholesale_resync' } },
    });
    expect(card).toMatchObject({
      wholesale_feed_version: 'cc-2', previous_wholesale_feed_version: 'cc-1', event: { payload: { recommendation: 'wholesale_resync' } },
    });
    expect(JSON.stringify([challenge, bulk, card])).not.toMatch(WHOLESALE_NAMES.foreign);
  });

  it('uses the 4.0 names for a subscriber registered at 4.0-beta.2', async () => {
    const { challenge, bulk, card } = await deliver('4.0-beta.2');
    expect(challenge).toContain('listing.bulk_change');
    expect(bulk).toMatchObject({
      notification_type: 'listing.bulk_change',
      listing_version: expect.any(String),
      event: { event_type: 'listing.bulk_change', payload: { recommendation: 'listing_resync' } },
    });
    expect(card).toMatchObject({
      listing_version: 'cc-2', previous_listing_version: 'cc-1', event: { payload: { recommendation: 'listing_resync' } },
    });
    expect(JSON.stringify([challenge, bulk, card])).not.toMatch(LISTED_NAMES.foreign);
  });

  it.skipIf(SDK_NAMES_EVERY_4X_LISTED)(`uses the 3.x names for a subscriber registered at 4.0-beta.1 (${NEEDS_SDK_BETA_6})`, async () => {
    const { challenge, bulk, card } = await deliver('4.0-beta.1');
    expect(challenge).toContain('wholesale_feed.bulk_change');
    expect(JSON.stringify([challenge, bulk, card])).not.toMatch(WHOLESALE_NAMES.foreign);
  });
});
