import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LOGO_RENDER_CONCURRENCY } from '../../src/services/logo-rendition.js';

// Follow-up 2 of #8919. sharp renders run on the libuv thread pool, shared
// with fs, dns.lookup and crypto. The render limit is only safe against a pool
// that was sized for it, so the deployed pool size must stay in step.
const flyToml = readFileSync(new URL('../../../fly.toml', import.meta.url), 'utf8');

/** Reads `[env]` only: a key of the same name elsewhere does not count. */
function envValue(name: string): string | undefined {
  const env = /^\[env\]\n([\s\S]*?)(?=^\[)/m.exec(flyToml)?.[1] ?? '';
  return new RegExp(`^\\s*${name}\\s*=\\s*"([^"]*)"`, 'm').exec(env)?.[1];
}

describe('fly.toml thread pool', () => {
  it('sets UV_THREADPOOL_SIZE explicitly, so the Node default of 4 is not relied on', () => {
    const value = envValue('UV_THREADPOOL_SIZE');
    expect(value, 'UV_THREADPOOL_SIZE must be set in [env]').toBeDefined();
    expect(Number.isInteger(Number(value))).toBe(true);
  });

  it('leaves the pool at least four times the render limit, so renders never take most of it', () => {
    const size = Number(envValue('UV_THREADPOOL_SIZE'));
    expect(size).toBeGreaterThanOrEqual(LOGO_RENDER_CONCURRENCY * 4);
  });

  it('stays within the thread pool maximum libuv allows', () => {
    expect(Number(envValue('UV_THREADPOOL_SIZE'))).toBeLessThanOrEqual(1024);
  });
});
