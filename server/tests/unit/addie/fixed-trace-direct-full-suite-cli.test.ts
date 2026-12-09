import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

const root = process.cwd();
const tsx = realpathSync(resolve(root, 'node_modules/.bin/tsx'));

describe('fixed-trace direct full-suite CLI', () => {
  it('binds real provider calls to the explicit full-suite receipt policy', () => {
    const source = readFileSync(resolve(root, 'server/tests/manual/fixed-trace-direct-full-suite-eval.ts'), 'utf8');
    expect(source).toContain('fixedTraceDirectFullSuiteResponsePricingPolicy(provider.id, model, pricing)');
    expect(source).not.toContain('fixedTraceResponsePricingPolicy(provider.id, model, pricing)');
  });

  it('builds judges only from the judge model table and the Google judge only in its eval-judge scope', () => {
    const source = readFileSync(resolve(root, 'server/tests/manual/fixed-trace-direct-full-suite-eval.ts'), 'utf8');
    expect(source).toContain('GoogleGenerateContentProvider.forEvalJudge(process.env.GEMINI_API_KEY)');
    expect(source).toContain('judgeModule.FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_MODELS[id]');
    expect(source).not.toContain("'gemini-3.7-flash'");
    expect(source).not.toContain('new GoogleGenerateContentProvider(');
  });

  it.each([
    'generation:anthropic:claude-opus-5:provider_default',
    'generation:openai:gpt-5.6-luna:provider_default',
    'generation:openai:gpt-5.6-terra:provider_default',
    'generation:openai:gpt-5.6-sol:provider_default',
    'generation:google:gemini-3.8-flash:provider_default',
    'generation:google:gemini-3.8-flash:low',
    'generation:google:gemini-4-hydrogen:low',
    'generation:anthropic:claude-sonnet-5-5:medium',
  ])('keeps validate-only provider-free and stdout to one exact JSON line for %s', (cell) => {
    const result = spawnSync(process.execPath, [
      tsx, 'server/tests/manual/fixed-trace-direct-full-suite-eval.ts', '--validate-only',
      `--cell=${cell}`, '--soft-max-usd=2000',
      '--output=/tmp/addie-full-suite.json', '--selector=/tmp/addie-full-suite.used',
    ], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test' } });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    const lines = result.stdout.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      validateOnly: true, providerCalls: 0, outputWritten: false, selectorConsumed: false,
      plan: { mode: 'direct_full_suite_model_comparison_v1', cell, traceCount: 32, requiredJudgeProviders: expect.any(Array), wholeCellCostCeiling: { totalUsd: expect.any(Number) } },
    });
  }, 20_000);

  it.each([
    ['generation:google:gemini-3.8-flash:low', 0.199983],
    ['generation:google:gemini-4-hydrogen:low', 0.399966],
  ])('prints the ci-exception per-call plan for %s without the approval or a provider', (cell, perCall) => {
    const result = spawnSync(process.execPath, [
      tsx, 'server/tests/manual/fixed-trace-direct-full-suite-eval.ts', '--validate-only',
      `--cell=${cell}`, '--soft-max-usd=31', '--hard-stop-usd=25',
      '--output=/tmp/addie-full-suite.json', '--selector=/tmp/addie-full-suite.used',
    ], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test' } });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toMatchObject({
      validateOnly: true, providerCalls: 0,
      plan: { cell, ciGoogleException: {
        exceptionId: 'brian-2026-12-09-hydrogen-ab', reservation: 'per_call_provider_hard_stop', hardStopUsd: 25,
        maxProviderSpendUsd: 50, candidatePerCallReservationUsd: perCall, judgeReservationUsd: 5.5121152, requiredSoftMaxUsd: 30.5121152,
      } },
    });
  }, 20_000);

  it.each([
    ['generation:anthropic:claude-sonnet-5-5:medium', 'anthropic', 1.2148624, 2.144672, 27.144672],
    ['generation:google:gemini-4-hydrogen:low', 'google', 0.399966, 5.5121152, 30.5121152],
  ])('prints the Sonnet 5.5 vs Hydrogen per-call plan for %s without the approval or a provider', (cell, provider, perCall, judges, softMax) => {
    const result = spawnSync(process.execPath, [
      tsx, 'server/tests/manual/fixed-trace-direct-full-suite-eval.ts', '--validate-only',
      `--cell=${cell}`, '--soft-max-usd=31', '--hard-stop-usd=25', '--ci-exception=brian-2026-12-09-sonnet-5-5-hydrogen',
      '--output=/tmp/addie-full-suite.json', '--selector=/tmp/addie-full-suite.used',
    ], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test' } });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toMatchObject({
      validateOnly: true, providerCalls: 0,
      plan: { cell, ciGoogleException: {
        exceptionId: 'brian-2026-12-09-sonnet-5-5-hydrogen', provider, reservation: 'per_call_provider_hard_stop', hardStopUsd: 25,
        maxProviderSpendUsd: 25, candidatePerCallReservationUsd: perCall, judgeReservationUsd: judges, requiredSoftMaxUsd: softMax,
      } },
    });
  }, 20_000);

  it.each([
    [['--cell=generation:anthropic:claude-sonnet-5-5:medium', '--soft-max-usd=31', '--hard-stop-usd=25', '--ci-exception=brian-2026-12-09-hydrogen-ab'], 'every other cell stays sealed'],
    [['--cell=generation:google:gemini-3.8-flash:low', '--soft-max-usd=31', '--hard-stop-usd=25', '--ci-exception=brian-2026-12-09-sonnet-5-5-hydrogen'], 'every other cell stays sealed'],
    [['--cell=generation:anthropic:claude-sonnet-5-5:medium', '--soft-max-usd=31', '--hard-stop-usd=25', '--ci-exception=someone-else'], 'Unknown direct full-suite CI exception'],
    [['--cell=generation:anthropic:claude-sonnet-5-5:medium', '--soft-max-usd=31', '--ci-exception=brian-2026-12-09-sonnet-5-5-hydrogen'], 'needs --hard-stop-usd'],
    [['--cell=generation:anthropic:claude-sonnet-5-5:medium', '--soft-max-usd=27', '--hard-stop-usd=25', '--ci-exception=brian-2026-12-09-sonnet-5-5-hydrogen'], 'judge ceiling'],
    [['--cell=generation:google:gemini-3.8-flash:provider_default', '--soft-max-usd=31', '--hard-stop-usd=25'], 'every other cell stays sealed'],
    [['--cell=generation:google:gemini-3.7-flash:low', '--soft-max-usd=31', '--hard-stop-usd=25'], 'every other cell stays sealed'],
    [['--cell=generation:anthropic:claude-haiku-4-5:provider_default', '--soft-max-usd=31', '--hard-stop-usd=25'], 'every other cell stays sealed'],
    [['--cell=generation:anthropic:claude-sonnet-5-5:medium', '--soft-max-usd=31', '--hard-stop-usd=25'], 'every other cell stays sealed'],
    [['--cell=generation:google:gemini-4-hydrogen:low', '--soft-max-usd=60', '--hard-stop-usd=26'], 'no greater than 25'],
    [['--cell=generation:google:gemini-4-hydrogen:low', '--soft-max-usd=30', '--hard-stop-usd=25'], 'judge ceiling'],
  ])('refuses an out-of-scope Hydrogen A/B exception plan %#', (options, message) => {
    const result = spawnSync(process.execPath, [
      tsx, 'server/tests/manual/fixed-trace-direct-full-suite-eval.ts', '--validate-only', ...options,
      '--output=/tmp/addie-full-suite.json', '--selector=/tmp/addie-full-suite.used',
    ], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test' } });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(message);
  }, 20_000);

  it.each([
    ['generation:google:gemini-4-hydrogen:low', ['--hard-stop-usd=25'], 'runs only in the manually dispatched'],
    ['generation:anthropic:claude-sonnet-5-5:medium', ['--hard-stop-usd=25', '--ci-exception=brian-2026-12-09-sonnet-5-5-hydrogen'], 'runs only in the manually dispatched'],
    ['generation:google:gemini-4-hydrogen:low', [], 'whole-cell ceiling'],
  ])('keeps execute sealed outside the approved workflow and consumes nothing (%s %#)', (cell, extra, message) => {
    const suffix = `${process.pid}-${Date.now()}`;
    const output = `/tmp/addie-full-suite-${suffix}.json`;
    const selector = `/tmp/addie-full-suite-${suffix}.used`;
    const result = spawnSync(process.execPath, [
      tsx, 'server/tests/manual/fixed-trace-direct-full-suite-eval.ts', '--execute',
      `--cell=${cell}`, '--soft-max-usd=31', ...extra, `--output=${output}`, `--selector=${selector}`,
    ], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', ADDIE_EVAL_GOOGLE_EXCEPTION: 'brian-2026-12-09-hydrogen-ab' } });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(message);
    expect(() => realpathSync(output)).toThrow();
    expect(() => realpathSync(selector)).toThrow();
  }, 20_000);

  it('resolves source identity through git rather than reading .git/HEAD, so a linked worktree works', () => {
    const source = readFileSync(resolve(root, 'server/tests/manual/fixed-trace-direct-full-suite-eval.ts'), 'utf8');
    expect(source).not.toContain("readFileSync('.git/HEAD'");
    expect(source).toContain('fixedTraceDirectFullSuiteGitCommit()');
  });

  it('rejects an impossible whole-cell cap without consuming selector or output', () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const output = `/tmp/addie-full-suite-${suffix}.json`;
    const selector = `/tmp/addie-full-suite-${suffix}.used`;
    const result = spawnSync(process.execPath, [
      tsx, 'server/tests/manual/fixed-trace-direct-full-suite-eval.ts', '--validate-only',
      '--cell=generation:google:gemini-3.7-flash:high', '--soft-max-usd=0.000001',
      `--output=${output}`, `--selector=${selector}`,
    ], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test' } });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('whole-cell ceiling');
    expect(() => realpathSync(output)).toThrow();
    expect(() => realpathSync(selector)).toThrow();
  }, 20_000);
});
