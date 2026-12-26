import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The deployed agent: no candidate, so every caller is on 3.x and gets
// exactly the names it got before the 4.0 rename (#9543).
vi.hoisted(() => {
  delete process.env.ADCP_STORYBOARD_CANDIDATE_VERSION_MODE;
  delete process.env.ADCP_TRAINING_CANDIDATE_VERSION;
  delete process.env.ADCP_SCHEMA_ROOT;
  process.env.PUBLIC_TEST_AGENT_TOKEN = 'listing-names-3x-token';
});

import {
  expectCapabilityNames,
  expectListingReads,
  expectSubscriptionNames,
  startListingAgent,
  WHOLESALE_NAMES,
  type ListingAgent,
} from '../helpers/listing-names-agent.js';

describe('listing names on the deployed agent', () => {
  let agent: ListingAgent;

  beforeAll(async () => { agent = await startListingAgent('listing-names-3x-token'); }, 120_000);
  afterAll(async () => { await agent?.close(); });

  describe.each(['3.1', '3.2', '3.3'])('a %s caller', release => {
    it('sees only the wholesale names in capabilities',
      () => expectCapabilityNames(agent, release, WHOLESALE_NAMES), 120_000);
    it('reads both listings with the wholesale names',
      () => expectListingReads(agent, release, WHOLESALE_NAMES), 120_000);
    it('subscribes with the wholesale names',
      () => expectSubscriptionNames(agent, release, WHOLESALE_NAMES), 120_000);
  });

  it.each(['sales/mcp', 'signals/mcp', 'mcp'])('refuses a 4.0 prerelease pin on /%s', async route => {
    const refused = await agent.call(route, '4.0-beta.2', 'get_adcp_capabilities', {});
    expect((refused.adcp_error ?? refused.errors?.[0])?.code, JSON.stringify(refused).slice(0, 400)).toBe('VERSION_UNSUPPORTED');
  });
});
