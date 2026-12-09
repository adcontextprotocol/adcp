import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  FIXED_TRACE_CI_EXCEPTIONS,
  FIXED_TRACE_CI_GOOGLE_EXCEPTION,
  FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV,
  FIXED_TRACE_CI_SONNET_HYDROGEN_EXCEPTION,
} from '../../../src/addie/eval/fixed-trace-direct-full-suite-ci-exception.js';
// @ts-expect-error -- plain ESM script without type declarations
import { renderSummary } from '../../../../scripts/addie-eval-hydrogen-ab-summary.mjs';

const root = process.cwd();
const WORKFLOW_PATH = '.github/workflows/addie-eval-hydrogen-ab.yml';
const source = readFileSync(resolve(root, WORKFLOW_PATH), 'utf8');
const workflow = parse(source) as {
  on: Record<string, { inputs: Record<string, { type: string; options: string[] }> }>;
  permissions: Record<string, string>;
  concurrency: { group: string; 'cancel-in-progress': boolean };
  jobs: Record<string, { if: string; environment?: string; steps: Array<{ name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string> }> }>;
};
const steps = workflow.jobs.eval!.steps;
const evalStep = steps.find((step) => step.name?.startsWith('Run the A/B'))!;
const preflightStep = steps.find((step) => step.name?.startsWith('Preflight Gemini'))!;
const anthropicPreflightStep = steps.find((step) => step.name?.startsWith('Preflight Anthropic'))!;
const SONNET_CELL = 'generation:anthropic:claude-sonnet-5-5:medium';
const FAKE_KEY = 'AIzaFAKE-preflight-key-never-printed';

/**
 * Run the workflow's own preflight script against a fake `curl` that records
 * its arguments and stdin and answers with a canned Google response.
 */
function runPreflight(cell: string, mode: 'ok' | 'invalid_key' | 'hostile' | 'wrong_name' | 'not_json') {
  const directory = mkdtempSync(join(tmpdir(), 'addie-gemini-preflight-'));
  const curl = join(directory, 'curl');
  writeFileSync(curl, `#!/usr/bin/env bash
out=""; url=""
printf '%s\\n' "$@" >> "${directory}/args"
cat >> "${directory}/stdin"
while [ $# -gt 0 ]; do
  case "$1" in --output) out="$2"; shift 2 ;; https://*) url="$1"; shift ;; *) shift ;; esac
done
model="\${url##*/}"
case "$FAKE_GEMINI_MODE" in
  ok) printf '{"name":"models/%s","displayName":"x"}' "$model" > "$out"; printf 200 ;;
  wrong_name) printf '{"name":"models/gemini-other"}' > "$out"; printf 200 ;;
  invalid_key) printf '%s' '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"API_KEY_INVALID","domain":"googleapis.com"}]}}' > "$out"; printf 400 ;;
  hostile) printf '%s' '{"error":{"message":"leak ${FAKE_KEY}","status":"bad; status","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"api_key_invalid"}]}}' > "$out"; printf 403 ;;
  not_json) printf 'gateway exploded' > "$out"; printf 502 ;;
esac
`);
  chmodSync(curl, 0o755);
  const result = spawnSync('bash', ['-c', preflightStep.run!], {
    encoding: 'utf8',
    env: { PATH: `${directory}:${process.env.PATH ?? ''}`, CELL_INPUT: cell, GEMINI_API_KEY: FAKE_KEY, FAKE_GEMINI_MODE: mode },
  });
  const read = (name: string) => { try { return readFileSync(join(directory, name), 'utf8'); } catch { return ''; } };
  return { ...result, args: read('args'), stdin: read('stdin') };
}

