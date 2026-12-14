import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // PDF.js 5 (via pdf-parse) can crash the Node process when imported in a
    // Windows worker thread. Run Windows tests in child processes; keep threads
    // elsewhere because forks have hung under non-TTY pre-commit hooks.
    pool: process.platform === 'win32' ? 'forks' : 'threads',
    // Cap individual test hangs at 10 s so a single stalled test doesn't
    // silently consume the entire 60 s precommit budget with no test name.
    testTimeout: 10000,
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.addie-repos/**',
      '**/*.test.cjs',
    ],
  },
});
