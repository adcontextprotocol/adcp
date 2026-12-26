import { afterAll, beforeAll, describe, it, vi } from 'vitest';

// The first release with the `listed` names (#9543), with no schema root to
// read them from. Only a trusted storyboard candidate process serves a 4.x
// release today.
const schemas = await vi.hoisted(async () => {
  const { stampSchemaTree } = await import('../helpers/listing-names-schemas.js');
  const root = stampSchemaTree('4.0.0-beta.2', 'static/schemas/source');
  delete process.env.ADCP_SCHEMA_ROOT;
  process.env.ADCP_STORYBOARD_CANDIDATE_VERSION_MODE = '1';
  process.env.ADCP_TRAINING_CANDIDATE_VERSION = '4.0-beta.2';
  process.env.PUBLIC_TEST_AGENT_TOKEN = 'listing-names-beta2-token';
  return { root };
});

import {
  expectCapabilityNames,
  expectListingReads,
  expectSubscriptionNames,
  LISTED_NAMES,
  registerSchemaTree,
  startListingAgent,
  type ListingAgent,
} from '../helpers/listing-names-agent.js';

describe('a 4.0-beta.2 caller', () => {
  let agent: ListingAgent;
  let unregister: () => void;

  beforeAll(async () => {
    unregister = registerSchemaTree('4.0.0-beta.2', schemas.root);
    agent = await startListingAgent('listing-names-beta2-token');
  }, 120_000);
  afterAll(async () => {
    await agent?.close();
    unregister?.();
  });

  it('sees only the listed names in capabilities',
    () => expectCapabilityNames(agent, '4.0-beta.2', LISTED_NAMES), 120_000);
  it('reads both listings with the listed names',
    () => expectListingReads(agent, '4.0-beta.2', LISTED_NAMES), 120_000);
  it('subscribes with the listed names',
    () => expectSubscriptionNames(agent, '4.0-beta.2', LISTED_NAMES), 120_000);
});