describe('Hydrogen A/B workflow', () => {
  it('is the exact workflow the gate admits, dispatched by hand from main only', () => {
    for (const exception of FIXED_TRACE_CI_EXCEPTIONS) {
      expect(exception.workflowRef).toBe(`adcontextprotocol/adcp/${WORKFLOW_PATH}@refs/heads/main`);
    }
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(workflow.on.workflow_dispatch!.inputs.cell).toMatchObject({
      type: 'choice',
      options: ['both', ...FIXED_TRACE_CI_GOOGLE_EXCEPTION.cells, 'sonnet-5-5-vs-hydrogen', SONNET_CELL],
    });
    expect(workflow.jobs.eval!.if).toContain("github.ref == 'refs/heads/main'");
    // Every dispatch waits for a required reviewer on this environment.
    expect(workflow.jobs.eval!.environment).toBe('addie-paid-eval');
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(workflow.concurrency).toEqual({ group: 'addie-eval-hydrogen-ab', 'cancel-in-progress': false });
  });

  it('sets the approvals itself and exposes provider secrets only to the preflight and eval steps', () => {
    expect(evalStep.env).toMatchObject({
      HYDROGEN_AB_APPROVAL: FIXED_TRACE_CI_GOOGLE_EXCEPTION.id,
      SONNET_HYDROGEN_APPROVAL: FIXED_TRACE_CI_SONNET_HYDROGEN_EXCEPTION.id,
    });
    expect(evalStep.env).not.toHaveProperty(FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV);
    expect(evalStep.run).toContain(`export ${FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV}="$approval"`);
    expect(evalStep.env).toMatchObject({
      GEMINI_API_KEY: '${{ secrets.GEMINI_API_KEY }}',
      ANTHROPIC_API_KEY: '${{ secrets.ANTHROPIC_API_KEY }}',
      OPENAI_API_KEY: '${{ secrets.OPENAI_API_KEY }}',
    });
    // The preflight gets the Gemini key and nothing else secret.
    expect(Object.entries(preflightStep.env ?? {}).filter(([, value]) => value.includes('secrets.')))
      .toEqual([['GEMINI_API_KEY', '${{ secrets.GEMINI_API_KEY }}']]);
    expect(Object.entries(anthropicPreflightStep.env ?? {}).filter(([, value]) => value.includes('secrets.')))
      .toEqual([['ANTHROPIC_API_KEY', '${{ secrets.ANTHROPIC_API_KEY }}']]);
    const exposing = steps.filter((step) => Object.values(step.env ?? {}).some((value) => /^\$\{\{ secrets\.[A-Z_]+ \}\}$/.test(value)));
    expect(exposing).toEqual([preflightStep, anthropicPreflightStep, evalStep]);
    for (const step of steps.filter((candidate) => ![evalStep, preflightStep, anthropicPreflightStep].includes(candidate))) {
      for (const value of Object.values(step.env ?? {})) {
        // The preflight sees only whether each secret is non-empty.
        if (value.includes('secrets.')) expect(value).toMatch(/^\$\{\{ secrets\.[A-Z_]+ != '' \}\}$/);
      }
      expect(JSON.stringify(step.run ?? '')).not.toContain('secrets.');
    }
    expect(evalStep.run).toContain('--execute');
    expect(evalStep.run).toContain('--hard-stop-usd=25 --soft-max-usd=31');
  });

  it('runs the free preflight after the secret check and before checkout, npm ci and the paid step', () => {
    const index = (step: (typeof steps)[number]) => steps.indexOf(step);
    const secretCheck = steps.find((step) => step.name === 'Check required secrets')!;
    const install = steps.find((step) => step.name === 'Install dependencies')!;
    const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'))!;
    expect(index(preflightStep)).toBe(index(secretCheck) + 1);
    expect(index(preflightStep)).toBeLessThan(index(checkout));
    expect(index(preflightStep)).toBeLessThan(index(install));
    expect(index(preflightStep)).toBeLessThan(index(evalStep));
    // Metadata only: models.get, never generateContent; key only in a header.
    expect(preflightStep.run).toContain('https://generativelanguage.googleapis.com/v1beta/models/$model');
    expect(preflightStep.run).not.toContain('generateContent');
    expect(preflightStep.run).not.toMatch(/[?&]key=/);
    expect(preflightStep.run).toContain("printf 'x-goog-api-key: %s\\n' \"$GEMINI_API_KEY\"");
    expect(preflightStep.run).toContain('-H @-');
    expect(preflightStep.run).not.toMatch(/set -[a-z]*x/);
  });

  it.each([
    ['both', ['gemini-3.8-flash', 'gemini-4-hydrogen']],
    ['generation:google:gemini-3.8-flash:low', ['gemini-3.8-flash']],
    ['generation:google:gemini-4-hydrogen:low', ['gemini-4-hydrogen']],
    // Gemini 3.8 Flash judges the Sonnet candidate.
    ['sonnet-5-5-vs-hydrogen', ['gemini-3.8-flash', 'gemini-4-hydrogen']],
    [SONNET_CELL, ['gemini-3.8-flash']],
  ])('preflights exactly the models for cell=%s, sending the key only on stdin', (cell, models) => {
    const result = runPreflight(cell, 'ok');
    expect(result.status).toBe(0);
    expect(result.stdout.match(/Gemini preflight for ([a-z0-9.-]+): HTTP 200/g)).toEqual(models.map((model) => `Gemini preflight for ${model}: HTTP 200`));
    expect(result.args).not.toContain(FAKE_KEY);
    expect(result.args.split('\n').filter((arg) => arg.startsWith('https://'))).toEqual(models.map((model) => `https://generativelanguage.googleapis.com/v1beta/models/${model}`));
    expect(result.stdin).toBe(models.map(() => `x-goog-api-key: ${FAKE_KEY}\n`).join(''));
  });

  it.each([
    ['invalid_key', 'HTTP 400, status INVALID_ARGUMENT, reason API_KEY_INVALID'],
    ['hostile', 'HTTP 403, status unavailable, reason unavailable'],
    ['not_json', 'HTTP 502, status unavailable, reason unavailable'],
  ] as const)('fails the job on %s with only validated codes', (mode, expected) => {
    const result = runPreflight('both', mode);
    expect(result.status).toBe(1);
    const output = `${result.stdout}${result.stderr}`;
    expect(output).toContain(`::error::Gemini preflight for gemini-3.8-flash failed: ${expected}.`);
    expect(output).toContain(`::error::Gemini preflight for gemini-4-hydrogen failed: ${expected}.`);
    expect(output).not.toContain(FAKE_KEY);
    expect(output).not.toContain('API key not valid');
    expect(output).not.toContain('gateway exploded');
    expect(output).not.toContain('api_key_invalid');
  });

  it('fails the job when Google returns a different model resource', () => {
    const result = runPreflight('generation:google:gemini-4-hydrogen:low', 'wrong_name');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('::error::Gemini preflight for gemini-4-hydrogen returned a different model resource; expected models/gemini-4-hydrogen.');
    expect(result.stdout).not.toContain('gemini-other');
  });

  it('preflights Sonnet 5.5 for free, only for the Sonnet options, with the key only on stdin', () => {
    expect(anthropicPreflightStep.if).toBe("inputs.cell == 'sonnet-5-5-vs-hydrogen' || inputs.cell == 'generation:anthropic:claude-sonnet-5-5:medium'");
    const index = (step: (typeof steps)[number]) => steps.indexOf(step);
    expect(index(anthropicPreflightStep)).toBe(index(preflightStep) + 1);
    expect(anthropicPreflightStep.run).toContain('https://api.anthropic.com/v1/models/$model');
    expect(anthropicPreflightStep.run).not.toContain('/v1/messages');
    const key = 'sk-ant-FAKE-preflight-key-never-printed';
    const run = (mode: 'ok' | 'invalid_key' | 'wrong_id') => {
      const directory = mkdtempSync(join(tmpdir(), 'addie-anthropic-preflight-'));
      writeFileSync(join(directory, 'curl'), `#!/usr/bin/env bash
out=""
printf '%s\\n' "$@" >> "${directory}/args"
cat >> "${directory}/stdin"
while [ $# -gt 0 ]; do case "$1" in --output) out="$2"; shift 2 ;; *) shift ;; esac; done
case "${mode}" in
  ok) printf '{"type":"model","id":"claude-sonnet-5-5"}' > "$out"; printf 200 ;;
  wrong_id) printf '{"type":"model","id":"claude-sonnet-5"}' > "$out"; printf 200 ;;
  invalid_key) printf '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key ${key}"}}' > "$out"; printf 401 ;;
esac
`);
      chmodSync(join(directory, 'curl'), 0o755);
      const result = spawnSync('bash', ['-c', anthropicPreflightStep.run!], { encoding: 'utf8', env: { PATH: `${directory}:${process.env.PATH ?? ''}`, ANTHROPIC_API_KEY: key } });
      return { ...result, args: readFileSync(join(directory, 'args'), 'utf8'), stdin: readFileSync(join(directory, 'stdin'), 'utf8') };
    };
    const ok = run('ok');
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('Anthropic preflight for claude-sonnet-5-5: HTTP 200');
    expect(ok.args).not.toContain(key);
    expect(ok.args).toContain('https://api.anthropic.com/v1/models/claude-sonnet-5-5');
    expect(ok.stdin).toBe(`x-api-key: ${key}\n`);
    const invalid = run('invalid_key');
    expect(invalid.status).toBe(1);
    expect(`${invalid.stdout}${invalid.stderr}`).toContain('::error::Anthropic preflight for claude-sonnet-5-5 failed: HTTP 401, error type authentication_error.');
    expect(`${invalid.stdout}${invalid.stderr}`).not.toContain(key);
    const wrong = run('wrong_id');
    expect(wrong.status).toBe(1);
    expect(wrong.stdout).toContain('returned a different model; expected claude-sonnet-5-5.');
  });

  it.each([
    ['both', [['generation:google:gemini-3.8-flash:low', 'brian-2026-12-09-hydrogen-ab'], ['generation:google:gemini-4-hydrogen:low', 'brian-2026-12-09-hydrogen-ab']]],
    ['generation:google:gemini-4-hydrogen:low', [['generation:google:gemini-4-hydrogen:low', 'brian-2026-12-09-hydrogen-ab']]],
    ['sonnet-5-5-vs-hydrogen', [[SONNET_CELL, 'brian-2026-12-09-sonnet-5-5-hydrogen'], ['generation:google:gemini-4-hydrogen:low', 'brian-2026-12-09-sonnet-5-5-hydrogen']]],
    [SONNET_CELL, [[SONNET_CELL, 'brian-2026-12-09-sonnet-5-5-hydrogen']]],
  ] as const)('runs %s under exactly its approval, a USD 25 hard stop and the soft cap', (cellInput, expected) => {
    const directory = mkdtempSync(join(tmpdir(), 'addie-ab-run-'));
    writeFileSync(join(directory, 'npm'), `#!/usr/bin/env bash
printf '%s|%s\\n' "$ADDIE_EVAL_GOOGLE_EXCEPTION" "$*" >> "${directory}/calls"
`);
    chmodSync(join(directory, 'npm'), 0o755);
    const result = spawnSync('bash', ['-c', evalStep.run!], {
      encoding: 'utf8',
      env: {
        PATH: `${directory}:${process.env.PATH ?? ''}`, CELL_INPUT: cellInput, OUT_DIR: join(directory, 'out'),
        HYDROGEN_AB_APPROVAL: evalStep.env!.HYDROGEN_AB_APPROVAL!, SONNET_HYDROGEN_APPROVAL: evalStep.env!.SONNET_HYDROGEN_APPROVAL!,
      },
    });
    expect(result.status).toBe(0);
    const calls = readFileSync(join(directory, 'calls'), 'utf8').trim().split('\n');
    expect(calls).toHaveLength(expected.length);
    for (const [index, [cell, approval]] of expected.entries()) {
      const [environmentApproval, args] = calls[index]!.split('|');
      expect(environmentApproval).toBe(approval);
      expect(args).toContain(`--cell=${cell} --ci-exception=${approval} --hard-stop-usd=25 --soft-max-usd=31`);
    }
  });

  it('pins every action to a full commit SHA', () => {
    const uses = steps.flatMap((step) => (step.uses ? [step.uses] : []));
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });
});

