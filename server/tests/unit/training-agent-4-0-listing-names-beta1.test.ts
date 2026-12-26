import { afterAll, beforeAll, describe, it, vi } from 'vitest';

// The published 4.0.0-beta.1 bundle predates the rename (#9543), so a caller
// on it keeps the `wholesale` names.
const schemas = await vi.hoisted(async () => {
  const { stampSchemaTree } = await import('../helpers/listing-names-schemas.js');
  const root = stampSchemaTree('4.0.0-beta.1', 'dist/schemas/4.0.0-beta.1');
  process.env.ADCP_SCHEMA_ROOT = root;
  process.env.ADCP_STORYBOARD_CANDIDATE_VERSION_MODE = '1';
  process.env.ADCP_TRAINING_CANDIDATE_VERSION = '4.0-beta.1';
  process.env.PUBLIC_TEST_AGENT_TOKEN = 'listing-names-beta1-token';
  return { root };
});

import {
  expectCapabilityNames,
  expectListingReads,
  expectSubscriptionNames,
  WHOLESALE_NAMES,
  NEEDS_SDK_BETA_6,
  SDK_NAMES_EVERY_4X_LISTED,
  registerSchemaTree,
  startListingAgent,
  type ListingAgent,
} from '../helpers/listing-names-agent.js';

describe.skipIf(SDK_NAMES_EVERY_4X_LISTED)(`a caller on the published 4.0.0-beta.1 bundle (${NEEDS_SDK_BETA_6})`, () => {
  let agent: ListingAgent;
  let unregister: () => void;

  beforeAll(async () => {
    unregister = registerSchemaTree('4.0.0-beta.1', schemas.root);
    agent = await startListingAgent('listing-names-beta1-token');
  }, 120_000);
  afterAll(async () => {
    await agent?.close();
    unregister?.();
  });

  it('sees only the wholesale names in capabilities',
    () => expectCapabilityNames(agent, '4.0-beta.1', WHOLESALE_NAMES), 120_000);
  it('reads both listings with the wholesale names',
    () => expectListingReads(agent, '4.0-beta.1', WHOLESALE_NAMES), 120_000);
  it('subscribes with the wholesale names',
    () => expectSubscriptionNames(agent, '4.0-beta.1', WHOLESALE_NAMES), 120_000);
});
