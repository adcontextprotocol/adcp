// Runs before every file of the `unit-shared` project (server/vitest.projects.ts),
// in the same worker process.
//
// The `unit-shared` project reuses workers (`isolate: false`), and a worker
// keeps every module it has evaluated. A file that calls `vi.resetModules()`
// and then imports a module under fixture state (a spied `process.cwd()`,
// stubbed env, a fake file system) builds a module the next file in the
// worker gets instead of the real one: the resolver
// hosted-compliance-superseded-prerelease.test.ts built from a fixture
// published-versions.json made hosted-compliance-3-0-27.test.ts resolve the
// 3.0 line to 3.0.1. Such a file must call `vi.resetModules()` again after
// its tests (FP-4 in scripts/vitest-leak-inventory.json):
//
//   afterAll(() => { vi.restoreAllMocks(); vi.resetModules(); });
//
// Fail a file whose last reset opens a graph its tests then use: a reset
// counts as closing when it runs after a test has finished and before the
// next one starts (the file's afterEach or afterAll hooks). Then reset the
// registry so later files import the real modules. Only `unit-shared` loads
// this file: in `unit-fresh` every file starts from a fresh module graph
// (tests/setup/fresh-module-graph.ts), so no file inherits another's.
import { afterAll, afterEach, beforeEach, vi } from 'vitest';

interface GuardState {
  /** The real `vi.resetModules`, kept once per worker. */
  reset: () => unknown;
  /** This file called `vi.resetModules()`. */
  resetCalled: boolean;
  /** Its last call ran between a finished test and the next one (or the file's end). */
  lastResetClosing: boolean;
  /** A test has finished and the next one hasn't started. */
  betweenTests: boolean;
}

const STATE = Symbol.for('adcp.tests.moduleGraphGuard');
const holder = globalThis as { [STATE]?: GuardState };
if (!holder[STATE]) {
  const state: GuardState = { reset: vi.resetModules.bind(vi), resetCalled: false, lastResetClosing: false, betweenTests: false };
  holder[STATE] = state;
  vi.resetModules = () => {
    state.resetCalled = true;
    state.lastResetClosing = state.betweenTests;
    state.reset();
    return vi;
  };
}
const state = holder[STATE]!;
state.resetCalled = false;
state.lastResetClosing = false;
state.betweenTests = false;

beforeEach(() => {
  state.betweenTests = false;
});
// Setup hooks are registered first, so with vitest's default `stack` hook
// order this afterEach runs after the file's own afterEach hooks (a reset
// there counts as closing only from the next test on) and this afterAll
// after the file's own afterAll hooks.
afterEach(() => {
  state.betweenTests = true;
});
afterAll(() => {
  if (!state.resetCalled || state.lastResetClosing) return;
  state.reset();
  throw new Error(
    'This file called vi.resetModules() and left the module graph its tests used cached for later files in '
    + 'this worker; call vi.resetModules() in afterAll, after vi.restoreAllMocks() '
    + '(FP-4, scripts/vitest-leak-inventory.json).',
  );
});