describe('Hydrogen A/B step summary', () => {
  it('renders headline metrics from aggregates only', () => {
    const complete = {
      plan: { cell: 'generation:google:gemini-4-hydrogen:low' },
      budget: { accountedSpendUsd: 7.5, hardStop: { provider: 'google', accountedSpendUsd: 6, maxUsd: 25, reached: false, reason: null, dispatchedCalls: 61, rejectedCalls: 0 } },
      result: {
        summary: { complete: true, observed: 32, expected: 32, terminalStatusCounts: { not_dispatched_budget: 0 }, deterministicPassRate: 0.9, answerPassRate: 0.8, toolSelectionPassRate: 0.95, latencyP95Ms: 12_345 },
        judgeSummary: { consensusPassRate: 0.75, disagreementRate: 0.125, judgmentCoverageRate: 1, latencyP95Ms: 2_100 },
        refusals: { refusals: 1, unexpectedRefusals: 1, flaggedRefusals: 1 },
        observations: [{ output: 'model output must not be printed' }],
      },
    };
    const failed = {
      plan: { cell: 'generation:google:gemini-3.8-flash:low' },
      budget: { accountedSpendUsd: 0.2, hardStop: { accountedSpendUsd: 25, maxUsd: 25, reached: true, reason: 'next_call_reservation_exceeds_stop', dispatchedCalls: 3, rejectedCalls: 27 } },
      failure: 'Fixed trace something | broke\nhere',
      partial: { observations: [{}, {}], judgments: [{}] },
    };
    const markdown = renderSummary([
      { path: 'a.json', artifact: complete },
      { path: 'b.json', artifact: failed },
      { path: 'missing.json', artifact: undefined },
    ]);
    expect(markdown).toContain('| Judge agreement | 87.5% | n/a | n/a |');
    expect(markdown).toContain('| Answer pass rate | 80.0% |');
    expect(markdown).toContain('| Candidate p95 latency | 12345 ms |');
    expect(markdown).toContain('| Candidate cost | $6.0000 |');
    expect(markdown).toContain('| Judge cost | $1.5000 |');
    expect(markdown).toContain('| Candidate provider hard stop | google: not reached; $6.0000 of $25.0000, 61 calls, 0 refused |');
    expect(markdown).toContain('| Refusals | 1 (1 unexpected, 1 flagged) |');
    expect(markdown).toContain('REACHED (next_call_reservation_exceeds_stop)');
    expect(markdown).toContain('FAILED: Fixed trace something   broke here');
    expect(markdown).toContain('2 observations, 1 judgments (partial)');
    expect(markdown).toContain('missing artifact');
    expect(markdown).not.toContain('model output must not be printed');
  });

  it('lists provider transport errors by HTTP status, Google status, reason and fields', () => {
    const transport = (extra: Record<string, unknown>) => ({ failureDiagnostic: { kind: 'provider_transport_error', reason: 'provider_exception', messageSha256: 'a'.repeat(64), origin: 'provider_transport', ...extra } });
    const artifact = {
      plan: { cell: 'generation:google:gemini-4-hydrogen:low' },
      budget: { accountedSpendUsd: 0, hardStop: { accountedSpendUsd: 0.4, maxUsd: 25, reached: true, reason: 'exposure_unknown', dispatchedCalls: 1, rejectedCalls: 0 } },
      result: {
        summary: { complete: true, observed: 32, expected: 32, terminalStatusCounts: { not_dispatched_budget: 29 } },
        judgeSummary: {}, refusals: {},
        observations: [
          transport({ httpStatus: 400, providerErrorStatus: 'INVALID_ARGUMENT', providerErrorReason: 'API_KEY_INVALID' }),
          transport({ httpStatus: 400, providerErrorStatus: 'INVALID_ARGUMENT', providerErrorReason: 'API_KEY_INVALID' }),
          transport({ httpStatus: 400, providerErrorStatus: 'INVALID_ARGUMENT', providerErrorFields: ['generation_config.thinking_config.thinking_level'] }),
          transport({ httpStatus: 503, providerErrorStatus: 'unavailable <script>', providerErrorReason: 'x'.repeat(65) }),
          { failureDiagnostic: null },
        ],
      },
    };
    const markdown = renderSummary([{ path: 'h.json', artifact }]);
    expect(markdown).toContain('### Provider transport errors');
    expect(markdown).toContain('- `generation:google:gemini-4-hydrogen:low`: 2 × HTTP 400 / INVALID_ARGUMENT / API_KEY_INVALID');
    expect(markdown).toContain('- `generation:google:gemini-4-hydrogen:low`: 1 × HTTP 400 / INVALID_ARGUMENT / reason unavailable / fields generation_config.thinking_config.thinking_level');
    expect(markdown).toContain('- `generation:google:gemini-4-hydrogen:low`: 1 × HTTP 503 / status unavailable / reason unavailable');
    expect(markdown).not.toContain('<script>');
    expect(renderSummary([{ path: 'none.json', artifact: { ...artifact, result: { ...artifact.result, observations: [] } } }])).not.toContain('Provider transport errors');
  });

  it('lists each judge\'s malformed verdicts by content-free cause and flags a rate over 5%', () => {
    const artifact = {
      plan: { cell: 'generation:google:gemini-4-hydrogen:low' },
      budget: { accountedSpendUsd: 1 },
      result: {
        summary: { complete: true, observed: 32, expected: 32, terminalStatusCounts: {} },
        judgeSummary: {
          promptConfigVersion: 'addie-fixed-trace-blinded-judge-v3',
          malformedByJudge: [
            { judgeProvider: 'anthropic', judgeModel: 'claude-haiku-4-5', judgments: 32, malformed: 3, malformedRate: 3 / 32, malformedReasons: { truncated: 1, not_json: 2, 'free text <b>': 9 }, findingsTruncated: 4, malformedAlert: true },
            { judgeProvider: 'openai', judgeModel: 'gpt-5.6-luna', judgments: 32, malformed: 0, malformedRate: 0, malformedReasons: {}, findingsTruncated: 0, malformedAlert: false },
            { judgeProvider: '<script>', judgments: 1, malformed: 1 },
          ],
        },
        refusals: {},
        judgments: [{ finding: 'judge finding must not be printed' }],
      },
    };
    const markdown = renderSummary([{ path: 'h.json', artifact }]);
    expect(markdown).toContain('| Judge malformed verdicts | anthropic 3/32 (not_json 2, truncated 1) ALERT; openai 0/32 |');
    expect(markdown).toContain('| Judge prompt version | addie-fixed-trace-blinded-judge-v3 |');
    expect(markdown).not.toContain('<b>');
    expect(markdown).not.toContain('<script>');
    expect(markdown).not.toContain('judge finding must not be printed');
  });
});
