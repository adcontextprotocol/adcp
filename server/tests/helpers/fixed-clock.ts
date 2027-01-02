import { resolve } from 'node:path';

/**
 * The evaluator tests price Gemini 3.7 Flash, whose reviewed rate ended at
 * 2027-01-01T00:00Z and is never extended. They run at this instant, when every
 * rate they assert was in effect, so they do not depend on the day they run.
 */
export const EVAL_PRICING_TEST_NOW = new Date('2026-12-14T12:00:00.000Z');

/** Environment that starts a spawned Node process's clock at `now`. */
export function fixedClockEnv(now: Date): NodeJS.ProcessEnv {
  const preload = resolve(__dirname, 'fixed-clock.cjs');
  return {
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require "${preload}"`].filter(Boolean).join(' '),
    TEST_CLOCK_NOW: now.toISOString(),
  };
}
