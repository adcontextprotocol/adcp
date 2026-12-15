import { describe, expect, it } from 'vitest';
import {
  LUNA_ROUTER_PRIMARY_DEADLINE_MS,
  LUNA_VOICE_ROUTER_PRIMARY_DEADLINE_MS,
  VOICE_ROUTER_DEADLINE_ENV,
  createProductionRouter,
  resolveVoiceRouterDeadlineMs,
} from '../../../src/addie/router-runtime.js';

describe('production router runtime', () => {
  it('selects Luna when the OpenAI key is configured', () => {
    const runtime = createProductionRouter(' openai-key ');

    expect(runtime.primaryProvider).toBe('openai');
    expect(runtime.primaryDeadlineMs).toBe(LUNA_ROUTER_PRIMARY_DEADLINE_MS);
    expect(runtime.router).toBeDefined();
    expect(LUNA_ROUTER_PRIMARY_DEADLINE_MS).toBe(15_000);
  });

  it('supports the bounded voice-routing deadline', () => {
    const runtime = createProductionRouter(
      'openai-key',
      undefined,
      LUNA_VOICE_ROUTER_PRIMARY_DEADLINE_MS,
    );

    expect(runtime.primaryDeadlineMs).toBe(1_000);
    expect(runtime.primaryDeadlineMs).toBeLessThan(LUNA_ROUTER_PRIMARY_DEADLINE_MS);
  });

  it.each([undefined, '', '   '])('fails startup when the OpenAI key is absent (%j)', (apiKey) => {
    expect(() => createProductionRouter(apiKey))
      .toThrow('OPENAI_API_KEY is required for the production Addie router');
  });
});

describe('voice router deadline override', () => {
  it('defaults to one second', () => {
    expect(resolveVoiceRouterDeadlineMs({})).toBe(1_000);
    expect(resolveVoiceRouterDeadlineMs({ [VOICE_ROUTER_DEADLINE_ENV]: '  ' })).toBe(1_000);
  });

  it.each([['100', 100], ['750', 750], [' 2000 ', 2_000], ['15000', 15_000]] as const)(
    'accepts %j',
    (raw, expected) => {
      expect(resolveVoiceRouterDeadlineMs({ [VOICE_ROUTER_DEADLINE_ENV]: raw })).toBe(expected);
    },
  );

  it.each(['0', '99', '15001', '1.5', '-500', 'fast', '1e3'])(
    'keeps the default for an invalid value %j rather than failing voice',
    (raw) => {
      expect(resolveVoiceRouterDeadlineMs({ [VOICE_ROUTER_DEADLINE_ENV]: raw })).toBe(1_000);
    },
  );
});
