import { afterAll, beforeAll, describe, it, vi } from 'vitest';

// Until 4.0.0-beta.2 is cut, package.json still reads 4.0.0-beta.1 while this
// tree's schemas already say `listed` (#9543). A caller on these schemas gets
// the names they define.
const schemas = await vi.hoisted(async () => {
  const { stampSchemaTree } = await import('../helpers/listing-names-schemas.js');
  const root = stampSchemaTree('4.0.0-beta.1', 'static/schemas/source');
  process.env.ADCP_SCHEMA_ROOT = root;
  process.env.ADCP_STORYBOARD_CANDIDATE_VERSION_MODE = '1';
  process.env.ADCP_TRAINING_CANDIDATE_VERSION = '4.0-beta.1';
  process.env.PUBLIC_TEST_AGENT_TOKEN = 'listing-names-source-token';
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

describe('a caller on the source schemas while they still read 4.0.0-beta.1', () => {
  let agent: ListingAgent;
  let unregister: () => void;

  beforeAll(async () => {
    unregister = registerSchemaTree('4.0.0-beta.1', schemas.root);
    agent = await startListingAgent('listing-names-source-token');
  }, 120_000);
  afterAll(async () => {
    await agent?.close();
    unregister?.();
  });

  it('sees only the listed names in capabilities',
    () => expectCapabilityNames(agent, '4.0-beta.1', LISTED_NAMES), 120_000);
  it('reads both listings with the listed names',
    () => expectListingReads(agent, '4.0-beta.1', LISTED_NAMES), 120_000);
  it('subscribes with the listed names',
    () => expectSubscriptionNames(agent, '4.0-beta.1', LISTED_NAMES), 120_000);
});
