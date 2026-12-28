import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleGetAdcpCapabilities } from '../../src/training-agent/task-handlers.js';
import { clearSessions } from '../../src/training-agent/state.js';
import type { TrainingContext } from '../../src/training-agent/types.js';
import { legacyHmacFallbackForServedRelease } from '../../src/training-agent/webhook-signing-capability.js';

// #9463: 4.0 removes webhook_signing.legacy_hmac_fallback with the legacy
// webhook authentication block (#8662). A 3.x caller, or one with no served
// version, is still told the agent falls back to HMAC; a 4.x caller gets
// false, because the released 4.0.0-beta.0 and 4.0.0-beta.1 schemas still
// require the flag.
describe('webhook_signing.legacy_hmac_fallback at the served release', () => {
  beforeEach(() => clearSessions());
  afterEach(() => clearSessions());

  it('keeps the fallback for 3.x and no served version, and drops it from 4.0', () => {
    expect(legacyHmacFallbackForServedRelease('3.2')).toBe(true);
    expect(legacyHmacFallbackForServedRelease('3.3')).toBe(true);
    expect(legacyHmacFallbackForServedRelease(undefined)).toBe(true);
    expect(legacyHmacFallbackForServedRelease('4.0')).toBe(false);
    expect(legacyHmacFallbackForServedRelease('4.0-beta.1')).toBe(false);
  });

  it('advertises it on get_adcp_capabilities by served release', async () => {
    const base: TrainingContext = { mode: 'open', authenticatedAgentUrl: 'https://buyer.example' };
    for (const [servedAdcpVersion, expected] of [
      ['3.2', true],
      ['3.3', true],
      [undefined, true],
      ['4.0', false],
      ['4.0-beta.1', false],
    ] as const) {
      const result = await handleGetAdcpCapabilities({}, { ...base, servedAdcpVersion });
      expect(result.webhook_signing, String(servedAdcpVersion)).toMatchObject({
        supported: true,
        legacy_hmac_fallback: expected,
      });
    }
  });
});
