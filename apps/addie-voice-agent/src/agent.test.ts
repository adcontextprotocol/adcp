import { describe, expect, it, vi } from 'vitest';
import { capTavusConversation } from './agent.js';

describe('capTavusConversation', () => {
  it('adds max_call_duration to the Tavus conversation the avatar creates', async () => {
    const createConversation = vi.fn(async () => 'c_123');
    const avatar = { api: { createConversation } };
    const logger = { warn: vi.fn() };
    capTavusConversation(avatar as never, 900, logger as never);

    await (avatar.api.createConversation as (o: unknown) => Promise<string>)({
      properties: { livekit_ws_url: 'wss://x', livekit_room_token: 't' },
    });
    expect(createConversation).toHaveBeenCalledWith({
      properties: { livekit_ws_url: 'wss://x', livekit_room_token: 't', max_call_duration: 900 },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('warns instead of failing when the plugin internals change', () => {
    const logger = { warn: vi.fn() };
    capTavusConversation({} as never, 900, logger as never);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});
