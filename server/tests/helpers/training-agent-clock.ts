/**
 * Import this first in a test file that books dated flights on the training
 * agent. The agent rejects a start_time in the past, so the file's clock starts
 * before every flight date it hardcodes.
 */
import { createRequire } from 'node:module';

const { startClockAt } = createRequire(import.meta.url)('./fixed-clock.cjs') as {
  startClockAt: (iso: string) => void;
};

startClockAt('2026-12-14T12:00:00.000Z');
