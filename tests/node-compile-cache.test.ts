// The shared Node compile cache, one rule for both entry points:
//   - .husky/pre-push exports NODE_COMPILE_CACHE for everything it starts;
//   - server/vitest.config.ts puts it in test.env, which vitest merges into
//     every fork's environment at spawn, so server-suite workers compile the
//     modules Node loads natively (externalized node_modules, the SDK among
//     them) once across workers and runs. Inlined repository source goes
//     through vitest's module runner and is not covered.
// Both resolve <root>/node_modules/.cache/node-compile-cache when the variable
// is unset; a preset path wins and '' passes through (Node treats '' as off),
// the validator cache's rule. NODE_DISABLE_COMPILE_CACHE is Node's own off
// switch, and the config adds nothing when it is set.
// Each case runs the real line in sh, or loads the real config in this worker
// (tests/helpers/vitest-config-env.ts), and asserts what the process sees;
// nothing here asserts on time. The work guard: loading a config starts no
// process.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import gitObjectFixture from './helpers/git-object-fixture.cjs';
import * as vitestConfigEnv from './helpers/vitest-config-env.ts';

// Before any import, so a launcher a module destructures is counted too.
const spawns = await vi.hoisted(async () => {
  const { createRequire } = await import('node:module');
  return createRequire(import.meta.url)('./helpers/spawn-counter.cjs').install() as { count: number; commands: string[] };
});

const { fixtureEnv } = gitObjectFixture;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOOKS = ['pre-push'];
const DEFAULT_CACHE = join('node_modules', '.cache', 'node-compile-cache');

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A throwaway git repository root, as a real path. */
function fixtureRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'node-compile-cache-')));
  roots.push(root);
  execFileSync('git', ['init', '-q'], { cwd: root, env: fixtureEnv({ identity: false }) });
  return root;
}

/** Child env without compile-cache settings or inherited test-runner state. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(NODE_COMPILE_CACHE|NODE_DISABLE_COMPILE_CACHE|NODE_OPTIONS|VITEST.*|TEST|NODE_ENV|npm_.*)$/i.test(key)) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

describe.skipIf(process.platform === 'win32').each(HOOKS)('.husky/%s: NODE_COMPILE_CACHE (POSIX: runs the hook line under /bin/sh)', (hook) => {
  function exportLine(): string {
    const lines = readFileSync(join(REPO_ROOT, '.husky', hook), 'utf8').split('\n').filter((line) => /^\s*export NODE_COMPILE_CACHE=/.test(line));
    expect(lines, `one \`export NODE_COMPILE_CACHE=\` line in .husky/${hook}`).toHaveLength(1);
    return lines[0];
  }

  /** Runs the hook's export line in sh, as git runs the hook from the repository root. */
  function exported(root: string, env: NodeJS.ProcessEnv): string {
    const result = spawnSync('/bin/sh', ['-c', `${exportLine()}\nprintf '%s' "$NODE_COMPILE_CACHE"`], {
      cwd: root, env: { ...env, PWD: root }, encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  }

  it('exports <root>/node_modules/.cache/node-compile-cache when NODE_COMPILE_CACHE is unset', () => {
    const root = fixtureRepo();
    expect(exported(root, cleanEnv())).toBe(join(root, DEFAULT_CACHE));
  });

  it('keeps a preset NODE_COMPILE_CACHE', () => {
    const root = fixtureRepo();
    const preset = join(root, 'preset-compile-cache');
    expect(exported(root, cleanEnv({ NODE_COMPILE_CACHE: preset }))).toBe(preset);
  });

  it("keeps NODE_COMPILE_CACHE='' (cache off)", () => {
    const root = fixtureRepo();
    expect(exported(root, cleanEnv({ NODE_COMPILE_CACHE: '' }))).toBe('');
  });
});

describe('server/vitest.config.ts: NODE_COMPILE_CACHE', () => {
  const CONFIG = 'server/vitest.config.ts';
  async function resolvedTestEnv(env: NodeJS.ProcessEnv): Promise<Record<string, string>> {
    const cwd = fixtureRepo();
    const before = spawns.count;
    const resolved = await vitestConfigEnv.resolvedTestEnv(CONFIG, env, cwd);
    expect(spawns.commands.slice(before), `loading ${CONFIG} starts no process`).toEqual([]);
    return resolved;
  }

  it('defaults to <root>/node_modules/.cache/node-compile-cache, the path .husky/pre-push exports', async () => {
    expect(await resolvedTestEnv(cleanEnv())).toMatchObject({ NODE_COMPILE_CACHE: join(REPO_ROOT, DEFAULT_CACHE) });
  });

  it.each([
    ["''", { NODE_COMPILE_CACHE: '' }],
    ['a custom absolute path', { NODE_COMPILE_CACHE: join(tmpdir(), 'custom-node-compile-cache') }],
    ['NODE_DISABLE_COMPILE_CACHE=1', { NODE_DISABLE_COMPILE_CACHE: '1' }],
  ])('adds no override when the shell sets %s', async (_label, extra) => {
    expect(await resolvedTestEnv(cleanEnv(extra))).not.toHaveProperty('NODE_COMPILE_CACHE');
  });
});
